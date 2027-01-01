import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  dependencyPlan,
  executable,
  isPipExternallyManaged,
  npmSpec,
  npxPackage,
  optionalJson,
  pipInstallArgs,
  piServers,
} from './dependencies.ts';
import { isDesktopProfile } from './dsh-profile.ts';
import { HOST_SPECS } from './hosts/registry.ts';
import { kittoHome } from './kitto-home.ts';
import { sameLocation } from './paths.ts';
import { listSharedPackages } from './pi-settings.ts';
import { stateHome } from './state-homes.ts';
import { compareVersions, readVersion } from './version-order.ts';
import { globalToolCwd, globalToolEnv } from './tool-node.ts';
import type { HostName, State } from '../types/kitto.d.ts';

export type CapabilityCategory = 'hosts' | 'pi-packages' | 'mcp' | 'deps' | 'tools' | 'skills';
export const CAPABILITY_CATEGORIES: readonly CapabilityCategory[] = ['hosts', 'pi-packages', 'mcp', 'deps', 'tools', 'skills'] as const;

export type UpgradeActionKind = 'upgrade' | 'install' | 'delegated' | 'up-to-date' | 'manual' | 'unreadable';

export interface UpgradeAction {
  category: CapabilityCategory;
  name: string;
  package?: string;
  channel: string;
  current: string | null;
  target: string | null;
  action: UpgradeActionKind;
  command?: string[];
  reason: string;
}

export type HostCliProbe = { status: 'missing' } | { status: 'unreadable'; detail: string } | { status: 'found'; current: string };

export interface CapabilityProbeDeps {
  queryLatestNpm?: (pkg: string) => Promise<string | null>;
  probeCli?: (name: HostName) => HostCliProbe;
  hasExecutable?: (name: string) => boolean;
  isPipExternallyManaged?: () => boolean;
  capabilitiesPath?: string;
}

export interface DeclaredTool {
  name: string;
  version?: string[];
  check?: string[];
  upgrade: string[];
}

export interface LocalCapabilitiesManifest {
  tools: DeclaredTool[];
  skillRepos: string[];
  skillScanDirs: string[];
}

export interface CollectCapabilitiesOptions {
  categories: CapabilityCategory[];
  target?: string;
  version?: string;
  offline?: boolean;
}

/**
 * Verified native self-update commands (R4/R5):
 * - pi 1.11.0: `pi update --help` -> `pi update --self`
 * - codex 0.172.0: `codex update --help` -> `codex update`
 * - agy 1.6.4: `agy --help` -> `agy update`
 * - claude 2.1.347: `claude update --help` -> `claude update`
 */
export function nativeHostUpdateCommand(name: HostName): string[] | undefined {
  switch (name) {
    case 'pi':
      return ['pi', 'update', '--self'];
    case 'codex':
      return ['codex', 'update'];
    case 'agy':
      return ['agy', 'update'];
    case 'claude':
      return ['claude', 'update'];
    default:
      return undefined;
  }
}

export function probeHostCli(name: HostName): HostCliProbe {
  const probe = name === 'codex' ? mkdtempSync(join(tmpdir(), 'kitto-codex-upgrade-')) : null;
  try {
    const env = globalToolEnv(probe ? { ...process.env, CODEX_HOME: probe } : process.env);
    const cwd = globalToolCwd(env);
    const result = spawnSync(name, ['--version'], {
      encoding: 'utf8',
      timeout: 8000,
      env,
      ...(cwd ? { cwd } : {}),
    });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { status: 'missing' };
    if (result.error) return { status: 'unreadable', detail: result.error.message };
    if (result.status !== 0) {
      const detail = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim().split('\n')[0];
      return { status: 'unreadable', detail: detail || `exit ${result.status}` };
    }
    const output = (result.stdout ?? '').trim();
    const current = readVersion(output);
    return current ? { status: 'found', current } : { status: 'unreadable', detail: output.split('\n')[0] || 'empty version output' };
  } finally {
    if (probe) rmSync(probe, { recursive: true, force: true });
  }
}

