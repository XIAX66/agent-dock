import http from 'node:http';
import https from 'node:https';
import { WebSocket } from 'ws';
import {
  isAllowedNodeProxyPath,
  isAllowedNodeProxyWsPath,
  makeId,
  MAX_NODE_PROXY_HOPS,
  NODE_HOP_HEADER,
  NODE_ORIGIN_HEADER,
  parseNodeProxyHop,
  RuntimeError,
  type TunnelFrame
} from '@agent-dock/agent-dock-shared';
import {
  firstHeaderValue,
  INTERNAL_SPOKE_AUTH_HEADER,
  redactNodeSecrets,
  sanitizeProxyRequestHeaders,
  sanitizeProxyResponseHeaders
} from './security.js';
import {
  assertValidProxyRequest,
  normalizeBodyBuffer,
  readProxyJsonResponse,
  type NodeProxyRequest,
  type NodeProxyResponse,
  type NodeWsBridge,
  type NodeWsOpenOptions
} from './transport.js';

const REQUEST_CHUNK_BYTES = 64 * 1024;
const STREAM_HIGH_WATER_CHUNKS = 64;
const STREAM_LOW_WATER_CHUNKS = 16;

interface PendingOutboundHttpStream {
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

interface PendingOutboundWsStream {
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

interface ActiveInboundHttpStream {
  req: http.ClientRequest;
  res?: http.IncomingMessage;
  destroyed: boolean;
}

export interface TunnelOutboundReadiness {
  ok: boolean;
  code?: string;
  message?: string;
  statusCode?: number;
}

export interface TunnelOutboundMuxOptions {
  httpStreamPrefix: 'h2s_http' | 's2h_http';
  wsStreamPrefix: 'h2s_ws' | 's2h_ws';
  originInstanceId: string;
  defaultTimeoutMs?: number;
  checkReady: () => TunnelOutboundReadiness;
  sendFrame: (frame: TunnelFrame) => boolean;
}

/**
 * 全双工 WSS 隧道发起侧多路复用器（Hub → Spoke 与 Spoke → Hub 共用同一套流式协议与背压实现）：
 * - 通过 `h2s_*` / `s2h_*` 前缀严格隔离双向 streamId 命名空间；
 * - 支持 HTTP / SSE 分块流式读取、客户端取消（http_cancel）与背压（http_pause/http_resume）；
 * - 支持终端子 WebSocket 透明复用与断联时零泄漏清理。
 */
export class TunnelOutboundMux {
  private readonly httpStreamPrefix: 'h2s_http' | 's2h_http';
  private readonly wsStreamPrefix: 'h2s_ws' | 's2h_ws';
  private readonly originInstanceId: string;
  private readonly defaultTimeoutMs: number;
  private readonly checkReady: () => TunnelOutboundReadiness;
  private readonly sendFrame: (frame: TunnelFrame) => boolean;

  private readonly httpStreams = new Map<string, PendingOutboundHttpStream>();
  private readonly wsStreams = new Map<string, PendingOutboundWsStream>();

  constructor(options: TunnelOutboundMuxOptions) {
    this.httpStreamPrefix = options.httpStreamPrefix;
    this.wsStreamPrefix = options.wsStreamPrefix;
    this.originInstanceId = options.originInstanceId;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.checkReady = options.checkReady;
    this.sendFrame = options.sendFrame;
  }

  private assertReady(): void {
    const ready = this.checkReady();
    if (!ready.ok) {
      throw new RuntimeError(
        ready.code ?? 'NODE_OFFLINE',
        ready.message ?? '远端节点隧道当前离线',
        ready.statusCode ?? 503
      );
    }
  }

