import { checkTaskRouteApproval, planTaskRoutes } from '../lib/task-route-plan.ts';
import { routeQuestions } from '../lib/task-route-questions.ts';
import { resolveTaskRoutes } from '../lib/routing-resolver.ts';
import { readProbeCache } from '../lib/routing-pool-health.ts';
import { kittoHome } from '../lib/kitto-home.ts';
import type { PlanInput, TaskRouteEvaluation } from '../lib/task-route-plan.ts';
import type { ResolvePlanInput } from '../lib/routing-resolver.ts';
import type { ProbeSnapshot } from '../lib/routing-probe.ts';

interface AgyNative {
  conversationId?: string;
  model?: string;
  effort?: string;
  availableModels?: string[];
  dispatchableModels?: string[];
}

const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/u;

function baseModelId(model: string): string {
  return model.replace(EFFORT_SUFFIX, '');
}

export function evaluateAgyTaskRoutes(input: PlanInput, now: number = Date.now()): TaskRouteEvaluation {
  const host = input?.host;
  const native = (host as { native?: AgyNative } | undefined)?.native;
  if (
    host?.kind !== 'agy' ||
    !native?.conversationId ||
    native.conversationId !== host.session ||
    typeof native.model !== 'string' ||
    !native.model.trim() ||
    !Array.isArray(host.routes)
  ) {
    return { status: 'unavailable', reason: 'agy-native-session-unverified' };
  }

  const currentBase = baseModelId(native.model);
  const current = { provider: 'antigravity', model: currentBase };
  const availableSet = Array.isArray(native.availableModels) ? new Set(native.availableModels.map((item) => baseModelId(item))) : null;
  const dispatchableSet = Array.isArray(native.dispatchableModels)
    ? new Set(native.dispatchableModels.map((item) => baseModelId(item)))
    : null;

  const routes = host.routes.map((route) => {
    const routeBase = baseModelId(route.model);
    const sameProvider = route.provider === 'antigravity' || route.upstream === 'antigravity';
    const listedAvailable = !availableSet || availableSet.has(routeBase) || availableSet.has(route.model);
    const available = route.available === true && sameProvider && listedAvailable;
    const currentMatches = sameProvider && (route.model === native.model || routeBase === currentBase);

    if (host.surface === 'current') {
      return {
        ...route,
        available,
        nativeSelectionRequired: !currentMatches,
        nativeEffort: currentMatches ? native.effort : undefined,
      };
    }

    if (host.surface === 'subagent' || host.surface === 'workflow') {
      const verifiedDispatchable =
        currentMatches || (dispatchableSet !== null && (dispatchableSet.has(routeBase) || dispatchableSet.has(route.model)));
      return {
        ...route,
        available,
        dispatchable: route.dispatchable === true && available && verifiedDispatchable,
      };
    }

    return {
      ...route,
      available,
      dispatchable: route.dispatchable === true && available,
    };
  });

  const plan = { ...input, host: { ...host, current, routes } };
  const resolveRequest = plan as unknown as ResolvePlanInput;
  if (resolveRequest.mode === 'resolve' && !Object.hasOwn(input, 'approval')) {
    const resolved = resolveTaskRoutes(resolveRequest, {
      probe: resolveRequest.probe ?? readProbeCache<ProbeSnapshot>(kittoHome(), now),
      now,
    });
    return { ...resolved, decisionPrompt: routeQuestions(resolved) } as unknown as TaskRouteEvaluation;
  }
  if (Object.hasOwn(input, 'approval')) return checkTaskRouteApproval(plan, input.approval, now);
  const result = planTaskRoutes(plan, now);
  return { ...result, decisionPrompt: routeQuestions(result) };
}