export async function defaultQueryLatestNpm(pkg: string): Promise<string | null> {
  if (process.env.KITTO_OFFLINE === '1') return null;
  const url = `https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return null;
    const data = (await response.json()) as { version?: unknown };
    return typeof data.version === 'string' && data.version ? data.version : null;
  } catch {
    return null;
  }
}

async function collectHosts(
  state: State,
  { target, version, offline }: { target?: string; version?: string; offline?: boolean },
  deps: Required<CapabilityProbeDeps>,
): Promise<UpgradeAction[]> {
  const actions: UpgradeAction[] = [];
  const agents = target ? state.agents.filter((name) => name === target || HOST_SPECS[name].package === target) : state.agents;
  for (const name of agents) {
    const spec = HOST_SPECS[name];
    const desktop = name === 'dsh' && isDesktopProfile(state.dshProfile);
    if (desktop) {
      if (version) {
        throw new Error(
          'The DSH desktop profile is app-managed; Kitto never installs or pins its CLI. Upgrade it in DeepSeek Harness Desktop.',
        );
      }
      actions.push({
        category: 'hosts',
        name,
        package: spec.package,
        channel: 'app-managed',
        current: null,
        target: null,
        action: 'manual',
        reason: 'app-managed by DeepSeek Harness Desktop; upgrade through DeepSeek Harness Desktop',
      });
      continue;
    }

    if (spec.installer === 'native' && version) {
      throw new Error(`${name} is natively managed; Kitto never installs or pins its CLI via npm. Upgrade it with its own updater.`);
    }

    const probe = deps.probeCli(name);
    if (probe.status === 'unreadable') {
      actions.push({
        category: 'hosts',
        name,
        package: spec.package,
        channel: spec.channel,
        current: null,
        target: version ?? null,
        action: 'unreadable',
        reason: `cannot read version (${probe.detail})`,
      });
      continue;
    }

    if (version) {
      const command = ['npm', 'install', '--global', `${spec.package}@${version}`];
      if (probe.status === 'missing') {
        actions.push({
          category: 'hosts',
          name,
          package: spec.package,
          channel: 'npm-global',
          current: null,
          target: version,
          action: 'install',
          command,
          reason: `not installed; --apply installs ${version}`,
        });
      } else if (probe.current === version) {
        actions.push({
          category: 'hosts',
          name,
          package: spec.package,
          channel: 'npm-global',
          current: probe.current,
          target: version,
          action: 'up-to-date',
          reason: `already at requested version ${version}`,
        });
      } else {
        actions.push({
          category: 'hosts',
          name,
          package: spec.package,
          channel: 'npm-global',
          current: probe.current,
          target: version,
          action: 'upgrade',
          command,
          reason: `explicit --version pin (${probe.current} -> ${version})`,
        });
      }
      continue;
    }

    if (spec.channel === 'native-self-update') {
      if (probe.status === 'missing') {
        if (spec.installer === 'native') {
          actions.push({
            category: 'hosts',
            name,
            package: spec.package,
            channel: spec.channel,
            current: null,
            target: null,
            action: 'manual',
            reason: `not found; install ${spec.package} natively`,
          });
        } else {
          actions.push({
            category: 'hosts',
            name,
            package: spec.package,
            channel: 'npm-global',
            current: null,
            target: null,
            action: 'install',
            command: ['npm', 'install', '--global', spec.package],
            reason: 'not installed; --apply installs via npm',
          });
        }
        continue;
      }
      const command = nativeHostUpdateCommand(name)!;
      actions.push({
        category: 'hosts',
        name,
        package: spec.package,
        channel: spec.channel,
        current: probe.current,
        target: null,
        action: 'delegated',
        command,
        reason: `delegated: ${command.join(' ')}`,
      });
      continue;
    }

    // npm-global channel (e.g. dsh web/headless)
    const latest = offline ? null : await deps.queryLatestNpm(spec.package);
    if (probe.status === 'missing') {
      const pkgSpec = latest ? `${spec.package}@${latest}` : spec.package;
      actions.push({
        category: 'hosts',
        name,
        package: spec.package,
        channel: spec.channel,
        current: null,
        target: latest,
        action: 'install',
        command: ['npm', 'install', '--global', pkgSpec],
        reason: latest ? `not installed; --apply installs ${latest}` : 'not installed; --apply installs via npm',
      });
      continue;
    }
    if (!latest) {
      actions.push({
        category: 'hosts',
        name,
        package: spec.package,
        channel: spec.channel,
        current: probe.current,
        target: null,
        action: 'manual',
        reason: 'upstream npm latest unavailable (offline or registry timeout); pass --version <exact> to pin',
      });
      continue;
    }
    const order = compareVersions(probe.current, latest);
    if (order === null) {
      actions.push({
        category: 'hosts',
        name,
        package: spec.package,
        channel: spec.channel,
        current: probe.current,
        target: latest,
        action: 'manual',
        reason: `cannot compare installed ${probe.current} with npm latest ${latest}; pass --version <exact> to pin`,
      });
    } else if (order < 0) {
      actions.push({
        category: 'hosts',
        name,
        package: spec.package,
        channel: spec.channel,
        current: probe.current,
        target: latest,
        action: 'upgrade',
        command: ['npm', 'install', '--global', `${spec.package}@${latest}`],
        reason: `upgrade available (${probe.current} -> ${latest})`,
      });
    } else if (order === 0) {
      actions.push({
        category: 'hosts',
        name,
        package: spec.package,
        channel: spec.channel,
        current: probe.current,
        target: latest,
        action: 'up-to-date',
        reason: `up to date (${latest})`,
      });
    } else {
      actions.push({
        category: 'hosts',
        name,
        package: spec.package,
        channel: spec.channel,
        current: probe.current,
        target: latest,
        action: 'up-to-date',
        reason: `installed ${probe.current} is newer than npm latest ${latest}; refusing silent downgrade (pass --version <exact> to pin)`,
      });
    }
  }
  return actions;
}

async function collectPiPackages(
  state: State,
  { target, offline }: { target?: string; offline?: boolean },
  deps: Required<CapabilityProbeDeps>,
): Promise<UpgradeAction[]> {
  if (!state.agents.includes('pi')) return [];
  const repoSettings = join(state.source, HOST_SPECS.pi.configDir, 'settings.json');
  const skipPath = join(state.source, HOST_SPECS.pi.configDir, 'local/packages.skip.txt');
  let specs: string[] = [];
  try {
    specs = listSharedPackages(repoSettings, skipPath).filter((item): item is string => Boolean(item));
  } catch {
    return [];
  }
  const piHome = stateHome(state, 'piHome');
  const piAvailable = deps.hasExecutable('pi');
  const actions: UpgradeAction[] = [];
  for (const spec of specs) {
    if (spec.startsWith('npm:')) {
      const [pkgName] = npmSpec(spec);
      if (target && target !== pkgName && target !== spec) continue;
      const manifest = await optionalJson(join(piHome, 'npm/node_modules', pkgName, 'package.json'));
      const current: string | null = typeof manifest.version === 'string' ? manifest.version : null;
      const latest = offline ? null : await deps.queryLatestNpm(pkgName);
      if (!piAvailable) {
        actions.push({
          category: 'pi-packages',
          name: pkgName,
          package: spec,
          channel: 'pi-update',
          current,
          target: latest,
          action: 'manual',
          reason: 'pi CLI not found on PATH',
        });
        continue;
      }
      if (!current) {
        actions.push({
          category: 'pi-packages',
          name: pkgName,
          package: spec,
          channel: 'pi-update',
          current: null,
          target: latest,
          action: 'install',
          command: ['pi', 'install', spec],
          reason: 'not installed',
        });
        continue;
      }
      if (latest) {
        const order = compareVersions(current, latest);
        if (order !== null && order < 0) {
          actions.push({
            category: 'pi-packages',
            name: pkgName,
            package: spec,
            channel: 'pi-update',
            current,
            target: latest,
            action: 'upgrade',
            command: ['pi', 'update', '--extension', spec],
            reason: `upgrade available (${current} -> ${latest})`,
          });
        } else {
          actions.push({
            category: 'pi-packages',
            name: pkgName,
            package: spec,
            channel: 'pi-update',
            current,
            target: latest,
            action: 'up-to-date',
            reason: order !== null && order > 0 ? `installed ${current} is newer than ${latest}` : `up to date (${current})`,
          });
        }
      } else {
        actions.push({
          category: 'pi-packages',
          name: pkgName,
          package: spec,
          channel: 'pi-update',
          current,
          target: null,
          action: 'delegated',
          command: ['pi', 'update', '--extension', spec],
          reason: `delegated: pi update --extension ${spec}`,
        });
      }
      continue;
    }
    if (target && target !== spec) continue;
    if (!piAvailable) {
      actions.push({
        category: 'pi-packages',
        name: spec,
        package: spec,
        channel: 'pi-update',
        current: null,
        target: null,
        action: 'manual',
        reason: 'pi CLI not found on PATH',
      });
      continue;
    }
    actions.push({
      category: 'pi-packages',
      name: spec,
      package: spec,
      channel: 'pi-update',
      current: null,
      target: null,
      action: 'delegated',
      command: ['pi', 'update', '--extension', spec],
      reason: `delegated: pi update --extension ${spec}`,
    });
  }
  return actions;
}

async function collectMcp(
  state: State,
  { target, offline }: { target?: string; offline?: boolean },
  deps: Required<CapabilityProbeDeps>,
): Promise<UpgradeAction[]> {
  const servers = state.agents.includes('pi')
    ? await piServers(state)
    : Object.fromEntries(
        Object.entries((await optionalJson(join(state.source, HOST_SPECS.pi.configDir, 'mcp.json'))).mcpServers || {}).filter(
          ([name, entry]: [string, any]) => !name.startsWith('_') && Boolean(entry?.command) && entry.enabled !== false,
        ),
      );
  const npmAvailable = deps.hasExecutable('npm');
  const actions: UpgradeAction[] = [];
  for (const [id, entry] of Object.entries(servers)) {
    const [pkg] = npxPackage(entry as { command?: string; args?: string[] });
    if (!pkg) continue;
    if (target && target !== id && target !== pkg) continue;
    const latest = offline ? null : await deps.queryLatestNpm(pkg);
    if (!npmAvailable) {
      actions.push({
        category: 'mcp',
        name: id,
        package: pkg,
        channel: 'npx-cache',
        current: null,
        target: latest,
        action: 'manual',
        reason: 'npm not found on PATH; cannot refresh npx cache',
      });
      continue;
    }
    const command = ['npm', 'exec', '--yes', '--package', latest ? `${pkg}@${latest}` : pkg, '--', 'node', '-e', ''];
    actions.push({
      category: 'mcp',
      name: id,
      package: pkg,
      channel: 'npx-cache',
      current: null,
      target: latest,
      action: 'delegated',
      command,
      reason: latest ? `refresh npx cache (latest ${latest})` : 'refresh npx cache',
    });
  }
  return actions;
}

async function collectDeps(
  state: State,
  { target, offline }: { target?: string; offline?: boolean },
  deps: Required<CapabilityProbeDeps>,
): Promise<UpgradeAction[]> {
  const plans = await dependencyPlan(state);
  const actions: UpgradeAction[] = [];
  for (const tool of plans) {
    if (target && target !== tool.name) continue;
    if (!tool.manager) {
      if (tool.available && tool.upgrade?.length) {
        if (tool.check?.length && !offline) {
          const [cCmd, ...cArgs] = tool.check;
          const res = spawnSync(cCmd, cArgs, { encoding: 'utf8', timeout: 10_000 });
          if (res.error) {
            actions.push({
              category: 'deps',
              name: tool.name,
              channel: 'self-update',
              current: tool.installed,
              target: tool.target,
              action: 'manual',
              reason: `${cCmd} check failed: ${res.error.message}`,
            });
            continue;
          }
          const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
          const firstLine = combined.split('\n').find(Boolean) ?? '';
          if (res.status === 0 && /(?<!\bnot\s+)(?:up[- ]to[- ]date|already (?:at )?latest|no update)/i.test(combined)) {
            actions.push({
              category: 'deps',
              name: tool.name,
              channel: 'self-update',
              current: tool.installed,
              target: tool.target,
              action: 'up-to-date',
              reason: firstLine || 'up to date',
            });
            continue;
          }
          actions.push({
            category: 'deps',
            name: tool.name,
            channel: 'self-update',
            current: tool.installed,
            target: tool.target,
            action: 'delegated',
            command: tool.upgrade,
            reason: firstLine ? `${firstLine} (delegated: ${tool.upgrade.join(' ')})` : `delegated: ${tool.upgrade.join(' ')}`,
          });
          continue;
        }
        actions.push({
          category: 'deps',
          name: tool.name,
          channel: 'self-update',
          current: tool.installed,
          target: tool.target,
          action: 'delegated',
          command: tool.upgrade,
          reason: `delegated: ${tool.upgrade.join(' ')}`,
        });
        continue;
      }
      actions.push({
        category: 'deps',
        name: tool.name,
        channel: 'manual',
        current: tool.installed,
        target: tool.target,
        action: tool.available ? 'up-to-date' : 'manual',
        reason: tool.available ? `available (${tool.reason})` : `missing (${tool.reason}); install separately`,
      });
      continue;
    }
    const installerBin = tool.manager === 'pip' ? 'python3' : tool.manager;
    if (!deps.hasExecutable(installerBin)) {
      actions.push({
        category: 'deps',
        name: tool.name,
        channel: tool.manager,
        current: tool.installed,
        target: tool.target,
        action: 'manual',
        reason: `missing installer ${installerBin}`,
      });
      continue;
    }
    if (!tool.available) {
      const command =
        tool.manager === 'mise'
          ? ['mise', 'use', '-g', tool.target ? `npm:${tool.name}@${tool.target}` : `npm:${tool.name}`]
          : tool.manager === 'pip'
            ? ['python3', ...pipInstallArgs(tool.name, { externallyManaged: deps.isPipExternallyManaged() })]
            : tool.manager === 'uv'
              ? ['uv', 'tool', 'install', tool.name]
              : ['brew', 'install', tool.name];
      actions.push({
        category: 'deps',
        name: tool.name,
        channel: tool.manager,
        current: tool.installed,
        target: tool.target,
        action: 'install',
        command,
        reason: `missing (${tool.reason})`,
      });
      continue;
    }
    if (tool.manager === 'mise') {
      if (tool.target) {
        actions.push({
          category: 'deps',
          name: tool.name,
          channel: 'mise',
          current: tool.installed,
          target: tool.target,
          action: 'up-to-date',
          reason: `pinned at ${tool.target}`,
        });
        continue;
      }
      const latest = offline ? null : await deps.queryLatestNpm(tool.name);
      if (tool.installed && latest) {
        const order = compareVersions(tool.installed, latest);
        if (order !== null && order < 0) {
          actions.push({
            category: 'deps',
            name: tool.name,
            channel: 'mise',
            current: tool.installed,
            target: latest,
            action: 'upgrade',
            command: ['mise', 'upgrade', `npm:${tool.name}`],
            reason: `upgrade available (${tool.installed} -> ${latest})`,
          });
        } else {
          actions.push({
            category: 'deps',
            name: tool.name,
            channel: 'mise',
            current: tool.installed,
            target: latest,
            action: 'up-to-date',
            reason: order !== null && order > 0 ? `installed ${tool.installed} is newer than ${latest}` : `up to date (${tool.installed})`,
          });
        }
      } else {
        actions.push({
          category: 'deps',
          name: tool.name,
          channel: 'mise',
          current: tool.installed,
          target: latest,
          action: 'delegated',
          command: ['mise', 'upgrade', `npm:${tool.name}`],
          reason: `delegated: mise upgrade npm:${tool.name}`,
        });
      }
      continue;
    }
    if (tool.manager === 'uv' && !tool.installed) {
      actions.push({
        category: 'deps',
        name: tool.name,
        channel: 'uv',
        current: null,
        target: null,
        action: 'manual',
        reason: 'available on PATH but not managed by uv; upgrade via its own installer',
      });
      continue;
    }
    const command =
      tool.manager === 'pip'
        ? ['python3', ...pipInstallArgs(tool.name, { upgrade: true, externallyManaged: deps.isPipExternallyManaged() })]
        : tool.manager === 'uv'
          ? ['uv', 'tool', 'upgrade', tool.name]
          : ['brew', 'upgrade', tool.name];
    actions.push({
      category: 'deps',
      name: tool.name,
      channel: tool.manager,
      current: tool.installed,
      target: null,
      action: 'delegated',
      command,
      reason: `delegated: ${command.join(' ')}`,
    });
  }
  return actions;
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.trim().length > 0);

async function loadLocalCapabilities(
  manifestPath: string,
): Promise<{ ok: true; manifest: LocalCapabilitiesManifest } | { ok: false; error: string }> {
  if (!existsSync(manifestPath)) {
    return { ok: true, manifest: { tools: [], skillRepos: [], skillScanDirs: [] } };
  }
  let parsed: unknown;
  try {
    parsed = await optionalJson(manifestPath, null);
  } catch (error) {
    return { ok: false, error: `invalid JSON in ${manifestPath}: ${(error as Error).message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: `${manifestPath} must contain a JSON object.` };
  }
  const obj = parsed as Record<string, unknown>;
  const tools: DeclaredTool[] = [];
  if (obj.tools !== undefined) {
    if (!Array.isArray(obj.tools)) return { ok: false, error: `${manifestPath}: "tools" must be an array.` };
    for (const [index, entry] of obj.tools.entries()) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, error: `${manifestPath}: tools[${index}] must be an object.` };
      }
      const raw = entry as Record<string, unknown>;
      if (typeof raw.name !== 'string' || !raw.name.trim()) {
        return { ok: false, error: `${manifestPath}: tools[${index}].name must be a non-empty string.` };
      }
      if (!isStringArray(raw.upgrade)) {
        return { ok: false, error: `${manifestPath}: tools[${index}].upgrade must be a non-empty string array.` };
      }
      if (raw.version !== undefined && !isStringArray(raw.version)) {
        return { ok: false, error: `${manifestPath}: tools[${index}].version must be a non-empty string array.` };
      }
      if (raw.check !== undefined && !isStringArray(raw.check)) {
        return { ok: false, error: `${manifestPath}: tools[${index}].check must be a non-empty string array.` };
      }
      tools.push({
        name: raw.name.trim(),
        upgrade: raw.upgrade,
        ...(raw.version ? { version: raw.version } : {}),
        ...(raw.check ? { check: raw.check } : {}),
      });
    }
  }
  const skillRepos: string[] = [];
  if (obj.skillRepos !== undefined) {
    if (!Array.isArray(obj.skillRepos) || !obj.skillRepos.every((item) => typeof item === 'string' && item.trim().length > 0)) {
      return { ok: false, error: `${manifestPath}: "skillRepos" must be an array of non-empty paths.` };
    }
    skillRepos.push(...obj.skillRepos);
  }
  const skillScanDirs: string[] = [];
  if (obj.skillScanDirs !== undefined) {
    if (!Array.isArray(obj.skillScanDirs) || !obj.skillScanDirs.every((item) => typeof item === 'string' && item.trim().length > 0)) {
      return { ok: false, error: `${manifestPath}: "skillScanDirs" must be an array of non-empty paths.` };
    }
    skillScanDirs.push(...obj.skillScanDirs);
  }
  return { ok: true, manifest: { tools, skillRepos, skillScanDirs } };
}

