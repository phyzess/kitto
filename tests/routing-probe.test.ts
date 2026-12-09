import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import type { TestContext } from 'vitest';
import { requireCliBin } from './helpers/kitto-fixture.ts';
import { createPoolHealthStore, poolHealthKey, readProbeCache, writeProbeCache } from '../lib/routing-pool-health.ts';
import { runRoutingProbe } from '../lib/routing-probe.ts';
import type { ProbeSnapshot, RunProbeOptions } from '../lib/routing-probe.ts';
import { lookupBuiltinRoute, SUPPORTED_UPSTREAMS } from '../lib/routing-catalog.ts';
import type { UpstreamId } from '../lib/routing-catalog.ts';

const now = Date.parse('2026-11-23T02:00:00Z');
const offPeak = Date.parse('2026-11-23T12:00:00Z');
const iso = (value: number): string => new Date(value).toISOString();
const reset = iso(now + 2 * 60 * 60_000);
const json = (value: string): Record<string, any> => JSON.parse(value);

function temporaryHome(t: TestContext): string {
  const home = mkdtempSync(join(tmpdir(), 'kitto-routing-probe-'));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeRow(home: string, upstream: UpstreamId, pool: string, row: Record<string, unknown>): string {
  mkdirSync(join(home, 'routing-v2'), { recursive: true, mode: 0o700 });
  const file = join(home, 'routing-v2', `pool-${poolHealthKey(upstream, pool)}.json`);
  writeFileSync(file, JSON.stringify(row), { mode: 0o600 });
  return file;
}

const usage = (rolling: number, weekly: number, monthly: number, rollingStatus = 'ok') => ({
  usage: {
    rolling: { status: rollingStatus, percent: rolling, resetsAt: reset },
    weekly: { status: 'ok', percent: weekly, resetsAt: reset },
    monthly: { status: 'ok', percent: monthly, resetsAt: reset },
  },
});

const keyEnv = {
  KITTO_GO_METADATA_KEY: 'sk-go-synthetic',
  DEEPSEEK_API_KEY: 'sk-deepseek-synthetic',
  OPENROUTER_API_KEY: 'sk-or-synthetic',
};

const credentialResponse = (upstream: UpstreamId): Response =>
  upstream === 'opencode-go'
    ? Response.json(usage(10, 10, 10))
    : upstream === 'deepseek-official'
      ? Response.json({ is_available: true })
      : Response.json({ data: { limit: 100, limit_remaining: 50 } });

const probePool = (t: TestContext, upstream: UpstreamId, extra: Partial<RunProbeOptions> = {}): Promise<ProbeSnapshot> =>
  runRoutingProbe({
    kittoHomePath: temporaryHome(t),
    pools: [{ pool: upstream, upstream }],
    allowNetwork: true,
    writeCache: false,
    now,
    env: keyEnv,
    ...extra,
  });

test('pool health handles quota holds, rate limits, exponential outage backoff, and auth failures', (t) => {
  const store = createPoolHealthStore(temporaryHome(t));
  const resetsAt = iso(now + 3_600_000);
  const quota = store.recordFailure({ pool: 'opencode-go', upstream: 'opencode-go', kind: 'quota', window: '5h', resetsAt }, now);
  assert.equal(quota.status, 'held-quota');
  assert.equal(quota.source, 'report-failure');
  assert.equal(store.getEffective('opencode-go', 'opencode-go', now).available, false);
  const elapsed = store.getEffective('opencode-go', 'opencode-go', now + 3_600_000);
  assert.equal(elapsed.status, 'needs-reprobe');
  assert.equal(elapsed.available, true);
  assert.equal(elapsed.reason, 'quota-window-reset-elapsed');

  const noReset = store.recordFailure({ pool: 'personal-go', upstream: 'opencode-go', kind: 'quota' }, now);
  assert.equal(noReset.window, 'unknown');
  assert.equal('resetsAt' in noReset, false);
  const later = now + 30 * 24 * 3_600_000;
  assert.equal(store.getEffective('personal-go', 'opencode-go', later).available, false);
  assert.equal(store.clearPool('personal-go', 'opencode-go', 'operator-cleared', later).source, 'manual-clear');
  assert.equal(store.getEffective('personal-go', 'opencode-go', later).reason, 'operator-cleared');
  store.recordFailure({ pool: 'personal-go', upstream: 'opencode-go', kind: 'quota' }, later);
  assert.equal(store.recordProbeResult({ pool: 'personal-go', upstream: 'opencode-go', status: 'healthy' }, later + 1_000).source, 'probe');

  const rl = store.recordFailure({ pool: 'rl-go', upstream: 'opencode-go', kind: 'rate_limit' }, now);
  assert.equal(rl.resetsAt, iso(now + 15 * 60_000));
  assert.equal(store.getEffective('rl-go', 'opencode-go', now + 15 * 60_000 - 1).available, false);
  assert.equal(store.getEffective('rl-go', 'opencode-go', now + 15 * 60_000).status, 'needs-reprobe');

  const o1 = store.recordFailure({ pool: 'openai-codex', upstream: 'openai-codex', kind: 'outage' }, now);
  const o2 = store.recordFailure({ pool: 'openai-codex', upstream: 'openai-codex', kind: 'outage' }, now + 60_000);
  const o3 = store.recordFailure({ pool: 'openai-codex', upstream: 'openai-codex', kind: 'outage' }, now + 120_000);
  assert.deepEqual([o1.resetsAt, o2.resetsAt, o3.resetsAt], [iso(now + 2 * 60_000), iso(now + 6 * 60_000), iso(now + 17 * 60_000)]);
  assert.equal(store.getEffective('openai-codex', 'openai-codex', now + 17 * 60_000 - 1).available, false);
  assert.equal(store.getEffective('openai-codex', 'openai-codex', now + 17 * 60_000).reason, 'outage-cooldown-elapsed');
  assert.equal(
    'consecutiveFailures' in
      store.recordProbeResult({ pool: 'openai-codex', upstream: 'openai-codex', status: 'healthy' }, now + 17 * 60_000),
    false,
  );

  const auth = store.recordFailure({ pool: 'anthropic', upstream: 'anthropic', kind: 'auth', resetsAt: iso(now + 1_000) }, now);
  assert.equal(auth.status, 'auth-broken');
  assert.equal('resetsAt' in auth, false);
  assert.equal(store.getEffective('anthropic', 'anthropic', now + 365 * 24 * 3_600_000).available, false);
});

test('corrupt/locked/future/unsafe rows fail closed, custom pools list, and model holds stay scoped', (t) => {
  const home = temporaryHome(t);
  const store = createPoolHealthStore(home);
  const file = writeRow(home, 'openrouter', 'openrouter', { broken: true });
  const corrupt = store.getEffective('openrouter', 'openrouter', now);
  assert.equal(corrupt.available, false);
  assert.equal(corrupt.reason, 'pool-health-state-invalid');
  const row = {
    schema: 1,
    pool: 'openrouter',
    upstream: 'openrouter',
    status: 'held-quota',
    updatedAt: iso(now),
    observedAt: iso(now),
    source: 'report-failure',
  };
  writeFileSync(file, JSON.stringify(row), { mode: 0o600 });
  assert.equal(store.getEffective('openrouter', 'openrouter', now).status, 'held-quota');
  mkdirSync(`${file}.lock`, { mode: 0o700 });
  assert.equal(store.getEffective('openrouter', 'openrouter', now).needsReprobe, true);
  rmSync(`${file}.lock`, { recursive: true });
  writeFileSync(file, JSON.stringify({ ...row, observedAt: iso(now + 120_000) }), { mode: 0o600 });
  assert.equal(store.getEffective('openrouter', 'openrouter', now).needsReprobe, true);
  writeFileSync(file, JSON.stringify(row), { mode: 0o600 });
  chmodSync(file, 0o644);
  assert.equal(store.getEffective('openrouter', 'openrouter', now).needsReprobe, true);

  const listStore = createPoolHealthStore(temporaryHome(t));
  listStore.recordFailure({ pool: 'personal-codex', upstream: 'openai-codex', kind: 'quota', window: 'weekly' }, now);
  listStore.recordProbeResult({ pool: 'opencode-go', upstream: 'opencode-go', status: 'tight' }, now);
  assert.deepEqual(
    listStore.listAll(now).map((r) => [r.pool, r.upstream, r.status]),
    [
      ['opencode-go', 'opencode-go', 'tight'],
      ['personal-codex', 'openai-codex', 'held-quota'],
    ],
  );
  assert.equal(createPoolHealthStore(join(home, 'missing')).listAll(now).length, 0);

  const modelStore = createPoolHealthStore(temporaryHome(t));
  const model = 'deepseek-v4.1-flash';
  assert.equal(modelStore.recordFailure({ pool: 'opencode-go', upstream: 'opencode-go', model, kind: 'quota' }, now).model, model);
  assert.equal(modelStore.getEffective('opencode-go', 'opencode-go', now, model).available, false);
  assert.equal(modelStore.getEffective('opencode-go', 'opencode-go', now).available, true);
  assert.equal(modelStore.getEffective('opencode-go', 'opencode-go', now, 'glm-5.3-flash').available, true);
  assert.equal(modelStore.clearPool('opencode-go', 'opencode-go', 'model-restored', now + 1_000, model).model, model);
  assert.equal(modelStore.getEffective('opencode-go', 'opencode-go', now + 1_000, model).available, true);
});

test('offline probe reports pricing windows, ledger state, local burn-rate, and cache permissions', async (t) => {
  const home = temporaryHome(t);
  createPoolHealthStore(home).recordFailure(
    { pool: 'deepseek-official', upstream: 'deepseek-official', kind: 'quota', window: 'balance' },
    now,
  );
  const snap = await runRoutingProbe({ kittoHomePath: home, now, allowNetwork: false, writeCache: false });
  assert.equal(snap.networkUsed, false);
  assert.equal(snap.pricingWindows['deepseek/deepseek-v4-pro'].label, 'peak');
  assert.equal(snap.pools['opencode-go'].probeMode, 'skipped-offline');
  assert.equal(snap.pools['openai-codex'].probeMode, 'passive-only');
  assert.equal(snap.pools['antigravity'].probeMode, 'skipped-offline');
  assert.equal(snap.pools['deepseek-official'].health.status, 'held-quota');
  assert.equal(
    (await runRoutingProbe({ kittoHomePath: home, now: offPeak, allowNetwork: false, writeCache: false })).pricingWindows[
      'deepseek/deepseek-v4-pro'
    ].label,
    'off-peak',
  );

  const burnHome = temporaryHome(t);
  writeFileSync(
    join(burnHome, 'routing-profiles.json'),
    JSON.stringify({
      schema: 1,
      holidayOverrides: ['2026-11-23'],
      poolSoftBudgets: { 'openai-codex': { rolling5hUsd: 100, weeklyRequests: 400 } },
    }),
  );
  const tight = await runRoutingProbe({
    kittoHomePath: burnHome,
    now,
    allowNetwork: false,
    writeCache: false,
    localUsage: { 'openai-codex': { rolling5hUsd: 80 } },
  });
  assert.equal(tight.pools['openai-codex'].burnRateTight, true);
  assert.equal(tight.pools['openai-codex'].health.reason, 'local-burn-rate-near-soft-budget');
  assert.equal(tight.pricingWindows['deepseek/deepseek-v4-pro'].reason, 'holiday-override');
  writeFileSync(join(burnHome, 'routing-profiles.json'), JSON.stringify({ schema: 2 }));
  assert.ok(
    (await runRoutingProbe({ kittoHomePath: burnHome, now, allowNetwork: false, writeCache: false })).warnings.includes(
      'local-overrides-invalid:unsupported-schema',
    ),
  );

  const cacheHome = temporaryHome(t);
  writeProbeCache(cacheHome, { schema: 1, observedAt: iso(now), marker: 'cached' });
  const cacheFile = join(cacheHome, 'routing-v2', 'probe-cache.json');
  assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
  assert.deepEqual(readProbeCache<{ marker: string }>(cacheHome, now, 1_000), { schema: 1, observedAt: iso(now), marker: 'cached' });
  assert.equal(readProbeCache(cacheHome, now + 2_000, 1_000), null);
  chmodSync(cacheFile, 0o644);
  assert.equal(readProbeCache(cacheHome, now), null);
  chmodSync(cacheFile, 0o600);
  writeFileSync(cacheFile, '{broken', { mode: 0o600 });
  assert.equal(readProbeCache(cacheHome, now), null);

  const writtenHome = temporaryHome(t);
  await runRoutingProbe({ kittoHomePath: writtenHome, now, allowNetwork: false });
  assert.equal(readProbeCache<ProbeSnapshot>(writtenHome, now)?.pools['opencode-go'].probeMode, 'skipped-offline');
  assert.equal(readProbeCache(writtenHome, now + 400_000), null);
});

test('active HTTP probes map go usage, deepseek balance, openrouter credits, and isolate failures', async (t) => {
  const goProbe = (r: number, w: number, m: number, rs = 'ok') =>
    probePool(t, 'opencode-go', { fetcher: async () => Response.json(usage(r, w, m, rs)) });
  const ex = await goProbe(100, 10, 10, 'rate-limited');
  assert.equal(ex.pools['opencode-go'].health.status, 'held-quota');
  assert.equal(ex.pools['opencode-go'].health.window, 'rolling');
  assert.equal((await goProbe(10, 88, 10)).pools['opencode-go'].health.status, 'tight');
  assert.equal((await goProbe(10, 10, 10)).pools['opencode-go'].goMeter?.status, 'available');

  const weeklyReset = iso(now + 3 * 24 * 60 * 60_000);
  const both = await probePool(t, 'opencode-go', {
    fetcher: async () =>
      Response.json({
        usage: {
          rolling: { status: 'rate-limited', percent: 100, resetsAt: reset },
          weekly: { status: 'rate-limited', percent: 100, resetsAt: weeklyReset },
          monthly: { status: 'ok', percent: 10, resetsAt: weeklyReset },
        },
      }),
  });
  assert.equal(both.pools['opencode-go'].health.window, 'weekly');
  assert.equal(both.pools['opencode-go'].health.resetsAt, weeklyReset);

  assert.equal(
    (await probePool(t, 'deepseek-official', { fetcher: async () => Response.json({ is_available: false }) })).pools['deepseek-official']
      .health.status,
    'held-quota',
  );
  assert.equal(
    (await probePool(t, 'deepseek-official', { fetcher: async () => Response.json({ is_available: true }) })).pools['deepseek-official']
      .health.status,
    'healthy',
  );

  for (const [limit, rem, status] of [
    [100, 0, 'held-quota'],
    [100, 10, 'tight'],
    [100, 50, 'healthy'],
    [null, null, 'healthy'],
  ] as const) {
    const snap = await probePool(t, 'openrouter', { fetcher: async () => Response.json({ data: { limit, limit_remaining: rem } }) });
    assert.equal(snap.pools.openrouter.health.status, status);
  }

  const failures: Array<[string, () => Promise<Response>]> = [
    ['probe-transport-error', async () => Promise.reject(new Error('socket closed'))],
    ['probe-http-error', async () => new Response('secret payload', { status: 500 })],
    ['probe-redirect', async () => new Response('secret payload', { status: 302 })],
    ['probe-invalid-json', async () => new Response('secret payload', { status: 200 })],
    ['probe-timeout', async () => new Promise<Response>(() => {})],
  ];
  for (const [reason, failing] of failures) {
    const home = temporaryHome(t);
    const snap = await runRoutingProbe({
      kittoHomePath: home,
      pools: [
        { pool: 'opencode-go', upstream: 'opencode-go' },
        { pool: 'deepseek-official', upstream: 'deepseek-official' },
      ],
      allowNetwork: true,
      now,
      timeoutMs: 25,
      env: keyEnv,
      fetcher: async (url) => (url.includes('deepseek') ? failing() : Response.json(usage(10, 10, 10))),
    });
    assert.equal(snap.pools['opencode-go'].health.status, 'healthy', reason);
    assert.ok(snap.warnings.includes(`probe-error:deepseek-official:${reason}`), reason);
    const leaked = JSON.stringify(snap) + readFileSync(join(home, 'routing-v2', 'probe-cache.json'), 'utf8');
    assert.equal(leaked.includes('synthetic') || leaked.includes('secret payload'), false);
  }
});

test('route CLI records, probes, clears holds, and rejects bad flags', (t) => {
  const home = temporaryHome(t);
  const env = { ...process.env, HOME: home, KITTO_HOME: home };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [requireCliBin(), 'route', ...args], { encoding: 'utf8', env, timeout: 60_000 });
  const rec = run(
    'report-failure',
    '--pool',
    'personal-codex',
    '--upstream',
    'openai-codex',
    '--kind',
    'quota',
    '--window',
    '5h',
    '--resets-at',
    iso(now + 3_600_000),
    '--reason',
    'operator-observed',
    '--now',
    iso(now),
  );
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(json(rec.stdout).record.status, 'held-quota');
  assert.equal(json(run('probe', '--now', iso(now + 60_000)).stdout).pools['personal-codex'].health.status, 'held-quota');
  assert.equal(
    json(
      run(
        'clear-pool',
        '--pool',
        'personal-codex',
        '--upstream',
        'openai-codex',
        '--reason',
        'operator-cleared',
        '--now',
        iso(now + 120_000),
      ).stdout,
    ).status,
    'cleared',
  );
  assert.equal(
    json(run('probe', '--now', iso(now + 180_000), '--no-cache', '--json').stdout).pools['personal-codex'].health.status,
    'healthy',
  );
  for (const [args, usagePat] of [
    [['report-failure', '--pool', 'personal-codex', '--upstream', 'openai-codex', '--kind', 'bogus'], /Usage: kitto route report-failure/],
    [['report-failure', '--pool', 'personal-codex'], /Usage: kitto route report-failure/],
    [['probe', '--bogus'], /Usage: kitto route probe/],
    [['probe', '--pools', 'not-a-real-upstream'], /Usage: kitto route probe/],
  ] as const) {
    const bad = run(...args);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, usagePat);
  }
});

