import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { sha256 } from './project-key.ts';
import { detectSecret, redactSecrets } from './secrets.ts';

export const MAX_MICRO_SKILL_RULES = 12;
export const MAX_MICRO_SKILL_CHARS = 80;
export const MAX_DISTILL_MUTATING_OPS = 3;
export const RECOMMENDED_FLAWED_THRESHOLD = 4;

export type MicroSkillsValidationResult = {
  ok: boolean;
  rules: string[];
  errors: string[];
};

export type MicroSkillOp =
  | { op: 'ADD'; rule: string }
  | { op: 'EDIT'; index: number; rule: string }
  | { op: 'DELETE'; index: number }
  | { op: 'NO_CHANGE' };

export type ApplyMicroSkillOpsResult = {
  ok: boolean;
  rules: string[];
  errors: string[];
  appliedCount: number;
};

export type RecallVerdict = 'grounded' | 'flawed';
export type RecallSymptom = 'unsupported_claim' | 'unhandled_truncation' | 'premature_abstention' | 'other';

export type RecallTrace = {
  id: string;
  timestamp: string;
  query: string;
  commands: string[];
  tool_calls: number;
  truncated: boolean;
  verdict: RecallVerdict;
  symptom?: RecallSymptom;
  note?: string;
  distilled?: boolean;
};

export type ReadRecallTracesResult = {
  traces: RecallTrace[];
  malformed: number;
  missing: boolean;
};

