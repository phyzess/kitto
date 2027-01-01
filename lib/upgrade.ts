import { spawnSync } from 'node:child_process';
import {
  CAPABILITY_CATEGORIES,
  collectCapabilities,
  probeHostCli,
  type CapabilityCategory,
  type CapabilityProbeDeps,
  type UpgradeAction,
} from './capabilities.ts';
import { kittoHome } from './kitto-home.ts';
import { configurationPlan, deploy } from './kitto-sync.ts';
import { locked } from './locks.ts';
import { loadKittoState } from './state-io.ts';
import { globalToolCwd, globalToolEnv } from './tool-node.ts';
import { isExactPin } from './version-order.ts';
import type { HostName, State } from '../types/kitto.d.ts';

export interface UpgradeOptions {
  apply?: boolean;
  only?: CapabilityCategory[];
  target?: string;
  version?: string;
  noReconcile?: boolean;
  json?: boolean;
  verbose?: boolean;
}

export interface UpgradePlan {
  categories: CapabilityCategory[];
  actions: UpgradeAction[];
  reconcile: boolean;
}

export interface RenderUpgradeOptions {
  verbose?: boolean;
  json?: boolean;
  log?: (...data: unknown[]) => void;
}

export interface ApplyUpgradeResult {
  succeeded: string[];
  failed: Array<{ name: string; error: string }>;
  upToDate: string[];
  manual: Array<{ name: string; reason: string }>;
  skipped: string[];
  reconciled: boolean;
}

export interface ApplyUpgradeDeps {
  home?: string;
  runCommand?: (command: string[]) => void;
  probeCli?: typeof probeHostCli;
  reconcileConfig?: (state: State, verbose: boolean) => Promise<void>;
  verbose?: boolean;
  log?: (...data: unknown[]) => void;
}

const executableActions = new Set<UpgradeAction['action']>(['upgrade', 'install', 'delegated']);

const permissionHint =
  'npm could not write to its global prefix. Retry with a writable npm prefix ' +
  '(for example `npm config set prefix ~/.npm-global`) or use an administrator/sudo shell.';

export function parseUpgradeArgs(args: string[] = []): UpgradeOptions {
  const options: UpgradeOptions = {};
  let check = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--check') check = true;
    else if (arg === '--apply') options.apply = true;
    else if (arg === '--no-reconcile') options.noReconcile = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--only' || arg === '--target' || arg === '--version') {
      const value = args[i + 1];
      if (!value || value.startsWith('-')) throw new Error(`Missing value for ${arg}.`);
      i++;
      if (arg === '--only') {
        const items = value
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        if (!items.length) throw new Error('Missing value for --only.');
        for (const item of items) {
          if (!CAPABILITY_CATEGORIES.includes(item as CapabilityCategory)) {
            throw new Error(`Unknown --only category: ${item}. Allowed: ${CAPABILITY_CATEGORIES.join(', ')}.`);
          }
        }
        options.only = [...new Set(items as CapabilityCategory[])];
      } else if (arg === '--target') {
        options.target = value;
      } else if (arg === '--version') {
        if (!isExactPin(value)) {
          throw new Error(`--version must be one exact semantic version (got ${value}); dist-tags and ranges are refused.`);
        }
        options.version = value;
      }
    } else {
      throw new Error(`Unknown upgrade option: ${arg}. Run \`kitto --help\`.`);
    }
  }
  if (check && options.apply) throw new Error('Choose either --check or --apply for upgrade.');
  if (options.apply && options.json) throw new Error('--json is only supported in check mode for upgrade.');
  return options;
}

export async function planUpgrade(state: State, options: UpgradeOptions = {}, deps: CapabilityProbeDeps = {}): Promise<UpgradePlan> {
  const categories = options.only ?? [...CAPABILITY_CATEGORIES];
  if (options.version) {
    if (!categories.includes('hosts') || categories.length > 1) {
      throw new Error('--version only supports pinning one host CLI. Pass --only hosts --target <host>.');
    }
    const matchingHosts = options.target ? state.agents.filter((name) => name === options.target) : state.agents;
    if (matchingHosts.length > 1) {
      throw new Error(`--version pins one host. Add --target <${matchingHosts.join('|')}> or omit --version.`);
    }
  }
  const actions = await collectCapabilities(state, { categories, target: options.target, version: options.version }, deps);
  if (options.target && actions.length === 0) {
    throw new Error(`Target "${options.target}" not found in selected categories (${categories.join(', ')}).`);
  }
  return {
    categories,
    actions,
    reconcile: options.noReconcile !== true,
  };
}

