import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { get, record, recordedHash } from './ownership.ts';
import { sameLocation } from './paths.ts';
import { platformOverlay, type PlatformDirectory } from './platform.ts';
import type { State } from '../types/kitto.d.ts';

export type DotfileFileAction = 'create' | 'update' | 'same' | 'linked' | 'conflict';
export type DotfileBlockAction = 'sync' | 'same' | 'conflict';

export interface DotfileFilePlan {
  kind: 'file';
  id: string;
  source: string;
  target: string;
  action: DotfileFileAction;
  hash: string;
  content: string;
  mode?: number;
  reason?: string;
}

export interface DotfileBlockPlan {
  kind: 'block';
  id: string;
  target: string;
  action: DotfileBlockAction;
  before: string;
  after: string;
  block: string;
  mode: number | undefined;
  reason?: string;
}

export interface DotfilesPlan {
  platform: PlatformDirectory | null;
  files: DotfileFilePlan[];
  blocks: DotfileBlockPlan[];
}

export interface DotfileEnvOptions {
  platform?: NodeJS.Platform | PlatformDirectory;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

interface ManagedDotfileSpec {
  id: string;
  sourceRel: string;
  platforms?: PlatformDirectory[];
  resolveTarget: (ctx: ResolvedEnv) => string;
}

interface ManagedBlockSpec {
  id: string;
  platforms?: PlatformDirectory[];
  resolveTarget: (ctx: ResolvedEnv) => string;
  body: string;
  requiresFileId?: string;
}

interface ResolvedEnv {
  platform: PlatformDirectory;
  home: string;
  xdgConfigHome: string;
  appData: string;
  localAppData: string;
  hasExplicitXdgConfig: boolean;
}

const BLOCK_BEGIN = '# kitto:begin';
const BLOCK_END = '# kitto:end';

const SECRET_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'Google API key', pattern: /\bAIzaSy[0-9A-Za-z_-]{20,}\b/ },
  { label: 'Anthropic API key', pattern: /\bsk-ant-[0-9A-Za-z_-]{20,}\b/ },
  { label: 'OpenAI API key', pattern: /(?<![A-Za-z0-9])sk-(?:proj-)?[0-9A-Za-z_-]{32,}\b/ },
  { label: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Slack token', pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { label: 'GitHub token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\b/ },
  { label: 'GitLab token', pattern: /\bglpat-[0-9A-Za-z_-]{16,}\b/ },
  { label: 'URL with embedded credentials', pattern: /https?:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/ },
  { label: 'Private key block', pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
];

