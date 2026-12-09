import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalLocation, sha256 } from './project-key.ts';
import { redactSecrets } from './secrets.ts';

export type HostKind = 'pi' | 'claude' | 'codex' | 'agy' | 'dsh';
export type TurnRole = 'user' | 'assistant';
export type EpisodeKind = 'cmd' | 'edit' | 'test' | 'error' | 'note';
export type EpisodeStatus = 'ok' | 'fail' | 'info';

export const ALL_HOSTS: readonly HostKind[] = ['pi', 'claude', 'codex', 'agy', 'dsh'];

export type ParsedTurn = {
  kind: 'turn';
  timestamp: string;
  host: HostKind;
  sessionId: string;
  role: TurnRole;
  content: string;
  fingerprint: string;
};

export type ParsedEpisode = {
  kind: 'episode';
  timestamp: string;
  host: HostKind;
  sessionId: string;
  episodeKind: EpisodeKind;
  status: EpisodeStatus;
  summary: string;
  fingerprint: string;
};

export type ParsedEvent = ParsedTurn | ParsedEpisode;

export type PersistedPendingCall = {
  callId: string;
  toolName: string;
  argsText: string;
};

export type PersistedPendingAgyCall = {
  toolName: string;
  argsText: string;
};

export type JsonlWatermark = {
  kind: 'jsonl';
  host: HostKind;
  sessionId: string;
  cwd: string | null;
  projectKey: string;
  mtimeMs: number;
  size: number;
  byteOffset: number;
  lineCount: number;
  fingerprints: string[];
  pendingCalls?: PersistedPendingCall[];
  pendingAgyCalls?: PersistedPendingAgyCall[];
};

export type ZstdWatermark = {
  kind: 'zstd';
  host: HostKind;
  sessionId: string;
  cwd: string | null;
  projectKey: string;
  mtimeMs: number;
  size: number;
  processedLines: number;
  fingerprints: string[];
  pendingCalls?: PersistedPendingCall[];
};

export type SourceWatermark = JsonlWatermark | ZstdWatermark;

export type DiscoveredSource = {
  host: HostKind;
  file: string;
  canonicalFile: string;
  kind: 'jsonl' | 'zstd';
};

export type DiscoveryOptions = {
  home?: string;
  explicitHome?: boolean;
  hosts?: readonly HostKind[];
  env?: NodeJS.ProcessEnv;
};

export type ParseSessionOptions = {
  watermark?: SourceWatermark;
  episodicDir?: string;
  agyWorkspaceCache?: Map<string, Map<string, string>>;
  resolveProjectKeyForCwd: (cwd: string | null) => string;
};

export type ParseSessionResult = {
  status: 'updated' | 'unchanged' | 'partial' | 'skipped-no-zstd' | 'missing';
  host: HostKind;
  file: string;
  canonicalFile: string;
  sessionId: string;
  cwd: string | null;
  projectKey: string;
  events: ParsedEvent[];
  watermark: SourceWatermark | null;
  diagnostics: string[];
  malformedLines: number;
  replayed: boolean;
};

type PendingCall = {
  toolName: string;
  argsText: string;
};

const MAX_EPISODE_CHARS = 4_096;
const EPISODE_HEAD_CHARS = 1_800;
const EPISODE_TAIL_CHARS = 1_800;
const MAX_PERSISTED_PENDING_CALLS = 64;
const ZSTD_MAX_BUFFER = 64 * 1024 * 1024;
const EDIT_TOOL_NAMES = new Set([
  'edit',
  'write',
  'edit_file',
  'write_file',
  'apply_patch',
  'multi_edit',
  'replace_file_content',
  'multi_replace_file_content',
  'notebookedit',
  'strreplace',
  'patch',
]);
const CMD_TOOL_NAMES = new Set(['bash', 'shell', 'run_command', 'exec_command', 'terminal', 'cmd', 'exec', 'shell_command']);
const READ_TOOL_NAMES = new Set(['read', 'read_file', 'view_file', 'grep', 'grep_search', 'rg', 'search_files', 'find_by_name']);
const JS_LAUNCHERS = new Set(['node', 'kitto-node', 'tsx', 'ts-node', 'bun', 'deno']);
const MEM_LOG_READ_SUBCMDS = new Set(['search', 'read', 'stats', 'status', 'date']);
const HINDSIGHT_READ_SUBCMDS = new Set(['recall', 'search', 'get']);
const EPISODIC_READ_BINS = new Set([
  'rg',
  'grep',
  'ag',
  'ack',
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'sed',
  'awk',
  'wc',
  'cut',
  'sort',
  'uniq',
  'nl',
  'bat',
  'view',
  'jq',
  'python3',
  'python',
  'node',
]);
const TEST_COMMAND_RE =
  /\b(?:vitest|jest|pytest|unittest|mocha|ava|tap|cargo\s+test|go\s+test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|vp\s+test|node\s+--test)\b/iu;

export function isHostKind(value: string): value is HostKind {
  return value === 'pi' || value === 'claude' || value === 'codex' || value === 'agy' || value === 'dsh';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeTsvText(text: string): string {
  return text.replace(/[\t\r\n]+/gu, ' ').trim();
}

export function formatUtcTimestamp(iso: string): { shard: string; display: string } {
  const ms = Date.parse(iso);
  const date = Number.isFinite(ms) ? new Date(ms) : new Date(0);
  const isoStr = date.toISOString();
  return {
    shard: isoStr.slice(0, 7),
    display: `${isoStr.slice(0, 10)} ${isoStr.slice(11, 16)}`,
  };
}

export function truncateEpisodeSummary(summary: string, suffix = ''): string {
  const maxBody = Math.max(0, MAX_EPISODE_CHARS - suffix.length);
  if (summary.length <= maxBody) return `${summary}${suffix}`;
  const totalBytes = Buffer.byteLength(summary, 'utf8');
  const marker = ` [TRUNCATED total=${totalBytes}B] `;
  const avail = Math.max(0, maxBody - marker.length);
  const headLen = Math.min(EPISODE_HEAD_CHARS, Math.floor(avail / 2));
  const tailLen = Math.min(EPISODE_TAIL_CHARS, avail - headLen);
  const head = headLen > 0 ? summary.slice(0, headLen) : '';
  const tail = tailLen > 0 ? summary.slice(-tailLen) : '';
  return `${head}${marker}${tail}${suffix}`.slice(0, MAX_EPISODE_CHARS);
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    const ms = value > 1e10 ? value : value * 1_000;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function agySessionId(file: string): string {
  const logsDir = dirname(file);
  const sysDir = dirname(logsDir);
  if (basename(logsDir) === 'logs' && basename(sysDir) === '.system_generated') {
    return basename(dirname(sysDir));
  }
  return basename(file, '.jsonl');
}

function agyHomeFromTranscript(file: string): string | null {
  const logsDir = dirname(file);
  const sysDir = dirname(logsDir);
  const convDir = dirname(sysDir);
  const brainDir = dirname(convDir);
  if (basename(logsDir) === 'logs' && basename(sysDir) === '.system_generated' && basename(brainDir) === 'brain') {
    return dirname(brainDir);
  }
  return null;
}

function parseFirstWorkspaceUriPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    for (const item of parsed) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const trimmed = item.trim();
      if (trimmed.startsWith('file://')) {
        try {
          return fileURLToPath(trimmed);
        } catch {
          continue;
        }
      }
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

type SqliteModule = {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean },
  ) => {
    prepare(sql: string): { all(): unknown[] };
    close(): void;
  };
};

function loadSqliteModule(): SqliteModule | null {
  try {
    const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltin !== 'function') return null;
    const mod = getBuiltin('node:sqlite') as Partial<SqliteModule> | undefined;
    return typeof mod?.DatabaseSync === 'function' ? (mod as SqliteModule) : null;
  } catch {
    return null;
  }
}

