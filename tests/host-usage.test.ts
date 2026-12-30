import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';

const script = fileURLToPath(new URL('../skills/context-budget/scripts/host-usage.ts', import.meta.url));

test('host-usage aggregates Pi actual, Claude allocated, Codex deduplicated/forked estimated costs, and unpriced models', (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-host-usage-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const realHome = join(base, 'real-home');
  const home = join(base, 'linked-home');
  mkdirSync(join(realHome, '.pi/agent/sessions/proj'), { recursive: true });
  mkdirSync(join(realHome, '.claude/projects/proj'), { recursive: true });
  mkdirSync(join(realHome, '.codex/sessions'), { recursive: true });
  mkdirSync(join(realHome, '.codex/archived_sessions'), { recursive: true });
  mkdirSync(join(realHome, '.gemini/antigravity-cli/brain/agy-sess-1/.system_generated/logs'), { recursive: true });
  mkdirSync(join(realHome, '.gemini/antigravity-cli/brain/agy-no-cwd/.system_generated/logs'), { recursive: true });
  symlinkSync(realHome, home, 'dir');

  const nowIso = new Date().toISOString();

  const piFile = join(realHome, '.pi/agent/sessions/proj/pi-1.jsonl');
  writeFileSync(
    piFile,
    [
      JSON.stringify({ type: 'session', id: 'pi-sess-1', cwd: '/work/app', timestamp: nowIso }),
      JSON.stringify({
        type: 'message',
        timestamp: nowIso,
        message: {
          role: 'assistant',
          model: 'deepseek/deepseek-flash',
          usage: { input: 1000, cacheRead: 9000, cacheWrite: 0, output: 500, cost: { total: 0.125 } },
        },
      }),
    ].join('\n') + '\n',
  );

  const claudeFile = join(realHome, '.claude/projects/proj/claude-1.jsonl');
  writeFileSync(
    claudeFile,
    [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-sess-1',
        cwd: '/work/app',
        timestamp: nowIso,
        message: {
          model: 'claude-sonnet-5-5',
          usage: { input_tokens: 2000, cache_read_input_tokens: 8000, cache_creation_input_tokens: 0, output_tokens: 1000 },
        },
      }),
      JSON.stringify({ type: 'cost-state', sessionId: 'claude-sess-1', timestamp: nowIso, totalCostUSD: 0.25 }),
    ].join('\n') + '\n',
  );

  const codexLive = join(realHome, '.codex/sessions/rollout-1.jsonl');
  const codexArchived = join(realHome, '.codex/archived_sessions/rollout-1.jsonl');
  const codexRows =
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: nowIso,
        payload: { id: 'codex-sess-1', cwd: '/work/app', forked_from_id: 'parent-1' },
      }),
      JSON.stringify({ type: 'turn_context', timestamp: nowIso, payload: { cwd: '/work/app', model: 'gpt-6.2-sol' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1_500_000, cached_input_tokens: 1_000_000, output_tokens: 100_000 },
            last_token_usage: { input_tokens: 500_000, cached_input_tokens: 400_000, output_tokens: 50_000 },
          },
        },
      }),
      JSON.stringify({
        type: 'token_usage_record',
        timestamp: nowIso,
        payload: { usage: { input_tokens: 500_000, cached_input_tokens: 400_000, output_tokens: 50_000 } },
      }),
    ].join('\n') + '\n';
  writeFileSync(codexArchived, codexRows);
  writeFileSync(codexLive, codexRows);
  const later = new Date(Date.now() + 1_000);
  utimesSync(codexLive, later, later);

  const unpricedCodex = join(realHome, '.codex/sessions/rollout-unpriced.jsonl');
  writeFileSync(
    unpricedCodex,
    [
      JSON.stringify({ type: 'session_meta', timestamp: nowIso, payload: { id: 'codex-unpriced', cwd: '/other/repo' } }),
      JSON.stringify({ type: 'turn_context', timestamp: nowIso, payload: { cwd: '/other/repo', model: 'mystery-model-x' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } },
        },
      }),
    ].join('\n') + '\n',
  );

  const agyTranscript = join(realHome, '.gemini/antigravity-cli/brain/agy-sess-1/.system_generated/logs/transcript.jsonl');
  writeFileSync(
    agyTranscript,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', cwd: '/work/app', created_at: nowIso }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'claude-opus-5-5-high',
        input_tokens: 100_000,
        cache_read_tokens: 500_000,
        output_tokens: 10_000,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'gemini-4-neon-high',
        input_tokens: 50_000,
        cache_read_tokens: 200_000,
        output_tokens: 5_000,
      }),
    ].join('\n') + '\n',
  );

  const agyNoCwd = join(realHome, '.gemini/antigravity-cli/brain/agy-no-cwd/.system_generated/logs/transcript.jsonl');
  writeFileSync(
    agyNoCwd,
    `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4-neon-high', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100 })}\n`,
  );

  const res = spawnSync(process.execPath, [script, '--home', home, '--days', '7', '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.status, 'COMPLETE');
  assert.equal(parsed.totals.sessions, 6);
  assert.deepEqual(parsed.unpricedModels, ['gemini-4-neon-high', 'mystery-model-x']);
  assert.equal(Math.abs(parsed.byHost.pi.actualUsd - 0.125) < 1e-9, true);
  assert.equal(Math.abs(parsed.byHost.claude.allocatedUsd - 0.25) < 1e-9, true);
  assert.equal(parsed.byHost.codex.input, 101_000);
  assert.equal(parsed.byHost.codex.cacheRead, 400_000);
  assert.equal(parsed.byHost.codex.output, 50_100);
  assert.equal(Math.abs(parsed.byHost.codex.estimatedUsd - 0.74) < 1e-6, true);
  assert.equal(parsed.byHost.agy.calls, 3);
  assert.equal(parsed.byHost.agy.input, 151_000);
  assert.equal(parsed.byHost.agy.cacheRead, 700_000);
  assert.equal(parsed.byHost.agy.output, 15_100);
  assert.equal(Math.abs(parsed.byHost.agy.estimatedUsd - 0.7) < 1e-6, true);

  const agyOnly = spawnSync(process.execPath, [script, '--home', home, '--hosts', 'agy', '--days', '7', '--json'], { encoding: 'utf8' });
  assert.equal(agyOnly.status, 0, agyOnly.stderr);
  assert.equal(JSON.parse(agyOnly.stdout).totals.sessions, 2);

  const filtered = spawnSync(process.execPath, [script, '--home', home, '--project', '/work/app', '--price', 'gpt-6.2-sol=4,0.2,20'], {
    encoding: 'utf8',
  });
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.match(filtered.stdout, /4 sessions/);
  assert.match(filtered.stdout, /1 agy session\(s\) omitted by --project/);
});

