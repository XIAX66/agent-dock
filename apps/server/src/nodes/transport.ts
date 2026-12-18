import {
  isAllowedNodeProxyPath,
  MAX_NODE_PROXY_HOPS,
  RuntimeError,
  type NodeSelfIdentity,
  type NodeTransportMode
} from '@agent-dock/agent-dock-shared';

export interface NodeProxyRequest {
  method: string;
  /** 以 `/` 开头的路径及可选 query，如 `/api/sessions?active=1`。 */
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | Uint8Array | string | null;
  signal?: AbortSignal;
  /** 等待响应头（首字节）的超时时间（毫秒）；SSE 建立响应头后不再按总时长截断。 */
  timeoutMs?: number;
  /** 本次请求的当前跳数（默认 0，向上游转发时递增为 hop + 1）。 */
  hop?: number;
}

export interface NodeProxyResponse {
  status: number;
  headers: Record<string, string>;
  stream: AsyncIterable<Buffer>;
  cancel(reason?: string): void;
  pause?(): void;
  resume?(): void;
}

export interface NodeWsOpenOptions {
  path: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  hop?: number;
}

export interface NodeWsBridge {
  send(data: string | Buffer, isBinary?: boolean): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (data: Buffer, isBinary: boolean) => void): void;
  onClose(listener: (code?: number, reason?: string) => void): void;
  onError(listener: (error: Error) => void): void;
}

export interface NodePingResult {
  ok: boolean;
  latencyMs: number;
  identity?: NodeSelfIdentity;
  error?: string;
}

export interface NodeTransport {
  readonly mode: NodeTransportMode;
  readonly nodeId: string;
  isConnected(): boolean;
  request(req: NodeProxyRequest): Promise<NodeProxyResponse>;
  requestJson<T = unknown>(req: NodeProxyRequest): Promise<T>;
  openWebSocket(options: NodeWsOpenOptions): Promise<NodeWsBridge>;
  ping(timeoutMs?: number): Promise<NodePingResult>;
  close(reason?: string): void;
}

export function assertValidProxyRequest(req: Pick<NodeProxyRequest, 'path' | 'hop'>): number {
  const hop = req.hop ?? 0;
  if (!Number.isInteger(hop) || hop < 0 || hop >= MAX_NODE_PROXY_HOPS) {
    throw new RuntimeError('NODE_PROXY_HOP_LIMIT', `跨节点代理跳数超限（最多允许 ${MAX_NODE_PROXY_HOPS} 跳，防环路拦截）`, 508);
  }
  if (!isAllowedNodeProxyPath(req.path)) {
    throw new RuntimeError('NODE_PROXY_PATH_DENIED', `禁止跨节点代理该路径：${req.path}`, 403);
  }
  return hop;
}

export async function collectResponseBuffer(response: NodeProxyResponse, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.stream) {
    total += chunk.length;
    if (total > maxBytes) {
      response.cancel('response_too_large');
      throw new RuntimeError('NODE_RESPONSE_TOO_LARGE', '远端节点响应体超过大小上限', 502);
    }
    chunks.push(chunk);
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
}

export async function readProxyJsonResponse<T = unknown>(response: NodeProxyResponse): Promise<T> {
  const buffer = await collectResponseBuffer(response);
  const text = buffer.toString('utf8');
  if (response.status < 200 || response.status >= 300) {
    let code = 'REMOTE_NODE_ERROR';
    let message = `远端节点返回 HTTP ${response.status}`;
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text) as { error?: { code?: string; message?: string }; message?: string; code?: string };
        if (parsed?.error && typeof parsed.error === 'object') {
          if (typeof parsed.error.code === 'string' && parsed.error.code.trim()) code = parsed.error.code.trim();
          if (typeof parsed.error.message === 'string' && parsed.error.message.trim()) message = parsed.error.message.trim();
        } else if (typeof parsed?.message === 'string' && parsed.message.trim()) {
          message = parsed.message.trim();
          if (typeof parsed.code === 'string' && parsed.code.trim()) code = parsed.code.trim();
        }
      } catch {
        message = text.trim().slice(0, 300);
      }
    }
    throw new RuntimeError(code, message, response.status);
  }
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new RuntimeError('REMOTE_NODE_INVALID_JSON', `远端节点返回了非 JSON 响应（HTTP ${response.status}）`, 502);
  }
}

export function normalizeBodyBuffer(body: NodeProxyRequest['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  return Buffer.from(body);
}
