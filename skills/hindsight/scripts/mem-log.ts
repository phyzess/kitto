import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  ALL_HOSTS,
  countUningestedSources,
  discoverHostSources,
  formatUtcTimestamp,
  isHostKind,
  parseHostSource,
} from '../lib/host-parsers.ts';
import type { EpisodeKind, EpisodeStatus, HostKind, SourceWatermark, TurnRole } from '../lib/host-parsers.ts';
import { withDirLock } from '../lib/lock.ts';
import { resolveProjectKey } from '../lib/project-key.ts';

type Command = 'ingest' | 'prune' | 'search' | 'read' | 'stats' | 'date' | 'status';
type FileFilter = 'turns' | 'episodes' | 'all';
type SingleFileKind = 'turns' | 'episodes';
type SearchMode = 'compact' | 'full';
type SearchOrder = 'newest' | 'oldest';
type StatsBy = 'day' | 'session' | 'role' | 'status';
type DateSubcommand = 'window' | 'diff';

type ProjectCounters = {
  turnsSeq: number;
  episodesSeq: number;
  prunedBefore?: string;
};

type EpisodicIndex = {
  version: 1;
  updatedAt: string;
  prunedBefore?: string;
  projects: Record<string, ProjectCounters>;
  sources: Record<string, SourceWatermark>;
};

type ParsedRow =
  | {
      fileKind: 'turns';
      projectKey: string;
      shard: string;
      shardFile: string;
      seq: number;
      time: string;
      hostSid: string;
      role: TurnRole;
      text: string;
    }
  | {
      fileKind: 'episodes';
      projectKey: string;
      shard: string;
      shardFile: string;
      seq: number;
      time: string;
      hostSid: string;
      episodeKind: EpisodeKind;
      status: EpisodeStatus;
      text: string;
    };

type ParsedOptions = {
  command: Command;
  incremental: boolean;
  rebuild: boolean;
  hosts: HostKind[];
  home: string | undefined;
  episodicDir: string | undefined;
  before: string;
  regex: string;
  fileFilter: FileFilter;
  role: TurnRole | undefined;
  since: string | undefined;
  until: string | undefined;
  dir: string;
  dirExplicit: boolean;
  projectOverride: string | undefined;
  allProjects: boolean;
  includeUnscoped: boolean;
  limit: number;
  offset: number;
  order: SearchOrder;
  maxChars: number;
  mode: SearchMode;
  shard: string | undefined;
  fromSeq: number | undefined;
  toSeq: number | undefined;
  aroundSeq: number | undefined;
  radius: number;
  tail: number;
  statsBy: StatsBy;
  dateSubcommand: DateSubcommand | undefined;
  dateRef: string;
  dateOffset: string;
  dateFrom: string;
  dateTo: string;
  refresh: boolean;
  json: boolean;
};

const HARD_READ_ENTRY_CAP = 100;
const DEFAULT_SEARCH_LIMIT = 30;
const DEFAULT_SEARCH_MAX_CHARS = 16_000;
const DEFAULT_READ_MAX_CHARS = 20_000;
const DEFAULT_READ_RADIUS = 15;
const DEFAULT_READ_TAIL = 20;
const SNIPPET_RADIUS = 120;
const SHARD_RE = /^\d{4}-(0[1-9]|1[0-2])$/u;
const DATE_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u;
const OFFSET_RE = /^([+-]?\d+)([dwm])$/iu;

const USAGE = `Usage: mem-log.ts <command> [options]

Write commands (acquire global episodic.lock):
  ingest [--incremental|--rebuild] [--hosts pi,claude,codex,agy,dsh] [--home <dir>] [--episodic-dir <dir>] [--json]
  prune --before <YYYY-MM> [--dir <path>] [--all-projects] [--episodic-dir <dir>] [--json]
        (defaults to current working directory's project; pass --all-projects to prune every project)

Read-only commands (zero-write, lock-free by default; pass --refresh to ingest first):
  search <regex> [--file turns|episodes|all] [--role user|assistant] [--since YYYY-MM-DD] [--until YYYY-MM-DD]
                 [--dir <path>] [--include-unscoped] [--all-projects] [--order newest|oldest] [--offset <N>]
                 [--limit <N>] [--max-chars <N>] [--mode compact|full] [--refresh] [--json]
  read [--file turns|episodes] [--shard YYYY-MM] [--from-seq <N> --to-seq <M> | --around-seq <N> [--radius <R>] | --tail <N>]
       [--dir <path>] [--project <key>] [--max-chars <N>] [--refresh] [--json]
  stats <regex> [--by day|session|role|status] [--file turns|episodes|all] [--since YYYY-MM-DD] [--until YYYY-MM-DD]
                [--dir <path>] [--include-unscoped] [--all-projects] [--refresh] [--json]
  date window --ref YYYY-MM-DD --offset <±Nd|±Nw|±Nm>
  date diff <YYYY-MM-DD> <YYYY-MM-DD>
  status [--dir <path>] [--all-projects] [--refresh] [--home <dir>] [--hosts <list>] [--episodic-dir <dir>] [--json]

Global options:
  --episodic-dir <dir>   Override episodic storage root (default: $KITTO_HOME/episodic)
  --home <dir>           Override home directory for host session discovery
  --hosts <list>         Comma-separated subset of pi,claude,codex,agy,dsh
  -h, --help             Show this help

Exit codes: 0 success, 2 usage error, 1 storage/runtime error.`;

class UsageError extends Error {
  readonly exitCode = 2;
}

