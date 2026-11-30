import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';
import { root } from './helpers/kitto-fixture.ts';

const read = (relativePath: string) => readFileSync(join(root, relativePath), 'utf8');

test('portable Pi rules exclude internal corporate hostnames and retain shared tools', () => {
  const pi = read('config/pi/AGENTS.md');
  const common = read('config/instructions/common.md');

  for (const text of [pi, common]) assert.doesNotMatch(text, /ringcentral\.com|rclabenv\.com|\.(?:internal|corp|lan)\b/i);
  for (const tool of ['context7', 'codegraph', 'dap-debug', 'ast-grep', 'chrome-devtools']) {
    assert.ok(pi.includes(`| ${tool} |`), `${tool} must remain in the portable Pi rules`);
  }
});

test('private Pi overlay example keeps workplace notes outside Kitto managed content', () => {
  const path = join(root, 'config/pi/AGENTS.private.example.md');
  assert.equal(existsSync(path), true);
  const example = readFileSync(path, 'utf8');
  assert.match(example, /outside Kitto's managed block/i);
  assert.match(example, /<!-- kitto:start -->/);
  assert.match(example, /<!-- kitto:end -->/);
});
