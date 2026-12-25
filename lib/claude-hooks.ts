import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { kittoHome } from './kitto-home.ts';
import { canonicalHash, hasOwn, isObject, type ConfigObject } from './mcp-common.ts';
import { get, record, release } from './ownership.ts';
import { stateHome } from './state-homes.ts';
import type { State } from '../types/kitto.d.ts';

export type ClaudeHookAction = 'add' | 'update' | 'same' | 'conflict' | 'remove' | 'forget';

export interface ClaudeHooksPlan {
  path: string;
  name: string;
  action: ClaudeHookAction;
  reason?: string;
  beforeText: string | null;
  afterText: string | null;
  mode: number;
  changed: boolean;
  nextHash: string | null;
}

export interface ClaudeHooksOptions {
  home?: string;
  runtime?: string;
  nodePath?: string;
  plan?: ClaudeHooksPlan;
  save?: () => Promise<unknown>;
  log?: (...data: unknown[]) => void;
  warn?: (...data: unknown[]) => void;
}

export const CLAUDE_GUARD_HOOK_NAME = 'kitto-guards';
const HOOK_SCRIPT_MARKER = 'integration/claude-hooks/pre-tool-use.mjs';

const defaultRuntime = () => join(kittoHome(), 'runtime');
const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

export const claudeHookFingerprint = (entry: unknown): string => canonicalHash(entry);

function desiredGuardMatcher(runtime: string, nodePath: string): ConfigObject {
  const preToolCommand = [nodePath, join(runtime, HOOK_SCRIPT_MARKER)].map(shellQuote).join(' ');
  return {
    matcher: 'Bash',
    hooks: [{ type: 'command', command: preToolCommand, timeout: 5 }],
  };
}

function isKittoGuardEntry(entry: unknown): boolean {
  if (!isObject(entry) || !Array.isArray(entry.hooks)) return false;
  return entry.hooks.some((hook) => isObject(hook) && typeof hook.command === 'string' && hook.command.includes(HOOK_SCRIPT_MARKER));
}

