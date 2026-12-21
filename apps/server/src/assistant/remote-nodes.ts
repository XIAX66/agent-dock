import {
  LOCAL_NODE_ID,
  pickFinalAssistantText,
  RuntimeError,
  type AgentEvent,
  type NodeCapabilities,
  type NodeRemoteTaskReportPayload,
  type OutputPluginRegistry,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import type { NodeService } from '../nodes/service.js';
import type { SubmitOutputPluginInteractionInput } from '../output-plugins/service.js';
import {
  formatPendingInteractionSignalSummary,
  type PendingSideInteraction
} from './pending-interaction.js';
import {
  analyzeSideSessionUserState,
  formatSideSessionReviewDetail,
  type SideSessionUserState
} from './user-pause.js';
import type { AssistantTask } from './types.js';

/**
 * 跨节点派活三层超时预算（单一真源）：
 *   Tier 3（远端单步操作）< Tier 2（本机 daemon 派发总预算）< Tier 1（CLI 外层请求超时）。
 *
 * 历史根因（#138）：CLI 默认 15s < daemon 串行 4 步最坏 80s，且单步 POST /api/sessions 仅 30s，
 * 遇到 Claude Code 等慢冷启动 ACP Agent（31s+）会出现 15s/30s 二次误杀并遗留远端空壳孤儿会话。
 */
export const REMOTE_SESSION_CREATE_TIMEOUT_MS = 90_000;
export const REMOTE_SESSION_RESTART_TIMEOUT_MS = 90_000;
export const REMOTE_SESSION_TITLE_TIMEOUT_MS = 10_000;
export const REMOTE_TASK_BIND_TIMEOUT_MS = 10_000;
export const REMOTE_SESSION_SEND_TIMEOUT_MS = 30_000;
export const REMOTE_SESSION_CLEANUP_TIMEOUT_MS = 10_000;

/** Tier 2：本机 daemon 跨节点派发全链路预算（create + title + bind + send）。 */
export const REMOTE_TASK_DISPATCH_TIMEOUT_MS =
  REMOTE_SESSION_CREATE_TIMEOUT_MS
  + REMOTE_SESSION_TITLE_TIMEOUT_MS
  + REMOTE_TASK_BIND_TIMEOUT_MS
  + REMOTE_SESSION_SEND_TIMEOUT_MS;

/** Tier 1 与 Tier 2 之间的安全余量，确保本机 daemon 先于 CLI 收口并返回清晰错误或完成回滚。 */
export const CLI_TASK_TIMEOUT_MARGIN_MS = 15_000;

/** Tier 1：CLI `task start` / `task append` / `task answer` 请求本地 daemon 的外层超时预算。 */
export const TASK_START_CLI_TIMEOUT_MS = REMOTE_TASK_DISPATCH_TIMEOUT_MS + CLI_TASK_TIMEOUT_MARGIN_MS;

/** Tier 1：CLI `task review` 与跨节点 `session send` 等单步控制操作的外层超时预算。 */
export const TASK_CONTROL_CLI_TIMEOUT_MS = REMOTE_SESSION_SEND_TIMEOUT_MS + CLI_TASK_TIMEOUT_MARGIN_MS;

export const REMOTE_TASK_TIMEOUT_ENV_KEYS = {
  createSessionMs: 'AGENTDOCK_REMOTE_SESSION_CREATE_TIMEOUT_MS',
  sendPromptMs: 'AGENTDOCK_REMOTE_SESSION_SEND_TIMEOUT_MS',
  daemonDispatchMs: 'AGENTDOCK_REMOTE_TASK_DISPATCH_TIMEOUT_MS',
  cliTaskStartMs: 'AGENTDOCK_TASK_START_CLI_TIMEOUT_MS'
} as const;

export interface RemoteTaskTimeoutBudgets {
  createSessionTimeoutMs: number;
  restartSessionTimeoutMs: number;
  titleTimeoutMs: number;
  bindTaskTimeoutMs: number;
  sendPromptTimeoutMs: number;
  cleanupTimeoutMs: number;
  daemonDispatchTimeoutMs: number;
  cliTaskStartTimeoutMs: number;
  cliTaskControlTimeoutMs: number;
}

function parsePositiveMs(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.floor(parsed);
}

/**
 * 解析三层超时预算并强制维持层级单调不变量：
 *   cliTaskStartTimeoutMs > daemonDispatchTimeoutMs >= create + title + bind + send。
 */
export function resolveRemoteTaskTimeouts(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<RemoteTaskTimeoutBudgets> = {}
): RemoteTaskTimeoutBudgets {
  const createSessionTimeoutMs = overrides.createSessionTimeoutMs
    ?? parsePositiveMs(env[REMOTE_TASK_TIMEOUT_ENV_KEYS.createSessionMs])
    ?? REMOTE_SESSION_CREATE_TIMEOUT_MS;
  const restartSessionTimeoutMs = overrides.restartSessionTimeoutMs
    ?? Math.max(REMOTE_SESSION_RESTART_TIMEOUT_MS, createSessionTimeoutMs);
  const titleTimeoutMs = overrides.titleTimeoutMs ?? REMOTE_SESSION_TITLE_TIMEOUT_MS;
  const bindTaskTimeoutMs = overrides.bindTaskTimeoutMs ?? REMOTE_TASK_BIND_TIMEOUT_MS;
  const sendPromptTimeoutMs = overrides.sendPromptTimeoutMs
    ?? parsePositiveMs(env[REMOTE_TASK_TIMEOUT_ENV_KEYS.sendPromptMs])
    ?? REMOTE_SESSION_SEND_TIMEOUT_MS;
  const cleanupTimeoutMs = overrides.cleanupTimeoutMs ?? REMOTE_SESSION_CLEANUP_TIMEOUT_MS;

  const serialStepsBudget = createSessionTimeoutMs + titleTimeoutMs + bindTaskTimeoutMs + sendPromptTimeoutMs;
  const requestedDaemonMs = overrides.daemonDispatchTimeoutMs
    ?? parsePositiveMs(env[REMOTE_TASK_TIMEOUT_ENV_KEYS.daemonDispatchMs]);
  const daemonDispatchTimeoutMs = requestedDaemonMs !== undefined
    ? Math.max(requestedDaemonMs, serialStepsBudget)
    : serialStepsBudget;

  const minCliTaskStartMs = daemonDispatchTimeoutMs + CLI_TASK_TIMEOUT_MARGIN_MS;
  const requestedCliStartMs = overrides.cliTaskStartTimeoutMs
    ?? parsePositiveMs(env[REMOTE_TASK_TIMEOUT_ENV_KEYS.cliTaskStartMs]);
  const cliTaskStartTimeoutMs = requestedCliStartMs !== undefined
    ? Math.max(requestedCliStartMs, minCliTaskStartMs)
    : minCliTaskStartMs;

  const cliTaskControlTimeoutMs = overrides.cliTaskControlTimeoutMs
    ?? (sendPromptTimeoutMs + CLI_TASK_TIMEOUT_MARGIN_MS);

  return {
    createSessionTimeoutMs,
    restartSessionTimeoutMs,
    titleTimeoutMs,
    bindTaskTimeoutMs,
    sendPromptTimeoutMs,
    cleanupTimeoutMs,
    daemonDispatchTimeoutMs,
    cliTaskStartTimeoutMs,
    cliTaskControlTimeoutMs
  };
}

export interface ResolvedRemoteNodeTarget {
  nodeId: string;
  nodeName: string;
  capabilities?: NodeCapabilities;
}

export function resolveRemoteNodeTarget(
  nodes: NodeService | undefined,
  rawNodeId?: string
): ResolvedRemoteNodeTarget | undefined {
  const key = rawNodeId?.trim();
  if (!key || key === LOCAL_NODE_ID) return undefined;
  if (nodes && key.toLowerCase() === nodes.localNodeName.toLowerCase()) return undefined;
  if (!nodes) {
    throw new RuntimeError('NODES_UNAVAILABLE', '当前服务未启用多节点联邦功能，无法跨节点派活', 400);
  }
  const record = nodes.resolveRemoteNode(key);
  if (!record) {
    throw new RuntimeError('NODE_NOT_FOUND', `未找到远端节点：${key}。请运行 agent-dock node list 查看可用节点。`, 404);
  }
  if (record.revokedAt) {
    throw new RuntimeError('NODE_REVOKED', `节点 ${record.name}（${record.id}）已被吊销，无法派发任务。`, 403);
  }
  return {
    nodeId: record.id,
    nodeName: record.name,
    capabilities: record.capabilities
  };
}

export function resolveRemoteAgentId(
  capabilities: NodeCapabilities | undefined,
  explicitAgentId: string | undefined,
  ownerAgentId: string | undefined,
  defaultAgentId: string
): string {
  if (explicitAgentId?.trim()) return explicitAgentId.trim();
  const enabled = (capabilities?.agents ?? []).filter(agent => !agent.disabled);
  if (ownerAgentId && enabled.some(agent => agent.id === ownerAgentId)) return ownerAgentId;
  if (enabled.length > 0) return enabled[0]!.id;
  return ownerAgentId || defaultAgentId;
}

export async function createRemoteSideSession(
  nodes: NodeService,
  input: {
    nodeId: string;
    agentId: string;
    cwd?: string;
    model?: string;
    reasoningEffort?: string;
    ownerSessionId: string;
    title: string;
    /** 默认 true：在远端异步冷启动 ACP driver，毫秒级返回 sessionId；旧版远端节点会透明忽略并走同步冷启动。 */
    deferStart?: boolean;
    /** 可选幂等键，防止超时重试在远端重复建出多个空会话。 */
    idempotencyKey?: string;
    /** `POST /api/sessions` 刚返回即刻通知调用方，确保后续改名若被取消也能精准回收该 sessionId。 */
    onSessionCreated?: (session: Session) => void;
    signal?: AbortSignal;
    timeoutMs?: number;
    titleTimeoutMs?: number;
  }
): Promise<Session> {
  const budgets = resolveRemoteTaskTimeouts();
  const normalizedTitle = input.title.replace(/\s+/g, ' ').trim().slice(0, 120);
  const deferStart = input.deferStart ?? true;
  const transport = nodes.getTransport(input.nodeId);
  const session = await transport.requestJson<Session>({
    method: 'POST',
    path: '/api/sessions',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      agentId: input.agentId,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      source: 'side-chat',
      sourceId: input.ownerSessionId,
      ...(normalizedTitle ? { title: normalizedTitle } : {}),
      ...(deferStart ? { deferStart: true } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {})
    }),
    timeoutMs: input.timeoutMs ?? budgets.createSessionTimeoutMs,
    ...(input.signal ? { signal: input.signal } : {})
  });
  input.onSessionCreated?.(session);
  // 新版远端节点已在 POST /api/sessions 原子写入 customTitle；旧版节点未返回标题时再补一次 PATCH。
  const alreadyTitled = Boolean(
    normalizedTitle
    && (session.customTitle === normalizedTitle || session.title === normalizedTitle)
  );
  if (normalizedTitle && !alreadyTitled) {
    if (input.signal?.aborted) {
      throw new RuntimeError('NODE_REQUEST_ABORTED', '跨节点创建会话已取消', 499);
    }
    try {
      await transport.requestJson({
        method: 'PATCH',
        path: `/api/sessions/${encodeURIComponent(session.id)}/title`,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: normalizedTitle }),
        timeoutMs: input.titleTimeoutMs ?? budgets.titleTimeoutMs,
        ...(input.signal ? { signal: input.signal } : {})
      });
    } catch (error) {
      if (input.signal?.aborted || (error instanceof RuntimeError && error.code === 'NODE_REQUEST_ABORTED')) {
        throw error;
      }
      // 非取消类改名失败不阻断派活，沿用 session 并在上层继续绑定与下发。
    }
  }
  return session;
}