function fail(message: string): never {
  throw new UsageError(message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCommand(value: string): value is Command {
  return (
    value === 'ingest' ||
    value === 'prune' ||
    value === 'search' ||
    value === 'read' ||
    value === 'stats' ||
    value === 'date' ||
    value === 'status'
  );
}

function parseNonNegativeInt(raw: string, flag: string): number {
  if (!/^\d+$/u.test(raw)) fail(`invalid ${flag} value: ${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) fail(`invalid ${flag} value: ${raw}`);
  return value;
}

function parsePositiveInt(raw: string, flag: string): number {
  const value = parseNonNegativeInt(raw, flag);
  if (value < 1) fail(`${flag} must be a positive integer: ${raw}`);
  return value;
}

function parseStrictUtcDate(raw: string, label: string): { year: number; month: number; day: number; ms: number } {
  const match = DATE_RE.exec(raw);
  if (!match) fail(`invalid ${label} date (expected YYYY-MM-DD): ${raw}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    fail(`invalid calendar ${label} date: ${raw}`);
  }
  return { year, month, day, ms: dt.getTime() };
}

function formatUtcDate(date: Date): string {
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseShardFlag(raw: string, flag: string): string {
  if (!SHARD_RE.test(raw)) fail(`invalid ${flag} value (expected YYYY-MM): ${raw}`);
  return raw;
}

function parseHostsFlag(raw: string): HostKind[] {
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (items.length === 0 || items.some((item) => !isHostKind(item))) {
    fail(`invalid --hosts value: ${raw}; expected comma-separated subset of pi,claude,codex,agy,dsh`);
  }
  return [...new Set(items as HostKind[])];
}

function ensureExistingDir(path: string, flag: string): string {
  const resolved = resolve(path);
  try {
    if (!statSync(resolved).isDirectory()) fail(`${flag} is not a directory: ${resolved}`);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') fail(`${flag} directory does not exist: ${resolved}`);
    throw error;
  }
  return resolved;
}

function parseArguments(argv: readonly string[]): ParsedOptions | number {
  const first = argv[0];
  if (first === '-h' || first === '--help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (first === undefined) fail(`missing subcommand\n\n${USAGE}`);
  if (!isCommand(first)) fail(`unknown subcommand: ${first}\n\n${USAGE}`);

  let incremental = true;
  let rebuild = false;
  let hosts: HostKind[] = [...ALL_HOSTS];
  let home: string | undefined;
  let episodicDir: string | undefined;
  let before = '';
  let regex = '';
  let fileFilter: FileFilter = first === 'read' ? 'turns' : 'all';
  let role: TurnRole | undefined;
  let since: string | undefined;
  let until: string | undefined;
  let dir = resolve(process.cwd());
  let dirExplicit = false;
  let projectOverride: string | undefined;
  let allProjects = false;
  let includeUnscoped = false;
  let limit = DEFAULT_SEARCH_LIMIT;
  let offset = 0;
  let order: SearchOrder = 'newest';
  let maxChars = first === 'read' ? DEFAULT_READ_MAX_CHARS : DEFAULT_SEARCH_MAX_CHARS;
  let mode: SearchMode = 'compact';
  let shard: string | undefined;
  let fromSeq: number | undefined;
  let toSeq: number | undefined;
  let aroundSeq: number | undefined;
  let radius = DEFAULT_READ_RADIUS;
  let tail = DEFAULT_READ_TAIL;
  let statsBy: StatsBy = 'day';
  let dateSubcommand: DateSubcommand | undefined;
  let dateRef = '';
  let dateOffset = '';
  let dateFrom = '';
  let dateTo = '';
  let refresh = false;
  let json = false;

  const positionals: string[] = [];

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--all-projects') {
      allProjects = true;
      continue;
    }
    if (arg === '--include-unscoped') {
      if (first !== 'search' && first !== 'stats') {
        fail('--include-unscoped is only valid with search or stats');
      }
      includeUnscoped = true;
      continue;
    }
    if (arg === '--refresh') {
      if (first !== 'search' && first !== 'read' && first !== 'stats' && first !== 'status') {
        fail('--refresh is only valid with search, read, stats, or status');
      }
      refresh = true;
      continue;
    }
    if (arg === '--incremental') {
      if (first !== 'ingest') fail('--incremental is only valid with ingest');
      incremental = true;
      rebuild = false;
      continue;
    }
    if (arg === '--rebuild') {
      if (first !== 'ingest') fail('--rebuild is only valid with ingest');
      rebuild = true;
      incremental = false;
      continue;
    }

    const nextValue = (allowLeadingDash = false): string => {
      const value = argv[i + 1];
      if (value === undefined || (!allowLeadingDash && (value === '-h' || value === '--help' || value.startsWith('--')))) {
        fail(`${arg} requires a value`);
      }
      i += 1;
      return value;
    };

    if (arg === '--episodic-dir') {
      const value = nextValue();
      if (!value.trim()) fail('--episodic-dir requires a non-empty value');
      episodicDir = resolve(value);
    } else if (arg === '--home') {
      const value = nextValue();
      if (!value.trim()) fail('--home requires a non-empty value');
      home = resolve(value);
    } else if (arg === '--hosts') {
      hosts = parseHostsFlag(nextValue());
    } else if (arg === '--dir') {
      dir = ensureExistingDir(nextValue(), '--dir');
      dirExplicit = true;
    } else if (arg === '--project') {
      if (first !== 'read') fail('--project is only valid with read');
      const value = nextValue().trim();
      if (!value) fail('--project requires a non-empty value');
      projectOverride = value;
    } else if (arg === '--before') {
      if (first !== 'prune') fail('--before is only valid with prune');
      before = parseShardFlag(nextValue(), '--before');
    } else if (arg === '--file') {
      const value = nextValue();
      if (first === 'read') {
        if (value !== 'turns' && value !== 'episodes') fail(`invalid --file for read: ${value}; expected turns or episodes`);
        fileFilter = value;
      } else if (first === 'search' || first === 'stats') {
        if (value !== 'turns' && value !== 'episodes' && value !== 'all') {
          fail(`invalid --file value: ${value}; expected turns, episodes, or all`);
        }
        fileFilter = value;
      } else {
        fail(`--file is not valid with ${first}`);
      }
    } else if (arg === '--role') {
      if (first !== 'search') fail('--role is only valid with search');
      const value = nextValue();
      if (value !== 'user' && value !== 'assistant') fail(`invalid --role value: ${value}; expected user or assistant`);
      role = value;
    } else if (arg === '--since') {
      if (first !== 'search' && first !== 'stats') fail('--since is only valid with search or stats');
      const value = nextValue();
      parseStrictUtcDate(value, '--since');
      since = value;
    } else if (arg === '--until') {
      if (first !== 'search' && first !== 'stats') fail('--until is only valid with search or stats');
      const value = nextValue();
      parseStrictUtcDate(value, '--until');
      until = value;
    } else if (arg === '--limit') {
      if (first !== 'search') fail('--limit is only valid with search');
      limit = parseNonNegativeInt(nextValue(), '--limit');
    } else if (arg === '--offset') {
      if (first === 'search') {
        offset = parseNonNegativeInt(nextValue(), '--offset');
      } else if (first === 'date') {
        dateOffset = nextValue(true);
        if (!OFFSET_RE.test(dateOffset)) fail(`invalid --offset value: ${dateOffset}; expected ±Nd, ±Nw, or ±Nm`);
      } else {
        fail('--offset is only valid with search or date');
      }
    } else if (arg === '--order') {
      if (first !== 'search') fail('--order is only valid with search');
      const value = nextValue();
      if (value !== 'newest' && value !== 'oldest') fail(`invalid --order value: ${value}; expected newest or oldest`);
      order = value;
    } else if (arg === '--max-chars') {
      if (first !== 'search' && first !== 'read') fail('--max-chars is only valid with search or read');
      maxChars = parsePositiveInt(nextValue(), '--max-chars');
    } else if (arg === '--mode') {
      if (first !== 'search') fail('--mode is only valid with search');
      const value = nextValue();
      if (value !== 'compact' && value !== 'full') fail(`invalid --mode value: ${value}; expected compact or full`);
      mode = value;
    } else if (arg === '--shard') {
      if (first !== 'read') fail('--shard is only valid with read');
      shard = parseShardFlag(nextValue(), '--shard');
    } else if (arg === '--from-seq') {
      if (first !== 'read') fail('--from-seq is only valid with read');
      fromSeq = parsePositiveInt(nextValue(), '--from-seq');
    } else if (arg === '--to-seq') {
      if (first !== 'read') fail('--to-seq is only valid with read');
      toSeq = parsePositiveInt(nextValue(), '--to-seq');
    } else if (arg === '--around-seq') {
      if (first !== 'read') fail('--around-seq is only valid with read');
      aroundSeq = parsePositiveInt(nextValue(), '--around-seq');
    } else if (arg === '--radius') {
      if (first !== 'read') fail('--radius is only valid with read');
      radius = parseNonNegativeInt(nextValue(), '--radius');
    } else if (arg === '--tail') {
      if (first !== 'read') fail('--tail is only valid with read');
      tail = parsePositiveInt(nextValue(), '--tail');
    } else if (arg === '--by') {
      if (first !== 'stats') fail('--by is only valid with stats');
      const value = nextValue();
      if (value !== 'day' && value !== 'session' && value !== 'role' && value !== 'status') {
        fail(`invalid --by value: ${value}; expected day, session, role, or status`);
      }
      statsBy = value;
    } else if (arg === '--ref') {
      if (first !== 'date') fail('--ref is only valid with date');
      const value = nextValue();
      parseStrictUtcDate(value, '--ref');
      dateRef = value;
    } else if (!arg.startsWith('-')) {
      positionals.push(arg);
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }

  if (first === 'prune' && !before) fail('prune requires --before <YYYY-MM>');
  if (first === 'search' || first === 'stats') {
    if (positionals.length !== 1 || !positionals[0].trim()) fail(`${first} requires a single <regex> argument`);
    regex = positionals[0];
  } else if (first === 'date') {
    const sub = positionals[0];
    if (sub === 'window') {
      dateSubcommand = 'window';
      if (!dateRef) fail('date window requires --ref YYYY-MM-DD');
      if (!dateOffset) fail('date window requires --offset <±Nd|±Nw|±Nm>');
    } else if (sub === 'diff') {
      dateSubcommand = 'diff';
      if (positionals.length !== 3) fail('date diff requires two dates: date diff <YYYY-MM-DD> <YYYY-MM-DD>');
      dateFrom = positionals[1];
      dateTo = positionals[2];
      parseStrictUtcDate(dateFrom, 'from');
      parseStrictUtcDate(dateTo, 'to');
    } else {
      fail('date requires subcommand "window" or "diff"');
    }
  } else if (positionals.length > 0) {
    fail(`unexpected positional argument: ${positionals[0]}`);
  }

  if (first === 'read' && fromSeq !== undefined && toSeq !== undefined && toSeq < fromSeq) {
    fail('--to-seq must be >= --from-seq');
  }

  return {
    command: first,
    incremental,
    rebuild,
    hosts,
    home,
    episodicDir,
    before,
    regex,
    fileFilter,
    role,
    since,
    until,
    dir,
    dirExplicit,
    projectOverride,
    allProjects,
    includeUnscoped,
    limit,
    offset,
    order,
    maxChars,
    mode,
    shard,
    fromSeq,
    toSeq,
    aroundSeq,
    radius,
    tail,
    statsBy,
    dateSubcommand,
    dateRef,
    dateOffset,
    dateFrom,
    dateTo,
    refresh,
    json,
  };
}

function resolveKittoHome(): string {
  const envHome = process.env.KITTO_HOME;
  if (typeof envHome === 'string' && envHome.trim().length > 0) return resolve(envHome);
  const envXdg = process.env.XDG_DATA_HOME;
  const dataHome = typeof envXdg === 'string' && envXdg.trim().length > 0 ? resolve(envXdg) : join(homedir(), '.local', 'share');
  return resolve(dataHome, 'kitto');
}

function resolveEpisodicDir(override: string | undefined): string {
  return override !== undefined ? resolve(override) : join(resolveKittoHome(), 'episodic');
}

function indexPath(episodicDir: string): string {
  return join(episodicDir, 'index.json');
}

function projectDirPath(episodicDir: string, projectKey: string): string {
  if (projectKey === '_unscoped') return join(episodicDir, '_unscoped');
  return join(episodicDir, 'projects', projectKey);
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // ignore on platforms/filesystems that reject chmod
  }
}

function writePrivateFileAtomic(filePath: string, content: string): void {
  ensurePrivateDir(dirname(filePath));
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // ignore
  }
  renameSync(tmpPath, filePath);
}

function appendPrivateTsv(filePath: string, lines: readonly string[]): void {
  if (lines.length === 0) return;
  ensurePrivateDir(dirname(filePath));
  appendFileSync(filePath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // ignore
  }
}

function emptyIndex(): EpisodicIndex {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    projects: {},
    sources: {},
  };
}

