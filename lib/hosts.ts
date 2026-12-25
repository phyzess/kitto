import { HOST_NAMES, isHostName } from './hosts/registry.ts';
import { upgradeCommand } from './upgrade.ts';
import { compareVersions, isExactPin } from './version-order.ts';
import type { HostName } from '../types/kitto.d.ts';

export interface HostsOptions {
  apply?: boolean;
  json?: boolean;
  host?: HostName;
  version?: string;
}

export { compareVersions };

export function parseHostsArgs(args: string[] = []): HostsOptions {
  const options: Record<string, any> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--check') options.check = true;
    else if (arg === '--apply') options.apply = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--host' || arg === '--version') {
      const value = args[i + 1];
      if (!value || value.startsWith('-')) throw new Error(`Missing value for ${arg}.`);
      options[arg.slice(2)] = value;
      i++;
    } else throw new Error(`Unknown hosts option: ${arg}. Read the Kitto skill or run kitto --help.`);
  }
  if (options.check && options.apply) throw new Error('Choose either --check or --apply for hosts.');
  if (options.apply && options.json) throw new Error('--json is only supported in check mode for hosts.');
  if (options.host && !isHostName(options.host)) {
    throw new Error(`--host must be one of ${HOST_NAMES.join(', ')}.`);
  }
  if (options.version && !isExactPin(options.version)) {
    throw new Error(`--version must be one exact semantic version (got ${options.version}); dist-tags and ranges are refused.`);
  }
  delete options.check;
  return options as HostsOptions;
}

export async function hostsCommand(args: string[] = []): Promise<void> {
  const options = parseHostsArgs(args);
  const forwarded = ['--only', 'hosts', '--no-reconcile'];
  if (options.apply) forwarded.push('--apply');
  if (options.json) forwarded.push('--json');
  if (options.host) forwarded.push('--target', options.host);
  if (options.version) forwarded.push('--version', options.version);
  return upgradeCommand(forwarded);
}
