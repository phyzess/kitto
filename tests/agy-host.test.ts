import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';
import { hosts } from '../lib/host-pins.ts';
import { createAgyAdapter } from '../lib/hosts/agy.ts';
import { commitAll, fixture, good, readJson, root } from './helpers/kitto-fixture.ts';

function requireEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  assert.ok(value, `Expected ${key} in fixture env`);
  return value;
}

test('agy addendum and task-model-routing skill document native surfaces and family-based review guard', () => {
  const addendum = readFileSync(join(root, 'config/agy/AGENTS.md'), 'utf8');
  assert.match(addendum, /\$AGY_HOME\/AGENTS\.md/);
  assert.match(addendum, /invoke_subagent/);
  assert.match(addendum, /run_workflow/);
  assert.match(addendum, /agy-swarm/);
  assert.match(addendum, /\/boost/);
  assert.match(addendum, /\/teamwork/);
  assert.match(addendum, /\/goal/);
  assert.match(addendum, /严禁同家族自审/);
  assert.match(addendum, /run-worker\.ts --host agy/);
  const routing = readFileSync(join(root, 'skills/task-model-routing/SKILL.md'), 'utf8');
  assert.match(routing, /Antigravity \(`agy`\)/);
  assert.match(routing, /flash_lite/);
  assert.match(routing, /agy usage --json/);
  assert.match(routing, /Claude 5\.5/);
});

test('createAgyAdapter exposes MCP and hook sync, connect note, and detach actions', () => {
  const adapter = createAgyAdapter();
  assert.equal(adapter.name, 'agy');
  assert.equal(adapter.plan({ schema: 2, source: '', agents: ['agy'] }).length, 2);
  assert.equal(adapter.planConnect({ schema: 2, source: '', agents: ['agy'] }).length, 1);
  assert.equal((adapter.planDetach({ schema: 2, source: '', agents: ['agy'] }) as unknown[]).length, 3);
});

test('kitto setup, sync, hosts, and remove manage agy rules and preserve local content', (t) => {
  const f = fixture(t);
  const agyHome = requireEnv(f.env, 'AGY_HOME');
  mkdirSync(join(f.source, 'config/agy'), { recursive: true });
  writeFileSync(join(f.source, 'config/agy/AGENTS.md'), '## Agy fixture addendum\n');
  writeFileSync(
    join(f.source, 'config/pi/mcp.json'),
    JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph', args: ['serve', '--mcp'] } } }),
  );
  mkdirSync(agyHome, { recursive: true });
  const target = join(agyHome, 'AGENTS.md');
  const mcpTarget = join(agyHome, 'mcp_config.json');
  const hooksTarget = join(agyHome, 'hooks.json');
  writeFileSync(target, 'Local agy note\n');
  writeFileSync(mcpTarget, JSON.stringify({ mcpServers: { tolaria: { command: 'node', args: ['index.js'] } } }, null, 2));
  writeFileSync(hooksTarget, JSON.stringify({ 'local-hook': { PreToolUse: [] } }, null, 2));
  commitAll(f, 'agy fixture');

  good(f.cli('setup', '--agents', 'agy', '--source', f.source, '--dry-run'));
  assert.equal(readFileSync(target, 'utf8'), 'Local agy note\n');
  assert.deepEqual(readJson(hooksTarget), { 'local-hook': { PreToolUse: [] } });

  good(f.cli('setup', '--agents', 'agy', '--source', f.source));
  const deployed = readFileSync(target, 'utf8');
  assert.match(deployed, /^Local agy note\n/);
  assert.match(deployed, /shared-marker/);
  assert.match(deployed, /Agy fixture addendum/);
  assert.equal(existsSync(join(f.home, '.agents/skills/example/SKILL.md')), true);

  const state = readJson(join(requireEnv(f.env, 'KITTO_HOME'), 'state.json'));
  assert.deepEqual(state.agents, ['agy']);
  assert.equal(state.agyHome, agyHome);
  const deployedMcp = readJson(mcpTarget);
  assert.deepEqual(deployedMcp.mcpServers.tolaria, { command: 'node', args: ['index.js'] });
  assert.deepEqual(deployedMcp.mcpServers.codegraph, { command: 'codegraph', args: ['serve', '--mcp'] });
  const deployedHooks = readJson(hooksTarget);
  assert.deepEqual(deployedHooks['local-hook'], { PreToolUse: [] });
  assert.ok(deployedHooks['kitto-guards']);
  const kittoHome = requireEnv(f.env, 'KITTO_HOME');
  const expectedPreTool = join(kittoHome, 'runtime', 'integration/agy-hooks/pre-tool-use.mjs');
  const expectedPreInv = join(kittoHome, 'runtime', 'integration/agy-hooks/pre-invocation.mjs');
  assert.equal(existsSync(expectedPreTool), true);
  assert.equal(existsSync(expectedPreInv), true);
  assert.match(JSON.stringify(deployedHooks['kitto-guards']), /integration\/agy-hooks\/pre-tool-use\.mjs/);
  assert.match(JSON.stringify(deployedHooks['kitto-guards']), /integration\/agy-hooks\/pre-invocation\.mjs/);

  const commonPath = join(f.source, 'config/instructions/common.md');
  writeFileSync(commonPath, readFileSync(commonPath, 'utf8').replace('shared-marker', 'shared-marker-v2'));
  good(f.maintain('sync', '--apply'));
  const synced = readFileSync(target, 'utf8');
  assert.match(synced, /^Local agy note\n/);
  assert.match(synced, /shared-marker-v2/);

  const hostsCheck = f.cli('hosts', '--check', '--host', 'agy');
  good(hostsCheck);
  assert.match(hostsCheck.stdout, /agy: natively managed/);

  const pinRefused = f.cli('hosts', '--check', '--host', 'agy', '--version', hosts.agy.version);
  assert.notEqual(pinRefused.status, 0);
  assert.match(pinRefused.stderr, /natively managed/);

  good(f.cli('status'));
  good(f.cli('remove', '--apply'));
  const detachedState = readJson(join(requireEnv(f.env, 'KITTO_HOME'), 'state.json'));
  assert.equal(detachedState.detached, true);
  assert.match(readFileSync(target, 'utf8'), /^Local agy note\n/);
  const detachedMcp = readJson(mcpTarget);
  assert.deepEqual(detachedMcp.mcpServers, { tolaria: { command: 'node', args: ['index.js'] } });
  const detachedHooks = readJson(hooksTarget);
  assert.deepEqual(detachedHooks, { 'local-hook': { PreToolUse: [] } });
});
