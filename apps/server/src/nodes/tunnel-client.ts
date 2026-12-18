import http from 'node:http';
import https from 'node:https';
import { WebSocket } from 'ws';
import {
  isAllowedNodeProxyPath,
  isAllowedNodeProxyWsPath,
  makeId,
  MAX_NODE_PROXY_HOPS,
  NODE_AUTH_HEADER,
  NODE_HOP_HEADER,
  NODE_ID_HEADER,
  NODE_PROTOCOL_VERSION,
  parseNodeProxyHop,
  toNodeTunnelWsUrl,
  type NodeCapabilities,
  type NodeSessionSummary,
  type SpokeHubLinkStatus,
  type SpokeLinkStatus,
  type TunnelFrame
} from '@agent-dock/agent-dock-shared';
import {
  INTERNAL_SPOKE_AUTH_HEADER,
  redactNodeSecrets,
  sanitizeProxyRequestHeaders,
  sanitizeProxyResponseHeaders
} from './security.js';
import type { StoredHubLinkRecord } from './store.js';

export interface SpokeTunnelClientOptions {
  link: StoredHubLinkRecord;
  localNodeInstanceId: string;
  localApiBaseUrl: () => string;
  internalSpokeSecret: string;
  collectCapabilities: () => Promise<NodeCapabilities>;
  collectSessionSummaries: () => Promise<NodeSessionSummary[]>;
  onRevoked?: (linkId: string, reason?: string) => void;
  onStatusChanged?: (status: SpokeHubLinkStatus) => void;
  /** 仅测试覆盖：重连退避初始/最大毫秒数与同步间隔。 */
  initialReconnectMs?: number;
  maxReconnectMs?: number;
  syncIntervalMs?: number;
}

interface ActiveLocalHttpStream {
  req: http.ClientRequest;
  res?: http.IncomingMessage;
  destroyed: boolean;
}

/**
 * Spoke 侧反向出站隧道客户端：
 * - 主动拨号 Hub `/api/nodes/tunnel`，NAT / 防火墙后免公网 IP、免 frp；
 * - 自动指数退避 + 抖动重连，重连期间本机正在运行的 Agent 会话不受任何影响；
 * - 收到 Hub `revoke` 或关闭码 4003 时永久停止重连并落库标记 revoked；
 * - 在本机回环执行 Hub 透传的受控 HTTP / SSE / Terminal WS 请求，严格校验白名单与跳数。
 */
export class SpokeTunnelClient {
  readonly linkId: string;
  private readonly link: StoredHubLinkRecord;
  private readonly localNodeInstanceId: string;
  private readonly localApiBaseUrl: () => string;
  private readonly internalSpokeSecret: string;
  private readonly collectCapabilities: () => Promise<NodeCapabilities>;
  private readonly collectSessionSummaries: () => Promise<NodeSessionSummary[]>;
  private readonly onRevoked?: (linkId: string, reason?: string) => void;
  private readonly onStatusChanged?: (status: SpokeHubLinkStatus) => void;
  private readonly initialReconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly syncIntervalMs: number;

  private ws?: WebSocket;
  private status: SpokeLinkStatus = 'disconnected';
  private connectedAt: string | null = null;
  private lastHeartbeatAt: string | null = null;
  private latencyMs: number | null = null;
  private reconnectAttempt = 0;
  private lastError: string | null = null;
  private revokedAt: string | null = null;

  private stopped = false;
  private reconnectTimer?: NodeJS.Timeout;
  private syncTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private readonly pendingPings = new Map<string, number>();
  private readonly activeHttp = new Map<string, ActiveLocalHttpStream>();
  private readonly activeWs = new Map<string, WebSocket>();

