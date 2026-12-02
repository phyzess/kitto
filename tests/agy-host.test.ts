import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';
import { hosts } from '../lib/host-pins.ts';
import { createAgyAdapter } from '../lib/hosts/agy.ts';
import { fixture, good, readJson, root } from './helpers/kitto-fixture.ts';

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

test('createAgyAdapter exposes native connect and detach notes without extra mutations', () => {
  const adapter = createAgyAdapter();
  assert.equal(adapter.name, 'agy');
  assert.deepEqual(adapter.plan({ schema: 2, source: '', agents: ['agy'] }), []);
  assert.equal(adapter.planConnect({ schema: 2, source: '', agents: ['agy'] }).length, 1);
});

test('kitto setup, sync, hosts, and remove manage agy rules and preserve local content', (t) => {
  const f = fixture(t);
  const agyHome = requireEnv(f.env, 'AGY_HOME');
  mkdirSync(join(f.source, 'config/agy'), { recursive: true });
  writeFileSync(join(f.source, 'config/agy/AGENTS.md'), '## Agy fixture addendum\n');
  mkdirSync(agyHome, { recursive: true });
  const target = join(agyHome, 'AGENTS.md');
  writeFileSync(target, 'Local agy note\n');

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
});
