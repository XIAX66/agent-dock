import { WebSocket } from 'ws';
import {
  makeId,
  NODE_AUTH_HEADER,
  NODE_ID_HEADER,
  NODE_PROTOCOL_VERSION,
  toNodeTunnelWsUrl,
  type NodeCapabilities,
  type NodeSessionSummary,
  type SpokeHubLinkStatus,
  type SpokeLinkStatus,
  type TunnelFrame
} from '@agent-dock/agent-dock-shared';
import { redactNodeSecrets } from './security.js';
import type { StoredHubLinkRecord } from './store.js';
import type {
  NodePingResult,
  NodeProxyRequest,
  NodeProxyResponse,
  NodeTransport,
  NodeWsBridge,
  NodeWsOpenOptions
} from './transport.js';
import { TunnelInboundExecutor, TunnelOutboundMux } from './tunnel-mux.js';

export interface SpokeWelcomeInfo {
  hubInstanceId: string;
  hubName?: string;
  bidirectional: boolean;
  hubCapabilities?: NodeCapabilities;
  hubSessions?: NodeSessionSummary[];
}

export interface SpokeHubSyncInfo {
  hubName?: string;
  bidirectional?: boolean;
  capabilities?: NodeCapabilities;
  sessions?: NodeSessionSummary[];
}

export interface SpokeTunnelClientOptions {
  link: StoredHubLinkRecord;
  localNodeInstanceId: string;
  localApiBaseUrl: () => string;
  internalSpokeSecret: string;
  collectCapabilities: () => Promise<NodeCapabilities>;
  collectSessionSummaries: () => Promise<NodeSessionSummary[]>;
  onRevoked?: (linkId: string, reason?: string) => void;
  onStatusChanged?: (status: SpokeHubLinkStatus) => void;
  onWelcome?: (linkId: string, info: SpokeWelcomeInfo) => void;
  onHubSync?: (linkId: string, info: SpokeHubSyncInfo) => void;
  onHubEvent?: (linkId: string, event: { kind: 'session_status' | 'task_report' | 'session_updated'; payload: Record<string, unknown> }) => void;
  /** 仅测试覆盖：重连退避初始/最大毫秒数与同步间隔。 */
  initialReconnectMs?: number;
  maxReconnectMs?: number;
  syncIntervalMs?: number;
}

/**
 * Spoke 侧全双工反向出站隧道客户端：
 * - 主动拨号 Hub `/api/nodes/tunnel`，NAT / 防火墙后免公网 IP、免 frp；
 * - 自动指数退避 + 抖动重连，重连期间本机正在运行的 Agent 会话不受任何影响；
 * - 收到 Hub `revoke` 或关闭码 4003 时永久停止重连并落库标记 revoked；
 * - 接收 Hub 下发的受控 HTTP / SSE / Terminal WS 代理请求（`h2s_*` / 兼容旧 `thttp_*`/`tws_*`）；
 * - 当且仅当 Hub 显式授予双向权限（`bidirectional === true`）时，复用同一条 WSS 暴露
 *   `asReverseTransport()` 支持 Spoke → Hub 反向查看与派活（独立 `s2h_*` 流命名空间）。
 */
export class SpokeTunnelClient {
  readonly linkId: string;
  private readonly link: StoredHubLinkRecord;
  private readonly localNodeInstanceId: string;
  private readonly collectCapabilities: () => Promise<NodeCapabilities>;
  private readonly collectSessionSummaries: () => Promise<NodeSessionSummary[]>;
  private readonly onRevoked?: (linkId: string, reason?: string) => void;
  private readonly onStatusChanged?: (status: SpokeHubLinkStatus) => void;
  private readonly onWelcome?: (linkId: string, info: SpokeWelcomeInfo) => void;
  private readonly onHubSync?: (linkId: string, info: SpokeHubSyncInfo) => void;
  private readonly onHubEvent?: (linkId: string, event: { kind: 'session_status' | 'task_report' | 'session_updated'; payload: Record<string, unknown> }) => void;
  private readonly initialReconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly syncIntervalMs: number;

