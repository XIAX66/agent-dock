import {
  getActiveDefaultRoute,
  getEnabledRoutes,
  isRoutingPolicyActive,
  RuntimeError,
  type AgentConfig,
  type AssistantCwdPolicy,
  type AssistantRoutingPolicy,
  type ModelRouteRule,
  type RoutingPolicyWarning,
  type Session
} from '@agent-dock/agent-dock-shared';
import type { AgentModelsResult } from '../agent-models.js';
import { resolveSideTaskCwd } from './cwd-routing.js';

export const ROUTING_POLICY_KEY = 'assistant.routing_policy';
export const ROUTING_POLICY_HASH_KEY = 'assistant.routing_policy.hash';
export const ROUTING_POLICY_ACTIVE_HASH_PREFIX = 'active:';
export const ROUTING_POLICY_RESET_SENTINEL = 'needs_reset';

export type CachedAgentModelsLookup = (agent: AgentConfig, model?: string) => AgentModelsResult | undefined;

export interface ResolveTaskConfigInput {
  profileId?: string;
  agentId?: string;
  cwd?: string;
  /** Explicit opt-in (`--inherit-cwd`) to inherit the main session's working directory instead of using defaultSideTaskCwd. */
  inheritCwd?: boolean;
  model?: string;
  reasoningEffort?: string;
}

export interface ResolvedTaskConfig {
  agentId: string;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
  routeId?: string;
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

/**
 * Inspect a saved routing policy against configured/discovered agents and cached model discovery
 * (without triggering cold subprocess probes) and return actionable health warnings.
 */
export function inspectRoutingPolicyWarnings(
  policy: AssistantRoutingPolicy,
  agents: readonly AgentConfig[] | undefined,
  getCachedModels?: CachedAgentModelsLookup
): RoutingPolicyWarning[] {
  const warnings: RoutingPolicyWarning[] = [];
  const enabledRoutes = getEnabledRoutes(policy);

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

  if (!agents) return warnings;
  const agentMap = new Map(agents.map(agent => [agent.id, agent]));

  for (const route of policy.routes) {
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

/**
 * Synchronous plan-time resolution for `planTask()`:
 * - Explicit `--profile <id>` is validated immediately (400 if unknown/disabled) and expanded with Tier 1 overrides + cross-agent safety.
 * - Omitting `--profile` and explicit overrides applies `defaultRouteId` when `policy.enabled && fallbackMode === 'default_route'`.
 * - Otherwise preserves exact legacy deferred inheritance (leaves unspecified fields undefined so `startPlannedTask` inherits main session).
 */
export function resolvePlannedTaskRouting(
  policy: AssistantRoutingPolicy,
  input: ResolveTaskConfigInput
): { agentId?: string; model?: string; reasoningEffort?: string; routeId?: string } {
  const explicitProfile = input.profileId?.trim() || undefined;
  const explicitAgent = input.agentId?.trim() || undefined;
  const explicitModel = input.model?.trim() || undefined;
  const explicitEffort = input.reasoningEffort?.trim() || undefined;

  if (explicitProfile) {
    const rule = resolveRoutingProfileRule(policy, explicitProfile);
    if (explicitAgent) {
      const sameAsRule = explicitAgent === rule.agentId;
      return {
        agentId: explicitAgent,
        ...(explicitModel ?? (sameAsRule ? rule.model : undefined) ? { model: explicitModel ?? (sameAsRule ? rule.model : undefined) } : {}),
        ...(explicitEffort ?? (sameAsRule ? rule.reasoningEffort : undefined) ? { reasoningEffort: explicitEffort ?? (sameAsRule ? rule.reasoningEffort : undefined) } : {}),
        routeId: rule.id
      };
    }
    return {
      agentId: rule.agentId,
      ...(explicitModel ?? rule.model ? { model: explicitModel ?? rule.model } : {}),
      ...(explicitEffort ?? rule.reasoningEffort ? { reasoningEffort: explicitEffort ?? rule.reasoningEffort } : {}),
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

/**
 * 4-tier deterministic side-task config resolution:
 * 1. Explicit call-site overrides (`--agent`, `--model`, `--reasoning-effort`): always win (with cross-agent safety).
 * 2. Explicit `--profile <route-id>`: resolves enabled rule from active policy (400 if unknown/disabled), with stale agent/model degradation.
 * 3. Policy default route: when policy enabled, `fallbackMode === 'default_route'`, no explicit `--profile`/`--agent`/`--model`/`--reasoning-effort`, and `defaultRouteId` points to an enabled rule.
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
  homeDir?: string;
  onWarning?: (message: string) => void;
}): ResolvedTaskConfig {
  const { policy, cwdPolicy, main, isMainSession, defaultAgentId, input, agents, getCachedModels, homeDir, onWarning } = options;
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

  // Tier 2 (with Tier 1 overrides applied on top): explicit `--profile <id>`
  if (explicitProfile) {
    const rule = resolveRoutingProfileRule(policy, explicitProfile);
    return degradeRouteConfig({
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
  }

  const hasExplicitOverrides = Boolean(explicitAgent || explicitModel || explicitEffort);

  // Tier 3: policy default route when enabled, fallbackMode === 'default_route', and no explicit overrides
  if (!hasExplicitOverrides && isRoutingPolicyActive(policy) && policy.fallbackMode === 'default_route') {
    const defaultRule = getActiveDefaultRoute(policy);
    if (defaultRule) {
      return degradeRouteConfig({
        rule: defaultRule,
        main,
        defaultAgentId,
        cwd,
        agents,
        getCachedModels,
        onWarning
      });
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
