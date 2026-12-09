import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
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
import { test, type TestContext } from 'vitest';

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
  redacted?: boolean;
  redacted_reason?: string;
};
type DocMatch = {
  kind: 'doc';
  scope: 'project' | 'global';
  tier: 'adrs' | 'notes' | 'handoffs';
  path: string;
  title: string;
  snippet: string;
};
type Sandbox = { root: string; home: string; xdgData: string; kittoHome: string; vault: string; repo: string; env: NodeJS.ProcessEnv };

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const skillRoot = fileURLToPath(new URL('../skills/hindsight', import.meta.url));
const script = join(skillRoot, 'scripts', 'hindsight.ts');

function sandbox(t: TestContext): Sandbox {
  const base = realpathSync(tmpdir());
  const root = mkdtempSync(join(base, 'kitto-hindsight-'));
  assert.match(relative(base, root), /^kitto-hindsight-[^/]+$/u);
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'),
    xdgData = join(root, 'xdg-data'),
    kittoHome = join(root, 'kitto-home'),
    vault = join(root, 'vault'),
    repo = join(root, 'repo');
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
  const res = spawnSync(process.execPath, [scriptPath, ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  assert.ifError(res.error);
  assert.equal(res.signal, null);
  return res;
}

const run = (box: Sandbox, args: readonly string[], cwd = box.repo, envOverride?: NodeJS.ProcessEnv) =>
  runScript(script, cwd, args, envOverride ? { ...box.env, ...envOverride } : box.env);

function runJson<T = Entry>(box: Sandbox, args: readonly string[], cwd = box.repo, envOverride?: NodeJS.ProcessEnv): T {
  const res = run(box, args, cwd, envOverride);
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as T;
}

function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const res = spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function initGitRepo(dir: string, env: NodeJS.ProcessEnv, remoteUrl?: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main'], env);
  git(dir, ['config', 'user.email', 'test@example.invalid'], env);
  git(dir, ['config', 'user.name', 'Test'], env);
  if (remoteUrl !== undefined) git(dir, ['remote', 'add', 'origin', remoteUrl], env);
}

const projectKeyFor = (box: Sandbox, dir = box.repo): string => {
  const res = run(box, ['project-key', '--dir', dir], dir);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
};
const projectFile = (box: Sandbox, dir = box.repo, vaultDir = box.vault) =>
  join(vaultDir, 'projects', projectKeyFor(box, dir), 'insights.jsonl');

test('add writes L1 v2 JSONL, supports human output, KITTO_HOST, and vault precedence', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env, 'https://github.com/phyzess/kitto.git');
  const context = 'context "quoted"\n中文\\path',
    insight = 'insight "quoted"\n第二行\\value';
  const entry = runJson<Entry>(box, [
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
  assert.ok(entry.id.length > 0 && entry.host === 'pi' && entry.scope === 'project');
  assert.equal(entry.context, context);
  assert.equal(entry.insight, insight);
  assert.deepEqual(entry.tags, ['alpha', 'β']);
  assert.deepEqual(entry.file_paths, ['src/a.ts', 'docs/中文.md']);
  assert.equal(new Date(entry.timestamp).toISOString(), entry.timestamp);
  const stored = readFileSync(projectFile(box), 'utf8');
  assert.deepEqual(JSON.parse(stored), entry);
  assert.match(stored, /\\n[\s\S]*\\\\path[\s\S]*中文/u);

  const box2 = sandbox(t);
  const human = run(box2, ['add', '--context', 'human context', '--insight', 'human insight', '--dir', box2.repo], box2.repo, {
    KITTO_HOST: 'dsh',
  });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^Added hindsight entry for "human context" \[project:[^\]]+\]\n$/u);
  assert.equal((JSON.parse(readFileSync(projectFile(box2), 'utf8')) as Entry).host, 'dsh');

  const box3 = sandbox(t);
  initGitRepo(box3.repo, box3.env);
  const baseEnv = { ...box3.env };
  delete baseEnv.KITTO_VAULT_DIR;
  const xdgEnv = { ...baseEnv };
  delete xdgEnv.KITTO_HOME;
  assert.equal(runScript(script, box3.repo, ['add', '--context', 'xdg', '--insight', 'i', '--dir', box3.repo, '--json'], xdgEnv).status, 0);
  assert.equal(existsSync(projectFile(box3, box3.repo, join(box3.xdgData, 'kitto', 'vault'))), true);
  const homeEnv = { ...xdgEnv };
  delete homeEnv.XDG_DATA_HOME;
  assert.equal(
    runScript(script, box3.repo, ['add', '--context', 'home', '--insight', 'i', '--dir', box3.repo, '--json'], homeEnv).status,
    0,
  );
  assert.equal(existsSync(projectFile(box3, box3.repo, join(box3.home, '.local', 'share', 'kitto', 'vault'))), true);
  assert.equal(runScript(script, box3.repo, ['add', '--context', 'kh', '--insight', 'i', '--dir', box3.repo, '--json'], baseEnv).status, 0);
  assert.equal(existsSync(projectFile(box3, box3.repo, join(box3.kittoHome, 'vault'))), true);
  const stateVault = join(box3.root, 'state-vault');
  writeFileSync(join(box3.kittoHome, 'state.json'), JSON.stringify({ schema: 2, memory: { dir: stateVault } }));
  assert.equal(
    runScript(script, box3.repo, ['add', '--context', 'state', '--insight', 'i', '--dir', box3.repo, '--json'], baseEnv).status,
    0,
  );
  assert.equal(existsSync(projectFile(box3, box3.repo, stateVault)), true);
  runJson(box3, ['add', '--context', 'env', '--insight', 'i', '--dir', box3.repo, '--json']);
  assert.equal(existsSync(projectFile(box3, box3.repo, box3.vault)), true);
  const cliVault = join(box3.root, 'cli-vault');
  runJson(box3, ['add', '--context', 'cli', '--insight', 'i', '--dir', box3.repo, '--vault', cliVault, '--json']);
  assert.equal(existsSync(projectFile(box3, box3.repo, cliVault)), true);
});

