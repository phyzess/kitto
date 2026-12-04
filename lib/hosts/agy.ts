import { join } from 'node:path';
import { applyAgyMcp, removeAgyMcp } from '../agy-mcp.ts';
import { atomicJson } from '../fs-atomic.ts';
import { kittoHome } from '../kitto-home.ts';
import { hostAction, noteAction } from './action.ts';
import { nativeCli } from './native-cli.ts';
import type { PreviewOptions } from './action.ts';
import type { HostAdapter, HostReport, State } from '../../types/kitto.d.ts';

export interface AgyAdapterDeps {
  home?: string;
  syncMcp?: typeof applyAgyMcp;
  removeMcp?: typeof removeAgyMcp;
  inspect?: () => HostReport;
}

const quiet = { log: () => {}, warn: () => {} };

export function createAgyAdapter({
  home = kittoHome(),
  syncMcp = applyAgyMcp,
  removeMcp = removeAgyMcp,
  inspect = undefined,
}: AgyAdapterDeps = {}): HostAdapter {
  const statePath = join(home, 'state.json');
  const cli = nativeCli('agy');
  return {
    ...cli,
    ...(inspect ? { inspect } : {}),
    plan: (state: State) => [
      hostAction('agy', 'sync-mcp', 'sync Kitto MCP servers into Antigravity mcp_config.json', {
        phase: 'post-skills',
        apply: async () => {
          await syncMcp(state, { save: () => atomicJson(statePath, state) });
        },
      }),
    ],
    planConnect: () => [
      noteAction('agy', 'Antigravity CLI (agy): global rules, shared skills and MCP deployed; no extra native registration required.'),
    ],
    planDetach: (state: State) => {
      const mcp =
        (apply: boolean) =>
        ({ announce = true }: PreviewOptions = {}) =>
          removeMcp(state, {
            apply,
            save: () => atomicJson(statePath, state),
            ...(announce ? {} : quiet),
          });
      return [
        hostAction('agy', 'detach-mcp', 'remove Kitto-owned MCP servers from Antigravity mcp_config.json', {
          phase: 'detach',
          preview: mcp(false),
          apply: mcp(true),
        }),
        noteAction(
          'agy',
          'Antigravity CLI (agy): no native plugin registration to detach; managed rules, skills and MCP handled by Kitto.',
        ),
      ];
    },
  };
}
