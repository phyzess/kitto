import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { resolveProjectKey } from '../skills/hindsight/lib/project-key.ts';
import { detectSecret, redactSecrets } from '../skills/hindsight/lib/secrets.ts';

const memLogScript = fileURLToPath(new URL('../skills/hindsight/scripts/mem-log.ts', import.meta.url));

function runMemLog(args: readonly string[], options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [memLogScript, ...args], {
    encoding: 'utf8',
    env: options.env ?? process.env,
    cwd: options.cwd,
  });
}

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function snapshotTree(root: string): Record<string, { size: number; mtimeMs: number }> {
  const snap: Record<string, { size: number; mtimeMs: number }> = {};
  if (!existsSync(root)) return snap;
  const walk = (dir: string, relPrefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = statSync(full);
      snap[rel] = { size: st.size, mtimeMs: st.mtimeMs };
      if (entry.isDirectory()) walk(full, rel);
    }
  };
  walk(root, '');
  return snap;
}

function createFakeZstdBin(base: string): string {
  const bin = join(base, 'fake-zstd-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'zstd'),
    `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' -e 'const fs=require("node:fs");process.stdout.write(fs.readFileSync(process.argv[1]))' "$2"\n`,
    { mode: 0o755 },
  );
  return bin;
}

function writeDshZstdFixture(filePath: string, content: string): { useRealZstd: boolean } {
  const hasRealZstd = spawnSync('zstd', ['--version'], { stdio: 'ignore' }).status === 0;
  if (hasRealZstd) {
    const res = spawnSync('zstd', ['-q', '-f', '-o', filePath], { input: content, encoding: 'utf8' });
    if (res.status === 0) return { useRealZstd: true };
  }
  writeFileSync(filePath, content, 'utf8');
  return { useRealZstd: false };
}

