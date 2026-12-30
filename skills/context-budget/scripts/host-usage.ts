import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export type HostKind = 'pi' | 'claude' | 'codex' | 'agy' | 'dsh';
export type CostProvenance = 'actual' | 'allocated' | 'estimated' | 'unpriced';

export interface TokenUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface ModelRate {
  input: number;
  cacheRead: number;
  output: number;
  cacheWrite?: number | null;
}

export interface MemoryRetrievalBreakdown {
  hindsightRecall: number;
  hindsightSearch: number;
  hindsightGet: number;
  memLogSearch: number;
  memLogRead: number;
  memLogStats: number;
  memLogOther: number;
}

export interface MemoryStatsRow {
  sessionsScanned: number;
  sessionsWithMemoryCalls: number;
  totalToolCalls: number;
  memoryRetrievalCalls: number;
  retrievalCallShare: number;
  breakdown: MemoryRetrievalBreakdown;
}

export interface MemoryStatsSummary {
  totals: MemoryStatsRow;
  byHost: Partial<Record<HostKind, MemoryStatsRow>>;
}

export interface SkillStatsRow {
  name: string;
  descriptionBytes: number;
  bodyBytes: number;
  hits: number;
  sessions: number;
  sessionRate: number;
  byHost: Partial<Record<HostKind, number>>;
  exempt: boolean;
  pruneCandidate: boolean;
}

export interface SkillStatsTotals {
  sessionsScanned: number;
  totalDeployed: number;
  zeroHitCount: number;
  pruneCandidateCount: number;
  reclaimableDescriptionBytes: number;
}

export interface UntrackedSkillLoad {
  name: string;
  hits: number;
  sessions: number;
  byHost: Partial<Record<HostKind, number>>;
}

export interface SkillStatsSummary {
  skillsDirs: string[];
  totals: SkillStatsTotals;
  skills: SkillStatsRow[];
  untrackedLoads: UntrackedSkillLoad[];
}

interface DeployedSkillInfo {
  name: string;
  descriptionBytes: number;
  bodyBytes: number;
}

type MemoryBreakdownKey = keyof MemoryRetrievalBreakdown;

interface SessionMemoryStats {
  totalToolCalls: number;
  memoryRetrievalCalls: number;
  breakdown: MemoryRetrievalBreakdown;
}

interface CollectOptions {
  memoryStats: boolean;
  skillStats: boolean;
}

interface ParsedOptions {
  home: string;
  explicitHome: boolean;
  hosts: HostKind[];
  project: string | null;
  days: number | null;
  limit: number;
  json: boolean;
  memoryStats: boolean;
  skillStats: boolean;
  skillsDir: string | null;
  prices: Record<string, ModelRate>;
}

interface DayModelBucket {
  usage: TokenUsage;
  calls: number;
  actualUsd: number;
}

interface SessionSummary {
  host: HostKind;
  sessionId: string;
  file: string;
  cwd: string | null;
  startedAt: string | null;
  lastActivity: string | null;
  calls: number;
  byDayModel: Record<string, Record<string, DayModelBucket>>;
  sessionActualUsd: number | null;
  memory: SessionMemoryStats;
  skillHits: Record<string, number>;
}

interface RawCounters {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

interface AggregatedRow {
  calls: number;
  sessions: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  actualUsd: number;
  allocatedUsd: number;
  estimatedUsd: number;
  totalUsd: number;
}

const ALL_HOSTS: readonly HostKind[] = ['pi', 'claude', 'codex', 'agy', 'dsh'];

const DEFAULT_RATES_PER_MILLION: Record<string, ModelRate> = {
  'claude-opus-4-8': { input: 5, cacheRead: 0.5, output: 25, cacheWrite: 6.25 },
  'claude-opus-5': { input: 5, cacheRead: 0.5, output: 25, cacheWrite: 6.25 },
  'claude-opus-5-5': { input: 4, cacheRead: 0.2, output: 20, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, cacheRead: 0.1, output: 10, cacheWrite: 2.5 },
  'deepseek-flash': { input: 0.3, cacheRead: 0.006, output: 1.2, cacheWrite: 0 },
  'deepseek-v4-pro': { input: 1.32, cacheRead: 0.044, output: 3.96, cacheWrite: 0 },
  'gemini-3.5-flash': { input: 1.5, cacheRead: 0.15, output: 9, cacheWrite: null },
  'gpt-5.4': { input: 2.5, cacheRead: 0.25, output: 15, cacheWrite: null },
  'gpt-6-astra': { input: 10, cacheRead: 1, output: 50, cacheWrite: 12.5 },
  'gpt-6-luna': { input: 0.1, cacheRead: 0.01, output: 0.5, cacheWrite: 0.125 },
  'gpt-6-sol': { input: 2, cacheRead: 0.2, output: 10, cacheWrite: 2.5 },
  'gpt-6.1-sol': { input: 2, cacheRead: 0.1, output: 10, cacheWrite: 2.5 },
  'gpt-6.1-terra': { input: 1, cacheRead: 0.05, output: 5, cacheWrite: 1.25 },
  'gpt-6.2-astra': { input: 8, cacheRead: 0.4, output: 40, cacheWrite: 10 },
  'gpt-6.2-sol': { input: 2, cacheRead: 0.1, output: 10, cacheWrite: 2.5 },
  'grok-4.7': { input: 2, cacheRead: 0.5, output: 6, cacheWrite: null },
};

const USAGE = `Usage: host-usage.ts [--home DIR] [--hosts pi,claude,codex,agy,dsh] [--project PREFIX] [--days N] [--limit N] [--json] [--memory-stats] [--skill-stats] [--skills-dir DIR] [--price MODEL=in,cache,out[,write]]

  --home DIR      Home directory containing .pi/, .claude/, .codex/, .gemini/, .dsh/ (default ~/)
  --hosts LIST    Comma-separated hosts to scan: pi,claude,codex,agy,dsh (default all)
  --project PATH  Keep sessions whose cwd starts with PATH
  --days N        Keep usage from the last N local days (default 7; 0 for all)
  --limit N       Max rows in the top-sessions table (default 10)
  --price SPEC    Override/add USD per 1M tokens: MODEL=input,cacheRead,output[,cacheWrite]
  --memory-stats  Count memory-retrieval CLI invocations (hindsight.ts / mem-log.ts) across scanned hosts
  --skill-stats   Audit deployed skill loads/reads and reclaimable description bytes across scanned hosts
  --skills-dir DIR Override deployed skills directory for --skill-stats (default ~/.agents/skills + ~/.claude/skills)
  --json          Print structured JSON instead of tables
  -h, --help      Show this help

Exit codes: 0 success, 2 usage error.`;

function fail(message: string): never {
  process.stderr.write(`host-usage: ${message}\n`);
  process.exit(2);
}

function parsePriceSpec(spec: string): [string, ModelRate] {
  const eq = spec.indexOf('=');
  if (eq <= 0) fail(`invalid --price ${spec}; expected MODEL=in,cache,out[,write]`);
  const model = spec.slice(0, eq).trim();
  const parts = spec
    .slice(eq + 1)
    .split(',')
    .map((part) => Number(part.trim()));
  if (!model || (parts.length !== 3 && parts.length !== 4) || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    fail(`invalid --price ${spec}; expected 3 or 4 non-negative numbers`);
  }
  return [
    model,
    {
      input: parts[0],
      cacheRead: parts[1],
      output: parts[2],
      cacheWrite: parts.length === 4 ? parts[3] : null,
    },
  ];
}

function parseArgs(argv: readonly string[]): ParsedOptions {
  let home = homedir();
  let explicitHome = false;
  let hosts: HostKind[] = [...ALL_HOSTS];
  let project: string | null = null;
  let days: number | null = 7;
  let limit = 10;
  let json = false;
  let memoryStats = false;
  let skillStats = false;
  let skillsDir: string | null = null;
  const prices: Record<string, ModelRate> = { ...DEFAULT_RATES_PER_MILLION };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) fail(`${arg} requires a value`);
      index += 1;
      return value;
    };
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else if (arg === '--home') {
      home = resolve(next());
      explicitHome = true;
    } else if (arg === '--hosts') {
      const items = next()
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      if (!items.length || items.some((item) => !ALL_HOSTS.includes(item as HostKind))) {
        fail('--hosts must be a comma-separated subset of pi,claude,codex,agy,dsh');
      }
      hosts = [...new Set(items as HostKind[])];
    } else if (arg === '--project') {
      project = resolve(next());
    } else if (arg === '--days') {
      const parsed = Number(next());
      if (!Number.isFinite(parsed) || parsed < 0) fail('--days must be a non-negative number');
      days = parsed === 0 ? null : parsed;
    } else if (arg === '--limit') {
      const parsed = Number(next());
      if (!Number.isInteger(parsed) || parsed < 1) fail('--limit must be a positive integer');
      limit = parsed;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--memory-stats') {
      memoryStats = true;
    } else if (arg === '--skill-stats') {
      skillStats = true;
    } else if (arg === '--skills-dir') {
      skillsDir = resolve(next());
    } else if (arg === '--price') {
      const [model, rate] = parsePriceSpec(next());
      prices[model] = rate;
    } else {
      fail(`unknown argument ${arg}`);
    }
  }
  return { home, explicitHome, hosts, project, days, limit, json, memoryStats, skillStats, skillsDir, prices };
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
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