test('project-key normalizes remotes, strips GIT_* overrides, and matches worktrees and symlinks', (t) => {
  const box = sandbox(t);
  const urls = [
    'https://github.com/Phyzess/Kitto.git',
    'https://github.com/Phyzess/Kitto/',
    'https://user:secret@GitHub.COM/Phyzess/Kitto.git/',
    'http://token@github.com/Phyzess/Kitto',
    'ssh://git@GitHub.com/Phyzess/Kitto.git',
    'git@GitHub.com:Phyzess/Kitto.git',
  ];
  const checkouts = urls.map((u, i) => {
    const d = join(box.root, `co-${i}`);
    initGitRepo(d, box.env, u);
    return d;
  });
  const keys = checkouts.map((d) => {
    const p = runJson<{ key: string; kind: string; normalizedRemote: string }>(box, ['project-key', '--dir', d, '--json']);
    assert.equal(p.kind, 'remote');
    assert.equal(p.normalizedRemote, 'github.com/Phyzess/Kitto');
    assert.match(p.key, /^github\.com-Phyzess-Kitto-[0-9a-f]{8}$/u);
    return p.key;
  });
  assert.equal(new Set(keys).size, 1);

  const upstreamOnly = join(box.root, 'upstream-only');
  initGitRepo(upstreamOnly, box.env);
  git(upstreamOnly, ['remote', 'add', 'upstream', 'git@github.com:Phyzess/Kitto.git'], box.env);
  assert.equal(projectKeyFor(box, upstreamOnly), keys[0]);

  const decoy = join(box.root, 'decoy');
  initGitRepo(decoy, box.env, 'https://github.com/other/decoy.git');
  assert.equal(
    run(box, ['project-key', '--dir', checkouts[0]], checkouts[0], { GIT_DIR: join(decoy, '.git'), GIT_WORK_TREE: decoy }).stdout.trim(),
    keys[0],
  );

  const nested = join(checkouts[5], 'packages', 'sub');
  mkdirSync(nested, { recursive: true });
  runJson(box, ['add', '--context', 'cross-clone', '--insight', 'shared', '--json'], checkouts[0]);
  assert.equal(runJson<Entry[]>(box, ['recall', '--json'], nested).length, 1);

  const mainRepo = join(box.root, 'local-main');
  initGitRepo(mainRepo, box.env);
  writeFileSync(join(mainRepo, 'README.md'), 'init\n');
  git(mainRepo, ['add', 'README.md'], box.env);
  git(mainRepo, ['commit', '-m', 'init'], box.env);
  const wtDir = join(box.root, 'linked-wt');
  git(mainRepo, ['worktree', 'add', '-b', 'feat-wt', wtDir], box.env);
  assert.match(projectKeyFor(box, mainRepo), /^local-local-main-[0-9a-f]{12}$/u);
  assert.equal(projectKeyFor(box, wtDir), projectKeyFor(box, mainRepo));
  const wtEntry = runJson<Entry>(box, ['add', '--context', 'wt', '--insight', 'i', '--json'], mainRepo);
  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--json'], wtDir), [wtEntry]);
  git(mainRepo, ['remote', 'add', 'origin', 'https://github.com/org/wt-repo.git'], box.env);
  assert.equal(projectKeyFor(box, wtDir), projectKeyFor(box, mainRepo));

  const plain = join(box.root, 'plain workspace'),
    plainLink = join(box.root, 'plain-link');
  mkdirSync(plain, { recursive: true });
  symlinkSync(plain, plainLink);
  const dirInfo = runJson<{ key: string; kind: string; commonDir: string | null }>(box, ['project-key', '--dir', plainLink, '--json']);
  assert.deepEqual([dirInfo.kind, dirInfo.commonDir], ['dir', null]);
  assert.match(dirInfo.key, /^dir-plain-workspace-[0-9a-f]{12}$/u);
  assert.equal(projectKeyFor(box, plain), dirInfo.key);

  const nestedApp = join(box.root, 'real-repo', 'packages', 'app'),
    shallowLink = join(box.root, 'app-link');
  initGitRepo(join(box.root, 'real-repo'), box.env);
  mkdirSync(nestedApp, { recursive: true });
  symlinkSync(nestedApp, shallowLink);
  assert.equal(projectKeyFor(box, shallowLink), projectKeyFor(box, join(box.root, 'real-repo')));
  const symEntry = runJson<Entry>(box, ['add', '--context', 'sym', '--insight', 'i', '--json'], shallowLink);
  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--json'], join(box.root, 'real-repo')), [symEntry]);
});

