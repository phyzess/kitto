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
    'kitto maintain <operation> [flags]',
    'kitto route probe',
    'kitto route resolve',
    'kitto route report-failure',
    'kitto route clear-pool',
    'kitto git push',
    'kitto git lock-guard',
  ]) {
    assert.ok(result.stdout.includes(snippet), `missing ${snippet} in --help`);
  }
});

test('top-level commands including setup and maintain subcommands accept --help', () => {
  for (const args of [
    ['setup', '--help'],
    ['setup', '-h'],
    ['update', '--help'],
    ['hosts', '--help'],
    ['status', '--help'],
    ['sync', '--help'],
    ['deps', '--help'],
    ['versions', '--help'],
    ['export', '--help'],
    ['remove', '--help'],
    ['recover', '--help'],
    ['maintain', '--help'],
    ['maintain', 'sync', '--help'],
  ]) {
    const result = runCli(args);
    assert.equal(result.status, 0, `${args.join(' ')} failed: ${result.stderr}`);
    assert.match(result.stdout, /kitto status/u);
  }
});

test('kitto maintain update accepts --include-private, --no-include-private, --adopt, and --with-vault flags', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'kitto-cli-maintain-update-'));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  for (const flag of ['--no-include-private', '--adopt', '--with-vault']) {
    const result = runCli(['maintain', 'update', flag], { KITTO_HOME: home });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /Unsupported maintenance operation or flag|Unknown update option/u, flag);
  }
});

test('kitto route resolve warns on stderr when local routing overrides are invalid', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'kitto-cli-invalid-overrides-'));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'routing-profiles.json'), '{not-json');
  const result = runCli(['route', 'resolve', '--role', 'implementer', '--tier', 'T1', '--host', 'pi', '--no-auto-probe'], {
    KITTO_HOME: home,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /local-overrides-invalid:/u);
});

test('kitto status and kitto maintain status execute maintain() against KITTO_HOME and expose vault status', (t) => {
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
    assert.equal(parsed.memoryVault.initialized, false);
    assert.equal(parsed.memoryVault.dirty, false);
    assert.equal(parsed.memoryVault.conflicts, 0);
  }

  const vaultDir = join(home, 'vault');
  const initRes = runCli(['memory', 'init', '--apply', '--dir', vaultDir], { KITTO_HOME: home });
  assert.equal(initRes.status, 0, initRes.stderr);
  writeFileSync(join(vaultDir, 'note.md'), 'local\n');
  writeFileSync(join(vaultDir, 'note.md.conflict-peer'), 'remote\n');

  const afterInit = runCli(['status'], { KITTO_HOME: home });
  assert.equal(afterInit.status, 0, afterInit.stderr);
  const parsedAfter = JSON.parse(afterInit.stdout);
  assert.equal(parsedAfter.memoryVault.initialized, true);
  assert.equal(parsedAfter.memoryVault.dirty, true);
  assert.equal(parsedAfter.memoryVault.conflicts, 1);
});

test('unknown top-level commands still fail with Unknown command', () => {
  const result = runCli(['no-such-command']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown command: no-such-command/u);
});
