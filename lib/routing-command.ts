import { readFile } from 'node:fs/promises';
import { HOST_NAMES, isHostName } from './hosts/registry.ts';
import { kittoHome } from './kitto-home.ts';
import { createPoolHealthStore, readProbeCache } from './routing-pool-health.ts';
import { BUILTIN_ROUTE_CANONICAL, CANONICAL_MODELS, isSupportedUpstream, loadLocalRoutingOverrides } from './routing-catalog.ts';
import { routeId, timestamp } from './routing-policy.ts';
import type { FailureKind, QuotaWindowKind } from './routing-pool-health.ts';
import type { ProbePoolTarget, ProbeSnapshot } from './routing-probe.ts';
import type { PlanChoice, PlanQuestion, ResolvePlanInput, RoutingPolicyMode } from './routing-resolver.ts';
import type { HostName, HostRoute, RouteRef } from '../types/kitto.d.ts';

interface RouteQuestionOption {
  label: string;
  description: string;
  choice: RouteRef | 'defer';
}

interface RouteQuestion {
  id: string;
  header: string;
  question: string;
  options: RouteQuestionOption[];
}

function choiceLabel(option: PlanChoice): string {
  const route = `${option.provider}/${option.model}`;
  const charge =
    option.billing === 'metered'
      ? option.estimateUsd === undefined
        ? 'metered · estimate required'
        : `metered · estimated $${option.estimateUsd}`
      : option.billing;
  return [route, charge, option.status !== 'ready' && option.reason].filter(Boolean).join(' · ');
}

export function routeQuestions(plan: { questions?: PlanQuestion[] } | null | undefined): RouteQuestion[] {
  return (plan?.questions ?? []).map(({ id, reason, options }) => ({
    id,
    header: id.slice(0, 16),
    question: `Choose a route for ${id} (${reason}), or defer it.`,
    options: [
      ...(options ?? [])
        .filter((option) => option.status !== 'unavailable')
        .map((option) => ({
          label: choiceLabel(option),
          description: `Upstream: ${option.upstream ?? 'unverified'}. Selection does not authorize dispatch.`,
          choice: { provider: option.provider, model: option.model },
        })),
      { label: 'Defer', description: 'Leave the role and its dependants pending.', choice: 'defer' as const },
    ],
  }));
}

const help = `Usage: kitto route resolve --input FILE [--probe FILE] [--policy balanced|cost-first|quality-first] [--now ISO] [--no-auto-probe]
       kitto route resolve --role ROLE --tier T0|T1|T2 --host pi|codex|dsh|agy|claude [--exclude-family FAMILY] [--probe FILE] [--policy balanced|cost-first|quality-first] [--now ISO] [--no-auto-probe] [--json]
       kitto route probe [--allow-network] [--pools UPSTREAM[:POOL],...] [--now ISO] [--no-cache] [--json]
       kitto route report-failure --pool POOL --upstream UPSTREAM --kind quota|rate_limit|outage|auth [--model ID] [--window WINDOW] [--resets-at ISO] [--reason TEXT] [--now ISO]
       kitto route clear-pool --pool POOL --upstream UPSTREAM [--model ID] [--reason TEXT] [--now ISO]
Supply sanitized JSON without prompts or credentials. Only probe --allow-network can access the network.`;
const probeUsage = 'Usage: kitto route probe [--allow-network] [--pools UPSTREAM[:POOL],...] [--now ISO] [--no-cache] [--json]';
const failureUsage =
  'Usage: kitto route report-failure --pool POOL --upstream UPSTREAM --kind quota|rate_limit|outage|auth [--model ID] [--window WINDOW] [--resets-at ISO] [--reason TEXT] [--now ISO]';
const clearUsage = 'Usage: kitto route clear-pool --pool POOL --upstream UPSTREAM [--model ID] [--reason TEXT] [--now ISO]';
const resolveUsage =
  'Usage: kitto route resolve --input FILE [--probe FILE] [--policy balanced|cost-first|quality-first] [--now ISO] [--no-auto-probe]\n       kitto route resolve --role ROLE --tier T0|T1|T2 --host pi|codex|dsh|agy|claude [--exclude-family FAMILY] [--probe FILE] [--policy balanced|cost-first|quality-first] [--now ISO] [--no-auto-probe] [--json]';