async function inspectSettingsFile(path: string): Promise<{ beforeText: string | null; root: ConfigObject; mode: number }> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { beforeText: null, root: {}, mode: 0o600 };
    }
    throw error;
  }
  if (!info.isFile()) throw new Error(`Claude Code settings file is not a regular file: ${path}`);
  const beforeText = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = beforeText.trim() === '' ? {} : JSON.parse(beforeText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${(error as Error).message}`);
  }
  if (!isObject(parsed)) throw new Error(`${path} must contain a JSON object.`);
  if (parsed.hooks !== undefined && !isObject(parsed.hooks)) {
    throw new Error(`${path} hooks field must be a JSON object.`);
  }
  if (isObject(parsed.hooks) && parsed.hooks.PreToolUse !== undefined && !Array.isArray(parsed.hooks.PreToolUse)) {
    throw new Error(`${path} hooks.PreToolUse field must be an array.`);
  }
  return { beforeText, root: parsed, mode: info.mode & 0o777 };
}

export function formatPlan(plan: ClaudeHooksPlan): string {
  const detail = plan.reason ? `: ${plan.reason}` : '';
  return `hook ${plan.action}: ${plan.name} (claude)${detail}`;
}

export async function buildClaudeHooksPlan(
  state: State,
  {
    home = stateHome(state, 'claudeHome'),
    runtime = defaultRuntime(),
    nodePath = state.toolNode?.path || process.execPath,
    remove = false,
  }: { home?: string; runtime?: string; nodePath?: string; remove?: boolean } = {},
): Promise<ClaudeHooksPlan> {
  const path = join(home, 'settings.json');
  const { beforeText, root, mode } = await inspectSettingsFile(path);
  const recorded = get(state, 'hook', 'claude', CLAUDE_GUARD_HOOK_NAME)?.hash;
  const hooksObj: ConfigObject = isObject(root.hooks) ? { ...root.hooks } : {};
  const livePreToolUse: unknown[] = Array.isArray(hooksObj.PreToolUse) ? [...hooksObj.PreToolUse] : [];
  const matchingIndices: number[] = [];
  for (let i = 0; i < livePreToolUse.length; i += 1) {
    if (isKittoGuardEntry(livePreToolUse[i])) matchingIndices.push(i);
  }

  let action: ClaudeHookAction;
  let reason: string | undefined;
  let nextHash: string | null = recorded ?? null;
  let nextPreToolUse: unknown[] = [...livePreToolUse];

  if (matchingIndices.length > 1) {
    action = 'conflict';
    reason = 'multiple Kitto guard hook entries found in hooks.PreToolUse; preserved';
  } else if (remove) {
    if (recorded === undefined) {
      action = 'forget';
      nextHash = null;
    } else if (matchingIndices.length === 0) {
      action = 'forget';
      nextHash = null;
    } else {
      const liveEntry = livePreToolUse[matchingIndices[0]];
      if (claudeHookFingerprint(liveEntry) === recorded) {
        nextPreToolUse.splice(matchingIndices[0], 1);
        action = 'remove';
        nextHash = null;
      } else {
        action = 'conflict';
        reason = 'removed hook has local changes; preserved';
      }
    }
  } else {
    const desired = desiredGuardMatcher(runtime, nodePath);
    const desiredHash = claudeHookFingerprint(desired);
    if (matchingIndices.length === 0) {
      nextPreToolUse.push(desired);
      action = 'add';
      nextHash = desiredHash;
    } else {
      const liveEntry = livePreToolUse[matchingIndices[0]];
      const liveHash = claudeHookFingerprint(liveEntry);
      if (liveHash === desiredHash) {
        action = 'same';
        nextHash = desiredHash;
      } else if (recorded === undefined) {
        action = 'conflict';
        reason = 'existing Kitto guard hook in settings.json is not owned by Kitto; preserved';
        nextHash = null;
      } else if (liveHash === recorded) {
        nextPreToolUse[matchingIndices[0]] = desired;
        action = 'update';
        nextHash = desiredHash;
      } else {
        action = 'conflict';
        reason = 'live hook differs from the recorded ownership fingerprint; preserved';
      }
    }
  }

  const hasMutation = action === 'add' || action === 'update' || action === 'remove';
  let afterText: string | null = beforeText;
  if (hasMutation) {
    const nextHooks: ConfigObject = { ...hooksObj };
    if (nextPreToolUse.length > 0) nextHooks.PreToolUse = nextPreToolUse;
    else delete nextHooks.PreToolUse;
    const nextRoot: ConfigObject = { ...root };
    if (Object.keys(nextHooks).length > 0 || hasOwn(root, 'hooks')) {
      if (Object.keys(nextHooks).length > 0) nextRoot.hooks = nextHooks;
      else delete nextRoot.hooks;
    }
    afterText = `${JSON.stringify(nextRoot, null, 2)}\n`;
  }
  const changed = hasMutation && afterText !== beforeText;
  return { path, name: CLAUDE_GUARD_HOOK_NAME, action, reason, beforeText, afterText, mode, changed, nextHash };
}

async function commitClaudeHooksPlan(state: State, plan: ClaudeHooksPlan, save: () => Promise<unknown>): Promise<void> {
  if (plan.changed && plan.afterText !== null) {
    await mkdir(dirname(plan.path), { recursive: true });
    const staging = await mkdtemp(join(dirname(plan.path), '.kitto-claude-hooks-'));
    try {
      const next = join(staging, 'settings.json');
      await writeFile(next, plan.afterText, { mode: plan.mode });
      const current = await inspectSettingsFile(plan.path);
      if (current.beforeText !== plan.beforeText) {
        throw new Error(`Claude Code settings changed during sync: ${plan.path}. Close Claude Code or re-run \`kitto sync --apply\`.`);
      }
      await rename(next, plan.path);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  const previousHash = get(state, 'hook', 'claude', plan.name)?.hash ?? null;
  let ownershipChanged = false;
  if (plan.nextHash !== null) {
    if (previousHash !== plan.nextHash) ownershipChanged = true;
    record(state, 'hook', 'claude', plan.name, plan.nextHash);
  } else if (release(state, 'hook', 'claude', plan.name)) {
    ownershipChanged = true;
  }
  if (plan.changed || ownershipChanged) await save();
}

export async function planClaudeHooks(
  state: State,
  { home = stateHome(state, 'claudeHome'), runtime = defaultRuntime(), nodePath, log = console.log }: ClaudeHooksOptions = {},
): Promise<ClaudeHooksPlan> {
  const plan = await buildClaudeHooksPlan(state, { home, runtime, nodePath });
  log(formatPlan(plan));
  return plan;
}

export async function applyClaudeHooks(
  state: State,
  {
    home = stateHome(state, 'claudeHome'),
    runtime = defaultRuntime(),
    nodePath,
    plan = undefined,
    save = async () => {},
    log = () => {},
    warn = console.warn,
  }: ClaudeHooksOptions = {},
): Promise<ClaudeHooksPlan> {
  const resolved = plan ?? (await buildClaudeHooksPlan(state, { home, runtime, nodePath }));
  if (resolved.action === 'conflict') warn(formatPlan(resolved));
  else log(formatPlan(resolved));
  await commitClaudeHooksPlan(state, resolved, save);
  return resolved;
}

export async function removeClaudeHooks(
  state: State,
  {
    apply = false,
    home = stateHome(state, 'claudeHome'),
    runtime = defaultRuntime(),
    plan = undefined,
    save = async () => {},
    log = console.log,
    warn = console.warn,
  }: ClaudeHooksOptions & { apply?: boolean } = {},
): Promise<ClaudeHooksPlan> {
  const resolved = plan ?? (await buildClaudeHooksPlan(state, { home, runtime, remove: true }));
  if (resolved.action === 'conflict') warn(formatPlan(resolved));
  else log(formatPlan(resolved));
  if (apply) await commitClaudeHooksPlan(state, resolved, save);
  return resolved;
}
