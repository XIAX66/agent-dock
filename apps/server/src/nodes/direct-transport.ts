import http from 'node:http';
import https from 'node:https';
import { WebSocket } from 'ws';
import {
  isAllowedNodeProxyWsPath,
  MAX_NODE_PROXY_HOPS,
  NODE_AUTH_HEADER,
  NODE_HOP_HEADER,
  NODE_ORIGIN_HEADER,
  NODE_PEER_NAME_HEADER,
  NODE_PEER_PLATFORM_HEADER,
  NODE_PEER_URL_HEADER,
  NODE_PEER_VERSION_HEADER,
  normalizeNodeBaseUrl,
  RuntimeError,
  type NodeSelfIdentity
} from '@agent-dock/agent-dock-shared';
import { redactNodeSecrets, sanitizeProxyRequestHeaders, sanitizeProxyResponseHeaders } from './security.js';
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

export interface DirectPeerIdentityMeta {
  instanceId: string;
  name: string;
  platform: string;
  version?: string;
  reachableUrl?: string;
}

export interface DirectHttpTransportOptions {
  nodeId: string;
  baseUrl: string;
  outboundToken: string;
  localNodeInstanceId: string;
  getLocalPeerMeta?: () => DirectPeerIdentityMeta;
  defaultTimeoutMs?: number;
}

export class DirectHttpTransport implements NodeTransport {
  readonly mode = 'direct' as const;
  readonly nodeId: string;
  private readonly baseUrl: string;
  private readonly outboundToken: string;
  private readonly localNodeInstanceId: string;
  private readonly getLocalPeerMeta?: () => DirectPeerIdentityMeta;
  private readonly defaultTimeoutMs: number;
  private closed = false;
  private reachable = true;
  private readonly activeRequests = new Set<http.ClientRequest>();
  private readonly activeSockets = new Set<WebSocket>();

  constructor(options: DirectHttpTransportOptions) {
    this.nodeId = options.nodeId;
    this.baseUrl = normalizeNodeBaseUrl(options.baseUrl);
    this.outboundToken = options.outboundToken;
    this.localNodeInstanceId = options.localNodeInstanceId;
    this.getLocalPeerMeta = options.getLocalPeerMeta;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
  }

  private buildOriginIdentityHeaders(): Record<string, string> {
    const meta = this.getLocalPeerMeta?.();
    const result: Record<string, string> = {
      [NODE_ORIGIN_HEADER]: meta?.instanceId || this.localNodeInstanceId
    };
    if (meta?.name?.trim()) {
      result[NODE_PEER_NAME_HEADER] = encodeURIComponent(meta.name.trim().slice(0, 120));
    }
    if (meta?.platform?.trim()) {
      result[NODE_PEER_PLATFORM_HEADER] = meta.platform.trim().slice(0, 60);
    }
    if (meta?.version?.trim()) {
      result[NODE_PEER_VERSION_HEADER] = meta.version.trim().slice(0, 80);
    }
    if (meta?.reachableUrl?.trim()) {
      try {
        result[NODE_PEER_URL_HEADER] = normalizeNodeBaseUrl(meta.reachableUrl);
      } catch {
        /* ignore invalid optional reachableUrl */
      }
    }
    return result;
  }

  isConnected(): boolean {
    return !this.closed && this.reachable;
  }

  setReachable(value: boolean): void {
    this.reachable = value;
  }

