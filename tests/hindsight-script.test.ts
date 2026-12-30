import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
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
import { withDirLock } from '../skills/hindsight/lib/lock.ts';
import { resolveProjectIdentity } from '../skills/hindsight/lib/project-key.ts';
import { detectEntrySecret, detectSecret } from '../skills/hindsight/lib/secrets.ts';

type Entry = {
  id: string;
  timestamp: string;
  host?: string;
  scope?: string;
  priority?: 'pinned' | 'normal';
  provenance?: { host?: string; session_id?: string; log_ref?: string };
  context: string;
  insight: string;
  tags: string[];
  file_paths: string[];
  supersedes?: string;
  archived?: boolean;
  promoted_to?: string;
  no_restore_superseded?: boolean;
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
  delete env.KITTO_MEMORY_DIR;
  delete env.KITTO_EPISODIC_DIR;
  delete env.AGY_HOME;
  delete env.PI_SESSION_DIR;
  delete env.PI_CODING_AGENT_DIR;
  delete env.CODEX_HOME;
  delete env.DSH_HOME;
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
  const leaky: Entry = {
    id: '11111111-2222-4333-8444-555555555555',
    timestamp: new Date().toISOString(),
    host: 'unknown',
    scope: 'project',
    context: `leak ${secret}`,
    insight: `token ${secret}`,
    tags: [],
    file_paths: [],
  };
  appendFileSync(projectFile(box), `${JSON.stringify(leaky)}\n`, 'utf8');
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

test('pre-write secret gate blocks all high-confidence secrets without false positives on query params', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);

  const secretSamples: Array<[string, string]> = [
    ['openai-style key', 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz'],
    ['GitHub token', 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456'],
    ['GitHub fine-grained token', 'github_pat_11AAAAAA00000000000000_BBBBBBBBBBBBBB'],
    ['Slack token', 'xoxb-1234567890-abcdef123456'],
    ['AWS access key', 'AKIAIOSFODNN7EXAMPLE'],
    ['JWT', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
    ['private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQE='],
    ['URL with embedded credentials', 'https://alice:s3cr3t@git.example.com/org/repo.git'],
  ];

  for (const [expectedLabel, sample] of secretSamples) {
    assert.equal(detectSecret(sample), expectedLabel);
    const res = run(box, ['add', '--context', 'auth config', '--insight', `do not paste ${sample}`, '--dir', box.repo]);
    assert.equal(res.status, 2, `expected secret rejection for ${expectedLabel}`);
    assert.match(res.stderr, /\$\{VAR\}/u);
    assert.equal(existsSync(projectFile(box)), false, `secret ${expectedLabel} must not be written to disk`);
  }

  // Also reject secrets in tags and file_paths
  const tagReject = run(box, ['add', '--context', 'c', '--insight', 'i', '--tags', 'ok,xoxp-123456789012', '--dir', box.repo]);
  assert.equal(tagReject.status, 2);
  const fileReject = run(box, [
    'add',
    '--context',
    'c',
    '--insight',
    'i',
    '--files',
    'https://user:pass@example.com/file.ts',
    '--dir',
    box.repo,
  ]);
  assert.equal(fileReject.status, 2);
  assert.equal(existsSync(projectFile(box)), false);

  // Zero false positives on prose query parameters, ${VAR} placeholders, words ending in sk-, or ssh://git@ URLs
  const proseSafe = [
    'Document query params like https://api.example.com/v1?key=docs&token=example&auth=none',
    'Use ${OPENAI_API_KEY} and ${GITHUB_TOKEN} placeholders instead of literal secrets',
    'Set ?token=placeholder or #sig=demo in unit tests',
    'Work on branch feat/task-model-routing-v2 with flask-sqlalchemy-integration and ssh://git@github.com/org/repo.git',
  ];
  for (const text of proseSafe) {
    assert.equal(detectSecret(text), null);
    assert.equal(detectEntrySecret({ context: text, insight: text, tags: ['?key=ok'], file_paths: ['docs/api.md'] }), null);
  }
  const okEntry = runJson<Entry>(box, [
    'add',
    '--context',
    proseSafe[0],
    '--insight',
    proseSafe[3],
    '--tags',
    'docs,auth',
    '--dir',
    box.repo,
    '--json',
  ]);
  assert.equal(okEntry.context, proseSafe[0]);
  assert.equal(okEntry.insight, proseSafe[3]);
});

test('v2.1 schema (priority, provenance), host auto-detection, KITTO_MEMORY_DIR alias, and redact remote reminder', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env, 'https://github.com/org/v21-test.git');

  // Priority + provenance on add and preservation across promote
  const pinned = runJson<Entry>(
    box,
    [
      'add',
      '--context',
      'evergreen invariant',
      '--insight',
      'always restore process.env in vitest',
      '--priority',
      'pinned',
      '--session-id',
      'sess-abc-123',
      '--log-ref',
      'turns-2026-12.tsv#seq42',
      '--dir',
      box.repo,
      '--json',
    ],
    box.repo,
    { AGY_HOME: '/tmp/agy-home' },
  );
  assert.equal(pinned.host, 'agy');
  assert.equal(pinned.priority, 'pinned');
  assert.deepEqual(pinned.provenance, {
    host: 'agy',
    session_id: 'sess-abc-123',
    log_ref: 'turns-2026-12.tsv#seq42',
  });

  const promoted = runJson<{ promoted: Entry; archived: { no_restore_superseded?: boolean } }>(box, [
    'promote',
    pinned.id,
    '--dir',
    box.repo,
    '--json',
  ]);
  assert.equal(promoted.promoted.priority, 'pinned');
  assert.deepEqual(promoted.promoted.provenance, pinned.provenance);
  assert.equal(promoted.archived.no_restore_superseded, true);

  // Host auto-detection precedence across all host signals
  const hostCases: Array<[NodeJS.ProcessEnv, string]> = [
    [{ AGY_HOME: '/tmp/agy' }, 'agy'],
    [{ PI_SESSION_DIR: '/tmp/pi-sess' }, 'pi'],
    [{ PI_CODING_AGENT_DIR: '/tmp/pi-agent' }, 'pi'],
    [{ CODEX_HOME: '/tmp/codex' }, 'codex'],
    [{ DSH_HOME: '/tmp/dsh' }, 'dsh'],
    [{}, 'unknown'],
    [{ AGY_HOME: '/tmp/agy', KITTO_HOST: 'codex' }, 'codex'],
  ];
  for (const [envPatch, expectedHost] of hostCases) {
    const added = runJson<Entry>(
      box,
      ['add', '--context', `host-${expectedHost}`, '--insight', 'detected', '--dir', box.repo, '--json'],
      box.repo,
      envPatch,
    );
    assert.equal(added.host, expectedHost);
  }
  const flagOverride = runJson<Entry>(
    box,
    ['add', '--context', 'flag-wins', '--insight', 'explicit', '--host', 'pi', '--dir', box.repo, '--json'],
    box.repo,
    { KITTO_HOST: 'dsh', AGY_HOME: '/tmp/agy' },
  );
  assert.equal(flagOverride.host, 'pi');

  // Deprecated KITTO_MEMORY_DIR alias precedence + stderr warning
  const legacyVault = join(box.root, 'legacy-mem-vault');
  const legacyEnv: NodeJS.ProcessEnv = { ...box.env, KITTO_MEMORY_DIR: legacyVault };
  delete legacyEnv.KITTO_VAULT_DIR;
  const legacyRes = runScript(
    script,
    box.repo,
    ['add', '--context', 'legacy', '--insight', 'alias', '--dir', box.repo, '--json'],
    legacyEnv,
  );
  assert.equal(legacyRes.status, 0, legacyRes.stderr);
  assert.match(legacyRes.stderr, /KITTO_MEMORY_DIR is deprecated.*KITTO_VAULT_DIR/u);
  assert.equal(existsSync(projectFile(box, box.repo, legacyVault)), true);

  // KITTO_VAULT_DIR takes precedence over KITTO_MEMORY_DIR without deprecation warning
  const modernRes = run(box, ['add', '--context', 'modern', '--insight', 'vault', '--dir', box.repo, '--json'], box.repo, {
    KITTO_MEMORY_DIR: legacyVault,
  });
  assert.equal(modernRes.status, 0, modernRes.stderr);
  assert.doesNotMatch(modernRes.stderr, /KITTO_MEMORY_DIR is deprecated/u);

  // Redact emits working-tree / git-history reminder when vault has a git remote configured
  const remoteVault = join(box.root, 'remote-vault');
  initGitRepo(remoteVault, box.env, 'https://github.com/org/private-vault.git');
  const remoteEnv = { ...box.env, KITTO_VAULT_DIR: remoteVault };
  const target = JSON.parse(
    runScript(script, box.repo, ['add', '--context', 'oops', '--insight', 'remove me', '--dir', box.repo, '--json'], remoteEnv).stdout,
  ) as Entry;
  const redactRemote = runScript(script, box.repo, ['redact', target.id, '--reason', 'cleanup', '--dir', box.repo, '--json'], remoteEnv);
  assert.equal(redactRemote.status, 0, redactRemote.stderr);
  assert.match(redactRemote.stderr, /working tree/u);
  assert.match(redactRemote.stderr, /rotate|history/u);
});

