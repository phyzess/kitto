import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { classifyPushError, formatGitPushResult, parseAheadBehind, parsePorcelain, runGitPush } from '../lib/git-push.ts';
import { gitCommand } from '../lib/git.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeRepoWithBareOrigin(): { base: string; bare: string; work: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'kitto-git-push-test-'));
  const bare = join(base, 'origin.git');
  const work = join(base, 'work');
  git(base, 'init', '--bare', bare);
  git(base, 'init', '-b', 'main', work);
  git(work, 'config', 'user.email', 'test@example.com');
  git(work, 'config', 'user.name', 'Kitto Test');
  git(work, 'remote', 'add', 'origin', bare);
  writeFileSync(join(work, 'README.md'), 'init\n');
  git(work, 'add', 'README.md');
  git(work, 'commit', '-m', 'init');
  return {
    base,
    bare,
    work,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test('parsePorcelain handles staged-only, unstaged, untracked, mixed, and renames', () => {
  const stagedOnly = parsePorcelain('M  package.json\nM  package-lock.json\n');
  assert.deepEqual(stagedOnly, { staged: ['package.json', 'package-lock.json'], unstaged: [], untracked: [] });

  const mixed = parsePorcelain([' M a.ts', '?? notes.md', 'MM b.ts', 'R  old.ts -> new.ts'].join('\n'));
  assert.equal(mixed.staged.length, 2);
  assert.deepEqual(mixed.unstaged, ['a.ts', 'b.ts']);
  assert.deepEqual(mixed.untracked, ['notes.md']);
});

test('parseAheadBehind parses upstream...HEAD counts (left=behind, right=ahead)', () => {
  assert.deepEqual(parseAheadBehind('0\t0'), { behind: 0, ahead: 0 });
  assert.deepEqual(parseAheadBehind('2       3'), { behind: 2, ahead: 3 });
  assert.deepEqual(parseAheadBehind(''), { behind: 0, ahead: 0 });
});

test('classifyPushError classifies SSH, network, pre-receive, non-fast-forward, and pre-push hook failures', () => {
  const ssh = classifyPushError('git@example.com: Permission denied (publickey).');
  assert.equal(ssh?.kind, 'ssh_auth');
  assert.match(ssh?.hint ?? '', /ssh-add/);

  const net = classifyPushError('ssh: Could not resolve host git.example.com');
  assert.equal(net?.kind, 'network');
  assert.match(net?.hint ?? '', /VPN|proxy/i);

  const preReceive = classifyPushError('! [remote rejected] pre-receive hook declined');
  assert.equal(preReceive?.kind, 'pre_receive');
  assert.match(preReceive?.hint ?? '', /pre-receive/);

  const nff = classifyPushError('error: failed to push some refs to origin');
  assert.equal(nff?.kind, 'non_fast_forward');
  assert.match(nff?.hint ?? '', /pull --rebase/);

  const hook = classifyPushError('husky - pre-push hook failed');
  assert.equal(hook?.kind, 'pre_push_hook');
  assert.match(hook?.hint ?? '', /--no-verify/);

  assert.equal(classifyPushError('some completely unknown error'), null);
});

test('runGitPush blocks dirty tree without --commit, auto-sets upstream, commits with --commit, and reports up-to-date', () => {
  const { work, cleanup } = makeRepoWithBareOrigin();
  try {
    // Dirty tracked file without --commit is blocked (exitCode 2)
    writeFileSync(join(work, 'README.md'), 'modified\n');
    const blocked = runGitPush({ repo: work });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.exitCode, 2);
    assert.deepEqual(blocked.dirty, ['README.md']);
    assert.match(formatGitPushResult(blocked), /\[blocked\]/);

    // With --commit: stages tracked changes, commits, auto-sets upstream, and pushes
    writeFileSync(join(work, 'untracked.txt'), 'leave me alone\n');
    const pushed = runGitPush({ repo: work, commitMessage: 'update readme' });
    assert.equal(pushed.status, 'pushed');
    assert.equal(pushed.exitCode, 0);
    assert.equal(pushed.committed, true);
    assert.equal(pushed.upstreamSet, true);
    assert.deepEqual(pushed.untracked, ['untracked.txt']);
    assert.equal(git(work, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'), 'origin/main');

    // Immediate second push is up-to-date
    const upToDate = runGitPush({ repo: work });
    assert.equal(upToDate.status, 'up-to-date');
    assert.equal(upToDate.exitCode, 0);
    assert.equal(upToDate.ahead, 0);
    assert.equal(upToDate.behind, 0);
  } finally {
    cleanup();
  }
});

test('runGitPush blocks detached HEAD and non-git directories', () => {
  const { base, work, cleanup } = makeRepoWithBareOrigin();
  const nonGit = mkdtempSync(join(tmpdir(), 'kitto-non-git-'));
  try {
    const outside = runGitPush({ repo: nonGit });
    assert.equal(outside.status, 'blocked');
    assert.equal(outside.exitCode, 2);
    assert.match(outside.message, /Not inside a Git repository/);

    git(work, 'checkout', '--detach', 'HEAD');
    const detached = runGitPush({ repo: work });
    assert.equal(detached.status, 'blocked');
    assert.equal(detached.exitCode, 2);
    assert.match(detached.message, /Detached HEAD/);
    assert.ok(base.length > 0);
  } finally {
    cleanup();
    rmSync(nonGit, { recursive: true, force: true });
  }
});

test('gitCommand supports --help and push --json', async () => {
  const { work, cleanup } = makeRepoWithBareOrigin();
  const prevExitCode = process.exitCode;
  try {
    const helpOut: string[] = [];
    assert.equal(await gitCommand(['--help'], { log: (l) => helpOut.push(l) }), 0);
    assert.match(helpOut.join('\n'), /kitto git push/);
    assert.match(helpOut.join('\n'), /kitto git lock-guard/);

    const jsonOut: string[] = [];
    const code = await gitCommand(['push', '--repo', work, '--json'], { log: (l) => jsonOut.push(l) });
    assert.equal(code, 0);
    const parsed = JSON.parse(jsonOut.join('\n')) as { status: string; upstreamSet: boolean; branch: string };
    assert.equal(parsed.status, 'pushed');
    assert.equal(parsed.upstreamSet, true);
    assert.equal(parsed.branch, 'main');
  } finally {
    process.exitCode = prevExitCode;
    cleanup();
  }
});
