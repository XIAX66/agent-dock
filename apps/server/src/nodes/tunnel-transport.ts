import { WebSocket } from 'ws';
import {
  makeId,
  NODE_PROTOCOL_VERSION,
  type NodeCapabilities,
  type NodeSessionSummary,
  type TunnelFrame
} from '@agent-dock/agent-dock-shared';
import type {
  NodePingResult,
  NodeProxyRequest,
  NodeProxyResponse,
  NodeTransport,
  NodeWsBridge,
  NodeWsOpenOptions
} from './transport.js';
import { TunnelInboundExecutor, TunnelOutboundMux } from './tunnel-mux.js';

export interface ReverseWsTunnelTransportCallbacks {
  onHello?: (info: {
    instanceId: string;
    name?: string;
    capabilities: NodeCapabilities;
    sessions?: NodeSessionSummary[];
    bidirectionalRequested?: boolean;
  }) => void;
  onSync?: (info: { capabilities?: NodeCapabilities; sessions?: NodeSessionSummary[] }) => void;
  onEvent?: (event: { kind: 'session_status' | 'task_report' | 'session_updated'; payload: Record<string, unknown> }) => void;
  onLatency?: (latencyMs: number) => void;
  onDisconnected?: (reason?: string) => void;
}

export interface HubWelcomeMetadata {
  hubName: string;
  capabilities?: NodeCapabilities;
  sessions?: NodeSessionSummary[];
}

export interface ReverseWsTunnelTransportOptions {
  nodeId: string;
  nodeName: string;
  hubInstanceId: string;
  hubName?: string;
  socket: WebSocket;
  /** 是否允许该 Spoke 复用同一条 WSS 隧道反向发起受控代理请求（默认 false，严守最小权限）。 */
  bidirectional?: boolean;
  /** 双向复用模式下 Hub 侧本地回环执行所需的地址与内部密钥。 */
  localApiBaseUrl?: () => string;
  internalSpokeSecret?: string;
  collectHubWelcomeMeta?: () => Promise<HubWelcomeMetadata>;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  defaultTimeoutMs?: number;
  callbacks?: ReverseWsTunnelTransportCallbacks;
}

/**
 * Hub 侧全双工反向 WSS 隧道传输实现：
 * - 接管 Spoke 主动建立的单条 WebSocket，提供 Hub → Spoke 的 HTTP / SSE / 终端 WS 透传；
 * - 当且仅当 `bidirectional === true` 且节点未被吊销时，复用同一条 WSS 放行 Spoke → Hub 的
 *   受控反向 HTTP / SSE / 终端 WS 代理（独立 `s2h_*` 流命名空间 + 路径白名单 + 跳数与自环守卫）。
 */
export class ReverseWsTunnelTransport implements NodeTransport {
  readonly mode = 'tunnel' as const;
  readonly nodeId: string;
  private readonly nodeName: string;
  private readonly hubInstanceId: string;
  private readonly hubName: string;
  private readonly socket: WebSocket;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly collectHubWelcomeMeta?: () => Promise<HubWelcomeMetadata>;
  private readonly callbacks: ReverseWsTunnelTransportCallbacks;

  private readonly outboundMux: TunnelOutboundMux;
  private readonly inboundExecutor?: TunnelInboundExecutor;
  private readonly pendingPings = new Map<string, { sentAt: number; resolve: (result: NodePingResult) => void; timer: NodeJS.Timeout }>();
  private heartbeatTimer?: NodeJS.Timeout;
  private closed = false;
  private bidirectionalValue: boolean;
  private latencyMsValue: number | null = null;
  private lastActivityMs = Date.now();

  constructor(options: ReverseWsTunnelTransportOptions) {
    this.nodeId = options.nodeId;
    this.nodeName = options.nodeName;
    this.hubInstanceId = options.hubInstanceId;
    this.hubName = options.hubName?.trim() || 'Hub';
    this.socket = options.socket;
    this.bidirectionalValue = options.bidirectional === true;
    this.collectHubWelcomeMeta = options.collectHubWelcomeMeta;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 10_000;
    this.callbacks = options.callbacks ?? {};

    this.outboundMux = new TunnelOutboundMux({
      httpStreamPrefix: 'h2s_http',
      wsStreamPrefix: 'h2s_ws',
      originInstanceId: this.hubInstanceId,
      defaultTimeoutMs: options.defaultTimeoutMs ?? 30_000,
      checkReady: () => (
        this.isConnected()
          ? { ok: true }
          : { ok: false, code: 'NODE_OFFLINE', message: '远端节点隧道当前离线', statusCode: 503 }
      ),
      sendFrame: frame => this.sendFrame(frame)
    });

    if (options.localApiBaseUrl && options.internalSpokeSecret) {
      this.inboundExecutor = new TunnelInboundExecutor({
        localNodeInstanceId: this.hubInstanceId,
        localApiBaseUrl: options.localApiBaseUrl,
        internalSpokeSecret: options.internalSpokeSecret,
        acceptedHttpPrefixes: ['s2h_http_'],
        acceptedWsPrefixes: ['s2h_ws_'],
        isAuthorized: () => !this.closed && this.bidirectionalValue,
        unauthorizedMessage: 'Hub 未对该隧道开启双向互通授权，已拒绝反向代理请求',
        sendFrame: frame => this.sendFrame(frame)
      });
    }

    this.bindSocket();
    this.startHeartbeat();
  }

