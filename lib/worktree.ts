import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { sameLocation } from './paths.ts';

export type WorktreeSubcommand = 'status' | 'archive' | 'gc';
export type WorktreePlanAction = 'archive' | 'skip' | 'blocked';

export interface WorktreeEntry {
  path: string;
  mainRepo: string;
  branch: string;
  head: string;
  isMain: boolean;
  isCurrentCwd: boolean;
  dirtyCount: number;
  merged: boolean;
  pushed: boolean;
  lastCommitEpochSec: number;
  ageDays: number;
  safeToArchive: boolean;
  reason: string;
}

export interface ActiveWorktreeProcess {
  pid: number;
  command: string;
  cwd: string;
}

export interface WorktreeActionItem {
  path: string;
  mainRepo: string;
  branch: string;
  action: WorktreePlanAction;
  reason: string;
  deleteBranch: boolean;
  force: boolean;
  isCurrentCwd: boolean;
  activeProcesses?: ActiveWorktreeProcess[];
}

export interface WorktreePlan {
  command: WorktreeSubcommand;
  mainRepo: string;
  cwd: string;
  apply: boolean;
  entries: WorktreeEntry[];
  items: WorktreeActionItem[];
}

export interface WorktreeApplyResult {
  archived: string[];
  deletedBranches: string[];
  skipped: string[];
  blocked: string[];
}

export interface WorktreeOptions {
  command: WorktreeSubcommand;
  targetPath?: string;
  repoPath?: string;
  cwd?: string;
  apply?: boolean;
  force?: boolean;
  deleteBranch?: boolean;
  ageDays?: number;
  nowMs?: number;
  listProcessCwds?: () => ActiveWorktreeProcess[];
}

const HELP = `kitto worktree — inspect, safely archive, and garbage-collect Git worktrees

  kitto worktree status [--repo PATH] [--json]
      List linked worktrees for the current (or specified) repository with safety status.

  kitto worktree archive [PATH] [--apply] [--force] [--delete-branch] [--json]
      Preview (default) or safely archive the current linked worktree (or PATH).
      Blocks when dirty or unpushed/unmerged unless --force is passed.
      Keeps the local branch ref by default; --delete-branch deletes it only when merged.

  kitto worktree gc [--repo PATH] [--age N] [--apply] [--json]
      Preview (default) or remove linked worktrees that are merged into the default branch,
      clean, inactive for at least N days (default 7), and not the active CWD.
`;

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return resolve(p);
    throw error;
  }
}

export function isInsideLocation(child: string, parent: string): boolean {
  const rel = relative(canonicalPath(parent), canonicalPath(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function parseLsofCwdOutput(raw: string): ActiveWorktreeProcess[] {
  const results: ActiveWorktreeProcess[] = [];
  let pid = 0;
  let command = '';
  let isCwd = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') {
      pid = Number.parseInt(value, 10) || 0;
      command = '';
      isCwd = false;
    } else if (tag === 'c') {
      command = value;
    } else if (tag === 'f') {
      isCwd = value === 'cwd';
    } else if (tag === 'n' && isCwd && pid > 0 && value) {
      results.push({ pid, command: command || 'process', cwd: value });
      isCwd = false;
    }
  }
  return results;
}

function ancestorPids(startPid: number): Set<number> {
  const pids = new Set<number>([startPid]);
  if (process.ppid > 0) pids.add(process.ppid);
  if (process.platform === 'win32') return pids;
  let current = process.ppid;
  for (let depth = 0; depth < 16 && current > 1; depth += 1) {
    try {
      const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(current)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1_000,
      }).trim();
      const parent = Number.parseInt(out, 10);
      if (!Number.isFinite(parent) || parent <= 1 || pids.has(parent)) break;
      pids.add(parent);
      current = parent;
    } catch {
      break;
    }
  }
  return pids;
}

export function listActiveProcessCwds(excludePids: ReadonlySet<number> = ancestorPids(process.pid)): ActiveWorktreeProcess[] {
  if (process.platform === 'win32') return [];
  const args = ['-n', '-P', '-a', '-d', 'cwd', '-F', 'pcn'];
  if (typeof process.getuid === 'function') args.unshift('-u', String(process.getuid()));
  try {
    const out = execFileSync('lsof', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    });
    return parseLsofCwdOutput(out).filter((proc) => !excludePids.has(proc.pid));
  } catch {
    return [];
  }
}

function formatActiveProcessList(procs: readonly ActiveWorktreeProcess[]): string {
  return procs
    .slice(0, 3)
    .map((p) => `${p.command}(${p.pid})`)
    .join(', ');
}

