import type { ChannelReplyContext, TaskSupersession } from '@agent-dock/agent-dock-shared';

export type { ChannelReplyContext, TaskSupersession };

export const assistantTaskStates = ['running', 'review', 'needs_user', 'closed'] as const;
export type AssistantTaskState = (typeof assistantTaskStates)[number];

export const assistantTaskOutcomes = ['accepted', 'cancelled'] as const;
export type AssistantTaskOutcome = (typeof assistantTaskOutcomes)[number];

export const assistantSignalKinds = ['review', 'needs_you', 'failed', 'interrupted', 'user_stopped', 'adopted', 'stale_waiting'] as const;
export type AssistantSignalKind = (typeof assistantSignalKinds)[number];

/**
 * 侧边轮次结束但没进入验收的原因。`user_stopped` 是用户点停止/中断，
 * 不是失败；其余两类用于区分真实失败与被动中断。
 */
export const assistantStopReasons = ['user_stopped', 'failed', 'interrupted', 'timeout'] as const;
export type AssistantStopReason = (typeof assistantStopReasons)[number];

export const watchModes = ['once', 'repeat'] as const;
export type WatchMode = (typeof watchModes)[number];

export const watchStates = ['active', 'paused', 'fired', 'expired'] as const;
export type WatchState = (typeof watchStates)[number];

export const draftStates = ['pending', 'sent', 'failed', 'discarded'] as const;
export type DraftState = (typeof draftStates)[number];

export interface TaskCheck {
  criterion: string;
  met: boolean;
  evidence?: string;
}

export interface AssistantTask {
  id: string;
  /** 原始事项标题（审计保留，除非显式通过 --title 修正）。 */
  title: string;
  /** 可选当前阶段标题；卡片、任务列表、督办信号与主会话快照优先展示 stageTitle ?? title。 */
  stageTitle?: string;
  notes: string;
  doneWhen: string[];
  expectMinutes?: number;
  state: AssistantTaskState;
  round: number;
  /** 调度/拥有该事项的编排会话 ID（缺省为当前主会话，向后兼容老数据）。 */
  ownerSessionId?: string;
  /** 可选外部渠道异步回复上下文（如飞书群/私聊触发消息与可见性策略），用于多轮督办回推。 */
  replyContext?: ChannelReplyContext;
  sessionId?: string;
  /** 跨节点派活目标节点 ID（缺省表示本机，与既有单机行为 100% 一致）。 */
  nodeId?: string;
  /** 跨节点派活目标节点展示名快照。 */
  nodeName?: string;
  agentId?: string;
  cwd?: string;
  /** 计划卡登记时显式传入 `--inherit-cwd`，开工时按主会话目录解析（缺省为 false，走独立默认侧边目录）。 */
  inheritCwd?: boolean;
  /** 派活时选定的模型/思考深度；不填就在开工时继承主会话。 */
  model?: string;
  reasoningEffort?: string;
  /** 命中模型路由策略时的规则 ID（`--profile <id>` 或 `defaultRouteId`）；可空增量字段。 */
  routeId?: string;
  /** `plan` 为 true 且 state=review 时表示计划卡还没开工。 */
  plan: boolean;
  /** 是否由普通会话经「小猫接管（纳编）」无损绑定（区别于主会话 task start 新派的侧边会话）。 */
  adopted?: boolean;
  /** 普通会话纳编接管的时间（ISO）。 */
  adoptedAt?: string;
  outcome?: AssistantTaskOutcome;
  createdAt: string;
  updatedAt: string;
  /** 第一次真正开工的时间；计划卡在开工前没有这个字段。 */
  startedAt?: string;
  /** 当前这一轮开工的时间；返工/续做会重新开始，用来排除验收和等待时间。 */
  runStartedAt?: string;
  /** 最近一次执行结束的时间；之后进入待验收、需要你或关闭都保持不变。 */
  completedAt?: string;
  /** 已经结束的各轮执行时长之和（不含排队、待验收和返工之间的等待）。 */
  activeMs?: number;
  closedAt?: string;
  /** 便签关闭时关联侧边会话最新一轮的标识（如 task:<id> / event:<id>），用于防关闭前迟到状态误重开；重开时清空。 */
  closedTurnMarker?: string;
  /** 已关闭便签被折叠进归档区的时间；归档只读、可取出，不删除。 */
  archivedAt?: string;
  archiveBatchId?: string;
  /** 用户亲手从归档区取出的时间：之后的自动折叠（整理轮次、交接、TTL）不再收它，手动归档不受限。 */
  restoredAt?: string;
  /** 用户主动停止的累计次数；只统计 user_stopped，用于识别反复停止。 */
  stopCount?: number;
  /** 最近一次非验收结束的原因。 */
  lastStopReason?: AssistantStopReason;
  lastStoppedAt?: string;
  /** 用户明确说「继续」后恢复的时间；早于 lastStoppedAt 时仍视为停止状态。 */
  lastResumedAt?: string;
  /** 恢复时的 stopCount 快照：只有在那之后又发生停止，才重新视为用户停止。 */
  resumedStopCount?: number;
  /** 用户在侧边会话中通过文字直接发出暂停指令的时间（与硬中断 lastStopReason=user_stopped 独立）。 */
  userPausedAt?: string;
  /** 用户在侧边会话中发出暂停指令的原话摘要（用于督办透传、task show 与防过时续跑提示）。 */
  userPauseText?: string;
  /** 生效暂停指令对应的事件/任务标识（如 task:<id> 或 event:<id>）。 */
  userPauseMarker?: string;
  /** 最近一次经用户明确授权恢复文字暂停的时间。 */
  userPauseResumedAt?: string;
  /** 已被用户明确授权恢复的暂停标识；用于避免已恢复的旧暂停事件被重复拦截。 */
  userPauseResumedMarker?: string;
  /** 当前等待周期发送一次性 stale 复查信号的时间（持久化去重，有新活动或重开时清空）。 */
  staleNotifiedAt?: string;
  /** `needs_user` 或未开工 `plan` 便签开始等待的确定性时间戳（派生字段）。 */
  waitingSince?: string;
  /** 当前等待时长毫秒数（派生字段）。 */
  waitingForMs?: number;
  /** 当前等待时长是否已超过 stale 阈值（派生字段）。 */
  stale?: boolean;
  /** 事项关闭时记录的取代事项或外部系统链接；重开时自动清空。 */
  supersededBy?: TaskSupersession;
  /** 可选外部系统引用标识（如工单号、Issue 引用或外部链接）；重开时自动清空。 */
  externalRef?: string;
}

