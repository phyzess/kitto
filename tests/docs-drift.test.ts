import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { checkDocsDrift } from '../scripts/check-docs-drift.ts';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

test('repository satisfies docs, skill frontmatter, product boundary, and shell checks', () => {
  const errors = checkDocsDrift(repo);
  assert.deepEqual(errors, []);
});

test('checkDocsDrift catches broken links, bad skill frontmatter, product leaks, and bash 4 syntax', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kitto-docs-drift-')));
  try {
    mkdirSync(join(root, 'skills', 'demo'), { recursive: true });
    mkdirSync(join(root, 'config', 'instructions'), { recursive: true });
    writeFileSync(join(root, 'README.md'), 'See [missing](./nope.md).\n');
    writeFileSync(join(root, 'skills', 'demo', 'SKILL.md'), '---\nname: wrong\n---\n');
    writeFileSync(join(root, 'config', 'instructions', 'common.md'), 'Edit lib/host-pins.ts here.\n');
    writeFileSync(join(root, 'setup.sh'), '#!/bin/sh\ndeclare -A map\necho "$var中文"\n');

    const errors = checkDocsDrift(root);
    assert.ok(
      errors.some((e) => e.includes('broken relative link "./nope.md"')),
      errors.join('\n'),
    );
    assert.ok(
      errors.some((e) => e.includes('does not match directory "demo"')),
      errors.join('\n'),
    );
    assert.ok(
      errors.some((e) => e.includes('missing frontmatter "description"')),
      errors.join('\n'),
    );
    assert.ok(
      errors.some((e) => e.includes('repo-development term "lib/host-pins.ts"')),
      errors.join('\n'),
    );
    assert.ok(
      errors.some((e) => e.includes('declare -A')),
      errors.join('\n'),
    );
    assert.ok(
      errors.some((e) => e.includes('unbraced $var before non-ASCII')),
      errors.join('\n'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
