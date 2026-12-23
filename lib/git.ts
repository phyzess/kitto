import { applyLockGuardPlan, buildLockGuardPlan, formatLockGuardPlan } from './git-lock-guard.ts';
import { formatGitPushResult, runGitPush } from './git-push.ts';

const HELP = `kitto git — safe Git push and stale lock-file utilities

  kitto git push [--repo PATH] [--remote NAME] [--commit MSG] [--json] [-- <git-push-args>...]
      Push the current branch with safety guardrails:
      - blocks when uncommitted tracked changes exist (unless --commit MSG is passed)
      - auto-sets upstream (--set-upstream <remote> <branch>) for new branches
      - fetches and rebases cleanly when behind upstream (unless a force flag is passed)
      - classifies common push errors (SSH, network, pre-receive, non-fast-forward, pre-push hook)
      Extra flags (e.g. --force-with-lease, --no-verify) are forwarded to git push.

  kitto git lock-guard [--repo PATH] [--max-age SECONDS] [--apply] [--json]
      Detect and (with --apply) remove provably stale .git/*.lock files.
      Preview-by-default. A lock is considered stale only when all four conditions hold:
      0 bytes, no open file handles, no git process in the worktree, and older than --max-age (default 60s).
`;

function readFlagValue(args: string[], index: number, flag: string): string {
  const next = args[index + 1];
  if (next === undefined || next === '') throw new Error(`${flag} requires a value.`);
  return next;
}

export async function gitCommand(
  args: string[],
  io: { log?: (line: string) => void; error?: (line: string) => void; cwd?: string; nowMs?: number } = {},
): Promise<number> {
  const log = io.log ?? console.log;
  const sub = args[0];

  if (!sub || sub === '--help' || sub === '-h') {
    log(HELP.trimEnd());
    return 0;
  }

  const rest = args.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) {
    log(HELP.trimEnd());
    return 0;
  }

  if (sub === 'push') {
    let repo = io.cwd;
    let remote = 'origin';
    let commitMessage: string | undefined;
    let json = false;
    const passthroughArgs: string[] = [];

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (token === '--') {
        passthroughArgs.push(...rest.slice(i + 1));
        break;
      }
      if (token === '--json') {
        json = true;
      } else if (token === '--repo') {
        repo = readFlagValue(rest, i, '--repo');
        i += 1;
      } else if (token === '--remote') {
        remote = readFlagValue(rest, i, '--remote');
        i += 1;
      } else if (token === '--commit') {
        commitMessage = readFlagValue(rest, i, '--commit');
        i += 1;
      } else {
        passthroughArgs.push(token);
      }
    }

    const result = runGitPush({
      repo,
      remote,
      commitMessage,
      passthroughArgs,
      onInfo: json ? undefined : (line) => log(line),
    });

    if (json) {
      log(JSON.stringify(result, null, 2));
    } else {
      log(formatGitPushResult(result));
    }

    if (result.exitCode !== 0) process.exitCode = result.exitCode;
    return result.exitCode;
  }

  if (sub === 'lock-guard') {
    let repo = io.cwd;
    let maxAgeSeconds = 60;
    let apply = false;
    let json = false;

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (token === '--apply') {
        apply = true;
      } else if (token === '--json') {
        json = true;
      } else if (token === '--repo') {
        repo = readFlagValue(rest, i, '--repo');
        i += 1;
      } else if (token === '--max-age') {
        const raw = readFlagValue(rest, i, '--max-age');
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid --max-age value: ${raw}`);
        maxAgeSeconds = parsed;
        i += 1;
      } else {
        throw new Error(`Unknown flag for kitto git lock-guard: ${token}`);
      }
    }

    const plan = buildLockGuardPlan({ repo, maxAgeSeconds, apply, nowMs: io.nowMs });
    const applied = apply ? applyLockGuardPlan(plan) : null;

    if (json) {
      log(JSON.stringify({ ...plan, ...(applied ? { result: applied } : {}) }, null, 2));
    } else {
      log(formatLockGuardPlan(plan, applied));
    }

    const hasStale = plan.items.some((item) => item.action === 'remove');
    const hasErrors = Boolean(applied && applied.errors.length > 0);
    if ((hasStale && !apply) || hasErrors) {
      process.exitCode = 1;
      return 1;
    }
    return 0;
  }

  throw new Error(`Unknown git subcommand: ${sub}. Use kitto git --help.`);
}
