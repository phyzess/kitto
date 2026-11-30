import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';

const script = fileURLToPath(new URL('../skills/context-budget/scripts/handoff.ts', import.meta.url));

type Fixture = {
  repo: string;
  run(args: string[]): SpawnSyncReturns<string>;
};

function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function fixture(t: TestContext): Fixture {
  const base = realpathSync(tmpdir());
  const root = mkdtempSync(join(base, 'kitto-handoff-'));
  assert.match(relative(base, root), /^kitto-handoff-[^/]+$/);
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '--initial-branch', 'main']);
  git(repo, ['config', 'user.email', 'kitto@example.test']);
  git(repo, ['config', 'user.name', 'Kitto Test']);
  writeFileSync(join(repo, 'README.md'), 'initial\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'initial commit']);

  return {
    repo,
    run(args: string[]) {
      const result = spawnSync(process.execPath, [script, ...args], {
        encoding: 'utf8',
        timeout: 60_000,
        env: process.env,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      return result;
    },
  };
}

test('handoff reports clean and dirty Git facts as Markdown and JSON', (t) => {
  const f = fixture(t);
  const clean = f.run(['--dir', f.repo, '--ticket', 'KIT-7', '--goal', 'finish the doctor checks', '--verify', 'npm run check', '--json']);
  assert.equal(clean.status, 0, clean.stderr);
  const cleanReport = JSON.parse(clean.stdout);
  assert.equal(cleanReport.repo, 'repo');
  assert.equal(cleanReport.git.branch, 'main');
  assert.equal(cleanReport.git.head, git(f.repo, ['rev-parse', 'HEAD']));
  assert.equal(cleanReport.git.clean, true);
  assert.deepEqual(cleanReport.git.statusShort, []);
  assert.deepEqual(cleanReport.git.recentCommits, ['initial commit']);
  assert.equal(cleanReport.goal, 'finish the doctor checks');
  assert.equal(cleanReport.verify, 'npm run check');

  writeFileSync(join(f.repo, 'README.md'), 'changed\n');
  const dirty = f.run(['--dir', f.repo]);
  assert.equal(dirty.status, 0, dirty.stderr);
  assert.match(dirty.stdout, /^# repo 交接：continue the current work/m);
  assert.match(dirty.stdout, /## 1\. 可核对的状态/);
  assert.match(dirty.stdout, /- 工作树：dirty/);
  assert.match(dirty.stdout, /README\.md/);
  assert.match(dirty.stdout, /## 2\. 从这里开始/);
  assert.match(dirty.stdout, /## 3\. 别踩/);
});

test('handoff writes nested output and prints the written path', (t) => {
  const f = fixture(t);
  const output = join(f.repo, 'handoffs', 'KIT-7.json');
  const result = f.run(['--dir', f.repo, '--ticket', 'KIT-7', '--out', output, '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `Wrote ${output}`);
  const report = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(report.ticket, 'KIT-7');
  assert.equal(report.git.clean, true);
});

test('handoff reports help and usage errors with the expected exit codes', (t) => {
  const f = fixture(t);

  const help = f.run(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /^Usage: handoff\.ts /);

  const bogus = f.run(['--bogus']);
  assert.equal(bogus.status, 2);
  assert.equal(bogus.stdout, '');
  assert.match(bogus.stderr, /unknown argument --bogus/);

  const missingOut = f.run(['--out']);
  assert.equal(missingOut.status, 2);
  assert.equal(missingOut.stdout, '');
  assert.match(missingOut.stderr, /--out requires a value/);
});

test('handoff rejects a non-Git directory with exit code 2', (t) => {
  const base = realpathSync(tmpdir());
  const directory = mkdtempSync(join(base, 'kitto-handoff-not-git-'));
  assert.match(relative(base, directory), /^kitto-handoff-not-git-[^/]+$/);
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [script, '--dir', directory], { encoding: 'utf8', timeout: 60_000, env: process.env });
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /not a Git repository/);
});
