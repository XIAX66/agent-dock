import { z } from 'zod';

export const routingFallbackModes = ['default_route', 'inherit_main'] as const;
export type RoutingFallbackMode = (typeof routingFallbackModes)[number];

export const routingPolicyPresets = ['single_default', 'plan_execute', 'custom'] as const;
export type RoutingPolicyPreset = (typeof routingPolicyPresets)[number];

export const routingQuotaStrategies = ['threshold_backup', 'least_remaining'] as const;
export type RoutingQuotaStrategy = (typeof routingQuotaStrategies)[number];

/** URL/CLI-safe slug for `--profile <id>`: lowercase alphanumeric + `-`/`_`, max 48 chars. */
export const ROUTE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const ROUTING_POLICY_MAX_ROUTES = 20;
export const ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS = 500;
export const ROUTING_FALLBACK_MAX_ENTRIES = 5;
export const ROUTING_QUOTA_WINDOWS_MAX = 8;
export const ROUTING_QUOTA_DEFAULT_MIN_REMAINING_PERCENT = 20;
export const ROUTING_QUOTA_DEFAULT_COOLDOWN_SECONDS = 300;
export const ROUTING_QUOTA_DEFAULT_COOLDOWN_THRESHOLD = 2;
export const ROUTING_QUOTA_DEFAULT_MAX_FAILOVERS = 1;
export const ROUTING_QUOTA_DEFAULT_TTL_SECONDS = 45;

export interface RouteFallbackTarget {
  /** Standby agent ID from AgentDock's configured/discovered agents */
  agentId: string;
  /** Optional standby model ID; omitted means use the standby agent's default model */
  model?: string;
  /** Optional standby reasoning effort level */
  reasoningEffort?: string;
}

/**
 * Hot-standby entry for a routing rule:
 * - `string`: references another route ID in `policy.routes`
 * - `RouteFallbackTarget`: inline `{ agentId, model?, reasoningEffort? }` standby target
 */
export type RouteFallbackEntry = string | RouteFallbackTarget;

export interface RoutingQuotaPolicy {
  /** Master switch for proactive quota-aware selection. Defaults to false (100% static legacy routing). */
  enabled: boolean;
  /**
   * Quota selection strategy among eligible candidates:
   * - `threshold_backup`: keep primary unless below `minRemainingPercent` or in 429 cooldown
   * - `least_remaining`: among healthy candidates, prefer the one with the highest remaining quota
   */
  strategy: RoutingQuotaStrategy;
  /** Minimum remaining quota percentage (0..99) below which a route is demoted as low-quota. */
  minRemainingPercent: number;
  /** Optional quota window filter (e.g. ['5h'], ['7d'], ['5h', '7d']). Omitted/empty checks all windows. */
  windows?: string[];
  /** Circuit breaker cooldown duration (seconds) after consecutive 429 / quota-exhausted failures. */
  cooldownSeconds: number;
  /** Number of consecutive 429 / quota-exhausted failures required to trip circuit breaker cooldown. */
  cooldownThreshold: number;
  /** Max automatic failovers per task during startup / first turn (zero side-effects). */
  maxFailovers: number;
}

export const DEFAULT_ROUTING_QUOTA_POLICY: RoutingQuotaPolicy = {
  enabled: false,
  strategy: 'threshold_backup',
  minRemainingPercent: ROUTING_QUOTA_DEFAULT_MIN_REMAINING_PERCENT,
  cooldownSeconds: ROUTING_QUOTA_DEFAULT_COOLDOWN_SECONDS,
  cooldownThreshold: ROUTING_QUOTA_DEFAULT_COOLDOWN_THRESHOLD,
  maxFailovers: ROUTING_QUOTA_DEFAULT_MAX_FAILOVERS
};

export interface ModelRouteRule {
  /** URL/CLI-safe slug used by `--profile <id>`, e.g. "planning", "execution", "review" */
  id: string;
  /** Human-readable display label, e.g. "Planning & Architecture" */
  name: string;
  /** Concise description of when the SuperAgent should pick this route */
  when: string;
  /** Target agent ID from AgentDock's configured/discovered agents */
  agentId: string;
  /** Optional model ID; omitted means use the target agent's default model */
  model?: string;
  /** Optional reasoning effort level supported by the target agent/model */
  reasoningEffort?: string;
  /** Whether this rule is currently active */
  enabled: boolean;
  /** Optional ordered hot-standby chain (route IDs or inline targets) for low-quota / 429 failover */
  fallbackChain?: RouteFallbackEntry[];
  /** Optional per-route override for `quotaPolicy.minRemainingPercent` (0..99) */
  minRemainingPercent?: number;
  /** Optional per-route override for quota window filters (e.g. ['5h', '7d']) */
  windows?: string[];
}