/** 卡片、列表、信号与快照统一使用的展示标题：优先当前阶段标题，否则回退原标题。 */
export function taskDisplayTitle(task: Pick<AssistantTask, 'title' | 'stageTitle'>): string {
  const stage = task.stageTitle?.trim();
  return stage || task.title;
}

export interface TaskReviewRecord {
  id: string;
  taskId: string;
  verdict: 'accepted' | 'rework' | 'needs_user' | 'cancelled';
  checks: TaskCheck[];
  note?: string;
  createdAt: string;
}

export interface WatchRecord {
  id: string;
  ownerSessionId: string;
  name: string;
  command: string;
  cwd?: string;
  intervalSeconds: number;
  timeoutSeconds: number;
  mode: WatchMode;
  cooldownSeconds: number;
  state: WatchState;
  lastRunAt?: string;
  lastExitCode?: number;
  lastOutput?: string;
  failCount: number;
  fireCount: number;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DraftRecord {
  id: string;
  taskId?: string;
  channel: 'github_comment' | 'lark_reply';
  target: string;
  body: string;
  /** lark_reply 的发送参数（chat/replyTo/inThread/at）；github_comment 不用。 */
  payload?: Record<string, unknown>;
  state: DraftState;
  idempotencyKey: string;
  attempts: number;
  lastError?: string;
  createdBy?: string;
  createdAt: string;
  sentAt?: string;
}

export interface AssistantSignal {
  kind: AssistantSignalKind;
  title: string;
  detail: string;
  taskId?: string;
  /** 调度/拥有该事项的编排会话 ID（缺省为当前主会话，向后兼容老数据）。 */
  ownerSessionId?: string;
  /** 可选外部渠道异步回复上下文（如飞书群/私聊触发消息与可见性策略），用于多轮督办回推。 */
  replyContext?: ChannelReplyContext;
  sessionId?: string;
  fingerprint: string;
}

/**
 * 主会话在界面上的形象：用户「认领」回家的那只小猫。
 * 只是展示层的身份（名字、认领时间），不影响派活和督办逻辑。
 */
export interface CompanionProfile {
  name: string;
  adoptedAt: string;
}

/** 主会话形象：内置小猫，或从 Codex Pets ZIP 包导入的 8×9 精灵图。 */
export interface CompanionPet {
  id: string;
  name: string;
  source: 'builtin' | 'custom';
  description?: string;
  /** 仅在 source=custom 时存在；由 daemon 本地静态路由提供。 */
  spriteUrl?: string;
  previewUrl?: string;
  columns: number;
  rows: number;
  /** 单帧宽高（像素）；由服务端从精灵图尺寸除网格列/行数得出。 */
  cellWidth?: number;
  cellHeight?: number;
  /** 每行实际帧数，对应 idle / run-right / run-left / wave / jump / failed / waiting / running / review。 */
  frameCounts: number[];
  importedAt?: string;
}

export type BrandLogoPetMode = 'default' | 'follow' | 'pet';

/** 侧栏左上角品牌 Logo 图形偏好：官方 KittenMark（默认）、跟随当前伴侣形象、或指定某只已导入的 Codex Pet。 */
export interface BrandLogoPetConfig {
  mode: BrandLogoPetMode;
  /** 仅在 mode === 'pet' 时存在。 */
  petId?: string;
  /** 解析后用于侧栏左上角渲染的自定义宠物；未启用、当前为内置小猫或素材不存在时为 null（回退官方 KittenMark）。 */
  pet: CompanionPet | null;
}

export interface NotifyInput {
  text: string;
  ask?: boolean;
  urgent?: boolean;
  sessionId?: string;
}