const policies: readonly RoutingPolicyMode[] = ['balanced', 'cost-first', 'quality-first'];
const failureKinds: readonly FailureKind[] = ['quota', 'rate_limit', 'outage', 'auth'];
const quotaWindows: readonly QuotaWindowKind[] = ['5h', 'rolling', 'weekly', 'monthly', 'balance', 'unknown'];

function parseFlags(args: string[], spec: Record<string, 'boolean' | 'value'>, usage: string): Record<string, string | true> {
  const flags: Record<string, string | true> = {};
  for (let index = 0; index < args.length; index++) {
    const token = args[index],
      name = token.startsWith('--') ? token.slice(2) : undefined,
      kind = name === undefined ? undefined : spec[name];
    if (name === undefined || kind === undefined || Object.hasOwn(flags, name)) throw new Error(usage);
    if (kind === 'boolean') {
      flags[name] = true;
      continue;
    }
    const value = args[++index];
    if (value === undefined || value.startsWith('--') || value.length === 0) throw new Error(usage);
    flags[name] = value;
  }
  return flags;
}

function clockFlag(value: string | true | undefined, usage: string): number | undefined {
  if (value === undefined) return undefined;
  const now = timestamp(value);
  if (typeof value !== 'string' || !Number.isFinite(now)) throw new Error(usage);
  return now;
}

function textFlag(value: string | true | undefined, usage: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(usage);
  return value;
}

function verifiedTarget(upstream: string | undefined, pool: string | undefined, usage: string): ProbePoolTarget {
  if (!upstream || !pool || !isSupportedUpstream(upstream) || !routeId(pool)) throw new Error(usage);
  return { pool, upstream };
}

function poolTargets(value: string | true | undefined): ProbePoolTarget[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(probeUsage);
  return value.split(',').map((item: string) => {
    const parts = item.split(':');
    if (parts.length === 1) return verifiedTarget(parts[0], parts[0], probeUsage);
    if (parts.length === 2) return verifiedTarget(parts[0], parts[1], probeUsage);
    throw new Error(probeUsage);
  });
}

async function probeOperation(args: string[]): Promise<void> {
  const flags = parseFlags(
    args,
    { 'allow-network': 'boolean', pools: 'value', now: 'value', 'no-cache': 'boolean', json: 'boolean' },
    probeUsage,
  );
  const pools = poolTargets(flags.pools),
    now = clockFlag(flags.now, probeUsage);
  const { runRoutingProbe } = await import('./routing-probe.ts');
  const snapshot = await runRoutingProbe({
    kittoHomePath: kittoHome(),
    allowNetwork: flags['allow-network'] === true,
    ...(pools !== undefined && { pools }),
    ...(flags['no-cache'] === true && { writeCache: false }),
    ...(now !== undefined && { now }),
  });
  console.log(JSON.stringify(snapshot, null, 2));
}

function reportFailureOperation(args: string[]): void {
  const flags = parseFlags(
    args,
    {
      pool: 'value',
      upstream: 'value',
      kind: 'value',
      model: 'value',
      window: 'value',
      'resets-at': 'value',
      reason: 'value',
      now: 'value',
    },
    failureUsage,
  );
  const pool = textFlag(flags.pool, failureUsage),
    upstream = textFlag(flags.upstream, failureUsage),
    kind = textFlag(flags.kind, failureUsage);
  const target = verifiedTarget(upstream, pool, failureUsage);
  if (!kind || !(failureKinds as readonly string[]).includes(kind)) throw new Error(failureUsage);
  const window = textFlag(flags.window, failureUsage),
    resetsAt = textFlag(flags['resets-at'], failureUsage),
    reason = textFlag(flags.reason, failureUsage);
  const model = textFlag(flags.model, failureUsage);
  if (model !== undefined && !routeId(model)) throw new Error(failureUsage);
  if (window !== undefined && !(quotaWindows as readonly string[]).includes(window)) throw new Error(failureUsage);
  if (resetsAt !== undefined && !Number.isFinite(timestamp(resetsAt))) throw new Error(failureUsage);
  const now = clockFlag(flags.now, failureUsage);
  const record = createPoolHealthStore(kittoHome()).recordFailure(
    {
      pool: target.pool,
      upstream: target.upstream,
      ...(model !== undefined && { model }),
      kind: kind as FailureKind,
      ...(window !== undefined && { window: window as QuotaWindowKind }),
      ...(resetsAt !== undefined && { resetsAt }),
      ...(reason !== undefined && { reason }),
    },
    now,
  );
  console.log(JSON.stringify({ status: 'recorded', record }, null, 2));
}

