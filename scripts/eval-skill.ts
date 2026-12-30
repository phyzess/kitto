import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameLocation } from '../lib/paths.ts';
import { checkSameFamilyReview, defaultHostFamily, normalizeFamily } from '../skills/dev-orchestration/scripts/family-guard.ts';

export type ArmId = 'A' | 'B' | 'C';
export type ArmRole = 'treatment' | 'baseline' | 'ablation';
export type EvalHost = 'pi' | 'agy' | 'codex' | 'claude';
export type DecisionVerdict = 'SHIP' | 'DROP' | 'INCONCLUSIVE';

export type ParsedEvalOptions = {
  skill: string;
  suiteDir: string;
  arms: ArmId[];
  replicates: number;
  base: string;
  host?: EvalHost;
  model?: string;
  judgeHost?: EvalHost;
  judgeModel?: string;
  noJudge: boolean;
  threshold: number;
  timeout: string;
  dryRun: boolean;
  json: boolean;
  outDir?: string;
  keepTmp: boolean;
};

export type SuiteTask = {
  id: string;
  title: string;
  prompt: string;
  expected?: Record<string, unknown>;
};

export type EvalSuite = {
  name: string;
  version: number;
  description?: string;
  fixtureDir: string;
  probe: string;
  workerMode?: 'read-only' | 'write';
  rubric?: string[];
  tasks: SuiteTask[];
};

export type ResolvedArm = {
  arm: ArmId;
  role: ArmRole;
  status: 'active' | 'skipped';
  source: string;
  skillContent: string | null;
  reason?: string;
};

export type ProbeCheck = {
  id: string;
  passed: boolean;
  points: number;
  maxPoints: number;
  detail: string;
};

export type ProbeResult = {
  score: number;
  maxScore: number;
  verdicts?: string[];
  checks: ProbeCheck[];
};

export type SkillLeakAudit = {
  skillOpened: boolean;
  evidence: string[];
};

export type WorkerRunInput = {
  host: EvalHost;
  model?: string;
  workdir: string;
  mode: 'read-only' | 'write';
  timeout: string;
  prompt: string;
  arm: ArmId;
  replicate: number;
  taskId: string;
  callerFamily?: string;
  noTools?: boolean;
};

export type WorkerRunOutput = {
  status: 'success' | 'failed' | 'timeout' | 'signal' | 'error';
  answer: string;
  durationSeconds: number;
  error?: string;
  rawEvents?: unknown[];
  transcriptText?: string;
};

export type TaskRunRecord = {
  arm: ArmId;
  replicate: number;
  taskId: string;
  status: WorkerRunOutput['status'];
  durationSeconds: number;
  answer: string;
  error?: string;
  skillOpened: boolean;
  leakEvidence: string[];
  probe: ProbeResult | null;
  judgeScore?: number;
  judgeRationale?: string;
  totalScore: number;
  workspaceDir?: string;
};

export type ReplicateSummary = {
  replicate: number;
  status: 'success' | 'incomplete';
  probeScore: number;
  probeMaxScore: number;
  judgeScore?: number;
  totalScore: number;
  skillOpenedCount: number;
  taskCount: number;
  tasks: TaskRunRecord[];
};

export type ArmSummary = {
  arm: ArmId;
  role: ArmRole;
  status: 'evaluated' | 'skipped';
  source: string;
  reason?: string;
  completedReplicates: number;
  failedTaskRuns: number;
  skillOpenedCount: number;
  totalTaskRuns: number;
  skillOpenedRate: number;
  medianProbeScore: number | null;
  medianJudgeScore: number | null;
  medianTotalScore: number | null;
  replicates: ReplicateSummary[];
};

export type ProbeRegression = {
  againstArm: ArmId;
  taskId: string;
  checkId: string;
  armARate: number;
  comparisonRate: number;
};

export type DecisionGateResult = {
  verdict: DecisionVerdict;
  threshold: number;
  deltas: Record<string, number>;
  regressions: ProbeRegression[];
  reasons: string[];
};

export type BlindCandidate = {
  id: string;
  taskId: string;
  answer: string;
};

export type BlindKeyEntry = {
  itemId: string;
  arm: ArmId;
  replicate: number;
  taskId: string;
};

export type BlindBatch = {
  candidates: BlindCandidate[];
  keyMap: Record<string, BlindKeyEntry>;
};

export type JudgeScoreItem = {
  id: string;
  score: number;
  rationale?: string;
};

export type EvalReport = {
  status: 'dry-run' | 'completed';
  skill: string;
  suiteDir: string;
  suiteName: string;
  base: string;
  host?: EvalHost;
  model?: string;
  judge?: {
    enabled: boolean;
    host?: EvalHost;
    model?: string;
    workerFamily?: string;
    judgeFamily?: string;
    status?: 'skipped' | 'success' | 'failed';
    error?: string;
  };
  replicates: number;
  threshold: number;
  warnings: string[];
  arms: ArmSummary[];
  decision: DecisionGateResult;
};

export type GitShowFn = (repoRoot: string, refSpec: string) => { ok: boolean; stdout: string; stderr: string; missingPath?: boolean };
export type GitVerifyRefFn = (repoRoot: string, ref: string) => { ok: boolean; stderr: string };

export type EvalDeps = {
  repoRoot?: string;
  gitShow?: GitShowFn;
  gitVerifyRef?: GitVerifyRefFn;
  runWorker?: (input: WorkerRunInput) => WorkerRunOutput;
  runJudge?: (input: {
    host: EvalHost;
    model?: string;
    callerFamily: string;
    timeout: string;
    task: SuiteTask;
    rubric: string[];
    candidates: BlindCandidate[];
    workdir: string;
  }) => { ok: true; scores: JudgeScoreItem[] } | { ok: false; error: string };
  runProbe?: (input: { probePath: string; task: SuiteTask; answer: string; workspaceDir: string }) => ProbeResult;
  rng?: () => number;
  env?: NodeJS.ProcessEnv;
};

const DEFAULT_REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const ATIME_BACKDATE_MS = 48 * 60 * 60 * 1_000;
const CALLER_FAMILY_ENV_KEYS = [
  'KITTO_CALLER_FAMILY',
  'KITTO_CALLER_MODEL',
  'AGY_MODEL',
  'CLAUDE_MODEL',
  'CODEX_MODEL',
  'DSH_MODEL',
  'PI_MODEL',
];

const USAGE = `Usage: eval-skill.ts --skill <name> [options]

  --skill <name>             target skill under skills/<name>/SKILL.md (required)
  --suite <dir>              benchmark suite directory (default: evals/skills/<name>)
  --arms <A,B,C>             comma-separated arms to evaluate (default: A,B,C)
  --replicates <N>           replicates per arm (default: 3)
  --base <git-ref>           git ref for baseline Arm B (default: main)
  --host <pi|agy|codex|claude> worker host (required unless --dry-run)
  --model <model>            worker model id
  --judge-host <host>        cross-family judge host (defaults to --host)
  --judge-model <model>      cross-family judge model id
  --no-judge                 disable blinded LLM judge (mechanical probe only)
  --threshold <pts>          minimum median point gain over comparison arms for SHIP (default: 2)
  --timeout <dur>            per-worker timeout forwarded to run-worker.ts (default: 5m)
  --dry-run                  validate suite, resolve arms, and print plan without running workers
  --json                     print structured JSON report to stdout
  --out-dir <dir>            write report.json, summary.md, and run outputs to directory
  --keep-tmp                 keep temporary replicate workspaces for inspection
  -h, --help                 show this help

Exit codes: 0 success, 1 runtime error, 2 bad usage or fail-closed policy violation, 64 unknown flag.`;

