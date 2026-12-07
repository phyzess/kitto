#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { allowStaleLockBreak, maintain, parseOptions, setup, update } from '../lib/kitto.ts';
import { worktreeCommand } from '../lib/worktree-audit.ts';
import { hostsCommand } from '../lib/hosts.ts';
import { readScopeRegistry, scopeHome, writeScopeRegistry, type ScopeRegistry } from '../lib/scopes.ts';
import { kittoVersion } from '../lib/kitto-home.ts';

const help = `Kitto — portable personal agent configuration

  kitto --version             Print the Kitto version
  kitto setup                 Guided setup in an interactive terminal
  kitto setup --interactive   Start the setup wizard explicitly
  kitto setup --workspace-parent PATH [--agents pi,codex,dsh] [--dry-run]
  kitto setup --global [--agents pi,codex,dsh] [--dry-run]
  kitto setup --workspace PATH [--agents pi,codex,dsh] [--dsh-service UNIT] [--dry-run]
  kitto setup [--agents pi,codex,dsh] [--source PATH_OR_GIT_URL] [--ref BRANCH_OR_TAG]
              [--dsh-profile PROFILE] [--install-agents] [--dry-run]
              [--require-baseline]
              [--include-private|--no-include-private]
              [--routing-boundary personal|company|custom|skip] [--routing-routes PROVIDER/MODEL,...]
  kitto route probe [--allow-network] [--pools UPSTREAM[:POOL],...] [--no-cache] [--json]
                               Collect zero-inference pool health and UTC pricing window evidence
  kitto route resolve --input FILE | --role ROLE --tier T0|T1|T2 --host pi|codex|dsh [--exclude-family FAMILY]
                               Resolve routes from probe evidence and local policy
  kitto route report-failure --pool POOL --upstream UPSTREAM [--model MODEL] --kind quota|rate_limit|outage|auth
                               Record a pool or model failure in the local health ledger
  kitto route clear-pool --pool POOL --upstream UPSTREAM [--model MODEL]
                               Clear a recorded failure hold from the local health ledger
  kitto route plan|check --input FILE
                               Offline task route planning and approval checks
  kitto route permit|record-quota|release-pool --input FILE --operator
                               Stage a native permit or record verified shared Go evidence
  kitto route migrate --home DIRECTORY
                               Read-only migration preview
  kitto route go-metadata --input FILE --allow-network
                               Collect authorized read-only Go metadata; never dispatches
  kitto setup --break-lock            Continue after a provably abandoned lock (setup/update)
  kitto setup --recover [--dry-run]   Restore the last working Kitto code
  kitto update [--check|--apply] [--rebuild] [--include-private|--no-include-private]
                                      Preview (the default; --check makes it explicit) or apply:
                                      fetch and fast-forward the source branch, rebuild and refresh
                                      the installed runtime copy when Kitto source code changed,
                                      then deploy configuration, skills and MCP
  kitto status                        Show deployed state, kitto-node launcher health and CodeGraph indexes
  kitto sync [--apply]                Preview or apply local configuration, skills and MCP deployment
  kitto deps [--apply]                Check or install missing skill and MCP executables
  kitto versions [--online]           Inspect local (or online with --online) tool versions
  kitto export [--apply]              Preview or export Pi configuration back to the source repository
  kitto remove [--apply]              Preview or remove Kitto host integration
  kitto recover [--apply]             Preview or restore the last working Kitto runtime
  kitto state-rollback [--apply]      Preview or roll back state.json from schema 2 to schema 1
  kitto maintain <operation> [flags]  Run any maintenance operation explicitly (same as top-level commands)
  kitto hosts [--check|--apply] [--host NAME] [--version VERSION] [--manager npm|tarball]
                                      List selected host CLIs, their Kitto-validated baselines and the
                                      exact install command. --check (the default) is read-only;
                                      --apply installs only the pinned target, never the latest release.
                                      --host limits this to one selected host; --version pins one host
                                      to an exact version instead of its baseline. --manager picks the
                                      install manager when the npm registry cannot serve the target.
  kitto worktree audit [--workspace PATH] [--json]
                              Inventory Git worktrees by estimated size, without writing or cleaning
  kitto worktree start|finish|apply ...
                              Preview or apply managed task worktree lifecycle operations (see kitto worktree --help)
  kitto scope list [--json]   Show global, workspace and workspace-parent scope registrations
  kitto scope remove --global
  kitto scope remove --workspace PATH
  kitto scope remove --workspace-parent PATH
  kitto memory init [--dir PATH] [--repo URL] [--branch NAME] [--apply] [--json]
                              Preview or initialize the Private Memory Vault and record state.json memory config
  kitto memory status [--check-remote] [--json]
                              Show resolved vault path, Git sync status, active project-key and legacy hindsight state
  kitto memory sync [--apply] [--json]
                              Preview or sync the Private Memory Vault (secret scan, JSONL merge, MD conflict files)
  kitto memory resolve [--keep local|remote] [--all | <path>...] [--apply] [--json]
                              Preview or retire conflict/malformed Private Memory Vault artifacts

Scoped setup shares AGENTS.md and .agents/skills. Plain setup uses the phyzess/kitto configuration repository.
After scoped setup, edit the shared files and start a new native agent session.
Plain setup installs the Kitto maintenance skill for configuration synchronization.
kitto update only previews unless --apply is used (--check is the same preview, written explicitly);
it updates Kitto's code copy and configuration, never a host CLI or the Kitto package itself.
Host CLIs are upgraded separately and explicitly with kitto hosts --apply, only to Kitto's validated
baseline (or an explicit --version). Kitto never upgrades a host automatically.
A host below that baseline only produces a warning: setup skips the steps that CLI cannot support and
still deploys every other selected host. Pass --require-baseline to make an untested version fatal.
Kitto needs Node >=26 and Git; skills run Kitto tooling through ~/.agents/bin/kitto-node.
DSH web/headless needs pnpm and uses the web profile by default. The Desktop app owns the desktop
profile: Kitto deploys only its global AGENTS.md and skills, never checks or installs a dsh CLI, and
adds no bundle, profile patch or scope.
Host CLIs have their own Node requirements.
MCP credentials are references only: env/header values must be a whole \${VAR}
(or Authorization: Bearer \${VAR}). Literal values and tokens are skipped, never copied.
config/pi/mcp.private.json and config/pi/local/mcp.json are excluded unless
--include-private is set; the choice is remembered in state.json and can be changed
with a later setup/update.
Scope removal only changes the scope registry; AGENTS.md, skills, host adapters and user files stay in place.
The DSH desktop profile is app-managed and cannot be configured as a scope or system service.
`;

