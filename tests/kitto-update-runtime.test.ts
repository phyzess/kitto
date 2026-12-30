import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { treeHash } from '../lib/kitto.ts';
import { list } from '../lib/ownership.ts';
import { root, publishRoot, command, fixture, good, readJson, snapshot, release, withRemote, commitAll } from './helpers/kitto-fixture.ts';
import { parseNpmPackJson, requireEnv } from './helpers/kitto-suite.ts';

test('kitto update refreshes runtime, checkpoints previous, and maintains self-update invariants', async (t) => {
  const f = fixture(t),
    a = release(f, '0.1.0-test.1'),
    b = release(f, '0.1.0-test.2', 'update');
  good(a('--agents', 'codex', '--source', f.source));
  const home = requireEnv(f.env, 'KITTO_HOME'),
    runtime = join(home, 'runtime'),
    statePath = join(home, 'state.json');
  const skill = join(requireEnv(f.env, 'PI_AGENTS_DIR'), 'skills/example/SKILL.md');
  assert.equal(existsSync(join(runtime, 'node_modules/yaml/package.json')), true);
  assert.equal(
    JSON.parse(command(process.execPath, [join(runtime, 'bin/kitto.mjs'), 'route', 'probe', '--no-cache', '--json'], f.env).stdout).schema,
    1,
  );

  withRemote(f);
  writeFileSync(join(f.source, 'skills/example/SKILL.md'), 'updated by kitto update');
  commitAll(f, 'release config');
  good(command('git', ['push', 'origin', 'main'], f.env, f.source));
  const rev = command('git', ['rev-parse', 'HEAD'], f.env, f.source).stdout.trim();
  const before = snapshot(home);
  const preview = b('--check');
  good(preview);
  assert.match(preview.stdout, /Runtime: [0-9a-f]{7} -> executing package/);
  assert.doesNotMatch(preview.stdout, /0\.1\.0-test\.1/);
  assert.deepEqual(snapshot(home), before);

  good(b('--apply'));
  assert.equal(readFileSync(skill, 'utf8'), 'updated by kitto update');
  const state = readJson(statePath);
  assert.deepEqual([state.version, state.deployed.commit, state.pendingRuntime], ['0.1.0-test.2', rev, undefined]);
  assert.equal(state.runtimeHash, await treeHash(runtime));
  const checkpoint = readJson(join(home, 'runtime.previous.json'));
  assert.equal(checkpoint.version, '0.1.0-test.1');
  assert.equal(checkpoint.hash, await treeHash(join(home, 'runtime.previous')));
  assert.match(
    command(process.execPath, [join(runtime, 'bin/kitto.mjs'), 'update', '--check'], f.env).stdout,
    /this entry runs from the installed copy/,
  );

  writeFileSync(join(f.source, 'skills/example/SKILL.md'), 'maintain update content');
  commitAll(f, 'maintain config');
  good(command('git', ['push', 'origin', 'main'], f.env, f.source));
  good(f.maintain('update', '--apply'));
  assert.equal(readFileSync(skill, 'utf8'), 'maintain update content');
  assert.equal(readJson(statePath).version, '0.1.0-test.2');

  const fSym = fixture(t),
    alias = join(fSym.temp, 'home-alias');
  symlinkSync(fSym.home, alias, 'dir');
  fSym.env.KITTO_HOME = join(alias, 'kitto');
  good(fSym.cli('setup', '--agents', 'codex', '--source', fSym.source));
  withRemote(fSym);
  const symRt = join(alias, 'kitto', 'runtime');
  assert.match(
    command(process.execPath, [join(symRt, 'bin/kitto.mjs'), 'update', '--check'], fSym.env).stdout,
    /this entry runs from the installed copy/,
  );
  assert.match(command(process.execPath, [join(symRt, 'bin/maintain.mjs'), 'update', '--apply'], fSym.env).stdout, /cannot replace itself/);
});

