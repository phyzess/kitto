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
  vault?: string;
  repo?: string;
  branch?: string;
}

export interface MemorySyncOptions extends MemoryOptions {
  dir?: string;
  vault?: string;
  branch?: string;
}

export interface MemoryStatusOptions extends MemoryOptions {
  dir?: string;
  vault?: string;
  checkRemote?: boolean;
  now?: number;
}

export interface MemoryResolveOptions extends MemoryOptions {
  dir?: string;
  vault?: string;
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

export interface JsonlMergeResult {
  content: string;
  malformedCount: number;
  warnings: string[];
}

export interface MemorySyncResult {
  applied: boolean;
  plan: MemorySyncPlan;
  commit: string | null;
  mergedJsonlFiles: string[];
  malformedJsonlLines: number;
  warnings: string[];
  conflicts: string[];
  pushed: boolean;
}

export interface MemoryStatus {
  home: string;
  vaultDir: string;
  vaultSource: 'flag' | 'env' | 'state' | 'default';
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
    lastCommitAt: string | null;
    staleHours: number | null;
    stale: boolean;
  };
  projectKey: string | null;
}

export interface MemoryVaultSummary {
  initialized: boolean;
  dir: string;
  source: 'flag' | 'env' | 'state' | 'default';
  dirty: boolean;
  ahead: number | null;
  behind: number | null;
  conflicts: number;
  lastCommitAt: string | null;
  staleHours: number | null;
  stale: boolean;
  separationError?: string;
}

const VAULT_STALE_HOURS = 24;

