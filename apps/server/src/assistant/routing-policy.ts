import {
  getActiveDefaultRoute,
  getEnabledRoutes,
  isRoutingPolicyActive,
  resolveEffectiveQuotaPolicy,
  RuntimeError,
  type AgentConfig,
  type AssistantCwdPolicy,
  type AssistantRoutingPolicy,
  type ModelRouteRule,
  type RouteFallbackEntry,
  type RoutingPolicyWarning,
  type RoutingRouteRuntimeStatus,
  type Session
} from '@agent-dock/agent-dock-shared';
import type { AgentModelsResult } from '../agent-models.js';
import { resolveSideTaskCwd } from './cwd-routing.js';
import {
  formatRoutingTargetLabel,
  normalizeRoutingModelKey,
  routingTargetKey,
  type NormalizedQuotaSnapshot,
  type RoutingCircuitBreaker
} from './routing-quota.js';

export const ROUTING_POLICY_KEY = 'assistant.routing_policy';
export const ROUTING_POLICY_HASH_KEY = 'assistant.routing_policy.hash';
export const ROUTING_POLICY_ACTIVE_HASH_PREFIX = 'active:';
export const ROUTING_POLICY_RESET_SENTINEL = 'needs_reset';

export type CachedAgentModelsLookup = (agent: AgentConfig, model?: string) => AgentModelsResult | undefined;

export type CachedQuotaSnapshotLookup = (
  agentId: string,
  model?: string,
  options?: { windows?: readonly string[] }
) => NormalizedQuotaSnapshot;

export interface RoutingQuotaContext {
  /** Strictly synchronous cache lookup (must never trigger HTTP/CLI calls on dispatch path). */
  getQuotaSnapshot?: CachedQuotaSnapshotLookup;
  /** Lightweight in-memory 429 / quota-exhausted circuit breaker. */
  circuitBreaker?: RoutingCircuitBreaker;
}

export interface ResolveTaskConfigInput {
  profileId?: string;
  agentId?: string;
  cwd?: string;
  /** Explicit opt-in (`--inherit-cwd`) to inherit the main session's working directory instead of using defaultSideTaskCwd. */
  inheritCwd?: boolean;
  model?: string;
  reasoningEffort?: string;
}

export interface ResolvedFallbackCandidate {
  agentId: string;
  model?: string;
  reasoningEffort?: string;
  routeId?: string;
  label: string;
}

export interface RoutingDecisionSkippedCandidate {
  agentId: string;
  model?: string;
  routeId?: string;
  reason: 'cooldown' | 'low_quota' | 'agent_unavailable';
  detail: string;
}

export interface RoutingDecisionSummary {
  mode: 'static' | 'quota_threshold' | 'quota_least_remaining' | 'circuit_breaker' | 'explicit_override';
  switched: boolean;
  primaryTarget: { agentId: string; model?: string; reasoningEffort?: string; routeId?: string };
  selectedTarget: { agentId: string; model?: string; reasoningEffort?: string; routeId?: string };
  /** Safe, non-sensitive summary suitable for task notes and cards (never contains raw quota percentages or credentials). */
  taskNote?: string;
  /** Detailed local-only explanation for daemon logs and diagnostics. */
  reason?: string;
  skipped: RoutingDecisionSkippedCandidate[];
}

export interface ResolvedTaskConfig {
  agentId: string;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
  routeId?: string;
  /** Ordered remaining untried hot-standby targets for startup / first-turn 429 auto-failover. */
  fallbackCandidates?: ResolvedFallbackCandidate[];
  /** Structured explanation when quota-aware routing or circuit-breaker failover participated. */
  routingDecision?: RoutingDecisionSummary;
}

function collectKnownModels(agent: AgentConfig, cached: AgentModelsResult | undefined): Set<string> | undefined {
  if (!cached || cached.models.length === 0) return undefined;
  const known = new Set<string>(cached.models.map(item => item.id));
  if (cached.defaultModel) known.add(cached.defaultModel);
  for (const extra of agent.extraModels ?? []) {
    if (extra.trim()) known.add(extra.trim());
  }
  return known;
}

function collectKnownReasoningEfforts(cached: AgentModelsResult | undefined): Set<string> | undefined {
  if (!cached || cached.reasoningEfforts.length === 0) return undefined;
  const known = new Set<string>(cached.reasoningEfforts.map(item => item.id));
  if (cached.defaultReasoningEffort) known.add(cached.defaultReasoningEffort);
  return known;
}

function formatCooldownShort(seconds?: number): string {
  if (!seconds || seconds <= 0) return '即将恢复';
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.ceil(seconds / 60);
  return `${mins}m`;
}

/**
 * Inspect per-route runtime quota snapshots and circuit-breaker states synchronously (zero I/O).
 * Intended for local console observability (`agent-dock routing show` and Web Settings).
 */
export function inspectRoutingRouteStatuses(
  policy: AssistantRoutingPolicy,
  agents: readonly AgentConfig[] | undefined,
  quotaContext?: RoutingQuotaContext
): RoutingRouteRuntimeStatus[] {
  const quotaPolicy = resolveEffectiveQuotaPolicy(policy);
  const agentMap = agents ? new Map(agents.map(agent => [agent.id, agent])) : undefined;

  return policy.routes.map(route => {
    const agent = agentMap?.get(route.agentId);
    const agentInvalid = Boolean(agentMap && (!agent || agent.disabled));
    const effectiveModel = route.model?.trim() || agent?.model?.trim() || undefined;
    const windows = route.windows ?? quotaPolicy.windows;
    const minRemaining = route.minRemainingPercent ?? quotaPolicy.minRemainingPercent;

    const snapshot: NormalizedQuotaSnapshot = quotaContext?.getQuotaSnapshot
      ? quotaContext.getQuotaSnapshot(route.agentId, effectiveModel, { ...(windows ? { windows } : {}) })
      : { known: false, windows: [] };

    const breaker = quotaContext?.circuitBreaker
      ? quotaContext.circuitBreaker.getStatus({ agentId: route.agentId, model: effectiveModel }, quotaPolicy.cooldownThreshold)
      : {
          key: routingTargetKey(route.agentId, effectiveModel),
          agentId: route.agentId,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          state: 'closed' as const,
          consecutiveFailures: 0,
          cooldownThreshold: quotaPolicy.cooldownThreshold
        };

    let effectiveStatus: RoutingRouteRuntimeStatus['effectiveStatus'];
    if (agentInvalid) {
      effectiveStatus = 'invalid';
    } else if (breaker.state === 'open') {
      effectiveStatus = 'cooldown';
    } else if (snapshot.known && snapshot.remainingPercent !== undefined && snapshot.remainingPercent < minRemaining) {
      effectiveStatus = 'low_quota';
    } else if (snapshot.known) {
      effectiveStatus = 'healthy';
    } else {
      effectiveStatus = 'unknown';
    }

    return {
      routeId: route.id,
      agentId: route.agentId,
      ...(route.model ? { model: route.model } : {}),
      effectiveStatus,
      quota: {
        known: snapshot.known,
        ...(snapshot.remainingPercent !== undefined ? { remainingPercent: snapshot.remainingPercent } : {}),
        ...(snapshot.window ? { window: snapshot.window } : {}),
        ...(snapshot.resetsAt !== undefined ? { resetsAt: snapshot.resetsAt } : {}),
        ...(snapshot.sampledAt !== undefined ? { sampledAt: snapshot.sampledAt } : {}),
        ...(snapshot.ageSeconds !== undefined ? { ageSeconds: snapshot.ageSeconds } : {}),
        ...(snapshot.stale ? { stale: true } : {}),
        ...(snapshot.rateLimitedRecently ? { rateLimitedRecently: true } : {}),
        ...(snapshot.source ? { source: snapshot.source } : {}),
        ...(snapshot.unavailableCode ? { unavailableCode: snapshot.unavailableCode } : {})
      },
      breaker,
      fallbackCount: route.fallbackChain?.length ?? 0
    };
  });
}

