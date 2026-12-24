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
