import { fileURLToPath } from 'node:url';
import { sameLocation } from '../../lib/paths.ts';

export interface PreToolUseInput {
  modelName?: unknown;
  toolCall?: {
    name?: unknown;
    args?: Record<string, unknown>;
  };
}

export interface PreToolUseDecision {
  decision: 'allow' | 'deny' | 'ask' | 'force_ask';
  reason?: string;
}

export interface PreToolUseOptions {
  env?: Record<string, string | undefined>;
}

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=(.*)$/u;
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']);

function inferFamily(model: string): string | undefined {
  const lower = model.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === 'google' || lower.includes('gemini') || lower.startsWith('google/')) return 'google';
  if (lower === 'anthropic' || lower.includes('claude') || lower.startsWith('anthropic/') || /\b(?:opus|sonnet|haiku)\b/u.test(lower)) {
    return 'anthropic';
  }
  if (lower === 'openai' || lower.includes('gpt') || lower.includes('codex') || lower.startsWith('openai/') || /\bo[134]\b/u.test(lower)) {
    return 'openai';
  }
  if (lower === 'deepseek' || lower.includes('deepseek')) return 'deepseek';
  if (lower === 'xai' || lower.includes('grok') || lower.startsWith('xai/')) return 'xai';
  return undefined;
}

function defaultHostFamily(host: string | undefined, sessionFamily: string): string | undefined {
  if (host === 'claude') return 'anthropic';
  if (host === 'codex') return 'openai';
  if (host === 'agy') return sessionFamily;
  return undefined;
}

function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = '';
  };

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index];
    const next = command[index + 1];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '$' && next === '(') {
      flush();
      index += 1;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')' || ch === '`') {
      flush();
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flush();
      index += 1;
      continue;
    }
    if (ch === '|' || ch === '&') {
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return segments;
}

