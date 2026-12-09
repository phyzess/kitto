import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'vitest';
import { resolveTaskRoutes, type ResolvedTaskPlan } from '../lib/routing-resolver.ts';
import { routeQuestions } from '../lib/routing-command.ts';
import { requireCliBin } from './helpers/kitto-fixture.ts';
import type { ProbeSnapshot } from '../lib/routing-probe.ts';

type Json = Record<string, any>;
const peak = Date.parse('2026-11-25T02:00:00Z');
const offPeak = Date.parse('2026-11-28T12:00:00Z');
const soon = Date.parse('2026-11-25T00:50:00Z');
const iso = (v: number) => new Date(v).toISOString();
const resetsAt = iso(peak + 3_600_000);
const json = (v: string): Json => JSON.parse(v);

const base = {
  available: true,
  dispatchable: true,
  fallback: 'none',
  dataAllowed: true,
  accountVerified: true,
  efforts: ['low', 'medium', 'high'],
};
const goRoute = (model: string, canonicalModel: string, extra: Json = {}): Json => ({
  ...base,
  provider: 'opencode-go',
  model,
  canonicalModel,
  upstream: 'opencode-go',
  account: 'my-go',
  billing: 'go-included',
  quotaReady: true,
  ...extra,
});
const deepseekFlash = goRoute('deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-1017');
const glmFlash = goRoute('glm-5.3-flash', 'zhipuai/glm-5.3-flash');
const glm = goRoute('glm-5.3', 'zhipuai/glm-5.3');
const kimi = goRoute('kimi-k3.1-pro', 'moonshotai/kimi-k3.1-pro');
const grok = goRoute('grok-4.7', 'xai/grok-4.7');
const sol = {
  ...base,
  provider: 'openai-codex',
  model: 'gpt-6.2-sol',
  canonicalModel: 'openai/gpt-6.2-sol',
  upstream: 'openai-codex',
  account: 'codex-personal',
  billing: 'subscription',
};
const metered = {
  ...base,
  provider: 'deepseek-official',
  model: 'deepseek-v4.1-flash',
  canonicalModel: 'deepseek/deepseek-v4.1-flash-1017',
  upstream: 'deepseek-official',
  account: 'deepseek-account',
  billing: 'metered',
  estimateUsd: 0.42,
};

const role = (id: string, extra: Json = {}): Json => ({
  id,
  workRevision: 'diff-1',
  data: 'personal',
  effects: 'read',
  dependencies: [],
  ...extra,
});
const plan = (roles: Json[], routes: Json[], at = peak): Json => ({
  id: 'work-item',
  host: { kind: 'dsh', surface: 'teams', session: 'test-session', observedAt: iso(at), routes },
  roles,
});
const probe = (pools: Record<string, Json> = {}): ProbeSnapshot => ({
  schema: 1,
  observedAt: iso(peak),
  networkUsed: false,
  pricingWindows: {},
  pools: pools as unknown as ProbeSnapshot['pools'],
  warnings: [],
});
const poolEntry = (pool: string, upstream: string, status: string, extra: Json = {}): Json => ({
  pool,
  upstream,
  probeMode: 'skipped-offline',
  health: {
    pool,
    upstream,
    status,
    available: status === 'healthy' || status === 'tight',
    tight: status === 'tight',
    needsReprobe: false,
    reason: status,
    ...extra,
  },
});
const rowOf = (r: ResolvedTaskPlan, id: string) => {
  const row = r.rows.find((i) => i.id === id);
  assert.ok(row);
  return row;
};
const cliRunner = (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), 'kitto-routing-resolver-'));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, KITTO_HOME: home };
  return {
    home,
    run: (...args: string[]) =>
      spawnSync(process.execPath, [requireCliBin(), 'route', ...args], { encoding: 'utf8', env, timeout: 60_000 }),
  };
};

