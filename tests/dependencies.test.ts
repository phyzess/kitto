import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dependencyPlan } from '../lib/dependencies.ts';

test('dependency notes reflect the shared skill and MCP reasons for each executable', async (t) => {
  const source = mkdtempSync(join(tmpdir(), 'kitto-dependencies-'));
  t.onTestFinished(() => rmSync(source, { recursive: true, force: true }));
  for (const skill of ['my-cli', 'codegraph']) {
    const directory = join(source, 'skills', skill);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'SKILL.md'), 'Fixture skill');
  }
  mkdirSync(join(source, 'config/pi'), { recursive: true });
  writeFileSync(
    join(source, 'config/dependencies.json'),
    JSON.stringify([
      { skill: 'my-cli', executable: 'my-cli' },
      { skill: 'codegraph', executable: 'codegraph' },
      { piCommand: 'codegraph', executable: 'codegraph' },
      { piCommand: 'plain-tool', executable: 'plain-tool' },
    ]),
  );
  writeFileSync(
    join(source, 'config/pi/mcp.json'),
    JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph' }, plain: { command: 'plain-tool' } } }),
  );

  const plan = await dependencyPlan({ schema: 2, source, agents: ['pi'], piHome: join(source, 'pi-home') });
  assert.deepEqual(
    plan.map(({ name, note }) => [name, note]),
    [
      ['my-cli', 'Binary check only.'],
      ['codegraph', 'Binary check only. Verify MCP tools in the active session.'],
      ['plain-tool', undefined],
    ],
  );
});
