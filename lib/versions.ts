import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dependencyPlan, executable, npmSpec, npxPackage, optionalJson, piServers, query } from './dependencies.ts';
import { isDesktopProfile } from './dsh-profile.ts';
import { hostSkillRoots } from './host-config.ts';

import { readVersion } from './version-order.ts';
import type { HostName, State } from '../types/kitto.d.ts';
import type { HostPin } from './host-pins.ts';
import { stateHome } from './state-homes.ts';
import { HOST_SPECS } from './hosts/registry.ts';

export interface VersionRow {
  kind: string;
  owner?: string;
  name?: string;
  installed?: string | null;
  target?: string | null;
  tested?: string;
  [key: string]: unknown;
}

async function entries(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function resources(
  root: string,
  revision: string | null,
  hashTree: (path: string, flag?: boolean) => Promise<string>,
): Promise<VersionRow[]> {
  const rows: VersionRow[] = [];
  for (const entry of await entries(root)) {
    const path = join(root, entry.name);
    if (!entry.isDirectory() || !(await entries(path)).some((file) => file.name === 'SKILL.md' && file.isFile())) continue;
    rows.push({ kind: 'skill', name: entry.name, revision, contentSha256: await hashTree(path, true) });
  }
  return rows;
}

async function piVersions(state: State, revision: string | null): Promise<VersionRow[]> {
  const rows: VersionRow[] = [];
  const settings = await optionalJson(join(state.source, HOST_SPECS.pi.configDir, 'settings.json'));
  const machine = await optionalJson(join(stateHome(state, HOST_SPECS.pi.homeKey), 'settings.json'), settings);
  const specs = new Map<string, string | null>();
  for (const list of [settings.packages || [], machine.packages || []]) {
    for (const entry of list) {
      const source = typeof entry === 'string' ? entry : entry.source;
      if (source?.startsWith('npm:')) {
        const [name, target] = npmSpec(source);
        specs.set(name, target);
      } else if (source) {
        if (!rows.some((row) => row.name === source)) rows.push({ name: source, kind: 'source', installed: null });
      }
    }
  }
  for (const [name, target] of specs) {
    const manifest = await optionalJson(join(stateHome(state, HOST_SPECS.pi.homeKey), 'npm/node_modules', name, 'package.json'));
    rows.push({ kind: 'npm', name, target, installed: manifest.version || null });
  }
  for (const [id, server] of Object.entries(await piServers(state))) {
    const [name, target] = npxPackage(server);
    if (name) rows.push({ kind: 'npm', name, target, installed: null, mcp: id, note: 'Version resolved by npx at launch.' });
    else rows.push({ kind: 'external', name: server.command, mcp: id, path: executable(server.command) || null });
  }
  const extensions = join(state.source, HOST_SPECS.pi.configDir, 'extensions');
  for (const file of await entries(extensions)) {
    if (!file.isFile() || !file.name.endsWith('.ts')) continue;
    rows.push({
      kind: 'extension',
      name: file.name,
      revision,
      contentSha256: createHash('sha256')
        .update(await readFile(join(extensions, file.name)))
        .digest('hex'),
    });
  }
  return rows.map((row) => ({ ...row, owner: HOST_SPECS.pi.name }));
}

async function codexVersions(state: State): Promise<VersionRow[]> {
  const output = query(HOST_SPECS.codex.name, ['plugin', 'list', '--json'], { ...process.env, CODEX_HOME: state.codexHome });
  if (!output) return [{ kind: 'inventory', owner: HOST_SPECS.codex.name, note: 'Native plugin inventory unavailable.' }];
  try {
    return JSON.parse(output).installed.map((plugin: any) => ({
      kind: 'plugin',
      owner: HOST_SPECS.codex.name,
      name: plugin.pluginId,
      installed: plugin.version || null,
      enabled: plugin.enabled,
    }));
  } catch {
    return [{ kind: 'inventory', owner: HOST_SPECS.codex.name, note: 'Unrecognized native plugin inventory.' }];
  }
}

async function dshVersions(state: State): Promise<VersionRow[]> {
  const profile = state.dshProfile || 'web';
  const root = join(stateHome(state, HOST_SPECS.dsh.homeKey), 'profiles', profile);
  const manifest = await optionalJson(join(root, 'package.json'));
  const rows: VersionRow[] = [];
  for (const name of manifest.dsh?.profile?.bundles || []) {
    const target = manifest.dependencies?.[name];
    const bundled = !target;
    const installed = bundled ? {} : await optionalJson(join(root, 'node_modules', name, 'package.json'));
    rows.push({
      kind: bundled ? 'bundle' : 'npm',
      owner: HOST_SPECS.dsh.name,
      profile,
      name,
      target: target || null,
      installed: installed.version || (name === '@phyzess/kitto' ? state.version : null),
      note: bundled ? 'Bundled with DSH.' : undefined,
    });
  }
  return rows;
}

async function upstream(kind: string, name: string): Promise<Record<string, unknown>> {
  const encoded = encodeURIComponent(name);
  const url = kind === 'npm' ? `https://registry.npmjs.org/${encoded}` : `https://pypi.org/pypi/${encoded}/json`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (kind === 'pypi') return { source: url, version: data.info.version, requiresPython: data.info.requires_python };
    const channels = Object.fromEntries(
      Object.entries(data['dist-tags'] || {}).filter(([tag]) => ['latest', 'next', 'alpha', 'beta', 'canary'].includes(tag)),
    );
    const requirements = Object.fromEntries(
      Object.entries(channels).map(([tag, value]: [string, any]) => {
        const release = data.versions?.[value];
        return [tag, { engines: release?.engines, peers: release?.peerDependencies, deprecated: release?.deprecated }];
      }),
    );
    return { source: url, channels, requirements };
  } catch (error) {
    return { source: url, error: (error as Error).message };
  }
}

