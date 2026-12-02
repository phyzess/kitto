import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

type Command = 'add' | 'recall' | 'search' | 'promote' | 'archive' | 'redact' | 'migrate' | 'project-key';
type EntryScope = 'project' | 'global';
type QueryScope = EntryScope | 'all';
type HostName = 'pi' | 'codex' | 'dsh' | 'agy' | 'unknown';
type ProjectKind = 'remote' | 'local' | 'dir';
type DocTier = 'adrs' | 'notes' | 'handoffs';

type ParsedOptions = {
  command: Command;
  context: string;
  insight: string;
  tags: string;
  files: string;
  keyword: string;
  targetId: string;
  promotedTo: string;
  reason: string;
  supersedes: string;
  scope: QueryScope | undefined;
  host: HostName | undefined;
  includeArchived: boolean;
  includeDocs: boolean;
  checkRemote: boolean;
  limit: number;
  dir: string;
  vault: string | undefined;
  json: boolean;
};

type DocSearchMatch = {
  kind: 'doc';
  scope: EntryScope;
  tier: DocTier;
  path: string;
  title: string;
  snippet: string;
};

type HindsightRecord = Record<string, unknown> & {
  id: string;
  timestamp: string;
  host?: HostName;
  scope?: EntryScope;
  context?: string;
  insight?: string;
  tags?: string[];
  file_paths?: string[];
  supersedes?: string;
  archived?: boolean;
  promoted_to?: string;
};

type HindsightEntry = {
  id: string;
  timestamp: string;
  host: HostName;
  scope: EntryScope;
  context: string;
  insight: string;
  tags: string[];
  file_paths: string[];
  supersedes?: string;
  archived?: boolean;
  promoted_to?: string;
};

type TombstoneRecord = {
  id: string;
  timestamp: string;
  archived: true;
  promoted_to?: string;
};

type ProjectIdentity = {
  key: string;
  kind: ProjectKind;
  root: string;
  legacyRoot: string;
  commonDir: string | null;
  remote: string | null;
  normalizedRemote: string | null;
};

type LoadedLine = {
  record: Record<string, unknown>;
  seq: number;
};

type ReadResult = {
  records: LoadedLine[];
  malformed: number;
  missing: boolean;
};

const USAGE = `Usage: hindsight.ts <command> [options]

Commands:
  add --context <text> --insight <text> [--tags <a,b>] [--files <p1,p2>] [--scope project|global] [--host pi|codex|dsh|agy|unknown] [--supersedes <id>] [--dir <repo>] [--vault <dir>] [--json]
  recall [--limit <n>] [--scope project|global|all] [--include-archived] [--check-remote] [--dir <repo>] [--vault <dir>] [--json]
  search <keyword> [--limit <n>] [--scope project|global|all] [--include-archived] [--include-docs] [--dir <repo>] [--vault <dir>] [--json]
  promote <id> [--dir <repo>] [--vault <dir>] [--json]
  archive <id> [--promoted-to <ref>] [--scope project|global] [--dir <repo>] [--vault <dir>] [--json]
  redact <id> [--reason <text>] [--scope project|global] [--dir <repo>] [--vault <dir>] [--json]
  migrate [--dir <repo>] [--vault <dir>] [--json]
  project-key [--dir <repo>] [--vault <dir>] [--json]

Options:
  -h, --help      Show this help
  --dir <repo>    Target directory or repository (default: current directory)
  --vault <dir>   Vault directory override (default: $KITTO_VAULT_DIR, state.json memory.dir, or $KITTO_HOME/vault)
  --json          Print JSON output

Exit codes: 0 success, 2 usage error, 1 storage error.`;

class UsageError extends Error {
  readonly exitCode = 2;
}

type ParseResult = ParsedOptions | number;

function fail(message: string): never {
  throw new UsageError(message);
}

function showHelp(): number {
  process.stdout.write(`${USAGE}\n`);
  return 0;
}

function isCommand(value: string): value is Command {
  return (
    value === 'add' ||
    value === 'recall' ||
    value === 'search' ||
    value === 'promote' ||
    value === 'archive' ||
    value === 'redact' ||
    value === 'migrate' ||
    value === 'project-key'
  );
}

function isHostName(value: unknown): value is HostName {
  return value === 'pi' || value === 'codex' || value === 'dsh' || value === 'agy' || value === 'unknown';
}

function isEntryScope(value: string): value is EntryScope {
  return value === 'project' || value === 'global';
}

