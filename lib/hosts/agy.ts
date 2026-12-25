import { join } from 'node:path';
import { applyAgyHooks, buildAgyHooksPlan, removeAgyHooks } from '../agy-hooks.ts';
import { applyAgyMcp, removeAgyMcp } from '../agy-mcp.ts';
import { atomicJson } from '../fs-atomic.ts';
import { kittoHome } from '../kitto-home.ts';
import { hostAction, noteAction } from './action.ts';
import { nativeCli } from './native-cli.ts';
import type { AgyHooksPlan } from '../agy-hooks.ts';
import type { PreviewOptions } from './action.ts';
import type { HostAdapter, HostReport, State } from '../../types/kitto.d.ts';

export interface AgyAdapterDeps {
  home?: string;
  hooksPlan?: AgyHooksPlan;
  syncMcp?: typeof applyAgyMcp;
  removeMcp?: typeof removeAgyMcp;
  syncHooks?: typeof applyAgyHooks;
  removeHooks?: typeof removeAgyHooks;
  inspect?: () => HostReport;
}

const quiet = { log: () => {}, warn: () => {} };

export function createAgyAdapter({
  home = kittoHome(),
  hooksPlan = undefined,
  syncMcp = applyAgyMcp,
  removeMcp = removeAgyMcp,
  syncHooks = applyAgyHooks,
  removeHooks = removeAgyHooks,
  inspect = undefined,
}: AgyAdapterDeps = {}): HostAdapter {
  const runtime = join(home, 'runtime');
  const statePath = join(home, 'state.json');
  const cli = nativeCli('agy');
  return {
    ...cli,
    ...(inspect ? { inspect } : {}),
    plan: (state: State) => [
      hostAction('agy', 'sync-mcp', 'sync Kitto MCP servers into Antigravity mcp_config.json', {
        phase: 'post-skills',
        apply: async () => {
          await syncMcp(state, { save: () => atomicJson(statePath, state), warn: () => {} });
        },
      }),
      hostAction('agy', 'sync-hooks', 'sync Kitto guard hooks into Antigravity hooks.json', {
        phase: 'post-skills',
        apply: async () => {
          await syncHooks(state, { runtime, plan: hooksPlan, save: () => atomicJson(statePath, state) });
        },
      }),
    ],
    planConnect: () => [
      noteAction(
        'agy',
        'Antigravity CLI (agy): global rules, shared skills, MCP and guard hooks deployed; no extra native registration required.',
      ),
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
      let cachedRemovePlan: Promise<AgyHooksPlan> | undefined;
      const sharedRemovePlan = () => (cachedRemovePlan ??= buildAgyHooksPlan(state, { runtime, remove: true }));
      const hooks =
        (apply: boolean) =>
        async ({ announce = true }: PreviewOptions = {}) => {
          const plan = await sharedRemovePlan();
          return removeHooks(state, {
            apply,
            runtime,
            plan,
            save: () => atomicJson(statePath, state),
            ...(announce ? {} : quiet),
          });
        };
      return [
        hostAction('agy', 'detach-mcp', 'remove Kitto-owned MCP servers from Antigravity mcp_config.json', {
          phase: 'detach',
          preview: mcp(false),
          apply: mcp(true),
        }),
        hostAction('agy', 'detach-hooks', 'remove Kitto-owned guard hooks from Antigravity hooks.json', {
          phase: 'detach',
          preview: hooks(false),
          apply: hooks(true),
        }),
        noteAction(
          'agy',
          'Antigravity CLI (agy): no native plugin registration to detach; managed rules, skills, MCP and hooks handled by Kitto.',
        ),
      ];
    },
  };
}
