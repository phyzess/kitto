#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const USAGE = `agy-ask - one-shot consultation with the Antigravity CLI (agy) on a signed-in subscription

Usage:
  agy-ask [options] "PROMPT"
  git diff | agy-ask -C /repo "review this diff"

Options:
  -C, --dir DIR        working directory (default: current directory)
  -m, --model ID       model id (default: gemini-4-neon, or AGY_ASK_MODEL)
  -e, --effort LEVEL   low|medium|high|xhigh|max (default: high, or AGY_ASK_EFFORT)
  -t, --timeout DUR    print-mode time limit (default: 15m, or AGY_ASK_TIMEOUT)
  -r, --resume ID      continue an earlier conversation by id
      --json-schema F  file or inline JSON schema for structured output
      --write          do not force the read-only permission set
      --selftest       run against a stub agy; spends no quota
  -h, --help           show this help

stdout carries the answer alone. stderr carries status, usage, duration and conversation id.
Exit codes: 0 answer, 1 agy failure or empty answer, 2 bad usage, 64 unknown flag.`;

const MODEL = process.env.AGY_ASK_MODEL || 'gemini-4-neon';
const EFFORT = process.env.AGY_ASK_EFFORT || 'high';
const TIMEOUT = process.env.AGY_ASK_TIMEOUT || '15m';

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
  'command(git branch)',
  'command(git remote)',
];
const READ_SETTINGS = JSON.stringify({ permissions: { allow: READ_RULES }, allowNonWorkspaceAccess: true });

const SCRUBBED_ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'VERTEX_AI_API_KEY'];

function fail(message, code = 2) {
  process.stderr.write(`agy-ask: ${message}\n`);
  process.exit(code);
}

function isExecutableFile(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveAgy() {
  if (process.env.AGY_BIN) return process.env.AGY_BIN;
  const known = [join(homedir(), '.local', 'bin', 'agy'), '/usr/local/bin/agy'];
  const found = known.find(isExecutableFile);
  if (found) return found;
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'agy');
    if (isExecutableFile(candidate)) return candidate;
  }
  return 'agy';
}

function parseDuration(value) {
  const match = /^(\d+)(ms|s|m|h)?$/.exec(value.trim());
  if (!match) fail(`cannot parse duration: ${value}`);
  const amount = Number(match[1]);
  const unit = match[2] || 's';
  return amount * (unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60000 : 3600000);
}

function parseArgs(argv) {
  const options = {
    dir: '',
    resume: '',
    schema: '',
    write: false,
    selftest: false,
    prompt: '',
    model: MODEL,
    effort: EFFORT,
    timeout: TIMEOUT,
  };
  const rest = [...argv];
  while (rest.length > 0) {
    const arg = rest.shift();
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
    const valued = {
      '-C': 'dir',
      '--dir': 'dir',
      '-m': 'model',
      '--model': 'model',
      '-e': 'effort',
      '--effort': 'effort',
      '-t': 'timeout',
      '--timeout': 'timeout',
      '-r': 'resume',
      '--resume': 'resume',
      '--json-schema': 'schema',
    };
    const key = valued[arg];
    if (key) {
      const value = rest.shift();
      if (value === undefined) fail(`${arg} needs a value`);
      options[key] = value;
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

function stubAgy() {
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

function jsonDocument(output) {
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

function run(options) {
  let workdir = process.cwd();
  if (options.dir) {
    try {
      process.chdir(options.dir);
      workdir = process.cwd();
    } catch {
      fail(`cannot enter directory: ${options.dir}`);
    }
  }

  let stub;
  let command = resolveAgy();
  let commandArgs = [];
  if (options.selftest) {
    stub = stubAgy();
    command = process.execPath;
    commandArgs = [stub.path];
  }

  const args = ['-p', options.prompt, '--output-format', 'json', '--model', options.model, '--effort', options.effort];
  args.push('--print-timeout', options.timeout, '--add-dir', workdir, '--disable-slash-commands');
  if (!options.write) args.push('--settings', READ_SETTINGS);
  if (options.resume) args.push('--conversation', options.resume);
  if (options.schema) args.push('--json-schema', options.schema);

  const env = { ...process.env };
  for (const key of SCRUBBED_ENV) delete env[key];

  const result = spawnSync(command, [...commandArgs, ...args], {
    cwd: workdir,
    encoding: 'utf8',
    env,
    timeout: parseDuration(options.timeout) + 120000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (stub) stub.cleanup();

  if (result.error) fail(`could not run agy: ${result.error.message}`, 1);
  if (result.status !== 0) fail(`agy exited ${result.status}\n${result.stderr || ''}`.trim(), 1);

  const document = jsonDocument(result.stdout || '');
  if (!document) fail(`agy returned no JSON\n${result.stderr || ''}`.trim(), 1);

  const status = document.status || 'UNKNOWN';
  const answer = typeof document.response === 'string' ? document.response : '';
  const usage = document.usage || {};
  process.stderr.write(
    `agy ${status} | ${options.model}/${options.effort} | in ${usage.input_tokens || 0} out ${usage.output_tokens || 0} think ${usage.thinking_tokens || 0} cache ${usage.cache_read_tokens || 0} | ${document.duration_seconds || 0}s | conv ${document.conversation_id || ''}\n`,
  );

  if (status !== 'SUCCESS') fail(`agy status ${status}\n${result.stderr || ''}`.trim(), 1);
  if (!answer.trim()) {
    fail(
      'empty answer. agy discards the whole response when a tool call is denied; check that the task only needs read tools, or run with --write.',
      1,
    );
  }
  process.stdout.write(answer);
}

const options = parseArgs(process.argv.slice(2));
if (!options.prompt.trim() && !options.selftest) fail('empty prompt');
run(options);
