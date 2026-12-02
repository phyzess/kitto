import { test } from 'vitest';
import type { TestContext } from 'vitest';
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
  cliEntryStatus,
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

function scratch(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'kitto-tool-node-'));
  const temp = join(base, 'real');
  mkdirSync(temp);
  const link = join(base, 'link');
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

test('mise global node resolves to the stable major symlink, run from home with project env cleared', async (t) => {
  const temp = scratch(t);
  const installs = join(temp, 'installs/node');
  stubNode(join(installs, '26.9.0/bin/node'), '26.9.0');
  symlinkSync('./26.9.0', join(installs, '26'));
  const bin = join(temp, 'bin');
  const log = fakeMise(bin, join(installs, '26.9.0/bin/node'));
  const home = join(temp, 'home');
  mkdirSync(home);
  const env = { PATH: `${bin}:/usr/bin:/bin`, MISE_NODE_VERSION: '18', MISE_DATA_DIR: join(temp, 'data') };
  const resolved = await resolveToolNode({ env, home, floor: '26.0.0' });
  assert.deepEqual(resolved, { path: join(installs, '26/bin/node'), version: '26.9.0', source: 'mise' });
  const [cwd, ...vars] = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(sameLocation(cwd, home));
  assert.deepEqual(vars, [`MISE_DATA_DIR=${join(temp, 'data')}`]);
});

test('mise without a major symlink keeps the reported path', async (t) => {
  const temp = scratch(t);
  const node = join(temp, 'installs/node/26.9.0/bin/node');
  stubNode(node, '26.9.0');
  const bin = join(temp, 'bin');
  fakeMise(bin, node);
  const resolved = await resolveToolNode({ env: { PATH: `${bin}:/usr/bin:/bin` }, home: temp, floor: '26.0.0' });
  assert.equal(resolved.path, node);
});

test('without mise the running node is used and its version is verified', async (t) => {
  const temp = scratch(t);
  const resolved = await resolveToolNode({ env: { PATH: join(temp, 'empty') }, home: temp });
  assert.equal(resolved.source, 'execPath');
  assert.equal(resolved.path, process.execPath);
  assert.equal(resolved.version, process.versions.node);
});

test('a too-old mise node is skipped for the running node', async (t) => {
  const temp = scratch(t);
  const node = join(temp, 'installs/node/18.20.4/bin/node');
  stubNode(node, '18.20.4');
  const bin = join(temp, 'bin');
  fakeMise(bin, node);
  const resolved = await resolveToolNode({ env: { PATH: `${bin}:/usr/bin:/bin` }, home: temp });
  assert.equal(resolved.source, 'execPath');
});

test('no suitable node fails with an actionable message', async (t) => {
  const temp = scratch(t);
  const old = join(temp, 'old/bin/node');
  stubNode(old, '18.20.4');
  await assert.rejects(
    resolveToolNode({ env: { PATH: join(temp, 'empty') }, home: temp, execPath: old, floor: '26.0.0' }),
    /No Node >=26\.0\.0.*v18\.20\.4.*rerun kitto setup/s,
  );
});

test('a missing recorded node makes the launcher explain itself and exit 127', (t) => {
  const temp = scratch(t);
  const launcher = join(temp, 'kitto-node');
  writeFileSync(launcher, launcherContent(join(temp, "gone node's/bin/node")), { mode: 0o755 });
  const result = spawnSync(launcher, ['--version'], { encoding: 'utf8' });
  assert.equal(result.status, 127);
  assert.match(result.stderr, /Rerun kitto setup/);
});

test('launcher deploy runs the recorded node with every argument, preserves foreign files and is removed on detach', async (t) => {
  const temp = scratch(t);
  const agentsHome = join(temp, '.agents');
  const state = partialState({ agentsHome });
  const toolNode: NonNullable<State['toolNode']> = { path: process.execPath, version: process.versions.node, source: 'execPath' };
  const plan = await planToolNode(state, toolNode);
  assert.equal(plan.action, 'write');
  assert.equal(existsSync(plan.target), false, 'planning must not write');
  assert.equal(state.toolNode, undefined);
  await applyToolNode(state, plan);
  assert.deepEqual(state.toolNode, toolNode);
  assert.equal(lstatSync(plan.target).mode & 0o777, 0o755);
  const launcherEntry = get(state, 'launcher', 'shared', 'kitto-node');
  assert.ok(launcherEntry);
  assert.equal(launcherEntry.status, 'owned');
  const run = spawnSync(plan.target, ['-p', 'process.argv.length + process.argv[1]', 'a b'], { encoding: 'utf8' });
  assert.equal(run.stdout.trim(), '2a b');
  assert.equal((await planToolNode(state, toolNode)).action, 'same');
  chmodSync(plan.target, 0o644);
  assert.equal((await planToolNode(state, toolNode)).action, 'write');

  const removal = await planLauncherRemoval(state);
  assert.equal(removal.action, 'remove');
  await applyLauncherRemoval(state, removal);
  assert.equal(existsSync(plan.target), false);
  assert.equal(get(state, 'launcher', 'shared', 'kitto-node'), undefined);
  assert.equal(state.toolNode, undefined);

  mkdirSync(join(agentsHome, 'bin'), { recursive: true });
  writeFileSync(plan.target, '#!/bin/sh\necho mine\n', { mode: 0o755 });
  const foreign = await planToolNode(state, toolNode);
  assert.equal(foreign.action, 'keep');
  await applyToolNode(state, foreign);
  assert.equal(readFileSync(plan.target, 'utf8'), '#!/bin/sh\necho mine\n');
  assert.equal(get(state, 'launcher', 'shared', 'kitto-node'), undefined);
  assert.equal((await planLauncherRemoval(state)).action, 'keep');
});