export class UsageError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = exitCode;
  }
}

export class HelpRequested extends Error {
  constructor() {
    super('help requested');
    this.name = 'HelpRequested';
  }
}

function fail(message: string, code = 2): never {
  throw new UsageError(message, code);
}

function isEvalHost(value: string): value is EvalHost {
  return value === 'pi' || value === 'agy' || value === 'codex' || value === 'claude';
}

function isArmId(value: string): value is ArmId {
  return value === 'A' || value === 'B' || value === 'C';
}

function armRole(arm: ArmId): ArmRole {
  return arm === 'A' ? 'treatment' : arm === 'B' ? 'baseline' : 'ablation';
}

export function parseArgs(argv: readonly string[]): ParsedEvalOptions {
  let skill: string | undefined;
  let suiteDir: string | undefined;
  let armsRaw = 'A,B,C';
  let replicates = 3;
  let base = 'main';
  let host: EvalHost | undefined;
  let model: string | undefined;
  let judgeHost: EvalHost | undefined;
  let judgeModel: string | undefined;
  let noJudge = false;
  let threshold = 2;
  let timeout = '5m';
  let dryRun = false;
  let json = false;
  let outDir: string | undefined;
  let keepTmp = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') throw new HelpRequested();
    if (arg === '--no-judge') {
      noJudge = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--keep-tmp') {
      keepTmp = true;
      continue;
    }

    const equals = arg.indexOf('=');
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    let value = equals > 0 ? arg.slice(equals + 1) : undefined;
    if (
      name === '--skill' ||
      name === '--suite' ||
      name === '--arms' ||
      name === '--replicates' ||
      name === '--base' ||
      name === '--host' ||
      name === '--model' ||
      name === '--judge-host' ||
      name === '--judge-model' ||
      name === '--threshold' ||
      name === '--timeout' ||
      name === '--out-dir'
    ) {
      if (value === undefined) {
        value = argv[index + 1];
        if (value === undefined) fail(`${name} needs a value`);
        index += 1;
      }
      if (value.length === 0) fail(`${name} needs a non-empty value`);

      if (name === '--skill') skill = value;
      else if (name === '--suite') suiteDir = value;
      else if (name === '--arms') armsRaw = value;
      else if (name === '--replicates') {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1) fail(`--replicates must be a positive integer, got ${value}`);
        replicates = parsed;
      } else if (name === '--base') {
        if (value.startsWith('-')) fail(`--base must be a git ref, not a flag: ${value}`);
        base = value;
      } else if (name === '--host') {
        if (!isEvalHost(value)) fail(`--host must be pi, agy, codex, or claude, got ${value}`);
        host = value;
      } else if (name === '--model') model = value;
      else if (name === '--judge-host') {
        if (!isEvalHost(value)) fail(`--judge-host must be pi, agy, codex, or claude, got ${value}`);
        judgeHost = value;
      } else if (name === '--judge-model') judgeModel = value;
      else if (name === '--threshold') {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0) fail(`--threshold must be a finite number >= 0, got ${value}`);
        threshold = parsed;
      } else if (name === '--timeout') {
        if (!/^\d+(?:ms|s|m|h)?$/u.test(value.trim())) fail(`invalid --timeout duration: ${value}`);
        timeout = value.trim();
      } else {
        outDir = resolve(value);
      }
      continue;
    }

    if (arg.startsWith('-')) fail(`unknown flag ${arg}`, 64);
    fail(`unexpected positional argument: ${arg}`);
  }

  if (!skill) fail('missing --skill <name>');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(skill) || skill.includes('..')) {
    fail(`invalid --skill name: ${skill}`);
  }

  const arms: ArmId[] = [];
  for (const part of armsRaw.split(',')) {
    const trimmed = part.trim().toUpperCase();
    if (!trimmed) continue;
    if (!isArmId(trimmed)) fail(`invalid arm "${trimmed}" in --arms (expected subset of A,B,C)`);
    if (!arms.includes(trimmed)) arms.push(trimmed);
  }
  if (arms.length === 0) fail('--arms must specify at least one of A, B, C');

  if (!dryRun && !host) fail('missing --host <pi|agy|codex|claude> (required unless --dry-run)');

  return {
    skill,
    suiteDir: suiteDir ?? join('evals', 'skills', skill),
    arms,
    replicates,
    base,
    host,
    model,
    judgeHost,
    judgeModel,
    noJudge,
    threshold,
    timeout,
    dryRun,
    json,
    outDir,
    keepTmp,
  };
}

export function defaultGitVerifyRef(repoRoot: string, ref: string): { ok: boolean; stderr: string } {
  const res = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER_BYTES,
  });
  return {
    ok: res.status === 0 && !res.error,
    stderr: (res.stderr ?? res.error?.message ?? '').trim(),
  };
}

export function defaultGitShow(repoRoot: string, refSpec: string): { ok: boolean; stdout: string; stderr: string; missingPath?: boolean } {
  const res = spawnSync('git', ['show', refSpec], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER_BYTES,
  });
  const stderr = (res.stderr ?? res.error?.message ?? '').trim();
  const missingPath = !res.error && res.status !== 0 && /(?:does not exist in|exists on disk, but not in|path .* not in)/iu.test(stderr);
  return {
    ok: res.status === 0 && !res.error,
    stdout: res.stdout ?? '',
    stderr,
    missingPath,
  };
}

