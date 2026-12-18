import { WebSocket } from 'ws';
import {
  isAllowedNodeProxyWsPath,
  makeId,
  MAX_NODE_PROXY_HOPS,
  NODE_HOP_HEADER,
  NODE_ORIGIN_HEADER,
  NODE_PROTOCOL_VERSION,
  RuntimeError,
  type NodeCapabilities,
  type NodeSessionSummary,
  type TunnelFrame
} from '@agent-dock/agent-dock-shared';
import { sanitizeProxyRequestHeaders, sanitizeProxyResponseHeaders } from './security.js';
import {
  assertValidProxyRequest,
  normalizeBodyBuffer,
  readProxyJsonResponse,
  type NodePingResult,
  type NodeProxyRequest,
  type NodeProxyResponse,
  type NodeTransport,
  type NodeWsBridge,
  type NodeWsOpenOptions
} from './transport.js';

const REQUEST_CHUNK_BYTES = 64 * 1024;
const STREAM_HIGH_WATER_CHUNKS = 64;
const STREAM_LOW_WATER_CHUNKS = 16;

interface PendingHttpStream {
  streamId: string;
  headerTimer?: NodeJS.Timeout;
  resolveStart?: (response: NodeProxyResponse) => void;
  rejectStart?: (error: Error) => void;
  started: boolean;
  ended: boolean;
  pausedUpstream: boolean;
  error?: Error;
  queue: Buffer[];
  waiter?: () => void;
  cleanupAbort?: () => void;
}

interface PendingWsStream {
  streamId: string;
  openTimer?: NodeJS.Timeout;
  resolveOpen?: (bridge: NodeWsBridge) => void;
  rejectOpen?: (error: Error) => void;
  opened: boolean;
  closed: boolean;
  messageListeners: Set<(data: Buffer, isBinary: boolean) => void>;
  closeListeners: Set<(code?: number, reason?: string) => void>;
  errorListeners: Set<(error: Error) => void>;
  cleanupAbort?: () => void;
}

export interface ReverseWsTunnelTransportCallbacks {
  onHello?: (info: { instanceId: string; name?: string; capabilities: NodeCapabilities; sessions?: NodeSessionSummary[] }) => void;
  onSync?: (info: { capabilities?: NodeCapabilities; sessions?: NodeSessionSummary[] }) => void;
  onEvent?: (event: { kind: 'session_status' | 'task_report' | 'session_updated'; payload: Record<string, unknown> }) => void;
  onLatency?: (latencyMs: number) => void;
  onDisconnected?: (reason?: string) => void;
}

export interface ReverseWsTunnelTransportOptions {
  nodeId: string;
  nodeName: string;
  hubInstanceId: string;
  socket: WebSocket;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  defaultTimeoutMs?: number;
  callbacks?: ReverseWsTunnelTransportCallbacks;
}

/**
 * Hub 侧反向 WSS 隧道传输实现：
 * 接管 Spoke 主动建立的单条 WebSocket，提供与 DirectHttpTransport 完全一致的
 * HTTP / SSE 流式透传（含取消与背压）、子 WebSocket 终端透传及双向心跳能力。
 */
export class ReverseWsTunnelTransport implements NodeTransport {
  readonly mode = 'tunnel' as const;
  readonly nodeId: string;
  private readonly nodeName: string;
  private readonly hubInstanceId: string;
  private readonly socket: WebSocket;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly callbacks: ReverseWsTunnelTransportCallbacks;

  private readonly httpStreams = new Map<string, PendingHttpStream>();
  private readonly wsStreams = new Map<string, PendingWsStream>();
  private readonly pendingPings = new Map<string, { sentAt: number; resolve: (result: NodePingResult) => void; timer: NodeJS.Timeout }>();
  private heartbeatTimer?: NodeJS.Timeout;
  private closed = false;
  private latencyMsValue: number | null = null;
  private lastActivityMs = Date.now();

  constructor(options: ReverseWsTunnelTransportOptions) {
    this.nodeId = options.nodeId;
    this.nodeName = options.nodeName;
    this.hubInstanceId = options.hubInstanceId;
    this.socket = options.socket;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 10_000;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.callbacks = options.callbacks ?? {};

    this.bindSocket();
    this.startHeartbeat();
  }