function git(cwd: string, args: string[], allowFail = false): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }).trim();
  } catch (error) {
    if (allowFail) return '';
    const err = error as { stderr?: Buffer | string; message?: string };
    const detail = err.stderr?.toString().trim() || err.message || 'unknown git error';
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

interface RawWorktree {
  path: string;
  head: string;
  branch: string;
  bare: boolean;
}

export function parseWorktreePorcelain(raw: string): RawWorktree[] {
  const result: RawWorktree[] = [];
  let current: RawWorktree | null = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current && !current.bare) result.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current && !current.bare) result.push(current);
      current = { path: line.slice('worktree '.length).trim(), head: '', branch: '', bare: false };
    } else if (current) {
      if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch '))
        current.branch = line
          .slice('branch '.length)
          .trim()
          .replace(/^refs\/heads\//, '');
      else if (line === 'bare') current.bare = true;
    }
  }
  if (current && !current.bare) result.push(current);
  return result;
}

function resolveDefaultBranchRef(mainRepo: string): string {
  const sym = git(mainRepo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], true);
  if (sym) return `refs/remotes/${sym}`;
  for (const candidate of ['refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']) {
    if (git(mainRepo, ['rev-parse', '--verify', candidate], true)) return candidate;
  }
  return '';
}

function isBranchMerged(mainRepo: string, branch: string, baseRef: string): boolean {
  if (!branch || !baseRef) return false;
  const list = git(mainRepo, ['branch', '--merged', baseRef], true);
  return list
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[*+]?\s*/, '').trim())
    .includes(branch.trim());
}

function isBranchPushed(wtPath: string, mainRepo: string, branch: string): boolean {
  if (!branch) return false;
  const upstream = git(wtPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], true);
  if (upstream) {
    return git(wtPath, ['rev-list', '--count', `${upstream}..HEAD`], true) === '0';
  }
  const originRef = `refs/remotes/origin/${branch}`;
  if (git(mainRepo, ['rev-parse', '--verify', originRef], true)) {
    return git(wtPath, ['rev-list', '--count', `${originRef}..HEAD`], true) === '0';
  }
  return false;
}

export function inspectWorktrees(repoOrCwd: string, cwd: string, nowMs = Date.now()): { mainRepo: string; entries: WorktreeEntry[] } {
  const top = git(repoOrCwd, ['rev-parse', '--show-toplevel'], true);
  if (!top) throw new Error(`Not inside a Git repository: ${repoOrCwd}`);

  const rawList = git(top, ['worktree', 'list', '--porcelain']);
  const parsed = parseWorktreePorcelain(rawList);
  if (!parsed.length) throw new Error(`Unable to list worktrees for: ${top}`);

  const mainRepo = canonicalPath(parsed[0]!.path);
  const baseRef = resolveDefaultBranchRef(mainRepo);

  const entries: WorktreeEntry[] = parsed.map((wt, index) => {
    const wtPath = canonicalPath(wt.path);
    const isMain = index === 0 || sameLocation(wtPath, mainRepo);
    const isCurrentCwd = isInsideLocation(cwd, wtPath);
    const exists = existsSync(wtPath);
    if (!exists) {
      return {
        path: wtPath,
        mainRepo,
        branch: wt.branch,
        head: wt.head,
        isMain,
        isCurrentCwd,
        dirtyCount: 0,
        merged: false,
        pushed: false,
        lastCommitEpochSec: 0,
        ageDays: 0,
        safeToArchive: false,
        reason: 'worktree directory missing on disk (run git worktree prune)',
      };
    }

    const dirtyRaw = git(wtPath, ['status', '--porcelain'], true);
    const dirtyCount = dirtyRaw ? dirtyRaw.split(/\r?\n/).filter(Boolean).length : 0;
    const merged = isMain ? false : isBranchMerged(mainRepo, wt.branch, baseRef);
    const pushed = isMain ? false : isBranchPushed(wtPath, mainRepo, wt.branch);
    const epochRaw = git(wtPath, ['log', '-1', '--format=%ct'], true);
    const lastCommitEpochSec = epochRaw ? Number(epochRaw) || 0 : 0;
    const ageDays = lastCommitEpochSec > 0 ? Math.max(0, Math.floor((nowMs - lastCommitEpochSec * 1000) / 86_400_000)) : 0;

    let safeToArchive = false;
    let reason = '';
    if (isMain) {
      reason = 'primary worktree (never archived)';
    } else if (dirtyCount > 0) {
      reason = `${dirtyCount} uncommitted or untracked change(s)`;
    } else if (merged) {
      safeToArchive = true;
      reason = 'merged into default branch and clean';
    } else if (pushed) {
      safeToArchive = true;
      reason = 'pushed to remote and clean';
    } else {
      reason = wt.branch ? `branch ${wt.branch} has unpushed commits or is not merged` : 'detached HEAD is not merged';
    }

    return {
      path: wtPath,
      mainRepo,
      branch: wt.branch,
      head: wt.head,
      isMain,
      isCurrentCwd,
      dirtyCount,
      merged,
      pushed,
      lastCommitEpochSec,
      ageDays,
      safeToArchive,
      reason,
    };
  });

  return { mainRepo, entries };
}

