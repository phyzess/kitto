import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';
import { hosts } from '../lib/host-pins.ts';
import { createClaudeAdapter } from '../lib/hosts/claude.ts';
import { commitAll, fixture, good, readJson, root } from './helpers/kitto-fixture.ts';

function requireEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  assert.ok(value, `Expected ${key} in fixture env`);
  return value;
}

test('claude addendum documents CLAUDE.md, skills, MCP, and cross-family review guard', () => {
  const addendum = readFileSync(join(root, 'config/claude/CLAUDE.md'), 'utf8');
  assert.match(addendum, /\$CLAUDE_CONFIG_DIR\/CLAUDE\.md/);
  assert.match(addendum, /~\/\.claude\/skills\//);
  assert.match(addendum, /\.claude\.json/);
  assert.match(addendum, /严禁同家族自审/);
});

test('createClaudeAdapter exposes MCP and hook sync, connect note, and detach actions', () => {
  const adapter = createClaudeAdapter();
  assert.equal(adapter.name, 'claude');
  assert.equal(adapter.plan({ schema: 2, source: '', agents: ['claude'] }).length, 2);
  assert.equal(adapter.planConnect({ schema: 2, source: '', agents: ['claude'] }).length, 1);
  assert.equal((adapter.planDetach({ schema: 2, source: '', agents: ['claude'] }) as unknown[]).length, 3);
});

test('kitto setup, sync, hosts, and remove manage claude rules, skills, and MCP while preserving local content', (t) => {
  const f = fixture(t);
  const claudeHome = requireEnv(f.env, 'CLAUDE_CONFIG_DIR');
  mkdirSync(join(f.source, 'config/claude'), { recursive: true });
  writeFileSync(join(f.source, 'config/claude/CLAUDE.md'), '## Claude fixture addendum\n');
  writeFileSync(
    join(f.source, 'config/pi/mcp.json'),
    JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph', args: ['serve', '--mcp'] } } }),
  );
  mkdirSync(join(claudeHome, 'skills/plannotator'), { recursive: true });
  writeFileSync(join(claudeHome, 'skills/plannotator/SKILL.md'), '---\nname: plannotator\ndescription: local\n---\n');
  const target = join(claudeHome, 'CLAUDE.md');
  const mcpTarget = join(claudeHome, '.claude.json');
  const settingsTarget = join(claudeHome, 'settings.json');
  writeFileSync(target, 'Local claude note\n');
  writeFileSync(
    mcpTarget,
    JSON.stringify({ userID: 'keep-me', mcpServers: { tolaria: { type: 'stdio', command: 'node', args: ['index.js'] } } }, null, 2),
  );
  writeFileSync(settingsTarget, JSON.stringify({ theme: 'dark', hooks: { SessionStart: [] } }, null, 2));
  commitAll(f, 'claude fixture');

  good(f.cli('setup', '--agents', 'claude', '--source', f.source, '--dry-run'));
  assert.equal(readFileSync(target, 'utf8'), 'Local claude note\n');
  assert.equal(existsSync(join(claudeHome, 'skills/example/SKILL.md')), false);
  assert.deepEqual(readJson(settingsTarget), { theme: 'dark', hooks: { SessionStart: [] } });

  good(f.cli('setup', '--agents', 'claude', '--source', f.source));
  const deployed = readFileSync(target, 'utf8');
  assert.match(deployed, /^Local claude note\n/);
  assert.match(deployed, /shared-marker/);
  assert.match(deployed, /Claude fixture addendum/);
  assert.equal(existsSync(join(claudeHome, 'skills/example/SKILL.md')), true);
  assert.equal(existsSync(join(claudeHome, 'skills/plannotator/SKILL.md')), true);

  const state = readJson(join(requireEnv(f.env, 'KITTO_HOME'), 'state.json'));
  assert.deepEqual(state.agents, ['claude']);
  assert.equal(state.claudeHome, claudeHome);
  const deployedMcp = readJson(mcpTarget);
  assert.equal(deployedMcp.userID, 'keep-me');
  assert.deepEqual(deployedMcp.mcpServers.tolaria, { type: 'stdio', command: 'node', args: ['index.js'] });
  assert.deepEqual(deployedMcp.mcpServers.codegraph, { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] });
  const deployedSettings = readJson(settingsTarget);
  assert.equal(deployedSettings.theme, 'dark');
  assert.match(JSON.stringify(deployedSettings.hooks.PreToolUse), /integration\/claude-hooks\/pre-tool-use\.mjs/);
  const expectedPreTool = join(requireEnv(f.env, 'KITTO_HOME'), 'runtime', 'integration/claude-hooks/pre-tool-use.mjs');
  assert.equal(existsSync(expectedPreTool), true);
  const hookRun = spawnSync(process.execPath, [expectedPreTool], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git reset --hard HEAD~1' } }),
    encoding: 'utf8',
  });
  assert.equal(hookRun.status, 0, hookRun.stderr);
  assert.equal(JSON.parse(hookRun.stdout).hookSpecificOutput.permissionDecision, 'ask');

  const commonPath = join(f.source, 'config/instructions/common.md');
  writeFileSync(commonPath, readFileSync(commonPath, 'utf8').replace('shared-marker', 'shared-marker-v2'));
  good(f.maintain('sync', '--apply'));
  const synced = readFileSync(target, 'utf8');
  assert.match(synced, /^Local claude note\n/);
  assert.match(synced, /shared-marker-v2/);

  const hostCheck = f.cli('hosts', '--check', '--host', 'claude');
  good(hostCheck);
  assert.match(hostCheck.stdout, new RegExp(`claude: natively managed; Kitto baseline ${hosts.claude.version}`));

  const pinRefused = f.cli('hosts', '--check', '--host', 'claude', '--version', hosts.claude.version);
  assert.notEqual(pinRefused.status, 0);
  assert.match(pinRefused.stderr, /natively managed/);

  const removed = f.cli('remove', '--apply');
  good(removed);
  const detachedState = readJson(join(requireEnv(f.env, 'KITTO_HOME'), 'state.json'));
  assert.equal(detachedState.detached, true);
  assert.match(readFileSync(target, 'utf8'), /^Local claude note\n/);
  const mcpAfterRemove = readJson(mcpTarget);
  assert.equal(mcpAfterRemove.userID, 'keep-me');
  assert.deepEqual(mcpAfterRemove.mcpServers.tolaria, { type: 'stdio', command: 'node', args: ['index.js'] });
  assert.equal(mcpAfterRemove.mcpServers.codegraph, undefined);
  assert.deepEqual(readJson(settingsTarget), { theme: 'dark', hooks: { SessionStart: [] } });
  assert.equal(existsSync(join(claudeHome, 'skills/plannotator/SKILL.md')), true);
});

