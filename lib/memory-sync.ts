import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { kittoHome } from './kitto-home.ts';
import { locked } from './locks.ts';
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
  artifactHash: string;
  target?: string;
  targetHash?: string | null;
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

export interface JsonlMalformedLine {
  side: 'local' | 'remote';
  lineNumber: number;
  raw: string;
}

export interface JsonlReconciledEntry {
  id: string;
  winner: Record<string, unknown> & { id: string };
  superseded: Array<Record<string, unknown>>;
}

export interface JsonlMergeResult {
  content: string;
  malformed: JsonlMalformedLine[];
  reconciled: JsonlReconciledEntry[];
}

export interface MalformedJsonlArtifact {
  source: string;
  artifact: string;
  count: number;
}

export interface ReconciledJsonlArtifact {
  source: string;
  artifact: string;
  ids: string[];
}

export interface MemorySyncResult {
  applied: boolean;
  plan: MemorySyncPlan;
  commit: string | null;
  mergedJsonlFiles: string[];
  malformedJsonlFiles: MalformedJsonlArtifact[];
  reconciledJsonlEntries: ReconciledJsonlArtifact[];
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
    upstream: string | null;
    dirty: boolean;
    pendingFiles: string[];
    ahead: number;
    behind: number;
    diverged: boolean;
    lastFetchedAt: string | null;
  };
  project: {
    cwd: string;
    key: string;
    kind: 'remote' | 'local' | 'dir';
    legacyPath: string;
    legacyExists: boolean;
  };
  conflicts: string[];
}

interface SecretFindingSummary {
  file: string;
  label: string;
}

interface UnmergedStage {
  stage1?: string;
  stage2?: string;
  stage3?: string;
}

const MEMORY_USAGE = `Kitto Private Memory Vault

  kitto memory init [--dir PATH] [--repo URL] [--branch NAME] [--apply] [--json]
                              Preview or initialize the memory vault and state.json memory config
  kitto memory status [--check-remote] [--json]
                              Show resolved vault path, Git sync state, conflicts, and legacy hindsight status
  kitto memory sync [--apply] [--json]
                              Preview or sync the memory vault (secret check, JSONL merge, MD conflict files)
  kitto memory resolve [--keep local|remote] [--all | <path>...] [--apply] [--json]
                              Preview or retire conflict/malformed vault artifacts (default: --keep local)
`;

const redactUrl = (value: string): string => value.replace(/\/\/[^/@\s]+@/g, '//***@');
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function cleanGitEnv(baseEnv: NodeJS.ProcessEnv, allowProtocol: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !key.startsWith('GIT_')));
  env.LC_ALL = 'C';
  env.GIT_TERMINAL_PROMPT = '0';
  if (!allowProtocol) env.GIT_ALLOW_PROTOCOL = '';
  if (baseEnv.GIT_CONFIG_NOSYSTEM === '1') env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function runGitRaw(
  cwd: string | undefined,
  args: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
  { allowProtocol = true }: { allowProtocol?: boolean } = {},
) {
  const fullArgs = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'gc.auto=0',
    ...(cwd ? ['-C', cwd] : []),
    ...args,
  ];
  return spawnSync('git', fullArgs, {
    env: cleanGitEnv(baseEnv, allowProtocol),
    timeout: gitTimeoutMs([...args]),
    maxBuffer: 32 * 1024 * 1024,
  });
}

function gitText(
  cwd: string | undefined,
  args: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
  { trim = true, allowProtocol = true }: { trim?: boolean; allowProtocol?: boolean } = {},
): string {
  const result = runGitRaw(cwd, args, baseEnv, { allowProtocol });
  if (result.error || result.status !== 0) {
    const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    const stderr = result.stderr ? result.stderr.toString('utf8').trim() : '';
    const detail = result.error?.message || stderr || `exit ${result.status}`;
    throw new Error(
      `git ${args[0] ?? ''} failed: ${detail}${timedOut ? ` (gave up after ${gitTimeoutMs([...args])}ms; rerun once the network is responsive)` : ''}`,
    );
  }
  const text = result.stdout ? result.stdout.toString('utf8') : '';
  return trim ? text.trim() : text;
}

function gitTryText(
  cwd: string,
  args: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
  { trim = true, allowProtocol = true }: { trim?: boolean; allowProtocol?: boolean } = {},
): string | null {
  const result = runGitRaw(cwd, args, baseEnv, { allowProtocol });
  if (result.error || result.status !== 0) return null;
  const text = result.stdout ? result.stdout.toString('utf8') : '';
  return trim ? text.trim() : text;
}

function gitTryBytes(cwd: string, args: readonly string[], baseEnv: NodeJS.ProcessEnv): Buffer | null {
  const result = runGitRaw(cwd, args, baseEnv, { allowProtocol: true });
  if (result.error || result.status !== 0) return null;
  return result.stdout ?? Buffer.alloc(0);
}

function pathPresentSync(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

function canonicalTarget(target: string): string {
  let current = resolve(target);
  const trailing: string[] = [];
  while (!pathPresentSync(current)) {
    const parent = dirname(current);
    if (sameLocation(current, parent)) break;
    trailing.unshift(basename(current));
    current = parent;
  }
  if (pathPresentSync(current)) {
    try {
      current = realpathSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  return trailing.length ? join(current, ...trailing) : current;
}

function isSameOrWithin(candidate: string, root: string): boolean {
  const targetRoot = canonicalTarget(root);
  let current = canonicalTarget(candidate);
  while (true) {
    if (sameLocation(current, targetRoot)) return true;
    const parent = dirname(current);
    if (sameLocation(current, parent)) return false;
    current = parent;
  }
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

function localRemotePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('file://')) {
    const rest = trimmed.slice('file://'.length);
    return rest.startsWith('/') ? canonicalTarget(rest) : null;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(trimmed)) return null;
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) return canonicalTarget(trimmed);
  if (!trimmed.includes(':') && pathPresentSync(trimmed)) return canonicalTarget(trimmed);
  return null;
}

function stripDotGitSuffix(pathValue: string): string {
  return pathValue.replace(/\/+$/u, '').replace(/\.git$/u, '');
}

function sameRemote(a: string, b: string): boolean {
  const normA = normalizeRemoteUrl(a);
  const normB = normalizeRemoteUrl(b);
  if (normA.length > 0 && normA === normB) return true;
  const localA = localRemotePath(a);
  const localB = localRemotePath(b);
  if (!localA || !localB) return false;
  return sameLocation(localA, localB) || sameLocation(stripDotGitSuffix(localA), stripDotGitSuffix(localB));
}

function effectiveHome(options: MemoryOptions): string {
  if (options.home) return resolve(options.home);
  if (options.env?.KITTO_HOME?.trim()) return resolve(options.env.KITTO_HOME.trim());
  return kittoHome();
}

async function readOptionalState(home: string, dryRun: boolean): Promise<Partial<State> | null> {
  try {
    return await loadKittoState(home, { dryRun });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function resolveVaultDir(
  home: string,
  state: Partial<State> | null,
  env: NodeJS.ProcessEnv,
  explicitDir?: string,
): { vaultDir: string; vaultSource: 'flag' | 'env' | 'state' | 'default' } {
  if (explicitDir !== undefined) {
    if (!explicitDir.trim()) throw new Error('Vault --dir cannot be empty.');
    return { vaultDir: resolve(explicitDir.trim()), vaultSource: 'flag' };
  }
  const envVault = env.KITTO_VAULT_DIR;
  if (typeof envVault === 'string' && envVault.trim().length > 0) {
    return { vaultDir: resolve(envVault.trim()), vaultSource: 'env' };
  }
  const stateDir = state?.memory?.dir;
  if (typeof stateDir === 'string' && stateDir.trim().length > 0) {
    return { vaultDir: resolve(home, stateDir.trim()), vaultSource: 'state' };
  }
  return { vaultDir: join(home, 'vault'), vaultSource: 'default' };
}

function sourceOriginRemote(state: Partial<State> | null, env: NodeJS.ProcessEnv): string | null {
  const source = typeof state?.source === 'string' && state.source.trim().length > 0 ? state.source.trim() : null;
  if (source && pathPresentSync(source)) {
    const origin = gitTryText(source, ['config', '--local', '--get', 'remote.origin.url'], env, { allowProtocol: false });
    if (origin && origin.length > 0) return origin;
  }
  if (typeof state?.sourceUrl === 'string' && state.sourceUrl.trim().length > 0) return state.sourceUrl.trim();
  return null;
}

function separationError(vaultDir: string, repo: string | undefined, state: Partial<State> | null, env: NodeJS.ProcessEnv): string | null {
  const source = typeof state?.source === 'string' && state.source.trim().length > 0 ? state.source.trim() : null;
  if (!source) return null;
  if (isSameOrWithin(vaultDir, source) || isSameOrWithin(source, vaultDir)) {
    return `Memory vault directory (${vaultDir}) cannot equal, lie inside, or enclose Kitto configuration source (${source}).`;
  }
  const origin = sourceOriginRemote(state, env);
  if (repo && origin && sameRemote(repo, origin)) {
    return `Memory vault remote (${redactUrl(repo)}) cannot match Kitto configuration source origin (${redactUrl(origin)}).`;
  }
  return null;
}

function assertVaultSeparation(vaultDir: string, repo: string | undefined, state: Partial<State> | null, env: NodeJS.ProcessEnv): void {
  const problem = separationError(vaultDir, repo, state, env);
  if (problem) throw new Error(problem);
}

function isVaultGitRepo(vaultDir: string, env: NodeJS.ProcessEnv): boolean {
  if (!pathPresentSync(vaultDir)) return false;
  const toplevel = gitTryText(vaultDir, ['rev-parse', '--show-toplevel'], env);
  return toplevel !== null && sameLocation(toplevel, vaultDir);
}

function assertValidBranchName(branch: string, env: NodeJS.ProcessEnv): void {
  if (!branch.trim()) throw new Error('Branch name cannot be empty.');
  const check = runGitRaw(undefined, ['check-ref-format', '--branch', branch], env);
  if (check.error || check.status !== 0) throw new Error(`Invalid Git branch name: ${branch}`);
}

function currentBranch(vaultDir: string, env: NodeJS.ProcessEnv): string | null {
  const branch = gitTryText(vaultDir, ['symbolic-ref', '--short', 'HEAD'], env);
  return branch && branch.length > 0 ? branch : null;
}

function currentHead(vaultDir: string, env: NodeJS.ProcessEnv): string | null {
  const head = gitTryText(vaultDir, ['rev-parse', '--verify', 'HEAD'], env);
  return head && head.length > 0 ? head : null;
}

function readOriginUrl(vaultDir: string, env: NodeJS.ProcessEnv): string | null {
  const origin = gitTryText(vaultDir, ['config', '--get', 'remote.origin.url'], env);
  return origin && origin.length > 0 ? origin : null;
}

function isHeadDetached(vaultDir: string, env: NodeJS.ProcessEnv): boolean {
  if (!isVaultGitRepo(vaultDir, env)) return false;
  if (currentBranch(vaultDir, env) !== null) return false;
  return currentHead(vaultDir, env) !== null;
}

function listPendingFiles(vaultDir: string, env: NodeJS.ProcessEnv): string[] {
  const raw = gitText(vaultDir, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], env, { trim: false });
  if (!raw) return [];
  const tokens = raw.split('\0');
  const files: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    if (file) files.push(file);
    if (status[0] === 'R' || status[0] === 'C') i += 1;
  }
  return files;
}

function listCommitChangedFiles(vaultDir: string, vaultEnv: NodeJS.ProcessEnv, commit: string): string[] {
  const raw = gitText(
    vaultDir,
    ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '-m', '--diff-filter=AM', '-z', commit],
    vaultEnv,
    {
      trim: false,
    },
  );
  return raw ? [...new Set(raw.split('\0').filter(Boolean))] : [];
}