export type TracePair = {
  flawed: RecallTrace;
  grounded: RecallTrace | null;
  similarity: number;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isRecallVerdict(value: unknown): value is RecallVerdict {
  return value === 'grounded' || value === 'flawed';
}

export function isRecallSymptom(value: unknown): value is RecallSymptom {
  return value === 'unsupported_claim' || value === 'unhandled_truncation' || value === 'premature_abstention' || value === 'other';
}

export function resolveKittoHome(): string {
  const envHome = process.env.KITTO_HOME;
  if (typeof envHome === 'string' && envHome.trim().length > 0) return resolve(envHome);
  const envXdg = process.env.XDG_DATA_HOME;
  const dataHome = typeof envXdg === 'string' && envXdg.trim().length > 0 ? resolve(envXdg) : join(homedir(), '.local', 'share');
  return resolve(dataHome, 'kitto');
}

export function resolveEpisodicRoot(override?: string): string {
  if (override !== undefined) return resolve(override);
  const envEpisodic = process.env.KITTO_EPISODIC_DIR;
  if (typeof envEpisodic === 'string' && envEpisodic.trim().length > 0) return resolve(envEpisodic);
  return join(resolveKittoHome(), 'episodic');
}

export function resolveVaultDir(vaultFlag: string | undefined, warnPrefix = 'mem-log', options?: { strict?: boolean }): string {
  if (vaultFlag !== undefined) return resolve(vaultFlag);
  const envVault = process.env.KITTO_VAULT_DIR;
  if (typeof envVault === 'string' && envVault.trim().length > 0) return resolve(envVault);
  const envLegacyVault = process.env.KITTO_MEMORY_DIR;
  if (typeof envLegacyVault === 'string' && envLegacyVault.trim().length > 0) {
    process.stderr.write(`${warnPrefix}: KITTO_MEMORY_DIR is deprecated; use KITTO_VAULT_DIR instead\n`);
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

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawState) as unknown;
  } catch (error) {
    if (options?.strict) {
      throw new Error(`failed to parse ${statePath}: ${(error as Error).message}`, { cause: error });
    }
    const fallback = join(kittoHome, 'vault');
    process.stderr.write(`${warnPrefix}: state.json is unparseable (${statePath}); falling back to ${fallback}\n`);
    return fallback;
  }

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

export function hashMicroSkillRules(rules: readonly string[]): string {
  return sha256(rules.join('\n')).slice(0, 16);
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

export function vaultLockDir(vaultDir: string): string {
  const vaultHash = sha256(canonicalPathForLock(vaultDir)).slice(0, 16);
  return join(resolveKittoHome(), 'locks', `hindsight-${vaultHash}.lock`);
}

export function projectMicroSkillsPath(vaultDir: string, projectKey: string): string {
  const trimmed = projectKey.trim();
  if (
    trimmed.length === 0 ||
    trimmed === 'global' ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    throw new Error(`invalid project key for micro-skills: ${projectKey}`);
  }
  return join(vaultDir, 'projects', trimmed, 'micro-skills.md');
}

export function recallTracesPath(episodicDir: string, projectKey: string): string {
  const trimmed = projectKey.trim();
  if (trimmed.length === 0 || trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(`invalid project key for recall traces: ${projectKey}`);
  }
  return join(episodicDir, 'projects', trimmed, 'recall-traces.jsonl');
}

function normalizeRuleKey(ruleText: string): string {
  return ruleText
    .replace(/\s*→\s*/gu, ' → ')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

function normalizeOpRule(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('- ')) return trimmed.slice(2).trim();
  return trimmed;
}

export function validateMicroSkills(markdown: string): MicroSkillsValidationResult {
  const clean = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown;
  const lines = clean.split(/\r?\n/u);
  const rules: string[] = [];
  const errors: string[] = [];
  const seen = new Map<string, number>();

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;

    const secretLabel = detectSecret(line);
    if (secretLabel !== null) {
      errors.push(`line ${lineNum}: detected secret (${secretLabel}); replace with placeholder or remove`);
    }

    if (trimmed.startsWith('#')) continue;

    if (/^\s+-\s/u.test(line)) {
      errors.push(`line ${lineNum}: indented list item not allowed; rules must be top-level single-line "- <trigger> → <action>"`);
      continue;
    }

    if (!line.startsWith('- ')) {
      errors.push(`line ${lineNum}: invalid rule line (expected "- <trigger> → <action>")`);
      continue;
    }

    const ruleText = line.slice(2).trim();
    if (ruleText.length === 0) {
      errors.push(`line ${lineNum}: empty rule item`);
      continue;
    }

    const arrowIndex = ruleText.indexOf('→');
    if (arrowIndex === -1) {
      errors.push(`line ${lineNum}: rule must contain "→" (U+2192) separating trigger and action`);
      continue;
    }

    const trigger = ruleText.slice(0, arrowIndex).trim();
    const action = ruleText.slice(arrowIndex + 1).trim();
    if (trigger.length === 0 || action.length === 0) {
      errors.push(`line ${lineNum}: rule must have non-empty trigger and non-empty action around "→"`);
      continue;
    }

    const codePointLen = [...ruleText].length;
    if (codePointLen > MAX_MICRO_SKILL_CHARS) {
      errors.push(`line ${lineNum}: rule exceeds ${MAX_MICRO_SKILL_CHARS} characters (got ${codePointLen})`);
    }

    const normalized = normalizeRuleKey(ruleText);
    const existingLine = seen.get(normalized);
    if (existingLine !== undefined) {
      errors.push(`line ${lineNum}: duplicate rule (matches line ${existingLine})`);
    } else {
      seen.set(normalized, lineNum);
    }

    rules.push(ruleText);
  }

  if (rules.length > MAX_MICRO_SKILL_RULES) {
    errors.push(`rule count ${rules.length} exceeds maximum of ${MAX_MICRO_SKILL_RULES}`);
  }

  return {
    ok: errors.length === 0,
    rules,
    errors,
  };
}

export function renderMicroSkills(rules: readonly string[], projectKey?: string): string {
  const header = projectKey ? `# Project Micro-Skills (${projectKey})` : '# Project Micro-Skills';
  if (rules.length === 0) return `${header}\n`;
  const body = rules.map((rule) => `- ${rule}`).join('\n');
  return `${header}\n\n${body}\n`;
}

export function parseMicroSkillOps(raw: unknown): { ok: true; ops: MicroSkillOp[] } | { ok: false; errors: string[] } {
  if (!Array.isArray(raw)) {
    return { ok: false, errors: ['ops payload must be a JSON array'] };
  }

  const ops: MicroSkillOp[] = [];
  const errors: string[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainRecord(item) || typeof item.op !== 'string') {
      errors.push(`ops[${i}]: expected object with string "op" field`);
      continue;
    }

    if (item.op === 'NO_CHANGE') {
      ops.push({ op: 'NO_CHANGE' });
      continue;
    }

    if (item.op === 'ADD') {
      if (typeof item.rule !== 'string' || item.rule.trim().length === 0) {
        errors.push(`ops[${i}]: ADD requires a non-empty string "rule"`);
        continue;
      }
      if (/[\r\n]/u.test(item.rule)) {
        errors.push(`ops[${i}]: ADD rule must be single-line`);
        continue;
      }
      ops.push({ op: 'ADD', rule: item.rule });
      continue;
    }

    if (item.op === 'EDIT') {
      if (typeof item.index !== 'number' || !Number.isInteger(item.index) || item.index < 1) {
        errors.push(`ops[${i}]: EDIT requires a 1-based positive integer "index"`);
        continue;
      }
      if (typeof item.rule !== 'string' || item.rule.trim().length === 0) {
        errors.push(`ops[${i}]: EDIT requires a non-empty string "rule"`);
        continue;
      }
      if (/[\r\n]/u.test(item.rule)) {
        errors.push(`ops[${i}]: EDIT rule must be single-line`);
        continue;
      }
      ops.push({ op: 'EDIT', index: item.index, rule: item.rule });
      continue;
    }

    if (item.op === 'DELETE') {
      if (typeof item.index !== 'number' || !Number.isInteger(item.index) || item.index < 1) {
        errors.push(`ops[${i}]: DELETE requires a 1-based positive integer "index"`);
        continue;
      }
      ops.push({ op: 'DELETE', index: item.index });
      continue;
    }

    errors.push(`ops[${i}]: unsupported op "${item.op}" (expected ADD, EDIT, DELETE, or NO_CHANGE)`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, ops };
}

export function applyMicroSkillOps(existingRules: readonly string[], ops: readonly MicroSkillOp[]): ApplyMicroSkillOpsResult {
  const mutatingOps = ops.filter((item) => item.op !== 'NO_CHANGE');
  if (mutatingOps.length > MAX_DISTILL_MUTATING_OPS) {
    return {
      ok: false,
      rules: [...existingRules],
      errors: [`batch contains ${mutatingOps.length} mutating ops; maximum allowed is ${MAX_DISTILL_MUTATING_OPS}`],
      appliedCount: 0,
    };
  }

  const slots: Array<string | null> = [...existingRules];
  const touched = new Set<number>();
  const additions: string[] = [];
  const errors: string[] = [];

  for (let i = 0; i < ops.length; i += 1) {
    const item = ops[i];
    if (item.op === 'NO_CHANGE') continue;

    if (item.op === 'ADD') {
      if (typeof item.rule !== 'string' || /[\r\n]/u.test(item.rule)) {
        errors.push(`ops[${i}]: ADD rule must be a single-line string`);
        continue;
      }
      additions.push(normalizeOpRule(item.rule));
      continue;
    }

    if (item.op === 'EDIT') {
      if (!Number.isInteger(item.index) || item.index < 1 || item.index > existingRules.length) {
        errors.push(`ops[${i}]: EDIT index ${item.index} out of range (1..${existingRules.length})`);
        continue;
      }
      if (touched.has(item.index)) {
        errors.push(`ops[${i}]: multiple ops target rule index ${item.index}`);
        continue;
      }
      if (typeof item.rule !== 'string' || /[\r\n]/u.test(item.rule)) {
        errors.push(`ops[${i}]: EDIT rule must be a single-line string`);
        continue;
      }
      touched.add(item.index);
      slots[item.index - 1] = normalizeOpRule(item.rule);
      continue;
    }

    if (item.op === 'DELETE') {
      if (!Number.isInteger(item.index) || item.index < 1 || item.index > existingRules.length) {
        errors.push(`ops[${i}]: DELETE index ${item.index} out of range (1..${existingRules.length})`);
        continue;
      }
      if (touched.has(item.index)) {
        errors.push(`ops[${i}]: multiple ops target rule index ${item.index}`);
        continue;
      }
      touched.add(item.index);
      slots[item.index - 1] = null;
    }
  }

  if (errors.length > 0) {
    return { ok: false, rules: [...existingRules], errors, appliedCount: 0 };
  }

  const candidateRules = [...slots.filter((rule): rule is string => rule !== null), ...additions];
  const validation = validateMicroSkills(renderMicroSkills(candidateRules));
  if (!validation.ok) {
    return {
      ok: false,
      rules: [...existingRules],
      errors: validation.errors,
      appliedCount: 0,
    };
  }

  return {
    ok: true,
    rules: validation.rules,
    errors: [],
    appliedCount: mutatingOps.length,
  };
}

export function sanitizeTraceForStorage(trace: RecallTrace): RecallTrace {
  const sanitized: RecallTrace = {
    id: trace.id,
    timestamp: trace.timestamp,
    query: redactSecrets(trace.query),
    commands: trace.commands.map((cmd) => redactSecrets(cmd)),
    tool_calls: trace.tool_calls,
    truncated: trace.truncated,
    verdict: trace.verdict,
  };
  if (trace.symptom !== undefined) sanitized.symptom = trace.symptom;
  if (trace.note !== undefined && trace.note.length > 0) sanitized.note = redactSecrets(trace.note);
  if (trace.distilled === true) sanitized.distilled = true;
  return sanitized;
}

export function parseRecallTraceRecord(parsed: unknown): RecallTrace | null {
  if (!isPlainRecord(parsed)) return null;
  if (typeof parsed.id !== 'string' || parsed.id.trim().length === 0) return null;
  if (typeof parsed.timestamp !== 'string' || parsed.timestamp.trim().length === 0) return null;
  if (typeof parsed.query !== 'string') return null;
  if (!Array.isArray(parsed.commands) || !parsed.commands.every((cmd) => typeof cmd === 'string')) return null;
  if (typeof parsed.tool_calls !== 'number' || !Number.isFinite(parsed.tool_calls) || parsed.tool_calls < 0) return null;
  if (typeof parsed.truncated !== 'boolean') return null;
  if (!isRecallVerdict(parsed.verdict)) return null;
  if (parsed.symptom !== undefined && !isRecallSymptom(parsed.symptom)) return null;
  if (parsed.note !== undefined && typeof parsed.note !== 'string') return null;
  if (parsed.distilled !== undefined && typeof parsed.distilled !== 'boolean') return null;

  const trace: RecallTrace = {
    id: parsed.id,
    timestamp: parsed.timestamp,
    query: parsed.query,
    commands: [...parsed.commands],
    tool_calls: parsed.tool_calls,
    truncated: parsed.truncated,
    verdict: parsed.verdict,
  };
  if (parsed.symptom !== undefined) trace.symptom = parsed.symptom;
  if (parsed.note !== undefined) trace.note = parsed.note;
  if (parsed.distilled !== undefined) trace.distilled = parsed.distilled;
  return trace;
}

export function readRecallTraces(filePath: string): ReadRecallTracesResult {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { traces: [], malformed: 0, missing: true };
    throw error;
  }

  const clean = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const traces: RecallTrace[] = [];
  let malformed = 0;

  for (const line of clean.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      const trace = parseRecallTraceRecord(parsed);
      if (trace === null) {
        malformed += 1;
        continue;
      }
      traces.push(trace);
    } catch {
      malformed += 1;
    }
  }

  return { traces, malformed, missing: false };
}

