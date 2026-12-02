import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';

type Entry = {
  id: string;
  timestamp: string;
  host?: string;
  scope?: string;
  context: string;
  insight: string;
  tags: string[];
  file_paths: string[];
  supersedes?: string;
  archived?: boolean;
  promoted_to?: string;
};

type Sandbox = {
  root: string;
  home: string;
  xdgData: string;
  kittoHome: string;
  vault: string;
  repo: string;
  env: NodeJS.ProcessEnv;
};

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const skillRoot = fileURLToPath(new URL('../skills/hindsight', import.meta.url));
const script = join(skillRoot, 'scripts', 'hindsight.ts');

function sandbox(t: TestContext): Sandbox {
  const base = realpathSync(tmpdir());
  const root = mkdtempSync(join(base, 'kitto-hindsight-'));
  assert.match(relative(base, root), /^kitto-hindsight-[^/]+$/u);
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const xdgData = join(root, 'xdg-data');
  const kittoHome = join(root, 'kitto-home');
  const vault = join(root, 'vault');
  const repo = join(root, 'repo');
  for (const dir of [home, xdgData, kittoHome, vault, repo]) mkdirSync(dir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: xdgData,
    KITTO_HOME: kittoHome,
    KITTO_VAULT_DIR: vault,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  delete env.KITTO_HOST;

  return { root, home, xdgData, kittoHome, vault, repo, env };
}

function runScript(scriptPath: string, cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function run(box: Sandbox, args: readonly string[], cwd = box.repo, envOverride?: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
  return runScript(script, cwd, args, envOverride ? { ...box.env, ...envOverride } : box.env);
}

function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function initGitRepo(dir: string, env: NodeJS.ProcessEnv, remoteUrl?: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main'], env);
  git(dir, ['config', 'user.email', 'test@example.invalid'], env);
  git(dir, ['config', 'user.name', 'Test'], env);
  if (remoteUrl !== undefined) {
    git(dir, ['remote', 'add', 'origin', remoteUrl], env);
  }
}

function projectKeyFor(box: Sandbox, dir = box.repo): string {
  const res = run(box, ['project-key', '--dir', dir], dir);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

function projectFile(box: Sandbox, dir = box.repo, vaultDir = box.vault): string {
  return join(vaultDir, 'projects', projectKeyFor(box, dir), 'insights.jsonl');
}

function globalFile(vaultDir: string): string {
  return join(vaultDir, 'global', 'insights.jsonl');
}

test('add writes L1 v2 JSONL with escaped strings, id, host, scope, and parsed lists', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env, 'https://github.com/phyzess/kitto.git');
  const context = 'context "quoted"\n中文\\path';
  const insight = 'insight "quoted"\n第二行\\value';
  const result = run(box, [
    'add',
    '--context',
    context,
    '--insight',
    insight,
    '--tags',
    ' alpha, ,β , ',
    '--files',
    ' src/a.ts, , docs/中文.md ',
    '--host',
    'pi',
    '--dir',
    box.repo,
    '--json',
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const entry = JSON.parse(result.stdout) as Entry;
  assert.ok(entry.id.length > 0);
  assert.equal(entry.host, 'pi');
  assert.equal(entry.scope, 'project');
  assert.equal(entry.context, context);
  assert.equal(entry.insight, insight);
  assert.deepEqual(entry.tags, ['alpha', 'β']);
  assert.deepEqual(entry.file_paths, ['src/a.ts', 'docs/中文.md']);
  assert.equal(new Date(entry.timestamp).toISOString(), entry.timestamp);

  const stored = readFileSync(projectFile(box), 'utf8');
  assert.equal(stored.split('\n').filter((line) => line.length > 0).length, 1);
  assert.deepEqual(JSON.parse(stored), entry);
  assert.match(stored, /\\n/u);
  assert.match(stored, /\\\\path/u);
  assert.match(stored, /中文/u);
});

test('add prints human output without --json and infers KITTO_HOST when provided', (t) => {
  const box = sandbox(t);
  const result = run(box, ['add', '--context', 'human context', '--insight', 'human insight', '--dir', box.repo], box.repo, {
    KITTO_HOST: 'dsh',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^Added hindsight entry for "human context" \[project:[^\]]+\]\n$/u);
  const stored = JSON.parse(readFileSync(projectFile(box), 'utf8')) as Entry;
  assert.equal(stored.context, 'human context');
  assert.equal(stored.host, 'dsh');
});

test('vault resolution order respects --vault > KITTO_VAULT_DIR > state.json memory.dir > KITTO_HOME/vault > XDG_DATA_HOME', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);

  const defaultXdgEnv = { ...box.env };
  delete defaultXdgEnv.KITTO_VAULT_DIR;
  delete defaultXdgEnv.KITTO_HOME;
  const xdgAdd = runScript(
    script,
    box.repo,
    ['add', '--context', 'xdg', '--insight', 'via xdg', '--dir', box.repo, '--json'],
    defaultXdgEnv,
  );
  assert.equal(xdgAdd.status, 0, xdgAdd.stderr);
  const expectedXdgVault = join(box.xdgData, 'kitto', 'vault');
  assert.equal(existsSync(projectFile(box, box.repo, expectedXdgVault)), true);

  const homeFallbackEnv = { ...box.env };
  delete homeFallbackEnv.KITTO_VAULT_DIR;
  delete homeFallbackEnv.KITTO_HOME;
  delete homeFallbackEnv.XDG_DATA_HOME;
  const homeAdd = runScript(
    script,
    box.repo,
    ['add', '--context', 'home', '--insight', 'via home', '--dir', box.repo, '--json'],
    homeFallbackEnv,
  );
  assert.equal(homeAdd.status, 0, homeAdd.stderr);
  assert.equal(existsSync(projectFile(box, box.repo, join(box.home, '.local', 'share', 'kitto', 'vault'))), true);

  const kittoHomeEnv = { ...box.env };
  delete kittoHomeEnv.KITTO_VAULT_DIR;
  const kittoHomeAdd = runScript(
    script,
    box.repo,
    ['add', '--context', 'kh', '--insight', 'via kitto home', '--dir', box.repo, '--json'],
    kittoHomeEnv,
  );
  assert.equal(kittoHomeAdd.status, 0, kittoHomeAdd.stderr);
  assert.equal(existsSync(projectFile(box, box.repo, join(box.kittoHome, 'vault'))), true);

  const stateVault = join(box.root, 'state-vault');
  writeFileSync(join(box.kittoHome, 'state.json'), JSON.stringify({ schema: 2, memory: { dir: stateVault } }));
  const stateAdd = runScript(
    script,
    box.repo,
    ['add', '--context', 'state', '--insight', 'via state', '--dir', box.repo, '--json'],
    kittoHomeEnv,
  );
  assert.equal(stateAdd.status, 0, stateAdd.stderr);
  assert.equal(existsSync(projectFile(box, box.repo, stateVault)), true);

  const envAdd = run(box, ['add', '--context', 'env', '--insight', 'via KITTO_VAULT_DIR', '--dir', box.repo, '--json']);
  assert.equal(envAdd.status, 0, envAdd.stderr);
  assert.equal(existsSync(projectFile(box, box.repo, box.vault)), true);

  const cliVault = join(box.root, 'cli-vault');
  const cliAdd = run(box, ['add', '--context', 'cli', '--insight', 'via --vault', '--dir', box.repo, '--vault', cliVault, '--json']);
  assert.equal(cliAdd.status, 0, cliAdd.stderr);
  assert.equal(existsSync(projectFile(box, box.repo, cliVault)), true);
});

test('remote URL normalization produces identical project-key across checkouts and strips GIT_* overrides', (t) => {
  const box = sandbox(t);
  const urls = [
    'https://github.com/Phyzess/Kitto.git',
    'https://github.com/Phyzess/Kitto/',
    'https://user:secret@GitHub.COM/Phyzess/Kitto.git/',
    'http://token@github.com/Phyzess/Kitto',
    'ssh://git@GitHub.com/Phyzess/Kitto.git',
    'git@GitHub.com:Phyzess/Kitto.git',
  ];

  const keys: string[] = [];
  const checkouts: string[] = [];
  for (let index = 0; index < urls.length; index += 1) {
    const checkout = join(box.root, `checkout-${index}`);
    initGitRepo(checkout, box.env, urls[index]);
    checkouts.push(checkout);
    const res = run(box, ['project-key', '--dir', checkout, '--json']);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout) as { key: string; kind: string; normalizedRemote: string };
    assert.equal(parsed.kind, 'remote');
    assert.equal(parsed.normalizedRemote, 'github.com/Phyzess/Kitto');
    assert.match(parsed.key, /^github\.com-Phyzess-Kitto-[0-9a-f]{8}$/u);
    keys.push(parsed.key);
  }
  assert.equal(new Set(keys).size, 1);

  const upstreamOnly = join(box.root, 'upstream-only');
  initGitRepo(upstreamOnly, box.env);
  git(upstreamOnly, ['remote', 'add', 'upstream', 'git@github.com:Phyzess/Kitto.git'], box.env);
  assert.equal(projectKeyFor(box, upstreamOnly), keys[0]);

  const decoyRepo = join(box.root, 'decoy');
  initGitRepo(decoyRepo, box.env, 'https://github.com/other/decoy.git');
  const polluted = run(box, ['project-key', '--dir', checkouts[0]], checkouts[0], {
    GIT_DIR: join(decoyRepo, '.git'),
    GIT_WORK_TREE: decoyRepo,
  });
  assert.equal(polluted.status, 0, polluted.stderr);
  assert.equal(polluted.stdout.trim(), keys[0]);

  const nested = join(checkouts[5], 'packages', 'sub');
  mkdirSync(nested, { recursive: true });
  const added = run(box, ['add', '--context', 'cross-clone', '--insight', 'shared via remote key', '--json'], checkouts[0]);
  assert.equal(added.status, 0, added.stderr);
  const recalled = run(box, ['recall', '--json'], nested);
  assert.equal(recalled.status, 0, recalled.stderr);
  assert.equal((JSON.parse(recalled.stdout) as Entry[]).length, 1);
});

