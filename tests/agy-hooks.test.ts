import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { evaluatePreInvocation } from '../integration/agy-hooks/pre-invocation.ts';
import { evaluatePreToolUse } from '../integration/agy-hooks/pre-tool-use.ts';
import { AGY_GUARD_HOOK_NAME, applyAgyHooks, applyAgyHooksPlan, planAgyHooks, removeAgyHooks } from '../lib/agy-hooks.ts';
import type { State } from '../types/kitto.d.ts';

const preToolScript = fileURLToPath(new URL('../integration/agy-hooks/pre-tool-use.ts', import.meta.url));
const preInvScript = fileURLToPath(new URL('../integration/agy-hooks/pre-invocation.ts', import.meta.url));

test('PreToolUse hook blocks same-family agy-consult/run-worker and prompts on destructive shell commands including wrappers and multiline', () => {
  const blockedDefault = evaluatePreToolUse(
    {
      modelName: 'gemini-4-neon-high',
      toolCall: { name: 'run_command', args: { CommandLine: 'node ~/.agents/skills/agy-consult/scripts/agy-ask.ts "review"' } },
    },
    { env: {} },
  );
  assert.equal(blockedDefault.decision, 'deny');
  assert.match(blockedDefault.reason ?? '', /same-family/);

  const chainedFlags = evaluatePreToolUse(
    {
      modelName: 'gemini-4-neon-high',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'git commit -m "chore" && node ~/.agents/skills/agy-consult/scripts/agy-ask.ts "review"' },
      },
    },
    { env: {} },
  );
  assert.equal(chainedFlags.decision, 'deny');

  const inlineEnvBlocked = evaluatePreToolUse(
    {
      modelName: 'claude-opus-5-5-high',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'AGY_ASK_MODEL=claude-sonnet-5-5-high node agy-ask.ts "review"' },
      },
    },
    { env: {} },
  );
  assert.equal(inlineEnvBlocked.decision, 'deny');

  const processEnvBlocked = evaluatePreToolUse(
    {
      modelName: 'claude-opus-5-5-high',
      toolCall: { name: 'run_command', args: { CommandLine: 'node agy-ask.ts "review"' } },
    },
    { env: { AGY_ASK_MODEL: 'claude-sonnet-5-5' } },
  );
  assert.equal(processEnvBlocked.decision, 'deny');

  const runWorkerSameFamily = evaluatePreToolUse(
    {
      modelName: 'gemini-4-neon-high',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'node skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo --model gemini-4-hydrogen "check"' },
      },
    },
    { env: {} },
  );
  assert.equal(runWorkerSameFamily.decision, 'deny');

  const runWorkerWriteSameFamily = evaluatePreToolUse(
    {
      modelName: 'gemini-4-neon-high',
      toolCall: {
        name: 'run_command',
        args: {
          CommandLine:
            'node skills/dev-orchestration/scripts/run-worker.ts --host agy --mode write -C /repo --model gemini-4-hydrogen "implement"',
        },
      },
    },
    { env: {} },
  );
  assert.deepEqual(runWorkerWriteSameFamily, { decision: 'allow' });

  const runWorkerCrossFamily = evaluatePreToolUse(
    {
      modelName: 'gemini-4-neon-high',
      toolCall: {
        name: 'run_command',
        args: {
          CommandLine: 'node skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo --model claude-opus-5-5-high "check"',
        },
      },
    },
    { env: {} },
  );
  assert.deepEqual(runWorkerCrossFamily, { decision: 'allow' });

  const allowedCrossFamily = evaluatePreToolUse(
    {
      modelName: 'gemini-4-neon-high',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'node ~/.agents/skills/agy-consult/scripts/agy-ask.ts -m claude-opus-5-5-high "review"' },
      },
    },
    { env: {} },
  );
  assert.deepEqual(allowedCrossFamily, { decision: 'allow' });

  const allowedSelftest = evaluatePreToolUse(
    {
      modelName: 'gemini-4-neon-high',
      toolCall: { name: 'run_command', args: { CommandLine: 'node agy-ask.ts --selftest' } },
    },
    { env: {} },
  );
  assert.deepEqual(allowedSelftest, { decision: 'allow' });

  for (const cmd of [
    'git push --force origin main',
    'echo ok\ngit push -f origin main',
    'sudo git -C /repo push origin +main',
    'env FOO=1 git reset --hard HEAD~1',
    'command git clean -fd',
    '$(rm -r -f "$HOME")',
    'rm --recursive --force ${HOME}',
    'rm -rf ~',
  ]) {
    const decision = evaluatePreToolUse(
      {
        modelName: 'gemini-4-neon-high',
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      },
      { env: {} },
    );
    assert.equal(decision.decision, 'force_ask', cmd);
  }

  const safeCmd = evaluatePreToolUse(
    {
      modelName: 'gemini-4-neon-high',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
    },
    { env: {} },
  );
  assert.deepEqual(safeCmd, { decision: 'allow' });

  for (const cmd of [
    'git add skills/agy-consult/scripts/agy-ask.ts',
    'git diff skills/agy-consult/scripts/agy-ask.ts',
    'rg -n effort skills/dev-orchestration/scripts/run-worker.ts',
  ]) {
    assert.deepEqual(
      evaluatePreToolUse({ modelName: 'gemini-4-neon-high', toolCall: { name: 'run_command', args: { CommandLine: cmd } } }, { env: {} }),
      { decision: 'allow' },
      cmd,
    );
  }

  assert.deepEqual(
    evaluatePreToolUse({ modelName: 'gemini-4-neon-high', toolCall: { name: 'read_file', args: { Path: '/tmp/a' } } }, { env: {} }),
    { decision: 'allow' },
  );
  assert.deepEqual(
    evaluatePreToolUse({ modelName: 'gemini-4-neon-high', toolCall: { name: 'run_command', args: { CommandLine: '   ' } } }, { env: {} }),
    { decision: 'allow' },
  );

  const cli = spawnSync(process.execPath, [preToolScript], {
    input: JSON.stringify({
      modelName: 'claude-opus-5-5-high',
      toolCall: { name: 'run_command', args: { CommandLine: 'node agy-ask.ts -m claude-sonnet-5-5-high "check"' } },
    }),
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).decision, 'deny');

  const cliAllow = spawnSync(process.execPath, [preToolScript], {
    input: JSON.stringify({
      modelName: 'gemini-4-neon-high',
      toolCall: { name: 'run_command', args: { CommandLine: 'git status -sb' } },
    }),
    encoding: 'utf8',
  });
  assert.equal(cliAllow.status, 0, cliAllow.stderr);
  assert.deepEqual(JSON.parse(cliAllow.stdout), { decision: 'allow' });

  const badJson = spawnSync(process.execPath, [preToolScript], { input: '{broken', encoding: 'utf8' });
  assert.equal(badJson.status, 0, badJson.stderr);
  assert.deepEqual(JSON.parse(badJson.stdout), { decision: 'allow' });
});