function scanTextSecrets(relPath: string, text: string): SecretFindingSummary[] {
  const findings = new Map<string, SecretFindingSummary>();
  const lines = text.split(/\r?\n/u);
  for (const finding of literalSecretsIn(lines)) {
    if (!findings.has(finding.label)) findings.set(finding.label, { file: relPath, label: finding.label });
  }
  for (const finding of literalSecretsIn(text)) {
    if (!findings.has(finding.label)) findings.set(finding.label, { file: relPath, label: finding.label });
  }
  return [...findings.values()];
}

function assertNoSecretFindings(findings: SecretFindingSummary[], source: 'working-tree' | 'commit-history'): void {
  if (!findings.length) return;
  const list = findings.map((entry) => `${entry.file} (${entry.label})`).join('; ');
  const hint =
    source === 'working-tree'
      ? ' Run "hindsight.ts redact <id>" for JSONL insights or remove the secret from the file, then rerun kitto memory sync.'
      : ' Redact or remove the secret and rewrite or reset the unpushed local vault commit(s), then rerun kitto memory sync.';
  throw new Error(`Refusing to commit or push vault: literal secret detected in ${list}.${hint}`);
}

async function scanPendingVaultFiles(vaultDir: string, pendingFiles: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  const findings: SecretFindingSummary[] = [];
  for (const relPath of pendingFiles) {
    const fullPath = join(vaultDir, ...relPath.split('/'));
    if (pathPresentSync(fullPath)) {
      const stat = lstatSync(fullPath);
      if (stat.isFile()) {
        const content = await readFile(fullPath, 'utf8');
        findings.push(...scanTextSecrets(relPath, content));
      }
    }
    const staged = gitTryBytes(vaultDir, ['show', `:0:${relPath}`], env);
    if (staged) {
      for (const item of scanTextSecrets(relPath, staged.toString('utf8'))) {
        if (!findings.some((existing) => existing.file === item.file && existing.label === item.label)) {
          findings.push(item);
        }
      }
    }
  }
  assertNoSecretFindings(findings, 'working-tree');
}

function scanCommitRangeSecrets(vaultDir: string, baseCommit: string | null, headCommit: string, env: NodeJS.ProcessEnv): void {
  const rangeSpec = baseCommit ? `${baseCommit}..${headCommit}` : headCommit;
  const revList = gitText(vaultDir, ['rev-list', '--reverse', rangeSpec], env);
  const commits = revList ? revList.split(/\r?\n/u).filter(Boolean) : [];
  const findings: SecretFindingSummary[] = [];
  for (const commit of commits) {
    for (const relPath of listCommitChangedFiles(vaultDir, env, commit)) {
      const blob = gitTryBytes(vaultDir, ['show', `${commit}:${relPath}`], env);
      if (!blob) continue;
      for (const item of scanTextSecrets(relPath, blob.toString('utf8'))) {
        if (!findings.some((existing) => existing.file === item.file && existing.label === item.label)) {
          findings.push(item);
        }
      }
    }
  }
  assertNoSecretFindings(findings, 'commit-history');
}

function gitAuthorPrefix(vaultDir: string, env: NodeJS.ProcessEnv): string[] {
  const name = gitTryText(vaultDir, ['config', '--get', 'user.name'], env);
  const email = gitTryText(vaultDir, ['config', '--get', 'user.email'], env);
  const args: string[] = [];
  if (!name) args.push('-c', 'user.name=Kitto');
  if (!email) args.push('-c', 'user.email=kitto@localhost');
  return args;
}

function commitVaultArgs(vaultDir: string, message: string, env: NodeJS.ProcessEnv, extraArgs: readonly string[] = []): string[] {
  return [...gitAuthorPrefix(vaultDir, env), 'commit', '-m', message, ...extraArgs];
}

function parseJsonlRecords(
  text: string,
  side: 'local' | 'remote',
): { records: Array<Record<string, unknown>>; malformed: JsonlMalformedLine[] } {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const records: Array<Record<string, unknown>> = [];
  const malformed: JsonlMalformedLine[] = [];
  const lines = clean.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isPlainRecord(parsed)) records.push(parsed);
      else malformed.push({ side, lineNumber: index + 1, raw: line });
    } catch {
      malformed.push({ side, lineNumber: index + 1, raw: line });
    }
  }
  return { records, malformed };
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (isPlainRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item !== undefined) sorted[key] = canonicalValue(item);
    }
    return sorted;
  }
  return value;
}

function legacyEntryId(record: Record<string, unknown>): string {
  const base: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'id' || key === 'host' || key === 'scope') continue;
    if (value !== undefined) base[key] = value;
  }
  const digest = createHash('sha256')
    .update(JSON.stringify(canonicalValue(base)))
    .digest('hex')
    .slice(0, 16);
  return `v1-${digest}`;
}