/**
 * Inspect a saved routing policy against configured/discovered agents, cached model discovery,
 * fallback chain references, cached quota snapshots, and circuit-breaker states
 * (without triggering cold subprocess probes or network requests) and return actionable health warnings.
 */
export function inspectRoutingPolicyWarnings(
  policy: AssistantRoutingPolicy,
  agents: readonly AgentConfig[] | undefined,
  getCachedModels?: CachedAgentModelsLookup,
  quotaContext?: RoutingQuotaContext
): RoutingPolicyWarning[] {
  const warnings: RoutingPolicyWarning[] = [];
  const enabledRoutes = getEnabledRoutes(policy);
  const quotaPolicy = resolveEffectiveQuotaPolicy(policy);
  const routeMap = new Map(policy.routes.map(route => [route.id, route]));

  if (policy.enabled && enabledRoutes.length === 0) {
    warnings.push({
      code: 'NO_ENABLED_ROUTES',
      message: '模型路由策略已启用，但当前没有任何启用的规则；主会话将回退为继承主会话配置。'
    });
  }

  if (policy.enabled && policy.fallbackMode === 'default_route') {
    const activeDefault = getActiveDefaultRoute(policy);
    if (!activeDefault) {
      warnings.push({
        code: 'DEFAULT_ROUTE_MISSING',
        ...(policy.defaultRouteId ? { routeId: policy.defaultRouteId } : {}),
        message: policy.defaultRouteId
          ? `默认兜底路由 "${policy.defaultRouteId}" 不存在或已停用，未匹配任务将回退为继承主会话。`
          : '已选择「使用默认路由」作为兜底行为，但尚未指定有效的默认路由。'
      });
    }
  }

  const agentMap = agents ? new Map(agents.map(agent => [agent.id, agent])) : undefined;

  for (const route of policy.routes) {
    if (agentMap) {
      const agent = agentMap.get(route.agentId);
      if (!agent) {
        warnings.push({
          code: 'AGENT_NOT_FOUND',
          routeId: route.id,
          agentId: route.agentId,
          message: `规则 "${route.id}" 指向的 Agent "${route.agentId}" 不存在；派活时将自动降级为继承主会话。`
        });
        continue;
      }
      if (agent.disabled) {
        warnings.push({
          code: 'AGENT_DISABLED',
          routeId: route.id,
          agentId: route.agentId,
          message: `规则 "${route.id}" 指向的 Agent "${agent.name}"（${route.agentId}）已停用；派活时将自动降级为继承主会话。`
        });
        continue;
      }

      const cached = getCachedModels?.(agent, route.model);
      if (route.model) {
        const knownModels = collectKnownModels(agent, cached);
        if (knownModels && !knownModels.has(route.model)) {
          warnings.push({
            code: 'MODEL_NOT_DISCOVERED',
            routeId: route.id,
            agentId: route.agentId,
            model: route.model,
            message: `规则 "${route.id}" 配置的模型 "${route.model}" 不在 Agent "${agent.name}" 已发现的模型列表中；派活时将回退到该 Agent 的默认模型。`
          });
        }
      }
      if (route.reasoningEffort) {
        const knownEfforts = collectKnownReasoningEfforts(cached);
        if (knownEfforts && !knownEfforts.has(route.reasoningEffort)) {
          warnings.push({
            code: 'REASONING_EFFORT_NOT_DISCOVERED',
            routeId: route.id,
            agentId: route.agentId,
            reasoningEffort: route.reasoningEffort,
            message: `规则 "${route.id}" 配置的思考深度 "${route.reasoningEffort}" 不在 Agent "${agent.name}" 已发现的可选档位中；派活时将回退为默认思考深度。`
          });
        }
      }
    }

    // Validate fallbackChain entries (references & standby agents)
    for (const entry of route.fallbackChain ?? []) {
      if (typeof entry === 'string') {
        const ref = routeMap.get(entry);
        if (!ref) {
          warnings.push({
            code: 'FALLBACK_ROUTE_MISSING',
            routeId: route.id,
            message: `规则 "${route.id}" 的热备引用了不存在的路由 "${entry}"。`
          });
        } else if (!ref.enabled) {
          warnings.push({
            code: 'FALLBACK_ROUTE_DISABLED',
            routeId: route.id,
            message: `规则 "${route.id}" 的热备路由 "${entry}" 已停用，派活时将自动跳过。`
          });
        }
      } else if (agentMap) {
        const fbAgent = agentMap.get(entry.agentId);
        if (!fbAgent) {
          warnings.push({
            code: 'FALLBACK_AGENT_NOT_FOUND',
            routeId: route.id,
            agentId: entry.agentId,
            ...(entry.model ? { model: entry.model } : {}),
            message: `规则 "${route.id}" 的热备目标指向不存在的 Agent "${entry.agentId}"。`
          });
        } else if (fbAgent.disabled) {
          warnings.push({
            code: 'FALLBACK_AGENT_DISABLED',
            routeId: route.id,
            agentId: entry.agentId,
            ...(entry.model ? { model: entry.model } : {}),
            message: `规则 "${route.id}" 的热备目标指向已停用的 Agent "${fbAgent.name}"（${entry.agentId}）。`
          });
        }
      }
    }

    // Runtime circuit-breaker & quota health warnings (local console observability only)
    if (route.enabled && quotaContext) {
      const agent = agentMap?.get(route.agentId);
      const effectiveModel = route.model?.trim() || agent?.model?.trim() || undefined;
      const breaker = quotaContext.circuitBreaker?.getStatus(
        { agentId: route.agentId, model: effectiveModel },
        quotaPolicy.cooldownThreshold
      );
      if (breaker?.state === 'open') {
        warnings.push({
          code: 'ROUTE_CIRCUIT_OPEN',
          routeId: route.id,
          agentId: route.agentId,
          ...(route.model ? { model: route.model } : {}),
          message: `规则 "${route.id}" 因近期触发 429/限流（${breaker.lastErrorCode ?? 'HTTP_429'}）处于冷却期（剩余约 ${formatCooldownShort(breaker.remainingCooldownSeconds)}），将优先切换至热备。`
        });
      }

      if (quotaPolicy.enabled && quotaContext.getQuotaSnapshot) {
        const minThreshold = route.minRemainingPercent ?? quotaPolicy.minRemainingPercent;
        const snapshot = quotaContext.getQuotaSnapshot(route.agentId, effectiveModel, {
          ...(route.windows ?? quotaPolicy.windows ? { windows: route.windows ?? quotaPolicy.windows } : {})
        });
        if (snapshot.known && snapshot.remainingPercent !== undefined && snapshot.remainingPercent < minThreshold) {
          warnings.push({
            code: 'ROUTE_QUOTA_LOW',
            routeId: route.id,
            agentId: route.agentId,
            ...(route.model ? { model: route.model } : {}),
            message: `规则 "${route.id}" 当前剩余额度 ${Math.round(snapshot.remainingPercent)}%${snapshot.window ? `（${snapshot.window}）` : ''} 低于阈值 ${minThreshold}%。`
          });
        }
      }
    }
  }

  return warnings;
}