  private readonly inboundExecutor: TunnelInboundExecutor;
  private readonly outboundMux: TunnelOutboundMux;
  private readonly reverseTransportAdapter: NodeTransport;

  private ws?: WebSocket;
  private status: SpokeLinkStatus = 'disconnected';
  private hubName: string | null;
  private hubInstanceId: string | null;
  private hubCapabilities: NodeCapabilities | null;
  private bidirectionalValue: boolean;
  private welcomed = false;
  private connectedAt: string | null = null;
  private lastHeartbeatAt: string | null = null;
  private lastSeenAt: string | null;
  private latencyMs: number | null = null;
  private reconnectAttempt = 0;
  private lastError: string | null = null;
  private revokedAt: string | null = null;

  private stopped = false;
  private reconnectTimer?: NodeJS.Timeout;
  private syncTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private readonly pendingPings = new Map<string, { sentAt: number; resolve?: (result: NodePingResult) => void; timer?: NodeJS.Timeout }>();

  constructor(options: SpokeTunnelClientOptions) {
    this.linkId = options.link.id;
    this.link = options.link;
    this.localNodeInstanceId = options.localNodeInstanceId;
    this.collectCapabilities = options.collectCapabilities;
    this.collectSessionSummaries = options.collectSessionSummaries;
    this.onRevoked = options.onRevoked;
    this.onStatusChanged = options.onStatusChanged;
    this.onWelcome = options.onWelcome;
    this.onHubSync = options.onHubSync;
    this.onHubEvent = options.onHubEvent;
    this.initialReconnectMs = options.initialReconnectMs ?? 1_000;
    this.maxReconnectMs = options.maxReconnectMs ?? 30_000;
    this.syncIntervalMs = options.syncIntervalMs ?? 30_000;

    this.hubName = options.link.hubName ?? null;
    this.hubInstanceId = options.link.hubInstanceId ?? null;
    this.hubCapabilities = options.link.hubCapabilities ?? null;
    this.bidirectionalValue = options.link.bidirectional === true;
    this.lastSeenAt = options.link.lastSeenAt ?? null;
    this.revokedAt = options.link.revokedAt ?? null;
    if (this.revokedAt) this.status = 'revoked';

    this.inboundExecutor = new TunnelInboundExecutor({
      localNodeInstanceId: this.localNodeInstanceId,
      localApiBaseUrl: options.localApiBaseUrl,
      internalSpokeSecret: options.internalSpokeSecret,
      // 兼容新全双工前缀 h2s_* 与历史单向 Hub 前缀 thttp_* / tws_*
      acceptedHttpPrefixes: ['h2s_http_', 'thttp_'],
      acceptedWsPrefixes: ['h2s_ws_', 'tws_'],
      isAuthorized: () => !this.stopped && !this.revokedAt,
      unauthorizedMessage: '本机隧道已停止或被吊销',
      sendFrame: frame => this.sendFrame(frame)
    });

    this.outboundMux = new TunnelOutboundMux({
      httpStreamPrefix: 's2h_http',
      wsStreamPrefix: 's2h_ws',
      originInstanceId: this.localNodeInstanceId,
      checkReady: () => {
        if (this.revokedAt) {
          return { ok: false, code: 'NODE_REVOKED', message: 'Hub 隧道已被吊销', statusCode: 403 };
        }
        if (!this.bidirectionalValue) {
          return { ok: false, code: 'NODE_REVERSE_PROXY_DENIED', message: '该 Hub 隧道未开启双向互通授权', statusCode: 403 };
        }
        if (!this.isConnected()) {
          return { ok: false, code: 'NODE_OFFLINE', message: '远端 Hub 隧道当前离线', statusCode: 503 };
        }
        return { ok: true };
      },
      sendFrame: frame => this.sendFrame(frame)
    });

    const client = this;
    this.reverseTransportAdapter = {
      mode: 'tunnel',
      nodeId: this.link.id,
      isConnected: () => client.isConnected() && client.bidirectionalValue && !client.revokedAt,
      request: (req: NodeProxyRequest): Promise<NodeProxyResponse> => client.outboundMux.request(req),
      requestJson: <T = unknown>(req: NodeProxyRequest): Promise<T> => client.outboundMux.requestJson<T>(req),
      openWebSocket: (opts: NodeWsOpenOptions): Promise<NodeWsBridge> => client.outboundMux.openWebSocket(opts),
      ping: (timeoutMs?: number): Promise<NodePingResult> => client.pingHub(timeoutMs),
      close: () => {
        // 反向传输视图与底层出站隧道共享生命周期，仅由 leaveHub / stop 关闭物理连接
      }
    };
  }

