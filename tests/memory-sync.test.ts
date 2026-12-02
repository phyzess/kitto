import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import {
  applyMemoryInit,
  applyMemoryResolve,
  applyMemorySync,
  memoryStatus,
  mergeJsonlContents,
  mergeJsonlDetailed,
  normalizeRemoteUrl,
  planMemoryInit,
  planMemoryResolve,
  planMemorySync,
} from '../lib/memory-sync.ts';
import { sameLocation } from '../lib/paths.ts';
import { CURRENT_SCHEMA } from '../lib/state-schema.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const cliBin = join(repoRoot, 'dist', 'bin', 'kitto.mjs');

interface SymlinkSandbox {
  realBase: string;
  linkBase: string;
  env: NodeJS.ProcessEnv;
}

function makeSandbox(t: TestContext): SymlinkSandbox {
  const realRoot = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-memory-sync-')));
  t.onTestFinished(() => rmSync(realRoot, { recursive: true, force: true }));
  const realBase = join(realRoot, 'real');
  const linkBase = join(realRoot, 'link');
  const tempLink = join(linkBase, 'tmp');
  mkdirSync(realBase, { recursive: true });
  mkdirSync(join(realBase, 'tmp'), { recursive: true });
  symlinkSync(realBase, linkBase);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(linkBase, 'user-home'),
    TMPDIR: tempLink,
    KITTO_UPDATE_CHECK: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  delete env.KITTO_HOME;
  delete env.KITTO_VAULT_DIR;
  delete env.KITTO_HOST;
  mkdirSync(env.HOME!, { recursive: true });
  return { realBase, linkBase, env };
}

function runGit(cwd: string | undefined, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const full = cwd ? ['-C', cwd, ...args] : [...args];
  const res = spawnSync('git', full, { env, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv, cwd = repoRoot) {
  if (!existsSync(cliBin)) throw new Error(`Build the CLI first: npm run build (missing ${cliBin})`);
  const res = spawnSync(process.execPath, [cliBin, ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  assert.ifError(res.error);
  assert.equal(res.signal, null);
  return res;
}

function snapshotTree(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((entry) => !entry.startsWith('.git/') && entry !== '.git')
    .sort()
    .map((entry) => {
      const full = join(directory, entry);
      if (!existsSync(full)) return `${entry}:missing`;
      return lstatSync(full).isDirectory() ? `dir:${entry}` : `file:${entry}:${readFileSync(full, 'utf8')}`;
    });
}

function seedRemoteWithReadme(box: SymlinkSandbox, remoteName = 'remote.git'): string {
  const bare = join(box.linkBase, remoteName);
  runGit(undefined, ['init', '--bare', '-b', 'main', bare], box.env);
  const seed = join(box.linkBase, `${remoteName}-seed`);
  runGit(undefined, ['clone', bare, seed], box.env);
  runGit(seed, ['config', 'user.email', 'seed@example.invalid'], box.env);
  runGit(seed, ['config', 'user.name', 'Seed'], box.env);
  writeFileSync(join(seed, 'README.md'), '# Memory Vault\n');
  runGit(seed, ['add', 'README.md'], box.env);
  runGit(seed, ['commit', '-m', 'seed'], box.env);
  runGit(seed, ['push', '-u', 'origin', 'main'], box.env);
  rmSync(seed, { recursive: true, force: true });
  return bare;
}

function v1ExpectedId(record: Record<string, unknown>): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(value as Record<string, unknown>).sort()) {
        const v = (value as Record<string, unknown>)[k];
        if (v !== undefined) out[k] = canonical(v);
      }
      return out;
    }
    return value;
  };
  const base: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k === 'id' || k === 'host' || k === 'scope') continue;
    if (v !== undefined) base[k] = v;
  }
  return `v1-${createHash('sha256')
    .update(JSON.stringify(canonical(base)))
    .digest('hex')
    .slice(0, 16)}`;
}

test('concurrent Machine A and Machine B insights and tombstones merge deterministically without conflicts', (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const homeA = join(box.linkBase, 'home-a');
  const homeB = join(box.linkBase, 'home-b');
  const vaultA = join(box.linkBase, 'vault-a');
  const vaultB = join(box.linkBase, 'vault-b');
  const envA = { ...box.env, KITTO_HOME: homeA, KITTO_HOST: 'pi' };
  const envB = { ...box.env, KITTO_HOME: homeB, KITTO_HOST: 'codex' };

  assert.equal(runCli(['memory', 'init', '--dir', vaultA, '--repo', bare, '--branch', 'main', '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'init', '--dir', vaultB, '--repo', bare, '--branch', 'main', '--apply'], envB).status, 0);

  const relJsonl = 'projects/acme-12345678/insights.jsonl';
  const baseEntry = {
    id: 'entry-base',
    timestamp: '2026-01-01T00:00:00.000Z',
    host: 'pi',
    scope: 'project',
    context: 'initial context',
    insight: 'initial insight',
    tags: ['init'],
    file_paths: ['src/a.ts'],
  };
  const legacyV1 = {
    timestamp: '2026-01-01T00:00:30.000Z',
    context: 'legacy v1 context',
    insight: 'legacy v1 insight',
    tags: ['legacy'],
    file_paths: [],
  };

  mkdirSync(join(vaultA, 'projects/acme-12345678'), { recursive: true });
  writeFileSync(join(vaultA, relJsonl), `${JSON.stringify(baseEntry)}\n${JSON.stringify(legacyV1)}\n`);
  const seedSync = runCli(['memory', 'sync', '--apply', '--json'], envA);
  assert.equal(seedSync.status, 0, seedSync.stderr);

  const pullB = runCli(['memory', 'sync', '--apply', '--json'], envB);
  assert.equal(pullB.status, 0, pullB.stderr);

  const entryA = {
    id: 'entry-a',
    timestamp: '2026-01-02T01:00:00.000Z',
    host: 'pi',
    scope: 'project',
    context: 'machine A',
    insight: 'insight from A',
    tags: ['a'],
    file_paths: ['a.ts'],
  };
  const tombstoneA = {
    id: 'entry-base',
    timestamp: '2026-01-02T03:00:00.000Z',
    archived: true,
    promoted_to: 'global:g1',
  };
  writeFileSync(
    join(vaultA, relJsonl),
    `${readFileSync(join(vaultA, relJsonl), 'utf8')}${JSON.stringify(entryA)}\n${JSON.stringify(tombstoneA)}\n`,
  );

  const entryB = {
    id: 'entry-b',
    timestamp: '2026-01-02T02:00:00.000Z',
    host: 'codex',
    scope: 'project',
    context: 'machine B',
    insight: 'insight from B',
    tags: ['b'],
    file_paths: ['b.ts'],
  };
  const legacyDuplicateB = { ...legacyV1 };
  const missingTimeB = {
    id: 'entry-no-ts',
    context: 'no timestamp',
    insight: 'should sort first',
    tags: [],
    file_paths: [],
  };
  writeFileSync(
    join(vaultB, relJsonl),
    `${readFileSync(join(vaultB, relJsonl), 'utf8')}${JSON.stringify(entryB)}\n${JSON.stringify(legacyDuplicateB)}\n${JSON.stringify(missingTimeB)}\n`,
  );

  const syncA = runCli(['memory', 'sync', '--apply', '--json'], envA);
  assert.equal(syncA.status, 0, syncA.stderr);
  const parsedA = JSON.parse(syncA.stdout);
  assert.equal(parsedA.pushed, true);

  const syncB = runCli(['memory', 'sync', '--apply', '--json'], envB);
  assert.equal(syncB.status, 0, syncB.stderr);
  const parsedB = JSON.parse(syncB.stdout);
  assert.deepEqual(parsedB.conflicts, []);
  assert.deepEqual(parsedB.mergedJsonlFiles, [relJsonl]);
  assert.equal(parsedB.pushed, true);

  const syncA2 = runCli(['memory', 'sync', '--apply', '--json'], envA);
  assert.equal(syncA2.status, 0, syncA2.stderr);

  const contentA = readFileSync(join(vaultA, relJsonl), 'utf8');
  const contentB = readFileSync(join(vaultB, relJsonl), 'utf8');
  assert.equal(contentA, contentB);

  const lines = contentA
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    lines.map((item) => item.id),
    ['entry-no-ts', v1ExpectedId(legacyV1), 'entry-a', 'entry-b', 'entry-base'],
  );
  const foldedBase = lines.find((item) => item.id === 'entry-base');
  assert.equal(foldedBase?.archived, true);
  assert.equal(foldedBase?.promoted_to, 'global:g1');
  assert.equal(foldedBase?.insight, 'initial insight');
});

test('mergeJsonlContents sorts invalid and missing timestamps first, folds by id, and is commutative', () => {
  const legacy = { timestamp: '2026-01-01T00:00:05.000Z', context: 'c', insight: 'v1', tags: [], file_paths: [] };
  const side1 = [
    JSON.stringify({ id: 'z-id', timestamp: '2026-01-01T00:00:10.000Z', insight: 'z' }),
    JSON.stringify({ id: 'a-id', timestamp: '2026-01-01T00:00:10.000Z', insight: 'a' }),
    JSON.stringify(legacy),
    'not valid json',
  ].join('\n');
  const side2 = [
    JSON.stringify({ id: 'no-ts', insight: 'missing ts' }),
    JSON.stringify({ id: 'bad-ts', timestamp: 'not-a-date', insight: 'invalid ts' }),
    JSON.stringify({ id: 'a-id', timestamp: '2026-01-01T00:00:20.000Z', archived: true }),
    JSON.stringify(legacy),
  ].join('\n');

  const ab = mergeJsonlContents(side1, side2);
  const ba = mergeJsonlContents(side2, side1);
  assert.equal(ab, ba);

  const ids = ab
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).id as string);
  assert.deepEqual(ids, ['no-ts', 'bad-ts', v1ExpectedId(legacy), 'z-id', 'a-id']);
});

