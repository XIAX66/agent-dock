/**
 * Copilot Hub（决策收件箱 · 看板管家 · Workstream 事项总览）前后端共享契约。
 * 仅包含纯类型与常量，零运行时依赖，Web 与 daemon 共用同一份口径。
 */

/** 按主会话轮次距离判定「可能过时」的默认阈值（高风险确认卡翻倍）。 */
export const DECISION_INBOX_STALE_AFTER_TURNS = 6;
export const DECISION_INBOX_HIGH_RISK_STALE_AFTER_TURNS = 12;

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
  updatedAt: string;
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
  /** 直连的未答决策卡（仅活跃卡）。 */
  pendingCards: Array<{ pluginId: string; instanceId: string; title: string }>;
}

export interface WorkstreamLink {
  workstreamId: string;
  entityKind: 'task' | 'card';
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
  | { type: 'link'; workstreamId: string; entityKind: 'task' | 'card'; entityId: string }
  | { type: 'create'; workstreamId: string }
  | { type: 'ignore'; taskId: string; title: string; workstreamId?: string };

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
 * 「阶段更新」「提议完结」是管家从便签事实推导出来的，撤销后下一次梳理会按事实重新算回来，
 * 所以不给撤销按钮，避免「撤销了又自己变回去」的假承诺。
 */
export const STEWARD_REVERSIBLE_LOG_ACTIONS: readonly string[] = ['create', 'link_task', 'ignore_ephemeral', 'user_edit', 'close', 'reopen'];

export function isReversibleStewardLog(entry: Pick<StewardLogEntry, 'action' | 'diff'>): boolean {
  return Boolean(entry.diff) && STEWARD_REVERSIBLE_LOG_ACTIONS.includes(entry.action);
}

export type StewardTriggerMode = 'hybrid' | 'event_debounced' | 'periodic_batch' | 'manual_only';

export interface StewardState {
  generation: number;
  model: string;
  /** 是否走轻量 LLM 端点生成人话进展；未配置时回退到确定性规则引擎。 */
  llm: boolean;
  rounds: number;
  maxRounds: number;
  contextPercent: number;
  callsToday: number;
  dailyBudget: number;
  mode: StewardTriggerMode;
  syncing: boolean;
  lastSyncAt?: string;
}

export interface WorkstreamsSnapshot {
  workstreams: WorkstreamView[];
  steward: StewardState;
  prefs: StewardPreference[];
  logs: StewardLogEntry[];
}
