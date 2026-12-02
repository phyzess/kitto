import { noteAction } from './action.ts';
import { nativeCli } from './native-cli.ts';
import type { HostAdapter, HostReport } from '../../types/kitto.d.ts';

export interface AgyAdapterDeps {
  inspect?: () => HostReport;
}

export function createAgyAdapter({ inspect = undefined }: AgyAdapterDeps = {}): HostAdapter {
  const cli = nativeCli('agy');
  return {
    ...cli,
    ...(inspect ? { inspect } : {}),
    plan: () => [],
    planConnect: () => [
      noteAction('agy', 'Antigravity CLI (agy): global rules and shared skills deployed; no extra native registration required.'),
    ],
    planDetach: () => [
      noteAction('agy', 'Antigravity CLI (agy): no native plugin registration to detach; managed rules and skills are handled by Kitto.'),
    ],
  };
}
