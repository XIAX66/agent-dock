import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Locale, NodeDescriptor, NodeSelfIdentity } from '@agent-dock/agent-dock-shared';

const CJK_RE = /[\u4e00-\u9fff]/;

const mockState = {
  nodesResponse: {
    self: {
      instanceId: 'inst_hub',
      name: 'hub-sg',
      platform: 'linux',
      arch: 'x64',
      hostname: 'hub-sg',
      version: '0.5.0',
      defaultCwd: '/srv/app',
      agents: [{ id: 'codex', name: 'Codex' }],
      larkConfigured: false,
      larkBots: [],
      hubLinks: [],
      issuedDirectTokensCount: 0
    } as NodeSelfIdentity,
    nodes: [] as NodeDescriptor[]
  },
  pairings: [] as Array<{ id: string; suggestedName?: string | null; expiresAt: string; createdAt: string }>,
  tokens: [] as Array<{ id: string; name: string; tokenPrefix: string; createdAt: string; revokedAt?: string }>,
  hubLinks: [] as Array<{ id: string; hubUrl: string; nodeId: string; nodeName: string; status: 'connected' | 'reconnecting'; reconnectAttempt: number; createdAt: string }>
};

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: (opts: { queryKey?: unknown[] }) => {
    const key = Array.isArray(opts.queryKey) ? String(opts.queryKey[0]) : '';
    if (key === 'nodes') return { data: mockState.nodesResponse, isLoading: false, isFetching: false };
    if (key === 'node-pairings') return { data: { pairings: mockState.pairings }, isLoading: false, isFetching: false };
    if (key === 'node-access-tokens') return { data: { tokens: mockState.tokens }, isLoading: false, isFetching: false };
    if (key === 'node-hub-links') return { data: { links: mockState.hubLinks }, isLoading: false, isFetching: false };
    return { data: undefined, isLoading: false, isFetching: false };
  }
}));

import { I18nProvider, resetLocaleForTest } from './i18n';
import { TooltipProvider } from './HoverTooltip';
import { SettingsDeepLinkProvider } from './settings/settings-context';
import { searchSettingsItems } from './settings/settings-registry';
import { NodesSettingsPanel } from './NodesSettingsPanel';

function renderPanel(locale: Locale) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(
          TooltipProvider,
          null,
          createElement(
            SettingsDeepLinkProvider,
            {
              activeCategory: 'nodes',
              deepLink: null,
              navigateDeep: () => undefined,
              children: createElement(NodesSettingsPanel, { flat: true })
            }
          )
        )
      )
    )
  );
}

const nowIso = '2026-12-18T10:00:00.000Z';

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
  mockState.nodesResponse.nodes = [];
  mockState.pairings = [];
  mockState.tokens = [];
  mockState.hubLinks = [];
});

describe('NodesSettingsPanel bilingual SSR, search registry, and mobile/progressive disclosure', () => {
  it('registers bilingual and Pinyin search keywords for Nodes settings', () => {
    for (const q of ['节点', '互联', '服务器', '隧道', 'jiedian', 'node', 'remote', 'tunnel', 'federation']) {
      const zhHits = searchSettingsItems(q, { locale: 'zh-CN' });
      expect(zhHits.some(item => item.category === 'nodes'), `zh query "${q}" should match nodes`).toBe(true);

      const enHits = searchSettingsItems(q, { locale: 'en-US' });
      const firstNodeHit = enHits.find(item => item.category === 'nodes');
      expect(firstNodeHit, `en query "${q}" should match nodes`).toBeDefined();
      expect(CJK_RE.test(firstNodeHit!.title)).toBe(false);
      expect(CJK_RE.test(firstNodeHit!.description)).toBe(false);
    }
  });

  it('renders single-node and multi-node views cleanly in zh-CN and with zero CJK leakage in en-US', () => {
    mockState.nodesResponse.nodes = [
      {
        id: 'local',
        name: 'hub-sg',
        transport: 'local',
        status: 'online',
        isLocal: true,
        cachedSessionCount: 1,
        tags: [],
        capabilities: {
          platform: 'linux',
          arch: 'x64',
          hostname: 'hub-sg',
          version: '0.5.0',
          agents: [{ id: 'codex', name: 'Codex' }]
        },
        createdAt: nowIso,
        updatedAt: nowIso
      },
      {
        id: 'node_mac',
        name: 'worker-mac',
        transport: 'tunnel',
        status: 'online',
        latencyMs: 18,
        cachedSessionCount: 3,
        tags: [],
        capabilities: {
          platform: 'darwin',
          arch: 'arm64',
          hostname: 'worker-mac',
          version: '0.5.0',
          agents: [{ id: 'codex', name: 'Codex' }, { id: 'claude', name: 'Claude' }]
        },
        createdAt: nowIso,
        updatedAt: nowIso
      },
      {
        id: 'node_nas',
        name: 'nas-q4',
        transport: 'direct',
        url: 'https://nas.example.com',
        status: 'offline',
        cachedSessionCount: 2,
        lastError: 'connection timeout',
        tags: [],
        createdAt: nowIso,
        updatedAt: nowIso
      }
    ];
    mockState.pairings = [
      { id: 'pair_1', suggestedName: 'office-pc', expiresAt: '2099-01-01T00:00:00.000Z', createdAt: nowIso }
    ];
    mockState.tokens = [
      { id: 'ntok_1', name: 'hub-sg', tokenPrefix: 'adn_1234', createdAt: nowIso }
    ];
    mockState.hubLinks = [
      { id: 'hlink_1', hubUrl: 'https://hub.example.com', nodeId: 'node_9', nodeName: 'mac-home', status: 'connected', reconnectAttempt: 0, createdAt: nowIso }
    ];

    const zhHtml = renderPanel('zh-CN');
    expect(zhHtml).toContain('data-testid="nodes-settings-panel"');
    expect(zhHtml).toContain('max-w-3xl');
    expect(zhHtml).toContain('worker-mac');
    expect(zhHtml).toContain('18ms');
    expect(zhHtml).toContain('反向穿透');
    expect(zhHtml).toContain('直连');
    expect(zhHtml).toContain('data-testid="node-test-node_mac"');
    expect(zhHtml).toContain('data-testid="node-revoke-node_mac"');
    expect(zhHtml).toContain('data-testid="node-remove-node_mac"');
    expect(zhHtml).toContain('data-testid="nodes-quickstart-bar"');
    expect(zhHtml).toContain('data-testid="nodes-scenario-lan_direct"');
    expect(zhHtml).toContain('data-testid="nodes-scenario-remote_tunnel"');
    expect(zhHtml).toContain('data-testid="nodes-scenario-expose_self"');
    expect(zhHtml).toContain('data-testid="nodes-direct-submit-btn"');
    // Zero native <select> elements
    expect(zhHtml).not.toMatch(/<select[\s>]/i);
    // Mobile 16px input guard against iOS auto-zoom
    expect(zhHtml).toContain('text-[16px]');

    const enHtml = renderPanel('en-US');
    expect(enHtml).toContain('Connected Nodes');
    expect(enHtml).toContain('Choose Your Setup Scenario');
    expect(enHtml).toContain('LAN / Public Direct');
    expect(enHtml).toContain('Cross-Net Reverse Tunnel');
    expect(enHtml).toContain('Let Others Control This Host');
    expect(enHtml).toContain('Test &amp; Add');
    expect(enHtml).not.toMatch(/<select[\s>]/i);
    expect(CJK_RE.test(enHtml), 'en-US NodesSettingsPanel must have zero CJK characters').toBe(false);
  });
});