export interface AssistantRoutingPolicy {
  version: 1;
  /** Master switch. Defaults to false (100% backward-compatible inherit-main behavior). */
  enabled: boolean;
  /** Active preset label for UI ergonomics: "single_default" | "plan_execute" | "custom" */
  preset?: RoutingPolicyPreset;
  /** When true (default), explicit user instructions in chat always override policy rules. */
  userOverrideFirst: boolean;
  /** Behavior when a task does not match a specific route or omits `--profile`. */
  fallbackMode: RoutingFallbackMode;
  /** Route ID used when fallbackMode === "default_route". */
  defaultRouteId?: string;
  /** Ordered list of routes (higher entries take precedence on ambiguous tasks). */
  routes: ModelRouteRule[];
  /** Optional quota-aware scheduling & passive 429 failover policy (omitted or disabled = 100% legacy behavior). */
  quotaPolicy?: RoutingQuotaPolicy;
  /** Optional short supplemental guidance injected with the policy (bounded <= 500 chars). */
  extraGuidance?: string;
  updatedAt?: string;
}

export type RoutingPolicyWarningCode =
  | 'AGENT_NOT_FOUND'
  | 'AGENT_DISABLED'
  | 'MODEL_NOT_DISCOVERED'
  | 'REASONING_EFFORT_NOT_DISCOVERED'
  | 'DEFAULT_ROUTE_MISSING'
  | 'NO_ENABLED_ROUTES'
  | 'ROUTE_QUOTA_LOW'
  | 'ROUTE_CIRCUIT_OPEN'
  | 'FALLBACK_ROUTE_MISSING'
  | 'FALLBACK_ROUTE_DISABLED'
  | 'FALLBACK_AGENT_NOT_FOUND'
  | 'FALLBACK_AGENT_DISABLED';

export interface RoutingPolicyWarning {
  code: RoutingPolicyWarningCode;
  routeId?: string;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  message: string;
}

export interface RoutingQuotaSnapshotSummary {
  known: boolean;
  remainingPercent?: number;
  window?: string;
  resetsAt?: number;
  sampledAt?: number;
  ageSeconds?: number;
  stale?: boolean;
  rateLimitedRecently?: boolean;
  source?: string;
  unavailableCode?: string;
}

export interface RoutingCircuitBreakerStatus {
  key: string;
  agentId: string;
  model?: string;
  state: 'closed' | 'open';
  consecutiveFailures: number;
  cooldownThreshold: number;
  cooldownUntil?: number;
  remainingCooldownSeconds?: number;
  lastFailedAt?: number;
  lastErrorCode?: string;
}

export interface RoutingRouteRuntimeStatus {
  routeId: string;
  agentId: string;
  model?: string;
  effectiveStatus: 'healthy' | 'low_quota' | 'cooldown' | 'unknown' | 'invalid';
  quota: RoutingQuotaSnapshotSummary;
  breaker: RoutingCircuitBreakerStatus;
  fallbackCount: number;
}

export interface AssistantRoutingPolicyState {
  configured: boolean;
  policy: AssistantRoutingPolicy;
  renderedPrompt: string;
  warnings: RoutingPolicyWarning[];
  /** Per-route cached quota & circuit-breaker observability snapshots (local only). */
  routeStatuses?: RoutingRouteRuntimeStatus[];
  /** Active open circuit breakers across routing targets. */
  activeBreakers?: RoutingCircuitBreakerStatus[];
}

export const DEFAULT_ROUTING_POLICY: AssistantRoutingPolicy = {
  version: 1,
  enabled: false,
  preset: 'custom',
  userOverrideFirst: true,
  fallbackMode: 'inherit_main',
  routes: []
};

