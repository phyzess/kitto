import { kittoHome } from '../lib/kitto-home.ts';
import { updateNotice } from '../lib/update-notice.ts';
import type { PiExtensionApi, PiSessionContext, PiToolCallEvent, PiToolCallResult } from '../types/kitto.d.ts';
import { evaluatePreToolUse } from './agy-hooks/pre-tool-use.ts';

const DEFAULT_CONTEXT_REDLINE_TOKENS = 200_000;
const CONTEXT_BUDGET_MARKER = '[kitto:context-budget-200k]';

function piModelName(model: unknown): string {
  if (typeof model === 'string') return model;
  if (model && typeof model === 'object') {
    const rec = model as Record<string, unknown>;
    const provider = typeof rec.provider === 'string' ? rec.provider : '';
    const id = typeof rec.id === 'string' ? rec.id : typeof rec.name === 'string' ? rec.name : '';
    if (provider && id) return `${provider}/${id}`;
    return id || provider;
  }
  return '';
}

function resolveRedlineTokens(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.KITTO_CONTEXT_REDLINE_TOKENS;
  if (typeof raw !== 'string') return DEFAULT_CONTEXT_REDLINE_TOKENS;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return DEFAULT_CONTEXT_REDLINE_TOKENS;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_CONTEXT_REDLINE_TOKENS;
}

function formatTokenThreshold(tokens: number): string {
  if (tokens >= 1_000) {
    if (tokens % 1_000 === 0) return `${tokens / 1_000}K`;
    if (tokens % 100 === 0) return `${(tokens / 1_000).toFixed(1)}K`;
  }
  return `${tokens}`;
}

export async function evaluatePiToolCall(event: PiToolCallEvent, ctx: PiSessionContext): Promise<PiToolCallResult | undefined> {
  const toolName = typeof event.toolName === 'string' ? event.toolName.toLowerCase() : '';
  if (toolName !== 'bash' && toolName !== 'shell') return undefined;
  const command = typeof event.input?.command === 'string' ? event.input.command : '';
  if (!command.trim()) return undefined;

  const decision = evaluatePreToolUse({
    modelName: piModelName(ctx.model),
    toolCall: {
      name: 'run_command',
      args: { CommandLine: command },
    },
  });

  if (decision.decision === 'allow') return undefined;
  if (decision.decision === 'deny') {
    return {
      block: true,
      reason: decision.reason ?? 'Blocked by Kitto policy guard.',
    };
  }

  const reason = decision.reason ?? 'Kitto guard: destructive command requires explicit user confirmation.';
  if (ctx.hasUI && typeof ctx.ui?.confirm === 'function') {
    const approved = await ctx.ui.confirm('Kitto guard', `${reason}\n\n${command}`);
    return approved ? undefined : { block: true, reason };
  }
  return {
    block: true,
    reason: `${reason} (non-interactive session cannot prompt for confirmation)`,
  };
}

export function checkPiContextBudget(
  ctx: PiSessionContext,
  warnedSessions: Set<string>,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const usage = ctx.getContextUsage?.();
  const tokens = typeof usage?.tokens === 'number' && Number.isFinite(usage.tokens) ? usage.tokens : null;
  if (tokens === null) return undefined;
  const redline = resolveRedlineTokens(env);
  if (tokens < redline) return undefined;

  const sessionKey = ctx.sessionManager?.getSessionId?.() || ctx.cwd || 'default';
  if (warnedSessions.has(sessionKey)) return undefined;
  warnedSessions.add(sessionKey);

  const approxK = Math.round(tokens / 1_000);
  const redlineLabel = formatTokenThreshold(redline);
  const message = `${CONTEXT_BUDGET_MARKER} Prompt context reached ~${approxK}K tokens (${redlineLabel} soft redline). Wrap up the current step, write a handoff, and run /compact or start a fresh session.`;
  if (ctx.hasUI && typeof ctx.ui?.notify === 'function') {
    ctx.ui.notify(message, 'warning');
  }
  return message;
}

export default function kitto(pi: PiExtensionApi): void {
  const warnedSessions = new Set<string>();

  pi.on('session_start', (_event: unknown, ctx: PiSessionContext) => {
    if (!ctx.hasUI || process.env.KITTO_UPDATE_CHECK === '0') return;
    void updateNotice(kittoHome())
      .then((notice: string | undefined) => {
        if (notice) ctx.ui.notify(notice, 'info');
      })
      .catch(() => {});
  });

  pi.on('tool_call', async (event: PiToolCallEvent, ctx: PiSessionContext) => evaluatePiToolCall(event, ctx));

  pi.on('turn_end', (_event: unknown, ctx: PiSessionContext) => {
    checkPiContextBudget(ctx, warnedSessions);
  });
}
