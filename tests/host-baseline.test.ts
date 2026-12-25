import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));

test('package engines.dsh stays aligned with package-lock.json', () => {
  const { engines } = json('package.json');
  assert.match(engines.dsh, /^>=\d+\.\d+\.\d+/);
  assert.equal(json('package-lock.json').packages[''].engines.dsh, engines.dsh);
});

test('runtime host-pins.ts is retired and CI host version literals stay in scripts/ci-install-native.ts', () => {
  assert.equal(existsSync(join(root, 'lib/host-pins.ts')), false);
  const result = spawnSync(process.execPath, ['scripts/check-repo.ts', 'versions'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
