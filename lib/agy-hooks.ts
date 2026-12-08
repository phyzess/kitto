import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { kittoHome } from './kitto-home.ts';
import { get, record, release } from './ownership.ts';
import { stateHome } from './state-homes.ts';
import type { State } from '../types/kitto.d.ts';

type ConfigObject = Record<string, unknown>;

export type AgyHookAction = 'add' | 'update' | 'same' | 'conflict' | 'remove' | 'forget';

export interface AgyHooksPlan {
  path: string;
  name: string;
  action: AgyHookAction;
  reason?: string;
  beforeText: string | null;
  afterText: string | null;
  mode: number;
  changed: boolean;
  nextHash: string | null;
}

export interface AgyHooksOptions {
  home?: string;
  runtime?: string;
  nodePath?: string;
  save?: () => Promise<unknown>;
  log?: (...data: unknown[]) => void;
  warn?: (...data: unknown[]) => void;
}

export const AGY_GUARD_HOOK_NAME = 'kitto-guards';

const defaultRuntime = () => join(kittoHome(), 'runtime');
const isObject = (value: unknown): value is ConfigObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function agyHookFingerprint(entry: unknown): string {
  return createHash('sha256').update(canonicalJson(entry)).digest('hex');
}

function desiredGuardHook(runtime: string, nodePath: string): ConfigObject {
  const preToolCommand = [nodePath, join(runtime, 'integration/agy-hooks/pre-tool-use.mjs')].map(shellQuote).join(' ');
  const preInvCommand = [nodePath, join(runtime, 'integration/agy-hooks/pre-invocation.mjs')].map(shellQuote).join(' ');
  return {
    PreToolUse: [
      {
        matcher: 'run_command',
        hooks: [{ type: 'command', command: preToolCommand, timeout: 5 }],
      },
    ],
    PreInvocation: [{ type: 'command', command: preInvCommand, timeout: 5 }],
  };
}