test('probe discovers Pi/DSH credentials with precedence and rejects bad versions or unsafe permissions', async (t) => {
  const piCases = [
    ['opencode-go', 'opencode', 'pi-go-string-synthetic', 'pi-go-string-synthetic', 'env'],
    ['opencode-go', 'opencode-go', { key: 'pi-go-object-synthetic' }, 'pi-go-object-synthetic', 'home'],
    ['deepseek-official', 'deepseek', { token: 'pi-deepseek-synthetic' }, 'pi-deepseek-synthetic', 'explicit'],
    ['openrouter', 'openrouter', { apiKey: 'pi-openrouter-synthetic' }, 'pi-openrouter-synthetic', 'home'],
  ] as const;
  for (const [upstream, provider, value, secret, loc] of piCases) {
    const home = temporaryHome(t);
    const piDir = loc === 'env' ? join(home, 'custom-pi') : loc === 'home' ? join(home, '.pi', 'agent') : join(home, 'explicit-pi');
    mkdirSync(piDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(piDir, 'auth.json'), JSON.stringify({ [provider]: value }), { mode: 0o600 });
    let auth = '';
    const snap = await probePool(t, upstream, {
      kittoHomePath: join(home, 'kitto'),
      homeDir: home,
      ...(loc === 'explicit' ? { piAgentDir: piDir } : {}),
      env: loc === 'env' ? { PI_CODING_AGENT_DIR: piDir } : {},
      fetcher: async (_u, init) => {
        auth = new Headers(init.headers).get('authorization') ?? '';
        return credentialResponse(upstream);
      },
    });
    assert.equal(auth, `Bearer ${secret}`);
    assert.equal(JSON.stringify(snap).includes(secret), false);
  }

  const dshCases = [
    ['opencode-go', 'OPENCODE_GO_API_KEY', 'dsh-go-key-synthetic', 'home'],
    ['opencode-go', 'OPENCODE_API_KEY', 'dsh-opencode-key-synthetic', 'explicit'],
    ['deepseek-official', 'DEEPSEEK_API_KEY', 'dsh-deepseek-key-synthetic', 'env'],
    ['openrouter', 'OPENROUTER_API_KEY', 'dsh-openrouter-key-synthetic', 'home'],
  ] as const;
  for (const [upstream, name, secret, loc] of dshCases) {
    const home = temporaryHome(t);
    const dshHome = loc === 'env' ? join(home, 'custom-dsh') : loc === 'explicit' ? join(home, 'explicit-dsh') : join(home, '.dsh');
    mkdirSync(dshHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(dshHome, '.credentials.yaml'), `version: 1\nrefs:\n  ${name}: ${secret}\n`, { mode: 0o600 });
    let auth = '';
    const snap = await probePool(t, upstream, {
      kittoHomePath: join(home, 'kitto'),
      homeDir: home,
      piAgentDir: join(home, 'missing-pi'),
      ...(loc === 'explicit' ? { dshHome } : {}),
      env: loc === 'env' ? { DSH_HOME: dshHome } : {},
      fetcher: async (_u, init) => {
        auth = new Headers(init.headers).get('authorization') ?? '';
        return credentialResponse(upstream);
      },
    });
    assert.equal(auth, `Bearer ${secret}`);
    assert.equal(JSON.stringify(snap).includes(secret), false);
  }

  let envAuth = '';
  await probePool(t, 'opencode-go', {
    piAgentDir: join(temporaryHome(t), 'missing'),
    dshHome: join(temporaryHome(t), 'missing'),
    env: { OPENCODE_API_KEY: 'env-api', OPENCODE_GO_API_KEY: 'env-go' },
    fetcher: async (_u, init) => {
      envAuth = new Headers(init.headers).get('authorization') ?? '';
      return credentialResponse('opencode-go');
    },
  });
  assert.equal(envAuth, 'Bearer env-api');

  const home = temporaryHome(t);
  const dshHome = join(home, 'dsh');
  const piDir = join(home, 'pi');
  mkdirSync(dshHome, { recursive: true, mode: 0o700 });
  mkdirSync(piDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(piDir, 'auth.json'), JSON.stringify({ opencode: 'pi-fallback' }), { mode: 0o600 });
  writeFileSync(join(dshHome, '.credentials.yaml'), 'version: 1\nrefs:\n  OPENCODE_GO_API_KEY: dsh-go\n  OPENCODE_API_KEY: dsh-api\n', {
    mode: 0o600,
  });
  let dshAuth = '';
  await probePool(t, 'opencode-go', {
    homeDir: home,
    piAgentDir: join(home, 'missing-pi'),
    dshHome,
    env: { KITTO_GO_METADATA_KEY: '', OPENCODE_API_KEY: ' \t', OPENCODE_GO_API_KEY: '' },
    fetcher: async (_u, init) => {
      dshAuth = new Headers(init.headers).get('authorization') ?? '';
      return credentialResponse('opencode-go');
    },
  });
  assert.equal(dshAuth, 'Bearer dsh-api');
  let piFallback = '';
  await probePool(t, 'opencode-go', {
    homeDir: home,
    piAgentDir: piDir,
    dshHome: join(home, 'missing-dsh'),
    env: { OPENCODE_GO_API_KEY: '   ' },
    fetcher: async (_u, init) => {
      piFallback = new Headers(init.headers).get('authorization') ?? '';
      return credentialResponse('opencode-go');
    },
  });
  assert.equal(piFallback, 'Bearer pi-fallback');

  writeFileSync(join(dshHome, '.credentials.yaml'), 'version: 2\nrefs:\n  OPENCODE_API_KEY: bad-ver\n', { mode: 0o600 });
  let fetches = 0;
  const badVer = await probePool(t, 'opencode-go', {
    homeDir: home,
    piAgentDir: join(home, 'missing'),
    dshHome,
    env: {},
    fetcher: async () => {
      fetches += 1;
      return credentialResponse('opencode-go');
    },
  });
  assert.equal(badVer.pools['opencode-go'].probeMode, 'missing-credential');
  assert.equal(fetches, 0);

  if (process.platform !== 'win32') {
    for (const source of ['pi', 'dsh'] as const) {
      const uHome = temporaryHome(t);
      const dir = join(uHome, source);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, source === 'pi' ? 'auth.json' : '.credentials.yaml');
      writeFileSync(
        file,
        source === 'pi' ? JSON.stringify({ openrouter: 'unsafe-key' }) : 'version: 1\nrefs:\n  OPENROUTER_API_KEY: unsafe-key\n',
        { mode: 0o600 },
      );
      chmodSync(file, 0o644);
      const snap = await probePool(t, 'openrouter', {
        homeDir: uHome,
        ...(source === 'pi' ? { piAgentDir: dir } : { dshHome: dir }),
        env: {},
        fetcher: async () => {
          fetches += 1;
          return credentialResponse('openrouter');
        },
      });
      assert.equal(snap.pools.openrouter.probeMode, 'missing-credential');
      assert.equal(fetches, 0);
    }
  }
});

