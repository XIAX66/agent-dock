import { createWriteStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  ASSISTANT_REPLY_ORIGIN,
  isSessionOrchestratorActive,
  isSessionOrchestratorMode,
  LOCAL_NODE_ID,
  resolveSessionTitle,
  RuntimeError,
  type AgentEvent,
  type AggregatedSessionsResponse,
  type RepositoryBundle,
  type Session,
  type SessionOrchestratorMode,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { AssistantStore } from './assistant/store.js';
import { resolveRemoteTaskTimeouts } from './assistant/remote-nodes.js';
import { isInternalSession } from './boards/rules.js';
import { isDaemonRunning, readDaemonStatus, resolveDaemonDir } from './daemon/daemon.js';
import { formatSessionList, formatTranscript, sessionHeader, writeTranscript } from './session-cli-format.js';
import { assertDelegatedControl, extendedSessionPeerIds } from './sources-router/session-peers.js';
import {
  createReposTraceDataSource,
  localizeRedactionRule,
  normalizeTraceExportFormat,
  normalizeTraceExportLang,
  normalizeTraceExportRedactRules,
  prepareTraceExport,
  resolveStoredTraceLang,
  type TraceExportFormat,
  type TraceExportLang,
  type TraceRedactionRuleId
} from './trace-export/index.js';

/**
 * 解析 daemon 使用的数据库路径。
 *
 * CLI 可能从会话 cwd（任意目录）被 agent 调起，不能用 './.agentdock' 相对猜路径：
 * 1. 显式 --database / AGENTDOCK_DATABASE_URL 最优先；
 * 2. 否则按 daemon 的同款解析：存活的本地 daemon → last-daemon-dir 指针 → cwd，
 *    daemon 状态文件里记着它实际用的库（--database 启动的，例如 dev 沙箱，库不在默认位置）；
 *    没有记录时按默认布局：daemon 目录是 <root>/.agentdock/daemon，数据库是同级 <root>/.agentdock/agentdock.db。
 */
export function resolveDatabasePath(explicit?: string, cwd = process.cwd()): string {
  if (explicit) return resolve(cwd, explicit);
  if (process.env.AGENTDOCK_DATABASE_URL) return resolve(cwd, process.env.AGENTDOCK_DATABASE_URL);
  const daemonDir = resolveDaemonDir(cwd);
  const recorded = readDaemonStatus(daemonDir)?.database;
  return recorded ? resolve(daemonDir, recorded) : join(daemonDir, '..', 'agentdock.db');
}

export interface SessionCliOptions {
  database?: string;
  json?: boolean;
  /** 仅列出可被小猫接管的未纳编普通会话。 */
  unadopted?: boolean;
  /** 仅列出已纳入小猫管辖（已绑定便签）的会话。 */
  adopted?: boolean;
  /** 排除已归档会话。 */
  active?: boolean;
  /** 可选：指定远端节点 ID 或名称。 */
  node?: string;
  /** 可选：跨所有联邦节点聚合列出会话。 */
  allNodes?: boolean;
  /** 仅测试用：指定独立 daemon 目录。 */
  daemonDir?: string;
}

export interface SessionControlOptions {
  from?: string;
  mode?: 'queue' | 'interrupt';
  /** 测试时指定独立 daemon 目录；CLI 不暴露。 */
  daemonDir?: string;
}

export interface SessionExportCliOptions {
  database?: string;
  task?: string;
  format?: string;
  json?: boolean;
  output?: string;
  lang?: string;
  /** Whether to redact sensitive credentials before export (defaults to true; `--no-redact` sets false). */
  redact?: boolean;
  /** Optional comma-separated redaction rule categories (`tokens,headers,urls,fields`). */
  redactRules?: string;
  /** Optional deterministic export timestamp (tests only). */
  now?: () => string;
}

export interface AssistantSessionLinks {
  mainSessionId?: string;
  lineageSessionIds: Set<string>;
  tasksBySession: Map<string, { id: string; state: string; title: string; ownerSessionId?: string; adopted?: boolean; nodeId?: string; nodeName?: string }>;
  taskSessionIds: Set<string>;
  /** 每个任务关联侧边/接管会话对应的真实编排归属会话 ID（缺省回退 mainSessionId）。 */
  taskOwnerBySession: Map<string, string>;
  /** 跨节点侧边任务对应的远端节点归属（sessionId -> { nodeId, nodeName }）。 */
  remoteTaskNodeBySession: Map<string, { nodeId: string; nodeName?: string }>;
  /** 名下有未关闭事项的编排会话 ID 集合（用于互斥阻止被接管）。 */
  ownedOpenTaskSessions: Set<string>;
}

/** 读取主会话与便签纳编映射；不创建不存在的 assistant 库文件。 */
async function readAssistantSessionLinks(database: string, repos: RepositoryBundle): Promise<AssistantSessionLinks> {
  const mainSessionId = (await repos.config.get('assistant.main'))?.trim() || undefined;
  const lineageSessionIds = new Set<string>(mainSessionId ? [mainSessionId] : []);
  const tasksBySession = new Map<string, { id: string; state: string; title: string; ownerSessionId?: string; adopted?: boolean; nodeId?: string; nodeName?: string }>();
  const taskSessionIds = new Set<string>();
  const taskOwnerBySession = new Map<string, string>();
  const remoteTaskNodeBySession = new Map<string, { nodeId: string; nodeName?: string }>();
  const ownedOpenTaskSessions = new Set<string>();
  const assistantDb = database === ':memory:' ? undefined : `${database}.assistant.db`;
  if (assistantDb && existsSync(assistantDb)) {
    const store = new AssistantStore(assistantDb);
    try {
      for (const cat of store.listCats()) lineageSessionIds.add(cat.sessionId);
      for (const task of store.listTasks()) {
        const effectiveOwner = task.ownerSessionId?.trim() || mainSessionId;
        if (effectiveOwner && task.state !== 'closed') {
          ownedOpenTaskSessions.add(effectiveOwner);
        }
        if (!task.sessionId) continue;
        taskSessionIds.add(task.sessionId);
        if (task.nodeId) {
          remoteTaskNodeBySession.set(task.sessionId, { nodeId: task.nodeId, ...(task.nodeName ? { nodeName: task.nodeName } : {}) });
        }
        const current = tasksBySession.get(task.sessionId);
        if (!current || (current.state === 'closed' && task.state !== 'closed')) {
          tasksBySession.set(task.sessionId, {
            id: task.id,
            state: task.state,
            title: task.title,
            ...(effectiveOwner ? { ownerSessionId: effectiveOwner } : {}),
            ...(task.adopted ? { adopted: true } : {}),
            ...(task.nodeId ? { nodeId: task.nodeId } : {}),
            ...(task.nodeName ? { nodeName: task.nodeName } : {})
          });
          if (effectiveOwner) {
            taskOwnerBySession.set(task.sessionId, effectiveOwner);
          }
        }
      }
    } finally {
      store.close();
    }
  }
  return { mainSessionId, lineageSessionIds, tasksBySession, taskSessionIds, taskOwnerBySession, remoteTaskNodeBySession, ownedOpenTaskSessions };
}

/** 只允许编排会话（主会话或任意 SuperAgent 会话）与它自己派生/纳编的侧边会话互相操作。 */
export function sessionPeerIds(
  sessions: Session[],
  sourceId: string,
  assistantLinks?: Pick<AssistantSessionLinks, 'mainSessionId' | 'taskSessionIds'> & Partial<Pick<AssistantSessionLinks, 'taskOwnerBySession'>>
): string[] {
  const source = sessions.find(session => session.id === sourceId);
  if (!source) throw new Error(`会话不存在：${sourceId}。可用 agent-dock session list 查看全部会话。`);
  const peers = new Set<string>();
  if (source.source === 'side-chat' && source.sourceId && source.sourceId !== sourceId
    && sessions.some(session => session.id === source.sourceId)) peers.add(source.sourceId);
  for (const session of sessions) {
    if (session.source === 'side-chat' && session.sourceId === sourceId && session.id !== sourceId) peers.add(session.id);
  }
  if (assistantLinks) {
    const ownerMap = assistantLinks.taskOwnerBySession;
    const sessionIds = new Set(sessions.map(session => session.id));
    if (ownerMap && ownerMap.size > 0) {
      // 按真实的 (ownerSessionId, task.sessionId) 成对建立通信权限，确保不同编排会话租户隔离。
      for (const [taskSid, ownerId] of ownerMap.entries()) {
        if (ownerId === sourceId && taskSid !== sourceId && sessionIds.has(taskSid)) {
          peers.add(taskSid);
        } else if (taskSid === sourceId && ownerId !== sourceId && sessionIds.has(ownerId)) {
          peers.add(ownerId);
        }
      }
    }
    // 兼容未传 taskOwnerBySession 的旧调用与未写入 owner 的历史数据：仅当未明确绑定其他 owner 时才按 mainSessionId 兜底。
    if (assistantLinks.mainSessionId) {
      const mainId = assistantLinks.mainSessionId;
      if (sourceId === mainId) {
        for (const session of sessions) {
          if (
            session.id !== sourceId
            && assistantLinks.taskSessionIds.has(session.id)
            && (!ownerMap || !ownerMap.has(session.id) || ownerMap.get(session.id) === mainId)
          ) {
            peers.add(session.id);
          }
        }
      } else if (
        assistantLinks.taskSessionIds.has(sourceId)
        && (!ownerMap || !ownerMap.has(sourceId) || ownerMap.get(sourceId) === mainId)
        && mainId !== sourceId
        && sessionIds.has(mainId)
      ) {
        peers.add(mainId);
      }
    }
  }
  return extendedSessionPeerIds(sessions, sourceId, [...peers]);
}

export function sourceSessionId(explicit?: string): string {
  const id = explicit?.trim() || process.env.agentdock_session_id?.trim();
  if (!id) throw new Error('无法识别当前会话。请在 AgentDock 会话内运行，或指定 --from <session-id>。');
  return id;
}

export async function runSessionPeers(sessionId?: string, options: SessionCliOptions = {}): Promise<string> {
  const filename = resolveDatabasePath(options.database);
  if (!existsSync(filename)) throw new Error(`未找到 AgentDock 数据库：${filename}。daemon 是否启动过？`);
  const repos = createRepositories(filename);
  try {
    const sourceId = sourceSessionId(sessionId);
    const [sessions, assistantLinks] = await Promise.all([
      repos.sessions.list(),
      readAssistantSessionLinks(filename, repos)
    ]);
    const ids = sessionPeerIds(sessions, sourceId, assistantLinks);
    const peers = ids.map(id => sessions.find(session => session.id === id)!);
    if (options.json) return JSON.stringify({ sessionId: sourceId, peers }, null, 2) + '\n';
    return peers.length
      ? peers.map(peer => {
          const role = peer.source === 'side-chat'
            ? '侧边会话'
            : (assistantLinks.taskSessionIds.has(peer.id) ? '接管会话' : '主会话');
          return `${peer.id}  [${peer.state}]  ${role}  cwd=${peer.cwd}`;
        }).join('\n') + '\n'
      : '当前会话没有关联的主副会话。\n';
  } finally {
    repos.close();
  }
}

/** 正在运行的 daemon；没起来或未就绪时抛错。 */
export function requireDaemon(daemonDir?: string) {
  const dir = daemonDir ?? resolveDaemonDir();
  const state = readDaemonStatus(dir);
  if (!state?.ready || !isDaemonRunning(dir) || !state.database) throw new Error('AgentDock daemon 未运行或尚未就绪。请先运行 agent-dock status。');
  return { ...state, database: state.database };
}

export class DaemonCallError extends Error {
  readonly statusCode: number;
  readonly code?: string;
  readonly errorBody?: Record<string, unknown>;

  constructor(message: string, statusCode: number, errorBody?: Record<string, unknown>) {
    super(message);
    this.name = 'DaemonCallError';
    this.statusCode = statusCode;
    this.code = typeof errorBody?.code === 'string' ? errorBody.code : undefined;
    this.errorBody = errorBody;
  }
}

export interface DaemonRawResponse {
  statusCode: number;
  contentType: string;
  text: string;
}

export const DEFAULT_DAEMON_CALL_TIMEOUT_MS = 15_000;

/** 用 daemon 状态里的本地地址与访问凭证调用 HTTP API，返回原始响应体；非 2xx 时把服务端错误信息抛出来。 */
export async function callDaemonRaw(
  state: { webConsoleUrl?: string; address?: string },
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body?: unknown,
  options: { timeoutMs?: number } = {}
): Promise<DaemonRawResponse> {
  const entry = state.webConsoleUrl ?? state.address;
  if (!entry) throw new Error('daemon 未提供本地 API 地址。请运行 agent-dock status 检查状态。');
  const base = new URL(entry);
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('daemon API 地址必须使用 HTTP 或 HTTPS。');
  const token = base.searchParams.get('t');
  const url = new URL(path, base.origin);
  const hasBody = body !== undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DAEMON_CALL_TIMEOUT_MS;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...(token ? { cookie: `agentdock_web=${encodeURIComponent(token)}` } : {}),
        ...(hasBody ? { 'content-type': 'application/json' } : {})
      },
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const errName = error instanceof Error ? error.name : '';
    const errMsg = error instanceof Error ? error.message : String(error);
    if (errName === 'TimeoutError' || errName === 'AbortError' || /aborted due to timeout/i.test(errMsg)) {
      const seconds = Math.max(1, Math.round(timeoutMs / 1_000));
      throw new Error(
        `请求本地 daemon 超时（${method} ${path}，超时预算 ${seconds}s）：${errMsg}。如涉及慢冷启动或跨节点操作，可先运行 agent-dock task list 确认任务状态后再重试。`
      );
    }
    throw error;
  }
  const text = await response.text();
  if (!response.ok) {
    let parsedError: (Record<string, unknown> & { message?: string; code?: string }) | undefined;
    let fallbackMessage: string | undefined;
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text) as { error?: unknown; message?: unknown; code?: unknown };
        if (parsed && typeof parsed === 'object') {
          if (parsed.error && typeof parsed.error === 'object') {
            parsedError = parsed.error as Record<string, unknown> & { message?: string; code?: string };
          } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
            fallbackMessage = parsed.message.trim();
            if (typeof parsed.code === 'string' && parsed.code.trim()) {
              parsedError = { code: parsed.code.trim(), message: fallbackMessage };
            }
          }
        }
      } catch { /* ignore non-JSON error bodies */ }
    }
    const message = typeof parsedError?.message === 'string'
      ? parsedError.message
      : (fallbackMessage ?? `daemon 返回 HTTP ${response.status}`);
    throw new DaemonCallError(message, response.status, parsedError);
  }
  return {
    statusCode: response.status,
    contentType: response.headers.get('content-type') ?? '',
    text
  };
}