/**
 * Look up an explicit `--profile <id>` in the active policy.
 * Throws a clear HTTP 400 RuntimeError listing valid enabled route IDs if policy is disabled or route is unknown/disabled.
 */
export function resolveRoutingProfileRule(policy: AssistantRoutingPolicy, rawProfileId: string): ModelRouteRule {
  const profileId = rawProfileId.trim();
  const enabledRoutes = getEnabledRoutes(policy);
  const validList = enabledRoutes.map(route => route.id);

  if (!policy.enabled) {
    throw new RuntimeError(
      'INVALID_ROUTING_PROFILE',
      `模型路由策略未启用，无法使用 --profile "${profileId}"（当前可用启用路由：无）。请在设置 → 助理中启用策略，或改用 --agent / --model。`,
      400
    );
  }

  const matched = enabledRoutes.find(route => route.id === profileId);
  if (matched) return matched;

  const disabledMatch = policy.routes.find(route => route.id === profileId && !route.enabled);
  const validSummary = validList.length ? validList.join(', ') : '无';
  const message = disabledMatch
    ? `路由配置 --profile "${profileId}" 已停用。当前可用启用路由：${validSummary}。`
    : `未知的路由配置 --profile "${profileId}"。当前可用启用路由：${validSummary}。`;
  throw new RuntimeError('INVALID_ROUTING_PROFILE', message, 400);
}

interface CandidateEntry {
  index: number;
  rule: ModelRouteRule;
  /** Route ID to attribute on the task (always set for policy routes, inherits primary route ID for inline standbys). */
  routeId?: string;
  agentId: string;
  model?: string;
  reasoningEffort?: string;
  minRemainingPercent?: number;
  windows?: string[];
  label: string;
}

function candidateDedupKey(agentId: string, model?: string, reasoningEffort?: string): string {
  return `${agentId.trim().toLowerCase()}::${normalizeRoutingModelKey(model)}::${(reasoningEffort ?? '').trim().toLowerCase()}`;
}

function expandRuleCandidates(options: {
  primaryRule: ModelRouteRule;
  policy: AssistantRoutingPolicy;
  includeOtherEnabledRoutes: boolean;
  agents?: readonly AgentConfig[];
}): { candidates: CandidateEntry[]; skippedUnavailable: RoutingDecisionSkippedCandidate[] } {
  const { primaryRule, policy, includeOtherEnabledRoutes, agents } = options;
  const routeMap = new Map(policy.routes.map(route => [route.id, route]));
  const agentMap = agents ? new Map(agents.map(agent => [agent.id, agent])) : undefined;
  const visitedRoutes = new Set<string>();
  const visitedTargets = new Set<string>();
  const candidates: CandidateEntry[] = [];
  const skippedUnavailable: RoutingDecisionSkippedCandidate[] = [];

  const pushCandidate = (item: {
    rule: ModelRouteRule;
    routeId?: string;
    agentId: string;
    model?: string;
    reasoningEffort?: string;
    minRemainingPercent?: number;
    windows?: string[];
  }, isPrimary: boolean) => {
    const key = candidateDedupKey(item.agentId, item.model, item.reasoningEffort);
    if (visitedTargets.has(key)) return;
    visitedTargets.add(key);

    if (!isPrimary && agentMap) {
      const agent = agentMap.get(item.agentId);
      if (!agent || agent.disabled) {
        skippedUnavailable.push({
          agentId: item.agentId,
          ...(item.model ? { model: item.model } : {}),
          ...(item.routeId ? { routeId: item.routeId } : {}),
          reason: 'agent_unavailable',
          detail: !agent ? `Agent "${item.agentId}" 不存在` : `Agent "${item.agentId}" 已停用`
        });
        return;
      }
    }

    candidates.push({
      index: candidates.length,
      rule: item.rule,
      ...(item.routeId ? { routeId: item.routeId } : {}),
      agentId: item.agentId,
      ...(item.model ? { model: item.model } : {}),
      ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
      ...(item.minRemainingPercent !== undefined ? { minRemainingPercent: item.minRemainingPercent } : {}),
      ...(item.windows?.length ? { windows: item.windows } : {}),
      label: formatRoutingTargetLabel({
        agentId: item.agentId,
        model: item.model,
        routeId: item.routeId
      })
    });
  };

  const expandFallbackEntries = (entries: readonly RouteFallbackEntry[] | undefined, originRouteId: string) => {
    for (const entry of entries ?? []) {
      if (typeof entry === 'string') {
        if (visitedRoutes.has(entry)) continue;
        visitedRoutes.add(entry);
        const ref = routeMap.get(entry);
        if (!ref || !ref.enabled) continue;
        pushCandidate({
          rule: ref,
          routeId: ref.id,
          agentId: ref.agentId,
          model: ref.model,
          reasoningEffort: ref.reasoningEffort,
          minRemainingPercent: ref.minRemainingPercent,
          windows: ref.windows
        }, false);
        expandFallbackEntries(ref.fallbackChain, ref.id);
      } else {
        const inlineRule: ModelRouteRule = {
          id: originRouteId,
          name: originRouteId,
          when: '',
          agentId: entry.agentId,
          ...(entry.model ? { model: entry.model } : {}),
          ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
          enabled: true
        };
        pushCandidate({
          rule: inlineRule,
          routeId: originRouteId,
          agentId: entry.agentId,
          model: entry.model,
          reasoningEffort: entry.reasoningEffort,
          minRemainingPercent: primaryRule.minRemainingPercent,
          windows: primaryRule.windows
        }, false);
      }
    }
  };

  visitedRoutes.add(primaryRule.id);
  pushCandidate({
    rule: primaryRule,
    routeId: primaryRule.id,
    agentId: primaryRule.agentId,
    model: primaryRule.model,
    reasoningEffort: primaryRule.reasoningEffort,
    minRemainingPercent: primaryRule.minRemainingPercent,
    windows: primaryRule.windows
  }, true);

  expandFallbackEntries(primaryRule.fallbackChain, primaryRule.id);

  // For policy auto-selection (Tier 3 default_route) without an explicit fallbackChain,
  // consider the remaining enabled routes in priority order when quota-aware routing is enabled.
  if (includeOtherEnabledRoutes && (!primaryRule.fallbackChain || primaryRule.fallbackChain.length === 0)) {
    for (const route of getEnabledRoutes(policy)) {
      if (visitedRoutes.has(route.id)) continue;
      visitedRoutes.add(route.id);
      pushCandidate({
        rule: route,
        routeId: route.id,
        agentId: route.agentId,
        model: route.model,
        reasoningEffort: route.reasoningEffort,
        minRemainingPercent: route.minRemainingPercent,
        windows: route.windows
      }, false);
    }
  }

  return { candidates, skippedUnavailable };
}