export const ROUTING_POLICY_DISABLED_NOTICE = [
  '<agentdock-routing-policy>',
  'Side-task model routing policy has been disabled. Stop applying earlier routing rules and fall back to inheriting the main session\'s agent/model/reasoning effort unless the user explicitly overrides them.',
  '</agentdock-routing-policy>'
].join('\n');

const optionalTrimmedString = (max: number) => z.preprocess(
  value => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  },
  z.string().max(max).optional()
);

const trimmedString = (min: number, max: number) => z.preprocess(
  value => (typeof value === 'string' ? value.trim() : value),
  z.string().min(min).max(max)
);

const optionalWindowList = z.preprocess(
  value => {
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value)) return value;
    const cleaned = value
      .map(item => (typeof item === 'string' ? item.trim() : item))
      .filter(item => item !== '');
    return cleaned.length > 0 ? cleaned : undefined;
  },
  z.array(z.string().min(1).max(48)).max(ROUTING_QUOTA_WINDOWS_MAX).optional()
);

export const routeFallbackTargetSchema = z.object({
  agentId: trimmedString(1, 120),
  model: optionalTrimmedString(200),
  reasoningEffort: optionalTrimmedString(64),
  /** Optional shorthand alias for `reasoningEffort` (normalized on save). */
  effort: optionalTrimmedString(64)
}).transform((raw): RouteFallbackTarget => {
  const reasoningEffort = raw.reasoningEffort ?? raw.effort;
  return {
    agentId: raw.agentId,
    ...(raw.model ? { model: raw.model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {})
  };
});

export const routeFallbackEntrySchema = z.union([
  z.preprocess(
    value => (typeof value === 'string' ? value.trim() : value),
    z.string()
      .min(1, 'Fallback route ID is required')
      .max(48, 'Fallback route ID must be at most 48 characters')
      .regex(ROUTE_ID_PATTERN, 'Fallback route ID must be a valid route slug')
  ),
  routeFallbackTargetSchema
]);

export const routingQuotaPolicySchema = z.object({
  enabled: z.boolean().default(false),
  strategy: z.enum(routingQuotaStrategies).default('threshold_backup'),
  minRemainingPercent: z.number().int().min(0).max(99).default(ROUTING_QUOTA_DEFAULT_MIN_REMAINING_PERCENT),
  windows: optionalWindowList,
  cooldownSeconds: z.number().int().min(5).max(3_600).default(ROUTING_QUOTA_DEFAULT_COOLDOWN_SECONDS),
  cooldownThreshold: z.number().int().min(1).max(5).default(ROUTING_QUOTA_DEFAULT_COOLDOWN_THRESHOLD),
  maxFailovers: z.number().int().min(0).max(3).default(ROUTING_QUOTA_DEFAULT_MAX_FAILOVERS)
});

export const modelRouteRuleSchema = z.object({
  id: z.preprocess(
    value => (typeof value === 'string' ? value.trim() : value),
    z.string()
      .min(1, 'Route ID is required')
      .max(48, 'Route ID must be at most 48 characters')
      .regex(ROUTE_ID_PATTERN, 'Route ID must start with a lowercase letter or digit and contain only lowercase letters, digits, "-" or "_"')
  ),
  name: trimmedString(1, 80),
  when: z.preprocess(
    value => (value === undefined || value === null ? '' : typeof value === 'string' ? value.trim() : value),
    z.string().max(300)
  ).default(''),
  agentId: trimmedString(1, 120),
  model: optionalTrimmedString(200),
  reasoningEffort: optionalTrimmedString(64),
  enabled: z.boolean().default(true),
  fallbackChain: z.preprocess(
    value => {
      if (value === undefined || value === null) return undefined;
      if (Array.isArray(value) && value.length === 0) return undefined;
      return value;
    },
    z.array(routeFallbackEntrySchema).max(ROUTING_FALLBACK_MAX_ENTRIES).optional()
  ),
  minRemainingPercent: z.number().int().min(0).max(99).optional(),
  windows: optionalWindowList
});

export const assistantRoutingPolicyInputSchema = z.object({
  version: z.literal(1).default(1),
  enabled: z.boolean().default(false),
  preset: z.enum(routingPolicyPresets).optional(),
  userOverrideFirst: z.boolean().default(true),
  fallbackMode: z.enum(routingFallbackModes).default('inherit_main'),
  defaultRouteId: optionalTrimmedString(48),
  routes: z.array(modelRouteRuleSchema).max(ROUTING_POLICY_MAX_ROUTES).default([]),
  quotaPolicy: routingQuotaPolicySchema.optional(),
  /** Optional shorthand boolean alias for `quotaPolicy.enabled`. */
  quotaAware: z.boolean().optional(),
  extraGuidance: optionalTrimmedString(ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS),
  updatedAt: optionalTrimmedString(64)
}).superRefine((policy, ctx) => {
  const seen = new Set<string>();
  const routeById = new Map<string, (typeof policy.routes)[number]>();
  for (let index = 0; index < policy.routes.length; index += 1) {
    const route = policy.routes[index]!;
    const key = route.id.toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['routes', index, 'id'],
        message: `Duplicate route ID "${route.id}"`
      });
    }
    seen.add(key);
    routeById.set(route.id, route);
  }

  // Validate fallbackChain route references and prevent direct/indirect cycles.
  for (let index = 0; index < policy.routes.length; index += 1) {
    const route = policy.routes[index]!;
    const chain = route.fallbackChain ?? [];
    for (let fbIndex = 0; fbIndex < chain.length; fbIndex += 1) {
      const entry = chain[fbIndex]!;
      if (typeof entry !== 'string') continue;
      if (entry === route.id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['routes', index, 'fallbackChain', fbIndex],
          message: `Route "${route.id}" cannot reference itself in fallbackChain`
        });
        continue;
      }
      if (!routeById.has(entry)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['routes', index, 'fallbackChain', fbIndex],
          message: `Fallback route "${entry}" does not match any route in routes`
        });
      }
    }
  }

  // Cycle detection across route-ID fallback edges using 3-color DFS.
  const color = new Map<string, 'visiting' | 'visited'>();
  const reportedCycles = new Set<string>();
  const routeIndexById = new Map(policy.routes.map((route, index) => [route.id, index]));
  const dfs = (routeId: string) => {
    color.set(routeId, 'visiting');
    const route = routeById.get(routeId);
    for (const entry of route?.fallbackChain ?? []) {
      if (typeof entry !== 'string' || !routeById.has(entry) || entry === routeId) continue;
      const state = color.get(entry);
      if (state === 'visiting') {
        if (!reportedCycles.has(routeId)) {
          reportedCycles.add(routeId);
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['routes', routeIndexById.get(routeId) ?? 0, 'fallbackChain'],
            message: `Fallback chain cycle detected involving route "${routeId}" -> "${entry}"`
          });
        }
      } else if (!state) {
        dfs(entry);
      }
    }
    color.set(routeId, 'visited');
  };
  for (const route of policy.routes) {
    if (!color.has(route.id)) dfs(route.id);
  }

  if (policy.defaultRouteId) {
    const defaultRoute = policy.routes.find(route => route.id === policy.defaultRouteId);
    if (!defaultRoute) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultRouteId'],
        message: `Default route "${policy.defaultRouteId}" does not match any route in routes`
      });
    } else if (policy.enabled && policy.fallbackMode === 'default_route' && !defaultRoute.enabled) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultRouteId'],
        message: `Default route "${policy.defaultRouteId}" must be enabled when fallbackMode is "default_route"`
      });
    }
  } else if (policy.enabled && policy.fallbackMode === 'default_route' && policy.routes.some(route => route.enabled)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['defaultRouteId'],
      message: 'defaultRouteId is required when fallbackMode is "default_route"'
    });
  }
});

