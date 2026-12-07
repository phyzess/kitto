import type { HostName } from '../types/kitto.d.ts';

export interface HostPin {
  package: string;
  version: string;
  node?: string;
  installer?: 'npm' | 'native';
  tarball?: { repo: string; updater: string };
}

export const hosts: Record<HostName, HostPin> = {
  pi: {
    package: '@earendil-works/pi-coding-agent',
    version: '1.5.2',
    node: '22.19.0',
    tarball: { repo: 'earendil-works/pi', updater: '~/.local/share/pi/upgrade.sh' },
  },
  codex: { package: '@openai/codex', version: '0.170.0' },
  dsh: { package: '@deepseek-ai/dsh', version: '0.2.2-rc.2', node: '24.9.0' },
  agy: { package: 'agy', version: '1.5.21', installer: 'native' },
};
export const routingHostVersion = '0.2.2-rc.5';
export const pnpmVersion = '12.21.0';
