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
    'node skills/dev-orchestration/scripts/run-worker.ts --host pi -C /repo --model google/gemini-4-neon-high "check"',
    'node skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host agy',
    'node skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host pi --model google/gemini-4-neon',
    'agy -p "review this diff" --mode plan',
    'agy --print "review this diff" --model gemini-4-neon-high',
    '/usr/local/bin/agy -p "audit" -m gemini-4-carbon',
  ]) {
    assert.equal(evalCmd(cmd).decision, 'deny', cmd);
  }
  // Anthropic-family sessions also block same-family run-worker (--host claude/agy/pi), review-diff, and claude -p
  for (const cmd of [
    'node skills/dev-orchestration/scripts/run-worker.ts --host claude -C /repo "review"',
    'node skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo "review"',
    'node skills/dev-orchestration/scripts/run-worker.ts --host pi -C /repo --model anthropic/claude-opus-5-5 "review"',
    'node skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host claude',
    'node skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host agy --model claude-sonnet-5-5',
    'claude -p "review this diff"',
    '/usr/local/bin/claude --print "review this diff" --model claude-opus-5-5-high',
  ]) {
    assert.equal(evalCmd(cmd, 'claude-opus-5-5-high').decision, 'deny', cmd);
  }
  // Cross-family from Anthropic session is allowed, and review-diff --dry-run / write mode are allowed
  for (const cmd of [
    'node skills/dev-orchestration/scripts/run-worker.ts --host claude --mode write -C /repo "fix"',
    'node skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo --model gemini-4-neon-high "review"',
    'node skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host agy --model gemini-4-neon-high',
    'node skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host claude --dry-run',
    'claude -p "apply fix" --permission-mode acceptEdits',
  ]) {
    assert.deepEqual(evalCmd(cmd, 'claude-opus-5-5-high'), { decision: 'allow' }, cmd);
  }
  assert.match(
    evalCmd('node ~/.agents/skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo "review"').reason ?? '',
    /same-family/,
  );

  for (const cmd of [
    'node skills/dev-orchestration/scripts/run-worker.ts --host agy --mode write -C /repo --model gemini-4-hydrogen "implement"',
    'node skills/dev-orchestration/scripts/run-worker.ts --host agy -C /repo --model claude-opus-5-5-high "check"',
    'node skills/dev-orchestration/scripts/run-worker.ts --help',
    'agy -p "review this diff" --model claude-opus-5-5-high',
    'agy -p "edit files" --mode accept-edits',
    'agy -p "/usage" --mode plan --output-format json',
    'agy usage --json',
    'agy models',
    'agy --help',
    'npm test',
    'git add skills/dev-orchestration/scripts/run-worker.ts',
    'git diff skills/dev-orchestration/scripts/run-worker.ts',
    'rg -n effort skills/dev-orchestration/scripts/run-worker.ts',
    'gh pr edit 1133 --add-label auto-merge',
    'gh pr merge --help',
    'gh pr merge 1133 -h',
    'gh pr merge 1133 --squash --delete-branch --match-head-commit abc1234',
    'gh pr merge 1133 --match-head-commit="$HEAD_SHA" --squash',
    'gh pr view merge',
    'gh pr checkout merge',
    'echo "gh pr merge 1133"',
    '   ',
  ]) {
    assert.deepEqual(evalCmd(cmd), { decision: 'allow' }, cmd);
  }
  assert.deepEqual(
    evaluatePreToolUse({ modelName: 'gemini-4-neon-high', toolCall: { name: 'read_file', args: { Path: '/tmp/a' } } }, { env: {} }),
    { decision: 'allow' },
  );

  for (const cmd of [
    'gh pr merge 1133',
    'gh pr merge 1133 --squash --delete-branch',
    'gh pr merge 1133 --auto --squash',
    'gh pr merge 1133 --auto --squash --match-head-commit abc1234',
    'gh pr merge 1133 --match-head-commit abc1234 --auto',
    'gh pr merge 1133 --auto=true --match-head-commit abc1234',
    'gh pr -R owner/repo merge 1133 --squash',
    'gh pr --repo=owner/repo merge 1133',
    'env GH_TOKEN=test /usr/bin/gh pr merge 1133',
    'git status && gh pr merge 1133 --squash',
    'gh pr merge 1133 --match-head-commit',
    'gh pr merge 1133 --match-head-commit --squash',
    'gh pr merge 1133 -- --match-head-commit abc1234',
  ]) {
    const res = evalCmd(cmd, '');
    assert.equal(res.decision, 'deny', cmd);
    assert.match(res.reason ?? '', /auto-merge.*--match-head-commit|bare `gh pr merge`|gh pr merge --auto/);
  }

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