test('withDirLock manages owner.json, recovers stale locks without listener leaks, and stores vault lock under kittoHome', (t) => {
  const box = sandbox(t);
  const lockDir = join(box.root, '.locks', 'unit.lock');
  const sigintBefore = process.listenerCount('SIGINT');
  const sigtermBefore = process.listenerCount('SIGTERM');

  const value = withDirLock(lockDir, () => {
    assert.equal(existsSync(lockDir), true);
    const owner = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')) as { pid: number; createdAt: string };
    assert.equal(owner.pid, process.pid);
    assert.equal(Number.isFinite(Date.parse(owner.createdAt)), true);
    return 42;
  });
  assert.equal(value, 42);
  assert.equal(existsSync(lockDir), false);
  assert.equal(process.listenerCount('SIGINT'), sigintBefore);
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);

  // Cleans up lock and signal handlers when callback throws
  assert.throws(
    () =>
      withDirLock(lockDir, () => {
        throw new Error('boom');
      }),
    /boom/u,
  );
  assert.equal(existsSync(lockDir), false);
  assert.equal(process.listenerCount('SIGINT'), sigintBefore);
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);

  // Recovers stale lock with dead PID
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  const deadPid = exited.pid ?? 999_999;
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: deadPid, createdAt: new Date().toISOString() }));
  assert.equal(
    withDirLock(lockDir, () => 'recovered-dead-pid', { timeoutMs: 500 }),
    'recovered-dead-pid',
  );
  assert.equal(existsSync(lockDir), false);
  assert.equal(process.listenerCount('SIGINT'), sigintBefore);
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);

  // Recovers stale lock older than staleMs even with live PID
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: new Date(Date.now() - 60_000).toISOString() }));
  assert.equal(
    withDirLock(lockDir, () => 'recovered-expired', { timeoutMs: 500, staleMs: 1_000 }),
    'recovered-expired',
  );

  // Times out when held by a live PID with fresh timestamp (and does not leak signal listeners)
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
  assert.throws(
    () => withDirLock(lockDir, () => 'never', { timeoutMs: 60, staleMs: 30_000, initialBackoffMs: 10 }),
    /timed out waiting for lock/u,
  );
  assert.equal(process.listenerCount('SIGINT'), sigintBefore);
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);
  rmSync(lockDir, { recursive: true, force: true });

  // Respects active reclaim guard held by another live waiter instead of clobbering the lock
  const guardDir = `${lockDir}.reclaim`;
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: deadPid, createdAt: new Date().toISOString() }));
  mkdirSync(guardDir, { recursive: true });
  writeFileSync(join(guardDir, 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
  assert.throws(
    () => withDirLock(lockDir, () => 'never-while-guarded', { timeoutMs: 60, staleMs: 30_000, initialBackoffMs: 10 }),
    /timed out waiting for lock/u,
  );
  assert.equal(existsSync(lockDir), true);
  rmSync(guardDir, { recursive: true, force: true });
  rmSync(lockDir, { recursive: true, force: true });

  // CLI write command stores vault lock under $KITTO_HOME/locks/hindsight-<vaultHash>.lock (never inside <vault>/.locks)
  initGitRepo(box.repo, box.env);
  const vaultHash = createHash('sha256').update(realpathSync(box.vault)).digest('hex').slice(0, 16);
  const externalLock = join(box.kittoHome, 'locks', `hindsight-${vaultHash}.lock`);
  mkdirSync(externalLock, { recursive: true });
  writeFileSync(join(externalLock, 'owner.json'), JSON.stringify({ pid: deadPid, createdAt: new Date().toISOString() }));
  runJson<Entry>(box, ['add', '--context', 'locked', '--insight', 'recovered', '--dir', box.repo, '--json']);
  assert.equal(existsSync(externalLock), false);
  assert.equal(existsSync(join(box.vault, '.locks')), false);

  // Symlinked vault path maps to the exact same canonical lock path
  const vaultLink = join(box.root, 'vault-link');
  symlinkSync(box.vault, vaultLink);
  mkdirSync(externalLock, { recursive: true });
  writeFileSync(join(externalLock, 'owner.json'), JSON.stringify({ pid: deadPid, createdAt: new Date().toISOString() }));
  runJson<Entry>(box, ['add', '--context', 'symlink-locked', '--insight', 'recovered', '--dir', box.repo, '--vault', vaultLink, '--json']);
  assert.equal(existsSync(externalLock), false);
  assert.equal(existsSync(join(box.vault, '.locks')), false);
});

