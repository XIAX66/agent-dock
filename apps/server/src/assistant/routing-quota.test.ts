import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  assistantRoutingPolicyInputSchema,
  DEFAULT_ROUTING_POLICY,
  now,
  parseStoredRoutingPolicy,
  renderRoutingPolicyPrompt,
  type AgentConfig,
  type AgentEvent,
  type AssistantRoutingPolicy,
  type RepositoryBundle,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import type { AgentUsage } from '../agent-usage.js';
import { createCliProgram } from '../cli-program.js';
import { resetMagpieUsageCacheForTests, resolveAgentUsage, type FetchLike } from '../magpie-usage.js';
import {
  LarkMessageCoordinator,
  type LarkWatchRoutingHooks
} from '../lark/listener.js';
import type { StoredLarkConfig } from '../lark/config.js';
import {
  buildTemplateWatchDraft,
  generateWatchRuleDraft,
  LarkWatchService,
  suggestCrossAgentFallback,
  watchRuleSpecSchema
} from '../lark/watch/index.js';
import { formatRoutingPolicyState } from './cli.js';
import {
  inspectRoutingPolicyWarnings,
  inspectRoutingRouteStatuses,
  resolveRoutedTaskConfig
} from './routing-policy.js';
import {
  classifyQuotaOrRateLimitError,
  normalizeAgentUsageToQuotaSnapshot,
  RoutingCircuitBreaker,
  RoutingQuotaSnapshotStore
} from './routing-quota.js';
import { registerAssistantRoutes } from './routes.js';
import { AssistantService } from './service.js';

const repositories: RepositoryBundle[] = [];
const services: AssistantService[] = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()));
  for (const repos of repositories.splice(0)) repos.close();
  resetMagpieUsageCacheForTests();
});

function makeAgent(id: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id,
    name: id.charAt(0).toUpperCase() + id.slice(1),
    command: id,
    args: [],
    protocol: 'acp',
    env: {},
    permissionMode: 'full-trust',
    timeout: 600,
    ...overrides
  };
}

function makeAvailableUsage(
  windows: AgentUsage['windows'],
  overrides: Partial<AgentUsage> = {}
): AgentUsage {
  return {
    status: 'available',
    windows,
    source: 'official',
    checkedAt: Date.now(),
    ...overrides
  };
}

function makeUnavailableUsage(overrides: Partial<AgentUsage> = {}): AgentUsage {
  return {
    status: 'unavailable',
    windows: [],
    unavailableCode: 'provider_no_quota',
    reason: '当前代理暂不提供额度查询',
    checkedAt: Date.now(),
    ...overrides
  };
}

