/**
 * Copilot Hub（决策收件箱 · 看板管家 · Workstream 事项总览）前后端共享契约。
 * 仅包含纯类型与常量，零运行时依赖，Web 与 daemon 共用同一份口径。
 */

/** 按主会话轮次距离判定「可能过时」的默认阈值（高风险确认卡翻倍）。 */
export const DECISION_INBOX_STALE_AFTER_TURNS = 6;
export const DECISION_INBOX_HIGH_RISK_STALE_AFTER_TURNS = 12;

/** 看板管家托管 ACP 会话的专用 source 标记；所有常规会话列表视图必须严格过滤隐藏。 */
export const STEWARD_SESSION_SOURCE = 'steward' as const;

/** 看板管家待确认 Agentic 提案原生聚合进决策收件箱时使用的内置 pluginId。 */
export const STEWARD_PROPOSAL_PLUGIN_ID = 'builtin:steward-proposal' as const;

/** 解耦主会话模式时（尚无主会话/当前会话），决策收件箱用于聚合管家提案的虚拟会话标识。 */
export const GLOBAL_DECISION_INBOX_SESSION_ID = '__copilot_hub__' as const;

export function isStewardSession(session: { source?: string | null } | null | undefined): boolean {
  return session?.source === STEWARD_SESSION_SOURCE;
}

export function isStewardProposalCard(card: { pluginId?: string | null } | null | undefined): boolean {
  return card?.pluginId === STEWARD_PROPOSAL_PLUGIN_ID;
}

export type CopilotInboxCardState = 'pending' | 'answered' | 'skipped' | 'auto_invalidated';
export type DecisionInboxCardKind = 'ask' | 'confirm' | 'declarative';

export interface DecisionInboxCard {
  pluginId: string;
  instanceId: string;
  kind: DecisionInboxCardKind;
  title: string;
  /** 产出该卡片的 runtime task（主会话轮次）。 */
  taskId: string;
  /** 卡片所在的主会话轮次（1 起算，不含维护/交接轮）。 */
  turnIndex: number;
  /** 距离当前轮次已经过去几轮。 */
  distance: number;
  /** 过时阈值（高风险确认卡为 2N）。 */
  staleAfter: number;
  risk?: 'low' | 'medium' | 'high';
  createdAt: string;
  /** 解析后的卡片 spec（ask / confirm / declarative 各自结构）。 */
  spec: unknown;
  workstreamId?: string;
  workstreamTitle?: string;
  /** 卡片来源：普通会话输出卡 vs 看板管家 Agentic 提案。 */
  source?: 'session' | 'steward';
  /** 当 pluginId === STEWARD_PROPOSAL_PLUGIN_ID 时携带的完整实时管家提案（支持逐项勾选与联动清理）。 */
  stewardProposal?: StewardActionProposal;
}

export interface DecisionInboxSnapshot {
  sessionId: string;
  currentTurn: number;
  staleAfterTurns: number;
  active: DecisionInboxCard[];
  possiblyStale: DecisionInboxCard[];
  /** 最近因关联事件自动失效的卡片（仅供回溯，不计入计数）。 */
  invalidated: Array<Pick<DecisionInboxCard, 'pluginId' | 'instanceId' | 'title'> & { reason: string }>;
}

export interface BatchInteractionItemInput {
  pluginId: string;
  instanceId: string;
  title?: string;
  answers?: Array<{ questionId: string; prompt: string; selectedValues: string[]; selectedLabels: string[]; otherText?: string }>;
  decision?: 'confirm' | 'cancel';
  decisionLabel?: string;
  risk?: 'low' | 'medium' | 'high';
  comment?: string;
  actionValue?: string;
  actionLabel?: string;
  note?: string;
}

export interface BatchInteractionResult {
  batchId: string;
  submitted: Array<{ pluginId: string; instanceId: string; title?: string; summary: string }>;
  alreadySubmitted: Array<{ pluginId: string; instanceId: string; title?: string }>;
  task?: unknown;
}

export const BATCH_INTERACTION_ORIGIN = 'output-plugin:batch';

// ------------------------------------------------------------------ Workstreams

export type WorkstreamStatus = 'open' | 'done' | 'dismissed';
export type WorkstreamBall = 'user_decision' | 'user_review_merge' | 'blocked' | 'ai_working' | 'ready_to_close' | 'done';