const DEFAULT_BRANCH = 'main';
const CONFLICT_RE = /\.conflict-[^/]+$/;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const URL_USERINFO_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s:@]+:[^/?#\s@]+@/;

const MEMORY_USAGE = `Kitto private memory vault

  kitto memory init [--dir|--vault PATH] [--repo URL] [--branch NAME] [--check|--apply] [--json]
  kitto memory status [--dir|--vault PATH] [--check-remote] [--json]
  kitto memory sync [--dir|--vault PATH] [--check|--apply] [--json]
  kitto memory resolve [--dir|--vault PATH] [--keep local|remote] [--all | <path>...] [--check|--apply] [--json]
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

function runGit(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  { trim = true }: { trim?: boolean } = {},
): { status: number; stdout: string; stderr: string } {
  const cleanEnv: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of STRIPPED_GIT_ENV) delete cleanEnv[key];
  const result = spawnSync('git', args, {
    cwd,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: gitTimeoutMs(args),
  });
  const stderr = (result.stderr ?? '').trim() || result.error?.message || '';
  const rawStdout = result.stdout ?? '';
  return {
    status: result.status ?? 1,
    stdout: trim ? rawStdout.trim() : rawStdout,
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
  options: { dir?: string; vault?: string; home: string; env: NodeJS.ProcessEnv },
): { vaultDir: string; vaultSource: 'flag' | 'env' | 'state' | 'default' } {
  const dirFlag = options.dir?.trim();
  const vaultFlag = options.vault?.trim();
  if (dirFlag && vaultFlag && !sameLocation(dirFlag, vaultFlag)) {
    throw new Error('Conflicting vault paths: --dir and --vault point to different locations.');
  }
  const fromFlag = dirFlag || vaultFlag;
  if (fromFlag) return { vaultDir: resolve(fromFlag), vaultSource: 'flag' };
  const fromVaultEnv = options.env.KITTO_VAULT_DIR?.trim();
  if (fromVaultEnv) return { vaultDir: resolve(fromVaultEnv), vaultSource: 'env' };
  const fromLegacyEnv = options.env.KITTO_MEMORY_DIR?.trim();
  if (fromLegacyEnv) {
    console.error('kitto memory: KITTO_MEMORY_DIR is deprecated; use KITTO_VAULT_DIR instead.');
    return { vaultDir: resolve(fromLegacyEnv), vaultSource: 'env' };
  }
  const fromState = state?.memory?.dir?.trim();
  if (fromState) return { vaultDir: resolve(options.home, fromState), vaultSource: 'state' };
  return { vaultDir: join(options.home, 'vault'), vaultSource: 'default' };
}

function isInsideOrSame(child: string, parent: string): boolean {
  if (sameLocation(child, parent)) return true;
  const a = safeRealpath(child);
  const b = safeRealpath(parent);
  return sameLocation(a, b) || a.startsWith(b + '/');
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

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function extractRecordTimestamp(obj: Record<string, unknown>): { ms: number; raw: string } {
  for (const field of ['redacted_at', 'timestamp', 'updated_at', 'created_at'] as const) {
    const candidate = obj[field];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      const trimmed = candidate.trim();
      const ms = Date.parse(trimmed);
      if (Number.isFinite(ms)) return { ms, raw: trimmed };
    }
  }
  for (const field of ['redacted_at', 'timestamp', 'updated_at', 'created_at'] as const) {
    const candidate = obj[field];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return { ms: 0, raw: candidate.trim() };
    }
  }
  return { ms: 0, raw: '' };
}

interface ParsedIdRecord {
  id: string;
  hasExplicitId: boolean;
  obj: Record<string, unknown>;
  canon: string;
  ts: number;
  rawTs: string;
  isArchived: boolean;
  isRedacted: boolean;
}

function legacyRecordId(obj: Record<string, unknown>): string {
  const base: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'id' || key === 'host' || key === 'scope') continue;
    if (value !== undefined) base[key] = value;
  }
  return `v1-${sha256Hex(canonicalJson(base)).slice(0, 16)}`;
}

export function mergeJsonlWithReport(localText: string, remoteText: string): JsonlMergeResult {
  const byId = new Map<string, Map<string, ParsedIdRecord>>();
  const otherJsonSeen = new Set<string>();
  const malformedSeen = new Set<string>();
  const malformedOrder: string[] = [];

  for (const rawText of [remoteText, localText]) {
    const clean = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
    for (const raw of clean.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (!malformedSeen.has(line)) {
          malformedSeen.add(line);
          malformedOrder.push(line);
        }
        continue;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const canon = canonicalJson(obj);
        const { ms, raw: rawTs } = extractRecordTimestamp(obj);
        const hasExplicitId = typeof obj.id === 'string' && obj.id.trim().length > 0;
        const id = hasExplicitId ? (obj.id as string).trim() : legacyRecordId(obj);
        let group = byId.get(id);
        if (!group) {
          group = new Map();
          byId.set(id, group);
        }
        if (!group.has(canon)) {
          group.set(canon, {
            id,
            hasExplicitId,
            obj,
            canon,
            ts: ms,
            rawTs,
            isArchived: obj.archived === true,
            isRedacted: obj.redacted === true,
          });
        }
      } else {
        otherJsonSeen.add(JSON.stringify(parsed));
      }
    }
  }

  const emitted: ParsedIdRecord[] = [];
  for (const group of byId.values()) {
    const records = [...group.values()];
    const redacted = records.filter((rec) => rec.isRedacted);
    if (redacted.length > 0) {
      // Rule A: redacted: true strictly dominates and drops all plaintext lines for this id
      // (including id-less v1 legacy records grouped under their derived v1-<sha16> id).
      // Keep every distinct redacted line (all are plaintext-free) so per-line metadata such
      // as supersedes, promoted_to, and no_restore_superseded is preserved across merges.
      redacted.sort((a, b) => a.ts - b.ts || compareStrings(a.rawTs, b.rawTs) || compareStrings(a.canon, b.canon));
      emitted.push(...redacted);
    } else {
      // Rule B: preserve append-only folding semantics (base entries + archived tombstones).
      emitted.push(...records);
    }
  }

  emitted.sort(
    (a, b) =>
      a.ts - b.ts ||
      compareStrings(a.rawTs, b.rawTs) ||
      (a.isArchived ? 1 : 0) - (b.isArchived ? 1 : 0) ||
      compareStrings(a.id, b.id) ||
      compareStrings(a.canon, b.canon),
  );

  const otherJson = [...otherJsonSeen].sort(compareStrings);

  const lines = [...emitted.map((rec) => (rec.hasExplicitId ? JSON.stringify(rec.obj) : rec.canon)), ...otherJson, ...malformedOrder];
  const malformedCount = malformedOrder.length;
  const warnings = malformedCount > 0 ? [`Preserved ${malformedCount} malformed JSONL line(s) during merge.`] : [];
  return {
    content: lines.length ? `${lines.join('\n')}\n` : '',
    malformedCount,
    warnings,
  };
}

export function mergeJsonlContents(localText: string, remoteText: string): string {
  return mergeJsonlWithReport(localText, remoteText).content;
}

function findMatchingStringPath(value: unknown, pattern: RegExp, path = ''): string | null {
  if (typeof value === 'string') return pattern.test(value) ? path || 'value' : null;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const hit = findMatchingStringPath(item, pattern, `${path || 'value'}[${index}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const hit = findMatchingStringPath(item, pattern, path ? `${path}.${key}` : key);
      if (hit) return hit;
    }
  }
  return null;
}

