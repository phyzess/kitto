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

test('agy addendum and task-model-routing skill document native subagents and cross-family guard', () => {
  const addendum = readFileSync(join(root, 'config/agy/AGENTS.md'), 'utf8');
  assert.match(addendum, /\$AGY_HOME\/AGENTS\.md/);
  assert.match(addendum, /invoke_subagent/);
  assert.match(addendum, /禁止.*`agy-consult`/);
  assert.match(addendum, /run-worker\.ts --host <pi\|codex>/);
  const routing = readFileSync(join(root, 'skills/task-model-routing/SKILL.md'), 'utf8');
  assert.match(routing, /Antigravity \(`agy`\)/);
  assert.match(routing, /flash_lite/);
});

test('createAgyAdapter exposes MCP sync, connect note, and detach actions', () => {
  const adapter = createAgyAdapter();
  assert.equal(adapter.name, 'agy');
  assert.equal(adapter.plan({ schema: 2, source: '', agents: ['agy'] }).length, 1);
  assert.equal(adapter.planConnect({ schema: 2, source: '', agents: ['agy'] }).length, 1);
  assert.equal((adapter.planDetach({ schema: 2, source: '', agents: ['agy'] }) as unknown[]).length, 2);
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
  writeFileSync(target, 'Local agy note\n');
  writeFileSync(mcpTarget, JSON.stringify({ mcpServers: { tolaria: { command: 'node', args: ['index.js'] } } }, null, 2));
  commitAll(f, 'agy fixture');

  good(f.cli('setup', '--agents', 'agy', '--source', f.source, '--dry-run'));
  assert.equal(readFileSync(target, 'utf8'), 'Local agy note\n');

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

  const commonPath = join(f.source, 'config/instructions/common.md');
  writeFileSync(commonPath, readFileSync(commonPath, 'utf8').replace('shared-marker', 'shared-marker-v2'));
  good(f.maintain('sync', '--apply'));
  const synced = readFileSync(target, 'utf8');
  assert.match(synced, /^Local agy note\n/);
  assert.match(synced, /shared-marker-v2/);

  const hostsCheck = f.cli('hosts', '--check', '--host', 'agy');
  good(hostsCheck);
  assert.match(hostsCheck.stdout, /agy/);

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
});
