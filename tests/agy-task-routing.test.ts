import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { evaluateAgyTaskRoutes } from '../integration/agy-task-routing.ts';
import { resolveTaskRoutes } from '../lib/routing-resolver.ts';
import { planTaskRoutes } from '../lib/task-route-plan.ts';
import type { ProbeSnapshot } from '../lib/routing-probe.ts';
import type { HostRoute } from '../types/kitto.d.ts';

const NOW = Date.parse('2026-12-08T03:00:00Z');
const OBSERVED = new Date(NOW).toISOString();

const HEALTHY_PROBE: ProbeSnapshot = {
  schema: 1,
  observedAt: OBSERVED,
  networkUsed: false,
  pricingWindows: {},
  pools: {
    antigravity: {
      pool: 'antigravity',
      upstream: 'antigravity',
      probeMode: 'active-api',
      health: {
        pool: 'antigravity',
        upstream: 'antigravity',
        status: 'healthy',
        available: true,
        tight: false,
        needsReprobe: false,
        reason: 'agy-usage-within-limits',
      },
    },
  },
  warnings: [],
};

const AGY_ROUTES: HostRoute[] = [
  {
    provider: 'antigravity',
    model: 'gemini-4-neon',
    canonicalModel: 'google/gemini-4-neon',
    family: 'google',
    tier: 2,
    upstream: 'antigravity',
    account: 'agy-sub',
    billing: 'subscription',
    pool: 'antigravity',
    available: true,
    accountVerified: true,
    dataAllowed: true,
    allowedData: ['public', 'internal'],
    efforts: ['low', 'medium', 'high', 'xhigh'],
    dispatchable: true,
    fallback: 'none',
  },
  {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    canonicalModel: 'google/gemini-4-hydrogen',
    family: 'google',
    tier: 1,
    upstream: 'antigravity',
    account: 'agy-sub',
    billing: 'subscription',
    pool: 'antigravity',
    available: true,
    accountVerified: true,
    dataAllowed: true,
    allowedData: ['public', 'internal'],
    efforts: ['low', 'medium', 'high', 'xhigh'],
    dispatchable: true,
    fallback: 'none',
  },
  {
    provider: 'antigravity',
    model: 'claude-sonnet-5-5',
    canonicalModel: 'anthropic/claude-sonnet-5-5',
    family: 'anthropic',
    tier: 1,
    upstream: 'antigravity',
    account: 'agy-sub',
    billing: 'subscription',
    pool: 'antigravity',
    available: true,
    accountVerified: true,
    dataAllowed: true,
    allowedData: ['public', 'internal'],
    efforts: ['low', 'medium', 'high'],
    dispatchable: true,
    fallback: 'none',
  },
  {
    provider: 'antigravity',
    model: 'claude-opus-5-5',
    canonicalModel: 'anthropic/claude-opus-5-5',
    family: 'anthropic',
    tier: 2,
    upstream: 'antigravity',
    account: 'agy-sub',
    billing: 'subscription',
    pool: 'antigravity',
    available: true,
    accountVerified: true,
    dataAllowed: true,
    allowedData: ['public', 'internal'],
    efforts: ['low', 'medium', 'high'],
    dispatchable: true,
    fallback: 'none',
  },
];

test('planTaskRoutes and resolveTaskRoutes accept agy surfaces', () => {
  for (const surface of ['current', 'subagent', 'workflow', 'swarm', 'headless']) {
    const plan = planTaskRoutes(
      {
        id: 'agy-surface-check',
        host: {
          kind: 'agy',
          surface,
          session: 'conv-1',
          observedAt: OBSERVED,
          current: { provider: 'antigravity', model: 'gemini-4-neon' },
          routes: AGY_ROUTES,
        },
        roles: [
          {
            id: 'implement',
            workRevision: 'rev-1',
            data: 'public',
            effects: 'write',
            dependencies: [],
          },
        ],
      },
      NOW,
    );
    assert.notEqual(plan.status, 'invalid', surface);
  }
});

