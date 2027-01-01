import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, readlink, readdir, rename, rm, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { applyInstructions, hostSkillRoots, instructionPlan } from './host-config.ts';
import { formatPlan as formatAgyHookPlan, planAgyHooks } from './agy-hooks.ts';
import { formatOperation as formatAgyMcpOperation, planAgyMcp } from './agy-mcp.ts';
import { formatPlan as formatClaudeHookPlan, planClaudeHooks } from './claude-hooks.ts';
import { formatOperation as formatClaudeMcpOperation, planClaudeMcp } from './claude-mcp.ts';
import { formatOperation as formatCodexMcpOperation, planCodexMcp } from './codex-mcp.ts';
import { present, replaceDirectory, treeHash } from './fs-atomic.ts';
import { connectNative, planConnect, planDeploy } from './hosts/index.ts';
import { HOST_SPECS } from './hosts/registry.ts';
import { kittoHome } from './kitto-home.ts';
import { sameLocation } from './paths.ts';
import { get, list, recordedHash, replaceScope } from './ownership.ts';
import { git } from './process.ts';
import { MANAGED_PACKAGES_FILE } from './state-schema.ts';
import { stateHome } from './state-homes.ts';
import { saveKittoState } from './state-io.ts';
import { applyDotfiles, describeDotfilesPlan, planDotfiles, type DotfilesPlan } from './dotfiles-sync.ts';
import { applyExternalSkills, formatExternalSkillsPlan, planExternalSkills, type ExternalSkillsPlan } from './external-skills.ts';
import { applyToolNode, describeToolNode, planToolNode } from './tool-node.ts';
import type { InstructionPlan } from './host-config.ts';
import type { AgyHooksPlan } from './agy-hooks.ts';
import type { AgyMcpPlan } from './agy-mcp.ts';
import type { ClaudeHooksPlan } from './claude-hooks.ts';
import type { ClaudeMcpPlan } from './claude-mcp.ts';
import type { McpOperation } from './codex-mcp.ts';
import type { SourceRevision, State } from '../types/kitto.d.ts';
import type { ToolNodePlan } from './tool-node.ts';

type SkillAction = 'copy' | 'remove' | 'keep' | 'same' | 'linked' | 'adopt' | 'conflict';

type SkillPlanItem =
  | { name: string; target: string; action: 'remove'; source?: string; hash?: string }
  | { name: string; target: string; action: 'keep'; source?: string; hash?: string }
  | { name: string; target: string; action: 'copy' | 'same' | 'linked'; source: string; hash: string }
  | { name: string; target: string; action: 'adopt'; source: string; hash: string; backupPath: string; reason: string }
  | { name: string; target: string; action: 'conflict'; source: string; hash: string; reason: string };

export interface ConfigurationPlanOptions {
  adopt?: boolean;
  allowConflicts?: boolean;
  backupStamp?: string;
}

interface SkillRoot {
  name: string;
  source: string;
  target: string;
}

interface SkillGroup extends SkillRoot {
  plans: SkillPlanItem[];
}

export interface ConfigurationPlan {
  groups: SkillGroup[];
  externalSkills: ExternalSkillsPlan;
  instructions: InstructionPlan[];
  mcp: McpOperation[] | undefined;
  agyMcp: AgyMcpPlan | undefined;
  agyHooks: AgyHooksPlan | undefined;
  claudeMcp: ClaudeMcpPlan | undefined;
  claudeHooks: ClaudeHooksPlan | undefined;
  toolNode: ToolNodePlan;
  dotfiles: DotfilesPlan | undefined;
}

async function backupSkillTarget(target: string, backupPath: string): Promise<void> {
  await mkdir(dirname(backupPath), { recursive: true });
  const stat = await lstat(target);
  if (stat.isSymbolicLink()) {
    await symlink(await readlink(target), backupPath);
  } else {
    await cp(target, backupPath, { recursive: true, verbatimSymlinks: true });
  }
}