test('malformed JSONL, BOM, v1 hashes, missing/invalid timestamps, and empty stores work cleanly', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);
  const v1 = { timestamp: '2026-01-01T00:00:00.000Z', context: 'first', insight: 'one', tags: [], file_paths: [] };
  const file = projectFile(box);
  mkdirSync(join(box.vault, 'projects', projectKeyFor(box)), { recursive: true });
  writeFileSync(file, `\uFEFF${JSON.stringify(v1)}\n123\nnot valid JSON`);
  const second = runJson<Entry>(box, ['add', '--context', 'second', '--insight', 'two', '--dir', box.repo, '--json']);
  assert.equal(readFileSync(file, 'utf8'), `\uFEFF${JSON.stringify(v1)}\n123\nnot valid JSON\n${JSON.stringify(second)}\n`);

  const rec = run(box, ['recall', '--limit', '1', '--dir', box.repo, '--json']);
  assert.match(rec.stderr, /skipped 2 malformed lines/u);
  assert.deepEqual(JSON.parse(rec.stdout), [second]);
  const all = runJson<Entry[]>(box, ['recall', '--dir', box.repo, '--json']);
  assert.match(all[0].id, /^v1-[0-9a-f]{16}$/u);
  assert.deepEqual(all[1], second);

  const missingDir = join(box.root, 'missing-vault-repo');
  mkdirSync(missingDir);
  assert.equal(run(box, ['recall', '--dir', missingDir, '--json']).stdout, '[]\n');
  assert.equal(run(box, ['recall', '--dir', missingDir]).stdout, '');

  writeFileSync(file, '');
  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--dir', box.repo, '--json']), []);
  const valid = runJson<Entry>(box, ['add', '--context', 'valid', '--insight', 'ts', '--dir', box.repo, '--json']);
  const badTs = { id: 'bad-ts-1', timestamp: 'not-a-valid-date', scope: 'project', context: 'c', insight: 'i', tags: [], file_paths: [] };
  const noTs = { id: 'missing-ts-1', scope: 'project', context: 'c', insight: 'i', tags: [], file_paths: [] };
  writeFileSync(file, `${JSON.stringify(badTs)}\n${JSON.stringify(noTs)}\n${JSON.stringify(valid)}\n`);
  assert.deepEqual(
    runJson<Entry[]>(box, ['recall', '--dir', box.repo, '--json']).map((e) => e.id),
    ['missing-ts-1', 'bad-ts-1', valid.id],
  );
  assert.deepEqual(
    runJson<Entry[]>(box, ['recall', '--limit', '1', '--dir', box.repo, '--json']).map((e) => e.id),
    [valid.id],
  );
  assert.equal(run(box, ['archive', 'bad-ts-1', '--dir', box.repo]).status, 0);
  assert.equal(run(box, ['archive', 'missing-ts-1', '--dir', box.repo]).status, 0);
  assert.deepEqual(
    runJson<Entry[]>(box, ['recall', '--dir', box.repo, '--json']).map((e) => e.id),
    [valid.id],
  );
  const inc = runJson<Entry[]>(box, ['recall', '--include-archived', '--dir', box.repo, '--json']);
  assert.equal(inc.find((e) => e.id === 'bad-ts-1')?.archived, true);
  assert.equal(inc.find((e) => e.id === 'missing-ts-1')?.archived, true);
});