function isQueryScope(value: string): value is QueryScope {
  return value === 'project' || value === 'global' || value === 'all';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseLimit(raw: string): number {
  if (!/^\d+$/u.test(raw)) fail(`invalid --limit value: ${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) fail(`invalid --limit value: ${raw}`);
  return value;
}

function hasGitEntry(dir: string): boolean {
  try {
    const entry = statSync(join(dir, '.git'));
    return entry.isFile() || entry.isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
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

function sameLocation(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return canonicalLocation(a) === canonicalLocation(b);
}

function findProjectRoot(start: string): string {
  const fallback = resolve(start);
  let current = fallback;
  while (!hasGitEntry(current)) {
    const parent = dirname(current);
    if (sameLocation(current, parent)) return fallback;
    current = parent;
  }
  return current;
}

function ensureDirectory(path: string, flagName: string): string {
  const resolved = resolve(path);
  try {
    if (!statSync(resolved).isDirectory()) fail(`${flagName} is not a directory: ${resolved}`);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') fail(`${flagName} directory does not exist: ${resolved}`);
    throw error;
  }
  return resolved;
}

function parseArguments(argv: readonly string[]): ParseResult {
  const first = argv[0];
  if (first === '-h' || first === '--help') return showHelp();
  if (first === undefined) fail(`missing subcommand\n\n${USAGE}`);
  if (!isCommand(first)) fail(`unknown subcommand: ${first}\n\n${USAGE}`);

  let context = '';
  let insight = '';
  let tags = '';
  let files = '';
  let keyword = '';
  let targetId = '';
  let promotedTo = '';
  let reason = '';
  let supersedes = '';
  let scope: QueryScope | undefined;
  let host: HostName | undefined;
  let includeArchived = false;
  let includeDocs = false;
  let checkRemote = false;
  let limit = first === 'recall' ? 20 : 10;
  let dir: string | undefined;
  let vault: string | undefined;
  let json = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') return showHelp();
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--include-archived') {
      if (first !== 'recall' && first !== 'search') fail('--include-archived is only valid with recall or search');
      includeArchived = true;
      continue;
    }
    if (arg === '--include-docs') {
      if (first !== 'search') fail('--include-docs is only valid with search');
      includeDocs = true;
      continue;
    }
    if (arg === '--check-remote') {
      if (first !== 'recall') fail('--check-remote is only valid with recall');
      checkRemote = true;
      continue;
    }

    const nextValue = (): string => {
      const value = argv[index + 1];
      if (value === undefined || value === '-h' || value === '--help' || value.startsWith('--')) fail(`${arg} requires a value`);
      index += 1;
      return value;
    };

    if (arg === '--dir') {
      const value = nextValue();
      if (value.trim().length === 0) fail('--dir requires a non-empty value');
      dir = ensureDirectory(value, '--dir');
    } else if (arg === '--vault') {
      const value = nextValue();
      if (value.trim().length === 0) fail('--vault requires a non-empty value');
      vault = resolve(value);
    } else if (arg === '--context') {
      if (first !== 'add') fail('--context is only valid with add');
      context = nextValue();
    } else if (arg === '--insight') {
      if (first !== 'add') fail('--insight is only valid with add');
      insight = nextValue();
    } else if (arg === '--tags') {
      if (first !== 'add') fail('--tags is only valid with add');
      tags = nextValue();
    } else if (arg === '--files') {
      if (first !== 'add') fail('--files is only valid with add');
      files = nextValue();
    } else if (arg === '--host') {
      if (first !== 'add') fail('--host is only valid with add');
      const value = nextValue();
      if (!isHostName(value)) fail(`invalid --host value: ${value}`);
      host = value;
    } else if (arg === '--supersedes') {
      if (first !== 'add') fail('--supersedes is only valid with add');
      const value = nextValue();
      if (value.trim().length === 0) fail('--supersedes requires a non-empty id');
      supersedes = value.trim();
    } else if (arg === '--scope') {
      const value = nextValue();
      if (first === 'add' || first === 'archive' || first === 'redact') {
        if (!isEntryScope(value)) fail(`invalid --scope value for ${first}: ${value}`);
        scope = value;
      } else if (first === 'recall' || first === 'search') {
        if (!isQueryScope(value)) fail(`invalid --scope value for ${first}: ${value}`);
        scope = value;
      } else {
        fail(`--scope is not valid with ${first}`);
      }
    } else if (arg === '--promoted-to') {
      if (first !== 'archive') fail('--promoted-to is only valid with archive');
      const value = nextValue();
      if (value.trim().length === 0) fail('--promoted-to requires a non-empty value');
      promotedTo = value.trim();
    } else if (arg === '--reason') {
      if (first !== 'redact') fail('--reason is only valid with redact');
      const value = nextValue();
      if (value.trim().length === 0) fail('--reason requires a non-empty value');
      reason = value.trim();
    } else if (arg === '--limit') {
      if (first !== 'recall' && first !== 'search') fail(`--limit is not valid with ${first}`);
      limit = parseLimit(nextValue());
    } else if (first === 'search' && !arg.startsWith('-') && keyword.length === 0) {
      keyword = arg;
    } else if ((first === 'promote' || first === 'archive' || first === 'redact') && !arg.startsWith('-') && targetId.length === 0) {
      targetId = arg;
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }

  if (first === 'add') {
    if (context.trim().length === 0) fail('add requires a non-empty --context');
    if (insight.trim().length === 0) fail('add requires a non-empty --insight');
  }
  if (first === 'search' && keyword.trim().length === 0) fail('search requires a non-empty keyword');
  if ((first === 'promote' || first === 'archive' || first === 'redact') && targetId.trim().length === 0) {
    fail(`${first} requires a non-empty id`);
  }

  return {
    command: first,
    context,
    insight,
    tags,
    files,
    keyword,
    targetId: targetId.trim(),
    promotedTo,
    reason,
    supersedes,
    scope,
    host,
    includeArchived,
    includeDocs,
    checkRemote,
    limit,
    dir: dir ?? resolve(process.cwd()),
    vault,
    json,
  };
}

function parseList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function resolveKittoHome(): string {
  const envHome = process.env.KITTO_HOME;
  if (typeof envHome === 'string' && envHome.trim().length > 0) return resolve(envHome);
  const envXdg = process.env.XDG_DATA_HOME;
  const dataHome = typeof envXdg === 'string' && envXdg.trim().length > 0 ? resolve(envXdg) : join(homedir(), '.local', 'share');
  return resolve(dataHome, 'kitto');
}

function resolveVaultDir(vaultFlag: string | undefined): string {
  if (vaultFlag !== undefined) return vaultFlag;
  const envVault = process.env.KITTO_VAULT_DIR;
  if (typeof envVault === 'string' && envVault.trim().length > 0) return resolve(envVault);

  const kittoHome = resolveKittoHome();
  const statePath = join(kittoHome, 'state.json');
  let rawState: string;
  try {
    rawState = readFileSync(statePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return join(kittoHome, 'vault');
    throw error;
  }

  const parsed = JSON.parse(rawState) as unknown;
  if (
    isPlainRecord(parsed) &&
    isPlainRecord(parsed.memory) &&
    typeof parsed.memory.dir === 'string' &&
    parsed.memory.dir.trim().length > 0
  ) {
    return resolve(kittoHome, parsed.memory.dir);
  }
  return join(kittoHome, 'vault');
}

function cleanGitEnv(allowProtocol = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.LC_ALL = 'C';
  if (!allowProtocol) env.GIT_ALLOW_PROTOCOL = '';
  env.GIT_TERMINAL_PROMPT = '0';
  if (process.env.GIT_CONFIG_NOSYSTEM === '1') env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function runGit(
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

function normalizeRemoteUrl(raw: string): string {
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

function sanitizeSlug(value: string, fallback: string): string {
  const sanitized = value
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/\.{2,}/gu, '.')
    .replace(/-{2,}/gu, '-')
    .replace(/^[._-]+|[._-]+$/gu, '');
  const capped = sanitized.slice(0, 64).replace(/[._-]+$/u, '');
  return capped.length > 0 ? capped : fallback;
}

function readGitRemote(dir: string): string | null {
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

function resolveProjectIdentity(dir: string): ProjectIdentity {
  const resolvedDir = resolve(dir);
  const baseDir = canonicalLocation(resolvedDir);
  const rawCommonDir = runGit(baseDir, ['rev-parse', '--git-common-dir']);
  if (rawCommonDir === null || rawCommonDir.length === 0) {
    const base = sanitizeSlug(basename(baseDir), 'dir');
    const hash = sha256(baseDir).slice(0, 12);
    return {
      key: `dir-${base}-${hash}`,
      kind: 'dir',
      root: baseDir,
      legacyRoot: findProjectRoot(baseDir),
      commonDir: null,
      remote: null,
      normalizedRemote: null,
    };
  }

  const commonDir = canonicalLocation(resolve(baseDir, rawCommonDir));
  const rawToplevel = runGit(baseDir, ['rev-parse', '--show-toplevel']);
  const toplevel = rawToplevel && rawToplevel.length > 0 ? canonicalLocation(resolve(baseDir, rawToplevel)) : null;
  const repoRoot = basename(commonDir) === '.git' ? canonicalLocation(dirname(commonDir)) : (toplevel ?? commonDir);
  const legacyRoot = toplevel ?? repoRoot;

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
        legacyRoot,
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
    legacyRoot,
    commonDir,
    remote,
    normalizedRemote: null,
  };
}

function projectStorePath(vaultDir: string, projectKey: string): string {
  return join(vaultDir, 'projects', projectKey, 'insights.jsonl');
}

function globalStorePath(vaultDir: string): string {
  return join(vaultDir, 'global', 'insights.jsonl');
}

function legacyStorePath(projectRoot: string): string {
  return join(projectRoot, '.pi', 'hindsight.jsonl');
}

function inferHost(): HostName {
  const configured = process.env.KITTO_HOST;
  if (isHostName(configured)) return configured;
  return 'unknown';
}

function appendJsonlLines(file: string, lines: readonly string[]): void {
  if (lines.length === 0) return;
  mkdirSync(dirname(file), { recursive: true });
  let separator = '';
  try {
    const existing = readFileSync(file);
    if (existing.length > 0 && existing[existing.length - 1] !== 0x0a) separator = '\n';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  appendFileSync(file, `${separator}${lines.join('\n')}\n`, 'utf8');
}

function readRecords(file: string): ReadResult {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], malformed: 0, missing: true };
    throw error;
  }

  if (text.startsWith('\uFEFF')) text = text.slice(1);
  const records: LoadedLine[] = [];
  let malformed = 0;
  let seq = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isPlainRecord(parsed)) {
        malformed += 1;
        continue;
      }
      records.push({ record: parsed, seq });
      seq += 1;
    } catch {
      malformed += 1;
    }
  }
  return { records, malformed, missing: false };
}

function reportMalformed(count: number): void {
  if (count === 0) return;
  const noun = count === 1 ? 'line' : 'lines';
  process.stderr.write(`hindsight: skipped ${count} malformed ${noun}\n`);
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
  return `v1-${sha256(JSON.stringify(canonicalValue(base))).slice(0, 16)}`;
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

function compareEntries(a: HindsightRecord, b: HindsightRecord): number {
  const byTime = compareTimedRecords(a, b);
  if (byTime !== 0) return byTime;
  return compareStrings(a.id, b.id);
}

function foldRecords(lines: readonly LoadedLine[], fileScope: EntryScope): HindsightRecord[] {
  const byId = new Map<string, LoadedLine[]>();
  for (const line of lines) {
    const id = recordId(line.record);
    const bucket = byId.get(id);
    if (bucket) bucket.push(line);
    else byId.set(id, [line]);
  }

  const folded: HindsightRecord[] = [];
  for (const [id, group] of byId.entries()) {
    const ordered = [...group].sort((a, b) => compareTimedRecords(a.record, b.record) || a.seq - b.seq);
    const merged: Record<string, unknown> = {};
    for (const item of ordered) {
      for (const [field, value] of Object.entries(item.record)) {
        if (value !== undefined) merged[field] = value;
      }
    }
    merged.id = id;
    if (merged.scope !== 'global' && merged.scope !== 'project') merged.scope = fileScope;
    if (typeof merged.timestamp !== 'string') merged.timestamp = '';
    folded.push(merged as HindsightRecord);
  }

  return folded;
}

function filterActive(entries: readonly HindsightRecord[]): HindsightRecord[] {
  const nonArchived = entries.filter((entry) => entry.archived !== true);
  const supersededIds = new Set<string>();
  for (const entry of nonArchived) {
    if (typeof entry.supersedes === 'string' && entry.supersedes.trim().length > 0 && entry.supersedes !== entry.id) {
      supersededIds.add(entry.supersedes.trim());
    }
  }
  return nonArchived.filter((entry) => !supersededIds.has(entry.id));
}

function loadScopedEntries(
  vaultDir: string,
  projectKey: string | undefined,
  scope: QueryScope,
  includeArchived: boolean,
): HindsightRecord[] {
  let malformed = 0;
  const combined: HindsightRecord[] = [];

  if (scope === 'global' || scope === 'all') {
    const globalResult = readRecords(globalStorePath(vaultDir));
    malformed += globalResult.malformed;
    combined.push(...foldRecords(globalResult.records, 'global'));
  }

  if ((scope === 'project' || scope === 'all') && projectKey !== undefined) {
    const projectResult = readRecords(projectStorePath(vaultDir, projectKey));
    malformed += projectResult.malformed;
    combined.push(...foldRecords(projectResult.records, 'project'));
  }

  reportMalformed(malformed);
  const selected = includeArchived ? combined : filterActive(combined);
  return [...selected].sort(compareEntries);
}

function compact(value: unknown): string {
  return JSON.stringify(value);
}

function writeEntries(entries: readonly unknown[], json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(entries)}\n`);
    return;
  }
  if (entries.length > 0) process.stdout.write(`${entries.map(compact).join('\n')}\n`);
}

