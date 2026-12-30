import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'vitest';

const script = fileURLToPath(new URL('../skills/dev-orchestration/scripts/run-worker.ts', import.meta.url));
type WorkerHost = 'pi' | 'codex' | 'agy' | 'claude';
type Invocation = { args: string[]; cwd: string; input: string; env?: Record<string, string | undefined> };

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-run-worker-')));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workdir = join(root, 'workdir'),
    bin = join(root, 'bin');
  mkdirSync(workdir);
  mkdirSync(bin);
  const paths = { pi: join(bin, 'pi'), codex: join(bin, 'codex'), agy: join(bin, 'agy'), claude: join(bin, 'claude') };
  const records = {
    pi: join(root, 'pi.json'),
    codex: join(root, 'codex.json'),
    agy: join(root, 'agy.json'),
    claude: join(root, 'claude.json'),
  };

  const stub = (host: WorkerHost, opts: { output?: string; input?: boolean; source?: string } = {}) => {
    const input = opts.input ? "readFileSync(0, 'utf8')" : "(!process.stdin.isTTY && fstatSync(0).isFIFO() ? readFileSync(0, 'utf8') : '')";
    const defaultOutput =
      host === 'agy'
        ? `${JSON.stringify({ conversation_id: 'conv-agy-1', status: 'SUCCESS', response: 'agy answer\n', usage: { input_tokens: 10, output_tokens: 5 } })}\n`
        : host === 'claude'
          ? `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'claude answer\n', session_id: 'sess-claude-1', usage: { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 4 } })}\n`
          : 'worker answer\n';
    writeFileSync(
      paths[host],
      `#!${process.execPath}\nconst { fstatSync, readFileSync, writeFileSync } = require('node:fs');\nwriteFileSync(${JSON.stringify(records[host])}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input: ${input}, env: { GEMINI_API_KEY: process.env.GEMINI_API_KEY, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN } }));\n${opts.source ?? ''}\nprocess.stdout.write(${JSON.stringify(opts.output ?? defaultOutput)});\n`,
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
      env: {
        ...process.env,
        PATH: '',
        HOME: root,
        PI_BIN: paths.pi,
        CODEX_BIN: paths.codex,
        AGY_BIN: paths.agy,
        CLAUDE_BIN: paths.claude,
        ...env,
      },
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

  assert.equal(f.run(['--host', 'pi', '-C', f.workdir, '--no-tools', '--effort', 'low', 'inline', 'diff']).status, 0);
  assert.deepEqual(f.invocation('pi').args, [
    '-p',
    '--no-session',
    '--no-mcp',
    '--no-skills',
    '--no-context-files',
    '--approve',
    '--thinking',
    'low',
    '--no-tools',
    '--',
    'inline diff',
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
    [['--host', 'other', '-C', '.', 'p'], 2, /must be pi, codex, agy, or claude/],
    [['--host', 'pi', 'p'], 2, /missing -C/],
    [['--host', 'pi', '-C', '.', '--mode', 'unsafe', 'p'], 2, /mode must be/],
    [['--host', 'codex', '-C', '.', '--effort', 'high', 'p'], 2, /only supported with --host pi, agy, or claude/],
    [['--host', 'pi', '-C', '.', '--no-tools', '--mode', 'write', 'p'], 2, /--no-tools is only supported/],
    [['--host', 'codex', '-C', '.', '--no-tools', 'p'], 2, /--no-tools is only supported/],
    [['--host', 'pi', '-C', '.', '--resume', 'c', 'p'], 2, /only supported with --host agy or claude/],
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

test('Claude dispatch flags, API-key scrubbing, structured_output, and failure modes', (t) => {
  const f = fixture(t);
  f.stub('claude', { input: true });
  const schemaPath = join(f.root, 'schema.json');
  writeFileSync(schemaPath, '{"type":"object","properties":{"verdict":{"type":"string"}}}');
  const ro = f.run(
    [
      '--host',
      'claude',
      '-C',
      f.workdir,
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
      '-r',
      'sess-prev',
      '--json-schema',
      schemaPath,
      '--json',
      'review',
      'changes',
    ],
    undefined,
    { ANTHROPIC_API_KEY: 'scrub-key', ANTHROPIC_AUTH_TOKEN: 'scrub-token' },
  );
  assert.equal(ro.status, 0, ro.stderr);
  const rep = JSON.parse(ro.stdout);
  assert.deepEqual(
    [rep.host, rep.status, rep.conversationId, rep.usage?.input_tokens, rep.usage?.cache_read_tokens],
    ['claude', 'success', 'sess-claude-1', 12, 4],
  );
  const inv = f.invocation('claude');
  assert.equal(inv.input, 'review changes');
  assert.equal(inv.env?.ANTHROPIC_API_KEY, undefined);
  assert.equal(inv.env?.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(inv.args[inv.args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(inv.args[inv.args.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(inv.args[inv.args.indexOf('--effort') + 1], 'high');
  assert.equal(inv.args[inv.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.equal(inv.args[inv.args.indexOf('--allowedTools') + 1], 'Read,Glob,Grep');
  assert.equal(inv.args[inv.args.indexOf('--disallowedTools') + 1], 'Bash,Write,Edit,NotebookEdit,WebFetch,WebSearch,Task,Agent');
  assert.ok(inv.args.includes('--disable-slash-commands'));
  assert.equal(inv.args[inv.args.indexOf('--resume') + 1], 'sess-prev');
  assert.equal(inv.args[inv.args.indexOf('--json-schema') + 1], '{"type":"object","properties":{"verdict":{"type":"string"}}}');

  assert.equal(f.run(['--host', 'claude', '-C', f.workdir, '--mode', 'write', '--allow-slash-commands', 'apply fix']).status, 0);
  const writeInv = f.invocation('claude');
  assert.equal(writeInv.args[writeInv.args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(writeInv.args.includes('--disable-slash-commands'), false);
  assert.equal(writeInv.args.includes('--disallowedTools'), false);

  f.stub('claude', {
    input: true,
    output: `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { verdict: 'pass' }, session_id: 's2' })}\n`,
  });
  const structured = JSON.parse(f.run(['--host', 'claude', '-C', f.workdir, '--json', 'check']).stdout);
  assert.equal(structured.status, 'success');
  assert.deepEqual(JSON.parse(structured.answer), { verdict: 'pass' });

  f.stub('claude', {
    input: true,
    output: `${JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'limit hit' })}\n`,
  });
  const errored = f.run(['--host', 'claude', '-C', f.workdir, '--json', 'prompt']);
  assert.equal(errored.status, 1);
  assert.match(JSON.parse(errored.stdout).error, /claude error error_max_turns/);

  f.stub('claude', {
    input: true,
    output: `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '   ' })}\n`,
  });
  const empty = f.run(['--host', 'claude', '-C', f.workdir, '--json', 'prompt']);
  assert.equal(empty.status, 1);
  assert.match(JSON.parse(empty.stdout).error, /empty output/);

  f.stub('claude', { input: true, output: 'not json at all\n' });
  const badJson = f.run(['--host', 'claude', '-C', f.workdir, '--json', 'prompt']);
  assert.equal(badJson.status, 1);
  assert.match(JSON.parse(badJson.stdout).error, /claude returned no JSON/);

  f.stub('claude', {
    input: true,
    output: `${JSON.stringify([
      { type: 'system', subtype: 'init' },
      { type: 'result', subtype: 'success', is_error: false, result: 'array answer\n', session_id: 's-arr' },
    ])}\n`,
  });
  const arrayRes = JSON.parse(f.run(['--host', 'claude', '-C', f.workdir, '--json', 'prompt']).stdout);
  assert.equal(arrayRes.status, 'success');
  assert.equal(arrayRes.answer, 'array answer\n');
  assert.equal(arrayRes.conversationId, 's-arr');
});

test('run-worker enforces self-checked same-family read-only review guard across hosts', (t) => {
  const f = fixture(t);
  f.stub('claude', { input: true });
  f.stub('codex', { input: true });
  f.stub('agy');

  // Same-family read-only blocked via env or flags (covers hosts without hooks like codex/dsh)
  const blockedCodex = f.run(['--host', 'codex', '-C', f.workdir, 'review'], undefined, { KITTO_CALLER_FAMILY: 'openai' });
  assert.equal(blockedCodex.status, 2);
  assert.match(blockedCodex.stderr, /same-family/);

  const blockedClaude = f.run(['--host', 'claude', '-C', f.workdir, '--caller-model', 'claude-opus-5-5', 'review']);
  assert.equal(blockedClaude.status, 2);
  assert.match(blockedClaude.stderr, /same-family/);

  const blockedAgy = f.run(['--host', 'agy', '-C', f.workdir, '--model', 'gemini-4-neon-high', '--caller-family', 'google', 'review']);
  assert.equal(blockedAgy.status, 2);
  assert.match(blockedAgy.stderr, /same-family/);

  // Unrecognized --model falls back to host default family instead of bypassing fixed-family hosts, and empty env vars do not mask later ones
  const blockedClaudeAlias = f.run(['--host', 'claude', '-C', f.workdir, '--model', 'best', '--caller-family', 'anthropic', 'review']);
  assert.equal(blockedClaudeAlias.status, 2);
  assert.match(blockedClaudeAlias.stderr, /same-family/);

  const blockedCodexAlias = f.run(['--host', 'codex', '-C', f.workdir, '--model', 'future-o5', '--caller-family', 'openai', 'review']);
  assert.equal(blockedCodexAlias.status, 2);
  assert.match(blockedCodexAlias.stderr, /same-family/);

  const blockedEnvFallback = f.run(['--host', 'claude', '-C', f.workdir, 'review'], undefined, {
    AGY_MODEL: '',
    CLAUDE_MODEL: 'claude-opus-5-5',
  });
  assert.equal(blockedEnvFallback.status, 2);
  assert.match(blockedEnvFallback.stderr, /same-family/);

  // Cross-family read-only (including unmapped model on multi-family pi) and same-family write are allowed
  f.stub('pi');
  assert.equal(f.run(['--host', 'pi', '-C', f.workdir, '--model', 'qwen3.8-max', '--caller-family', 'google', 'review']).status, 0);
  assert.equal(f.run(['--host', 'claude', '-C', f.workdir, '--caller-family', 'google', 'review']).status, 0);
  assert.equal(f.run(['--host', 'codex', '-C', f.workdir, '--mode', 'write', '--caller-family', 'openai', 'implement']).status, 0);
});
