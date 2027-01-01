import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import type { State } from '../types/kitto.d.ts';
import { get, record, release } from './ownership.ts';
import { kittoHome, packageRoot } from './kitto-home.ts';
import { meetsBaseline, readVersion } from './version-order.ts';
import { stateHome } from './state-homes.ts';
import { sameLocation } from './paths.ts';

export const LAUNCHER_NAME = 'kitto-node';
export const CLI_ENTRY_NAME = 'kitto';
const CLI_PATH_DIRS = [join('.local', 'bin'), 'bin'];
const MISE_KEPT = ['MISE_DATA_DIR', 'MISE_CONFIG_DIR', 'MISE_CACHE_DIR', 'MISE_STATE_DIR'];
const VERSION_DIR = /^v?\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?$/;
export interface ToolNode {
  path: string;
  version: string;
  source: 'mise' | 'execPath';
}

export type LauncherAction = 'write' | 'same' | 'keep';

export interface CliEntryPlan {
  placement: 'agents' | 'path';
  target: string;
  content: string;
  hash: string;
  action: LauncherAction;
}

export interface CliRemovalPlan {
  target: string;
  action: 'absent' | 'remove' | 'keep';
}

export interface CliEntryStatus {
  target: string;
  state: 'ready' | 'missing' | 'stale' | 'unmanaged';
  onPath: boolean;
  remediation?: string;
}

export interface ToolNodePlan {
  toolNode: ToolNode;
  target: string;
  content: string;
  hash: string;
  action: LauncherAction;
  cli: CliEntryPlan[];
}

export interface LauncherRemovalPlan {
  target: string;
  action: 'absent' | 'remove' | 'keep';
  cli: CliRemovalPlan[];
}

export type ToolNodeStatusState = 'ready' | 'missing' | 'unmanaged' | 'stale';

export interface ToolNodeStatus {
  target: string;
  state: ToolNodeStatusState;
  remediation?: string;
}

interface ResolveOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  execPath?: string;
  floor?: string;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function engineFloor(): string {
  const range = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).engines?.node;
  const floor = typeof range === 'string' ? /^>=\s*(\d+\.\d+\.\d+)$/.exec(range)?.[1] : undefined;
  if (!floor) throw new Error(`Cannot read the Node floor from package.json engines.node (${JSON.stringify(range)}).`);
  return floor;
}

export function nodeVersionAt(path: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const result = spawnSync(path, ['--version'], { encoding: 'utf8', timeout: 15_000, env });
  return result.status === 0 ? readVersion(result.stdout) : null;
}

export function cleanMiseEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('__MISE_')) continue;
    if (key.startsWith('MISE_') && !MISE_KEPT.includes(key)) continue;
    clean[key] = value;
  }
  return clean;
}

function isExistingDirectory(value: string | undefined): value is string {
  if (!value) return false;
  try {
    return statSync(value).isDirectory();
  } catch {
    return false;
  }
}

export function globalToolCwd(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (isExistingDirectory(env.HOME)) return env.HOME;
  const fallback = homedir();
  return isExistingDirectory(fallback) ? fallback : undefined;
}

function versionedBinRoot(binDir: string): string | null {
  const normalized = resolve(binDir);
  if (process.platform === 'win32') {
    return VERSION_DIR.test(basename(normalized)) ? dirname(normalized) : null;
  }
  if (basename(normalized) !== 'bin') return null;
  const versionDir = dirname(normalized);
  return VERSION_DIR.test(basename(versionDir)) ? dirname(versionDir) : null;
}

