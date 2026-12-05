import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sourceServers } from './codex-mcp.ts';
import { list, record, release } from './ownership.ts';
import { stateHome } from './state-homes.ts';
import type { ReadSource, SourceServer, Transport } from './codex-mcp.ts';
import type { State } from '../types/kitto.d.ts';

type ConfigObject = Record<string, unknown>;

export type AgyMcpAction = 'add' | 'update' | 'same' | 'skip' | 'conflict' | 'remove' | 'forget';

export interface AgyMcpOperation {
  name: string;
  action: AgyMcpAction;
  hash?: string;
  reason?: string;
}

export interface AgyMcpPlan {
  path: string;
  beforeText: string | null;
  afterText: string | null;
  mode: number;
  changed: boolean;
  operations: AgyMcpOperation[];
  nextOwned: Record<string, string>;
}

export interface AgyMcpOptions {
  home?: string;
  platform?: string;
  readSource?: ReadSource;
  save?: () => Promise<unknown>;
  log?: (...data: unknown[]) => void;
  warn?: (...data: unknown[]) => void;
}

const isObject = (value: unknown): value is ConfigObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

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

export function agyEntryFingerprint(entry: unknown): string {
  return createHash('sha256').update(canonicalJson(entry)).digest('hex');
}

function toAgyEntry(transport: Transport): { skip: string } | { entry: ConfigObject } {
  if (transport.type === 'stdio') {
    return { entry: { command: transport.command, args: [...transport.args] } };
  }
  if (transport.bearerTokenEnvVar) {
    return { skip: 'Authorization header templates are not expanded in Antigravity mcp_config.json' };
  }
  return { entry: { serverUrl: transport.url } };
}