test('scopes, search, archive, supersedes, and promote preserve append-only JSONL semantics', (t) => {
  const box = sandbox(t);
  const repoA = join(box.root, 'repo-a'),
    repoB = join(box.root, 'repo-b');
  initGitRepo(repoA, box.env, 'https://github.com/org/repo-a.git');
  initGitRepo(repoB, box.env, 'https://github.com/org/repo-b.git');

  const pA = runJson<Entry>(box, [
    'add',
    '--context',
    'alpha-TOKEN',
    '--insight',
    'project A note',
    '--tags',
    'tag-a',
    '--files',
    'src/a.ts',
    '--host',
    'codex',
    '--dir',
    repoA,
    '--json',
  ]);
  const pB = runJson<Entry>(box, ['add', '--context', 'beta-token', '--insight', 'project B note', '--dir', repoB, '--json']);
  const g1 = runJson<Entry>(box, [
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
  ]);

  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--scope', 'project', '--dir', repoA, '--json']), [pA]);
  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--scope', 'global', '--dir', repoB, '--json']), [g1]);
  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--dir', repoA, '--json']), [pA, g1]);
  for (const [kw, id] of [
    ['ALPHA-token', pA.id],
    ['GLOBAL-TOKEN', g1.id],
    ['TAG-A', pA.id],
    ['GLOBAL/DOC', g1.id],
  ] as const) {
    assert.deepEqual(
      runJson<Entry[]>(box, ['search', kw, '--dir', repoA, '--json']).map((e) => e.id),
      [id],
    );
  }
  assert.deepEqual(runJson<Entry[]>(box, ['search', 'token', '--limit', '1', '--dir', repoA, '--json']), [g1]);

  const promoted = runJson<{ promoted: Entry; archived: { id: string; archived: boolean; promoted_to: string } }>(box, [
    'promote',
    pA.id,
    '--dir',
    repoA,
    '--json',
  ]);
  assert.equal(promoted.promoted.scope, 'global');
  assert.equal(promoted.promoted.host, 'codex');
  assert.equal(promoted.archived.promoted_to, `global:${promoted.promoted.id}`);
  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--scope', 'project', '--dir', repoA, '--json']), []);
  assert.equal(
    runJson<Entry[]>(box, ['recall', '--dir', repoB, '--json']).some((e) => e.id === promoted.promoted.id),
    true,
  );
  assert.equal(run(box, ['promote', pA.id, '--dir', repoA]).status, 1);

  const beforeLines = readFileSync(projectFile(box, repoB), 'utf8').trimEnd().split('\n');
  const tomb = runJson<{ id: string; archived: boolean; promoted_to: string }>(box, [
    'archive',
    pB.id,
    '--promoted-to',
    'docs/adr/012.md',
    '--dir',
    repoB,
    '--json',
  ]);
  assert.equal(tomb.archived, true);
  const afterLines = readFileSync(projectFile(box, repoB), 'utf8').trimEnd().split('\n');
  assert.equal(afterLines.length, beforeLines.length + 1);
  assert.equal(afterLines[0], beforeLines[0]);
  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--scope', 'project', '--dir', repoB, '--json']), []);
  assert.equal(
    runJson<Entry[]>(box, ['recall', '--scope', 'project', '--include-archived', '--dir', repoB, '--json'])[0].promoted_to,
    'docs/adr/012.md',
  );
  assert.equal(run(box, ['archive', 'nonexistent', '--dir', repoB]).status, 1);
  assert.equal(run(box, ['archive', pB.id, '--dir', repoB]).status, 1);
  assert.equal(run(box, ['archive', g1.id, '--scope', 'global', '--dir', repoA, '--json']).status, 0);

  const first = runJson<Entry>(box, ['add', '--context', 'auth', '--insight', 'old', '--dir', repoA, '--json']);
  const second = runJson<Entry>(box, ['add', '--context', 'auth', '--insight', 'new', '--supersedes', first.id, '--dir', repoA, '--json']);
  assert.deepEqual(
    runJson<Entry[]>(box, ['recall', '--scope', 'project', '--dir', repoA, '--json']).map((e) => e.id),
    [second.id],
  );
  assert.equal(run(box, ['archive', second.id, '--dir', repoA]).status, 0);
  assert.deepEqual(
    runJson<Entry[]>(box, ['recall', '--scope', 'project', '--dir', repoA, '--json']).map((e) => e.id),
    [first.id],
  );
});