test('linked Git worktrees share one project-key with the main worktree with or without remotes', (t) => {
  const box = sandbox(t);
  const mainRepo = join(box.root, 'local-main');
  initGitRepo(mainRepo, box.env);
  writeFileSync(join(mainRepo, 'README.md'), 'init\n');
  git(mainRepo, ['add', 'README.md'], box.env);
  git(mainRepo, ['commit', '-m', 'init'], box.env);

  const worktreeDir = join(box.root, 'linked-wt');
  git(mainRepo, ['worktree', 'add', '-b', 'feat-wt', worktreeDir], box.env);

  const mainKey = projectKeyFor(box, mainRepo);
  const wtKey = projectKeyFor(box, worktreeDir);
  assert.match(mainKey, /^local-local-main-[0-9a-f]{12}$/u);
  assert.equal(wtKey, mainKey);

  const added = run(box, ['add', '--context', 'wt ctx', '--insight', 'wt insight', '--json'], mainRepo);
  assert.equal(added.status, 0, added.stderr);
  const entry = JSON.parse(added.stdout) as Entry;

  const recalled = run(box, ['recall', '--json'], worktreeDir);
  assert.equal(recalled.status, 0, recalled.stderr);
  assert.deepEqual(JSON.parse(recalled.stdout), [entry]);

  git(mainRepo, ['remote', 'add', 'origin', 'https://github.com/org/wt-repo.git'], box.env);
  assert.equal(projectKeyFor(box, worktreeDir), projectKeyFor(box, mainRepo));
  assert.match(projectKeyFor(box, worktreeDir), /^github\.com-org-wt-repo-[0-9a-f]{8}$/u);
});

test('non-Git directories use dir-<basename>-<hash12> and resolve symlinks identically', (t) => {
  const box = sandbox(t);
  const plain = join(box.root, 'plain workspace');
  mkdirSync(plain, { recursive: true });
  const link = join(box.root, 'plain-link');
  symlinkSync(plain, link);

  const infoRes = run(box, ['project-key', '--dir', link, '--json']);
  assert.equal(infoRes.status, 0, infoRes.stderr);
  const info = JSON.parse(infoRes.stdout) as { key: string; kind: string; commonDir: string | null };
  assert.equal(info.kind, 'dir');
  assert.equal(info.commonDir, null);
  assert.match(info.key, /^dir-plain-workspace-[0-9a-f]{12}$/u);
  assert.equal(projectKeyFor(box, plain), info.key);
});