function collectTools(
  manifest: LocalCapabilitiesManifest,
  { target, offline }: { target?: string; offline?: boolean },
  deps: Required<CapabilityProbeDeps>,
): UpgradeAction[] {
  const actions: UpgradeAction[] = [];
  for (const tool of manifest.tools) {
    if (target && target !== tool.name) continue;
    const bin = tool.upgrade[0];
    if (!deps.hasExecutable(bin)) {
      actions.push({
        category: 'tools',
        name: tool.name,
        channel: 'external-tool',
        current: null,
        target: null,
        action: 'manual',
        reason: `executable "${bin}" not found on PATH`,
      });
      continue;
    }
    let current: string | null = null;
    if (tool.version) {
      const [vCmd, ...vArgs] = tool.version;
      const res = spawnSync(vCmd, vArgs, { encoding: 'utf8', timeout: 8000 });
      if (!res.error && res.status === 0) {
        const out = (res.stdout ?? '').trim();
        current = readVersion(out) || out.split('\n')[0] || null;
      }
    }
    if (tool.check && !offline) {
      const [cCmd, ...cArgs] = tool.check;
      const res = spawnSync(cCmd, cArgs, { encoding: 'utf8', timeout: 10_000 });
      if (res.error) {
        actions.push({
          category: 'tools',
          name: tool.name,
          channel: 'external-tool',
          current,
          target: null,
          action: 'manual',
          reason: `${cCmd} check failed: ${res.error.message}`,
        });
        continue;
      }
      const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
      const firstLine = combined.split('\n').find(Boolean) ?? '';
      if (res.status === 0 && /up[- ]to[- ]date|already (?:at )?latest|no update/i.test(combined)) {
        actions.push({
          category: 'tools',
          name: tool.name,
          channel: 'external-tool',
          current,
          target: null,
          action: 'up-to-date',
          reason: firstLine || 'up to date',
        });
        continue;
      }
      actions.push({
        category: 'tools',
        name: tool.name,
        channel: 'external-tool',
        current,
        target: null,
        action: 'delegated',
        command: tool.upgrade,
        reason: firstLine ? `${firstLine} (delegated: ${tool.upgrade.join(' ')})` : `delegated: ${tool.upgrade.join(' ')}`,
      });
      continue;
    }
    actions.push({
      category: 'tools',
      name: tool.name,
      channel: 'external-tool',
      current,
      target: null,
      action: 'delegated',
      command: tool.upgrade,
      reason: `delegated: ${tool.upgrade.join(' ')}`,
    });
  }
  return actions;
}