test('pricing windows, sticky sessions, peak fallback, and long-context tariff routing', () => {
  const peakRes = resolveTaskRoutes(
    plan([role('batch-1', { choice: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } })], [deepseekFlash, glmFlash]),
    { now: peak },
  );
  const peakRow = rowOf(peakRes, 'batch-1');
  assert.deepEqual(
    [peakRow.status, peakRow.rerouteReason, peakRow.route?.model],
    ['auto-rerouted', 'deepseek-peak-avoided', 'glm-5.3-flash'],
  );
  assert.equal(peakRow.fallbackChain[0].model, 'deepseek-v4.1-flash');
  assert.equal(peakRow.fallbackChain[0].pricingLabel, 'peak');

  const soonRow = rowOf(
    resolveTaskRoutes(
      plan([role('batch-1', { choice: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } })], [deepseekFlash, glmFlash], soon),
      { now: soon },
    ),
    'batch-1',
  );
  assert.equal(soonRow.route?.model, 'glm-5.3-flash');

  const peakOnly = rowOf(
    resolveTaskRoutes(plan([role('verify-1', { choice: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } })], [deepseekFlash]), {
      now: peak,
    }),
    'verify-1',
  );
  assert.equal(peakOnly.status, 'ready');
  assert.ok(peakOnly.trace.includes('peak-fallback-only'));

  const offRes = resolveTaskRoutes(plan([role('batch-1'), role('verify-1')], [deepseekFlash, glmFlash], offPeak), { now: offPeak });
  for (const id of ['batch-1', 'verify-1']) {
    assert.equal(rowOf(offRes, id).route?.model, 'deepseek-v4.1-flash');
    assert.equal(rowOf(offRes, id).fallbackChain[0].model, 'glm-5.3-flash');
  }

  const stickyPlan = plan(
    [
      role('batch-1', {
        choice: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
        sessionStickyRoute: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      }),
    ],
    [{ ...deepseekFlash, pool: 'team-go' }, glmFlash],
  );
  const kept = rowOf(resolveTaskRoutes(stickyPlan, { now: peak }), 'batch-1');
  assert.equal(kept.route?.model, 'deepseek-v4.1-flash');
  assert.ok(kept.trace.includes('sticky-session-preserved'));
  const heldSticky = rowOf(
    resolveTaskRoutes(stickyPlan, {
      now: peak,
      probe: probe({ 'team-go': poolEntry('team-go', 'opencode-go', 'held-quota', { window: '5h' }) }),
    }),
    'batch-1',
  );
  assert.equal(heldSticky.route?.model, 'glm-5.3-flash');

  const longCtx = rowOf(
    resolveTaskRoutes(
      plan(
        [
          role('implementer', {
            allowPremium: true,
            expectedTokens: { input: 120_000, output: 12_000, cacheHitRatio: 0.85, promptTokens: 250_000 },
          }),
        ],
        [grok, kimi],
        offPeak,
      ),
      { now: offPeak },
    ),
    'implementer',
  );
  assert.equal(longCtx.route?.model, 'kimi-k3.1-pro');
  assert.equal(longCtx.fallbackChain.find((o) => o.model === 'grok-4.7')?.longContextApplied, true);
});