test('host-usage parses DSH zstd sessions, isolates malformed lines, and reports missing zstd', (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-host-usage-dsh-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const bin = join(base, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'zstd'),
    `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' -e 'const fs=require("node:fs");process.stdout.write(fs.readFileSync(process.argv[1]))' "$2"\n`,
    { mode: 0o755 },
  );

  const nowMs = Date.now();
  const sessDir = join(base, '.dsh', 'sessions', 'proj', 'dsh-sess-1');
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(
    join(sessDir, 'session.v4.jsonl.zstd'),
    [
      JSON.stringify({ type: 'session', cwd: '/work/app', createdAt: nowMs }),
      JSON.stringify({
        type: 'assistant/message',
        time: nowMs,
        data: {
          usage: { inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 200 },
          message: { source: { provider: 'openai-codex', model: 'gpt-6.2-sol' } },
        },
      }),
      'PRIVATE_BAD_LINE',
      JSON.stringify({
        type: 'assistant/message',
        time: nowMs,
        data: { usage: { inputTokens: -1 } },
      }),
    ].join('\n') + '\n',
  );

  const ok = spawnSync(process.execPath, [script, '--home', base, '--hosts', 'dsh', '--days', '7', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin },
  });
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.totals.sessions, 1);
  assert.equal(parsed.byHost.dsh.calls, 1);
  assert.equal(parsed.byHost.dsh.input, 1000);
  assert.equal(parsed.byHost.dsh.cacheRead, 4000);
  assert.equal(parsed.byHost.dsh.output, 200);
  assert.match(parsed.diagnostics.join('\n'), /skipped 2 malformed line/);
  assert.doesNotMatch(ok.stdout, /PRIVATE_/);

  const missingZstd = spawnSync(process.execPath, [script, '--home', base, '--hosts', 'dsh', '--days', '7', '--json'], {
    encoding: 'utf8',
    env: { HOME: base, PATH: join(base, 'empty-bin') },
  });
  assert.equal(missingZstd.status, 2);
  assert.match(missingZstd.stderr, /install zstd/i);
});

