import { randomUUID } from 'node:crypto';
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
import { withDirLock } from '../lib/lock.ts';
import {
  countUndistilledFlawedTraces,
  projectMicroSkillsPath,
  readRecallTraces,
  recallTracesPath,
  RECOMMENDED_FLAWED_THRESHOLD,
  resolveEpisodicRoot,
  validateMicroSkills,
} from '../lib/micro-skills.ts';
import { hasGitEntry, readGitRemote, resolveProjectIdentity, runGit, sha256 } from '../lib/project-key.ts';
import { detectEntrySecret } from '../lib/secrets.ts';

type Command = 'add' | 'recall' | 'get' | 'search' | 'promote' | 'archive' | 'redact' | 'project-key';
type EntryScope = 'project' | 'global';
type QueryScope = EntryScope | 'all';
type HostName = 'pi' | 'codex' | 'dsh' | 'agy' | 'unknown';
type EntryPriority = 'pinned' | 'normal';
type RecallFormat = 'compact' | 'jsonl';
type DocTier = 'adrs' | 'notes' | 'handoffs';

type EntryProvenance = {
  host?: HostName;
  session_id?: string;
  log_ref?: string;
};

type ParsedOptions = {
  command: Command;
  context: string;
  insight: string;
  tags: string;
  files: string;
  keyword: string;
  targetId: string;
  promotedTo: string;
  noRestoreSuperseded: boolean;
  reason: string;
  supersedes: string;
  priority: EntryPriority | undefined;
  sessionId: string;
  logRef: string;
  scope: QueryScope | undefined;
  host: HostName | undefined;
  format: RecallFormat;
  stratified: boolean;
  includeArchived: boolean;
  includeDocs: boolean;
  checkRemote: boolean;
  limit: number;
  limitSpecified: boolean;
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
  priority?: EntryPriority;
  provenance?: EntryProvenance;
  context?: string;
  insight?: string;
  tags?: string[];
  file_paths?: string[];
  supersedes?: string;
  archived?: boolean;
  promoted_to?: string;
  no_restore_superseded?: boolean;
};

