import { z } from 'zod';
import type { SessionInterruptIntent, SessionState } from './index.js';

/** 本机节点固定保留 ID。 */
export const LOCAL_NODE_ID = 'local';

/** 节点间协议版本（反向 WSS 隧道握手与能力协商）。 */
export const NODE_PROTOCOL_VERSION = 1;

/** 节点专用鉴权头（仅携带节点密钥 adn_*，严禁携带主控制台 master token / cookie / ?t=）。 */
export const NODE_AUTH_HEADER = 'x-agentdock-node-token';

/** 节点标识头（反向隧道握手时标明 nodeId）。 */
export const NODE_ID_HEADER = 'x-agentdock-node-id';

/** 防环路跳数计数头：每经过一次节点代理递增 1，超过 MAX_NODE_PROXY_HOPS 一律拒绝。 */
export const NODE_HOP_HEADER = 'x-agentdock-hop';

/** 防自环来源实例标识头（携带发起代理节点的稳定 nodeInstanceId）。 */
export const NODE_ORIGIN_HEADER = 'x-agentdock-origin-node';

/** Direct 入站对端轻量身份头（名称经 encodeURIComponent 编码以兼容非 ASCII 字符）。 */
export const NODE_PEER_NAME_HEADER = 'x-agentdock-origin-name';
export const NODE_PEER_PLATFORM_HEADER = 'x-agentdock-origin-platform';
export const NODE_PEER_VERSION_HEADER = 'x-agentdock-origin-version';
export const NODE_PEER_URL_HEADER = 'x-agentdock-origin-url';

/** Mutual Direct 反向注册专用路径（严格禁止经跨节点 proxy 转发，仅允许直连 token 鉴权调用）。 */
export const NODE_MUTUAL_REGISTER_PATH = '/api/nodes/mutual-register';

/** 最大允许跨节点代理跳数（只允许 1 跳，禁止链式转发与自环）。 */
export const MAX_NODE_PROXY_HOPS = 1;

export const NODE_PAIR_TOKEN_PREFIX = 'adp_';
export const NODE_ACCESS_TOKEN_PREFIX = 'adn_';

export const nodeTransportModes = ['direct', 'tunnel'] as const;
export type NodeTransportMode = (typeof nodeTransportModes)[number];

export const nodeStatuses = ['online', 'offline', 'connecting', 'revoked'] as const;
export type NodeStatus = (typeof nodeStatuses)[number];

export const spokeLinkStatuses = ['connected', 'connecting', 'reconnecting', 'disconnected', 'revoked'] as const;
export type SpokeLinkStatus = (typeof spokeLinkStatuses)[number];

export interface NodeAgentSummary {
  id: string;
  name: string;
  model?: string;
  disabled?: boolean;
  available?: boolean;
  version?: string;
  protocol?: string;
}

export interface NodeLarkBotSummary {
  appId: string;
  name?: string;
  listening?: boolean;
}

export interface NodeCapabilities {
  version?: string;
  platform: string;
  arch: string;
  hostname: string;
  defaultCwd?: string;
  homeDirectory?: string;
  agents: NodeAgentSummary[];
  larkConfigured?: boolean;
  larkBots?: NodeLarkBotSummary[];
}

export interface NodeSessionSummary {
  id: string;
  nodeId: string;
  nodeName: string;
  agentId: string;
  state: SessionState;
  interruptIntent?: SessionInterruptIntent;
  cwd: string;
  model?: string;
  title?: string;
  source?: string;
  sourceId?: string;
  archivedAt?: string;
  pinnedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  lastMessageAt?: string | null;
  error?: string;
  /** 节点离线时由 Hub 本地缓存回退提供，前端据此灰显而非消失或报错。 */
  stale?: boolean;
}

