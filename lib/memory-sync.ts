import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { kittoHome } from './kitto-home.ts';
import { locked } from './locks.ts';
import { canonicalJson } from './mcp-common.ts';
import { literalSecretsIn } from './mcp-credentials.ts';
import { sameLocation } from './paths.ts';
import { gitTimeoutMs } from './process.ts';
import { loadKittoState, saveKittoState, stateFile } from './state-io.ts';
import { CURRENT_SCHEMA, saveState } from './state-schema.ts';
import type { MemoryConfig, State } from '../types/kitto.d.ts';

export interface MemoryOptions {
  home?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface MemoryInitOptions extends MemoryOptions {
  dir?: string;
  repo?: string;
  branch?: string;
}

export interface MemorySyncOptions extends MemoryOptions {
  dir?: string;
  branch?: string;
}

export interface MemoryStatusOptions extends MemoryOptions {
  checkRemote?: boolean;
}

export interface MemoryResolveOptions extends MemoryOptions {
  dir?: string;
  keep?: 'local' | 'remote';
  all?: boolean;
  paths?: string[];
}

export interface MemoryResolveAction {
  kind: 'replace-with-remote' | 'remove-artifact';
  artifact: string;
  target?: string;
  detail: string;
}

export interface MemoryResolvePlan {
  home: string;
  vaultDir: string;
  vaultSource: 'flag' | 'env' | 'state' | 'default';
  keep: 'local' | 'remote';
  outstanding: string[];
  actions: MemoryResolveAction[];
}

export interface MemoryResolveResult {
  applied: boolean;
  plan: MemoryResolvePlan;
  resolved: string[];
  remaining: string[];
}

export interface MemoryInitAction {
  kind: 'create-dir' | 'clone-repo' | 'init-repo' | 'add-remote' | 'set-remote' | 'set-branch' | 'update-state';
  target: string;
  detail: string;
}

export interface MemoryInitPlan {
  home: string;
  vaultDir: string;
  vaultSource: 'flag' | 'env' | 'state' | 'default';
  repo?: string;
  branch?: string;
  nextMemory: MemoryConfig;
  actions: MemoryInitAction[];
}

export interface MemoryInitResult {
  applied: boolean;
  plan: MemoryInitPlan;
  memory: MemoryConfig;
}

export interface MemorySyncAction {
  kind: 'scan-secrets' | 'commit-local' | 'fetch-remote' | 'reconcile-remote' | 'push-remote';
  detail: string;
}

export interface MemorySyncPlan {
  home: string;
  vaultDir: string;
  vaultSource: 'flag' | 'env' | 'state' | 'default';
  branch: string;
  remoteName: string | null;
  remoteUrl: string | null;
  localHead: string | null;
  remoteHead: string | null;
  pendingFiles: string[];
  actions: MemorySyncAction[];
}

export interface MemorySyncResult {
  applied: boolean;
  plan: MemorySyncPlan;
  commit: string | null;
  mergedJsonlFiles: string[];
  conflicts: string[];
  pushed: boolean;
}

export interface MemoryStatus {
  home: string;
  vaultDir: string;
  vaultSource: 'env' | 'state' | 'default';
  exists: boolean;
  initialized: boolean;
  separationError: string | null;
  git: {
    repo: string | null;
    branch: string | null;
    head: string | null;
    dirty: boolean;
    conflicts: string[];
    ahead: number | null;
    behind: number | null;
  };
  projectKey: string | null;
}

const DEFAULT_BRANCH = 'main';
const CONFLICT_RE = /\.conflict-[^/]+$/;
const SECRET_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'PEM private key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'GitHub token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'OpenAI/Anthropic key', pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/ },
];

const MEMORY_USAGE = `Kitto private memory vault

  kitto memory init [--dir PATH] [--repo URL] [--branch NAME] [--check|--apply] [--json]
  kitto memory status [--check-remote] [--json]
  kitto memory sync [--check|--apply] [--json]
  kitto memory resolve [--keep local|remote] [--all | <path>...] [--check|--apply] [--json]
`;