export function assertNoSecretsInText(relPath: string, text: string, labelPath = relPath): void {
  const ext = extname(relPath).toLowerCase();
  if (ext === '.jsonl') {
    const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
    const lines = clean.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      const lineLabel = `${labelPath}:${i + 1}`;
      let parsed: unknown;
      let isParsed = false;
      try {
        parsed = JSON.parse(line);
        isParsed = true;
      } catch {
        isParsed = false;
      }
      if (isParsed) {
        const [secret] = literalSecretsIn(parsed);
        if (secret) throw new Error(`Refusing to sync memory vault: detected ${secret.label} in ${lineLabel} (${secret.path}).`);
        const pemPath = findMatchingStringPath(parsed, PEM_PRIVATE_KEY_RE);
        if (pemPath) throw new Error(`Refusing to sync memory vault: detected PEM private key in ${lineLabel} (${pemPath}).`);
        const userinfoPath = findMatchingStringPath(parsed, URL_USERINFO_RE);
        if (userinfoPath) {
          throw new Error(`Refusing to sync memory vault: detected URL with embedded credentials in ${lineLabel} (${userinfoPath}).`);
        }
      } else {
        const [secret] = literalSecretsIn(line);
        if (secret) throw new Error(`Refusing to sync memory vault: detected ${secret.label} in ${lineLabel}.`);
        if (PEM_PRIVATE_KEY_RE.test(line)) {
          throw new Error(`Refusing to sync memory vault: detected PEM private key in ${lineLabel}.`);
        }
        if (URL_USERINFO_RE.test(line)) {
          throw new Error(`Refusing to sync memory vault: detected URL with embedded credentials in ${lineLabel}.`);
        }
      }
    }
    return;
  }

  const [rawSecret] = literalSecretsIn(text);
  if (rawSecret) throw new Error(`Refusing to sync memory vault: detected ${rawSecret.label} in ${labelPath}.`);
  if (PEM_PRIVATE_KEY_RE.test(text)) throw new Error(`Refusing to sync memory vault: detected PEM private key in ${labelPath}.`);
  if (URL_USERINFO_RE.test(text)) {
    throw new Error(`Refusing to sync memory vault: detected URL with embedded credentials in ${labelPath}.`);
  }
  if (ext === '.json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const [secret] = literalSecretsIn(parsed);
    if (secret) throw new Error(`Refusing to sync memory vault: detected ${secret.label} in ${labelPath} (${secret.path}).`);
    const pemPath = findMatchingStringPath(parsed, PEM_PRIVATE_KEY_RE);
    if (pemPath) throw new Error(`Refusing to sync memory vault: detected PEM private key in ${labelPath} (${pemPath}).`);
    const userinfoPath = findMatchingStringPath(parsed, URL_USERINFO_RE);
    if (userinfoPath) {
      throw new Error(`Refusing to sync memory vault: detected URL with embedded credentials in ${labelPath} (${userinfoPath}).`);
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
      if (blob.status === 0) assertNoSecretsInText(rel, blob.stdout, `${rel} (commit ${sha.slice(0, 7)})`);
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
  const { vaultDir, vaultSource } = resolveVault(state, { dir: options.dir, vault: options.vault, home, env });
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
  const sameMemory =
    Boolean(state?.memory) &&
    sameLocation(state!.memory!.dir, nextMemory.dir) &&
    state!.memory!.branch === nextMemory.branch &&
    (state!.memory!.repo ?? undefined) === (nextMemory.repo ?? undefined);
  if (!sameMemory) {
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
  const out = runGit(vaultDir, ['status', '--porcelain', '-uall', '-z'], env, { trim: false }).stdout;
  if (!out) return [];
  const entries = out.split('\0');
  const files: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) files.push(filePath);
    if (status[0] === 'R' || status[0] === 'C') i += 1;
  }
  return files.sort();
}