test('redactSecrets redacts all 7 literal secret patterns plus userinfo URLs without mangling prose query params', () => {
  const samples: Array<[string, string]> = [
    ['openai-style key', 'key=sk-proj-1234567890abcdef123456'],
    ['GitHub token', 'tok=ghp_1234567890abcdefghij1234567890'],
    ['GitHub fine-grained token', 'fg=github_pat_1234567890abcdefghij_12345'],
    ['Slack token', 'slack=xoxb-1234567890-abcdef1234'],
    ['AWS access key', 'aws=AKIAIOSFODNN7EXAMPLE'],
    ['JWT', 'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
    ['private key', '-----BEGIN RSA PRIVATE KEY-----\nabc'],
    ['URL with embedded credentials', 'https://alice:s3cr3t@git.example.com/org/repo.git'],
  ];

  for (const [label, text] of samples) {
    assert.equal(detectSecret(text), label);
    const redacted = redactSecrets(text);
    assert.ok(redacted.includes(`[SECRET_REDACTED:${label}]`), `expected redacted marker for ${label}: ${redacted}`);
    assert.equal(detectSecret(redacted), null, `secret still detected after redaction for ${label}: ${redacted}`);
  }

  // Multiple occurrences in one string are all redacted
  const multi = 'first sk-111111111111111111 and second sk-222222222222222222';
  const redactedMulti = redactSecrets(multi);
  assert.equal(redactedMulti, 'first [SECRET_REDACTED:openai-style key] and second [SECRET_REDACTED:openai-style key]');

  // Ordinary query parameters in prose are NOT flagged or redacted
  const prose = 'See https://docs.example.com/api?key=demo&token=abc for query syntax.';
  assert.equal(detectSecret(prose), null);
  assert.equal(redactSecrets(prose), prose);
});

test('ingests all 5 hosts (pi, claude, codex, agy with truncated_fields, dsh .zstd), preserves bilateral turns, episodes, permissions, and _unscoped', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-5hosts-');
  const realHome = join(base, 'real-home');
  const linkedHome = join(base, 'linked-home');
  const projectDir = join(base, 'project-alpha');
  const episodicDir = join(base, 'episodic');

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(realHome, '.pi/agent/sessions/proj'), { recursive: true });
  mkdirSync(join(realHome, '.claude/projects/proj'), { recursive: true });
  mkdirSync(join(realHome, '.codex/sessions'), { recursive: true });
  mkdirSync(join(realHome, '.gemini/antigravity-cli/brain/agy-sess-1234/.system_generated/logs'), { recursive: true });
  mkdirSync(join(realHome, '.gemini/antigravity-cli/brain/agy-unscoped-99/.system_generated/logs'), { recursive: true });
  mkdirSync(join(realHome, '.dsh/sessions/proj/dsh-sess-5678'), { recursive: true });
  symlinkSync(realHome, linkedHome, 'dir');

  // 1. Pi fixture (user, assistant, toolCall + toolResult with >4096 char output, plus malformed JSON line)
  const longOutput = `HEAD_MARKER_${'A'.repeat(2500)}MIDDLE_DROP_${'B'.repeat(2500)}_TAIL_MARKER`;
  writeFileSync(
    join(realHome, '.pi/agent/sessions/proj/pi-sess.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-12345678', cwd: projectDir, timestamp: '2026-12-01T10:00:00Z' }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-01T10:01:00Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Pi user asks about Roscioli\nwith newline\tand tab' }] },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-01T10:02:00Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'internal thoughts should not leak' },
            { type: 'text', text: 'Pi assistant recommends Roscioli carbonara.' },
            { type: 'toolCall', id: 'tc-1', name: 'bash', arguments: { command: 'npm test' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-01T10:03:00Z',
        message: {
          role: 'toolResult',
          toolCallId: 'tc-1',
          toolName: 'bash',
          isError: false,
          content: [{ type: 'text', text: longOutput }],
        },
      }),
      'NOT_VALID_JSON_LINE',
      JSON.stringify({ type: 'unknown_future_event', foo: 'bar' }),
    ].join('\n') + '\n',
  );

  // 2. Claude fixture
  writeFileSync(
    join(realHome, '.claude/projects/proj/claude-sess.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-abcdef12',
        cwd: projectDir,
        timestamp: '2026-12-02T11:00:00Z',
        message: { content: 'Claude user asks about 记忆库 sync' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-abcdef12',
        cwd: projectDir,
        timestamp: '2026-12-02T11:01:00Z',
        message: {
          content: [
            { type: 'text', text: 'Claude assistant suggests checking memory-sync.' },
            { type: 'tool_use', id: 'cu-1', name: 'Edit', input: { file_path: 'lib/memory-sync.ts' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-abcdef12',
        cwd: projectDir,
        timestamp: '2026-12-02T11:02:00Z',
        message: { content: [{ type: 'tool_result', tool_use_id: 'cu-1', content: 'Updated lib/memory-sync.ts', is_error: false }] },
      }),
    ].join('\n') + '\n',
  );

  // 3. Codex fixture
  writeFileSync(
    join(realHome, '.codex/sessions/rollout-codex.jsonl'),
    [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-03T12:00:00Z', payload: { id: 'codex-98765432', cwd: projectDir } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-03T12:01:00Z',
        payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'developer system prompt ignored' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-03T12:02:00Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex user asks for vitest run' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-03T12:03:00Z',
        payload: { type: 'function_call', call_id: 'fc-1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'vitest run' }) },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-03T12:04:00Z',
        payload: { type: 'function_call_output', call_id: 'fc-1', output: 'FAIL tests/x.test.ts\nCommand exited with code 1' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-03T12:05:00Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex assistant found failing test.' }] },
      }),
    ].join('\n') + '\n',
  );

  // 4. AGY fixture with Active Workspaces cwd extraction and truncated_fields
  const agyTranscriptPath = join(realHome, '.gemini/antigravity-cli/brain/agy-sess-1234/.system_generated/logs/transcript.jsonl');
  writeFileSync(
    agyTranscriptPath,
    [
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-04T13:00:00Z',
        content: `Active Workspaces:\n- ${projectDir}\n`,
      }),
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        created_at: '2026-12-04T13:01:00Z',
        content: 'Agy user prompt truncated example',
        truncated_fields: ['content'],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T13:02:00Z',
        content: 'Agy assistant reply with command',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'git status' } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        created_at: '2026-12-04T13:03:00Z',
        content: 'On branch main',
        truncated_fields: ['content'],
      }),
    ].join('\n') + '\n',
  );

  // 4b. AGY session with NO cwd -> _unscoped
  writeFileSync(
    join(realHome, '.gemini/antigravity-cli/brain/agy-unscoped-99/.system_generated/logs/transcript.jsonl'),
    `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-04T14:00:00Z', content: 'Unscoped agy message' })}\n`,
  );

  // 5. DSH .zstd fixture
  const dshContent =
    [
      JSON.stringify({ type: 'session', id: 'dsh-sess-5678', cwd: projectDir, createdAt: Date.parse('2026-12-05T15:00:00Z') }),
      JSON.stringify({
        type: 'user/message',
        time: Date.parse('2026-12-05T15:01:00Z'),
        data: { role: 'user', content: [{ type: 'text', text: 'DSH user asks about zstd logs' }] },
      }),
      JSON.stringify({
        type: 'assistant/message',
        time: Date.parse('2026-12-05T15:02:00Z'),
        data: { message: { role: 'assistant', content: [{ type: 'text', text: 'DSH assistant explains zstd watermark' }] } },
      }),
      JSON.stringify({
        type: 'tool/call',
        time: Date.parse('2026-12-05T15:03:00Z'),
        data: { callId: 'dc-1', name: 'bash', arguments: JSON.stringify({ command: 'ls -la' }) },
      }),
      JSON.stringify({
        type: 'tool/result',
        time: Date.parse('2026-12-05T15:04:00Z'),
        data: { message: { toolCallId: 'dc-1', content: [{ type: 'text', text: 'total 42' }], isError: false } },
      }),
    ].join('\n') + '\n';
  const dshFile = join(realHome, '.dsh/sessions/proj/dsh-sess-5678/session.v4.jsonl.zstd');
  const { useRealZstd } = writeDshZstdFixture(dshFile, dshContent);
  const env = useRealZstd ? process.env : { ...process.env, PATH: `${createFakeZstdBin(base)}:${process.env.PATH ?? ''}` };

  const ingestRes = runMemLog(['ingest', '--home', linkedHome, '--episodic-dir', episodicDir, '--json'], { env });
  assert.equal(ingestRes.status, 0, ingestRes.stderr);
  const summary = JSON.parse(ingestRes.stdout);
  assert.equal(summary.filesScanned, 6);
  assert.equal(summary.filesUpdated, 6);
  assert.equal(summary.filesSkippedNoZstd, 0);
  assert.equal(summary.turnsAdded, 11); // pi(2) + claude(2) + codex(2) + agy(2) + agy-unscoped(1) + dsh(2)
  assert.equal(summary.episodesAdded, 5); // pi(1) + claude(1) + codex(1) + agy(1) + dsh(1)
  assert.equal(summary.malformedLines, 1);

  const projectKey = resolveProjectKey(projectDir);
  const turnsTsv = readFileSync(join(episodicDir, 'projects', projectKey, 'turns-2026-12.tsv'), 'utf8');
  const episodesTsv = readFileSync(join(episodicDir, 'projects', projectKey, 'episodes-2026-12.tsv'), 'utf8');
  const unscopedTsv = readFileSync(join(episodicDir, '_unscoped', 'turns-2026-12.tsv'), 'utf8');

  // Bilateral user/assistant turns across all 5 hosts + normalized whitespace
  assert.match(turnsTsv, /\tpi:pi-12345\tuser\tPi user asks about Roscioli with newline and tab$/m);
  assert.match(turnsTsv, /\tpi:pi-12345\tassistant\tPi assistant recommends Roscioli carbonara\.$/m);
  assert.doesNotMatch(turnsTsv, /internal thoughts should not leak/);
  assert.match(turnsTsv, /\tclaude:claude-a\tuser\tClaude user asks about 记忆库 sync$/m);
  assert.match(turnsTsv, /\tclaude:claude-a\tassistant\tClaude assistant suggests checking memory-sync\.$/m);
  assert.match(turnsTsv, /\tcodex:codex-98\tuser\tCodex user asks for vitest run$/m);
  assert.match(turnsTsv, /\tcodex:codex-98\tassistant\tCodex assistant found failing test\.$/m);
  assert.doesNotMatch(turnsTsv, /developer system prompt ignored/);
  assert.match(turnsTsv, /\tagy:agy-sess\tuser\tAgy user prompt truncated example \[agy:truncated_line=2\]$/m);
  assert.match(turnsTsv, /\tagy:agy-sess\tassistant\tAgy assistant reply with command$/m);
  assert.match(turnsTsv, /\tdsh:dsh-sess\tuser\tDSH user asks about zstd logs$/m);
  assert.match(turnsTsv, /\tdsh:dsh-sess\tassistant\tDSH assistant explains zstd watermark$/m);
  assert.match(unscopedTsv, /\tagy:agy-unsc\tuser\tUnscoped agy message$/m);

  // Episode truncation (>4096 chars) + kinds/statuses + agy truncated_line=4
  assert.match(episodesTsv, /\tpi:pi-12345\ttest\tok\t\[bash\] npm test => HEAD_MARKER_.* \[TRUNCATED total=\d+B\] .*_TAIL_MARKER$/m);
  assert.match(episodesTsv, /\tclaude:claude-a\tedit\tok\t\[Edit\] lib\/memory-sync\.ts => Updated lib\/memory-sync\.ts$/m);
  assert.match(
    episodesTsv,
    /\tcodex:codex-98\ttest\tfail\t\[exec_command\] vitest run => FAIL tests\/x\.test\.ts Command exited with code 1$/m,
  );
  assert.match(episodesTsv, /\tagy:agy-sess\tcmd\tok\t\[run_command\] git status => On branch main \[agy:truncated_line=4\]$/m);
  assert.match(episodesTsv, /\tdsh:dsh-sess\tcmd\tok\t\[bash\] ls -la => total 42$/m);

  // Permissions: 0700 dirs, 0600 files
  assert.equal(statSync(episodicDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(episodicDir, 'projects', projectKey)).mode & 0o777, 0o700);
  assert.equal(statSync(join(episodicDir, 'index.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(episodicDir, 'projects', projectKey, 'turns-2026-12.tsv')).mode & 0o777, 0o600);

  // Incremental append on agy preserves exact 1-based truncated_line=5
  appendFileSync(
    agyTranscriptPath,
    `${JSON.stringify({ step_index: 4, type: 'USER_INPUT', created_at: '2026-12-04T13:05:00Z', content: 'Second truncated agy turn', truncated_fields: ['content'] })}\n`,
  );
  const incRes = runMemLog(['ingest', '--home', linkedHome, '--episodic-dir', episodicDir, '--json'], { env });
  assert.equal(incRes.status, 0, incRes.stderr);
  const incSummary = JSON.parse(incRes.stdout);
  assert.equal(incSummary.filesUpdated, 1);
  assert.equal(incSummary.filesSkipped, 5);
  assert.equal(incSummary.turnsAdded, 1);
  const turnsAfter = readFileSync(join(episodicDir, 'projects', projectKey, 'turns-2026-12.tsv'), 'utf8');
  assert.match(turnsAfter, /Second truncated agy turn \[agy:truncated_line=5\]$/m);

  // Third ingest with no changes skips everything in O(1)
  const noopRes = runMemLog(['ingest', '--home', linkedHome, '--episodic-dir', episodicDir, '--json'], { env });
  assert.equal(noopRes.status, 0, noopRes.stderr);
  const noopSummary = JSON.parse(noopRes.stdout);
  assert.equal(noopSummary.filesUpdated, 0);
  assert.equal(noopSummary.filesSkipped, 6);
});

test('gracefully skips dsh .zstd sessions with stderr diagnostic when zstd is missing from PATH', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-nozstd-');
  const home = join(base, 'home');
  const projectDir = join(base, 'repo');
  const episodicDir = join(base, 'episodic');
  const emptyBin = join(base, 'empty-bin');

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(emptyBin, { recursive: true });
  mkdirSync(join(home, '.pi/agent/sessions/p'), { recursive: true });
  mkdirSync(join(home, '.dsh/sessions/p/dsh-1'), { recursive: true });

  writeFileSync(
    join(home, '.pi/agent/sessions/p/pi.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-ok', cwd: projectDir, timestamp: '2026-12-06T09:00:00Z' }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-06T09:01:00Z', message: { role: 'user', content: 'Pi still ingests' } }),
    ].join('\n') + '\n',
  );
  writeFileSync(join(home, '.dsh/sessions/p/dsh-1/session.v4.jsonl.zstd'), 'dummy-compressed-bytes');

  const res = runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir, '--json'], {
    env: { HOME: home, PATH: emptyBin },
  });
  assert.equal(res.status, 0, `expected graceful exit 0, got ${res.status}: ${res.stderr}`);
  assert.match(res.stderr, /zstd.*not found.*skipping|skipped 1 dsh/i);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.filesSkippedNoZstd, 1);
  assert.equal(parsed.turnsAdded, 1);
});