function loadAgyWorkspaceMap(dbPath: string, cache?: Map<string, Map<string, string>>): Map<string, string> {
  const canonicalDb = canonicalLocation(dbPath);
  const cached = cache?.get(canonicalDb);
  if (cached !== undefined) return cached;

  const map = new Map<string, string>();
  const sqlite = existsSync(dbPath) ? loadSqliteModule() : null;
  if (sqlite) {
    let tempDir: string | null = null;
    let db: InstanceType<SqliteModule['DatabaseSync']> | null = null;
    try {
      // Copy DB (+ WAL if present) into a private temp dir so SQLite never creates -shm/-wal files inside agyHome.
      tempDir = mkdtempSync(join(tmpdir(), 'kitto-agy-db-'));
      chmodSync(tempDir, 0o700);
      const copyPath = join(tempDir, 'conversation_summaries.db');
      copyFileSync(dbPath, copyPath);
      const walPath = `${dbPath}-wal`;
      if (existsSync(walPath)) copyFileSync(walPath, `${copyPath}-wal`);

      db = new sqlite.DatabaseSync(copyPath, { readOnly: true });
      const rows = db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries').all() as Array<{
        conversation_id?: unknown;
        workspace_uris?: unknown;
      }>;
      for (const row of rows) {
        if (typeof row.conversation_id !== 'string' || !row.conversation_id) continue;
        const cwd = parseFirstWorkspaceUriPath(row.workspace_uris);
        if (cwd) map.set(row.conversation_id, cwd);
      }
    } catch {
      // Missing table, unreadable DB, or incompatible agy schema: degrade gracefully to _unscoped
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
      if (tempDir) {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore temp cleanup errors
        }
      }
    }
  }

  cache?.set(canonicalDb, map);
  return map;
}

function lookupAgyWorkspaceCwd(transcriptFile: string, sessionId: string, cache?: Map<string, Map<string, string>>): string | null {
  const agyHome = agyHomeFromTranscript(transcriptFile);
  if (!agyHome) return null;
  const dbPath = join(agyHome, 'conversation_summaries.db');
  return loadAgyWorkspaceMap(dbPath, cache).get(sessionId) ?? null;
}

function defaultSessionId(host: HostKind, file: string): string {
  if (host === 'agy') return agySessionId(file);
  if (host === 'dsh') return basename(dirname(file));
  return basename(file, '.jsonl');
}

function* walkJsonlFiles(root: string): Generator<string> {
  if (!existsSync(root)) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) yield* walkJsonlFiles(full);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield full;
  }
}

function* walkAgyTranscripts(brainRoot: string): Generator<string> {
  if (!existsSync(brainRoot)) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(brainRoot, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const transcript = join(brainRoot, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(transcript)) yield transcript;
  }
}

function* walkDshSessions(sessionsRoot: string): Generator<string> {
  if (!existsSync(sessionsRoot)) return;
  let projects: Dirent[];
  try {
    projects = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  projects.sort((a, b) => a.name.localeCompare(b.name));
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectDir = join(sessionsRoot, project.name);
    let sessions: Dirent[];
    try {
      sessions = readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    sessions.sort((a, b) => a.name.localeCompare(b.name));
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const file = join(projectDir, session.name, 'session.v4.jsonl.zstd');
      if (existsSync(file)) yield file;
    }
  }
}

function nonEmptyEnv(env: NodeJS.ProcessEnv, key: string): string | null {
  const raw = env[key];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

export function discoverHostSources(options: DiscoveryOptions = {}): DiscoveredSource[] {
  const env = options.env ?? process.env;
  const home = options.home !== undefined ? resolve(options.home) : resolve(nonEmptyEnv(env, 'HOME') ?? homedir());
  const explicitHome = options.explicitHome ?? options.home !== undefined;
  const hosts = options.hosts && options.hosts.length > 0 ? options.hosts : ALL_HOSTS;

  const roots: Array<{ host: HostKind; dir: string }> = [];
  if (hosts.includes('pi')) {
    const piSessionDir = !explicitHome ? nonEmptyEnv(env, 'PI_SESSION_DIR') : null;
    const piAgentDir = !explicitHome ? nonEmptyEnv(env, 'PI_CODING_AGENT_DIR') : null;
    const dir = piSessionDir
      ? resolve(piSessionDir)
      : piAgentDir
        ? join(resolve(piAgentDir), 'sessions')
        : join(home, '.pi', 'agent', 'sessions');
    roots.push({ host: 'pi', dir });
  }
  if (hosts.includes('claude')) {
    const claudeProjects = !explicitHome ? nonEmptyEnv(env, 'CLAUDE_PROJECTS_DIR') : null;
    const claudeConfig = !explicitHome ? nonEmptyEnv(env, 'CLAUDE_CONFIG_DIR') : null;
    const dir = claudeProjects
      ? resolve(claudeProjects)
      : claudeConfig
        ? join(resolve(claudeConfig), 'projects')
        : join(home, '.claude', 'projects');
    roots.push({ host: 'claude', dir });
  }
  if (hosts.includes('codex')) {
    const codexHome = !explicitHome && nonEmptyEnv(env, 'CODEX_HOME') ? resolve(nonEmptyEnv(env, 'CODEX_HOME')!) : join(home, '.codex');
    roots.push({ host: 'codex', dir: join(codexHome, 'sessions') });
    roots.push({ host: 'codex', dir: join(codexHome, 'archived_sessions') });
  }
  if (hosts.includes('agy')) {
    const agyHome =
      !explicitHome && nonEmptyEnv(env, 'AGY_HOME') ? resolve(nonEmptyEnv(env, 'AGY_HOME')!) : join(home, '.gemini', 'antigravity-cli');
    roots.push({ host: 'agy', dir: join(agyHome, 'brain') });
  }
  if (hosts.includes('dsh')) {
    const dshHome = !explicitHome && nonEmptyEnv(env, 'DSH_HOME') ? resolve(nonEmptyEnv(env, 'DSH_HOME')!) : join(home, '.dsh');
    roots.push({ host: 'dsh', dir: join(dshHome, 'sessions') });
  }

  const seenCanonical = new Set<string>();
  const discovered: DiscoveredSource[] = [];
  for (const { host, dir } of roots) {
    const walker = host === 'agy' ? walkAgyTranscripts(dir) : host === 'dsh' ? walkDshSessions(dir) : walkJsonlFiles(dir);
    for (const file of walker) {
      const canonicalFile = canonicalLocation(file);
      if (seenCanonical.has(canonicalFile)) continue;
      seenCanonical.add(canonicalFile);
      discovered.push({
        host,
        file,
        canonicalFile,
        kind: host === 'dsh' ? 'zstd' : 'jsonl',
      });
    }
  }
  return discovered;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) parts.push(item);
      continue;
    }
    if (!isPlainRecord(item)) continue;
    const blockType = typeof item.type === 'string' ? item.type : '';
    if (
      blockType === 'thinking' ||
      blockType === 'reasoning' ||
      blockType === 'redacted_thinking' ||
      blockType === 'tool_use' ||
      blockType === 'toolCall' ||
      blockType === 'tool_result'
    ) {
      continue;
    }
    if (typeof item.text === 'string' && item.text.trim().length > 0) {
      parts.push(item.text);
    } else if (typeof item.content === 'string' && item.content.trim().length > 0) {
      parts.push(item.content);
    }
  }
  return parts.join('\n');
}

