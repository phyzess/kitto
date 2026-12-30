import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { literalSecretsIn } from '../lib/mcp-credentials.ts';
import {
  applyMemoryInit,
  applyMemoryResolve,
  applyMemorySync,
  assertNoSecretsInText,
  formatMemoryVaultSummary,
  memoryStatus,
  mergeJsonlContents,
  mergeJsonlWithReport,
  normalizeRemoteUrl,
  planMemoryInit,
  planMemoryResolve,
  planMemorySync,
  resolveProjectKey,
  summarizeMemoryVault,
} from '../lib/memory-sync.ts';
import { sameLocation } from '../lib/paths.ts';
import { CURRENT_SCHEMA } from '../lib/state-schema.ts';
import { detectSecret as handoffDetectSecret } from '../skills/context-budget/scripts/handoff.ts';
import { detectSecret as hindsightDetectSecret, redactSecrets } from '../skills/hindsight/lib/secrets.ts';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const HINDSIGHT_SCRIPT = join(REPO_ROOT, 'skills', 'hindsight', 'scripts', 'hindsight.ts');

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

test('mergeJsonlContents enforces monotonic lattice for redacted, archived tombstones, timestamps, and malformed lines', () => {
  const baseA = {
    id: 'entry-a',
    timestamp: '2026-01-01T00:00:00Z',
    host: 'pi',
    scope: 'project',
    context: 'initial context',
    insight: 'initial insight',
    tags: ['sync'],
    file_paths: ['lib/memory-sync.ts'],
  };
  const archiveA = {
    id: 'entry-a',
    timestamp: '2026-01-02T00:00:00Z',
    archived: true,
    promoted_to: 'docs/adr/001.md',
  };
  const equalTsBase = {
    id: 'entry-eq',
    timestamp: '2026-01-03T00:00:00Z',
    host: 'codex',
    scope: 'project',
    context: 'same-second create',
    insight: 'should stay archived',
    tags: [],
    file_paths: [],
  };
  const equalTsTombstone = {
    id: 'entry-eq',
    timestamp: '2026-01-03T00:00:00Z',
    archived: true,
  };
  const skewedPlaintext = {
    id: 'entry-secret',
    timestamp: '2026-06-01T00:00:00Z',
    host: 'agy',
    scope: 'global',
    context: 'clock skewed local plaintext',
    insight: 'sensitive plaintext that must disappear',
    tags: [],
    file_paths: [],
  };
  const redactedOlder = {
    id: 'entry-secret',
    timestamp: '2026-01-01T00:00:00Z',
    host: 'agy',
    scope: 'global',
    context: '[REDACTED]',
    insight: '[REDACTED]',
    tags: [],
    file_paths: [],
    archived: true,
    redacted: true,
    redacted_at: '2026-01-05T00:00:00Z',
    redacted_reason: 'earlier redaction',
  };
  const redactedNewer = {
    ...redactedOlder,
    redacted_at: '2026-01-06T00:00:00Z',
    redacted_reason: 'latest redaction',
  };
  const remoteOnly = {
    id: 'entry-b',
    timestamp: '2026-01-02T12:00:00Z',
    host: 'dsh',
    scope: 'project',
    context: 'remote',
    insight: 'remote-only',
    tags: [],
    file_paths: [],
  };
  const localOnly = {
    id: 'entry-c',
    updated_at: '2026-01-04T00:00:00Z',
    text: 'local-only',
  };

  const remote = [
    JSON.stringify(baseA),
    JSON.stringify(archiveA),
    JSON.stringify(equalTsTombstone),
    JSON.stringify(redactedOlder),
    JSON.stringify(redactedNewer),
    JSON.stringify(remoteOnly),
    JSON.stringify({ k: 1, z: 2 }),
    '{broken-remote-json',
  ].join('\n');
  const local = [
    JSON.stringify(baseA),
    JSON.stringify(equalTsBase),
    JSON.stringify(skewedPlaintext),
    JSON.stringify(localOnly),
    JSON.stringify({ z: 2, k: 1 }),
    '{broken-remote-json',
    '{broken-local-json',
  ].join('\n');

  const report = mergeJsonlWithReport(local, remote);
  assert.equal(report.malformedCount, 2);
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0], /2 malformed JSONL line/);

  // Commutativity on valid JSON lines and full idempotency.
  assert.equal(mergeJsonlContents(report.content, report.content), report.content);
  const reverseLines = mergeJsonlContents(remote, local).trim().split('\n');
  const forwardLines = report.content.trim().split('\n');
  assert.deepEqual([...forwardLines].sort(), [...reverseLines].sort());

  const validRows: Array<Record<string, unknown>> = [];
  const malformedRows: string[] = [];
  for (const line of forwardLines) {
    try {
      validRows.push(JSON.parse(line));
    } catch {
      malformedRows.push(line);
    }
  }
  assert.deepEqual(malformedRows, ['{broken-remote-json', '{broken-local-json']);

  // Rule A: redacted strictly dominates despite newer local clock skew, keeping all distinct redacted lines.
  const secretRows = validRows.filter((row) => row.id === 'entry-secret');
  assert.equal(secretRows.length, 2);
  assert.deepEqual(
    secretRows.map((row) => row.redacted_at),
    ['2026-01-05T00:00:00Z', '2026-01-06T00:00:00Z'],
  );
  assert.ok(secretRows.every((row) => row.redacted === true && row.insight === '[REDACTED]'));
  assert.equal(report.content.includes('sensitive plaintext'), false);

  // Rule B: archived tombstones preserved after base entries (including equal-timestamp ties).
  const aRows = validRows.filter((row) => row.id === 'entry-a');
  assert.equal(aRows.length, 2);
  assert.equal(aRows[0].archived, undefined);
  assert.equal(aRows[1].archived, true);
  assert.equal(aRows[1].promoted_to, 'docs/adr/001.md');

  const eqRows = validRows.filter((row) => row.id === 'entry-eq');
  assert.equal(eqRows.length, 2);
  assert.equal(eqRows[0].archived, undefined);
  assert.equal(eqRows[1].archived, true);

  // Canonical deduplication for id-less objects.
  assert.equal(validRows.filter((row) => row.k === 1 && row.z === 2).length, 1);
  assert.equal(validRows.find((row) => row.id === 'entry-b')?.insight, 'remote-only');
  assert.equal(validRows.find((row) => row.id === 'entry-c')?.text, 'local-only');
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

