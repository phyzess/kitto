import { test, type TestContext } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameLocation } from '../lib/paths.ts';
import { get } from '../lib/ownership.ts';
import type { State } from '../types/kitto.d.ts';
import {
  applyLauncherRemoval,
  applyToolNode,
  cleanMiseEnv,
  cliEntryStatus,
  globalToolCwd,
  globalToolEnv,
  launcherContent,
  planLauncherRemoval,
  launcherPath,
  pathNodeVersion,
  planCliEntries,
  planToolNode,
  resolveToolNode,
  toolNodeStatus,
} from '../lib/tool-node.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const partialState = (value: Partial<State>) => value as State;
const selfToolNode: NonNullable<State['toolNode']> = { path: process.execPath, version: process.versions.node, source: 'execPath' };

function scratch(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'kitto-tool-node-')),
    temp = join(base, 'real'),
    link = join(base, 'link');
  mkdirSync(temp);
  symlinkSync(temp, link);
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  return link;
}

function stubNode(path: string, version: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho v${version}\n`, { mode: 0o755 });
}

function fakeMise(dir: string, answer: string) {
  mkdirSync(dir, { recursive: true });
  const log = join(dir, 'mise.log');
  writeFileSync(
    join(dir, 'mise'),
    `#!/bin/sh\n{ pwd; env | grep '^MISE_' | sort; } > ${JSON.stringify(log)}\necho ${JSON.stringify(answer)}\n`,
    { mode: 0o755 },
  );
  return log;
}

test('resolveToolNode prefers mise major symlink, falls back to execPath, and rejects old Node', async (t) => {
  const temp = scratch(t),
    installs = join(temp, 'installs/node'),
    bin = join(temp, 'bin'),
    home = join(temp, 'home');
  mkdirSync(home);
  stubNode(join(installs, '26.9.0/bin/node'), '26.9.0');
  symlinkSync('./26.9.0', join(installs, '26'));
  const log = fakeMise(bin, join(installs, '26.9.0/bin/node'));
  assert.deepEqual(
    await resolveToolNode({
      env: { PATH: `${bin}:/usr/bin:/bin`, MISE_NODE_VERSION: '18', MISE_DATA_DIR: join(temp, 'data') },
      home,
      floor: '26.0.0',
    }),
    { path: join(installs, '26/bin/node'), version: '26.9.0', source: 'mise' },
  );
  const [cwd, ...vars] = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(sameLocation(cwd, home));
  assert.deepEqual(vars, [`MISE_DATA_DIR=${join(temp, 'data')}`]);

  const noSym = join(temp, 'nosym/26.9.0/bin/node');
  stubNode(noSym, '26.9.0');
  fakeMise(bin, noSym);
  assert.equal((await resolveToolNode({ env: { PATH: `${bin}:/usr/bin:/bin` }, home, floor: '26.0.0' })).path, noSym);

  const fallback = await resolveToolNode({ env: { PATH: join(temp, 'empty') }, home });
  assert.deepEqual([fallback.source, fallback.path, fallback.version], ['execPath', process.execPath, process.versions.node]);

  const old = join(temp, 'old/bin/node');
  stubNode(old, '18.20.4');
  fakeMise(bin, old);
  assert.equal((await resolveToolNode({ env: { PATH: `${bin}:/usr/bin:/bin` }, home })).source, 'execPath');
  await assert.rejects(
    resolveToolNode({ env: { PATH: join(temp, 'empty') }, home, execPath: old, floor: '26.0.0' }),
    /No Node >=26\.0\.0.*v18\.20\.4.*rerun kitto setup/s,
  );
});