interface EvaluatedCandidate {
  candidate: CandidateEntry;
  snapshot: NormalizedQuotaSnapshot;
  inCooldown: boolean;
  cooldownUntil?: number;
  cooldownErrorCode?: string;
  remainingCooldownSeconds?: number;
  isLowQuota: boolean;
  minThreshold: number;
}

function selectBestCandidate(options: {
  candidates: CandidateEntry[];
  skippedUnavailable: RoutingDecisionSkippedCandidate[];
  policy: AssistantRoutingPolicy;
  quotaContext?: RoutingQuotaContext;
  agents?: readonly AgentConfig[];
  allowQuotaSelection: boolean;
  allowFailover: boolean;
  onWarning?: (message: string) => void;
}): {
  selected: CandidateEntry;
  fallbackCandidates: ResolvedFallbackCandidate[];
  decision?: RoutingDecisionSummary;
} {
  const { candidates, skippedUnavailable, policy, quotaContext, agents, allowQuotaSelection, allowFailover, onWarning } = options;
  const primary = candidates[0]!;
  const quotaPolicy = resolveEffectiveQuotaPolicy(policy);
  const agentMap = agents ? new Map(agents.map(agent => [agent.id, agent])) : undefined;

  const hasQuotaOrBreakerContext = Boolean(quotaContext?.getQuotaSnapshot || quotaContext?.circuitBreaker);
  if (!hasQuotaOrBreakerContext && candidates.length <= 1) {
    return { selected: primary, fallbackCandidates: [] };
  }

  const evaluated: EvaluatedCandidate[] = candidates.map(candidate => {
    const agent = agentMap?.get(candidate.agentId);
    const effectiveModel = candidate.model?.trim() || agent?.model?.trim() || undefined;
    const minThreshold = candidate.minRemainingPercent ?? quotaPolicy.minRemainingPercent;
    const windows = candidate.windows ?? quotaPolicy.windows;

    const breaker = quotaContext?.circuitBreaker?.getStatus(
      { agentId: candidate.agentId, model: effectiveModel },
      quotaPolicy.cooldownThreshold
    );
    const inCooldown = breaker?.state === 'open';
    const snapshot: NormalizedQuotaSnapshot = quotaContext?.getQuotaSnapshot
      ? quotaContext.getQuotaSnapshot(candidate.agentId, effectiveModel, { ...(windows ? { windows } : {}) })
      : { known: false, windows: [] };
    const isLowQuota = allowQuotaSelection
      && snapshot.known
      && snapshot.remainingPercent !== undefined
      && snapshot.remainingPercent < minThreshold;

    return {
      candidate,
      snapshot,
      inCooldown,
      cooldownUntil: breaker?.cooldownUntil,
      cooldownErrorCode: breaker?.lastErrorCode,
      remainingCooldownSeconds: breaker?.remainingCooldownSeconds,
      isLowQuota,
      minThreshold
    };
  });

  const primaryEval = evaluated[0]!;

  // If no failover candidates exist (or failover is disallowed), stay on primary and only warn if degraded.
  if (!allowFailover || evaluated.length <= 1) {
    if (primaryEval.inCooldown) {
      onWarning?.(`路由目标 ${primary.label} 近期触发 429/限流处于冷却期（剩余约 ${formatCooldownShort(primaryEval.remainingCooldownSeconds)}），未配置可用热备，将继续尝试。`);
    } else if (primaryEval.isLowQuota) {
      onWarning?.(`路由目标 ${primary.label} 剩余额度 ${Math.round(primaryEval.snapshot.remainingPercent!)}% 低于阈值 ${primaryEval.minThreshold}%，未配置可用热备，将继续使用。`);
    }
    return { selected: primary, fallbackCandidates: [] };
  }

  // Partition candidates:
  // Tier A: Healthy or unknown-neutral (never treat unknown as 0%)
  // Tier B: Low quota (known & below threshold, not cooled down)
  // Tier C: In active 429 cooldown
  const tierA = evaluated.filter(item => !item.inCooldown && !item.isLowQuota);
  const tierB = evaluated.filter(item => !item.inCooldown && item.isLowQuota);
  const tierC = evaluated.filter(item => item.inCooldown);

  if (allowQuotaSelection && quotaPolicy.strategy === 'least_remaining') {
    tierA.sort((a, b) => {
      const aKnown = a.snapshot.known && a.snapshot.remainingPercent !== undefined;
      const bKnown = b.snapshot.known && b.snapshot.remainingPercent !== undefined;
      if (aKnown && bKnown) {
        const diff = b.snapshot.remainingPercent! - a.snapshot.remainingPercent!;
        return diff !== 0 ? diff : a.candidate.index - b.candidate.index;
      }
      if (aKnown !== bKnown) return aKnown ? -1 : 1;
      return a.candidate.index - b.candidate.index;
    });
  } else {
    tierA.sort((a, b) => a.candidate.index - b.candidate.index);
  }

  tierB.sort((a, b) => {
    const diff = (b.snapshot.remainingPercent ?? 0) - (a.snapshot.remainingPercent ?? 0);
    return diff !== 0 ? diff : a.candidate.index - b.candidate.index;
  });

  tierC.sort((a, b) => {
    const diff = (a.cooldownUntil ?? 0) - (b.cooldownUntil ?? 0);
    return diff !== 0 ? diff : a.candidate.index - b.candidate.index;
  });

  const ranked = [...tierA, ...tierB, ...tierC];
  const chosen = ranked[0]!;
  const switched = chosen.candidate.index !== primary.index;

  // Remaining untried standby candidates for startup/first-turn 429 failover (prefer non-cooled-down candidates).
  const remaining = ranked.slice(1).filter(item => !item.inCooldown);
  const fallbackCandidates: ResolvedFallbackCandidate[] = remaining.map(item => ({
    agentId: item.candidate.agentId,
    ...(item.candidate.model ? { model: item.candidate.model } : {}),
    ...(item.candidate.reasoningEffort ? { reasoningEffort: item.candidate.reasoningEffort } : {}),
    ...(item.candidate.routeId ? { routeId: item.candidate.routeId } : {}),
    label: item.candidate.label
  }));

  const skipped: RoutingDecisionSkippedCandidate[] = [...skippedUnavailable];
  for (const item of evaluated) {
    if (item.candidate.index === chosen.candidate.index) continue;
    if (item.inCooldown) {
      skipped.push({
        agentId: item.candidate.agentId,
        ...(item.candidate.model ? { model: item.candidate.model } : {}),
        ...(item.candidate.routeId ? { routeId: item.candidate.routeId } : {}),
        reason: 'cooldown',
        detail: `429 冷却中（${item.cooldownErrorCode ?? 'HTTP_429'}，剩余约 ${formatCooldownShort(item.remainingCooldownSeconds)}）`
      });
    } else if (item.isLowQuota) {
      skipped.push({
        agentId: item.candidate.agentId,
        ...(item.candidate.model ? { model: item.candidate.model } : {}),
        ...(item.candidate.routeId ? { routeId: item.candidate.routeId } : {}),
        reason: 'low_quota',
        detail: `剩余额度低于阈值（${item.minThreshold}%）`
      });
    }
  }

  let mode: RoutingDecisionSummary['mode'] = 'static';
  let reason: string | undefined;
  let taskNote: string | undefined;

  if (switched) {
    if (primaryEval.inCooldown) {
      mode = 'circuit_breaker';
      const errCode = primaryEval.cooldownErrorCode ?? 'HTTP_429';
      reason = `主路由 ${primary.label} 近期触发限流（${errCode}，冷却剩余约 ${formatCooldownShort(primaryEval.remainingCooldownSeconds)}），已跳过并切换到热备 ${chosen.candidate.label}。`;
      taskNote = `[自动热备] 主路由 ${primary.label} 限流冷却中（${errCode}），已切换到 ${chosen.candidate.label}`;
    } else if (allowQuotaSelection && quotaPolicy.strategy === 'least_remaining') {
      mode = 'quota_least_remaining';
      reason = primaryEval.isLowQuota
        ? `主路由 ${primary.label} 剩余额度 ${Math.round(primaryEval.snapshot.remainingPercent!)}% 低于阈值 ${primaryEval.minThreshold}%，已按剩余额度优先策略（least_remaining）调度至 ${chosen.candidate.label}。`
        : `按剩余额度优先策略（least_remaining），已从 ${primary.label} 调度至剩余额度更充裕的 ${chosen.candidate.label}。`;
      taskNote = primaryEval.isLowQuota
        ? `[额度调度] 主路由 ${primary.label} 额度紧张，已优先路由至 ${chosen.candidate.label}`
        : `[额度调度] 已按额度充裕度优先路由至 ${chosen.candidate.label}`;
    } else if (primaryEval.isLowQuota) {
      mode = 'quota_threshold';
      reason = `主路由 ${primary.label} 剩余额度 ${Math.round(primaryEval.snapshot.remainingPercent!)}% 低于阈值 ${primaryEval.minThreshold}%，已切换到热备 ${chosen.candidate.label}。`;
      // Keep task notes free of sensitive exact quota numbers (Issue #126 boundary).
      taskNote = `[额度调度] 主路由 ${primary.label} 额度紧张，已切换到 ${chosen.candidate.label}`;
    }
    if (reason) onWarning?.(reason);
  } else if (primaryEval.inCooldown) {
    mode = 'circuit_breaker';
    onWarning?.(`主路由 ${primary.label} 与全部热备均处于 429 冷却期，将继续尝试主路由。`);
  } else if (primaryEval.isLowQuota) {
    mode = 'quota_threshold';
    onWarning?.(`主路由 ${primary.label} 剩余额度低于阈值且无更充裕热备，将继续使用主路由。`);
  }

  const decision: RoutingDecisionSummary = {
    mode,
    switched,
    primaryTarget: {
      agentId: primary.agentId,
      ...(primary.model ? { model: primary.model } : {}),
      ...(primary.reasoningEffort ? { reasoningEffort: primary.reasoningEffort } : {}),
      ...(primary.routeId ? { routeId: primary.routeId } : {})
    },
    selectedTarget: {
      agentId: chosen.candidate.agentId,
      ...(chosen.candidate.model ? { model: chosen.candidate.model } : {}),
      ...(chosen.candidate.reasoningEffort ? { reasoningEffort: chosen.candidate.reasoningEffort } : {}),
      ...(chosen.candidate.routeId ? { routeId: chosen.candidate.routeId } : {})
    },
    ...(taskNote ? { taskNote } : {}),
    ...(reason ? { reason } : {}),
    skipped
  };

  return {
    selected: chosen.candidate,
    fallbackCandidates,
    ...(switched || fallbackCandidates.length > 0 || skipped.length > 0 ? { decision } : {})
  };
}