function readIndexReadOnly(episodicDir: string): EpisodicIndex | null {
  const path = indexPath(episodicDir);
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(`corrupt episodic index at ${path}: ${(error as Error).message}; repair it or run "mem-log.ts ingest --rebuild"`, {
      cause: error,
    });
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(`corrupt episodic index at ${path}: root must be a JSON object; repair it or run "mem-log.ts ingest --rebuild"`);
  }
  if (parsed.version !== 1) {
    throw new Error(
      `unsupported episodic index version ${String(parsed.version)} at ${path} (expected 1); run "mem-log.ts ingest --rebuild" or upgrade mem-log`,
    );
  }
  if (!isPlainRecord(parsed.projects) || !isPlainRecord(parsed.sources)) {
    throw new Error(
      `corrupt episodic index at ${path}: missing valid "projects" or "sources" map; repair it or run "mem-log.ts ingest --rebuild"`,
    );
  }
  return {
    version: 1,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    prunedBefore: typeof parsed.prunedBefore === 'string' ? parsed.prunedBefore : undefined,
    projects: parsed.projects as Record<string, ProjectCounters>,
    sources: parsed.sources as Record<string, SourceWatermark>,
  };
}

function withEpisodicLock<T>(episodicDir: string, fn: () => T): T {
  ensurePrivateDir(episodicDir);
  ensurePrivateDir(join(episodicDir, '.locks'));
  return withDirLock(join(episodicDir, '.locks', 'episodic.lock'), fn);
}

