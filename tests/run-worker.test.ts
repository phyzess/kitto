import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'vitest';

const script = fileURLToPath(new URL('../skills/dev-orchestration/scripts/run-worker.ts', import.meta.url));
type WorkerHost = 'pi' | 'codex' | 'agy';
type Invocation = { args: string[]; cwd: string; input: string; env?: Record<string, string | undefined> };

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-run-worker-')));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workdir = join(root, 'workdir'),
    bin = join(root, 'bin');
  mkdirSync(workdir);
  mkdirSync(bin);
  const paths = { pi: join(bin, 'pi'), codex: join(bin, 'codex'), agy: join(bin, 'agy') };
  const records = { pi: join(root, 'pi.json'), codex: join(root, 'codex.json'), agy: join(root, 'agy.json') };

  const stub = (host: WorkerHost, opts: { output?: string; input?: boolean; source?: string } = {}) => {
    const input = opts.input ? "readFileSync(0, 'utf8')" : "(!process.stdin.isTTY && fstatSync(0).isFIFO() ? readFileSync(0, 'utf8') : '')";
    const defaultOutput =
      host === 'agy'
        ? `${JSON.stringify({ conversation_id: 'conv-agy-1', status: 'SUCCESS', response: 'agy answer\n', usage: { input_tokens: 10, output_tokens: 5 } })}\n`
        : 'worker answer\n';
    writeFileSync(
      paths[host],
      `#!${process.execPath}\nconst { fstatSync, readFileSync, writeFileSync } = require('node:fs');\nwriteFileSync(${JSON.stringify(records[host])}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input: ${input}, env: { GEMINI_API_KEY: process.env.GEMINI_API_KEY } }));\n${opts.source ?? ''}\nprocess.stdout.write(${JSON.stringify(opts.output ?? defaultOutput)});\n`,
      { mode: 0o755 },
    );
    chmodSync(paths[host], 0o755);
  };
  const invocation = (host: WorkerHost) => JSON.parse(readFileSync(records[host], 'utf8')) as Invocation;
  const run = (args: string[], input?: string, env: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, PATH: '', HOME: root, PI_BIN: paths.pi, CODEX_BIN: paths.codex, AGY_BIN: paths.agy, ...env },
      ...(input === undefined ? {} : { input }),
    });
  return { root, workdir, stub, invocation, run };
}

test('Pi and Codex dispatch flags, stdin, prompt-file, and JSON output', (t) => {
  const f = fixture(t);
  f.stub('pi');
  const ro = f.run(['--host', 'pi', '-C', f.workdir, '--model', 'pi-model', 'review', 'the', 'diff']);
  assert.equal(ro.status, 0, ro.stderr);
  assert.match(ro.stderr, /^worker pi success \| pi-model \| \d+\.\d{3}s\n$/);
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

  assert.equal(f.run(['--host', 'pi', '-C', f.workdir, '--mode', 'write', 'make', 'the', 'change']).status, 0);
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

  const promptFile = join(f.root, 'prompt.md');
  writeFileSync(promptFile, 'prompt from file\n');
  assert.equal(f.run(['--host', 'pi', '-C', f.workdir, '--prompt-file', promptFile]).status, 0);
  assert.equal(f.invocation('pi').args.at(-1), 'prompt from file\n');

  f.stub('pi', { output: 'structured answer' });
  const js = f.run(['--host', 'pi', '-C', f.workdir, '--json', 'prompt']);
  assert.equal(js.stderr, '');
  assert.equal(JSON.parse(js.stdout).answer, 'structured answer');

  f.stub('codex', { input: true });
  for (const [mode, sandbox] of [
    ['read-only', 'read-only'],
    ['write', 'workspace-write'],
  ] as const) {
    assert.equal(f.run(['--host', 'codex', '-C', f.workdir, '--mode', mode], 'prompt from stdin').status, 0);
    assert.deepEqual(f.invocation('codex').args, ['exec', '-C', f.workdir, '-s', sandbox, '--ephemeral', '-']);
    assert.equal(f.invocation('codex').input, 'prompt from stdin');
  }
  assert.equal(f.run(['--host', 'codex', '-C', f.workdir, '--model', 'codex-model'], 'prompt').status, 0);
  assert.deepEqual(f.invocation('codex').args, ['exec', '-C', f.workdir, '-m', 'codex-model', '-s', 'read-only', '--ephemeral', '-']);
});