export function globalToolEnv(env: NodeJS.ProcessEnv = process.env, toolNodePath?: string): NodeJS.ProcessEnv {
  const clean = cleanMiseEnv(env);
  const resolvedNode =
    toolNodePath && existsSync(toolNodePath) ? toolNodePath : existsSync(process.execPath) ? process.execPath : undefined;
  if (!resolvedNode || !clean.PATH) return clean;
  const toolBin = dirname(resolvedNode);
  const toolRoot = versionedBinRoot(toolBin);
  if (!toolRoot) return clean;
  const entries = clean.PATH.split(delimiter);
  let changed = false;
  const next: string[] = [];
  for (const entry of entries) {
    if (!entry) {
      next.push(entry);
      continue;
    }
    const entryRoot = versionedBinRoot(entry);
    if (entryRoot && sameDir(entryRoot, toolRoot)) {
      if (!sameDir(entry, toolBin)) changed = true;
      if (!next.some((existing) => existing && sameDir(existing, toolBin))) next.push(toolBin);
      else changed = true;
      continue;
    }
    next.push(entry);
  }
  if (changed) clean.PATH = next.join(delimiter);
  return clean;
}

async function stableInstall(path: string): Promise<string> {
  const installDir = dirname(dirname(path));
  const parent = dirname(installDir);
  let target: string;
  try {
    target = await realpath(installDir);
  } catch {
    return path;
  }
  const names: string[] = await readdir(parent).catch((): string[] => []);
  for (const name of names.filter((entry) => /^\d+$/.test(entry)).sort()) {
    const candidate = join(parent, name);
    if (!(await lstat(candidate).catch((): null => null))?.isSymbolicLink()) continue;
    if ((await realpath(candidate).catch((): null => null)) !== target) continue;
    const stable = join(candidate, 'bin', basename(path));
    if (existsSync(stable)) return stable;
  }
  return path;
}

async function miseGlobalNode(env: NodeJS.ProcessEnv, home: string): Promise<string | undefined> {
  const result = spawnSync('mise', ['which', 'node'], { encoding: 'utf8', timeout: 15_000, cwd: home, env: cleanMiseEnv(env) });
  const found = result.status === 0 ? result.stdout.trim().split('\n').pop() : '';
  return found && found.startsWith('/') ? stableInstall(found) : undefined;
}

export async function resolveToolNode({
  env = process.env,
  home = homedir(),
  execPath = process.execPath,
  floor = engineFloor(),
}: ResolveOptions = {}): Promise<ToolNode> {
  const rejected: string[] = [];
  const candidates: Array<{ path: string; source: ToolNode['source'] }> = [];
  const mise = await miseGlobalNode(env, home);
  if (mise) candidates.push({ path: mise, source: 'mise' });
  candidates.push({ path: execPath, source: 'execPath' });
  for (const { path, source } of candidates) {
    const version = nodeVersionAt(path, env);
    if (version && meetsBaseline(version, floor)) return { path, version, source };
    rejected.push(`${path} (${version ? `v${version}` : 'does not run'}, from ${source})`);
  }
  throw new Error(
    `No Node >=${floor} found for Kitto's tool Node. Tried ${rejected.join('; ')}. Install a global Node >=${floor} (for example \`mise use --global node@26\`) and rerun kitto setup.`,
  );
}

export const launcherPath = (agentsHome: string): string => join(agentsHome, 'bin', LAUNCHER_NAME);

export function launcherContent(nodePath: string): string {
  return [
    '#!/bin/sh',
    `KITTO_TOOL_NODE=${shellQuote(nodePath)}`,
    'if [ ! -x "$KITTO_TOOL_NODE" ]; then',
    '  echo "kitto-node: the Node recorded by Kitto is missing: $KITTO_TOOL_NODE. Rerun kitto setup." >&2',
    '  exit 127',
    'fi',
    'exec "$KITTO_TOOL_NODE" "$@"',
    '',
  ].join('\n');
}

const hashOf = (content: string) => createHash('sha256').update(content).digest('hex');

export function cliScriptPath(): string | null {
  const runtime = join(kittoHome(), 'runtime', 'bin', 'kitto.mjs');
  if (existsSync(runtime)) return runtime;
  const packaged = join(packageRoot, 'bin', 'kitto.mjs');
  return existsSync(packaged) ? packaged : null;
}