test('handoff index, search --include-docs, usage errors, and isolated deployment', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env, 'https://github.com/phyzess/kitto.git');
  const l1 = runJson<Entry>(box, ['add', '--context', 'quartz cache', '--insight', 'L1 insight about Quartz', '--dir', box.repo, '--json']);
  const key = projectKeyFor(box);
  const handoffsDir = join(box.vault, 'projects', key, 'handoffs');
  mkdirSync(join(handoffsDir, 'nested'), { recursive: true });
  writeFileSync(join(handoffsDir, 'nested', 'ignored.md'), '# Nested\n');
  writeFileSync(join(handoffsDir, 'notes.txt'), '# Not md\n');
  writeFileSync(join(handoffsDir, 'b-no-heading.md'), 'plain body\nSECRET_HANDOFF_BODY_TOKEN\n');
  writeFileSync(join(handoffsDir, 'a-kit-124.md'), '```sh\n# fenced\n```\n# kitto 交接：wire L2 handoffs\n\nSECRET_HANDOFF_BODY_TOKEN\n');

  const recJson = run(box, ['recall', '--scope', 'all', '--dir', box.repo, '--json']);
  assert.equal(recJson.stdout.includes('SECRET_HANDOFF_BODY_TOKEN'), false);
  assert.equal(recJson.stderr.trim(), 'hindsight: active handoffs (2): a-kit-124.md — kitto 交接：wire L2 handoffs; b-no-heading.md');
  assert.equal(run(box, ['recall', '--scope', 'global', '--dir', box.repo, '--json']).stderr, '');

  const files: Array<[string, string]> = [
    [join(box.vault, 'global', 'adrs', '001-quartz.md'), '# Global Quartz ADR\n\nCross-project ADR.\n'],
    [join(box.vault, 'global', 'notes', 'sync.md'), '# Sync Notes\n\nUses QUARTZ checksums.\n'],
    [join(box.vault, 'projects', key, 'adrs', '012-vault.md'), '# Vault ADR\n\nProject quartz protocol.\n'],
    [join(box.vault, 'projects', key, 'notes', 'quartz-filename-only.md'), '# Filename Match Title\n\nBody without the search word.\n'],
    [join(handoffsDir, 'KIT-124.md'), '# Handoff: Quartz Migration\n\nContinue migrating.\n'],
  ];
  for (const [f, content] of files) {
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, content);
  }

  assert.deepEqual(runJson<Entry[]>(box, ['search', 'quartz', '--dir', box.repo, '--json']), [l1]);
  const allDocs = runJson<Array<Entry | DocMatch>>(box, [
    'search',
    'quartz',
    '--include-docs',
    '--limit',
    '10',
    '--dir',
    box.repo,
    '--json',
  ]);
  assert.equal(allDocs.length, 6);
  assert.deepEqual(
    (allDocs.slice(1) as DocMatch[]).map((d) => [d.scope, d.tier]),
    [
      ['global', 'adrs'],
      ['global', 'notes'],
      ['project', 'adrs'],
      ['project', 'notes'],
      ['project', 'handoffs'],
    ],
  );
  assert.equal(
    runJson<DocMatch[]>(box, ['search', 'quartz', '--include-docs', '--scope', 'global', '--dir', box.repo, '--json']).length,
    2,
  );
  assert.equal(
    runJson<Array<Entry | DocMatch>>(box, ['search', 'quartz', '--include-docs', '--scope', 'project', '--dir', box.repo, '--json']).length,
    4,
  );
  assert.equal(run(box, ['search', 'quartz', '--include-docs', '--limit', '3', '--dir', box.repo]).stdout.trim().split('\n').length, 3);

  assert.match(run(box, ['--help']).stdout, /Usage: hindsight\.ts/u);
  for (const args of [
    ['add', '--insight', 'x', '--dir', box.repo],
    ['add', '--context', '--insight', 'x'],
    ['add', '--context', 'x', '--dir', box.repo],
    ['add', '--context', 'x', '--insight', 'y', '--limit', '1', '--dir', box.repo],
    ['add', '--context', 'x', '--insight', 'y', '--scope', 'all', '--dir', box.repo],
    ['add', '--context', 'x', '--insight', 'y', '--host', 'invalid', '--dir', box.repo],
    ['recall', '--limit', 'nan', '--dir', box.repo],
    ['recall', '--context', 'x', '--dir', box.repo],
    ['recall', '--scope', 'invalid', '--dir', box.repo],
    ['search', '   ', '--dir', box.repo],
    ['promote', '--dir', box.repo],
    ['archive', '--dir', box.repo],
    ['archive', 'id', '--scope', 'all', '--dir', box.repo],
    ['unknown', '--dir', box.repo],
    ['recall', '--dir', join(box.root, 'missing-dir')],
    ['add', '--context', 'c', '--insight', 'i', '--include-docs', '--dir', box.repo],
    ['recall', '--include-docs', '--dir', box.repo],
    ['promote', 'id', '--include-docs', '--dir', box.repo],
    ['archive', 'id', '--include-docs', '--dir', box.repo],
    ['project-key', '--include-docs', '--dir', box.repo],
  ]) {
    const r = run(box, args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^hindsight:/u);
  }

  const deployedSkill = join(box.root, 'deploy', 'hindsight');
  cpSync(skillRoot, deployedSkill, { recursive: true });
  const rel = relative(realpathSync(repoRoot), realpathSync(deployedSkill));
  assert.equal(isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`), true);
  const depScript = join(deployedSkill, 'scripts', 'hindsight.ts');
  const realRepo = join(box.root, 'iso-repo'),
    nested = join(realRepo, 'packages', 'app');
  initGitRepo(realRepo, box.env);
  mkdirSync(nested, { recursive: true });
  const linkDir = join(box.root, 'symlinks'),
    tmpTarget = join(box.root, 'tmp-target');
  mkdirSync(linkDir, { recursive: true });
  mkdirSync(tmpTarget, { recursive: true });
  symlinkSync(realRepo, join(linkDir, 'repo'));
  symlinkSync(box.vault, join(linkDir, 'vault'));
  symlinkSync(tmpTarget, join(linkDir, 'tmp'));
  const isoEnv = { ...box.env, KITTO_VAULT_DIR: join(linkDir, 'vault'), TMPDIR: join(linkDir, 'tmp') };
  const depEntry = JSON.parse(
    runScript(depScript, nested, ['add', '--context', 'iso', '--insight', 'self-contained', '--json'], isoEnv).stdout,
  ) as Entry;
  assert.deepEqual(JSON.parse(runScript(depScript, join(linkDir, 'repo', 'packages', 'app'), ['recall', '--json'], isoEnv).stdout), [
    depEntry,
  ]);
  assert.equal(runScript(depScript, join(linkDir, 'repo'), ['promote', depEntry.id, '--json'], isoEnv).status, 0);
});

test('redact scrubs secrets in place (including symlinks) and recall warns on stale/behind vault remotes', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);
  const safe = runJson<Entry>(box, ['add', '--context', 'safe', '--insight', 'keep', '--dir', box.repo, '--json']);
  const secret = 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456';
  const leaky = runJson<Entry>(box, ['add', '--context', `leak ${secret}`, '--insight', `token ${secret}`, '--dir', box.repo, '--json']);
  assert.equal(run(box, ['archive', leaky.id, '--dir', box.repo]).status, 0);

  const redRes = run(box, ['redact', leaky.id, '--reason', 'accidental token', '--dir', box.repo, '--json']);
  assert.equal(redRes.status, 0, redRes.stderr);
  assert.equal(redRes.stdout.includes(secret) || redRes.stderr.includes(secret), false);
  assert.equal(JSON.parse(redRes.stdout).redactedLines, 2);
  assert.equal(readFileSync(projectFile(box), 'utf8').includes(secret), false);
  assert.deepEqual(
    runJson<Entry[]>(box, ['recall', '--dir', box.repo, '--json']).map((e) => e.id),
    [safe.id],
  );
  const scrubbed = runJson<Entry[]>(box, ['recall', '--include-archived', '--dir', box.repo, '--json']).find((e) => e.id === leaky.id);
  assert.deepEqual(
    [scrubbed?.archived, scrubbed?.redacted, scrubbed?.context, scrubbed?.redacted_reason],
    [true, true, '[REDACTED]', 'accidental token'],
  );
  assert.equal(run(box, ['redact', 'no-such-id', '--dir', box.repo]).status, 1);

  const boxSym = sandbox(t);
  initGitRepo(boxSym.repo, boxSym.env);
  const realFile = join(boxSym.root, 'real-insights.jsonl');
  const symSecret = 'ghp_ZyXwVuTsRqPoNmLkJiHgFeDcBa987654';
  writeFileSync(
    realFile,
    `${JSON.stringify({ id: 'sym-1', timestamp: '2026-01-01T00:00:00Z', scope: 'project', context: 'c', insight: `s ${symSecret}`, tags: [], file_paths: [] })}\n`,
    { mode: 0o600 },
  );
  chmodSync(realFile, 0o600);
  const linkFile = projectFile(boxSym);
  mkdirSync(join(boxSym.vault, 'projects', projectKeyFor(boxSym)), { recursive: true });
  symlinkSync(realFile, linkFile);
  assert.equal(run(boxSym, ['redact', 'sym-1', '--dir', boxSym.repo, '--json']).status, 0);
  assert.equal(lstatSync(linkFile).isSymbolicLink(), true);
  assert.equal(readFileSync(realFile, 'utf8').includes(symSecret), false);
  assert.equal(statSync(realFile).mode & 0o777, 0o600);

  const bare = join(box.root, 'vault-remote.git'),
    machineA = join(box.root, 'vault-a');
  git(box.root, ['init', '--bare', '-b', 'main', bare], box.env);
  git(box.root, ['clone', bare, machineA], box.env);
  git(machineA, ['config', 'user.email', 'a@example.invalid'], box.env);
  git(machineA, ['config', 'user.name', 'A'], box.env);
  writeFileSync(join(machineA, 'README.md'), '# Vault\n');
  git(machineA, ['add', 'README.md'], box.env);
  git(machineA, ['commit', '-m', 'seed'], box.env);
  git(machineA, ['push', '-u', 'origin', 'main'], box.env);
  rmSync(box.vault, { recursive: true, force: true });
  git(box.root, ['clone', bare, box.vault], box.env);

  assert.match(run(box, ['recall', '--dir', box.repo, '--json']).stderr, /vault remote has not been fetched yet/u);
  assert.doesNotMatch(run(box, ['recall', '--check-remote', '--dir', box.repo, '--json']).stderr, /vault is behind|has not been fetched/u);
  const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000);
  utimesSync(join(box.vault, '.git', 'FETCH_HEAD'), twoDaysAgo, twoDaysAgo);
  assert.match(run(box, ['recall', '--dir', box.repo, '--json']).stderr, /vault remote was last fetched \d+h ago/u);
  writeFileSync(join(machineA, 'note.md'), '# Update\n');
  git(machineA, ['add', 'note.md'], box.env);
  git(machineA, ['commit', '-m', 'update'], box.env);
  git(machineA, ['push', 'origin', 'main'], box.env);
  assert.match(
    run(box, ['recall', '--check-remote', '--dir', box.repo, '--json']).stderr,
    /vault is behind origin\/main by 1 commit\(s\)/u,
  );
  assert.equal(run(box, ['search', 'foo', '--check-remote', '--dir', box.repo]).status, 2);
});