/**
 * Synchronous plan-time resolution for `planTask()`:
 * - Explicit `--profile <id>` is validated immediately (400 if unknown/disabled) and expanded with Tier 1 overrides + cross-agent safety.
 * - Omitting `--profile` and explicit overrides applies `defaultRouteId` when `policy.enabled && fallbackMode === 'default_route'`.
 * - Otherwise preserves exact legacy deferred inheritance (leaves unspecified fields undefined so `startPlannedTask` inherits main session).
 */
export function resolvePlannedTaskRouting(
  policy: AssistantRoutingPolicy,
  input: ResolveTaskConfigInput,
  quotaContext?: RoutingQuotaContext
): { agentId?: string; model?: string; reasoningEffort?: string; routeId?: string; routingDecision?: RoutingDecisionSummary } {
  const explicitProfile = input.profileId?.trim() || undefined;
  const explicitAgent = input.agentId?.trim() || undefined;
  const explicitModel = input.model?.trim() || undefined;
  const explicitEffort = input.reasoningEffort?.trim() || undefined;
  const quotaPolicy = resolveEffectiveQuotaPolicy(policy);

  if (explicitProfile) {
    const rule = resolveRoutingProfileRule(policy, explicitProfile);
    if (explicitAgent || explicitModel || explicitEffort) {
      const targetAgent = explicitAgent ?? rule.agentId;
      const sameAsRule = targetAgent === rule.agentId;
      return {
        agentId: targetAgent,
        ...(explicitModel ?? (sameAsRule ? rule.model : undefined) ? { model: explicitModel ?? (sameAsRule ? rule.model : undefined) } : {}),
        ...(explicitEffort ?? (sameAsRule ? rule.reasoningEffort : undefined) ? { reasoningEffort: explicitEffort ?? (sameAsRule ? rule.reasoningEffort : undefined) } : {}),
        routeId: rule.id
      };
    }
    if (quotaContext && rule.fallbackChain?.length) {
      const { candidates, skippedUnavailable } = expandRuleCandidates({
        primaryRule: rule,
        policy,
        includeOtherEnabledRoutes: false
      });
      const picked = selectBestCandidate({
        candidates,
        skippedUnavailable,
        policy,
        quotaContext,
        allowQuotaSelection: quotaPolicy.enabled,
        allowFailover: true
      });
      return {
        agentId: picked.selected.agentId,
        ...(picked.selected.model ? { model: picked.selected.model } : {}),
        ...(picked.selected.reasoningEffort ? { reasoningEffort: picked.selected.reasoningEffort } : {}),
        routeId: picked.selected.routeId ?? rule.id,
        ...(picked.decision ? { routingDecision: picked.decision } : {})
      };
    }
    return {
      agentId: rule.agentId,
      ...(rule.model ? { model: rule.model } : {}),
      ...(rule.reasoningEffort ? { reasoningEffort: rule.reasoningEffort } : {}),
      routeId: rule.id
    };
  }

  const hasAnyExplicitOverride = Boolean(explicitAgent || explicitModel || explicitEffort);
  if (hasAnyExplicitOverride) {
    return {
      ...(explicitAgent ? { agentId: explicitAgent } : {}),
      ...(explicitModel ? { model: explicitModel } : {}),
      ...(explicitEffort ? { reasoningEffort: explicitEffort } : {})
    };
  }

  const defaultRule = getActiveDefaultRoute(policy);
  if (defaultRule) {
    if (quotaContext && (quotaPolicy.enabled || defaultRule.fallbackChain?.length)) {
      const { candidates, skippedUnavailable } = expandRuleCandidates({
        primaryRule: defaultRule,
        policy,
        includeOtherEnabledRoutes: quotaPolicy.enabled
      });
      const picked = selectBestCandidate({
        candidates,
        skippedUnavailable,
        policy,
        quotaContext,
        allowQuotaSelection: quotaPolicy.enabled,
        allowFailover: true
      });
      return {
        agentId: picked.selected.agentId,
        ...(picked.selected.model ? { model: picked.selected.model } : {}),
        ...(picked.selected.reasoningEffort ? { reasoningEffort: picked.selected.reasoningEffort } : {}),
        routeId: picked.selected.routeId ?? defaultRule.id,
        ...(picked.decision ? { routingDecision: picked.decision } : {})
      };
    }
    return {
      agentId: defaultRule.agentId,
      ...(defaultRule.model ? { model: defaultRule.model } : {}),
      ...(defaultRule.reasoningEffort ? { reasoningEffort: defaultRule.reasoningEffort } : {}),
      routeId: defaultRule.id
    };
  }

  return {};
}

