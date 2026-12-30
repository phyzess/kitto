export function normalizeFamily(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === 'google' || lower.includes('gemini') || lower.startsWith('google/')) return 'google';
  if (lower === 'anthropic' || lower.includes('claude') || lower.startsWith('anthropic/') || /\b(?:opus|sonnet|haiku)\b/u.test(lower)) {
    return 'anthropic';
  }
  if (lower === 'openai' || lower.includes('gpt') || lower.includes('codex') || lower.startsWith('openai/') || /\bo[134]\b/u.test(lower)) {
    return 'openai';
  }
  if (lower === 'deepseek' || lower.includes('deepseek')) return 'deepseek';
  if (lower === 'xai' || lower.includes('grok') || lower.startsWith('xai/')) return 'xai';
  return undefined;
}

export function defaultHostFamily(host: string | undefined, callerFamily: string | undefined): string | undefined {
  if (host === 'claude') return 'anthropic';
  if (host === 'codex') return 'openai';
  if (host === 'agy') return callerFamily;
  return undefined;
}

export function resolveCallerFamily(
  options: { callerFamily?: string; callerModel?: string },
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return (
    normalizeFamily(options.callerFamily) ??
    normalizeFamily(options.callerModel) ??
    normalizeFamily(env.KITTO_CALLER_FAMILY) ??
    normalizeFamily(env.KITTO_CALLER_MODEL) ??
    normalizeFamily(env.AGY_MODEL) ??
    normalizeFamily(env.CLAUDE_MODEL) ??
    normalizeFamily(env.CODEX_MODEL) ??
    normalizeFamily(env.DSH_MODEL) ??
    normalizeFamily(env.PI_MODEL)
  );
}

export function checkSameFamilyReview(params: {
  host: string;
  model?: string;
  callerFamily?: string;
  callerModel?: string;
  toolLabel: string;
  env?: NodeJS.ProcessEnv;
}): string | null {
  const callerFamily = resolveCallerFamily(
    { callerFamily: params.callerFamily, callerModel: params.callerModel },
    params.env ?? process.env,
  );
  if (!callerFamily) return null;
  const targetFamily = normalizeFamily(params.model) ?? defaultHostFamily(params.host, callerFamily);
  if (targetFamily && targetFamily === callerFamily) {
    return `blocked same-family read-only ${params.toolLabel} (--host ${params.host}${params.model ? ` --model ${params.model}` : ''}, family: ${callerFamily}). Use an explicit cross-family --model or --host.`;
  }
  return null;
}