function gitUpstream(source: string): Record<string, unknown> {
  const branch = query('git', ['-C', source, 'symbolic-ref', '--short', 'HEAD']);
  if (!branch) return { source: 'git', error: 'detached HEAD' };
  const remote = query('git', ['-C', source, 'config', `branch.${branch}.remote`]);
  const ref = query('git', ['-C', source, 'config', `branch.${branch}.merge`]);
  if (!remote || !ref || remote === '.') return { source: 'git', branch, error: 'no remote tracking branch' };
  const output = query('git', ['-C', source, 'ls-remote', remote, ref]);
  const commit = output?.split('\n')[0]?.split(/\s+/)[0] || null;
  return commit ? { source: 'git', branch, commit } : { source: 'git', branch, error: 'remote ref unavailable' };
}

export async function versionReport(
  state: State,
  hosts: Record<HostName, HostPin>,
  pnpmVersion: string,
  online: boolean,
  hashTree: (path: string, flag?: boolean) => Promise<string>,
): Promise<{ checkedAt: string; online: boolean; components: VersionRow[] }> {
  const revision = query('git', ['-C', state.source, 'rev-parse', 'HEAD']);
  const rows: VersionRow[] = [
    {
      kind: 'git',
      owner: 'kitto',
      name: '@phyzess/kitto',
      installed: state.version,
      commit: state.runtimeCommit ?? null,
      sourceCommit: revision,
    },
  ];
  for (const name of state.agents) {
    rows.push({
      kind: 'npm',
      owner: name,
      name: hosts[name].package,
      installed: readVersion(query(name, ['--version'])),
      tested: hosts[name].version,
    });
  }
  if (state.agents.includes(HOST_SPECS.dsh.name) && !isDesktopProfile(state.dshProfile))
    rows.push({
      kind: 'npm',
      owner: HOST_SPECS.dsh.name,
      name: 'pnpm',
      installed: readVersion(query('pnpm', ['--version'])),
      tested: pnpmVersion,
    });
  if (state.agents.includes(HOST_SPECS.pi.name)) rows.push(...(await piVersions(state, revision)));
  if (state.agents.includes(HOST_SPECS.codex.name)) rows.push(...(await codexVersions(state)));
  if (state.agents.includes(HOST_SPECS.dsh.name)) {
    if (isDesktopProfile(state.dshProfile)) {
      rows.push({
        kind: 'inventory',
        owner: HOST_SPECS.dsh.name,
        profile: state.dshProfile,
        note: 'DSH desktop profile is app-managed; Kitto does not manage its bundles, patch or pnpm.',
      });
    } else rows.push(...(await dshVersions(state)));
  }
  for (const { name, source } of [{ name: 'shared', source: join(state.source, 'skills') }, ...hostSkillRoots(state)]) {
    rows.push(...(await resources(source, revision, hashTree)).map((row) => ({ ...row, owner: name })));
  }
  for (const tool of await dependencyPlan(state)) {
    const kind = ({ mise: 'npm', pip: 'pypi', brew: 'brew' } as Record<string, string>)[tool.manager!] || 'external';
    rows.push({ ...tool, kind });
  }
  if (online) {
    const kittoRow = rows.find((row) => row.owner === 'kitto' && row.kind === 'git');
    if (kittoRow) kittoRow.upstream = gitUpstream(state.source);
    const groups = new Map<string, VersionRow[]>();
    for (const row of rows.filter((row) => ['npm', 'pypi'].includes(row.kind))) {
      const key = `${row.kind}:${row.name}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(row);
    }
    const batches = [...groups.values()];
    for (let i = 0; i < batches.length; i += 6) {
      await Promise.all(
        batches.slice(i, i + 6).map(async (group: VersionRow[]) => {
          const result = await upstream(group[0].kind, group[0].name!);
          for (const row of group) row.upstream = result;
        }),
      );
    }
  }
  return { checkedAt: new Date().toISOString(), online, components: rows };
}
