import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { detectSelfSearchPlaceholder, truncateEpisodeSummary } from '../skills/hindsight/lib/host-parsers.ts';
import {
  applyMicroSkillOps,
  buildDistillPrompt,
  jaccardSimilarity,
  pairFlawedWithGrounded,
  renderMicroSkills,
  tokenizeForJaccard,
  validateMicroSkills,
} from '../skills/hindsight/lib/micro-skills.ts';
import type { RecallTrace } from '../skills/hindsight/lib/micro-skills.ts';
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

function createFakeZstdBin(base: string, exitCode = 0): string {
  const bin = join(base, exitCode === 0 ? 'fake-zstd-bin' : `fake-zstd-bin-rc${exitCode}`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'zstd'),
    `#!/bin/sh\n'${process.execPath.replaceAll("'", "'\\''")}' -e 'const fs=require("node:fs");process.stdout.write(fs.readFileSync(process.argv[1]))' "$2"\nexit ${exitCode}\n`,
    { mode: 0o755 },
  );
  return bin;
}

function writeAgyConversationSummariesDb(agyHome: string, entries: ReadonlyArray<{ id: string; workspacePaths: string[] }>): void {
  mkdirSync(agyHome, { recursive: true });
  const dbPath = join(agyHome, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text NOT NULL)');
    const stmt = db.prepare('INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)');
    for (const entry of entries) {
      const uris = entry.workspacePaths.map((p) => pathToFileURL(p).href);
      stmt.run(entry.id, JSON.stringify(uris));
    }
  } finally {
    db.close();
  }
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

  // Full PEM private key body (not just the header) must be redacted
  const pem = 'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA_SECRET_PEM_BODY_LINE\n-----END RSA PRIVATE KEY-----\nafter';
  const redactedPem = redactSecrets(pem);
  assert.equal(redactedPem, 'before\n[SECRET_REDACTED:private key]\nafter');
  assert.ok(!redactedPem.includes('SECRET_PEM_BODY_LINE'));

  // Ordinary query parameters, hyphenated words ending in sk-, and bare-user SSH URLs are NOT flagged
  const prose =
    'See https://docs.example.com/api?key=demo&token=abc, branch feat/task-model-routing-v2, flask-sqlalchemy-integration, and ssh://git@github.com/org/repo.git.';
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

  // 4. AGY fixture using real agy row shapes (conversation_summaries.db for workspace_uris + double-JSON-encoded args + truncated_fields)
  writeAgyConversationSummariesDb(join(realHome, '.gemini/antigravity-cli'), [{ id: 'agy-sess-1234', workspacePaths: [projectDir] }]);
  const agyTranscriptPath = join(realHome, '.gemini/antigravity-cli/brain/agy-sess-1234/.system_generated/logs/transcript.jsonl');
  writeFileSync(
    agyTranscriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-04T13:01:00Z',
        content: 'Agy user prompt truncated example',
        truncated_fields: ['content'],
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T13:02:00Z',
        model: 'gemini-4-neon-high',
        thinking: 'internal agy thinking must not leak',
        content: 'Agy assistant reply with command',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"git status"', WaitMsBeforeAsync: '5000', toolSummary: '"Git status"' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T13:03:00Z',
        content: 'Created At: 2026-12-04T13:03:00Z\nCompleted At: 2026-12-04T13:03:01Z\nCommand exited with code 0.\n\nOn branch main',
        truncated_fields: ['content'],
      }),
    ].join('\n') + '\n',
  );

  // 4b. AGY session absent from conversation_summaries.db -> _unscoped
  writeFileSync(
    join(realHome, '.gemini/antigravity-cli/brain/agy-unscoped-99/.system_generated/logs/transcript.jsonl'),
    `${JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-04T14:00:00Z',
      content: 'Unscoped agy message',
    })}\n`,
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

  const agyHomeDir = join(realHome, '.gemini/antigravity-cli');
  const agyHomeEntriesBefore = readdirSync(agyHomeDir).sort();
  const ingestRes = runMemLog(['ingest', '--home', linkedHome, '--episodic-dir', episodicDir, '--json'], { env });
  assert.equal(ingestRes.status, 0, ingestRes.stderr);
  // Ingest must never create -shm/-wal or mutate files inside host home directories
  assert.deepEqual(readdirSync(agyHomeDir).sort(), agyHomeEntriesBefore);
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
  assert.match(turnsTsv, /\tagy:agy-sess\tuser\tAgy user prompt truncated example \[agy:truncated_line=1\]$/m);
  assert.match(turnsTsv, /\tagy:agy-sess\tassistant\tAgy assistant reply with command$/m);
  assert.doesNotMatch(turnsTsv, /internal agy thinking must not leak/);
  assert.match(turnsTsv, /\tdsh:dsh-sess\tuser\tDSH user asks about zstd logs$/m);
  assert.match(turnsTsv, /\tdsh:dsh-sess\tassistant\tDSH assistant explains zstd watermark$/m);
  assert.match(unscopedTsv, /\tagy:agy-unsc\tuser\tUnscoped agy message$/m);

  // Episode truncation (>4096 chars) + kinds/statuses + agy unquoted double-JSON CommandLine + truncated_line=3
  assert.match(episodesTsv, /\tpi:pi-12345\ttest\tok\t\[bash\] npm test => HEAD_MARKER_.* \[TRUNCATED total=\d+B\] .*_TAIL_MARKER$/m);
  assert.match(episodesTsv, /\tclaude:claude-a\tedit\tok\t\[Edit\] lib\/memory-sync\.ts => Updated lib\/memory-sync\.ts$/m);
  assert.match(
    episodesTsv,
    /\tcodex:codex-98\ttest\tfail\t\[exec_command\] vitest run => FAIL tests\/x\.test\.ts Command exited with code 1$/m,
  );
  assert.match(episodesTsv, /\tagy:agy-sess\tcmd\tok\t\[run_command\] git status => .*On branch main \[agy:truncated_line=3\]$/m);
  assert.match(episodesTsv, /\tdsh:dsh-sess\tcmd\tok\t\[bash\] ls -la => total 42$/m);

  // Permissions: 0700 dirs, 0600 files
  assert.equal(statSync(episodicDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(episodicDir, 'projects', projectKey)).mode & 0o777, 0o700);
  assert.equal(statSync(join(episodicDir, 'index.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(episodicDir, 'projects', projectKey, 'turns-2026-12.tsv')).mode & 0o777, 0o600);

  // Incremental append on agy preserves exact 1-based truncated_line=4
  appendFileSync(
    agyTranscriptPath,
    `${JSON.stringify({
      step_index: 3,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-04T13:05:00Z',
      content: 'Second truncated agy turn',
      truncated_fields: ['content'],
    })}\n`,
  );
  const incRes = runMemLog(['ingest', '--home', linkedHome, '--episodic-dir', episodicDir, '--json'], { env });
  assert.equal(incRes.status, 0, incRes.stderr);
  const incSummary = JSON.parse(incRes.stdout);
  assert.equal(incSummary.filesUpdated, 1);
  assert.equal(incSummary.filesSkipped, 5);
  assert.equal(incSummary.turnsAdded, 1);
  const turnsAfter = readFileSync(join(episodicDir, 'projects', projectKey, 'turns-2026-12.tsv'), 'utf8');
  assert.match(turnsAfter, /Second truncated agy turn \[agy:truncated_line=4\]$/m);

  // Third ingest with no changes skips everything in O(1)
  const noopRes = runMemLog(['ingest', '--home', linkedHome, '--episodic-dir', episodicDir, '--json'], { env });
  assert.equal(noopRes.status, 0, noopRes.stderr);
  const noopSummary = JSON.parse(noopRes.stdout);
  assert.equal(noopSummary.filesUpdated, 0);
  assert.equal(noopSummary.filesSkipped, 6);

  // Default search does not mix _unscoped, emits helpful stderr hint when 0 project hits exist, and --include-unscoped returns _unscoped hits
  const unscopedMiss = runMemLog([
    'search',
    'Unscoped agy message',
    '--dir',
    projectDir,
    '--home',
    linkedHome,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(unscopedMiss.status, 0, unscopedMiss.stderr);
  assert.equal(JSON.parse(unscopedMiss.stdout).total_hits, 0);
  assert.match(unscopedMiss.stderr, /exist in _unscoped; pass --include-unscoped/);

  const unscopedHit = runMemLog([
    'search',
    'Unscoped agy message',
    '--dir',
    projectDir,
    '--include-unscoped',
    '--home',
    linkedHome,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(unscopedHit.status, 0, unscopedHit.stderr);
  const unscopedJson = JSON.parse(unscopedHit.stdout);
  assert.equal(unscopedJson.total_hits, 1);
  assert.equal(unscopedJson.hits[0].project, '_unscoped');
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

  // Symlinked --dir matches realProject key (default order is newest-first)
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
  assert.match(outLines[0], /^turns-2026-12\.tsv#seq2 \| 2026-12-02 10:00 \| pi:pi-q1234 \| assistant \|/);
  assert.match(outLines[1], /^turns-2026-12\.tsv#seq1 \| 2026-12-01 10:00 \| pi:pi-q1234 \| user \| \.\.\./);
  assert.ok(outLines[1].length < 360, 'compact snippet should project ±120 chars around match');
  assert.deepEqual(JSON.parse(outLines[2]), { total_hits: 2, shown: 2, truncated: false });

  // Truncation metadata when --limit is smaller than total_hits (newest-first default + --offset + --order oldest)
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
  assert.equal(truncJson.order, 'newest');
  assert.equal(truncJson.offset, 0);
  assert.equal(truncJson.total_hits, 116);
  assert.equal(truncJson.shown, 5);
  assert.equal(truncJson.truncated, true);
  assert.equal(truncJson.hits[0].seq, 117); // newest hit first

  const searchPaged = runMemLog([
    'search',
    'vault',
    '--dir',
    linkedProject,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--order',
    'oldest',
    '--offset',
    '2',
    '--limit',
    '3',
    '--json',
  ]);
  assert.equal(searchPaged.status, 0, searchPaged.stderr);
  const pagedJson = JSON.parse(searchPaged.stdout);
  assert.equal(pagedJson.order, 'oldest');
  assert.equal(pagedJson.offset, 2);
  assert.deepEqual(
    pagedJson.hits.map((h: { seq: number }) => h.seq),
    [4, 5, 6],
  );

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

test('zstd trailing partial line or non-zero exit never advances watermark past incomplete line', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-zstd-partial-');
  const home = join(base, 'home');
  const projectDir = join(base, 'repo');
  const episodicDir = join(base, 'episodic');
  const okBin = createFakeZstdBin(base, 0);
  const errBin = createFakeZstdBin(base, 1);

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.dsh/sessions/p/dsh-partial-1'), { recursive: true });
  mkdirSync(join(home, '.dsh/sessions/p/dsh-partial-2'), { recursive: true });

  const hdr = JSON.stringify({ type: 'session', id: 'dsh-p1', cwd: projectDir, createdAt: Date.parse('2026-12-08T10:00:00Z') });
  const u1 = JSON.stringify({ type: 'user/message', time: Date.parse('2026-12-08T10:01:00Z'), data: { content: 'ZLINE one' } });
  const u2 = JSON.stringify({ type: 'user/message', time: Date.parse('2026-12-08T10:02:00Z'), data: { content: 'ZLINE two' } });
  const u3 = JSON.stringify({ type: 'user/message', time: Date.parse('2026-12-08T10:03:00Z'), data: { content: 'ZLINE three' } });

  // Case 1: unterminated trailing partial line (no '\n', status=0)
  const dshFile1 = join(home, '.dsh/sessions/p/dsh-partial-1/session.v4.jsonl.zstd');
  writeFileSync(dshFile1, `${hdr}\n${u1}\n${u2.slice(0, Math.floor(u2.length / 2))}`);

  const okEnv = { ...process.env, PATH: `${okBin}:${process.env.PATH ?? ''}` };
  const r1 = runMemLog(['ingest', '--home', home, '--hosts', 'dsh', '--episodic-dir', episodicDir, '--json'], { env: okEnv });
  assert.equal(r1.status, 0, r1.stderr);
  const s1 = JSON.parse(r1.stdout);
  assert.equal(s1.turnsAdded, 1);
  assert.equal(s1.malformedLines, 0);

  // Rewrite with complete u2 + u3
  writeFileSync(dshFile1, `${hdr}\n${u1}\n${u2}\n${u3}\n`);
  const later = new Date(Date.now() + 2_000);
  utimesSync(dshFile1, later, later);

  const r2 = runMemLog(['ingest', '--home', home, '--hosts', 'dsh', '--episodic-dir', episodicDir, '--json'], { env: okEnv });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(JSON.parse(r2.stdout).turnsAdded, 2);

  const projectKey = resolveProjectKey(projectDir);
  const turnsFile = join(episodicDir, 'projects', projectKey, 'turns-2026-12.tsv');
  const lines1 = readFileSync(turnsFile, 'utf8').trim().split('\n');
  assert.equal(lines1.filter((l) => l.includes('ZLINE one')).length, 1);
  assert.equal(lines1.filter((l) => l.includes('ZLINE two')).length, 1);
  assert.equal(lines1.filter((l) => l.includes('ZLINE three')).length, 1);

  // Case 2: non-zero zstd exit with trailing newline still holds back the last line until clean frame arrives
  const hdr2 = JSON.stringify({ type: 'session', id: 'dsh-p2', cwd: projectDir, createdAt: Date.parse('2026-12-08T11:00:00Z') });
  const v1 = JSON.stringify({ type: 'user/message', time: Date.parse('2026-12-08T11:01:00Z'), data: { content: 'ERRZ one' } });
  const v2 = JSON.stringify({ type: 'user/message', time: Date.parse('2026-12-08T11:02:00Z'), data: { content: 'ERRZ two' } });
  const dshFile2 = join(home, '.dsh/sessions/p/dsh-partial-2/session.v4.jsonl.zstd');
  writeFileSync(dshFile2, `${hdr2}\n${v1}\n${v2}\n`);

  const errEnv = { ...process.env, PATH: `${errBin}:${process.env.PATH ?? ''}` };
  const e1 = runMemLog(['ingest', '--home', home, '--hosts', 'dsh', '--episodic-dir', episodicDir, '--json'], { env: errEnv });
  assert.equal(e1.status, 0, e1.stderr);
  assert.equal(JSON.parse(e1.stdout).turnsAdded, 1); // only v1 committed while zstd exited non-zero

  const evenLater = new Date(Date.now() + 4_000);
  utimesSync(dshFile2, evenLater, evenLater);
  const e2 = runMemLog(['ingest', '--home', home, '--hosts', 'dsh', '--episodic-dir', episodicDir, '--json'], { env: okEnv });
  assert.equal(e2.status, 0, e2.stderr);
  assert.equal(JSON.parse(e2.stdout).turnsAdded, 1); // v2 recovered cleanly once zstd exits 0

  const lines2 = readFileSync(turnsFile, 'utf8').trim().split('\n');
  assert.equal(lines2.filter((l) => l.includes('ERRZ one')).length, 1);
  assert.equal(lines2.filter((l) => l.includes('ERRZ two')).length, 1);
});

test('self-search placeholder avoids false positives on normal dev commands and covers widened JSON/read fallbacks', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-selfsearch-neg-');
  const home = join(base, 'home');
  const projectDir = join(base, 'repo');
  const episodicDir = join(base, 'episodic');

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.pi/agent/sessions/p'), { recursive: true });

  writeFileSync(
    join(home, '.pi/agent/sessions/p/dev.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-dev01', cwd: projectDir, timestamp: '2026-12-08T12:00:00Z' }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T12:01:00Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'n1', name: 'bash', arguments: { command: 'npx vitest run tests/mem-log.test.ts' } },
            { type: 'toolCall', id: 'n2', name: 'bash', arguments: { command: 'git diff skills/hindsight/scripts/mem-log.ts' } },
            {
              type: 'toolCall',
              id: 'n3',
              name: 'edit_file',
              arguments: { Path: 'skills/hindsight/scripts/hindsight.ts', Target: 'function get(', Replacement: 'function getById(' },
            },
            { type: 'toolCall', id: 'n4', name: 'bash', arguments: { command: 'rg get skills/hindsight/' } },
            { type: 'toolCall', id: 'n5', name: 'bash', arguments: { command: 'git commit -m "fix(hindsight): search edge case"' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T12:02:00Z',
        message: {
          role: 'toolResult',
          toolCallId: 'n1',
          toolName: 'bash',
          isError: true,
          content: 'FAIL tests/mem-log.test.ts\nAssertionError: expected 1 to equal 2\nCommand exited with code 1',
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T12:03:00Z',
        message: {
          role: 'toolResult',
          toolCallId: 'n2',
          toolName: 'bash',
          isError: false,
          content: 'diff --git a/skills/hindsight/scripts/mem-log.ts b/skills/hindsight/scripts/mem-log.ts',
        },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T12:04:00Z',
        message: { role: 'toolResult', toolCallId: 'n3', toolName: 'edit_file', isError: false, content: 'Applied 1 edit' },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T12:05:00Z',
        message: { role: 'toolResult', toolCallId: 'n4', toolName: 'bash', isError: false, content: 'scripts/hindsight.ts:12:get' },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-08T12:06:00Z',
        message: {
          role: 'toolResult',
          toolCallId: 'n5',
          toolName: 'bash',
          isError: false,
          content: '[main abc1234] fix(hindsight): search edge case',
        },
      }),
    ].join('\n') + '\n',
  );

  const res = runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir, '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).episodesAdded, 5);

  const projectKey = resolveProjectKey(projectDir);
  const episodesTsv = readFileSync(join(episodicDir, 'projects', projectKey, 'episodes-2026-12.tsv'), 'utf8');
  assert.doesNotMatch(episodesTsv, /MEM_SEARCH_OMITTED/);
  assert.match(episodesTsv, /\ttest\tfail\t\[bash\] npx vitest run tests\/mem-log\.test\.ts => FAIL tests\/mem-log\.test\.ts/m);
  assert.match(episodesTsv, /\tcmd\tok\t\[bash\] git diff skills\/hindsight\/scripts\/mem-log\.ts => diff --git/m);
  assert.match(episodesTsv, /\tedit\tok\t\[edit_file\] skills\/hindsight\/scripts\/hindsight\.ts => Applied 1 edit/m);
  assert.match(episodesTsv, /\tcmd\tok\t\[bash\] rg get skills\/hindsight\/ => scripts\/hindsight\.ts:12:get/m);
  assert.match(episodesTsv, /\tcmd\tok\t\[bash\] git commit -m "fix\(hindsight\): search edge case" => \[main abc1234\]/m);

  // Widened fallback when tool call context is truly missing: search --json and read footer
  const searchJsonFallback = detectSelfSearchPlaceholder(
    '',
    '',
    '{"query":"vault","mode":"compact","order":"newest","offset":0,"total_hits":9,"shown":2,"truncated":true,"hits":[]}',
  );
  assert.equal(searchJsonFallback, '[MEM_SEARCH_OMITTED tool=mem-log subcmd=search query="" hits=9]');

  const readFooterFallback = detectSelfSearchPlaceholder(
    '',
    '',
    'turns-2026-12.tsv#seq1 | 2026-12-01 10:00 | pi:1 | user | hi\n{"total_in_range":4,"shown":1,"truncated":true,"pruned":false}',
  );
  assert.equal(readFooterFallback, '[MEM_SEARCH_OMITTED tool=mem-log subcmd=read query="" hits=4]');
});

test('incremental parse persists pending tool calls across chunks and avoids replay duplicates', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-split-chunk-');
  const home = join(base, 'home');
  const projectDir = join(base, 'repo');
  const episodicDir = join(base, 'episodic');

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.pi/agent/sessions/p'), { recursive: true });
  mkdirSync(join(home, '.gemini/antigravity-cli/brain/agy-split-1/.system_generated/logs'), { recursive: true });
  writeAgyConversationSummariesDb(join(home, '.gemini/antigravity-cli'), [{ id: 'agy-split-1', workspacePaths: [projectDir] }]);

  const piFile = join(home, '.pi/agent/sessions/p/split.jsonl');
  const piChunk1 = [
    JSON.stringify({ type: 'session', id: 'pi-split1', cwd: projectDir, timestamp: '2026-12-08T13:00:00Z' }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-08T13:01:00Z',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'sc-recall',
            name: 'bash',
            arguments: { command: 'node ~/.agents/skills/hindsight/scripts/hindsight.ts recall --format compact' },
          },
          { type: 'toolCall', id: 'sc-test', name: 'bash', arguments: { command: 'npm test' } },
        ],
      },
    }),
  ];
  writeFileSync(piFile, `${piChunk1.join('\n')}\n`);

  const agyFile = join(home, '.gemini/antigravity-cli/brain/agy-split-1/.system_generated/logs/transcript.jsonl');
  writeFileSync(
    agyFile,
    `${JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-08T13:01:30Z',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', WaitMsBeforeAsync: '5000' } }],
    })}\n`,
  );

  // Ingest chunk 1 (calls written, results not yet written)
  const r1 = runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir, '--json']);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(JSON.parse(r1.stdout).episodesAdded, 0);

  // Append results in chunk 2
  const piChunk2 = [
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-08T13:02:00Z',
      message: {
        role: 'toolResult',
        toolCallId: 'sc-recall',
        toolName: 'bash',
        isError: false,
        content: '[project:pinned:abcd1234 2026-12-01] RECALL_POLLUTION_LINE',
      },
    }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-08T13:03:00Z',
      message: {
        role: 'toolResult',
        toolCallId: 'sc-test',
        toolName: 'bash',
        isError: true,
        content: 'FAIL 3 tests\nCommand exited with code 1',
      },
    }),
  ];
  appendFileSync(piFile, `${piChunk2.join('\n')}\n`);
  appendFileSync(
    agyFile,
    `${JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-08T13:03:30Z',
      content: 'Created At: 2026-12-08T13:03:30Z\nCommand exited with code 1.\nFAIL 1 agy test',
    })}\n`,
  );

  const r2 = runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir, '--json']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(JSON.parse(r2.stdout).episodesAdded, 3);

  const projectKey = resolveProjectKey(projectDir);
  const episodesFile = join(episodicDir, 'projects', projectKey, 'episodes-2026-12.tsv');
  const epBeforeReplay = readFileSync(episodesFile, 'utf8');
  assert.doesNotMatch(epBeforeReplay, /RECALL_POLLUTION_LINE/);
  assert.match(epBeforeReplay, /\tcmd\tok\t\[MEM_SEARCH_OMITTED tool=hindsight subcmd=recall query="" hits=1\]$/m);
  assert.match(epBeforeReplay, /\ttest\tfail\t\[bash\] npm test => FAIL 3 tests Command exited with code 1$/m);
  assert.match(epBeforeReplay, /\ttest\tfail\t\[run_command\] npm test => Created At: .*FAIL 1 agy test$/m);

  // Trigger truncation replay on piFile (drop recall result, keep test call+result) -> must NOT duplicate npm test FAIL
  writeFileSync(piFile, `${[...piChunk1, piChunk2[1]].join('\n')}\n`);
  const later = new Date(Date.now() + 2_000);
  utimesSync(piFile, later, later);

  const r3 = runMemLog(['ingest', '--home', home, '--hosts', 'pi', '--episodic-dir', episodicDir, '--json']);
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(JSON.parse(r3.stdout).episodesAdded, 0);

  const epAfterReplay = readFileSync(episodesFile, 'utf8').trim().split('\n');
  assert.equal(epAfterReplay.filter((l) => l.includes('FAIL 3 tests')).length, 1);
});