function emitStalenessHintIfNeeded(
  episodicDir: string,
  options: Pick<ParsedOptions, 'home' | 'hosts'>,
  index: EpisodicIndex | null,
): number {
  const sources = discoverHostSources({
    home: options.home,
    explicitHome: options.home !== undefined,
    hosts: options.hosts,
  });
  const stale = countUningestedSources(sources, index?.sources ?? {});
  if (stale > 0) {
    process.stderr.write(`mem-log: ${stale} session(s) have uningested updates; run "mem-log.ts ingest"\n`);
  }
  return stale;
}

type IngestSummary = {
  mode: 'incremental' | 'rebuild';
  episodicDir: string;
  filesScanned: number;
  filesUpdated: number;
  filesSkipped: number;
  filesPartial: number;
  filesSkippedNoZstd: number;
  turnsAdded: number;
  episodesAdded: number;
  malformedLines: number;
  diagnostics: string[];
};

function runIngest(episodicDir: string, options: { rebuild: boolean; home?: string; hosts: HostKind[] }): IngestSummary {
  return withEpisodicLock(episodicDir, () => {
    ensurePrivateDir(episodicDir);
    ensurePrivateDir(join(episodicDir, 'projects'));

    if (options.rebuild) {
      rmSync(join(episodicDir, 'projects'), { recursive: true, force: true });
      rmSync(join(episodicDir, '_unscoped'), { recursive: true, force: true });
      rmSync(indexPath(episodicDir), { force: true });
      ensurePrivateDir(join(episodicDir, 'projects'));
    }

    const index = options.rebuild ? emptyIndex() : (readIndexReadOnly(episodicDir) ?? emptyIndex());
    const sources = discoverHostSources({
      home: options.home,
      explicitHome: options.home !== undefined,
      hosts: options.hosts,
    });

    const projectKeyCache = new Map<string, string>();
    const agyWorkspaceCache = new Map<string, Map<string, string>>();
    const resolveProjectKeyForCwd = (cwd: string | null): string => {
      if (cwd === null || cwd.trim().length === 0) return '_unscoped';
      const cached = projectKeyCache.get(cwd);
      if (cached !== undefined) return cached;
      const key = resolveProjectKey(cwd);
      projectKeyCache.set(cwd, key);
      return key;
    };

    const pendingWrites = new Map<string, string[]>();
    const diagnostics: string[] = [];
    let filesUpdated = 0;
    let filesSkipped = 0;
    let filesPartial = 0;
    let filesSkippedNoZstd = 0;
    let turnsAdded = 0;
    let episodesAdded = 0;
    let malformedLines = 0;

    for (const source of sources) {
      const existingWm = options.rebuild ? undefined : index.sources[source.canonicalFile];
      const result = parseHostSource(source, {
        watermark: existingWm,
        episodicDir,
        agyWorkspaceCache,
        resolveProjectKeyForCwd,
      });

      malformedLines += result.malformedLines;
      if (result.status === 'unchanged' || result.status === 'missing') {
        filesSkipped += 1;
        continue;
      }
      if (result.status === 'skipped-no-zstd') {
        filesSkippedNoZstd += 1;
        continue;
      }
      if (result.diagnostics.length > 0) diagnostics.push(...result.diagnostics);
      if (result.watermark) {
        index.sources[source.canonicalFile] = result.watermark;
      }
      if (result.status === 'partial') {
        filesPartial += 1;
        continue;
      }

      filesUpdated += 1;
      const counters = (index.projects[result.projectKey] ??= { turnsSeq: 0, episodesSeq: 0 });
      const projDir = projectDirPath(episodicDir, result.projectKey);

      for (const event of result.events) {
        const { shard, display } = formatUtcTimestamp(event.timestamp);
        const sid8 = event.sessionId.replace(/[\t\r\n\s]+/gu, '').slice(0, 8) || 'unknown';
        const hostSid = `${event.host}:${sid8}`;
        if (event.kind === 'turn') {
          counters.turnsSeq += 1;
          turnsAdded += 1;
          const targetFile = join(projDir, `turns-${shard}.tsv`);
          const line = `${counters.turnsSeq}\t${display}\t${hostSid}\t${event.role}\t${event.content}`;
          const bucket = pendingWrites.get(targetFile);
          if (bucket) bucket.push(line);
          else pendingWrites.set(targetFile, [line]);
        } else {
          counters.episodesSeq += 1;
          episodesAdded += 1;
          const targetFile = join(projDir, `episodes-${shard}.tsv`);
          const line = `${counters.episodesSeq}\t${display}\t${hostSid}\t${event.episodeKind}\t${event.status}\t${event.summary}`;
          const bucket = pendingWrites.get(targetFile);
          if (bucket) bucket.push(line);
          else pendingWrites.set(targetFile, [line]);
        }
      }
    }

    if (filesSkippedNoZstd > 0) {
      const msg = `mem-log: zstd executable not found on PATH; skipped ${filesSkippedNoZstd} dsh .zstd session(s)`;
      diagnostics.push(msg);
      process.stderr.write(`${msg}\n`);
    }
    for (const diag of diagnostics) {
      if (!diag.startsWith('mem-log:')) process.stderr.write(`mem-log: ${diag}\n`);
    }

    for (const [filePath, lines] of pendingWrites.entries()) {
      appendPrivateTsv(filePath, lines);
    }

    index.updatedAt = new Date().toISOString();
    writePrivateFileAtomic(indexPath(episodicDir), `${JSON.stringify(index, null, 2)}\n`);

    return {
      mode: options.rebuild ? 'rebuild' : 'incremental',
      episodicDir,
      filesScanned: sources.length,
      filesUpdated,
      filesSkipped,
      filesPartial,
      filesSkippedNoZstd,
      turnsAdded,
      episodesAdded,
      malformedLines,
      diagnostics,
    };
  });
}