function extractToolOutputText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (isPlainRecord(item)) {
        if (typeof item.text === 'string') parts.push(item.text);
        else if (typeof item.content === 'string') parts.push(item.content);
        else parts.push(JSON.stringify(item));
      }
    }
    return parts.join('\n');
  }
  if (isPlainRecord(content)) {
    if (typeof content.output === 'string') return content.output;
    if (typeof content.stdout === 'string') return content.stdout;
    if (typeof content.text === 'string') return content.text;
    return JSON.stringify(content);
  }
  return '';
}

function isCodexInjectedUserBlock(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^# AGENTS\.md instructions\b/u.test(trimmed)) return true;
  if (/^<environment_context>(?:[\s\S]*<\/environment_context>)?$/u.test(trimmed)) return true;
  return false;
}

function extractCodexUserText(content: unknown): string {
  if (typeof content === 'string') {
    return isCodexInjectedUserBlock(content) ? '' : content;
  }
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim().length > 0 && !isCodexInjectedUserBlock(item)) parts.push(item);
      continue;
    }
    if (!isPlainRecord(item)) continue;
    const blockType = typeof item.type === 'string' ? item.type : '';
    if (
      blockType === 'thinking' ||
      blockType === 'reasoning' ||
      blockType === 'redacted_thinking' ||
      blockType === 'tool_use' ||
      blockType === 'toolCall' ||
      blockType === 'tool_result'
    ) {
      continue;
    }
    const candidate = typeof item.text === 'string' ? item.text : typeof item.content === 'string' ? item.content : '';
    if (candidate.trim().length > 0 && !isCodexInjectedUserBlock(candidate)) {
      parts.push(candidate);
    }
  }
  return parts.join('\n');
}

function unwrapJsonEncodedValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'string') return parsed;
    } catch {
      return value;
    }
  }
  return value;
}

function normalizeAgyArgs(rawArgs: unknown): unknown {
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isPlainRecord(parsed)) return normalizeAgyArgs(parsed);
      } catch {
        return rawArgs;
      }
    }
    return unwrapJsonEncodedValue(rawArgs);
  }
  if (!isPlainRecord(rawArgs)) return rawArgs;
  const normalized: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rawArgs)) {
    normalized[key] = unwrapJsonEncodedValue(val);
  }
  return normalized;
}

function stringifyArgs(args: unknown): string {
  if (typeof args === 'string') return args;
  if (args === null || args === undefined) return '';
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

function extractCommandText(argsText: string): string {
  const trimmed = argsText.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainRecord(parsed)) {
        for (const key of ['CommandLine', 'command', 'cmd', 'script', 'Path', 'path', 'file_path', 'target', 'query']) {
          if (typeof parsed[key] === 'string' && parsed[key].trim().length > 0) {
            return parsed[key].trim();
          }
        }
      }
    } catch {
      // fall back to raw args text
    }
  }
  return trimmed;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function sanitizePlaceholderQuery(raw: string): string {
  const safe = normalizeTsvText(redactSecrets(stripQuotes(raw))).replaceAll('"', "'");
  return safe.length > 80 ? safe.slice(0, 80) : safe;
}

function estimateHitCount(outputText: string): number {
  const jsonTotalMatch = /"total_hits"\s*:\s*(\d+)/u.exec(outputText);
  if (jsonTotalMatch) return Number(jsonTotalMatch[1]);
  const jsonRangeMatch = /"total_in_range"\s*:\s*(\d+)/u.exec(outputText);
  if (jsonRangeMatch) return Number(jsonRangeMatch[1]);
  const textTotalMatch = /\btotal_hits[=:]\s*(\d+)/u.exec(outputText);
  if (textTotalMatch) return Number(textTotalMatch[1]);
  const seqMatches = outputText.match(/#seq\d+/gu);
  if (seqMatches && seqMatches.length > 0) return seqMatches.length;

  const trimmed = outputText.trim();
  if (!trimmed) return 0;
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed.length;
    } catch {
      // fall back to line count
    }
  }
  const lines = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith('{"total_hits":') &&
        !line.startsWith('{"total_in_range":') &&
        !line.startsWith('hindsight:') &&
        !line.startsWith('mem-log:'),
    );
  return lines.length;
}

function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let currentSegment: string[] = [];
  let currentToken = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  const pushToken = (): void => {
    if (hasToken) {
      currentSegment.push(currentToken);
      currentToken = '';
      hasToken = false;
    }
  };

  const pushSegment = (): void => {
    pushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else currentToken += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          currentToken += next;
          i += 1;
          continue;
        }
      }
      if (ch === '"') quote = null;
      else currentToken += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      currentToken += command[i + 1];
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      pushSegment();
      continue;
    }
    if (ch === '&' && command[i + 1] === '&') {
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === '|') {
      pushSegment();
      if (command[i + 1] === '|') i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      pushToken();
      continue;
    }
    currentToken += ch;
    hasToken = true;
  }
  pushSegment();
  return segments;
}

function isCommandToolName(lowerTool: string): boolean {
  return (
    lowerTool === '' ||
    lowerTool === 'tool' ||
    CMD_TOOL_NAMES.has(lowerTool) ||
    lowerTool.includes('bash') ||
    lowerTool.includes('command') ||
    lowerTool.includes('shell')
  );
}

function extractPositionalAfter(tokens: readonly string[], startIndex: number): string {
  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.startsWith('--')) {
      if (
        token === '--file' ||
        token === '--role' ||
        token === '--since' ||
        token === '--until' ||
        token === '--dir' ||
        token === '--limit' ||
        token === '--offset' ||
        token === '--order' ||
        token === '--max-chars' ||
        token === '--mode' ||
        token === '--by' ||
        token === '--shard' ||
        token === '--from-seq' ||
        token === '--to-seq' ||
        token === '--around-seq' ||
        token === '--radius' ||
        token === '--tail' ||
        token === '--scope' ||
        token === '--vault' ||
        token === '--format' ||
        token === '--episodic-dir' ||
        token === '--home' ||
        token === '--hosts' ||
        token === '--project'
      ) {
        i += 1;
      }
      continue;
    }
    if (token.startsWith('-')) continue;
    return token;
  }
  return '';
}

function skipCommandWrappers(tokens: readonly string[]): number {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(tok)) {
      i += 1;
      continue;
    }
    const bin = basename(tok);
    if (bin === 'env') {
      i += 1;
      while (i < tokens.length && (tokens[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[i]))) {
        if (tokens[i] === '-u' || tokens[i] === '-C') i += 1;
        i += 1;
      }
      continue;
    }
    if (bin === 'timeout') {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '-s' || tokens[i] === '-k' || tokens[i] === '--signal' || tokens[i] === '--kill-after') i += 1;
        i += 1;
      }
      if (i < tokens.length) i += 1;
      continue;
    }
    if (bin === 'command' || bin === 'exec' || bin === 'nohup' || bin === 'time' || bin === 'nice' || bin === 'sudo') {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) i += 1;
      continue;
    }
    break;
  }
  return i;
}

