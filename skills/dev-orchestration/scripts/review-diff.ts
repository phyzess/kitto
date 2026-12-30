import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSameFamilyReview } from './family-guard.ts';

type Host = 'pi' | 'codex' | 'agy' | 'claude';
type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

type ParsedOptions = {
  workdir: string;
  base: string;
  head: string;
  host: Host;
  model?: string;
  effort?: Effort;
  callerFamily?: string;
  callerModel?: string;
  maxBytes: number;
  includeAll: boolean;
  excludes: string[];
  promptText?: string;
  promptFile?: string;
  outDir?: string;
  timeout: string;
  dryRun: boolean;
  json: boolean;
  twoDot: boolean;
};

type FilePatch = {
  path: string;
  patch: string;
  bytes: number;
};

type ReviewShardPlan = {
  index: number;
  label: string;
  files: string[];
  bytes: number;
  originalBytes: number;
  truncated: boolean;
};

type ReviewShard = ReviewShardPlan & {
  patch: string;
};

type ReviewPlan = {
  base: string;
  head: string;
  range: string;
  maxBytes: number;
  totalBytes: number;
  includedFiles: string[];
  excludedFiles: string[];
  shards: ReviewShardPlan[];
};

type ShardOutcome = {
  index: number;
  label: string;
  files: string[];
  bytes: number;
  truncated: boolean;
  status: 'success' | 'failed' | 'garbled';
  durationSeconds: number;
  answer: string;
  error?: string;
  outputFile?: string;
};

type WorkerJsonReport = {
  status?: string;
  durationSeconds?: number;
  answer?: string;
  error?: string;
};

const DEFAULT_MAX_BYTES = 90_000;
const MIN_MAX_BYTES = 1_024;
const MAX_DIFF_BUFFER = 64 * 1024 * 1024;
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_EXCLUDE_PATTERNS = [
  '*.test.*',
  '*.spec.*',
  '*.node-test.*',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  '*.gen.ts',
  'routeTree.gen.ts',
];
const GARBLED_TOOL_TAG_PATTERNS: readonly RegExp[] = [
  /<[｜|]{1,2}\s*DSML\s*[｜|]{1,2}/u,
  /<tool_call\b/i,
  /<\/tool_call>/i,
  /<function_calls\b/i,
];
const DEFAULT_REVIEW_PROMPT = [
  'You are an independent cross-family senior engineer reviewing this diff shard.',
  'Focus strictly on correctness, security, data integrity, concurrency, and behavioral regressions. Skip style nitpicks.',
  'Output concisely in Markdown:',
  '- Verdict: PASS or NEEDS_REVISION',
  '- Findings table: severity (P0/P1/P2), file, line/symbol, issue, requiredFix (omit table if none).',
].join('\n');
const NO_TOOLS_GUARD = 'IMPORTANT: You have NO tools available. Reply in plain Markdown ONLY — do NOT emit tool call tags.';

const USAGE = `Usage: review-diff.ts -C <dir> --base <ref> [--head <ref>] --host <pi|codex|agy|claude> [--model <id>] [--effort <level>] [--caller-family <family>] [--caller-model <id>] [--max-bytes <n>] [--exclude <glob>...] [--include-all] [--two-dot] [--prompt <text>|--prompt-file <path>] [--out-dir <dir>] [--timeout <dur>] [--dry-run] [--json]

  -C               git repository working directory
  --base           base git ref (e.g. main, HEAD~1)
  --head           head git ref (default: HEAD)
  --host           reviewer host: pi, codex, agy, or claude
  --model          cross-family reviewer model id
  --effort         reasoning effort (low|medium|high|xhigh|max; defaults to low on pi)
  --caller-family  caller model family (for same-family review guard)
  --caller-model   caller model id (for same-family review guard)
  --max-bytes      maximum UTF-8 bytes per diff shard (default: ${DEFAULT_MAX_BYTES})
  --exclude        additional file glob(s) to exclude (repeatable)
  --include-all    do not apply default test/lockfile/generated exclusions
  --two-dot        diff <base>..<head> instead of <base>...<head>
  --prompt         custom review instructions
  --prompt-file    read custom review instructions from a file
  --out-dir        write per-shard reports and review-summary.md to this directory
  --timeout        per-shard timeout forwarded to run-worker.ts (default: 3m)
  --dry-run        print the sharding plan without invoking any reviewer
  --json           output structured JSON report
  -h, --help       show this help

Exit codes: 0 success (or empty diff / dry-run), 1 shard review failure or garbled output, 2 bad usage, 64 unknown flag.`;