export interface NodeInboundPeer {
  /** 稳定入站控制端键（如 `direct:<instanceId>`）。 */
  id: string;
  instanceId: string;
  name: string;
  transport: 'direct';
  status: 'online' | 'offline';
  platform?: string;
  version?: string;
  reachableUrl?: string;
  accessTokenId: string;
  accessTokenName?: string;
  accessTokenPrefix?: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface NodeMutualDirectResult {
  requested: boolean;
  registered: boolean;
  selfUrl?: string;
  accessTokenId?: string;
  remoteNodeId?: string;
  error?: string;
}

export interface SpokeHubLinkStatus {
  id: string;
  hubUrl: string;
  hubName?: string | null;
  nodeId: string;
  nodeName: string;
  hubInstanceId?: string | null;
  /** 是否获得 Hub 显式双向授权（开启后 Spoke 可复用同一条 WSS 隧道反向查看与向 Hub 派活）。 */
  bidirectional?: boolean;
  hubCapabilities?: NodeCapabilities | null;
  status: SpokeLinkStatus;
  connectedAt?: string | null;
  lastHeartbeatAt?: string | null;
  lastSeenAt?: string | null;
  latencyMs?: number | null;
  reconnectAttempt: number;
  lastError?: string | null;
  revokedAt?: string | null;
  createdAt: string;
}

export interface NodeLanAddressCandidate {
  address: string;
  interfaceName: string;
  /** 可直接填入直连或 Hub 配对的完整 HTTP 地址（如 http://192.168.1.24:4310）。 */
  url: string;
  /** lan: 私有局域网 IPv4；vpn: Tailscale/CGNAT 等虚拟组网；public: 公网 IPv4。 */
  kind: 'lan' | 'vpn' | 'public';
}

export interface NodeSelfIdentity {
  instanceId: string;
  name: string;
  platform: string;
  arch: string;
  hostname: string;
  version?: string;
  defaultCwd?: string;
  homeDirectory?: string;
  /** 本机当前监听端口（供构造直连/配对推荐地址）。 */
  listenPort?: number;
  /** 本机非回环局域网/组网/公网 IPv4 候选列表（按局域网优先排序）。 */
  lanAddresses?: NodeLanAddressCandidate[];
  /** 首选推荐直连地址（通常为第一条局域网 IPv4 URL）。 */
  recommendedDirectUrl?: string;
  agents: NodeAgentSummary[];
  larkConfigured: boolean;
  larkBots: NodeLarkBotSummary[];
  hubLinks: SpokeHubLinkStatus[];
  /** 当前或近期通过 Direct 密钥连接本机的入站控制端摘要（严格脱敏，绝不含明文密钥）。 */
  inboundPeers?: NodeInboundPeer[];
  issuedDirectTokensCount: number;
}

export interface NodeDescriptor {
  id: string;
  name: string;
  isLocal?: boolean;
  transport: NodeTransportMode | 'local';
  status: NodeStatus;
  /** 反向隧道节点是否已开启双向互通（Hub 侧表示允许 Spoke 反向调用；Spoke 侧表示经双向隧道暴露的 Hub）。 */
  bidirectional?: boolean;
  /** Spoke 侧经双向隧道自动投影出的 Hub 节点对应的本地 hubLink ID。 */
  hubLinkId?: string;
  /** 正向直连节点的基础 URL（已剥离任何 query/hash）；反向隧道节点省略或展示 Hub URL。 */
  url?: string;
  /** 远端节点稳定实例 ID（用于防自环）。 */
  remoteInstanceId?: string | null;
  latencyMs?: number | null;
  lastSeenAt?: string | null;
  connectedAt?: string | null;
  lastError?: string | null;
  capabilities?: NodeCapabilities | null;
  cachedSessionCount: number;
  tags: string[];
  revokedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NodePairingRecord {
  id: string;
  suggestedName?: string | null;
  bidirectional?: boolean;
  expiresAt: string;
  usedAt?: string | null;
  usedByNodeId?: string | null;
  revokedAt?: string | null;
  createdAt: string;
}

export interface NodePairingInfo {
  pairId: string;
  /** 一次性配对码，仅生成时返回一次，Hub 数据库仅存 SHA-256 哈希。 */
  pairToken: string;
  expiresAt: string;
  suggestedName?: string;
  hubUrl?: string;
  bidirectional?: boolean;
  joinCommand: string;
}

export interface NodeAccessTokenRecord {
  id: string;
  name: string;
  tokenPrefix: string;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
  createdAt: string;
}

export interface NodeAccessTokenCreated extends NodeAccessTokenRecord {
  /** 独立直连访问密钥，仅生成时返回一次，数据库仅存 SHA-256 哈希。 */
  token: string;
  /** 推荐用于另一台控制端直连本机的地址（优先局域网 IPv4）。 */
  recommendedUrl?: string;
  /** 仅签发瞬间返回的一键复制 CLI 命令：`agent-dock node add <url> --token <token>`。 */
  addCommand?: string;
}

export interface FederatedSessionItem extends NodeSessionSummary {
  isLocal: boolean;
  nodeStatus: NodeStatus;
  nodeTransport: NodeTransportMode | 'local';
  nodePlatform?: string;
}

export interface AggregatedSessionsResponse {
  nodes: NodeDescriptor[];
  sessions: FederatedSessionItem[];
  degradedNodeIds: string[];
}

export interface NodeRemoteTaskReportPayload {
  id?: string;
  taskId: string;
  sessionId: string;
  reportKind: 'done' | 'question' | 'blocked';
  text: string;
  evidence?: string;
  createdAt: string;
}

export interface NodeRemoteSessionStatusPayload {
  sessionId: string;
  state: SessionState;
  error?: string;
  interruptIntent?: SessionInterruptIntent;
  queued?: boolean;
  timestamp: string;
}

/** 反向 WSS 隧道多路复用控制与数据帧协议（单条 WSS 全双工复用控制信令 + 双向 HTTP/SSE + 子 WS 终端）。 */
export type TunnelFrame =
  | {
    type: 'hello';
    protocolVersion: number;
    nodeId: string;
    instanceId: string;
    name?: string;
    capabilities: NodeCapabilities;
    sessions?: NodeSessionSummary[];
    bidirectionalRequested?: boolean;
  }
  | {
    type: 'welcome';
    protocolVersion: number;
    hubInstanceId: string;
    hubName?: string;
    hubCapabilities?: NodeCapabilities;
    hubSessions?: NodeSessionSummary[];
    bidirectional?: boolean;
    nodeId: string;
    nodeName: string;
    heartbeatIntervalMs: number;
  }
  | { type: 'ping'; id: string; ts: number }
  | { type: 'pong'; id: string; ts: number }
  | {
    type: 'sync';
    nodeName?: string;
    bidirectional?: boolean;
    capabilities?: NodeCapabilities;
    sessions?: NodeSessionSummary[];
  }
  | {
    type: 'event';
    kind: 'session_status' | 'task_report' | 'session_updated';
    payload: Record<string, unknown>;
  }
  | { type: 'revoke'; reason?: string }
  | {
    type: 'http_req';
    streamId: string;
    method: string;
    path: string;
    headers: Record<string, string>;
    hasBody?: boolean;
  }
  | {
    type: 'http_req_chunk';
    streamId: string;
    data: string;
    encoding: 'utf8' | 'base64';
  }
  | { type: 'http_req_end'; streamId: string }
  | {
    type: 'http_res_start';
    streamId: string;
    status: number;
    headers: Record<string, string>;
  }
  | {
    type: 'http_res_chunk';
    streamId: string;
    data: string;
    encoding: 'utf8' | 'base64';
  }
  | { type: 'http_res_end'; streamId: string }
  | {
    type: 'http_res_error';
    streamId: string;
    status?: number;
    code?: string;
    message: string;
  }
  | { type: 'http_cancel'; streamId: string; reason?: string }
  | { type: 'http_pause'; streamId: string }
  | { type: 'http_resume'; streamId: string }
  | {
    type: 'ws_open';
    streamId: string;
    path: string;
    headers?: Record<string, string>;
  }
  | { type: 'ws_opened'; streamId: string }
  | {
    type: 'ws_data';
    streamId: string;
    data: string;
    encoding: 'utf8' | 'base64';
    binary?: boolean;
  }
  | { type: 'ws_close'; streamId: string; code?: number; reason?: string }
  | { type: 'ws_error'; streamId: string; status?: number; message: string };

export const nodeCapabilitiesSchema = z.object({
  version: z.string().max(120).optional(),
  platform: z.string().min(1).max(60),
  arch: z.string().min(1).max(60),
  hostname: z.string().min(1).max(255),
  defaultCwd: z.string().max(2048).optional(),
  homeDirectory: z.string().max(2048).optional(),
  agents: z.array(z.object({
    id: z.string().min(1).max(120),
    name: z.string().min(1).max(200),
    model: z.string().max(200).optional(),
    disabled: z.boolean().optional(),
    available: z.boolean().optional(),
    version: z.string().max(120).optional(),
    protocol: z.string().max(60).optional()
  })).default([]),
  larkConfigured: z.boolean().optional(),
  larkBots: z.array(z.object({
    appId: z.string().min(1).max(120),
    name: z.string().max(200).optional(),
    listening: z.boolean().optional()
  })).optional()
});

export const nodePairRequestSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  ttlMinutes: z.number().int().min(1).max(24 * 60).optional(),
  hubUrl: z.string().trim().min(1).max(512).optional(),
  bidirectional: z.boolean().optional()
});

