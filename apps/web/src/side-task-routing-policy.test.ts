import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { renderRoutingPolicyPrompt, type AssistantRoutingPolicy } from '@agent-dock/agent-dock-shared';
import type { Agent } from './api';
import { I18nProvider } from './i18n';
import {
  applyStarterPreset,
  computeRouteHealthBadges,
  createBlankRoute,
  formatRouteRuntimeBadge,
  prepareRoutingPolicyPayload,
  reconcileDefaultRoute,
  reorderRoutes,
  syncFallbackChainRouteIds,
  validateRoutingPolicyDraft
} from './side-task-routing-policy';
import { SideTaskRoutingPolicyPanel } from './SideTaskRoutingPolicyPanel';

function makeAgent(id: string, name: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    name,
    command: id,
    args: [],
    protocol: 'acp',
    env: {},
    permissionMode: 'full-trust',
    timeout: 600,
    capabilities: { pause: false, resume: true },
    builtin: true,
    disabled: false,
    ...overrides
  };
}

const sampleAgents: Agent[] = [
  makeAgent('claude', 'Claude Code', { extraModels: ['claude-custom-proxy'] }),
  makeAgent('codex', 'Codex'),
  makeAgent('gemini', 'Gemini', { disabled: true })
];

describe('side-task-routing-policy helpers & UI state', () => {
  it('applies all 3 starter presets with valid agent selection and live prompt preview parity', () => {
    const single = applyStarterPreset('single_default', sampleAgents, 'codex', 'en-US');
    expect(single.enabled).toBe(true);
    expect(single.preset).toBe('single_default');
    expect(single.defaultRouteId).toBe('default');
    expect(single.routes).toHaveLength(1);
    expect(single.routes[0]?.agentId).toBe('codex');

    const split = applyStarterPreset('plan_execute', sampleAgents, 'claude', 'zh-CN');
    expect(split.routes.map(r => r.id)).toEqual(['planning', 'execution']);
    expect(split.defaultRouteId).toBe('execution');

    const custom = applyStarterPreset('custom', sampleAgents, 'gemini', 'en-US');
    // gemini is disabled, so defaultPolicyAgentId picks the first enabled agent ('claude')
    expect(custom.routes.every(r => r.agentId === 'claude')).toBe(true);
    expect(custom.routes.map(r => r.id)).toEqual(['planning', 'execution', 'review', 'research']);

    const preview = renderRoutingPolicyPrompt(prepareRoutingPolicyPayload(split));
    expect(preview).toContain('<agentdock-routing-policy>');
    expect(preview).toContain('`planning`');
    expect(preview).toContain('`execution`');
  });

  it('supports adding, reordering, validating, and reconciling default routes', () => {
    const base = applyStarterPreset('plan_execute', sampleAgents, 'claude', 'en-US');
    const added = createBlankRoute(base.routes, 'codex', 'en-US');
    expect(added.id).toBe('route');

    const reordered = reorderRoutes([...base.routes, added], 0, 2);
    expect(reordered.map(r => r.id)).toEqual(['execution', 'route', 'planning']);

    // Disabling the current default route automatically reconciles defaultRouteId to the next enabled route
    const disabledDefault: AssistantRoutingPolicy = reconcileDefaultRoute({
      ...base,
      routes: base.routes.map(r => (r.id === 'execution' ? { ...r, enabled: false } : r))
    });
    expect(disabledDefault.defaultRouteId).toBe('planning');

    // Validation catches duplicate IDs, bad slugs, and disabled agents on enabled rules
    const issues = validateRoutingPolicyDraft({
      ...base,
      routes: [
        { id: 'Bad Slug', name: '', when: '', agentId: 'gemini', enabled: true },
        { id: 'planning', name: 'P1', when: '', agentId: 'claude', enabled: true },
        { id: 'planning', name: 'P2', when: '', agentId: 'claude', enabled: true }
      ]
    }, sampleAgents);
    expect(issues.some(i => i.field === 'id' && i.routeIndex === 0)).toBe(true);
    expect(issues.some(i => i.field === 'name' && i.routeIndex === 0)).toBe(true);
    expect(issues.some(i => i.field === 'agentId' && i.routeIndex === 0)).toBe(true);
    expect(issues.some(i => i.field === 'id' && i.routeIndex === 2)).toBe(true);
  });

  it('computes inline health badges for disabled agents and undiscovered models', () => {
    const disabledAgentBadges = computeRouteHealthBadges(
      { id: 'r1', name: 'G', when: '', agentId: 'gemini', enabled: true },
      sampleAgents
    );
    expect(disabledAgentBadges).toHaveLength(1);
    expect(disabledAgentBadges[0]?.tone).toBe('error');

    const staleModelBadges = computeRouteHealthBadges(
      { id: 'r2', name: 'C', when: '', agentId: 'claude', model: 'claude-old-removed', enabled: true },
      sampleAgents,
      {
        models: [{ id: 'claude-opus-4', name: 'Opus 4' }],
        defaultModel: 'claude-opus-4',
        reasoningEfforts: [{ id: 'medium', name: 'Medium' }],
        source: 'acp'
      }
    );
    expect(staleModelBadges).toHaveLength(1);
    expect(staleModelBadges[0]?.tone).toBe('warning');

    // Extra model configured on agent is recognized without warning
    const extraModelBadges = computeRouteHealthBadges(
      { id: 'r3', name: 'C', when: '', agentId: 'claude', model: 'claude-custom-proxy', enabled: true },
      sampleAgents,
      {
        models: [{ id: 'claude-opus-4', name: 'Opus 4' }],
        defaultModel: 'claude-opus-4',
        reasoningEfforts: [],
        source: 'acp'
      }
    );
    expect(extraModelBadges).toEqual([]);
  });

  it('renders SideTaskRoutingPolicyPanel cleanly via SSR in both zh-CN and en-US with zero CJK leaks in English', () => {
    const qc = new QueryClient();
    const zhHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(I18nProvider, { locale: 'zh-CN' }, createElement(SideTaskRoutingPolicyPanel))
      )
    );
    expect(zhHtml).toContain('data-testid="side-task-routing-policy"');
    expect(zhHtml).toContain('侧边任务模型路由策略');
    expect(zhHtml).toContain('data-testid="routing-master-toggle"');

    const enHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(I18nProvider, { locale: 'en-US' }, createElement(SideTaskRoutingPolicyPanel))
      )
    );
    expect(enHtml).toContain('Side-Task Model Routing');
    expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);
  });

  it('validates fallbackChain cycles/self-refs, syncs route renames/deletes, preserves quotaPolicy, and formats runtime badges', () => {
    const base = applyStarterPreset('plan_execute', sampleAgents, 'claude', 'en-US');
    const withCycle: AssistantRoutingPolicy = {
      ...base,
      quotaPolicy: {
        enabled: true,
        strategy: 'threshold_backup',
        minRemainingPercent: 20,
        cooldownSeconds: 300,
        cooldownThreshold: 2,
        maxFailovers: 1
      },
      routes: [
        { ...base.routes[0]!, id: 'planning', fallbackChain: ['execution'] },
        { ...base.routes[1]!, id: 'execution', fallbackChain: ['planning'] }
      ]
    };

    // Cycle detected cleanly
    const cycleIssues = validateRoutingPolicyDraft(withCycle, sampleAgents);
    expect(cycleIssues.some(i => i.field === 'fallbackChain')).toBe(true);

    // Self-reference & missing route ref detected
    const selfRefIssues = validateRoutingPolicyDraft({
      ...base,
      routes: [
        { ...base.routes[0]!, id: 'planning', fallbackChain: ['planning', 'nonexistent'] },
        base.routes[1]!
      ]
    }, sampleAgents);
    expect(selfRefIssues.filter(i => i.field === 'fallbackChain').length).toBeGreaterThanOrEqual(2);

    // Syncing fallbackChain on route rename and delete
    const renamed = syncFallbackChainRouteIds(withCycle.routes, 'execution', 'implement');
    expect(renamed[0]?.fallbackChain).toEqual(['implement']);
    const deleted = syncFallbackChainRouteIds(renamed, 'implement', undefined);
    expect(deleted[0]?.fallbackChain).toBeUndefined();

    // prepareRoutingPolicyPayload preserves quotaPolicy & fallbackChain cleanly
    const prepared = prepareRoutingPolicyPayload({
      ...base,
      quotaPolicy: {
        enabled: true,
        strategy: 'least_remaining',
        minRemainingPercent: 15,
        cooldownSeconds: 180,
        cooldownThreshold: 2,
        maxFailovers: 2
      },
      routes: [
        {
          ...base.routes[0]!,
          id: 'planning',
          fallbackChain: ['execution', { agentId: 'codex', model: 'gpt-5-codex', reasoningEffort: 'high' }]
        },
        base.routes[1]!
      ]
    });
    expect(prepared.quotaPolicy).toEqual({
      enabled: true,
      strategy: 'least_remaining',
      minRemainingPercent: 15,
      cooldownSeconds: 180,
      cooldownThreshold: 2,
      maxFailovers: 2
    });
    expect(prepared.routes[0]?.fallbackChain).toEqual([
      'execution',
      { agentId: 'codex', model: 'gpt-5-codex', reasoningEffort: 'high' }
    ]);

    // formatRouteRuntimeBadge formats cooldown / low_quota / healthy / unknown in both zh-CN and en-US
    const cooldownBadge = formatRouteRuntimeBadge({
      routeId: 'planning',
      agentId: 'claude',
      effectiveStatus: 'cooldown',
      quota: { known: false },
      breaker: {
        key: 'claude',
        agentId: 'claude',
        state: 'open',
        consecutiveFailures: 2,
        cooldownThreshold: 2,
        remainingCooldownSeconds: 120
      },
      fallbackCount: 1
    }, true);
    expect(cooldownBadge?.tone).toBe('error');
    expect(cooldownBadge?.zh).toContain('429 冷却');
    expect(/[\u4e00-\u9fff]/.test(cooldownBadge?.en ?? '')).toBe(false);

    const lowQuotaBadge = formatRouteRuntimeBadge({
      routeId: 'planning',
      agentId: 'claude',
      effectiveStatus: 'low_quota',
      quota: { known: true, remainingPercent: 12, window: '5h' },
      breaker: { key: 'claude', agentId: 'claude', state: 'closed', consecutiveFailures: 0, cooldownThreshold: 2 },
      fallbackCount: 1
    }, true);
    expect(lowQuotaBadge?.tone).toBe('warn');
    expect(lowQuotaBadge?.en).toContain('12%');
    expect(/[\u4e00-\u9fff]/.test(lowQuotaBadge?.en ?? '')).toBe(false);
    expect(/[\u4e00-\u9fff]/.test(lowQuotaBadge?.tooltipEn ?? '')).toBe(false);

    const healthyBadge = formatRouteRuntimeBadge({
      routeId: 'execution',
      agentId: 'codex',
      effectiveStatus: 'healthy',
      quota: { known: true, remainingPercent: 85, window: '5h' },
      breaker: { key: 'codex', agentId: 'codex', state: 'closed', consecutiveFailures: 0, cooldownThreshold: 2 },
      fallbackCount: 0
    }, true);
    expect(healthyBadge?.tone).toBe('ok');
    expect(healthyBadge?.en).toContain('85%');
    expect(/[\u4e00-\u9fff]/.test(healthyBadge?.en ?? '')).toBe(false);

    const unknownNeutralBadge = formatRouteRuntimeBadge({
      routeId: 'proxy',
      agentId: 'codex',
      effectiveStatus: 'unknown',
      quota: { known: false },
      breaker: { key: 'codex', agentId: 'codex', state: 'closed', consecutiveFailures: 0, cooldownThreshold: 2 },
      fallbackCount: 0
    }, true);
    expect(unknownNeutralBadge?.tone).toBe('neutral');
    expect(unknownNeutralBadge?.en).toBe('Quota N/A');

    // SSR with pre-hydrated routing-policy cache (quotaPolicy + routeStatuses + activeBreakers) has zero CJK leaks in en-US
    const hydratedQc = new QueryClient();
    hydratedQc.setQueryData(['agents'], sampleAgents);
    hydratedQc.setQueryData(['assistant-routing-policy'], {
      configured: true,
      policy: prepared,
      renderedPrompt: renderRoutingPolicyPrompt(prepared),
      warnings: [],
      routeStatuses: [
        {
          routeId: 'planning',
          agentId: 'claude',
          effectiveStatus: 'cooldown',
          quota: { known: true, remainingPercent: 10, window: '5h' },
          breaker: {
            key: 'claude',
            agentId: 'claude',
            state: 'open',
            consecutiveFailures: 2,
            cooldownThreshold: 2,
            remainingCooldownSeconds: 240,
            lastErrorCode: 'HTTP_429'
          },
          fallbackCount: 2
        }
      ],
      activeBreakers: [
        {
          key: 'claude',
          agentId: 'claude',
          state: 'open',
          consecutiveFailures: 2,
          cooldownThreshold: 2,
          remainingCooldownSeconds: 240,
          lastErrorCode: 'HTTP_429'
        }
      ]
    });
    const hydratedEn = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: hydratedQc },
        createElement(I18nProvider, { locale: 'en-US' }, createElement(SideTaskRoutingPolicyPanel))
      )
    );
    expect(hydratedEn).toContain('Quota-Aware &amp; 429 Failover');
    expect(hydratedEn).toContain('429 cooldown');
    expect(/[\u4e00-\u9fff]/.test(hydratedEn)).toBe(false);
  });
});