function recordId(record: Record<string, unknown>): string {
  if (typeof record.id === 'string' && record.id.trim().length > 0) return record.id.trim();
  return legacyEntryId(record);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function timestampValue(record: Record<string, unknown>): { ms: number; raw: string } {
  const raw = typeof record.timestamp === 'string' ? record.timestamp : '';
  return { ms: Date.parse(raw), raw };
}

function compareTimedRecords(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const ta = timestampValue(a);
  const tb = timestampValue(b);
  const aValid = Number.isFinite(ta.ms);
  const bValid = Number.isFinite(tb.ms);
  if (aValid && bValid) {
    if (ta.ms !== tb.ms) return ta.ms - tb.ms;
  } else if (aValid !== bValid) {
    return aValid ? 1 : -1;
  } else if (ta.raw !== tb.raw) {
    return compareStrings(ta.raw, tb.raw);
  }
  return 0;
}

const TOMBSTONE_KEYS = new Set(['id', 'timestamp', 'archived', 'promoted_to']);

function isTombstoneRecord(record: Record<string, unknown>): boolean {
  if (record.archived !== true) return false;
  return Object.keys(record).every((key) => TOMBSTONE_KEYS.has(key));
}

function recordSortOrder(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return compareTimedRecords(a, b) || compareStrings(JSON.stringify(canonicalValue(a)), JSON.stringify(canonicalValue(b)));
}

export function mergeJsonlDetailed(localText: string, remoteText: string): JsonlMergeResult {
  const localParsed = parseJsonlRecords(localText, 'local');
  const remoteParsed = parseJsonlRecords(remoteText, 'remote');
  const combined = [...localParsed.records, ...remoteParsed.records];
  const byId = new Map<string, Array<Record<string, unknown>>>();
  for (const record of combined) {
    const id = recordId(record);
    const group = byId.get(id);
    if (group) group.push(record);
    else byId.set(id, [record]);
  }
  const folded: Array<Record<string, unknown> & { id: string }> = [];
  const reconciled: JsonlReconciledEntry[] = [];
  for (const [id, group] of byId.entries()) {
    const uniqueRecords = new Map<string, Record<string, unknown>>();
    for (const item of group) {
      const normalized = { ...item, id };
      const key = JSON.stringify(canonicalValue(normalized));
      if (!uniqueRecords.has(key)) uniqueRecords.set(key, normalized);
    }
    const contentRecords: Array<Record<string, unknown>> = [];
    const tombstones: Array<Record<string, unknown>> = [];
    for (const item of uniqueRecords.values()) {
      if (isTombstoneRecord(item)) tombstones.push(item);
      else contentRecords.push(item);
    }
    contentRecords.sort(recordSortOrder);
    tombstones.sort(recordSortOrder);

    let merged: Record<string, unknown>;
    if (contentRecords.length > 0) {
      const winner = contentRecords[contentRecords.length - 1];
      merged = { ...winner };
      if (contentRecords.length > 1) {
        reconciled.push({
          id,
          winner: { ...winner, id } as Record<string, unknown> & { id: string },
          superseded: contentRecords.slice(0, -1),
        });
      }
    } else {
      merged = {};
    }

    for (const tomb of tombstones) {
      for (const [field, value] of Object.entries(tomb)) {
        if (value !== undefined) merged[field] = value;
      }
    }
    merged.id = id;
    folded.push(merged as Record<string, unknown> & { id: string });
  }
  folded.sort((a, b) => compareTimedRecords(a, b) || compareStrings(a.id, b.id));
  reconciled.sort((a, b) => compareStrings(a.id, b.id));
  const content = folded.length ? `${folded.map((entry) => JSON.stringify(entry)).join('\n')}\n` : '';
  return { content, malformed: [...localParsed.malformed, ...remoteParsed.malformed], reconciled };
}

export function mergeJsonlContents(localText: string, remoteText: string): string {
  return mergeJsonlDetailed(localText, remoteText).content;
}

function sanitizeSlug(value: string, fallback: string): string {
  const sanitized = value
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/\.{2,}/gu, '.')
    .replace(/-{2,}/gu, '-')
    .replace(/^[._-]+|[._-]+$/gu, '');
  const capped = sanitized.slice(0, 64).replace(/[._-]+$/u, '');
  return capped.length > 0 ? capped : fallback;
}

function sidecarFilePath(
  vaultDir: string,
  relPath: string,
  kind: 'conflict' | 'malformed',
  hostLabel: string,
  ts: string,
  usedPaths: Set<string>,
): string {
  const dir = dirname(relPath);
  const ext = extname(relPath);
  const stem = basename(relPath, ext);
  const safeHost = sanitizeSlug(hostLabel, 'host');
  const safeTs = sanitizeSlug(ts.replace(/[:.]/g, '-'), 'ts');
  for (let index = 0; ; index++) {
    const suffix = index === 0 ? '' : `-${index + 1}`;
    const name = `${stem}.${kind}-${safeHost}-${safeTs}${suffix}${ext}`;
    const candidate = dir === '.' ? name : `${dir}/${name}`;
    const full = join(vaultDir, ...candidate.split('/'));
    if (!usedPaths.has(candidate) && !pathPresentSync(full)) {
      usedPaths.add(candidate);
      return candidate;
    }
  }
}

function conflictFilePath(vaultDir: string, relPath: string, hostLabel: string, ts: string, usedPaths: Set<string>): string {
  return sidecarFilePath(vaultDir, relPath, 'conflict', hostLabel, ts, usedPaths);
}

function unmergedEntries(vaultDir: string, env: NodeJS.ProcessEnv): Map<string, UnmergedStage> {
  const raw = gitText(vaultDir, ['ls-files', '--unmerged', '-z'], env, { trim: false });
  const result = new Map<string, UnmergedStage>();
  if (!raw) return result;
  for (const record of raw.split('\0').filter(Boolean)) {
    const match = /^[0-9]+ ([0-9a-f]+) ([123])\t([\s\S]+)$/u.exec(record);
    if (!match) continue;
    const [, oid, stage, path] = match;
    const entry = result.get(path) ?? {};
    if (stage === '1') entry.stage1 = oid;
    else if (stage === '2') entry.stage2 = oid;
    else if (stage === '3') entry.stage3 = oid;
    result.set(path, entry);
  }
  return result;
}

function diffFilesBetween(vaultDir: string, base: string | null, tip: string, env: NodeJS.ProcessEnv): Set<string> {
  const raw = base
    ? gitText(vaultDir, ['diff', '--name-only', '-z', base, tip], env, { trim: false })
    : gitText(vaultDir, ['ls-tree', '-r', '--name-only', '-z', tip], env, { trim: false });
  return new Set(raw ? raw.split('\0').filter(Boolean) : []);
}

function isAncestor(vaultDir: string, earlier: string, later: string, env: NodeJS.ProcessEnv): boolean {
  const result = runGitRaw(vaultDir, ['merge-base', '--is-ancestor', earlier, later], env);
  return !result.error && result.status === 0;
}

function mergeBaseOf(vaultDir: string, a: string, b: string, env: NodeJS.ProcessEnv): string | null {
  return gitTryText(vaultDir, ['merge-base', a, b], env);
}

function remoteBranchHead(vaultDir: string, remote: string, branch: string, env: NodeJS.ProcessEnv): string | null {
  const out = gitText(vaultDir, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], env);
  if (!out) return null;
  const oid = out.split('\n')[0]?.split(/\s+/u)[0];
  return oid || null;
}

function remoteHasAnyHead(remote: string, env: NodeJS.ProcessEnv): boolean {
  const out = gitText(undefined, ['ls-remote', '--heads', '--', remote], env);
  return out.length > 0;
}

function assertCleanGitOpState(vaultDir: string, env: NodeJS.ProcessEnv): void {
  for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'BISECT_START']) {
    const markerPath = gitTryText(vaultDir, ['rev-parse', '--git-path', marker], env);
    if (markerPath && pathPresentSync(resolve(vaultDir, markerPath))) {
      throw new Error(`Vault has an unfinished Git operation (${marker}). Resolve or abort it before running kitto memory sync.`);
    }
  }
}