function collectSkills(manifest: LocalCapabilitiesManifest, { target, offline }: { target?: string; offline?: boolean }): UpgradeAction[] {
  const actions: UpgradeAction[] = [];
  const candidates: string[] = [...manifest.skillRepos];
  for (const scanDir of manifest.skillScanDirs) {
    let isDir = false;
    try {
      isDir = existsSync(scanDir) && statSync(scanDir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      if (!target || target === basename(scanDir) || target === scanDir) {
        actions.push({
          category: 'skills',
          name: basename(scanDir) || scanDir,
          channel: 'git-repo',
          current: null,
          target: null,
          action: 'manual',
          reason: `scan directory not found: ${scanDir}`,
        });
      }
      continue;
    }
    for (const entry of readdirSync(scanDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const full = join(scanDir, entry.name);
        try {
          if (statSync(full).isDirectory()) candidates.push(full);
        } catch {}
      }
    }
  }

  const deduped: string[] = [];
  for (const dir of candidates) {
    if (!deduped.some((existing) => sameLocation(existing, dir))) deduped.push(dir);
  }

  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const dir of deduped) {
    const name = basename(dir) || dir;
    if (target && target !== name && target !== dir) continue;
    if (!existsSync(dir)) {
      actions.push({
        category: 'skills',
        name,
        channel: 'git-repo',
        current: null,
        target: null,
        action: 'manual',
        reason: `directory not found: ${dir}`,
      });
      continue;
    }
    if (!existsSync(join(dir, '.git'))) {
      actions.push({
        category: 'skills',
        name,
        channel: 'git-repo',
        current: null,
        target: null,
        action: 'manual',
        reason: `not a git repository (${dir}); skipped`,
      });
      continue;
    }
    const status = spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8', timeout: 8000, env: gitEnv });
    if (status.error || status.status !== 0) {
      actions.push({
        category: 'skills',
        name,
        channel: 'git-repo',
        current: null,
        target: null,
        action: 'unreadable',
        reason: `git status failed for ${dir}`,
      });
      continue;
    }
    const head = spawnSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 8000, env: gitEnv });
    const current = !head.error && head.status === 0 ? head.stdout.trim() : null;
    if ((status.stdout ?? '').trim().length > 0) {
      actions.push({
        category: 'skills',
        name,
        channel: 'git-repo',
        current,
        target: null,
        action: 'manual',
        reason: `dirty working tree (${dir}); skipped`,
      });
      continue;
    }
    if (offline) {
      actions.push({
        category: 'skills',
        name,
        channel: 'git-repo',
        current,
        target: null,
        action: 'delegated',
        command: ['git', '-C', dir, 'pull', '--ff-only'],
        reason: `delegated: git -C ${dir} pull --ff-only`,
      });
      continue;
    }
    const upstream = spawnSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], {
      encoding: 'utf8',
      timeout: 8000,
      env: gitEnv,
    });
    if (upstream.error || upstream.status !== 0) {
      actions.push({
        category: 'skills',
        name,
        channel: 'git-repo',
        current,
        target: null,
        action: 'manual',
        reason: `no upstream tracking branch (${dir}); skipped`,
      });
      continue;
    }
    const fetched = spawnSync('git', ['-C', dir, 'fetch', '--quiet'], { encoding: 'utf8', timeout: 10_000, env: gitEnv });
    if (fetched.error || fetched.status !== 0) {
      actions.push({
        category: 'skills',
        name,
        channel: 'git-repo',
        current,
        target: null,
        action: 'manual',
        reason: `git fetch failed (${dir}); offline or remote unreachable`,
      });
      continue;
    }
    const behind = spawnSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD..@{u}'], { encoding: 'utf8', timeout: 8000, env: gitEnv });
    const count = !behind.error && behind.status === 0 ? Number(behind.stdout.trim()) : Number.NaN;
    if (Number.isNaN(count)) {
      actions.push({
        category: 'skills',
        name,
        channel: 'git-repo',
        current,
        target: null,
        action: 'manual',
        reason: `could not compare HEAD with upstream (${dir})`,
      });
      continue;
    }
    if (count === 0) {
      actions.push({
        category: 'skills',
        name,
        channel: 'git-repo',
        current,
        target: current,
        action: 'up-to-date',
        reason: `up to date (${current ?? 'HEAD'})`,
      });
    } else {
      actions.push({
        category: 'skills',
        name,
        channel: 'git-repo',
        current,
        target: null,
        action: 'upgrade',
        command: ['git', '-C', dir, 'pull', '--ff-only'],
        reason: `${count} commit${count === 1 ? '' : 's'} behind upstream`,
      });
    }
  }
  return actions;
}