test('host-usage --memory-stats counts retrieval CLI calls across hosts, handles agy double-JSON, and rejects false positives', (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-host-usage-mem-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const bin = join(base, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'zstd'),
    `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' -e 'const fs=require("node:fs");process.stdout.write(fs.readFileSync(process.argv[1]))' "$2"\n`,
    { mode: 0o755 },
  );

  mkdirSync(join(base, '.pi/agent/sessions/proj'), { recursive: true });
  mkdirSync(join(base, '.claude/projects/proj'), { recursive: true });
  mkdirSync(join(base, '.codex/sessions'), { recursive: true });
  mkdirSync(join(base, '.gemini/antigravity-cli/brain/agy-mem-1/.system_generated/logs'), { recursive: true });
  mkdirSync(join(base, '.dsh/sessions/proj/dsh-mem-1'), { recursive: true });

  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  // 1. Pi: 2 retrieval calls + 6 false positives/non-memory calls (8 total tool calls)
  writeFileSync(
    join(base, '.pi/agent/sessions/proj/pi-mem-1.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-mem-1', cwd: '/work/app', timestamp: nowIso }),
      JSON.stringify({
        type: 'message',
        timestamp: nowIso,
        message: {
          role: 'assistant',
          model: 'deepseek/deepseek-flash',
          content: [
            {
              type: 'toolCall',
              id: 'p1',
              name: 'bash',
              arguments: { command: '~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts recall --limit 20' },
            },
            {
              type: 'toolCall',
              id: 'p2',
              name: 'bash',
              arguments: { command: 'cd /work/app && node skills/hindsight/scripts/hindsight.ts search "auth token" | head -n 20' },
            },
            {
              type: 'toolCall',
              id: 'p3',
              name: 'bash',
              arguments: { command: 'npx vitest run tests/mem-log.test.ts' },
            },
            {
              type: 'toolCall',
              id: 'p4',
              name: 'bash',
              arguments: { command: 'git diff skills/hindsight/scripts/mem-log.ts' },
            },
            {
              type: 'toolCall',
              id: 'p5',
              name: 'bash',
              arguments: { command: 'git commit -m "fix: hindsight.ts recall && mem-log.ts search"' },
            },
            {
              type: 'toolCall',
              id: 'p6',
              name: 'edit_file',
              arguments: { Path: '/work/app/skills/hindsight/scripts/hindsight.ts', Target: 'recall', Replacement: 'recall' },
            },
            {
              type: 'toolCall',
              id: 'p7',
              name: 'bash',
              arguments: { command: 'node skills/hindsight/scripts/mem-log.ts ingest --incremental' },
            },
            {
              type: 'toolCall',
              id: 'p8',
              name: 'bash',
              arguments: { command: 'node skills/hindsight/scripts/hindsight.ts retain --title t --body b' },
            },
          ],
          usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 200, cost: { total: 0.01 } },
        },
      }),
    ].join('\n') + '\n',
  );

  // Pi session with zero tool calls (verifies sessionsWithMemoryCalls < sessionsScanned and zero-tool share)
  writeFileSync(
    join(base, '.pi/agent/sessions/proj/pi-no-tools.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-no-tools', cwd: '/work/no-tools', timestamp: nowIso }),
      JSON.stringify({
        type: 'message',
        timestamp: nowIso,
        message: {
          role: 'assistant',
          model: 'deepseek/deepseek-flash',
          content: [{ type: 'text', text: 'Just answering a question.' }],
          usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 100, cost: { total: 0.005 } },
        },
      }),
    ].join('\n') + '\n',
  );

  // 2. Claude: 2 retrieval calls (mem-log search & read) + 2 non-memory calls (4 total)
  writeFileSync(
    join(base, '.claude/projects/proj/claude-mem-1.jsonl'),
    [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-mem-1',
        cwd: '/work/app',
        timestamp: nowIso,
        message: {
          model: 'claude-sonnet-5-5',
          content: [
            {
              type: 'tool_use',
              id: 'c1',
              name: 'Bash',
              input: { command: '~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts search "timeout"' },
            },
            {
              type: 'tool_use',
              id: 'c2',
              name: 'Bash',
              input: { command: 'npx --yes tsx skills/hindsight/scripts/mem-log.ts read --tail 20' },
            },
            {
              type: 'tool_use',
              id: 'c3',
              name: 'Edit',
              input: { file_path: 'skills/hindsight/scripts/mem-log.ts' },
            },
            {
              type: 'tool_use',
              id: 'c4',
              name: 'Bash',
              input: { command: 'node -e "console.log(\'hindsight.ts recall\')"' },
            },
          ],
          usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 200 },
        },
      }),
    ].join('\n') + '\n',
  );

  // 3. Codex: 3 retrieval calls (hindsight get, mem-log stats via bash -lc array, mem-log distill-prompt) + 1 non-memory (4 total)
  writeFileSync(
    join(base, '.codex/sessions/codex-mem-1.jsonl'),
    [
      JSON.stringify({ type: 'session_meta', timestamp: nowIso, payload: { id: 'codex-mem-1', cwd: '/work/app' } }),
      JSON.stringify({ type: 'turn_context', timestamp: nowIso, payload: { cwd: '/work/app', model: 'gpt-6.2-sol' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'function_call',
          call_id: 'x1',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'timeout 30 node skills/hindsight/scripts/hindsight.ts get 42' }),
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'function_call',
          call_id: 'x2',
          name: 'shell',
          arguments: JSON.stringify({
            command: ['bash', '-lc', '~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts stats "error" --by day'],
          }),
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'function_call',
          call_id: 'x3',
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: 'env KITTO_HOME=/tmp/k node skills/hindsight/scripts/mem-log.ts distill-prompt --dir /work/app',
          }),
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'function_call',
          call_id: 'x4',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'git status' }),
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } },
        },
      }),
    ].join('\n') + '\n',
  );

  // 4. Agy: 2 retrieval calls (double-JSON-encoded CommandLine + nested JSON args) + 2 false positives (4 total)
  writeFileSync(
    join(base, '.gemini/antigravity-cli/brain/agy-mem-1/.system_generated/logs/transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', cwd: '/work/app', created_at: nowIso }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'claude-opus-5-5-high',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: '"~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/hindsight.ts recall --limit 20"',
              WaitMsBeforeAsync: '5000',
            },
          },
          {
            name: 'run_command',
            args: JSON.stringify({
              CommandLine: JSON.stringify(
                '~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts micro-skills validate --dir /work/app',
              ),
            }),
          },
          {
            name: 'run_command',
            args: JSON.stringify({
              CommandLine: JSON.stringify(
                '~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts micro-skills apply --ops \'[{"op":"NO_CHANGE"}]\'',
              ),
            }),
          },
          {
            name: 'edit_file',
            args: {
              Path: '"/work/app/skills/hindsight/scripts/hindsight.ts"',
              Target: '"recall"',
              Replacement: '"recall"',
            },
          },
          {
            name: 'run_command',
            args: {
              CommandLine: '"npx vitest run tests/mem-log.test.ts"',
            },
          },
        ],
      }),
    ].join('\n') + '\n',
  );

  // 5. DSH: 2 retrieval calls (mem-log date & status) + 1 false positive (3 total)
  writeFileSync(
    join(base, '.dsh/sessions/proj/dsh-mem-1/session.v4.jsonl.zstd'),
    [
      JSON.stringify({ type: 'session', cwd: '/work/app', createdAt: nowMs }),
      JSON.stringify({
        type: 'tool/call',
        time: nowMs,
        data: {
          callId: 'd1',
          name: 'bash',
          arguments: {
            command: '~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts date window --ref 2026-12-09 --offset -7d',
          },
        },
      }),
      JSON.stringify({
        type: 'tool/call',
        time: nowMs,
        data: {
          callId: 'd2',
          name: 'bash',
          arguments: { command: '~/.agents/bin/kitto-node ~/.agents/skills/hindsight/scripts/mem-log.ts status --json' },
        },
      }),
      JSON.stringify({
        type: 'tool/call',
        time: nowMs,
        data: {
          callId: 'd3',
          name: 'bash',
          arguments: { command: 'rg "hindsight.ts recall" skills/' },
        },
      }),
      JSON.stringify({
        type: 'assistant/message',
        time: nowMs,
        data: {
          usage: { inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100 },
          message: { source: { provider: 'openai-codex', model: 'gpt-6.2-sol' } },
        },
      }),
    ].join('\n') + '\n',
  );

  const envWithZstd = { ...process.env, PATH: bin };

  // Help mentions --memory-stats
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--memory-stats/);

  // Default run WITHOUT --memory-stats omits memoryStats in JSON and human output
  const defaultJsonRes = spawnSync(process.execPath, [script, '--home', base, '--days', '7', '--json'], {
    encoding: 'utf8',
    env: envWithZstd,
  });
  assert.equal(defaultJsonRes.status, 0, defaultJsonRes.stderr);
  const defaultJson = JSON.parse(defaultJsonRes.stdout);
  assert.equal('memoryStats' in defaultJson, false);

  const defaultHumanRes = spawnSync(process.execPath, [script, '--home', base, '--days', '7'], {
    encoding: 'utf8',
    env: envWithZstd,
  });
  assert.equal(defaultHumanRes.status, 0, defaultHumanRes.stderr);
  assert.doesNotMatch(defaultHumanRes.stdout, /Memory Retrieval:/);

  // Run WITH --memory-stats --json
  const memJsonRes = spawnSync(process.execPath, [script, '--home', base, '--days', '7', '--memory-stats', '--json'], {
    encoding: 'utf8',
    env: envWithZstd,
  });
  assert.equal(memJsonRes.status, 0, memJsonRes.stderr);
  const memJson = JSON.parse(memJsonRes.stdout);
  assert.equal(memJson.totals.sessions, 6);
  assert.ok(memJson.memoryStats, 'expected memoryStats in --json output');

  const { totals, byHost } = memJson.memoryStats;
  assert.equal(totals.sessionsScanned, 6);
  assert.equal(totals.sessionsWithMemoryCalls, 5);
  assert.equal(totals.totalToolCalls, 24);
  assert.equal(totals.memoryRetrievalCalls, 11);
  assert.equal(Math.abs(totals.retrievalCallShare - 11 / 24) < 1e-9, true);
  assert.deepEqual(totals.breakdown, {
    hindsightRecall: 2,
    hindsightSearch: 1,
    hindsightGet: 1,
    memLogSearch: 1,
    memLogRead: 1,
    memLogStats: 1,
    memLogOther: 4,
  });

  assert.deepEqual(byHost.pi, {
    sessionsScanned: 2,
    sessionsWithMemoryCalls: 1,
    totalToolCalls: 8,
    memoryRetrievalCalls: 2,
    retrievalCallShare: 0.25,
    breakdown: {
      hindsightRecall: 1,
      hindsightSearch: 1,
      hindsightGet: 0,
      memLogSearch: 0,
      memLogRead: 0,
      memLogStats: 0,
      memLogOther: 0,
    },
  });

  assert.deepEqual(byHost.claude, {
    sessionsScanned: 1,
    sessionsWithMemoryCalls: 1,
    totalToolCalls: 4,
    memoryRetrievalCalls: 2,
    retrievalCallShare: 0.5,
    breakdown: {
      hindsightRecall: 0,
      hindsightSearch: 0,
      hindsightGet: 0,
      memLogSearch: 1,
      memLogRead: 1,
      memLogStats: 0,
      memLogOther: 0,
    },
  });

  assert.deepEqual(byHost.codex, {
    sessionsScanned: 1,
    sessionsWithMemoryCalls: 1,
    totalToolCalls: 4,
    memoryRetrievalCalls: 3,
    retrievalCallShare: 0.75,
    breakdown: {
      hindsightRecall: 0,
      hindsightSearch: 0,
      hindsightGet: 1,
      memLogSearch: 0,
      memLogRead: 0,
      memLogStats: 1,
      memLogOther: 1,
    },
  });

  assert.deepEqual(byHost.agy, {
    sessionsScanned: 1,
    sessionsWithMemoryCalls: 1,
    totalToolCalls: 5,
    memoryRetrievalCalls: 2,
    retrievalCallShare: 0.4,
    breakdown: {
      hindsightRecall: 1,
      hindsightSearch: 0,
      hindsightGet: 0,
      memLogSearch: 0,
      memLogRead: 0,
      memLogStats: 0,
      memLogOther: 1,
    },
  });

  assert.equal(byHost.dsh.sessionsScanned, 1);
  assert.equal(byHost.dsh.sessionsWithMemoryCalls, 1);
  assert.equal(byHost.dsh.totalToolCalls, 3);
  assert.equal(byHost.dsh.memoryRetrievalCalls, 2);
  assert.equal(Math.abs(byHost.dsh.retrievalCallShare - 2 / 3) < 1e-9, true);
  assert.deepEqual(byHost.dsh.breakdown, {
    hindsightRecall: 0,
    hindsightSearch: 0,
    hindsightGet: 0,
    memLogSearch: 0,
    memLogRead: 0,
    memLogStats: 0,
    memLogOther: 2,
  });

  // Zero-tool-call session yields retrievalCallShare = 0 (not NaN)
  const zeroToolsRes = spawnSync(
    process.execPath,
    [script, '--home', base, '--hosts', 'pi', '--project', '/work/no-tools', '--days', '7', '--memory-stats', '--json'],
    { encoding: 'utf8', env: envWithZstd },
  );
  assert.equal(zeroToolsRes.status, 0, zeroToolsRes.stderr);
  const zeroTools = JSON.parse(zeroToolsRes.stdout).memoryStats;
  assert.equal(zeroTools.totals.sessionsScanned, 1);
  assert.equal(zeroTools.totals.sessionsWithMemoryCalls, 0);
  assert.equal(zeroTools.totals.totalToolCalls, 0);
  assert.equal(zeroTools.totals.memoryRetrievalCalls, 0);
  assert.equal(zeroTools.totals.retrievalCallShare, 0);

  // Human-readable output with --memory-stats renders Memory Retrieval section
  const memHumanRes = spawnSync(process.execPath, [script, '--home', base, '--days', '7', '--memory-stats'], {
    encoding: 'utf8',
    env: envWithZstd,
  });
  assert.equal(memHumanRes.status, 0, memHumanRes.stderr);
  assert.match(memHumanRes.stdout, /Memory Retrieval:/);
  assert.match(
    memHumanRes.stdout,
    /total\s+sessions=5\/6\s+tools=\s*24\s+memory=\s*11\s+\(45\.8%\)\s+hindsight\[recall=2 search=1 get=1\]\s+mem-log\[search=1 read=1 stats=1 other=4\]/,
  );
  assert.match(memHumanRes.stdout, /agy\s+sessions=1\/1\s+tools=\s*5\s+memory=\s*2\s+\(40\.0%\)/);
});

