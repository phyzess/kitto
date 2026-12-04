import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';

const script = fileURLToPath(new URL('../skills/dev-orchestration/scripts/run-worker.ts', import.meta.url));

type Invocation = { args: string[]; cwd: string; input: string };
type StubOptions = { output?: string; input?: boolean; source?: string };

type Fixture = {
  root: string;
  workdir: string;
  pi: string;
  codex: string;
  piRecord: string;
  codexRecord: string;
  stub: (host: 'pi' | 'codex', options?: StubOptions) => string;
  invocation: (host: 'pi' | 'codex') => Invocation;
  run: (args: string[], input?: string, env?: NodeJS.ProcessEnv) => SpawnSyncReturns<string>;
};

function fixture(t: TestContext): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-run-worker-')));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workdir = join(root, 'workdir');
  const bin = join(root, 'bin');
  mkdirSync(workdir);
  mkdirSync(bin);
  const pi = join(bin, 'pi');
  const codex = join(bin, 'codex');
  const piRecord = join(root, 'pi.json');
  const codexRecord = join(root, 'codex.json');

  const stub = (host: 'pi' | 'codex', options: StubOptions = {}) => {
    const binary = host === 'pi' ? pi : codex;
    const record = host === 'pi' ? piRecord : codexRecord;
    const input = options.input
      ? "readFileSync(0, 'utf8')"
      : "(!process.stdin.isTTY && fstatSync(0).isFIFO() ? readFileSync(0, 'utf8') : '')";
    const source = `#!${process.execPath}
const { fstatSync, readFileSync, writeFileSync } = require('node:fs');
const invocation = { args: process.argv.slice(2), cwd: process.cwd(), input: ${input} };
writeFileSync(${JSON.stringify(record)}, JSON.stringify(invocation));
${options.source ?? ''}
process.stdout.write(${JSON.stringify(options.output ?? 'worker answer\n')});
`;
    writeFileSync(binary, source, { mode: 0o755 });
    chmodSync(binary, 0o755);
    return binary;
  };

  const invocation = (host: 'pi' | 'codex') => JSON.parse(readFileSync(host === 'pi' ? piRecord : codexRecord, 'utf8')) as Invocation;
  const run = (args: string[], input?: string, env: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> => {
    const options: SpawnSyncOptionsWithStringEncoding = {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: '',
        HOME: root,
        PI_BIN: pi,
        CODEX_BIN: codex,
        ...env,
      },
      ...(input === undefined ? {} : { input }),
      timeout: 5000,
    };
    return spawnSync(process.execPath, [script, ...args], options);
  };

  return { root, workdir, pi, codex, piRecord, codexRecord, stub, invocation, run };
}

test('Pi read-only dispatch uses the clean headless flags, model, tools, and workdir', (t) => {
  const f = fixture(t);
  f.stub('pi');
  const result = f.run(['--host', 'pi', '-C', f.workdir, '--model', 'pi-model', 'review', 'the', 'diff']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'worker answer\n');
  assert.match(result.stderr, /^worker pi success \| pi-model \| \d+\.\d{3}s\n$/);
  assert.deepEqual(f.invocation('pi'), {
    args: [
      '-p',
      '--no-session',
      '--no-mcp',
      '--no-skills',
      '--no-context-files',
      '--approve',
      '--model',
      'pi-model',
      '--tools',
      'read,grep',
      '--',
      'review the diff',
    ],
    cwd: f.workdir,
    input: '',
  });
});

test('Pi write mode omits read-only tools', (t) => {
  const f = fixture(t);
  f.stub('pi');
  const result = f.run(['--host', 'pi', '-C', f.workdir, '--mode', 'write', 'make', 'the', 'change']);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.invocation('pi').args, [
    '-p',
    '--no-session',
    '--no-mcp',
    '--no-skills',
    '--no-context-files',
    '--approve',
    '--',
    'make the change',
  ]);
});

test.for([
  { mode: 'read-only' as const, sandbox: 'read-only' },
  { mode: 'write' as const, sandbox: 'workspace-write' },
])('Codex $mode dispatch passes the prompt on stdin and uses the matching sandbox', ({ mode, sandbox }, t) => {
  const f = fixture(t);
  f.stub('codex', { input: true });
  const result = f.run(['--host', 'codex', '-C', f.workdir, '--mode', mode], 'prompt from stdin');

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'worker answer\n');
  assert.deepEqual(f.invocation('codex'), {
    args: ['exec', '-C', f.workdir, '-s', sandbox, '--ephemeral', '-'],
    cwd: f.workdir,
    input: 'prompt from stdin',
  });
});

test('Codex forwards --model as -m', (t) => {
  const f = fixture(t);
  f.stub('codex', { input: true });
  const result = f.run(['--host', 'codex', '-C', f.workdir, '--model', 'codex-model'], 'prompt');

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.invocation('codex').args, ['exec', '-C', f.workdir, '-m', 'codex-model', '-s', 'read-only', '--ephemeral', '-']);
});

