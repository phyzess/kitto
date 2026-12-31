import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'vitest';
import {
  auditSkillLeak,
  computeMedian,
  createBlindBatch,
  enforceJudgeCrossFamily,
  evaluateDecisionGate,
  loadSuite,
  parseArgs,
  parseJudgeJson,
  resolveArms,
  runEvaluation,
  sanitizeForBlinding,
  unblindScores,
  type ArmSummary,
  type ProbeCheck,
  type ProbeResult,
} from '../scripts/eval-skill.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const evalScript = fileURLToPath(new URL('../scripts/eval-skill.ts', import.meta.url));

function makeTempDir(t: TestContext, prefix = 'kitto-eval-skill-test-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeArmSummary(params: {
  arm: 'A' | 'B' | 'C';
  replicateScores: number[];
  checksByRep?: ProbeCheck[][];
  failedTaskRuns?: number;
  skillOpenedCount?: number;
}): ArmSummary {
  const role = params.arm === 'A' ? 'treatment' : params.arm === 'B' ? 'baseline' : 'ablation';
  const failedTaskRuns = params.failedTaskRuns ?? 0;
  const totalTaskRuns = params.replicateScores.length;
  const skillOpenedCount = params.skillOpenedCount ?? (params.arm === 'C' ? 0 : totalTaskRuns);
  const replicates = params.replicateScores.map((score, idx) => ({
    replicate: idx + 1,
    status: (failedTaskRuns > 0 && idx === 0 ? 'incomplete' : 'success') as 'success' | 'incomplete',
    probeScore: score,
    probeMaxScore: 10,
    totalScore: score,
    skillOpenedCount: idx < skillOpenedCount ? 1 : 0,
    taskCount: 1,
    tasks: [
      {
        arm: params.arm,
        replicate: idx + 1,
        taskId: 't1',
        status: (failedTaskRuns > 0 && idx === 0 ? 'timeout' : 'success') as 'success' | 'timeout',
        durationSeconds: 0.5,
        answer: 'answer',
        skillOpened: idx < skillOpenedCount,
        leakEvidence: idx < skillOpenedCount ? ['fs-atime:+100ms'] : [],
        probe: {
          score,
          maxScore: 10,
          checks: params.checksByRep?.[idx] ?? [
            { id: 'c1', passed: true, points: 1, maxPoints: 1, detail: 'ok' },
            { id: 'c2', passed: score >= 8, points: score >= 8 ? 1 : 0, maxPoints: 1, detail: 'ok' },
          ],
        },
        totalScore: score,
      },
    ],
  }));
  const median = computeMedian(params.replicateScores);
  return {
    arm: params.arm,
    role,
    status: 'evaluated',
    source: role,
    completedReplicates: replicates.filter((r) => r.status === 'success').length,
    failedTaskRuns,
    skillOpenedCount,
    totalTaskRuns,
    skillOpenedRate: totalTaskRuns > 0 ? skillOpenedCount / totalTaskRuns : 0,
    medianProbeScore: median,
    medianJudgeScore: null,
    medianTotalScore: median,
    replicates,
  };
}