test('add repairs unterminated line, recall strips BOM, assigns deterministic v1 hashes, and warns on malformed', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);
  const firstV1 = {
    timestamp: '2026-01-01T00:00:00.000Z',
    context: 'first',
    insight: 'one',
    tags: [],
    file_paths: [],
  };
  const file = projectFile(box);
  mkdirSync(join(box.vault, 'projects', projectKeyFor(box)), { recursive: true });
  writeFileSync(file, `\uFEFF${JSON.stringify(firstV1)}\n123\nnot valid JSON`);

  const added = run(box, ['add', '--context', 'second', '--insight', 'two', '--dir', box.repo, '--json']);
  assert.equal(added.status, 0, added.stderr);
  assert.equal(added.stderr, '');
  const second = JSON.parse(added.stdout) as Entry;
  assert.equal(readFileSync(file, 'utf8'), `\uFEFF${JSON.stringify(firstV1)}\n123\nnot valid JSON\n${JSON.stringify(second)}\n`);

  const recalled = run(box, ['recall', '--limit', '1', '--dir', box.repo, '--json']);
  assert.equal(recalled.status, 0, recalled.stderr);
  assert.match(recalled.stderr, /skipped 2 malformed lines/u);
  assert.deepEqual(JSON.parse(recalled.stdout), [second]);

  const all = run(box, ['recall', '--dir', box.repo, '--json']);
  assert.equal(all.status, 0, all.stderr);
  const entries = JSON.parse(all.stdout) as Entry[];
  assert.equal(entries.length, 2);
  assert.match(entries[0].id, /^v1-[0-9a-f]{16}$/u);
  assert.equal(entries[0].scope, 'project');
  assert.deepEqual(entries[1], second);

  const missingDir = join(box.root, 'missing-vault-repo');
  mkdirSync(missingDir);
  const missingJson = run(box, ['recall', '--dir', missingDir, '--json']);
  assert.equal(missingJson.status, 0, missingJson.stderr);
  assert.equal(missingJson.stdout, '[]\n');
  assert.equal(missingJson.stderr, '');
  const missingHuman = run(box, ['recall', '--dir', missingDir]);
  assert.equal(missingHuman.status, 0, missingHuman.stderr);
  assert.equal(missingHuman.stdout, '');
});

test('scope project, global, and all filter recall and search across fields', (t) => {
  const box = sandbox(t);
  const repoA = join(box.root, 'repo-a');
  const repoB = join(box.root, 'repo-b');
  initGitRepo(repoA, box.env, 'https://github.com/org/repo-a.git');
  initGitRepo(repoB, box.env, 'https://github.com/org/repo-b.git');

  const pA = JSON.parse(
    run(box, [
      'add',
      '--context',
      'alpha-TOKEN',
      '--insight',
      'project A note',
      '--tags',
      'tag-a',
      '--files',
      'src/a.ts',
      '--dir',
      repoA,
      '--json',
    ]).stdout,
  ) as Entry;
  const pB = JSON.parse(
    run(box, ['add', '--context', 'beta-token', '--insight', 'project B note', '--dir', repoB, '--json']).stdout,
  ) as Entry;
  const g1 = JSON.parse(
    run(box, [
      'add',
      '--scope',
      'global',
      '--context',
      'global ctx',
      '--insight',
      'global-token insight',
      '--tags',
      'global-tag',
      '--files',
      'global/doc.md',
      '--dir',
      repoA,
      '--json',
    ]).stdout,
  ) as Entry;

  const projectOnly = JSON.parse(run(box, ['recall', '--scope', 'project', '--dir', repoA, '--json']).stdout) as Entry[];
  assert.deepEqual(projectOnly, [pA]);

  const globalOnly = JSON.parse(run(box, ['recall', '--scope', 'global', '--dir', repoB, '--json']).stdout) as Entry[];
  assert.deepEqual(globalOnly, [g1]);

  const allA = JSON.parse(run(box, ['recall', '--dir', repoA, '--json']).stdout) as Entry[];
  assert.deepEqual(allA, [pA, g1]);
  assert.equal(
    allA.some((item) => item.id === pB.id),
    false,
  );

  for (const [keyword, expectedId] of [
    ['ALPHA-token', pA.id],
    ['GLOBAL-TOKEN', g1.id],
    ['TAG-A', pA.id],
    ['GLOBAL/DOC', g1.id],
  ] as const) {
    const res = run(box, ['search', keyword, '--dir', repoA, '--json']);
    assert.equal(res.status, 0, res.stderr);
    const items = JSON.parse(res.stdout) as Entry[];
    assert.deepEqual(
      items.map((item) => item.id),
      [expectedId],
    );
  }

  const limited = JSON.parse(run(box, ['search', 'token', '--limit', '1', '--dir', repoA, '--json']).stdout) as Entry[];
  assert.deepEqual(limited, [g1]);
});

test('archive appends tombstone without rewriting lines and --include-archived reveals folded entry', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);

  const added = JSON.parse(
    run(box, [
      'add',
      '--context',
      'distillable rule',
      '--insight',
      'move to public ADR',
      '--tags',
      'adr',
      '--files',
      'docs/adr/012.md',
      '--dir',
      box.repo,
      '--json',
    ]).stdout,
  ) as Entry;
  const beforeLines = readFileSync(projectFile(box), 'utf8').trimEnd().split('\n');
  assert.equal(beforeLines.length, 1);

  const archived = run(box, ['archive', added.id, '--promoted-to', 'docs/adr/012.md', '--dir', box.repo, '--json']);
  assert.equal(archived.status, 0, archived.stderr);
  const tombstone = JSON.parse(archived.stdout) as { id: string; archived: boolean; promoted_to: string };
  assert.equal(tombstone.id, added.id);
  assert.equal(tombstone.archived, true);
  assert.equal(tombstone.promoted_to, 'docs/adr/012.md');

  const afterLines = readFileSync(projectFile(box), 'utf8').trimEnd().split('\n');
  assert.equal(afterLines.length, 2);
  assert.equal(afterLines[0], beforeLines[0]);

  assert.deepEqual(JSON.parse(run(box, ['recall', '--dir', box.repo, '--json']).stdout), []);
  assert.deepEqual(JSON.parse(run(box, ['search', 'distillable', '--dir', box.repo, '--json']).stdout), []);

  const included = JSON.parse(run(box, ['recall', '--include-archived', '--dir', box.repo, '--json']).stdout) as Entry[];
  assert.equal(included.length, 1);
  assert.equal(included[0].id, added.id);
  assert.equal(included[0].context, 'distillable rule');
  assert.equal(included[0].insight, 'move to public ADR');
  assert.deepEqual(included[0].tags, ['adr']);
  assert.equal(included[0].archived, true);
  assert.equal(included[0].promoted_to, 'docs/adr/012.md');

  const missingArchive = run(box, ['archive', 'nonexistent-id', '--dir', box.repo]);
  assert.equal(missingArchive.status, 1);
  assert.match(missingArchive.stderr, /entry not found/u);

  const duplicateArchive = run(box, ['archive', added.id, '--promoted-to', 'other-ref', '--dir', box.repo]);
  assert.equal(duplicateArchive.status, 1);
  assert.match(duplicateArchive.stderr, /already archived/u);
  const afterDuplicateLines = readFileSync(projectFile(box), 'utf8').trimEnd().split('\n');
  assert.equal(afterDuplicateLines.length, 2);

  const globalAdded = JSON.parse(
    run(box, ['add', '--scope', 'global', '--context', 'global ctx', '--insight', 'retire global note', '--dir', box.repo, '--json'])
      .stdout,
  ) as Entry;
  const globalArchive = run(box, ['archive', globalAdded.id, '--scope', 'global', '--dir', box.repo, '--json']);
  assert.equal(globalArchive.status, 0, globalArchive.stderr);
  assert.deepEqual(JSON.parse(run(box, ['recall', '--scope', 'global', '--dir', box.repo, '--json']).stdout), []);
  const globalArchived = JSON.parse(
    run(box, ['recall', '--scope', 'global', '--include-archived', '--dir', box.repo, '--json']).stdout,
  ) as Entry[];
  assert.equal(globalArchived.length, 1);
  assert.equal(globalArchived[0].id, globalAdded.id);
  assert.equal(globalArchived[0].archived, true);
});

