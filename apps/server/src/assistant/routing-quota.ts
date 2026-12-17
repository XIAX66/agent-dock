import {
  getEnabledRoutes,
  ROUTING_QUOTA_DEFAULT_COOLDOWN_SECONDS,
  ROUTING_QUOTA_DEFAULT_COOLDOWN_THRESHOLD,
  ROUTING_QUOTA_DEFAULT_TTL_SECONDS,
  type AgentConfig,
  type AssistantRoutingPolicy,
  type RoutingCircuitBreakerStatus,
  type RoutingQuotaSnapshotSummary
} from '@agent-dock/agent-dock-shared';
import type { AgentUsage, AgentUsageWindow, UsageUnavailableCode, UsageWindowStatus } from '../agent-usage.js';
import { normalizeModelRef } from '../magpie-usage.js';

export const DEFAULT_ROUTING_QUOTA_TTL_MS = ROUTING_QUOTA_DEFAULT_TTL_SECONDS * 1_000;
export const DEFAULT_ROUTING_QUOTA_FETCH_TIMEOUT_MS = 5_000;
export const MAX_COOLDOWN_SECONDS = 3_600;

export interface RoutingTargetRef {
  agentId: string;
  model?: string;
  reasoningEffort?: string;
  routeId?: string;
}

export interface NormalizedQuotaWindow {
  label: string;
  key: string;
  remainingPercent: number;
  usedPercent: number;
  resetsAt?: number;
  status?: UsageWindowStatus;
}

export interface NormalizedQuotaSnapshot extends RoutingQuotaSnapshotSummary {
  windows: NormalizedQuotaWindow[];
  unavailableCode?: UsageUnavailableCode;
}

export interface QuotaOrRateLimitClassification {
  matched: boolean;
  kind?: 'rate_limit' | 'quota_exhausted';
  /** Safe enum-like code suitable for logs, task notes, and outward summaries (never raw upstream payloads). */
  code?: 'HTTP_429' | 'RATE_LIMITED' | 'QUOTA_EXHAUSTED' | 'RESOURCE_EXHAUSTED' | 'PROVIDER_NO_QUOTA';
  retryAfterSeconds?: number;
}

const HTTP_429_RE = /(?:\bhttp\s*429\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|\berror\s*429\b|\b429\s+too\s+many\s+requests\b|\btoo\s+many\s+requests\b|\[429\]|\(429\)|\bcode\s*[:=]\s*429\b)/i;
const RATE_LIMIT_RE = /(?:\brate[\s_-]?limit(?:ed|ing)?\b|\brat[e]?limit\b|\brequests?\s+per\s+(?:min(?:ute)?|sec(?:ond)?|hour|day)\b|\btokens?\s+per\s+(?:min(?:ute)?|sec(?:ond)?)\b|触发限流|请求过于频繁|接口限流|模型端点限流|上游限流)/i;
const PROVIDER_NO_QUOTA_RE = /\bprovider_no_quota\b/i;
const RESOURCE_EXHAUSTED_RE = /\bresource[\s_-]?exhausted\b/i;
const QUOTA_EXHAUSTED_RE = /(?:\bquota[\s_-]?(?:exceeded|exhausted|depleted)\b|\binsufficient[\s_-]?quota\b|\busage\s+limit\s+(?:reached|exceeded)\b|\bcredit\s+balance\s+is\s+too\s+low\b|\bout\s+of\s+credits\b|\bbilling\s+hard\s+limit\b|\bexceeded\s+your\s+current\s+quota\b|额度不足|额度耗尽|配额已用完|配额不足|余额不足)/i;
const RETRY_AFTER_SECONDS_RE = /retry[\s_-]?after\s*[:=]?\s*(\d{1,5})\s*(?:s|sec|secs|seconds|秒)?\b/i;
const RETRY_AFTER_MINUTES_RE = /retry[\s_-]?(?:after|in)\s*[:=]?\s*(\d{1,3})\s*(?:m|min|mins|minutes|分钟)\b/i;

