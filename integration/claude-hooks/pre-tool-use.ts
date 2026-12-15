import { fileURLToPath } from 'node:url';
import { sameLocation } from '../../lib/paths.ts';
import { evaluatePreToolUse } from '../agy-hooks/pre-tool-use.ts';

export interface ClaudePreToolUseInput {
  tool_name?: unknown;
  tool_input?: Record<string, unknown>;
  model?: unknown;
}

export interface ClaudeHookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'deny' | 'ask';
    permissionDecisionReason: string;
  };
}

export function evaluateClaudePreToolUse(payload: ClaudePreToolUseInput): ClaudeHookOutput | null {
  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  if (toolName !== 'Bash') return null;
  const command = typeof payload.tool_input?.command === 'string' ? payload.tool_input.command : '';
  if (!command.trim()) return null;

  const modelName = typeof payload.model === 'string' && payload.model.trim() ? payload.model : 'claude';
  const result = evaluatePreToolUse({
    modelName,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: command },
    },
  });

  if (result.decision === 'allow') return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: result.decision === 'deny' ? 'deny' : 'ask',
      permissionDecisionReason: result.reason || 'Kitto guard blocked or requested confirmation for this command.',
    },
  };
}

async function runCli(): Promise<void> {
  process.stdin.setEncoding('utf8');
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let payload: ClaudePreToolUseInput = {};
  if (raw.trim()) {
    try {
      payload = JSON.parse(raw) as ClaudePreToolUseInput;
    } catch {
      return;
    }
  }
  const output = evaluateClaudePreToolUse(payload);
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (process.argv[1] && sameLocation(process.argv[1], fileURLToPath(import.meta.url))) {
  await runCli();
}
