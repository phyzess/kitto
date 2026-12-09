import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import {
  applyMemoryInit,
  applyMemoryResolve,
  applyMemorySync,
  memoryStatus,
  mergeJsonlContents,
  normalizeRemoteUrl,
  planMemoryInit,
  planMemoryResolve,
  planMemorySync,
} from '../lib/memory-sync.ts';
import { sameLocation } from '../lib/paths.ts';
import { CURRENT_SCHEMA } from '../lib/state-schema.ts';

function makeSandbox(t: TestContext) {
  const realRoot = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-memory-sync-')));
  t.onTestFinished(() => rmSync(realRoot, { recursive: true, force: true }));
  const realBase = join(realRoot, 'real');
  const linkBase = join(realRoot, 'link');
  mkdirSync(realBase, { recursive: true });
  symlinkSync(realBase, linkBase);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(linkBase, 'user-home'),
    KITTO_UPDATE_CHECK: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'user.useConfigOnly',
    GIT_CONFIG_VALUE_0: 'true',
  };
  mkdirSync(env.HOME!, { recursive: true });
  return { realBase, linkBase, env };
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv) {
  const res = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return (res.stdout ?? '').trim();
}

function initBareRepo(dir: string, env: NodeJS.ProcessEnv) {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--bare', '-b', 'main'], env);
  return dir;
}

test('normalizeRemoteUrl canonicalizes ssh, https, and file URLs', () => {
  assert.equal(normalizeRemoteUrl('git@github.com:Phyzess/memory.git'), 'github.com/Phyzess/memory');
  assert.equal(normalizeRemoteUrl('https://github.com/Phyzess/memory.git'), 'github.com/Phyzess/memory');
  assert.equal(normalizeRemoteUrl('https://GITHUB.COM/Phyzess/memory/'), 'github.com/Phyzess/memory');
});

test('mergeJsonlContents deduplicates by id (latest timestamp wins) and canonical JSON', () => {
  const remote = [
    JSON.stringify({ id: 'a', text: 'old', updated_at: '2026-01-01T00:00:00Z' }),
    JSON.stringify({ id: 'b', text: 'remote-only', updated_at: '2026-01-02T00:00:00Z' }),
    JSON.stringify({ k: 1, z: 2 }),
  ].join('\n');
  const local = [
    JSON.stringify({ id: 'a', text: 'new', updated_at: '2026-01-03T00:00:00Z' }),
    JSON.stringify({ id: 'c', text: 'local-only', updated_at: '2026-01-04T00:00:00Z' }),
    JSON.stringify({ z: 2, k: 1 }),
  ].join('\n');
  const merged = mergeJsonlContents(local, remote)
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(merged.length, 4);
  assert.equal(merged.find((row) => row.id === 'a')?.text, 'new');
  assert.equal(merged.find((row) => row.id === 'b')?.text, 'remote-only');
  assert.equal(merged.find((row) => row.id === 'c')?.text, 'local-only');
});

test('init preview does not write; apply initializes vault and records state.json', async (t: TestContext) => {
  const { linkBase, env } = makeSandbox(t);
  const home = join(linkBase, 'kitto-home');
  const vault = join(linkBase, 'vault');
  const plan = await planMemoryInit({ home, dir: vault, env });
  assert.equal(existsSync(vault), false);
  assert.equal(existsSync(join(home, 'state.json')), false);
  assert.ok(plan.actions.some((a) => a.kind === 'init-repo'));

  const applied = await applyMemoryInit(plan, { env });
  assert.equal(applied.applied, true);
  assert.equal(existsSync(join(vault, '.git')), true);
  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'));
  assert.equal(state.schema, CURRENT_SCHEMA);
  assert.equal(sameLocation(state.memory.dir, vault), true);

  const status = await memoryStatus({ home, env });
  assert.equal(status.initialized, true);
  assert.equal(status.separationError, null);
});

test('init refuses vault overlapping with Kitto config source or sharing its remote', async (t: TestContext) => {
  const { linkBase, env } = makeSandbox(t);
  const home = join(linkBase, 'kitto-home');
  const source = join(linkBase, 'kitto-source');
  const remote = initBareRepo(join(linkBase, 'shared.git'), env);
  mkdirSync(home, { recursive: true });
  mkdirSync(source, { recursive: true });
  git(source, ['init', '-b', 'main'], env);
  git(source, ['remote', 'add', 'origin', remote], env);
  writeFileSync(join(home, 'state.json'), JSON.stringify({ schema: CURRENT_SCHEMA, source, agents: [] }));

  await assert.rejects(() => planMemoryInit({ home, dir: join(source, 'memory'), env }), /must not overlap/);
  await assert.rejects(() => planMemoryInit({ home, dir: join(linkBase, 'vault'), repo: remote, env }), /must be separate/);
  const remoteLink = join(linkBase, 'shared-link.git');
  symlinkSync(remote, remoteLink);
  await assert.rejects(() => planMemoryInit({ home, dir: join(linkBase, 'vault'), repo: remoteLink, env }), /must be separate/);
});