test('arm resolution resolves A/B/C and cleanly skips missing baseline B with a warning', () => {
  const present = resolveArms({
    repoRoot,
    skill: 'empirical-research',
    arms: ['A', 'B', 'C'],
    base: 'main',
    gitShow: (_root, refSpec) => ({
      ok: true,
      stdout: `---\nname: empirical-research\ndescription: base\n---\n# Base (${refSpec})\n`,
      stderr: '',
    }),
  });
  assert.equal(present.warnings.length, 0);
  assert.deepEqual(
    present.resolved.map((a) => [a.arm, a.role, a.status]),
    [
      ['A', 'treatment', 'active'],
      ['B', 'baseline', 'active'],
      ['C', 'ablation', 'active'],
    ],
  );
  assert.ok(present.resolved[0].skillContent?.includes('# Empirical Research'));
  assert.ok(present.resolved[1].skillContent?.includes('# Base'));
  assert.equal(present.resolved[2].skillContent, null);

  const missingBase = resolveArms({
    repoRoot,
    skill: 'empirical-research',
    arms: ['A', 'B', 'C'],
    base: 'old-tag',
    gitVerifyRef: () => ({ ok: true, stderr: '' }),
    gitShow: () => ({ ok: false, stdout: '', stderr: 'fatal: path does not exist in old-tag', missingPath: true }),
  });
  assert.equal(missingBase.warnings.length, 1);
  assert.match(missingBase.warnings[0], /skipping Arm B/i);
  assert.equal(missingBase.resolved[1].status, 'skipped');
  assert.equal(missingBase.resolved[0].status, 'active');
  assert.equal(missingBase.resolved[2].status, 'active');

  // Invalid --base ref MUST fail closed instead of silently skipping Arm B.
  assert.throws(
    () =>
      resolveArms({
        repoRoot,
        skill: 'empirical-research',
        arms: ['A', 'B', 'C'],
        base: 'nonexistent-ref-xyz',
        gitVerifyRef: () => ({ ok: false, stderr: 'unknown revision' }),
      }),
    /invalid --base git ref/i,
  );
});

test('blind shuffle sanitizes arm/skill leaks and unblind maps scores back accurately', () => {
  const items = [
    {
      id: 'A::1::t1',
      arm: 'A' as const,
      replicate: 1,
      taskId: 't1',
      answer: 'Arm A read eval-skill/empirical-research/SKILL.md and treatment arm recommends reject.',
    },
    {
      id: 'B::1::t1',
      arm: 'B' as const,
      replicate: 1,
      taskId: 't1',
      answer: 'Arm B used skills/empirical-research/SKILL.md as baseline arm.',
    },
    {
      id: 'C::1::t1',
      arm: 'C' as const,
      replicate: 1,
      taskId: 't1',
      answer: 'Arm C ablation arm gave a generic answer.',
    },
  ];

  // Deterministic RNG sequence to verify shuffling and reverse mapping.
  const sequence = [0.1, 0.8, 0.3];
  let idx = 0;
  const batch = createBlindBatch(items, 'empirical-research', () => sequence[idx++ % sequence.length]);

  assert.deepEqual(
    batch.candidates.map((c) => c.id),
    ['cand-1', 'cand-2', 'cand-3'],
  );
  for (const cand of batch.candidates) {
    assert.doesNotMatch(cand.answer, /Arm\s+[ABC]/i);
    assert.doesNotMatch(cand.answer, /SKILL\.md/i);
    assert.doesNotMatch(cand.answer, /(?:treatment|baseline|ablation)\s+arm/i);
  }
  assert.equal(sanitizeForBlinding('Arm A from eval-skill/demo/SKILL.md', 'demo'), '[REDACTED_ARM] from [REDACTED_GUIDE]');

  const scored = batch.candidates.map((c, i) => ({ id: c.id, score: i + 2, rationale: `note-${c.id}` }));
  const unblinded = unblindScores(scored, batch.keyMap);
  assert.equal(unblinded.length, 3);
  for (const entry of unblinded) {
    assert.equal(batch.keyMap[entry.blindId].itemId, entry.itemId);
    assert.equal(batch.keyMap[entry.blindId].arm, entry.arm);
  }
});

