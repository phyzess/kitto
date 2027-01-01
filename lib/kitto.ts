import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { dependencyPlan, executable, installDependencies } from './dependencies.ts';
import { sameLocation } from './paths.ts';
import { reportCodeGraphIndexes } from './codegraph.ts';
import { sourceServers as codexMcpSource } from './codex-mcp.ts';
import { printMcpParity } from './parity.ts';
import { desktopProfileNotice, isDesktopProfile, probeDesktopProfile, reportDesktopProbe, validateDshProfile } from './dsh-profile.ts';
import { versionReport } from './versions.ts';

import { hostsCommand } from './hosts.ts';
import { upgradeCommand } from './upgrade.ts';
import { kittoHome, packageRoot } from './kitto-home.ts';
import { meetsBaseline } from './version-order.ts';
import { setRoutingBoundary } from './routing-policy.ts';
import { CURRENT_SCHEMA } from './state-schema.ts';
import { loadKittoState, saveKittoState } from './state-io.ts';
import { atomicJson, present, readJson, replaceDirectory, treeHash } from './fs-atomic.ts';
import { allowStaleLockBreak, locked } from './locks.ts';
import { available, GIT_NETWORK_TIMEOUT_MS, git, run } from './process.ts';
import { adapterFor, connectNative } from './hosts/index.ts';
import { configurationPlan, deploy, renderConfigurationPlan, sourceRevision } from './kitto-sync.ts';
import { SELF_UPDATE_HANDOFF_ENV, buildSourceRuntime, planSourceRuntimeBuild, type SourceRuntimePlan } from './source-runtime.ts';
import {
  applyLauncherRemoval,
  cliEntryStatus,
  engineFloor,
  globalToolCwd,
  globalToolEnv,
  launcherPath,
  pathNodeVersion,
  planLauncherRemoval,
  toolNodeStatus,
} from './tool-node.ts';
import { HOST_NAMES, HOST_SPECS, isHostName } from './hosts/registry.ts';
import { availableHost, checkSelectedHosts, installMissingHosts } from './hosts/cli.ts';
import type { HostAction } from './hosts/action.ts';
import type { HostName, RuntimeRecord, State } from '../types/kitto.d.ts';
import { stateHome } from './state-homes.ts';
import { applyMemorySync, formatMemorySyncPlan, formatMemoryVaultSummary, planMemorySync, summarizeMemoryVault } from './memory-sync.ts';

export interface KittoOptions {
  'dry-run'?: boolean;
  'install-agents'?: boolean;
  recover?: boolean;
  'include-private'?: boolean;
  'no-include-private'?: boolean;
  dotfiles?: boolean;
  'no-dotfiles'?: boolean;
  adopt?: boolean;
  agents?: HostName[];
  source?: string;
  ref?: string;
  'dsh-profile'?: string;
  'routing-boundary'?: string;
  'routing-routes'?: string;
  serviceSetup?: boolean;
  keepExistingSkills?: boolean;
}

interface BootstrapMarker {
  url?: string;
  ref?: string | null;
}

interface RuntimeCheckpoint {
  version: string;
  dshProfile: string;
  hash: string;
}

export { kittoHome, packageRoot, meetsBaseline };
export { allowStaleLockBreak, checkSelectedHosts, installMissingHosts, replaceDirectory, treeHash };
const defaultSource = 'https://github.com/phyzess/kitto.git';
const isGitUrl = (value: unknown): value is string => typeof value === 'string' && /^(https:\/\/|ssh:\/\/|git@)/.test(value);
const redactUrl = (value: unknown) => String(value).replace(/\/\/[^/@\s]+@/g, '//***@');
const json = readJson;
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function parseOptions(args: string[]): KittoOptions {
  const options: Record<string, any> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (
      [
        '--dry-run',
        '--install-agents',
        '--recover',
        '--include-private',
        '--no-include-private',
        '--dotfiles',
        '--no-dotfiles',
        '--adopt',
      ].includes(arg)
    )
      options[arg.slice(2)] = true;
    else if (
      ['--agents', '--source', '--ref', '--dsh-profile', '--routing-boundary', '--routing-routes'].includes(arg) &&
      args[i + 1] &&
      !args[i + 1].startsWith('-')
    ) {
      const name = arg.slice(2);
      if (name.startsWith('routing-') && Object.hasOwn(options, name)) throw new Error(`Specify ${arg} at most once.`);
      options[name] = args[++i];
    } else throw new Error(`Unknown option or missing value: ${arg}`);
  }
  if (options.agents) {
    options.agents = [...new Set(options.agents.split(','))];
    if (options.agents.some((name: string) => !isHostName(name))) throw new Error(`Agents must be ${HOST_NAMES.join(',')}.`);
  }
  if (options['include-private'] && options['no-include-private'])
    throw new Error('Choose either --include-private or --no-include-private.');
  if (options.dotfiles && options['no-dotfiles']) throw new Error('Choose either --dotfiles or --no-dotfiles.');
  if (options.recover && Object.keys(options).some((key) => !['recover', 'dry-run'].includes(key)))
    throw new Error('--recover only accepts --dry-run; it uses the saved installation.');
  return options as KittoOptions;
}

async function validateSource({ source, agents }: Pick<State, 'source' | 'agents'>): Promise<void> {
  if (git(source, ['rev-parse', '--show-toplevel']) !== (await realpath(source)))
    throw new Error('Source must be the root of a Git checkout.');
  if (agents.includes(HOST_SPECS.codex.name) || agents.includes(HOST_SPECS.agy.name) || agents.includes(HOST_SPECS.claude.name)) {
    try {
      await codexMcpSource(source);
    } catch (error) {
      throw new Error(`MCP sync requires a readable Pi MCP source: ${(error as Error).message}`);
    }
  }
  if (!agents.includes(HOST_SPECS.pi.name)) return;
  const settings = await json(join(source, HOST_SPECS.pi.configDir, 'settings.json'));
  if (!Array.isArray(settings.packages)) throw new Error('Source lacks config/pi/settings.json packages.');
  await json(join(source, HOST_SPECS.pi.configDir, 'mcp.json'));
  await readFile(join(source, HOST_SPECS.pi.configDir, HOST_SPECS.pi.instructionsFile));
}

