import {
  buildRoutingPolicyPreset,
  DEFAULT_ROUTING_POLICY,
  DEFAULT_ROUTING_QUOTA_POLICY,
  formatModelDisplayId,
  getEnabledRoutes,
  normalizeFallbackEntry,
  resolveAdvertisedModelValue,
  resolveEffectiveQuotaPolicy,
  ROUTE_ID_PATTERN,
  ROUTING_FALLBACK_MAX_ENTRIES,
  ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS,
  ROUTING_POLICY_MAX_ROUTES,
  slugifyRouteId,
  type AssistantRoutingPolicy,
  type ModelRouteRule,
  type RouteFallbackEntry,
  type RoutingPolicyPreset,
  type RoutingQuotaPolicy,
  type RoutingRouteRuntimeStatus
} from '@agent-dock/agent-dock-shared';
import type { Agent, AgentModelsResult } from './api';

export interface DraftValidationIssue {
  routeIndex?: number;
  field: string;
  zh: string;
  en: string;
}

function cloneFallbackEntry(entry: RouteFallbackEntry): RouteFallbackEntry {
  return typeof entry === 'string' ? entry : { ...entry };
}

export function cloneRoutingPolicy(policy: AssistantRoutingPolicy): AssistantRoutingPolicy {
  return {
    ...policy,
    ...(policy.quotaPolicy ? {
      quotaPolicy: {
        ...policy.quotaPolicy,
        ...(policy.quotaPolicy.windows ? { windows: [...policy.quotaPolicy.windows] } : {})
      }
    } : {}),
    routes: policy.routes.map(route => ({
      ...route,
      ...(route.fallbackChain ? { fallbackChain: route.fallbackChain.map(cloneFallbackEntry) } : {}),
      ...(route.windows ? { windows: [...route.windows] } : {})
    }))
  };
}

export function defaultPolicyAgentId(agents: readonly Agent[], mainAgentId?: string): string {
  const enabledAgents = agents.filter(agent => !agent.disabled);
  if (mainAgentId && enabledAgents.some(agent => agent.id === mainAgentId)) {
    return mainAgentId;
  }
  return enabledAgents[0]?.id ?? agents[0]?.id ?? 'claude';
}

export function applyStarterPreset(
  preset: RoutingPolicyPreset,
  agents: readonly Agent[],
  mainAgentId?: string,
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): AssistantRoutingPolicy {
  return buildRoutingPolicyPreset(preset, defaultPolicyAgentId(agents, mainAgentId), locale);
}

export function createBlankRoute(
  existingRoutes: readonly ModelRouteRule[],
  defaultAgentId: string,
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): ModelRouteRule {
  const existingIds = existingRoutes.map(route => route.id);
  const id = slugifyRouteId('route', existingIds, 'route');
  return {
    id,
    name: locale === 'zh-CN' ? '新路由规则' : 'New Route',
    when: '',
    agentId: defaultAgentId || 'claude',
    enabled: true
  };
}

export function reorderRoutes(routes: readonly ModelRouteRule[], fromIndex: number, toIndex: number): ModelRouteRule[] {
  if (fromIndex < 0 || fromIndex >= routes.length || toIndex < 0 || toIndex >= routes.length || fromIndex === toIndex) {
    return [...routes];
  }
  const next = [...routes];
  const [moved] = next.splice(fromIndex, 1);
  if (moved) next.splice(toIndex, 0, moved);
  return next;
}

/**
 * Reconcile `defaultRouteId` after a route is toggled, renamed, or removed so the user
 * does not get stuck with a broken default reference.
 */
export function reconcileDefaultRoute(policy: AssistantRoutingPolicy): AssistantRoutingPolicy {
  const enabled = getEnabledRoutes(policy);
  if (policy.fallbackMode !== 'default_route') {
    const valid = policy.defaultRouteId && policy.routes.some(route => route.id === policy.defaultRouteId)
      ? policy.defaultRouteId
      : undefined;
    return { ...policy, ...(valid ? { defaultRouteId: valid } : { defaultRouteId: undefined }) };
  }
  if (policy.defaultRouteId && enabled.some(route => route.id === policy.defaultRouteId)) {
    return policy;
  }
  const fallback = enabled[0]?.id;
  return {
    ...policy,
    defaultRouteId: fallback
  };
}