export type AssistantRoutingPolicyInput = z.input<typeof assistantRoutingPolicyInputSchema>;

function normalizeWindows(windows?: readonly string[]): string[] | undefined {
  if (!windows?.length) return undefined;
  const deduped = [...new Set(windows.map(item => item.trim()).filter(Boolean))];
  return deduped.length ? deduped : undefined;
}

export function normalizeFallbackEntry(entry: RouteFallbackEntry): RouteFallbackEntry {
  if (typeof entry === 'string') return entry.trim();
  const agentId = entry.agentId.trim();
  const model = entry.model?.trim() || undefined;
  const reasoningEffort = entry.reasoningEffort?.trim() || undefined;
  return {
    agentId,
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {})
  };
}

export function formatFallbackEntryLabel(entry: RouteFallbackEntry): string {
  if (typeof entry === 'string') return `profile:${entry}`;
  const parts = [entry.agentId];
  if (entry.model) parts.push(entry.model);
  if (entry.reasoningEffort) parts.push(`reasoning=${entry.reasoningEffort}`);
  return parts.join('/');
}

export function resolveEffectiveQuotaPolicy(policy?: Pick<AssistantRoutingPolicy, 'quotaPolicy'>): RoutingQuotaPolicy {
  const q = policy?.quotaPolicy;
  if (!q) return { ...DEFAULT_ROUTING_QUOTA_POLICY };
  const windows = normalizeWindows(q.windows);
  return {
    enabled: Boolean(q.enabled),
    strategy: q.strategy ?? DEFAULT_ROUTING_QUOTA_POLICY.strategy,
    minRemainingPercent: q.minRemainingPercent ?? DEFAULT_ROUTING_QUOTA_POLICY.minRemainingPercent,
    ...(windows ? { windows } : {}),
    cooldownSeconds: q.cooldownSeconds ?? DEFAULT_ROUTING_QUOTA_POLICY.cooldownSeconds,
    cooldownThreshold: q.cooldownThreshold ?? DEFAULT_ROUTING_QUOTA_POLICY.cooldownThreshold,
    maxFailovers: q.maxFailovers ?? DEFAULT_ROUTING_QUOTA_POLICY.maxFailovers
  };
}