test('capability floor, metered authorization, independence gate, headroom, and model-scoped holds', () => {
  const heldImpl = rowOf(
    resolveTaskRoutes(
      plan([role('implement-1', { choice: { provider: 'openai-codex', model: 'gpt-6.2-sol' } })], [sol, glm, deepseekFlash, glmFlash]),
      { now: peak, probe: probe({ 'openai-codex': poolEntry('openai-codex', 'openai-codex', 'held-quota', { window: '5h' }) }) },
    ),
    'implement-1',
  );
  assert.deepEqual([heldImpl.status, heldImpl.rerouteReason, heldImpl.route?.model], ['auto-rerouted', 'pool-held-quota:5h', 'glm-5.3']);
  assert.ok(heldImpl.rejected.some((i) => i.model === 'deepseek-v4.1-flash' && i.reason === 'capability-under-floor'));

  const metPending = resolveTaskRoutes(plan([role('verify-1')], [metered], offPeak), { now: offPeak });
  assert.equal(rowOf(metPending, 'verify-1').status, 'decision-required');
  assert.ok(routeQuestions(metPending)[0].options.some((o) => o.label.includes('$0.42')));
  assert.equal(
    rowOf(resolveTaskRoutes(plan([role('verify-1', { allowMetered: true })], [metered], offPeak), { now: offPeak }), 'verify-1').status,
    'ready',
  );
  assert.equal(
    rowOf(resolveTaskRoutes(plan([role('verify-1', { maxUsd: 1 })], [metered], offPeak), { now: offPeak }), 'verify-1').route?.approvedUsd,
    1,
  );

  const ind = rowOf(
    resolveTaskRoutes(
      plan(
        [role('reviewer', { reviewGate: 'independent', implementers: [{ canonicalModel: 'zhipuai/glm-5.3-flash', family: 'zhipuai' }] })],
        [glm, kimi, glmFlash],
        offPeak,
      ),
      { now: offPeak },
    ),
    'reviewer',
  );
  assert.equal(ind.route?.model, 'kimi-k3.1-pro');
  assert.ok(ind.rejected.some((i) => i.model === 'glm-5.3' && i.reason === 'not-independent'));
  const blocked = rowOf(
    resolveTaskRoutes(
      plan(
        [
          role('reviewer', {
            reviewGate: 'independent',
            implementers: [
              { canonicalModel: 'zhipuai/glm-5.3-flash', family: 'zhipuai' },
              { canonicalModel: 'moonshotai/kimi-k3.1-pro', family: 'moonshotai' },
            ],
          }),
        ],
        [glm, kimi, glmFlash],
        offPeak,
      ),
      { now: offPeak },
    ),
    'reviewer',
  );
  assert.deepEqual([blocked.status, blocked.reason], ['unavailable', 'external-review-pending']);

  const headroom = resolveTaskRoutes(
    plan(
      [
        role('reviewer', { roleKind: 'review', choice: { provider: 'opencode-go', model: 'glm-5.3' }, maxMonthlyGoFraction: 0.015 }),
        role('batch-1', { choice: { provider: 'opencode-go', model: 'glm-5.3-flash' }, maxMonthlyGoFraction: 0.015 }),
      ],
      [glm, glmFlash, sol],
    ),
    {
      now: peak,
      probe: probe({
        'opencode-go': {
          ...poolEntry('opencode-go', 'opencode-go', 'healthy'),
          goMeter: { status: 'available', remaining: 0.02, limitingWindow: 'weekly', resetsAt },
        },
      }),
    },
  );
  assert.equal(rowOf(headroom, 'reviewer').route?.model, 'glm-5.3');
  assert.deepEqual(
    [rowOf(headroom, 'batch-1').rerouteReason, rowOf(headroom, 'batch-1').route?.model],
    ['pool-headroom-reallocated', 'gpt-6.2-sol'],
  );

  const model = 'deepseek-v4.1-flash';
  const modelHeld = rowOf(
    resolveTaskRoutes(plan([role('batch-1')], [deepseekFlash, glmFlash], offPeak), {
      now: offPeak,
      probe: probe({
        'opencode-go': {
          ...poolEntry('opencode-go', 'opencode-go', 'healthy'),
          modelHealth: {
            [model]: {
              pool: 'opencode-go',
              upstream: 'opencode-go',
              model,
              status: 'held-outage',
              available: false,
              tight: false,
              needsReprobe: false,
              reason: 'upstream-outage',
            },
          },
        },
      }),
    }),
    'batch-1',
  );
  assert.equal(modelHeld.route?.model, 'glm-5.3-flash');
  assert.ok(modelHeld.trace.includes(`model-held:${model}`));
});

