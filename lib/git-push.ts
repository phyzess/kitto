import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export interface GitPorcelainStatus {
  staged: string[];
  unstaged: string[];
  untracked: string[];
}

export interface AheadBehind {
  behind: number;
  ahead: number;
}

export type PushErrorKind = 'ssh_auth' | 'network' | 'pre_receive' | 'non_fast_forward' | 'pre_push_hook' | 'rebase_conflict' | 'unknown';

export interface PushErrorClassification {
  kind: PushErrorKind;
  hint: string;
}

export type GitPushOutcomeStatus = 'pushed' | 'up-to-date' | 'blocked' | 'failed';

export interface GitPushOptions {
  repo?: string;
  remote?: string;
  commitMessage?: string;
  passthroughArgs?: string[];
  onInfo?: (line: string) => void;
}

export interface GitPushResult {
  status: GitPushOutcomeStatus;
  exitCode: 0 | 1 | 2;
  repo: string;
  remote: string;
  branch: string;
  hasUpstream: boolean;
  upstreamSet: boolean;
  committed: boolean;
  rebased: boolean;
  ahead: number;
  behind: number;
  untracked: string[];
  dirty: string[];
  pushArgs: string[];
  message: string;
  errorKind?: PushErrorKind;
  hint?: string;
  stdout?: string;
  stderr?: string;
}

/** Parse `git status --porcelain` output (XY columns; `??` is untracked). */
export function parsePorcelain(out: string): GitPorcelainStatus {
  const status: GitPorcelainStatus = { staged: [], unstaged: [], untracked: [] };
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    const x = line[0];
    const y = line[1];
    const file = line.slice(3);
    if (x === '?' && y === '?') {
      status.untracked.push(file);
      continue;
    }
    if (x !== ' ' && x !== '?') status.staged.push(file);
    if (y !== ' ' && y !== '?') status.unstaged.push(file);
  }
  return status;
}

/** Parse `git rev-list --left-right --count <upstream>...HEAD` (left = behind, right = ahead). */
export function parseAheadBehind(out: string): AheadBehind {
  const [left = '0', right = '0'] = out.trim().split(/\s+/);
  return { behind: Number(left) || 0, ahead: Number(right) || 0 };
}

/** Classify push failure stderr/stdout into an actionable hint; returns null if unrecognized. */
export function classifyPushError(output: string): PushErrorClassification | null {
  if (/Permission denied \(publickey\)/i.test(output)) {
    return {
      kind: 'ssh_auth',
      hint: 'SSH key is not loaded or not accepted by the remote: run `ssh-add` (on macOS: `ssh-add --apple-use-keychain`) and verify your public key is registered with your Git host.',
    };
  }
  if (/Could not resolve host|Connection timed out|Connection refused/i.test(output)) {
    return {
      kind: 'network',
      hint: 'Network unreachable: check your connection, VPN, or proxy settings and retry.',
    };
  }
  if (/pre-receive hook declined/i.test(output)) {
    return {
      kind: 'pre_receive',
      hint: 'Remote rejected the push (pre-receive hook): inspect the remote message (often branch protection or file size limits).',
    };
  }
  if (/non-fast-forward|failed to push some refs|fetch first/i.test(output)) {
    return {
      kind: 'non_fast_forward',
      hint: 'Remote has newer commits: run `git pull --rebase` and retry; only use `--force-with-lease` when overwriting intentionally (avoid bare `--force`).',
    };
  }
  if (/husky|pre-push hook/i.test(output)) {
    return {
      kind: 'pre_push_hook',
      hint: 'A pre-push hook failed: fix the reported check failures first; only pass `--no-verify` if you are certain it is safe to skip.',
    };
  }
  return null;
}

function runGit(repo: string, args: string[], allowFailure = false): string {
  try {
    return execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
  } catch (error) {
    if (allowFailure) return '';
    throw error;
  }
}

function summarizeFiles(files: string[]): string {
  const head = files.slice(0, 3).join(', ');
  return files.length > 3 ? `${head} ...` : head;
}

function hasForceFlag(args: string[]): boolean {
  return args.some((a) => a === '--force' || a === '-f' || a === '--force-with-lease' || a.startsWith('--force-with-lease='));
}

function hasUpstreamFlag(args: string[]): boolean {
  return args.some((a) => a === '-u' || a === '--set-upstream');
}

