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

type Invocation = { args: string[]; cwd: string; input: string; env?: Record<string, string | undefined> };
type StubOptions = { output?: string; input?: boolean; source?: string };
type WorkerHost = 'pi' | 'codex' | 'agy';

type Fixture = {
  root: string;
  workdir: string;
  pi: string;
  codex: string;
  agy: string;
  piRecord: string;
  codexRecord: string;
  agyRecord: string;
  stub: (host: WorkerHost, options?: StubOptions) => string;
  invocation: (host: WorkerHost) => Invocation;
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
  const agy = join(bin, 'agy');
  const piRecord = join(root, 'pi.json');
  const codexRecord = join(root, 'codex.json');
  const agyRecord = join(root, 'agy.json');

  const stub = (host: WorkerHost, options: StubOptions = {}) => {
    const binary = host === 'pi' ? pi : host === 'codex' ? codex : agy;
    const record = host === 'pi' ? piRecord : host === 'codex' ? codexRecord : agyRecord;
    const input = options.input
      ? "readFileSync(0, 'utf8')"
      : "(!process.stdin.isTTY && fstatSync(0).isFIFO() ? readFileSync(0, 'utf8') : '')";
    const defaultOutput =
      host === 'agy'
        ? `${JSON.stringify({
            conversation_id: 'conv-agy-1',
            status: 'SUCCESS',
            response: 'agy answer\n',
            usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 3 },
          })}\n`
        : 'worker answer\n';
    const source = `#!${process.execPath}
const { fstatSync, readFileSync, writeFileSync } = require('node:fs');
const invocation = { args: process.argv.slice(2), cwd: process.cwd(), input: ${input}, env: { GEMINI_API_KEY: process.env.GEMINI_API_KEY } };
writeFileSync(${JSON.stringify(record)}, JSON.stringify(invocation));
${options.source ?? ''}
process.stdout.write(${JSON.stringify(options.output ?? defaultOutput)});
`;
    writeFileSync(binary, source, { mode: 0o755 });
    chmodSync(binary, 0o755);
    return binary;
  };

  const invocation = (host: WorkerHost) =>
    JSON.parse(readFileSync(host === 'pi' ? piRecord : host === 'codex' ? codexRecord : agyRecord, 'utf8')) as Invocation;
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
        AGY_BIN: agy,
        ...env,
      },
      ...(input === undefined ? {} : { input }),
      timeout: 5000,
    };
    return spawnSync(process.execPath, [script, ...args], options);
  };

  return { root, workdir, pi, codex, agy, piRecord, codexRecord, agyRecord, stub, invocation, run };
}

test('Pi read-only dispatch uses the clean headless flags, model, tools, and workdir', (t) => {
  const f = fixture(t);
  f.stub('pi');
  const result = f.run(['--host', 'pi', '-C', f.workdir, '--model', 'pi-model', 'review', 'the', 'diff']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'worker answer\n');
  assert.match(result.stderr, /^worker pi success \| pi-model \| \d+\.\d{3}s\n$/);
  assert.deepEqual(f.invocation('pi').args, [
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
  ]);
  assert.equal(f.invocation('pi').cwd, f.workdir);
  assert.equal(f.invocation('pi').input, '');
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
  assert.deepEqual(f.invocation('codex').args, ['exec', '-C', f.workdir, '-s', sandbox, '--ephemeral', '-']);
  assert.equal(f.invocation('codex').cwd, f.workdir);
  assert.equal(f.invocation('codex').input, 'prompt from stdin');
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

test('Agy dispatch parses JSON output, enforces read-only settings, scrubs API keys, and supports effort, schema, and slash opt-in', (t) => {
  const f = fixture(t);
  f.stub('agy');
  const ro = f.run(
    [
      '--host',
      'agy',
      '-C',
      f.workdir,
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
      '-r',
      'conv-42',
      '--json-schema',
      '{"type":"string"}',
      '--json',
      'review',
      'changes',
    ],
    undefined,
    { GEMINI_API_KEY: 'should-be-scrubbed' },
  );
  assert.equal(ro.status, 0, ro.stderr);
  const report = JSON.parse(ro.stdout) as {
    host: string;
    status: string;
    answer: string;
    conversationId?: string;
    usage?: { input_tokens?: number };
  };
  assert.equal(report.host, 'agy');
  assert.equal(report.status, 'success');
  assert.equal(report.answer, 'agy answer\n');
  assert.equal(report.conversationId, 'conv-agy-1');
  assert.equal(report.usage?.input_tokens, 10);
  const inv = f.invocation('agy');
  assert.equal(inv.env?.GEMINI_API_KEY, undefined);
  assert.ok(inv.args.includes('--disable-slash-commands'));
  assert.ok(inv.args.includes('--settings'));
  assert.equal(inv.args[inv.args.indexOf('--mode') + 1], 'plan');
  assert.ok(inv.args.includes('--effort'));
  assert.equal(inv.args[inv.args.indexOf('--conversation') + 1], 'conv-42');
  assert.ok(inv.args.includes('--json-schema'));

  const rw = f.run(['--host', 'agy', '-C', f.workdir, '--mode', 'write', '--allow-slash-commands', '/goal fix tests']);
  assert.equal(rw.status, 0, rw.stderr);
  const rwInv = f.invocation('agy');
  assert.equal(rwInv.args.includes('--settings'), false);
  assert.equal(rwInv.args[rwInv.args.indexOf('--mode') + 1], 'accept-edits');
  assert.equal(rwInv.args.includes('--disable-slash-commands'), false);

  f.stub('agy', { output: `${JSON.stringify({ status: 'ERROR', response: '' })}\n` });
  const failed = f.run(['--host', 'agy', '-C', f.workdir, '--json', 'prompt']);
  assert.equal(failed.status, 1);
  assert.match((JSON.parse(failed.stdout) as { error?: string }).error ?? '', /agy status ERROR/);
});

test.for([
  { args: [], status: 2, message: /missing --host/ },
  { args: ['--host', 'other', '-C', '.', 'prompt'], status: 2, message: /must be pi, codex, or agy/ },
  { args: ['--host', 'pi', 'prompt'], status: 2, message: /missing -C/ },
  { args: ['--host', 'pi', '-C', '.', '--mode', 'unsafe', 'prompt'], status: 2, message: /mode must be/ },
  { args: ['--host', 'pi', '-C', '.', '--effort', 'high', 'prompt'], status: 2, message: /only supported with --host agy/ },
  { args: ['--host', 'pi', '-C', '.', '--resume', 'conv-1', 'prompt'], status: 2, message: /only supported with --host agy/ },
  { args: ['--host', 'agy', '-C', '.', '--effort', 'turbo', 'prompt'], status: 2, message: /--effort must be/ },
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
