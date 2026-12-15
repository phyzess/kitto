import { join } from 'node:path';
import { applyClaudeMcp, buildClaudeMcpPlan, removeClaudeMcp } from '../claude-mcp.ts';
import { atomicJson } from '../fs-atomic.ts';
import { kittoHome } from '../kitto-home.ts';
import { hostAction, noteAction } from './action.ts';
import { nativeCli } from './native-cli.ts';
import type { ClaudeMcpPlan } from '../claude-mcp.ts';
import type { PreviewOptions } from './action.ts';
import type { HostAdapter, HostReport, State } from '../../types/kitto.d.ts';

export interface ClaudeAdapterDeps {
  home?: string;
  mcpPlan?: ClaudeMcpPlan;
  syncMcp?: typeof applyClaudeMcp;
  removeMcp?: typeof removeClaudeMcp;
  inspect?: () => HostReport;
}

const quiet = { log: () => {}, warn: () => {} };

export function createClaudeAdapter({
  home = kittoHome(),
  mcpPlan = undefined,
  syncMcp = applyClaudeMcp,
  removeMcp = removeClaudeMcp,
  inspect = undefined,
}: ClaudeAdapterDeps = {}): HostAdapter {
  const statePath = join(home, 'state.json');
  const cli = nativeCli('claude');
  return {
    ...cli,
    ...(inspect ? { inspect } : {}),
    plan: (state: State) => [
      hostAction('claude', 'sync-mcp', 'sync Kitto MCP servers into Claude Code user config (.claude.json)', {
        phase: 'post-skills',
        apply: async () => {
          await syncMcp(state, { plan: mcpPlan, save: () => atomicJson(statePath, state) });
        },
      }),
    ],
    planConnect: () => [
      noteAction('claude', 'Claude Code (claude): global rules, shared skills, and MCP deployed; no extra native registration required.'),
    ],
    planDetach: (state: State) => {
      let cachedRemovePlan: Promise<ClaudeMcpPlan> | undefined;
      const sharedRemovePlan = () => (cachedRemovePlan ??= buildClaudeMcpPlan(state, []));
      const mcp =
        (apply: boolean) =>
        async ({ announce = true }: PreviewOptions = {}) => {
          const plan = await sharedRemovePlan();
          return removeMcp(state, {
            apply,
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
        noteAction(
          'claude',
          'Claude Code (claude): no native plugin registration to detach; managed rules, skills, and MCP handled by Kitto.',
        ),
      ];
    },
  };
}