async function replaceRuntime(home: string, next: string): Promise<void> {
  const runtime = join(home, 'runtime'),
    replacing = join(home, 'runtime.replacing');
  if (!(await present(runtime)) && (await present(replacing))) await rename(replacing, runtime);
  await rm(replacing, { recursive: true, force: true });
  if (await present(runtime)) await rename(runtime, replacing);
  try {
    await rename(next, runtime);
  } catch (error) {
    if (await present(replacing)) await rename(replacing, runtime);
    throw error;
  }
  await rm(replacing, { recursive: true, force: true });
}

async function assertBuiltPackage(): Promise<void> {
  for (const name of ['bin', 'lib', 'integration']) {
    const entries = await readdir(join(packageRoot, name), { recursive: true });
    if (entries.some((entry) => entry.endsWith('.ts'))) {
      throw new Error(
        `Cannot install a runtime from TypeScript sources at ${packageRoot}. Run \`npm ci --ignore-scripts && npm run build\`, then run \`node dist/bin/kitto.mjs\` (or ./setup.sh from the checkout).`,
      );
    }
  }
}

async function findDependencyDir(fromDir: string, name: string): Promise<string | undefined> {
  const segments = name.split('/');
  const roots = [fromDir];
  const real = await realpath(fromDir).catch(() => undefined);
  if (real && !sameLocation(real, fromDir)) roots.push(real);
  for (const start of roots) {
    let current = start;
    while (true) {
      const candidate = join(current, 'node_modules', ...segments);
      if (existsSync(join(candidate, 'package.json'))) return candidate;
      const parent = dirname(current);
      if (sameLocation(parent, current)) break;
      current = parent;
    }
  }
  return undefined;
}