function searchableText(entry: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const key of ['context', 'insight'] as const) {
    if (typeof entry[key] === 'string') values.push(entry[key]);
  }
  for (const key of ['tags', 'file_paths'] as const) {
    if (Array.isArray(entry[key])) {
      for (const value of entry[key]) {
        if (typeof value === 'string') values.push(value);
      }
    }
  }
  return values;
}

function projectHandoffsDir(vaultDir: string, projectKey: string): string {
  return join(vaultDir, 'projects', projectKey, 'handoffs');
}

function extractFirstHeading(content: string): string | null {
  const text = content.startsWith('\uFEFF') ? content.slice(1) : content;
  let inFence = false;
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.+?)\s*#*$/u.exec(line.trim());
    if (match && match[1].trim().length > 0) return match[1].trim();
  }
  return null;
}

function reportActiveHandoffs(vaultDir: string, projectKey: string): void {
  const dir = projectHandoffsDir(vaultDir, projectKey);
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }

  const names = entries
    .filter(
      (entry) =>
        entry.name.toLowerCase().endsWith('.md') && (entry.isFile() || (entry.isSymbolicLink() && isExistingFile(join(dir, entry.name)))),
    )
    .map((entry) => entry.name)
    .sort(compareStrings);
  if (names.length === 0) return;

  const items = names.map((name) => {
    const text = readFileSync(join(dir, name), 'utf8');
    const heading = extractFirstHeading(text);
    return heading ? `${name} — ${heading}` : name;
  });
  process.stderr.write(`hindsight: active handoffs (${items.length}): ${items.join('; ')}\n`);
}

