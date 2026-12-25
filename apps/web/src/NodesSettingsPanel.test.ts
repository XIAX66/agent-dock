import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Locale, NodeDescriptor, NodeInboundPeer, NodeSelfIdentity } from '@agent-dock/agent-dock-shared';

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
      inboundPeers: [] as NodeInboundPeer[],
      issuedDirectTokensCount: 0
    } as NodeSelfIdentity,
    nodes: [] as NodeDescriptor[]
  },
  pairings: [] as Array<{ id: string; suggestedName?: string | null; bidirectional?: boolean; expiresAt: string; createdAt: string }>,
  tokens: [] as Array<{ id: string; name: string; tokenPrefix: string; createdAt: string; revokedAt?: string }>,
  hubLinks: [] as Array<{ id: string; hubUrl: string; hubName?: string | null; nodeId: string; nodeName: string; bidirectional?: boolean; status: 'connected' | 'reconnecting'; lastHeartbeatAt?: string | null; latencyMs?: number | null; reconnectAttempt: number; createdAt: string }>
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
  mockState.nodesResponse.self.inboundPeers = [];
  mockState.nodesResponse.self.hubLinks = [];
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
    expect(zhHtml).toContain('两步连入另一台机器');
    expect(zhHtml).toContain('连接口令');
    expect(zhHtml).toContain('data-testid="nodes-direct-cli-toggle"');
    expect(zhHtml).not.toContain('目标机直连密钥');
    expect(zhHtml).not.toContain('(Inbound Hubs)');
    // Zero native <select> elements
    expect(zhHtml).not.toMatch(/<select[\s>]/i);
    // Mobile 16px input guard against iOS auto-zoom
    expect(zhHtml).toContain('text-[16px]');

    const enHtml = renderPanel('en-US');
    expect(enHtml).toContain('Connected Machines');
    expect(enHtml).toContain('Add a Machine');
    expect(enHtml).toContain('Direct Connect');
    expect(enHtml).toContain('Remote Pairing');
    expect(enHtml).toContain('Share This Machine');
    expect(enHtml).toContain('Test &amp; Connect');
    expect(enHtml).toContain('Connection Key');
    expect(enHtml).not.toMatch(/<select[\s>]/i);
    expect(CJK_RE.test(enHtml), 'en-US NodesSettingsPanel must have zero CJK characters').toBe(false);
  });

  it('Issue #162: renders Inbound Hubs (Direct & Tunnel) on controlled hosts, bidirectional controls, masked prefixes only, zero native controls, and zero CJK in en-US', () => {
    mockState.nodesResponse.self.inboundPeers = [
      {
        id: 'direct:ninst_ctrl_a',
        instanceId: 'ninst_ctrl_a',
        name: 'sg-macbook-hub',
        transport: 'direct',
        status: 'online',
        platform: 'darwin',
        version: '0.4.40',
        reachableUrl: 'http://192.168.1.24:4310',
        accessTokenId: 'ntok_inbound_1',
        accessTokenName: 'mac-ctrl',
        accessTokenPrefix: 'adn_masked12…',
        firstSeenAt: nowIso,
        lastSeenAt: nowIso
      }
    ];
    mockState.hubLinks = [
      {
        id: 'hlink_sg',
        hubUrl: 'https://hub-sg.example.com',
        hubName: 'hub-sg',
        nodeId: 'node_on_hub',
        nodeName: 'nas-q4',
        bidirectional: false,
        status: 'connected',
        lastHeartbeatAt: nowIso,
        latencyMs: 12,
        reconnectAttempt: 0,
        createdAt: nowIso
      }
    ];
    mockState.nodesResponse.nodes = [
      {
        id: 'local',
        name: 'nas-q4',
        transport: 'local',
        status: 'online',
        isLocal: true,
        cachedSessionCount: 0,
        tags: [],
        createdAt: nowIso,
        updatedAt: nowIso
      }
    ];

    // 被连端无主动远端节点时，头部胶囊绝不能误显「仅本机 / Local only」，必须展示入站控制端
    const zhControlled = renderPanel('zh-CN');
    expect(zhControlled).toContain('data-testid="nodes-summary-pill"');
    expect(zhControlled).toContain('控制端 2/2 在线');
    expect(zhControlled).not.toContain('>仅本机<');
    expect(zhControlled).toContain('data-testid="nodes-inbound-controllers-section"');
    expect(zhControlled).toContain('sg-macbook-hub');
    expect(zhControlled).toContain('adn_masked12…');
    expect(zhControlled).toContain('hub-sg');
    expect(zhControlled).toContain('data-testid="nodes-direct-mutual-switch"');
    expect(zhControlled).not.toMatch(/<select[\s>]/i);
    expect(zhControlled).not.toMatch(/type="checkbox"/i);

    const enControlled = renderPanel('en-US');
    expect(enControlled).toContain('2/2 hubs online');
    expect(enControlled).toContain('Connected Controllers');
    expect(enControlled).toContain('Direct Inbound');
    expect(enControlled).toContain('One-way');
    expect(enControlled).not.toMatch(/<select[\s>]/i);
    expect(enControlled).not.toMatch(/type="checkbox"/i);
    expect(CJK_RE.test(enControlled), 'en-US controlled-host NodesSettingsPanel must have zero CJK characters').toBe(false);

    // 双向隧道节点（Hub 侧带双向开关，Spoke 侧带双向 Hub 标识与退出按钮）
    mockState.nodesResponse.nodes.push(
      {
        id: 'node_spoke_bi',
        name: 'worker-mac',
        transport: 'tunnel',
        bidirectional: true,
        status: 'online',
        latencyMs: 14,
        cachedSessionCount: 2,
        tags: [],
        createdAt: nowIso,
        updatedAt: nowIso
      },
      {
        id: 'hlink_hub_bi',
        hubLinkId: 'hlink_hub_bi',
        name: 'hub-main',
        transport: 'tunnel',
        bidirectional: true,
        url: 'https://hub-main.example.com',
        status: 'online',
        latencyMs: 9,
        cachedSessionCount: 4,
        tags: ['hub', 'bidirectional'],
        createdAt: nowIso,
        updatedAt: nowIso
      }
    );
    const zhBi = renderPanel('zh-CN');
    expect(zhBi).toContain('data-testid="node-bidirectional-switch-node_spoke_bi"');
    expect(zhBi).toContain('双向互通');
    expect(zhBi).toContain('双向 Hub');
    expect(zhBi).toContain('data-testid="node-leave-hub-hlink_hub_bi"');

    const enBi = renderPanel('en-US');
    expect(enBi).toContain('Bidirectional Hub');
    expect(enBi).toContain('Bidirectional');
    expect(CJK_RE.test(enBi), 'en-US bidirectional NodesSettingsPanel must have zero CJK characters').toBe(false);
  });
});