test('PreInvocation hook scans backwards past 64KB trailing tool output and deduplicates via state file by conversationId', (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'kitto-agy-preinv-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const transcript = join(dir, 'transcript.jsonl');
  const statePath = join(dir, 'agy-hooks-state.json');

  writeFileSync(
    transcript,
    `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 40_000, cache_read_tokens: 100_000, output_tokens: 500 })}\n`,
  );
  assert.deepEqual(evaluatePreInvocation({ conversationId: 'conv-1', transcriptPath: transcript }, { statePath }), {});

  const bigToolOutput = JSON.stringify({ type: 'GENERIC', content: 'x'.repeat(90_000) });
  writeFileSync(
    transcript,
    [
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 50_000, cache_read_tokens: 170_000, output_tokens: 500 }),
      bigToolOutput,
    ].join('\n') + '\n',
  );
  const warned = evaluatePreInvocation({ conversationId: 'conv-1', transcriptPath: transcript }, { statePath });
  assert.equal(warned.injectSteps?.length, 1);
  assert.match(warned.injectSteps?.[0]?.systemMessage.systemMessage ?? '', /\[kitto:context-budget-200k\]/);

  assert.deepEqual(evaluatePreInvocation({ conversationId: 'conv-1', transcriptPath: transcript }, { statePath }), {});

  const otherConv = evaluatePreInvocation({ conversationId: 'conv-2', transcriptPath: transcript }, { statePath });
  assert.equal(otherConv.injectSteps?.length, 1);

  const cli = spawnSync(process.execPath, [preInvScript], {
    input: JSON.stringify({ conversationId: 'conv-cli', transcriptPath: transcript }),
    env: { ...process.env, KITTO_HOME: dir },
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).injectSteps.length, 1);

  const badJson = spawnSync(process.execPath, [preInvScript], { input: '{broken', encoding: 'utf8' });
  assert.equal(badJson.status, 0, badJson.stderr);
  assert.deepEqual(JSON.parse(badJson.stdout), {});
});