test('refined supersedes archive contract: plain archive restores, --promoted-to and --no-restore-superseded keep suppressed', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env);

  // Case 1: plain archive restores predecessor
  const a1 = runJson<Entry>(box, ['add', '--context', 'plain', '--insight', 'v1', '--dir', box.repo, '--json']);
  const a2 = runJson<Entry>(box, ['add', '--context', 'plain', '--insight', 'v2', '--supersedes', a1.id, '--dir', box.repo, '--json']);
  assert.deepEqual(
    runJson<Entry[]>(box, ['recall', '--scope', 'project', '--dir', box.repo, '--json']).map((e) => e.id),
    [a2.id],
  );
  assert.equal(run(box, ['archive', a2.id, '--dir', box.repo]).status, 0);
  assert.deepEqual(
    runJson<Entry[]>(box, ['recall', '--scope', 'project', '--dir', box.repo, '--json']).map((e) => e.id),
    [a1.id],
  );
  assert.equal(run(box, ['archive', a1.id, '--dir', box.repo]).status, 0);

  // Case 2: archive --promoted-to writes no_restore_superseded: true and keeps predecessor suppressed
  const b1 = runJson<Entry>(box, ['add', '--context', 'promo', '--insight', 'v1', '--dir', box.repo, '--json']);
  const b2 = runJson<Entry>(box, ['add', '--context', 'promo', '--insight', 'v2', '--supersedes', b1.id, '--dir', box.repo, '--json']);
  const promoTomb = runJson<{ archived: boolean; promoted_to: string; no_restore_superseded: boolean }>(box, [
    'archive',
    b2.id,
    '--promoted-to',
    'docs/adr/099.md',
    '--dir',
    box.repo,
    '--json',
  ]);
  assert.equal(promoTomb.no_restore_superseded, true);
  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--scope', 'project', '--dir', box.repo, '--json']), []);

  // Case 3: archive --no-restore-superseded keeps predecessor suppressed
  const c1 = runJson<Entry>(box, ['add', '--context', 'explicit', '--insight', 'v1', '--dir', box.repo, '--json']);
  const c2 = runJson<Entry>(box, ['add', '--context', 'explicit', '--insight', 'v2', '--supersedes', c1.id, '--dir', box.repo, '--json']);
  const noRestoreTomb = runJson<{ archived: boolean; no_restore_superseded: boolean }>(box, [
    'archive',
    c2.id,
    '--no-restore-superseded',
    '--dir',
    box.repo,
    '--json',
  ]);
  assert.equal(noRestoreTomb.no_restore_superseded, true);
  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--scope', 'project', '--dir', box.repo, '--json']), []);

  // Case 4: redacting an entry archived with --no-restore-superseded preserves the flag so predecessor never resurrects
  assert.equal(run(box, ['redact', c2.id, '--reason', 'scrub', '--dir', box.repo]).status, 0);
  assert.deepEqual(runJson<Entry[]>(box, ['recall', '--scope', 'project', '--dir', box.repo, '--json']), []);
  const redactedC2 = runJson<Entry>(box, ['get', c2.id, '--include-archived', '--dir', box.repo, '--json']);
  assert.equal(redactedC2.redacted, true);
  assert.equal(redactedC2.no_restore_superseded, true);
  assert.equal(redactedC2.supersedes, c1.id);
});