export function isQuotaAwareRoutingActive(policy: AssistantRoutingPolicy | undefined): boolean {
  return Boolean(policy && isRoutingPolicyActive(policy) && policy.quotaPolicy?.enabled);
}

export function normalizeRoutingPolicy(
  input: z.infer<typeof assistantRoutingPolicyInputSchema>
): AssistantRoutingPolicy {
  const routes: ModelRouteRule[] = input.routes.map(route => {
    const fallbackChain = route.fallbackChain?.length
      ? route.fallbackChain.map(normalizeFallbackEntry)
      : undefined;
    const windows = normalizeWindows(route.windows);
    return {
      id: route.id,
      name: route.name,
      when: route.when,
      agentId: route.agentId,
      ...(route.model ? { model: route.model } : {}),
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      enabled: route.enabled,
      ...(fallbackChain?.length ? { fallbackChain } : {}),
      ...(route.minRemainingPercent !== undefined ? { minRemainingPercent: route.minRemainingPercent } : {}),
      ...(windows ? { windows } : {})
    };
  });
  const defaultRouteId = input.defaultRouteId && routes.some(route => route.id === input.defaultRouteId)
    ? input.defaultRouteId
    : undefined;
  let quotaPolicy: RoutingQuotaPolicy | undefined;
  if (input.quotaPolicy) {
    const windows = normalizeWindows(input.quotaPolicy.windows);
    quotaPolicy = {
      enabled: input.quotaPolicy.enabled,
      strategy: input.quotaPolicy.strategy,
      minRemainingPercent: input.quotaPolicy.minRemainingPercent,
      ...(windows ? { windows } : {}),
      cooldownSeconds: input.quotaPolicy.cooldownSeconds,
      cooldownThreshold: input.quotaPolicy.cooldownThreshold,
      maxFailovers: input.quotaPolicy.maxFailovers
    };
  } else if (input.quotaAware !== undefined) {
    quotaPolicy = {
      ...DEFAULT_ROUTING_QUOTA_POLICY,
      enabled: input.quotaAware
    };
  }
  return {
    version: 1,
    enabled: input.enabled,
    ...(input.preset ? { preset: input.preset } : {}),
    userOverrideFirst: input.userOverrideFirst,
    fallbackMode: input.fallbackMode,
    ...(defaultRouteId ? { defaultRouteId } : {}),
    routes,
    ...(quotaPolicy ? { quotaPolicy } : {}),
    ...(input.extraGuidance ? { extraGuidance: input.extraGuidance } : {}),
    ...(input.updatedAt ? { updatedAt: input.updatedAt } : {})
  };
}

/**
 * Safely parse a stored routing policy JSON payload.
 * Never throws: corrupted or schema-incompatible values fall back to DEFAULT_ROUTING_POLICY.
 */
