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
  }
): Promise<Session> {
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
      sourceId: input.ownerSessionId
    }),
    timeoutMs: 30_000
  });
  const normalizedTitle = input.title.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (normalizedTitle) {
    await transport.requestJson({
      method: 'PATCH',
      path: `/api/sessions/${encodeURIComponent(session.id)}/title`,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: normalizedTitle }),
      timeoutMs: 10_000
    }).catch(() => undefined);
  }
  return session;
}

export async function bindRemoteTaskOnNode(
  nodes: NodeService,
  input: { nodeId: string; sessionId: string; hubTaskId: string }
): Promise<void> {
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
    timeoutMs: 10_000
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
  }
): Promise<unknown> {
  const transport = nodes.getTransport(input.nodeId);
  return await transport.requestJson({
    method: 'POST',
    path: `/api/sessions/${encodeURIComponent(input.sessionId)}/send`,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: input.prompt,
      mode: input.mode ?? 'queue',
      ...(input.origin ? { origin: input.origin } : {})
    }),
    timeoutMs: 30_000
  });
}

export async function stopRemoteSession(nodes: NodeService, nodeId: string, sessionId: string): Promise<void> {
  const transport = nodes.getTransport(nodeId);
  await transport.requestJson({
    method: 'POST',
    path: `/api/sessions/${encodeURIComponent(sessionId)}/stop`,
    timeoutMs: 10_000
  });
}

export async function restartRemoteSession(nodes: NodeService, nodeId: string, sessionId: string): Promise<Session> {
  const transport = nodes.getTransport(nodeId);
  return await transport.requestJson<Session>({
    method: 'POST',
    path: `/api/sessions/${encodeURIComponent(sessionId)}/restart`,
    timeoutMs: 30_000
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
