import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { applyAgyMcp, planAgyMcp, removeAgyMcp } from '../lib/agy-mcp.ts';
import { agyMcpNames, mcpParity } from '../lib/parity.ts';
import type { State } from '../types/kitto.d.ts';

async function makeFixture(t: { onTestFinished: (fn: () => Promise<void>) => void }) {
  const base = await mkdtemp(join(tmpdir(), 'kitto-agy-mcp-'));
  t.onTestFinished(() => rm(base, { recursive: true, force: true }));
  const realRoot = join(base, 'real');
  const linkedRoot = join(base, 'linked');
  await mkdir(join(realRoot, 'source/config/pi'), { recursive: true });
  await mkdir(join(realRoot, 'agy'), { recursive: true });
  await symlink(realRoot, linkedRoot, 'dir');
  return {
    source: join(linkedRoot, 'source'),
    agyHome: join(linkedRoot, 'agy'),
  };
}

test('planAgyMcp and applyAgyMcp share one plan, preserve unowned entries, and report parity', async (t) => {
  const { source, agyHome } = await makeFixture(t);
  await writeFile(
    join(source, 'config/pi/mcp.json'),
    JSON.stringify({
      mcpServers: {
        codegraph: { command: 'codegraph', args: ['serve', '--mcp'] },
        remoteDocs: { url: 'https://docs.example.com/mcp' },
        templatedHttp: { url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer ${API_TOKEN}' } },
        tolaria: { command: 'kitto-tolaria', args: [] },
      },
    }),
  );
  const mcpPath = join(agyHome, 'mcp_config.json');
  await writeFile(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        tolaria: { command: 'local-tolaria', args: ['serve'] },
        disabledLocal: { command: 'noop', args: [], disabled: true },
      },
    }),
  );

  const state: State = { schema: 2, source, agents: ['agy'], agyHome };
  const previewLogs: string[] = [];
  const preview = await planAgyMcp(state, { log: (line) => previewLogs.push(String(line)) });
  assert.equal(preview.changed, true);
  assert.deepEqual(
    preview.operations.map((op) => [op.name, op.action]),
    [
      ['codegraph', 'add'],
      ['remoteDocs', 'add'],
      ['templatedHttp', 'skip'],
      ['tolaria', 'conflict'],
    ],
  );
  const beforeDisk = await readFile(mcpPath, 'utf8');
  assert.equal(beforeDisk.includes('remoteDocs'), false);

  const warnings: string[] = [];
  let saved = 0;
  const applied = await applyAgyMcp(state, {
    save: async () => {
      saved += 1;
    },
    warn: (line) => warnings.push(String(line)),
  });
  assert.equal(applied.afterText, preview.afterText);
  assert.equal(saved, 1);
  assert.equal(warnings.length, 2);

  const written = JSON.parse(await readFile(mcpPath, 'utf8'));
  assert.deepEqual(written.mcpServers.tolaria, { command: 'local-tolaria', args: ['serve'] });
  assert.deepEqual(written.mcpServers.codegraph, { command: 'codegraph', args: ['serve', '--mcp'] });
  assert.deepEqual(written.mcpServers.remoteDocs, { serverUrl: 'https://docs.example.com/mcp' });
  assert.equal(written.mcpServers.templatedHttp, undefined);

  const names = await agyMcpNames(agyHome);
  assert.deepEqual(names, ['codegraph', 'remoteDocs', 'tolaria']);
  const parity = await mcpParity(state);
  assert.deepEqual(parity.hosts.agy, ['codegraph', 'remoteDocs', 'tolaria']);

  const second = await planAgyMcp(state, { log: () => {} });
  assert.equal(second.changed, false);

  written.mcpServers.remoteDocs = { serverUrl: 'https://user-override.example.com/mcp' };
  await writeFile(mcpPath, JSON.stringify(written, null, 2));

  const detachPreview = await removeAgyMcp(state, { apply: false, log: () => {}, warn: () => {} });
  assert.deepEqual(
    detachPreview.operations.map((op) => [op.name, op.action]),
    [
      ['codegraph', 'remove'],
      ['remoteDocs', 'conflict'],
    ],
  );
  await removeAgyMcp(state, { apply: true, log: () => {}, warn: () => {} });
  const afterDetach = JSON.parse(await readFile(mcpPath, 'utf8'));
  assert.equal(afterDetach.mcpServers.codegraph, undefined);
  assert.deepEqual(afterDetach.mcpServers.remoteDocs, { serverUrl: 'https://user-override.example.com/mcp' });
  assert.deepEqual(afterDetach.mcpServers.tolaria, { command: 'local-tolaria', args: ['serve'] });
});