test('launcher deploys, preserves edits/foreign files, removes on detach, and reports status drift', async (t) => {
  const temp = scratch(t),
    agentsHome = join(temp, '.agents'),
    state = partialState({ agentsHome });
  const missingLauncher = join(temp, 'missing-launcher');
  writeFileSync(missingLauncher, launcherContent(join(temp, "gone node's/bin/node")), { mode: 0o755 });
  const missRes = spawnSync(missingLauncher, ['--version'], { encoding: 'utf8' });
  assert.equal(missRes.status, 127);
  assert.match(missRes.stderr, /Rerun kitto setup/);

  assert.equal((await toolNodeStatus(state)).state, 'missing');
  const plan = await planToolNode(state, selfToolNode);
  assert.equal(plan.action, 'write');
  assert.equal(existsSync(plan.target), false);
  await applyToolNode(state, plan);
  assert.equal(lstatSync(plan.target).mode & 0o777, 0o755);
  assert.equal(get(state, 'launcher', 'shared', 'kitto-node')?.status, 'owned');
  assert.equal(spawnSync(plan.target, ['-p', 'process.argv.length + process.argv[1]', 'a b'], { encoding: 'utf8' }).stdout.trim(), '2a b');
  assert.equal((await planToolNode(state, selfToolNode)).action, 'same');
  assert.equal((await toolNodeStatus(state)).state, 'ready');

  state.toolNode = { ...selfToolNode, path: join(temp, 'deleted-node') };
  assert.equal((await toolNodeStatus(state)).state, 'stale');
  const nonExec = join(temp, 'non-exec');
  writeFileSync(nonExec, '#!/bin/sh\n');
  chmodSync(nonExec, 0o644);
  state.toolNode = { ...selfToolNode, path: nonExec };
  assert.equal((await toolNodeStatus(state)).state, 'stale');
  state.toolNode = selfToolNode;

  chmodSync(plan.target, 0o644);
  assert.equal((await planToolNode(state, selfToolNode)).action, 'write');
  chmodSync(plan.target, 0o755);
  writeFileSync(plan.target, `${plan.content}# local edit\n`);
  assert.equal((await planToolNode(state, selfToolNode)).action, 'keep');
  assert.equal((await toolNodeStatus(state)).state, 'stale');

  writeFileSync(plan.target, plan.content);
  const removal = await planLauncherRemoval(state);
  assert.equal(removal.action, 'remove');
  await applyLauncherRemoval(state, removal);
  assert.equal(existsSync(plan.target), false);
  assert.equal(state.toolNode, undefined);

  mkdirSync(join(agentsHome, 'bin'), { recursive: true });
  writeFileSync(plan.target, '#!/bin/sh\necho mine\n', { mode: 0o755 });
  assert.equal((await planToolNode(state, selfToolNode)).action, 'keep');
  assert.equal((await planLauncherRemoval(state)).action, 'keep');
  assert.equal((await toolNodeStatus(state)).state, 'unmanaged');
});

