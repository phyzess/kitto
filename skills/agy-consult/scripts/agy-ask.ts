import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, fstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const USAGE = `agy-ask - one-shot consultation with the Antigravity CLI (agy) on a signed-in subscription

Usage:
  agy-ask [options] "PROMPT"
  git diff | agy-ask -C /repo "review this diff"
  cat prompt.txt | agy-ask -C /repo

Options:
  -C, --dir DIR        working directory (default: current directory)
  -m, --model ID       model id (default: gemini-4-neon-high, or AGY_ASK_MODEL)
  -e, --effort LEVEL   low|medium|high|xhigh|max (optional; omitted by default unless set via -e or AGY_ASK_EFFORT)
  -t, --timeout DUR    print-mode time limit, bare seconds, or 0 (default: 15m, or AGY_ASK_TIMEOUT)
  -r, --resume ID      continue an earlier conversation by id
      --json-schema F  file or inline JSON schema for structured output
      --write          do not force the read-only permission set
      --selftest       run against a stub agy; spends no quota
  -h, --help           show this help

stdout carries the answer alone. stderr carries status, usage, duration and conversation id.
Environment: AGY_BIN, AGY_ASK_MODEL, AGY_ASK_EFFORT, AGY_ASK_TIMEOUT.
Exit codes: 0 answer, 1 agy failure or empty answer, 2 bad usage, 64 unknown flag.`;

const MODEL = process.env.AGY_ASK_MODEL || 'gemini-4-neon-high';
const EFFORT = process.env.AGY_ASK_EFFORT || '';
const TIMEOUT = process.env.AGY_ASK_TIMEOUT || '15m';
const MAX_PROMPT_BYTES = 100 * 1024;

const READ_RULES = [
  'read_file(*)',
  'command(ls)',
  'command(tree)',
  'command(pwd)',
  'command(cat)',
  'command(head)',
  'command(tail)',
  'command(wc)',
  'command(file)',
  'command(grep)',
  'command(rg)',
  'command(git status)',
  'command(git diff)',
  'command(git log)',
  'command(git show)',
  'command(git ls-files)',
  'command(git grep)',
];
const DENY_RULES = [
  'write_file(*)',
  'edit_file(*)',
  'command(rm)',
  'command(mv)',
  'command(cp)',
  'command(ln)',
  'command(install)',
  'command(mkdir)',
  'command(touch)',
  'command(chmod)',
  'command(chown)',
  'command(tee)',
  'command(dd)',
  'command(truncate)',
  'command(xargs)',
  'command(awk)',
  'command(sed)',
  'command(perl)',
  'command(ruby)',
  'command(python)',
  'command(python3)',
  'command(node)',
  'command(npm)',
  'command(pnpm)',
  'command(yarn)',
  'command(bun)',
  'command(npx)',
  'command(make)',
  'command(sh)',
  'command(bash)',
  'command(zsh)',
  'command(sudo)',
  'command(curl)',
  'command(wget)',
  'command(ssh)',
  'command(scp)',
  'command(docker)',
  'command(podman)',
  'command(git add)',
  'command(git commit)',
  'command(git push)',
  'command(git checkout)',
  'command(git switch)',
  'command(git reset)',
  'command(git rebase)',
  'command(git merge)',
  'command(git cherry-pick)',
  'command(git stash)',
  'command(git clean)',
  'command(git rm)',
  'command(git mv)',
  'command(git apply)',
  'command(git restore)',
  'command(git config)',
  'command(git diff --output)',
  'command(git log --output)',
  'command(git show --output)',
];
const READ_SETTINGS = JSON.stringify({ permissions: { allow: READ_RULES, deny: DENY_RULES } });

const SCRUBBED_ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'VERTEX_AI_API_KEY'];

type Options = {
  dir: string;
  resume: string;
  schema: string;
  write: boolean;
  selftest: boolean;
  prompt: string;
  model: string;
  effort: string;
  effortExplicit: boolean;
  timeout: string;
};

type ValueOption = 'dir' | 'model' | 'effort' | 'timeout' | 'resume' | 'schema';

