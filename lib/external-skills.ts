import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, readFile, readlink, rename, rm, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { present, replaceDirectory, treeHash } from './fs-atomic.ts';
import { HOST_SPECS } from './hosts/registry.ts';
import { kittoHome } from './kitto-home.ts';
import { list, recordedHash, replaceScope } from './ownership.ts';
import { sameLocation } from './paths.ts';
import { GIT_NETWORK_TIMEOUT_MS } from './process.ts';
import { stateHome } from './state-homes.ts';
import type { State } from '../types/kitto.d.ts';

export interface ExternalSkillEntry {
  name: string;
  repo: string;
  ref: string;
  subdir: string;
}

export interface ExternalSkillsManifest {
  schema: 1;
  skills: ExternalSkillEntry[];
}

export type ExternalSkillAction = 'materialize' | 'copy' | 'adopt' | 'same' | 'linked' | 'remove' | 'conflict' | 'invalid';

export interface ExternalSkillPlanItem {
  group: 'external-shared' | 'external-claude';
  name: string;
  repo: string;
  ref: string;
  subdir: string;
  cacheDir: string;
  sourceDir: string;
  target: string;
  action: ExternalSkillAction;
  hash?: string;
  backupPath?: string;
  reason?: string;
}

export interface ExternalSkillsPlan {
  manifestPath: string;
  home: string;
  groups: Array<'external-shared' | 'external-claude'>;
  entries: ExternalSkillEntry[];
  items: ExternalSkillPlanItem[];
}

export interface PlanExternalSkillsOptions {
  adopt?: boolean;
  backupStamp?: string;
  home?: string;
}

const VALID_SKILL_NAME = /^[a-z0-9][a-z0-9._-]*$/iu;

function repoCacheSlug(repo: string, ref: string): string {
  const cleaned = repo
    .replace(/\.git$/iu, '')
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(-32);
  const hash = createHash('sha256').update(`${repo}\0${ref}`).digest('hex').slice(0, 12);
  return `${cleaned || 'repo'}-${hash}`;
}

function runGitExternal(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_NETWORK_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: (res.stdout ?? '').trim(),
    stderr: ((res.stderr ?? '').trim() || res.error?.message) ?? '',
  };
}

export function parseSkillFrontmatterName(skillMdText: string): { name: string | null; error?: string } {
  const match = skillMdText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match?.[1]) return { name: null, error: 'missing YAML frontmatter' };
  try {
    const doc = parseYaml(match[1]);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { name: null, error: 'invalid YAML frontmatter' };
    const name = typeof (doc as Record<string, unknown>).name === 'string' ? ((doc as Record<string, unknown>).name as string).trim() : '';
    return name ? { name } : { name: null, error: 'missing frontmatter "name"' };
  } catch (error) {
    return { name: null, error: `invalid YAML frontmatter: ${(error as Error).message}` };
  }
}

export function validateExternalSkillsManifest(raw: unknown, label = 'config/external-skills.json'): ExternalSkillEntry[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid external skills manifest in ${label}: expected an object.`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 1) {
    throw new Error(`Invalid external skills manifest in ${label}: schema must be 1.`);
  }
  if (!Array.isArray(obj.skills)) {
    throw new Error(`Invalid external skills manifest in ${label}: skills must be an array.`);
  }
  const seen = new Set<string>();
  const entries: ExternalSkillEntry[] = [];
  for (const [index, item] of obj.skills.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Invalid external skill entry #${index + 1} in ${label}.`);
    }
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const repo = typeof rec.repo === 'string' ? rec.repo.trim() : '';
    const ref = typeof rec.ref === 'string' ? rec.ref.trim() : '';
    const subdir = typeof rec.subdir === 'string' ? rec.subdir.trim() : '';
    if (!name || !VALID_SKILL_NAME.test(name)) {
      throw new Error(`Invalid external skill name at entry #${index + 1} in ${label}: ${JSON.stringify(rec.name)}`);
    }
    if (seen.has(name)) {
      throw new Error(`Duplicate external skill name "${name}" in ${label}.`);
    }
    if (!repo) throw new Error(`Missing repo URL for external skill "${name}" in ${label}.`);
    if (!ref) throw new Error(`Missing pinned ref for external skill "${name}" in ${label}.`);
    if (!subdir || isAbsolute(subdir) || subdir.split(/[\\/]/u).includes('..')) {
      throw new Error(`Invalid subdir for external skill "${name}" in ${label}: ${JSON.stringify(rec.subdir)}`);
    }
    seen.add(name);
    entries.push({ name, repo, ref, subdir });
  }
  return entries;
}

