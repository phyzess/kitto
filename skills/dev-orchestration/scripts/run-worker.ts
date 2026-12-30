import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { accessSync, constants, existsSync, fstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { checkSameFamilyReview } from './family-guard.ts';

type Host = 'pi' | 'codex' | 'agy' | 'claude';
type Mode = 'read-only' | 'write';
type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
type ParsedOptions = {
  host: Host;
  workdir: string;
  model?: string;
  effort?: Effort;
  callerFamily?: string;
  callerModel?: string;
  resume?: string;
  jsonSchema?: string;
  allowSlashCommands: boolean;
  noTools: boolean;
  mode: Mode;
  timeoutMs: number;
  timeoutText: string;
  promptFile?: string;
  json: boolean;
  promptArgs: string[];
};

type AgyUsage = {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
};

type AgyDocument = {
  status?: string;
  response?: unknown;
  duration_seconds?: number;
  conversation_id?: string;
  usage?: AgyUsage;
};

type ClaudeUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
};

type ClaudeDocument = {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
  session_id?: string;
  usage?: ClaudeUsage;
};

type WorkerReport = {
  host: Host;
  status: 'success' | 'failed' | 'timeout' | 'signal' | 'error';
  model: string;
  durationSeconds: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  answer: string;
  conversationId?: string;
  usage?: AgyUsage;
  error?: string;
};

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_EXCERPT = 4 * 1024;
const MAX_AGY_PROMPT_BYTES = 100 * 1024;
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const AGY_SCRUBBED_ENV = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'VERTEX_AI_API_KEY',
];
const CLAUDE_SCRUBBED_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
const CLAUDE_READ_TOOLS = 'Read,Glob,Grep';
const CLAUDE_DENY_TOOLS = 'Bash,Write,Edit,NotebookEdit,WebFetch,WebSearch,Task,Agent';
const AGY_READ_RULES = [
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
const AGY_DENY_RULES = [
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
  'command(deno)',
  'command(go)',
  'command(cargo)',
  'command(find)',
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
const AGY_READ_SETTINGS = JSON.stringify({ permissions: { allow: AGY_READ_RULES, deny: AGY_DENY_RULES } });

function stderrExcerpt(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= MAX_STDERR_EXCERPT) return trimmed;
  return `${trimmed.slice(0, MAX_STDERR_EXCERPT).trimEnd()}…`;
}

function withChildStderr(message: string, stderr: string): string {
  const excerpt = stderrExcerpt(stderr);
  return excerpt ? `${message}; child stderr: ${excerpt}` : message;
}
const USAGE = `Usage: run-worker.ts --host <pi|codex|agy|claude> -C <dir> [--model <id>] [--effort <level>] [--caller-family <family>] [--caller-model <id>] [-r|--resume <id>] [--json-schema <file|json>] [--allow-slash-commands] [--no-tools] [--mode <read-only|write>] [--timeout <dur>] [--prompt-file <path>] [--json] [--] [PROMPT]

  --host                  worker host: pi, codex, agy, or claude
  -C                      worker working directory
  --model                 model id and metadata label
  --effort                pi/agy/claude reasoning effort: low|medium|high|xhigh|max
  --caller-family         caller model family (for same-family read-only review guard)
  --caller-model          caller model id (for same-family read-only review guard)
  -r, --resume            agy/claude conversation or session id to continue
  --json-schema           agy/claude structured output schema file or inline JSON
  --allow-slash-commands  agy/claude opt-in: allow slash command expansion in print mode
  --no-tools              pi read-only opt-in: pass --no-tools instead of --tools read,grep
  --mode                  read-only (default) or write
  --timeout               integer duration: ms, s, m or h; bare numbers are seconds (default 5m)
  --prompt-file           read the prompt from a file
  --json                  print a structured result instead of answer plus metadata
  -h, --help              show this help

Prompt input may be positional, from --prompt-file, or piped stdin.
Exit codes: 0 success, 1 worker failure/timeout/signal, 2 bad usage, 64 unknown flag.`;

class UsageError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = exitCode;
  }
}

class HelpRequested extends Error {
  constructor() {
    super('help requested');
    this.name = 'HelpRequested';
  }
}

function fail(message: string, code = 2): never {
  throw new UsageError(message, code);
}