function listProjectKeysReadOnly(episodicDir: string, index: EpisodicIndex | null): string[] {
  const keys = new Set<string>();
  if (index) {
    for (const key of Object.keys(index.projects)) keys.add(key);
  }
  const projectsRoot = join(episodicDir, 'projects');
  if (existsSync(projectsRoot)) {
    let entries: Dirent[];
    try {
      entries = readdirSync(projectsRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (entry.isDirectory()) keys.add(entry.name);
    }
  }
  if (existsSync(join(episodicDir, '_unscoped'))) {
    keys.add('_unscoped');
  }
  return [...keys].sort();
}

function listShardFiles(
  projDir: string,
  fileFilter: FileFilter,
): Array<{ fileKind: SingleFileKind; shard: string; shardFile: string; fullPath: string }> {
  if (!existsSync(projDir)) return [];
  let entries: Dirent[];
  try {
    entries = readdirSync(projDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const shards: Array<{ fileKind: SingleFileKind; shard: string; shardFile: string; fullPath: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^(turns|episodes)-(\d{4}-\d{2})\.tsv$/u.exec(entry.name);
    if (!match) continue;
    const fileKind = match[1] as SingleFileKind;
    if (fileFilter !== 'all' && fileFilter !== fileKind) continue;
    shards.push({
      fileKind,
      shard: match[2],
      shardFile: entry.name,
      fullPath: join(projDir, entry.name),
    });
  }
  shards.sort((a, b) => a.shard.localeCompare(b.shard) || a.fileKind.localeCompare(b.fileKind));
  return shards;
}

function readShardRows(projectKey: string, fileKind: SingleFileKind, shard: string, shardFile: string, fullPath: string): ParsedRow[] {
  let raw: string;
  try {
    raw = readFileSync(fullPath, 'utf8');
  } catch {
    return [];
  }
  const rows: ParsedRow[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const cols = line.split('\t');
    if (fileKind === 'turns') {
      if (cols.length < 5) continue;
      const seq = Number(cols[0]);
      if (!Number.isSafeInteger(seq)) continue;
      const role = cols[3] === 'user' || cols[3] === 'assistant' ? cols[3] : 'user';
      rows.push({
        fileKind: 'turns',
        projectKey,
        shard,
        shardFile,
        seq,
        time: cols[1],
        hostSid: cols[2],
        role,
        text: cols.slice(4).join('\t'),
      });
    } else {
      if (cols.length < 6) continue;
      const seq = Number(cols[0]);
      if (!Number.isSafeInteger(seq)) continue;
      const episodeKind = (cols[3] as EpisodeKind) || 'note';
      const status = (cols[4] as EpisodeStatus) || 'info';
      rows.push({
        fileKind: 'episodes',
        projectKey,
        shard,
        shardFile,
        seq,
        time: cols[1],
        hostSid: cols[2],
        episodeKind,
        status,
        text: cols.slice(5).join('\t'),
      });
    }
  }
  return rows;
}

function rowRoleLabel(row: ParsedRow): string {
  return row.fileKind === 'turns' ? row.role : `${row.episodeKind}:${row.status}`;
}

function extractCompactSnippet(text: string, re: RegExp): string {
  const clone = new RegExp(re.source, re.flags.replace(/g/gu, ''));
  const match = clone.exec(text);
  if (!match || match.index === undefined) {
    return text.length <= SNIPPET_RADIUS * 2 ? text : `${text.slice(0, SNIPPET_RADIUS * 2)}...`;
  }
  const matchStart = match.index;
  const matchEnd = matchStart + match[0].length;
  const start = Math.max(0, matchStart - SNIPPET_RADIUS);
  const end = Math.min(text.length, matchEnd + SNIPPET_RADIUS);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < text.length ? '...' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

function compileQueryRegex(pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'iu');
  } catch (error) {
    fail(`invalid regex "${pattern}": ${(error as Error).message}`);
  }
}

function truncateToChars(value: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (value.length <= maxLen) return value;
  if (maxLen <= 3) return value.slice(0, maxLen);
  return `${value.slice(0, maxLen - 3)}...`;
}

function resolveTargetProjectKeys(episodicDir: string, options: ParsedOptions, index: EpisodicIndex | null): string[] {
  if (options.allProjects) return listProjectKeysReadOnly(episodicDir, index);
  if (options.projectOverride) return [options.projectOverride];
  const primary = resolveProjectKey(options.dir);
  if (options.includeUnscoped && primary !== '_unscoped') {
    return [primary, '_unscoped'];
  }
  return [primary];
}

function handlePrune(episodicDir: string, options: ParsedOptions): void {
  const result = withEpisodicLock(episodicDir, () => {
    const index = readIndexReadOnly(episodicDir);
    const targetKeys = options.allProjects ? listProjectKeysReadOnly(episodicDir, index) : [resolveProjectKey(options.dir)];

    const deletedShards: string[] = [];
    for (const projectKey of targetKeys) {
      const projDir = projectDirPath(episodicDir, projectKey);
      const shards = listShardFiles(projDir, 'all');
      for (const shardInfo of shards) {
        if (shardInfo.shard < options.before) {
          unlinkSync(shardInfo.fullPath);
          deletedShards.push(`${projectKey}/${shardInfo.shardFile}`);
        }
      }
    }

    if (index !== null) {
      if (options.allProjects) {
        const nextPrunedBefore = index.prunedBefore && index.prunedBefore > options.before ? index.prunedBefore : options.before;
        index.prunedBefore = nextPrunedBefore;
      }
      for (const projectKey of targetKeys) {
        const counters = index.projects[projectKey];
        if (counters) {
          counters.prunedBefore = counters.prunedBefore && counters.prunedBefore > options.before ? counters.prunedBefore : options.before;
        }
      }
      index.updatedAt = new Date().toISOString();
      writePrivateFileAtomic(indexPath(episodicDir), `${JSON.stringify(index, null, 2)}\n`);
    }

    return {
      before: options.before,
      scope: options.allProjects ? 'all-projects' : targetKeys[0],
      deletedCount: deletedShards.length,
      deletedShards,
    };
  });

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  process.stdout.write(`pruned ${result.deletedCount} shard(s) strictly before ${result.before}\n`);
  for (const shard of result.deletedShards) {
    process.stdout.write(`  - ${shard}\n`);
  }
}

function collectMatchingRowsForProjects(
  episodicDir: string,
  targetKeys: readonly string[],
  options: Pick<ParsedOptions, 'since' | 'until' | 'role' | 'fileFilter'>,
  queryRe: RegExp,
): ParsedRow[] {
  const sinceMonth = options.since ? options.since.slice(0, 7) : null;
  const untilMonth = options.until ? options.until.slice(0, 7) : null;
  const effectiveFileFilter: FileFilter = options.role !== undefined ? 'turns' : options.fileFilter;

  const hits: ParsedRow[] = [];
  for (const projectKey of targetKeys) {
    const projDir = projectDirPath(episodicDir, projectKey);
    const shards = listShardFiles(projDir, effectiveFileFilter);
    for (const shardInfo of shards) {
      if (sinceMonth && shardInfo.shard < sinceMonth) continue;
      if (untilMonth && shardInfo.shard > untilMonth) continue;
      const rows = readShardRows(projectKey, shardInfo.fileKind, shardInfo.shard, shardInfo.shardFile, shardInfo.fullPath);
      for (const row of rows) {
        const day = row.time.slice(0, 10);
        if (options.since && day < options.since) continue;
        if (options.until && day > options.until) continue;
        if (options.role !== undefined && (row.fileKind !== 'turns' || row.role !== options.role)) continue;
        const searchable = `${row.text} ${row.hostSid} ${rowRoleLabel(row)}`;
        if (queryRe.test(searchable)) {
          hits.push(row);
        }
      }
    }
  }
  return hits;
}

function collectMatchingRows(episodicDir: string, options: ParsedOptions, index: EpisodicIndex | null, queryRe: RegExp): ParsedRow[] {
  const targetKeys = resolveTargetProjectKeys(episodicDir, options, index);
  return collectMatchingRowsForProjects(episodicDir, targetKeys, options, queryRe);
}

function handleSearch(episodicDir: string, options: ParsedOptions): void {
  const queryRe = compileQueryRegex(options.regex);
  if (options.refresh) {
    runIngest(episodicDir, { rebuild: false, home: options.home, hosts: options.hosts });
  }
  const index = readIndexReadOnly(episodicDir);
  if (!options.refresh) {
    emitStalenessHintIfNeeded(episodicDir, options, index);
  }

  const allHits = collectMatchingRows(episodicDir, options, index, queryRe);
  allHits.sort((a, b) => {
    const cmp =
      a.time.localeCompare(b.time) || a.seq - b.seq || a.projectKey.localeCompare(b.projectKey) || a.fileKind.localeCompare(b.fileKind);
    return options.order === 'newest' ? -cmp : cmp;
  });
  const totalHits = allHits.length;

  if (
    totalHits === 0 &&
    !options.allProjects &&
    !options.includeUnscoped &&
    !options.projectOverride &&
    existsSync(join(episodicDir, '_unscoped'))
  ) {
    const unscopedHits = collectMatchingRowsForProjects(episodicDir, ['_unscoped'], options, queryRe);
    if (unscopedHits.length > 0) {
      process.stderr.write(
        `mem-log: 0 hits in project ${resolveProjectKey(options.dir)}, but ${unscopedHits.length} hit(s) exist in _unscoped; pass --include-unscoped or --all-projects\n`,
      );
    }
  }

  type FormattedHit = {
    project: string;
    ref: string;
    file: SingleFileKind;
    shard: string;
    seq: number;
    time: string;
    hostSid: string;
    label: string;
    text: string;
    line: string;
  };

  const pagedHits = options.offset > 0 ? allHits.slice(options.offset) : allHits;
  const shownHits: FormattedHit[] = [];
  let usedChars = 0;
  let anyEntryTruncated = false;

  for (const row of pagedHits) {
    if (shownHits.length >= options.limit) break;
    const projected = options.mode === 'compact' ? extractCompactSnippet(row.text, queryRe) : row.text;
    const ref = `${row.shardFile}#seq${row.seq}`;
    const label = rowRoleLabel(row);
    const projectPrefix = options.allProjects || options.includeUnscoped ? `[${row.projectKey}] ` : '';
    const prefix = `${projectPrefix}${ref} | ${row.time} | ${row.hostSid} | ${label} | `;
    let text = projected;
    let line = `${prefix}${text}`;

    const sepCost = shownHits.length > 0 ? 1 : 0;
    const remaining = options.maxChars - usedChars - sepCost;
    if (line.length > remaining) {
      if (shownHits.length === 0) {
        const availText = Math.max(0, remaining - prefix.length);
        text = truncateToChars(projected, availText);
        line = truncateToChars(`${prefix}${text}`, Math.max(0, remaining));
        anyEntryTruncated = true;
        usedChars += sepCost + line.length;
        shownHits.push({
          project: row.projectKey,
          ref,
          file: row.fileKind,
          shard: row.shard,
          seq: row.seq,
          time: row.time,
          hostSid: row.hostSid,
          label,
          text,
          line,
        });
      }
      break;
    }

    usedChars += sepCost + line.length;
    shownHits.push({
      project: row.projectKey,
      ref,
      file: row.fileKind,
      shard: row.shard,
      seq: row.seq,
      time: row.time,
      hostSid: row.hostSid,
      label,
      text,
      line,
    });
  }

  const truncated = options.offset + shownHits.length < totalHits || anyEntryTruncated;
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({
        query: options.regex,
        mode: options.mode,
        order: options.order,
        offset: options.offset,
        total_hits: totalHits,
        shown: shownHits.length,
        truncated,
        hits: shownHits.map(({ line: _line, ...rest }) => rest),
      })}\n`,
    );
    return;
  }

  for (const hit of shownHits) {
    process.stdout.write(`${hit.line}\n`);
  }
  const footer =
    options.offset > 0
      ? { total_hits: totalHits, shown: shownHits.length, offset: options.offset, truncated }
      : { total_hits: totalHits, shown: shownHits.length, truncated };
  process.stdout.write(`${JSON.stringify(footer)}\n`);
}

function handleRead(episodicDir: string, options: ParsedOptions): void {
  if (options.refresh) {
    runIngest(episodicDir, { rebuild: false, home: options.home, hosts: options.hosts });
  }
  const index = readIndexReadOnly(episodicDir);
  if (!options.refresh) {
    emitStalenessHintIfNeeded(episodicDir, options, index);
  }

  const fileKind: SingleFileKind = options.fileFilter === 'episodes' ? 'episodes' : 'turns';
  const projectKey = options.projectOverride ?? resolveProjectKey(options.dir);
  const projDir = projectDirPath(episodicDir, projectKey);
  const allShards = listShardFiles(projDir, fileKind);
  const projectPrunedBefore = index?.projects[projectKey]?.prunedBefore;
  const globalPrunedBefore = index?.prunedBefore;
  const effectivePrunedBefore =
    projectPrunedBefore && globalPrunedBefore
      ? projectPrunedBefore > globalPrunedBefore
        ? projectPrunedBefore
        : globalPrunedBefore
      : (projectPrunedBefore ?? globalPrunedBefore);

  if (options.shard !== undefined) {
    const shardFile = `${fileKind}-${options.shard}.tsv`;
    const fullPath = join(projDir, shardFile);
    if (!existsSync(fullPath)) {
      const reason =
        effectivePrunedBefore && options.shard < effectivePrunedBefore
          ? `pruned before ${effectivePrunedBefore}`
          : 'shard pruned or not found';
      const message = `[PRUNED_SHARD] ${shardFile} (${reason})`;
      if (options.json) {
        process.stdout.write(
          `${JSON.stringify({
            project: projectKey,
            file: fileKind,
            shard: options.shard,
            pruned: true,
            message,
            shown: 0,
            truncated: false,
            entries: [],
          })}\n`,
        );
      } else {
        process.stdout.write(`${message}\n`);
      }
      return;
    }
  }

  let rangeStart: number | undefined;
  let rangeEnd: number | undefined;
  let isTailMode = false;

  if (options.aroundSeq !== undefined) {
    rangeStart = Math.max(1, options.aroundSeq - options.radius);
    rangeEnd = options.aroundSeq + options.radius;
  } else if (options.fromSeq !== undefined) {
    rangeStart = options.fromSeq;
    rangeEnd = options.toSeq ?? options.fromSeq + HARD_READ_ENTRY_CAP - 1;
  } else {
    isTailMode = true;
  }

  const candidateShards = options.shard !== undefined ? allShards.filter((s) => s.shard === options.shard) : allShards;

  let matched: ParsedRow[] = [];
  if (isTailMode) {
    const cap = Math.min(options.tail, HARD_READ_ENTRY_CAP);
    for (let i = candidateShards.length - 1; i >= 0 && matched.length < cap; i -= 1) {
      const shardInfo = candidateShards[i];
      const rows = readShardRows(projectKey, fileKind, shardInfo.shard, shardInfo.shardFile, shardInfo.fullPath);
      const needed = cap - matched.length;
      const slice = rows.length > needed ? rows.slice(rows.length - needed) : rows;
      matched = [...slice, ...matched];
    }
  } else {
    for (const shardInfo of candidateShards) {
      const rows = readShardRows(projectKey, fileKind, shardInfo.shard, shardInfo.shardFile, shardInfo.fullPath);
      for (const row of rows) {
        if (row.seq >= rangeStart! && row.seq <= rangeEnd!) {
          matched.push(row);
        }
      }
    }
    matched.sort((a, b) => a.seq - b.seq);
  }

  // Detect pruned seq range when reading without --shard
  if (!isTailMode && matched.length === 0) {
    const counters = index?.projects[projectKey];
    const maxKnownSeq = counters ? (fileKind === 'turns' ? counters.turnsSeq : counters.episodesSeq) : 0;
    if (rangeStart !== undefined && maxKnownSeq > 0 && rangeStart <= maxKnownSeq) {
      const message = `[PRUNED_SHARD] requested ${fileKind} seq ${rangeStart}..${rangeEnd} is no longer present in active shards`;
      if (options.json) {
        process.stdout.write(
          `${JSON.stringify({
            project: projectKey,
            file: fileKind,
            shard: options.shard ?? null,
            pruned: true,
            message,
            shown: 0,
            truncated: false,
            entries: [],
          })}\n`,
        );
      } else {
        process.stdout.write(`${message}\n`);
      }
      return;
    }
  }

  const totalInRange = matched.length;
  const cappedByCount = matched.slice(0, HARD_READ_ENTRY_CAP);
  const shownEntries: Array<{ row: ParsedRow; text: string; line: string }> = [];
  let usedChars = 0;
  let anyEntryTruncated = false;

  for (const row of cappedByCount) {
    const ref = `${row.shardFile}#seq${row.seq}`;
    const prefix = `${ref} | ${row.time} | ${row.hostSid} | ${rowRoleLabel(row)} | `;
    let text = row.text;
    let line = `${prefix}${text}`;
    const sepCost = shownEntries.length > 0 ? 1 : 0;
    const remaining = options.maxChars - usedChars - sepCost;
    if (line.length > remaining) {
      if (shownEntries.length === 0) {
        const availText = Math.max(0, remaining - prefix.length);
        text = truncateToChars(row.text, availText);
        line = truncateToChars(`${prefix}${text}`, Math.max(0, remaining));
        anyEntryTruncated = true;
        usedChars += sepCost + line.length;
        shownEntries.push({ row, text, line });
      }
      break;
    }
    usedChars += sepCost + line.length;
    shownEntries.push({ row, text, line });
  }

  const truncated = shownEntries.length < totalInRange || anyEntryTruncated;
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({
        project: projectKey,
        file: fileKind,
        shard: options.shard ?? null,
        pruned: false,
        total_in_range: totalInRange,
        shown: shownEntries.length,
        truncated,
        entries: shownEntries.map(({ row, text }) => ({
          ref: `${row.shardFile}#seq${row.seq}`,
          shard: row.shard,
          seq: row.seq,
          time: row.time,
          hostSid: row.hostSid,
          label: rowRoleLabel(row),
          text,
        })),
      })}\n`,
    );
    return;
  }

  for (const item of shownEntries) {
    process.stdout.write(`${item.line}\n`);
  }
  process.stdout.write(`${JSON.stringify({ total_in_range: totalInRange, shown: shownEntries.length, truncated, pruned: false })}\n`);
}

function handleStats(episodicDir: string, options: ParsedOptions): void {
  const queryRe = compileQueryRegex(options.regex);
  if (options.refresh) {
    runIngest(episodicDir, { rebuild: false, home: options.home, hosts: options.hosts });
  }
  const index = readIndexReadOnly(episodicDir);
  if (!options.refresh) {
    emitStalenessHintIfNeeded(episodicDir, options, index);
  }

  const hits = collectMatchingRows(episodicDir, options, index, queryRe);
  const counts = new Map<string, number>();

  for (const row of hits) {
    let key: string;
    if (options.statsBy === 'day') {
      key = row.time.slice(0, 10);
    } else if (options.statsBy === 'session') {
      key = row.hostSid;
    } else if (options.statsBy === 'role') {
      key = row.fileKind === 'turns' ? row.role : row.episodeKind;
    } else {
      key = row.fileKind === 'episodes' ? row.status : row.role;
    }
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const groups = [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => (options.statsBy === 'day' ? a.key.localeCompare(b.key) : b.count - a.count || a.key.localeCompare(b.key)));

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({
        query: options.regex,
        by: options.statsBy,
        total_hits: hits.length,
        groups,
      })}\n`,
    );
    return;
  }

  for (const group of groups) {
    process.stdout.write(`${group.count}\t${group.key}\n`);
  }
  process.stdout.write(`total_hits=${hits.length}\n`);
}

