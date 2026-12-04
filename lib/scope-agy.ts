import { lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameLocation } from './paths.ts';
import type { ScopeInstallOptions } from './scope-pi.ts';

type ConfigObject = Record<string, unknown>;

const packageDir = fileURLToPath(new URL('../', import.meta.url));
const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
const existing = async (path: string) =>
  lstat(path).catch((error: unknown): null => {
    if (!missing(error)) throw error;
    return null;
  });

function isObject(value: unknown): value is ConfigObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function inspectHooks(path: string): Promise<{ info: Awaited<ReturnType<typeof existing>>; text: string | null }> {
  const info = await existing(path);
  if (info && !info.isFile()) throw new Error(`Antigravity hooks path is not a regular file: ${path}`);
  return { info, text: info ? await readFile(path, 'utf8') : null };
}

export async function installAgyScope({
  dryRun = false,
  home = homedir(),
  root,
  global,
  runtime = packageDir,
}: ScopeInstallOptions = {}): Promise<{ path: string; changed: boolean; skillsPath: string | null }> {
  const agyHome = resolve(process.env.AGY_HOME || join(home, '.gemini/config'));
  const path = join(agyHome, 'hooks.json');
  const { info, text } = await inspectHooks(path);
  const config: ConfigObject = text === null ? {} : JSON.parse(text);
  if (!isObject(config)) throw new Error(`Invalid Antigravity hooks file: ${path}`);

  const adapter = join(runtime, 'integration/scoped-agy/session-start.mjs');
  const command = [process.execPath, adapter].map(shellQuote).join(' ');
  const desired = { SessionStart: [{ type: 'command', command, timeout: 5 }] };
  const current = config['kitto-scope'];
  const currentHandlers = isObject(current) && Array.isArray(current.SessionStart) ? current.SessionStart : null;
  const needsHook =
    !currentHandlers ||
    currentHandlers.length !== 1 ||
    !isObject(currentHandlers[0]) ||
    currentHandlers[0].type !== 'command' ||
    currentHandlers[0].command !== command ||
    currentHandlers[0].timeout !== 5;

  if (global && root === undefined) throw new Error('A global Antigravity scope install needs the scope root.');
  const skillsLink =
    global && root !== undefined ? { path: join(home, '.agents/skills/kitto-shared'), source: join(root, '.agents/skills') } : null;
  async function needsLink(): Promise<boolean> {
    if (!skillsLink) return false;
    const { path: skillsPath, source: skillsSource } = skillsLink;
    const entry = await existing(skillsPath);
    if (!entry) return true;
    if (entry.isSymbolicLink() && sameLocation(resolve(dirname(skillsPath), await readlink(skillsPath)), skillsSource)) return false;
    throw new Error(`Antigravity shared skills path is already occupied: ${skillsPath}`);
  }
  const link = await needsLink();

  if (!dryRun && needsHook) {
    const nextConfig: ConfigObject = { ...config, 'kitto-scope': desired };
    await mkdir(dirname(path), { recursive: true });
    const staging = await mkdtemp(join(dirname(path), '.kitto-agy-hooks-'));
    try {
      const next = join(staging, 'hooks.json');
      await writeFile(next, JSON.stringify(nextConfig, null, 2) + '\n', { mode: info ? info.mode & 0o777 : 0o600 });
      if ((await inspectHooks(path)).text !== text) throw new Error(`Antigravity hooks changed during setup: ${path}`);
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
  if (dryRun) console.log(`Antigravity scoped configuration: ${path}`);
  else if (needsHook) console.log('In Antigravity, start a new session to load the Kitto SessionStart scope hook (/hooks to inspect).');
  return { path, changed: needsHook || link, skillsPath: skillsLink?.path ?? null };
}