export async function loadExternalSkillsManifest(source: string): Promise<ExternalSkillEntry[]> {
  const manifestPath = join(source, 'config/external-skills.json');
  if (!existsSync(manifestPath)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${manifestPath}: ${(error as Error).message}`);
  }
  return validateExternalSkillsManifest(raw, manifestPath);
}

async function backupExternalTarget(target: string, backupPath: string): Promise<void> {
  await mkdir(dirname(backupPath), { recursive: true });
  const stat = await lstat(target);
  if (stat.isSymbolicLink()) {
    await symlink(await readlink(target), backupPath);
  } else {
    await cp(target, backupPath, { recursive: true, verbatimSymlinks: true });
  }
}

function cacheMatchesRef(cacheDir: string, ref: string): boolean {
  if (!existsSync(join(cacheDir, '.git'))) return false;
  const head = runGitExternal(cacheDir, ['rev-parse', 'HEAD']);
  if (!head.ok || !head.stdout) return false;
  if (head.stdout === ref) return true;
  const resolved = runGitExternal(cacheDir, ['rev-parse', `${ref}^{commit}`]);
  return resolved.ok && resolved.stdout === head.stdout;
}

async function evaluateExistingExternalTarget(
  target: string,
  sourceDir: string,
  nextHash: string,
  previous: string | null | undefined,
  adopt: boolean,
): Promise<{ action: 'same' | 'linked' | 'copy' | 'adopt' | 'conflict'; reason?: string }> {
  const stat = await lstat(target);
  if (stat.isSymbolicLink()) {
    if (sameLocation(resolve(dirname(target), await readlink(target)), sourceDir)) return { action: 'linked' };
    const reason = `External skill conflict: ${target} links elsewhere. Preserved.`;
    return adopt ? { action: 'adopt', reason } : { action: 'conflict', reason: `${reason} Re-run with --adopt to back up and replace.` };
  }
  const current = await treeHash(target).catch((error: NodeJS.ErrnoException): null => {
    if (error.code === 'KITTO_UNSUPPORTED_SKILL_ENTRY') return null;
    throw error;
  });
  if (current === nextHash) return { action: 'same' };
  if (current === previous) return { action: 'copy' };
  const reason = `External skill conflict: ${target} differs from declared source and last deployment. Preserved.`;
  return adopt ? { action: 'adopt', reason } : { action: 'conflict', reason: `${reason} Re-run with --adopt to back up and replace.` };
}

export async function planExternalSkills(state: State, options: PlanExternalSkillsOptions = {}): Promise<ExternalSkillsPlan> {
  const home = options.home ?? kittoHome();
  const manifestPath = join(state.source, 'config/external-skills.json');
  const entries = await loadExternalSkillsManifest(state.source);
  const items: ExternalSkillPlanItem[] = [];
  const adopt = options.adopt === true;
  const stamp = options.backupStamp ?? new Date().toISOString().replace(/[:.]/g, '-');

  const scopes: Array<{ group: 'external-shared' | 'external-claude'; root: string }> = [
    { group: 'external-shared', root: join(stateHome(state, 'agentsHome'), 'skills') },
    ...(state.agents.includes(HOST_SPECS.claude.name)
      ? [{ group: 'external-claude' as const, root: join(stateHome(state, 'claudeHome'), HOST_SPECS.claude.skillFallbackDir) }]
      : []),
  ];

  const declaredNames = new Set(entries.map((entry) => entry.name));

  for (const scope of scopes) {
    for (const entry of entries) {
      const cacheDir = join(home, 'external-skills', repoCacheSlug(entry.repo, entry.ref));
      const sourceDir = join(cacheDir, entry.subdir);
      const target = join(scope.root, entry.name);
      const skillFile = join(sourceDir, 'SKILL.md');
      const cacheReady = cacheMatchesRef(cacheDir, entry.ref) && existsSync(skillFile);

      if (!cacheReady) {
        items.push({
          group: scope.group,
          name: entry.name,
          repo: entry.repo,
          ref: entry.ref,
          subdir: entry.subdir,
          cacheDir,
          sourceDir,
          target,
          action: 'materialize',
          ...(adopt ? { backupPath: join(home, 'backups', 'skills', scope.group, `${entry.name}-${stamp}`) } : {}),
        });
        continue;
      }

      const fm = parseSkillFrontmatterName(await readFile(skillFile, 'utf8'));
      if (!fm.name || fm.name !== entry.name) {
        items.push({
          group: scope.group,
          name: entry.name,
          repo: entry.repo,
          ref: entry.ref,
          subdir: entry.subdir,
          cacheDir,
          sourceDir,
          target,
          action: 'invalid',
          reason: fm.error ?? `frontmatter name "${fm.name}" does not match declared name "${entry.name}"`,
        });
        continue;
      }

      const nextHash = await treeHash(sourceDir);
      if (await present(target)) {
        const previous = recordedHash(state, 'skill', scope.group, entry.name);
        const evaluated = await evaluateExistingExternalTarget(target, sourceDir, nextHash, previous, adopt);
        items.push({
          group: scope.group,
          name: entry.name,
          repo: entry.repo,
          ref: entry.ref,
          subdir: entry.subdir,
          cacheDir,
          sourceDir,
          target,
          action: evaluated.action,
          hash: nextHash,
          ...(evaluated.action === 'adopt' ? { backupPath: join(home, 'backups', 'skills', scope.group, `${entry.name}-${stamp}`) } : {}),
          ...(evaluated.reason ? { reason: evaluated.reason } : {}),
        });
      } else {
        items.push({
          group: scope.group,
          name: entry.name,
          repo: entry.repo,
          ref: entry.ref,
          subdir: entry.subdir,
          cacheDir,
          sourceDir,
          target,
          action: 'copy',
          hash: nextHash,
        });
      }
    }

    for (const owned of list(state, 'skill', scope.group, 'owned')) {
      if (declaredNames.has(owned.name)) continue;
      const target = join(scope.root, owned.name);
      if (!(await present(target))) continue;
      const unchanged =
        !(await lstat(target)).isSymbolicLink() &&
        (await treeHash(target).catch(() => null)) === recordedHash(state, 'skill', scope.group, owned.name);
      items.push({
        group: scope.group,
        name: owned.name,
        repo: '',
        ref: '',
        subdir: '',
        cacheDir: '',
        sourceDir: '',
        target,
        action: unchanged ? 'remove' : 'conflict',
        ...(unchanged ? {} : { reason: `Removed external skill has local changes: ${target}. Preserved.` }),
      });
    }
  }

  return { manifestPath, home, groups: scopes.map((scope) => scope.group), entries, items };
}

export function formatExternalSkillsPlan(
  plan: ExternalSkillsPlan,
  {
    verbose = false,
    log = console.log,
    warn = console.warn,
  }: { verbose?: boolean; log?: (...data: unknown[]) => void; warn?: (...data: unknown[]) => void } = {},
): number {
  let unchanged = 0;
  for (const item of plan.items) {
    if (!verbose && (item.action === 'same' || item.action === 'linked')) {
      unchanged++;
      continue;
    }
    if (item.action === 'materialize') {
      log(`external-skill materialize: ${item.name} (${item.group}) @ ${item.ref.slice(0, 7)}`);
    } else if (item.action === 'adopt') {
      log(`external-skill adopt: ${item.name} (${item.group}) (backup -> ${item.backupPath})`);
    } else if (item.action === 'conflict' || item.action === 'invalid') {
      warn(`external-skill ${item.action}: ${item.name} (${item.group}) — ${item.reason}`);
    } else {
      log(`external-skill ${item.action}: ${item.name} (${item.group})`);
    }
  }
  return unchanged;
}

async function ensureRepoAtRef(repo: string, ref: string, cacheDir: string): Promise<{ ok: boolean; error?: string }> {
  if (cacheMatchesRef(cacheDir, ref)) return { ok: true };
  await mkdir(dirname(cacheDir), { recursive: true });
  if (!existsSync(join(cacheDir, '.git'))) {
    await rm(cacheDir, { recursive: true, force: true });
    const cloned = runGitExternal(dirname(cacheDir), ['clone', '--no-checkout', '--', repo, cacheDir]);
    if (!cloned.ok) return { ok: false, error: `git clone ${repo} failed: ${cloned.stderr}` };
  } else {
    const fetched = runGitExternal(cacheDir, ['fetch', '--tags', 'origin', ref]);
    if (!fetched.ok) {
      const fetchAll = runGitExternal(cacheDir, ['fetch', 'origin']);
      if (!fetchAll.ok) return { ok: false, error: `git fetch ${repo} failed: ${fetchAll.stderr}` };
    }
  }
  const checked = runGitExternal(cacheDir, ['checkout', '--detach', '--force', ref]);
  if (!checked.ok) return { ok: false, error: `git checkout ${ref} in ${repo} failed: ${checked.stderr}` };
  return { ok: true };
}

export async function applyExternalSkills(
  state: State,
  plan: ExternalSkillsPlan,
  { adopt = false, warn = console.warn }: { adopt?: boolean; warn?: (...data: unknown[]) => void } = {},
): Promise<void> {
  const repoResults = new Map<string, { ok: boolean; error?: string }>();
  const byGroup = new Map<'external-shared' | 'external-claude', { owned: Record<string, string>; kept: string[] }>();
  for (const group of plan.groups) {
    byGroup.set(group, { owned: {}, kept: [] });
  }
  const fallbackStamp = new Date().toISOString().replace(/[:.]/g, '-');

  for (const item of plan.items) {
    if (!byGroup.has(item.group)) byGroup.set(item.group, { owned: {}, kept: [] });
    const scopeRecord = byGroup.get(item.group)!;
    const preservePriorOwnership = () => {
      const prior = recordedHash(state, 'skill', item.group, item.name);
      if (prior) scopeRecord.owned[item.name] = prior;
    };

    if (item.action === 'same' || item.action === 'linked') {
      if (item.hash) scopeRecord.owned[item.name] = item.hash;
      continue;
    }
    if (item.action === 'conflict' || item.action === 'invalid') {
      preservePriorOwnership();
      continue;
    }
    if (item.action === 'remove') {
      const trash = `${item.target}.kitto-remove-${process.pid}`;
      await rename(item.target, trash);
      await rm(trash, { recursive: true, force: true });
      continue;
    }

    let hash = item.hash;
    let effectiveAction: ExternalSkillAction = item.action;
    if (item.action === 'materialize') {
      const repoKey = `${item.cacheDir}@${item.ref}`;
      let repoState = repoResults.get(repoKey);
      if (!repoState) {
        repoState = await ensureRepoAtRef(item.repo, item.ref, item.cacheDir);
        repoResults.set(repoKey, repoState);
      }
      if (!repoState.ok) {
        warn(`external-skill skipped: ${item.name} (${item.group}) — ${repoState.error}`);
        preservePriorOwnership();
        continue;
      }
      const skillFile = join(item.sourceDir, 'SKILL.md');
      if (!existsSync(skillFile)) {
        warn(`external-skill invalid: ${item.name} (${item.group}) — missing ${item.subdir}/SKILL.md at ${item.ref}`);
        preservePriorOwnership();
        continue;
      }
      const fm = parseSkillFrontmatterName(await readFile(skillFile, 'utf8'));
      if (!fm.name || fm.name !== item.name) {
        warn(
          `external-skill invalid: ${item.name} (${item.group}) — ${fm.error ?? `frontmatter name "${fm.name}" does not match "${item.name}"`}`,
        );
        preservePriorOwnership();
        continue;
      }
      hash = await treeHash(item.sourceDir);
      if (await present(item.target)) {
        const previous = recordedHash(state, 'skill', item.group, item.name);
        const evaluated = await evaluateExistingExternalTarget(item.target, item.sourceDir, hash, previous, adopt);
        effectiveAction = evaluated.action;
        if (effectiveAction === 'conflict') {
          warn(`external-skill conflict: ${item.name} (${item.group}) — ${evaluated.reason}`);
          preservePriorOwnership();
          continue;
        }
        if (effectiveAction === 'same' || effectiveAction === 'linked') {
          scopeRecord.owned[item.name] = hash;
          continue;
        }
      } else {
        effectiveAction = 'copy';
      }
    }

    if (effectiveAction === 'adopt' && (await present(item.target))) {
      const backupPath =
        item.backupPath ?? join(plan.home ?? kittoHome(), 'backups', 'skills', item.group, `${item.name}-${fallbackStamp}`);
      await backupExternalTarget(item.target, backupPath);
    }
    await mkdir(dirname(item.target), { recursive: true });
    await replaceDirectory(item.sourceDir, item.target);
    if (hash) scopeRecord.owned[item.name] = hash;
  }

  for (const [group, scopeData] of byGroup) {
    if (scopeData.kept.length > 0 || Object.keys(scopeData.owned).length > 0 || list(state, 'skill', group).length > 0) {
      replaceScope(state, 'skill', group, scopeData);
    }
  }
}