export interface WorkstreamDeliverable {
  kind: 'branch' | 'worktree' | 'screenshot' | 'doc' | 'pr' | 'file';
  label: string;
  meta?: string;
  /** 未合入 main 的分支（核心防遗漏信号）。 */
  unmerged?: boolean;
  aheadCount?: number;
  path?: string;
}

export interface WorkstreamTaskView {
  id: string;
  title: string;
  state: string;
  outcome?: string;
  /** 便签停在「等你处理」的原因：出错 / 中断 / 超时 / 你手动停下（仅 state=needs_user 时出现）。 */
  stopReason?: 'user_stopped' | 'failed' | 'interrupted' | 'timeout';
  agentId?: string;
  sessionId?: string;
  /** 跨节点派活任务的来源远端节点标识与展示名（本机任务省略）。 */
  nodeId?: string;
  nodeName?: string;
  updatedAt: string;
}

/** 归并到事项里的普通对话会话（解耦主会话模式后，独立运行也可按事项组织普通会话）。 */
export interface WorkstreamSessionView {
  id: string;
  title: string;
  state: string;
  interruptIntent?: string;
  agentId: string;
  cwd: string;
  model?: string;
  source?: string;
  /** 跨节点普通会话的来源远端节点标识与展示名（本机省略）。 */
  nodeId?: string;
  nodeName?: string;
  updatedAt: string;
  lastMessageAt?: string;
}

export interface WorkstreamRecord {
  id: string;
  title: string;
  titleLocked: boolean;
  status: WorkstreamStatus;
  ball: WorkstreamBall;
  stage: string;
  stageTrail: string[];
  stageIndex: number;
  progress: string;
  nextAction: string;
  blocker?: string;
  pinned: boolean;
  stalledSince?: string;
  groupKey?: string;
  cwd?: string;
  branch?: string;
  deliverables: WorkstreamDeliverable[];
  cardIds: string[];
  completionProposed: boolean;
  lastActivityAt: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  closedBy?: 'user';
}

export interface WorkstreamView extends WorkstreamRecord {
  tasks: WorkstreamTaskView[];
  /** 归并到此事项的普通会话（不含已被上面 tasks 绑定的侧边便签会话，防重复）。 */
  sessions: WorkstreamSessionView[];
  /** 直连的未答决策卡（仅活跃卡）。 */
  pendingCards: Array<{ pluginId: string; instanceId: string; title: string }>;
}

export type WorkstreamLinkEntityKind = 'task' | 'session' | 'card';

export interface WorkstreamLink {
  workstreamId: string;
  entityKind: WorkstreamLinkEntityKind;
  entityId: string;
  role: string;
  linkedBy: 'steward' | 'user';
  createdAt: string;
}

export interface StewardPreference {
  id: string;
  text: string;
  createdAt: string;
}

export type StewardLogDiff =
  | { type: 'fields'; workstreamId: string; before: Partial<WorkstreamRecord>; after: Partial<WorkstreamRecord> }
  | { type: 'link'; workstreamId: string; entityKind: WorkstreamLinkEntityKind; entityId: string }
  | { type: 'create'; workstreamId: string }
  | { type: 'ignore'; taskId: string; entityKind?: 'task' | 'session'; title: string; workstreamId?: string }
  | {
      type: 'batch_close';
      proposalId?: string;
      workstreams: Array<{ workstreamId: string; before: Partial<WorkstreamRecord>; after: Partial<WorkstreamRecord> }>;
      archivedSessionIds?: string[];
    }
  | {
      type: 'archive_sessions';
      proposalId?: string;
      sessionIds: string[];
    };

export interface StewardLogEntry {
  id: string;
  generation: number;
  workstreamId?: string;
  action: string;
  summary: string;
  actor: 'steward' | 'user';
  diff?: StewardLogDiff;
  revertedAt?: string;
  createdAt: string;
}

/**
 * 可以真正撤销的日志动作：归并 / 新建 / 忽略杂活 / 你的编辑 / 完结与重开。
 * 「阶段更新」「提议完结」是管家从便签/会话事实推导出来的，撤销后下一次梳理会按事实重新算回来，
 * 所以不给撤销按钮，避免「撤销了又自己变回去」的假承诺。
 */