test('symlinked subdirectory at different depth resolves same project-key as repo root', (t) => {
  const box = sandbox(t);
  const realRepo = join(box.root, 'real-repo');
  const nestedApp = join(realRepo, 'packages', 'app');
  initGitRepo(realRepo, box.env);
  mkdirSync(nestedApp, { recursive: true });

  const shallowLink = join(box.root, 'app-link');
  symlinkSync(nestedApp, shallowLink);

  const repoKey = projectKeyFor(box, realRepo);
  const shallowKey = projectKeyFor(box, shallowLink);
  assert.match(repoKey, /^local-real-repo-[0-9a-f]{12}$/u);
  assert.equal(shallowKey, repoKey);

  const added = run(box, ['add', '--context', 'depth-diff symlink', '--insight', 'resolved via canonical baseDir', '--json'], shallowLink);
  assert.equal(added.status, 0, added.stderr);
  const entry = JSON.parse(added.stdout) as Entry;
  assert.deepEqual(JSON.parse(run(box, ['recall', '--json'], realRepo).stdout), [entry]);

  git(realRepo, ['remote', 'add', 'origin', 'https://github.com/org/depth-repo.git'], box.env);
  assert.equal(projectKeyFor(box, shallowLink), projectKeyFor(box, realRepo));
});

test('missing or invalid timestamps sort oldest and lose to valid tombstones, and empty insights.jsonl works cleanly', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);

  const vaultFile = projectFile(box);
  mkdirSync(join(box.vault, 'projects', projectKeyFor(box)), { recursive: true });
  writeFileSync(vaultFile, '');

  assert.deepEqual(JSON.parse(run(box, ['recall', '--dir', box.repo, '--json']).stdout), []);
  const emptyAppend = run(box, ['add', '--context', 'valid-entry', '--insight', 'has valid timestamp', '--dir', box.repo, '--json']);
  assert.equal(emptyAppend.status, 0, emptyAppend.stderr);
  const validEntry = JSON.parse(emptyAppend.stdout) as Entry;
  assert.equal(readFileSync(vaultFile, 'utf8').split('\n').filter(Boolean).length, 1);

  const invalidTsEntry = {
    id: 'bad-ts-1',
    timestamp: 'not-a-valid-date',
    scope: 'project',
    context: 'bad ts',
    insight: 'invalid date entry',
    tags: [],
    file_paths: [],
  };
  const missingTsEntry = {
    id: 'missing-ts-1',
    scope: 'project',
    context: 'missing ts',
    insight: 'no timestamp field',
    tags: [],
    file_paths: [],
  };
  writeFileSync(vaultFile, `${JSON.stringify(invalidTsEntry)}\n${JSON.stringify(missingTsEntry)}\n${JSON.stringify(validEntry)}\n`);

  const ordered = JSON.parse(run(box, ['recall', '--dir', box.repo, '--json']).stdout) as Entry[];
  assert.deepEqual(
    ordered.map((item) => item.id),
    ['missing-ts-1', 'bad-ts-1', validEntry.id],
  );
  const limited = JSON.parse(run(box, ['recall', '--limit', '1', '--dir', box.repo, '--json']).stdout) as Entry[];
  assert.deepEqual(
    limited.map((item) => item.id),
    [validEntry.id],
  );

  assert.equal(run(box, ['archive', 'bad-ts-1', '--dir', box.repo]).status, 0);
  assert.equal(run(box, ['archive', 'missing-ts-1', '--dir', box.repo]).status, 0);
  const activeOnly = JSON.parse(run(box, ['recall', '--dir', box.repo, '--json']).stdout) as Entry[];
  assert.deepEqual(
    activeOnly.map((item) => item.id),
    [validEntry.id],
  );
  const archivedView = JSON.parse(run(box, ['recall', '--include-archived', '--dir', box.repo, '--json']).stdout) as Entry[];
  assert.equal(archivedView.find((item) => item.id === 'bad-ts-1')?.archived, true);
  assert.equal(archivedView.find((item) => item.id === 'missing-ts-1')?.archived, true);
});

test('supersedes hides replaced active entry and restores it if the replacement is archived', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);

  const first = JSON.parse(
    run(box, ['add', '--context', 'auth', '--insight', 'old auth path', '--dir', box.repo, '--json']).stdout,
  ) as Entry;
  const second = JSON.parse(
    run(box, ['add', '--context', 'auth', '--insight', 'new auth path', '--supersedes', first.id, '--dir', box.repo, '--json']).stdout,
  ) as Entry;

  const active = JSON.parse(run(box, ['recall', '--dir', box.repo, '--json']).stdout) as Entry[];
  assert.deepEqual(
    active.map((item) => item.id),
    [second.id],
  );
  assert.deepEqual(
    (JSON.parse(run(box, ['search', 'auth', '--dir', box.repo, '--json']).stdout) as Entry[]).map((item) => item.id),
    [second.id],
  );

  const withArchived = JSON.parse(run(box, ['recall', '--include-archived', '--dir', box.repo, '--json']).stdout) as Entry[];
  assert.deepEqual(
    withArchived.map((item) => item.id),
    [first.id, second.id],
  );

  assert.equal(run(box, ['archive', second.id, '--dir', box.repo]).status, 0);
  const restored = JSON.parse(run(box, ['recall', '--dir', box.repo, '--json']).stdout) as Entry[];
  assert.deepEqual(
    restored.map((item) => item.id),
    [first.id],
  );
});