export async function bindRemoteTaskOnNode(
  nodes: NodeService,
  input: {
    nodeId: string;
    sessionId: string;
    hubTaskId: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }
): Promise<void> {
  const budgets = resolveRemoteTaskTimeouts();
  const transport = nodes.getTransport(input.nodeId);
  await transport.requestJson({
    method: 'POST',
    path: '/api/nodes/remote-tasks/bind',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId: input.sessionId,
      hubTaskId: input.hubTaskId,
      hubInstanceId: nodes.localNodeInstanceId,
      hubNodeId: input.nodeId
    }),
    timeoutMs: input.timeoutMs ?? budgets.bindTaskTimeoutMs,
    ...(input.signal ? { signal: input.signal } : {})
  });
}

export async function dispatchRemoteSessionPrompt(
  nodes: NodeService,
  input: {
    nodeId: string;
    sessionId: string;
    prompt: string;
    mode?: 'queue' | 'interrupt';
    origin?: string;
    clientMessageId?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }
): Promise<unknown> {
  const budgets = resolveRemoteTaskTimeouts();
  const transport = nodes.getTransport(input.nodeId);
  return await transport.requestJson({
    method: 'POST',
    path: `/api/sessions/${encodeURIComponent(input.sessionId)}/send`,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: input.prompt,
      mode: input.mode ?? 'queue',
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {})
    }),
    timeoutMs: input.timeoutMs ?? budgets.sendPromptTimeoutMs,
    ...(input.signal ? { signal: input.signal } : {})
  });
}