test('planAgyHooks and applyAgyHooksPlan share one R1 plan, preserve user hooks, and reject mid-flight edits', async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'kitto-agy-hooks-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const hooksPath = join(dir, 'hooks.json');
  writeFileSync(
    hooksPath,
    JSON.stringify({ 'user-lint': { PostToolUse: [{ matcher: 'edit_file', hooks: [{ command: './lint.sh' }] }] } }, null, 2),
  );

  const state: State = { schema: 2, source: dir, agents: ['agy'], agyHome: dir };
  const preview = await planAgyHooks(state, { home: dir, runtime: '/opt/kitto', nodePath: '/usr/bin/node', log: () => {} });
  assert.equal(preview.action, 'add');
  assert.equal(preview.changed, true);

  let saved = 0;
  const applied = await applyAgyHooksPlan(state, preview, {
    save: async () => {
      saved += 1;
    },
    log: () => {},
  });
  assert.deepEqual(applied, preview);
  assert.equal(saved, 1);
  const written = JSON.parse(readFileSync(hooksPath, 'utf8')) as Record<string, unknown>;
  assert.ok(written['user-lint']);
  assert.ok(written[AGY_GUARD_HOOK_NAME]);

  const same = await planAgyHooks(state, { home: dir, runtime: '/opt/kitto', nodePath: '/usr/bin/node', log: () => {} });
  assert.equal(same.action, 'same');
  assert.equal(same.changed, false);

  const stalePlan = await planAgyHooks(state, { home: dir, runtime: '/opt/kitto-v2', nodePath: '/usr/bin/node', log: () => {} });
  assert.equal(stalePlan.action, 'update');
  writeFileSync(hooksPath, JSON.stringify({ ...written, 'external-edit': { Stop: [] } }, null, 2));
  await assert.rejects(() => applyAgyHooksPlan(state, stalePlan, { log: () => {} }), /changed during sync/);

  writeFileSync(hooksPath, preview.afterText ?? '');
  const updated = await applyAgyHooks(state, {
    home: dir,
    runtime: '/opt/kitto-v2',
    nodePath: '/usr/bin/node',
    save: async () => {
      saved += 1;
    },
    log: () => {},
  });
  assert.equal(updated.action, 'update');
  assert.equal(saved, 2);

  const previewRemove = await removeAgyHooks(state, { apply: false, home: dir, log: () => {} });
  assert.equal(previewRemove.action, 'remove');
  assert.ok(JSON.parse(readFileSync(hooksPath, 'utf8'))[AGY_GUARD_HOOK_NAME]);

  const removed = await removeAgyHooks(state, {
    apply: true,
    home: dir,
    plan: previewRemove,
    save: async () => {
      saved += 1;
    },
    log: () => {},
  });
  assert.deepEqual(removed, previewRemove);
  const afterRemove = JSON.parse(readFileSync(hooksPath, 'utf8')) as Record<string, unknown>;
  assert.ok(afterRemove['user-lint']);
  assert.equal(afterRemove[AGY_GUARD_HOOK_NAME], undefined);

  writeFileSync(hooksPath, JSON.stringify({ [AGY_GUARD_HOOK_NAME]: { PreToolUse: [] } }, null, 2));
  const conflict = await applyAgyHooks(state, {
    home: dir,
    runtime: '/opt/kitto-v2',
    nodePath: '/usr/bin/node',
    log: () => {},
    warn: () => {},
  });
  assert.equal(conflict.action, 'conflict');
  assert.deepEqual(JSON.parse(readFileSync(hooksPath, 'utf8'))[AGY_GUARD_HOOK_NAME], { PreToolUse: [] });
});