function collectMarkdownFiles(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }

  const sorted = [...entries].sort((a, b) => compareStrings(a.name, b.name));
  const files: string[] = [];
  for (const entry of sorted) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectMarkdownFiles(fullPath));
    } else if (entry.name.toLowerCase().endsWith('.md') && (entry.isFile() || (entry.isSymbolicLink() && isExistingFile(fullPath)))) {
      files.push(fullPath);
    }
  }
  return files;
}

function truncateSnippet(text: string, maxLength = 160): string {
  const normalized = text.trim().replace(/\s+/gu, ' ');
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 3).trimEnd()}...`;
}

function buildSnippet(content: string, keyword: string, fallback: string): string {
  const text = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const lines = text.split(/\r?\n/u);
  for (const line of lines) {
    if (line.toLowerCase().includes(keyword)) {
      const normalized = line.trim().replace(/\s+/gu, ' ');
      if (normalized.length <= 160) return normalized;
      const matchIndex = normalized.toLowerCase().indexOf(keyword);
      const start = Math.max(0, matchIndex - 60);
      const end = Math.min(normalized.length, start + 154);
      const prefix = start > 0 ? '...' : '';
      const suffix = end < normalized.length ? '...' : '';
      return `${prefix}${normalized.slice(start, end).trim()}${suffix}`;
    }
  }
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && !trimmed.startsWith('#')) return truncateSnippet(trimmed);
  }
  return truncateSnippet(fallback);
}

function searchDocs(vaultDir: string, projectKey: string | undefined, scope: QueryScope, keyword: string): DocSearchMatch[] {
  const targets: { scope: EntryScope; tier: DocTier; dir: string }[] = [];
  if (scope === 'global' || scope === 'all') {
    targets.push(
      { scope: 'global', tier: 'adrs', dir: join(vaultDir, 'global', 'adrs') },
      { scope: 'global', tier: 'notes', dir: join(vaultDir, 'global', 'notes') },
    );
  }
  if ((scope === 'project' || scope === 'all') && projectKey !== undefined) {
    targets.push(
      { scope: 'project', tier: 'adrs', dir: join(vaultDir, 'projects', projectKey, 'adrs') },
      { scope: 'project', tier: 'notes', dir: join(vaultDir, 'projects', projectKey, 'notes') },
      { scope: 'project', tier: 'handoffs', dir: join(vaultDir, 'projects', projectKey, 'handoffs') },
    );
  }

  const matches: DocSearchMatch[] = [];
  for (const target of targets) {
    for (const filePath of collectMarkdownFiles(target.dir)) {
      const content = readFileSync(filePath, 'utf8');
      const fileName = basename(filePath);
      const title = extractFirstHeading(content) ?? fileName;
      if (fileName.toLowerCase().includes(keyword) || title.toLowerCase().includes(keyword) || content.toLowerCase().includes(keyword)) {
        matches.push({
          kind: 'doc',
          scope: target.scope,
          tier: target.tier,
          path: filePath,
          title,
          snippet: buildSnippet(content, keyword, title),
        });
      }
    }
  }
  return matches;
}

function warnIfLegacyExists(legacyRoot: string): void {
  const legacyFile = legacyStorePath(legacyRoot);
  if (isExistingFile(legacyFile)) {
    process.stderr.write(`hindsight: legacy memory found at ${legacyFile}; run "hindsight.ts migrate" to import into vault\n`);
  }
}

function addEntry(options: ParsedOptions, vaultDir: string): void {
  const scope: EntryScope = options.scope === 'global' ? 'global' : 'project';
  const entry: HindsightEntry = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    host: options.host ?? inferHost(),
    scope,
    context: options.context,
    insight: options.insight,
    tags: parseList(options.tags),
    file_paths: parseList(options.files),
    ...(options.supersedes.length > 0 ? { supersedes: options.supersedes } : {}),
  };

  const targetFile = scope === 'global' ? globalStorePath(vaultDir) : projectStorePath(vaultDir, resolveProjectIdentity(options.dir).key);
  appendJsonlLines(targetFile, [JSON.stringify(entry)]);
  if (options.json) process.stdout.write(`${JSON.stringify(entry)}\n`);
  else process.stdout.write(`Added hindsight entry for ${JSON.stringify(entry.context)} [${entry.scope}:${entry.id}]\n`);
}

const DEFAULT_STALE_HOURS = 24;

function staleThresholdMs(): number {
  const raw = process.env.KITTO_VAULT_STALE_HOURS;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed * 60 * 60 * 1000;
  }
  return DEFAULT_STALE_HOURS * 60 * 60 * 1000;
}

function reportVaultRemoteStaleness(vaultDir: string, checkRemote: boolean): void {
  if (!hasGitEntry(vaultDir)) return;
  const originUrl = runGit(vaultDir, ['config', '--get', 'remote.origin.url']);
  if (!originUrl) return;
  const branch = runGit(vaultDir, ['symbolic-ref', '--quiet', '--short', 'HEAD']) ?? 'main';

  if (checkRemote) {
    const fetched = runGit(vaultDir, ['fetch', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      allowProtocol: true,
      timeout: 15_000,
    });
    if (fetched === null) {
      process.stderr.write('hindsight: remote check failed; showing local vault entries\n');
      return;
    }
  }

  const head = runGit(vaultDir, ['rev-parse', '--verify', 'HEAD']);
  const upstream =
    runGit(vaultDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']) ??
    (runGit(vaultDir, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`]) ? `origin/${branch}` : null);
  if (head && upstream) {
    const counts = runGit(vaultDir, ['rev-list', '--left-right', '--count', `${head}...${upstream}`]);
    if (counts) {
      const parts = counts.split(/\s+/u).map((part) => Number(part));
      const behind = parts[1];
      if (Number.isFinite(behind) && behind > 0) {
        process.stderr.write(`hindsight: vault is behind ${upstream} by ${behind} commit(s); run "kitto memory sync --apply" to sync\n`);
        return;
      }
    }
  }

  if (checkRemote) return;

  const fetchHeadRel = runGit(vaultDir, ['rev-parse', '--git-path', 'FETCH_HEAD']);
  let lastFetchMs: number | null = null;
  if (fetchHeadRel) {
    try {
      const st = statSync(resolve(vaultDir, fetchHeadRel));
      if (st.isFile()) lastFetchMs = st.mtimeMs;
    } catch {}
  }
  const thresholdMs = staleThresholdMs();
  if (lastFetchMs === null) {
    process.stderr.write(
      'hindsight: vault remote has not been fetched yet; run "kitto memory sync" or "hindsight.ts recall --check-remote"\n',
    );
  } else if (Date.now() - lastFetchMs > thresholdMs) {
    const ageHours = Math.floor((Date.now() - lastFetchMs) / (60 * 60 * 1000));
    process.stderr.write(
      `hindsight: vault remote was last fetched ${ageHours}h ago; run "kitto memory sync" or "hindsight.ts recall --check-remote"\n`,
    );
  }
}

