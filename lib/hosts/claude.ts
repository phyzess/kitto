import { join } from 'node:path';
import { applyClaudeHooks, buildClaudeHooksPlan, removeClaudeHooks } from '../claude-hooks.ts';
import { applyClaudeMcp, buildClaudeMcpPlan, removeClaudeMcp } from '../claude-mcp.ts';
import { atomicJson } from '../fs-atomic.ts';
import { kittoHome } from '../kitto-home.ts';
import { hostAction, noteAction } from './action.ts';
import { nativeCli } from './native-cli.ts';
import type { ClaudeHooksPlan } from '../claude-hooks.ts';
import type { ClaudeMcpPlan } from '../claude-mcp.ts';
import type { PreviewOptions } from './action.ts';
import type { HostAdapter, HostReport, State } from '../../types/kitto.d.ts';

export interface ClaudeAdapterDeps {
  home?: string;
  mcpPlan?: ClaudeMcpPlan;
  hooksPlan?: ClaudeHooksPlan;
  syncMcp?: typeof applyClaudeMcp;
  removeMcp?: typeof removeClaudeMcp;
  syncHooks?: typeof applyClaudeHooks;
  removeHooks?: typeof removeClaudeHooks;
  inspect?: () => HostReport;
}

const quiet = { log: () => {}, warn: () => {} };

export function createClaudeAdapter({
  home = kittoHome(),
  mcpPlan = undefined,
  hooksPlan = undefined,
  syncMcp = applyClaudeMcp,
  removeMcp = removeClaudeMcp,
  syncHooks = applyClaudeHooks,
  removeHooks = removeClaudeHooks,
  inspect = undefined,
}: ClaudeAdapterDeps = {}): HostAdapter {
  const runtime = join(home, 'runtime');
  const statePath = join(home, 'state.json');
  const cli = nativeCli('claude');
  return {
    ...cli,
    ...(inspect ? { inspect } : {}),
    plan: (state: State) => [
      hostAction('claude', 'sync-mcp', 'sync Kitto MCP servers into Claude Code user config (.claude.json)', {
        phase: 'post-skills',
        apply: async () => {
          await syncMcp(state, { plan: mcpPlan, save: () => atomicJson(statePath, state), warn: () => {} });
        },
      }),
      hostAction('claude', 'sync-hooks', 'sync Kitto guard hooks into Claude Code settings.json', {
        phase: 'post-skills',
        apply: async () => {
          await syncHooks(state, { runtime, plan: hooksPlan, save: () => atomicJson(statePath, state) });
        },
      }),
    ],
    planConnect: () => [
      noteAction(
        'claude',
        'Claude Code (claude): global rules, shared skills, MCP and guard hooks deployed; no extra native registration required.',
      ),
    ],
    planDetach: (state: State) => {
      let cachedRemoveMcpPlan: Promise<ClaudeMcpPlan> | undefined;
      const sharedRemoveMcpPlan = () => (cachedRemoveMcpPlan ??= buildClaudeMcpPlan(state, []));
      const mcp =
        (apply: boolean) =>
        async ({ announce = true }: PreviewOptions = {}) => {
          const plan = await sharedRemoveMcpPlan();
          return removeMcp(state, {
            apply,
            plan,
            save: () => atomicJson(statePath, state),
            ...(announce ? {} : quiet),
          });
        };
      let cachedRemoveHooksPlan: Promise<ClaudeHooksPlan> | undefined;
      const sharedRemoveHooksPlan = () => (cachedRemoveHooksPlan ??= buildClaudeHooksPlan(state, { runtime, remove: true }));
      const hooks =
        (apply: boolean) =>
        async ({ announce = true }: PreviewOptions = {}) => {
          const plan = await sharedRemoveHooksPlan();
          return removeHooks(state, {
            apply,
            runtime,
            plan,
            save: () => atomicJson(statePath, state),
            ...(announce ? {} : quiet),
          });
        };
      return [
        hostAction('claude', 'detach-mcp', 'remove Kitto-owned MCP servers from Claude Code user config (.claude.json)', {
          phase: 'detach',
          preview: mcp(false),
          apply: mcp(true),
        }),
        hostAction('claude', 'detach-hooks', 'remove Kitto-owned guard hooks from Claude Code settings.json', {
          phase: 'detach',
          preview: hooks(false),
          apply: hooks(true),
        }),
        noteAction(
          'claude',
          'Claude Code (claude): no native plugin registration to detach; managed rules, skills, MCP and hooks handled by Kitto.',
        ),
      ];
    },
  };
}