type HindsightEntry = {
  id: string;
  timestamp: string;
  host: HostName;
  scope: EntryScope;
  priority?: EntryPriority;
  provenance?: EntryProvenance;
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
  no_restore_superseded?: boolean;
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

const STRATIFIED_TOTAL_LIMIT = 16;
const STRATIFIED_GLOBAL_PINNED_QUOTA = 4;
const STRATIFIED_PROJECT_PINNED_QUOTA = 4;
const STRATIFIED_PROJECT_RECENT_QUOTA = 6;
const STRATIFIED_GLOBAL_RECENT_QUOTA = 2;
const COMPACT_ENTRY_MAX_CHARS = 400;
const COMPACT_TOTAL_MAX_CHARS = 10_000;

const USAGE = `Usage: hindsight.ts <command> [options]

Commands:
  add --context <text> --insight <text> [--tags <a,b>] [--files <p1,p2>] [--scope project|global] [--host pi|codex|dsh|agy|unknown] [--priority pinned|normal] [--session-id <id>] [--log-ref <ref>] [--supersedes <id>] [--dir <repo>] [--vault <dir>] [--json]
  recall [--limit <n>] [--scope project|global|all] [--format compact|jsonl] [--stratified] [--include-archived] [--check-remote] [--dir <repo>] [--vault <dir>] [--json]
  get <id> [--scope project|global|all] [--include-archived] [--dir <repo>] [--vault <dir>] [--json]
  search <keyword> [--limit <n>] [--scope project|global|all] [--include-archived] [--include-docs] [--dir <repo>] [--vault <dir>] [--json]
  promote <id> [--dir <repo>] [--vault <dir>] [--json]
  archive <id> [--promoted-to <ref>] [--no-restore-superseded] [--scope project|global] [--dir <repo>] [--vault <dir>] [--json]
  redact <id> [--reason <text>] [--scope project|global] [--dir <repo>] [--vault <dir>] [--json]
  project-key [--dir <repo>] [--vault <dir>] [--json]

Options:
  -h, --help      Show this help
  --dir <repo>    Target directory or repository (default: current directory)
  --vault <dir>   Vault directory override (default: $KITTO_VAULT_DIR, $KITTO_MEMORY_DIR, state.json memory.dir, or $KITTO_HOME/vault)
  --format        Recall output format: jsonl (default) or compact (recommended startup Fast Path)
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
    value === 'get' ||
    value === 'search' ||
    value === 'promote' ||
    value === 'archive' ||
    value === 'redact' ||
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

function isEntryPriority(value: unknown): value is EntryPriority {
  return value === 'pinned' || value === 'normal';
}

function isRecallFormat(value: string): value is RecallFormat {
  return value === 'compact' || value === 'jsonl';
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

function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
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
  let noRestoreSuperseded = false;
  let reason = '';
  let supersedes = '';
  let priority: EntryPriority | undefined;
  let sessionId = '';
  let logRef = '';
  let scope: QueryScope | undefined;
  let host: HostName | undefined;
  let format: RecallFormat = 'jsonl';
  let stratified = false;
  let includeArchived = false;
  let includeDocs = false;
  let checkRemote = false;
  let limit = first === 'recall' ? STRATIFIED_TOTAL_LIMIT : 10;
  let limitSpecified = false;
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
      if (first !== 'recall' && first !== 'search' && first !== 'get') {
        fail('--include-archived is only valid with recall, search, or get');
      }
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
    if (arg === '--stratified') {
      if (first !== 'recall') fail('--stratified is only valid with recall');
      stratified = true;
      continue;
    }
    if (arg === '--no-restore-superseded') {
      if (first !== 'archive') fail('--no-restore-superseded is only valid with archive');
      noRestoreSuperseded = true;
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
    } else if (arg === '--priority') {
      if (first !== 'add') fail('--priority is only valid with add');
      const value = nextValue();
      if (!isEntryPriority(value)) fail(`invalid --priority value: ${value}`);
      priority = value;
    } else if (arg === '--session-id') {
      if (first !== 'add') fail('--session-id is only valid with add');
      const value = nextValue();
      if (value.trim().length === 0) fail('--session-id requires a non-empty value');
      sessionId = value.trim();
    } else if (arg === '--log-ref') {
      if (first !== 'add') fail('--log-ref is only valid with add');
      const value = nextValue();
      if (value.trim().length === 0) fail('--log-ref requires a non-empty value');
      logRef = value.trim();
    } else if (arg === '--supersedes') {
      if (first !== 'add') fail('--supersedes is only valid with add');
      const value = nextValue();
      if (value.trim().length === 0) fail('--supersedes requires a non-empty id');
      supersedes = value.trim();
    } else if (arg === '--format') {
      if (first !== 'recall') fail('--format is only valid with recall');
      const value = nextValue();
      if (!isRecallFormat(value)) fail(`invalid --format value: ${value}`);
      format = value;
    } else if (arg === '--scope') {
      const value = nextValue();
      if (first === 'add' || first === 'archive' || first === 'redact') {
        if (!isEntryScope(value)) fail(`invalid --scope value for ${first}: ${value}`);
        scope = value;
      } else if (first === 'recall' || first === 'search' || first === 'get') {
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
      limitSpecified = true;
    } else if (first === 'search' && !arg.startsWith('-') && keyword.length === 0) {
      keyword = arg;
    } else if (
      (first === 'promote' || first === 'archive' || first === 'redact' || first === 'get') &&
      !arg.startsWith('-') &&
      targetId.length === 0
    ) {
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
  if ((first === 'promote' || first === 'archive' || first === 'redact' || first === 'get') && targetId.trim().length === 0) {
    fail(`${first} requires a non-empty id`);
  }
  if (first === 'recall' && format === 'compact' && json) {
    fail('--format compact cannot be combined with --json');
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
    noRestoreSuperseded,
    reason,
    supersedes,
    priority,
    sessionId,
    logRef,
    scope,
    host,
    format,
    stratified,
    includeArchived,
    includeDocs,
    checkRemote,
    limit,
    limitSpecified,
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
  const envLegacyVault = process.env.KITTO_MEMORY_DIR;
  if (typeof envLegacyVault === 'string' && envLegacyVault.trim().length > 0) {
    process.stderr.write('hindsight: KITTO_MEMORY_DIR is deprecated; use KITTO_VAULT_DIR instead\n');
    return resolve(envLegacyVault);
  }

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

function projectStorePath(vaultDir: string, projectKey: string): string {
  return join(vaultDir, 'projects', projectKey, 'insights.jsonl');
}

function globalStorePath(vaultDir: string): string {
  return join(vaultDir, 'global', 'insights.jsonl');
}

function canonicalPathForLock(target: string): string {
  const abs = resolve(target);
  const parts: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = realpathSync(current);
      return parts.length === 0 ? real : join(real, ...parts);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      const parent = dirname(current);
      if (parent === current) return abs;
      parts.unshift(basename(current));
      current = parent;
    }
  }
}

function vaultLockDir(vaultDir: string): string {
  const vaultHash = sha256(canonicalPathForLock(vaultDir)).slice(0, 16);
  return join(resolveKittoHome(), 'locks', `hindsight-${vaultHash}.lock`);
}

function withVaultLock<T>(vaultDir: string, fn: () => T): T {
  return withDirLock(vaultLockDir(vaultDir), fn);
}

function hasEnvSignal(name: string): boolean {
  const raw = process.env[name];
  return typeof raw === 'string' && raw.trim().length > 0;
}

function inferHost(): HostName {
  const configured = process.env.KITTO_HOST;
  if (isHostName(configured)) return configured;
  if (hasEnvSignal('AGY_HOME')) return 'agy';
  if (hasEnvSignal('PI_SESSION_DIR') || hasEnvSignal('PI_CODING_AGENT_DIR')) return 'pi';
  if (hasEnvSignal('CODEX_HOME')) return 'codex';
  if (hasEnvSignal('DSH_HOME')) return 'dsh';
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
  for (const entry of entries) {
    const suppressesPredecessor = entry.archived !== true || entry.no_restore_superseded === true;
    if (
      suppressesPredecessor &&
      typeof entry.supersedes === 'string' &&
      entry.supersedes.trim().length > 0 &&
      entry.supersedes !== entry.id
    ) {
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

function compactJson(value: unknown): string {
  return JSON.stringify(value);
}

function writeEntries(entries: readonly unknown[], json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(entries)}\n`);
    return;
  }
  if (entries.length > 0) process.stdout.write(`${entries.map(compactJson).join('\n')}\n`);
}