  get latencyMs(): number | null {
    return this.latencyMsValue;
  }

  get bidirectional(): boolean {
    return this.bidirectionalValue;
  }

  isConnected(): boolean {
    return !this.closed && this.socket.readyState === WebSocket.OPEN;
  }

  /** 动态开关该隧道的双向反向控制权限；关闭时立即终止所有在途 Spoke → Hub 子流并通知对端。 */
  setBidirectional(enabled: boolean, meta?: { hubName?: string; capabilities?: NodeCapabilities; sessions?: NodeSessionSummary[] }): void {
    const next = Boolean(enabled);
    if (this.bidirectionalValue === next) return;
    this.bidirectionalValue = next;
    if (!next) {
      this.inboundExecutor?.cleanup('bidirectional_revoked');
    }
    this.sendFrame({
      type: 'sync',
      bidirectional: next,
      ...(meta?.hubName ? { nodeName: meta.hubName } : { nodeName: this.hubName }),
      ...(next && meta?.capabilities ? { capabilities: meta.capabilities } : {}),
      ...(next && meta?.sessions ? { sessions: meta.sessions } : {})
    });
  }

  /** 当双向授权开启时，向 Spoke 主动同步 Hub 最新能力与会话摘要。 */
  pushSync(payload: { nodeName?: string; capabilities?: NodeCapabilities; sessions?: NodeSessionSummary[] }): boolean {
    if (!this.isConnected() || !this.bidirectionalValue) return false;
    return this.sendFrame({
      type: 'sync',
      bidirectional: true,
      ...(payload.nodeName ? { nodeName: payload.nodeName } : { nodeName: this.hubName }),
      ...(payload.capabilities ? { capabilities: payload.capabilities } : {}),
      ...(payload.sessions ? { sessions: payload.sessions } : {})
    });
  }

  /** 当双向授权开启时，向 Spoke 实时推送 Hub 侧会话状态或跨节点任务汇报事件。 */
  pushEvent(kind: 'session_status' | 'task_report' | 'session_updated', payload: Record<string, unknown>): boolean {
    if (!this.isConnected() || !this.bidirectionalValue) return false;
    return this.sendFrame({ type: 'event', kind, payload });
  }