test('handles partial trailing JSONL lines safely and deduplicates on truncation/rewrite replay (JSONL and zstd)', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-watermark-');
  const home = join(base, 'home');
  const projectDir = join(base, 'repo');
  const episodicDir = join(base, 'episodic');
  const fakeBin = createFakeZstdBin(base);

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.pi/agent/sessions/p'), { recursive: true });
  mkdirSync(join(home, '.dsh/sessions/p/dsh-trunc'), { recursive: true });

  const piFile = join(home, '.pi/agent/sessions/p/live.jsonl');
  const header = JSON.stringify({ type: 'session', id: 'pi-live1', cwd: projectDir, timestamp: '2026-12-07T08:00:00Z' });
  const turn1 = JSON.stringify({
    type: 'message',
    timestamp: '2026-12-07T08:01:00Z',
    message: { role: 'user', content: 'Turn one complete' },
  });
  const turn2Full = JSON.stringify({
    type: 'message',
    timestamp: '2026-12-07T08:02:00Z',
    message: { role: 'assistant', content: 'Turn two arrives later' },
  });
  const splitAt = Math.floor(turn2Full.length / 2);

  // Write complete header + turn1 + INCOMPLETE turn2 (no trailing newline)
  writeFileSync(piFile, `${header}\n${turn1}\n${turn2Full.slice(0, splitAt)}`);

  const r1 = runMemLog(['ingest', '--home', home, '--hosts', 'pi', '--episodic-dir', episodicDir, '--json']);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(JSON.parse(r1.stdout).turnsAdded, 1);

  const projectKey = resolveProjectKey(projectDir);
  const turnsFile = join(episodicDir, 'projects', projectKey, 'turns-2026-12.tsv');
  assert.equal(readFileSync(turnsFile, 'utf8').trim().split('\n').length, 1);

  // Complete turn2 + newline and re-ingest
  appendFileSync(piFile, `${turn2Full.slice(splitAt)}\n`);
  const r2 = runMemLog(['ingest', '--home', home, '--hosts', 'pi', '--episodic-dir', episodicDir, '--json']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(JSON.parse(r2.stdout).turnsAdded, 1);
  assert.equal(readFileSync(turnsFile, 'utf8').trim().split('\n').length, 2);

  // Truncate/rewrite file to smaller size: keep turn1 + add turn3 (turn2 dropped)
  const turn3 = JSON.stringify({
    type: 'message',
    timestamp: '2026-12-07T08:05:00Z',
    message: { role: 'user', content: 'Turn three fresh' },
  });
  writeFileSync(piFile, `${header}\n${turn1}\n${turn3}\n`);
  const later = new Date(Date.now() + 2_000);
  utimesSync(piFile, later, later);

  const r3 = runMemLog(['ingest', '--home', home, '--hosts', 'pi', '--episodic-dir', episodicDir, '--json']);
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(JSON.parse(r3.stdout).turnsAdded, 1);
  const linesAfterReplay = readFileSync(turnsFile, 'utf8').trim().split('\n');
  assert.equal(linesAfterReplay.length, 3);
  assert.equal(linesAfterReplay.filter((l) => l.includes('Turn one complete')).length, 1);
  assert.equal(linesAfterReplay.filter((l) => l.includes('Turn three fresh')).length, 1);

  // DSH zstd line-count reset + dedup
  const dshFile = join(home, '.dsh/sessions/p/dsh-trunc/session.v4.jsonl.zstd');
  const dshHeader = JSON.stringify({ type: 'session', id: 'dsh-tr01', cwd: projectDir, createdAt: Date.parse('2026-12-07T09:00:00Z') });
  const dshU1 = JSON.stringify({ type: 'user/message', time: Date.parse('2026-12-07T09:01:00Z'), data: { content: 'DSH one' } });
  const dshU2 = JSON.stringify({ type: 'user/message', time: Date.parse('2026-12-07T09:02:00Z'), data: { content: 'DSH two' } });
  const dshU3 = JSON.stringify({ type: 'user/message', time: Date.parse('2026-12-07T09:03:00Z'), data: { content: 'DSH three' } });
  writeFileSync(dshFile, `${dshHeader}\n${dshU1}\n${dshU2}\n${dshU3}\n`);
  const fakeEnv = { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` };

  const d1 = runMemLog(['ingest', '--home', home, '--hosts', 'dsh', '--episodic-dir', episodicDir, '--json'], { env: fakeEnv });
  assert.equal(d1.status, 0, d1.stderr);
  assert.equal(JSON.parse(d1.stdout).turnsAdded, 3);

  // Rewrite with fewer lines: dshU1 (existing) + dshU4 (new)
  const dshU4 = JSON.stringify({ type: 'user/message', time: Date.parse('2026-12-07T09:04:00Z'), data: { content: 'DSH four' } });
  writeFileSync(dshFile, `${dshHeader}\n${dshU1}\n${dshU4}\n`);
  const evenLater = new Date(Date.now() + 4_000);
  utimesSync(dshFile, evenLater, evenLater);

  const d2 = runMemLog(['ingest', '--home', home, '--hosts', 'dsh', '--episodic-dir', episodicDir, '--json'], { env: fakeEnv });
  assert.equal(d2.status, 0, d2.stderr);
  assert.equal(JSON.parse(d2.stdout).turnsAdded, 1);
  const allTurns = readFileSync(turnsFile, 'utf8').trim().split('\n');
  assert.equal(allTurns.filter((l) => l.includes('DSH one')).length, 1);
  assert.equal(allTurns.filter((l) => l.includes('DSH four')).length, 1);
});

test('isolates self-search outputs with [MEM_SEARCH_OMITTED ...] and redacts secrets before writing to TSV', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-safety-');
  const home = join(base, 'home');
  const projectDir = join(base, 'repo');
  const episodicDir = join(base, 'episodic');

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.pi/agent/sessions/p'), { recursive: true });

  const rawOpenAi = 'sk-secretvalue1234567890abcdef';
  const rawGh = 'github_pat_1234567890abcdefghijklmnop';
  const rawUrlCred = 'https://deploy:topsecret99@repo.internal/app.git';

  writeFileSync(
    join(home, '.pi/agent/sessions/p/safety.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-safe1', cwd: projectDir, timestamp: '2026-12-08T10:00:00Z' }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T10:01:00Z',
        message: { role: 'user', content: `Use token ${rawOpenAi} and clone ${rawUrlCred} with ?key=ok` },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T10:02:00Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: `Assistant mentions ${rawGh}` },
            {
              type: 'toolCall',
              id: 'c1',
              name: 'bash',
              arguments: { command: 'node ~/.agents/skills/hindsight/scripts/hindsight.ts recall --format compact' },
            },
            {
              type: 'toolCall',
              id: 'c2',
              name: 'bash',
              arguments: { command: 'node ~/.agents/skills/hindsight/scripts/mem-log.ts search "vault|记忆库" --limit 30' },
            },
            { type: 'toolCall', id: 'c3', name: 'bash', arguments: { command: `rg "Roscioli" ${episodicDir}/projects/` } },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T10:03:00Z',
        message: {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'bash',
          isError: false,
          content:
            '[project:pinned:abcd1234 2026-12-01] SUPER_POLLUTING_RECALL_LINE_1\n[global:normal:efgh5678 2026-12-02] SUPER_POLLUTING_RECALL_LINE_2',
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T10:04:00Z',
        message: {
          role: 'toolResult',
          toolCallId: 'c2',
          toolName: 'bash',
          isError: false,
          content:
            'turns-2026-12.tsv#seq1 | 2026-12-01 10:00 | pi:1234 | user | RECURSIVE_MEM_LOG_POLLUTION\n{"total_hits":7,"shown":1,"truncated":true}',
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T10:05:00Z',
        message: {
          role: 'toolResult',
          toolCallId: 'c3',
          toolName: 'bash',
          isError: false,
          content: 'turns-2026-12.tsv:1:EPISODIC_RG_POLLUTION_BODY',
        },
      }),
    ].join('\n') + '\n',
  );

  const res = runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir, '--json']);
  assert.equal(res.status, 0, res.stderr);

  const projectKey = resolveProjectKey(projectDir);
  const turnsTsv = readFileSync(join(episodicDir, 'projects', projectKey, 'turns-2026-12.tsv'), 'utf8');
  const episodesTsv = readFileSync(join(episodicDir, 'projects', projectKey, 'episodes-2026-12.tsv'), 'utf8');

  // Secrets redacted before hitting disk
  assert.doesNotMatch(turnsTsv, new RegExp(rawOpenAi));
  assert.doesNotMatch(turnsTsv, new RegExp(rawGh));
  assert.doesNotMatch(turnsTsv, /deploy:topsecret99/);
  assert.match(turnsTsv, /\[SECRET_REDACTED:openai-style key\]/);
  assert.match(turnsTsv, /\[SECRET_REDACTED:GitHub fine-grained token\]/);
  assert.match(turnsTsv, /\[SECRET_REDACTED:URL with embedded credentials\]repo\.internal\/app\.git/);
  assert.match(turnsTsv, /\?key=ok/);

  // Self-search outputs replaced by placeholders; polluted bodies never persisted
  assert.doesNotMatch(episodesTsv, /SUPER_POLLUTING_RECALL_LINE/);
  assert.doesNotMatch(episodesTsv, /RECURSIVE_MEM_LOG_POLLUTION/);
  assert.doesNotMatch(episodesTsv, /EPISODIC_RG_POLLUTION_BODY/);
  assert.match(episodesTsv, /\[MEM_SEARCH_OMITTED tool=hindsight subcmd=recall query="" hits=2\]/);
  assert.match(episodesTsv, /\[MEM_SEARCH_OMITTED tool=mem-log subcmd=search query="vault\|记忆库" hits=7\]/);
  assert.match(episodesTsv, /\[MEM_SEARCH_OMITTED tool=rg subcmd=search query="Roscioli" hits=1\]/);
});

test('read subcommands are strictly zero-write and lock-free by default, emit staleness hint, and support --refresh', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-readonly-');
  const home = join(base, 'home');
  const projectDir = join(base, 'repo');
  const episodicDir = join(base, 'episodic');

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.pi/agent/sessions/p'), { recursive: true });
  const piFile = join(home, '.pi/agent/sessions/p/s1.jsonl');
  writeFileSync(
    piFile,
    [
      JSON.stringify({ type: 'session', id: 'pi-ro1', cwd: projectDir, timestamp: '2026-12-08T01:00:00Z' }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T01:01:00Z',
        message: { role: 'user', content: 'Initial searchable phrase' },
      }),
    ].join('\n') + '\n',
  );

  // Before any ingest: episodicDir does not even exist -> read commands MUST NOT create it or any lock
  for (const args of [
    ['search', 'Initial', '--dir', projectDir, '--home', home, '--episodic-dir', episodicDir],
    ['read', '--dir', projectDir, '--home', home, '--episodic-dir', episodicDir],
    ['stats', 'Initial', '--dir', projectDir, '--home', home, '--episodic-dir', episodicDir],
    ['status', '--dir', projectDir, '--home', home, '--episodic-dir', episodicDir],
  ]) {
    const res = runMemLog(args);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(episodicDir), false, `read command ${args[0]} must not create episodicDir`);
    assert.match(res.stderr, /mem-log: 1 session\(s\) have uningested updates/);
  }

  // Now ingest once
  assert.equal(runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir]).status, 0);

  // Append a new turn to host source without ingesting
  appendFileSync(
    piFile,
    `${JSON.stringify({ type: 'message', timestamp: '2026-12-08T02:00:00Z', message: { role: 'assistant', content: 'Fresh uningested update' } })}\n`,
  );

  const beforeSnap = snapshotTree(episodicDir);
  for (const args of [
    ['search', 'Initial', '--dir', projectDir, '--home', home, '--episodic-dir', episodicDir],
    ['read', '--tail', '5', '--dir', projectDir, '--home', home, '--episodic-dir', episodicDir],
    ['stats', 'Initial', '--dir', projectDir, '--home', home, '--episodic-dir', episodicDir],
    ['status', '--dir', projectDir, '--home', home, '--episodic-dir', episodicDir],
  ]) {
    const res = runMemLog(args);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /mem-log: 1 session\(s\) have uningested updates/);
    assert.deepEqual(snapshotTree(episodicDir), beforeSnap, `read command ${args[0]} mutated episodicDir`);
  }

  // With --refresh, search ingests first and finds the fresh update
  const refreshed = runMemLog([
    'search',
    'Fresh uningested',
    '--refresh',
    '--dir',
    projectDir,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.equal(JSON.parse(refreshed.stdout).total_hits, 1);

  // Subsequent status reports 0 uningested and no staleness hint
  const statusAfter = runMemLog(['status', '--dir', projectDir, '--home', home, '--episodic-dir', episodicDir, '--json']);
  assert.equal(statusAfter.status, 0, statusAfter.stderr);
  assert.equal(statusAfter.stderr, '');
  assert.equal(JSON.parse(statusAfter.stdout).uningestedSources, 0);
});

test('prune --before deletes only older monthly shards, preserves logical seq and source files, and read returns [PRUNED_SHARD]', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-prune-');
  const home = join(base, 'home');
  const projectDir = join(base, 'repo');
  const episodicDir = join(base, 'episodic');

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.pi/agent/sessions/p'), { recursive: true });
  const piFile = join(home, '.pi/agent/sessions/p/multi-month.jsonl');
  const initialSource =
    [
      JSON.stringify({ type: 'session', id: 'pi-mon1', cwd: projectDir, timestamp: '2026-01-15T10:00:00Z' }),
      JSON.stringify({ type: 'message', timestamp: '2026-01-15T10:01:00Z', message: { role: 'user', content: 'January turn 1' } }),
      JSON.stringify({ type: 'message', timestamp: '2026-06-10T10:01:00Z', message: { role: 'user', content: 'June turn 2' } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-01T10:01:00Z', message: { role: 'assistant', content: 'December turn 3' } }),
    ].join('\n') + '\n';
  writeFileSync(piFile, initialSource);

  assert.equal(runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir]).status, 0);
  const projectKey = resolveProjectKey(projectDir);
  const projEpDir = join(episodicDir, 'projects', projectKey);

  const janPath = join(projEpDir, 'turns-2026-01.tsv');
  const junPath = join(projEpDir, 'turns-2026-06.tsv');
  const decPath = join(projEpDir, 'turns-2026-12.tsv');
  assert.equal(existsSync(janPath), true);
  const junBefore = readFileSync(junPath, 'utf8');
  const decBefore = readFileSync(decPath, 'utf8');
  assert.ok(junBefore.startsWith('2\t'));
  assert.ok(decBefore.startsWith('3\t'));

  const pruneRes = runMemLog(['prune', '--before', '2026-06', '--dir', projectDir, '--episodic-dir', episodicDir, '--json']);
  assert.equal(pruneRes.status, 0, pruneRes.stderr);
  const pruneOut = JSON.parse(pruneRes.stdout);
  assert.equal(pruneOut.deletedCount, 1);

  assert.equal(existsSync(janPath), false);
  assert.equal(readFileSync(junPath, 'utf8'), junBefore);
  assert.equal(readFileSync(decPath, 'utf8'), decBefore);
  assert.equal(readFileSync(piFile, 'utf8'), initialSource);

  // Reading pruned shard explicitly returns [PRUNED_SHARD]
  const readPrunedText = runMemLog([
    'read',
    '--file',
    'turns',
    '--shard',
    '2026-01',
    '--dir',
    projectDir,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
  ]);
  assert.equal(readPrunedText.status, 0, readPrunedText.stderr);
  assert.match(readPrunedText.stdout, /\[PRUNED_SHARD\]/);

  const readPrunedJson = runMemLog([
    'read',
    '--file',
    'turns',
    '--shard',
    '2026-01',
    '--dir',
    projectDir,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(readPrunedJson.status, 0);
  assert.equal(JSON.parse(readPrunedJson.stdout).pruned, true);

  // Reading seq 1 without --shard also detects pruned seq cleanly
  const readPrunedSeq = runMemLog([
    'read',
    '--from-seq',
    '1',
    '--to-seq',
    '1',
    '--dir',
    projectDir,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
  ]);
  assert.equal(readPrunedSeq.status, 0);
  assert.match(readPrunedSeq.stdout, /\[PRUNED_SHARD\]/);

  // New ingest continues monotonic seq at 4 (never renumbers)
  appendFileSync(
    piFile,
    `${JSON.stringify({ type: 'message', timestamp: '2026-12-09T10:01:00Z', message: { role: 'user', content: 'December turn 4' } })}\n`,
  );
  assert.equal(runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir]).status, 0);
  const decAfter = readFileSync(decPath, 'utf8');
  assert.match(decAfter, /^4\t2026-12-09 10:01\t.*December turn 4$/m);
});

test('search compact truncation metadata, bilingual regex, read ranges/100-cap, stats, date arithmetic, and symlinked TMPDIR', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-query-');
  const realTmp = join(base, 'real-tmp');
  const linkedTmp = join(base, 'linked-tmp');
  mkdirSync(realTmp, { recursive: true });
  symlinkSync(realTmp, linkedTmp, 'dir');

  const home = join(linkedTmp, 'home');
  const realProject = join(realTmp, 'repo-beta');
  const linkedProject = join(linkedTmp, 'repo-beta');
  const episodicDir = join(linkedTmp, 'episodic');

  mkdirSync(realProject, { recursive: true });
  mkdirSync(join(home, '.pi/agent/sessions/p'), { recursive: true });

  const longPrefix = 'P'.repeat(200);
  const longSuffix = 'S'.repeat(200);
  const rows: string[] = [
    JSON.stringify({ type: 'session', id: 'pi-q1234', cwd: realProject, timestamp: '2026-12-01T00:00:00Z' }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-01T10:00:00Z',
      message: { role: 'user', content: `${longPrefix} 记忆库 config details ${longSuffix}` },
    }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-02T10:00:00Z',
      message: { role: 'assistant', content: 'The vault sync uses memory-sync lattice merge.' },
    }),
  ];
  // Add 115 turns to verify hard cap 100 in read
  for (let i = 1; i <= 115; i += 1) {
    rows.push(
      JSON.stringify({
        type: 'message',
        timestamp: `2026-12-03T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`,
        message: { role: i % 2 === 0 ? 'assistant' : 'user', content: `Bulk turn number ${i} about vault` },
      }),
    );
  }
  writeFileSync(join(home, '.pi/agent/sessions/p/bulk.jsonl'), `${rows.join('\n')}\n`);

  const origTmpdir = process.env.TMPDIR;
  t.onTestFinished(() => {
    if (origTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = origTmpdir;
  });
  process.env.TMPDIR = linkedTmp;

  assert.equal(runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir]).status, 0);

  // Symlinked --dir matches realProject key
  const searchBilingual = runMemLog([
    'search',
    '记忆库|memory-sync',
    '--dir',
    linkedProject,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--mode',
    'compact',
  ]);
  assert.equal(searchBilingual.status, 0, searchBilingual.stderr);
  const outLines = searchBilingual.stdout.trim().split('\n');
  assert.equal(outLines.length, 3); // 2 hits + 1 JSON footer
  assert.match(outLines[0], /^turns-2026-12\.tsv#seq1 \| 2026-12-01 10:00 \| pi:pi-q1234 \| user \| \.\.\./);
  assert.ok(outLines[0].length < 360, 'compact snippet should project ±120 chars around match');
  assert.deepEqual(JSON.parse(outLines[2]), { total_hits: 2, shown: 2, truncated: false });

  // Truncation metadata when --limit is smaller than total_hits
  const searchTrunc = runMemLog([
    'search',
    'vault',
    '--dir',
    linkedProject,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--limit',
    '5',
    '--json',
  ]);
  assert.equal(searchTrunc.status, 0, searchTrunc.stderr);
  const truncJson = JSON.parse(searchTrunc.stdout);
  assert.equal(truncJson.total_hits, 116);
  assert.equal(truncJson.shown, 5);
  assert.equal(truncJson.truncated, true);

  // Role & date filtering
  const searchRoleDate = runMemLog([
    'search',
    'vault|记忆库',
    '--role',
    'assistant',
    '--since',
    '2026-12-02',
    '--until',
    '2026-12-02',
    '--dir',
    linkedProject,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(searchRoleDate.status, 0);
  assert.equal(JSON.parse(searchRoleDate.stdout).total_hits, 1);

  // Read: --around-seq & --radius
  const readAround = runMemLog([
    'read',
    '--file',
    'turns',
    '--shard',
    '2026-12',
    '--around-seq',
    '10',
    '--radius',
    '2',
    '--dir',
    linkedProject,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(readAround.status, 0);
  const aroundData = JSON.parse(readAround.stdout);
  assert.deepEqual(
    aroundData.entries.map((e: { seq: number }) => e.seq),
    [8, 9, 10, 11, 12],
  );

  // Read: hard entry cap of 100
  const readCapped = runMemLog([
    'read',
    '--file',
    'turns',
    '--from-seq',
    '1',
    '--to-seq',
    '117',
    '--max-chars',
    '500000',
    '--dir',
    linkedProject,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(readCapped.status, 0);
  const cappedData = JSON.parse(readCapped.stdout);
  assert.equal(cappedData.total_in_range, 117);
  assert.equal(cappedData.shown, 100);
  assert.equal(cappedData.truncated, true);

  // Stats --by day & --by role
  const statsDay = runMemLog([
    'stats',
    'vault|记忆库',
    '--by',
    'day',
    '--dir',
    linkedProject,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(statsDay.status, 0);
  const statsDayData = JSON.parse(statsDay.stdout);
  assert.equal(statsDayData.total_hits, 117);
  assert.deepEqual(statsDayData.groups, [
    { key: '2026-12-01', count: 1 },
    { key: '2026-12-02', count: 1 },
    { key: '2026-12-03', count: 115 },
  ]);

  const statsRole = runMemLog([
    'stats',
    'vault|记忆库',
    '--by',
    'role',
    '--dir',
    linkedProject,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(statsRole.status, 0);
  assert.deepEqual(JSON.parse(statsRole.stdout).groups, [
    { key: 'user', count: 59 },
    { key: 'assistant', count: 58 },
  ]);

  // Date arithmetic (window + month-end clamping + diff + invalid calendar date)
  const wDays = runMemLog(['date', 'window', '--ref', '2026-12-09', '--offset', '-14d']);
  assert.equal(wDays.status, 0, wDays.stderr);
  assert.deepEqual(JSON.parse(wDays.stdout), {
    ref: '2026-12-09',
    target: '2026-11-25',
    start: '2026-11-25',
    end: '2026-12-09',
  });

  const wWeeks = runMemLog(['date', 'window', '--ref', '2026-12-09', '--offset', '+2w']);
  assert.equal(wWeeks.status, 0);
  assert.deepEqual(JSON.parse(wWeeks.stdout), {
    ref: '2026-12-09',
    target: '2026-12-23',
    start: '2026-12-09',
    end: '2026-12-23',
  });

  const wMonths = runMemLog(['date', 'window', '--ref', '2026-01-31', '--offset', '+1m']);
  assert.equal(wMonths.status, 0);
  assert.deepEqual(JSON.parse(wMonths.stdout), {
    ref: '2026-01-31',
    target: '2026-02-28',
    start: '2026-01-31',
    end: '2026-02-28',
  });

  const diffRes = runMemLog(['date', 'diff', '2026-10-03', '2026-12-09']);
  assert.equal(diffRes.status, 0);
  assert.deepEqual(JSON.parse(diffRes.stdout), {
    from: '2026-10-03',
    to: '2026-12-09',
    days: 67,
    weeks: 9.57,
  });

  const invalidDate = runMemLog(['date', 'diff', '2026-02-30', '2026-03-01']);
  assert.equal(invalidDate.status, 2);

  // Status summary
  const statusRes = runMemLog(['status', '--dir', linkedProject, '--home', home, '--episodic-dir', episodicDir, '--json']);
  assert.equal(statusRes.status, 0);
  const statusData = JSON.parse(statusRes.stdout);
  assert.equal(statusData.totals.projects, 1);
  assert.equal(statusData.totals.turns, 117);
  assert.equal(statusData.totals.turnShards, 1);
  assert.equal(statusData.totals.firstDate, '2026-12-01');
  assert.equal(statusData.totals.lastDate, '2026-12-03');
  assert.equal(statusData.uningestedSources, 0);
});

test('honors KITTO_HOME and per-host env overrides without --home/--episodic-dir and supports ingest --rebuild', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-env-');
  const kittoHome = join(base, 'kitto-home');
  const emptyHome = join(base, 'empty-home');
  const projectDir = join(base, 'proj');
  const piDir = join(base, 'custom-pi-sessions');
  const dshHome = join(base, 'custom-dsh');
  const fakeBin = createFakeZstdBin(base);

  mkdirSync(emptyHome, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(piDir, { recursive: true });
  mkdirSync(join(dshHome, 'sessions', 'p', 'dsh-env-1'), { recursive: true });

  writeFileSync(
    join(piDir, 's.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-env1', cwd: projectDir, timestamp: '2026-12-09T01:00:00Z' }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-09T01:01:00Z', message: { role: 'user', content: 'Env override pi turn' } }),
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(dshHome, 'sessions', 'p', 'dsh-env-1', 'session.v4.jsonl.zstd'),
    [
      JSON.stringify({ type: 'session', id: 'dsh-env1', cwd: projectDir, createdAt: Date.parse('2026-12-09T01:02:00Z') }),
      JSON.stringify({ type: 'user/message', time: Date.parse('2026-12-09T01:03:00Z'), data: { content: 'Env override dsh turn' } }),
    ].join('\n') + '\n',
  );

  const env: NodeJS.ProcessEnv = {
    HOME: emptyHome,
    KITTO_HOME: kittoHome,
    PI_SESSION_DIR: piDir,
    DSH_HOME: dshHome,
    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
  };

  const r1 = runMemLog(['ingest', '--hosts', 'pi,dsh', '--json'], { env });
  assert.equal(r1.status, 0, r1.stderr);
  const s1 = JSON.parse(r1.stdout);
  assert.equal(s1.episodicDir, join(kittoHome, 'episodic'));
  assert.equal(s1.turnsAdded, 2);

  // --rebuild resets counters and re-ingests cleanly without duplicating rows
  const r2 = runMemLog(['ingest', '--rebuild', '--hosts', 'pi,dsh', '--json'], { env });
  assert.equal(r2.status, 0, r2.stderr);
  const s2 = JSON.parse(r2.stdout);
  assert.equal(s2.mode, 'rebuild');
  assert.equal(s2.turnsAdded, 2);

  const statusRes = runMemLog(['status', '--hosts', 'pi,dsh', '--json'], { env });
  assert.equal(statusRes.status, 0, statusRes.stderr);
  assert.equal(JSON.parse(statusRes.stdout).totals.turns, 2);
});