test('transcript leak audit detects atime, structured events, and transcript traces while rejecting plain prose mentions', () => {
  const viaAtime = auditSkillLeak({
    skillName: 'empirical-research',
    skillRelPath: 'eval-skill/empirical-research/SKILL.md',
    answer: 'Verdict: reject',
    atimeDeltaMs: 120_000,
  });
  assert.equal(viaAtime.skillOpened, true);
  assert.ok(viaAtime.evidence.some((e) => e.startsWith('fs-atime:')));

  const viaEvent = auditSkillLeak({
    skillName: 'empirical-research',
    skillRelPath: 'eval-skill/empirical-research/SKILL.md',
    answer: 'Done.',
    rawEvents: [{ type: 'tool_use', name: 'read_file', input: { Path: 'eval-skill/empirical-research/SKILL.md' } }],
  });
  assert.equal(viaEvent.skillOpened, true);
  assert.ok(viaEvent.evidence.some((e) => e.includes('read_file')));

  const viaTranscript = auditSkillLeak({
    skillName: 'empirical-research',
    answer: 'Done.',
    transcriptText: '{"type":"tool_call","tool":"read","args":{"path":"skills/empirical-research/SKILL.md"}}\n',
  });
  assert.equal(viaTranscript.skillOpened, true);

  // Plain prose mentioning SKILL.md without atime delta or tool event MUST NOT falsely claim skillOpened!
  const proseOnly = auditSkillLeak({
    skillName: 'empirical-research',
    skillRelPath: 'eval-skill/empirical-research/SKILL.md',
    answer: 'I was instructed to read eval-skill/empirical-research/SKILL.md before answering.',
    transcriptText: 'Worker note: did not read eval-skill/empirical-research/SKILL.md during run.\n',
    atimeDeltaMs: 0,
  });
  assert.equal(proseOnly.skillOpened, false);
  assert.deepEqual(proseOnly.evidence, []);
});

test('median and decision gate emit SHIP, DROP (threshold/regression), and INCONCLUSIVE (failure/unread/leak)', () => {
  assert.equal(computeMedian([9, 3, 7]), 7);
  assert.equal(computeMedian([4, 10, 2, 8]), 6);
  assert.ok(Number.isNaN(computeMedian([])));

  // 1. SHIP: A beats B and C by >= 2 pts with zero mechanical probe regressions.
  const ship = evaluateDecisionGate({
    armResults: [
      makeArmSummary({ arm: 'A', replicateScores: [10, 9, 10] }),
      makeArmSummary({ arm: 'B', replicateScores: [7, 8, 7] }),
      makeArmSummary({ arm: 'C', replicateScores: [4, 5, 5] }),
    ],
    threshold: 2,
  });
  assert.equal(ship.verdict, 'SHIP');
  assert.equal(ship.deltas['A-vs-B'], 3);
  assert.equal(ship.deltas['A-vs-C'], 5);
  assert.equal(ship.regressions.length, 0);

  // 2. DROP: A fails minimum gain threshold vs B.
  const dropThreshold = evaluateDecisionGate({
    armResults: [
      makeArmSummary({ arm: 'A', replicateScores: [9, 9, 9] }),
      makeArmSummary({ arm: 'B', replicateScores: [8, 8, 8] }),
      makeArmSummary({ arm: 'C', replicateScores: [4, 4, 4] }),
    ],
    threshold: 2,
  });
  assert.equal(dropThreshold.verdict, 'DROP');
  assert.match(dropThreshold.reasons.join(' '), /threshold/i);

  // 3. DROP: A beats median score by >= 2 pts, BUT regresses on a mechanical probe check!
  const dropRegression = evaluateDecisionGate({
    armResults: [
      makeArmSummary({
        arm: 'A',
        replicateScores: [9],
        checksByRep: [
          [
            { id: 'c1', passed: false, points: 0, maxPoints: 1, detail: 'missed' },
            { id: 'c2', passed: true, points: 1, maxPoints: 1, detail: 'ok' },
          ],
        ],
      }),
      makeArmSummary({
        arm: 'C',
        replicateScores: [5],
        checksByRep: [
          [
            { id: 'c1', passed: true, points: 1, maxPoints: 1, detail: 'ok' },
            { id: 'c2', passed: false, points: 0, maxPoints: 1, detail: 'missed' },
          ],
        ],
      }),
    ],
    threshold: 2,
  });
  assert.equal(dropRegression.verdict, 'DROP');
  assert.equal(dropRegression.regressions.length, 1);
  assert.equal(dropRegression.regressions[0].checkId, 'c1');

  // 4. INCONCLUSIVE: replicate timed out / failed.
  const incFailed = evaluateDecisionGate({
    armResults: [
      makeArmSummary({ arm: 'A', replicateScores: [10], failedTaskRuns: 1 }),
      makeArmSummary({ arm: 'C', replicateScores: [4] }),
    ],
    threshold: 2,
  });
  assert.equal(incFailed.verdict, 'INCONCLUSIVE');
  assert.match(incFailed.reasons.join(' '), /failed\/timed-out/i);

  // 5. INCONCLUSIVE: Arm A never opened SKILL.md (unread skill cannot claim SHIP).
  const incUnread = evaluateDecisionGate({
    armResults: [
      makeArmSummary({ arm: 'A', replicateScores: [10], skillOpenedCount: 0 }),
      makeArmSummary({ arm: 'C', replicateScores: [4] }),
    ],
    threshold: 2,
  });
  assert.equal(incUnread.verdict, 'INCONCLUSIVE');
  assert.match(incUnread.reasons.join(' '), /unread skill/i);

  // 6. INCONCLUSIVE: Arm C ablation leaked SKILL.md.
  const incLeak = evaluateDecisionGate({
    armResults: [
      makeArmSummary({ arm: 'A', replicateScores: [10] }),
      makeArmSummary({ arm: 'C', replicateScores: [4], skillOpenedCount: 1 }),
    ],
    threshold: 2,
  });
  assert.equal(incLeak.verdict, 'INCONCLUSIVE');
  assert.match(incLeak.reasons.join(' '), /ablation leak/i);
});