  private sendFrame(frame: TunnelFrame): boolean {
    if (!this.isConnected()) return false;
    try {
      this.socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private bindSocket(): void {
    this.socket.on('message', raw => {
      this.lastActivityMs = Date.now();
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

    this.socket.on('close', (code, reasonBuf) => {
      const reason = reasonBuf.toString('utf8') || `code=${code}`;
      this.teardown(`隧道断开（${reason}）`);
    });

    this.socket.on('error', error => {
      this.teardown(`隧道异常：${error.message}`);
    });
  }

  private startHeartbeat(): void {
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.isConnected()) return;
      void this.ping(this.heartbeatTimeoutMs).then(result => {
        if (!result.ok && this.isConnected()) {
          const idleMs = Date.now() - this.lastActivityMs;
          if (idleMs >= this.heartbeatIntervalMs + this.heartbeatTimeoutMs) {
            try { this.socket.terminate(); } catch { /* ignore */ }
          }
        }
      });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  private async sendWelcomeFrame(): Promise<void> {
    let hubName = this.hubName;
    let hubCapabilities: NodeCapabilities | undefined;
    let hubSessions: NodeSessionSummary[] | undefined;
    if (this.collectHubWelcomeMeta) {
      try {
        const meta = await this.collectHubWelcomeMeta();
        if (meta.hubName?.trim()) hubName = meta.hubName.trim();
        if (this.bidirectionalValue) {
          hubCapabilities = meta.capabilities;
          hubSessions = meta.sessions;
        } else if (meta.capabilities) {
          // 单向模式下仅提供最小平台/版本展示信息，绝不泄漏 Hub 会话列表
          hubCapabilities = {
            ...(meta.capabilities.version ? { version: meta.capabilities.version } : {}),
            platform: meta.capabilities.platform,
            arch: meta.capabilities.arch,
            hostname: meta.capabilities.hostname,
            agents: []
          };
        }
      } catch {
        /* fallback to basic hub welcome */
      }
    }
    if (!this.isConnected()) return;
    this.sendFrame({
      type: 'welcome',
      protocolVersion: NODE_PROTOCOL_VERSION,
      hubInstanceId: this.hubInstanceId,
      hubName,
      ...(hubCapabilities ? { hubCapabilities } : {}),
      ...(this.bidirectionalValue && hubSessions ? { hubSessions } : {}),
      bidirectional: this.bidirectionalValue,
      nodeId: this.nodeId,
      nodeName: this.nodeName,
      heartbeatIntervalMs: this.heartbeatIntervalMs
    });
  }

  private handleFrame(frame: TunnelFrame): void {
    switch (frame.type) {
      case 'hello': {
        this.callbacks.onHello?.({
          instanceId: frame.instanceId,
          ...(frame.name ? { name: frame.name } : {}),
          capabilities: frame.capabilities,
          ...(frame.sessions ? { sessions: frame.sessions } : {}),
          ...(frame.bidirectionalRequested !== undefined ? { bidirectionalRequested: frame.bidirectionalRequested } : {})
        });
        void this.sendWelcomeFrame();
        return;
      }
      case 'sync': {
        this.callbacks.onSync?.({
          ...(frame.capabilities ? { capabilities: frame.capabilities } : {}),
          ...(frame.sessions ? { sessions: frame.sessions } : {})
        });
        return;
      }
      case 'event': {
        this.callbacks.onEvent?.({ kind: frame.kind, payload: frame.payload });
        return;
      }
      case 'ping': {
        this.sendFrame({ type: 'pong', id: frame.id, ts: frame.ts });
        return;
      }
      case 'pong': {
        const pending = this.pendingPings.get(frame.id);
        if (!pending) return;
        this.pendingPings.delete(frame.id);
        clearTimeout(pending.timer);
        const latencyMs = Math.max(0, Date.now() - pending.sentAt);
        this.latencyMsValue = latencyMs;
        this.callbacks.onLatency?.(latencyMs);
        pending.resolve({ ok: true, latencyMs });
        return;
      }
      default: {
        // 先交给 Hub 发起流的响应多路复用器；未命中时交给双向入站执行器（严格命名空间隔离）
        if (this.outboundMux.handleFrame(frame)) return;
        if (this.inboundExecutor) {
          this.inboundExecutor.handleFrame(frame);
        } else if (frame.type === 'http_req') {
          this.sendFrame({
            type: 'http_res_error',
            streamId: frame.streamId,
            status: 403,
            code: 'NODE_REVERSE_PROXY_DENIED',
            message: 'Hub 未启用双向反向代理'
          });
        } else if (frame.type === 'ws_open') {
          this.sendFrame({
            type: 'ws_error',
            streamId: frame.streamId,
            status: 403,
            message: 'Hub 未启用双向反向代理'
          });
        }
      }
    }
  }

  request(req: NodeProxyRequest): Promise<NodeProxyResponse> {
    return this.outboundMux.request(req);
  }

  requestJson<T = unknown>(req: NodeProxyRequest): Promise<T> {
    return this.outboundMux.requestJson<T>(req);
  }

  openWebSocket(options: NodeWsOpenOptions): Promise<NodeWsBridge> {
    return this.outboundMux.openWebSocket(options);
  }

  async ping(timeoutMs = 5_000): Promise<NodePingResult> {
    if (!this.isConnected()) {
      return { ok: false, latencyMs: 0, error: '节点隧道当前离线' };
    }
    const id = makeId('tping');
    const sentAt = Date.now();
    return await new Promise<NodePingResult>(resolve => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(id);
        resolve({ ok: false, latencyMs: Math.max(0, Date.now() - sentAt), error: `心跳超时（${timeoutMs}ms）` });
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

  /** 吊销节点时使用：发送显式 revoke 帧后以专用码 4003 关闭，告知 Spoke 停止自动重连。 */
  revokeAndClose(reason = '节点已被吊销'): void {
    if (this.isConnected()) {
      this.sendFrame({ type: 'revoke', reason });
    }
    this.close(reason, 4003);
  }

  close(reason = 'closed', code = 1000): void {
    const wasOpen = this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING;
    this.teardown(reason);
    if (wasOpen) {
      try {
        this.socket.close(code, reason.slice(0, 120));
      } catch {
        try { this.socket.terminate(); } catch { /* ignore */ }
      }
    }
  }

  private teardown(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const [id, pending] of this.pendingPings) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, latencyMs: Math.max(0, Date.now() - pending.sentAt), error: reason });
      this.pendingPings.delete(id);
    }
    this.outboundMux.teardown(reason);
    this.inboundExecutor?.cleanup('tunnel_disconnected');
    this.callbacks.onDisconnected?.(reason);
  }
}