const redactUrl = (url: string) => url.replace(/\/\/[^/@\s]+@/g, '//***@');

function safeRealpath(path: string): string {
  const abs = resolve(path);
  const parts: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    parts.unshift(basename(cur));
    cur = parent;
  }
  try {
    return join(realpathSync(cur), ...parts);
  } catch {
    return abs;
  }
}

export function normalizeRemoteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const scp = /^([^@\s/]+)@([^:\s/]+):(.+)$/.exec(trimmed);
  if (scp) {
    return `${scp[2].toLowerCase()}/${scp[3].replace(/^\/+/, '').replace(/\.git$/i, '')}`;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'file:') return safeRealpath(parsed.pathname);
    return `${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')}`;
  } catch {
    return safeRealpath(trimmed);
  }
}

const STRIPPED_GIT_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
];

const GIT_IDENTITY_ARGS = ['-c', 'user.name=Kitto', '-c', 'user.email=kitto@local'];

function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): { status: number; stdout: string; stderr: string } {
  const cleanEnv: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of STRIPPED_GIT_ENV) delete cleanEnv[key];
  const result = spawnSync('git', args, {
    cwd,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: gitTimeoutMs(args),
  });
  const stderr = (result.stderr ?? '').trim() || result.error?.message || '';
  return {
    status: result.status ?? 1,
    stdout: (result.stdout ?? '').trim(),
    stderr,
  };
}

function gitOrThrow(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const res = runGit(cwd, args, env);
  if (res.status !== 0) throw new Error(res.stderr || res.stdout || `git ${args.join(' ')} failed (exit ${res.status})`);
  return res.stdout;
}

function isGitRepo(dir: string, env: NodeJS.ProcessEnv): boolean {
  if (!existsSync(dir)) return false;
  return runGit(dir, ['rev-parse', '--is-inside-work-tree'], env).status === 0;
}

function resolveVault(
  state: State | null,
  options: { dir?: string; home: string; env: NodeJS.ProcessEnv },
): { vaultDir: string; vaultSource: 'flag' | 'env' | 'state' | 'default' } {
  if (options.dir) return { vaultDir: resolve(options.dir), vaultSource: 'flag' };
  const fromEnv = options.env.KITTO_MEMORY_DIR?.trim();
  if (fromEnv) return { vaultDir: resolve(fromEnv), vaultSource: 'env' };
  if (state?.memory?.dir) return { vaultDir: resolve(state.memory.dir), vaultSource: 'state' };
  return { vaultDir: join(options.home, 'memory-vault'), vaultSource: 'default' };
}

function isInsideOrSame(child: string, parent: string): boolean {
  if (sameLocation(child, parent)) return true;
  const a = safeRealpath(child);
  const b = safeRealpath(parent);
  return a.startsWith(b + '/');
}

function checkVaultSeparation(vaultDir: string, repoUrl: string | undefined, state: State | null, env: NodeJS.ProcessEnv): string | null {
  if (state?.source) {
    if (isInsideOrSame(vaultDir, state.source) || isInsideOrSame(state.source, vaultDir)) {
      return `Memory vault (${vaultDir}) must not overlap with Kitto config source (${state.source}).`;
    }
    const sourceRemote = isGitRepo(state.source, env) ? runGit(state.source, ['remote', 'get-url', 'origin'], env).stdout : '';
    const vaultRemote = repoUrl ?? (isGitRepo(vaultDir, env) ? runGit(vaultDir, ['remote', 'get-url', 'origin'], env).stdout : '');
    if (sourceRemote && vaultRemote && normalizeRemoteUrl(sourceRemote) === normalizeRemoteUrl(vaultRemote)) {
      return 'Memory vault remote must be separate from the Kitto config repository.';
    }
  }
  return null;
}

async function readStateOptional(home: string): Promise<State | null> {
  if (!existsSync(stateFile(home))) return null;
  try {
    return await loadKittoState(home, { dryRun: true });
  } catch {
    return null;
  }
}