export async function planMemoryInit(options: MemoryInitOptions = {}): Promise<MemoryInitPlan> {
  const env = options.env ?? process.env;
  const home = effectiveHome(options);
  const state = await readOptionalState(home, true);
  const { vaultDir, vaultSource } = resolveVaultDir(home, state, env, options.dir);
  if (options.branch !== undefined) assertValidBranchName(options.branch, env);
  if (options.repo !== undefined && !options.repo.trim()) throw new Error('Remote --repo cannot be empty.');

  const repoExists = isVaultGitRepo(vaultDir, env);
  if (pathPresentSync(vaultDir)) {
    const stat = lstatSync(vaultDir);
    if (!stat.isDirectory() && !stat.isSymbolicLink()) {
      throw new Error(`Memory vault path exists and is not a directory: ${vaultDir}`);
    }
    if (!repoExists && gitTryText(vaultDir, ['rev-parse', '--show-toplevel'], env) !== null) {
      throw new Error(`Memory vault directory ${vaultDir} lies inside another Git repository.`);
    }
  }

  const existingOrigin = repoExists ? readOriginUrl(vaultDir, env) : null;
  const targetRepo = options.repo?.trim() ?? existingOrigin ?? state?.memory?.repo;
  assertVaultSeparation(vaultDir, targetRepo, state, env);

  const existingBranch = repoExists ? currentBranch(vaultDir, env) : null;
  const targetBranch = options.branch?.trim() ?? existingBranch ?? state?.memory?.branch;
  const dirExists = pathPresentSync(vaultDir);
  const dirEntries = dirExists ? await readdir(vaultDir) : [];

  const actions: MemoryInitAction[] = [];
  if (!dirExists) {
    if (targetRepo) {
      actions.push({
        kind: 'clone-repo',
        target: vaultDir,
        detail: `Clone ${redactUrl(targetRepo)} into ${vaultDir}${targetBranch ? ` (${targetBranch})` : ''}`,
      });
    } else {
      actions.push({ kind: 'create-dir', target: vaultDir, detail: `Create vault directory ${vaultDir}` });
      actions.push({
        kind: 'init-repo',
        target: vaultDir,
        detail: `Initialize Git repository at ${vaultDir} on branch ${targetBranch ?? 'main'}`,
      });
    }
  } else if (!repoExists) {
    if (targetRepo && dirEntries.length === 0) {
      actions.push({
        kind: 'clone-repo',
        target: vaultDir,
        detail: `Clone ${redactUrl(targetRepo)} into ${vaultDir}${targetBranch ? ` (${targetBranch})` : ''}`,
      });
    } else {
      actions.push({
        kind: 'init-repo',
        target: vaultDir,
        detail: `Initialize Git repository in ${vaultDir} on branch ${targetBranch ?? 'main'}`,
      });
      if (targetRepo) {
        actions.push({ kind: 'add-remote', target: vaultDir, detail: `Add origin remote ${redactUrl(targetRepo)}` });
      }
    }
  } else {
    if (options.repo !== undefined) {
      if (!existingOrigin) {
        actions.push({ kind: 'add-remote', target: vaultDir, detail: `Add origin remote ${redactUrl(options.repo.trim())}` });
      } else if (existingOrigin !== options.repo.trim()) {
        actions.push({ kind: 'set-remote', target: vaultDir, detail: `Set origin remote to ${redactUrl(options.repo.trim())}` });
      }
    } else if (!existingOrigin && targetRepo) {
      actions.push({ kind: 'add-remote', target: vaultDir, detail: `Add origin remote ${redactUrl(targetRepo)}` });
    }
    if (options.branch !== undefined && existingBranch !== options.branch.trim()) {
      actions.push({ kind: 'set-branch', target: vaultDir, detail: `Switch branch to ${options.branch.trim()}` });
    }
  }

  const resolvedBranch = targetBranch ?? (targetRepo ? undefined : 'main');
  const nextMemory: MemoryConfig = {
    dir: vaultDir,
    ...(targetRepo ? { repo: targetRepo } : {}),
    ...(resolvedBranch ? { branch: resolvedBranch } : {}),
  };

  actions.push({
    kind: 'update-state',
    target: stateFile(home),
    detail: `Record memory configuration in ${stateFile(home)}`,
  });

  return {
    home,
    vaultDir,
    vaultSource,
    ...(targetRepo ? { repo: targetRepo } : {}),
    ...(resolvedBranch ? { branch: resolvedBranch } : {}),
    nextMemory,
    actions,
  };
}

function initializeFreshRepo(vaultDir: string, branch: string, env: NodeJS.ProcessEnv): void {
  const initWithBranch = runGitRaw(vaultDir, ['init', '-b', branch], env);
  if (initWithBranch.error || initWithBranch.status !== 0) {
    gitText(vaultDir, ['init'], env);
    gitText(vaultDir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], env);
  }
}