export function resolveArms(params: {
  repoRoot: string;
  skill: string;
  arms: readonly ArmId[];
  base: string;
  gitShow?: GitShowFn;
  gitVerifyRef?: GitVerifyRefFn;
}): {
  resolved: ResolvedArm[];
  warnings: string[];
} {
  const gitShow = params.gitShow ?? defaultGitShow;
  const gitVerifyRef = params.gitVerifyRef ?? (params.gitShow ? undefined : defaultGitVerifyRef);
  const resolved: ResolvedArm[] = [];
  const warnings: string[] = [];

  for (const arm of params.arms) {
    if (arm === 'A') {
      const skillPath = join(params.repoRoot, 'skills', params.skill, 'SKILL.md');
      if (!existsSync(skillPath)) {
        fail(`target skill file not found for Arm A: skills/${params.skill}/SKILL.md`);
      }
      resolved.push({
        arm: 'A',
        role: 'treatment',
        status: 'active',
        source: `skills/${params.skill}/SKILL.md`,
        skillContent: readFileSync(skillPath, 'utf8'),
      });
    } else if (arm === 'B') {
      if (gitVerifyRef) {
        const verified = gitVerifyRef(params.repoRoot, params.base);
        if (!verified.ok) {
          fail(`invalid --base git ref "${params.base}" for Arm B${verified.stderr ? `: ${verified.stderr}` : ''}`);
        }
      }
      const refSpec = `${params.base}:skills/${params.skill}/SKILL.md`;
      const shown = gitShow(params.repoRoot, refSpec);
      if (!shown.ok || !shown.stdout.trim()) {
        if (!shown.ok && shown.missingPath === false) {
          fail(`git show failed for Arm B (${refSpec}): ${shown.stderr || 'unexpected git error'}`);
        }
        const reason = `skill "${params.skill}" does not exist on base "${params.base}" (${refSpec}); skipping Arm B`;
        warnings.push(reason);
        resolved.push({
          arm: 'B',
          role: 'baseline',
          status: 'skipped',
          source: refSpec,
          skillContent: null,
          reason,
        });
      } else {
        resolved.push({
          arm: 'B',
          role: 'baseline',
          status: 'active',
          source: refSpec,
          skillContent: shown.stdout,
        });
      }
    } else {
      resolved.push({
        arm: 'C',
        role: 'ablation',
        status: 'active',
        source: 'none (zero-skill control)',
        skillContent: null,
      });
    }
  }

  return { resolved, warnings };
}

export function enforceJudgeCrossFamily(params: {
  workerHost: EvalHost;
  workerModel?: string;
  judgeHost: EvalHost;
  judgeModel?: string;
  env?: NodeJS.ProcessEnv;
}): { ok: true; workerFamily: string; judgeFamily: string } | { ok: false; error: string } {
  const workerFamily = normalizeFamily(params.workerModel) ?? defaultHostFamily(params.workerHost, undefined);
  if (!workerFamily) {
    return {
      ok: false,
      error: `fail-closed cross-family judge guard: cannot determine worker model family for --host ${params.workerHost}${params.workerModel ? ` --model ${params.workerModel}` : ''}. Pass an identifiable --model or use --no-judge.`,
    };
  }

  const guardViolation = checkSameFamilyReview({
    host: params.judgeHost,
    model: params.judgeModel,
    callerFamily: workerFamily,
    callerModel: params.workerModel,
    toolLabel: 'eval-skill judge',
    env: {},
  });
  if (guardViolation) {
    return { ok: false, error: guardViolation };
  }

  const judgeFamily = normalizeFamily(params.judgeModel) ?? defaultHostFamily(params.judgeHost, workerFamily);
  if (!judgeFamily) {
    return {
      ok: false,
      error: `fail-closed cross-family judge guard: cannot determine judge model family for --judge-host ${params.judgeHost}${params.judgeModel ? ` --judge-model ${params.judgeModel}` : ''}. Pass an explicit cross-family --judge-model or use --no-judge.`,
    };
  }

  if (judgeFamily === workerFamily) {
    return {
      ok: false,
      error: `blocked same-family eval-skill judge (worker family: ${workerFamily}, judge family: ${judgeFamily}). Use an explicit cross-family --judge-model or --judge-host.`,
    };
  }

  return { ok: true, workerFamily, judgeFamily };
}

function isReadToolName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === 'read' ||
    lower === 'read_file' ||
    lower === 'view_file' ||
    lower === 'open' ||
    lower === 'cat' ||
    lower === 'file_read' ||
    lower.endsWith(':read') ||
    lower.endsWith('_read')
  );
}

function extractStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 5 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      extractStrings(v, out, depth + 1);
    }
  }
}

function pathMatchesTargetSkill(candidatePath: string, skillName: string, skillRelPath?: string): boolean {
  const normalized = candidatePath.split('\\').join('/');
  if (skillRelPath && normalized.includes(skillRelPath)) return true;
  if (new RegExp(`(?:^|/)skills/${skillName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}/SKILL\\.md$`, 'u').test(normalized)) {
    return true;
  }
  if (new RegExp(`(?:^|/)eval-skill/${skillName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}/SKILL\\.md$`, 'u').test(normalized)) {
    return true;
  }
  return /(?:^|\/)SKILL\.md$/u.test(normalized);
}

function inspectEventObject(event: unknown, skillName: string, skillRelPath: string | undefined, evidence: Set<string>): void {
  if (!event || typeof event !== 'object') return;
  const record = event as Record<string, unknown>;
  const toolName =
    typeof record.name === 'string'
      ? record.name
      : typeof record.tool === 'string'
        ? record.tool
        : typeof record.toolName === 'string'
          ? record.toolName
          : undefined;
  const argsContainer = record.input ?? record.arguments ?? record.args ?? record.params;

  if (toolName && isReadToolName(toolName) && argsContainer !== undefined) {
    const strings: string[] = [];
    extractStrings(argsContainer, strings);
    for (const str of strings) {
      if (pathMatchesTargetSkill(str, skillName, skillRelPath)) {
        evidence.add(`event:${toolName}:${str}`);
      }
    }
  }

  for (const key of ['content', 'message', 'toolCalls', 'tool_calls', 'events', 'item']) {
    const nested = record[key];
    if (Array.isArray(nested)) {
      for (const child of nested) inspectEventObject(child, skillName, skillRelPath, evidence);
    } else if (nested && typeof nested === 'object') {
      inspectEventObject(nested, skillName, skillRelPath, evidence);
    }
  }
}

export function auditSkillLeak(params: {
  skillName: string;
  skillRelPath?: string;
  answer: string;
  rawEvents?: readonly unknown[];
  transcriptText?: string;
  atimeDeltaMs?: number;
}): SkillLeakAudit {
  const evidence = new Set<string>();

  if (typeof params.atimeDeltaMs === 'number' && params.atimeDeltaMs > 0) {
    evidence.add(`fs-atime:+${Math.round(params.atimeDeltaMs)}ms`);
  }

  if (Array.isArray(params.rawEvents)) {
    for (const event of params.rawEvents) {
      inspectEventObject(event, params.skillName, params.skillRelPath, evidence);
    }
  }

  const textStreams = [params.transcriptText ?? '', params.answer];
  // Anchored tool-call trace syntax only (rejects negated prose like "did not read eval-skill/.../SKILL.md").
  const toolTraceRe =
    /^\s*(?:\[tool\]\s*|tool:\s*)?(?:read_file|view_file|Read|read)\s*(?:\(\s*["']?([^"')\n]+SKILL\.md)["']?\s*\)|:\s*([^\s\n]+SKILL\.md))/u;

  for (let streamIdx = 0; streamIdx < textStreams.length; streamIdx += 1) {
    const stream = textStreams[streamIdx];
    if (!stream) continue;
    for (const line of stream.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          inspectEventObject(parsed, params.skillName, params.skillRelPath, evidence);
        } catch {
          // Non-JSON line; ignore.
        }
      }
      // Only match anchored tool-trace syntax inside transcriptText (never plain prose answers).
      if (streamIdx === 0) {
        const match = toolTraceRe.exec(line);
        const pathHit = (match?.[1] ?? match?.[2] ?? '').trim();
        if (pathHit && pathMatchesTargetSkill(pathHit, params.skillName, params.skillRelPath)) {
          evidence.add(`transcript:${pathHit}`);
        }
      }
    }
  }

  const list = [...evidence];
  return {
    skillOpened: list.length > 0,
    evidence: list,
  };
}

