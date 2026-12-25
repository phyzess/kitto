import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { sourceServers } from './codex-mcp.ts';
import { canonicalHash, hasOwn, isLegacyPinnedNpxMatch, isObject, type ConfigObject } from './mcp-common.ts';
import { list, record, release } from './ownership.ts';
import { sameLocation } from './paths.ts';
import { stateHome } from './state-homes.ts';
import type { ReadSource, SourceServer, Transport } from './codex-mcp.ts';
import type { State } from '../types/kitto.d.ts';

export type ClaudeMcpAction = 'add' | 'update' | 'same' | 'skip' | 'conflict' | 'remove' | 'forget';

export interface ClaudeMcpOperation {
  name: string;
  action: ClaudeMcpAction;
  hash?: string;
  reason?: string;
}

export interface ClaudeMcpPlan {
  path: string;
  beforeText: string | null;
  afterText: string | null;
  mode: number;
  changed: boolean;
  operations: ClaudeMcpOperation[];
  nextOwned: Record<string, string>;
}

export interface ClaudeMcpOptions {
  home?: string;
  homeDir?: string;
  platform?: string;
  plan?: ClaudeMcpPlan;
  readSource?: ReadSource;
  save?: () => Promise<unknown>;
  log?: (...data: unknown[]) => void;
  warn?: (...data: unknown[]) => void;
}

export const claudeEntryFingerprint = (entry: unknown): string => canonicalHash(entry);

/**
 * Resolve Claude Code's user-scope MCP config file:
 * - Default ~/.claude -> ~/.claude.json
 * - Custom CLAUDE_CONFIG_DIR -> <CLAUDE_CONFIG_DIR>/.claude.json
 */
export function claudeMcpPath(home: string, homeDir: string = homedir()): string {
  return sameLocation(home, join(homeDir, '.claude')) ? join(homeDir, '.claude.json') : join(home, '.claude.json');
}