  async request(req: NodeProxyRequest): Promise<NodeProxyResponse> {
    if (this.closed) {
      throw new RuntimeError('NODE_OFFLINE', '远端节点连接已关闭', 503);
    }
    const hop = assertValidProxyRequest(req);
    const targetUrl = new URL(req.path, `${this.baseUrl}/`);
    // 防 path 注入改变 origin（如 //evil.com 或 host 拼接歧义）
    const baseOrigin = new URL(this.baseUrl).origin;
    if (targetUrl.origin !== baseOrigin) {
      throw new RuntimeError('NODE_PROXY_PATH_DENIED', '跨节点代理禁止跳转至其他主机', 403);
    }

    const bodyBuf = normalizeBodyBuffer(req.body);
    const headers: Record<string, string> = {
      ...sanitizeProxyRequestHeaders(req.headers),
      [NODE_AUTH_HEADER]: this.outboundToken,
      [NODE_HOP_HEADER]: String(hop + 1),
      ...this.buildOriginIdentityHeaders()
    };
    if (bodyBuf && bodyBuf.length > 0) {
      headers['content-length'] = String(bodyBuf.length);
    }

    const isHttps = targetUrl.protocol === 'https:';
    const requester = isHttps ? https : http;
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;

    return await new Promise<NodeProxyResponse>((resolve, reject) => {
      let settled = false;
      const clientReq = requester.request(targetUrl, {
        method: req.method.toUpperCase(),
        headers
      });
      this.activeRequests.add(clientReq);

      let headerTimer: NodeJS.Timeout | undefined;
      const clearHeaderTimer = () => {
        if (headerTimer) {
          clearTimeout(headerTimer);
          headerTimer = undefined;
        }
      };

      const onAbort = () => {
        clearHeaderTimer();
        clientReq.destroy(new Error('Request aborted'));
        if (!settled) {
          settled = true;
          this.activeRequests.delete(clientReq);
          reject(new RuntimeError('NODE_REQUEST_ABORTED', '跨节点请求已取消', 499));
        }
      };

      if (req.signal) {
        if (req.signal.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener('abort', onAbort, { once: true });
      }

      const cleanupListeners = () => {
        clearHeaderTimer();
        req.signal?.removeEventListener('abort', onAbort);
        this.activeRequests.delete(clientReq);
      };

      if (timeoutMs > 0) {
        headerTimer = setTimeout(() => {
          clientReq.destroy(new Error(`Timeout after ${timeoutMs}ms`));
          if (!settled) {
            settled = true;
            cleanupListeners();
            this.reachable = false;
            reject(new RuntimeError('NODE_TIMEOUT', `远端节点响应超时（${timeoutMs}ms）`, 504));
          }
        }, timeoutMs);
        headerTimer.unref();
      }

      clientReq.on('error', error => {
        cleanupListeners();
        if (!settled) {
          settled = true;
          this.reachable = false;
          reject(new RuntimeError(
            'NODE_UNREACHABLE',
            `无法连接远端节点：${redactNodeSecrets(error.message)}`,
            502
          ));
        }
      });

      clientReq.on('response', res => {
        clearHeaderTimer();
        this.reachable = true;
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        // 响应头已到达：长连接 SSE 流关闭空闲超时，避免长对话流被误杀
        clientReq.setTimeout(0);
        const status = res.statusCode ?? 502;
        const responseHeaders = sanitizeProxyResponseHeaders(res.headers);

        const cancel = () => {
          cleanupListeners();
          if (!res.destroyed) res.destroy();
          if (!clientReq.destroyed) clientReq.destroy();
        };

        const stream: AsyncIterable<Buffer> = {
          async *[Symbol.asyncIterator]() {
            try {
              for await (const chunk of res) {
                yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              }
            } finally {
              cleanupListeners();
              if (!res.destroyed) res.destroy();
            }
          }
        };

        resolve({
          status,
          headers: responseHeaders,
          stream,
          cancel,
          pause: () => { if (!res.destroyed) res.pause(); },
          resume: () => { if (!res.destroyed) res.resume(); }
        });
      });

      if (bodyBuf && bodyBuf.length > 0) {
        clientReq.write(bodyBuf);
      }
      clientReq.end();
    });
  }

  async requestJson<T = unknown>(req: NodeProxyRequest): Promise<T> {
    const response = await this.request(req);
    return await readProxyJsonResponse<T>(response);
  }

  async openWebSocket(options: NodeWsOpenOptions): Promise<NodeWsBridge> {
    if (this.closed) {
      throw new RuntimeError('NODE_OFFLINE', '远端节点连接已关闭', 503);
    }
    const hop = options.hop ?? 0;
    if (!Number.isInteger(hop) || hop < 0 || hop >= MAX_NODE_PROXY_HOPS) {
      throw new RuntimeError('NODE_PROXY_HOP_LIMIT', `跨节点代理跳数超限（最多允许 ${MAX_NODE_PROXY_HOPS} 跳）`, 508);
    }
    if (!isAllowedNodeProxyWsPath(options.path)) {
      throw new RuntimeError('NODE_PROXY_PATH_DENIED', `禁止跨节点代理该 WebSocket 路径：${options.path}`, 403);
    }

    const targetUrl = new URL(options.path, `${this.baseUrl}/`);
    targetUrl.protocol = targetUrl.protocol === 'https:' ? 'wss:' : 'ws:';

    const headers: Record<string, string> = {
      ...sanitizeProxyRequestHeaders(options.headers),
      [NODE_AUTH_HEADER]: this.outboundToken,
      [NODE_HOP_HEADER]: String(hop + 1),
      ...this.buildOriginIdentityHeaders()
    };

    return await new Promise<NodeWsBridge>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(targetUrl.toString(), {
        headers,
        handshakeTimeout: options.timeoutMs ?? 15_000
      });
      this.activeSockets.add(ws);

      const messageListeners = new Set<(data: Buffer, isBinary: boolean) => void>();
      const closeListeners = new Set<(code?: number, reason?: string) => void>();
      const errorListeners = new Set<(error: Error) => void>();

      const onAbort = () => {
        ws.terminate();
        if (!settled) {
          settled = true;
          this.activeSockets.delete(ws);
          reject(new RuntimeError('NODE_WS_ABORTED', '远端终端连接已取消', 499));
        }
      };
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      ws.once('open', () => {
        options.signal?.removeEventListener('abort', onAbort);
        this.reachable = true;
        if (settled) {
          ws.close();
          return;
        }
        settled = true;
        resolve({
          send(data, isBinary) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(data, { binary: Boolean(isBinary) });
            }
          },
          close(code, reason) {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
              ws.close(code ?? 1000, reason ?? '');
            }
          },
          onMessage(listener) { messageListeners.add(listener); },
          onClose(listener) { closeListeners.add(listener); },
          onError(listener) { errorListeners.add(listener); }
        });
      });

      ws.on('unexpected-response', (_req, res) => {
        options.signal?.removeEventListener('abort', onAbort);
        this.activeSockets.delete(ws);
        if (!settled) {
          settled = true;
          const status = res.statusCode ?? 502;
          res.resume();
          reject(new RuntimeError('NODE_WS_REJECTED', `远端节点拒绝终端 WebSocket 握手（HTTP ${status}）`, status));
        }
      });

      ws.on('message', (raw, isBinary) => {
        const buf = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw);
        for (const listener of messageListeners) {
          try { listener(buf, isBinary); } catch { /* ignore */ }
        }
      });

      ws.on('close', (code, reasonBuf) => {
        options.signal?.removeEventListener('abort', onAbort);
        this.activeSockets.delete(ws);
        const reason = reasonBuf.toString('utf8');
        if (!settled) {
          settled = true;
          reject(new RuntimeError('NODE_WS_CLOSED', `远端终端连接在建立前关闭（code=${code}）`, 502));
          return;
        }
        for (const listener of closeListeners) {
          try { listener(code, reason); } catch { /* ignore */ }
        }
      });

      ws.on('error', error => {
        options.signal?.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          this.activeSockets.delete(ws);
          reject(new RuntimeError('NODE_WS_ERROR', `远端终端连接失败：${redactNodeSecrets(error.message)}`, 502));
          return;
        }
        for (const listener of errorListeners) {
          try { listener(error); } catch { /* ignore */ }
        }
      });
    });
  }

  async ping(timeoutMs = 5_000): Promise<NodePingResult> {
    const started = Date.now();
    try {
      const identity = await this.requestJson<NodeSelfIdentity>({
        method: 'GET',
        path: '/api/nodes/identity',
        timeoutMs
      });
      if (identity.instanceId === this.localNodeInstanceId) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          error: '检测到节点自环：目标地址指向当前本机实例'
        };
      }
      this.reachable = true;
      return { ok: true, latencyMs: Math.max(0, Date.now() - started), identity };
    } catch (error) {
      this.reachable = false;
      return {
        ok: false,
        latencyMs: Math.max(0, Date.now() - started),
        error: redactNodeSecrets(error instanceof Error ? error.message : String(error))
      };
    }
  }

  close(): void {
    this.closed = true;
    this.reachable = false;
    for (const req of this.activeRequests) {
      try { req.destroy(); } catch { /* ignore */ }
    }
    this.activeRequests.clear();
    for (const ws of this.activeSockets) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
    this.activeSockets.clear();
  }
}