export function mergeJsonlContents(localText: string, remoteText: string): string {
  const byKey = new Map<string, { line: string; ts: number }>();
  const rawOrder: string[] = [];
  const rawSeen = new Set<string>();
  for (const text of [remoteText, localText]) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (!rawSeen.has(line)) {
          rawSeen.add(line);
          rawOrder.push(line);
        }
        continue;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const key = typeof obj.id === 'string' && obj.id ? `id:${obj.id}` : `h:${canonicalJson(obj)}`;
        const rawTs = obj.updated_at ?? obj.created_at;
        const ts = typeof rawTs === 'string' ? Date.parse(rawTs) || 0 : 0;
        const existing = byKey.get(key);
        if (!existing || ts >= existing.ts) byKey.set(key, { line: JSON.stringify(obj), ts });
      } else {
        const canon = JSON.stringify(parsed);
        if (!rawSeen.has(canon)) {
          rawSeen.add(canon);
          rawOrder.push(canon);
        }
      }
    }
  }
  const lines = [...[...byKey.values()].map((item) => item.line), ...rawOrder];
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function assertNoSecretsInText(labelPath: string, text: string): void {
  for (const { label, pattern } of SECRET_PATTERNS) {
    if (pattern.test(text)) throw new Error(`Refusing to sync memory vault: detected ${label} in ${labelPath}.`);
  }
  if (extname(labelPath) === '.json') {
    try {
      const [secret] = literalSecretsIn(JSON.parse(text));
      if (secret) throw new Error(`Refusing to sync memory vault: detected ${secret.label} in ${labelPath} (${secret.path}).`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Refusing to sync')) throw error;
    }
  }
}

async function scanSecretsInVault(vaultDir: string, relPaths: string[]): Promise<void> {
  for (const rel of relPaths) {
    const full = join(vaultDir, rel);
    if (!existsSync(full) || !lstatSync(full).isFile()) continue;
    assertNoSecretsInText(rel, await readFile(full, 'utf8'));
  }
}

function scanCommitRangeSecrets(vaultDir: string, range: string, env: NodeJS.ProcessEnv): void {
  const revList = runGit(vaultDir, ['rev-list', range], env);
  if (revList.status !== 0 || !revList.stdout) return;
  for (const sha of revList.stdout.split('\n').filter(Boolean)) {
    const files = runGit(vaultDir, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '--diff-filter=AM', sha], env);
    if (files.status !== 0) continue;
    for (const rel of files.stdout.split('\n').filter(Boolean)) {
      const blob = runGit(vaultDir, ['show', `${sha}:${rel}`], env);
      if (blob.status === 0) assertNoSecretsInText(`${rel} (commit ${sha.slice(0, 7)})`, blob.stdout);
    }
  }
}