test('promote copies an active project entry to global and archives the project entry', (t) => {
  const box = sandbox(t);
  const repoA = join(box.root, 'repo-a');
  const repoB = join(box.root, 'repo-b');
  initGitRepo(repoA, box.env, 'https://github.com/org/repo-a.git');
  initGitRepo(repoB, box.env, 'https://github.com/org/repo-b.git');

  const proj = JSON.parse(
    run(box, [
      'add',
      '--context',
      'node 26 erasable ts',
      '--insight',
      'avoid TypeScript enums in runtime files',
      '--tags',
      'ts,node',
      '--files',
      'lib/paths.ts',
      '--host',
      'codex',
      '--dir',
      repoA,
      '--json',
    ]).stdout,
  ) as Entry;

  const promotedRes = run(box, ['promote', proj.id, '--dir', repoA, '--json']);
  assert.equal(promotedRes.status, 0, promotedRes.stderr);
  const payload = JSON.parse(promotedRes.stdout) as {
    promoted: Entry;
    archived: { id: string; archived: boolean; promoted_to: string };
  };

  assert.notEqual(payload.promoted.id, proj.id);
  assert.equal(payload.promoted.scope, 'global');
  assert.equal(payload.promoted.host, 'codex');
  assert.equal(payload.promoted.context, proj.context);
  assert.equal(payload.promoted.insight, proj.insight);
  assert.deepEqual(payload.promoted.tags, proj.tags);
  assert.deepEqual(payload.promoted.file_paths, proj.file_paths);

  assert.equal(payload.archived.id, proj.id);
  assert.equal(payload.archived.archived, true);
  assert.equal(payload.archived.promoted_to, `global:${payload.promoted.id}`);

  assert.deepEqual(JSON.parse(run(box, ['recall', '--scope', 'project', '--dir', repoA, '--json']).stdout), []);
  const projectArchived = JSON.parse(
    run(box, ['recall', '--scope', 'project', '--include-archived', '--dir', repoA, '--json']).stdout,
  ) as Entry[];
  assert.equal(projectArchived[0].archived, true);
  assert.equal(projectArchived[0].promoted_to, `global:${payload.promoted.id}`);

  const repoBRecall = JSON.parse(run(box, ['recall', '--dir', repoB, '--json']).stdout) as Entry[];
  assert.deepEqual(repoBRecall, [payload.promoted]);
  assert.equal(existsSync(globalFile(box.vault)), true);

  const secondPromote = run(box, ['promote', proj.id, '--dir', repoA]);
  assert.equal(secondPromote.status, 1);
  assert.match(secondPromote.stderr, /active project entry not found/u);
});

test('migrate imports legacy .pi/hindsight.jsonl idempotently, preserves it, and recall emits stderr warning', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env, 'https://github.com/org/legacy-repo.git');

  const legacyDir = join(box.repo, '.pi');
  const legacyFile = join(legacyDir, 'hindsight.jsonl');
  mkdirSync(legacyDir, { recursive: true });
  const v1A = { timestamp: '2026-01-01T00:00:00.000Z', context: 'legacy-1', insight: 'one', tags: ['v1'], file_paths: [] };
  const v1B = { timestamp: '2026-01-02T00:00:00.000Z', context: 'legacy-2', insight: 'two', tags: [], file_paths: ['a.ts'] };
  const rawLegacy = `${JSON.stringify(v1A)}\nbad json line\n${JSON.stringify(v1B)}\n`;
  writeFileSync(legacyFile, rawLegacy);

  const recallBefore = run(box, ['recall', '--dir', box.repo, '--json']);
  assert.equal(recallBefore.status, 0, recallBefore.stderr);
  assert.match(recallBefore.stderr, /hindsight\.ts migrate/u);
  assert.deepEqual(JSON.parse(recallBefore.stdout), []);

  const globalOnly = run(box, ['recall', '--scope', 'global', '--dir', box.repo, '--json']);
  assert.equal(globalOnly.status, 0, globalOnly.stderr);
  assert.equal(globalOnly.stderr, '');

  const firstMigrate = run(box, ['migrate', '--dir', box.repo, '--json']);
  assert.equal(firstMigrate.status, 0, firstMigrate.stderr);
  assert.match(firstMigrate.stderr, /skipped 1 malformed line/u);
  const firstReport = JSON.parse(firstMigrate.stdout) as {
    migrated: number;
    skipped: number;
    malformed: number;
    legacyPreserved: boolean;
  };
  assert.equal(firstReport.migrated, 2);
  assert.equal(firstReport.skipped, 0);
  assert.equal(firstReport.malformed, 1);
  assert.equal(firstReport.legacyPreserved, true);
  assert.equal(readFileSync(legacyFile, 'utf8'), rawLegacy);

  const recalledAfter = run(box, ['recall', '--dir', box.repo, '--json']);
  assert.equal(recalledAfter.status, 0, recalledAfter.stderr);
  assert.match(recalledAfter.stderr, /hindsight\.ts migrate/u);
  const migratedEntries = JSON.parse(recalledAfter.stdout) as Entry[];
  assert.equal(migratedEntries.length, 2);
  assert.match(migratedEntries[0].id, /^v1-[0-9a-f]{16}$/u);
  assert.equal(migratedEntries[0].scope, 'project');

  const secondMigrate = run(box, ['migrate', '--dir', box.repo, '--json']);
  assert.equal(secondMigrate.status, 0, secondMigrate.stderr);
  const secondReport = JSON.parse(secondMigrate.stdout) as { migrated: number; skipped: number };
  assert.equal(secondReport.migrated, 0);
  assert.equal(secondReport.skipped, 2);

  rmSync(legacyFile);
  const recallClean = run(box, ['recall', '--dir', box.repo, '--json']);
  assert.equal(recallClean.status, 0, recallClean.stderr);
  assert.equal(recallClean.stderr, '');
  assert.equal((JSON.parse(recallClean.stdout) as Entry[]).length, 2);

  const missingMigrate = run(box, ['migrate', '--dir', box.repo, '--json']);
  assert.equal(missingMigrate.status, 0, missingMigrate.stderr);
  assert.equal((JSON.parse(missingMigrate.stdout) as { missing: boolean; migrated: number }).missing, true);
});