async function inspectHooksFile(path: string): Promise<{ beforeText: string | null; root: ConfigObject; mode: number }> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { beforeText: null, root: {}, mode: 0o600 };
    }
    throw error;
  }
  if (!info.isFile()) throw new Error(`Antigravity hooks config is not a regular file: ${path}`);
  const beforeText = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = beforeText.trim() === '' ? {} : JSON.parse(beforeText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${(error as Error).message}`);
  }
  if (!isObject(parsed)) throw new Error(`${path} must contain a JSON object.`);
  return { beforeText, root: parsed, mode: info.mode & 0o777 };
}

function formatPlan(plan: AgyHooksPlan): string {
  const detail = plan.reason ? `: ${plan.reason}` : '';
  return `hook ${plan.action}: ${plan.name} (agy)${detail}`;
}

export async function buildAgyHooksPlan(
  state: State,
  {
    home = stateHome(state, 'agyHome'),
    runtime = defaultRuntime(),
    nodePath = state.toolNode?.path || process.execPath,
    remove = false,
  }: { home?: string; runtime?: string; nodePath?: string; remove?: boolean } = {},
): Promise<AgyHooksPlan> {
  const path = join(home, 'hooks.json');
  const { beforeText, root, mode } = await inspectHooksFile(path);
  const ownedEntry = get(state, 'hook', 'agy', AGY_GUARD_HOOK_NAME);
  const recorded = ownedEntry?.status === 'owned' ? ownedEntry.hash : undefined;
  const hasLive = hasOwn(root, AGY_GUARD_HOOK_NAME);
  const liveHash = hasLive ? agyHookFingerprint(root[AGY_GUARD_HOOK_NAME]) : null;
  const nextRoot: ConfigObject = { ...root };

  if (remove) {
    if (!hasLive) {
      return {
        path,
        name: AGY_GUARD_HOOK_NAME,
        action: 'forget',
        beforeText,
        afterText: beforeText,
        mode,
        changed: false,
        nextHash: null,
      };
    }
    if (recorded === undefined || liveHash !== recorded) {
      return {
        path,
        name: AGY_GUARD_HOOK_NAME,
        action: 'conflict',
        reason: 'live hook entry differs from recorded ownership; preserved',
        beforeText,
        afterText: beforeText,
        mode,
        changed: false,
        nextHash: recorded ?? null,
      };
    }
    delete nextRoot[AGY_GUARD_HOOK_NAME];
    const afterText = `${JSON.stringify(nextRoot, null, 2)}\n`;
    return {
      path,
      name: AGY_GUARD_HOOK_NAME,
      action: 'remove',
      beforeText,
      afterText,
      mode,
      changed: afterText !== beforeText,
      nextHash: null,
    };
  }

  const desired = desiredGuardHook(runtime, nodePath);
  const desiredHash = agyHookFingerprint(desired);

  if (!hasLive) {
    nextRoot[AGY_GUARD_HOOK_NAME] = desired;
    const afterText = `${JSON.stringify(nextRoot, null, 2)}\n`;
    return {
      path,
      name: AGY_GUARD_HOOK_NAME,
      action: 'add',
      beforeText,
      afterText,
      mode,
      changed: afterText !== beforeText,
      nextHash: desiredHash,
    };
  }
  if (recorded === undefined) {
    return {
      path,
      name: AGY_GUARD_HOOK_NAME,
      action: 'conflict',
      reason: 'same-name hook entry is not owned by Kitto; preserved',
      beforeText,
      afterText: beforeText,
      mode,
      changed: false,
      nextHash: null,
    };
  }
  if (liveHash === desiredHash) {
    return {
      path,
      name: AGY_GUARD_HOOK_NAME,
      action: 'same',
      beforeText,
      afterText: beforeText,
      mode,
      changed: false,
      nextHash: desiredHash,
    };
  }
  if (liveHash === recorded) {
    nextRoot[AGY_GUARD_HOOK_NAME] = desired;
    const afterText = `${JSON.stringify(nextRoot, null, 2)}\n`;
    return {
      path,
      name: AGY_GUARD_HOOK_NAME,
      action: 'update',
      beforeText,
      afterText,
      mode,
      changed: afterText !== beforeText,
      nextHash: desiredHash,
    };
  }
  return {
    path,
    name: AGY_GUARD_HOOK_NAME,
    action: 'conflict',
    reason: 'live hook entry differs from recorded ownership fingerprint; preserved',
    beforeText,
    afterText: beforeText,
    mode,
    changed: false,
    nextHash: recorded,
  };
}

async function commitAgyHooksPlan(state: State, plan: AgyHooksPlan, save: () => Promise<unknown>): Promise<void> {
  if (plan.changed && plan.afterText !== null) {
    await mkdir(dirname(plan.path), { recursive: true });
    const staging = await mkdtemp(join(dirname(plan.path), '.kitto-agy-hooks-'));
    try {
      const next = join(staging, 'hooks.json');
      await writeFile(next, plan.afterText, { mode: plan.mode });
      const current = await inspectHooksFile(plan.path);
      if (current.beforeText !== plan.beforeText) {
        throw new Error(`Antigravity hooks config changed during sync: ${plan.path}`);
      }
      await rename(next, plan.path);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  const previous = get(state, 'hook', 'agy', plan.name);
  let ownershipChanged = false;
  if (plan.nextHash !== null) {
    if (previous?.status !== 'owned' || previous.hash !== plan.nextHash) {
      record(state, 'hook', 'agy', plan.name, plan.nextHash);
      ownershipChanged = true;
    }
  } else if (previous !== undefined) {
    if (release(state, 'hook', 'agy', plan.name)) ownershipChanged = true;
  }
  if (plan.changed || ownershipChanged) await save();
}

export async function applyAgyHooksPlan(
  state: State,
  plan: AgyHooksPlan,
  { save = async () => {}, log = () => {}, warn = console.warn }: Pick<AgyHooksOptions, 'save' | 'log' | 'warn'> = {},
): Promise<AgyHooksPlan> {
  if (plan.action === 'conflict') warn(formatPlan(plan));
  else log(formatPlan(plan));
  await commitAgyHooksPlan(state, plan, save);
  return plan;
}

export async function planAgyHooks(
  state: State,
  { home = stateHome(state, 'agyHome'), runtime = defaultRuntime(), nodePath, log = console.log }: AgyHooksOptions = {},
): Promise<AgyHooksPlan> {
  const plan = await buildAgyHooksPlan(state, { home, runtime, nodePath });
  log(formatPlan(plan));
  return plan;
}

export async function applyAgyHooks(
  state: State,
  {
    home = stateHome(state, 'agyHome'),
    runtime = defaultRuntime(),
    nodePath,
    plan,
    save = async () => {},
    log = () => {},
    warn = console.warn,
  }: AgyHooksOptions & { plan?: AgyHooksPlan } = {},
): Promise<AgyHooksPlan> {
  const resolved = plan ?? (await buildAgyHooksPlan(state, { home, runtime, nodePath }));
  return applyAgyHooksPlan(state, resolved, { save, log, warn });
}

export async function removeAgyHooks(
  state: State,
  {
    apply = false,
    home = stateHome(state, 'agyHome'),
    runtime = defaultRuntime(),
    nodePath,
    plan,
    save = async () => {},
    log = console.log,
    warn = console.warn,
  }: AgyHooksOptions & { apply?: boolean; plan?: AgyHooksPlan } = {},
): Promise<AgyHooksPlan> {
  const resolved = plan ?? (await buildAgyHooksPlan(state, { home, runtime, nodePath, remove: true }));
  if (apply) return applyAgyHooksPlan(state, resolved, { save, log, warn });
  if (resolved.action === 'conflict') warn(formatPlan(resolved));
  else log(formatPlan(resolved));
  return resolved;
}