test('stratified quota recall, compact format truncation/cap, get <id>, omitted-count notice, and episodic anchor', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env, 'https://github.com/org/fast-path.git');
  const key = projectKeyFor(box);
  const pFile = projectFile(box);
  const gFile = join(box.vault, 'global', 'insights.jsonl');
  mkdirSync(join(box.vault, 'projects', key), { recursive: true });
  mkdirSync(join(box.vault, 'global'), { recursive: true });

  // Seed 74 active entries: 4 global pinned, 4 project pinned, 37 project normal, 29 global normal
  const pLines: string[] = [];
  const gLines: string[] = [];
  const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
  let seq = 0;
  const makeRec = (scope: 'project' | 'global', priority: 'pinned' | 'normal', idx: number, idPrefix: string): Entry => {
    seq += 1;
    return {
      id: `${idPrefix}${String(idx).padStart(4, '0')}-0000-4000-8000-000000000000`,
      timestamp: new Date(baseMs + seq * 60_000).toISOString(),
      host: 'agy',
      scope,
      ...(priority === 'pinned' ? { priority: 'pinned' as const } : {}),
      context: `${scope} ${priority} ctx #${idx}`,
      insight: `${scope} ${priority} insight #${idx}`,
      tags: [scope, priority],
      file_paths: [],
    };
  };

  for (let i = 1; i <= 4; i += 1) gLines.push(JSON.stringify(makeRec('global', 'pinned', i, '1000')));
  for (let i = 1; i <= 4; i += 1) pLines.push(JSON.stringify(makeRec('project', 'pinned', i, '2000')));
  for (let i = 1; i <= 37; i += 1) pLines.push(JSON.stringify(makeRec('project', 'normal', i, '3000')));
  for (let i = 1; i <= 29; i += 1) gLines.push(JSON.stringify(makeRec('global', 'normal', i, '4000')));
  writeFileSync(pFile, `${pLines.join('\n')}\n`);
  writeFileSync(gFile, `${gLines.join('\n')}\n`);

  const stratifiedRes = run(box, ['recall', '--dir', box.repo, '--json']);
  assert.equal(stratifiedRes.status, 0, stratifiedRes.stderr);
  const picked = JSON.parse(stratifiedRes.stdout) as Entry[];
  assert.equal(picked.length, 16);
  assert.equal(picked.filter((e) => e.scope === 'global' && e.priority === 'pinned').length, 4);
  assert.equal(picked.filter((e) => e.scope === 'project' && e.priority === 'pinned').length, 4);
  assert.equal(picked.filter((e) => e.scope === 'project' && e.priority !== 'pinned').length, 6);
  assert.equal(picked.filter((e) => e.scope === 'global' && e.priority !== 'pinned').length, 2);
  assert.match(stratifiedRes.stderr, /hindsight: omitted 31 project \/ 27 global active entries \(run search or hindsight\.ts get <id>\)/u);

  // Explicit --limit N without --stratified prioritizes pinned entries within N
  const limitedRes = run(box, ['recall', '--limit', '10', '--dir', box.repo, '--json']);
  assert.equal(limitedRes.status, 0, limitedRes.stderr);
  const limited = JSON.parse(limitedRes.stdout) as Entry[];
  assert.equal(limited.length, 10);
  assert.equal(limited.filter((e) => e.priority === 'pinned').length, 8);
  assert.match(limitedRes.stderr, /hindsight: omitted \d+ project \/ \d+ global active entries/u);

  // Unused pinned quota rolls over to recency prioritizing project
  const rollBox = sandbox(t);
  initGitRepo(rollBox.repo, rollBox.env, 'https://github.com/org/rollover.git');
  const rollKey = projectKeyFor(rollBox);
  mkdirSync(join(rollBox.vault, 'projects', rollKey), { recursive: true });
  mkdirSync(join(rollBox.vault, 'global'), { recursive: true });
  const rpLines: string[] = [JSON.stringify(makeRec('project', 'pinned', 1, '5000'))];
  const rgLines: string[] = [JSON.stringify(makeRec('global', 'pinned', 1, '6000'))];
  for (let i = 1; i <= 20; i += 1) rpLines.push(JSON.stringify(makeRec('project', 'normal', i, '7000')));
  for (let i = 1; i <= 20; i += 1) rgLines.push(JSON.stringify(makeRec('global', 'normal', i, '8000')));
  writeFileSync(projectFile(rollBox), `${rpLines.join('\n')}\n`);
  writeFileSync(join(rollBox.vault, 'global', 'insights.jsonl'), `${rgLines.join('\n')}\n`);
  const rollRes = run(rollBox, ['recall', '--stratified', '--dir', rollBox.repo, '--json']);
  assert.equal(rollRes.status, 0, rollRes.stderr);
  const rollPicked = JSON.parse(rollRes.stdout) as Entry[];
  assert.equal(rollPicked.length, 16);
  assert.equal(rollPicked.filter((e) => e.scope === 'global' && e.priority === 'pinned').length, 1);
  assert.equal(rollPicked.filter((e) => e.scope === 'project' && e.priority === 'pinned').length, 1);
  assert.equal(rollPicked.filter((e) => e.scope === 'project' && e.priority !== 'pinned').length, 12);
  assert.equal(rollPicked.filter((e) => e.scope === 'global' && e.priority !== 'pinned').length, 2);
  assert.match(rollRes.stderr, /hindsight: omitted 8 project \/ 18 global active entries/u);

  // --format compact single-line format, 400-char entry truncation, 10,000-char total cap, and get <id>
  const compactBox = sandbox(t);
  initGitRepo(compactBox.repo, compactBox.env);
  const compactKey = projectKeyFor(compactBox);
  mkdirSync(join(compactBox.vault, 'projects', compactKey), { recursive: true });
  const longInsight = 'L'.repeat(600);
  const longEntry = runJson<Entry>(compactBox, [
    'add',
    '--context',
    'multiline\ncontext',
    '--insight',
    longInsight,
    '--tags',
    'alpha,beta',
    '--priority',
    'pinned',
    '--dir',
    compactBox.repo,
    '--json',
  ]);
  const compactSingle = run(compactBox, ['recall', '--format', 'compact', '--dir', compactBox.repo]);
  assert.equal(compactSingle.status, 0, compactSingle.stderr);
  const singleLines = compactSingle.stdout.trimEnd().split('\n');
  assert.equal(singleLines.length, 1);
  assert.ok(singleLines[0].length <= 400, `expected <= 400 chars, got ${singleLines[0].length}`);
  const id8 = longEntry.id.slice(0, 8);
  assert.match(singleLines[0], new RegExp(`^\\[project:pinned:${id8} \\d{4}-\\d{2}-\\d{2}\\] multiline context => `, 'u'));
  assert.ok(singleLines[0].endsWith(`...[truncated; hindsight.ts get ${id8}]`));

  // get <id> by full UUID and 8-char prefix
  const gotFull = run(compactBox, ['get', longEntry.id, '--dir', compactBox.repo]);
  assert.equal(gotFull.status, 0, gotFull.stderr);
  assert.deepEqual(JSON.parse(gotFull.stdout), longEntry);
  const gotPrefix = runJson<Entry>(compactBox, ['get', id8, '--dir', compactBox.repo, '--json']);
  assert.deepEqual(gotPrefix, longEntry);
  assert.equal(run(compactBox, ['get', id8.slice(0, 7), '--dir', compactBox.repo]).status, 2);
  assert.equal(run(compactBox, ['get', 'deadbeef9999', '--dir', compactBox.repo]).status, 1);

  // get filters archived entries by default and includes them only with --include-archived
  const archivedTarget = runJson<Entry>(compactBox, [
    'add',
    '--context',
    'archivable',
    '--insight',
    'hide from default get',
    '--dir',
    compactBox.repo,
    '--json',
  ]);
  assert.equal(run(compactBox, ['archive', archivedTarget.id, '--dir', compactBox.repo]).status, 0);
  assert.equal(run(compactBox, ['get', archivedTarget.id, '--dir', compactBox.repo]).status, 1);
  const gotArchived = runJson<Entry>(compactBox, ['get', archivedTarget.id, '--include-archived', '--dir', compactBox.repo, '--json']);
  assert.equal(gotArchived.id, archivedTarget.id);
  assert.equal(gotArchived.archived, true);

  // Ambiguous prefix detection
  const ambigA = { ...longEntry, id: 'aaaa1111-0000-4000-8000-000000000001' };
  const ambigB = { ...longEntry, id: 'aaaa1111-0000-4000-8000-000000000002' };
  appendFileSync(projectFile(compactBox), `${JSON.stringify(ambigA)}\n${JSON.stringify(ambigB)}\n`);
  const ambigRes = run(compactBox, ['get', 'aaaa1111', '--dir', compactBox.repo]);
  assert.equal(ambigRes.status, 1);
  assert.match(ambigRes.stderr, /ambiguous id prefix/u);

  // Hard 10,000-char total cap in --format compact reports omitted count
  const capLines: string[] = [];
  for (let i = 1; i <= 35; i += 1) {
    capLines.push(
      JSON.stringify({
        id: `9999${String(i).padStart(4, '0')}-0000-4000-8000-000000000000`,
        timestamp: new Date(baseMs + i * 60_000).toISOString(),
        host: 'agy',
        scope: 'project',
        context: `cap entry ${i}`,
        insight: 'X'.repeat(500),
        tags: ['cap'],
        file_paths: [],
      }),
    );
  }
  writeFileSync(projectFile(compactBox), `${capLines.join('\n')}\n`);
  const capRes = run(compactBox, ['recall', '--limit', '35', '--format', 'compact', '--dir', compactBox.repo]);
  assert.equal(capRes.status, 0, capRes.stderr);
  assert.ok(capRes.stdout.length <= 10_000, `expected <= 10000 chars, got ${capRes.stdout.length}`);
  assert.ok(capRes.stdout.trimEnd().split('\n').length < 35);
  assert.match(capRes.stderr, /hindsight: omitted \d+ project \/ 0 global active entries/u);

  // Optional episodic anchor line (zero-body) when $KITTO_HOME/episodic/projects/<key>/ exists
  const episodicDir = join(compactBox.kittoHome, 'episodic', 'projects', compactKey);
  mkdirSync(episodicDir, { recursive: true });
  writeFileSync(join(episodicDir, 'turns-2026-11.tsv'), '1\t2026-11-01 00:00\tagy:abcd1234\tuser\tEPISODIC_BODY_SECRET\n');
  writeFileSync(join(episodicDir, 'turns-2026-12.tsv'), '2\t2026-12-01 00:00\tagy:abcd1234\tassistant\tEPISODIC_BODY_SECRET\n');
  writeFileSync(join(episodicDir, 'episodes-2026-12.tsv'), '1\t2026-12-01 00:00\tagy:abcd1234\tcmd\tok\tEPISODIC_BODY_SECRET\n');
  const epiRes = run(compactBox, ['recall', '--limit', '1', '--dir', compactBox.repo, '--json']);
  assert.equal(epiRes.status, 0, epiRes.stderr);
  assert.match(epiRes.stderr, /hindsight: episodic: 2 turn shard\(s\) \(2026-11\.\.2026-12\), 1 episode shard\(s\) available/u);
  assert.equal(epiRes.stdout.includes('EPISODIC_BODY_SECRET') || epiRes.stderr.includes('EPISODIC_BODY_SECRET'), false);

  // Usage error validation for new flags
  for (const args of [
    ['add', '--context', 'c', '--insight', 'i', '--priority', 'urgent', '--dir', compactBox.repo],
    ['recall', '--format', 'xml', '--dir', compactBox.repo],
    ['recall', '--format', 'compact', '--json', '--dir', compactBox.repo],
    ['recall', '--no-restore-superseded', '--dir', compactBox.repo],
    ['search', 'foo', '--stratified', '--dir', compactBox.repo],
    ['get', '--dir', compactBox.repo],
  ]) {
    const r = run(compactBox, args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^hindsight:/u);
  }
});

