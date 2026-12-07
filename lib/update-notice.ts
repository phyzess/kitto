import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export function newerStable(candidate: string, current: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(candidate) || !/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(current)) return false;
  const a = candidate.split('.').map(Number),
    b = current.split(/[.-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return current.includes('-');
}

export interface GitHeadInfo {
  local: string;
  remote: string;
}

function defaultGitHeadCheck(source: string): GitHeadInfo | undefined {
  const runGit = (args: string[]): string | undefined => {
    const result = spawnSync('git', ['-C', source, ...args], { encoding: 'utf8', timeout: 2000 });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const local = runGit(['rev-parse', 'HEAD']);
  const branch = runGit(['symbolic-ref', '--short', 'HEAD']);
  if (!local || !branch) return undefined;
  const remote = runGit(['config', `branch.${branch}.remote`]);
  const ref = runGit(['config', `branch.${branch}.merge`]);
  if (!remote || !ref || remote === '.') return undefined;
  const line = runGit(['ls-remote', remote, ref]);
  const remoteHead = line?.split('\n')[0]?.split(/\s+/)[0];
  if (!remoteHead) return undefined;
  return { local, remote: remoteHead };
}

export async function updateNotice(
  home: string,
  {
    checkGit = defaultGitHeadCheck,
    now = Date.now(),
  }: { checkGit?: (source: string) => GitHeadInfo | undefined | Promise<GitHeadInfo | undefined>; now?: number } = {},
): Promise<string | undefined> {
  try {
    const path = join(home, 'update-check.json');
    let cache: { checkedAt?: number } = {};
    try {
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
      if (parsed !== null && typeof parsed === 'object') cache = parsed;
    } catch {}
    const checkedAt = cache.checkedAt;
    if (typeof checkedAt === 'number' && Number.isFinite(checkedAt) && now - checkedAt < 86_400_000 && now >= checkedAt) return;
    const state = JSON.parse(await readFile(join(home, 'state.json'), 'utf8')) as { source?: string };
    if (!state?.source) return;
    await mkdir(home, { recursive: true });
    await writeFile(path, JSON.stringify({ checkedAt: now }), { mode: 0o600 });
    const heads = await checkGit(state.source);
    if (!heads || heads.local === heads.remote) return;
    return `Kitto update available (${heads.local.slice(0, 7)} -> ${heads.remote.slice(0, 7)}). Run \`kitto update --apply\`.`;
  } catch {}
}