function takeNewest<T>(items: readonly T[], count: number): { taken: T[]; rest: T[] } {
  if (count <= 0 || items.length === 0) return { taken: [], rest: [...items] };
  const splitAt = Math.max(0, items.length - count);
  return { taken: items.slice(splitAt), rest: items.slice(0, splitAt) };
}

function selectRecallEntries(
  entries: readonly HindsightRecord[],
  options: { limit: number; limitSpecified: boolean; stratified: boolean; format: RecallFormat },
): HindsightRecord[] {
  const useStratified = options.stratified || !options.limitSpecified;
  if (useStratified) {
    const maxTotal = options.limitSpecified ? options.limit : STRATIFIED_TOTAL_LIMIT;
    if (maxTotal <= 0) return [];

    const globalPinned: HindsightRecord[] = [];
    const projectPinned: HindsightRecord[] = [];
    const projectNormal: HindsightRecord[] = [];
    const globalNormal: HindsightRecord[] = [];

    for (const entry of entries) {
      const isGlobal = entry.scope === 'global';
      const isPinned = entry.priority === 'pinned';
      if (isGlobal && isPinned) globalPinned.push(entry);
      else if (!isGlobal && isPinned) projectPinned.push(entry);
      else if (!isGlobal) projectNormal.push(entry);
      else globalNormal.push(entry);
    }

    const gp = takeNewest(globalPinned, Math.min(STRATIFIED_GLOBAL_PINNED_QUOTA, maxTotal));
    const pp = takeNewest(projectPinned, Math.min(STRATIFIED_PROJECT_PINNED_QUOTA, maxTotal - gp.taken.length));

    const projectPool = [...projectNormal, ...pp.rest];
    const globalPool = [...globalNormal, ...gp.rest];

    const prBase = takeNewest(projectPool, Math.min(STRATIFIED_PROJECT_RECENT_QUOTA, maxTotal - gp.taken.length - pp.taken.length));
    const grBase = takeNewest(
      globalPool,
      Math.min(STRATIFIED_GLOBAL_RECENT_QUOTA, maxTotal - gp.taken.length - pp.taken.length - prBase.taken.length),
    );

    const remaining = maxTotal - (gp.taken.length + pp.taken.length + prBase.taken.length + grBase.taken.length);
    const prExtra = takeNewest(prBase.rest, remaining);
    const grExtra = takeNewest(grBase.rest, remaining - prExtra.taken.length);

    const selectedGP = [...gp.taken].sort(compareEntries);
    const selectedPP = [...pp.taken].sort(compareEntries);
    const selectedPR = [...prExtra.taken, ...prBase.taken].sort(compareEntries);
    const selectedGR = [...grExtra.taken, ...grBase.taken].sort(compareEntries);

    if (options.format === 'compact') {
      return [...selectedGP, ...selectedPP, ...selectedPR, ...selectedGR];
    }
    return [...selectedGP, ...selectedPP, ...selectedPR, ...selectedGR].sort(compareEntries);
  }

  if (options.limit <= 0) return [];
  const pinned = entries.filter((entry) => entry.priority === 'pinned');
  const normal = entries.filter((entry) => entry.priority !== 'pinned');
  const pickedPinned = takeNewest(pinned, options.limit).taken;
  const pickedNormal = takeNewest(normal, options.limit - pickedPinned.length).taken;

  if (options.format === 'compact') {
    const gp = pickedPinned.filter((entry) => entry.scope === 'global').sort(compareEntries);
    const pp = pickedPinned.filter((entry) => entry.scope !== 'global').sort(compareEntries);
    const pr = pickedNormal.filter((entry) => entry.scope !== 'global').sort(compareEntries);
    const gr = pickedNormal.filter((entry) => entry.scope === 'global').sort(compareEntries);
    return [...gp, ...pp, ...pr, ...gr];
  }
  return [...pickedPinned, ...pickedNormal].sort(compareEntries);
}