class UsageError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = exitCode;
  }
}

class HelpRequested extends Error {
  constructor() {
    super('help requested');
    this.name = 'HelpRequested';
  }
}

function fail(message: string, code = 2): never {
  throw new UsageError(message, code);
}

function parseArgs(argv: readonly string[]): ParsedOptions {
  let dirValue: string | undefined;
  let base: string | undefined;
  let head = 'HEAD';
  let hostValue: string | undefined;
  let model: string | undefined;
  let effortValue: string | undefined;
  let callerFamily: string | undefined;
  let callerModel: string | undefined;
  let maxBytes = DEFAULT_MAX_BYTES;
  let includeAll = false;
  let twoDot = false;
  const excludes: string[] = [];
  let promptText: string | undefined;
  let promptFile: string | undefined;
  let outDir: string | undefined;
  let timeout = '3m';
  let dryRun = false;
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') throw new HelpRequested();
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--include-all') {
      includeAll = true;
      continue;
    }
    if (arg === '--two-dot') {
      twoDot = true;
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    let value = equals > 0 ? arg.slice(equals + 1) : undefined;
    if (
      name === '-C' ||
      name === '--base' ||
      name === '--head' ||
      name === '--host' ||
      name === '--model' ||
      name === '--effort' ||
      name === '--caller-family' ||
      name === '--caller-model' ||
      name === '--max-bytes' ||
      name === '--exclude' ||
      name === '--prompt' ||
      name === '--prompt-file' ||
      name === '--out-dir' ||
      name === '--timeout'
    ) {
      if (value === undefined) {
        value = argv[index + 1];
        if (value === undefined) fail(`${name} needs a value`);
        index += 1;
      }
      if (value.length === 0) fail(`${name} needs a non-empty value`);
      if (name === '-C') dirValue = value;
      else if (name === '--base') base = value;
      else if (name === '--head') head = value;
      else if (name === '--host') hostValue = value;
      else if (name === '--model') model = value;
      else if (name === '--effort') effortValue = value;
      else if (name === '--caller-family') callerFamily = value;
      else if (name === '--caller-model') callerModel = value;
      else if (name === '--max-bytes') {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < MIN_MAX_BYTES) {
          fail(`--max-bytes must be an integer >= ${MIN_MAX_BYTES}, got ${value}`);
        }
        maxBytes = parsed;
      } else if (name === '--exclude') excludes.push(value);
      else if (name === '--prompt') promptText = value;
      else if (name === '--prompt-file') promptFile = value;
      else if (name === '--out-dir') outDir = resolve(value);
      else timeout = value;
      continue;
    }
    if (arg.startsWith('-')) fail(`unknown flag ${arg}`, 64);
    fail(`unexpected positional argument: ${arg}`);
  }

  if (dirValue === undefined) fail('missing -C <dir>');
  const workdir = resolve(dirValue);
  try {
    if (!statSync(workdir).isDirectory()) fail(`-C is not a directory: ${dirValue}`);
  } catch {
    fail(`cannot access -C directory: ${dirValue}`);
  }
  if (base === undefined) fail('missing --base <ref>');
  if (base.startsWith('-')) fail(`--base must be a git ref, not a flag: ${base}`);
  if (head.startsWith('-')) fail(`--head must be a git ref, not a flag: ${head}`);
  if (hostValue === undefined) fail('missing --host <pi|codex|agy|claude>');
  if (hostValue !== 'pi' && hostValue !== 'codex' && hostValue !== 'agy' && hostValue !== 'claude') {
    fail(`--host must be pi, codex, agy, or claude, got ${hostValue}`);
  }
  let effort: Effort | undefined;
  if (effortValue !== undefined) {
    if (!(EFFORTS as readonly string[]).includes(effortValue)) {
      fail(`--effort must be low|medium|high|xhigh|max, got ${effortValue}`);
    }
    effort = effortValue as Effort;
  }
  if (effort !== undefined && hostValue === 'codex') {
    fail('--effort is only supported with --host pi, agy, or claude');
  }
  if (effort === undefined && hostValue === 'pi') {
    effort = 'low';
  }
  if (promptText !== undefined && promptFile !== undefined) {
    fail('pass either --prompt or --prompt-file, not both');
  }

  return {
    workdir,
    base,
    head,
    host: hostValue,
    model,
    effort,
    callerFamily,
    callerModel,
    maxBytes,
    includeAll,
    excludes,
    promptText,
    promptFile,
    outDir,
    timeout,
    dryRun,
    json,
    twoDot,
  };
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*/gu, '\0DOUBLE\0')
    .replace(/\*/gu, '[^/]*')
    .replace(/\?/gu, '[^/]')
    .replace(/\0DOUBLE\0/gu, '.*');
  return new RegExp(`^(?:.*/)?${escaped}$`, 'u');
}