async function existingSkillAction(
  target: string,
  source: string,
  nextHash: string,
  previous: string | null | undefined,
  keepUnowned: boolean,
  { adopt = false, nonFatalConflict = false }: { adopt?: boolean; nonFatalConflict?: boolean } = {},
): Promise<{ action: SkillAction; reason?: string }> {
  const stat = await lstat(target);
  if (stat.isSymbolicLink()) {
    if (sameLocation(resolve(dirname(target), await readlink(target)), source)) return { action: 'linked' };
    if (keepUnowned) return { action: 'keep' };
    const reason = `Skill conflict: ${target} links elsewhere. Preserved.`;
    if (adopt) return { action: 'adopt', reason };
    if (nonFatalConflict) return { action: 'conflict', reason: `${reason} Re-run with --adopt to back up and replace.` };
    throw new Error(reason);
  }
  if (keepUnowned && !stat.isDirectory()) return { action: 'keep' };
  const current = await treeHash(target).catch((error: NodeJS.ErrnoException): null => {
    if (keepUnowned && error.code === 'KITTO_UNSUPPORTED_SKILL_ENTRY') return null;
    if ((adopt || nonFatalConflict) && error.code === 'KITTO_UNSUPPORTED_SKILL_ENTRY') return null;
    throw error;
  });
  if (current === nextHash) return { action: 'same' };
  if (current === previous) return { action: 'copy' };
  if (keepUnowned) return { action: 'keep' };
  const reason = `Skill conflict: ${target} differs from the source and last deployment. Preserved.`;
  if (adopt) return { action: 'adopt', reason };
  if (nonFatalConflict) return { action: 'conflict', reason: `${reason} Re-run with --adopt to back up and replace.` };
  throw new Error(reason);
}

async function skillPlan(
  root: string,
  destination: string,
  state: State,
  group: string,
  { adopt = false, allowConflicts = false, backupStamp }: ConfigurationPlanOptions = {},
): Promise<SkillPlanItem[]> {
  const plans: SkillPlanItem[] = [];
  const keepExisting = state.keepExistingSkills === true;
  const owned = list(state, 'skill', group, 'owned').map((entry) => entry.name);
  const kept = list(state, 'skill', group, 'kept').map((entry) => entry.name);
  const entries = (await present(root)) ? await readdir(root, { withFileTypes: true }) : [];
  const stamp = backupStamp ?? new Date().toISOString().replace(/[:.]/g, '-');
  for (const entry of entries) {
    if (!entry.isDirectory() || !existsSync(join(root, entry.name, 'SKILL.md'))) continue;
    const source = join(root, entry.name),
      target = join(destination, entry.name);
    const nextHash = await treeHash(source);
    let action: SkillAction = 'copy';
    let reason: string | undefined;
    if (await present(target)) {
      const existingEntry = get(state, 'skill', group, entry.name);
      const keepUnowned = keepExisting && existingEntry?.status !== 'owned';
      const previous = recordedHash(state, 'skill', group, entry.name);
      const isGraduatedUnowned = state.ready === true && existingEntry === undefined;
      if (keepUnowned && kept.includes(entry.name)) {
        action = 'keep';
      } else {
        const evaluated = await existingSkillAction(target, source, nextHash, previous, keepUnowned, {
          adopt,
          nonFatalConflict: allowConflicts || isGraduatedUnowned,
        });
        action = evaluated.action;
        reason = evaluated.reason;
      }
    }
    if (action === 'adopt') {
      const backupPath = join(kittoHome(), 'backups', 'skills', group, `${entry.name}-${stamp}`);
      plans.push({ name: entry.name, source, target, hash: nextHash, action: 'adopt', backupPath, reason: reason ?? '' });
    } else if (action === 'conflict') {
      plans.push({ name: entry.name, source, target, hash: nextHash, action: 'conflict', reason: reason ?? '' });
    } else if (action === 'keep') {
      plans.push({ name: entry.name, source, target, hash: nextHash, action: 'keep' });
    } else if (action !== 'remove') {
      plans.push({ name: entry.name, source, target, hash: nextHash, action });
    }
  }
  for (const name of owned) {
    if (plans.some((plan) => plan.name === name)) continue;
    const target = join(destination, name);
    if (await present(target)) {
      if ((await lstat(target)).isSymbolicLink() || (await treeHash(target)) !== recordedHash(state, 'skill', group, name)) {
        const reason = `Removed skill has local changes: ${target}. Preserved.`;
        if (allowConflicts) {
          plans.push({ name, target, source: target, hash: '', action: 'conflict', reason });
          continue;
        }
        throw new Error(reason);
      }
      plans.push({ name, target, action: 'remove' });
    }
  }
  for (const name of kept) {
    if (plans.some((plan) => plan.name === name)) continue;
    const target = join(destination, name);
    if (await present(target)) plans.push({ name, target, action: 'keep' });
  }
  return plans;
}

export interface RenderConfigurationOptions {
  verbose?: boolean;
  log?: (...data: unknown[]) => void;
  warn?: (...data: unknown[]) => void;
}

export interface DeployOptions {
  verbose?: boolean;
  adopt?: boolean;
}

