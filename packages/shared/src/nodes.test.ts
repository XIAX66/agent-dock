import { describe, expect, it } from 'vitest';
import {
  buildDirectNodeAddCommand,
  buildReverseNodeJoinCommand,
  isAllowedNodeProxyPath,
  isAllowedNodeProxyWsPath,
  NODE_MUTUAL_REGISTER_PATH,
  normalizeNodeBaseUrl,
  parseNodeProxyHop,
  toNodeTunnelWsUrl
} from './nodes.js';

describe('shared node federation protocol guards', () => {
  it('allows controlled AgentDock API paths and denies auth/node-management/traversal paths', () => {
    expect(isAllowedNodeProxyPath('/health')).toBe(true);
    expect(isAllowedNodeProxyPath('/api/sessions')).toBe(true);
    expect(isAllowedNodeProxyPath('/api/sessions/ses_123/stream?after=5')).toBe(true);
    expect(isAllowedNodeProxyPath('/api/sessions/ses_123/terminal')).toBe(true);
    expect(isAllowedNodeProxyPath('/api/agents')).toBe(true);
    expect(isAllowedNodeProxyPath('/api/nodes/identity')).toBe(true);
    expect(isAllowedNodeProxyPath('/api/nodes/remote-tasks/bind')).toBe(true);
    expect(isAllowedNodeProxyPath('/api/nodes/remote-tasks/ses_1/reports?undelivered=1')).toBe(true);
    expect(isAllowedNodeProxyPath('/api/lark/config')).toBe(true);

    // Denied sensitive / recursive / SSRF paths
    expect(isAllowedNodeProxyPath('/api/auth/login')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/auth/status')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/nodes')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/nodes/pair')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/nodes/join')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/nodes/access-tokens')).toBe(false);
    expect(isAllowedNodeProxyPath(NODE_MUTUAL_REGISTER_PATH)).toBe(false);
    expect(isAllowedNodeProxyPath('/api/nodes/inbound-peers')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/nodes/node_1/proxy/api/sessions')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/nodes/tunnel')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/lark/agent-tools/send')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/desktop/instance')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/system/openers')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/system/open-path')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/share/abc')).toBe(false);
    expect(isAllowedNodeProxyPath('/etc/passwd')).toBe(false);
    expect(isAllowedNodeProxyPath('http://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedNodeProxyPath('//evil.example/api/sessions')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/sessions/../auth/login')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/sessions/%2e%2e/auth/login')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/sessions/foo\\bar')).toBe(false);
  });

  it('restricts proxied WebSocket paths to session terminals', () => {
    expect(isAllowedNodeProxyWsPath('/api/sessions/ses_1/terminal')).toBe(true);
    expect(isAllowedNodeProxyWsPath('/api/sessions/ses_1/terminal?mode=shell')).toBe(true);
    expect(isAllowedNodeProxyWsPath('/api/nodes/tunnel')).toBe(false);
    expect(isAllowedNodeProxyWsPath('/api/sessions/ses_1/stream')).toBe(false);
    expect(isAllowedNodeProxyWsPath('/api/sessions/../nodes/tunnel')).toBe(false);
  });

  it('parses X-AgentDock-Hop strictly', () => {
    expect(parseNodeProxyHop(undefined)).toEqual({ valid: true, hop: 0 });
    expect(parseNodeProxyHop('')).toEqual({ valid: true, hop: 0 });
    expect(parseNodeProxyHop('0')).toEqual({ valid: true, hop: 0 });
    expect(parseNodeProxyHop('1')).toEqual({ valid: true, hop: 1 });
    expect(parseNodeProxyHop('-1').valid).toBe(false);
    expect(parseNodeProxyHop('abc').valid).toBe(false);
    expect(parseNodeProxyHop('1.5').valid).toBe(false);
  });

  it('normalizes node URLs and rejects embedded credentials or ?t= query strings', () => {
    expect(normalizeNodeBaseUrl('http://10.0.0.5:4310/')).toBe('http://10.0.0.5:4310');
    expect(normalizeNodeBaseUrl('https://hub.example.com/dock/')).toBe('https://hub.example.com/dock');
    expect(toNodeTunnelWsUrl('http://10.0.0.5:4310')).toBe('ws://10.0.0.5:4310/api/nodes/tunnel');
    expect(toNodeTunnelWsUrl('https://hub.example.com/dock/')).toBe('wss://hub.example.com/dock/api/nodes/tunnel');

    expect(() => normalizeNodeBaseUrl('http://10.0.0.5:4310/?t=master_secret')).toThrow();
    expect(() => normalizeNodeBaseUrl('http://user:pass@10.0.0.5:4310')).toThrow();
    expect(() => normalizeNodeBaseUrl('file:///etc/passwd')).toThrow();
  });

  it('builds mutual direct add and bidirectional reverse join CLI commands cleanly', () => {
    expect(buildDirectNodeAddCommand('http://192.168.1.50:4310/', 'adn_demo_1234', 'nas-q4', {
      mutual: true,
      selfUrl: 'http://192.168.1.10:4310/'
    })).toBe('agent-dock node add http://192.168.1.50:4310 --token adn_demo_1234 --name nas-q4 --mutual --self-url http://192.168.1.10:4310');

    expect(buildReverseNodeJoinCommand('https://hub.example.com/', 'adp_pair_1234', 'worker-sg', {
      bidirectional: true
    })).toBe('agent-dock node join https://hub.example.com --token adp_pair_1234 --name worker-sg --bidirectional');

    expect(buildReverseNodeJoinCommand('https://hub.example.com', 'adp_pair_1234')).toBe(
      'agent-dock node join https://hub.example.com --token adp_pair_1234'
    );
  });
});
