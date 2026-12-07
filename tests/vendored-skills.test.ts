import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

test('vendored third-party skills retain their LICENSE and SKILL.md files', () => {
  for (const dir of ['skills/benchmark-checklist', 'skills/writing-for-agents']) {
    const licensePath = join(repo, dir, 'LICENSE');
    const skillPath = join(repo, dir, 'SKILL.md');
    assert.equal(existsSync(licensePath), true, `${dir}/LICENSE must exist`);
    assert.equal(existsSync(skillPath), true, `${dir}/SKILL.md must exist`);
    assert.ok(readFileSync(licensePath, 'utf8').trim().length > 0, `${dir}/LICENSE must be non-empty`);
  }
});