  get latencyMs(): number | null {
    return this.latencyMsValue;
  }

  isConnected(): boolean {
    return !this.closed && this.socket.readyState === WebSocket.OPEN;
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
          // 心跳连续超时，主动断开让 Spoke 走重连流程
          const idleMs = Date.now() - this.lastActivityMs;
          if (idleMs >= this.heartbeatIntervalMs + this.heartbeatTimeoutMs) {
            try { this.socket.terminate(); } catch { /* ignore */ }
          }
        }
      });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  private handleFrame(frame: TunnelFrame): void {
    switch (frame.type) {
      case 'hello': {
        this.callbacks.onHello?.({
          instanceId: frame.instanceId,
          ...(frame.name ? { name: frame.name } : {}),
          capabilities: frame.capabilities,
          ...(frame.sessions ? { sessions: frame.sessions } : {})
        });
        this.sendFrame({
          type: 'welcome',
          protocolVersion: NODE_PROTOCOL_VERSION,
          hubInstanceId: this.hubInstanceId,
          nodeId: this.nodeId,
          nodeName: this.nodeName,
          heartbeatIntervalMs: this.heartbeatIntervalMs
        });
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
      case 'http_res_start': {
        const stream = this.httpStreams.get(frame.streamId);
        if (!stream || stream.started) return;
        stream.started = true;
        if (stream.headerTimer) {
          clearTimeout(stream.headerTimer);
          stream.headerTimer = undefined;
        }
        const responseHeaders = sanitizeProxyResponseHeaders(frame.headers);
        const transport = this;
        const cancel = (reason?: string) => {
          if (stream.ended) return;
          stream.ended = true;
          stream.cleanupAbort?.();
          transport.httpStreams.delete(stream.streamId);
          transport.sendFrame({ type: 'http_cancel', streamId: stream.streamId, ...(reason ? { reason } : {}) });
          stream.waiter?.();
          stream.waiter = undefined;
        };
        const iterable: AsyncIterable<Buffer> = {
          async *[Symbol.asyncIterator]() {
            try {
              while (true) {
                while (stream.queue.length > 0) {
                  const next = stream.queue.shift()!;
                  if (stream.pausedUpstream && stream.queue.length <= STREAM_LOW_WATER_CHUNKS) {
                    stream.pausedUpstream = false;
                    transport.sendFrame({ type: 'http_resume', streamId: stream.streamId });
                  }
                  yield next;
                }
                if (stream.error) throw stream.error;
                if (stream.ended) return;
                await new Promise<void>(resolveWait => {
                  stream.waiter = resolveWait;
                });
              }
            } finally {
              if (!stream.ended) cancel('consumer_closed');
              else {
                stream.cleanupAbort?.();
                transport.httpStreams.delete(stream.streamId);
              }
            }
          }
        };
        stream.resolveStart?.({
          status: frame.status,
          headers: responseHeaders,
          stream: iterable,
          cancel,
          pause: () => {
            if (!stream.ended && !stream.pausedUpstream) {
              stream.pausedUpstream = true;
              transport.sendFrame({ type: 'http_pause', streamId: stream.streamId });
            }
          },
          resume: () => {
            if (!stream.ended && stream.pausedUpstream) {
              stream.pausedUpstream = false;
              transport.sendFrame({ type: 'http_resume', streamId: stream.streamId });
            }
          }
        });
        stream.resolveStart = undefined;
        stream.rejectStart = undefined;
        return;
      }
      case 'http_res_chunk': {
        const stream = this.httpStreams.get(frame.streamId);
        if (!stream || stream.ended) return;
        const buf = Buffer.from(frame.data, frame.encoding === 'base64' ? 'base64' : 'utf8');
        if (buf.length > 0) {
          stream.queue.push(buf);
          if (!stream.pausedUpstream && stream.queue.length >= STREAM_HIGH_WATER_CHUNKS) {
            stream.pausedUpstream = true;
            this.sendFrame({ type: 'http_pause', streamId: stream.streamId });
          }
          stream.waiter?.();
          stream.waiter = undefined;
        }
        return;
      }
      case 'http_res_end': {
        const stream = this.httpStreams.get(frame.streamId);
        if (!stream) return;
        stream.ended = true;
        stream.cleanupAbort?.();
        this.httpStreams.delete(frame.streamId);
        if (!stream.started) {
          if (stream.headerTimer) clearTimeout(stream.headerTimer);
          stream.rejectStart?.(new RuntimeError('NODE_TUNNEL_PROTOCOL_ERROR', '远端隧道在发送响应头前提前结束', 502));
        } else {
          stream.waiter?.();
          stream.waiter = undefined;
        }
        return;
      }
      case 'http_res_error': {
        const stream = this.httpStreams.get(frame.streamId);
        if (!stream) return;
        const err = new RuntimeError(frame.code ?? 'NODE_TUNNEL_ERROR', frame.message, frame.status ?? 502);
        stream.ended = true;
        stream.error = err;
        stream.cleanupAbort?.();
        this.httpStreams.delete(frame.streamId);
        if (!stream.started) {
          if (stream.headerTimer) clearTimeout(stream.headerTimer);
          stream.rejectStart?.(err);
        } else {
          stream.waiter?.();
          stream.waiter = undefined;
        }
        return;
      }
      case 'ws_opened': {
        const wsStream = this.wsStreams.get(frame.streamId);
        if (!wsStream || wsStream.opened || wsStream.closed) return;
        wsStream.opened = true;
        if (wsStream.openTimer) {
          clearTimeout(wsStream.openTimer);
          wsStream.openTimer = undefined;
        }
        const transport = this;
        const bridge: NodeWsBridge = {
          send(data, isBinary) {
            if (wsStream.closed || !transport.isConnected()) return;
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
            const binary = Boolean(isBinary);
            transport.sendFrame({
              type: 'ws_data',
              streamId: wsStream.streamId,
              data: binary ? buf.toString('base64') : buf.toString('utf8'),
              encoding: binary ? 'base64' : 'utf8',
              binary
            });
          },
          close(code, reason) {
            if (wsStream.closed) return;
            wsStream.closed = true;
            wsStream.cleanupAbort?.();
            transport.wsStreams.delete(wsStream.streamId);
            transport.sendFrame({
              type: 'ws_close',
              streamId: wsStream.streamId,
              ...(code !== undefined ? { code } : {}),
              ...(reason ? { reason } : {})
            });
          },
          onMessage(listener) { wsStream.messageListeners.add(listener); },
          onClose(listener) { wsStream.closeListeners.add(listener); },
          onError(listener) { wsStream.errorListeners.add(listener); }
        };
        wsStream.resolveOpen?.(bridge);
        wsStream.resolveOpen = undefined;
        wsStream.rejectOpen = undefined;
        return;
      }
      case 'ws_data': {
        const wsStream = this.wsStreams.get(frame.streamId);
        if (!wsStream || wsStream.closed) return;
        const buf = Buffer.from(frame.data, frame.encoding === 'base64' ? 'base64' : 'utf8');
        const binary = Boolean(frame.binary);
        for (const listener of wsStream.messageListeners) {
          try { listener(buf, binary); } catch { /* ignore */ }
        }
        return;
      }
      case 'ws_close': {
        const wsStream = this.wsStreams.get(frame.streamId);
        if (!wsStream || wsStream.closed) return;
        wsStream.closed = true;
        wsStream.cleanupAbort?.();
        this.wsStreams.delete(frame.streamId);
        if (!wsStream.opened) {
          if (wsStream.openTimer) clearTimeout(wsStream.openTimer);
          wsStream.rejectOpen?.(new RuntimeError('NODE_WS_CLOSED', frame.reason || '远端终端连接已关闭', 502));
          return;
        }
        for (const listener of wsStream.closeListeners) {
          try { listener(frame.code, frame.reason); } catch { /* ignore */ }
        }
        return;
      }
      case 'ws_error': {
        const wsStream = this.wsStreams.get(frame.streamId);
        if (!wsStream || wsStream.closed) return;
        wsStream.closed = true;
        wsStream.cleanupAbort?.();
        this.wsStreams.delete(frame.streamId);
        const err = new RuntimeError('NODE_WS_ERROR', frame.message, frame.status ?? 502);
        if (!wsStream.opened) {
          if (wsStream.openTimer) clearTimeout(wsStream.openTimer);
          wsStream.rejectOpen?.(err);
          return;
        }
        for (const listener of wsStream.errorListeners) {
          try { listener(err); } catch { /* ignore */ }
        }
        for (const listener of wsStream.closeListeners) {
          try { listener(1011, frame.message); } catch { /* ignore */ }
        }
        return;
      }
    }
  }

  async request(req: NodeProxyRequest): Promise<NodeProxyResponse> {
    if (!this.isConnected()) {
      throw new RuntimeError('NODE_OFFLINE', '远端节点隧道当前离线', 503);
    }
    const hop = assertValidProxyRequest(req);
    const streamId = makeId('thttp');
    const bodyBuf = normalizeBodyBuffer(req.body);
    const headers: Record<string, string> = {
      ...sanitizeProxyRequestHeaders(req.headers),
      [NODE_HOP_HEADER]: String(hop + 1),
      [NODE_ORIGIN_HEADER]: this.hubInstanceId
    };

    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    return await new Promise<NodeProxyResponse>((resolve, reject) => {
      const pending: PendingHttpStream = {
        streamId,
        resolveStart: resolve,
        rejectStart: reject,
        started: false,
        ended: false,
        pausedUpstream: false,
        queue: []
      };

      const onAbort = () => {
        if (pending.ended) return;
        pending.ended = true;
        if (pending.headerTimer) clearTimeout(pending.headerTimer);
        this.httpStreams.delete(streamId);
        this.sendFrame({ type: 'http_cancel', streamId, reason: 'aborted' });
        if (!pending.started) {
          pending.rejectStart?.(new RuntimeError('NODE_REQUEST_ABORTED', '跨节点请求已取消', 499));
        } else {
          pending.waiter?.();
          pending.waiter = undefined;
        }
      };

      if (req.signal) {
        if (req.signal.aborted) {
          reject(new RuntimeError('NODE_REQUEST_ABORTED', '跨节点请求已取消', 499));
          return;
        }
        req.signal.addEventListener('abort', onAbort, { once: true });
        pending.cleanupAbort = () => req.signal?.removeEventListener('abort', onAbort);
      }

      if (timeoutMs > 0) {
        pending.headerTimer = setTimeout(() => {
          if (pending.started || pending.ended) return;
          pending.ended = true;
          pending.cleanupAbort?.();
          this.httpStreams.delete(streamId);
          this.sendFrame({ type: 'http_cancel', streamId, reason: 'timeout' });
          pending.rejectStart?.(new RuntimeError('NODE_TIMEOUT', `远端隧道节点响应超时（${timeoutMs}ms）`, 504));
        }, timeoutMs);
        pending.headerTimer.unref();
      }

      this.httpStreams.set(streamId, pending);

      const hasBody = Boolean(bodyBuf && bodyBuf.length > 0);
      const sent = this.sendFrame({
        type: 'http_req',
        streamId,
        method: req.method.toUpperCase(),
        path: req.path,
        headers,
        hasBody
      });
      if (!sent) {
        if (pending.headerTimer) clearTimeout(pending.headerTimer);
        pending.cleanupAbort?.();
        this.httpStreams.delete(streamId);
        reject(new RuntimeError('NODE_OFFLINE', '远端节点隧道发送失败', 503));
        return;
      }

      if (bodyBuf && bodyBuf.length > 0) {
        const contentType = (headers['content-type'] ?? '').toLowerCase();
        const isText = contentType.startsWith('application/json') || contentType.startsWith('text/');
        for (let offset = 0; offset < bodyBuf.length; offset += REQUEST_CHUNK_BYTES) {
          const slice = bodyBuf.subarray(offset, Math.min(bodyBuf.length, offset + REQUEST_CHUNK_BYTES));
          this.sendFrame({
            type: 'http_req_chunk',
            streamId,
            data: isText ? slice.toString('utf8') : slice.toString('base64'),
            encoding: isText ? 'utf8' : 'base64'
          });
        }
        this.sendFrame({ type: 'http_req_end', streamId });
      }
    });
  }

  async requestJson<T = unknown>(req: NodeProxyRequest): Promise<T> {
    const response = await this.request(req);
    return await readProxyJsonResponse<T>(response);
  }

  async openWebSocket(options: NodeWsOpenOptions): Promise<NodeWsBridge> {
    if (!this.isConnected()) {
      throw new RuntimeError('NODE_OFFLINE', '远端节点隧道当前离线', 503);
    }
    const hop = options.hop ?? 0;
    if (!Number.isInteger(hop) || hop < 0 || hop >= MAX_NODE_PROXY_HOPS) {
      throw new RuntimeError('NODE_PROXY_HOP_LIMIT', `跨节点代理跳数超限（最多允许 ${MAX_NODE_PROXY_HOPS} 跳）`, 508);
    }
    if (!isAllowedNodeProxyWsPath(options.path)) {
      throw new RuntimeError('NODE_PROXY_PATH_DENIED', `禁止跨节点代理该 WebSocket 路径：${options.path}`, 403);
    }

    const streamId = makeId('tws');
    const headers: Record<string, string> = {
      ...sanitizeProxyRequestHeaders(options.headers),
      [NODE_HOP_HEADER]: String(hop + 1),
      [NODE_ORIGIN_HEADER]: this.hubInstanceId
    };
    const timeoutMs = options.timeoutMs ?? 15_000;

    return await new Promise<NodeWsBridge>((resolve, reject) => {
      const wsStream: PendingWsStream = {
        streamId,
        resolveOpen: resolve,
        rejectOpen: reject,
        opened: false,
        closed: false,
        messageListeners: new Set(),
        closeListeners: new Set(),
        errorListeners: new Set()
      };

      const onAbort = () => {
        if (wsStream.closed) return;
        wsStream.closed = true;
        if (wsStream.openTimer) clearTimeout(wsStream.openTimer);
        this.wsStreams.delete(streamId);
        this.sendFrame({ type: 'ws_close', streamId, code: 1000, reason: 'aborted' });
        if (!wsStream.opened) {
          wsStream.rejectOpen?.(new RuntimeError('NODE_WS_ABORTED', '远端终端连接已取消', 499));
        }
      };
      if (options.signal) {
        if (options.signal.aborted) {
          reject(new RuntimeError('NODE_WS_ABORTED', '远端终端连接已取消', 499));
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
        wsStream.cleanupAbort = () => options.signal?.removeEventListener('abort', onAbort);
      }

      if (timeoutMs > 0) {
        wsStream.openTimer = setTimeout(() => {
          if (wsStream.opened || wsStream.closed) return;
          wsStream.closed = true;
          wsStream.cleanupAbort?.();
          this.wsStreams.delete(streamId);
          this.sendFrame({ type: 'ws_close', streamId, code: 1011, reason: 'timeout' });
          wsStream.rejectOpen?.(new RuntimeError('NODE_WS_TIMEOUT', `远端终端连接超时（${timeoutMs}ms）`, 504));
        }, timeoutMs);
        wsStream.openTimer.unref();
      }

      this.wsStreams.set(streamId, wsStream);
      const sent = this.sendFrame({ type: 'ws_open', streamId, path: options.path, headers });
      if (!sent) {
        if (wsStream.openTimer) clearTimeout(wsStream.openTimer);
        wsStream.cleanupAbort?.();
        this.wsStreams.delete(streamId);
        reject(new RuntimeError('NODE_OFFLINE', '远端节点隧道已断开', 503));
      }
    });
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
    const disconnectError = new RuntimeError('NODE_DISCONNECTED', reason || '远端节点隧道已断开', 503);
    for (const [id, pending] of this.pendingPings) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, latencyMs: Math.max(0, Date.now() - pending.sentAt), error: reason });
      this.pendingPings.delete(id);
    }
    for (const stream of this.httpStreams.values()) {
      if (stream.headerTimer) clearTimeout(stream.headerTimer);
      stream.ended = true;
      stream.error = disconnectError;
      stream.cleanupAbort?.();
      if (!stream.started) {
        stream.rejectStart?.(disconnectError);
      } else {
        stream.waiter?.();
        stream.waiter = undefined;
      }
    }
    this.httpStreams.clear();
    for (const wsStream of this.wsStreams.values()) {
      if (wsStream.openTimer) clearTimeout(wsStream.openTimer);
      wsStream.closed = true;
      wsStream.cleanupAbort?.();
      if (!wsStream.opened) {
        wsStream.rejectOpen?.(disconnectError);
      } else {
        for (const listener of wsStream.closeListeners) {
          try { listener(1011, reason); } catch { /* ignore */ }
        }
      }
    }
    this.wsStreams.clear();
    this.callbacks.onDisconnected?.(reason);
  }
}