test('Agy dispatch, failure modes, and usage validation', (t) => {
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
    { GEMINI_API_KEY: 'scrub' },
  );
  assert.equal(ro.status, 0, ro.stderr);
  const rep = JSON.parse(ro.stdout);
  assert.deepEqual([rep.host, rep.status, rep.conversationId, rep.usage?.input_tokens], ['agy', 'success', 'conv-agy-1', 10]);
  const inv = f.invocation('agy');
  assert.equal(inv.env?.GEMINI_API_KEY, undefined);
  assert.ok(inv.args.includes('--disable-slash-commands') && inv.args.includes('--settings') && inv.args.includes('--json-schema'));
  assert.equal(inv.args[inv.args.indexOf('--mode') + 1], 'plan');

  assert.equal(f.run(['--host', 'agy', '-C', f.workdir, '--mode', 'write', '--allow-slash-commands', '/goal fix']).status, 0);
  assert.equal(f.invocation('agy').args[f.invocation('agy').args.indexOf('--mode') + 1], 'accept-edits');
  assert.equal(f.invocation('agy').args.includes('--disable-slash-commands'), false);

  f.stub('agy', { output: `${JSON.stringify({ status: 'ERROR', response: '' })}\n` });
  assert.match(JSON.parse(f.run(['--host', 'agy', '-C', f.workdir, '--json', 'prompt']).stdout).error, /agy status ERROR/);

  f.stub('pi', { source: 'setTimeout(() => process.exit(0), 1000);' });
  assert.match(f.run(['--host', 'pi', '-C', f.workdir, '--timeout', '20ms', 'prompt']).stderr, /worker pi timeout/);
  f.stub('pi', { source: "process.stderr.write('child diagnostic\\n'); process.exit(7);" });
  assert.match(f.run(['--host', 'pi', '-C', f.workdir, 'prompt']).stderr, /child diagnostic/);
  assert.match(JSON.parse(f.run(['--host', 'pi', '-C', f.workdir, '--json', 'prompt']).stdout).error, /child diagnostic/);
  f.stub('pi', { source: "process.kill(process.pid, 'SIGTERM');" });
  assert.match(f.run(['--host', 'pi', '-C', f.workdir, 'prompt']).stderr, /terminated by signal SIGTERM/);
  f.stub('pi', { output: '   \n' });
  assert.match(JSON.parse(f.run(['--host', 'pi', '-C', f.workdir, '--json', 'prompt']).stdout).error, /empty output/);

  for (const [args, status, msg] of [
    [[], 2, /missing --host/],
    [['--host', 'other', '-C', '.', 'p'], 2, /must be pi, codex, or agy/],
    [['--host', 'pi', 'p'], 2, /missing -C/],
    [['--host', 'pi', '-C', '.', '--mode', 'unsafe', 'p'], 2, /mode must be/],
    [['--host', 'pi', '-C', '.', '--effort', 'high', 'p'], 2, /only supported with --host agy/],
    [['--host', 'pi', '-C', '.', '--resume', 'c', 'p'], 2, /only supported with --host agy/],
    [['--host', 'agy', '-C', '.', '--effort', 'turbo', 'p'], 2, /--effort must be/],
    [['--host', 'pi', '-C', '.', '--timeout', '1.5m', 'p'], 2, /cannot parse duration/],
    [['--host', 'pi', '-C', '.', '--prompt-file', './missing'], 2, /cannot read prompt file/],
    [['--host', 'pi', '-C', '.'], 2, /empty prompt/],
    [['--host', 'pi', '-C', f.workdir, '--not-a-worker-option', 'p'], 64, /unknown flag/],
  ] as const) {
    const r = f.run([...args]);
    assert.equal(r.status, status);
    assert.match(r.stderr, msg);
  }
});
