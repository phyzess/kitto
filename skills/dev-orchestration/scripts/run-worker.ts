import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { accessSync, constants, fstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

type Host = 'pi' | 'codex';
type Mode = 'read-only' | 'write';
type ParsedOptions = {
  host: Host;
  workdir: string;
  model?: string;
  mode: Mode;
  timeoutMs: number;
  timeoutText: string;
  promptFile?: string;
  json: boolean;
  promptArgs: string[];
};

type WorkerReport = {
  host: Host;
  status: 'success' | 'failed' | 'timeout' | 'signal' | 'error';
  model: string;
  durationSeconds: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  answer: string;
  error?: string;
};

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_EXCERPT = 4 * 1024;

function stderrExcerpt(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= MAX_STDERR_EXCERPT) return trimmed;
  return `${trimmed.slice(0, MAX_STDERR_EXCERPT).trimEnd()}…`;
}

function withChildStderr(message: string, stderr: string): string {
  const excerpt = stderrExcerpt(stderr);
  return excerpt ? `${message}; child stderr: ${excerpt}` : message;
}
const USAGE = `Usage: run-worker.ts --host <pi|codex> -C <dir> [--model <id>] [--mode <read-only|write>] [--timeout <dur>] [--prompt-file <path>] [--json] [--] [PROMPT]

  --host          worker host: pi or codex
  -C              worker working directory
  --model         model id and metadata label
  --mode          read-only (default) or write
  --timeout       integer duration: ms, s, m or h; bare numbers are seconds (default 5m)
  --prompt-file   read the prompt from a file
  --json          print a structured result instead of answer plus metadata
  -h, --help      show this help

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

    const equals = arg.indexOf('=');
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    let value = equals > 0 ? arg.slice(equals + 1) : undefined;
    if (name === '--host' || name === '-C' || name === '--model' || name === '--mode' || name === '--timeout' || name === '--prompt-file') {
      if (value === undefined) {
        value = argv[index + 1];
        if (value === undefined) fail(`${name} needs a value`);
        index += 1;
      }
      if (value.length === 0) fail(`${name} needs a non-empty value`);
      if (name === '--host') hostValue = value;
      else if (name === '-C') dirValue = value;
      else if (name === '--model') model = value;
      else if (name === '--mode') modeValue = value;
      else if (name === '--timeout') timeoutValue = value;
      else promptFile = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') fail(`unknown flag ${arg}`, 64);
    promptArgs.push(arg);
  }

  if (hostValue === undefined) fail('missing --host <pi|codex>');
  if (hostValue !== 'pi' && hostValue !== 'codex') fail(`--host must be pi or codex, got ${hostValue}`);
  if (dirValue === undefined) fail('missing -C <dir>');
  const workdir = resolve(dirValue);
  try {
    if (!statSync(workdir).isDirectory()) fail(`-C is not a directory: ${dirValue}`);
  } catch {
    fail(`cannot access -C directory: ${dirValue}`);
  }
  if (modeValue !== 'read-only' && modeValue !== 'write') fail(`--mode must be read-only or write, got ${modeValue}`);
  const timeout = parseDuration(timeoutValue);

  return {
    host: hostValue,
    workdir,
    model,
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
  const name = host === 'pi' ? 'pi' : 'codex';
  const override = process.env[host === 'pi' ? 'PI_BIN' : 'CODEX_BIN'];
  if (override) return override.includes('/') || override.includes('\\') ? resolve(override) : override;
  for (const directory of process.env.PATH?.split(delimiter) ?? []) {
    if (!directory) continue;
    const candidate = resolve(directory, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return join(homedir(), '.local', 'bin', name);
}

function workerArgs(options: ParsedOptions, prompt: string): { args: string[]; input?: string } {
  if (options.host === 'pi') {
    const args = ['-p', '--no-session', '--no-mcp', '--no-skills', '--no-context-files', '--approve'];
    if (options.model) args.push('--model', options.model);
    if (options.mode === 'read-only') args.push('--tools', 'read,grep');
    args.push('--', prompt);
    return { args };
  }
  const args = ['exec', '-C', options.workdir];
  if (options.model) args.push('-m', options.model);
  args.push('-s', options.mode === 'read-only' ? 'read-only' : 'workspace-write', '--ephemeral', '-');
  return {
    args,
    input: prompt,
  };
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
      env: process.env,
      input: invocation.input,
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout: options.timeoutMs,
    });
  } catch (error) {
    thrown = error;
  }

  const durationSeconds = Math.round((Number(process.hrtime.bigint() - started) / 1_000_000_000) * 1_000) / 1_000;
  const spawnError = result?.error as NodeJS.ErrnoException | undefined;
  const childStderr = text(result?.stderr);
  let status: WorkerReport['status'];
  let errorMessage: string | undefined;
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
    if (text(result?.stdout).trim().length === 0) {
      status = 'failed';
      errorMessage = withChildStderr('worker exited 0 with empty output', childStderr);
    } else {
      status = 'success';
    }
  } else {
    status = 'failed';
    errorMessage = withChildStderr(`worker exited with status ${result?.status ?? 'unknown'}`, childStderr);
  }

  const answer = status === 'success' ? text(result?.stdout) : '';
  const report: WorkerReport = {
    host: options.host,
    status,
    model: options.model ?? 'default',
    durationSeconds,
    exitCode: result?.status ?? null,
    signal: result?.signal ?? null,
    answer,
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
