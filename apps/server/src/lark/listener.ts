import { formatLarkAllowlistFailureMessage, isLarkOperatorAllowed, resolveLarkAccessConfig } from './access-config.js';
import {
  createClientAssertionProvider,
  larkCredentialFingerprint,
  resolveLarkAuthMode,
  toLarkBotAuthInput
} from './auth.js';
import { EventDispatcher, LoggerLevel, WSClient } from './sdk.js';
import type { WSClient as LarkWSClient } from './sdk.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { AgentConfig, AgentEvent, AskUserQuestionAnswerItem, AskUserQuestionAnswerPayload, AskUserQuestionSpec, ChannelReplyContext, ConfirmActionInteractionPayload, ConfirmActionSpec, ConfigRepository, ChannelMappingRepository, Locale, PermissionMode, ProjectRecord, RouteFallbackEntry, Session, SessionOrchestratorMode, TaskRecord, ToolRiskPolicy } from '@agent-dock/agent-dock-shared';
import { isSessionOrchestratorActive, summarizeHerderBlockedPrompt, tShared } from '@agent-dock/agent-dock-shared';
import { degradeMarkdownForLark } from './output-plugins/gen-ui-degrade.js';
import type { WatchCaseRoutingResolution } from '../assistant/service.js';
import { classifyQuotaOrRateLimitError, formatRoutingTargetLabel, routingTargetKey } from '../assistant/routing-quota.js';
import { getActiveServerLocale } from '../locale-service.js';
import {
  defaultHighRiskPattern,
  defaultLarkAckReactionEmoji,
  defaultLarkTraceLimit,
  normalizeLarkAckReactionEmoji,
  readLarkConfig,
  type LarkGroupSessionScope,
  type StoredLarkConfig
} from './config.js';
import { isCard2DowngradedShell, parseLarkMessageContent, type LarkMessageResource } from './message-content.js';
import {
  boundLarkCardElements,
  buildInteractionSourceLarkBadge,
  buildLarkCard,
  buildLarkOriginSourceBadge,
  createLarkCardService,
  ensureLarkCardUpdateMulti,
  formatLarkFontLines,
  larkIdentityPermissionHelp,
  LarkServiceError,
  resolveRunningTasksSafely,
  safeTruncateLarkMarkdown,
  updateInteractiveCardWithRetry,
  withLarkCardRunningTasks,
  withLarkCardSourceBadge,
  type LarkCardActionButton,
  type LarkCardInput,
  type LarkCardService,
  type LarkCardSourceBadge,
  type LarkCardState,
  type LarkMessageResult,
  type LarkOriginBadgeVariant,
  type LarkRunningTask,
  type LarkRunningTasksProvider
} from './service.js';
import { clearSessionReplyMode, getSessionReplyMode, type AgentReplyMode } from './agent-tools.js';
import { larkHandoverChannel, parseLarkSessionSourceBinding, resolveInboundHandoverSession, resolveLineageActiveMainSession } from './handover-binding.js';
import type { HandoverCatLike } from './kitten-handover.js';
import {
  normalizeLarkMentionOpenId,
  recordLarkSessionInitiator,
  resolveLarkMentionOpenId,
  shouldMentionLarkCard,
  withLarkCardMention
} from './mention.js';
import { larkSyncCardChannel, LarkTurnTracker } from './turn-tracker.js';
import {
  buildBotMessageReactionConfirmationPrompts,
  evaluateReactionConfirmationPreflight,
  larkReactionConfirmChannel,
  larkReactionConfirmClientMessageId,
  resolveAskUserQuestionReactionAction,
  resolveReactionActorName,
  sendReactionConfirmationAck,
  type LarkReactionConfirmationResult,
  type LarkReactionConfirmIntent
} from './reaction-confirmation.js';
import { buildSideSessionSeed, matchSideChatTrigger, readSideChatConfig, type SideChatConfig } from '../side-chat-config.js';
import { readAskUserQuestionConfig, type AskUserQuestionService } from '../ask-user-question.js';
import { readOutputPluginsGlobalConfig, type OutputPluginService } from '../output-plugins/service.js';
import {
  LARK_ASK_CARD_CHANNEL,
  type PersistedLarkAskCard
} from './ask-user-question-card.js';
import {
  cardChannelForOutputPlugin,
  defaultLarkOutputPluginAdapterRegistry,
  dispatchLarkOutputPluginCard,
  LARK_OUTPUT_PLUGIN_CARD_CHANNEL,
  type LarkOutputPluginAdapterRegistry,
  type PersistedLarkOutputPluginCard
} from './output-plugins/index.js';
import {
  buildRegexTriggerPrompt,
  claimRealtimeLarkRegexTrigger,
  effectiveRegexRateLimitMaxPerMinute,
  finalizeExplicitLarkThreadClaim,
  finalizeLarkRegexThreadClaim,
  findLarkRegexThreadClaim,
  LarkRegexRateLimiter,
  normalizeSenderPolicy,
  recordLarkRegexTriggerHit,
  releaseLarkRegexThreadClaim,
  reserveExplicitLarkThreadClaim,
  type LarkExistingThreadSession,
  type LarkRegexReplyMode,
  type LarkRegexSenderPolicy,
  type LarkRegexTriggerHitType
} from './regex-triggers.js';
import {
  extractCardFields,
  parseLarkCreateTimeMs,
  type LarkWatchService,
  type WatchIncomingDispatchPlan
} from './watch/index.js';
import {
  executeFastModeCommand,
  parseFastModeCommand
} from './fast-mode-command.js';
import {
  executeSuperagentCommand,
  parseSuperagentCommand
} from './superagent-command.js';
import type { ProjectSummaryService } from '../project-summary/service.js';
import {
  isInsideProjectRootDir,
  LarkProjectNameConflictError,
  resolveProjectRootDir,
  type LarkProjectBindingService
} from './project-binding.js';
import { installLarkHook, larkHookStatus } from './security-hooks.js';
import {
  buildProjectConflictCard,
  buildProjectOwnerPanelCard,
  buildProjectPickerCard,
  buildProjectSummaryLarkCard,
  executeLarkProjectCommand,
  findProjectByOptionKey,
  isLarkProjectCardAction,
  isLarkProjectMutationCardAction,
  isLarkProjectMutationCommand,
  parseLarkProjectCommand,
  type LarkProjectCardAction
} from './project-command.js';
import {
  executeLarkReactionTriggerCommand,
  parseLarkReactionTriggerCommand
} from './reaction-trigger-command.js';
import type { LegacyAvatarReactionConfigLike } from './config.js';
import {
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  defaultOutputPluginRegistry,
  extractUnmanagedBackgroundNotice,
  findUnrecoveredStatusFailure,
  formatAskUserQuestionAnswerForAgent,
  formatConfirmActionInteractionForAgent,
  isAgentStreamErrorText,
  isAgentWarningText,
  isAskUserQuestionSkipped,
  isCarriedOverToolCall,
  isTurnStatusFailure,
  normalizeOutputPluginId,
  now,
  OUTPUT_PLUGIN_INTERACTION_ORIGIN_PREFIX,
  pickFinalAssistantEntry,
  resolveOutputPluginEnabled,
  serializeAskUserQuestionAnswer,
  serializeConfirmActionInteraction,
  stripAgentStreamErrorSuffix,
  summarizeAskUserQuestionAnswer,
  type OutputPluginRegistry,
  type SessionFastModeStatus,
  type SteerQueuedMode,
  type SteerQueuedOptions,
  unresolvedToolCallsAfterAnswer
} from '@agent-dock/agent-dock-shared';

type ListenerLog = {
  info(details: unknown, message?: string): void;
  warn(details: unknown, message?: string): void;
  error(details: unknown, message?: string): void;
};

export interface LarkProjectContext {
  bindings: LarkProjectBindingService;
  summaries?: ProjectSummaryService;
}

export interface LarkRuntime {
  start(input: { agentId: string; cwd?: string; model?: string; reasoningEffort?: string; systemPrompt?: string; permissionMode?: PermissionMode; source?: string; sourceId?: string; orchestratorMode?: SessionOrchestratorMode }): Promise<Session>;
  listAgents?(): Promise<AgentConfig[]>;
  listSessions?(): Promise<Session[]>;
  listProjects?(): Promise<ProjectRecord[]>;
  getSession(id: string): Promise<Session | undefined>;
  stop?(id: string): Promise<unknown>;
  restart?(id: string): Promise<Session>;
  setPermissionMode?(id: string, mode: PermissionMode): Promise<Session>;
  setFastMode?(id: string, enabled: boolean): Promise<Session>;
  getFastModeStatus?(id: string, options?: { probe?: boolean }): Promise<SessionFastModeStatus>;
  setOrchestratorMode?(id: string, patch: { orchestratorMode?: SessionOrchestratorMode | null; orchestratorMaxDepth?: number | null }): Promise<Session>;
  send(id: string, prompt: string, agentPrompt?: string): Promise<unknown>;
  dispatch?(id: string, prompt: string, mode?: 'queue' | 'interrupt', agentPrompt?: string, riskPolicy?: ToolRiskPolicy, origin?: string, clientMessageId?: string): Promise<{ id: string; status: string; queuedAhead?: number }>;
  getTasks?(id: string): Promise<TaskRecord[]>;
  getEvents?(id: string, afterSequence?: number): Promise<AgentEvent[]>;
  getRecentEvents?(id: string, limit: number): Promise<AgentEvent[]>;
  interrupt(id: string): Promise<unknown>;
  cancelQueued?(id: string, taskId: string): Promise<unknown>;
  steerQueued?(id: string, taskId: string, options?: SteerQueuedOptions): Promise<unknown>;
  resolvePermission?(sessionId: string, permissionId: string, approved: boolean): Promise<unknown>;
  archive?(id: string): Promise<unknown>;
  setRiskPolicy?(id: string, policy?: ToolRiskPolicy): Promise<unknown>;
  subscribe(sessionId: string, listener: (event: AgentEvent) => void): () => void;
}

export interface LarkMessageEvent {
  messageId: string;
  chatId: string;
  chatType: string;
  createTime?: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  messageType: string;
  content: string;
  senderOpenId?: string;
  senderType?: string;
  mentions: Array<{ key: string; name: string; openId?: string; appId?: string; mentionedType?: string }>;
}

/** `im.message.reaction.created_v1` 的本地精简形态；正文/聊天需再按 message_id 查询。 */
export interface LarkReactionEvent {
  messageId: string;
  emojiType: string;
  operatorType: 'user' | 'bot' | 'app' | 'unknown';
  operatorId?: string;
  /** operatorId 来自哪个字段；白名单只存 open_id，其他形态需要先解析或直接 fail-closed。 */
  operatorIdentity?: 'open_id' | 'user_id' | 'union_id' | 'app_id';
  appId?: string;
  actionTime?: string;
}

/**
 * `im.message.reaction.created_v1` 原始事件 → 本地精简形态。
 * 飞书不同版本可能只给其中一个 user_id 字段；app 反应只带 app_id。
 */
export function parseLarkReactionEvent(raw: unknown): LarkReactionEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const event = raw as Record<string, any>;
  const messageId = String(event.message_id ?? '').trim();
  const emojiType = String(event.reaction_type?.emoji_type ?? '').trim();
  if (!messageId || !emojiType) return undefined;
  const operatorTypeRaw = String(event.operator_type ?? '').toLowerCase();
  const operatorType = operatorTypeRaw === 'user' || operatorTypeRaw === 'bot' || operatorTypeRaw === 'app'
    ? operatorTypeRaw
    : 'unknown';
  const identity: LarkReactionEvent['operatorIdentity'] | undefined = event.user_id?.open_id
    ? 'open_id'
    : event.user_id?.user_id
      ? 'user_id'
      : event.user_id?.union_id
        ? 'union_id'
        : event.app_id
          ? 'app_id'
          : undefined;
  const operatorId = String(event.user_id?.open_id ?? event.user_id?.user_id ?? event.user_id?.union_id ?? event.app_id ?? '').trim();
  return {
    messageId,
    emojiType,
    operatorType,
    ...(identity ? { operatorIdentity: identity } : {}),
    ...(operatorId ? { operatorId } : {}),
    ...(event.app_id ? { appId: String(event.app_id) } : {}),
    ...(event.action_time ? { actionTime: String(event.action_time) } : {})
  };
}

export interface LarkListener {
  readonly listening: boolean;
  start(config: StoredLarkConfig): Promise<void>;
  stop(): void;
  coordinatorFor?(): LarkMessageCoordinator | undefined;
  botOpenIdFor?(): string | undefined;
  rebindHandoverSession?(change: { fromSessionIds: readonly string[]; toSessionId: string; chatIds?: readonly string[] }): void;
}

type TraceEntry = { type: AgentEvent['type']; data: Record<string, any>; timestamp: string };
type TraceGroup = { narratives: TraceEntry[]; actions: TraceEntry[] };
type LarkCardElement = Record<string, any>;
type LarkGroup = { sessionId?: string; sessionConfigKey?: string; /** 「托管给机器人」绑定到的目标会话：这个群只驱动它。 */ boundSessionId?: string; /** 会话级静态上下文已注入到哪条会话、内容签名是什么；相同就不再每轮重复注入。 */ staticPrompt?: { sessionId: string; signature: string }; tail: Promise<void> };
type LarkTaskState = 'queued' | 'steering' | 'running' | 'interrupting' | 'interrupted' | 'completed' | 'failed' | 'steered';
type LarkTask = {
  id: string;
  group: LarkGroup;
  event: LarkMessageEvent;
  prompt: string;
  resources: LarkMessageResource[];
  config: StoredLarkConfig;
  state: LarkTaskState;
  events: AgentEvent[];
  lastSuccessfulElements?: LarkCardElement[];
  sessionId?: string;
  sessionSource?: string;
  cardMessageId?: string;
  runtimeTaskId?: string;
  startedAt?: number;
  interruptRequested?: boolean;
  requestUpdate?: (state: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted' | 'steered', completed?: boolean) => Promise<void>;
  clearQueuedTimer?: () => void;
  requestQueuedUpdate?: () => Promise<void>;
  /** 轮中引导安全保持排队时的非破坏性提示（如底层不支持或风控策略不一致），切入 running 时自动清除。 */
  queuedNotice?: string;
  retryable?: boolean;
  /** 递增的轮次编号，用于防止上一轮的终态回调覆盖重试后的新状态。 */
  turn: number;
  /** 已提示过「归档并重开」，避免同一失效会话反复弹操作按钮。 */
  reopenOffered?: boolean;
  /** Agent 通过 group reply-mode 工具指定的回复方式；未指定时按默认逻辑（parent_id）决定。 */
  replyMode?: AgentReplyMode;
  /** 强制以话题形式回复触发消息（reply_in_thread）：用于侧边对话、正则/值守 thread 规则、以及群主对话流自动建话题。 */
  forceReplyInThread?: boolean;
  /** 由机器人 `groupMainReplyMode: 'thread'` 在普通群主对话流触发自动新建话题（Issue #165）。 */
  autoMainReplyThread?: boolean;
  /** 自动建话题或其后续话题追问所锚定的首轮根消息 ID（`om_*`），用于统一 `main-thread:<om_*>` 会话归属与跨重启续聊映射。 */
  autoMainThreadRootId?: string;
  /** 从 `lark-main-thread` 映射恢复的关联会话 ID（仅在未切换 Agent/工作区且会话有效时优先复用）。 */
  preferredSessionId?: string;
  /** 与 `preferredSessionId` 配对的会话配置指纹，避免切换 Agent 或工作区后误复用旧会话。 */
  preferredSessionConfigKey?: string;
  /** 托管给机器人的专属飞书群（lark-handover:<appId>）：入站始终回到同一挂载会话，出站推卡默认强回群主消息流（仅本轮显式 group reply-mode --mode thread 时放行逃生口）。 */
  handoverForceMainThread?: boolean;
  /** 触发源已知位于话题内（如存量话题卡片回调/表情确认，即使 thread_id 未回填）；配合 forceMainThread 跳过 /reply 避免被飞书锁在原话题内。 */
  forceSendInMainStream?: boolean;
  /** 命中群聊正则监听规则或历史补偿时的上下文。 */
  regexTrigger?: {
    ruleId: string;
    ruleName: string;
    chatName: string;
    pattern: string;
    flags: string;
    replyMode: LarkRegexReplyMode;
    promptTemplate: string;
    matchedText: string;
    messagePreview: string;
    senderName?: string;
    triggerType: LarkRegexTriggerHitType;
    allowBotSender?: boolean;
    backfillByAdmin?: boolean;
    senderPolicy?: LarkRegexSenderPolicy;
    allowedSenderIds?: string[];
    ignoredSenderIds?: string[];
    rateLimitMaxPerMinute?: number;
    claimId?: string;
    rootMessageId?: string;
  };
  /** 实时群聊正则命中但被发送人策略或防刷限流拦截：静默跳过，不贴表情、不发拒信、不写触发账本并释放 pending 占位。 */
  silentSkip?: boolean;
  /** 显式 @ / 自动建话题 / 侧聊等非正则路径在话题中预占的去重占位，用于在建会话后固化或在未建会话失败时释放。 */
  explicitThreadClaim?: {
    claimId: string;
    rootMessageId: string;
    reserved: boolean;
    groupKey?: string;
  };
  /** 显式 @ 续聊既有的正则话题（反向路径，保留原 `regex` 占位来源不改写）。 */
  continueRegexThread?: boolean;
  /** 正则 `every_match` 命中已有话题会话时需复用的既有会话 ID（避免把 `boundSessionId` 永久钉死在普通 `thread:*` 分组上）。 */
  regexExistingSessionId?: string;
  /** 命中飞书智能值守（Watch）规则时的派发上下文。 */
  watchTrigger?: WatchIncomingDispatchPlan & { messagePreview: string; senderName?: string };
  /** 值守 Case 会话的额度感知与 429 自动热备上下文（与侧边任务共用同一解析和熔断器）。 */
  watchFailover?: {
    resolved: WatchCaseRoutingResolution;
    triedKeys: Set<string>;
    failoverCount: number;
    currentTarget: { agentId: string; model?: string; reasoningEffort?: string };
  };
  /** 记录本轮预检或启动阶段的失败原因，便于历史补偿 API 回传精准报错。 */
  failureReason?: string;
  /** 命中侧边对话触发词时的上下文：按 SideChatConfig 创建并绑定侧边会话，不阻塞主会话。 */
  sideChat?: {
    parentGroupKey: string;
    parentSourceId: string;
    triggerRootId: string;
    config: SideChatConfig;
  };
  /** 任务来源（例如 AskUserQuestion 作答轮次为 ask-user-question-answer）。 */
  origin?: string;
  /** 剥离机器人 @ 提及、尚未拼接发送人姓名与话题/引用上下文前的原始用户文本（用于 `/fast` 等控制命令精准识别）。 */
  rawUserText?: string;
  /** 覆盖发给 Agent 的自然语言正文（当 task.prompt 承载结构化载荷时使用）。 */
  agentPromptOverride?: string;
  /** 客户端幂等键，用于防重派发。 */
  clientMessageId?: string;
  /** 卡片顶栏展示用的可读任务摘要（避免暴露结构化 JSON）。 */
  taskDisplayName?: string;
  /** 由卡片回调发起的续跑轮次无需给原消息贴确认表情。 */
  skipReaction?: boolean;
  /** 本轮卡片顶部 `@用户` 的飞书人类 open_id（`ou_*`；飞书发起轮次精确取具体发起人）。 */
  mentionOpenId?: string;
};

export interface LarkCardActionContext {
  formValue?: Record<string, unknown>;
  openMessageId?: string;
  openChatId?: string;
  option?: string;
  inputValue?: string;
  callbackToken?: string;
}

export interface LarkCardActionToast {
  type: 'info' | 'success' | 'warning' | 'error';
  content: string;
}

export interface LarkCardActionResult extends LarkCardActionToast {
  /**
   * 随 `card.action.trigger` 回调同步返回的 Schema 2.0 锁定卡片（`card: { type: 'raw', data }`）。
   * 飞书表单/交互卡片在回调未结束前先调用 PATCH 且回调响应仅返回 toast（无 card）时，
   * 飞书回调终态处理会把卡片覆盖回原表单快照；同步返回 card 可原子切换为完成锁定态。
   */
  card?: Record<string, unknown>;
}

export interface LarkCardCallbackResponse {
  toast: LarkCardActionToast;
  card?: {
    type: 'raw';
    data: Record<string, unknown>;
  };
}

/** 回调返回后异步 PATCH 兜底延迟（毫秒）：必须晚于 WS 回调响应帧到达飞书，避免与回调终态写盘竞态。 */
export const DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS = 800;

/** 将内部卡片动作结果封装为飞书 Schema 2.0 `card.action.trigger` 标准回调响应体。 */
export function toLarkCardCallbackResponse(result: LarkCardActionResult | undefined): LarkCardCallbackResponse | undefined {
  if (!result) return undefined;
  const response: LarkCardCallbackResponse = {
    toast: { type: result.type, content: result.content }
  };
  if (result.card) {
    response.card = {
      type: 'raw',
      data: ensureLarkCardUpdateMulti(result.card)
    };
  }
  return response;
}
type PersistedLarkCardTask = {
  app_id: string;
  chat_id: string;
  reply_message_id?: string;
  reply_in_thread?: boolean;
  thread_id?: string;
  /** @deprecated 兼容旧记录；历史版本可能错误地写入 omt_* thread_id。 */
  root_message_id?: string;
  card_message_id: string;
  runtime_task_id?: string;
  task_name: string;
  prompt: string;
  badge_variant?: LarkOriginBadgeVariant;
  /** 飞书卡片顶部 `@用户` 对应的发起人 open_id（`ou_*`）。 */
  mention_open_id?: string;
  state: LarkTaskState;
  started_at: number;
  last_successful_elements?: LarkCardElement[];
  /** 对账重试次数：原卡更新失败（非不可更新错误）时累计，达到上限后不再等待下次对账。 */
  reconcile_attempts?: number;
};
const defaultAcknowledgementEmoji = defaultLarkAckReactionEmoji;

// 飞书长连接重连策略：网络长时间不可用（如 DNS 持续失败）时，SDK 默认按服务端下发的
// 固定间隔无限重试，会持续刷屏并空耗资源。这里统一走指数退避并设置硬性次数上限。
const larkReconnectMaxAttempts = 20;
const larkReconnectBaseIntervalMs = 1_000;
const larkReconnectMaxIntervalMs = 60_000;
const larkReconnectMultiplier = 2;
/** 单轮重连全部耗尽后的冷却时间：冷却后开新一轮，保证长时间断网恢复后机器人能自愈合。 */
const larkReconnectCooldownMs = 60_000;

const larkCardChannel = (appId: string) => `lark-card:${appId}`;
export const larkSideChatThreadChannel = (appId: string) => `lark-side-chat:${appId}`;
/** 普通群主对话流 `@` 自动新建话题的 `rootId / threadId -> sessionId` 持久化映射通道（Issue #165）。 */
export const larkMainThreadChannel = (appId: string) => `lark-main-thread:${appId}`;
export { larkHandoverChannel } from './handover-binding.js';

type AutoMainThreadBinding = {
  rootMessageId: string;
  chatId: string;
  threadId?: string;
  sessionId?: string;
  configKey?: string;
};
const terminalTaskStates = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'steered']);
// 群名列表只用于身份注入，且注入里最多展示 20 个群名，因此分页与等待都设上限：
// 它在每轮群聊的关键路径上，不能让「机器人在几百个群里」或「飞书变慢」拖住用户的回复。
const maxChatNamePages = 5;
const chatNamesTimeoutMs = 2_000;
/** 原卡更新失败（非不可更新错误）的最大对账重试次数，超过后不再等待下次对账，直接尝试补发新卡片。 */
const MAX_RECONCILE_ATTEMPTS = 20;
const persistedCardTask = (value?: string | null): PersistedLarkCardTask | undefined => {
  if (!value) return;
  try {
    const parsed = JSON.parse(value) as Partial<PersistedLarkCardTask>;
    if (!parsed.app_id || !parsed.chat_id || !parsed.card_message_id || !parsed.task_name || !parsed.state || !Number.isFinite(parsed.started_at)) return;
    return parsed as PersistedLarkCardTask;
  } catch { return; }
};

// 只放「决定会话身份」的配置：换 Agent 或换工作区意味着必须开新会话。
// defaultModel / defaultReasoningEffort 只是「新会话的默认值」，改它们不该打断进行中的会话：
// 会话自己持有 model / reasoningEffort，要改某条会话的模型请走 session 级接口。
const larkSessionConfigKey = (config: StoredLarkConfig) => JSON.stringify([
  config.defaultAgentId ?? null,
  config.workspace ?? null
]);

// 群聊不能按 chat_id 复用同一个 Agent 会话，否则不同话题/提问人的历史和预注入 Prompt 会串在一起。
// per_turn 模式下每次触发都分配独立的新会话；
// 话题群优先按 thread_id 隔离，让同一话题内的连续追问复用同一会话；
// 普通群聊没有 thread_id 时，根据 groupSessionScope 配置决定：user=按发送人隔离，chat=全群共享。
const larkGroupScopeId = (event: LarkMessageEvent, groupSessionScope: LarkGroupSessionScope = 'user') => {
  if (groupSessionScope === 'per_turn') return `turn:${event.messageId}`;
  if (event.chatType !== 'group') return event.chatType;
  const thread = event.threadId?.trim();
  if (thread) return `thread:${thread}`;
  if (groupSessionScope === 'chat') return 'chat';
  const actor = event.senderOpenId?.trim();
  if (actor) return `user:${actor}`;
  return `message:${event.messageId}`;
};

const larkGroupKey = (event: LarkMessageEvent, groupSessionScope: LarkGroupSessionScope = 'user') => `${event.chatId}:${larkGroupScopeId(event, groupSessionScope)}`;

const larkReplyContext = (event: LarkMessageEvent) => ({
  // 回复 API 的路径参数只能使用真实的 om_* 消息 ID。回复触发消息即可保留准确的上下文位置。
  messageId: event.messageId,
  // 有 thread_id 的消息一定在某个话题里（话题群的所有消息、或普通群的话题消息），
  // 回复时应在话题内回复，避免脱离话题跑到群主流。
  // 没有 thread_id 的是群主流消息，直接回复即可。
  ...(event.threadId?.trim() ? { replyInThread: true } : {})
});

const larkSourceId = (config: StoredLarkConfig, chatId: string, chatType: string, scopeId: string) => {
  const base = `${config.appId}:${chatId}:${chatType}`;
  // sourceId 会持久化到 runtime session；群聊或 per_turn 模式追加 scopeId，私聊常规复用保持旧格式。
  return chatType === 'group' || scopeId.startsWith('turn:') ? `${base}:${scopeId}` : base;
};

const escapeRegExpLiteral = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 处理正文里的 @：只移除对**本机器人**的 @——那只是唤醒动作，不属于 prompt 内容。
 * 对其他人的 @ 必须保留（@韩伟 是任务语义的一部分）：
 * - text 消息正文里是 @_user_N 占位符（mention.key），替换成可读的 @名字；
 * - post 消息解析后本身已是 @名字，原样不动。
 */
function renderPromptMentions(
  text: string,
  mentions: ReadonlyArray<{ key?: string; name?: string; openId?: string; appId?: string; mentionedType?: string }>,
  isSelfMention: (mention: { key?: string; name?: string; openId?: string; appId?: string; mentionedType?: string }) => boolean
): string {
  for (const mention of mentions) {
    if (isSelfMention(mention)) {
      if (mention.key) text = text.replaceAll(mention.key, '');
      if (mention.name) text = text.replace(new RegExp(`@${escapeRegExpLiteral(mention.name)}`, 'g'), '');
    } else if (mention.key) {
      text = text.replaceAll(mention.key, `@${mention.name}`);
    }
  }
  return text;
}

export const LARK_THREAD_ROOT_MAX_CHARS = 6_000;

const isValidLarkMessageId = (value?: string): value is string => {
  const trimmed = value?.trim();
  return Boolean(trimmed && /^om_[A-Za-z0-9_-]+$/.test(trimmed));
};

async function resolveLarkMessageSenderName(
  sender: { id?: string; idType?: string; type?: string; name?: string } | undefined,
  service: Pick<LarkCardService, 'getUserName'> | undefined,
  context: { log?: ListenerLog; appId?: string; chatId: string; messageId: string; label: string }
): Promise<string> {
  let name = sender?.name?.trim() ?? '';
  const senderId = sender?.id?.trim() ?? '';
  const isBotSender = sender?.type === 'app' || sender?.type === 'bot' || sender?.idType === 'app_id' || senderId.startsWith('cli_');
  if (!name && senderId && !isBotSender && service?.getUserName) {
    try {
      name = (await service.getUserName(senderId)).trim();
    } catch (error) {
      context.log?.warn(
        { error, appId: context.appId, chatId: context.chatId, messageId: context.messageId, senderOpenId: senderId },
        `${context.label}发送人姓名解析失败，prompt 用 open_id 代替`
      );
    }
  }
  return name || senderId || '未知用户';
}

function formatThreadRootBody(text: string, rootMessageId: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '（无可读文本内容）';
  if (trimmed.length <= LARK_THREAD_ROOT_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, LARK_THREAD_ROOT_MAX_CHARS).trimEnd()}\n…（话题根消息正文超过 ${LARK_THREAD_ROOT_MAX_CHARS.toLocaleString('en-US')} 字符上限，已截断；如需查看完整内容，可用 group message ${rootMessageId} 拉取）`;
}

/**
 * 当入站 interactive 消息为 Card 2.0 降级壳（「请升级至最新版本客户端」）时，
 * 通过带 card_msg_content_type=raw_card_content 的 getMessage 回拉完整 raw 卡片；
 * 非降级壳（如 Card 1.0 / 已含 json_card）零额外请求，回拉失败/超时/无权限/已撤回时安全降级回事件 content。
 */
async function resolveInboundInteractiveContent(
  event: Pick<LarkMessageEvent, 'messageId' | 'messageType' | 'content' | 'chatId'>,
  service?: Pick<LarkCardService, 'getMessage'>,
  trace?: { log?: ListenerLog; appId?: string }
): Promise<{ content: string; rawFetchFailed: boolean }> {
  if (event.messageType !== 'interactive' || !isCard2DowngradedShell(event.content)) {
    return { content: event.content, rawFetchFailed: false };
  }
  const messageId = event.messageId.trim();
  if (!isValidLarkMessageId(messageId) || typeof service?.getMessage !== 'function') {
    return { content: event.content, rawFetchFailed: false };
  }
  try {
    const fetched = await service.getMessage(messageId);
    const returnedMessageId = fetched?.messageId?.trim();
    if (returnedMessageId && returnedMessageId !== messageId) {
      trace?.log?.warn(
        { appId: trace.appId, chatId: event.chatId, messageId, returnedMessageId },
        '飞书 Card 2.0 回拉 raw 卡片返回的消息 ID 不匹配，降级使用事件 content'
      );
      return { content: event.content, rawFetchFailed: true };
    }
    if (fetched?.deleted) {
      return { content: event.content, rawFetchFailed: true };
    }
    const rawContent = fetched?.rawContent?.trim();
    if (!rawContent) {
      return { content: event.content, rawFetchFailed: true };
    }
    return {
      content: rawContent,
      rawFetchFailed: isCard2DowngradedShell(rawContent)
    };
  } catch (error) {
    trace?.log?.warn(
      { error, appId: trace.appId, chatId: event.chatId, messageId },
      '飞书 Card 2.0 降级壳回拉 raw 卡片失败，降级使用事件 content'
    );
    return { content: event.content, rawFetchFailed: true };
  }
}

async function parsePrompt(
  event: LarkMessageEvent,
  selfMention: (mention: { key?: string; name?: string; openId?: string; appId?: string; mentionedType?: string }) => boolean,
  service?: Pick<LarkCardService, 'getMessage' | 'getUserName'>,
  trace?: { log?: ListenerLog; appId?: string; stripSideChatTriggerPrefix?: string; skipThreadRoot?: boolean; canUseGroupMessage?: boolean; resolveContent?: () => Promise<{ content: string; rawFetchFailed: boolean }> }
) {
  const { log, appId, stripSideChatTriggerPrefix, skipThreadRoot, canUseGroupMessage, resolveContent } = trace ?? {};
  // 合并转发（merge_forward）消息不自动展开，只返回带 message_id 的占位提示；
  // Agent 如需查看转发内容，可通过群协作工具按 message_id 拉取。
  const resolved = resolveContent
    ? await resolveContent()
    : await resolveInboundInteractiveContent(event, service, { log, appId });
  const parsed = await parseLarkMessageContent(event.messageType, resolved.content, {
    messageId: event.messageId,
    rawFetchFailed: resolved.rawFetchFailed,
    ...(canUseGroupMessage !== undefined ? { canUseGroupMessage } : {})
  });
  let text = renderPromptMentions(parsed.text, event.mentions, selfMention);
  text = text.trim();
  if (stripSideChatTriggerPrefix) {
    const matched = matchSideChatTrigger(text, stripSideChatTriggerPrefix);
    if (matched.matched) text = matched.prompt;
  }

  const currentMessageId = event.messageId.trim();
  const normalizedChatId = event.chatId.trim();
  const normalizedThreadId = event.threadId?.trim();
  const normalizedRootId = event.rootId?.trim();
  const normalizedParentId = event.parentId?.trim();

  // 话题回复（群聊或单聊 p2p 话题，非 /btw 侧边对话）每轮实时读取有效 om_* root_id 的最新正文，
  // 避免话题首次唤醒或深层追问时遗漏原始话题根消息上下文，也不缓存已编辑或撤回的旧正文。
  const isTopicReply = !skipThreadRoot && Boolean(normalizedThreadId);
  const hasDistinctRootId = Boolean(normalizedRootId && normalizedRootId !== currentMessageId);
  const shouldLoadThreadRoot = isTopicReply && hasDistinctRootId && isValidLarkMessageId(normalizedRootId);
  if (isTopicReply && hasDistinctRootId && !isValidLarkMessageId(normalizedRootId)) {
    log?.warn(
      { appId, chatId: event.chatId, messageId: event.messageId, threadId: normalizedThreadId, rootId: normalizedRootId },
      '飞书话题根消息 root_id 非有效的 om_* 消息 ID，跳过读取'
    );
  }
  // 当话题 root_id 与直接引用 parent_id 相同时去重，只读取并注入一次话题根消息，避免重复拉取与重复附件下载。
  const shouldLoadParent = Boolean(
    normalizedParentId
    && normalizedParentId !== currentMessageId
    && !(shouldLoadThreadRoot && normalizedParentId === normalizedRootId)
  );

  const rootResources: LarkMessageResource[] = [];
  const quotedResources: LarkMessageResource[] = [];
  // 并行获取：当前发送者名字 + 话题根消息（如有）+ 直接引用消息（如有）。任一失败都不影响主流程。
  const [senderName, rootBlock, parentBlock] = await Promise.all([
    (async () => {
      if (!event.senderOpenId || !service?.getUserName) return '';
      try {
        const name = await service.getUserName(event.senderOpenId);
        if (name) return name;
        // 飞书对无权限的字段是静默省略：接口 code 仍为 0，但 user 里没有 name。
        // 这时只能退回 open_id，且必须留下日志——否则线上表现就是 prompt 里冒出裸 ou_ 前缀，
        // 没有任何线索可查。
        log?.warn(
          { appId, chatId: event.chatId, messageId: event.messageId, senderOpenId: event.senderOpenId },
          '飞书发送人姓名解析为空，本轮 prompt 用 open_id 代替；请确认该应用已开通 contact:user.base:readonly，且发送人在应用通讯录可见范围内'
        );
        return event.senderOpenId;
      } catch (error) {
        log?.warn(
          { error, appId, chatId: event.chatId, messageId: event.messageId, senderOpenId: event.senderOpenId },
          '飞书发送人姓名解析失败，本轮 prompt 用 open_id 代替'
        );
        return event.senderOpenId;
      }
    })(),
    (async () => {
      if (!shouldLoadThreadRoot || !normalizedRootId) return '';
      if (typeof service?.getMessage !== 'function') {
        log?.warn(
          { appId, chatId: event.chatId, messageId: event.messageId, threadId: normalizedThreadId, rootId: normalizedRootId },
          '飞书服务未提供消息读取接口，话题根消息正文不可用，继续处理当前请求'
        );
        return `==== 话题根消息 ====\n消息 id：${normalizedRootId}\n正文不可用：当前无法读取话题根消息（如需排查可尝试使用 group message ${normalizedRootId} 拉取）。`;
      }
      try {
        const root = await service.getMessage(normalizedRootId);
        const returnedMessageId = root?.messageId?.trim();
        const returnedChatId = root?.chatId?.trim();
        if (!returnedMessageId || returnedMessageId !== normalizedRootId) {
          log?.warn(
            { appId, chatId: event.chatId, messageId: event.messageId, threadId: normalizedThreadId, rootId: normalizedRootId, returnedMessageId },
            '飞书话题根消息返回的消息 ID 与请求不匹配，已拒绝注入并继续处理当前请求'
          );
          return `==== 话题根消息 ====\n消息 id：${normalizedRootId}\n正文不可用：话题根消息校验失败（返回的消息 ID 与当前话题不匹配）。`;
        }
        if (!returnedChatId || returnedChatId !== normalizedChatId) {
          log?.warn(
            { appId, chatId: event.chatId, messageId: event.messageId, threadId: normalizedThreadId, rootId: normalizedRootId, returnedChatId },
            '飞书话题根消息返回的群归属（chat_id）与当前群不匹配，已拒绝注入并继续处理当前请求'
          );
          return `==== 话题根消息 ====\n消息 id：${normalizedRootId}\n正文不可用：话题根消息校验失败（所属群聊与当前事件不匹配）。`;
        }
        if (root.deleted) {
          log?.warn(
            { appId, chatId: event.chatId, messageId: event.messageId, threadId: normalizedThreadId, rootId: normalizedRootId },
            '飞书话题根消息已撤回，正文不可用，继续处理当前请求'
          );
          return `==== 话题根消息 ====\n消息 id：${root.messageId}\n正文不可用：该话题根消息已撤回。`;
        }
        const rootParsed = await parseLarkMessageContent(root.messageType, root.rawContent, {
          messageId: root.messageId,
          rawFetchFailed: true,
          ...(canUseGroupMessage !== undefined ? { canUseGroupMessage } : {})
        });
        rootResources.push(...rootParsed.resources.map(resource => ({ ...resource, messageId: root.messageId })));
        const rootMentions = (root.mentions ?? [])
          .filter(mention => Boolean(mention.name || mention.id))
          .map(mention => ({
            key: mention.key,
            name: mention.name ?? mention.id ?? '',
            ...(mention.id && (mention.idType === 'open_id' || mention.id.startsWith('ou_')) ? { openId: mention.id } : {}),
            ...(mention.id && (mention.idType === 'app_id' || mention.id.startsWith('cli_')) ? { appId: mention.id } : {})
          }));
        const rootText = renderPromptMentions(rootParsed.text, rootMentions, selfMention);
        const rootSender = await resolveLarkMessageSenderName(root.sender, service, {
          log, appId, chatId: event.chatId, messageId: root.messageId, label: '话题根消息'
        });
        const formattedBody = formatThreadRootBody(rootText, root.messageId);
        return `==== 话题根消息 ====\n发送者：${rootSender}\n消息 id：${root.messageId}\n正文：\n${formattedBody}`;
      } catch (error) {
        log?.warn(
          { error, appId, chatId: event.chatId, messageId: event.messageId, threadId: normalizedThreadId, rootId: normalizedRootId },
          '读取飞书话题根消息失败，已标记正文不可用并继续处理当前请求'
        );
        return `==== 话题根消息 ====\n消息 id：${normalizedRootId}\n正文不可用：读取话题根消息失败（请勿臆测根消息内容；如需重试可用 group message ${normalizedRootId} 拉取）。`;
      }
    })(),
    (async () => {
      if (!shouldLoadParent || !normalizedParentId || typeof service?.getMessage !== 'function') return '';
      try {
        const parent = await service.getMessage(normalizedParentId);
        const returnedParentId = parent?.messageId?.trim();
        const returnedParentChatId = parent?.chatId?.trim();
        if (returnedParentId && returnedParentId !== normalizedParentId) {
          log?.warn(
            { appId, chatId: event.chatId, messageId: event.messageId, parentId: normalizedParentId, returnedMessageId: returnedParentId },
            '飞书直接引用消息返回的消息 ID 与请求不匹配，忽略引用块'
          );
          return '';
        }
        if (returnedParentChatId && returnedParentChatId !== normalizedChatId) {
          log?.warn(
            { appId, chatId: event.chatId, messageId: event.messageId, parentId: normalizedParentId, returnedChatId: returnedParentChatId },
            '飞书直接引用消息返回的群归属（chat_id）与当前群不匹配，忽略引用块'
          );
          return '';
        }
        if (!parent.deleted) {
          const parentParsed = await parseLarkMessageContent(parent.messageType, parent.rawContent, {
            messageId: parent.messageId,
            omitDowngradedCardHint: true
          });
          quotedResources.push(...parentParsed.resources.map(resource => ({ ...resource, messageId: parent.messageId })));
        }
        // 单条消息 GET 只回 sender.id（open_id），不回 sender.name——不补解析就会在 prompt 里
        // 冒出裸 ou_，和「当前消息」那行已经解析出姓名形成明显割裂。走与当前发送人同一条路径补名字，
        // 查不到就退回 id：不能因为查名字失败把整块引用信息丢掉。
        const parentSender = await resolveLarkMessageSenderName(parent.sender, service, {
          log, appId, chatId: event.chatId, messageId: parent.messageId, label: '引用消息'
        });
        // 引用消息不把完整文本塞进 prompt（避免每轮重复携带大段内容），只提供 message id，
        // 并给出与当前消息的清晰分界；Agent 需要原文时用 group message <id> 拉取。
        return `==== 引用消息 ====\n发送者：${parentSender}\n消息 id：${parent.messageId}\n（如需查看被引用消息完整内容，可用 group message ${parent.messageId} 拉取）`;
      } catch {
        // 被引用消息可能已删除或机器人无权访问，忽略即可。
        return '';
      }
    })()
  ]);

  const current = senderName && text ? `${senderName}: ${text}` : text;
  const contextBlocks = [rootBlock, parentBlock].filter(Boolean);
  const prompt = contextBlocks.length
    ? `${contextBlocks.join('\n\n')}\n\n==== 当前消息 ====\n${current}`
    : current;
  return { prompt, rawText: text, resources: [...rootResources, ...quotedResources, ...parsed.resources] };
}

const resourceExtensions: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
  'application/pdf': '.pdf', 'text/plain': '.txt', 'audio/mpeg': '.mp3', 'video/mp4': '.mp4'
};

const safeResourceName = (resource: LarkMessageResource, contentType?: string) => {
  const hash = createHash('sha256').update(`${resource.type}:${resource.key}`).digest('hex').slice(0, 12);
  const supplied = resource.fileName ? basename(resource.fileName).replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 120) : '';
  return supplied ? `${hash}-${supplied}` : `${resource.type}-${hash}${resourceExtensions[contentType ?? ''] ?? ''}`;
};

const resourceFailureGuidance = (error: unknown) => {
  const upstreamCode = error instanceof LarkServiceError ? Number(error.details?.upstreamCode) : undefined;
  const httpStatus = error instanceof LarkServiceError ? Number(error.details?.httpStatus) : undefined;
  if (upstreamCode === 234002 || upstreamCode === 14005) {
    return '该错误通常表示机器人无权访问这条消息所在的会话，或附件已被删除，并非缺少 API scope；请用户重新上传附件，并确认机器人仍在对应会话中。';
  }
  // 5xx 服务端错误（如 code 40007 的内部错误）通常是飞书侧瞬时故障，已自动重试；
  // 若仍失败，提示用户稍后重试或重新上传，而非误导为权限问题。
  if (httpStatus !== undefined && httpStatus >= 500 && httpStatus < 600) {
    return '该错误来自飞书服务端瞬时故障（已自动重试），通常稍后即可恢复；如持续失败，请用户重新上传附件。';
  }
  const consoleUrl = error instanceof LarkServiceError && typeof error.details?.consoleUrl === 'string' ? error.details.consoleUrl : undefined;
  return `请管理员确认机器人已开通 \`im:message:readonly\` 权限${consoleUrl ? `，权限配置地址：${consoleUrl}` : ''}；如果权限已开通，请用户重新上传可能已过期或删除的附件。`;
};

export const isLarkMessageRateLimit = (error: unknown): error is LarkServiceError => error instanceof LarkServiceError
  && Number(error.details?.upstreamCode) === 230020;

export const larkRateLimitBackoffMs = (failures: number) => Math.min(60_000, 5_000 * (2 ** Math.max(0, failures - 1)));

export const isLarkCardContentRejected = (error: unknown): error is LarkServiceError => error instanceof LarkServiceError
  && [230028, 230099].includes(Number(error.details?.upstreamCode));

export const isLarkMessageUnupdatable = (error: unknown): error is LarkServiceError => error instanceof LarkServiceError
  && [230012, 230030].includes(Number(error.details?.upstreamCode));

const rejectedDeltaElement = (changedCount: number): LarkCardElement => ({
  tag: 'markdown',
  element_id: 'agentdock_rejected_delta',
  content: `<font color='orange'>本次新增或变化的 ${Math.max(1, changedCount)} 个内容区块未通过飞书审核，已保留上一次成功内容；完整增量请在 AgentDock Web 查看。</font>`,
  text_size: 'notation',
  margin: '8px 0px 0px 0px'
});

export function patchRejectedCardDelta(previous: LarkCardElement[] = [], current: LarkCardElement[] = []): LarkCardElement[] {
  const baseline = previous.filter(element => element.element_id !== 'agentdock_rejected_delta');
  const same = (left: LarkCardElement, right: LarkCardElement) => JSON.stringify(left) === JSON.stringify(right);
  let prefix = 0;
  while (prefix < baseline.length && prefix < current.length && same(baseline[prefix]!, current[prefix]!)) prefix++;
  let suffix = 0;
  while (
    suffix < baseline.length - prefix
    && suffix < current.length - prefix
    && same(baseline[baseline.length - 1 - suffix]!, current[current.length - 1 - suffix]!)
  ) suffix++;
  const previousChangedEnd = baseline.length - suffix;
  const currentChangedCount = Math.max(1, current.length - prefix - suffix);
  return boundLarkCardElements([
    ...baseline.slice(0, prefix),
    ...baseline.slice(prefix, previousChangedEnd),
    rejectedDeltaElement(currentChangedCount),
    ...(suffix ? current.slice(current.length - suffix) : [])
  ]);
}

async function materializeLarkResources(messageId: string, prompt: string, resources: LarkMessageResource[], service: Pick<LarkCardService, 'downloadMessageResource'>) {
  if (!resources.length) return prompt;
  const directory = join(tmpdir(), 'agent-dock', 'lark-resources', messageId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  const notes: string[] = [];
  for (const resource of resources) {
    try {
      const downloaded = await service.downloadMessageResource(resource.messageId ?? messageId, resource.key, resource.type);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const path = join(directory, safeResourceName(resource, downloaded.contentType));
      await writeFile(path, downloaded.data, { mode: 0o600 });
      notes.push(`- ${resource.label}已下载到本地：${path}。请使用本地文件读取工具查看。`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      notes.push(`- ${resource.label}下载失败：${reason}。你无法读取该附件；请在回复中明确告知用户。${resourceFailureGuidance(error)}`);
    }
  }
  return `${prompt}\n\n[AgentDock 飞书附件处理结果]\n${notes.join('\n')}`.trim();
}

// 群消息统一回复触发消息；有 thread_id 的消息显式 reply_in_thread，避免卡片脱离提问人的话题。
// input 可携带 replyInThread / forceMainThread 覆盖默认的「按 thread_id 判断」逻辑，供 Agent 或正则规则指定回复方式。
async function sendTaskCard(
  service: Pick<LarkCardService, 'send' | 'reply'>,
  event: LarkMessageEvent,
  input: Omit<Parameters<LarkCardService['send']>[0], 'chatId'> & { replyInThread?: boolean; forceMainThread?: boolean; forceDirectSend?: boolean },
  log?: { warn: (...args: any[]) => void }
) {
  const { forceMainThread, forceDirectSend, ...cardInput } = input;
  const hasThread = Boolean(event.threadId?.trim());
  if (forceMainThread && (hasThread || forceDirectSend)) {
    return await service.send({ chatId: event.chatId, ...cardInput });
  }
  if ((event.chatType === 'group' || cardInput.replyInThread || hasThread) && typeof service.reply === 'function') {
    try {
      const replyContext = forceMainThread ? { messageId: event.messageId } : larkReplyContext(event);
      return await service.reply({ ...replyContext, ...cardInput });
    } catch (error) {
      // 回复触发消息失败（例如消息已被删除）时，回退为群内发送，保证卡片仍能送达。
      log?.warn({ error, messageId: event.messageId, chatId: event.chatId }, '回复卡片失败，回退为群内发送');
      return await service.send({ chatId: event.chatId, ...cardInput });
    }
  }
  return await service.send({ chatId: event.chatId, ...cardInput });
}

// 进程重启后的 reconciliation 可能无法更新原 running 卡片，只能补发终态卡片。
// 持久化真实 reply_message_id 和话题标记，让进程重启后的终态补发仍回到原话题。
// 旧 root_message_id 仅在确实是 om_* 消息 ID 时兼容；omt_* 不能传给回复接口。
async function sendPersistedTaskCard(
  service: Pick<LarkCardService, 'send' | 'reply'>,
  persisted: Pick<PersistedLarkCardTask, 'chat_id' | 'reply_message_id' | 'reply_in_thread' | 'root_message_id'>,
  input: Omit<Parameters<LarkCardService['send']>[0], 'chatId'>,
  log?: { warn: (...args: any[]) => void }
) {
  const replyMessageId = persisted.reply_message_id?.trim()
    || (persisted.root_message_id?.trim().startsWith('om_') ? persisted.root_message_id.trim() : undefined);
  if (replyMessageId && typeof service.reply === 'function') {
    try {
      return await service.reply({ messageId: replyMessageId, ...(persisted.reply_in_thread ? { replyInThread: true } : {}), ...input });
    } catch (error) {
      // The original message may have been deleted while AgentDock was down.
      // Keep reconciliation deliverable by falling back to a top-level card.
      log?.warn({ error, messageId: replyMessageId, chatId: persisted.chat_id }, '恢复卡片回复失败，回退为群内发送');
    }
  }
  return await service.send({ chatId: persisted.chat_id, ...input });
}

/**
 * 静默模式（quietReply）下的终态交付：不依赖 trace 卡片，把最终回复以文本消息
 * 由服务自动发送到会话。群聊优先回复触发消息（有 thread_id 则进话题）。
 */
async function sendQuietFinalReply(
  service: Pick<LarkCardService, 'sendText' | 'replyText'>,
  event: LarkMessageEvent,
  text: string,
  log?: { warn: (...args: any[]) => void },
  forceReplyInThread?: boolean,
  forceMainThread?: boolean,
  replyInThreadOverride?: boolean,
  forceDirectSend?: boolean
): Promise<LarkMessageResult | undefined> {
  const content = text.trim() || '（Agent 未返回最终输出）';
  const hasThread = Boolean(event.threadId?.trim());
  if (forceMainThread && (hasThread || forceDirectSend)) {
    return await service.sendText({ chatId: event.chatId, text: content });
  }
  const replyInThread = typeof replyInThreadOverride === 'boolean'
    ? replyInThreadOverride
    : forceMainThread
      ? false
      : Boolean(forceReplyInThread || hasThread);
  if ((event.chatType === 'group' || replyInThread || hasThread) && typeof service.replyText === 'function') {
    try {
      return await service.replyText({ messageId: event.messageId, text: content, ...(replyInThread ? { replyInThread: true } : {}) });
    } catch (error) {
      // 回复触发消息失败（例如消息已被删除）时回退为群内发送，保证最终回复仍能送达。
      log?.warn({ error, messageId: event.messageId, chatId: event.chatId }, '静默回复失败，回退为群内发送');
    }
  }
  return await service.sendText({ chatId: event.chatId, text: content });
}

/** 终态失败交付：静默模式下改为文本，否则发送失败卡片。返回 message_id（静默模式为空串）。 */
async function deliverTaskFailure(
  service: Pick<LarkCardService, 'send' | 'reply' | 'sendText' | 'replyText'>,
  event: LarkMessageEvent,
  config: Pick<StoredLarkConfig, 'quietReply'>,
  input: Omit<Parameters<LarkCardService['send']>[0], 'chatId'> & { replyInThread?: boolean; forceMainThread?: boolean; forceDirectSend?: boolean },
  log?: { warn: (...args: any[]) => void }
): Promise<{ messageId: string }> {
  if (config.quietReply) {
    // markdown 转纯文本：去掉 <> 包裹的 HTML 标签与 markdown 强调符号。
    const markdown = typeof input.markdown === 'string' ? input.markdown : '';
    const text = markdown
      .replace(/<[^>]+>/g, '')
      .replace(/\*\*/g, '')
      .replace(/`/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim() || '（AgentDock 处理失败）';
    await sendQuietFinalReply(service, event, text, log, input.replyInThread, input.forceMainThread, undefined, input.forceDirectSend);
    return { messageId: '' };
  }
  return await sendTaskCard(service, event, input, log);
}

function compactTrace(events: AgentEvent[]): TraceEntry[] {
  const result: TraceEntry[] = [];
  const tools = new Map<string, TraceEntry>();
  const permissions = new Map<string, TraceEntry>();
  let breakTextMerge = false;
  for (const event of events) {
    if (event.type === 'status') {
      if (isTurnStatusFailure(event)) breakTextMerge = true;
      continue;
    }
    if (event.type === 'task' || event.type === 'completed') continue;
    // 更早轮次起在后台的进程在本轮推的进度：不属于这一轮，也别让它按首次出现占位、把回答切成两段。
    if (isCarriedOverToolCall(event)) continue;
    let data = event.data && typeof event.data === 'object' ? event.data as Record<string, any> : { value: event.data };
    if (event.type === 'text' && data.role === 'user') continue;
    // Agent 自己的告警（技能描述被裁剪之类）与正文共用 assistant text 通道。卡片是给人看的
    // 最终回复，告警不属于回答内容，直接丢掉——Web 时间线把它单独列成告警行，那是给排障看的视图。
    if (event.type === 'text' && typeof data.text === 'string' && (isAgentWarningText(data.text) || isAgentStreamErrorText(data.text))) continue;
    if (event.type === 'text' && typeof data.text === 'string') data = { ...data, text: stripAgentStreamErrorSuffix(data.text) };
    if (event.type === 'text' && typeof data.text === 'string' && !data.text) continue;
    if (event.type === 'raw_terminal' && typeof data.text === 'string') {
      try {
        const raw = JSON.parse(data.text);
        if (raw && typeof raw === 'object' && raw.type === 'status') continue;
      } catch { /* Non-JSON terminal output remains a visible execution record. */ }
    }
    const previous = result.at(-1);
    const role = data.role ?? 'assistant';
    const canMergeWithPrevious = (event.type === 'text' || event.type === 'thinking')
      && previous?.type === event.type
      && (previous.data.role ?? 'assistant') === role
      && !(event.type === 'text' && breakTextMerge);
    if (canMergeWithPrevious) {
      previous.data.text = `${previous.data.text ?? ''}${data.text ?? ''}`;
      previous.data.startedAt = previous.data.startedAt ?? previous.timestamp;
      previous.data.completedAt = event.timestamp;
      previous.timestamp = event.timestamp;
      continue;
    }
    if (event.type === 'text' && typeof data.text === 'string' && !data.text.trim()) continue;
    breakTextMerge = false;
    if ((event.type === 'tool_call' || event.type === 'tool_result') && data.id) {
      const isTerminalTool = (type: string, status: unknown) =>
        /completed|failed|error|cancelled|canceled|rejected|aborted/.test(String(status ?? '').toLowerCase()) || type === 'tool_result';
      const existing = tools.get(String(data.id));
      if (!existing) {
        const terminal = isTerminalTool(event.type, data.status);
        const entry = { type: event.type, data: { ...data, startedAt: data.startedAt ?? event.timestamp, ...(terminal ? { completedAt: data.completedAt ?? event.timestamp } : {}) }, timestamp: event.timestamp };
        tools.set(String(data.id), entry);
        result.push(entry);
        continue;
      }
      const incomingName = String(data.name ?? '').trim();
      const existingName = String(existing.data.name ?? '').trim();
      const incomingGeneric = !incomingName || /^(?:tool|tool call)$/i.test(incomingName);
      const existingTerminal = isTerminalTool(existing.type, existing.data.status);
      const incomingTerminal = isTerminalTool(event.type, data.status);
      // 终态防回退：已完成的工具调用不得被迟到的 running/pending 或缺省 status 增量更新退回运行态。
      const keepExistingTerminal = existingTerminal && !incomingTerminal;
      const nextStatus = keepExistingTerminal
        ? (existing.data.status ?? (existing.type === 'tool_result' ? 'completed' : undefined))
        : (data.status ?? existing.data.status);
      const nextCompletedAt = keepExistingTerminal
        ? (existing.data.completedAt ?? existing.timestamp)
        : incomingTerminal
          ? (data.completedAt ?? event.timestamp)
          : existing.data.completedAt;
      existing.type = keepExistingTerminal ? 'tool_result' : (incomingTerminal ? 'tool_result' : event.type);
      existing.data = {
        ...existing.data,
        ...data,
        name: incomingGeneric ? existingName || incomingName || 'tool' : incomingName,
        input: data.input ?? existing.data.input,
        output: data.output ?? existing.data.output,
        startedAt: existing.data.startedAt ?? existing.timestamp,
        ...(nextStatus !== undefined ? { status: nextStatus } : {}),
        ...(nextCompletedAt !== undefined ? { completedAt: nextCompletedAt } : {})
      };
      existing.timestamp = keepExistingTerminal ? existing.timestamp : event.timestamp;
      continue;
    }
    if (event.type === 'text' || event.type === 'thinking') {
      result.push({ type: event.type, data: { ...data, startedAt: data.startedAt ?? event.timestamp }, timestamp: event.timestamp });
      continue;
    }
    if (event.type === 'permission_request' && data.id) {
      const permId = String(data.id);
      const existing = permissions.get(permId);
      if (existing) {
        existing.data = { ...existing.data, ...data };
        existing.timestamp = event.timestamp;
        continue;
      }
      const entry = { type: event.type, data: { ...data }, timestamp: event.timestamp };
      permissions.set(permId, entry);
      result.push(entry);
      continue;
    }
    result.push({ type: event.type, data: { ...data }, timestamp: event.timestamp });
  }
  return result;
}

export function eventsForRuntimeTask(events: AgentEvent[], taskId: string) {
  const taskRecord = (event: AgentEvent) => event.type === 'task' ? (event.data as any)?.task : undefined;
  // 优先用该任务的 user 提示事件定位轮次起点（与既有行为一致）；若任务在发出提示事件
  // 之前就已失败（模型不可用 / 启动失败等），退回用该任务自己的 task 事件锚定。
  // 绝不回退到整个会话：否则本轮卡片会把历史轮次的 trace 一起渲染进去。
  const promptIndex = events.findIndex(event => event.type === 'text' && (event.data as any)?.role === 'user' && (event.data as any)?.taskId === taskId);
  const anchor = promptIndex >= 0 ? promptIndex : events.findIndex(event => taskRecord(event)?.id === taskId);
  if (anchor < 0) return [];
  const endOffset = events.slice(anchor + 1).findIndex(event => {
    const task = taskRecord(event);
    return task?.id === taskId && terminalTaskStates.has(task.status);
  });
  return events.slice(anchor + 1, endOffset < 0 ? undefined : anchor + 1 + endOffset);
}

const fenced = (value: unknown) => {
  if (value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return `\n\n\`\`\`text\n${text.replaceAll('```', '``\\`')}\n\`\`\``;
};

const truncate = (value: unknown, limit: number) => {
  const text = (typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit).trimEnd()}\n…（内容过长，已截断）`;
};
const truncateInline = (value: string, limit = 64) => {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
};
const traceElapsed = (startedAt?: string, completedAt?: string) => {
  if (!startedAt) return '';
  const start = Date.parse(startedAt);
  const end = completedAt ? Date.parse(completedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
  const milliseconds = end - start;
  if (milliseconds < 1_000) return `${Math.max(1, Math.round(milliseconds))}ms`;
  const seconds = Math.round(milliseconds / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
};
const escapeCardInline = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const firstValue = (value: unknown, keys: string[]): string | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  for (const candidate of Object.values(record)) {
    const nested = firstValue(candidate, keys);
    if (nested) return nested;
  }
  return undefined;
};

type TraceToolKind = 'command' | 'read' | 'edit' | 'search' | 'web' | 'git' | 'test' | 'data' | 'agent' | 'tool';

const toolIcon = (kind: TraceToolKind) => ({
  command: 'command_outlined',
  read: 'file-link-text_outlined',
  edit: 'edit_outlined',
  search: 'search_outlined',
  web: 'web-card_outlined',
  git: 'code_outlined',
  test: 'doc-checklist_outlined',
  data: 'data-sheet_outlined',
  agent: 'robot_outlined',
  tool: 'setting_outlined'
}[kind]);

const larkSubagentInvokeNames = new Set([
  'invoke_subagent', 'agent', 'task', 'subagent', 'spawn_agent', 'spawn_subagent',
  'resume_agent', 'delegate_task', 'delegate_agent', 'call_subagent', 'run_subagent', 'create_subagent'
]);
const larkBoilerplatePrograms = new Set([
  'cd', 'pushd', 'popd', 'export', 'set', 'unset', 'umask', 'echo', 'printf', 'date', 'sleep', 'true', 'mkdir', 'pwd'
]);

const larkShellProgram = (rawCommand: string): { program: string; args: string[]; hasGroup: boolean; hasWriteRedirect: boolean } => {
  const withoutHeredoc = rawCommand.split('\n').reduce<{ lines: string[]; end?: string }>((acc, line) => {
    if (acc.end) {
      if (line.trim() === acc.end) acc.end = undefined;
      return acc;
    }
    const hd = line.match(/<<-?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z0-9_.-]+))/);
    if (hd && !line.includes('<<<')) {
      acc.lines.push(line.slice(0, hd.index));
      acc.end = hd[1] ?? hd[2] ?? hd[3];
    } else {
      acc.lines.push(line);
    }
    return acc;
  }, { lines: [] }).lines.join('\n');
  const statements = withoutHeredoc.split(/\s*(?:&&|\|\||;|\n)\s*/).map(s => s.trim()).filter(Boolean);
  const parsed = statements.map(statement => {
    const head = statement.split(/\s*(?<!\|)\|(?!\|)\s*/)[0]?.trim() ?? '';
    const hasWriteRedirect = /(?:^|\s)1?>>?\s*(?!\/dev\/null\b)\S/.test(head);
    const tokens = head.replace(/(?:2?>&[0-9]+|2>>?\s*\S+|&>>?\s*\S+|1?>>?\s*\S+)/g, ' ').trim().split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx++; continue; }
      const base = tok.replace(/^['"(]+|['"]+$/g, '').split('/').at(-1)?.toLowerCase() ?? '';
      if (base === 'env' || base === 'time' || base === 'nohup' || base === 'exec' || base === 'sudo') { idx++; continue; }
      break;
    }
    const rawProg = tokens[idx] ?? '';
    const program = rawProg.replace(/^['"(]+|['"]+$/g, '').split('/').at(-1)?.toLowerCase() ?? '';
    return { program, args: tokens.slice(idx + 1), hasWriteRedirect };
  }).filter(item => Boolean(item.program));
  const hasGroup = parsed.some(item =>
    !item.args.includes('-h') && !item.args.includes('--help') && (
      (item.program === 'agent-dock' && item.args[0] === 'group' && ['self', 'peers', 'messages', 'send', 'wait'].includes(item.args[1] ?? ''))
      || (item.program === 'group' && ['self', 'peers', 'messages', 'send', 'wait'].includes(item.args[0] ?? ''))
    )
  );
  const primary = parsed.find(item => !larkBoilerplatePrograms.has(item.program)) ?? parsed[0];
  return { program: primary?.program ?? '', args: primary?.args ?? [], hasGroup, hasWriteRedirect: primary?.hasWriteRedirect ?? false };
};

const LARK_TOOL_ACTION_EN: Record<string, string> = {
  'Agent 群协作': 'Agent Group Sync',
  '应用补丁': 'Apply Patch',
  '操作浏览器': 'Browser Action',
  '运行测试': 'Run Tests',
  'Git 操作': 'Git Operation',
  '查询数据': 'Query Data',
  '读取网页': 'Fetch Web Page',
  '查看目录': 'List Directory',
  '查找文件': 'Find Files',
  '搜索内容': 'Search Content',
  '读取文件': 'Read File',
  '执行命令': 'Run Command',
  '调用 MCP': 'Call MCP',
  '修改文件': 'Edit File',
  '写入文件': 'Write File',
  '删除文件': 'Delete File',
  '移动文件': 'Move File',
  '查看代码结构': 'Inspect Code Outline',
  '查看图片': 'View Image',
  '搜索网页': 'Search Web',
  '查看命令输出': 'Check Command Output',
  '向命令发送输入': 'Send Command Input',
  '生成图片': 'Generate Image',
  '定义子 Agent': 'Define Subagent',
  '管理子 Agent': 'Manage Subagents',
  '发送消息': 'Send Message',
  '多 Agent 协作': 'Multi-Agent Swarm',
  '运行工作流': 'Run Workflow',
  '调用子 Agent': 'Invoke Subagent',
  '发起提问': 'Ask Question',
  '更新待办': 'Update TODOs',
  '更新计划': 'Update Plan',
  '管理后台任务': 'Manage Background Task',
  '停止后台任务': 'Stop Background Task',
  '设置定时任务': 'Schedule Task',
  '加载技能': 'Load Skill',
  '压缩上下文': 'Compact Context'
};

const localizeLarkToolAction = (action: string, locale: Locale): string =>
  locale === 'en-US' ? (LARK_TOOL_ACTION_EN[action] ?? action) : action;

const toolPresentation = (entry: TraceEntry, locale: Locale = getActiveServerLocale()) => {
  const data = entry.data;
  const inputRecord = data.input && typeof data.input === 'object' && !Array.isArray(data.input) ? data.input as Record<string, unknown> : undefined;
  const name = String(data.name ?? data.title ?? (locale === 'en-US' ? 'Tool' : '工具')).trim();
  const stripped = name.replace(/^Run\s+([A-Za-z0-9_.:-]+)$/, '$1').replace(/^default_api:([A-Za-z0-9_.:-]+)$/, '$1');
  const toolKey = stripped.toLowerCase();
  const acpKind = typeof data.kind === 'string' ? data.kind.trim().toLowerCase() : undefined;
  const rawCommand = typeof data.input === 'string'
    ? data.input.trim()
    : firstValue(data.input, ['command', 'cmd', 'CommandLine']);
  const command = rawCommand ? rawCommand.replace(/\s+/g, ' ').trim() : undefined;
  const url = firstValue(data.input, ['url', 'Url', 'URL', 'href']);
  const path = firstValue(data.input, ['file_path', 'filePath', 'path', 'Path', 'TargetFile', 'AbsolutePath', 'DirectoryPath', 'cwd']);
  const query = firstValue(data.input, ['query', 'Query', 'pattern', 'Pattern', 'glob', 'Glob']);
  const description = firstValue(data.input, ['description', 'command_description', 'toolSummary']) ?? (typeof data.description === 'string' ? data.description.trim() : undefined);
  const isGeneric = /^(?:tool|tool call|unknown tool)$/i.test(name);
  let action = isGeneric ? '工具调用' : stripped;
  let kind: TraceToolKind = 'tool';
  let extractedDetail: string | undefined;

  const hasEditKeys = Boolean(inputRecord && ['Target', 'Replacement', 'TargetContent', 'ReplacementContent', 'old_string', 'new_string', 'oldText', 'newText', 'edits'].some(k => inputRecord[k] !== undefined));
  const hasPatchKeys = Boolean(inputRecord && ['patch', 'diff', 'unified_diff', 'unifiedDiff'].some(k => inputRecord[k] !== undefined));
  const hasWriteKeys = Boolean(inputRecord && ['Content', 'content', 'CodeContent', 'file_text', 'file_content', 'Overwrite', 'Append'].some(k => inputRecord[k] !== undefined));

  if (command && rawCommand) {
    const shell = larkShellProgram(rawCommand);
    let subArg: string | undefined;
    for (let i = 0; i < shell.args.length; i++) {
      const arg = shell.args[i]!;
      if (arg === '--') { subArg = shell.args[i + 1]?.toLowerCase(); break; }
      if (['--filter', '-F', '-C', '--dir', '-p', '--prefix'].includes(arg)) { i++; continue; }
      if (arg.startsWith('-')) continue;
      subArg = arg.toLowerCase();
      break;
    }
    if (shell.hasGroup) { action = 'Agent 群协作'; kind = 'agent'; }
    else if (['apply_patch', 'patch'].includes(shell.program)) { action = '应用补丁'; kind = 'edit'; }
    else if (['ego-browser', 'ego-lite', 'playwright', 'puppeteer'].includes(shell.program) || (['npx', 'pnpm', 'npm', 'yarn', 'bun'].includes(shell.program) && ['ego-browser', 'playwright', 'puppeteer'].includes(subArg ?? ''))) { action = '操作浏览器'; kind = 'web'; }
    else if (['vitest', 'jest', 'pytest', 'mocha', 'ava'].includes(shell.program) || (['npx', 'pnpm', 'npm', 'yarn', 'bun'].includes(shell.program) && ['test', 'vitest', 'jest', 'pytest'].includes(subArg ?? '')) || ((shell.program === 'go' || shell.program === 'cargo') && shell.args[0] === 'test')) { action = '运行测试'; kind = 'test'; }
    else if (shell.program === 'git') { action = 'Git 操作'; kind = 'git'; }
    else if (['sqlite', 'sqlite3', 'psql', 'mysql', 'mariadb', 'duckdb'].includes(shell.program)) { action = '查询数据'; kind = 'data'; }
    else if (['curl', 'wget', 'http', 'httpie'].includes(shell.program)) { action = '读取网页'; kind = 'web'; }
    else if (['ls', 'll', 'tree', 'exa', 'eza'].includes(shell.program)) { action = '查看目录'; kind = 'search'; }
    else if (['find', 'fd', 'fdfind'].includes(shell.program) || (shell.program === 'rg' && shell.args.includes('--files'))) { action = '查找文件'; kind = 'search'; }
    else if (['rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'ag', 'ack'].includes(shell.program)) { action = '搜索内容'; kind = 'search'; }
    else if (!shell.hasWriteRedirect && (['cat', 'head', 'tail', 'nl', 'bat', 'less', 'more'].includes(shell.program) || (shell.program === 'sed' && shell.args.some(a => /^-[a-zA-Z]*n/.test(a)) && !shell.args.some(a => /^-[a-zA-Z]*i/.test(a))))) { action = '读取文件'; kind = 'read'; }
    else { action = '执行命令'; kind = 'command'; }
  } else {
    const mcpMatch = stripped.match(/^mcp__([^_](?:.*?)?)__(.+)$/i) ?? stripped.match(/^mcp[.:]([^.:/\s]+)[.:](.+)$/i);
    const mcpServer = firstValue(data.input, ['server', 'mcp_server']) ?? mcpMatch?.[1];
    const mcpTool = firstValue(data.input, ['tool', 'mcp_tool']) ?? mcpMatch?.[2];
    const agyFile = name.match(/^File\s+(.+)$/);
    if (mcpServer && mcpTool) {
      extractedDetail = `${mcpServer} / ${mcpTool}`;
      if (/^(?:playwright|puppeteer|chrome[-_]?devtools|browser|ego[-_]?browser)/i.test(mcpServer) || /^(?:browser_|playwright_)/i.test(mcpTool)) { action = '操作浏览器'; kind = 'web'; }
      else { action = '调用 MCP'; kind = 'tool'; }
    } else if (/^(?:ego-browser|browser|browser_subagent|playwright|(?:browser|playwright)_[a-z0-9_]+)$/.test(toolKey)) {
      action = '操作浏览器'; kind = 'web';
    } else if (agyFile) {
      extractedDetail = agyFile[1]!.trim();
      if (hasEditKeys || acpKind === 'edit') { action = '修改文件'; kind = 'edit'; }
      else if (hasPatchKeys) { action = '应用补丁'; kind = 'edit'; }
      else if (hasWriteKeys) { action = '写入文件'; kind = 'edit'; }
      else if (acpKind === 'delete') { action = '删除文件'; kind = 'edit'; }
      else if (acpKind === 'move') { action = '移动文件'; kind = 'edit'; }
      else { action = '读取文件'; kind = 'read'; }
    } else if (['view_file_outline', 'view_code_item'].includes(toolKey)) { action = '查看代码结构'; kind = 'read'; }
    else if (['view_image', 'read_image'].includes(toolKey) || /^View\s+Image(?:\s+(.+))?$/i.test(name)) { action = '查看图片'; kind = 'read'; extractedDetail = name.match(/^View\s+Image\s+(.+)$/i)?.[1]; }
    else if (['read_file', 'read', 'view_file', 'open_file'].includes(toolKey) || /^Read(?:\s+File|\s+file\s+.+|\s+.+)$/i.test(name)) {
      action = '读取文件'; kind = 'read';
      extractedDetail = name.match(/^Read\s+file\s+['"]?(.+?)['"]?$/i)?.[1] ?? (name.match(/^Read\s+(?!File$)(.+)$/i)?.[1]);
    } else if (['apply_patch', 'patch'].includes(toolKey)) { action = '应用补丁'; kind = 'edit'; }
    else if (['write_file', 'write', 'write_to_file', 'create_file'].includes(toolKey) || /^Preparing file…$/i.test(name) || /^Write\s+.+$/i.test(name)) {
      action = '写入文件'; kind = 'edit'; extractedDetail = name.match(/^Write\s+(.+)$/i)?.[1];
    } else if (['edit_file', 'edit', 'multiedit', 'strreplace', 'replace_file_content', 'multi_replace_file_content', 'notebookedit'].includes(toolKey) || /^Editing files?$/i.test(name) || /^Edit\s+.+$/i.test(name)) {
      action = '修改文件'; kind = 'edit'; extractedDetail = name.match(/^Edit\s+(.+)$/i)?.[1];
    } else if (['delete_file', 'delete'].includes(toolKey) || acpKind === 'delete') { action = '删除文件'; kind = 'edit'; }
    else if (['move_file', 'rename_file'].includes(toolKey) || acpKind === 'move') { action = '移动文件'; kind = 'edit'; }
    else if (['list_dir', 'ls', 'list', 'list_directory'].includes(toolKey) || /^List\s+files(?:\s+in\s+.+)?$/i.test(name)) {
      action = '查看目录'; kind = 'search'; extractedDetail = name.match(/^List\s+files\s+in\s+['"]?(.+?)['"]?$/i)?.[1];
    } else if (['glob', 'find_by_name', 'file_search', 'glob_file_search', 'find'].includes(toolKey) || /^Find(?:\s+.+)?$/i.test(name)) {
      action = '查找文件'; kind = 'search';
    } else if (['grep', 'grep_search', 'search', 'search_content', 'codebase_search', 'semantic_search', 'ripgrep', 'rg'].includes(toolKey) || /^grep(?:\s+.+)?$/i.test(name) || /^Search\s+for\s+.+$/i.test(name)) {
      action = '搜索内容'; kind = 'search';
    } else if (['search_web', 'websearch', 'web_search', 'search_query'].includes(toolKey) || /^Web\s+search(?::\s*.+)?$/i.test(name) || /\son\s+Web$/i.test(name) || /^Search\s+"/.test(name)) {
      action = '搜索网页'; kind = 'web';
    } else if (['webfetch', 'web_fetch', 'read_url_content', 'fetch_url', 'open_url', 'fetch'].includes(toolKey) || /^Fetch(?:\s+.+)?$/i.test(name)) {
      action = '读取网页'; kind = 'web'; extractedDetail = name.match(/^Fetch\s+(.+)$/i)?.[1];
    } else if (['command_status', 'bash_output', 'bashoutput'].includes(toolKey)) { action = '查看命令输出'; kind = 'command'; }
    else if (['write_stdin', 'send_command_input'].includes(toolKey)) { action = '向命令发送输入'; kind = 'command'; }
    else if (['run_command', 'bash', 'shell', 'powershell', 'terminal', 'exec_command', 'run_terminal_cmd'].includes(toolKey)) { action = '执行命令'; kind = 'command'; }
    else if (['generate_image', 'image-generator', 'image_generator', 'edit_image'].includes(toolKey) || ['image-generator', 'image_generator'].includes((firstValue(data.input, ['TypeName', 'subagent_type']) ?? '').toLowerCase())) { action = '生成图片'; kind = 'tool'; }
    else if (/^group\s+(?:self|peers|messages|send|wait)\b/i.test(name)) { action = 'Agent 群协作'; kind = 'agent'; }
    else if (['define_subagent', 'register_subagent'].includes(toolKey)) { action = '定义子 Agent'; kind = 'agent'; }
    else if (['manage_subagents', 'listagents', 'list_agents', 'close_agent'].includes(toolKey)) { action = '管理子 Agent'; kind = 'agent'; }
    else if (['send_message', 'sendmessage'].includes(toolKey)) { action = '发送消息'; kind = 'agent'; }
    else if (toolKey === 'swarm') { action = '多 Agent 协作'; kind = 'agent'; }
    else if (['run_workflow', 'execute_workflow'].includes(toolKey)) { action = '运行工作流'; kind = 'agent'; }
    else if (
      larkSubagentInvokeNames.has(toolKey)
      || /^Task\s+\((?:low|medium|high|max)\s+effort\)$/i.test(name)
      || acpKind === 'subagent'
      || Boolean(inputRecord && (typeof inputRecord.subagent_type === 'string' || typeof inputRecord.agent_type === 'string' || (typeof inputRecord.TypeName === 'string' && typeof inputRecord.Role === 'string' && typeof inputRecord.Prompt === 'string')))
    ) {
      action = '调用子 Agent'; kind = 'agent';
      extractedDetail = firstValue(data.input, ['Role', 'role', 'description', 'subagent_type', 'TypeName']);
    } else if (['ask_question', 'askuserquestion', 'askquestion', 'question'].includes(toolKey) || /^Asking for your input$/i.test(name) || Array.isArray(inputRecord?.questions)) { action = '发起提问'; kind = 'tool'; }
    else if (['todowrite', 'todo_write', 'todoread'].includes(toolKey) || /^Update TODOs/i.test(name) || Array.isArray(inputRecord?.todos)) { action = '更新待办'; kind = 'tool'; }
    else if (['update_plan', 'plan', 'taskcreate', 'taskupdate', 'tasklist', 'taskget'].includes(toolKey) || /^(?:Create|Update|List|Get)\s+tasks?/i.test(name)) { action = '更新计划'; kind = 'tool'; }
    else if (['manage_task', 'monitor'].includes(toolKey)) { action = '管理后台任务'; kind = 'tool'; }
    else if (['taskstop', 'stop_task'].includes(toolKey)) { action = '停止后台任务'; kind = 'tool'; }
    else if (['schedule', 'cron', 'set_timer'].includes(toolKey)) { action = '设置定时任务'; kind = 'tool'; }
    else if (['skill', 'load_skill'].includes(toolKey) || /^Load skill/i.test(name)) { action = '加载技能'; kind = 'tool'; extractedDetail = firstValue(data.input, ['skill']) ?? name.match(/^Load skill:\s*(.+)$/i)?.[1]; }
    else if (['compact', 'compact_conversation'].includes(toolKey) || /^Compact conversation$/i.test(name)) { action = '压缩上下文'; kind = 'tool'; }
    else if (isGeneric && hasEditKeys) { action = '修改文件'; kind = 'edit'; }
    else if (isGeneric && hasWriteKeys) { action = '写入文件'; kind = 'edit'; }
    else if (isGeneric && path) { action = '读取文件'; kind = 'read'; }
    else if (isGeneric && url) { action = '读取网页'; kind = 'web'; }
    else if (acpKind === 'read') { action = '读取文件'; kind = 'read'; }
    else if (acpKind === 'edit') { action = '修改文件'; kind = 'edit'; }
    else if (acpKind === 'search') { action = '搜索内容'; kind = 'search'; }
    else if (acpKind === 'fetch') { action = '读取网页'; kind = 'web'; }
    else if (acpKind === 'execute') { action = '执行命令'; kind = 'command'; }
  }

  const localizedAction = localizeLarkToolAction(action, locale);
  const fullDetail = command ?? extractedDetail ?? url ?? path ?? query ?? (isGeneric ? '' : name);
  const detail = truncateInline(fullDetail === action || fullDetail === localizedAction ? '' : fullDetail);
  const status = String(data.status ?? (entry.type === 'tool_result' ? 'completed' : 'running')).toLowerCase();
  const failed = /fail|error|reject|cancel/.test(status);
  const running = /running|pending|started|in_progress/.test(status);
  const statusKind: 'failed' | 'running' | 'completed' = failed ? 'failed' : running ? 'running' : 'completed';
  return {
    kind,
    action: localizedAction,
    description,
    detail,
    statusKind,
    statusLabel: failed ? tShared(locale, 'lark.card.status.failed') : running ? tShared(locale, 'lark.card.status.running') : tShared(locale, 'lark.card.status.completed'),
    statusColor: failed ? 'yellow' : running ? 'orange' : 'green',
    indicatorColor: failed ? 'trace_failure' : running ? 'trace_running' : 'trace_success',
    elapsed: traceElapsed(data.startedAt ?? entry.timestamp, running ? undefined : data.completedAt ?? entry.timestamp),
    fullDetail,
    input: truncate(data.input, 250),
    output: truncate(data.output, 450)
  };
};

// 工具未返回结果的判定收敛到 shared（见 packages/shared/src/turn-outcome.ts）。
// 原实现按 statusLabel === '执行中' 判，等价于只看状态字面量，缺了 ACP 乱序更新的保护：
// 同一个 toolCallId 迟到的 running 快照会把已经跑完的轮次判成失败。
// 现在只认「卡在最终回复之后」的那些调用：最终回复之前没收口的，说明 Agent 已经越过它继续
// 作答并给出了回答，据此判失败会和 runtime 的结论打架（卡片说失败、控制台说完成）。
const hasUnresolvedToolCalls = (events: AgentEvent[]) => unresolvedToolCallsAfterAnswer(compactTrace(events)).length > 0;

const toolPanel = (entry: TraceEntry, index: string | number, locale: Locale = getActiveServerLocale()): LarkCardElement => {
  const tool = toolPresentation(entry, locale);
  const description = escapeCardInline(truncateInline(tool.description || tool.action, 72));
  const detail = escapeCardInline(tool.detail || '');
  const detailSuffix = detail && detail !== description ? `　<font color='grey'>${detail}</font>` : '';
  const elapsedSuffix = tool.elapsed ? `　<font color='grey'>${tool.elapsed}</font>` : '';
  const stateLamp = `<font color='${tool.indicatorColor}'>●</font>　`;
  const sections = [
    tool.fullDetail && tool.fullDetail !== tool.detail && !tool.input ? `**${tShared(locale, 'lark.card.tool.fullContent')}**\n\n\`\`\`text\n${tool.fullDetail.replaceAll('```', '``\\`')}\n\`\`\`` : '',
    tool.input ? `**${tShared(locale, 'lark.card.tool.input')}**\n\n\`\`\`text\n${tool.input.replaceAll('```', '``\\`')}\n\`\`\`` : '',
    tool.output ? `**${tShared(locale, 'lark.card.tool.output')}**\n\n\`\`\`text\n${tool.output.replaceAll('```', '``\\`')}\n\`\`\`` : ''
  ].filter(Boolean);
  return {
    tag: 'collapsible_panel', element_id: `trace_tool_${index}`, expanded: false,
    direction: 'vertical', vertical_spacing: '4px', padding: '4px 0px 0px 0px', margin: '0px 0px 0px 20px',
    header: {
      title: { tag: 'markdown', content: `${stateLamp}${description}${detailSuffix}${elapsedSuffix}`, text_size: 'notation', icon: { tag: 'standard_icon', token: toolIcon(tool.kind), color: 'grey' } },
      vertical_align: 'center', icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '12px 12px' },
      icon_position: 'right', icon_expanded_angle: -180
    },
    elements: sections.length
      ? sections.map(content => ({ tag: 'markdown', content, text_size: 'notation', margin: '0px' }))
      : [{ tag: 'markdown', content: `<font color='grey'>${tShared(locale, 'lark.card.tool.empty')}</font>`, text_size: 'notation', margin: '0px' }]
  };
};

const traceGroups = (entries: TraceEntry[]): TraceGroup[] => {
  const groups: TraceGroup[] = [];
  let narratives: TraceEntry[] = [];
  let actions: TraceEntry[] = [];
  const flush = () => {
    if (narratives.length || actions.length) groups.push({ narratives, actions });
    narratives = [];
    actions = [];
  };
  for (const entry of entries) {
    if (entry.type === 'thinking' || entry.type === 'text') {
      if (actions.length) flush();
      narratives.push(entry);
      continue;
    }
    actions.push(entry);
  }
  flush();
  return groups;
};

const groupDescription = (group: TraceGroup, locale: Locale = getActiveServerLocale()) => {
  const narrative = [...group.narratives].reverse().find(entry => entry.type === 'text') ?? group.narratives.at(-1);
  const assistantNarrative = [...group.narratives].reverse().find(entry => entry.type === 'text');
  const narrativeText = String(assistantNarrative?.data.text ?? '').trim();
  if (narrativeText) return narrativeText;
  const tool = group.actions.find(entry => entry.type === 'tool_call' || entry.type === 'tool_result');
  if (tool) {
    const presentation = toolPresentation(tool, locale);
    return presentation.description || presentation.fullDetail || presentation.action;
  }
  return narrative ? tShared(locale, 'lark.card.thinkingTitle') : tShared(locale, 'lark.card.executionTitle');
};

function larkHerderBlockedResolvedText(
  summary: ReturnType<typeof summarizeHerderBlockedPrompt>,
  status: string,
  resolvedVia: string | undefined,
  locale: Locale
): string {
  const isApproved = status === 'approved';
  const viaTerminal = resolvedVia === 'terminal' || summary.tier === 'terminal';
  if (isApproved) {
    if (viaTerminal) return tShared(locale, 'lark.card.herderBlocked.resolved.terminal');
    if (summary.kind === 'trust_folder') return tShared(locale, 'lark.card.herderBlocked.resolved.trust_folder');
    if (summary.kind === 'cli_update') return tShared(locale, 'lark.card.herderBlocked.resolved.cli_update');
    return tShared(locale, 'lark.card.herderBlocked.resolved.confirm');
  }
  if (summary.kind === 'trust_folder') return tShared(locale, 'lark.card.herderBlocked.rejected.trust_folder');
  if (summary.kind === 'cli_update') return tShared(locale, 'lark.card.herderBlocked.rejected.cli_update');
  if (summary.kind === 'confirm') return tShared(locale, 'lark.card.herderBlocked.rejected.confirm');
  return tShared(locale, 'lark.card.herderBlocked.rejected.terminal');
}

function formatLarkHerderBlockedMarkdown(
  data: Record<string, unknown>,
  locale: Locale,
  forCard: boolean,
  options?: { interactiveActions?: boolean }
): string {
  const status = String(data.status ?? 'pending');
  const isPending = status === 'pending';
  const isResolved = status === 'approved';
  const isCancelled = status === 'rejected';
  const summary = summarizeHerderBlockedPrompt({
    title: typeof data.title === 'string' ? data.title : undefined,
    preview: typeof data.preview === 'string' ? data.preview : undefined,
    maxPreviewLines: 4
  });
  const statusLabel = isPending
    ? tShared(locale, 'lark.card.herderBlocked.status.pending')
    : isResolved
      ? tShared(locale, 'lark.card.herderBlocked.status.resolved')
      : isCancelled
        ? tShared(locale, 'lark.card.herderBlocked.status.cancelled')
        : status;

  if (!isPending) {
    const resolvedVia = typeof data.resolvedVia === 'string' ? data.resolvedVia : undefined;
    const compactText = larkHerderBlockedResolvedText(summary, status, resolvedVia, locale);
    const tagColor = isResolved ? 'green' : 'neutral';
    return forCard
      ? `${isResolved ? '✓' : '×'} **${compactText}**　<text_tag color='${tagColor}'>${statusLabel}</text_tag>`
      : `${isResolved ? '✓' : '×'} **${compactText}** · ${statusLabel}`;
  }

  const heading = tShared(locale, `lark.card.herderBlocked.title.${summary.kind}`);
  const headerLine = forCard
    ? `**${heading}**　<text_tag color='orange'>${statusLabel}</text_tag>`
    : `**${heading}** · ${statusLabel}`;
  const sep = locale === 'en-US' ? ': ' : '：';
  const parts: string[] = [headerLine];

  if (summary.tier === 'semantic') {
    if (summary.kind === 'trust_folder' && summary.folderPath) {
      parts.push(`${tShared(locale, 'lark.card.herderBlocked.detail.folder')}${sep}\`${summary.folderPath}\``);
    } else if (summary.kind === 'cli_update' && summary.versionHint) {
      parts.push(`${tShared(locale, 'lark.card.herderBlocked.detail.version')}${sep}\`${summary.versionHint}\``);
    } else if (summary.kind === 'confirm' && summary.confirmDetail) {
      parts.push(truncate(summary.confirmDetail, 240));
    }
    parts.push(`*${tShared(locale, options?.interactiveActions ? 'lark.card.herderBlocked.guide.semantic' : 'lark.card.herderBlocked.guide.semanticReadOnly')}*`);
  } else {
    if (summary.specificTitle) parts.push(truncate(summary.specificTitle, 240));
    if (summary.previewLines.length) parts.push(`\`\`\`\n${summary.previewLines.join('\n')}\n\`\`\``);
    parts.push(`*${tShared(locale, 'lark.card.herderBlocked.guide.terminal')}*`);
  }
  return parts.join('\n\n');
}

function buildLarkHerderBlockedActionRow(
  data: Record<string, unknown>,
  taskId: string,
  locale: Locale
): LarkCardElement | undefined {
  if (String(data.status ?? 'pending') !== 'pending') return undefined;
  const permissionId = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : undefined;
  if (!permissionId) return undefined;
  const summary = summarizeHerderBlockedPrompt({
    title: typeof data.title === 'string' ? data.title : undefined,
    preview: typeof data.preview === 'string' ? data.preview : undefined
  });
  if (summary.tier !== 'semantic') return undefined;

  const buttons: Array<{ action: string; label: string; style: 'primary' | 'default'; elementId: string }> =
    summary.kind === 'trust_folder'
      ? [
          { action: 'herder_permission_approve', label: tShared(locale, 'lark.card.herderBlocked.action.trust'), style: 'primary', elementId: 'herder_perm_approve' },
          { action: 'herder_permission_decline', label: tShared(locale, 'lark.card.herderBlocked.action.decline'), style: 'default', elementId: 'herder_perm_decline' }
        ]
      : summary.kind === 'cli_update'
        ? [
            { action: 'herder_permission_approve', label: tShared(locale, 'lark.card.herderBlocked.action.skipUpdate'), style: 'primary', elementId: 'herder_perm_approve' }
          ]
        : [
            { action: 'herder_permission_approve', label: tShared(locale, 'lark.card.herderBlocked.action.allow'), style: 'primary', elementId: 'herder_perm_approve' },
            { action: 'herder_permission_decline', label: tShared(locale, 'lark.card.herderBlocked.action.cancel'), style: 'default', elementId: 'herder_perm_decline' }
          ];

  return {
    tag: 'column_set',
    element_id: 'herder_blocked_actions',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    margin: '6px 0px 0px 0px',
    columns: buttons.map(btn => ({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [{
        tag: 'button',
        element_id: btn.elementId,
        text: { tag: 'plain_text', content: btn.label },
        type: btn.style,
        size: 'small',
        behaviors: [{
          type: 'callback',
          value: { action: btn.action, task_id: taskId, permission_id: permissionId }
        }]
      }]
    }))
  };
}

const groupPanel = (
  group: TraceGroup,
  index: number,
  terminal = false,
  locale: Locale = getActiveServerLocale(),
  options: { isLastGroup?: boolean; nextTimestamp?: string } = {}
): LarkCardElement => {
  const visibleActions = group.actions;
  const tools = visibleActions.filter(entry => entry.type === 'tool_call' || entry.type === 'tool_result');
  const statuses = tools.map(entry => toolPresentation(entry, locale));
  const failedCount = statuses.filter(item => item.statusKind === 'failed').length;
  const succeededCount = statuses.filter(item => item.statusKind === 'completed').length;
  const hasRunningTool = statuses.some(item => item.statusKind === 'running');
  const hasErrorEvent = visibleActions.some(entry => entry.type === 'error');
  const isLastGroup = options.isLastGroup !== false;
  const groupRunning = !hasErrorEvent && failedCount === 0 && (hasRunningTool || (!tools.length && !terminal && isLastGroup));
  const status = hasErrorEvent || (failedCount > 0 && succeededCount > 0)
    ? { label: tShared(locale, 'lark.card.status.partialFailed'), color: 'trace_failure' }
    : failedCount > 0 ? { label: tShared(locale, 'lark.card.status.failed'), color: 'trace_failure' }
    : groupRunning ? { label: tShared(locale, 'lark.card.status.running'), color: 'trace_running' }
      : { label: tShared(locale, 'lark.card.status.completed'), color: 'green' };
  const thinkingEntries = group.narratives.filter(entry => entry.type === 'thinking' && String(entry.data.text ?? '').trim());
  const actionElements = visibleActions.flatMap((entry, actionIndex): LarkCardElement[] => {
    if (entry.type === 'tool_call' || entry.type === 'tool_result') return [toolPanel(entry, `${index}_${actionIndex}`, locale)];
    if (entry.type === 'permission_request') {
      if (entry.data.source === 'herder_blocked') {
        return [{ tag: 'markdown', content: formatLarkHerderBlockedMarkdown(entry.data, locale, true), text_size: 'x-small', margin: '0px' }];
      }
      return [{ tag: 'markdown', content: `**${tShared(locale, 'lark.card.permission.title')}**　<text_tag color='orange'>${entry.data.status ?? tShared(locale, 'lark.card.permission.pending')}</text_tag>\n\n${truncate(entry.data.title, 800)}`, text_size: 'x-small', margin: '0px' }];
    }
    if (entry.type === 'error') return [{ tag: 'markdown', content: `<text_tag color='yellow'>${tShared(locale, 'lark.card.error.tag')}</text_tag>\n\n${truncate(entry.data.message ?? tShared(locale, 'lark.card.error.fallback'), 1_500)}`, text_size: 'x-small', margin: '0px' }];
    if (entry.type === 'raw_terminal') return [toolPanel({ ...entry, type: 'tool_result', data: { ...entry.data, name: 'terminal', output: entry.data.text, status: 'completed' } }, `${index}_${actionIndex}`, locale)];
    return [];
  });
  const preview = escapeCardInline(truncateInline(groupDescription(group, locale), 92));
  const first = group.narratives[0] ?? group.actions[0];
  const last = group.actions.at(-1) ?? group.narratives.at(-1);
  const startTimestamp = first?.data.startedAt ?? first?.timestamp;
  const rawEndTimestamp = last?.data.completedAt ?? last?.timestamp;
  // 纯思考阶段（单块或已合并块）在完成后优先参考下一阶段/最终回复时间戳计算真实思考时长，
  // 进行中的最后一个阶段传 undefined 让耗时随心跳实时增长，避免永远卡在 1ms。
  const endTimestamp = groupRunning
    ? undefined
    : (!tools.length && options.nextTimestamp && (!rawEndTimestamp || Date.parse(options.nextTimestamp) > Date.parse(rawEndTimestamp))
        ? options.nextTimestamp
        : rawEndTimestamp);
  const elapsed = traceElapsed(startTimestamp, endTimestamp);
  const elapsedSuffix = elapsed ? `　<font color='grey'>${elapsed}</font>` : '';
  const stateSuffix = `　<font color='${status.color}'>● ${status.label}</font>`;
  const countParts = [thinkingEntries.length ? tShared(locale, 'lark.card.count.thinking', { count: thinkingEntries.length }) : '', tools.length ? tShared(locale, 'lark.card.count.tools', { count: tools.length }) : ''].filter(Boolean);
  const summaryElements: LarkCardElement[] = countParts.length ? [{
    tag: 'div', width: 'auto', margin: '0px 0px 2px 0px',
    text: { tag: 'plain_text', content: countParts.join(' · '), text_size: 'notation', text_color: 'grey' },
    icon: { tag: 'standard_icon', token: 'setting_outlined', color: 'grey' }
  }] : [];
  const thinkingElements: LarkCardElement[] = thinkingEntries.map(entry => ({
    tag: 'markdown',
    content: formatLarkFontLines(truncate(entry.data.text, 500), 'grey', {
      prefix: `**${tShared(locale, 'lark.card.thinkingTitle')}**　`
    }),
    text_size: 'notation',
    margin: '0px 0px 2px 20px',
    icon: { tag: 'standard_icon', token: 'mindnote_outlined', color: 'grey' }
  }));
  return {
    tag: 'collapsible_panel', element_id: `trace_group_${index}`, expanded: false,
    direction: 'vertical', vertical_spacing: '2px', padding: '2px 0px 0px 0px', margin: '0px',
    header: {
      title: { tag: 'markdown', content: `${preview}${elapsedSuffix}${stateSuffix}`, text_size: 'notation' },
      vertical_align: 'center', icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '14px 14px' },
      icon_position: 'right', icon_expanded_angle: -180
    },
    elements: [...summaryElements, ...thinkingElements, ...actionElements]
  };
};

/** 在已 compact 的条目中定位最终回复条目：最后一次活动之后的最后一条 assistant 文本；
 *  严格规则取不到、但本轮确有正文时退化为末条文本（Agent 答完又做了收尾动作的轮次）。 */
const findFinalMessageEntry = (entries: TraceEntry[]): TraceEntry | undefined => pickFinalAssistantEntry(entries);

/** 提取轮次原始未截断最终回复文本（用于完整解析末尾 AskUserQuestion XML）。 */
const extractRawFinalText = (events: AgentEvent[]): string => {
  if (findUnrecoveredStatusFailure(events)) return '';
  const finalMessage = findFinalMessageEntry(compactTrace(events));
  return typeof finalMessage?.data?.text === 'string' ? finalMessage.data.text : '';
};

/** 提取轮次最终回复文本（直接 compact 事件并定位）。 */
const extractFinalText = (events: AgentEvent[]): string => {
  if (findUnrecoveredStatusFailure(events)) return '';
  const finalMessage = findFinalMessageEntry(compactTrace(events));
  return finalMessage ? truncate(finalMessage.data.text, 6_000) : '';
};

export function formatLarkCardTaskName(
  prompt: string,
  regexTrigger?: { ruleName: string; messagePreview: string }
): string {
  if (regexTrigger) {
    return `[${regexTrigger.ruleName}] ${regexTrigger.messagePreview}`.replace(/\s+/g, ' ').trim().slice(0, 80);
  }
  const currentMarker = '==== 当前消息 ====';
  const markerIdx = prompt.lastIndexOf(currentMarker);
  const candidate = markerIdx >= 0
    ? prompt.slice(markerIdx + currentMarker.length).trim()
    : prompt.trim();
  return (candidate || prompt).replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function isDaemonRestartInterruptedEvents(
  events: readonly AgentEvent[],
  session?: Pick<Session, 'state' | 'interruptIntent'>
): boolean {
  if (session?.interruptIntent === 'daemon_restart') return true;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : undefined;
    if (event.type === 'status' && data?.interruptIntent === 'daemon_restart') return true;
    if (event.type === 'error' && typeof data?.message === 'string' && data.message.includes('守护进程重启')) return true;
  }
  return false;
}

/**
 * 仅在指定 taskId 所属轮次（包含紧随其终态 task 事件之后、下一轮开始之前的 status/error 事件）内，
 * 判定该轮是否因 daemon 重启而中断，避免跨轮次误判。
 */
export function isTaskInterruptedByDaemonRestart(
  sessionEvents: readonly AgentEvent[],
  taskId: string,
  session?: Pick<Session, 'state' | 'interruptIntent'>
): boolean {
  const taskRecord = (event: AgentEvent) => event.type === 'task' ? (event.data as any)?.task : undefined;
  const promptIndex = sessionEvents.findIndex(event => event.type === 'text' && (event.data as any)?.role === 'user' && (event.data as any)?.taskId === taskId);
  const anchor = promptIndex >= 0 ? promptIndex : sessionEvents.findIndex(event => taskRecord(event)?.id === taskId);
  if (anchor < 0) return session?.interruptIntent === 'daemon_restart';
  let end = sessionEvents.length;
  for (let i = anchor + 1; i < sessionEvents.length; i++) {
    const ev = sessionEvents[i]!;
    if (ev.type === 'text' && (ev.data as any)?.role === 'user' && (ev.data as any)?.taskId && (ev.data as any).taskId !== taskId) {
      end = i;
      break;
    }
    const rec = taskRecord(ev);
    if (rec?.id && rec.id !== taskId) {
      end = i;
      break;
    }
  }
  const turnSlice = sessionEvents.slice(anchor, end);
  if (turnSlice.some(ev => ev.type === 'status' && (ev.data as any)?.interruptIntent === 'user')) return false;
  if (isDaemonRestartInterruptedEvents(turnSlice)) return true;
  return end === sessionEvents.length && session?.interruptIntent === 'daemon_restart';
}

export function renderLarkCardElements(
  events: AgentEvent[],
  config: Pick<StoredLarkConfig, 'traceLimit'>,
  completed = false,
  compensation = false,
  options?: {
    askUserQuestionXmlEnabled?: boolean;
    outputPluginRegistry?: OutputPluginRegistry;
    enabledOutputPluginIds?: ReadonlySet<string>;
    larkPluginAdapters?: LarkOutputPluginAdapterRegistry;
    locale?: Locale;
    interruptedByRestart?: boolean;
    taskId?: string;
    canResolveHerderPermission?: boolean;
  }
): LarkCardElement[] {
  const locale = options?.locale ?? getActiveServerLocale();
  const pluginRegistry = options?.outputPluginRegistry ?? defaultOutputPluginRegistry;
  const pluginAdapters = options?.larkPluginAdapters ?? defaultLarkOutputPluginAdapterRegistry;
  const enabledPluginIds = options?.enabledOutputPluginIds
    ?? (options?.askUserQuestionXmlEnabled === false
      ? new Set<string>()
      : new Set<string>([BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]));
  const hasEnabledPlugins = enabledPluginIds.size > 0;
  const entries = compactTrace(events);
  // final 文本仅用于 completed 终态卡片；运行中/其他状态或存在未恢复状态失败时不提升 final_output。
  const finalMessage = completed && !findUnrecoveredStatusFailure(events) ? findFinalMessageEntry(entries) : undefined;
  let finalText = '';
  if (finalMessage) {
    const rawText = String(finalMessage.data.text ?? '');
    const extracted = hasEnabledPlugins ? pluginRegistry.parseTrailingOutput(rawText, enabledPluginIds) : null;
    if (extracted) {
      const plugin = pluginRegistry.get(extracted.pluginId);
      const adapter = plugin ? pluginAdapters.resolve(plugin) : undefined;
      const hintMd = adapter?.getTrailingHintMarkdown?.(locale)
        ?? adapter?.trailingHintMarkdown
        ?? `<font color='grey'>${tShared(locale, 'lark.ask.trailingHint')}</font>`;
      finalText = extracted.proseText
        ? `${safeTruncateLarkMarkdown(degradeMarkdownForLark(extracted.proseText, locale), 5_800, '\n…（内容过长，已截断）')}\n\n${hintMd}`
        : plugin?.capabilities.interactive === false
          ? tShared(locale, 'lark.declarative.trailingInfoFallback', { name: plugin.name })
          : tShared(locale, 'lark.ask.trailingFallback');
    } else {
      finalText = safeTruncateLarkMarkdown(degradeMarkdownForLark(rawText, locale), 6_000, '\n…（内容过长，已截断）');
    }
  }
  let activityEntries = finalMessage ? entries.filter(entry => entry !== finalMessage) : entries;
  if (!completed && hasEnabledPlugins && activityEntries.length) {
    // 流式阶段若最后一条正文正在输出任一已启用插件的 XML 标签，屏蔽裸 XML 源码。
    let lastTextIdx = -1;
    for (let i = activityEntries.length - 1; i >= 0; i--) {
      if (activityEntries[i]!.type === 'text') { lastTextIdx = i; break; }
    }
    if (lastTextIdx >= 0) {
      const target = activityEntries[lastTextIdx]!;
      const raw = String(target.data.text ?? '');
      const split = pluginRegistry.splitStreamingOutput(raw, true, enabledPluginIds);
      if (split.kind !== 'none') {
        const plugin = pluginRegistry.get(split.pluginId);
        const adapter = plugin ? pluginAdapters.resolve(plugin) : undefined;
        const placeholder = adapter?.getStreamingPlaceholderText?.(locale)
          ?? adapter?.streamingPlaceholderText
          ?? tShared(locale, 'lark.ask.streamingPlaceholder');
        const sanitized = split.proseText
          ? `${split.proseText}\n\n${placeholder}`
          : placeholder;
        activityEntries = activityEntries.map((entry, idx) => idx === lastTextIdx
          ? { ...entry, data: { ...entry.data, text: sanitized } }
          : entry);
      }
    }
  }
  // 运行中若有待处理的 herder_blocked，将其提升到卡片顶层（不藏在折叠 trace 里），
  // Tier A 同时挂载语义操作按钮，让用户在飞书内直接放行。
  let activePendingHerderBlocked: TraceEntry | undefined;
  if (!completed) {
    for (let i = activityEntries.length - 1; i >= 0; i -= 1) {
      const candidate = activityEntries[i]!;
      if (
        candidate.type === 'permission_request'
        && candidate.data.source === 'herder_blocked'
        && String(candidate.data.status ?? 'pending') === 'pending'
      ) {
        activePendingHerderBlocked = candidate;
        break;
      }
    }
    if (activePendingHerderBlocked) {
      activityEntries = activityEntries.filter(entry => entry !== activePendingHerderBlocked);
    }
  }
  // 先全量分组，再按 group 数量裁剪。
  // 若在 entry 级别切片，滑动窗口可能切断 group 边界，导致 group 数量随新事件到来而跳变。
  // 按 group 级别裁剪后，group 数量单调递增，超过 traceLimit 时才丢弃最旧的 group，计数稳定。
  const allGroups = traceGroups(activityEntries);
  const groups = config.traceLimit && allGroups.length > config.traceLimit
    ? allGroups.slice(-config.traceLimit)
    : allGroups;
  const elements: LarkCardElement[] = [];

  if (compensation) {
    elements.push({ tag: 'markdown', content: `<font color='orange'>${tShared(locale, 'lark.card.compensation')}</font>`, text_size: 'notation', margin: '0px 0px 8px 0px' });
  }
  if (options?.interruptedByRestart) {
    elements.push({
      tag: 'markdown',
      element_id: 'agentdock_restart_interrupted',
      content: `<font color='orange'>${tShared(locale, 'lark.card.interruptedByRestart')}</font>`,
      text_size: 'notation',
      margin: '0px 0px 8px 0px'
    });
  }
  if (activePendingHerderBlocked) {
    const actionRow = options?.taskId && options?.canResolveHerderPermission
      ? buildLarkHerderBlockedActionRow(activePendingHerderBlocked.data, options.taskId, locale)
      : undefined;
    elements.push({
      tag: 'markdown',
      element_id: 'herder_blocked_notice',
      content: formatLarkHerderBlockedMarkdown(activePendingHerderBlocked.data, locale, true, {
        interactiveActions: Boolean(actionRow)
      }),
      text_size: 'normal_v2',
      margin: '4px 0px 0px 0px'
    });
    if (actionRow) elements.push(actionRow);
  }
  if (finalText) {
    elements.push({ tag: 'markdown', element_id: 'final_output', content: completed ? finalText : `**${tShared(locale, 'lark.card.currentProgress')}**\n\n${finalText}`, text_align: 'left', text_size: 'normal_v2', margin: '0px' });
  } else if (completed) {
    elements.push({ tag: 'markdown', content: `<font color='orange'>${tShared(locale, 'lark.card.noFinalOutput')}</font>`, text_size: 'notation', margin: '0px' });
  }
  const unmanagedBackgroundNotice = completed ? extractUnmanagedBackgroundNotice(events) : undefined;
  if (unmanagedBackgroundNotice && !finalText.includes('AgentDock 后台任务提醒')) {
    elements.push({
      tag: 'markdown',
      element_id: 'acpx_unmanaged_background_notice',
      content: `<font color='orange'>${unmanagedBackgroundNotice.replace(/^>\s*/, '')}</font>`,
      text_size: 'notation',
      margin: '4px 0px 0px 0px'
    });
  }
  if (groups.length) {
    elements.push(...groups.map((group, index) => {
      const nextGroup = groups[index + 1];
      const nextEntry = nextGroup ? (nextGroup.narratives[0] ?? nextGroup.actions[0]) : finalMessage;
      const nextTimestamp = nextEntry?.data.startedAt ?? nextEntry?.timestamp;
      return groupPanel(group, index, completed || Boolean(options?.interruptedByRestart), locale, {
        isLastGroup: index === groups.length - 1,
        ...(nextTimestamp ? { nextTimestamp } : {})
      });
    }));
  }
  if (!elements.length) elements.push({ tag: 'markdown', content: tShared(locale, 'lark.card.thinkingPlaceholder'), text_size: 'normal', margin: '0px' });
  return elements;
}

export function renderLarkTrace(events: AgentEvent[], config: Pick<StoredLarkConfig, 'traceLimit'>, _completed = false, locale: Locale = getActiveServerLocale()) {
  let entries = compactTrace(events);
  if (config.traceLimit) entries = entries.slice(-config.traceLimit);
  if (!entries.length) return tShared(locale, 'lark.card.thinkingPlaceholder');
  return entries.map(entry => {
    const data = entry.data;
    if (entry.type === 'text') return `**Agent**\n\n${degradeMarkdownForLark(String(data.text ?? ''), locale)}`;
    if (entry.type === 'thinking') return `**${tShared(locale, 'lark.card.thinkingShort')}**\n\n> ${String(data.text ?? '').replaceAll('\n', '\n> ')}`;
    if (entry.type === 'tool_call' || entry.type === 'tool_result') return `**工具 · ${data.name ?? 'tool'}** · ${data.status ?? (entry.type === 'tool_result' ? 'completed' : 'running')}${fenced(data.output ?? data.input)}`;
    if (entry.type === 'permission_request') {
      if (data.source === 'herder_blocked') return formatLarkHerderBlockedMarkdown(data, locale, false);
      return `**${tShared(locale, 'lark.card.permission.title')}** · ${data.status ?? tShared(locale, 'lark.card.permission.pending')}\n\n${data.title ?? ''}`;
    }
    if (entry.type === 'error') return `**错误**\n\n${data.message ?? 'Agent 执行失败'}`;
    if (entry.type === 'raw_terminal') return `**终端**${fenced(data.text ?? '')}`;
    return '';
  }).filter(Boolean).join('\n\n---\n\n');
}

export interface LarkWatchRoutingHooks {
  resolve: (input: {
    routeProfileId?: string;
    agentId?: string;
    model?: string;
    reasoningEffort?: string;
    fallbackChain?: readonly RouteFallbackEntry[];
    defaultAgentId: string;
    defaultModel?: string;
    defaultReasoningEffort?: string;
  }) => Promise<WatchCaseRoutingResolution>;
  recordRateLimit: (target: { agentId: string; model?: string }, error?: string) => void;
  recordSuccess: (target: { agentId: string; model?: string }) => void;
}

export class LarkMessageCoordinator {
  private readonly groups = new Map<string, LarkGroup>();
  private readonly tasks = new Map<string, LarkTask>();
  private readonly handledMessages = new Set<string>();
  /** 飞书侧聊话题映射（`${appId}:${rootId|threadId}` -> sideChatSessionId），与 cardMappings 双写。 */
  private readonly sideChatThreads = new Map<string, string>();
  /** 普通群主对话流自动新建话题的 `rootId / threadId` 映射（`${appId}:${rootId|threadId}` -> binding），与 cardMappings 双写（Issue #165）。 */
  private readonly autoMainThreads = new Map<string, AutoMainThreadBinding>();
  private reconcileTimer?: NodeJS.Timeout;
  private reconcileRun?: Promise<number>;
  private reconcileConfig?: StoredLarkConfig;
  private reconcileIntervalMs = 5_000;
  private stopped = false;
  private chatNames?: Map<string, string>;
  private chatNamesFetchedAt = 0;
  private chatNamesFetch?: Promise<Map<string, string>>;
  /** 单人群聊免 @ 唤醒用的群人类成员数短缓存（15s TTL），避免连发消息反复查飞书接口，同时拉入第二个人后尽快失效。 */
  private readonly chatUserCounts = new Map<string, { count?: number; fetchedAt: number }>();
  private readonly chatUserCountFetches = new Map<string, Promise<number | undefined>>();
  /** 纯 XML 交互插件飞书卡片内存镜像（同时双写 cardMappings，兼容重启与无库单测）。 */
  private readonly pluginCards = new Map<string, PersistedLarkOutputPluginCard>();
  /** 未注入共享 turnTracker 时的本地插件卡片强幂等占坑表。 */
  private readonly localCardTracker = new LarkTurnTracker();
  /** 无 OutputPluginService 注入时的本地兜底幂等记录。 */
  private readonly localAnsweredPlugins = new Map<string, unknown>();
  /** 表情回应确认：在途互斥锁、已处理消息幂等表与已处理的 Herder 终端权限集合。 */
  private readonly inFlightReactionConfirmations = new Set<string>();
  private readonly processedReactionConfirmations = new Map<string, { intent: LarkReactionConfirmIntent; emoji: string; operatorId?: string; at: string }>();
  private readonly resolvedHerderPermissions = new Set<string>();
  /** 回调返回后延迟执行的异步 PATCH 兜底定时器（stop 时统一清理，避免泄漏）。 */
  private readonly postCallbackTimers = new Set<NodeJS.Timeout>();
  /** 缓存当前飞书应用的创建者 open_id（sessionRoute=main 且未配白名单时用于本人安全校验，null 表示已查过但不可用）。 */
  private cachedAppOwnerOpenId?: string | null;
  /** 实时正则唤起轻量滑动窗口防刷限流器（按 ruleId 隔离计数）。 */
  private readonly regexRateLimiter = new LarkRegexRateLimiter();

  constructor(
    private readonly runtime: LarkRuntime,
    private readonly service: LarkCardService,
    private readonly log: ListenerLog,
    private readonly random: () => number = Math.random,
    private readonly botOpenId?: string,
    private readonly peerBotAuthorized?: (chatId: string, senderOpenId: string) => Promise<boolean>,
    private readonly cardMappings?: ChannelMappingRepository,
    private readonly configRepository?: ConfigRepository,
    private readonly askUserQuestion?: AskUserQuestionService,
    private readonly outputPlugins?: OutputPluginService,
    private readonly larkPluginAdapters: LarkOutputPluginAdapterRegistry = defaultLarkOutputPluginAdapterRegistry,
    private readonly turnTracker?: LarkTurnTracker,
    private readonly postCallbackCardPatchDelayMs: number = DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS,
    private readonly getLineage?: () => HandoverCatLike[],
    private readonly resolveRunningTasks?: LarkRunningTasksProvider,
    private readonly validateOrchestrator?: (sessionId: string, mode: SessionOrchestratorMode) => Promise<unknown>,
    private readonly watchService?: LarkWatchService,
    private readonly resolveMainSession?: () => Promise<Session | undefined>,
    private readonly watchRouting?: LarkWatchRoutingHooks,
    private readonly projectContext?: LarkProjectContext,
    private readonly reactionTriggerContext?: {
      getLegacyAvatarConfig?: () => LegacyAvatarReactionConfigLike | undefined;
      onConfigsUpdated?: (configs: StoredLarkConfig[]) => void | Promise<void>;
    }
  ) {}

  private async runningTasksFor(sessionId?: string, sessionSource?: string): Promise<readonly LarkRunningTask[]> {
    return resolveRunningTasksSafely(
      this.resolveRunningTasks,
      sessionId,
      sessionSource ? { sessionSource } : undefined
    );
  }

  /**
   * 主会话交接迁移、回滚或存量自愈后同步刷新内存中的托管群路由缓存：
   * 更新该群所有 scope 的 `boundSessionId`，清掉残留普通 `sessionId` 与旧会话静态提示词签名，
   * 确保下一条消息（含排队在途消息）立刻落到目标主会话而不退化。
   */
  rebindHandoverSession(change: { fromSessionIds: readonly string[]; toSessionId: string; chatIds?: readonly string[] }): void {
    const fromSet = new Set(change.fromSessionIds.filter(Boolean));
    const chatIdSet = new Set((change.chatIds ?? []).filter(Boolean));
    if (!change.toSessionId || (!fromSet.size && !chatIdSet.size)) return;
    for (const [groupKey, group] of this.groups) {
      if (groupKey.startsWith('side-chat:') || groupKey.includes(':outp:')) continue;
      const chatId = groupKey.split(':')[0] ?? '';
      const matchesSession = Boolean(group.boundSessionId && fromSet.has(group.boundSessionId));
      const matchesChat = Boolean(chatId && chatIdSet.has(chatId));
      if (!matchesSession && !matchesChat) continue;
      group.boundSessionId = change.toSessionId;
      group.sessionId = undefined;
      group.sessionConfigKey = undefined;
      if (group.staticPrompt && group.staticPrompt.sessionId !== change.toSessionId) {
        group.staticPrompt = undefined;
      }
    }
  }

  private async resolveHandoverForChat(appId: string, chatId: string) {
    if (!this.cardMappings) return undefined;
    return resolveInboundHandoverSession({
      mappings: this.cardMappings,
      appId,
      chatId,
      lineage: this.getLineage?.() ?? [],
      getSession: id => this.runtime.getSession(id),
      log: this.log
    });
  }

  /**
   * 判定目标 `(appId, chatId, sessionId)` 是否归属该群的托管会话（`lark-handover:<appId>`）：
   * - 命中当前托管群映射（含主会话血缘交接前的同家族旧代会话）才返回 true；
   * - 托管群内的 `/btw` 侧聊会话（不同 sessionId）或其他独立会话返回 false，互不干扰。
   */
  private async isHandoverBoundSession(appId: string, chatId: string, sessionId?: string): Promise<boolean> {
    if (!appId || !chatId || !chatId.startsWith('oc_') || !this.cardMappings) return false;
    try {
      const resolved = await this.resolveHandoverForChat(appId, chatId);
      if (!resolved) return false;
      if (!sessionId) return true;
      if (resolved.sessionId === sessionId || resolved.migratedFromSessionId === sessionId) return true;
      const lineage = this.getLineage?.() ?? [];
      if (lineage.length) {
        const resolvedCat = lineage.find(cat => cat.sessionId === resolved.sessionId);
        const targetCat = lineage.find(cat => cat.sessionId === sessionId);
        if (resolvedCat && targetCat && resolvedCat.familyId === targetCat.familyId) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private get resolvedOutputPlugins(): OutputPluginService | undefined {
    return this.outputPlugins ?? this.askUserQuestion?.outputPlugins;
  }

  private get resolvedPluginRegistry(): OutputPluginRegistry {
    return this.resolvedOutputPlugins?.registry ?? defaultOutputPluginRegistry;
  }

  private cardChannelForPlugin(pluginId: string): string {
    return cardChannelForOutputPlugin(pluginId);
  }

  private async resolveEnabledOutputPluginIds(sessionId?: string): Promise<Set<string>> {
    const session = sessionId ? await this.runtime.getSession(sessionId).catch(() => undefined) : undefined;
    if (this.resolvedOutputPlugins) {
      return this.resolvedOutputPlugins.enabledPluginIdsForSession(session);
    }
    const globalState = await readOutputPluginsGlobalConfig(this.configRepository);
    const askGlobal = (await readAskUserQuestionConfig(this.configRepository)).askUserQuestionXmlEnabled;
    const mergedGlobal = {
      plugins: {
        [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: askGlobal,
        ...globalState.config.plugins
      }
    };
    const enabled = new Set<string>();
    for (const plugin of this.resolvedPluginRegistry.list()) {
      if (resolveOutputPluginEnabled(plugin.id, {
        defaultEnabled: plugin.defaultEnabled,
        globalConfig: mergedGlobal,
        sessionOverrides: session?.outputPlugins,
        legacySessionAskEnabled: session?.askUserQuestionEnabled
      })) {
        enabled.add(plugin.id);
      }
    }
    return enabled;
  }

  private normalizePersistedCard(raw: Record<string, unknown>): PersistedLarkOutputPluginCard | undefined {
    const cardId = typeof raw.cardId === 'string' ? raw.cardId : '';
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
    if (!cardId || !sessionId || !raw.spec) return undefined;
    const pluginId = typeof raw.pluginId === 'string' && raw.pluginId.trim()
      ? normalizeOutputPluginId(raw.pluginId)
      : BUILTIN_ASK_USER_QUESTION_PLUGIN_ID;
    const instanceId = typeof raw.instanceId === 'string' && raw.instanceId.trim()
      ? raw.instanceId
      : typeof raw.questionId === 'string' && raw.questionId.trim()
        ? raw.questionId
        : '';
    if (!instanceId) return undefined;
    return {
      ...(raw as unknown as PersistedLarkOutputPluginCard),
      pluginId,
      instanceId,
      ...(pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID ? { questionId: instanceId } : {})
    };
  }

  private async lookupPluginCard(cardId: string, preferredPluginId?: string): Promise<PersistedLarkOutputPluginCard | undefined> {
    const cached = this.pluginCards.get(cardId);
    if (cached) return cached;
    if (!this.cardMappings) return undefined;
    const channels = preferredPluginId
      ? [this.cardChannelForPlugin(preferredPluginId), LARK_ASK_CARD_CHANNEL, LARK_OUTPUT_PLUGIN_CARD_CHANNEL]
      : [LARK_ASK_CARD_CHANNEL, LARK_OUTPUT_PLUGIN_CARD_CHANNEL];
    const visited = new Set<string>();
    for (const channel of channels) {
      if (visited.has(channel)) continue;
      visited.add(channel);
      const mapping = await this.cardMappings.get(channel, cardId).catch(() => undefined);
      if (!mapping?.extra) continue;
      try {
        const parsed = this.normalizePersistedCard(JSON.parse(mapping.extra) as Record<string, unknown>);
        if (parsed) {
          this.pluginCards.set(parsed.cardId, parsed);
          return parsed;
        }
      } catch { /* ignore malformed */ }
    }
    return undefined;
  }

  /** 向对应飞书群/私聊发送任意已注册纯 XML 插件的 Schema 2.0 卡片，并经统一强幂等派发器持久化映射以杜绝并发双发。 */
  async pushOutputPluginCard(input: {
    config: StoredLarkConfig;
    sessionId: string;
    taskId?: string;
    chatId: string;
    chatType: string;
    replyToMessageId?: string;
    replyInThread?: boolean;
    forceMainThread?: boolean;
    threadId?: string;
    rootId?: string;
    pluginId: string;
    spec: unknown;
    sourceBadge?: LarkCardSourceBadge;
    sessionSource?: string;
    mentionOpenId?: string;
  }): Promise<PersistedLarkOutputPluginCard | undefined> {
    const runningTasks = await this.runningTasksFor(input.sessionId, input.sessionSource);
    const mentionOpenId = normalizeLarkMentionOpenId(input.mentionOpenId, { excludeOpenId: this.botOpenId });
    return dispatchLarkOutputPluginCard({
      pluginRegistry: this.resolvedPluginRegistry,
      larkPluginAdapters: this.larkPluginAdapters,
      service: this.service,
      turnTracker: this.turnTracker,
      fallbackTracker: this.localCardTracker,
      cardMappings: this.cardMappings,
      hasLocalSent: key => {
        for (const record of this.pluginCards.values()) {
          if (record.sessionId !== key.sessionId) continue;
          if (record.pluginId !== key.pluginId || record.instanceId !== key.widgetId) continue;
          const recChatIds = [record.chatId?.trim(), record.receiveId?.trim()].filter((v): v is string => Boolean(v));
          if (recChatIds.length === 0 || recChatIds.includes(key.chatId)) return true;
        }
        return false;
      },
      onDispatched: record => {
        this.pluginCards.set(record.cardId, record);
        if (this.pluginCards.size > 2_000) {
          const oldest = this.pluginCards.keys().next().value;
          if (oldest) this.pluginCards.delete(oldest);
        }
      },
      appId: input.config.appId,
      sessionId: input.sessionId,
      taskId: input.taskId,
      chatId: input.chatId,
      chatType: input.chatType,
      replyToMessageId: input.replyToMessageId,
      replyInThread: input.replyInThread,
      forceMainThread: input.forceMainThread,
      threadId: input.threadId,
      rootId: input.rootId,
      webBaseUrl: input.config.webBaseUrl,
      pluginId: input.pluginId,
      spec: input.spec,
      ...(input.sourceBadge ? { sourceBadge: input.sourceBadge } : {}),
      ...(mentionOpenId ? { mentionOpenId } : {}),
      ...(runningTasks.length ? { runningTasks } : {})
    });
  }

  /** 向后兼容包装：推送内置 AskUserQuestion 飞书交互卡片。 */
  async pushAskUserQuestionCard(input: {
    config: StoredLarkConfig;
    sessionId: string;
    taskId?: string;
    chatId: string;
    chatType: string;
    replyToMessageId?: string;
    replyInThread?: boolean;
    forceMainThread?: boolean;
    threadId?: string;
    rootId?: string;
    spec: AskUserQuestionSpec;
    mentionOpenId?: string;
  }): Promise<PersistedLarkAskCard | undefined> {
    const pushed = await this.pushOutputPluginCard({
      ...input,
      pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID
    });
    return pushed as PersistedLarkAskCard | undefined;
  }

  /**
   * 终态判定必须基于完整轮次事件，不能用被截断的心跳缓冲（见 maxBufferedEvents）：
   * 长轮次里配对的 tool_call/tool_result 或末尾的 completed 可能已被淘汰，
   * 会把已成功的轮次判成失败。这里从 DB 倒序重载足够事件；失败时退回已接收事件。
   */
  private terminalReloadLimit(config: StoredLarkConfig) {
    return Math.max((config.traceLimit ?? defaultLarkTraceLimit) * 30, 500);
  }
  private async reloadTurnEvents(sessionId: string, config: StoredLarkConfig, fallback: AgentEvent[], runtimeTaskId?: string, afterSequence?: number): Promise<AgentEvent[]> {
    if (!this.runtime.getRecentEvents) return fallback;
    try {
      const persisted = await this.runtime.getRecentEvents(sessionId, this.terminalReloadLimit(config));
      if (runtimeTaskId) return eventsForRuntimeTask(persisted, runtimeTaskId);
      // 没有 runtimeTaskId 时按本轮开始前的 sequence 水位裁剪，避免把更早轮次的
      // 未完成工具调用或 error 算进本轮终态。
      return afterSequence ? persisted.filter(event => event.sequence > afterSequence) : persisted;
    } catch (error) {
      this.log.warn({ error, sessionId, runtimeTaskId }, '读取任务最终事件失败，使用已接收事件判定终态');
      return fallback;
    }
  }

  /**
   * 终态卡片渲染用的事件集 = DB 重载结果 并上 内存缓冲里未被重载覆盖的尾部事件。
   * DB 重载（eventsForRuntimeTask / afterSequence 裁剪）正常应在运行时事件落库后执行，
   * 但长轮次下存在「重载读到的快照晚于内存缓冲」的窗口：若最终输出恰好落在该窗口，
   * 只按重载结果替换会把缓冲里已到的最终 assistant 文本丢掉，卡片就误判「Agent 未返回最终输出」。
   * 这里以重载为准、按 id 并上缓冲里重载未覆盖的事件，保证最终文本不被误删。
   */
  private mergeCardEvents(buffered: AgentEvent[], reloaded: AgentEvent[]): AgentEvent[] {
    const seen = new Set(reloaded.map(event => event.id));
    const extra = buffered.filter(event => !seen.has(event.id));
    if (!extra.length) return reloaded;
    return [...reloaded, ...extra];
  }

  /**
   * 机器人所在群聊的 chatId → 群名称映射，带 TTL 缓存；
   * 仅用于注入里的「机器人所在的其他群」。拉取失败时沿用上次缓存。
   *
   * 这条路径在每个群聊轮次的关键路径上（注入 prompt 前必须拿到），因此有两道约束：
   * - 分页有上限：机器人在很多群里时，逐页串行拉取会把首字延迟拖到数秒；
   *   注入里本来也只展示前 20 个群名，没必要为此拉全量。
   * - 整体有超时：飞书接口慢时不能无限期挂住用户的这一轮回复，超时就退回已有缓存
   *   （通常是上一轮的结果），宁可少注入群名也不拖慢回复。
   *
   * 返回 `undefined` 专指「这轮拿不到列表」（超时或失败且无缓存）。不能和「拿到了但一台群
   * 都没有」混为一谈：前者必须让 Agent 知道信息缺失，后者才能说「机器人只在这个群」。
   * 注意「当前群聊」的名字不走这里——见 `resolveCurrentChatName`。
   */
  private async resolveChatNames(config: StoredLarkConfig, timeoutMs = chatNamesTimeoutMs): Promise<Map<string, string> | undefined> {
    if (this.chatNames && Date.now() - this.chatNamesFetchedAt < 5 * 60_000) return this.chatNames;
    if (!this.chatNamesFetch) {
      this.chatNamesFetch = (async () => {
        const names = new Map<string, string>();
        let pageToken: string | undefined;
        for (let page = 0; page < maxChatNamePages; page++) {
          const result = await this.service.listChats(pageToken);
          for (const chat of result.items) names.set(chat.chatId, chat.name);
          pageToken = result.hasMore ? result.pageToken : undefined;
          if (!pageToken) break;
        }
        return names;
      })();
    }
    const pending = this.chatNamesFetch;
    let timer: NodeJS.Timeout | undefined;
    try {
      const names = await Promise.race([
        pending,
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs); })
      ]);
      if (names) { this.chatNames = names; this.chatNamesFetchedAt = Date.now(); }
      else this.log.warn({ appId: config.appId }, '获取机器人所在群列表超时，本轮跳过群列表注入');
    } catch (error) {
      this.log.warn({ error, appId: config.appId }, '获取机器人所在群列表失败，跳过群列表注入');
    } finally {
      if (timer) clearTimeout(timer);
      // 超时只放弃等待，不取消后台拉取：它完成后会填充缓存供后续轮次使用。
      if (this.chatNamesFetch === pending) {
        void pending.then(names => {
          if (this.chatNamesFetch === pending) this.chatNamesFetch = undefined;
          this.chatNames = names; this.chatNamesFetchedAt = Date.now();
        }).catch(() => { if (this.chatNamesFetch === pending) this.chatNamesFetch = undefined; });
      }
    }
    return this.chatNames;
  }

  /**
   * 当前群名：三路兜底，按成本从低到高。
   *
   * 这条是身份注入里唯一必须可靠的字段——Agent 靠它知道「我在哪个群」，而它此前只有一条来路
   * （机器人所在群列表），于是踩了两个坑：列表有 5 分钟缓存，新建的托管群在那之前不在里面；
   * 名字取不到时注入里整行消失，连 chat_id 一起丢，Agent 只能把「所在群聊」里的别的群名
   * 当成自己在的群。
   *
   * 1. 本地绑定：托管群建群时群名就写进了 channel_mappings，读本地即可，零 API 零权限。
   * 2. 单群查询：`GET /im/v1/chats/:chat_id`，只问当前群，不吃列表缓存与分页。
   * 3. 群列表缓存：前两路都没结果时的兜底。
   *
   * 三路全失败返回 `undefined`，调用方仍然会注入 chat_id。
   */
  private async resolveCurrentChatName(config: StoredLarkConfig, event: LarkMessageEvent): Promise<string | undefined> {
    const bound = await this.boundChatName(config, event.chatId);
    if (bound) return bound;
    try {
      const chat = await this.service.getChat(event.chatId);
      if (chat?.userCount !== undefined) this.rememberChatUserCount(event.chatId, chat.userCount);
      if (chat?.name) return chat.name;
    } catch (error) {
      this.log.warn({ error, appId: config.appId, chatId: event.chatId }, '查询当前群信息失败，退回群列表解析群名');
    }
    return (await this.resolveChatNames(config))?.get(event.chatId);
  }

  private async resolveProjectBindingChatName(
    config: StoredLarkConfig,
    chatId: string,
    chatType: 'group' | 'p2p',
    operatorOpenId?: string
  ): Promise<string | undefined> {
    if (chatType === 'p2p') {
      if (operatorOpenId?.startsWith('ou_') && typeof this.service.getUserName === 'function') {
        try {
          const userName = (await this.service.getUserName(operatorOpenId))?.trim();
          if (userName) return `${userName} 的私聊`;
        } catch {
          // 取不到用户名时静默降级
        }
      }
      return undefined;
    }
    try {
      const name = await this.resolveCurrentChatName(config, {
        chatId,
        chatType: 'group',
        messageId: '',
        text: '',
        mentions: []
      } as unknown as LarkMessageEvent);
      return name?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private rememberChatUserCount(chatId: string, count: number | undefined) {
    this.chatUserCounts.set(chatId, { ...(count !== undefined ? { count } : {}), fetchedAt: Date.now() });
    if (this.chatUserCounts.size > 500) this.chatUserCounts.delete(this.chatUserCounts.values().next().value ? this.chatUserCounts.keys().next().value! : chatId);
  }

  /**
   * 群内人类成员数（不含机器人）：用于「单人群聊免 @ 自动响应」判定。
   * 仅当 `user_count === 1` 时返回 true；大于 1 人或查询失败一律返回 false（fail-closed，避免多人误触发）。
   */
  private async isSoloUserGroup(config: StoredLarkConfig, chatId: string): Promise<boolean> {
    if (typeof this.service.getChat !== 'function') return false;
    const cached = this.chatUserCounts.get(chatId);
    if (cached && Date.now() - cached.fetchedAt < 15_000) return cached.count === 1;
    let pending = this.chatUserCountFetches.get(chatId);
    if (!pending) {
      pending = Promise.resolve(this.service.getChat(chatId))
        .then(chat => {
          const count = chat?.userCount;
          this.rememberChatUserCount(chatId, count);
          return count;
        })
        .catch(error => {
          this.log.warn({ error, appId: config.appId, chatId }, '查询群成员人数失败，跳过单人群免 @ 自动唤醒');
          return undefined;
        })
        .finally(() => {
          if (this.chatUserCountFetches.get(chatId) === pending) this.chatUserCountFetches.delete(chatId);
        });
      this.chatUserCountFetches.set(chatId, pending);
    }
    return (await pending) === 1;
  }

  /** 「托管给机器人」建群时群名已落库；直接读本地映射，不依赖任何飞书接口。 */
  private async boundChatName(config: StoredLarkConfig, chatId: string): Promise<string | undefined> {
    if (!this.cardMappings) return undefined;
    try {
      const mapping = await this.cardMappings.get(larkHandoverChannel(config.appId), chatId);
      if (!mapping?.extra) return undefined;
      const extra = JSON.parse(mapping.extra) as { name?: unknown };
      return typeof extra.name === 'string' && extra.name.trim() ? extra.name.trim() : undefined;
    } catch (error) {
      this.log.warn({ error, appId: config.appId, chatId }, '读取托管群名失败，继续走飞书接口');
      return undefined;
    }
  }

  /**
   * 判断这次失败是不是「会话/ACP 回不来了」这一类会话级故障。
   *
   * 正常轮次失败（未返回最终输出、工具调用没返回、被截断）之前一定产生过 Agent 活动事件；
   * 只有连一次 thinking/text/tool 都没等到就失败的，才是连接/恢复层面的故障——此时重试大概率无效，
   * 应引导用户归档旧会话并按最新配置重开。
   */
  private shouldOfferSessionReopen(task: LarkTask): boolean {
    if (!task.sessionId || !this.runtime.archive || task.reopenOffered) return false;
    return !task.events.some(event => {
      if (event.type === 'thinking' || event.type === 'tool_call' || event.type === 'tool_result' || event.type === 'raw_terminal' || event.type === 'completed') return true;
      if (event.type === 'text') return (event.data as Record<string, unknown> | undefined)?.role !== 'user';
      return false;
    });
  }

  private sessionReopenElements(): LarkCardElement[] {
    return [{
      tag: 'markdown', element_id: 'session_reopen_notice', text_size: 'normal_v2', margin: '0px',
      content: '**当前会话已失效（Agent 连接已断开）。**\n点击「归档并重开」会归档旧会话，下一条消息将按最新配置新建会话。'
    }];
  }

  private sessionReopenActions(task: LarkTask, state: LarkTaskState): LarkCardActionButton[] | undefined {
    if (state !== 'failed' || !this.shouldOfferSessionReopen(task)) return undefined;
    const actions: LarkCardActionButton[] = [];
    if (task.retryable !== false) actions.push({ action: 'retry', label: '重试', style: 'default', elementId: 'retry' });
    actions.push({ action: 'archive_reopen', label: '归档并重开', style: 'primary', elementId: 'archive_reopen' });
    return actions;
  }

  private larkOriginBadgeVariantForTask(task: LarkTask): LarkOriginBadgeVariant {
    if (task.regexTrigger) return 'regex';
    if (task.sideChat) return 'sideChat';
    if (task.origin === 'emoji') return 'emoji';
    if (
      task.origin === ASK_USER_QUESTION_ANSWER_ORIGIN
      || task.origin === CONFIRM_ACTION_INTERACTION_ORIGIN
      || Boolean(task.origin?.startsWith(OUTPUT_PLUGIN_INTERACTION_ORIGIN_PREFIX))
    ) {
      return 'cardReply';
    }
    return 'default';
  }

  private async saveCardTask(task: LarkTask, state = task.state) {
    if (!this.cardMappings || !task.sessionId || !task.cardMessageId || !task.startedAt) return;
    const cardTaskName = task.taskDisplayName ?? formatLarkCardTaskName(task.prompt, task.regexTrigger);
    const hasThread = Boolean(task.event.threadId?.trim());
    const defaultForceMain = task.regexTrigger?.replyMode === 'main' || Boolean(task.handoverForceMainThread);
    const effectiveForceMain = task.replyMode === 'thread' ? false : defaultForceMain;
    const forceMainFromThread = effectiveForceMain && (hasThread || Boolean(task.forceSendInMainStream));
    const resolvedReplyInThread = task.replyMode
      ? task.replyMode === 'thread'
      : effectiveForceMain
        ? false
        : task.regexTrigger
          ? task.regexTrigger.replyMode === 'thread'
          : Boolean(task.forceReplyInThread || hasThread);
    const badgeVariant = this.larkOriginBadgeVariantForTask(task);
    const extra: PersistedLarkCardTask = {
      app_id: task.config.appId,
      chat_id: task.event.chatId,
      card_message_id: task.cardMessageId,
      ...(task.runtimeTaskId ? { runtime_task_id: task.runtimeTaskId } : {}),
      task_name: cardTaskName,
      prompt: task.prompt,
      ...(badgeVariant !== 'default' ? { badge_variant: badgeVariant } : {}),
      ...(task.mentionOpenId ? { mention_open_id: task.mentionOpenId } : {}),
      state,
      ...(task.lastSuccessfulElements?.length ? { last_successful_elements: task.lastSuccessfulElements } : {}),
      ...(!forceMainFromThread && (task.event.chatType === 'group' || task.forceReplyInThread || hasThread) ? {
        reply_message_id: task.event.messageId,
        ...(task.replyMode
          ? { reply_in_thread: task.replyMode === 'thread' }
          : effectiveForceMain
            ? { reply_in_thread: false }
            : task.regexTrigger
              ? { reply_in_thread: task.regexTrigger.replyMode === 'thread' }
              : (task.forceReplyInThread || hasThread) ? { reply_in_thread: true } : {}),
        ...(resolvedReplyInThread && hasThread ? { thread_id: task.event.threadId!.trim() } : {})
      } : {}),
      started_at: task.startedAt
    };
    await this.cardMappings.save({
      id: `${larkCardChannel(task.config.appId)}:${task.id}`,
      channel: larkCardChannel(task.config.appId),
      externalId: task.id,
      sessionId: task.sessionId,
      extra: JSON.stringify(extra),
      createdAt: new Date(task.startedAt).toISOString()
    });
  }

  private async performReconcile(config: StoredLarkConfig) {
    if (!this.cardMappings || !this.runtime.getTasks || !this.runtime.getEvents) return 0;
    const mappings = await this.cardMappings.list(larkCardChannel(config.appId));
    let unresolved = 0;
    for (const mapping of mappings) {
      const persisted = persistedCardTask(mapping.extra);
      if (!persisted || terminalTaskStates.has(persisted.state)) continue;
      let runtimeTasks: TaskRecord[];
      try { runtimeTasks = await this.runtime.getTasks(mapping.sessionId); }
      catch (error) { unresolved++; this.log.warn({ error, sessionId: mapping.sessionId, externalId: mapping.externalId }, '读取待补偿飞书任务失败'); continue; }
      const runtimeTask = (persisted.runtime_task_id ? runtimeTasks.find(item => item.id === persisted.runtime_task_id) : undefined)
        ?? [...runtimeTasks].reverse().find(item => item.prompt === persisted.prompt && Date.parse(item.createdAt) >= persisted.started_at - 5_000);
      if (!runtimeTask || !terminalTaskStates.has(runtimeTask.status)) { unresolved++; continue; }
      let state: 'completed' | 'failed' | 'interrupted' | 'steered' = runtimeTask.status === 'steered'
        ? 'steered'
        : runtimeTask.status === 'completed'
          ? 'completed'
          : runtimeTask.status === 'failed' ? 'failed' : 'interrupted';
      const recentLimit = this.terminalReloadLimit(config);
      const sessionEvents = state === 'steered'
        ? []
        : await (this.runtime.getRecentEvents?.(mapping.sessionId, recentLimit) ?? this.runtime.getEvents!(mapping.sessionId)).catch(() => []);
      const events = state === 'steered' ? [] : eventsForRuntimeTask(sessionEvents, runtimeTask.id);
      if (state === 'completed' && hasUnresolvedToolCalls(events)) state = 'failed';
      const completed = state === 'completed';
      const sessionRecord = (state === 'interrupted' || state === 'steered') && typeof this.runtime.getSession === 'function'
        ? await this.runtime.getSession(mapping.sessionId).catch(() => undefined)
        : undefined;
      const interruptedByRestart = state === 'interrupted'
        && isTaskInterruptedByDaemonRestart(sessionEvents, runtimeTask.id, sessionRecord);
      const elapsedSeconds = Math.max(0, (Date.parse(runtimeTask.updatedAt) - persisted.started_at) / 1_000);
      let updated = false;
      let lastError: unknown;
      let contentRejected = false;
      const currentElements = state === 'steered'
        ? [{ tag: 'markdown', content: tShared(getActiveServerLocale(), 'lark.card.steeredDefault'), text_align: 'left', text_size: 'normal_v2', margin: '0px' }]
        : boundLarkCardElements(renderLarkCardElements(events, config, completed, false, {
            ...(interruptedByRestart ? { interruptedByRestart: true } : {})
          }));
      const reconcileSourceBadge = buildLarkOriginSourceBadge(undefined, persisted.badge_variant ?? 'default');
      const reconcileMentionOpenId = normalizeLarkMentionOpenId(persisted.mention_open_id, { excludeOpenId: this.botOpenId })
        ?? await resolveLarkMentionOpenId({
          botOpenId: this.botOpenId,
          taskId: persisted.runtime_task_id ?? runtimeTask.id,
          sessionId: mapping.sessionId,
          sessionSource: sessionRecord?.source,
          sessionSourceId: sessionRecord?.sourceId,
          appId: persisted.app_id,
          chatId: persisted.chat_id,
          turnTracker: this.turnTracker,
          cardMappings: this.cardMappings,
          lineage: this.getLineage?.(),
          service: this.service
        });
      const reconcileMentionOpt = reconcileMentionOpenId ? { mentionOpenId: reconcileMentionOpenId } : {};
      const reconcileRunningTasks = await this.runningTasksFor(mapping.sessionId, sessionRecord?.source);
      const reconcileRunningTasksOpt = reconcileRunningTasks.length ? { runningTasks: reconcileRunningTasks } : {};
      let deliveredElements = currentElements;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await this.service.update({
            messageId: persisted.card_message_id,
            state,
            sourceBadge: reconcileSourceBadge,
            ...reconcileMentionOpt,
            taskId: mapping.externalId,
            taskName: persisted.task_name,
            elapsedSeconds,
            sessionId: mapping.sessionId,
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            ...reconcileRunningTasksOpt,
            elements: currentElements
          });
          updated = true;
          break;
        } catch (error) {
          lastError = error;
          if (isLarkCardContentRejected(error)) { contentRejected = true; break; }
          if (attempt < 3) {
            const delay = isLarkMessageRateLimit(error) ? larkRateLimitBackoffMs(attempt) : attempt * 300;
            await new Promise(resolve => setTimeout(resolve, delay));
          }
        }
      }
      if (!updated && contentRejected && Array.isArray(persisted.last_successful_elements) && persisted.last_successful_elements.length) {
        const patchedElements = patchRejectedCardDelta(persisted.last_successful_elements, currentElements);
        try {
          await this.service.update({
            messageId: persisted.card_message_id,
            state,
            sourceBadge: reconcileSourceBadge,
            ...reconcileMentionOpt,
            taskId: mapping.externalId,
            taskName: persisted.task_name,
            elapsedSeconds,
            sessionId: mapping.sessionId,
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            ...reconcileRunningTasksOpt,
            elements: patchedElements
          });
          updated = true;
          deliveredElements = patchedElements;
          lastError = undefined;
          this.log.warn({ messageId: persisted.card_message_id, state }, '飞书终态卡片增量被拒绝，已保留上次成功内容并原地修补');
        } catch (error) {
          lastError = error;
        }
      }
      let cardMessageId = persisted.card_message_id;
      if (!updated) {
        if (!isLarkMessageUnupdatable(lastError)) {
          const attempts = (persisted.reconcile_attempts ?? 0) + 1;
          if (attempts >= MAX_RECONCILE_ATTEMPTS) {
            this.log.warn({ error: lastError, messageId: persisted.card_message_id, attempts }, `飞书原卡更新失败已达 ${MAX_RECONCILE_ATTEMPTS} 次上限，不再等待下次对账，尝试补发新卡片`);
            // 不 continue，继续往下走补发新卡片的逻辑
          } else {
            await this.cardMappings.save({
              ...mapping,
              extra: JSON.stringify({ ...persisted, reconcile_attempts: attempts })
            });
            this.log.warn({ error: lastError, messageId: persisted.card_message_id, attempts }, '飞书原卡暂时更新失败，保留原卡等待下次对账');
            unresolved++;
            continue;
          }
        }
        try {
          const replacementElements = state === 'steered'
            ? currentElements
            : contentRejected
              ? patchRejectedCardDelta(persisted.last_successful_elements, currentElements)
              : boundLarkCardElements(renderLarkCardElements(events, config, completed, true, {
                  ...(interruptedByRestart ? { interruptedByRestart: true } : {})
                }));
          const replacement = await sendPersistedTaskCard(this.service, persisted, {
            state,
            sourceBadge: reconcileSourceBadge,
            ...reconcileMentionOpt,
            taskId: mapping.externalId,
            taskName: persisted.task_name,
            elapsedSeconds,
            sessionId: mapping.sessionId,
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            ...reconcileRunningTasksOpt,
            elements: replacementElements,
            idempotencyKey: `reconcile_${persisted.card_message_id}_${state}`.slice(0, 50)
          }, this.log);
          cardMessageId = replacement.messageId;
          deliveredElements = replacementElements;
        } catch (error) {
          if (isLarkCardContentRejected(error)) {
            try {
              const patchedElements = patchRejectedCardDelta(persisted.last_successful_elements, currentElements);
              const minimal = await sendPersistedTaskCard(this.service, persisted, {
                state,
                sourceBadge: reconcileSourceBadge,
                ...reconcileMentionOpt,
                taskId: mapping.externalId,
                taskName: persisted.task_name,
                elapsedSeconds,
                sessionId: mapping.sessionId,
                ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
                ...reconcileRunningTasksOpt,
                elements: patchedElements,
                idempotencyKey: `reconcile_safe_${persisted.card_message_id}_${state}`.slice(0, 50)
              }, this.log);
              cardMessageId = minimal.messageId;
              deliveredElements = patchedElements;
              this.log.warn({ rejectedMessageId: persisted.card_message_id, replacementMessageId: cardMessageId, upstreamCode: error.details?.upstreamCode }, '飞书补发终态卡片内容被拒绝，已降级为最小安全卡片');
            } catch (fallbackError) {
              this.log.error({ error: fallbackError, contentError: error, updateError: lastError, messageId: persisted.card_message_id }, '飞书终态对账最小卡片补偿失败');
              unresolved++;
              continue;
            }
          } else {
            this.log.error({ error, updateError: lastError, messageId: persisted.card_message_id }, '飞书终态对账补偿失败');
            unresolved++;
            continue;
          }
        }
      }
      await this.cardMappings.save({
        ...mapping,
        extra: JSON.stringify({
          ...persisted,
          ...(reconcileMentionOpenId ? { mention_open_id: reconcileMentionOpenId } : {}),
          card_message_id: cardMessageId,
          runtime_task_id: runtimeTask.id,
          state,
          last_successful_elements: deliveredElements,
          reconcile_attempts: undefined
        })
      });
      this.log.info({ messageId: persisted.card_message_id, replacementMessageId: cardMessageId === persisted.card_message_id ? undefined : cardMessageId, state }, '飞书卡片终态对账完成');
    }
    return unresolved;
  }

  reconcile(config: StoredLarkConfig) {
    this.reconcileConfig = config;
    if (this.reconcileRun) return this.reconcileRun;
    const run = this.performReconcile(config).finally(() => {
      if (this.reconcileRun === run) this.reconcileRun = undefined;
    });
    this.reconcileRun = run;
    return run;
  }

  private scheduleReconcile() {
    if (this.stopped || this.reconcileTimer || !this.reconcileConfig) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = undefined;
      const config = this.reconcileConfig;
      if (!config || this.stopped) return;
      void this.reconcile(config).then(unresolved => {
        if (unresolved > 0) this.scheduleReconcile();
      }).catch(error => {
        this.log.warn({ error, appId: config.appId }, '飞书卡片周期对账失败，稍后重试');
        this.scheduleReconcile();
      });
    }, this.reconcileIntervalMs);
    this.reconcileTimer.unref();
  }

  async startReconciliation(config: StoredLarkConfig, intervalMs = 5_000) {
    this.reconcileConfig = config;
    this.reconcileIntervalMs = Math.max(50, intervalMs);
    if (this.reconcileTimer) { clearTimeout(this.reconcileTimer); this.reconcileTimer = undefined; }
    const unresolved = await this.reconcile(config);
    if (unresolved > 0) this.scheduleReconcile();
    return unresolved;
  }

  // 某条 mention 是否指向本机器人：以 open_id 为主，兼容 app_id；
  // botOpenId 尚未解析出来时兜底按 mentioned_type='bot' 识别。
  private isSelfMention(config: StoredLarkConfig, mention: { key?: string; name?: string; openId?: string; appId?: string; mentionedType?: string }) {
    return (this.botOpenId !== undefined && mention.openId === this.botOpenId)
      || (mention.appId !== undefined && mention.appId === config.appId)
      || (this.botOpenId === undefined && mention.mentionedType === 'bot');
  }

  private async lookupSideChatThread(appId: string, event: Pick<LarkMessageEvent, 'rootId' | 'threadId'>): Promise<{ key: string; sessionId: string } | undefined> {
    const keys = [event.rootId?.trim(), event.threadId?.trim()].filter((value): value is string => Boolean(value));
    for (const key of keys) {
      const mem = this.sideChatThreads.get(`${appId}:${key}`);
      if (mem) return { key, sessionId: mem };
      if (this.cardMappings) {
        try {
          const mapping = await this.cardMappings.get(larkSideChatThreadChannel(appId), key);
          if (mapping?.sessionId) {
            this.sideChatThreads.set(`${appId}:${key}`, mapping.sessionId);
            return { key, sessionId: mapping.sessionId };
          }
        } catch (error) {
          this.log.warn({ error, appId, key }, '读取飞书侧聊话题绑定失败');
        }
      }
    }
    return undefined;
  }

  private async saveSideChatThread(appId: string, keys: string[], sessionId: string) {
    const uniqueKeys = [...new Set(keys.map(key => key.trim()).filter(Boolean))];
    for (const key of uniqueKeys) {
      this.sideChatThreads.set(`${appId}:${key}`, sessionId);
      if (this.sideChatThreads.size > 5_000) this.sideChatThreads.delete(this.sideChatThreads.keys().next().value!);
      if (this.cardMappings) {
        try {
          await this.cardMappings.save({
            id: `${larkSideChatThreadChannel(appId)}:${key}`,
            channel: larkSideChatThreadChannel(appId),
            externalId: key,
            sessionId,
            createdAt: new Date().toISOString()
          });
        } catch (error) {
          this.log.warn({ error, appId, key, sessionId }, '持久化飞书侧聊话题绑定失败');
        }
      }
    }
  }

  /**
   * 查询普通群话题追问是否属于此前由 `groupMainReplyMode: 'thread'` 自动新建的话题（Issue #165）。
   * 仅当入站事件带有真实 `threadId` 时才匹配，避免群主对话流里单纯引用首轮消息（有 `rootId` 但无 `threadId`）误串入话题会话。
   */
  private async lookupAutoMainThread(
    appId: string,
    event: Pick<LarkMessageEvent, 'chatId' | 'rootId' | 'threadId'>
  ): Promise<AutoMainThreadBinding | undefined> {
    const inboundThreadId = event.threadId?.trim();
    if (!inboundThreadId) return undefined;
    const keys = [...new Set([inboundThreadId, event.rootId?.trim()].filter((value): value is string => Boolean(value)))];
    for (const key of keys) {
      const mem = this.autoMainThreads.get(`${appId}:${key}`);
      if (mem && mem.chatId === event.chatId && mem.rootMessageId) return mem;
      if (this.cardMappings) {
        try {
          const mapping = await this.cardMappings.get(larkMainThreadChannel(appId), key);
          if (mapping) {
            const parsed = mapping.extra ? JSON.parse(mapping.extra) as Partial<AutoMainThreadBinding> : {};
            const rootMessageId = typeof parsed.rootMessageId === 'string' && parsed.rootMessageId.trim()
              ? parsed.rootMessageId.trim()
              : (key.startsWith('om_') ? key : '');
            const chatId = typeof parsed.chatId === 'string' && parsed.chatId.trim() ? parsed.chatId.trim() : event.chatId;
            if (rootMessageId && chatId === event.chatId) {
              const binding: AutoMainThreadBinding = {
                rootMessageId,
                chatId,
                ...(typeof parsed.threadId === 'string' && parsed.threadId.trim() ? { threadId: parsed.threadId.trim() } : {}),
                ...(mapping.sessionId ? { sessionId: mapping.sessionId } : {}),
                ...(typeof parsed.configKey === 'string' && parsed.configKey ? { configKey: parsed.configKey } : {})
              };
              this.autoMainThreads.set(`${appId}:${key}`, binding);
              if (this.autoMainThreads.size > 5_000) this.autoMainThreads.delete(this.autoMainThreads.keys().next().value!);
              return binding;
            }
          }
        } catch (error) {
          this.log.warn({ error, appId, key }, '读取飞书主对话流自动话题绑定失败');
        }
      }
    }
    return undefined;
  }

  /**
   * 兜底查询当前群聊话题是否已存在本机器人的既有会话（覆盖升级前的存量显式 @ 话题、
   * 规则新增前已开启的话题、自动建话题及侧聊等场景），仅在入站消息携带真实 `threadId` 时生效，
   * 绝不把群主消息流里的普通引用回复误判为话题内消息，且绝不向正则触发暴露 `assistant-main` 主会话。
   */
  private async resolveExistingGroupThreadSession(
    config: StoredLarkConfig,
    event: Pick<LarkMessageEvent, 'chatId' | 'threadId' | 'rootId'>,
    existingSideThread?: { key: string; sessionId: string }
  ): Promise<LarkExistingThreadSession | undefined> {
    const threadId = event.threadId?.trim();
    if (!threadId) return undefined;
    const rootId = event.rootId?.trim() || undefined;
    const defaultRootMessageId = rootId || threadId;

    const inspectReusableSessionId = async (sessionId: string): Promise<string | undefined> => {
      const session = await this.runtime.getSession(sessionId).catch(() => undefined);
      if (!session) return undefined;
      if (session.source === 'assistant-main' || session.archivedAt || ['failed', 'stopped'].includes(session.state)) {
        return undefined;
      }
      return session.id;
    };

    // 1. 内存分组：`oc_*:thread:<omt_*>`（普通群/话题群显式 @ 建会话后即驻留于此）
    const threadGroupKey = `${event.chatId}:thread:${threadId}`;
    const threadGroup = this.groups.get(threadGroupKey);
    const inMemorySessionId = threadGroup?.boundSessionId ?? threadGroup?.sessionId;
    if (inMemorySessionId) {
      const reusableSessionId = await inspectReusableSessionId(inMemorySessionId);
      return {
        rootMessageId: defaultRootMessageId,
        threadId,
        groupKey: threadGroupKey,
        ...(reusableSessionId ? { sessionId: reusableSessionId } : {})
      };
    }

    // 2. 自动建话题映射（Issue #165，`groupMainReplyMode: 'thread'`，覆盖内存与持久化 cardMappings）
    const autoMainBinding = await this.lookupAutoMainThread(config.appId, event);
    if (autoMainBinding?.sessionId) {
      const reusableSessionId = await inspectReusableSessionId(autoMainBinding.sessionId);
      return {
        rootMessageId: autoMainBinding.rootMessageId,
        threadId,
        groupKey: `${event.chatId}:main-thread:${autoMainBinding.rootMessageId}`,
        ...(reusableSessionId ? { sessionId: reusableSessionId } : {})
      };
    }

    // 3. 侧聊话题映射（`/btw`，按当前 botId 隔离）
    if (existingSideThread?.sessionId && (existingSideThread.key === threadId || (rootId && existingSideThread.key === rootId))) {
      const reusableSessionId = await inspectReusableSessionId(existingSideThread.sessionId);
      return {
        rootMessageId: rootId || existingSideThread.key,
        threadId,
        groupKey: `side-chat:${event.chatId}:${existingSideThread.key}`,
        ...(reusableSessionId ? { sessionId: reusableSessionId } : {})
      };
    }

    // 4. 持久化运行时会话（跨重启 / 升级前存量显式 @ 话题零迁移盲区，严格按 botId + chatId + threadId/rootId 隔离）
    if (this.runtime.listSessions) {
      const threadSourceId = larkSourceId(config, event.chatId, 'group', `thread:${threadId}`);
      const mainThreadSourceId = rootId ? larkSourceId(config, event.chatId, 'group', `main-thread:${rootId}`) : undefined;
      const regexThreadSourceId = rootId ? larkSourceId(config, event.chatId, 'group', `regex-thread:${rootId}`) : undefined;
      const sessions = await this.runtime.listSessions().catch(() => []);
      const groupKeyForSession = (session: Session): string | undefined => {
        if (session.sourceId === threadSourceId) return threadGroupKey;
        if (mainThreadSourceId && session.sourceId === mainThreadSourceId && rootId) return `${event.chatId}:main-thread:${rootId}`;
        if (regexThreadSourceId && session.sourceId === regexThreadSourceId && rootId) return `${event.chatId}:regex-thread:${rootId}`;
        return undefined;
      };
      const matchesTopicSession = (session: Session): boolean =>
        session.source === 'lark' && Boolean(groupKeyForSession(session));

      const reversed = [...sessions].reverse();
      const usableMatch = reversed.find(item =>
        matchesTopicSession(item)
        && !item.archivedAt
        && !['failed', 'stopped'].includes(item.state)
      );
      if (usableMatch) {
        const matchedGroupKey = groupKeyForSession(usableMatch);
        return {
          rootMessageId: defaultRootMessageId,
          threadId,
          sessionId: usableMatch.id,
          ...(matchedGroupKey ? { groupKey: matchedGroupKey } : {})
        };
      }
      const historicalMatch = reversed.find(matchesTopicSession);
      if (historicalMatch) {
        const matchedGroupKey = groupKeyForSession(historicalMatch);
        return {
          rootMessageId: defaultRootMessageId,
          threadId,
          ...(matchedGroupKey ? { groupKey: matchedGroupKey } : {})
        };
      }
    }

    return undefined;
  }

  private async saveAutoMainThread(appId: string, keys: string[], binding: AutoMainThreadBinding) {
    const uniqueKeys = [...new Set(keys.map(key => key.trim()).filter(Boolean))];
    for (const key of uniqueKeys) {
      this.autoMainThreads.set(`${appId}:${key}`, binding);
      if (this.autoMainThreads.size > 5_000) this.autoMainThreads.delete(this.autoMainThreads.keys().next().value!);
      if (this.cardMappings && binding.sessionId) {
        try {
          await this.cardMappings.save({
            id: `${larkMainThreadChannel(appId)}:${key}`,
            channel: larkMainThreadChannel(appId),
            externalId: key,
            sessionId: binding.sessionId,
            extra: JSON.stringify(binding),
            createdAt: new Date().toISOString()
          });
        } catch (error) {
          this.log.warn({ error, appId, key, sessionId: binding.sessionId }, '持久化飞书主对话流自动话题绑定失败');
        }
      }
    }
  }

  /** 查找当前聊天对应的主会话（用于侧边会话关联父会话上下文，不新建主会话）。 */
  private async findParentSessionForSideChat(
    config: StoredLarkConfig,
    event: LarkMessageEvent,
    parentGroupKey: string,
    parentSourceId: string
  ): Promise<Session | undefined> {
    if (this.cardMappings) {
      try {
        const handover = await this.resolveHandoverForChat(config.appId, event.chatId);
        if (handover?.sessionId) {
          const existing = await this.runtime.getSession(handover.sessionId);
          if (existing && !existing.archivedAt) return existing;
        }
      } catch { /* ignore */ }
    }
    const parentGroup = this.groups.get(parentGroupKey);
    const candidateId = parentGroup?.boundSessionId ?? parentGroup?.sessionId;
    if (candidateId) {
      const existing = await this.runtime.getSession(candidateId);
      if (existing && !existing.archivedAt) return existing;
    }
    if (this.runtime.listSessions) {
      const sessions = await this.runtime.listSessions();
      const matched = [...sessions].reverse().find(item => item.source === 'lark'
        && item.sourceId === parentSourceId
        && !item.archivedAt);
      if (matched) return matched;
    }
    return undefined;
  }

  /**
   * 按 SideChatConfig 创建飞书侧边会话并绑定话题。
   * 复用与网页端完全一致的「侧边会话」模型（source: 'side-chat' + buildSideSessionSeed）。
   */
  private async sideChatSessionFor(task: LarkTask): Promise<Session> {
    const { group, event, config, sideChat } = task;
    if (!sideChat) throw new Error('Missing sideChat context');
    if (group.boundSessionId) {
      const existing = await this.runtime.getSession(group.boundSessionId);
      if (existing && !existing.archivedAt && !['failed', 'stopped'].includes(existing.state)) return existing;
    }
    const parentSession = await this.findParentSessionForSideChat(config, event, sideChat.parentGroupKey, sideChat.parentSourceId);
    const projectBinding = this.projectContext
      ? await this.projectContext.bindings.getBinding(config.appId, event.chatId).catch(() => undefined)
      : undefined;
    const sideConfig = sideChat.config;

    let agentId: string | undefined;
    let model: string | undefined;
    let reasoningEffort: string | undefined;

    if (sideConfig.targetMode === 'custom_agent' && sideConfig.agentId?.trim()) {
      const targetId = sideConfig.agentId.trim();
      const availableAgents = this.runtime.listAgents ? await this.runtime.listAgents() : undefined;
      const available = !availableAgents || availableAgents.some(agent => agent.id === targetId && !agent.disabled);
      if (available) {
        agentId = targetId;
        model = sideConfig.model?.trim() || undefined;
        reasoningEffort = sideConfig.reasoningEffort?.trim() || undefined;
      }
    }

    if (!agentId) {
      if (parentSession && (!projectBinding || parentSession.cwd === projectBinding.cwd)) {
        agentId = parentSession.agentId;
        model = parentSession.model;
        reasoningEffort = parentSession.reasoningEffort;
      } else if (projectBinding) {
        let boundProjectDefaultAgentId: string | undefined;
        if (!projectBinding.defaultAgentId && this.runtime.listProjects) {
          const projects = await this.runtime.listProjects().catch(() => []);
          boundProjectDefaultAgentId = projects.find(p => p.cwd === projectBinding.cwd)?.defaultAgentId ?? undefined;
        }
        agentId = projectBinding.defaultAgentId?.trim() || boundProjectDefaultAgentId?.trim() || config.defaultAgentId;
        const agentIsBotDefault = !config.defaultAgentId || agentId === config.defaultAgentId;
        model = agentIsBotDefault ? config.defaultModel : undefined;
        reasoningEffort = agentIsBotDefault ? config.defaultReasoningEffort : undefined;
      } else {
        agentId = parentSession?.agentId ?? config.defaultAgentId;
        model = parentSession ? parentSession.model : config.defaultModel;
        reasoningEffort = parentSession ? parentSession.reasoningEffort : config.defaultReasoningEffort;
      }
    }
    if (!agentId) throw new Error('尚未配置默认 Agent，请先在设置中配置飞书默认 Agent 或侧边对话目标 Agent');

    const cwd = projectBinding?.cwd ?? parentSession?.cwd ?? config.workspace;
    if (projectBinding && config.hardGateEnabled && cwd) {
      await this.ensureProjectHardGateHookReady(agentId, cwd);
    }
    const session = await this.runtime.start({
      agentId,
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(parentSession ? { systemPrompt: buildSideSessionSeed(parentSession.id) } : {}),
      permissionMode: 'full-trust',
      source: 'side-chat',
      sourceId: parentSession ? parentSession.id : sideChat.parentSourceId
    });
    group.boundSessionId = session.id;
    group.sessionId = session.id;
    await this.saveSideChatThread(config.appId, [sideChat.triggerRootId, ...(event.threadId ? [event.threadId] : [])], session.id);
    return session;
  }

  async handle(event: LarkMessageEvent, config: StoredLarkConfig) {
    if (this.stopped || this.handledMessages.has(event.messageId)) return;
    // 防自激循环：本机器人发出的任何消息（全轮次同步卡片/文本、group send 等）绝不可反向唤醒自己。
    if (this.botOpenId && event.senderOpenId && event.senderOpenId === this.botOpenId) return;
    if (this.turnTracker?.isOutboundMessage(event.messageId)) return;

    // 唤醒判定以 open_id 为主（机器人被 @ 时飞书回调给的也是 open_id），
    // 并兼容极端情况下携带 app_id 的形态。@ 唤不醒时先看下面那条日志里的原始 mentions。
    const mentionsBot = event.mentions.some(mention => this.isSelfMention(config, mention));
    // 先查是否处于机器人已开启的侧聊话题中：在群聊侧聊话题下直接追问（且没有 @ 别人）时自动唤醒，无需每次再 @ 或敲 /btw。
    const existingSideThread = await this.lookupSideChatThread(config.appId, event);
    const inSideChatFollowUp = Boolean(existingSideThread) && (event.chatType === 'p2p' || mentionsBot || event.mentions.length === 0);
    let shouldWake = event.chatType === 'p2p' || (event.chatType === 'group' && mentionsBot) || inSideChatFollowUp;

    // 群聊正则自动唤起：当消息未直接 @ 本机器人时，匹配对应 botId + chatId 的已启用正则规则。
    // 若同一消息已经 @ 了本机器人（shouldWake 已为 true），直接走常规 @ 路径且只触发一轮，避免重复唤起。
    let resolvedInboundContentPromise: Promise<{ content: string; rawFetchFailed: boolean }> | undefined;
    const getResolvedInboundContent = () => {
      if (!resolvedInboundContentPromise) {
        resolvedInboundContentPromise = resolveInboundInteractiveContent(event, this.service, {
          log: this.log,
          appId: config.appId
        });
      }
      return resolvedInboundContentPromise;
    };

    let matchedRegex: Awaited<ReturnType<typeof claimRealtimeLarkRegexTrigger>>;
    let regexParsedText = '';
    if (
      !shouldWake
      && !this.stopped
      && !this.handledMessages.has(event.messageId)
      && event.chatType === 'group'
      && this.configRepository
    ) {
      const isSelfBot = Boolean(this.botOpenId && event.senderOpenId === this.botOpenId);
      if (!isSelfBot) {
        try {
          const inbound = await getResolvedInboundContent();
          const quickParsed = await parseLarkMessageContent(event.messageType, inbound.content, {
            messageId: event.messageId,
            omitDowngradedCardHint: true
          });
          regexParsedText = renderPromptMentions(quickParsed.text, event.mentions, mention => this.isSelfMention(config, mention)).trim();
          matchedRegex = await claimRealtimeLarkRegexTrigger(this.configRepository, {
            botId: config.appId,
            chatId: event.chatId,
            messageId: event.messageId,
            messageText: regexParsedText,
            ...(event.senderOpenId ? { senderOpenId: event.senderOpenId } : {}),
            ...(event.senderType ? { senderType: event.senderType } : {}),
            ...(event.threadId ? { threadId: event.threadId } : {}),
            ...(event.rootId ? { rootId: event.rootId } : {}),
            isSelfBot,
            resolveExistingThreadSession: () => this.resolveExistingGroupThreadSession(config, event, existingSideThread),
            onSenderSkipped: skipped => {
              this.log.info(
                {
                  event: 'lark_regex_trigger_skipped',
                  reason: skipped.reason,
                  appId: config.appId,
                  chatId: event.chatId,
                  messageId: event.messageId,
                  ruleId: skipped.rule.id,
                  ruleName: skipped.rule.name,
                  senderOpenId: event.senderOpenId,
                  senderType: event.senderType,
                  senderPolicy: skipped.rule.senderPolicy
                },
                '飞书群消息命中正则规则，但发送人不在规则指定成员名单中，已静默跳过'
              );
            }
          });
          if (matchedRegex) {
            shouldWake = true;
            this.log.info(
              { messageId: event.messageId, chatId: event.chatId, appId: config.appId, ruleId: matchedRegex.rule.id, ruleName: matchedRegex.rule.name, replyMode: matchedRegex.rule.replyMode },
              '飞书群消息命中正则规则，自动唤起机器人'
            );
          }
        } catch (error) {
          this.log.warn({ error, messageId: event.messageId, chatId: event.chatId, appId: config.appId }, '检测飞书群聊正则监听规则失败');
        }
      }
    }

    // 飞书智能值守（Watch）规则匹配：未直接 @ 且未命中正则规则时，按廉价条件优先 -> 可选 LLM 精判 -> 双上限上下文执行。
    let matchedWatch: (WatchIncomingDispatchPlan & { messagePreview: string; senderName?: string }) | undefined;
    if (
      !shouldWake
      && !matchedRegex
      && !this.stopped
      && !this.handledMessages.has(event.messageId)
      && event.chatType === 'group'
      && this.watchService
    ) {
      const isSelfBot = Boolean(this.botOpenId && event.senderOpenId === this.botOpenId);
      if (!isSelfBot) {
        try {
          const inbound = await getResolvedInboundContent();
          const quickParsed = regexParsedText
            ? { text: regexParsedText }
            : await parseLarkMessageContent(event.messageType, inbound.content, {
                messageId: event.messageId,
                omitDowngradedCardHint: true
              });
          const watchText = renderPromptMentions(quickParsed.text, event.mentions, mention => this.isSelfMention(config, mention)).trim();
          const cardFields = event.messageType === 'interactive'
            ? await extractCardFields(inbound.content, event.messageType, watchText)
            : undefined;
          let senderName: string | undefined;
          if (event.senderOpenId && event.senderType !== 'app' && event.senderType !== 'bot') {
            senderName = await this.service.getUserName(event.senderOpenId).catch(() => undefined);
          }
          const chatName = (await this.resolveCurrentChatName(config, event)) || event.chatId;
          const plan = await this.watchService.evaluateIncomingMessage({
            botId: config.appId,
            chatId: event.chatId,
            chatName,
            message: {
              messageId: event.messageId,
              chatId: event.chatId,
              msgType: event.messageType,
              text: watchText,
              rawContent: inbound.content,
              ...(event.senderOpenId ? { senderId: event.senderOpenId } : {}),
              ...(senderName ? { senderName } : {}),
              ...(event.senderType ? { senderType: event.senderType } : {}),
              createTimeMs: parseLarkCreateTimeMs(event.createTime) ?? Date.now(),
              createTimeRaw: event.createTime,
              ...(event.threadId ? { threadId: event.threadId } : {}),
              ...(event.rootId ? { rootId: event.rootId } : {}),
              ...(event.parentId ? { parentId: event.parentId } : {}),
              ...(cardFields ? { cardFields } : {})
            },
            larkService: this.service
          });
          if (plan) {
            if (plan.rule.reply === 'none') {
              // 「只记录不回复」模式：纯感知建档，不发群消息打扰。
              this.handledMessages.add(event.messageId);
              await this.watchService.recordHit({
                ruleId: plan.rule.id,
                ruleName: plan.rule.name,
                botId: config.appId,
                chatId: event.chatId,
                messageId: event.messageId,
                senderId: event.senderOpenId,
                senderName,
                messagePreview: watchText.slice(0, 120),
                matchedSummary: plan.matchedSummary,
                llmReason: plan.llmVerdict?.reason,
                llmConfidence: plan.llmVerdict?.confidence,
                injectedContextCount: plan.contextWindow.injectedCount,
                ambientContextCount: plan.contextWindow.ambientInjectedCount,
                oldestInjectedAgeSeconds: plan.contextWindow.oldestInjectedAgeSeconds,
                quotedParentExempt: plan.contextWindow.quotedParentExempt,
                replyPolicy: 'none',
                status: 'recorded_only'
              });
              plan.releaseSlot();
              this.log.info(
                { messageId: event.messageId, chatId: event.chatId, appId: config.appId, ruleId: plan.rule.id },
                '飞书群消息命中智能值守规则（只记录不回复模式）'
              );
              return;
            }
            matchedWatch = { ...plan, messagePreview: watchText.slice(0, 120), ...(senderName ? { senderName } : {}) };
            shouldWake = true;
            this.log.info(
              { messageId: event.messageId, chatId: event.chatId, appId: config.appId, ruleId: plan.rule.id, reply: plan.rule.reply },
              '飞书群消息命中智能值守规则，自动唤起机器人'
            );
          }
        } catch (error) {
          this.log.warn({ error, messageId: event.messageId, chatId: event.chatId, appId: config.appId }, '评估飞书智能值守规则失败');
        }
      }
    }

    // 单人群聊（群内只有 1 名人类成员，不含机器人）且未 @ 别人时，默认免 @ 自动响应（可通过 `soloGroupAutoWake: false` 关闭）；群内超过 1 人自动关闭。
    if (
      !shouldWake
      && config.soloGroupAutoWake !== false
      && !this.stopped
      && !this.handledMessages.has(event.messageId)
      && event.chatType === 'group'
      && event.mentions.length === 0
      && (!event.senderType || event.senderType === 'user')
    ) {
      if (await this.isSoloUserGroup(config, event.chatId)) {
        shouldWake = true;
        this.log.info({ messageId: event.messageId, chatId: event.chatId, appId: config.appId }, '单人群聊免 @ 自动唤醒');
      }
    }
    if (event.chatType === 'group' && !shouldWake && event.mentions.length) {
      // 有 @ 却没命中本机器人：多数是正常的（@ 的是别人），但也是「@ 不醒」类问题的第一现场。
      this.log.info({ messageId: event.messageId, chatId: event.chatId, appId: config.appId, botOpenId: this.botOpenId, mentions: event.mentions }, '飞书消息含 @ 但未命中本机器人，跳过');
    }
    if (this.stopped || !shouldWake || this.handledMessages.has(event.messageId)) {
      if (matchedWatch) {
        matchedWatch.releaseSlot();
      }
      if (matchedRegex?.claim && matchedRegex.claim.status === 'pending') {
        void releaseLarkRegexThreadClaim(this.configRepository, {
          botId: config.appId,
          chatId: event.chatId,
          claimId: matchedRegex.claim.id,
          triggerMessageId: event.messageId
        });
      }
      return;
    }
    // 先标记已处理，避免异步解析期间同一条消息被重复入队。
    this.handledMessages.add(event.messageId);
    if (this.handledMessages.size > 5_000) this.handledMessages.delete(this.handledMessages.values().next().value!);

    const sideChatConfig = await readSideChatConfig(this.configRepository);
    const mainScopeId = larkGroupScopeId(event, config.groupSessionScope);
    const mainGroupKey = larkGroupKey(event, config.groupSessionScope);

    // 轻量检测消息正文是否命中侧边对话触发前缀（默认 /btw），不阻塞主会话队列。
    let matchedNewSideChat = false;
    if (!matchedRegex && !existingSideThread && sideChatConfig.btwEnabled) {
      try {
        const inbound = await getResolvedInboundContent();
        const quickParsed = await parseLarkMessageContent(event.messageType, inbound.content, {
          messageId: event.messageId,
          omitDowngradedCardHint: true
        });
        const quickText = renderPromptMentions(quickParsed.text, event.mentions, mention => this.isSelfMention(config, mention)).trim();
        matchedNewSideChat = matchSideChatTrigger(quickText, sideChatConfig.triggerPrefix).matched;
      } catch { /* 解析失败按普通消息处理 */ }
    }

    const triggerRootId = event.rootId?.trim() || event.messageId;
    const isSideChat = !matchedRegex && (Boolean(existingSideThread) || matchedNewSideChat);

    // 显式 @ 续聊桥接（#35）：当用户在正则首次自动唤起的话题内显式 @ 机器人追问时，
    // 按 rootId / threadId 查回持久化话题归属，复用同一会话并继续在话题内回复（重启后也生效）。
    const existingRegexThread = !isSideChat
      && !matchedRegex
      && event.chatType === 'group'
      && mentionsBot
      && this.configRepository
      && (event.threadId?.trim() || event.rootId?.trim())
      ? await findLarkRegexThreadClaim(this.configRepository, {
          botId: config.appId,
          chatId: event.chatId,
          ...(event.threadId?.trim() ? { threadId: event.threadId.trim() } : {}),
          ...(event.rootId?.trim() ? { rootId: event.rootId.trim() } : {}),
          includePending: true,
          backfillThreadId: true,
          origin: 'regex'
        })
      : undefined;
    const continueRegexThread = existingRegexThread?.replyMode === 'thread' ? existingRegexThread : undefined;

    const matchedRegexRootId = matchedRegex
      ? (matchedRegex.claim?.rootMessageId || event.rootId?.trim() || event.messageId)
      : undefined;
    const reuseExplicitGroupKey = matchedRegex?.rule.replyMode === 'thread'
      && matchedRegex.claim?.origin === 'explicit'
      && matchedRegex.claim.groupKey
      && !matchedRegex.claim.groupKey.includes(':turn:')
      && !matchedRegex.claim.groupKey.endsWith(':handover')
      ? matchedRegex.claim.groupKey
      : undefined;
    const regexGroupKey = matchedRegex
      ? (matchedRegex.rule.replyMode === 'thread'
          ? (reuseExplicitGroupKey ?? `${event.chatId}:regex-thread:${matchedRegexRootId}`)
          : mainGroupKey)
      : continueRegexThread
        ? `${event.chatId}:regex-thread:${continueRegexThread.rootMessageId}`
        : undefined;
    const watchGroupKey = matchedWatch
      ? `watch:${event.chatId}:${matchedWatch.correlationKey}`
      : undefined;
    let resolvedHandover: Awaited<ReturnType<LarkMessageCoordinator['resolveHandoverForChat']>> | undefined;
    if (!isSideChat && !matchedRegex && !matchedWatch && !continueRegexThread && this.cardMappings) {
      // 「托管给机器人」：每次入站均核对最新绑定（含主会话血缘自愈），
      // 避免内存缓存停留在已退休旧主会话导致该群静默退化成普通群。
      try {
        resolvedHandover = await this.resolveHandoverForChat(config.appId, event.chatId);
      } catch (error) {
        this.log.warn({ error, appId: config.appId, chatId: event.chatId }, '读取托管绑定失败，按普通会话处理');
      }
    }
    const handoverForceMainThread = event.chatType === 'group' && Boolean(resolvedHandover);

    // 普通群主对话流 @ 触发自动新建话题回复与后续话题内追问桥接（Issue #165）：
    // - 优先级严守边界：私聊、已有话题、侧聊（/btw）、正则规则、值守规则与托管群均优先于此配置；
    // - 已有话题内追问：无论当前机器人开关是 direct 还是 thread，只要命中历史自动建话题映射就稳定续聊同一会话；
    // - 普通群主对话流无 thread_id 且配置为 thread：强制以 reply_in_thread: true 建话题，并将上下文切到话题维度（per_turn 除外）。
    let autoMainReplyThread = false;
    let autoMainThreadRootId: string | undefined;
    let autoMainThreadGroupKey: string | undefined;
    let existingAutoMainThread: AutoMainThreadBinding | undefined;
    const isOrdinaryGroupTrigger = event.chatType === 'group'
      && !isSideChat
      && !matchedRegex
      && !matchedWatch
      && !continueRegexThread
      && !resolvedHandover;
    if (isOrdinaryGroupTrigger) {
      const inboundThreadId = event.threadId?.trim();
      if (inboundThreadId) {
        if (config.groupSessionScope !== 'per_turn') {
          existingAutoMainThread = await this.lookupAutoMainThread(config.appId, event);
          if (existingAutoMainThread) {
            autoMainThreadRootId = existingAutoMainThread.rootMessageId;
            autoMainThreadGroupKey = `${event.chatId}:main-thread:${autoMainThreadRootId}`;
            if (existingAutoMainThread.sessionId && existingAutoMainThread.threadId !== inboundThreadId) {
              const updatedBinding: AutoMainThreadBinding = {
                ...existingAutoMainThread,
                threadId: inboundThreadId
              };
              void this.saveAutoMainThread(config.appId, [autoMainThreadRootId, inboundThreadId], updatedBinding);
            }
          }
        }
      } else if (config.groupMainReplyMode === 'thread') {
        autoMainReplyThread = true;
        if (config.groupSessionScope !== 'per_turn') {
          autoMainThreadRootId = event.messageId;
          autoMainThreadGroupKey = `${event.chatId}:main-thread:${autoMainThreadRootId}`;
          const memKey = `${config.appId}:${autoMainThreadRootId}`;
          if (!this.autoMainThreads.has(memKey)) {
            this.autoMainThreads.set(memKey, { rootMessageId: autoMainThreadRootId, chatId: event.chatId });
            if (this.autoMainThreads.size > 5_000) this.autoMainThreads.delete(this.autoMainThreads.keys().next().value!);
          }
        }
      }
    }

    const groupKey = isSideChat
      ? `side-chat:${event.chatId}:${existingSideThread ? existingSideThread.key : triggerRootId}`
      : (watchGroupKey ?? regexGroupKey ?? (resolvedHandover ? `${event.chatId}:handover` : (autoMainThreadGroupKey ?? mainGroupKey)));
    const knownExplicitThreadTurn = !matchedRegex
      && !continueRegexThread
      && event.chatType === 'group'
      && Boolean(this.configRepository)
      && Boolean(event.threadId?.trim() || isSideChat || autoMainReplyThread || matchedWatch?.rule.reply === 'thread');
    const explicitThreadRootId = autoMainThreadRootId
      || (event.threadId?.trim() ? (event.rootId?.trim() || event.messageId) : event.messageId);
    const shareableExplicitGroupKey = !resolvedHandover
      && !groupKey.includes(':turn:')
      && !groupKey.endsWith(':handover')
      ? groupKey
      : undefined;
    let explicitThreadClaim: LarkTask['explicitThreadClaim'];
    if (knownExplicitThreadTurn && this.configRepository) {
      try {
        const reservation = await reserveExplicitLarkThreadClaim(this.configRepository, {
          botId: config.appId,
          chatId: event.chatId,
          rootMessageId: explicitThreadRootId,
          ...(event.threadId?.trim() ? { threadId: event.threadId.trim() } : {}),
          triggerMessageId: event.messageId,
          ...(shareableExplicitGroupKey ? { groupKey: shareableExplicitGroupKey } : {})
        });
        if (reservation) {
          explicitThreadClaim = {
            claimId: reservation.claim.id,
            rootMessageId: reservation.claim.rootMessageId,
            reserved: reservation.reserved,
            ...(shareableExplicitGroupKey ? { groupKey: shareableExplicitGroupKey } : {})
          };
        }
      } catch (error) {
        this.log.warn({ error, messageId: event.messageId, chatId: event.chatId, appId: config.appId }, '预占飞书显式话题去重占位失败');
      }
    }
    const group = this.groups.get(groupKey) ?? { tail: Promise.resolve() };
    if (existingSideThread) {
      group.boundSessionId = existingSideThread.sessionId;
      // 追问消息带了新的 threadId 时顺便补记，确保后续按 threadId 也能命中。
      if (event.threadId?.trim()) {
        void this.saveSideChatThread(config.appId, [existingSideThread.key, event.threadId.trim()], existingSideThread.sessionId);
      }
    } else if (matchedWatch?.rule.correlation === 'fixed_session' && matchedWatch.rule.fixedSessionId) {
      group.boundSessionId = matchedWatch.rule.fixedSessionId;
    } else if (continueRegexThread?.sessionId) {
      group.boundSessionId = continueRegexThread.sessionId;
    } else if (resolvedHandover) {
      if (group.boundSessionId !== resolvedHandover.sessionId) {
        group.boundSessionId = resolvedHandover.sessionId;
        group.sessionId = undefined;
        group.sessionConfigKey = undefined;
        if (group.staticPrompt && group.staticPrompt.sessionId !== resolvedHandover.sessionId) {
          group.staticPrompt = undefined;
        }
      }
      if (resolvedHandover.migratedFromSessionId) {
        this.rebindHandoverSession({
          fromSessionIds: [resolvedHandover.migratedFromSessionId],
          toSessionId: resolvedHandover.sessionId,
          chatIds: [event.chatId]
        });
      }
    }

    const task: LarkTask = {
      id: event.messageId,
      group,
      event,
      prompt: '',
      resources: [],
      config,
      state: 'queued',
      events: [],
      turn: 0,
      ...(isSideChat || matchedRegex?.rule.replyMode === 'thread' || matchedWatch?.rule.reply === 'thread' || Boolean(continueRegexThread) || autoMainReplyThread ? { forceReplyInThread: true } : {}),
      ...(autoMainReplyThread ? { autoMainReplyThread: true } : {}),
      ...(autoMainThreadRootId ? { autoMainThreadRootId } : {}),
      ...(existingAutoMainThread?.sessionId ? { preferredSessionId: existingAutoMainThread.sessionId } : {}),
      ...(existingAutoMainThread?.configKey ? { preferredSessionConfigKey: existingAutoMainThread.configKey } : {}),
      ...(handoverForceMainThread ? { handoverForceMainThread: true } : {}),
      ...(explicitThreadClaim ? { explicitThreadClaim } : {}),
      ...(continueRegexThread ? { continueRegexThread: true } : {}),
      ...(matchedRegex?.existingSessionId && matchedRegex.rule.replyMode === 'thread'
        ? { regexExistingSessionId: matchedRegex.existingSessionId }
        : {}),
      ...(matchedWatch ? {
        watchTrigger: matchedWatch,
        ...(matchedWatch.rule.ackEmoji?.trim() ? { skipReaction: true } : {})
      } : {}),
      ...(matchedRegex ? {
        regexTrigger: {
          ruleId: matchedRegex.rule.id,
          ruleName: matchedRegex.rule.name,
          chatName: matchedRegex.rule.chatName,
          pattern: matchedRegex.rule.pattern,
          flags: matchedRegex.rule.flags,
          replyMode: matchedRegex.rule.replyMode,
          promptTemplate: matchedRegex.rule.promptTemplate,
          matchedText: matchedRegex.matchedText,
          messagePreview: regexParsedText.slice(0, 120),
          triggerType: 'realtime',
          allowBotSender: !matchedRegex.rule.ignoreBotMessages,
          senderPolicy: matchedRegex.rule.senderPolicy,
          allowedSenderIds: matchedRegex.rule.allowedSenderIds,
          ignoredSenderIds: matchedRegex.rule.ignoredSenderIds,
          rateLimitMaxPerMinute: effectiveRegexRateLimitMaxPerMinute(matchedRegex.rule),
          ...(matchedRegex.claim?.id ? { claimId: matchedRegex.claim.id } : {}),
          ...(matchedRegexRootId ? { rootMessageId: matchedRegexRootId } : {})
        }
      } : {}),
      ...(matchedNewSideChat ? {
        sideChat: {
          parentGroupKey: mainGroupKey,
          parentSourceId: larkSourceId(config, event.chatId, event.chatType, mainScopeId),
          triggerRootId,
          config: sideChatConfig
        }
      } : {})
    };
    this.tasks.set(task.id, task);
    if (this.tasks.size > 5_000) this.tasks.delete(this.tasks.keys().next().value!);
    const stripSideChatTriggerPrefix = isSideChat && sideChatConfig.btwEnabled ? sideChatConfig.triggerPrefix : undefined;
    group.tail = group.tail.then(async () => {
      if (this.stopped) return;
      const parsed = await parsePrompt(event, mention => this.isSelfMention(config, mention), this.service, {
        log: this.log,
        appId: config.appId,
        canUseGroupMessage: config.groupToolsEnabled,
        resolveContent: getResolvedInboundContent,
        ...(stripSideChatTriggerPrefix ? { stripSideChatTriggerPrefix } : {}),
        ...(isSideChat ? { skipThreadRoot: true } : {})
      });
      if (task.watchTrigger) {
        task.prompt = task.watchTrigger.prompt;
      } else if (task.regexTrigger) {
        let senderName = task.regexTrigger.senderName;
        if (!senderName && event.senderOpenId && event.senderType !== 'app' && event.senderType !== 'bot') {
          senderName = await this.service.getUserName(event.senderOpenId).catch(() => undefined);
          if (senderName) task.regexTrigger.senderName = senderName;
        }
        const chatName = task.regexTrigger.chatName && task.regexTrigger.chatName !== event.chatId
          ? task.regexTrigger.chatName
          : (await this.resolveCurrentChatName(config, event)) || event.chatId;
        task.regexTrigger.chatName = chatName;
        const messageText = parsed.prompt || regexParsedText;
        task.regexTrigger.messagePreview = messageText.slice(0, 120);
        task.prompt = buildRegexTriggerPrompt({
          promptTemplate: task.regexTrigger.promptTemplate,
          chatName,
          chatId: event.chatId,
          botName: config.name ?? config.appId,
          botId: config.appId,
          ruleName: task.regexTrigger.ruleName,
          pattern: task.regexTrigger.pattern,
          flags: task.regexTrigger.flags,
          replyMode: task.regexTrigger.replyMode,
          ...(senderName ? { senderName } : {}),
          ...(event.senderOpenId ? { senderId: event.senderOpenId } : {}),
          messageId: event.messageId,
          ...(event.createTime ? { messageTime: event.createTime } : {}),
          messageText,
          matchedText: task.regexTrigger.matchedText,
          triggerType: 'realtime'
        });
      } else {
        task.prompt = parsed.prompt;
        task.rawUserText = parsed.rawText;
      }
      task.resources = parsed.resources;
      await this.runTurn(task);
      if (task.watchTrigger) {
        // Watch Case 首轮 429 自动热备（严格遵守「无工具调用副作用」与 maxFailovers 护栏）
        if (task.watchFailover && this.watchRouting) {
          while (task.state === 'failed') {
            const errText = task.failureReason
              || task.events
                .filter(item => item.type === 'error')
                .map(item => String((item.data as { message?: unknown })?.message ?? ''))
                .join(' ');
            const rateLimit = classifyQuotaOrRateLimitError(errText);
            if (!rateLimit.matched) break;
            this.watchRouting.recordRateLimit(task.watchFailover.currentTarget, errText);
            const hasSideEffects = task.events.some(
              item => item.type === 'tool_call' || item.type === 'tool_result' || item.type === 'permission_request'
            );
            if (hasSideEffects || task.watchFailover.failoverCount >= task.watchFailover.resolved.maxFailovers) {
              break;
            }
            const next = task.watchFailover.resolved.fallbackCandidates.find(
              candidate => !task.watchFailover!.triedKeys.has(routingTargetKey(candidate.agentId, candidate.model))
            );
            if (!next) break;
            const prevLabel = formatRoutingTargetLabel(task.watchFailover.currentTarget);
            task.watchFailover.triedKeys.add(routingTargetKey(next.agentId, next.model));
            task.watchFailover.failoverCount += 1;
            task.watchFailover.currentTarget = {
              agentId: next.agentId,
              ...(next.model ? { model: next.model } : {}),
              ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : {})
            };
            group.sessionId = undefined;
            group.sessionConfigKey = undefined;
            task.sessionId = undefined;
            task.failureReason = undefined;
            task.events = [];
            task.state = 'queued';
            this.log.warn(
              { ruleId: task.watchTrigger.rule.id, chatId: event.chatId, code: rateLimit.code ?? 'HTTP_429', from: prevLabel, to: next.label },
              '飞书值守 Case 会话首轮触发 429/限流，自动切换至热备重试'
            );
            await this.runTurn(task);
          }
          if (task.state === 'completed') {
            this.watchRouting.recordSuccess(task.watchFailover.currentTarget);
          }
        }
        try {
          await this.watchService?.recordHit({
            ruleId: task.watchTrigger.rule.id,
            ruleName: task.watchTrigger.rule.name,
            botId: config.appId,
            chatId: event.chatId,
            messageId: event.messageId,
            ...(task.sessionId ? { sessionId: task.sessionId } : {}),
            ...(task.cardMessageId ? { cardMessageId: task.cardMessageId } : {}),
            ...(event.senderOpenId ? { senderId: event.senderOpenId } : {}),
            ...(task.watchTrigger.senderName ? { senderName: task.watchTrigger.senderName } : {}),
            messagePreview: task.watchTrigger.messagePreview,
            matchedSummary: task.watchTrigger.matchedSummary,
            ...(task.watchTrigger.llmVerdict?.reason ? { llmReason: task.watchTrigger.llmVerdict.reason } : {}),
            ...(task.watchTrigger.llmVerdict?.confidence !== undefined ? { llmConfidence: task.watchTrigger.llmVerdict.confidence } : {}),
            injectedContextCount: task.watchTrigger.contextWindow.injectedCount,
            ambientContextCount: task.watchTrigger.contextWindow.ambientInjectedCount,
            oldestInjectedAgeSeconds: task.watchTrigger.contextWindow.oldestInjectedAgeSeconds,
            quotedParentExempt: task.watchTrigger.contextWindow.quotedParentExempt,
            replyPolicy: task.watchTrigger.rule.reply,
            status: task.state === 'failed' ? 'failed' : 'triggered',
            ...(task.failureReason ? { error: task.failureReason } : {})
          });
        } finally {
          task.watchTrigger.releaseSlot();
        }
      } else if (task.regexTrigger) {
        if (task.silentSkip) {
          if (task.regexTrigger.claimId) {
            await releaseLarkRegexThreadClaim(this.configRepository, {
              botId: config.appId,
              chatId: event.chatId,
              claimId: task.regexTrigger.claimId,
              triggerMessageId: event.messageId
            });
          }
        } else {
          const failedBeforeSession = task.state === 'failed' && !task.sessionId;
          if (failedBeforeSession && task.regexTrigger.claimId) {
            await releaseLarkRegexThreadClaim(this.configRepository, {
              botId: config.appId,
              chatId: event.chatId,
              claimId: task.regexTrigger.claimId,
              triggerMessageId: event.messageId
            });
          } else {
            await finalizeLarkRegexThreadClaim(this.configRepository, {
              ...(task.regexTrigger.claimId ? { claimId: task.regexTrigger.claimId } : {}),
              ruleId: task.regexTrigger.ruleId,
              botId: config.appId,
              chatId: event.chatId,
              replyMode: task.regexTrigger.replyMode,
              rootMessageId: task.regexTrigger.rootMessageId || event.rootId?.trim() || event.messageId,
              ...(event.threadId?.trim() ? { threadId: event.threadId.trim() } : {}),
              triggerMessageId: event.messageId,
              ...(task.sessionId ? { sessionId: task.sessionId } : {}),
              ...(task.cardMessageId ? { cardMessageId: task.cardMessageId } : {})
            });
          }
          await recordLarkRegexTriggerHit(this.configRepository, {
            ruleId: task.regexTrigger.ruleId,
            botId: config.appId,
            chatId: event.chatId,
            messageId: event.messageId,
            ...(task.sessionId ? { sessionId: task.sessionId } : {}),
            ...(task.cardMessageId ? { cardMessageId: task.cardMessageId } : {}),
            matchedText: task.regexTrigger.matchedText,
            ...(task.regexTrigger.senderName ? { senderName: task.regexTrigger.senderName } : {}),
            messagePreview: task.regexTrigger.messagePreview,
            triggerType: 'realtime',
            status: task.state === 'failed' ? 'failed' : 'triggered',
            ...(task.failureReason ? { error: task.failureReason } : {})
          });
        }
      }
      if (!task.regexTrigger && !task.continueRegexThread && event.chatType === 'group' && this.configRepository) {
        if (task.explicitThreadClaim && !task.sessionId) {
          if (task.explicitThreadClaim.reserved) {
            await releaseLarkRegexThreadClaim(this.configRepository, {
              botId: config.appId,
              chatId: event.chatId,
              claimId: task.explicitThreadClaim.claimId,
              triggerMessageId: event.messageId
            });
          }
        } else if (task.sessionId && (task.explicitThreadClaim || event.threadId?.trim())) {
          const reusableSessionId = task.sessionSource !== 'assistant-main' ? task.sessionId : undefined;
          const resolvedRootId = task.explicitThreadClaim?.rootMessageId
            || task.autoMainThreadRootId
            || (event.threadId?.trim() ? (event.rootId?.trim() || event.messageId) : event.messageId);
          await finalizeExplicitLarkThreadClaim(this.configRepository, {
            ...(task.explicitThreadClaim?.claimId ? { claimId: task.explicitThreadClaim.claimId } : {}),
            botId: config.appId,
            chatId: event.chatId,
            rootMessageId: resolvedRootId,
            ...(event.threadId?.trim() ? { threadId: event.threadId.trim() } : {}),
            triggerMessageId: event.messageId,
            ...(reusableSessionId ? { sessionId: reusableSessionId } : {}),
            ...(task.cardMessageId ? { cardMessageId: task.cardMessageId } : {}),
            ...(task.explicitThreadClaim?.groupKey ? { groupKey: task.explicitThreadClaim.groupKey } : {})
          });
        }
      }
    }).catch(error => {
      if (task.watchTrigger) {
        task.watchTrigger.releaseSlot();
      }
      if (task.regexTrigger?.claimId && !task.sessionId) {
        void releaseLarkRegexThreadClaim(this.configRepository, {
          botId: config.appId,
          chatId: event.chatId,
          claimId: task.regexTrigger.claimId,
          triggerMessageId: event.messageId
        });
      }
      if (task.explicitThreadClaim?.reserved && !task.sessionId) {
        void releaseLarkRegexThreadClaim(this.configRepository, {
          botId: config.appId,
          chatId: event.chatId,
          claimId: task.explicitThreadClaim.claimId,
          triggerMessageId: event.messageId
        });
      }
      this.log.error({ error, chatId: event.chatId, messageId: event.messageId }, '处理飞书唤醒消息失败');
    }).finally(() => {
      if (autoMainReplyThread && autoMainThreadRootId && (!task.sessionId || task.sessionSource === 'assistant-main')) {
        const memKey = `${config.appId}:${autoMainThreadRootId}`;
        const existing = this.autoMainThreads.get(memKey);
        if (existing && !existing.sessionId) {
          this.autoMainThreads.delete(memKey);
        }
      }
      if (groupKey.includes(':turn:') && this.groups.get(groupKey) === group) {
        this.groups.delete(groupKey);
      }
    });
    this.groups.set(groupKey, group);
  }

  /**
   * 历史命中消息补偿入口：100% 复用当前机器人的飞书设置（Agent/模型/工作区/预注入 Prompt/群协作工具/门禁/卡片流式推送），
   * 按规则的 replyMode（话题内或主线程）发起一轮 Agent，并在派发成功后立即返回 sessionId 与 cardMessageId。
   */
  async triggerRegexMatch(input: {
    event: LarkMessageEvent;
    config: StoredLarkConfig;
    rule: {
      id: string;
      name: string;
      chatName: string;
      pattern: string;
      flags: string;
      replyMode: LarkRegexReplyMode;
      promptTemplate: string;
    };
    matchedText: string;
    messageText: string;
    senderName?: string;
    triggerType?: LarkRegexTriggerHitType;
  }): Promise<{ sessionId?: string; cardMessageId?: string; taskId: string }> {
    const { event, config, rule } = input;
    const triggerType = input.triggerType ?? 'backfill';
    const mainGroupKey = larkGroupKey(event, config.groupSessionScope);
    const backfillRootId = event.rootId?.trim() || event.messageId;
    const groupKey = rule.replyMode === 'thread'
      ? `${event.chatId}:regex-thread:${backfillRootId}`
      : mainGroupKey;
    const group = this.groups.get(groupKey) ?? { tail: Promise.resolve() };
    this.groups.set(groupKey, group);

    const chatName = rule.chatName?.trim() || event.chatId;
    const prompt = buildRegexTriggerPrompt({
      promptTemplate: rule.promptTemplate,
      chatName,
      chatId: event.chatId,
      botName: config.name ?? config.appId,
      botId: config.appId,
      ruleName: rule.name,
      pattern: rule.pattern,
      flags: rule.flags,
      replyMode: rule.replyMode,
      ...(input.senderName ? { senderName: input.senderName } : {}),
      ...(event.senderOpenId ? { senderId: event.senderOpenId } : {}),
      messageId: event.messageId,
      ...(event.createTime ? { messageTime: event.createTime } : {}),
      messageText: input.messageText,
      matchedText: input.matchedText,
      triggerType
    });

    const taskId = triggerType === 'backfill' ? `${event.messageId}:bf:${Date.now().toString(36)}` : event.messageId;
    const task: LarkTask = {
      id: taskId,
      group,
      event,
      prompt,
      resources: [],
      config,
      state: 'queued',
      events: [],
      turn: 0,
      ...(rule.replyMode === 'thread' ? { forceReplyInThread: true } : {}),
      regexTrigger: {
        ruleId: rule.id,
        ruleName: rule.name,
        chatName,
        pattern: rule.pattern,
        flags: rule.flags,
        replyMode: rule.replyMode,
        promptTemplate: rule.promptTemplate,
        matchedText: input.matchedText,
        messagePreview: input.messageText.slice(0, 120),
        ...(input.senderName ? { senderName: input.senderName } : {}),
        triggerType,
        allowBotSender: true,
        backfillByAdmin: triggerType === 'backfill',
        rootMessageId: backfillRootId
      }
    };
    this.tasks.set(task.id, task);
    if (this.tasks.size > 5_000) this.tasks.delete(this.tasks.keys().next().value!);
    this.handledMessages.add(event.messageId);
    if (this.handledMessages.size > 5_000) this.handledMessages.delete(this.handledMessages.values().next().value!);

    const runPromise = group.tail.then(() => this.runTurn(task));
    group.tail = runPromise.catch(error => {
      this.log.error({ error, chatId: event.chatId, messageId: event.messageId, ruleId: rule.id }, '飞书历史补偿轮次执行失败');
    });
    await runPromise;

    if (task.state === 'failed' && (!task.sessionId || task.failureReason)) {
      throw new LarkServiceError('LARK_BACKFILL_FAILED', task.failureReason || '发起历史补偿轮次失败', 502);
    }
    return {
      taskId: task.id,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      ...(task.cardMessageId ? { cardMessageId: task.cardMessageId } : {})
    };
  }

  /**
   * 卡片操作人的访问权限校验，与 runTurn 中「谁可以使用 Agent」的配置保持一致：
   * - 未配置白名单时所有人均可操作
   * - 配置了 allowedUsers 时按 openId 匹配
   * - 仅配置 allowedEmails 时拉取操作人邮箱匹配
   */
  private async isOperatorAllowed(config: StoredLarkConfig, operatorOpenId?: string, chatId?: string): Promise<boolean> {
    return isLarkOperatorAllowed({
      config,
      ...(operatorOpenId ? { operatorOpenId } : {}),
      // card.action.trigger 的 operator 只可能是终端用户；显式声明后才能对 230001 fail-closed。
      operatorType: 'user',
      operatorIdentity: 'open_id',
      ...(chatId ? { chatId } : {}),
      service: this.service,
      ...(this.configRepository ? { repository: this.configRepository } : {}),
      log: this.log
    });
  }

  private pushTaskError(task: LarkTask, message: string) {
    task.events.push({
      id: `lark-action-error-${task.id}-${Date.now()}`,
      sessionId: task.sessionId ?? '',
      sequence: Number.MAX_SAFE_INTEGER,
      type: 'error',
      timestamp: new Date().toISOString(),
      data: { message }
    });
  }

  /**
   * 校验卡片回调归属：防止跨群、跨消息或跨会话的错配/伪造回调触发排队引导、取消或中断。
   * 当回调显式携带 openChatId / openMessageId / session_id / chat_id 时，必须与目标任务一致。
   */
  private validateTaskActionOwnership(
    task: LarkTask,
    parsed: Record<string, unknown>,
    context?: LarkCardActionContext
  ): boolean {
    const openChatId = context?.openChatId?.trim();
    if (openChatId && task.event.chatId && openChatId !== task.event.chatId) return false;
    const openMessageId = context?.openMessageId?.trim();
    if (openMessageId && task.cardMessageId && openMessageId !== task.cardMessageId) return false;
    const payloadSessionId = String(parsed.session_id ?? parsed.sessionId ?? '').trim();
    if (payloadSessionId && task.sessionId && payloadSessionId !== task.sessionId) return false;
    const payloadChatId = String(parsed.chat_id ?? parsed.chatId ?? '').trim();
    if (payloadChatId && task.event.chatId && payloadChatId !== task.event.chatId) return false;
    return true;
  }

  /** 构造任务卡片回调同步返回与异步兜底 PATCH 共用的 Schema 2.0 卡片输入。 */
  private buildTaskActionCardInput(
    task: LarkTask,
    options: {
      state: LarkCardState;
      locale: Locale;
      markdown?: string;
      elements?: LarkCardElement[];
      actions?: LarkCardActionButton[];
      runningTasks?: readonly LarkRunningTask[];
    }
  ): LarkCardInput {
    const taskName = task.taskDisplayName ?? formatLarkCardTaskName(task.prompt, task.regexTrigger);
    const sourceBadge = buildLarkOriginSourceBadge(options.locale, this.larkOriginBadgeVariantForTask(task));
    const elapsedSeconds = task.startedAt ? Math.max(0, (Date.now() - task.startedAt) / 1_000) : 0;
    const needsConfirmation = Boolean(options.elements?.some(element => element.element_id === 'herder_blocked_notice'));
    const includeMention = Boolean(task.mentionOpenId && shouldMentionLarkCard({
      state: options.state,
      mentionOnProgressCard: task.config.mentionOnProgressCard,
      needsConfirmation
    }));
    return {
      state: options.state,
      sourceBadge,
      ...(includeMention && task.mentionOpenId ? { mentionOpenId: task.mentionOpenId } : {}),
      taskId: task.id,
      taskName,
      elapsedSeconds,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      ...(task.config.webBaseUrl ? { webBaseUrl: task.config.webBaseUrl } : {}),
      ...(options.elements?.length ? { elements: options.elements } : options.markdown !== undefined ? { markdown: options.markdown } : {}),
      ...(options.actions !== undefined ? { actions: options.actions } : {}),
      ...(task.retryable === false ? { retryable: false } : {}),
      ...(options.runningTasks?.length ? { runningTasks: options.runningTasks } : {}),
      locale: options.locale
    };
  }

  /**
   * 卡片回调返回后的延迟兜底 PATCH：
   * 遵循 Schema 2.0 锁卡规范（先在 card.action.trigger 同步返回锁定卡，延迟后再异步 PATCH 兜底）；
   * 触发前再次校验任务仍处于预期状态，绝不覆盖已经推进到 running/终态的新卡片。
   */
  private schedulePostCallbackTaskCardPatch(
    task: LarkTask,
    expectedStates: ReadonlySet<LarkTaskState>,
    cardInput: LarkCardInput
  ): void {
    if (this.stopped || !task.cardMessageId) return;
    const targetMessageId = task.cardMessageId;
    const runPatch = async () => {
      if (this.stopped || !expectedStates.has(task.state) || task.cardMessageId !== targetMessageId) return;
      if (typeof this.service.updateInteractiveCard === 'function') {
        const card = ensureLarkCardUpdateMulti(buildLarkCard(cardInput));
        const patchResult = await updateInteractiveCardWithRetry({
          service: this.service,
          messageId: targetMessageId,
          card,
          ...(cardInput.sourceBadge ? { sourceBadge: cardInput.sourceBadge } : {}),
          ...(cardInput.mentionOpenId ? { mentionOpenId: cardInput.mentionOpenId } : {}),
          onRetryWarning: details => {
            this.log.warn(
              { ...details, taskId: task.id, sessionId: task.sessionId, messageId: targetMessageId },
              '飞书任务卡片回调锁定异步兜底 PATCH 遇到瞬态错误，准备重试'
            );
          }
        });
        if (!patchResult.ok) {
          this.log.warn(
            { error: patchResult.error, ...patchResult.telemetry, taskId: task.id, sessionId: task.sessionId, messageId: targetMessageId },
            '更新飞书任务卡片回调锁定状态失败'
          );
        }
        return;
      }
      if (typeof this.service.update === 'function') {
        try {
          await this.service.update({ messageId: targetMessageId, ...cardInput });
        } catch (error) {
          this.log.warn({ error, taskId: task.id, sessionId: task.sessionId, messageId: targetMessageId }, '更新飞书任务卡片回调锁定状态失败');
        }
      }
    };

    const delayMs = Math.max(0, this.postCallbackCardPatchDelayMs);
    const timer = setTimeout(() => {
      this.postCallbackTimers.delete(timer);
      void runPatch();
    }, delayMs);
    timer.unref?.();
    this.postCallbackTimers.add(timer);
  }

  private async handleProjectCardAction(
    action: LarkProjectCardAction,
    payload: Record<string, unknown>,
    operatorOpenId?: string,
    context?: LarkCardActionContext
  ): Promise<LarkCardActionResult> {
    const locale = getActiveServerLocale();
    if (!this.projectContext?.bindings) {
      return { type: 'warning', content: '当前实例未启用飞书项目绑定服务' };
    }
    const appId = String(payload.app_id ?? payload.appId ?? '').trim();
    const chatId = String(payload.chat_id ?? payload.chatId ?? context?.openChatId ?? '').trim();
    if (!chatId) {
      return { type: 'warning', content: tShared(locale, 'lark.action.error.unknownCard') };
    }
    if (context?.openChatId && context.openChatId !== chatId) {
      return { type: 'warning', content: tShared(locale, 'lark.action.warning.cardMismatch') };
    }
    let config: StoredLarkConfig | undefined;
    if (this.configRepository && appId) {
      config = await readLarkConfig(this.configRepository, appId).catch(() => undefined);
    }
    if (!config && this.reconcileConfig && (!appId || this.reconcileConfig.appId === appId)) {
      config = this.reconcileConfig;
    }
    if (!config) {
      return { type: 'warning', content: '未找到对应飞书机器人配置，请刷新后重试' };
    }
    const allowed = await this.isOperatorAllowed(config, operatorOpenId, chatId);
    if (!allowed) {
      return { type: 'warning', content: tShared(locale, 'lark.action.warning.notAllowed') };
    }
    if (isLarkProjectMutationCardAction(action)) {
      const ownerCheck = await this.verifyProjectMutationOwner(config, operatorOpenId, false);
      if (!ownerCheck.ok) {
        return { type: 'warning', content: ownerCheck.reason };
      }
    }

    const chatType: 'group' | 'p2p' = String(payload.chat_type ?? '') === 'p2p' ? 'p2p' : 'group';
    const isEphemeralCard = payload.ephemeral === true || payload.ephemeral === 'true';
    const bindings = this.projectContext.bindings;
    const listProjects = () => this.runtime.listProjects?.() ?? Promise.resolve([]);

    if (action === 'project_manage') {
      const [binding, projects] = await Promise.all([
        bindings.getBinding(config.appId, chatId),
        listProjects()
      ]);
      if (chatType === 'p2p') {
        const card = ensureLarkCardUpdateMulti(buildProjectOwnerPanelCard({
          appId: config.appId,
          chatId,
          chatType,
          binding,
          projects,
          config,
          ephemeral: false
        }));
        return { type: 'info', content: '已展开项目管理面板', card };
      }
      if (!operatorOpenId?.startsWith('ou_') || typeof this.service.sendEphemeralCard !== 'function') {
        return { type: 'warning', content: '请私聊机器人发送 /project list 或在 Web 控制台管理绑定' };
      }
      const ownerPanel = buildProjectOwnerPanelCard({
        appId: config.appId,
        chatId,
        chatType,
        binding,
        projects,
        config,
        ephemeral: true
      });
      try {
        await this.service.sendEphemeralCard({ chatId, openId: operatorOpenId, card: ownerPanel });
        return { type: 'success', content: '已向你发送「仅你可见」的项目管理卡片' };
      } catch (error) {
        this.log.warn({ error, appId: config.appId, chatId, operatorOpenId }, '发送仅创建者可见的项目管理临时卡片失败');
        return { type: 'warning', content: '当前群暂不支持仅本人可见临时卡片（如话题群），请私聊机器人发送 /project list 或在 Web 控制台切换项目' };
      }
    }

    if (action === 'project_filter') {
      const formKeyword = typeof context?.formValue?.keyword === 'string' ? context.formValue.keyword : undefined;
      const explicitFilter = typeof payload.filter === 'string' ? payload.filter : undefined;
      const filterQuery = (explicitFilter !== undefined ? explicitFilter : (formKeyword ?? context?.inputValue ?? '')).trim();
      const [binding, projects] = await Promise.all([
        bindings.getBinding(config.appId, chatId),
        listProjects()
      ]);
      const card = buildProjectOwnerPanelCard({
        appId: config.appId,
        chatId,
        chatType,
        binding,
        projects,
        config,
        filterQuery,
        ephemeral: isEphemeralCard
      });
      const finalCard = isEphemeralCard ? card : ensureLarkCardUpdateMulti(card);
      return {
        type: 'info',
        content: filterQuery ? `已按「${filterQuery}」筛选项目` : '已清空筛选条件',
        card: finalCard
      };
    }

    if (action === 'project_bind_select') {
      const selectedKey = String(context?.formValue?.project_key ?? context?.option ?? '').trim();
      if (!selectedKey) {
        return { type: 'warning', content: '请先在下拉框中选择要绑定的项目' };
      }
      const existingProjects = await listProjects();
      const targetProject = findProjectByOptionKey(existingProjects, selectedKey);
      if (!targetProject) {
        return { type: 'warning', content: '未找到所选项目，请重新筛选后重试' };
      }
      try {
        const chatName = await this.resolveProjectBindingChatName(config, chatId, chatType, operatorOpenId);
        const result = await bindings.bindExistingPath({
          appId: config.appId,
          chatId,
          chatType,
          ...(chatName ? { chatName } : {}),
          cwd: targetProject.cwd,
          ...(operatorOpenId ? { boundByOpenId: operatorOpenId } : {}),
          allowArbitraryPath: true,
          botConfig: config
        });
        const projects = await listProjects();
        const notice = [
          `✅ 已将当前会话绑定到项目 \`${result.project.name}\`！`,
          ...(result.hookNote ? [`🛡️ ${result.hookNote}`] : [])
        ].join('\n');
        const panelCard = buildProjectOwnerPanelCard({
          appId: config.appId,
          chatId,
          chatType,
          binding: result.binding,
          projects,
          config,
          notice,
          ephemeral: isEphemeralCard
        });
        return {
          type: 'success',
          content: `已绑定项目：${result.project.name}`,
          card: isEphemeralCard ? panelCard : ensureLarkCardUpdateMulti(panelCard)
        };
      } catch (error) {
        return { type: 'error', content: error instanceof Error ? error.message : String(error) };
      }
    }

    if (action === 'project_bind') {
      const cwd = String(payload.cwd ?? '').trim();
      const defaultAgentId = String(payload.default_agent_id ?? '').trim() || undefined;
      if (!cwd) return { type: 'warning', content: '缺少目标项目路径' };
      const existingProjects = await listProjects();
      const isRegistered = existingProjects.some(p => p.cwd === cwd);
      const isSafeRootChild = !isRegistered && await isInsideProjectRootDir(cwd, resolveProjectRootDir(config));
      if (!isRegistered && !isSafeRootChild) {
        return { type: 'warning', content: '目标项目不存在或不在受控项目目录下' };
      }
      try {
        const chatName = await this.resolveProjectBindingChatName(config, chatId, chatType, operatorOpenId);
        const result = await bindings.bindExistingPath({
          appId: config.appId,
          chatId,
          chatType,
          ...(chatName ? { chatName } : {}),
          cwd,
          ...(defaultAgentId ? { defaultAgentId } : {}),
          ...(operatorOpenId ? { boundByOpenId: operatorOpenId } : {}),
          allowArbitraryPath: isRegistered || isSafeRootChild,
          botConfig: config
        });
        const showCandidateProjects = chatType === 'p2p';
        const projects = showCandidateProjects ? await listProjects() : [];
        const notice = [
          `✅ 已将当前会话绑定到项目 \`${result.project.name}\`！`,
          ...(result.hookNote ? [`🛡️ ${result.hookNote}`] : [])
        ].join('\n');
        const card = ensureLarkCardUpdateMulti(buildProjectPickerCard({
          appId: config.appId,
          chatId,
          chatType,
          binding: result.binding,
          projects,
          config,
          showCandidateProjects,
          notice
        }));
        return { type: 'success', content: `已绑定项目：${result.project.name}`, card };
      } catch (error) {
        return { type: 'error', content: error instanceof Error ? error.message : String(error) };
      }
    }

    if (action === 'project_create_and_bind') {
      const projectName = String(payload.project_name ?? '').trim();
      const defaultAgentId = String(payload.default_agent_id ?? '').trim() || undefined;
      const description = String(payload.description ?? '').trim() || undefined;
      if (!projectName) return { type: 'warning', content: '缺少要新建的项目名称' };
      try {
        const chatName = await this.resolveProjectBindingChatName(config, chatId, chatType, operatorOpenId);
        const result = await bindings.createAndBind({
          appId: config.appId,
          chatId,
          chatType,
          ...(chatName ? { chatName } : {}),
          projectName,
          ...(defaultAgentId ? { defaultAgentId } : {}),
          ...(description ? { description } : {}),
          ...(operatorOpenId ? { boundByOpenId: operatorOpenId } : {}),
          botConfig: config
        });
        const showCandidateProjects = chatType === 'p2p';
        const projects = showCandidateProjects ? await listProjects() : [];
        const notice = [
          `✅ 已新建项目 \`${result.project.name}\` 并绑定到当前会话！`,
          ...(result.hookNote ? [`🛡️ ${result.hookNote}`] : [])
        ].join('\n');
        const card = ensureLarkCardUpdateMulti(buildProjectPickerCard({
          appId: config.appId,
          chatId,
          chatType,
          binding: result.binding,
          projects,
          config,
          showCandidateProjects,
          notice
        }));
        return { type: 'success', content: `已新建并绑定项目：${result.project.name}`, card };
      } catch (error) {
        if (error instanceof LarkProjectNameConflictError) {
          const projects = await listProjects();
          const conflictCard = buildProjectConflictCard({
            appId: config.appId,
            chatId,
            chatType,
            conflict: error.conflict,
            allProjects: projects,
            defaultAgentId,
            description
          });
          if (chatType === 'group' && !isEphemeralCard) {
            if (operatorOpenId?.startsWith('ou_') && typeof this.service.sendEphemeralCard === 'function') {
              try {
                await this.service.sendEphemeralCard({ chatId, openId: operatorOpenId, card: conflictCard });
                return { type: 'warning', content: '项目名称冲突，已在「仅你可见」面板中展示处理选项' };
              } catch (ephemeralError) {
                this.log.warn({ error: ephemeralError, appId: config.appId, chatId, operatorOpenId }, '发送冲突临时面板失败');
              }
            }
            return {
              type: 'warning',
              content: `项目名称「${error.conflict.requestedName}」冲突，请改用 ${error.conflict.suggestedName} 或前往私聊/Web 控制台处理`
            };
          }
          return {
            type: 'warning',
            content: error.message,
            card: isEphemeralCard ? conflictCard : ensureLarkCardUpdateMulti(conflictCard)
          };
        }
        return { type: 'error', content: error instanceof Error ? error.message : String(error) };
      }
    }

    if (action === 'project_unbind') {
      const removed = await bindings.unbind(config.appId, chatId);
      const notice = removed
        ? '✅ 已解除项目绑定，后续消息将沿用机器人默认工作区。'
        : 'ℹ️ 当前会话本来就没有绑定专属项目。';
      if (isEphemeralCard || chatType === 'p2p') {
        const projects = await listProjects();
        const panelCard = buildProjectOwnerPanelCard({
          appId: config.appId,
          chatId,
          chatType,
          projects,
          config,
          notice,
          ephemeral: isEphemeralCard
        });
        return {
          type: 'success',
          content: removed ? '已解除项目绑定' : '当前未绑定项目',
          card: isEphemeralCard ? panelCard : ensureLarkCardUpdateMulti(panelCard)
        };
      }
      const card = ensureLarkCardUpdateMulti(buildProjectPickerCard({
        appId: config.appId,
        chatId,
        chatType,
        projects: [],
        config,
        notice
      }));
      return { type: 'success', content: removed ? '已解除项目绑定' : '当前未绑定项目', card };
    }

    const currentBinding = await bindings.getBinding(config.appId, chatId);
    const authorizedCwd = currentBinding?.cwd || config.workspace;
    if (!authorizedCwd) {
      return { type: 'warning', content: '当前会话尚未绑定项目，且机器人未配置默认工作区' };
    }
    const requestedCwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : undefined;
    if (requestedCwd && requestedCwd !== authorizedCwd) {
      return { type: 'warning', content: '当前会话的项目绑定已变更，旧卡片已失效，请重新发送 /project summary' };
    }
    const targetCwd = authorizedCwd;
    if (!this.projectContext.summaries) {
      return { type: 'warning', content: '当前实例未启用项目总结看板服务' };
    }
    const readLatestBotConfig = async (): Promise<StoredLarkConfig> => {
      if (this.configRepository) {
        const latest = await readLarkConfig(this.configRepository, config.appId).catch(() => undefined);
        if (latest) return latest;
      }
      return config;
    };
    const isTargetStillAuthorized = async (): Promise<{ authorized: boolean; latestAuthorizedCwd?: string }> => {
      const latestConfig = await readLatestBotConfig();
      const latestBinding = await bindings.getBinding(latestConfig.appId, chatId);
      const latestAuthorizedCwd = latestBinding?.cwd || latestConfig.workspace;
      return { authorized: latestAuthorizedCwd === targetCwd, latestAuthorizedCwd };
    };
    if (action === 'project_summary') {
      try {
        const board = await this.projectContext.summaries.getBoard(targetCwd);
        const recheck = await isTargetStillAuthorized();
        if (!recheck.authorized) {
          return { type: 'warning', content: '当前会话的项目绑定已变更，旧卡片已失效，请重新发送 /project summary' };
        }
        const summaryCard = buildProjectSummaryLarkCard(board, {
          appId: config.appId,
          chatId,
          ...(isEphemeralCard ? { ephemeral: true } : {})
        });
        const card = isEphemeralCard ? summaryCard : ensureLarkCardUpdateMulti(summaryCard);
        return { type: 'success', content: '已加载项目总结', card };
      } catch (error) {
        return { type: 'error', content: error instanceof Error ? error.message : String(error) };
      }
    }

    // project_summary_refresh：飞书回调 3s 超时，先立刻返回 toast，再异步刷新并回写卡片
    const openMessageId = context?.openMessageId;
    void (async () => {
      try {
        await this.refreshLarkProjectSummary(config, targetCwd);
        // 异步刷新期间会话可能已解绑或切换其他项目；先快速复核避免无谓拉取看板，再在回写前做最终复核收紧 TOCTOU 窗口。
        const preBoardCheck = await isTargetStillAuthorized();
        if (!preBoardCheck.authorized) {
          this.log.info(
            { appId: config.appId, chatId, targetCwd, latestAuthorizedCwd: preBoardCheck.latestAuthorizedCwd },
            '项目总结异步刷新完成时会话绑定已变更，放弃回写旧卡片'
          );
          return;
        }
        const board = await this.projectContext!.summaries!.getBoard(targetCwd);
        const preWriteCheck = await isTargetStillAuthorized();
        if (!preWriteCheck.authorized) {
          this.log.info(
            { appId: config.appId, chatId, targetCwd, latestAuthorizedCwd: preWriteCheck.latestAuthorizedCwd },
            '项目总结看板组装完成时会话绑定已变更，放弃回写旧卡片'
          );
          return;
        }
        if (openMessageId) {
          const summaryCard = buildProjectSummaryLarkCard(board, {
            appId: config.appId,
            chatId,
            ...(isEphemeralCard ? { ephemeral: true } : {})
          });
          const card = isEphemeralCard ? summaryCard : ensureLarkCardUpdateMulti(summaryCard);
          await this.service.updateInteractiveCard({ messageId: openMessageId, card });
        }
      } catch (error) {
        this.log.warn({ error, appId: config.appId, chatId, cwd: targetCwd }, '异步刷新飞书项目总结卡片失败');
      }
    })();
    return { type: 'info', content: '正在重新生成项目总结，稍后自动更新卡片…' };
  }

  /**
   * 绑定项目启用硬门禁时的工作区 PreToolUse Hook 就绪校验（普通会话与 /btw 侧边会话共用）。
   */
  private async ensureProjectHardGateHookReady(effectiveAgentId: string, effectiveWorkspace: string): Promise<void> {
    const hookStatus = await larkHookStatus(effectiveAgentId, effectiveWorkspace);
    if (!hookStatus.supported) {
      throw new LarkServiceError(
        'HARD_GATE_NOT_READY',
        hookStatus.reason ?? `已启用硬门禁，但当前绑定项目的 Agent（${effectiveAgentId}）不支持工作区 PreToolUse 安全 Hook，已拒绝启动会话`,
        409
      );
    }
    if (!hookStatus.installed) {
      if (!hookStatus.writable) {
        throw new LarkServiceError(
          'HARD_GATE_NOT_READY',
          hookStatus.reason ?? `已启用硬门禁，但项目工作区不可写，无法安装 PreToolUse 安全 Hook（${hookStatus.hooksPath ?? effectiveWorkspace}）`,
          409
        );
      }
      await installLarkHook(effectiveAgentId, effectiveWorkspace);
    }
  }

  /**
   * 飞书侧触发项目总结刷新时继承机器人硬门禁（hardGateEnabled）：
   * 1. 若未配置独立 LLM 端点而需启动本机 ACP Agent，必须确认目标 Agent 在工作区已安装 PreToolUse 安全 Hook；
   * 2. 同时向 runtime.runOnce 透传执行期风控策略（authorized=false），确保 PreToolUse Hook 写出会话策略文件并强制拦截高危工具，
   *    避免受限飞书成员或历史文本 Prompt Injection 绕过执行期门禁。
   */
  private async refreshLarkProjectSummary(
    config: StoredLarkConfig,
    targetCwd: string,
    options?: { riskPolicy?: ToolRiskPolicy }
  ): Promise<void> {
    if (!this.projectContext?.summaries) {
      throw new LarkServiceError('SUMMARY_UNAVAILABLE', '当前实例未启用项目总结看板服务', 404);
    }
    const hardGateActive = config.hardGateEnabled === true || options?.riskPolicy?.enabled === true;
    const summaryRiskPolicy: ToolRiskPolicy | undefined = hardGateActive
      ? {
          enabled: true,
          // 项目总结任务仅用于提炼只读上下文，严禁借机执行高危工具操作。
          authorized: false,
          pattern: options?.riskPolicy?.pattern || config.highRiskPattern || defaultHighRiskPattern,
          ...(options?.riskPolicy?.actorEmail ? { actorEmail: options.riskPolicy.actorEmail } : {}),
          reason: options?.riskPolicy?.reason || '当前飞书项目总结任务禁止执行高危操作'
        }
      : undefined;
    await this.projectContext.summaries.refresh(targetCwd, {
      force: true,
      ...(summaryRiskPolicy ? { riskPolicy: summaryRiskPolicy } : {}),
      ...(hardGateActive ? {
        beforeAcpRun: async ({ agentId, cwd }) => {
          const hook = await larkHookStatus(agentId, cwd);
          if (!hook.supported || !hook.installed) {
            throw new LarkServiceError(
              'HARD_GATE_NOT_READY',
              hook.reason ?? `已启用硬门禁，总结 Agent（${agentId}）在工作区 ${cwd} 尚未安装 PreToolUse 安全 Hook，已阻止启动本机 Agent 总结`,
              409
            );
          }
        }
      } : {})
    });
  }

  async handleAction(value: unknown, operatorOpenId?: string, context?: LarkCardActionContext): Promise<LarkCardActionResult> {
    const locale = getActiveServerLocale();
    let parsed = value;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch { return { type: 'error', content: tShared(locale, 'lark.action.error.unknownCard') }; }
    }
    if (!parsed || typeof parsed !== 'object') return { type: 'error', content: tShared(locale, 'lark.action.error.unknownCard') };
    const action = String((parsed as any).action ?? '');
    if (isLarkProjectCardAction(action)) {
      return this.handleProjectCardAction(action, parsed as Record<string, unknown>, operatorOpenId, context);
    }
    if (this.larkPluginAdapters.isPluginCardAction(action, parsed as Record<string, unknown>)) {
      return this.handleOutputPluginAction(action, parsed as Record<string, unknown>, operatorOpenId, context);
    }
    const taskId = String((parsed as any).task_id ?? (parsed as any).taskId ?? '');
    const task = this.tasks.get(taskId);
    if (!task) return { type: 'warning', content: tShared(locale, 'lark.action.warning.taskExpired') };

    // 访问权限：操作人必须在机器人白名单中，与「谁可以使用 Agent」的配置一致。
    // 白名单内的成员均可引导 / 取消 / 中断 / 重试任意任务，不再限制为任务发起人本人，
    // 避免 AI 协作链（上游 AI 触发下游 AI 任务）中人类无法干预的问题。
    const allowed = await this.isOperatorAllowed(task.config, operatorOpenId, task.event.chatId);
    if (!allowed) {
      return { type: 'warning', content: tShared(locale, 'lark.action.warning.notAllowed') };
    }

    if (!this.validateTaskActionOwnership(task, parsed as Record<string, unknown>, context)) {
      return { type: 'warning', content: tShared(locale, 'lark.action.warning.cardMismatch') };
    }

    // 会话/ACP 已失效时的自愈出口：归档旧会话并放掉 group 绑定，
    // 下一条消息走 sessionFor 重新创建会话，自然带上最新配置。
    if (action === 'archive_reopen') {
      if (task.state !== 'failed') return { type: 'warning', content: tShared(locale, 'lark.action.warning.onlyFailedReopen') };
      if (!task.sessionId) return { type: 'warning', content: tShared(locale, 'lark.action.warning.noSessionToArchive') };
      if (!this.runtime.archive) return { type: 'warning', content: tShared(locale, 'lark.action.warning.archiveUnsupported') };
      const sessionId = task.sessionId;
      try {
        await this.runtime.archive(sessionId);
      } catch (error) {
        this.log.warn({ error, taskId, sessionId }, '归档飞书失效会话失败');
        return { type: 'error', content: tShared(locale, 'lark.action.error.archiveFailed', { message: error instanceof Error ? error.message : String(error) }) };
      }
      task.reopenOffered = true;
      if (task.group.sessionId === sessionId) { task.group.sessionId = undefined; task.group.sessionConfigKey = undefined; }
      this.log.info({ taskId, sessionId, appId: task.config.appId, chatId: task.event.chatId }, '已归档飞书失效会话，下一条消息将按最新配置重新创建');
      return { type: 'success', content: tShared(locale, 'lark.action.success.archiveReopened') };
    }

    // 排队引导（Steer）：支持通过机器人配置 `queuedSteerMode` 选用不中断 mid-turn ACP steering 或传统打断置顶执行。
    if (action === 'steer') {
      const runningTasks = await this.runningTasksFor(task.sessionId, task.sessionSource);
      const steerMode: SteerQueuedMode = task.config.queuedSteerMode === 'mid-turn' ? 'mid-turn' : 'interrupt';
      const fallbackToInterrupt = steerMode === 'mid-turn' && task.config.queuedSteerFallbackToInterrupt === true;
      if (task.state === 'steering') {
        const lockInput = this.buildTaskActionCardInput(task, {
          state: 'queued',
          locale,
          actions: [],
          markdown: tShared(locale, steerMode === 'mid-turn' ? 'lark.card.steeringMidTurnInProgress' : 'lark.card.steeringInProgress'),
          runningTasks
        });
        return {
          type: 'info',
          content: tShared(locale, steerMode === 'mid-turn' ? 'lark.action.info.alreadySteeringMidTurn' : 'lark.action.info.alreadySteering'),
          card: ensureLarkCardUpdateMulti(buildLarkCard(lockInput))
        };
      }
      if (task.state === 'steered') {
        const steeredInput = this.buildTaskActionCardInput(task, {
          state: 'steered',
          locale,
          actions: [],
          markdown: tShared(locale, 'lark.card.steeredDefault'),
          runningTasks
        });
        return {
          type: 'info',
          content: tShared(locale, 'lark.action.info.steerAlreadySteered'),
          card: ensureLarkCardUpdateMulti(buildLarkCard(steeredInput))
        };
      }
      if (task.state === 'running') {
        const runningInput = this.buildTaskActionCardInput(task, {
          state: 'running',
          locale,
          ...(task.lastSuccessfulElements?.length
            ? { elements: task.lastSuccessfulElements }
            : { markdown: tShared(locale, 'lark.card.thinkingPlaceholder') }),
          runningTasks
        });
        return {
          type: 'info',
          content: tShared(locale, 'lark.action.info.steerAlreadyRunning'),
          card: ensureLarkCardUpdateMulti(buildLarkCard(runningInput))
        };
      }
      if (task.state === 'completed') {
        const completedInput = this.buildTaskActionCardInput(task, {
          state: 'completed',
          locale,
          ...(task.lastSuccessfulElements?.length ? { elements: task.lastSuccessfulElements } : {}),
          runningTasks
        });
        return {
          type: 'info',
          content: tShared(locale, 'lark.action.info.steerAlreadyCompleted'),
          card: ensureLarkCardUpdateMulti(buildLarkCard(completedInput))
        };
      }
      if (task.state === 'interrupting') {
        const cancellingInput = this.buildTaskActionCardInput(task, {
          state: 'interrupted',
          locale,
          actions: [],
          markdown: tShared(locale, 'lark.card.cancellingQueuedInProgress'),
          runningTasks
        });
        return {
          type: 'warning',
          content: tShared(locale, 'lark.action.warning.notQueued'),
          card: ensureLarkCardUpdateMulti(buildLarkCard(cancellingInput))
        };
      }
      if (task.state === 'interrupted') {
        const interruptedInput = this.buildTaskActionCardInput(task, {
          state: 'interrupted',
          locale,
          ...(task.lastSuccessfulElements?.length
            ? { elements: task.lastSuccessfulElements }
            : { markdown: tShared(locale, 'lark.action.warning.steerCancelled') }),
          runningTasks
        });
        return {
          type: 'warning',
          content: tShared(locale, 'lark.action.warning.steerCancelled'),
          card: ensureLarkCardUpdateMulti(buildLarkCard(interruptedInput))
        };
      }
      if (task.state !== 'queued') {
        const reopenActions = this.sessionReopenActions(task, task.state);
        const failedInput = this.buildTaskActionCardInput(task, {
          state: 'failed',
          locale,
          ...(reopenActions
            ? { elements: boundLarkCardElements(this.sessionReopenElements(), locale), actions: reopenActions }
            : task.lastSuccessfulElements?.length
              ? { elements: task.lastSuccessfulElements }
              : { markdown: task.failureReason || tShared(locale, 'lark.card.error.fallback') }),
          runningTasks
        });
        return {
          type: 'warning',
          content: tShared(locale, 'lark.action.warning.notQueued'),
          card: ensureLarkCardUpdateMulti(buildLarkCard(failedInput))
        };
      }
      if (!task.sessionId || !task.runtimeTaskId || !this.runtime.steerQueued) {
        return { type: 'warning', content: tShared(locale, 'lark.action.warning.steerQueuedUnsupported') };
      }

      task.state = 'steering';
      task.queuedNotice = undefined;
      task.clearQueuedTimer?.();
      const sessionId = task.sessionId;
      const runtimeTaskId = task.runtimeTaskId;
      const steerQueued = this.runtime.steerQueued.bind(this.runtime);
      const lockInput = this.buildTaskActionCardInput(task, {
        state: 'queued',
        locale,
        actions: [],
        markdown: tShared(locale, steerMode === 'mid-turn' ? 'lark.card.steeringMidTurnInProgress' : 'lark.card.steeringInProgress'),
        runningTasks
      });
      const lockCard = ensureLarkCardUpdateMulti(buildLarkCard(lockInput));
      this.schedulePostCallbackTaskCardPatch(task, new Set(['steering']), lockInput);

      void (async () => {
        try {
          const result = steerMode === 'mid-turn'
            ? await steerQueued(sessionId, runtimeTaskId, { mode: 'mid-turn', fallbackToInterrupt })
            : await steerQueued(sessionId, runtimeTaskId);
          const steeredResult = result && typeof result === 'object'
            ? ((result as { status?: unknown }).status === 'steered' || (result as { steerOutcome?: unknown }).steerOutcome === 'injected')
            : false;
          if (steeredResult && task.state === 'steering') {
            task.state = 'steered';
            await task.requestUpdate?.('steered', false).catch(() => undefined);
          }
          // 若升格执行（interrupt 模式、原轮次已空闲或启用 fallbackToInterrupt），
          // runtime.scheduleQueue 会推送 status='running' 事件，由 runTurn 订阅回调切换至运行流式态。
        } catch (error) {
          // 等待期间若任务已由事件流推进到 steered / running 或其他终态，绝不回退状态、不覆盖已收口内容。
          if (task.state !== 'steering') return;
          const currentRuntimeTask = await this.runtime.getTasks?.(sessionId)
            .then(list => list.find(item => item.id === runtimeTaskId))
            .catch(() => undefined);
          if (task.state !== 'steering') return;
          if (currentRuntimeTask && currentRuntimeTask.status !== 'queued') {
            if (currentRuntimeTask.status === 'steered') {
              task.state = 'steered';
              await task.requestUpdate?.('steered', false).catch(() => undefined);
            } else if (currentRuntimeTask.status === 'running') {
              task.state = 'running';
              await task.requestUpdate?.('running', false).catch(() => undefined);
            } else {
              const terminalState: 'completed' | 'failed' | 'interrupted' = currentRuntimeTask.status === 'completed'
                ? 'completed'
                : currentRuntimeTask.status === 'failed'
                  ? 'failed'
                  : 'interrupted';
              task.state = terminalState;
              await task.requestUpdate?.(terminalState, terminalState === 'completed').catch(() => undefined);
            }
            return;
          }
          task.state = 'queued';
          const errorCode = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : '';
          if (steerMode === 'mid-turn' && (errorCode === 'STEERING_UNSUPPORTED' || errorCode === 'STEERING_RISK_POLICY')) {
            const activeLocale = getActiveServerLocale();
            task.queuedNotice = tShared(
              activeLocale,
              errorCode === 'STEERING_RISK_POLICY'
                ? 'lark.action.warning.steerRiskPolicyMismatch'
                : 'lark.action.warning.steerMidTurnUnsupported'
            );
            this.log.info({ errorCode, taskId, sessionId, runtimeTaskId }, '不中断轮中引导安全降级：保留消息在队列中等待执行');
            if (task.requestQueuedUpdate) await task.requestQueuedUpdate().catch(() => undefined);
            else await task.requestUpdate?.('queued', false).catch(() => undefined);
            // 若 steerQueued 极快拒绝，上面的即时 PATCH 可能早于飞书同步锁卡回包生效；
            // 补一次延迟兜底 PATCH（仅在仍处于 queued 态时执行），确保卡片恢复排队提示与按钮。
            const queuedFallbackInput = this.buildTaskActionCardInput(task, {
              state: 'queued',
              locale: activeLocale,
              markdown: `<font color='grey'>${tShared(activeLocale, 'lark.card.queuedMidTurnNotice', { reason: task.queuedNotice })}</font>`,
              runningTasks
            });
            this.schedulePostCallbackTaskCardPatch(task, new Set(['queued']), queuedFallbackInput);
            return;
          }
          this.log.warn({ error, taskId, sessionId, runtimeTaskId }, '引导飞书排队任务失败');
          this.pushTaskError(task, tShared(getActiveServerLocale(), 'lark.action.error.steerQueuedFailed', { message: error instanceof Error ? error.message : String(error) }));
          await task.requestUpdate?.('queued', false).catch(() => undefined);
        }
      })();
      return {
        type: 'success',
        content: tShared(locale, steerMode === 'mid-turn' ? 'lark.action.success.steeringMidTurnQueued' : 'lark.action.success.steeringQueued'),
        card: lockCard
      };
    }

    // 旧版排队卡片会发 interrupt，仍按安全的单轮次取消处理，不中断当前运行任务。
    if (action === 'cancel' || (action === 'interrupt' && task.state === 'queued')) {
      if (task.state !== 'queued') return { type: 'warning', content: tShared(locale, 'lark.action.warning.notQueued') };
      if (!task.sessionId || !task.runtimeTaskId || !this.runtime.cancelQueued) return { type: 'warning', content: tShared(locale, 'lark.action.warning.cancelQueuedUnsupported') };
      task.state = 'interrupting';
      task.clearQueuedTimer?.();
      const sessionId = task.sessionId;
      const runtimeTaskId = task.runtimeTaskId;
      const cancelQueued = this.runtime.cancelQueued.bind(this.runtime);
      void (async () => {
        try {
          await cancelQueued(sessionId, runtimeTaskId);
          task.state = 'interrupted';
          await task.requestUpdate?.('interrupted', false);
        } catch (error) {
          // 排队任务可能在点击时已转为运行态；绝不回退中断 Session，交由任务事件流对账实际状态。
          if (task.state === 'interrupting') task.state = 'queued';
          this.log.warn({ error, taskId, sessionId, runtimeTaskId }, '取消飞书排队任务失败');
          this.pushTaskError(task, tShared(getActiveServerLocale(), 'lark.action.error.cancelQueuedFailed', { message: error instanceof Error ? error.message : String(error) }));
          await task.requestUpdate?.('queued', false).catch(() => undefined);
        }
      })();
      return { type: 'success', content: tShared(locale, 'lark.action.success.cancellingQueued') };
    }

    if (action === 'interrupt') {
      if (!task.sessionId || task.state !== 'running') return { type: 'warning', content: tShared(locale, 'lark.action.warning.cannotInterrupt') };
      task.state = 'interrupting';
      task.interruptRequested = true;
      const sessionId = task.sessionId;
      void (async () => {
        try {
          await this.runtime.interrupt(sessionId);
          task.state = 'interrupted';
          await task.requestUpdate?.('interrupted', false);
        } catch (error) {
          task.state = 'running';
          task.interruptRequested = false;
          this.log.warn({ error, taskId, sessionId }, '中断飞书任务失败');
          this.pushTaskError(task, tShared(getActiveServerLocale(), 'lark.action.error.interruptFailed', { message: error instanceof Error ? error.message : String(error) }));
          await task.requestUpdate?.('running', false).catch(() => undefined);
        }
      })();
      return { type: 'success', content: tShared(locale, 'lark.action.success.cancelling') };
    }

    if (action === 'herder_permission_approve' || action === 'herder_permission_decline') {
      if (!task.sessionId || task.state !== 'running') {
        return { type: 'warning', content: tShared(locale, 'lark.action.warning.herderPermissionNotRunning') };
      }
      if (!this.runtime.resolvePermission) {
        return { type: 'warning', content: tShared(locale, 'lark.action.warning.herderPermissionUnsupported') };
      }
      const permissionId = String((parsed as any).permission_id ?? (parsed as any).permissionId ?? '').trim();
      if (!permissionId) {
        return { type: 'warning', content: tShared(locale, 'lark.action.warning.herderPermissionExpired') };
      }
      const approved = action === 'herder_permission_approve';
      try {
        await this.runtime.resolvePermission(task.sessionId, permissionId, approved);
      } catch (error) {
        const code = (error as { code?: string; statusCode?: number } | null)?.code;
        const statusCode = (error as { statusCode?: number } | null)?.statusCode;
        if (code === 'PERMISSION_NOT_FOUND' || code === 'PERMISSION_EXPIRED' || statusCode === 404 || statusCode === 409) {
          return { type: 'warning', content: tShared(locale, 'lark.action.warning.herderPermissionExpired') };
        }
        this.log.warn({ error, taskId, sessionId: task.sessionId, permissionId, approved }, '响应飞书 Herdr 终端语义确认失败');
        return {
          type: 'error',
          content: tShared(locale, 'lark.action.error.herderPermissionFailed', {
            message: error instanceof Error ? error.message : String(error)
          })
        };
      }
      void task.requestUpdate?.('running', false).catch(() => undefined);
      return {
        type: 'success',
        content: tShared(locale, approved ? 'lark.action.success.herderPermissionApproved' : 'lark.action.success.herderPermissionDeclined')
      };
    }

    if (action === 'retry') {
      if (task.state !== 'failed' && task.state !== 'interrupted') return { type: 'warning', content: tShared(locale, 'lark.action.warning.onlyFailedOrInterruptedRetry') };
      task.state = 'queued';
      task.group.tail = task.group.tail.then(() => this.runTurn(task)).catch(error => {
        this.log.error({ error, chatId: task.event.chatId, messageId: task.event.messageId }, '重试飞书任务失败');
        this.pushTaskError(task, tShared(getActiveServerLocale(), 'lark.action.error.retryFailed', { message: error instanceof Error ? error.message : String(error) }));
        task.state = 'failed';
        task.requestUpdate?.('failed', false).catch(() => undefined);
      });
      return { type: 'success', content: tShared(locale, 'lark.action.success.retrying') };
    }

    return { type: 'error', content: tShared(locale, 'lark.action.error.unsupported') };
  }

  private async handleOutputPluginAction(
    action: string,
    value: Record<string, unknown>,
    operatorOpenId?: string,
    context?: LarkCardActionContext
  ): Promise<LarkCardActionResult> {
    const locale = getActiveServerLocale();
    const hintedPluginId = typeof value.plugin_id === 'string' && value.plugin_id.trim()
      ? normalizeOutputPluginId(value.plugin_id)
      : undefined;

    if (action === 'ask_user_question_preview') {
      return { type: 'info', content: tShared(locale, 'lark.plugin.preview.ask') };
    }
    if (action === 'confirm_action_preview') {
      return { type: 'info', content: tShared(locale, 'lark.plugin.preview.confirm') };
    }
    if (action === 'output_plugin_preview') {
      return { type: 'info', content: tShared(locale, 'lark.plugin.preview.generic') };
    }

    const cardId = String(value.card_id ?? value.cardId ?? '').trim();
    if (!cardId) return { type: 'error', content: tShared(locale, 'lark.plugin.error.missingCardId') };

    const record = await this.lookupPluginCard(cardId, hintedPluginId);
    if (!record) return { type: 'warning', content: tShared(locale, 'lark.plugin.warning.cardExpired') };

    const plugin = this.resolvedPluginRegistry.get(record.pluginId);
    if (!plugin) return { type: 'warning', content: tShared(locale, 'lark.plugin.warning.notLoaded', { pluginId: record.pluginId }) };
    const adapter = this.larkPluginAdapters.resolve(plugin);
    if (!adapter || !adapter.parseAction) {
      return { type: 'error', content: tShared(locale, 'lark.plugin.error.callbackUnsupported') };
    }

    const botConfig = (this.reconcileConfig?.appId === record.appId ? this.reconcileConfig : undefined)
      ?? (await readLarkConfig(this.configRepository, record.appId))
      ?? ({
        appId: record.appId,
        appSecret: '',
        listening: true,
        groupToolsEnabled: false,
        groupToolsAllowSend: false,
        groupSessionScope: 'user',
        pushIntervalMs: 1_000,
        hideTraceOnComplete: false,
        quietReply: false,
        mentionOnProgressCard: false,
        allowedUsers: [],
        allowedEmails: [],
        allowedBots: [],
        peerBotsAllowed: true,
        highRiskAllowedUsers: [],
        highRiskAllowedEmails: [],
        highRiskPattern: defaultHighRiskPattern,
        gateEnabled: false,
        softGateEnabled: false,
        hardGateEnabled: false,
        hookTrustConfirmed: false,
        preInjectPrompt: '',
        ...(record.webBaseUrl ? { webBaseUrl: record.webBaseUrl } : {})
      } satisfies StoredLarkConfig);

    const allowed = await this.isOperatorAllowed(botConfig, operatorOpenId, record.chatId);
    if (!allowed) {
      return { type: 'warning', content: tShared(locale, 'lark.plugin.warning.notAllowed') };
    }

    const parsedAction = adapter.parseAction(record.spec, action, value, context?.formValue, locale);
    if (!parsedAction.ok) {
      return { type: 'warning', content: parsedAction.error };
    }

    // 限制联系人姓名查询在回调关键路径上的最大等待时长（1s），避免冷缓存超时拖垮飞书 3s 回调窗口。
    const submitted = await this.submitOutputPluginCardInteraction({
      record,
      plugin,
      adapter,
      botConfig,
      operatorOpenId,
      interaction: parsedAction.interaction,
      cardMessageId: context?.openMessageId?.trim() || record.messageId,
      immediateCardPatch: false,
      locale
    });
    if (!submitted.ok) {
      return { type: 'error', content: tShared(locale, 'lark.plugin.error.submitFailed', { message: submitted.error }) };
    }
    if (submitted.alreadySubmitted) {
      return {
        type: 'info',
        content: tShared(
          locale,
          submitted.didSkip
            ? 'lark.plugin.info.alreadySkippedAsk'
            : submitted.isAsk
              ? 'lark.plugin.info.alreadyAnsweredAsk'
              : 'lark.plugin.info.alreadyResponded'
        ),
        ...(submitted.card ? { card: submitted.card } : {})
      };
    }
    const successKey = submitted.didSkip
      ? 'lark.plugin.success.skippedAsk'
      : submitted.isAsk
        ? 'lark.plugin.success.submittedAsk'
        : submitted.isConfirm && !this.resolvedOutputPlugins
          ? 'lark.plugin.success.submittedConfirm'
          : 'lark.plugin.success.submittedGeneric';
    return {
      type: 'success',
      content: tShared(locale, successKey),
      ...(submitted.card ? { card: submitted.card } : {})
    };
  }

  private async submitOutputPluginCardInteraction(input: {
    record: PersistedLarkOutputPluginCard;
    plugin: NonNullable<ReturnType<OutputPluginRegistry['get']>>;
    adapter: NonNullable<ReturnType<LarkOutputPluginAdapterRegistry['resolve']>>;
    botConfig: StoredLarkConfig;
    operatorOpenId?: string;
    interaction: {
      answers?: any[];
      skip?: boolean;
      decision?: 'confirm' | 'cancel';
      decisionLabel?: string;
      risk?: 'low' | 'medium' | 'high';
      comment?: string;
      actionValue?: string;
      actionLabel?: string;
      fields?: Array<{ name: string; label: string; value: string; displayValue?: string }>;
      note?: string;
    };
    cardMessageId?: string;
    immediateCardPatch: boolean;
    locale: Locale;
  }): Promise<
    | {
        ok: true;
        alreadySubmitted: boolean;
        didSkip: boolean;
        isAsk: boolean;
        isConfirm: boolean;
        actedBy?: string;
        taskId?: string;
        card?: Record<string, unknown>;
      }
    | { ok: false; error: string }
  > {
    const { record, plugin, adapter, botConfig, operatorOpenId, interaction, locale } = input;
    const cardId = record.cardId;
    const actedBy = await resolveReactionActorName({
      operatorOpenId,
      allowedUsers: botConfig.allowedUsers,
      service: this.service
    });

    const cardMessageId = input.cardMessageId?.trim() || record.messageId;
    const webBaseUrl = record.webBaseUrl ?? botConfig.webBaseUrl;
    const isAsk = plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID;
    const isConfirm = plugin.id === BUILTIN_CONFIRM_ACTION_PLUGIN_ID;
    const normalizedOperatorOpenId = normalizeLarkMentionOpenId(operatorOpenId, { excludeOpenId: this.botOpenId });
    if (normalizedOperatorOpenId) {
      void recordLarkSessionInitiator({
        sessionId: record.sessionId,
        openId: normalizedOperatorOpenId,
        appId: record.appId,
        chatId: record.chatId,
        botOpenId: this.botOpenId,
        turnTracker: this.turnTracker,
        cardMappings: this.cardMappings
      });
    }
    const answerMentionOpenId = normalizeLarkMentionOpenId(record.mentionOpenId ?? normalizedOperatorOpenId, { excludeOpenId: this.botOpenId });

    const buildAnsweredCardBundle = async (payload: unknown): Promise<{
      card: Record<string, unknown>;
      badge: LarkCardSourceBadge;
      mentionOpenId?: string;
      fallbackCard?: () => Record<string, unknown>;
    } | undefined> => {
      if (!adapter.buildAnsweredCard) return undefined;
      const p = payload && typeof payload === 'object' ? payload as Record<string, unknown> : undefined;
      const answerSource = p?.source === 'web' || p?.source === 'lark' || p?.source === 'assistant' ? p.source : 'lark';
      const responderName = typeof p?.responderName === 'string' && p.responderName.trim()
        ? p.responderName.trim()
        : typeof p?.answeredBy === 'string' && p.answeredBy.trim()
          ? p.answeredBy.trim()
          : typeof p?.decidedBy === 'string' && p.decidedBy.trim()
            ? p.decidedBy.trim()
            : typeof p?.actedBy === 'string' && p.actedBy.trim()
              ? p.actedBy.trim()
              : undefined;
      const answerBadge = buildInteractionSourceLarkBadge(answerSource, locale, { responderName });
      const cardInput = {
        plugin,
        payload,
        sessionId: record.sessionId,
        webBaseUrl,
        sourceBadge: answerBadge,
        ...(answerMentionOpenId ? { mentionOpenId: answerMentionOpenId } : {}),
        locale
      };
      const runningTasks = await this.runningTasksFor(record.sessionId);
      const baseCard = ensureLarkCardUpdateMulti(
        withLarkCardMention(
          withLarkCardSourceBadge(adapter.buildAnsweredCard(cardInput), answerBadge),
          answerMentionOpenId,
          { excludeOpenId: this.botOpenId }
        )
      );
      const card = runningTasks.length
        ? withLarkCardRunningTasks(baseCard, runningTasks, { webBaseUrl, locale })
        : baseCard;
      const fallbackCard = adapter.buildAnsweredFallbackCard
        ? () => ensureLarkCardUpdateMulti(
            withLarkCardMention(
              withLarkCardSourceBadge(adapter.buildAnsweredFallbackCard!(cardInput), answerBadge),
              answerMentionOpenId,
              { excludeOpenId: this.botOpenId }
            )
          )
        : undefined;
      return {
        card,
        badge: answerBadge,
        ...(answerMentionOpenId ? { mentionOpenId: answerMentionOpenId } : {}),
        ...(fallbackCard ? { fallbackCard } : {})
      };
    };

    const collectTargetCardMessageIds = async (): Promise<string[]> => {
      const ids = new Set<string>();
      if (cardMessageId) ids.add(cardMessageId);
      for (const local of this.pluginCards.values()) {
        if (
          local.appId === record.appId
          && local.sessionId === record.sessionId
          && local.pluginId === record.pluginId
          && local.instanceId === record.instanceId
          && local.messageId?.trim()
        ) {
          ids.add(local.messageId.trim());
        }
      }
      if (this.cardMappings) {
        const channel = this.cardChannelForPlugin(record.pluginId);
        const persisted = await this.cardMappings.list(channel).catch(() => []);
        for (const mapping of persisted) {
          if (mapping.sessionId !== record.sessionId || !mapping.extra) continue;
          try {
            const parsed = this.normalizePersistedCard(JSON.parse(mapping.extra) as Record<string, unknown>);
            if (
              parsed
              && parsed.appId === record.appId
              && parsed.pluginId === record.pluginId
              && parsed.instanceId === record.instanceId
              && parsed.messageId?.trim()
            ) {
              ids.add(parsed.messageId.trim());
            }
          } catch { /* ignore malformed */ }
        }
      }
      return [...ids];
    };

    const patchTargetCardsNow = async (bundle: Awaited<ReturnType<typeof buildAnsweredCardBundle>>) => {
      if (!bundle || typeof this.service.updateInteractiveCard !== 'function' || this.stopped) return;
      const targetIds = await collectTargetCardMessageIds();
      for (const targetMessageId of targetIds) {
        if (this.stopped) return;
        const patchResult = await updateInteractiveCardWithRetry({
          service: this.service,
          messageId: targetMessageId,
          card: bundle.card,
          sourceBadge: bundle.badge,
          ...(bundle.mentionOpenId ? { mentionOpenId: bundle.mentionOpenId } : {}),
          ...(bundle.fallbackCard ? { fallbackCard: bundle.fallbackCard } : {}),
          onRetryWarning: details => {
            this.log.warn(
              { ...details, cardId, pluginId: plugin.id, instanceId: record.instanceId, sessionId: record.sessionId },
              '飞书交互插件锁定卡片异步兜底 PATCH 遇到瞬态错误，准备重试'
            );
          }
        });
        if (!patchResult.ok) {
          this.log.warn(
            {
              error: patchResult.error,
              ...patchResult.telemetry,
              cardId,
              pluginId: plugin.id,
              instanceId: record.instanceId,
              sessionId: record.sessionId,
              messageId: targetMessageId
            },
            '更新飞书交互插件锁定卡片失败'
          );
        } else if (patchResult.usedFallback) {
          this.log.warn(
            { cardId, pluginId: plugin.id, instanceId: record.instanceId, sessionId: record.sessionId, messageId: targetMessageId },
            '飞书交互插件锁定卡片触发 Schema 降级，已通过极简锁定卡完成更新'
          );
        }
      }
    };

    // 关键修复：绝对不要在 `card.action.trigger` 同步返回前直接 await PATCH！
    // 1) 按钮回调路径：同步返回 card，延迟异步 PATCH 兜底；
    // 2) 表情回应路径（无同步卡片回包）：立即执行 PATCH 锁定卡片。
    const applyCardPatch = async (bundle: Awaited<ReturnType<typeof buildAnsweredCardBundle>>) => {
      if (!bundle || typeof this.service.updateInteractiveCard !== 'function' || this.stopped) return;
      if (input.immediateCardPatch) {
        await patchTargetCardsNow(bundle);
        return;
      }
      const delayMs = Math.max(0, this.postCallbackCardPatchDelayMs);
      const timer = setTimeout(() => {
        this.postCallbackTimers.delete(timer);
        void patchTargetCardsNow(bundle);
      }, delayMs);
      timer.unref?.();
      this.postCallbackTimers.add(timer);
    };

    let dispatchedTaskId: string | undefined;
    const dispatchFollowUp = async (params: {
      prompt: string;
      agentPrompt: string;
      origin: string;
      clientMessageId: string;
      payload: unknown;
    }) => {
      const groupKey = `${record.appId}:outp:${record.sessionId}`;
      let group = this.groups.get(groupKey);
      if (!group) {
        group = { boundSessionId: record.sessionId, tail: Promise.resolve() };
        this.groups.set(groupKey, group);
      } else {
        group.boundSessionId = record.sessionId;
      }

      const displaySummary = plugin.summarizeInteraction
        ? plugin.summarizeInteraction(params.payload)
        : tShared(locale, 'lark.plugin.respondedSummary', { name: plugin.name });

      const isHandoverTarget = (record.chatType || 'group') === 'group'
        && await this.isHandoverBoundSession(record.appId, record.chatId, record.sessionId);
      let resolvedThreadId = record.threadId?.trim() || undefined;
      let resolvedRootId = record.rootId?.trim() || undefined;
      if (!isHandoverTarget && (record.replyInThread || resolvedThreadId) && !resolvedThreadId) {
        const backfilled = await this.resolveMessageThreadMetadata({
          appId: record.appId,
          chatId: record.chatId,
          sessionId: record.sessionId,
          messageId: cardMessageId,
          replyToMessageId: record.replyToMessageId,
          threadId: resolvedThreadId,
          rootId: resolvedRootId
        });
        if (backfilled.threadId) {
          resolvedThreadId = backfilled.threadId;
          if (!resolvedRootId && backfilled.rootId) resolvedRootId = backfilled.rootId;
          const updatedRecord: PersistedLarkOutputPluginCard = {
            ...record,
            threadId: resolvedThreadId,
            ...(resolvedRootId ? { rootId: resolvedRootId } : {})
          };
          this.pluginCards.set(updatedRecord.cardId, updatedRecord);
          if (this.cardMappings) {
            const channel = this.cardChannelForPlugin(updatedRecord.pluginId);
            void this.cardMappings.save({
              id: `${channel}:${updatedRecord.cardId}`,
              channel,
              externalId: updatedRecord.cardId,
              sessionId: updatedRecord.sessionId,
              extra: JSON.stringify(updatedRecord),
              createdAt: updatedRecord.createdAt
            }).catch(() => undefined);
          }
        }
      }

      const syntheticEvent: LarkMessageEvent = {
        messageId: record.replyToMessageId || record.messageId || `outp-reply-${record.cardId}`,
        chatId: record.chatId,
        chatType: record.chatType || 'group',
        ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
        ...(resolvedRootId ? { rootId: resolvedRootId } : {}),
        messageType: 'text',
        content: JSON.stringify({ text: displaySummary }),
        ...(operatorOpenId ? { senderOpenId: operatorOpenId } : {}),
        senderType: 'user',
        mentions: []
      };

      const followUpTask: LarkTask = {
        id: `lark_${isAsk ? 'askq' : 'outp'}_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        group,
        event: syntheticEvent,
        prompt: params.prompt,
        resources: [],
        config: botConfig,
        state: 'queued',
        events: [],
        turn: 0,
        sessionId: record.sessionId,
        ...(isHandoverTarget
          ? {
              handoverForceMainThread: true,
              ...(record.replyInThread || resolvedThreadId ? { forceSendInMainStream: true } : {})
            }
          : (record.replyInThread || resolvedThreadId ? { forceReplyInThread: true } : {})),
        origin: params.origin,
        agentPromptOverride: params.agentPrompt,
        clientMessageId: params.clientMessageId,
        taskDisplayName: displaySummary,
        skipReaction: true,
        ...(normalizedOperatorOpenId ?? answerMentionOpenId ? { mentionOpenId: normalizedOperatorOpenId ?? answerMentionOpenId } : {})
      };

      this.tasks.set(followUpTask.id, followUpTask);
      if (this.tasks.size > 5_000) this.tasks.delete(this.tasks.keys().next().value!);

      const runPromise = group.tail.then(() => this.runTurn(followUpTask));
      group.tail = runPromise.catch(error => {
        this.log.error({ error, cardId, pluginId: plugin.id, sessionId: record.sessionId }, '飞书交互插件续跑轮次失败');
      });

      if (this.runtime.dispatch) {
        await runPromise;
      }
      dispatchedTaskId = followUpTask.runtimeTaskId ?? followUpTask.id;
      return { id: dispatchedTaskId, status: followUpTask.state };
    };

    try {
      const outputPluginsService = this.resolvedOutputPlugins;
      const specTitle = plugin.getTitle?.(record.spec);

      if (outputPluginsService) {
        const result = await outputPluginsService.submitInteraction({
          pluginId: plugin.id,
          sessionId: record.sessionId,
          instanceId: record.instanceId,
          ...(specTitle ? { title: specTitle } : {}),
          source: 'lark',
          actedBy,
          ...interaction,
          dispatchTurn: dispatchFollowUp
        });
        if (result.status === 'already_submitted') {
          const alreadySkipped = isAsk && isAskUserQuestionSkipped(result.existing as AskUserQuestionAnswerPayload | undefined);
          const bundle = await buildAnsweredCardBundle(result.existing);
          await applyCardPatch(bundle);
          return {
            ok: true,
            alreadySubmitted: true,
            didSkip: alreadySkipped,
            isAsk,
            isConfirm,
            actedBy,
            ...(bundle ? { card: bundle.card } : {})
          };
        }
        const didSkip = isAsk && isAskUserQuestionSkipped(result.payload as AskUserQuestionAnswerPayload | undefined);
        const bundle = await buildAnsweredCardBundle(result.payload);
        await applyCardPatch(bundle);
        return {
          ok: true,
          alreadySubmitted: false,
          didSkip,
          isAsk,
          isConfirm,
          actedBy,
          ...(dispatchedTaskId ? { taskId: dispatchedTaskId } : {}),
          ...(bundle ? { card: bundle.card } : {})
        };
      }

      // 独立单测 / 未注入 OutputPluginService 时的本地幂等兜底
      const localKey = `${plugin.id}:${record.sessionId}:${record.instanceId}`;
      const existing = this.localAnsweredPlugins.get(localKey);
      if (existing) {
        const alreadySkipped = isAsk && isAskUserQuestionSkipped(existing as AskUserQuestionAnswerPayload | undefined);
        const bundle = await buildAnsweredCardBundle(existing);
        await applyCardPatch(bundle);
        return {
          ok: true,
          alreadySubmitted: true,
          didSkip: alreadySkipped,
          isAsk,
          isConfirm,
          actedBy,
          ...(bundle ? { card: bundle.card } : {})
        };
      }

      if (isAsk) {
        const isSkip = Boolean(interaction.skip);
        const payload: AskUserQuestionAnswerPayload = {
          version: 1,
          questionId: record.instanceId,
          ...(specTitle ? { title: specTitle } : {}),
          ...(isSkip ? { status: 'skipped' as const, skipped: true } : {}),
          source: 'lark',
          ...(actedBy ? { answeredBy: actedBy } : {}),
          answeredAt: now(),
          answers: isSkip ? [] : (interaction.answers ?? []) as AskUserQuestionAnswerItem[]
        };
        this.localAnsweredPlugins.set(localKey, payload);
        if (!isSkip) {
          await dispatchFollowUp({
            prompt: serializeAskUserQuestionAnswer(payload),
            agentPrompt: formatAskUserQuestionAnswerForAgent(payload),
            origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
            clientMessageId: `askq:${record.sessionId}:${record.instanceId}`,
            payload
          });
        }
        const bundle = await buildAnsweredCardBundle(payload);
        await applyCardPatch(bundle);
        return {
          ok: true,
          alreadySubmitted: false,
          didSkip: isSkip,
          isAsk,
          isConfirm,
          actedBy,
          ...(dispatchedTaskId ? { taskId: dispatchedTaskId } : {}),
          ...(bundle ? { card: bundle.card } : {})
        };
      }

      if (isConfirm) {
        const confirmSpec = record.spec as ConfirmActionSpec;
        const decision = interaction.decision ?? 'confirm';
        const decisionLabel = interaction.decisionLabel?.trim()
          || (decision === 'confirm' ? confirmSpec.confirmLabel : confirmSpec.cancelLabel)
          || tShared(locale, decision === 'confirm' ? 'lark.plugin.confirmDefaultLabel' : 'lark.plugin.cancelDefaultLabel');
        const comment = interaction.comment?.trim() || undefined;
        const payload: ConfirmActionInteractionPayload = {
          version: 1,
          pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
          actionId: record.instanceId,
          ...(specTitle ? { title: specTitle } : {}),
          ...(interaction.risk ?? confirmSpec.risk ? { risk: interaction.risk ?? confirmSpec.risk } : {}),
          decision,
          decisionLabel,
          ...(comment ? { comment } : {}),
          source: 'lark',
          ...(actedBy ? { decidedBy: actedBy } : {}),
          decidedAt: now()
        };
        this.localAnsweredPlugins.set(localKey, payload);
        await dispatchFollowUp({
          prompt: serializeConfirmActionInteraction(payload),
          agentPrompt: formatConfirmActionInteractionForAgent(payload),
          origin: CONFIRM_ACTION_INTERACTION_ORIGIN,
          clientMessageId: `outp:${plugin.id}:${record.sessionId}:${record.instanceId}`,
          payload
        });
        const bundle = await buildAnsweredCardBundle(payload);
        await applyCardPatch(bundle);
        return {
          ok: true,
          alreadySubmitted: false,
          didSkip: false,
          isAsk,
          isConfirm,
          actedBy,
          ...(dispatchedTaskId ? { taskId: dispatchedTaskId } : {}),
          ...(bundle ? { card: bundle.card } : {})
        };
      }

      const fallbackPayload = {
        version: 1 as const,
        pluginId: plugin.id,
        pluginName: plugin.name,
        instanceId: record.instanceId,
        ...(specTitle ? { title: specTitle } : {}),
        source: 'lark' as const,
        ...(actedBy ? { actedBy } : {}),
        actedAt: now(),
        ...(interaction.actionValue ? { actionValue: interaction.actionValue } : {}),
        ...(interaction.actionLabel ? { actionLabel: interaction.actionLabel } : {}),
        fields: interaction.fields ?? [],
        ...(interaction.note ? { note: interaction.note } : {})
      };
      this.localAnsweredPlugins.set(localKey, fallbackPayload);
      await dispatchFollowUp({
        prompt: plugin.serializeInteraction!(fallbackPayload),
        agentPrompt: plugin.formatInteractionForAgent!(fallbackPayload),
        origin: plugin.interactionOrigin!,
        clientMessageId: `outp:${plugin.id}:${record.sessionId}:${record.instanceId}`,
        payload: fallbackPayload
      });
      const bundle = await buildAnsweredCardBundle(fallbackPayload);
      await applyCardPatch(bundle);
      return {
        ok: true,
        alreadySubmitted: false,
        didSkip: false,
        isAsk,
        isConfirm,
        actedBy,
        ...(dispatchedTaskId ? { taskId: dispatchedTaskId } : {}),
        ...(bundle ? { card: bundle.card } : {})
      };
    } catch (error) {
      this.log.error({ error, cardId, pluginId: plugin.id, sessionId: record.sessionId }, '处理飞书交互插件提交失败');
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async isReactionOperatorAllowed(
    config: StoredLarkConfig,
    event: LarkReactionEvent,
    chatId?: string
  ): Promise<boolean> {
    return isLarkOperatorAllowed({
      config,
      ...(event.operatorId ? { operatorOpenId: event.operatorId } : {}),
      operatorType: event.operatorType,
      ...(event.operatorIdentity ? { operatorIdentity: event.operatorIdentity } : {}),
      ...(chatId ? { chatId } : {}),
      service: this.service,
      ...(this.configRepository ? { repository: this.configRepository } : {}),
      log: this.log
    });
  }

  private async lookupPluginCardByMessageId(
    messageId: string,
    appId?: string
  ): Promise<PersistedLarkOutputPluginCard | undefined> {
    const targetMessageId = messageId.trim();
    if (!targetMessageId) return undefined;
    let askCandidate: PersistedLarkOutputPluginCard | undefined;
    for (const record of this.pluginCards.values()) {
      if (record.messageId !== targetMessageId) continue;
      if (appId && record.appId !== appId) continue;
      if (record.pluginId === BUILTIN_CONFIRM_ACTION_PLUGIN_ID) return record;
      if (record.pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID && !askCandidate) {
        askCandidate = record;
      }
    }
    if (!this.cardMappings) return askCandidate;
    for (const channel of [LARK_OUTPUT_PLUGIN_CARD_CHANNEL, LARK_ASK_CARD_CHANNEL]) {
      const persisted = await this.cardMappings.list(channel).catch(() => []);
      for (const mapping of persisted) {
        if (!mapping.extra) continue;
        try {
          const parsed = this.normalizePersistedCard(JSON.parse(mapping.extra) as Record<string, unknown>);
          if (!parsed || parsed.messageId !== targetMessageId) continue;
          if (appId && parsed.appId !== appId) continue;
          this.pluginCards.set(parsed.cardId, parsed);
          if (parsed.pluginId === BUILTIN_CONFIRM_ACTION_PLUGIN_ID) return parsed;
          if (parsed.pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID && !askCandidate) {
            askCandidate = parsed;
          }
        } catch { /* ignore malformed */ }
      }
    }
    return askCandidate;
  }

  private findPendingHerderPermissionByMessageId(
    messageId: string,
    appId?: string
  ): { task: LarkTask; permissionId: string } | undefined {
    const targetMessageId = messageId.trim();
    if (!targetMessageId) return undefined;
    for (const task of [...this.tasks.values()].reverse()) {
      if (task.cardMessageId !== targetMessageId || task.state !== 'running' || !task.sessionId) continue;
      if (appId && task.config.appId !== appId) continue;
      const permissions = new Map<string, Record<string, unknown>>();
      for (const entry of task.events) {
        if (entry.type !== 'permission_request') continue;
        const data = (entry.data ?? {}) as Record<string, unknown>;
        const permId = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : '';
        if (!permId) continue;
        const existing = permissions.get(permId);
        permissions.set(permId, existing ? { ...existing, ...data } : { ...data });
      }
      for (const [permissionId, data] of [...permissions.entries()].reverse()) {
        if (String(data.status ?? 'pending') !== 'pending') continue;
        const summary = summarizeHerderBlockedPrompt({
          title: typeof data.title === 'string' ? data.title : undefined,
          preview: typeof data.preview === 'string' ? data.preview : undefined
        });
        if (summary.tier === 'semantic') {
          return { task, permissionId };
        }
      }
    }
    return undefined;
  }

  private async resolveMessageThreadMetadata(input: {
    appId: string;
    chatId: string;
    sessionId: string;
    messageId?: string;
    replyToMessageId?: string;
    threadId?: string;
    rootId?: string;
    timeoutMs?: number;
  }): Promise<{ threadId?: string; rootId?: string }> {
    let threadId = input.threadId?.trim() || undefined;
    let rootId = input.rootId?.trim() || undefined;
    if (threadId) return { threadId, ...(rootId ? { rootId } : {}) };

    const candidateMessageIds = [input.messageId?.trim(), input.replyToMessageId?.trim()]
      .filter((id): id is string => Boolean(id && id.startsWith('om_')));

    for (const id of candidateMessageIds) {
      const tracked = this.turnTracker?.getBotMessage(id);
      if (tracked && tracked.appId === input.appId && tracked.threadId?.trim()) {
        threadId = tracked.threadId.trim();
        if (!rootId && tracked.rootId?.trim()) rootId = tracked.rootId.trim();
        return { threadId, ...(rootId ? { rootId } : {}) };
      }
    }

    const session = await this.runtime.getSession(input.sessionId).catch(() => undefined);
    if (session?.source && session.sourceId) {
      const parsedBinding = parseLarkSessionSourceBinding(session.source, session.sourceId);
      if (
        parsedBinding
        && parsedBinding.appId === input.appId
        && parsedBinding.chatId === input.chatId
        && parsedBinding.scope?.startsWith('thread:')
      ) {
        const scopedThread = parsedBinding.scope.slice('thread:'.length).trim();
        if (scopedThread.startsWith('omt_')) {
          threadId = scopedThread;
          return { threadId, ...(rootId ? { rootId } : {}) };
        }
      }
    }

    const lookupMessageId = candidateMessageIds[0];
    if (lookupMessageId && typeof this.service.getMessage === 'function') {
      const timeoutMs = Math.max(50, input.timeoutMs ?? 500);
      let timer: NodeJS.Timeout | undefined;
      try {
        const meta = await Promise.race([
          this.service.getMessage(lookupMessageId),
          new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), timeoutMs);
            timer.unref?.();
          })
        ]);
        const metaThreadId = meta?.threadId?.trim();
        const metaRootId = meta?.rootId?.trim();
        if (metaThreadId) threadId = metaThreadId;
        if (!rootId && metaRootId) rootId = metaRootId;
      } catch {
        // 最佳努力回填 threadId，失败不阻断交互回调续跑
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    return {
      ...(threadId ? { threadId } : {}),
      ...(rootId ? { rootId } : {})
    };
  }

  private async lookupBotReplyTargetByMessageId(
    messageId: string,
    appId: string
  ): Promise<
    | { kind: 'not_awaiting' }
    | {
        kind: 'bot_reply';
        sessionId: string;
        chatId: string;
        chatType: string;
        threadId?: string;
        rootId?: string;
        replyToMessageId?: string;
        replyInThread?: boolean;
      }
    | undefined
  > {
    const targetMessageId = messageId.trim();
    if (!targetMessageId) return undefined;

    for (const task of [...this.tasks.values()].reverse()) {
      if (task.cardMessageId !== targetMessageId || task.config.appId !== appId) continue;
      if (task.state !== 'completed') return { kind: 'not_awaiting' };
      if (!task.sessionId) return { kind: 'not_awaiting' };
      const defaultForceMain = task.regexTrigger?.replyMode === 'main' || Boolean(task.handoverForceMainThread);
      const resolvedReplyInThread = task.replyMode
        ? task.replyMode === 'thread'
        : defaultForceMain
          ? false
          : task.regexTrigger
            ? task.regexTrigger.replyMode === 'thread'
            : Boolean(task.forceReplyInThread || task.event.threadId?.trim());
      return {
        kind: 'bot_reply',
        sessionId: task.sessionId,
        chatId: task.event.chatId,
        chatType: task.event.chatType || 'group',
        ...(resolvedReplyInThread && task.event.threadId ? { threadId: task.event.threadId } : {}),
        ...(resolvedReplyInThread && task.event.rootId ? { rootId: task.event.rootId } : {}),
        replyToMessageId: task.event.messageId,
        ...(resolvedReplyInThread ? { replyInThread: true } : {})
      };
    }

    const tracked = this.turnTracker?.getBotMessage(targetMessageId);
    if (tracked && tracked.appId === appId) {
      if (tracked.confirmable === false) return { kind: 'not_awaiting' };
      return {
        kind: 'bot_reply',
        sessionId: tracked.sessionId,
        chatId: tracked.chatId,
        chatType: tracked.chatType || 'group',
        ...(tracked.threadId ? { threadId: tracked.threadId } : {}),
        ...(tracked.rootId ? { rootId: tracked.rootId } : {}),
        ...(tracked.replyToMessageId ? { replyToMessageId: tracked.replyToMessageId } : {}),
        ...(tracked.replyInThread ? { replyInThread: true } : {})
      };
    }

    if (this.cardMappings) {
      const cardRows = await this.cardMappings.list(larkCardChannel(appId)).catch(() => []);
      for (const mapping of cardRows) {
        const persisted = persistedCardTask(mapping.extra);
        if (!persisted || persisted.card_message_id !== targetMessageId) continue;
        if (persisted.state !== 'completed') return { kind: 'not_awaiting' };
        return {
          kind: 'bot_reply',
          sessionId: mapping.sessionId,
          chatId: persisted.chat_id,
          chatType: persisted.chat_id.startsWith('oc_') ? 'group' : 'p2p',
          ...(persisted.reply_in_thread && persisted.thread_id ? { threadId: persisted.thread_id } : {}),
          ...(persisted.reply_message_id ? { replyToMessageId: persisted.reply_message_id } : {}),
          ...(persisted.reply_in_thread ? { replyInThread: true } : {})
        };
      }

      const syncRows = await this.cardMappings.list(larkSyncCardChannel(appId)).catch(() => []);
      for (const mapping of syncRows) {
        if (!mapping.extra) continue;
        try {
          const parsed = JSON.parse(mapping.extra) as {
            card_message_id?: string;
            session_id?: string;
            chat_id?: string;
            chat_type?: string;
            thread_id?: string;
            reply_message_id?: string;
            state?: string;
          };
          if (parsed.card_message_id !== targetMessageId) continue;
          if (parsed.state !== 'completed') return { kind: 'not_awaiting' };
          const sessionId = parsed.session_id || mapping.sessionId;
          const chatId = parsed.chat_id;
          if (!sessionId || !chatId) return { kind: 'not_awaiting' };
          return {
            kind: 'bot_reply',
            sessionId,
            chatId,
            chatType: parsed.chat_type || (chatId.startsWith('oc_') ? 'group' : 'p2p'),
            ...(parsed.thread_id ? { threadId: parsed.thread_id } : {}),
            ...(parsed.reply_message_id ? { replyToMessageId: parsed.reply_message_id } : {}),
            ...(parsed.thread_id || parsed.reply_message_id ? { replyInThread: true } : {})
          };
        } catch { /* ignore malformed */ }
      }
    }

    return undefined;
  }

  private async hasProcessedReactionConfirmation(appId: string, messageId: string): Promise<boolean> {
    const key = `${appId}:${messageId}`;
    if (this.processedReactionConfirmations.has(key)) return true;
    if (!this.cardMappings) return false;
    const existing = await this.cardMappings.get(larkReactionConfirmChannel(appId), messageId).catch(() => undefined);
    return Boolean(existing);
  }

  private async recordProcessedReactionConfirmation(input: {
    appId: string;
    messageId: string;
    sessionId: string;
    intent: LarkReactionConfirmIntent;
    emoji: string;
    operatorId?: string;
    actionTime?: string;
  }): Promise<void> {
    const key = `${input.appId}:${input.messageId}`;
    const at = now();
    this.processedReactionConfirmations.set(key, {
      intent: input.intent,
      emoji: input.emoji,
      ...(input.operatorId ? { operatorId: input.operatorId } : {}),
      at
    });
    if (this.processedReactionConfirmations.size > 5_000) {
      const oldest = this.processedReactionConfirmations.keys().next().value;
      if (oldest) this.processedReactionConfirmations.delete(oldest);
    }
    if (this.cardMappings) {
      const channel = larkReactionConfirmChannel(input.appId);
      await this.cardMappings.save({
        id: `${channel}:${input.messageId}`,
        channel,
        externalId: input.messageId,
        sessionId: input.sessionId,
        extra: JSON.stringify({
          appId: input.appId,
          messageId: input.messageId,
          intent: input.intent,
          emoji: input.emoji,
          ...(input.operatorId ? { operatorId: input.operatorId } : {}),
          ...(input.actionTime ? { actionTime: input.actionTime } : {}),
          at
        }),
        createdAt: at
      }).catch(error => {
        this.log.warn({ error, appId: input.appId, messageId: input.messageId }, '持久化飞书表情确认幂等记录失败');
      });
    }
  }

  /**
   * 处理 `im.message.reaction.created_v1` 表情回应交互确认（Issue #76）：
   * 依次匹配操作确认卡（builtin:confirm-action）、终端语义权限确认、无歧义询问卡（builtin:ask-user-question）
   * 以及已追踪的机器人完成态回复消息；完成授权校验、幂等去重、状态流转与可选轻量线程/引用回执。
   */
  async handleReaction(event: LarkReactionEvent, config: StoredLarkConfig): Promise<LarkReactionConfirmationResult> {
    if (config.reactionResponseEnabled === false) {
      return {
        handled: false,
        outcome: 'ignored',
        reason: 'disabled',
        messageId: event.messageId
      };
    }
    const preflight = evaluateReactionConfirmationPreflight({
      event,
      config: config.reactionConfirmation,
      botOpenId: this.botOpenId
    });
    if (!preflight.ok) {
      return {
        handled: false,
        outcome: 'ignored',
        reason: preflight.reason,
        messageId: event.messageId
      };
    }

    const { intent, emoji, config: reactionConfig } = preflight;
    const locale = getActiveServerLocale();

    // 1. 优先匹配结构化操作确认卡 / 询问卡（含跨重启 cardMappings 与 turn-sync 派发卡片）
    const pluginCard = await this.lookupPluginCardByMessageId(event.messageId, config.appId);
    if (pluginCard) {
      const targetKind = pluginCard.pluginId === BUILTIN_CONFIRM_ACTION_PLUGIN_ID
        ? 'confirm_action_card' as const
        : 'ask_user_question_card' as const;
      const allowed = await this.isReactionOperatorAllowed(config, event, pluginCard.chatId);
      if (!allowed) {
        this.log.warn({ messageId: event.messageId, operatorId: event.operatorId, appId: config.appId, targetKind }, '飞书表情确认操作人未在机器人白名单中，已忽略');
        return { handled: true, outcome: 'ignored', reason: 'operator_not_allowed', targetKind, intent, emoji, messageId: event.messageId };
      }

      const plugin = this.resolvedPluginRegistry.get(pluginCard.pluginId);
      const adapter = plugin ? this.larkPluginAdapters.resolve(plugin) : undefined;
      if (!plugin || !adapter) {
        return { handled: true, outcome: 'ignored', reason: 'unsupported', targetKind, intent, emoji, messageId: event.messageId };
      }

      let interaction: Parameters<LarkMessageCoordinator['submitOutputPluginCardInteraction']>[0]['interaction'];
      if (targetKind === 'confirm_action_card') {
        const confirmSpec = pluginCard.spec as ConfirmActionSpec;
        const decision = intent === 'confirm' ? 'confirm' : 'cancel';
        interaction = {
          decision,
          decisionLabel: decision === 'confirm' ? confirmSpec.confirmLabel : confirmSpec.cancelLabel,
          risk: confirmSpec.risk
        };
      } else {
        const resolvedAsk = resolveAskUserQuestionReactionAction(pluginCard.spec as AskUserQuestionSpec, intent);
        if (!resolvedAsk.ok) {
          return {
            handled: true,
            outcome: 'ignored',
            reason: resolvedAsk.reason,
            targetKind,
            intent,
            emoji,
            messageId: event.messageId
          };
        }
        interaction = resolvedAsk.interaction;
      }

      const lockKey = `plugin:${pluginCard.pluginId}:${pluginCard.sessionId}:${pluginCard.instanceId}`;
      if (this.inFlightReactionConfirmations.has(lockKey)) {
        return { handled: true, outcome: 'ignored', reason: 'duplicate', targetKind, intent, emoji, messageId: event.messageId };
      }
      this.inFlightReactionConfirmations.add(lockKey);
      try {
        const submitted = await this.submitOutputPluginCardInteraction({
          record: pluginCard,
          plugin,
          adapter,
          botConfig: config,
          operatorOpenId: event.operatorId,
          interaction,
          cardMessageId: event.messageId,
          immediateCardPatch: true,
          locale
        });
        if (!submitted.ok) {
          return {
            handled: true,
            outcome: 'failed',
            reason: 'dispatch_failed',
            targetKind,
            intent,
            emoji,
            messageId: event.messageId,
            detail: submitted.error
          };
        }
        if (submitted.alreadySubmitted) {
          return {
            handled: true,
            outcome: 'ignored',
            reason: 'already_resolved',
            targetKind,
            intent,
            emoji,
            messageId: event.messageId
          };
        }
        const isHandoverPluginCard = pluginCard.chatType !== 'p2p'
          && await this.isHandoverBoundSession(config.appId, pluginCard.chatId, pluginCard.sessionId);
        const acked = reactionConfig.ackReply
          ? await sendReactionConfirmationAck({
              service: this.service,
              turnTracker: this.turnTracker,
              appId: config.appId,
              messageId: event.messageId,
              chatType: pluginCard.chatType,
              replyInThread: pluginCard.chatType !== 'p2p' && !isHandoverPluginCard,
              actorName: submitted.actedBy ?? event.operatorId,
              intent,
              emoji,
              locale,
              log: this.log
            })
          : false;
        return {
          handled: true,
          outcome: intent === 'confirm' ? 'confirmed' : 'rejected',
          targetKind,
          intent,
          emoji,
          messageId: event.messageId,
          sessionId: pluginCard.sessionId,
          ...(submitted.taskId ? { taskId: submitted.taskId } : {}),
          acked
        };
      } finally {
        this.inFlightReactionConfirmations.delete(lockKey);
      }
    }

    // 2. 匹配运行中任务卡片上的待确认 Herder 终端语义权限
    const pendingPerm = this.findPendingHerderPermissionByMessageId(event.messageId, config.appId);
    if (pendingPerm) {
      const { task, permissionId } = pendingPerm;
      const allowed = await this.isReactionOperatorAllowed(config, event, task.event.chatId);
      if (!allowed) {
        this.log.warn({ messageId: event.messageId, operatorId: event.operatorId, appId: config.appId, permissionId }, '飞书表情确认终端权限操作人未授权，已忽略');
        return { handled: true, outcome: 'ignored', reason: 'operator_not_allowed', targetKind: 'herder_permission', intent, emoji, messageId: event.messageId };
      }
      if (!this.runtime.resolvePermission || !task.sessionId) {
        return { handled: true, outcome: 'ignored', reason: 'unsupported', targetKind: 'herder_permission', intent, emoji, messageId: event.messageId };
      }
      const permKey = `${task.sessionId}:${permissionId}`;
      const lockKey = `herder:${permKey}`;
      if (this.resolvedHerderPermissions.has(permKey) || this.inFlightReactionConfirmations.has(lockKey)) {
        return { handled: true, outcome: 'ignored', reason: 'duplicate', targetKind: 'herder_permission', intent, emoji, messageId: event.messageId };
      }
      this.inFlightReactionConfirmations.add(lockKey);
      try {
        const approved = intent === 'confirm';
        await this.runtime.resolvePermission(task.sessionId, permissionId, approved);
        this.resolvedHerderPermissions.add(permKey);
        if (this.resolvedHerderPermissions.size > 5_000) {
          const oldest = this.resolvedHerderPermissions.values().next().value;
          if (oldest) this.resolvedHerderPermissions.delete(oldest);
        }
        void task.requestUpdate?.('running', false).catch(() => undefined);
        const actorName = await resolveReactionActorName({
          operatorOpenId: event.operatorId,
          allowedUsers: config.allowedUsers,
          service: this.service
        });
        const acked = reactionConfig.ackReply
          ? await sendReactionConfirmationAck({
              service: this.service,
              turnTracker: this.turnTracker,
              appId: config.appId,
              messageId: event.messageId,
              chatType: task.event.chatType,
              replyInThread: task.event.chatType !== 'p2p' && !task.handoverForceMainThread,
              actorName: actorName ?? event.operatorId,
              intent,
              emoji,
              locale,
              log: this.log
            })
          : false;
        return {
          handled: true,
          outcome: approved ? 'confirmed' : 'rejected',
          targetKind: 'herder_permission',
          intent,
          emoji,
          messageId: event.messageId,
          sessionId: task.sessionId,
          ...(task.runtimeTaskId ? { taskId: task.runtimeTaskId } : {}),
          acked
        };
      } catch (error) {
        const code = (error as { code?: string; statusCode?: number } | null)?.code;
        const statusCode = (error as { statusCode?: number } | null)?.statusCode;
        if (code === 'PERMISSION_NOT_FOUND' || code === 'PERMISSION_EXPIRED' || statusCode === 404 || statusCode === 409) {
          this.resolvedHerderPermissions.add(permKey);
          return { handled: true, outcome: 'ignored', reason: 'already_resolved', targetKind: 'herder_permission', intent, emoji, messageId: event.messageId };
        }
        this.log.warn({ error, messageId: event.messageId, sessionId: task.sessionId, permissionId }, '飞书表情响应 Herder 终端权限确认失败');
        return {
          handled: true,
          outcome: 'failed',
          reason: 'dispatch_failed',
          targetKind: 'herder_permission',
          intent,
          emoji,
          messageId: event.messageId,
          detail: error instanceof Error ? error.message : String(error)
        };
      } finally {
        this.inFlightReactionConfirmations.delete(lockKey);
      }
    }

    // 3. 当 targetScope === 'bot_messages' 时，匹配已追踪的机器人完成态回复卡片/文本消息
    if (reactionConfig.targetScope !== 'bot_messages') {
      return { handled: false, outcome: 'ignored', reason: 'not_target_message', intent, emoji, messageId: event.messageId };
    }

    const botTarget = await this.lookupBotReplyTargetByMessageId(event.messageId, config.appId);
    if (!botTarget) {
      return { handled: false, outcome: 'ignored', reason: 'not_target_message', intent, emoji, messageId: event.messageId };
    }
    if (botTarget.kind === 'not_awaiting') {
      return {
        handled: true,
        outcome: 'ignored',
        reason: 'message_not_awaiting_confirmation',
        targetKind: 'bot_reply_message',
        intent,
        emoji,
        messageId: event.messageId
      };
    }

    const allowed = await this.isReactionOperatorAllowed(config, event, botTarget.chatId);
    if (!allowed) {
      this.log.warn({ messageId: event.messageId, operatorId: event.operatorId, appId: config.appId }, '飞书表情确认机器人消息操作人未授权，已忽略');
      return { handled: true, outcome: 'ignored', reason: 'operator_not_allowed', targetKind: 'bot_reply_message', intent, emoji, messageId: event.messageId };
    }

    const lockKey = `botmsg:${config.appId}:${event.messageId}`;
    if (this.inFlightReactionConfirmations.has(lockKey)) {
      return { handled: true, outcome: 'ignored', reason: 'duplicate', targetKind: 'bot_reply_message', intent, emoji, messageId: event.messageId };
    }
    this.inFlightReactionConfirmations.add(lockKey);
    try {
      if (await this.hasProcessedReactionConfirmation(config.appId, event.messageId)) {
        return { handled: true, outcome: 'ignored', reason: 'duplicate', targetKind: 'bot_reply_message', intent, emoji, messageId: event.messageId };
      }

      const session = await this.runtime.getSession(botTarget.sessionId).catch(() => undefined);
      if (!session || session.archivedAt || ['failed', 'stopped'].includes(session.state)) {
        return { handled: true, outcome: 'ignored', reason: 'session_unavailable', targetKind: 'bot_reply_message', intent, emoji, messageId: event.messageId };
      }

      const actorName = await resolveReactionActorName({
        operatorOpenId: event.operatorId,
        allowedUsers: config.allowedUsers,
        service: this.service
      });
      const { prompt, agentPrompt } = buildBotMessageReactionConfirmationPrompts({
        actorName: actorName ?? event.operatorId,
        operatorOpenId: event.operatorId,
        intent,
        emoji,
        messageId: event.messageId,
        chatId: botTarget.chatId,
        locale
      });

      const normalizedOperatorOpenId = normalizeLarkMentionOpenId(event.operatorId, { excludeOpenId: this.botOpenId });
      if (normalizedOperatorOpenId) {
        void recordLarkSessionInitiator({
          sessionId: botTarget.sessionId,
          openId: normalizedOperatorOpenId,
          appId: config.appId,
          chatId: botTarget.chatId,
          botOpenId: this.botOpenId,
          turnTracker: this.turnTracker,
          cardMappings: this.cardMappings
        });
      }

      const groupKey = `${config.appId}:rconfirm:${botTarget.sessionId}`;
      let group = this.groups.get(groupKey);
      if (!group) {
        group = { boundSessionId: botTarget.sessionId, tail: Promise.resolve() };
        this.groups.set(groupKey, group);
      } else {
        group.boundSessionId = botTarget.sessionId;
      }

      const isHandoverTarget = (botTarget.chatType || 'group') === 'group'
        && await this.isHandoverBoundSession(config.appId, botTarget.chatId, botTarget.sessionId);
      let botTargetThreadId = botTarget.threadId?.trim() || undefined;
      let botTargetRootId = botTarget.rootId?.trim() || undefined;
      if (!isHandoverTarget && botTarget.replyInThread && !botTargetThreadId) {
        const backfilled = await this.resolveMessageThreadMetadata({
          appId: config.appId,
          chatId: botTarget.chatId,
          sessionId: botTarget.sessionId,
          messageId: event.messageId,
          replyToMessageId: botTarget.replyToMessageId,
          threadId: botTargetThreadId,
          rootId: botTargetRootId
        });
        if (backfilled.threadId) botTargetThreadId = backfilled.threadId;
        if (!botTargetRootId && backfilled.rootId) botTargetRootId = backfilled.rootId;
      }

      const syntheticEvent: LarkMessageEvent = {
        messageId: event.messageId,
        chatId: botTarget.chatId,
        chatType: botTarget.chatType || 'group',
        ...(botTargetThreadId ? { threadId: botTargetThreadId } : {}),
        ...(botTargetRootId ? { rootId: botTargetRootId } : {}),
        messageType: 'text',
        content: JSON.stringify({ text: prompt }),
        ...(event.operatorId ? { senderOpenId: event.operatorId } : {}),
        senderType: 'user',
        mentions: []
      };

      const followUpTask: LarkTask = {
        id: `lark_rconfirm_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        group,
        event: syntheticEvent,
        prompt,
        resources: [],
        config,
        state: 'queued',
        events: [],
        turn: 0,
        sessionId: botTarget.sessionId,
        ...(isHandoverTarget
          ? {
              handoverForceMainThread: true,
              ...(botTarget.replyInThread || botTargetThreadId ? { forceSendInMainStream: true } : {})
            }
          : (botTarget.replyInThread || botTargetThreadId ? { forceReplyInThread: true } : {})),
        origin: 'emoji',
        agentPromptOverride: agentPrompt,
        clientMessageId: larkReactionConfirmClientMessageId(config.appId, event.messageId),
        taskDisplayName: prompt,
        skipReaction: true,
        ...(normalizedOperatorOpenId ? { mentionOpenId: normalizedOperatorOpenId } : {})
      };

      this.tasks.set(followUpTask.id, followUpTask);
      if (this.tasks.size > 5_000) this.tasks.delete(this.tasks.keys().next().value!);

      const runPromise = group.tail.then(() => this.runTurn(followUpTask));
      group.tail = runPromise.catch(error => {
        this.log.error({ error, messageId: event.messageId, sessionId: botTarget.sessionId }, '飞书表情确认续跑轮次失败');
      });
      if (this.runtime.dispatch) {
        await runPromise;
      }
      if (followUpTask.state === 'failed' && followUpTask.failureReason) {
        return {
          handled: true,
          outcome: 'failed',
          reason: 'dispatch_failed',
          targetKind: 'bot_reply_message',
          intent,
          emoji,
          messageId: event.messageId,
          detail: followUpTask.failureReason
        };
      }

      await this.recordProcessedReactionConfirmation({
        appId: config.appId,
        messageId: event.messageId,
        sessionId: botTarget.sessionId,
        intent,
        emoji,
        operatorId: event.operatorId,
        actionTime: event.actionTime
      });

      const acked = reactionConfig.ackReply
        ? await sendReactionConfirmationAck({
            service: this.service,
            turnTracker: this.turnTracker,
            appId: config.appId,
            messageId: event.messageId,
            chatType: botTarget.chatType,
            replyInThread: botTarget.chatType !== 'p2p' && !isHandoverTarget,
            actorName: actorName ?? event.operatorId,
            intent,
            emoji,
            locale,
            log: this.log
          })
        : false;

      return {
        handled: true,
        outcome: intent === 'confirm' ? 'confirmed' : 'rejected',
        targetKind: 'bot_reply_message',
        intent,
        emoji,
        messageId: event.messageId,
        sessionId: botTarget.sessionId,
        taskId: followUpTask.runtimeTaskId ?? followUpTask.id,
        acked
      };
    } catch (error) {
      this.log.error({ error, messageId: event.messageId, sessionId: botTarget.sessionId }, '处理飞书机器人消息表情确认失败');
      return {
        handled: true,
        outcome: 'failed',
        reason: 'dispatch_failed',
        targetKind: 'bot_reply_message',
        intent,
        emoji,
        messageId: event.messageId,
        detail: error instanceof Error ? error.message : String(error)
      };
    } finally {
      this.inFlightReactionConfirmations.delete(lockKey);
    }
  }

  stop() {
    this.stopped = true;
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = undefined;
    for (const timer of this.postCallbackTimers) clearTimeout(timer);
    this.postCallbackTimers.clear();
    this.reconcileConfig = undefined;
    this.groups.clear();
    this.tasks.clear();
    this.handledMessages.clear();
    this.pluginCards.clear();
    this.localCardTracker.clear();
    this.localAnsweredPlugins.clear();
    this.inFlightReactionConfirmations.clear();
    this.processedReactionConfirmations.clear();
    this.resolvedHerderPermissions.clear();
  }

  private async resolveAppOwnerOpenId(retryOnMissing = false): Promise<string | undefined> {
    if (this.cachedAppOwnerOpenId !== undefined && (!retryOnMissing || this.cachedAppOwnerOpenId !== null)) {
      return this.cachedAppOwnerOpenId ?? undefined;
    }
    if (typeof this.service.getAppOwner !== 'function') {
      this.cachedAppOwnerOpenId = null;
      return undefined;
    }
    try {
      const owner = await this.service.getAppOwner();
      const openId = owner?.openId?.trim();
      this.cachedAppOwnerOpenId = openId && openId.startsWith('ou_') ? openId : null;
      return this.cachedAppOwnerOpenId ?? undefined;
    } catch (error) {
      this.log.warn({ error }, '读取飞书应用创建者失败，将按安全策略 fail-closed 处理');
      this.cachedAppOwnerOpenId = null;
      return undefined;
    }
  }

  /**
   * 项目变更类操作（绑定 / 切换 / 新建 / 解绑）安全校验：
   * 仅允许机器人创建者本人（优先使用显式配置的 `projectOwnerOpenId`，否则通过飞书 OpenAPI 自动解析应用创建者 open_id）操作；
   * 无法识别创建者时严格 fail-closed，防止多人大群中他人随意篡改绑定目录。
   */
  private async verifyProjectMutationOwner(
    config: StoredLarkConfig,
    operatorOpenId: string | undefined,
    botSender: boolean
  ): Promise<{ ok: true; ownerOpenId: string } | { ok: false; reason: string }> {
    const cleanOperator = operatorOpenId?.trim();
    if (botSender || !cleanOperator || !cleanOperator.startsWith('ou_')) {
      return { ok: false, reason: '仅机器人创建者本人可执行项目绑定、切换、新建或解绑操作。' };
    }
    const configuredOwner = config.projectOwnerOpenId?.trim();
    const expectedOwner = configuredOwner && configuredOwner.startsWith('ou_')
      ? configuredOwner
      : await this.resolveAppOwnerOpenId(true);
    if (!expectedOwner) {
      return {
        ok: false,
        reason: '无法识别飞书应用创建者身份（请确认应用已开通 application:application:self_manage 权限，或在 Web 飞书设置中填写「项目管理员 open_id」），已按安全策略拦截此变更操作。'
      };
    }
    if (cleanOperator !== expectedOwner) {
      return { ok: false, reason: '仅机器人创建者本人可执行项目绑定、切换、新建或解绑操作。' };
    }
    return { ok: true, ownerOpenId: expectedOwner };
  }

  private async sessionFor(
    group: LarkGroup,
    config: StoredLarkConfig,
    chatId: string,
    chatType: LarkMessageEvent['chatType'],
    scopeId: string,
    options: {
      allowMainRoute?: boolean;
      overrideTarget?: { agentId: string; model?: string; reasoningEffort?: string };
      preferredSessionId?: string;
      preferredSessionConfigKey?: string;
      regexExistingSessionId?: string;
    } = {}
  ) {
    // 托管群优先：这个群就是某个已存在会话的入口，不再按 sourceId 新建/复用，也不因配置变更换会话。
    if (group.boundSessionId) {
      const isUsableSession = (candidate: Session | undefined): boolean =>
        Boolean(candidate && !candidate.archivedAt && !['failed', 'stopped'].includes(candidate.state));
      let boundId = group.boundSessionId;
      let bound: Session | undefined = await this.runtime.getSession(boundId);
      if (bound && isUsableSession(bound)) {
        if (bound.permissionMode !== 'full-trust' && this.runtime.setPermissionMode) return this.runtime.setPermissionMode(bound.id, 'full-trust');
        return bound;
      }

      // 排队期间主会话可能刚完成交接（或存量绑定仍指向退休主会话）：再次动态解析并自愈后再决定。
      let refreshedId: string | undefined;
      try {
        const refreshed = await this.resolveHandoverForChat(config.appId, chatId);
        if (refreshed && refreshed.sessionId !== boundId) {
          refreshedId = refreshed.sessionId;
        }
      } catch { /* ignore */ }
      if (!refreshedId) {
        const lineageMatch = resolveLineageActiveMainSession(this.getLineage?.() ?? [], boundId);
        if (lineageMatch) refreshedId = lineageMatch.activeCat.sessionId;
      }
      if (refreshedId) {
        const successor = await this.runtime.getSession(refreshedId);
        if (successor && isUsableSession(successor)) {
          this.rebindHandoverSession({ fromSessionIds: [boundId], toSessionId: successor.id, chatIds: [chatId] });
          group.boundSessionId = successor.id;
          group.sessionId = undefined;
          group.sessionConfigKey = undefined;
          if (group.staticPrompt && group.staticPrompt.sessionId !== successor.id) group.staticPrompt = undefined;
          if (successor.permissionMode !== 'full-trust' && this.runtime.setPermissionMode) return this.runtime.setPermissionMode(successor.id, 'full-trust');
          return successor;
        }
        boundId = refreshedId;
        bound = successor;
      }

      // 若目标明确是当前在岗主会话（未归档但临时 stopped/failed），尝试重启或显式报错，绝不静默退化成普通群。
      const activeMain = (this.getLineage?.() ?? []).find(cat => cat.sessionId === boundId && cat.state === 'active');
      if (activeMain && bound && !bound.archivedAt) {
        if (typeof this.runtime.restart === 'function') {
          try {
            const restarted = await this.runtime.restart(bound.id);
            if (isUsableSession(restarted)) {
              if (restarted.permissionMode !== 'full-trust' && this.runtime.setPermissionMode) return this.runtime.setPermissionMode(restarted.id, 'full-trust');
              return restarted;
            }
          } catch (error) {
            throw new LarkServiceError(
              'LARK_HANDOVER_MAIN_UNAVAILABLE',
              `当前主会话已停止且自动恢复失败：${error instanceof Error ? error.message : String(error)}。请在 AgentDock Web 重启主会话后重试。`,
              409
            );
          }
        }
        throw new LarkServiceError(
          'LARK_HANDOVER_MAIN_UNAVAILABLE',
          '当前主会话已停止或异常，请在 AgentDock Web 重启主会话后重试。',
          409
        );
      }

      group.boundSessionId = undefined;
    }

    const projectBinding = this.projectContext?.bindings
      ? await this.projectContext.bindings.getBinding(config.appId, chatId).catch(() => undefined)
      : undefined;

    // 统一会话路由（#104）：当机器人配置 sessionRoute='main' 且发送人通过安全护栏，且当前群/私聊未绑定专属项目时，
    // 直接汇入当前活跃主会话；绝不把主会话 ID 写入 group.sessionId（避免配置变动误 stop 主会话），也绝不覆盖主会话的 orchestratorMode（#119 共存）。
    if (options.allowMainRoute && config.sessionRoute === 'main' && !projectBinding) {
      const main = await this.resolveMainSession?.().catch(() => undefined);
      const mainUsable = Boolean(main && !main.archivedAt && !['failed', 'stopped'].includes(main.state));
      if (main && mainUsable) {
        if (main.permissionMode !== 'full-trust' && this.runtime.setPermissionMode) {
          return this.runtime.setPermissionMode(main.id, 'full-trust');
        }
        return main;
      }
      const fallback = config.mainRouteFallback === 'reject' ? 'reject' : 'isolated';
      if (fallback === 'reject') {
        throw new LarkServiceError(
          'LARK_MAIN_SESSION_UNAVAILABLE',
          '当前机器人已配置「发送给主会话」，但没有活跃的主会话。请在 AgentDock Web 领养/启动主会话，或将回退策略改为「回退独立会话」。',
          409
        );
      }
      this.log.info({ appId: config.appId, chatId }, '当前无活跃主会话，已按回退策略自动切换至独立会话处理');
    }

    const effectiveWorkspace = projectBinding?.cwd || config.workspace;
    let boundProjectDefaultAgentId: string | undefined;
    if (projectBinding && !projectBinding.defaultAgentId && this.runtime.listProjects) {
      const projects = await this.runtime.listProjects().catch(() => []);
      boundProjectDefaultAgentId = projects.find(p => p.cwd === projectBinding.cwd)?.defaultAgentId ?? undefined;
    }
    const effectiveAgentId = options.overrideTarget?.agentId?.trim()
      || projectBinding?.defaultAgentId?.trim()
      || boundProjectDefaultAgentId?.trim()
      || config.defaultAgentId;
    const agentIsBotDefault = !config.defaultAgentId || effectiveAgentId === config.defaultAgentId;
    const effectiveModel = options.overrideTarget
      ? options.overrideTarget.model
      : (agentIsBotDefault ? config.defaultModel : undefined);
    const effectiveEffort = options.overrideTarget
      ? options.overrideTarget.reasoningEffort
      : (agentIsBotDefault ? config.defaultReasoningEffort : undefined);
    if (!effectiveAgentId) throw new LarkServiceError('LARK_AGENT_CONFIG_REQUIRED', '机器人尚未配置默认 Agent，请在 AgentDock 飞书设置的“Agent 与门禁”中完成配置。', 409);
    if (projectBinding && config.hardGateEnabled && effectiveWorkspace) {
      await this.ensureProjectHardGateHookReady(effectiveAgentId, effectiveWorkspace);
    }
    const projectSuffix = projectBinding ? `|project:${projectBinding.cwd}:${effectiveAgentId}` : '';
    const configKey = options.overrideTarget
      ? `${larkSessionConfigKey(config)}${projectSuffix}|override:${effectiveAgentId}:${effectiveModel ?? ''}:${effectiveEffort ?? ''}`
      : `${larkSessionConfigKey(config)}${projectSuffix}`;
    const sourceId = larkSourceId(config, chatId, chatType, scopeId);
    const isPerTurn = scopeId.startsWith('turn:');
    if (!isPerTurn && group.sessionId) {
      const existing = await this.runtime.getSession(group.sessionId);
      const reusable = existing && !['failed', 'stopped'].includes(existing.state);
      if (reusable && group.sessionConfigKey === configKey) {
        if (existing.permissionMode !== 'full-trust' && this.runtime.setPermissionMode) return this.runtime.setPermissionMode(existing.id, 'full-trust');
        return existing;
      }
      if (reusable && group.sessionConfigKey !== configKey) {
        this.log.info({ sessionId: existing.id, appId: config.appId, chatId }, '飞书 Agent 或绑定项目配置已变更，停止旧 Session 并应用新配置');
        await this.runtime.stop?.(existing.id);
      }
      group.sessionId = undefined;
      group.sessionConfigKey = undefined;
    }
    if (!isPerTurn && !group.sessionId && options.regexExistingSessionId) {
      const reused = await this.runtime.getSession(options.regexExistingSessionId).catch(() => undefined);
      const reusedUsable = Boolean(
        reused
        && reused.source !== 'assistant-main'
        && !reused.archivedAt
        && !['failed', 'stopped'].includes(reused.state)
      );
      if (reused && reusedUsable) {
        group.sessionId = reused.id;
        group.sessionConfigKey = configKey;
        this.log.info({ sessionId: reused.id, appId: config.appId, chatId }, '复用话题已有会话（正则 every_match）');
        if (reused.permissionMode !== 'full-trust' && this.runtime.setPermissionMode) return this.runtime.setPermissionMode(reused.id, 'full-trust');
        return reused;
      }
    }
    if (!isPerTurn && !group.sessionId && options.preferredSessionId) {
      const preferred = await this.runtime.getSession(options.preferredSessionId).catch(() => undefined);
      const preferredUsable = Boolean(
        preferred
        && preferred.source !== 'assistant-main'
        && !preferred.archivedAt
        && !['failed', 'stopped'].includes(preferred.state)
        && (!preferred.agentId || preferred.agentId === effectiveAgentId)
        && (!options.preferredSessionConfigKey || options.preferredSessionConfigKey === configKey)
      );
      if (preferred && preferredUsable) {
        group.sessionId = preferred.id;
        group.sessionConfigKey = configKey;
        this.log.info({ sessionId: preferred.id, appId: config.appId, chatId }, '复用已关联的飞书自动话题 Session');
        if (preferred.permissionMode !== 'full-trust' && this.runtime.setPermissionMode) return this.runtime.setPermissionMode(preferred.id, 'full-trust');
        return preferred;
      }
    }
    if (!isPerTurn && this.runtime.listSessions) {
      let expectedCwd = effectiveWorkspace;
      if (!expectedCwd) {
        const agents = this.runtime.listAgents ? await this.runtime.listAgents().catch(() => []) : [];
        expectedCwd = agents.find(agent => agent.id === effectiveAgentId)?.cwd ?? process.cwd();
      }
      const sessions = await this.runtime.listSessions();
      const existing = [...sessions].reverse().find(item => item.source === 'lark'
        && item.sourceId === sourceId
        && item.agentId === effectiveAgentId
        && !item.archivedAt
        && !['failed', 'stopped'].includes(item.state)
        && item.cwd === expectedCwd);
      if (existing) {
        group.sessionId = existing.id;
        group.sessionConfigKey = configKey;
        this.log.info({ sessionId: existing.id, appId: config.appId, chatId }, '复用已持久化的飞书 Session');
        if (existing.permissionMode !== 'full-trust' && this.runtime.setPermissionMode) return this.runtime.setPermissionMode(existing.id, 'full-trust');
        return existing;
      }
    }
    const defaultOrchestratorMode = config.superagent?.defaultMode && config.superagent.defaultMode !== 'off'
      ? config.superagent.defaultMode
      : undefined;
    const session = await this.runtime.start({
      agentId: effectiveAgentId,
      ...(effectiveWorkspace ? { cwd: effectiveWorkspace } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
      ...(defaultOrchestratorMode ? { orchestratorMode: defaultOrchestratorMode } : {}),
      permissionMode: 'full-trust',
      source: 'lark',
      sourceId
    });
    if (!isPerTurn) {
      group.sessionId = session.id;
      group.sessionConfigKey = configKey;
    }
    return session;
  }

  /**
   * 用户仅 @ 机器人而未发送任何文字时，拉取当前会话最近的聊天记录作为上下文，
   * 让 Agent 根据历史判断用户意图；若拉取失败则退化为纯提示，让 Agent 主动询问。
   */
  private async buildEmptyMessageFallback(event: LarkMessageEvent, config: StoredLarkConfig): Promise<string> {
    const fallback = '用户仅 @ 了机器人而未发送任何文字内容。请礼貌地询问用户需要什么帮助。';
    try {
      // 话题内的空 @ 优先拉取该话题的消息，保证上下文不串到群里其他话题。
      const threadId = event.threadId?.trim();
      const result = await this.service.listChatMessages({
        ...(threadId ? { threadId } : { chatId: event.chatId }),
        pageSize: 20,
        order: 'desc'
      });
      const messages = result.items
        .filter(item => item.messageId !== event.messageId && !item.deleted)
        .sort((a, b) => Number(a.createTime) - Number(b.createTime));
      if (!messages.length) return fallback;
      const lines = await Promise.all(messages.map(async item => {
        const sender = item.sender.name || item.sender.id || '未知用户';
        // 合并转发消息不自动展开，只返回占位提示；Agent 可通过群协作工具按 message_id 拉取转发内容。
        const parsed = await parseLarkMessageContent(item.messageType, item.rawContent, {
          messageId: item.messageId,
          canUseGroupMessage: config.groupToolsEnabled
        });
        let text = parsed.text;
        // 历史消息同样只剥对本机器人的 @，保留对其他人的 @（@某某是上下文语义）。
        text = renderPromptMentions(text, item.mentions, mention => this.isSelfMention(config, mention));
        text = text.trim();
        return `${sender}: ${text || '[图片/文件/卡片等非文字消息]'}`;
      }));
      return `[AgentDock 空消息兜底]\n用户仅 @ 了机器人而未发送任何文字内容。以下是当前会话最近的聊天记录，请根据上下文判断用户的意图并回复。如果无法判断，请礼貌地询问用户需要什么帮助。\n\n[最近聊天记录]\n${lines.join('\n')}`;
    } catch (error) {
      this.log.warn({ error, chatId: event.chatId, messageId: event.messageId }, '拉取飞书聊天记录为空消息兜底失败');
      return fallback;
    }
  }

  private async runTurn(task: LarkTask) {
    if (this.stopped) return;
    // 每次 runTurn 递增轮次编号，用于让上一轮的终态回调（finish）识别自己已过期，
    // 避免它在 await getEvents 期间被重试打断后，把 task.state 覆盖回终态。
    task.turn = (task.turn ?? 0) + 1;
    const currentTurn = task.turn;
    const { group, event } = task;
    let config = task.config;
    if (task.resources.length) {
      task.prompt = await materializeLarkResources(event.messageId, task.prompt, task.resources, this.service);
      task.resources = [];
    }
    // 用户仅 @ 机器人而未发送文字时，拉取最近聊天记录作为上下文，让 Agent 判断用户意图。
    // 侧边对话触发但未附带问题时（例如裸 `/btw`），直接提示已就绪，不把群主流记录塞进侧边会话。
    if (!task.prompt.trim()) {
      task.prompt = task.sideChat
        ? '用户开启了侧边对话，但未输入具体问题。请简短说明侧边对话已就绪，用户可在本话题中继续提问。'
        : await this.buildEmptyMessageFallback(event, config);
    }
    const forceMainThread = task.regexTrigger?.replyMode === 'main' || Boolean(task.handoverForceMainThread);
    const replyDeliveryOpt = task.forceReplyInThread
      ? { replyInThread: true }
      : forceMainThread
        ? { replyInThread: false, forceMainThread: true, ...(task.forceSendInMainStream ? { forceDirectSend: true } : {}) }
        : {};
    let prompt = task.prompt;
    let cardTaskName = task.taskDisplayName ?? formatLarkCardTaskName(prompt, task.regexTrigger);
    const larkSourceBadge = () => buildLarkOriginSourceBadge(undefined, this.larkOriginBadgeVariantForTask(task));
    const explicitInitiator = (event.senderType !== 'app' && event.senderType !== 'bot')
      ? normalizeLarkMentionOpenId(event.senderOpenId, { excludeOpenId: this.botOpenId })
      : undefined;
    if (explicitInitiator) {
      task.mentionOpenId = explicitInitiator;
    } else if (task.mentionOpenId) {
      task.mentionOpenId = normalizeLarkMentionOpenId(task.mentionOpenId, { excludeOpenId: this.botOpenId });
    }
    const mentionOpt = () => (task.mentionOpenId ? { mentionOpenId: task.mentionOpenId } : {});
    const cardMentionOpt = (state: LarkCardState, needsConfirmation = false) =>
      task.mentionOpenId && shouldMentionLarkCard({
        state,
        mentionOnProgressCard: config.mentionOnProgressCard,
        needsConfirmation
      })
        ? { mentionOpenId: task.mentionOpenId }
        : {};
    const firstAttempt = !task.cardMessageId;
    const emojiType = normalizeLarkAckReactionEmoji(config.ackReactionEmoji, defaultAcknowledgementEmoji);
    const backfillByAdmin = task.regexTrigger?.backfillByAdmin === true;
    const allowRegexBotSender = task.regexTrigger?.allowBotSender === true;
    const isRealtimeRegexTrigger = Boolean(task.regexTrigger && !backfillByAdmin);
    const regexSenderPolicy: LarkRegexSenderPolicy = normalizeSenderPolicy(task.regexTrigger?.senderPolicy);
    const regexAllowedSenderIds = task.regexTrigger?.allowedSenderIds ?? [];
    const regexIgnoredSenderIds = task.regexTrigger?.ignoredSenderIds ?? [];
    const regexRateLimitMaxPerMinute = task.regexTrigger
      ? (task.regexTrigger.rateLimitMaxPerMinute ?? effectiveRegexRateLimitMaxPerMinute({ senderPolicy: regexSenderPolicy }))
      : 0;
    const botSender = event.senderType === 'app' || event.senderType === 'bot';

    // 非实时正则入口（显式 @ 机器人、私聊、历史补偿等）保持原有立即贴确认表情反馈；
    // 实时群聊正则触发必须先通过发送人策略与防刷限流校验，通过后再贴表情，杜绝未授权消息误贴 OnIt。
    let reactionId: string | undefined;
    if (!isRealtimeRegexTrigger && firstAttempt && !task.skipReaction && config.ackReactionEnabled !== false) {
      try {
        reactionId = (await this.service.addReaction(event.messageId, emojiType)).reactionId;
      } catch (error) {
        this.log.warn({ error, messageId: event.messageId, emojiType }, '发送飞书确认表情失败，继续执行任务');
      }
    }

    if (!backfillByAdmin) {
      try {
        config = await resolveLarkAccessConfig(config, this.service, botSender ? 'bot' : 'user', this.configRepository, {
          ...(event.senderOpenId ? { actorOpenId: event.senderOpenId } : {}),
          log: this.log
        });
        task.config = config;
      } catch (error) {
        const configChanged = error instanceof LarkServiceError && error.code === 'LARK_ACCESS_CONFIG_CHANGED';
        if (isRealtimeRegexTrigger) {
          // 机器人凭证已变更/移除时无条件中止；bot_allowlist 解析失败时 fail-closed 静默跳过，不往公群发错卡。
          if (configChanged || botSender || regexSenderPolicy === 'bot_allowlist') {
            task.silentSkip = true;
            this.log.warn(
              {
                error,
                event: 'lark_regex_trigger_skipped',
                reason: configChanged ? 'access_config_changed' : 'access_config_resolve_failed',
                appId: config.appId,
                chatId: event.chatId,
                messageId: event.messageId,
                ruleId: task.regexTrigger!.ruleId,
                ruleName: task.regexTrigger!.ruleName,
                senderOpenId: event.senderOpenId,
                senderPolicy: regexSenderPolicy
              },
              '实时正则触发解析机器人白名单失败，已 fail-closed 静默跳过'
            );
            return;
          }
          // all_members / specific_members 模式下普通触发容忍通讯录/群成员权限缺失；
          // 未解析的 allowedUserNames / highRiskAllowedUserNames 仍会令 botOperatorAllowed / highRiskAuthorized fail-closed 判 false。
          this.log.warn(
            {
              error,
              event: 'lark_regex_access_resolve_degraded',
              appId: config.appId,
              chatId: event.chatId,
              messageId: event.messageId,
              ruleId: task.regexTrigger!.ruleId,
              senderPolicy: regexSenderPolicy
            },
            '实时正则触发解析操作人姓名白名单失败，普通触发继续放行且高危门禁保持 fail-closed'
          );
        } else {
          task.state = 'failed'; task.retryable = false; task.startedAt = Date.now();
          task.failureReason = error instanceof Error ? error.message : String(error);
          const failureCopy = formatLarkAllowlistFailureMessage(error, config.appId);
          const card = await deliverTaskFailure(this.service, event, config, { state: 'failed', retryable: false, sourceBadge: larkSourceBadge(), ...mentionOpt(), taskId: task.id, taskName: failureCopy.title, markdown: failureCopy.markdown, ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...replyDeliveryOpt }, this.log);
          if (card.messageId) task.cardMessageId = card.messageId;
          if (reactionId && !config.quietReply) await this.service.deleteReaction(event.messageId, reactionId).catch(() => undefined);
          return;
        }
      }
    }
    let actorEmails: string[] = [];
    const allowedUsers = config.allowedUsers ?? [];
    const allowedEmails = config.allowedEmails ?? [];
    const allowedBots = config.allowedBots ?? [];
    const peerBotsAllowed = config.peerBotsAllowed !== false;
    const highRiskAllowedUsers = config.highRiskAllowedUsers ?? [];
    const highRiskAllowedEmails = config.highRiskAllowedEmails ?? [];
    const hasUnresolvedAllowedUserNames = Boolean(config.allowedUserNames?.length);
    const hasUnresolvedHighRiskUserNames = Boolean(config.highRiskAllowedUserNames?.length);
    const highRiskPattern = config.highRiskPattern || defaultHighRiskPattern;
    const gateEnabled = config.gateEnabled === true;
    const needBotOperatorEmail = !allowedUsers.length && allowedEmails.length > 0;
    const needHighRiskEmail = gateEnabled && !highRiskAllowedUsers.length && highRiskAllowedEmails.length > 0;
    const needBotEmailForHighRiskFallback = gateEnabled
      && !highRiskAllowedUsers.length
      && !highRiskAllowedEmails.length
      && !hasUnresolvedHighRiskUserNames
      && needBotOperatorEmail;
    if (!backfillByAdmin) {
      if (botSender) {
        if (isRealtimeRegexTrigger) {
          if (allowRegexBotSender && config.groupToolsEnabled && event.senderOpenId && this.peerBotAuthorized) {
            try {
              await this.peerBotAuthorized(event.chatId, event.senderOpenId);
            } catch (error) {
              task.silentSkip = true;
              this.log.warn(
                {
                  error,
                  event: 'lark_regex_trigger_skipped',
                  reason: 'peer_bot_auth_failed',
                  appId: config.appId,
                  chatId: event.chatId,
                  messageId: event.messageId,
                  ruleId: task.regexTrigger!.ruleId,
                  senderOpenId: event.senderOpenId
                },
                '实时正则触发校验协作机器人身份失败，已静默跳过'
              );
              return;
            }
          }
        } else {
          try {
            if (!allowRegexBotSender && config.groupToolsEnabled && event.senderOpenId) {
              await this.peerBotAuthorized?.(event.chatId, event.senderOpenId);
            }
          } catch (error) {
            task.state = 'failed'; task.retryable = false; task.startedAt = Date.now();
            task.failureReason = error instanceof Error ? error.message : String(error);
            const card = await deliverTaskFailure(this.service, event, config, { state: 'failed', retryable: false, sourceBadge: larkSourceBadge(), ...mentionOpt(), taskId: task.id, taskName: 'Agent 协作身份校验失败', markdown: `**无法验证发起交接的 Agent。**\n\n${error instanceof Error ? error.message : String(error)}`, ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...replyDeliveryOpt }, this.log);
            if (card.messageId) task.cardMessageId = card.messageId;
            if (reactionId && !config.quietReply) await this.service.deleteReaction(event.messageId, reactionId).catch(() => undefined);
            return;
          }
        }
      } else {
        const shouldFetchActorEmails = isRealtimeRegexTrigger && regexSenderPolicy !== 'bot_allowlist'
          ? (needHighRiskEmail || needBotEmailForHighRiskFallback)
          : (needBotOperatorEmail || needHighRiskEmail);
        if (shouldFetchActorEmails) {
          try {
            if (!event.senderOpenId) throw new Error('消息事件未包含发送人 open_id');
            actorEmails = await this.service.getUserEmails(event.senderOpenId);
            if (!actorEmails.length) throw new LarkServiceError('LARK_SENDER_EMAIL_EMPTY', '飞书没有返回当前发送人的邮箱字段', 409);
          } catch (error) {
            if (isRealtimeRegexTrigger) {
              actorEmails = [];
              if (regexSenderPolicy === 'bot_allowlist' && needBotOperatorEmail) {
                task.silentSkip = true;
                this.log.warn(
                  {
                    error,
                    event: 'lark_regex_trigger_skipped',
                    reason: 'actor_email_resolve_failed',
                    appId: config.appId,
                    chatId: event.chatId,
                    messageId: event.messageId,
                    ruleId: task.regexTrigger!.ruleId,
                    ruleName: task.regexTrigger!.ruleName,
                    senderOpenId: event.senderOpenId,
                    senderPolicy: regexSenderPolicy
                  },
                  '实时正则触发拉取操作人邮箱失败（同步机器人白名单模式），已 fail-closed 静默跳过'
                );
                return;
              }
              // all_members / specific_members（或 bot_allowlist 已按 open_id 放行但高危门禁按邮箱校验）：
              // 普通触发不因缺通讯录权限报错阻断，但 actorEmails 置空保证 highRiskAuthorized 严格 fail-closed 为 false。
              this.log.warn(
                {
                  error,
                  event: 'lark_regex_high_risk_email_resolve_failed',
                  appId: config.appId,
                  chatId: event.chatId,
                  messageId: event.messageId,
                  ruleId: task.regexTrigger!.ruleId,
                  senderOpenId: event.senderOpenId,
                  senderPolicy: regexSenderPolicy
                },
                '实时正则触发拉取操作人邮箱失败，普通触发继续执行但高危门禁已 fail-closed 降级为未授权'
              );
            } else {
              task.state = 'failed'; task.retryable = false; task.startedAt = Date.now();
              task.failureReason = error instanceof Error ? error.message : String(error);
              const card = await deliverTaskFailure(this.service, event, config, { state: 'failed', retryable: false, sourceBadge: larkSourceBadge(), ...mentionOpt(), taskId: task.id, taskName: '身份解析权限缺失', markdown: larkIdentityPermissionHelp(error, config.appId), ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...replyDeliveryOpt }, this.log);
              if (card.messageId) task.cardMessageId = card.messageId;
              if (reactionId && !config.quietReply) await this.service.deleteReaction(event.messageId, reactionId).catch(() => undefined);
              return;
            }
          }
        }
      }
    }
    const senderOpenId = event.senderOpenId ?? '';
    const allowedUser = allowedUsers.find(user => user.openId === senderOpenId);
    const allowedBot = allowedBots.find(bot => bot.openId === senderOpenId);
    const highRiskAllowedUser = highRiskAllowedUsers.find(user => user.openId === senderOpenId);
    const accessRestricted = allowedUsers.length > 0 || allowedEmails.length > 0 || hasUnresolvedAllowedUserNames;

    // 1. 机器人级操作人身份校验（遵循机器人 allowedUsers / allowedEmails / allowedUserNames 与 allowedBots / peerBotsAllowed）
    // 严格独立于正则规则 senderPolicy，供 @ 机器人入口及高危门禁授权复用，彻底消除提权风险。
    const botOperatorAllowed = backfillByAdmin
      ? true
      : botSender
        ? (!accessRestricted || peerBotsAllowed || Boolean(allowedBot))
        : !accessRestricted
          || (allowedUsers.length > 0
            ? Boolean(allowedUser)
            : (!hasUnresolvedAllowedUserNames && allowedEmails.length > 0
                ? actorEmails.some(email => allowedEmails.includes(email))
                : false));

    // 2. 实时正则唤起规则级准入校验（ignoredSenderIds 黑名单最高优先；机器人发送者绝不因 all_members 顺带放开）
    let regexTriggerAllowed = false;
    let regexDenyReason: string | undefined;
    if (isRealtimeRegexTrigger) {
      if (senderOpenId && regexIgnoredSenderIds.includes(senderOpenId)) {
        regexTriggerAllowed = false;
        regexDenyReason = 'ignored_sender';
      } else if (botSender) {
        if (!allowRegexBotSender) {
          regexTriggerAllowed = false;
          regexDenyReason = 'bot_ignored';
        } else if (!accessRestricted || peerBotsAllowed || Boolean(allowedBot)) {
          regexTriggerAllowed = true;
        } else {
          regexTriggerAllowed = false;
          regexDenyReason = 'bot_not_allowed';
        }
      } else {
        switch (regexSenderPolicy) {
          case 'all_members':
            regexTriggerAllowed = true;
            break;
          case 'specific_members':
            regexTriggerAllowed = Boolean(senderOpenId && regexAllowedSenderIds.includes(senderOpenId));
            if (!regexTriggerAllowed) regexDenyReason = 'sender_not_in_rule_allowlist';
            break;
          case 'bot_allowlist':
          default:
            regexTriggerAllowed = botOperatorAllowed;
            if (!regexTriggerAllowed) regexDenyReason = 'sender_not_in_bot_allowlist';
            break;
        }
      }
    }

    const turnAllowed = isRealtimeRegexTrigger ? regexTriggerAllowed : botOperatorAllowed;
    if (!turnAllowed) {
      if (isRealtimeRegexTrigger) {
        task.silentSkip = true;
        this.log.info(
          {
            event: 'lark_regex_trigger_skipped',
            reason: regexDenyReason ?? 'sender_not_allowed',
            appId: config.appId,
            chatId: event.chatId,
            messageId: event.messageId,
            ruleId: task.regexTrigger!.ruleId,
            ruleName: task.regexTrigger!.ruleName,
            senderOpenId: senderOpenId || undefined,
            senderType: event.senderType,
            senderPolicy: regexSenderPolicy,
            botOperatorAllowed,
            regexTriggerAllowed
          },
          '飞书群消息命中正则规则，但未通过规则发送人策略，已静默跳过'
        );
        return;
      }
      task.state = 'failed'; task.retryable = false; task.startedAt = Date.now();
      task.failureReason = '当前账号不在机器人白名单中';
      const card = await deliverTaskFailure(this.service, event, config, { state: 'failed', retryable: false, sourceBadge: larkSourceBadge(), ...mentionOpt(), taskId: task.id, taskName: '访问被拒绝', markdown: '**当前账号不在机器人白名单中。**\n\n如需使用，请联系机器人管理员添加你。', ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...replyDeliveryOpt }, this.log);
      if (card.messageId) task.cardMessageId = card.messageId;
      if (reactionId && !config.quietReply) await this.service.deleteReaction(event.messageId, reactionId).catch(() => undefined);
      return;
    }

    // 实时正则规则轻量滑动窗口防刷限流（仅对已通过发送人准入的命中计数；超限时静默跳过不贴表情不建会话）
    if (isRealtimeRegexTrigger && regexRateLimitMaxPerMinute > 0) {
      const rateCheck = this.regexRateLimiter.tryAcquire(task.regexTrigger!.ruleId, regexRateLimitMaxPerMinute);
      if (!rateCheck.allowed) {
        task.silentSkip = true;
        this.log.warn(
          {
            event: 'lark_regex_trigger_rate_limited',
            reason: 'rate_limited',
            appId: config.appId,
            chatId: event.chatId,
            messageId: event.messageId,
            ruleId: task.regexTrigger!.ruleId,
            ruleName: task.regexTrigger!.ruleName,
            senderOpenId: senderOpenId || undefined,
            senderPolicy: regexSenderPolicy,
            currentCount: rateCheck.currentCount,
            limit: rateCheck.limit,
            windowMs: rateCheck.windowMs,
            retryAfterMs: rateCheck.retryAfterMs
          },
          '飞书群正则规则触发频率达到滑动窗口上限，已静默限流跳过'
        );
        return;
      }
    }

    // 实时正则通过发送人策略与限流校验后，再发送 OnIt 确认表情
    if (isRealtimeRegexTrigger && firstAttempt && !task.skipReaction && config.ackReactionEnabled !== false) {
      try {
        reactionId = (await this.service.addReaction(event.messageId, emojiType)).reactionId;
      } catch (error) {
        this.log.warn({ error, messageId: event.messageId, emojiType }, '发送飞书确认表情失败，继续执行任务');
      }
    }

    // 高危门禁授权：当开启门禁且未单独配置高危白名单时，严格以 botOperatorAllowed 为准，绝不因 regexTriggerAllowed 提权！
    const highRiskAuthorized = botSender
      ? false
      : (!gateEnabled
          ? true
          : (!highRiskAllowedUsers.length && !highRiskAllowedEmails.length && !hasUnresolvedHighRiskUserNames)
            ? botOperatorAllowed
            : highRiskAllowedUsers.length > 0
              ? Boolean(highRiskAllowedUser)
              : (!hasUnresolvedHighRiskUserNames && highRiskAllowedEmails.length > 0
                  ? actorEmails.some(email => highRiskAllowedEmails.includes(email))
                  : false));
    const actorEmail = actorEmails[0];
    const riskPolicy: ToolRiskPolicy = {
      enabled: gateEnabled && config.hardGateEnabled,
      authorized: highRiskAuthorized,
      pattern: highRiskPattern,
      ...(actorEmail ? { actorEmail } : {}),
      reason: '当前飞书发送人不在高危操作允许名单中'
    };
    const regexScopeId = task.regexTrigger?.replyMode === 'thread'
      ? `regex-thread:${task.regexTrigger.rootMessageId || event.rootId?.trim() || event.messageId}`
      : undefined;
    // 主会话路由安全护栏（#104）：
    // - 仅普通对话消息（非 /btw 侧聊、非正则/智能值守触发、非机器人发送者）才允许进入主会话；
    // - 若机器人配置了白名单，已通过白名单的人类成员可直接进入主会话；
    // - 若机器人未配白名单，仅应用创建者本人允许进入主会话，其他成员自动回退独立会话（fail-closed）。
    let allowMainRoute = false;
    if (
      !task.sideChat
      && !task.regexTrigger
      && !task.watchTrigger
      && !group.boundSessionId
      && config.sessionRoute === 'main'
      && !botSender
    ) {
      if (accessRestricted) {
        allowMainRoute = true;
      } else if (senderOpenId) {
        const ownerOpenId = await this.resolveAppOwnerOpenId();
        allowMainRoute = Boolean(ownerOpenId && ownerOpenId === senderOpenId);
        if (!allowMainRoute) {
          this.log.info(
            { appId: config.appId, chatId: event.chatId, senderOpenId },
            '发送人非应用创建者且机器人未配置白名单，主会话路由已按安全策略自动回退独立会话'
          );
        }
      }
    }
    if (task.watchTrigger && !group.boundSessionId && this.watchRouting && !task.watchFailover && config.defaultAgentId) {
      const rule = task.watchTrigger.rule;
      const resolved = await this.watchRouting.resolve({
        ...(rule.routeProfileId ? { routeProfileId: rule.routeProfileId } : {}),
        ...(rule.agentId ? { agentId: rule.agentId } : {}),
        ...(rule.model ? { model: rule.model } : {}),
        ...(rule.reasoningEffort ? { reasoningEffort: rule.reasoningEffort } : {}),
        ...(rule.fallbackChain?.length ? { fallbackChain: rule.fallbackChain } : {}),
        defaultAgentId: config.defaultAgentId,
        ...(config.defaultModel ? { defaultModel: config.defaultModel } : {}),
        ...(config.defaultReasoningEffort ? { defaultReasoningEffort: config.defaultReasoningEffort } : {})
      });
      const currentTarget = {
        agentId: resolved.agentId,
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.reasoningEffort ? { reasoningEffort: resolved.reasoningEffort } : {})
      };
      task.watchFailover = {
        resolved,
        triedKeys: new Set([routingTargetKey(currentTarget.agentId, currentTarget.model)]),
        failoverCount: 0,
        currentTarget
      };
      if (resolved.routingDecision?.switched) {
        this.log.warn(
          {
            ruleId: rule.id,
            chatId: event.chatId,
            mode: resolved.routingDecision.mode,
            selected: formatRoutingTargetLabel(currentTarget)
          },
          '飞书值守 Case 会话按额度/429熔断策略自动切换至热备目标'
        );
      }
    }

    // 飞书群/私聊绑定项目命令（`/project ...`）：必须在启动 ACP Session 之前拦截，
    // 这样新建/切换/解绑项目时不会在旧目录冷启动多余的 Agent 进程。
    if (!task.sideChat && !task.regexTrigger && !task.watchTrigger && !task.origin) {
      const projectCmd = parseLarkProjectCommand(task.rawUserText ?? prompt);
      if (projectCmd) {
        task.startedAt = Date.now();
        if (!this.projectContext?.bindings) {
          task.state = 'failed';
          task.failureReason = '当前服务未启用项目绑定能力';
          const card = await deliverTaskFailure(this.service, event, config, {
            state: 'failed',
            retryable: false,
            sourceBadge: larkSourceBadge(),
            ...mentionOpt(),
            taskId: task.id,
            taskName: '项目绑定未启用',
            markdown: '当前 AgentDock 实例未初始化飞书项目绑定服务。',
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            ...replyDeliveryOpt
          }, this.log);
          if (card.messageId) task.cardMessageId = card.messageId;
          if (reactionId && !config.quietReply) await this.service.deleteReaction(event.messageId, reactionId).catch(() => undefined);
          return;
        }
        try {
          let isProjectOwner = false;
          if (isLarkProjectMutationCommand(projectCmd)) {
            const ownerCheck = await this.verifyProjectMutationOwner(config, event.senderOpenId, botSender);
            if (!ownerCheck.ok) {
              task.state = 'failed';
              task.retryable = false;
              task.failureReason = ownerCheck.reason;
              const card = await deliverTaskFailure(this.service, event, config, {
                state: 'failed',
                retryable: false,
                sourceBadge: larkSourceBadge(),
                ...mentionOpt(),
                taskId: task.id,
                taskName: '无权修改项目绑定',
                markdown: `**无权执行该操作**\n\n${ownerCheck.reason}\n\n你可以使用 \`/project status\` 查看当前绑定项目，或使用 \`/project summary\` 查看项目总结看板。`,
                ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
                ...replyDeliveryOpt
              }, this.log);
              if (card.messageId) task.cardMessageId = card.messageId;
              return;
            }
            isProjectOwner = true;
          } else if (projectCmd.kind === 'status' || projectCmd.kind === 'list') {
            const ownerCheck = await this.verifyProjectMutationOwner(config, event.senderOpenId, botSender);
            isProjectOwner = ownerCheck.ok;
          }
          const allowArbitraryPath = !gateEnabled || highRiskAuthorized;
          const normalizedChatType: 'group' | 'p2p' = event.chatType === 'p2p' ? 'p2p' : 'group';
          const resolvedChatName = (projectCmd.kind === 'new' || projectCmd.kind === 'bind')
            ? await this.resolveProjectBindingChatName(config, event.chatId, normalizedChatType, event.senderOpenId)
            : undefined;
          const cmdResult = await executeLarkProjectCommand({
            command: projectCmd,
            config,
            chatId: event.chatId,
            chatType: normalizedChatType,
            ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
            ...(event.senderOpenId ? { operatorOpenId: event.senderOpenId } : {}),
            isProjectOwner,
            allowArbitraryPath,
            bindings: this.projectContext.bindings,
            listProjects: () => this.runtime.listProjects?.() ?? Promise.resolve([]),
            getLatestConfig: async () => (this.configRepository
              ? await readLarkConfig(this.configRepository, config.appId).catch(() => undefined)
              : undefined) ?? config,
            ...(this.projectContext.summaries ? {
              getProjectSummary: (cwd: string) => this.projectContext!.summaries!.getBoard(cwd),
              refreshProjectSummary: async (cwd: string) => {
                await this.refreshLarkProjectSummary(config, cwd, { riskPolicy });
                return this.projectContext!.summaries!.getBoard(cwd);
              }
            } : {})
          });
          task.state = cmdResult.ok ? 'completed' : 'failed';
          let sentEphemeral = false;
          if (
            cmdResult.ownerPanelCard
            && normalizedChatType === 'group'
            && isProjectOwner
            && event.senderOpenId?.startsWith('ou_')
            && typeof this.service.sendEphemeralCard === 'function'
          ) {
            try {
              const eph = await this.service.sendEphemeralCard({
                chatId: event.chatId,
                openId: event.senderOpenId,
                card: cmdResult.ownerPanelCard
              });
              sentEphemeral = true;
              if (eph.messageId && cmdResult.ephemeralOnly) task.cardMessageId = eph.messageId;
            } catch (ephemeralError) {
              this.log.warn(
                { error: ephemeralError, appId: config.appId, chatId: event.chatId, senderOpenId: event.senderOpenId },
                '发送仅创建者可见的项目管理临时卡片失败，降级为无项目列表的公开卡片'
              );
            }
          }
          if (!(cmdResult.ephemeralOnly && sentEphemeral)) {
            const sent = await this.service.replyInteractiveCard({
              messageId: event.messageId,
              card: ensureLarkCardUpdateMulti(cmdResult.card),
              sourceBadge: larkSourceBadge(),
              ...mentionOpt(),
              ...(replyDeliveryOpt.replyInThread ? { replyInThread: true } : {})
            });
            if (sent.messageId) task.cardMessageId = sent.messageId;
          }
        } catch (error) {
          task.state = 'failed';
          task.failureReason = error instanceof Error ? error.message : String(error);
          const card = await deliverTaskFailure(this.service, event, config, {
            state: 'failed',
            retryable: false,
            sourceBadge: larkSourceBadge(),
            ...mentionOpt(),
            taskId: task.id,
            taskName: '项目命令执行失败',
            markdown: `**项目操作失败**\n\n${task.failureReason}`,
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            ...replyDeliveryOpt
          }, this.log);
          if (card.messageId) task.cardMessageId = card.messageId;
        } finally {
          if (reactionId && !config.quietReply) await this.service.deleteReaction(event.messageId, reactionId).catch(() => undefined);
        }
        return;
      }

      // 飞书内轻量表情触发配置命令（`/reaction` / `/emoji-trigger` / `/表情触发`，Issue #159）：
      // 同样在冷启动 ACP Session 之前拦截；仅管理员可变更配置，普通成员只读查看或被拒绝。
      const reactionCmd = parseLarkReactionTriggerCommand(task.rawUserText ?? prompt);
      if (reactionCmd) {
        task.startedAt = Date.now();
        try {
          const latestConfig = (this.configRepository
            ? await readLarkConfig(this.configRepository, config.appId).catch(() => undefined)
            : undefined) ?? config;
          const cmdResult = await executeLarkReactionTriggerCommand({
            command: reactionCmd,
            config: latestConfig,
            chatId: event.chatId,
            ...(event.senderOpenId ? { operatorOpenId: event.senderOpenId } : {}),
            botSender,
            repository: this.configRepository,
            legacyAvatarConfig: this.reactionTriggerContext?.getLegacyAvatarConfig?.(),
            service: this.service,
            resolveAppOwnerOpenId: () => this.resolveAppOwnerOpenId(true),
            log: this.log
          });
          if (cmdResult.mutated && cmdResult.updatedConfigs) {
            await this.reactionTriggerContext?.onConfigsUpdated?.(cmdResult.updatedConfigs);
          }
          task.state = cmdResult.ok ? 'completed' : 'failed';
          const sent = await this.service.replyInteractiveCard({
            messageId: event.messageId,
            card: ensureLarkCardUpdateMulti(cmdResult.card),
            sourceBadge: larkSourceBadge(),
            ...mentionOpt(),
            ...(replyDeliveryOpt.replyInThread ? { replyInThread: true } : {})
          });
          if (sent.messageId) task.cardMessageId = sent.messageId;
        } catch (error) {
          task.state = 'failed';
          task.failureReason = error instanceof Error ? error.message : String(error);
          const card = await deliverTaskFailure(this.service, event, config, {
            state: 'failed',
            retryable: false,
            sourceBadge: larkSourceBadge(),
            ...mentionOpt(),
            taskId: task.id,
            taskName: '表情触发命令执行失败',
            markdown: `**表情触发配置操作失败**\n\n${task.failureReason}`,
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            ...replyDeliveryOpt
          }, this.log);
          if (card.messageId) task.cardMessageId = card.messageId;
        } finally {
          if (reactionId && !config.quietReply) await this.service.deleteReaction(event.messageId, reactionId).catch(() => undefined);
        }
        return;
      }
    }

    const mainThreadScopeId = task.autoMainThreadRootId && config.groupSessionScope !== 'per_turn'
      ? `main-thread:${task.autoMainThreadRootId}`
      : undefined;
    let session: Session;
    try {
      session = task.sideChat
        ? await this.sideChatSessionFor(task)
        : await this.sessionFor(
            group,
            config,
            event.chatId,
            event.chatType,
            regexScopeId ?? mainThreadScopeId ?? larkGroupScopeId(event, config.groupSessionScope),
            {
              allowMainRoute,
              ...(task.watchFailover ? { overrideTarget: task.watchFailover.currentTarget } : {}),
              ...(task.preferredSessionId ? { preferredSessionId: task.preferredSessionId } : {}),
              ...(task.preferredSessionConfigKey ? { preferredSessionConfigKey: task.preferredSessionConfigKey } : {}),
              ...(task.regexExistingSessionId ? { regexExistingSessionId: task.regexExistingSessionId } : {})
            }
          );
    }
    catch (error) {
      task.state = 'failed'; task.startedAt = Date.now();
      task.failureReason = error instanceof Error ? error.message : String(error);
      const markdown = `**Agent 启动失败**\n\n${task.failureReason}`;
      const card = await deliverTaskFailure(this.service, event, config, { state: 'failed', sourceBadge: larkSourceBadge(), ...mentionOpt(), taskId: task.id, taskName: cardTaskName, markdown, ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...replyDeliveryOpt }, this.log);
      if (card.messageId) task.cardMessageId = card.messageId;
      if (reactionId && !config.quietReply) await this.service.deleteReaction(event.messageId, reactionId).catch(() => undefined);
      return;
    }
    task.sessionId = session.id;
    task.sessionSource = session.source;
    if (task.autoMainThreadRootId && session.source !== 'assistant-main' && config.groupSessionScope !== 'per_turn') {
      const threadId = event.threadId?.trim() || undefined;
      const binding: AutoMainThreadBinding = {
        rootMessageId: task.autoMainThreadRootId,
        chatId: event.chatId,
        ...(threadId ? { threadId } : {}),
        sessionId: session.id,
        ...(group.sessionConfigKey ? { configKey: group.sessionConfigKey } : {})
      };
      await this.saveAutoMainThread(
        config.appId,
        [task.autoMainThreadRootId, ...(threadId ? [threadId] : [])],
        binding
      );
    }
    if (task.regexTrigger && this.configRepository) {
      void finalizeLarkRegexThreadClaim(this.configRepository, {
        ...(task.regexTrigger.claimId ? { claimId: task.regexTrigger.claimId } : {}),
        ruleId: task.regexTrigger.ruleId,
        botId: config.appId,
        chatId: event.chatId,
        replyMode: task.regexTrigger.replyMode,
        rootMessageId: task.regexTrigger.rootMessageId || event.rootId?.trim() || event.messageId,
        ...(event.threadId?.trim() ? { threadId: event.threadId.trim() } : {}),
        triggerMessageId: event.messageId,
        sessionId: session.id
      }).catch(() => undefined);
    } else if (
      !task.continueRegexThread
      && event.chatType === 'group'
      && this.configRepository
      && (task.explicitThreadClaim || event.threadId?.trim() || task.autoMainThreadRootId || task.sideChat || task.watchTrigger?.rule.reply === 'thread')
    ) {
      const explicitRootId = task.explicitThreadClaim?.rootMessageId
        || task.autoMainThreadRootId
        || (event.threadId?.trim() ? (event.rootId?.trim() || event.messageId) : event.messageId);
      const explicitThreadId = event.threadId?.trim() || undefined;
      const reusableSessionId = session.source !== 'assistant-main' ? session.id : undefined;
      await finalizeExplicitLarkThreadClaim(this.configRepository, {
        ...(task.explicitThreadClaim?.claimId ? { claimId: task.explicitThreadClaim.claimId } : {}),
        botId: config.appId,
        chatId: event.chatId,
        rootMessageId: explicitRootId,
        ...(explicitThreadId ? { threadId: explicitThreadId } : {}),
        triggerMessageId: event.messageId,
        ...(reusableSessionId ? { sessionId: reusableSessionId } : {}),
        ...(task.explicitThreadClaim?.groupKey ? { groupKey: task.explicitThreadClaim.groupKey } : {})
      }).catch(() => undefined);
    }
    if (explicitInitiator) {
      void recordLarkSessionInitiator({
        sessionId: session.id,
        openId: explicitInitiator,
        appId: config.appId,
        chatId: event.chatId,
        botOpenId: this.botOpenId,
        turnTracker: this.turnTracker,
        cardMappings: this.cardMappings
      });
    } else if (!task.mentionOpenId) {
      task.mentionOpenId = await resolveLarkMentionOpenId({
        botOpenId: this.botOpenId,
        sessionId: session.id,
        sessionSource: session.source,
        sessionSourceId: session.sourceId,
        appId: config.appId,
        chatId: event.chatId,
        chatType: event.chatType,
        turnTracker: this.turnTracker,
        cardMappings: this.cardMappings,
        lineage: this.getLineage?.(),
        service: this.service
      });
    }

    // Codex fast 模式控制命令（#31）：必须在任何预注入 Prompt / `[用户请求]` 上下文包装之前拦截，
    // 直接作用于底层 ACP `fast-mode` 配置项并回传清晰的成功/状态/不支持反馈，绝不误把命令当普通文本发给模型。
    if (!task.regexTrigger && !task.origin) {
      const commandSource = task.rawUserText ?? prompt;
      const fastCmd = parseFastModeCommand(commandSource);
      if (fastCmd) {
        const fastResult = await executeFastModeCommand(this.runtime, session, fastCmd);
        if (!fastResult.ok || !fastResult.followUpPrompt) {
          task.state = fastResult.ok ? 'completed' : 'failed';
          task.startedAt = Date.now();
          if (!fastResult.ok) task.failureReason = fastResult.title;
          const card = await deliverTaskFailure(this.service, event, config, {
            state: fastResult.ok ? 'completed' : 'failed',
            retryable: false,
            sourceBadge: larkSourceBadge(),
            ...mentionOpt(),
            taskId: task.id,
            taskName: fastResult.title,
            markdown: fastResult.markdown,
            sessionId: session.id,
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            ...replyDeliveryOpt
          }, this.log);
          if (card.messageId) task.cardMessageId = card.messageId;
          if (reactionId && !config.quietReply) await this.service.deleteReaction(event.messageId, reactionId).catch(() => undefined);
          return;
        }
        const strippedPrompt = commandSource && prompt.endsWith(commandSource)
          ? `${prompt.slice(0, prompt.length - commandSource.length)}${fastResult.followUpPrompt}`
          : fastResult.followUpPrompt;
        prompt = strippedPrompt;
        task.prompt = strippedPrompt;
        task.rawUserText = fastResult.followUpPrompt;
        cardTaskName = task.taskDisplayName ?? formatLarkCardTaskName(fastResult.followUpPrompt, task.regexTrigger);
      }
      // SuperAgent 编排模式控制命令（Issue #119）：支持 `/superagent on|off|once|status` 及 `/superagent on <任务>`。
      const superagentCmd = parseSuperagentCommand(task.rawUserText ?? prompt);
      if (superagentCmd) {
        const superResult = await executeSuperagentCommand(this.runtime, session, superagentCmd, {
          botConfig: config,
          validate: this.validateOrchestrator
        });
        if (superResult.ok && superResult.mode) {
          session = { ...session, orchestratorMode: superResult.mode };
        }
        if (!superResult.ok || !superResult.followUpPrompt) {
          task.state = superResult.ok ? 'completed' : 'failed';
          task.startedAt = Date.now();
          if (!superResult.ok) task.failureReason = superResult.title;
          const card = await deliverTaskFailure(this.service, event, config, {
            state: superResult.ok ? 'completed' : 'failed',
            retryable: false,
            sourceBadge: larkSourceBadge(),
            ...mentionOpt(),
            taskId: task.id,
            taskName: superResult.title,
            markdown: superResult.markdown,
            sessionId: session.id,
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            ...replyDeliveryOpt
          }, this.log);
          if (card.messageId) task.cardMessageId = card.messageId;
          if (reactionId && !config.quietReply) await this.service.deleteReaction(event.messageId, reactionId).catch(() => undefined);
          return;
        }
        const activeSource = task.rawUserText ?? prompt;
        const strippedPrompt = activeSource && prompt.endsWith(activeSource)
          ? `${prompt.slice(0, prompt.length - activeSource.length)}${superResult.followUpPrompt}`
          : superResult.followUpPrompt;
        prompt = strippedPrompt;
        task.prompt = strippedPrompt;
        task.rawUserText = superResult.followUpPrompt;
        cardTaskName = task.taskDisplayName ?? formatLarkCardTaskName(superResult.followUpPrompt, task.regexTrigger);
      }
    }

    const superagentCfg = config.superagent;
    const isOrchestratorSession = session.source === 'assistant-main' || isSessionOrchestratorActive(session);
    const effectiveQuietReply = isOrchestratorSession && superagentCfg?.deliveryFormat === 'agent_text'
      ? true
      : isOrchestratorSession && superagentCfg?.deliveryFormat === 'card'
        ? false
        : config.quietReply;
    const showQueuedCard = config.showQueuedCard !== false;
    const deferInitialCard = !effectiveQuietReply && !showQueuedCard && Boolean(this.runtime.dispatch);
    const sessionAlreadyBusy = Boolean(this.runtime.dispatch)
      && ['starting', 'thinking', 'running_tool', 'waiting_for_permission', 'interrupting'].includes(session.state);
    task.state = sessionAlreadyBusy ? 'queued' : 'running';
    task.events = [];
    task.startedAt = Date.now();
    task.interruptRequested = false;
    const revokeAckReaction = async () => {
      if (!reactionId || effectiveQuietReply) return;
      const toDelete = reactionId;
      reactionId = undefined;
      try { await this.service.deleteReaction(event.messageId, toDelete); }
      catch (error) { this.log.warn({ error, messageId: event.messageId, reactionId: toDelete }, '撤销飞书确认表情失败'); }
    };
    const initialReplyInThread = !forceMainThread && Boolean(task.forceReplyInThread || event.threadId?.trim());
    const recordSentThreadMetadata = (sent: LarkMessageResult | undefined, inThread: boolean) => {
      if (!inThread || !sent) return;
      const sentThreadId = sent.threadId?.trim();
      const sentRootId = sent.rootId?.trim();
      let updated = false;
      if (sentThreadId && !event.threadId?.trim()) {
        event.threadId = sentThreadId;
        updated = true;
      }
      if (sentRootId && !event.rootId?.trim()) {
        event.rootId = sentRootId;
      }
      if (updated && task.sessionId) {
        const activeCtx = this.turnTracker?.getActiveSessionReplyContext(task.sessionId);
        if (activeCtx && activeCtx.triggerMessageId === event.messageId && activeCtx.replyInThread && !activeCtx.threadId) {
          this.turnTracker?.setActiveSessionReplyContext(task.sessionId, {
            ...activeCtx,
            threadId: sentThreadId!
          });
        }
      }
      if (
        task.autoMainThreadRootId
        && task.sessionId
        && task.sessionSource !== 'assistant-main'
        && config.groupSessionScope !== 'per_turn'
        && (sentThreadId || sentRootId)
      ) {
        const resolvedThread = sentThreadId || event.threadId?.trim() || undefined;
        const binding: AutoMainThreadBinding = {
          rootMessageId: task.autoMainThreadRootId,
          chatId: event.chatId,
          ...(resolvedThread ? { threadId: resolvedThread } : {}),
          sessionId: task.sessionId,
          ...(group.sessionConfigKey ? { configKey: group.sessionConfigKey } : {})
        };
        void this.saveAutoMainThread(
          config.appId,
          [task.autoMainThreadRootId, ...(sentRootId ? [sentRootId] : []), ...(resolvedThread ? [resolvedThread] : [])],
          binding
        );
      }
      if (
        !task.regexTrigger
        && !task.continueRegexThread
        && task.sessionId
        && event.chatType === 'group'
        && this.configRepository
        && (sentThreadId || sentRootId)
      ) {
        const resolvedThread = sentThreadId || event.threadId?.trim() || undefined;
        const explicitRootId = task.explicitThreadClaim?.rootMessageId
          || task.autoMainThreadRootId
          || sentRootId
          || event.rootId?.trim()
          || event.messageId;
        const reusableSessionId = task.sessionSource !== 'assistant-main' ? task.sessionId : undefined;
        void finalizeExplicitLarkThreadClaim(this.configRepository, {
          ...(task.explicitThreadClaim?.claimId ? { claimId: task.explicitThreadClaim.claimId } : {}),
          botId: config.appId,
          chatId: event.chatId,
          rootMessageId: explicitRootId,
          ...(resolvedThread ? { threadId: resolvedThread } : {}),
          triggerMessageId: event.messageId,
          ...(reusableSessionId ? { sessionId: reusableSessionId } : {}),
          ...(sent.messageId ? { cardMessageId: sent.messageId } : {}),
          ...(task.explicitThreadClaim?.groupKey ? { groupKey: task.explicitThreadClaim.groupKey } : {})
        }).catch(() => undefined);
      }
    };
    if (effectiveQuietReply || deferInitialCard) {
      // 静默模式不展示 trace 卡片；关闭「排队卡片」时延迟至真正进入 running（或终态）再首次建卡（#114）。
      task.lastSuccessfulElements = [];
    } else {
      const initialElements = boundLarkCardElements(renderLarkCardElements([], config));
      const initialRunningTasks = await this.runningTasksFor(task.sessionId, session.source);
      const initialRunningTasksOpt = initialRunningTasks.length ? { runningTasks: initialRunningTasks } : {};
      const initialCardState = sessionAlreadyBusy ? 'queued' : 'running';
      const initialCardMarkdown = sessionAlreadyBusy
        ? tShared(getActiveServerLocale(), 'lark.card.queueingPlaceholder')
        : tShared(getActiveServerLocale(), 'lark.card.thinkingPlaceholder');
      const initialActionsOpt = sessionAlreadyBusy ? { actions: [] as LarkCardActionButton[] } : {};
      if (task.cardMessageId) {
        await this.service.update({ messageId: task.cardMessageId, state: initialCardState, sourceBadge: larkSourceBadge(), ...cardMentionOpt(initialCardState), taskId: task.id, taskName: cardTaskName, markdown: initialCardMarkdown, sessionId: task.sessionId, ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...initialActionsOpt, ...initialRunningTasksOpt });
      } else {
        const card = await sendTaskCard(this.service, event, { state: initialCardState, sourceBadge: larkSourceBadge(), ...cardMentionOpt(initialCardState), taskId: task.id, taskName: cardTaskName, markdown: initialCardMarkdown, sessionId: task.sessionId, ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...initialActionsOpt, ...initialRunningTasksOpt, ...replyDeliveryOpt }, this.log);
        task.cardMessageId = card.messageId;
        recordSentThreadMetadata(card, initialReplyInThread);
      }
      task.lastSuccessfulElements = initialElements;
    }
    await this.saveCardTask(task);
    if (!deferInitialCard) {
      // 静默回复没有 trace 卡片，确认表情是唯一的可见反馈，保留不撤回；延迟建卡场景留到首次建卡或结束时再撤回。
      await revokeAckReaction();
    }

    let timer: NodeJS.Timeout | undefined;
    let heartbeatActive = false;
    type PendingCardUpdate = {
      input: Parameters<LarkCardService['update']>[0];
      terminal: boolean;
      completed: boolean;
    };
    let pendingUpdate: PendingCardUpdate | undefined;
    let updateChain: Promise<void> | undefined;
    let cardRateLimitFailures = 0;
    let cardRateLimitedUntil = 0;
    const flushUpdates = () => {
      if (updateChain) return updateChain;
      updateChain = (async () => {
        while (pendingUpdate) {
          const pending = pendingUpdate;
          pendingUpdate = undefined;
          const liveRunningTasks = await this.runningTasksFor(pending.input.sessionId ?? task.sessionId, session.source);
          const runningTasksOpt = liveRunningTasks.length ? { runningTasks: liveRunningTasks } : {};
          const currentMessageId = pending.input.messageId || task.cardMessageId;
          const updateInput = { ...pending.input, ...(currentMessageId ? { messageId: currentMessageId } : {}), ...runningTasksOpt };
          let lastError: unknown;
          let delivered = false;
          let contentRejected = false;
          const attempts = pending.terminal ? 3 : 1;
          if (!currentMessageId) {
            if (pending.input.state === 'queued') continue;
            const { messageId: _unusedMessageId, ...sendPayload } = updateInput;
            for (let attempt = 1; attempt <= attempts; attempt++) {
              try {
                const created = await sendTaskCard(this.service, event, {
                  ...sendPayload,
                  ...replyDeliveryOpt
                }, this.log);
                task.cardMessageId = created.messageId;
                recordSentThreadMetadata(created, initialReplyInThread);
                lastError = undefined;
                delivered = true;
                if (pending.input.elements) task.lastSuccessfulElements = pending.input.elements as LarkCardElement[];
                cardRateLimitFailures = 0;
                cardRateLimitedUntil = 0;
                await revokeAckReaction();
                break;
              } catch (error) {
                lastError = error;
                if (isLarkCardContentRejected(error)) { contentRejected = true; break; }
                if (isLarkMessageRateLimit(error)) {
                  cardRateLimitFailures += 1;
                  cardRateLimitedUntil = Date.now() + larkRateLimitBackoffMs(cardRateLimitFailures);
                }
                this.log.warn({ error, taskId: task.id, state: pending.input.state, attempt, attempts }, '延迟创建飞书任务卡片失败');
                if (attempt < attempts) {
                  const retryDelay = isLarkMessageRateLimit(error)
                    ? Math.max(0, cardRateLimitedUntil - Date.now())
                    : attempt * 300;
                  await new Promise(resolve => setTimeout(resolve, retryDelay));
                }
              }
            }
            if (lastError && contentRejected && pending.terminal) {
              const safeElements = patchRejectedCardDelta(task.lastSuccessfulElements, pending.input.elements as LarkCardElement[] | undefined);
              try {
                const minimal = await sendTaskCard(this.service, event, {
                  ...sendPayload,
                  elements: safeElements,
                  markdown: undefined,
                  ...replyDeliveryOpt
                }, this.log);
                task.cardMessageId = minimal.messageId;
                recordSentThreadMetadata(minimal, initialReplyInThread);
                task.lastSuccessfulElements = safeElements;
                delivered = true;
                lastError = undefined;
                await revokeAckReaction();
              } catch (fallbackError) {
                this.log.error({ error: fallbackError, contentError: lastError, taskId: task.id }, '延迟创建飞书终态最小卡片失败');
              }
            }
            if (delivered && pending.input.state) await this.saveCardTask(task, pending.input.state);
            continue;
          }
          for (let attempt = 1; attempt <= attempts; attempt++) {
            try {
              await this.service.update(updateInput);
              lastError = undefined;
              delivered = true;
              if (pending.input.elements) task.lastSuccessfulElements = pending.input.elements as LarkCardElement[];
              cardRateLimitFailures = 0;
              cardRateLimitedUntil = 0;
              await revokeAckReaction();
              break;
            } catch (error) {
              lastError = error;
              if (isLarkCardContentRejected(error)) { contentRejected = true; break; }
              if (isLarkMessageRateLimit(error)) {
                cardRateLimitFailures += 1;
                cardRateLimitedUntil = Date.now() + larkRateLimitBackoffMs(cardRateLimitFailures);
              }
              this.log.warn({ error, messageId: pending.input.messageId, attempt, attempts }, '更新飞书服务卡片失败');
              if (attempt < attempts) {
                const retryDelay = isLarkMessageRateLimit(error)
                  ? Math.max(0, cardRateLimitedUntil - Date.now())
                  : attempt * 300;
                await new Promise(resolve => setTimeout(resolve, retryDelay));
              }
            }
          }
          if (lastError && contentRejected && Array.isArray(task.lastSuccessfulElements) && task.lastSuccessfulElements.length) {
            const patchedElements = patchRejectedCardDelta(task.lastSuccessfulElements, pending.input.elements as LarkCardElement[] | undefined);
            try {
              await this.service.update({ ...updateInput, elements: patchedElements, markdown: undefined });
              delivered = true;
              lastError = undefined;
              task.lastSuccessfulElements = patchedElements;
              this.log.warn({ messageId: pending.input.messageId, state: pending.input.state }, '飞书卡片增量被拒绝，已保留上次成功内容并原地修补');
            } catch (error) {
              lastError = error;
            }
          }
          if (lastError && pending.terminal) {
            if (!isLarkMessageUnupdatable(lastError)) {
              this.log.warn({ error: lastError, messageId: pending.input.messageId }, '飞书原卡暂时更新失败，保留原卡等待终态对账');
              this.scheduleReconcile();
              continue;
            }
            try {
              const replacementActions = pending.input.state === 'failed' ? this.sessionReopenActions(task, 'failed') : undefined;
              const replacementElements = pending.input.state === 'steered'
                ? (pending.input.elements as LarkCardElement[] | undefined) ?? [{ tag: 'markdown', content: tShared(getActiveServerLocale(), 'lark.card.steeredDefault'), text_align: 'left', text_size: 'normal_v2', margin: '0px' }]
                : contentRejected
                  ? patchRejectedCardDelta(task.lastSuccessfulElements, pending.input.elements as LarkCardElement[] | undefined)
                  : replacementActions
                    ? boundLarkCardElements(this.sessionReopenElements())
                    : boundLarkCardElements(renderLarkCardElements(task.events, config, pending.completed, true));
              const replacement = await sendTaskCard(this.service, event, {
                state: pending.input.state,
                sourceBadge: pending.input.sourceBadge ?? larkSourceBadge(),
                ...(pending.input.mentionOpenId ? { mentionOpenId: pending.input.mentionOpenId } : mentionOpt()),
                taskId: task.id,
                taskName: cardTaskName,
                elapsedSeconds: pending.input.elapsedSeconds,
                sessionId: task.sessionId,
                ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
                ...runningTasksOpt,
                elements: replacementElements,
                ...(replacementActions ? { actions: replacementActions } : {}),
                idempotencyKey: `comp_${pending.input.messageId}_${pending.input.state}`.slice(0, 50),
                ...replyDeliveryOpt
              }, this.log);
              task.cardMessageId = replacement.messageId;
              recordSentThreadMetadata(replacement, initialReplyInThread);
              task.lastSuccessfulElements = replacementElements;
              delivered = true;
              this.log.info({ previousMessageId: pending.input.messageId, replacementMessageId: replacement.messageId, state: pending.input.state }, '已补发飞书终态卡片');
            } catch (compensationError) {
              if (isLarkCardContentRejected(compensationError)) {
                try {
                  const patchedElements = patchRejectedCardDelta(task.lastSuccessfulElements, pending.input.elements as LarkCardElement[] | undefined);
                  const minimalActions = pending.input.state === 'failed' ? this.sessionReopenActions(task, 'failed') : undefined;
                  const minimal = await sendTaskCard(this.service, event, {
                    state: pending.input.state,
                    sourceBadge: pending.input.sourceBadge ?? larkSourceBadge(),
                    ...(pending.input.mentionOpenId ? { mentionOpenId: pending.input.mentionOpenId } : mentionOpt()),
                    taskId: task.id,
                    taskName: cardTaskName,
                    elapsedSeconds: pending.input.elapsedSeconds,
                    sessionId: task.sessionId,
                    ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
                    ...runningTasksOpt,
                    elements: patchedElements,
                    ...(minimalActions ? { actions: minimalActions } : {}),
                    idempotencyKey: `comp_safe_${pending.input.messageId}_${pending.input.state}`.slice(0, 50),
                    ...replyDeliveryOpt
                  }, this.log);
                  task.cardMessageId = minimal.messageId;
                  recordSentThreadMetadata(minimal, initialReplyInThread);
                  task.lastSuccessfulElements = patchedElements;
                  delivered = true;
                  this.log.warn({ previousMessageId: pending.input.messageId, replacementMessageId: minimal.messageId, upstreamCode: compensationError.details?.upstreamCode }, '飞书补发终态卡片增量被拒绝，已保留上次成功内容');
                } catch (fallbackError) {
                  this.log.error({ error: fallbackError, contentError: compensationError, updateError: lastError, messageId: pending.input.messageId }, '补发飞书终态最小卡片失败');
                }
              } else {
                this.log.error({ error: compensationError, updateError: lastError, messageId: pending.input.messageId }, '补发飞书终态卡片失败');
              }
            }
          }
          if (delivered && pending.input.state) await this.saveCardTask(task, pending.input.state);
        }
      })().finally(() => {
        updateChain = undefined;
        if (pendingUpdate) void flushUpdates();
      });
      return updateChain;
    };
    let enabledOutputPluginIds = await this.resolveEnabledOutputPluginIds(task.sessionId);
    const update = (state: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted' | 'steered', completed = false) => {
      if (config.quietReply) return Promise.resolve();
      if (timer) { clearTimeout(timer); timer = undefined; }
      const actions = state === 'steered' ? [] : this.sessionReopenActions(task, state);
      const activeLocale = getActiveServerLocale();
      const elements = state === 'steered'
        ? [{ tag: 'markdown', content: tShared(activeLocale, 'lark.card.steeredDefault'), text_align: 'left', text_size: 'normal_v2', margin: '0px' }]
        : state === 'queued' && task.queuedNotice && !task.events.length
          ? [{ tag: 'markdown', content: `<font color='grey'>${tShared(activeLocale, 'lark.card.queuedMidTurnNotice', { reason: task.queuedNotice })}</font>`, text_align: 'left', text_size: 'normal_v2', margin: '0px' }]
          : actions?.length
            ? boundLarkCardElements(this.sessionReopenElements())
            : boundLarkCardElements(renderLarkCardElements(task.events, config, completed, false, {
                ...(state === 'interrupted' && isDaemonRestartInterruptedEvents(task.events) ? { interruptedByRestart: true } : {}),
                outputPluginRegistry: this.resolvedPluginRegistry,
                enabledOutputPluginIds,
                larkPluginAdapters: this.larkPluginAdapters,
                taskId: task.id,
                canResolveHerderPermission: Boolean(this.runtime.resolvePermission)
              }));
      const needsConfirmation = elements.some(element => element.element_id === 'herder_blocked_notice');
      pendingUpdate = {
        terminal: state !== 'running' && state !== 'queued',
        completed,
        input: {
          messageId: task.cardMessageId!,
          state,
          sourceBadge: larkSourceBadge(),
          ...cardMentionOpt(state, needsConfirmation),
          taskId: task.id,
          taskName: cardTaskName,
          elapsedSeconds: (Date.now() - task.startedAt!) / 1_000,
          sessionId: task.sessionId,
          ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
          elements,
          ...(actions ? { actions } : {})
        }
      };
      return flushUpdates();
    };
    // 终态卡片交付：默认在原卡片上原地更新；若 Agent 通过 group reply-mode 工具指定了与默认不同的
    // 回复方式（话题 / 直接回复），则把原卡片降级为提示，并以 Agent 指定的方式补发终态卡片。
    const finalizeCard = async (state: 'completed' | 'failed' | 'interrupted' | 'steered', completed: boolean) => {
      if (state === 'steered') {
        if (effectiveQuietReply) {
          await sendQuietFinalReply(
            this.service,
            event,
            tShared(getActiveServerLocale(), 'lark.card.steeredDefault'),
            this.log,
            task.forceReplyInThread,
            forceMainThread,
            undefined,
            task.forceSendInMainStream
          ).catch(error => this.log.warn({ error, taskId: task.id }, '发送静默轮中引导提示失败'));
          return;
        }
        await update('steered', false);
        return;
      }
      const sessionId = task.sessionId ?? '';
      const agentReplyMode = getSessionReplyMode(sessionId);
      if (agentReplyMode) {
        clearSessionReplyMode(sessionId);
        task.replyMode = agentReplyMode;
      }
      enabledOutputPluginIds = await this.resolveEnabledOutputPluginIds(sessionId || task.sessionId);
      const rawFinalText = completed ? extractRawFinalText(task.events) : '';
      const extractedPlugin = completed && enabledOutputPluginIds.size > 0
        ? this.resolvedPluginRegistry.parseTrailingOutput(rawFinalText, enabledOutputPluginIds)
        : null;
      if (!extractedPlugin && completed && enabledOutputPluginIds.size > 0) {
        const rawBlockPlugin = this.resolvedPluginRegistry.findTrailingRawBlock(rawFinalText, enabledOutputPluginIds);
        if (rawBlockPlugin) {
          this.log.warn(
            { sessionId, taskId: task.runtimeTaskId ?? task.id, chatId: event.chatId, pluginId: rawBlockPlugin.id },
            '终态回复末尾交互插件 XML 解析失败，已降级为纯文本；请检查 Agent 输出格式'
          );
        }
      }
      const defaultReplyInThread = forceMainThread
        ? false
        : task.regexTrigger
          ? task.regexTrigger.replyMode === 'thread'
          : Boolean(task.forceReplyInThread || event.threadId?.trim());
      const resolvedReplyInThread = agentReplyMode ? agentReplyMode === 'thread' : defaultReplyInThread;
      const effectiveForceMainThread = agentReplyMode === 'thread' ? false : forceMainThread;
      // 交互插件卡片调用 `replyInteractiveCard` 时：
      // - 正则 main 规则保持直发群主消息流；
      // - 托管群中若触发消息位于话题内（含存量话题卡片回调/表情确认），跳过 `/reply` 改走 `sendInteractiveCard` 逃回群主消息流；
      // - 若触发消息本就在群主消息流，则 `replyInteractiveCard(..., replyInThread: false)` 直接在主消息流引用回复（与 sendTaskCard / sendQuietFinalReply 一致）。
      const pluginForceMainThread = agentReplyMode === 'thread'
        ? false
        : task.regexTrigger?.replyMode === 'main'
          ? true
          : Boolean(task.handoverForceMainThread && (event.threadId?.trim() || task.forceSendInMainStream));
      const resolvedThreadMeta = () => ({
        threadId: resolvedReplyInThread ? (event.threadId?.trim() || undefined) : undefined,
        rootId: resolvedReplyInThread ? (event.rootId?.trim() || task.autoMainThreadRootId || undefined) : undefined
      });
      // 静默模式（或 SuperAgent agent_text 交付模式）：不展示 trace 卡片，由服务把最终回复以纯文本自动发送到会话。
      if (effectiveQuietReply) {
        // 若机器人配置了「仅推最终整理结论（final_only）」且本轮已派出在途子任务、无交互卡等待拍板，则跳过首轮派活确认文本，待异步督办验收整理结论后统一推送。
        if (
          isOrchestratorSession
          && superagentCfg?.orchestratorReplyMode === 'final_only'
          && completed
          && !extractedPlugin
          && sessionId
        ) {
          const spawnedRunning = await this.runningTasksFor(sessionId, session.source);
          if (spawnedRunning.length > 0) {
            return;
          }
        }
        const finalText = extractedPlugin ? truncate(extractedPlugin.proseText, 6_000) : extractFinalText(task.events);
        const latestFailureError = state === 'failed'
          ? (() => {
              for (let index = task.events.length - 1; index >= 0; index -= 1) {
                const item = task.events[index]!;
                if (item.type !== 'error') continue;
                const message = (item.data as Record<string, unknown> | undefined)?.message;
                if (typeof message === 'string' && message.trim()) return message.trim();
              }
              return undefined;
            })()
          : undefined;
        const suffix = state === 'failed'
          ? (latestFailureError
              ? `\n\n（执行失败：${truncate(latestFailureError, 800)}）`
              : '\n\n（任务未完全成功，详见 AgentDock Web 会话记录。）')
          : state === 'interrupted'
            ? '\n\n（任务已被取消。）'
            : '';
        // 静默模式唯一的终态交付通道：必须保证最终回复送达，瞬态失败要重试。
        const reply = `${finalText}${suffix}`.trim();
        if (reply.trim() || !extractedPlugin) {
          const maxQuietReplyAttempts = 3;
          let lastQuietError: unknown;
          let sentQuiet: LarkMessageResult | undefined;
          for (let attempt = 1; attempt <= maxQuietReplyAttempts; attempt++) {
            try {
              sentQuiet = await sendQuietFinalReply(
                this.service,
                event,
                reply,
                this.log,
                task.forceReplyInThread,
                effectiveForceMainThread,
                agentReplyMode ? resolvedReplyInThread : undefined,
                task.forceSendInMainStream
              );
              lastQuietError = undefined;
              break;
            } catch (error) {
              lastQuietError = error;
              if (attempt < maxQuietReplyAttempts) {
                const delay = isLarkMessageRateLimit(error) ? larkRateLimitBackoffMs(attempt) : attempt * 500;
                this.log.warn({ error, attempt, chatId: event.chatId, messageId: event.messageId }, '发送静默终态回复失败，准备重试');
                await new Promise(resolve => setTimeout(resolve, delay));
              }
            }
          }
          if (lastQuietError !== undefined) {
            // 重试耗尽仍失败：静默模式没有卡片可补偿/对账，把失败显式抛出，交还给终态回调的
            // 统一错误出口（带 taskId/runtimeTaskId 上下文），避免「最终回复未送达」被静默吞掉。
            // 不在本级再打一条 error，否则同一失败会重复记录两条。
            throw lastQuietError;
          }
          recordSentThreadMetadata(sentQuiet, resolvedReplyInThread);
          const quietThreadMeta = resolvedThreadMeta();
          if (completed && sessionId && sentQuiet?.messageId) {
            this.turnTracker?.trackBotMessage({
              messageId: sentQuiet.messageId,
              appId: config.appId,
              sessionId,
              chatId: event.chatId,
              chatType: event.chatType,
              ...(quietThreadMeta.threadId ? { threadId: quietThreadMeta.threadId } : {}),
              ...(quietThreadMeta.rootId ? { rootId: quietThreadMeta.rootId } : {}),
              replyToMessageId: event.messageId,
              ...(resolvedReplyInThread ? { replyInThread: true } : {}),
              kind: 'quiet_reply',
              confirmable: true
            });
          }
        }
        if (extractedPlugin && sessionId) {
          const quietThreadMeta = resolvedThreadMeta();
          await this.pushOutputPluginCard({
            config,
            sessionId,
            sessionSource: session.source,
            taskId: task.runtimeTaskId ?? task.id,
            chatId: event.chatId,
            chatType: event.chatType,
            replyToMessageId: event.messageId,
            replyInThread: resolvedReplyInThread,
            forceMainThread: pluginForceMainThread,
            ...(quietThreadMeta.threadId ? { threadId: quietThreadMeta.threadId } : {}),
            ...(quietThreadMeta.rootId ? { rootId: quietThreadMeta.rootId } : {}),
            pluginId: extractedPlugin.pluginId,
            spec: extractedPlugin.spec,
            sourceBadge: larkSourceBadge(),
            ...mentionOpt()
          }).catch(error => {
            this.log.warn({ error, sessionId, pluginId: extractedPlugin.pluginId }, '静默模式发送飞书交互插件卡片失败');
          });
        }
        return;
      }
      const agentReplyInThread = agentReplyMode === 'thread';
      if (agentReplyMode && agentReplyInThread !== defaultReplyInThread) {
        if (updateChain) await updateChain;
        if (task.cardMessageId) {
          const notice = agentReplyInThread ? '已按要求在话题中回复结果。' : '已按要求在群聊中直接回复结果。';
          pendingUpdate = {
            terminal: true,
            completed,
            input: {
              messageId: task.cardMessageId,
              state,
              sourceBadge: larkSourceBadge(),
              ...mentionOpt(),
              taskId: task.id,
              taskName: cardTaskName,
              elapsedSeconds: (Date.now() - task.startedAt!) / 1_000,
              sessionId: task.sessionId,
              ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
              elements: [{ tag: 'markdown', content: notice }]
            }
          };
          await flushUpdates();
        }
        const replyActions = this.sessionReopenActions(task, state);
        const replyRunningTasks = await this.runningTasksFor(task.sessionId, session.source);
        const replacement = await sendTaskCard(this.service, event, {
          state,
          sourceBadge: larkSourceBadge(),
          ...mentionOpt(),
          taskId: task.id,
          taskName: cardTaskName,
          elapsedSeconds: (Date.now() - task.startedAt!) / 1_000,
          sessionId: task.sessionId,
          ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
          ...(replyRunningTasks.length ? { runningTasks: replyRunningTasks } : {}),
          elements: boundLarkCardElements(renderLarkCardElements(task.events, config, completed, false, {
            outputPluginRegistry: this.resolvedPluginRegistry,
            enabledOutputPluginIds,
            larkPluginAdapters: this.larkPluginAdapters
          })),
          ...(replyActions ? { actions: replyActions } : {}),
          replyInThread: agentReplyInThread
        }, this.log);
        task.cardMessageId = replacement.messageId;
        recordSentThreadMetadata(replacement, agentReplyInThread);
        await revokeAckReaction();
        await this.saveCardTask(task, state);
      } else {
        await update(state, completed);
      }
      const finalThreadMeta = resolvedThreadMeta();
      if (completed && sessionId && task.cardMessageId) {
        this.turnTracker?.trackBotMessage({
          messageId: task.cardMessageId,
          appId: config.appId,
          sessionId,
          chatId: event.chatId,
          chatType: event.chatType,
          ...(finalThreadMeta.threadId ? { threadId: finalThreadMeta.threadId } : {}),
          ...(finalThreadMeta.rootId ? { rootId: finalThreadMeta.rootId } : {}),
          replyToMessageId: event.messageId,
          ...(resolvedReplyInThread ? { replyInThread: true } : {}),
          kind: 'task_card',
          confirmable: true
        });
      }
      if (extractedPlugin && sessionId) {
        await this.pushOutputPluginCard({
          config,
          sessionId,
          sessionSource: session.source,
          taskId: task.runtimeTaskId ?? task.id,
          chatId: event.chatId,
          chatType: event.chatType,
          replyToMessageId: event.messageId,
          replyInThread: resolvedReplyInThread,
          forceMainThread: pluginForceMainThread,
          ...(finalThreadMeta.threadId ? { threadId: finalThreadMeta.threadId } : {}),
          ...(finalThreadMeta.rootId ? { rootId: finalThreadMeta.rootId } : {}),
          pluginId: extractedPlugin.pluginId,
          spec: extractedPlugin.spec,
          sourceBadge: larkSourceBadge(),
          ...mentionOpt()
        }).catch(error => {
          this.log.warn({ error, sessionId, pluginId: extractedPlugin.pluginId }, '发送飞书交互插件卡片失败');
        });
      }
    };
    const scheduleHeartbeat = () => {
      // 静默模式无卡片可更新，跳过心跳定时器。
      if (effectiveQuietReply || !heartbeatActive || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void update('running').finally(scheduleHeartbeat);
      }, Math.max(config.pushIntervalMs, cardRateLimitedUntil - Date.now()));
    };
    task.requestUpdate = update;
    const isGroup = event.chatType === 'group';
    const isCardReplyTurn = this.larkOriginBadgeVariantForTask(task) === 'cardReply';
    const [chatNames, currentChatName] = isGroup
      ? await Promise.all([
          this.resolveChatNames(config, isCardReplyTurn ? 300 : chatNamesTimeoutMs),
          this.resolveCurrentChatName(config, event)
        ])
      : [undefined, undefined];
    const otherChats = [...chatNames?.entries() ?? []].filter(([chatId]) => chatId !== event.chatId);
    // 当前群永远注入（名字取不到也要留 chat_id）：Agent 判断「我在哪个群」只能靠这一行，
    // 名字缺失时整行消失会让它把下面「其他群」里的名字当成自己在的群。
    const currentChatLine = isGroup ? `\n- 当前群聊：${currentChatName ?? '名称未获取'}（chat_id: ${event.chatId}）` : '';
    // 群列表本轮没拿到时必须说明，否则这一行的缺席会被读成「机器人只在这个群」。
    const otherChatsLine = !isGroup ? '' : chatNames === undefined
      ? '\n- 机器人所在的其他群：本轮未取到（飞书群列表接口不可用），不代表机器人只在当前群'
      : otherChats.length
        ? `\n- 机器人所在的其他群（不含当前群）：${otherChats.slice(0, 20).map(([, name]) => name).join('、')}${otherChats.length > 20 ? ` 等 ${otherChats.length} 个群` : ''}`
        : '';
    // 会话级上下文只在该会话首轮或内容变化时注入；后续轮次靠会话历史继承。
    // 否则每轮都会把身份、@ 规则、回复方式、静默说明再复制一份，长会话里是 O(n²) 的浪费。
    const staticInjected: string[] = [];
    staticInjected.push(`[AgentDock 机器人身份]
- 机器人名称：${config.name ?? config.appId}
- App ID：${config.appId}${config.workspace ? `\n- 工作区：${config.workspace}` : ''}${currentChatLine}${otherChatsLine}
- 在飞书消息里 @ 机器人（app）时，text 格式的 <at> 标签不会被解析（会原样显示）。需要 @ 机器人时使用 group send --to <机器人名称或其 open_id>，AgentDock 会自动以 post 格式提及对方；如需手动构造，post 的 at 元素为 {"tag":"at","user_id":"<对方 open_id>","user_name":"<名字>"}。user_id 必须是 ou_ 开头的 open_id（机器人也用 open_id）：填 app_id 或留空时，飞书只会把它显示成蓝色文字，不会通知任何人。open_id 通过 group peers / group members 获取；cli_ 开头的 app_id 只能用于识别机器人，不能作为 @ 目标。`);
    if (event.chatType === 'group') {
      const botAutoThreadDefault = !task.handoverForceMainThread && !forceMainThread && config.groupMainReplyMode === 'thread' && !task.watchTrigger;
      staticInjected.push(task.handoverForceMainThread
        ? `[AgentDock 飞书回复方式]
- 当前群为会话挂载专属群（托管群）：无论用户在群主消息流还是话题内回复，都会回到当前同一会话；系统默认统一将所有卡片与回复推送到群主消息流，不会在话题内继续推卡。
- 如果本轮确需将结果发回话题内，可以在回复前显式调用：group reply-mode --mode thread
  - thread：本轮显式覆盖为在话题中回复（创建/加入话题）
  - direct：直接回复到群聊主流（托管群默认行为）
- 该设置仅对当前任务生效；大多数情况下遵循默认的群主消息流推送即可。`
        : botAutoThreadDefault
          ? `[AgentDock 飞书回复方式]
- 当前机器人已配置「群主对话流 @ 触发自动新建话题回复」：普通群主对话流直接 @ 机器人或话题内消息，默认都会以话题形式回复（首次触发自动在原消息下新建话题并延续话题上下文）。
- 如果你希望改变本次最终结果卡片的回复方式，可以在回复前调用：group reply-mode --mode thread|direct
  - thread：在话题中回复（创建/加入话题，当前机器人默认行为）
  - direct：直接回复到群聊主流（本轮显式覆盖，不新建/不进话题）
- 该设置仅对当前任务的最终结果卡片生效；大多数情况下遵循默认行为即可。`
          : `[AgentDock 飞书回复方式]
- 默认情况下，AgentDock 会根据消息上下文决定回复方式：话题内的回复会在话题中回复，顶层消息会直接回复。
- 如果你希望改变本次最终结果卡片的回复方式，可以在回复前调用：group reply-mode --mode thread|direct
  - thread：在话题中回复（创建/加入话题）
  - direct：直接回复到群聊主流（不创建话题）
- 该设置仅对当前任务的最终结果卡片生效；大多数情况下遵循默认行为即可。`);
    }
    if (effectiveQuietReply) {
      staticInjected.push(`[AgentDock 静默回复模式 · 自动注入]
- 当前机器人开启了「静默回复」：本次任务**不会展示 trace 卡片**，你的**最后一条回复会由服务自动发送**到当前会话（无需、也请不要用 group send 重复发送最终答案）。
- 请把这份自动发送的最终回复放在你的最后一条文本消息里，服务会在任务结束时把它发送到对应会话。
- 如果你的最终回复需要 @ 某人，必须额外处理：最终自动发送的是纯文本，text 格式的 <at> 标签不会被解析（会原样显示），服务也不会替你 @ 任何人。
  - 需要 @ 时，请用 group send --to <对方 open_id> 单独发送一条消息（AgentDock 会自动以 post 格式提及对方），不要把 <at> 塞进最终回复里。
  - @ 的 user_id 必须是有效的 ou_ 开头 open_id；填 app_id 或留空只会显示成蓝色文字，不会通知任何人。对方 open_id 通过 group peers / group members 获取。`);
    }
    // 每条新消息必须带上当前 message_id / thread_id，这部分是真正的轮次级信息。
    const dynamicInjected: string[] = [];
    // 预注入 Prompt 是用户自己的每轮指令，语义上就该每轮生效；不随 AgentDock 静态说明一起缓存。
    if (config.preInjectPrompt?.trim()) dynamicInjected.push(`[AgentDock 预注入 Prompt]\n${config.preInjectPrompt.trim()}`);
    if (event.chatType === 'group' && config.groupToolsEnabled && config.groupToolsAllowSend) {
      const currentThreadId = event.threadId?.trim();
      const inThreadTurn = !forceMainThread && Boolean(task.forceReplyInThread || currentThreadId);
      const threadIdDisplay = currentThreadId
        ? (task.handoverForceMainThread
            ? `${currentThreadId}（来源话题上下文；托管群默认回复到群主消息流）`
            : task.autoMainReplyThread
              ? `${currentThreadId}（已基于消息 ${event.messageId} 自动新建话题）`
              : currentThreadId)
        : inThreadTurn
          ? (task.autoMainReplyThread
              ? `将基于消息 ${event.messageId} 自动新建话题（thread_id 待首条话题回复生成）`
              : `位于消息 ${event.messageId} 所属话题内（thread_id 暂未获取）`)
          : '事件未提供（当前位于群主消息流）';
      const replyGuidance = inThreadTurn
        ? (task.autoMainReplyThread
            ? `- 当前机器人已启用「群主对话流 @ 触发自动新建话题回复」：延续当前讨论或回答当前提问请务必使用 group send '...' --reply-to ${event.messageId} --in-thread（确保与系统回复落在同一新建话题内，不要漏传 --in-thread 导致发回群主消息流）`
            : `- 当前消息位于话题内：延续当前讨论或回答当前提问请务必使用 group send '...' --reply-to ${event.messageId} --in-thread（不要漏传 --in-thread 导致发回群主消息流）`)
        : task.handoverForceMainThread && currentThreadId
          ? `- 当前为会话挂载专属群（托管群），虽然触发消息来自话题（thread_id: ${currentThreadId}），但默认回复统一发往群主消息流：请直接使用 group send '...' 发往群主消息流，不要加 --reply-to ${event.messageId} 或 --in-thread（飞书对话题子消息使用 --reply-to 会落回话题内）；仅在确需回到原话题回复时，才显式加 --reply-to ${event.messageId} --in-thread 或先调用 group reply-mode --mode thread`
          : `- 延续当前讨论或回答当前提问：当前在群主消息流，直接 group send '...'（或 --reply-to ${event.messageId} 引用回复，无需 --in-thread）；仅在明确需要开启新话题讨论时再加 --reply-to ${event.messageId} --in-thread`;
      dynamicInjected.push(`[AgentDock 飞书当前消息 · 系统上下文]
- 当前消息 message_id：${event.messageId}
- 当前消息 thread_id：${threadIdDisplay}
${replyGuidance}
- 独立公告、新任务或不应归入当前讨论：group send，不要传 --reply-to/--in-thread。
- final 标记：只有承载本轮最终回答的那条群发消息才加 --final（别名 --deliverable）。进度、状态和中间结论不要加；未标记的消息不会阻止最终回答自动同步。`);
    }
    if (gateEnabled && !highRiskAuthorized) dynamicInjected.push(`[AgentDock 安全策略 · 自动注入]\n当前飞书发送人不在高危操作允许名单中。禁止执行匹配以下正则的操作，也不要通过脚本、子进程、MCP 或其他等价方式绕过：\n${highRiskPattern}\n如果用户要求此类操作，请明确说明已被 AgentDock 安全策略阻止。`);
    const staticSignature = staticInjected.join('\n\n');
    const staticAlreadyInjected = group.staticPrompt?.sessionId === session.id && group.staticPrompt.signature === staticSignature;
    const injected = [...(staticAlreadyInjected ? [] : staticInjected), ...dynamicInjected];
    if (!staticAlreadyInjected) group.staticPrompt = { sessionId: session.id, signature: staticSignature };
    const effectiveUserPrompt = task.agentPromptOverride ?? prompt;
    const agentPrompt = injected.length ? `${injected.join('\n\n')}\n\n[用户请求]\n${effectiveUserPrompt}` : effectiveUserPrompt;

    if (this.runtime.dispatch) {
      task.state = 'queued';
      let runtimeTaskId: string | undefined;
      let active = false;
      let settling = false;
      let settled = false;
      let buffered: AgentEvent[] = [];
      let unsubscribe = () => {};
      let queuedTimer: NodeJS.Timeout | undefined;
      const clearQueuedTimer = () => {
        if (queuedTimer) {
          clearTimeout(queuedTimer);
          queuedTimer = undefined;
        }
      };
      task.clearQueuedTimer = clearQueuedTimer;
      const cleanup = () => {
        heartbeatActive = false;
        clearQueuedTimer();
        if (timer) clearTimeout(timer);
        unsubscribe();
        this.turnTracker?.clearActiveSessionReplyContext(session.id, runtimeTaskId);
        task.requestUpdate = undefined;
        task.clearQueuedTimer = undefined;
        task.requestQueuedUpdate = undefined;
        void revokeAckReaction();
      };
      const finish = (state: 'completed' | 'failed' | 'interrupted' | 'steered') => {
        if (settling || settled) return;
        settling = true;
        heartbeatActive = false;
        clearQueuedTimer();
        void (async () => {
          if (state === 'steered') {
            if (task.turn !== currentTurn) return;
            settled = true;
            active = false;
            task.state = 'steered';
            task.queuedNotice = undefined;
            await finalizeCard('steered', false).finally(cleanup);
            return;
          }
          // 终态卡片仅需最终回复 + 最近 traceLimit 条活动，倒序加载足够原始事件即可，
          // 避免长会话全量加载导致内存峰值。
          // 先快照当前缓冲作为 fallback，再等 reload；await 期间 receive() 可能继续写入并 slice
          // 出新数组引用，因此合并必须用 task.events 的最新引用，而不是 await 前捕获的旧引用。
          if (runtimeTaskId) {
            const bufferedEvents = task.events;
            const reloaded = await this.reloadTurnEvents(session.id, config, bufferedEvents, runtimeTaskId);
            task.events = this.mergeCardEvents(task.events, reloaded);
          }
          // 若轮次已变（用户点击了重试并启动了新一轮），本轮终态回调不得覆盖新状态。
          if (task.turn !== currentTurn) return;
          const hasUnrecoveredFailure = Boolean(findUnrecoveredStatusFailure(task.events));
          const resolvedState = state === 'completed' && (hasUnresolvedToolCalls(task.events) || hasUnrecoveredFailure) ? 'failed' : state;
          if (resolvedState !== state) {
            this.log.warn(
              { taskId: task.id, runtimeTaskId, reason: hasUnrecoveredFailure ? 'unrecovered_status_failure' : 'unresolved_tool_calls' },
              hasUnrecoveredFailure ? '任务存在未恢复的流/压缩错误状态事件，按失败终态处理' : '任务已结束但仍有工具未返回结果，按失败终态处理'
            );
          }
          settled = true;
          active = false;
          task.state = resolvedState;
          await finalizeCard(resolvedState, resolvedState === 'completed').finally(cleanup);
        })().catch(error => this.log.error({ error, taskId: task.id, runtimeTaskId }, '生成飞书任务终态失败'));
      };
      const receive = (agentEvent: AgentEvent) => {
        if (agentEvent.type === 'task') {
          const record = (agentEvent.data as any)?.task;
          if (!record || record.id !== runtimeTaskId) return;
          if (record.status === 'running') {
            clearQueuedTimer();
            active = true;
            heartbeatActive = true;
            task.state = 'running';
            task.queuedNotice = undefined;
            task.startedAt = Date.now();
            // 清除排队阶段竞态（如即将升格为 running 时点引导/取消）残留的瞬态错误提示，避免污染正式执行流。
            if (task.events.some(ev => ev.id.startsWith('lark-action-error-'))) {
              task.events = task.events.filter(ev => !ev.id.startsWith('lark-action-error-'));
            }
            void update('running').finally(scheduleHeartbeat);
          } else if (record.status === 'steered') {
            finish('steered');
          } else if (record.status === 'completed' || record.status === 'failed' || record.status === 'interrupted' || record.status === 'cancelled') finish(record.status === 'cancelled' ? 'interrupted' : record.status);
          return;
        }
        if (!active || settled) return;
        task.events.push(agentEvent);
        // 仅保留最近 N 条原始事件用于心跳渲染，避免长任务内存无限增长；
        // 终态卡片会从 DB 倒序加载足够事件，不依赖此缓冲。
        const maxBufferedEvents = Math.max((config.traceLimit ?? defaultLarkTraceLimit) * 20, 200);
        if (task.events.length > maxBufferedEvents) {
          task.events = task.events.slice(-maxBufferedEvents);
        }
        if (!settling) {
          if (agentEvent.type === 'permission_request' && (agentEvent.data as any)?.source === 'herder_blocked' && Date.now() >= cardRateLimitedUntil) {
            void update('running').finally(scheduleHeartbeat);
          } else {
            scheduleHeartbeat();
          }
        }
      };
      unsubscribe = this.runtime.subscribe(session.id, agentEvent => {
        if (!runtimeTaskId) buffered.push(agentEvent);
        else receive(agentEvent);
      });
      const releaseLarkDispatch = this.turnTracker?.beginLarkDispatch(session.id);
      const contextInThread = !forceMainThread && Boolean(task.forceReplyInThread || event.threadId?.trim());
      const replyContextBase: ChannelReplyContext = {
        channel: 'lark',
        appId: config.appId,
        chatId: event.chatId,
        chatType: event.chatType === 'p2p' ? 'p2p' : 'group',
        triggerMessageId: event.messageId,
        ...(contextInThread && event.threadId?.trim() ? { threadId: event.threadId.trim() } : {}),
        replyInThread: contextInThread,
        ...(!forceMainThread && event.chatType === 'group' && superagentCfg?.threadCollapse
          ? { subtaskThreadCollapse: true }
          : {}),
        ...(task.mentionOpenId ? { requesterOpenId: task.mentionOpenId } : {}),
        ...(superagentCfg?.deliveryFormat ? { deliveryFormat: superagentCfg.deliveryFormat } : {}),
        ...(superagentCfg?.orchestratorReplyMode ? { orchestratorReplyMode: superagentCfg.orchestratorReplyMode } : {}),
        ...(superagentCfg?.subtaskVisibility ? { subtaskVisibility: superagentCfg.subtaskVisibility } : {})
      };
      this.turnTracker?.setActiveSessionReplyContext(session.id, replyContextBase);
      try {
        let runtimeTask: { id: string; status: string; queuedAhead?: number };
        try {
          runtimeTask = task.origin || task.clientMessageId
            ? await this.runtime.dispatch(session.id, prompt, 'queue', agentPrompt, riskPolicy, task.origin, task.clientMessageId)
            : await this.runtime.dispatch(session.id, prompt, 'queue', agentPrompt, riskPolicy);
          this.turnTracker?.markLarkOwnedTask(runtimeTask.id);
          this.turnTracker?.setActiveSessionReplyContext(session.id, {
            ...replyContextBase,
            rootTurnTaskId: runtimeTask.id
          });
          if (task.mentionOpenId) {
            this.turnTracker?.recordTaskInitiator(runtimeTask.id, task.mentionOpenId);
          }
        } finally {
          releaseLarkDispatch?.();
        }
        // 先同步回放 dispatch 期间缓冲的事件（含可能已抢先到达的 running 事件），再落库状态，
        // 杜绝 await saveCardTask 间隙新到达事件绕过 buffered 或状态被旧快照覆盖。
        runtimeTaskId = runtimeTask.id;
        task.runtimeTaskId = runtimeTask.id;
        const pendingBuffered = buffered;
        buffered = [];
        for (const agentEvent of pendingBuffered) receive(agentEvent);
        if (runtimeTask.status === 'running' && !active && !settled && !settling) {
          clearQueuedTimer();
          active = true;
          heartbeatActive = true;
          task.state = 'running';
          task.queuedNotice = undefined;
          task.startedAt = Date.now();
          if (deferInitialCard || sessionAlreadyBusy) {
            await update('running').finally(scheduleHeartbeat);
          } else {
            scheduleHeartbeat();
          }
        } else if (deferInitialCard && active && updateChain) {
          await updateChain;
        }
        await this.saveCardTask(task, task.state === 'queued' && runtimeTask.status === 'queued' ? 'queued' : task.state);
        if (runtimeTask.status === 'queued' && (runtimeTask.queuedAhead ?? 0) > 0 && task.state === 'queued' && showQueuedCard) {
          const queuedAhead = runtimeTask.queuedAhead!;
          const queuedStartedAt = Date.now();
          if (effectiveQuietReply) {
            const sentQueued = await sendQuietFinalReply(this.service, event, `已收到请求，前面还有 ${queuedAhead} 个任务，完成后我会把结果发到这里。`, this.log, task.forceReplyInThread, forceMainThread, undefined, task.forceSendInMainStream);
            recordSentThreadMetadata(sentQueued, initialReplyInThread);
          } else {
            const pushQueuedCard = () => {
              if (this.stopped || active || settled || settling || task.state !== 'queued') return Promise.resolve();
              const activeLocale = getActiveServerLocale();
              const baseQueuedText = tShared(activeLocale, 'lark.card.queuedWaiting', { count: queuedAhead });
              const queuedMarkdown = task.queuedNotice
                ? `${baseQueuedText}\n\n<font color='grey'>${tShared(activeLocale, 'lark.card.queuedMidTurnNotice', { reason: task.queuedNotice })}</font>`
                : baseQueuedText;
              pendingUpdate = {
                terminal: false,
                completed: false,
                input: {
                  messageId: task.cardMessageId!,
                  state: 'queued',
                  sourceBadge: larkSourceBadge(),
                  ...cardMentionOpt('queued'),
                  taskId: task.id,
                  taskName: cardTaskName,
                  elapsedSeconds: Math.max(0, (Date.now() - queuedStartedAt) / 1_000),
                  markdown: queuedMarkdown,
                  sessionId: task.sessionId,
                  ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {})
                }
              };
              return flushUpdates();
            };
            const scheduleQueuedHeartbeat = () => {
              if (this.stopped || active || settled || settling || task.state !== 'queued' || queuedTimer) return;
              queuedTimer = setTimeout(() => {
                queuedTimer = undefined;
                if (this.stopped || active || settled || settling || task.state !== 'queued') return;
                void pushQueuedCard().finally(scheduleQueuedHeartbeat);
              }, Math.max(config.pushIntervalMs, 5_000));
              queuedTimer.unref?.();
            };
            task.requestQueuedUpdate = () => pushQueuedCard().finally(scheduleQueuedHeartbeat);
            await pushQueuedCard();
            scheduleQueuedHeartbeat();
          }
          if (task.state === 'queued') await this.saveCardTask(task, 'queued');
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        task.failureReason = message;
        task.events.push({ id: `lark-error-${event.messageId}`, sessionId: session.id, sequence: Number.MAX_SAFE_INTEGER, type: 'error', timestamp: new Date().toISOString(), data: { message } });
        task.state = 'failed';
        await finalizeCard('failed', false);
        cleanup();
      }
      return;
    }

    const unsubscribe = this.runtime.subscribe(session.id, agentEvent => {
      task.events.push(agentEvent);
      const maxBufferedEvents = Math.max((config.traceLimit ?? defaultLarkTraceLimit) * 20, 200);
      if (task.events.length > maxBufferedEvents) {
        task.events = task.events.slice(-maxBufferedEvents);
      }
      scheduleHeartbeat();
    });
    const releaseLarkSend = this.turnTracker?.beginLarkSend(session.id);
    try {
      heartbeatActive = true;
      scheduleHeartbeat();
      await this.runtime.setRiskPolicy?.(session.id, riskPolicy);
      // 本轮开始前的最大 sequence：重载时用它裁掉更早轮次的事件（此路径没有 runtimeTaskId 可用）。
      const turnStartSequence = task.events.reduce((max, item) => Math.max(max, item.sequence), 0);
      if (agentPrompt === prompt) await this.runtime.send(session.id, prompt);
      else await this.runtime.send(session.id, prompt, agentPrompt);
      // 若轮次已变（用户在 send 期间点击了重试），本轮不得覆盖新状态。
      if (task.turn !== currentTurn) return;
      if (task.interruptRequested) {
        await finalizeCard('interrupted', false);
        task.state = 'interrupted';
      } else {
        // runtime.send 内部可能因无最终输出、工具未返回等原因把任务标记为 failed，
        // 但 send 本身不抛错。此处需根据事件实际判定终态，不能默认 completed。
        // 终态语义与 runtime 对齐：失败轮次的 error 事件是最后一个事件；轮次中段的
        // 非致命 error 之后若仍有 completed（或后续活动），说明 Agent 已恢复，不算失败。
        // task.events 是被截断的环形缓冲（见 receive 里的 maxBufferedEvents），长轮次里
        // 配对的 tool_call/tool_result 或末尾的 completed 可能已被淘汰，直接判定会把成功轮次
        // 判成失败。与 finish() 的 settle 路径一致，先从 DB 倒序重载足够事件。
        const verdictEvents = await this.reloadTurnEvents(session.id, config, task.events, undefined, turnStartSequence);
        const lastTerminal = [...verdictEvents].reverse().find(item => item.type === 'error' || item.type === 'completed');
        const hasError = lastTerminal?.type === 'error';
        const unresolved = hasUnresolvedToolCalls(verdictEvents);
        const state: 'completed' | 'failed' = hasError || unresolved ? 'failed' : 'completed';
        task.events = verdictEvents;
        await finalizeCard(state, state === 'completed');
        task.state = state;
      }
    } catch (error) {
      if (task.turn !== currentTurn) return;
      if (task.interruptRequested) {
        await finalizeCard('interrupted', false);
        task.state = 'interrupted';
      } else {
        if (!task.events.some(item => item.type === 'error')) task.events.push({ id: `lark-error-${event.messageId}`, sessionId: session.id, sequence: Number.MAX_SAFE_INTEGER, type: 'error', timestamp: new Date().toISOString(), data: { message: error instanceof Error ? error.message : String(error) } });
        await finalizeCard('failed', false);
        task.state = 'failed';
      }
    } finally {
      releaseLarkSend?.();
      heartbeatActive = false;
      if (timer) clearTimeout(timer);
      unsubscribe();
      if (task.turn === currentTurn) task.requestUpdate = undefined;
    }
  }
}

export interface LarkLongConnectionListenerOptions {
  runtime?: LarkRuntime;
  cardMappings?: ChannelMappingRepository;
  configRepository?: ConfigRepository;
  askUserQuestion?: AskUserQuestionService;
  outputPlugins?: OutputPluginService;
  larkPluginAdapters?: LarkOutputPluginAdapterRegistry;
  turnTracker?: LarkTurnTracker;
  /** 主会话血缘提供者：用于托管群入站路由自愈与主会话保护，避免交接后退化成普通群。 */
  getLineage?: () => HandoverCatLike[];
  /** 主会话在途进行中任务提供者：每次推卡/刷新时程序性附加（普通会话返回空数组，异常静默降级）。 */
  resolveRunningTasks?: LarkRunningTasksProvider;
  /** 可选校验：飞书 `/superagent` 命令切换编排模式前的业务守卫（委托 `assistant.assertCanEnableOrchestrator`）。 */
  validateOrchestrator?: (sessionId: string, mode: SessionOrchestratorMode) => Promise<unknown>;
  /** 飞书智能值守服务：负责廉价条件 + LLM 精判 + 条数/时间窗双上限上下文拼装。 */
  watchService?: LarkWatchService;
  /** 可选：飞书智能值守 Case 会话的额度感知 + 429 熔断热备钩子（与 AssistantService 共用同一解析和熔断器）。 */
  watchRouting?: LarkWatchRoutingHooks;
  /** 可选主会话解析器：当机器人配置 sessionRoute='main' 时获取当前活跃主会话（#104）。 */
  resolveMainSession?: () => Promise<Session | undefined>;
  /** 可选项目上下文：支持群/私聊绑定项目（/project）与飞书卡片查看/刷新项目总结看板。 */
  projectContext?: LarkProjectContext;
  /** 可选表情触发命令上下文（Issue #159）：支持 `/reaction` 飞书内快捷配置与热刷新。 */
  reactionTriggerContext?: {
    getLegacyAvatarConfig?: () => LegacyAvatarReactionConfigLike | undefined;
    onConfigsUpdated?: (configs: StoredLarkConfig[]) => void | Promise<void>;
  };
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof globalThis.fetch;
  /** 覆盖飞书 OpenAPI 域名（Lark 国际版或私有网关）。 */
  baseUrl?: string;
  peerBotAuthorized?: (appId: string, chatId: string, senderOpenId: string) => Promise<boolean>;
  /** SDK 内部日志出口；CLI 监听时转到 stderr，避免污染 stdout 的 JSONL 事件流。 */
  sdkLogger?: Record<'error' | 'warn' | 'info' | 'debug' | 'trace', (...args: unknown[]) => void>;
  /**
   * 收到原始飞书消息事件后的旁路回调。CLI 的 `lark message listen` 用它在不创建
   * AgentDock 会话的前提下消费消息；coordinator 仍按原逻辑处理，回调不影响其行为。
   */
  onMessage?: (event: LarkMessageEvent, config: StoredLarkConfig) => void | Promise<void>;
  /**
   * 收到 `im.message.reaction.created_v1` 后的辅助交互确认回调（如断点恢复确认卡、替身回复消息）；
   * 返回 `{ handled: true }` 时不再继续透传到 `onReaction`。
   */
  onReactionConfirmation?: (
    event: LarkReactionEvent,
    config: StoredLarkConfig
  ) => Promise<LarkReactionConfirmationResult | undefined> | LarkReactionConfirmationResult | undefined;
  /**
   * 收到 `im.message.reaction.created_v1` 后的旁路回调（AI 替身的表情触发）。
   * 仅当表情确认未消费该事件时触发。
   */
  onReaction?: (event: LarkReactionEvent, config: StoredLarkConfig) => void | Promise<void>;
  /**
   * 卡片操作的第一处理人。返回动作结果（含 toast 与可选同步替换的 Schema 2.0 卡片）表示已处理；
   * 返回 undefined 时交回原有 coordinator。用于断点恢复确认卡与 AI 替身的「询问」卡片按钮。
   */
  onCardAction?: (
    value: unknown,
    operatorOpenId: string | undefined,
    config: StoredLarkConfig,
    context?: LarkCardActionContext
  ) => Promise<LarkCardActionResult | undefined> | LarkCardActionResult | undefined;
  /**
   * 监听在后台耗尽重连次数（或遇到不可恢复错误）后回调。
   * 注意：正常 stop() 不触发。由上层（pool）决定是否冷却后重建，listener 自身不自愈。
   */
  onTerminalFailure?: (appId: string, config: StoredLarkConfig) => void;
  /**
   * 仅 pool 使用：监听失败后冷却重建的等待时长，默认 {@link larkReconnectCooldownMs}。
   * 抽成可注入项主要为了让冷却自愈逻辑可被快速单测。
   */
  reconnectCooldownMs?: number;
  /**
   * 仅 pool 使用：监听器工厂，默认创建真实的飞书长连接 listener。
   * 抽成可注入项是为了在单测里替换成可控的假 listener 来验证冷却重建编排。
   */
  createListener?: (log: ListenerLog, options: LarkLongConnectionListenerOptions) => LarkListener;
  /** 可选注入：替换 WSClient 构造器，便于单测验证 clientAssertionProvider / domain 等参数透传。 */
  createWSClient?: (params: ConstructorParameters<typeof WSClient>[0]) => LarkWSClient;
}

export class LarkLongConnectionListener implements LarkListener {
  private client?: LarkWSClient;
  private coordinator?: LarkMessageCoordinator;
  private resolvedBotOpenId?: string;
  private credentials?: string;
  private config?: StoredLarkConfig;
  listening = false;

  constructor(private readonly log: ListenerLog, private readonly options: LarkLongConnectionListenerOptions = {}) {}

  async start(config: StoredLarkConfig) {
    const credentials = larkCredentialFingerprint(config);
    if (this.listening && this.credentials === credentials) {
      this.config = config;
      try { await this.coordinator?.startReconciliation(config); }
      catch (error) { this.log.warn({ error, appId: config.appId }, '飞书卡片终态对账刷新失败，继续保持消息监听'); }
      return;
    }
    this.stop();

    const env = this.options.env ?? process.env;
    const authInput = toLarkBotAuthInput(config, this.options.baseUrl);
    const service = createLarkCardService(env, this.options.fetcher ?? globalThis.fetch, authInput);
    let botOpenId: string;
    try { botOpenId = await service.getBotOpenId(); }
    catch (error) { throw new LarkServiceError('LARK_LISTENER_START_FAILED', `Failed to resolve Lark bot identity: ${error instanceof Error ? error.message : String(error)}`, 502); }
    this.resolvedBotOpenId = botOpenId;
    const coordinator = this.options.runtime ? new LarkMessageCoordinator(
      this.options.runtime,
      service,
      this.log,
      Math.random,
      botOpenId,
      (chatId, senderOpenId) => this.options.peerBotAuthorized?.(config.appId, chatId, senderOpenId) ?? Promise.resolve(false),
      this.options.cardMappings,
      this.options.configRepository,
      this.options.askUserQuestion,
      this.options.outputPlugins,
      this.options.larkPluginAdapters,
      this.options.turnTracker,
      DEFAULT_POST_CALLBACK_CARD_PATCH_DELAY_MS,
      this.options.getLineage,
      this.options.resolveRunningTasks,
      this.options.validateOrchestrator,
      this.options.watchService,
      this.options.resolveMainSession,
      this.options.watchRouting,
      this.options.projectContext,
      this.options.reactionTriggerContext
    ) : undefined;
    try { await coordinator?.startReconciliation(config); }
    catch (error) { this.log.warn({ error, appId: config.appId }, '飞书卡片终态对账启动失败，继续建立消息监听'); }
    const dispatcher = new EventDispatcher({
      loggerLevel: LoggerLevel.warn,
      ...(this.options.sdkLogger ? { logger: this.options.sdkLogger } : {})
    }).register({
      'im.message.reaction.deleted_v1': () => {
        // 机器人撤回确认表情或群成员取消表情时飞书会推送 deleted_v1；注册空处理器消除 SDK `no im.message.reaction.deleted_v1 handle` 警告刷屏。
      },
      'im.message.reaction.created_v1': (event: any) => {
        const reaction = parseLarkReactionEvent(event);
        if (!reaction) return;
        this.log.info({ messageId: reaction.messageId, emojiType: reaction.emojiType, operatorType: reaction.operatorType, operatorId: reaction.operatorId }, '收到飞书表情事件');
        const handlerConfig = this.config ?? config;
        if (handlerConfig.reactionResponseEnabled === false) {
          this.log.info(
            { messageId: reaction.messageId, emojiType: reaction.emojiType, appId: handlerConfig.appId },
            '机器人已关闭表情回应开关，已忽略飞书表情事件'
          );
          return;
        }
        void (async () => {
          if (coordinator) {
            const coordResult = await coordinator.handleReaction(reaction, handlerConfig);
            if (coordResult.handled) {
              this.log.info(
                {
                  messageId: reaction.messageId,
                  emojiType: reaction.emojiType,
                  outcome: coordResult.outcome,
                  targetKind: coordResult.targetKind,
                  ...('reason' in coordResult ? { reason: coordResult.reason } : {}),
                  ...('sessionId' in coordResult ? { sessionId: coordResult.sessionId } : {})
                },
                '飞书表情回应交互确认已处理'
              );
              return;
            }
          }
          if (this.options.onReactionConfirmation) {
            const extraResult = await this.options.onReactionConfirmation(reaction, handlerConfig);
            if (extraResult?.handled) {
              this.log.info(
                {
                  messageId: reaction.messageId,
                  emojiType: reaction.emojiType,
                  outcome: extraResult.outcome,
                  targetKind: extraResult.targetKind,
                  ...('reason' in extraResult ? { reason: extraResult.reason } : {}),
                  ...('sessionId' in extraResult ? { sessionId: extraResult.sessionId } : {})
                },
                '飞书表情回应交互确认已处理'
              );
              return;
            }
          }
          if (this.options.onReaction) {
            await this.options.onReaction(reaction, handlerConfig);
          }
        })().catch(error => {
          this.log.error({ error, messageId: reaction.messageId, emojiType: reaction.emojiType }, '处理飞书表情事件失败');
        });
      },
      'im.message.receive_v1': event => {
        const message = event.message;
        // mentions 原样打出：@ 相关问题（唤不醒、通知丢失）的第一现场就是这里的原始结构。
        // 注意 at 的 user_id 若为空或填了 app_id，飞书不会生成 mentions 条目（消息仍显示蓝字）。
        this.log.info({
          messageId: message.message_id, chatId: message.chat_id, chatType: message.chat_type,
          ...(message.root_id ? { rootId: message.root_id } : {}),
          ...(message.parent_id ? { parentId: message.parent_id } : {}),
          ...(message.thread_id ? { threadId: message.thread_id } : {}),
          senderType: event.sender?.sender_type, mentions: message.mentions ?? []
        }, '收到飞书消息事件');
        const messageEvent: LarkMessageEvent = {
          messageId: message.message_id,
          chatId: message.chat_id,
          chatType: message.chat_type,
          ...(event.create_time ?? message.create_time ? { createTime: String(event.create_time ?? message.create_time) } : {}),
          ...(message.root_id ? { rootId: message.root_id } : {}),
          ...(message.parent_id ? { parentId: message.parent_id } : {}),
          ...(message.thread_id ? { threadId: message.thread_id } : {}),
          messageType: message.message_type,
          content: message.content,
          ...(event.sender?.sender_id?.open_id ? { senderOpenId: event.sender.sender_id.open_id } : {}),
          ...(event.sender?.sender_type ? { senderType: event.sender.sender_type } : {}),
          mentions: (message.mentions ?? []).map(mention => {
            // 机器人的 mention 走的也是 open_id；这里保留 app_id 的兜底识别只为兼容
            // 极端情况下飞书回调携带 app_id 的形态，正常路径用 openId 即可命中。
            const rawId = (mention.id ?? {}) as Record<string, string | undefined>;
            const appId = rawId.app_id ?? [rawId.open_id, rawId.user_id, rawId.union_id, mention.key].find(value => value?.startsWith('cli_'));
            return {
              key: mention.key, name: mention.name,
              ...(rawId.open_id && !rawId.open_id.startsWith('cli_') ? { openId: rawId.open_id } : {}),
              ...(appId ? { appId } : {}),
              ...(mention.mentioned_type ? { mentionedType: mention.mentioned_type } : {})
            };
          })
        };
        const handlerConfig = this.config ?? config;
        if (this.options.onMessage) {
          void Promise.resolve(this.options.onMessage(messageEvent, handlerConfig)).catch(error => {
            this.log.error({ error, messageId: message.message_id, chatId: message.chat_id }, '处理飞书消息旁路回调失败');
          });
        }
        coordinator?.handle(messageEvent, handlerConfig).catch(error => {
          this.log.error({ error, messageId: message.message_id, chatId: message.chat_id }, '处理飞书消息事件失败');
        });
      },
      'card.action.trigger': async (event: any) => {
        const startedAt = Date.now();
        const operatorOpenId = event.operator?.open_id;
        const openMessageId = event.context?.open_message_id ?? event.open_message_id;
        const openChatId = event.context?.open_chat_id ?? event.open_chat_id;
        const actionContext: LarkCardActionContext = {
          ...(event.action?.form_value && typeof event.action.form_value === 'object' ? { formValue: event.action.form_value } : {}),
          ...(openMessageId ? { openMessageId: String(openMessageId) } : {}),
          ...(openChatId ? { openChatId: String(openChatId) } : {}),
          ...(typeof event.action?.option === 'string' ? { option: event.action.option } : {}),
          ...(typeof event.action?.input_value === 'string' ? { inputValue: event.action.input_value } : {}),
          ...(typeof event.token === 'string' && event.token.trim() ? { callbackToken: event.token.trim() } : {})
        };
        const finalizeCallback = (result: LarkCardActionResult | undefined): LarkCardCallbackResponse | undefined => {
          const elapsedMs = Date.now() - startedAt;
          if (elapsedMs >= 2_500) {
            this.log.warn(
              { elapsedMs, operatorOpenId, openMessageId: actionContext.openMessageId, hasCardUpdate: Boolean(result?.card) },
              '飞书 card.action.trigger 回调处理耗时接近 3 秒阈值，同步卡片响应可能被飞书丢弃（已依赖异步 PATCH 兜底）'
            );
          }
          return toLarkCardCallbackResponse(result);
        };
        if (this.options.onCardAction) {
          try {
            const routed = await this.options.onCardAction(event.action?.value, operatorOpenId, this.config ?? config, actionContext);
            if (routed) return finalizeCallback(routed);
          } catch (error) {
            this.log.error({ error, operatorOpenId }, '处理飞书卡片旁路操作失败');
          }
        }
        const result = await coordinator?.handleAction(event.action?.value, operatorOpenId, actionContext);
        return finalizeCallback(result);
      }
    });
    const authMode = resolveLarkAuthMode(config.authMode);
    const domain = this.options.baseUrl?.trim() || config.domain?.trim() || env.LARK_OPEN_API_BASE_URL?.trim();
    const clientAssertionProvider = authMode === 'client_assertion'
      ? (config.clientAssertion
          ? createClientAssertionProvider(config.appId, config.clientAssertion, {
              env,
              onWarning: message => this.log.warn({ appId: config.appId }, message)
            })
          : (() => {
              throw new LarkServiceError('LARK_LISTENER_START_FAILED', 'Missing client assertion configuration for Lark listener', 400);
            })())
      : undefined;
    const wsClientParams: ConstructorParameters<typeof WSClient>[0] = {
      appId: config.appId,
      ...(clientAssertionProvider ? { clientAssertionProvider } : { appSecret: config.appSecret }),
      ...(domain ? { domain } : {}),
      loggerLevel: LoggerLevel.warn,
      ...(this.options.sdkLogger ? { logger: this.options.sdkLogger } : {}),
      autoReconnect: true,
      // 握手超时：避免 TCP 已建立但 WebSocket 升级无响应时，重连循环的 connect() 永远挂起。
      handshakeTimeoutMs: 15_000,
      // 存活检测：超过该时长未收到任何入站帧（含 pong）则主动断开并触发重连，
      // 防止连接半开（TCP 看起来正常但实际已不通）时监听静默失效。
      wsConfig: {
        pingTimeout: 120,
        // 网络长时间不可用时，SDK 默认按固定间隔无限重试（DNS 失败时约每 30s 一条错误，
        // 整夜刷屏）。改为指数退避 + 20 次硬上限；耗尽后由 onError 安排冷却重启。
        reconnectMaxAttempts: larkReconnectMaxAttempts,
        reconnectBaseIntervalMs: larkReconnectBaseIntervalMs,
        reconnectMaxIntervalMs: larkReconnectMaxIntervalMs,
        reconnectMultiplier: larkReconnectMultiplier
      },
      onReady: () => this.log.info({ appId: config.appId }, '飞书消息监听已连接'),
      onReconnecting: () => this.log.warn({ appId: config.appId, attempts: larkReconnectMaxAttempts }, `飞书消息监听正在重连（最多 ${larkReconnectMaxAttempts} 次，指数退避）`),
      onReconnected: () => this.log.info({ appId: config.appId }, '飞书消息监听已恢复'),
      onError: error => {
        this.listening = false;
        this.log.error({ error, appId: config.appId, maxAttempts: larkReconnectMaxAttempts }, `飞书消息监听重连 ${larkReconnectMaxAttempts} 次后仍失败（或遇到不可恢复错误）`);
        this.options.onTerminalFailure?.(config.appId, config);
      }
    };
    const client = this.options.createWSClient
      ? this.options.createWSClient(wsClientParams)
      : new WSClient(wsClientParams);
    try {
      await client.start({ eventDispatcher: dispatcher });
      // 注意：SDK 的 start() 内部是 fire-and-forget 地触发首次连接（未 await reConnect），
      // 返回时连接结果尚未产生，无法在此判定成败。凭据错误 / 网络不可用等失败会在首次连接
      // 尝试完成后经 onError → onTerminalFailure 异步暴露，由 pool 把该 listener 下线并安排
      // 冷却重建。因此这里不做 getConnectionStatus().state === 'failed' 检查（此时恒为非 failed，
      // 检查是死代码），失败处理统一收敛在 onError 回调里。
      this.client = client;
      this.coordinator = coordinator;
      this.credentials = credentials;
      this.config = config;
      this.listening = true;
    } catch (error) {
      client.close();
      coordinator?.stop();
      throw new LarkServiceError('LARK_LISTENER_START_FAILED', `Failed to start Lark listener: ${error instanceof Error ? error.message : String(error)}`, 502);
    }
  }

  coordinatorFor(): LarkMessageCoordinator | undefined {
    return this.coordinator;
  }

  botOpenIdFor(): string | undefined {
    return this.resolvedBotOpenId;
  }

  rebindHandoverSession(change: { fromSessionIds: readonly string[]; toSessionId: string; chatIds?: readonly string[] }): void {
    this.coordinator?.rebindHandoverSession(change);
  }

  stop() {
    this.client?.close();
    this.coordinator?.stop();
    this.client = undefined;
    this.coordinator = undefined;
    this.resolvedBotOpenId = undefined;
    this.credentials = undefined;
    this.config = undefined;
    this.listening = false;
  }
}

export interface LarkListenerPool {
  readonly listening: boolean;
  readonly activeAppIds: string[];
  sync(configs: StoredLarkConfig[]): Promise<void>;
  stop(): void;
  coordinatorFor?(appId: string): LarkMessageCoordinator | undefined;
  botOpenIdFor?(appId: string): string | undefined;
  rebindHandoverSession?(change: { fromSessionIds: readonly string[]; toSessionId: string; chatIds?: readonly string[] }): void;
}

export class LarkLongConnectionListenerPool implements LarkListenerPool {
  private readonly listeners = new Map<string, LarkListener>();
  private readonly configs = new Map<string, StoredLarkConfig>();
  private readonly cooldownTimers = new Map<string, NodeJS.Timeout>();
  /**
   * 同一 appId 正在进行的启动 Promise。start() 是异步的，listener 在 start 成功前还没进 map；
   * 若冷却重建与设置页 sync 并发触发，两者都看不到在途 listener 会各自再建一个，导致同一条飞书
   * 消息被两个 listener 重复处理。这里用 in-flight Promise 去重，保证每个 appId 同时只有一个启动。
   */
  private readonly inflightStarts = new Map<string, Promise<LarkListener>>();

  constructor(private readonly log: ListenerLog, private readonly options: LarkLongConnectionListenerOptions = {}) {}

  get listening() { return this.listeners.size > 0; }
  get activeAppIds() { return [...this.listeners.keys()]; }
  coordinatorFor(appId: string): LarkMessageCoordinator | undefined {
    return this.listeners.get(appId)?.coordinatorFor?.();
  }

  botOpenIdFor(appId: string): string | undefined {
    return this.listeners.get(appId)?.botOpenIdFor?.();
  }

  rebindHandoverSession(change: { fromSessionIds: readonly string[]; toSessionId: string; chatIds?: readonly string[] }): void {
    for (const listener of this.listeners.values()) {
      listener.rebindHandoverSession?.(change);
    }
  }

  async sync(configs: StoredLarkConfig[]) {
    const enabled = new Map(configs.filter(config => config.listening).map(config => [config.appId, config]));
    this.configs.clear();
    for (const [appId, config] of enabled) this.configs.set(appId, config);
    for (const [appId, listener] of this.listeners) {
      if (enabled.has(appId)) continue;
      this.clearCooldown(appId);
      listener.stop();
      this.listeners.delete(appId);
    }
    const failures: unknown[] = [];
    for (const [appId, config] of enabled) {
      try {
        await this.ensureListener(appId, config);
      } catch (error) {
        failures.push(error);
        // 启动即失败（凭据错误 / 网络不可用）：不保留死 listener，安排冷却重建自愈。
        this.teardownListener(appId);
        this.scheduleCooldownRebuild(appId);
      }
    }
    if (failures.length) throw failures[0];
  }

  /** 下线并移除一个 listener（含 SDK 定时器/协调节点的资源释放）。 */
  private teardownListener(appId: string) {
    const listener = this.listeners.get(appId);
    if (listener) { listener.stop(); this.listeners.delete(appId); }
  }

  /**
   * 为指定 app 建立（或复用）监听器；失败由调用方处理。并发调用按 appId 复用同一个
   * in-flight Promise，避免重复创建。
   */
  private ensureListener(appId: string, config: StoredLarkConfig): Promise<LarkListener> {
    const existing = this.listeners.get(appId);
    if (existing?.listening) {
      // 已存活：start() 内部会刷新 config 并触发卡片对账，不需要新建连接。
      this.clearCooldown(appId);
      return existing.start(config).then(() => existing);
    }
    const inflight = this.inflightStarts.get(appId);
    if (inflight) return inflight;

    const started = (async (): Promise<LarkListener> => {
      const listener = (this.options.createListener ?? ((l, o) => new LarkLongConnectionListener(l, o)))(this.log, {
        ...this.options,
        // 后台重连耗尽后回调：先 stop 释放 SDK/coordinator 定时器资源，再下线并进入冷却重建，
        // 避免长断网时每轮（20 次退避 + 冷却）泄漏一份 client/eventDispatcher 闭包。
        onTerminalFailure: failedAppId => {
          const failed = this.listeners.get(failedAppId);
          failed?.stop();
          this.listeners.delete(failedAppId);
          this.scheduleCooldownRebuild(failedAppId);
        }
      });
      await listener.start(config);
      this.listeners.set(appId, listener);
      this.clearCooldown(appId);
      return listener;
    })();

    this.inflightStarts.set(appId, started);
    started.finally(() => {
      if (this.inflightStarts.get(appId) === started) this.inflightStarts.delete(appId);
    }).catch(() => { /* 失败由调用方处理，这里仅保证 in-flight 被清理 */ });
    return started;
  }

  private clearCooldown(appId: string) {
    const timer = this.cooldownTimers.get(appId);
    if (timer) { clearTimeout(timer); this.cooldownTimers.delete(appId); }
  }

  /**
   * 冷却后重建监听。每轮仍是「最多 20 次指数退避重试 + 冷却」，不会退化成高频无限重试；
   * 重建持续失败时按冷却周期一直重试（网络恢复 / 配置修正后即可自愈），
   * 期间若用户关闭监听或删除配置，sync() 会清掉定时器。
   */
  private scheduleCooldownRebuild(appId: string) {
    const cooldownMs = this.options.reconnectCooldownMs ?? larkReconnectCooldownMs;
    if (this.cooldownTimers.has(appId) || !this.configs.has(appId)) return;
    this.log.warn({ appId, cooldownSeconds: Math.round(cooldownMs / 1000) }, '飞书消息监听已离线，等待冷却后自动重建');
    const timer = setTimeout(() => {
      this.cooldownTimers.delete(appId);
      const latest = this.configs.get(appId);
      if (!latest) return;
      void this.ensureListener(appId, latest).catch(error => {
        this.log.error({ error, appId }, '飞书消息监听冷却重建失败，将再次冷却后重试');
        this.scheduleCooldownRebuild(appId);
      });
    }, cooldownMs);
    timer.unref();
    this.cooldownTimers.set(appId, timer);
  }

  stop() {
    for (const timer of this.cooldownTimers.values()) clearTimeout(timer);
    this.cooldownTimers.clear();
    this.inflightStarts.clear();
    this.configs.clear();
    for (const listener of this.listeners.values()) listener.stop();
    this.listeners.clear();
  }
}