test('recall exposes project micro-skills.md zero-body index and >=4 undistilled flawed trace reminder without crashing', (t) => {
  const box = sandbox(t);
  initGitRepo(box.repo, box.env, 'https://github.com/phyzess/kitto-layer-c.git');
  const key = projectKeyFor(box);

  runJson<Entry>(box, ['add', '--context', 'fast path baseline', '--insight', 'keep startup bounded', '--dir', box.repo, '--json']);

  // Absent micro-skills.md and absent recall-traces.jsonl -> no Layer C lines on stderr
  const cleanRes = run(box, ['recall', '--format', 'compact', '--dir', box.repo]);
  assert.equal(cleanRes.status, 0, cleanRes.stderr);
  assert.equal(cleanRes.stderr.includes('micro-skills'), false);
  assert.equal(cleanRes.stderr.includes('distill-prompt'), false);

  // Valid project micro-skills.md -> zero-body discovery line on stderr (rule body never leaked)
  const msPath = join(box.vault, 'projects', key, 'micro-skills.md');
  mkdirSync(join(box.vault, 'projects', key), { recursive: true });
  writeFileSync(
    msPath,
    [
      '# Project Micro-Skills',
      '',
      '- SECRET_RULE_BODY_NEVER_PRINT → narrow --since before read',
      '- zero hits → retry bilingual regex',
    ].join('\n') + '\n',
    'utf8',
  );
  const validMsRes = run(box, ['recall', '--format', 'compact', '--dir', box.repo]);
  assert.equal(validMsRes.status, 0, validMsRes.stderr);
  assert.match(validMsRes.stderr, /hindsight: micro-skills: 2 project rule\(s\) in .*micro-skills\.md \(apply during Deep Recall\)/u);
  assert.equal(validMsRes.stdout.includes('SECRET_RULE_BODY_NEVER_PRINT'), false);
  assert.equal(validMsRes.stderr.includes('SECRET_RULE_BODY_NEVER_PRINT'), false);

  // Invalid micro-skills.md -> warns on stderr without crashing recall
  writeFileSync(msPath, '- invalid bare prose bullet without arrow\n', 'utf8');
  const invalidMsRes = run(box, ['recall', '--format', 'compact', '--dir', box.repo]);
  assert.equal(invalidMsRes.status, 0, invalidMsRes.stderr);
  assert.ok(invalidMsRes.stdout.includes('fast path baseline'), 'recall must still return entries when micro-skills.md is invalid');
  assert.match(invalidMsRes.stderr, /hindsight: micro-skills: invalid file at .*micro-skills\.md/u);

  // Recall traces: < 4 undistilled flawed traces (3 flawed + 2 distilled flawed + 3 grounded + malformed line) -> NO reminder
  const tracesDir = join(box.kittoHome, 'episodic', 'projects', key);
  mkdirSync(tracesDir, { recursive: true });
  const tracesPath = join(tracesDir, 'recall-traces.jsonl');
  const makeTrace = (id: string, verdict: 'grounded' | 'flawed', distilled = false): string =>
    JSON.stringify({
      id,
      timestamp: '2026-12-09T00:00:00Z',
      query: `query ${id}`,
      commands: ['mem-log.ts search foo'],
      tool_calls: 1,
      truncated: verdict === 'flawed',
      verdict,
      ...(distilled ? { distilled: true } : {}),
    });

  writeFileSync(
    tracesPath,
    [
      '{not valid json',
      makeTrace('f1', 'flawed'),
      makeTrace('f2', 'flawed'),
      makeTrace('f3', 'flawed'),
      makeTrace('f-done-1', 'flawed', true),
      makeTrace('f-done-2', 'flawed', true),
      makeTrace('g1', 'grounded'),
      makeTrace('g2', 'grounded'),
      makeTrace('g3', 'grounded'),
    ].join('\n') + '\n',
    'utf8',
  );
  const underThresholdRes = run(box, ['recall', '--format', 'compact', '--dir', box.repo]);
  assert.equal(underThresholdRes.status, 0, underThresholdRes.stderr);
  assert.equal(underThresholdRes.stderr.includes('distill-prompt'), false, 'must not remind when undistilled flawed < 4');
  assert.equal(underThresholdRes.stderr.includes('0 turn shard'), false, 'must not emit empty episodic anchor when only traces exist');

  // 4th undistilled flawed trace -> triggers 1-line reminder
  appendFileSync(tracesPath, `${makeTrace('f4', 'flawed')}\n`, 'utf8');
  const atThresholdRes = run(box, ['recall', '--format', 'compact', '--dir', box.repo]);
  assert.equal(atThresholdRes.status, 0, atThresholdRes.stderr);
  assert.match(
    atThresholdRes.stderr,
    new RegExp(
      `hindsight: 4 undistilled flawed recall trace\\(s\\) for ${key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}; run "mem-log\\.ts distill-prompt" to refine project micro-skills`,
      'u',
    ),
  );

  // Respects KITTO_EPISODIC_DIR override cleanly
  const altEpisodic = join(box.root, 'alt-episodic');
  const altRes = run(box, ['recall', '--format', 'compact', '--dir', box.repo], box.repo, { KITTO_EPISODIC_DIR: altEpisodic });
  assert.equal(altRes.status, 0, altRes.stderr);
  assert.equal(altRes.stderr.includes('distill-prompt'), false);

  // --scope global does not emit project micro-skills or project trace reminders
  const globalOnlyRes = run(box, ['recall', '--scope', 'global', '--format', 'compact', '--dir', box.repo]);
  assert.equal(globalOnlyRes.status, 0, globalOnlyRes.stderr);
  assert.equal(globalOnlyRes.stderr.includes('micro-skills'), false);
  assert.equal(globalOnlyRes.stderr.includes('distill-prompt'), false);
});