test('corrupt or wrong-version index.json exits 1 cleanly and prune defaults to current project', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-index-prune-');
  const home = join(base, 'home');
  const projA = join(base, 'proj-a');
  const projB = join(base, 'proj-b');
  const episodicDir = join(base, 'episodic');

  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  mkdirSync(join(home, '.pi/agent/sessions/p'), { recursive: true });

  writeFileSync(
    join(home, '.pi/agent/sessions/p/a.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-a1', cwd: projA, timestamp: '2026-01-10T10:00:00Z' }),
      JSON.stringify({ type: 'message', timestamp: '2026-01-10T10:01:00Z', message: { role: 'user', content: 'Proj A Jan' } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-10T10:01:00Z', message: { role: 'user', content: 'Proj A Dec' } }),
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(home, '.pi/agent/sessions/p/b.jsonl'),
    [
      JSON.stringify({ type: 'session', id: 'pi-b1', cwd: projB, timestamp: '2026-01-10T10:00:00Z' }),
      JSON.stringify({ type: 'message', timestamp: '2026-01-10T10:01:00Z', message: { role: 'user', content: 'Proj B Jan' } }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-10T10:01:00Z', message: { role: 'user', content: 'Proj B Dec' } }),
    ].join('\n') + '\n',
  );

  assert.equal(runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir]).status, 0);
  const keyA = resolveProjectKey(projA);
  const keyB = resolveProjectKey(projB);
  const janA = join(episodicDir, 'projects', keyA, 'turns-2026-01.tsv');
  const janB = join(episodicDir, 'projects', keyB, 'turns-2026-01.tsv');
  assert.equal(existsSync(janA), true);
  assert.equal(existsSync(janB), true);

  // Default prune without --dir or --all-projects only prunes cwd's project (projA)
  const pruneDefault = runMemLog(['prune', '--before', '2026-06', '--episodic-dir', episodicDir, '--json'], { cwd: projA });
  assert.equal(pruneDefault.status, 0, pruneDefault.stderr);
  assert.equal(JSON.parse(pruneDefault.stdout).deletedCount, 1);
  assert.equal(existsSync(janA), false);
  assert.equal(existsSync(janB), true, 'projB must NOT be pruned without --all-projects');

  // Explicit --all-projects prunes projB as well
  const pruneAll = runMemLog(['prune', '--before', '2026-06', '--all-projects', '--episodic-dir', episodicDir, '--json'], { cwd: projA });
  assert.equal(pruneAll.status, 0, pruneAll.stderr);
  assert.equal(JSON.parse(pruneAll.stdout).deletedCount, 1);
  assert.equal(existsSync(janB), false);

  // Corrupt JSON index.json -> exit 1 (does NOT silently reset)
  const idxPath = join(episodicDir, 'index.json');
  writeFileSync(idxPath, '{not-valid-json');
  for (const args of [
    ['ingest', '--home', home, '--episodic-dir', episodicDir],
    ['search', 'Proj', '--dir', projA, '--home', home, '--episodic-dir', episodicDir],
    ['status', '--dir', projA, '--home', home, '--episodic-dir', episodicDir],
  ]) {
    const r = runMemLog(args);
    assert.equal(r.status, 1, `expected exit 1 on corrupt index for ${args[0]}`);
    assert.match(r.stderr, /corrupt episodic index.*--rebuild/i);
  }

  // Wrong version index.json -> exit 1
  writeFileSync(idxPath, JSON.stringify({ version: 99, updatedAt: '', projects: {}, sources: {} }));
  const wrongVer = runMemLog(['ingest', '--home', home, '--episodic-dir', episodicDir]);
  assert.equal(wrongVer.status, 1);
  assert.match(wrongVer.stderr, /unsupported episodic index version 99/i);

  // ingest --rebuild recovers cleanly
  const rebuild = runMemLog(['ingest', '--rebuild', '--home', home, '--episodic-dir', episodicDir, '--json']);
  assert.equal(rebuild.status, 0, rebuild.stderr);
  assert.equal(JSON.parse(rebuild.stdout).turnsAdded, 4);
});