test('conflicting markdown files keep local content intact and write sanitized conflict artifacts', (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const homeA = join(box.linkBase, 'home-a');
  const homeB = join(box.linkBase, 'home-b');
  const vaultA = join(box.linkBase, 'vault-a');
  const vaultB = join(box.linkBase, 'vault-b');
  const envA = { ...box.env, KITTO_HOME: homeA, KITTO_HOST: 'pi' };
  const envB = { ...box.env, KITTO_HOME: homeB, KITTO_HOST: 'dsh/host:01' };

  assert.equal(runCli(['memory', 'init', '--dir', vaultA, '--repo', bare, '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'init', '--dir', vaultB, '--repo', bare, '--apply'], envB).status, 0);

  const mdRel = 'projects/acme-12345678/handoffs/task-7.md';
  mkdirSync(join(vaultA, 'projects/acme-12345678/handoffs'), { recursive: true });
  writeFileSync(join(vaultA, mdRel), '# Handoff\n\nBase content\n');
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'sync', '--apply'], envB).status, 0);

  writeFileSync(join(vaultA, mdRel), '# Handoff\n\nRemote edit from A\n');
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);

  const localText = '# Handoff\n\nLocal edit from B\n';
  writeFileSync(join(vaultB, mdRel), localText);
  const syncB = runCli(['memory', 'sync', '--apply'], envB);
  assert.equal(syncB.status, 0, syncB.stderr);

  assert.equal(readFileSync(join(vaultB, mdRel), 'utf8'), localText);
  assert.doesNotMatch(readFileSync(join(vaultB, mdRel), 'utf8'), /<<<<<<</);

  const handoffDir = join(vaultB, 'projects/acme-12345678/handoffs');
  const conflictFiles = readdirSync(handoffDir).filter((name) => name.startsWith('task-7.conflict-') && name.endsWith('.md'));
  assert.equal(conflictFiles.length, 1);
  assert.match(conflictFiles[0], /^task-7\.conflict-dsh-host-01-\d{4}-\d{2}-\d{2}T[\d-]+Z\.md$/u);
  assert.equal(readFileSync(join(handoffDir, conflictFiles[0]), 'utf8'), '# Handoff\n\nRemote edit from A\n');
  assert.match(syncB.stdout, new RegExp(`Conflict files preserved: .*${conflictFiles[0].replace('.', '\\.')}`));
});

test('preview and apply execute from one identical plan object without premature writes (R1)', async (t) => {
  const box = makeSandbox(t);
  const home = join(box.linkBase, 'kitto-home');
  const vault = join(box.linkBase, 'vault');
  const bare = seedRemoteWithReadme(box);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'state.json'), JSON.stringify({ schema: CURRENT_SCHEMA, source: join(box.linkBase, 'config'), agents: ['pi'] }));

  const initPlan = await planMemoryInit({ home, dir: vault, repo: bare, branch: 'main', env: box.env });
  assert.equal(existsSync(vault), false);
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).memory, undefined);
  assert.deepEqual(
    initPlan.actions.map((action) => action.kind),
    ['clone-repo', 'update-state'],
  );

  const initResult = await applyMemoryInit(initPlan, { env: box.env });
  assert.deepEqual(initResult.plan, initPlan);
  assert.equal(initResult.applied, true);
  assert.equal(sameLocation(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).memory.dir, vault), true);

  mkdirSync(join(vault, 'global'), { recursive: true });
  writeFileSync(
    join(vault, 'global/insights.jsonl'),
    `${JSON.stringify({ id: 'g-1', timestamp: '2026-01-01T00:00:00Z', insight: 'ok' })}\n`,
  );

  const headBefore = runGit(vault, ['rev-parse', 'HEAD'], box.env);
  const remoteBefore = runGit(bare, ['rev-parse', 'main'], box.env);

  const previewCli = runCli(['memory', 'sync', '--json'], { ...box.env, KITTO_HOME: home });
  assert.equal(previewCli.status, 0, previewCli.stderr);
  const previewPayload = JSON.parse(previewCli.stdout);
  assert.equal(previewPayload.applied, false);
  assert.equal(runGit(vault, ['rev-parse', 'HEAD'], box.env), headBefore);
  assert.equal(runGit(bare, ['rev-parse', 'main'], box.env), remoteBefore);
  assert.equal(runGit(vault, ['status', '--porcelain'], box.env).length > 0, true);

  const syncPlan = await planMemorySync({ home, env: box.env });
  assert.deepEqual(syncPlan.actions, previewPayload.plan.actions);
  assert.deepEqual(
    syncPlan.actions.map((action) => action.kind),
    ['scan-secrets', 'commit-local', 'fetch-remote', 'push-remote'],
  );

  const syncResult = await applyMemorySync(syncPlan, { env: box.env });
  assert.deepEqual(syncResult.plan, syncPlan);
  assert.equal(syncResult.pushed, true);
  assert.notEqual(runGit(vault, ['rev-parse', 'HEAD'], box.env), headBefore);
  assert.equal(runGit(bare, ['rev-parse', 'main'], box.env), syncResult.commit);
});