test('a launcher edited after deployment is preserved', async (t) => {
  const temp = scratch(t);
  const state = partialState({ agentsHome: join(temp, '.agents') });
  const toolNode: NonNullable<State['toolNode']> = { path: process.execPath, version: process.versions.node, source: 'execPath' };
  const plan = await planToolNode(state, toolNode);
  await applyToolNode(state, plan);
  writeFileSync(plan.target, `${plan.content}# local edit\n`);
  assert.equal((await planToolNode(state, toolNode)).action, 'keep');
});

test('every command in skill text that runs Kitto-shipped Node code goes through the launcher', () => {
  const files = [
    'integration/skills/kitto/SKILL.md',
    'skills/context-budget/SKILL.md',
    'skills/jev-decide/SKILL.md',
    'config/instructions/common.md',
    'config/dsh/AGENTS.md',
  ];
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(text, /(^|[`\s])node (~|KITTO_|\/)/m, `${file} runs a bare node`);
    for (const line of text
      .split('\n')
      .filter((entry) => /\.agents\/skills\/[\w-]+\/scripts\//.test(entry) && /^\s*(node|~)/.test(entry))) {
      assert.match(line, /^\s*~\/\.agents\/bin\/kitto-node /, `${file}: ${line}`);
    }
  }
  const kitto = readFileSync(join(root, 'integration/skills/kitto/SKILL.md'), 'utf8');
  assert.match(kitto, /^KITTO_NODE KITTO_RUNNER status$/m);
  assert.match(kitto, /^KITTO_NODE KITTO_CLI route --help$/m);
});

test('toolNodeStatus reports launcher drift without writing', async (t) => {
  const temp = scratch(t);
  const agentsHome = join(temp, '.agents');
  const state = partialState({ agentsHome });
  const missing = await toolNodeStatus(state);
  assert.equal(missing.state, 'missing');
  assert.match(missing.remediation ?? '', /kitto sync|kitto setup/);

  const toolNode: NonNullable<State['toolNode']> = { path: process.execPath, version: process.versions.node, source: 'execPath' };
  const plan = await planToolNode(state, toolNode);
  await applyToolNode(state, plan);
  const ready = await toolNodeStatus(state);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.target, plan.target);

  state.toolNode = { ...toolNode, path: join(temp, 'deleted-node') };
  const deleted = await toolNodeStatus(state);
  assert.equal(deleted.state, 'stale');
  assert.match(deleted.remediation ?? '', /kitto sync|kitto setup/);

  const nonExecutable = join(temp, 'non-executable-node');
  writeFileSync(nonExecutable, '#!/bin/sh\n');
  chmodSync(nonExecutable, 0o644);
  state.toolNode = { ...toolNode, path: nonExecutable };
  const nonExecutableStatus = await toolNodeStatus(state);
  assert.equal(nonExecutableStatus.state, 'stale');
  assert.match(nonExecutableStatus.remediation ?? '', /kitto sync|kitto setup/);
  state.toolNode = toolNode;
  writeFileSync(plan.target, `${plan.content}# local edit\n`);
  const stale = await toolNodeStatus(state);
  assert.equal(stale.state, 'stale');
  assert.match(stale.remediation ?? '', /kitto sync|kitto setup/);

  const foreignAgentsHome = join(temp, 'foreign-agents');
  mkdirSync(join(foreignAgentsHome, 'bin'), { recursive: true });
  writeFileSync(join(foreignAgentsHome, 'bin', 'kitto-node'), '#!/bin/sh\necho mine\n', { mode: 0o755 });
  const unmanaged = await toolNodeStatus(partialState({ agentsHome: foreignAgentsHome }));
  assert.equal(unmanaged.state, 'unmanaged');
});

function cliFixture(t: TestContext) {
  const temp = scratch(t);
  const agentsHome = join(temp, '.agents');
  const localBin = join(temp, '.local/bin');
  const root = join(temp, 'pkg');
  mkdirSync(localBin, { recursive: true });
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'bin/kitto.mjs'), 'console.log(process.argv.slice(2).join(" "))\n');
  const env = { PATH: `${localBin}:/usr/bin:/bin` };
  const state = partialState({ agentsHome });
  const toolNode: NonNullable<State['toolNode']> = { path: process.execPath, version: process.versions.node, source: 'execPath' };
  return { temp, agentsHome, localBin, root, env, state, toolNode };
}

test('the kitto CLI entry is planned next to the launcher and in a PATH directory, then removed', async (t) => {
  const { temp, agentsHome, localBin, root, env, state, toolNode } = cliFixture(t);
  const cli = await planCliEntries(state, toolNode, { env, home: temp, cliPath: join(root, 'bin/kitto.mjs') });
  assert.deepEqual(
    cli.map((plan) => plan.placement),
    ['agents', 'path'],
  );
  assert.equal(cli[1].target, join(localBin, 'kitto'));
  assert.deepEqual(
    cli.map((plan) => plan.action),
    ['write', 'write'],
  );
  assert.equal(existsSync(cli[0].target), false, 'planning must not write');

  const plan = {
    toolNode,
    target: launcherPath(agentsHome),
    content: launcherContent(toolNode.path),
    hash: cli[0].hash,
    action: 'write' as const,
    cli,
  };
  await applyToolNode(state, plan);
  for (const entry of cli) {
    assert.equal(lstatSync(entry.target).mode & 0o777, 0o755);
    const run = spawnSync(entry.target, ['sync', '--apply'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), 'sync --apply');
  }
  assert.deepEqual(
    state.cli?.entries.map((entry) => entry.path),
    cli.map((entry) => entry.target),
  );
  assert.deepEqual(
    (await cliEntryStatus(state, env)).map((entry) => [entry.state, entry.onPath]),
    [
      ['ready', false],
      ['ready', true],
    ],
  );

  const removal = await planLauncherRemoval(state);
  assert.deepEqual(
    removal.cli.map((entry) => entry.action),
    ['remove', 'remove'],
  );
  await applyLauncherRemoval(state, removal);
  for (const entry of cli) assert.equal(existsSync(entry.target), false);
  assert.equal(state.cli, undefined);
});

test('a foreign kitto file in a PATH directory is preserved and not recorded', async (t) => {
  const { temp, agentsHome, localBin, root, env, state, toolNode } = cliFixture(t);
  writeFileSync(join(localBin, 'kitto'), '#!/bin/sh\necho mine\n', { mode: 0o755 });
  const cli = await planCliEntries(state, toolNode, { env, home: temp, cliPath: join(root, 'bin/kitto.mjs') });
  assert.equal(cli.find((plan) => plan.target === join(localBin, 'kitto'))?.action, 'keep');
  await applyToolNode(state, {
    toolNode,
    target: launcherPath(agentsHome),
    content: launcherContent(toolNode.path),
    hash: cli[0].hash,
    action: 'write' as const,
    cli,
  });
  assert.equal(readFileSync(join(localBin, 'kitto'), 'utf8'), '#!/bin/sh\necho mine\n');
  assert.deepEqual(
    state.cli?.entries.map((entry) => entry.path),
    [join(agentsHome, 'bin', 'kitto')],
  );
});

test('cli status reports a missing entry with PATH remediation and the PATH node version', async (t) => {
  const temp = scratch(t);
  const state = partialState({ agentsHome: join(temp, '.agents') });
  const [missing] = await cliEntryStatus(state, { PATH: '/usr/bin:/bin' });
  assert.equal(missing.state, 'missing');
  assert.equal(missing.onPath, false);
  assert.match(missing.remediation ?? '', /to PATH/);

  const bin = join(temp, 'nodebin');
  stubNode(join(bin, 'node'), '24.15.0');
  assert.equal(pathNodeVersion({ PATH: `${bin}:/usr/bin:/bin` }), '24.15.0');
});

test('a recorded CLI entry survives a later plan that no longer targets it', async (t) => {
  const { temp, agentsHome, localBin, root, env, state, toolNode } = cliFixture(t);
  const cliPath = join(root, 'bin/kitto.mjs');
  const base = { toolNode, target: launcherPath(agentsHome), content: launcherContent(toolNode.path) };
  const full = await planCliEntries(state, toolNode, { env, home: temp, cliPath });
  await applyToolNode(state, { ...base, hash: full[0].hash, action: 'write', cli: full });
  const withoutPath = await planCliEntries(state, toolNode, { env: { PATH: '/usr/bin:/bin' }, home: temp, cliPath });
  assert.equal(withoutPath.length, 1);
  await applyToolNode(state, { ...base, hash: withoutPath[0].hash, action: 'same', cli: withoutPath });
  assert.deepEqual(
    state.cli?.entries.map((entry) => entry.path),
    [join(agentsHome, 'bin', 'kitto'), join(localBin, 'kitto')],
  );
  assert.deepEqual(
    (await cliEntryStatus(state, env)).map((entry) => entry.state),
    ['ready', 'ready'],
  );
});
