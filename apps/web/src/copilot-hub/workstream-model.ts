import { sanitizeStewardModel, type StewardState, type WorkstreamBall, type WorkstreamDeliverable, type WorkstreamView } from '@agent-dock/agent-dock-shared';
import type { WorkstreamMention } from '../multi-quote';

/** 「球在谁脚下」分组：轮到你 → AI 推进中 → 可以收尾 → 已完结（默认折叠）。 */
export type WorkstreamGroupKey = 'mine' | 'ai' | 'ready' | 'done';
export type WorkstreamFilter = 'all' | 'mine' | 'unmerged' | 'ready' | 'done';

const MINE_BALLS: ReadonlySet<WorkstreamBall> = new Set(['user_decision', 'user_review_merge', 'blocked']);

export function isMine(ws: Pick<WorkstreamView, 'ball'>): boolean {
  return MINE_BALLS.has(ws.ball);
}

export function groupOf(ws: Pick<WorkstreamView, 'ball' | 'status'>): WorkstreamGroupKey {
  if (ws.status !== 'open' || ws.ball === 'done') return 'done';
  if (MINE_BALLS.has(ws.ball)) return 'mine';
  if (ws.ball === 'ready_to_close') return 'ready';
  return 'ai';
}

/** 未合入默认分支的交付物（核心防遗漏信号）。 */
export function unmergedOf(ws: Pick<WorkstreamView, 'deliverables'>): WorkstreamDeliverable | undefined {
  return ws.deliverables.find(item => item.unmerged);
}

/**
 * 球权 → 圆点视觉的唯一映射（禁止在组件里直接写颜色）：
 * 琥珀 = 轮到你；红 = 阻塞；灰色呼吸涟漪 = AI 推进中；空心墨环 = 建议完结；浅灰实点 = 已完结。
 */
export function ballTone(ball: WorkstreamBall): 'attn' | 'danger' | 'ai' | 'ready' | 'done' {
  if (ball === 'user_decision' || ball === 'user_review_merge') return 'attn';
  if (ball === 'blocked') return 'danger';
  if (ball === 'ready_to_close') return 'ready';
  if (ball === 'done') return 'done';
  return 'ai';
}

export function passesFilter(ws: WorkstreamView, filter: WorkstreamFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'done') return groupOf(ws) === 'done';
  if (filter === 'mine') return groupOf(ws) === 'mine';
  if (filter === 'ready') return groupOf(ws) === 'ready';
  // 只统计「需要你处理」的未合入分支：AI 还在开发的分支只是灰色「开发中」。
  return groupOf(ws) !== 'done' && ws.ball !== 'ai_working' && Boolean(unmergedOf(ws));
}

export interface WorkstreamCounts {
  open: number;
  mine: number;
  unmerged: number;
  ready: number;
  done: number;
}

export function countWorkstreams(list: readonly WorkstreamView[]): WorkstreamCounts {
  const counts: WorkstreamCounts = { open: 0, mine: 0, unmerged: 0, ready: 0, done: 0 };
  for (const ws of list) {
    const group = groupOf(ws);
    if (group === 'done') { counts.done += 1; continue; }
    counts.open += 1;
    if (group === 'mine') counts.mine += 1;
    if (group === 'ready') counts.ready += 1;
    if (passesFilter(ws, 'unmerged')) counts.unmerged += 1;
  }
  return counts;
}

/** 组内排序：置顶优先，其次最近活跃。 */
export function sortWithinGroup(list: readonly WorkstreamView[]): WorkstreamView[] {
  return [...list].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActivityAt.localeCompare(a.lastActivityAt));
}

export function groupWorkstreams(
  list: readonly WorkstreamView[],
  filter: WorkstreamFilter
): Array<{ key: WorkstreamGroupKey; items: WorkstreamView[] }> {
  const order: WorkstreamGroupKey[] = ['mine', 'ai', 'ready', 'done'];
  const buckets = new Map<WorkstreamGroupKey, WorkstreamView[]>(order.map(key => [key, []]));
  for (const ws of list) {
    const group = groupOf(ws);
    if (group === 'done' && filter !== 'all' && filter !== 'done') continue;
    if (!passesFilter(ws, filter)) continue;
    buckets.get(group)!.push(ws);
  }
  return order
    .map(key => ({ key, items: key === 'done'
      ? [...buckets.get(key)!].sort((a, b) => (b.closedAt ?? b.updatedAt).localeCompare(a.closedAt ?? a.updatedAt))
      : sortWithinGroup(buckets.get(key)!) }))
    .filter(group => group.items.length > 0);
}

