import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import {
  NODE_ACCESS_TOKEN_PREFIX,
  NODE_AUTH_HEADER,
  NODE_HOP_HEADER,
  NODE_ID_HEADER,
  NODE_ORIGIN_HEADER,
  NODE_PAIR_TOKEN_PREFIX,
  NODE_PEER_NAME_HEADER,
  NODE_PEER_PLATFORM_HEADER,
  NODE_PEER_URL_HEADER,
  NODE_PEER_VERSION_HEADER,
  normalizeNodeBaseUrl
} from '@agent-dock/agent-dock-shared';

/** Direct 入站请求头携带的轻量控制端身份信息（严格清洗与长度限幅，绝不含凭证）。 */
export interface InboundDirectPeerMeta {
  instanceId?: string;
  name?: string;
  platform?: string;
  version?: string;
  reachableUrl?: string;
}

function safeDecodePeerHeader(raw: string | undefined, maxLen: number): string | undefined {
  if (!raw) return undefined;
  let value = raw.trim();
  if (!value) return undefined;
  try {
    value = decodeURIComponent(value);
  } catch {
    /* keep raw header if not percent-encoded */
  }
  const cleaned = value.replace(/[\r\n\0]+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLen);
}

/** 从入站 Direct HTTP/WS 请求头提取经清洗的来源控制端轻量元数据。 */
export function extractInboundPeerMeta(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>
): InboundDirectPeerMeta {
  const instanceId = safeDecodePeerHeader(firstHeaderValue(headers, NODE_ORIGIN_HEADER), 128);
  const name = safeDecodePeerHeader(firstHeaderValue(headers, NODE_PEER_NAME_HEADER), 120);
  const platform = safeDecodePeerHeader(firstHeaderValue(headers, NODE_PEER_PLATFORM_HEADER), 60);
  const version = safeDecodePeerHeader(firstHeaderValue(headers, NODE_PEER_VERSION_HEADER), 80);
  let reachableUrl: string | undefined;
  const rawUrl = safeDecodePeerHeader(firstHeaderValue(headers, NODE_PEER_URL_HEADER), 512);
  if (rawUrl) {
    try {
      reachableUrl = normalizeNodeBaseUrl(rawUrl);
    } catch {
      reachableUrl = undefined;
    }
  }
  return {
    ...(instanceId ? { instanceId } : {}),
    ...(name ? { name } : {}),
    ...(platform ? { platform } : {}),
    ...(version ? { version } : {}),
    ...(reachableUrl ? { reachableUrl } : {})
  };
}

/** Spoke 进程内回环自调用鉴权头（仅在本进程回环内存传递，绝不跨越网络或落盘）。 */
export const INTERNAL_SPOKE_AUTH_HEADER = 'x-agentdock-spoke-internal';

export function generatePairToken(): string {
  return `${NODE_PAIR_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function generateNodeToken(): string {
  return `${NODE_ACCESS_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function generateInternalSpokeSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function hashNodeSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function verifyNodeSecretHash(secret: string | undefined, expectedHexHash: string | undefined | null): boolean {
  if (!secret || !expectedHexHash) return false;
  const actual = createHash('sha256').update(secret).digest();
  let expected: Buffer;
  try {
    expected = Buffer.from(expectedHexHash, 'hex');
  } catch {
    return false;
  }
  if (actual.length !== expected.length || actual.length !== 32) return false;
  return timingSafeEqual(actual, expected);
}

export function timingSafeStringEqual(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function tokenPrefixOf(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length <= 10) return `${trimmed.slice(0, 4)}…`;
  return `${trimmed.slice(0, 10)}…`;
}

export function firstHeaderValue(headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  const value = headers[lower] ?? headers[name];
  if (Array.isArray(value)) return value[0]?.trim() || undefined;
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

/**
 * 提取请求中携带的专用节点令牌：
 * 支持 `X-AgentDock-Node-Token: adn_*` 或 `Authorization: Bearer adn_*`。
 * 严禁读取 Cookie 或 `?t=`（master web token 与节点令牌彻底隔离）。
 */
export function extractNodeAuthToken(headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>): string | undefined {
  const explicit = firstHeaderValue(headers, NODE_AUTH_HEADER);
  if (explicit) return explicit;
  const auth = firstHeaderValue(headers, 'authorization');
  if (auth && /^bearer\s+/i.test(auth)) {
    const token = auth.replace(/^bearer\s+/i, '').trim();
    if (token.startsWith(NODE_ACCESS_TOKEN_PREFIX)) return token;
  }
  return undefined;
}

const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'cookie',
  'authorization',
  'origin',
  'referer',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
  'content-length',
  'accept-encoding',
  NODE_AUTH_HEADER,
  NODE_ID_HEADER,
  NODE_HOP_HEADER,
  NODE_ORIGIN_HEADER,
  NODE_PEER_NAME_HEADER,
  NODE_PEER_PLATFORM_HEADER,
  NODE_PEER_VERSION_HEADER,
  NODE_PEER_URL_HEADER,
  INTERNAL_SPOKE_AUTH_HEADER
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'set-cookie',
  'content-length'
]);

/** 清洗跨节点转发的请求头：剔除浏览器 Cookie、Authorization、XFF、hop-by-hop 与内部鉴权头。 */
export function sanitizeProxyRequestHeaders(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined> | undefined
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    if (!key || STRIPPED_REQUEST_HEADERS.has(key)) continue;
    if (key.startsWith('sec-websocket-')) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
    if (typeof value === 'string' && value.length > 0 && !/[\r\n]/.test(value)) {
      result[key] = value;
    }
  }
  return result;
}

/** 清洗从远端节点返回的响应头：禁止远端通过 Set-Cookie 覆盖 Hub 的主控制台会话凭证。 */
export function sanitizeProxyResponseHeaders(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined> | undefined
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    if (!key || STRIPPED_RESPONSE_HEADERS.has(key)) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
    if (typeof value === 'string' && value.length > 0 && !/[\r\n]/.test(value)) {
      result[key] = value;
    }
  }
  return result;
}

/** 对外日志/错误输出中屏蔽节点令牌与配对码，防止凭证意外落盘或注入提示词。 */
export function redactNodeSecrets(text: string): string {
  return text
    .replace(/\b(adp|adn)_[A-Za-z0-9_-]{8,}\b/g, '$1_[REDACTED]')
    .replace(/([?&]t=)[^&\s]+/gi, '$1[REDACTED]');
}

/** 配对/入网接口轻量防爆破限流器（按来源 IP 窗口计数）。 */
export class NodeJoinRateLimiter {
  private readonly failures = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly maxAttempts = 10,
    private readonly windowMs = 10 * 60_000
  ) {}

  isBlocked(key: string, nowMs = Date.now()): boolean {
    const entry = this.failures.get(key);
    if (!entry) return false;
    if (nowMs >= entry.resetAt) {
      this.failures.delete(key);
      return false;
    }
    return entry.count >= this.maxAttempts;
  }

  recordFailure(key: string, nowMs = Date.now()): void {
    const entry = this.failures.get(key);
    if (!entry || nowMs >= entry.resetAt) {
      this.failures.set(key, { count: 1, resetAt: nowMs + this.windowMs });
      return;
    }
    entry.count += 1;
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}
