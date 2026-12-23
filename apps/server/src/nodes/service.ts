import { hostname, homedir, networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import type { WebSocket } from 'ws';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import {
  buildDirectNodeAddCommand,
  buildReverseNodeJoinCommand,
  LOCAL_NODE_ID,
  makeId,
  NODE_ACCESS_TOKEN_PREFIX,
  NODE_AUTH_HEADER,
  NODE_HOP_HEADER,
  NODE_MUTUAL_REGISTER_PATH,
  NODE_ORIGIN_HEADER,
  NODE_PEER_NAME_HEADER,
  NODE_PEER_PLATFORM_HEADER,
  NODE_PEER_URL_HEADER,
  NODE_PEER_VERSION_HEADER,
  normalizeNodeBaseUrl,
  now,
  RuntimeError,
  sanitizeAgentTitle,
  type AggregatedSessionsResponse,
  type FederatedSessionItem,
  type NodeAccessTokenCreated,
  type NodeAccessTokenRecord,
  type NodeAgentSummary,
  type NodeCapabilities,
  type NodeDescriptor,
  type NodeInboundPeer,
  type NodeLanAddressCandidate,
  type NodeLarkBotSummary,
  type NodeMutualDirectResult,
  type NodePairingInfo,
  type NodePairingRecord,
  type NodeRemoteSessionStatusPayload,
  type NodeRemoteTaskReportPayload,
  type NodeSelfIdentity,
  type NodeSessionSummary,
  type NodeStatus,
  type Session,
  type SpokeHubLinkStatus
} from '@agent-dock/agent-dock-shared';
import { DirectHttpTransport } from './direct-transport.js';
import {
  generateInternalSpokeSecret,
  generateNodeToken,
  generatePairToken,
  hashNodeSecret,
  type InboundDirectPeerMeta,
  NodeJoinRateLimiter,
  redactNodeSecrets,
  timingSafeStringEqual,
  tokenPrefixOf,
  verifyNodeSecretHash
} from './security.js';
import {
  nodesDatabasePath,
  NodeStore,
  type RemoteTaskReportRecord,
  type StoredAccessTokenRecord,
  type StoredHubLinkRecord,
  type StoredNodeRecord
} from './store.js';
import { ReverseWsTunnelTransport } from './tunnel-transport.js';
import { SpokeTunnelClient } from './tunnel-client.js';
import type { NodeTransport } from './transport.js';

const SETTING_INSTANCE_ID = 'node.instance_id';
const SETTING_LOCAL_NAME = 'node.name';

export interface NodeChangeEvent {
  type: 'node.updated' | 'node.removed' | 'hub_link.updated';
  nodeId?: string;
  revision: number;
  timestamp: string;
}

export interface NodeServiceOptions {
  databaseUrl: string;
  runtime: Pick<AgentDockRuntime, 'listAgents' | 'listSessions' | 'onStatus'>;
  localApiBaseUrl: () => string;
  defaultCwd?: string;
  version?: string;
  listLarkBots?: () => Promise<NodeLarkBotSummary[]>;
  log?: { info(msg: string): void; warn(msg: string): void };
  /** 仅测试覆盖：控制 Spoke 重连退避、心跳与 Direct 巡检/入站 TTL 间隔。 */
  tunnelHeartbeatIntervalMs?: number;
  tunnelHeartbeatTimeoutMs?: number;
  spokeInitialReconnectMs?: number;
  spokeMaxReconnectMs?: number;
  spokeSyncIntervalMs?: number;
  directHealthIntervalMs?: number;
  inboundPeerOnlineTtlMs?: number;
  inboundPeerExpireMs?: number;
}

interface NodeLiveState {
  status: NodeStatus;
  latencyMs: number | null;
}

interface InboundPeerRecord {
  id: string;
  instanceId: string;
  name: string;
  platform?: string;
  version?: string;
  reachableUrl?: string;
  accessTokenId: string;
  accessTokenName: string;
  accessTokenPrefix: string;
  firstSeenAt: string;
  lastSeenAt: string;
  lastSeenMs: number;
  lastKnownOnline: boolean;
}

export interface ResolvedNodeTarget {
  id: string;
  name: string;
  capabilities?: NodeCapabilities;
  revokedAt?: string;
  isHubLink: boolean;
}

function fallbackHubDisplayName(hubUrl: string): string {
  try {
    const parsed = new URL(hubUrl);
    return parsed.host || hubUrl;
  } catch {
    return hubUrl;
  }
}

function classifyIpv4Kind(address: string): 'lan' | 'vpn' | 'public' {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return 'public';
  const [a, b] = parts;
  if (a === 192 && b === 168) return 'lan';
  if (a === 10) return 'lan';
  if (a === 172 && b! >= 16 && b! <= 31) return 'lan';
  if (a === 100 && b! >= 64 && b! <= 127) return 'vpn';
  return 'public';
}

function interfaceRank(name: string): number {
  const lower = name.toLowerCase();
  if (/^(en0|eth0|wlan0|wi-fi|ethernet)$/.test(lower)) return 0;
  if (/^(en\d+|eth\d+|wlan\d+|wlp|enp)/.test(lower)) return 1;
  if (/^(tailscale|utun|wg\d+|zt)/.test(lower)) return 2;
  if (/(docker|veth|br-|bridge|virbr|vbox|vmnet|awdl|llw|anpi)/.test(lower)) return 5;
  return 3;
}

/**
 * 采集本机非回环 IPv4 候选地址列表（按局域网物理网卡 -> VPN/Tailscale -> 公网优先级排序），
 * 用于节点互联向导一键替换 `localhost` 与直连密钥一键生成 `agent-dock node add` 命令。
 */
export function collectLanIpv4Candidates(
  port: number,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()
): NodeLanAddressCandidate[] {
  const resolvedPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 4310;
  const seen = new Set<string>();
  const scored: Array<{ candidate: NodeLanAddressCandidate; kindRank: number; ifaceRank: number }> = [];

  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      const family = String(info.family);
      if ((family !== 'IPv4' && family !== '4') || info.internal) continue;
      const address = info.address?.trim();
      if (!address || address === '0.0.0.0' || address.startsWith('127.') || address.startsWith('169.254.')) continue;
      if (seen.has(address)) continue;
      seen.add(address);

      const kind = classifyIpv4Kind(address);
      const kindRank = kind === 'lan' ? 0 : kind === 'vpn' ? 1 : 2;
      const hostPort = resolvedPort === 80 ? address : `${address}:${resolvedPort}`;
      scored.push({
        candidate: {
          address,
          interfaceName: ifaceName,
          url: `http://${hostPort}`,
          kind
        },
        kindRank,
        ifaceRank: interfaceRank(ifaceName)
      });
    }
  }

  scored.sort((left, right) => (
    left.kindRank - right.kindRank
    || left.ifaceRank - right.ifaceRank
    || left.candidate.address.localeCompare(right.candidate.address)
  ));
  return scored.map(item => item.candidate);
}

function toAgentSummaries(agents: Array<{ id: string; name: string; model?: string; disabled?: boolean; version?: string; protocol?: string }>): NodeAgentSummary[] {
  return agents.map(agent => ({
    id: agent.id,
    name: agent.name,
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.disabled ? { disabled: true } : {}),
    available: !agent.disabled,
    ...(agent.version ? { version: agent.version } : {}),
    ...(agent.protocol ? { protocol: agent.protocol } : {})
  }));
}

function toSessionSummary(session: Session, nodeId: string, nodeName: string): NodeSessionSummary {
  const title = session.customTitle?.trim()
    || (session.titleSource === 'user' ? session.title?.trim() : sanitizeAgentTitle(session.title))
    || sanitizeAgentTitle(session.agentTitle)
    || undefined;
  return {
    id: session.id,
    nodeId,
    nodeName,
    agentId: session.agentId,
    state: session.state,
    ...(session.interruptIntent ? { interruptIntent: session.interruptIntent } : {}),
    cwd: session.cwd,
    ...(session.model ? { model: session.model } : {}),
    ...(title ? { title } : {}),
    ...(session.source ? { source: session.source } : {}),
    ...(session.sourceId ? { sourceId: session.sourceId } : {}),
    ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
    ...(session.pinnedAt !== undefined ? { pinnedAt: session.pinnedAt } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.lastMessageAt !== undefined ? { lastMessageAt: session.lastMessageAt } : {}),
    ...(session.error ? { error: session.error } : {})
  };
}

export class NodeService {
  private readonly store: NodeStore;
  private readonly runtime: NodeServiceOptions['runtime'];
  private readonly localApiBaseUrl: () => string;
  private readonly defaultCwd?: string;
  private readonly version?: string;
  private readonly listLarkBots?: () => Promise<NodeLarkBotSummary[]>;
  private readonly log: { info(msg: string): void; warn(msg: string): void };
  private readonly internalSpokeSecret: string;
  private readonly localNodeInstanceIdValue: string;
  private readonly joinLimiter = new NodeJoinRateLimiter();

  private readonly tunnelHeartbeatIntervalMs: number;
  private readonly tunnelHeartbeatTimeoutMs: number;
  private readonly spokeInitialReconnectMs: number;
  private readonly spokeMaxReconnectMs: number;
  private readonly spokeSyncIntervalMs: number;
  private readonly directHealthIntervalMs: number;
  private readonly inboundPeerOnlineTtlMs: number;
  private readonly inboundPeerExpireMs: number;

  private readonly tunnelTransports = new Map<string, ReverseWsTunnelTransport>();
  private readonly directTransports = new Map<string, DirectHttpTransport>();
  private readonly liveStates = new Map<string, NodeLiveState>();
  private readonly spokeClients = new Map<string, SpokeTunnelClient>();
  private readonly inboundPeers = new Map<string, InboundPeerRecord>();

  private readonly changeListeners = new Set<(event: NodeChangeEvent) => void>();
  private readonly remoteStatusListeners = new Set<(nodeId: string, payload: NodeRemoteSessionStatusPayload) => void>();
  private readonly remoteReportListeners = new Set<(nodeId: string, payload: NodeRemoteTaskReportPayload) => void>();
  private readonly nodeReconnectListeners = new Set<(nodeId: string) => void>();

  private revision = 0;
  private started = false;
  private closed = false;
  private unsubscribeRuntimeStatus?: () => void;
  private directHealthTimer?: NodeJS.Timeout;
  private inboundPeerSweepTimer?: NodeJS.Timeout;
  private spokeSyncDebounceTimer?: NodeJS.Timeout;
  private hubSyncDebounceTimer?: NodeJS.Timeout;
  private readonly createdAt = now();

  constructor(options: NodeServiceOptions) {
    this.store = new NodeStore(nodesDatabasePath(options.databaseUrl));
    this.runtime = options.runtime;
    this.localApiBaseUrl = options.localApiBaseUrl;
    this.defaultCwd = options.defaultCwd;
    this.version = options.version;
    this.listLarkBots = options.listLarkBots;
    this.log = options.log ?? { info: () => undefined, warn: message => console.warn(String(message)) };
    this.internalSpokeSecret = generateInternalSpokeSecret();
    this.tunnelHeartbeatIntervalMs = options.tunnelHeartbeatIntervalMs ?? 20_000;
    this.tunnelHeartbeatTimeoutMs = options.tunnelHeartbeatTimeoutMs ?? 10_000;
    this.spokeInitialReconnectMs = options.spokeInitialReconnectMs ?? 1_000;
    this.spokeMaxReconnectMs = options.spokeMaxReconnectMs ?? 30_000;
    this.spokeSyncIntervalMs = options.spokeSyncIntervalMs ?? 30_000;
    this.directHealthIntervalMs = options.directHealthIntervalMs ?? 45_000;
    this.inboundPeerOnlineTtlMs = options.inboundPeerOnlineTtlMs ?? 120_000;
    this.inboundPeerExpireMs = Math.max(
      this.inboundPeerOnlineTtlMs,
      options.inboundPeerExpireMs ?? 10 * 60_000
    );

    let instanceId = this.store.getSetting(SETTING_INSTANCE_ID)?.trim();
    if (!instanceId) {
      instanceId = makeId('ninst');
      this.store.setSetting(SETTING_INSTANCE_ID, instanceId);
    }
    this.localNodeInstanceIdValue = instanceId;
  }