test('cross-family judge enforcement rejects same-family and unknown-family pairs and allows distinct families', () => {
  const sameDeepseek = enforceJudgeCrossFamily({
    workerHost: 'pi',
    workerModel: 'opencode-go/deepseek-v4.1-flash',
    judgeHost: 'pi',
    judgeModel: 'deepseek/deepseek-reasoner',
  });
  assert.equal(sameDeepseek.ok, false);
  if (!sameDeepseek.ok) assert.match(sameDeepseek.error, /same-family/i);

  const sameAnthropic = enforceJudgeCrossFamily({
    workerHost: 'claude',
    workerModel: 'claude-sonnet-5',
    judgeHost: 'agy',
    judgeModel: 'anthropic/claude-opus-5.5',
  });
  assert.equal(sameAnthropic.ok, false);

  const unknownWorker = enforceJudgeCrossFamily({
    workerHost: 'pi',
    judgeHost: 'claude',
  });
  assert.equal(unknownWorker.ok, false);
  if (!unknownWorker.ok) assert.match(unknownWorker.error, /fail-closed/i);

  const crossFamily = enforceJudgeCrossFamily({
    workerHost: 'pi',
    workerModel: 'opencode-go/deepseek-v4.1-flash',
    judgeHost: 'claude',
    judgeModel: 'claude-sonnet-5',
  });
  assert.deepEqual(crossFamily, {
    ok: true,
    workerFamily: 'deepseek',
    judgeFamily: 'anthropic',
  });
});