export function buildWorktreePlan(options: WorktreeOptions): WorktreePlan {
  const cwd = canonicalPath(options.cwd ?? process.cwd());
  const apply = Boolean(options.apply);
  const force = Boolean(options.force);
  const deleteBranch = Boolean(options.deleteBranch);
  const ageDays = options.ageDays ?? 7;
  const probeDir = options.targetPath ? canonicalPath(options.targetPath) : options.repoPath ? canonicalPath(options.repoPath) : cwd;

  const { mainRepo, entries } = inspectWorktrees(probeDir, cwd, options.nowMs);
  const items: WorktreeActionItem[] = [];
  const activeProcessCwds =
    options.command === 'archive' || options.command === 'gc' ? (options.listProcessCwds ?? listActiveProcessCwds)() : [];
  const activeProcessesIn = (wtPath: string): ActiveWorktreeProcess[] =>
    activeProcessCwds.filter((proc) => isInsideLocation(proc.cwd, wtPath));

  if (options.command === 'archive') {
    const target = options.targetPath
      ? entries.find((e) => sameLocation(e.path, options.targetPath!))
      : entries.find((e) => !e.isMain && e.isCurrentCwd);

    if (!target) {
      throw new Error(
        options.targetPath
          ? `Worktree not registered in ${mainRepo}: ${options.targetPath}`
          : `Current directory is not inside a linked worktree (${cwd}). Pass a worktree path or run inside a linked worktree.`,
      );
    }
    if (target.isMain) {
      throw new Error(`Refusing to archive the primary worktree: ${target.path}`);
    }

    const activeProcesses = activeProcessesIn(target.path);
    const blockedByProcess = activeProcesses.length > 0;
    const baseSafe = target.safeToArchive && !blockedByProcess;
    const baseReason = blockedByProcess
      ? `active process(es) using worktree CWD: ${formatActiveProcessList(activeProcesses)}`
      : target.reason;
    const canArchive = baseSafe || force;
    items.push({
      path: target.path,
      mainRepo: target.mainRepo,
      branch: target.branch,
      action: canArchive ? 'archive' : 'blocked',
      reason: baseSafe ? baseReason : force ? `forced (${baseReason})` : baseReason,
      deleteBranch: Boolean(deleteBranch && target.merged && target.branch),
      force,
      isCurrentCwd: target.isCurrentCwd,
      ...(activeProcesses.length > 0 ? { activeProcesses } : {}),
    });
  } else if (options.command === 'gc') {
    for (const entry of entries) {
      if (entry.isMain) continue;
      if (entry.isCurrentCwd) {
        items.push({
          path: entry.path,
          mainRepo: entry.mainRepo,
          branch: entry.branch,
          action: 'skip',
          reason: 'active CWD',
          deleteBranch: false,
          force: false,
          isCurrentCwd: true,
        });
        continue;
      }
      const activeProcesses = activeProcessesIn(entry.path);
      if (activeProcesses.length > 0) {
        items.push({
          path: entry.path,
          mainRepo: entry.mainRepo,
          branch: entry.branch,
          action: 'skip',
          reason: `active process(es) using worktree CWD: ${formatActiveProcessList(activeProcesses)}`,
          deleteBranch: false,
          force: false,
          isCurrentCwd: false,
          activeProcesses,
        });
        continue;
      }
      const oldEnough = ageDays <= 0 || (entry.lastCommitEpochSec > 0 && entry.ageDays >= ageDays);
      if (entry.merged && entry.dirtyCount === 0 && oldEnough) {
        items.push({
          path: entry.path,
          mainRepo: entry.mainRepo,
          branch: entry.branch,
          action: 'archive',
          reason: `merged, clean, ${entry.ageDays}d old`,
          deleteBranch: Boolean(deleteBranch && entry.branch),
          force: false,
          isCurrentCwd: false,
        });
      } else {
        const skipReason = !entry.merged
          ? 'not merged into default branch'
          : entry.dirtyCount > 0
            ? `${entry.dirtyCount} uncommitted change(s)`
            : `recent (${entry.ageDays}d < ${ageDays}d)`;
        items.push({
          path: entry.path,
          mainRepo: entry.mainRepo,
          branch: entry.branch,
          action: 'skip',
          reason: skipReason,
          deleteBranch: false,
          force: false,
          isCurrentCwd: false,
        });
      }
    }
  }

  return { command: options.command, mainRepo, cwd, apply, entries, items };
}