test('ADR 007 guards refuse vault overlap with state.source, matching remotes, and inherited GIT_* overrides', async (t) => {
  const box = makeSandbox(t);
  const home = join(box.linkBase, 'kitto-home');
  const sourceReal = join(box.realBase, 'source-repo');
  const sourceLink = join(box.linkBase, 'source-repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(sourceReal, { recursive: true });
  runGit(sourceReal, ['init', '-b', 'main'], box.env);
  runGit(sourceReal, ['remote', 'add', 'origin', 'https://github.com/ExampleOrg/Kitto-Config.git'], box.env);
  writeFileSync(join(home, 'state.json'), JSON.stringify({ schema: CURRENT_SCHEMA, source: sourceLink, agents: ['pi'] }));

  await assert.rejects(planMemoryInit({ home, dir: sourceReal, env: box.env }), /cannot equal, lie inside, or enclose/u);
  await assert.rejects(
    planMemoryInit({ home, dir: join(sourceReal, 'nested/new-vault'), env: box.env }),
    /cannot equal, lie inside, or enclose/u,
  );
  await assert.rejects(planMemoryInit({ home, dir: box.realBase, env: box.env }), /cannot equal, lie inside, or enclose/u);

  for (const matchingRemote of [
    'git@github.com:ExampleOrg/Kitto-Config',
    'ssh://git@GITHUB.COM/ExampleOrg/Kitto-Config.git/',
    'https://user:token@github.com/ExampleOrg/Kitto-Config/',
  ]) {
    assert.equal(normalizeRemoteUrl(matchingRemote), normalizeRemoteUrl('https://github.com/ExampleOrg/Kitto-Config.git'));
    await assert.rejects(
      planMemoryInit({ home, dir: join(box.linkBase, 'safe-vault'), repo: matchingRemote, env: box.env }),
      /cannot match Kitto configuration source origin/u,
    );
  }

  const vault = join(box.linkBase, 'safe-vault');
  await applyMemoryInit(await planMemoryInit({ home, dir: vault, env: box.env }), { env: box.env });
  writeFileSync(join(vault, 'note.md'), 'safe note\n');

  const hijackRepo = join(box.linkBase, 'hijack-repo');
  mkdirSync(hijackRepo, { recursive: true });
  runGit(hijackRepo, ['init', '-b', 'main'], box.env);
  const pollutedEnv: NodeJS.ProcessEnv = {
    ...box.env,
    KITTO_HOME: home,
    GIT_DIR: join(hijackRepo, '.git'),
    GIT_WORK_TREE: hijackRepo,
    GIT_INDEX_FILE: join(hijackRepo, '.git/other-index'),
  };

  const syncRes = runCli(['memory', 'sync', '--apply'], pollutedEnv);
  assert.equal(syncRes.status, 0, syncRes.stderr);
  assert.equal(runGit(vault, ['status', '--porcelain'], box.env), '');
  assert.equal(runGit(hijackRepo, ['rev-list', '--all', '--count'], box.env), '0');
});

test('credential scanner blocks commits and pushes with literal secrets without printing secret values', async (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const home = join(box.linkBase, 'kitto-home');
  const vault = join(box.linkBase, 'vault');
  const env = { ...box.env, KITTO_HOME: home };

  await applyMemoryInit(await planMemoryInit({ home, dir: vault, repo: bare, env }), { env });
  const remoteHeadBefore = runGit(bare, ['rev-parse', 'main'], box.env);
  const vaultHeadBefore = runGit(vault, ['rev-parse', 'HEAD'], box.env);

  const ghSecret = 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456';
  const openaiSecret = 'sk-SecretValue1234567890abcdef';
  const secretFile = join(vault, 'global/insights.jsonl');
  mkdirSync(join(vault, 'global'), { recursive: true });
  writeFileSync(secretFile, `${JSON.stringify({ id: 's1', insight: `token ${ghSecret}` })}\n`);

  const blockedGh = runCli(['memory', 'sync', '--apply'], env);
  assert.notEqual(blockedGh.status, 0);
  assert.match(blockedGh.stderr, /global\/insights\.jsonl/u);
  assert.match(blockedGh.stderr, /GitHub token/u);
  assert.equal(blockedGh.stderr.includes(ghSecret), false);
  assert.equal(blockedGh.stdout.includes(ghSecret), false);
  assert.equal(runGit(vault, ['rev-parse', 'HEAD'], box.env), vaultHeadBefore);
  assert.equal(runGit(bare, ['rev-parse', 'main'], box.env), remoteHeadBefore);

  rmSync(secretFile);
  writeFileSync(join(vault, 'global/notes.md'), `Key is ${openaiSecret}\n`);
  runGit(vault, ['add', 'global/notes.md'], box.env);
  runGit(vault, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'manual'], box.env);

  const blockedUnpushed = runCli(['memory', 'sync', '--apply'], env);
  assert.notEqual(blockedUnpushed.status, 0);
  assert.match(blockedUnpushed.stderr, /global\/notes\.md/u);
  assert.match(blockedUnpushed.stderr, /openai-style key/u);
  assert.equal(blockedUnpushed.stderr.includes(openaiSecret), false);
  assert.equal(blockedUnpushed.stdout.includes(openaiSecret), false);
  assert.equal(runGit(bare, ['rev-parse', 'main'], box.env), remoteHeadBefore);
});

test('offline local-only vault syncs cleanly without a remote and memory status reports legacy hindsight', async (t) => {
  const box = makeSandbox(t);
  const home = join(box.linkBase, 'kitto-home');
  const vault = join(box.linkBase, 'local-vault');
  const projectDir = join(box.linkBase, 'sample-project');
  mkdirSync(projectDir, { recursive: true });
  runGit(projectDir, ['init', '-b', 'main'], box.env);
  runGit(projectDir, ['remote', 'add', 'origin', 'https://github.com/example/sample-project.git'], box.env);

  const env = { ...box.env, KITTO_HOME: home };
  assert.equal(runCli(['memory', 'init', '--dir', vault, '--apply'], env).status, 0);

  mkdirSync(join(vault, 'global'), { recursive: true });
  writeFileSync(
    join(vault, 'global/insights.jsonl'),
    `${JSON.stringify({ id: 'off-1', timestamp: '2026-01-01T00:00:00Z', insight: 'offline' })}\n`,
  );

  const beforeStatusRes = runCli(['memory', 'status', '--json'], env, projectDir);
  assert.equal(beforeStatusRes.status, 0, beforeStatusRes.stderr);
  const beforeStatus = JSON.parse(beforeStatusRes.stdout);
  assert.equal(sameLocation(beforeStatus.vaultDir, vault), true);
  assert.equal(beforeStatus.vaultSource, 'state');
  assert.equal(beforeStatus.git.repo, null);
  assert.equal(beforeStatus.git.dirty, true);
  assert.equal(beforeStatus.project.legacyExists, false);

  const syncRes = runCli(['memory', 'sync', '--apply', '--json'], env, projectDir);
  assert.equal(syncRes.status, 0, syncRes.stderr);
  const syncJson = JSON.parse(syncRes.stdout);
  assert.equal(syncJson.pushed, false);
  assert.ok(syncJson.commit);
  assert.equal(runGit(vault, ['status', '--porcelain'], box.env), '');

  mkdirSync(join(projectDir, '.pi'), { recursive: true });
  writeFileSync(join(projectDir, '.pi/hindsight.jsonl'), '{"insight":"legacy"}\n');

  const envVault = join(box.linkBase, 'env-override-vault');
  const statusWithEnv = await memoryStatus({
    home,
    cwd: projectDir,
    env: { ...env, KITTO_VAULT_DIR: envVault },
  });
  assert.equal(sameLocation(statusWithEnv.vaultDir, envVault), true);
  assert.equal(statusWithEnv.vaultSource, 'env');
  assert.equal(statusWithEnv.project.legacyExists, true);
  assert.equal(sameLocation(statusWithEnv.project.legacyPath, join(projectDir, '.pi/hindsight.jsonl')), true);

  const snapshotBefore = snapshotTree(projectDir);
  const humanStatus = runCli(['memory', 'status'], env, projectDir);
  assert.equal(humanStatus.status, 0, humanStatus.stderr);
  assert.match(humanStatus.stdout, /Legacy hindsight: present at/u);
  assert.match(humanStatus.stdout, /Git remote: \(none; offline local-only\)/u);
  assert.deepEqual(snapshotTree(projectDir), snapshotBefore);
});