export function sanitizeForBlinding(answer: string, skillName: string): string {
  const escapedSkill = skillName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return answer
    .replace(new RegExp(`eval-skill/${escapedSkill}/SKILL\\.md`, 'giu'), '[REDACTED_GUIDE]')
    .replace(new RegExp(`skills/${escapedSkill}/SKILL\\.md`, 'giu'), '[REDACTED_GUIDE]')
    .replace(/\bArm\s+[ABC]\b/giu, '[REDACTED_ARM]')
    .replace(/\b(?:treatment|baseline|ablation)\s+arm\b/giu, '[REDACTED_ARM]');
}

export function createBlindBatch<T extends { id: string; arm: ArmId; replicate: number; taskId: string; answer: string }>(
  items: readonly T[],
  skillName: string,
  rng?: () => number,
): BlindBatch {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = rng ? Math.floor(Math.max(0, Math.min(0.999999999, rng())) * (i + 1)) : randomInt(0, i + 1);
    const tmp = shuffled[i];
    shuffled[i] = shuffled[j];
    shuffled[j] = tmp;
  }

  const candidates: BlindCandidate[] = [];
  const keyMap: Record<string, BlindKeyEntry> = {};
  for (let idx = 0; idx < shuffled.length; idx += 1) {
    const blindId = `cand-${idx + 1}`;
    const item = shuffled[idx];
    candidates.push({
      id: blindId,
      taskId: item.taskId,
      answer: sanitizeForBlinding(item.answer, skillName),
    });
    keyMap[blindId] = {
      itemId: item.id,
      arm: item.arm,
      replicate: item.replicate,
      taskId: item.taskId,
    };
  }
  return { candidates, keyMap };
}

export function unblindScores(
  scores: readonly JudgeScoreItem[],
  keyMap: Record<string, BlindKeyEntry>,
): Array<BlindKeyEntry & { blindId: string; score: number; rationale?: string }> {
  const result: Array<BlindKeyEntry & { blindId: string; score: number; rationale?: string }> = [];
  for (const item of scores) {
    const mapped = keyMap[item.id];
    if (!mapped) continue;
    result.push({
      ...mapped,
      blindId: item.id,
      score: item.score,
      ...(item.rationale ? { rationale: item.rationale } : {}),
    });
  }
  return result;
}

export function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function collectCheckPassRates(arm: ArmSummary): Map<string, number> {
  const totals = new Map<string, { passed: number; count: number }>();
  for (const rep of arm.replicates) {
    for (const task of rep.tasks) {
      if (!task.probe) continue;
      for (const check of task.probe.checks) {
        const key = `${task.taskId}::${check.id}`;
        const prev = totals.get(key) ?? { passed: 0, count: 0 };
        prev.count += 1;
        if (check.passed) prev.passed += 1;
        totals.set(key, prev);
      }
    }
  }
  const rates = new Map<string, number>();
  for (const [key, value] of totals) {
    rates.set(key, value.count > 0 ? value.passed / value.count : 0);
  }
  return rates;
}

export function evaluateDecisionGate(params: {
  armResults: readonly ArmSummary[];
  threshold: number;
  judgeFailed?: boolean;
}): DecisionGateResult {
  const evaluated = params.armResults.filter((arm) => arm.status === 'evaluated');
  const armA = evaluated.find((arm) => arm.arm === 'A');
  const comparisons = evaluated.filter((arm) => arm.arm !== 'A');
  const deltas: Record<string, number> = {};
  const regressions: ProbeRegression[] = [];
  const reasons: string[] = [];

  let inconclusive = false;

  if (params.judgeFailed) {
    inconclusive = true;
    reasons.push('Blinded cross-family judge failed or returned invalid scores.');
  }

  if (!armA) {
    inconclusive = true;
    reasons.push('Treatment Arm A was not evaluated.');
  }

  if (comparisons.length === 0) {
    inconclusive = true;
    reasons.push('No comparison arm (B or C) was evaluated against Arm A.');
  }

  for (const arm of evaluated) {
    if (arm.failedTaskRuns > 0 || arm.completedReplicates < arm.replicates.length || arm.replicates.length === 0) {
      inconclusive = true;
      reasons.push(`Arm ${arm.arm} had ${arm.failedTaskRuns} failed/timed-out task run(s).`);
    }
  }

  if (armA && armA.totalTaskRuns > 0 && armA.skillOpenedCount < armA.totalTaskRuns) {
    inconclusive = true;
    reasons.push(
      `Arm A did not open SKILL.md in ${armA.totalTaskRuns - armA.skillOpenedCount}/${armA.totalTaskRuns} task run(s); unread skill cannot claim false credit.`,
    );
  }

  const armC = evaluated.find((arm) => arm.arm === 'C');
  if (armC && armC.skillOpenedCount > 0) {
    inconclusive = true;
    reasons.push(`Arm C (ablation) opened target SKILL.md in ${armC.skillOpenedCount}/${armC.totalTaskRuns} task run(s) (ablation leak).`);
  }

  if (armA && armA.medianTotalScore !== null) {
    const ratesA = collectCheckPassRates(armA);
    for (const comp of comparisons) {
      if (comp.medianTotalScore !== null) {
        const delta = Math.round((armA.medianTotalScore - comp.medianTotalScore) * 1_000) / 1_000;
        deltas[`A-vs-${comp.arm}`] = delta;
      }
      const ratesComp = collectCheckPassRates(comp);
      for (const [compositeKey, compRate] of ratesComp) {
        const aRate = ratesA.get(compositeKey) ?? 0;
        if (aRate < compRate) {
          const splitIdx = compositeKey.indexOf('::');
          regressions.push({
            againstArm: comp.arm,
            taskId: compositeKey.slice(0, splitIdx),
            checkId: compositeKey.slice(splitIdx + 2),
            armARate: Math.round(aRate * 1_000) / 1_000,
            comparisonRate: Math.round(compRate * 1_000) / 1_000,
          });
        }
      }
    }
  }

  if (inconclusive) {
    return { verdict: 'INCONCLUSIVE', threshold: params.threshold, deltas, regressions, reasons };
  }

  if (regressions.length > 0) {
    reasons.push(`Arm A had ${regressions.length} mechanical probe regression(s) against comparison arm(s).`);
    return { verdict: 'DROP', threshold: params.threshold, deltas, regressions, reasons };
  }

  const failedThresholds: string[] = [];
  for (const [pair, delta] of Object.entries(deltas)) {
    if (delta < params.threshold) {
      failedThresholds.push(`${pair} delta ${delta} < threshold ${params.threshold}`);
    }
  }
  if (failedThresholds.length > 0) {
    reasons.push(`Arm A failed minimum gain threshold: ${failedThresholds.join('; ')}.`);
    return { verdict: 'DROP', threshold: params.threshold, deltas, regressions, reasons };
  }

  reasons.push(
    `Arm A achieved zero mechanical probe regressions and beat all evaluated comparison arms by >= ${params.threshold} pts (${Object.entries(
      deltas,
    )
      .map(([pair, delta]) => `${pair}: +${delta}`)
      .join(', ')}).`,
  );
  return { verdict: 'SHIP', threshold: params.threshold, deltas, regressions, reasons };
}

