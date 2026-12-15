import assert from 'node:assert/strict';
import { test } from 'vitest';
import { hosts } from '../lib/host-pins.ts';
import { adapterFor } from '../lib/hosts/index.ts';
import { HOST_NAMES, HOST_SPECS, isHostName } from '../lib/hosts/registry.ts';
import type { State } from '../types/kitto.d.ts';

const state: State = {
  schema: 2,
  source: '',
  agents: [...HOST_NAMES],
  dshProfile: 'web',
};

test('HOST_NAMES follows host pins and every registered host has an adapter', () => {
  assert.deepEqual(HOST_NAMES, ['pi', 'codex', 'dsh', 'agy', 'claude']);
  assert.deepEqual(HOST_NAMES, Object.keys(hosts));
  for (const name of HOST_NAMES) assert.equal(adapterFor(state, name).name, name);
});

test('isHostName accepts registered hosts and rejects invalid values', () => {
  for (const name of HOST_NAMES) assert.equal(isHostName(name), true);
  for (const value of ['', 'unknown', 'PI', null, undefined, 1]) assert.equal(isHostName(value), false);
});

test('HOST_SPECS covers every registered host', () => {
  assert.deepEqual(Object.keys(HOST_SPECS), HOST_NAMES);
  for (const name of HOST_NAMES) {
    const spec = HOST_SPECS[name];
    assert.equal(spec.name, name);
    assert.ok(spec.label);
    assert.equal(spec.homeKey, `${name}Home`);
    assert.ok(spec.configDir.startsWith('config/'));
    assert.equal(spec.skillFallbackDir, 'skills');
    assert.equal(spec.instructionsFile, name === 'claude' ? 'CLAUDE.md' : 'AGENTS.md');
  }
});