/** 用 daemon 状态里的本地地址与访问凭证调用 HTTP API，返回 JSON；非 2xx 时把服务端错误信息抛出来。 */
export async function callDaemon<T = Record<string, unknown>>(
  state: { webConsoleUrl?: string; address?: string },
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body?: unknown,
  options: { timeoutMs?: number } = {}
): Promise<T> {
  const { contentType, text } = await callDaemonRaw(state, path, method, body, options);
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    const typeHint = contentType ? `（Content-Type: ${contentType}）` : '';
    throw new Error(`daemon 返回了非 JSON 响应${typeHint}；如需获取原始内容，请加上 --raw。`);
  }
}

/** 只允许操作当前会话的主副会话；`allowSelf` 时当前会话自己也算。返回来源会话 ID。 */
export async function assertPeerTarget(database: string, targetId: string, from?: string, allowSelf = false): Promise<string> {
  const repos = createRepositories(database);
  const fromId = sourceSessionId(from);
  try {
    const [sessions, assistantLinks] = await Promise.all([
      repos.sessions.list(),
      readAssistantSessionLinks(database, repos)
    ]);
    const from = sessions.find(session => session.id === fromId);
    const target = sessions.find(session => session.id === targetId);
    const allowed = sessionPeerIds(sessions, fromId, assistantLinks);
    if (!target) throw new RuntimeError('SESSION_NOT_FOUND', `目标会话不存在：${targetId}`, 404);
    if (from?.source === 'delegated' || target?.source === 'delegated') assertDelegatedControl(from, target, allowed);
    if (allowSelf) allowed.push(fromId);
    if (!allowed.includes(targetId)) throw new Error(`目标 ${targetId} 不是当前会话的主副会话。可用 agent-dock session peers 查看可操作的会话。`);
    if (target.archivedAt) throw new Error(`目标会话 ${targetId} 已归档，不能操作。`);
    return fromId;
  } finally {
    repos.close();
  }
}