test('empty and whitespace-only Antigravity configs count as an empty config', async (t) => {
  for (const content of ['', '  \n\t\n']) {
    const { source, agyHome } = await makeFixture(t);
    await writeFile(
      join(source, 'config/pi/mcp.json'),
      JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph', args: ['serve', '--mcp'] } } }),
    );
    const mcpPath = join(agyHome, 'mcp_config.json');
    await writeFile(mcpPath, content);
    const state: State = { schema: 2, source, agents: ['agy'], agyHome };

    const plan = await planAgyMcp(state, { log: () => {} });
    assert.equal(plan.beforeText, content);
    assert.deepEqual(
      plan.operations.map((op) => [op.name, op.action]),
      [['codegraph', 'add']],
    );
    await applyAgyMcp(state, { log: () => {}, warn: () => {} });

    const written = JSON.parse(await readFile(mcpPath, 'utf8'));
    assert.deepEqual(written.mcpServers, { codegraph: { command: 'codegraph', args: ['serve', '--mcp'] } });
  }
});

test('legacy unowned pinned npx MCP entries migrate to versionless while custom conflicts stay preserved', async (t) => {
  const { source, agyHome } = await makeFixture(t);
  await writeFile(
    join(source, 'config/pi/mcp.json'),
    JSON.stringify({
      mcpServers: {
        context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
        'ast-grep': { command: 'npx', args: ['-y', 'ast-grep-mcp'] },
        codegraph: { command: 'codegraph', args: ['serve', '--mcp'] },
        custom: { command: 'npx', args: ['-y', 'custom-mcp'] },
      },
    }),
  );
  const mcpPath = join(agyHome, 'mcp_config.json');
  await writeFile(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp@4.7.3'] },
        'ast-grep': { command: 'npx', args: ['-y', 'ast-grep-mcp@0.0.2'] },
        codegraph: { command: 'codegraph', args: ['serve', '--mcp'] },
        custom: { command: 'npx', args: ['-y', 'custom-mcp@1.0.0'], env: { MY_KEY: '1' } },
      },
    }),
  );
  // Empty ownership ledger (legacy install before ownership tracking)
  const state: State = { schema: 2, source, agents: ['agy'], agyHome };
  const plan = await planAgyMcp(state, { log: () => {} });
  assert.deepEqual(
    plan.operations.map((op) => [op.name, op.action]),
    [
      ['context7', 'update'],
      ['ast-grep', 'update'],
      ['codegraph', 'same'],
      ['custom', 'conflict'],
    ],
  );
  await applyAgyMcp(state, { log: () => {}, warn: () => {} });
  const written = JSON.parse(await readFile(mcpPath, 'utf8'));
  assert.deepEqual(written.mcpServers.context7, { command: 'npx', args: ['-y', '@upstash/context7-mcp'] });
  assert.deepEqual(written.mcpServers['ast-grep'], { command: 'npx', args: ['-y', 'ast-grep-mcp'] });
  assert.deepEqual(written.mcpServers.custom, { command: 'npx', args: ['-y', 'custom-mcp@1.0.0'], env: { MY_KEY: '1' } });
});