async function inspectConfig(
  path: string,
): Promise<{ beforeText: string | null; root: ConfigObject; servers: ConfigObject; mode: number }> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { beforeText: null, root: {}, servers: {}, mode: 0o600 };
    }
    throw error;
  }
  if (!info.isFile()) throw new Error(`Antigravity MCP config is not a regular file: ${path}`);
  const beforeText = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = beforeText.trim() === '' ? {} : JSON.parse(beforeText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${(error as Error).message}`);
  }
  if (!isObject(parsed) || (parsed.mcpServers !== undefined && !isObject(parsed.mcpServers))) {
    throw new Error(`${path} must contain an mcpServers object.`);
  }
  return {
    beforeText,
    root: parsed,
    servers: isObject(parsed.mcpServers) ? parsed.mcpServers : {},
    mode: info.mode & 0o777,
  };
}

function formatOperation(operation: AgyMcpOperation): string {
  const detail = operation.reason ? `: ${operation.reason}` : '';
  return `mcp ${operation.action}: ${operation.name} (agy)${detail}`;
}

export async function buildAgyMcpPlan(
  state: State,
  servers: SourceServer[],
  { home = stateHome(state, 'agyHome') }: { home?: string } = {},
): Promise<AgyMcpPlan> {
  const path = join(home, 'mcp_config.json');
  const { beforeText, root, servers: liveServers, mode } = await inspectConfig(path);
  const owned = Object.fromEntries(list(state, 'mcp', 'agy', 'owned').map((entry): [string, string] => [entry.name, entry.hash]));
  const nextServers: ConfigObject = { ...liveServers };
  const nextOwned: Record<string, string> = {};
  const operations: AgyMcpOperation[] = [];
  const seen = new Set<string>();

  for (const server of servers) {
    seen.add(server.name);
    if (server.skip !== undefined) {
      if (hasOwn(owned, server.name)) nextOwned[server.name] = owned[server.name];
      operations.push({ name: server.name, action: 'skip', reason: server.skip });
      continue;
    }
    const mapped = toAgyEntry(server.transport);
    if ('skip' in mapped) {
      if (hasOwn(owned, server.name)) nextOwned[server.name] = owned[server.name];
      operations.push({ name: server.name, action: 'skip', reason: mapped.skip });
      continue;
    }
    const desired = mapped.entry;
    const desiredHash = agyEntryFingerprint(desired);
    const hasLive = hasOwn(liveServers, server.name);
    const liveEntry = hasLive ? liveServers[server.name] : undefined;
    const liveHash = isObject(liveEntry) ? agyEntryFingerprint(liveEntry) : null;
    const recorded = hasOwn(owned, server.name) ? owned[server.name] : undefined;

    if (!hasLive) {
      nextServers[server.name] = desired;
      nextOwned[server.name] = desiredHash;
      operations.push({ name: server.name, action: 'add', hash: desiredHash });
      continue;
    }
    if (recorded === undefined) {
      operations.push({
        name: server.name,
        action: 'conflict',
        reason: 'same-name MCP server is not owned by Kitto; preserved',
      });
      continue;
    }
    if (liveHash === desiredHash) {
      nextOwned[server.name] = desiredHash;
      operations.push({ name: server.name, action: 'same', hash: desiredHash });
      continue;
    }
    if (liveHash === recorded) {
      nextServers[server.name] = desired;
      nextOwned[server.name] = desiredHash;
      operations.push({ name: server.name, action: 'update', hash: desiredHash });
      continue;
    }
    nextOwned[server.name] = recorded;
    operations.push({
      name: server.name,
      action: 'conflict',
      reason: 'live server differs from the recorded ownership fingerprint; preserved',
    });
  }

  for (const [name, recorded] of Object.entries(owned)) {
    if (seen.has(name)) continue;
    if (!hasOwn(liveServers, name)) {
      operations.push({ name, action: 'forget' });
      continue;
    }
    const liveEntry = liveServers[name];
    if (isObject(liveEntry) && agyEntryFingerprint(liveEntry) === recorded) {
      delete nextServers[name];
      operations.push({ name, action: 'remove' });
      continue;
    }
    nextOwned[name] = recorded;
    operations.push({
      name,
      action: 'conflict',
      reason: 'removed server has local changes; preserved',
    });
  }

  const nextRoot: ConfigObject = { ...root, mcpServers: nextServers };
  const wouldBeEmptyNewFile = beforeText === null && Object.keys(nextServers).length === 0;
  const afterText = wouldBeEmptyNewFile ? null : `${JSON.stringify(nextRoot, null, 2)}\n`;
  const changed = afterText !== beforeText;
  return { path, beforeText, afterText, mode, changed, operations, nextOwned };
}

async function commitAgyMcpPlan(state: State, plan: AgyMcpPlan, save: () => Promise<unknown>): Promise<void> {
  if (plan.changed && plan.afterText !== null) {
    await mkdir(dirname(plan.path), { recursive: true });
    const staging = await mkdtemp(join(dirname(plan.path), '.kitto-agy-mcp-'));
    try {
      const next = join(staging, 'mcp_config.json');
      await writeFile(next, plan.afterText, { mode: plan.mode });
      const current = await inspectConfig(plan.path);
      if (current.beforeText !== plan.beforeText) {
        throw new Error(`Antigravity MCP config changed during sync: ${plan.path}`);
      }
      await rename(next, plan.path);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  const previous = new Set(list(state, 'mcp', 'agy').map((entry) => entry.name));
  let ownershipChanged = false;
  for (const [name, hash] of Object.entries(plan.nextOwned)) {
    if (list(state, 'mcp', 'agy', 'owned').find((entry) => entry.name === name)?.hash !== hash) ownershipChanged = true;
    record(state, 'mcp', 'agy', name, hash);
    previous.delete(name);
  }
  for (const name of previous) {
    if (release(state, 'mcp', 'agy', name)) ownershipChanged = true;
  }
  if (plan.changed || ownershipChanged) await save();
}

export async function planAgyMcp(
  state: State,
  { home = stateHome(state, 'agyHome'), platform = process.platform, readSource = sourceServers, log = console.log }: AgyMcpOptions = {},
): Promise<AgyMcpPlan> {
  const servers = await readSource(state.source, platform, { includePrivate: state.includePrivate === true });
  const plan = await buildAgyMcpPlan(state, servers, { home });
  for (const operation of plan.operations) log(formatOperation(operation));
  return plan;
}

export async function applyAgyMcp(
  state: State,
  {
    home = stateHome(state, 'agyHome'),
    platform = process.platform,
    readSource = sourceServers,
    save = async () => {},
    log = () => {},
    warn = console.warn,
  }: AgyMcpOptions = {},
): Promise<AgyMcpPlan> {
  const servers = await readSource(state.source, platform, { includePrivate: state.includePrivate === true });
  const plan = await buildAgyMcpPlan(state, servers, { home });
  for (const operation of plan.operations) {
    if (operation.action === 'skip' || operation.action === 'conflict') warn(formatOperation(operation));
    else log(formatOperation(operation));
  }
  await commitAgyMcpPlan(state, plan, save);
  return plan;
}

export async function removeAgyMcp(
  state: State,
  {
    apply = false,
    home = stateHome(state, 'agyHome'),
    save = async () => {},
    log = console.log,
    warn = console.warn,
  }: AgyMcpOptions & { apply?: boolean } = {},
): Promise<AgyMcpPlan> {
  const plan = await buildAgyMcpPlan(state, [], { home });
  for (const operation of plan.operations) {
    if (operation.action === 'conflict') warn(formatOperation(operation));
    else log(formatOperation(operation));
  }
  if (apply) await commitAgyMcpPlan(state, plan, save);
  return plan;
}