test('host-usage Codex parser skips duplicate snapshots, recovers on counter resets, and handles last_token_usage-only events', (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-host-usage-codex-edge-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, '.codex/sessions'), { recursive: true });

  const nowIso = new Date().toISOString();
  writeFileSync(
    join(base, '.codex/sessions/rollout-edge.jsonl'),
    [
      JSON.stringify({ type: 'session_meta', timestamp: nowIso, payload: { id: 'codex-edge-1', cwd: '/work/app' } }),
      JSON.stringify({ type: 'turn_context', timestamp: nowIso, payload: { cwd: '/work/app', model: 'gpt-6.2-sol' } }),
      // Turn 1: total 100k input (80k cached) -> non-cached 20k, cacheRead 80k, out 5k
      JSON.stringify({
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 5_000 },
            last_token_usage: { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 5_000 },
          },
        },
      }),
      // Duplicate snapshot: identical total_token_usage must not inflate calls
      JSON.stringify({
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 5_000 },
            last_token_usage: { input_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 5_000 },
          },
        },
      }),
      // Counter reset (e.g. post-compaction): total drops below prevRaw, fall back to last_token_usage
      // non-cached 10k, cacheRead 30k, out 2k
      JSON.stringify({
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 40_000, cached_input_tokens: 30_000, output_tokens: 2_000 },
            last_token_usage: { input_tokens: 40_000, cached_input_tokens: 30_000, output_tokens: 2_000 },
          },
        },
      }),
      // last_token_usage-only event without total_token_usage: non-cached 5k, cacheRead 15k, out 1k
      JSON.stringify({
        type: 'event_msg',
        timestamp: nowIso,
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 20_000, cached_input_tokens: 15_000, output_tokens: 1_000 },
          },
        },
      }),
    ].join('\n') + '\n',
  );

  const res = spawnSync(process.execPath, [script, '--home', base, '--hosts', 'codex', '--days', '7', '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.byHost.codex.calls, 3);
  assert.equal(parsed.byHost.codex.input, 35_000);
  assert.equal(parsed.byHost.codex.cacheRead, 125_000);
  assert.equal(parsed.byHost.codex.output, 8_000);
});