export function renderUpgradePlan(
  plan: UpgradePlan,
  { verbose = false, json = false, log = console.log }: RenderUpgradeOptions = {},
): void {
  if (json) {
    log(
      JSON.stringify(
        {
          mode: 'check',
          categories: plan.categories,
          reconcile: plan.reconcile,
          actions: plan.actions,
        },
        null,
        2,
      ),
    );
    return;
  }
  let upToDateCount = 0;
  for (const item of plan.actions) {
    if (!verbose && item.action === 'up-to-date') {
      upToDateCount++;
      continue;
    }
    const versionPart =
      item.current && item.target && item.current !== item.target
        ? ` (${item.current} -> ${item.target})`
        : item.current
          ? ` (${item.current})`
          : item.target
            ? ` (latest ${item.target})`
            : '';
    log(`  [${item.category}] ${item.name}${versionPart}: ${item.action} — ${item.reason}`);
    if (item.command?.length) {
      log(`      cmd: ${item.command.join(' ')}`);
    }
  }
  if (!verbose && upToDateCount > 0) {
    log(`Up to date: ${upToDateCount} item${upToDateCount === 1 ? '' : 's'} (--verbose to list).`);
  }
  if (plan.reconcile) {
    log('post-upgrade: run kitto sync --apply');
  }
}