function dayKey(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  const date = new Date(parsed);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function emptyUsage(): TokenUsage {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

function emptyMemoryBreakdown(): MemoryRetrievalBreakdown {
  return {
    hindsightRecall: 0,
    hindsightSearch: 0,
    hindsightGet: 0,
    memLogSearch: 0,
    memLogRead: 0,
    memLogStats: 0,
    memLogOther: 0,
  };
}

function emptySessionMemory(): SessionMemoryStats {
  return {
    totalToolCalls: 0,
    memoryRetrievalCalls: 0,
    breakdown: emptyMemoryBreakdown(),
  };
}

function emptyMemoryStatsRow(): MemoryStatsRow {
  return {
    sessionsScanned: 0,
    sessionsWithMemoryCalls: 0,
    totalToolCalls: 0,
    memoryRetrievalCalls: 0,
    retrievalCallShare: 0,
    breakdown: emptyMemoryBreakdown(),
  };
}

function addMemoryToRow(row: MemoryStatsRow, sessionMemory: SessionMemoryStats): void {
  row.sessionsScanned += 1;
  if (sessionMemory.memoryRetrievalCalls > 0) row.sessionsWithMemoryCalls += 1;
  row.totalToolCalls += sessionMemory.totalToolCalls;
  row.memoryRetrievalCalls += sessionMemory.memoryRetrievalCalls;
  row.breakdown.hindsightRecall += sessionMemory.breakdown.hindsightRecall;
  row.breakdown.hindsightSearch += sessionMemory.breakdown.hindsightSearch;
  row.breakdown.hindsightGet += sessionMemory.breakdown.hindsightGet;
  row.breakdown.memLogSearch += sessionMemory.breakdown.memLogSearch;
  row.breakdown.memLogRead += sessionMemory.breakdown.memLogRead;
  row.breakdown.memLogStats += sessionMemory.breakdown.memLogStats;
  row.breakdown.memLogOther += sessionMemory.breakdown.memLogOther;
  row.retrievalCallShare = row.totalToolCalls === 0 ? 0 : row.memoryRetrievalCalls / row.totalToolCalls;
}

const CMD_TOOL_NAMES = new Set(['bash', 'shell', 'run_command', 'exec_command', 'terminal', 'cmd', 'exec', 'shell_command']);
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
const JS_LAUNCHERS = new Set(['node', 'kitto-node', 'tsx', 'ts-node', 'bun', 'deno']);
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const MEM_LOG_OTHER_SUBCMDS = new Set(['date', 'status', 'distill-prompt']);
const SKILL_STATS_EXEMPT = new Set(['design-principles', 'project-goals', 'empirical-research', 'hindsight']);
const SKILL_TOOL_NAMES = new Set(['skill', 'load_skill', 'use_skill', 'read_skill', 'activate_skill']);
const READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'open_file',
  'file_read',
  'readfile',
  'read_text_file',
  'get_file_contents',
]);
const READ_SHELL_BINS = new Set(['cat', 'head', 'tail', 'sed', 'less', 'more', 'bat', 'nl', 'awk']);
const READ_SHELL_VALUE_FLAGS_BY_BIN: Record<string, ReadonlySet<string>> = {
  head: new Set(['-n', '-c', '--lines', '--bytes']),
  tail: new Set(['-n', '-c', '-s', '--lines', '--bytes', '--sleep-interval', '--pid']),
  sed: new Set(['-e', '-f', '--expression', '--file']),
  awk: new Set(['-F', '-v', '-f']),
  nl: new Set(['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w']),
  bat: new Set(['-r', '--line-range', '-l', '--language', '--theme', '--style']),
};
const SKILL_MD_PATH_RE = /(?:^|[\\/])skills[\\/]([^\\/\s'"`]+)[\\/]SKILL\.md$/u;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function withinWindow(sinceMs: number | null, iso: string | null): boolean {
  if (sinceMs === null || !iso) return true;
  const ts = Date.parse(iso);
  return Number.isNaN(ts) || ts >= sinceMs;
}

function isCommandToolName(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  if (!lower || EDIT_TOOL_NAMES.has(lower)) return false;
  return CMD_TOOL_NAMES.has(lower) || lower.includes('bash') || lower.includes('command') || lower.includes('shell');
}

function unwrapJsonString(value: unknown, maxDepth = 3): unknown {
  let current = value;
  for (let depth = 0; depth < maxDepth && typeof current === 'string'; depth += 1) {
    const trimmed = current.trim();
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try {
        current = JSON.parse(trimmed) as unknown;
        continue;
      } catch {
        break;
      }
    }
    break;
  }
  return current;
}

function normalizeAgyArgs(rawArgs: unknown): unknown {
  const unwrapped = unwrapJsonString(rawArgs);
  if (!isPlainRecord(unwrapped)) return unwrapped;
  const normalized: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(unwrapped)) {
    normalized[key] = unwrapJsonString(val);
  }
  return normalized;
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

function classifyShellTokens(tokens: readonly string[], depth = 0): MemoryBreakdownKey | null {
  const start = skipCommandWrappers(tokens);
  if (start >= tokens.length) return null;

  const firstBin = basename(tokens[start]);

  // Unwrap sub-shell invocations such as `bash -lc "..."` or `sh -c '...'`
  if (depth < 2 && SHELL_WRAPPERS.has(firstBin)) {
    let j = start + 1;
    let hasCmdFlag = false;
    while (j < tokens.length && tokens[j].startsWith('-')) {
      const flag = tokens[j];
      if (flag === '--') {
        j += 1;
        break;
      }
      if (/^-[^-]*c[^-]*$/u.test(flag)) hasCmdFlag = true;
      j += 1;
    }
    if (hasCmdFlag && j < tokens.length) {
      return classifyShellCommand(tokens[j], depth + 1);
    }
    return null;
  }

  let scriptIdx = -1;
  if (firstBin === 'mem-log' || firstBin === 'mem-log.ts' || firstBin === 'hindsight' || firstBin === 'hindsight.ts') {
    scriptIdx = start;
  } else {
    let launcherIdx = -1;
    if (JS_LAUNCHERS.has(firstBin)) {
      launcherIdx = start;
    } else if (firstBin === 'npx') {
      let k = start + 1;
      while (k < tokens.length && tokens[k].startsWith('-')) {
        if (tokens[k] === '-p' || tokens[k] === '--package') k += 1;
        k += 1;
      }
      if (k < tokens.length) {
        const nextBin = basename(tokens[k]);
        if (nextBin === 'tsx' || nextBin === 'ts-node') launcherIdx = k;
      }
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
  if (scriptBin === 'hindsight' || scriptBin === 'hindsight.ts') {
    if (subcmd === 'recall') return 'hindsightRecall';
    if (subcmd === 'search') return 'hindsightSearch';
    if (subcmd === 'get') return 'hindsightGet';
    return null;
  }
  if (scriptBin === 'mem-log' || scriptBin === 'mem-log.ts') {
    if (subcmd === 'search') return 'memLogSearch';
    if (subcmd === 'read') return 'memLogRead';
    if (subcmd === 'stats') return 'memLogStats';
    if (MEM_LOG_OTHER_SUBCMDS.has(subcmd)) return 'memLogOther';
    if (subcmd === 'micro-skills') {
      const rest = tokens.slice(scriptIdx + 2);
      if (rest.includes('apply')) return null;
      if (rest.includes('validate')) return 'memLogOther';
      return null;
    }
    return null;
  }
  return null;
}

function classifyShellCommand(command: string, depth = 0): MemoryBreakdownKey | null {
  for (const tokens of splitShellSegments(command)) {
    const matched = classifyShellTokens(tokens, depth);
    if (matched) return matched;
  }
  return null;
}

function extractCommandInput(rawArgs: unknown): string | string[] | null {
  const unwrapped = unwrapJsonString(rawArgs);
  if (typeof unwrapped === 'string') {
    const trimmed = unwrapped.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (isPlainRecord(unwrapped)) {
    for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
      const value = unwrapJsonString(unwrapped[key]);
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim();
      }
      if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) {
        return value as string[];
      }
    }
  }
  return null;
}