function clearPoolOperation(args: string[]): void {
  const flags = parseFlags(args, { pool: 'value', upstream: 'value', model: 'value', reason: 'value', now: 'value' }, clearUsage);
  const target = verifiedTarget(textFlag(flags.upstream, clearUsage), textFlag(flags.pool, clearUsage), clearUsage);
  const model = textFlag(flags.model, clearUsage);
  if (model !== undefined && !routeId(model)) throw new Error(clearUsage);
  const record = createPoolHealthStore(kittoHome()).clearPool(
    target.pool,
    target.upstream,
    textFlag(flags.reason, clearUsage),
    clockFlag(flags.now, clearUsage),
    model,
  );
  console.log(JSON.stringify({ status: 'cleared', record }, null, 2));
}

async function readJsonFile(path: string, message: string): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error(message);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function verifiedProbe(value: Record<string, unknown>, message: string): ProbeSnapshot {
  if (value.schema !== 1 || typeof value.observedAt !== 'string' || !value.pools || typeof value.pools !== 'object')
    throw new Error(message);
  return value as unknown as ProbeSnapshot;
}

function catalogResolveRoutes(host: HostName): HostRoute[] {
  return [...BUILTIN_ROUTE_CANONICAL].flatMap(([identity, canonicalId]) => {
    const separator = identity.indexOf('/');
    if (separator < 1) return [];
    const provider = identity.slice(0, separator);
    const model = identity.slice(separator + 1);
    if (!isSupportedUpstream(provider)) return [];
    if (host === 'agy' && provider !== 'antigravity') return [];
    if (host === 'claude' && provider !== 'anthropic') return [];
    const canonical = CANONICAL_MODELS.get(canonicalId);
    if (!canonical) return [];
    const billing =
      provider === 'opencode-go'
        ? 'go-included'
        : provider === 'deepseek-official' || provider === 'openrouter'
          ? 'metered'
          : 'subscription';
    return [
      {
        provider,
        model,
        canonicalModel: canonical.canonicalId,
        family: canonical.family,
        tier: canonical.tier,
        upstream: provider,
        account: `${host}-${provider}`,
        billing,
        pool: provider,
        available: true,
        accountVerified: true,
        dataAllowed: true,
        allowedData: ['public'],
        dispatchable: true,
        fallback: 'none',
      },
    ];
  });
}

function shortcutResolveInput(role: string, tier: string, host: string, excludeFamily: string | undefined, now: number): ResolvePlanInput {
  const tiers: Record<string, 0 | 1 | 2> = { T0: 0, T1: 1, T2: 2 };
  const minTier = tiers[tier.toUpperCase()];
  if (!routeId(role)) throw new Error(`Invalid --role "${role}": expected a valid route identifier.`);
  if (minTier === undefined) throw new Error(`Invalid --tier "${tier}": expected T0, T1, or T2.`);
  if (!isHostName(host)) throw new Error(`Invalid --host "${host}": expected ${HOST_NAMES.join(', ')}.`);
  if (excludeFamily !== undefined && (!routeId(excludeFamily) || excludeFamily.includes('/')))
    throw new Error(`Invalid --exclude-family "${excludeFamily}": expected a family name without "/".`);
  if (excludeFamily !== undefined && !role.toLowerCase().includes('review'))
    throw new Error('--exclude-family is only supported for review roles.');
  const hostKind = host as HostName;
  const family = excludeFamily?.toLowerCase();
  const excludedModel = family
    ? ([...CANONICAL_MODELS.values()].find((entry) => entry.family === family)?.canonicalId ?? `${family}/excluded`)
    : undefined;
  return {
    id: 'kitto-route-cli',
    mode: 'resolve',
    autoFailover: true,
    host: {
      kind: hostKind,
      surface: hostKind === 'dsh' ? 'teams' : hostKind === 'agy' || hostKind === 'claude' ? 'headless' : 'subagent',
      session: 'kitto-route-cli',
      observedAt: new Date(now).toISOString(),
      routes: catalogResolveRoutes(hostKind),
    },
    roles: [
      {
        id: role,
        workRevision: 'catalog-defaults',
        data: 'public',
        effects: 'read',
        dependencies: [],
        minTier,
        allowAutoFailover: true,
        allowMetered: false,
        ...(family && excludedModel && { reviewGate: 'independent', implementers: [{ canonicalModel: excludedModel, family }] }),
      },
    ],
  };
}

