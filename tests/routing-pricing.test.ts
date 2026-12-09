import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'vitest';
import {
  BUILTIN_ROUTE_CANONICAL,
  CANONICAL_MODELS,
  KNOWN_FAMILIES,
  SUPPORTED_UPSTREAMS,
  isSupportedUpstream,
  loadLocalRoutingOverrides,
  lookupBuiltinRoute,
  lookupCanonicalModel,
  parseCanonicalIdentity,
} from '../lib/routing-catalog.ts';
import {
  BUILTIN_PRICING_SCHEDULES,
  DEEPSEEK_PEAK_UTC_SCHEDULE,
  evaluatePricingWindow,
  estimateRouteCostUsd,
  utcDateKey,
} from '../lib/routing-pricing.ts';

const at = (iso: string) => Date.parse(iso);
const MONDAY_PEAK = at('2026-11-23T02:00:00Z');
const MONDAY_OFF_PEAK = at('2026-11-23T12:00:00Z');
const approx = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);

function temporaryHome(t: TestContext, files: Record<string, string> = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'kitto-routing-profiles-'));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(home, name), content);
  return home;
}

test('catalog upstreams, families, canonical identities, and built-in aliases resolve cleanly', () => {
  assert.deepEqual(SUPPORTED_UPSTREAMS, ['openai-codex', 'opencode-go', 'deepseek-official', 'anthropic', 'openrouter', 'antigravity']);
  for (const u of SUPPORTED_UPSTREAMS) assert.equal(isSupportedUpstream(u), true);
  assert.equal(isSupportedUpstream('xai') || isSupportedUpstream(42), false);

  assert.deepEqual([...KNOWN_FAMILIES].sort(), [
    'alibaba',
    'anthropic',
    'deepseek',
    'google',
    'minimax',
    'moonshotai',
    'openai',
    'tencent',
    'xai',
    'xiaomi',
    'zhipuai',
  ]);
  for (const f of KNOWN_FAMILIES) assert.equal(parseCanonicalIdentity(`${f}/model`)?.family, f);
  assert.deepEqual(parseCanonicalIdentity('OpenAI/GPT-6.2-Sol'), { canonicalModel: 'openai/gpt-6.2-sol', family: 'openai' });
  for (const bad of ['unknown/model', 'openai', 'openai/a/b', null]) assert.equal(parseCanonicalIdentity(bad), null);
  assert.equal(lookupCanonicalModel('ANTHROPIC/CLAUDE-OPUS-4-6')?.tier, 2);
  assert.equal(lookupCanonicalModel('openai/unknown'), null);

  const sol = lookupCanonicalModel('openai/gpt-6.2-sol')!;
  assert.deepEqual(
    [sol.family, sol.tier, sol.premium, sol.contextWindow, sol.pricing.longContextThreshold],
    ['openai', 1, false, 400_000, 272_000],
  );
  assert.deepEqual(sol.pricing.base, [2, 0.1, 10]);
  assert.deepEqual(sol.pricing.long, [4, 0.2, 15]);
  assert.equal(lookupCanonicalModel('deepseek/deepseek-v4.1-flash-1017')?.pricing.pricingScheduleId, 'deepseek-peak-utc');
  assert.equal(lookupCanonicalModel('anthropic/claude-opus-4-6')?.premium, true);
  assert.equal(lookupCanonicalModel('deepseek/deepseek-v4-pro')?.capabilities.vision, false);

  for (const [key, canonicalId] of BUILTIN_ROUTE_CANONICAL) {
    const [upstream, model] = key.split('/');
    assert.equal(lookupBuiltinRoute(upstream, model), CANONICAL_MODELS.get(canonicalId), key);
  }
  assert.equal(lookupBuiltinRoute('deepseek-official', 'deepseek-flash')?.canonicalId, 'deepseek/deepseek-v4.1-flash-1017');
  assert.equal(lookupBuiltinRoute('openai-codex', 'gpt-6.2-astra')?.tier, 2);
  assert.equal(lookupBuiltinRoute('anthropic', 'claude-sonnet-5-5')?.capabilities.vision, true);
  assert.equal(lookupBuiltinRoute('opencode-go', 'unknown-model'), null);
});