function formatCompactDate(timestamp: string): string {
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})/u.exec(timestamp);
  if (isoPrefix) return isoPrefix[1];
  const ms = Date.parse(timestamp);
  if (Number.isFinite(ms)) return new Date(ms).toISOString().slice(0, 10);
  return 'undated';
}

function formatCompactEntry(entry: HindsightRecord): string {
  const scope: EntryScope = entry.scope === 'global' ? 'global' : 'project';
  const priority: EntryPriority = entry.priority === 'pinned' ? 'pinned' : 'normal';
  const id8 = entry.id.slice(0, 8);
  const date = formatCompactDate(typeof entry.timestamp === 'string' ? entry.timestamp : '');
  const context = typeof entry.context === 'string' ? entry.context.replace(/\s+/gu, ' ').trim() : '';
  const insight = typeof entry.insight === 'string' ? entry.insight.replace(/\s+/gu, ' ').trim() : '';
  const tags = Array.isArray(entry.tags)
    ? entry.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0).map((tag) => tag.trim())
    : [];
  const tagsPart = tags.length > 0 ? ` (${tags.join(', ')})` : '';
  const raw = `[${scope}:${priority}:${id8} ${date}] ${context} => ${insight}${tagsPart}`;
  if (raw.length <= COMPACT_ENTRY_MAX_CHARS) return raw;
  const suffix = `...[truncated; hindsight.ts get ${id8}]`;
  const maxPrefix = Math.max(0, COMPACT_ENTRY_MAX_CHARS - suffix.length);
  return `${raw.slice(0, maxPrefix).trimEnd()}${suffix}`;
}