function shouldExcludePath(filePath: string, patterns: readonly RegExp[]): boolean {
  const normalized = filePath.split('\\').join('/');
  return patterns.some((regex) => regex.test(normalized));
}

function runGit(workdir: string, args: readonly string[]): string {
  const res = spawnSync('git', args, {
    cwd: workdir,
    encoding: 'utf8',
    maxBuffer: MAX_DIFF_BUFFER,
  });
  if (res.error) {
    throw new Error(`git ${args[0] ?? ''} failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderr = (res.stderr ?? '').trim();
    throw new Error(`git ${args.join(' ')} exited ${res.status}${stderr ? `: ${stderr}` : ''}`);
  }
  return res.stdout ?? '';
}

function areaKey(filePath: string): string {
  const parts = filePath.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  if (parts.length === 2) return parts[0];
  return `${parts[0]}/${parts[1]}`;
}

function truncateUtf8(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8');
  if (buf.byteLength <= maxBytes) return input;
  const trailerTemplate = `\n\n[review-diff: truncated ${buf.byteLength} trailing bytes to fit --max-bytes=${maxBytes}]\n`;
  let bodyBudget = Math.max(0, maxBytes - Buffer.byteLength(trailerTemplate, 'utf8'));
  // Back off from UTF-8 continuation bytes so we never split a multi-byte scalar value.
  while (bodyBudget > 0 && (buf[bodyBudget] & 0xc0) === 0x80) {
    bodyBudget -= 1;
  }
  const omitted = buf.byteLength - bodyBudget;
  const trailer = `\n\n[review-diff: truncated ${omitted} trailing bytes to fit --max-bytes=${maxBytes}]\n`;
  return `${buf.subarray(0, bodyBudget).toString('utf8')}${trailer}`;
}

function buildReviewShards(options: ParsedOptions): { plan: ReviewPlan; shards: ReviewShard[] } {
  const range = options.twoDot ? `${options.base}..${options.head}` : `${options.base}...${options.head}`;
  const rawNames = runGit(options.workdir, ['diff', '--no-renames', '--name-only', '-z', range]);
  const allFiles = rawNames
    .split('\0')
    .filter((entry) => entry.length > 0)
    .sort((a, b) => a.localeCompare(b));

  const excludeGlobs = [...(options.includeAll ? [] : DEFAULT_EXCLUDE_PATTERNS), ...options.excludes];
  const excludeRegexes = excludeGlobs.map(globToRegex);

  const includedFiles: string[] = [];
  const excludedFiles: string[] = [];
  for (const filePath of allFiles) {
    if (shouldExcludePath(filePath, excludeRegexes)) excludedFiles.push(filePath);
    else includedFiles.push(filePath);
  }

  const patches: FilePatch[] = [];
  for (const filePath of includedFiles) {
    const patch = runGit(options.workdir, ['--literal-pathspecs', 'diff', '--no-renames', range, '--', filePath]);
    if (!patch) continue;
    patches.push({ path: filePath, patch, bytes: Buffer.byteLength(patch, 'utf8') });
  }

  const byArea = new Map<string, FilePatch[]>();
  for (const entry of patches) {
    const key = areaKey(entry.path);
    const list = byArea.get(key) ?? [];
    list.push(entry);
    byArea.set(key, list);
  }

  const shards: ReviewShard[] = [];
  let currentFiles: string[] = [];
  let currentParts: string[] = [];
  let currentBytes = 0;
  let currentAreas = new Set<string>();

  const flush = () => {
    if (currentFiles.length === 0) return;
    const label = Array.from(currentAreas).slice(0, 3).join(', ');
    shards.push({
      index: shards.length + 1,
      label: currentAreas.size > 3 ? `${label} (+${currentAreas.size - 3})` : label,
      files: currentFiles,
      bytes: currentBytes,
      originalBytes: currentBytes,
      truncated: false,
      patch: currentParts.join(''),
    });
    currentFiles = [];
    currentParts = [];
    currentBytes = 0;
    currentAreas = new Set<string>();
  };

  for (const [area, areaPatches] of [...byArea.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    for (const item of areaPatches) {
      if (item.bytes > options.maxBytes) {
        flush();
        const truncatedPatch = truncateUtf8(item.patch, options.maxBytes);
        shards.push({
          index: shards.length + 1,
          label: `${area} (${item.path})`,
          files: [item.path],
          bytes: Buffer.byteLength(truncatedPatch, 'utf8'),
          originalBytes: item.bytes,
          truncated: true,
          patch: truncatedPatch,
        });
        continue;
      }
      if (currentBytes > 0 && currentBytes + item.bytes > options.maxBytes) {
        flush();
      }
      currentFiles.push(item.path);
      currentParts.push(item.patch);
      currentBytes += item.bytes;
      currentAreas.add(area);
    }
  }
  flush();

  const totalBytes = shards.reduce((sum, shard) => sum + shard.bytes, 0);
  const plan: ReviewPlan = {
    base: options.base,
    head: options.head,
    range,
    maxBytes: options.maxBytes,
    totalBytes,
    includedFiles,
    excludedFiles,
    shards: shards.map(({ patch: _patch, ...meta }) => meta),
  };
  return { plan, shards };
}

function isGarbledReviewOutput(answer: string): boolean {
  const trimmed = answer.trim();
  if (!trimmed) return true;
  if (GARBLED_TOOL_TAG_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    const stripped = trimmed
      .replace(/<[｜|]{1,2}\s*DSML\s*[｜|]{1,2}[\s\S]*$/u, '')
      .replace(/<tool_call\b[\s\S]*$/i, '')
      .replace(/<function_calls\b[\s\S]*$/i, '')
      .trim();
    if (stripped.length < 40) return true;
  }
  return false;
}

function resolveInstructions(options: ParsedOptions): string {
  if (options.promptFile !== undefined) {
    try {
      const content = readFileSync(resolve(options.promptFile), 'utf8').trim();
      if (!content) fail(`prompt file is empty: ${options.promptFile}`);
      return content;
    } catch (error) {
      if (error instanceof UsageError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      fail(`cannot read prompt file ${options.promptFile}: ${message}`);
    }
  }
  return options.promptText?.trim() || DEFAULT_REVIEW_PROMPT;
}

function formatPlanText(plan: ReviewPlan): string {
  const lines = [
    `Review plan (${plan.range}, maxBytes=${plan.maxBytes}): ${plan.shards.length} shard(s), ${plan.includedFiles.length} included, ${plan.excludedFiles.length} excluded, ${plan.totalBytes} bytes`,
  ];
  for (const shard of plan.shards) {
    const trunc = shard.truncated ? ` [TRUNCATED from ${shard.originalBytes}B]` : '';
    lines.push(`  [${shard.index}/${plan.shards.length}] ${shard.label} — ${shard.files.length} file(s), ${shard.bytes}B${trunc}`);
  }
  return `${lines.join('\n')}\n`;
}

function runShards(options: ParsedOptions, plan: ReviewPlan, shards: readonly ReviewShard[]): number {
  const instructions = resolveInstructions(options);
  const runWorkerPath = join(dirname(fileURLToPath(import.meta.url)), 'run-worker.ts');
  const tempRoot = mkdtempSync(join(tmpdir(), 'kitto-review-diff-'));
  const outcomes: ShardOutcome[] = [];

  try {
    if (options.outDir) mkdirSync(options.outDir, { recursive: true });
    for (const shard of shards) {
      const promptPath = join(tempRoot, `shard-${String(shard.index).padStart(2, '0')}.prompt.txt`);
      const header = [
        instructions,
        options.host === 'pi' ? NO_TOOLS_GUARD : '',
        `Shard ${shard.index}/${shards.length} (${shard.label}) — files: ${shard.files.join(', ')}${shard.truncated ? ` [NOTE: single file truncated from ${shard.originalBytes}B to ${shard.bytes}B]` : ''}`,
        '',
        '=== DIFF ===',
        shard.patch,
      ]
        .filter((line, idx) => line !== '' || idx >= 3)
        .join('\n');
      writeFileSync(promptPath, header, 'utf8');

      const workerArgs = [
        runWorkerPath,
        '--host',
        options.host,
        '-C',
        options.workdir,
        '--mode',
        'read-only',
        '--timeout',
        options.timeout,
        '--prompt-file',
        promptPath,
        '--json',
      ];
      if (options.model) workerArgs.push('--model', options.model);
      if (options.effort) workerArgs.push('--effort', options.effort);
      if (options.callerFamily) workerArgs.push('--caller-family', options.callerFamily);
      if (options.callerModel) workerArgs.push('--caller-model', options.callerModel);
      if (options.host === 'pi') workerArgs.push('--no-tools');

      const res = spawnSync(process.execPath, workerArgs, {
        cwd: options.workdir,
        encoding: 'utf8',
        maxBuffer: MAX_DIFF_BUFFER,
      });

      let parsed: WorkerJsonReport | undefined;
      try {
        parsed = JSON.parse((res.stdout ?? '').trim()) as WorkerJsonReport;
      } catch {
        parsed = undefined;
      }

      const answer = parsed?.answer ?? '';
      const durationSeconds = typeof parsed?.durationSeconds === 'number' ? parsed.durationSeconds : 0;
      let status: ShardOutcome['status'];
      let errorMessage: string | undefined;

      if (res.status !== 0 || parsed?.status !== 'success') {
        status = 'failed';
        errorMessage = parsed?.error || (res.stderr ?? '').trim() || `run-worker exited ${res.status ?? 'unknown'}`;
      } else if (isGarbledReviewOutput(answer)) {
        status = 'garbled';
        errorMessage = 'reviewer emitted empty or raw tool-call output under no-tools review';
      } else {
        status = 'success';
      }

      let outputFile: string | undefined;
      if (options.outDir) {
        outputFile = join(options.outDir, `shard-${String(shard.index).padStart(2, '0')}.md`);
        writeFileSync(outputFile, answer || `ERROR: ${errorMessage ?? status}\n`, 'utf8');
      }

      outcomes.push({
        index: shard.index,
        label: shard.label,
        files: shard.files,
        bytes: shard.bytes,
        truncated: shard.truncated,
        status,
        durationSeconds,
        answer,
        ...(errorMessage ? { error: errorMessage } : {}),
        ...(outputFile ? { outputFile } : {}),
      });
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  const allSucceeded = outcomes.every((item) => item.status === 'success');
  const summaryLines: string[] = [
    `# Cross-Family Diff Review (${plan.range})`,
    '',
    `- Host: \`${options.host}\` | Model: \`${options.model ?? 'default'}\` | Shards: ${outcomes.length} | Status: ${allSucceeded ? 'PASS_ALL_SHARDS' : 'INCOMPLETE'}`,
    '',
  ];
  for (const outcome of outcomes) {
    summaryLines.push(
      `## Shard ${outcome.index}/${outcomes.length}: ${outcome.label} (${outcome.status}, ${outcome.bytes}B, ${outcome.durationSeconds.toFixed(2)}s)`,
    );
    summaryLines.push('');
    summaryLines.push(outcome.status === 'success' ? outcome.answer.trim() : `**Error**: ${outcome.error ?? outcome.status}`);
    summaryLines.push('');
  }
  const summaryMarkdown = `${summaryLines.join('\n')}\n`;

  if (options.outDir) {
    writeFileSync(join(options.outDir, 'review-summary.md'), summaryMarkdown, 'utf8');
  }

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({
        status: allSucceeded ? 'success' : 'failed',
        host: options.host,
        model: options.model ?? 'default',
        plan,
        shards: outcomes,
      })}\n`,
    );
  } else {
    process.stdout.write(summaryMarkdown);
  }
  return allSucceeded ? 0 : 1;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (!options.dryRun) {
    const violation = checkSameFamilyReview({
      host: options.host,
      model: options.model,
      callerFamily: options.callerFamily,
      callerModel: options.callerModel,
      toolLabel: 'review-diff',
    });
    if (violation) fail(violation, 2);
  }
  const { plan, shards } = buildReviewShards(options);
  if (options.dryRun) {
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ status: 'dry-run', plan })}\n`);
    } else {
      process.stdout.write(formatPlanText(plan));
    }
    process.exitCode = 0;
    return;
  }
  if (shards.length === 0) {
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ status: 'empty', plan, shards: [] })}\n`);
    } else {
      process.stdout.write(`No reviewable diff shards in ${plan.range} (${plan.excludedFiles.length} excluded).\n`);
    }
    process.exitCode = 0;
    return;
  }
  process.exitCode = runShards(options, plan, shards);
}

try {
  main();
} catch (error) {
  if (error instanceof HelpRequested) {
    process.stdout.write(`${USAGE}\n`);
    process.exitCode = 0;
  } else if (error instanceof UsageError) {
    process.stderr.write(`review-diff: ${error.message}\n`);
    process.exitCode = error.exitCode;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`review-diff: ${message}\n`);
    process.exitCode = 1;
  }
}
