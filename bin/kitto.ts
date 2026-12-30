#!/usr/bin/env node
import { allowStaleLockBreak, maintain, parseOptions, setup, update } from '../lib/kitto.ts';
import { hostsCommand } from '../lib/hosts.ts';
import { kittoVersion } from '../lib/kitto-home.ts';

const help = `Kitto — portable personal agent configuration

  kitto --version             Print the Kitto version
  kitto setup [--agents pi,codex,dsh,agy,claude] [--source PATH_OR_GIT_URL] [--ref BRANCH_OR_TAG]
              [--dsh-profile PROFILE] [--install-agents] [--dry-run] [--adopt]
              [--include-private|--no-include-private]
              [--dotfiles|--no-dotfiles]
              [--routing-boundary personal|company|custom|skip] [--routing-routes PROVIDER/MODEL,...]
  kitto route probe [--allow-network] [--pools UPSTREAM[:POOL],...] [--no-cache] [--json]
                               Collect zero-inference pool health and UTC pricing window evidence
  kitto route resolve --input FILE | --role ROLE --tier T0|T1|T2 --host pi|codex|dsh|agy|claude [--exclude-family FAMILY]
                               Resolve routes from probe evidence and local policy
  kitto route report-failure --pool POOL --upstream UPSTREAM [--model MODEL] --kind quota|rate_limit|outage|auth
                               Record a pool or model failure in the local health ledger
  kitto route clear-pool --pool POOL --upstream UPSTREAM [--model MODEL]
                               Clear a recorded failure hold from the local health ledger
  kitto setup --break-lock            Continue after a provably abandoned lock (setup/update)
  kitto setup --recover [--dry-run]   Restore the last working Kitto code
  kitto update [--check|--apply] [--rebuild] [--verbose] [--adopt] [--with-vault] [--include-private|--no-include-private] [--dotfiles|--no-dotfiles]
                                      Preview (the default; --check makes it explicit) or apply:
                                      fetch and fast-forward the source branch, rebuild and refresh
                                      the installed runtime copy when Kitto source code changed,
                                      then deploy configuration, skills and MCP (and optionally sync the memory vault)
  kitto status                        Show deployed state, kitto-node launcher health, memory vault staleness, external skills, and CodeGraph indexes
  kitto sync [--apply] [--verbose] [--adopt] [--dotfiles|--no-dotfiles]
                                      Preview or apply local configuration, skills, external skills, MCP, and optional dotfiles deployment
  kitto deps [--apply]                Check or install missing skill and MCP executables
  kitto versions [--online] [--json]  Inspect local (or online with --online) tool versions (JSON)
  kitto export [--apply]              Preview or export Pi configuration back to the source repository
  kitto remove [--apply]              Preview or remove Kitto host integration
  kitto recover [--apply]             Preview or restore the last working Kitto runtime
  kitto maintain <operation> [flags]  Run any maintenance operation explicitly (same as top-level commands)
  kitto hosts [--check|--apply] [--host NAME] [--version VERSION] [--json]
                                      Alias for kitto upgrade --only hosts --no-reconcile
  kitto upgrade [--check|--apply] [--only hosts,pi-packages,mcp,deps,tools,skills] [--target NAME]
                [--version VERSION] [--no-reconcile] [--json] [--verbose]
                                      Check or upgrade host CLIs, Pi packages, MCP npx caches, managed
                                      dependencies, and optional local tools/skill repos (capabilities.json),
                                      then reconcile local config via kitto sync --apply.
  kitto memory init [--dir PATH] [--repo URL] [--branch NAME] [--apply] [--json]
                              Preview or initialize the Private Memory Vault and record state.json memory config
  kitto memory status [--check-remote] [--json]
                              Show resolved vault path, Git sync status, active project-key and legacy hindsight state
  kitto memory sync [--apply] [--json]
                              Preview or sync the Private Memory Vault (secret scan, JSONL merge, MD conflict files)
  kitto memory resolve [--keep local|remote] [--all | <path>...] [--apply] [--json]
                              Preview or retire conflict/malformed Private Memory Vault artifacts
  kitto worktree status [--repo PATH] [--json]
                              List linked Git worktrees and archive safety status
  kitto worktree archive [PATH] [--apply] [--force] [--delete-branch] [--json]
                              Preview or safely archive the current (or specified) linked worktree
  kitto worktree gc [--repo PATH] [--age N] [--apply] [--delete-branch] [--json]
                              Preview or remove merged, clean, inactive linked worktrees (default 7d)
  kitto git push [--repo PATH] [--remote NAME] [--commit MSG] [--json] [-- <git-push-args>...]
                              Push current branch with dirty check, auto-upstream, rebase, and error hints
  kitto git lock-guard [--repo PATH] [--max-age SECONDS] [--apply] [--json]
                              Preview or remove provably stale .git/*.lock files (4-condition check)

kitto update only previews unless --apply is used (--check is the same preview, written explicitly);
it updates Kitto's code copy and configuration, never a host CLI or the Kitto package itself.
Host CLIs are managed through their native updaters or explicitly pinned with kitto hosts --apply --host NAME --version VERSION.
Setup probes host CLI capabilities directly instead of gating on hardcoded baseline versions.
Kitto needs Node >=26 and Git; skills run Kitto tooling through ~/.agents/bin/kitto-node.
DSH web/headless needs pnpm and uses the web profile by default. The Desktop app owns the desktop
profile: Kitto deploys only its global AGENTS.md and skills, never checks or installs a dsh CLI, and
adds no bundle or profile patch.
Host CLIs have their own Node requirements.
MCP credentials are references only: env/header values must be a whole \${VAR}
(or Authorization: Bearer \${VAR}). Literal values and tokens are skipped, never copied.
config/pi/mcp.private.json and config/pi/local/mcp.json are excluded unless
--include-private is set; the choice is remembered in state.json and can be changed
with a later setup/update.
`;

const MAINTAIN_COMMANDS = new Set(['status', 'versions', 'sync', 'export', 'deps', 'recover', 'remove']);

try {
  const [command, ...args] = process.argv.slice(2);
  if (
    (['setup', 'update', 'upgrade'].includes(command) || (command === 'memory' && ['init', 'sync'].includes(args[0] ?? ''))) &&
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
  else if (command === 'memory') {
    const { memoryCommand } = await import('../lib/memory-sync.ts');
    await memoryCommand(args);
  } else if (command === 'route') {
    const { routeCommand } = await import('../lib/routing-command.ts');
    await routeCommand(args);
  } else if (command === 'worktree') {
    const { worktreeCommand } = await import('../lib/worktree.ts');
    await worktreeCommand(args);
  } else if (command === 'git') {
    const { gitCommand } = await import('../lib/git.ts');
    await gitCommand(args);
  } else if (command === 'update') {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) console.log(help);
    else await update(args);
  } else if (command === 'hosts') {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) console.log(help);
    else await hostsCommand(args);
  } else if (command === 'upgrade') {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) console.log(help);
    else {
      const { upgradeCommand } = await import('../lib/upgrade.ts');
      await upgradeCommand(args);
    }
  } else if (MAINTAIN_COMMANDS.has(command)) {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) console.log(help);
    else await maintain([command, ...args]);
  } else if (command === 'maintain') {
    if (!args.length || args.includes('--help') || args.includes('-h')) console.log(help);
    else await maintain(args);
  } else if (command === 'setup') {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) console.log(help);
    else await setup(parseOptions(args));
  } else throw new Error(`Unknown command: ${command}. Use kitto --help.`);
} catch (error) {
  console.error(`Kitto: ${(error as Error).message}`);
  process.exitCode = 1;
}
