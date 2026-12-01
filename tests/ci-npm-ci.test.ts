import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { missingPackages, packageName, requiredNativePackages, runtimeTarget } from '../scripts/ci-npm-ci.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const glibcLinux = { platform: 'linux', arch: 'x64', libc: 'glibc' };
const darwinArm = { platform: 'darwin', arch: 'arm64', libc: undefined };

const lockfile = {
  packages: {
    'node_modules/@voidzero-dev/vite-plus-linux-x64-gnu': { os: ['linux'], cpu: ['x64'], libc: ['glibc'], optional: true },
    'node_modules/@voidzero-dev/vite-plus-linux-x64-musl': { os: ['linux'], cpu: ['x64'], libc: ['musl'], optional: true },
    'node_modules/@voidzero-dev/vite-plus-darwin-arm64': { os: ['darwin'], cpu: ['arm64'], optional: true },
    'node_modules/@ast-grep/cli-win32-x64-msvc': { os: ['win32'], cpu: ['x64'], optional: true },
    'node_modules/@ast-grep/cli-linux-arm-gnueabihf': { os: ['linux'], cpu: ['arm'], libc: ['glibc'], optional: true },
    'node_modules/plain-libc-dependency': { os: ['darwin'], cpu: ['arm64'], libc: ['glibc'], optional: true },
    'node_modules/@tsrs/linux-x64-gnu': { os: ['linux'], cpu: ['x64'], libc: ['glibc'], optional: true },
    'node_modules/@rolldown/binding-wasm32-wasi': { cpu: ['wasm32'], optional: true },
    'node_modules/fsevents': { os: ['darwin'], optional: true },
    'node_modules/vite-plus/node_modules/@oxlint/binding-linux-x64-gnu': {
      os: ['linux'],
      cpu: ['x64'],
      libc: ['glibc'],
      optional: true,
    },
    'node_modules/vite-plus': {},
  },
};

test('the required native packages are the ones the current platform needs', () => {
  assert.deepEqual(requiredNativePackages(lockfile, glibcLinux), [
    'node_modules/@tsrs/linux-x64-gnu',
    'node_modules/@voidzero-dev/vite-plus-linux-x64-gnu',
    'node_modules/vite-plus/node_modules/@oxlint/binding-linux-x64-gnu',
  ]);
  assert.deepEqual(
    requiredNativePackages(lockfile, darwinArm),
    ['node_modules/@voidzero-dev/vite-plus-darwin-arm64'],
    'a libc constraint excludes a package on a host that has no libc to compare',
  );
  assert.deepEqual(
    requiredNativePackages(lockfile, { platform: 'linux', arch: 'x64', libc: 'musl' }),
    ['node_modules/@voidzero-dev/vite-plus-linux-x64-musl'],
    'a musl runner needs the musl build instead of the glibc one',
  );
  assert.deepEqual(
    requiredNativePackages(lockfile, { platform: 'win32', arch: 'x64', libc: undefined }),
    ['node_modules/@ast-grep/cli-win32-x64-msvc'],
    'a platform suffix such as -msvc still names a platform build',
  );
  assert.deepEqual(
    requiredNativePackages(lockfile, { platform: 'linux', arch: 'arm', libc: 'glibc' }),
    ['node_modules/@ast-grep/cli-linux-arm-gnueabihf'],
    'a libc suffix that is not gnu or musl still names a platform build',
  );
});

test('a missing platform package is reported by its installed name', () => {
  const paths = ['node_modules/@tsrs/linux-x64-gnu', 'node_modules/vite-plus/node_modules/@oxlint/binding-linux-x64-gnu'];
  assert.deepEqual(
    missingPackages(paths, (path) => path.startsWith('node_modules/@tsrs/')),
    ['node_modules/vite-plus/node_modules/@oxlint/binding-linux-x64-gnu'],
  );
  assert.equal(packageName('node_modules/vite-plus/node_modules/@oxlint/binding-linux-x64-gnu'), '@oxlint/binding-linux-x64-gnu');
  assert.deepEqual(
    missingPackages(paths, () => true),
    [],
  );
  assert.deepEqual(
    missingPackages([], () => false),
    [],
  );
});

test('the install retries when npm ci leaves a platform package out', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kitto-ci-npm-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const prefix = join(dir, 'project');
  const shims = join(dir, 'bin');
  mkdirSync(prefix);
  mkdirSync(shims);
  const target = runtimeTarget();
  const binding = join('node_modules', `probe-${target.platform}-${target.arch}`);
  writeFileSync(
    join(prefix, 'package-lock.json'),
    JSON.stringify({ packages: { [binding]: { os: [target.platform], cpu: [target.arch], optional: true } } }),
  );
  const marker = join(dir, 'attempts');
  writeFileSync(
    join(shims, 'npm'),
    [
      '#!/usr/bin/env node',
      "const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');",
      `const marker = ${JSON.stringify(marker)};`,
      `appendFileSync(marker, 'x');`,
      `if (readFileSync(marker, 'utf8').length < 2) process.exit(0);`,
      `mkdirSync(${JSON.stringify(join(prefix, binding))}, { recursive: true });`,
      `writeFileSync(${JSON.stringify(join(prefix, binding, 'package.json'))}, '{}');`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const run = spawnSync(process.execPath, [join(root, 'scripts/ci-npm-ci.ts'), '--prefix', prefix], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${shims}:${process.env.PATH ?? ''}` },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(marker, 'utf8').length, 2, 'the first install left the binding out, so it must run again');
});