function findMemoryScriptInvocation(
  tokens: readonly string[],
): { tool: 'mem-log' | 'hindsight'; subcmd: string; scriptIdx: number } | null {
  const start = skipCommandWrappers(tokens);
  if (start >= tokens.length) return null;

  const firstBin = basename(tokens[start]);
  let scriptIdx = -1;
  if (firstBin === 'mem-log' || firstBin === 'mem-log.ts' || firstBin === 'hindsight' || firstBin === 'hindsight.ts') {
    scriptIdx = start;
  } else {
    let launcherIdx = -1;
    if (JS_LAUNCHERS.has(firstBin)) {
      launcherIdx = start;
    } else if (firstBin === 'npx' && start + 1 < tokens.length) {
      const nextBin = basename(tokens[start + 1]);
      if (nextBin === 'tsx' || nextBin === 'ts-node') launcherIdx = start + 1;
    }
    if (launcherIdx >= 0) {
      let j = launcherIdx + 1;
      while (j < tokens.length && tokens[j].startsWith('-')) {
        const flag = tokens[j];
        if (flag === '-e' || flag === '--eval' || flag === '-p' || flag === '--print') {
          return null;
        }
        if (
          flag === '-r' ||
          flag === '--require' ||
          flag === '--import' ||
          flag === '--loader' ||
          flag === '--conditions' ||
          flag === '-C'
        ) {
          j += 1;
        }
        j += 1;
      }
      if (j < tokens.length) {
        const candidateBin = basename(tokens[j]);
        if (
          candidateBin === 'mem-log' ||
          candidateBin === 'mem-log.ts' ||
          candidateBin === 'hindsight' ||
          candidateBin === 'hindsight.ts'
        ) {
          scriptIdx = j;
        }
      }
    }
  }

  if (scriptIdx < 0) return null;
  const scriptBin = basename(tokens[scriptIdx]);
  const subcmd = tokens[scriptIdx + 1] ?? '';
  if (scriptBin === 'mem-log' || scriptBin === 'mem-log.ts') {
    if (!MEM_LOG_READ_SUBCMDS.has(subcmd)) return null;
    return { tool: 'mem-log', subcmd, scriptIdx };
  }
  if (scriptBin === 'hindsight' || scriptBin === 'hindsight.ts') {
    if (!HINDSIGHT_READ_SUBCMDS.has(subcmd)) return null;
    return { tool: 'hindsight', subcmd, scriptIdx };
  }
  return null;
}