export const STEWARD_REVERSIBLE_LOG_ACTIONS: readonly string[] = [
  'create',
  'link_task',
  'link_session',
  'ignore_ephemeral',
  'user_edit',
  'close',
  'batch_close',
  'archive_sessions',
  'reopen'
];

export function isReversibleStewardLog(entry: Pick<StewardLogEntry, 'action' | 'diff'>): boolean {
  return Boolean(entry.diff) && STEWARD_REVERSIBLE_LOG_ACTIONS.includes(entry.action);
}

export type StewardTriggerMode = 'hybrid' | 'event_debounced' | 'periodic_batch' | 'manual_only';

export type StewardProposalKind = 'close_workstreams' | 'reopen_workstreams' | 'rename_workstream' | 'archive_sessions';

/** 管家待确认完结/重开/改名提案里，单个目标事项的实时风险与关联元数据。 */
export interface StewardProposalWorkstreamItem {
  id: string;
  title: string;
  status: WorkstreamStatus;
  ball: WorkstreamBall;
  stage: string;
  branch?: string;
  unmerged: boolean;
  aheadCount?: number;
  activeTaskCount: number;
  activeSessionCount: number;
  /** 关联的已结束可归档普通会话 ID（不含主会话/管家会话/运行中会话）。 */
  archivableSessionIds: string[];
  lastActivityAt: string;
  inactiveHours: number;
  riskReasons: string[];
}

/** 管家对话/分析后提出的待用户确认批量操作建议（完结/归档权永远在用户手里）。 */
export interface StewardActionProposal {
  id: string;
  kind: StewardProposalKind;
  summary: string;
  reason?: string;
  workstreamIds?: string[];
  sessionIds?: string[];
  targetTitle?: string;
  /** 管家建议默认是否联动归档关联的已结束普通会话（确认前用户仍可自由勾选/取消）。 */
  archiveLinkedSessions?: boolean;
  /** 服务端实时评估的总体风险等级（存在未合入分支或进行中任务/会话时为 high）。 */
  risk?: 'low' | 'medium' | 'high';
  /** 服务端实时补齐的逐项元数据，支持确认前逐项勾选/剔除与风险透视。 */
  items?: StewardProposalWorkstreamItem[];
  status: 'pending' | 'applied' | 'dismissed';
  createdAt: string;
  resolvedAt?: string;
}

export interface StewardApplyProposalInput {
  force?: boolean;
  /** 用户在确认卡中勾选保留的事项 ID 子集（省略则默认提案全部未完结目标）。 */
  workstreamIds?: string[];
  /** 用户在确认卡中勾选保留的会话 ID 子集（用于 archive_sessions）。 */
  sessionIds?: string[];
  /** 完结事项时是否同时归档关联的已结束普通会话（支持一键撤销恢复）。 */
  archiveLinkedSessions?: boolean;
  /** 可选附言，写入管家执行回执与审计记录。 */
  comment?: string;
}

export interface StewardApplyProposalOutcome {
  proposalId: string;
  kind: StewardProposalKind;
  closedWorkstreamIds: string[];
  reopenedWorkstreamIds: string[];
  skippedWorkstreamIds: string[];
  archivedSessionIds: string[];
  auditLogId?: string;
}

export interface WorkstreamReworkInput {
  reason: string;
  targetTaskId?: string;
  targetSessionId?: string;
}

export interface WorkstreamReworkOutcome {
  workstreamId: string;
  mode: 'assistant_task' | 'regular_session' | 'reopened_only';
  targetId?: string;
  targetTitle?: string;
}

export interface StewardUsageSummary {
  /** 当前管家 ACP 会话累计 Token（来自真实 ACP usage）。 */
  sessionInputTokens: number;
  sessionOutputTokens: number;
  sessionCacheReadTokens: number;
  sessionTotalTokens: number;
  /** 今日所有管家 ACP 会话（含换代前旧代）累计 Token。 */
  todayTotalTokens: number;
  todayTurns: number;
  todayCostUsd: number;
}

export interface StewardAgentOption {
  id: string;
  name: string;
  model?: string;
}

/**
 * 判断看板管家的 model 候选值是否命中了某个 Agent 的展示名或 ID（如历史 bug 曾将
 * `"Google Antigravity"` 或 `"antigravity"` 泄漏进 `steward.model`），且不在已确认的合法模型目录中。
 */
