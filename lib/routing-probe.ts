import { execFile } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isMap, isScalar, parseDocument } from 'yaml';
import { kittoHome } from './kitto-home.ts';
import { BUILTIN_PRICING_SCHEDULES, evaluatePricingWindow } from './routing-pricing.ts';
import { createPoolHealthStore, writeProbeCache } from './routing-pool-health.ts';
import { isSupportedUpstream, loadLocalRoutingOverrides } from './routing-catalog.ts';
import { routeId, timestamp } from './routing-policy.ts';
import type { PoolSoftBudget, UpstreamId } from './routing-catalog.ts';
import type { PricingWindowEvaluation } from './routing-pricing.ts';
import type { EffectivePoolHealth, PoolProbeResultInput, PoolHealthStore, QuotaWindowKind } from './routing-pool-health.ts';
import type { GoEvidence, GoUsage } from '../types/kitto.d.ts';

export type GoMeter =
  | { status: 'missing' | 'stale' | 'invalid' }
  | { status: 'exhausted'; windows: Array<{ name: string; resetsAt: string }> }
  | { status: 'available'; remaining: number; limitingWindow: string; resetsAt: string };

const GO_WINDOWS: Record<string, number> = { rolling: 0.2, weekly: 0.5, monthly: 1 };
const GO_SNAPSHOT_TTL = 5 * 60_000;

function goMeter(go: GoEvidence | null | undefined, now: number): GoMeter {
  const usage = go?.usage;
  if (!usage) return { status: 'missing' };
  const observed = timestamp(go.observedAt);
  if (!Number.isFinite(observed) || observed > now || now - observed > GO_SNAPSHOT_TTL) return { status: 'stale' };
  const windows = Object.entries(GO_WINDOWS).map(([name, share]) => {
    const item = usage[name];
    if (
      !item ||
      !['ok', 'rate-limited'].includes(item.status) ||
      !Number.isInteger(item.percent) ||
      item.percent < 0 ||
      item.percent > 100 ||
      !Number.isFinite(timestamp(item.resetsAt))
    )
      return null;
    return {
      name,
      resetsAt: item.resetsAt,
      expired: timestamp(item.resetsAt) <= now,
      exhausted: item.status === 'rate-limited' || item.percent === 100,
      remaining: (Math.max(0, 99 - item.percent) * share) / 100,
    };
  });
  const valid = windows.filter((window): window is NonNullable<typeof window> => window !== null);
  const exhausted = valid.filter((window) => window.exhausted && !window.expired);
  if (exhausted.length) return { status: 'exhausted', windows: exhausted.map(({ name, resetsAt }) => ({ name, resetsAt })) };
  if (valid.length !== windows.length) return { status: 'invalid' };
  if (valid.some((window) => window.expired)) return { status: 'stale' };
  const tightest = valid.reduce((a, b) => (a.remaining <= b.remaining ? a : b));
  return { status: 'available', remaining: tightest.remaining, limitingWindow: tightest.name, resetsAt: tightest.resetsAt };
}

export type PoolProbeMode = 'active-api' | 'passive-only' | 'skipped-offline' | 'missing-credential' | 'probe-error';

export interface LocalUsageSummary {
  rolling5hUsd?: number;
  weeklyUsd?: number;
  rolling5hRequests?: number;
  weeklyRequests?: number;
}

export interface AgyUsageBucketSummary {
  id: string;
  window: QuotaWindowKind;
  remainingFraction: number;
  resetsAt?: string;
}

export interface AgyUsageGroupSummary {
  name: string;
  status: 'healthy' | 'tight' | 'held-quota';
  buckets: AgyUsageBucketSummary[];
}

export interface AgyUsageSummary {
  groups: AgyUsageGroupSummary[];
}

export type AgyUsageRunner = (
  timeoutMs: number,
  env: Record<string, string | undefined>,
) => Promise<{ ok: true; stdout: string } | { ok: false; missing?: boolean; reason: string }>;

export type ClaudeAuthRunner = (
  timeoutMs: number,
  env: Record<string, string | undefined>,
) => Promise<{ ok: true; stdout: string } | { ok: false; missing?: boolean; reason: string }>;

export interface PoolProbeEntry {
  pool: string;
  upstream: UpstreamId;
  probeMode: PoolProbeMode;
  health: EffectivePoolHealth;
  modelHealth?: Record<string, EffectivePoolHealth>;
  goMeter?: GoMeter;
  agyUsage?: AgyUsageSummary;
  balanceAvailable?: boolean;
  creditRemainingRatio?: number;
  burnRateTight?: boolean;
  detail?: string;
}

export interface ProbeSnapshot {
  schema: 1;
  observedAt: string;
  networkUsed: boolean;
  pricingWindows: Record<string, PricingWindowEvaluation>;
  pools: Record<string, PoolProbeEntry>;
  warnings: string[];
}

export interface ProbePoolTarget {
  pool: string;
  upstream: UpstreamId;
}

