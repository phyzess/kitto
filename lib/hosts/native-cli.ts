import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOST_SPECS } from './registry.ts';
import { readVersion } from '../version-order.ts';
import { available, run } from '../process.ts';
import { globalToolCwd, globalToolEnv } from '../tool-node.ts';
import type { HostCapabilities, HostName, HostReport } from '../../types/kitto.d.ts';

export interface NativeCliOptions {
  scratchHomeVariable?: string;
  capabilityArgs?: Record<string, string[]>;
}

export interface NativeCli {
  name: string;
  available(): boolean;
  inspect(): HostReport;
  reportVersion(): void;
}

export function nativeCli(name: HostName, { scratchHomeVariable = undefined, capabilityArgs = {} }: NativeCliOptions = {}): NativeCli {
  const spec = HOST_SPECS[name];
  const withProbeEnv = <T>(callback: (env: NodeJS.ProcessEnv, cwd: string | undefined) => T): T => {
    const baseEnv = globalToolEnv(process.env);
    const cwd = globalToolCwd(baseEnv);
    if (!scratchHomeVariable) return callback(baseEnv, cwd);
    const probe = mkdtempSync(join(tmpdir(), 'kitto-codex-check-'));
    try {
      return callback({ ...baseEnv, [scratchHomeVariable]: probe }, cwd);
    } finally {
      rmSync(probe, { recursive: true, force: true });
    }
  };
  const capabilities = (env: NodeJS.ProcessEnv, cwd: string | undefined): HostCapabilities =>
    Object.fromEntries(
      Object.entries(capabilityArgs).map(([capability, args]) => [
        capability,
        spawnSync(name, args, { stdio: 'ignore', timeout: 8000, env, ...(cwd ? { cwd } : {}) }).status === 0,
      ]),
    );
  return {
    name,
    available: () => withProbeEnv((env, cwd) => available(name, env, cwd)),
    inspect: () =>
      withProbeEnv((env, cwd) => {
        const result = spawnSync(name, ['--version'], { encoding: 'utf8', timeout: 8000, env, ...(cwd ? { cwd } : {}) });
        const stdout = (result.stdout ?? '').trim();
        const actual = !result.error && result.status === 0 ? readVersion(stdout) : null;
        const missing = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
        const detail = stdout.split('\n')[0] || (result.stderr ?? '').trim().split('\n')[0] || `exit ${result.status}`;
        return {
          name,
          actual,
          status: missing ? 'missing' : actual ? 'found' : 'unreadable',
          detail,
          capabilities: missing ? {} : capabilities(env, cwd),
        };
      }),
    reportVersion: () => {
      try {
        const output = withProbeEnv((env, cwd) => run(name, ['--version'], { capture: true, timeout: 8000, env, ...(cwd ? { cwd } : {}) }));
        const actual = readVersion(output) || output.split('\n')[0];
        console.log(`  ${name}: ${actual} (${spec.package}; channel: ${spec.channel})`);
      } catch {
        console.log(`  ${name}: not found (install ${spec.package}; channel: ${spec.channel})`);
      }
    },
  };
}