export async function planMemorySync(options: MemorySyncOptions = {}): Promise<MemorySyncPlan> {
  const env = options.env ?? process.env;
  const home = options.home ?? kittoHome();
  const state = await readStateOptional(home);
  const { vaultDir, vaultSource } = resolveVault(state, { dir: options.dir, vault: options.vault, home, env });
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
  const warnings: string[] = [];
  let malformedJsonlLines = 0;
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
                const merged = mergeJsonlWithReport(localText, remoteText);
                await writeFile(join(plan.vaultDir, rel), merged.content);
                gitOrThrow(plan.vaultDir, ['add', rel], env);
                mergedJsonlFiles.push(rel);
                if (merged.malformedCount > 0) {
                  malformedJsonlLines += merged.malformedCount;
                  warnings.push(`Preserved ${merged.malformedCount} malformed JSONL line(s) while merging ${rel}.`);
                }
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

  return { applied: true, plan, commit, mergedJsonlFiles, malformedJsonlLines, warnings, conflicts, pushed };
}

export async function planMemoryResolve(options: MemoryResolveOptions = {}): Promise<MemoryResolvePlan> {
  const env = options.env ?? process.env;
  const home = options.home ?? kittoHome();
  const state = await readStateOptional(home);
  const { vaultDir, vaultSource } = resolveVault(state, { dir: options.dir, vault: options.vault, home, env });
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
  let remaining: string[] = [];
  await locked(plan.home, async () => {
    for (const action of plan.actions) {
      const src = join(plan.vaultDir, action.artifact);
      if (action.kind === 'replace-with-remote' && action.target) {
        await writeFile(join(plan.vaultDir, action.target), await readFile(src));
      } else if (action.kind === 'remove-artifact') {
        await rm(src, { force: true });
        resolved.push(action.artifact);
      }
    }
    remaining = await listVaultConflicts(plan.vaultDir);
  });
  return { applied: true, plan, resolved, remaining };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalLocation(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return resolve(path);
    throw error;
  }
}

function cleanProjectGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')));
  clean.LC_ALL = 'C';
  clean.GIT_ALLOW_PROTOCOL = '';
  clean.GIT_TERMINAL_PROMPT = '0';
  if (env.GIT_CONFIG_NOSYSTEM === '1') clean.GIT_CONFIG_NOSYSTEM = '1';
  return clean;
}

