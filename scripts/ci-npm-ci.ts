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

interface Target {
  platform: string;
  arch: string;
  libc: string | undefined;
}

export function runtimeTarget(): Target {
  const report = process.report.getReport() as { header?: { glibcVersionRuntime?: unknown } };
  const libc = process.platform === 'linux' ? (report?.header?.glibcVersionRuntime ? 'glibc' : 'musl') : undefined;
  return { platform: process.platform, arch: process.arch, libc };
}

const admits = (field: string[] | undefined, value: string | undefined): boolean =>
  field === undefined || (value !== undefined && field.includes(value));

export function requiredNativePackages(lockfile: { packages?: Record<string, LockEntry> }, target: Target): string[] {
  const tag = `${target.platform}-${target.arch}`;
  return Object.entries(lockfile.packages ?? {})
    .filter(
      ([path, e]) =>
        e.optional === true &&
        admits(e.os, target.platform) &&
        admits(e.cpu, target.arch) &&
        admits(e.libc, target.libc) &&
        (path.split('/').pop() ?? path).includes(tag),
    )
    .map(([path]) => path)
    .sort();
}

export const packageName = (path: string): string => path.replace(/^(?:.*\/)?node_modules\//, '');
export const missingPackages = (paths: string[], resolve: (path: string) => boolean): string[] => paths.filter((p) => !resolve(p));

function install(prefix: string): void {
  const lockfile = JSON.parse(readFileSync(join(prefix, 'package-lock.json'), 'utf8')) as { packages?: Record<string, LockEntry> };
  const required = requiredNativePackages(lockfile, runtimeTarget());
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const result = spawnSync('npm', ['ci', '--ignore-scripts', `--prefix=${prefix}`], { stdio: 'inherit' });
    if (result.error) throw result.error;
    const missing = missingPackages(required, (p) => existsSync(join(prefix, p, 'package.json')));
    if (result.status === 0 && missing.length === 0) return;
    console.log(
      `npm ci attempt ${attempt}/${attempts} failed (exit ${result.signal ?? result.status}, missing ${missing.map(packageName).join(', ') || 'nothing'}).`,
    );
    rmSync(join(prefix, 'node_modules'), { recursive: true, force: true });
  }
  throw new Error(`npm ci did not produce a usable install after ${attempts} attempts.`);
}

if (process.argv[1] !== undefined && sameLocation(process.argv[1], fileURLToPath(import.meta.url))) {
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
