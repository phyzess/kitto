import type { HostName } from '../../types/kitto.d.ts';

export type HostChannel = 'native-self-update' | 'npm-global' | 'app-managed';

export interface HostSpec {
  name: HostName;
  label: string;
  package: string;
  installer: 'npm' | 'native';
  channel: HostChannel;
  node?: string;
  homeKey: `${HostName}Home`;
  configDir: string;
  skillFallbackDir: string;
  instructionsFile: string;
}

export const HOST_NAMES: readonly HostName[] = ['pi', 'codex', 'dsh', 'agy', 'claude'] as const;

export function isHostName(value: unknown): value is HostName {
  return typeof value === 'string' && HOST_NAMES.includes(value as HostName);
}

export const HOST_SPECS: Record<HostName, HostSpec> = {
  pi: {
    name: 'pi',
    label: 'Pi',
    package: '@earendil-works/pi-coding-agent',
    installer: 'npm',
    channel: 'native-self-update',
    node: '22.19.0',
    homeKey: 'piHome',
    configDir: 'config/pi',
    skillFallbackDir: 'skills',
    instructionsFile: 'AGENTS.md',
  },
  codex: {
    name: 'codex',
    label: 'Codex',
    package: '@openai/codex',
    installer: 'npm',
    channel: 'native-self-update',
    homeKey: 'codexHome',
    configDir: 'config/codex',
    skillFallbackDir: 'skills',
    instructionsFile: 'AGENTS.md',
  },
  dsh: {
    name: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    package: '@deepseek-ai/dsh',
    installer: 'npm',
    channel: 'npm-global',
    node: '24.9.0',
    homeKey: 'dshHome',
    configDir: 'config/dsh',
    skillFallbackDir: 'skills',
    instructionsFile: 'AGENTS.md',
  },
  agy: {
    name: 'agy',
    label: 'Antigravity CLI (agy)',
    package: 'agy',
    installer: 'native',
    channel: 'native-self-update',
    homeKey: 'agyHome',
    configDir: 'config/agy',
    skillFallbackDir: 'skills',
    instructionsFile: 'AGENTS.md',
  },
  claude: {
    name: 'claude',
    label: 'Claude Code',
    package: 'claude',
    installer: 'native',
    channel: 'native-self-update',
    homeKey: 'claudeHome',
    configDir: 'config/claude',
    skillFallbackDir: 'skills',
    instructionsFile: 'CLAUDE.md',
  },
};