export interface RunProbeOptions {
  kittoHomePath?: string;
  homeDir?: string;
  piAgentDir?: string;
  dshHome?: string;
  pools?: readonly ProbePoolTarget[];
  allowNetwork?: boolean;
  writeCache?: boolean;
  now?: number;
  timeoutMs?: number;
  fetcher?: (url: string, init: RequestInit) => Promise<Response>;
  runAgyUsage?: AgyUsageRunner;
  runClaudeAuth?: ClaudeAuthRunner;
  env?: Record<string, string | undefined>;
  localUsage?: Record<string, LocalUsageSummary>;
  holidayOverrides?: readonly string[];
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

type ReadJson = { ok: true; status: number; value: unknown } | { ok: false; status?: number; reason: string };

interface ProbeOutcome {
  probeMode: PoolProbeMode;
  networkUsed: boolean;
  extra: Partial<PoolProbeEntry>;
  warnings: string[];
}

interface PoolContext {
  pool: string;
  upstream: UpstreamId;
  store: PoolHealthStore;
  now: number;
  fetcher: Fetcher;
  runAgyUsage: AgyUsageRunner;
  runClaudeAuth: ClaudeAuthRunner;
  env: Record<string, string | undefined>;
  piAgentDir: string;
  dshHome: string;
  timeoutMs: number;
  agyTimeoutMs: number;
}

const DEFAULT_POOLS: readonly ProbePoolTarget[] = [
  { pool: 'opencode-go', upstream: 'opencode-go' },
  { pool: 'openai-codex', upstream: 'openai-codex' },
  { pool: 'deepseek-official', upstream: 'deepseek-official' },
  { pool: 'anthropic', upstream: 'anthropic' },
  { pool: 'openrouter', upstream: 'openrouter' },
  { pool: 'antigravity', upstream: 'antigravity' },
];

const PASSIVE_UPSTREAMS: ReadonlySet<UpstreamId> = new Set(['openai-codex', 'anthropic']);
const GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';
const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/auth/key';
const MAX_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const AGY_USAGE_DEFAULT_TIMEOUT_MS = 10_000;
const AGY_USAGE_MAX_TIMEOUT_MS = 15_000;
const AGY_TIGHT_REMAINING_RATIO = 0.15;
const AGY_GEMINI_MODELS: readonly string[] = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.8-flash'];
const AGY_THIRD_PARTY_MODELS: readonly string[] = ['claude-opus-5-5', 'claude-sonnet-5-5'];
const runExecFile = promisify(execFile);
const CREDENTIAL = /^[a-zA-Z0-9_.~-]{1,1024}$/;
const BURN_RATE_RATIO = 0.8;
const MIN_CREDIT_RATIO = 0.15;
const GO_WINDOW_THRESHOLDS: readonly (readonly [string, number])[] = [
  ['rolling', 80],
  ['weekly', 85],
  ['monthly', 90],
];
const GO_WINDOW_KINDS: Record<string, QuotaWindowKind> = { rolling: 'rolling', weekly: 'weekly', monthly: 'monthly' };

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function at(value: unknown, ...keys: string[]): unknown {
  let current = value;
  for (const key of keys) {
    const record = asRecord(current);
    if (!record) return undefined;
    current = record[key];
  }
  return current;
}

const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function consumeBody(response: Response): Promise<string | null> {
  return (async (): Promise<string | null> => {
    if (!response.body) return null;
    if (Number(response.headers.get('content-length')) > MAX_BYTES) return null;
    const reader = response.body.getReader(),
      decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0,
      text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      try {
        text += decoder.decode(value, { stream: true });
      } catch {
        return null;
      }
    }
    try {
      return text + decoder.decode();
    } catch {
      return null;
    }
  })();
}

async function projectResponse(response: Response): Promise<ReadJson> {
  if (response.redirected || (response.status >= 300 && response.status < 400))
    return { ok: false, status: response.status, reason: 'probe-redirect' };
  if (response.status === 401 || response.status === 403) return { ok: false, status: response.status, reason: 'probe-http-auth-error' };
  if (response.status !== 200) return { ok: false, status: response.status, reason: 'probe-http-error' };
  const text = await consumeBody(response);
  if (text === null) return { ok: false, reason: 'probe-invalid-json' };
  try {
    return { ok: true, status: 200, value: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'probe-invalid-json' };
  }
}