export const nodeJoinRequestSchema = z.object({
  pairToken: z.string().trim().min(8).max(256),
  name: z.string().trim().min(1).max(80).optional(),
  instanceId: z.string().trim().min(4).max(128),
  capabilities: nodeCapabilitiesSchema.optional(),
  bidirectional: z.boolean().optional()
});

export const nodeDirectAddRequestSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  url: z.string().trim().min(1).max(512),
  token: z.string().trim().min(8).max(256),
  tags: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
  mutual: z.boolean().optional(),
  selfUrl: z.string().trim().min(1).max(512).optional()
});

export const nodeMutualRegisterRequestSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  url: z.string().trim().min(1).max(512),
  token: z.string().trim().min(8).max(256),
  instanceId: z.string().trim().min(4).max(128)
});

export const nodeUpdateRequestSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
  bidirectional: z.boolean().optional()
});

export const nodeHubLinkJoinRequestSchema = z.object({
  hubUrl: z.string().trim().min(1).max(512),
  pairToken: z.string().trim().min(8).max(256),
  name: z.string().trim().min(1).max(80).optional(),
  bidirectional: z.boolean().optional()
});

export const nodeAccessTokenCreateSchema = z.object({
  name: z.string().trim().min(1).max(80).optional()
});

/** 明确禁止被跨节点代理访问的敏感前缀（防环路、防越权访问鉴权/节点管理/本机工具）。 */
const DENIED_NODE_PROXY_PREFIXES = [
  '/api/auth',
  '/api/desktop',
  '/api/lark/agent-tools',
  '/api/nodes/proxy',
  '/api/nodes/pair',
  '/api/nodes/pairings',
  '/api/nodes/join',
  '/api/nodes/direct',
  '/api/nodes/mutual-register',
  '/api/nodes/tunnel',
  '/api/nodes/access-tokens',
  '/api/nodes/hub-links',
  '/api/nodes/inbound-peers',
  '/api/share'
] as const;

