import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';

const script = fileURLToPath(new URL('../skills/dev-orchestration/scripts/workflow-template.ts', import.meta.url));

test('workflow-template lists and renders valid top-level-await Python workflow templates', (t: TestContext) => {
  const scratch = mkdtempSync(join(tmpdir(), 'kitto-wf-'));
  t.onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));

  const listed = spawnSync(process.execPath, [script, 'list', '--json'], { encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  const templates = JSON.parse(listed.stdout) as Array<{ name: string; requiredArgs: string[] }>;
  assert.deepEqual(
    templates.map((item) => item.name),
    ['batch-slice', 'multi-angle-review', 'repro-fix-verify'],
  );

  for (const item of templates) {
    const outPath = join(scratch, `${item.name}.py`);
    const rendered = spawnSync(process.execPath, [script, 'render', item.name, '--out', outPath], { encoding: 'utf8' });
    assert.equal(rendered.status, 0, rendered.stderr);
    const source = readFileSync(outPath, 'utf8');
    assert.match(source, /phase\(/);
    assert.match(source, /agent\(/);
    const syntax = spawnSync(
      'python3',
      ['-c', 'import ast, sys; compile(sys.stdin.read(), "<workflow>", "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)'],
      { input: source, encoding: 'utf8' },
    );
    assert.equal(syntax.status, 0, `${item.name}: ${syntax.stderr}`);
  }

  const unknown = spawnSync(process.execPath, [script, 'render', 'missing-template'], { encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  const badFlag = spawnSync(process.execPath, [script, 'list', '--bogus'], { encoding: 'utf8' });
  assert.equal(badFlag.status, 64);
});
