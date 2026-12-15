import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { applyClaudeMcp, claudeMcpPath, planClaudeMcp, removeClaudeMcp } from '../lib/claude-mcp.ts';
import { claudeMcpNames, mcpParity } from '../lib/parity.ts';
import type { State } from '../types/kitto.d.ts';

async function makeFixture(t: { onTestFinished: (fn: () => Promise<void>) => void }) {
  const base = await mkdtemp(join(tmpdir(), 'kitto-claude-mcp-'));
  t.onTestFinished(() => rm(base, { recursive: true, force: true }));
  const realRoot = join(base, 'real');
  const linkedRoot = join(base, 'linked');
  await mkdir(join(realRoot, 'source/config/pi'), { recursive: true });
  await mkdir(join(realRoot, 'home/.claude'), { recursive: true });
  await mkdir(join(realRoot, 'custom-claude'), { recursive: true });
  await symlink(realRoot, linkedRoot, 'dir');
  return {
    source: join(linkedRoot, 'source'),
    homeDir: join(linkedRoot, 'home'),
    defaultClaudeHome: join(linkedRoot, 'home/.claude'),
    customClaudeHome: join(linkedRoot, 'custom-claude'),
  };
}

test('claudeMcpPath maps default ~/.claude to ~/.claude.json and custom CLAUDE_CONFIG_DIR to <dir>/.claude.json', async (t) => {
  const { homeDir, defaultClaudeHome, customClaudeHome } = await makeFixture(t);
  assert.equal(claudeMcpPath(defaultClaudeHome, homeDir), join(homeDir, '.claude.json'));
  assert.equal(claudeMcpPath(customClaudeHome, homeDir), join(customClaudeHome, '.claude.json'));
});

test('planClaudeMcp and applyClaudeMcp share one plan, preserve runtime fields and unowned entries, and report parity', async (t) => {
  const { source, homeDir, customClaudeHome } = await makeFixture(t);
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
  const mcpPath = join(customClaudeHome, '.claude.json');
  await writeFile(
    mcpPath,
    JSON.stringify({
      firstStartVersion: '0.0.1',
      userID: 'local-user-id',
      mcpServers: {
        tolaria: { type: 'stdio', command: 'local-tolaria', args: ['serve'] },
      },
    }),
  );

  const state: State = { schema: 2, source, agents: ['claude'], claudeHome: customClaudeHome };
  const previewLogs: string[] = [];
  const preview = await planClaudeMcp(state, { homeDir, log: (line) => previewLogs.push(String(line)) });
  assert.equal(preview.changed, true);
  assert.deepEqual(
    preview.operations.map((op) => [op.name, op.action]),
    [
      ['codegraph', 'add'],
      ['remoteDocs', 'add'],
      ['templatedHttp', 'add'],
      ['tolaria', 'conflict'],
    ],
  );
  const beforeDisk = await readFile(mcpPath, 'utf8');
  assert.equal(beforeDisk.includes('remoteDocs'), false);

  const warnings: string[] = [];
  let saved = 0;
  const applied = await applyClaudeMcp(state, {
    homeDir,
    plan: preview,
    save: async () => {
      saved += 1;
    },
    warn: (line) => warnings.push(String(line)),
  });
  assert.equal(applied.afterText, preview.afterText);
  assert.equal(saved, 1);
  assert.equal(warnings.length, 1);

  const written = JSON.parse(await readFile(mcpPath, 'utf8'));
  assert.equal(written.firstStartVersion, '0.0.1');
  assert.equal(written.userID, 'local-user-id');
  assert.deepEqual(written.mcpServers.tolaria, { type: 'stdio', command: 'local-tolaria', args: ['serve'] });
  assert.deepEqual(written.mcpServers.codegraph, { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] });
  assert.deepEqual(written.mcpServers.remoteDocs, { type: 'http', url: 'https://docs.example.com/mcp' });
  assert.deepEqual(written.mcpServers.templatedHttp, {
    type: 'http',
    url: 'https://api.example.com/mcp',
    headers: { Authorization: 'Bearer ${API_TOKEN}' },
  });

  const names = await claudeMcpNames(customClaudeHome, homeDir);
  assert.deepEqual(names, ['codegraph', 'remoteDocs', 'templatedHttp', 'tolaria']);
  const parity = await mcpParity(state);
  assert.deepEqual(parity.hosts.claude, ['codegraph', 'remoteDocs', 'templatedHttp', 'tolaria']);

  const second = await planClaudeMcp(state, { homeDir, log: () => {} });
  assert.equal(second.changed, false);

  written.mcpServers.remoteDocs = { type: 'http', url: 'https://user-override.example.com/mcp' };
  await writeFile(mcpPath, `${JSON.stringify(written, null, 2)}\n`);

  const removePreview = await removeClaudeMcp(state, { apply: false, homeDir, log: () => {}, warn: () => {} });
  assert.deepEqual(
    removePreview.operations.map((op) => [op.name, op.action]),
    [
      ['codegraph', 'remove'],
      ['remoteDocs', 'conflict'],
      ['templatedHttp', 'remove'],
    ],
  );

  const removeApplied = await removeClaudeMcp(state, {
    apply: true,
    homeDir,
    plan: removePreview,
    save: async () => {
      saved += 1;
    },
    log: () => {},
    warn: () => {},
  });
  assert.equal(removeApplied.afterText, removePreview.afterText);

  const afterRemove = JSON.parse(await readFile(mcpPath, 'utf8'));
  assert.equal(afterRemove.userID, 'local-user-id');
  assert.equal(afterRemove.mcpServers.codegraph, undefined);
  assert.equal(afterRemove.mcpServers.templatedHttp, undefined);
  assert.deepEqual(afterRemove.mcpServers.remoteDocs, { type: 'http', url: 'https://user-override.example.com/mcp' });
  assert.deepEqual(afterRemove.mcpServers.tolaria, { type: 'stdio', command: 'local-tolaria', args: ['serve'] });
});