async function readJson(fetcher: Fetcher, url: string, headers: Record<string, string>, timeoutMs: number): Promise<ReadJson> {
  const controller = new AbortController();
  const bounded = Math.max(1, Math.min(DEFAULT_TIMEOUT_MS, timeoutMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const request = async (): Promise<ReadJson> => {
    try {
      const response = await fetcher(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'error',
        credentials: 'omit',
      });
      return await projectResponse(response);
    } catch {
      return { ok: false, reason: controller.signal.aborted ? 'probe-timeout' : 'probe-transport-error' };
    }
  };
  try {
    const deadline = new Promise<ReadJson>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ ok: false, reason: 'probe-timeout' });
      }, bounded);
    });
    return await Promise.race([deadline, request()]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

const MAX_CREDENTIAL_FILE_BYTES = 1024 * 1024;

function readCredentialFile(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_CREDENTIAL_FILE_BYTES || (process.platform !== 'win32' && (stats.mode & 0o077) !== 0))
      return null;
    const bytes = readFileSync(fd);
    if (bytes.byteLength > MAX_CREDENTIAL_FILE_BYTES) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function credentialValue(value: unknown): string | null {
  const record = asRecord(value);
  const candidates: unknown[] = [value, record?.key, record?.apiKey, record?.token];
  for (const raw of candidates) if (typeof raw === 'string' && CREDENTIAL.test(raw)) return raw;
  return null;
}

function piCredential(piAgentDir: string, upstream: UpstreamId): string | null {
  const text = readCredentialFile(join(piAgentDir, 'auth.json'));
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const auth = asRecord(parsed);
  if (!auth) return null;
  const providers =
    upstream === 'opencode-go'
      ? ['opencode-go', 'opencode']
      : upstream === 'deepseek-official'
        ? ['deepseek']
        : upstream === 'openrouter'
          ? ['openrouter']
          : [];
  for (const provider of providers) {
    const key = credentialValue(auth[provider]);
    if (key) return key;
  }
  return null;
}

function dshCredential(dshHome: string, upstream: UpstreamId): string | null {
  const text = readCredentialFile(join(dshHome, '.credentials.yaml'));
  if (text === null) return null;
  const names =
    upstream === 'opencode-go'
      ? ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY']
      : upstream === 'deepseek-official'
        ? ['DEEPSEEK_API_KEY']
        : upstream === 'openrouter'
          ? ['OPENROUTER_API_KEY']
          : [];
  try {
    const document = parseDocument(text);
    if (document.errors.length || document.warnings.length) return null;
    if (document.get('version') !== 1) return null;
    const refs = document.get('refs', true);
    if (!isMap(refs)) return null;
    for (const name of names) {
      const ref = refs.get(name, true);
      if (isScalar(ref) && typeof ref.value === 'string' && CREDENTIAL.test(ref.value)) return ref.value;
    }
  } catch {
    return null;
  }
  return null;
}

function credential(env: Record<string, string | undefined>, upstream: UpstreamId, piAgentDir: string, dshHome: string): string | null {
  const candidates =
    upstream === 'opencode-go'
      ? [env.KITTO_GO_METADATA_KEY, env.OPENCODE_API_KEY, env.OPENCODE_GO_API_KEY]
      : upstream === 'deepseek-official'
        ? [env.DEEPSEEK_API_KEY]
        : upstream === 'openrouter'
          ? [env.OPENROUTER_API_KEY]
          : [];
  const raw = candidates.find((value) => value !== undefined && value.trim().length > 0);
  if (raw !== undefined) return CREDENTIAL.test(raw) ? raw : null;
  return piCredential(piAgentDir, upstream) ?? dshCredential(dshHome, upstream);
}

function goWindowPercent(usage: unknown, name: string): number | undefined {
  const percent = at(usage, name, 'percent');
  return typeof percent === 'number' && Number.isInteger(percent) && percent >= 0 && percent <= 100 ? percent : undefined;
}

function tightWindow(usage: unknown): { window: QuotaWindowKind; ratio: number } | null {
  let best: { window: QuotaWindowKind; ratio: number } | null = null;
  for (const [name, threshold] of GO_WINDOW_THRESHOLDS) {
    const percent = goWindowPercent(usage, name);
    if (percent === undefined || percent < threshold) continue;
    const ratio = percent / threshold;
    if (!best || ratio > best.ratio) best = { window: GO_WINDOW_KINDS[name] ?? 'unknown', ratio };
  }
  return best;
}

function safeEffective(context: PoolContext): EffectivePoolHealth {
  try {
    return context.store.getEffective(context.pool, context.upstream, context.now);
  } catch {
    return {
      pool: context.pool,
      upstream: context.upstream,
      status: 'needs-reprobe',
      available: false,
      tight: false,
      needsReprobe: true,
      reason: 'pool-health-state-invalid',
    };
  }
}

function writeProbe(context: PoolContext, result: Omit<PoolProbeResultInput, 'pool' | 'upstream'>): void {
  context.store.recordProbeResult({ ...result, pool: context.pool, upstream: context.upstream }, context.now);
}

function activeOutcome(context: PoolContext, result: ReadJson): ProbeOutcome {
  if (!result.ok && (result.status === 401 || result.status === 403)) {
    writeProbe(context, { status: 'auth-broken', reason: 'probe-http-auth-error' });
    return { probeMode: 'active-api', networkUsed: true, extra: {}, warnings: [] };
  }
  if (!result.ok) {
    return {
      probeMode: 'probe-error',
      networkUsed: true,
      extra: { detail: result.reason },
      warnings: [`probe-error:${context.pool}:${result.reason}`],
    };
  }
  if (context.upstream === 'opencode-go') return goOutcome(context, result.value);
  if (context.upstream === 'deepseek-official') return deepseekOutcome(context, result.value);
  return openrouterOutcome(context, result.value);
}

function goOutcome(context: PoolContext, value: unknown): ProbeOutcome {
  const usage = at(value, 'usage');
  if (!asRecord(usage)) return invalidPayload(context, 'probe-invalid-usage');
  const meter = goMeter({ usage: usage as GoUsage, observedAt: new Date(context.now).toISOString() }, context.now);
  if (meter.status === 'exhausted') {
    const longest = meter.windows.reduce((a, b) => (timestamp(b.resetsAt) > timestamp(a.resetsAt) ? b : a));
    writeProbe(context, {
      status: 'held-quota',
      window: GO_WINDOW_KINDS[longest.name] ?? 'unknown',
      resetsAt: longest.resetsAt,
      reason: 'quota-limit-reached',
    });
    return { probeMode: 'active-api', networkUsed: true, extra: { goMeter: meter }, warnings: [] };
  }
  if (meter.status === 'available') {
    const tight = tightWindow(usage);
    if (tight) {
      writeProbe(context, { status: 'tight', window: tight.window, resetsAt: meter.resetsAt, reason: 'quota-window-pressure-high' });
      return { probeMode: 'active-api', networkUsed: true, extra: { goMeter: meter }, warnings: [] };
    }
    writeProbe(context, { status: 'healthy', resetsAt: meter.resetsAt, reason: 'probe-usage-within-limits' });
    return { probeMode: 'active-api', networkUsed: true, extra: { goMeter: meter }, warnings: [] };
  }
  return invalidPayload(context, `probe-${meter.status}-usage`);
}

function deepseekOutcome(context: PoolContext, value: unknown): ProbeOutcome {
  const available = at(value, 'is_available');
  if (typeof available !== 'boolean') return invalidPayload(context, 'probe-invalid-balance');
  if (available) {
    writeProbe(context, { status: 'healthy', reason: 'deepseek-balance-available' });
    return { probeMode: 'active-api', networkUsed: true, extra: { balanceAvailable: true }, warnings: [] };
  }
  writeProbe(context, { status: 'held-quota', window: 'balance', reason: 'deepseek-balance-exhausted' });
  return { probeMode: 'active-api', networkUsed: true, extra: { balanceAvailable: false }, warnings: [] };
}

function openrouterOutcome(context: PoolContext, value: unknown): ProbeOutcome {
  const data = asRecord(at(value, 'data'));
  if (!data) return invalidPayload(context, 'probe-invalid-key-usage');
  const limit = data.limit,
    remaining = data.limit_remaining;
  if (finiteNumber(limit) && limit > 0 && finiteNumber(remaining)) {
    const ratio = remaining / limit;
    if (remaining <= 0) {
      writeProbe(context, { status: 'held-quota', window: 'balance', reason: 'openrouter-credit-exhausted' });
      return { probeMode: 'active-api', networkUsed: true, extra: { creditRemainingRatio: 0 }, warnings: [] };
    }
    if (ratio < MIN_CREDIT_RATIO) {
      writeProbe(context, { status: 'tight', window: 'balance', reason: 'openrouter-credit-low' });
      return { probeMode: 'active-api', networkUsed: true, extra: { creditRemainingRatio: ratio }, warnings: [] };
    }
    writeProbe(context, { status: 'healthy', window: 'balance', reason: 'openrouter-credit-available' });
    return { probeMode: 'active-api', networkUsed: true, extra: { creditRemainingRatio: ratio }, warnings: [] };
  }
  writeProbe(context, { status: 'healthy', reason: 'openrouter-credit-unlimited' });
  return { probeMode: 'active-api', networkUsed: true, extra: {}, warnings: [] };
}

function invalidPayload(context: PoolContext, reason: string): ProbeOutcome {
  return { probeMode: 'probe-error', networkUsed: true, extra: { detail: reason }, warnings: [`probe-error:${context.pool}:${reason}`] };
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveAgyBinary(env: Record<string, string | undefined>, homeDir: string): string | null {
  const override = env.AGY_BIN?.trim();
  if (override) {
    const resolved = override.includes('/') ? resolve(override) : override;
    if (!override.includes('/')) {
      for (const dir of (env.PATH ?? '').split(delimiter)) {
        if (!dir) continue;
        const candidate = resolve(dir, override);
        if (isExecutableFile(candidate)) return candidate;
      }
      return null;
    }
    return isExecutableFile(resolved) ? resolved : null;
  }
  if (env.PATH !== undefined) {
    for (const dir of env.PATH.split(delimiter)) {
      if (!dir) continue;
      const candidate = resolve(dir, 'agy');
      if (isExecutableFile(candidate)) return candidate;
    }
    if (env.PATH.trim() === '') return null;
  }
  return [join(homeDir, '.local', 'bin', 'agy'), '/usr/local/bin/agy'].find(isExecutableFile) ?? null;
}

function resolveClaudeBinary(env: Record<string, string | undefined>, homeDir: string): string | null {
  const override = env.CLAUDE_BIN?.trim();
  if (override) {
    const resolved = override.includes('/') ? resolve(override) : override;
    if (!override.includes('/')) {
      for (const dir of (env.PATH ?? '').split(delimiter)) {
        if (!dir) continue;
        const candidate = resolve(dir, override);
        if (isExecutableFile(candidate)) return candidate;
      }
      return null;
    }
    return isExecutableFile(resolved) ? resolved : null;
  }
  if (env.PATH !== undefined) {
    for (const dir of env.PATH.split(delimiter)) {
      if (!dir) continue;
      const candidate = resolve(dir, 'claude');
      if (isExecutableFile(candidate)) return candidate;
    }
    if (env.PATH.trim() === '') return null;
  }
  return [join(homeDir, '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'].find(isExecutableFile) ?? null;
}

function defaultClaudeAuthRunner(homeDir: string): ClaudeAuthRunner {
  return async (timeoutMs, env) => {
    const binary = resolveClaudeBinary(env, homeDir);
    if (!binary) return { ok: false, missing: true, reason: 'claude-cli-unavailable' };
    const bounded = Math.max(1, Math.min(DEFAULT_TIMEOUT_MS, timeoutMs));
    try {
      const { stdout } = await runExecFile(binary, ['auth', 'status'], {
        encoding: 'utf8',
        timeout: bounded,
        maxBuffer: MAX_BYTES,
        env,
      });
      return { ok: true, stdout };
    } catch (error: unknown) {
      const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; stdout?: string | Buffer };
      if (err?.code === 'ENOENT') return { ok: false, missing: true, reason: 'claude-cli-unavailable' };
      if (err?.killed || err?.code === 'ETIMEDOUT') return { ok: false, reason: 'probe-timeout' };
      const stdout = typeof err?.stdout === 'string' ? err.stdout : Buffer.isBuffer(err?.stdout) ? err.stdout.toString('utf8') : '';
      if (parseJsonObject(stdout)) return { ok: true, stdout };
      return { ok: false, reason: 'probe-cli-error' };
    }
  };
}

function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return asRecord(JSON.parse(stdout.slice(start, end + 1)));
  } catch {
    return undefined;
  }
}

