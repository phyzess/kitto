import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export type ProjectKind = 'remote' | 'local' | 'dir';

export type ProjectIdentity = {
  key: string;
  kind: ProjectKind;
  root: string;
  commonDir: string | null;
  remote: string | null;
  normalizedRemote: string | null;
};

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hasGitEntry(dir: string): boolean {
  try {
    const entry = statSync(join(dir, '.git'));
    return entry.isFile() || entry.isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

export function canonicalLocation(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return resolve(path);
    throw error;
  }
}

export function cleanGitEnv(allowProtocol = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.LC_ALL = 'C';
  if (!allowProtocol) env.GIT_ALLOW_PROTOCOL = '';
  env.GIT_TERMINAL_PROMPT = '0';
  if (process.env.GIT_CONFIG_NOSYSTEM === '1') env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

export function runGit(
  dir: string,
  args: readonly string[],
  { allowProtocol = false, timeout = 30_000 }: { allowProtocol?: boolean; timeout?: number } = {},
): string | null {
  const result = spawnSync(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-C', dir, ...args],
    {
      env: cleanGitEnv(allowProtocol),
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  if (result.error || result.status !== 0) return null;
  return result.stdout.replace(/\r?\n$/u, '');
}

export function normalizeRemoteUrl(raw: string): string {
  let value = raw.trim();
  const schemeMatch = /^(?:ssh|https?):\/\//iu.exec(value);
  const hadScheme = schemeMatch !== null;
  if (schemeMatch) value = value.slice(schemeMatch[0].length);

  if (!value.startsWith('/') && !value.startsWith('./') && !value.startsWith('../')) {
    const slashIndex = value.indexOf('/');
    const authority = slashIndex === -1 ? value : value.slice(0, slashIndex);
    const atIndex = authority.lastIndexOf('@');
    if (atIndex !== -1) value = value.slice(atIndex + 1);

    if (!hadScheme) {
      const updatedSlash = value.indexOf('/');
      const preSlash = updatedSlash === -1 ? value : value.slice(0, updatedSlash);
      const colonIndex = preSlash.indexOf(':');
      if (colonIndex > 0 && !(colonIndex === 1 && /^[A-Za-z]$/u.test(preSlash[0]) && value[2] === '\\')) {
        const hostPart = value.slice(0, colonIndex);
        const pathPart = value.slice(colonIndex + 1).replace(/^\/+/u, '');
        value = pathPart.length > 0 ? `${hostPart}/${pathPart}` : hostPart;
      }
    }
  }

  const slashAfterHost = value.indexOf('/');
  if (slashAfterHost > 0) {
    value = `${value.slice(0, slashAfterHost).toLowerCase()}${value.slice(slashAfterHost)}`;
  } else if (slashAfterHost === -1 && !value.startsWith('/')) {
    value = value.toLowerCase();
  }

  value = value.replace(/\/+$/u, '');
  if (value.endsWith('.git')) value = value.slice(0, -4);
  value = value.replace(/\/+$/u, '');
  return value;
}

export function sanitizeSlug(value: string, fallback: string): string {
  const sanitized = value
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/\.{2,}/gu, '.')
    .replace(/-{2,}/gu, '-')
    .replace(/^[._-]+|[._-]+$/gu, '');
  const capped = sanitized.slice(0, 64).replace(/[._-]+$/u, '');
  return capped.length > 0 ? capped : fallback;
}

export function readGitRemote(dir: string): string | null {
  const origin = runGit(dir, ['config', '--get', 'remote.origin.url']);
  if (origin && origin.trim().length > 0) return origin.trim();

  const remotesRaw = runGit(dir, ['remote']);
  if (!remotesRaw) return null;
  for (const remoteName of remotesRaw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)) {
    const candidate = runGit(dir, ['config', '--get', `remote.${remoteName}.url`]);
    if (candidate && candidate.trim().length > 0) return candidate.trim();
  }
  return null;
}

const EPHEMERAL_WORKTREE_SEGMENT_RE = /^(?:swarm|kitto-(?:worktree|swarm))-[A-Za-z0-9._-]+$/u;

export function isEphemeralWorktreePath(dir: string): boolean {
  const normalized = resolve(dir).split('\\').join('/');
  return normalized.split('/').some((segment) => EPHEMERAL_WORKTREE_SEGMENT_RE.test(segment));
}

export function resolveProjectIdentity(dir: string): ProjectIdentity {
  const resolvedDir = resolve(dir);
  const baseDir = canonicalLocation(resolvedDir);
  const rawCommonDir = runGit(baseDir, ['rev-parse', '--git-common-dir']);
  if (rawCommonDir === null || rawCommonDir.length === 0) {
    if (isEphemeralWorktreePath(baseDir)) {
      return {
        key: '_unscoped',
        kind: 'dir',
        root: baseDir,
        commonDir: null,
        remote: null,
        normalizedRemote: null,
      };
    }
    const base = sanitizeSlug(basename(baseDir), 'dir');
    const hash = sha256(baseDir).slice(0, 12);
    return {
      key: `dir-${base}-${hash}`,
      kind: 'dir',
      root: baseDir,
      commonDir: null,
      remote: null,
      normalizedRemote: null,
    };
  }

  const commonDir = canonicalLocation(resolve(baseDir, rawCommonDir));
  const rawToplevel = runGit(baseDir, ['rev-parse', '--show-toplevel']);
  const toplevel = rawToplevel && rawToplevel.length > 0 ? canonicalLocation(resolve(baseDir, rawToplevel)) : null;
  const repoRoot = basename(commonDir) === '.git' ? canonicalLocation(dirname(commonDir)) : (toplevel ?? commonDir);

  const remote = readGitRemote(baseDir);
  if (remote !== null) {
    const normalized = normalizeRemoteUrl(remote);
    if (normalized.length > 0) {
      const slug = sanitizeSlug(normalized, 'repo');
      const hash = sha256(normalized).slice(0, 8);
      return {
        key: `${slug}-${hash}`,
        kind: 'remote',
        root: repoRoot,
        commonDir,
        remote,
        normalizedRemote: normalized,
      };
    }
  }

  const base = sanitizeSlug(basename(repoRoot), 'repo');
  const hash = sha256(repoRoot).slice(0, 12);
  return {
    key: `local-${base}-${hash}`,
    kind: 'local',
    root: repoRoot,
    commonDir,
    remote,
    normalizedRemote: null,
  };
}

export function resolveProjectKey(dir: string): string {
  return resolveProjectIdentity(dir).key;
}