export function cliEntryContent(nodePath: string, cliPath: string): string {
  return [
    '#!/bin/sh',
    `KITTO_TOOL_NODE=${shellQuote(nodePath)}`,
    `KITTO_CLI=${shellQuote(cliPath)}`,
    'if [ ! -x "$KITTO_TOOL_NODE" ]; then',
    '  echo "kitto: the Node recorded by Kitto is missing: $KITTO_TOOL_NODE. Rerun kitto setup." >&2',
    '  exit 127',
    'fi',
    'if [ ! -f "$KITTO_CLI" ]; then',
    '  echo "kitto: the Kitto CLI is missing: $KITTO_CLI. Rerun kitto setup." >&2',
    '  exit 127',
    'fi',
    'exec "$KITTO_TOOL_NODE" "$KITTO_CLI" "$@"',
    '',
  ].join('\n');
}

function sameDir(a: string, b: string): boolean {
  try {
    return sameLocation(a, b);
  } catch {
    return false;
  }
}

function sameTarget(a: string, b: string): boolean {
  return basename(a) === basename(b) && sameDir(dirname(a), dirname(b));
}

async function readIfFile(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path);
    return stat.isFile() ? await readFile(path, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

function isWritableDirectory(value: string): boolean {
  try {
    if (!statSync(value).isDirectory()) return false;
    accessSync(value, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function pathEntryDir(home: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? '').split(delimiter).filter((entry) => entry.length > 0);
  for (const relative of CLI_PATH_DIRS) {
    const candidate = join(home, relative);
    if (!dirs.some((dir) => sameDir(dir, candidate))) continue;
    if (isWritableDirectory(candidate)) return candidate;
  }
  return null;
}

async function cliEntryPlan(
  placement: CliEntryPlan['placement'],
  target: string,
  content: string,
  recorded: string | undefined,
): Promise<CliEntryPlan> {
  const stat = await lstat(target).catch((): null => null);
  const live = await readIfFile(target);
  let action: LauncherAction = 'write';
  if (stat && !(live !== undefined && recorded === hashOf(live))) action = 'keep';
  else if (stat && live === content && (stat.mode & 0o777) === 0o755) action = 'same';
  return { placement, target, content, hash: hashOf(content), action };
}

export interface CliPlanOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  cliPath?: string;
}

export async function planCliEntries(state: State, toolNode: ToolNode, options: CliPlanOptions = {}): Promise<CliEntryPlan[]> {
  const { env = process.env, home = homedir() } = options;
  const cliPath = options.cliPath ?? cliScriptPath();
  if (!cliPath || !existsSync(cliPath)) return [];
  const content = cliEntryContent(toolNode.path, cliPath);
  const targets: Array<{ placement: CliEntryPlan['placement']; target: string }> = [
    { placement: 'agents', target: join(stateHome(state, 'agentsHome'), 'bin', CLI_ENTRY_NAME) },
  ];
  const dir = pathEntryDir(home, env);
  if (dir) {
    const candidate = join(dir, CLI_ENTRY_NAME);
    if (!targets.some((entry) => sameTarget(entry.target, candidate))) targets.push({ placement: 'path', target: candidate });
  }
  const plans: CliEntryPlan[] = [];
  for (const entry of targets) {
    const recorded = state.cli?.entries.find((item) => sameTarget(item.path, entry.target))?.hash;
    plans.push(await cliEntryPlan(entry.placement, entry.target, content, recorded));
  }
  return plans;
}

export async function cliEntryStatus(state: State, env: NodeJS.ProcessEnv = process.env): Promise<CliEntryStatus[]> {
  const dirs = (env.PATH ?? '').split(delimiter).filter((entry) => entry.length > 0);
  const agentsTarget = join(stateHome(state, 'agentsHome'), 'bin', CLI_ENTRY_NAME);
  const recorded = state.cli?.entries ?? [];
  const targets: Array<{ target: string; hash: string | undefined }> = [
    { target: agentsTarget, hash: recorded.find((entry) => sameTarget(entry.path, agentsTarget))?.hash },
  ];
  for (const entry of recorded) {
    if (!targets.some((item) => sameTarget(item.target, entry.path))) targets.push({ target: entry.path, hash: entry.hash });
  }
  const recordedNode = state.toolNode?.path;
  const nodeBroken = recordedNode !== undefined && (!existsSync(recordedNode) || !isExecutable(recordedNode));
  const statuses: CliEntryStatus[] = [];
  for (const { target, hash: recordedHash } of targets) {
    const onPath = dirs.some((dir) => sameDir(dir, dirname(target)));
    const remediation = onPath ? toolNodeRemediation : `Add ${dirname(target)} to PATH and rerun kitto setup.`;
    const stat = await lstat(target).catch((): null => null);
    if (!stat) {
      statuses.push({ target, state: 'missing', onPath, remediation });
      continue;
    }
    const live = await readIfFile(target);
    const ownedLive = recordedHash !== undefined && live !== undefined && hashOf(live) === recordedHash;
    if (!ownedLive) statuses.push({ target, state: 'unmanaged', onPath });
    else if (nodeBroken || (stat.mode & 0o111) === 0) statuses.push({ target, state: 'stale', onPath, remediation });
    else statuses.push({ target, state: 'ready', onPath });
  }
  return statuses;
}

export function pathNodeVersion(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter).filter((entry) => entry.length > 0)) {
    const candidate = join(dir, 'node');
    if (!existsSync(candidate)) continue;
    return nodeVersionAt(candidate, env);
  }
  return null;
}