test('route resolve CLI handles pool holds, model holds, role shortcuts, and validation errors', (t) => {
  const { home, run } = cliRunner(t);
  assert.equal(
    run(
      'report-failure',
      '--pool',
      'openai-codex',
      '--upstream',
      'openai-codex',
      '--kind',
      'quota',
      '--window',
      '5h',
      '--resets-at',
      resetsAt,
      '--now',
      iso(peak),
    ).status,
    0,
  );
  const file = join(home, 'plan.json'),
    probeFile = join(home, 'probe.json');
  writeFileSync(
    file,
    JSON.stringify(plan([role('implement-1', { choice: { provider: 'openai-codex', model: 'gpt-6.2-sol' } })], [sol, glm, deepseekFlash])),
  );
  const res = run('resolve', '--input', file, '--now', iso(peak));
  assert.equal(res.status, 0, res.stderr);
  assert.equal(json(res.stdout).rows[0].route.model, 'glm-5.3');
  writeFileSync(probeFile, JSON.stringify(probe({})));
  assert.equal(json(run('resolve', '--input', file, '--probe', probeFile, '--now', iso(peak)).stdout).rows[0].route.model, 'gpt-6.2-sol');
  assert.match(run('resolve', '--input', file, '--policy', 'turbo').stderr, /Usage: kitto route resolve/);

  const model = 'deepseek-v4.1-flash',
    mFile = join(home, 'm-plan.json'),
    mProbe = join(home, 'm-probe.json');
  writeFileSync(mFile, JSON.stringify(plan([role('batch-1')], [deepseekFlash, glmFlash], offPeak)));
  assert.equal(
    run('report-failure', '--pool', 'opencode-go', '--upstream', 'opencode-go', '--kind', 'quota', '--model', model, '--now', iso(peak))
      .status,
    0,
  );
  const p1 = run('probe', '--now', iso(peak), '--no-cache');
  assert.equal(json(p1.stdout).pools['opencode-go'].modelHealth[model].available, false);
  writeFileSync(mProbe, p1.stdout);
  assert.equal(
    json(run('resolve', '--input', mFile, '--probe', mProbe, '--now', iso(offPeak)).stdout).rows[0].route.model,
    'glm-5.3-flash',
  );
  assert.equal(
    run(
      'clear-pool',
      '--pool',
      'opencode-go',
      '--upstream',
      'opencode-go',
      '--model',
      model,
      '--reason',
      'restored',
      '--now',
      iso(peak + 60_000),
    ).status,
    0,
  );
  const p2 = run('probe', '--now', iso(offPeak), '--no-cache');
  writeFileSync(mProbe, p2.stdout);
  assert.equal(json(run('resolve', '--input', mFile, '--probe', mProbe, '--now', iso(offPeak)).stdout).rows[0].route.model, model);

  for (const host of ['pi', 'codex', 'dsh']) {
    const r = run(
      'resolve',
      '--role',
      'reviewer',
      '--tier',
      'T1',
      '--host',
      host,
      '--exclude-family',
      'openai',
      '--policy',
      'balanced',
      '--now',
      iso(offPeak),
      '--no-auto-probe',
      '--json',
    );
    assert.equal(r.status, 0, r.stderr);
    const out = json(r.stdout);
    assert.notEqual(out.rows[0].route.family, 'openai');
    assert.ok(out.rows[0].fallbackChain.every((o: Json) => o.family !== 'openai'));
  }

  for (const [args, diag] of [
    [['resolve', '--role', 'not a role', '--tier', 'T1', '--host', 'pi'], /Invalid --role/],
    [['resolve', '--role', 'reviewer', '--tier', 'T9', '--host', 'pi'], /Invalid --tier/],
    [['resolve', '--role', 'reviewer', '--tier', 'T1', '--host', 'unknown'], /Invalid --host/],
    [
      ['resolve', '--role', 'implementer', '--tier', 'T1', '--host', 'pi', '--exclude-family', 'openai'],
      /--exclude-family is only supported for review roles/,
    ],
    [['resolve', '--role', 'reviewer', '--tier', 'T1', '--host', 'pi', '--exclude-family', 'openai/family'], /Invalid --exclude-family/],
  ] as const) {
    const r = run(...args);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, diag);
    assert.doesNotMatch(r.stderr, /Usage: kitto route resolve/);
  }
});