test('applyMemoryInit and applyMemorySync enforce KITTO_HOME lock ownership', async (t) => {
  const box = makeSandbox(t);
  const home = join(box.linkBase, 'kitto-home');
  const vault = join(box.linkBase, 'vault');
  mkdirSync(join(home, '.lock'), { recursive: true });
  writeFileSync(join(home, '.lock/owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));

  const plan = await planMemoryInit({ home, dir: vault, env: box.env });
  await assert.rejects(applyMemoryInit(plan, { env: box.env }), /Another Kitto operation holds/u);

  rmSync(join(home, '.lock'), { recursive: true, force: true });
  await applyMemoryInit(plan, { env: box.env });

  const syncPlan = await planMemorySync({ home, env: box.env });
  mkdirSync(join(home, '.lock'), { recursive: true });
  writeFileSync(join(home, '.lock/owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  await assert.rejects(applyMemorySync(syncPlan, { env: box.env }), /Another Kitto operation holds/u);
});

test('kitto --help and kitto memory --help list memory subcommands', () => {
  const topHelp = runCli(['--help'], process.env);
  assert.equal(topHelp.status, 0, topHelp.stderr);
  assert.match(topHelp.stdout, /kitto memory init/u);
  assert.match(topHelp.stdout, /kitto memory status/u);
  assert.match(topHelp.stdout, /kitto memory sync/u);

  const memHelp = runCli(['memory', '--help'], process.env);
  assert.equal(memHelp.status, 0, memHelp.stderr);
  assert.match(memHelp.stdout, /Private Memory Vault/u);
  assert.equal(relative(repoRoot, cliBin), 'dist/bin/kitto.mjs');
});

test('init handles empty bare remote, symlinked bare remote origin guard, schema 1 state, and --break-lock', async (t) => {
  const box = makeSandbox(t);
  const home = join(box.linkBase, 'kitto-home');
  const sourceDir = join(box.linkBase, 'source');
  const sourceBareReal = join(box.realBase, 'source-bare.git');
  const sourceBareLink = join(box.linkBase, 'source-bare.git');
  const emptyBare = join(box.linkBase, 'empty-vault.git');

  mkdirSync(home, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  runGit(undefined, ['init', '--bare', '-b', 'main', sourceBareReal], box.env);
  runGit(undefined, ['init', '--bare', '-b', 'main', emptyBare], box.env);
  runGit(sourceDir, ['init', '-b', 'main'], box.env);
  runGit(sourceDir, ['remote', 'add', 'origin', sourceBareReal], box.env);

  const v1State = { schema: 1, ready: true, source: sourceDir, agents: ['pi'] };
  writeFileSync(join(home, 'state.json'), JSON.stringify(v1State));

  await assert.rejects(
    planMemoryInit({ home, dir: join(box.linkBase, 'vault'), repo: `file://${sourceBareLink}`, env: box.env }),
    /cannot match Kitto configuration source origin/u,
  );

  const vault = join(box.linkBase, 'vault');
  const preview = runCli(['memory', 'init', '--dir', vault, '--repo', emptyBare, '--branch', 'main'], { ...box.env, KITTO_HOME: home });
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).schema, 1);

  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  mkdirSync(join(home, '.lock'), { recursive: true });
  writeFileSync(join(home, '.lock/owner.json'), JSON.stringify({ pid: dead, startedAt: '2026-01-01T00:00:00Z' }));

  const blocked = runCli(['memory', 'init', '--dir', vault, '--repo', emptyBare, '--branch', 'main', '--apply'], {
    ...box.env,
    KITTO_HOME: home,
  });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /stale lock/u);

  const applied = runCli(['memory', 'init', '--dir', vault, '--repo', emptyBare, '--branch', 'main', '--apply', '--break-lock'], {
    ...box.env,
    KITTO_HOME: home,
  });
  assert.equal(applied.status, 0, applied.stderr);
  const migrated = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'));
  assert.equal(migrated.schema, CURRENT_SCHEMA);
  assert.equal(sameLocation(migrated.memory.dir, vault), true);
  assert.equal(migrated.memory.repo, emptyBare);
  assert.equal(existsSync(join(home, 'state.v1.json')), true);

  mkdirSync(join(vault, 'global'), { recursive: true });
  writeFileSync(
    join(vault, 'global/insights.jsonl'),
    `${JSON.stringify({ id: 'e1', timestamp: '2026-01-01T00:00:00Z', insight: 'hi' })}\n`,
  );
  const synced = runCli(['memory', 'sync', '--apply', '--json'], { ...box.env, KITTO_HOME: home });
  assert.equal(synced.status, 0, synced.stderr);
  const syncedPayload = JSON.parse(synced.stdout);
  assert.equal(syncedPayload.pushed, true);
  assert.equal(runGit(emptyBare, ['rev-parse', 'main'], box.env), syncedPayload.commit);

  const cleanSync = runCli(['memory', 'sync', '--apply', '--json'], { ...box.env, KITTO_HOME: home });
  assert.equal(cleanSync.status, 0, cleanSync.stderr);
  assert.equal(JSON.parse(cleanSync.stdout).pushed, false);
});

test('intermediate unpushed commit that adds and later removes a secret blocks sync --apply', async (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const home = join(box.linkBase, 'kitto-home');
  const vault = join(box.linkBase, 'vault');
  const env = { ...box.env, KITTO_HOME: home };

  await applyMemoryInit(await planMemoryInit({ home, dir: vault, repo: bare, env }), { env });
  const remoteHeadBefore = runGit(bare, ['rev-parse', 'main'], box.env);

  const secret = 'ghp_IntermediateSecret1234567890abcd';
  mkdirSync(join(vault, 'global'), { recursive: true });
  writeFileSync(join(vault, 'global/temp-token.md'), `leaked=${secret}\n`);
  runGit(vault, ['add', 'global/temp-token.md'], box.env);
  runGit(vault, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'c2-add-secret'], box.env);

  runGit(vault, ['rm', 'global/temp-token.md'], box.env);
  runGit(vault, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'c3-remove-secret'], box.env);

  const preview = runCli(['memory', 'sync'], env);
  assert.notEqual(preview.status, 0);
  assert.match(preview.stderr, /global\/temp-token\.md/u);
  assert.match(preview.stderr, /GitHub token/u);
  assert.equal(preview.stderr.includes(secret), false);
  assert.equal(preview.stdout.includes(secret), false);

  const applied = runCli(['memory', 'sync', '--apply'], env);
  assert.notEqual(applied.status, 0);
  assert.match(applied.stderr, /global\/temp-token\.md/u);
  assert.match(applied.stderr, /GitHub token/u);
  assert.equal(applied.stderr.includes(secret), false);
  assert.equal(applied.stdout.includes(secret), false);
  assert.equal(runGit(bare, ['rev-parse', 'main'], box.env), remoteHeadBefore);
});