export function countUndistilledFlawedTraces(traces: readonly RecallTrace[]): number {
  let count = 0;
  for (const trace of traces) {
    if (trace.verdict === 'flawed' && trace.distilled !== true) count += 1;
  }
  return count;
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const ALNUM_WORD_RE = /[\p{L}\p{N}]+/gu;

export function tokenizeForJaccard(text: string): Set<string> {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();

  for (const match of lower.matchAll(CJK_CHAR_RE)) {
    tokens.add(match[0]);
  }
  const withoutCjk = lower.replace(CJK_CHAR_RE, ' ');
  for (const match of withoutCjk.matchAll(ALNUM_WORD_RE)) {
    tokens.add(match[0]);
  }
  return tokens;
}

export function jaccardSimilarity(a: string, b: string): number {
  const setA = tokenizeForJaccard(a);
  const setB = tokenizeForJaccard(b);
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function pairFlawedWithGrounded(traces: readonly RecallTrace[]): TracePair[] {
  const flawed = traces.filter((trace) => trace.verdict === 'flawed' && trace.distilled !== true);
  const grounded = traces.filter((trace) => trace.verdict === 'grounded');

  return flawed.map((flawedTrace) => {
    if (grounded.length === 0) {
      return { flawed: flawedTrace, grounded: null, similarity: 0 };
    }

    let best: RecallTrace = grounded[0];
    let bestScore = jaccardSimilarity(flawedTrace.query, grounded[0].query);

    for (let i = 1; i < grounded.length; i += 1) {
      const candidate = grounded[i];
      const score = jaccardSimilarity(flawedTrace.query, candidate.query);
      if (score > bestScore || (score === bestScore && candidate.timestamp >= best.timestamp)) {
        best = candidate;
        bestScore = score;
      }
    }

    return {
      flawed: flawedTrace,
      grounded: best,
      similarity: Number(bestScore.toFixed(4)),
    };
  });
}

export function buildDistillPrompt(projectKey: string, existingRules: readonly string[], pairs: readonly TracePair[]): string {
  const rulesBlock = existingRules.length > 0 ? existingRules.map((rule, index) => `${index + 1}. ${rule}`).join('\n') : '(none)';

  const compactPairs = pairs.map((pair, idx) => ({
    pair: idx + 1,
    jaccard_similarity: pair.similarity,
    flawed: {
      id: pair.flawed.id,
      timestamp: pair.flawed.timestamp,
      query: pair.flawed.query,
      commands: pair.flawed.commands,
      tool_calls: pair.flawed.tool_calls,
      truncated: pair.flawed.truncated,
      ...(pair.flawed.symptom ? { symptom: pair.flawed.symptom } : {}),
      ...(pair.flawed.note ? { note: pair.flawed.note } : {}),
    },
    nearest_grounded: pair.grounded
      ? {
          id: pair.grounded.id,
          timestamp: pair.grounded.timestamp,
          query: pair.grounded.query,
          commands: pair.grounded.commands,
          tool_calls: pair.grounded.tool_calls,
          truncated: pair.grounded.truncated,
          ...(pair.grounded.note ? { note: pair.grounded.note } : {}),
        }
      : null,
  }));

  const rulesHash = hashMicroSkillRules(existingRules);
  const flawedIds = pairs.map((pair) => pair.flawed.id).join(',');

  return [
    `# Project Micro-Skills Distillation (${projectKey})`,
    '',
    `Undistilled flawed traces: ${pairs.length} (recommended batch threshold: ${RECOMMENDED_FLAWED_THRESHOLD}).`,
    `Target file: <vault>/projects/${projectKey}/micro-skills.md (strictly project-bound; never auto-promote to global).`,
    `Current rules_hash: ${rulesHash}`,
    '',
    '## Current Project Micro-Skills (1-based index)',
    rulesBlock,
    '',
    '## Flawed vs. Nearest Grounded Recall Trace Pairs (Jaccard)',
    '```json',
    JSON.stringify(compactPairs, null, 2),
    '```',
    '',
    '## Task & Hard Constraints',
    `Propose at most ${MAX_DISTILL_MUTATING_OPS} atomic JSON operations to refine the project micro-skills above.`,
    'Allowed operations (1-based index references the numbered list above):',
    '- `{"op": "ADD", "rule": "<trigger> → <action>"}`',
    '- `{"op": "EDIT", "index": 1, "rule": "<trigger> → <action>"}`',
    '- `{"op": "DELETE", "index": 1}`',
    '- `{"op": "NO_CHANGE"}`',
    '',
    'Every resulting rule MUST obey:',
    `1. Total rules <= ${MAX_MICRO_SKILL_RULES}.`,
    '2. Single-line `<trigger> → <action>` using Unicode arrow `→` (U+2192) with non-empty trigger and action.',
    `3. Length <= ${MAX_MICRO_SKILL_CHARS} Unicode code points (excluding leading "- ").`,
    '4. Pure retrieval/verification/abstention strategy ONLY — no project facts, parameter values, answers, or secrets.',
    '5. No duplicate rules.',
    '',
    '## Output Format',
    'Return ONLY a JSON array of operations, then review and apply with:',
    '```bash',
    `~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts micro-skills apply --ops '<JSON_ARRAY>' --expect-rules-hash ${rulesHash} --mark-distilled${flawedIds ? ` --distilled-ids '${flawedIds}'` : ''}`,
    '```',
  ].join('\n');
}