async function cloneVaultRepo(vaultDir: string, repo: string, branch: string | undefined, env: NodeJS.ProcessEnv): Promise<void> {
  const parent = dirname(vaultDir);
  await mkdir(parent, { recursive: true });
  const hasHeads = remoteHasAnyHead(repo, env);
  const hadEmptyDir = pathPresentSync(vaultDir);
  if (hadEmptyDir && (await readdir(vaultDir)).length > 0) {
    throw new Error(`Cannot clone into non-empty directory: ${vaultDir}`);
  }
  const staging = await mkdtemp(join(parent, '.kitto-vault-clone-'));
  const target = join(staging, 'repo');
  try {
    if (hasHeads) {
      gitText(undefined, ['clone', ...(branch ? ['--branch', branch] : []), '--', repo, target], env);
    } else {
      await mkdir(target, { recursive: true });
      initializeFreshRepo(target, branch ?? 'main', env);
      gitText(target, ['remote', 'add', 'origin', repo], env);
    }
    if (hadEmptyDir) await rm(vaultDir, { recursive: true });
    await rename(target, vaultDir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function switchVaultBranch(vaultDir: string, branch: string, env: NodeJS.ProcessEnv): void {
  const head = currentHead(vaultDir, env);
  if (!head) {
    gitText(vaultDir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], env);
    return;
  }
  if (gitTryText(vaultDir, ['rev-parse', '--verify', `refs/heads/${branch}`], env)) {
    gitText(vaultDir, ['checkout', branch], env);
    return;
  }
  if (gitTryText(vaultDir, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`], env)) {
    gitText(vaultDir, ['checkout', '-b', branch, '--track', `origin/${branch}`], env);
    return;
  }
  gitText(vaultDir, ['checkout', '-b', branch], env);
}

export async function applyMemoryInit(plan: MemoryInitPlan, options: MemoryOptions = {}): Promise<MemoryInitResult> {
  const env = options.env ?? process.env;
  return locked(plan.home, async () => {
    const state = await readOptionalState(plan.home, false);
    assertVaultSeparation(plan.vaultDir, plan.repo, state, env);
    for (const action of plan.actions) {
      if (action.kind === 'create-dir') {
        await mkdir(plan.vaultDir, { recursive: true });
      } else if (action.kind === 'clone-repo') {
        if (!plan.repo) throw new Error('Clone plan missing repository URL.');
        await cloneVaultRepo(plan.vaultDir, plan.repo, plan.branch, env);
      } else if (action.kind === 'init-repo') {
        await mkdir(plan.vaultDir, { recursive: true });
        initializeFreshRepo(plan.vaultDir, plan.branch ?? 'main', env);
      } else if (action.kind === 'add-remote') {
        if (!plan.repo) throw new Error('Remote plan missing repository URL.');
        gitText(plan.vaultDir, ['remote', 'add', 'origin', plan.repo], env);
      } else if (action.kind === 'set-remote') {
        if (!plan.repo) throw new Error('Remote plan missing repository URL.');
        gitText(plan.vaultDir, ['remote', 'set-url', 'origin', plan.repo], env);
      } else if (action.kind === 'set-branch') {
        if (!plan.branch) throw new Error('Branch plan missing branch name.');
        switchVaultBranch(plan.vaultDir, plan.branch, env);
      } else if (action.kind === 'update-state') {
        if (state) {
          await saveKittoState(plan.home, { ...(state as State), memory: plan.nextMemory });
        } else {
          await saveState(stateFile(plan.home), { schema: CURRENT_SCHEMA, memory: plan.nextMemory } as State);
        }
      }
    }
    return { applied: true, plan, memory: plan.nextMemory };
  });
}

export async function planMemorySync(options: MemorySyncOptions = {}): Promise<MemorySyncPlan> {
  const env = options.env ?? process.env;
  const home = effectiveHome(options);
  const state = await readOptionalState(home, true);
  const { vaultDir, vaultSource } = resolveVaultDir(home, state, env, options.dir);
  if (!isVaultGitRepo(vaultDir, env)) {
    throw new Error(`Memory vault at ${vaultDir} is not initialized. Run "kitto memory init --apply" first.`);
  }
  assertCleanGitOpState(vaultDir, env);
  if (isHeadDetached(vaultDir, env)) {
    throw new Error(`Memory vault at ${vaultDir} is on a detached HEAD. Check out a branch before syncing.`);
  }
  if (options.branch !== undefined) assertValidBranchName(options.branch, env);

  const branch = options.branch?.trim() ?? currentBranch(vaultDir, env) ?? state?.memory?.branch ?? 'main';
  const originUrl = readOriginUrl(vaultDir, env);
  const remoteUrl = originUrl ?? state?.memory?.repo ?? null;
  const remoteName = remoteUrl ? 'origin' : null;
  assertVaultSeparation(vaultDir, remoteUrl ?? undefined, state, env);

  const pendingFiles = listPendingFiles(vaultDir, env);
  await scanPendingVaultFiles(vaultDir, pendingFiles, env);

  const localHead = currentHead(vaultDir, env);
  const remoteTarget = originUrl ? 'origin' : remoteUrl;
  const remoteHead = remoteTarget ? remoteBranchHead(vaultDir, remoteTarget, branch, env) : null;
  const cachedRemote = originUrl ? gitTryText(vaultDir, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`], env) : null;
  const hasRemoteTarget = remoteName !== null && remoteUrl !== null;

  if (hasRemoteTarget && localHead !== null && cachedRemote !== localHead) {
    const scanBase = cachedRemote ? mergeBaseOf(vaultDir, cachedRemote, localHead, env) : null;
    if (cachedRemote === null || scanBase !== localHead) {
      scanCommitRangeSecrets(vaultDir, scanBase, localHead, env);
    }
  }

  const actions: MemorySyncAction[] = [];
  if (pendingFiles.length > 0) {
    actions.push({ kind: 'scan-secrets', detail: `Scan ${pendingFiles.length} pending vault file(s) for literal secrets` });
    actions.push({ kind: 'commit-local', detail: `Commit ${pendingFiles.length} pending vault file(s) on ${branch}` });
  }
  if (hasRemoteTarget) {
    actions.push({ kind: 'fetch-remote', detail: `Fetch ${branch} from ${redactUrl(remoteUrl)}` });
    const remoteInLocalDb = remoteHead !== null && gitTryText(vaultDir, ['cat-file', '-t', `${remoteHead}^{commit}`], env) === 'commit';
    const knownBehind = remoteInLocalDb && localHead !== null && isAncestor(vaultDir, remoteHead, localHead, env);
    if (remoteHead !== null && remoteHead !== localHead && !knownBehind) {
      actions.push({
        kind: 'reconcile-remote',
        detail: `Reconcile ${branch} with remote ${remoteHead.slice(0, 7)} (fast-forward or JSONL/MD merge)`,
      });
    }
    const unchangedSinceCachedRemote =
      localHead !== null && cachedRemote !== null && localHead === cachedRemote && remoteHead !== null && pendingFiles.length === 0;
    const localAheadWithoutPush =
      localHead !== null &&
      !unchangedSinceCachedRemote &&
      (remoteHead === null || (remoteHead !== localHead && (!remoteInLocalDb || !isAncestor(vaultDir, localHead, remoteHead, env))));
    if (pendingFiles.length > 0 || localAheadWithoutPush) {
      if (!actions.some((action) => action.kind === 'scan-secrets')) {
        actions.push({ kind: 'scan-secrets', detail: `Scan unpushed commits on ${branch} for literal secrets` });
      }
      actions.push({ kind: 'push-remote', detail: `Push ${branch} to ${redactUrl(remoteUrl)}` });
    }
  }

  return {
    home,
    vaultDir,
    vaultSource,
    branch,
    remoteName,
    remoteUrl,
    localHead,
    remoteHead,
    pendingFiles,
    actions,
  };
}

async function resolveDivergedMerge(
  vaultDir: string,
  localHead: string,
  remoteHead: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  mergedJsonlFiles: string[];
  malformedJsonlFiles: MalformedJsonlArtifact[];
  reconciledJsonlEntries: ReconciledJsonlArtifact[];
  conflicts: string[];
}> {
  const base = mergeBaseOf(vaultDir, localHead, remoteHead, env);
  const localChanged = diffFilesBetween(vaultDir, base, localHead, env);
  const remoteChanged = diffFilesBetween(vaultDir, base, remoteHead, env);
  const mergeArgs = [
    ...gitAuthorPrefix(vaultDir, env),
    'merge',
    '--no-commit',
    '--no-ff',
    ...(base === null ? ['--allow-unrelated-histories'] : []),
    remoteHead,
  ];
  const mergeResult = runGitRaw(vaultDir, mergeArgs, env);
  if (mergeResult.error) throw mergeResult.error;
  const initialMergeHead = gitTryText(vaultDir, ['rev-parse', '--git-path', 'MERGE_HEAD'], env);
  const hasInitialMergeHead = Boolean(initialMergeHead && pathPresentSync(resolve(vaultDir, initialMergeHead)));
  if ((mergeResult.status !== 0 && mergeResult.status !== 1) || (mergeResult.status === 1 && !hasInitialMergeHead)) {
    if (hasInitialMergeHead) runGitRaw(vaultDir, ['merge', '--abort'], env);
    const detail = mergeResult.stderr ? mergeResult.stderr.toString('utf8').trim() : '';
    throw new Error(`git merge failed: ${detail || `exit ${mergeResult.status}`}`);
  }

  const mergedJsonlFiles: string[] = [];
  const malformedJsonlFiles: MalformedJsonlArtifact[] = [];
  const reconciledJsonlEntries: ReconciledJsonlArtifact[] = [];
  const conflicts: string[] = [];
  const hostLabel = env.KITTO_HOST?.trim() || hostname();
  const stamp = new Date().toISOString();
  const usedConflictPaths = new Set<string>();

  try {
    const unmerged = unmergedEntries(vaultDir, env);
    const jsonlTargets = new Set<string>();
    for (const path of unmerged.keys()) {
      if (path.toLowerCase().endsWith('.jsonl')) jsonlTargets.add(path);
    }
    for (const path of localChanged) {
      if (path.toLowerCase().endsWith('.jsonl') && remoteChanged.has(path)) jsonlTargets.add(path);
    }

    for (const relPath of [...jsonlTargets].sort()) {
      const wasUnmerged = unmerged.has(relPath);
      const localBytes =
        gitTryBytes(vaultDir, ['show', `:2:${relPath}`], env) ?? gitTryBytes(vaultDir, ['show', `${localHead}:${relPath}`], env);
      const remoteBytes =
        gitTryBytes(vaultDir, ['show', `:3:${relPath}`], env) ?? gitTryBytes(vaultDir, ['show', `${remoteHead}:${relPath}`], env);
      if (!wasUnmerged && localBytes === null && remoteBytes === null) continue;
      if (localBytes === null && remoteBytes === null) {
        gitText(vaultDir, ['rm', '-f', '--ignore-unmatch', '--', relPath], env);
        unmerged.delete(relPath);
        continue;
      }
      const merged = mergeJsonlDetailed(localBytes ? localBytes.toString('utf8') : '', remoteBytes ? remoteBytes.toString('utf8') : '');
      const fullPath = join(vaultDir, ...relPath.split('/'));
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, merged.content, 'utf8');
      gitText(vaultDir, ['add', '--', relPath], env);
      mergedJsonlFiles.push(relPath);
      if (merged.malformed.length > 0) {
        const rawLines = merged.malformed.map((entry) => entry.raw);
        const artifactRel = sidecarFilePath(vaultDir, relPath, 'malformed', hostLabel, stamp, usedConflictPaths);
        const fullArtifact = join(vaultDir, ...artifactRel.split('/'));
        await mkdir(dirname(fullArtifact), { recursive: true });
        await writeFile(fullArtifact, `${rawLines.join('\n')}\n`, 'utf8');
        gitText(vaultDir, ['add', '--', artifactRel], env);
        malformedJsonlFiles.push({ source: relPath, artifact: artifactRel, count: rawLines.length });
      }
      if (merged.reconciled.length > 0) {
        const losingLines = merged.reconciled.flatMap((item) => item.superseded.map((entry) => JSON.stringify(entry)));
        const artifactRel = conflictFilePath(vaultDir, relPath, hostLabel, stamp, usedConflictPaths);
        const fullArtifact = join(vaultDir, ...artifactRel.split('/'));
        await mkdir(dirname(fullArtifact), { recursive: true });
        await writeFile(fullArtifact, `${losingLines.join('\n')}\n`, 'utf8');
        gitText(vaultDir, ['add', '--', artifactRel], env);
        conflicts.push(artifactRel);
        reconciledJsonlEntries.push({
          source: relPath,
          artifact: artifactRel,
          ids: merged.reconciled.map((item) => item.id),
        });
      }
      unmerged.delete(relPath);
    }

    for (const relPath of [...unmerged.keys()].sort()) {
      const localBytes =
        gitTryBytes(vaultDir, ['show', `:2:${relPath}`], env) ?? gitTryBytes(vaultDir, ['show', `${localHead}:${relPath}`], env);
      const remoteBytes =
        gitTryBytes(vaultDir, ['show', `:3:${relPath}`], env) ?? gitTryBytes(vaultDir, ['show', `${remoteHead}:${relPath}`], env);
      if (localBytes !== null) {
        const fullPath = join(vaultDir, ...relPath.split('/'));
        await mkdir(dirname(fullPath), { recursive: true });
        await writeFile(fullPath, localBytes);
        gitText(vaultDir, ['add', '--', relPath], env);
      } else {
        gitText(vaultDir, ['rm', '-f', '--ignore-unmatch', '--', relPath], env);
      }
      if (remoteBytes !== null) {
        const conflictRel = conflictFilePath(vaultDir, relPath, hostLabel, stamp, usedConflictPaths);
        const fullConflict = join(vaultDir, ...conflictRel.split('/'));
        await mkdir(dirname(fullConflict), { recursive: true });
        await writeFile(fullConflict, remoteBytes);
        gitText(vaultDir, ['add', '--', conflictRel], env);
        conflicts.push(conflictRel);
      } else {
        conflicts.push(relPath);
      }
    }

    if (unmergedEntries(vaultDir, env).size > 0) {
      throw new Error('Vault merge left unresolved index entries.');
    }

    const mergeHeadPath = gitTryText(vaultDir, ['rev-parse', '--git-path', 'MERGE_HEAD'], env);
    if (mergeHeadPath && pathPresentSync(resolve(vaultDir, mergeHeadPath))) {
      gitText(vaultDir, [...gitAuthorPrefix(vaultDir, env), 'commit', '--no-edit'], env);
    }
    return { mergedJsonlFiles, malformedJsonlFiles, reconciledJsonlEntries, conflicts };
  } catch (error) {
    const mergeHeadPath = gitTryText(vaultDir, ['rev-parse', '--git-path', 'MERGE_HEAD'], env);
    if (mergeHeadPath && pathPresentSync(resolve(vaultDir, mergeHeadPath))) {
      runGitRaw(vaultDir, ['merge', '--abort'], env);
    }
    throw error;
  }
}

export async function applyMemorySync(plan: MemorySyncPlan, options: MemoryOptions = {}): Promise<MemorySyncResult> {
  const env = options.env ?? process.env;
  return locked(plan.home, async () => {
    const state = await readOptionalState(plan.home, false);
    assertVaultSeparation(plan.vaultDir, plan.remoteUrl ?? undefined, state, env);
    assertCleanGitOpState(plan.vaultDir, env);

    const livePending = listPendingFiles(plan.vaultDir, env);
    if (livePending.length !== plan.pendingFiles.length || livePending.some((file, index) => file !== plan.pendingFiles[index])) {
      throw new Error('Vault working tree changed since preview; rerun kitto memory sync to compute a fresh plan.');
    }

    let fetchedRemoteHead: string | null = null;
    const mergedJsonlFiles: string[] = [];
    const malformedJsonlFiles: MalformedJsonlArtifact[] = [];
    const reconciledJsonlEntries: ReconciledJsonlArtifact[] = [];
    const conflicts: string[] = [];
    let pushed = false;

    for (const action of plan.actions) {
      if (action.kind === 'scan-secrets') {
        await scanPendingVaultFiles(plan.vaultDir, livePending, env);
      } else if (action.kind === 'commit-local') {
        await scanPendingVaultFiles(plan.vaultDir, livePending, env);
        if (livePending.length > 0) {
          gitText(plan.vaultDir, ['add', '-A'], env);
          gitText(plan.vaultDir, commitVaultArgs(plan.vaultDir, 'kitto: sync memory vault', env), env);
        }
      } else if (action.kind === 'fetch-remote') {
        if (!plan.remoteName || !plan.remoteUrl) continue;
        if (!readOriginUrl(plan.vaultDir, env)) {
          gitText(plan.vaultDir, ['remote', 'add', 'origin', plan.remoteUrl], env);
        }
        const remoteOid = remoteBranchHead(plan.vaultDir, plan.remoteName, plan.branch, env);
        if (remoteOid) {
          gitText(
            plan.vaultDir,
            ['fetch', plan.remoteName, `refs/heads/${plan.branch}:refs/remotes/${plan.remoteName}/${plan.branch}`],
            env,
          );
          fetchedRemoteHead = gitTryText(plan.vaultDir, ['rev-parse', '--verify', `refs/remotes/${plan.remoteName}/${plan.branch}`], env);
        }
      } else if (action.kind === 'reconcile-remote') {
        if (!fetchedRemoteHead) continue;
        const head = currentHead(plan.vaultDir, env);
        if (!head) {
          gitText(plan.vaultDir, ['checkout', '-B', plan.branch, fetchedRemoteHead], env);
        } else if (head === fetchedRemoteHead || isAncestor(plan.vaultDir, fetchedRemoteHead, head, env)) {
          continue;
        } else if (isAncestor(plan.vaultDir, head, fetchedRemoteHead, env)) {
          gitText(plan.vaultDir, ['merge', '--ff-only', fetchedRemoteHead], env);
        } else {
          const resolved = await resolveDivergedMerge(plan.vaultDir, head, fetchedRemoteHead, env);
          mergedJsonlFiles.push(...resolved.mergedJsonlFiles);
          malformedJsonlFiles.push(...resolved.malformedJsonlFiles);
          reconciledJsonlEntries.push(...resolved.reconciledJsonlEntries);
          conflicts.push(...resolved.conflicts);
        }
      } else if (action.kind === 'push-remote') {
        if (!plan.remoteName) continue;
        const head = currentHead(plan.vaultDir, env);
        if (!head) continue;
        if (fetchedRemoteHead === head) continue;
        scanCommitRangeSecrets(plan.vaultDir, fetchedRemoteHead, head, env);
        gitText(plan.vaultDir, ['push', '-u', plan.remoteName, `HEAD:refs/heads/${plan.branch}`], env);
        pushed = true;
      }
    }

    return {
      applied: true,
      plan,
      commit: currentHead(plan.vaultDir, env),
      mergedJsonlFiles,
      malformedJsonlFiles,
      reconciledJsonlEntries,
      conflicts,
      pushed,
    };
  });
}

function resolveProjectInfo(
  cwd: string,
  env: NodeJS.ProcessEnv,
): {
  cwd: string;
  key: string;
  kind: 'remote' | 'local' | 'dir';
  legacyPath: string;
  legacyExists: boolean;
} {
  const resolvedCwd = canonicalTarget(cwd);
  const cwdLegacy = join(resolvedCwd, '.pi', 'hindsight.jsonl');
  const rawCommon = gitTryText(resolvedCwd, ['rev-parse', '--git-common-dir'], env);
  if (!rawCommon) {
    const base = sanitizeSlug(basename(resolvedCwd), 'dir');
    const hash = createHash('sha256').update(resolvedCwd).digest('hex').slice(0, 12);
    const existsCwd = pathPresentSync(cwdLegacy) && lstatSync(cwdLegacy).isFile();
    return {
      cwd: resolvedCwd,
      key: `dir-${base}-${hash}`,
      kind: 'dir',
      legacyPath: cwdLegacy,
      legacyExists: existsCwd,
    };
  }
  const commonDir = canonicalTarget(resolve(resolvedCwd, rawCommon));
  const rawTop = gitTryText(resolvedCwd, ['rev-parse', '--show-toplevel'], env);
  const toplevel = rawTop ? canonicalTarget(resolve(resolvedCwd, rawTop)) : null;
  const repoRoot = basename(commonDir) === '.git' ? canonicalTarget(dirname(commonDir)) : (toplevel ?? commonDir);
  const legacyRoot = toplevel ?? repoRoot;

  let remote = gitTryText(resolvedCwd, ['config', '--get', 'remote.origin.url'], env);
  if (!remote) {
    const remotesRaw = gitTryText(resolvedCwd, ['remote'], env);
    if (remotesRaw) {
      for (const name of remotesRaw
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)) {
        const candidate = gitTryText(resolvedCwd, ['config', '--get', `remote.${name}.url`], env);
        if (candidate) {
          remote = candidate;
          break;
        }
      }
    }
  }

  const normalized = remote ? normalizeRemoteUrl(remote) : '';
  const key = normalized
    ? `${sanitizeSlug(normalized, 'repo')}-${createHash('sha256').update(normalized).digest('hex').slice(0, 8)}`
    : `local-${sanitizeSlug(basename(repoRoot), 'repo')}-${createHash('sha256').update(repoRoot).digest('hex').slice(0, 12)}`;
  const kind: 'remote' | 'local' = normalized ? 'remote' : 'local';

  const rootLegacy = join(legacyRoot, '.pi', 'hindsight.jsonl');
  const cwdExists = pathPresentSync(cwdLegacy) && lstatSync(cwdLegacy).isFile();
  const rootExists = pathPresentSync(rootLegacy) && lstatSync(rootLegacy).isFile();
  return {
    cwd: resolvedCwd,
    key,
    kind,
    legacyPath: cwdExists ? cwdLegacy : rootLegacy,
    legacyExists: cwdExists || rootExists,
  };
}