test('project-key maps ephemeral deleted/non-git swarm-* worktrees to _unscoped while preserving live git worktrees', (t) => {
  const box = sandbox(t);
  // Non-git ephemeral swarm directory -> _unscoped (no dir-swarm-* pollution)
  const ephemeralSwarm = join(box.root, 'swarm-worker-abc123');
  mkdirSync(ephemeralSwarm, { recursive: true });
  const ephemeralKey = runJson<{ key: string }>(box, ['project-key', '--dir', ephemeralSwarm, '--json'], box.root);
  assert.equal(ephemeralKey.key, '_unscoped');

  // Deleted swarm path nested inside worktree dir -> _unscoped (direct library call as used by mem-log.ts)
  const deletedSwarm = join(box.root, 'swarm-ephemeral-xyz', 'sub');
  assert.equal(resolveProjectIdentity(deletedSwarm).key, '_unscoped');

  // Regular non-git project directory still derives dir-<slug>-<hash>
  const normalDir = join(box.root, 'my-notes');
  mkdirSync(normalDir, { recursive: true });
  const normalKey = runJson<{ key: string }>(box, ['project-key', '--dir', normalDir, '--json'], box.root);
  assert.match(normalKey.key, /^dir-my-notes-[0-9a-f]{12}$/);
});