async function liveLauncher(state: State, target: string): Promise<{ stat: Stats | null; live?: string; owned?: boolean }> {
  const stat = await lstat(target).catch((): null => null);
  if (!stat) return { stat: null };
  const live = stat.isFile() ? await readFile(target, 'utf8') : undefined;
  const owned = live !== undefined && get(state, 'launcher', 'shared', LAUNCHER_NAME)?.hash === hashOf(live);
  return { stat, live, owned };
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const toolNodeRemediation = 'Run kitto sync --apply or kitto setup.';

export async function toolNodeStatus(state: State): Promise<ToolNodeStatus> {
  const target = launcherPath(stateHome(state, 'agentsHome'));
  const live = await liveLauncher(state, target);
  if (!live.stat) return { target, state: 'missing', remediation: toolNodeRemediation };
  const entry = get(state, 'launcher', 'shared', LAUNCHER_NAME);
  if (!entry || entry.status !== 'owned') return { target, state: 'unmanaged' };
  if (!live.stat.isFile() || !live.owned || (live.stat.mode & 0o111) === 0) {
    return { target, state: 'stale', remediation: toolNodeRemediation };
  }
  const recordedNode = state.toolNode?.path;
  if (recordedNode && (!existsSync(recordedNode) || !isExecutable(recordedNode))) {
    return { target, state: 'stale', remediation: toolNodeRemediation };
  }
  return { target, state: 'ready' };
}

export async function planToolNode(
  state: State,
  resolved: ToolNode | undefined = undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ToolNodePlan> {
  const toolNode = resolved ?? (await resolveToolNode());
  const target = launcherPath(stateHome(state, 'agentsHome'));
  const content = launcherContent(toolNode.path);
  let action: LauncherAction = 'write';
  const { stat, live, owned } = await liveLauncher(state, target);
  if (stat && !owned) action = 'keep';
  else if (stat && live === content && (stat.mode & 0o777) === 0o755) action = 'same';
  return { toolNode, target, content, hash: hashOf(content), action, cli: await planCliEntries(state, toolNode, { env }) };
}

export function describeToolNode(
  plan: ToolNodePlan,
  {
    verbose = true,
    log = console.log,
    warn = console.warn,
  }: { verbose?: boolean; log?: (...data: unknown[]) => void; warn?: (...data: unknown[]) => void } = {},
): number {
  const { toolNode, target, action } = plan;
  const hasChange = action !== 'same' || plan.cli.some((entry) => entry.action !== 'same');
  let unchanged = 0;
  if (verbose || hasChange) {
    log(`tool node: ${toolNode.path} (v${toolNode.version}, ${toolNode.source})`);
  }
  if (verbose || action !== 'same') {
    log(`launcher ${action}: ${target}`);
    if (action === 'keep')
      warn(
        `Warning: ${target} exists and is not an unmodified Kitto launcher. Preserved; commands that use it will not follow Kitto's tool Node.`,
      );
  } else {
    unchanged++;
  }
  for (const entry of plan.cli) {
    if (verbose || entry.action !== 'same') {
      log(`cli ${entry.action}: ${entry.target}`);
      if (entry.action === 'keep')
        warn(
          `Warning: ${entry.target} exists and is not an unmodified Kitto CLI entry. Preserved; that PATH entry will not follow Kitto's tool Node.`,
        );
    } else {
      unchanged++;
    }
  }
  return unchanged;
}

export async function applyToolNode(state: State, plan: ToolNodePlan): Promise<void> {
  state.toolNode = { ...plan.toolNode };
  if (plan.action !== 'keep') {
    await mkdir(dirname(plan.target), { recursive: true });
    await writeFile(plan.target, plan.content, { mode: 0o755 });
    await chmod(plan.target, 0o755);
    record(state, 'launcher', 'shared', LAUNCHER_NAME, plan.hash);
  }
  const written = new Map<string, string>();
  for (const entry of plan.cli) {
    if (entry.action === 'keep') continue;
    await mkdir(dirname(entry.target), { recursive: true });
    await writeFile(entry.target, entry.content, { mode: 0o755 });
    await chmod(entry.target, 0o755);
    written.set(entry.target, entry.hash);
  }
  const next: Array<{ path: string; hash: string }> = [];
  for (const previous of state.cli?.entries ?? []) {
    const planned = plan.cli.find((entry) => sameTarget(entry.target, previous.path));
    if (planned) {
      const hash = written.get(planned.target);
      if (hash !== undefined) next.push({ path: planned.target, hash });
      continue;
    }
    next.push(previous);
  }
  for (const [path, hash] of written) {
    if (!next.some((entry) => sameTarget(entry.path, path))) next.push({ path, hash });
  }
  if (next.length > 0) state.cli = { entries: next };
  else delete state.cli;
}

export async function planLauncherRemoval(state: State): Promise<LauncherRemovalPlan> {
  const target = launcherPath(stateHome(state, 'agentsHome'));
  const { stat, owned } = await liveLauncher(state, target);
  const cli: CliRemovalPlan[] = [];
  for (const entry of state.cli?.entries ?? []) {
    const live = await lstat(entry.path).catch((): null => null);
    const content = live?.isFile() ? await readFile(entry.path, 'utf8') : undefined;
    cli.push({
      target: entry.path,
      action: !live ? 'absent' : content !== undefined && hashOf(content) === entry.hash ? 'remove' : 'keep',
    });
  }
  return { target, action: !stat ? 'absent' : owned ? 'remove' : 'keep', cli };
}

export async function applyLauncherRemoval(state: State, plan: LauncherRemovalPlan): Promise<void> {
  if (plan.action === 'remove') await rm(plan.target, { force: true });
  if (plan.action !== 'keep') release(state, 'launcher', 'shared', LAUNCHER_NAME);
  const kept: Array<{ path: string; hash: string }> = [];
  for (const entry of plan.cli) {
    if (entry.action === 'remove') await rm(entry.target, { force: true });
    else if (entry.action === 'keep') {
      const recorded = state.cli?.entries.find((item) => sameLocation(item.path, entry.target));
      if (recorded) kept.push(recorded);
    }
  }
  if (kept.length > 0) state.cli = { entries: kept };
  else delete state.cli;
  delete state.toolNode;
}