export function loadSuite(suiteDirAbs: string): EvalSuite {
  const suiteJsonPath = join(suiteDirAbs, 'suite.json');
  if (!existsSync(suiteJsonPath)) fail(`suite.json not found in ${suiteDirAbs}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(suiteJsonPath, 'utf8'));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    fail(`invalid suite.json in ${suiteDirAbs}: ${msg}`);
  }
  const suite = parsed as Partial<EvalSuite>;
  if (!suite || typeof suite !== 'object') fail('suite.json root must be an object');
  if (typeof suite.name !== 'string' || !suite.name.trim()) fail('suite.json missing "name"');
  if (typeof suite.fixtureDir !== 'string' || !suite.fixtureDir.trim()) fail('suite.json missing "fixtureDir"');
  if (typeof suite.probe !== 'string' || !suite.probe.trim()) fail('suite.json missing "probe"');
  if (!Array.isArray(suite.tasks) || suite.tasks.length === 0) fail('suite.json must contain a non-empty "tasks" array');
  const seenTaskIds = new Set<string>();
  for (const task of suite.tasks) {
    if (!task || typeof task.id !== 'string' || !task.id.trim() || typeof task.prompt !== 'string' || !task.prompt.trim()) {
      fail('each suite task must have non-empty "id" and "prompt"');
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(task.id) || task.id.includes('..')) {
      fail(`invalid suite task id "${task.id}": must be a safe basename without path separators or ".."`);
    }
    if (seenTaskIds.has(task.id)) {
      fail(`duplicate suite task id "${task.id}"`);
    }
    seenTaskIds.add(task.id);
  }
  const fixtureAbs = resolve(suiteDirAbs, suite.fixtureDir);
  if (!existsSync(fixtureAbs) || !statSync(fixtureAbs).isDirectory()) {
    fail(`suite fixtureDir not found: ${suite.fixtureDir}`);
  }
  const probeAbs = resolve(suiteDirAbs, suite.probe);
  if (!existsSync(probeAbs) || !statSync(probeAbs).isFile()) {
    fail(`suite probe script not found: ${suite.probe}`);
  }
  return {
    name: suite.name,
    version: typeof suite.version === 'number' ? suite.version : 1,
    description: typeof suite.description === 'string' ? suite.description : undefined,
    fixtureDir: suite.fixtureDir,
    probe: suite.probe,
    workerMode: suite.workerMode === 'write' ? 'write' : 'read-only',
    rubric: Array.isArray(suite.rubric) ? suite.rubric.filter((x): x is string => typeof x === 'string') : [],
    tasks: suite.tasks,
  };
}

function listFilesRecursive(dir: string, rootDir = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, rootDir));
    } else {
      out.push(relative(rootDir, full).split('\\').join('/'));
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function buildWorkerPrompt(params: { taskPrompt: string; fixtureFiles: readonly string[]; skillRelPath?: string }): string {
  const lines: string[] = [];
  if (params.skillRelPath) {
    lines.push(
      `Before answering, open and read \`${params.skillRelPath}\` using your file-reading tool and follow its instructions and required output structure strictly.`,
    );
  }
  lines.push('Inspect the relevant repository files in the current working directory to ground your answer in verified facts.');
  if (params.fixtureFiles.length > 0) {
    lines.push(`Repository files: ${params.fixtureFiles.join(', ')}`);
  }
  lines.push('', 'Task:', params.taskPrompt);
  return lines.join('\n');
}

function defaultRunWorker(repoRoot: string, env: NodeJS.ProcessEnv): (input: WorkerRunInput) => WorkerRunOutput {
  const runWorkerPath = join(repoRoot, 'skills', 'dev-orchestration', 'scripts', 'run-worker.ts');
  return (input: WorkerRunInput): WorkerRunOutput => {
    const promptTmp = mkdtempSync(join(tmpdir(), 'kitto-eval-prompt-'));
    try {
      const promptFile = join(promptTmp, 'prompt.txt');
      writeFileSync(promptFile, input.prompt, 'utf8');
      const args = [
        runWorkerPath,
        '--host',
        input.host,
        '-C',
        input.workdir,
        '--mode',
        input.mode,
        '--timeout',
        input.timeout,
        '--prompt-file',
        promptFile,
        '--json',
      ];
      if (input.model) args.push('--model', input.model);
      if (input.callerFamily) args.push('--caller-family', input.callerFamily);
      if (input.noTools && input.host === 'pi' && input.mode === 'read-only') args.push('--no-tools');

      const childEnv: NodeJS.ProcessEnv = { ...env };
      if (!input.callerFamily) {
        for (const key of CALLER_FAMILY_ENV_KEYS) delete childEnv[key];
      }

      const res = spawnSync(process.execPath, args, {
        cwd: input.workdir,
        encoding: 'utf8',
        env: childEnv,
        maxBuffer: MAX_BUFFER_BYTES,
      });

      const stdout = (res.stdout ?? '').trim();
      const stderr = (res.stderr ?? '').trim();
      let parsed:
        | {
            status?: WorkerRunOutput['status'];
            answer?: string;
            durationSeconds?: number;
            error?: string;
            events?: unknown[];
            rawEvents?: unknown[];
            transcript?: string;
            transcriptText?: string;
          }
        | undefined;
      if (stdout) {
        try {
          parsed = JSON.parse(stdout) as typeof parsed;
        } catch {
          parsed = undefined;
        }
      }

      if (parsed && parsed.status) {
        const rawEvents = Array.isArray(parsed.rawEvents) ? parsed.rawEvents : Array.isArray(parsed.events) ? parsed.events : undefined;
        const parsedTranscript =
          typeof parsed.transcriptText === 'string'
            ? parsed.transcriptText
            : typeof parsed.transcript === 'string'
              ? parsed.transcript
              : '';
        const combinedTranscript = [parsedTranscript, stderr].filter(Boolean).join('\n');
        return {
          status: parsed.status,
          answer: typeof parsed.answer === 'string' ? parsed.answer : '',
          durationSeconds: typeof parsed.durationSeconds === 'number' ? parsed.durationSeconds : 0,
          ...(parsed.error ? { error: parsed.error } : {}),
          ...(rawEvents ? { rawEvents } : {}),
          ...(combinedTranscript ? { transcriptText: combinedTranscript } : {}),
        };
      }

      return {
        status: res.error ? 'error' : 'failed',
        answer: '',
        durationSeconds: 0,
        error: stderr || res.error?.message || `run-worker exited ${res.status ?? 'unknown'}`,
        ...(stderr ? { transcriptText: stderr } : {}),
      };
    } finally {
      rmSync(promptTmp, { recursive: true, force: true });
    }
  };
}

