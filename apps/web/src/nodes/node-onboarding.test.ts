import { describe, expect, it } from 'vitest';
import type { NodeAccessTokenCreated, NodeDescriptor, NodeSelfIdentity } from '@agent-dock/agent-dock-shared';
import {
  buildDirectNodeAddCommand,
  formatLanCandidateTag,
  formatNodeLatency,
  formatPlatformLabel,
  getLanCandidates,
  isLoopbackNodeUrl,
  resolveDirectAddCommand,
  summarizeRemoteNodes
} from './node-onboarding';

const zh = (z: string) => z;
const en = (_z: string, e: string) => e;

describe('Multi-Node v2 onboarding helpers (loopback guard, LAN IPv4 selection, direct add command)', () => {
  it('detects loopback URLs reliably across IPv4, IPv6, wildcard, and *.localhost', () => {
    expect(isLoopbackNodeUrl('http://localhost:4310')).toBe(true);
    expect(isLoopbackNodeUrl('http://127.0.0.1:4408')).toBe(true);
    expect(isLoopbackNodeUrl('http://[::1]:4310')).toBe(true);
    expect(isLoopbackNodeUrl('http://0.0.0.0:4310')).toBe(true);
    expect(isLoopbackNodeUrl('http://dev.localhost:4310')).toBe(true);

    expect(isLoopbackNodeUrl('http://192.168.1.24:4310')).toBe(false);
    expect(isLoopbackNodeUrl('https://demo.trycloudflare.com')).toBe(false);
    expect(isLoopbackNodeUrl('https://sg-vps.example.com')).toBe(false);
  });

  it('builds and updates one-click direct add CLI commands when switching LAN candidate URLs', () => {
    const self: NodeSelfIdentity = {
      instanceId: 'ninst_1',
      name: 'work-mac',
      platform: 'darwin',
      arch: 'arm64',
      hostname: 'work-mac.local',
      listenPort: 4310,
      recommendedDirectUrl: 'http://192.168.1.24:4310',
      lanAddresses: [
        { address: '192.168.1.24', interfaceName: 'en0', url: 'http://192.168.1.24:4310', kind: 'lan' },
        { address: '100.96.1.5', interfaceName: 'utun4', url: 'http://100.96.1.5:4310', kind: 'vpn' }
      ],
      agents: [],
      larkConfigured: false,
      larkBots: [],
      hubLinks: [],
      issuedDirectTokensCount: 1
    };
    const created: NodeAccessTokenCreated = {
      id: 'ntok_1',
      name: 'hub',
      tokenPrefix: 'adn_demo',
      token: 'adn_demo_secret_token',
      recommendedUrl: 'http://192.168.1.24:4310',
      addCommand: 'agent-dock node add http://192.168.1.24:4310 --token adn_demo_secret_token --name work-mac',
      createdAt: '2026-12-21T00:00:00.000Z'
    };

    expect(getLanCandidates(self)).toHaveLength(2);
    expect(resolveDirectAddCommand(created, { self })).toEqual({
      url: 'http://192.168.1.24:4310',
      command: 'agent-dock node add http://192.168.1.24:4310 --token adn_demo_secret_token --name work-mac'
    });
    expect(resolveDirectAddCommand(created, { selectedUrl: 'http://100.96.1.5:4310', self })).toEqual({
      url: 'http://100.96.1.5:4310',
      command: buildDirectNodeAddCommand('http://100.96.1.5:4310', 'adn_demo_secret_token', 'work-mac')
    });
  });

  it('summarizes nodes, formats platforms, latencies, and LAN candidate labels cleanly', () => {
    const nodes: NodeDescriptor[] = [
      { id: 'local', name: 'mac', isLocal: true, transport: 'local', status: 'online', cachedSessionCount: 0, tags: [], createdAt: '', updatedAt: '' },
      { id: 'node_1', name: 'nas', transport: 'direct', status: 'online', latencyMs: 14, cachedSessionCount: 2, tags: [], createdAt: '', updatedAt: '' },
      { id: 'node_2', name: 'vps', transport: 'tunnel', status: 'offline', cachedSessionCount: 1, tags: [], createdAt: '', updatedAt: '' }
    ];
    const summary = summarizeRemoteNodes(nodes);
    expect(summary.local?.id).toBe('local');
    expect(summary.remote).toHaveLength(2);
    expect(summary.onlineCount).toBe(1);

    expect(formatPlatformLabel('darwin')).toBe('macOS');
    expect(formatPlatformLabel('linux')).toBe('Linux');
    expect(formatPlatformLabel('win32')).toBe('Windows');
    expect(formatNodeLatency(12.6)).toBe('13ms');
    expect(formatNodeLatency(null)).toBe('');

    const lan = { address: '192.168.1.10', interfaceName: 'en0', url: 'http://192.168.1.10:4310', kind: 'lan' as const };
    expect(formatLanCandidateTag(lan, zh)).toBe('局域网 · en0');
    expect(formatLanCandidateTag(lan, en)).toBe('LAN · en0');
  });
});
