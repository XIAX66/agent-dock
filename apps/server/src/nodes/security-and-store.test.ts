import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '@agent-dock/agent-dock-storage';
import {
  buildDirectNodeAddCommand,
  isLoopbackNodeUrl
} from '@agent-dock/agent-dock-shared';
import { createCliProgram } from '../cli-program.js';
import { collectLanIpv4Candidates, NodeService } from './service.js';
import {
  extractInboundPeerMeta,
  extractNodeAuthToken,
  generateNodeToken,
  generatePairToken,
  hashNodeSecret,
  NodeJoinRateLimiter,
  redactNodeSecrets,
  sanitizeProxyRequestHeaders,
  sanitizeProxyResponseHeaders,
  tokenPrefixOf,
  verifyNodeSecretHash
} from './security.js';
import { NodeStore } from './store.js';

const tempDirs: string[] = [];
const stores: NodeStore[] = [];

function createTempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'agentdock-nodes-unit-'));
  tempDirs.push(dir);
  return join(dir, 'agentdock.db.nodes.db');
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('node federation security helpers', () => {
  it('hashes and verifies pairing/node tokens with SHA-256 + timingSafeEqual and redacts secrets', () => {
    const pair = generatePairToken();
    const nodeToken = generateNodeToken();
    expect(pair.startsWith('adp_')).toBe(true);
    expect(nodeToken.startsWith('adn_')).toBe(true);

    const pairHash = hashNodeSecret(pair);
    expect(verifyNodeSecretHash(pair, pairHash)).toBe(true);
    expect(verifyNodeSecretHash(`${pair}x`, pairHash)).toBe(false);
    expect(verifyNodeSecretHash(undefined, pairHash)).toBe(false);
    expect(verifyNodeSecretHash(pair, 'not-a-hex-hash')).toBe(false);
    expect(tokenPrefixOf(nodeToken)).toMatch(/^adn_.+…$/);

    const redacted = redactNodeSecrets(`join --token ${pair} node=${nodeToken} url=http://a/?t=master_12345`);
    expect(redacted).not.toContain(pair);
    expect(redacted).not.toContain(nodeToken);
    expect(redacted).not.toContain('master_12345');
    expect(redacted).toContain('adp_[REDACTED]');
    expect(redacted).toContain('adn_[REDACTED]');
    expect(redacted).toContain('?t=[REDACTED]');
  });

  it('extracts dedicated node tokens and strips sensitive headers across proxy boundaries', () => {
    const token = generateNodeToken();
    expect(extractNodeAuthToken({ 'x-agentdock-node-token': token })).toBe(token);
    expect(extractNodeAuthToken({ authorization: `Bearer ${token}` })).toBe(token);
    // 非 adn_ 前缀的 Bearer（如普通外部 token）不会被误当作节点令牌
    expect(extractNodeAuthToken({ authorization: 'Bearer some-other-token' })).toBeUndefined();

    const reqHeaders = sanitizeProxyRequestHeaders({
      accept: 'text/event-stream',
      'content-type': 'application/json',
      cookie: 'agentdock_web=master_secret',
      authorization: 'Bearer secret',
      'x-forwarded-for': '1.2.3.4',
      'sec-fetch-site': 'cross-site',
      'x-agentdock-node-token': token,
      'x-agentdock-spoke-internal': 'internal-secret',
      'x-agentdock-origin-node': 'ninst_spoof',
      'x-agentdock-origin-name': 'spoof-hub',
      'x-agentdock-origin-platform': 'darwin',
      'x-agentdock-origin-version': '0.5.0',
      'x-agentdock-origin-url': 'http://10.0.0.1:4310',
      host: 'hub.local:4310'
    });
    expect(reqHeaders).toEqual({
      accept: 'text/event-stream',
      'content-type': 'application/json'
    });

    const peerMeta = extractInboundPeerMeta({
      'x-agentdock-origin-node': 'ninst_hub_a',
      'x-agentdock-origin-name': encodeURIComponent('狮城主机 Hub\r\nInjected'),
      'x-agentdock-origin-platform': 'darwin',
      'x-agentdock-origin-version': '0.4.40',
      'x-agentdock-origin-url': 'http://192.168.1.24:4310/'
    });
    expect(peerMeta).toEqual({
      instanceId: 'ninst_hub_a',
      name: '狮城主机 Hub Injected',
      platform: 'darwin',
      version: '0.4.40',
      reachableUrl: 'http://192.168.1.24:4310'
    });

    // 携带 ?t= 凭证的非法 origin-url 必须被丢弃
    const badUrlMeta = extractInboundPeerMeta({
      'x-agentdock-origin-node': 'ninst_hub_b',
      'x-agentdock-origin-url': 'http://192.168.1.24:4310/?t=master_leak'
    });
    expect(badUrlMeta.reachableUrl).toBeUndefined();

    const resHeaders = sanitizeProxyResponseHeaders({
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': 'agentdock_web=evil',
      'transfer-encoding': 'chunked',
      'x-custom': 'ok'
    });
    expect(resHeaders).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'x-custom': 'ok'
    });
  });

  it('rate limits repeated join failures per IP window', () => {
    const limiter = new NodeJoinRateLimiter(3, 60_000);
    const t0 = 1_000_000;
    expect(limiter.isBlocked('10.0.0.1', t0)).toBe(false);
    limiter.recordFailure('10.0.0.1', t0);
    limiter.recordFailure('10.0.0.1', t0 + 100);
    expect(limiter.isBlocked('10.0.0.1', t0 + 200)).toBe(false);
    limiter.recordFailure('10.0.0.1', t0 + 300);
    expect(limiter.isBlocked('10.0.0.1', t0 + 400)).toBe(true);
    // Window expires cleanly
    expect(limiter.isBlocked('10.0.0.1', t0 + 61_000)).toBe(false);
  });
});