/** Update any string route references inside `fallbackChain` when a route ID is renamed or removed. */
export function syncFallbackChainRouteIds(
  routes: readonly ModelRouteRule[],
  oldId: string | undefined,
  nextId?: string
): ModelRouteRule[] {
  if (!oldId) return [...routes];
  return routes.map(route => {
    if (!route.fallbackChain?.length) return route;
    const updated = route.fallbackChain
      .map(entry => {
        if (typeof entry !== 'string') return entry;
        if (entry !== oldId) return entry;
        return nextId && nextId !== route.id ? nextId : undefined;
      })
      .filter((entry): entry is RouteFallbackEntry => entry !== undefined);
    return {
      ...route,
      ...(updated.length ? { fallbackChain: updated } : { fallbackChain: undefined })
    };
  });
}

function isQuotaPolicyDefault(quotaPolicy: RoutingQuotaPolicy | undefined): boolean {
  if (!quotaPolicy) return true;
  return (
    quotaPolicy.enabled === DEFAULT_ROUTING_QUOTA_POLICY.enabled
    && quotaPolicy.strategy === DEFAULT_ROUTING_QUOTA_POLICY.strategy
    && quotaPolicy.minRemainingPercent === DEFAULT_ROUTING_QUOTA_POLICY.minRemainingPercent
    && (!quotaPolicy.windows || quotaPolicy.windows.length === 0)
    && quotaPolicy.cooldownSeconds === DEFAULT_ROUTING_QUOTA_POLICY.cooldownSeconds
    && quotaPolicy.cooldownThreshold === DEFAULT_ROUTING_QUOTA_POLICY.cooldownThreshold
    && quotaPolicy.maxFailovers === DEFAULT_ROUTING_QUOTA_POLICY.maxFailovers
  );
}

export function prepareRoutingPolicyPayload(draft: AssistantRoutingPolicy): AssistantRoutingPolicy {
  const routes: ModelRouteRule[] = draft.routes.map(route => {
    const fallbackChain = route.fallbackChain
      ?.map(normalizeFallbackEntry)
      .filter(entry => (typeof entry === 'string' ? Boolean(entry) : Boolean(entry.agentId)));
    const windows = route.windows?.map(item => item.trim()).filter(Boolean);
    return {
      id: route.id.trim(),
      name: route.name.trim(),
      when: route.when.trim(),
      agentId: route.agentId.trim(),
      ...(route.model?.trim() ? { model: route.model.trim() } : {}),
      ...(route.reasoningEffort?.trim() ? { reasoningEffort: route.reasoningEffort.trim() } : {}),
      enabled: route.enabled,
      ...(fallbackChain?.length ? { fallbackChain } : {}),
      ...(route.minRemainingPercent !== undefined ? { minRemainingPercent: Math.max(0, Math.min(99, Math.round(route.minRemainingPercent))) } : {}),
      ...(windows?.length ? { windows } : {})
    };
  });
  const defaultRouteId = draft.defaultRouteId?.trim() || undefined;
  const extraGuidance = draft.extraGuidance?.trim() || undefined;
  const effectiveQuota = draft.quotaPolicy ? resolveEffectiveQuotaPolicy(draft) : undefined;
  const includeQuotaPolicy = effectiveQuota && !isQuotaPolicyDefault(effectiveQuota);
  return {
    version: 1,
    enabled: draft.enabled,
    ...(draft.preset ? { preset: draft.preset } : {}),
    userOverrideFirst: draft.userOverrideFirst,
    fallbackMode: draft.fallbackMode,
    ...(defaultRouteId && routes.some(route => route.id === defaultRouteId) ? { defaultRouteId } : {}),
    routes,
    ...(includeQuotaPolicy ? { quotaPolicy: effectiveQuota } : {}),
    ...(extraGuidance ? { extraGuidance } : {}),
    ...(draft.updatedAt ? { updatedAt: draft.updatedAt } : {})
  };
}