test('memory-only state.json fails cleanly on kitto update and kitto remove while kitto status succeeds', (t) => {
  const box = makeSandbox(t);
  const home = join(box.linkBase, 'kitto-home');
  const vault = join(box.linkBase, 'vault');
  const env = { ...box.env, KITTO_HOME: home };

  assert.equal(runCli(['memory', 'init', '--dir', vault, '--apply'], env).status, 0);

  const statusRes = runCli(['status'], env);
  assert.equal(statusRes.status, 0, statusRes.stderr);
  assert.equal(sameLocation(JSON.parse(statusRes.stdout).memory.dir, vault), true);

  const updateRes = runCli(['update'], env);
  assert.notEqual(updateRes.status, 0);
  assert.match(updateRes.stderr, /Kitto is not set up in .* Run kitto setup first\./u);

  const removeRes = runCli(['remove'], env);
  assert.notEqual(removeRes.status, 0);
  assert.match(removeRes.stderr, /Kitto is not set up in .* Run kitto setup first\./u);
  assert.doesNotMatch(removeRes.stderr, /Cannot read properties of undefined/u);
});

test('diverged sync preserves local edits on remote-deleted files and keeps both-deleted jsonl removed', (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const homeA = join(box.linkBase, 'home-a');
  const homeB = join(box.linkBase, 'home-b');
  const vaultA = join(box.linkBase, 'vault-a');
  const vaultB = join(box.linkBase, 'vault-b');
  const envA = { ...box.env, KITTO_HOME: homeA, KITTO_HOST: 'pi' };
  const envB = { ...box.env, KITTO_HOME: homeB, KITTO_HOST: 'codex' };

  assert.equal(runCli(['memory', 'init', '--dir', vaultA, '--repo', bare, '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'init', '--dir', vaultB, '--repo', bare, '--apply'], envB).status, 0);

  const mdRel = 'projects/p1/notes.md';
  const localJsonlRel = 'projects/p1/local-only.jsonl';
  const bothDeletedRel = 'projects/p1/obsolete.jsonl';
  const sharedJsonlRel = 'global/insights.jsonl';

  mkdirSync(join(vaultA, 'projects/p1'), { recursive: true });
  mkdirSync(join(vaultA, 'global'), { recursive: true });
  writeFileSync(join(vaultA, mdRel), 'base note\n');
  writeFileSync(join(vaultA, localJsonlRel), `${JSON.stringify({ id: 'l1', timestamp: '2026-01-01T00:00:00Z', insight: 'base-l' })}\n`);
  writeFileSync(join(vaultA, bothDeletedRel), `${JSON.stringify({ id: 'd1', timestamp: '2026-01-01T00:00:00Z', insight: 'obsolete' })}\n`);
  writeFileSync(join(vaultA, sharedJsonlRel), `${JSON.stringify({ id: 'g0', timestamp: '2026-01-01T00:00:00Z', insight: 'base-g' })}\n`);
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'sync', '--apply'], envB).status, 0);

  rmSync(join(vaultA, mdRel));
  rmSync(join(vaultA, localJsonlRel));
  rmSync(join(vaultA, bothDeletedRel));
  writeFileSync(
    join(vaultA, sharedJsonlRel),
    `${readFileSync(join(vaultA, sharedJsonlRel), 'utf8')}${JSON.stringify({ id: 'gA', timestamp: '2026-01-02T00:00:00Z', insight: 'from-a' })}\n`,
  );
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);

  writeFileSync(join(vaultB, mdRel), 'local edits survive remote delete\n');
  writeFileSync(
    join(vaultB, localJsonlRel),
    `${readFileSync(join(vaultB, localJsonlRel), 'utf8')}${JSON.stringify({ id: 'l2', timestamp: '2026-01-02T01:00:00Z', insight: 'from-b' })}\n`,
  );
  rmSync(join(vaultB, bothDeletedRel));
  writeFileSync(
    join(vaultB, sharedJsonlRel),
    `${readFileSync(join(vaultB, sharedJsonlRel), 'utf8')}${JSON.stringify({ id: 'gB', timestamp: '2026-01-02T02:00:00Z', insight: 'from-b' })}\n`,
  );

  const syncB = runCli(['memory', 'sync', '--apply', '--json'], envB);
  assert.equal(syncB.status, 0, syncB.stderr);
  const payload = JSON.parse(syncB.stdout);
  assert.equal(readFileSync(join(vaultB, mdRel), 'utf8'), 'local edits survive remote delete\n');
  assert.equal(payload.conflicts.includes(mdRel), true);
  assert.equal(existsSync(join(vaultB, bothDeletedRel)), false);
  assert.deepEqual(
    readFileSync(join(vaultB, localJsonlRel), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).id),
    ['l1', 'l2'],
  );
  assert.deepEqual(
    readFileSync(join(vaultB, sharedJsonlRel), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).id),
    ['g0', 'gA', 'gB'],
  );
});