async function resolvePeerTarget(
  database: string,
  targetId: string,
  from?: string,
  allowSelf = false
): Promise<{ fromId: string; remoteNodeId?: string; isTaskOwner: boolean; isMainAssistant: boolean }> {
  const repos = createRepositories(database);
  const fromId = sourceSessionId(from);
  try {
    const [sessions, assistantLinks] = await Promise.all([
      repos.sessions.list(),
      readAssistantSessionLinks(database, repos)
    ]);
    const fromSession = sessions.find(session => session.id === fromId);
    const target = sessions.find(session => session.id === targetId);
    const isMainAssistant = Boolean(
      (assistantLinks.mainSessionId && assistantLinks.mainSessionId === fromId)
      || fromSession?.source === 'assistant-main'
    );
    if (!target) {
      // 跨节点侧边任务会话不在本机 sessions 表，但在 assistant_tasks 里记有归属 nodeId 与 ownerSessionId
      const remoteNode = assistantLinks.remoteTaskNodeBySession.get(targetId);
      const ownerId = assistantLinks.taskOwnerBySession.get(targetId) ?? assistantLinks.mainSessionId;
      if (remoteNode && ownerId === fromId) {
        return { fromId, remoteNodeId: remoteNode.nodeId, isTaskOwner: true, isMainAssistant };
      }
      throw new RuntimeError('SESSION_NOT_FOUND', `目标会话不存在：${targetId}`, 404);
    }
    const allowed = sessionPeerIds(sessions, fromId, assistantLinks);
    if (fromSession?.source === 'delegated' || target?.source === 'delegated') assertDelegatedControl(fromSession, target, allowed);
    if (allowSelf) allowed.push(fromId);
    if (!allowed.includes(targetId)) throw new Error(`目标 ${targetId} 不是当前会话的主副会话。可用 agent-dock session peers 查看可操作的会话。`);
    if (target.archivedAt) throw new Error(`目标会话 ${targetId} 已归档，不能操作。`);
    const isTaskOwner = assistantLinks.taskOwnerBySession.get(targetId) === fromId
      || (isSessionOrchestratorActive(fromSession) && target.source === 'side-chat' && target.sourceId === fromId)
      || (isMainAssistant && (target.source === 'side-chat' || assistantLinks.taskSessionIds.has(targetId)));
    return { fromId, isTaskOwner, isMainAssistant };
  } finally {
    repos.close();
  }
}