export async function collectCapabilities(
  state: State,
  options: CollectCapabilitiesOptions,
  rawDeps: CapabilityProbeDeps = {},
): Promise<UpgradeAction[]> {
  const deps: Required<CapabilityProbeDeps> = {
    queryLatestNpm: rawDeps.queryLatestNpm ?? defaultQueryLatestNpm,
    probeCli: rawDeps.probeCli ?? probeHostCli,
    hasExecutable: rawDeps.hasExecutable ?? ((name) => Boolean(executable(name))),
    isPipExternallyManaged: rawDeps.isPipExternallyManaged ?? (() => isPipExternallyManaged()),
    capabilitiesPath: rawDeps.capabilitiesPath ?? join(kittoHome(), 'capabilities.json'),
  };
  const actions: UpgradeAction[] = [];
  let loadedLocal: Awaited<ReturnType<typeof loadLocalCapabilities>> | undefined;
  const getLocal = async () => {
    if (!loadedLocal) loadedLocal = await loadLocalCapabilities(deps.capabilitiesPath);
    return loadedLocal;
  };
  for (const category of options.categories) {
    if (category === 'hosts') {
      actions.push(...(await collectHosts(state, { target: options.target, version: options.version, offline: options.offline }, deps)));
    } else if (category === 'pi-packages') {
      actions.push(...(await collectPiPackages(state, { target: options.target, offline: options.offline }, deps)));
    } else if (category === 'mcp') {
      actions.push(...(await collectMcp(state, { target: options.target, offline: options.offline }, deps)));
    } else if (category === 'deps') {
      actions.push(...(await collectDeps(state, { target: options.target, offline: options.offline }, deps)));
    } else if (category === 'tools' || category === 'skills') {
      const local = await getLocal();
      if (!local.ok) {
        actions.push({
          category,
          name: 'capabilities.json',
          channel: 'manifest',
          current: null,
          target: null,
          action: 'unreadable',
          reason: local.error,
        });
      } else if (category === 'tools') {
        actions.push(...collectTools(local.manifest, { target: options.target, offline: options.offline }, deps));
      } else {
        actions.push(...collectSkills(local.manifest, { target: options.target, offline: options.offline }));
      }
    }
  }
  return actions;
}