/** 事项 → 主会话输入框里的 @事项 胶囊（只带受控的精简上下文）。 */
export function mentionFromWorkstream(ws: WorkstreamView): WorkstreamMention {
  const unmerged = unmergedOf(ws);
  const branch = unmerged?.label ?? ws.branch;
  return {
    id: ws.id,
    title: ws.title,
    ...(ws.stage ? { stage: ws.stage } : {}),
    ...(branch ? { branch } : {}),
    ...(unmerged ? { unmerged: true } : {}),
    ...(ws.nextAction ? { nextAction: ws.nextAction } : {}),
    ...(ws.tasks.length ? { taskIds: ws.tasks.slice(-4).map(task => task.id) } : {})
  };
}

/** 执行便签的人话状态。danger = 执行受阻（出错 / 中断 / 超时），用红色而不是琥珀。 */
export function taskStateLabel(
  task: { state: string; outcome?: string; stopReason?: string },
  L: (zh: string, en: string) => string
): { text: string; attn: boolean; done: boolean; danger?: boolean } {
  if (task.state === 'needs_user' && task.stopReason && task.stopReason !== 'user_stopped') {
    const text = task.stopReason === 'timeout' ? L('超时了', 'Timed out') : task.stopReason === 'interrupted' ? L('被中断', 'Interrupted') : L('出错了', 'Failed');
    return { text, attn: true, done: false, danger: true };
  }
  if (task.state === 'needs_user' && task.stopReason === 'user_stopped') return { text: L('已暂停', 'Paused'), attn: true, done: false };
  if (task.state === 'closed') {
    return task.outcome === 'accepted'
      ? { text: L('已验收', 'Accepted'), attn: false, done: true }
      : { text: L('已取消', 'Cancelled'), attn: false, done: true };
  }
  if (task.state === 'review') return { text: L('待你验收', 'Needs review'), attn: true, done: false };
  if (task.state === 'needs_user') return { text: L('等你回复', 'Needs you'), attn: true, done: false };
  return { text: L('运行中', 'Running'), attn: false, done: false };
}

/** 普通会话的人话状态（解耦主会话模式后在事项详情中展示）。 */
export function sessionStateLabel(
  session: { state: string; interruptIntent?: string },
  L: (zh: string, en: string) => string
): { text: string; attn: boolean; done: boolean; danger?: boolean } {
  if (session.state === 'failed') return { text: L('出错了', 'Failed'), attn: true, done: false, danger: true };
  if (session.state === 'interrupted') {
    return session.interruptIntent === 'user'
      ? { text: L('已暂停', 'Paused'), attn: true, done: false }
      : { text: L('意外中断', 'Interrupted'), attn: true, done: false, danger: true };
  }
  if (session.state === 'waiting_for_permission') return { text: L('等你审批', 'Needs approval'), attn: true, done: false };
  if (session.state === 'starting' || session.state === 'thinking' || session.state === 'running_tool' || session.state === 'interrupting') {
    return { text: L('运行中', 'Running'), attn: false, done: false };
  }
  if (session.state === 'completed' || session.state === 'idle' || session.state === 'stopped') {
    return { text: L('已完成', 'Done'), attn: false, done: true };
  }
  return { text: L('待开始', 'Ready'), attn: false, done: false };
}