test('no-op plan does not rewrite compact .claude.json and drift aborts without overwriting', async (t) => {
  const { source, homeDir, customClaudeHome } = await makeFixture(t);
  await writeFile(join(source, 'config/pi/mcp.json'), JSON.stringify({ mcpServers: {} }));
  const mcpPath = join(customClaudeHome, '.claude.json');
  const compact = '{"userID":"compact-user","numStartups":3}';
  await writeFile(mcpPath, compact);

  const state: State = { schema: 2, source, agents: ['claude'], claudeHome: customClaudeHome };
  const noopPlan = await planClaudeMcp(state, { homeDir, log: () => {} });
  assert.equal(noopPlan.changed, false);
  assert.equal(noopPlan.afterText, compact);
  await applyClaudeMcp(state, { homeDir, plan: noopPlan, log: () => {} });
  assert.equal(await readFile(mcpPath, 'utf8'), compact);

  const detachNoop = await removeClaudeMcp(state, { apply: true, homeDir, log: () => {}, warn: () => {} });
  assert.equal(detachNoop.changed, false);
  assert.equal(await readFile(mcpPath, 'utf8'), compact);

  await writeFile(
    join(source, 'config/pi/mcp.json'),
    JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph', args: ['serve'] } } }),
  );
  const addPlan = await planClaudeMcp(state, { homeDir, log: () => {} });
  assert.equal(addPlan.changed, true);

  const drifted = '{"userID":"compact-user","numStartups":4}';
  await writeFile(mcpPath, drifted);
  await assert.rejects(
    () => applyClaudeMcp(state, { homeDir, plan: addPlan, log: () => {} }),
    /Claude Code MCP config changed during sync.*re-run `kitto sync --apply`/,
  );
  assert.equal(await readFile(mcpPath, 'utf8'), drifted);
});