test('local routing overrides validate schema, shapes, size, and disallow secret-like keys', (t) => {
  assert.deepEqual(loadLocalRoutingOverrides(temporaryHome(t)), { status: 'missing' });
  const ok = loadLocalRoutingOverrides(
    temporaryHome(t, {
      'routing-profiles.json': JSON.stringify({
        schema: 1,
        models: { 'openai/gpt-6.2-sol': { premium: true, tier: 2 } },
        holidayOverrides: ['2026-12-25', '2027-01-01'],
        poolSoftBudgets: { 'go-default': { rolling5hUsd: 12.5, weeklyRequests: 200 } },
      }),
    }),
  );
  assert.equal(ok.status, 'ok');
  if (ok.status === 'ok') assert.deepEqual(ok.overrides.holidayOverrides, ['2026-12-25', '2027-01-01']);

  const badCases: Array<[string, string]> = [
    ['unsupported-schema', JSON.stringify({ schema: 2 })],
    ['invalid-json', '{"schema":1,'],
    ['invalid-models', JSON.stringify({ schema: 1, models: [] })],
    ['invalid-holiday-overrides', JSON.stringify({ schema: 1, holidayOverrides: ['2026-1-1'] })],
    ['invalid-pool-soft-budgets', JSON.stringify({ schema: 1, poolSoftBudgets: { go: { weeklyUsd: -5 } } })],
    ['invalid-pool-soft-budgets', JSON.stringify({ schema: 1, poolSoftBudgets: { go: { monthlyUsd: 5 } } })],
    ['invalid-pool-soft-budgets', JSON.stringify({ schema: 1, poolSoftBudgets: { go: {} } })],
    ['file-too-large', ' '.repeat(256 * 1024 + 1)],
    ['secret-like-field-disallowed', JSON.stringify({ schema: 1, models: { 'openai/gpt-6.2-sol': { apiKey: 'x' } } })],
    [
      'secret-like-field-disallowed',
      JSON.stringify({ schema: 1, models: { 'openai/gpt-6.2-sol': { headers: [{ Authorization: 'x' }] } } }),
    ],
  ];
  for (const [reason, content] of badCases) {
    assert.deepEqual(
      loadLocalRoutingOverrides(temporaryHome(t, { 'routing-profiles.json': content })),
      { status: 'invalid', reason },
      reason,
    );
  }
});