test('file:// remote project-key matches hindsight.ts and sameRemote blocks optional-.git local matches', async (t) => {
  const box = makeSandbox(t);
  const home = join(box.linkBase, 'kitto-home');
  const sourceDir = join(box.linkBase, 'source');
  const bareWithGit = join(box.realBase, 'source-origin.git');
  const projectRepo = join(box.linkBase, 'project-file-remote');
  mkdirSync(home, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(projectRepo, { recursive: true });

  runGit(undefined, ['init', '--bare', '-b', 'main', bareWithGit], box.env);
  runGit(sourceDir, ['init', '-b', 'main'], box.env);
  runGit(sourceDir, ['remote', 'add', 'origin', bareWithGit], box.env);
  writeFileSync(join(home, 'state.json'), JSON.stringify({ schema: CURRENT_SCHEMA, source: sourceDir, agents: ['pi'] }));

  await assert.rejects(
    planMemoryInit({ home, dir: join(box.linkBase, 'vault'), repo: join(box.linkBase, 'source-origin'), env: box.env }),
    /cannot match Kitto configuration source origin/u,
  );

  const fileRemote = `file://${bareWithGit}`;
  runGit(projectRepo, ['init', '-b', 'main'], box.env);
  runGit(projectRepo, ['remote', 'add', 'origin', fileRemote], box.env);
  const hindsightScript = join(repoRoot, 'skills/hindsight/scripts/hindsight.ts');
  const hindsightKey = spawnSync(process.execPath, [hindsightScript, 'project-key', '--dir', projectRepo], {
    env: { ...box.env, KITTO_HOME: home },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(hindsightKey.status, 0, hindsightKey.stderr);
  const status = await memoryStatus({ home, cwd: projectRepo, env: box.env });
  assert.equal(status.project.key, hindsightKey.stdout.trim());
});

test('--break-lock --json keeps stdout valid JSON on memory init and sync', (t) => {
  const box = makeSandbox(t);
  const home = join(box.linkBase, 'kitto-home');
  const vault = join(box.linkBase, 'vault');
  const env = { ...box.env, KITTO_HOME: home };
  const dead = spawnSync(process.execPath, ['-e', '']).pid;

  mkdirSync(join(home, '.lock'), { recursive: true });
  writeFileSync(join(home, '.lock/owner.json'), JSON.stringify({ pid: dead, startedAt: '2026-01-01T00:00:00Z' }));

  const initRes = runCli(['memory', 'init', '--dir', vault, '--apply', '--break-lock', '--json'], env);
  assert.equal(initRes.status, 0, initRes.stderr);
  const initJson = JSON.parse(initRes.stdout);
  assert.equal(initJson.applied, true);
  assert.match(initRes.stderr, /--break-lock removes a lock/u);
  assert.match(initRes.stderr, /removed stale lock/u);

  mkdirSync(join(vault, 'global'), { recursive: true });
  writeFileSync(
    join(vault, 'global/insights.jsonl'),
    `${JSON.stringify({ id: 'bl-1', timestamp: '2026-01-01T00:00:00Z', insight: 'ok' })}\n`,
  );
  mkdirSync(join(home, '.lock'), { recursive: true });
  writeFileSync(join(home, '.lock/owner.json'), JSON.stringify({ pid: dead, startedAt: '2026-01-01T00:00:00Z' }));

  const syncRes = runCli(['memory', 'sync', '--apply', '--break-lock', '--json'], env);
  assert.equal(syncRes.status, 0, syncRes.stderr);
  const syncJson = JSON.parse(syncRes.stdout);
  assert.equal(syncJson.applied, true);
  assert.ok(syncJson.commit);
  assert.match(syncRes.stderr, /--break-lock removes a lock/u);
  assert.match(syncRes.stderr, /removed stale lock/u);
});

test('planMemorySync queries state.memory.repo when vault .git lacks origin remote', async (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const home = join(box.linkBase, 'kitto-home');
  const vault = join(box.linkBase, 'vault');
  const env = { ...box.env, KITTO_HOME: home };

  mkdirSync(vault, { recursive: true });
  runGit(vault, ['init', '-b', 'main'], box.env);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'state.json'), JSON.stringify({ schema: CURRENT_SCHEMA, memory: { dir: vault, repo: bare, branch: 'main' } }));

  const plan = await planMemorySync({ home, env });
  const expectedRemoteHead = runGit(bare, ['rev-parse', 'main'], box.env);
  assert.equal(plan.remoteHead, expectedRemoteHead);
  assert.deepEqual(
    plan.actions.map((action) => action.kind),
    ['fetch-remote', 'reconcile-remote'],
  );

  const result = await applyMemorySync(plan, { env });
  assert.equal(result.commit, expectedRemoteHead);
  assert.equal(readFileSync(join(vault, 'README.md'), 'utf8'), '# Memory Vault\n');
});

test('mergeJsonlDetailed reports malformed and non-object lines with side and line numbers', () => {
  const local = [JSON.stringify({ id: 'a', timestamp: '2026-01-01T00:00:01Z', insight: 'ok-a' }), '{"truncated":', '[1, 2, 3]'].join('\n');
  const remote = [JSON.stringify({ id: 'b', timestamp: '2026-01-01T00:00:02Z', insight: 'ok-b' }), 'not-json-at-all'].join('\n');

  const merged = mergeJsonlDetailed(local, remote);
  assert.equal(merged.content, mergeJsonlContents(local, remote));
  assert.deepEqual(merged.malformed, [
    { side: 'local', lineNumber: 2, raw: '{"truncated":' },
    { side: 'local', lineNumber: 3, raw: '[1, 2, 3]' },
    { side: 'remote', lineNumber: 2, raw: 'not-json-at-all' },
  ]);
});

test('diverged JSONL sync preserves malformed lines in a sidecar file and reports count (Issue #131)', (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const homeA = join(box.linkBase, 'home-a');
  const homeB = join(box.linkBase, 'home-b');
  const vaultA = join(box.linkBase, 'vault-a');
  const vaultB = join(box.linkBase, 'vault-b');
  const envA = { ...box.env, KITTO_HOME: homeA, KITTO_HOST: 'pi' };
  const envB = { ...box.env, KITTO_HOME: homeB, KITTO_HOST: 'codex' };

  assert.equal(runCli(['memory', 'init', '--dir', vaultA, '--repo', bare, '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'init', '--dir', vaultB, '--repo', bare, '--apply'], envB).status, 0);

  const relJsonl = 'projects/acme-12345678/insights.jsonl';
  const baseLine = JSON.stringify({ id: 'base-1', timestamp: '2026-01-01T00:00:00Z', insight: 'base' });
  mkdirSync(join(vaultA, 'projects/acme-12345678'), { recursive: true });
  writeFileSync(join(vaultA, relJsonl), `${baseLine}\n`);
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'sync', '--apply'], envB).status, 0);

  const rawCorrupt = '{"id":"broken","insight":"interrupted append';
  const entryA = JSON.stringify({ id: 'a-1', timestamp: '2026-01-02T00:00:00Z', insight: 'from A' });
  writeFileSync(join(vaultA, relJsonl), `${baseLine}\n${rawCorrupt}\n${entryA}\n`);
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);

  const entryB = JSON.stringify({ id: 'b-1', timestamp: '2026-01-02T00:01:00Z', insight: 'from B' });
  writeFileSync(join(vaultB, relJsonl), `${baseLine}\n${entryB}\n`);
  const syncB = runCli(['memory', 'sync', '--apply'], envB);
  assert.equal(syncB.status, 0, syncB.stderr);

  assert.match(syncB.stdout, /Skipped 1 malformed JSONL line\(s\) in projects\/acme-12345678\/insights\.jsonl; preserved raw lines in/u);
  const projectDir = join(vaultB, 'projects/acme-12345678');
  const malformedFiles = readdirSync(projectDir).filter((name) => name.startsWith('insights.malformed-') && name.endsWith('.jsonl'));
  assert.equal(malformedFiles.length, 1);
  assert.equal(readFileSync(join(projectDir, malformedFiles[0]), 'utf8'), `${rawCorrupt}\n`);

  const mergedIds = readFileSync(join(vaultB, relJsonl), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).id as string);
  assert.deepEqual(mergedIds, ['base-1', 'a-1', 'b-1']);
});