/** 受控允许跨节点透明代理的 AgentDock API 路径前缀白名单（Fail-Closed，防 SSRF）。 */
const ALLOWED_NODE_PROXY_EXACT = new Set([
  '/health',
  '/api/sessions',
  '/api/agents',
  '/api/projects',
  '/api/schedules',
  '/api/llm',
  '/api/output-plugins',
  '/api/side-chat/config',
  '/api/ask-user-question/config',
  '/api/execution-engine',
  '/api/notifications',
  '/api/task-recovery/config',
  '/api/events/stream',
  '/api/lark/config',
  '/api/system/capabilities',
  '/api/system/skills',
  '/api/system/locale',
  '/api/system/locale/stream',
  '/api/system/update',
  '/api/system/keep-awake',
  '/api/system/autostart',
  '/api/usage/summary',
  '/api/usage/breakdown',
  '/api/usage/quota',
  '/api/usage/quotas',
  '/api/codex/usage',
  '/api/claude/usage',
  '/api/cursor/usage',
  '/api/antigravity/usage',
  '/api/nodes/identity'
]);

const ALLOWED_NODE_PROXY_PREFIXES = [
  '/api/sessions/',
  '/api/agents/',
  '/api/projects/',
  '/api/fs/',
  '/api/schedules/',
  '/api/assistant/',
  '/api/lark/',
  '/api/llm/',
  '/api/output-plugins/',
  '/api/ask-user-question/',
  '/api/execution-engine/',
  '/api/notifications/',
  '/api/task-recovery/',
  '/api/system/update/',
  '/api/nodes/remote-tasks/'
] as const;