const ARTIFACT_STEM_RE = /^(.+)\.(conflict|malformed)-.+$/u;

function parseArtifactPath(relPath: string): { kind: 'conflict' | 'malformed'; baseRelPath: string } | null {
  const normalized = relPath.replace(/\\/gu, '/').replace(/^\.\//u, '');
  const dir = dirname(normalized);
  const name = basename(normalized);
  const ext = extname(name);
  const stemWithMarker = ext ? name.slice(0, -ext.length) : name;
  const match = ARTIFACT_STEM_RE.exec(stemWithMarker);
  if (!match) return null;
  const [, stem, kind] = match;
  const baseName = `${stem}${ext}`;
  const baseRelPath = dir === '.' ? baseName : `${dir}/${baseName}`;
  return { kind: kind as 'conflict' | 'malformed', baseRelPath };
}

export async function listVaultConflicts(vaultDir: string): Promise<string[]> {
  if (!pathPresentSync(vaultDir) || !lstatSync(vaultDir).isDirectory()) return [];
  const found: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile() && parseArtifactPath(rel) !== null) {
        found.push(rel);
      }
    }
  };
  await walk(vaultDir, '');
  return found.sort(compareStrings);
}

async function fileSha256(fullPath: string): Promise<string | null> {
  if (!pathPresentSync(fullPath)) return null;
  const content = await readFile(fullPath);
  return createHash('sha256').update(content).digest('hex');
}

