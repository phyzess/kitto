import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameLocation } from '../lib/paths.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const attempts = 3;

interface LockEntry {
  os?: string[];
  cpu?: string[];
  libc?: string[];
  optional?: boolean;
}

interface Lockfile {
  packages?: Record<string, LockEntry>;
}

interface Target {
  platform: string;
  arch: string;
  libc: string | undefined;
}

export function runtimeTarget(): Target {
  const report: unknown = process.report.getReport();
  const header = typeof report === 'object' && report !== null && 'header' in report ? report.header : undefined;
  const glibc = typeof header === 'object' && header !== null && 'glibcVersionRuntime' in header && header.glibcVersionRuntime;
  const libc = process.platform === 'linux' ? (glibc ? 'glibc' : 'musl') : undefined;
  return { platform: process.platform, arch: process.arch, libc };
}

const lastSegment = (name: string): string => name.split('/').pop() ?? name;

const admits = (field: string[] | undefined, value: string | undefined): boolean =>
  field === undefined || (value !== undefined && field.includes(value));

function namesPlatformBuild(path: string, target: Target): boolean {
  return lastSegment(path).includes(`${target.platform}-${target.arch}`);
}

export function requiredNativePackages(lockfile: Lockfile, target: Target): string[] {
  return Object.entries(lockfile.packages ?? {})
    .filter(([, entry]) => entry.optional === true)
    .filter(([, entry]) => admits(entry.os, target.platform) && admits(entry.cpu, target.arch) && admits(entry.libc, target.libc))
    .map(([path]) => path)
    .filter((path) => namesPlatformBuild(path, target))
    .sort();
}

export function packageName(path: string): string {
  return path.replace(/^(?:.*\/)?node_modules\//, '');
}

export function missingPackages(paths: string[], resolve: (path: string) => boolean): string[] {
  return paths.filter((path) => !resolve(path));
}

function resolves(prefix: string): (path: string) => boolean {
  return (path) => existsSync(join(prefix, path, 'package.json'));
}

function install(prefix: string): void {
  const required = requiredNativePackages(JSON.parse(readFileSync(join(prefix, 'package-lock.json'), 'utf8')) as Lockfile, runtimeTarget());
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const result = spawnSync('npm', ['ci', '--ignore-scripts', `--prefix=${prefix}`], { stdio: 'inherit' });
    if (result.error) throw result.error;
    const missing = missingPackages(required, resolves(prefix));
    if (result.status === 0 && missing.length === 0) return;
    console.log(
      `npm ci attempt ${attempt}/${attempts} left the install unusable (exit ${result.signal ?? result.status}, missing ${missing.map(packageName).join(', ') || 'nothing'}).`,
    );
    rmSync(join(prefix, 'node_modules'), { recursive: true, force: true });
  }
  throw new Error(`npm ci did not produce a usable install after ${attempts} attempts.`);
}

function invokedDirectly(): boolean {
  return process.argv[1] !== undefined && sameLocation(process.argv[1], fileURLToPath(import.meta.url));
}

if (invokedDirectly()) {
  const [flag, prefix, ...rest] = process.argv.slice(2);
  if (rest.length > 0 || (flag !== undefined && (flag !== '--prefix' || prefix === undefined))) {
    console.error('Usage: node scripts/ci-npm-ci.ts [--prefix DIR]');
    process.exitCode = 2;
  } else {
    try {
      install(prefix ?? root);
    } catch (error) {
      console.error(`Dependency install failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}