export function validateRoutingPolicyDraft(
  draft: AssistantRoutingPolicy,
  agents: readonly Agent[] = []
): DraftValidationIssue[] {
  const issues: DraftValidationIssue[] = [];
  if (draft.routes.length > ROUTING_POLICY_MAX_ROUTES) {
    issues.push({
      field: 'routes',
      zh: `最多支持 ${ROUTING_POLICY_MAX_ROUTES} 条路由规则。`,
      en: `At most ${ROUTING_POLICY_MAX_ROUTES} routing rules are supported.`
    });
  }
  if ((draft.extraGuidance?.trim().length ?? 0) > ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS) {
    issues.push({
      field: 'extraGuidance',
      zh: `补充说明最多 ${ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS} 个字符。`,
      en: `Extra routing notes must be at most ${ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS} characters.`
    });
  }

  const agentMap = new Map(agents.map(agent => [agent.id, agent]));
  const seen = new Map<string, number>();
  const routeIdSet = new Set(draft.routes.map(route => route.id.trim()).filter(Boolean));
  const routeById = new Map(draft.routes.map(route => [route.id.trim(), route]));

  draft.routes.forEach((route, index) => {
    const id = route.id.trim();
    if (!id) {
      issues.push({ routeIndex: index, field: 'id', zh: `第 ${index + 1} 条规则缺少路由 ID。`, en: `Route #${index + 1} is missing a Route ID.` });
    } else if (!ROUTE_ID_PATTERN.test(id)) {
      issues.push({
        routeIndex: index,
        field: 'id',
        zh: `路由 ID "${id}" 格式不合法（仅允许小写字母、数字、-、_，且以字母或数字开头）。`,
        en: `Route ID "${id}" is invalid (lowercase letters, digits, "-" or "_", starting with a letter/digit).`
      });
    } else {
      const lower = id.toLowerCase();
      if (seen.has(lower)) {
        issues.push({
          routeIndex: index,
          field: 'id',
          zh: `路由 ID "${id}" 与第 ${(seen.get(lower) ?? 0) + 1} 条规则重复。`,
          en: `Route ID "${id}" duplicates route #${(seen.get(lower) ?? 0) + 1}.`
        });
      } else {
        seen.set(lower, index);
      }
    }

    if (!route.name.trim()) {
      issues.push({ routeIndex: index, field: 'name', zh: `规则 "${id || `#${index + 1}`}" 缺少显示名称。`, en: `Route "${id || `#${index + 1}`}" needs a display name.` });
    }
    if (!route.agentId.trim()) {
      issues.push({ routeIndex: index, field: 'agentId', zh: `规则 "${id || `#${index + 1}`}" 必须选择一个 Agent。`, en: `Route "${id || `#${index + 1}`}" requires an Agent.` });
    } else if (draft.enabled && route.enabled && agents.length > 0) {
      const agent = agentMap.get(route.agentId.trim());
      if (!agent) {
        issues.push({
          routeIndex: index,
          field: 'agentId',
          zh: `启用规则 "${id || `#${index + 1}`}" 指向不存在的 Agent "${route.agentId}"。`,
          en: `Enabled route "${id || `#${index + 1}`}" references unknown agent "${route.agentId}".`
        });
      } else if (agent.disabled) {
        issues.push({
          routeIndex: index,
          field: 'agentId',
          zh: `启用规则 "${id || `#${index + 1}`}" 指向已停用的 Agent "${agent.name}"，请先切换 Agent 或停用该规则。`,
          en: `Enabled route "${id || `#${index + 1}`}" references disabled agent "${agent.name}".`
        });
      }
    }

    const chain = route.fallbackChain ?? [];
    if (chain.length > ROUTING_FALLBACK_MAX_ENTRIES) {
      issues.push({
        routeIndex: index,
        field: 'fallbackChain',
        zh: `规则 "${id || `#${index + 1}`}" 最多配置 ${ROUTING_FALLBACK_MAX_ENTRIES} 条热备。`,
        en: `Route "${id || `#${index + 1}`}" supports at most ${ROUTING_FALLBACK_MAX_ENTRIES} fallback entries.`
      });
    }
    for (const entry of chain) {
      if (typeof entry === 'string') {
        const refId = entry.trim();
        if (refId === id) {
          issues.push({
            routeIndex: index,
            field: 'fallbackChain',
            zh: `规则 "${id}" 的热备链不能引用自身。`,
            en: `Route "${id}" cannot reference itself in fallbackChain.`
          });
        } else if (!routeIdSet.has(refId)) {
          issues.push({
            routeIndex: index,
            field: 'fallbackChain',
            zh: `规则 "${id || `#${index + 1}`}" 的热备引用了不存在的路由 "${refId}"。`,
            en: `Route "${id || `#${index + 1}`}" references missing fallback route "${refId}".`
          });
        }
      } else if (!entry.agentId.trim()) {
        issues.push({
          routeIndex: index,
          field: 'fallbackChain',
          zh: `规则 "${id || `#${index + 1}`}" 存在未指定 Agent 的热备条目。`,
          en: `Route "${id || `#${index + 1}`}" has a fallback entry without an Agent.`
        });
      }
    }
  });

  // Cycle detection across route-ID fallbackChain links.
  const color = new Map<string, 'visiting' | 'visited'>();
  const routeIndexById = new Map(draft.routes.map((route, idx) => [route.id.trim(), idx]));
  const dfs = (routeId: string) => {
    color.set(routeId, 'visiting');
    const rule = routeById.get(routeId);
    for (const entry of rule?.fallbackChain ?? []) {
      if (typeof entry !== 'string') continue;
      const target = entry.trim();
      if (!target || target === routeId || !routeById.has(target)) continue;
      const state = color.get(target);
      if (state === 'visiting') {
        issues.push({
          routeIndex: routeIndexById.get(routeId),
          field: 'fallbackChain',
          zh: `热备链存在循环引用（${routeId} -> ${target}），请移除环路。`,
          en: `Fallback chain cycle detected (${routeId} -> ${target}). Remove the loop.`
        });
      } else if (!state) {
        dfs(target);
      }
    }
    color.set(routeId, 'visited');
  };
  for (const route of draft.routes) {
    const id = route.id.trim();
    if (id && !color.has(id)) dfs(id);
  }

  if (draft.enabled && draft.fallbackMode === 'default_route') {
    const enabledRoutes = getEnabledRoutes(draft);
    if (enabledRoutes.length > 0) {
      const defaultRoute = draft.routes.find(route => route.id.trim() === draft.defaultRouteId?.trim());
      if (!defaultRoute || !defaultRoute.enabled) {
        issues.push({
          field: 'defaultRouteId',
          zh: '选择「使用默认路由」时必须指定一条已启用的默认规则。',
          en: 'Select an enabled default route when fallback behavior is "Use default route".'
        });
      }
    }
  }

  return issues;
}

export interface RouteHealthBadge {
  tone: 'error' | 'warning';
  zh: string;
  en: string;
}

/** Compute live inline health badges for a single route rule using configured agents and discovered models. */
export function computeRouteHealthBadges(
  route: ModelRouteRule,
  agents: readonly Agent[],
  modelsResult?: AgentModelsResult
): RouteHealthBadge[] {
  const badges: RouteHealthBadge[] = [];
  if (!agents.length) return badges;
  const agent = agents.find(item => item.id === route.agentId);
  if (!agent) {
    badges.push({
      tone: 'error',
      zh: `Agent "${route.agentId}" 不存在`,
      en: `Agent "${route.agentId}" not found`
    });
    return badges;
  }
  if (agent.disabled) {
    badges.push({
      tone: 'error',
      zh: `Agent 已停用`,
      en: 'Agent disabled'
    });
    return badges;
  }

  const trimmedModel = route.model?.trim();
  if (trimmedModel && modelsResult && modelsResult.models.length > 0) {
    const knownList = [
      ...modelsResult.models.map(item => item.id),
      ...(modelsResult.defaultModel ? [modelsResult.defaultModel] : []),
      ...(agent.extraModels ?? [])
    ];
    const known = new Set<string>(knownList);
    if (!known.has(trimmedModel) && !resolveAdvertisedModelValue(trimmedModel, knownList)) {
      const displayModel = formatModelDisplayId(trimmedModel);
      badges.push({
        tone: 'warning',
        zh: `模型 "${displayModel}" 未在已发现列表中`,
        en: `Model "${displayModel}" not in discovered list`
      });
    }
  }

  const trimmedEffort = route.reasoningEffort?.trim();
  if (trimmedEffort && modelsResult && modelsResult.reasoningEfforts.length > 0) {
    const known = new Set<string>([
      ...modelsResult.reasoningEfforts.map(item => item.id),
      ...(modelsResult.defaultReasoningEffort ? [modelsResult.defaultReasoningEffort] : [])
    ]);
    if (!known.has(trimmedEffort)) {
      badges.push({
        tone: 'warning',
        zh: `思考深度 "${trimmedEffort}" 不在可选列表中`,
        en: `Effort "${trimmedEffort}" not in discovered options`
      });
    }
  }

  return badges;
}

export interface RouteRuntimeBadge {
  tone: 'ok' | 'warn' | 'error' | 'neutral';
  zh: string;
  en: string;
  tooltipZh: string;
  tooltipEn: string;
}

function fmtCooldownBadge(seconds: number | undefined, zh: boolean): string {
  if (!seconds || seconds <= 0) return zh ? '即将恢复' : 'soon';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  return `${Math.ceil(seconds / 60)}m`;
}

function fmtResetBadge(resetsAt: number | undefined, zh: boolean): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return '';
  const diffMin = Math.ceil((resetsAt * 1_000 - Date.now()) / 60_000);
  if (diffMin <= 0) return zh ? '即将重置' : 'resets soon';
  if (diffMin < 60) return zh ? `${diffMin}m 后重置` : `resets in ${diffMin}m`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return zh
    ? (h < 24 ? `${h}h${m ? `${m}m` : ''} 后重置` : `${Math.floor(h / 24)}d 后重置`)
    : (h < 24 ? `resets in ${h}h${m ? `${m}m` : ''}` : `resets in ${Math.floor(h / 24)}d`);
}

/** Compute a concise, non-overloaded runtime quota/429 pill for a route card header. */
export function formatRouteRuntimeBadge(
  status: RoutingRouteRuntimeStatus | undefined,
  quotaAwareEnabled: boolean
): RouteRuntimeBadge | undefined {
  if (!status || status.effectiveStatus === 'invalid') return undefined;
  if (status.breaker.state === 'open') {
    const cdZh = fmtCooldownBadge(status.breaker.remainingCooldownSeconds, true);
    const cdEn = fmtCooldownBadge(status.breaker.remainingCooldownSeconds, false);
    const code = status.breaker.lastErrorCode ?? 'HTTP_429';
    return {
      tone: 'error',
      zh: `429 冷却 ${cdZh}`,
      en: `429 cooldown ${cdEn}`,
      tooltipZh: `近期触发限流（${code}，连续 ${status.breaker.consecutiveFailures} 次），剩余冷却约 ${cdZh}`,
      tooltipEn: `Rate-limited (${code}, ${status.breaker.consecutiveFailures} consecutive), cooldown ~${cdEn} left`
    };
  }
  if (status.quota.known && status.quota.remainingPercent !== undefined) {
    const pct = Math.round(status.quota.remainingPercent);
    const resetZh = fmtResetBadge(status.quota.resetsAt, true);
    const resetEn = fmtResetBadge(status.quota.resetsAt, false);
    const ageZh = status.quota.ageSeconds !== undefined ? `快照 ${status.quota.ageSeconds}s 前` : '';
    const ageEn = status.quota.ageSeconds !== undefined ? `sampled ${status.quota.ageSeconds}s ago` : '';
    const partsZh = [status.quota.window, resetZh, ageZh].filter(Boolean).join(' · ');
    const partsEn = [status.quota.window, resetEn, ageEn].filter(Boolean).join(' · ');
    const isLow = status.effectiveStatus === 'low_quota';
    return {
      tone: isLow ? 'warn' : 'ok',
      zh: `余 ${pct}%`,
      en: `${pct}% left`,
      tooltipZh: partsZh ? `当前剩余 ${pct}%（${partsZh}）` : `当前剩余 ${pct}%`,
      tooltipEn: partsEn ? `${pct}% remaining (${partsEn})` : `${pct}% remaining`
    };
  }
  if (status.quota.rateLimitedRecently) {
    return {
      tone: 'warn',
      zh: '近期 429',
      en: 'Recent 429',
      tooltipZh: '网关近期观测到上游 429 限流信号',
      tooltipEn: 'Recent upstream 429 rate-limit signal observed by gateway'
    };
  }
  if (quotaAwareEnabled) {
    return {
      tone: 'neutral',
      zh: '额度未知',
      en: 'Quota N/A',
      tooltipZh: '未获取到上游余额（中性处理，不排除主路由；撞 429 自动走被动熔断与热备链）',
      tooltipEn: 'Upstream quota unavailable (treated neutrally; passive 429 failover applies on rate limit)'
    };
  }
  return undefined;
}

export { DEFAULT_ROUTING_POLICY, DEFAULT_ROUTING_QUOTA_POLICY };