export async function planMemoryResolve(options: MemoryResolveOptions = {}): Promise<MemoryResolvePlan> {
  const env = options.env ?? process.env;
  const home = effectiveHome(options);
  const state = await readOptionalState(home, true);
  const { vaultDir, vaultSource } = resolveVaultDir(home, state, env, options.dir);
  const keep = options.keep ?? 'local';
  if (keep !== 'local' && keep !== 'remote') throw new Error(`Invalid --keep value: ${keep}. Expected local or remote.`);
  if (!pathPresentSync(vaultDir) || !lstatSync(vaultDir).isDirectory()) {
    throw new Error(`Memory vault directory does not exist: ${vaultDir}`);
  }
  const outstanding = await listVaultConflicts(vaultDir);
  const outstandingSet = new Set(outstanding);

  const requestedPaths = options.paths ?? [];
  if (options.all && requestedPaths.length > 0) {
    throw new Error('Choose either --all or explicit artifact paths for memory resolve.');
  }
  if (options.all && keep === 'remote') {
    throw new Error('Refusing --all with --keep remote: select each conflict artifact explicitly when replacing local files.');
  }

  let selected: string[] = [];
  if (options.all) {
    selected = [...outstanding];
  } else if (requestedPaths.length > 0) {
    const seen = new Set<string>();
    for (const raw of requestedPaths) {
      const normalized = raw.replace(/\\/gu, '/').replace(/^\.\//u, '');
      const full = join(vaultDir, ...normalized.split('/'));
      if (!isSameOrWithin(full, vaultDir) || sameLocation(full, vaultDir)) {
        throw new Error(`Artifact path escapes the memory vault: ${raw}`);
      }
      if (!outstandingSet.has(normalized)) {
        throw new Error(`Not a vault conflict or malformed artifact: ${raw}`);
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        selected.push(normalized);
      }
    }
    selected.sort(compareStrings);
  }

  const actions: MemoryResolveAction[] = [];
  const replacedTargets = new Set<string>();
  for (const artifact of selected) {
    const parsed = parseArtifactPath(artifact);
    if (!parsed) throw new Error(`Not a vault conflict or malformed artifact: ${artifact}`);
    const artifactHash = await fileSha256(join(vaultDir, ...artifact.split('/')));
    if (artifactHash === null) throw new Error(`Vault artifact disappeared while planning: ${artifact}`);
    if (keep === 'remote') {
      if (parsed.kind !== 'conflict' || parsed.baseRelPath.toLowerCase().endsWith('.jsonl')) {
        throw new Error(
          `Cannot use --keep remote on ${artifact}: inspect and fold entries manually, then retire the sidecar with --keep local.`,
        );
      }
      if (replacedTargets.has(parsed.baseRelPath)) {
        throw new Error(`Multiple conflict artifacts target ${parsed.baseRelPath}; pick one artifact for --keep remote.`);
      }
      replacedTargets.add(parsed.baseRelPath);
      const targetHash = await fileSha256(join(vaultDir, ...parsed.baseRelPath.split('/')));
      actions.push({
        kind: 'replace-with-remote',
        artifact,
        artifactHash,
        target: parsed.baseRelPath,
        targetHash,
        detail: `Replace ${parsed.baseRelPath} with ${artifact} and remove ${artifact}`,
      });
    } else {
      actions.push({
        kind: 'remove-artifact',
        artifact,
        artifactHash,
        detail: `Keep local file and remove ${artifact}`,
      });
    }
  }

  return {
    home,
    vaultDir,
    vaultSource,
    keep,
    outstanding,
    actions,
  };
}

export async function applyMemoryResolve(plan: MemoryResolvePlan, options: MemoryOptions = {}): Promise<MemoryResolveResult> {
  const env = options.env ?? process.env;
  if (plan.actions.length === 0) {
    throw new Error('Nothing selected to resolve. Pass artifact path(s) or --all (with --keep local).');
  }
  return locked(plan.home, async () => {
    const state = await readOptionalState(plan.home, false);
    assertVaultSeparation(plan.vaultDir, undefined, state, env);
    const liveArtifacts = new Set(await listVaultConflicts(plan.vaultDir));
    for (const action of plan.actions) {
      if (!liveArtifacts.has(action.artifact)) {
        throw new Error(`Vault artifact changed since preview (${action.artifact}); rerun kitto memory resolve.`);
      }
      const liveArtifactHash = await fileSha256(join(plan.vaultDir, ...action.artifact.split('/')));
      if (liveArtifactHash !== action.artifactHash) {
        throw new Error(`Vault artifact content changed since preview (${action.artifact}); rerun kitto memory resolve.`);
      }
      if (action.kind === 'replace-with-remote' && action.target) {
        const liveTargetHash = await fileSha256(join(plan.vaultDir, ...action.target.split('/')));
        if (liveTargetHash !== (action.targetHash ?? null)) {
          throw new Error(`Target file changed since preview (${action.target}); rerun kitto memory resolve.`);
        }
      }
    }
    const resolved: string[] = [];
    for (const action of plan.actions) {
      const artifactFull = join(plan.vaultDir, ...action.artifact.split('/'));
      if (action.kind === 'replace-with-remote' && action.target) {
        const targetFull = join(plan.vaultDir, ...action.target.split('/'));
        const content = await readFile(artifactFull);
        await mkdir(dirname(targetFull), { recursive: true });
        await writeFile(targetFull, content);
      }
      await rm(artifactFull, { force: false });
      resolved.push(action.artifact);
    }
    const remaining = await listVaultConflicts(plan.vaultDir);
    return {
      applied: true,
      plan,
      resolved,
      remaining,
    };
  });
}

export function formatMemoryResolvePlan(plan: MemoryResolvePlan, apply: boolean): string[] {
  const lines = [
    `Memory vault resolve${apply ? '' : ' preview (no writes)'}: ${plan.vaultDir} (keep=${plan.keep})`,
    `Outstanding artifacts: ${plan.outstanding.length === 0 ? 'none' : plan.outstanding.length}`,
  ];
  if (plan.actions.length === 0) {
    for (const item of plan.outstanding) lines.push(`  - outstanding: ${item}`);
    if (plan.outstanding.length > 0) {
      lines.push('Specify path(s) or --all (with --keep local) and rerun with --apply to retire artifacts.');
    }
  } else {
    for (const action of plan.actions) lines.push(`  - ${action.kind}: ${action.detail}`);
    if (!apply) lines.push('Preview only: rerun with --apply to execute the resolve plan.');
  }
  return lines;
}

export async function memoryStatus(options: MemoryStatusOptions = {}): Promise<MemoryStatus> {
  const env = options.env ?? process.env;
  const home = effectiveHome(options);
  const cwd = options.cwd ?? process.cwd();
  const state = await readOptionalState(home, true);
  const resolved = resolveVaultDir(home, state, env);
  const vaultSource = resolved.vaultSource === 'flag' ? 'default' : resolved.vaultSource;
  const vaultDir = resolved.vaultDir;
  const exists = pathPresentSync(vaultDir);
  const initialized = isVaultGitRepo(vaultDir, env);
  const originUrl = initialized ? readOriginUrl(vaultDir, env) : null;
  const repo = originUrl ?? state?.memory?.repo ?? null;
  const sepError = separationError(vaultDir, repo ?? undefined, state, env);

  const branch = initialized ? (currentBranch(vaultDir, env) ?? state?.memory?.branch ?? null) : (state?.memory?.branch ?? null);
  if (options.checkRemote && initialized && originUrl && branch) {
    gitTryText(vaultDir, ['fetch', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`], env);
  }
  const head = initialized ? currentHead(vaultDir, env) : null;
  const pendingFiles = initialized ? listPendingFiles(vaultDir, env) : [];
  const upstream = initialized
    ? (gitTryText(vaultDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], env) ??
      (branch && gitTryText(vaultDir, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`], env) ? `origin/${branch}` : null))
    : null;

  let ahead = 0;
  let behind = 0;
  if (initialized && head && upstream) {
    const counts = gitTryText(vaultDir, ['rev-list', '--left-right', '--count', `${head}...${upstream}`], env);
    if (counts) {
      const [left, right] = counts.split(/\s+/u).map((part) => Number(part));
      if (Number.isFinite(left)) ahead = left;
      if (Number.isFinite(right)) behind = right;
    }
  }

  let lastFetchedAt: string | null = null;
  if (initialized) {
    const fetchHeadRel = gitTryText(vaultDir, ['rev-parse', '--git-path', 'FETCH_HEAD'], env);
    if (fetchHeadRel) {
      const fetchHeadFull = resolve(vaultDir, fetchHeadRel);
      if (pathPresentSync(fetchHeadFull)) {
        const st = lstatSync(fetchHeadFull);
        if (st.isFile()) lastFetchedAt = new Date(st.mtimeMs).toISOString();
      }
    }
  }

  return {
    home,
    vaultDir,
    vaultSource,
    exists,
    initialized,
    separationError: sepError,
    git: {
      repo: repo ? redactUrl(repo) : null,
      branch,
      head,
      upstream,
      dirty: pendingFiles.length > 0,
      pendingFiles,
      ahead,
      behind,
      diverged: ahead > 0 && behind > 0,
      lastFetchedAt,
    },
    project: resolveProjectInfo(cwd, env),
    conflicts: await listVaultConflicts(vaultDir),
  };
}