export interface RemoteOrphanCleanupResult {
  cleaned: boolean;
  method: 'orphan_delete' | 'archive' | 'stop' | 'already_gone' | 'protected_non_orphan';
}

/**
 * 确定性回收远端尚未投入执行的空壳孤儿会话（0 任务、0 对话事件）：
 * - 优先调用新版 `DELETE /api/sessions/:id/orphan`（含服务端非空保护与绑定联动解绑）；
 * - 兼容旧版远端节点（404/405/501）时优雅降级为 `POST /archive` → `POST /stop`；
 * - 遇到 409（会话已有真实对话或绑定了其他任务）时绝不强删。
 */
export async function cleanupRemoteOrphanSession(
  nodes: NodeService,
  nodeId: string,
  sessionId: string,
  options: { hubTaskId?: string; timeoutMs?: number } = {}
): Promise<RemoteOrphanCleanupResult> {
  const budgets = resolveRemoteTaskTimeouts();
  const timeoutMs = options.timeoutMs ?? budgets.cleanupTimeoutMs;
  const transport = nodes.getTransport(nodeId);
  const query = options.hubTaskId ? `?hubTaskId=${encodeURIComponent(options.hubTaskId)}` : '';
  try {
    const res = await transport.requestJson<{ discarded?: boolean; reason?: string }>({
      method: 'DELETE',
      path: `/api/sessions/${encodeURIComponent(sessionId)}/orphan${query}`,
      timeoutMs
    });
    if (res?.discarded === false && res?.reason === 'not_found') {
      return { cleaned: true, method: 'already_gone' };
    }
    return { cleaned: true, method: 'orphan_delete' };
  } catch (error) {
    if (error instanceof RuntimeError) {
      if (error.statusCode === 409) {
        return { cleaned: false, method: 'protected_non_orphan' };
      }
      if (error.statusCode === 404 && error.code === 'SESSION_NOT_FOUND') {
        return { cleaned: true, method: 'already_gone' };
      }
      // 仅对旧版远端（不支持 /orphan 路由）降级为 archive / stop
      if (error.statusCode === 404 || error.statusCode === 405 || error.statusCode === 501) {
        try {
          await transport.requestJson({
            method: 'POST',
            path: `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
            timeoutMs
          });
          return { cleaned: true, method: 'archive' };
        } catch (archiveErr) {
          if (archiveErr instanceof RuntimeError && archiveErr.statusCode === 404) {
            return { cleaned: true, method: 'already_gone' };
          }
          await transport.requestJson({
            method: 'POST',
            path: `/api/sessions/${encodeURIComponent(sessionId)}/stop`,
            timeoutMs
          });
          return { cleaned: true, method: 'stop' };
        }
      }
    }
    throw error;
  }
}

/**
 * 当 Hub 在收到远端 `sessionId` 前即发生超时或中止时，按建会话幂等键兜底通知远端中止/回收：
 * 彻底消除「远端恰在超时临界毫秒完成建会话，Hub 未知 sessionId」导致的孤儿空会话泄漏。
 */
export async function cleanupRemoteOrphanByIdempotencyKey(
  nodes: NodeService,
  nodeId: string,
  idempotencyKey: string,
  options: { timeoutMs?: number } = {}
): Promise<RemoteOrphanCleanupResult> {
  const key = idempotencyKey.trim();
  if (!key) return { cleaned: false, method: 'already_gone' };
  const budgets = resolveRemoteTaskTimeouts();
  const timeoutMs = options.timeoutMs ?? budgets.cleanupTimeoutMs;
  const transport = nodes.getTransport(nodeId);
  try {
    const res = await transport.requestJson<{ discarded?: boolean; reason?: string }>({
      method: 'DELETE',
      path: `/api/sessions/orphan?idempotencyKey=${encodeURIComponent(key)}`,
      timeoutMs
    });
    if (res?.discarded) return { cleaned: true, method: 'orphan_delete' };
    return { cleaned: true, method: 'already_gone' };
  } catch (error) {
    if (error instanceof RuntimeError) {
      if (error.statusCode === 409) {
        return { cleaned: false, method: 'protected_non_orphan' };
      }
      // 旧版远端无该路由时安全忽略（依赖客户端断连取消与更高超时预算）。
      if (error.statusCode === 404 || error.statusCode === 405 || error.statusCode === 501) {
        return { cleaned: false, method: 'already_gone' };
      }
    }
    throw error;
  }
}

export async function stopRemoteSession(nodes: NodeService, nodeId: string, sessionId: string): Promise<void> {
  const transport = nodes.getTransport(nodeId);
  await transport.requestJson({
    method: 'POST',
    path: `/api/sessions/${encodeURIComponent(sessionId)}/stop`,
    timeoutMs: 10_000
  });
}

export async function restartRemoteSession(
  nodes: NodeService,
  nodeId: string,
  sessionId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<Session> {
  const budgets = resolveRemoteTaskTimeouts();
  const transport = nodes.getTransport(nodeId);
  return await transport.requestJson<Session>({
    method: 'POST',
    path: `/api/sessions/${encodeURIComponent(sessionId)}/restart`,
    timeoutMs: options.timeoutMs ?? budgets.restartSessionTimeoutMs,
    ...(options.signal ? { signal: options.signal } : {})
  });
}

export async function getRemoteSession(nodes: NodeService, nodeId: string, sessionId: string): Promise<Session | undefined> {
  const transport = nodes.getTransport(nodeId);
  try {
    return await transport.requestJson<Session>({
      method: 'GET',
      path: `/api/sessions/${encodeURIComponent(sessionId)}`,
      timeoutMs: 10_000
    });
  } catch (error) {
    if (error instanceof RuntimeError && error.statusCode === 404) return undefined;
    throw error;
  }
}

export async function fetchRemoteSessionEventsAndTasks(
  nodes: NodeService,
  nodeId: string,
  sessionId: string,
  eventLimit = 500
): Promise<{ events: AgentEvent[]; tasks: TaskRecord[] }> {
  const transport = nodes.getTransport(nodeId);
  const [events, tasks] = await Promise.all([
    transport.requestJson<AgentEvent[]>({
      method: 'GET',
      path: `/api/sessions/${encodeURIComponent(sessionId)}/events?limit=${Math.min(500, Math.max(1, eventLimit))}`,
      timeoutMs: 10_000
    }).catch(() => [] as AgentEvent[]),
    transport.requestJson<TaskRecord[]>({
      method: 'GET',
      path: `/api/sessions/${encodeURIComponent(sessionId)}/tasks`,
      timeoutMs: 10_000
    }).catch(() => [] as TaskRecord[])
  ]);
  return {
    events: Array.isArray(events) ? events : [],
    tasks: Array.isArray(tasks) ? tasks : []
  };
}

export async function fetchRemoteUndeliveredReports(
  nodes: NodeService,
  nodeId: string,
  sessionId: string
): Promise<NodeRemoteTaskReportPayload[]> {
  const transport = nodes.getTransport(nodeId);
  const res = await transport.requestJson<{ reports?: NodeRemoteTaskReportPayload[] }>({
    method: 'GET',
    path: `/api/nodes/remote-tasks/${encodeURIComponent(sessionId)}/reports?undelivered=1&ack=1`,
    timeoutMs: 8_000
  });
  return Array.isArray(res.reports) ? res.reports : [];
}

export async function inspectRemoteSideSessionUserState(
  nodes: NodeService,
  nodeId: string,
  sessionId: string,
  task?: AssistantTask
): Promise<{ events: AgentEvent[]; tasks: TaskRecord[]; state: SideSessionUserState }> {
  const { events, tasks } = await fetchRemoteSessionEventsAndTasks(nodes, nodeId, sessionId, 500);
  const state = analyzeSideSessionUserState({
    events,
    tasks,
    ...(task ? {
      persistedPause: {
        ...(task.userPausedAt ? { at: task.userPausedAt } : {}),
        ...(task.userPauseText ? { text: task.userPauseText } : {}),
        ...(task.userPauseMarker ? { marker: task.userPauseMarker } : {}),
        ...(task.userPauseResumedAt ? { resumedAt: task.userPauseResumedAt } : {}),
        ...(task.userPauseResumedMarker ? { resumedMarker: task.userPauseResumedMarker } : {})
      }
    } : {})
  });
  return { events, tasks, state };
}

function lastTurnEvents(events: AgentEvent[]): AgentEvent[] {
  let lastUserIndex = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    const data = event.data as Record<string, unknown> | undefined;
    if (event.type === 'text' && data?.role === 'user') {
      lastUserIndex = index;
      break;
    }
  }
  return lastUserIndex >= 0 ? events.slice(lastUserIndex + 1) : events;
}

export async function findRemotePendingSessionInteraction(options: {
  nodes: NodeService;
  nodeId: string;
  sessionId: string;
  registry: OutputPluginRegistry;
  recentEvents?: AgentEvent[];
  recentTasks?: TaskRecord[];
  expectedWidgetId?: string;
}): Promise<PendingSideInteraction | undefined> {
  const { nodes, nodeId, sessionId, registry } = options;
  const loaded = options.recentEvents !== undefined
    ? { events: options.recentEvents, tasks: options.recentTasks ?? [] }
    : await fetchRemoteSessionEventsAndTasks(nodes, nodeId, sessionId, 500);
  let rawText = pickFinalAssistantText(lastTurnEvents(loaded.events));
  if (!rawText) {
    for (let index = loaded.tasks.length - 1; index >= 0; index -= 1) {
      const candidate = loaded.tasks[index]!;
      if (candidate.status === 'running' || candidate.status === 'queued') continue;
      if (candidate.finalText?.trim()) {
        rawText = candidate.finalText;
        break;
      }
    }
  }
  if (!rawText) return undefined;

  const parsed = registry.parseTrailingOutput(rawText);
  if (!parsed) return undefined;
  const plugin = registry.get(parsed.pluginId);
  if (!plugin || !plugin.capabilities.interactive) return undefined;
  const widgetId = plugin.getInstanceId(parsed.spec);
  if (options.expectedWidgetId && widgetId !== options.expectedWidgetId) return undefined;

  // 检查远端会话已提交交互记录，避免把已作答卡片重复识别为待答
  const transport = nodes.getTransport(nodeId);
  const submittedRes = await transport.requestJson<{ items?: Array<{ pluginId?: string; instanceId?: string }> }>({
    method: 'GET',
    path: `/api/sessions/${encodeURIComponent(sessionId)}/output-plugins/interactions`,
    timeoutMs: 8_000
  }).catch(() => ({ items: [] }));
  const alreadySubmitted = (submittedRes.items ?? []).some(
    item => item.pluginId === plugin.id && item.instanceId === widgetId
  );
  if (alreadySubmitted) return undefined;

  const title = parsed.spec && typeof parsed.spec === 'object' && typeof (parsed.spec as { title?: unknown }).title === 'string'
    ? (parsed.spec as { title: string }).title.trim() || undefined
    : undefined;
  return {
    pluginId: plugin.id,
    pluginName: plugin.name,
    widgetId,
    ...(title ? { title } : {}),
    proseText: parsed.proseText,
    spec: parsed.spec
  };
}

export async function submitRemoteInteractionAnswer(
  nodes: NodeService,
  nodeId: string,
  sessionId: string,
  submission: SubmitOutputPluginInteractionInput
): Promise<
  | { status: 'submitted'; pluginId: string; instanceId: string; payload: unknown; task?: unknown }
  | { status: 'already_submitted'; pluginId: string; instanceId: string; existing: unknown }
> {
  const transport = nodes.getTransport(nodeId);
  const response = await transport.request({
    method: 'POST',
    path: `/api/sessions/${encodeURIComponent(sessionId)}/output-plugins/${encodeURIComponent(submission.pluginId)}/interact`,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      instanceId: submission.instanceId,
      ...(submission.title ? { title: submission.title } : {}),
      source: 'assistant',
      ...(submission.responderName ? { responderName: submission.responderName } : {}),
      ...(submission.responderSessionId ? { responderSessionId: submission.responderSessionId } : {}),
      ...(submission.answers ? { answers: submission.answers } : {}),
      ...(submission.decision ? { decision: submission.decision } : {}),
      ...(submission.decisionLabel ? { decisionLabel: submission.decisionLabel } : {}),
      ...(submission.risk ? { risk: submission.risk } : {}),
      ...(submission.comment ? { comment: submission.comment } : {}),
      ...(submission.actionValue ? { actionValue: submission.actionValue } : {}),
      ...(submission.actionLabel ? { actionLabel: submission.actionLabel } : {}),
      ...(submission.fields ? { fields: submission.fields } : {}),
      ...(submission.note ? { note: submission.note } : {}),
      ...(submission.mode ? { mode: submission.mode } : {})
    }),
    timeoutMs: 30_000
  });

  const chunks: Buffer[] = [];
  for await (const chunk of response.stream) chunks.push(chunk);
  const rawText = Buffer.concat(chunks).toString('utf8');
  let body: Record<string, unknown> = {};
  try { body = rawText ? JSON.parse(rawText) as Record<string, unknown> : {}; } catch { /* ignore */ }

  if (response.status === 409 && (body.alreadySubmitted || body.alreadyAnswered)) {
    return {
      status: 'already_submitted',
      pluginId: submission.pluginId,
      instanceId: submission.instanceId,
      existing: body.existing
    };
  }
  if (response.status < 200 || response.status >= 300) {
    const errObj = body.error && typeof body.error === 'object' ? body.error as Record<string, unknown> : undefined;
    throw new RuntimeError(
      typeof errObj?.code === 'string' ? errObj.code : 'REMOTE_INTERACTION_FAILED',
      typeof errObj?.message === 'string' ? errObj.message : `远端代答交互失败（HTTP ${response.status}）`,
      response.status
    );
  }
  return {
    status: 'submitted',
    pluginId: typeof body.pluginId === 'string' ? body.pluginId : submission.pluginId,
    instanceId: typeof body.instanceId === 'string' ? body.instanceId : submission.instanceId,
    payload: body.payload,
    ...(body.task !== undefined ? { task: body.task } : {})
  };
}

export async function buildRemoteNaturalReviewDetail(options: {
  nodes: NodeService;
  nodeId: string;
  sessionId: string;
  taskId: string;
  registry: OutputPluginRegistry;
  events: AgentEvent[];
  tasks: TaskRecord[];
  sideUserState: SideSessionUserState;
  summarizeReply: (events: AgentEvent[]) => string;
}): Promise<string> {
  const pendingCard = await findRemotePendingSessionInteraction({
    nodes: options.nodes,
    nodeId: options.nodeId,
    sessionId: options.sessionId,
    registry: options.registry,
    recentEvents: options.events,
    recentTasks: options.tasks
  }).catch(() => undefined);

  if (pendingCard) {
    const proseCompact = pendingCard.proseText.replace(/\s+/g, ' ').trim();
    const proseChars = [...proseCompact];
    const proseSummary = proseChars.length > 240
      ? `${proseChars.slice(0, 240).join('').trimEnd()}…`
      : proseCompact;
    const cardSummary = formatPendingInteractionSignalSummary(pendingCard, options.taskId);
    return formatSideSessionReviewDetail({
      ...(options.sideUserState.latestTurnDirectUser ? { latestTurnDirectUser: options.sideUserState.latestTurnDirectUser } : {}),
      ...(options.sideUserState.activePause ? { activePause: options.sideUserState.activePause } : {}),
      pendingCard: {
        ...(proseSummary ? { proseSummary } : {}),
        cardSummary
      }
    });
  }
  const summary = options.summarizeReply(options.events);
  return formatSideSessionReviewDetail({
    ...(options.sideUserState.latestTurnDirectUser ? { latestTurnDirectUser: options.sideUserState.latestTurnDirectUser } : {}),
    ...(options.sideUserState.activePause ? { activePause: options.sideUserState.activePause } : {}),
    ...(summary ? { assistantSummary: summary } : {})
  });
}
