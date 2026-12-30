import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { executable, npmSpec } from './dependencies.ts';
import { literalSecretsIn, unresolvedPlaceholdersIn } from './mcp-credentials.ts';
import { platformOverlay } from './platform.ts';
import type { HostName } from '../types/kitto.d.ts';

export type ConfigObject = Record<string, unknown>;

export const isObject = (value: unknown): value is ConfigObject => value !== null && typeof value === 'object' && !Array.isArray(value);
export const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

export function deepMerge(base: unknown, over: unknown): any {
  if (!isObject(base) || !isObject(over)) return over;
  const merged: ConfigObject = { ...base };
  for (const [key, value] of Object.entries(over)) {
    merged[key] = hasOwn(merged, key) ? deepMerge(merged[key], value) : value;
  }
  return merged;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function isLegacyPinnedNpxMatch(live: ConfigObject, desired: ConfigObject): boolean {
  if (live.command !== 'npx' || desired.command !== 'npx') return false;
  if (!Array.isArray(live.args) || !Array.isArray(desired.args) || live.args.length !== desired.args.length) return false;
  const liveRest: ConfigObject = { ...live };
  const desiredRest: ConfigObject = { ...desired };
  delete liveRest.args;
  delete desiredRest.args;
  if (canonicalJson(liveRest) !== canonicalJson(desiredRest)) return false;

  let migrated = 0;
  for (let i = 0; i < live.args.length; i++) {
    const liveArg = live.args[i];
    const desiredArg = desired.args[i];
    if (typeof liveArg !== 'string' || typeof desiredArg !== 'string') return false;
    if (liveArg === desiredArg) continue;
    if (liveArg.startsWith('-') || desiredArg.startsWith('-')) return false;
    const [livePkg, liveVer] = npmSpec(liveArg);
    const [desiredPkg, desiredVer] = npmSpec(desiredArg);
    if (!livePkg || livePkg !== desiredPkg || !liveVer || desiredVer !== null) return false;
    migrated++;
  }
  return migrated === 1;
}

export function scanLiteralCredentials(entry: unknown): string | null {
  const [secret] = literalSecretsIn(entry);
  if (secret) return `contains a literal secret (${secret.label}) at ${secret.path}`;
  const [placeholder] = unresolvedPlaceholdersIn(entry);
  if (placeholder) return `still contains an unresolved YOUR_* placeholder at ${placeholder.path}`;
  return null;
}

async function optionalJson(path: string): Promise<any> {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${(error as Error).message}`);
  }
}

export async function loadMergedPiMcpServers(
  source: string,
  platform: string = process.platform,
  {
    includePrivate = false,
    requireBase = false,
    missingBaseMessage,
    host,
    hasExecutable = (name: string) => Boolean(executable(name)),
  }: {
    includePrivate?: boolean;
    requireBase?: boolean;
    missingBaseMessage?: string;
    host?: HostName;
    hasExecutable?: (name: string) => boolean;
  } = {},
): Promise<Map<string, ConfigObject>> {
  const basePath = join(source, 'config/pi/mcp.json');
  const base = await optionalJson(basePath);
  if (requireBase && base === null) {
    throw new Error(missingBaseMessage ?? `MCP sync needs ${basePath}, but the Pi MCP source is missing.`);
  }
  const paths: Array<[string, any]> = [[basePath, base]];
  const overlayName = platformOverlay(platform);
  if (overlayName) {
    const overlayPath = join(source, `config/pi/platform/${overlayName}/mcp.json`);
    paths.push([overlayPath, await optionalJson(overlayPath)]);
  }
  if (includePrivate) {
    for (const path of [join(source, 'config/pi/local/mcp.json'), join(source, 'config/pi/mcp.private.json')]) {
      paths.push([path, await optionalJson(path)]);
    }
  }
  const merged = new Map<string, ConfigObject>();
  for (const [label, config] of paths) {
    if (config == null) continue;
    if (!isObject(config) || (config.mcpServers !== undefined && !isObject(config.mcpServers))) {
      throw new Error(`Invalid MCP configuration in ${label}: mcpServers must be an object.`);
    }
    for (const [name, entry] of Object.entries(config.mcpServers ?? {})) {
      if (name.startsWith('_') || !isObject(entry)) continue;
      merged.set(name, deepMerge(merged.get(name) ?? {}, entry));
    }
  }
  for (const [name, entry] of merged) {
    let resolved = entry;
    if (hasOwn(resolved, 'hostOverrides')) {
      const { hostOverrides, ...rest } = resolved;
      const override = host && isObject(hostOverrides) && isObject(hostOverrides[host]) ? hostOverrides[host] : null;
      resolved = override ? deepMerge(rest, override) : rest;
    }
    if (hasOwn(resolved, 'requireExecutable')) {
      const { requireExecutable, ...rest } = resolved;
      const binName =
        typeof requireExecutable === 'string' && requireExecutable.trim()
          ? requireExecutable.trim()
          : requireExecutable === true && typeof rest.command === 'string'
            ? rest.command
            : null;
      resolved = binName && rest.enabled !== false && !hasExecutable(binName) ? { ...rest, enabled: false } : rest;
    }
    merged.set(name, resolved);
  }
  return merged;
}