  constructor(options: SpokeTunnelClientOptions) {
    this.linkId = options.link.id;
    this.link = options.link;
    this.localNodeInstanceId = options.localNodeInstanceId;
    this.localApiBaseUrl = options.localApiBaseUrl;
    this.internalSpokeSecret = options.internalSpokeSecret;
    this.collectCapabilities = options.collectCapabilities;
    this.collectSessionSummaries = options.collectSessionSummaries;
    this.onRevoked = options.onRevoked;
    this.onStatusChanged = options.onStatusChanged;
    this.initialReconnectMs = options.initialReconnectMs ?? 1_000;
    this.maxReconnectMs = options.maxReconnectMs ?? 30_000;
    this.syncIntervalMs = options.syncIntervalMs ?? 30_000;
    this.revokedAt = options.link.revokedAt ?? null;
    if (this.revokedAt) this.status = 'revoked';
  }

  getStatus(): SpokeHubLinkStatus {
    return {
      id: this.link.id,
      hubUrl: this.link.hubUrl,
      nodeId: this.link.nodeId,
      nodeName: this.link.nodeName,
      hubInstanceId: this.link.hubInstanceId ?? null,
      status: this.status,
      connectedAt: this.connectedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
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
    this.clearTimers();
    this.cleanupActiveStreams();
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

  private clearTimers(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = undefined; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = undefined; }
    this.pendingPings.clear();
  }

  private cleanupActiveStreams(): void {
    for (const active of this.activeHttp.values()) {
      active.destroyed = true;
      try { active.res?.destroy(); } catch { /* ignore */ }
      try { active.req.destroy(); } catch { /* ignore */ }
    }
    this.activeHttp.clear();
    for (const localWs of this.activeWs.values()) {
      try { localWs.close(1011, 'tunnel_disconnected'); } catch {
        try { localWs.terminate(); } catch { /* ignore */ }
      }
    }
    this.activeWs.clear();
  }

  private connect(): void {
    if (this.stopped || this.revokedAt) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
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
      this.connectedAt = new Date().toISOString();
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
      this.clearTimers();
      this.cleanupActiveStreams();
      const reason = reasonBuf.toString('utf8');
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
    this.clearTimers();
    this.cleanupActiveStreams();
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
    // 加入 0~25% 随机抖动，避免多节点同时重连惊群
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
        sessions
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
      this.pendingPings.set(id, Date.now());
      this.sendFrame({ type: 'ping', id, ts: Date.now() });
    }, 25_000);
    this.pingTimer.unref();
  }

  private handleFrame(frame: TunnelFrame): void {
    switch (frame.type) {
      case 'welcome': {
        this.lastHeartbeatAt = new Date().toISOString();
        this.onStatusChanged?.(this.getStatus());
        return;
      }
      case 'revoke': {
        this.handleRevoked(frame.reason);
        return;
      }
      case 'ping': {
        this.lastHeartbeatAt = new Date().toISOString();
        this.sendFrame({ type: 'pong', id: frame.id, ts: frame.ts });
        return;
      }
      case 'pong': {
        const sentAt = this.pendingPings.get(frame.id);
        this.pendingPings.delete(frame.id);
        this.lastHeartbeatAt = new Date().toISOString();
        if (sentAt !== undefined) {
          this.latencyMs = Math.max(0, Date.now() - sentAt);
        }
        return;
      }
      case 'http_req': {
        this.handleHttpReq(frame);
        return;
      }
      case 'http_req_chunk': {
        const active = this.activeHttp.get(frame.streamId);
        if (!active || active.destroyed) return;
        const buf = Buffer.from(frame.data, frame.encoding === 'base64' ? 'base64' : 'utf8');
        if (buf.length > 0) active.req.write(buf);
        return;
      }
      case 'http_req_end': {
        const active = this.activeHttp.get(frame.streamId);
        if (!active || active.destroyed) return;
        if (!active.req.writableEnded) active.req.end();
        return;
      }
      case 'http_cancel': {
        const active = this.activeHttp.get(frame.streamId);
        if (!active) return;
        active.destroyed = true;
        this.activeHttp.delete(frame.streamId);
        try { active.res?.destroy(); } catch { /* ignore */ }
        try { active.req.destroy(); } catch { /* ignore */ }
        return;
      }
      case 'http_pause': {
        const active = this.activeHttp.get(frame.streamId);
        if (active?.res && !active.res.destroyed) active.res.pause();
        return;
      }
      case 'http_resume': {
        const active = this.activeHttp.get(frame.streamId);
        if (active?.res && !active.res.destroyed) active.res.resume();
        return;
      }
      case 'ws_open': {
        this.handleWsOpen(frame);
        return;
      }
      case 'ws_data': {
        const localWs = this.activeWs.get(frame.streamId);
        if (!localWs || localWs.readyState !== WebSocket.OPEN) return;
        const buf = Buffer.from(frame.data, frame.encoding === 'base64' ? 'base64' : 'utf8');
        localWs.send(buf, { binary: Boolean(frame.binary) });
        return;
      }
      case 'ws_close': {
        const localWs = this.activeWs.get(frame.streamId);
        if (!localWs) return;
        this.activeWs.delete(frame.streamId);
        try { localWs.close(frame.code ?? 1000, frame.reason ?? ''); } catch {
          try { localWs.terminate(); } catch { /* ignore */ }
        }
        return;
      }
    }
  }

  private handleHttpReq(frame: Extract<TunnelFrame, { type: 'http_req' }>): void {
    // 防御纵深：Spoke 侧再次校验白名单与跳数，防止恶意或误配 Hub 发起 SSRF / 链式循环代理
    if (!isAllowedNodeProxyPath(frame.path)) {
      this.sendFrame({
        type: 'http_res_error',
        streamId: frame.streamId,
        status: 403,
        code: 'NODE_PROXY_PATH_DENIED',
        message: `禁止代理该路径：${frame.path}`
      });
      return;
    }
    const parsedHop = parseNodeProxyHop(frame.headers[NODE_HOP_HEADER]);
    if (!parsedHop.valid || parsedHop.hop > MAX_NODE_PROXY_HOPS) {
      this.sendFrame({
        type: 'http_res_error',
        streamId: frame.streamId,
        status: 508,
        code: 'NODE_PROXY_HOP_LIMIT',
        message: '跨节点代理跳数超限'
      });
      return;
    }

    const baseUrl = this.localApiBaseUrl();
    const targetUrl = new URL(frame.path, `${baseUrl.replace(/\/+$/, '')}/`);
    const isHttps = targetUrl.protocol === 'https:';
    const requester = isHttps ? https : http;
    const headers: Record<string, string> = {
      ...sanitizeProxyRequestHeaders(frame.headers),
      [INTERNAL_SPOKE_AUTH_HEADER]: this.internalSpokeSecret,
      [NODE_HOP_HEADER]: String(Math.max(1, parsedHop.hop))
    };

    const localReq = requester.request(targetUrl, {
      method: frame.method.toUpperCase(),
      headers
    });
    const active: ActiveLocalHttpStream = { req: localReq, destroyed: false };
    this.activeHttp.set(frame.streamId, active);

    localReq.on('response', localRes => {
      if (active.destroyed) {
        localRes.destroy();
        return;
      }
      active.res = localRes;
      const sanitizedHeaders = sanitizeProxyResponseHeaders(localRes.headers);
      const contentType = (sanitizedHeaders['content-type'] ?? '').toLowerCase();
      const isTextStream = contentType.startsWith('text/')
        || contentType.startsWith('application/json')
        || contentType.startsWith('application/javascript');

      this.sendFrame({
        type: 'http_res_start',
        streamId: frame.streamId,
        status: localRes.statusCode ?? 500,
        headers: sanitizedHeaders
      });

      localRes.on('data', chunk => {
        if (active.destroyed) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!buf.length) return;
        this.sendFrame({
          type: 'http_res_chunk',
          streamId: frame.streamId,
          data: isTextStream ? buf.toString('utf8') : buf.toString('base64'),
          encoding: isTextStream ? 'utf8' : 'base64'
        });
      });

      localRes.on('end', () => {
        if (active.destroyed) return;
        active.destroyed = true;
        this.activeHttp.delete(frame.streamId);
        this.sendFrame({ type: 'http_res_end', streamId: frame.streamId });
      });

      localRes.on('error', error => {
        if (active.destroyed) return;
        active.destroyed = true;
        this.activeHttp.delete(frame.streamId);
        this.sendFrame({
          type: 'http_res_error',
          streamId: frame.streamId,
          status: 502,
          code: 'SPOKE_RESPONSE_ERROR',
          message: redactNodeSecrets(error.message)
        });
      });
    });

    localReq.on('error', error => {
      if (active.destroyed) return;
      active.destroyed = true;
      this.activeHttp.delete(frame.streamId);
      this.sendFrame({
        type: 'http_res_error',
        streamId: frame.streamId,
        status: 502,
        code: 'SPOKE_LOCAL_ERROR',
        message: redactNodeSecrets(error.message)
      });
    });

    if (!frame.hasBody) {
      localReq.end();
    }
  }

  private handleWsOpen(frame: Extract<TunnelFrame, { type: 'ws_open' }>): void {
    if (!isAllowedNodeProxyWsPath(frame.path)) {
      this.sendFrame({
        type: 'ws_error',
        streamId: frame.streamId,
        status: 403,
        message: `禁止代理该 WebSocket 路径：${frame.path}`
      });
      return;
    }
    const parsedHop = parseNodeProxyHop(frame.headers?.[NODE_HOP_HEADER]);
    if (!parsedHop.valid || parsedHop.hop > MAX_NODE_PROXY_HOPS) {
      this.sendFrame({
        type: 'ws_error',
        streamId: frame.streamId,
        status: 508,
        message: '跨节点代理跳数超限'
      });
      return;
    }

    const targetUrl = new URL(frame.path, `${this.localApiBaseUrl().replace(/\/+$/, '')}/`);
    targetUrl.protocol = targetUrl.protocol === 'https:' ? 'wss:' : 'ws:';

    const localWs = new WebSocket(targetUrl.toString(), {
      headers: {
        ...sanitizeProxyRequestHeaders(frame.headers),
        [INTERNAL_SPOKE_AUTH_HEADER]: this.internalSpokeSecret,
        [NODE_HOP_HEADER]: String(Math.max(1, parsedHop.hop))
      },
      handshakeTimeout: 10_000
    });
    this.activeWs.set(frame.streamId, localWs);

    localWs.once('open', () => {
      if (this.activeWs.get(frame.streamId) !== localWs) {
        localWs.close();
        return;
      }
      this.sendFrame({ type: 'ws_opened', streamId: frame.streamId });
    });

    localWs.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 502;
      res.resume();
      this.activeWs.delete(frame.streamId);
      this.sendFrame({
        type: 'ws_error',
        streamId: frame.streamId,
        status,
        message: `本机终端握手失败（HTTP ${status}）`
      });
    });

    localWs.on('message', (raw, isBinary) => {
      if (this.activeWs.get(frame.streamId) !== localWs) return;
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw);
      this.sendFrame({
        type: 'ws_data',
        streamId: frame.streamId,
        data: isBinary ? buf.toString('base64') : buf.toString('utf8'),
        encoding: isBinary ? 'base64' : 'utf8',
        binary: isBinary
      });
    });

    localWs.on('close', (code, reasonBuf) => {
      if (this.activeWs.get(frame.streamId) !== localWs) return;
      this.activeWs.delete(frame.streamId);
      this.sendFrame({
        type: 'ws_close',
        streamId: frame.streamId,
        code,
        reason: reasonBuf.toString('utf8')
      });
    });

    localWs.on('error', error => {
      if (this.activeWs.get(frame.streamId) !== localWs) return;
      this.activeWs.delete(frame.streamId);
      this.sendFrame({
        type: 'ws_error',
        streamId: frame.streamId,
        status: 502,
        message: redactNodeSecrets(error.message)
      });
    });
  }
}