test('pricing windows enforce UTC boundaries, buffers, weekends, holidays, remote multipliers, and cost estimates', () => {
  for (const s of BUILTIN_PRICING_SCHEDULES)
    for (const m of s.models) assert.equal(lookupCanonicalModel(m)?.pricing.pricingScheduleId, s.id);
  assert.deepEqual(
    DEEPSEEK_PEAK_UTC_SCHEDULE.windows.map((w) => [w.startMinuteUtc, w.endMinuteUtc, w.multiplier]),
    [
      [60, 240, 2],
      [360, 600, 2],
    ],
  );
  assert.equal(utcDateKey(at('2026-11-23T23:59:59Z')), '2026-11-23');

  const flash = 'deepseek/deepseek-v4.1-flash-1017';
  for (const [iso, label, eff, soon, mins, reason] of [
    ['2026-11-23T00:59:59Z', 'off-peak', 2, true, 1, 'entering-peak-window-soon'],
    ['2026-11-23T01:00:00Z', 'peak', 2, false, 180, 'in-peak-window'],
    ['2026-11-23T03:59:59Z', 'peak', 2, false, 1, 'in-peak-window'],
    ['2026-11-23T04:00:00Z', 'off-peak', 1, false, 120, 'weekday-off-peak'],
    ['2026-11-23T06:00:00Z', 'peak', 2, false, 240, 'in-peak-window'],
    ['2026-11-23T10:00:00Z', 'off-peak', 1, false, 900, 'weekday-off-peak'],
  ] as const) {
    const ev = evaluatePricingWindow(flash, at(iso));
    assert.deepEqual(
      [ev.label, ev.effectiveMultiplier, ev.enteringPeakSoon, ev.minutesUntilChange, ev.reason],
      [label, eff, soon, mins, reason],
      iso,
    );
  }

  assert.equal(
    evaluatePricingWindow('deepseek/deepseek-v4-pro', at('2026-11-23T00:30:00Z'), { expectedDurationMinutes: 40 }).effectiveMultiplier,
    2,
  );
  for (const iso of ['2026-11-21T02:00:00Z', '2026-11-21T08:00:00Z', '2026-11-22T02:00:00Z', '2026-11-22T08:00:00Z']) {
    assert.equal(evaluatePricingWindow(flash, at(iso)).reason, 'weekend-off-peak');
  }
  assert.equal(evaluatePricingWindow(flash, at('2026-11-22T23:50:00Z')).effectiveMultiplier, 1);
  assert.equal(evaluatePricingWindow(flash, at('2026-11-22T23:50:00Z'), { expectedDurationMinutes: 80 }).effectiveMultiplier, 2);
  assert.equal(evaluatePricingWindow(flash, MONDAY_PEAK, { holidayOverrides: ['2026-11-23'] }).reason, 'holiday-override');
  assert.equal(evaluatePricingWindow('openai/gpt-6.2-sol', MONDAY_PEAK).reason, 'no-time-window-pricing');
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(evaluatePricingWindow(flash, bad).reason, 'invalid-timestamp');
  }

  assert.equal(
    evaluatePricingWindow('openai/gpt-6.2-sol', MONDAY_OFF_PEAK, { remoteMultipliers: [{ factor: 1.5 }, { factor: 2 }, { factor: 0.5 }] })
      .currentMultiplier,
    3,
  );
  const timed = { factor: 2, utcStart: '01:00', utcEnd: '04:00', utcDays: [1] };
  assert.equal(evaluatePricingWindow('openai/gpt-6.2-sol', MONDAY_PEAK, { remoteMultipliers: [timed] }).minutesUntilChange, 120);
  assert.equal(
    evaluatePricingWindow('openai/gpt-6.2-sol', at('2026-11-23T00:50:00Z'), { remoteMultipliers: [timed], boundaryBufferMinutes: 15 })
      .enteringPeakSoon,
    true,
  );

  const sol = lookupCanonicalModel('openai/gpt-6.2-sol')!;
  approx(estimateRouteCostUsd(sol.pricing, { input: 100_000, output: 0, cacheHitRatio: 0.5 })!.usd, 0.105);
  approx(estimateRouteCostUsd(sol.pricing, { input: 100_000, output: 0, cacheHitRatio: 0.5 }, 2)!.usd, 0.21);
  approx(estimateRouteCostUsd(sol.pricing, { input: 100_000, output: 0, cacheHitRatio: 1 })!.usd, 0.01);
  approx(estimateRouteCostUsd(sol.pricing, { input: 300_000, output: 100_000, promptTokens: 300_000 })!.usd, 2.7);
  assert.equal(estimateRouteCostUsd(sol.pricing, { input: 272_000, output: 0, promptTokens: 272_000 })!.longContextApplied, false);
  assert.equal(estimateRouteCostUsd(sol.pricing, { input: 272_001, output: 0, promptTokens: 272_001 })!.longContextApplied, true);
  approx(estimateRouteCostUsd(lookupCanonicalModel('xai/grok-4.7')!.pricing, { input: 250_000, output: 0, promptTokens: 250_000 })!.usd, 1);
  assert.equal(estimateRouteCostUsd(sol.pricing, { input: -1, output: 0 }), null);
  assert.equal(estimateRouteCostUsd(sol.pricing, { input: 1_000, output: 0, cacheHitRatio: 1.5 }), null);
  assert.equal(estimateRouteCostUsd(sol.pricing, { input: 1_000, output: 0 }, 0), null);
});