async function controlPeer(targetId: string, path: string, method: 'POST' | 'DELETE', options: SessionControlOptions, body?: object): Promise<string> {
  const state = requireDaemon(options.daemonDir);
  const { fromId, remoteNodeId } = await resolvePeerTarget(state.database, targetId, options.from);
  const effectivePath = remoteNodeId
    ? `/api/nodes/${encodeURIComponent(remoteNodeId)}/proxy${path}`
    : path;
  const result = await callDaemon(state, effectivePath, method, body);
  return JSON.stringify({ ok: true, from: fromId, to: targetId, ...(remoteNodeId ? { nodeId: remoteNodeId } : {}), ...result }) + '\n';
}

export async function runSessionSend(targetId: string, message: string, options: SessionControlOptions = {}): Promise<string> {
  const prompt = message.trim();
  if (!prompt) throw new Error('消息不能为空。');
  if (options.mode && options.mode !== 'queue' && options.mode !== 'interrupt') throw new Error('发送模式只能是 queue 或 interrupt。');
  const state = requireDaemon(options.daemonDir);
  const { fromId, remoteNodeId, isTaskOwner } = await resolvePeerTarget(state.database, targetId, options.from);
  // 若发送方为主会话小猫且目标为侧边会话或纳编接管会话，自动标注 origin='assistant_reply'；其余命令行发送标注 origin='cli'。
  const origin: string = isTaskOwner ? ASSISTANT_REPLY_ORIGIN : 'cli';
  const basePath = `/api/sessions/${encodeURIComponent(targetId)}/send`;
  const effectivePath = remoteNodeId
    ? `/api/nodes/${encodeURIComponent(remoteNodeId)}/proxy${basePath}`
    : basePath;
  const result = await callDaemon(state, effectivePath, 'POST', {
    prompt,
    mode: options.mode ?? 'queue',
    origin
  }, remoteNodeId ? { timeoutMs: resolveRemoteTaskTimeouts().cliTaskControlTimeoutMs } : undefined);
  return JSON.stringify({ ok: true, from: fromId, to: targetId, ...(remoteNodeId ? { nodeId: remoteNodeId } : {}), ...result }) + '\n';
}

