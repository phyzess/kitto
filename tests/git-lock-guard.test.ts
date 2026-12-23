import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  applyLockGuardPlan,
  buildLockGuardPlan,
  formatLockGuardPlan,
  gitDirOf,
  gitPidsIn,
  holdersOf,
  inspectLock,
  lockFiles,
  scanLocks,
} from '../lib/git-lock-guard.ts';
import { gitCommand } from '../lib/git.ts';
import { sameLocation } from '../lib/paths.ts';

function tempRepo(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'kitto-lock-guard-'));
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function lockIn(repo: string, name = 'index.lock', content = ''): string {
  const file = join(gitDirOf(repo), name);
  writeFileSync(file, content);
  return file;
}

function ageFile(file: string, seconds: number): void {
  const when = new Date(Date.now() - seconds * 1000);
  utimesSync(file, when, when);
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(message);
}

test('clean worktree reports no locks', () => {
  const { dir, cleanup } = tempRepo();
  try {
    assert.deepEqual(scanLocks({ repo: dir, maxAgeSeconds: 60 }), []);
    const plan = buildLockGuardPlan({ repo: dir, maxAgeSeconds: 60 });
    assert.equal(plan.items.length, 0);
    assert.match(formatLockGuardPlan(plan), /no lock files — nothing to do/);
  } finally {
    cleanup();
  }
});

test('old, empty, unheld lock is stale; single-plan preview matches apply execution (including symlinked paths)', () => {
  const { dir, cleanup } = tempRepo();
  const linkBase = mkdtempSync(join(tmpdir(), 'kitto-lock-link-'));
  const linkRepo = join(linkBase, 'repo-link');
  try {
    symlinkSync(dir, linkRepo, 'dir');
    const file = lockIn(dir);
    ageFile(file, 120);

    const report = inspectLock(file, { repo: linkRepo, maxAgeSeconds: 60 });
    assert.equal(report.verdict, 'stale');
    assert.equal(report.bytes, 0);
    assert.deepEqual(report.holders, []);
    assert.deepEqual(report.gitPids, []);

    const preview = buildLockGuardPlan({ repo: linkRepo, maxAgeSeconds: 60, apply: false });
    assert.equal(preview.items.length, 1);
    assert.equal(preview.items[0]!.action, 'remove');
    assert.match(formatLockGuardPlan(preview), /STALE/);
    assert.match(formatLockGuardPlan(preview), /re-run with --apply/);
    assert.equal(existsSync(file), true);

    const applyPlan = buildLockGuardPlan({ repo: linkRepo, maxAgeSeconds: 60, apply: true });
    assert.deepEqual(
      preview.items.map((i) => ({ file: i.file, action: i.action, verdict: i.verdict })),
      applyPlan.items.map((i) => ({ file: i.file, action: i.action, verdict: i.verdict })),
    );

    const applied = applyLockGuardPlan(applyPlan);
    assert.equal(applied.removed.length, 1);
    assert.ok(sameLocation(applied.removed[0], file));
    assert.equal(applied.errors.length, 0);
    assert.equal(existsSync(file), false);
  } finally {
    cleanup();
    rmSync(linkBase, { recursive: true, force: true });
  }
});

test('non-empty lock is never marked stale', () => {
  const { dir, cleanup } = tempRepo();
  try {
    const file = lockIn(dir, 'HEAD.lock', 'ref: refs/heads/main\n');
    ageFile(file, 600);
    const report = inspectLock(file, { repo: dir, maxAgeSeconds: 60 });
    assert.equal(report.verdict, 'live');
    assert.match(report.reason, /has content/);
  } finally {
    cleanup();
  }
});

test('lock younger than maxAgeSeconds is left alone', () => {
  const { dir, cleanup } = tempRepo();
  try {
    const file = lockIn(dir);
    const report = inspectLock(file, { repo: dir, maxAgeSeconds: 60 });
    assert.equal(report.verdict, 'live');
    assert.match(report.reason, /younger than 60s/);
  } finally {
    cleanup();
  }
});

test('lock held open by a process is left alone', async () => {
  const { dir, cleanup } = tempRepo();
  const file = lockIn(dir);
  ageFile(file, 120);
  const holder = spawn(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(file)}, 'a'); setTimeout(() => {}, 4000);`], {
    stdio: 'ignore',
  });
  try {
    await waitFor(() => holdersOf(file).length > 0, 'file handle holder never appeared');
    const report = inspectLock(file, { repo: dir, maxAgeSeconds: 60 });
    assert.equal(report.verdict, 'live');
    assert.match(report.reason, /held open by pid/);
    assert.ok(report.holders.length > 0);
  } finally {
    holder.kill('SIGKILL');
    cleanup();
  }
});

test('git process running in the worktree marks locks as live', async () => {
  const { dir, cleanup } = tempRepo();
  const file = lockIn(dir);
  ageFile(file, 120);
  const worker = spawn('git', ['cat-file', '--batch'], {
    cwd: dir,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  try {
    await waitFor(() => gitPidsIn(dir).length > 0, 'git worker process never appeared');
    const report = inspectLock(file, { repo: dir, maxAgeSeconds: 60 });
    assert.equal(report.verdict, 'live');
    assert.match(report.reason, /git is running here/);
  } finally {
    worker.kill('SIGKILL');
    cleanup();
  }
});

test('refs/*.lock files are discovered and handled via gitCommand preview and --apply', async () => {
  const { dir, cleanup } = tempRepo();
  const prevExitCode = process.exitCode;
  try {
    const refsDir = join(gitDirOf(dir), 'refs', 'heads');
    mkdirSync(refsDir, { recursive: true });
    const file = join(refsDir, 'main.lock');
    writeFileSync(file, '');
    ageFile(file, 300);

    assert.equal(lockFiles(gitDirOf(dir)).includes(file), true);

    const previewOut: string[] = [];
    const previewCode = await gitCommand(['lock-guard', '--repo', dir, '--json'], { log: (l) => previewOut.push(l) });
    assert.equal(previewCode, 1);
    assert.equal(existsSync(file), true);

    process.exitCode = undefined;
    const applyOut: string[] = [];
    const applyCode = await gitCommand(['lock-guard', '--repo', dir, '--apply', '--json'], { log: (l) => applyOut.push(l) });
    assert.equal(applyCode, 0);
    const parsed = JSON.parse(applyOut.join('\n')) as { result: { removed: string[] } };
    assert.equal(parsed.result.removed.length, 1);
    assert.equal(existsSync(file), false);
  } finally {
    process.exitCode = prevExitCode;
    cleanup();
  }
});