test('host-usage --skill-stats audits skill loads across all 5 hosts, handles symlinks/frontmatter/exempt/pruneCandidate, and leaves default JSON unchanged', (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-host-usage-skills-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const bin = join(base, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'zstd'),
    `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' -e 'const fs=require("node:fs");process.stdout.write(fs.readFileSync(process.argv[1]))' "$2"\n`,
    { mode: 0o755 },
  );

  // Deployed skills across ~/.agents/skills (including a valid symlink + broken symlink) and ~/.claude/skills (dedup + claude-only)
  const agentsSkills = join(base, '.agents/skills');
  const claudeSkills = join(base, '.claude/skills');
  const linkedSource = join(base, 'external-linked-skill');
  mkdirSync(join(agentsSkills, 'hindsight'), { recursive: true });
  mkdirSync(join(agentsSkills, 'design-principles'), { recursive: true });
  mkdirSync(join(agentsSkills, 'dev-orchestration'), { recursive: true });
  mkdirSync(join(agentsSkills, 'unused-skill'), { recursive: true });
  mkdirSync(linkedSource, { recursive: true });
  mkdirSync(join(claudeSkills, 'hindsight'), { recursive: true }); // duplicate of ~/.agents/skills/hindsight
  mkdirSync(join(claudeSkills, 'claude-only-unused'), { recursive: true });

  const hindsightMd = '---\nname: hindsight\ndescription: "Memory \\"recall\\" skill"\n---\n# hindsight\nBody\n';
  const designMd = '---\nname: design-principles\ndescription: >-\n  Durable architectural\n  principles.\n---\n# dp\n';
  const devOrchMd = '---\nname: dev-orchestration\ndescription: 中文编排说明\n---\n# dev\n';
  const unusedMd = '---\nname: unused-skill\ndescription: Never loaded anywhere\n---\n# unused\n';
  const linkedMd = '---\nname: linked-skill\ndescription: Linked via symlink\n---\n# linked\n';
  const claudeOnlyMd = '---\nname: claude-only-unused\ndescription: Claude only zero hit\n---\n# claude-only\n';

  writeFileSync(join(agentsSkills, 'hindsight/SKILL.md'), hindsightMd);
  writeFileSync(join(agentsSkills, 'design-principles/SKILL.md'), designMd);
  writeFileSync(join(agentsSkills, 'dev-orchestration/SKILL.md'), devOrchMd);
  writeFileSync(join(agentsSkills, 'unused-skill/SKILL.md'), unusedMd);
  writeFileSync(join(linkedSource, 'SKILL.md'), linkedMd);
  symlinkSync(linkedSource, join(agentsSkills, 'linked-skill'), 'dir');
  symlinkSync(join(base, 'does-not-exist'), join(agentsSkills, 'broken-link'), 'dir');
  writeFileSync(join(claudeSkills, 'hindsight/SKILL.md'), '---\nname: hindsight\ndescription: duplicate\n---\n');
  writeFileSync(join(claudeSkills, 'claude-only-unused/SKILL.md'), claudeOnlyMd);

  // Create session transcripts across all 5 hosts
  mkdirSync(join(base, '.pi/agent/sessions/proj'), { recursive: true });
  mkdirSync(join(base, '.claude/projects/proj'), { recursive: true });
  mkdirSync(join(base, '.codex/sessions'), { recursive: true });
  mkdirSync(join(base, '.gemini/antigravity-cli/brain/agy-skill-1/.system_generated/logs'), { recursive: true });
  mkdirSync(join(base, '.dsh/sessions/proj/dsh-skill-1'), { recursive: true });

  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  // 1. Pi: read hindsight + bash cat dev-orchestration; false positives: edit_file unused-skill, git diff unused-skill, cat > unused-skill
  writeFileSync(
    join(base, '.pi/agent/sessions/proj/pi-skill-1.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-skill-1', cwd: '/work/app', timestamp: nowIso }),
      JSON.stringify({
        type: 'message',
        timestamp: nowIso,
        message: {
          role: 'assistant',
          model: 'deepseek/deepseek-flash',
          content: [
            { type: 'toolCall', id: 'p1', name: 'read', arguments: { path: '/root/.agents/skills/hindsight/SKILL.md' } },
            { type: 'toolCall', id: 'p2', name: 'bash', arguments: { command: 'head -n 40 ~/.agents/skills/dev-orchestration/SKILL.md' } },
            { type: 'toolCall', id: 'p3', name: 'edit_file', arguments: { Path: '/root/.agents/skills/unused-skill/SKILL.md' } },
            { type: 'toolCall', id: 'p4', name: 'bash', arguments: { command: 'git diff skills/unused-skill/SKILL.md' } },
            { type: 'toolCall', id: 'p5', name: 'bash', arguments: { command: 'sed -i "s/a/b/" skills/unused-skill/SKILL.md' } },
            { type: 'toolCall', id: 'p6', name: 'bash', arguments: { command: 'cat > skills/unused-skill/SKILL.md' } },
          ],
          usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100, cost: { total: 0.01 } },
        },
      }),
    ].join('\n') + '\n',
  );

  // 2. Claude: Skill tool (hindsight) + Read tool (linked-skill); false positive: Write unused-skill
  writeFileSync(
    join(base, '.claude/projects/proj/claude-skill-1.jsonl'),
    [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-skill-1',
        cwd: '/work/app',
        timestamp: nowIso,
        message: {
          model: 'claude-sonnet-5-5',
          content: [
            { type: 'tool_use', id: 'c1', name: 'Skill', input: { skill: '/hindsight' } },
            { type: 'tool_use', id: 'c2', name: 'Read', input: { file_path: '/root/.claude/skills/linked-skill/SKILL.md' } },
            { type: 'tool_use', id: 'c3', name: 'Write', input: { file_path: '/root/.claude/skills/unused-skill/SKILL.md' } },
          ],
          usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100 },
        },
      }),
    ].join('\n') + '\n',
  );

  // 3. Codex: JS exec calling tools.exec_command with two SKILL.md paths + shell bash -lc; false positive: rg SKILL.md
  writeFileSync(
    join(base, '.codex/sessions/codex-skill-1.jsonl'),
    [
      JSON.stringify({ type: 'session_meta', timestamp: nowIso, payload: { id: 'codex-skill-1', cwd: '/work/app' } }),
      JSON.stringify({ type: 'turn_context', timestamp: nowIso, payload: { cwd: '/work/app', model: 'gpt-6.2-sol' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'function_call',
          call_id: 'x1',
          name: 'exec',
          arguments:
            'await Promise.allSettled([tools.exec_command({cmd:"cat /root/.agents/skills/hindsight/SKILL.md /root/.agents/skills/dev-orchestration/SKILL.md"})])',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: nowIso,
        payload: {
          type: 'function_call',
          call_id: 'x2',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'rg "SKILL.md" skills/unused-skill/SKILL.md' }),
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: nowIso,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } } },
      }),
    ].join('\n') + '\n',
  );

  // 4. Agy: double-JSON read_file of dev-orchestration (2 hits in same session) + untracked skill
  writeFileSync(
    join(base, '.gemini/antigravity-cli/brain/agy-skill-1/.system_generated/logs/transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', cwd: '/work/app', created_at: nowIso }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'claude-opus-5-5-high',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [
          { name: 'read_file', args: { Path: '"/root/.agents/skills/dev-orchestration/SKILL.md"' } },
          { name: 'read_file', args: { Path: '"/root/.agents/skills/dev-orchestration/SKILL.md"' } },
          { name: 'read_file', args: { Path: '"/root/.agents/skills/retired-skill/SKILL.md"' } },
          { name: 'edit_file', args: { Path: '"/root/.agents/skills/unused-skill/SKILL.md"' } },
        ],
      }),
    ].join('\n') + '\n',
  );

  // 5. DSH: explicit skill tool (hindsight) + read tool (linked-skill)
  writeFileSync(
    join(base, '.dsh/sessions/proj/dsh-skill-1/session.v4.jsonl.zstd'),
    [
      JSON.stringify({ type: 'session', cwd: '/work/app', createdAt: nowMs }),
      JSON.stringify({
        type: 'tool/call',
        time: nowMs,
        data: { callId: 'd1', name: 'skill', arguments: JSON.stringify({ name: 'hindsight' }) },
      }),
      JSON.stringify({
        type: 'tool/call',
        time: nowMs,
        data: { callId: 'd2', name: 'read', arguments: JSON.stringify({ file_path: '/root/.agents/skills/linked-skill/SKILL.md' }) },
      }),
      JSON.stringify({
        type: 'assistant/message',
        time: nowMs,
        data: {
          usage: { inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100 },
          message: { source: { provider: 'openai-codex', model: 'gpt-6.2-sol' } },
        },
      }),
    ].join('\n') + '\n',
  );

  const envWithZstd = { ...process.env, PATH: bin };

  // Help mentions --skill-stats and --skills-dir
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--skill-stats/);
  assert.match(help.stdout, /--skills-dir/);

  // Default run WITHOUT --skill-stats omits skillStats from JSON and text output
  const defaultJsonRes = spawnSync(process.execPath, [script, '--home', base, '--days', '30', '--json'], {
    encoding: 'utf8',
    env: envWithZstd,
  });
  assert.equal(defaultJsonRes.status, 0, defaultJsonRes.stderr);
  assert.equal('skillStats' in JSON.parse(defaultJsonRes.stdout), false);

  const defaultTextRes = spawnSync(process.execPath, [script, '--home', base, '--days', '30'], {
    encoding: 'utf8',
    env: envWithZstd,
  });
  assert.equal(defaultTextRes.status, 0, defaultTextRes.stderr);
  assert.doesNotMatch(defaultTextRes.stdout, /Skill Usage \(/);

  // Run WITH --skill-stats --json (default skills dirs: ~/.agents/skills + ~/.claude/skills)
  const jsonRes = spawnSync(process.execPath, [script, '--home', base, '--days', '30', '--skill-stats', '--json'], {
    encoding: 'utf8',
    env: envWithZstd,
  });
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.ok(parsed.skillStats, 'expected top-level skillStats');
  const ss = parsed.skillStats;

  assert.deepEqual(ss.totals, {
    sessionsScanned: 5,
    totalDeployed: 6,
    zeroHitCount: 3, // design-principles (exempt), unused-skill, claude-only-unused
    pruneCandidateCount: 2, // unused-skill, claude-only-unused
    reclaimableDescriptionBytes: Buffer.byteLength('Never loaded anywhere', 'utf8') + Buffer.byteLength('Claude only zero hit', 'utf8'),
  });

  const byName = new Map(ss.skills.map((row: Record<string, unknown>) => [row.name, row]));

  assert.deepEqual(byName.get('hindsight'), {
    name: 'hindsight',
    descriptionBytes: Buffer.byteLength('Memory "recall" skill', 'utf8'),
    bodyBytes: Buffer.byteLength(hindsightMd, 'utf8'),
    hits: 4,
    sessions: 4,
    sessionRate: 0.8,
    byHost: { pi: 1, claude: 1, codex: 1, dsh: 1 },
    exempt: true,
    pruneCandidate: false,
  });

  assert.deepEqual(byName.get('dev-orchestration'), {
    name: 'dev-orchestration',
    descriptionBytes: Buffer.byteLength('中文编排说明', 'utf8'),
    bodyBytes: Buffer.byteLength(devOrchMd, 'utf8'),
    hits: 4,
    sessions: 3,
    sessionRate: 0.6,
    byHost: { pi: 1, codex: 1, agy: 2 },
    exempt: false,
    pruneCandidate: false,
  });

  assert.deepEqual(byName.get('linked-skill'), {
    name: 'linked-skill',
    descriptionBytes: Buffer.byteLength('Linked via symlink', 'utf8'),
    bodyBytes: Buffer.byteLength(linkedMd, 'utf8'),
    hits: 2,
    sessions: 2,
    sessionRate: 0.4,
    byHost: { claude: 1, dsh: 1 },
    exempt: false,
    pruneCandidate: false,
  });

  assert.deepEqual(byName.get('design-principles'), {
    name: 'design-principles',
    descriptionBytes: Buffer.byteLength('Durable architectural principles.', 'utf8'),
    bodyBytes: Buffer.byteLength(designMd, 'utf8'),
    hits: 0,
    sessions: 0,
    sessionRate: 0,
    byHost: {},
    exempt: true,
    pruneCandidate: false,
  });

  assert.deepEqual(byName.get('unused-skill'), {
    name: 'unused-skill',
    descriptionBytes: Buffer.byteLength('Never loaded anywhere', 'utf8'),
    bodyBytes: Buffer.byteLength(unusedMd, 'utf8'),
    hits: 0,
    sessions: 0,
    sessionRate: 0,
    byHost: {},
    exempt: false,
    pruneCandidate: true,
  });

  assert.deepEqual(byName.get('claude-only-unused'), {
    name: 'claude-only-unused',
    descriptionBytes: Buffer.byteLength('Claude only zero hit', 'utf8'),
    bodyBytes: Buffer.byteLength(claudeOnlyMd, 'utf8'),
    hits: 0,
    sessions: 0,
    sessionRate: 0,
    byHost: {},
    exempt: false,
    pruneCandidate: true,
  });

  assert.deepEqual(ss.untrackedLoads, [{ name: 'retired-skill', hits: 1, sessions: 1, byHost: { agy: 1 } }]);

  // --skills-dir override scans ONLY the explicit directory (excludes ~/.claude/skills)
  const overrideRes = spawnSync(
    process.execPath,
    [script, '--home', base, '--days', '30', '--skill-stats', '--skills-dir', agentsSkills, '--json'],
    { encoding: 'utf8', env: envWithZstd },
  );
  assert.equal(overrideRes.status, 0, overrideRes.stderr);
  const overrideStats = JSON.parse(overrideRes.stdout).skillStats;
  assert.equal(overrideStats.totals.totalDeployed, 5);
  assert.equal(overrideStats.totals.pruneCandidateCount, 1);

  // Zero-session filter produces sessionRate = 0 (never NaN) and does not emit prune candidates
  const emptySessRes = spawnSync(
    process.execPath,
    [script, '--home', base, '--project', '/work/nonexistent', '--days', '30', '--skill-stats', '--skills-dir', agentsSkills, '--json'],
    { encoding: 'utf8', env: envWithZstd },
  );
  assert.equal(emptySessRes.status, 0, emptySessRes.stderr);
  const emptyStats = JSON.parse(emptySessRes.stdout).skillStats as {
    totals: { sessionsScanned: number; pruneCandidateCount: number; reclaimableDescriptionBytes: number };
    skills: Array<{ sessionRate: number; pruneCandidate: boolean }>;
  };
  assert.equal(emptyStats.totals.sessionsScanned, 0);
  assert.equal(emptyStats.totals.pruneCandidateCount, 0);
  assert.equal(emptyStats.totals.reclaimableDescriptionBytes, 0);
  assert.ok(emptyStats.skills.every((r) => r.sessionRate === 0 && r.pruneCandidate === false));

  // Readable text mode renders Skill Usage table and prune-candidate status
  const textRes = spawnSync(process.execPath, [script, '--home', base, '--days', '30', '--skill-stats'], {
    encoding: 'utf8',
    env: envWithZstd,
  });
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.match(textRes.stdout, /Skill Usage \(6 deployed, 3 zero-hit, 2 prune candidate\(s\), 41B reclaimable desc; 5 sessions\):/);
  assert.match(textRes.stdout, /unused-skill\s+21B\s+\d+B\s+0\s+0\/5\s+0\.0%\s+-\s+prune-candidate/);
  assert.match(textRes.stdout, /design-principles[\s\S]*exempt/);
  assert.match(textRes.stdout, /Untracked skill loads \(not deployed\): retired-skill\(1\)/);
});