export async function runSessionInterrupt(targetId: string, options: SessionControlOptions = {}): Promise<string> {
  return controlPeer(targetId, `/api/sessions/${encodeURIComponent(targetId)}/interrupt`, 'POST', options);
}

export async function runSessionCancel(targetId: string, taskId: string, options: SessionControlOptions = {}): Promise<string> {
  if (!taskId.trim()) throw new Error('请提供要取消的排队任务 ID。');
  return controlPeer(targetId, `/api/sessions/${encodeURIComponent(targetId)}/queue/${encodeURIComponent(taskId)}`, 'DELETE', options);
}

export interface SessionSuperagentCliOptions {
  maxDepth?: string;
  json?: boolean;
  daemonDir?: string;
}

export async function runSessionSuperagent(
  sessionId: string,
  rawMode?: string,
  options: SessionSuperagentCliOptions = {}
): Promise<string> {
  const target = sessionId?.trim();
  if (!target) throw new Error('session-id 必填');
  const state = requireDaemon(options.daemonDir);
  const action = (rawMode?.trim().toLowerCase() || 'status');
  if (action === 'status' && options.maxDepth === undefined) {
    const session = await callDaemon<Session>(state, `/api/sessions/${encodeURIComponent(target)}`, 'GET');
    if (options.json) return `${JSON.stringify({ session }, null, 2)}\n`;
    const mode = session.source === 'assistant-main' ? 'on (main)' : (session.orchestratorMode ?? 'off');
    const depth = session.orchestrationDepth ?? 0;
    const maxDepth = session.orchestratorMaxDepth ?? 1;
    return `${session.id}  SuperAgent=${mode}  depth=${depth}/${maxDepth}\n`;
  }
  const body: { orchestratorMode?: SessionOrchestratorMode; orchestratorMaxDepth?: number } = {};
  if (action !== 'status') {
    if (!isSessionOrchestratorMode(action)) {
      throw new Error(`模式必须是 on / off / once / status，收到：${rawMode}`);
    }
    body.orchestratorMode = action;
  }
  if (options.maxDepth !== undefined) {
    const parsed = Number(options.maxDepth);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 4) {
      throw new Error('--max-depth 必须是 1~4 的整数');
    }
    body.orchestratorMaxDepth = parsed;
  }
  const updated = await callDaemon<Session>(state, `/api/sessions/${encodeURIComponent(target)}/config`, 'PATCH', body);
  if (options.json) return `${JSON.stringify({ session: updated }, null, 2)}\n`;
  const mode = updated.orchestratorMode ?? 'off';
  const depth = updated.orchestrationDepth ?? 0;
  const maxDepth = updated.orchestratorMaxDepth ?? 1;
  return `已更新会话 ${updated.id}：SuperAgent=${mode}（depth=${depth}/${maxDepth}）\n`;
}

