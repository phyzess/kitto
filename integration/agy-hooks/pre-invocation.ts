import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kittoHome } from '../../lib/kitto-home.ts';
import { sameLocation } from '../../lib/paths.ts';

export interface PreInvocationInput {
  conversationId?: unknown;
  transcriptPath?: unknown;
  invocationNum?: unknown;
}

export interface PreInvocationResult {
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
}

export interface PreInvocationOptions {
  statePath?: string;
}

interface WarnedState {
  schema: 1;
  warned: string[];
}

const CONTEXT_REDLINE_TOKENS = 200_000;
const CHUNK_BYTES = 64 * 1024;
const MAX_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_WARNED_IDS = 200;
const MARKER = '[kitto:context-budget-200k]';

function defaultStatePath(): string {
  return join(kittoHome(), 'agy-hooks-state.json');
}

function loadWarnedIds(path: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<WarnedState>;
    if (parsed?.schema === 1 && Array.isArray(parsed.warned)) {
      return parsed.warned.filter((item): item is string => typeof item === 'string' && item.length > 0);
    }
  } catch {}
  return [];
}

function saveWarnedIds(path: string, ids: string[]): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const trimmed = ids.slice(-MAX_WARNED_IDS);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ schema: 1, warned: trimmed }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch {}
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function findLastPlannerTokens(transcriptPath: string): number | null {
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    if (size <= 0) return null;
    let position = size;
    let scanned = 0;
    let carry = '';
    while (position > 0 && scanned < MAX_SCAN_BYTES) {
      const length = Math.min(CHUNK_BYTES, position, MAX_SCAN_BYTES - scanned);
      const start = position - length;
      const buffer = Buffer.alloc(length);
      const bytesRead = readSync(fd, buffer, 0, length, start);
      if (bytesRead <= 0) break;
      position = start;
      scanned += bytesRead;
      const chunkText = buffer.subarray(0, bytesRead).toString('utf8') + carry;
      const lines = chunkText.split('\n');
      carry = position > 0 ? (lines.shift() ?? '') : '';
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];
        if (!line || line[0] !== '{') continue;
        let row: Record<string, unknown>;
        try {
          row = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (row.type !== 'PLANNER_RESPONSE') continue;
        return num(row.input_tokens) + num(row.cache_read_tokens);
      }
    }
    if (carry && carry[0] === '{') {
      try {
        const row = JSON.parse(carry) as Record<string, unknown>;
        if (row.type === 'PLANNER_RESPONSE') return num(row.input_tokens) + num(row.cache_read_tokens);
      } catch {}
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function evaluatePreInvocation(payload: PreInvocationInput, options: PreInvocationOptions = {}): PreInvocationResult {
  const transcriptPath = typeof payload.transcriptPath === 'string' ? payload.transcriptPath.trim() : '';
  if (!transcriptPath) return {};
  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  const dedupeKey = conversationId || transcriptPath;
  const statePath = options.statePath ?? defaultStatePath();
  const warned = loadWarnedIds(statePath);
  if (warned.includes(dedupeKey)) return {};

  const promptTokens = findLastPlannerTokens(transcriptPath);
  if (promptTokens === null || promptTokens < CONTEXT_REDLINE_TOKENS) return {};

  warned.push(dedupeKey);
  saveWarnedIds(statePath, warned);
  const approxK = Math.round(promptTokens / 1_000);
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: `${MARKER} Prompt context reached ~${approxK}K tokens (200K redline). Wrap up the current step, write a handoff via context-budget/scripts/handoff.ts, and recommend /compact or a fresh session.`,
        },
      },
    ],
  };
}

async function runCli(): Promise<void> {
  process.stdin.setEncoding('utf8');
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let payload: PreInvocationInput = {};
  if (raw.trim()) {
    try {
      payload = JSON.parse(raw) as PreInvocationInput;
    } catch {
      process.stdout.write('{}\n');
      return;
    }
  }
  process.stdout.write(`${JSON.stringify(evaluatePreInvocation(payload))}\n`);
}

if (process.argv[1] && sameLocation(process.argv[1], fileURLToPath(import.meta.url))) {
  await runCli();
}