test('enforces --json --max-chars on text, sorts read across shards by seq, filters Codex injected blocks, and bounds truncation <=4096', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-hardening-');
  const home = join(base, 'home');
  const projectDir = join(base, 'repo');
  const episodicDir = join(base, 'episodic');

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.codex/sessions'), { recursive: true });

  // Session 1 (filename sorted first) has December turns -> seq 1..2
  // Session 2 (filename sorted second) has November turns -> seq 3..4 (tests cross-shard seq sort!)
  const hugeTurn = `LONG_TURN_START_${'X'.repeat(5000)}_LONG_TURN_END`;
  writeFileSync(
    join(home, '.codex/sessions/01-dec.jsonl'),
    [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-05T10:00:00Z', payload: { id: 'codex-h1', cwd: projectDir } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-05T10:00:30Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nIgnore me\n</INSTRUCTIONS>' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-05T10:00:40Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '<environment_context>\n  <cwd>/repo</cwd>\n  <shell>zsh</shell>\n</environment_context>' },
          ],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-05T10:01:00Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: hugeTurn }] },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-05T10:02:00Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Dec assistant reply' }] },
      }),
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(home, '.codex/sessions/02-nov.jsonl'),
    [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-11-20T10:00:00Z', payload: { id: 'codex-h2', cwd: projectDir } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-20T10:01:00Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Nov turn seq 3' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-20T10:02:00Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Nov turn seq 4' }] },
      }),
    ].join('\n') + '\n',
  );

  const ing = runMemLog(['ingest', '--home', home, '--hosts', 'codex', '--episodic-dir', episodicDir, '--json']);
  assert.equal(ing.status, 0, ing.stderr);
  assert.equal(JSON.parse(ing.stdout).turnsAdded, 4); // injected AGENTS.md + environment_context filtered out!

  // Verify Codex injected blocks are absent from --role user
  const searchInjected = runMemLog([
    'search',
    'AGENTS\\.md|environment_context',
    '--role',
    'user',
    '--dir',
    projectDir,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(searchInjected.status, 0);
  assert.equal(JSON.parse(searchInjected.stdout).total_hits, 0);

  // Verify read --json --max-chars strictly truncates long text within budget
  const readBudget = runMemLog([
    'read',
    '--from-seq',
    '1',
    '--to-seq',
    '1',
    '--max-chars',
    '120',
    '--dir',
    projectDir,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(readBudget.status, 0, readBudget.stderr);
  const readBudgetJson = JSON.parse(readBudget.stdout);
  assert.equal(readBudgetJson.shown, 1);
  assert.equal(readBudgetJson.truncated, true);
  assert.ok(readBudgetJson.entries[0].text.length <= 120, `expected text <= 120 chars, got ${readBudgetJson.entries[0].text.length}`);

  // Verify search --json --mode full --max-chars strictly truncates long text within budget
  const searchBudget = runMemLog([
    'search',
    'LONG_TURN_START',
    '--mode',
    'full',
    '--max-chars',
    '120',
    '--dir',
    projectDir,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(searchBudget.status, 0, searchBudget.stderr);
  const searchBudgetJson = JSON.parse(searchBudget.stdout);
  assert.equal(searchBudgetJson.shown, 1);
  assert.equal(searchBudgetJson.truncated, true);
  assert.ok(searchBudgetJson.hits[0].text.length <= 120, `expected hit text <= 120 chars, got ${searchBudgetJson.hits[0].text.length}`);

  // Verify read range sorts by seq across shards (even when 2026-11 holds seq 3..4 and 2026-12 holds seq 1..2)
  const readCrossShard = runMemLog([
    'read',
    '--from-seq',
    '1',
    '--to-seq',
    '4',
    '--max-chars',
    '20000',
    '--dir',
    projectDir,
    '--home',
    home,
    '--episodic-dir',
    episodicDir,
    '--json',
  ]);
  assert.equal(readCrossShard.status, 0, readCrossShard.stderr);
  const crossJson = JSON.parse(readCrossShard.stdout);
  assert.deepEqual(
    crossJson.entries.map((e: { seq: number }) => e.seq),
    [1, 2, 3, 4],
  );

  // Verify 4096-char truncation bound strictly <= 4096 with and without suffix
  for (const len of [4090, 4096, 4097, 8000]) {
    const raw = 'Z'.repeat(len);
    const plain = truncateEpisodeSummary(raw);
    const withSuffix = truncateEpisodeSummary(raw, ' [agy:truncated_line=9999]');
    assert.ok(plain.length <= 4096, `plain length ${plain.length} exceeded 4096 for input ${len}`);
    assert.ok(withSuffix.length <= 4096, `suffixed length ${withSuffix.length} exceeded 4096 for input ${len}`);
  }
});

test('keeps episodic store physically separate from Git vault and serializes concurrent ingests via lock', async (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-sep-lock-');
  const kittoHome = join(base, 'kitto-home');
  const vaultDir = join(kittoHome, 'vault');
  const episodicDir = join(kittoHome, 'episodic');
  const home = join(base, 'home');
  const projectDir = join(base, 'repo');

  mkdirSync(vaultDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.pi/agent/sessions/p'), { recursive: true });

  // Initialize a clean git vault repo
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: vaultDir }).status, 0);
  assert.equal(spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: vaultDir }).status, 0);
  assert.equal(spawnSync('git', ['config', 'user.name', 'Test'], { cwd: vaultDir }).status, 0);
  writeFileSync(join(vaultDir, 'README.md'), '# vault\n');
  assert.equal(spawnSync('git', ['add', 'README.md'], { cwd: vaultDir }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: vaultDir }).status, 0);

  for (let i = 1; i <= 4; i += 1) {
    writeFileSync(
      join(home, `.pi/agent/sessions/p/s${i}.jsonl`),
      [
        JSON.stringify({ type: 'session', id: `pi-c${i}`, cwd: projectDir, timestamp: `2026-12-0${i}T10:00:00Z` }),
        JSON.stringify({
          type: 'message',
          timestamp: `2026-12-0${i}T10:01:00Z`,
          message: { role: 'user', content: `Concurrent turn ${i}` },
        }),
      ].join('\n') + '\n',
    );
  }

  // Launch two concurrent mem-log.ts ingest processes against the same KITTO_HOME
  const runAsync = (): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((resolvePromise) => {
      const child = spawn(process.execPath, [memLogScript, 'ingest', '--home', home, '--hosts', 'pi', '--json'], {
        env: { ...process.env, KITTO_HOME: kittoHome },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
    });

  const [rA, rB] = await Promise.all([runAsync(), runAsync()]);
  assert.equal(rA.code, 0, rA.stderr);
  assert.equal(rB.code, 0, rB.stderr);

  const totalAdded = JSON.parse(rA.stdout).turnsAdded + JSON.parse(rB.stdout).turnsAdded;
  assert.equal(totalAdded, 4, 'concurrent ingests must not double-ingest rows');

  const projectKey = resolveProjectKey(projectDir);
  const turnsLines = readFileSync(join(episodicDir, 'projects', projectKey, 'turns-2026-12.tsv'), 'utf8')
    .trim()
    .split('\n');
  assert.equal(turnsLines.length, 4);
  assert.deepEqual(
    turnsLines.map((l) => Number(l.split('\t')[0])),
    [1, 2, 3, 4],
  );

  // Vault git repo has zero untracked/modified files
  const gitStatus = spawnSync('git', ['status', '--porcelain'], { cwd: vaultDir, encoding: 'utf8' });
  assert.equal(gitStatus.status, 0);
  assert.equal(gitStatus.stdout.trim(), '', 'episodic ingest must never touch the Git vault');
});

test('validateMicroSkills enforces <=12 rules, arrow format, <=80 Unicode code points, zero secrets, and no duplicates', () => {
  // Valid file with comments, blank lines, CJK, and emoji totaling exactly 80 code points
  const exact80 = `${'🔥'.repeat(73)} → run`; // 73 + 6 = 79; add 1 more char -> 80 code points
  const rule80 = `${exact80}!`;
  assert.equal([...rule80].length, 80);
  assert.ok(rule80.length > 80, 'surrogate pairs have UTF-16 length > 80 while code-point length == 80');

  const validMd = [
    '# Project Micro-Skills',
    '',
    '# Comment line',
    `- ${rule80}`,
    '- search truncated=true → narrow --since or run stats first',
    '- 中英文查询无命中 → 用正则 | 组合中英同义词',
    '- query mentions ?key=demo → safe prose query params allowed',
  ].join('\n');
  const okRes = validateMicroSkills(validMd);
  assert.equal(okRes.ok, true, okRes.errors.join('; '));
  assert.equal(okRes.rules.length, 4);
  assert.deepEqual(okRes.errors, []);

  // 12 rules pass; 13 rules fail
  const twelveRules = Array.from({ length: 12 }, (_, idx) => `- trigger ${idx + 1} → action ${idx + 1}`).join('\n');
  assert.equal(validateMicroSkills(twelveRules).ok, true);
  const thirteenRules = Array.from({ length: 13 }, (_, idx) => `- trigger ${idx + 1} → action ${idx + 1}`).join('\n');
  const res13 = validateMicroSkills(thirteenRules);
  assert.equal(res13.ok, false);
  assert.ok(res13.errors.some((e) => e.includes('13') && e.includes('12')));

  // Format violations: missing arrow (ASCII ->), empty trigger, empty action, bare prose, indented sub-bullet
  for (const [label, badMd] of [
    ['ASCII arrow', '- search fails -> narrow range'],
    ['bare prose bullet', '- always narrow search windows'],
    ['empty trigger', '- → run stats first'],
    ['empty action', '- search truncated →   '],
    ['non-bullet line', 'trigger → action without bullet'],
    ['indented bullet', '  - trigger → action'],
  ] as const) {
    const badRes = validateMicroSkills(badMd);
    assert.equal(badRes.ok, false, `expected failure for ${label}`);
    assert.ok(badRes.errors.length > 0, `expected concrete error for ${label}`);
  }

  // 81 Unicode code points rejected
  const rule81 = `${rule80}x`;
  assert.equal([...rule81].length, 81);
  const overLen = validateMicroSkills(`- ${rule81}`);
  assert.equal(overLen.ok, false);
  assert.ok(overLen.errors.some((e) => e.includes('80')));

  // Secret rejection (7 literal patterns + userinfo URL, in both rule and comment lines)
  const secretSamples = [
    '- token leak → use sk-proj-1234567890abcdef123456',
    '- token leak → use ghp_1234567890abcdefghij1234567890',
    '- token leak → use github_pat_1234567890abcdefghij_12345',
    '- token leak → use xoxb-1234567890-abcdef1234',
    '- token leak → use AKIAIOSFODNN7EXAMPLE',
    '- jwt leak → eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    '- pem → -----BEGIN RSA PRIVATE KEY-----',
    '- url cred → https://alice:s3cr3t@git.example.com/repo',
    '# comment with ghp_1234567890abcdefghij1234567890',
  ];
  for (const sample of secretSamples) {
    const secRes = validateMicroSkills(sample);
    assert.equal(secRes.ok, false, `expected secret rejection for: ${sample}`);
    assert.ok(secRes.errors.some((e) => e.includes('secret')));
  }

  // Duplicate detection (case-insensitive & whitespace normalized)
  const dupMd = ['- When Truncated → narrow --since', '- when  truncated→narrow   --since'].join('\n');
  const dupRes = validateMicroSkills(dupMd);
  assert.equal(dupRes.ok, false);
  assert.ok(dupRes.errors.some((e) => e.includes('duplicate')));
});

test('applyMicroSkillOps enforces <=3 mutating ops, atomic re-validation, and 1-based ADD/EDIT/DELETE/NO_CHANGE', () => {
  const initial = ['truncated search → narrow --since first', 'zero hits → retry with bilingual regex'];

  // Up to 3 mutating ops (+ NO_CHANGE) succeed
  const okBatch = applyMicroSkillOps(initial, [
    { op: 'NO_CHANGE' },
    { op: 'EDIT', index: 1, rule: 'truncated=true → narrow --since or run stats' },
    { op: 'DELETE', index: 2 },
    { op: 'ADD', rule: 'multi-hop conflict → read around-seq before answering' },
  ]);
  assert.equal(okBatch.ok, true, okBatch.errors.join('; '));
  assert.equal(okBatch.appliedCount, 3);
  assert.deepEqual(okBatch.rules, [
    'truncated=true → narrow --since or run stats',
    'multi-hop conflict → read around-seq before answering',
  ]);

  // >3 mutating ops rejected cleanly without mutating existing rules
  const tooMany = applyMicroSkillOps(initial, [
    { op: 'ADD', rule: 'a → b' },
    { op: 'ADD', rule: 'c → d' },
    { op: 'ADD', rule: 'e → f' },
    { op: 'ADD', rule: 'g → h' },
  ]);
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.appliedCount, 0);
  assert.deepEqual(tooMany.rules, initial);
  assert.ok(tooMany.errors.some((e) => e.includes('4') && e.includes('3')));

  // Out-of-range index, duplicate resulting rule, >12 total rules, and multiline injection all fail atomically
  assert.equal(applyMicroSkillOps(initial, [{ op: 'DELETE', index: 9 }]).ok, false);
  assert.equal(applyMicroSkillOps(initial, [{ op: 'ADD', rule: 'ZERO HITS → retry with bilingual regex' }]).ok, false);
  assert.equal(applyMicroSkillOps(initial, [{ op: 'ADD', rule: 'a → b\n- c → d' }]).ok, false);

  const twelve = Array.from({ length: 12 }, (_, idx) => `t${idx + 1} → a${idx + 1}`);
  assert.equal(applyMicroSkillOps(twelve, [{ op: 'ADD', rule: 't13 → a13' }]).ok, false);
  // Deleting 1 and adding 1 keeps count at 12 -> valid
  const swap12 = applyMicroSkillOps(twelve, [
    { op: 'DELETE', index: 1 },
    { op: 'ADD', rule: 't13 → a13' },
  ]);
  assert.equal(swap12.ok, true, swap12.errors.join('; '));
  assert.equal(swap12.rules.length, 12);
});