test('host-usage --skill-stats handles cat -n/-v, tail -f, bash -o pipefail -c, and YAML trailing comments on quoted descriptions', (t: TestContext) => {
  const base = mkdtempSync(join(tmpdir(), 'kitto-host-usage-skill-edge-'));
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }));

  const skillsDir = join(base, 'skills');
  mkdirSync(join(skillsDir, 'alpha'), { recursive: true });
  mkdirSync(join(skillsDir, 'beta'), { recursive: true });
  mkdirSync(join(skillsDir, 'gamma'), { recursive: true });
  mkdirSync(join(skillsDir, 'delta'), { recursive: true });
  mkdirSync(join(base, '.pi/agent/sessions/proj'), { recursive: true });

  writeFileSync(
    join(skillsDir, 'alpha/SKILL.md'),
    '---\nname: alpha\ndescription: "Quoted alpha" # trailing comment\nextra: "should not be consumed"\n---\n# alpha\n',
  );
  writeFileSync(join(skillsDir, 'beta/SKILL.md'), "---\nname: beta\ndescription: 'Single beta' # comment\nextra: 'ignored'\n---\n# beta\n");
  writeFileSync(join(skillsDir, 'gamma/SKILL.md'), '---\nname: gamma\ndescription: |2-\n  Block gamma\n---\n# gamma\n');
  writeFileSync(join(skillsDir, 'delta/SKILL.md'), '---\nname: delta\ndescription: Plain delta # inline comment\n---\n# delta\n');
  mkdirSync(join(skillsDir, 'sed-edited'), { recursive: true });
  writeFileSync(join(skillsDir, 'sed-edited/SKILL.md'), '---\nname: sed-edited\ndescription: Edited in place\n---\n# sed\n');

  const nowIso = new Date().toISOString();
  writeFileSync(
    join(base, '.pi/agent/sessions/proj/pi-edge.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-edge', cwd: '/work/app', timestamp: nowIso }),
      JSON.stringify({
        type: 'message',
        timestamp: nowIso,
        message: {
          role: 'assistant',
          model: 'deepseek/deepseek-flash',
          content: [
            { type: 'toolCall', id: 'e1', name: 'bash', arguments: { command: 'cat -n ~/.agents/skills/alpha/SKILL.md' } },
            { type: 'toolCall', id: 'e2', name: 'bash', arguments: { command: 'cat -v ~/.agents/skills/beta/SKILL.md' } },
            { type: 'toolCall', id: 'e3', name: 'bash', arguments: { command: 'tail -f ~/.agents/skills/gamma/SKILL.md' } },
            {
              type: 'toolCall',
              id: 'e4',
              name: 'bash',
              arguments: { command: "bash -o pipefail -c 'cat ~/.agents/skills/delta/SKILL.md'" },
            },
            {
              type: 'toolCall',
              id: 'e5',
              name: 'bash',
              arguments: { command: 'sed -Ei "s/old/new/" ~/.agents/skills/sed-edited/SKILL.md' },
            },
          ],
          usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 100, cost: { total: 0.01 } },
        },
      }),
    ].join('\n') + '\n',
  );

  const res = spawnSync(
    process.execPath,
    [script, '--home', base, '--hosts', 'pi', '--days', '7', '--skill-stats', '--skills-dir', skillsDir, '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  const ss = JSON.parse(res.stdout).skillStats as {
    totals: { zeroHitCount: number };
    skills: Array<{ name: string; descriptionBytes: number; hits: number }>;
  };
  const byName = new Map(ss.skills.map((r) => [r.name, r]));

  assert.equal(byName.get('alpha')?.descriptionBytes, Buffer.byteLength('Quoted alpha', 'utf8'));
  assert.equal(byName.get('beta')?.descriptionBytes, Buffer.byteLength('Single beta', 'utf8'));
  assert.equal(byName.get('gamma')?.descriptionBytes, Buffer.byteLength('Block gamma', 'utf8'));
  assert.equal(byName.get('delta')?.descriptionBytes, Buffer.byteLength('Plain delta', 'utf8'));
  assert.equal(byName.get('alpha')?.hits, 1);
  assert.equal(byName.get('beta')?.hits, 1);
  assert.equal(byName.get('gamma')?.hits, 1);
  assert.equal(byName.get('delta')?.hits, 1);
  assert.equal(byName.get('sed-edited')?.hits, 0);
  assert.equal(ss.totals.zeroHitCount, 1);
});
