import {
  isStewardSession,
  LOCAL_NODE_ID,
  type AggregatedSessionsResponse,
  type FederatedSessionItem,
  type NodeAgentSummary,
  type NodeDescriptor,
  type NodeStatus
} from '@agent-dock/agent-dock-shared';
import type { Agent, AssistantTask, Session } from '../api';

export { LOCAL_NODE_ID };

export interface SessionNodeBinding {
  nodeId: string;
  nodeName: string;
  stale?: boolean;
  nodeStatus?: NodeStatus;
}

const sessionNodeRegistry = new Map<string, SessionNodeBinding>();
const registryListeners = new Set<() => void>();
let registryVersion = 0;

function notifyRegistryListeners(): void {
  registryVersion += 1;
  for (const listener of registryListeners) {
    try { listener(); } catch { /* ignore listener errors */ }
  }
}

export function subscribeSessionNodeRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => { registryListeners.delete(listener); };
}

export function getSessionNodeRegistryVersion(): number {
  return registryVersion;
}

export function isRemoteNodeId(nodeId?: string | null): nodeId is string {
  return typeof nodeId === 'string' && Boolean(nodeId.trim()) && nodeId !== LOCAL_NODE_ID;
}

/**
 * 构造跨节点唯一的工作区/项目复合键：
 * - 本机保持原样 `cwd`，100% 兼容既有 localStorage 排序与折叠态；
 * - 远端节点使用 `remote:<encodedNodeId>:<cwd>`（不含 `\0`，避免与 `${workspaceKey}\0${agentId}` 冲突），
 *   彻底防止不同机器上相同路径在「全部节点」视图下发生分组、置顶或折叠态碰撞。
 */
export function workspaceGroupKey(cwd: string, nodeId?: string | null): string {
  return isRemoteNodeId(nodeId) ? `remote:${encodeURIComponent(nodeId)}:${cwd}` : cwd;
}

/** 判断某条会话是否归属于指定的项目节点（本机对本机，远端精确匹配 nodeId）。 */
export function matchesProjectNode(
  session: Pick<Session, 'nodeId'>,
  projectNodeId?: string | null
): boolean {
  return isRemoteNodeId(projectNodeId)
    ? session.nodeId === projectNodeId
    : !isRemoteNodeId(session.nodeId);
}

export function registerSessionNode(sessionId: string, binding: SessionNodeBinding): void {
  if (!sessionId || !isRemoteNodeId(binding.nodeId)) return;
  const existing = sessionNodeRegistry.get(sessionId);
  if (
    existing
    && existing.nodeId === binding.nodeId
    && existing.nodeName === binding.nodeName
    && existing.stale === binding.stale
    && existing.nodeStatus === binding.nodeStatus
  ) {
    return;
  }
  sessionNodeRegistry.set(sessionId, binding);
  notifyRegistryListeners();
}

export function unregisterSessionNode(sessionId: string): void {
  if (sessionNodeRegistry.delete(sessionId)) {
    notifyRegistryListeners();
  }
}

export function clearSessionNodeRegistry(): void {
  if (sessionNodeRegistry.size === 0) return;
  sessionNodeRegistry.clear();
  notifyRegistryListeners();
}

export function getSessionNodeBinding(sessionId?: string | null): SessionNodeBinding | undefined {
  if (!sessionId) return undefined;
  return sessionNodeRegistry.get(sessionId);
}

export function getSessionNodeId(sessionId?: string | null): string | undefined {
  const binding = getSessionNodeBinding(sessionId);
  return binding && isRemoteNodeId(binding.nodeId) ? binding.nodeId : undefined;
}

/**
 * 批量同步远端会话归属表（来源：`/api/nodes/sessions` + Hub 跨节点 `assistant_tasks`）。
 * 增量写入并保留刚刚由前端新建但尚未进入下一次轮询的远端会话绑定。
 */
export function syncSessionNodeRegistry(
  aggregated?: AggregatedSessionsResponse,
  tasks?: readonly AssistantTask[]
): void {
  let changed = false;

  if (aggregated?.sessions) {
    const nodeStatusById = new Map<string, NodeStatus>(
      (aggregated.nodes ?? []).map(node => [node.id, node.status])
    );
    for (const item of aggregated.sessions) {
      if (!isRemoteNodeId(item.nodeId)) continue;
      const next: SessionNodeBinding = {
        nodeId: item.nodeId,
        nodeName: item.nodeName || item.nodeId,
        stale: item.stale,
        nodeStatus: nodeStatusById.get(item.nodeId)
      };
      const prev = sessionNodeRegistry.get(item.id);
      if (
        !prev
        || prev.nodeId !== next.nodeId
        || prev.nodeName !== next.nodeName
        || prev.stale !== next.stale
        || prev.nodeStatus !== next.nodeStatus
      ) {
        sessionNodeRegistry.set(item.id, next);
        changed = true;
      }
    }
  }

  if (tasks) {
    for (const task of tasks) {
      if (!task.sessionId || !isRemoteNodeId(task.nodeId)) continue;
      const prev = sessionNodeRegistry.get(task.sessionId);
      const nodeName = task.nodeName || prev?.nodeName || task.nodeId;
      if (!prev || prev.nodeId !== task.nodeId || prev.nodeName !== nodeName) {
        sessionNodeRegistry.set(task.sessionId, {
          nodeId: task.nodeId,
          nodeName,
          ...(prev?.stale !== undefined ? { stale: prev.stale } : {}),
          ...(prev?.nodeStatus ? { nodeStatus: prev.nodeStatus } : {})
        });
        changed = true;
      }
    }
  }

  if (changed) notifyRegistryListeners();
}