export function applyWorktreePlan(plan: WorktreePlan): WorktreeApplyResult {
  const result: WorktreeApplyResult = { archived: [], deletedBranches: [], skipped: [], blocked: [] };
  for (const item of plan.items) {
    if (item.action === 'blocked') {
      result.blocked.push(item.path);
      continue;
    }
    if (item.action !== 'archive') {
      result.skipped.push(item.path);
      continue;
    }
    const removeArgs = ['worktree', 'remove'];
    if (item.force) removeArgs.push('--force');
    removeArgs.push(item.path);
    git(item.mainRepo, removeArgs);
    result.archived.push(item.path);
    if (item.deleteBranch && item.branch) {
      git(item.mainRepo, ['branch', '-d', item.branch], true);
      result.deletedBranches.push(item.branch);
    }
  }
  return result;
}

export function formatWorktreePlan(plan: WorktreePlan): string {
  const lines: string[] = [];
  if (plan.command === 'status') {
    lines.push(`Kitto worktree status (${plan.mainRepo}):`);
    const linked = plan.entries.filter((e) => !e.isMain);
    if (!linked.length) {
      lines.push('  (no linked worktrees)');
      return lines.join('\n');
    }
    for (const e of linked) {
      const marker = e.safeToArchive ? 'safe' : 'keep';
      const cwdTag = e.isCurrentCwd ? ' [cwd]' : '';
      lines.push(`  [${marker}] ${e.path} (${e.branch || 'detached'}, ${e.ageDays}d)${cwdTag} — ${e.reason}`);
    }
    return lines.join('\n');
  }

  const mode = plan.apply ? 'apply' : 'preview';
  lines.push(`Kitto worktree ${plan.command} (${mode}):`);
  if (!plan.items.length) {
    lines.push('  (no linked worktrees)');
    return lines.join('\n');
  }
  for (const item of plan.items) {
    const branchNote = item.deleteBranch ? ` + delete branch ${item.branch}` : '';
    lines.push(`  [${item.action}] ${item.path} (${item.branch || 'detached'})${branchNote} — ${item.reason}`);
  }
  if (!plan.apply && plan.items.some((i) => i.action === 'archive')) {
    lines.push('Re-run with --apply to execute.');
  }
  return lines.join('\n');
}

function readFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const next = args[idx + 1];
  if (!next || next.startsWith('-')) throw new Error(`${flag} requires a value.`);
  return next;
}

export async function worktreeCommand(
  args: string[],
  io: { log?: (line: string) => void; cwd?: string; nowMs?: number } = {},
): Promise<number> {
  const log = io.log ?? console.log;
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h') {
    log(HELP.trimEnd());
    return 0;
  }
  if (sub !== 'status' && sub !== 'archive' && sub !== 'gc') {
    throw new Error(`Unknown worktree subcommand: ${sub}. Use kitto worktree --help.`);
  }
  const rest = args.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) {
    log(HELP.trimEnd());
    return 0;
  }

  const json = rest.includes('--json');
  const apply = rest.includes('--apply');
  const force = rest.includes('--force');
  const deleteBranch = rest.includes('--delete-branch');
  const repoPath = readFlagValue(rest, '--repo');
  const ageRaw = readFlagValue(rest, '--age');
  const ageDays = ageRaw !== undefined ? Math.max(0, Number.parseInt(ageRaw, 10)) : 7;
  if (ageRaw !== undefined && Number.isNaN(ageDays)) throw new Error(`Invalid --age value: ${ageRaw}`);

  const valueFlags = new Set(['--repo', '--age']);
  let targetPath: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (valueFlags.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith('-')) continue;
    if (!targetPath) targetPath = token;
  }

  const plan = buildWorktreePlan({
    command: sub,
    targetPath: sub === 'archive' ? targetPath : undefined,
    repoPath,
    cwd: io.cwd,
    apply,
    force,
    deleteBranch,
    ageDays,
    nowMs: io.nowMs,
  });

  const applied = apply && (sub === 'archive' || sub === 'gc') ? applyWorktreePlan(plan) : null;
  if (json) {
    log(JSON.stringify({ ...plan, ...(applied ? { result: applied } : {}) }, null, 2));
  } else {
    log(formatWorktreePlan(plan));
  }

  if (plan.items.some((i) => i.action === 'blocked')) {
    process.exitCode = 1;
    return 1;
  }
  return 0;
}