test('PreInvocation hook extracts cwd/workspacePaths from real agy hook payload, falls back cleanly, and honors KITTO_CONTEXT_REDLINE_TOKENS', (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'kitto-agy-preinv-opts-'));
  const previousRedline = process.env.KITTO_CONTEXT_REDLINE_TOKENS;
  t.onTestFinished(() => {
    if (previousRedline === undefined) delete process.env.KITTO_CONTEXT_REDLINE_TOKENS;
    else process.env.KITTO_CONTEXT_REDLINE_TOKENS = previousRedline;
    rmSync(dir, { recursive: true, force: true });
  });

  const statePath = join(dir, 'agy-hooks-state.json');

  // Real agy transcript.jsonl row shapes (no cwd or Active Workspaces rows on disk).
  const realTranscript = join(dir, 'transcript.jsonl');
  writeFileSync(
    realTranscript,
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-09T01:09:10Z',
        content: '<USER_REQUEST>\nFix hooks\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T01:09:11Z',
        model: 'gemini-4-neon-high',
        input_tokens: 60_000,
        cache_read_tokens: 160_000,
        output_tokens: 641,
        tool_calls: [],
      }),
    ].join('\n') + '\n',
  );

  // 1. Documented PreInvocation payload `cwd` is shell-quoted into --dir
  const workspacePath = "/tmp/my workspace/it's-repo";
  delete process.env.KITTO_CONTEXT_REDLINE_TOKENS;
  const cwdMsg =
    evaluatePreInvocation(
      {
        conversationId: 'conv-cwd',
        transcriptPath: realTranscript,
        cwd: workspacePath,
        workspacePaths: ['/home/projects/fallback'],
      },
      { statePath },
    ).injectSteps?.[0]?.systemMessage.systemMessage ?? '';
  assert.match(cwdMsg, /\[kitto:context-budget-200k\]/);
  assert.ok(
    cwdMsg.includes(`handoff.ts --dir '/tmp/my workspace/it'\\''s-repo' --vault`),
    `expected shell-quoted --dir from payload.cwd, got: ${cwdMsg}`,
  );

  // 2. Falls back to first valid `workspacePaths` entry when `cwd` is absent or contains control chars
  const wsPathsMsg =
    evaluatePreInvocation(
      {
        conversationId: 'conv-wspaths',
        transcriptPath: realTranscript,
        cwd: '/bad/path\nwith-newline',
        workspacePaths: ['  ', '/bad\0null', '/home/projects/kitto'],
      },
      { statePath },
    ).injectSteps?.[0]?.systemMessage.systemMessage ?? '';
  assert.ok(
    wsPathsMsg.includes("handoff.ts --dir '/home/projects/kitto' --vault"),
    `expected --dir from payload.workspacePaths, got: ${wsPathsMsg}`,
  );

  // 3. Fallback when both `cwd` and `workspacePaths` are absent from payload
  const fallbackMsg =
    evaluatePreInvocation({ conversationId: 'conv-fallback', transcriptPath: realTranscript }, { statePath }).injectSteps?.[0]
      ?.systemMessage.systemMessage ?? '';
  assert.ok(fallbackMsg.includes('handoff.ts --vault'), `expected generic handoff.ts --vault, got: ${fallbackMsg}`);
  assert.equal(fallbackMsg.includes('--dir'), false, `did not expect --dir in fallback message: ${fallbackMsg}`);

  // 4. KITTO_CONTEXT_REDLINE_TOKENS positive integer override, exact threshold formatting, and invalid-value fallback
  const midTokens = join(dir, 'mid-tokens.jsonl');
  writeFileSync(
    midTokens,
    `${JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-09T01:09:11Z',
      model: 'gemini-4-neon-high',
      input_tokens: 30_000,
      cache_read_tokens: 90_000,
      output_tokens: 200,
    })}\n`,
  );

  process.env.KITTO_CONTEXT_REDLINE_TOKENS = '100000';
  const lowThreshold = evaluatePreInvocation({ conversationId: 'conv-low', transcriptPath: midTokens }, { statePath });
  assert.match(lowThreshold.injectSteps?.[0]?.systemMessage.systemMessage ?? '', /100K soft redline/);

  process.env.KITTO_CONTEXT_REDLINE_TOKENS = '1500';
  const halfKThreshold = evaluatePreInvocation({ conversationId: 'conv-1500', transcriptPath: midTokens }, { statePath });
  assert.match(halfKThreshold.injectSteps?.[0]?.systemMessage.systemMessage ?? '', /1\.5K soft redline/);

  process.env.KITTO_CONTEXT_REDLINE_TOKENS = '1250';
  const exactThreshold = evaluatePreInvocation({ conversationId: 'conv-1250', transcriptPath: midTokens }, { statePath });
  assert.match(exactThreshold.injectSteps?.[0]?.systemMessage.systemMessage ?? '', /1250 soft redline/);

  process.env.KITTO_CONTEXT_REDLINE_TOKENS = '300000';
  assert.deepEqual(evaluatePreInvocation({ conversationId: 'conv-high', transcriptPath: realTranscript }, { statePath }), {});

  for (const bad of ['0', '-5000', 'abc', '100.5', '', '  ', '100k']) {
    process.env.KITTO_CONTEXT_REDLINE_TOKENS = bad;
    assert.deepEqual(
      evaluatePreInvocation({ conversationId: `conv-bad-below-${bad}`, transcriptPath: midTokens }, { statePath }),
      {},
      `invalid override ${JSON.stringify(bad)} should keep 200K default`,
    );
  }
  process.env.KITTO_CONTEXT_REDLINE_TOKENS = '-1';
  const defaultFallback = evaluatePreInvocation({ conversationId: 'conv-bad-above', transcriptPath: realTranscript }, { statePath });
  assert.match(defaultFallback.injectSteps?.[0]?.systemMessage.systemMessage ?? '', /200K soft redline/);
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