/** 节点代理路径前缀：本机返回空串，远端返回 `/api/nodes/:nodeId/proxy`。 */
export function buildNodeProxyPrefix(nodeId?: string | null): string {
  if (!isRemoteNodeId(nodeId)) return '';
  return `/api/nodes/${encodeURIComponent(nodeId)}/proxy`;
}

/** 为任意受控 `/api/...` 路径按目标节点拼出本机或透明代理路径。 */
export function buildNodeApiUrl(path: string, nodeId?: string | null): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${buildNodeProxyPrefix(nodeId)}${normalized}`;
}

/** 会话级透明代理路径：显式 nodeId 优先，缺省自动查询 sessionNodeRegistry。 */
export function buildSessionApiUrl(
  sessionId: string,
  subPath = '',
  explicitNodeId?: string | null
): string {
  const nodeId = explicitNodeId !== undefined ? explicitNodeId : getSessionNodeId(sessionId);
  const encodedId = encodeURIComponent(sessionId);
  const suffix = subPath && !subPath.startsWith('/') && !subPath.startsWith('?') ? `/${subPath}` : subPath;
  return `${buildNodeProxyPrefix(nodeId)}/api/sessions/${encodedId}${suffix}`;
}

/** 会话 SSE 实时流 URL（透明兼容本机与远端节点）。 */
export function buildSessionStreamUrl(
  sessionId: string,
  afterSequence = 0,
  explicitNodeId?: string | null
): string {
  const safeAfter = Number.isFinite(afterSequence) && afterSequence > 0 ? Math.trunc(afterSequence) : 0;
  return buildSessionApiUrl(sessionId, `/stream?after=${safeAfter}`, explicitNodeId);
}

/** 会话内置终端 WebSocket URL（透明兼容本机与远端 Direct / Reverse WSS 子隧道）。 */
export function buildSessionTerminalWsUrl(
  sessionId: string,
  mode?: 'control' | 'shell',
  explicitNodeId?: string | null
): string {
  const query = mode ? `?mode=${mode}` : '';
  return buildSessionApiUrl(sessionId, `/terminal${query}`, explicitNodeId);
}

/** 判断是否已接入至少一台远端节点（单机态为 false，确保零额外 UI 噪音）。 */
export function hasRemoteNodes(nodes?: readonly NodeDescriptor[]): boolean {
  if (!nodes || nodes.length === 0) return false;
  return nodes.some(node => !node.isLocal && node.id !== LOCAL_NODE_ID);
}

/** 将 `FederatedSessionItem`（来自在线节点或离线缓存）转换为前端统一消费的 `Session`。 */
export function federatedItemToSession(
  item: FederatedSessionItem,
  nodeStatus?: NodeStatus
): Session {
  const offline = Boolean(item.stale || (nodeStatus && nodeStatus !== 'online'));
  return {
    id: item.id,
    agentId: item.agentId,
    state: item.state,
    cwd: item.cwd,
    ...(item.model ? { model: item.model } : {}),
    ...(item.source ? { source: item.source } : {}),
    ...(item.sourceId ? { sourceId: item.sourceId } : {}),
    ...(item.archivedAt ? { archivedAt: item.archivedAt } : {}),
    ...(item.pinnedAt !== undefined ? { pinnedAt: item.pinnedAt } : {}),
    ...(item.title ? { title: item.title } : {}),
    ...(item.lastMessageAt !== undefined ? { lastMessageAt: item.lastMessageAt } : {}),
    runId: `remote:${item.nodeId}:${item.id}`,
    createdAt: item.updatedAt,
    updatedAt: item.updatedAt,
    nodeId: item.nodeId,
    nodeName: item.nodeName || item.nodeId,
    nodeStale: item.stale,
    nodeOffline: offline
  };
}

/**
 * 合并本机实时会话与远端聚合会话：
 * - 单机态（无远端节点）原样返回 `localSessions`，零拷贝、零开销；
 * - 多节点态保留本机 `localSessions` 作为本机真源（保留乐观更新与完整字段），并合入远端节点会话；
 * - 离线节点保留最近一次缓存会话并标记 `nodeOffline=true` / `nodeStale=true`，温和置灰而不报错消失。
 */
export function mergeAggregatedSessions(
  localSessions: readonly Session[],
  aggregated?: AggregatedSessionsResponse
): Session[] {
  if (!aggregated || !hasRemoteNodes(aggregated.nodes)) {
    return localSessions as Session[];
  }
  const nodeStatusById = new Map<string, NodeStatus>(
    aggregated.nodes.map(node => [node.id, node.status])
  );
  const byId = new Map<string, Session>();
  for (const session of localSessions) {
    byId.set(session.id, session);
  }
  for (const item of aggregated.sessions) {
    if (!isRemoteNodeId(item.nodeId)) continue;
    const status = nodeStatusById.get(item.nodeId);
    const merged = federatedItemToSession(item, status);
    const existing = byId.get(item.id);
    if (existing && isRemoteNodeId(existing.nodeId)) {
      // 保留前端刚刚乐观写入或已加载的扩展字段（如 customTitle / engine），同时刷新最新在线状态与摘要
      byId.set(item.id, {
        ...existing,
        ...merged,
        ...(existing.customTitle !== undefined ? { customTitle: existing.customTitle } : {}),
        ...(existing.engine ? { engine: existing.engine } : {}),
        ...(existing.engineMeta !== undefined ? { engineMeta: existing.engineMeta } : {})
      });
    } else if (!existing) {
      byId.set(item.id, merged);
    }
  }
  return Array.from(byId.values());
}

/** 按侧边栏节点筛选胶囊过滤会话：'all' | 'local' | <nodeId>。 */
export function filterSessionsByNode(
  sessions: readonly Session[],
  nodeFilter: string
): Session[] {
  if (!nodeFilter || nodeFilter === 'all') return sessions as Session[];
  if (nodeFilter === LOCAL_NODE_ID) {
    return sessions.filter(session => !isRemoteNodeId(session.nodeId));
  }
  return sessions.filter(session => session.nodeId === nodeFilter);
}

/** 判断侧边栏节点筛选值当前是否指向特定远端节点（'all' 与 'local' 均不是远端筛选）。 */
export function isRemoteNodeFilter(nodeFilter?: string | null): boolean {
  const normalized = nodeFilter?.trim();
  if (!normalized || normalized === 'all') return false;
  return isRemoteNodeId(normalized);
}

/** 判断某工作区在当前节点筛选下是否允许打开本机项目总结看板。 */
export function isLocalProjectBoardAvailable(input: {
  nodeFilter?: string | null;
  cwd: string;
  registeredLocalProjectCwds: ReadonlySet<string>;
  sessions: readonly Pick<Session, 'nodeId'>[];
}): boolean {
  if (isRemoteNodeFilter(input.nodeFilter)) return false;
  return input.registeredLocalProjectCwds.has(input.cwd)
    || input.sessions.some(session => !isRemoteNodeId(session.nodeId));
}

/**
 * 筛选用于指定节点项目总结看板的普通会话：
 * 严格按目标 `nodeId` 过滤，并排除看板管家会话（`source="steward"`）及项目总结内部会话（`source="project-summary"`），
 * 确保多节点同 `cwd` 场景下前端活跃会话计数与兜底列表与目标节点 `GET /api/projects/summary` KPI 严格同口径。
 */
export function filterProjectBoardSessions<T extends Pick<Session, 'nodeId' | 'source'>>(
  sessions: readonly T[],
  nodeId?: string | null
): T[] {
  return sessions.filter(
    session => matchesProjectNode(session, nodeId)
      && !isStewardSession(session)
      && session.source !== 'project-summary'
  );
}

/**
 * 筛选用于本机项目总结看板的本机普通会话（兼容既有调用点与测试）。
 */
export function filterLocalProjectBoardSessions<T extends Pick<Session, 'nodeId' | 'source'>>(
  sessions: readonly T[]
): T[] {
  return filterProjectBoardSessions(sessions, LOCAL_NODE_ID);
}

/** 判断指定远端节点当前是否处于离线或不可用状态（本机恒为 false）。 */
export function isNodeOffline(
  nodeId?: string | null,
  nodes?: readonly NodeDescriptor[]
): boolean {
  if (!isRemoteNodeId(nodeId)) return false;
  const descriptor = nodes?.find(node => node.id === nodeId);
  return Boolean(descriptor && descriptor.status !== 'online');
}

/** 判断某会话所属远端节点当前是否离线或已吊销。 */
export function isSessionNodeOffline(
  session?: Pick<Session, 'nodeId' | 'nodeOffline' | 'nodeStale'>,
  nodes?: readonly NodeDescriptor[]
): boolean {
  if (!session || !isRemoteNodeId(session.nodeId)) return false;
  const descriptor = nodes?.find(node => node.id === session.nodeId);
  if (descriptor) return descriptor.status !== 'online';
  return Boolean(session.nodeOffline || session.nodeStale);
}

/** 将 `/api/nodes/agents` 返回的轻量远端 Agent 摘要补全为 `Agent` 兼容占位（在完整代理列表到达前防闪烁）。 */
export function nodeAgentSummaryToFallbackAgent(summary: NodeAgentSummary): Agent {
  return {
    id: summary.id,
    name: summary.name,
    command: summary.id,
    args: [],
    protocol: (summary.protocol as Agent['protocol']) ?? 'auto',
    ...(summary.model ? { model: summary.model } : {}),
    env: {},
    permissionMode: 'ask',
    timeout: 0,
    capabilities: { pause: false, resume: false },
    builtin: true
  };
}