  get localNodeInstanceId(): string {
    return this.localNodeInstanceIdValue;
  }

  get localNodeName(): string {
    return this.store.getSetting(SETTING_LOCAL_NAME)?.trim() || hostname() || 'local';
  }

  setLocalNodeName(name: string): string {
    const trimmed = name.trim();
    if (!trimmed) throw new RuntimeError('INVALID_NODE_NAME', '节点名称不能为空', 400);
    this.store.setSetting(SETTING_LOCAL_NAME, trimmed);
    this.emitChange('node.updated', LOCAL_NODE_ID);
    this.scheduleHubBidirectionalSync();
    return trimmed;
  }

  verifyInternalSpokeSecret(candidate: string | undefined): boolean {
    return timingSafeStringEqual(candidate, this.internalSpokeSecret);
  }

  authenticateInboundDirectToken(
    token: string | undefined,
    peerMeta?: InboundDirectPeerMeta
  ): StoredAccessTokenRecord | undefined {
    if (!token?.trim()) return undefined;
    const hashed = hashNodeSecret(token.trim());
    const stored = this.store.findActiveAccessTokenByHash(hashed);
    if (!stored || stored.revokedAt) return undefined;
    if (!verifyNodeSecretHash(token.trim(), stored.tokenHash)) return undefined;
    this.store.touchAccessToken(stored.id);
    this.recordInboundDirectPeer(stored, peerMeta);
    return stored;
  }

  verifyInboundDirectToken(token: string | undefined, peerMeta?: InboundDirectPeerMeta): boolean {
    return Boolean(this.authenticateInboundDirectToken(token, peerMeta));
  }

  private recordInboundDirectPeer(token: StoredAccessTokenRecord, peerMeta?: InboundDirectPeerMeta): void {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const instanceId = peerMeta?.instanceId?.trim() || `token:${token.id}`;
    const key = `direct:${instanceId}`;
    const existing = this.inboundPeers.get(key);
    const nextName = peerMeta?.name?.trim() || existing?.name || token.name || instanceId;
    const nextPlatform = peerMeta?.platform?.trim() || existing?.platform;
    const nextVersion = peerMeta?.version?.trim() || existing?.version;
    const nextReachableUrl = peerMeta?.reachableUrl?.trim() || existing?.reachableUrl;

    const changed = !existing
      || !existing.lastKnownOnline
      || existing.name !== nextName
      || existing.platform !== nextPlatform
      || existing.version !== nextVersion
      || existing.reachableUrl !== nextReachableUrl
      || existing.accessTokenId !== token.id;

    this.inboundPeers.set(key, {
      id: key,
      instanceId,
      name: nextName,
      ...(nextPlatform ? { platform: nextPlatform } : {}),
      ...(nextVersion ? { version: nextVersion } : {}),
      ...(nextReachableUrl ? { reachableUrl: nextReachableUrl } : {}),
      accessTokenId: token.id,
      accessTokenName: token.name,
      accessTokenPrefix: token.tokenPrefix,
      firstSeenAt: existing?.firstSeenAt ?? nowIso,
      lastSeenAt: nowIso,
      lastSeenMs: nowMs,
      lastKnownOnline: true
    });

    if (changed) {
      this.emitChange('node.updated');
    }
  }

