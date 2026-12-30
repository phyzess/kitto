import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { evaluateClaudePreToolUse } from '../integration/claude-hooks/pre-tool-use.ts';
import { applyClaudeHooks, planClaudeHooks, removeClaudeHooks } from '../lib/claude-hooks.ts';
import type { State } from '../types/kitto.d.ts';

async function makeFixture(t: { onTestFinished: (fn: () => Promise<void>) => void }) {
  const base = await mkdtemp(join(tmpdir(), 'kitto-claude-hooks-'));
  t.onTestFinished(() => rm(base, { recursive: true, force: true }));
  const realRoot = join(base, 'real');
  const linkedRoot = join(base, 'linked');
  await mkdir(join(realRoot, 'claude'), { recursive: true });
  await mkdir(join(realRoot, 'runtime'), { recursive: true });
  await symlink(realRoot, linkedRoot, 'dir');
  return {
    claudeHome: join(linkedRoot, 'claude'),
    runtime: join(linkedRoot, 'runtime'),
  };
}

test('evaluateClaudePreToolUse asks on destructive Bash commands, denies same-family review, and allows safe commands', () => {
  assert.equal(evaluateClaudePreToolUse({ tool_name: 'Read', tool_input: { file_path: '/etc/hosts' } }), null);
  assert.equal(evaluateClaudePreToolUse({ tool_name: 'Bash', tool_input: { command: 'git status' } }), null);

  const forcePush = evaluateClaudePreToolUse({ tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } });
  assert.equal(forcePush?.hookSpecificOutput?.hookEventName, 'PreToolUse');
  assert.equal(forcePush?.hookSpecificOutput?.permissionDecision, 'ask');
  assert.match(forcePush?.hookSpecificOutput?.permissionDecisionReason ?? '', /force push/);

  const rmRoot = evaluateClaudePreToolUse({ tool_name: 'Bash', tool_input: { command: 'rm -rf ~' } });
  assert.equal(rmRoot?.hookSpecificOutput?.permissionDecision, 'ask');

  const sameFamilyReview = evaluateClaudePreToolUse({
    tool_name: 'Bash',
    tool_input: {
      command: 'node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts --host agy --model claude-opus-5-5 --mode read-only "review"',
    },
  });
  assert.equal(sameFamilyReview?.hookSpecificOutput?.permissionDecision, 'deny');

  for (const bypassCmd of [
    'node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts --host claude -C /repo "review"',
    'node ~/.agents/skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host claude',
    'claude -p "review diff"',
    'gh pr merge 1133 --auto --squash --match-head-commit abc1234',
  ]) {
    const blocked = evaluateClaudePreToolUse({ tool_name: 'Bash', tool_input: { command: bypassCmd } });
    assert.equal(blocked?.hookSpecificOutput?.permissionDecision, 'deny', bypassCmd);
  }

  const crossFamilyReview = evaluateClaudePreToolUse({
    tool_name: 'Bash',
    tool_input: {
      command: 'node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts --host agy --model gemini-4-neon --mode read-only "review"',
    },
  });
  assert.equal(crossFamilyReview, null);

  const bareGhMerge = evaluateClaudePreToolUse({
    tool_name: 'Bash',
    tool_input: { command: 'gh pr merge 1133 --squash --delete-branch' },
  });
  assert.equal(bareGhMerge?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(bareGhMerge?.hookSpecificOutput?.permissionDecisionReason ?? '', /auto-merge/);

  for (const safeCmd of [
    'gh pr edit 1133 --add-label auto-merge',
    'gh pr merge --help',
    'gh pr merge 1133 --squash --match-head-commit abc1234',
  ]) {
    assert.equal(evaluateClaudePreToolUse({ tool_name: 'Bash', tool_input: { command: safeCmd } }), null, safeCmd);
  }
});

test('planClaudeHooks, applyClaudeHooks, and removeClaudeHooks share one plan and preserve user settings and hooks', async (t) => {
  const { claudeHome, runtime } = await makeFixture(t);
  const settingsPath = join(claudeHome, 'settings.json');
  const initialSettings = {
    theme: 'dark',
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }],
      PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo local-guard' }] }],
    },
  };
  await writeFile(settingsPath, `${JSON.stringify(initialSettings, null, 2)}\n`);

  const state: State = { schema: 2, source: '', agents: ['claude'], claudeHome };
  const preview = await planClaudeHooks(state, { runtime, nodePath: '/usr/bin/node', log: () => {} });
  assert.equal(preview.action, 'add');
  assert.equal(preview.changed, true);

  let saved = 0;
  const applied = await applyClaudeHooks(state, {
    runtime,
    nodePath: '/usr/bin/node',
    plan: preview,
    save: async () => {
      saved += 1;
    },
    log: () => {},
  });
  assert.equal(applied.afterText, preview.afterText);
  assert.equal(saved, 1);

  const written = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(written.theme, 'dark');
  assert.deepEqual(written.hooks.SessionStart, initialSettings.hooks.SessionStart);
  assert.equal(written.hooks.PreToolUse.length, 2);
  assert.deepEqual(written.hooks.PreToolUse[0], initialSettings.hooks.PreToolUse[0]);
  assert.equal(written.hooks.PreToolUse[1].matcher, 'Bash');

  const noop = await planClaudeHooks(state, { runtime, nodePath: '/usr/bin/node', log: () => {} });
  assert.equal(noop.action, 'same');
  assert.equal(noop.changed, false);

  const removePreview = await removeClaudeHooks(state, { apply: false, runtime, log: () => {}, warn: () => {} });
  assert.equal(removePreview.action, 'remove');
  const removeApplied = await removeClaudeHooks(state, {
    apply: true,
    runtime,
    plan: removePreview,
    save: async () => {
      saved += 1;
    },
    log: () => {},
    warn: () => {},
  });
  assert.equal(removeApplied.afterText, removePreview.afterText);

  const afterRemove = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.deepEqual(afterRemove, initialSettings);
});