export function parseStoredRoutingPolicy(raw: string | null | undefined): { configured: boolean; policy: AssistantRoutingPolicy } {
  if (!raw?.trim()) {
    return { configured: false, policy: { ...DEFAULT_ROUTING_POLICY, routes: [] } };
  }
  try {
    const parsed = assistantRoutingPolicyInputSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return { configured: false, policy: { ...DEFAULT_ROUTING_POLICY, routes: [] } };
    }
    return { configured: true, policy: normalizeRoutingPolicy(parsed.data) };
  } catch {
    return { configured: false, policy: { ...DEFAULT_ROUTING_POLICY, routes: [] } };
  }
}

export function getEnabledRoutes(policy: AssistantRoutingPolicy): ModelRouteRule[] {
  return policy.routes.filter(route => route.enabled);
}

export function isRoutingPolicyActive(policy: AssistantRoutingPolicy): boolean {
  return policy.enabled && getEnabledRoutes(policy).length > 0;
}

export function getActiveDefaultRoute(policy: AssistantRoutingPolicy): ModelRouteRule | undefined {
  if (!policy.enabled || policy.fallbackMode !== 'default_route' || !policy.defaultRouteId) return undefined;
  return getEnabledRoutes(policy).find(route => route.id === policy.defaultRouteId);
}

