import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export interface LockReport {
  file: string;
  bytes: number;
  ageSeconds: number;
  /** PIDs holding the file open. */
  holders: number[];
  /** PIDs of git processes whose working directory is inside the worktree. */
  gitPids: number[];
  verdict: 'stale' | 'live';
  /** Evidence summary explaining why the lock is stale or live. */
  reason: string;
}

export type LockGuardPlanAction = 'remove' | 'keep';

export interface LockGuardPlanItem {
  file: string;
  relativePath: string;
  action: LockGuardPlanAction;
  verdict: 'stale' | 'live';
  reason: string;
}

export interface LockGuardOptions {
  repo?: string;
  maxAgeSeconds?: number;
  apply?: boolean;
  nowMs?: number;
}

export interface LockGuardPlan {
  repo: string;
  gitDir: string;
  maxAgeSeconds: number;
  apply: boolean;
  reports: LockReport[];
  items: LockGuardPlanItem[];
}

export interface LockGuardApplyResult {
  removed: string[];
  kept: string[];
  errors: Array<{ file: string; message: string }>;
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return resolve(p);
    return resolve(p);
  }
}

function isInsideLocation(child: string, parent: string): boolean {
  if (!child || !parent) return false;
  const rel = relative(canonicalPath(parent), canonicalPath(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function runCommand(command: string, args: string[], cwd: string): string {
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
  } catch {
    return '';
  }
}

/** PIDs holding a file open; empty means no process has an open handle. */
export function holdersOf(file: string): number[] {
  const out = runCommand('lsof', ['-t', '--', file], dirname(file));
  return out
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function cwdOf(pid: number): string {
  const out = runCommand('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], process.cwd());
  const line = out.split('\n').find((entry) => entry.startsWith('n'));
  return line ? line.slice(1) : '';
}

/**
 * Git processes whose working directory is inside `repo`.
 *
 * Uses canonical path containment so symlinked paths (e.g. `/tmp` -> `/private/tmp`
 * on macOS) match reliably and a lock held by an active git process is never misclassified.
 */
export function gitPidsIn(repo: string): number[] {
  const pids = runCommand('pgrep', ['-x', 'git'], process.cwd())
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
  const inside: number[] = [];
  for (const pid of pids) {
    const cwd = cwdOf(pid);
    if (cwd && isInsideLocation(cwd, repo)) inside.push(pid);
  }
  return inside;
}

/** Git directory of the worktree at `repo` (per-worktree for a linked checkout). */
export function gitDirOf(repo: string): string {
  const out = runCommand('git', ['-C', repo, 'rev-parse', '--absolute-git-dir'], repo).trim();
  return out || join(repo, '.git');
}

/** Find `*.lock` files inside a git dir, bounded to depth <= 3 (index, HEAD, refs). */
export function lockFiles(gitDir: string, depth = 3): string[] {
  const found: string[] = [];
  const walk = (dir: string, left: number): void => {
    if (left < 0) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, left - 1);
      else if (entry.name.endsWith('.lock')) found.push(full);
    }
  };
  walk(gitDir, depth);
  return found.toSorted();
}

/**
 * Evaluate a single lock file against four evidence-based conditions.
 * All four must hold for `verdict === 'stale'`:
 *   1. File size is 0 bytes (non-empty locks hold in-flight data).
 *   2. No process holds the file open (`lsof -t`).
 *   3. No `git` process has this worktree as its cwd.
 *   4. File mtime is at least `maxAgeSeconds` old.
 */
export function inspectLock(file: string, options: { repo: string; maxAgeSeconds: number; nowMs?: number }): LockReport {
  const stat = statSync(file);
  const nowMs = options.nowMs ?? Date.now();
  const ageSeconds = (nowMs - stat.mtimeMs) / 1000;
  const holders = holdersOf(file);
  const gitPids = gitPidsIn(options.repo);
  const base = { file, bytes: stat.size, ageSeconds, holders, gitPids };

  if (stat.size > 0) return { ...base, verdict: 'live', reason: 'lock file has content' };
  if (holders.length > 0) {
    return { ...base, verdict: 'live', reason: `held open by pid ${holders.join(', ')}` };
  }
  if (gitPids.length > 0) {
    return { ...base, verdict: 'live', reason: `git is running here (pid ${gitPids.join(', ')})` };
  }
  if (ageSeconds < options.maxAgeSeconds) {
    return {
      ...base,
      verdict: 'live',
      reason: `younger than ${options.maxAgeSeconds}s — may belong to an operation in flight`,
    };
  }
  return { ...base, verdict: 'stale', reason: 'empty, unheld, no git running here, and old' };
}

export function scanLocks(options: { repo: string; maxAgeSeconds: number; nowMs?: number }): LockReport[] {
  return lockFiles(gitDirOf(options.repo)).map((file) => inspectLock(file, options));
}

export function buildLockGuardPlan(options: LockGuardOptions = {}): LockGuardPlan {
  const repo = canonicalPath(options.repo ?? process.cwd());
  if (!existsSync(repo)) throw new Error(`Repository path does not exist: ${repo}`);
  const maxAgeSeconds = options.maxAgeSeconds ?? 60;
  if (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds < 0) {
    throw new Error(`Invalid --max-age value: ${String(options.maxAgeSeconds)}`);
  }
  const apply = Boolean(options.apply);
  const gitDir = gitDirOf(repo);
  const reports = lockFiles(gitDir).map((file) => inspectLock(file, { repo, maxAgeSeconds, nowMs: options.nowMs }));
  const items: LockGuardPlanItem[] = reports.map((report) => ({
    file: report.file,
    relativePath: isInsideLocation(report.file, repo) ? relative(canonicalPath(repo), canonicalPath(report.file)) : report.file,
    action: report.verdict === 'stale' ? 'remove' : 'keep',
    verdict: report.verdict,
    reason: report.reason,
  }));

  return { repo, gitDir, maxAgeSeconds, apply, reports, items };
}

export function applyLockGuardPlan(plan: LockGuardPlan): LockGuardApplyResult {
  const result: LockGuardApplyResult = { removed: [], kept: [], errors: [] };
  for (const item of plan.items) {
    if (item.action !== 'remove') {
      result.kept.push(item.file);
      continue;
    }
    try {
      unlinkSync(item.file);
      result.removed.push(item.file);
    } catch (error) {
      result.errors.push({ file: item.file, message: (error as Error).message });
    }
  }
  return result;
}

export function formatLockGuardPlan(plan: LockGuardPlan, applied?: LockGuardApplyResult | null): string {
  const mode = plan.apply ? 'apply' : 'preview';
  const lines = [`Kitto git lock-guard (${mode}): ${plan.repo}`];
  if (plan.items.length === 0) {
    lines.push('  no lock files — nothing to do');
    return lines.join('\n');
  }

  for (let i = 0; i < plan.items.length; i += 1) {
    const item = plan.items[i]!;
    const report = plan.reports[i]!;
    const tag = item.verdict === 'stale' ? 'STALE' : 'live ';
    lines.push(`  ${tag}  ${item.relativePath}  bytes=${report.bytes} age=${Math.round(report.ageSeconds)}s — ${item.reason}`);
    if (plan.apply && item.action === 'remove') {
      const failed = applied?.errors.find((e) => e.file === item.file);
      lines.push(failed ? `         error: ${failed.message}` : '         removed');
    }
  }

  const staleCount = plan.items.filter((i) => i.action === 'remove').length;
  if (staleCount === 0) {
    lines.push('  nothing stale: every lock has evidence of an active owner');
  } else if (plan.apply) {
    const removedCount = applied ? applied.removed.length : staleCount;
    lines.push(`  removed ${removedCount} stale lock(s)`);
  } else {
    lines.push(`  ${staleCount} stale lock(s) — re-run with --apply to remove`);
  }
  return lines.join('\n');
}