describe('NodeStore persistence and one-time pairing atomicity', () => {
  it('stores only SHA-256 hashes for pairings and access tokens and consumes pairings atomically', () => {
    const dbPath = createTempDbPath();
    const store = new NodeStore(dbPath);
    stores.push(store);

    const pairToken = generatePairToken();
    const pairHash = hashNodeSecret(pairToken);
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const pairing = store.createPairing({ tokenHash: pairHash, suggestedName: 'mac-mini', expiresAt });

    const accessToken = generateNodeToken();
    const accessHash = hashNodeSecret(accessToken);
    const createdToken = store.createAccessToken({ name: 'hub-sg', tokenHash: accessHash, tokenPrefix: tokenPrefixOf(accessToken) });

    // Confirm no plaintext pairing or access tokens exist anywhere in the SQLite tables
    const rawDb = openDatabase(dbPath);
    try {
      const pairingRow = rawDb.prepare('SELECT * FROM node_pairings WHERE id = ?').get(pairing.id) as Record<string, unknown>;
      expect(JSON.stringify(pairingRow)).not.toContain(pairToken);
      expect(pairingRow.token_hash).toBe(pairHash);

      const tokenRow = rawDb.prepare('SELECT * FROM node_access_tokens WHERE id = ?').get(createdToken.id) as Record<string, unknown>;
      expect(JSON.stringify(tokenRow)).not.toContain(accessToken);
      expect(tokenRow.token_hash).toBe(accessHash);
    } finally {
      rawDb.close();
    }

    // One-time atomic consumption: second attempt must fail
    expect(store.consumePairing(pairing.id, 'node_1')).toBe(true);
    expect(store.consumePairing(pairing.id, 'node_2')).toBe(false);

    // Revoking access token hides it from active lookup
    expect(store.findActiveAccessTokenByHash(accessHash)?.id).toBe(createdToken.id);
    expect(store.revokeAccessToken(createdToken.id)).toBe(true);
    expect(store.findActiveAccessTokenByHash(accessHash)).toBeUndefined();
  });

  it('persists remote task bindings and undelivered reports cleanly', () => {
    const store = new NodeStore(':memory:');
    stores.push(store);

    store.saveRemoteTaskBinding({ sessionId: 'ses_remote_1', hubTaskId: 'atask_hub_1', hubInstanceId: 'ninst_hub' });
    expect(store.getRemoteTaskBinding('ses_remote_1')).toMatchObject({
      sessionId: 'ses_remote_1',
      hubTaskId: 'atask_hub_1',
      hubInstanceId: 'ninst_hub'
    });

    const r1 = store.addRemoteTaskReport({
      sessionId: 'ses_remote_1',
      taskId: 'atask_hub_1',
      reportKind: 'done',
      text: '已跑通测试',
      evidence: 'vitest 12 passed'
    });
    expect(store.listRemoteTaskReports('ses_remote_1', true)).toHaveLength(1);
    store.markRemoteTaskReportsDelivered([r1.id]);
    expect(store.listRemoteTaskReports('ses_remote_1', true)).toHaveLength(0);
    expect(store.listRemoteTaskReports('ses_remote_1', false)).toHaveLength(1);
  });
});