/** Sanitize single-line text injected into `<agentdock-routing-policy>` so embedded tags/newlines cannot corrupt the block. */
function sanitizeInlinePromptText(value: string): string {
  return value
    .replace(/<\/?agentdock-routing-policy>/gi, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Render the exact `<agentdock-routing-policy>` block injected into the SuperAgent on policy activation/changes.
 * Returns empty string when disabled or when no enabled routes exist (zero-cost when disabled).
 */
export function renderRoutingPolicyPrompt(policy: AssistantRoutingPolicy): string {
  const enabledRoutes = getEnabledRoutes(policy);
  if (!policy.enabled || !enabledRoutes.length) return '';

  const defaultRoute = getActiveDefaultRoute(policy);
  const fallbackDesc = defaultRoute
    ? `default route (\`${defaultRoute.id}\`)`
    : 'inherit main session';
  const precedenceLine = policy.userOverrideFirst
    ? `- Precedence: explicit user request > matched route (\`--profile <id>\`) > ${fallbackDesc}.`
    : `- Precedence: matched route (\`--profile <id>\`) > ${fallbackDesc}.`;
  const usageLine = policy.userOverrideFirst
    ? '- Always pass `--profile <id>` to `agent-dock task start` / `task plan` instead of guessing raw model IDs, unless the user explicitly names a different `--agent`/`--model`/`--reasoning-effort`.'
    : '- Always pass `--profile <id>` to `agent-dock task start` / `task plan` instead of guessing raw model IDs.';

  const header = `Side-task model routing policy (enabled${policy.updatedAt ? `; updated ${sanitizeInlinePromptText(policy.updatedAt)}` : ''}):`;
  const routeLines = enabledRoutes.map(route => {
    const safeName = sanitizeInlinePromptText(route.name) || route.id;
    const isDefault = defaultRoute?.id === route.id;
    const targetParts = [
      `agent=${sanitizeInlinePromptText(route.agentId)}`,
      ...(route.model ? [`model=${sanitizeInlinePromptText(route.model)}`] : []),
      ...(route.reasoningEffort ? [`reasoning=${sanitizeInlinePromptText(route.reasoningEffort)}`] : [])
    ];
    const safeWhen = sanitizeInlinePromptText(route.when);
    return `- \`${route.id}\` (${safeName})${isDefault ? ' [default]' : ''} -> ${targetParts.join(', ')}${safeWhen ? ` | When: ${safeWhen}` : ''}`;
  });

  const safeGuidance = policy.extraGuidance ? sanitizeInlinePromptText(policy.extraGuidance) : '';
  return [
    '<agentdock-routing-policy>',
    header,
    precedenceLine,
    usageLine,
    'Routes (in priority order):',
    ...routeLines,
    ...(safeGuidance ? [`Notes: ${safeGuidance}`] : []),
    '</agentdock-routing-policy>'
  ].join('\n');
}

/**
 * Concise single-line anti-drift pointer appended inside `<agentdock-superagent>` on `delegate` turns
 * when routing policy is active. Returns empty string when disabled or no enabled routes exist.
 */
export function renderRoutingPolicyReminder(policy: AssistantRoutingPolicy | undefined): string {
  if (!policy || !isRoutingPolicyActive(policy)) return '';
  const enabledRoutes = getEnabledRoutes(policy);
  const routeIds = enabledRoutes.map(route => route.id).join(', ');
  const defaultRoute = getActiveDefaultRoute(policy);
  const fallbackSegment = defaultRoute
    ? `default: ${defaultRoute.id}`
    : 'fallback: inherit main';
  const overrideSuffix = policy.userOverrideFirst
    ? ', unless the user explicitly specifies an agent/model/effort'
    : '';
  return `Model routing policy is active: pass --profile <id> matching the task (routes: ${routeIds}; ${fallbackSegment})${overrideSuffix}.`;
}

/** Generate a CLI-safe route ID slug from a human display name, ensuring uniqueness against existing IDs. */
export function slugifyRouteId(name: string, existingIds: readonly string[] = [], fallback = 'route'): string {
  const baseRaw = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 42);
  const base = baseRaw && ROUTE_ID_PATTERN.test(baseRaw) ? baseRaw : fallback;
  const taken = new Set(existingIds.map(id => id.toLowerCase()));
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base.slice(0, 44)}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${fallback}-${Date.now().toString(36).slice(-4)}`;
}

export function buildRoutingPolicyPreset(
  preset: RoutingPolicyPreset,
  defaultAgentId: string,
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): AssistantRoutingPolicy {
  const agentId = defaultAgentId.trim() || 'claude';
  const zh = locale === 'zh-CN';

  if (preset === 'single_default') {
    return {
      version: 1,
      enabled: true,
      preset: 'single_default',
      userOverrideFirst: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'default',
      routes: [
        {
          id: 'default',
          name: zh ? '默认侧边任务' : 'Default Side Task',
          when: zh ? '所有委派的侧边任务（与主会话模型解耦）' : 'All delegated side tasks (decoupled from main session)',
          agentId,
          enabled: true
        }
      ]
    };
  }

  if (preset === 'plan_execute') {
    return {
      version: 1,
      enabled: true,
      preset: 'plan_execute',
      userOverrideFirst: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'execution',
      routes: [
        {
          id: 'planning',
          name: zh ? '规划与架构设计' : 'Planning & Architecture',
          when: zh
            ? '技术方案、架构改造、复杂根因分析、策略设计'
            : 'Design specs, RFCs, complex root-cause analysis, architecture changes',
          agentId,
          reasoningEffort: 'high',
          enabled: true
        },
        {
          id: 'execution',
          name: zh ? '执行与验证' : 'Execution & Verification',
          when: zh
            ? '常规代码实现、修 Bug、跑测试、CLI 运维、日志排查'
            : 'Routine implementation, bug fixes, tests, CLI operations, log investigation',
          agentId,
          reasoningEffort: 'medium',
          enabled: true
        }
      ]
    };
  }

  return {
    version: 1,
    enabled: true,
    preset: 'custom',
    userOverrideFirst: true,
    fallbackMode: 'default_route',
    defaultRouteId: 'execution',
    routes: [
      {
        id: 'planning',
        name: zh ? '规划与架构' : 'Planning & Architecture',
        when: zh
          ? '设计方案、架构拆分、复杂根因排查'
          : 'Design specs, architecture changes, complex root-cause analysis',
        agentId,
        reasoningEffort: 'high',
        enabled: true
      },
      {
        id: 'execution',
        name: zh ? '实现与修复' : 'Execution & Implementation',
        when: zh
          ? '功能开发、缺陷修复、构建与测试执行'
          : 'Feature implementation, bug fixes, build and test execution',
        agentId,
        reasoningEffort: 'medium',
        enabled: true
      },
      {
        id: 'review',
        name: zh ? '代码评审与验收' : 'Review & Verification',
        when: zh
          ? 'Code Review、回归验收、安全与边界检查'
          : 'Code review, regression checks, security and edge-case audits',
        agentId,
        reasoningEffort: 'medium',
        enabled: true
      },
      {
        id: 'research',
        name: zh ? '轻量调研与检索' : 'Quick Research',
        when: zh
          ? '只读代码检索、文档问答、信息汇总'
          : 'Read-only codebase Q&A, doc lookup, lightweight summarization',
        agentId,
        enabled: false
      }
    ]
  };
}