async function walkFiles(dir: string, prefix = ''): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await walkFiles(join(dir, entry.name), rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

export async function listVaultConflicts(vaultDir: string): Promise<string[]> {
  return (await walkFiles(vaultDir)).filter((rel) => CONFLICT_RE.test(rel));
}

function conflictTarget(artifact: string): string {
  return artifact.replace(CONFLICT_RE, '');
}

export async function planMemoryInit(options: MemoryInitOptions = {}): Promise<MemoryInitPlan> {
  const env = options.env ?? process.env;
  const home = options.home ?? kittoHome();
  const state = await readStateOptional(home);
  const { vaultDir, vaultSource } = resolveVault(state, { dir: options.dir, home, env });
  const branch = options.branch ?? state?.memory?.branch ?? DEFAULT_BRANCH;
  const repo = options.repo ?? state?.memory?.repo;
  const sepError = checkVaultSeparation(vaultDir, repo, state, env);
  if (sepError) throw new Error(sepError);

  const actions: MemoryInitAction[] = [];
  const exists = existsSync(vaultDir);
  const gitReady = exists && isGitRepo(vaultDir, env);
  if (!exists) {
    if (repo) actions.push({ kind: 'clone-repo', target: vaultDir, detail: `Clone ${redactUrl(repo)} into ${vaultDir}` });
    else {
      actions.push({ kind: 'create-dir', target: vaultDir, detail: `Create ${vaultDir}` });
      actions.push({ kind: 'init-repo', target: vaultDir, detail: `Initialize Git repository on branch ${branch}` });
    }
  } else if (!gitReady) {
    actions.push({ kind: 'init-repo', target: vaultDir, detail: `Initialize Git repository in ${vaultDir}` });
  }
  if (repo && (gitReady || !exists)) {
    const currentRemote = gitReady ? runGit(vaultDir, ['remote', 'get-url', 'origin'], env).stdout : '';
    if (gitReady && !currentRemote) actions.push({ kind: 'add-remote', target: vaultDir, detail: `Add origin ${redactUrl(repo)}` });
    else if (gitReady && normalizeRemoteUrl(currentRemote) !== normalizeRemoteUrl(repo)) {
      actions.push({ kind: 'set-remote', target: vaultDir, detail: `Update origin to ${redactUrl(repo)}` });
    }
  }
  const nextMemory: MemoryConfig = { dir: vaultDir, branch, ...(repo ? { repo } : {}) };
  if (JSON.stringify(state?.memory) !== JSON.stringify(nextMemory)) {
    actions.push({ kind: 'update-state', target: stateFile(home), detail: `Record memory vault in ${stateFile(home)}` });
  }
  return { home, vaultDir, vaultSource, repo, branch, nextMemory, actions };
}

export async function applyMemoryInit(plan: MemoryInitPlan, options: MemoryOptions = {}): Promise<MemoryInitResult> {
  const env = options.env ?? process.env;
  await locked(plan.home, async () => {
    for (const action of plan.actions) {
      if (action.kind === 'create-dir') await mkdir(plan.vaultDir, { recursive: true });
      else if (action.kind === 'clone-repo') {
        await mkdir(dirname(plan.vaultDir), { recursive: true });
        const hasHeads = runGit(dirname(plan.vaultDir), ['ls-remote', '--heads', '--', plan.repo!], env).stdout.length > 0;
        if (hasHeads) {
          gitOrThrow(dirname(plan.vaultDir), ['clone', '--branch', plan.branch ?? DEFAULT_BRANCH, '--', plan.repo!, plan.vaultDir], env);
        } else {
          await mkdir(plan.vaultDir, { recursive: true });
          gitOrThrow(plan.vaultDir, ['init', '-b', plan.branch ?? DEFAULT_BRANCH], env);
          gitOrThrow(plan.vaultDir, ['remote', 'add', 'origin', plan.repo!], env);
        }
      } else if (action.kind === 'init-repo') {
        await mkdir(plan.vaultDir, { recursive: true });
        gitOrThrow(plan.vaultDir, ['init', '-b', plan.branch ?? DEFAULT_BRANCH], env);
      } else if (action.kind === 'add-remote') {
        gitOrThrow(plan.vaultDir, ['remote', 'add', 'origin', plan.repo!], env);
      } else if (action.kind === 'set-remote') {
        gitOrThrow(plan.vaultDir, ['remote', 'set-url', 'origin', plan.repo!], env);
      } else if (action.kind === 'update-state') {
        const existing = await readStateOptional(plan.home);
        const next: State = existing
          ? { ...existing, memory: plan.nextMemory }
          : { schema: CURRENT_SCHEMA, source: '', agents: [], memory: plan.nextMemory };
        if (existing) await saveKittoState(plan.home, next);
        else await saveState(stateFile(plan.home), next);
      }
    }
  });
  return { applied: true, plan, memory: plan.nextMemory };
}

function pendingVaultFiles(vaultDir: string, env: NodeJS.ProcessEnv): string[] {
  const out = runGit(vaultDir, ['status', '--porcelain', '-uall'], env).stdout;
  if (!out) return [];
  return out
    .split('\n')
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .sort();
}

export async function planMemorySync(options: MemorySyncOptions = {}): Promise<MemorySyncPlan> {
  const env = options.env ?? process.env;
  const home = options.home ?? kittoHome();
  const state = await readStateOptional(home);
  const { vaultDir, vaultSource } = resolveVault(state, { dir: options.dir, home, env });
  if (!isGitRepo(vaultDir, env)) throw new Error(`Memory vault is not initialized at ${vaultDir}. Run kitto memory init --apply first.`);
  const sepError = checkVaultSeparation(vaultDir, undefined, state, env);
  if (sepError) throw new Error(sepError);

  const branch =
    options.branch ?? state?.memory?.branch ?? (runGit(vaultDir, ['symbolic-ref', '--short', 'HEAD'], env).stdout || DEFAULT_BRANCH);
  const remoteUrl = runGit(vaultDir, ['remote', 'get-url', 'origin'], env).stdout || null;
  const remoteName = remoteUrl ? 'origin' : null;
  const localHead = runGit(vaultDir, ['rev-parse', 'HEAD'], env).stdout || null;
  const remoteHead = remoteName ? runGit(vaultDir, ['rev-parse', `refs/remotes/${remoteName}/${branch}`], env).stdout || null : null;
  const pendingFiles = pendingVaultFiles(vaultDir, env);

  const actions: MemorySyncAction[] = [];
  if (pendingFiles.length) {
    actions.push({ kind: 'scan-secrets', detail: `Scan ${pendingFiles.length} changed file(s) for secrets` });
    actions.push({ kind: 'commit-local', detail: `Commit ${pendingFiles.length} local change(s)` });
  }
  if (remoteName) {
    actions.push({ kind: 'fetch-remote', detail: `Fetch ${remoteName}/${branch}` });
    actions.push({ kind: 'reconcile-remote', detail: `Reconcile ${branch} with ${remoteName}/${branch}` });
    actions.push({ kind: 'push-remote', detail: `Push ${branch} to ${redactUrl(remoteUrl!)}` });
  }
  return { home, vaultDir, vaultSource, branch, remoteName, remoteUrl, localHead, remoteHead, pendingFiles, actions };
}

export async function applyMemorySync(plan: MemorySyncPlan, options: MemoryOptions = {}): Promise<MemorySyncResult> {
  const env = options.env ?? process.env;
  const mergedJsonlFiles: string[] = [];
  const conflicts: string[] = [];
  let pushed = false;
  let commit: string | null = null;

  await locked(plan.home, async () => {
    const pending = pendingVaultFiles(plan.vaultDir, env);
    if (pending.length) {
      await scanSecretsInVault(plan.vaultDir, pending);
      gitOrThrow(plan.vaultDir, ['add', '-A'], env);
      gitOrThrow(plan.vaultDir, [...GIT_IDENTITY_ARGS, 'commit', '-m', `memory sync (${hostname()})`], env);
    }

    if (plan.remoteName) {
      const fetchRes = runGit(plan.vaultDir, ['fetch', plan.remoteName, plan.branch], env);
      const remoteRef = `refs/remotes/${plan.remoteName}/${plan.branch}`;
      const hasRemoteRef = fetchRes.status === 0 && runGit(plan.vaultDir, ['rev-parse', '--verify', remoteRef], env).status === 0;
      if (hasRemoteRef) {
        const localSha = runGit(plan.vaultDir, ['rev-parse', 'HEAD'], env).stdout;
        if (!localSha) {
          gitOrThrow(plan.vaultDir, ['checkout', '-B', plan.branch, remoteRef], env);
        } else {
          const mergeRes = runGit(plan.vaultDir, [...GIT_IDENTITY_ARGS, 'merge', '--no-edit', remoteRef], env);
          if (mergeRes.status !== 0) {
            const conflicted = runGit(plan.vaultDir, ['diff', '--name-only', '--diff-filter=U'], env).stdout.split('\n').filter(Boolean);
            if (!conflicted.length && runGit(plan.vaultDir, ['rev-parse', '--verify', 'MERGE_HEAD'], env).status !== 0) {
              throw new Error(mergeRes.stderr || mergeRes.stdout || 'git merge failed');
            }
            for (const rel of conflicted) {
              const localText = runGit(plan.vaultDir, ['show', `:2:${rel}`], env).stdout;
              const remoteText = runGit(plan.vaultDir, ['show', `:3:${rel}`], env).stdout;
              if (extname(rel) === '.jsonl') {
                await writeFile(join(plan.vaultDir, rel), mergeJsonlContents(localText, remoteText));
                gitOrThrow(plan.vaultDir, ['add', rel], env);
                mergedJsonlFiles.push(rel);
              } else {
                const artifact = `${rel}.conflict-${hostname().replace(/[^A-Za-z0-9_-]/g, '_')}`;
                await writeFile(join(plan.vaultDir, rel), `${localText}\n`);
                await writeFile(join(plan.vaultDir, artifact), `${remoteText}\n`);
                gitOrThrow(plan.vaultDir, ['add', rel, artifact], env);
                conflicts.push(artifact);
              }
            }
            gitOrThrow(plan.vaultDir, [...GIT_IDENTITY_ARGS, 'commit', '-m', `memory merge (${hostname()})`], env);
          }
        }
      }
      if (runGit(plan.vaultDir, ['rev-parse', 'HEAD'], env).status === 0) {
        scanCommitRangeSecrets(plan.vaultDir, hasRemoteRef ? `${remoteRef}..HEAD` : 'HEAD', env);
        gitOrThrow(plan.vaultDir, ['push', plan.remoteName, `HEAD:refs/heads/${plan.branch}`], env);
        pushed = true;
      }
    }
    commit = runGit(plan.vaultDir, ['rev-parse', 'HEAD'], env).stdout || null;
  });

  return { applied: true, plan, commit, mergedJsonlFiles, conflicts, pushed };
}

export async function planMemoryResolve(options: MemoryResolveOptions = {}): Promise<MemoryResolvePlan> {
  const env = options.env ?? process.env;
  const home = options.home ?? kittoHome();
  const state = await readStateOptional(home);
  const { vaultDir, vaultSource } = resolveVault(state, { dir: options.dir, home, env });
  const keep = options.keep ?? 'local';
  const outstanding = await listVaultConflicts(vaultDir);
  const selected = options.all ? outstanding : (options.paths ?? []).filter((p) => outstanding.includes(p));
  if (!options.all && (options.paths ?? []).some((p) => !outstanding.includes(p))) {
    throw new Error('Selected path is not an outstanding memory conflict artifact.');
  }
  const actions: MemoryResolveAction[] = [];
  for (const artifact of selected) {
    const target = conflictTarget(artifact);
    if (keep === 'remote') {
      actions.push({ kind: 'replace-with-remote', artifact, target, detail: `Replace ${target} with ${artifact}` });
    }
    actions.push({ kind: 'remove-artifact', artifact, detail: `Remove conflict artifact ${artifact}` });
  }
  return { home, vaultDir, vaultSource, keep, outstanding, actions };
}

export async function applyMemoryResolve(plan: MemoryResolvePlan): Promise<MemoryResolveResult> {
  const resolved: string[] = [];
  for (const action of plan.actions) {
    const src = join(plan.vaultDir, action.artifact);
    if (action.kind === 'replace-with-remote' && action.target) {
      await writeFile(join(plan.vaultDir, action.target), await readFile(src));
    } else if (action.kind === 'remove-artifact') {
      await rm(src, { force: true });
      resolved.push(action.artifact);
    }
  }
  return { applied: true, plan, resolved, remaining: await listVaultConflicts(plan.vaultDir) };
}

export async function memoryStatus(options: MemoryStatusOptions = {}): Promise<MemoryStatus> {
  const env = options.env ?? process.env;
  const home = options.home ?? kittoHome();
  const cwd = options.cwd ?? process.cwd();
  const state = await readStateOptional(home);
  const { vaultDir, vaultSource } = resolveVault(state, { home, env });
  const exists = existsSync(vaultDir);
  const initialized = exists && isGitRepo(vaultDir, env);
  const separationError = checkVaultSeparation(vaultDir, undefined, state, env);
  let repo: string | null = null;
  let branch: string | null = null;
  let head: string | null = null;
  let dirty = false;
  let conflicts: string[] = [];
  let ahead: number | null = null;
  let behind: number | null = null;
  if (initialized) {
    repo = runGit(vaultDir, ['remote', 'get-url', 'origin'], env).stdout || null;
    branch = runGit(vaultDir, ['symbolic-ref', '--short', 'HEAD'], env).stdout || null;
    head = runGit(vaultDir, ['rev-parse', 'HEAD'], env).stdout || null;
    dirty = pendingVaultFiles(vaultDir, env).length > 0;
    conflicts = await listVaultConflicts(vaultDir);
    if (options.checkRemote && repo && branch) runGit(vaultDir, ['fetch', 'origin', branch], env);
    if (repo && branch && head) {
      const counts = runGit(vaultDir, ['rev-list', '--left-right', '--count', `HEAD...refs/remotes/origin/${branch}`], env);
      if (counts.status === 0) {
        const [a, b] = counts.stdout.split(/\s+/).map(Number);
        if (Number.isFinite(a) && Number.isFinite(b)) {
          ahead = a;
          behind = b;
        }
      }
    }
  }
  const projectKey = createHash('sha256').update(safeRealpath(cwd)).digest('hex').slice(0, 12);
  return {
    home,
    vaultDir,
    vaultSource: vaultSource === 'flag' ? 'default' : vaultSource,
    exists,
    initialized,
    separationError,
    git: { repo: repo ? redactUrl(repo) : null, branch, head, dirty, conflicts, ahead, behind },
    projectKey,
  };
}

export function formatMemoryInitPlan(plan: MemoryInitPlan, apply: boolean): string[] {
  const prefix = apply ? '' : '[preview] ';
  return plan.actions.length
    ? plan.actions.map((action) => `${prefix}${action.detail}`)
    : [`${prefix}Memory vault already initialized at ${plan.vaultDir}.`];
}

export function formatMemorySyncPlan(plan: MemorySyncPlan, apply: boolean): string[] {
  const prefix = apply ? '' : '[preview] ';
  return plan.actions.length
    ? plan.actions.map((action) => `${prefix}${action.detail}`)
    : [`${prefix}Memory vault is clean at ${plan.vaultDir}.`];
}

export function formatMemoryResolvePlan(plan: MemoryResolvePlan, apply: boolean): string[] {
  const prefix = apply ? '' : '[preview] ';
  return plan.actions.length ? plan.actions.map((action) => `${prefix}${action.detail}`) : [`${prefix}No conflict artifacts selected.`];
}

export function formatMemoryStatus(status: MemoryStatus): string {
  const lines = [
    `Vault: ${status.vaultDir} (${status.vaultSource})`,
    `Initialized: ${status.initialized ? 'yes' : 'no'}`,
    `Branch: ${status.git.branch ?? '(none)'}`,
    `Head: ${status.git.head ? status.git.head.slice(0, 7) : '(unborn)'}`,
    `Dirty: ${status.git.dirty ? 'yes' : 'no'}`,
    `Conflicts: ${status.git.conflicts.length}`,
  ];
  if (status.git.repo) lines.push(`Remote: ${status.git.repo}`);
  if (status.separationError) lines.push(`Separation error: ${status.separationError}`);
  return lines.join('\n');
}

function parseFlags(args: string[], valueFlags: string[], boolFlags: string[], allowPositional = false) {
  const values: Record<string, string> = {};
  const bools: Record<string, boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (boolFlags.includes(arg)) bools[arg] = true;
    else if (valueFlags.includes(arg)) {
      const value = args[++i];
      if (value === undefined || value.startsWith('-')) throw new Error(`Missing value for ${arg}.`);
      values[arg] = value;
    } else if (allowPositional && !arg.startsWith('-')) positional.push(arg);
    else throw new Error(`Unknown memory option: ${arg}. Use kitto memory --help.`);
  }
  if (bools['--apply'] && bools['--check']) throw new Error('Choose either --check or --apply.');
  return { values, bools, positional };
}