function renderCompactWithCap(entries: readonly HindsightRecord[]): { output: string; emitted: HindsightRecord[] } {
  const lines: string[] = [];
  const emitted: HindsightRecord[] = [];
  let totalChars = 0;
  for (const entry of entries) {
    const line = formatCompactEntry(entry);
    const nextChars = totalChars + line.length + 1;
    if (nextChars > COMPACT_TOTAL_MAX_CHARS) break;
    lines.push(line);
    emitted.push(entry);
    totalChars = nextChars;
  }
  return {
    output: lines.length > 0 ? `${lines.join('\n')}\n` : '',
    emitted,
  };
}

function reportOmittedEntries(allEntries: readonly HindsightRecord[], emittedEntries: readonly HindsightRecord[]): void {
  if (emittedEntries.length >= allEntries.length) return;
  const emittedKeys = new Set(emittedEntries.map((entry) => `${entry.scope ?? 'project'}:${entry.id}`));
  let omittedProject = 0;
  let omittedGlobal = 0;
  for (const entry of allEntries) {
    const key = `${entry.scope ?? 'project'}:${entry.id}`;
    if (emittedKeys.has(key)) continue;
    if (entry.scope === 'global') omittedGlobal += 1;
    else omittedProject += 1;
  }
  if (omittedProject === 0 && omittedGlobal === 0) return;
  process.stderr.write(
    `hindsight: omitted ${omittedProject} project / ${omittedGlobal} global active entries (run search or hindsight.ts get <id>)\n`,
  );
}

function reportEpisodicAnchor(projectKey: string): void {
  const episodicDir = join(resolveEpisodicRoot(), 'projects', projectKey);
  let dirEntries: Dirent[];
  try {
    dirEntries = readdirSync(episodicDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }

  const turnMonths: string[] = [];
  const episodeMonths: string[] = [];
  for (const entry of dirEntries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const turnMatch = /^turns-(\d{4}-\d{2})\.tsv$/u.exec(entry.name);
    if (turnMatch) {
      turnMonths.push(turnMatch[1]);
      continue;
    }
    const episodeMatch = /^episodes-(\d{4}-\d{2})\.tsv$/u.exec(entry.name);
    if (episodeMatch) episodeMonths.push(episodeMatch[1]);
  }
  if (turnMonths.length === 0 && episodeMonths.length === 0) return;
  turnMonths.sort(compareStrings);
  episodeMonths.sort(compareStrings);
  const rangePart =
    turnMonths.length > 0 ? ` (${turnMonths[0]}${turnMonths.length > 1 ? `..${turnMonths[turnMonths.length - 1]}` : ''})` : '';
  process.stderr.write(
    `hindsight: episodic: ${turnMonths.length} turn shard(s)${rangePart}, ${episodeMonths.length} episode shard(s) available\n`,
  );
}

function reportProjectMicroSkills(vaultDir: string, projectKey: string): void {
  let filePath: string;
  try {
    filePath = projectMicroSkillsPath(vaultDir, projectKey);
  } catch {
    return;
  }

  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    process.stderr.write(`hindsight: micro-skills: unable to read ${filePath} (${(error as Error).message})\n`);
    return;
  }

  const validation = validateMicroSkills(content);
  if (validation.ok) {
    process.stderr.write(`hindsight: micro-skills: ${validation.rules.length} project rule(s) in ${filePath} (apply during Deep Recall)\n`);
    return;
  }
  process.stderr.write(
    `hindsight: micro-skills: invalid file at ${filePath} (${validation.errors.length} error(s); run "mem-log.ts micro-skills validate")\n`,
  );
}