test('sync strips GIT_* overrides, scans unpushed commit history for secrets, merges JSONL, and preserves MD conflicts', async (t: TestContext) => {
  const { linkBase, env } = makeSandbox(t);
  const decoy = join(linkBase, 'decoy');
  mkdirSync(decoy, { recursive: true });
  git(decoy, ['init', '-b', 'main'], env);
  const pollutedEnv: NodeJS.ProcessEnv = { ...env, GIT_DIR: join(decoy, '.git'), GIT_WORK_TREE: decoy };
  const remote = initBareRepo(join(linkBase, 'remote.git'), env);
  const homeA = join(linkBase, 'home-a');
  const homeB = join(linkBase, 'home-b');
  const vaultA = join(linkBase, 'vault-a');
  const vaultB = join(linkBase, 'vault-b');

  await applyMemoryInit(await planMemoryInit({ home: homeA, dir: vaultA, repo: remote, env: pollutedEnv }), { env: pollutedEnv });
  writeFileSync(join(vaultA, 'events.jsonl'), JSON.stringify({ id: '1', text: 'base', updated_at: '2026-01-01T00:00:00Z' }) + '\n');
  writeFileSync(join(vaultA, 'notes.md'), 'base note\n');
  const firstSync = await applyMemorySync(await planMemorySync({ home: homeA, env: pollutedEnv }), { env: pollutedEnv });
  assert.equal(firstSync.pushed, true);

  await applyMemoryInit(await planMemoryInit({ home: homeB, dir: vaultB, repo: remote, env }), { env });

  writeFileSync(join(vaultA, 'leak.txt'), 'token = ghp_abcdefghijklmnopqrstuvwxyz123456\n');
  await assert.rejects(async () => applyMemorySync(await planMemorySync({ home: homeA, env }), { env }), /Refusing to sync memory vault/);
  rmSync(join(vaultA, 'leak.txt'));

  // Intermediate unpushed commit that adds and later removes a secret must still block push.
  const histHome = join(linkBase, 'home-hist');
  const histVault = join(linkBase, 'vault-hist');
  await applyMemoryInit(await planMemoryInit({ home: histHome, dir: histVault, repo: remote, env }), { env });
  writeFileSync(join(histVault, 'temp-secret.txt'), 'ghp_1234567890abcdefghijklmnop123456\n');
  git(histVault, ['add', 'temp-secret.txt'], env);
  git(histVault, ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-m', 'add secret'], env);
  rmSync(join(histVault, 'temp-secret.txt'));
  git(histVault, ['add', '-A'], env);
  git(histVault, ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-m', 'remove secret'], env);
  await assert.rejects(
    async () => applyMemorySync(await planMemorySync({ home: histHome, env }), { env }),
    /Refusing to sync memory vault/,
  );

  writeFileSync(
    join(vaultA, 'events.jsonl'),
    [
      JSON.stringify({ id: '1', text: 'base', updated_at: '2026-01-01T00:00:00Z' }),
      JSON.stringify({ id: '2', text: 'from-a', updated_at: '2026-01-02T00:00:00Z' }),
    ].join('\n') + '\n',
  );
  writeFileSync(join(vaultA, 'notes.md'), 'from A\n');
  await applyMemorySync(await planMemorySync({ home: homeA, env }), { env });

  writeFileSync(
    join(vaultB, 'events.jsonl'),
    [
      JSON.stringify({ id: '1', text: 'base', updated_at: '2026-01-01T00:00:00Z' }),
      JSON.stringify({ id: '3', text: 'from-b', updated_at: '2026-01-03T00:00:00Z' }),
    ].join('\n') + '\n',
  );
  writeFileSync(join(vaultB, 'notes.md'), 'from B\n');
  const syncB = await applyMemorySync(await planMemorySync({ home: homeB, env }), { env });
  assert.equal(syncB.pushed, true);
  assert.deepEqual(syncB.mergedJsonlFiles, ['events.jsonl']);
  assert.equal(syncB.conflicts.length, 1);
  assert.equal(readFileSync(join(vaultB, 'notes.md'), 'utf8').trim(), 'from B');

  const mergedIds = readFileSync(join(vaultB, 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).id)
    .sort();
  assert.deepEqual(mergedIds, ['1', '2', '3']);

  const resolvePlan = await planMemoryResolve({ home: homeB, keep: 'remote', all: true, env });
  assert.equal(resolvePlan.outstanding.length, 1);
  const resolved = await applyMemoryResolve(resolvePlan);
  assert.equal(resolved.remaining.length, 0);
  assert.equal(readFileSync(join(vaultB, 'notes.md'), 'utf8').trim(), 'from A');
});