export async function runSessionList(options: SessionCliOptions = {}): Promise<string> {
  if (options.unadopted && options.adopted) throw new Error('--unadopted 与 --adopted 不能同时使用。');
  if (options.allNodes || (options.node?.trim() && options.node.trim() !== LOCAL_NODE_ID)) {
    const state = requireDaemon(options.daemonDir);
    const params = new URLSearchParams();
    if (options.node?.trim()) params.set('nodeId', options.node.trim());
    if (!options.active) params.set('includeArchived', '1');
    const query = params.toString() ? `?${params.toString()}` : '';
    const aggregated = await callDaemon<AggregatedSessionsResponse>(state, `/api/nodes/sessions${query}`, 'GET');
    if (options.json) return JSON.stringify(aggregated, null, 2) + '\n';
    if (!aggregated.sessions.length) return '暂无会话。\n';
    return aggregated.sessions.map(item => {
      const staleTag = item.stale ? '  [离线缓存]' : '';
      const nodeTag = `[node:${item.nodeName}]`;
      const titleTag = item.title ? `  title=${item.title.replace(/\s+/g, ' ').trim().slice(0, 48)}` : '';
      return `${item.id}  ${nodeTag}  [${item.state}]${staleTag}  agent=${item.agentId}  cwd=${item.cwd}  updated=${item.updatedAt}${titleTag}`;
    }).join('\n') + '\n';
  }
  const filename = resolveDatabasePath(options.database);
  if (!existsSync(filename)) throw new Error(`未找到 AgentDock 数据库：${filename}。daemon 是否启动过？`);
  const repos = createRepositories(filename);
  try {
    const [sessions, assistantLinks] = await Promise.all([
      repos.sessions.list(),
      readAssistantSessionLinks(filename, repos)
    ]);
    const firstPrompts = sessions.length
      ? await repos.tasks.firstPromptBySessions(sessions.map(session => session.id)).catch(() => ({} as Record<string, string>))
      : ({} as Record<string, string>);
    const enriched = sessions.map(session => {
      const task = assistantLinks.tasksBySession.get(session.id);
      const isMain = session.id === assistantLinks.mainSessionId
        || session.source === 'assistant-main'
        || assistantLinks.lineageSessionIds.has(session.id);
      const adopted = Boolean(task);
      const isOrchestrator = isSessionOrchestratorActive(session) || assistantLinks.ownedOpenTaskSessions.has(session.id);
      const adoptable = !isMain && !session.archivedAt && !isInternalSession(session) && !adopted && !isOrchestrator;
      const reopenable = !isMain && !session.archivedAt && !isInternalSession(session) && !isOrchestrator && task?.state === 'closed';
      const title = resolveSessionTitle({
        customTitle: session.customTitle,
        agentTitle: session.agentTitle,
        firstPrompt: firstPrompts[session.id],
        source: session.source
      })?.title ?? (session.title?.trim() || undefined);
      return {
        ...session,
        ...(title ? { title } : {}),
        isMain,
        adopted,
        taskId: task?.id ?? null,
        taskState: task?.state ?? null,
        adoptable,
        reopenable
      };
    });
    const filtered = enriched.filter(item => {
      if (options.active && item.archivedAt) return false;
      if (options.unadopted && !item.adoptable) return false;
      if (options.adopted && !item.adopted) return false;
      return true;
    });
    if (options.json) return JSON.stringify(filtered, null, 2) + '\n';
    return formatSessionList(filtered.map(({ id, agentId, state, cwd, updatedAt, interruptIntent, title, source, archivedAt, isMain, adopted, taskId, taskState }) => ({
      id, agentId, state, cwd, updatedAt,
      ...(interruptIntent ? { interruptIntent } : {}),
      ...(title ? { title } : {}),
      ...(source ? { source } : {}),
      ...(archivedAt ? { archived: true } : {}),
      ...(isMain ? { isMain: true } : {}),
      ...(adopted ? { adopted: true } : {}),
      ...(taskId ? { taskId } : {}),
      ...(taskState ? { taskState } : {})
    })));
  } finally {
    repos.close();
  }
}

interface RemoteSessionTranscript {
  nodeId: string;
  nodeName: string;
  session: Session;
  tasks: TaskRecord[];
  events: AgentEvent[];
}