function claudeAuthOutcome(context: PoolContext, stdout: string): ProbeOutcome {
  const parsed = parseJsonObject(stdout);
  if (!parsed || typeof parsed.loggedIn !== 'boolean') {
    return {
      probeMode: 'probe-error',
      networkUsed: false,
      extra: { detail: 'probe-invalid-claude-auth' },
      warnings: [`probe-error:${context.pool}:probe-invalid-claude-auth`],
    };
  }
  if (!parsed.loggedIn) {
    writeProbe(context, { status: 'auth-broken', reason: 'claude-not-logged-in' });
    return { probeMode: 'active-api', networkUsed: false, extra: {}, warnings: [] };
  }
  if (typeof parsed.loginExpiresAt === 'string') {
    const expiresAt = Date.parse(parsed.loginExpiresAt);
    if (Number.isFinite(expiresAt) && expiresAt <= context.now) {
      writeProbe(context, { status: 'auth-broken', reason: 'claude-login-expired' });
      return { probeMode: 'active-api', networkUsed: false, extra: {}, warnings: [] };
    }
  }
  const current = safeEffective(context);
  if (current.status === 'auth-broken' || current.status === 'needs-reprobe') {
    writeProbe(context, { status: 'healthy', reason: 'claude-auth-valid' });
  }
  return { probeMode: 'active-api', networkUsed: false, extra: {}, warnings: [] };
}