function tokenTouchesEpisodicPath(
  token: string,
  normalizedEpisodic: string | null,
  lexicalEpisodic: string | null,
  allowBareShardFile: boolean,
): boolean {
  if (!token) return false;
  if (normalizedEpisodic !== null && token.includes(normalizedEpisodic)) return true;
  if (lexicalEpisodic !== null && token.includes(lexicalEpisodic)) return true;
  if (/\$KITTO_HOME\/episodic\b|\$\{KITTO_HOME\}\/episodic\b/u.test(token)) return true;
  if (/(?:^|[\s/"'=])episodic\/(?:projects\/|_unscoped\/)/u.test(token)) return true;
  if (allowBareShardFile && /^(?:turns|episodes)-\d{4}-\d{2}\.tsv$/u.test(token)) return true;
  if (/\/(?:turns|episodes)-\d{4}-\d{2}\.tsv$/u.test(token)) return true;
  return false;
}

export function detectSelfSearchPlaceholder(toolName: string, argsText: string, outputText: string, episodicDir?: string): string | null {
  const lowerTool = toolName.toLowerCase();
  if (EDIT_TOOL_NAMES.has(lowerTool)) return null;

  const cmd = extractCommandText(argsText);
  const hits = estimateHitCount(outputText);
  const normalizedEpisodic = episodicDir ? canonicalLocation(episodicDir) : null;
  const lexicalEpisodic = episodicDir ? resolve(episodicDir) : null;

  if (cmd) {
    if (isCommandToolName(lowerTool)) {
      const segments = splitShellSegments(cmd);
      for (const tokens of segments) {
        const inv = findMemoryScriptInvocation(tokens);
        if (!inv) continue;
        if (inv.tool === 'mem-log') {
          let query = extractPositionalAfter(tokens, inv.scriptIdx + 2);
          if (!query && inv.subcmd === 'read') {
            const shardIdx = tokens.indexOf('--shard', inv.scriptIdx + 2);
            const aroundIdx = tokens.indexOf('--around-seq', inv.scriptIdx + 2);
            const fromIdx = tokens.indexOf('--from-seq', inv.scriptIdx + 2);
            const seqIdx = aroundIdx >= 0 ? aroundIdx : fromIdx;
            const parts: string[] = [];
            if (shardIdx >= 0 && tokens[shardIdx + 1]) parts.push(`shard=${tokens[shardIdx + 1]}`);
            if (seqIdx >= 0 && tokens[seqIdx + 1]) parts.push(`seq=${tokens[seqIdx + 1]}`);
            query = parts.join(' ');
          }
          return `[MEM_SEARCH_OMITTED tool=mem-log subcmd=${sanitizePlaceholderQuery(inv.subcmd)} query="${sanitizePlaceholderQuery(query)}" hits=${hits}]`;
        }
        const query = inv.subcmd === 'search' || inv.subcmd === 'get' ? extractPositionalAfter(tokens, inv.scriptIdx + 2) : '';
        return `[MEM_SEARCH_OMITTED tool=hindsight subcmd=${inv.subcmd} query="${sanitizePlaceholderQuery(query)}" hits=${hits}]`;
      }

      // Direct shell reads/searches targeting $KITTO_HOME/episodic/
      for (const tokens of segments) {
        const start = skipCommandWrappers(tokens);
        if (start >= tokens.length) continue;
        const firstBin = basename(tokens[start]);
        if (!EPISODIC_READ_BINS.has(firstBin)) continue;
        const isSearchBin = firstBin === 'rg' || firstBin === 'grep' || firstBin === 'ag' || firstBin === 'ack';
        const argTokens = tokens.slice(start + 1);
        const touchedToken = argTokens.find((tok) => tokenTouchesEpisodicPath(tok, normalizedEpisodic, lexicalEpisodic, !isSearchBin));
        if (!touchedToken) continue;
        const subcmd = isSearchBin ? 'search' : 'read';
        let query = '';
        if (isSearchBin) {
          query = extractPositionalAfter(tokens, start + 1);
        } else {
          const fileMatch = /(?:turns|episodes)-\d{4}-\d{2}\.tsv/u.exec(touchedToken);
          query = fileMatch ? fileMatch[0] : basename(touchedToken);
        }
        return `[MEM_SEARCH_OMITTED tool=${sanitizePlaceholderQuery(firstBin) || 'tool'} subcmd=${subcmd} query="${sanitizePlaceholderQuery(query)}" hits=${hits}]`;
      }
    } else if (READ_TOOL_NAMES.has(lowerTool) || lowerTool.includes('read') || lowerTool.includes('grep') || lowerTool.includes('search')) {
      if (tokenTouchesEpisodicPath(cmd, normalizedEpisodic, lexicalEpisodic, true)) {
        const isSearchTool = lowerTool.includes('grep') || lowerTool.includes('search') || lowerTool === 'rg';
        const subcmd = isSearchTool ? 'search' : 'read';
        const fileMatch = /(?:turns|episodes)-\d{4}-\d{2}\.tsv/u.exec(cmd);
        const query = fileMatch ? fileMatch[0] : basename(cmd);
        return `[MEM_SEARCH_OMITTED tool=${sanitizePlaceholderQuery(lowerTool) || 'tool'} subcmd=${subcmd} query="${sanitizePlaceholderQuery(query)}" hits=${hits}]`;
      }
    }
    return null;
  }

  // Fallback for orphaned tool observations where tool_call context is absent
  if (
    /"total_hits"\s*:\s*\d+/u.test(outputText) &&
    /"shown"\s*:\s*\d+/u.test(outputText) &&
    /"truncated"\s*:\s*(?:true|false)/u.test(outputText)
  ) {
    return `[MEM_SEARCH_OMITTED tool=mem-log subcmd=search query="" hits=${hits}]`;
  }
  if (
    /"total_in_range"\s*:\s*\d+/u.test(outputText) &&
    /"shown"\s*:\s*\d+/u.test(outputText) &&
    /"truncated"\s*:\s*(?:true|false)/u.test(outputText)
  ) {
    return `[MEM_SEARCH_OMITTED tool=mem-log subcmd=read query="" hits=${hits}]`;
  }
  if (
    /"by"\s*:\s*"(?:day|session|role|status)"/u.test(outputText) &&
    /"total_hits"\s*:\s*\d+/u.test(outputText) &&
    /"groups"\s*:\s*\[/u.test(outputText)
  ) {
    return `[MEM_SEARCH_OMITTED tool=mem-log subcmd=stats query="" hits=${hits}]`;
  }

  return null;
}

function classifyEpisode(
  toolName: string,
  argsText: string,
  outputText: string,
  isError: boolean,
): { episodeKind: EpisodeKind; status: EpisodeStatus } {
  const lowerTool = toolName.toLowerCase();
  const cmd = extractCommandText(argsText);
  const failedFromOutput =
    /Command exited with code [1-9]\d*/iu.test(outputText) ||
    /\bExit code:\s*[1-9]\d*/iu.test(outputText) ||
    /\bexit status [1-9]\d*/iu.test(outputText);
  const failed = isError || failedFromOutput;

  if (EDIT_TOOL_NAMES.has(lowerTool)) {
    return { episodeKind: 'edit', status: failed ? 'fail' : 'ok' };
  }
  if (CMD_TOOL_NAMES.has(lowerTool) || lowerTool.includes('bash') || lowerTool.includes('command') || lowerTool.includes('shell')) {
    if (TEST_COMMAND_RE.test(cmd)) {
      return { episodeKind: 'test', status: failed ? 'fail' : 'ok' };
    }
    return { episodeKind: 'cmd', status: failed ? 'fail' : 'ok' };
  }
  if (failed) {
    return { episodeKind: 'error', status: 'fail' };
  }
  return { episodeKind: 'note', status: 'info' };
}

function buildEpisodeSummary(
  toolName: string,
  argsText: string,
  outputText: string,
  episodicDir: string | undefined,
  suffix = '',
): { summary: string; isSelfSearch: boolean } {
  const placeholder = detectSelfSearchPlaceholder(toolName, argsText, outputText, episodicDir);
  if (placeholder !== null) {
    return { summary: placeholder, isSelfSearch: true };
  }
  const cmd = extractCommandText(argsText);
  const label = toolName || 'tool';
  const rawParts: string[] = [`[${label}]`];
  if (cmd) rawParts.push(cmd);
  const normalizedOut = normalizeTsvText(outputText);
  if (normalizedOut) rawParts.push(`=> ${normalizedOut}`);
  const normalized = normalizeTsvText(redactSecrets(rawParts.join(' ')));
  const truncated = truncateEpisodeSummary(normalized, suffix);
  return { summary: truncated, isSelfSearch: false };
}

type ParserContext = {
  host: HostKind;
  sessionId: string;
  cwd: string | null;
  lastIso: string;
  episodicDir?: string;
  pendingCalls: Map<string, PendingCall>;
  pendingAgyCalls: PendingCall[];
  occurrenceCounts: Map<string, number>;
  events: ParsedEvent[];
};

function computeFingerprint(ctx: ParserContext, baseKey: string): string {
  const count = ctx.occurrenceCounts.get(baseKey) ?? 0;
  ctx.occurrenceCounts.set(baseKey, count + 1);
  return sha256(`${baseKey}#${count}`).slice(0, 24);
}

function pushTurn(ctx: ParserContext, iso: string | null, role: TurnRole, rawText: string, suffix = ''): void {
  const cleaned = normalizeTsvText(redactSecrets(rawText));
  if (!cleaned) return;
  const content = suffix ? `${cleaned}${suffix}` : cleaned;
  const timestamp = iso ?? ctx.lastIso;
  const fp = computeFingerprint(ctx, `${ctx.host}|${ctx.sessionId}|turn|${timestamp}|${role}|${content}`);
  ctx.events.push({
    kind: 'turn',
    timestamp,
    host: ctx.host,
    sessionId: ctx.sessionId,
    role,
    content,
    fingerprint: fp,
  });
}

function pushEpisode(ctx: ParserContext, iso: string | null, episodeKind: EpisodeKind, status: EpisodeStatus, summary: string): void {
  const cleaned = normalizeTsvText(summary);
  if (!cleaned) return;
  const timestamp = iso ?? ctx.lastIso;
  const fp = computeFingerprint(ctx, `${ctx.host}|${ctx.sessionId}|episode|${timestamp}|${episodeKind}|${status}|${cleaned}`);
  ctx.events.push({
    kind: 'episode',
    timestamp,
    host: ctx.host,
    sessionId: ctx.sessionId,
    episodeKind,
    status,
    summary: cleaned,
    fingerprint: fp,
  });
}

function parsePiRow(row: Record<string, unknown>, ctx: ParserContext): void {
  const iso = toIso(row.timestamp);
  if (iso) ctx.lastIso = iso;
  if (row.type === 'session') {
    if (typeof row.id === 'string' && row.id) ctx.sessionId = row.id;
    if (typeof row.cwd === 'string' && row.cwd) ctx.cwd = row.cwd;
    return;
  }
  if (row.type !== 'message') return;
  const msg = isPlainRecord(row.message) ? row.message : null;
  if (!msg) return;
  const msgIso = iso ?? toIso(msg.timestamp);
  if (msgIso) ctx.lastIso = msgIso;

  if (msg.role === 'user') {
    pushTurn(ctx, msgIso, 'user', extractTextContent(msg.content));
    return;
  }
  if (msg.role === 'assistant') {
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!isPlainRecord(block)) continue;
        if (block.type === 'toolCall' || block.type === 'tool_use') {
          const callId = typeof block.id === 'string' ? block.id : '';
          const toolName = typeof block.name === 'string' ? block.name : 'tool';
          const argsText = stringifyArgs(block.arguments ?? block.input);
          if (callId) ctx.pendingCalls.set(callId, { toolName, argsText });
        }
      }
    }
    pushTurn(ctx, msgIso, 'assistant', extractTextContent(msg.content));
    return;
  }
  if (msg.role === 'toolResult') {
    const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : '';
    const pending = callId ? ctx.pendingCalls.get(callId) : undefined;
    if (callId) ctx.pendingCalls.delete(callId);
    const toolName = (typeof msg.toolName === 'string' && msg.toolName) || pending?.toolName || 'tool';
    const argsText = pending?.argsText ?? '';
    const outputText = extractToolOutputText(msg.content);
    const isError = msg.isError === true;
    const { summary, isSelfSearch } = buildEpisodeSummary(toolName, argsText, outputText, ctx.episodicDir);
    const classified = isSelfSearch
      ? { episodeKind: 'cmd' as const, status: isError ? ('fail' as const) : ('ok' as const) }
      : classifyEpisode(toolName, argsText, outputText, isError);
    pushEpisode(ctx, msgIso, classified.episodeKind, classified.status, summary);
  }
}

function parseClaudeRow(row: Record<string, unknown>, ctx: ParserContext): void {
  const iso = toIso(row.timestamp);
  if (iso) ctx.lastIso = iso;
  if (typeof row.sessionId === 'string' && row.sessionId) ctx.sessionId = row.sessionId;
  if (typeof row.cwd === 'string' && row.cwd) ctx.cwd = row.cwd;

  if (row.type === 'user') {
    const msg = isPlainRecord(row.message) ? row.message : row;
    const content = msg.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isPlainRecord(block) || block.type !== 'tool_result') continue;
        const callId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
        const pending = callId ? ctx.pendingCalls.get(callId) : undefined;
        if (callId) ctx.pendingCalls.delete(callId);
        const toolName = pending?.toolName ?? 'tool';
        const argsText = pending?.argsText ?? '';
        const outputText = extractToolOutputText(block.content);
        const isError = block.is_error === true;
        const { summary, isSelfSearch } = buildEpisodeSummary(toolName, argsText, outputText, ctx.episodicDir);
        const classified = isSelfSearch
          ? { episodeKind: 'cmd' as const, status: isError ? ('fail' as const) : ('ok' as const) }
          : classifyEpisode(toolName, argsText, outputText, isError);
        pushEpisode(ctx, iso, classified.episodeKind, classified.status, summary);
      }
    }
    pushTurn(ctx, iso, 'user', extractTextContent(content));
    return;
  }

  if (row.type === 'assistant') {
    const msg = isPlainRecord(row.message) ? row.message : row;
    const content = msg.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isPlainRecord(block) || block.type !== 'tool_use') continue;
        const callId = typeof block.id === 'string' ? block.id : '';
        const toolName = typeof block.name === 'string' ? block.name : 'tool';
        const argsText = stringifyArgs(block.input);
        if (callId) ctx.pendingCalls.set(callId, { toolName, argsText });
      }
    }
    pushTurn(ctx, iso, 'assistant', extractTextContent(content));
  }
}