  listInboundPeers(nowMs = Date.now()): NodeInboundPeer[] {
    const items: NodeInboundPeer[] = [];
    for (const [key, entry] of this.inboundPeers) {
      const ageMs = Math.max(0, nowMs - entry.lastSeenMs);
      if (ageMs > this.inboundPeerExpireMs) {
        this.inboundPeers.delete(key);
        continue;
      }
      const online = ageMs <= this.inboundPeerOnlineTtlMs;
      entry.lastKnownOnline = online;
      items.push({
        id: entry.id,
        instanceId: entry.instanceId,
        name: entry.name,
        transport: 'direct',
        status: online ? 'online' : 'offline',
        ...(entry.platform ? { platform: entry.platform } : {}),
        ...(entry.version ? { version: entry.version } : {}),
        ...(entry.reachableUrl ? { reachableUrl: entry.reachableUrl } : {}),
        accessTokenId: entry.accessTokenId,
        accessTokenName: entry.accessTokenName,
        accessTokenPrefix: entry.accessTokenPrefix,
        firstSeenAt: entry.firstSeenAt,
        lastSeenAt: entry.lastSeenAt
      });
    }
    return items.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'online' ? -1 : 1;
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    });
  }

  private sweepInboundPeers(): void {
    if (this.closed || this.inboundPeers.size === 0) return;
    const nowMs = Date.now();
    let changed = false;
    for (const [key, entry] of this.inboundPeers) {
      const ageMs = Math.max(0, nowMs - entry.lastSeenMs);
      if (ageMs > this.inboundPeerExpireMs) {
        this.inboundPeers.delete(key);
        changed = true;
        continue;
      }
      const online = ageMs <= this.inboundPeerOnlineTtlMs;
      if (online !== entry.lastKnownOnline) {
        entry.lastKnownOnline = online;
        changed = true;
      }
    }
    if (changed) {
      this.emitChange('node.updated');
    }
  }

  private getLocalDirectPeerMeta() {
    const lanAddresses = this.getLanIpv4Candidates();
    return {
      instanceId: this.localNodeInstanceId,
      name: this.localNodeName,
      platform: process.platform,
      ...(this.version ? { version: this.version } : {}),
      ...(lanAddresses[0]?.url ? { reachableUrl: lanAddresses[0].url } : {})
    };
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;

    // 1. 恢复 Spoke 持久化出站隧道（daemon 重启自动重连）
    for (const link of this.store.listHubLinks()) {
      if (link.revokedAt) continue;
      this.ensureSpokeClient(link).start();
    }

    // 2. 初始化已保存的 Direct 节点连接，并在后台异步探测一次连通与延迟
    for (const node of this.store.listNodes()) {
      if (node.transport === 'direct' && !node.revokedAt && node.url && node.outboundToken) {
        this.ensureDirectTransport(node);
        void this.probeDirectNode(node.id).catch(() => undefined);
      }
    }

    // 3. 监听本机 runtime 会话状态变更：Spoke 实时推送到 Hub，双向 Hub 也实时推送给已授权的 Spoke
    if (typeof this.runtime.onStatus === 'function') {
      this.unsubscribeRuntimeStatus = this.runtime.onStatus(event => {
        if (this.closed) return;
        const hasSpoke = this.spokeClients.size > 0;
        const hasBidirectionalTunnels = Array.from(this.tunnelTransports.values()).some(
          transport => transport.isConnected() && transport.bidirectional
        );
        if (!hasSpoke && !hasBidirectionalTunnels) return;
        const payload: NodeRemoteSessionStatusPayload = {
          sessionId: event.sessionId,
          state: event.state,
          ...(event.error ? { error: event.error } : {}),
          ...(event.interruptIntent ? { interruptIntent: event.interruptIntent } : {}),
          ...(event.queued !== undefined ? { queued: event.queued } : {}),
          timestamp: now()
        };
        if (hasSpoke) {
          for (const client of this.spokeClients.values()) {
            if (client.isConnected()) {
              client.pushEvent('session_status', payload as unknown as Record<string, unknown>);
            }
          }
          this.scheduleSpokeSync();
        }
        if (hasBidirectionalTunnels) {
          for (const transport of this.tunnelTransports.values()) {
            if (transport.isConnected() && transport.bidirectional) {
              transport.pushEvent('session_status', payload as unknown as Record<string, unknown>);
            }
          }
          this.scheduleHubBidirectionalSync();
        }
      });
    }

    // 4. 定期巡检 Direct 节点连通与离线缓存刷新
    if (this.directHealthIntervalMs > 0) {
      this.directHealthTimer = setInterval(() => {
        void this.probeAllDirectNodes();
      }, this.directHealthIntervalMs);
      this.directHealthTimer.unref();
    }

    // 5. 定期清理过期的 Direct 入站控制端在线态（超时自动离线/清理）
    if (this.inboundPeerOnlineTtlMs > 0) {
      const sweepIntervalMs = Math.min(30_000, Math.max(50, Math.floor(this.inboundPeerOnlineTtlMs / 2)));
      this.inboundPeerSweepTimer = setInterval(() => {
        this.sweepInboundPeers();
      }, sweepIntervalMs);
      this.inboundPeerSweepTimer.unref();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.directHealthTimer) {
      clearInterval(this.directHealthTimer);
      this.directHealthTimer = undefined;
    }
    if (this.inboundPeerSweepTimer) {
      clearInterval(this.inboundPeerSweepTimer);
      this.inboundPeerSweepTimer = undefined;
    }
    if (this.spokeSyncDebounceTimer) {
      clearTimeout(this.spokeSyncDebounceTimer);
      this.spokeSyncDebounceTimer = undefined;
    }
    if (this.hubSyncDebounceTimer) {
      clearTimeout(this.hubSyncDebounceTimer);
      this.hubSyncDebounceTimer = undefined;
    }
    this.unsubscribeRuntimeStatus?.();
    this.unsubscribeRuntimeStatus = undefined;

    for (const client of this.spokeClients.values()) {
      try { client.stop(); } catch { /* ignore */ }
    }
    this.spokeClients.clear();

    for (const transport of this.tunnelTransports.values()) {
      try { transport.close('hub_shutdown'); } catch { /* ignore */ }
    }
    this.tunnelTransports.clear();

    for (const transport of this.directTransports.values()) {
      try { transport.close(); } catch { /* ignore */ }
    }
    this.directTransports.clear();
    this.inboundPeers.clear();

    this.changeListeners.clear();
    this.remoteStatusListeners.clear();
    this.remoteReportListeners.clear();
    this.nodeReconnectListeners.clear();
    this.store.close();
  }

  // ---- subscriptions ----

  subscribe(listener: (event: NodeChangeEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  onRemoteSessionStatus(listener: (nodeId: string, payload: NodeRemoteSessionStatusPayload) => void): () => void {
    this.remoteStatusListeners.add(listener);
    return () => { this.remoteStatusListeners.delete(listener); };
  }

  onRemoteTaskReport(listener: (nodeId: string, payload: NodeRemoteTaskReportPayload) => void): () => void {
    this.remoteReportListeners.add(listener);
    return () => { this.remoteReportListeners.delete(listener); };
  }

  onNodeReconnected(listener: (nodeId: string) => void): () => void {
    this.nodeReconnectListeners.add(listener);
    return () => { this.nodeReconnectListeners.delete(listener); };
  }

  private emitChange(type: NodeChangeEvent['type'], nodeId?: string): void {
    this.revision += 1;
    const event: NodeChangeEvent = {
      type,
      ...(nodeId ? { nodeId } : {}),
      revision: this.revision,
      timestamp: now()
    };
    for (const listener of this.changeListeners) {
      try { listener(event); } catch { /* ignore */ }
    }
  }

  private scheduleSpokeSync(): void {
    if (this.spokeSyncDebounceTimer || this.closed) return;
    this.spokeSyncDebounceTimer = setTimeout(() => {
      this.spokeSyncDebounceTimer = undefined;
      for (const client of this.spokeClients.values()) {
        if (client.isConnected()) void client.pushSyncNow();
      }
    }, 300);
    this.spokeSyncDebounceTimer.unref();
  }

  private scheduleHubBidirectionalSync(): void {
    if (this.hubSyncDebounceTimer || this.closed) return;
    this.hubSyncDebounceTimer = setTimeout(() => {
      this.hubSyncDebounceTimer = undefined;
      void this.pushHubBidirectionalSyncNow();
    }, 300);
    this.hubSyncDebounceTimer.unref();
  }

  private async pushHubBidirectionalSyncNow(): Promise<void> {
    if (this.closed) return;
    const targets = Array.from(this.tunnelTransports.values()).filter(t => t.isConnected() && t.bidirectional);
    if (!targets.length) return;
    try {
      const [capabilities, sessions] = await Promise.all([
        this.collectLocalCapabilities(),
        this.collectLocalSessionSummaries(LOCAL_NODE_ID, this.localNodeName)
      ]);
      for (const transport of targets) {
        transport.pushSync({ nodeName: this.localNodeName, capabilities, sessions });
      }
    } catch {
      /* ignore transient hub sync error */
    }
  }

  // ---- local identity & capabilities ----

  async collectLocalCapabilities(): Promise<NodeCapabilities> {
    const [agents, larkBots] = await Promise.all([
      this.runtime.listAgents(true).catch(() => []),
      this.listLarkBots ? this.listLarkBots().catch(() => []) : Promise.resolve([])
    ]);
    return {
      ...(this.version ? { version: this.version } : {}),
      platform: process.platform,
      arch: process.arch,
      hostname: hostname(),
      ...(this.defaultCwd ? { defaultCwd: this.defaultCwd } : {}),
      homeDirectory: homedir(),
      agents: toAgentSummaries(agents),
      larkConfigured: larkBots.length > 0,
      larkBots
    };
  }

  async collectLocalSessionSummaries(nodeId = LOCAL_NODE_ID, nodeName = this.localNodeName): Promise<NodeSessionSummary[]> {
    const sessions = await this.runtime.listSessions().catch(() => []);
    return sessions.map(session => toSessionSummary(session, nodeId, nodeName));
  }

  private getListenPort(): number {
    try {
      const parsed = new URL(this.localApiBaseUrl());
      if (parsed.port) {
        const numeric = Number(parsed.port);
        if (Number.isInteger(numeric) && numeric > 0 && numeric <= 65535) return numeric;
      }
      return parsed.protocol === 'https:' ? 443 : 80;
    } catch {
      return 4310;
    }
  }

  getLanIpv4Candidates(): NodeLanAddressCandidate[] {
    return collectLanIpv4Candidates(this.getListenPort());
  }

  async getSelfIdentity(): Promise<NodeSelfIdentity> {
    const capabilities = await this.collectLocalCapabilities();
    const activeTokens = this.store.listAccessTokens().filter(token => !token.revokedAt);
    const listenPort = this.getListenPort();
    const lanAddresses = collectLanIpv4Candidates(listenPort);
    const recommendedDirectUrl = lanAddresses[0]?.url;
    return {
      instanceId: this.localNodeInstanceId,
      name: this.localNodeName,
      platform: capabilities.platform,
      arch: capabilities.arch,
      hostname: capabilities.hostname,
      ...(capabilities.version ? { version: capabilities.version } : {}),
      ...(capabilities.defaultCwd ? { defaultCwd: capabilities.defaultCwd } : {}),
      ...(capabilities.homeDirectory ? { homeDirectory: capabilities.homeDirectory } : {}),
      listenPort,
      lanAddresses,
      ...(recommendedDirectUrl ? { recommendedDirectUrl } : {}),
      agents: capabilities.agents,
      larkConfigured: Boolean(capabilities.larkConfigured),
      larkBots: capabilities.larkBots ?? [],
      hubLinks: this.listHubLinks(),
      inboundPeers: this.listInboundPeers(),
      issuedDirectTokensCount: activeTokens.length
    };
  }

  async getLocalDescriptor(): Promise<NodeDescriptor> {
    const [capabilities, sessions] = await Promise.all([
      this.collectLocalCapabilities(),
      this.runtime.listSessions().catch(() => [])
    ]);
    return {
      id: LOCAL_NODE_ID,
      name: this.localNodeName,
      isLocal: true,
      transport: 'local',
      status: 'online',
      remoteInstanceId: this.localNodeInstanceId,
      latencyMs: 0,
      lastSeenAt: now(),
      connectedAt: this.createdAt,
      lastError: null,
      capabilities,
      cachedSessionCount: sessions.length,
      tags: ['local'],
      revokedAt: null,
      createdAt: this.createdAt,
      updatedAt: now()
    };
  }

  private toNodeDescriptor(record: StoredNodeRecord): NodeDescriptor {
    let status: NodeStatus;
    let latencyMs: number | null = null;
    if (record.revokedAt) {
      status = 'revoked';
    } else if (record.transport === 'tunnel') {
      const tunnel = this.tunnelTransports.get(record.id);
      status = tunnel?.isConnected() ? 'online' : 'offline';
      latencyMs = tunnel?.latencyMs ?? this.liveStates.get(record.id)?.latencyMs ?? null;
    } else {
      const live = this.liveStates.get(record.id);
      const direct = this.directTransports.get(record.id);
      if (live) {
        status = live.status;
        latencyMs = live.latencyMs;
      } else if (direct?.isConnected()) {
        status = 'online';
      } else {
        status = record.lastSeenAt && !record.lastError ? 'online' : 'offline';
      }
    }
    return {
      id: record.id,
      name: record.name,
      isLocal: false,
      transport: record.transport,
      status,
      ...(record.bidirectional ? { bidirectional: true } : {}),
      ...(record.url ? { url: record.url } : {}),
      remoteInstanceId: record.remoteInstanceId ?? null,
      latencyMs,
      lastSeenAt: record.lastSeenAt ?? null,
      connectedAt: record.connectedAt ?? null,
      lastError: record.lastError ?? null,
      capabilities: record.capabilities ?? null,
      cachedSessionCount: record.cachedSessions.length,
      tags: record.tags,
      revokedAt: record.revokedAt ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt
    };
  }

  private toBidirectionalHubDescriptor(link: StoredHubLinkRecord): NodeDescriptor {
    const client = this.spokeClients.get(link.id);
    const live = client?.getStatus();
    let status: NodeStatus;
    if (link.revokedAt || live?.status === 'revoked') {
      status = 'revoked';
    } else if (live?.status === 'connected') {
      status = 'online';
    } else if (live?.status === 'connecting' || live?.status === 'reconnecting') {
      status = 'connecting';
    } else {
      status = 'offline';
    }
    return {
      id: link.id,
      name: live?.hubName || link.hubName || fallbackHubDisplayName(link.hubUrl),
      isLocal: false,
      transport: 'tunnel',
      status,
      bidirectional: true,
      hubLinkId: link.id,
      url: link.hubUrl,
      remoteInstanceId: live?.hubInstanceId ?? link.hubInstanceId ?? null,
      latencyMs: live?.latencyMs ?? null,
      lastSeenAt: live?.lastHeartbeatAt ?? live?.lastSeenAt ?? link.lastSeenAt ?? null,
      connectedAt: live?.connectedAt ?? null,
      lastError: live?.lastError ?? null,
      capabilities: live?.hubCapabilities ?? link.hubCapabilities ?? null,
      cachedSessionCount: link.hubCachedSessions.length,
      tags: ['hub', 'bidirectional'],
      revokedAt: link.revokedAt ?? null,
      createdAt: link.createdAt,
      updatedAt: link.updatedAt
    };
  }

  private listBidirectionalHubLinks(): StoredHubLinkRecord[] {
    return this.store.listHubLinks().filter(link => link.bidirectional && !link.revokedAt);
  }

  resolveBidirectionalHubLink(idOrName: string): StoredHubLinkRecord | undefined {
    const key = idOrName.trim();
    if (!key) return undefined;
    const links = this.store.listHubLinks().filter(link => link.bidirectional);
    const exactId = links.find(link => link.id === key || link.hubInstanceId === key);
    if (exactId) return exactId;
    const exactName = links.find(link => (link.hubName || fallbackHubDisplayName(link.hubUrl)) === key);
    if (exactName) return exactName;
    const lower = key.toLowerCase();
    const ciMatches = links.filter(link => (link.hubName || fallbackHubDisplayName(link.hubUrl)).toLowerCase() === lower);
    return ciMatches.length === 1 ? ciMatches[0] : undefined;
  }

  resolveNodeTarget(idOrName: string): ResolvedNodeTarget | undefined {
    const record = this.resolveRemoteNode(idOrName);
    if (record) {
      return {
        id: record.id,
        name: record.name,
        capabilities: record.capabilities,
        revokedAt: record.revokedAt,
        isHubLink: false
      };
    }
    const link = this.resolveBidirectionalHubLink(idOrName);
    if (!link) return undefined;
    const live = this.spokeClients.get(link.id)?.getStatus();
    return {
      id: link.id,
      name: live?.hubName || link.hubName || fallbackHubDisplayName(link.hubUrl),
      capabilities: live?.hubCapabilities ?? link.hubCapabilities,
      revokedAt: link.revokedAt,
      isHubLink: true
    };
  }

  listRemoteNodes(): NodeDescriptor[] {
    const storedNodes = this.store.listNodes().map(record => this.toNodeDescriptor(record));
    const hubNodes = this.listBidirectionalHubLinks().map(link => this.toBidirectionalHubDescriptor(link));
    return [...storedNodes, ...hubNodes]
      .sort((a, b) => {
        const rank = (status: NodeStatus) => (status === 'online' ? 0 : status === 'connecting' ? 1 : status === 'offline' ? 2 : 3);
        const diff = rank(a.status) - rank(b.status);
        return diff !== 0 ? diff : a.name.localeCompare(b.name);
      });
  }

  async listNodes(): Promise<NodeDescriptor[]> {
    const local = await this.getLocalDescriptor();
    return [local, ...this.listRemoteNodes()];
  }

  resolveRemoteNode(idOrName: string): StoredNodeRecord | undefined {
    const key = idOrName.trim();
    if (!key) return undefined;
    return this.store.getNode(key) ?? this.store.findNodeByName(key);
  }

  async getNodeDetail(idOrName: string): Promise<{ node: NodeDescriptor; cachedSessions: NodeSessionSummary[] }> {
    const key = idOrName.trim();
    if (key === LOCAL_NODE_ID || key.toLowerCase() === this.localNodeName.toLowerCase()) {
      const [local, sessions] = await Promise.all([
        this.getLocalDescriptor(),
        this.collectLocalSessionSummaries()
      ]);
      return { node: local, cachedSessions: sessions };
    }
    const record = this.resolveRemoteNode(key);
    if (record) {
      return { node: this.toNodeDescriptor(record), cachedSessions: record.cachedSessions };
    }
    const hubLink = this.resolveBidirectionalHubLink(key);
    if (hubLink && !hubLink.revokedAt) {
      return { node: this.toBidirectionalHubDescriptor(hubLink), cachedSessions: hubLink.hubCachedSessions };
    }
    throw new RuntimeError('NODE_NOT_FOUND', `未找到节点：${key}`, 404);
  }

  async updateNode(idOrName: string, patch: { name?: string; tags?: string[]; bidirectional?: boolean }): Promise<NodeDescriptor> {
    const key = idOrName.trim();
    if (key === LOCAL_NODE_ID) {
      if (patch.name !== undefined) this.setLocalNodeName(patch.name);
      return await this.getLocalDescriptor();
    }
    const record = this.resolveRemoteNode(key);
    if (!record) {
      const hubLink = this.resolveBidirectionalHubLink(key);
      if (hubLink && !hubLink.revokedAt) {
        if (patch.bidirectional !== undefined) {
          throw new RuntimeError('INVALID_NODE_INPUT', '双向互通权限需在 Hub 端管理；如需解除连接请退出该 Hub 隧道', 400);
        }
        if (patch.name !== undefined) {
          const trimmed = patch.name.trim();
          if (!trimmed) throw new RuntimeError('INVALID_NODE_NAME', '节点名称不能为空', 400);
          const updatedLink = this.store.updateHubLinkMetadata(hubLink.id, { hubName: trimmed }) ?? hubLink;
          this.emitChange('node.updated', hubLink.id);
          return this.toBidirectionalHubDescriptor(updatedLink);
        }
        return this.toBidirectionalHubDescriptor(hubLink);
      }
      throw new RuntimeError('NODE_NOT_FOUND', `未找到节点：${key}`, 404);
    }
    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (!trimmed) throw new RuntimeError('INVALID_NODE_NAME', '节点名称不能为空', 400);
      record.name = trimmed;
    }
    if (patch.tags !== undefined) {
      record.tags = [...new Set(patch.tags.map(tag => tag.trim()).filter(Boolean))];
    }
    let bidirectionalChanged = false;
    if (patch.bidirectional !== undefined) {
      if (record.transport !== 'tunnel') {
        throw new RuntimeError('INVALID_NODE_INPUT', '仅反向隧道节点支持在线切换双向互通授权', 400);
      }
      const nextBi = Boolean(patch.bidirectional);
      if (Boolean(record.bidirectional) !== nextBi) {
        record.bidirectional = nextBi;
        bidirectionalChanged = true;
      }
    }
    this.store.saveNode(record);
    if (bidirectionalChanged) {
      const transport = this.tunnelTransports.get(record.id);
      if (transport?.isConnected()) {
        if (record.bidirectional) {
          const [capabilities, sessions] = await Promise.all([
            this.collectLocalCapabilities().catch(() => undefined),
            this.collectLocalSessionSummaries(LOCAL_NODE_ID, this.localNodeName).catch(() => undefined)
          ]);
          transport.setBidirectional(true, {
            hubName: this.localNodeName,
            ...(capabilities ? { capabilities } : {}),
            ...(sessions ? { sessions } : {})
          });
        } else {
          transport.setBidirectional(false, { hubName: this.localNodeName });
        }
      }
    }
    this.emitChange('node.updated', record.id);
    return this.toNodeDescriptor(record);
  }

  // ---- pairing & reverse tunnel onboarding (Hub side) ----

  createPairing(input: { name?: string; ttlMinutes?: number; hubUrl?: string; bidirectional?: boolean } = {}): NodePairingInfo {
    const ttlMinutes = Math.min(24 * 60, Math.max(1, input.ttlMinutes ?? 15));
    const pairToken = generatePairToken();
    const tokenHash = hashNodeSecret(pairToken);
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
    const suggestedName = input.name?.trim() || undefined;
    const hubUrl = input.hubUrl?.trim() ? normalizeNodeBaseUrl(input.hubUrl) : undefined;
    const bidirectional = input.bidirectional === true;
    const record = this.store.createPairing({ tokenHash, suggestedName, bidirectional, expiresAt });
    const joinCommand = hubUrl
      ? buildReverseNodeJoinCommand(hubUrl, pairToken, suggestedName, { bidirectional })
      : `agent-dock node join <hub-url> --token ${pairToken}${suggestedName ? ` --name ${JSON.stringify(suggestedName)}` : ''}${bidirectional ? ' --bidirectional' : ''}`;
    return {
      pairId: record.id,
      pairToken,
      expiresAt: record.expiresAt,
      ...(suggestedName ? { suggestedName } : {}),
      ...(hubUrl ? { hubUrl } : {}),
      bidirectional,
      joinCommand
    };
  }

  listPairings(): NodePairingRecord[] {
    return this.store.listPairings(true).map(({ tokenHash: _hash, ...pub }) => pub);
  }

  revokePairing(pairId: string): { revoked: boolean; pairId: string } {
    const revoked = this.store.revokePairing(pairId);
    if (!revoked) throw new RuntimeError('PAIRING_NOT_FOUND', `配对码不存在或已失效：${pairId}`, 404);
    return { revoked: true, pairId };
  }

  acceptSpokeJoin(
    input: { pairToken: string; name?: string; instanceId: string; capabilities?: NodeCapabilities; bidirectional?: boolean },
    clientIp = 'unknown'
  ): { nodeId: string; nodeName: string; nodeToken: string; hubInstanceId: string; hubName: string; bidirectional: boolean } {
    if (this.joinLimiter.isBlocked(clientIp)) {
      throw new RuntimeError('TOO_MANY_ATTEMPTS', '配对尝试次数过多，请 10 分钟后再试', 429);
    }
    const pairToken = input.pairToken.trim();
    const instanceId = input.instanceId.trim();
    if (!pairToken) {
      this.joinLimiter.recordFailure(clientIp);
      throw new RuntimeError('INVALID_PAIRING_TOKEN', '配对码不能为空', 401);
    }
    if (instanceId === this.localNodeInstanceId) {
      throw new RuntimeError('NODE_SELF_LOOP', '禁止节点加入自身（检测到自环实例 ID）', 400);
    }

    const tokenHash = hashNodeSecret(pairToken);
    const pairing = this.store.findPairingByTokenHash(tokenHash);
    const nowIso = now();
    if (
      !pairing
      || !verifyNodeSecretHash(pairToken, pairing.tokenHash)
      || pairing.usedAt
      || pairing.revokedAt
      || pairing.expiresAt <= nowIso
    ) {
      this.joinLimiter.recordFailure(clientIp);
      throw new RuntimeError('INVALID_PAIRING_TOKEN', '配对码无效、已使用或已过期', 401);
    }

    // 严格遵守最小权限：未在 Hub 配对码显式开启 bidirectional 时，拒绝 Spoke 单方面要求双向授权
    if (input.bidirectional === true && !pairing.bidirectional) {
      throw new RuntimeError(
        'BIDIRECTIONAL_NOT_AUTHORIZED',
        '该配对码未开启双向互通授权，请在 Hub 上使用 --bidirectional 重新生成配对码',
        403
      );
    }
    const effectiveBidirectional = pairing.bidirectional && input.bidirectional !== false;

    const nodeToken = generateNodeToken();
    const nodeTokenHash = hashNodeSecret(nodeToken);
    const nodeName = input.name?.trim()
      || pairing.suggestedName?.trim()
      || input.capabilities?.hostname?.trim()
      || `node-${makeId('n').slice(-6)}`;

    const created = this.store.transaction(() => {
      const nodeId = makeId('node');
      const consumed = this.store.consumePairing(pairing.id, nodeId, nowIso);
      if (!consumed) {
        throw new RuntimeError('INVALID_PAIRING_TOKEN', '配对码已被使用或已过期', 401);
      }
      return this.store.createNode({
        id: nodeId,
        name: nodeName,
        transport: 'tunnel',
        tokenHash: nodeTokenHash,
        remoteInstanceId: instanceId,
        bidirectional: effectiveBidirectional,
        ...(input.capabilities ? { capabilities: input.capabilities } : {}),
        lastSeenAt: nowIso
      });
    });

    this.joinLimiter.reset(clientIp);
    this.emitChange('node.updated', created.id);
    return {
      nodeId: created.id,
      nodeName: created.name,
      nodeToken,
      hubInstanceId: this.localNodeInstanceId,
      hubName: this.localNodeName,
      bidirectional: effectiveBidirectional
    };
  }

  authenticateTunnelUpgrade(nodeId: string | undefined, token: string | undefined): StoredNodeRecord | undefined {
    const id = nodeId?.trim();
    const secret = token?.trim();
    if (!id || !secret) return undefined;
    const record = this.store.getNode(id);
    if (!record || record.transport !== 'tunnel' || record.revokedAt) return undefined;
    if (!verifyNodeSecretHash(secret, record.tokenHash)) return undefined;
    return record;
  }

  attachTunnelSocket(record: StoredNodeRecord, socket: WebSocket): ReverseWsTunnelTransport {
    const previous = this.tunnelTransports.get(record.id);
    if (previous) {
      this.tunnelTransports.delete(record.id);
      previous.close('replaced_by_new_tunnel');
    }

    const connectedAt = now();
    const transport = new ReverseWsTunnelTransport({
      nodeId: record.id,
      nodeName: record.name,
      hubInstanceId: this.localNodeInstanceId,
      hubName: this.localNodeName,
      socket,
      bidirectional: Boolean(record.bidirectional),
      localApiBaseUrl: this.localApiBaseUrl,
      internalSpokeSecret: this.internalSpokeSecret,
      collectHubWelcomeMeta: async () => {
        const [capabilities, sessions] = await Promise.all([
          this.collectLocalCapabilities(),
          this.collectLocalSessionSummaries(LOCAL_NODE_ID, this.localNodeName)
        ]);
        return {
          hubName: this.localNodeName,
          capabilities,
          sessions
        };
      },
      heartbeatIntervalMs: this.tunnelHeartbeatIntervalMs,
      heartbeatTimeoutMs: this.tunnelHeartbeatTimeoutMs,
      callbacks: {
        onHello: info => {
          if (info.instanceId === this.localNodeInstanceId) {
            this.log.warn(`拒绝自环隧道连接：${record.id}`);
            transport.revokeAndClose('检测到自环隧道连接');
            return;
          }
          const latest = this.store.getNode(record.id);
          const effectiveName = latest?.name ?? record.name;
          const sessions = info.sessions?.map(item => ({
            ...item,
            nodeId: record.id,
            nodeName: effectiveName,
            stale: false
          }));
          this.store.updateNodeMetadata(record.id, {
            remoteInstanceId: info.instanceId,
            capabilities: info.capabilities,
            ...(sessions ? { cachedSessions: sessions } : {}),
            lastSeenAt: now(),
            connectedAt,
            lastError: null
          });
          this.liveStates.set(record.id, { status: 'online', latencyMs: transport.latencyMs });
          this.emitChange('node.updated', record.id);
          for (const listener of this.nodeReconnectListeners) {
            try { listener(record.id); } catch { /* ignore */ }
          }
        },
        onSync: info => {
          if (this.closed) return;
          const latest = this.store.getNode(record.id);
          if (!latest || latest.revokedAt) return;
          const sessions = info.sessions?.map(item => ({
            ...item,
            nodeId: record.id,
            nodeName: latest.name,
            stale: false
          }));
          this.store.updateNodeMetadata(record.id, {
            ...(info.capabilities ? { capabilities: info.capabilities } : {}),
            ...(sessions ? { cachedSessions: sessions } : {}),
            lastSeenAt: now(),
            lastError: null
          });
          this.emitChange('node.updated', record.id);
        },
        onEvent: event => {
          if (event.kind === 'session_status') {
            const payload = event.payload as unknown as NodeRemoteSessionStatusPayload;
            if (payload && typeof payload.sessionId === 'string' && typeof payload.state === 'string') {
              for (const listener of this.remoteStatusListeners) {
                try { listener(record.id, payload); } catch { /* ignore */ }
              }
            }
          } else if (event.kind === 'task_report') {
            const payload = event.payload as unknown as NodeRemoteTaskReportPayload;
            if (payload && typeof payload.taskId === 'string' && typeof payload.sessionId === 'string') {
              for (const listener of this.remoteReportListeners) {
                try { listener(record.id, payload); } catch { /* ignore */ }
              }
            }
          }
        },
        onLatency: latencyMs => {
          this.liveStates.set(record.id, { status: 'online', latencyMs });
          this.store.updateNodeMetadata(record.id, { lastSeenAt: now(), lastError: null });
        },
        onDisconnected: reason => {
          if (this.tunnelTransports.get(record.id) === transport) {
            this.tunnelTransports.delete(record.id);
            const current = this.store.getNode(record.id);
            if (current && !current.revokedAt) {
              this.liveStates.set(record.id, { status: 'offline', latencyMs: null });
              this.store.updateNodeMetadata(record.id, { lastError: reason ?? '隧道已断开' });
              this.emitChange('node.updated', record.id);
            }
          }
        }
      }
    });

    this.tunnelTransports.set(record.id, transport);
    this.liveStates.set(record.id, { status: 'online', latencyMs: null });
    this.store.updateNodeMetadata(record.id, { lastSeenAt: connectedAt, connectedAt, lastError: null });
    this.emitChange('node.updated', record.id);
    return transport;
  }

  // ---- direct node onboarding (Hub side) ----

  async addDirectNode(input: {
    name?: string;
    url: string;
    token: string;
    tags?: string[];
    mutual?: boolean;
    selfUrl?: string;
  }): Promise<NodeDescriptor> {
    const result = await this.addDirectNodeWithMutual(input);
    return result.node;
  }

  async addDirectNodeWithMutual(input: {
    name?: string;
    url: string;
    token: string;
    tags?: string[];
    mutual?: boolean;
    selfUrl?: string;
  }): Promise<{ node: NodeDescriptor; mutual?: NodeMutualDirectResult }> {
    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeNodeBaseUrl(input.url);
    } catch (error) {
      throw new RuntimeError('INVALID_NODE_URL', error instanceof Error ? error.message : String(error), 400);
    }
    const token = input.token.trim();
    if (!token) throw new RuntimeError('INVALID_NODE_TOKEN', '直连节点密钥不能为空', 400);

    const probeTransport = new DirectHttpTransport({
      nodeId: 'probe',
      baseUrl: normalizedUrl,
      outboundToken: token,
      localNodeInstanceId: this.localNodeInstanceId,
      getLocalPeerMeta: () => this.getLocalDirectPeerMeta()
    });
    const pingResult = await probeTransport.ping(8_000);
    if (!pingResult.ok || !pingResult.identity) {
      probeTransport.close();
      const isLoop = pingResult.error?.includes('自环');
      const isAuth = pingResult.error?.includes('401') || pingResult.error?.includes('403') || pingResult.error?.includes('凭证') || pingResult.error?.includes('密钥');
      throw new RuntimeError(
        isLoop ? 'NODE_SELF_LOOP' : isAuth ? 'INVALID_NODE_TOKEN' : 'NODE_UNREACHABLE',
        pingResult.error || '无法连接目标直连节点',
        isLoop ? 400 : isAuth ? 401 : 502
      );
    }

    const identity = pingResult.identity;
    const nodeName = input.name?.trim() || identity.name || identity.hostname;
    const capabilities: NodeCapabilities = {
      ...(identity.version ? { version: identity.version } : {}),
      platform: identity.platform,
      arch: identity.arch,
      hostname: identity.hostname,
      ...(identity.defaultCwd ? { defaultCwd: identity.defaultCwd } : {}),
      ...(identity.homeDirectory ? { homeDirectory: identity.homeDirectory } : {}),
      agents: identity.agents,
      larkConfigured: identity.larkConfigured,
      larkBots: identity.larkBots
    };

    const stamp = now();
    const record = this.store.createNode({
      name: nodeName,
      transport: 'direct',
      url: normalizedUrl,
      outboundToken: token,
      remoteInstanceId: identity.instanceId,
      capabilities,
      tags: input.tags ?? [],
      lastSeenAt: stamp,
      connectedAt: stamp
    });

    // 最佳努力拉取初始会话摘要缓存
    try {
      const remoteSessions = await probeTransport.requestJson<Session[]>({
        method: 'GET',
        path: '/api/sessions',
        timeoutMs: 5_000
      });
      if (Array.isArray(remoteSessions)) {
        const summaries = remoteSessions.map(s => toSessionSummary(s, record.id, record.name));
        this.store.updateNodeMetadata(record.id, { cachedSessions: summaries });
      }
    } catch {
      /* ignore initial session cache failure */
    } finally {
      probeTransport.close();
    }

    this.ensureDirectTransport(record);
    this.liveStates.set(record.id, { status: 'online', latencyMs: pingResult.latencyMs });

    let mutualResult: NodeMutualDirectResult | undefined;
    if (input.mutual) {
      mutualResult = await this.performMutualDirectRegistration(record, normalizedUrl, token, input.selfUrl);
    }

    this.emitChange('node.updated', record.id);
    return {
      node: this.toNodeDescriptor(this.store.getNode(record.id)!),
      ...(mutualResult ? { mutual: mutualResult } : {})
    };
  }

  private async performMutualDirectRegistration(
    record: StoredNodeRecord,
    targetBaseUrl: string,
    outboundToken: string,
    explicitSelfUrl?: string
  ): Promise<NodeMutualDirectResult> {
    let selfUrl: string | undefined;
    if (explicitSelfUrl?.trim()) {
      try {
        selfUrl = normalizeNodeBaseUrl(explicitSelfUrl);
      } catch (error) {
        return {
          requested: true,
          registered: false,
          error: error instanceof Error ? error.message : String(error)
        };
      }
    } else {
      selfUrl = this.getLanIpv4Candidates()[0]?.url;
    }

    if (!selfUrl) {
      return {
        requested: true,
        registered: false,
        error: '未检测到本机局域网可达地址，请使用 --self-url 指定本机可访问地址'
      };
    }

    // 自动签发独立直连密钥（若反向注册失败必须立即吊销回滚，绝不遗留悬挂密钥）
    const minted = this.createAccessToken(`mutual:${record.name}`);
    const peerMeta = this.getLocalDirectPeerMeta();
    try {
      const response = await fetch(`${targetBaseUrl}${NODE_MUTUAL_REGISTER_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [NODE_AUTH_HEADER]: outboundToken,
          [NODE_HOP_HEADER]: '1',
          [NODE_ORIGIN_HEADER]: peerMeta.instanceId,
          [NODE_PEER_NAME_HEADER]: encodeURIComponent(peerMeta.name),
          [NODE_PEER_PLATFORM_HEADER]: peerMeta.platform,
          ...(peerMeta.version ? { [NODE_PEER_VERSION_HEADER]: peerMeta.version } : {}),
          [NODE_PEER_URL_HEADER]: selfUrl
        },
        body: JSON.stringify({
          name: this.localNodeName,
          url: selfUrl,
          token: minted.token,
          instanceId: this.localNodeInstanceId
        }),
        signal: AbortSignal.timeout(12_000)
      });
      const rawText = await response.text();
      let parsed: Record<string, unknown> = {};
      try { parsed = rawText ? JSON.parse(rawText) as Record<string, unknown> : {}; } catch { /* ignore */ }
      if (!response.ok) {
        this.store.revokeAccessToken(minted.id);
        const errObj = parsed.error && typeof parsed.error === 'object' ? parsed.error as Record<string, unknown> : undefined;
        const message = typeof errObj?.message === 'string'
          ? errObj.message
          : `对端拒绝双向直连注册（HTTP ${response.status}）`;
        return {
          requested: true,
          registered: false,
          selfUrl,
          error: redactNodeSecrets(message)
        };
      }
      const remoteNodeObj = parsed.node && typeof parsed.node === 'object' ? parsed.node as Record<string, unknown> : undefined;
      const remoteNodeId = typeof remoteNodeObj?.id === 'string' ? remoteNodeObj.id : undefined;
      const latest = this.store.getNode(record.id);
      if (latest) {
        latest.mutualAccessTokenId = minted.id;
        this.store.saveNode(latest);
      }
      return {
        requested: true,
        registered: true,
        selfUrl,
        accessTokenId: minted.id,
        ...(remoteNodeId ? { remoteNodeId } : {})
      };
    } catch (error) {
      this.store.revokeAccessToken(minted.id);
      return {
        requested: true,
        registered: false,
        selfUrl,
        error: redactNodeSecrets(error instanceof Error ? error.message : String(error))
      };
    }
  }

  /**
   * 接收已通过 Direct 密钥鉴权的对端发起的双向注册请求：
   * - 必须先反向探测 `url` + `token` 并严格核对返回 `instanceId === input.instanceId` 且非本机自环（防 SSRF 与伪造）；
   * - 绑定 `pairedByAccessTokenId`，确保任意一端吊销访问密钥时立即联动切断双向能力。
   */
  async acceptMutualDirectRegistration(
    input: { name?: string; url: string; token: string; instanceId: string },
    pairedByAccessTokenId: string
  ): Promise<NodeDescriptor> {
    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeNodeBaseUrl(input.url);
    } catch (error) {
      throw new RuntimeError('INVALID_NODE_URL', error instanceof Error ? error.message : String(error), 400);
    }
    const token = input.token.trim();
    if (!token.startsWith(NODE_ACCESS_TOKEN_PREFIX)) {
      throw new RuntimeError('INVALID_NODE_TOKEN', '双向直连密钥必须为独立节点密钥（adn_*）', 400);
    }
    const claimedInstanceId = input.instanceId.trim();
    if (!claimedInstanceId || claimedInstanceId === this.localNodeInstanceId) {
      throw new RuntimeError('NODE_SELF_LOOP', '禁止反向注册本机自身（检测到自环实例 ID）', 400);
    }

    const probeTransport = new DirectHttpTransport({
      nodeId: 'mutual-probe',
      baseUrl: normalizedUrl,
      outboundToken: token,
      localNodeInstanceId: this.localNodeInstanceId,
      getLocalPeerMeta: () => this.getLocalDirectPeerMeta()
    });
    const pingResult = await probeTransport.ping(8_000);
    if (!pingResult.ok || !pingResult.identity) {
      probeTransport.close();
      throw new RuntimeError(
        'MUTUAL_PROBE_FAILED',
        `反向探测对端失败：${pingResult.error ?? '对端地址不可达或密钥无效'}`,
        502
      );
    }
    const identity = pingResult.identity;
    if (identity.instanceId === this.localNodeInstanceId) {
      probeTransport.close();
      throw new RuntimeError('NODE_SELF_LOOP', '反向探测目标指向本机实例，已拒绝自环注册', 400);
    }
    if (identity.instanceId !== claimedInstanceId) {
      probeTransport.close();
      throw new RuntimeError('MUTUAL_IDENTITY_MISMATCH', '反向探测到的节点实例 ID 与声明不一致，已拒绝注册', 400);
    }

    const nodeName = input.name?.trim() || identity.name || identity.hostname;
    const capabilities: NodeCapabilities = {
      ...(identity.version ? { version: identity.version } : {}),
      platform: identity.platform,
      arch: identity.arch,
      hostname: identity.hostname,
      ...(identity.defaultCwd ? { defaultCwd: identity.defaultCwd } : {}),
      ...(identity.homeDirectory ? { homeDirectory: identity.homeDirectory } : {}),
      agents: identity.agents,
      larkConfigured: identity.larkConfigured,
      larkBots: identity.larkBots
    };

    const stamp = now();
    const existing = this.store.findNodeByRemoteInstanceId(identity.instanceId, 'direct');
    let record: StoredNodeRecord;
    if (existing) {
      const oldTransport = this.directTransports.get(existing.id);
      if (oldTransport) {
        this.directTransports.delete(existing.id);
        oldTransport.close();
      }
      existing.name = nodeName;
      existing.url = normalizedUrl;
      existing.outboundToken = token;
      existing.pairedByAccessTokenId = pairedByAccessTokenId;
      existing.capabilities = capabilities;
      existing.lastSeenAt = stamp;
      existing.connectedAt = stamp;
      existing.lastError = undefined;
      if (!existing.tags.includes('mutual')) existing.tags = [...existing.tags, 'mutual'];
      this.store.saveNode(existing);
      record = existing;
    } else {
      record = this.store.createNode({
        name: nodeName,
        transport: 'direct',
        url: normalizedUrl,
        outboundToken: token,
        remoteInstanceId: identity.instanceId,
        pairedByAccessTokenId,
        capabilities,
        tags: ['mutual'],
        lastSeenAt: stamp,
        connectedAt: stamp
      });
    }

    try {
      const remoteSessions = await probeTransport.requestJson<Session[]>({
        method: 'GET',
        path: '/api/sessions',
        timeoutMs: 5_000
      });
      if (Array.isArray(remoteSessions)) {
        const summaries = remoteSessions.map(s => toSessionSummary(s, record.id, record.name));
        this.store.updateNodeMetadata(record.id, { cachedSessions: summaries });
      }
    } catch {
      /* ignore initial session cache failure */
    } finally {
      probeTransport.close();
    }

    this.ensureDirectTransport(record);
    this.liveStates.set(record.id, { status: 'online', latencyMs: pingResult.latencyMs });
    this.emitChange('node.updated', record.id);
    return this.toNodeDescriptor(this.store.getNode(record.id)!);
  }

  private ensureDirectTransport(record: StoredNodeRecord): DirectHttpTransport {
    const existing = this.directTransports.get(record.id);
    if (existing) return existing;
    if (!record.url || !record.outboundToken) {
      throw new RuntimeError('NODE_MISCONFIGURED', `直连节点 ${record.name} 缺少地址或密钥`, 500);
    }
    const transport = new DirectHttpTransport({
      nodeId: record.id,
      baseUrl: record.url,
      outboundToken: record.outboundToken,
      localNodeInstanceId: this.localNodeInstanceId,
      getLocalPeerMeta: () => this.getLocalDirectPeerMeta()
    });
    this.directTransports.set(record.id, transport);
    return transport;
  }

  private async probeDirectNode(nodeId: string): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const record = this.store.getNode(nodeId);
    if (!record || record.transport !== 'direct' || record.revokedAt) {
      return { ok: false, latencyMs: 0, error: '节点不存在或已吊销' };
    }
    const transport = this.ensureDirectTransport(record);
    const result = await transport.ping(5_000);
    if (result.ok && result.identity) {
      const identity = result.identity;
      const capabilities: NodeCapabilities = {
        ...(identity.version ? { version: identity.version } : {}),
        platform: identity.platform,
        arch: identity.arch,
        hostname: identity.hostname,
        ...(identity.defaultCwd ? { defaultCwd: identity.defaultCwd } : {}),
        ...(identity.homeDirectory ? { homeDirectory: identity.homeDirectory } : {}),
        agents: identity.agents,
        larkConfigured: identity.larkConfigured,
        larkBots: identity.larkBots
      };
      this.liveStates.set(record.id, { status: 'online', latencyMs: result.latencyMs });
      this.store.updateNodeMetadata(record.id, {
        remoteInstanceId: identity.instanceId,
        capabilities,
        lastSeenAt: now(),
        lastError: null
      });
      this.emitChange('node.updated', record.id);
      return { ok: true, latencyMs: result.latencyMs };
    }
    this.liveStates.set(record.id, { status: 'offline', latencyMs: null });
    this.store.updateNodeMetadata(record.id, { lastError: result.error ?? '直连节点不可达' });
    this.emitChange('node.updated', record.id);
    return { ok: false, latencyMs: result.latencyMs, error: result.error };
  }

  private async probeAllDirectNodes(): Promise<void> {
    if (this.closed) return;
    const directNodes = this.store.listNodes().filter(node => node.transport === 'direct' && !node.revokedAt);
    await Promise.allSettled(directNodes.map(node => this.probeDirectNode(node.id)));
  }

  // ---- transport resolution, testing, revoke & remove ----

  getTransport(nodeId: string): NodeTransport {
    const record = this.resolveRemoteNode(nodeId);
    if (record) {
      if (record.revokedAt) throw new RuntimeError('NODE_REVOKED', `节点 ${record.name}（${record.id}）已被吊销`, 403);
      if (record.remoteInstanceId && record.remoteInstanceId === this.localNodeInstanceId) {
        throw new RuntimeError('NODE_SELF_LOOP', '禁止代理回当前本机实例', 508);
      }
      if (record.transport === 'tunnel') {
        const tunnel = this.tunnelTransports.get(record.id);
        if (!tunnel || !tunnel.isConnected()) {
          throw new RuntimeError('NODE_OFFLINE', `远端节点 ${record.name}（${record.id}）当前离线`, 503);
        }
        return tunnel;
      }
      return this.ensureDirectTransport(record);
    }

    // 复用 Spoke 已获得双向授权的 Hub 出站 WSS 隧道
    const hubLink = this.resolveBidirectionalHubLink(nodeId);
    if (hubLink) {
      if (hubLink.revokedAt) {
        throw new RuntimeError('NODE_REVOKED', `Hub 连接 ${hubLink.hubName ?? hubLink.hubUrl} 已被吊销`, 403);
      }
      if (!hubLink.bidirectional) {
        throw new RuntimeError('NODE_REVERSE_PROXY_DENIED', '该 Hub 隧道未开启双向互通授权', 403);
      }
      if (hubLink.hubInstanceId && hubLink.hubInstanceId === this.localNodeInstanceId) {
        throw new RuntimeError('NODE_SELF_LOOP', '禁止代理回当前本机实例', 508);
      }
      const client = this.spokeClients.get(hubLink.id);
      if (!client || !client.isConnected() || !client.bidirectional) {
        throw new RuntimeError('NODE_OFFLINE', `远端 Hub ${hubLink.hubName ?? hubLink.hubUrl} 当前离线`, 503);
      }
      return client.asReverseTransport();
    }

    // 若命中单向未授权 Hub Link，给出清晰 403 提示而非模糊 404
    const unidirectionalLink = this.store.listHubLinks().find(
      item => !item.bidirectional && (item.id === nodeId.trim() || item.hubInstanceId === nodeId.trim())
    );
    if (unidirectionalLink) {
      throw new RuntimeError('NODE_REVERSE_PROXY_DENIED', '该 Hub 隧道仅单向被控，未开启双向互通授权', 403);
    }

    throw new RuntimeError('NODE_NOT_FOUND', `未找到节点：${nodeId}`, 404);
  }

  async testNode(idOrName: string): Promise<{ ok: boolean; node: NodeDescriptor; latencyMs: number | null; error?: string }> {
    const key = idOrName.trim();
    if (key === LOCAL_NODE_ID || key.toLowerCase() === this.localNodeName.toLowerCase()) {
      return { ok: true, node: await this.getLocalDescriptor(), latencyMs: 0 };
    }
    const record = this.resolveRemoteNode(key);
    if (!record) {
      const hubLink = this.resolveBidirectionalHubLink(key);
      if (!hubLink) throw new RuntimeError('NODE_NOT_FOUND', `未找到节点：${key}`, 404);
      if (hubLink.revokedAt) {
        return { ok: false, node: this.toBidirectionalHubDescriptor(hubLink), latencyMs: null, error: 'Hub 隧道已被吊销' };
      }
      const client = this.spokeClients.get(hubLink.id);
      if (!client || !client.isConnected()) {
        return { ok: false, node: this.toBidirectionalHubDescriptor(hubLink), latencyMs: null, error: '反向双向隧道当前离线' };
      }
      const ping = await client.pingHub(5_000);
      if (ping.ok) {
        await this.refreshRemoteSessionCache(hubLink.id).catch(() => undefined);
      }
      const latestLink = this.store.getHubLink(hubLink.id) ?? hubLink;
      return {
        ok: ping.ok,
        node: this.toBidirectionalHubDescriptor(latestLink),
        latencyMs: ping.ok ? ping.latencyMs : null,
        ...(ping.error ? { error: ping.error } : {})
      };
    }
    if (record.revokedAt) {
      return { ok: false, node: this.toNodeDescriptor(record), latencyMs: null, error: '节点已被吊销' };
    }
    if (record.transport === 'direct') {
      const probe = await this.probeDirectNode(record.id);
      if (probe.ok) {
        await this.refreshRemoteSessionCache(record.id).catch(() => undefined);
      }
      return {
        ok: probe.ok,
        node: this.toNodeDescriptor(this.store.getNode(record.id)!),
        latencyMs: probe.ok ? probe.latencyMs : null,
        ...(probe.error ? { error: probe.error } : {})
      };
    }
    const tunnel = this.tunnelTransports.get(record.id);
    if (!tunnel || !tunnel.isConnected()) {
      return {
        ok: false,
        node: this.toNodeDescriptor(record),
        latencyMs: null,
        error: '反向隧道节点当前离线'
      };
    }
    const ping = await tunnel.ping(5_000);
    if (ping.ok) {
      await this.refreshRemoteSessionCache(record.id).catch(() => undefined);
    }
    return {
      ok: ping.ok,
      node: this.toNodeDescriptor(this.store.getNode(record.id)!),
      latencyMs: ping.ok ? ping.latencyMs : null,
      ...(ping.error ? { error: ping.error } : {})
    };
  }

  revokeNode(idOrName: string): NodeDescriptor {
    const record = this.resolveRemoteNode(idOrName);
    if (!record) {
      const hubLink = this.resolveBidirectionalHubLink(idOrName);
      if (hubLink) {
        const descriptor = this.toBidirectionalHubDescriptor(hubLink);
        this.leaveHub({ idOrUrl: hubLink.id });
        return { ...descriptor, status: 'revoked', revokedAt: now() };
      }
      throw new RuntimeError('NODE_NOT_FOUND', `未找到节点：${idOrName}`, 404);
    }
    const mutualTokenId = record.mutualAccessTokenId;
    const updated = this.store.revokeNode(record.id)!;
    const tunnel = this.tunnelTransports.get(record.id);
    if (tunnel) {
      this.tunnelTransports.delete(record.id);
      tunnel.revokeAndClose('节点已被管理员吊销');
    }
    const direct = this.directTransports.get(record.id);
    if (direct) {
      this.directTransports.delete(record.id);
      direct.close();
    }
    if (mutualTokenId) {
      this.store.revokeAccessToken(mutualTokenId);
      this.purgeInboundPeersByToken(mutualTokenId);
    }
    this.liveStates.set(record.id, { status: 'revoked', latencyMs: null });
    this.emitChange('node.updated', record.id);
    return this.toNodeDescriptor(updated);
  }

  removeNode(idOrName: string): { deleted: true; nodeId: string; name: string } {
    const record = this.resolveRemoteNode(idOrName);
    if (!record) {
      const hubLink = this.resolveBidirectionalHubLink(idOrName);
      if (hubLink) {
        const name = hubLink.hubName || fallbackHubDisplayName(hubLink.hubUrl);
        this.leaveHub({ idOrUrl: hubLink.id });
        return { deleted: true, nodeId: hubLink.id, name };
      }
      throw new RuntimeError('NODE_NOT_FOUND', `未找到节点：${idOrName}`, 404);
    }
    const mutualTokenId = record.mutualAccessTokenId;
    const tunnel = this.tunnelTransports.get(record.id);
    if (tunnel) {
      this.tunnelTransports.delete(record.id);
      tunnel.revokeAndClose('节点已被移除');
    }
    const direct = this.directTransports.get(record.id);
    if (direct) {
      this.directTransports.delete(record.id);
      direct.close();
    }
    if (mutualTokenId) {
      this.store.revokeAccessToken(mutualTokenId);
      this.purgeInboundPeersByToken(mutualTokenId);
    }
    this.liveStates.delete(record.id);
    this.store.deleteNode(record.id);
    this.emitChange('node.removed', record.id);
    return { deleted: true, nodeId: record.id, name: record.name };
  }

  // ---- inbound direct access tokens (on this node) ----

  private purgeInboundPeersByToken(accessTokenId: string): boolean {
    let removed = false;
    for (const [key, entry] of this.inboundPeers) {
      if (entry.accessTokenId === accessTokenId) {
        this.inboundPeers.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  createAccessToken(name?: string): NodeAccessTokenCreated {
    const token = generateNodeToken();
    const record = this.store.createAccessToken({
      name: name?.trim() || `direct-${new Date().toISOString().slice(0, 10)}`,
      tokenHash: hashNodeSecret(token),
      tokenPrefix: tokenPrefixOf(token)
    });
    const listenPort = this.getListenPort();
    const lanAddresses = collectLanIpv4Candidates(listenPort);
    const recommendedUrl = lanAddresses[0]?.url ?? `http://<LAN-IP>:${listenPort}`;
    const addCommand = buildDirectNodeAddCommand(recommendedUrl, token, this.localNodeName);
    const { tokenHash: _hash, ...pub } = record;
    return { ...pub, token, recommendedUrl, addCommand };
  }

  listAccessTokens(): NodeAccessTokenRecord[] {
    return this.store.listAccessTokens().map(({ tokenHash: _hash, ...pub }) => pub);
  }

  revokeAccessToken(id: string): { revoked: true; id: string } {
    const ok = this.store.revokeAccessToken(id);
    if (!ok) throw new RuntimeError('NODE_TOKEN_NOT_FOUND', `访问密钥不存在或已吊销：${id}`, 404);
    this.purgeInboundPeersByToken(id);
    // 联动切断通过该密钥完成 Mutual Direct 双向注册的反向直连节点
    for (const pairedNode of this.store.findNodesByPairedAccessTokenId(id)) {
      if (!pairedNode.revokedAt) {
        this.revokeNode(pairedNode.id);
      }
    }
    this.emitChange('node.updated');
    return { revoked: true, id };
  }

  // ---- spoke side: join / leave hub ----

  listHubLinks(): SpokeHubLinkStatus[] {
    const stored = this.store.listHubLinks();
    return stored.map(link => {
      const client = this.spokeClients.get(link.id);
      if (client) return client.getStatus();
      return {
        id: link.id,
        hubUrl: link.hubUrl,
        hubName: link.hubName ?? null,
        nodeId: link.nodeId,
        nodeName: link.nodeName,
        hubInstanceId: link.hubInstanceId ?? null,
        bidirectional: link.bidirectional,
        hubCapabilities: link.hubCapabilities ?? null,
        status: link.revokedAt ? 'revoked' : 'disconnected',
        connectedAt: null,
        lastHeartbeatAt: null,
        lastSeenAt: link.lastSeenAt ?? null,
        latencyMs: null,
        reconnectAttempt: 0,
        lastError: link.revokedAt ? '节点已被 Hub 吊销' : null,
        revokedAt: link.revokedAt ?? null,
        createdAt: link.createdAt
      };
    });
  }

  private ensureSpokeClient(link: StoredHubLinkRecord): SpokeTunnelClient {
    const existing = this.spokeClients.get(link.id);
    if (existing) return existing;
    const client = new SpokeTunnelClient({
      link,
      localNodeInstanceId: this.localNodeInstanceId,
      localApiBaseUrl: this.localApiBaseUrl,
      internalSpokeSecret: this.internalSpokeSecret,
      collectCapabilities: () => this.collectLocalCapabilities(),
      collectSessionSummaries: () => this.collectLocalSessionSummaries(link.nodeId, link.nodeName),
      onRevoked: linkId => {
        const before = this.store.getHubLink(linkId);
        this.store.markHubLinkRevoked(linkId);
        this.store.updateHubLinkMetadata(linkId, { bidirectional: false });
        this.emitChange('hub_link.updated', linkId);
        if (before?.bidirectional) {
          this.emitChange('node.removed', linkId);
        }
      },
      onWelcome: (linkId, info) => {
        const existingLink = this.store.getHubLink(linkId);
        if (!existingLink || existingLink.revokedAt) return;
        const hubName = info.hubName?.trim() || existingLink.hubName || fallbackHubDisplayName(existingLink.hubUrl);
        const hubSessions = info.bidirectional && info.hubSessions
          ? info.hubSessions.map(item => ({
            ...item,
            nodeId: linkId,
            nodeName: hubName,
            stale: false
          }))
          : info.bidirectional
            ? undefined
            : [];
        this.store.updateHubLinkMetadata(linkId, {
          hubInstanceId: info.hubInstanceId,
          hubName,
          bidirectional: info.bidirectional,
          ...(info.hubCapabilities ? { hubCapabilities: info.hubCapabilities } : {}),
          ...(hubSessions !== undefined ? { hubCachedSessions: hubSessions } : {}),
          lastSeenAt: now()
        });
        this.emitChange('hub_link.updated', linkId);
        if (info.bidirectional) {
          this.emitChange('node.updated', linkId);
          for (const listener of this.nodeReconnectListeners) {
            try { listener(linkId); } catch { /* ignore */ }
          }
        } else if (existingLink.bidirectional) {
          this.emitChange('node.removed', linkId);
        }
      },
      onHubSync: (linkId, info) => {
        const existingLink = this.store.getHubLink(linkId);
        if (!existingLink || existingLink.revokedAt) return;
        const nextBidirectional = info.bidirectional !== undefined ? info.bidirectional : existingLink.bidirectional;
        const hubName = info.hubName?.trim() || existingLink.hubName || fallbackHubDisplayName(existingLink.hubUrl);
        const hubSessions = nextBidirectional && info.sessions
          ? info.sessions.map(item => ({
            ...item,
            nodeId: linkId,
            nodeName: hubName,
            stale: false
          }))
          : !nextBidirectional
            ? []
            : undefined;
        this.store.updateHubLinkMetadata(linkId, {
          hubName,
          bidirectional: nextBidirectional,
          ...(info.capabilities ? { hubCapabilities: info.capabilities } : {}),
          ...(hubSessions !== undefined ? { hubCachedSessions: hubSessions } : {}),
          lastSeenAt: now()
        });
        this.emitChange('hub_link.updated', linkId);
        if (nextBidirectional) {
          this.emitChange('node.updated', linkId);
        } else if (existingLink.bidirectional) {
          this.emitChange('node.removed', linkId);
        }
      },
      onHubEvent: (linkId, event) => {
        if (event.kind === 'session_status') {
          const payload = event.payload as unknown as NodeRemoteSessionStatusPayload;
          if (payload && typeof payload.sessionId === 'string' && typeof payload.state === 'string') {
            for (const listener of this.remoteStatusListeners) {
              try { listener(linkId, payload); } catch { /* ignore */ }
            }
          }
        } else if (event.kind === 'task_report') {
          const payload = event.payload as unknown as NodeRemoteTaskReportPayload;
          if (payload && typeof payload.taskId === 'string' && typeof payload.sessionId === 'string') {
            for (const listener of this.remoteReportListeners) {
              try { listener(linkId, payload); } catch { /* ignore */ }
            }
          }
        }
      },
      onStatusChanged: status => {
        this.emitChange('hub_link.updated', link.id);
        if (status.bidirectional) {
          this.emitChange('node.updated', link.id);
        }
      },
      initialReconnectMs: this.spokeInitialReconnectMs,
      maxReconnectMs: this.spokeMaxReconnectMs,
      syncIntervalMs: this.spokeSyncIntervalMs
    });
    this.spokeClients.set(link.id, client);
    return client;
  }

  async joinHub(input: { hubUrl: string; pairToken: string; name?: string; bidirectional?: boolean }): Promise<SpokeHubLinkStatus> {
    let hubUrl: string;
    try {
      hubUrl = normalizeNodeBaseUrl(input.hubUrl);
    } catch (error) {
      throw new RuntimeError('INVALID_HUB_URL', error instanceof Error ? error.message : String(error), 400);
    }
    const pairToken = input.pairToken.trim();
    if (!pairToken) throw new RuntimeError('INVALID_PAIRING_TOKEN', '配对码不能为空', 400);

    const capabilities = await this.collectLocalCapabilities();
    const requestedName = input.name?.trim() || this.localNodeName;

    let response: Response;
    try {
      response = await fetch(`${hubUrl}/api/nodes/join`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          pairToken,
          name: requestedName,
          instanceId: this.localNodeInstanceId,
          capabilities,
          ...(input.bidirectional !== undefined ? { bidirectional: input.bidirectional } : {})
        }),
        signal: AbortSignal.timeout(15_000)
      });
    } catch (error) {
      throw new RuntimeError(
        'HUB_UNREACHABLE',
        `无法连接 Hub（${hubUrl}）：${redactNodeSecrets(error instanceof Error ? error.message : String(error))}`,
        502
      );
    }

    const rawText = await response.text();
    let parsed: Record<string, unknown> = {};
    try { parsed = rawText ? JSON.parse(rawText) as Record<string, unknown> : {}; } catch { /* ignore */ }
    if (!response.ok) {
      const errObj = parsed.error && typeof parsed.error === 'object' ? parsed.error as Record<string, unknown> : undefined;
      const code = typeof errObj?.code === 'string' ? errObj.code : 'HUB_JOIN_FAILED';
      const message = typeof errObj?.message === 'string' ? errObj.message : `Hub 拒绝加入（HTTP ${response.status}）`;
      throw new RuntimeError(code, message, response.status);
    }

    const nodeId = typeof parsed.nodeId === 'string' ? parsed.nodeId : '';
    const nodeName = typeof parsed.nodeName === 'string' ? parsed.nodeName : requestedName;
    const nodeToken = typeof parsed.nodeToken === 'string' ? parsed.nodeToken : '';
    const hubInstanceId = typeof parsed.hubInstanceId === 'string' ? parsed.hubInstanceId : undefined;
    const hubName = typeof parsed.hubName === 'string' && parsed.hubName.trim() ? parsed.hubName.trim() : fallbackHubDisplayName(hubUrl);
    const effectiveBidirectional = parsed.bidirectional === true;
    if (!nodeId || !nodeToken) {
      throw new RuntimeError('HUB_JOIN_INVALID_RESPONSE', 'Hub 返回的入网凭据不完整', 502);
    }
    if (hubInstanceId && hubInstanceId === this.localNodeInstanceId) {
      throw new RuntimeError('NODE_SELF_LOOP', '禁止加入当前本机 Hub（检测到自环）', 400);
    }

    // 若之前已加入同一 Hub，先停掉旧客户端
    const existingLinks = this.store.listHubLinks().filter(item => item.hubUrl === hubUrl);
    for (const old of existingLinks) {
      const oldClient = this.spokeClients.get(old.id);
      if (oldClient) {
        oldClient.stop();
        this.spokeClients.delete(old.id);
      }
    }

    const saved = this.store.saveHubLink({
      hubUrl,
      hubName,
      nodeId,
      nodeName,
      nodeToken,
      ...(hubInstanceId ? { hubInstanceId } : {}),
      bidirectional: effectiveBidirectional
    });
    const client = this.ensureSpokeClient(saved);
    client.start();

    // 短暂等待首次握手 + welcome 完成（最多 3s），确保 Hub 能力与双向状态已收敛
    const deadline = Date.now() + 3_000;
    while ((!client.isConnected() || !client.hasWelcomed()) && Date.now() < deadline) {
      const current = client.getStatus();
      if (current.status === 'revoked') break;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    this.emitChange('hub_link.updated', saved.id);
    if (client.bidirectional) {
      this.emitChange('node.updated', saved.id);
    }
    return client.getStatus();
  }

  leaveHub(target?: { idOrUrl?: string; all?: boolean }): { left: SpokeHubLinkStatus[] } {
    const links = this.store.listHubLinks();
    if (!links.length) throw new RuntimeError('HUB_LINK_NOT_FOUND', '当前节点尚未加入任何 Hub', 404);
    let matches = links;
    if (!target?.all) {
      const key = target?.idOrUrl?.trim();
      if (key) {
        matches = links.filter(link => (
          link.id === key
          || link.nodeId === key
          || link.hubUrl === key
          || link.hubUrl.replace(/\/+$/, '') === key.replace(/\/+$/, '')
          || (link.hubName && link.hubName.toLowerCase() === key.toLowerCase())
        ));
      } else if (links.length > 1) {
        throw new RuntimeError('HUB_LINK_AMBIGUOUS', '当前已加入多个 Hub，请指定 link ID / Hub URL，或加上 --all 全部退出', 400);
      }
    }
    if (!matches.length) {
      throw new RuntimeError('HUB_LINK_NOT_FOUND', `未找到匹配的 Hub 连接：${target?.idOrUrl ?? ''}`, 404);
    }
    const left: SpokeHubLinkStatus[] = [];
    for (const link of matches) {
      const client = this.spokeClients.get(link.id);
      const snapshot = client ? client.getStatus() : {
        id: link.id,
        hubUrl: link.hubUrl,
        hubName: link.hubName ?? null,
        nodeId: link.nodeId,
        nodeName: link.nodeName,
        hubInstanceId: link.hubInstanceId ?? null,
        bidirectional: link.bidirectional,
        hubCapabilities: link.hubCapabilities ?? null,
        status: 'disconnected' as const,
        connectedAt: null,
        lastHeartbeatAt: null,
        lastSeenAt: link.lastSeenAt ?? null,
        latencyMs: null,
        reconnectAttempt: 0,
        lastError: null,
        revokedAt: link.revokedAt ?? null,
        createdAt: link.createdAt
      };
      if (client) {
        client.stop();
        this.spokeClients.delete(link.id);
      }
      this.store.deleteHubLink(link.id);
      left.push({ ...snapshot, status: 'disconnected' });
      this.emitChange('hub_link.updated', link.id);
      if (link.bidirectional) {
        this.emitChange('node.removed', link.id);
      }
    }
    return { left };
  }

  // ---- aggregated sessions & offline cache ----

  async refreshRemoteSessionCache(nodeId: string, timeoutMs = 4_000): Promise<NodeSessionSummary[]> {
    const record = this.store.getNode(nodeId);
    if (record) {
      const transport = this.getTransport(record.id);
      const sessions = await transport.requestJson<Session[]>({
        method: 'GET',
        path: '/api/sessions',
        timeoutMs
      });
      const summaries = Array.isArray(sessions)
        ? sessions.map(item => toSessionSummary(item, record.id, record.name))
        : [];
      this.store.updateNodeMetadata(record.id, { cachedSessions: summaries, lastSeenAt: now(), lastError: null });
      return summaries;
    }
    const hubLink = this.resolveBidirectionalHubLink(nodeId);
    if (hubLink && !hubLink.revokedAt) {
      const hubName = hubLink.hubName || fallbackHubDisplayName(hubLink.hubUrl);
      const transport = this.getTransport(hubLink.id);
      const sessions = await transport.requestJson<Session[]>({
        method: 'GET',
        path: '/api/sessions',
        timeoutMs
      });
      const summaries = Array.isArray(sessions)
        ? sessions.map(item => toSessionSummary(item, hubLink.id, hubName))
        : [];
      this.store.updateHubLinkMetadata(hubLink.id, { hubCachedSessions: summaries, lastSeenAt: now() });
      return summaries;
    }
    throw new RuntimeError('NODE_NOT_FOUND', `未找到节点：${nodeId}`, 404);
  }

  async getAggregatedSessions(options: { nodeId?: string; includeArchived?: boolean } = {}): Promise<AggregatedSessionsResponse> {
    const filterKey = options.nodeId?.trim();
    const localNode = await this.getLocalDescriptor();
    const remoteRecords = this.store.listNodes();
    const bidirectionalLinks = this.listBidirectionalHubLinks();
    const degradedNodeIds: string[] = [];
    const aggregated: FederatedSessionItem[] = [];

    const wantLocal = !filterKey || filterKey === LOCAL_NODE_ID || filterKey.toLowerCase() === localNode.name.toLowerCase();
    if (wantLocal) {
      const localSessions = await this.collectLocalSessionSummaries(LOCAL_NODE_ID, localNode.name);
      for (const s of localSessions) {
        if (!options.includeArchived && s.archivedAt) continue;
        aggregated.push({
          ...s,
          stale: false,
          isLocal: true,
          nodeStatus: 'online',
          nodeTransport: 'local',
          nodePlatform: localNode.capabilities?.platform
        });
      }
    }

    const targetRemotes = filterKey
      ? remoteRecords.filter(r => r.id === filterKey || r.name === filterKey || r.name.toLowerCase() === filterKey.toLowerCase())
      : remoteRecords;

    const targetHubLinks = filterKey
      ? bidirectionalLinks.filter(link => {
        const displayName = link.hubName || fallbackHubDisplayName(link.hubUrl);
        return link.id === filterKey || displayName === filterKey || displayName.toLowerCase() === filterKey.toLowerCase();
      })
      : bidirectionalLinks;

    await Promise.all([
      ...targetRemotes.map(async record => {
        const descriptor = this.toNodeDescriptor(record);
        const canLiveFetch = !record.revokedAt && (
          record.transport === 'direct'
          || Boolean(this.tunnelTransports.get(record.id)?.isConnected())
        );

        if (canLiveFetch) {
          try {
            const liveSessions = await this.refreshRemoteSessionCache(record.id, 4_000);
            for (const s of liveSessions) {
              if (!options.includeArchived && s.archivedAt) continue;
              aggregated.push({
                ...s,
                stale: false,
                isLocal: false,
                nodeStatus: 'online',
                nodeTransport: record.transport,
                nodePlatform: descriptor.capabilities?.platform
              });
            }
            if (record.transport === 'direct') {
              const currentLive = this.liveStates.get(record.id);
              this.liveStates.set(record.id, { status: 'online', latencyMs: currentLive?.latencyMs ?? null });
            }
            return;
          } catch (error) {
            const message = redactNodeSecrets(error instanceof Error ? error.message : String(error));
            if (record.transport === 'direct') {
              this.liveStates.set(record.id, { status: 'offline', latencyMs: null });
            }
            this.store.updateNodeMetadata(record.id, { lastError: message });
          }
        }

        degradedNodeIds.push(record.id);
        const fallbackStatus = this.toNodeDescriptor(this.store.getNode(record.id) ?? record).status;
        for (const cached of record.cachedSessions) {
          if (!options.includeArchived && cached.archivedAt) continue;
          aggregated.push({
            ...cached,
            nodeId: record.id,
            nodeName: record.name,
            stale: true,
            isLocal: false,
            nodeStatus: fallbackStatus,
            nodeTransport: record.transport,
            nodePlatform: descriptor.capabilities?.platform
          });
        }
      }),
      ...targetHubLinks.map(async link => {
        const descriptor = this.toBidirectionalHubDescriptor(link);
        const client = this.spokeClients.get(link.id);
        const canLiveFetch = !link.revokedAt && Boolean(client?.isConnected() && client.bidirectional);
        if (canLiveFetch) {
          try {
            const liveSessions = await this.refreshRemoteSessionCache(link.id, 4_000);
            for (const s of liveSessions) {
              if (!options.includeArchived && s.archivedAt) continue;
              aggregated.push({
                ...s,
                stale: false,
                isLocal: false,
                nodeStatus: 'online',
                nodeTransport: 'tunnel',
                nodePlatform: descriptor.capabilities?.platform
              });
            }
            return;
          } catch {
            /* fall back to cached Hub sessions */
          }
        }
        degradedNodeIds.push(link.id);
        for (const cached of link.hubCachedSessions) {
          if (!options.includeArchived && cached.archivedAt) continue;
          aggregated.push({
            ...cached,
            nodeId: link.id,
            nodeName: descriptor.name,
            stale: true,
            isLocal: false,
            nodeStatus: descriptor.status,
            nodeTransport: 'tunnel',
            nodePlatform: descriptor.capabilities?.platform
          });
        }
      })
    ]);

    aggregated.sort((a, b) => {
      const timeA = a.lastMessageAt || a.updatedAt || a.createdAt;
      const timeB = b.lastMessageAt || b.updatedAt || b.createdAt;
      return timeB.localeCompare(timeA);
    });

    const refreshedNodes: NodeDescriptor[] = [
      localNode,
      ...this.listRemoteNodes()
    ];
    return {
      nodes: refreshedNodes,
      sessions: aggregated,
      degradedNodeIds
    };
  }

  // ---- remote task binding & reporting (execution node side) ----

  registerRemoteTaskBinding(input: {
    sessionId: string;
    hubTaskId: string;
    hubInstanceId?: string;
    hubNodeId?: string;
  }): void {
    this.store.saveRemoteTaskBinding(input);
  }

  getRemoteTaskBinding(sessionId: string) {
    return this.store.getRemoteTaskBinding(sessionId);
  }

  removeRemoteTaskBinding(sessionId: string, expectedHubTaskId?: string): boolean {
    const existing = this.store.getRemoteTaskBinding(sessionId);
    if (!existing) return false;
    if (expectedHubTaskId && existing.hubTaskId !== expectedHubTaskId) {
      throw new RuntimeError('SESSION_BOUND_TO_TASK', `会话 ${sessionId} 已绑定到其他跨节点任务（${existing.hubTaskId}），不能解除绑定`, 409);
    }
    return this.store.deleteRemoteTaskBinding(sessionId);
  }

  /**
   * 侧边会话在远端执行节点上调用 `agent-dock task report` 时，若本机 AssistantStore 没有该便签，
   * 检查是否为 Hub 跨节点派发的任务：落盘 `remote_task_reports` 并优先经活跃隧道实时推回 Hub。
   */
  handleLocalTaskReportForRemote(
    sessionId: string,
    reportKind: 'done' | 'question' | 'blocked',
    text: string,
    evidence?: string
  ): { task: { id: string; sessionId: string; state: string; remoteReported: true } } | undefined {
    const binding = this.store.getRemoteTaskBinding(sessionId);
    if (!binding) return undefined;

    const record = this.store.addRemoteTaskReport({
      sessionId,
      taskId: binding.hubTaskId,
      reportKind,
      text,
      ...(evidence ? { evidence } : {}),
      delivered: false
    });

    const payload: NodeRemoteTaskReportPayload = {
      id: record.id,
      taskId: record.taskId,
      sessionId: record.sessionId,
      reportKind: record.reportKind,
      text: record.text,
      ...(record.evidence ? { evidence: record.evidence } : {}),
      createdAt: record.createdAt
    };

    // 若本机有连回该调用方的活跃隧道（Spoke→Hub 出站隧道，或双向 Hub→Spoke 隧道），立即实时推送并标记 delivered
    let pushed = false;
    for (const client of this.spokeClients.values()) {
      const status = client.getStatus();
      if (!client.isConnected()) continue;
      if (binding.hubInstanceId && status.hubInstanceId && status.hubInstanceId !== binding.hubInstanceId) continue;
      if (client.pushEvent('task_report', payload as unknown as Record<string, unknown>)) {
        pushed = true;
      }
    }
    for (const [nodeId, transport] of this.tunnelTransports) {
      if (!transport.isConnected() || !transport.bidirectional) continue;
      const storedNode = this.store.getNode(nodeId);
      if (binding.hubInstanceId && storedNode?.remoteInstanceId && storedNode.remoteInstanceId !== binding.hubInstanceId) continue;
      if (transport.pushEvent('task_report', payload as unknown as Record<string, unknown>)) {
        pushed = true;
      }
    }
    if (pushed) {
      this.store.markRemoteTaskReportsDelivered([record.id]);
    }

    return {
      task: {
        id: binding.hubTaskId,
        sessionId,
        state: reportKind === 'done' ? 'review' : 'running',
        remoteReported: true
      }
    };
  }

  listRemoteTaskReports(sessionId: string, options: { onlyUndelivered?: boolean; ack?: boolean } = {}): RemoteTaskReportRecord[] {
    const items = this.store.listRemoteTaskReports(sessionId, options.onlyUndelivered);
    if (options.ack && items.length > 0) {
      this.store.markRemoteTaskReportsDelivered(items.map(item => item.id));
    }
    return items;
  }

  // ---- compact SuperAgent prompt snapshot (zero cost when standalone with no remotes/hubs/inbound peers) ----

  async snapshotForMainSession(): Promise<string> {
    const lines: string[] = [];
    const remotes = this.listRemoteNodes().filter(node => node.status !== 'revoked');
    const remoteInstanceIds = new Set(
      remotes.map(node => node.remoteInstanceId).filter((id): id is string => Boolean(id))
    );

    if (remotes.length > 0) {
      const parts = remotes.slice(0, 8).map(node => {
        const platform = node.capabilities?.platform ?? '?';
        const enabledAgents = (node.capabilities?.agents ?? [])
          .filter(agent => !agent.disabled)
          .map(agent => agent.id)
          .slice(0, 4);
        const roleTag = node.hubLinkId ? ', 双向Hub' : node.bidirectional ? ', 双向隧道' : '';
        const agentHint = enabledAgents.length ? `, agents:${enabledAgents.join('/')}` : '';
        return `${node.name}(${node.id}, ${platform}, ${node.status}${roleTag}${agentHint})`;
      });
      const more = remotes.length > 8 ? ` 等共 ${remotes.length} 台` : '';
      lines.push(`远端节点（可跨节点派活，加 --node <名称|ID>）：${parts.join('；')}${more}`);
    }

    // 单向 Tunnel 上游 Hub（未开启双向授权，无法反向派活，但让远端 Agent 知道自己已接入该 Hub）
    const unidirectionalHubs = this.listHubLinks().filter(
      link => !link.revokedAt && !link.bidirectional && link.status !== 'disconnected'
    );
    if (unidirectionalHubs.length > 0) {
      const hubParts = unidirectionalHubs.slice(0, 6).map(link => {
        const display = link.hubName || fallbackHubDisplayName(link.hubUrl);
        return `${display}(${link.hubUrl}, ${link.status})`;
      });
      lines.push(`已接入的上游控制端（Tunnel，仅单向被控、不支持反向派活）：${hubParts.join('；')}`);
    }

    // 在线 Direct 入站控制端（若已在 remotes 中具备反向直连则不重复标为不可反控）
    const onlineDirectPeers = this.listInboundPeers().filter(
      peer => peer.status === 'online' && !remoteInstanceIds.has(peer.instanceId)
    );
    if (onlineDirectPeers.length > 0) {
      const peerParts = onlineDirectPeers.slice(0, 6).map(peer => {
        const meta = [peer.platform, peer.status].filter(Boolean).join(', ');
        return `${peer.name}(${meta})`;
      });
      lines.push(`已连接的入站控制端（Direct，仅入站可见、未配置反向派活）：${peerParts.join('；')}`);
    }

    return lines.join('\n');
  }
}