function defaultAgyUsageRunner(homeDir: string): AgyUsageRunner {
  return async (timeoutMs, env) => {
    const binary = resolveAgyBinary(env, homeDir);
    if (!binary) return { ok: false, missing: true, reason: 'agy-cli-unavailable' };
    const bounded = Math.max(1, Math.min(AGY_USAGE_MAX_TIMEOUT_MS, timeoutMs));
    try {
      const { stdout } = await runExecFile(binary, ['usage', '--json'], {
        encoding: 'utf8',
        timeout: bounded,
        maxBuffer: MAX_BYTES,
        env,
      });
      return { ok: true, stdout };
    } catch (error: unknown) {
      const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
      if (err?.code === 'ENOENT') return { ok: false, missing: true, reason: 'agy-cli-unavailable' };
      if (err?.killed || err?.code === 'ETIMEDOUT') return { ok: false, reason: 'probe-timeout' };
      return { ok: false, reason: 'probe-cli-error' };
    }
  };
}

function agyWindowKind(value: unknown): QuotaWindowKind {
  if (value === '5h') return '5h';
  if (value === 'weekly') return 'weekly';
  if (value === 'monthly') return 'monthly';
  if (value === 'rolling') return 'rolling';
  return 'unknown';
}

function agyGroupModels(name: string): readonly string[] {
  if (/gemini/i.test(name)) return AGY_GEMINI_MODELS;
  if (/claude|gpt|3p/i.test(name)) return AGY_THIRD_PARTY_MODELS;
  return [];
}