function degradeRouteConfig(options: {
  rule: ModelRouteRule;
  main: Session | undefined;
  defaultAgentId: string;
  explicitAgent?: string;
  explicitModel?: string;
  explicitEffort?: string;
  cwd?: string;
  agents?: readonly AgentConfig[];
  getCachedModels?: CachedAgentModelsLookup;
  onWarning?: (message: string) => void;
}): ResolvedTaskConfig {
  const { rule, main, defaultAgentId, explicitAgent, explicitModel, explicitEffort, cwd, agents, getCachedModels, onWarning } = options;

  // Tier 1 explicit `--agent`: always wins; apply cross-agent safety against the rule's model/effort.
  if (explicitAgent) {
    const sameAsRule = explicitAgent === rule.agentId;
    let model = explicitModel ?? (sameAsRule ? rule.model : undefined);
    let reasoningEffort = explicitEffort ?? (sameAsRule ? rule.reasoningEffort : undefined);

    if (sameAsRule && agents) {
      const targetAgent = agents.find(agent => agent.id === explicitAgent);
      if (targetAgent && !targetAgent.disabled) {
        const cached = getCachedModels?.(targetAgent, model);
        if (!explicitModel && model) {
          const knownModels = collectKnownModels(targetAgent, cached);
          if (knownModels && !knownModels.has(model)) {
            onWarning?.(`路由规则 "${rule.id}" 的模型 "${model}" 不在 Agent "${targetAgent.id}" 已发现列表中，已降级为 Agent 默认模型。`);
            model = undefined;
          }
        }
        if (!explicitEffort && reasoningEffort) {
          const knownEfforts = collectKnownReasoningEfforts(cached);
          if (knownEfforts && !knownEfforts.has(reasoningEffort)) {
            onWarning?.(`路由规则 "${rule.id}" 的思考深度 "${reasoningEffort}" 不在 Agent "${targetAgent.id}" 可选档位中，已降级为默认思考深度。`);
            reasoningEffort = undefined;
          }
        }
      }
    }

    return {
      agentId: explicitAgent,
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      routeId: rule.id
    };
  }

  // Rule supplies the agent: verify it is still configured & enabled when agent catalog is available.
  if (agents) {
    const targetAgent = agents.find(agent => agent.id === rule.agentId);
    if (!targetAgent || targetAgent.disabled) {
      const reason = !targetAgent ? '不存在' : '已停用';
      onWarning?.(`路由规则 "${rule.id}" 指向的 Agent "${rule.agentId}" ${reason}，已自动降级为继承主会话配置。`);
      const fallbackAgentId = main?.agentId ?? defaultAgentId;
      const fallbackSameAgent = fallbackAgentId === rule.agentId;
      const fallbackModel = (fallbackSameAgent ? explicitModel : undefined) ?? main?.model;
      const fallbackEffort = (fallbackSameAgent ? explicitEffort : undefined) ?? main?.reasoningEffort;
      return {
        agentId: fallbackAgentId,
        ...(cwd ? { cwd } : {}),
        ...(fallbackModel ? { model: fallbackModel } : {}),
        ...(fallbackEffort ? { reasoningEffort: fallbackEffort } : {})
      };
    }

    let model = explicitModel ?? rule.model;
    let reasoningEffort = explicitEffort ?? rule.reasoningEffort;
    const cached = getCachedModels?.(targetAgent, model);

    if (!explicitModel && model) {
      const knownModels = collectKnownModels(targetAgent, cached);
      if (knownModels && !knownModels.has(model)) {
        onWarning?.(`路由规则 "${rule.id}" 配置的模型 "${model}" 已不在 Agent "${targetAgent.id}" 缓存模型列表中，已降级为使用 Agent 默认模型。`);
        model = undefined;
      }
    }
    if (!explicitEffort && reasoningEffort) {
      const knownEfforts = collectKnownReasoningEfforts(cached);
      if (knownEfforts && !knownEfforts.has(reasoningEffort)) {
        onWarning?.(`路由规则 "${rule.id}" 配置的思考深度 "${reasoningEffort}" 已不在 Agent "${targetAgent.id}" 缓存档位中，已降级为默认思考深度。`);
        reasoningEffort = undefined;
      }
    }

    return {
      agentId: targetAgent.id,
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      routeId: rule.id
    };
  }

  // Agent list unavailable (minimal unit test mock): apply rule directly with Tier 1 overrides.
  const model = explicitModel ?? rule.model;
  const reasoningEffort = explicitEffort ?? rule.reasoningEffort;
  return {
    agentId: rule.agentId,
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    routeId: rule.id
  };
}