test('skill text commands use the launcher and CLI entries plan, preserve foreign files, and survive PATH changes', async (t) => {
  for (const file of [
    'integration/skills/kitto/SKILL.md',
    'skills/context-budget/SKILL.md',
    'config/instructions/common.md',
    'config/dsh/AGENTS.md',
  ]) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(text, /(^|[`\s])node (~|KITTO_|\/)/m, file);
    for (const line of text.split('\n').filter((e) => /\.agents\/skills\/[\w-]+\/scripts\//.test(e) && /^\s*(node|~)/.test(e))) {
      assert.match(line, /^\s*~\/\.agents\/bin\/kitto-node /, `${file}: ${line}`);
    }
  }
  const kitto = readFileSync(join(root, 'integration/skills/kitto/SKILL.md'), 'utf8');
  assert.match(kitto, /^KITTO_NODE KITTO_RUNNER status$/m);
  assert.match(kitto, /^KITTO_NODE KITTO_CLI route --help$/m);

  const temp = scratch(t),
    agentsHome = join(temp, '.agents'),
    localBin = join(temp, '.local/bin'),
    pkgRoot = join(temp, 'pkg');
  mkdirSync(localBin, { recursive: true });
  mkdirSync(join(pkgRoot, 'bin'), { recursive: true });
  const cliPath = join(pkgRoot, 'bin/kitto.mjs');
  writeFileSync(cliPath, 'console.log(process.argv.slice(2).join(" "))\n');
  const env = { PATH: `${localBin}:/usr/bin:/bin` },
    state = partialState({ agentsHome });

  const [missing] = await cliEntryStatus(state, { PATH: '/usr/bin:/bin' });
  assert.deepEqual([missing.state, missing.onPath], ['missing', false]);
  stubNode(join(temp, 'nodebin/node'), '24.15.0');
  assert.equal(pathNodeVersion({ PATH: `${join(temp, 'nodebin')}:/usr/bin:/bin` }), '24.15.0');

  const cli = await planCliEntries(state, selfToolNode, { env, home: temp, cliPath });
  assert.deepEqual(
    cli.map((p) => [p.placement, p.action]),
    [
      ['agents', 'write'],
      ['path', 'write'],
    ],
  );
  const base = { toolNode: selfToolNode, target: launcherPath(agentsHome), content: launcherContent(selfToolNode.path) };
  await applyToolNode(state, { ...base, hash: cli[0].hash, action: 'write', cli });
  for (const e of cli) assert.equal(spawnSync(e.target, ['sync', '--apply'], { encoding: 'utf8' }).stdout.trim(), 'sync --apply');
  assert.deepEqual(
    (await cliEntryStatus(state, env)).map((e) => [e.state, e.onPath]),
    [
      ['ready', false],
      ['ready', true],
    ],
  );

  const withoutPath = await planCliEntries(state, selfToolNode, { env: { PATH: '/usr/bin:/bin' }, home: temp, cliPath });
  await applyToolNode(state, { ...base, hash: withoutPath[0].hash, action: 'same', cli: withoutPath });
  assert.deepEqual(
    state.cli?.entries.map((e) => e.path),
    [join(agentsHome, 'bin', 'kitto'), join(localBin, 'kitto')],
  );

  const removal = await planLauncherRemoval(state);
  await applyLauncherRemoval(state, removal);
  assert.equal(state.cli, undefined);

  const foreignState = partialState({ agentsHome });
  writeFileSync(join(localBin, 'kitto'), '#!/bin/sh\necho mine\n', { mode: 0o755 });
  const foreignCli = await planCliEntries(foreignState, selfToolNode, { env, home: temp, cliPath });
  assert.equal(foreignCli.find((p) => p.target === join(localBin, 'kitto'))?.action, 'keep');
  await applyToolNode(foreignState, { ...base, hash: foreignCli[0].hash, action: 'write', cli: foreignCli });
  assert.equal(readFileSync(join(localBin, 'kitto'), 'utf8'), '#!/bin/sh\necho mine\n');
  assert.deepEqual(
    foreignState.cli?.entries.map((e) => e.path),
    [join(agentsHome, 'bin', 'kitto')],
  );
});

test('globalToolEnv strips transient mise vars, swaps sibling Node bin in place without shadowing, and globalToolCwd prefers existing HOME', (t) => {
  const temp = scratch(t),
    home = join(temp, 'home'),
    installs = join(temp, 'installs/node'),
    frontBin = join(temp, 'front-bin'),
    shims = join(temp, 'shims');
  mkdirSync(home, { recursive: true });
  mkdirSync(frontBin, { recursive: true });
  mkdirSync(shims, { recursive: true });
  const node24 = join(installs, '24.15.0/bin/node');
  const node26 = join(installs, '26.15.1/bin/node');
  stubNode(node24, '24.15.0');
  stubNode(node26, '26.15.1');
  symlinkSync('./26.15.1', join(installs, '26'));
  const stableNode26 = join(installs, '26/bin/node');

  const cleaned = cleanMiseEnv({
    PATH: '/usr/bin',
    MISE_NODE_VERSION: '24.15.0',
    MISE_ENV: 'dev',
    MISE_SHELL: 'zsh',
    __MISE_DIFF: 'encoded',
    __MISE_SESSION: 'session',
    MISE_DATA_DIR: join(temp, 'data'),
    MISE_CONFIG_DIR: join(temp, 'config'),
    MISE_CACHE_DIR: join(temp, 'cache'),
    MISE_STATE_DIR: join(temp, 'state'),
  });
  assert.deepEqual(cleaned, {
    PATH: '/usr/bin',
    MISE_DATA_DIR: join(temp, 'data'),
    MISE_CONFIG_DIR: join(temp, 'config'),
    MISE_CACHE_DIR: join(temp, 'cache'),
    MISE_STATE_DIR: join(temp, 'state'),
  });

  // Swaps sibling node@24.15.0/bin in place with node@26/bin without shadowing frontBin
  const swapped = globalToolEnv(
    {
      HOME: home,
      PATH: [frontBin, dirname(node24), shims].join(':'),
      MISE_NODE_VERSION: '24.15.0',
      __MISE_DIFF: 'x',
      CODEX_HOME: join(temp, 'codex'),
    },
    stableNode26,
  );
  assert.equal(swapped.MISE_NODE_VERSION, undefined);
  assert.equal(swapped.__MISE_DIFF, undefined);
  assert.equal(swapped.CODEX_HOME, join(temp, 'codex'));
  assert.deepEqual(swapped.PATH?.split(':'), [frontBin, dirname(stableNode26), shims]);

  // Isolated PATH without a sibling Node dir stays untouched (never leaks host toolNode binaries)
  const isolated = globalToolEnv({ PATH: frontBin }, stableNode26);
  assert.equal(isolated.PATH, frontBin);

  // globalToolCwd uses existing env.HOME and degrades safely when env.HOME does not exist
  assert.ok(sameLocation(globalToolCwd({ HOME: home })!, home));
  const fallbackCwd = globalToolCwd({ HOME: join(temp, 'missing-home') });
  assert.ok(fallbackCwd && existsSync(fallbackCwd));
});