test('claude setup protects unowned same-name skills and rejects cross-group skill target collisions', (t) => {
  const f = fixture(t);
  const claudeHome = requireEnv(f.env, 'CLAUDE_CONFIG_DIR');
  mkdirSync(join(claudeHome, 'skills/example'), { recursive: true });
  const localSkill = join(claudeHome, 'skills/example/SKILL.md');
  writeFileSync(localSkill, '---\nname: example\ndescription: local user override\n---\nLocal body');

  const blocked = f.cli('setup', '--agents', 'claude', '--source', f.source);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /Skill conflict:/);
  assert.match(readFileSync(localSkill, 'utf8'), /Local body/);

  rmSync(join(claudeHome, 'skills/example'), { recursive: true });
  good(f.cli('setup', '--agents', 'claude', '--source', f.source));

  mkdirSync(join(f.source, 'skills/dup'), { recursive: true });
  writeFileSync(join(f.source, 'skills/dup/SKILL.md'), '---\nname: dup\ndescription: shared\n---\nShared');
  mkdirSync(join(f.source, 'config/claude/skills/dup'), { recursive: true });
  writeFileSync(join(f.source, 'config/claude/skills/dup/SKILL.md'), '---\nname: dup\ndescription: host override\n---\nHost');
  commitAll(f, 'duplicate skill');
  const collision = f.maintain('sync');
  assert.notEqual(collision.status, 0);
  assert.match(collision.stderr, /Skill target conflict between claude-shared and claude/);
});

test('kitto setup rejects missing claude CLI as a native host', (t) => {
  const f = fixture(t);
  const binDir = join(f.temp, 'bin');
  rmSync(join(binDir, 'claude'));
  const filteredPath = (f.env.PATH || '')
    .split(':')
    .filter((dir) => !existsSync(join(dir, 'claude')))
    .join(':');
  f.env.PATH = filteredPath;
  const result = f.cli('setup', '--agents', 'claude', '--source', f.source, '--install-agents');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /claude is missing\. Install it natively/);
});

test('kitto route resolve accepts --host claude and filters to anthropic routes', (t) => {
  const f = fixture(t);
  const probePath = join(f.temp, 'probe.json');
  writeFileSync(
    probePath,
    JSON.stringify({
      schema: 1,
      observedAt: '2026-12-15T00:00:00.000Z',
      networkUsed: false,
      pricingWindows: {},
      pools: {
        anthropic: {
          pool: 'anthropic',
          upstream: 'anthropic',
          probeMode: 'active-api',
          health: {
            pool: 'anthropic',
            upstream: 'anthropic',
            observedAt: '2026-12-15T00:00:00.000Z',
            source: 'probe',
            status: 'healthy',
            available: true,
            tight: false,
            needsReprobe: false,
            reason: 'claude-auth-valid',
          },
        },
      },
    }),
  );
  const resolved = f.cli('route', 'resolve', '--role', 'implement', '--tier', 'T1', '--host', 'claude', '--probe', probePath, '--json');
  assert.equal(resolved.status, 0, resolved.stderr);
  const payload = JSON.parse(resolved.stdout);
  assert.equal(payload.rows.length, 1);
  assert.ok(payload.rows[0].fallbackChain.length > 0);
  assert.ok(payload.rows[0].fallbackChain.every((entry: { provider: string }) => entry.provider === 'anthropic'));
  if (payload.rows[0].route) assert.equal(payload.rows[0].route.provider, 'anthropic');
});