export function formatMemoryInitPlan(plan: MemoryInitPlan, apply: boolean): string[] {
  const lines = [
    `Memory vault init${apply ? '' : ' preview (no writes)'}: ${plan.vaultDir} (${plan.vaultSource})`,
    ...plan.actions.map((action) => `  - ${action.kind}: ${action.detail}`),
  ];
  if (!apply) lines.push('Preview only: rerun with --apply to initialize the vault and update state.json.');
  return lines;
}

export function formatMemorySyncPlan(plan: MemorySyncPlan, apply: boolean): string[] {
  const lines = [
    `Memory vault sync${apply ? '' : ' preview (no writes)'}: ${plan.vaultDir} (${plan.branch})`,
    `Remote: ${plan.remoteUrl ? redactUrl(plan.remoteUrl) : '(local-only; no remote configured)'}`,
  ];
  if (plan.actions.length === 0) {
    lines.push('  - clean: no local changes and no remote configured');
  } else {
    for (const action of plan.actions) lines.push(`  - ${action.kind}: ${action.detail}`);
  }
  if (!apply) lines.push('Preview only: rerun with --apply to execute the sync plan.');
  return lines;
}

export function formatMemoryStatus(status: MemoryStatus): string {
  const syncSummary = !status.initialized
    ? 'not initialized'
    : `dirty=${status.git.dirty ? `yes (${status.git.pendingFiles.length})` : 'no'}, ahead=${status.git.ahead}, behind=${status.git.behind}${status.git.diverged ? ' (diverged)' : ''}`;
  const lines = [
    `Memory vault: ${status.vaultDir} (source: ${status.vaultSource}, ${status.initialized ? 'git repository' : status.exists ? 'uninitialized directory' : 'missing'})`,
    `Git remote: ${status.git.repo ?? '(none; offline local-only)'}`,
    `Git branch: ${status.git.branch ?? '(none)'}${status.git.head ? ` @ ${status.git.head.slice(0, 7)}` : ''}${status.git.upstream ? ` (tracking ${status.git.upstream})` : ''}`,
    `Git status: ${syncSummary}`,
    `Conflicts: ${status.conflicts.length === 0 ? 'none' : `${status.conflicts.length} (${status.conflicts.join(', ')})`}`,
    `Project key: ${status.project.key} (${status.project.kind})`,
    `Legacy hindsight: ${status.project.legacyExists ? `present at ${status.project.legacyPath}` : `none (${status.project.legacyPath})`}`,
  ];
  if (status.separationError) lines.push(`Separation error: ${status.separationError}`);
  return lines.join('\n');
}

function parseInitFlags(args: string[]): { dir?: string; repo?: string; branch?: string; apply: boolean; json: boolean } {
  let dir: string | undefined;
  let repo: string | undefined;
  let branch: string | undefined;
  let apply = false;
  let check = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply') apply = true;
    else if (arg === '--check') check = true;
    else if (arg === '--json') json = true;
    else if (arg === '--dir' || arg === '--repo' || arg === '--branch') {
      const value = args[++i];
      if (value === undefined || value.startsWith('-')) throw new Error(`Missing value for ${arg}.`);
      if (arg === '--dir') dir = value;
      else if (arg === '--repo') repo = value;
      else branch = value;
    } else throw new Error(`Unknown memory init option: ${arg}. Use kitto memory --help.`);
  }
  if (apply && check) throw new Error('Choose either --check or --apply for memory init.');
  return { dir, repo, branch, apply, json };
}

function parseSyncFlags(args: string[]): { apply: boolean; check: boolean; json: boolean } {
  let apply = false;
  let check = false;
  let json = false;
  for (const arg of args) {
    if (arg === '--apply') apply = true;
    else if (arg === '--check') check = true;
    else if (arg === '--json') json = true;
    else throw new Error(`Unknown memory sync option: ${arg}. Use kitto memory --help.`);
  }
  if (apply && check) throw new Error('Choose either --check or --apply for memory sync.');
  return { apply, check, json };
}

function parseResolveFlags(args: string[]): {
  keep: 'local' | 'remote';
  all: boolean;
  paths: string[];
  apply: boolean;
  json: boolean;
} {
  let keep: 'local' | 'remote' = 'local';
  let all = false;
  let apply = false;
  let check = false;
  let json = false;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--apply') apply = true;
    else if (arg === '--check') check = true;
    else if (arg === '--json') json = true;
    else if (arg === '--all') all = true;
    else if (arg === '--keep') {
      const value = args[++i];
      if (value !== 'local' && value !== 'remote') {
        throw new Error(`Invalid --keep value: ${value ?? '(missing)'}. Expected local or remote.`);
      }
      keep = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown memory resolve option: ${arg}. Use kitto memory --help.`);
    } else {
      paths.push(arg);
    }
  }
  if (apply && check) throw new Error('Choose either --check or --apply for memory resolve.');
  return { keep, all, paths, apply, json };
}

export async function memoryCommand(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    console.log(MEMORY_USAGE);
    return;
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log(MEMORY_USAGE);
    return;
  }
  if (subcommand === 'init') {
    const opts = parseInitFlags(rest);
    const plan = await planMemoryInit({ dir: opts.dir, repo: opts.repo, branch: opts.branch });
    if (!opts.apply) {
      if (opts.json) console.log(JSON.stringify({ applied: false, plan }, null, 2));
      else for (const line of formatMemoryInitPlan(plan, false)) console.log(line);
      return;
    }
    const result = await applyMemoryInit(plan);
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const line of formatMemoryInitPlan(plan, true)) console.log(line);
      console.log(`Memory vault initialized at ${result.memory.dir}.`);
    }
    return;
  }
  if (subcommand === 'status') {
    let json = false;
    let checkRemote = false;
    for (const arg of rest) {
      if (arg === '--json') json = true;
      else if (arg === '--check-remote') checkRemote = true;
      else throw new Error(`Unknown memory status option: ${arg}. Use kitto memory --help.`);
    }
    const status = await memoryStatus({ checkRemote });
    console.log(json ? JSON.stringify(status, null, 2) : formatMemoryStatus(status));
    return;
  }
  if (subcommand === 'sync') {
    const opts = parseSyncFlags(rest);
    const plan = await planMemorySync();
    if (!opts.apply) {
      if (opts.json) console.log(JSON.stringify({ applied: false, plan }, null, 2));
      else for (const line of formatMemorySyncPlan(plan, false)) console.log(line);
      return;
    }
    const result = await applyMemorySync(plan);
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const line of formatMemorySyncPlan(plan, true)) console.log(line);
      if (result.mergedJsonlFiles.length) console.log(`Merged JSONL: ${result.mergedJsonlFiles.join(', ')}`);
      for (const item of result.malformedJsonlFiles) {
        console.log(`Skipped ${item.count} malformed JSONL line(s) in ${item.source}; preserved raw lines in ${item.artifact}`);
      }
      for (const item of result.reconciledJsonlEntries) {
        console.log(
          `Reconciled divergent JSONL id(s) in ${item.source} (${item.ids.join(', ')}): losing entries preserved in ${item.artifact}`,
        );
      }
      if (result.conflicts.length) console.log(`Conflict files preserved: ${result.conflicts.join(', ')}`);
      if (result.pushed) console.log(`Pushed ${plan.branch} to ${redactUrl(plan.remoteUrl ?? 'origin')}.`);
      else if (result.commit) console.log(`Vault at ${result.commit.slice(0, 7)}.`);
    }
    return;
  }
  if (subcommand === 'resolve') {
    const opts = parseResolveFlags(rest);
    const plan = await planMemoryResolve({ keep: opts.keep, all: opts.all, paths: opts.paths });
    if (!opts.apply) {
      if (opts.json) console.log(JSON.stringify({ applied: false, plan }, null, 2));
      else for (const line of formatMemoryResolvePlan(plan, false)) console.log(line);
      return;
    }
    const result = await applyMemoryResolve(plan);
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const line of formatMemoryResolvePlan(plan, true)) console.log(line);
      console.log(
        `Resolved ${result.resolved.length} artifact(s); ${result.remaining.length} remaining. Run kitto memory sync --apply to commit and push.`,
      );
    }
    return;
  }
  throw new Error(`Unknown memory command: ${subcommand}. Use kitto memory --help.`);
}
