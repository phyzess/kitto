import { appendFileSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

type Command = 'add' | 'recall' | 'search';

type ParsedOptions = {
  command: Command;
  context: string;
  insight: string;
  tags: string;
  files: string;
  keyword: string;
  limit: number;
  dir: string;
  json: boolean;
};

type HindsightEntry = {
  timestamp: string;
  context: string;
  insight: string;
  tags: string[];
  file_paths: string[];
};

type ReadResult = {
  entries: unknown[];
  malformed: number;
  missing: boolean;
};

const USAGE = `Usage: hindsight.ts <command> [options]

Commands:
  add --context <text> --insight <text> [--tags <a,b>] [--files <p1,p2>] [--dir <repo>] [--json]
  recall [--limit <n>] [--dir <repo>] [--json]
  search <keyword> [--limit <n>] [--dir <repo>] [--json]

Options:
  -h, --help  Show this help
  --dir       Repository root (default: nearest ancestor containing .git, else current directory)
  --json      Print JSON output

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
  return value === 'add' || value === 'recall' || value === 'search';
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
  let limit = first === 'recall' ? 20 : 10;
  let dir: string | undefined;
  let json = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') return showHelp();
    if (arg === '--json') {
      json = true;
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
      if (value.length === 0) fail('--dir requires a non-empty value');
      dir = resolve(value);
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
    } else if (arg === '--limit') {
      if (first === 'add') fail('--limit is not valid with add');
      limit = parseLimit(nextValue());
    } else if (first === 'search' && !arg.startsWith('-') && keyword.length === 0) {
      keyword = arg;
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }

  if (first === 'add') {
    if (context.trim().length === 0) fail('add requires a non-empty --context');
    if (insight.trim().length === 0) fail('add requires a non-empty --insight');
  }
  if (first === 'search' && keyword.trim().length === 0) fail('search requires a non-empty keyword');

  return { command: first, context, insight, tags, files, keyword, limit, dir: dir ?? findProjectRoot(process.cwd()), json };
}

function parseList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function storePath(dir: string): string {
  return join(dir, '.pi', 'hindsight.jsonl');
}

function addEntry(options: ParsedOptions): void {
  const entry: HindsightEntry = {
    timestamp: new Date().toISOString(),
    context: options.context,
    insight: options.insight,
    tags: parseList(options.tags),
    file_paths: parseList(options.files),
  };
  const file = storePath(options.dir);
  mkdirSync(join(options.dir, '.pi'), { recursive: true });
  let separator = '';
  try {
    const existing = readFileSync(file);
    if (existing.length > 0 && existing[existing.length - 1] !== 0x0a) separator = '\n';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  appendFileSync(file, `${separator}${JSON.stringify(entry)}\n`, 'utf8');
  if (options.json) process.stdout.write(`${JSON.stringify(entry)}\n`);
  else process.stdout.write(`Added hindsight entry for ${JSON.stringify(entry.context)}\n`);
}

function readEntries(file: string): ReadResult {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], malformed: 0, missing: true };
    throw error;
  }

  if (text.startsWith('\uFEFF')) text = text.slice(1);
  const entries: unknown[] = [];
  let malformed = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    try {
      entries.push(JSON.parse(line) as unknown);
    } catch {
      malformed += 1;
    }
  }
  return { entries, malformed, missing: false };
}

function reportMalformed(count: number): void {
  if (count === 0) return;
  const noun = count === 1 ? 'line' : 'lines';
  process.stderr.write(`hindsight: skipped ${count} malformed ${noun}\n`);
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

function recallEntries(options: ParsedOptions): void {
  const result = readEntries(storePath(options.dir));
  reportMalformed(result.malformed);
  if (result.missing) {
    if (options.json) process.stdout.write('[]\n');
    return;
  }
  writeEntries(result.entries.slice(Math.max(0, result.entries.length - options.limit)), options.json);
}

function searchableText(entry: unknown): string[] {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return [];
  const record = entry as Record<string, unknown>;
  const values: string[] = [];
  for (const key of ['context', 'insight'] as const) {
    if (typeof record[key] === 'string') values.push(record[key]);
  }
  for (const key of ['tags', 'file_paths'] as const) {
    if (Array.isArray(record[key])) {
      for (const value of record[key]) {
        if (typeof value === 'string') values.push(value);
      }
    }
  }
  return values;
}

function searchEntries(options: ParsedOptions): void {
  const result = readEntries(storePath(options.dir));
  reportMalformed(result.malformed);
  if (result.missing) {
    if (options.json) process.stdout.write('[]\n');
    return;
  }
  const keyword = options.keyword.toLowerCase();
  const matches = result.entries.filter((entry) => searchableText(entry).some((value) => value.toLowerCase().includes(keyword)));
  writeEntries(matches.slice(Math.max(0, matches.length - options.limit)), options.json);
}

function main(): number {
  const options = parseArguments(process.argv.slice(2));
  if (typeof options === 'number') return options;
  if (options.command === 'add') addEntry(options);
  else if (options.command === 'recall') recallEntries(options);
  else searchEntries(options);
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