function createAssistantHarness(options: {
  agents?: AgentConfig[];
  nowMs?: () => number;
  fetchAgentUsage?: (input: { agentId: string; model?: string; agentEnv?: Record<string, string>; refresh?: boolean }) => Promise<AgentUsage>;
  onStart?: (input: { agentId: string; model?: string; reasoningEffort?: string; source?: string }) => Promise<Session | undefined> | Session | undefined;
  onDispatch?: (sessionId: string, prompt: string) => Promise<TaskRecord | undefined> | TaskRecord | undefined;
} = {}) {
  const repos = createRepositories(':memory:');
  repositories.push(repos);

  const agentsList: AgentConfig[] = options.agents ?? [
    makeAgent('claude', { name: 'Claude Code', model: 'claude-sonnet-4' }),
    makeAgent('codex', { name: 'Codex', model: 'gpt-5-codex' }),
    makeAgent('gemini', { name: 'Gemini', model: 'gemini-2.5-flash' })
  ];

  const warnings: string[] = [];
  let sessionCounter = 0;
  let taskCounter = 0;
  const tasksBySession = new Map<string, TaskRecord[]>();
  const statusHandlers = new Set<(event: { sessionId: string; state: Session['state']; error?: string }) => void>();

  const clock = options.nowMs ?? Date.now;
  const quotaSnapshotStore = new RoutingQuotaSnapshotStore({
    now: clock,
    ...(options.fetchAgentUsage ? { fetchUsage: options.fetchAgentUsage } : {})
  });
  const circuitBreaker = new RoutingCircuitBreaker({ now: clock });

  const runtime = {
    onStatus: (handler: (event: { sessionId: string; state: Session['state']; error?: string }) => void) => {
      statusHandlers.add(handler);
      return () => { statusHandlers.delete(handler); };
    },
    onActivity: () => () => undefined,
    onTurnEvent: () => () => undefined,
    listSessions: vi.fn(async () => repos.sessions.list()),
    listAgents: vi.fn(async (includeDisabled = false) =>
      includeDisabled ? [...agentsList] : agentsList.filter(item => !item.disabled)
    ),
    start: vi.fn(async (input: {
      agentId: string;
      cwd?: string;
      model?: string;
      reasoningEffort?: string;
      source?: string;
      sourceId?: string;
      systemPrompt?: string;
    }) => {
      if (options.onStart) {
        const custom = await options.onStart(input);
        if (custom) {
          await repos.sessions.save(custom);
          return custom;
        }
      }
      sessionCounter += 1;
      const session: Session = {
        id: `${input.source === 'assistant-main' ? 'ses_main' : 'ses_side'}_${sessionCounter}`,
        agentId: input.agentId,
        state: 'idle',
        cwd: input.cwd ?? '/tmp',
        ...(input.model ? { model: input.model } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        runId: `run_${sessionCounter}`,
        ...(input.source ? { source: input.source } : {}),
        ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
        createdAt: now(),
        updatedAt: now()
      } as Session;
      await repos.sessions.save(session);
      return session;
    }),
    dispatch: vi.fn(async (id: string, prompt: string, _mode = 'queue', agentPrompt = prompt, _risk?: unknown, origin?: string) => {
      if (options.onDispatch) {
        const custom = await options.onDispatch(id, prompt);
        if (custom) {
          const list = tasksBySession.get(id) ?? [];
          list.push(custom);
          tasksBySession.set(id, list);
          return custom;
        }
      }
      taskCounter += 1;
      const record: TaskRecord = {
        id: `rt_${taskCounter}`,
        sessionId: id,
        prompt,
        sentPrompt: agentPrompt,
        status: 'queued',
        ...(origin ? { origin } : {}),
        createdAt: now(),
        updatedAt: now()
      };
      const list = tasksBySession.get(id) ?? [];
      list.push(record);
      tasksBySession.set(id, list);
      return record;
    }),
    getTasks: vi.fn(async (id: string) => [...(tasksBySession.get(id) ?? [])]),
    stop: vi.fn(async () => undefined)
  };

  const service = new AssistantService({
    databaseUrl: ':memory:',
    runtime: runtime as never,
    repos,
    log: { info: () => undefined, warn: msg => warnings.push(msg) },
    quotaSnapshotStore,
    circuitBreaker
  });
  services.push(service);

  return {
    repos,
    runtime,
    service,
    warnings,
    quotaSnapshotStore,
    circuitBreaker,
    async seedMain(overrides: Partial<Session> = {}) {
      const session: Session = {
        id: overrides.id ?? 'ses_main_1',
        agentId: overrides.agentId ?? 'claude',
        state: 'idle',
        cwd: overrides.cwd ?? '/tmp',
        model: overrides.model ?? 'claude-sonnet-4',
        reasoningEffort: overrides.reasoningEffort ?? 'medium',
        runId: 'run_main',
        source: 'assistant-main',
        createdAt: now(),
        updatedAt: now(),
        ...overrides
      };
      await repos.sessions.save(session);
      await service.setMainSession(session.id);
      return session;
    }
  };
}

describe('Issue #126: Quota snapshot normalization, cache, and 429 error classification', () => {
  it('normalizes multi-window quota bottlenecks, model-family filtering, past resets, unavailable neutral, and TTL expiry', () => {
    const baseMs = Date.parse('2026-12-17T10:00:00.000Z');
    const futureReset = Math.floor((baseMs + 3_600_000) / 1_000);
    const pastReset = Math.floor((baseMs - 60_000) / 1_000);

    // Claude 5h + 7d bottleneck picks min remainingPercent (12%)
    const claudeUsage = makeAvailableUsage([
      { label: '5 小时', usedPercent: 88, resetsAt: futureReset },
      { label: '7 天', usedPercent: 30, resetsAt: futureReset + 86_400 }
    ], { checkedAt: baseMs - 5_000 });
    const full = normalizeAgentUsageToQuotaSnapshot(claudeUsage, { nowMs: baseMs, ttlMs: 45_000 });
    expect(full.known).toBe(true);
    expect(full.remainingPercent).toBe(12);
    expect(full.window).toBe('5 小时');
    expect(full.resetsAt).toBe(futureReset);
    expect(full.ageSeconds).toBe(5);
    expect(full.stale).toBeUndefined();

    // Window filter narrows to 7d only -> 70% remaining
    const only7d = normalizeAgentUsageToQuotaSnapshot(claudeUsage, {
      windows: ['7d'],
      nowMs: baseMs,
      ttlMs: 45_000
    });
    expect(only7d.known).toBe(true);
    expect(only7d.remainingPercent).toBe(70);
    expect(only7d.window).toBe('7 天');

    // Antigravity model-family filtering separates Gemini vs Claude/GPT pools
    const agyUsage = makeAvailableUsage([
      { label: 'Gemini · 5 小时', usedPercent: 10, resetsAt: futureReset },
      { label: 'Claude/GPT · 5 小时', usedPercent: 92, resetsAt: futureReset }
    ], { checkedAt: baseMs });
    const agyGemini = normalizeAgentUsageToQuotaSnapshot(agyUsage, { model: 'gemini-2.5-pro', nowMs: baseMs });
    const agyClaude = normalizeAgentUsageToQuotaSnapshot(agyUsage, { model: 'claude-opus-4', nowMs: baseMs });
    expect(agyGemini.remainingPercent).toBe(90);
    expect(agyClaude.remainingPercent).toBe(8);

    // Window whose resetsAt already passed is ignored (never keeps blocking after reset)
    const resetUsage = makeAvailableUsage([
      { label: '5 小时', usedPercent: 100, status: 'exhausted', resetsAt: pastReset },
      { label: '7 天', usedPercent: 25, resetsAt: futureReset }
    ], { checkedAt: baseMs });
    const afterReset = normalizeAgentUsageToQuotaSnapshot(resetUsage, { nowMs: baseMs });
    expect(afterReset.known).toBe(true);
    expect(afterReset.remainingPercent).toBe(75);
    expect(afterReset.window).toBe('7 天');

    // Unavailable / proxy-no-quota degrades to known=false (neutral, NOT 0%)
    const proxyNoQuota = normalizeAgentUsageToQuotaSnapshot(makeUnavailableUsage({ checkedAt: baseMs }), { nowMs: baseMs });
    expect(proxyNoQuota.known).toBe(false);
    expect(proxyNoQuota.remainingPercent).toBeUndefined();
    expect(proxyNoQuota.unavailableCode).toBe('provider_no_quota');

    // TTL expiry degrades to known=false + stale=true (neutral)
    const expired = normalizeAgentUsageToQuotaSnapshot(claudeUsage, { nowMs: baseMs + 60_000, ttlMs: 45_000 });
    expect(expired.known).toBe(false);
    expect(expired.stale).toBe(true);
    expect(expired.remainingPercent).toBeUndefined();
  });

  it('deduplicates concurrent refreshes (single-flight), enforces fetch timeout, and keeps getCachedSnapshot strictly synchronous', async () => {
    let fetchCount = 0;
    let resolveSlow!: (usage: AgentUsage) => void;
    const store = new RoutingQuotaSnapshotStore({
      ttlMs: 45_000,
      fetchTimeoutMs: 40,
      fetchUsage: async input => {
        fetchCount += 1;
        if (input.agentId === 'slow') {
          return await new Promise<AgentUsage>(resolve => { resolveSlow = resolve; });
        }
        return await new Promise<AgentUsage>(resolve => {
          setTimeout(() => resolve(makeAvailableUsage([{ label: '5h', usedPercent: 20 }])), 15);
        });
      }
    });

    // Synchronous cache lookup NEVER invokes fetchUsage
    expect(store.getCachedSnapshot('claude', 'claude-sonnet-4').known).toBe(false);
    expect(fetchCount).toBe(0);

    // Concurrent calls for the same target share one single-flight request
    const [a, b, c] = await Promise.all([
      store.refreshTarget({ agentId: 'claude', model: 'claude-sonnet-4' }),
      store.refreshTarget({ agentId: 'claude', model: 'claude-sonnet-4' }),
      store.refreshTarget({ agentId: 'claude', model: 'claude-sonnet-4' })
    ]);
    expect(fetchCount).toBe(1);
    expect(a?.status).toBe('available');
    expect(b?.status).toBe('available');
    expect(c?.status).toBe('available');
    expect(store.getCachedSnapshot('claude', 'claude-sonnet-4').remainingPercent).toBe(80);

    // Slow upstream bounds latency cleanly via timeout without throwing
    const timedOut = await store.refreshTarget({ agentId: 'slow' }, { timeoutMs: 25 });
    expect(timedOut).toBeUndefined();
    expect(store.getCachedSnapshot('slow').known).toBe(false);
    resolveSlow?.(makeUnavailableUsage());
  });

  it('accurately classifies 429 / rate-limit / quota-exhausted signals and avoids false positives', () => {
    expect(classifyQuotaOrRateLimitError('HTTP 429 Too Many Requests; Retry-After: 90')).toEqual({
      matched: true,
      kind: 'rate_limit',
      code: 'HTTP_429',
      retryAfterSeconds: 90
    });
    expect(classifyQuotaOrRateLimitError('upstream returned status code: 429, retry after 3 minutes')).toEqual({
      matched: true,
      kind: 'rate_limit',
      code: 'HTTP_429',
      retryAfterSeconds: 180
    });
    expect(classifyQuotaOrRateLimitError('Rate limit exceeded for requests per minute')).toMatchObject({
      matched: true,
      kind: 'rate_limit',
      code: 'RATE_LIMITED'
    });
    expect(classifyQuotaOrRateLimitError('Error: RESOURCE_EXHAUSTED on model')).toMatchObject({
      matched: true,
      kind: 'quota_exhausted',
      code: 'RESOURCE_EXHAUSTED'
    });
    expect(classifyQuotaOrRateLimitError('provider_no_quota: upstream exhausted')).toMatchObject({
      matched: true,
      kind: 'quota_exhausted',
      code: 'PROVIDER_NO_QUOTA'
    });
    expect(classifyQuotaOrRateLimitError('请求失败：当前账号额度耗尽，请切换模型')).toMatchObject({
      matched: true,
      kind: 'quota_exhausted',
      code: 'QUOTA_EXHAUSTED'
    });
    expect(classifyQuotaOrRateLimitError('网关返回触发限流，请稍后再试')).toMatchObject({
      matched: true,
      kind: 'rate_limit',
      code: 'RATE_LIMITED'
    });

    // Negative / non-rate-limit cases must never trigger false positives
    expect(classifyQuotaOrRateLimitError('Server listening on port 4290')).toEqual({ matched: false });
    expect(classifyQuotaOrRateLimitError('TypeError at src/app.ts line 429')).toEqual({ matched: false });
    expect(classifyQuotaOrRateLimitError('SyntaxError: Unexpected token')).toEqual({ matched: false });
    expect(classifyQuotaOrRateLimitError('')).toEqual({ matched: false });
  });
});

describe('Issue #126: Schema validation, backward compatibility, and quota-aware route selection', () => {
  const agents = [
    makeAgent('claude', { name: 'Claude Code', model: 'claude-opus-4' }),
    makeAgent('codex', { name: 'Codex', model: 'gpt-5-codex' }),
    makeAgent('gemini', { name: 'Gemini', model: 'gemini-2.5-flash' })
  ];
  const mainSession: Session = {
    id: 'ses_main',
    agentId: 'claude',
    state: 'idle',
    cwd: '/repo',
    model: 'claude-sonnet-4',
    reasoningEffort: 'medium',
    runId: 'run_main',
    createdAt: now(),
    updatedAt: now()
  };

  it('rejects self-reference, unknown route refs, and cycles in fallbackChain while normalizing effort alias and preserving legacy compatibility', () => {
    const legacy = parseStoredRoutingPolicy(JSON.stringify({
      version: 1,
      enabled: true,
      preset: 'plan_execute',
      userOverrideFirst: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'execution',
      routes: [
        { id: 'planning', name: 'Planning', when: 'Design', agentId: 'claude', model: 'claude-opus-4', enabled: true },
        { id: 'execution', name: 'Execution', when: 'Code', agentId: 'codex', model: 'gpt-5-codex', enabled: true }
      ]
    }));
    expect(legacy.configured).toBe(true);
    expect(legacy.policy.quotaPolicy).toBeUndefined();
    expect(renderRoutingPolicyPrompt(legacy.policy)).toContain('<agentdock-routing-policy>');
    expect(parseStoredRoutingPolicy(undefined).policy).toEqual(DEFAULT_ROUTING_POLICY);

    // Self-reference rejected
    const selfRef = assistantRoutingPolicyInputSchema.safeParse({
      enabled: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'a',
      routes: [
        { id: 'a', name: 'A', when: 'work', agentId: 'claude', enabled: true, fallbackChain: ['a'] }
      ]
    });
    expect(selfRef.success).toBe(false);

    // Cycle a -> b -> a rejected
    const cycle = assistantRoutingPolicyInputSchema.safeParse({
      enabled: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'a',
      routes: [
        { id: 'a', name: 'A', when: 'w1', agentId: 'claude', enabled: true, fallbackChain: ['b'] },
        { id: 'b', name: 'B', when: 'w2', agentId: 'codex', enabled: true, fallbackChain: ['a'] }
      ]
    });
    expect(cycle.success).toBe(false);

    // Unknown route ref rejected
    const unknownRef = assistantRoutingPolicyInputSchema.safeParse({
      enabled: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'a',
      routes: [
        { id: 'a', name: 'A', when: 'w1', agentId: 'claude', enabled: true, fallbackChain: ['missing'] }
      ]
    });
    expect(unknownRef.success).toBe(false);

    // Valid effort alias normalizes cleanly to reasoningEffort
    const valid = assistantRoutingPolicyInputSchema.safeParse({
      enabled: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'a',
      quotaPolicy: { enabled: true, strategy: 'threshold_backup', minRemainingPercent: 25 },
      routes: [
        {
          id: 'a',
          name: 'A',
          when: 'w1',
          agentId: 'claude',
          model: 'claude-opus-4',
          enabled: true,
          fallbackChain: [{ agentId: 'codex', model: 'gpt-5-codex', effort: 'high' }]
        }
      ]
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.routes[0]?.fallbackChain?.[0]).toEqual({
        agentId: 'codex',
        model: 'gpt-5-codex',
        reasoningEffort: 'high'
      });
    }
  });

  it('respects quotaPolicy.enabled=false parity, threshold_backup, least_remaining, unknown-neutral, and explicit override precedence', () => {
    let clockMs = Date.parse('2026-12-17T10:00:00.000Z');
    const store = new RoutingQuotaSnapshotStore({ now: () => clockMs });
    const breaker = new RoutingCircuitBreaker({ now: () => clockMs });
    const quotaContext = {
      getQuotaSnapshot: (agentId: string, model?: string, opts?: { windows?: readonly string[] }) =>
        store.getCachedSnapshot(agentId, model, opts),
      circuitBreaker: breaker
    };

    // Seed: claude remaining 8% (low), codex remaining 45%, gemini remaining 82%
    store.ingestUsage('claude', 'claude-opus-4', makeAvailableUsage([{ label: '5h', usedPercent: 92 }], { checkedAt: clockMs }));
    store.ingestUsage('codex', 'gpt-5-codex', makeAvailableUsage([{ label: '5h', usedPercent: 55 }], { checkedAt: clockMs }));
    store.ingestUsage('gemini', 'gemini-2.5-flash', makeAvailableUsage([{ label: '5h', usedPercent: 18 }], { checkedAt: clockMs }));

    const basePolicy: AssistantRoutingPolicy = {
      version: 1,
      enabled: true,
      preset: 'custom',
      userOverrideFirst: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'planning',
      routes: [
        {
          id: 'planning',
          name: 'Planning',
          when: 'Design',
          agentId: 'claude',
          model: 'claude-opus-4',
          enabled: true,
          fallbackChain: ['execution', { agentId: 'gemini', model: 'gemini-2.5-flash' }]
        },
        {
          id: 'execution',
          name: 'Execution',
          when: 'Code',
          agentId: 'codex',
          model: 'gpt-5-codex',
          enabled: true
        }
      ]
    };

    // 1. quotaPolicy disabled -> primary claude stays selected (100% legacy behavior)
    const disabledRes = resolveRoutedTaskConfig({
      policy: basePolicy,
      main: mainSession,
      defaultAgentId: 'claude',
      input: { profileId: 'planning' },
      agents,
      quotaContext
    });
    expect(disabledRes.agentId).toBe('claude');
    expect(disabledRes.model).toBe('claude-opus-4');

    // 2. threshold_backup enabled -> switches from low-quota claude (8% < 20%) to first healthy standby (execution/codex)
    const thresholdPolicy: AssistantRoutingPolicy = {
      ...basePolicy,
      quotaPolicy: { enabled: true, strategy: 'threshold_backup', minRemainingPercent: 20 }
    };
    const thresholdRes = resolveRoutedTaskConfig({
      policy: thresholdPolicy,
      main: mainSession,
      defaultAgentId: 'claude',
      input: { profileId: 'planning' },
      agents,
      quotaContext
    });
    expect(thresholdRes.agentId).toBe('codex');
    expect(thresholdRes.model).toBe('gpt-5-codex');
    expect(thresholdRes.routeId).toBe('execution');
    expect(thresholdRes.routingDecision?.switched).toBe(true);
    expect(thresholdRes.routingDecision?.mode).toBe('quota_threshold');
    // Privacy boundary: taskNote must NEVER leak exact quota percentages (like 8% / 45%)
    expect(thresholdRes.routingDecision?.taskNote).toContain('额度紧张');
    expect(thresholdRes.routingDecision?.taskNote).not.toMatch(/\d+%/);

    // 3. least_remaining -> picks gemini (82%) over codex (45%)
    const leastPolicy: AssistantRoutingPolicy = {
      ...basePolicy,
      quotaPolicy: { enabled: true, strategy: 'least_remaining', minRemainingPercent: 20 }
    };
    const leastRes = resolveRoutedTaskConfig({
      policy: leastPolicy,
      main: mainSession,
      defaultAgentId: 'claude',
      input: { profileId: 'planning' },
      agents,
      quotaContext
    });
    expect(leastRes.agentId).toBe('gemini');
    expect(leastRes.model).toBe('gemini-2.5-flash');
    expect(leastRes.routingDecision?.mode).toBe('quota_least_remaining');

    // 4. Unknown quota is strictly neutral:
    // - unknown standby beats low-quota primary
    store.ingestUsage('codex', 'gpt-5-codex', makeUnavailableUsage({ checkedAt: clockMs }));
    const unknownStandbyRes = resolveRoutedTaskConfig({
      policy: thresholdPolicy,
      main: mainSession,
      defaultAgentId: 'claude',
      input: { profileId: 'planning' },
      agents,
      quotaContext
    });
    expect(unknownStandbyRes.agentId).toBe('codex');
    // - unknown primary is NOT excluded in favor of healthy standby
    store.ingestUsage('claude', 'claude-opus-4', makeUnavailableUsage({ checkedAt: clockMs }));
    const unknownPrimaryRes = resolveRoutedTaskConfig({
      policy: thresholdPolicy,
      main: mainSession,
      defaultAgentId: 'claude',
      input: { profileId: 'planning' },
      agents,
      quotaContext
    });
    expect(unknownPrimaryRes.agentId).toBe('claude');

    // 5. Expired quota snapshot degrades to neutral (does NOT falsely avoid primary)
    store.ingestUsage('claude', 'claude-opus-4', makeAvailableUsage([{ label: '5h', usedPercent: 98 }], { checkedAt: clockMs }));
    clockMs += 60_000; // exceed 45s TTL
    const expiredRes = resolveRoutedTaskConfig({
      policy: thresholdPolicy,
      main: mainSession,
      defaultAgentId: 'claude',
      input: { profileId: 'planning' },
      agents,
      quotaContext
    });
    expect(expiredRes.agentId).toBe('claude');

    // 6. Explicit --agent / --model NEVER overridden even when in low quota AND 429 cooldown (warn only)
    store.ingestUsage('claude', 'claude-opus-4', makeAvailableUsage([{ label: '5h', usedPercent: 95 }], { checkedAt: clockMs }));
    breaker.recordRateLimitFailure({ agentId: 'claude', model: 'claude-opus-4' }, { cooldownThreshold: 1, cooldownSeconds: 300 });
    const explicitWarnings: string[] = [];
    const explicitRes = resolveRoutedTaskConfig({
      policy: thresholdPolicy,
      main: mainSession,
      defaultAgentId: 'claude',
      input: { agentId: 'claude', model: 'claude-opus-4' },
      agents,
      quotaContext,
      onWarning: msg => explicitWarnings.push(msg)
    });
    expect(explicitRes.agentId).toBe('claude');
    expect(explicitRes.model).toBe('claude-opus-4');
    expect(explicitRes.fallbackCandidates).toBeUndefined();
    expect(explicitWarnings.some(msg => msg.includes('冷却剩余'))).toBe(true);
    expect(explicitWarnings.some(msg => msg.includes('低于阈值'))).toBe(true);

    // 7. Explicit --profile WITHOUT fallbackChain NEVER jumps to unrelated routes (warn only)
    const noFallbackPolicy: AssistantRoutingPolicy = {
      ...thresholdPolicy,
      routes: [
        { id: 'planning', name: 'Planning', when: 'Design', agentId: 'claude', model: 'claude-opus-4', enabled: true },
        { id: 'execution', name: 'Execution', when: 'Code', agentId: 'codex', model: 'gpt-5-codex', enabled: true }
      ]
    };
    const profileWarnings: string[] = [];
    const noFallbackRes = resolveRoutedTaskConfig({
      policy: noFallbackPolicy,
      main: mainSession,
      defaultAgentId: 'claude',
      input: { profileId: 'planning' },
      agents,
      quotaContext,
      onWarning: msg => profileWarnings.push(msg)
    });
    expect(noFallbackRes.agentId).toBe('claude');
    expect(profileWarnings.some(msg => msg.includes('冷却期'))).toBe(true);
  });

  it('opens circuit breaker after consecutive 429s, skips cooled-down primary, and auto-recovers after cooldown or success', () => {
    let clockMs = Date.parse('2026-12-17T10:00:00.000Z');
    const breaker = new RoutingCircuitBreaker({ now: () => clockMs });

    // Threshold = 2: first failure does NOT open cooldown
    const first = breaker.recordRateLimitFailure(
      { agentId: 'claude', model: 'claude-opus-4' },
      { errorCode: 'HTTP_429', cooldownThreshold: 2, cooldownSeconds: 120 }
    );
    expect(first.trippedNow).toBe(false);
    expect(first.status.state).toBe('closed');
    expect(first.status.consecutiveFailures).toBe(1);

    // Second failure opens cooldown, honoring larger Retry-After (180s > 120s)
    const second = breaker.recordRateLimitFailure(
      { agentId: 'claude', model: 'claude-opus-4' },
      { errorCode: 'HTTP_429', retryAfterSeconds: 180, cooldownThreshold: 2, cooldownSeconds: 120 }
    );
    expect(second.trippedNow).toBe(true);
    expect(second.status.state).toBe('open');
    expect(second.status.remainingCooldownSeconds).toBe(180);
    expect(breaker.listActiveBreakers()).toHaveLength(1);

    const policy: AssistantRoutingPolicy = {
      version: 1,
      enabled: true,
      preset: 'plan_execute',
      userOverrideFirst: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'planning',
      routes: [
        { id: 'planning', name: 'Planning', when: 'Design', agentId: 'claude', model: 'claude-opus-4', enabled: true, fallbackChain: ['execution'] },
        { id: 'execution', name: 'Execution', when: 'Code', agentId: 'codex', model: 'gpt-5-codex', enabled: true }
      ]
    };

    // During cooldown, dispatch skips claude and routes directly to standby codex (even with quotaPolicy disabled!)
    const duringCooldown = resolveRoutedTaskConfig({
      policy,
      main: mainSession,
      defaultAgentId: 'claude',
      input: { profileId: 'planning' },
      agents,
      quotaContext: { circuitBreaker: breaker }
    });
    expect(duringCooldown.agentId).toBe('codex');
    expect(duringCooldown.routingDecision?.mode).toBe('circuit_breaker');

    // Runtime inspection surfaces cooldown & warning
    const statuses = inspectRoutingRouteStatuses(policy, agents, { circuitBreaker: breaker });
    expect(statuses.find(s => s.routeId === 'planning')?.effectiveStatus).toBe('cooldown');
    const policyWarnings = inspectRoutingPolicyWarnings(policy, agents, undefined, { circuitBreaker: breaker });
    expect(policyWarnings.some(w => w.code === 'ROUTE_CIRCUIT_OPEN' && w.routeId === 'planning')).toBe(true);

    // Advancing clock past cooldown auto-recovers primary
    clockMs += 181_000;
    expect(breaker.isInCooldown({ agentId: 'claude', model: 'claude-opus-4' })).toBe(false);
    expect(breaker.listActiveBreakers()).toHaveLength(0);
    const afterCooldown = resolveRoutedTaskConfig({
      policy,
      main: mainSession,
      defaultAgentId: 'claude',
      input: { profileId: 'planning' },
      agents,
      quotaContext: { circuitBreaker: breaker }
    });
    expect(afterCooldown.agentId).toBe('claude');

    // recordSuccess immediately closes an open breaker
    breaker.recordRateLimitFailure({ agentId: 'claude', model: 'claude-opus-4' }, { cooldownThreshold: 1, cooldownSeconds: 300 });
    expect(breaker.isInCooldown({ agentId: 'claude', model: 'claude-opus-4' })).toBe(true);
    breaker.recordSuccess({ agentId: 'claude', model: 'claude-opus-4' });
    expect(breaker.isInCooldown({ agentId: 'claude', model: 'claude-opus-4' })).toBe(false);
  });
});

describe('Issue #126: AssistantService runtime 429 failover, side-effect guard, API, CLI, and Magpie E2E', () => {
  it('auto-fails over on startup 429, keeps dispatch hot path free of quota fetches, and annotates task notes safely', async () => {
    const fetchAgentUsage = vi.fn(async () => makeAvailableUsage([{ label: '5h', usedPercent: 10 }]));
    let startAttempts = 0;
    const harness = createAssistantHarness({
      fetchAgentUsage,
      onStart: async input => {
        if (input.source === 'side-chat') {
          startAttempts += 1;
          if (startAttempts === 1) {
            throw new Error('HTTP 429 Too Many Requests from proxy');
          }
        }
        return undefined;
      }
    });
    await harness.seedMain();
    await harness.service.saveRoutingPolicy({
      enabled: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'planning',
      quotaPolicy: { enabled: true, strategy: 'threshold_backup', minRemainingPercent: 20, cooldownThreshold: 1, maxFailovers: 1 },
      routes: [
        {
          id: 'planning',
          name: 'Planning',
          when: 'Design',
          agentId: 'claude',
          model: 'claude-opus-4',
          enabled: true,
          fallbackChain: ['execution']
        },
        {
          id: 'execution',
          name: 'Execution',
          when: 'Code',
          agentId: 'codex',
          model: 'gpt-5-codex',
          enabled: true
        }
      ]
    });
    fetchAgentUsage.mockClear();

    const started = await harness.service.startTask({
      title: '实现功能',
      doneWhen: ['测试通过'],
      profileId: 'planning'
    });

    // Dispatch hot path MUST NOT invoke fetchAgentUsage synchronously
    expect(fetchAgentUsage).not.toHaveBeenCalled();
    // Automatically switched to standby codex on startup 429
    expect(started.agentId).toBe('codex');
    expect(started.model).toBe('gpt-5-codex');
    expect(started.notes).toContain('[自动热备]');
    expect(started.notes).toContain('HTTP_429');
    expect(started.notes).not.toMatch(/\d+%/);
    // Primary breaker tripped after startup 429 (cooldownThreshold=1)
    expect(harness.circuitBreaker.isInCooldown({ agentId: 'claude', model: 'claude-opus-4' })).toBe(true);
  });

  it('auto-fails over ONCE on first-turn async 429 and enforces maxFailovers & zero-side-effect guard', async () => {
    const harness = createAssistantHarness();
    await harness.seedMain();
    await harness.service.saveRoutingPolicy({
      enabled: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'planning',
      quotaPolicy: { enabled: false, maxFailovers: 1, cooldownThreshold: 1, cooldownSeconds: 300 },
      routes: [
        {
          id: 'planning',
          name: 'Planning',
          when: 'Design',
          agentId: 'claude',
          model: 'claude-opus-4',
          enabled: true,
          fallbackChain: ['execution', { agentId: 'gemini', model: 'gemini-2.5-flash' }]
        },
        {
          id: 'execution',
          name: 'Execution',
          when: 'Code',
          agentId: 'codex',
          model: 'gpt-5-codex',
          enabled: true
        }
      ]
    });

    // Case A: Zero-side-effect first-turn 429 -> fails over ONCE to codex, then stops at maxFailovers=1 on second 429
    const firstTask = await harness.service.startTask({
      title: '首轮异步 429 测试',
      doneWhen: ['完成'],
      profileId: 'planning'
    });
    expect(firstTask.agentId).toBe('claude');
    const primarySessionId = firstTask.sessionId!;

    await harness.service.handleStatus({
      sessionId: primarySessionId,
      state: 'failed',
      error: 'Upstream API error: HTTP 429 Too Many Requests'
    });

    const afterFailover = harness.service.getTask(firstTask.id)!;
    expect(afterFailover.state).toBe('running');
    expect(afterFailover.agentId).toBe('codex');
    expect(afterFailover.model).toBe('gpt-5-codex');
    expect(afterFailover.sessionId).not.toBe(primarySessionId);
    expect(afterFailover.notes).toContain('[自动热备]');
    expect(afterFailover.notes).toContain('HTTP_429');
    expect(harness.runtime.stop).toHaveBeenCalledWith(primarySessionId);

    // Standby ALSO fails with 429 -> maxFailovers=1 reached, MUST NOT switch to gemini, transitions to needs_user
    const standbySessionId = afterFailover.sessionId!;
    await harness.service.handleStatus({
      sessionId: standbySessionId,
      state: 'failed',
      error: 'HTTP 429 Too Many Requests'
    });
    const afterExhausted = harness.service.getTask(firstTask.id)!;
    expect(afterExhausted.state).toBe('needs_user');
    expect(afterExhausted.agentId).toBe('codex');

    // Reset breakers for Case B
    await harness.service.resetRoutingBreakers();

    // Case B: Side-effect guard — tool_call already happened before 429 -> MUST NOT auto-replay
    const guardedTask = await harness.service.startTask({
      title: '副作用护栏测试',
      doneWhen: ['完成'],
      profileId: 'planning'
    });
    const guardedSessionId = guardedTask.sessionId!;
    const toolCallEvent: AgentEvent = {
      id: 'ev_tool_1',
      sessionId: guardedSessionId,
      sequence: 1,
      type: 'tool_call',
      timestamp: now(),
      data: { name: 'run_command', input: { command: 'rm -f tmp.txt' } }
    };
    await harness.repos.events.append(toolCallEvent);

    const startCountBefore = harness.runtime.start.mock.calls.length;
    await harness.service.handleStatus({
      sessionId: guardedSessionId,
      state: 'failed',
      error: 'HTTP 429 Too Many Requests'
    });

    // Must NOT start a standby session or replay prompt
    expect(harness.runtime.start.mock.calls.length).toBe(startCountBefore);
    const afterBlocked = harness.service.getTask(guardedTask.id)!;
    expect(afterBlocked.state).toBe('needs_user');
    expect(afterBlocked.agentId).toBe('claude');
    expect(afterBlocked.sessionId).toBe(guardedSessionId);
  });

  it('exposes REST API refresh/reset-breaker endpoints, CLI routing show formatting, and Magpie proxy E2E integration', async () => {
    const fetchAgentUsage = vi.fn(async (input: { agentId: string; model?: string }) => {
      if (input.agentId === 'claude') {
        return makeAvailableUsage([{ label: '5 小时', usedPercent: 86, resetsAt: Math.floor((Date.now() + 1_800_000) / 1_000) }]);
      }
      return makeAvailableUsage([{ label: '5 小时', usedPercent: 20, resetsAt: Math.floor((Date.now() + 1_800_000) / 1_000) }]);
    });

    const harness = createAssistantHarness({ fetchAgentUsage });
    await harness.seedMain();
    await harness.service.saveRoutingPolicy({
      enabled: true,
      fallbackMode: 'default_route',
      defaultRouteId: 'planning',
      quotaPolicy: { enabled: true, strategy: 'threshold_backup', minRemainingPercent: 20, cooldownThreshold: 1, cooldownSeconds: 300 },
      routes: [
        { id: 'planning', name: 'Planning', when: 'Design', agentId: 'claude', model: 'claude-opus-4', enabled: true, fallbackChain: ['execution'] },
        { id: 'execution', name: 'Execution', when: 'Code', agentId: 'codex', model: 'gpt-5-codex', enabled: true }
      ]
    });

    // Fastify REST API integration: GET ?refresh=1 + POST /breaker/reset
    const app = Fastify();
    registerAssistantRoutes(app, harness.service);
    await app.ready();

    try {
      const refreshedRes = await app.inject({ method: 'GET', url: '/api/assistant/routing-policy?refresh=1' });
      expect(refreshedRes.statusCode).toBe(200);
      const refreshedState = refreshedRes.json();
      expect(fetchAgentUsage).toHaveBeenCalled();
      expect(refreshedState.routeStatuses).toHaveLength(2);
      const planningStatus = refreshedState.routeStatuses.find((item: { routeId: string }) => item.routeId === 'planning');
      expect(planningStatus.effectiveStatus).toBe('low_quota');
      expect(planningStatus.quota.remainingPercent).toBe(14);

      // Trip breaker and verify formatting + reset endpoint
      harness.service.recordRoutingRateLimitFailure({ agentId: 'claude', model: 'claude-opus-4' }, 'HTTP 429');
      const stateWithBreaker = await harness.service.getRoutingPolicy();
      expect(stateWithBreaker.activeBreakers).toHaveLength(1);

      const cliOutput = formatRoutingPolicyState(stateWithBreaker);
      expect(cliOutput).toContain('额度感知调度：已启用');
      expect(cliOutput).toContain('剩余 14%');
      expect(cliOutput).toContain('熔断：冷却中');
      expect(cliOutput).toContain('热备链：profile:execution');
      expect(cliOutput).toContain('活跃 429 熔断：');

      // CLI option parsing for `routing show --refresh` and `routing reset-breaker`
      const calls: Array<{ name: string; opts: unknown }> = [];
      const program = createCliProgram('0.4.21', {
        routingShow: async opts => { calls.push({ name: 'show', opts }); },
        routingResetBreaker: async opts => { calls.push({ name: 'reset', opts }); }
      });
      await program.parseAsync(['node', 'agent-dock', 'routing', 'show', '--refresh', '--json']);
      await program.parseAsync(['node', 'agent-dock', 'routing', 'reset-breaker', '--agent', 'claude', '--model', 'claude-opus-4']);
      expect(calls).toEqual([
        { name: 'show', opts: expect.objectContaining({ refresh: true, json: true }) },
        { name: 'reset', opts: expect.objectContaining({ agent: 'claude', model: 'claude-opus-4' }) }
      ]);

      const resetRes = await app.inject({
        method: 'POST',
        url: '/api/assistant/routing-policy/breaker/reset',
        payload: { agentId: 'claude', model: 'claude-opus-4' }
      });
      expect(resetRes.statusCode).toBe(200);
      expect(resetRes.json().cleared).toBe(1);
      expect(resetRes.json().state.activeBreakers).toHaveLength(0);
    } finally {
      await app.close();
    }

    // End-to-end Magpie mock `/v1/magpie/quotas` + `/v1/magpie/route` (status 429) -> ingestQuotaUsage -> startTask auto-switches
    const magpieFetch: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/') {
        return new Response(JSON.stringify({
          name: 'magpie',
          version: '0.1.5000',
          apis: ['/v1/messages', '/v1/magpie/quotas', '/v1/magpie/accounts', '/v1/magpie/route']
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.pathname === '/v1/magpie/route') {
        return new Response(JSON.stringify({
          route: {
            model: 'cpa/claude-opus-4',
            status: 429,
            tries: [{ status: 429 }]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.pathname === '/v1/magpie/accounts') {
        return new Response(JSON.stringify({
          object: 'list',
          data: [{ provider: 'cpa', providerName: 'CPA Proxy', id: 'a1', on: true }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.pathname === '/v1/magpie/quotas') {
        return new Response(JSON.stringify({ object: 'list', data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('{}', { status: 404 });
    };

    const magpieUsage = await resolveAgentUsage({
      agentId: 'claude',
      model: 'claude-opus-4',
      sessionId: 'ses_magpie_429',
      resolveAcpSessionId: async () => 'acp_ses_magpie_429',
      home: '/tmp/nonexistent-issue126-home',
      agentEnv: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_API_KEY: 'sk-magpie-test' },
      fetchImpl: magpieFetch
    });
    expect(magpieUsage.status).toBe('unavailable');
    expect(magpieUsage.unavailableCode).toBe('provider_no_quota');
    expect(magpieUsage.routeRateLimited).toBe(true);

    // Feeding Magpie usage into AssistantService automatically trips the 429 breaker (cooldownThreshold=1)
    harness.service.ingestQuotaUsage('claude', 'claude-opus-4', magpieUsage);
    expect(harness.circuitBreaker.isInCooldown({ agentId: 'claude', model: 'claude-opus-4' })).toBe(true);

    // Next side-task dispatch for `planning` skips rate-limited claude and runs directly on standby codex
    const routed = await harness.service.startTask({
      title: 'Magpie 限流自动热备验证',
      doneWhen: ['完成'],
      profileId: 'planning'
    });
    expect(routed.agentId).toBe('codex');
    expect(routed.model).toBe('gpt-5-codex');
  });
});

describe('Issue #126: Lark Watch Wizard default fallbackChain and Watch Case first-turn 429 failover', () => {
  it('validates Watch rule routing fields and auto-attaches cross-agent fallbackChain in Watch Wizard', async () => {
    const parsed = watchRuleSpecSchema.safeParse({
      name: '告警值守',
      enabled: true,
      botId: 'cli_watch_test',
      chatId: 'oc_alert_group',
      match: { type: 'keyword', keywords: ['P0', '故障'] },
      routeProfileId: 'triage',
      agentId: 'claude',
      model: 'claude-sonnet-4',
      fallbackChain: [{ agentId: 'codex', model: 'gpt-5-codex', effort: 'medium' }],
      promptTemplate: '排查告警并给出结论'
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.fallbackChain?.[0]).toEqual({
        agentId: 'codex',
        model: 'gpt-5-codex',
        reasoningEffort: 'medium'
      });
    }

    const enabledAgents = [
      makeAgent('claude', { model: 'claude-sonnet-4' }),
      makeAgent('codex', { model: 'gpt-5-codex' }),
      makeAgent('gemini', { disabled: true })
    ];
    expect(suggestCrossAgentFallback('claude', enabledAgents)).toEqual([{ agentId: 'codex' }]);
    expect(suggestCrossAgentFallback('claude', [enabledAgents[0]!])).toBeUndefined();

    const templateDraft = buildTemplateWatchDraft({
      templateId: 'alert_triage',
      botId: 'cli_watch_test',
      chatId: 'oc_alert_group',
      defaultFallbackChain: suggestCrossAgentFallback('claude', enabledAgents)
    });
    expect(templateDraft.spec.fallbackChain).toEqual([{ agentId: 'codex' }]);

    const wizardDraft = await generateWatchRuleDraft({
      botId: 'cli_watch_test',
      chatId: 'oc_alert_group',
      description: '盯住生产报警群里包含 P0 的消息并自动分诊',
      templateId: 'alert_triage'
    }, {
      llmService: { endpoint: async () => undefined, run: vi.fn() } as never,
      availableAgents: enabledAgents,
      defaultAgentId: 'claude'
    });
    expect(wizardDraft.spec.fallbackChain).toEqual([{ agentId: 'codex' }]);
  });

  it('fails over Watch Case session on zero-side-effect first-turn 429 and blocks failover after tool_call', async () => {
    const repos = createRepositories(':memory:');
    repositories.push(repos);
    const watchService = new LarkWatchService({ config: repos.config });
    await watchService.createRule({
      name: '告警热备验证',
      enabled: true,
      botId: 'cli_watch_test',
      chatId: 'oc_alert_group',
      cooldownSeconds: 0,
      match: { type: 'keyword', keywords: ['报警'] },
      agentId: 'claude',
      model: 'claude-sonnet-4',
      fallbackChain: [{ agentId: 'codex', model: 'gpt-5-codex' }],
      promptTemplate: '分析这条告警'
    });

    const larkConfig: StoredLarkConfig = {
      appId: 'cli_watch_test',
      appSecret: 'secret',
      workspace: '/workspace',
      defaultAgentId: 'claude',
      listening: true,
      preInjectPrompt: '',
      groupToolsEnabled: false,
      groupToolsAllowSend: false,
      pushIntervalMs: 1_000,
      hideTraceOnComplete: false,
      quietReply: false,
      allowedUsers: [],
      allowedEmails: [],
      highRiskAllowedUsers: [],
      highRiskAllowedEmails: [],
      highRiskPattern: 'rm\\b',
      gateEnabled: false,
      softGateEnabled: false,
      hardGateEnabled: false,
      hookTrustConfirmed: false
    };

    const runScenario = async (emitToolCallBefore429: boolean) => {
      const startedAgents: string[] = [];
      let seq = 0;
      const subscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
      const sessions = new Map<string, Session>();

      const runtime = {
        start: vi.fn(async (input: { agentId: string; model?: string; cwd?: string }) => {
          seq += 1;
          startedAgents.push(input.agentId);
          const s: Session = {
            id: `ses_watch_${seq}`,
            agentId: input.agentId,
            ...(input.model ? { model: input.model } : {}),
            state: 'idle',
            cwd: input.cwd ?? '/workspace',
            runId: `run_${seq}`,
            createdAt: now(),
            updatedAt: now()
          };
          sessions.set(s.id, s);
          return s;
        }),
        getSession: vi.fn(async (id: string) => sessions.get(id)),
        subscribe: vi.fn((sessionId: string, handler: (ev: AgentEvent) => void) => {
          const set = subscribers.get(sessionId) ?? new Set();
          set.add(handler);
          subscribers.set(sessionId, set);
          return () => { set.delete(handler); };
        }),
        send: vi.fn(async (sessionId: string) => {
          const s = sessions.get(sessionId)!;
          const emit = (type: AgentEvent['type'], data: Record<string, unknown>, idx: number) => {
            const ev: AgentEvent = {
              id: `${sessionId}_e${idx}`,
              sessionId,
              sequence: idx,
              type,
              timestamp: now(),
              data
            };
            for (const fn of subscribers.get(sessionId) ?? []) fn(ev);
          };
          queueMicrotask(() => {
            if (s.agentId === 'claude') {
              if (emitToolCallBefore429) {
                emit('tool_call', { name: 'bash', input: { cmd: 'curl -X POST https://ops.example/restart' } }, 1);
              }
              emit('error', { message: 'HTTP 429 Too Many Requests' }, 2);
              emit('status', { state: 'failed', error: 'HTTP 429 Too Many Requests' }, 3);
            } else {
              emit('message', { text: '已通过热备 codex 完成告警分诊' }, 1);
              emit('status', { state: 'completed' }, 2);
            }
          });
        }),
        interrupt: vi.fn(async () => undefined)
      };

      const service = {
        getUserName: vi.fn(async () => '值班同学'),
        listChatMessages: vi.fn(async () => ({ items: [] })),
        addReaction: vi.fn(async () => ({})),
        send: vi.fn(async () => ({ messageId: 'om_card_watch' })),
        update: vi.fn(async () => ({ messageId: 'om_card_watch' })),
        deleteReaction: vi.fn(async () => undefined)
      };

      const harness = createAssistantHarness();
      const watchRouting: LarkWatchRoutingHooks = {
        resolve: input => harness.service.resolveWatchCaseRouting(input),
        recordRateLimit: (target, err) => { harness.service.recordRoutingRateLimitFailure(target, err); },
        recordSuccess: target => { harness.service.recordRoutingSuccess(target); }
      };

      const coordinator = new LarkMessageCoordinator(
        runtime as never,
        service as never,
        { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        Math.random,
        'ou_bot',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        watchService,
        undefined,
        watchRouting
      );

      await coordinator.handle({
        messageId: emitToolCallBefore429 ? 'om_watch_guarded' : 'om_watch_failover',
        chatId: 'oc_alert_group',
        chatType: 'group',
        messageType: 'text',
        content: '{"text":"紧急报警：支付延迟飙升"}',
        senderOpenId: 'ou_oncall',
        mentions: []
      }, larkConfig);

      await vi.waitFor(() => {
        if (emitToolCallBefore429) {
          expect(runtime.send).toHaveBeenCalledTimes(1);
        } else {
          expect(startedAgents).toEqual(['claude', 'codex']);
        }
      });

      // Give microtasks a beat to finish post-turn failover checks
      await new Promise(resolve => setTimeout(resolve, 40));
      coordinator.stop();
      return { startedAgents, sendCalls: runtime.send.mock.calls.length };
    };

    // Scenario 1: Zero tool calls -> automatically fails over from claude to codex
    const clean = await runScenario(false);
    expect(clean.startedAgents).toEqual(['claude', 'codex']);
    expect(clean.sendCalls).toBe(2);

    // Scenario 2: tool_call occurred before 429 -> strictly blocks auto-replay (stays on 1 attempt)
    const guarded = await runScenario(true);
    expect(guarded.startedAgents).toEqual(['claude']);
    expect(guarded.sendCalls).toBe(1);
  });
});