test('failed updates preserve checkpoints, recover cleanly, reject tampering, and handle installRuntime failure', (t) => {
  const f = fixture(t),
    a = release(f, '0.1.0-test.1'),
    b = release(f, '0.1.0-test.2', 'update'),
    c = release(f, '0.1.0-test.3', 'update');
  good(a('--agents', 'codex', '--source', f.source));
  const home = requireEnv(f.env, 'KITTO_HOME'),
    statePath = join(home, 'state.json');
  withRemote(f);

  const stateBefore = readFileSync(statePath, 'utf8');
  rmSync(join(f.temp, '0.1.0-test.2/CHANGELOG.md'));
  assert.notEqual(b('--apply').status, 0);
  assert.equal(readFileSync(statePath, 'utf8'), stateBefore);
  assert.equal(existsSync(join(home, 'runtime.previous.json')), false);
  cpSync(join(root, 'CHANGELOG.md'), join(f.temp, '0.1.0-test.2/CHANGELOG.md'));

  writeFileSync(join(f.source, 'config/pi/mcp.json'), JSON.stringify({ mcpServers: { debug: { command: 'debug-mcp' } } }));
  commitAll(f, 'add mcp');
  good(command('git', ['push', 'origin', 'main'], f.env, f.source));
  f.env.FAKE_MCP_FAIL_ADD = 'debug';
  assert.match(b('--apply').stderr, /simulated MCP add failure/);
  assert.equal(readJson(statePath).pendingRuntime.version, '0.1.0-test.2');
  assert.equal(readJson(join(home, 'runtime.previous.json')).version, '0.1.0-test.1');
  delete f.env.FAKE_MCP_FAIL_ADD;
  good(c('--apply'));
  assert.equal(readJson(statePath).version, '0.1.0-test.3');
  assert.equal(readJson(join(home, 'runtime.previous.json')).version, '0.1.0-test.1');
  good(f.cli('setup', '--recover'));
  assert.equal(readJson(statePath).version, '0.1.0-test.1');

  const f2 = fixture(t),
    a2 = release(f2, '0.1.0-test.1'),
    b2 = release(f2, '0.1.0-test.2');
  good(a2('--agents', 'codex', '--source', f2.source));
  const h2 = requireEnv(f2.env, 'KITTO_HOME'),
    st2 = join(h2, 'state.json');
  f2.env.FAIL_HOST = 'codex';
  assert.notEqual(b2().status, 0);
  const ownedBefore = list(readJson(st2), 'skill', 'shared', 'owned');
  rmSync(f2.source, { recursive: true });
  writeFileSync(join(h2, 'runtime/bin/maintain.mjs'), 'broken syntax !');
  good(f2.cli('setup', '--recover', '--dry-run'));
  delete f2.env.FAIL_HOST;
  good(f2.cli('setup', '--recover'));
  assert.equal(readJson(st2).version, '0.1.0-test.1');
  assert.deepEqual(list(readJson(st2), 'skill', 'shared', 'owned'), ownedBefore);

  const f3 = fixture(t),
    a3 = release(f3, '0.1.0-test.1'),
    b3 = release(f3, '0.1.0-test.2');
  good(a3('--agents', 'codex', '--source', f3.source));
  good(b3());
  good(b3());
  assert.equal(readJson(join(requireEnv(f3.env, 'KITTO_HOME'), 'runtime.previous.json')).version, '0.1.0-test.1');
  writeFileSync(join(requireEnv(f3.env, 'KITTO_HOME'), 'runtime.previous/lib/kitto.mjs'), 'modified');
  assert.match(f3.maintain('recover', '--apply').stderr, /checkpoint was modified/);
  assert.equal(readJson(join(requireEnv(f3.env, 'KITTO_HOME'), 'state.json')).version, '0.1.0-test.2');
});

test('packed npm artifact excludes personal assets and survives removal of unpack dir', (t) => {
  const f = fixture(t);
  const dry = command('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], f.env, publishRoot);
  good(dry);
  const paths: string[] = parseNpmPackJson(dry.stdout).files.map((x) => x.path);
  assert(paths.includes('integration/skills/kitto/SKILL.md') && paths.includes('bin/kitto.mjs'));
  for (const p of paths)
    assert.match(p, /^(bin\/[^/]+\.mjs|lib\/(hosts\/)?[^/]+\.(mjs|py)|integration\/|sync\.sh$|package\.json$|README\.md$|CHANGELOG\.md$)/);
  assert(!paths.some((p) => /^(config|skills|lists|tests)\//.test(p) || p.endsWith('.map')));

  const packed = command('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', f.temp], f.env, publishRoot);
  good(packed);
  const extracted = join(f.temp, 'extracted');
  mkdirSync(extracted);
  good(command('tar', ['-xzf', join(f.temp, parseNpmPackJson(packed.stdout).filename), '-C', extracted], f.env));
  symlinkSync(join(root, 'node_modules'), join(extracted, 'package/node_modules'), 'dir');
  good(command(process.execPath, [join(extracted, 'package/bin/kitto.mjs'), 'setup', '--agents', 'codex', '--source', f.source], f.env));
  rmSync(extracted, { recursive: true });
  good(f.maintain('status'));
  good(f.maintain('versions'));
  good(
    command(
      process.execPath,
      [join(requireEnv(f.env, 'KITTO_HOME'), 'runtime/bin/kitto.mjs'), 'route', 'probe', '--no-cache', '--json'],
      f.env,
    ),
  );
});