async function fetchRemoteSessionTranscript(
  sessionId: string,
  options: SessionCliOptions,
  knownNodeId?: string
): Promise<RemoteSessionTranscript | undefined> {
  let state: ReturnType<typeof requireDaemon>;
  try {
    state = requireDaemon(options.daemonDir);
  } catch {
    return undefined;
  }
  let targetNodeId = knownNodeId?.trim() || options.node?.trim() || undefined;
  if (!targetNodeId) {
    // 兜底查询联邦聚合会话列表，按 sessionId 反查所在节点
    try {
      const aggregated = await callDaemon<AggregatedSessionsResponse>(state, '/api/nodes/sessions?includeArchived=1', 'GET');
      const matched = aggregated.sessions.find(item => item.id === sessionId && !item.isLocal);
      if (matched) targetNodeId = matched.nodeId;
    } catch {
      return undefined;
    }
  }
  if (!targetNodeId || targetNodeId === LOCAL_NODE_ID) return undefined;
  return await callDaemon<RemoteSessionTranscript>(
    state,
    `/api/nodes/${encodeURIComponent(targetNodeId)}/sessions/${encodeURIComponent(sessionId)}/transcript`,
    'GET',
    undefined,
    { timeoutMs: 30_000 }
  );
}

function remoteSessionHeader(remote: RemoteSessionTranscript): string {
  return `节点：${remote.nodeName}（${remote.nodeId}）\n${sessionHeader(remote.session, remote.tasks)}`;
}

/** 找到库 → 找会话 → 取任务列表；本地不存在时自动检查是否为跨节点侧边任务并透传到对应节点。 */
async function withSessionView<T>(
  sessionId: string,
  options: SessionCliOptions,
  localView: (repos: RepositoryBundle, session: Session, tasks: TaskRecord[]) => T | Promise<T>,
  remoteView: (remote: RemoteSessionTranscript) => T | Promise<T>
): Promise<T> {
  const explicitNode = options.node?.trim();
  if (explicitNode && explicitNode !== LOCAL_NODE_ID) {
    const remote = await fetchRemoteSessionTranscript(sessionId, options, explicitNode);
    if (!remote) throw new Error(`未能在节点 ${explicitNode} 读取会话：${sessionId}`);
    return await remoteView(remote);
  }
  const filename = resolveDatabasePath(options.database);
  if (!existsSync(filename)) throw new Error(`未找到 AgentDock 数据库：${filename}。daemon 是否启动过？`);
  const repos = createRepositories(filename);
  let knownRemoteNodeId: string | undefined;
  try {
    const session = await repos.sessions.get(sessionId);
    if (session) {
      return await localView(repos, session, await repos.tasks.listBySession(sessionId));
    }
    const links = await readAssistantSessionLinks(filename, repos);
    knownRemoteNodeId = links.remoteTaskNodeBySession.get(sessionId)?.nodeId;
  } finally {
    repos.close();
  }
  const remote = await fetchRemoteSessionTranscript(sessionId, options, knownRemoteNodeId);
  if (remote) return await remoteView(remote);
  throw new Error(`会话不存在：${sessionId}。可用 agent-dock session list 查看全部会话。`);
}

export async function runSessionShow(sessionId: string, options: SessionCliOptions = {}): Promise<string> {
  return withSessionView(
    sessionId,
    options,
    async (repos, session, tasks) => {
      if (!options.json) return sessionHeader(session, tasks) + '\n' + formatTranscript(repos.events.iterate(sessionId));
      // --json 是一次显式导出：调用方要的就是「完整的一份」，内存代价由它自己承担。
      // 别顺手改成流式——那样就不再是一个合法 JSON 文档了。
      return JSON.stringify({ session, tasks, events: await repos.events.list(sessionId) }, null, 2) + '\n';
    },
    remote => {
      if (!options.json) return remoteSessionHeader(remote) + '\n' + formatTranscript(remote.events);
      return JSON.stringify(remote, null, 2) + '\n';
    }
  );
}

/**
 * 人类可读转录的流式打印。事件是百万行量级的（实测最重会话 145 万行 / 235 MB），
 * 逐行迭代直接写出去，内存占用与历史长度无关；`--json` 不走这里。
 */
export async function streamSessionShow(sessionId: string, options: SessionCliOptions, write: (chunk: string) => void): Promise<void> {
  await withSessionView(
    sessionId,
    options,
    (repos, session, tasks) => {
      write(sessionHeader(session, tasks) + '\n');
      writeTranscript(repos.events.iterate(sessionId), write);
    },
    remote => {
      write(remoteSessionHeader(remote) + '\n');
      writeTranscript(remote.events, write);
    }
  );
}

function resolveCliExportFormat(options: SessionExportCliOptions): TraceExportFormat {
  const explicit = options.format === undefined || options.format === ''
    ? undefined
    : normalizeTraceExportFormat(options.format);
  if (options.format !== undefined && options.format !== '' && !explicit) {
    throw new Error(`不支持的导出格式：${options.format}（仅支持 md 或 json）。`);
  }
  if (options.json && explicit && explicit !== 'json') {
    throw new Error(`--json 不能与 --format ${options.format} 同时使用。`);
  }
  return options.json ? 'json' : (explicit ?? 'md');
}