/**
 * Classify whether an error string represents an upstream 429 rate-limit or quota-exhaustion failure.
 * Strict word/context boundaries prevent false positives on benign numbers (e.g. "port 4290", "line 429").
 */
export function classifyQuotaOrRateLimitError(message?: string): QuotaOrRateLimitClassification {
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) return { matched: false };

  let retryAfterSeconds: number | undefined;
  const minMatch = text.match(RETRY_AFTER_MINUTES_RE);
  if (minMatch?.[1]) {
    const parsed = Number(minMatch[1]) * 60;
    if (Number.isFinite(parsed) && parsed > 0) {
      retryAfterSeconds = Math.min(MAX_COOLDOWN_SECONDS, Math.max(5, Math.round(parsed)));
    }
  } else {
    const secMatch = text.match(RETRY_AFTER_SECONDS_RE);
    if (secMatch?.[1]) {
      const parsed = Number(secMatch[1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        retryAfterSeconds = Math.min(MAX_COOLDOWN_SECONDS, Math.max(5, Math.round(parsed)));
      }
    }
  }

  if (PROVIDER_NO_QUOTA_RE.test(text)) {
    return { matched: true, kind: 'quota_exhausted', code: 'PROVIDER_NO_QUOTA', ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
  }
  if (RESOURCE_EXHAUSTED_RE.test(text)) {
    return { matched: true, kind: 'quota_exhausted', code: 'RESOURCE_EXHAUSTED', ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
  }
  if (QUOTA_EXHAUSTED_RE.test(text)) {
    return { matched: true, kind: 'quota_exhausted', code: 'QUOTA_EXHAUSTED', ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
  }
  if (HTTP_429_RE.test(text)) {
    return { matched: true, kind: 'rate_limit', code: 'HTTP_429', ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
  }
  if (RATE_LIMIT_RE.test(text)) {
    return { matched: true, kind: 'rate_limit', code: 'RATE_LIMITED', ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
  }
  return { matched: false };
}

/** Normalize model ID for consistent cache & circuit-breaker keys (strips `[1m]` and `magpie/` prefix). */
export function normalizeRoutingModelKey(model?: string): string {
  const ref = normalizeModelRef(model);
  return ref.normalized?.toLowerCase() ?? '';
}

export function routingTargetKey(agentId: string, model?: string): string {
  const normAgent = agentId.trim().toLowerCase();
  const normModel = normalizeRoutingModelKey(model);
  return normModel ? `${normAgent}::${normModel}` : normAgent;
}

export function formatRoutingTargetLabel(target: { agentId: string; model?: string; routeId?: string }): string {
  const base = target.model ? `${target.agentId}/${target.model}` : target.agentId;
  return target.routeId ? `${target.routeId} (${base})` : base;
}

/** Canonicalize provider-specific window labels (e.g. "5 小时", "Gemini · 5 小时", "five_hour") into stable keys. */
export function canonicalQuotaWindowKey(label: string): string {
  const trimmed = label.trim().toLowerCase();
  if (/\b5\s*h\b|five[_\s-]?hour|5\s*小时/i.test(trimmed)) return '5h';
  if (/\b7\s*d\b|seven[_\s-]?day|weekly|7\s*天/i.test(trimmed)) return '7d';
  if (/\b24\s*h\b|\b1\s*d\b|daily|1\s*天|24\s*小时/i.test(trimmed)) return '1d';
  if (/\b30\s*d\b|monthly|30\s*天|月度|每月/i.test(trimmed)) return '30d';
  return trimmed;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.max(0, Math.min(100, value)) * 100) / 100;
}

function filterWindowsByModelFamily(windows: NormalizedQuotaWindow[], model?: string): NormalizedQuotaWindow[] {
  const normModel = normalizeRoutingModelKey(model);
  if (!normModel || windows.length <= 1) return windows;
  const hasGeminiGroup = windows.some(w => /^gemini\b/i.test(w.label));
  const hasClaudeGptGroup = windows.some(w => /claude\s*\/\s*gpt/i.test(w.label));
  if (!hasGeminiGroup && !hasClaudeGptGroup) return windows;

  if (/gemini/i.test(normModel) && hasGeminiGroup) {
    return windows.filter(w => /^gemini\b/i.test(w.label));
  }
  if (/(claude|sonnet|opus|haiku|gpt|codex|o[134])/i.test(normModel) && hasClaudeGptGroup) {
    return windows.filter(w => /claude\s*\/\s*gpt/i.test(w.label));
  }
  return windows;
}

function matchesWindowFilter(window: NormalizedQuotaWindow, filters: readonly string[]): boolean {
  for (const rawFilter of filters) {
    const normFilter = canonicalQuotaWindowKey(rawFilter);
    const rawLower = rawFilter.trim().toLowerCase();
    if (!rawLower) continue;
    if (window.key === normFilter) return true;
    const labelLower = window.label.toLowerCase();
    if (labelLower === rawLower || labelLower.includes(rawLower)) return true;
  }
  return false;
}

function detectRateLimitedFromUsage(usage: AgentUsage, windows: readonly AgentUsageWindow[]): boolean {
  if (usage.routeRateLimited) return true;
  if (windows.some(w => w.status === 'cooldown')) return true;
  if (usage.notices?.some(notice => /\b429\b|限流|rate[\s_-]?limit/i.test(notice))) return true;
  return false;
}

/**
 * Normalize an `AgentUsage` reading into a routing-ready `NormalizedQuotaSnapshot`.
 * - Expired snapshots (`nowMs - checkedAt > ttlMs`) degrade to `{ known: false, stale: true }` (neutral).
 * - Unavailable / error / proxy-no-quota readings degrade to `{ known: false }` (neutral, never 0%).
 * - Windows whose `resetsAt` is already in the past are ignored so exhausted history never blocks after reset.
 * - Across multiple matching windows (e.g. 5h + 7d), picks the bottleneck (minimum `remainingPercent`).
 */
export function normalizeAgentUsageToQuotaSnapshot(
  usage: AgentUsage | undefined,
  options: {
    model?: string;
    windows?: readonly string[];
    nowMs?: number;
    ttlMs?: number;
  } = {}
): NormalizedQuotaSnapshot {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_ROUTING_QUOTA_TTL_MS;

  if (!usage) {
    return { known: false, windows: [] };
  }

  const sampledAt = Number.isFinite(usage.checkedAt) ? usage.checkedAt : nowMs;
  const ageMs = Math.max(0, nowMs - sampledAt);
  const ageSeconds = Math.floor(ageMs / 1_000);
  const expired = ttlMs > 0 && ageMs > ttlMs;
  const stale = Boolean(usage.stale || expired);
  const rateLimitedRecently = detectRateLimitedFromUsage(usage, usage.windows ?? []);

  const baseMeta = {
    sampledAt,
    ageSeconds,
    ...(stale ? { stale: true } : {}),
    ...(rateLimitedRecently ? { rateLimitedRecently: true } : {}),
    ...(usage.source ? { source: usage.source } : {}),
    ...(usage.unavailableCode ? { unavailableCode: usage.unavailableCode } : {})
  };

  if (usage.status !== 'available' || expired) {
    return {
      known: false,
      ...baseMeta,
      windows: []
    };
  }

  const normalizedWindows: NormalizedQuotaWindow[] = [];
  for (const w of usage.windows ?? []) {
    if (!Number.isFinite(w.usedPercent)) continue;
    // Skip windows that have already reset in the past.
    if (w.resetsAt !== undefined && Number.isFinite(w.resetsAt) && w.resetsAt * 1_000 <= nowMs) {
      continue;
    }
    const usedPercent = clampPercent(w.usedPercent);
    const remainingPercent = w.status === 'exhausted'
      ? 0
      : clampPercent(100 - usedPercent);
    normalizedWindows.push({
      label: w.label,
      key: canonicalQuotaWindowKey(w.label),
      remainingPercent,
      usedPercent,
      ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
      ...(w.status ? { status: w.status } : {})
    });
  }

  if (!normalizedWindows.length) {
    return {
      known: false,
      ...baseMeta,
      windows: []
    };
  }

  let scoped = filterWindowsByModelFamily(normalizedWindows, options.model);
  if (options.windows?.length) {
    scoped = scoped.filter(window => matchesWindowFilter(window, options.windows!));
  }

  if (!scoped.length) {
    return {
      known: false,
      ...baseMeta,
      windows: normalizedWindows
    };
  }

  // Pick bottleneck window (minimum remainingPercent; tie-break by earliest resetsAt).
  let bottleneck = scoped[0]!;
  for (let i = 1; i < scoped.length; i += 1) {
    const candidate = scoped[i]!;
    if (candidate.remainingPercent < bottleneck.remainingPercent) {
      bottleneck = candidate;
    } else if (
      candidate.remainingPercent === bottleneck.remainingPercent
      && candidate.resetsAt !== undefined
      && (bottleneck.resetsAt === undefined || candidate.resetsAt < bottleneck.resetsAt)
    ) {
      bottleneck = candidate;
    }
  }

  return {
    known: true,
    remainingPercent: bottleneck.remainingPercent,
    window: bottleneck.label,
    ...(bottleneck.resetsAt !== undefined ? { resetsAt: bottleneck.resetsAt } : {}),
    ...baseMeta,
    windows: scoped
  };
}

export type RoutingQuotaUsageFetcher = (input: {
  agentId: string;
  model?: string;
  agentEnv?: Record<string, string>;
  refresh?: boolean;
}) => Promise<AgentUsage>;

interface RawQuotaCacheEntry {
  usage: AgentUsage;
  storedAt: number;
}

export interface RoutingQuotaSnapshotStoreOptions {
  ttlMs?: number;
  fetchTimeoutMs?: number;
  now?: () => number;
  fetchUsage?: RoutingQuotaUsageFetcher;
}

/**
 * In-memory short-TTL quota snapshot cache shared across routing policy inspection and dispatch.
 * - `getCachedSnapshot()` is strictly synchronous and never fires network/CLI calls.
 * - `refreshTarget()` / `refreshPolicyTargets()` deduplicate concurrent fetches and bound latency with a timeout.
 */
export class RoutingQuotaSnapshotStore {
  private readonly cache = new Map<string, RawQuotaCacheEntry>();
  private readonly inFlight = new Map<string, Promise<AgentUsage | undefined>>();
  private readonly ttlMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly now: () => number;
  private readonly fetchUsage?: RoutingQuotaUsageFetcher;

  constructor(options: RoutingQuotaSnapshotStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_ROUTING_QUOTA_TTL_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_ROUTING_QUOTA_FETCH_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.fetchUsage = options.fetchUsage;
  }

  get defaultTtlMs(): number {
    return this.ttlMs;
  }

  /** Record a freshly fetched `AgentUsage` payload into the routing cache (also called by `/api/usage/quotas`). */
  ingestUsage(agentId: string, model: string | undefined, usage: AgentUsage): void {
    const exactKey = routingTargetKey(agentId, model);
    const entry: RawQuotaCacheEntry = { usage, storedAt: this.now() };
    this.cache.set(exactKey, entry);
    // Also update agent-level key if no model was provided, or if agent-level cache has no fresher entry.
    const agentKey = routingTargetKey(agentId);
    if (exactKey !== agentKey) {
      const existingAgent = this.cache.get(agentKey);
      if (!existingAgent || existingAgent.usage.checkedAt <= usage.checkedAt) {
        this.cache.set(agentKey, entry);
      }
    }
  }

  /** Strictly synchronous cache read — NEVER performs I/O or network calls on the dispatch hot path. */
  getCachedSnapshot(
    agentId: string,
    model?: string,
    options: { windows?: readonly string[]; ttlMs?: number } = {}
  ): NormalizedQuotaSnapshot {
    const exactKey = routingTargetKey(agentId, model);
    const agentKey = routingTargetKey(agentId);
    const entry = this.cache.get(exactKey) ?? (exactKey !== agentKey ? this.cache.get(agentKey) : undefined);
    return normalizeAgentUsageToQuotaSnapshot(entry?.usage, {
      model,
      windows: options.windows,
      nowMs: this.now(),
      ttlMs: options.ttlMs ?? this.ttlMs
    });
  }

  hasFreshCache(agentId: string, model?: string): boolean {
    const exactKey = routingTargetKey(agentId, model);
    const agentKey = routingTargetKey(agentId);
    const entry = this.cache.get(exactKey) ?? (exactKey !== agentKey ? this.cache.get(agentKey) : undefined);
    if (!entry) return false;
    const age = this.now() - entry.usage.checkedAt;
    return age >= 0 && age <= this.ttlMs;
  }

  async refreshTarget(
    target: { agentId: string; model?: string; agentEnv?: Record<string, string> },
    options: { force?: boolean; timeoutMs?: number } = {}
  ): Promise<AgentUsage | undefined> {
    if (!this.fetchUsage) return undefined;
    const key = routingTargetKey(target.agentId, target.model);
    if (!options.force && this.hasFreshCache(target.agentId, target.model)) {
      return this.cache.get(key)?.usage;
    }
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const timeoutMs = options.timeoutMs ?? this.fetchTimeoutMs;
    const task = (async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeoutPromise = new Promise<undefined>(resolve => {
          timer = setTimeout(() => resolve(undefined), timeoutMs);
          timer.unref?.();
        });
        const result = await Promise.race([
          this.fetchUsage!({
            agentId: target.agentId,
            ...(target.model ? { model: target.model } : {}),
            ...(target.agentEnv ? { agentEnv: target.agentEnv } : {}),
            refresh: options.force
          }).catch(() => undefined),
          timeoutPromise
        ]);
        if (result) {
          this.ingestUsage(target.agentId, target.model, result);
        }
        return result;
      } finally {
        if (timer) clearTimeout(timer);
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, task);
    return task;
  }

  /** Asynchronously refresh deduplicated quota targets referenced by a routing policy. Never throws. */
  async refreshPolicyTargets(
    policy: AssistantRoutingPolicy,
    agents?: readonly AgentConfig[],
    options: { force?: boolean; timeoutMs?: number } = {}
  ): Promise<void> {
    if (!this.fetchUsage) return;
    const agentMap = new Map((agents ?? []).map(agent => [agent.id, agent]));
    const targets = new Map<string, { agentId: string; model?: string; agentEnv?: Record<string, string> }>();

    const addTarget = (agentId: string, model?: string) => {
      const trimmedAgent = agentId.trim();
      if (!trimmedAgent) return;
      const agent = agentMap.get(trimmedAgent);
      if (agent?.disabled) return;
      const effectiveModel = model?.trim() || agent?.model?.trim() || undefined;
      const key = routingTargetKey(trimmedAgent, effectiveModel);
      if (!targets.has(key)) {
        targets.set(key, {
          agentId: trimmedAgent,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(agent?.env ? { agentEnv: agent.env } : {})
        });
      }
    };

    const routesToInspect = policy.enabled ? getEnabledRoutes(policy) : policy.routes;
    for (const route of routesToInspect) {
      addTarget(route.agentId, route.model);
      for (const entry of route.fallbackChain ?? []) {
        if (typeof entry !== 'string') {
          addTarget(entry.agentId, entry.model);
        }
      }
    }

    await Promise.allSettled(
      [...targets.values()].map(target => this.refreshTarget(target, options))
    );
  }

  clear(): void {
    this.cache.clear();
    this.inFlight.clear();
  }
}

interface CircuitBreakerEntry {
  key: string;
  agentId: string;
  model?: string;
  consecutiveFailures: number;
  lastFailedAt?: number;
  cooldownUntil?: number;
  lastErrorCode?: string;
  lastThreshold: number;
}

export interface RoutingCircuitBreakerOptions {
  now?: () => number;
}

/**
 * Lightweight in-memory circuit breaker for passive 429 / quota-exhausted protection (single local daemon scope).
 * - Counts consecutive 429/quota errors within a rolling window per `(agentId, model?)`.
 * - Opens cooldown once `consecutiveFailures >= cooldownThreshold`.
 * - Automatically closes (recovers) once `now >= cooldownUntil` or on `recordSuccess`.
 */
export class RoutingCircuitBreaker {
  private readonly entries = new Map<string, CircuitBreakerEntry>();
  private readonly now: () => number;

  constructor(options: RoutingCircuitBreakerOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  private toStatus(entry: CircuitBreakerEntry | undefined, agentId: string, model: string | undefined, threshold: number): RoutingCircuitBreakerStatus {
    const key = routingTargetKey(agentId, model);
    const currentMs = this.now();
    if (!entry) {
      return {
        key,
        agentId,
        ...(model ? { model } : {}),
        state: 'closed',
        consecutiveFailures: 0,
        cooldownThreshold: threshold
      };
    }
    if (entry.cooldownUntil !== undefined && currentMs >= entry.cooldownUntil) {
      // Cooldown expired -> automatic recovery to closed state with fresh failure counter.
      entry.cooldownUntil = undefined;
      entry.consecutiveFailures = 0;
    }
    const isOpen = entry.cooldownUntil !== undefined && currentMs < entry.cooldownUntil;
    const remainingCooldownSeconds = isOpen
      ? Math.max(1, Math.ceil((entry.cooldownUntil! - currentMs) / 1_000))
      : undefined;
    return {
      key: entry.key,
      agentId: entry.agentId,
      ...(entry.model ? { model: entry.model } : {}),
      state: isOpen ? 'open' : 'closed',
      consecutiveFailures: entry.consecutiveFailures,
      cooldownThreshold: threshold,
      ...(isOpen ? { cooldownUntil: entry.cooldownUntil, remainingCooldownSeconds } : {}),
      ...(entry.lastFailedAt !== undefined ? { lastFailedAt: entry.lastFailedAt } : {}),
      ...(entry.lastErrorCode ? { lastErrorCode: entry.lastErrorCode } : {})
    };
  }

  recordRateLimitFailure(
    target: { agentId: string; model?: string },
    options: {
      errorCode?: string;
      retryAfterSeconds?: number;
      cooldownSeconds?: number;
      cooldownThreshold?: number;
      failureWindowMs?: number;
    } = {}
  ): { status: RoutingCircuitBreakerStatus; trippedNow: boolean } {
    const agentId = target.agentId.trim();
    const model = target.model?.trim() || undefined;
    const key = routingTargetKey(agentId, model);
    const currentMs = this.now();
    const cooldownSeconds = Math.min(
      MAX_COOLDOWN_SECONDS,
      Math.max(5, Math.round(options.cooldownSeconds ?? ROUTING_QUOTA_DEFAULT_COOLDOWN_SECONDS))
    );
    const threshold = Math.min(5, Math.max(1, Math.round(options.cooldownThreshold ?? ROUTING_QUOTA_DEFAULT_COOLDOWN_THRESHOLD)));
    const failureWindowMs = options.failureWindowMs ?? Math.max(cooldownSeconds * 2, 600) * 1_000;

    let entry = this.entries.get(key);
    const wasOpen = Boolean(entry?.cooldownUntil && currentMs < entry.cooldownUntil);

    if (!entry) {
      entry = {
        key,
        agentId,
        ...(model ? { model } : {}),
        consecutiveFailures: 0,
        lastThreshold: threshold
      };
      this.entries.set(key, entry);
    } else if (entry.cooldownUntil !== undefined && currentMs >= entry.cooldownUntil) {
      entry.cooldownUntil = undefined;
      entry.consecutiveFailures = 0;
    } else if (entry.lastFailedAt !== undefined && currentMs - entry.lastFailedAt > failureWindowMs) {
      entry.consecutiveFailures = 0;
    }

    entry.consecutiveFailures += 1;
    entry.lastFailedAt = currentMs;
    entry.lastThreshold = threshold;
    if (options.errorCode) entry.lastErrorCode = options.errorCode;

    let trippedNow = false;
    if (entry.consecutiveFailures >= threshold) {
      const effectiveSeconds = Math.min(
        MAX_COOLDOWN_SECONDS,
        Math.max(cooldownSeconds, options.retryAfterSeconds ?? 0)
      );
      entry.cooldownUntil = currentMs + effectiveSeconds * 1_000;
      trippedNow = !wasOpen;
    }

    return {
      status: this.toStatus(entry, agentId, model, threshold),
      trippedNow
    };
  }

  recordSuccess(target: { agentId: string; model?: string }): void {
    const key = routingTargetKey(target.agentId, target.model);
    const entry = this.entries.get(key);
    if (entry) {
      entry.consecutiveFailures = 0;
      entry.cooldownUntil = undefined;
    }
    const agentKey = routingTargetKey(target.agentId);
    if (agentKey !== key) {
      const agentEntry = this.entries.get(agentKey);
      if (agentEntry) {
        agentEntry.consecutiveFailures = 0;
        agentEntry.cooldownUntil = undefined;
      }
    }
  }

  getStatus(
    target: { agentId: string; model?: string },
    cooldownThreshold = ROUTING_QUOTA_DEFAULT_COOLDOWN_THRESHOLD
  ): RoutingCircuitBreakerStatus {
    const agentId = target.agentId.trim();
    const model = target.model?.trim() || undefined;
    const exactKey = routingTargetKey(agentId, model);
    const exactStatus = this.toStatus(this.entries.get(exactKey), agentId, model, cooldownThreshold);
    if (exactStatus.state === 'open') return exactStatus;

    // If an agent-wide breaker (no model) is currently open, respect it too.
    const agentKey = routingTargetKey(agentId);
    if (agentKey !== exactKey) {
      const agentEntry = this.entries.get(agentKey);
      if (agentEntry) {
        const agentStatus = this.toStatus(agentEntry, agentId, undefined, cooldownThreshold);
        if (agentStatus.state === 'open') return agentStatus;
      }
    }
    return exactStatus;
  }

  isInCooldown(target: { agentId: string; model?: string }): boolean {
    return this.getStatus(target).state === 'open';
  }

  listActiveBreakers(): RoutingCircuitBreakerStatus[] {
    const active: RoutingCircuitBreakerStatus[] = [];
    for (const entry of this.entries.values()) {
      const status = this.toStatus(entry, entry.agentId, entry.model, entry.lastThreshold);
      if (status.state === 'open') {
        active.push(status);
      }
    }
    active.sort((a, b) => (a.cooldownUntil ?? 0) - (b.cooldownUntil ?? 0));
    return active;
  }

  reset(filter?: { agentId?: string; model?: string }): number {
    if (!filter?.agentId?.trim() && !filter?.model?.trim()) {
      const count = this.entries.size;
      this.entries.clear();
      return count;
    }
    const filterAgent = filter.agentId?.trim().toLowerCase();
    const filterModel = filter.model?.trim() ? normalizeRoutingModelKey(filter.model) : undefined;
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      const agentMatch = !filterAgent || entry.agentId.trim().toLowerCase() === filterAgent;
      const modelMatch = !filterModel || normalizeRoutingModelKey(entry.model) === filterModel;
      if (agentMatch && modelMatch) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}