test('mergeJsonlDetailed records divergent same-id edits without resurrecting deleted fields', () => {
  const older = {
    id: 'same-1',
    timestamp: '2026-01-01T00:00:00Z',
    insight: 'old text',
    deprecatedField: 'should-not-survive',
  };
  const newer = {
    id: 'same-1',
    timestamp: '2026-01-02T00:00:00Z',
    insight: 'new text',
  };
  const tombstone = {
    id: 'tomb-1',
    timestamp: '2026-01-02T00:00:00Z',
    archived: true,
    promoted_to: 'global:g1',
  };
  const baseForTomb = {
    id: 'tomb-1',
    timestamp: '2026-01-01T00:00:00Z',
    insight: 'keep base text under tombstone',
  };

  const local = [JSON.stringify(older), JSON.stringify(baseForTomb)].join('\n');
  const remote = [JSON.stringify(newer), JSON.stringify(tombstone)].join('\n');

  const ab = mergeJsonlDetailed(local, remote);
  const ba = mergeJsonlDetailed(remote, local);
  assert.equal(ab.content, ba.content);
  assert.deepEqual(ab.reconciled, ba.reconciled);

  const parsed = ab.content
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const winner = parsed.find((item) => item.id === 'same-1');
  assert.equal(winner?.insight, 'new text');
  assert.equal('deprecatedField' in (winner ?? {}), false);

  const archived = parsed.find((item) => item.id === 'tomb-1');
  assert.equal(archived?.archived, true);
  assert.equal(archived?.insight, 'keep base text under tombstone');

  assert.equal(ab.reconciled.length, 1);
  assert.equal(ab.reconciled[0].id, 'same-1');
  assert.deepEqual(ab.reconciled[0].superseded, [older]);
});

test('diverged sync with conflicting same-id insights writes .conflict-*.jsonl and names reconciled ids (Issue #132)', (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const homeA = join(box.linkBase, 'home-a');
  const homeB = join(box.linkBase, 'home-b');
  const vaultA = join(box.linkBase, 'vault-a');
  const vaultB = join(box.linkBase, 'vault-b');
  const envA = { ...box.env, KITTO_HOME: homeA, KITTO_HOST: 'pi' };
  const envB = { ...box.env, KITTO_HOME: homeB, KITTO_HOST: 'codex' };

  assert.equal(runCli(['memory', 'init', '--dir', vaultA, '--repo', bare, '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'init', '--dir', vaultB, '--repo', bare, '--apply'], envB).status, 0);

  const relJsonl = 'projects/acme-12345678/insights.jsonl';
  mkdirSync(join(vaultA, 'projects/acme-12345678'), { recursive: true });
  writeFileSync(join(vaultA, relJsonl), `${JSON.stringify({ id: 'entry-shared', timestamp: '2026-01-01T00:00:00Z', insight: 'base' })}\n`);
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'sync', '--apply'], envB).status, 0);

  const editA = { id: 'entry-shared', timestamp: '2026-01-02T00:00:00Z', insight: 'machine A version' };
  const editB = { id: 'entry-shared', timestamp: '2026-01-03T00:00:00Z', insight: 'machine B version' };
  writeFileSync(join(vaultA, relJsonl), `${JSON.stringify(editA)}\n`);
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);

  writeFileSync(join(vaultB, relJsonl), `${JSON.stringify(editB)}\n`);
  const syncB = runCli(['memory', 'sync', '--apply'], envB);
  assert.equal(syncB.status, 0, syncB.stderr);

  assert.match(syncB.stdout, /Reconciled divergent JSONL id\(s\) in projects\/acme-12345678\/insights\.jsonl \(entry-shared\):/u);
  const projectDir = join(vaultB, 'projects/acme-12345678');
  const conflictFiles = readdirSync(projectDir).filter((name) => name.startsWith('insights.conflict-') && name.endsWith('.jsonl'));
  assert.equal(conflictFiles.length, 1);

  const losingEntries = readFileSync(join(projectDir, conflictFiles[0]), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(losingEntries, [editA]);

  const liveEntries = readFileSync(join(vaultB, relJsonl), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(liveEntries, [editB]);
});

test('memory status reports outstanding conflicts and memory resolve retires them with preview/apply parity (Issue #134)', async (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const homeA = join(box.linkBase, 'home-a');
  const homeB = join(box.linkBase, 'home-b');
  const vaultA = join(box.linkBase, 'vault-a');
  const vaultB = join(box.linkBase, 'vault-b');
  const envA = { ...box.env, KITTO_HOME: homeA, KITTO_HOST: 'pi' };
  const envB = { ...box.env, KITTO_HOME: homeB, KITTO_HOST: 'codex' };

  assert.equal(runCli(['memory', 'init', '--dir', vaultA, '--repo', bare, '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'init', '--dir', vaultB, '--repo', bare, '--apply'], envB).status, 0);

  const mdRel = 'projects/acme-12345678/handoffs/h.md';
  mkdirSync(join(vaultA, 'projects/acme-12345678/handoffs'), { recursive: true });
  writeFileSync(join(vaultA, mdRel), '# Base\n');
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'sync', '--apply'], envB).status, 0);

  writeFileSync(join(vaultA, mdRel), '# Remote Side\n');
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);

  writeFileSync(join(vaultB, mdRel), '# Local Side\n');
  assert.equal(runCli(['memory', 'sync', '--apply'], envB).status, 0);

  const statusRes = runCli(['memory', 'status', '--json'], envB);
  assert.equal(statusRes.status, 0, statusRes.stderr);
  const statusJson = JSON.parse(statusRes.stdout);
  assert.equal(statusJson.conflicts.length, 1);
  const conflictRel = statusJson.conflicts[0] as string;
  assert.match(conflictRel, /^projects\/acme-12345678\/handoffs\/h\.conflict-.*\.md$/u);

  const humanStatus = runCli(['memory', 'status'], envB);
  assert.equal(humanStatus.status, 0, humanStatus.stderr);
  assert.match(humanStatus.stdout, new RegExp(`Conflicts: 1 \\(${conflictRel.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\)`, 'u'));

  const previewRes = runCli(['memory', 'resolve', '--keep', 'remote', conflictRel, '--json'], envB);
  assert.equal(previewRes.status, 0, previewRes.stderr);
  const previewPayload = JSON.parse(previewRes.stdout);
  assert.equal(previewPayload.applied, false);
  assert.equal(readFileSync(join(vaultB, mdRel), 'utf8'), '# Local Side\n');
  assert.equal(existsSync(join(vaultB, conflictRel)), true);

  const plan = await planMemoryResolve({ home: homeB, keep: 'remote', paths: [conflictRel], env: envB });
  assert.deepEqual(plan.actions, previewPayload.plan.actions);
  const applied = await applyMemoryResolve(plan, { env: envB });
  assert.deepEqual(applied.plan, plan);
  assert.deepEqual(applied.resolved, [conflictRel]);
  assert.deepEqual(applied.remaining, []);
  assert.equal(readFileSync(join(vaultB, mdRel), 'utf8'), '# Remote Side\n');
  assert.equal(existsSync(join(vaultB, conflictRel)), false);

  const jsonlConflict = 'projects/acme-12345678/insights.conflict-codex-2026-01-01T00-00-00-000Z.jsonl';
  writeFileSync(join(vaultB, jsonlConflict), '{"id":"old","insight":"losing"}\n');
  await assert.rejects(planMemoryResolve({ home: homeB, keep: 'remote', paths: [jsonlConflict], env: envB }), /Cannot use --keep remote/u);
  await assert.rejects(planMemoryResolve({ home: homeB, paths: ['../outside.md'], env: envB }), /escapes the memory vault/u);
  await assert.rejects(planMemoryResolve({ home: homeB, paths: [mdRel], env: envB }), /Not a vault conflict or malformed artifact/u);
  await assert.rejects(planMemoryResolve({ home: homeB, keep: 'remote', all: true, env: envB }), /Refusing --all with --keep remote/u);

  const pruneAll = runCli(['memory', 'resolve', '--all', '--apply', '--json'], envB);
  assert.equal(pruneAll.status, 0, pruneAll.stderr);
  const pruneJson = JSON.parse(pruneAll.stdout);
  assert.deepEqual(pruneJson.resolved, [jsonlConflict]);
  assert.deepEqual(pruneJson.remaining, []);
  assert.equal(existsSync(join(vaultB, jsonlConflict)), false);

  const afterStatus = await memoryStatus({ home: homeB, env: envB });
  assert.deepEqual(afterStatus.conflicts, []);
});