const VALUE_OPTIONS = new Map<string, ValueOption>([
  ['-C', 'dir'],
  ['--dir', 'dir'],
  ['-m', 'model'],
  ['--model', 'model'],
  ['-e', 'effort'],
  ['--effort', 'effort'],
  ['-t', 'timeout'],
  ['--timeout', 'timeout'],
  ['-r', 'resume'],
  ['--resume', 'resume'],
  ['--json-schema', 'schema'],
]);

type AgyDocument = {
  status?: string;
  response?: unknown;
  duration_seconds?: number;
  conversation_id?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    cache_read_tokens?: number;
  };
};

function fail(message: string, code = 2): never {
  process.stderr.write(`agy-ask: ${message}\n`);
  process.exit(code);
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveAgy(): string {
  const override = process.env.AGY_BIN;
  if (override) return override.includes('/') ? resolve(override) : override;

  for (const dir of process.env.PATH?.split(delimiter) ?? []) {
    if (!dir) continue;
    const candidate = resolve(dir, 'agy');
    if (isExecutableFile(candidate)) return candidate;
  }

  return [join(homedir(), '.local', 'bin', 'agy'), '/usr/local/bin/agy'].find(isExecutableFile) ?? 'agy';
}

function parseDuration(value: string): { normalized: string; durationMs: number } {
  const trimmed = value.trim();
  const match = /^(\d+)(ms|s|m|h)?$/.exec(trimmed);
  if (!match) fail(`cannot parse duration: ${value}`);
  const amount = Number(match[1]);
  const unit = match[2];
  const durationMs = amount * (unit === 'ms' ? 1 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 1000);
  if (durationMs > 0 && durationMs + 120_000 > 2_147_483_647) fail(`duration exceeds maximum supported timeout: ${value}`);
  const normalized = unit ? trimmed : amount === 0 ? '0' : `${trimmed}s`;
  return { normalized, durationMs };
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    dir: '',
    resume: '',
    schema: '',
    write: false,
    selftest: false,
    prompt: '',
    model: MODEL,
    effort: EFFORT,
    effortExplicit: process.env.AGY_ASK_EFFORT !== undefined,
    timeout: TIMEOUT,
  };
  const rest = [...argv];
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    }
    if (arg === '--write') {
      options.write = true;
      continue;
    }
    if (arg === '--selftest') {
      options.selftest = true;
      continue;
    }
    const key = VALUE_OPTIONS.get(arg);
    if (key) {
      const value = rest.shift();
      if (value === undefined) fail(`${arg} needs a value`);
      options[key] = value;
      if (key === 'effort') options.effortExplicit = true;
      continue;
    }
    if (arg === '--') {
      options.prompt = rest.join(' ');
      break;
    }
    if (arg.startsWith('-') && arg !== '-') fail(`unknown flag ${arg}`, 64);
    options.prompt = [arg, ...rest].join(' ');
    break;
  }
  return options;
}

function combinePrompt(prompt: string, stdin: string): string {
  const trimmed = prompt.trim();
  if (!stdin.trim()) return trimmed;
  if (!trimmed) return stdin.trimEnd();
  return `${trimmed}\n\n<stdin>\n${stdin.trimEnd()}\n</stdin>`;
}

function workingDirectory(dir: string): string {
  try {
    const workdir = dir ? resolve(dir) : process.cwd();
    if (statSync(workdir).isDirectory()) return workdir;
  } catch {
    fail(`cannot enter directory: ${dir}`);
  }
  fail(`cannot enter directory: ${dir}`);
}

function stubAgy(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ask-selftest-'));
  const path = join(dir, 'agy.mjs');
  const answer = {
    conversation_id: '00000000-0000-0000-0000-000000000000',
    status: 'SUCCESS',
    response: 'selftest-ok\n',
    duration_seconds: 0.01,
    num_turns: 1,
    usage: { input_tokens: 1, output_tokens: 1, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 2 },
  };
  writeFileSync(path, `process.stdout.write(${JSON.stringify(`${JSON.stringify(answer)}\n`)});\n`);
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function jsonDocument(output: string): AgyDocument | undefined {
  try {
    return JSON.parse(output);
  } catch {
    const lines = output.split('\n').filter((line) => line.trim());
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        return JSON.parse(lines[index]);
      } catch {
        continue;
      }
    }
    return undefined;
  }
}