export function runGitPush(options: GitPushOptions = {}): GitPushResult {
  const repo = resolve(options.repo ?? process.cwd());
  const remote = options.remote ?? 'origin';
  const passthrough = options.passthroughArgs ?? [];
  const info = options.onInfo ?? (() => {});

  const baseResult: Omit<GitPushResult, 'status' | 'exitCode' | 'message'> = {
    repo,
    remote,
    branch: '',
    hasUpstream: false,
    upstreamSet: false,
    committed: false,
    rebased: false,
    ahead: 0,
    behind: 0,
    untracked: [],
    dirty: [],
    pushArgs: [],
  };

  if (!existsSync(repo)) {
    return {
      ...baseResult,
      status: 'blocked',
      exitCode: 2,
      message: `Repository path does not exist: ${repo}`,
    };
  }

  const inside = runGit(repo, ['rev-parse', '--is-inside-work-tree'], true).trim();
  if (inside !== 'true') {
    return {
      ...baseResult,
      status: 'blocked',
      exitCode: 2,
      message: `Not inside a Git repository or worktree: ${repo}`,
    };
  }

  const branch = runGit(repo, ['branch', '--show-current'], true).trim();
  if (!branch) {
    return {
      ...baseResult,
      status: 'blocked',
      exitCode: 2,
      message: 'Detached HEAD: no branch to push. Create a branch first with `git switch -c <branch>`.',
    };
  }
  baseResult.branch = branch;

  const porcelain = parsePorcelain(runGit(repo, ['status', '--porcelain'], true));
  baseResult.untracked = porcelain.untracked;
  if (porcelain.untracked.length > 0) {
    info(`Untracked files will not be pushed (${porcelain.untracked.length}): ${summarizeFiles(porcelain.untracked)}`);
  }

  const dirty = Array.from(new Set([...porcelain.staged, ...porcelain.unstaged]));
  baseResult.dirty = dirty;
  if (dirty.length > 0 && !options.commitMessage) {
    return {
      ...baseResult,
      status: 'blocked',
      exitCode: 2,
      message:
        `${dirty.length} modified file(s) are uncommitted (${summarizeFiles(dirty)}). ` +
        `\`git push\` will not include them (which often looks like a misleading "Everything up-to-date"). ` +
        `Commit your changes first, or re-run with \`--commit "<msg>"\`.`,
    };
  }

  if (dirty.length > 0 && options.commitMessage) {
    runGit(repo, ['add', '-u']);
    runGit(repo, ['commit', '-m', options.commitMessage]);
    baseResult.committed = true;
    info(`Committed tracked changes: ${options.commitMessage}`);
  }

  const upstream = runGit(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], true).trim();
  const hasUpstream = upstream !== '';
  baseResult.hasUpstream = hasUpstream;

  if (hasUpstream) {
    const fetchResult = spawnSync('git', ['-C', repo, 'fetch', remote, '--quiet'], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 120_000,
    });
    if (fetchResult.status !== 0) {
      info(`Could not fetch ${remote} (possibly offline); continuing with local upstream view.`);
    }

    const { behind, ahead } = parseAheadBehind(runGit(repo, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], true));
    baseResult.behind = behind;
    baseResult.ahead = ahead;

    if (behind > 0 && !hasForceFlag(passthrough)) {
      info(`Branch is behind upstream by ${behind} commit(s); rebasing onto upstream (working tree is clean).`);
      const rebaseResult = spawnSync('git', ['-C', repo, 'pull', '--rebase'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120_000,
      });
      if (rebaseResult.status !== 0) {
        return {
          ...baseResult,
          status: 'failed',
          exitCode: 1,
          errorKind: 'rebase_conflict',
          hint: 'Rebase onto upstream failed: resolve conflicts and run `git rebase --continue`, or abort with `git rebase --abort`.',
          stdout: rebaseResult.stdout?.trimEnd() || undefined,
          stderr: rebaseResult.stderr?.trimEnd() || undefined,
          message: `Failed to rebase ${branch} onto upstream before push.`,
        };
      }
      baseResult.rebased = true;
    }

    if (ahead === 0 && behind === 0 && !baseResult.committed) {
      return {
        ...baseResult,
        status: 'up-to-date',
        exitCode: 0,
        message: `Remote branch ${branch} is already up-to-date — nothing to push.`,
      };
    }
  }

  const autoSetUpstream = !hasUpstream && !hasUpstreamFlag(passthrough);
  const pushArgs = [...passthrough, ...(autoSetUpstream ? ['--set-upstream', remote, branch] : [])];
  baseResult.pushArgs = pushArgs;

  info(`Running: git push ${pushArgs.join(' ')} (pre-push hooks may take a moment)`.trim());
  const pushResult = spawnSync('git', ['-C', repo, 'push', ...pushArgs], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 600_000,
  });

  const stdout = pushResult.stdout?.trimEnd() || undefined;
  const stderr = pushResult.stderr?.trimEnd() || undefined;

  if (pushResult.status !== 0) {
    const classified = classifyPushError(`${stderr ?? ''}\n${stdout ?? ''}`);
    return {
      ...baseResult,
      status: 'failed',
      exitCode: 1,
      errorKind: classified?.kind ?? 'unknown',
      hint: classified?.hint,
      stdout,
      stderr,
      message: classified ? `Push failed. ${classified.hint}` : `Push failed (exit ${pushResult.status ?? 1}).`,
    };
  }

  return {
    ...baseResult,
    status: 'pushed',
    exitCode: 0,
    upstreamSet: autoSetUpstream,
    stdout,
    stderr,
    message: `Pushed ${branch} to ${remote}.`,
  };
}

export function formatGitPushResult(result: GitPushResult): string {
  const lines: string[] = [];
  if (result.stdout) lines.push(result.stdout);
  if (result.stderr && result.status !== 'pushed') lines.push(result.stderr);
  const prefix = result.status === 'pushed' || result.status === 'up-to-date' ? 'ok' : result.status;
  lines.push(`[${prefix}] ${result.message}`);
  return lines.join('\n');
}
