import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { present, readJson, treeHash } from './fs-atomic.ts';
import { run } from './process.ts';
import type { State } from '../types/kitto.d.ts';

export const SELF_UPDATE_HANDOFF_ENV = 'KITTO_SELF_UPDATE_HANDOFF';

const SOURCE_CODE_PATHS = [
  'bin',
  'lib',
  'integration',
  'package.json',
  'package-lock.json',
  'vite.config.mjs',
  'scripts/build-dist.ts',
  'scripts/stable-node-imports.ts',
];

export interface SourceRuntimePlan {
  isKittoSource: boolean;
  sourceCodeHash?: string;
  lockHash?: string;
  needsInstall: boolean;
  needsBuild: boolean;
  needsRefresh: boolean;
  distDir?: string;
}

async function hashFile(path: string): Promise<string> {
  try {
    return createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

export async function isKittoSourceCheckout(source: string): Promise<boolean> {
  if (!existsSync(join(source, 'bin', 'kitto.ts')) || !existsSync(join(source, 'package.json'))) return false;
  try {
    const manifest = await readJson(join(source, 'package.json'));
    return manifest?.name === '@phyzess/kitto';
  } catch {
    return false;
  }
}

export async function sourceCodeHash(source: string): Promise<string> {
  const hash = createHash('sha256');
  for (const relative of SOURCE_CODE_PATHS) {
    const full = join(source, relative);
    let entryHash = 'missing';
    try {
      const info = await stat(full);
      entryHash = info.isDirectory() ? await treeHash(full) : await hashFile(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    hash.update(`${relative}:${entryHash}\n`);
  }
  return hash.digest('hex');
}

export async function planSourceRuntimeBuild(
  state: Pick<State, 'source' | 'runtimeSourceHash' | 'sourceBuildHash' | 'sourceLockHash'>,
  options: { forceRebuild?: boolean } = {},
): Promise<SourceRuntimePlan> {
  const isKittoSource = await isKittoSourceCheckout(state.source);
  if (!isKittoSource) {
    return { isKittoSource: false, needsInstall: false, needsBuild: false, needsRefresh: false };
  }
  const codeHash = await sourceCodeHash(state.source);
  const lockHash = await hashFile(join(state.source, 'package-lock.json'));
  const hasVitePlus = existsSync(join(state.source, 'node_modules', 'vite-plus'));
  const hasPrompts = existsSync(join(state.source, 'node_modules', '@clack', 'prompts'));
  const distDir = join(state.source, 'dist');
  const distPresent = await present(join(distDir, 'bin', 'kitto.mjs'));
  const force = options.forceRebuild === true;
  const codeChanged = state.runtimeSourceHash !== codeHash;
  const needsRefresh = force || codeChanged;
  const needsBuild = needsRefresh && (force || !distPresent || state.sourceBuildHash !== codeHash);
  const needsInstall =
    needsBuild && (!hasVitePlus || !hasPrompts || (state.sourceLockHash !== undefined && state.sourceLockHash !== lockHash));
  return {
    isKittoSource: true,
    sourceCodeHash: codeHash,
    lockHash,
    needsInstall,
    needsBuild,
    needsRefresh,
    distDir,
  };
}

export function buildEnvForToolNode(toolNodePath?: string): NodeJS.ProcessEnv {
  if (!toolNodePath || !existsSync(toolNodePath)) return { ...process.env };
  const binDir = dirname(toolNodePath);
  const currentPath = process.env.PATH ?? '';
  return {
    ...process.env,
    PATH: currentPath ? `${binDir}${delimiter}${currentPath}` : binDir,
  };
}

export function buildSourceRuntime(source: string, plan: SourceRuntimePlan, toolNodePath?: string): string {
  if (!plan.isKittoSource || !plan.distDir) {
    throw new Error(`Cannot build Kitto runtime: ${source} is not a Kitto source checkout.`);
  }
  const env = buildEnvForToolNode(toolNodePath);
  if (plan.needsInstall) {
    console.log(`Installing Kitto build dependencies in ${source}...`);
    run('npm', ['ci', '--prefix', source, '--ignore-scripts', '--no-audit', '--no-fund'], { env });
  }
  if (plan.needsBuild) {
    console.log(`Building Kitto runtime from ${source}...`);
    run('npm', ['run', '--prefix', source, 'build', '--silent'], { env });
  }
  const entry = join(plan.distDir, 'bin', 'kitto.mjs');
  if (!existsSync(entry)) {
    throw new Error(`Kitto source build finished without producing ${entry}.`);
  }
  return entry;
}