const scopeHelp = `Kitto scope registry

  kitto scope list [--json]             List registered global, workspace and workspace-parent scopes
  kitto scope remove --global           Unregister the global scope
  kitto scope remove --workspace PATH   Unregister one workspace
  kitto scope remove --workspace-parent PATH
                                        Unregister one workspace parent

kitto scope remove only changes the scope registry. It keeps AGENTS.md, .agents/skills,
host adapters, hooks, symlinks and profile patches. Choose exactly one removal target.
A relative PATH is resolved from the current directory; existing paths are canonicalized
with realpath, matching how setup registers workspaces and workspace parents.
The DSH desktop profile is managed by the Desktop app; Kitto v1 installs no scoped DSH
configuration for it.
`;

async function scopePathCandidates(value: string): Promise<string[]> {
  const path = resolve(value);
  try {
    return [...new Set([await realpath(path), path])];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return [path];
    throw error;
  }
}

function formatScopeList(registry: ScopeRegistry): string {
  const section = (paths: string[]) => (paths.length ? paths.map((path) => `  ${path}`) : ['  (none)']);
  return [
    `Global: ${registry.global ? 'enabled' : 'disabled'}`,
    'Workspaces:',
    ...section(registry.workspaces),
    'Workspace parents:',
    ...section(registry.workspaceParents ?? []),
  ].join('\n');
}

interface ScopeTarget {
  global?: true;
  kind?: string;
  value?: string;
}

function parseScopeRemove(args: string[]): ScopeTarget {
  const targets: ScopeTarget[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--global') targets.push({ global: true });
    else if (arg === '--workspace' || arg === '--workspace-parent') {
      if (!args[i + 1] || args[i + 1].startsWith('-')) throw new Error(`Missing path for ${arg}.`);
      targets.push({ kind: arg.slice(2), value: args[++i] });
    } else throw new Error(`Unknown scope remove option: ${arg}.`);
  }
  if (targets.length !== 1) throw new Error('Choose exactly one of --global, --workspace PATH or --workspace-parent PATH.');
  return targets[0];
}