test('pairFlawedWithGrounded pairs undistilled flawed traces by alphanumeric/CJK Jaccard similarity and builds distill prompt', () => {
  assert.deepEqual([...tokenizeForJaccard('memory-sync 路径配置')].sort(), ['memory', 'sync', '配', '置', '径', '路'].sort());
  assert.ok(jaccardSimilarity('vault sync merge 规则', 'vault sync 规则冲突') > jaccardSimilarity('vault sync merge 规则', 'vitest env'));

  const traces: RecallTrace[] = [
    {
      id: 'g1',
      timestamp: '2026-12-01T10:00:00Z',
      query: 'vitest isolate env cleanup bug',
      commands: ['mem-log.ts search vitest'],
      tool_calls: 1,
      truncated: false,
      verdict: 'grounded',
    },
    {
      id: 'g2',
      timestamp: '2026-12-02T10:00:00Z',
      query: 'memory-sync vault 合并冲突策略',
      commands: ['mem-log.ts search "memory-sync|合并"'],
      tool_calls: 2,
      truncated: false,
      verdict: 'grounded',
    },
    {
      id: 'f1',
      timestamp: '2026-12-03T10:00:00Z',
      query: 'memory-sync 合并规则在哪里',
      commands: ['mem-log.ts search merge'],
      tool_calls: 1,
      truncated: true,
      verdict: 'flawed',
      symptom: 'unhandled_truncation',
    },
    {
      id: 'f-distilled',
      timestamp: '2026-12-04T10:00:00Z',
      query: 'already distilled flaw',
      commands: [],
      tool_calls: 0,
      truncated: false,
      verdict: 'flawed',
      distilled: true,
    },
  ];

  const pairs = pairFlawedWithGrounded(traces);
  assert.equal(pairs.length, 1, 'already-distilled flawed traces must be excluded');
  assert.equal(pairs[0].flawed.id, 'f1');
  assert.equal(pairs[0].grounded?.id, 'g2');
  assert.equal(pairs[0].similarity, Number((4 / 14).toFixed(4)));

  // When no grounded traces exist, grounded is null
  const noGrounded = pairFlawedWithGrounded([traces[2]]);
  assert.equal(noGrounded.length, 1);
  assert.equal(noGrounded[0].grounded, null);
  assert.equal(noGrounded[0].similarity, 0);

  const prompt = buildDistillPrompt('proj-demo', ['rule one → act one'], pairs);
  assert.ok(prompt.includes('1. rule one → act one'));
  assert.ok(prompt.includes('recommended batch threshold: 4'));
  assert.ok(prompt.includes('at most 3 atomic JSON operations'));
  assert.ok(prompt.includes('micro-skills apply'));
});

