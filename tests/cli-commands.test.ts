import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'dist', 'bin', 'kitto.mjs');

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  if (!existsSync(cli)) throw new Error('Build the CLI first: npm run build');
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, KITTO_UPDATE_CHECK: '0', ...env },
  });
}

function makeKittoHome(t: TestContext, state: Record<string, unknown>): string {
  const home = mkdtempSync(join(tmpdir(), 'kitto-cli-commands-'));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'state.json'), JSON.stringify(state, null, 2));
  return home;
}

test('kitto --help documents top-level maintenance and adaptive routing commands', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0, result.stderr);
  for (const snippet of [
    'kitto status',
    'kitto sync [--apply]',
    'kitto deps [--apply]',
    'kitto versions [--online]',
    'kitto export [--apply]',
    'kitto remove [--apply]',
    'kitto recover [--apply]',
    'kitto state-rollback [--apply]',
    'kitto maintain <operation> [flags]',
    'kitto route probe',
    'kitto route resolve',
    'kitto route report-failure',
    'kitto route clear-pool',
  ]) {
    assert.ok(result.stdout.includes(snippet), `missing ${snippet} in --help`);
  }
});

test('top-level maintenance commands and kitto maintain accept --help', () => {
  for (const command of ['status', 'sync', 'deps', 'versions', 'export', 'remove', 'recover', 'state-rollback', 'maintain']) {
    const result = runCli([command, '--help']);
    assert.equal(result.status, 0, `${command} --help failed: ${result.stderr}`);
    assert.match(result.stdout, /kitto status/u);
  }
});

test('kitto status and kitto maintain status execute maintain() against KITTO_HOME', (t) => {
  const home = makeKittoHome(t, {
    schema: 2,
    source: join(tmpdir(), 'missing-kitto-source'),
    agents: ['pi'],
    detached: true,
    owned: [],
  });
  for (const args of [['status'], ['maintain', 'status']]) {
    const result = runCli(args, { KITTO_HOME: home });
    assert.equal(result.status, 0, `${args.join(' ')} failed: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.schema, 2);
    assert.equal(parsed.detached, true);
  }
});

test('unknown top-level commands still fail with Unknown command', () => {
  const result = runCli(['no-such-command']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown command: no-such-command/u);
});