/**
 * 严格校验目标路径是否允许跨节点代理：
 * - 拒绝非 `/` 开头、含协议头、含路径穿越（`..` / `%2e%2e` / `\\` / `//` / 控制字符）的路径；
 * - 显式拒绝鉴权、节点管理、代理自身及本地 agent-tools 路径；
 * - 仅放行受控 AgentDock API 白名单。
 */
export function isAllowedNodeProxyPath(rawPath: string): boolean {
  if (!rawPath || typeof rawPath !== 'string') return false;
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) return false;
  if (/[\r\n\0\\]/.test(rawPath)) return false;

  const queryIndex = rawPath.indexOf('?');
  const rawPathname = queryIndex >= 0 ? rawPath.slice(0, queryIndex) : rawPath;
  if (!rawPathname || rawPathname.includes('//')) return false;

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return false;
  }
  if (/[\r\n\0\\]/.test(decoded) || decoded.includes('//')) return false;
  const segments = decoded.split('/');
  if (segments.some(segment => segment === '..' || segment === '.')) return false;

  const normalized = rawPathname.length > 1 && rawPathname.endsWith('/')
    ? rawPathname.slice(0, -1)
    : rawPathname;

  for (const denied of DENIED_NODE_PROXY_PREFIXES) {
    if (normalized === denied || normalized.startsWith(`${denied}/`)) return false;
  }
  if (normalized === '/api/nodes') return false;

  if (ALLOWED_NODE_PROXY_EXACT.has(normalized)) return true;
  return ALLOWED_NODE_PROXY_PREFIXES.some(prefix => normalized.startsWith(prefix));
}

/** 校验目标路径是否为受控允许的跨节点 WebSocket 路径（当前开放会话终端 WS）。 */
export function isAllowedNodeProxyWsPath(rawPath: string): boolean {
  if (!isAllowedNodeProxyPath(rawPath)) return false;
  const queryIndex = rawPath.indexOf('?');
  const pathname = queryIndex >= 0 ? rawPath.slice(0, queryIndex) : rawPath;
  return /^\/api\/sessions\/[^/]+\/terminal$/.test(pathname);
}

/**
 * 解析并校验 X-AgentDock-Hop 代理跳数头：
 * 缺省为 0；非负整数且严格小于 MAX_NODE_PROXY_HOPS（默认 1）才允许继续代理。
 */
