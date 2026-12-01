import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';

type Entry = {
  timestamp: string;
  context: string;
  insight: string;
  tags: string[];
  file_paths: string[];
};

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const skillRoot = fileURLToPath(new URL('../skills/hindsight', import.meta.url));
const script = join(skillRoot, 'scripts', 'hindsight.ts');

function fixture(t: TestContext): string {
  const base = realpathSync(tmpdir());
  const dir = mkdtempSync(join(base, 'kitto-hindsight-'));
  assert.match(relative(base, dir), /^kitto-hindsight-[^/]+$/u);
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runScript(scriptPath: string, dir: string, args: readonly string[]): SpawnSyncReturns<string> {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function run(dir: string, args: readonly string[]): SpawnSyncReturns<string> {
  return runScript(script, dir, args);
}

function readEntryFile(dir: string): string {
  return readFileSync(join(dir, '.pi', 'hindsight.jsonl'), 'utf8');
}

function writeEntries(dir: string, entries: readonly string[]): void {
  mkdirSync(join(dir, '.pi'), { recursive: true });
  writeFileSync(join(dir, '.pi', 'hindsight.jsonl'), `${entries.join('\n')}\n`);
}

test('add writes escaped JSONL with an ISO timestamp and parsed lists', (t) => {
  const dir = fixture(t);
  const context = 'context "quoted"\n中文\\path';
  const insight = 'insight "quoted"\n第二行\\value';
  const result = run(dir, [
    'add',
    '--context',
    context,
    '--insight',
    insight,
    '--tags',
    ' alpha, ,β , ',
    '--files',
    ' src/a.ts, , docs/中文.md ',
    '--dir',
    dir,
    '--json',
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const entry = JSON.parse(result.stdout) as Entry;
  assert.equal(entry.context, context);
  assert.equal(entry.insight, insight);
  assert.deepEqual(entry.tags, ['alpha', 'β']);
  assert.deepEqual(entry.file_paths, ['src/a.ts', 'docs/中文.md']);
  assert.equal(new Date(entry.timestamp).toISOString(), entry.timestamp);

  const stored = readEntryFile(dir);
  assert.equal(stored.split('\n').filter((line) => line.length > 0).length, 1);
  assert.deepEqual(JSON.parse(stored), entry);
  assert.match(stored, /\\n/u);
  assert.match(stored, /\\\\path/u);
  assert.match(stored, /中文/u);
});

test('add prints human output without --json', (t) => {
  const dir = fixture(t);
  const result = run(dir, ['add', '--context', 'human context', '--insight', 'human insight', '--dir', dir]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, 'Added hindsight entry for "human context"\n');
  assert.equal(JSON.parse(readEntryFile(dir)).context, 'human context');
});

test('add resolves a subdirectory to the nearest .git root by default', (t) => {
  const root = fixture(t);
  const nested = join(root, 'packages', 'nested');
  mkdirSync(join(root, '.git'));
  mkdirSync(nested, { recursive: true });

  const result = run(nested, ['add', '--context', 'root context', '--insight', 'root insight']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, 'Added hindsight entry for "root context"\n');
  assert.equal(JSON.parse(readEntryFile(root)).context, 'root context');
  assert.equal(existsSync(join(nested, '.pi', 'hindsight.jsonl')), false);
});

test('add repairs an unterminated line and recall strips one UTF-8 BOM', (t) => {
  const dir = fixture(t);
  const first: Entry = {
    timestamp: '2026-01-01T00:00:00.000Z',
    context: 'first',
    insight: 'one',
    tags: [],
    file_paths: [],
  };
  const file = join(dir, '.pi', 'hindsight.jsonl');
  mkdirSync(join(dir, '.pi'), { recursive: true });
  writeFileSync(file, `\uFEFF${JSON.stringify(first)}`);

  const added = run(dir, ['add', '--context', 'second', '--insight', 'two', '--dir', dir, '--json']);

  assert.equal(added.status, 0, added.stderr);
  assert.equal(added.stderr, '');
  const second = JSON.parse(added.stdout) as Entry;
  assert.equal(readFileSync(file, 'utf8'), `\uFEFF${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);

  const recalled = run(dir, ['recall', '--dir', dir, '--json']);
  assert.equal(recalled.status, 0, recalled.stderr);
  assert.equal(recalled.stderr, '');
  assert.deepEqual(JSON.parse(recalled.stdout), [first, second]);
});

test('recall returns the last entries, handles missing files, and warns about malformed lines', (t) => {
  const dir = fixture(t);
  const entries: Entry[] = [
    { timestamp: '2026-01-01T00:00:00.000Z', context: 'first', insight: 'one', tags: [], file_paths: [] },
    { timestamp: '2026-01-02T00:00:00.000Z', context: 'second', insight: 'two', tags: ['two'], file_paths: [] },
    { timestamp: '2026-01-03T00:00:00.000Z', context: 'third', insight: 'three', tags: [], file_paths: ['three.ts'] },
  ];
  writeEntries(dir, [JSON.stringify(entries[0]), JSON.stringify(entries[1]), 'not valid JSON', JSON.stringify(entries[2])]);

  const result = run(dir, ['recall', '--limit', '2', '--dir', dir, '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), entries.slice(1));
  assert.match(result.stderr, /skipped 1 malformed line/u);

  const missingDir = fixture(t);
  const missingJson = run(missingDir, ['recall', '--dir', missingDir, '--json']);
  assert.equal(missingJson.status, 0, missingJson.stderr);
  assert.equal(missingJson.stdout, '[]\n');
  assert.equal(missingJson.stderr, '');

  const missingHuman = run(missingDir, ['recall', '--dir', missingDir]);
  assert.equal(missingHuman.status, 0, missingHuman.stderr);
  assert.equal(missingHuman.stdout, '');
});

test('recall preserves non-object JSONL values and search ignores them', (t) => {
  const dir = fixture(t);
  const entry: Entry = {
    timestamp: '2026-01-01T00:00:00.000Z',
    context: 'match this object',
    insight: 'one',
    tags: [],
    file_paths: [],
  };
  writeEntries(dir, [JSON.stringify(entry), '123', '[]']);

  const recalled = run(dir, ['recall', '--dir', dir]);
  assert.equal(recalled.status, 0, recalled.stderr);
  assert.equal(recalled.stderr, '');
  assert.equal(recalled.stdout, `${JSON.stringify(entry)}\n123\n[]\n`);

  const searched = run(dir, ['search', 'match', '--dir', dir, '--json']);
  assert.equal(searched.status, 0, searched.stderr);
  assert.equal(searched.stderr, '');
  assert.deepEqual(JSON.parse(searched.stdout), [entry]);
});

test('search matches every searchable field case-insensitively and respects the limit', (t) => {
  const dir = fixture(t);
  const entries: Entry[] = [
    { timestamp: '2026-01-01T00:00:00.000Z', context: 'context-match-token', insight: 'none', tags: [], file_paths: [] },
    { timestamp: '2026-01-02T00:00:00.000Z', context: 'none', insight: 'insight-MATCH-token', tags: [], file_paths: [] },
    { timestamp: '2026-01-03T00:00:00.000Z', context: 'none', insight: 'none', tags: ['tag-match-token'], file_paths: [] },
    { timestamp: '2026-01-04T00:00:00.000Z', context: 'none', insight: 'none', tags: [], file_paths: ['files/match-token.ts'] },
    { timestamp: '2026-01-05T00:00:00.000Z', context: 'extra-match-token', insight: 'none', tags: [], file_paths: [] },
  ];
  writeEntries(
    dir,
    entries.map((entry) => JSON.stringify(entry)),
  );

  const limited = run(dir, ['search', 'MATCH-TOKEN', '--limit', '2', '--dir', dir, '--json']);
  assert.equal(limited.status, 0, limited.stderr);
  assert.deepEqual(JSON.parse(limited.stdout), entries.slice(-2));

  const fieldCases: readonly [string, number][] = [
    ['CONTEXT-MATCH', 0],
    ['INSIGHT-match', 1],
    ['TAG-MATCH', 2],
    ['FILES/MATCH', 3],
  ];
  for (const [keyword, index] of fieldCases) {
    const result = run(dir, ['search', keyword, '--dir', dir, '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [entries[index]]);
  }
});

test('help succeeds and invalid usage exits cleanly', (t) => {
  const dir = fixture(t);
  const help = run(dir, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: hindsight\.ts/u);
  assert.equal(help.stderr, '');

  const cases: readonly string[][] = [
    ['add', '--insight', 'missing context', '--dir', dir],
    ['add', '--context', '--insight', 'missing context'],
    ['add', '--context', 'missing insight', '--dir', dir],
    ['add', '--context', 'valid context', '--insight', 'valid insight', '--limit', '1', '--dir', dir],
    ['recall', '--limit', 'not-a-number', '--dir', dir],
    ['recall', '--context', 'not valid', '--dir', dir],
    ['search', '   ', '--dir', dir],
    ['unknown', '--dir', dir],
  ];
  for (const args of cases) {
    const result = run(dir, args);
    assert.equal(result.status, 2, `expected usage exit for ${args.join(' ')}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^hindsight:/u);
  }
});

test('isolated copy outside the repository executes add, recall, and search', (t) => {
  const deployRoot = fixture(t);
  const deployedSkill = join(deployRoot, 'hindsight');
  cpSync(skillRoot, deployedSkill, { recursive: true });
  const relToRepo = relative(realpathSync(repoRoot), realpathSync(deployedSkill));
  assert.equal(isAbsolute(relToRepo) || relToRepo === '..' || relToRepo.startsWith(`..${sep}`), true);
  const deployedScript = join(deployedSkill, 'scripts', 'hindsight.ts');

  const workspace = fixture(t);
  const repo = join(workspace, 'repo');
  const nested = join(repo, 'packages', 'app');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  const repoLink = join(workspace, 'repo-link');
  symlinkSync(repo, repoLink);

  const added = runScript(deployedScript, nested, [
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
  ]);
  assert.equal(added.status, 0, added.stderr);
  assert.equal(added.stderr, '');
  const entry = JSON.parse(added.stdout) as Entry;
  assert.equal(entry.context, 'isolated deployment');
  assert.equal(entry.insight, 'self-contained script runs outside repo');
  assert.deepEqual(entry.tags, ['deploy', 'hindsight']);
  assert.deepEqual(entry.file_paths, ['scripts/hindsight.ts']);

  const recalled = runScript(deployedScript, nested, ['recall', '--limit', '5', '--json']);
  assert.equal(recalled.status, 0, recalled.stderr);
  assert.equal(recalled.stderr, '');
  assert.deepEqual(JSON.parse(recalled.stdout), [entry]);

  const searched = runScript(deployedScript, join(repoLink, 'packages', 'app'), ['search', 'self-contained', '--json']);
  assert.equal(searched.status, 0, searched.stderr);
  assert.equal(searched.stderr, '');
  assert.deepEqual(JSON.parse(searched.stdout), [entry]);
});