function recallEntries(options: ParsedOptions, vaultDir: string): void {
  const scope: QueryScope = options.scope ?? 'all';
  reportVaultRemoteStaleness(vaultDir, options.checkRemote);
  let projectKey: string | undefined;
  if (scope === 'project' || scope === 'all') {
    const identity = resolveProjectIdentity(options.dir);
    projectKey = identity.key;
    warnIfLegacyExists(identity.legacyRoot);
    reportActiveHandoffs(vaultDir, projectKey);
  }
  const entries = loadScopedEntries(vaultDir, projectKey, scope, options.includeArchived);
  writeEntries(entries.slice(Math.max(0, entries.length - options.limit)), options.json);
}

function searchEntries(options: ParsedOptions, vaultDir: string): void {
  const scope: QueryScope = options.scope ?? 'all';
  const projectKey = scope === 'project' || scope === 'all' ? resolveProjectIdentity(options.dir).key : undefined;
  const entries = loadScopedEntries(vaultDir, projectKey, scope, options.includeArchived);
  const keyword = options.keyword.toLowerCase();
  const matches = entries.filter((entry) => searchableText(entry).some((value) => value.toLowerCase().includes(keyword)));
  const selectedInsights = matches.slice(Math.max(0, matches.length - options.limit));
  if (!options.includeDocs) {
    writeEntries(selectedInsights, options.json);
    return;
  }
  const remaining = Math.max(0, options.limit - selectedInsights.length);
  const docMatches = remaining > 0 ? searchDocs(vaultDir, projectKey, scope, keyword).slice(0, remaining) : [];
  writeEntries([...selectedInsights, ...docMatches], options.json);
}