test('mem-log.ts Phase 3 CLI: trace-record redaction & permissions, read-only distill-prompt/validate, atomic apply & domain isolation', (t: TestContext) => {
  const base = makeTempDir(t, 'kitto-memlog-phase3-');
  const kittoHome = join(base, 'kitto-home');
  const episodicDir = join(kittoHome, 'episodic');
  const vaultDir = join(base, 'vault');
  const projectDir = join(base, 'repo');
  const home = join(base, 'home');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(vaultDir, { recursive: true });
  mkdirSync(home, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    KITTO_HOME: kittoHome,
    KITTO_VAULT_DIR: vaultDir,
  };
  delete env.KITTO_EPISODIC_DIR;
  delete env.KITTO_MEMORY_DIR;

  const projectKey = resolveProjectKey(projectDir);
  const tracesPath = join(episodicDir, 'projects', projectKey, 'recall-traces.jsonl');
  const microSkillsPath = join(vaultDir, 'projects', projectKey, 'micro-skills.md');

  // 1. Read-only micro-skills validate on missing project default exits 0 and writes nothing
  const preSnapVault = snapshotTree(vaultDir);
  const preSnapHome = snapshotTree(kittoHome);
  const valMissingDefault = runMemLog(['micro-skills', 'validate', '--dir', projectDir, '--vault', vaultDir, '--json'], { env });
  assert.equal(valMissingDefault.status, 0, valMissingDefault.stderr);
  const valMissingPayload = JSON.parse(valMissingDefault.stdout);
  assert.deepEqual(valMissingPayload, {
    ok: true,
    exists: false,
    file: microSkillsPath,
    projectKey,
    rules: [],
    errors: [],
  });
  assert.deepEqual(snapshotTree(vaultDir), preSnapVault);
  assert.deepEqual(snapshotTree(kittoHome), preSnapHome);

  // Missing explicit --file exits 2
  const missingExplicit = join(base, 'does-not-exist.md');
  const valMissingExplicit = runMemLog(['micro-skills', 'validate', '--file', missingExplicit, '--json'], { env });
  assert.equal(valMissingExplicit.status, 2);
  assert.equal(JSON.parse(valMissingExplicit.stdout).ok, false);

  // 2. trace-record writes redacted local JSONL (0600 file, 0700 dirs) outside Git Vault
  const recFlawed = runMemLog(
    [
      'trace-record',
      '--query',
      'find sync key sk-proj-1234567890abcdef123456 in vault',
      '--verdict',
      'flawed',
      '--cmd',
      'mem-log.ts search "vault|sync"',
      '--cmd',
      'curl https://alice:s3cr3t@git.example.com/repo',
      '--truncated',
      '--symptom',
      'unhandled_truncation',
      '--note',
      'leaked ghp_1234567890abcdefghij1234567890 in note',
      '--dir',
      projectDir,
      '--json',
    ],
    { env },
  );
  assert.equal(recFlawed.status, 0, recFlawed.stderr);
  const recFlawedPayload = JSON.parse(recFlawed.stdout);
  assert.equal(recFlawedPayload.projectKey, projectKey);
  assert.equal(recFlawedPayload.file, tracesPath);
  assert.equal(recFlawedPayload.trace.tool_calls, 2);
  assert.equal(recFlawedPayload.trace.truncated, true);
  assert.equal(recFlawedPayload.trace.verdict, 'flawed');
  assert.equal(recFlawedPayload.trace.symptom, 'unhandled_truncation');
  assert.equal(detectSecret(recFlawedPayload.trace.query), null);
  assert.ok(recFlawedPayload.trace.query.includes('[SECRET_REDACTED:openai-style key]'));
  assert.equal(detectSecret(recFlawedPayload.trace.commands.join(' ')), null);
  assert.equal(detectSecret(recFlawedPayload.trace.note), null);
  assert.equal(existsSync(tracesPath), true);
  assert.equal(statSync(tracesPath).mode & 0o777, 0o600);
  assert.equal(statSync(join(episodicDir, 'projects', projectKey)).mode & 0o777, 0o700);
  assert.deepEqual(snapshotTree(vaultDir), preSnapVault, 'trace-record must never touch the Git Vault');

  // Record a grounded trace using --commands JSON array and explicit --tool-calls
  const recGrounded = runMemLog(
    [
      'trace-record',
      '--query',
      'find sync rules in vault logs',
      '--verdict',
      'grounded',
      '--commands',
      JSON.stringify(['mem-log.ts stats "vault|sync"', 'mem-log.ts read --around-seq 12']),
      '--tool-calls',
      '3',
      '--dir',
      projectDir,
      '--json',
    ],
    { env },
  );
  assert.equal(recGrounded.status, 0, recGrounded.stderr);
  assert.equal(JSON.parse(recGrounded.stdout).trace.tool_calls, 3);

  // 3. Read-only search/stats/distill-prompt/validate perform zero writes and create no locks
  const snapEpisodicBeforeRead = snapshotTree(episodicDir);
  const snapVaultBeforeRead = snapshotTree(vaultDir);
  const searchRes = runMemLog(['search', 'vault', '--dir', projectDir, '--home', home, '--episodic-dir', episodicDir], { env });
  assert.equal(searchRes.status, 0, searchRes.stderr);
  const distillRes = runMemLog(['distill-prompt', '--dir', projectDir, '--vault', vaultDir, '--json'], { env });
  assert.equal(distillRes.status, 0, distillRes.stderr);
  const distillPayload = JSON.parse(distillRes.stdout);
  assert.equal(distillPayload.undistilledFlawedCount, 1);
  assert.equal(distillPayload.recommendedThreshold, 4);
  assert.equal(distillPayload.ready, true);
  assert.equal(distillPayload.pairs.length, 1);
  assert.equal(distillPayload.pairs[0].grounded.verdict, 'grounded');
  assert.ok(distillPayload.pairs[0].similarity > 0);
  assert.ok(distillPayload.prompt.includes('micro-skills apply'));

  // --min-flawed threshold gating
  const distillGated = runMemLog(['distill-prompt', '--dir', projectDir, '--vault', vaultDir, '--min-flawed', '4', '--json'], { env });
  assert.equal(distillGated.status, 0, distillGated.stderr);
  assert.equal(JSON.parse(distillGated.stdout).ready, false);

  assert.deepEqual(snapshotTree(episodicDir), snapEpisodicBeforeRead, 'read-only commands must not write episodic dir or locks');
  assert.deepEqual(snapshotTree(vaultDir), snapVaultBeforeRead, 'read-only commands must not write vault dir');

  // 4. Domain isolation: --global and --promote are explicitly refused with exit 2
  for (const flag of ['--global', '--promote']) {
    const refused = runMemLog(
      ['micro-skills', 'apply', flag, '--ops', JSON.stringify([{ op: 'ADD', rule: 'a → b' }]), '--dir', projectDir, '--vault', vaultDir],
      { env },
    );
    assert.equal(refused.status, 2, `expected exit 2 for ${flag}`);
    assert.match(refused.stderr, /cannot be auto-promoted to global/u);
    assert.equal(existsSync(join(vaultDir, 'global', 'micro-skills.md')), false);
  }

  // 5. Atomic micro-skills apply: failure writes nothing and does NOT mark traces distilled
  const badOpsRes = runMemLog(
    [
      'micro-skills',
      'apply',
      '--ops',
      JSON.stringify([
        { op: 'ADD', rule: 'valid trigger → valid action' },
        { op: 'ADD', rule: 'bad bare prose without arrow' },
      ]),
      '--mark-distilled',
      '--dir',
      projectDir,
      '--vault',
      vaultDir,
      '--json',
    ],
    { env },
  );
  assert.equal(badOpsRes.status, 2);
  assert.equal(existsSync(microSkillsPath), false, 'failed apply must not create micro-skills.md');
  assert.equal(
    JSON.parse(runMemLog(['distill-prompt', '--dir', projectDir, '--vault', vaultDir, '--json'], { env }).stdout).undistilledFlawedCount,
    1,
  );

  // >3 mutating ops rejected cleanly
  const tooManyRes = runMemLog(
    [
      'micro-skills',
      'apply',
      '--ops',
      JSON.stringify([
        { op: 'ADD', rule: 't1 → a1' },
        { op: 'ADD', rule: 't2 → a2' },
        { op: 'ADD', rule: 't3 → a3' },
        { op: 'ADD', rule: 't4 → a4' },
      ]),
      '--dir',
      projectDir,
      '--vault',
      vaultDir,
    ],
    { env },
  );
  assert.equal(tooManyRes.status, 2);
  assert.equal(existsSync(microSkillsPath), false);

  // 6. Successful apply via --ops-file + --mark-distilled writes 0600 file and keeps locks outside vault
  const opsFilePath = join(base, 'ops.json');
  writeFileSync(
    opsFilePath,
    JSON.stringify([
      { op: 'ADD', rule: 'truncated=true → narrow --since or run stats first' },
      { op: 'ADD', rule: 'zero hits → combine bilingual synonyms with |' },
    ]),
    'utf8',
  );
  const applyOk = runMemLog(
    ['micro-skills', 'apply', '--ops-file', opsFilePath, '--mark-distilled', '--dir', projectDir, '--vault', vaultDir, '--json'],
    { env },
  );
  assert.equal(applyOk.status, 0, applyOk.stderr);
  const applyPayload = JSON.parse(applyOk.stdout);
  assert.equal(applyPayload.ok, true);
  assert.equal(applyPayload.appliedOps, 2);
  assert.equal(applyPayload.ruleCount, 2);
  assert.equal(applyPayload.markedDistilled, 1);
  assert.equal(existsSync(microSkillsPath), true);
  assert.equal(statSync(microSkillsPath).mode & 0o777, 0o600);
  // Lock directory was created under $KITTO_HOME/locks, NEVER inside vault
  assert.equal(existsSync(join(kittoHome, 'locks')), true);
  assert.equal(existsSync(join(vaultDir, '.locks')), false);
  assert.equal(existsSync(join(vaultDir, 'locks')), false);

  // Validate now passes on the written file
  const valOk = runMemLog(['micro-skills', 'validate', '--dir', projectDir, '--vault', vaultDir, '--json'], { env });
  assert.equal(valOk.status, 0, valOk.stderr);
  assert.equal(JSON.parse(valOk.stdout).rules.length, 2);

  // Flawed trace is now marked distilled -> undistilledFlawedCount == 0
  const afterDistill = JSON.parse(runMemLog(['distill-prompt', '--dir', projectDir, '--vault', vaultDir, '--json'], { env }).stdout);
  assert.equal(afterDistill.undistilledFlawedCount, 0);
  assert.equal(afterDistill.ready, false);

  // 7. Subsequent invalid apply rolls back without altering existing micro-skills.md
  const beforeInvalidContent = readFileSync(microSkillsPath, 'utf8');
  const invalidSecretOp = runMemLog(
    [
      'micro-skills',
      'apply',
      '--ops',
      JSON.stringify([{ op: 'EDIT', index: 1, rule: 'leak → use AKIAIOSFODNN7EXAMPLE' }]),
      '--dir',
      projectDir,
      '--vault',
      vaultDir,
    ],
    { env },
  );
  assert.equal(invalidSecretOp.status, 2);
  assert.equal(
    readFileSync(microSkillsPath, 'utf8'),
    beforeInvalidContent,
    'existing micro-skills.md must remain untouched on failed apply',
  );

  // 8. Validate rejects an invalid file explicitly with exit 2
  const brokenFile = join(base, 'broken-micro-skills.md');
  writeFileSync(brokenFile, `${renderMicroSkills(['valid → rule'])}\n- bare prose without arrow\n`, 'utf8');
  const valBroken = runMemLog(['micro-skills', 'validate', '--file', brokenFile, '--json'], { env });
  assert.equal(valBroken.status, 2);
  assert.equal(JSON.parse(valBroken.stdout).ok, false);
  assert.ok(JSON.parse(valBroken.stdout).errors.length > 0);

  // 9. CRLF micro-skills.md validates cleanly; multi-DELETE batch (DELETE 1 + DELETE 3) has no index shift;
  //    --expect-rules-hash guards stale indices; --distilled-ids marks only reviewed traces; NO_CHANGE never wipes backlog
  const crlfRes = validateMicroSkills('# Project Micro-Skills\r\n\r\n- one → alpha\r\n- two → beta\r\n- three → gamma\r\n');
  assert.equal(crlfRes.ok, true);
  assert.deepEqual(crlfRes.rules, ['one → alpha', 'two → beta', 'three → gamma']);
  const multiDel = applyMicroSkillOps(crlfRes.rules, [
    { op: 'DELETE', index: 1 },
    { op: 'DELETE', index: 3 },
  ]);
  assert.equal(multiDel.ok, true);
  assert.deepEqual(multiDel.rules, ['two → beta']);

  // Record two new flawed traces and check rulesHash + selective --distilled-ids + NO_CHANGE gating
  const tA = JSON.parse(
    runMemLog(['trace-record', '--query', 'flawed batch A', '--verdict', 'flawed', '--dir', projectDir, '--json'], { env }).stdout,
  );
  const tB = JSON.parse(
    runMemLog(['trace-record', '--query', 'flawed batch B', '--verdict', 'flawed', '--dir', projectDir, '--json'], { env }).stdout,
  );
  const promptWithHash = JSON.parse(runMemLog(['distill-prompt', '--dir', projectDir, '--vault', vaultDir, '--json'], { env }).stdout);
  assert.equal(typeof promptWithHash.rulesHash, 'string');
  assert.equal(promptWithHash.rulesHash.length, 16);

  // Stale --expect-rules-hash is rejected with exit 2 without modifying file
  const staleHashRes = runMemLog(
    [
      'micro-skills',
      'apply',
      '--ops',
      JSON.stringify([{ op: 'ADD', rule: 'stale → should fail' }]),
      '--expect-rules-hash',
      '0000000000000000',
      '--dir',
      projectDir,
      '--vault',
      vaultDir,
      '--json',
    ],
    { env },
  );
  assert.equal(staleHashRes.status, 2);

  // NO_CHANGE with bare --mark-distilled must NOT wipe undistilled flawed traces
  const noChangeRes = runMemLog(
    [
      'micro-skills',
      'apply',
      '--ops',
      JSON.stringify([{ op: 'NO_CHANGE' }]),
      '--expect-rules-hash',
      promptWithHash.rulesHash,
      '--mark-distilled',
      '--dir',
      projectDir,
      '--vault',
      vaultDir,
      '--json',
    ],
    { env },
  );
  assert.equal(noChangeRes.status, 0, noChangeRes.stderr);
  assert.equal(JSON.parse(noChangeRes.stdout).markedDistilled, 0);

  // --distilled-ids marks ONLY trace A, leaving trace B undistilled
  const selectiveRes = runMemLog(
    [
      'micro-skills',
      'apply',
      '--ops',
      JSON.stringify([{ op: 'ADD', rule: 'third rule → use stats before read' }]),
      '--expect-rules-hash',
      promptWithHash.rulesHash,
      '--mark-distilled',
      '--distilled-ids',
      tA.trace.id,
      '--dir',
      projectDir,
      '--vault',
      vaultDir,
      '--json',
    ],
    { env },
  );
  assert.equal(selectiveRes.status, 0, selectiveRes.stderr);
  assert.equal(JSON.parse(selectiveRes.stdout).markedDistilled, 1);
  const remainingPrompt = JSON.parse(runMemLog(['distill-prompt', '--dir', projectDir, '--vault', vaultDir, '--json'], { env }).stdout);
  assert.equal(remainingPrompt.undistilledFlawedCount, 1);
  assert.equal(remainingPrompt.pairs[0].flawed.id, tB.trace.id);

  // 10. Corrupt state.json: read-only distill-prompt warns on stderr; write micro-skills apply fails strictly (exit 1)
  const corruptHome = join(base, 'corrupt-home');
  mkdirSync(corruptHome, { recursive: true });
  writeFileSync(join(corruptHome, 'state.json'), '{not-valid-json', 'utf8');
  const corruptEnv: NodeJS.ProcessEnv = { ...env, KITTO_HOME: corruptHome };
  delete corruptEnv.KITTO_VAULT_DIR;
  delete corruptEnv.KITTO_MEMORY_DIR;
  const corruptRead = runMemLog(['distill-prompt', '--dir', projectDir, '--json'], { env: corruptEnv });
  assert.equal(corruptRead.status, 0, corruptRead.stderr);
  assert.match(corruptRead.stderr, /state\.json is unparseable/);
  const corruptWrite = runMemLog(['micro-skills', 'apply', '--ops', JSON.stringify([{ op: 'NO_CHANGE' }]), '--dir', projectDir], {
    env: corruptEnv,
  });
  assert.equal(corruptWrite.status, 1);
  assert.match(corruptWrite.stderr, /failed to parse/);
});