test('help succeeds and invalid usage exits with status 2', (t) => {
  const box = sandbox(t);
  const help = run(box, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: hindsight\.ts/u);
  assert.equal(help.stderr, '');

  const cases: readonly string[][] = [
    ['add', '--insight', 'missing context', '--dir', box.repo],
    ['add', '--context', '--insight', 'missing context'],
    ['add', '--context', 'missing insight', '--dir', box.repo],
    ['add', '--context', 'valid context', '--insight', 'valid insight', '--limit', '1', '--dir', box.repo],
    ['add', '--context', 'valid', '--insight', 'valid', '--scope', 'all', '--dir', box.repo],
    ['add', '--context', 'valid', '--insight', 'valid', '--host', 'invalid-host', '--dir', box.repo],
    ['recall', '--limit', 'not-a-number', '--dir', box.repo],
    ['recall', '--context', 'not valid', '--dir', box.repo],
    ['recall', '--scope', 'invalid', '--dir', box.repo],
    ['search', '   ', '--dir', box.repo],
    ['promote', '--dir', box.repo],
    ['archive', '--dir', box.repo],
    ['archive', 'id-1', '--scope', 'all', '--dir', box.repo],
    ['unknown', '--dir', box.repo],
    ['recall', '--dir', join(box.root, 'missing-dir')],
  ];
  for (const args of cases) {
    const result = run(box, args);
    assert.equal(result.status, 2, `expected usage exit for ${args.join(' ')}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^hindsight:/u);
  }
});

test('isolated copy outside repository works with symlinked TMPDIR, repo, and vault', (t) => {
  const box = sandbox(t);
  const deployRoot = join(box.root, 'deploy');
  const deployedSkill = join(deployRoot, 'hindsight');
  mkdirSync(deployRoot, { recursive: true });
  cpSync(skillRoot, deployedSkill, { recursive: true });
  const relToRepo = relative(realpathSync(repoRoot), realpathSync(deployedSkill));
  assert.equal(isAbsolute(relToRepo) || relToRepo === '..' || relToRepo.startsWith(`..${sep}`), true);
  const deployedScript = join(deployedSkill, 'scripts', 'hindsight.ts');

  const realRepo = join(box.root, 'real-repo');
  const nested = join(realRepo, 'packages', 'app');
  initGitRepo(realRepo, box.env);
  mkdirSync(nested, { recursive: true });

  const linkDir = join(box.root, 'symlinks');
  mkdirSync(linkDir, { recursive: true });
  const repoLink = join(linkDir, 'repo-link');
  const vaultLink = join(linkDir, 'vault-link');
  const tmpLink = join(linkDir, 'tmp-link');
  const tmpTarget = join(box.root, 'tmp-target');
  mkdirSync(tmpTarget, { recursive: true });
  symlinkSync(realRepo, repoLink);
  symlinkSync(box.vault, vaultLink);
  symlinkSync(tmpTarget, tmpLink);

  const env = { ...box.env, KITTO_VAULT_DIR: vaultLink, TMPDIR: tmpLink };
  const added = runScript(
    deployedScript,
    nested,
    [
      'add',
      '--context',
      'isolated deployment',
      '--insight',
      'self-contained script runs outside repo',
      '--tags',
      'deploy,hindsight',
      '--files',
      'scripts/hindsight.ts',
      '--json',
    ],
    env,
  );
  assert.equal(added.status, 0, added.stderr);
  assert.equal(added.stderr, '');
  const entry = JSON.parse(added.stdout) as Entry;

  const recalled = runScript(deployedScript, join(repoLink, 'packages', 'app'), ['recall', '--limit', '5', '--json'], env);
  assert.equal(recalled.status, 0, recalled.stderr);
  assert.equal(recalled.stderr, '');
  assert.deepEqual(JSON.parse(recalled.stdout), [entry]);

  const searched = runScript(deployedScript, join(repoLink, 'packages', 'app'), ['search', 'self-contained', '--json'], env);
  assert.equal(searched.status, 0, searched.stderr);
  assert.equal(searched.stderr, '');
  assert.deepEqual(JSON.parse(searched.stdout), [entry]);

  const promoted = runScript(deployedScript, repoLink, ['promote', entry.id, '--json'], env);
  assert.equal(promoted.status, 0, promoted.stderr);
  const globalRecalled = runScript(deployedScript, repoLink, ['recall', '--scope', 'global', '--json'], env);
  assert.equal(globalRecalled.status, 0, globalRecalled.stderr);
  assert.equal((JSON.parse(globalRecalled.stdout) as Entry[]).length, 1);
});

test('recall reports active L2 handoff index on stderr without polluting stdout', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env, 'https://github.com/phyzess/kitto.git');
  const added = run(box, ['add', '--context', 'l1 ctx', '--insight', 'l1 insight', '--dir', box.repo, '--json']);
  assert.equal(added.status, 0, added.stderr);
  const entry = JSON.parse(added.stdout) as Entry;

  const key = projectKeyFor(box);
  const handoffsDir = join(box.vault, 'projects', key, 'handoffs');
  mkdirSync(join(handoffsDir, 'nested'), { recursive: true });
  writeFileSync(join(handoffsDir, 'nested', 'ignored.md'), '# Nested Ignored\n');
  writeFileSync(join(handoffsDir, 'notes.txt'), '# Not Markdown\n');
  writeFileSync(join(handoffsDir, 'b-no-heading.md'), 'plain body without heading\nSECRET_HANDOFF_BODY_TOKEN\n');
  writeFileSync(
    join(handoffsDir, 'a-kit-124.md'),
    ['```sh', '# comment in code fence', '```', '# kitto 交接：wire L2 handoffs', '', 'SECRET_HANDOFF_BODY_TOKEN'].join('\n'),
  );

  const recallJson = run(box, ['recall', '--scope', 'all', '--dir', box.repo, '--json']);
  assert.equal(recallJson.status, 0);
  assert.deepEqual(JSON.parse(recallJson.stdout), [entry]);
  assert.equal(recallJson.stdout.includes('SECRET_HANDOFF_BODY_TOKEN'), false);
  assert.equal(recallJson.stderr.trim(), 'hindsight: active handoffs (2): a-kit-124.md — kitto 交接：wire L2 handoffs; b-no-heading.md');

  const recallHuman = run(box, ['recall', '--scope', 'project', '--dir', box.repo]);
  assert.equal(recallHuman.status, 0);
  const lines = recallHuman.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Entry);
  assert.deepEqual(lines, [entry]);
  assert.match(recallHuman.stderr, /^hindsight: active handoffs \(2\): a-kit-124\.md — kitto 交接：wire L2 handoffs; b-no-heading\.md\n$/u);

  const recallGlobal = run(box, ['recall', '--scope', 'global', '--dir', box.repo, '--json']);
  assert.equal(recallGlobal.status, 0, recallGlobal.stderr);
  assert.equal(recallGlobal.stderr, '');
  assert.deepEqual(JSON.parse(recallGlobal.stdout), []);
});