function parseCodexRow(row: Record<string, unknown>, ctx: ParserContext): void {
  const payload = isPlainRecord(row.payload) ? row.payload : {};
  const iso = toIso(row.timestamp ?? payload.timestamp);
  if (iso) ctx.lastIso = iso;

  if (row.type === 'session_meta') {
    const id = payload.id ?? payload.session_id;
    if (typeof id === 'string' && id) ctx.sessionId = id;
    if (typeof payload.cwd === 'string' && payload.cwd) ctx.cwd = payload.cwd;
    return;
  }
  if (row.type === 'turn_context') {
    if (typeof payload.cwd === 'string' && payload.cwd) ctx.cwd = payload.cwd;
    return;
  }
  if (row.type === 'response_item') {
    if (payload.type === 'message') {
      if (payload.role === 'user') {
        pushTurn(ctx, iso, 'user', extractCodexUserText(payload.content));
      } else if (payload.role === 'assistant') {
        pushTurn(ctx, iso, 'assistant', extractTextContent(payload.content));
      }
      return;
    }
    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
      const toolName = typeof payload.name === 'string' ? payload.name : 'tool';
      const argsText = stringifyArgs(payload.arguments ?? payload.input);
      if (callId) ctx.pendingCalls.set(callId, { toolName, argsText });
      return;
    }
    if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
      const pending = callId ? ctx.pendingCalls.get(callId) : undefined;
      if (callId) ctx.pendingCalls.delete(callId);
      const toolName = pending?.toolName ?? 'tool';
      const argsText = pending?.argsText ?? '';
      const outputText = extractToolOutputText(payload.output);
      const { summary, isSelfSearch } = buildEpisodeSummary(toolName, argsText, outputText, ctx.episodicDir);
      const classified = isSelfSearch
        ? { episodeKind: 'cmd' as const, status: 'ok' as const }
        : classifyEpisode(toolName, argsText, outputText, false);
      pushEpisode(ctx, iso, classified.episodeKind, classified.status, summary);
      return;
    }
    return;
  }
  if (row.type === 'event_msg') {
    if (payload.type === 'task_complete' && isPlainRecord(payload.error)) {
      const errMsg = typeof payload.error.message === 'string' ? payload.error.message : JSON.stringify(payload.error);
      const cleaned = truncateEpisodeSummary(normalizeTsvText(redactSecrets(`[error] ${errMsg}`)));
      pushEpisode(ctx, iso, 'error', 'fail', cleaned);
    } else if (payload.type === 'user_message' && typeof payload.message === 'string') {
      pushTurn(ctx, iso, 'user', payload.message);
    } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
      pushTurn(ctx, iso, 'assistant', payload.message);
    }
  }
}

function parseAgyRow(row: Record<string, unknown>, lineNumber: number, ctx: ParserContext): void {
  const iso = toIso(row.created_at ?? row.timestamp);
  if (iso) ctx.lastIso = iso;
  if (typeof row.cwd === 'string' && row.cwd && !ctx.cwd) ctx.cwd = row.cwd;

  const hasTruncated = Array.isArray(row.truncated_fields) && row.truncated_fields.length > 0;
  const truncSuffix = hasTruncated ? ` [agy:truncated_line=${lineNumber}]` : '';

  if (row.type === 'USER_INPUT') {
    const text = extractTextContent(row.content);
    pushTurn(ctx, iso, 'user', text, truncSuffix);
    return;
  }
  if (row.type === 'PLANNER_RESPONSE') {
    if (Array.isArray(row.tool_calls)) {
      for (const tc of row.tool_calls) {
        if (!isPlainRecord(tc)) continue;
        const toolName = typeof tc.name === 'string' ? tc.name : 'tool';
        const argsText = stringifyArgs(normalizeAgyArgs(tc.args ?? tc.arguments ?? tc.input));
        ctx.pendingAgyCalls.push({ toolName, argsText });
      }
    }
    const text = extractTextContent(row.content ?? row.response);
    pushTurn(ctx, iso, 'assistant', text, truncSuffix);
    return;
  }
  if (row.type === 'GENERIC' || row.type === 'TOOL_RESULT' || row.type === 'COMMAND_OUTPUT') {
    const pending = ctx.pendingAgyCalls.shift();
    const toolName = (typeof row.tool_name === 'string' && row.tool_name) || pending?.toolName || 'tool';
    const argsText = pending?.argsText ?? stringifyArgs(normalizeAgyArgs(row.args));
    const contentText = extractToolOutputText(row.content);
    const errorText = typeof row.error === 'string' ? row.error : isPlainRecord(row.error) ? JSON.stringify(row.error) : '';
    const outputText = errorText ? `${contentText}\n${errorText}`.trim() : contentText;
    const isError = Boolean(errorText) || row.status === 'ERROR' || row.status === 'FAILED';
    const { summary, isSelfSearch } = buildEpisodeSummary(toolName, argsText, outputText, ctx.episodicDir, truncSuffix);
    const classified = isSelfSearch
      ? { episodeKind: 'cmd' as const, status: isError ? ('fail' as const) : ('ok' as const) }
      : classifyEpisode(toolName, argsText, outputText, isError);
    pushEpisode(ctx, iso, classified.episodeKind, classified.status, summary);
  }
}

function parseDshRow(row: Record<string, unknown>, ctx: ParserContext): void {
  const iso = toIso(row.time ?? row.createdAt ?? row.timestamp);
  if (iso) ctx.lastIso = iso;
  const data = isPlainRecord(row.data) ? row.data : {};

  if (row.type === 'session') {
    if (typeof row.id === 'string' && row.id) ctx.sessionId = row.id;
    if (typeof row.cwd === 'string' && row.cwd) ctx.cwd = row.cwd;
    return;
  }
  if (row.type === 'user/message') {
    const msg = isPlainRecord(data.message) ? data.message : data;
    pushTurn(ctx, iso, 'user', extractTextContent(msg.content));
    return;
  }
  if (row.type === 'assistant/message') {
    const msg = isPlainRecord(data.message) ? data.message : data;
    pushTurn(ctx, iso, 'assistant', extractTextContent(msg.content));
    return;
  }
  if (row.type === 'tool/call') {
    const callId = typeof data.callId === 'string' ? data.callId : '';
    const toolName = typeof data.name === 'string' ? data.name : 'tool';
    const argsText = stringifyArgs(data.arguments);
    if (callId) ctx.pendingCalls.set(callId, { toolName, argsText });
    return;
  }
  if (row.type === 'tool/result') {
    const msg = isPlainRecord(data.message) ? data.message : data;
    const callId = (typeof msg.toolCallId === 'string' && msg.toolCallId) || (typeof data.callId === 'string' ? data.callId : '');
    const pending = callId ? ctx.pendingCalls.get(callId) : undefined;
    if (callId) ctx.pendingCalls.delete(callId);
    const toolName = pending?.toolName ?? (typeof data.name === 'string' ? data.name : 'tool');
    const argsText = pending?.argsText ?? '';
    const outputText = extractToolOutputText(msg.content ?? data.content);
    const isError = msg.isError === true || data.isError === true;
    const { summary, isSelfSearch } = buildEpisodeSummary(toolName, argsText, outputText, ctx.episodicDir);
    const classified = isSelfSearch
      ? { episodeKind: 'cmd' as const, status: isError ? ('fail' as const) : ('ok' as const) }
      : classifyEpisode(toolName, argsText, outputText, isError);
    pushEpisode(ctx, iso, classified.episodeKind, classified.status, summary);
    return;
  }
  if (row.type === 'job/settled') {
    const status = typeof data.status === 'string' ? data.status : '';
    if (status && status !== 'completed') {
      const detail = typeof data.detail === 'string' ? data.detail : typeof data.cause === 'string' ? data.cause : status;
      const label = typeof data.label === 'string' ? data.label : typeof data.kind === 'string' ? data.kind : 'job';
      const cleaned = truncateEpisodeSummary(normalizeTsvText(redactSecrets(`[${label}] ${status}: ${detail}`)));
      pushEpisode(ctx, iso, 'error', 'fail', cleaned);
    }
  }
}