/** 管家日志动作 → 一个动词标题。 */
export function logVerb(action: string, L: (zh: string, en: string) => string): string {
  switch (action) {
    case 'create': return L('新建事项', 'New workstream');
    case 'link_task': return L('归并便签', 'Merged a task');
    case 'link_session': return L('归并会话', 'Merged a session');
    case 'ignore_ephemeral': return L('忽略杂活', 'Ignored a one-off');
    case 'propose_complete': return L('提议完结', 'Proposed closing');
    case 'propose_action': return L('提出建议', 'Proposed action');
    case 'update': return L('更新进展', 'Updated progress');
    case 'regenerate': return L('静默换代', 'Silent handoff');
    case 'correction': return L('收到纠偏', 'Correction noted');
    case 'close': return L('你确认完结', 'You closed it');
    case 'batch_close': return L('确认批量完结', 'Batch closed');
    case 'archive_sessions': return L('归档关联会话', 'Archived sessions');
    case 'reopen': return L('撤回完结', 'Reopened');
    case 'rework': return L('打回重看', 'Sent for rework');
    case 'user_edit': return L('你改了事项', 'You edited it');
    case 'toggle_on': return L('开启管家', 'Enabled steward');
    case 'toggle_off': return L('关闭管家', 'Disabled steward');
    case 'auto_track_on': return L('开启自动追踪', 'Auto-track enabled');
    case 'auto_track_off': return L('关闭自动追踪', 'Auto-track disabled');
    case 'regular_sessions_on': return L('纳管普通会话', 'Tracking regular sessions');
    case 'regular_sessions_off': return L('停管普通会话', 'Stopped regular sessions');
    case 'switch_agent': return L('切换 Agent', 'Switched agent');
    case 'stop': return L('手动停止', 'Stopped run');
    default: return action;
  }
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1_000) return String(Math.round(tokens));
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

export function stewardModelLabel(model: string, llm: boolean, L: (zh: string, en: string) => string): string {
  if (!llm || model === 'rules') return L('规则引擎', 'Rule engine');
  return model;
}

/** 提取看板管家经安全清洗后的显式模型 ID（默认模型 / rules / Agent 名泄漏时返回 undefined）。 */
export function stewardActiveModel(
  steward: Pick<StewardState, 'model' | 'availableAgents' | 'llm'>,
  validModelIds?: ReadonlySet<string>
): string | undefined {
  if (!steward.llm) return undefined;
  return sanitizeStewardModel(steward.model, steward.availableAgents, validModelIds);
}

/** 统一生成副标题与状态胶囊的 Agent 展示名 + 模型展示文案（默认模型清晰标注「默认模型」，绝不重复展示 Agent 名）。 */
export function stewardRuntimeSummary(
  steward: Pick<StewardState, 'agentId' | 'agentName' | 'model' | 'availableAgents' | 'llm'>,
  L: (zh: string, en: string) => string
): { agentLabel: string; modelLabel?: string; explicitModel?: string } {
  const matchedAgent = steward.agentId
    ? steward.availableAgents.find(item => item.id === steward.agentId)
    : undefined;
  const explicitModel = stewardActiveModel(steward);
  if (!steward.llm) {
    return { agentLabel: L('规则引擎', 'Rule engine') };
  }
  const agentLabel = steward.agentName || matchedAgent?.name || steward.agentId || L('规则引擎', 'Rule engine');
  return {
    agentLabel,
    ...(explicitModel ? { explicitModel } : {}),
    modelLabel: explicitModel ?? L('默认模型', 'Default model')
  };
}

/** 提取某事项下关联任务/普通会话所涉及的去重远端节点列表（单机本地事项返回空数组）。 */
export function workstreamRemoteNodes(ws: Pick<WorkstreamView, 'tasks' | 'sessions'>): Array<{ nodeId: string; nodeName: string }> {
  const seen = new Map<string, string>();
  for (const task of ws.tasks) {
    if (task.nodeId && task.nodeId !== 'local' && !seen.has(task.nodeId)) {
      seen.set(task.nodeId, task.nodeName || task.nodeId);
    }
  }
  for (const session of ws.sessions ?? []) {
    if (session.nodeId && session.nodeId !== 'local' && !seen.has(session.nodeId)) {
      seen.set(session.nodeId, session.nodeName || session.nodeId);
    }
  }
  return Array.from(seen.entries()).map(([nodeId, nodeName]) => ({ nodeId, nodeName }));
}
