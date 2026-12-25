import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isKittoSourceCheckout, planSourceRuntimeBuild, sourceCodeHash } from '../lib/source-runtime.ts';
import { command, commitAll, fixture, good, publishRoot, readJson, root, snapshot, withRemote } from './helpers/kitto-fixture.ts';
import { requireEnv } from './helpers/kitto-suite.ts';

function seedKittoSourceFixture(source: string, version: string, buildLog: string): void {
  mkdirSync(join(source, 'bin'), { recursive: true });
  mkdirSync(join(source, 'lib'), { recursive: true });
  mkdirSync(join(source, 'integration'), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(source, 'node_modules'));
  writeFileSync(join(source, 'bin', 'kitto.ts'), `export const marker = ${JSON.stringify(version)};\n`);
  writeFileSync(join(source, 'lib', 'marker.ts'), `export const version = ${JSON.stringify(version)};\n`);
  writeFileSync(join(source, 'package-lock.json'), JSON.stringify({ name: '@phyzess/kitto', lockfileVersion: 3 }));
  writeFileSync(
    join(source, 'build-fixture.mjs'),
    [
      `import { cpSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';`,
      `import { join } from 'node:path';`,
      `const root = process.cwd();`,
      `const dist = join(root, 'dist');`,
      `rmSync(dist, { recursive: true, force: true });`,
      `cpSync(${JSON.stringify(publishRoot)}, dist, { recursive: true });`,
      `const srcPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));`,
      `const distPkg = JSON.parse(readFileSync(join(dist, 'package.json'), 'utf8'));`,
      `distPkg.version = srcPkg.version;`,
      `writeFileSync(join(dist, 'package.json'), JSON.stringify(distPkg, null, 2) + '\\n');`,
      `appendFileSync(${JSON.stringify(buildLog)}, srcPkg.version + '\\n');`,
    ].join('\n'),
  );
  writeFileSync(
    join(source, 'package.json'),
    JSON.stringify(
      {
        name: '@phyzess/kitto',
        version,
        type: 'module',
        scripts: { build: 'node build-fixture.mjs' },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(source, '.gitignore'), 'dist/\nnode_modules/\n');
}

test('sourceCodeHash ignores config/skills changes and tracks runtime source changes', async (t) => {
  const f = fixture(t);
  assert.equal(await isKittoSourceCheckout(f.source), false);
  const buildLog = join(f.temp, 'builds.log');
  seedKittoSourceFixture(f.source, '0.12.1-test.1', buildLog);
  assert.equal(await isKittoSourceCheckout(f.source), true);

  const hashBefore = await sourceCodeHash(f.source);
  writeFileSync(join(f.source, 'skills', 'example', 'SKILL.md'), 'config-only change');
  assert.equal(await sourceCodeHash(f.source), hashBefore);

  writeFileSync(join(f.source, 'lib', 'marker.ts'), 'export const version = "0.12.1-test.2";\n');
  const hashAfter = await sourceCodeHash(f.source);
  assert.notEqual(hashAfter, hashBefore);

  const plan = await planSourceRuntimeBuild({
    source: f.source,
    runtimeSourceHash: hashBefore,
    sourceBuildHash: hashBefore,
    sourceLockHash: (await planSourceRuntimeBuild({ source: f.source })).lockHash,
  });
  assert.equal(plan.isKittoSource, true);
  assert.equal(plan.needsRefresh, true);
  assert.equal(plan.needsBuild, true);
  assert.equal(plan.needsInstall, false);
});

test('kitto update from installed runtime skips build on config-only commits and self-updates via two-phase handoff on code commits', (t) => {
  const f = fixture(t);
  const buildLog = join(f.temp, 'builds.log');
  seedKittoSourceFixture(f.source, '0.12.1-self.1', buildLog);
  commitAll(f, 'seed kitto source checkout');
  withRemote(f);

  good(command('npm', ['run', '--prefix', f.source, 'build', '--silent'], f.env));
  const initialDistCli = join(f.source, 'dist', 'bin', 'kitto.mjs');
  good(command(process.execPath, [initialDistCli, 'setup', '--agents', 'codex', '--source', f.source], f.env));

  const home = requireEnv(f.env, 'KITTO_HOME');
  const runtime = join(home, 'runtime');
  const runtimeCli = join(runtime, 'bin', 'kitto.mjs');
  const statePath = join(home, 'state.json');
  assert.equal(readJson(join(runtime, 'package.json')).version, '0.12.1-self.1');
  assert.equal(readJson(statePath).runtimeCommit, command('git', ['rev-parse', 'HEAD'], f.env, f.source).stdout.trim());

  const buildsAfterSetup = readFileSync(buildLog, 'utf8').trim().split('\n').length;
  assert.equal(buildsAfterSetup, 1);

  const cloneDir = join(f.temp, 'author-clone');
  const remoteUrl = command('git', ['config', '--get', 'remote.origin.url'], f.env, f.source).stdout.trim();
  good(command('git', ['clone', remoteUrl, cloneDir], f.env));
  good(command('git', ['config', 'user.email', 'test@example.com'], f.env, cloneDir));
  good(command('git', ['config', 'user.name', 'Test'], f.env, cloneDir));

  writeFileSync(join(cloneDir, 'skills', 'example', 'SKILL.md'), 'config-only update');
  good(command('git', ['add', '-A'], f.env, cloneDir));
  good(command('git', ['commit', '-m', 'config only'], f.env, cloneDir));
  good(command('git', ['push', 'origin', 'main'], f.env, cloneDir));

  const beforeConfigPreview = snapshot(home);
  const configPreview = command(process.execPath, [runtimeCli, 'update', '--check'], f.env);
  good(configPreview);
  assert.match(configPreview.stdout, /source checkout will be checked and rebuilt if code changed/);
  assert.deepEqual(snapshot(home), beforeConfigPreview);

  const configApply = command(process.execPath, [runtimeCli, 'update', '--apply'], f.env);
  good(configApply);
  assert.match(configApply.stdout, /source code unchanged; build skipped/);
  assert.equal(readFileSync(buildLog, 'utf8').trim().split('\n').length, 1);
  assert.equal(readFileSync(join(requireEnv(f.env, 'PI_AGENTS_DIR'), 'skills', 'example', 'SKILL.md'), 'utf8'), 'config-only update');

  writeFileSync(join(cloneDir, 'lib', 'marker.ts'), 'export const version = "0.12.1-self.2";\n');
  const pkg = readJson(join(cloneDir, 'package.json'));
  pkg.version = '0.12.1-self.2';
  writeFileSync(join(cloneDir, 'package.json'), JSON.stringify(pkg, null, 2));
  good(command('git', ['add', '-A'], f.env, cloneDir));
  good(command('git', ['commit', '-m', 'code update'], f.env, cloneDir));
  good(command('git', ['push', 'origin', 'main'], f.env, cloneDir));
  const codeCommit = command('git', ['rev-parse', 'HEAD'], f.env, cloneDir).stdout.trim();

  const codeApply = command(process.execPath, [runtimeCli, 'update', '--apply'], f.env);
  good(codeApply);
  assert.equal(readFileSync(buildLog, 'utf8').trim().split('\n').length, 2);
  assert.equal(readJson(join(runtime, 'package.json')).version, '0.12.1-self.2');
  const updatedState = readJson(statePath);
  assert.equal(updatedState.version, '0.12.1-self.2');
  assert.equal(updatedState.runtimeCommit, codeCommit);
  assert.equal(readJson(join(home, 'runtime.previous.json')).version, '0.12.1-self.1');
  assert(existsSync(join(home, 'runtime.previous', 'bin', 'kitto.mjs')));

  const status = command(process.execPath, [runtimeCli, 'status'], f.env);
  good(status);
  assert.match(status.stdout, new RegExp(`runtime commit: ${codeCommit.slice(0, 7)} \\(matches source\\)`));

  const versions = command(process.execPath, [runtimeCli, 'versions'], f.env);
  good(versions);
  const kittoComponent = JSON.parse(versions.stdout).components.find((row: { owner?: string }) => row.owner === 'kitto');
  assert.equal(kittoComponent.kind, 'git');
  assert.equal(kittoComponent.commit, codeCommit);
  assert.equal(kittoComponent.sourceCommit, codeCommit);

  const shadowBin = join(f.temp, 'shadow-bin');
  mkdirSync(shadowBin, { recursive: true });
  writeFileSync(join(shadowBin, 'kitto'), '#!/bin/sh\necho legacy\n', { mode: 0o755 });
  const shadowed = command(process.execPath, [runtimeCli, 'status'], {
    ...f.env,
    PATH: `${shadowBin}:${f.env.PATH ?? ''}`,
  });
  good(shadowed);
  assert.match(shadowed.stdout, /cli shadow warning:/);
  assert.match(shadowed.stdout, /npm uninstall -g @phyzess\/kitto/);
});

test('kitto update preview reports source build when --rebuild is requested', (t) => {
  const f = fixture(t);
  const buildLog = join(f.temp, 'builds.log');
  seedKittoSourceFixture(f.source, '0.12.1-self.1', buildLog);
  commitAll(f, 'seed kitto source checkout');
  withRemote(f);

  good(command('npm', ['run', '--prefix', f.source, 'build', '--silent'], f.env));
  good(command(process.execPath, [join(f.source, 'dist', 'bin', 'kitto.mjs'), 'setup', '--agents', 'codex', '--source', f.source], f.env));

  const home = requireEnv(f.env, 'KITTO_HOME');
  const runtimeCli = join(home, 'runtime', 'bin', 'kitto.mjs');
  const before = snapshot(home);
  const preview = command(process.execPath, [runtimeCli, 'update', '--check', '--rebuild'], f.env);
  good(preview);
  assert.match(preview.stdout, /Runtime: [0-9a-f]{7} -> source build \(build \+ refresh runtime\)/);
  assert.doesNotMatch(preview.stdout, /0\.12\.1-self\.1/);
  assert.deepEqual(snapshot(home), before);
});