export async function configurationPlan(state: State, options: ConfigurationPlanOptions = {}): Promise<ConfigurationPlan> {
  const backupStamp = options.backupStamp ?? new Date().toISOString().replace(/[:.]/g, '-');
  const roots: SkillRoot[] = [
    { name: 'shared', source: join(state.source, 'skills'), target: join(stateHome(state, 'agentsHome'), 'skills') },
    ...(state.agents.includes(HOST_SPECS.claude.name)
      ? [
          {
            name: 'claude-shared',
            source: join(state.source, 'skills'),
            target: join(stateHome(state, 'claudeHome'), HOST_SPECS.claude.skillFallbackDir),
          },
        ]
      : []),
    ...hostSkillRoots(state),
  ];
  const groups: SkillGroup[] = [];
  const plannedTargets = new Map<string, string>();
  for (const root of roots) {
    const plans = await skillPlan(root.source, root.target, state, root.name, { ...options, backupStamp });
    for (const plan of plans) {
      if (plan.action !== 'keep' && plan.action !== 'conflict') {
        for (const [existingTarget, existingGroup] of plannedTargets) {
          if (sameLocation(existingTarget, plan.target)) {
            throw new Error(`Skill target conflict between ${existingGroup} and ${root.name}: ${plan.target}`);
          }
        }
        plannedTargets.set(plan.target, root.name);
      }
    }
    groups.push({ ...root, plans });
  }
  const externalSkills = await planExternalSkills(state, { adopt: options.adopt, backupStamp });
  const instructions = await instructionPlan(state);
  const silent = () => {};
  const toolNode = await planToolNode(state);
  const mcp = state.agents.includes(HOST_SPECS.codex.name)
    ? await planCodexMcp(state, { log: silent, toolNodePath: toolNode.toolNode.path })
    : undefined;
  const agyMcp = state.agents.includes(HOST_SPECS.agy.name) ? await planAgyMcp(state, { log: silent }) : undefined;
  const claudeMcp = state.agents.includes(HOST_SPECS.claude.name) ? await planClaudeMcp(state, { log: silent }) : undefined;
  const agyHooks = state.agents.includes(HOST_SPECS.agy.name)
    ? await planAgyHooks(state, { runtime: join(kittoHome(), 'runtime'), nodePath: toolNode.toolNode.path, log: silent })
    : undefined;
  const claudeHooks = state.agents.includes(HOST_SPECS.claude.name)
    ? await planClaudeHooks(state, { runtime: join(kittoHome(), 'runtime'), nodePath: toolNode.toolNode.path, log: silent })
    : undefined;
  const dotfiles = state.dotfiles === true ? await planDotfiles(state) : undefined;
  return { groups, externalSkills, instructions, mcp, agyMcp, agyHooks, claudeMcp, claudeHooks, toolNode, dotfiles };
}

export function renderConfigurationPlan(
  plan: ConfigurationPlan,
  { verbose = false, log = console.log, warn = console.warn }: RenderConfigurationOptions = {},
): void {
  const unchanged = { skills: 0, instructions: 0, mcp: 0, hooks: 0, launchers: 0, dotfiles: 0 };
  for (const group of plan.groups) {
    for (const item of group.plans) {
      if (!verbose && (item.action === 'same' || item.action === 'linked')) {
        unchanged.skills++;
        continue;
      }
      if (item.action === 'adopt') {
        log(`skill adopt: ${item.name} (${group.name}) (backup -> ${item.backupPath})`);
      } else if (item.action === 'conflict') {
        warn(`skill conflict: ${item.name} (${group.name}) — ${item.reason}`);
      } else {
        log(`skill ${item.action}: ${item.name} (${group.name})`);
      }
    }
  }
  unchanged.skills += formatExternalSkillsPlan(plan.externalSkills, { verbose, log, warn });
  for (const item of plan.instructions) {
    const isSame = item.before === item.after;
    if (!verbose && isSame) {
      unchanged.instructions++;
      continue;
    }
    log(`instructions ${isSame ? 'same' : 'sync'}: ${item.target}`);
  }
  for (const op of plan.mcp ?? []) {
    if (!verbose && op.action === 'same') {
      unchanged.mcp++;
      continue;
    }
    log(formatCodexMcpOperation(op));
  }
  for (const op of plan.agyMcp?.operations ?? []) {
    if (!verbose && op.action === 'same') {
      unchanged.mcp++;
      continue;
    }
    log(formatAgyMcpOperation(op));
  }
  for (const op of plan.claudeMcp?.operations ?? []) {
    if (!verbose && op.action === 'same') {
      unchanged.mcp++;
      continue;
    }
    log(formatClaudeMcpOperation(op));
  }
  if (plan.agyHooks) {
    if (!verbose && plan.agyHooks.action === 'same') unchanged.hooks++;
    else log(formatAgyHookPlan(plan.agyHooks));
  }
  if (plan.claudeHooks) {
    if (!verbose && plan.claudeHooks.action === 'same') unchanged.hooks++;
    else log(formatClaudeHookPlan(plan.claudeHooks));
  }
  unchanged.launchers += describeToolNode(plan.toolNode, { verbose, log, warn });
  if (plan.dotfiles) unchanged.dotfiles += describeDotfilesPlan(plan.dotfiles, { verbose, log });

  if (!verbose) {
    const parts: string[] = [];
    if (unchanged.skills) parts.push(`${unchanged.skills} skill${unchanged.skills === 1 ? '' : 's'}`);
    if (unchanged.instructions) parts.push(`${unchanged.instructions} instruction${unchanged.instructions === 1 ? '' : 's'}`);
    if (unchanged.mcp) parts.push(`${unchanged.mcp} MCP`);
    if (unchanged.hooks) parts.push(`${unchanged.hooks} hook${unchanged.hooks === 1 ? '' : 's'}`);
    if (unchanged.launchers) parts.push(`${unchanged.launchers} launcher${unchanged.launchers === 1 ? '' : 's'}`);
    if (unchanged.dotfiles) parts.push(`${unchanged.dotfiles} dotfile${unchanged.dotfiles === 1 ? '' : 's'}`);
    if (parts.length) log(`Unchanged: ${parts.join(', ')} (--verbose to list).`);
  }
}