export function normalizeText(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function assertNoSecrets(sourcePath: string, content: string): void {
  for (const { label, pattern } of SECRET_PATTERNS) {
    if (pattern.test(content)) {
      throw new Error(`Refusing to sync dotfile with potential secret (${label}): ${sourcePath}`);
    }
  }
}

async function optionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function resolveEnv(options: DotfileEnvOptions = {}): ResolvedEnv | null {
  const platform = platformOverlay(options.platform ?? process.platform);
  if (!platform) return null;
  const env = options.env ?? process.env;
  const home =
    options.home ?? (platform === 'windows' ? (env.USERPROFILE ?? env.HOME ?? homedir()) : (env.HOME ?? env.USERPROFILE ?? homedir()));
  const explicitXdg = env.XDG_CONFIG_HOME?.trim();
  const xdgConfigHome = explicitXdg || join(home, '.config');
  const appData = env.APPDATA?.trim() || join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
  return {
    platform,
    home,
    xdgConfigHome,
    appData,
    localAppData,
    hasExplicitXdgConfig: Boolean(explicitXdg),
  };
}

function nushellConfigDir(ctx: ResolvedEnv): string {
  if (ctx.platform === 'windows') return join(ctx.appData, 'nushell');
  if (ctx.platform === 'macos' && !ctx.hasExplicitXdgConfig) {
    return join(ctx.home, 'Library', 'Application Support', 'nushell');
  }
  return join(ctx.xdgConfigHome, 'nushell');
}

export const MANAGED_DOTFILES: readonly ManagedDotfileSpec[] = Object.freeze([
  {
    id: 'git/gitconfig',
    sourceRel: 'git/gitconfig',
    resolveTarget: (ctx) => join(ctx.home, '.config', 'kitto', 'gitconfig'),
  },
  {
    id: 'git/gitignore_global',
    sourceRel: 'git/gitignore_global',
    resolveTarget: (ctx) => join(ctx.home, '.gitignore_global'),
  },
  {
    id: 'starship/starship.toml',
    sourceRel: 'starship/starship.toml',
    resolveTarget: (ctx) => join(ctx.platform === 'windows' ? join(ctx.home, '.config') : ctx.xdgConfigHome, 'starship.toml'),
  },
  {
    id: 'helix/config.toml',
    sourceRel: 'helix/config.toml',
    resolveTarget: (ctx) =>
      ctx.platform === 'windows' ? join(ctx.appData, 'helix', 'config.toml') : join(ctx.xdgConfigHome, 'helix', 'config.toml'),
  },
  {
    id: 'bat/config',
    sourceRel: 'bat/config',
    resolveTarget: (ctx) => (ctx.platform === 'windows' ? join(ctx.appData, 'bat', 'config') : join(ctx.xdgConfigHome, 'bat', 'config')),
  },
  {
    id: 'lazygit/config.yml',
    sourceRel: 'lazygit/config.yml',
    resolveTarget: (ctx) => {
      if (ctx.platform === 'windows') return join(ctx.localAppData, 'lazygit', 'config.yml');
      if (ctx.platform === 'macos' && !ctx.hasExplicitXdgConfig) {
        return join(ctx.home, 'Library', 'Application Support', 'lazygit', 'config.yml');
      }
      return join(ctx.xdgConfigHome, 'lazygit', 'config.yml');
    },
  },
  {
    id: 'yazi/yazi.toml',
    sourceRel: 'yazi/yazi.toml',
    resolveTarget: (ctx) =>
      ctx.platform === 'windows' ? join(ctx.appData, 'yazi', 'config', 'yazi.toml') : join(ctx.xdgConfigHome, 'yazi', 'yazi.toml'),
  },
  {
    id: 'atuin/config.toml',
    sourceRel: 'atuin/config.toml',
    resolveTarget: (ctx) =>
      ctx.platform === 'windows' ? join(ctx.appData, 'atuin', 'config.toml') : join(ctx.xdgConfigHome, 'atuin', 'config.toml'),
  },
  {
    id: 'nushell/env.nu',
    sourceRel: 'nushell/env.nu',
    resolveTarget: (ctx) => join(nushellConfigDir(ctx), 'env.nu'),
  },
  {
    id: 'nushell/config.nu',
    sourceRel: 'nushell/config.nu',
    resolveTarget: (ctx) => join(nushellConfigDir(ctx), 'config.nu'),
  },
  {
    id: 'shell/zshrc',
    sourceRel: 'shell/zshrc',
    platforms: ['macos', 'linux'],
    resolveTarget: (ctx) => join(ctx.home, '.config', 'kitto', 'zshrc'),
  },
]);

const MANAGED_BLOCKS: readonly ManagedBlockSpec[] = Object.freeze([
  {
    id: 'gitconfig-include',
    resolveTarget: (ctx) => join(ctx.home, '.gitconfig'),
    requiresFileId: 'git/gitconfig',
    body: '[include]\n\tpath = ~/.config/kitto/gitconfig\n',
  },
  {
    id: 'zshrc-source',
    platforms: ['macos', 'linux'],
    resolveTarget: (ctx) => join(ctx.home, '.zshrc'),
    requiresFileId: 'shell/zshrc',
    body: '[[ -f "$HOME/.config/kitto/zshrc" ]] && source "$HOME/.config/kitto/zshrc"\n',
  },
]);

export function resolveDotfileTarget(id: string, options: DotfileEnvOptions = {}): string | null {
  const ctx = resolveEnv(options);
  if (!ctx) return null;
  const spec = MANAGED_DOTFILES.find((entry) => entry.id === id);
  if (!spec) throw new Error(`Unknown dotfile id: ${id}`);
  if (spec.platforms && !spec.platforms.includes(ctx.platform)) return null;
  return spec.resolveTarget(ctx);
}

async function planFile(state: State, spec: ManagedDotfileSpec, source: string, target: string): Promise<DotfileFilePlan> {
  const raw = await readFile(source, 'utf8');
  const content = normalizeText(raw);
  assertNoSecrets(source, content);
  const hash = sha256(content);
  const stat = await lstat(target).catch((error: NodeJS.ErrnoException): null => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) {
    return { kind: 'file', id: spec.id, source, target, action: 'create', hash, content };
  }
  if (stat.isSymbolicLink()) {
    const resolved = resolve(dirname(target), await readlink(target));
    if (sameLocation(resolved, source)) {
      return { kind: 'file', id: spec.id, source, target, action: 'linked', hash, content };
    }
    return {
      kind: 'file',
      id: spec.id,
      source,
      target,
      action: 'conflict',
      hash,
      content,
      reason: `symlink points elsewhere (${resolved}); preserved`,
    };
  }
  if (!stat.isFile()) {
    return {
      kind: 'file',
      id: spec.id,
      source,
      target,
      action: 'conflict',
      hash,
      content,
      reason: 'target is not a regular file; preserved',
    };
  }
  const current = normalizeText(await readFile(target, 'utf8'));
  const currentHash = sha256(current);
  if (currentHash === hash) {
    return { kind: 'file', id: spec.id, source, target, action: 'same', hash, content };
  }
  const previous = recordedHash(state, 'dotfile', 'file', spec.id);
  if (previous && currentHash === previous) {
    return { kind: 'file', id: spec.id, source, target, action: 'update', hash, content, mode: stat.mode };
  }
  return {
    kind: 'file',
    id: spec.id,
    source,
    target,
    action: 'conflict',
    hash,
    content,
    reason: 'differs from Kitto source and last deployment; preserved',
  };
}

async function planBlock(state: State, spec: ManagedBlockSpec, target: string): Promise<DotfileBlockPlan> {
  const block = `${BLOCK_BEGIN}\n${spec.body}${BLOCK_END}\n`;
  const stat = await lstat(target).catch((error: NodeJS.ErrnoException): null => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat && !stat.isFile()) {
    return {
      kind: 'block',
      id: spec.id,
      target,
      action: 'conflict',
      before: '',
      after: '',
      block,
      mode: undefined,
      reason: 'target is not a regular file; preserved',
    };
  }
  const before = normalizeText((await optionalText(target)) ?? '');
  const start = before.indexOf(BLOCK_BEGIN);
  const finish = before.indexOf(BLOCK_END);
  const previous = get(state, 'dotfile', 'block', spec.id)?.hash;
  if (start < 0 && finish < 0) {
    const after = before + (before && !before.endsWith('\n') ? '\n' : '') + (before ? '\n' : '') + block;
    return { kind: 'block', id: spec.id, target, action: 'sync', before, after, block, mode: stat?.mode };
  }
  if (
    start < 0 ||
    finish < start ||
    before.indexOf(BLOCK_BEGIN, start + BLOCK_BEGIN.length) !== -1 ||
    before.indexOf(BLOCK_END, finish + BLOCK_END.length) !== -1
  ) {
    return {
      kind: 'block',
      id: spec.id,
      target,
      action: 'conflict',
      before,
      after: before,
      block,
      mode: stat?.mode,
      reason: 'invalid Kitto block markers; preserved',
    };
  }
  const stop = finish + BLOCK_END.length + (before[finish + BLOCK_END.length] === '\n' ? 1 : 0);
  const current = before.slice(start, stop);
  if (current === block) {
    return { kind: 'block', id: spec.id, target, action: 'same', before, after: before, block, mode: stat?.mode };
  }
  const currentHash = sha256(current);
  if (!previous || (currentHash !== previous && current !== previous)) {
    return {
      kind: 'block',
      id: spec.id,
      target,
      action: 'conflict',
      before,
      after: before,
      block,
      mode: stat?.mode,
      reason: 'local edits inside Kitto block; preserved',
    };
  }
  const after = before.slice(0, start) + block + before.slice(stop);
  return { kind: 'block', id: spec.id, target, action: 'sync', before, after, block, mode: stat?.mode };
}

export async function planDotfiles(state: State, options: DotfileEnvOptions = {}): Promise<DotfilesPlan> {
  const ctx = resolveEnv(options);
  if (!ctx) return { platform: null, files: [], blocks: [] };
  const root = join(state.source, 'config', 'dotfiles');
  const files: DotfileFilePlan[] = [];
  const presentIds = new Set<string>();
  for (const spec of MANAGED_DOTFILES) {
    if (spec.platforms && !spec.platforms.includes(ctx.platform)) continue;
    const source = join(root, spec.sourceRel);
    if (!existsSync(source)) continue;
    presentIds.add(spec.id);
    files.push(await planFile(state, spec, source, spec.resolveTarget(ctx)));
  }
  const blocks: DotfileBlockPlan[] = [];
  for (const spec of MANAGED_BLOCKS) {
    if (spec.platforms && !spec.platforms.includes(ctx.platform)) continue;
    if (spec.requiresFileId && !presentIds.has(spec.requiresFileId)) continue;
    blocks.push(await planBlock(state, spec, spec.resolveTarget(ctx)));
  }
  return { platform: ctx.platform, files, blocks };
}

export function describeDotfilesPlan(
  plan: DotfilesPlan,
  { verbose = true, log = console.log }: { verbose?: boolean; log?: (...data: unknown[]) => void } = {},
): number {
  let unchanged = 0;
  for (const item of plan.files) {
    if (!verbose && (item.action === 'same' || item.action === 'linked')) {
      unchanged++;
      continue;
    }
    const detail = item.reason ? ` (${item.reason})` : '';
    log(`dotfile ${item.action}: ${item.id} -> ${item.target}${detail}`);
  }
  for (const item of plan.blocks) {
    if (!verbose && item.action === 'same') {
      unchanged++;
      continue;
    }
    const detail = item.reason ? ` (${item.reason})` : '';
    log(`dotfile-block ${item.action}: ${item.id} -> ${item.target}${detail}`);
  }
  return unchanged;
}

async function atomicWriteText(target: string, content: string, mode?: number): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.kitto.tmp`;
  try {
    await writeFile(temp, content, { flag: 'wx', ...(mode !== undefined ? { mode } : {}) });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function applyDotfiles(state: State, plan: DotfilesPlan): Promise<void> {
  for (const item of plan.files) {
    if (item.action === 'create' || item.action === 'update') {
      await atomicWriteText(item.target, item.content, item.mode);
      record(state, 'dotfile', 'file', item.id, item.hash);
    } else if (item.action === 'same') {
      record(state, 'dotfile', 'file', item.id, item.hash);
    }
  }
  for (const item of plan.blocks) {
    const blockHash = sha256(item.block);
    if (item.action === 'sync') {
      await atomicWriteText(item.target, item.after, item.mode);
      record(state, 'dotfile', 'block', item.id, blockHash);
    } else if (item.action === 'same') {
      record(state, 'dotfile', 'block', item.id, blockHash);
    }
  }
}