function defaultRunCommand(command: string[], toolNodePath?: string): void {
  const [name, ...args] = command;
  const env = globalToolEnv(process.env, toolNodePath);
  const cwd = globalToolCwd(env);
  const result = spawnSync(name, args, {
    stdio: ['inherit', 'inherit', 'pipe'],
    encoding: 'utf8',
    timeout: 600_000,
    env,
    ...(cwd ? { cwd } : {}),
  });
  const stderr = (result.stderr ?? '').trim();
  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === 'ENOENT' && name === 'npm') {
      throw new Error("npm was not found on PATH. Install Node.js/npm or use the host's native manager.");
    }
    throw new Error(`${name} ${args.join(' ')} failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = stderr.split('\n').filter(Boolean).slice(0, 3).join(' ');
    const permission = /EACCES|EPERM|permission denied|access is denied/i.test(stderr);
    throw new Error(
      `${name} ${args.join(' ')} failed with exit ${result.status}${detail ? `: ${detail}` : ''}.` +
        (permission ? ` ${permissionHint}` : ''),
    );
  }
}

export async function applyUpgrade(state: State, plan: UpgradePlan, deps: ApplyUpgradeDeps = {}): Promise<ApplyUpgradeResult> {
  const home = deps.home ?? kittoHome();
  const runCommand = deps.runCommand ?? ((command: string[]) => defaultRunCommand(command, state.toolNode?.path));
  const probeCli = deps.probeCli ?? probeHostCli;
  const verbose = deps.verbose === true;
  const log = deps.log ?? console.log;
  const reconcileConfig =
    deps.reconcileConfig ??
    (async (st: State, isVerbose: boolean) => {
      const cfgPlan = await configurationPlan(st);
      await deploy(st, true, cfgPlan, { verbose: isVerbose });
    });

  return locked(home, async () => {
    const broken = plan.actions.filter((item) => item.action === 'unreadable');
    if (broken.length) {
      throw new Error(
        `Cannot read the current version of ${broken.map((item) => `${item.name} (${item.reason})`).join(', ')}. ` +
          'Fix the CLI or reinstall it with its native manager first; nothing was changed.',
      );
    }

    const nameCounts = new Map<string, number>();
    for (const item of plan.actions) nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1);
    const labelOf = (item: UpgradeAction) => ((nameCounts.get(item.name) ?? 0) > 1 ? `${item.category}/${item.name}` : item.name);

    const actionable = plan.actions.filter((item) => executableActions.has(item.action) && item.command?.length);
    const nonActionable = plan.actions.filter((item) => !actionable.includes(item));
    const upToDate = nonActionable.filter((item) => item.action === 'up-to-date').map(labelOf);
    const manual = nonActionable
      .filter((item) => item.action !== 'up-to-date')
      .map((item) => ({ name: labelOf(item), reason: item.reason }));
    const skipped = nonActionable.map(labelOf);
    const succeeded: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];

    for (const item of actionable) {
      const cmd = item.command!;
      const label = labelOf(item);
      log(`==> [${item.category}] ${item.name}: ${cmd.join(' ')}`);
      try {
        runCommand(cmd);
        if (item.category === 'hosts' && cmd[0] === 'npm') {
          const verified = probeCli(item.name as HostName);
          if (verified.status !== 'found' || (item.target && verified.current !== item.target)) {
            throw new Error(
              `npm finished, but ${item.name} reports ${
                verified.status === 'found'
                  ? verified.current
                  : verified.status === 'missing'
                    ? 'not found'
                    : `unreadable (${verified.detail})`
              }${item.target ? ` instead of ${item.target}` : ''}. Check PATH and the npm global prefix; Kitto wrote no state.`,
            );
          }
          log(`    verified ${item.name} ${verified.current}`);
        }
        succeeded.push(label);
      } catch (error) {
        const message = (error as Error).message;
        failed.push({ name: label, error: message });
        log(`    failed ${label}: ${message}`);
      }
    }

    let reconciled = false;
    if (plan.reconcile) {
      if (succeeded.length > 0 || failed.length === 0) {
        log('==> post-upgrade: reconciling local configuration (kitto sync --apply)');
        await reconcileConfig(state, verbose);
        reconciled = true;
      } else {
        log('==> post-upgrade: skipped reconciliation (no actions succeeded; run `kitto sync --apply` manually if needed)');
      }
    }

    log('Summary:');
    log(`  succeeded (${succeeded.length}): ${succeeded.join(', ') || 'none'}`);
    if (upToDate.length) log(`  up-to-date (${upToDate.length}): ${upToDate.join(', ')}`);
    if (manual.length) log(`  manual (${manual.length}): ${manual.map((m) => `${m.name} (${m.reason})`).join('; ')}`);
    if (failed.length) log(`  failed (${failed.length}): ${failed.map((f) => f.name).join(', ')}`);

    if (failed.length) {
      throw new Error(failed.map((f) => `${f.name}: ${f.error}`).join('\n'));
    }

    return { succeeded, failed, upToDate, manual, skipped, reconciled };
  });
}

async function readUpgradeState(): Promise<{ home: string; state: State }> {
  const home = kittoHome();
  let state: State;
  try {
    state = await loadKittoState(home, { dryRun: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`Kitto is not set up in ${home}. Run kitto setup first.`);
    throw error;
  }
  if (state.detached || state.removing)
    throw new Error('Kitto is detached or removal is incomplete. Use setup to reconnect, or finish remove.');
  if (!Array.isArray(state.agents) || !state.agents.length)
    throw new Error('Kitto state records no selected hosts. Run kitto setup again.');
  return { home, state };
}

export async function upgradeCommand(args: string[] = []): Promise<void> {
  const options = parseUpgradeArgs(args);
  const { home, state } = await readUpgradeState();
  const plan = await planUpgrade(state, options);
  if (options.json) {
    renderUpgradePlan(plan, { json: true, verbose: options.verbose });
    return;
  }
  console.log(`Kitto upgrade (${options.apply ? 'apply' : 'check only; no writes'}).`);
  renderUpgradePlan(plan, { verbose: options.verbose });
  if (!options.apply) {
    const hasWork = plan.actions.some((item) => executableActions.has(item.action));
    console.log(
      hasWork ? 'Preview only: run `kitto upgrade --apply` to execute the actions above. No writes.' : 'Nothing to upgrade. No writes.',
    );
    return;
  }
  await applyUpgrade(state, plan, { home, verbose: options.verbose });
}