async function resolveOperation(args: string[]): Promise<void> {
  const flags = parseFlags(
    args,
    {
      input: 'value',
      probe: 'value',
      policy: 'value',
      now: 'value',
      'no-auto-probe': 'boolean',
      role: 'value',
      tier: 'value',
      host: 'value',
      'exclude-family': 'value',
      json: 'boolean',
    },
    resolveUsage,
  );
  const path = textFlag(flags.input, resolveUsage);
  const role = textFlag(flags.role, resolveUsage);
  const tier = textFlag(flags.tier, resolveUsage);
  const host = textFlag(flags.host, resolveUsage);
  const excludeFamily = textFlag(flags['exclude-family'], resolveUsage);
  const shortcutRequested = role !== undefined || tier !== undefined || host !== undefined || excludeFamily !== undefined;
  if ((path && shortcutRequested) || (!path && (!role || !tier || !host))) throw new Error(resolveUsage);
  const policy = textFlag(flags.policy, resolveUsage);
  if (policy !== undefined && !(policies as readonly string[]).includes(policy)) throw new Error(resolveUsage);
  const now = clockFlag(flags.now, resolveUsage) ?? Date.now();
  const local = kittoHome();
  const request = path
    ? await readJsonFile(path, 'Cannot read routing input as JSON.')
    : shortcutResolveInput(role ?? '', tier ?? '', host ?? '', excludeFamily, now);
  const probePath = textFlag(flags.probe, resolveUsage);
  let probe: ProbeSnapshot | null = null;
  if (probePath)
    probe = verifiedProbe(await readJsonFile(probePath, 'Cannot read probe snapshot as JSON.'), 'Cannot read probe snapshot as JSON.');
  else if (flags['no-auto-probe'] !== true) {
    probe = readProbeCache<ProbeSnapshot>(local, now);
    if (!probe) {
      const { runRoutingProbe } = await import('./routing-probe.ts');
      probe = await runRoutingProbe({ kittoHomePath: local, allowNetwork: false, writeCache: false, now });
    }
  }
  const loaded = loadLocalRoutingOverrides(local);
  if (loaded.status === 'invalid') console.error(`local-overrides-invalid:${loaded.reason}`);
  const input = { ...request, ...(policy !== undefined && { policy }) } as unknown as ResolvePlanInput;
  const { resolveTaskRoutes } = await import('./routing-resolver.ts');
  const result = resolveTaskRoutes(input, { probe, overrides: loaded.status === 'ok' ? loaded.overrides : null, now });
  console.log(JSON.stringify({ ...result, decisionPrompt: routeQuestions(result) }, null, 2));
  if (['invalid', 'unavailable', 'pending'].includes(result.status)) process.exitCode = 2;
}

export async function routeCommand(args: string[]): Promise<void> {
  if (!args.length || (args.length === 1 && ['-h', '--help'].includes(args[0]))) {
    console.log(help);
    return;
  }
  if (args[0] === 'probe') return probeOperation(args.slice(1));
  if (args[0] === 'resolve') return resolveOperation(args.slice(1));
  if (args[0] === 'report-failure') return reportFailureOperation(args.slice(1));
  if (args[0] === 'clear-pool') return clearPoolOperation(args.slice(1));
  throw new Error(help);
}