async function writeChunksToFile(filePath: string, chunks: AsyncIterable<string>): Promise<void> {
  mkdirSync(dirname(filePath), { recursive: true });
  const stream = createWriteStream(filePath, { encoding: 'utf8' });
  const waitDrain = () => new Promise<void>((resolveDrain, rejectDrain) => {
    const onDrain = () => { cleanup(); resolveDrain(); };
    const onError = (err: Error) => { cleanup(); rejectDrain(err); };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
  try {
    for await (const chunk of chunks) {
      if (!stream.write(chunk, 'utf8')) {
        await waitDrain();
      }
    }
    await new Promise<void>((resolveFinish, rejectFinish) => {
      stream.once('error', rejectFinish);
      stream.end(() => resolveFinish());
    });
  } catch (error) {
    stream.destroy();
    try { rmSync(filePath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * 导出脱敏的执行 Trace（与 Web API 共用同一份分页读取、单轮隔离、脱敏和格式化引擎）。
 * - 指定 `-o / --output <file>` 时直接流式写盘，并返回简短确认文本；
 * - 未指定 `-o`（或 `-o -`）时流式写入 `write`（默认收集为字符串返回），不混入额外提示，便于管道复用。
 */
export async function streamSessionExport(
  sessionId: string,
  options: SessionExportCliOptions = {},
  write?: (chunk: string) => void | Promise<void>
): Promise<string | undefined> {
  const format = resolveCliExportFormat(options);
  let explicitLang: TraceExportLang | undefined;
  if (options.lang !== undefined && options.lang !== '') {
    explicitLang = normalizeTraceExportLang(options.lang);
    if (!explicitLang) {
      throw new Error(`不支持的导出语言：${options.lang}（仅支持 zh 或 en）。`);
    }
  }
  let redactRules: TraceRedactionRuleId[] | undefined;
  if (options.redactRules !== undefined) {
    redactRules = normalizeTraceExportRedactRules(options.redactRules);
    if (redactRules === undefined) {
      throw new Error(`不支持的脱敏规则：${options.redactRules}（可选值：tokens,headers,urls,fields,all,none）。`);
    }
  }
  const filename = resolveDatabasePath(options.database);
  if (!existsSync(filename)) throw new Error(`未找到 AgentDock 数据库：${filename}。daemon 是否启动过？`);
  const repos = createRepositories(filename);
  try {
    const lang = explicitLang ?? await resolveStoredTraceLang(repos.config);
    const taskId = options.task?.trim() || undefined;
    const dataSource = createReposTraceDataSource(repos);
    const prepared = await prepareTraceExport(dataSource, {
      sessionId,
      scope: taskId ? 'task' : 'session',
      ...(taskId ? { taskId } : {}),
      format,
      lang,
      ...(options.redact !== undefined ? { redact: options.redact } : {}),
      ...(redactRules !== undefined ? { redactRules } : {}),
      ...(options.now ? { now: options.now } : {})
    });

    const outputPath = options.output?.trim();
    if (outputPath && outputPath !== '-') {
      const target = resolve(process.cwd(), outputPath);
      await writeChunksToFile(target, prepared.stream());
      const scopeLabel = prepared.scope === 'task' && prepared.taskId
        ? (lang === 'en' ? `task ${prepared.taskId}` : `单轮任务 ${prepared.taskId}`)
        : (lang === 'en' ? 'full session' : '整个会话');
      if (!prepared.metadata.redacted) {
        return lang === 'en'
          ? `Exported UNREDACTED (RAW) ${format.toUpperCase()} trace (${scopeLabel}) to ${target}\nWarning: Automatic redaction was disabled. Keep this file local and do not share it publicly.\n`
          : `已导出未脱敏（RAW）${format.toUpperCase()} Trace（范围：${scopeLabel}）到 ${target}\n警告：本次导出未启用自动脱敏，文件保留明文凭据与密钥，仅限本地自查，切勿直接外发。\n`;
      }
      const ruleNames = prepared.metadata.redactionRules.map(rule => localizeRedactionRule(rule, lang)).join(lang === 'en' ? ', ' : '、');
      return lang === 'en'
        ? `Exported redacted ${format.toUpperCase()} trace (${scopeLabel}; rules: ${ruleNames}) to ${target}\nNote: Credentials matching the selected rules were redacted; please review for sensitive business content before sharing.\n`
        : `已导出脱敏 ${format.toUpperCase()} Trace（范围：${scopeLabel}；脱敏规则：${ruleNames}）到 ${target}\n提示：已按所选规则脱敏凭据与密钥，分享前请自行检查是否包含敏感业务内容。\n`;
    }

    if (write) {
      for await (const chunk of prepared.stream()) {
        await write(chunk);
      }
      return undefined;
    }

    const chunks: string[] = [];
    for await (const chunk of prepared.stream()) chunks.push(chunk);
    return chunks.join('');
  } finally {
    repos.close();
  }
}

export async function runSessionExport(sessionId: string, options: SessionExportCliOptions = {}): Promise<string> {
  return (await streamSessionExport(sessionId, options)) ?? '';
}