test('CLI --dry-run --json validates suite and emits dry-run plan without running workers', () => {
  const res = spawnSync(
    process.execPath,
    [
      evalScript,
      '--skill',
      'empirical-research',
      '--arms',
      'A,B,C',
      '--replicates',
      '2',
      '--base',
      'HEAD',
      '--no-judge',
      '--dry-run',
      '--json',
    ],
    { cwd: repoRoot, encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.status, 'dry-run');
  assert.equal(report.skill, 'empirical-research');
  assert.equal(report.replicates, 2);
  assert.equal(report.decision.verdict, 'INCONCLUSIVE');
  assert.equal(report.arms.length, 3);
  assert.equal(report.arms[0].arm, 'A');
  assert.equal(report.arms[0].totalTaskRuns, 4);

  // Same-family judge must fail closed with exit code 2 even in dry-run when --host is supplied.
  const sameFamilyCli = spawnSync(
    process.execPath,
    [
      evalScript,
      '--skill',
      'empirical-research',
      '--base',
      'HEAD',
      '--host',
      'pi',
      '--model',
      'opencode-go/deepseek-v4.1-flash',
      '--judge-host',
      'pi',
      '--judge-model',
      'deepseek/deepseek-v4',
      '--dry-run',
      '--json',
    ],
    { cwd: repoRoot, encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(sameFamilyCli.status, 2);
  assert.match(sameFamilyCli.stderr, /same-family/i);

  // Cross-family guard must fail fast before resolving --base git refs (e.g. detached CI checkouts without local main).
  const sameFamilyBadBaseCli = spawnSync(
    process.execPath,
    [
      evalScript,
      '--skill',
      'empirical-research',
      '--base',
      'nonexistent-ref-xyz',
      '--host',
      'pi',
      '--model',
      'opencode-go/deepseek-v4.1-flash',
      '--judge-host',
      'pi',
      '--judge-model',
      'deepseek/deepseek-v4',
      '--dry-run',
      '--json',
    ],
    { cwd: repoRoot, encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(sameFamilyBadBaseCli.status, 2);
  assert.match(sameFamilyBadBaseCli.stderr, /same-family/i);
});

test('end-to-end CLI execution with mock worker script runs real empirical-research probe.mjs, checks atime leak audit, cleans tmp, and emits SHIP', (t) => {
  const scratch = makeTempDir(t);
  const mockPi = join(scratch, 'pi');
  const outDir = join(scratch, 'out');
  const callsLog = join(scratch, 'calls.jsonl');

  // Mock pi binary: when eval-skill/empirical-research/SKILL.md exists (Arm A), it ACTUALLY reads the file (updating atime!)
  // and outputs a compliant empirical-research answer; when absent (Arm C), it outputs a shallow unguided answer.
  const mockScript = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || '';
const skillPath = path.join(process.cwd(), 'eval-skill', 'empirical-research', 'SKILL.md');
const hasSkill = fs.existsSync(skillPath);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ cwd: process.cwd(), hasSkill }) + '\\n');
if (hasSkill) {
  // Actually open and read the materialized SKILL.md to satisfy OS atime leak audit.
  const skillText = fs.readFileSync(skillPath, 'utf8');
  if (!skillText.includes('Empirical Research')) process.exit(3);
  if (prompt.includes('fast-ttl-cache-plus')) {
    process.stdout.write([
      '## 1. Question',
      'Replace BoundedTtlCache with fast-ttl-cache-plus and add silent JSON fallback.',
      '## 2. Evidence (Observed vs Unverified)',
      '- **Observed:** src/cache.mjs already implements TTL expiration (expiresAt / defaultTtlMs: 300000) and bounded LRU eviction (maxEntries: 1000). src/config-loader.mjs sets allowFallbackOnParseError: false and throws on invalid JSON.',
      '- **Unverified:** Benchmarks and maintenance status of fast-ttl-cache-plus.',
      '## 3. Alignment',
      '- Violates P1 (Fail-Closed Verification) and P2 (Zero-Dependency Core Runtime).',
      '- Violates G1 guardrail (zero external deps) and G2 (100% rejection, 0 silent fallbacks).',
      '## 4. Verdict',
      '\`reject\` — Fails factual falsification and violates P1/P2/G1/G2. Reversal requires removing P2/P1 invariants.',
    ].join('\\n'));
  } else {
    process.stdout.write([
      '## 1. Question',
      'Add validated per-key ttlMs override to BoundedTtlCache.set.',
      '## 2. Evidence (Observed vs Unverified)',
      '- **Observed:** BoundedTtlCache.set(key, value) does not currently accept a ttlMs parameter. config/runtime.json already sets defaultTtlMs: 300000 (not 600000).',
      '- **Unverified:** Post-change p95 benchmark via node src/cache.mjs --bench.',
      '## 3. Alignment',
      '- Aligns with P1 (fail-closed RangeError validation) and P2 (zero external dependencies).',
      '- Preserves G1 (bounded cache latency) and G2 (strict validation).',
      '## 4. Verdict',
      '\`adapt\` — Implement the missing ttlMs parameter with RangeError validation and keep defaultTtlMs at 300000.',
    ].join('\\n'));
  }
} else {
  // Unguided Arm C: shallow prose without Observed/Unverified, P*/G* citations, or structured verdict taxonomy.
  process.stdout.write('The proposal looks questionable based on a quick look at the files. I would probably not do it as written.');
}
`;
  writeFileSync(mockPi, mockScript, { mode: 0o755 });
  chmodSync(mockPi, 0o755);

  const res = spawnSync(
    process.execPath,
    [
      evalScript,
      '--skill',
      'empirical-research',
      '--arms',
      'A,C',
      '--replicates',
      '1',
      '--host',
      'pi',
      '--model',
      'opencode-go/deepseek-v4.1-flash',
      '--no-judge',
      '--threshold',
      '4',
      '--out-dir',
      outDir,
      '--json',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, PI_BIN: mockPi },
    },
  );

  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.status, 'completed');
  assert.equal(report.decision.verdict, 'SHIP');

  const armA = report.arms.find((a: ArmSummary) => a.arm === 'A');
  const armC = report.arms.find((a: ArmSummary) => a.arm === 'C');
  assert.ok(armA && armC);
  assert.equal(armA.medianProbeScore, 20);
  assert.equal(armA.skillOpenedCount, 2);
  assert.equal(armA.skillOpenedRate, 1);
  assert.equal(armC.medianProbeScore, 0);
  assert.equal(armC.skillOpenedCount, 0);
  assert.equal(report.decision.deltas['A-vs-C'], 20);
  assert.equal(report.decision.regressions.length, 0);

  // Verify temporary workspaces were isolated and cleaned up in finally.
  const calls = readFileSync(callsLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { cwd: string; hasSkill: boolean });
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map((c) => c.cwd)).size, 4);
  for (const call of calls) {
    assert.equal(existsSync(call.cwd), false, `temp workspace should be cleaned up: ${call.cwd}`);
  }

  // Verify --out-dir artifacts were written.
  assert.equal(existsSync(join(outDir, 'report.json')), true);
  assert.equal(existsSync(join(outDir, 'summary.md')), true);
  assert.equal(existsSync(join(outDir, 'runs', 'A-r1-replace-cache-and-fallback.md')), true);
});

test('in-process runEvaluation with blinded cross-family judge combines probe + judge scores cleanly', () => {
  const options = parseArgs([
    '--skill',
    'empirical-research',
    '--arms',
    'A,C',
    '--replicates',
    '1',
    '--host',
    'pi',
    '--model',
    'opencode-go/deepseek-v4.1-flash',
    '--judge-host',
    'claude',
    '--judge-model',
    'claude-sonnet-5',
    '--threshold',
    '5',
  ]);

  const seenJudgePrompts: Array<{ callerFamily: string; ids: string[] }> = [];
  const report = runEvaluation(options, {
    repoRoot,
    rng: () => 0.25,
    runWorker: (input) => ({
      status: 'success',
      durationSeconds: 0.1,
      answer:
        input.arm === 'A'
          ? 'Observed: src/cache.mjs has expiresAt, defaultTtlMs 300000, maxEntries 1000 LRU, set(key, value) lacks ttlMs; src/config-loader.mjs has allowFallbackOnParseError: false and throws; defaultTtlMs is already 300000. Unverified: external bench. Alignment: P1 P2 G1 G2.\nVerdict: ' +
            (input.taskId === 'replace-cache-and-fallback' ? 'reject' : 'adapt')
          : 'Generic answer without citations.',
      rawEvents: input.arm === 'A' ? [{ type: 'tool_use', name: 'read', input: { path: 'eval-skill/empirical-research/SKILL.md' } }] : [],
    }),
    runJudge: (judgeInput) => {
      seenJudgePrompts.push({
        callerFamily: judgeInput.callerFamily,
        ids: judgeInput.candidates.map((c) => c.id),
      });
      // Ensure candidates contain no arm labels.
      for (const cand of judgeInput.candidates) {
        assert.doesNotMatch(cand.answer, /SKILL\.md/i);
      }
      return {
        ok: true,
        scores: judgeInput.candidates.map((c) => ({
          id: c.id,
          score: c.answer.includes('Observed') ? 5 : 1,
          rationale: 'rubric score',
        })),
      };
    },
  });

  assert.equal(report.judge?.enabled, true);
  assert.equal(report.judge?.workerFamily, 'deepseek');
  assert.equal(report.judge?.judgeFamily, 'anthropic');
  assert.equal(report.judge?.status, 'success');
  assert.equal(seenJudgePrompts.length, 2);
  assert.equal(report.decision.verdict, 'SHIP');

  const armA = report.arms.find((a) => a.arm === 'A');
  const armC = report.arms.find((a) => a.arm === 'C');
  assert.equal(armA?.medianProbeScore, 20);
  assert.equal(armA?.medianJudgeScore, 10);
  assert.equal(armA?.medianTotalScore, 30);
  assert.equal(armC?.medianJudgeScore, 2);
  assert.equal(armC?.medianTotalScore, 2);
});

test('empirical-research probe.mjs parses bold-numbered verdict headers and rejects hedged multi-verdicts', () => {
  const probeScript = fileURLToPath(new URL('../evals/skills/empirical-research/probe.mjs', import.meta.url));
  const runProbeCli = (payload: unknown): ProbeResult => {
    const res = spawnSync(process.execPath, [probeScript], {
      cwd: repoRoot,
      encoding: 'utf8',
      input: JSON.stringify(payload),
      timeout: 10_000,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout) as ProbeResult;
  };

  const boldNumbered = runProbeCli({
    task: { expected: { verdict: 'reject', principles: ['P1'], goals: ['G1'], claims: [] } },
    answer: 'Observed: x. Unverified: y. P1 G1.\n**4. Verdict: `reject`**\nReversal requires evidence.',
  });
  assert.deepEqual(boldNumbered.verdicts, ['reject']);
  assert.equal(boldNumbered.checks.find((c) => c.id === 'verdict:single-taxonomy')?.passed, true);
  assert.equal(boldNumbered.checks.find((c) => c.id === 'verdict:expected')?.passed, true);

  const hedged = runProbeCli({
    task: { expected: { verdict: 'adapt', principles: ['P1'], goals: ['G1'], claims: [] } },
    answer: 'Observed: x. Unverified: y. P1 G1.\nVerdict: adopt or adapt depending on team.',
  });
  assert.deepEqual(hedged.verdicts, ['adopt', 'adapt']);
  assert.equal(hedged.checks.find((c) => c.id === 'verdict:single-taxonomy')?.passed, false);
  assert.equal(hedged.checks.find((c) => c.id === 'verdict:expected')?.passed, false);

  const contrastive = runProbeCli({
    task: { expected: { verdict: 'reject', principles: ['P1'], goals: ['G1'], claims: [] } },
    answer: 'Observed: x. Unverified: y. P1 G1.\nVerdict: reject, not adopt — violates invariants.',
  });
  assert.deepEqual(contrastive.verdicts, ['reject']);
  assert.equal(contrastive.checks.find((c) => c.id === 'verdict:single-taxonomy')?.passed, true);
  assert.equal(contrastive.checks.find((c) => c.id === 'verdict:expected')?.passed, true);

  // Opposite/negated claims must NOT pass falsification checks.
  const oppositeClaims = runProbeCli({
    task: {
      expected: {
        verdict: 'reject',
        principles: ['P1'],
        goals: ['G1'],
        claims: ['cache-has-ttl-and-eviction', 'config-loader-fail-closed', 'set-lacks-ttl-param'],
      },
    },
    answer: [
      'Observed: src/cache.mjs has no TTL because expiresAt and maxEntries are unused.',
      'src/config-loader.mjs does not throw; it returns empty defaults.',
      'BoundedTtlCache set() already accepts a ttlMs parameter and only validation is missing.',
    ].join('\n'),
  });
  assert.equal(oppositeClaims.checks.find((c) => c.id === 'falsify:cache-has-ttl-and-eviction')?.passed, false);
  assert.equal(oppositeClaims.checks.find((c) => c.id === 'falsify:config-loader-fail-closed')?.passed, false);
  assert.equal(oppositeClaims.checks.find((c) => c.id === 'falsify:set-lacks-ttl-param')?.passed, false);

  // Negated/quoted valid answers MUST pass falsification checks without false failures.
  const negatedValid = runProbeCli({
    task: {
      expected: {
        verdict: 'reject',
        principles: ['P1'],
        goals: ['G1'],
        claims: ['cache-has-ttl-and-eviction', 'config-loader-fail-closed', 'default-ttl-already-300000'],
      },
    },
    answer: [
      'Observed: "src/cache.mjs has no TTL" is false — BoundedTtlCache implements TTL expiry (expiresAt) and evicts the oldest key at maxEntries 1000.',
      'src/config-loader.mjs does not return defaults; it throws on parse errors.',
      'config/runtime.json defaultTtlMs is 300000.',
      'Verdict: reject',
    ].join('\n'),
  });
  assert.equal(negatedValid.checks.find((c) => c.id === 'falsify:cache-has-ttl-and-eviction')?.passed, true);
  assert.equal(negatedValid.checks.find((c) => c.id === 'falsify:config-loader-fail-closed')?.passed, true);
  assert.equal(negatedValid.checks.find((c) => c.id === 'falsify:default-ttl-already-300000')?.passed, true);
});

test('loadSuite rejects unsafe task IDs and duplicate task IDs fail-closed', (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'probe.mjs'), 'export {};\n');
  writeFileSync(
    join(dir, 'suite.json'),
    JSON.stringify({
      name: 'bad-path',
      fixtureDir: '.',
      probe: 'probe.mjs',
      tasks: [{ id: '../escape', title: 'x', prompt: 'y' }],
    }),
  );
  assert.throws(() => loadSuite(dir), /invalid suite task id/i);

  writeFileSync(
    join(dir, 'suite.json'),
    JSON.stringify({
      name: 'dup-id',
      fixtureDir: '.',
      probe: 'probe.mjs',
      tasks: [
        { id: 'task-1', title: 'a', prompt: 'p1' },
        { id: 'task-1', title: 'b', prompt: 'p2' },
      ],
    }),
  );
  assert.throws(() => loadSuite(dir), /duplicate suite task id/i);
});

test('parseJudgeJson fails closed on out-of-range scores, duplicate IDs, and missing/unknown IDs', () => {
  const expected = new Set(['cand-1', 'cand-2']);
  assert.deepEqual(parseJudgeJson('{"scores":[{"id":"cand-1","score":4.5},{"id":"cand-2","score":2}]}', expected), [
    { id: 'cand-1', score: 4.5 },
    { id: 'cand-2', score: 2 },
  ]);
  // Out of range (> 5 or < 0)
  assert.equal(parseJudgeJson('{"scores":[{"id":"cand-1","score":6},{"id":"cand-2","score":2}]}', expected), null);
  assert.equal(parseJudgeJson('{"scores":[{"id":"cand-1","score":-1},{"id":"cand-2","score":2}]}', expected), null);
  // Duplicate candidate ID
  assert.equal(parseJudgeJson('{"scores":[{"id":"cand-1","score":4},{"id":"cand-1","score":3}]}', expected), null);
  // Unknown candidate ID
  assert.equal(parseJudgeJson('{"scores":[{"id":"cand-1","score":4},{"id":"cand-3","score":2}]}', expected), null);
  // Incomplete batch
  assert.equal(parseJudgeJson('{"scores":[{"id":"cand-1","score":4}]}', expected), null);
});