function run(options: Options): void {
  if (!options.selftest && Buffer.byteLength(options.prompt, 'utf8') > MAX_PROMPT_BYTES) {
    fail(
      `prompt exceeds ${MAX_PROMPT_BYTES} bytes (${Buffer.byteLength(options.prompt, 'utf8')} bytes); narrow the piped diff or let agy read files directly via -C`,
    );
  }

  const workdir = workingDirectory(options.dir);
  const { normalized, durationMs } = parseDuration(options.timeout);
  const includeEffort = options.effortExplicit && options.effort.length > 0;
  const modelLabel = includeEffort ? `${options.model}/${options.effort}` : options.model;

  const args = ['-p', options.prompt, '--output-format', 'json', '--model', options.model];
  if (includeEffort) args.push('--effort', options.effort);
  args.push('--print-timeout', normalized, '--add-dir', workdir, '--disable-slash-commands');
  if (!options.write) args.push('--settings', READ_SETTINGS);
  if (options.resume) args.push('--conversation', options.resume);
  if (options.schema) {
    let schema = options.schema;
    if (!schema.trimStart().startsWith('{')) {
      schema = resolve(schema);
      if (!existsSync(schema)) fail(`schema file not found: ${options.schema}`);
    }
    args.push('--json-schema', schema);
  }

  const env = { ...process.env };
  for (const key of SCRUBBED_ENV) delete env[key];

  const stub = options.selftest ? stubAgy() : undefined;
  let result;
  try {
    const command = stub ? process.execPath : resolveAgy();
    const commandArgs = stub ? [stub.path, ...args] : args;
    result = spawnSync(command, commandArgs, {
      cwd: workdir,
      encoding: 'utf8',
      env,
      ...(durationMs === 0 ? {} : { timeout: durationMs + 120_000 }),
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    stub?.cleanup();
  }

  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    fail(`agy timed out (print timeout: ${normalized}); raise -t for longer turns`, 1);
  }
  if (result.error) fail(`could not run agy: ${result.error.message}`, 1);
  if (result.signal && result.status === null) fail(`agy terminated by signal ${result.signal}`, 1);
  if (result.status !== 0) fail(`agy exited ${result.status}\n${result.stderr || ''}`.trim(), 1);

  const document = jsonDocument(result.stdout || '');
  if (!document) fail(`agy returned no JSON\n${result.stderr || ''}`.trim(), 1);

  const status = document.status || 'UNKNOWN';
  const answer =
    typeof document.response === 'string'
      ? document.response
      : document.response !== undefined && document.response !== null
        ? `${JSON.stringify(document.response)}\n`
        : '';
  const usage = document.usage || {};
  process.stderr.write(
    `agy ${status} | ${modelLabel} | in ${usage.input_tokens || 0} out ${usage.output_tokens || 0} think ${usage.thinking_tokens || 0} cache ${usage.cache_read_tokens || 0} | ${document.duration_seconds || 0}s | conv ${document.conversation_id || ''}\n`,
  );

  if (status !== 'SUCCESS') fail(`agy status ${status}\n${result.stderr || ''}`.trim(), 1);
  if (!answer.trim()) {
    fail(
      'empty answer from agy. A tool call may have been denied. Check that the task only needs read tools, or pipe the needed context into the prompt.',
      1,
    );
  }
  process.stdout.write(answer);
}

function readPipedStdin(): string {
  const stat = fstatSync(0);
  if (!stat.isFIFO() && !stat.isFile()) return '';
  return readFileSync(0, 'utf8');
}

const options = parseArgs(process.argv.slice(2));
options.prompt = combinePrompt(options.prompt, options.selftest ? '' : readPipedStdin());
if (!options.prompt && !options.selftest) fail('empty prompt');
run(options);