function recordToolCall(memory: SessionMemoryStats, toolName: string, rawArgs: unknown): void {
  memory.totalToolCalls += 1;
  if (!isCommandToolName(toolName)) return;
  const commandInput = extractCommandInput(rawArgs);
  if (!commandInput) return;
  const matched = Array.isArray(commandInput) ? classifyShellTokens(commandInput) : classifyShellCommand(commandInput);
  if (!matched) return;
  memory.memoryRetrievalCalls += 1;
  memory.breakdown[matched] += 1;
}

function normalizeSkillName(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\/+/u, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || /[*?[\]{}\s]/u.test(cleaned)) return null;
  return cleaned;
}

function extractSkillNameFromPath(rawPath: string): string | null {
  const trimmed = rawPath.trim().replace(/^['"`]|['"`]$/gu, '');
  const match = SKILL_MD_PATH_RE.exec(trimmed);
  if (!match?.[1]) return null;
  return normalizeSkillName(match[1]);
}

function unwrapShellWrapperCommand(tokens: readonly string[], start: number): string | null {
  let j = start + 1;
  let hasCmdFlag = false;
  while (j < tokens.length) {
    const flag = tokens[j];
    if (flag === '--') {
      j += 1;
      break;
    }
    if (flag === '-o' || flag === '+o' || flag === '--rcfile' || flag === '--init-file') {
      j += 2;
      continue;
    }
    if (flag.startsWith('-') || flag.startsWith('+')) {
      if (flag.startsWith('-') && !flag.startsWith('--') && /^-[^-]*c[^-]*$/u.test(flag)) hasCmdFlag = true;
      j += 1;
      continue;
    }
    break;
  }
  return hasCmdFlag && j < tokens.length ? tokens[j] : null;
}

function isSedInPlace(args: readonly string[]): boolean {
  let skipNext = false;
  for (const tok of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (tok === '--') break;
    if (tok === '--in-place' || tok.startsWith('--in-place=')) return true;
    if (tok === '-e' || tok === '-f' || tok === '--expression' || tok === '--file') {
      skipNext = true;
      continue;
    }
    if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 1) {
      for (const ch of tok.slice(1)) {
        if (ch === 'e' || ch === 'f') break;
        if (ch === 'i') return true;
      }
    }
  }
  return false;
}

function extractSkillNamesFromShellTokens(tokens: readonly string[], depth = 0): string[] {
  const start = skipCommandWrappers(tokens);
  if (start >= tokens.length) return [];
  const firstBin = basename(tokens[start]);

  if (depth < 2 && SHELL_WRAPPERS.has(firstBin)) {
    const wrapped = unwrapShellWrapperCommand(tokens, start);
    return wrapped ? extractSkillNamesFromShellCommand(wrapped, depth + 1) : [];
  }

  if (!READ_SHELL_BINS.has(firstBin)) return [];
  if (firstBin === 'sed' && isSedInPlace(tokens.slice(start + 1))) {
    return [];
  }

  const valueFlags = READ_SHELL_VALUE_FLAGS_BY_BIN[firstBin];
  const hits: string[] = [];
  let skipNext = false;
  let endOfFlags = false;
  for (let i = start + 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (tok === '>' || tok === '>>' || tok === '1>' || tok === '2>' || tok === '&>') {
      skipNext = true;
      continue;
    }
    if (/^(?:[12&])?>>/u.test(tok) || /^(?:[12&])?>/u.test(tok)) {
      continue;
    }
    if (!endOfFlags && tok === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && tok.startsWith('-')) {
      if (valueFlags?.has(tok)) skipNext = true;
      continue;
    }
    const name = extractSkillNameFromPath(tok);
    if (name) hits.push(name);
  }
  return hits;
}

function extractCodexExecInnerCommands(source: string): string[] {
  const cmds: string[] = [];
  const re = /\bexec_command\s*\(\s*\{[^}]*\bcmd\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\$]|\\.)*`)/gu;
  for (const match of source.matchAll(re)) {
    const literal = match[1];
    if (!literal) continue;
    if (literal.startsWith('"')) {
      try {
        cmds.push(JSON.parse(literal) as string);
      } catch {
        cmds.push(literal.slice(1, -1));
      }
    } else {
      cmds.push(literal.slice(1, -1));
    }
  }
  return cmds;
}

function extractSkillNamesFromShellCommand(command: string, depth = 0): string[] {
  const hits: string[] = [];
  for (const tokens of splitShellSegments(command)) {
    hits.push(...extractSkillNamesFromShellTokens(tokens, depth));
  }
  return hits;
}

function recordSkillToolCall(skillHits: Record<string, number>, toolName: string, rawArgs: unknown): void {
  const lower = toolName.toLowerCase();
  if (!lower || EDIT_TOOL_NAMES.has(lower)) return;

  const addHit = (name: string | null): void => {
    if (!name) return;
    skillHits[name] = (skillHits[name] ?? 0) + 1;
  };

  if (SKILL_TOOL_NAMES.has(lower)) {
    const unwrapped = unwrapJsonString(rawArgs);
    if (typeof unwrapped === 'string') {
      addHit(normalizeSkillName(unwrapped));
      return;
    }
    if (isPlainRecord(unwrapped)) {
      for (const key of ['name', 'skill', 'skill_name', 'skillName']) {
        const val = unwrapJsonString(unwrapped[key]);
        if (typeof val === 'string' && val.trim()) {
          addHit(normalizeSkillName(val));
          return;
        }
      }
    }
    return;
  }

  if (READ_TOOL_NAMES.has(lower)) {
    const unwrapped = unwrapJsonString(rawArgs);
    if (typeof unwrapped === 'string') {
      addHit(extractSkillNameFromPath(unwrapped));
      return;
    }
    if (isPlainRecord(unwrapped)) {
      for (const key of ['Path', 'path', 'file_path', 'filePath', 'file', 'target_file', 'AbsolutePath']) {
        const val = unwrapJsonString(unwrapped[key]);
        if (typeof val === 'string' && val.trim()) {
          addHit(extractSkillNameFromPath(val));
          return;
        }
      }
    }
    return;
  }

  if (!isCommandToolName(toolName)) return;
  const commandInput = extractCommandInput(rawArgs);
  if (!commandInput) return;
  const matched = Array.isArray(commandInput)
    ? extractSkillNamesFromShellTokens(commandInput)
    : extractSkillNamesFromShellCommand(commandInput);
  if (matched.length > 0) {
    for (const name of matched) addHit(name);
    return;
  }
  if (lower === 'exec' && typeof commandInput === 'string' && commandInput.includes('exec_command') && commandInput.includes('SKILL.md')) {
    for (const innerCmd of extractCodexExecInnerCommands(commandInput)) {
      for (const name of extractSkillNamesFromShellCommand(innerCmd)) addHit(name);
    }
  }
}

function recordSessionToolCall(summary: SessionSummary, collect: CollectOptions, toolName: string, rawArgs: unknown): void {
  if (collect.memoryStats) recordToolCall(summary.memory, toolName, rawArgs);
  if (collect.skillStats) recordSkillToolCall(summary.skillHits, toolName, rawArgs);
}

function extractQuotedYamlScalar(raw: string, quote: '"' | "'"): { closed: boolean; value: string } {
  if (quote === '"') {
    for (let i = 1; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') {
        const trailing = raw.slice(i + 1).trim();
        if (!trailing || trailing.startsWith('#')) {
          const literal = raw.slice(0, i + 1);
          try {
            return { closed: true, value: String(JSON.parse(literal)).trim() };
          } catch {
            return { closed: true, value: literal.slice(1, -1).trim() };
          }
        }
      }
    }
    return { closed: false, value: raw.replace(/^"|"$/gu, '').trim() };
  }
  for (let i = 1; i < raw.length; i += 1) {
    if (raw[i] !== "'") continue;
    if (raw[i + 1] === "'") {
      i += 1;
      continue;
    }
    const trailing = raw.slice(i + 1).trim();
    if (!trailing || trailing.startsWith('#')) {
      return { closed: true, value: raw.slice(1, i).replace(/''/gu, "'").trim() };
    }
  }
  return { closed: false, value: raw.replace(/^'|'$/gu, '').trim() };
}

function stripYamlPlainComment(line: string): string {
  return line.replace(/(?:^|\s+)#.*$/u, '').trim();
}

function extractFrontmatterDescription(markdown: string): string {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(markdown);
  if (!fmMatch?.[1]) return '';
  const lines = fmMatch[1].split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^description\s*:\s*(.*)$/u.exec(lines[i]);
    if (!match) continue;
    const rest = match[1].trim();
    if (/^[>|](?:[+-]?\d?|\d?[+-]?)(?:\s+#.*)?$/u.test(rest)) {
      const folded = rest.startsWith('>');
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = lines[j];
        if (nextLine.trim() === '') {
          blockLines.push('');
          continue;
        }
        const indent = nextLine.length - nextLine.trimStart().length;
        if (indent === 0) break;
        if (baseIndent === null) baseIndent = indent;
        blockLines.push(nextLine.slice(Math.min(baseIndent, indent)));
      }
      if (folded) {
        const paragraphs: string[] = [];
        let current: string[] = [];
        for (const bl of blockLines) {
          if (bl.trim() === '') {
            if (current.length > 0) {
              paragraphs.push(current.join(' '));
              current = [];
            }
          } else {
            current.push(bl.trim());
          }
        }
        if (current.length > 0) paragraphs.push(current.join(' '));
        return paragraphs.join('\n').trim();
      }
      return blockLines.join('\n').trim();
    }
    if (rest.startsWith('"') || rest.startsWith("'")) {
      const quote = rest[0] as '"' | "'";
      let raw = rest;
      let parsed = extractQuotedYamlScalar(raw, quote);
      let j = i + 1;
      while (!parsed.closed && j < lines.length) {
        raw += ` ${lines[j].trim()}`;
        parsed = extractQuotedYamlScalar(raw, quote);
        j += 1;
      }
      return parsed.value;
    }
    const firstPlain = stripYamlPlainComment(rest);
    const parts = firstPlain ? [firstPlain] : [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextLine = lines[j];
      if (!nextLine.trim() || !/^\s+/u.test(nextLine)) break;
      const cleaned = stripYamlPlainComment(nextLine);
      if (cleaned) parts.push(cleaned);
    }
    return parts.join(' ').trim();
  }
  return '';
}

function inventoryDeployedSkills(skillDirs: readonly string[]): {
  scannedDirs: string[];
  deployed: Map<string, DeployedSkillInfo>;
} {
  const scannedDirs: string[] = [];
  const deployed = new Map<string, DeployedSkillInfo>();
  for (const dir of skillDirs) {
    if (!existsSync(dir)) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    scannedDirs.push(dir);
    for (const entry of entries) {
      if (entry.name.startsWith('.') || deployed.has(entry.name)) continue;
      const entryPath = join(dir, entry.name);
      let isDir = false;
      try {
        isDir = statSync(entryPath).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      const skillMdPath = join(entryPath, 'SKILL.md');
      let isFile = false;
      try {
        isFile = statSync(skillMdPath).isFile();
      } catch {
        continue;
      }
      if (!isFile) continue;
      let content: string;
      try {
        content = readFileSync(skillMdPath, 'utf8');
      } catch {
        continue;
      }
      const description = extractFrontmatterDescription(content);
      deployed.set(entry.name, {
        name: entry.name,
        descriptionBytes: Buffer.byteLength(description, 'utf8'),
        bodyBytes: Buffer.byteLength(content, 'utf8'),
      });
    }
  }
  return { scannedDirs, deployed };
}

function buildSkillStats(sessions: Iterable<SessionSummary>, sessionsScanned: number, skillDirs: readonly string[]): SkillStatsSummary {
  const { scannedDirs, deployed } = inventoryDeployedSkills(skillDirs);
  const agg = new Map<string, { hits: number; sessions: number; byHost: Partial<Record<HostKind, number>> }>();

  for (const session of sessions) {
    for (const [name, count] of Object.entries(session.skillHits)) {
      if (count <= 0) continue;
      const entry = agg.get(name) ?? { hits: 0, sessions: 0, byHost: {} };
      entry.hits += count;
      entry.sessions += 1;
      entry.byHost[session.host] = (entry.byHost[session.host] ?? 0) + count;
      agg.set(name, entry);
    }
  }

  const skills: SkillStatsRow[] = [];
  for (const info of deployed.values()) {
    const usage = agg.get(info.name);
    const hits = usage?.hits ?? 0;
    const sessionCount = usage?.sessions ?? 0;
    const exempt = SKILL_STATS_EXEMPT.has(info.name);
    const pruneCandidate = sessionsScanned > 0 && hits === 0 && !exempt;
    skills.push({
      name: info.name,
      descriptionBytes: info.descriptionBytes,
      bodyBytes: info.bodyBytes,
      hits,
      sessions: sessionCount,
      sessionRate: sessionsScanned === 0 ? 0 : sessionCount / sessionsScanned,
      byHost: usage?.byHost ?? {},
      exempt,
      pruneCandidate,
    });
  }

  skills.sort(
    (a, b) => b.hits - a.hits || b.sessions - a.sessions || b.descriptionBytes - a.descriptionBytes || a.name.localeCompare(b.name),
  );

  const untrackedLoads: UntrackedSkillLoad[] = [];
  for (const [name, usage] of agg.entries()) {
    if (deployed.has(name)) continue;
    untrackedLoads.push({
      name,
      hits: usage.hits,
      sessions: usage.sessions,
      byHost: usage.byHost,
    });
  }
  untrackedLoads.sort((a, b) => b.hits - a.hits || b.sessions - a.sessions || a.name.localeCompare(b.name));

  let zeroHitCount = 0;
  let pruneCandidateCount = 0;
  let reclaimableDescriptionBytes = 0;
  for (const row of skills) {
    if (row.hits === 0) zeroHitCount += 1;
    if (row.pruneCandidate) {
      pruneCandidateCount += 1;
      reclaimableDescriptionBytes += row.descriptionBytes;
    }
  }

  return {
    skillsDirs: scannedDirs,
    totals: {
      sessionsScanned,
      totalDeployed: skills.length,
      zeroHitCount,
      pruneCandidateCount,
      reclaimableDescriptionBytes,
    },
    skills,
    untrackedLoads,
  };
}

function addUsage(target: TokenUsage, delta: Partial<TokenUsage>): void {
  target.input += delta.input ?? 0;
  target.cacheRead += delta.cacheRead ?? 0;
  target.cacheWrite += delta.cacheWrite ?? 0;
  target.output += delta.output ?? 0;
}

function totalTokens(usage: TokenUsage): number {
  return usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
}

function* readJsonl(file: string): Generator<Record<string, unknown>> {
  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const line of content.split('\n')) {
    if (!line || line[0] !== '{') continue;
    try {
      yield JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
  }
}

function recordBucket(
  cube: Record<string, Record<string, DayModelBucket>>,
  sinceMs: number | null,
  iso: string | null,
  model: string | null,
  delta: Partial<TokenUsage>,
  actualUsd = 0,
): boolean {
  const day = dayKey(iso);
  if (!day) return false;
  if (sinceMs !== null && iso) {
    const ts = Date.parse(iso);
    if (!Number.isNaN(ts) && ts < sinceMs) return false;
  }
  const byModel = (cube[day] ??= {});
  const key = model && model.trim() ? model.trim() : 'unknown';
  const cell = (byModel[key] ??= { usage: emptyUsage(), calls: 0, actualUsd: 0 });
  addUsage(cell.usage, delta);
  cell.calls += 1;
  cell.actualUsd += actualUsd;
  return true;
}

function parsePiSession(file: string, sinceMs: number | null, collect: CollectOptions): SessionSummary {
  const stem = basename(file, '.jsonl');
  const summary: SessionSummary = {
    host: 'pi',
    sessionId: stem,
    file,
    cwd: null,
    startedAt: null,
    lastActivity: null,
    calls: 0,
    byDayModel: {},
    sessionActualUsd: null,
    memory: emptySessionMemory(),
    skillHits: {},
  };
  const collectToolStats = collect.memoryStats || collect.skillStats;
  let actualTotal = 0;
  let hasActual = false;
  for (const row of readJsonl(file)) {
    const iso = toIso(row.timestamp);
    if (iso) {
      if (!summary.startedAt) summary.startedAt = iso;
      summary.lastActivity = iso;
    }
    if (row.type === 'session') {
      if (typeof row.id === 'string' && row.id) summary.sessionId = row.id;
      if (typeof row.cwd === 'string' && row.cwd) summary.cwd = row.cwd;
      continue;
    }
    if (row.type === 'message') {
      const msg = (row.message ?? {}) as Record<string, unknown>;
      if (msg.role !== 'assistant') continue;
      if (collectToolStats && Array.isArray(msg.content) && withinWindow(sinceMs, iso ?? toIso(msg.timestamp) ?? summary.lastActivity)) {
        for (const block of msg.content) {
          if (!isPlainRecord(block) || (block.type !== 'toolCall' && block.type !== 'tool_use')) continue;
          const toolName = typeof block.name === 'string' ? block.name : 'tool';
          recordSessionToolCall(summary, collect, toolName, block.arguments ?? block.input);
        }
      }
      const usage = msg.usage as Record<string, unknown> | undefined;
      if (!usage) continue;
      const costObj = usage.cost as Record<string, unknown> | undefined;
      const callCost = costObj ? num(costObj.total) : 0;
      if (costObj && typeof costObj.total === 'number') {
        hasActual = true;
        actualTotal += callCost;
      }
      const recorded = recordBucket(
        summary.byDayModel,
        sinceMs,
        iso,
        typeof msg.model === 'string' ? msg.model : null,
        {
          input: num(usage.input),
          cacheRead: num(usage.cacheRead),
          cacheWrite: num(usage.cacheWrite) + num(usage.cacheWrite1h),
          output: num(usage.output),
        },
        callCost,
      );
      if (recorded) summary.calls += 1;
    }
  }
  if (hasActual) summary.sessionActualUsd = actualTotal;
  return summary;
}

function parseClaudeSession(file: string, sinceMs: number | null, collect: CollectOptions): SessionSummary {
  const stem = basename(file, '.jsonl');
  const summary: SessionSummary = {
    host: 'claude',
    sessionId: stem,
    file,
    cwd: null,
    startedAt: null,
    lastActivity: null,
    calls: 0,
    byDayModel: {},
    sessionActualUsd: null,
    memory: emptySessionMemory(),
    skillHits: {},
  };
  const collectToolStats = collect.memoryStats || collect.skillStats;
  for (const row of readJsonl(file)) {
    const iso = toIso(row.timestamp);
    if (iso) {
      if (!summary.startedAt) summary.startedAt = iso;
      summary.lastActivity = iso;
    }
    if (typeof row.sessionId === 'string' && row.sessionId) summary.sessionId = row.sessionId;
    if (typeof row.cwd === 'string' && row.cwd) summary.cwd = row.cwd;
    if (row.type === 'assistant') {
      const msg = (row.message ?? {}) as Record<string, unknown>;
      if (collectToolStats && withinWindow(sinceMs, iso ?? summary.lastActivity)) {
        const content = Array.isArray(msg.content) ? msg.content : Array.isArray(row.content) ? row.content : null;
        if (content) {
          for (const block of content) {
            if (!isPlainRecord(block) || (block.type !== 'tool_use' && block.type !== 'toolCall')) continue;
            const toolName = typeof block.name === 'string' ? block.name : 'tool';
            recordSessionToolCall(summary, collect, toolName, block.input ?? block.arguments);
          }
        }
      }
      const usage = msg.usage as Record<string, unknown> | undefined;
      if (!usage) continue;
      const recorded = recordBucket(summary.byDayModel, sinceMs, iso, typeof msg.model === 'string' ? msg.model : null, {
        input: num(usage.input_tokens),
        cacheRead: num(usage.cache_read_input_tokens),
        cacheWrite: num(usage.cache_creation_input_tokens),
        output: num(usage.output_tokens),
      });
      if (recorded) summary.calls += 1;
    } else if (row.type === 'cost-state' && typeof row.totalCostUSD === 'number') {
      summary.sessionActualUsd = num(row.totalCostUSD);
    }
  }
  return summary;
}

function rawCountersOf(raw: unknown): RawCounters {
  const obj = (raw ?? {}) as Record<string, unknown>;
  return {
    input: num(obj.input_tokens),
    cached: num(obj.cached_input_tokens),
    cacheWrite: num(obj.cache_write_input_tokens),
    output: num(obj.output_tokens),
  };
}

function subtractRaw(current: RawCounters, previous: RawCounters): RawCounters {
  return {
    input: Math.max(current.input - previous.input, 0),
    cached: Math.max(current.cached - previous.cached, 0),
    cacheWrite: Math.max(current.cacheWrite - previous.cacheWrite, 0),
    output: Math.max(current.output - previous.output, 0),
  };
}

function countersToUsage(delta: RawCounters): TokenUsage {
  return {
    input: Math.max(delta.input - delta.cached, 0),
    cacheRead: delta.cached,
    cacheWrite: delta.cacheWrite,
    output: delta.output,
  };
}

function parseCodexSession(file: string, sinceMs: number | null, collect: CollectOptions): SessionSummary {
  const stem = basename(file, '.jsonl');
  const summary: SessionSummary = {
    host: 'codex',
    sessionId: stem,
    file,
    cwd: null,
    startedAt: null,
    lastActivity: null,
    calls: 0,
    byDayModel: {},
    sessionActualUsd: null,
    memory: emptySessionMemory(),
    skillHits: {},
  };
  const collectToolStats = collect.memoryStats || collect.skillStats;
  let model: string | null = null;
  let forked = false;
  let prevRaw: RawCounters | null = null;
  const eventsCube: Record<string, Record<string, DayModelBucket>> = {};
  const recordsCube: Record<string, Record<string, DayModelBucket>> = {};
  let eventCalls = 0;
  let recordCalls = 0;

  for (const row of readJsonl(file)) {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    const iso = toIso(row.timestamp ?? payload.timestamp);
    if (iso) {
      if (!summary.startedAt) summary.startedAt = iso;
      summary.lastActivity = iso;
    }
    if (row.type === 'session_meta') {
      const id = payload.id ?? payload.session_id;
      if (typeof id === 'string' && id) summary.sessionId = id;
      if (typeof payload.cwd === 'string' && payload.cwd) summary.cwd = payload.cwd;
      forked = Boolean(payload.forked_from_id);
    } else if (row.type === 'turn_context') {
      if (typeof payload.cwd === 'string' && payload.cwd) summary.cwd = payload.cwd;
      if (typeof payload.model === 'string' && payload.model) model = payload.model;
    } else if (row.type === 'token_usage_record') {
      const delta = countersToUsage(rawCountersOf(payload.usage));
      if (recordBucket(recordsCube, sinceMs, iso, model, delta)) recordCalls += 1;
    } else if (row.type === 'event_msg' && payload.type === 'token_count') {
      const info = (payload.info ?? {}) as Record<string, unknown>;
      const total = info.total_token_usage as Record<string, unknown> | undefined;
      const last = info.last_token_usage as Record<string, unknown> | undefined;
      if (!total) {
        if (!last) continue;
        const lastRaw = rawCountersOf(last);
        if (lastRaw.input === 0 && lastRaw.cached === 0 && lastRaw.cacheWrite === 0 && lastRaw.output === 0) continue;
        if (recordBucket(eventsCube, sinceMs, iso, model, countersToUsage(lastRaw))) eventCalls += 1;
        continue;
      }
      const now = rawCountersOf(total);
      if (prevRaw === null) {
        prevRaw = forked && last ? subtractRaw(now, rawCountersOf(last)) : { input: 0, cached: 0, cacheWrite: 0, output: 0 };
      }
      const reset =
        now.input < prevRaw.input || now.cached < prevRaw.cached || now.cacheWrite < prevRaw.cacheWrite || now.output < prevRaw.output;
      const rawDelta = reset ? (last ? rawCountersOf(last) : now) : subtractRaw(now, prevRaw);
      prevRaw = now;
      if (rawDelta.input === 0 && rawDelta.cached === 0 && rawDelta.cacheWrite === 0 && rawDelta.output === 0) continue;
      const delta = countersToUsage(rawDelta);
      if (recordBucket(eventsCube, sinceMs, iso, model, delta)) eventCalls += 1;
    } else if (
      collectToolStats &&
      row.type === 'response_item' &&
      (payload.type === 'function_call' || payload.type === 'custom_tool_call') &&
      withinWindow(sinceMs, iso ?? summary.lastActivity)
    ) {
      const toolName = typeof payload.name === 'string' ? payload.name : 'tool';
      recordSessionToolCall(summary, collect, toolName, payload.arguments ?? payload.input);
    }
  }
  const useEvents = eventCalls > 0;
  summary.byDayModel = useEvents ? eventsCube : recordsCube;
  summary.calls = useEvents ? eventCalls : recordCalls;
  return summary;
}

function agySessionId(file: string): string {
  const logsDir = dirname(file);
  const sysDir = dirname(logsDir);
  if (basename(logsDir) === 'logs' && basename(sysDir) === '.system_generated') {
    return basename(dirname(sysDir));
  }
  return basename(file, '.jsonl');
}

function parseAgySession(file: string, sinceMs: number | null, collect: CollectOptions): SessionSummary {
  const summary: SessionSummary = {
    host: 'agy',
    sessionId: agySessionId(file),
    file,
    cwd: null,
    startedAt: null,
    lastActivity: null,
    calls: 0,
    byDayModel: {},
    sessionActualUsd: null,
    memory: emptySessionMemory(),
    skillHits: {},
  };
  const collectToolStats = collect.memoryStats || collect.skillStats;
  for (const row of readJsonl(file)) {
    const iso = toIso(row.created_at ?? row.timestamp);
    if (iso) {
      if (!summary.startedAt) summary.startedAt = iso;
      summary.lastActivity = iso;
    }
    if (typeof row.cwd === 'string' && row.cwd && !summary.cwd) summary.cwd = row.cwd;
    if (!summary.cwd && typeof row.content === 'string') {
      const workspaceMatch = /Active Workspaces:\r?\n-\s+([^\r\n]+)/u.exec(row.content);
      if (workspaceMatch?.[1]?.trim()) summary.cwd = workspaceMatch[1].trim();
    }
    if (row.type === 'PLANNER_RESPONSE') {
      if (collectToolStats && Array.isArray(row.tool_calls) && withinWindow(sinceMs, iso ?? summary.lastActivity)) {
        for (const tc of row.tool_calls) {
          if (!isPlainRecord(tc)) continue;
          const toolName = typeof tc.name === 'string' ? tc.name : 'tool';
          recordSessionToolCall(summary, collect, toolName, normalizeAgyArgs(tc.args ?? tc.arguments ?? tc.input));
        }
      }
      const input = num(row.input_tokens);
      const cacheRead = num(row.cache_read_tokens);
      const cacheWrite = num(row.cache_write_tokens);
      const output = num(row.output_tokens);
      if (input + cacheRead + cacheWrite + output === 0) continue;
      const recorded = recordBucket(summary.byDayModel, sinceMs, iso, typeof row.model === 'string' ? row.model : null, {
        input,
        cacheRead,
        cacheWrite,
        output,
      });
      if (recorded) summary.calls += 1;
    }
  }
  return summary;
}

function* walkAgyTranscripts(brainRoot: string): Generator<string> {
  if (!existsSync(brainRoot)) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(brainRoot, { withFileTypes: true });
  } catch {
    return;
  }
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
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectDir = join(sessionsRoot, project.name);
    let sessions: Dirent[];
    try {
      sessions = readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const file = join(projectDir, session.name, 'session.v4.jsonl.zstd');
      if (existsSync(file)) yield file;
    }
  }
}

function parseDshSession(file: string, sinceMs: number | null, diagnostics: string[], collect: CollectOptions): SessionSummary {
  const summary: SessionSummary = {
    host: 'dsh',
    sessionId: basename(dirname(file)),
    file,
    cwd: null,
    startedAt: null,
    lastActivity: null,
    calls: 0,
    byDayModel: {},
    sessionActualUsd: null,
    memory: emptySessionMemory(),
    skillHits: {},
  };
  const collectToolStats = collect.memoryStats || collect.skillStats;
  const res = spawnSync('zstd', ['-dc', file], { maxBuffer: 64 * 1024 * 1024 });
  if (res.error && (res.error as NodeJS.ErrnoException).code === 'ENOENT') {
    fail('could not decompress dsh sessions; install zstd (the `zstd` executable was not found on PATH)');
  }
  if (res.error || res.status !== 0 || res.signal) {
    diagnostics.push(`dsh session ${summary.sessionId} had decompression error (recovered partial output)`);
  }
  const stdout = res.stdout instanceof Buffer ? res.stdout.toString('utf8') : String(res.stdout ?? '');
  let malformed = 0;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let row: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      row = parsed as Record<string, unknown>;
    } catch {
      malformed += 1;
      continue;
    }
    if (row.type === 'session') {
      if (typeof row.cwd === 'string' && row.cwd) summary.cwd = row.cwd;
      const created = toIso(row.createdAt);
      if (created && !summary.startedAt) summary.startedAt = created;
      continue;
    }
    if (collectToolStats && row.type === 'tool/call') {
      const data = isPlainRecord(row.data) ? row.data : {};
      const iso = toIso(row.time ?? row.createdAt ?? row.timestamp);
      if (iso) {
        if (!summary.startedAt) summary.startedAt = iso;
        summary.lastActivity = iso;
      }
      if (withinWindow(sinceMs, iso ?? summary.lastActivity)) {
        const toolName = typeof data.name === 'string' ? data.name : 'tool';
        recordSessionToolCall(summary, collect, toolName, data.arguments ?? data.input);
      }
      continue;
    }
    if (row.type === 'assistant/message') {
      const data = (row.data ?? {}) as Record<string, unknown>;
      const usage = data.usage as Record<string, unknown> | undefined;
      if (!usage || typeof usage !== 'object' || Array.isArray(usage)) continue;
      const iso = toIso(row.time);
      if (!iso) {
        malformed += 1;
        continue;
      }
      if (!summary.startedAt) summary.startedAt = iso;
      summary.lastActivity = iso;
      const input = usage.inputTokens ?? 0;
      const cacheRead = usage.cacheReadTokens ?? 0;
      const output = usage.outputTokens ?? 0;
      if (
        typeof input !== 'number' ||
        !Number.isFinite(input) ||
        input < 0 ||
        typeof cacheRead !== 'number' ||
        !Number.isFinite(cacheRead) ||
        cacheRead < 0 ||
        typeof output !== 'number' ||
        !Number.isFinite(output) ||
        output < 0
      ) {
        malformed += 1;
        continue;
      }
      const message = (data.message ?? {}) as Record<string, unknown>;
      const source = (message.source ?? {}) as Record<string, unknown>;
      const provider = typeof source.provider === 'string' ? source.provider : '';
      const model = typeof source.model === 'string' ? source.model : '';
      const modelKey = provider && model ? `${provider}/${model}` : model || 'unknown';
      const recorded = recordBucket(summary.byDayModel, sinceMs, iso, modelKey, { input, cacheRead, cacheWrite: 0, output });
      if (recorded) summary.calls += 1;
    }
  }
  if (malformed > 0) diagnostics.push(`dsh session ${summary.sessionId} skipped ${malformed} malformed line(s)`);
  return summary;
}

function* walkJsonlFiles(root: string): Generator<string> {
  if (!existsSync(root)) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) yield* walkJsonlFiles(full);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield full;
  }
}

function mtimeMsOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function resolveRate(prices: Record<string, ModelRate>, model: string): ModelRate | null {
  const stripped = model
    .replace(/\[[^\]]*\]/gu, '')
    .replace(/^~/u, '')
    .trim();
  const tail = stripped.includes('/') ? stripped.split('/').pop()! : stripped;
  const candidates = [model, stripped, tail, stripped.toLowerCase(), tail.toLowerCase()];
  for (const candidate of candidates) {
    if (prices[candidate]) return prices[candidate];
  }
  const lowerEntries = Object.entries(prices).map(([name, rate]): [string, ModelRate] => [name.toLowerCase(), rate]);
  for (const candidate of candidates) {
    const exact = lowerEntries.find(([name]) => name === candidate.toLowerCase());
    if (exact) return exact[1];
  }
  let best: { name: string; rate: ModelRate } | null = null;
  for (const [name, rate] of lowerEntries) {
    if (tail.toLowerCase().startsWith(name) && (!best || name.length > best.name.length)) {
      best = { name, rate };
    }
  }
  return best ? best.rate : null;
}

function estimateUsd(rate: ModelRate, usage: TokenUsage): number {
  const writeRate = rate.cacheWrite ?? rate.input;
  return (
    (usage.input * rate.input + usage.cacheRead * rate.cacheRead + usage.cacheWrite * writeRate + usage.output * rate.output) / 1_000_000
  );
}

function emptyRow(): AggregatedRow {
  return {
    calls: 0,
    sessions: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    actualUsd: 0,
    allocatedUsd: 0,
    estimatedUsd: 0,
    totalUsd: 0,
  };
}

function addToRow(
  row: AggregatedRow,
  calls: number,
  usage: TokenUsage,
  actualUsd: number,
  allocatedUsd: number,
  estimatedUsd: number,
): void {
  row.calls += calls;
  row.input += usage.input;
  row.cacheRead += usage.cacheRead;
  row.cacheWrite += usage.cacheWrite;
  row.output += usage.output;
  row.actualUsd += actualUsd;
  row.allocatedUsd += allocatedUsd;
  row.estimatedUsd += estimatedUsd;
  row.totalUsd += actualUsd + allocatedUsd + estimatedUsd;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const now = new Date();
  let sinceMs: number | null = null;
  if (options.days !== null) {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (options.days - 1));
    sinceMs = start.getTime();
  }

  const roots: Array<{ host: HostKind; dir: string }> = [];
  if (options.hosts.includes('pi')) roots.push({ host: 'pi', dir: join(options.home, '.pi', 'agent', 'sessions') });
  if (options.hosts.includes('claude')) roots.push({ host: 'claude', dir: join(options.home, '.claude', 'projects') });
  if (options.hosts.includes('codex')) {
    roots.push({ host: 'codex', dir: join(options.home, '.codex', 'sessions') });
    roots.push({ host: 'codex', dir: join(options.home, '.codex', 'archived_sessions') });
  }
  if (options.hosts.includes('agy')) {
    roots.push({ host: 'agy', dir: join(options.home, '.gemini', 'antigravity-cli', 'brain') });
  }
  if (options.hosts.includes('dsh')) {
    const dshHome = !options.explicitHome && process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(options.home, '.dsh');
    roots.push({ host: 'dsh', dir: join(dshHome, 'sessions') });
  }

  const parsedMap = new Map<string, SessionSummary>();
  const diagnostics: string[] = [];
  const collect: CollectOptions = { memoryStats: options.memoryStats, skillStats: options.skillStats };
  let agyOmittedWithoutCwd = 0;
  for (const { host, dir } of roots) {
    const files = host === 'agy' ? walkAgyTranscripts(dir) : host === 'dsh' ? walkDshSessions(dir) : walkJsonlFiles(dir);
    for (const file of files) {
      if (sinceMs !== null && mtimeMsOf(file) < sinceMs) continue;
      const parsed =
        host === 'pi'
          ? parsePiSession(file, sinceMs, collect)
          : host === 'claude'
            ? parseClaudeSession(file, sinceMs, collect)
            : host === 'codex'
              ? parseCodexSession(file, sinceMs, collect)
              : host === 'dsh'
                ? parseDshSession(file, sinceMs, diagnostics, collect)
                : parseAgySession(file, sinceMs, collect);
      if (parsed.calls === 0) continue;
      if (options.project !== null && (!parsed.cwd || !resolve(parsed.cwd).startsWith(options.project))) {
        if (host === 'agy' && !parsed.cwd) agyOmittedWithoutCwd += 1;
        continue;
      }
      const key = `${parsed.host}:${parsed.sessionId}`;
      const existing = parsedMap.get(key);
      if (!existing || mtimeMsOf(parsed.file) >= mtimeMsOf(existing.file)) parsedMap.set(key, parsed);
    }
  }
  if (agyOmittedWithoutCwd > 0) {
    diagnostics.push(`${agyOmittedWithoutCwd} agy session(s) omitted by --project because transcript lacks cwd`);
  }

  const totals = emptyRow();
  const byHost: Record<string, AggregatedRow> = {};
  const byDay: Record<string, AggregatedRow> = {};
  const byModel: Record<string, AggregatedRow> = {};
  const unpricedModels = new Set<string>();
  const memoryStats: MemoryStatsSummary | null = options.memoryStats ? { totals: emptyMemoryStatsRow(), byHost: {} } : null;
  const sessionRows: Array<{
    host: HostKind;
    sessionId: string;
    cwd: string;
    calls: number;
    tokens: number;
    totalUsd: number;
    provenance: CostProvenance;
  }> = [];

  for (const session of parsedMap.values()) {
    totals.sessions += 1;
    const hostRow = (byHost[session.host] ??= emptyRow());
    hostRow.sessions += 1;
    if (memoryStats) {
      addMemoryToRow(memoryStats.totals, session.memory);
      const hostMemoryRow = (memoryStats.byHost[session.host] ??= emptyMemoryStatsRow());
      addMemoryToRow(hostMemoryRow, session.memory);
    }

    let sessionTokens = 0;
    for (const models of Object.values(session.byDayModel)) {
      for (const cell of Object.values(models)) sessionTokens += totalTokens(cell.usage);
    }

    let sessionUsd = 0;
    let sessionProvenance: CostProvenance = 'estimated';
    const seenDays = new Set<string>();
    const seenModels = new Set<string>();

    for (const [day, models] of Object.entries(session.byDayModel)) {
      const dayRow = (byDay[day] ??= emptyRow());
      if (!seenDays.has(day)) {
        dayRow.sessions += 1;
        seenDays.add(day);
      }
      for (const [model, cell] of Object.entries(models)) {
        const modelRow = (byModel[model] ??= emptyRow());
        if (!seenModels.has(model)) {
          modelRow.sessions += 1;
          seenModels.add(model);
        }
        let actualUsd = 0;
        let allocatedUsd = 0;
        let estimatedUsd = 0;
        if (session.host === 'pi' && session.sessionActualUsd !== null) {
          actualUsd = cell.actualUsd;
          sessionProvenance = 'actual';
        } else if (session.host === 'claude' && session.sessionActualUsd !== null && sessionTokens > 0) {
          allocatedUsd = session.sessionActualUsd * (totalTokens(cell.usage) / sessionTokens);
          sessionProvenance = 'allocated';
        } else {
          const rate = resolveRate(options.prices, model);
          if (rate) {
            estimatedUsd = estimateUsd(rate, cell.usage);
          } else {
            unpricedModels.add(model);
            if (sessionProvenance === 'estimated') sessionProvenance = 'unpriced';
          }
        }
        sessionUsd += actualUsd + allocatedUsd + estimatedUsd;
        addToRow(totals, cell.calls, cell.usage, actualUsd, allocatedUsd, estimatedUsd);
        addToRow(hostRow, cell.calls, cell.usage, actualUsd, allocatedUsd, estimatedUsd);
        addToRow(dayRow, cell.calls, cell.usage, actualUsd, allocatedUsd, estimatedUsd);
        addToRow(modelRow, cell.calls, cell.usage, actualUsd, allocatedUsd, estimatedUsd);
      }
    }

    sessionRows.push({
      host: session.host,
      sessionId: session.sessionId,
      cwd: session.cwd ?? dirname(session.file),
      calls: session.calls,
      tokens: sessionTokens,
      totalUsd: sessionUsd,
      provenance: sessionProvenance,
    });
  }

  sessionRows.sort((a, b) => b.totalUsd - a.totalUsd || b.tokens - a.tokens);
  const topSessions = sessionRows.slice(0, options.limit);
  const skillStats: SkillStatsSummary | null = options.skillStats
    ? buildSkillStats(
        parsedMap.values(),
        totals.sessions,
        options.skillsDir ? [options.skillsDir] : [join(options.home, '.agents', 'skills'), join(options.home, '.claude', 'skills')],
      )
    : null;

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          status: 'COMPLETE',
          windowDays: options.days,
          hosts: options.hosts,
          totals,
          byHost,
          byDay,
          byModel,
          unpricedModels: [...unpricedModels].sort(),
          ...(diagnostics.length ? { diagnostics } : {}),
          topSessions,
          ...(memoryStats ? { memoryStats } : {}),
          ...(skillStats ? { skillStats } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  const lines: string[] = [
    `Host usage (${options.hosts.join(', ')}; window=${options.days === null ? 'all' : `${options.days}d`}): ${totals.sessions} sessions, ${totals.calls} calls, ${formatUsd(totals.totalUsd)} (actual ${formatUsd(totals.actualUsd)}, allocated ${formatUsd(totals.allocatedUsd)}, estimated ${formatUsd(totals.estimatedUsd)})`,
  ];
  if (unpricedModels.size > 0) {
    lines.push(`Unpriced models: ${[...unpricedModels].sort().join(', ')} (pass --price MODEL=in,cache,out)`);
  }
  for (const note of diagnostics) lines.push(`Note: ${note}`);
  lines.push('', 'By host:');
  for (const [host, row] of Object.entries(byHost).sort((a, b) => b[1].totalUsd - a[1].totalUsd)) {
    lines.push(
      `  ${host.padEnd(8)} calls=${String(row.calls).padStart(5)}  in=${formatTokens(row.input).padStart(7)}  cache=${formatTokens(row.cacheRead).padStart(8)}  out=${formatTokens(row.output).padStart(7)}  cost=${formatUsd(row.totalUsd)}`,
    );
  }
  lines.push('', 'By day:');
  for (const [day, row] of Object.entries(byDay).sort((a, b) => b[0].localeCompare(a[0]))) {
    lines.push(
      `  ${day}  calls=${String(row.calls).padStart(5)}  cache=${formatTokens(row.cacheRead).padStart(8)}  out=${formatTokens(row.output).padStart(7)}  cost=${formatUsd(row.totalUsd)}`,
    );
  }
  lines.push('', 'By model:');
  for (const [model, row] of Object.entries(byModel).sort((a, b) => b[1].totalUsd - a[1].totalUsd)) {
    lines.push(
      `  ${model.padEnd(28)} calls=${String(row.calls).padStart(5)}  cache=${formatTokens(row.cacheRead).padStart(8)}  cost=${formatUsd(row.totalUsd)}`,
    );
  }
  if (topSessions.length > 0) {
    lines.push('', `Top ${topSessions.length} sessions:`);
    for (const item of topSessions) {
      lines.push(
        `  [${item.host}] ${item.sessionId.slice(0, 16).padEnd(16)}  calls=${String(item.calls).padStart(4)}  tokens=${formatTokens(item.tokens).padStart(8)}  cost=${formatUsd(item.totalUsd)} (${item.provenance})  ${item.cwd}`,
      );
    }
  }
  if (memoryStats) {
    const formatMemoryRow = (label: string, row: MemoryStatsRow): string => {
      const pct = `${(row.retrievalCallShare * 100).toFixed(1)}%`;
      const b = row.breakdown;
      return `  ${label.padEnd(8)} sessions=${row.sessionsWithMemoryCalls}/${row.sessionsScanned}  tools=${String(row.totalToolCalls).padStart(5)}  memory=${String(row.memoryRetrievalCalls).padStart(4)} (${pct.padStart(5)})  hindsight[recall=${b.hindsightRecall} search=${b.hindsightSearch} get=${b.hindsightGet}]  mem-log[search=${b.memLogSearch} read=${b.memLogRead} stats=${b.memLogStats} other=${b.memLogOther}]`;
    };
    lines.push('', 'Memory Retrieval:');
    lines.push(formatMemoryRow('total', memoryStats.totals));
    const hostEntries = Object.entries(memoryStats.byHost) as Array<[HostKind, MemoryStatsRow]>;
    hostEntries.sort(
      (a, b) =>
        b[1].memoryRetrievalCalls - a[1].memoryRetrievalCalls || b[1].totalToolCalls - a[1].totalToolCalls || a[0].localeCompare(b[0]),
    );
    for (const [host, row] of hostEntries) {
      lines.push(formatMemoryRow(host, row));
    }
  }
  if (skillStats) {
    const t = skillStats.totals;
    lines.push(
      '',
      `Skill Usage (${t.totalDeployed} deployed, ${t.zeroHitCount} zero-hit, ${t.pruneCandidateCount} prune candidate(s), ${t.reclaimableDescriptionBytes}B reclaimable desc; ${t.sessionsScanned} sessions):`,
    );
    if (skillStats.skills.length === 0) {
      lines.push('  (no deployed skills found)');
    } else {
      const nameWidth = Math.max(22, ...skillStats.skills.map((s) => s.name.length));
      lines.push(
        `  ${'skill'.padEnd(nameWidth)}  ${'descB'.padStart(6)}  ${'bodyB'.padStart(7)}  ${'hits'.padStart(5)}  ${'sessions'.padStart(9)}  ${'rate'.padStart(6)}  ${'hosts'.padEnd(20)}  status`,
      );
      for (const row of skillStats.skills) {
        const rate = `${(row.sessionRate * 100).toFixed(1)}%`;
        const sessionsCol = `${row.sessions}/${t.sessionsScanned}`;
        const hostSummary =
          Object.entries(row.byHost)
            .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0) || a[0].localeCompare(b[0]))
            .map(([h, n]) => `${h}=${n}`)
            .join(' ') || '-';
        const status = row.pruneCandidate ? 'prune-candidate' : row.exempt ? 'exempt' : t.sessionsScanned === 0 ? 'no-data' : 'active';
        lines.push(
          `  ${row.name.padEnd(nameWidth)}  ${`${row.descriptionBytes}B`.padStart(6)}  ${`${row.bodyBytes}B`.padStart(7)}  ${String(row.hits).padStart(5)}  ${sessionsCol.padStart(9)}  ${rate.padStart(6)}  ${hostSummary.padEnd(20)}  ${status}`,
        );
      }
    }
    if (skillStats.untrackedLoads.length > 0) {
      const list = skillStats.untrackedLoads.map((u) => `${u.name}(${u.hits})`).join(', ');
      lines.push(`  Untracked skill loads (not deployed): ${list}`);
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

main();