async function copyRuntimeDependencies(sourceRoot: string, destinationRoot: string): Promise<void> {
  const manifest = await json(join(sourceRoot, 'package.json'));
  const queue: Array<{ name: string; fromDir: string }> = Object.keys(manifest.dependencies ?? {}).map((name) => ({
    name,
    fromDir: sourceRoot,
  }));
  const copied = new Set<string>();
  while (queue.length > 0) {
    const item = queue.shift();
    if (!item || copied.has(item.name)) continue;
    const depDir = await findDependencyDir(item.fromDir, item.name);
    if (!depDir) throw new Error(`Cannot install Kitto runtime: missing dependency ${item.name} from ${item.fromDir}.`);
    copied.add(item.name);
    const target = join(destinationRoot, 'node_modules', ...item.name.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await cp(depDir, target, {
      recursive: true,
      dereference: true,
      filter: (source: string) => basename(source) !== 'node_modules',
    });
    const depManifest = await json(join(depDir, 'package.json'));
    for (const transitive of Object.keys(depManifest.dependencies ?? {})) {
      if (!copied.has(transitive)) queue.push({ name: transitive, fromDir: depDir });
    }
  }
}

async function installRuntime(home: string, old: Partial<State>, agentsHome: string): Promise<string> {
  const next = join(home, 'runtime.next');
  const runtime = join(home, 'runtime');
  const previous = join(home, 'runtime.previous');
  if (sameLocation(packageRoot, runtime)) return runtime;
  await assertBuiltPackage();
  await rm(next, { recursive: true, force: true });
  await mkdir(next);
  for (const name of ['package.json', 'bin', 'lib', 'integration', 'CHANGELOG.md']) {
    await cp(join(packageRoot, name), join(next, name), { recursive: true });
  }
  await copyRuntimeDependencies(packageRoot, next);
  const skillPath = join(next, 'integration/skills/kitto/SKILL.md');
  const entries: Record<string, string> = { KITTO_RUNNER: 'maintain.mjs', KITTO_CLI: 'kitto.mjs' };
  const launcher = shellQuote(launcherPath(agentsHome));
  const template = await readFile(skillPath, 'utf8');
  await writeFile(
    skillPath,
    template.replace(/KITTO_NODE|KITTO_RUNNER|KITTO_CLI/g, (key: string) =>
      key === 'KITTO_NODE' ? launcher : shellQuote(join(runtime, 'bin', entries[key])),
    ),
  );
  const hash = await treeHash(next);
  if ((await present(runtime)) && (await treeHash(runtime)) === hash) {
    await rm(next, { recursive: true });
    return runtime;
  }
  const currentIsVerified =
    (await present(runtime)) &&
    (old.runtimeHash ? (await treeHash(runtime)) === old.runtimeHash : (await json(join(runtime, 'package.json'))).version === old.version);
  if (old.ready && !old.detached && currentIsVerified) {
    const staging = join(home, 'checkpoint.next');
    await rm(staging, { recursive: true, force: true });
    await cp(runtime, staging, { recursive: true });
    await rm(previous, { recursive: true, force: true });
    await rename(staging, previous);
    await atomicJson(join(home, 'runtime.previous.json'), {
      version: (await json(join(previous, 'package.json'))).version,
      dshProfile: old.dshProfile || 'web',
      hash: await treeHash(previous),
    });
  }
  await replaceRuntime(home, next);
  return runtime;
}

async function recover(state: State, apply: boolean): Promise<void> {
  if (state.detached || state.removing)
    throw new Error('Kitto integrations are being removed or already detached. Use setup to reconnect them.');
  const home = kittoHome(),
    previous = join(home, 'runtime.previous');
  if (!(await present(join(home, 'runtime.previous.json'))))
    throw new Error('No verified runtime checkpoint. Rerun setup with a known working package version.');
  const checkpoint: RuntimeCheckpoint = await json(join(home, 'runtime.previous.json'));
  if (state.agents.includes(HOST_SPECS.dsh.name) && (state.dshProfile || 'web') !== (checkpoint.dshProfile || 'web')) {
    throw new Error('The runtime checkpoint was verified with a different DSH profile.');
  }
  if ((await treeHash(previous)) !== checkpoint.hash)
    throw new Error('The runtime checkpoint was modified. Preserved; use a known working package version instead.');
  console.log(
    `Restore Kitto code ${state.pendingRuntime?.version || state.version} -> ${checkpoint.version}; reconnect ${state.agents.join(', ')}. Personal configuration and skills stay as deployed.`,
  );
  if (!apply) return;
  state.ready = false;
  await saveKittoState(home, state);
  if (!(await present(join(home, 'runtime'))) || (await treeHash(join(home, 'runtime'))) !== checkpoint.hash) {
    const next = join(home, 'runtime.next');
    await rm(next, { recursive: true, force: true });
    await cp(previous, next, { recursive: true });
    await replaceRuntime(home, next);
  }
  state.version = checkpoint.version;
  delete state.pendingRuntime;
  await saveKittoState(home, state);
  await connectNative(state);
  state.runtimeHash = checkpoint.hash;
  state.ready = true;
  await saveKittoState(home, state);
}

async function remove(state: State, apply: boolean): Promise<void> {
  console.log(
    `Detach Kitto from ${state.agents.join(', ')}. Keep configuration, shared skills, agent CLIs and Kitto files for recovery/reinstallation.`,
  );
  const remaining = state.agents.filter((name) => !(state.removedAgents || []).includes(name));
  const detachments: Array<{ name: HostName; actions: HostAction[] }> = [];
  const launcher = await planLauncherRemoval(state);
  if (launcher.action !== 'absent') console.log(`launcher ${launcher.action}: ${launcher.target}`);
  for (const entry of launcher.cli) console.log(`cli ${entry.action}: ${entry.target}`);
  for (const name of remaining) {
    const actions = await adapterFor(state, name).planDetach(state);
    for (const action of actions) await action.preview({ announce: !apply });
    detachments.push({ name, actions });
  }
  if (!apply) return;
  const home = kittoHome();
  state.ready = false;
  state.removing = true;
  await saveKittoState(home, state);
  for (const { name, actions } of detachments) {
    for (const action of actions) await action.apply();
    state.removedAgents = [...(state.removedAgents || []), name];
    await saveKittoState(home, state);
  }
  await applyLauncherRemoval(state, launcher);
  state.removing = false;
  state.detached = true;
  await saveKittoState(home, state);
}

async function refreshRuntime(
  state: State,
  apply: boolean,
  sourcePlan?: SourceRuntimePlan,
  remoteAhead = false,
): Promise<RuntimeRecord | undefined> {
  const home = kittoHome(),
    runtime = join(home, 'runtime');
  const fromInstalledRuntime = sameLocation(packageRoot, runtime);
  const current = state.runtimeCommit?.slice(0, 7) ?? state.runtimeHash?.slice(0, 7) ?? 'installed';
  if (!apply) {
    if (fromInstalledRuntime) {
      if (sourcePlan?.isKittoSource) {
        if (sourcePlan.needsRefresh) {
          const steps = [sourcePlan.needsInstall ? 'npm ci' : null, sourcePlan.needsBuild ? 'build' : null, 'refresh runtime']
            .filter(Boolean)
            .join(' + ');
          console.log(`Runtime: ${current} -> source build (${steps}).`);
        } else if (remoteAhead) {
          console.log(`Runtime: ${current} (source checkout will be checked and rebuilt if code changed after fast-forward).`);
        } else {
          console.log(`Runtime: up to date (${current}; source code unchanged; build skipped).`);
        }
      } else {
        console.log(
          `Runtime: ${current} (this entry runs from the installed copy; run update with the intended Kitto package to replace it).`,
        );
      }
    } else {
      const nextCommit = sourcePlan?.isKittoSource ? sourceRevision(state.source).commit.slice(0, 7) : null;
      const nextVersion = (await json(join(packageRoot, 'package.json'))).version;
      if (nextCommit) {
        console.log(
          nextCommit === current
            ? `Runtime: ${current} (re-synced from the executing package only if its files differ).`
            : `Runtime: ${current} -> ${nextCommit} (the previous verified runtime stays recoverable).`,
        );
      } else {
        console.log(
          nextVersion === state.version
            ? `Runtime: ${current} (re-synced from the executing package only if its files differ).`
            : `Runtime: ${current} -> executing package (the previous verified runtime stays recoverable).`,
        );
      }
    }
    return undefined;
  }
  if (fromInstalledRuntime) {
    if (sourcePlan?.isKittoSource && !sourcePlan.needsRefresh) {
      console.log(`Runtime: up to date (${current}; source code unchanged; build skipped).`);
    } else {
      console.log(
        `Runtime: ${current} (the installed maintenance runner cannot replace itself; run update with the intended Kitto package to refresh the code copy).`,
      );
    }
    return undefined;
  }
  const installed = await installRuntime(home, state, stateHome(state, 'agentsHome'));
  const pending = { version: (await json(join(installed, 'package.json'))).version, hash: await treeHash(installed) };
  state.pendingRuntime = pending;
  await saveKittoState(home, state);
  const nextLabel = sourcePlan?.isKittoSource ? sourceRevision(state.source).commit.slice(0, 7) : pending.hash.slice(0, 7);
  console.log(
    pending.hash === state.runtimeHash
      ? `Runtime: up to date (${nextLabel}; verified after deployment)`
      : `Runtime: ${current} -> ${nextLabel} (verified after deployment; recover keeps ${current} until then)`,
  );
  return pending;
}

async function finalizeRuntime(state: State, pending: RuntimeRecord | undefined, sourcePlan?: SourceRuntimePlan): Promise<void> {
  if (!pending) return;
  state.version = pending.version;
  state.runtimeHash = pending.hash;
  if (sourcePlan?.isKittoSource) {
    state.runtimeCommit = sourceRevision(state.source).commit;
    if (sourcePlan.sourceCodeHash) {
      state.runtimeSourceHash = sourcePlan.sourceCodeHash;
      state.sourceBuildHash = sourcePlan.sourceCodeHash;
    }
    if (sourcePlan.lockHash) state.sourceLockHash = sourcePlan.lockHash;
  }
  delete state.pendingRuntime;
  await saveKittoState(kittoHome(), state);
}

function upstreamOf(state: State, branch: string): string {
  try {
    return git(state.source, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  } catch {
    throw new Error(
      `Branch ${branch} has no upstream. Set one with 'git branch --set-upstream-to=<remote>/${branch} ${branch}' or 'git push -u <remote> ${branch}', then retry.`,
    );
  }
}

function restoreHint(state: State): string {
  const steps: string[] = [];
  if (state.sourceUrl) steps.push(`git clone ${shellQuote(redactUrl(state.sourceUrl))} ${shellQuote(state.source)}`);
  if (state.sourceRef) steps.push(`git -C ${shellQuote(state.source)} checkout ${shellQuote(state.sourceRef)}`);
  return steps.length ? `Recreate the checkout in place (${steps.join(' && ')})` : `Recreate the checkout in place at ${state.source}`;
}

function restoreError(state: State, detail: string): Error {
  return new Error(`${detail} ${restoreHint(state)} and rerun kitto setup; or use a new KITTO_HOME for a fresh installation.`);
}

async function checkRestoreRef(state: State, url: string): Promise<void> {
  const ref = state.sourceRef;
  if (!ref) return;
  let heads: string, tags: string;
  try {
    heads = run('git', ['ls-remote', '--heads', url, `refs/heads/${ref}`], { capture: true, timeout: GIT_NETWORK_TIMEOUT_MS });
    tags = run('git', ['ls-remote', '--tags', url, `refs/tags/${ref}`], { capture: true, timeout: GIT_NETWORK_TIMEOUT_MS });
  } catch (error) {
    throw restoreError(state, `Cannot inspect ${redactUrl(url)}: ${(error as Error).message}.`);
  }
  if (heads && tags) throw restoreError(state, `The recorded ref ${ref} exists as both a branch and a tag on ${redactUrl(url)}.`);
  if (tags) throw restoreError(state, `The checkout was pinned to tag ${ref} and Kitto does not guess pinned snapshots.`);
  if (!heads) throw restoreError(state, `Branch ${ref} no longer exists on ${redactUrl(url)}.`);
}

async function syncSourceLocation(state: State, apply: boolean): Promise<void> {
  if (!state.sourceUrl) return;
  let origin: string;
  try {
    origin = git(state.source, ['config', '--local', '--get', 'remote.origin.url']);
  } catch {
    return;
  }
  if (!origin || origin === state.sourceUrl) return;
  if (!isGitUrl(origin)) {
    console.log(`Configuration origin is not a Git URL; keeping ${redactUrl(state.sourceUrl)} for recovery.`);
    return;
  }
  console.log(`Configuration source URL changed: ${redactUrl(state.sourceUrl)} -> ${redactUrl(origin)}.`);
  if (!apply) return;
  state.sourceUrl = origin;
  const markerPath = bootstrapMarker(state.source);
  if (await present(markerPath)) {
    const marker: BootstrapMarker = await json(markerPath).catch(() => ({}));
    await atomicJson(markerPath, { ...marker, url: origin });
  }
  await saveKittoState(kittoHome(), state);
}

async function backfillSource(state: State): Promise<void> {
  if (!(await present(state.source))) return;
  const markerPath = bootstrapMarker(state.source);
  if (!(await present(markerPath))) return;
  const marker = await json(markerPath).catch((): undefined => undefined);
  if (!marker) return;
  let changed = false;
  if (marker.url && !state.sourceUrl) {
    state.sourceUrl = marker.url;
    changed = true;
  }
  if (state.sourceRef === undefined) {
    state.sourceRef = marker.ref ?? null;
    changed = true;
  }
  if (!changed) return;
  console.log(
    `Recovered the configuration source from the bootstrap marker: ${redactUrl(state.sourceUrl)}${state.sourceRef ? ` (${state.sourceRef})` : ''}.`,
  );
}

async function updateSource(state: State, apply: boolean): Promise<{ updated: boolean; remoteAhead: boolean }> {
  if (!(await present(state.source))) {
    if (!state.sourceUrl) throw restoreError(state, 'The Kitto configuration checkout is missing and no source URL was recorded.');
    if (state.deployed?.detached)
      throw restoreError(
        state,
        `The configuration checkout was pinned to a detached revision${state.sourceRef ? ` (${state.sourceRef})` : ''} and is missing. Kitto does not guess pinned snapshots.`,
      );
    if (state.sourceRef === undefined)
      throw restoreError(state, 'The configuration checkout is missing and state.json does not record its branch or tag.');
    if (!isGitUrl(state.sourceUrl)) throw restoreError(state, 'The recorded source URL is not an HTTPS/SSH Git URL.');
    await checkRestoreRef(state, state.sourceUrl);
    console.log(
      `Restore configuration checkout from ${redactUrl(state.sourceUrl)}${state.sourceRef ? ` (${state.sourceRef})` : ' (remote default branch)'}: ${state.source}`,
    );
    if (!apply) return { updated: false, remoteAhead: false };
    await cloneSource(kittoHome(), state.source, state.sourceUrl, state.sourceRef ?? undefined);
  }
  if (sourceRevision(state.source).detached) {
    throw new Error(
      'Configuration is pinned to a detached revision. Run kitto setup --ref TAG to switch a Kitto-created checkout to another snapshot.',
    );
  }
  if (git(state.source, ['status', '--porcelain']))
    throw new Error('Source has local changes. Commit or resolve them before update; nothing was stashed or reset.');
  const branch = git(state.source, ['symbolic-ref', '--short', 'HEAD']);
  const upstream = upstreamOf(state, branch);
  const remote = git(state.source, ['config', `branch.${branch}.remote`]);
  const ref = git(state.source, ['config', `branch.${branch}.merge`]);
  if (remote === '.') throw new Error('A remote-tracking branch is required for update.');
  const before = sourceRevision(state.source).commit;
  if (!apply) {
    const head = run('git', ['-C', state.source, 'ls-remote', remote, ref], { capture: true, timeout: GIT_NETWORK_TIMEOUT_MS })
      .split('\n')[0]
      ?.split(/\s+/)[0];
    console.log(
      `Configuration ${branch}: local ${before.slice(0, 7)}; remote ${head ? head.slice(0, 7) : '(no matching ref)'} (not fetched).`,
    );
    return { updated: false, remoteAhead: Boolean(head && head !== before) };
  }
  git(state.source, ['fetch', remote]);
  const isAncestor = (earlier: string, later: string) =>
    spawnSync('git', ['-C', state.source, 'merge-base', '--is-ancestor', earlier, later], { stdio: 'ignore', timeout: 30_000 }).status ===
    0;
  if (!isAncestor(before, upstream) && !isAncestor(upstream, before)) {
    throw new Error(
      `The remote branch ${upstream} and the local branch ${branch} have diverged (neither is an ancestor of the other). Kitto only fast-forwards; reconcile manually (for example git pull --rebase) and retry. Nothing was changed.`,
    );
  }
  git(state.source, ['pull', '--ff-only']);
  const after = sourceRevision(state.source).commit;
  console.log(
    after === before
      ? `Configuration ${branch} is already at ${after.slice(0, 7)}.`
      : `Configuration ${branch} fast-forwarded ${before.slice(0, 7)} -> ${after.slice(0, 7)}.`,
  );
  await validateSource(state);
  return { updated: true, remoteAhead: after !== before };
}

export async function update(args: string[] = []): Promise<void> {
  if (args.includes('--check') && args.includes('--apply')) throw new Error('Choose either --check or --apply for update.');
  if (args.includes('--include-private') && args.includes('--no-include-private'))
    throw new Error('Choose either --include-private or --no-include-private for update.');
  if (args.includes('--dotfiles') && args.includes('--no-dotfiles'))
    throw new Error('Choose either --dotfiles or --no-dotfiles for update.');
  const allowedFlags = [
    '--check',
    '--apply',
    '--include-private',
    '--no-include-private',
    '--dotfiles',
    '--no-dotfiles',
    '--rebuild',
    '--skip-pull',
    '--verbose',
    '--adopt',
    '--with-vault',
  ];
  const unknown = args.filter((flag: string) => !allowedFlags.includes(flag));
  if (unknown.length) throw new Error(`Unknown update option: ${unknown[0]}. Read the Kitto skill.`);
  const apply = args.includes('--apply');
  const forceRebuild = args.includes('--rebuild');
  const skipPull = args.includes('--skip-pull');
  const verbose = args.includes('--verbose');
  const adopt = args.includes('--adopt');
  const withVault = args.includes('--with-vault');
  const isHandoff = process.env[SELF_UPDATE_HANDOFF_ENV] === '1';
  const includePrivate = args.includes('--include-private') ? true : args.includes('--no-include-private') ? false : undefined;
  const dotfiles = args.includes('--dotfiles') ? true : args.includes('--no-dotfiles') ? false : undefined;
  const home = kittoHome();
  const state = await loadKittoState(home, { dryRun: true }).catch((error: NodeJS.ErrnoException): null => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!state || !state.source) throw new Error(`Kitto is not set up in ${home}. Run kitto setup first.`);
  if (state.detached || state.removing)
    throw new Error('Kitto is detached or removal is incomplete. Use setup to reconnect, or finish remove.');
  let sourceShort: string | null = null;
  if (await present(state.source)) {
    try {
      sourceShort = sourceRevision(state.source).commit.slice(0, 7);
    } catch {}
  }
  console.log(`Kitto update${sourceShort ? ` (source ${sourceShort})` : ''}${apply ? '' : ' preview (no writes)'}.`);
  let handoffEntry: string | undefined;
  const work = async () => {
    if (includePrivate !== undefined) state.includePrivate = includePrivate;
    if (dotfiles !== undefined) state.dotfiles = dotfiles;
    await backfillSource(state);
    const sourceResult =
      skipPull && apply ? (await validateSource(state), { updated: true, remoteAhead: false }) : await updateSource(state, apply);
    if (apply) await loadKittoState(home);
    if (!sourceResult.updated) {
      let sourcePlan: SourceRuntimePlan | undefined;
      if (await present(state.source)) {
        await syncSourceLocation(state, false);
        const plan = await configurationPlan(state, { adopt });
        await deploy(state, false, plan, { verbose, adopt });
        sourcePlan = await planSourceRuntimeBuild(state, { forceRebuild });
      }
      await refreshRuntime(state, false, sourcePlan, sourceResult.remoteAhead);
      if (withVault) {
        const vaultSummary = await summarizeMemoryVault({ home });
        if (vaultSummary?.initialized) {
          const vaultPlan = await planMemorySync({ home });
          for (const line of formatMemorySyncPlan(vaultPlan, false)) console.log(`vault: ${line}`);
        } else {
          console.log(`vault: not initialized (${vaultSummary?.dir ?? join(home, 'vault')}); skipping.`);
        }
      }
      console.log(
        'Preview only: restore the checkout if missing, fetch and fast-forward the source branch, refresh the Kitto runtime copy, then deploy configuration, skills and MCP. No writes.',
      );
      return;
    }
    const sourcePlan = await planSourceRuntimeBuild(state, { forceRebuild });
    const fromInstalledRuntime = sameLocation(packageRoot, join(home, 'runtime'));
    if (fromInstalledRuntime && !isHandoff && sourcePlan.isKittoSource && sourcePlan.needsRefresh) {
      const builtEntry = buildSourceRuntime(state.source, sourcePlan, state.toolNode?.path);
      if (sourcePlan.lockHash) state.sourceLockHash = sourcePlan.lockHash;
      if (sourcePlan.sourceCodeHash) state.sourceBuildHash = sourcePlan.sourceCodeHash;
      await saveKittoState(home, state);
      handoffEntry = builtEntry;
      return;
    }
    await syncSourceLocation(state, true);
    const plan = await configurationPlan(state, { adopt });
    const pending = await refreshRuntime(state, true, sourcePlan);
    try {
      await deploy(state, true, plan, { verbose, adopt });
    } catch (error) {
      if (pending)
        console.error(
          `kitto: runtime ${pending.hash.slice(0, 7)} stays unverified because the deployment did not finish. ` +
            'Rerun `kitto update --apply` to finish, or `kitto setup --recover` to return to the previous runtime.',
        );
      throw error;
    }
    await finalizeRuntime(state, pending, sourcePlan);
    const commit = sourceRevision(state.source).commit.slice(0, 7);
    const runtimeLabel = state.runtimeCommit ? state.runtimeCommit.slice(0, 7) : (state.runtimeHash?.slice(0, 7) ?? 'installed');
    console.log(`Kitto update complete: runtime ${runtimeLabel}, configuration ${commit}. Restart native hosts to load new plugin code.`);
  };
  if (apply) await locked(home, work);
  else await work();
  if (handoffEntry) {
    const nodeBin = state.toolNode?.path && existsSync(state.toolNode.path) ? state.toolNode.path : process.execPath;
    const forwardArgs = ['update', '--apply', '--skip-pull'];
    if (includePrivate === true) forwardArgs.push('--include-private');
    else if (includePrivate === false) forwardArgs.push('--no-include-private');
    if (dotfiles === true) forwardArgs.push('--dotfiles');
    else if (dotfiles === false) forwardArgs.push('--no-dotfiles');
    if (verbose) forwardArgs.push('--verbose');
    if (adopt) forwardArgs.push('--adopt');
    if (withVault) forwardArgs.push('--with-vault');
    const result = spawnSync(nodeBin, [handoffEntry, ...forwardArgs], {
      stdio: 'inherit',
      env: { ...process.env, [SELF_UPDATE_HANDOFF_ENV]: '1' },
    });
    if (result.error) throw result.error;
    if ((result.status ?? 1) !== 0) {
      throw new Error(`Self-update handoff failed with exit code ${result.status ?? 1}.`);
    }
    return;
  }
  if (apply && withVault) {
    const vaultSummary = await summarizeMemoryVault({ home });
    if (!vaultSummary?.initialized) {
      console.log(`vault: not initialized (${vaultSummary?.dir ?? join(home, 'vault')}); skipping.`);
    } else {
      const vaultPlan = await planMemorySync({ home });
      const vaultRes = await applyMemorySync(vaultPlan);
      for (const line of formatMemorySyncPlan(vaultPlan, true)) console.log(`vault: ${line}`);
      if (vaultRes.mergedJsonlFiles.length) console.log(`vault: merged JSONL: ${vaultRes.mergedJsonlFiles.join(', ')}`);
      if (vaultRes.conflicts.length) console.log(`vault: conflict files preserved: ${vaultRes.conflicts.join(', ')}`);
      if (vaultRes.pushed) console.log(`vault: pushed ${vaultPlan.branch}.`);
      else if (vaultRes.commit) console.log(`vault: at ${vaultRes.commit.slice(0, 7)}.`);
    }
  }
}

const bootstrapMarker = (source: string) => join(source, '.git', 'kitto-bootstrap.json');

async function cloneSource(home: string, source: string, url: string, ref?: string): Promise<void> {
  const staging = await mkdtemp(join(home, 'config.clone-'));
  try {
    run('git', ['clone', ...(ref ? ['--branch', ref] : []), '--', url, staging]);
    await atomicJson(bootstrapMarker(staging), { url, ref: ref ?? null });
    if (await present(source)) throw new Error(`Configuration destination already exists: ${source}`);
    await rename(staging, source);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function setup(options: KittoOptions = {}): Promise<void> {
  const boundary = options['routing-boundary'],
    routingRoutes = options['routing-routes'];
  if (routingRoutes !== undefined && boundary === undefined) throw new Error('--routing-routes requires --routing-boundary custom.');
  const home = kittoHome(),
    statePath = join(home, 'state.json');
  if (options.recover) {
    const dryRun = options['dry-run'] === true;
    const work = async () => recover(await loadKittoState(home, { dryRun }), !dryRun);
    return options['dry-run'] ? work() : locked(home, work);
  }
  const readState = () =>
    readFile(statePath, 'utf8').catch((error: NodeJS.ErrnoException): null => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  const baseline = await readState();
  const old: Partial<State> = baseline ? await loadKittoState(home, { dryRun: true }) : {};
  const agents = options.agents ? [...new Set([...(old.agents || []), ...options.agents])] : old.agents || HOST_NAMES.filter(availableHost);
  if (!agents.length)
    throw new Error(`No agent detected. Select --agents ${HOST_NAMES.join(',')}; add --install-agents to install missing CLIs.`);
  const dshProfile = validateDshProfile(options['dsh-profile'] ?? old.dshProfile ?? 'web');
  if (options['dsh-profile'] && !agents.includes(HOST_SPECS.dsh.name)) throw new Error('--dsh-profile requires DSH.');
  const pnpmAvailable = () => {
    const env = globalToolEnv(process.env, old.toolNode?.path);
    return available('pnpm', env, globalToolCwd(env));
  };
  const installPnpm = agents.includes(HOST_SPECS.dsh.name) && !isDesktopProfile(dshProfile) && !pnpmAvailable();
  if (installPnpm && !options['install-agents'])
    throw new Error('DSH native plugin operations require pnpm on PATH. Add --install-agents to install the missing prerequisite.');
  if (installPnpm) console.log('Install missing DSH prerequisite: pnpm');
  if (!available('git')) throw new Error('git is required.');
  if (old.agents?.includes(HOST_SPECS.dsh.name) && !old.detached && dshProfile !== (old.dshProfile || 'web')) {
    throw new Error('Detach the existing Kitto integration before selecting a different DSH profile.');
  }
  const requested = options.source || old.source || defaultSource;
  const local = existsSync(requested);
  const source = local
    ? await realpath(requested)
    : join(
        await realpath(home).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return home;
          throw error;
        }),
        'config',
      );
  if (old.source && source !== old.source) {
    const sameSource = basename(source) === basename(old.source) && sameLocation(dirname(source), dirname(old.source));
    if (!sameSource)
      throw new Error('This installation already has a source. Keep it or use a separate KITTO_HOME; source switching is not implicit.');
  }
  if (!local && !isGitUrl(requested)) throw new Error('Source must be an existing checkout or HTTPS/SSH Git URL.');
  let switchTag = false,
    ownedSource = false;
  const markerPath = bootstrapMarker(source);
  if (options.ref && (await present(markerPath))) {
    const marker: BootstrapMarker = await json(markerPath);
    const origin = git(source, ['config', '--local', '--get', 'remote.origin.url']);
    ownedSource = (local || requested === marker.url) && origin === marker.url;
    switchTag =
      ownedSource &&
      (marker.ref !== options.ref || (Boolean(old.source) && git(source, ['rev-parse', '--abbrev-ref', 'HEAD']) !== options.ref));
    if (switchTag) {
      if (!local && (await realpath(source)) !== source) throw new Error('Kitto checkout is a symlink. Preserved.');
      git(source, ['check-ref-format', `refs/tags/${options.ref}`]);
      if (sourceRevision(source).dirty) throw new Error('Source has local changes. Commit or resolve them before switching tags.');
    }
  }
  let resume = false;
  if (!local && (await present(source))) {
    if ((await present(bootstrapMarker(source))) && (await realpath(source)) === source) {
      const marker = await json(bootstrapMarker(source));
      resume =
        marker.url === requested &&
        (switchTag || marker.ref === (options.ref ?? null)) &&
        git(source, ['config', '--local', '--get', 'remote.origin.url']) === requested;
    }
    if (!resume)
      throw new Error(`Unregistered checkout already exists at ${source}. Inspect it and rerun with --source ${shellQuote(source)}.`);
    console.log(`Resume setup from Kitto checkout: ${source}`);
  }
  if (local && options.ref && !ownedSource)
    throw new Error('Switch tags only in a Kitto-created checkout. For your own checkout, use Git.');
  const marker: BootstrapMarker | undefined = (await present(markerPath))
    ? await json(markerPath).catch((): undefined => undefined)
    : undefined;
  const sourceUrl = local ? marker?.url : requested;
  const sourceRef: string | null = options.ref ?? marker?.ref ?? old.sourceRef ?? null;
  console.log(`Global setup: ${agents.join(', ')}; source: ${requested}; Kitto home: ${home}`);
  const checkedAgents = agents.filter((name) => !(name === HOST_SPECS.dsh.name && isDesktopProfile(dshProfile)));
  checkSelectedHosts(checkedAgents, options['install-agents']);
  const includePrivate =
    options['include-private'] === true ? true : options['no-include-private'] === true ? false : old.includePrivate === true;
  const dotfiles = options.dotfiles === true ? true : options['no-dotfiles'] === true ? false : old.dotfiles === true;
  const state: State = {
    ...old,
    schema: CURRENT_SCHEMA as 2,
    ready: false,
    detached: false,
    removing: false,
    removedAgents: [],
    source,
    agents,
    dshProfile,
    includePrivate,
    dotfiles,
    sourceUrl: sourceUrl || old.sourceUrl,
    sourceRef,
    pendingRuntime: undefined,
    agentsHome:
      old.agentsHome ||
      resolve(
        (agents.includes(HOST_SPECS.pi.name) && process.env.PI_AGENTS_DIR) ||
          (agents.includes(HOST_SPECS.dsh.name) && process.env.DSH_AGENTS_HOME) ||
          join(homedir(), '.agents'),
      ),
    piHome: old.piHome || resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent')),
    codexHome: old.codexHome || resolve(process.env.CODEX_HOME || join(homedir(), '.codex')),
    dshHome: old.dshHome || resolve(process.env.DSH_HOME || join(homedir(), '.dsh')),
    agyHome: old.agyHome || resolve(process.env.AGY_HOME || join(homedir(), '.gemini/config')),
    claudeHome: old.claudeHome || resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')),
    version: (await json(join(packageRoot, 'package.json'))).version,
  };
  if (options.serviceSetup === true) {
    if (boundary !== undefined) throw new Error('Do not copy a local routing boundary to a service account.');
    state.routingInstallKind = 'service';
  } else if (boundary !== undefined) {
    if (old.routingInstallKind === 'service' && boundary !== 'skip')
      throw new Error('Routing is not supported for a Kitto service account.');
    state.routingInstallKind = old.routingInstallKind === 'service' ? 'service' : 'local';
    const applied = setRoutingBoundary(state, boundary, routingRoutes);
    console.log(`Local model routing boundary: ${applied.mode}`);
  }
  if (options.keepExistingSkills === true) state.keepExistingSkills = true;
  if (agents.includes(HOST_SPECS.codex.name) && !sameLocation(state.agentsHome, resolve(homedir(), '.agents'))) {
    throw new Error(
      'Codex discovers shared skills in ~/.agents. Use that common root for PI_AGENTS_DIR / DSH_AGENTS_HOME when selecting Codex.',
    );
  }
  if (agents.includes(HOST_SPECS.agy.name) && !sameLocation(state.agentsHome, resolve(homedir(), '.agents'))) {
    throw new Error(
      'Antigravity CLI (agy) discovers shared skills in ~/.agents. Use that common root for PI_AGENTS_DIR / DSH_AGENTS_HOME when selecting agy.',
    );
  }
  if (agents.includes(HOST_SPECS.dsh.name) && process.env.DSH_AGENTS_HOME && !sameLocation(process.env.DSH_AGENTS_HOME, state.agentsHome)) {
    throw new Error('DSH_AGENTS_HOME and the shared skill root differ. Use the same root so native DSH sessions can discover your skills.');
  }
  if (agents.includes(HOST_SPECS.dsh.name)) {
    if (isDesktopProfile(dshProfile)) {
      console.log(`DSH profile: ${dshProfile} (global-only; managed by the Desktop app)`);
      reportDesktopProbe(probeDesktopProfile({ dshHome: state.dshHome }));
      console.log(desktopProfileNotice);
    } else {
      const builtIn = ['web', 'headless', 'sdk', 'sdk-minimal', 'acp'];
      if (!builtIn.includes(dshProfile) && !(await present(join(stateHome(state, 'dshHome'), 'profiles', dshProfile, 'package.json')))) {
        throw new Error(`Initialize the native DSH profile ${dshProfile} before setup.`);
      }
      console.log(`DSH profile: ${dshProfile}`);
    }
  }
  if (options['dry-run']) {
    if (switchTag) console.log(`Would switch the Kitto checkout to tag ${options.ref} and deploy it.`);
    else if (local || resume) {
      await validateSource(state);
      await deploy(state, false, undefined, { adopt: options.adopt === true });
    }
    console.log(
      isDesktopProfile(dshProfile)
        ? 'Preview only: clone if needed, persist Kitto runtime, deploy global rules and skills; the app-managed DSH desktop bundle and scopes stay untouched. No writes.'
        : 'Preview only: clone if needed, persist Kitto runtime, deploy selected configuration and skills, register native integrations. No writes.',
    );
    return;
  }
  await locked(home, async () => {
    if ((await readState()) !== baseline) throw new Error('Kitto installation changed during setup. Run the same command again.');
    if (baseline) await loadKittoState(home);
    if (installPnpm) {
      const env = globalToolEnv(process.env, old.toolNode?.path);
      const cwd = globalToolCwd(env);
      run('npm', ['install', '--global', 'pnpm'], { env, ...(cwd ? { cwd } : {}) });
      if (!pnpmAvailable())
        throw new Error('pnpm was installed but cannot run. Check PATH and allow pnpm native-binary install scripts, then rerun setup.');
    }
    installMissingHosts(checkedAgents);
    if (!local && !resume) await cloneSource(home, source, requested, options.ref);
    if (switchTag) {
      if (sourceRevision(source).dirty) throw new Error('Source has local changes. Commit or resolve them before switching tags.');
      git(source, ['fetch', '--no-tags', 'origin', `refs/tags/${options.ref}`]);
      const commit = git(source, ['rev-parse', 'FETCH_HEAD^{commit}']);
      git(source, ['checkout', '--no-overwrite-ignore', '--detach', commit]);
      await atomicJson(bootstrapMarker(source), { ...(await json(bootstrapMarker(source)).catch(() => ({}))), ref: options.ref });
    }
    await validateSource(state);
    const sourcePlan = await planSourceRuntimeBuild(state);
    const plan = await configurationPlan(state, { adopt: options.adopt === true });
    await installRuntime(home, old, stateHome(state, 'agentsHome'));
    if (sourcePlan.isKittoSource) {
      state.runtimeCommit = sourceRevision(state.source).commit;
      if (sourcePlan.sourceCodeHash) {
        state.runtimeSourceHash = sourcePlan.sourceCodeHash;
        state.sourceBuildHash = sourcePlan.sourceCodeHash;
      }
      if (sourcePlan.lockHash) state.sourceLockHash = sourcePlan.lockHash;
    }
    await saveKittoState(home, state);
    await deploy(state, true, plan, { adopt: options.adopt === true });
  });
  console.log(
    isDesktopProfile(dshProfile)
      ? 'Kitto setup complete. Fully quit and reopen DeepSeek Harness Desktop to load the deployed global rules and skills; ask the Kitto skill to maintain configuration.'
      : 'Kitto setup complete. Start your agent with its native command; ask the Kitto skill to maintain configuration.',
  );
}

export async function maintain(args: string[]): Promise<void> {
  const [operation = 'status', ...flags] = args;
  if (operation === 'hosts') return hostsCommand(flags);
  if (operation === 'upgrade') return upgradeCommand(flags);
  const allowed: Record<string, string[]> = {
    status: [],
    versions: ['--online', '--json'],
    sync: ['--apply', '--dotfiles', '--no-dotfiles', '--verbose', '--adopt'],
    update: [
      '--check',
      '--apply',
      '--include-private',
      '--no-include-private',
      '--dotfiles',
      '--no-dotfiles',
      '--rebuild',
      '--skip-pull',
      '--verbose',
      '--adopt',
      '--with-vault',
    ],
    export: ['--apply'],
    deps: ['--apply'],
    recover: ['--apply'],
    remove: ['--apply'],
  };
  if (!allowed[operation] || flags.some((flag: string) => !allowed[operation].includes(flag)))
    throw new Error('Unsupported maintenance operation or flag. Read the Kitto skill.');
  if (operation === 'update') return update(flags);
  const home = kittoHome();
  const apply = flags.includes('--apply');
  const state = await loadKittoState(home, { dryRun: true });
  const migrateThen = (work: () => Promise<void>) => async () => {
    await loadKittoState(home);
    return work();
  };
  if (operation === 'status' && (state.detached || state.removing || !state.source || !(await present(state.source)))) {
    const memoryVault = await summarizeMemoryVault({ home });
    console.log(JSON.stringify(memoryVault ? { ...state, memoryVault } : state, null, 2));
    return;
  }
  if (!state.source) throw new Error(`Kitto is not set up in ${home}. Run kitto setup first.`);
  if (operation === 'recover' || operation === 'remove') {
    const work = () => (operation === 'recover' ? recover(state, apply) : remove(state, apply));
    if (apply) await locked(home, migrateThen(work));
    else await work();
    return;
  }
  if (state.detached || state.removing)
    throw new Error('Kitto is detached or removal is incomplete. Use setup to reconnect, or finish remove.');
  await validateSource(state);
  if (operation === 'status') {
    const memoryVault = await summarizeMemoryVault({ home });
    console.log(
      JSON.stringify(
        {
          ...state,
          checkout: sourceRevision(state.source),
          git: git(state.source, ['status', '--short', '--branch']),
          ...(memoryVault ? { memoryVault } : {}),
        },
        null,
        2,
      ),
    );
    const toolStatus = await toolNodeStatus(state);
    console.log(`tool-node ${toolStatus.state}: ${toolStatus.target}`);
    if (toolStatus.remediation) console.log(`tool-node remediation: ${toolStatus.remediation}`);
    const cliEntries = await cliEntryStatus(state);
    for (const cli of cliEntries) {
      console.log(`cli ${cli.state}: ${cli.target} (${cli.onPath ? 'on PATH' : 'not on PATH'})`);
      if (cli.remediation) console.log(`cli remediation: ${cli.remediation}`);
    }
    const resolvedKitto = executable('kitto');
    const managedTargets = cliEntries.filter((entry) => entry.state === 'ready').map((entry) => entry.target);
    if (resolvedKitto && managedTargets.length > 0 && !managedTargets.some((target) => sameLocation(resolvedKitto, target))) {
      console.log(
        `cli shadow warning: PATH resolves kitto to ${resolvedKitto} instead of ${managedTargets[0]}. Run \`npm uninstall -g @phyzess/kitto\` if a legacy npm global install is shadowing Kitto.`,
      );
    }
    const currentSourceCommit = sourceRevision(state.source).commit;
    if (state.runtimeCommit) {
      const aligned = state.runtimeCommit === currentSourceCommit;
      console.log(
        `runtime commit: ${state.runtimeCommit.slice(0, 7)} (${aligned ? 'matches source' : `source is ${currentSourceCommit.slice(0, 7)}; run kitto update --apply`})`,
      );
    }
    const pathNode = pathNodeVersion();
    if (pathNode && !meetsBaseline(pathNode, engineFloor()))
      console.log(
        `path node: v${pathNode} (below the Node ${engineFloor()} floor; kitto-node and the kitto entry use the recorded tool Node)`,
      );
    renderConfigurationPlan(await configurationPlan(state, { allowConflicts: true }), { verbose: true });
    for (const tool of await dependencyPlan(state))
      console.log(`dependency ${tool.available ? 'available' : 'missing'}: ${tool.name} (${tool.reason})`);
    await reportCodeGraphIndexes(state);
    if (memoryVault) console.log(formatMemoryVaultSummary(memoryVault));
    await printMcpParity(state);
    if (state.agents.includes(HOST_SPECS.pi.name)) adapterFor(state, 'pi').status(state);
  } else if (operation === 'versions') {
    console.log(JSON.stringify(await versionReport(state, flags.includes('--online'), treeHash), null, 2));
  } else {
    const work = async () => {
      if (operation === 'deps') await installDependencies(state, apply);
      else if (operation === 'export') {
        if (!state.agents.includes(HOST_SPECS.pi.name))
          throw new Error('Pi export requires a Pi installation. Edit shared skills in the source checkout.');
        adapterFor(state, 'pi').exportConfig(state, apply);
      } else {
        if (flags.includes('--dotfiles') && flags.includes('--no-dotfiles'))
          throw new Error('Choose either --dotfiles or --no-dotfiles for sync.');
        if (flags.includes('--dotfiles')) state.dotfiles = true;
        else if (flags.includes('--no-dotfiles')) state.dotfiles = false;
        await deploy(state, apply, undefined, { verbose: flags.includes('--verbose'), adopt: flags.includes('--adopt') });
      }
    };
    if (apply) await locked(home, migrateThen(work));
    else await work();
  }
}