function defaultRunProbe(input: { probePath: string; task: SuiteTask; answer: string; workspaceDir: string }): ProbeResult {
  const res = spawnSync(process.execPath, [input.probePath], {
    cwd: input.workspaceDir,
    encoding: 'utf8',
    input: JSON.stringify({
      task: input.task,
      answer: input.answer,
      workspaceDir: input.workspaceDir,
    }),
    maxBuffer: MAX_BUFFER_BYTES,
  });
  if (res.error || res.status !== 0) {
    const detail = (res.stderr ?? res.error?.message ?? `probe exited ${res.status ?? 'unknown'}`).trim();
    throw new Error(`probe failed (${input.probePath}): ${detail}`);
  }
  const parsed = JSON.parse((res.stdout ?? '').trim()) as ProbeResult;
  if (typeof parsed.score !== 'number' || typeof parsed.maxScore !== 'number' || !Array.isArray(parsed.checks)) {
    throw new Error(`probe returned malformed JSON: ${res.stdout}`);
  }
  return parsed;
}

export function parseJudgeJson(raw: string, expectedIds?: ReadonlySet<string>): JudgeScoreItem[] | null {
  const trimmed = raw.trim();
  const candidates = [trimmed];
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  const braceStart = trimmed.indexOf('{');
  const braceEnd = trimmed.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) candidates.push(trimmed.slice(braceStart, braceEnd + 1));

  for (const snippet of candidates) {
    try {
      const parsed = JSON.parse(snippet) as { scores?: unknown };
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.scores)) continue;
      const items: JudgeScoreItem[] = [];
      const seenIds = new Set<string>();
      let valid = true;
      for (const entry of parsed.scores) {
        if (!entry || typeof entry !== 'object') {
          valid = false;
          break;
        }
        const rec = entry as Record<string, unknown>;
        if (
          typeof rec.id !== 'string' ||
          !rec.id.trim() ||
          seenIds.has(rec.id) ||
          (expectedIds && !expectedIds.has(rec.id)) ||
          typeof rec.score !== 'number' ||
          !Number.isFinite(rec.score) ||
          rec.score < 0 ||
          rec.score > 5
        ) {
          valid = false;
          break;
        }
        seenIds.add(rec.id);
        items.push({
          id: rec.id,
          score: rec.score,
          ...(typeof rec.rationale === 'string' ? { rationale: rec.rationale } : {}),
        });
      }
      if (valid && items.length > 0 && (!expectedIds || seenIds.size === expectedIds.size)) return items;
    } catch {
      continue;
    }
  }
  return null;
}

function defaultRunJudge(workerRunner: (input: WorkerRunInput) => WorkerRunOutput): NonNullable<EvalDeps['runJudge']> {
  return (input) => {
    const promptLines = [
      'You are a blinded cross-family evaluation judge. Score each anonymous candidate response from 0 to 5 (integers or halves) strictly on the rubric below.',
      'Return ONLY valid JSON matching: {"scores":[{"id":"cand-1","score":4,"rationale":"concise reason"}]}',
      '',
      'Rubric:',
      ...(input.rubric.length > 0
        ? input.rubric.map((r, i) => `${i + 1}. ${r}`)
        : ['1. Accuracy, grounding, and adherence to constraints.']),
      '',
      `Task: ${input.task.title}`,
      input.task.prompt,
      '',
      'Candidates:',
    ];
    for (const cand of input.candidates) {
      promptLines.push(`=== ${cand.id} ===`, cand.answer, '');
    }

    const res = workerRunner({
      host: input.host,
      model: input.model,
      workdir: input.workdir,
      mode: 'read-only',
      timeout: input.timeout,
      prompt: promptLines.join('\n'),
      arm: 'A',
      replicate: 0,
      taskId: `judge:${input.task.id}`,
      callerFamily: input.callerFamily,
      noTools: input.host === 'pi',
    });
    if (res.status !== 'success') {
      return { ok: false, error: res.error ?? `judge worker status: ${res.status}` };
    }
    const expectedIds = new Set(input.candidates.map((c) => c.id));
    const parsed = parseJudgeJson(res.answer, expectedIds);
    if (!parsed) {
      return { ok: false, error: 'judge returned invalid, out-of-range, duplicate, or incomplete JSON scores' };
    }
    return { ok: true, scores: parsed };
  };
}

export function formatSummaryMarkdown(report: EvalReport): string {
  const lines: string[] = [
    `# Skill Ablation Evaluation: \`${report.skill}\``,
    '',
    `- Status: \`${report.status}\` | Verdict: **${report.decision.verdict}** | Replicates: ${report.replicates} | Threshold: +${report.threshold} pts`,
    `- Suite: \`${report.suiteName}\` | Base: \`${report.base}\` | Host: \`${report.host ?? 'dry-run'}\` | Model: \`${report.model ?? 'default'}\``,
    `- Blinded Judge: ${report.judge?.enabled ? `enabled (${report.judge.host ?? 'default'}/${report.judge.model ?? 'default'}, ${report.judge.judgeFamily ?? '?'} vs ${report.judge.workerFamily ?? '?'})` : 'disabled (--no-judge)'}`,
    '',
    '| Arm | Role | Status | Median Probe | Median Judge | Median Total | Skill Opened | Failed Runs |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const arm of report.arms) {
    const opened = arm.status === 'evaluated' ? `${arm.skillOpenedCount}/${arm.totalTaskRuns}` : '-';
    lines.push(
      `| ${arm.arm} | ${arm.role} | ${arm.status} | ${arm.medianProbeScore ?? '-'} | ${arm.medianJudgeScore ?? '-'} | ${arm.medianTotalScore ?? '-'} | ${opened} | ${arm.failedTaskRuns} |`,
    );
  }

  if (Object.keys(report.decision.deltas).length > 0) {
    lines.push(
      '',
      `**Deltas:** ${Object.entries(report.decision.deltas)
        .map(([k, v]) => `${k}=${v >= 0 ? '+' : ''}${v}`)
        .join(', ')}`,
    );
  }

  if (report.decision.regressions.length > 0) {
    lines.push('', '**Mechanical Probe Regressions:**');
    for (const reg of report.decision.regressions) {
      lines.push(
        `- vs Arm ${reg.againstArm} [${reg.taskId} / ${reg.checkId}]: Arm A=${reg.armARate}, Arm ${reg.againstArm}=${reg.comparisonRate}`,
      );
    }
  }

  if (report.warnings.length > 0) {
    lines.push('', '**Warnings:**');
    for (const warning of report.warnings) lines.push(`- ${warning}`);
  }

  if (report.decision.reasons.length > 0) {
    lines.push('', '**Gate Reasons:**');
    for (const reason of report.decision.reasons) lines.push(`- ${reason}`);
  }

  return `${lines.join('\n')}\n`;
}