function agyOutcome(context: PoolContext, stdout: string): ProbeOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return invalidPayload(context, 'probe-invalid-json');
  }
  const groups = at(parsed, 'command', 'data', 'groups');
  if (!Array.isArray(groups) || groups.length === 0) return invalidPayload(context, 'probe-invalid-agy-usage');

  const summaries: AgyUsageGroupSummary[] = [];
  let recognizedCount = 0;
  let exhaustedCount = 0;
  let tightCount = 0;
  let poolResetsAt: string | undefined;
  let poolWindow: QuotaWindowKind | undefined;

  for (const rawGroup of groups) {
    const group = asRecord(rawGroup);
    const name = typeof group?.name === 'string' ? group.name.trim() : '';
    const rawBuckets = Array.isArray(group?.buckets) ? group.buckets : null;
    if (!name || !rawBuckets || rawBuckets.length === 0) return invalidPayload(context, 'probe-invalid-agy-usage');

    const buckets: AgyUsageBucketSummary[] = [];
    let groupStatus: 'healthy' | 'tight' | 'held-quota' = 'healthy';
    let groupWindow: QuotaWindowKind | undefined;
    let groupResetsAt: string | undefined;

    for (const rawBucket of rawBuckets) {
      const bucket = asRecord(rawBucket);
      const id = typeof bucket?.id === 'string' && bucket.id.trim() ? bucket.id.trim() : 'bucket';
      const remaining = bucket?.remaining_fraction;
      if (!finiteNumber(remaining) || remaining < 0 || remaining > 1) return invalidPayload(context, 'probe-invalid-agy-usage');
      const win = agyWindowKind(bucket?.window);
      const rawReset = typeof bucket?.reset_time === 'string' ? bucket.reset_time : undefined;
      const resetMs = rawReset ? timestamp(rawReset) : Number.NaN;
      const validReset = Number.isFinite(resetMs) && resetMs > context.now ? new Date(resetMs).toISOString() : undefined;
      buckets.push({ id, window: win, remainingFraction: remaining, ...(validReset && { resetsAt: validReset }) });

      if (remaining <= 0) {
        groupStatus = 'held-quota';
        if (validReset && (!groupResetsAt || timestamp(validReset) > timestamp(groupResetsAt))) {
          groupResetsAt = validReset;
          groupWindow = win;
        } else if (!groupWindow) {
          groupWindow = win;
        }
      } else if (remaining <= AGY_TIGHT_REMAINING_RATIO && groupStatus !== 'held-quota') {
        groupStatus = 'tight';
        if (!groupWindow) groupWindow = win;
        if (validReset && (!groupResetsAt || timestamp(validReset) > timestamp(groupResetsAt))) groupResetsAt = validReset;
      }
    }

    summaries.push({ name, status: groupStatus, buckets });
    const models = agyGroupModels(name);
    if (models.length > 0) {
      recognizedCount += 1;
      if (groupStatus === 'held-quota') exhaustedCount += 1;
      else if (groupStatus === 'tight') tightCount += 1;
      if (groupResetsAt && (!poolResetsAt || timestamp(groupResetsAt) > timestamp(poolResetsAt))) {
        poolResetsAt = groupResetsAt;
        poolWindow = groupWindow;
      }
      const modelReason =
        groupStatus === 'held-quota'
          ? 'agy-quota-exhausted'
          : groupStatus === 'tight'
            ? 'agy-quota-pressure-high'
            : 'agy-quota-within-limits';
      for (const model of models) {
        writeProbe(context, {
          model,
          status: groupStatus,
          ...(groupWindow && { window: groupWindow }),
          ...(groupResetsAt && { resetsAt: groupResetsAt }),
          reason: modelReason,
        });
      }
    }
  }

  if (recognizedCount > 0 && exhaustedCount === recognizedCount) {
    writeProbe(context, {
      status: 'held-quota',
      ...(poolWindow && { window: poolWindow }),
      ...(poolResetsAt && { resetsAt: poolResetsAt }),
      reason: 'agy-all-groups-exhausted',
    });
  } else if (exhaustedCount > 0 || tightCount > 0) {
    writeProbe(context, {
      status: 'tight',
      ...(poolWindow && { window: poolWindow }),
      ...(poolResetsAt && { resetsAt: poolResetsAt }),
      reason: exhaustedCount > 0 ? 'agy-partial-group-exhausted' : 'agy-quota-pressure-high',
    });
  } else {
    writeProbe(context, {
      status: 'healthy',
      reason: 'agy-usage-within-limits',
    });
  }

  return { probeMode: 'active-api', networkUsed: true, extra: { agyUsage: { groups: summaries } }, warnings: [] };
}