export async function memoryCommand(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || rest.includes('--help') || rest.includes('-h')) {
    console.log(MEMORY_USAGE);
    return;
  }
  if (subcommand === 'init') {
    const { values, bools } = parseFlags(rest, ['--dir', '--repo', '--branch'], ['--apply', '--check', '--json']);
    const plan = await planMemoryInit({ dir: values['--dir'], repo: values['--repo'], branch: values['--branch'] });
    if (!bools['--apply']) {
      if (bools['--json']) console.log(JSON.stringify({ applied: false, plan }, null, 2));
      else for (const line of formatMemoryInitPlan(plan, false)) console.log(line);
      return;
    }
    const result = await applyMemoryInit(plan);
    if (bools['--json']) console.log(JSON.stringify(result, null, 2));
    else {
      for (const line of formatMemoryInitPlan(plan, true)) console.log(line);
      console.log(`Memory vault initialized at ${result.memory.dir}.`);
    }
    return;
  }
  if (subcommand === 'status') {
    const { bools } = parseFlags(rest, [], ['--json', '--check-remote']);
    const status = await memoryStatus({ checkRemote: Boolean(bools['--check-remote']) });
    console.log(bools['--json'] ? JSON.stringify(status, null, 2) : formatMemoryStatus(status));
    return;
  }
  if (subcommand === 'sync') {
    const { bools } = parseFlags(rest, [], ['--apply', '--check', '--json']);
    const plan = await planMemorySync();
    if (!bools['--apply']) {
      if (bools['--json']) console.log(JSON.stringify({ applied: false, plan }, null, 2));
      else for (const line of formatMemorySyncPlan(plan, false)) console.log(line);
      return;
    }
    const result = await applyMemorySync(plan);
    if (bools['--json']) console.log(JSON.stringify(result, null, 2));
    else {
      for (const line of formatMemorySyncPlan(plan, true)) console.log(line);
      if (result.mergedJsonlFiles.length) console.log(`Merged JSONL: ${result.mergedJsonlFiles.join(', ')}`);
      if (result.conflicts.length) console.log(`Conflict files preserved: ${result.conflicts.join(', ')}`);
      if (result.pushed) console.log(`Pushed ${plan.branch} to ${redactUrl(plan.remoteUrl ?? 'origin')}.`);
      else if (result.commit) console.log(`Vault at ${result.commit.slice(0, 7)}.`);
    }
    return;
  }
  if (subcommand === 'resolve') {
    const { values, bools, positional } = parseFlags(rest, ['--keep'], ['--apply', '--check', '--json', '--all'], true);
    const keep = values['--keep'] ?? 'local';
    if (keep !== 'local' && keep !== 'remote') throw new Error(`Invalid --keep value: ${keep}. Expected local or remote.`);
    const plan = await planMemoryResolve({ keep, all: Boolean(bools['--all']), paths: positional });
    if (!bools['--apply']) {
      if (bools['--json']) console.log(JSON.stringify({ applied: false, plan }, null, 2));
      else for (const line of formatMemoryResolvePlan(plan, false)) console.log(line);
      return;
    }
    const result = await applyMemoryResolve(plan);
    if (bools['--json']) console.log(JSON.stringify(result, null, 2));
    else {
      for (const line of formatMemoryResolvePlan(plan, true)) console.log(line);
      console.log(`Resolved ${result.resolved.length} artifact(s); ${result.remaining.length} remaining.`);
    }
    return;
  }
  throw new Error(`Unknown memory command: ${subcommand}. Use kitto memory --help.`);
}