export function isAgentIdentityLeakAsModel(
  model: string | null | undefined,
  agents: readonly Pick<StewardAgentOption, 'id' | 'name'>[],
  validModelIds?: ReadonlySet<string>
): boolean {
  const trimmed = model?.trim();
  if (!trimmed || trimmed === 'rules') return false;
  if (validModelIds && validModelIds.size > 0 && validModelIds.has(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  return agents.some(agent => {
    const id = agent.id.trim().toLowerCase();
    const name = agent.name.trim().toLowerCase();
    return (Boolean(id) && lower === id) || (Boolean(name) && lower === name);
  });
}

/**
 * 清洗看板管家模型标识：
 * - 空字符串、`'rules'` 或命中 Agent 展示名/ID 的脏值统一回落为 `undefined`（交由该 Agent 的模型目录默认项决定）；
 * - 合法模型 ID 保持原样（trim 后返回）。
 */
export function sanitizeStewardModel(
  model: string | null | undefined,
  agents: readonly Pick<StewardAgentOption, 'id' | 'name'>[],
  validModelIds?: ReadonlySet<string>
): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed || trimmed === 'rules') return undefined;
  if (isAgentIdentityLeakAsModel(trimmed, agents, validModelIds)) return undefined;
  return trimmed;
}

export interface StewardConfig {
  /** 看板管家总开关：默认 false，严禁未确认静默启动或烧 Token。 */
  enabled: boolean;
  /** 后台自动会话追踪/触发开关：默认 false（即仅手动；仅 enabled=true 时生效）。 */
  autoTrack: boolean;
  /** 纳管普通会话列表开关：默认 false（解耦主会话模式，随时无损可逆）。 */
  includeRegularSessions: boolean;
  /** 后台自动触发策略（仅 autoTrack=true 时生效）。 */
  mode: StewardTriggerMode;
  /** 托管 ACP 管家会话使用的 Agent ID。 */
  agentId?: string;
  /** 可选模型覆盖。 */
  model?: string;
  /** 可选思考深度覆盖。 */
  reasoningEffort?: string;
  /** 首次显式确认开启时间。 */
  confirmedAt?: string;
}

export interface StewardConfigPatch {
  enabled?: boolean;
  autoTrack?: boolean;
  includeRegularSessions?: boolean;
  mode?: StewardTriggerMode;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  /** 开启总开关或开启后台自动追踪时必须显式传 true。 */
  confirmed?: boolean;
}

export interface StewardState {
  /** 总开关（默认 false）。 */
  enabled: boolean;
  /** 后台自动追踪开关（默认 false，仅手动）。 */
  autoTrack: boolean;
  /** 纳管普通会话列表开关（默认 false）。 */
  includeRegularSessions: boolean;
  confirmedAt?: string;
  /** 当前托管的真实 ACP 管家会话 ID（source="steward"，从左侧普通列表隐藏）。 */
  sessionId?: string;
  /** 历代管家会话 ID（用于累计今日真实 Token 与回溯）。 */
  ancestorSessionIds: string[];
  agentId?: string;
  agentName?: string;
  /** 当前管家会话实时状态（off / idle / thinking / running_tool / completed / interrupted / ...）。 */
  sessionState: string;
  /** 是否已接入真实 ACP 管家会话（方案 2A）。 */
  acp: boolean;
  generation: number;
  model: string;
  reasoningEffort?: string;
  /** 是否走智能推理（真实 ACP 会话或轻量端点）；未开启/未配置时回退规则引擎。 */
  llm: boolean;
  rounds: number;
  maxRounds: number;
  contextPercent: number;
  callsToday: number;
  dailyBudget: number;
  mode: StewardTriggerMode;
  syncing: boolean;
  lastSyncAt?: string;
  lastError?: string;
  usage: StewardUsageSummary;
  availableAgents: StewardAgentOption[];
}

export interface WorkstreamsSnapshot {
  workstreams: WorkstreamView[];
  steward: StewardState;
  prefs: StewardPreference[];
  logs: StewardLogEntry[];
  proposals: StewardActionProposal[];
  /** 最近一次确认执行 Agentic 提案的结构化回执（供前端立刻提供一键撤销）。 */
  applied?: StewardApplyProposalOutcome;
  /** 最近一次「打回重看 / 返工」执行回执。 */
  reworked?: WorkstreamReworkOutcome;
}