test('evaluateAgyTaskRoutes enforces strict surface dispatchability with isolated KITTO_HOME', (t: TestContext) => {
  const scratchHome = mkdtempSync(join(tmpdir(), 'kitto-agy-routing-'));
  const prevKittoHome = process.env.KITTO_HOME;
  process.env.KITTO_HOME = scratchHome;
  t.onTestFinished(() => {
    if (prevKittoHome === undefined) delete process.env.KITTO_HOME;
    else process.env.KITTO_HOME = prevKittoHome;
    rmSync(scratchHome, { recursive: true, force: true });
  });

  const unverified = evaluateAgyTaskRoutes(
    {
      id: 'agy-plan',
      host: { kind: 'agy', surface: 'current', session: 'conv-1', observedAt: OBSERVED, routes: AGY_ROUTES },
      roles: [{ id: 'implement', workRevision: 'rev-1', data: 'public', effects: 'write', dependencies: [] }],
    },
    NOW,
  );
  assert.equal(unverified.status, 'unavailable');
  assert.equal(unverified.reason, 'agy-native-session-unverified');

  const subagentUnverifiedExact = evaluateAgyTaskRoutes(
    {
      id: 'agy-subagent-same-family',
      mode: 'resolve',
      probe: HEALTHY_PROBE,
      host: {
        kind: 'agy',
        surface: 'subagent',
        session: 'conv-1',
        observedAt: OBSERVED,
        routes: AGY_ROUTES,
        native: { conversationId: 'conv-1', model: 'gemini-4-neon-high', effort: 'high' },
      } as never,
      roles: [
        {
          id: 'implement',
          workRevision: 'rev-1',
          data: 'public',
          effects: 'write',
          dependencies: [],
          choice: { provider: 'antigravity', model: 'gemini-4-hydrogen' },
        },
      ],
    } as never,
    NOW,
  );
  assert.equal(subagentUnverifiedExact.rows?.[0]?.route?.model, undefined);

  const subagentExplicitDispatchable = evaluateAgyTaskRoutes(
    {
      id: 'agy-subagent-explicit',
      mode: 'resolve',
      probe: HEALTHY_PROBE,
      host: {
        kind: 'agy',
        surface: 'subagent',
        session: 'conv-1',
        observedAt: OBSERVED,
        routes: AGY_ROUTES,
        native: {
          conversationId: 'conv-1',
          model: 'gemini-4-neon-high',
          effort: 'high',
          dispatchableModels: ['gemini-4-hydrogen'],
        },
      } as never,
      roles: [
        {
          id: 'implement',
          workRevision: 'rev-1',
          data: 'public',
          effects: 'write',
          dependencies: [],
          choice: { provider: 'antigravity', model: 'gemini-4-hydrogen' },
        },
      ],
    } as never,
    NOW,
  );
  assert.equal(subagentExplicitDispatchable.status, 'ready');
  assert.equal(subagentExplicitDispatchable.rows?.[0]?.route?.model, 'gemini-4-hydrogen');

  const subagentCrossFamily = evaluateAgyTaskRoutes(
    {
      id: 'agy-subagent',
      mode: 'resolve',
      probe: HEALTHY_PROBE,
      host: {
        kind: 'agy',
        surface: 'subagent',
        session: 'conv-1',
        observedAt: OBSERVED,
        routes: AGY_ROUTES,
        native: { conversationId: 'conv-1', model: 'gemini-4-neon-high', effort: 'high' },
      } as never,
      roles: [
        {
          id: 'review',
          workRevision: 'rev-1',
          data: 'public',
          effects: 'read',
          dependencies: [],
          reviewGate: 'independent',
          implementers: [{ canonicalModel: 'google/gemini-4-neon', family: 'google' }],
        },
      ],
    } as never,
    NOW,
  );
  assert.equal(subagentCrossFamily.status, 'unavailable');
  assert.equal(subagentCrossFamily.rows?.[0]?.reason, 'external-review-pending');

  const swarmCrossFamily = evaluateAgyTaskRoutes(
    {
      id: 'agy-swarm',
      mode: 'resolve',
      probe: HEALTHY_PROBE,
      host: {
        kind: 'agy',
        surface: 'swarm',
        session: 'conv-1',
        observedAt: OBSERVED,
        routes: AGY_ROUTES,
        native: { conversationId: 'conv-1', model: 'gemini-4-neon-high', effort: 'high' },
      } as never,
      roles: [
        {
          id: 'review',
          workRevision: 'rev-1',
          data: 'public',
          effects: 'read',
          dependencies: [],
          reviewGate: 'independent',
          implementers: [{ canonicalModel: 'google/gemini-4-neon', family: 'google' }],
        },
      ],
    } as never,
    NOW,
  );
  assert.equal(swarmCrossFamily.status, 'ready');
  assert.equal(swarmCrossFamily.rows?.[0]?.route?.model, 'claude-sonnet-5-5');

  const headlessCrossFamily = resolveTaskRoutes(
    {
      id: 'agy-headless',
      mode: 'resolve',
      host: {
        kind: 'agy',
        surface: 'headless',
        session: 'conv-1',
        observedAt: OBSERVED,
        routes: AGY_ROUTES,
      },
      roles: [
        {
          id: 'review',
          workRevision: 'rev-1',
          data: 'public',
          effects: 'read',
          dependencies: [],
          minTier: 2,
          allowPremium: true,
          reviewGate: 'independent',
          implementers: [{ canonicalModel: 'google/gemini-4-neon', family: 'google' }],
        },
      ],
    },
    { probe: HEALTHY_PROBE, now: NOW },
  );
  assert.equal(headlessCrossFamily.status, 'ready');
  assert.equal(headlessCrossFamily.rows[0]?.route?.model, 'claude-opus-5-5');
});