export function parseNodeProxyHop(raw: string | string[] | undefined): { valid: boolean; hop: number } {
  if (raw === undefined) return { valid: true, hop: 0 };
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  if (!value) return { valid: true, hop: 0 };
  if (!/^\d+$/.test(value)) return { valid: false, hop: Number.NaN };
  const hop = Number(value);
  if (!Number.isSafeInteger(hop) || hop < 0) return { valid: false, hop: Number.NaN };
  return { valid: true, hop };
}

/** 规范化节点 HTTP/HTTPS 基础 URL（移除尾斜杠、query、hash 及内嵌凭证）。 */
export function normalizeNodeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('节点地址不能为空');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`节点地址格式不合法：${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`节点地址只支持 http:// 或 https:// 协议，收到：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('节点地址不得在 URL 中内嵌用户名或密码，请使用专用节点密钥');
  }
  if (parsed.search || parsed.hash) {
    // 明确禁止把 ?t= 等凭证带入节点地址
    throw new Error('节点地址不得包含查询参数（如 ?t=）或片段，请使用专用节点密钥');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

/** 将 Hub HTTP(S) URL 转为反向隧道 WS(S) URL。 */
export function toNodeTunnelWsUrl(hubBaseUrl: string): string {
  const normalized = normalizeNodeBaseUrl(hubBaseUrl);
  const parsed = new URL(normalized);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/api/nodes/tunnel`;
  return parsed.toString();
}

/**
 * 判断 URL 主机名是否指向本机回环地址（localhost / 127.x / ::1 / 0.0.0.0）：
 * 跨机器接入时，这类地址放到另一台设备只会连到对方自己，前端需高亮告警并建议替换。
 */
export function isLoopbackNodeUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let hostnameValue = '';
  try {
    hostnameValue = new URL(trimmed).hostname.toLowerCase();
  } catch {
    try {
      hostnameValue = new URL(`http://${trimmed}`).hostname.toLowerCase();
    } catch {
      return false;
    }
  }
  const bare = hostnameValue.replace(/^\[|\]$/g, '');
  return (
    bare === 'localhost'
    || bare.endsWith('.localhost')
    || bare === '::1'
    || bare === '0.0.0.0'
    || bare === '127.0.0.1'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
  );
}

function shellArg(value: string): string {
  return /^[a-zA-Z0-9._:/@%+=,-]+$/.test(value)
    ? value
    : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 构造在主控机上添加本机为直连节点的一键 CLI 命令。 */
export function buildDirectNodeAddCommand(
  url: string,
  token: string,
  name?: string,
  options?: { mutual?: boolean; selfUrl?: string }
): string {
  const cleanUrl = url.trim().replace(/\/+$/, '');
  const parts = ['agent-dock', 'node', 'add', shellArg(cleanUrl), '--token', shellArg(token.trim())];
  const trimmedName = name?.trim();
  if (trimmedName) {
    parts.push('--name', shellArg(trimmedName));
  }
  if (options?.mutual) {
    parts.push('--mutual');
    const selfUrl = options.selfUrl?.trim().replace(/\/+$/, '');
    if (selfUrl) {
      parts.push('--self-url', shellArg(selfUrl));
    }
  }
  return parts.join(' ');
}

/** 构造在远端被控机上以反向隧道加入当前 Hub 的一键 CLI 命令。 */
export function buildReverseNodeJoinCommand(
  hubUrl: string,
  pairToken: string,
  name?: string,
  options?: { bidirectional?: boolean }
): string {
  const cleanUrl = hubUrl.trim().replace(/\/+$/, '');
  const parts = ['agent-dock', 'node', 'join', shellArg(cleanUrl), '--token', shellArg(pairToken.trim())];
  const trimmedName = name?.trim();
  if (trimmedName) {
    parts.push('--name', shellArg(trimmedName));
  }
  if (options?.bidirectional) {
    parts.push('--bidirectional');
  }
  return parts.join(' ');
}