test('prompt-file supplies a Pi prompt without changing the caller directory', (t) => {
  const f = fixture(t);
  const promptFile = join(f.root, 'prompt.md');
  f.stub('pi');
  writeFileSync(promptFile, 'prompt from file\n');
  const result = f.run(['--host', 'pi', '-C', f.workdir, '--prompt-file', promptFile]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.invocation('pi').args.at(-1), 'prompt from file\n');
  assert.equal(f.invocation('pi').cwd, f.workdir);
});

test('JSON output contains the answer and execution metadata without the human status line', (t) => {
  const f = fixture(t);
  f.stub('pi', { output: 'structured answer' });
  const result = f.run(['--host', 'pi', '-C', f.workdir, '--json', 'prompt']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    host: 'pi',
    status: 'success',
    model: 'default',
    durationSeconds: JSON.parse(result.stdout).durationSeconds,
    exitCode: 0,
    signal: null,
    answer: 'structured answer',
  });
});

test('timeout, nonzero exit, and signal termination return exit code 1 with clear status', (t) => {
  const timeout = fixture(t);
  timeout.stub('pi', { source: 'setTimeout(() => process.exit(0), 1000);' });
  const timed = timeout.run(['--host', 'pi', '-C', timeout.workdir, '--timeout', '20ms', 'prompt']);
  assert.equal(timed.status, 1);
  assert.equal(timed.stdout, '');
  assert.match(timed.stderr, /^worker pi timeout \(worker timed out after 20ms\) \| default \| \d+\.\d{3}s\n$/);

  const failed = fixture(t);
  failed.stub('pi', { source: "process.stderr.write('child diagnostic\\n'); process.exit(7);" });
  const failure = failed.run(['--host', 'pi', '-C', failed.workdir, 'prompt']);
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /worker pi failed \(worker exited with status 7; child stderr: child diagnostic\)/);

  assert.match(failure.stderr, /child diagnostic/);

  const jsonFailure = fixture(t);
  jsonFailure.stub('pi', { source: "process.stderr.write('child diagnostic\\n'); process.exit(7);" });
  const json = jsonFailure.run(['--host', 'pi', '-C', jsonFailure.workdir, '--json', 'prompt']);
  assert.equal(json.status, 1);
  assert.equal(json.stderr, '');
  const report = JSON.parse(json.stdout) as { error?: string };
  assert.match(report.error ?? '', /child diagnostic/);
  const signaled = fixture(t);
  signaled.stub('pi', { source: "process.kill(process.pid, 'SIGTERM');" });
  const signal = signaled.run(['--host', 'pi', '-C', signaled.workdir, 'prompt']);
  assert.equal(signal.status, 1);
  assert.match(signal.stderr, /worker pi signal \(worker terminated by signal SIGTERM\)/);

  const emptyExitZero = fixture(t);
  emptyExitZero.stub('pi', { output: '   \n' });
  const emptyResult = emptyExitZero.run(['--host', 'pi', '-C', emptyExitZero.workdir, '--json', 'prompt']);
  assert.equal(emptyResult.status, 1);
  const emptyJson = JSON.parse(emptyResult.stdout) as { status: string; error?: string; answer: string };
  assert.equal(emptyJson.status, 'failed');
  assert.equal(emptyJson.answer, '');
  assert.match(emptyJson.error ?? '', /worker exited 0 with empty output/);
});

test.for([
  { args: [], status: 2, message: /missing --host/ },
  { args: ['--host', 'other', '-C', '.', 'prompt'], status: 2, message: /must be pi or codex/ },
  { args: ['--host', 'pi', 'prompt'], status: 2, message: /missing -C/ },
  { args: ['--host', 'pi', '-C', '.', '--mode', 'unsafe', 'prompt'], status: 2, message: /mode must be/ },
  { args: ['--host', 'pi', '-C', '.', '--timeout', '1.5m', 'prompt'], status: 2, message: /cannot parse duration/ },
  { args: ['--host', 'pi', '-C', '.', '--prompt-file', './missing-prompt'], status: 2, message: /cannot read prompt file/ },
  { args: ['--host', 'pi', '-C', '.'], status: 2, message: /empty prompt/ },
])('bad usage returns exit code $status ($message)', ({ args, status, message }, t) => {
  const f = fixture(t);
  f.stub('pi');
  const result = f.run(args);

  assert.equal(result.status, status);
  assert.match(result.stderr, message);
});

test('unknown flags return exit code 64', (t) => {
  const f = fixture(t);
  f.stub('pi');
  const result = f.run(['--host', 'pi', '-C', f.workdir, '--not-a-worker-option', 'prompt']);

  assert.equal(result.status, 64);
  assert.match(result.stderr, /unknown flag --not-a-worker-option/);
});