function runProjectGit(dir: string, args: readonly string[], env: NodeJS.ProcessEnv): string | null {
  const result = spawnSync(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-C', dir, ...args],
    {
      env: cleanProjectGitEnv(env),
      encoding: 'utf8',
      timeout: gitTimeoutMs([...args]),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  if (result.error || result.status !== 0) return null;
  return result.stdout.replace(/\r?\n$/u, '');
}

function normalizeProjectRemoteUrl(raw: string): string {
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

function sanitizeProjectSlug(value: string, fallback: string): string {
  const sanitized = value
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/\.{2,}/gu, '.')
    .replace(/-{2,}/gu, '-')
    .replace(/^[._-]+|[._-]+$/gu, '');
  const capped = sanitized.slice(0, 64).replace(/[._-]+$/u, '');
  return capped.length > 0 ? capped : fallback;
}

function readProjectGitRemote(dir: string, env: NodeJS.ProcessEnv): string | null {
  const origin = runProjectGit(dir, ['config', '--get', 'remote.origin.url'], env);
  if (origin && origin.trim().length > 0) return origin.trim();

  const remotesRaw = runProjectGit(dir, ['remote'], env);
  if (!remotesRaw) return null;
  for (const remoteName of remotesRaw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)) {
    const candidate = runProjectGit(dir, ['config', '--get', `remote.${remoteName}.url`], env);
    if (candidate && candidate.trim().length > 0) return candidate.trim();
  }
  return null;
}

const EPHEMERAL_WORKTREE_SEGMENT_RE = /^(?:swarm|kitto-(?:worktree|swarm))-[A-Za-z0-9._-]+$/u;

export function resolveProjectKey(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const resolvedDir = resolve(dir);
  const baseDir = canonicalLocation(resolvedDir);
  const rawCommonDir = runProjectGit(baseDir, ['rev-parse', '--git-common-dir'], env);
  if (rawCommonDir === null || rawCommonDir.length === 0) {
    if (
      baseDir
        .split('\\')
        .join('/')
        .split('/')
        .some((segment) => EPHEMERAL_WORKTREE_SEGMENT_RE.test(segment))
    ) {
      return '_unscoped';
    }
    const base = sanitizeProjectSlug(basename(baseDir), 'dir');
    const hash = sha256Hex(baseDir).slice(0, 12);
    return `dir-${base}-${hash}`;
  }

  const commonDir = canonicalLocation(resolve(baseDir, rawCommonDir));
  const rawToplevel = runProjectGit(baseDir, ['rev-parse', '--show-toplevel'], env);
  const toplevel = rawToplevel && rawToplevel.length > 0 ? canonicalLocation(resolve(baseDir, rawToplevel)) : null;
  const repoRoot = basename(commonDir) === '.git' ? canonicalLocation(dirname(commonDir)) : (toplevel ?? commonDir);

  const remote = readProjectGitRemote(baseDir, env);
  if (remote !== null) {
    const normalized = normalizeProjectRemoteUrl(remote);
    if (normalized.length > 0) {
      const slug = sanitizeProjectSlug(normalized, 'repo');
      const hash = sha256Hex(normalized).slice(0, 8);
      return `${slug}-${hash}`;
    }
  }

  const base = sanitizeProjectSlug(basename(repoRoot), 'repo');
  const hash = sha256Hex(repoRoot).slice(0, 12);
  return `local-${base}-${hash}`;
}

export async function memoryStatus(options: MemoryStatusOptions = {}): Promise<MemoryStatus> {
  const env = options.env ?? process.env;
  const home = options.home ?? kittoHome();
  const cwd = options.cwd ?? process.cwd();
  const state = await readStateOptional(home);
  const { vaultDir, vaultSource } = resolveVault(state, { dir: options.dir, vault: options.vault, home, env });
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
  let lastCommitAt: string | null = null;
  let staleHours: number | null = null;
  let stale = false;
  if (initialized) {
    repo = runGit(vaultDir, ['remote', 'get-url', 'origin'], env).stdout || null;
    branch = runGit(vaultDir, ['symbolic-ref', '--short', 'HEAD'], env).stdout || null;
    head = runGit(vaultDir, ['rev-parse', 'HEAD'], env).stdout || null;
    dirty = pendingVaultFiles(vaultDir, env).length > 0;
    conflicts = await listVaultConflicts(vaultDir);
    if (head) {
      const commitDate = runGit(vaultDir, ['log', '-1', '--format=%cI', 'HEAD'], env).stdout || null;
      if (commitDate) {
        lastCommitAt = commitDate;
        const commitMs = Date.parse(commitDate);
        const nowMs = options.now ?? Date.now();
        if (Number.isFinite(commitMs)) {
          const hours = Math.max(0, (nowMs - commitMs) / 3_600_000);
          staleHours = Math.round(hours * 10) / 10;
          stale = staleHours > VAULT_STALE_HOURS;
        }
      }
    }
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
  const projectKey = resolveProjectKey(cwd, env);
  return {
    home,
    vaultDir,
    vaultSource,
    exists,
    initialized,
    separationError,
    git: { repo: repo ? redactUrl(repo) : null, branch, head, dirty, conflicts, ahead, behind, lastCommitAt, staleHours, stale },
    projectKey,
  };
}

export async function summarizeMemoryVault(options: MemoryStatusOptions = {}): Promise<MemoryVaultSummary | null> {
  try {
    const status = await memoryStatus(options);
    return {
      initialized: status.initialized,
      dir: status.vaultDir,
      source: status.vaultSource,
      dirty: status.git.dirty,
      ahead: status.git.ahead,
      behind: status.git.behind,
      conflicts: status.git.conflicts.length,
      lastCommitAt: status.git.lastCommitAt,
      staleHours: status.git.staleHours,
      stale: status.git.stale,
      ...(status.separationError ? { separationError: status.separationError } : {}),
    };
  } catch {
    return null;
  }
}

export function formatMemoryVaultSummary(summary: MemoryVaultSummary): string {
  if (!summary.initialized) {
    return `memory vault: not initialized (${summary.dir})`;
  }
  const syncPart =
    summary.ahead !== null && summary.behind !== null ? `ahead ${summary.ahead}/behind ${summary.behind}` : 'ahead/behind n/a';
  const stalePart =
    summary.stale && summary.staleHours !== null
      ? `; WARN: stale (${Math.floor(summary.staleHours)}h > ${VAULT_STALE_HOURS}h — run kitto memory sync --apply)`
      : '';
  const base = `memory vault: initialized (${summary.dir}; ${summary.dirty ? 'dirty' : 'clean'}, ${syncPart}, conflicts ${summary.conflicts})${stalePart}`;
  return summary.separationError ? `${base}; separation error: ${summary.separationError}` : base;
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
  if (status.git.lastCommitAt) {
    lines.push(
      `LastCommit: ${status.git.lastCommitAt}${status.git.stale && status.git.staleHours !== null ? ` (WARN: stale ${Math.floor(status.git.staleHours)}h > ${VAULT_STALE_HOURS}h)` : ''}`,
    );
  }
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
    const { values, bools } = parseFlags(rest, ['--dir', '--vault', '--repo', '--branch'], ['--apply', '--check', '--json']);
    const plan = await planMemoryInit({
      dir: values['--dir'],
      vault: values['--vault'],
      repo: values['--repo'],
      branch: values['--branch'],
    });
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
    const { values, bools } = parseFlags(rest, ['--dir', '--vault'], ['--json', '--check-remote']);
    const status = await memoryStatus({
      dir: values['--dir'],
      vault: values['--vault'],
      checkRemote: Boolean(bools['--check-remote']),
    });
    console.log(bools['--json'] ? JSON.stringify(status, null, 2) : formatMemoryStatus(status));
    return;
  }
  if (subcommand === 'sync') {
    const { values, bools } = parseFlags(rest, ['--dir', '--vault'], ['--apply', '--check', '--json']);
    const plan = await planMemorySync({ dir: values['--dir'], vault: values['--vault'] });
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
      for (const warning of result.warnings) console.error(`kitto memory: ${warning}`);
      if (result.pushed) console.log(`Pushed ${plan.branch} to ${redactUrl(plan.remoteUrl ?? 'origin')}.`);
      else if (result.commit) console.log(`Vault at ${result.commit.slice(0, 7)}.`);
    }
    return;
  }
  if (subcommand === 'resolve') {
    const { values, bools, positional } = parseFlags(rest, ['--dir', '--vault', '--keep'], ['--apply', '--check', '--json', '--all'], true);
    const keep = values['--keep'] ?? 'local';
    if (keep !== 'local' && keep !== 'remote') throw new Error(`Invalid --keep value: ${keep}. Expected local or remote.`);
    const plan = await planMemoryResolve({
      dir: values['--dir'],
      vault: values['--vault'],
      keep,
      all: Boolean(bools['--all']),
      paths: positional,
    });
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
