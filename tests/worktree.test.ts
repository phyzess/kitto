import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { parseHostsArgs } from '../lib/hosts.ts';
import { sameLocation } from '../lib/paths.ts';
import { applyWorktreePlan, buildWorktreePlan, formatWorktreePlan, parseLsofCwdOutput, worktreeCommand } from '../lib/worktree.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeFixtureRepo(): { base: string; mainRepo: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'kitto-wt-test-'));
  const mainRepo = join(base, 'repo');
  git(base, 'init', '-b', 'main', mainRepo);
  git(mainRepo, 'config', 'user.email', 'test@example.com');
  git(mainRepo, 'config', 'user.name', 'Kitto Test');
  writeFileSync(join(mainRepo, 'README.md'), 'init\n');
  git(mainRepo, 'add', 'README.md');
  git(mainRepo, 'commit', '-m', 'init');
  const head = git(mainRepo, 'rev-parse', 'HEAD');
  git(mainRepo, 'update-ref', 'refs/remotes/origin/main', head);
  git(mainRepo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  return {
    base,
    mainRepo,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test('worktree archive blocks dirty/unpushed and enforces single-plan preview === apply (including symlinked paths)', () => {
  const { base, mainRepo, cleanup } = makeFixtureRepo();
  const wt = join(base, 'wt-feat');
  const wtLink = join(base, 'wt-link');
  try {
    git(mainRepo, 'worktree', 'add', wt, '-b', 'feat/demo');
    const wtCanonical = realpathSync(wt);
    symlinkSync(wt, wtLink, 'dir');

    // Local unpushed commit must be blocked
    writeFileSync(join(wt, 'change.txt'), 'work\n');
    git(wt, 'add', 'change.txt');
    git(wt, 'commit', '-m', 'local commit');

    const unpushedPlan = buildWorktreePlan({ command: 'archive', cwd: wtLink });
    assert.equal(unpushedPlan.items.length, 1);
    assert.equal(unpushedPlan.items[0]!.action, 'blocked');
    assert.ok(sameLocation(unpushedPlan.items[0]!.path, wt));
    assert.equal(unpushedPlan.items[0]!.isCurrentCwd, true);

    // Dirty tree must be blocked even if pushed to origin/<branch>
    const commit = git(wt, 'rev-parse', 'HEAD');
    git(mainRepo, 'update-ref', 'refs/remotes/origin/feat/demo', commit);
    writeFileSync(join(wt, 'dirty.txt'), 'wip\n');
    const dirtyPlan = buildWorktreePlan({ command: 'archive', targetPath: wtLink, cwd: mainRepo });
    assert.equal(dirtyPlan.items[0]!.action, 'blocked');
    assert.match(dirtyPlan.items[0]!.reason, /uncommitted/i);

    // Clean + pushed allows archive; single-plan preview matches apply execution
    rmSync(join(wt, 'dirty.txt'));
    const preview = buildWorktreePlan({ command: 'archive', targetPath: wtLink, cwd: mainRepo, apply: false });
    assert.equal(preview.items[0]!.action, 'archive');
    assert.match(formatWorktreePlan(preview), /\[archive\]/);

    const applyPlan = buildWorktreePlan({ command: 'archive', targetPath: wtLink, cwd: mainRepo, apply: true });
    assert.deepEqual(
      preview.items.map((i) => ({ path: i.path, action: i.action, deleteBranch: i.deleteBranch })),
      applyPlan.items.map((i) => ({ path: i.path, action: i.action, deleteBranch: i.deleteBranch })),
    );

    const applied = applyWorktreePlan(applyPlan);
    assert.equal(applied.archived.length, 1);
    assert.ok(sameLocation(applied.archived[0]!, wtCanonical));
    assert.equal(existsSync(wt), false);
    // Local branch is preserved by default
    assert.equal(git(mainRepo, 'rev-parse', '--verify', 'refs/heads/feat/demo'), commit);
  } finally {
    cleanup();
  }
});

test('worktree archive supports --delete-branch when merged and --force when dirty', () => {
  const { base, mainRepo, cleanup } = makeFixtureRepo();
  const wtMerged = join(base, 'wt-merged');
  const wtDirty = join(base, 'wt-dirty');
  try {
    git(mainRepo, 'worktree', 'add', wtMerged, '-b', 'feat/merged');
    writeFileSync(join(wtMerged, 'm.txt'), 'ok\n');
    git(wtMerged, 'add', 'm.txt');
    git(wtMerged, 'commit', '-m', 'merged work');
    const mergedSha = git(wtMerged, 'rev-parse', 'HEAD');
    git(mainRepo, 'update-ref', 'refs/remotes/origin/main', mergedSha);

    const plan = buildWorktreePlan({
      command: 'archive',
      targetPath: wtMerged,
      cwd: mainRepo,
      apply: true,
      deleteBranch: true,
    });
    assert.equal(plan.items[0]!.action, 'archive');
    assert.equal(plan.items[0]!.deleteBranch, true);
    const res = applyWorktreePlan(plan);
    assert.deepEqual(res.deletedBranches, ['feat/merged']);
    assert.equal(existsSync(wtMerged), false);

    // Dirty worktree removed only with --force
    git(mainRepo, 'worktree', 'add', wtDirty, '-b', 'feat/dirty');
    writeFileSync(join(wtDirty, 'tmp.txt'), 'dirty\n');
    const forced = buildWorktreePlan({
      command: 'archive',
      targetPath: wtDirty,
      cwd: mainRepo,
      apply: true,
      force: true,
    });
    assert.equal(forced.items[0]!.action, 'archive');
    applyWorktreePlan(forced);
    assert.equal(existsSync(wtDirty), false);
  } finally {
    cleanup();
  }
});

test('worktree gc enforces merged, clean, ageDays, and active-CWD guards', () => {
  const { base, mainRepo, cleanup } = makeFixtureRepo();
  const wtOld = join(base, 'wt-old');
  const wtActive = join(base, 'wt-active');
  const wtUnmerged = join(base, 'wt-unmerged');
  try {
    git(mainRepo, 'worktree', 'add', wtOld, '-b', 'feat/old');
    git(mainRepo, 'worktree', 'add', wtActive, '-b', 'feat/active');
    git(mainRepo, 'worktree', 'add', wtUnmerged, '-b', 'feat/unmerged');
    writeFileSync(join(wtUnmerged, 'u.txt'), 'unmerged\n');
    git(wtUnmerged, 'add', 'u.txt');
    git(wtUnmerged, 'commit', '-m', 'unmerged');

    const nowMs = Date.now();
    const tenDaysLater = nowMs + 10 * 86_400_000;

    // With ageDays=7 and nowMs=now, wtOld is 0d old so skipped
    const recentGc = buildWorktreePlan({ command: 'gc', repoPath: mainRepo, cwd: wtActive, ageDays: 7, nowMs });
    assert.equal(recentGc.items.filter((i) => i.action === 'archive').length, 0);

    // 10 days later: wtOld is archived, wtActive is skipped (active CWD), wtUnmerged is skipped (unmerged)
    const oldGc = buildWorktreePlan({
      command: 'gc',
      repoPath: mainRepo,
      cwd: wtActive,
      ageDays: 7,
      nowMs: tenDaysLater,
      apply: true,
    });
    const archivedTargets = oldGc.items.filter((i) => i.action === 'archive');
    assert.equal(archivedTargets.length, 1);
    assert.ok(sameLocation(archivedTargets[0]!.path, wtOld));

    const activeItem = oldGc.items.find((i) => sameLocation(i.path, wtActive));
    assert.equal(activeItem?.action, 'skip');
    assert.match(activeItem?.reason ?? '', /active CWD/);

    const applied = applyWorktreePlan(oldGc);
    assert.equal(applied.archived.length, 1);
    assert.equal(existsSync(wtOld), false);
    assert.equal(existsSync(wtActive), true);
    assert.equal(existsSync(wtUnmerged), true);
  } finally {
    cleanup();
  }
});

test('worktreeCommand supports status --json, help, and returns exit code 1 when archive is blocked', async () => {
  const { base, mainRepo, cleanup } = makeFixtureRepo();
  const wt = join(base, 'wt-cli');
  const prevExitCode = process.exitCode;
  try {
    git(mainRepo, 'worktree', 'add', wt, '-b', 'feat/cli');
    writeFileSync(join(wt, 'untracked.txt'), 'x\n');

    const helpLines: string[] = [];
    assert.equal(await worktreeCommand(['--help'], { log: (l) => helpLines.push(l) }), 0);
    assert.match(helpLines.join('\n'), /kitto worktree archive/);

    const statusLines: string[] = [];
    assert.equal(await worktreeCommand(['status', '--repo', mainRepo, '--json'], { log: (l) => statusLines.push(l), cwd: mainRepo }), 0);
    const parsed = JSON.parse(statusLines.join('\n')) as { mainRepo: string; entries: Array<{ path: string; isMain: boolean }> };
    assert.ok(sameLocation(parsed.mainRepo, realpathSync(mainRepo)));
    assert.equal(parsed.entries.filter((e) => !e.isMain).length, 1);

    const blockedLines: string[] = [];
    const code = await worktreeCommand(['archive', wt, '--json'], { log: (l) => blockedLines.push(l), cwd: mainRepo });
    assert.equal(code, 1);
    const blocked = JSON.parse(blockedLines.join('\n')) as { items: Array<{ action: string }> };
    assert.equal(blocked.items[0]!.action, 'blocked');
  } finally {
    process.exitCode = prevExitCode;
    cleanup();
  }
});

test('parseHostsArgs supports --json in check mode and rejects --apply --json', () => {
  assert.deepEqual(parseHostsArgs(['--check', '--json']), { json: true });
  assert.throws(() => parseHostsArgs(['--apply', '--json']), /only supported in check mode/);
});

test('worktree archive and gc guard against active processes with CWD inside target worktree (including symlinks)', () => {
  const parsed = parseLsofCwdOutput('p4242\ncnode\nfcwd\nn/tmp/worktree-a\np5151\nczsh\nfcwd\nn/tmp/other\n');
  assert.deepEqual(parsed, [
    { pid: 4242, command: 'node', cwd: '/tmp/worktree-a' },
    { pid: 5151, command: 'zsh', cwd: '/tmp/other' },
  ]);

  const { base, mainRepo, cleanup } = makeFixtureRepo();
  const wt = join(base, 'wt-busy');
  const wtLink = join(base, 'wt-busy-link');
  try {
    git(mainRepo, 'worktree', 'add', wt, '-b', 'feat/busy');
    symlinkSync(wt, wtLink, 'dir');

    const activeList = () => [{ pid: 99999, command: 'node', cwd: wtLink }];

    // Clean merged worktree is blocked from archive while another process holds its CWD
    const preview = buildWorktreePlan({
      command: 'archive',
      targetPath: wt,
      cwd: mainRepo,
      apply: false,
      listProcessCwds: activeList,
    });
    assert.equal(preview.items[0]!.action, 'blocked');
    assert.match(preview.items[0]!.reason, /active process.*node\(99999\)/);
    assert.equal(preview.items[0]!.activeProcesses?.length, 1);

    // Single-plan parity: apply plan matches preview
    const applyPlan = buildWorktreePlan({
      command: 'archive',
      targetPath: wt,
      cwd: mainRepo,
      apply: true,
      listProcessCwds: activeList,
    });
    assert.equal(applyPlan.items[0]!.action, 'blocked');
    const applied = applyWorktreePlan(applyPlan);
    assert.equal(applied.blocked.length, 1);
    assert.equal(existsSync(wt), true);

    // gc skips worktree with active process CWD even when old and merged
    const gcPlan = buildWorktreePlan({
      command: 'gc',
      repoPath: mainRepo,
      cwd: mainRepo,
      ageDays: 7,
      nowMs: Date.now() + 14 * 86_400_000,
      listProcessCwds: activeList,
    });
    assert.equal(gcPlan.items[0]!.action, 'skip');
    assert.match(gcPlan.items[0]!.reason, /active process.*node\(99999\)/);

    // --force overrides active-process block
    const forced = buildWorktreePlan({
      command: 'archive',
      targetPath: wt,
      cwd: mainRepo,
      apply: true,
      force: true,
      listProcessCwds: activeList,
    });
    assert.equal(forced.items[0]!.action, 'archive');
    applyWorktreePlan(forced);
    assert.equal(existsSync(wt), false);
  } finally {
    cleanup();
  }
});
