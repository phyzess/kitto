import assert from 'node:assert/strict';
import { test, type TestContext } from 'vitest';
import kitto, { checkPiContextBudget, evaluatePiToolCall } from '../integration/pi.ts';
import type { PiExtensionApi, PiSessionContext, PiToolCallEvent, PiToolCallResult } from '../types/kitto.d.ts';

function makeCtx(overrides: Partial<PiSessionContext> = {}): {
  ctx: PiSessionContext;
  notifications: Array<{ message: string; level?: string }>;
  confirmations: Array<{ title: string; message: string }>;
} {
  const notifications: Array<{ message: string; level?: string }> = [];
  const confirmations: Array<{ title: string; message: string }> = [];
  const ctx: PiSessionContext = {
    hasUI: true,
    cwd: '/work/repo',
    model: { provider: 'anthropic', id: 'claude-opus-5-5-high' },
    sessionManager: { getSessionId: () => 'pi-session-1' },
    ui: {
      notify(message, level) {
        notifications.push({ message, level });
      },
      async confirm(title, message) {
        confirmations.push({ title, message });
        return false;
      },
    },
    ...overrides,
  };
  return { ctx, notifications, confirmations };
}

test('Pi extension tool_call guard blocks same-family calls and confirms destructive shell commands', async () => {
  const handlers: Record<string, (...args: unknown[]) => unknown> = {};
  const fakePi: PiExtensionApi = {
    on(event: string, handler: (...args: never[]) => unknown) {
      handlers[event] = handler as (...args: unknown[]) => unknown;
    },
  };
  kitto(fakePi);
  assert.ok(handlers.session_start && handlers.tool_call && handlers.turn_end);

  const runTool = (event: PiToolCallEvent, ctx: PiSessionContext) =>
    handlers.tool_call(event, ctx) as Promise<PiToolCallResult | undefined>;

  // Same-family run-worker and direct agy CLI are blocked immediately without prompting
  const { ctx, confirmations } = makeCtx();
  const sameFamily = await runTool(
    {
      toolName: 'bash',
      input: { command: 'node run-worker.ts --host agy -C /repo --model claude-sonnet-5-5 "review"' },
    },
    ctx,
  );
  assert.equal(sameFamily?.block, true);
  assert.match(sameFamily?.reason ?? '', /same-family/);
  assert.equal(confirmations.length, 0);

  const sameFamilyAgy = await runTool(
    {
      toolName: 'shell',
      input: { command: 'agy -p "review" --model claude-opus-5-5-high' },
    },
    ctx,
  );
  assert.equal(sameFamilyAgy?.block, true);

  // Cross-family and safe commands pass
  assert.equal(
    await runTool(
      {
        toolName: 'bash',
        input: { command: 'node run-worker.ts --host agy -C /repo --model gemini-4-neon-high "review"' },
      },
      ctx,
    ),
    undefined,
  );
  assert.equal(await runTool({ toolName: 'bash', input: { command: 'git status -sb' } }, ctx), undefined);
  assert.equal(await runTool({ toolName: 'bash', input: { command: 'gh pr edit 1133 --add-label auto-merge' } }, ctx), undefined);
  assert.equal(
    await runTool({ toolName: 'bash', input: { command: 'gh pr merge 1133 --squash --match-head-commit abc1234' } }, ctx),
    undefined,
  );
  const bareMerge = await runTool({ toolName: 'bash', input: { command: 'gh pr merge 1133 --squash' } }, ctx);
  assert.equal(bareMerge?.block, true);
  assert.match(bareMerge?.reason ?? '', /bare `gh pr merge`/);
  const autoMerge = await runTool(
    { toolName: 'bash', input: { command: 'gh pr merge 1133 --auto --squash --match-head-commit abc1234' } },
    ctx,
  );
  assert.equal(autoMerge?.block, true);
  assert.match(autoMerge?.reason ?? '', /gh pr merge --auto/);
  const sameFamilyReviewDiff = await runTool(
    { toolName: 'bash', input: { command: 'node skills/dev-orchestration/scripts/review-diff.ts -C /repo --base main --host claude' } },
    ctx,
  );
  assert.equal(sameFamilyReviewDiff?.block, true);
  assert.match(sameFamilyReviewDiff?.reason ?? '', /same-family/);
  assert.equal(await runTool({ toolName: 'read', input: { path: '/tmp/a' } }, ctx), undefined);

  // Destructive command prompts when UI is available; denied -> blocked, approved -> allowed
  const declined = await runTool({ toolName: 'bash', input: { command: 'git push --force origin main' } }, ctx);
  assert.equal(declined?.block, true);
  assert.equal(confirmations.length, 1);

  const { ctx: approvingCtx } = makeCtx({
    ui: {
      notify() {},
      async confirm() {
        return true;
      },
    },
  });
  assert.equal(await evaluatePiToolCall({ toolName: 'bash', input: { command: 'git reset --hard HEAD~1' } }, approvingCtx), undefined);

  // Non-interactive session blocks destructive commands safely
  const { ctx: headlessCtx } = makeCtx({ hasUI: false });
  const headlessRes = await evaluatePiToolCall({ toolName: 'bash', input: { command: 'rm -rf ~' } }, headlessCtx);
  assert.equal(headlessRes?.block, true);
  assert.match(headlessRes?.reason ?? '', /non-interactive/);
});