function addCalendarMonthsUtc(year: number, month: number, day: number, deltaMonths: number): Date {
  const zeroBasedMonth = month - 1 + deltaMonths;
  const targetYear = year + Math.floor(zeroBasedMonth / 12);
  const targetMonthIndex = ((zeroBasedMonth % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);
  return new Date(Date.UTC(targetYear, targetMonthIndex, clampedDay));
}

function handleDate(options: ParsedOptions): void {
  if (options.dateSubcommand === 'window') {
    const parsedRef = parseStrictUtcDate(options.dateRef, '--ref');
    const offsetMatch = OFFSET_RE.exec(options.dateOffset);
    if (!offsetMatch) fail(`invalid --offset value: ${options.dateOffset}`);
    const amount = Number(offsetMatch[1]);
    const unit = offsetMatch[2].toLowerCase();

    let targetDate: Date;
    if (unit === 'd') {
      targetDate = new Date(parsedRef.ms + amount * 86_400_000);
    } else if (unit === 'w') {
      targetDate = new Date(parsedRef.ms + amount * 7 * 86_400_000);
    } else {
      targetDate = addCalendarMonthsUtc(parsedRef.year, parsedRef.month, parsedRef.day, amount);
    }

    const target = formatUtcDate(targetDate);
    const start = options.dateRef <= target ? options.dateRef : target;
    const end = options.dateRef <= target ? target : options.dateRef;
    process.stdout.write(`${JSON.stringify({ ref: options.dateRef, target, start, end })}\n`);
    return;
  }

  const fromParsed = parseStrictUtcDate(options.dateFrom, 'from');
  const toParsed = parseStrictUtcDate(options.dateTo, 'to');
  const days = Math.round((toParsed.ms - fromParsed.ms) / 86_400_000);
  const weeks = Number((days / 7).toFixed(2));
  process.stdout.write(`${JSON.stringify({ from: options.dateFrom, to: options.dateTo, days, weeks })}\n`);
}

function handleStatus(episodicDir: string, options: ParsedOptions): void {
  if (options.refresh) {
    runIngest(episodicDir, { rebuild: false, home: options.home, hosts: options.hosts });
  }
  const index = readIndexReadOnly(episodicDir);
  const uningestedSources = options.refresh
    ? countUningestedSources(
        discoverHostSources({
          home: options.home,
          explicitHome: options.home !== undefined,
          hosts: options.hosts,
        }),
        index?.sources ?? {},
      )
    : emitStalenessHintIfNeeded(episodicDir, options, index);

  const projectKeys =
    options.dirExplicit && !options.allProjects ? [resolveProjectKey(options.dir)] : listProjectKeysReadOnly(episodicDir, index);

  type ProjectStatus = {
    projectKey: string;
    turnShards: number;
    episodeShards: number;
    turns: number;
    episodes: number;
    firstDate: string | null;
    lastDate: string | null;
  };

  const projects: ProjectStatus[] = [];
  let totalTurnShards = 0;
  let totalEpisodeShards = 0;
  let totalTurns = 0;
  let totalEpisodes = 0;
  let globalFirstDate: string | null = null;
  let globalLastDate: string | null = null;

  for (const projectKey of projectKeys) {
    const projDir = projectDirPath(episodicDir, projectKey);
    const shards = listShardFiles(projDir, 'all');
    let turnShards = 0;
    let episodeShards = 0;
    let turns = 0;
    let episodes = 0;
    let firstDate: string | null = null;
    let lastDate: string | null = null;

    for (const shardInfo of shards) {
      const rows = readShardRows(projectKey, shardInfo.fileKind, shardInfo.shard, shardInfo.shardFile, shardInfo.fullPath);
      if (shardInfo.fileKind === 'turns') {
        turnShards += 1;
        turns += rows.length;
      } else {
        episodeShards += 1;
        episodes += rows.length;
      }
      for (const row of rows) {
        const day = row.time.slice(0, 10);
        if (!firstDate || day < firstDate) firstDate = day;
        if (!lastDate || day > lastDate) lastDate = day;
      }
    }

    if (turnShards === 0 && episodeShards === 0 && !index?.projects[projectKey]) continue;

    projects.push({ projectKey, turnShards, episodeShards, turns, episodes, firstDate, lastDate });
    totalTurnShards += turnShards;
    totalEpisodeShards += episodeShards;
    totalTurns += turns;
    totalEpisodes += episodes;
    if (firstDate && (!globalFirstDate || firstDate < globalFirstDate)) globalFirstDate = firstDate;
    if (lastDate && (!globalLastDate || lastDate > globalLastDate)) globalLastDate = lastDate;
  }

  const payload = {
    episodicDir,
    indexed: index !== null,
    prunedBefore: index?.prunedBefore ?? null,
    uningestedSources,
    totals: {
      projects: projects.length,
      turnShards: totalTurnShards,
      episodeShards: totalEpisodeShards,
      turns: totalTurns,
      episodes: totalEpisodes,
      firstDate: globalFirstDate,
      lastDate: globalLastDate,
    },
    projects,
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }

  const range = globalFirstDate && globalLastDate ? `${globalFirstDate}..${globalLastDate}` : 'empty';
  process.stdout.write(
    `episodic: projects=${projects.length}, turns=${totalTurns} (${totalTurnShards} shards), episodes=${totalEpisodes} (${totalEpisodeShards} shards), range=${range}, uningested=${uningestedSources}\n`,
  );
  for (const proj of projects) {
    const pRange = proj.firstDate && proj.lastDate ? `${proj.firstDate}..${proj.lastDate}` : 'empty';
    process.stdout.write(
      `  ${proj.projectKey}: turns=${proj.turns} (${proj.turnShards} shards), episodes=${proj.episodes} (${proj.episodeShards} shards), range=${pRange}\n`,
    );
  }
}

function main(): number {
  const parsed = parseArguments(process.argv.slice(2));
  if (typeof parsed === 'number') return parsed;

  if (parsed.command === 'date') {
    handleDate(parsed);
    return 0;
  }

  const episodicDir = resolveEpisodicDir(parsed.episodicDir);
  if (parsed.command === 'ingest') {
    const summary = runIngest(episodicDir, {
      rebuild: parsed.rebuild,
      home: parsed.home,
      hosts: parsed.hosts,
    });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(summary)}\n`);
    } else {
      process.stdout.write(
        `ingest (${summary.mode}): scanned=${summary.filesScanned} updated=${summary.filesUpdated} skipped=${summary.filesSkipped} turns=+${summary.turnsAdded} episodes=+${summary.episodesAdded}\n`,
      );
    }
    return 0;
  }

  if (parsed.command === 'prune') {
    handlePrune(episodicDir, parsed);
    return 0;
  }
  if (parsed.command === 'search') {
    handleSearch(episodicDir, parsed);
    return 0;
  }
  if (parsed.command === 'read') {
    handleRead(episodicDir, parsed);
    return 0;
  }
  if (parsed.command === 'stats') {
    handleStats(episodicDir, parsed);
    return 0;
  }
  handleStatus(episodicDir, parsed);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`mem-log: ${error.message}\n`);
    process.exitCode = error.exitCode;
  } else {
    process.stderr.write(`mem-log: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
