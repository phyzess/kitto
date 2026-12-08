import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';

const script = fileURLToPath(new URL('../skills/agy-consult/scripts/agy-ask.ts', import.meta.url));
const apiKeys = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'VERTEX_AI_API_KEY'];

function scratch(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-agy-ask-')));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function answer(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    conversation_id: 'conv-1',
    status: 'SUCCESS',
    response: 'OK\n',
    duration_seconds: 1.5,
    usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 1, cache_read_tokens: 0 },
    ...overrides,
  });
}

type Invocation = { args: string[]; cwd: string; apiKeys: (string | null)[] };
type RunOptions = Omit<SpawnSyncOptionsWithStringEncoding, 'encoding' | 'input'> & { input?: string };

function stub(t: TestContext, output = answer(), ending = '') {
  const dir = scratch(t);
  const binary = join(dir, 'agy');
  const record = join(dir, 'args.json');
  writeFileSync(
    binary,
    `#!${process.execPath}
const { writeFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  args: process.argv.slice(2),
  cwd: process.cwd(),
  apiKeys: ${JSON.stringify(apiKeys)}.map((key) => process.env[key] ?? null),
}));
process.stdout.write(${JSON.stringify(output + '\n')});
${ending}
`,
  );
  chmodSync(binary, 0o755);
  return {
    dir,
    binary,
    invocation: (): Invocation => JSON.parse(readFileSync(record, 'utf8')),
    run: (args: string[], options: RunOptions = {}): SpawnSyncReturns<string> =>
      run(args, { ...options, env: { AGY_BIN: binary, ...options.env } }),
  };
}