function promoteEntry(options: ParsedOptions, vaultDir: string): void {
  const identity = resolveProjectIdentity(options.dir);
  const projectFile = projectStorePath(vaultDir, identity.key);
  const projectRead = readRecords(projectFile);
  reportMalformed(projectRead.malformed);

  const folded = foldRecords(projectRead.records, 'project');
  const active = filterActive(folded);
  const source = active.find((entry) => entry.id === options.targetId);
  if (!source) throw new Error(`active project entry not found: ${options.targetId}`);

  const now = new Date().toISOString();
  const promotedId = randomUUID();
  const globalEntry: HindsightEntry = {
    id: promotedId,
    timestamp: now,
    host: isHostName(source.host) ? source.host : inferHost(),
    scope: 'global',
    context: typeof source.context === 'string' ? source.context : '',
    insight: typeof source.insight === 'string' ? source.insight : '',
    tags: Array.isArray(source.tags) ? source.tags.filter((item): item is string => typeof item === 'string') : [],
    file_paths: Array.isArray(source.file_paths) ? source.file_paths.filter((item): item is string => typeof item === 'string') : [],
  };
  const tombstone: TombstoneRecord = {
    id: options.targetId,
    timestamp: now,
    archived: true,
    promoted_to: `global:${promotedId}`,
  };

  appendJsonlLines(globalStorePath(vaultDir), [JSON.stringify(globalEntry)]);
  appendJsonlLines(projectFile, [JSON.stringify(tombstone)]);

  if (options.json) process.stdout.write(`${JSON.stringify({ promoted: globalEntry, archived: tombstone })}\n`);
  else process.stdout.write(`Promoted ${options.targetId} to global:${promotedId}\n`);
}