function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let hasToken = false;

  for (let index = 0; index < segment.length; index += 1) {
    const ch = segment[index];
    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function unwrapSegment(tokens: string[]): { envVars: Record<string, string>; words: string[] } {
  const envVars: Record<string, string> = {};
  let index = 0;

  while (index < tokens.length) {
    const word = tokens[index];
    const assign = ENV_ASSIGN.exec(word);
    if (assign) {
      const eq = word.indexOf('=');
      envVars[word.slice(0, eq)] = assign[1];
      index += 1;
      continue;
    }
    if (word === 'sudo' || word === 'command' || word === 'nohup') {
      index += 1;
      while (index < tokens.length && tokens[index].startsWith('-')) {
        const flag = tokens[index];
        index += 1;
        if (word === 'sudo' && (flag === '-u' || flag === '-g' || flag === '-C' || flag === '-h')) index += 1;
      }
      continue;
    }
    if (word === 'env') {
      index += 1;
      while (index < tokens.length) {
        const next = tokens[index];
        if (next === '-u' || next === '-C' || next === '-S') {
          index += 2;
          continue;
        }
        if (next.startsWith('-')) {
          index += 1;
          continue;
        }
        const envAssign = ENV_ASSIGN.exec(next);
        if (envAssign) {
          const eq = next.indexOf('=');
          envVars[next.slice(0, eq)] = envAssign[1];
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (word === 'timeout') {
      index += 1;
      while (index < tokens.length && tokens[index].startsWith('-')) {
        const flag = tokens[index];
        index += 1;
        if (flag === '-k' || flag === '-s' || flag === '--kill-after' || flag === '--signal') index += 1;
      }
      if (index < tokens.length) index += 1;
      continue;
    }
    break;
  }

  return { envVars, words: tokens.slice(index) };
}

function flagValue(words: string[], names: readonly string[]): string | undefined {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === '--') break;
    if (names.includes(word)) return words[index + 1];
    for (const name of names) {
      if (word.startsWith(`${name}=`)) return word.slice(name.length + 1);
    }
  }
  return undefined;
}

const SCRIPT_RUNNERS = new Set(['node', 'kitto-node', 'bun', 'deno', 'tsx', 'ts-node', 'npx', 'pnpm', 'yarn']);

function scriptInvocationIndex(words: string[], pattern: RegExp): number {
  if (!words.length) return -1;
  if (pattern.test(words[0])) return 0;
  const bin = words[0].split('/').pop() ?? '';
  if (!SCRIPT_RUNNERS.has(bin)) return -1;
  return words.findIndex((word, index) => index > 0 && pattern.test(word));
}

function checkSameFamilySegment(words: string[], sessionFamily: string): PreToolUseDecision | null {
  const runWorkerIndex = scriptInvocationIndex(words, /(?:^|\/)run-worker\.ts$/u);
  if (runWorkerIndex >= 0) {
    const rest = words.slice(runWorkerIndex + 1);
    if (rest.some((word) => word === '-h' || word === '--help')) return null;
    const host = flagValue(rest, ['--host']);
    const mode = flagValue(rest, ['--mode']) ?? 'read-only';
    if (mode !== 'write') {
      const requestedModel = flagValue(rest, ['--model']);
      const targetFamily = (requestedModel ? inferFamily(requestedModel) : undefined) ?? defaultHostFamily(host, sessionFamily);
      if (targetFamily && targetFamily === sessionFamily) {
        return {
          decision: 'deny',
          reason: `Kitto policy guard: blocked same-family read-only run-worker --host ${host ?? 'unknown'} self-invocation (${sessionFamily}). Pass an explicit cross-family --model or --host.`,
        };
      }
    }
  }

  const reviewDiffIndex = scriptInvocationIndex(words, /(?:^|\/)review-diff\.ts$/u);
  if (reviewDiffIndex >= 0) {
    const rest = words.slice(reviewDiffIndex + 1);
    if (rest.some((word) => word === '-h' || word === '--help' || word === '--dry-run')) return null;
    const host = flagValue(rest, ['--host']);
    const requestedModel = flagValue(rest, ['--model']);
    const targetFamily = (requestedModel ? inferFamily(requestedModel) : undefined) ?? defaultHostFamily(host, sessionFamily);
    if (targetFamily && targetFamily === sessionFamily) {
      return {
        decision: 'deny',
        reason: `Kitto policy guard: blocked same-family review-diff --host ${host ?? 'unknown'} self-invocation (${sessionFamily}). Pass an explicit cross-family --model or --host.`,
      };
    }
  }

  const bin = words.length > 0 ? (words[0].split('/').pop() ?? '') : '';
  if (bin === 'agy') {
    const rest = words.slice(1);
    if (rest.some((word) => word === '-h' || word === '--help')) return null;
    const hasPrint = rest.some((word) => word === '-p' || word === '--print' || word.startsWith('--print=') || word.startsWith('-p='));
    if (!hasPrint) return null;
    const mode = flagValue(rest, ['--mode']);
    if (mode === 'accept-edits' || mode === 'bypass-permissions' || mode === 'write') return null;
    const printPrompt = flagValue(rest, ['-p', '--print']);
    if (printPrompt?.trim().startsWith('/')) return null;
    const requestedModel = flagValue(rest, ['--model', '-m']);
    const targetFamily = (requestedModel ? inferFamily(requestedModel) : undefined) ?? sessionFamily;
    if (targetFamily && targetFamily === sessionFamily) {
      return {
        decision: 'deny',
        reason: `Kitto policy guard: blocked same-family read-only agy CLI self-invocation (${sessionFamily}). Pass an explicit cross-family --model.`,
      };
    }
  }

  if (bin === 'claude') {
    const rest = words.slice(1);
    if (rest.some((word) => word === '-h' || word === '--help')) return null;
    const hasPrint = rest.some((word) => word === '-p' || word === '--print' || word.startsWith('--print=') || word.startsWith('-p='));
    if (!hasPrint) return null;
    const permissionMode = flagValue(rest, ['--permission-mode']);
    if (permissionMode === 'acceptEdits' || permissionMode === 'bypassPermissions') return null;
    const requestedModel = flagValue(rest, ['--model', '-m']);
    const targetFamily = (requestedModel ? inferFamily(requestedModel) : undefined) ?? 'anthropic';
    if (targetFamily && targetFamily === sessionFamily) {
      return {
        decision: 'deny',
        reason: `Kitto policy guard: blocked same-family read-only claude CLI self-invocation (${sessionFamily}). Pass an explicit cross-family --host or --model.`,
      };
    }
  }

  return null;
}

function hasHelpFlag(words: string[]): boolean {
  for (const word of words) {
    if (word === '--') break;
    if (word === '-h' || word === '--help' || word === '--help=true') return true;
  }
  return false;
}

function checkBareGhPrMergeSegment(words: string[]): PreToolUseDecision | null {
  if (!words.length) return null;
  const bin = words[0].split('/').pop() ?? '';
  if (bin !== 'gh') return null;

  let index = 1;
  while (index < words.length && words[index].startsWith('-')) {
    const flag = words[index];
    if (flag === '--') return null;
    if (flag === '-h' || flag === '--help' || flag === '--help=true') return null;
    index += 1;
  }
  if (words[index] !== 'pr') return null;

  index += 1;
  while (index < words.length && words[index].startsWith('-')) {
    const flag = words[index];
    if (flag === '--') return null;
    if (flag === '-h' || flag === '--help' || flag === '--help=true') return null;
    index += 1;
    if (flag === '-R' || flag === '--repo') index += 1;
  }
  if (words[index] !== 'merge') return null;

  const rest = words.slice(index + 1);
  if (hasHelpFlag(rest)) return null;

  for (const word of rest) {
    if (word === '--') break;
    if (word === '--auto' || word.startsWith('--auto=')) {
      return {
        decision: 'deny',
        reason:
          'Kitto policy guard: blocked `gh pr merge --auto` (can bypass downstream workflow_run CI even with `--match-head-commit`). Use the repo safe merge wrapper (e.g. `pnpm pr:merge`) or add the CI-gated `auto-merge` label (`gh pr edit <PR> --add-label auto-merge`).',
      };
    }
  }

  const headCommit = flagValue(rest, ['--match-head-commit']);
  if (headCommit && headCommit.trim().length > 0 && !headCommit.startsWith('-')) return null;

  return {
    decision: 'deny',
    reason:
      'Kitto policy guard: blocked bare `gh pr merge` without `--match-head-commit` (can bypass downstream workflow_run CI on private repos). Prefer adding the CI-gated `auto-merge` label (`gh pr edit <PR> --add-label auto-merge`), a repo safe wrapper (e.g. `pnpm pr:merge`), or pass `--match-head-commit <SHA>` after verifying all required checks.',
  };
}

function isDangerousRmTarget(target: string): boolean {
  const normalized = target.trim();
  return (
    normalized === '/' ||
    normalized === '/*' ||
    normalized === '~' ||
    normalized === '~/' ||
    normalized === '~/*' ||
    normalized === '$HOME' ||
    normalized === '$HOME/' ||
    normalized === '$HOME/*' ||
    normalized === '${HOME}' ||
    normalized === '${HOME}/' ||
    normalized === '${HOME}/*'
  );
}

function checkDestructiveSegment(words: string[]): PreToolUseDecision | null {
  if (!words.length) return null;
  const bin = words[0].split('/').pop() ?? '';

  if (bin === 'git') {
    let index = 1;
    while (index < words.length && words[index].startsWith('-')) {
      const flag = words[index];
      index += 1;
      if (GIT_VALUE_FLAGS.has(flag)) index += 1;
    }
    const sub = words[index];
    const rest = words.slice(index + 1);
    if (sub === 'push') {
      const hasForce = rest.some(
        (arg) =>
          arg === '--force' ||
          arg === '--force-with-lease' ||
          arg.startsWith('--force-with-lease=') ||
          (/^-[a-zA-Z]+$/u.test(arg) && arg.includes('f')) ||
          (arg.startsWith('+') && arg.length > 1),
      );
      if (hasForce) return { decision: 'force_ask', reason: 'Kitto guard: force push requires explicit user confirmation.' };
    } else if (sub === 'reset' && rest.includes('--hard')) {
      return { decision: 'force_ask', reason: 'Kitto guard: git reset --hard requires explicit user confirmation.' };
    } else if (sub === 'clean') {
      const hasForce = rest.some((arg) => arg === '--force' || (/^-[a-zA-Z]+$/u.test(arg) && arg.includes('f')));
      if (hasForce) return { decision: 'force_ask', reason: 'Kitto guard: git clean -f requires explicit user confirmation.' };
    }
  }

  if (bin === 'rm') {
    let recursive = false;
    let force = false;
    let endOfFlags = false;
    const targets: string[] = [];
    for (const arg of words.slice(1)) {
      if (!endOfFlags && arg === '--') {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && arg.startsWith('--')) {
        if (arg === '--recursive') recursive = true;
        if (arg === '--force') force = true;
        continue;
      }
      if (!endOfFlags && arg.startsWith('-') && arg.length > 1) {
        if (arg.includes('r') || arg.includes('R')) recursive = true;
        if (arg.includes('f')) force = true;
        continue;
      }
      targets.push(arg);
    }
    if (recursive && force && targets.some(isDangerousRmTarget)) {
      return { decision: 'force_ask', reason: 'Kitto guard: recursive root/home removal requires explicit user confirmation.' };
    }
  }

  return null;
}

export function evaluatePreToolUse(payload: PreToolUseInput, options: PreToolUseOptions = {}): PreToolUseDecision {
  void options;
  const toolName = typeof payload.toolCall?.name === 'string' ? payload.toolCall.name : '';
  if (toolName !== 'run_command') return { decision: 'allow' };
  const args = payload.toolCall?.args;
  const command = typeof args?.CommandLine === 'string' ? args.CommandLine : '';
  if (!command.trim()) return { decision: 'allow' };

  const sessionModel = typeof payload.modelName === 'string' ? payload.modelName : '';
  const sessionFamily = inferFamily(sessionModel);

  let destructiveDecision: PreToolUseDecision | null = null;
  for (const segment of splitSegments(command)) {
    const tokens = tokenize(segment);
    if (!tokens.length) continue;
    const { words } = unwrapSegment(tokens);
    const blockedMerge = checkBareGhPrMergeSegment(words);
    if (blockedMerge) return blockedMerge;
    if (sessionFamily) {
      const blocked = checkSameFamilySegment(words, sessionFamily);
      if (blocked) return blocked;
    }
    if (!destructiveDecision) {
      destructiveDecision = checkDestructiveSegment(words);
    }
  }

  return destructiveDecision ?? { decision: 'allow' };
}

async function runCli(): Promise<void> {
  process.stdin.setEncoding('utf8');
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let payload: PreToolUseInput = {};
  if (raw.trim()) {
    try {
      payload = JSON.parse(raw) as PreToolUseInput;
    } catch {
      process.stdout.write('{"decision":"allow"}\n');
      return;
    }
  }
  process.stdout.write(`${JSON.stringify(evaluatePreToolUse(payload))}\n`);
}

if (process.argv[1] && sameLocation(process.argv[1], fileURLToPath(import.meta.url))) {
  await runCli();
}