test('search --include-docs scans L3 private docs and L2 handoffs with scope filtering and limit', (t) => {
  type DocMatch = {
    kind: 'doc';
    scope: 'project' | 'global';
    tier: 'adrs' | 'notes' | 'handoffs';
    path: string;
    title: string;
    snippet: string;
  };

  const box = sandbox(t);
  initGitRepo(box.repo, box.env, 'https://github.com/phyzess/kitto.git');
  const l1 = run(box, ['add', '--context', 'quartz cache', '--insight', 'L1 insight about Quartz', '--dir', box.repo, '--json']);
  assert.equal(l1.status, 0, l1.stderr);
  const l1Entry = JSON.parse(l1.stdout) as Entry;

  const key = projectKeyFor(box);
  const globalAdr = join(box.vault, 'global', 'adrs', '001-quartz.md');
  const globalNote = join(box.vault, 'global', 'notes', 'sync.md');
  const projectAdr = join(box.vault, 'projects', key, 'adrs', '012-vault.md');
  const projectNote = join(box.vault, 'projects', key, 'notes', 'quartz-filename-only.md');
  const projectHandoff = join(box.vault, 'projects', key, 'handoffs', 'KIT-124.md');
  for (const file of [globalAdr, globalNote, projectAdr, projectNote, projectHandoff]) {
    mkdirSync(join(file, '..'), { recursive: true });
  }
  writeFileSync(globalAdr, '# Global Quartz ADR\n\nCross-project ADR decision.\n');
  writeFileSync(globalNote, '# Sync Notes\n\nUses QUARTZ checksums in global notes.\n');
  writeFileSync(projectAdr, '# Vault ADR\n\nProject-level quartz protocol details.\n');
  writeFileSync(projectNote, '# Filename Match Title\n\nBody without the search word.\n');
  writeFileSync(projectHandoff, '# Handoff: Quartz Migration\n\nContinue migrating handoffs.\n');

  const l1Only = run(box, ['search', 'quartz', '--dir', box.repo, '--json']);
  assert.equal(l1Only.status, 0, l1Only.stderr);
  assert.deepEqual(JSON.parse(l1Only.stdout), [l1Entry]);

  const allWithDocs = run(box, ['search', 'quartz', '--include-docs', '--limit', '10', '--dir', box.repo, '--json']);
  assert.equal(allWithDocs.status, 0, allWithDocs.stderr);
  const allResults = JSON.parse(allWithDocs.stdout) as Array<Entry | DocMatch>;
  assert.equal(allResults.length, 6);
  assert.deepEqual(allResults[0], l1Entry);
  const docs = allResults.slice(1) as DocMatch[];
  assert.deepEqual(
    docs.map((doc) => ({ kind: doc.kind, scope: doc.scope, tier: doc.tier, path: doc.path, title: doc.title })),
    [
      { kind: 'doc', scope: 'global', tier: 'adrs', path: globalAdr, title: 'Global Quartz ADR' },
      { kind: 'doc', scope: 'global', tier: 'notes', path: globalNote, title: 'Sync Notes' },
      { kind: 'doc', scope: 'project', tier: 'adrs', path: projectAdr, title: 'Vault ADR' },
      { kind: 'doc', scope: 'project', tier: 'notes', path: projectNote, title: 'Filename Match Title' },
      { kind: 'doc', scope: 'project', tier: 'handoffs', path: projectHandoff, title: 'Handoff: Quartz Migration' },
    ],
  );
  assert.match(docs[1].snippet, /QUARTZ checksums/u);
  assert.equal(docs[3].snippet, 'Body without the search word.');

  const globalOnly = run(box, ['search', 'quartz', '--include-docs', '--scope', 'global', '--dir', box.repo, '--json']);
  assert.equal(globalOnly.status, 0, globalOnly.stderr);
  const globalResults = JSON.parse(globalOnly.stdout) as DocMatch[];
  assert.equal(globalResults.length, 2);
  assert.deepEqual(
    globalResults.map((doc) => doc.tier),
    ['adrs', 'notes'],
  );

  const projectOnly = run(box, ['search', 'quartz', '--include-docs', '--scope', 'project', '--dir', box.repo, '--json']);
  assert.equal(projectOnly.status, 0, projectOnly.stderr);
  const projectResults = JSON.parse(projectOnly.stdout) as Array<Entry | DocMatch>;
  assert.equal(projectResults.length, 4);
  assert.deepEqual(
    (projectResults.slice(1) as DocMatch[]).map((doc) => doc.tier),
    ['adrs', 'notes', 'handoffs'],
  );

  const limited = run(box, ['search', 'quartz', '--include-docs', '--limit', '3', '--dir', box.repo]);
  assert.equal(limited.status, 0, limited.stderr);
  const limitedLines = limited.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Entry | DocMatch);
  assert.equal(limitedLines.length, 3);
  assert.deepEqual(limitedLines[0], l1Entry);
  assert.equal((limitedLines[1] as DocMatch).path, globalAdr);
  assert.equal((limitedLines[2] as DocMatch).path, globalNote);
});

