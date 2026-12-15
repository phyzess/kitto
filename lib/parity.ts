import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeMcpPath } from './claude-mcp.ts';
import { loadDshModule } from './dsh-native.ts';
import { piServers } from './dependencies.ts';
import { isDesktopProfile, validateDshProfile } from './dsh-profile.ts';
import type { State } from '../types/kitto.d.ts';

export interface McpParity {
  hosts: Record<string, string[]>;
  all: string[];
  missing: Record<string, string[]>;
  globalOnly: string[];
  unavailable: Record<string, string>;
}

export interface McpParityOptions {
  codex?: string;
  dsh?: string;
}

type Row = Record<string, any>;

const client = '@deepseek-ai/dsh-mcp-client';
const manager = '@deepseek-ai/dsh-mcp-manager';
const isRecord = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);

async function optionalText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function stripLineComment(line: string): string {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  if (quote) throw new Error('Unterminated string.');
  return line;
}

function parseTableKey(header: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < header.length) {
    while (i < header.length && (header[i] === ' ' || header[i] === '\t')) i++;
    if (i >= header.length) break;
    if (header[i] === '"' || header[i] === "'") {
      const q = header[i++];
      let out = '';
      while (i < header.length && header[i] !== q) {
        if (q === '"' && header[i] === '\\' && i + 1 < header.length) out += header[++i];
        else out += header[i];
        i++;
      }
      if (header[i] !== q) throw new Error('Unterminated quoted key.');
      i++;
      keys.push(out);
    } else {
      const start = i;
      while (i < header.length && header[i] !== '.' && header[i] !== ' ' && header[i] !== '\t') i++;
      const part = header.slice(start, i);
      if (!part) throw new Error('Empty key segment.');
      keys.push(part);
    }
    while (i < header.length && (header[i] === ' ' || header[i] === '\t')) i++;
    if (i < header.length) {
      if (header[i] !== '.') throw new Error('Expected key separator.');
      i++;
    }
  }
  return keys;
}

export async function codexMcpNames(home: string | undefined, options?: McpParityOptions): Promise<string[]> {
  void options;
  if (!home) return [];
  try {
    const content = await optionalText(join(home, 'config.toml'));
    if (!content.trim()) return [];
    const enabled = new Map<string, boolean>();
    let currentServer: string | null = null;
    for (const raw of content.split('\n')) {
      const line = stripLineComment(raw).trim();
      if (!line) continue;
      if (line.startsWith('[') && line.endsWith(']')) {
        const inner = line.startsWith('[[') && line.endsWith(']]') ? line.slice(2, -2).trim() : line.slice(1, -1).trim();
        const keys = parseTableKey(inner);
        if (keys[0] === 'mcp_servers' && keys.length >= 2) {
          currentServer = keys[1];
          if (!enabled.has(currentServer)) enabled.set(currentServer, true);
          if (keys.length > 2) currentServer = null;
        } else {
          currentServer = null;
        }
        continue;
      }
      const eq = line.indexOf('=');
      if (eq <= 0) throw new Error('Invalid config line.');
      if (currentServer !== null && line.slice(0, eq).trim() === 'enabled') {
        const val = line.slice(eq + 1).trim();
        if (val === 'false') enabled.set(currentServer, false);
        else if (val === 'true') enabled.set(currentServer, true);
      }
    }
    return [...enabled.entries()]
      .filter(([, isOn]) => isOn)
      .map(([name]) => name)
      .sort();
  } catch {
    throw new Error('Cannot read Codex MCP declarations from config.toml.');
  }
}

const groupNames = new Set(['cordis:group', '@deepseek-ai/cordis-plugin-group']);
const includeNames = new Set(['cordis:include', '@deepseek-ai/cordis-plugin-include']);
const expression = 1n;

function parseDeclarations(yaml: any, text: string): Row[] {
  const doc = yaml.parseDocument(text, {
    intAsBigInt: false,
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: () => expression }],
  });
  if (doc.errors.length || doc.warnings.length) throw new Error('Invalid patch.');
  const value = doc.toJS();
  if (value == null) return [];
  if (
    !Array.isArray(value) ||
    value.some((patch: unknown) => !isRecord(patch) || patch.id === expression || patch.name === expression || patch.insert === expression)
  )
    throw new Error('Invalid patch list.');
  return value;
}

function collectNames(rows: unknown[], found: Set<string>): void {
  for (const row of rows) {
    if (!isRecord(row)) throw new Error('Invalid entry.');
    if (row.disabled === true) continue;
    if (row.name === expression || row.group === expression) throw new Error('Dynamic entry type.');
    const group = row.group === true || groupNames.has(row.name);
    const include = includeNames.has(row.name);
    if (!group && !include && row.name !== client && row.name !== manager) continue;
    if (row.disabled != null && row.disabled !== false) throw new Error('Dynamic activation.');
    if (include) throw new Error('External composition.');
    if (group) {
      if (!Array.isArray(row.config)) throw new Error('Unknown group entries.');
      collectNames(row.config, found);
    } else if (row.name === client) {
      const name = row.config?.serverName;
      if (typeof name !== 'string' || !name) throw new Error('Unknown client name.');
      found.add(name);
    } else {
      if (row.config != null && !isRecord(row.config)) throw new Error('Invalid manager config.');
      const servers = row.config?.servers;
      if (servers === undefined) continue;
      if (!isRecord(servers)) throw new Error('Invalid managed servers.');
      for (const [name, server] of Object.entries(servers)) {
        if (!isRecord(server) || (server.enabled !== undefined && typeof server.enabled !== 'boolean')) {
          throw new Error('Unknown server state.');
        }
        if (server.enabled !== false) found.add(name);
      }
    }
  }
}

