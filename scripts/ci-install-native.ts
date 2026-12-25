import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_SPECS } from '../lib/hosts/registry.ts';
import { sameLocation } from '../lib/paths.ts';

export const CI_HOST_PINS = {
  pi: { package: HOST_SPECS.pi.package, version: '1.5.2' },
  codex: { package: HOST_SPECS.codex.package, version: '0.170.0' },
  dsh: { package: HOST_SPECS.dsh.package, version: '0.2.2-rc.2' },
} as const;

export const CI_PNPM_VERSION = '12.21.0';

export function runCiInstallNative(): void {
  const runner = process.env.RUNNER_TEMP;
  if (!runner || !isAbsolute(runner) || !statSync(runner, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('RUNNER_TEMP must be an absolute directory.');
  }

  const platform = `${process.platform}-${process.arch}`;
  const supported = new Set(['linux-x64', 'darwin-arm64', 'darwin-x64']);
  if (!supported.has(platform)) throw new Error(`Unsupported native pnpm platform: ${platform}.`);
  const report = process.report.getReport() as { header?: { glibcVersionRuntime?: unknown } };
  if (platform === 'linux-x64' && !report?.header?.glibcVersionRuntime) {
    throw new Error('The Linux native pnpm package requires glibc.');
  }

  const verifyOnly = process.argv.includes('--verify-only');
  const prefix = join(realpathSync(runner), 'kitto-hosts');
  const pnpmPackage = `@pnpm/exe.${platform}`;
  if (!verifyOnly) {
    try {
      mkdirSync(prefix);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new Error(`Native host prefix already exists: ${prefix}.`);
      }
      throw error;
    }
    execFileSync(
      'npm',
      [
        'install',
        '--prefix',
        prefix,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        `${pnpmPackage}@${CI_PNPM_VERSION}`,
        ...Object.values(CI_HOST_PINS).map((host) => `${host.package}@${host.version}`),
      ],
      { stdio: 'inherit' },
    );
  }

  const modules = join(prefix, 'node_modules');
  const bin = join(modules, '.bin');
  const packageDir = join(modules, pnpmPackage);
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { name?: string; version?: string };
  if (manifest.name !== pnpmPackage || manifest.version !== CI_PNPM_VERSION) {
    throw new Error(`Unexpected native package; expected ${pnpmPackage}@${CI_PNPM_VERSION}.`);
  }

  const native = join(packageDir, 'pnpm');
  const info = lstatSync(native);
  if (!info.isFile() || !(info.mode & 0o111) || realpathSync(native) !== native) {
    throw new Error('Expected a regular executable pnpm file in the platform package.');
  }
  if (realpathSync(bin) !== bin) throw new Error('Unexpected native host .bin directory.');
  if (!verifyOnly) symlinkSync(relative(bin, native), join(bin, 'pnpm'));

  for (const [name, expected] of Object.entries({
    pnpm: CI_PNPM_VERSION,
    pi: CI_HOST_PINS.pi.version,
    codex: `codex-cli ${CI_HOST_PINS.codex.version}`,
    dsh: CI_HOST_PINS.dsh.version,
  })) {
    const entry = join(bin, name);
    const resolved = realpathSync(entry);
    if (!resolved.startsWith(`${modules}${sep}`) || !lstatSync(resolved).isFile()) {
      throw new Error(`${name} is not an executable file in the native host prefix.`);
    }
    const actual = execFileSync(entry, ['--version'], { encoding: 'utf8', timeout: 30_000 }).trim();
    if (actual !== expected) throw new Error(`${name} reports ${actual} instead of ${expected}.`);
    console.log(`${name}: ${actual}`);
  }
}

if (process.argv[1] && sameLocation(process.argv[1], fileURLToPath(import.meta.url))) {
  runCiInstallNative();
}