function run(args: string[], { input, ...options }: RunOptions = {}, nodeArgs: string[] = []): SpawnSyncReturns<string> {
  const nodeCommand = [process.execPath, ...nodeArgs, script, ...args];
  const [command, ...commandArgs] =
    input === undefined ? nodeCommand : ['/bin/sh', '-c', 'printf "%s" "$1" | (shift; "$@")', 'sh', input, ...nodeCommand];
  return spawnSync(command, commandArgs, {
    ...options,
    encoding: 'utf8',
    env: { PATH: '', ...options.env },
  });
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

test('agy-ask passes the pinned defaults and read-only settings, scrubs Google API keys, and separates the answer from metadata', (t) => {
  const fake = stub(t);
  const result = fake.run(['-C', fake.dir, 'name a color'], {
    env: Object.fromEntries(apiKeys.map((key) => [key, 'must-not-leak'])),
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'OK\n');
  assert.match(result.stderr, /agy SUCCESS \| gemini-4-neon-high \| in 10 out 2 think 1 cache 0 \| 1.5s \| conv conv-1/);

  const { args, cwd, apiKeys: receivedKeys } = fake.invocation();
  assert.deepEqual(
    receivedKeys,
    apiKeys.map(() => null),
  );
  assert.deepEqual(args.slice(0, 6), ['-p', 'name a color', '--output-format', 'json', '--model', 'gemini-4-neon-high']);
  assert.equal(flag(args, '--effort'), undefined);
  assert.equal(flag(args, '--print-timeout'), '15m');
  assert.equal(flag(args, '--add-dir'), cwd);
  const settings = JSON.parse(flag(args, '--settings') ?? '');
  assert.ok(settings.permissions.allow.includes('read_file(*)'));
  for (const rule of ['command(find)', 'command(git branch)', 'command(git remote)']) {
    assert.equal(settings.permissions.allow.includes(rule), false, rule);
  }
  for (const rule of [
    'write_file(*)',
    'edit_file(*)',
    'command(python3)',
    'command(git apply)',
    'command(xargs)',
    'command(awk)',
    'command(git diff --output)',
    'command(git log --output)',
    'command(git show --output)',
  ]) {
    assert.ok(settings.permissions.deny.includes(rule), rule);
  }
  assert.equal(Object.hasOwn(settings, 'allowNonWorkspaceAccess'), false);
});

test('agy-ask prints a structured JSON response as one line', (t) => {
  const result = stub(t, answer({ response: { ok: true } })).run(['prompt']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '{"ok":true}\n');
});

test('agy-ask help mentions AGY_BIN', () => {
  const result = run(['--help']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\bAGY_BIN\b/);
});

test('agy-ask rejects an unknown flag with exit 64', () => {
  const result = run(['--bogus']);

  assert.equal(result.status, 64);
  assert.match(result.stderr, /unknown flag --bogus/);
});

test('agy-ask forwards the resume ID as --conversation', (t) => {
  const fake = stub(t);
  const result = fake.run(['-r', 'conv-42', 'prompt']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(flag(fake.invocation().args, '--conversation'), 'conv-42');
});

test.for([
  {
    args: ['  Review this diff  '],
    input: ' diff --git a/file b/file\n\n',
    expected: 'Review this diff\n\n<stdin>\n diff --git a/file b/file\n</stdin>',
  },
  { args: [], input: '  Explain this code.\n\n', expected: '  Explain this code.' },
  { args: ['Review this diff'], input: ' \n\t', expected: 'Review this diff' },
])('agy-ask passes positional and piped context through -p ($expected)', ({ args, input, expected }, t) => {
  const fake = stub(t);
  const result = fake.run(['-C', fake.dir, ...args], { input });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(flag(fake.invocation().args, '-p'), expected);
});

test('agy-ask rejects an empty prompt and blank stdin', () => {
  const result = run(['  '], { input: '\n\t' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /empty prompt/);
});

test('agy-ask rejects a piped prompt over 100 KiB before spawning', (t) => {
  const fake = stub(t);
  const result = fake.run([], { input: 'é'.repeat((100 * 1024) / 2 + 1) });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /prompt exceeds 102400 bytes/);
  assert.deepEqual(readdirSync(fake.dir), ['agy']);
});

test('agy-ask omits the permission override with --write', (t) => {
  const fake = stub(t);
  const result = fake.run(['--write', 'prompt']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fake.invocation().args.includes('--settings'), false);
});

test.for([
  { args: [], env: {}, effort: undefined, label: 'gemini-4-hydrogen-high' },
  { args: ['-e', 'medium'], env: {}, effort: 'medium', label: 'gemini-4-hydrogen-high/medium' },
  { args: [], env: { AGY_ASK_EFFORT: 'low' }, effort: 'low', label: 'gemini-4-hydrogen-high/low' },
])('agy-ask handles the model and effort as $label', ({ args, env, effort, label }, t) => {
  const fake = stub(t);
  const result = fake.run(['-m', 'gemini-4-hydrogen-high', ...args, 'prompt'], { env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(flag(fake.invocation().args, '--effort'), effort);
  assert.ok(result.stderr.startsWith(`agy SUCCESS | ${label} |`), result.stderr);
});

test.for([
  { value: '60', normalized: '60s', timeout: 180_000 },
  { value: '30ms', normalized: '30ms', timeout: 120_030 },
  { value: '0', normalized: '0', timeout: undefined },
  { value: '0s', normalized: '0s', timeout: undefined },
])('agy-ask maps $value to print timeout $normalized and child timeout $timeout', ({ value, normalized, timeout }, t) => {
  const fake = stub(t);
  const preload = join(fake.dir, 'observe-spawn.mjs');
  writeFileSync(
    preload,
    `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawnSync;
childProcess.spawnSync = (command, args, options) => {
  process.stderr.write('child timeout: ' + options.timeout + '\\n');
  return spawn(command, args, options);
};
syncBuiltinESMExports();
`,
  );
  const result = run(['-t', value, 'prompt'], { env: { AGY_BIN: fake.binary } }, ['--import', preload]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(flag(fake.invocation().args, '--print-timeout'), normalized);
  assert.match(result.stderr, new RegExp(`^child timeout: ${timeout}$`, 'm'));
});

test('agy-ask rejects an invalid duration before spawning', () => {
  const result = run(['-t', '1.5m', 'prompt']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /cannot parse duration: 1\.5m/);
});

test('agy-ask rejects a duration beyond the supported timeout', (t) => {
  const result = stub(t).run(['-t', '1000h', 'prompt']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /duration exceeds maximum/);
});

test('agy-ask resolves relative schema and binary paths from the caller while agy runs in -C', (t) => {
  const fake = stub(t);
  const workdir = join(fake.dir, 'other');
  const schema = join(fake.dir, 'schema.json');
  mkdirSync(workdir);
  writeFileSync(schema, '{}');
  writeFileSync(join(workdir, 'schema.json'), '{}');
  const result = fake.run(['-C', 'other', '--json-schema', './schema.json', 'prompt'], {
    cwd: fake.dir,
    env: { AGY_BIN: './agy' },
  });

  assert.equal(result.status, 0, result.stderr);
  const { args, cwd } = fake.invocation();
  assert.equal(cwd, workdir);
  assert.equal(flag(args, '--add-dir'), workdir);
  assert.equal(flag(args, '--json-schema'), schema);
});

test('agy-ask rejects a missing schema file', (t) => {
  const fake = stub(t);
  const result = fake.run(['--json-schema', './missing.json', 'prompt'], { cwd: fake.dir });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /schema file not found: \.\/missing\.json/);
});

test('agy-ask forwards inline JSON schema verbatim', (t) => {
  const fake = stub(t);
  const schema = '{"type":"object"}';
  const result = fake.run(['-C', fake.dir, '--json-schema', schema, 'prompt']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(flag(fake.invocation().args, '--json-schema'), schema);
});

test.for(['missing', 'file'])('agy-ask rejects a -C target that is %s', (dir, t) => {
  const cwd = scratch(t);
  writeFileSync(join(cwd, 'file'), '');
  const result = run(['-C', dir, 'prompt'], { cwd });

  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes(`cannot enter directory: ${dir}`), result.stderr);
});

test('agy-ask prefers a PATH executable to the home fallback', (t) => {
  const fake = stub(t);
  const home = scratch(t);
  const fallback = join(home, '.local', 'bin');
  mkdirSync(fallback, { recursive: true });
  writeFileSync(join(fallback, 'agy'), `#!${process.execPath}\nprocess.exit(9);\n`, { mode: 0o755 });
  const result = run(['-C', home, 'prompt'], { cwd: fake.dir, env: { HOME: home, PATH: '.' } });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'OK\n');
  assert.equal(fake.invocation().cwd, home);
});

test('agy-ask with an empty PATH uses the home fallback instead of ./agy', (t) => {
  const fake = stub(t);
  const home = scratch(t);
  const fallback = join(home, '.local', 'bin');
  mkdirSync(fallback, { recursive: true });
  const output = answer({ response: 'home fallback\n' });
  writeFileSync(join(fallback, 'agy'), `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(output)});\n`, { mode: 0o755 });
  const result = run(['prompt'], { cwd: fake.dir, env: { HOME: home, PATH: '' } });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'home fallback\n');
});

test.for([
  { output: answer({ response: '' }), ending: '', diagnostic: /empty answer[\s\S]*tool call may have been denied/ },
  { output: answer(), ending: 'process.stderr.write("failed"); process.exitCode = 7;', diagnostic: /agy exited 7\nfailed/ },
  { output: 'bad output', ending: '', diagnostic: /agy returned no JSON/ },
  { output: answer({ status: 'FAILED' }), ending: '', diagnostic: /agy status FAILED/ },
  { output: '', ending: 'process.kill(process.pid, "SIGTERM");', diagnostic: /agy terminated by signal SIGTERM/ },
])('agy-ask reports a child failure matching $diagnostic', ({ output, ending, diagnostic }, t) => {
  const result = stub(t, output, ending).run(['prompt']);

  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, diagnostic);
});

test('agy-ask selftest runs without agy or a prompt and removes its temporary directory', (t) => {
  const dir = scratch(t);
  const result = run(['--selftest'], { env: { TMPDIR: dir, AGY_BIN: './does-not-exist' } });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'selftest-ok\n');
  assert.deepEqual(readdirSync(dir), []);
});

test.for([false, true])('agy-ask cleans up selftest files on a spawn failure (throws: %s)', (throws, t) => {
  const dir = scratch(t);
  const preload = join(dir, 'fail-spawn.mjs');
  writeFileSync(
    preload,
    `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
childProcess.spawnSync = () => {
  const error = Object.assign(new Error('simulated spawn error'), { code: 'ETIMEDOUT' });
  if (${throws}) throw error;
  return { error };
};
syncBuiltinESMExports();
`,
  );
  const result = run(['--selftest', '-t', '60'], { env: { TMPDIR: dir } }, ['--import', preload]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, throws ? /simulated spawn error/ : /agy timed out \(print timeout: 60s\); raise -t/);
  assert.deepEqual(readdirSync(dir), ['fail-spawn.mjs']);
});
