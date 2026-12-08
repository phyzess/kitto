import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'vitest';
import { evaluatePreInvocation } from '../integration/agy-hooks/pre-invocation.ts';
import { evaluatePreToolUse } from '../integration/agy-hooks/pre-tool-use.ts';
import { AGY_GUARD_HOOK_NAME, applyAgyHooks, applyAgyHooksPlan, planAgyHooks, removeAgyHooks } from '../lib/agy-hooks.ts';
import type { State } from '../types/kitto.d.ts';

const preToolScript = fileURLToPath(new URL('../integration/agy-hooks/pre-tool-use.ts', import.meta.url));
const preInvScript = fileURLToPath(new URL('../integration/agy-hooks/pre-invocation.ts', import.meta.url));

test('PreToolUse hook blocks same-family run-worker and prompts on destructive shell commands', () => {
  const evalCmd = (CommandLine: string, modelName = 'gemini-4-neon-high') =>
    evaluatePreToolUse({ modelName, toolCall: { name: 'run_command', args: { CommandLine } } }, { env: {} });

  for (const cmd of [
    'node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo "review"',
    'git commit -m "chore" && node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo "review"',
    'node skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo --model gemini-4-hydrogen "check"',
  ]) {
    assert.equal(evalCmd(cmd).decision, 'deny', cmd);
  }
  assert.match(
    evalCmd('node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo "review"').reason ?? '',
    /same-family/,
  );

  for (const cmd of [
    'node skills/dev-orchestration/scripts/run-worker.ts --host agy --mode write -C /repo --model gemini-4-hydrogen "implement"',
    'node skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo --model claude-opus-5-5-high "check"',
    'node skills/dev-orchestration/scripts/run-worker.ts --help',
    'npm test',
    'git add skills/dev-orchestration/scripts/run-worker.ts',
    'git diff skills/dev-orchestration/scripts/run-worker.ts',
    'rg -n effort skills/dev-orchestration/scripts/run-worker.ts',
    '   ',
  ]) {
    assert.deepEqual(evalCmd(cmd), { decision: 'allow' }, cmd);
  }
  assert.deepEqual(
    evaluatePreToolUse({ modelName: 'gemini-4-neon-high', toolCall: { name: 'read_file', args: { Path: '/tmp/a' } } }, { env: {} }),
    { decision: 'allow' },
  );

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
    assert.equal(evalCmd(cmd).decision, 'force_ask', cmd);
  }

  const runCli = (input: string) => JSON.parse(spawnSync(process.execPath, [preToolScript], { input, encoding: 'utf8' }).stdout);
  assert.equal(
    runCli(
      JSON.stringify({
        modelName: 'claude-opus-5-5-high',
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'node run-worker.ts --host agy -C /repo --model claude-sonnet-5-5-high "check"' },
        },
      }),
    ).decision,
    'deny',
  );
  assert.deepEqual(
    runCli(JSON.stringify({ modelName: 'gemini-4-neon-high', toolCall: { name: 'run_command', args: { CommandLine: 'git status -sb' } } })),
    { decision: 'allow' },
  );
  assert.deepEqual(runCli('{broken'), { decision: 'allow' });
});

test('PreInvocation hook scans backwards past 64KB and deduplicates by conversationId', (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'kitto-agy-preinv-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const transcript = join(dir, 'transcript.jsonl'),
    statePath = join(dir, 'agy-hooks-state.json');

  writeFileSync(
    transcript,
    `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 40_000, cache_read_tokens: 100_000, output_tokens: 500 })}\n`,
  );
  assert.deepEqual(evaluatePreInvocation({ conversationId: 'conv-1', transcriptPath: transcript }, { statePath }), {});

  writeFileSync(
    transcript,
    `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 50_000, cache_read_tokens: 170_000, output_tokens: 500 })}\n${JSON.stringify({ type: 'GENERIC', content: 'x'.repeat(90_000) })}\n`,
  );
  const warned = evaluatePreInvocation({ conversationId: 'conv-1', transcriptPath: transcript }, { statePath });
  assert.match(warned.injectSteps?.[0]?.systemMessage.systemMessage ?? '', /\[kitto:context-budget-200k\]/);
  assert.deepEqual(evaluatePreInvocation({ conversationId: 'conv-1', transcriptPath: transcript }, { statePath }), {});
  assert.equal(evaluatePreInvocation({ conversationId: 'conv-2', transcriptPath: transcript }, { statePath }).injectSteps?.length, 1);

  const cli = spawnSync(process.execPath, [preInvScript], {
    input: JSON.stringify({ conversationId: 'conv-cli', transcriptPath: transcript }),
    env: { ...process.env, KITTO_HOME: dir },
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(cli.stdout).injectSteps.length, 1);
  assert.deepEqual(JSON.parse(spawnSync(process.execPath, [preInvScript], { input: '{broken', encoding: 'utf8' }).stdout), {});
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
  let saved = 0;
  const save = async () => {
    saved += 1;
  };
  const preview = await planAgyHooks(state, { home: dir, runtime: '/opt/kitto', nodePath: '/usr/bin/node', log: () => {} });
  assert.deepEqual([preview.action, preview.changed], ['add', true]);
  assert.deepEqual(await applyAgyHooksPlan(state, preview, { save, log: () => {} }), preview);
  assert.equal(saved, 1);
  const written = JSON.parse(readFileSync(hooksPath, 'utf8')) as Record<string, unknown>;
  assert.ok(written['user-lint'] && written[AGY_GUARD_HOOK_NAME]);

  assert.equal((await planAgyHooks(state, { home: dir, runtime: '/opt/kitto', nodePath: '/usr/bin/node', log: () => {} })).action, 'same');

  const stalePlan = await planAgyHooks(state, { home: dir, runtime: '/opt/kitto-v2', nodePath: '/usr/bin/node', log: () => {} });
  writeFileSync(hooksPath, JSON.stringify({ ...written, 'external-edit': { Stop: [] } }, null, 2));
  await assert.rejects(() => applyAgyHooksPlan(state, stalePlan, { log: () => {} }), /changed during sync/);

  writeFileSync(hooksPath, preview.afterText ?? '');
  assert.equal(
    (await applyAgyHooks(state, { home: dir, runtime: '/opt/kitto-v2', nodePath: '/usr/bin/node', save, log: () => {} })).action,
    'update',
  );

  const previewRemove = await removeAgyHooks(state, { apply: false, home: dir, log: () => {} });
  assert.equal(previewRemove.action, 'remove');
  assert.deepEqual(await removeAgyHooks(state, { apply: true, home: dir, plan: previewRemove, save, log: () => {} }), previewRemove);
  const afterRemove = JSON.parse(readFileSync(hooksPath, 'utf8')) as Record<string, unknown>;
  assert.ok(afterRemove['user-lint'] && afterRemove[AGY_GUARD_HOOK_NAME] === undefined);

  writeFileSync(hooksPath, JSON.stringify({ [AGY_GUARD_HOOK_NAME]: { PreToolUse: [] } }, null, 2));
  assert.equal(
    (await applyAgyHooks(state, { home: dir, runtime: '/opt/kitto-v2', nodePath: '/usr/bin/node', log: () => {}, warn: () => {} })).action,
    'conflict',
  );
});