function parseDuration(value: string): { milliseconds: number; normalized: string } {
  const trimmed = value.trim();
  const match = /^(\d+)(ms|s|m|h)?$/u.exec(trimmed);
  if (!match) fail(`cannot parse duration: ${value}`);
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount)) fail(`duration is too large: ${value}`);
  const unit = match[2] ?? 's';
  const multiplier = unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 3_600_000;
  const milliseconds = amount * multiplier;
  if (!Number.isSafeInteger(milliseconds) || milliseconds > MAX_TIMEOUT_MS) fail(`duration exceeds maximum supported timeout: ${value}`);
  return { milliseconds, normalized: match[2] ? `${amount}${match[2]}` : amount === 0 ? '0' : `${amount}s` };
}

function parseArgs(argv: readonly string[]): ParsedOptions {
  let hostValue: string | undefined;
  let dirValue: string | undefined;
  let model: string | undefined;
  let effortValue: string | undefined;
  let callerFamily: string | undefined;
  let callerModel: string | undefined;
  let resume: string | undefined;
  let jsonSchema: string | undefined;
  let allowSlashCommands = false;
  let noTools = false;
  let modeValue = 'read-only';
  let timeoutValue = '5m';
  let promptFile: string | undefined;
  let json = false;
  const promptArgs: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      promptArgs.push(...argv.slice(index + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      throw new HelpRequested();
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--allow-slash-commands') {
      allowSlashCommands = true;
      continue;
    }
    if (arg === '--no-tools') {
      noTools = true;
      continue;
    }

    const equals = arg.indexOf('=');
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    let value = equals > 0 ? arg.slice(equals + 1) : undefined;
    if (
      name === '--host' ||
      name === '-C' ||
      name === '--model' ||
      name === '--effort' ||
      name === '--caller-family' ||
      name === '--caller-model' ||
      name === '-r' ||
      name === '--resume' ||
      name === '--json-schema' ||
      name === '--mode' ||
      name === '--timeout' ||
      name === '--prompt-file'
    ) {
      if (value === undefined) {
        value = argv[index + 1];
        if (value === undefined) fail(`${name} needs a value`);
        index += 1;
      }
      if (value.length === 0) fail(`${name} needs a non-empty value`);
      if (name === '--host') hostValue = value;
      else if (name === '-C') dirValue = value;
      else if (name === '--model') model = value;
      else if (name === '--effort') effortValue = value;
      else if (name === '--caller-family') callerFamily = value;
      else if (name === '--caller-model') callerModel = value;
      else if (name === '-r' || name === '--resume') resume = value;
      else if (name === '--json-schema') jsonSchema = value;
      else if (name === '--mode') modeValue = value;
      else if (name === '--timeout') timeoutValue = value;
      else promptFile = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') fail(`unknown flag ${arg}`, 64);
    promptArgs.push(arg);
  }

  if (hostValue === undefined) fail('missing --host <pi|codex|agy|claude>');
  if (hostValue !== 'pi' && hostValue !== 'codex' && hostValue !== 'agy' && hostValue !== 'claude')
    fail(`--host must be pi, codex, agy, or claude, got ${hostValue}`);
  if (dirValue === undefined) fail('missing -C <dir>');
  const workdir = resolve(dirValue);
  try {
    if (!statSync(workdir).isDirectory()) fail(`-C is not a directory: ${dirValue}`);
  } catch {
    fail(`cannot access -C directory: ${dirValue}`);
  }
  if (modeValue !== 'read-only' && modeValue !== 'write') fail(`--mode must be read-only or write, got ${modeValue}`);
  let effort: Effort | undefined;
  if (effortValue !== undefined) {
    if (!(EFFORTS as readonly string[]).includes(effortValue)) fail(`--effort must be low|medium|high|xhigh|max, got ${effortValue}`);
    effort = effortValue as Effort;
  }
  if (effort !== undefined && hostValue !== 'pi' && hostValue !== 'agy' && hostValue !== 'claude') {
    fail('--effort is only supported with --host pi, agy, or claude');
  }
  if (hostValue !== 'agy' && hostValue !== 'claude' && (resume !== undefined || jsonSchema !== undefined || allowSlashCommands)) {
    fail('--resume, --json-schema, and --allow-slash-commands are only supported with --host agy or claude');
  }
  if (noTools && (hostValue !== 'pi' || modeValue !== 'read-only')) {
    fail('--no-tools is only supported with --host pi and --mode read-only');
  }
  if (jsonSchema !== undefined && !jsonSchema.trimStart().startsWith('{')) {
    const resolvedSchema = resolve(jsonSchema);
    if (!existsSync(resolvedSchema)) fail(`schema file not found: ${jsonSchema}`);
    jsonSchema = resolvedSchema;
  }
  const timeout = parseDuration(timeoutValue);

  return {
    host: hostValue,
    workdir,
    model,
    effort,
    callerFamily,
    callerModel,
    resume,
    jsonSchema,
    allowSlashCommands,
    noTools,
    mode: modeValue,
    timeoutMs: timeout.milliseconds,
    timeoutText: timeout.normalized,
    promptFile,
    json,
    promptArgs,
  };
}

function readPipedStdin(): string {
  try {
    const descriptor = fstatSync(0);
    if (!descriptor.isFIFO() && !descriptor.isFile() && !descriptor.isSocket()) return '';
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function readPrompt(options: ParsedOptions): string {
  const parts: string[] = [];
  if (options.promptArgs.length) parts.push(options.promptArgs.join(' '));
  if (options.promptFile !== undefined) {
    try {
      parts.push(readFileSync(resolve(options.promptFile), 'utf8'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(`cannot read prompt file ${options.promptFile}: ${message}`);
    }
  }
  const stdin = readPipedStdin();
  if (stdin) parts.push(stdin);
  const prompt = parts.filter((part) => part.trim()).join('\n\n');
  if (!prompt.trim()) fail('empty prompt');
  return prompt;
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveBinary(host: Host): string {
  const name = host;
  const envKey = host === 'pi' ? 'PI_BIN' : host === 'codex' ? 'CODEX_BIN' : host === 'agy' ? 'AGY_BIN' : 'CLAUDE_BIN';
  const override = process.env[envKey];
  if (override) return override.includes('/') || override.includes('\\') ? resolve(override) : override;
  for (const directory of process.env.PATH?.split(delimiter) ?? []) {
    if (!directory) continue;
    const candidate = resolve(directory, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  const fallbacks = [join(homedir(), '.local', 'bin', name), ...(host === 'agy' || host === 'claude' ? [`/usr/local/bin/${name}`] : [])];
  return fallbacks.find(isExecutableFile) ?? fallbacks[0];
}

function workerEnv(host: Host): NodeJS.ProcessEnv {
  if (host === 'agy') {
    const env = { ...process.env };
    for (const key of AGY_SCRUBBED_ENV) delete env[key];
    return env;
  }
  if (host === 'claude') {
    const env = { ...process.env };
    for (const key of CLAUDE_SCRUBBED_ENV) delete env[key];
    return env;
  }
  return process.env;
}

function workerArgs(options: ParsedOptions, prompt: string): { args: string[]; input?: string } {
  if (options.host === 'pi') {
    const args = ['-p', '--no-session', '--no-mcp', '--no-skills', '--no-context-files', '--approve'];
    if (options.model) args.push('--model', options.model);
    if (options.effort) args.push('--thinking', options.effort);
    if (options.noTools) args.push('--no-tools');
    else if (options.mode === 'read-only') args.push('--tools', 'read,grep');
    args.push('--', prompt);
    return { args };
  }
  if (options.host === 'agy') {
    if (Buffer.byteLength(prompt, 'utf8') > MAX_AGY_PROMPT_BYTES) {
      fail(`agy prompt exceeds ${MAX_AGY_PROMPT_BYTES} bytes; narrow piped context or let agy read files via -C`);
    }
    const args = ['-p', prompt, '--output-format', 'json', '--add-dir', options.workdir, '--print-timeout', options.timeoutText];
    if (options.model) args.push('--model', options.model);
    if (options.effort) args.push('--effort', options.effort);
    if (options.resume) args.push('--conversation', options.resume);
    if (!options.allowSlashCommands) args.push('--disable-slash-commands');
    if (options.mode === 'read-only') {
      args.push('--mode', 'plan', '--settings', AGY_READ_SETTINGS);
    } else {
      args.push('--mode', 'accept-edits');
    }
    if (options.jsonSchema) args.push('--json-schema', options.jsonSchema);
    return { args };
  }
  if (options.host === 'claude') {
    const args = ['-p', '--output-format', 'json'];
    if (options.model) args.push('--model', options.model);
    if (options.effort) args.push('--effort', options.effort);
    if (options.resume) args.push('--resume', options.resume);
    if (!options.allowSlashCommands) args.push('--disable-slash-commands');
    if (options.mode === 'read-only') {
      args.push(
        '--permission-mode',
        'dontAsk',
        '--tools',
        CLAUDE_READ_TOOLS,
        '--allowedTools',
        CLAUDE_READ_TOOLS,
        '--disallowedTools',
        CLAUDE_DENY_TOOLS,
      );
    } else {
      args.push('--permission-mode', 'acceptEdits');
    }
    if (options.jsonSchema) {
      const schemaText = options.jsonSchema.trimStart().startsWith('{')
        ? options.jsonSchema
        : readFileSync(options.jsonSchema, 'utf8').trim();
      args.push('--json-schema', schemaText);
    }
    return { args, input: prompt };
  }
  const args = ['exec', '-C', options.workdir];
  if (options.model) args.push('-m', options.model);
  args.push('-s', options.mode === 'read-only' ? 'read-only' : 'workspace-write', '--ephemeral', '-');
  return {
    args,
    input: prompt,
  };
}

function parseJsonDocument<T>(output: string): T | undefined {
  try {
    return JSON.parse(output) as T;
  } catch {
    const lines = output.split('\n').filter((line) => line.trim());
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        return JSON.parse(lines[index]) as T;
      } catch {
        continue;
      }
    }
    return undefined;
  }
}

function text(value: string | Buffer | null | undefined): string {
  return typeof value === 'string' ? value : (value?.toString() ?? '');
}

function singleLine(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]+/gu, ' ').trim() || 'default';
}

function runWorker(options: ParsedOptions, prompt: string): number {
  const started = process.hrtime.bigint();
  const command = resolveBinary(options.host);
  const invocation = workerArgs(options, prompt);
  let result: SpawnSyncReturns<string> | undefined;
  let thrown: unknown;
  try {
    result = spawnSync(command, invocation.args, {
      cwd: options.workdir,
      encoding: 'utf8',
      env: workerEnv(options.host),
      input: invocation.input,
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout: options.timeoutMs === 0 ? undefined : options.timeoutMs,
    });
  } catch (error) {
    thrown = error;
  }

  const durationSeconds = Math.round((Number(process.hrtime.bigint() - started) / 1_000_000_000) * 1_000) / 1_000;
  const spawnError = result?.error as NodeJS.ErrnoException | undefined;
  const childStderr = text(result?.stderr);
  let status: WorkerReport['status'];
  let errorMessage: string | undefined;
  let answer = '';
  let conversationId: string | undefined;
  let usage: AgyUsage | undefined;
  if (thrown !== undefined) {
    status = 'error';
    errorMessage = thrown instanceof Error ? thrown.message : String(thrown);
  } else if (spawnError?.code === 'ETIMEDOUT') {
    status = 'timeout';
    errorMessage = `worker timed out after ${options.timeoutText}`;
  } else if (result?.signal) {
    status = 'signal';
    errorMessage = withChildStderr(`worker terminated by signal ${result.signal}`, childStderr);
  } else if (spawnError) {
    status = 'error';
    errorMessage = spawnError.message;
  } else if (result?.status === 0) {
    const rawStdout = text(result?.stdout);
    if (options.host === 'agy') {
      const doc = parseJsonDocument<AgyDocument>(rawStdout);
      if (!doc) {
        status = 'failed';
        errorMessage = withChildStderr('agy returned no JSON', childStderr);
      } else {
        conversationId = typeof doc.conversation_id === 'string' && doc.conversation_id ? doc.conversation_id : undefined;
        usage = doc.usage;
        const docStatus = doc.status ?? 'UNKNOWN';
        const formatted =
          typeof doc.response === 'string'
            ? doc.response
            : doc.response !== undefined && doc.response !== null
              ? `${JSON.stringify(doc.response)}\n`
              : '';
        if (docStatus !== 'SUCCESS') {
          status = 'failed';
          errorMessage = withChildStderr(`agy status ${docStatus}`, childStderr);
        } else if (!formatted.trim()) {
          status = 'failed';
          errorMessage = withChildStderr('worker exited 0 with empty output', childStderr);
        } else {
          status = 'success';
          answer = formatted;
        }
      }
    } else if (options.host === 'claude') {
      const parsed = parseJsonDocument<ClaudeDocument | ClaudeDocument[]>(rawStdout);
      const doc = Array.isArray(parsed)
        ? [...parsed].reverse().find((entry) => entry && typeof entry === 'object' && entry.type === 'result')
        : parsed;
      if (!doc || typeof doc !== 'object') {
        status = 'failed';
        errorMessage = withChildStderr('claude returned no JSON', childStderr);
      } else {
        conversationId = typeof doc.session_id === 'string' && doc.session_id ? doc.session_id : undefined;
        if (doc.usage) {
          usage = {
            ...(typeof doc.usage.input_tokens === 'number' ? { input_tokens: doc.usage.input_tokens } : {}),
            ...(typeof doc.usage.output_tokens === 'number' ? { output_tokens: doc.usage.output_tokens } : {}),
            ...(typeof doc.usage.cache_read_input_tokens === 'number' ? { cache_read_tokens: doc.usage.cache_read_input_tokens } : {}),
          };
        }
        const formatted =
          typeof doc.result === 'string' && doc.result.trim()
            ? doc.result
            : doc.structured_output !== undefined && doc.structured_output !== null
              ? `${JSON.stringify(doc.structured_output)}\n`
              : typeof doc.result === 'string'
                ? doc.result
                : doc.result !== undefined && doc.result !== null
                  ? `${JSON.stringify(doc.result)}\n`
                  : '';
        if (doc.is_error === true || (typeof doc.subtype === 'string' && doc.subtype.startsWith('error'))) {
          status = 'failed';
          errorMessage = withChildStderr(`claude error ${doc.subtype ?? 'unknown'}: ${formatted.trim() || 'no details'}`, childStderr);
        } else if (!formatted.trim()) {
          status = 'failed';
          errorMessage = withChildStderr('worker exited 0 with empty output', childStderr);
        } else {
          status = 'success';
          answer = formatted;
        }
      }
    } else if (rawStdout.trim().length === 0) {
      status = 'failed';
      errorMessage = withChildStderr('worker exited 0 with empty output', childStderr);
    } else {
      status = 'success';
      answer = rawStdout;
    }
  } else {
    status = 'failed';
    errorMessage = withChildStderr(`worker exited with status ${result?.status ?? 'unknown'}`, childStderr);
  }

  const report: WorkerReport = {
    host: options.host,
    status,
    model: options.model ?? 'default',
    durationSeconds,
    exitCode: result?.status ?? null,
    signal: result?.signal ?? null,
    answer,
    ...(conversationId ? { conversationId } : {}),
    ...(usage ? { usage } : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else {
    if (answer) process.stdout.write(answer);
    const detail = errorMessage ? ` (${singleLine(errorMessage)})` : '';
    process.stderr.write(
      `worker ${options.host} ${status}${detail} | ${singleLine(options.model ?? 'default')} | ${durationSeconds.toFixed(3)}s\n`,
    );
  }
  return status === 'success' ? 0 : 1;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === 'read-only') {
    const violation = checkSameFamilyReview({
      host: options.host,
      model: options.model,
      callerFamily: options.callerFamily,
      callerModel: options.callerModel,
      toolLabel: 'run-worker',
    });
    if (violation) fail(violation, 2);
  }
  const prompt = readPrompt(options);
  process.exitCode = runWorker(options, prompt);
}

try {
  main();
} catch (error) {
  if (error instanceof HelpRequested) {
    process.stdout.write(`${USAGE}\n`);
    process.exitCode = 0;
  } else if (error instanceof UsageError) {
    process.stderr.write(`run-worker: ${error.message}\n`);
    process.exitCode = error.exitCode;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`run-worker: ${message}\n`);
    process.exitCode = 1;
  }
}