test('claude hooks preserve compact settings on no-op and abort on concurrent drift', async (t) => {
  const { claudeHome, runtime } = await makeFixture(t);
  const settingsPath = join(claudeHome, 'settings.json');
  const compact = '{"theme":"dark"}';
  await writeFile(settingsPath, compact);

  const state: State = { schema: 2, source: '', agents: ['claude'], claudeHome };
  const detachNoop = await removeClaudeHooks(state, { apply: true, runtime, log: () => {}, warn: () => {} });
  assert.equal(detachNoop.changed, false);
  assert.equal(await readFile(settingsPath, 'utf8'), compact);

  const addPlan = await planClaudeHooks(state, { runtime, nodePath: '/usr/bin/node', log: () => {} });
  assert.equal(addPlan.changed, true);

  const drifted = '{"theme":"light"}';
  await writeFile(settingsPath, drifted);
  await assert.rejects(
    () => applyClaudeHooks(state, { runtime, plan: addPlan, log: () => {} }),
    /Claude Code settings changed during sync.*re-run `kitto sync --apply`/,
  );
  assert.equal(await readFile(settingsPath, 'utf8'), drifted);
});

test('claude hooks handle update, unowned/modified/duplicate conflicts, and crash-window adoption', async (t) => {
  const { claudeHome, runtime } = await makeFixture(t);
  const settingsPath = join(claudeHome, 'settings.json');
  const state: State = { schema: 2, source: '', agents: ['claude'], claudeHome };

  // 1. Add, then update when nodePath changes
  const first = await applyClaudeHooks(state, { runtime, nodePath: '/usr/bin/node', log: () => {} });
  assert.equal(first.action, 'add');
  const updated = await applyClaudeHooks(state, { runtime, nodePath: '/opt/node/bin/node', log: () => {} });
  assert.equal(updated.action, 'update');
  assert.notEqual(updated.nextHash, first.nextHash);
  assert.match(await readFile(settingsPath, 'utf8'), /\/opt\/node\/bin\/node/);

  // 2. Crash-window adoption: state loses ownership while live entry matches desired
  const freshState: State = { schema: 2, source: '', agents: ['claude'], claudeHome };
  const adopted = await applyClaudeHooks(freshState, { runtime, nodePath: '/opt/node/bin/node', log: () => {} });
  assert.equal(adopted.action, 'same');
  assert.equal(adopted.nextHash, updated.nextHash);

  // 3. Locally modified owned hook -> conflict on sync and conflict (preserved) on detach
  const live = JSON.parse(await readFile(settingsPath, 'utf8'));
  live.hooks.PreToolUse[0].hooks[0].timeout = 99;
  const modifiedText = `${JSON.stringify(live, null, 2)}\n`;
  await writeFile(settingsPath, modifiedText);

  const syncConflict = await planClaudeHooks(state, { runtime, nodePath: '/opt/node/bin/node', log: () => {} });
  assert.equal(syncConflict.action, 'conflict');
  assert.equal(syncConflict.changed, false);

  const detachConflict = await removeClaudeHooks(state, { apply: true, runtime, log: () => {}, warn: () => {} });
  assert.equal(detachConflict.action, 'conflict');
  assert.equal(await readFile(settingsPath, 'utf8'), modifiedText);

  // 4. Unowned modified hook -> conflict
  const unownedState: State = { schema: 2, source: '', agents: ['claude'], claudeHome };
  const unownedConflict = await planClaudeHooks(unownedState, { runtime, nodePath: '/opt/node/bin/node', log: () => {} });
  assert.equal(unownedConflict.action, 'conflict');
  assert.equal(unownedConflict.changed, false);

  // 5. Duplicate Kitto entries -> conflict
  live.hooks.PreToolUse.push({ ...live.hooks.PreToolUse[0] });
  await writeFile(settingsPath, `${JSON.stringify(live, null, 2)}\n`);
  const dupConflict = await planClaudeHooks(state, { runtime, nodePath: '/opt/node/bin/node', log: () => {} });
  assert.equal(dupConflict.action, 'conflict');
  assert.match(dupConflict.reason ?? '', /multiple Kitto guard hook entries/);
});