async function removeScope(args: string[]): Promise<void> {
  const target = parseScopeRemove(args);
  const home = scopeHome();
  const workspace = target.kind === 'workspace';
  const key: 'workspaces' | 'workspaceParents' = workspace ? 'workspaces' : 'workspaceParents';
  const candidates = target.global ? [] : await scopePathCandidates(target.value!);
  const lock = join(home, '.scope-setup.lock');
  let locked = false;
  if (existsSync(home)) {
    try {
      await mkdir(lock);
      locked = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Scope registry is locked by setup: ' + lock);
      throw error;
    }
  }
  try {
    const registry = await readScopeRegistry(home);
    if (target.global) {
      if (!registry.global) throw new Error('Global scope is not registered.');
      await writeScopeRegistry(home, { ...registry, global: false });
      console.log('Removed global scope registration. Instructions, skills and host adapters were left in place.');
      return;
    }
    const registered = registry[key] ?? [];
    const matched = registered.filter((entry: string) => candidates.includes(entry));
    if (!matched.length) {
      throw new Error(`No ${target.kind} scope registered at ${candidates[0]}. Run kitto scope list to see registered paths.`);
    }
    await writeScopeRegistry(home, { ...registry, [key]: registered.filter((entry: string) => !candidates.includes(entry)) });
    console.log(`Removed ${target.kind} scope registration: ${matched[0]}. Instructions, skills and host adapters were left in place.`);
  } finally {
    if (locked) await rm(lock, { recursive: true, force: true });
  }
}

async function scopeCommand(args: string[]): Promise<void> {
  const [operation, ...rest] = args;
  if (!operation || operation === '--help' || operation === '-h') {
    console.log(scopeHelp);
    return;
  }
  if (operation === 'list') {
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h')) {
      console.log(scopeHelp);
      return;
    }
    if (rest.length && (rest.length !== 1 || rest[0] !== '--json')) throw new Error('scope list accepts only --json.');
    const registry = await readScopeRegistry(scopeHome());
    const normalized = {
      ...registry,
      workspaces: [...registry.workspaces],
      workspaceParents: [...(registry.workspaceParents ?? [])],
    };
    console.log(rest.length ? JSON.stringify(normalized, null, 2) : formatScopeList(normalized));
    return;
  }
  if (operation === 'remove') {
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h')) {
      console.log(scopeHelp);
      return;
    }
    return removeScope(rest);
  }
  throw new Error(`Unknown scope command: ${operation}. Use kitto scope --help.`);
}

const MAINTAIN_COMMANDS = new Set(['status', 'versions', 'sync', 'export', 'deps', 'recover', 'remove', 'state-rollback']);

try {
  const [command, ...args] = process.argv.slice(2);
  if (
    (['setup', 'update'].includes(command) || (command === 'memory' && ['init', 'sync'].includes(args[0] ?? ''))) &&
    args.includes('--break-lock')
  ) {
    const stderrNotice = command === 'memory' && args.includes('--json');
    allowStaleLockBreak(true, { stderr: stderrNotice });
    args.splice(args.indexOf('--break-lock'), 1);
    const notice = 'kitto: --break-lock removes a lock only when its recorded owner is no longer running.';
    if (stderrNotice) console.error(notice);
    else console.log(notice);
  }
  if (!command || command === '--help' || command === '-h') console.log(help);
  else if (command === '--version' || command === '-v') console.log(kittoVersion());
  else if (command === 'worktree') {
    if (['start', 'finish', 'apply'].includes(args[0])) {
      const { lifecycleCommand } = await import('../lib/worktree-lifecycle.ts');
      await lifecycleCommand(args[0], args.slice(1));
    } else if (!args.length || ['--help', '-h'].includes(args[0])) {
      const { lifecycleUsage } = await import('../lib/worktree-lifecycle.ts');
      await worktreeCommand(args);
      console.log(lifecycleUsage);
    } else await worktreeCommand(args);
  } else if (command === 'scope') await scopeCommand(args);
  else if (command === 'memory') {
    const { memoryCommand } = await import('../lib/memory-sync.ts');
    await memoryCommand(args);
  } else if (command === 'route') {
    const { routeCommand } = await import('../lib/routing-command.ts');
    await routeCommand(args);
  } else if (command === 'update') {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) console.log(help);
    else await update(args);
  } else if (command === 'hosts') {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) console.log(help);
    else await hostsCommand(args);
  } else if (MAINTAIN_COMMANDS.has(command)) {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) console.log(help);
    else await maintain([command, ...args]);
  } else if (command === 'maintain') {
    if (!args.length || args.includes('--help') || args.includes('-h')) console.log(help);
    else await maintain(args);
  } else if (command === 'setup') {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) console.log(help);
    else if ((args.length === 0 && process.stdin.isTTY && process.stdout.isTTY) || (args.length === 1 && args[0] === '--interactive')) {
      const { runWizard } = await import('../lib/setup-wizard.ts');
      await runWizard();
    } else await setup(parseOptions(args));
  } else throw new Error(`Unknown command: ${command}. Use kitto --help.`);
} catch (error) {
  console.error(`Kitto: ${(error as Error).message}`);
  process.exitCode = 1;
}