  get bidirectional(): boolean {
    return this.bidirectionalValue;
  }

  hasWelcomed(): boolean {
    return this.welcomed;
  }

  /** 返回复用当前 WSS 隧道的 Spoke → Hub 反向传输实例（仅在 bidirectional 授权生效时可发起请求）。 */
  asReverseTransport(): NodeTransport {
    return this.reverseTransportAdapter;
  }

  getStatus(): SpokeHubLinkStatus {
    return {
      id: this.link.id,
      hubUrl: this.link.hubUrl,
      hubName: this.hubName,
      nodeId: this.link.nodeId,
      nodeName: this.link.nodeName,
      hubInstanceId: this.hubInstanceId,
      bidirectional: this.bidirectionalValue,
      hubCapabilities: this.hubCapabilities,
      status: this.status,
      connectedAt: this.connectedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastSeenAt: this.lastSeenAt,
      latencyMs: this.latencyMs,
      reconnectAttempt: this.reconnectAttempt,
      lastError: this.lastError,
      revokedAt: this.revokedAt,
      createdAt: this.link.createdAt
    };
  }

  isConnected(): boolean {
    return !this.stopped && this.status === 'connected' && this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    if (this.stopped || this.revokedAt) return;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.welcomed = false;
    this.clearTimers('spoke_stopped');
    this.cleanupActiveStreams('spoke_stopped');
    if (this.ws) {
      const current = this.ws;
      this.ws = undefined;
      try { current.close(1000, 'spoke_stopped'); } catch {
        try { current.terminate(); } catch { /* ignore */ }
      }
    }
    if (this.status !== 'revoked') {
      this.setStatus('disconnected');
    }
  }