function archiveEntry(options: ParsedOptions, vaultDir: string): void {
  const scope: EntryScope = options.scope === 'global' ? 'global' : 'project';
  const targetFile = scope === 'global' ? globalStorePath(vaultDir) : projectStorePath(vaultDir, resolveProjectIdentity(options.dir).key);
  const readResult = readRecords(targetFile);
  reportMalformed(readResult.malformed);

  const folded = foldRecords(readResult.records, scope);
  const target = folded.find((entry) => entry.id === options.targetId);
  if (!target) {
    throw new Error(`entry not found in ${scope} scope: ${options.targetId}`);
  }
  if (target.archived === true) {
    throw new Error(`entry is already archived in ${scope} scope: ${options.targetId}`);
  }

  const tombstone: TombstoneRecord = {
    id: options.targetId,
    timestamp: new Date().toISOString(),
    archived: true,
    ...(options.promotedTo.length > 0 ? { promoted_to: options.promotedTo } : {}),
  };
  appendJsonlLines(targetFile, [JSON.stringify(tombstone)]);

  if (options.json) process.stdout.write(`${JSON.stringify(tombstone)}\n`);
  else process.stdout.write(`Archived ${scope} hindsight entry ${options.targetId}\n`);
}

function buildRedactedRecord(
  original: Record<string, unknown>,
  id: string,
  scope: EntryScope,
  now: string,
  reason: string,
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {
    id,
    timestamp: typeof original.timestamp === 'string' && original.timestamp.length > 0 ? original.timestamp : now,
    host: isHostName(original.host) ? original.host : 'unknown',
    scope,
    context: '[REDACTED]',
    insight: '[REDACTED]',
    tags: [],
    file_paths: [],
    archived: true,
    redacted: true,
    redacted_at: now,
  };
  if (typeof original.supersedes === 'string' && original.supersedes.trim().length > 0) {
    redacted.supersedes = original.supersedes.trim();
  }
  if (typeof original.promoted_to === 'string' && original.promoted_to.trim().length > 0) {
    redacted.promoted_to = original.promoted_to.trim();
  }
  if (reason.length > 0) redacted.redacted_reason = reason;
  return redacted;
}