function parseRow(host: HostKind, row: Record<string, unknown>, lineNumber: number, ctx: ParserContext): void {
  if (host === 'pi') parsePiRow(row, ctx);
  else if (host === 'claude') parseClaudeRow(row, ctx);
  else if (host === 'codex') parseCodexRow(row, ctx);
  else if (host === 'agy') parseAgyRow(row, lineNumber, ctx);
  else parseDshRow(row, ctx);
}

function readBytesRange(file: string, startOffset: number, endOffset: number): Buffer {
  const length = Math.max(0, endOffset - startOffset);
  if (length === 0) return Buffer.alloc(0);
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const bytesRead = readSync(fd, buf, totalRead, length - totalRead, startOffset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    closeSync(fd);
  }
}

function compactPendingArgs(argsText: string): string {
  const cmd = extractCommandText(argsText);
  if (!cmd) return '';
  const redacted = redactSecrets(cmd);
  const bounded = redacted.length > MAX_EPISODE_CHARS ? redacted.slice(0, MAX_EPISODE_CHARS) : redacted;
  return bounded.startsWith('{') ? JSON.stringify({ cmd: bounded }) : bounded;
}

function hydratePendingCalls(entries: readonly PersistedPendingCall[] | undefined): Map<string, PendingCall> {
  const map = new Map<string, PendingCall>();
  if (!Array.isArray(entries)) return map;
  for (const entry of entries) {
    if (entry && typeof entry.callId === 'string' && typeof entry.toolName === 'string' && typeof entry.argsText === 'string') {
      map.set(entry.callId, { toolName: entry.toolName, argsText: entry.argsText });
    }
  }
  return map;
}

function hydratePendingAgyCalls(entries: readonly PersistedPendingAgyCall[] | undefined): PendingCall[] {
  const queue: PendingCall[] = [];
  if (!Array.isArray(entries)) return queue;
  for (const entry of entries) {
    if (entry && typeof entry.toolName === 'string' && typeof entry.argsText === 'string') {
      queue.push({ toolName: entry.toolName, argsText: entry.argsText });
    }
  }
  return queue;
}

function serializePendingCalls(map: ReadonlyMap<string, PendingCall>): PersistedPendingCall[] | undefined {
  if (map.size === 0) return undefined;
  return [...map.entries()].slice(-MAX_PERSISTED_PENDING_CALLS).map(([callId, call]) => ({
    callId,
    toolName: call.toolName,
    argsText: compactPendingArgs(call.argsText),
  }));
}

function serializePendingAgyCalls(queue: readonly PendingCall[]): PersistedPendingAgyCall[] | undefined {
  if (queue.length === 0) return undefined;
  return queue.slice(-MAX_PERSISTED_PENDING_CALLS).map((call) => ({
    toolName: call.toolName,
    argsText: compactPendingArgs(call.argsText),
  }));
}

function parseJsonlSource(source: DiscoveredSource, options: ParseSessionOptions): ParseSessionResult {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(source.file);
  } catch {
    return {
      status: 'missing',
      host: source.host,
      file: source.file,
      canonicalFile: source.canonicalFile,
      sessionId: defaultSessionId(source.host, source.file),
      cwd: null,
      projectKey: '_unscoped',
      events: [],
      watermark: null,
      diagnostics: [],
      malformedLines: 0,
      replayed: false,
    };
  }

  const wm = options.watermark && options.watermark.kind === 'jsonl' ? options.watermark : undefined;
  if (wm && wm.mtimeMs === st.mtimeMs && wm.size === st.size) {
    return {
      status: 'unchanged',
      host: source.host,
      file: source.file,
      canonicalFile: source.canonicalFile,
      sessionId: wm.sessionId,
      cwd: wm.cwd,
      projectKey: wm.projectKey,
      events: [],
      watermark: wm,
      diagnostics: [],
      malformedLines: 0,
      replayed: false,
    };
  }

  const replayed = wm !== undefined && st.size < wm.byteOffset;
  const startOffset = replayed ? 0 : (wm?.byteOffset ?? 0);
  const startLine = replayed ? 0 : (wm?.lineCount ?? 0);
  const knownFingerprints = new Set<string>(wm?.fingerprints ?? []);
  const initialSessionId = replayed
    ? defaultSessionId(source.host, source.file)
    : (wm?.sessionId ?? defaultSessionId(source.host, source.file));
  let initialCwd = replayed ? null : (wm?.cwd ?? null);
  if (source.host === 'agy' && initialCwd === null) {
    initialCwd = lookupAgyWorkspaceCwd(source.file, initialSessionId, options.agyWorkspaceCache);
  }

  const chunk = readBytesRange(source.file, startOffset, st.size);
  const lastNewline = chunk.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    const projectKey = initialCwd !== null ? options.resolveProjectKeyForCwd(initialCwd) : (wm?.projectKey ?? '_unscoped');
    const nextWm: JsonlWatermark = {
      kind: 'jsonl',
      host: source.host,
      sessionId: initialSessionId,
      cwd: initialCwd,
      projectKey,
      mtimeMs: st.mtimeMs,
      size: st.size,
      byteOffset: startOffset,
      lineCount: startLine,
      fingerprints: [...knownFingerprints],
      ...(wm?.pendingCalls ? { pendingCalls: wm.pendingCalls } : {}),
      ...(wm?.pendingAgyCalls ? { pendingAgyCalls: wm.pendingAgyCalls } : {}),
    };
    return {
      status: 'partial',
      host: source.host,
      file: source.file,
      canonicalFile: source.canonicalFile,
      sessionId: initialSessionId,
      cwd: initialCwd,
      projectKey,
      events: [],
      watermark: nextWm,
      diagnostics: [],
      malformedLines: 0,
      replayed,
    };
  }

  const completeBuf = chunk.subarray(0, lastNewline + 1);
  const nextByteOffset = startOffset + lastNewline + 1;
  const rawLines = completeBuf.toString('utf8').split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const ctx: ParserContext = {
    host: source.host,
    sessionId: initialSessionId,
    cwd: initialCwd,
    lastIso: new Date(st.mtimeMs).toISOString(),
    episodicDir: options.episodicDir,
    pendingCalls: replayed ? new Map() : hydratePendingCalls(wm?.pendingCalls),
    pendingAgyCalls: replayed ? [] : hydratePendingAgyCalls(wm?.pendingAgyCalls),
    occurrenceCounts: new Map(),
    events: [],
  };

  let malformedLines = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!isPlainRecord(parsed)) {
      malformedLines += 1;
      continue;
    }
    parseRow(source.host, parsed, startLine + i + 1, ctx);
  }

  const emittedEvents: ParsedEvent[] = [];
  for (const event of ctx.events) {
    if (replayed && knownFingerprints.has(event.fingerprint)) continue;
    knownFingerprints.add(event.fingerprint);
    emittedEvents.push(event);
  }

  const projectKey = ctx.cwd !== null ? options.resolveProjectKeyForCwd(ctx.cwd) : (wm?.projectKey ?? '_unscoped');
  const pendingCalls = serializePendingCalls(ctx.pendingCalls);
  const pendingAgyCalls = serializePendingAgyCalls(ctx.pendingAgyCalls);
  const nextWm: JsonlWatermark = {
    kind: 'jsonl',
    host: source.host,
    sessionId: ctx.sessionId,
    cwd: ctx.cwd,
    projectKey,
    mtimeMs: st.mtimeMs,
    size: st.size,
    byteOffset: nextByteOffset,
    lineCount: startLine + rawLines.length,
    fingerprints: [...knownFingerprints],
    ...(pendingCalls ? { pendingCalls } : {}),
    ...(pendingAgyCalls ? { pendingAgyCalls } : {}),
  };

  return {
    status: 'updated',
    host: source.host,
    file: source.file,
    canonicalFile: source.canonicalFile,
    sessionId: ctx.sessionId,
    cwd: ctx.cwd,
    projectKey,
    events: emittedEvents,
    watermark: nextWm,
    diagnostics: [],
    malformedLines,
    replayed,
  };
}