  /** 主动经现有 WSS 隧道探测 Hub 往返延迟。 */
  async pingHub(timeoutMs = 5_000): Promise<NodePingResult> {
    if (!this.isConnected()) {
      return { ok: false, latencyMs: 0, error: '远端 Hub 隧道当前离线' };
    }
    const id = makeId('sping');
    const sentAt = Date.now();
    return await new Promise<NodePingResult>(resolve => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(id);
        resolve({ ok: false, latencyMs: Math.max(0, Date.now() - sentAt), error: `Hub 心跳超时（${timeoutMs}ms）` });
      }, timeoutMs);
      timer.unref();
      this.pendingPings.set(id, { sentAt, resolve, timer });
      if (!this.sendFrame({ type: 'ping', id, ts: sentAt })) {
        clearTimeout(timer);
        this.pendingPings.delete(id);
        resolve({ ok: false, latencyMs: 0, error: '隧道发送心跳失败' });
      }
    });
  }

  /** 向 Hub 推送实时事件（如跨节点任务的 session_status / task_report），隧道离线时安全返回 false。 */
  pushEvent(kind: 'session_status' | 'task_report' | 'session_updated', payload: Record<string, unknown>): boolean {
    return this.sendFrame({ type: 'event', kind, payload });
  }

  /** 主动同步一次最新能力与会话摘要缓存到 Hub。 */
  async pushSyncNow(): Promise<void> {
    if (!this.isConnected()) return;
    try {
      const [capabilities, sessions] = await Promise.all([
        this.collectCapabilities(),
        this.collectSessionSummaries()
      ]);
      this.sendFrame({ type: 'sync', capabilities, sessions });
    } catch {
      /* ignore transient sync error */
    }
  }

  private setStatus(next: SpokeLinkStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.onStatusChanged?.(this.getStatus());
  }

  private sendFrame(frame: TunnelFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private clearTimers(reason = 'tunnel_disconnected'): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = undefined; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = undefined; }
    for (const [id, pending] of this.pendingPings) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve?.({ ok: false, latencyMs: Math.max(0, Date.now() - pending.sentAt), error: reason });
      this.pendingPings.delete(id);
    }
  }

  private cleanupActiveStreams(reason = 'tunnel_disconnected'): void {
    this.inboundExecutor.cleanup(reason);
    this.outboundMux.teardown(reason);
  }

  private connect(): void {
    if (this.stopped || this.revokedAt) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.welcomed = false;
    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    let wsUrl: string;
    try {
      wsUrl = toNodeTunnelWsUrl(this.link.hubUrl);
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.setStatus('disconnected');
      return;
    }

    const ws = new WebSocket(wsUrl, {
      headers: {
        [NODE_ID_HEADER]: this.link.nodeId,
        [NODE_AUTH_HEADER]: this.link.nodeToken
      },
      handshakeTimeout: 15_000
    });
    this.ws = ws;

    ws.once('open', () => {
      if (this.ws !== ws || this.stopped) {
        ws.close();
        return;
      }
      this.reconnectAttempt = 0;
      this.lastError = null;
      const nowIso = new Date().toISOString();
      this.connectedAt = nowIso;
      this.lastSeenAt = nowIso;
      this.setStatus('connected');
      void this.sendHello();
      this.startPeriodicTasks();
    });

    ws.on('unexpected-response', (_req, res) => {
      const statusCode = res.statusCode ?? 502;
      res.resume();
      if (statusCode === 403 || statusCode === 401) {
        this.handleRevoked(`Hub 拒绝隧道鉴权（HTTP ${statusCode}）`);
        return;
      }
      this.lastError = `Hub 握手失败（HTTP ${statusCode}）`;
    });

    ws.on('message', raw => {
      if (this.ws !== ws) return;
      let frame: TunnelFrame;
      try {
        const text = typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString('utf8')
              : Buffer.from(raw).toString('utf8');
        frame = JSON.parse(text) as TunnelFrame;
      } catch {
        return;
      }
      if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') return;
      this.handleFrame(frame);
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.welcomed = false;
      const reason = reasonBuf.toString('utf8');
      this.clearTimers(reason || `code=${code}`);
      this.cleanupActiveStreams(reason || `code=${code}`);
      if (code === 4003) {
        this.handleRevoked(reason || '节点已被 Hub 吊销');
        return;
      }
      if (this.stopped || this.revokedAt) return;
      if (reason) this.lastError = redactNodeSecrets(reason);
      this.scheduleReconnect();
    });

    ws.on('error', error => {
      if (this.ws !== ws) return;
      this.lastError = redactNodeSecrets(error.message);
    });
  }

  private handleRevoked(reason?: string): void {
    this.revokedAt = new Date().toISOString();
    this.lastError = reason ?? '节点已被吊销';
    this.welcomed = false;
    this.bidirectionalValue = false;
    this.clearTimers(this.lastError);
    this.cleanupActiveStreams(this.lastError);
    if (this.ws) {
      const current = this.ws;
      this.ws = undefined;
      try { current.terminate(); } catch { /* ignore */ }
    }
    this.setStatus('revoked');
    this.onRevoked?.(this.link.id, reason);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.revokedAt) return;
    this.reconnectAttempt += 1;
    const base = Math.min(this.maxReconnectMs, this.initialReconnectMs * (2 ** Math.min(this.reconnectAttempt - 1, 8)));
    const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(base * 0.25)));
    const delayMs = Math.min(this.maxReconnectMs, base + jitter);
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private async sendHello(): Promise<void> {
    try {
      const [capabilities, sessions] = await Promise.all([
        this.collectCapabilities(),
        this.collectSessionSummaries()
      ]);
      this.sendFrame({
        type: 'hello',
        protocolVersion: NODE_PROTOCOL_VERSION,
        nodeId: this.link.nodeId,
        instanceId: this.localNodeInstanceId,
        name: this.link.nodeName,
        capabilities,
        sessions,
        bidirectionalRequested: this.bidirectionalValue
      });
    } catch {
      /* ignore */
    }
  }

  private startPeriodicTasks(): void {
    if (this.syncIntervalMs > 0) {
      this.syncTimer = setInterval(() => {
        void this.pushSyncNow();
      }, this.syncIntervalMs);
      this.syncTimer.unref();
    }
    this.pingTimer = setInterval(() => {
      if (!this.isConnected()) return;
      const id = makeId('sping');
      this.pendingPings.set(id, { sentAt: Date.now() });
      this.sendFrame({ type: 'ping', id, ts: Date.now() });
    }, 25_000);
    this.pingTimer.unref();
  }

  private handleFrame(frame: TunnelFrame): void {
    switch (frame.type) {
      case 'welcome': {
        const nowIso = new Date().toISOString();
        this.welcomed = true;
        this.lastHeartbeatAt = nowIso;
        this.lastSeenAt = nowIso;
        this.hubInstanceId = frame.hubInstanceId || this.hubInstanceId;
        if (frame.hubName?.trim()) this.hubName = frame.hubName.trim();
        if (frame.hubCapabilities) this.hubCapabilities = frame.hubCapabilities;
        const effectiveBidirectional = frame.bidirectional === true;
        if (!effectiveBidirectional && this.bidirectionalValue) {
          this.outboundMux.teardown('Hub 未开启双向授权', 'NODE_REVERSE_PROXY_DENIED', 403);
        }
        this.bidirectionalValue = effectiveBidirectional;
        this.onWelcome?.(this.link.id, {
          hubInstanceId: frame.hubInstanceId,
          ...(frame.hubName ? { hubName: frame.hubName } : {}),
          bidirectional: effectiveBidirectional,
          ...(frame.hubCapabilities ? { hubCapabilities: frame.hubCapabilities } : {}),
          ...(frame.hubSessions ? { hubSessions: frame.hubSessions } : {})
        });
        this.onStatusChanged?.(this.getStatus());
        return;
      }
      case 'sync': {
        const nowIso = new Date().toISOString();
        this.lastSeenAt = nowIso;
        if (frame.nodeName?.trim()) this.hubName = frame.nodeName.trim();
        if (frame.capabilities) this.hubCapabilities = frame.capabilities;
        if (frame.bidirectional !== undefined) {
          const next = frame.bidirectional === true;
          if (!next && this.bidirectionalValue) {
            this.outboundMux.teardown('Hub 已关闭双向互通授权', 'NODE_REVERSE_PROXY_DENIED', 403);
          }
          this.bidirectionalValue = next;
        }
        this.onHubSync?.(this.link.id, {
          ...(frame.nodeName ? { hubName: frame.nodeName } : {}),
          ...(frame.bidirectional !== undefined ? { bidirectional: frame.bidirectional } : {}),
          ...(frame.capabilities ? { capabilities: frame.capabilities } : {}),
          ...(frame.sessions ? { sessions: frame.sessions } : {})
        });
        this.onStatusChanged?.(this.getStatus());
        return;
      }
      case 'event': {
        if (!this.bidirectionalValue) return;
        this.onHubEvent?.(this.link.id, { kind: frame.kind, payload: frame.payload });
        return;
      }
      case 'revoke': {
        this.handleRevoked(frame.reason);
        return;
      }
      case 'ping': {
        const nowIso = new Date().toISOString();
        this.lastHeartbeatAt = nowIso;
        this.lastSeenAt = nowIso;
        this.sendFrame({ type: 'pong', id: frame.id, ts: frame.ts });
        return;
      }
      case 'pong': {
        const pending = this.pendingPings.get(frame.id);
        this.pendingPings.delete(frame.id);
        const nowIso = new Date().toISOString();
        this.lastHeartbeatAt = nowIso;
        this.lastSeenAt = nowIso;
        if (pending) {
          if (pending.timer) clearTimeout(pending.timer);
          const latencyMs = Math.max(0, Date.now() - pending.sentAt);
          this.latencyMs = latencyMs;
          pending.resolve?.({ ok: true, latencyMs });
        }
        return;
      }
      default: {
        // 先匹配 Spoke 发起流（s2h_*）的响应帧，未命中再交给接收执行器处理 Hub 下发请求（h2s_* / thttp_* / tws_*）
        if (this.outboundMux.handleFrame(frame)) return;
        this.inboundExecutor.handleFrame(frame);
      }
    }
  }
}