async function activeProbe(context: PoolContext): Promise<ProbeOutcome> {
  if (context.upstream === 'antigravity') {
    const result = await context.runAgyUsage(context.agyTimeoutMs, context.env);
    if (!result.ok) {
      if (result.missing) {
        return { probeMode: 'passive-only', networkUsed: false, extra: { detail: result.reason }, warnings: [] };
      }
      return {
        probeMode: 'probe-error',
        networkUsed: true,
        extra: { detail: result.reason },
        warnings: [`probe-error:${context.pool}:${result.reason}`],
      };
    }
    return agyOutcome(context, result.stdout);
  }
  const key = credential(context.env, context.upstream, context.piAgentDir, context.dshHome);
  if (!key) return { probeMode: 'missing-credential', networkUsed: false, extra: {}, warnings: [] };
  const headers = { Accept: 'application/json', Authorization: `Bearer ${key}` };
  const url =
    context.upstream === 'opencode-go'
      ? GO_USAGE_URL
      : context.upstream === 'deepseek-official'
        ? DEEPSEEK_BALANCE_URL
        : OPENROUTER_KEY_URL;
  const result = await readJson(context.fetcher, url, headers, context.timeoutMs);
  return activeOutcome(context, result);
}

function burnRateReached(usage: LocalUsageSummary | undefined, budget: PoolSoftBudget | undefined): boolean {
  if (!usage || !budget) return false;
  const compare = (spent: unknown, allowed: unknown): boolean =>
    finiteNumber(spent) && finiteNumber(allowed) && allowed > 0 && spent >= BURN_RATE_RATIO * allowed;
  return (
    compare(usage.rolling5hUsd, budget.rolling5hUsd) ||
    compare(usage.weeklyUsd, budget.weeklyUsd) ||
    compare(usage.rolling5hRequests, budget.rolling5hRequests) ||
    compare(usage.weeklyRequests, budget.weeklyRequests)
  );
}

async function probePool(
  context: PoolContext,
  allowNetwork: boolean,
): Promise<{ outcome: ProbeOutcome; health: EffectivePoolHealth; entry: Partial<PoolProbeEntry> }> {
  if (!allowNetwork) {
    const probeMode: PoolProbeMode = PASSIVE_UPSTREAMS.has(context.upstream) ? 'passive-only' : 'skipped-offline';
    return { outcome: { probeMode, networkUsed: false, extra: {}, warnings: [] }, health: safeEffective(context), entry: {} };
  }
  if (PASSIVE_UPSTREAMS.has(context.upstream)) {
    if (context.upstream === 'anthropic') {
      const result = await context.runClaudeAuth(context.timeoutMs, context.env);
      if (!result.ok) {
        if (result.missing) {
          return {
            outcome: { probeMode: 'passive-only', networkUsed: false, extra: { detail: result.reason }, warnings: [] },
            health: safeEffective(context),
            entry: { detail: result.reason },
          };
        }
        return {
          outcome: {
            probeMode: 'probe-error',
            networkUsed: false,
            extra: { detail: result.reason },
            warnings: [`probe-error:${context.pool}:${result.reason}`],
          },
          health: safeEffective(context),
          entry: { detail: result.reason },
        };
      }
      const outcome = claudeAuthOutcome(context, result.stdout);
      return { outcome, health: safeEffective(context), entry: outcome.extra };
    }
    return {
      outcome: { probeMode: 'passive-only', networkUsed: false, extra: {}, warnings: [] },
      health: safeEffective(context),
      entry: {},
    };
  }
  let outcome: ProbeOutcome;
  try {
    outcome = await activeProbe(context);
  } catch {
    outcome = {
      probeMode: 'probe-error',
      networkUsed: true,
      extra: {},
      warnings: [`probe-error:${context.pool}:probe-failed`],
    };
  }
  return { outcome, health: safeEffective(context), entry: outcome.extra };
}

function defaultPools(): ProbePoolTarget[] {
  return DEFAULT_POOLS.map((target: ProbePoolTarget) => ({ pool: target.pool, upstream: target.upstream }));
}

function verifiedPools(pools: readonly ProbePoolTarget[], recorded: EffectivePoolHealth[]): ProbePoolTarget[] {
  const targets: ProbePoolTarget[] = [];
  const seen = new Set<string>();
  const add = (target: ProbePoolTarget): void => {
    if (!routeId(target.pool) || !isSupportedUpstream(target.upstream)) throw new Error('Unverified probe pool target.');
    const id = `${target.upstream}\0${target.pool}`;
    if (seen.has(id)) return;
    seen.add(id);
    targets.push({ pool: target.pool, upstream: target.upstream });
  };
  for (const target of pools) add(target);
  for (const health of recorded) add({ pool: health.pool, upstream: health.upstream });
  return targets;
}