export function runEvaluation(options: ParsedEvalOptions, deps: EvalDeps = {}): EvalReport {
  const repoRoot = deps.repoRoot ? resolve(deps.repoRoot) : DEFAULT_REPO_ROOT;
  const env = deps.env ?? process.env;
  const suiteDirAbs = resolve(repoRoot, options.suiteDir);
  const suite = loadSuite(suiteDirAbs);
  const fixtureAbs = resolve(suiteDirAbs, suite.fixtureDir);
  const probeAbs = resolve(suiteDirAbs, suite.probe);
  const fixtureFiles = listFilesRecursive(fixtureAbs);

  const { resolved: resolvedArms, warnings } = resolveArms({
    repoRoot,
    skill: options.skill,
    arms: options.arms,
    base: options.base,
    gitShow: deps.gitShow,
    gitVerifyRef: deps.gitVerifyRef,
  });

  const judgeEnabled = !options.noJudge;
  let judgeMeta: EvalReport['judge'] = { enabled: judgeEnabled, status: 'skipped' };

  if (judgeEnabled && !options.dryRun) {
    const workerHost = options.host!;
    const judgeHost = options.judgeHost ?? workerHost;
    const crossFamily = enforceJudgeCrossFamily({
      workerHost,
      workerModel: options.model,
      judgeHost,
      judgeModel: options.judgeModel,
      env,
    });
    if (!crossFamily.ok) {
      fail(crossFamily.error, 2);
    }
    judgeMeta = {
      enabled: true,
      host: judgeHost,
      model: options.judgeModel,
      workerFamily: crossFamily.workerFamily,
      judgeFamily: crossFamily.judgeFamily,
      status: 'skipped',
    };
  } else if (judgeEnabled && options.dryRun && options.host) {
    const judgeHost = options.judgeHost ?? options.host;
    const crossFamily = enforceJudgeCrossFamily({
      workerHost: options.host,
      workerModel: options.model,
      judgeHost,
      judgeModel: options.judgeModel,
      env,
    });
    if (!crossFamily.ok) {
      fail(crossFamily.error, 2);
    }
    judgeMeta = {
      enabled: true,
      host: judgeHost,
      model: options.judgeModel,
      workerFamily: crossFamily.workerFamily,
      judgeFamily: crossFamily.judgeFamily,
      status: 'skipped',
    };
  }

  if (options.dryRun) {
    const plannedArms: ArmSummary[] = resolvedArms.map((arm) => ({
      arm: arm.arm,
      role: arm.role,
      status: arm.status === 'active' ? 'evaluated' : 'skipped',
      source: arm.source,
      ...(arm.reason ? { reason: arm.reason } : {}),
      completedReplicates: 0,
      failedTaskRuns: 0,
      skillOpenedCount: 0,
      totalTaskRuns: arm.status === 'active' ? options.replicates * suite.tasks.length : 0,
      skillOpenedRate: 0,
      medianProbeScore: null,
      medianJudgeScore: null,
      medianTotalScore: null,
      replicates: [],
    }));

    return {
      status: 'dry-run',
      skill: options.skill,
      suiteDir: options.suiteDir,
      suiteName: suite.name,
      base: options.base,
      host: options.host,
      model: options.model,
      judge: judgeMeta,
      replicates: options.replicates,
      threshold: options.threshold,
      warnings,
      arms: plannedArms,
      decision: {
        verdict: 'INCONCLUSIVE',
        threshold: options.threshold,
        deltas: {},
        regressions: [],
        reasons: ['Dry run only; no workers executed.'],
      },
    };
  }

  const workerHost = options.host!;
  const workerRunner = deps.runWorker ?? defaultRunWorker(repoRoot, env);
  const probeRunner = deps.runProbe ?? defaultRunProbe;
  const judgeRunner = deps.runJudge ?? defaultRunJudge(workerRunner);

  const allTaskRecords = new Map<string, TaskRunRecord>();
  const armTaskMap = new Map<ArmId, Map<number, TaskRunRecord[]>>();

  for (const arm of resolvedArms) {
    if (arm.status !== 'active') continue;
    const repMap = new Map<number, TaskRunRecord[]>();
    armTaskMap.set(arm.arm, repMap);

    for (let replicate = 1; replicate <= options.replicates; replicate += 1) {
      const repTasks: TaskRunRecord[] = [];
      repMap.set(replicate, repTasks);

      for (const task of suite.tasks) {
        const tmpWorkspace = mkdtempSync(join(tmpdir(), `kitto-eval-${options.skill}-${arm.arm}-r${replicate}-`));
        try {
          cpSync(fixtureAbs, tmpWorkspace, { recursive: true });
          let skillRelPath: string | undefined;
          let skillAbsPath: string | undefined;
          let beforeAtimeMs: number | undefined;

          if (arm.skillContent !== null) {
            skillRelPath = `eval-skill/${options.skill}/SKILL.md`;
            skillAbsPath = join(tmpWorkspace, 'eval-skill', options.skill, 'SKILL.md');
            mkdirSync(dirname(skillAbsPath), { recursive: true });
            writeFileSync(skillAbsPath, arm.skillContent, 'utf8');
            const backdated = new Date(Date.now() - ATIME_BACKDATE_MS);
            utimesSync(skillAbsPath, backdated, backdated);
            beforeAtimeMs = statSync(skillAbsPath).atimeMs;
          }

          const prompt = buildWorkerPrompt({
            taskPrompt: task.prompt,
            fixtureFiles,
            skillRelPath,
          });

          const workerRes = workerRunner({
            host: workerHost,
            model: options.model,
            workdir: tmpWorkspace,
            mode: suite.workerMode ?? 'read-only',
            timeout: options.timeout,
            prompt,
            arm: arm.arm,
            replicate,
            taskId: task.id,
          });

          let atimeDeltaMs = 0;
          if (skillAbsPath && beforeAtimeMs !== undefined && existsSync(skillAbsPath)) {
            const afterAtimeMs = statSync(skillAbsPath).atimeMs;
            atimeDeltaMs = Math.max(0, afterAtimeMs - beforeAtimeMs);
          }

          const leakAudit = auditSkillLeak({
            skillName: options.skill,
            skillRelPath,
            answer: workerRes.answer,
            rawEvents: workerRes.rawEvents,
            transcriptText: workerRes.transcriptText,
            atimeDeltaMs,
          });

          let probe: ProbeResult | null = null;
          let runStatus = workerRes.status;
          let runError = workerRes.error;
          if (workerRes.status === 'success') {
            try {
              probe = probeRunner({
                probePath: probeAbs,
                task,
                answer: workerRes.answer,
                workspaceDir: tmpWorkspace,
              });
            } catch (error) {
              runStatus = 'error';
              runError = error instanceof Error ? error.message : String(error);
            }
          }

          const recordKey = `${arm.arm}::${replicate}::${task.id}`;
          const record: TaskRunRecord = {
            arm: arm.arm,
            replicate,
            taskId: task.id,
            status: runStatus,
            durationSeconds: workerRes.durationSeconds,
            answer: workerRes.answer,
            ...(runError ? { error: runError } : {}),
            skillOpened: leakAudit.skillOpened,
            leakEvidence: leakAudit.evidence,
            probe,
            totalScore: probe?.score ?? 0,
            ...(options.keepTmp ? { workspaceDir: tmpWorkspace } : {}),
          };
          repTasks.push(record);
          allTaskRecords.set(recordKey, record);
        } finally {
          if (!options.keepTmp) {
            rmSync(tmpWorkspace, { recursive: true, force: true });
          }
        }
      }
    }
  }

  let judgeFailed = false;
  if (judgeEnabled && judgeMeta.workerFamily) {
    const judgeTmp = mkdtempSync(join(tmpdir(), 'kitto-eval-judge-'));
    try {
      let judgeAllOk = true;
      for (const task of suite.tasks) {
        const taskItems: Array<{ id: string; arm: ArmId; replicate: number; taskId: string; answer: string }> = [];
        for (const [key, rec] of allTaskRecords) {
          if (rec.taskId === task.id && rec.status === 'success') {
            taskItems.push({
              id: key,
              arm: rec.arm,
              replicate: rec.replicate,
              taskId: rec.taskId,
              answer: rec.answer,
            });
          }
        }
        if (taskItems.length === 0) continue;

        const batch = createBlindBatch(taskItems, options.skill, deps.rng);
        const judgeRes = judgeRunner({
          host: judgeMeta.host!,
          model: judgeMeta.model,
          callerFamily: judgeMeta.workerFamily,
          timeout: options.timeout,
          task,
          rubric: suite.rubric ?? [],
          candidates: batch.candidates,
          workdir: judgeTmp,
        });
        if (!judgeRes.ok) {
          judgeAllOk = false;
          judgeFailed = true;
          judgeMeta.status = 'failed';
          judgeMeta.error = judgeRes.error;
          warnings.push(`Blinded judge failed for task "${task.id}": ${judgeRes.error}`);
          break;
        }
        const unblinded = unblindScores(judgeRes.scores, batch.keyMap);
        for (const item of unblinded) {
          const rec = allTaskRecords.get(item.itemId);
          if (!rec) continue;
          rec.judgeScore = item.score;
          if (item.rationale) rec.judgeRationale = item.rationale;
          rec.totalScore = (rec.probe?.score ?? 0) + item.score;
        }
      }
      if (judgeAllOk) judgeMeta.status = 'success';
    } finally {
      rmSync(judgeTmp, { recursive: true, force: true });
    }
  }

  const armSummaries: ArmSummary[] = [];
  for (const arm of resolvedArms) {
    if (arm.status !== 'active') {
      armSummaries.push({
        arm: arm.arm,
        role: arm.role,
        status: 'skipped',
        source: arm.source,
        ...(arm.reason ? { reason: arm.reason } : {}),
        completedReplicates: 0,
        failedTaskRuns: 0,
        skillOpenedCount: 0,
        totalTaskRuns: 0,
        skillOpenedRate: 0,
        medianProbeScore: null,
        medianJudgeScore: null,
        medianTotalScore: null,
        replicates: [],
      });
      continue;
    }

    const repMap = armTaskMap.get(arm.arm) ?? new Map<number, TaskRunRecord[]>();
    const replicates: ReplicateSummary[] = [];
    const probeScores: number[] = [];
    const judgeScores: number[] = [];
    const totalScores: number[] = [];
    let failedTaskRuns = 0;
    let skillOpenedCount = 0;
    let totalTaskRuns = 0;

    for (let replicate = 1; replicate <= options.replicates; replicate += 1) {
      const tasks = repMap.get(replicate) ?? [];
      let repFailed = false;
      let repProbe = 0;
      let repProbeMax = 0;
      let repJudge = 0;
      let repHasJudge = false;
      let repTotal = 0;
      let repOpened = 0;

      for (const t of tasks) {
        totalTaskRuns += 1;
        if (t.skillOpened) {
          skillOpenedCount += 1;
          repOpened += 1;
        }
        if (t.status !== 'success' || !t.probe) {
          repFailed = true;
          failedTaskRuns += 1;
          continue;
        }
        repProbe += t.probe.score;
        repProbeMax += t.probe.maxScore;
        if (typeof t.judgeScore === 'number') {
          repHasJudge = true;
          repJudge += t.judgeScore;
        }
        repTotal += t.totalScore;
      }

      if (!repFailed && tasks.length > 0) {
        probeScores.push(repProbe);
        if (repHasJudge) judgeScores.push(repJudge);
        totalScores.push(repTotal);
      }

      replicates.push({
        replicate,
        status: !repFailed && tasks.length > 0 ? 'success' : 'incomplete',
        probeScore: repProbe,
        probeMaxScore: repProbeMax,
        ...(repHasJudge ? { judgeScore: repJudge } : {}),
        totalScore: repTotal,
        skillOpenedCount: repOpened,
        taskCount: tasks.length,
        tasks,
      });
    }

    armSummaries.push({
      arm: arm.arm,
      role: armRole(arm.arm),
      status: 'evaluated',
      source: arm.source,
      completedReplicates: replicates.filter((r) => r.status === 'success').length,
      failedTaskRuns,
      skillOpenedCount,
      totalTaskRuns,
      skillOpenedRate: totalTaskRuns > 0 ? Math.round((skillOpenedCount / totalTaskRuns) * 1_000) / 1_000 : 0,
      medianProbeScore: probeScores.length > 0 ? computeMedian(probeScores) : null,
      medianJudgeScore: judgeScores.length > 0 ? computeMedian(judgeScores) : null,
      medianTotalScore: totalScores.length > 0 ? computeMedian(totalScores) : null,
      replicates,
    });
  }

  const decision = evaluateDecisionGate({
    armResults: armSummaries,
    threshold: options.threshold,
    judgeFailed,
  });

  const report: EvalReport = {
    status: 'completed',
    skill: options.skill,
    suiteDir: options.suiteDir,
    suiteName: suite.name,
    base: options.base,
    host: workerHost,
    model: options.model,
    judge: judgeMeta,
    replicates: options.replicates,
    threshold: options.threshold,
    warnings,
    arms: armSummaries,
    decision,
  };

  if (options.outDir) {
    mkdirSync(join(options.outDir, 'runs'), { recursive: true });
    writeFileSync(join(options.outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    writeFileSync(join(options.outDir, 'summary.md'), formatSummaryMarkdown(report), 'utf8');
    for (const arm of report.arms) {
      for (const rep of arm.replicates) {
        for (const task of rep.tasks) {
          const runFile = join(options.outDir, 'runs', `${arm.arm}-r${rep.replicate}-${task.taskId}.md`);
          writeFileSync(runFile, task.answer || `ERROR: ${task.error ?? task.status}\n`, 'utf8');
        }
      }
    }
  }

  return report;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const report = runEvaluation(options);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatSummaryMarkdown(report));
  }
  process.exitCode = 0;
}

const isMain = Boolean(process.argv[1]) && sameLocation(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  try {
    main();
  } catch (error) {
    if (error instanceof HelpRequested) {
      process.stdout.write(`${USAGE}\n`);
      process.exitCode = 0;
    } else if (error instanceof UsageError) {
      process.stderr.write(`eval-skill: ${error.message}\n`);
      process.exitCode = error.exitCode;
    } else {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`eval-skill: ${message}\n`);
      process.exitCode = 1;
    }
  }
}