export async function deploy(
  state: State,
  apply: boolean,
  plan: ConfigurationPlan | undefined = undefined,
  { verbose = false, adopt = false }: DeployOptions = {},
): Promise<void> {
  const resolved = plan ?? (await configurationPlan(state, { adopt }));
  renderConfigurationPlan(resolved, { verbose });
  const { groups, externalSkills, instructions, agyHooks, claudeMcp, claudeHooks, toolNode, dotfiles } = resolved;
  const deployment = apply ? sourceRevision(state.source) : undefined;
  const { sync, postSkills } = planDeploy(state, {
    deps: { pi: { verbose }, agy: { hooksPlan: agyHooks }, claude: { mcpPlan: claudeMcp, hooksPlan: claudeHooks } },
  });
  for (const action of sync) await (apply ? action.apply() : action.preview());
  if (!apply) {
    const connectable = state.ready
      ? []
      : planConnect(state)
          .filter((action) => action.kind !== 'note')
          .map((action) => action.host);
    if (connectable.length) console.log(`Connect native Kitto integrations: ${connectable.join(', ')}`);
    return;
  }
  await applyInstructions(state, instructions);
  await applyToolNode(state, toolNode);
  if (dotfiles) await applyDotfiles(state, dotfiles);
  for (const { name, plans } of groups) {
    const owned: Record<string, string> = {};
    const kept: string[] = [];
    for (const plan of plans) {
      if (plan.action === 'adopt') {
        await backupSkillTarget(plan.target, plan.backupPath);
        await replaceDirectory(plan.source, plan.target);
      } else if (plan.action === 'copy') {
        await replaceDirectory(plan.source, plan.target);
      } else if (plan.action === 'remove') {
        const trash = `${plan.target}.kitto-remove-${process.pid}`;
        await rename(plan.target, trash);
        await rm(trash, { recursive: true, force: true });
      } else if (plan.action === 'conflict') {
        const existing = get(state, 'skill', name, plan.name);
        if (existing?.status === 'owned' && existing.hash) owned[plan.name] = existing.hash;
        else if (existing?.status === 'kept') kept.push(plan.name);
        continue;
      }
      if (plan.action === 'keep') kept.push(plan.name);
      else if (plan.action !== 'remove') owned[plan.name] = plan.hash;
    }
    replaceScope(state, 'skill', name, { owned, kept });
  }
  await applyExternalSkills(state, externalSkills, { adopt });
  await saveKittoState(kittoHome(), state);
  for (const action of postSkills) await action.apply();
  if (!state.ready) {
    await connectNative(state);
    state.runtimeHash = await treeHash(join(kittoHome(), 'runtime'));
  }
  state.deployed = deployment;
  state.ready = true;
  await saveKittoState(kittoHome(), state);
  await dropImportedPiFile(state);
}

export function sourceRevision(source: string): SourceRevision {
  const status = git(source, ['status', '--porcelain', '--branch']).split('\n');
  return {
    commit: git(source, ['rev-parse', 'HEAD']),
    dirty: status.length > 1,
    detached: status[0] === '## HEAD (no branch)',
  };
}

async function dropImportedPiFile(state: State): Promise<void> {
  if (!state.migration?.pi?.imported) return;
  await rm(join(state.source, HOST_SPECS.pi.configDir, 'local', MANAGED_PACKAGES_FILE), { force: true });
}