function warnExplicitTargetQuotaOrBreaker(options: {
  agentId: string;
  model?: string;
  policy: AssistantRoutingPolicy;
  quotaContext?: RoutingQuotaContext;
  agents?: readonly AgentConfig[];
  onWarning?: (message: string) => void;
}) {
  const { agentId, model, policy, quotaContext, agents, onWarning } = options;
  if (!quotaContext || !onWarning) return;
  const quotaPolicy = resolveEffectiveQuotaPolicy(policy);
  const agent = agents?.find(item => item.id === agentId);
  const effectiveModel = model?.trim() || agent?.model?.trim() || undefined;
  const label = formatRoutingTargetLabel({ agentId, model: effectiveModel });

  const breaker = quotaContext.circuitBreaker?.getStatus(
    { agentId, model: effectiveModel },
    quotaPolicy.cooldownThreshold
  );
  if (breaker?.state === 'open') {
    onWarning(`显式指定的目标 ${label} 近期触发 429/限流（${breaker.lastErrorCode ?? 'HTTP_429'}，冷却剩余约 ${formatCooldownShort(breaker.remainingCooldownSeconds)}）；按显式参数优先原则仍将继续执行。`);
  }
  if (quotaPolicy.enabled && quotaContext.getQuotaSnapshot) {
    const snapshot = quotaContext.getQuotaSnapshot(agentId, effectiveModel, {
      ...(quotaPolicy.windows ? { windows: quotaPolicy.windows } : {})
    });
    if (snapshot.known && snapshot.remainingPercent !== undefined && snapshot.remainingPercent < quotaPolicy.minRemainingPercent) {
      onWarning(`显式指定的目标 ${label} 当前剩余额度 ${Math.round(snapshot.remainingPercent)}% 低于阈值 ${quotaPolicy.minRemainingPercent}%；按显式参数优先原则不会擅自改派。`);
    }
  }
}

/**
 * 4-tier deterministic side-task config resolution with optional quota-aware selection & 429 circuit breaker:
 * 1. Explicit call-site overrides (`--agent`, `--model`, `--reasoning-effort`): always win (warn only if low quota / cooled down).
 * 2. Explicit `--profile <route-id>`: resolves enabled rule from active policy; uses the rule's own `fallbackChain` if configured, never jumps to unrelated routes.
 * 3. Policy default route: when policy enabled, `fallbackMode === 'default_route'`, no explicit overrides; applies quota strategy (`threshold_backup` / `least_remaining`) and 429 cooldown across fallback chain / enabled routes.
 * 4. Main-session inheritance (legacy default): exact backward-compatible inheritance from `main`.
 */