function poolModelHealth(target: ProbePoolTarget, rows: readonly EffectivePoolHealth[]): Record<string, EffectivePoolHealth> | undefined {
  const models: Record<string, EffectivePoolHealth> = {};
  for (const health of rows) {
    if (health.pool !== target.pool || health.upstream !== target.upstream || health.model === undefined) continue;
    models[health.model] = health;
  }
  return Object.keys(models).length ? models : undefined;
}

function poolKeys(targets: readonly ProbePoolTarget[]): Map<string, string> {
  const keys = new Map<string, string>();
  const used = new Set<string>();
  for (const target of targets) {
    const key = used.has(target.pool) ? `${target.upstream}:${target.pool}` : target.pool;
    used.add(key);
    keys.set(`${target.upstream}\0${target.pool}`, key);
  }
  return keys;
}

function pricingWindowMap(now: number, holidayOverrides: readonly string[]): Record<string, PricingWindowEvaluation> {
  const windows: Record<string, PricingWindowEvaluation> = {};
  for (const schedule of BUILTIN_PRICING_SCHEDULES) {
    for (const model of schedule.models) windows[model] = evaluatePricingWindow(model, now, { holidayOverrides });
  }
  return windows;
}

export async function runRoutingProbe(options: RunProbeOptions = {}): Promise<ProbeSnapshot> {
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now)) throw new Error('Invalid probe clock.');
  const local = options.kittoHomePath ?? kittoHome();
  const allowNetwork = options.allowNetwork === true;
  const warnings: string[] = [];
  const holidayOverrides = new Set<string>(options.holidayOverrides ?? []);
  let poolSoftBudgets: Record<string, PoolSoftBudget> = {};
  const loaded = loadLocalRoutingOverrides(local);
  if (loaded.status === 'invalid') warnings.push(`local-overrides-invalid:${loaded.reason}`);
  else if (loaded.status === 'ok') {
    for (const day of loaded.overrides.holidayOverrides ?? []) holidayOverrides.add(day);
    poolSoftBudgets = loaded.overrides.poolSoftBudgets ?? {};
  }
  const store = createPoolHealthStore(local);
  const recorded = store.listAll(now);
  const targets = verifiedPools(options.pools ?? defaultPools(), recorded);
  const keys = poolKeys(targets);
  const env = options.env ?? process.env;
  const homeDir = options.homeDir?.trim() ? options.homeDir : homedir();
  const piAgentDir = options.piAgentDir?.trim()
    ? options.piAgentDir
    : env.PI_CODING_AGENT_DIR?.trim()
      ? env.PI_CODING_AGENT_DIR
      : join(homeDir, '.pi', 'agent');
  const dshHome = options.dshHome?.trim() ? options.dshHome : env.DSH_HOME?.trim() ? env.DSH_HOME : join(homeDir, '.dsh');
  const contextBase = {
    store,
    now,
    fetcher: options.fetcher ?? globalThis.fetch,
    runAgyUsage: options.runAgyUsage ?? defaultAgyUsageRunner(homeDir),
    runClaudeAuth: options.runClaudeAuth ?? defaultClaudeAuthRunner(homeDir),
    env,
    piAgentDir,
    dshHome,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    agyTimeoutMs: options.timeoutMs ?? AGY_USAGE_DEFAULT_TIMEOUT_MS,
  };
  const probedTargets = await Promise.all(
    targets.map(async (target: ProbePoolTarget) => {
      const context: PoolContext = { ...contextBase, pool: target.pool, upstream: target.upstream };
      const probed = await probePool(context, allowNetwork);
      return { target, probed };
    }),
  );
  const refreshed = store.listAll(now);
  const results = probedTargets.map(({ target, probed }) => {
    const modelHealth = poolModelHealth(target, refreshed);
    const entry: PoolProbeEntry = {
      pool: target.pool,
      upstream: target.upstream,
      probeMode: probed.outcome.probeMode,
      health: probed.health,
      ...(modelHealth && { modelHealth }),
      ...probed.entry,
    };
    return {
      key: keys.get(`${target.upstream}\0${target.pool}`) ?? target.pool,
      entry,
      warnings: probed.outcome.warnings,
      networkUsed: probed.outcome.networkUsed,
    };
  });
  const pools: Record<string, PoolProbeEntry> = {};
  let networkUsed = false;
  for (const result of results) {
    networkUsed ||= result.networkUsed;
    warnings.push(...result.warnings);
    const entry = result.entry;
    if (burnRateReached(options.localUsage?.[entry.pool], poolSoftBudgets[entry.pool])) {
      entry.burnRateTight = true;
      if (entry.health.status === 'healthy')
        entry.health = { ...entry.health, status: 'tight', tight: true, reason: 'local-burn-rate-near-soft-budget' };
    }
    pools[result.key] = entry;
  }
  const snapshot: ProbeSnapshot = {
    schema: 1,
    observedAt: new Date(now).toISOString(),
    networkUsed,
    pricingWindows: pricingWindowMap(now, [...holidayOverrides]),
    pools,
    warnings,
  };
  if (options.writeCache !== false) writeProbeCache(local, snapshot);
  return snapshot;
}
