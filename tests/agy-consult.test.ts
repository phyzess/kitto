import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import type { TestContext } from 'vitest';

const script = new URL('../skills/agy-consult/agy-ask.mjs', import.meta.url).pathname;

function stub(t: TestContext, document: object) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-agy-ask-')));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const binary = join(home, 'agy');
  const record = join(home, 'args.json');
  writeFileSync(
    binary,
    `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), geminiKey: process.env.GEMINI_API_KEY ?? null }));
process.stdout.write(${JSON.stringify(`${JSON.stringify(document)}\n`)});
`,
  );
  chmodSync(binary, 0o755);
  return { home, binary, record };
}

function answer(overrides: Record<string, unknown>) {
  return {
    conversation_id: 'conv-1',
    status: 'SUCCESS',
    response: 'OK\n',
    duration_seconds: 1.5,
    num_turns: 1,
    usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 1, cache_read_tokens: 0, total_tokens: 12 },
    ...overrides,
  };
}

test('agy-ask passes the pinned model, effort and read-only permissions and prints the answer', (t) => {
  const { binary, record } = stub(t, answer({}));
  const result = spawnSync(process.execPath, [script, '-C', process.cwd(), 'name a color'], {
    encoding: 'utf8',
    env: { ...process.env, AGY_BIN: binary, GEMINI_API_KEY: 'must-not-leak' },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'OK\n');
  assert.match(result.stderr, /agy SUCCESS \| gemini-4-neon\/high \|/);
  assert.match(result.stderr, /conv conv-1/);

  const recorded = JSON.parse(readFileSync(record, 'utf8'));
  assert.equal(recorded.geminiKey, null);
  assert.deepEqual(recorded.args.slice(0, 7), ['-p', 'name a color', '--output-format', 'json', '--model', 'gemini-4-neon', '--effort']);
  const settings = JSON.parse(recorded.args[recorded.args.indexOf('--settings') + 1]);
  assert.ok(settings.permissions.allow.includes('read_file(*)'));
});

test('agy-ask fails on an empty answer and names the likely cause', (t) => {
  const { binary } = stub(t, answer({ response: '' }));
  const result = spawnSync(process.execPath, [script, 'name a color'], {
    encoding: 'utf8',
    env: { ...process.env, AGY_BIN: binary },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /empty answer/);
});

test('agy-ask selftest runs without an installed agy', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-agy-ask-empty-')));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [script, '--selftest', 'anything'], {
    encoding: 'utf8',
    env: { PATH: home, AGY_BIN: '', AGY_ASK_MODEL: '' },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'selftest-ok\n');
});