test('redacting a secret-bearing insight unblocks kitto memory sync --apply (Issue #130)', (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const home = join(box.linkBase, 'kitto-home');
  const vault = join(box.linkBase, 'vault');
  const projectDir = join(box.linkBase, 'project');
  mkdirSync(projectDir, { recursive: true });
  runGit(projectDir, ['init', '-b', 'main'], box.env);
  const env = { ...box.env, KITTO_HOME: home, KITTO_VAULT_DIR: vault };

  assert.equal(runCli(['memory', 'init', '--dir', vault, '--repo', bare, '--apply'], env).status, 0);

  const hindsightScript = join(repoRoot, 'skills', 'hindsight', 'scripts', 'hindsight.ts');
  const secretToken = 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456';
  const addRes = spawnSync(
    process.execPath,
    [hindsightScript, 'add', '--context', 'deploy', '--insight', `token ${secretToken}`, '--dir', projectDir, '--vault', vault, '--json'],
    { env, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(addRes.status, 0, addRes.stderr);
  const added = JSON.parse(addRes.stdout) as { id: string };

  const blocked = runCli(['memory', 'sync', '--apply'], env, projectDir);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /hindsight\.ts redact <id>/u);
  assert.equal(blocked.stderr.includes(secretToken), false);

  const redactRes = spawnSync(process.execPath, [hindsightScript, 'redact', added.id, '--dir', projectDir, '--vault', vault, '--json'], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(redactRes.status, 0, redactRes.stderr);

  const unblocked = runCli(['memory', 'sync', '--apply', '--json'], env, projectDir);
  assert.equal(unblocked.status, 0, unblocked.stderr);
  assert.equal(JSON.parse(unblocked.stdout).pushed, true);
});

test('memory status --check-remote fetches remote head and reports behind count and lastFetchedAt (Issue #133)', (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const homeA = join(box.linkBase, 'home-a');
  const homeB = join(box.linkBase, 'home-b');
  const vaultA = join(box.linkBase, 'vault-a');
  const vaultB = join(box.linkBase, 'vault-b');
  const envA = { ...box.env, KITTO_HOME: homeA };
  const envB = { ...box.env, KITTO_HOME: homeB };

  assert.equal(runCli(['memory', 'init', '--dir', vaultA, '--repo', bare, '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'init', '--dir', vaultB, '--repo', bare, '--apply'], envB).status, 0);

  mkdirSync(join(vaultA, 'global'), { recursive: true });
  writeFileSync(
    join(vaultA, 'global/insights.jsonl'),
    `${JSON.stringify({ id: 'r1', timestamp: '2026-01-01T00:00:00Z', insight: 'new' })}\n`,
  );
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);

  const cachedStatus = JSON.parse(runCli(['memory', 'status', '--json'], envB).stdout);
  assert.equal(cachedStatus.git.behind, 0);

  const liveStatus = JSON.parse(runCli(['memory', 'status', '--check-remote', '--json'], envB).stdout);
  assert.equal(liveStatus.git.behind, 1);
  assert.equal(typeof liveStatus.git.lastFetchedAt, 'string');
});

test('applyMemoryResolve aborts if target file changes after preview and malformed sidecar preserves duplicate occurrences', async (t) => {
  const box = makeSandbox(t);
  const bare = seedRemoteWithReadme(box);
  const homeA = join(box.linkBase, 'home-a');
  const homeB = join(box.linkBase, 'home-b');
  const vaultA = join(box.linkBase, 'vault-a');
  const vaultB = join(box.linkBase, 'vault-b');
  const envA = { ...box.env, KITTO_HOME: homeA, KITTO_HOST: 'pi' };
  const envB = { ...box.env, KITTO_HOME: homeB, KITTO_HOST: 'codex' };

  assert.equal(runCli(['memory', 'init', '--dir', vaultA, '--repo', bare, '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'init', '--dir', vaultB, '--repo', bare, '--apply'], envB).status, 0);

  const mdRel = 'projects/acme-12345678/handoffs/race.md';
  const jsonlRel = 'projects/acme-12345678/insights.jsonl';
  mkdirSync(join(vaultA, 'projects/acme-12345678/handoffs'), { recursive: true });
  writeFileSync(join(vaultA, mdRel), '# Base\n');
  writeFileSync(join(vaultA, jsonlRel), `${JSON.stringify({ id: 'base', timestamp: '2026-01-01T00:00:00Z', insight: 'b' })}\n`);
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);
  assert.equal(runCli(['memory', 'sync', '--apply'], envB).status, 0);

  writeFileSync(join(vaultA, mdRel), '# Remote\n');
  writeFileSync(
    join(vaultA, jsonlRel),
    `${JSON.stringify({ id: 'base', timestamp: '2026-01-01T00:00:00Z', insight: 'b' })}\n{broken\n{broken\n`,
  );
  assert.equal(runCli(['memory', 'sync', '--apply'], envA).status, 0);

  writeFileSync(join(vaultB, mdRel), '# Local\n');
  writeFileSync(
    join(vaultB, jsonlRel),
    `${JSON.stringify({ id: 'base', timestamp: '2026-01-01T00:00:00Z', insight: 'b' })}\n${JSON.stringify({ id: 'b2', timestamp: '2026-01-02T00:00:00Z', insight: 'from B' })}\n`,
  );
  const syncB = runCli(['memory', 'sync', '--apply', '--json'], envB);
  assert.equal(syncB.status, 0, syncB.stderr);
  const syncJson = JSON.parse(syncB.stdout) as { malformedJsonlFiles: Array<{ artifact: string; count: number }> };
  assert.equal(syncJson.malformedJsonlFiles.length, 1);
  assert.equal(syncJson.malformedJsonlFiles[0].count, 2);
  assert.equal(readFileSync(join(vaultB, syncJson.malformedJsonlFiles[0].artifact), 'utf8'), '{broken\n{broken\n');

  const statusB = await memoryStatus({ home: homeB, env: envB });
  const mdConflict = statusB.conflicts.find((item) => item.endsWith('.md'));
  assert.ok(mdConflict);

  const plan = await planMemoryResolve({ home: homeB, keep: 'remote', paths: [mdConflict], env: envB });
  writeFileSync(join(vaultB, mdRel), '# Newer local edit after preview\n');
  await assert.rejects(applyMemoryResolve(plan, { env: envB }), /Target file changed since preview/u);
  assert.equal(readFileSync(join(vaultB, mdRel), 'utf8'), '# Newer local edit after preview\n');
});