describe('CLI program wiring for node federation and cross-node tasks', () => {
  it('routes node subcommands and --node options to their handlers', async () => {
    const handlers = {
      nodeList: vi.fn(),
      nodeStatus: vi.fn(),
      nodePair: vi.fn(),
      nodeAdd: vi.fn(),
      nodeJoin: vi.fn(),
      nodeLeave: vi.fn(),
      nodeTest: vi.fn(),
      nodeRevoke: vi.fn(),
      nodeRemove: vi.fn(),
      nodeTokenCreate: vi.fn(),
      nodeTokenList: vi.fn(),
      nodeTokenRevoke: vi.fn(),
      taskStart: vi.fn(),
      taskPlan: vi.fn(),
      sessionList: vi.fn(),
      sessionShow: vi.fn()
    };
    const run = async (args: string[]) => {
      const program = createCliProgram('0.4.26', handlers);
      program.exitOverride();
      await program.parseAsync(['node', 'agent-dock', ...args]);
    };

    await run(['node', 'list', '--json']);
    expect(handlers.nodeList).toHaveBeenCalledWith(expect.objectContaining({ json: true }));

    await run(['node', 'pair', '--name', 'mac-studio', '--ttl', '30', '--hub-url', 'https://hub.example.com', '--bidirectional']);
    expect(handlers.nodePair).toHaveBeenCalledWith(expect.objectContaining({
      name: 'mac-studio',
      ttl: '30',
      hubUrl: 'https://hub.example.com',
      bidirectional: true
    }));

    await run(['node', 'add', 'http://10.0.0.9:4310', '--token', 'adn_secret1234', '--name', 'gpu-box', '--tag', 'gpu', '--mutual', '--self-url', 'http://10.0.0.2:4310']);
    expect(handlers.nodeAdd).toHaveBeenCalledWith('http://10.0.0.9:4310', expect.objectContaining({
      token: 'adn_secret1234',
      name: 'gpu-box',
      tag: ['gpu'],
      mutual: true,
      selfUrl: 'http://10.0.0.2:4310'
    }));

    await run(['node', 'join', 'https://hub.example.com', '--token', 'adp_pair1234', '--name', 'nas', '--bidirectional']);
    expect(handlers.nodeJoin).toHaveBeenCalledWith('https://hub.example.com', expect.objectContaining({
      token: 'adp_pair1234',
      name: 'nas',
      bidirectional: true
    }));

    await run(['node', 'leave', '--all']);
    expect(handlers.nodeLeave).toHaveBeenCalledWith(undefined, expect.objectContaining({ all: true }));

    await run(['node', 'token', 'create', '--name', 'hub-sg']);
    expect(handlers.nodeTokenCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'hub-sg' }));

    await run(['node', 'revoke', 'nas']);
    expect(handlers.nodeRevoke).toHaveBeenCalledWith('nas', expect.anything());

    await run(['node', 'remove', 'nas']);
    expect(handlers.nodeRemove).toHaveBeenCalledWith('nas', expect.anything());

    await run(['task', 'start', '--title', '远端构建', '--done-when', '构建绿', '--node', 'mac-studio', '--cwd', '/Users/me/app']);
    expect(handlers.taskStart).toHaveBeenCalledWith(undefined, expect.objectContaining({
      title: '远端构建',
      node: 'mac-studio',
      cwd: '/Users/me/app'
    }));

    await run(['session', 'list', '--all-nodes', '--json']);
    expect(handlers.sessionList).toHaveBeenCalledWith(expect.objectContaining({ allNodes: true, json: true }));

    await run(['session', 'show', 'ses_remote_1', '--node', 'mac-studio']);
    expect(handlers.sessionShow).toHaveBeenCalledWith('ses_remote_1', expect.objectContaining({ node: 'mac-studio' }));
  });
});