test('Pi extension turn_end emits one-time 200K context-budget warning per session and honors KITTO_CONTEXT_REDLINE_TOKENS', (t: TestContext) => {
  const prevRedline = process.env.KITTO_CONTEXT_REDLINE_TOKENS;
  t.onTestFinished(() => {
    if (prevRedline === undefined) delete process.env.KITTO_CONTEXT_REDLINE_TOKENS;
    else process.env.KITTO_CONTEXT_REDLINE_TOKENS = prevRedline;
  });

  const warned = new Set<string>();
  const { ctx: belowCtx, notifications: belowNotes } = makeCtx({
    getContextUsage: () => ({ tokens: 150_000 }),
  });
  delete process.env.KITTO_CONTEXT_REDLINE_TOKENS;
  assert.equal(checkPiContextBudget(belowCtx, warned), undefined);
  assert.equal(belowNotes.length, 0);

  const { ctx: overCtx, notifications: overNotes } = makeCtx({
    getContextUsage: () => ({ tokens: 215_000 }),
  });
  const msg = checkPiContextBudget(overCtx, warned);
  assert.match(msg ?? '', /\[kitto:context-budget-200k\]/);
  assert.match(msg ?? '', /200K soft redline/);
  assert.equal(overNotes.length, 1);
  assert.equal(overNotes[0]?.level, 'warning');

  // Deduplicated for the same session ID
  assert.equal(checkPiContextBudget(overCtx, warned), undefined);
  assert.equal(overNotes.length, 1);

  // Custom threshold and new session ID
  process.env.KITTO_CONTEXT_REDLINE_TOKENS = '100000';
  const { ctx: customCtx, notifications: customNotes } = makeCtx({
    sessionManager: { getSessionId: () => 'pi-session-2' },
    getContextUsage: () => ({ tokens: 120_000 }),
  });
  const customMsg = checkPiContextBudget(customCtx, warned);
  assert.match(customMsg ?? '', /100K soft redline/);
  assert.equal(customNotes.length, 1);

  // Invalid override falls back to 200K default
  process.env.KITTO_CONTEXT_REDLINE_TOKENS = 'not-a-number';
  const { ctx: invalidEnvCtx } = makeCtx({
    sessionManager: { getSessionId: () => 'pi-session-3' },
    getContextUsage: () => ({ tokens: 120_000 }),
  });
  assert.equal(checkPiContextBudget(invalidEnvCtx, warned), undefined);
});