  async request(req: NodeProxyRequest): Promise<NodeProxyResponse> {
    this.assertReady();
    const hop = assertValidProxyRequest(req);
    const streamId = makeId(this.httpStreamPrefix);
    const bodyBuf = normalizeBodyBuffer(req.body);
    const headers: Record<string, string> = {
      ...sanitizeProxyRequestHeaders(req.headers),
      [NODE_HOP_HEADER]: String(hop + 1),
      [NODE_ORIGIN_HEADER]: this.originInstanceId
    };

    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    return await new Promise<NodeProxyResponse>((resolve, reject) => {
      const pending: PendingOutboundHttpStream = {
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
    this.assertReady();
    const hop = options.hop ?? 0;
    if (!Number.isInteger(hop) || hop < 0 || hop >= MAX_NODE_PROXY_HOPS) {
      throw new RuntimeError('NODE_PROXY_HOP_LIMIT', `跨节点代理跳数超限（最多允许 ${MAX_NODE_PROXY_HOPS} 跳）`, 508);
    }
    if (!isAllowedNodeProxyWsPath(options.path)) {
      throw new RuntimeError('NODE_PROXY_PATH_DENIED', `禁止跨节点代理该 WebSocket 路径：${options.path}`, 403);
    }

    const streamId = makeId(this.wsStreamPrefix);
    const headers: Record<string, string> = {
      ...sanitizeProxyRequestHeaders(options.headers),
      [NODE_HOP_HEADER]: String(hop + 1),
      [NODE_ORIGIN_HEADER]: this.originInstanceId
    };
    const timeoutMs = options.timeoutMs ?? 15_000;

    return await new Promise<NodeWsBridge>((resolve, reject) => {
      const wsStream: PendingOutboundWsStream = {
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

  /** 处理由本端发起流所对应的响应帧；不属于本端发起流时返回 false。 */
  handleFrame(frame: TunnelFrame): boolean {
    switch (frame.type) {
      case 'http_res_start': {
        const stream = this.httpStreams.get(frame.streamId);
        if (!stream || stream.started) return true;
        stream.started = true;
        if (stream.headerTimer) {
          clearTimeout(stream.headerTimer);
          stream.headerTimer = undefined;
        }
        const responseHeaders = sanitizeProxyResponseHeaders(frame.headers);
        const mux = this;
        const cancel = (reason?: string) => {
          if (stream.ended) return;
          stream.ended = true;
          stream.cleanupAbort?.();
          mux.httpStreams.delete(stream.streamId);
          mux.sendFrame({ type: 'http_cancel', streamId: stream.streamId, ...(reason ? { reason } : {}) });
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
                    mux.sendFrame({ type: 'http_resume', streamId: stream.streamId });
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
                mux.httpStreams.delete(stream.streamId);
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
              mux.sendFrame({ type: 'http_pause', streamId: stream.streamId });
            }
          },
          resume: () => {
            if (!stream.ended && stream.pausedUpstream) {
              stream.pausedUpstream = false;
              mux.sendFrame({ type: 'http_resume', streamId: stream.streamId });
            }
          }
        });
        stream.resolveStart = undefined;
        stream.rejectStart = undefined;
        return true;
      }
      case 'http_res_chunk': {
        const stream = this.httpStreams.get(frame.streamId);
        if (!stream || stream.ended) return true;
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
        return true;
      }
      case 'http_res_end': {
        const stream = this.httpStreams.get(frame.streamId);
        if (!stream) return true;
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
        return true;
      }
      case 'http_res_error': {
        const stream = this.httpStreams.get(frame.streamId);
        if (!stream) return true;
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
        return true;
      }
      case 'ws_opened': {
        const wsStream = this.wsStreams.get(frame.streamId);
        if (!wsStream || wsStream.opened || wsStream.closed) return true;
        wsStream.opened = true;
        if (wsStream.openTimer) {
          clearTimeout(wsStream.openTimer);
          wsStream.openTimer = undefined;
        }
        const mux = this;
        const bridge: NodeWsBridge = {
          send(data, isBinary) {
            if (wsStream.closed || !mux.checkReady().ok) return;
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
            const binary = Boolean(isBinary);
            mux.sendFrame({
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
            mux.wsStreams.delete(wsStream.streamId);
            mux.sendFrame({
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
        return true;
      }
      case 'ws_data': {
        const wsStream = this.wsStreams.get(frame.streamId);
        if (!wsStream) return false;
        if (wsStream.closed) return true;
        const buf = Buffer.from(frame.data, frame.encoding === 'base64' ? 'base64' : 'utf8');
        const binary = Boolean(frame.binary);
        for (const listener of wsStream.messageListeners) {
          try { listener(buf, binary); } catch { /* ignore */ }
        }
        return true;
      }
      case 'ws_close': {
        const wsStream = this.wsStreams.get(frame.streamId);
        if (!wsStream) return false;
        if (wsStream.closed) return true;
        wsStream.closed = true;
        wsStream.cleanupAbort?.();
        this.wsStreams.delete(frame.streamId);
        if (!wsStream.opened) {
          if (wsStream.openTimer) clearTimeout(wsStream.openTimer);
          wsStream.rejectOpen?.(new RuntimeError('NODE_WS_CLOSED', frame.reason || '远端终端连接已关闭', 502));
          return true;
        }
        for (const listener of wsStream.closeListeners) {
          try { listener(frame.code, frame.reason); } catch { /* ignore */ }
        }
        return true;
      }
      case 'ws_error': {
        const wsStream = this.wsStreams.get(frame.streamId);
        if (!wsStream) return false;
        if (wsStream.closed) return true;
        wsStream.closed = true;
        wsStream.cleanupAbort?.();
        this.wsStreams.delete(frame.streamId);
        const err = new RuntimeError('NODE_WS_ERROR', frame.message, frame.status ?? 502);
        if (!wsStream.opened) {
          if (wsStream.openTimer) clearTimeout(wsStream.openTimer);
          wsStream.rejectOpen?.(err);
          return true;
        }
        for (const listener of wsStream.errorListeners) {
          try { listener(err); } catch { /* ignore */ }
        }
        for (const listener of wsStream.closeListeners) {
          try { listener(1011, frame.message); } catch { /* ignore */ }
        }
        return true;
      }
      default:
        return false;
    }
  }

  teardown(reason: string, code = 'NODE_DISCONNECTED', statusCode = 503): void {
    const disconnectError = new RuntimeError(code, reason || '远端节点隧道已断开', statusCode);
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
  }
}

export interface TunnelInboundExecutorOptions {
  localNodeInstanceId: string;
  localApiBaseUrl: () => string;
  internalSpokeSecret: string;
  acceptedHttpPrefixes: readonly string[];
  acceptedWsPrefixes: readonly string[];
  isAuthorized: () => boolean;
  unauthorizedMessage?: string;
  sendFrame: (frame: TunnelFrame) => boolean;
}

/**
 * 全双工 WSS 隧道接收执行侧（Spoke 接收 Hub 请求，或已授权双向的 Hub 接收 Spoke 请求）：
 * - 强制校验双向授权门禁、流 ID 命名空间隔离、路径白名单、跳数上限与自环实例 ID；
 * - 仅经进程内回环密钥调用本机受控 API；
 * - 隧道断开或双向权限收回时立即销毁全部活跃本地子流。
 */
export class TunnelInboundExecutor {
  private readonly localNodeInstanceId: string;
  private readonly localApiBaseUrl: () => string;
  private readonly internalSpokeSecret: string;
  private readonly acceptedHttpPrefixes: readonly string[];
  private readonly acceptedWsPrefixes: readonly string[];
  private readonly isAuthorized: () => boolean;
  private readonly unauthorizedMessage: string;
  private readonly sendFrame: (frame: TunnelFrame) => boolean;

  private readonly activeHttp = new Map<string, ActiveInboundHttpStream>();
  private readonly activeWs = new Map<string, WebSocket>();

  constructor(options: TunnelInboundExecutorOptions) {
    this.localNodeInstanceId = options.localNodeInstanceId;
    this.localApiBaseUrl = options.localApiBaseUrl;
    this.internalSpokeSecret = options.internalSpokeSecret;
    this.acceptedHttpPrefixes = options.acceptedHttpPrefixes;
    this.acceptedWsPrefixes = options.acceptedWsPrefixes;
    this.isAuthorized = options.isAuthorized;
    this.unauthorizedMessage = options.unauthorizedMessage ?? '当前隧道未开启双向反向控制授权';
    this.sendFrame = options.sendFrame;
  }

  handleFrame(frame: TunnelFrame): boolean {
    switch (frame.type) {
      case 'http_req':
        this.handleHttpReq(frame);
        return true;
      case 'http_req_chunk': {
        if (!this.isAuthorized()) return true;
        const active = this.activeHttp.get(frame.streamId);
        if (!active || active.destroyed) return true;
        const buf = Buffer.from(frame.data, frame.encoding === 'base64' ? 'base64' : 'utf8');
        if (buf.length > 0) active.req.write(buf);
        return true;
      }
      case 'http_req_end': {
        if (!this.isAuthorized()) return true;
        const active = this.activeHttp.get(frame.streamId);
        if (!active || active.destroyed) return true;
        if (!active.req.writableEnded) active.req.end();
        return true;
      }
      case 'http_cancel': {
        const active = this.activeHttp.get(frame.streamId);
        if (!active) return true;
        active.destroyed = true;
        this.activeHttp.delete(frame.streamId);
        try { active.res?.destroy(); } catch { /* ignore */ }
        try { active.req.destroy(); } catch { /* ignore */ }
        return true;
      }
      case 'http_pause': {
        const active = this.activeHttp.get(frame.streamId);
        if (active?.res && !active.res.destroyed) active.res.pause();
        return true;
      }
      case 'http_resume': {
        const active = this.activeHttp.get(frame.streamId);
        if (active?.res && !active.res.destroyed) active.res.resume();
        return true;
      }
      case 'ws_open':
        this.handleWsOpen(frame);
        return true;
      case 'ws_data': {
        if (!this.isAuthorized()) return true;
        const localWs = this.activeWs.get(frame.streamId);
        if (!localWs) return false;
        if (localWs.readyState !== WebSocket.OPEN) return true;
        const buf = Buffer.from(frame.data, frame.encoding === 'base64' ? 'base64' : 'utf8');
        localWs.send(buf, { binary: Boolean(frame.binary) });
        return true;
      }
      case 'ws_close': {
        const localWs = this.activeWs.get(frame.streamId);
        if (!localWs) return false;
        this.activeWs.delete(frame.streamId);
        try { localWs.close(frame.code ?? 1000, frame.reason ?? ''); } catch {
          try { localWs.terminate(); } catch { /* ignore */ }
        }
        return true;
      }
      default:
        return false;
    }
  }

  cleanup(reason = 'tunnel_disconnected'): void {
    for (const [streamId, active] of this.activeHttp) {
      active.destroyed = true;
      try { active.res?.destroy(); } catch { /* ignore */ }
      try { active.req.destroy(); } catch { /* ignore */ }
      if (reason === 'bidirectional_revoked') {
        this.sendFrame({
          type: 'http_res_error',
          streamId,
          status: 403,
          code: 'NODE_REVERSE_PROXY_DENIED',
          message: this.unauthorizedMessage
        });
      }
    }
    this.activeHttp.clear();
    for (const [streamId, localWs] of this.activeWs) {
      try { localWs.close(1011, reason); } catch {
        try { localWs.terminate(); } catch { /* ignore */ }
      }
      if (reason === 'bidirectional_revoked') {
        this.sendFrame({
          type: 'ws_close',
          streamId,
          code: 4003,
          reason: this.unauthorizedMessage
        });
      }
    }
    this.activeWs.clear();
  }

  private handleHttpReq(frame: Extract<TunnelFrame, { type: 'http_req' }>): void {
    if (!this.acceptedHttpPrefixes.some(prefix => frame.streamId.startsWith(prefix))) {
      this.sendFrame({
        type: 'http_res_error',
        streamId: frame.streamId,
        status: 400,
        code: 'NODE_TUNNEL_PROTOCOL_ERROR',
        message: '非法的隧道流命名空间'
      });
      return;
    }
    if (!this.isAuthorized()) {
      this.sendFrame({
        type: 'http_res_error',
        streamId: frame.streamId,
        status: 403,
        code: 'NODE_REVERSE_PROXY_DENIED',
        message: this.unauthorizedMessage
      });
      return;
    }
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
    if (this.activeHttp.has(frame.streamId)) {
      this.sendFrame({
        type: 'http_res_error',
        streamId: frame.streamId,
        status: 400,
        code: 'NODE_TUNNEL_PROTOCOL_ERROR',
        message: '重复的隧道 HTTP 流 ID'
      });
      return;
    }
    const parsedHop = parseNodeProxyHop(firstHeaderValue(frame.headers, NODE_HOP_HEADER));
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
    const originNode = firstHeaderValue(frame.headers, NODE_ORIGIN_HEADER);
    if (originNode && originNode === this.localNodeInstanceId) {
      this.sendFrame({
        type: 'http_res_error',
        streamId: frame.streamId,
        status: 508,
        code: 'NODE_SELF_LOOP',
        message: '检测到跨节点代理自环，已拒绝'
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
      [NODE_HOP_HEADER]: String(Math.max(1, parsedHop.hop)),
      ...(originNode ? { [NODE_ORIGIN_HEADER]: originNode } : {})
    };

    const localReq = requester.request(targetUrl, {
      method: frame.method.toUpperCase(),
      headers
    });
    const active: ActiveInboundHttpStream = { req: localReq, destroyed: false };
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
    if (!this.acceptedWsPrefixes.some(prefix => frame.streamId.startsWith(prefix))) {
      this.sendFrame({
        type: 'ws_error',
        streamId: frame.streamId,
        status: 400,
        message: '非法的隧道流命名空间'
      });
      return;
    }
    if (!this.isAuthorized()) {
      this.sendFrame({
        type: 'ws_error',
        streamId: frame.streamId,
        status: 403,
        message: this.unauthorizedMessage
      });
      return;
    }
    if (!isAllowedNodeProxyWsPath(frame.path)) {
      this.sendFrame({
        type: 'ws_error',
        streamId: frame.streamId,
        status: 403,
        message: `禁止代理该 WebSocket 路径：${frame.path}`
      });
      return;
    }
    if (this.activeWs.has(frame.streamId)) {
      this.sendFrame({
        type: 'ws_error',
        streamId: frame.streamId,
        status: 400,
        message: '重复的隧道 WebSocket 流 ID'
      });
      return;
    }
    const parsedHop = parseNodeProxyHop(firstHeaderValue(frame.headers ?? {}, NODE_HOP_HEADER));
    if (!parsedHop.valid || parsedHop.hop > MAX_NODE_PROXY_HOPS) {
      this.sendFrame({
        type: 'ws_error',
        streamId: frame.streamId,
        status: 508,
        message: '跨节点代理跳数超限'
      });
      return;
    }
    const originNode = firstHeaderValue(frame.headers ?? {}, NODE_ORIGIN_HEADER);
    if (originNode && originNode === this.localNodeInstanceId) {
      this.sendFrame({
        type: 'ws_error',
        streamId: frame.streamId,
        status: 508,
        message: '检测到跨节点代理自环，已拒绝'
      });
      return;
    }

    const targetUrl = new URL(frame.path, `${this.localApiBaseUrl().replace(/\/+$/, '')}/`);
    targetUrl.protocol = targetUrl.protocol === 'https:' ? 'wss:' : 'ws:';

    const localWs = new WebSocket(targetUrl.toString(), {
      headers: {
        ...sanitizeProxyRequestHeaders(frame.headers),
        [INTERNAL_SPOKE_AUTH_HEADER]: this.internalSpokeSecret,
        [NODE_HOP_HEADER]: String(Math.max(1, parsedHop.hop)),
        ...(originNode ? { [NODE_ORIGIN_HEADER]: originNode } : {})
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