test('search rejects --include-docs on all non-search subcommands with exit code 2', (t) => {
  const box = sandbox(t);
  const invalidCases: readonly string[][] = [
    ['add', '--context', 'c', '--insight', 'i', '--include-docs', '--dir', box.repo],
    ['recall', '--include-docs', '--dir', box.repo],
    ['promote', 'id-1', '--include-docs', '--dir', box.repo],
    ['archive', 'id-1', '--include-docs', '--dir', box.repo],
    ['migrate', '--include-docs', '--dir', box.repo],
    ['project-key', '--include-docs', '--dir', box.repo],
  ];
  for (const args of invalidCases) {
    const result = run(box, args);
    assert.equal(result.status, 2, `expected exit 2 for ${args.join(' ')}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^hindsight: --include-docs is only valid with search/u);
  }
});

test('redact scrubs secret-bearing entries in place, excludes them from recall, and preserves other records (Issue #130)', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);

  const safeAdded = JSON.parse(
    run(box, ['add', '--context', 'safe', '--insight', 'keep this insight', '--dir', box.repo, '--json']).stdout,
  ) as Entry;
  const secretToken = 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456';
  const leakyAdded = JSON.parse(
    run(box, ['add', '--context', `leak ${secretToken}`, '--insight', `token is ${secretToken}`, '--dir', box.repo, '--json']).stdout,
  ) as Entry;

  assert.equal(run(box, ['archive', leakyAdded.id, '--dir', box.repo]).status, 0);
  const vaultFile = projectFile(box);
  assert.equal(readFileSync(vaultFile, 'utf8').includes(secretToken), true);

  const redactedRes = run(box, ['redact', leakyAdded.id, '--reason', 'accidental token', '--dir', box.repo, '--json']);
  assert.equal(redactedRes.status, 0, redactedRes.stderr);
  assert.equal(redactedRes.stdout.includes(secretToken), false);
  assert.equal(redactedRes.stderr.includes(secretToken), false);
  const redactedJson = JSON.parse(redactedRes.stdout) as { id: string; redactedLines: number; reason: string };
  assert.equal(redactedJson.id, leakyAdded.id);
  assert.equal(redactedJson.redactedLines, 2);
  assert.equal(redactedJson.reason, 'accidental token');

  const rawAfter = readFileSync(vaultFile, 'utf8');
  assert.equal(rawAfter.includes(secretToken), false);

  const recalled = JSON.parse(run(box, ['recall', '--dir', box.repo, '--json']).stdout) as Entry[];
  assert.deepEqual(
    recalled.map((item) => item.id),
    [safeAdded.id],
  );

  const allEntries = JSON.parse(run(box, ['recall', '--include-archived', '--dir', box.repo, '--json']).stdout) as Array<
    Entry & { redacted?: boolean; redacted_reason?: string }
  >;
  const scrubbed = allEntries.find((item) => item.id === leakyAdded.id);
  assert.equal(scrubbed?.archived, true);
  assert.equal(scrubbed?.redacted, true);
  assert.equal(scrubbed?.context, '[REDACTED]');
  assert.equal(scrubbed?.insight, '[REDACTED]');
  assert.equal(scrubbed?.redacted_reason, 'accidental token');

  const missing = run(box, ['redact', 'no-such-id', '--dir', box.repo]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /entry not found in project scope/u);
});

test('recall warns on stale vault fetch and --check-remote reports behind count (Issue #133)', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);

  const bare = join(box.root, 'vault-remote.git');
  git(box.root, ['init', '--bare', '-b', 'main', bare], box.env);

  const machineA = join(box.root, 'vault-a');
  git(box.root, ['clone', bare, machineA], box.env);
  git(machineA, ['config', 'user.email', 'a@example.invalid'], box.env);
  git(machineA, ['config', 'user.name', 'Machine A'], box.env);
  writeFileSync(join(machineA, 'README.md'), '# Vault\n');
  git(machineA, ['add', 'README.md'], box.env);
  git(machineA, ['commit', '-m', 'seed'], box.env);
  git(machineA, ['push', '-u', 'origin', 'main'], box.env);

  rmSync(box.vault, { recursive: true, force: true });
  git(box.root, ['clone', bare, box.vault], box.env);

  const neverFetched = run(box, ['recall', '--dir', box.repo, '--json']);
  assert.equal(neverFetched.status, 0, neverFetched.stderr);
  assert.match(neverFetched.stderr, /vault remote has not been fetched yet/u);

  const upToDate = run(box, ['recall', '--check-remote', '--dir', box.repo, '--json']);
  assert.equal(upToDate.status, 0, upToDate.stderr);
  assert.doesNotMatch(upToDate.stderr, /vault is behind|has not been fetched|last fetched/u);

  const fetchHead = join(box.vault, '.git', 'FETCH_HEAD');
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
  utimesSync(fetchHead, twoDaysAgo, twoDaysAgo);
  const staleWarn = run(box, ['recall', '--dir', box.repo, '--json']);
  assert.equal(staleWarn.status, 0, staleWarn.stderr);
  assert.match(staleWarn.stderr, /vault remote was last fetched \d+h ago/u);

  writeFileSync(join(machineA, 'note.md'), '# Remote update\n');
  git(machineA, ['add', 'note.md'], box.env);
  git(machineA, ['commit', '-m', 'remote update'], box.env);
  git(machineA, ['push', 'origin', 'main'], box.env);

  const behindCheck = run(box, ['recall', '--check-remote', '--dir', box.repo, '--json']);
  assert.equal(behindCheck.status, 0, behindCheck.stderr);
  assert.match(behindCheck.stderr, /vault is behind origin\/main by 1 commit\(s\)/u);

  const badFlag = run(box, ['search', 'foo', '--check-remote', '--dir', box.repo]);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /--check-remote is only valid with recall/u);
});

test('redact resolves symlinked JSONL stores in place and preserves restrictive file permissions', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);

  const realStoreDir = join(box.root, 'real-store');
  mkdirSync(realStoreDir, { recursive: true });
  const realFile = join(realStoreDir, 'insights.jsonl');
  const secretToken = 'ghp_ZyXwVuTsRqPoNmLkJiHgFeDcBa987654';
  writeFileSync(
    realFile,
    `${JSON.stringify({ id: 'sym-1', timestamp: '2026-01-01T00:00:00Z', scope: 'project', context: 'c', insight: `secret ${secretToken}`, tags: [], file_paths: [] })}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  chmodSync(realFile, 0o600);

  const linkFile = projectFile(box);
  mkdirSync(join(box.vault, 'projects', projectKeyFor(box)), { recursive: true });
  symlinkSync(realFile, linkFile);

  const res = run(box, ['redact', 'sym-1', '--dir', box.repo, '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(lstatSync(linkFile).isSymbolicLink(), true);
  assert.equal(readFileSync(realFile, 'utf8').includes(secretToken), false);
  assert.equal(statSync(realFile).mode & 0o777, 0o600);
});