export async function dshMcpNames(home: string | undefined, profile = 'web', { dsh }: McpParityOptions = {}): Promise<string[]> {
  if (!home) return [];
  try {
    const texts = await Promise.all([
      optionalText(join(home, 'profiles', validateDshProfile(profile), 'cordis.patch.yml')),
      optionalText(join(home, 'cordis.patch.yml')),
    ]);
    if (!texts.some((text) => text.trim())) return [];
    const [yaml, { composeEntries }] = await Promise.all([loadDshModule('yaml', dsh), loadDshModule('@deepseek-ai/dsh-app-boot', dsh)]);
    const layers = texts.map((text: string) => parseDeclarations(yaml, text));
    const rows = composeEntries(layers, () => {
      throw new Error('Patch depends on an uninspected entry.');
    });
    const found = new Set<string>();
    collectNames(rows, found);
    return [...found].sort();
  } catch {
    throw new Error('Cannot read DSH MCP declarations from the selected profile and home patches.');
  }
}

export async function agyMcpNames(home: string | undefined): Promise<string[]> {
  if (!home) return [];
  const text = await optionalText(join(home, 'mcp_config.json'));
  if (!text.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Cannot read Antigravity MCP declarations from mcp_config.json.');
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    throw new Error('Cannot read Antigravity MCP declarations from mcp_config.json.');
  }
  const servers = isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
  const found: string[] = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (!isRecord(entry) || (entry.disabled !== undefined && typeof entry.disabled !== 'boolean')) {
      throw new Error('Cannot read Antigravity MCP declarations from mcp_config.json.');
    }
    if (entry.disabled !== true) found.push(name);
  }
  return [...new Set(found)].sort();
}

export async function claudeMcpNames(home: string | undefined, homeDir?: string): Promise<string[]> {
  if (!home) return [];
  const text = await optionalText(claudeMcpPath(home, homeDir));
  if (!text.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Cannot read Claude Code MCP declarations from .claude.json.');
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    throw new Error('Cannot read Claude Code MCP declarations from .claude.json.');
  }
  const servers = isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
  const found: string[] = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (!isRecord(entry)) {
      throw new Error('Cannot read Claude Code MCP declarations from .claude.json.');
    }
    found.push(name);
  }
  return [...new Set(found)].sort();
}

export async function mcpParity(state: State, options?: McpParityOptions): Promise<McpParity> {
  const hosts: Record<string, string[]> = {},
    globalOnly: string[] = [],
    unavailable: Record<string, string> = {};
  async function inspect(host: string, read: () => Promise<string[]>) {
    try {
      hosts[host] = await read();
    } catch (error) {
      unavailable[host] = (error as Error).message;
    }
  }
  if (state.agents?.includes('pi')) hosts.pi = Object.keys(await piServers(state)).sort();
  if (state.agents?.includes('codex')) await inspect('codex', () => codexMcpNames(state.codexHome, options));
  if (state.agents?.includes('dsh')) {
    if (isDesktopProfile(state.dshProfile)) globalOnly.push('dsh');
    else await inspect('dsh', () => dshMcpNames(state.dshHome, state.dshProfile || 'web', options));
  }
  if (state.agents?.includes('agy')) await inspect('agy', () => agyMcpNames(state.agyHome));
  if (state.agents?.includes('claude')) await inspect('claude', () => claudeMcpNames(state.claudeHome));
  const all = [...new Set(Object.values(hosts).flat())].sort();
  const missing: Record<string, string[]> = {};
  for (const [host, entries] of Object.entries(hosts)) missing[host] = all.filter((name) => !entries.includes(name));
  return { hosts, all, missing, globalOnly, unavailable };
}

export async function printMcpParity(
  state: State,
  log: (message: string) => void = console.log,
  options?: McpParityOptions,
): Promise<McpParity> {
  const parity = await mcpParity(state, options);
  for (const [host, entries] of Object.entries(parity.hosts)) {
    log(`mcp ${host}: ${entries.length ? entries.join(', ') : '(none)'}`);
  }
  for (const host of parity.globalOnly) log(`mcp ${host}: (global-only; MCP sync disabled)`);
  for (const [host, detail] of Object.entries(parity.unavailable)) log(`mcp ${host}: (unavailable; ${detail})`);
  for (const [host, entries] of Object.entries(parity.missing)) {
    if (entries.length) log(`mcp missing on ${host}: ${entries.join(', ')}`);
  }
  return parity;
}