describe('Multi-Node v2 LAN IPv4 discovery, loopback guard, and direct add command', () => {
  it('detects loopback URLs accurately and accepts LAN/VPN/tcf public URLs', () => {
    expect(isLoopbackNodeUrl('http://localhost:4310')).toBe(true);
    expect(isLoopbackNodeUrl('http://127.0.0.1:4310')).toBe(true);
    expect(isLoopbackNodeUrl('http://127.0.1.1:4310')).toBe(true);
    expect(isLoopbackNodeUrl('http://[::1]:4310')).toBe(true);
    expect(isLoopbackNodeUrl('http://0.0.0.0:4310')).toBe(true);
    expect(isLoopbackNodeUrl('http://sub.localhost:4310')).toBe(true);

    expect(isLoopbackNodeUrl('http://192.168.1.24:4310')).toBe(false);
    expect(isLoopbackNodeUrl('http://100.88.12.5:4310')).toBe(false);
    expect(isLoopbackNodeUrl('https://cool-cat.trycloudflare.com')).toBe(false);
    expect(isLoopbackNodeUrl('https://sg-vps.example.com')).toBe(false);
    expect(isLoopbackNodeUrl('')).toBe(false);
  });

  it('collects and ranks LAN IPv4 candidates (LAN > VPN > public, physical NIC > docker/virtual, excludes loopback & link-local)', () => {
    const mockIfaces = {
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4' as const, mac: '02:42:ac:11:00:01', internal: false, cidr: '172.17.0.1/16' }],
      utun4: [{ address: '100.96.10.2', netmask: '255.192.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: false, cidr: '100.96.10.2/10' }],
      en0: [
        { address: 'fe80::1', netmask: 'ffff::', family: 'IPv6' as const, mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: 'fe80::1/64', scopeid: 4 },
        { address: '169.254.12.34', netmask: '255.255.0.0', family: 'IPv4' as const, mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '169.254.12.34/16' },
        { address: '192.168.1.24', netmask: '255.255.255.0', family: 'IPv4' as const, mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.1.24/24' }
      ],
      eth1: [{ address: '203.0.113.9', netmask: '255.255.255.0', family: 'IPv4' as const, mac: '11:22:33:44:55:66', internal: false, cidr: '203.0.113.9/24' }]
    };

    const candidates = collectLanIpv4Candidates(4310, mockIfaces);
    expect(candidates.map(c => [c.address, c.kind, c.url])).toEqual([
      ['192.168.1.24', 'lan', 'http://192.168.1.24:4310'],
      ['172.17.0.1', 'lan', 'http://172.17.0.1:4310'],
      ['100.96.10.2', 'vpn', 'http://100.96.10.2:4310'],
      ['203.0.113.9', 'public', 'http://203.0.113.9:4310']
    ]);
  });

  it('builds shell-safe direct node add commands and returns one-time addCommand from NodeService.createAccessToken without storing plaintext', async () => {
    expect(buildDirectNodeAddCommand('http://192.168.1.111:4310/', 'adn_secret_demo', 'nas-q4')).toBe(
      'agent-dock node add http://192.168.1.111:4310 --token adn_secret_demo --name nas-q4'
    );
    expect(buildDirectNodeAddCommand('http://192.168.1.111:4310', 'adn_secret_demo', 'my home mac')).toBe(
      "agent-dock node add http://192.168.1.111:4310 --token adn_secret_demo --name 'my home mac'"
    );

    const dbPath = createTempDbPath();
    const service = new NodeService({
      databaseUrl: dbPath,
      runtime: {
        listAgents: async () => [],
        listSessions: async () => [],
        onStatus: () => () => undefined
      },
      localApiBaseUrl: () => 'http://127.0.0.1:4408'
    });
    try {
      const identity = await service.getSelfIdentity();
      expect(identity.listenPort).toBe(4408);
      expect(Array.isArray(identity.lanAddresses)).toBe(true);

      const created = service.createAccessToken('mac-hub');
      expect(created.token.startsWith('adn_')).toBe(true);
      expect(created.recommendedUrl).toContain(':4408');
      expect(created.addCommand).toContain('agent-dock node add ');
      expect(created.addCommand).toContain(`--token ${created.token}`);

      // 列表态严禁泄露明文密钥或完整命令
      const listed = service.listAccessTokens();
      expect(listed).toHaveLength(1);
      expect(listed[0]!.tokenPrefix).toBe(created.tokenPrefix);
      expect('token' in listed[0]!).toBe(false);
      expect('addCommand' in listed[0]!).toBe(false);
    } finally {
      service.close();
    }
  });

  it('tracks Direct inbound peers with online/offline/expire TTL lifecycle and purges immediately on token revocation', async () => {
    const dbPath = createTempDbPath();
    const service = new NodeService({
      databaseUrl: dbPath,
      runtime: {
        listAgents: async () => [],
        listSessions: async () => [],
        onStatus: () => () => undefined
      },
      localApiBaseUrl: () => 'http://127.0.0.1:4429',
      inboundPeerOnlineTtlMs: 2_000,
      inboundPeerExpireMs: 5_000
    });
    try {
      const created = service.createAccessToken('sg-hub-token');
      const auth = service.authenticateInboundDirectToken(created.token, {
        instanceId: 'ninst_sg_hub',
        name: 'sg-hub',
        platform: 'darwin',
        version: '0.4.40',
        reachableUrl: 'http://192.168.1.24:4310'
      });
      expect(auth?.id).toBe(created.id);

      const t0 = Date.now();
      const onlinePeers = service.listInboundPeers(t0 + 500);
      expect(onlinePeers).toHaveLength(1);
      expect(onlinePeers[0]).toMatchObject({
        id: 'direct:ninst_sg_hub',
        name: 'sg-hub',
        transport: 'direct',
        status: 'online',
        platform: 'darwin',
        version: '0.4.40',
        accessTokenId: created.id,
        accessTokenName: 'sg-hub-token',
        accessTokenPrefix: created.tokenPrefix
      });
      // 严禁在入站对端对象中回显明文密钥
      expect(JSON.stringify(onlinePeers)).not.toContain(created.token);

      // 超过 online TTL 自动转为 offline
      const offlinePeers = service.listInboundPeers(t0 + 3_000);
      expect(offlinePeers).toHaveLength(1);
      expect(offlinePeers[0]!.status).toBe('offline');

      // 超过 expire TTL 自动彻底清理，不留幽灵节点
      const expiredPeers = service.listInboundPeers(t0 + 6_000);
      expect(expiredPeers).toEqual([]);

      // 重新心跳上线后吊销密钥 -> 立即清零
      service.authenticateInboundDirectToken(created.token, { instanceId: 'ninst_sg_hub', name: 'sg-hub' });
      expect(service.listInboundPeers()).toHaveLength(1);
      service.revokeAccessToken(created.id);
      expect(service.listInboundPeers()).toEqual([]);
    } finally {
      await service.close();
    }
  });
});
