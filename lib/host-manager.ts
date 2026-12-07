import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HostPin } from './host-pins.ts';

export type ManagerKind = 'npm' | 'tarball';

export interface ManagerCommand {
  kind: ManagerKind;
  command: string[];
}

export interface ResolvedManager extends ManagerCommand {
  alternate: ManagerCommand | null;
  note: string | null;
}

export const isManagerKind = (value: string): value is ManagerKind => value === 'npm' || value === 'tarball';

export function expandHome(path: string): string {
  if (path === '~') return homedir();
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

export function managerFromEnv(name: string): ManagerKind | undefined {
  const raw = process.env[`KITTO_HOST_MANAGER_${name.toUpperCase()}`];
  return raw && isManagerKind(raw) ? raw : undefined;
}

function npmManager(pin: HostPin, target: string): ManagerCommand {
  return { kind: 'npm', command: ['npm', 'install', '--global', `${pin.package}@${target}`] };
}

function tarballManager(pin: HostPin, target: string): ManagerCommand | null {
  if (!pin.tarball) return null;
  return { kind: 'tarball', command: ['bash', expandHome(pin.tarball.updater), '--version', target] };
}

export function resolveHostManager(name: string, pin: HostPin, target: string, override?: ManagerKind): ResolvedManager {
  const npm = npmManager(pin, target);
  const tarball = tarballManager(pin, target);
  const requested = override ?? managerFromEnv(name);
  const preferred = requested ?? 'npm';
  const available = (kind: ManagerKind) => kind !== 'tarball' || tarball !== null;
  const kind = available(preferred) ? preferred : 'npm';
  const note = requested && kind !== requested ? `requested ${requested}, but ${name} declares no such manager; using npm` : null;
  const chosen = kind === 'tarball' && tarball ? tarball : npm;
  return { ...chosen, alternate: chosen.kind === 'tarball' ? npm : tarball, note };
}