function reportFlawedRecallTraceReminder(projectKey: string): void {
  let tracesFile: string;
  try {
    tracesFile = recallTracesPath(resolveEpisodicRoot(), projectKey);
  } catch {
    return;
  }

  let readResult: ReturnType<typeof readRecallTraces>;
  try {
    readResult = readRecallTraces(tracesFile);
  } catch {
    return;
  }
  if (readResult.missing) return;

  const undistilledFlawed = countUndistilledFlawedTraces(readResult.traces);
  if (undistilledFlawed >= RECOMMENDED_FLAWED_THRESHOLD) {
    process.stderr.write(
      `hindsight: ${undistilledFlawed} undistilled flawed recall trace(s) for ${projectKey}; run "mem-log.ts distill-prompt" to refine project micro-skills\n`,
    );
  }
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

function addEntry(options: ParsedOptions, vaultDir: string): void {
  const scope: EntryScope = options.scope === 'global' ? 'global' : 'project';
  const tags = parseList(options.tags);
  const filePaths = parseList(options.files);

  const secretFinding = detectEntrySecret({
    context: options.context,
    insight: options.insight,
    tags,
    file_paths: filePaths,
  });
  if (secretFinding !== null) {
    fail(
      `refused to write entry: detected ${secretFinding.label} in ${secretFinding.field}; replace literal credentials with \${VAR} placeholders`,
    );
  }

  const resolvedHost = options.host ?? inferHost();
  const hasProvenance = options.sessionId.length > 0 || options.logRef.length > 0;
  const provenance: EntryProvenance | undefined = hasProvenance
    ? {
        host: resolvedHost,
        ...(options.sessionId.length > 0 ? { session_id: options.sessionId } : {}),
        ...(options.logRef.length > 0 ? { log_ref: options.logRef } : {}),
      }
    : undefined;

  const entry: HindsightEntry = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    host: resolvedHost,
    scope,
    ...(options.priority !== undefined ? { priority: options.priority } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
    context: options.context,
    insight: options.insight,
    tags,
    file_paths: filePaths,
    ...(options.supersedes.length > 0 ? { supersedes: options.supersedes } : {}),
  };

  const targetFile = scope === 'global' ? globalStorePath(vaultDir) : projectStorePath(vaultDir, resolveProjectIdentity(options.dir).key);
  withVaultLock(vaultDir, () => {
    appendJsonlLines(targetFile, [JSON.stringify(entry)]);
  });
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
    projectKey = resolveProjectIdentity(options.dir).key;
    reportActiveHandoffs(vaultDir, projectKey);
  }
  const entries = loadScopedEntries(vaultDir, projectKey, scope, options.includeArchived);
  const selected = selectRecallEntries(entries, {
    limit: options.limit,
    limitSpecified: options.limitSpecified,
    stratified: options.stratified,
    format: options.format,
  });

  let emitted = selected;
  if (options.format === 'compact') {
    const rendered = renderCompactWithCap(selected);
    emitted = rendered.emitted;
    if (rendered.output.length > 0) process.stdout.write(rendered.output);
  } else {
    writeEntries(selected, options.json);
  }

  reportOmittedEntries(entries, emitted);
  if (projectKey !== undefined) {
    reportEpisodicAnchor(projectKey);
    reportProjectMicroSkills(vaultDir, projectKey);
    reportFlawedRecallTraceReminder(projectKey);
  }
}

function getEntry(options: ParsedOptions, vaultDir: string): void {
  const scope: QueryScope = options.scope ?? 'all';
  const projectKey = scope === 'project' || scope === 'all' ? resolveProjectIdentity(options.dir).key : undefined;
  const entries = loadScopedEntries(vaultDir, projectKey, scope, options.includeArchived);
  const target = options.targetId;

  const exactMatches = entries.filter((entry) => entry.id === target);
  if (exactMatches.length === 1) {
    const output = options.json ? JSON.stringify(exactMatches[0]) : JSON.stringify(exactMatches[0], null, 2);
    process.stdout.write(`${output}\n`);
    return;
  }
  if (exactMatches.length > 1) {
    throw new Error(`ambiguous id ${target} found in multiple scopes; pass --scope project|global`);
  }

  if (target.length < 8) {
    fail(`id prefix must be at least 8 characters (got ${target.length})`);
  }

  const prefixMatches = entries.filter((entry) => entry.id.startsWith(target));
  if (prefixMatches.length === 0) {
    throw new Error(`entry not found: ${target}`);
  }
  if (prefixMatches.length > 1) {
    const ids = prefixMatches.map((entry) => entry.id).join(', ');
    throw new Error(`ambiguous id prefix ${target}: matches ${ids}`);
  }

  const output = options.json ? JSON.stringify(prefixMatches[0]) : JSON.stringify(prefixMatches[0], null, 2);
  process.stdout.write(`${output}\n`);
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

  const result = withVaultLock(vaultDir, () => {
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
      ...(isEntryPriority(source.priority) ? { priority: source.priority } : {}),
      ...(isPlainRecord(source.provenance) ? { provenance: source.provenance as EntryProvenance } : {}),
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
      no_restore_superseded: true,
    };

    appendJsonlLines(globalStorePath(vaultDir), [JSON.stringify(globalEntry)]);
    appendJsonlLines(projectFile, [JSON.stringify(tombstone)]);
    return { promoted: globalEntry, archived: tombstone };
  });

  if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else process.stdout.write(`Promoted ${options.targetId} to global:${result.promoted.id}\n`);
}