function redactEntry(options: ParsedOptions, vaultDir: string): void {
  const scope: EntryScope = options.scope === 'global' ? 'global' : 'project';
  const targetFile = scope === 'global' ? globalStorePath(vaultDir) : projectStorePath(vaultDir, resolveProjectIdentity(options.dir).key);

  let realTargetFile: string;
  let originalMode: number;
  let rawText: string;
  try {
    realTargetFile = realpathSync(targetFile);
    const st = statSync(realTargetFile);
    if (!st.isFile()) throw new Error(`store path is not a regular file: ${targetFile}`);
    originalMode = st.mode & 0o777;
    rawText = readFileSync(realTargetFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`entry not found in ${scope} scope: ${options.targetId}`);
    }
    throw error;
  }

  const clean = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  const lines = clean.split(/\r?\n/u);
  const now = new Date().toISOString();
  const nextLines: string[] = [];
  let matched = 0;

  for (const line of lines) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      nextLines.push(line);
      continue;
    }
    if (isPlainRecord(parsed) && recordId(parsed) === options.targetId) {
      matched += 1;
      nextLines.push(JSON.stringify(buildRedactedRecord(parsed, options.targetId, scope, now, options.reason)));
    } else {
      nextLines.push(line);
    }
  }

  if (matched === 0) {
    throw new Error(`entry not found in ${scope} scope: ${options.targetId}`);
  }

  const tmpFile = join(dirname(realTargetFile), `.${basename(realTargetFile)}.tmp-${process.pid}-${randomUUID()}`);
  writeFileSync(tmpFile, `${nextLines.join('\n')}\n`, { encoding: 'utf8', mode: originalMode });
  chmodSync(tmpFile, originalMode);
  renameSync(tmpFile, realTargetFile);

  const summary = {
    id: options.targetId,
    scope,
    file: realTargetFile,
    redactedLines: matched,
    redactedAt: now,
    ...(options.reason.length > 0 ? { reason: options.reason } : {}),
  };
  if (options.json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else process.stdout.write(`Redacted ${matched} line(s) for ${scope} hindsight entry ${options.targetId} in ${realTargetFile}\n`);
}

function toMigratedEntry(record: Record<string, unknown>, id: string): Record<string, unknown> {
  return {
    ...record,
    id,
    timestamp: typeof record.timestamp === 'string' ? record.timestamp : new Date().toISOString(),
    host: isHostName(record.host) ? record.host : 'unknown',
    scope: record.scope === 'global' || record.scope === 'project' ? record.scope : 'project',
  };
}

function migrateLegacy(options: ParsedOptions, vaultDir: string): void {
  const identity = resolveProjectIdentity(options.dir);
  const sourceFile = legacyStorePath(identity.legacyRoot);
  const targetFile = projectStorePath(vaultDir, identity.key);

  const legacyRead = readRecords(sourceFile);
  reportMalformed(legacyRead.malformed);
  if (legacyRead.missing) {
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({
          projectKey: identity.key,
          source: sourceFile,
          target: targetFile,
          missing: true,
          migrated: 0,
          skipped: 0,
          malformed: legacyRead.malformed,
          legacyPreserved: true,
        })}\n`,
      );
    } else {
      process.stdout.write(`No legacy hindsight file at ${sourceFile}\n`);
    }
    return;
  }

  const targetRead = readRecords(targetFile);
  reportMalformed(targetRead.malformed);
  const existingIds = new Set<string>(targetRead.records.map((line) => recordId(line.record)));

  const toAppend: string[] = [];
  let migrated = 0;
  let skipped = 0;
  for (const line of legacyRead.records) {
    const id = recordId(line.record);
    if (existingIds.has(id)) {
      skipped += 1;
      continue;
    }
    existingIds.add(id);
    toAppend.push(JSON.stringify(toMigratedEntry(line.record, id)));
    migrated += 1;
  }

  appendJsonlLines(targetFile, toAppend);

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({
        projectKey: identity.key,
        source: sourceFile,
        target: targetFile,
        missing: false,
        migrated,
        skipped,
        malformed: legacyRead.malformed,
        legacyPreserved: true,
      })}\n`,
    );
  } else {
    process.stdout.write(
      `Migrated ${migrated} entries (skipped ${skipped} existing) into ${targetFile}. Legacy file ${sourceFile} was preserved; remove it after review.\n`,
    );
  }
}

function printProjectKey(options: ParsedOptions): void {
  const identity = resolveProjectIdentity(options.dir);
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({
        key: identity.key,
        kind: identity.kind,
        root: identity.root,
        commonDir: identity.commonDir,
        remote: identity.remote,
        normalizedRemote: identity.normalizedRemote,
      })}\n`,
    );
  } else {
    process.stdout.write(`${identity.key}\n`);
  }
}

function main(): number {
  const options = parseArguments(process.argv.slice(2));
  if (typeof options === 'number') return options;
  if (options.command === 'project-key') {
    printProjectKey(options);
    return 0;
  }

  const vaultDir = resolveVaultDir(options.vault);
  if (options.command === 'add') addEntry(options, vaultDir);
  else if (options.command === 'recall') recallEntries(options, vaultDir);
  else if (options.command === 'search') searchEntries(options, vaultDir);
  else if (options.command === 'promote') promoteEntry(options, vaultDir);
  else if (options.command === 'archive') archiveEntry(options, vaultDir);
  else if (options.command === 'redact') redactEntry(options, vaultDir);
  else migrateLegacy(options, vaultDir);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`hindsight: ${error.message}\n`);
    process.exitCode = error.exitCode;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`hindsight: ${message}\n`);
    process.exitCode = 1;
  }
}