function toClaudeEntry(transport: Transport): { entry: ConfigObject } {
  if (transport.type === 'stdio') {
    return { entry: { type: 'stdio', command: transport.command, args: [...transport.args] } };
  }
  if (transport.bearerTokenEnvVar) {
    return {
      entry: {
        type: 'http',
        url: transport.url,
        headers: { Authorization: `Bearer \${${transport.bearerTokenEnvVar}}` },
      },
    };
  }
  return { entry: { type: 'http', url: transport.url } };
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
  if (!info.isFile()) throw new Error(`Claude Code MCP config is not a regular file: ${path}`);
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

export function formatOperation(operation: ClaudeMcpOperation): string {
  const detail = operation.reason ? `: ${operation.reason}` : '';
  return `mcp ${operation.action}: ${operation.name} (claude)${detail}`;
}

export async function buildClaudeMcpPlan(
  state: State,
  servers: SourceServer[],
  { home = stateHome(state, 'claudeHome'), homeDir = homedir() }: { home?: string; homeDir?: string } = {},
): Promise<ClaudeMcpPlan> {
  const path = claudeMcpPath(home, homeDir);
  const { beforeText, root, servers: liveServers, mode } = await inspectConfig(path);
  const owned = Object.fromEntries(list(state, 'mcp', 'claude', 'owned').map((entry): [string, string] => [entry.name, entry.hash]));
  const nextServers: ConfigObject = { ...liveServers };
  const nextOwned: Record<string, string> = {};
  const operations: ClaudeMcpOperation[] = [];
  const seen = new Set<string>();

  for (const server of servers) {
    seen.add(server.name);
    if (server.skip !== undefined) {
      if (hasOwn(owned, server.name)) nextOwned[server.name] = owned[server.name];
      operations.push({ name: server.name, action: 'skip', reason: server.skip });
      continue;
    }
    const desired = toClaudeEntry(server.transport).entry;
    const desiredHash = claudeEntryFingerprint(desired);
    const hasLive = hasOwn(liveServers, server.name);
    const liveEntry = hasLive ? liveServers[server.name] : undefined;
    const liveHash = isObject(liveEntry) ? claudeEntryFingerprint(liveEntry) : null;
    const recorded = hasOwn(owned, server.name) ? owned[server.name] : undefined;

    if (!hasLive) {
      nextServers[server.name] = desired;
      nextOwned[server.name] = desiredHash;
      operations.push({ name: server.name, action: 'add', hash: desiredHash });
      continue;
    }
    if (recorded === undefined) {
      if (liveHash === desiredHash) {
        nextOwned[server.name] = desiredHash;
        operations.push({ name: server.name, action: 'same', hash: desiredHash });
        continue;
      }
      if (isObject(liveEntry) && isLegacyPinnedNpxMatch(liveEntry, desired)) {
        nextServers[server.name] = desired;
        nextOwned[server.name] = desiredHash;
        operations.push({ name: server.name, action: 'update', hash: desiredHash });
        continue;
      }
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
    if (isObject(liveEntry) && claudeEntryFingerprint(liveEntry) === recorded) {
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

  const hasMutation = operations.some((op) => op.action === 'add' || op.action === 'update' || op.action === 'remove');
  const nextRoot: ConfigObject = { ...root, mcpServers: nextServers };
  const afterText = hasMutation ? `${JSON.stringify(nextRoot, null, 2)}\n` : beforeText;
  const changed = hasMutation && afterText !== beforeText;
  return { path, beforeText, afterText, mode, changed, operations, nextOwned };
}

async function commitClaudeMcpPlan(state: State, plan: ClaudeMcpPlan, save: () => Promise<unknown>): Promise<void> {
  if (plan.changed && plan.afterText !== null) {
    await mkdir(dirname(plan.path), { recursive: true });
    const staging = await mkdtemp(join(dirname(plan.path), '.kitto-claude-mcp-'));
    try {
      const next = join(staging, '.claude.json');
      await writeFile(next, plan.afterText, { mode: plan.mode });
      const current = await inspectConfig(plan.path);
      if (current.beforeText !== plan.beforeText) {
        throw new Error(`Claude Code MCP config changed during sync: ${plan.path}. Close Claude Code or re-run \`kitto sync --apply\`.`);
      }
      await rename(next, plan.path);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  const previous = new Set(list(state, 'mcp', 'claude').map((entry) => entry.name));
  let ownershipChanged = false;
  for (const [name, hash] of Object.entries(plan.nextOwned)) {
    if (list(state, 'mcp', 'claude', 'owned').find((entry) => entry.name === name)?.hash !== hash) ownershipChanged = true;
    record(state, 'mcp', 'claude', name, hash);
    previous.delete(name);
  }
  for (const name of previous) {
    if (release(state, 'mcp', 'claude', name)) ownershipChanged = true;
  }
  if (plan.changed || ownershipChanged) await save();
}

export async function planClaudeMcp(
  state: State,
  {
    home = stateHome(state, 'claudeHome'),
    homeDir = homedir(),
    platform = process.platform,
    readSource = sourceServers,
    log = console.log,
  }: ClaudeMcpOptions = {},
): Promise<ClaudeMcpPlan> {
  const servers = await readSource(state.source, platform, { includePrivate: state.includePrivate === true, host: 'claude' });
  const plan = await buildClaudeMcpPlan(state, servers, { home, homeDir });
  for (const operation of plan.operations) log(formatOperation(operation));
  return plan;
}

export async function applyClaudeMcp(
  state: State,
  {
    home = stateHome(state, 'claudeHome'),
    homeDir = homedir(),
    platform = process.platform,
    plan = undefined,
    readSource = sourceServers,
    save = async () => {},
    log = () => {},
    warn = console.warn,
  }: ClaudeMcpOptions = {},
): Promise<ClaudeMcpPlan> {
  const resolved =
    plan ??
    (await buildClaudeMcpPlan(
      state,
      await readSource(state.source, platform, { includePrivate: state.includePrivate === true, host: 'claude' }),
      {
        home,
        homeDir,
      },
    ));
  for (const operation of resolved.operations) {
    if (operation.action === 'skip' || operation.action === 'conflict') warn(formatOperation(operation));
    else log(formatOperation(operation));
  }
  await commitClaudeMcpPlan(state, resolved, save);
  return resolved;
}

export async function removeClaudeMcp(
  state: State,
  {
    apply = false,
    home = stateHome(state, 'claudeHome'),
    homeDir = homedir(),
    plan = undefined,
    save = async () => {},
    log = console.log,
    warn = console.warn,
  }: ClaudeMcpOptions & { apply?: boolean } = {},
): Promise<ClaudeMcpPlan> {
  const resolved = plan ?? (await buildClaudeMcpPlan(state, [], { home, homeDir }));
  for (const operation of resolved.operations) {
    if (operation.action === 'conflict') warn(formatOperation(operation));
    else log(formatOperation(operation));
  }
  if (apply) await commitClaudeMcpPlan(state, resolved, save);
  return resolved;
}