function parseZstdSource(source: DiscoveredSource, options: ParseSessionOptions): ParseSessionResult {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(source.file);
  } catch {
    return {
      status: 'missing',
      host: source.host,
      file: source.file,
      canonicalFile: source.canonicalFile,
      sessionId: defaultSessionId(source.host, source.file),
      cwd: null,
      projectKey: '_unscoped',
      events: [],
      watermark: null,
      diagnostics: [],
      malformedLines: 0,
      replayed: false,
    };
  }

  const wm = options.watermark && options.watermark.kind === 'zstd' ? options.watermark : undefined;
  if (wm && wm.mtimeMs === st.mtimeMs && wm.size === st.size) {
    return {
      status: 'unchanged',
      host: source.host,
      file: source.file,
      canonicalFile: source.canonicalFile,
      sessionId: wm.sessionId,
      cwd: wm.cwd,
      projectKey: wm.projectKey,
      events: [],
      watermark: wm,
      diagnostics: [],
      malformedLines: 0,
      replayed: false,
    };
  }

  const res = spawnSync('zstd', ['-dc', source.file], { maxBuffer: ZSTD_MAX_BUFFER });
  if (res.error && (res.error as NodeJS.ErrnoException).code === 'ENOENT') {
    return {
      status: 'skipped-no-zstd',
      host: source.host,
      file: source.file,
      canonicalFile: source.canonicalFile,
      sessionId: wm?.sessionId ?? defaultSessionId(source.host, source.file),
      cwd: wm?.cwd ?? null,
      projectKey: wm?.projectKey ?? '_unscoped',
      events: [],
      watermark: wm ?? null,
      diagnostics: [`zstd executable not found on PATH; skipping ${source.file}`],
      malformedLines: 0,
      replayed: false,
    };
  }

  const diagnostics: string[] = [];
  const decompFailed = Boolean(res.error || res.status !== 0 || res.signal);
  if (decompFailed) {
    diagnostics.push(`dsh session ${defaultSessionId(source.host, source.file)} decompression error (recovered partial output)`);
  }

  const stdout = res.stdout instanceof Buffer ? res.stdout.toString('utf8') : String(res.stdout ?? '');
  const endsWithNewline = stdout.endsWith('\n');
  const rawLines = stdout.length === 0 ? [] : stdout.split('\n');
  if (endsWithNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  // Never advance processedLines across a trailing partial/unterminated line or failed zstd stream
  if (rawLines.length > 0 && (!endsWithNewline || decompFailed)) {
    rawLines.pop();
  }

  const totalLines = rawLines.length;
  const prevProcessed = wm?.processedLines ?? 0;
  const replayed = !decompFailed && wm !== undefined && totalLines < prevProcessed;
  const startIndex = replayed ? 0 : prevProcessed;
  const knownFingerprints = new Set<string>(wm?.fingerprints ?? []);

  const ctx: ParserContext = {
    host: source.host,
    sessionId: replayed ? defaultSessionId(source.host, source.file) : (wm?.sessionId ?? defaultSessionId(source.host, source.file)),
    cwd: replayed ? null : (wm?.cwd ?? null),
    lastIso: new Date(st.mtimeMs).toISOString(),
    episodicDir: options.episodicDir,
    pendingCalls: replayed ? new Map() : hydratePendingCalls(wm?.pendingCalls),
    pendingAgyCalls: [],
    occurrenceCounts: new Map(),
    events: [],
  };

  // Recover session metadata from header lines if incremental read lacks cwd
  if (startIndex > 0 && ctx.cwd === null) {
    for (let i = 0; i < Math.min(startIndex, rawLines.length); i += 1) {
      const trimmed = rawLines[i].trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isPlainRecord(parsed) && parsed.type === 'session') {
          if (typeof parsed.id === 'string' && parsed.id) ctx.sessionId = parsed.id;
          if (typeof parsed.cwd === 'string' && parsed.cwd) ctx.cwd = parsed.cwd;
          break;
        }
      } catch {
        continue;
      }
    }
  }

  let malformedLines = 0;
  for (let i = startIndex; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!isPlainRecord(parsed)) {
      malformedLines += 1;
      continue;
    }
    parseRow(source.host, parsed, i + 1, ctx);
  }

  const emittedEvents: ParsedEvent[] = [];
  for (const event of ctx.events) {
    if (replayed && knownFingerprints.has(event.fingerprint)) continue;
    knownFingerprints.add(event.fingerprint);
    emittedEvents.push(event);
  }

  const projectKey = ctx.cwd !== null ? options.resolveProjectKeyForCwd(ctx.cwd) : (wm?.projectKey ?? '_unscoped');
  const nextProcessedLines = decompFailed ? Math.max(prevProcessed, totalLines) : totalLines;
  const pendingCalls = serializePendingCalls(ctx.pendingCalls);
  const nextWm: ZstdWatermark = {
    kind: 'zstd',
    host: source.host,
    sessionId: ctx.sessionId,
    cwd: ctx.cwd,
    projectKey,
    mtimeMs: st.mtimeMs,
    size: st.size,
    processedLines: nextProcessedLines,
    fingerprints: [...knownFingerprints],
    ...(pendingCalls ? { pendingCalls } : {}),
  };

  return {
    status: 'updated',
    host: source.host,
    file: source.file,
    canonicalFile: source.canonicalFile,
    sessionId: ctx.sessionId,
    cwd: ctx.cwd,
    projectKey,
    events: emittedEvents,
    watermark: nextWm,
    diagnostics,
    malformedLines,
    replayed,
  };
}

export function parseHostSource(source: DiscoveredSource, options: ParseSessionOptions): ParseSessionResult {
  if (source.kind === 'zstd') return parseZstdSource(source, options);
  return parseJsonlSource(source, options);
}

export function countUningestedSources(
  sources: readonly DiscoveredSource[],
  watermarks: Readonly<Record<string, SourceWatermark>>,
): number {
  let stale = 0;
  for (const source of sources) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(source.file);
    } catch {
      continue;
    }
    const wm = watermarks[source.canonicalFile];
    if (!wm || wm.mtimeMs !== st.mtimeMs || wm.size !== st.size) {
      stale += 1;
    }
  }
  return stale;
}