export function resolveRoutedTaskConfig(options: {
  policy: AssistantRoutingPolicy;
  cwdPolicy?: AssistantCwdPolicy;
  main: Session | undefined;
  isMainSession?: boolean;
  defaultAgentId: string;
  input: ResolveTaskConfigInput;
  agents?: readonly AgentConfig[];
  getCachedModels?: CachedAgentModelsLookup;
  quotaContext?: RoutingQuotaContext;
  homeDir?: string;
  onWarning?: (message: string) => void;
}): ResolvedTaskConfig {
  const { policy, cwdPolicy, main, isMainSession, defaultAgentId, input, agents, getCachedModels, quotaContext, homeDir, onWarning } = options;
  const resolvedCwd = resolveSideTaskCwd({
    policy: cwdPolicy,
    mainCwd: main?.cwd,
    explicitCwd: input.cwd,
    inheritCwd: input.inheritCwd,
    ...(isMainSession !== undefined ? { isMainSession } : {}),
    homeDir,
    onWarning
  });
  const cwd = resolvedCwd.cwd;
  const explicitProfile = input.profileId?.trim() || undefined;
  const explicitAgent = input.agentId?.trim() || undefined;
  const explicitModel = input.model?.trim() || undefined;
  const explicitEffort = input.reasoningEffort?.trim() || undefined;
  const quotaPolicy = resolveEffectiveQuotaPolicy(policy);

  // Tier 2 (with Tier 1 overrides applied on top): explicit `--profile <id>`
  if (explicitProfile) {
    const rule = resolveRoutingProfileRule(policy, explicitProfile);
    const hasExplicitTargetPin = Boolean(explicitAgent || explicitModel || explicitEffort);
    if (hasExplicitTargetPin) {
      const degraded = degradeRouteConfig({
        rule,
        main,
        defaultAgentId,
        explicitAgent,
        explicitModel,
        explicitEffort,
        cwd,
        agents,
        getCachedModels,
        onWarning
      });
      warnExplicitTargetQuotaOrBreaker({
        agentId: degraded.agentId,
        model: degraded.model,
        policy,
        quotaContext,
        agents,
        onWarning
      });
      return degraded;
    }

    const { candidates, skippedUnavailable } = expandRuleCandidates({
      primaryRule: rule,
      policy,
      includeOtherEnabledRoutes: false,
      agents
    });
    const picked = selectBestCandidate({
      candidates,
      skippedUnavailable,
      policy,
      quotaContext,
      agents,
      allowQuotaSelection: quotaPolicy.enabled,
      allowFailover: Boolean(rule.fallbackChain?.length),
      onWarning
    });
    const degraded = degradeRouteConfig({
      rule: picked.selected.rule,
      main,
      defaultAgentId,
      cwd,
      agents,
      getCachedModels,
      onWarning
    });
    return {
      ...degraded,
      ...(picked.fallbackCandidates.length ? { fallbackCandidates: picked.fallbackCandidates } : {}),
      ...(picked.decision ? { routingDecision: picked.decision } : {})
    };
  }

  const hasExplicitOverrides = Boolean(explicitAgent || explicitModel || explicitEffort);

  // Tier 3: policy default route when enabled, fallbackMode === 'default_route', and no explicit overrides
  if (!hasExplicitOverrides && isRoutingPolicyActive(policy) && policy.fallbackMode === 'default_route') {
    const defaultRule = getActiveDefaultRoute(policy);
    if (defaultRule) {
      const allowFailover = Boolean(quotaPolicy.enabled || defaultRule.fallbackChain?.length);
      const { candidates, skippedUnavailable } = expandRuleCandidates({
        primaryRule: defaultRule,
        policy,
        includeOtherEnabledRoutes: quotaPolicy.enabled,
        agents
      });
      const picked = selectBestCandidate({
        candidates,
        skippedUnavailable,
        policy,
        quotaContext,
        agents,
        allowQuotaSelection: quotaPolicy.enabled,
        allowFailover,
        onWarning
      });
      const degraded = degradeRouteConfig({
        rule: picked.selected.rule,
        main,
        defaultAgentId,
        cwd,
        agents,
        getCachedModels,
        onWarning
      });
      return {
        ...degraded,
        ...(picked.fallbackCandidates.length ? { fallbackCandidates: picked.fallbackCandidates } : {}),
        ...(picked.decision ? { routingDecision: picked.decision } : {})
      };
    }
    if (policy.defaultRouteId) {
      onWarning?.(`默认路由 "${policy.defaultRouteId}" 不存在或已停用，已回退为继承主会话配置。`);
    }
  }

  // Tier 1 (without --profile) & Tier 4 (legacy main-session inheritance for agent/model/effort; cwd resolved independently)
  const agentId = explicitAgent ?? main?.agentId ?? defaultAgentId;
  const sameAgent = !explicitAgent || explicitAgent === main?.agentId;
  const model = explicitModel ?? (sameAgent ? main?.model : undefined);
  const reasoningEffort = explicitEffort ?? (sameAgent ? main?.reasoningEffort : undefined);
  if (hasExplicitOverrides) {
    warnExplicitTargetQuotaOrBreaker({
      agentId,
      model,
      policy,
      quotaContext,
      agents,
      onWarning
    });
  }
  return {
    agentId,
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {})
  };
}

/**
 * Runtime stale-agent / removed-model guard for a planned task that already captured a `routeId`
 * at `task plan` time and is now starting without a new `--profile` / `--agent` override.
 */
export function degradePlannedRoutedTask(options: {
  routeId: string;
  agentId: string;
  model?: string;
  reasoningEffort?: string;
  explicitModel?: string;
  explicitEffort?: string;
  cwd?: string;
  main: Session | undefined;
  defaultAgentId: string;
  agents?: readonly AgentConfig[];
  getCachedModels?: CachedAgentModelsLookup;
  onWarning?: (message: string) => void;
}): ResolvedTaskConfig {
  const pseudoRule: ModelRouteRule = {
    id: options.routeId,
    name: options.routeId,
    when: '',
    agentId: options.agentId,
    ...(options.model ? { model: options.model } : {}),
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    enabled: true
  };
  return degradeRouteConfig({
    rule: pseudoRule,
    main: options.main,
    defaultAgentId: options.defaultAgentId,
    explicitModel: options.explicitModel,
    explicitEffort: options.explicitEffort,
    cwd: options.cwd,
    agents: options.agents,
    getCachedModels: options.getCachedModels,
    onWarning: options.onWarning
  });
}

/**
 * Reusable quota + circuit-breaker target resolver for Watch Case sessions (or any ad-hoc route with fallbackChain).
 * Shares the exact same snapshot & 429 cooldown logic as side-task routing.
 */
export function resolveDirectTargetWithFallback(options: {
  primary: { agentId: string; model?: string; reasoningEffort?: string; routeId?: string };
  fallbackChain?: readonly RouteFallbackEntry[];
  policy: AssistantRoutingPolicy;
  agents?: readonly AgentConfig[];
  quotaContext?: RoutingQuotaContext;
  onWarning?: (message: string) => void;
}): {
  agentId: string;
  model?: string;
  reasoningEffort?: string;
  routeId?: string;
  fallbackCandidates: ResolvedFallbackCandidate[];
  routingDecision?: RoutingDecisionSummary;
} {
  const { primary, fallbackChain, policy, agents, quotaContext, onWarning } = options;
  const quotaPolicy = resolveEffectiveQuotaPolicy(policy);
  const pseudoRule: ModelRouteRule = {
    id: primary.routeId ?? 'watch',
    name: primary.routeId ?? 'watch',
    when: '',
    agentId: primary.agentId,
    ...(primary.model ? { model: primary.model } : {}),
    ...(primary.reasoningEffort ? { reasoningEffort: primary.reasoningEffort } : {}),
    enabled: true,
    ...(fallbackChain?.length ? { fallbackChain: [...fallbackChain] } : {})
  };
  const { candidates, skippedUnavailable } = expandRuleCandidates({
    primaryRule: pseudoRule,
    policy,
    includeOtherEnabledRoutes: false,
    agents
  });
  const picked = selectBestCandidate({
    candidates,
    skippedUnavailable,
    policy,
    quotaContext,
    agents,
    allowQuotaSelection: quotaPolicy.enabled,
    allowFailover: Boolean(fallbackChain?.length),
    onWarning
  });
  return {
    agentId: picked.selected.agentId,
    ...(picked.selected.model ? { model: picked.selected.model } : {}),
    ...(picked.selected.reasoningEffort ? { reasoningEffort: picked.selected.reasoningEffort } : {}),
    ...(picked.selected.routeId ? { routeId: picked.selected.routeId } : {}),
    fallbackCandidates: picked.fallbackCandidates,
    ...(picked.decision ? { routingDecision: picked.decision } : {})
  };
}