function archiveEntry(options: ParsedOptions, vaultDir: string): void {
  const scope: EntryScope = options.scope === 'global' ? 'global' : 'project';
  const targetFile = scope === 'global' ? globalStorePath(vaultDir) : projectStorePath(vaultDir, resolveProjectIdentity(options.dir).key);

  const tombstone = withVaultLock(vaultDir, () => {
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

    const noRestore = options.noRestoreSuperseded || options.promotedTo.length > 0;
    const record: TombstoneRecord = {
      id: options.targetId,
      timestamp: new Date().toISOString(),
      archived: true,
      ...(options.promotedTo.length > 0 ? { promoted_to: options.promotedTo } : {}),
      ...(noRestore ? { no_restore_superseded: true } : {}),
    };
    appendJsonlLines(targetFile, [JSON.stringify(record)]);
    return record;
  });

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
  if (original.no_restore_superseded === true) {
    redacted.no_restore_superseded = true;
  }
  if (reason.length > 0) redacted.redacted_reason = reason;
  return redacted;
}

function reportRedactRemoteReminder(vaultDir: string): void {
  if (!hasGitEntry(vaultDir)) return;
  if (readGitRemote(vaultDir) === null) return;
  process.stderr.write(
    'hindsight: note: redact only rewrites the local working tree; if already pushed to a git remote, rotate exposed keys and rewrite git history\n',
  );
}

function redactEntry(options: ParsedOptions, vaultDir: string): void {
  const scope: EntryScope = options.scope === 'global' ? 'global' : 'project';
  const targetFile = scope === 'global' ? globalStorePath(vaultDir) : projectStorePath(vaultDir, resolveProjectIdentity(options.dir).key);

  const summary = withVaultLock(vaultDir, () => {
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

    return {
      id: options.targetId,
      scope,
      file: realTargetFile,
      redactedLines: matched,
      redactedAt: now,
      ...(options.reason.length > 0 ? { reason: options.reason } : {}),
    };
  });

  reportRedactRemoteReminder(vaultDir);
  if (options.json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else
    process.stdout.write(`Redacted ${summary.redactedLines} line(s) for ${scope} hindsight entry ${options.targetId} in ${summary.file}\n`);
}

function printProjectKey(options: ParsedOptions, vaultDir: string): void {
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
        vault: vaultDir,
      })}\n`,
    );
  } else {
    process.stdout.write(`${identity.key}\n`);
  }
}

function main(): number {
  const options = parseArguments(process.argv.slice(2));
  if (typeof options === 'number') return options;
  const vaultDir = resolveVaultDir(options.vault);
  if (options.command === 'project-key') {
    printProjectKey(options, vaultDir);
    return 0;
  }

  if (options.command === 'add') addEntry(options, vaultDir);
  else if (options.command === 'recall') recallEntries(options, vaultDir);
  else if (options.command === 'get') getEntry(options, vaultDir);
  else if (options.command === 'search') searchEntries(options, vaultDir);
  else if (options.command === 'promote') promoteEntry(options, vaultDir);
  else if (options.command === 'archive') archiveEntry(options, vaultDir);
  else redactEntry(options, vaultDir);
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
