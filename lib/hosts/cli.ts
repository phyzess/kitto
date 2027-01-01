import { HOST_SPECS } from './registry.ts';
import { run } from '../process.ts';
import { globalToolCwd, globalToolEnv } from '../tool-node.ts';
import { meetsBaseline } from '../version-order.ts';
import { adapterFor, selectedAdapters } from './index.ts';
import type { HostName, HostReport, State } from '../../types/kitto.d.ts';

function reportHost(report: HostReport) {
  const { name } = report;
  if (report.status === 'unreadable') {
    console.warn(`kitto: ${name}: could not read its version (${report.detail}); continuing, but its native integration is unverified.`);
  } else {
    console.log(`${name}: ${report.actual}`);
  }
}

export const availableHost = (name: HostName): boolean => adapterFor({} as State, name).available();

export function checkSelectedHosts(agents: HostName[], installAgents: boolean | undefined): HostReport[] {
  const reports: HostReport[] = [];
  for (const name of agents) {
    const spec = HOST_SPECS[name];
    const adapter = adapterFor({} as State, name);
    if (!adapter.available()) {
      if (spec.installer === 'native') {
        throw new Error(`${name} is missing. Install it natively; Kitto does not install ${name} via npm.`);
      }
      if (!installAgents) throw new Error(`${name} is missing. Install it natively or add --install-agents.`);
      const requiredNode = spec.node;
      if (requiredNode && !meetsBaseline(process.versions.node, requiredNode)) {
        throw new Error(`Installing ${name} through npm requires Node >=${requiredNode}.`);
      }
      console.log(`Install missing CLI: ${spec.package}`);
      continue;
    }
    const report = adapter.inspect();
    reports.push(report);
    reportHost(report);
  }
  return reports;
}

export function installMissingHosts(agents: HostName[]): void {
  for (const name of agents) {
    const spec = HOST_SPECS[name];
    const adapter = adapterFor({} as State, name);
    if (adapter.available()) continue;
    if (spec.installer === 'native') {
      throw new Error(`${name} is installed natively; Kitto cannot install it through npm.`);
    }
    const env = globalToolEnv();
    const cwd = globalToolCwd(env);
    run('npm', ['install', '--global', spec.package], { env, ...(cwd ? { cwd } : {}) });
    const report = adapter.inspect();
    if (report.status !== 'found') {
      throw new Error(
        `${name}: npm finished, but the CLI reports ${report.actual ?? report.status} (${report.detail}). ` +
          'Check PATH and the npm global prefix; Kitto wrote no state.',
      );
    }
    console.log(`${name}: ${report.actual} (installed)`);
  }
}

export function hostCliVersions(state: State): void {
  console.log('Host CLIs (use each host native manager or `kitto hosts`):');
  for (const adapter of selectedAdapters(state)) adapter.reportVersion();
}