test('Antigravity and Anthropic CLI probes classify partial/full exhaustion, auth expiry, and errors', async (t) => {
  assert.ok(SUPPORTED_UPSTREAMS.includes('antigravity'));
  for (const [model, canonicalId, family, tier] of [
    ['gemini-4-neon', 'google/gemini-4-neon', 'google', 2],
    ['gemini-4-carbon', 'google/gemini-4-carbon', 'google', 1],
    ['gemini-4-hydrogen', 'google/gemini-4-hydrogen', 'google', 1],
    ['gemini-3.8-flash', 'google/gemini-3.8-flash', 'google', 0],
    ['claude-opus-5-5', 'anthropic/claude-opus-5-5', 'anthropic', 2],
    ['claude-sonnet-5-5', 'anthropic/claude-sonnet-5-5', 'anthropic', 1],
  ] as const) {
    const entry = lookupBuiltinRoute('antigravity', model);
    assert.ok(entry);
    assert.deepEqual([entry.canonicalId, entry.family, entry.tier], [canonicalId, family, tier]);
  }

  const agyMissing = await probePool(t, 'antigravity', { env: { PATH: '' } });
  assert.equal(agyMissing.pools.antigravity.probeMode, 'passive-only');
  assert.equal(agyMissing.pools.antigravity.detail, 'agy-cli-unavailable');

  const partial = await probePool(t, 'antigravity', {
    runAgyUsage: async () => ({
      ok: true,
      stdout: JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'g-w', window: 'weekly', remaining_fraction: 0.4, reset_time: '2026-11-20T00:00:00Z' },
                  { id: 'g-5', window: '5h', remaining_fraction: 0, reset_time: '2026-11-16T07:00:00Z' },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  { id: 'c-w', window: 'weekly', remaining_fraction: 0.92, reset_time: '2026-11-21T00:00:00Z' },
                  { id: 'c-5', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
                ],
              },
            ],
          },
        },
      }),
    }),
  });
  assert.equal(partial.pools.antigravity.health.status, 'tight');
  assert.equal(partial.pools.antigravity.modelHealth?.['gemini-4-neon']?.status, 'held-quota');
  assert.equal(partial.pools.antigravity.modelHealth?.['claude-opus-5-5']?.status, 'healthy');
  assert.equal(partial.pools.antigravity.agyUsage?.groups[1]?.buckets[1]?.resetsAt, undefined);

  const allOut = await probePool(t, 'antigravity', {
    runAgyUsage: async () => ({
      ok: true,
      stdout: JSON.stringify({
        command: {
          data: {
            groups: [
              { name: 'Gemini Models', buckets: [{ id: 'g', window: '5h', remaining_fraction: 0, reset_time: '2026-11-16T07:00:00Z' }] },
              {
                name: 'Claude and GPT models',
                buckets: [{ id: 'c', window: 'weekly', remaining_fraction: 0, reset_time: '2026-11-22T00:00:00Z' }],
              },
            ],
          },
        },
      }),
    }),
  });
  assert.equal(allOut.pools.antigravity.health.status, 'held-quota');
  assert.ok(
    (await probePool(t, 'antigravity', { runAgyUsage: async () => ({ ok: true, stdout: '{invalid' }) })).warnings.includes(
      'probe-error:antigravity:probe-invalid-json',
    ),
  );

  const home = temporaryHome(t);
  const expired = await probePool(t, 'anthropic', {
    kittoHomePath: home,
    runClaudeAuth: async () => ({ ok: true, stdout: `${JSON.stringify({ loggedIn: true, loginExpiresAt: iso(now - 60_000) })}\nB ` }),
  });
  assert.equal(expired.pools.anthropic.health.reason, 'claude-login-expired');
  const recovered = await probePool(t, 'anthropic', {
    kittoHomePath: home,
    runClaudeAuth: async () => ({ ok: true, stdout: JSON.stringify({ loggedIn: true, loginExpiresAt: iso(now + 3_600_000) }) }),
  });
  assert.equal(recovered.pools.anthropic.health.status, 'healthy');
  assert.equal(
    (await probePool(t, 'anthropic', { runClaudeAuth: async () => ({ ok: true, stdout: JSON.stringify({ loggedIn: false }) }) })).pools
      .anthropic.health.reason,
    'claude-not-logged-in',
  );
  assert.equal(
    (await probePool(t, 'anthropic', { runClaudeAuth: async () => ({ ok: false, missing: true, reason: 'claude-cli-unavailable' }) })).pools
      .anthropic.probeMode,
    'passive-only',
  );
  assert.ok(
    (await probePool(t, 'anthropic', { runClaudeAuth: async () => ({ ok: true, stdout: 'not-json' }) })).warnings.includes(
      'probe-error:anthropic:probe-invalid-claude-auth',
    ),
  );

  const heldHome = temporaryHome(t);
  createPoolHealthStore(heldHome).recordFailure(
    { pool: 'anthropic', upstream: 'anthropic', kind: 'quota', resetsAt: iso(now + 3_600_000) },
    now,
  );
  assert.equal(
    (
      await probePool(t, 'anthropic', {
        kittoHomePath: heldHome,
        runClaudeAuth: async () => ({ ok: true, stdout: JSON.stringify({ loggedIn: true, loginExpiresAt: iso(now + 3_600_000) }) }),
      })
    ).pools.anthropic.health.status,
    'held-quota',
  );

  const fakeClaude = join(temporaryHome(t), 'claude');
  writeFileSync(fakeClaude, `#!${process.execPath}\nprocess.stdout.write('{"loggedIn":false}\\n');\nprocess.exit(1);\n`, { mode: 0o755 });
  assert.equal(
    (await probePool(t, 'anthropic', { env: { CLAUDE_BIN: fakeClaude, PATH: '' } })).pools.anthropic.health.reason,
    'claude-not-logged-in',
  );
});
