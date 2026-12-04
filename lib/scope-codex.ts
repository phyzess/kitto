import { lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameLocation } from './paths.ts';
type ConfigObject = Record<string, unknown>;
import type { ScopeInstallOptions } from './scope-pi.ts';

const packageDir = fileURLToPath(new URL('../', import.meta.url));
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const existing = async (path: string) =>
  lstat(path).catch((error: unknown): null => {
    if (!missing(error)) throw error;
    return null;
  });

async function inspectHooks(path: string) {
  const info = await existing(path);
  if (info && !info.isFile()) throw new Error(`Codex hooks path is not a regular file: ${path}`);
  return { info, text: info ? await readFile(path, 'utf8') : null };
}

function isObject(value: unknown): value is ConfigObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function installCodexScope({
  dryRun = false,
  home = homedir(),
  root,
  global,
  runtime = packageDir,
}: ScopeInstallOptions = {}) {
  const path = join(resolve(process.env.CODEX_HOME || join(home, '.codex')), 'hooks.json');
  const { info, text } = await inspectHooks(path);
  const config: ConfigObject = text === null ? {} : JSON.parse(text);
  if (!isObject(config) || (config.hooks !== undefined && !isObject(config.hooks))) {
    throw new Error(`Invalid Codex hooks file: ${path}`);
  }
  const hooks = isObject(config.hooks) ? config.hooks : {};
  config.hooks = hooks;
  const rawGroups = hooks.SessionStart;
  if (rawGroups !== undefined && !Array.isArray(rawGroups)) throw new Error(`Invalid SessionStart hooks in ${path}`);
  const groups: ConfigObject[] = Array.isArray(rawGroups) ? (rawGroups as ConfigObject[]) : [];

  const adapterSuffix = '/integration/scoped-codex/session-start.mjs';
  const adapter = join(runtime, 'integration/scoped-codex/session-start.mjs');
  const command = [process.execPath, adapter].map(shellQuote).join(' ');
  const isKittoHandler = (handler: unknown): boolean =>
    isObject(handler) &&
    handler.type === 'command' &&
    typeof handler.command === 'string' &&
    (handler.command === command || (handler.statusMessage === 'Loading Kitto scopes' && handler.command.includes(adapterSuffix)));

  let matchedCount = 0;
  let allExact = true;
  const normalizedGroups: ConfigObject[] = [];
  for (const group of groups) {
    const handlers = group?.hooks;
    if (!Array.isArray(handlers)) {
      normalizedGroups.push(group);
      continue;
    }
    const nextHandlers: unknown[] = [];
    for (const handler of handlers) {
      if (!isKittoHandler(handler)) {
        nextHandlers.push(handler);
        continue;
      }
      matchedCount += 1;
      if ((handler as ConfigObject).command !== command) allExact = false;
      if (matchedCount === 1) {
        nextHandlers.push({ ...(handler as ConfigObject), type: 'command', command, statusMessage: 'Loading Kitto scopes' });
      } else {
        allExact = false;
      }
    }
    if (nextHandlers.length > 0) normalizedGroups.push({ ...group, hooks: nextHandlers });
  }
  if (matchedCount === 0) {
    normalizedGroups.push({
      hooks: [{ type: 'command', command, statusMessage: 'Loading Kitto scopes' }],
    });
  }
  const needsHook = matchedCount !== 1 || !allExact;

  if (global && root === undefined) throw new Error('A global Codex scope install needs the scope root.');
  const skillsLink =
    global && root !== undefined ? { path: join(home, '.agents/skills/kitto-shared'), source: join(root, '.agents/skills') } : null;
  async function needsLink() {
    if (!skillsLink) return false;
    const { path: skillsPath, source: skillsSource } = skillsLink;
    const entry = await existing(skillsPath);
    if (!entry) return true;
    if (entry.isSymbolicLink() && sameLocation(resolve(dirname(skillsPath), await readlink(skillsPath)), skillsSource)) return false;
    throw new Error(`Codex shared skills path is already occupied: ${skillsPath}`);
  }
  const link = await needsLink();
  if (!dryRun && needsHook) {
    hooks.SessionStart = normalizedGroups;
    await mkdir(dirname(path), { recursive: true });
    const staging = await mkdtemp(join(dirname(path), '.kitto-hooks-'));
    try {
      const next = join(staging, 'hooks.json');
      await writeFile(next, JSON.stringify(config, null, 2) + '\n', { mode: info ? info.mode & 0o777 : 0o600 });
      if ((await inspectHooks(path)).text !== text) throw new Error(`Codex hooks changed during setup: ${path}`);
      await rename(next, path);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  if (!dryRun && link && skillsLink) {
    await mkdir(dirname(skillsLink.path), { recursive: true });
    try {
      await symlink(skillsLink.source, skillsLink.path, 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || (await needsLink())) throw error;
    }
  }
  if (dryRun) console.log(`Codex scoped configuration: ${path}`);
  else if (needsHook) console.log('In Codex, review and trust the Kitto SessionStart hook with /hooks. Start a new session afterward.');
  return { path, changed: needsHook || link, skillsPath: skillsLink?.path ?? null };
}