test('sync never resurrects remote archived or redacted hindsight v2 entries and surfaces malformed lines', async (t: TestContext) => {
  const { linkBase, env } = makeSandbox(t);
  const remote = initBareRepo(join(linkBase, 'hindsight-remote.git'), env);
  const homeA = join(linkBase, 'home-a');
  const homeB = join(linkBase, 'home-b');
  const vaultA = join(linkBase, 'vault-a');
  const vaultB = join(linkBase, 'vault-b');

  await applyMemoryInit(await planMemoryInit({ home: homeA, dir: vaultA, repo: remote, env }), { env });
  const globalDirA = join(vaultA, 'global');
  mkdirSync(globalDirA, { recursive: true });
  const archivedBase = {
    id: 'entry-archived',
    timestamp: '2026-02-01T00:00:00.000Z',
    host: 'pi',
    scope: 'global',
    context: 'old rule',
    insight: 'will be archived remotely',
    tags: ['rule'],
    file_paths: [],
  };
  const redactedBase = {
    id: 'entry-redacted',
    timestamp: '2026-02-01T00:00:00.000Z',
    host: 'pi',
    scope: 'global',
    context: 'oops',
    insight: 'plaintext-to-erase-everywhere',
    tags: [],
    file_paths: [],
  };
  const insightsRel = join('global', 'insights.jsonl');
  writeFileSync(join(vaultA, insightsRel), [JSON.stringify(archivedBase), JSON.stringify(redactedBase)].join('\n') + '\n');
  await applyMemorySync(await planMemorySync({ home: homeA, env }), { env });

  await applyMemoryInit(await planMemoryInit({ home: homeB, dir: vaultB, repo: remote, env }), { env });

  // Remote (vaultA) archives entry-archived (same timestamp edge case!) and redacts entry-redacted.
  writeFileSync(
    join(vaultA, insightsRel),
    [
      JSON.stringify(archivedBase),
      JSON.stringify({ id: 'entry-archived', timestamp: '2026-02-01T00:00:00.000Z', archived: true }),
      JSON.stringify({
        id: 'entry-redacted',
        timestamp: '2026-02-01T00:00:00.000Z',
        host: 'pi',
        scope: 'global',
        context: '[REDACTED]',
        insight: '[REDACTED]',
        tags: [],
        file_paths: [],
        archived: true,
        redacted: true,
        redacted_at: '2026-02-02T00:00:00.000Z',
      }),
    ].join('\n') + '\n',
  );
  await applyMemorySync(await planMemorySync({ home: homeA, env }), { env });

  // Local (vaultB) still has un-archived/un-redacted copies plus a new entry and one malformed line.
  const localNew = {
    id: 'entry-local-new',
    timestamp: '2026-02-03T00:00:00.000Z',
    host: 'agy',
    scope: 'global',
    context: 'new note',
    insight: 'survives merge',
    tags: [],
    file_paths: [],
  };
  writeFileSync(
    join(vaultB, insightsRel),
    [
      JSON.stringify(archivedBase),
      JSON.stringify({ ...redactedBase, timestamp: '2026-02-05T00:00:00.000Z' }),
      JSON.stringify(localNew),
      '{unparseable-jsonl-line',
    ].join('\n') + '\n',
  );

  const syncB = await applyMemorySync(await planMemorySync({ home: homeB, env }), { env });
  assert.equal(syncB.pushed, true);
  assert.deepEqual(syncB.mergedJsonlFiles, ['global/insights.jsonl']);
  assert.equal(syncB.malformedJsonlLines, 1);
  assert.equal(syncB.warnings.length, 1);

  const mergedText = readFileSync(join(vaultB, insightsRel), 'utf8');
  assert.equal(mergedText.includes('plaintext-to-erase-everywhere'), false);
  assert.equal(mergedText.includes('{unparseable-jsonl-line'), true);

  // Verify hindsight.ts recall sees ONLY entry-local-new as active (archived & redacted stay hidden).
  const recallRes = spawnSync(process.execPath, [HINDSIGHT_SCRIPT, 'recall', '--scope', 'global', '--vault', vaultB, '--json'], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(recallRes.status, 0, recallRes.stderr);
  const activeEntries = JSON.parse(recallRes.stdout) as Array<{ id: string }>;
  assert.deepEqual(
    activeEntries.map((entry) => entry.id),
    ['entry-local-new'],
  );
});

test('vault path precedence prefers CLI flag > KITTO_VAULT_DIR > KITTO_MEMORY_DIR (warns) > state > home/vault with sameLocation', async (t: TestContext) => {
  const { realBase, linkBase, env } = makeSandbox(t);
  const home = join(linkBase, 'kitto-home');
  const cleanEnv = { ...env };
  delete cleanEnv.KITTO_VAULT_DIR;
  delete cleanEnv.KITTO_MEMORY_DIR;

  const warnings: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  t.onTestFinished(() => {
    console.error = origError;
  });

  // 1. Default -> join(home, 'vault')
  const defaultStatus = await memoryStatus({ home, env: cleanEnv });
  assert.equal(defaultStatus.vaultSource, 'default');
  assert.equal(sameLocation(defaultStatus.vaultDir, join(home, 'vault')), true);
  assert.equal(warnings.length, 0);

  // 2. state.json memory.dir overrides default (and symlinked re-init produces no update-state action)
  const stateVaultLink = join(linkBase, 'state-vault');
  const stateVaultReal = join(realBase, 'state-vault');
  await applyMemoryInit(await planMemoryInit({ home, dir: stateVaultLink, env: cleanEnv }), { env: cleanEnv });
  const stateStatus = await memoryStatus({ home, env: cleanEnv });
  assert.equal(stateStatus.vaultSource, 'state');
  assert.equal(sameLocation(stateStatus.vaultDir, stateVaultReal), true);
  const reInitPlan = await planMemoryInit({ home, dir: stateVaultReal, env: cleanEnv });
  assert.equal(
    reInitPlan.actions.some((action) => action.kind === 'update-state'),
    false,
  );

  // 3. KITTO_MEMORY_DIR overrides state and emits concise stderr deprecation warning
  const legacyVault = join(linkBase, 'legacy-env-vault');
  const legacyStatus = await memoryStatus({ home, env: { ...cleanEnv, KITTO_MEMORY_DIR: legacyVault } });
  assert.equal(legacyStatus.vaultSource, 'env');
  assert.equal(sameLocation(legacyStatus.vaultDir, legacyVault), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /KITTO_MEMORY_DIR.*deprecated.*KITTO_VAULT_DIR/);

  // 4. KITTO_VAULT_DIR overrides KITTO_MEMORY_DIR without deprecation warning
  warnings.length = 0;
  const vaultEnvDir = join(linkBase, 'vault-env-dir');
  const vaultEnvStatus = await memoryStatus({
    home,
    env: { ...cleanEnv, KITTO_VAULT_DIR: vaultEnvDir, KITTO_MEMORY_DIR: legacyVault },
  });
  assert.equal(vaultEnvStatus.vaultSource, 'env');
  assert.equal(sameLocation(vaultEnvStatus.vaultDir, vaultEnvDir), true);
  assert.equal(warnings.length, 0);

  // 5. CLI flag (--vault / --dir) overrides KITTO_VAULT_DIR; symlinked --dir + --vault accepted, conflicting rejected
  const flagDirLink = join(linkBase, 'flag-vault');
  const flagDirReal = join(realBase, 'flag-vault');
  mkdirSync(flagDirReal, { recursive: true });
  const flagStatus = await memoryStatus({
    home,
    dir: flagDirLink,
    vault: flagDirReal,
    env: { ...cleanEnv, KITTO_VAULT_DIR: vaultEnvDir, KITTO_MEMORY_DIR: legacyVault },
  });
  assert.equal(flagStatus.vaultSource, 'flag');
  assert.equal(sameLocation(flagStatus.vaultDir, flagDirReal), true);
  assert.equal(warnings.length, 0);

  await assert.rejects(() => memoryStatus({ home, dir: flagDirReal, vault: vaultEnvDir, env: cleanEnv }), /Conflicting vault paths/);
});

test('memoryStatus.projectKey matches hindsight.ts project-key across remote repo, worktree, symlink, local repo, and plain dir', async (t: TestContext) => {
  const { realBase, linkBase, env } = makeSandbox(t);
  const home = join(linkBase, 'kitto-home');

  const hindsightProjectKey = (dir: string) => {
    const res = spawnSync(process.execPath, [HINDSIGHT_SCRIPT, 'project-key', '--dir', dir], {
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };

  // 1. Plain directory (real & symlinked)
  const plainDir = join(realBase, 'plain-folder');
  mkdirSync(plainDir, { recursive: true });
  const plainLink = join(linkBase, 'plain-folder');

  // 2. Local git repo without remote
  const localRepo = join(realBase, 'local-only-repo');
  mkdirSync(localRepo, { recursive: true });
  git(localRepo, ['init', '-b', 'main'], env);

  // 3. Git repo with origin remote + worktree + symlink + polluted GIT_* env
  const remoteRepo = join(realBase, 'remote-repo');
  mkdirSync(remoteRepo, { recursive: true });
  git(remoteRepo, ['init', '-b', 'main'], env);
  git(remoteRepo, ['remote', 'add', 'origin', 'git@github.com:Phyzess/Example.git'], env);
  writeFileSync(join(remoteRepo, 'README.md'), 'hello\n');
  git(remoteRepo, ['add', 'README.md'], env);
  git(remoteRepo, ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-m', 'init'], env);
  const worktreeDir = join(realBase, 'remote-repo-wt');
  git(remoteRepo, ['worktree', 'add', '-b', 'feature', worktreeDir], env);
  const remoteRepoLink = join(linkBase, 'remote-repo');
  const worktreeLink = join(linkBase, 'remote-repo-wt');

  // 4. Git repo with non-origin first remote
  const upstreamRepo = join(realBase, 'upstream-repo');
  mkdirSync(upstreamRepo, { recursive: true });
  git(upstreamRepo, ['init', '-b', 'main'], env);
  git(upstreamRepo, ['remote', 'add', 'upstream', 'https://GITHUB.COM/Org/UpstreamRepo.git'], env);

  const pollutedEnv: NodeJS.ProcessEnv = {
    ...env,
    GIT_DIR: join(localRepo, '.git'),
    GIT_WORK_TREE: localRepo,
  };

  for (const dir of [plainDir, plainLink, localRepo, remoteRepo, remoteRepoLink, worktreeDir, worktreeLink, upstreamRepo]) {
    const expected = hindsightProjectKey(dir);
    const status = await memoryStatus({ home, cwd: dir, env: pollutedEnv });
    assert.equal(status.projectKey, expected, `mismatch for ${dir}`);
    assert.equal(resolveProjectKey(dir, pollutedEnv), expected, `resolveProjectKey mismatch for ${dir}`);
  }

  // Worktree and symlinked repo must share the exact same key as the main repo.
  assert.equal(resolveProjectKey(worktreeDir, env), resolveProjectKey(remoteRepo, env));
  assert.equal(resolveProjectKey(remoteRepoLink, env), resolveProjectKey(remoteRepo, env));
  assert.match(resolveProjectKey(plainDir, env), /^dir-plain-folder-[0-9a-f]{12}$/);
  assert.match(resolveProjectKey(localRepo, env), /^local-local-only-repo-[0-9a-f]{12}$/);
  assert.match(resolveProjectKey(remoteRepo, env), /^github\.com-Phyzess-Example-[0-9a-f]{8}$/);
});

test('jsonl credential scanner blocks high-confidence secrets and userinfo URLs while allowing technical query-param prose', async (t: TestContext) => {
  const { linkBase, env } = makeSandbox(t);
  const home = join(linkBase, 'kitto-home');
  const vault = join(linkBase, 'vault');
  await applyMemoryInit(await planMemoryInit({ home, dir: vault, env }), { env });

  const benignJsonl =
    JSON.stringify({
      id: 'ok-1',
      timestamp: '2026-03-01T00:00:00Z',
      context: 'Auth docs note',
      insight: 'See https://example.com?token=docs and https://api.example.com/v1?key=demo&auth=true or https://example.com/@scope/pkg',
    }) + '\n';
  assert.doesNotThrow(() => assertNoSecretsInText('global/insights.jsonl', benignJsonl));

  const blockedSamples: Array<{ name: string; content: string }> = [
    {
      name: 'GitHub fine-grained token',
      content: JSON.stringify({ id: 's1', insight: 'token github_pat_11ABCDEF0123456789_abcdefghijklmnop' }) + '\n',
    },
    {
      name: 'Slack token',
      content: JSON.stringify({ id: 's2', insight: 'slack xoxb-123456789012-abcdefghij' }) + '\n',
    },
    {
      name: 'JWT',
      content: JSON.stringify({ id: 's3', insight: 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890' }) + '\n',
    },
    {
      name: 'userinfo URL',
      content: JSON.stringify({ id: 's4', insight: 'clone https://user:pass@host.example.com/private.git' }) + '\n',
    },
    {
      name: 'malformed JSONL line with secret',
      content: '{malformed "insight": "xoxb-123456789012-abcdefghij"\n',
    },
    {
      name: 'malformed JSONL line with userinfo URL',
      content: '{malformed https://alice:secret@git.example.com/repo.git\n',
    },
  ];

  for (const sample of blockedSamples) {
    assert.throws(() => assertNoSecretsInText('global/insights.jsonl', sample.content), /Refusing to sync memory vault/, sample.name);
  }

  // End-to-end sync allows benign prose and blocks secret in insights.jsonl.
  mkdirSync(join(vault, 'global'), { recursive: true });
  writeFileSync(join(vault, 'global', 'insights.jsonl'), benignJsonl);
  const cleanSync = await applyMemorySync(await planMemorySync({ home, env }), { env });
  assert.equal(cleanSync.applied, true);

  writeFileSync(
    join(vault, 'global', 'insights.jsonl'),
    benignJsonl + JSON.stringify({ id: 's5', insight: 'github_pat_11ABCDEF0123456789_abcdefghijklmnop' }) + '\n',
  );
  await assert.rejects(async () => applyMemorySync(await planMemorySync({ home, env }), { env }), /Refusing to sync memory vault/);
});

test('applyMemoryResolve acquires home lock and summarizeMemoryVault reports status non-fatally', async (t: TestContext) => {
  const { linkBase, env } = makeSandbox(t);
  const home = join(linkBase, 'kitto-home');
  const vault = join(linkBase, 'vault');

  // Uninitialized vault summary is non-fatal.
  const beforeInit = await summarizeMemoryVault({ home, env });
  assert.ok(beforeInit);
  assert.equal(beforeInit.initialized, false);
  assert.match(formatMemoryVaultSummary(beforeInit), /memory vault: not initialized/);

  await applyMemoryInit(await planMemoryInit({ home, dir: vault, env }), { env });
  writeFileSync(join(vault, 'notes.md'), 'local\n');
  writeFileSync(join(vault, 'notes.md.conflict-peer'), 'remote\n');

  const activeSummary = await summarizeMemoryVault({ home, env });
  assert.ok(activeSummary);
  assert.equal(activeSummary.initialized, true);
  assert.equal(activeSummary.dirty, true);
  assert.equal(activeSummary.conflicts, 1);
  assert.match(formatMemoryVaultSummary(activeSummary), /memory vault: initialized \(.*; dirty, ahead\/behind n\/a, conflicts 1\)/);

  const resolvePlan = await planMemoryResolve({ home, keep: 'remote', all: true, env });
  assert.equal(resolvePlan.outstanding.length, 1);

  // Hold the Kitto home lock with current live PID; applyMemoryResolve must refuse and leave artifact intact.
  const lockDir = join(home, '.lock');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  await assert.rejects(() => applyMemoryResolve(resolvePlan), /Another Kitto operation holds/);
  assert.equal(existsSync(join(vault, 'notes.md.conflict-peer')), true);

  rmSync(lockDir, { recursive: true, force: true });
  const resolved = await applyMemoryResolve(resolvePlan);
  assert.equal(resolved.remaining.length, 0);
  assert.equal(readFileSync(join(vault, 'notes.md'), 'utf8'), 'remote\n');
});

test('mergeJsonlContents drops id-less legacy v1 plaintext when redacted and preserves distinct redacted metadata lines', (t: TestContext) => {
  const { linkBase, env } = makeSandbox(t);
  const vault = join(linkBase, 'v1-vault');
  const globalDir = join(vault, 'global');
  mkdirSync(globalDir, { recursive: true });
  const globalFile = join(globalDir, 'insights.jsonl');

  // Legacy v1 record has no literal id field; hindsight derives v1-<sha16> from canonical minus id/host/scope.
  const plaintextV1Obj = {
    timestamp: '2025-11-01T00:00:00.000Z',
    context: 'legacy auth note',
    insight: 'password is hunter2',
    tags: ['legacy'],
    file_paths: [],
  };
  const plaintextV1 = `${JSON.stringify(plaintextV1Obj)}\n`;
  writeFileSync(globalFile, plaintextV1);

  const recalled = spawnSync(process.execPath, [HINDSIGHT_SCRIPT, 'recall', '--scope', 'global', '--vault', vault, '--json'], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(recalled.status, 0, recalled.stderr);
  const v1Id = (JSON.parse(recalled.stdout) as Array<{ id: string }>)[0].id;
  assert.match(v1Id, /^v1-[0-9a-f]{16}$/);

  const redactRes = spawnSync(
    process.execPath,
    [HINDSIGHT_SCRIPT, 'redact', v1Id, '--scope', 'global', '--reason', 'scrub v1 secret', '--vault', vault, '--json'],
    { env, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(redactRes.status, 0, redactRes.stderr);
  const redactedV1 = readFileSync(globalFile, 'utf8');
  assert.equal(redactedV1.includes('hunter2'), false);

  // Merging redacted v1 with peer's id-less plaintext v1 (in both directions) must NEVER resurrect plaintext.
  const mergedForward = mergeJsonlContents(redactedV1, plaintextV1);
  const mergedReverse = mergeJsonlContents(plaintextV1, redactedV1);
  assert.equal(mergedForward.includes('hunter2'), false, `plaintext resurrected (forward): ${mergedForward}`);
  assert.equal(mergedReverse.includes('hunter2'), false, `plaintext resurrected (reverse): ${mergedReverse}`);
  const mergedRows = mergedForward
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(mergedRows.length, 1);
  assert.equal(mergedRows[0].id, v1Id);
  assert.equal(mergedRows[0].redacted, true);

  // Feeding merged output back to hindsight.ts confirms plaintext does not reappear when folding.
  writeFileSync(globalFile, mergedForward);
  const afterMerge = spawnSync(
    process.execPath,
    [HINDSIGHT_SCRIPT, 'recall', '--scope', 'global', '--include-archived', '--vault', vault, '--json'],
    { env, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(afterMerge.status, 0, afterMerge.stderr);
  assert.equal(afterMerge.stdout.includes('hunter2'), false);
  const foldedV1 = (JSON.parse(afterMerge.stdout) as Array<Record<string, unknown>>)[0];
  assert.equal(foldedV1.insight, '[REDACTED]');

  // Multiple distinct redacted lines for one id preserve supersedes, promoted_to, and no_restore_superseded.
  const predecessor = {
    id: 'entry-pred',
    timestamp: '2026-01-01T00:00:00.000Z',
    host: 'agy',
    scope: 'global',
    context: 'old rule',
    insight: 'should remain suppressed',
    tags: [],
    file_paths: [],
  };
  const redactedBase = {
    id: 'entry-succ',
    timestamp: '2026-01-02T00:00:00.000Z',
    host: 'agy',
    scope: 'global',
    context: '[REDACTED]',
    insight: '[REDACTED]',
    tags: [],
    file_paths: [],
    supersedes: 'entry-pred',
    archived: true,
    redacted: true,
    redacted_at: '2026-01-04T00:00:00.000Z',
  };
  const redactedTombstone = {
    id: 'entry-succ',
    timestamp: '2026-01-03T00:00:00.000Z',
    host: 'agy',
    scope: 'global',
    context: '[REDACTED]',
    insight: '[REDACTED]',
    tags: [],
    file_paths: [],
    promoted_to: 'docs/adr/042.md',
    no_restore_superseded: true,
    archived: true,
    redacted: true,
    redacted_at: '2026-01-04T00:00:00.000Z',
  };
  const peerPlaintextSucc = {
    id: 'entry-succ',
    timestamp: '2026-01-02T00:00:00.000Z',
    host: 'agy',
    scope: 'global',
    context: 'leaked',
    insight: 'plaintext-succ-secret',
    tags: [],
    file_paths: [],
    supersedes: 'entry-pred',
  };
  const mergedRedacted = mergeJsonlContents(
    [JSON.stringify(predecessor), JSON.stringify(redactedBase), JSON.stringify(redactedTombstone)].join('\n') + '\n',
    [JSON.stringify(predecessor), JSON.stringify(peerPlaintextSucc)].join('\n') + '\n',
  );
  assert.equal(mergedRedacted.includes('plaintext-succ-secret'), false);
  const succRows = mergedRedacted
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.id === 'entry-succ');
  assert.equal(succRows.length, 2);
  assert.equal(
    succRows.some((row) => row.supersedes === 'entry-pred'),
    true,
  );
  assert.equal(
    succRows.some((row) => row.promoted_to === 'docs/adr/042.md' && row.no_restore_superseded === true),
    true,
  );

  // Hindsight recall must keep entry-pred suppressed after folding both redacted lines.
  writeFileSync(globalFile, mergedRedacted);
  const activeAfter = spawnSync(process.execPath, [HINDSIGHT_SCRIPT, 'recall', '--scope', 'global', '--vault', vault, '--json'], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(activeAfter.status, 0, activeAfter.stderr);
  assert.deepEqual(JSON.parse(activeAfter.stdout), []);
});

test('secret scanners maintain parity across mcp-credentials, memory-sync, hindsight, and handoff', () => {
  const fullPemBody = 'MIIEowIBAAKCAQEA0123456789abcdefABCDEF\nZXhhbXBsZS1wcml2YXRlLWtleS1ib2R5';
  const fullPem = `prefix\n-----BEGIN RSA PRIVATE KEY-----\n${fullPemBody}\n-----END RSA PRIVATE KEY-----\nsuffix`;
  const truncatedPem = `prefix\n-----BEGIN OPENSSH PRIVATE KEY-----\n${fullPemBody}`;

  const literalTruePositives: Array<[string, string]> = [
    ['openai-style key', 'OPENAI_API_KEY=sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz'],
    ['GitHub token', 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456'],
    ['GitHub fine-grained token', 'github_pat_11AAAAAA00000000000000_BBBBBBBBBBBBBB'],
    ['Slack token', 'xoxb-1234567890-abcdef123456'],
    ['AWS access key', 'AKIAIOSFODNN7EXAMPLE'],
    ['JWT', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
    ['private key', fullPem],
  ];

  for (const [label, sample] of literalTruePositives) {
    assert.equal(literalSecretsIn(sample)[0]?.label, label, `mcp-credentials missed ${label}`);
    assert.equal(hindsightDetectSecret(sample), label, `hindsight secrets missed ${label}`);
    assert.equal(handoffDetectSecret(sample), label, `handoff missed ${label}`);
    assert.throws(
      () => assertNoSecretsInText('global/insights.jsonl', `${JSON.stringify({ id: 'p', insight: sample })}\n`),
      /Refusing to sync memory vault/,
      `memory-sync missed ${label}`,
    );
  }

  // URL with embedded password is blocked across memory scanners (mcp-credentials handles URLs via urlCredentialReason).
  const urlWithPassword = 'git clone https://user:pass@github.com/org/private.git';
  assert.equal(hindsightDetectSecret(urlWithPassword), 'URL with embedded credentials');
  assert.equal(handoffDetectSecret(urlWithPassword), 'URL with embedded credentials');
  assert.throws(
    () => assertNoSecretsInText('global/insights.jsonl', `${JSON.stringify({ id: 'u', insight: urlWithPassword })}\n`),
    /Refusing to sync memory vault/,
  );

  // Full PEM block redaction removes the entire base64 body (both closed and truncated PEM blocks).
  const redactedFullPem = redactSecrets(fullPem);
  assert.equal(redactedFullPem, 'prefix\n[SECRET_REDACTED:private key]\nsuffix');
  assert.equal(redactedFullPem.includes('MIIEowIBAAKCAQEA'), false);
  assert.equal(redactedFullPem.includes('ZXhhbXBsZS1wcml2YXRlLWtleS1ib2R5'), false);
  const redactedTruncPem = redactSecrets(truncatedPem);
  assert.equal(redactedTruncPem, 'prefix\n[SECRET_REDACTED:private key]');
  assert.equal(redactedTruncPem.includes('MIIEowIBAAKCAQEA'), false);

  // False-positive guards must pass all scanners cleanly.
  const safeSamples = [
    'branch feat/task-model-routing-v2',
    'package flask-sqlalchemy-integration',
    'disk-cache-eviction-policy-v2',
    'risk-mitigation-checklist-v1',
    'mask-sensitive-output-helper',
    'ssh://git@github.com/org/repo.git',
    'https://example.com?token=docs&key=example',
  ];
  for (const sample of safeSamples) {
    assert.deepEqual(literalSecretsIn(sample), [], `mcp-credentials false positive on ${sample}`);
    assert.equal(hindsightDetectSecret(sample), null, `hindsight false positive on ${sample}`);
    assert.equal(handoffDetectSecret(sample), null, `handoff false positive on ${sample}`);
    assert.equal(redactSecrets(sample), sample, `redactSecrets altered safe text: ${sample}`);
    assert.doesNotThrow(
      () => assertNoSecretsInText('global/insights.jsonl', `${JSON.stringify({ id: 'ok', insight: sample })}\n`),
      `memory-sync false positive on ${sample}`,
    );
  }
});

test('summarizeMemoryVault warns when last vault commit is older than 24h and stays clean when fresh', async (t: TestContext) => {
  const { linkBase, env } = makeSandbox(t);
  const home = join(linkBase, 'kitto-home-stale');
  const vault = join(linkBase, 'vault-stale');

  await applyMemoryInit(await planMemoryInit({ home, dir: vault, env }), { env });
  writeFileSync(join(vault, 'note.md'), 'hello vault\n');
  await applyMemorySync(await planMemorySync({ home, env }), { env });

  const nowMs = Date.now();
  const fresh = await summarizeMemoryVault({ home, env, now: nowMs + 2 * 3_600_000 });
  assert.ok(fresh);
  assert.equal(fresh.stale, false);
  assert.doesNotMatch(formatMemoryVaultSummary(fresh), /WARN: stale/);

  const stale = await summarizeMemoryVault({ home, env, now: nowMs + 30 * 3_600_000 });
  assert.ok(stale);
  assert.equal(stale.stale, true);
  assert.ok((stale.staleHours ?? 0) >= 29);
  assert.match(formatMemoryVaultSummary(stale), /WARN: stale \(\d+h > 24h/);
});
