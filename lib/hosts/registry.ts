import { hosts } from '../host-pins.ts';
import type { HostName } from '../../types/kitto.d.ts';

export interface HostSpec {
  name: HostName;
  label: string;
  homeKey: `${HostName}Home`;
  configDir: string;
  skillFallbackDir: string;
  instructionsFile: string;
}

export const HOST_NAMES: readonly HostName[] = Object.keys(hosts) as HostName[];

export function isHostName(value: unknown): value is HostName {
  return typeof value === 'string' && HOST_NAMES.includes(value as HostName);
}

export const HOST_SPECS: Record<HostName, HostSpec> = {
  pi: {
    name: 'pi',
    label: 'Pi',
    homeKey: 'piHome',
    configDir: 'config/pi',
    skillFallbackDir: 'skills',
    instructionsFile: 'AGENTS.md',
  },
  codex: {
    name: 'codex',
    label: 'Codex',
    homeKey: 'codexHome',
    configDir: 'config/codex',
    skillFallbackDir: 'skills',
    instructionsFile: 'AGENTS.md',
  },
  dsh: {
    name: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    homeKey: 'dshHome',
    configDir: 'config/dsh',
    skillFallbackDir: 'skills',
    instructionsFile: 'AGENTS.md',
  },
  agy: {
    name: 'agy',
    label: 'Antigravity CLI (agy)',
    homeKey: 'agyHome',
    configDir: 'config/agy',
    skillFallbackDir: 'skills',
    instructionsFile: 'AGENTS.md',
  },
  claude: {
    name: 'claude',
    label: 'Claude Code',
    homeKey: 'claudeHome',
    configDir: 'config/claude',
    skillFallbackDir: 'skills',
    instructionsFile: 'CLAUDE.md',
  },
};
