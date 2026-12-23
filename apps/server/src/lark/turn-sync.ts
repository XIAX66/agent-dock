import {
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  ASSISTANT_ANSWER_ORIGIN,
  ASSISTANT_REPLY_ORIGIN,
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  defaultOutputPluginRegistry,
  isAssistantReplyOrigin,
  OUTPUT_PLUGIN_INTERACTION_ORIGIN_PREFIX,
  parseAssistantReplyOrigin,
  pickFinalAssistantText,
  resolveOutputPluginEnabled,
  stripRecoveryVisiblePrefix,
  TASK_RECOVERY_ORIGIN,
  tShared,
  type AgentEvent,
  type ChannelMappingRepository,
  type ChannelReplyContext,
  type ConfigRepository,
  type Locale,
  type OutputPluginRegistry,
  type RuntimeTurnEvent,
  type RuntimeTurnStartedEvent,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { getActiveServerLocale } from '../locale-service.js';
import { taskDisplayTitle, type AssistantTask } from '../assistant/types.js';
import { collectLarkSecrets, redactLarkCredentials } from './auth.js';
import {
  defaultLarkTraceLimit,
  normalizeLarkTurnSyncConfig,
  readLarkConfig,
  readLarkConfigs,
  type LarkTurnSyncConfig,
  type LarkTurnSyncConfigInput,
  type StoredLarkConfig
} from './config.js';
import {
  createLarkSessionBindingLookup,
  parseLarkSessionSourceBinding,
  type LarkSessionBindingKind
} from './handover-binding.js';
import { larkChatProjectChannel } from './project-binding.js';
import type { HandoverCatLike } from './kitten-handover.js';
import {
  eventsForRuntimeTask,
  isTaskInterruptedByDaemonRestart,
  isLarkCardContentRejected,
  isLarkMessageRateLimit,
  isLarkMessageUnupdatable,
  larkRateLimitBackoffMs,
  patchRejectedCardDelta,
  renderLarkCardElements
} from './listener.js';
import {
  boundLarkCardElements,
  LarkServiceError,
  resolveRunningTasksSafely,
  type LarkCardInput,
  type LarkCardService,
  type LarkCardSourceBadge,
  type LarkCardSourceBadgeColor,
  type LarkMessageResult,
  type LarkRunningTask,
  type LarkRunningTasksProvider
} from './service.js';
import {
  defaultLarkOutputPluginAdapterRegistry,
  dispatchLarkOutputPluginCard,
  type LarkOutputPluginAdapterRegistry
} from './output-plugins/index.js';
import { readAskUserQuestionConfig } from '../ask-user-question.js';
import { readOutputPluginsGlobalConfig, type OutputPluginService } from '../output-plugins/service.js';
import { normalizeLarkMentionOpenId, resolveLarkMentionOpenId, shouldMentionLarkCard } from './mention.js';
import { isFinalGroupSend, larkSyncCardChannel, matchesGroupSendScope, type LarkGroupSendScope, type LarkTurnTracker } from './turn-tracker.js';

export { larkSyncCardChannel };

export type LarkSyncTurnCategory = 'supervision' | 'web' | 'schedule' | 'maintenance';

export interface ClassifiedTurnSource {
  category: LarkSyncTurnCategory;
  /** 飞书卡片/文本顶部展示的轻巧来源徽标，如「🐾 小猫督办」「💻 网页同步」「⏰ 定时任务」「🕊️ 飞书表情」 */
  badge: string;
  /** 不含 emoji 的来源简称 */
  label: string;
  /** 飞书卡片 <text_tag color='...'> 颜色 */
  tagColor: LarkCardSourceBadgeColor;
  /** 细分子类型（如验收督办 / 计划待确认 / 异常预警 / 看板联动） */
  detailLabel?: string;
}

function sourceBadgeOf(source: ClassifiedTurnSource): LarkCardSourceBadge {
  return {
    label: source.badge,
    color: source.tagColor
  };
}

const SUPERVISION_PREFIX_RE = /^(?:📋\s*督办|⏸\s*用户已停止)/;
const SUPERVISION_SENT_MARKER = '以下是 daemon 汇总的督办信号';
const SCHEDULE_PROMPT_RE = /^\[AgentDock 定时任务\s+([^\]]+)\]/;

/** 全仓所有已知的轮次 origin 枚举（供单测穷举守卫校验，确保无未映射遗漏）。 */
export const KNOWN_TURN_ORIGINS = [
  'handoff',
  'maintenance',
  'injected',
  ASSISTANT_REPLY_ORIGIN,
  ASSISTANT_ANSWER_ORIGIN,
  'schedule',
  TASK_RECOVERY_ORIGIN,
  'board-mention',
  'emoji',
  'lark',
  'feishu',
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  `${OUTPUT_PLUGIN_INTERACTION_ORIGIN_PREFIX}custom:demo`,
  'cli',
  'api',
  'webhook',
  'sources-router',
  'system',
  'web'
] as const;

function isOutputPluginInteractionOrigin(origin: string): boolean {
  return origin === ASK_USER_QUESTION_ANSWER_ORIGIN
    || origin === CONFIRM_ACTION_INTERACTION_ORIGIN
    || origin.startsWith(OUTPUT_PLUGIN_INTERACTION_ORIGIN_PREFIX);
}

function parseInteractionPayloadSource(
  origin: string,
  prompt: string
): { source?: 'web' | 'lark' | 'assistant'; responderName?: string } {
  if (!prompt) return {};
  const parsed = defaultOutputPluginRegistry.parseInteractionEvent(origin, prompt);
  const candidate = (parsed?.payload && typeof parsed.payload === 'object'
    ? parsed.payload
    : (() => {
        try {
          const raw = JSON.parse(prompt);
          return raw && typeof raw === 'object' ? raw : undefined;
        } catch {
          return undefined;
        }
      })()) as Record<string, unknown> | undefined;
  if (!candidate) return {};
  const source = candidate.source === 'lark' || candidate.source === 'web' || candidate.source === 'assistant'
    ? candidate.source
    : undefined;
  const responderName = typeof candidate.responderName === 'string' && candidate.responderName.trim()
    ? candidate.responderName.trim()
    : typeof candidate.answeredBy === 'string' && candidate.answeredBy.trim()
      ? candidate.answeredBy.trim()
      : undefined;
  return { ...(source ? { source } : {}), ...(responderName ? { responderName } : {}) };
}

/**
 * 归类一条轮次的来源，返回用于细粒度过滤的分类与卡片/文本徽标。
 * 覆盖全部已知 origin（整理/交接/系统、督办/小猫回复/小猫代答、定时任务、断点续跑、看板、飞书表情/飞书直发、
 * 交互卡片响应、CLI、API、Webhook、网页同步）并对未来新增未知 origin 提供优雅兜底（绝不产出无 Tag 裸卡）。
 */
export function classifyTurnSource(input: {
  taskOrigin?: string | null;
  prompt?: string | null;
  sentPrompt?: string | null;
  locale?: Locale;
}): ClassifiedTurnSource {
  const locale = input.locale ?? getActiveServerLocale();
  const origin = (input.taskOrigin ?? '').trim();
  const prompt = (input.prompt ?? '').trim();
  const sentPrompt = (input.sentPrompt ?? '').trim();

  if (origin === 'handoff') {
    return {
      category: 'maintenance',
      badge: tShared(locale, 'lark.sync.badge.handoff'),
      label: tShared(locale, 'lark.sync.label.handoff'),
      tagColor: 'neutral'
    };
  }
  if (origin === 'maintenance') {
    return {
      category: 'maintenance',
      badge: tShared(locale, 'lark.sync.badge.maintenance'),
      label: tShared(locale, 'lark.sync.label.maintenance'),
      tagColor: 'neutral'
    };
  }
  if (origin === 'system') {
    return {
      category: 'maintenance',
      badge: tShared(locale, 'lark.sync.badge.system'),
      label: tShared(locale, 'lark.sync.label.system'),
      tagColor: 'neutral'
    };
  }

  if (isAssistantReplyOrigin(origin)) {
    const meta = parseAssistantReplyOrigin(origin);
    const isAnswer = meta?.kind === 'answer';
    const name = meta?.responderName?.trim();
    const badge = isAnswer
      ? (name ? tShared(locale, 'lark.sync.badge.assistantAnswerNamed', { name }) : tShared(locale, 'lark.sync.badge.assistantAnswer'))
      : (name ? tShared(locale, 'lark.sync.badge.assistantReplyNamed', { name }) : tShared(locale, 'lark.sync.badge.assistantReply'));
    const label = tShared(locale, isAnswer ? 'lark.sync.label.assistantAnswer' : 'lark.sync.label.assistantReply');
    return {
      category: 'supervision',
      badge,
      label,
      tagColor: 'purple'
    };
  }

  if (
    origin === 'injected'
    || SUPERVISION_PREFIX_RE.test(prompt)
    || sentPrompt.includes(SUPERVISION_SENT_MARKER)
  ) {
    const combined = `${prompt}\n${sentPrompt}`;
    let detailLabel: string | undefined;
    if (/\[(?:failed|interrupted)\]|侧边会话(?:失败|超时)|卡死|停滞/.test(combined)) {
      detailLabel = tShared(locale, 'lark.sync.detail.alert');
    } else if (/\[user_stopped\]|用户主动停止|用户已停止/.test(combined)) {
      detailLabel = tShared(locale, 'lark.sync.detail.paused');
    } else if (/\[plan\]|计划待确认|待确认计划/.test(combined)) {
      detailLabel = tShared(locale, 'lark.sync.detail.planPending');
    } else if (/\[needs_you\]|等权限确认|需要你拍板/.test(combined)) {
      detailLabel = tShared(locale, 'lark.sync.detail.needsYou');
    } else if (/\[review\]|等待验收|验收/.test(combined)) {
      detailLabel = tShared(locale, 'lark.sync.detail.review');
    }
    return {
      category: 'supervision',
      badge: tShared(locale, 'lark.sync.badge.supervision'),
      label: tShared(locale, 'lark.sync.label.supervision'),
      tagColor: 'purple',
      ...(detailLabel ? { detailLabel } : {})
    };
  }

  if (origin === 'schedule' || SCHEDULE_PROMPT_RE.test(prompt)) {
    return {
      category: 'schedule',
      badge: tShared(locale, 'lark.sync.badge.schedule'),
      label: tShared(locale, 'lark.sync.label.schedule'),
      tagColor: 'orange'
    };
  }

  if (origin === TASK_RECOVERY_ORIGIN) {
    return {
      category: 'web',
      badge: tShared(locale, 'lark.sync.badge.recovery'),
      label: tShared(locale, 'lark.sync.label.recovery'),
      tagColor: 'wathet',
      detailLabel: tShared(locale, 'lark.sync.label.recovery')
    };
  }

  if (origin === 'board-mention') {
    return {
      category: 'web',
      badge: tShared(locale, 'lark.sync.badge.board'),
      label: tShared(locale, 'lark.sync.label.web'),
      tagColor: 'blue',
      detailLabel: tShared(locale, 'lark.sync.detail.board')
    };
  }

  if (origin === 'emoji') {
    return {
      category: 'web',
      badge: tShared(locale, 'lark.sync.badge.emoji'),
      label: tShared(locale, 'lark.sync.label.emoji'),
      tagColor: 'turquoise'
    };
  }

  if (origin === 'lark' || origin === 'feishu') {
    return {
      category: 'web',
      badge: tShared(locale, 'lark.sync.badge.lark'),
      label: tShared(locale, 'lark.sync.label.lark'),
      tagColor: 'turquoise'
    };
  }

  if (isOutputPluginInteractionOrigin(origin)) {
    const interaction = parseInteractionPayloadSource(origin, prompt);
    if (interaction.source === 'assistant') {
      const name = interaction.responderName;
      return {
        category: 'supervision',
        badge: name
          ? tShared(locale, 'lark.sync.badge.assistantAnswerNamed', { name })
          : tShared(locale, 'lark.sync.badge.assistantAnswer'),
        label: tShared(locale, 'lark.sync.label.assistantAnswer'),
        tagColor: 'purple'
      };
    }
    if (interaction.source === 'lark') {
      return {
        category: 'web',
        badge: tShared(locale, 'lark.sync.badge.larkCardReply'),
        label: tShared(locale, 'lark.sync.label.lark'),
        tagColor: 'turquoise'
      };
    }
    return {
      category: 'web',
      badge: tShared(locale, 'lark.sync.badge.webCardReply'),
      label: tShared(locale, 'lark.sync.label.web'),
      tagColor: 'blue'
    };
  }

  if (origin === 'cli') {
    return {
      category: 'web',
      badge: tShared(locale, 'lark.sync.badge.cli'),
      label: tShared(locale, 'lark.sync.label.cli'),
      tagColor: 'indigo'
    };
  }

  if (origin === 'api') {
    return {
      category: 'web',
      badge: tShared(locale, 'lark.sync.badge.api'),
      label: tShared(locale, 'lark.sync.label.api'),
      tagColor: 'indigo'
    };
  }

  if (origin === 'webhook' || origin === 'sources-router') {
    return {
      category: 'web',
      badge: tShared(locale, 'lark.sync.badge.webhook'),
      label: tShared(locale, 'lark.sync.label.webhook'),
      tagColor: 'violet'
    };
  }

  if (!origin || origin === 'web') {
    return {
      category: 'web',
      badge: tShared(locale, 'lark.sync.badge.web'),
      label: tShared(locale, 'lark.sync.label.web'),
      tagColor: 'blue'
    };
  }

  return {
    category: 'web',
    badge: tShared(locale, 'lark.sync.badge.other'),
    label: tShared(locale, 'lark.sync.label.other'),
    tagColor: 'neutral',
    detailLabel: origin
  };
}

export function isTurnCategoryEnabled(config: LarkTurnSyncConfig, category: LarkSyncTurnCategory, taskOrigin?: string | null): boolean {
  if (!config.enabled) return false;
  // 断点续跑轮次属于被动中断的延续：只要总同步开关开启，始终同步回原绑定飞书群/私聊，不受 web 子开关误挡。
  if (taskOrigin === TASK_RECOVERY_ORIGIN) return true;
  return config.sources[category] === true;
}

const SILENT_SENTINEL_TOKENS = new Set([
  'heartbeat_ok',
  'no_op',
  'noop',
  'silent',
  'skip',
  'none',
  'nothing_to_report',
  'ok'
]);

const SILENT_NOOP_SENTENCE_RE = /^(?:(?:本次|当前|暂|目前)?(?:无|没有)(?:新消息|新动态|新变化|变化|异常|更新|待办|事项|内容|需要处理的(?:事项|问题|任务)?)|一切正常|状态正常|无需(?:处理|操作|汇报|回复|行动)|静默跳过|无动作|跳过本次|no\s+(?:updates?|changes?|new\s+messages?|action\s+(?:needed|required))|nothing\s+(?:new|to\s+report)|all\s+clear)[。！!.~\s]*$/i;

/**
 * 判定定时任务轮次的最终输出是否为「静默 / 无动作」结果。
 * 保守判定：失败/中断永远不过滤；只有完全匹配哨兵标记或纯无动作短句时才过滤。
 */
export function isSilentScheduledOutput(
  finalText: string | undefined,
  state: 'completed' | 'failed' | 'interrupted'
): boolean {
  if (state !== 'completed') return false;
  const trimmed = (finalText ?? '').trim();
  if (!trimmed) return true;
  const normalizedToken = trimmed.replace(/^[`"'*_\[\]（）()【】\s]+|[`"'*_\[\]（）()【】.。!！~\s]+$/g, '').toLowerCase();
  if (SILENT_SENTINEL_TOKENS.has(normalizedToken)) return true;
  if (trimmed.length <= 100 && SILENT_NOOP_SENTENCE_RE.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * 防御性凭据脱敏：避免 Agent 误打印的内部 token、Bearer 凭证或机器人 App Secret 泄露到飞书群。
 */
export function redactSensitiveContent(text: string, extraSecrets: readonly (string | undefined)[] = []): string {
  if (!text) return text;
  let result = text;
  for (const secret of extraSecrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      result = result.replaceAll(trimmed, '[REDACTED]');
    }
  }
  result = result
    .replace(/(agentdock_group_tools_token\s*[=:]\s*['"]?)([^\s'",}\]]+)/gi, '$1[REDACTED]')
    .replace(/(Authorization\s*:\s*Bearer\s+)([^\s'",}\]]+)/gi, '$1[REDACTED]')
    .replace(/(app_secret\s*[=:"']+\s*)([^\s'",}\]]+)/gi, '$1[REDACTED]')
    .replace(/\bv1\.[A-Za-z0-9_-]{32,}\b/g, '[REDACTED]');
  return redactLarkCredentials(result);
}

function sanitizeEventForSync(event: AgentEvent, secrets: readonly (string | undefined)[]): AgentEvent {
  if (!event.data || typeof event.data !== 'object') return event;
  const data = event.data as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...data };
  for (const key of ['text', 'message', 'output', 'title'] as const) {
    if (typeof data[key] === 'string') {
      const sanitized = redactSensitiveContent(data[key] as string, secrets);
      if (sanitized !== data[key]) {
        next[key] = sanitized;
        changed = true;
      }
    }
  }
  if (typeof data.input === 'string') {
    const sanitized = redactSensitiveContent(data.input, secrets);
    if (sanitized !== data.input) {
      next.input = sanitized;
      changed = true;
    }
  }
  return changed ? { ...event, data: next } : event;
}

/** 提炼绑定群同步卡片/文本顶部的简洁任务摘要（绝不暴露原始结构化 JSON 或系统提示词）。 */
export function formatSyncedTaskName(
  prompt: string | undefined,
  source: ClassifiedTurnSource,
  pluginRegistry: OutputPluginRegistry = defaultOutputPluginRegistry,
  taskOrigin?: string | null,
  secrets: readonly (string | undefined)[] = [],
  locale: Locale = getActiveServerLocale()
): string {
  const raw = (prompt ?? '').trim();
  if (taskOrigin) {
    const parsedInteraction = pluginRegistry.parseInteractionEvent(taskOrigin, raw);
    if (parsedInteraction) {
      const summary = parsedInteraction.plugin.summarizeInteraction?.(parsedInteraction.payload)
        ?? tShared(locale, 'lark.plugin.respondedSummary', { name: parsedInteraction.plugin.name });
      return redactSensitiveContent(summary.replace(/\s+/g, ' ').trim(), secrets).slice(0, 80);
    }
  }
  if (source.category === 'schedule') {
    const matched = SCHEDULE_PROMPT_RE.exec(raw);
    if (matched?.[1]) {
      const parts = matched[1].split('·').map(item => item.trim()).filter(Boolean);
      const header = parts.length > 1 ? parts.slice(1).join(' · ') : matched[1].trim();
      return redactSensitiveContent(header, secrets).slice(0, 80);
    }
  }
  let compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return source.detailLabel ?? source.label;
  if (taskOrigin === TASK_RECOVERY_ORIGIN) {
    const cleaned = stripRecoveryVisiblePrefix(compact);
    return redactSensitiveContent(cleaned || tShared(locale, 'lark.sync.taskName.recoveryFallback'), secrets).slice(0, 80);
  }
  if (source.category === 'supervision' && source.detailLabel) {
    const cleaned = compact.replace(/^📋\s*督办\s*·\s*/, '').trim();
    if (cleaned && !cleaned.includes(source.detailLabel)) {
      compact = `${source.detailLabel} · ${cleaned}`;
    } else if (cleaned) {
      compact = cleaned;
    }
  } else if (source.category === 'web' && !taskOrigin) {
    compact = tShared(locale, 'lark.sync.taskName.webAsk', { text: compact });
  }
  return redactSensitiveContent(compact, secrets).slice(0, 80);
}

type SyncLog = {
  info(details: unknown, message?: string): void;
  warn(details: unknown, message?: string): void;
  error(details: unknown, message?: string): void;
};

export interface LarkTurnSyncRuntime {
  getSession(id: string): Promise<Session | undefined>;
  getTasks?(id: string): Promise<TaskRecord[]>;
  getRecentEvents?(id: string, limit: number): Promise<AgentEvent[]>;
  getEvents?(id: string, afterSequence?: number): Promise<AgentEvent[]>;
  subscribe(sessionId: string, listener: (event: AgentEvent) => void): () => void;
  onTurnStart?(listener: (event: RuntimeTurnStartedEvent) => void): () => void;
  onTurnEvent(listener: (event: RuntimeTurnEvent) => void): () => void;
}

export type LarkTurnSyncCardPort = Pick<LarkCardService, 'send' | 'update' | 'sendText'>
  & Partial<Pick<LarkCardService, 'reply' | 'replyText' | 'sendInteractiveCard' | 'replyInteractiveCard' | 'listChatMessages' | 'listChatMembers' | 'getMessage'>>;

export interface LarkTurnSyncServiceOptions {
  runtime: LarkTurnSyncRuntime;
  configRepository: ConfigRepository;
  cardMappings: ChannelMappingRepository;
  turnTracker: LarkTurnTracker;
  resolveService: (appId: string) => Promise<LarkTurnSyncCardPort>;
  log: SyncLog;
  getLineage?: () => HandoverCatLike[];
  /** 主会话在途进行中任务提供者：每次推卡/刷新时程序性附加（普通会话返回空数组，异常静默降级）。 */
  resolveRunningTasks?: LarkRunningTasksProvider;
  /** 可选助理编排服务只读句柄：用于 SuperAgent 异步督办 `final_only` 判定、非主会话督办徽标与 `verbose` 子会话回推。 */
  assistant?: {
    readonly mainSessionId?: string;
    findTaskBySession(sessionId: string): AssistantTask | undefined;
    listTasks(): AssistantTask[];
  };
  outputPlugins?: OutputPluginService;
  larkPluginAdapters?: LarkOutputPluginAdapterRegistry;
  nowMs?: () => number;
  /** 停机收口在途流式卡片的超时上限（毫秒），防止飞书网络慢拖垮 daemon 退出。 */
  shutdownFinalizeTimeoutMs?: number;
  /** 启动后对账遗留流式卡片的重试轮询间隔（毫秒）。 */
  reconcileIntervalMs?: number;
}

type PersistedLarkSyncCardState = 'running' | 'completed' | 'failed' | 'interrupted';

export interface ParsedLarkThreadScope {
  threadId?: string;
  replyMessageId?: string;
  invalidThreadScope?: string;
}

function isValidLarkReplyMessageId(value: string | undefined | null): value is string {
  const trimmed = value?.trim();
  return Boolean(trimmed && trimmed.startsWith('om_'));
}

function isValidLarkThreadId(value: string | undefined | null): value is string {
  const trimmed = value?.trim();
  return Boolean(trimmed && trimmed.startsWith('omt_'));
}

/**
 * 解析飞书群聊会话 `scope` 中的话题路由信息：
 * - `thread:<omt_*>` -> 保留真实话题 ID（投递时通过 `listChatMessages` 解析真实 `om_*` 锚点并 `reply_in_thread: true`）；
 * - `regex-thread:<om_*>` -> 保留正则触发消息 `om_*` 作为 reply 锚点并 `reply_in_thread: true`；
 * - `main-thread:<om_*>` -> 保留主对话流 @ 自动建话题触发消息 `om_*` 作为 reply 锚点并 `reply_in_thread: true`（Issue #165）；
 * - 无范围普通群（空、`chat`、`user:*`、`message:*`）返回空对象，维持群主线程投递。
 */
export function parseLarkThreadScope(scope?: string | null): ParsedLarkThreadScope {
  const trimmed = scope?.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('thread:')) {
    const threadId = trimmed.slice('thread:'.length).trim();
    return isValidLarkThreadId(threadId)
      ? { threadId }
      : { invalidThreadScope: trimmed };
  }
  if (trimmed.startsWith('regex-thread:')) {
    const replyMessageId = trimmed.slice('regex-thread:'.length).trim();
    return isValidLarkReplyMessageId(replyMessageId)
      ? { replyMessageId }
      : { invalidThreadScope: trimmed };
  }
  if (trimmed.startsWith('main-thread:')) {
    const replyMessageId = trimmed.slice('main-thread:'.length).trim();
    return isValidLarkReplyMessageId(replyMessageId)
      ? { replyMessageId }
      : { invalidThreadScope: trimmed };
  }
  return {};
}

interface SyncDeliveryTarget {
  appId: string;
  chatId: string;
  receiveIdType: 'chat_id' | 'open_id';
  chatType: 'group' | 'p2p';
  threadId?: string;
  replyMessageId?: string;
  invalidThreadScope?: string;
}

function isThreadScopedTarget(
  target: Pick<SyncDeliveryTarget, 'threadId' | 'replyMessageId' | 'invalidThreadScope'>
): boolean {
  return Boolean(target.threadId || target.replyMessageId || target.invalidThreadScope);
}

interface PersistedLarkSyncCard {
  app_id: string;
  chat_id: string;
  receive_id_type: 'chat_id' | 'open_id';
  chat_type: 'group' | 'p2p';
  thread_id?: string;
  reply_message_id?: string;
  card_message_id: string;
  task_id: string;
  session_id: string;
  task_name: string;
  source_badge?: LarkCardSourceBadge;
  mention_open_id?: string;
  state: PersistedLarkSyncCardState;
  started_at: number;
  last_successful_elements?: Record<string, unknown>[];
  reconcile_attempts?: number;
}

const SYNC_CARD_TERMINAL_STATES = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
const MAX_SYNC_RECONCILE_ATTEMPTS = 20;
const DEFAULT_SHUTDOWN_FINALIZE_TIMEOUT_MS = 2_500;
const DEFAULT_SYNC_RECONCILE_INTERVAL_MS = 5_000;

function parsePersistedSyncCard(raw?: string | null): PersistedLarkSyncCard | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedLarkSyncCard>;
    if (
      !parsed.app_id
      || !parsed.chat_id
      || !parsed.card_message_id
      || !parsed.task_id
      || !parsed.session_id
      || !parsed.state
      || !Number.isFinite(parsed.started_at)
    ) {
      return undefined;
    }
    const { thread_id: rawThreadId, reply_message_id: rawReplyMessageId, mention_open_id: rawMentionOpenId, ...rest } = parsed;
    const threadId = isValidLarkThreadId(rawThreadId) ? rawThreadId.trim() : undefined;
    const replyMessageId = isValidLarkReplyMessageId(rawReplyMessageId) ? rawReplyMessageId.trim() : undefined;
    const mentionOpenId = normalizeLarkMentionOpenId(rawMentionOpenId);
    return {
      ...rest,
      receive_id_type: parsed.receive_id_type === 'open_id' ? 'open_id' : 'chat_id',
      chat_type: parsed.chat_type === 'p2p' ? 'p2p' : 'group',
      ...(threadId ? { thread_id: threadId } : {}),
      ...(replyMessageId ? { reply_message_id: replyMessageId } : {}),
      ...(mentionOpenId ? { mention_open_id: mentionOpenId } : {}),
      task_name: typeof parsed.task_name === 'string' && parsed.task_name.trim() ? parsed.task_name : 'AgentDock'
    } as PersistedLarkSyncCard;
  } catch {
    return undefined;
  }
}

/**
 * 解析持久化流式同步卡片的重试/替换路由：
 * - 若记录中已持久化 `thread_id` 或 `reply_message_id`，严格优先使用已持久化路由（不受后续会话 source 变更影响）；
 * - 若为缺少路由字段的旧记录，则仅在会话当前 source 绑定指向同一机器人与同一群聊时推断话题范围。
 */
function resolvePersistedCardRouting(
  persisted: PersistedLarkSyncCard,
  session: Pick<Session, 'source' | 'sourceId'> | undefined
): SyncDeliveryTarget {
  if (persisted.thread_id || persisted.reply_message_id) {
    return {
      appId: persisted.app_id,
      chatId: persisted.chat_id,
      receiveIdType: persisted.receive_id_type,
      chatType: persisted.chat_type,
      ...(persisted.thread_id ? { threadId: persisted.thread_id } : {}),
      ...(persisted.reply_message_id ? { replyMessageId: persisted.reply_message_id } : {})
    };
  }
  const parsed = parseLarkSessionSourceBinding(session?.source, session?.sourceId);
  const inferredScope = parsed
    && parsed.appId === persisted.app_id
    && parsed.chatId === persisted.chat_id
    && parsed.chatType === 'group'
    && persisted.chat_type === 'group'
    ? parseLarkThreadScope(parsed.scope)
    : undefined;
  return {
    appId: persisted.app_id,
    chatId: persisted.chat_id,
    receiveIdType: persisted.receive_id_type,
    chatType: persisted.chat_type,
    ...(inferredScope?.threadId ? { threadId: inferredScope.threadId } : {}),
    ...(inferredScope?.replyMessageId ? { replyMessageId: inferredScope.replyMessageId } : {}),
    ...(inferredScope?.invalidThreadScope ? { invalidThreadScope: inferredScope.invalidThreadScope } : {})
  };
}

export type LarkTurnSyncOutcome =
  | { action: 'synced_card'; messageId: string; category: LarkSyncTurnCategory; chatId: string; appId: string; chatType?: 'group' | 'p2p'; bindingKind?: LarkSessionBindingKind; threadId?: string }
  | { action: 'synced_text'; messageId: string; category: LarkSyncTurnCategory; chatId: string; appId: string; chatType?: 'group' | 'p2p'; bindingKind?: LarkSessionBindingKind; threadId?: string }
  | { action: 'finalized_deduped_card'; messageId: string; category: LarkSyncTurnCategory; chatId: string; appId: string; chatType?: 'group' | 'p2p'; bindingKind?: LarkSessionBindingKind; threadId?: string }
  | { action: 'skipped'; reason: string };

interface ResolvedSyncTarget extends SyncDeliveryTarget {
  kind: LarkSessionBindingKind;
  scope?: string;
  ownerOpenId?: string;
  memberOpenIds?: string[];
  turnSyncOverride?: LarkTurnSyncConfigInput;
  /** 持久化在编排任务上的来源渠道回复上下文（用于异步督办多轮回推与子过程可见性策略）。 */
  replyContext?: ChannelReplyContext;
  /** 标记本目标是由 `subtaskVisibility === 'verbose'` 动态派生的侧边子会话同步流。 */
  isVerboseSubtask?: boolean;
  subtaskTitle?: string;
}

type PendingCardUpdate = {
  input: Parameters<LarkTurnSyncCardPort['update']>[0];
  terminal: boolean;
  completed: boolean;
};

interface ActiveSyncedTurn {
  sessionId: string;
  sessionSource?: string;
  sessionSourceId?: string;
  taskId: string;
  target: ResolvedSyncTarget;
  botConfig: StoredLarkConfig;
  syncConfig: LarkTurnSyncConfig;
  source: ClassifiedTurnSource;
  prompt: string;
  taskOrigin?: string;
  taskName: string;
  startedAt: number;
  events: AgentEvent[];
  cardMessageId?: string;
  mentionOpenId?: string;
  mentionResolved?: boolean;
  lastSuccessfulElements?: Record<string, unknown>[];
  sentViaGroupTool: boolean;
  settling: boolean;
  settled: boolean;
  heartbeatTimer?: NodeJS.Timeout;
  /** 正在进行中的首帧建卡 Promise，终态收口必须等待它落定，杜绝并发发出两张卡片。 */
  streamingSendPromise?: Promise<void>;
  updateChain?: Promise<void>;
  pendingUpdate?: PendingCardUpdate;
  cardRateLimitFailures: number;
  cardRateLimitedUntil: number;
  unsubscribeEvents: () => void;
  enabledOutputPluginIds?: Set<string>;
}

const MAX_SYNCED_TERMINAL_TASKS = 5_000;

/**
 * 绑定飞书会话全轮次实时同步服务。
 *
 * 将非飞书入站触发的轮次（系统督办、Web/桌面对话、定时任务、可选整理维护）自动实时同步至
 * 会话绑定的飞书位置（绑定话题的群会话严格回复回原话题，无话题范围的普通群/托管群发至群主线程，私聊发至原私聊）：
 * - 覆盖全部绑定形态：普通托管群、主小猫托管群（含换代交接血缘继承）、飞书话题会话、普通飞书群聊会话、普通飞书私聊会话；
 * - 支持机器人默认策略 + 会话/托管群级覆盖策略；
 * - 复用机器人的 Trace 流式卡片 / 静默文本回复策略、推送间隔与阶段上限；
 * - 自动追踪同轮带 `final` 标记的 `group send` 主动发送并去重；进度消息不影响最终回答同步；
 * - 与纯 XML 交互插件体系（LarkOutputPluginAdapterRegistry）无缝衔接。
 */
export class LarkTurnSyncService {
  private readonly bindingLookup: ReturnType<typeof createLarkSessionBindingLookup>;
  private readonly activeTurns = new Map<string, ActiveSyncedTurn>();
  private readonly settlingTerminalTasks = new Set<string>();
  private readonly syncedTerminalTasks = new Set<string>();
  private readonly sentMilestones = new Set<string>();
  private readonly inflightOperations = new Set<Promise<unknown>>();
  private readonly nowMs: () => number;
  private readonly larkPluginAdapters: LarkOutputPluginAdapterRegistry;
  private unsubscribeStart?: () => void;
  private unsubscribeTurn?: () => void;
  private unsubscribeGroupSend?: () => void;
  private reconcileTimer?: NodeJS.Timeout;
  private reconcileRun?: Promise<number>;
  private stopped = false;

  constructor(private readonly options: LarkTurnSyncServiceOptions) {
    this.bindingLookup = createLarkSessionBindingLookup(
      options.configRepository,
      options.cardMappings,
      sessionId => options.runtime.getSession(sessionId),
      options.getLineage
    );
    this.nowMs = options.nowMs ?? Date.now;
    this.larkPluginAdapters = options.larkPluginAdapters ?? defaultLarkOutputPluginAdapterRegistry;
  }

  private get pluginRegistry(): OutputPluginRegistry {
    return this.options.outputPlugins?.registry ?? defaultOutputPluginRegistry;
  }

  private async runningTasksFor(sessionId?: string, sessionSource?: string): Promise<readonly LarkRunningTask[]> {
    return resolveRunningTasksSafely(
      this.options.resolveRunningTasks,
      sessionId,
      sessionSource ? { sessionSource } : undefined
    );
  }

  start(): void {
    if (this.unsubscribeTurn) return;
    if (typeof this.options.runtime.onTurnEvent !== 'function') return;
    this.stopped = false;
    if (typeof this.options.runtime.onTurnStart === 'function') {
      this.unsubscribeStart = this.options.runtime.onTurnStart(event => {
        this.track(this.handleTurnStart(event).catch(error => {
          this.options.log.warn({ error, sessionId: event.sessionId, taskId: event.taskId }, '飞书绑定群全轮次同步启动跟踪失败');
        }));
      });
    }
    this.unsubscribeTurn = this.options.runtime.onTurnEvent(event => {
      if (event.kind === 'waiting_approval') return;
      this.track(this.handleTurnEvent(event).catch(error => {
        this.options.log.warn({ error, sessionId: event.sessionId, taskId: event.taskId, kind: event.kind }, '飞书绑定群全轮次同步终态转发失败');
      }));
    });
    this.unsubscribeGroupSend = this.options.turnTracker.onGroupSend(record => {
      for (const turn of this.activeTurns.values()) {
        if (
          turn.sessionId === record.sessionId
          && record.timestamp >= turn.startedAt
          && matchesGroupSendScope(record, this.groupSendScopeForTarget(turn.target))
          && isFinalGroupSend(record)
        ) {
          turn.sentViaGroupTool = true;
          if (turn.heartbeatTimer) {
            clearTimeout(turn.heartbeatTimer);
            turn.heartbeatTimer = undefined;
          }
        }
      }
    });
    // 启动后异步对账上次进程退出/重启前遗留的未收口流式同步卡片，避免卡片在飞书中永久僵死在「执行中」。
    this.track(this.reconcile().then(unresolved => {
      if (unresolved > 0) this.scheduleReconcile();
    }).catch(error => {
      this.options.log.warn({ error }, '飞书同步卡片启动对账失败');
    }));
  }

  private scheduleReconcile(): void {
    if (this.stopped || this.reconcileTimer) return;
    const intervalMs = Math.max(50, this.options.reconcileIntervalMs ?? DEFAULT_SYNC_RECONCILE_INTERVAL_MS);
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = undefined;
      if (this.stopped) return;
      this.track(this.reconcile().then(unresolved => {
        if (unresolved > 0) this.scheduleReconcile();
      }).catch(error => {
        this.options.log.warn({ error }, '飞书同步卡片周期对账失败，稍后重试');
        this.scheduleReconcile();
      }));
    }, intervalMs);
    this.reconcileTimer.unref?.();
  }

  private async saveSyncCard(turn: ActiveSyncedTurn, state: PersistedLarkSyncCardState): Promise<void> {
    if (!this.options.cardMappings || !turn.cardMessageId) return;
    const channel = larkSyncCardChannel(turn.target.appId);
    const extra: PersistedLarkSyncCard = {
      app_id: turn.target.appId,
      chat_id: turn.target.chatId,
      receive_id_type: turn.target.receiveIdType,
      chat_type: turn.target.chatType,
      ...(isValidLarkThreadId(turn.target.threadId) ? { thread_id: turn.target.threadId.trim() } : {}),
      ...(isValidLarkReplyMessageId(turn.target.replyMessageId) ? { reply_message_id: turn.target.replyMessageId.trim() } : {}),
      card_message_id: turn.cardMessageId,
      task_id: turn.taskId,
      session_id: turn.sessionId,
      task_name: turn.taskName,
      source_badge: sourceBadgeOf(turn.source),
      ...(turn.mentionOpenId ? { mention_open_id: turn.mentionOpenId } : {}),
      state,
      started_at: turn.startedAt,
      ...(turn.lastSuccessfulElements?.length ? { last_successful_elements: turn.lastSuccessfulElements } : {})
    };
    try {
      await this.options.cardMappings.save({
        id: `${channel}:${turn.taskId}`,
        channel,
        externalId: turn.taskId,
        sessionId: turn.sessionId,
        extra: JSON.stringify(extra),
        createdAt: new Date(turn.startedAt).toISOString()
      });
    } catch (error) {
      this.options.log.warn({ error, sessionId: turn.sessionId, taskId: turn.taskId, messageId: turn.cardMessageId }, '持久化飞书同步卡片状态失败');
    }
  }

  private async finalizeTurnOnShutdown(turn: ActiveSyncedTurn): Promise<void> {
    turn.pendingUpdate = undefined;
    if (turn.streamingSendPromise) {
      await turn.streamingSendPromise.catch(() => undefined);
    }
    if (turn.updateChain) {
      await turn.updateChain.catch(() => undefined);
    }
    if (!turn.cardMessageId) return;
    try {
      const service = await this.options.resolveService(turn.target.appId);
      const secrets = this.secretsFor(turn.botConfig);
      const sanitizedEvents = turn.events.map(event => sanitizeEventForSync(event, secrets));
      const elements = boundLarkCardElements(renderLarkCardElements(sanitizedEvents, turn.botConfig, false, false, {
        interruptedByRestart: true,
        outputPluginRegistry: this.pluginRegistry,
        enabledOutputPluginIds: turn.enabledOutputPluginIds ?? new Set<string>(),
        larkPluginAdapters: this.larkPluginAdapters
      }));
      const elapsedSeconds = Math.max(0, (this.nowMs() - turn.startedAt) / 1_000);
      const shutdownRunningTasks = await this.runningTasksFor(turn.sessionId, turn.sessionSource);
      await service.update({
        messageId: turn.cardMessageId,
        state: 'interrupted',
        readOnly: true,
        sourceBadge: sourceBadgeOf(turn.source),
        ...(turn.mentionOpenId ? { mentionOpenId: turn.mentionOpenId } : {}),
        taskId: turn.taskId,
        taskName: turn.taskName,
        elapsedSeconds,
        sessionId: turn.sessionId,
        ...(turn.botConfig.webBaseUrl ? { webBaseUrl: turn.botConfig.webBaseUrl } : {}),
        ...(shutdownRunningTasks.length ? { runningTasks: shutdownRunningTasks } : {}),
        elements
      });
      turn.lastSuccessfulElements = elements;
      await this.saveSyncCard(turn, 'interrupted');
      this.options.log.info({ sessionId: turn.sessionId, taskId: turn.taskId, messageId: turn.cardMessageId }, 'daemon 停机前已收口在途飞书同步流式卡片');
    } catch (error) {
      this.options.log.warn({ error, sessionId: turn.sessionId, taskId: turn.taskId, messageId: turn.cardMessageId }, 'daemon 停机收口在途飞书同步卡片失败，留待重启后对账补刷');
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    this.unsubscribeStart?.();
    this.unsubscribeStart = undefined;
    this.unsubscribeTurn?.();
    this.unsubscribeTurn = undefined;
    this.unsubscribeGroupSend?.();
    this.unsubscribeGroupSend = undefined;
    const inflightTurns = [...this.activeTurns.values()];
    for (const turn of inflightTurns) {
      this.cleanupTurn(turn);
    }
    this.activeTurns.clear();
    this.settlingTerminalTasks.clear();
    const cardsToFinalize = inflightTurns.filter(turn => Boolean(turn.cardMessageId || turn.streamingSendPromise));
    if (!cardsToFinalize.length) return;
    const timeoutMs = Math.max(50, this.options.shutdownFinalizeTimeoutMs ?? DEFAULT_SHUTDOWN_FINALIZE_TIMEOUT_MS);
    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(cardsToFinalize.map(turn => this.finalizeTurnOnShutdown(turn))),
        new Promise<void>(resolve => {
          timeoutHandle = setTimeout(resolve, timeoutMs);
          timeoutHandle.unref?.();
        })
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  /** 对账上次进程停机/崩溃前遗留的非终态流式同步卡片，原地补刷终态（必要时补发兜底卡）。 */
  reconcile(): Promise<number> {
    if (this.reconcileRun) return this.reconcileRun;
    const run = this.performReconcile().finally(() => {
      if (this.reconcileRun === run) this.reconcileRun = undefined;
    });
    this.reconcileRun = run;
    return run;
  }

  private async performReconcile(): Promise<number> {
    if (this.stopped) return 0;
    if (!this.options.cardMappings || typeof this.options.cardMappings.list !== 'function' || !this.options.runtime.getTasks) {
      return 0;
    }
    const botConfigs = await readLarkConfigs(this.options.configRepository).catch(() => [] as StoredLarkConfig[]);
    let unresolved = 0;
    for (const botConfig of botConfigs) {
      if (this.stopped) break;
      const channel = larkSyncCardChannel(botConfig.appId);
      const mappings = await this.options.cardMappings.list(channel).catch(() => []);
      for (const mapping of mappings) {
        if (this.stopped) break;
        const persisted = parsePersistedSyncCard(mapping.extra);
        if (!persisted || SYNC_CARD_TERMINAL_STATES.has(persisted.state)) continue;
        if (this.activeTurns.has(persisted.task_id)) continue;

        let runtimeTasks: TaskRecord[];
        try {
          runtimeTasks = await this.options.runtime.getTasks(mapping.sessionId);
        } catch (error) {
          unresolved++;
          this.options.log.warn({ error, sessionId: mapping.sessionId, taskId: persisted.task_id }, '读取待对账飞书同步任务失败');
          continue;
        }
        const runtimeTask = runtimeTasks.find(item => item.id === persisted.task_id);
        const session = await this.options.runtime.getSession(mapping.sessionId).catch(() => undefined);
        const sessionBusy = Boolean(session && ['starting', 'thinking', 'running_tool', 'waiting_for_permission'].includes(session.state));
        if (runtimeTask && !SYNC_CARD_TERMINAL_STATES.has(runtimeTask.status)) {
          unresolved++;
          continue;
        }
        if (!runtimeTask && sessionBusy) {
          unresolved++;
          continue;
        }

        const state: 'completed' | 'failed' | 'interrupted' = !runtimeTask
          ? 'interrupted'
          : runtimeTask.status === 'completed'
            ? 'completed'
            : runtimeTask.status === 'failed'
              ? 'failed'
              : 'interrupted';

        const secrets = this.secretsFor(botConfig);
        const recentLimit = Math.max((botConfig.traceLimit ?? defaultLarkTraceLimit) * 30, 500);
        const sessionEvents = await (
          this.options.runtime.getRecentEvents
            ? this.options.runtime.getRecentEvents(mapping.sessionId, recentLimit)
            : this.options.runtime.getEvents
              ? this.options.runtime.getEvents(mapping.sessionId)
              : Promise.resolve([] as AgentEvent[])
        ).catch(() => [] as AgentEvent[]);
        const reloadedEvents = eventsForRuntimeTask(sessionEvents, persisted.task_id);
        let renderEvents = reloadedEvents.map(item => sanitizeEventForSync(item, secrets));
        if (state === 'completed' && !pickFinalAssistantText(renderEvents) && runtimeTask?.finalText?.trim()) {
          renderEvents = [
            ...renderEvents,
            {
              id: `tsync-rec-text-${persisted.task_id}`,
              sessionId: mapping.sessionId,
              sequence: Number.MAX_SAFE_INTEGER - 1,
              type: 'text',
              timestamp: runtimeTask.updatedAt,
              data: { role: 'assistant', text: redactSensitiveContent(runtimeTask.finalText, secrets) }
            }
          ];
        }
        const interruptedByRestart = state === 'interrupted' && (
          !runtimeTask
          || isTaskInterruptedByDaemonRestart(sessionEvents, persisted.task_id, session)
          || (session?.interruptIntent !== 'user'
            && !reloadedEvents.some(ev => ev.type === 'status' && (ev.data as any)?.interruptIntent === 'user'))
        );
        const enabledOutputPluginIds = await this.resolveEnabledOutputPluginIds(mapping.sessionId).catch(() => new Set<string>());
        const currentElements = boundLarkCardElements(renderLarkCardElements(renderEvents, botConfig, state === 'completed', false, {
          ...(interruptedByRestart ? { interruptedByRestart: true } : {}),
          outputPluginRegistry: this.pluginRegistry,
          enabledOutputPluginIds,
          larkPluginAdapters: this.larkPluginAdapters
        }));
        const endMs = runtimeTask?.updatedAt && Number.isFinite(Date.parse(runtimeTask.updatedAt))
          ? Date.parse(runtimeTask.updatedAt)
          : this.nowMs();
        const elapsedSeconds = Math.max(0, (endMs - persisted.started_at) / 1_000);

        let service: LarkTurnSyncCardPort;
        try {
          service = await this.options.resolveService(persisted.app_id);
        } catch (error) {
          unresolved++;
          this.options.log.warn({ error, appId: persisted.app_id, taskId: persisted.task_id }, '解析飞书同步卡片服务失败，稍后重试对账');
          continue;
        }

        let updated = false;
        let lastError: unknown;
        let contentRejected = false;
        let deliveredElements = currentElements;
        const reconcileMentionOpenId = normalizeLarkMentionOpenId(persisted.mention_open_id)
          ?? await resolveLarkMentionOpenId({
            taskId: persisted.task_id,
            sessionId: mapping.sessionId,
            sessionSource: session?.source,
            sessionSourceId: session?.sourceId,
            appId: persisted.app_id,
            chatId: persisted.chat_id,
            receiveIdType: persisted.receive_id_type,
            chatType: persisted.chat_type,
            turnTracker: this.options.turnTracker,
            cardMappings: this.options.cardMappings,
            lineage: this.options.getLineage?.(),
            service
          });
        const reconcileMentionOpt = reconcileMentionOpenId ? { mentionOpenId: reconcileMentionOpenId } : {};
        const reconcileRunningTasks = await this.runningTasksFor(mapping.sessionId, session?.source);
        const reconcileRunningTasksOpt = reconcileRunningTasks.length ? { runningTasks: reconcileRunningTasks } : {};
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await service.update({
              messageId: persisted.card_message_id,
              state,
              readOnly: true,
              ...(persisted.source_badge ? { sourceBadge: persisted.source_badge } : {}),
              ...reconcileMentionOpt,
              taskId: persisted.task_id,
              taskName: persisted.task_name,
              elapsedSeconds,
              sessionId: mapping.sessionId,
              ...(botConfig.webBaseUrl ? { webBaseUrl: botConfig.webBaseUrl } : {}),
              ...reconcileRunningTasksOpt,
              elements: currentElements
            });
            updated = true;
            lastError = undefined;
            break;
          } catch (error) {
            lastError = error;
            if (isLarkCardContentRejected(error)) {
              contentRejected = true;
              break;
            }
            if (isLarkMessageUnupdatable(error)) {
              break;
            }
            if (attempt < 3) {
              const delay = isLarkMessageRateLimit(error) ? larkRateLimitBackoffMs(attempt) : attempt * 300;
              await new Promise(resolve => setTimeout(resolve, Math.min(delay, 5_000)));
            }
          }
        }
        if (!updated && contentRejected && Array.isArray(persisted.last_successful_elements) && persisted.last_successful_elements.length) {
          const patched = patchRejectedCardDelta(persisted.last_successful_elements, currentElements);
          try {
            await service.update({
              messageId: persisted.card_message_id,
              state,
              readOnly: true,
              ...(persisted.source_badge ? { sourceBadge: persisted.source_badge } : {}),
              ...reconcileMentionOpt,
              taskId: persisted.task_id,
              taskName: persisted.task_name,
              elapsedSeconds,
              sessionId: mapping.sessionId,
              ...(botConfig.webBaseUrl ? { webBaseUrl: botConfig.webBaseUrl } : {}),
              ...reconcileRunningTasksOpt,
              elements: patched
            });
            updated = true;
            deliveredElements = patched;
            lastError = undefined;
          } catch (error) {
            lastError = error;
          }
        }

        let cardMessageId = persisted.card_message_id;
        const reconcileTarget = resolvePersistedCardRouting(persisted, session);
        if (!updated) {
          if (!isLarkMessageUnupdatable(lastError)) {
            const attempts = (persisted.reconcile_attempts ?? 0) + 1;
            if (attempts < MAX_SYNC_RECONCILE_ATTEMPTS) {
              await this.options.cardMappings.save({
                ...mapping,
                extra: JSON.stringify({ ...persisted, reconcile_attempts: attempts })
              }).catch(() => undefined);
              this.options.log.warn({ error: lastError, messageId: persisted.card_message_id, attempts }, '飞书同步卡片暂时更新失败，保留原卡等待下次对账');
              unresolved++;
              continue;
            }
          }
          try {
            const replacementElements = contentRejected
              ? patchRejectedCardDelta(persisted.last_successful_elements, currentElements)
              : boundLarkCardElements(renderLarkCardElements(renderEvents, botConfig, state === 'completed', true, {
                  ...(interruptedByRestart ? { interruptedByRestart: true } : {}),
                  outputPluginRegistry: this.pluginRegistry,
                  enabledOutputPluginIds,
                  larkPluginAdapters: this.larkPluginAdapters
                }));
            const sent = await this.deliverCard({
              service,
              target: reconcileTarget,
              card: {
                state,
                readOnly: true,
                ...(persisted.source_badge ? { sourceBadge: persisted.source_badge } : {}),
                ...reconcileMentionOpt,
                taskId: persisted.task_id,
                taskName: persisted.task_name,
                elapsedSeconds,
                sessionId: mapping.sessionId,
                ...(botConfig.webBaseUrl ? { webBaseUrl: botConfig.webBaseUrl } : {}),
                ...reconcileRunningTasksOpt,
                elements: replacementElements
              },
              idempotencyKey: `tsync_rec_${persisted.card_message_id}_${state}`.slice(0, 50)
            });
            cardMessageId = sent.messageId;
            deliveredElements = replacementElements;
            this.options.turnTracker.markOutboundMessage(sent.messageId);
          } catch (error) {
            this.options.log.error(
              {
                error,
                updateError: lastError,
                messageId: persisted.card_message_id,
                ...(reconcileTarget.threadId ? { threadId: reconcileTarget.threadId } : {}),
                ...(reconcileTarget.replyMessageId ? { replyMessageId: reconcileTarget.replyMessageId } : {})
              },
              '飞书同步卡片重启对账补发终态卡失败'
            );
            unresolved++;
            continue;
          }
        }

        await this.options.cardMappings.save({
          ...mapping,
          extra: JSON.stringify({
            ...persisted,
            ...(reconcileMentionOpenId ? { mention_open_id: reconcileMentionOpenId } : {}),
            ...(isValidLarkThreadId(reconcileTarget.threadId) ? { thread_id: reconcileTarget.threadId.trim() } : {}),
            ...(isValidLarkReplyMessageId(reconcileTarget.replyMessageId) ? { reply_message_id: reconcileTarget.replyMessageId.trim() } : {}),
            card_message_id: cardMessageId,
            state,
            last_successful_elements: deliveredElements,
            reconcile_attempts: undefined
          })
        }).catch(() => undefined);
        this.markTerminalSynced(persisted.task_id);
        this.options.log.info(
          { messageId: persisted.card_message_id, replacementMessageId: cardMessageId === persisted.card_message_id ? undefined : cardMessageId, state, interruptedByRestart },
          '飞书同步流式卡片重启对账完成'
        );
      }
    }
    return unresolved;
  }

  /** 供测试等待所有异步回调落定。 */
  async flushPending(): Promise<void> {
    while (this.inflightOperations.size > 0) {
      await Promise.allSettled([...this.inflightOperations]);
    }
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.inflightOperations.add(promise);
    void promise.finally(() => this.inflightOperations.delete(promise));
    return promise;
  }

  private cleanupTurn(turn: ActiveSyncedTurn): void {
    turn.settled = true;
    if (turn.heartbeatTimer) {
      clearTimeout(turn.heartbeatTimer);
      turn.heartbeatTimer = undefined;
    }
    try { turn.unsubscribeEvents(); } catch { /* ignore */ }
    this.activeTurns.delete(turn.taskId);
  }

  private markTerminalSynced(taskId: string | undefined): void {
    if (!taskId) return;
    this.syncedTerminalTasks.add(taskId);
    if (this.syncedTerminalTasks.size > MAX_SYNCED_TERMINAL_TASKS) {
      const oldest = this.syncedTerminalTasks.values().next().value;
      if (oldest) this.syncedTerminalTasks.delete(oldest);
    }
  }

  private async resolveEffectiveSyncConfig(target: ResolvedSyncTarget, botConfig: StoredLarkConfig): Promise<LarkTurnSyncConfig> {
    const botSync = normalizeLarkTurnSyncConfig(botConfig.turnSync);
    if (target.turnSyncOverride) {
      return normalizeLarkTurnSyncConfig(target.turnSyncOverride, botSync);
    }
    if (this.options.cardMappings && target.appId && target.chatId) {
      try {
        const mapping = await this.options.cardMappings.get(larkChatProjectChannel(target.appId), target.chatId);
        if (mapping?.extra) {
          const parsed = JSON.parse(mapping.extra) as { syncWebTurns?: unknown };
          if (typeof parsed.syncWebTurns === 'boolean') {
            return normalizeLarkTurnSyncConfig({ sources: { web: parsed.syncWebTurns } }, botSync);
          }
        }
      } catch (error) {
        // 无法确认该群是否已显式关闭网页同步时按 fail-closed 停发 web 轮次，避免向已停发聊天的误投递。
        this.options.log.warn(
          { error, appId: target.appId, chatId: target.chatId },
          '读取群项目绑定网页同步覆写失败，按 fail-closed 策略跳过本次 Web 轮次同步'
        );
        return normalizeLarkTurnSyncConfig({ sources: { web: false } }, botSync);
      }
    }
    return botSync;
  }

  private recipientFor(target: Pick<ResolvedSyncTarget, 'chatId' | 'receiveIdType'>): { chatId: string } | { receiveId: string; receiveIdType: 'open_id' } {
    if (target.receiveIdType === 'open_id') {
      return { receiveId: target.chatId, receiveIdType: 'open_id' };
    }
    return { chatId: target.chatId };
  }

  private async resolveTarget(
    sessionId: string,
    hint?: { sessionSource?: string; sessionSourceId?: string },
    taskId?: string
  ): Promise<ResolvedSyncTarget | undefined> {
    // 1. 优先命中异步督办轮次绑定的持久化来源渠道上下文（支持任意 SuperAgent 会话与 Issue #104 跨群路由精确回推）。
    //    托管群（kind === 'handover' 且命中同一 appId/chatId）默认强回群主消息流，仅显式 group reply-mode --mode thread（explicitReplyInThread）才放行进话题。
    const trackedCtx = this.options.turnTracker.getTurnReplyContext(taskId);
    if (trackedCtx?.replyContext) {
      const ctx = trackedCtx.replyContext;
      const baseBinding = await this.bindingLookup(sessionId, hint).catch(() => undefined);
      const isHandoverTarget = baseBinding?.kind === 'handover' && baseBinding.appId === ctx.appId && baseBinding.chatId === ctx.chatId;
      const useThread = ctx.chatType === 'group'
        && Boolean(ctx.replyInThread && (ctx.threadId || ctx.triggerMessageId))
        && (!isHandoverTarget || Boolean(ctx.explicitReplyInThread));
      return {
        appId: ctx.appId,
        chatId: ctx.chatId,
        receiveIdType: 'chat_id',
        chatType: ctx.chatType,
        kind: baseBinding?.kind ?? (ctx.chatType === 'p2p' ? 'lark-p2p' : 'lark-group'),
        ...(ctx.requesterOpenId ? { ownerOpenId: ctx.requesterOpenId } : baseBinding?.ownerOpenId ? { ownerOpenId: baseBinding.ownerOpenId } : {}),
        ...(baseBinding?.memberOpenIds?.length ? { memberOpenIds: baseBinding.memberOpenIds } : {}),
        ...(useThread && ctx.threadId ? { threadId: ctx.threadId } : {}),
        ...(useThread && ctx.triggerMessageId ? { replyMessageId: ctx.triggerMessageId } : {}),
        ...(baseBinding?.turnSync ? { turnSyncOverride: baseBinding.turnSync } : {}),
        replyContext: ctx
      };
    }

    // 2. 常规飞书绑定（托管群 / 原生飞书群 / 飞书私聊）。
    const binding = await this.bindingLookup(sessionId, hint).catch(() => undefined);
    if (binding) {
      const threadScope = binding.kind === 'lark-group' ? parseLarkThreadScope(binding.scope) : undefined;
      return {
        appId: binding.appId,
        chatId: binding.chatId,
        receiveIdType: binding.receiveIdType,
        chatType: binding.chatType,
        kind: binding.kind,
        ...(binding.scope ? { scope: binding.scope } : {}),
        ...(binding.ownerOpenId ? { ownerOpenId: binding.ownerOpenId } : {}),
        ...(binding.memberOpenIds?.length ? { memberOpenIds: binding.memberOpenIds } : {}),
        ...(threadScope?.threadId ? { threadId: threadScope.threadId } : {}),
        ...(threadScope?.replyMessageId ? { replyMessageId: threadScope.replyMessageId } : {}),
        ...(threadScope?.invalidThreadScope ? { invalidThreadScope: threadScope.invalidThreadScope } : {}),
        ...(binding.turnSync ? { turnSyncOverride: binding.turnSync } : {})
      };
    }

    // 3. 派生侧边子会话过程同步（仅当用户将机器人子会话过程可见性设为 `verbose` 时启用；
    //    仅当原触发消息在话题内或显式开启 `superagent.threadCollapse` 时折叠进话题；
    //    若归属会话绑定到同一托管群，默认仍强回群主线程，仅显式 explicitReplyInThread 放行）。
    if (this.options.assistant && (!hint?.sessionSource || hint.sessionSource === 'side-chat')) {
      const subtask = this.options.assistant.findTaskBySession(sessionId);
      const ctx = subtask?.replyContext;
      if (subtask && ctx?.subtaskVisibility === 'verbose') {
        const ownerSessionId = subtask.ownerSessionId ?? this.options.assistant.mainSessionId;
        const ownerBinding = ownerSessionId
          ? await this.bindingLookup(ownerSessionId).catch(() => undefined)
          : undefined;
        const isHandoverTarget = ownerBinding?.kind === 'handover' && ownerBinding.appId === ctx.appId && ownerBinding.chatId === ctx.chatId;
        const useThread = ctx.chatType === 'group'
          && Boolean((ctx.replyInThread || ctx.subtaskThreadCollapse) && (ctx.threadId || ctx.triggerMessageId))
          && (!isHandoverTarget || Boolean(ctx.explicitReplyInThread));
        return {
          appId: ctx.appId,
          chatId: ctx.chatId,
          receiveIdType: 'chat_id',
          chatType: ctx.chatType,
          kind: ctx.chatType === 'p2p' ? 'lark-p2p' : 'lark-group',
          ...(ctx.requesterOpenId ? { ownerOpenId: ctx.requesterOpenId } : {}),
          ...(useThread && ctx.threadId ? { threadId: ctx.threadId } : {}),
          ...(useThread && ctx.triggerMessageId ? { replyMessageId: ctx.triggerMessageId } : {}),
          replyContext: ctx,
          isVerboseSubtask: true,
          subtaskTitle: taskDisplayTitle(subtask)
        };
      }
    }

    return undefined;
  }

  private effectiveQuietReplyFor(turn: Pick<ActiveSyncedTurn, 'botConfig' | 'target'>): boolean {
    const format = turn.target.replyContext?.deliveryFormat ?? turn.botConfig.superagent?.deliveryFormat;
    if (format === 'agent_text') return true;
    if (format === 'card') return false;
    return turn.botConfig.quietReply;
  }

  private refineSourceForTarget(
    source: ClassifiedTurnSource,
    target: ResolvedSyncTarget,
    sessionId: string,
    sessionSource?: string
  ): ClassifiedTurnSource {
    if (target.isVerboseSubtask) {
      const label = target.subtaskTitle ? `🔧 子任务 · ${target.subtaskTitle}` : '🔧 子任务过程';
      return {
        category: 'supervision',
        badge: label,
        label: '子任务过程',
        tagColor: 'turquoise'
      };
    }
    if (
      source.category === 'supervision'
      && this.options.assistant?.mainSessionId
      && sessionId !== this.options.assistant.mainSessionId
      && sessionSource !== 'assistant-main'
      && source.badge.includes('小猫')
    ) {
      return {
        ...source,
        badge: '⚡ 编排督办'
      };
    }
    return source;
  }

  private shouldDeferFinalOnlySupervision(turn: ActiveSyncedTurn, state: 'completed' | 'failed' | 'interrupted', hasPluginCard: boolean): boolean {
    if (turn.source.category !== 'supervision' || turn.target.isVerboseSubtask) return false;
    if (state !== 'completed' || hasPluginCard) return false;
    const replyMode = turn.target.replyContext?.orchestratorReplyMode ?? turn.botConfig.superagent?.orchestratorReplyMode ?? 'all';
    if (replyMode !== 'final_only') return false;
    if (!this.options.assistant) return false;
    const ctx = turn.target.replyContext;
    const rootId = ctx?.rootTurnTaskId;
    const ownedTasks = this.options.assistant.listTasks().filter(task => {
      const owner = task.ownerSessionId ?? this.options.assistant?.mainSessionId;
      if (owner !== turn.sessionId) return false;
      if (rootId && task.replyContext?.rootTurnTaskId) {
        return task.replyContext.rootTurnTaskId === rootId;
      }
      if (ctx?.chatId && task.replyContext?.chatId) {
        return task.replyContext.chatId === ctx.chatId;
      }
      return true;
    });
    if (!ownedTasks.length) return false;
    if (ownedTasks.some(task => task.state === 'needs_user')) return false;
    return ownedTasks.some(task => task.state === 'running' || task.state === 'review');
  }

  /**
   * 子任务里程碑节点通知（仅当 `replyContext.subtaskVisibility === 'milestones'` 时触发）：
   * 在子任务启动、受阻/需关注、汇报待验收时推送紧凑单行进度提示，按 `${taskId}:${state}:${round}` 去重。
   */
  async handleAssistantTaskMutated(task: AssistantTask): Promise<{ sent: boolean; messageId?: string; reason?: string }> {
    if (this.stopped) return { sent: false, reason: 'stopped' };
    const ctx = task.replyContext;
    if (!ctx || ctx.channel !== 'lark' || ctx.subtaskVisibility !== 'milestones') {
      return { sent: false, reason: 'not_milestones' };
    }
    const title = taskDisplayTitle(task);
    let line: string | undefined;
    if (task.state === 'running' && task.round === 0 && !task.plan) {
      line = `🚀 子任务已启动：${title}（${task.id}）`;
    } else if (task.state === 'needs_user') {
      line = `⚠️ 子任务需要关注：${title}（${task.id}）`;
    } else if (task.state === 'review' && !task.plan) {
      line = `✅ 子任务已汇报，等待编排验收：${title}（${task.id}）`;
    }
    if (!line) return { sent: false, reason: `ignored_state:${task.state}` };
    const dedupeKey = `${task.id}:${task.state}:${task.round}`;
    if (this.sentMilestones.has(dedupeKey)) {
      return { sent: false, reason: 'duplicate' };
    }
    this.sentMilestones.add(dedupeKey);
    if (this.sentMilestones.size > MAX_SYNCED_TERMINAL_TASKS) {
      const oldest = this.sentMilestones.values().next().value;
      if (oldest) this.sentMilestones.delete(oldest);
    }
    const ownerSessionId = task.ownerSessionId ?? this.options.assistant?.mainSessionId;
    const ownerBinding = ownerSessionId
      ? await this.bindingLookup(ownerSessionId).catch(() => undefined)
      : undefined;
    const isHandoverTarget = ownerBinding?.kind === 'handover' && ownerBinding.appId === ctx.appId && ownerBinding.chatId === ctx.chatId;
    const useThread = ctx.chatType === 'group'
      && Boolean((ctx.replyInThread || ctx.subtaskThreadCollapse) && (ctx.threadId || ctx.triggerMessageId))
      && (!isHandoverTarget || Boolean(ctx.explicitReplyInThread));
    const target: SyncDeliveryTarget = {
      appId: ctx.appId,
      chatId: ctx.chatId,
      receiveIdType: 'chat_id',
      chatType: ctx.chatType,
      ...(useThread && ctx.threadId ? { threadId: ctx.threadId } : {}),
      ...(useThread && ctx.triggerMessageId ? { replyMessageId: ctx.triggerMessageId } : {})
    };
    const service = await this.options.resolveService(ctx.appId);
    const sent = await this.deliverText({
      service,
      target,
      text: line,
      idempotencyKey: `tsync_ms_${task.id}_${task.state}_${task.round}`.slice(0, 50)
    });
    if (sent.messageId) {
      this.options.turnTracker.markOutboundMessage(sent.messageId);
    }
    return { sent: true, messageId: sent.messageId };
  }

  private async resolveMentionForTurn(
    turn: ActiveSyncedTurn,
    service?: LarkTurnSyncCardPort
  ): Promise<string | undefined> {
    if (turn.mentionResolved) return turn.mentionOpenId;
    const mentionOpenId = await resolveLarkMentionOpenId({
      taskId: turn.taskId,
      sessionId: turn.sessionId,
      sessionSource: turn.sessionSource,
      sessionSourceId: turn.sessionSourceId,
      binding: turn.target,
      turnTracker: this.options.turnTracker,
      cardMappings: this.options.cardMappings,
      lineage: this.options.getLineage?.(),
      service
    });
    turn.mentionOpenId = mentionOpenId;
    turn.mentionResolved = true;
    return mentionOpenId;
  }

  /**
   * 为话题绑定会话解析真实的非删除同群同话题 `om_*` reply 锚点：
   * - 绝不把 `omt_*` threadId 直接传给飞书 message reply 接口；
   * - 若已有合法 `om_*`（如 `regex-thread:<om_*>`、已缓存锚点或已持久化 `reply_message_id`）直接复用；
   * - 否则通过 `listChatMessages({ threadId, order: 'desc', pageSize: 50 })` 查找，过滤已删除及不匹配的 `chatId`/`threadId`；
   * - 查找失败直接抛出错误，绝不静默降级回退到群主消息流。
   */
  private async resolveReplyAnchor(
    service: LarkTurnSyncCardPort,
    target: SyncDeliveryTarget
  ): Promise<string> {
    if (target.invalidThreadScope) {
      throw new LarkServiceError(
        'INVALID_LARK_THREAD_SCOPE',
        `Invalid Lark topic scope "${target.invalidThreadScope}" for chat ${target.chatId}; refusing to fall back to group main stream`,
        400,
        { appId: target.appId, chatId: target.chatId, scope: target.invalidThreadScope }
      );
    }
    if (isValidLarkReplyMessageId(target.replyMessageId)) {
      return target.replyMessageId.trim();
    }
    const threadId = target.threadId?.trim();
    if (!isValidLarkThreadId(threadId)) {
      throw new LarkServiceError(
        'INVALID_LARK_THREAD_SCOPE',
        `Missing valid omt_* threadId or om_* reply anchor for chat ${target.chatId}; refusing to fall back to group main stream`,
        400,
        { appId: target.appId, chatId: target.chatId }
      );
    }
    if (typeof service.listChatMessages !== 'function') {
      throw new LarkServiceError(
        'LARK_THREAD_ANCHOR_UNAVAILABLE',
        `Lark service for ${target.appId} does not support listChatMessages to resolve thread ${threadId}`,
        500,
        { appId: target.appId, chatId: target.chatId, threadId }
      );
    }
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page++) {
      const result = await service.listChatMessages({
        threadId,
        order: 'desc',
        pageSize: 50,
        ...(pageToken ? { pageToken } : {})
      });
      const items = Array.isArray(result?.items) ? result.items : [];
      const candidate = items.find(item => {
        if (!item || item.deleted) return false;
        const messageId = item.messageId?.trim();
        if (!isValidLarkReplyMessageId(messageId)) return false;
        const itemChatId = item.chatId?.trim();
        if (itemChatId && itemChatId !== target.chatId) return false;
        const itemThreadId = item.threadId?.trim();
        if (itemThreadId && itemThreadId !== threadId) return false;
        return true;
      });
      if (candidate) {
        const anchorId = candidate.messageId.trim();
        target.replyMessageId = anchorId;
        return anchorId;
      }
      if (!result?.hasMore || !result.pageToken) break;
      pageToken = result.pageToken;
    }
    throw new LarkServiceError(
      'LARK_THREAD_ANCHOR_NOT_FOUND',
      `No non-deleted om_* anchor message found in thread ${threadId} for chat ${target.chatId}; refusing to fall back to group main stream`,
      404,
      { appId: target.appId, chatId: target.chatId, threadId }
    );
  }

  private async deliverCard(input: {
    service: LarkTurnSyncCardPort;
    target: SyncDeliveryTarget;
    card: Omit<LarkCardInput, 'idempotencyKey'>;
    idempotencyKey: string;
  }): Promise<LarkMessageResult> {
    if (isThreadScopedTarget(input.target)) {
      if (typeof input.service.reply !== 'function') {
        throw new LarkServiceError(
          'LARK_THREAD_REPLY_UNSUPPORTED',
          `Lark service for ${input.target.appId} does not support reply() for thread-scoped card sync`,
          500,
          { appId: input.target.appId, chatId: input.target.chatId, ...(input.target.threadId ? { threadId: input.target.threadId } : {}) }
        );
      }
      const replyMessageId = await this.resolveReplyAnchor(input.service, input.target);
      const sent = await input.service.reply({
        ...input.card,
        messageId: replyMessageId,
        replyInThread: true,
        idempotencyKey: input.idempotencyKey
      });
      if (isValidLarkThreadId(sent.threadId) && !isValidLarkThreadId(input.target.threadId)) {
        input.target.threadId = sent.threadId.trim();
      }
      return sent;
    }
    return input.service.send({
      ...this.recipientFor(input.target),
      ...input.card,
      idempotencyKey: input.idempotencyKey
    });
  }

  private async deliverText(input: {
    service: LarkTurnSyncCardPort;
    target: SyncDeliveryTarget;
    text: string;
    idempotencyKey: string;
  }): Promise<LarkMessageResult> {
    if (isThreadScopedTarget(input.target)) {
      if (typeof input.service.replyText !== 'function') {
        throw new LarkServiceError(
          'LARK_THREAD_REPLY_UNSUPPORTED',
          `Lark service for ${input.target.appId} does not support replyText() for thread-scoped text sync`,
          500,
          { appId: input.target.appId, chatId: input.target.chatId, ...(input.target.threadId ? { threadId: input.target.threadId } : {}) }
        );
      }
      const replyMessageId = await this.resolveReplyAnchor(input.service, input.target);
      const sent = await input.service.replyText({
        messageId: replyMessageId,
        text: input.text,
        replyInThread: true,
        idempotencyKey: input.idempotencyKey
      });
      if (isValidLarkThreadId(sent.threadId) && !isValidLarkThreadId(input.target.threadId)) {
        input.target.threadId = sent.threadId.trim();
      }
      return sent;
    }
    return input.service.sendText({
      ...this.recipientFor(input.target),
      text: input.text,
      idempotencyKey: input.idempotencyKey
    });
  }

  private async resolveEnabledOutputPluginIds(sessionId: string): Promise<Set<string>> {
    const session = await this.options.runtime.getSession(sessionId).catch(() => undefined);
    if (this.options.outputPlugins) {
      return this.options.outputPlugins.enabledPluginIdsForSession(session);
    }
    const globalState = await readOutputPluginsGlobalConfig(this.options.configRepository);
    const askGlobal = (await readAskUserQuestionConfig(this.options.configRepository)).askUserQuestionXmlEnabled;
    const mergedGlobal = {
      plugins: {
        [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: askGlobal,
        ...globalState.config.plugins
      }
    };
    const enabled = new Set<string>();
    for (const plugin of this.pluginRegistry.list()) {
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

  private async pushTrailingOutputPluginCard(input: {
    service: LarkTurnSyncCardPort;
    turn: ActiveSyncedTurn;
    pluginId: string;
    spec: unknown;
  }): Promise<string | undefined> {
    const threadScoped = isThreadScopedTarget(input.turn.target);
    let replyToMessageId: string | undefined;
    if (threadScoped) {
      if (typeof input.service.replyInteractiveCard !== 'function') {
        throw new LarkServiceError(
          'LARK_THREAD_REPLY_UNSUPPORTED',
          `Lark service for ${input.turn.target.appId} does not support replyInteractiveCard() for thread-scoped plugin card sync`,
          500,
          {
            appId: input.turn.target.appId,
            chatId: input.turn.target.chatId,
            ...(input.turn.target.threadId ? { threadId: input.turn.target.threadId } : {})
          }
        );
      }
      replyToMessageId = await this.resolveReplyAnchor(input.service, input.turn.target);
    }
    const runningTasks = await this.runningTasksFor(input.turn.sessionId, input.turn.sessionSource);
    const mentionOpenId = await this.resolveMentionForTurn(input.turn, input.service);
    const dispatched = await dispatchLarkOutputPluginCard({
      pluginRegistry: this.pluginRegistry,
      larkPluginAdapters: this.larkPluginAdapters,
      service: input.service,
      turnTracker: this.options.turnTracker,
      cardMappings: this.options.cardMappings,
      appId: input.turn.target.appId,
      sessionId: input.turn.sessionId,
      taskId: input.turn.taskId,
      chatId: input.turn.target.chatId,
      receiveIdType: input.turn.target.receiveIdType,
      chatType: input.turn.target.chatType,
      ...(threadScoped ? {
        replyToMessageId,
        replyInThread: true,
        requireReply: true,
        ...(input.turn.target.threadId ? { threadId: input.turn.target.threadId } : {})
      } : {}),
      webBaseUrl: input.turn.botConfig.webBaseUrl,
      pluginId: input.pluginId,
      spec: input.spec,
      sourceBadge: sourceBadgeOf(input.turn.source),
      ...(mentionOpenId ? { mentionOpenId } : {}),
      ...(runningTasks.length ? { runningTasks } : {})
    });
    if (threadScoped && isValidLarkThreadId(dispatched?.threadId) && !isValidLarkThreadId(input.turn.target.threadId)) {
      input.turn.target.threadId = dispatched.threadId.trim();
    }
    return dispatched?.messageId;
  }

  private secretsFor(config: StoredLarkConfig): string[] {
    return collectLarkSecrets(config);
  }

  private groupSendScopeForTarget(
    target: Pick<SyncDeliveryTarget, 'chatId' | 'threadId' | 'replyMessageId' | 'invalidThreadScope'>
  ): LarkGroupSendScope {
    return {
      chatId: target.chatId,
      threadScoped: isThreadScopedTarget(target),
      ...(target.threadId ? { threadId: target.threadId } : {}),
      ...(target.replyMessageId ? { replyMessageId: target.replyMessageId } : {})
    };
  }

  private isGroupSentForTurn(turn: Pick<ActiveSyncedTurn, 'sessionId' | 'target' | 'startedAt' | 'sentViaGroupTool'>): boolean {
    if (turn.sentViaGroupTool) return true;
    const { chatId, ...scope } = this.groupSendScopeForTarget(turn.target);
    return this.options.turnTracker.hasGroupSendSince(turn.sessionId, chatId, turn.startedAt, scope, { finalOnly: true });
  }

  private scheduleHeartbeat(turn: ActiveSyncedTurn): void {
    if (this.stopped || turn.settled || turn.settling || turn.heartbeatTimer) return;
    if (this.effectiveQuietReplyFor(turn)) return;
    if (turn.source.category === 'schedule' && turn.syncConfig.filterSilentSchedule) return;
    if (this.isGroupSentForTurn(turn)) {
      turn.sentViaGroupTool = true;
      return;
    }
    const delay = Math.max(turn.botConfig.pushIntervalMs, turn.cardRateLimitedUntil - this.nowMs());
    turn.heartbeatTimer = setTimeout(() => {
      turn.heartbeatTimer = undefined;
      if (this.stopped || turn.settled || turn.settling) return;
      if (this.isGroupSentForTurn(turn)) {
        turn.sentViaGroupTool = true;
        return;
      }
      this.track(this.pushStreamingFrame(turn).catch(error => {
        this.options.log.warn({ error, sessionId: turn.sessionId, taskId: turn.taskId }, '飞书绑定群同步流式心跳更新失败');
      }).finally(() => {
        this.scheduleHeartbeat(turn);
      }));
    }, Math.max(50, delay));
    turn.heartbeatTimer.unref?.();
  }

  private async pushStreamingFrame(turn: ActiveSyncedTurn): Promise<void> {
    if (this.stopped || turn.settled || turn.settling) return;
    if (this.isGroupSentForTurn(turn)) {
      turn.sentViaGroupTool = true;
      return;
    }
    const secrets = this.secretsFor(turn.botConfig);
    if (!turn.enabledOutputPluginIds) {
      turn.enabledOutputPluginIds = await this.resolveEnabledOutputPluginIds(turn.sessionId);
    }
    const sanitizedEvents = turn.events.map(event => sanitizeEventForSync(event, secrets));
    const elements = boundLarkCardElements(renderLarkCardElements(sanitizedEvents, turn.botConfig, false, false, {
      outputPluginRegistry: this.pluginRegistry,
      enabledOutputPluginIds: turn.enabledOutputPluginIds,
      larkPluginAdapters: this.larkPluginAdapters
    }));
    const elapsedSeconds = Math.max(0, (this.nowMs() - turn.startedAt) / 1_000);
    const service = await this.options.resolveService(turn.target.appId);
    const mentionOpenId = await this.resolveMentionForTurn(turn, service);
    const needsConfirmation = elements.some(element => element.element_id === 'herder_blocked_notice');
    const mentionOpt = mentionOpenId && shouldMentionLarkCard({
      state: 'running',
      mentionOnProgressCard: turn.botConfig.mentionOnProgressCard,
      needsConfirmation
    })
      ? { mentionOpenId }
      : {};

    if (!turn.cardMessageId) {
      // 发送前再次确认，避免异步解析期间刚好结束或调用了 group send。
      if (this.stopped || turn.settled || turn.settling || this.isGroupSentForTurn(turn)) return;
      if (turn.streamingSendPromise) {
        await turn.streamingSendPromise;
        return;
      }
      const sendOp = (async () => {
        const runningTasks = await this.runningTasksFor(turn.sessionId, turn.sessionSource);
        const sent = await this.deliverCard({
          service,
          target: turn.target,
          card: {
            state: 'running',
            readOnly: true,
            sourceBadge: sourceBadgeOf(turn.source),
            ...mentionOpt,
            taskId: turn.taskId,
            taskName: turn.taskName,
            elapsedSeconds,
            sessionId: turn.sessionId,
            ...(turn.botConfig.webBaseUrl ? { webBaseUrl: turn.botConfig.webBaseUrl } : {}),
            ...(runningTasks.length ? { runningTasks } : {}),
            elements
          },
          idempotencyKey: `tsync_${turn.taskId}`.slice(0, 50)
        });
        turn.cardMessageId = sent.messageId;
        turn.lastSuccessfulElements = elements;
        this.options.turnTracker.markOutboundMessage(sent.messageId);
        await this.saveSyncCard(turn, 'running');
      })();
      turn.streamingSendPromise = sendOp;
      try {
        await sendOp;
      } finally {
        if (turn.streamingSendPromise === sendOp) turn.streamingSendPromise = undefined;
      }
      return;
    }

    turn.pendingUpdate = {
      terminal: false,
      completed: false,
      input: {
        messageId: turn.cardMessageId,
        state: 'running',
        readOnly: true,
        sourceBadge: sourceBadgeOf(turn.source),
        ...mentionOpt,
        taskId: turn.taskId,
        taskName: turn.taskName,
        elapsedSeconds,
        sessionId: turn.sessionId,
        ...(turn.botConfig.webBaseUrl ? { webBaseUrl: turn.botConfig.webBaseUrl } : {}),
        elements
      }
    };
    await this.flushCardUpdates(turn, service);
  }

  private flushCardUpdates(turn: ActiveSyncedTurn, service: LarkTurnSyncCardPort): Promise<void> {
    if (turn.updateChain) return turn.updateChain;
    turn.updateChain = (async () => {
      while (turn.pendingUpdate) {
        const pending = turn.pendingUpdate;
        turn.pendingUpdate = undefined;
        const liveRunningTasks = await this.runningTasksFor(pending.input.sessionId ?? turn.sessionId, turn.sessionSource);
        const runningTasksOpt = liveRunningTasks.length ? { runningTasks: liveRunningTasks } : {};
        const updateInput = { ...pending.input, ...runningTasksOpt };
        let lastError: unknown;
        let contentRejected = false;
        const attempts = pending.terminal ? 3 : 1;
        for (let attempt = 1; attempt <= attempts; attempt++) {
          try {
            await service.update(updateInput);
            lastError = undefined;
            if (pending.input.elements) turn.lastSuccessfulElements = pending.input.elements;
            turn.cardRateLimitFailures = 0;
            turn.cardRateLimitedUntil = 0;
            break;
          } catch (error) {
            lastError = error;
            if (isLarkCardContentRejected(error)) {
              contentRejected = true;
              break;
            }
            if (isLarkMessageUnupdatable(error)) {
              break;
            }
            if (isLarkMessageRateLimit(error)) {
              turn.cardRateLimitFailures += 1;
              turn.cardRateLimitedUntil = this.nowMs() + larkRateLimitBackoffMs(turn.cardRateLimitFailures);
            }
            if (attempt < attempts) {
              const delay = isLarkMessageRateLimit(error)
                ? Math.max(0, turn.cardRateLimitedUntil - this.nowMs())
                : attempt * 300;
              await new Promise(resolve => setTimeout(resolve, Math.min(delay, 5_000)));
            }
          }
        }
        if (lastError && contentRejected && turn.lastSuccessfulElements?.length) {
          const patched = patchRejectedCardDelta(turn.lastSuccessfulElements, pending.input.elements);
          try {
            await service.update({ ...updateInput, elements: patched, markdown: undefined });
            turn.lastSuccessfulElements = patched;
            lastError = undefined;
          } catch (error) {
            lastError = error;
          }
        }
          if (lastError === undefined && pending.terminal) {
            const terminalState = pending.input.state === 'completed' || pending.input.state === 'failed' || pending.input.state === 'interrupted'
              ? pending.input.state
              : 'completed';
            await this.saveSyncCard(turn, terminalState);
          } else if (lastError && pending.terminal && isLarkMessageUnupdatable(lastError)) {
            const replacementElements = contentRejected
              ? patchRejectedCardDelta(turn.lastSuccessfulElements, pending.input.elements)
              : pending.input.elements;
            const sent = await this.deliverCard({
              service,
              target: turn.target,
              card: {
                state: pending.input.state,
                readOnly: true,
                sourceBadge: pending.input.sourceBadge,
                ...(pending.input.mentionOpenId ? { mentionOpenId: pending.input.mentionOpenId } : turn.mentionOpenId ? { mentionOpenId: turn.mentionOpenId } : {}),
                taskId: pending.input.taskId,
                taskName: pending.input.taskName,
                elapsedSeconds: pending.input.elapsedSeconds,
                sessionId: pending.input.sessionId,
                ...(pending.input.webBaseUrl ? { webBaseUrl: pending.input.webBaseUrl } : {}),
                ...runningTasksOpt,
                elements: replacementElements
              },
              idempotencyKey: `tsync_c_${turn.taskId}_${pending.input.state}`.slice(0, 50)
            });
            turn.cardMessageId = sent.messageId;
            if (replacementElements) turn.lastSuccessfulElements = replacementElements;
            this.options.turnTracker.markOutboundMessage(sent.messageId);
            const terminalState = pending.input.state === 'completed' || pending.input.state === 'failed' || pending.input.state === 'interrupted'
              ? pending.input.state
              : 'completed';
            await this.saveSyncCard(turn, terminalState);
          } else if (lastError && pending.terminal) {
            this.options.log.warn({ error: lastError, sessionId: turn.sessionId, taskId: turn.taskId, messageId: pending.input.messageId }, '更新飞书同步终态卡片失败');
          }
      }
    })().finally(() => {
      turn.updateChain = undefined;
      if (turn.pendingUpdate) void this.flushCardUpdates(turn, service);
    });
    return turn.updateChain;
  }

  /**
   * 轮次正式开始时的入口：判定该轮是否属于受同步的非飞书轮次，并按机器人策略挂载事件订阅与流式心跳。
   */
  async handleTurnStart(event: RuntimeTurnStartedEvent): Promise<{ tracked: boolean; reason?: string }> {
    if (this.stopped) return { tracked: false, reason: 'stopped' };
    if (this.activeTurns.has(event.taskId)) return { tracked: true };
    const startedAt = this.nowMs();

    await this.options.turnTracker.waitForPendingLarkDispatch(event.sessionId);
    if (this.options.turnTracker.isLarkOwnedTask(event.taskId) || this.options.turnTracker.isLarkSendActive(event.sessionId)) {
      return { tracked: false, reason: 'lark_owned' };
    }

    const target = await this.resolveTarget(event.sessionId, {
      sessionSource: event.sessionSource,
      sessionSourceId: event.sessionSourceId
    }, event.taskId);
    if (!target) return { tracked: false, reason: 'unbound' };

    const botConfig = await readLarkConfig(this.options.configRepository, target.appId);
    if (!botConfig) return { tracked: false, reason: 'bot_not_found' };

    const syncConfig = await this.resolveEffectiveSyncConfig(target, botConfig);
    const source = this.refineSourceForTarget(
      classifyTurnSource({ taskOrigin: event.taskOrigin, prompt: event.prompt }),
      target,
      event.sessionId,
      event.sessionSource
    );
    if (!target.isVerboseSubtask && !isTurnCategoryEnabled(syncConfig, source.category, event.taskOrigin)) {
      return { tracked: false, reason: `category_disabled:${source.category}` };
    }

    const secrets = this.secretsFor(botConfig);
    const taskName = formatSyncedTaskName(event.prompt, source, this.pluginRegistry, event.taskOrigin, secrets);
    const maxBufferedEvents = Math.max((botConfig.traceLimit ?? defaultLarkTraceLimit) * 20, 200);

    const turn: ActiveSyncedTurn = {
      sessionId: event.sessionId,
      ...(event.sessionSource ? { sessionSource: event.sessionSource } : {}),
      ...(event.sessionSourceId ? { sessionSourceId: event.sessionSourceId } : {}),
      taskId: event.taskId,
      target,
      botConfig,
      syncConfig,
      source,
      prompt: event.prompt,
      ...(event.taskOrigin ? { taskOrigin: event.taskOrigin } : {}),
      taskName,
      startedAt,
      events: [],
      sentViaGroupTool: false,
      settling: false,
      settled: false,
      cardRateLimitFailures: 0,
      cardRateLimitedUntil: 0,
      unsubscribeEvents: () => {}
    };

    turn.unsubscribeEvents = this.options.runtime.subscribe(event.sessionId, agentEvent => {
      if (turn.settled) return;
      if (agentEvent.type === 'task') {
        const record = (agentEvent.data as Record<string, any> | undefined)?.task;
        if (record?.id && record.id !== turn.taskId) return;
      }
      turn.events.push(agentEvent);
      if (turn.events.length > maxBufferedEvents) {
        turn.events = turn.events.slice(-maxBufferedEvents);
      }
    });

    this.activeTurns.set(event.taskId, turn);
    this.scheduleHeartbeat(turn);
    return { tracked: true };
  }

  private async reloadTurnEvents(
    sessionId: string,
    config: StoredLarkConfig,
    fallback: AgentEvent[],
    taskId?: string
  ): Promise<AgentEvent[]> {
    if (!taskId) return fallback;
    const limit = Math.max((config.traceLimit ?? defaultLarkTraceLimit) * 30, 500);
    try {
      const persisted = this.options.runtime.getRecentEvents
        ? await this.options.runtime.getRecentEvents(sessionId, limit)
        : this.options.runtime.getEvents
          ? await this.options.runtime.getEvents(sessionId)
          : undefined;
      if (!persisted?.length) return fallback;
      const scoped = eventsForRuntimeTask(persisted, taskId);
      if (!scoped.length) return fallback;
      const seen = new Set(scoped.map(item => item.id));
      const extra = fallback.filter(item => !seen.has(item.id));
      return extra.length ? [...scoped, ...extra] : scoped;
    } catch {
      return fallback;
    }
  }

  private async lookupTaskRecord(sessionId: string, taskId: string | undefined): Promise<TaskRecord | undefined> {
    if (!taskId || !this.options.runtime.getTasks) return undefined;
    try {
      const tasks = await this.options.runtime.getTasks(sessionId);
      return tasks.find(item => item.id === taskId);
    } catch {
      return undefined;
    }
  }

  private formatQuietText(input: {
    source: ClassifiedTurnSource;
    taskName: string;
    body: string;
    state: 'completed' | 'failed' | 'interrupted';
    error?: string;
    locale?: Locale;
  }): string {
    const locale = input.locale ?? getActiveServerLocale();
    const badgeWrap = locale === 'en-US' ? `[${input.source.badge}]` : `【${input.source.badge}】`;
    const header = input.taskName && input.taskName !== input.source.label
      ? (locale === 'en-US' ? `${badgeWrap} ${input.taskName}` : `${badgeWrap}${input.taskName}`)
      : badgeWrap;
    const body = input.body.trim();
    const errorLine = input.state === 'failed'
      ? (input.error?.trim() ? tShared(locale, 'lark.sync.quiet.error', { error: input.error.trim() }) : tShared(locale, 'lark.sync.quiet.failedFallback'))
      : input.state === 'interrupted'
        ? tShared(locale, 'lark.sync.quiet.interrupted')
        : '';
    const parts = [header];
    if (body) parts.push(body);
    if (errorLine && (!body || !body.includes(errorLine))) {
      parts.push(locale === 'en-US' ? `(${errorLine})` : `（${errorLine}）`);
    }
    if (parts.length === 1) parts.push(tShared(locale, 'lark.sync.quiet.noOutput'));
    return parts.join('\n\n');
  }

  /**
   * 轮次终态入口：执行同轮 group send 去重、静默定时任务过滤，并按机器人配置交付卡片或纯文本。
   */
  async handleTurnEvent(event: RuntimeTurnEvent): Promise<LarkTurnSyncOutcome> {
    if (this.stopped) return { action: 'skipped', reason: 'stopped' };
    if (event.kind === 'waiting_approval') return { action: 'skipped', reason: 'waiting_approval' };

    const taskId = event.taskId;
    if (taskId && (this.syncedTerminalTasks.has(taskId) || this.settlingTerminalTasks.has(taskId))) {
      return { action: 'skipped', reason: 'already_synced' };
    }
    if (taskId) this.settlingTerminalTasks.add(taskId);
    try {
      return await this.processTurnEvent(event);
    } finally {
      if (taskId) this.settlingTerminalTasks.delete(taskId);
    }
  }

  private async processTurnEvent(event: RuntimeTurnEvent): Promise<LarkTurnSyncOutcome> {
    const taskId = event.taskId;
    await this.options.turnTracker.waitForPendingLarkDispatch(event.sessionId);
    if (this.options.turnTracker.isLarkOwnedTask(taskId) || this.options.turnTracker.isLarkSendActive(event.sessionId)) {
      const active = taskId ? this.activeTurns.get(taskId) : undefined;
      if (active) this.cleanupTurn(active);
      return { action: 'skipped', reason: 'lark_owned' };
    }

    let turn = taskId ? this.activeTurns.get(taskId) : undefined;
    const taskRecord = await this.lookupTaskRecord(event.sessionId, taskId);

    if (!turn) {
      // 未经历 onTurnStart（如重连失败、单测直发 onTurnEvent 或重启后终态）的兜底路径。
      const target = await this.resolveTarget(event.sessionId, {
        sessionSource: event.sessionSource,
        sessionSourceId: event.sessionSourceId
      }, taskId);
      if (!target) return { action: 'skipped', reason: 'unbound' };

      const botConfig = await readLarkConfig(this.options.configRepository, target.appId);
      if (!botConfig) return { action: 'skipped', reason: 'bot_not_found' };

      const syncConfig = await this.resolveEffectiveSyncConfig(target, botConfig);
      const prompt = taskRecord?.prompt ?? '';
      const sentPrompt = taskRecord?.sentPrompt ?? '';
      const taskOrigin = event.taskOrigin ?? taskRecord?.origin ?? undefined;
      const source = this.refineSourceForTarget(
        classifyTurnSource({ taskOrigin, prompt, sentPrompt }),
        target,
        event.sessionId,
        event.sessionSource
      );
      if (!target.isVerboseSubtask && !isTurnCategoryEnabled(syncConfig, source.category, taskOrigin)) {
        return { action: 'skipped', reason: `category_disabled:${source.category}` };
      }

      // 用户主动取消且从未发过流式卡片：静默跳过，不打扰群聊。
      if (event.kind === 'interrupted' && event.interruptIntent === 'user') {
        return { action: 'skipped', reason: 'user_interrupted' };
      }

      const startedAt = taskRecord?.createdAt && Number.isFinite(Date.parse(taskRecord.createdAt))
        ? Date.parse(taskRecord.createdAt)
        : Math.max(0, this.nowMs() - (event.durationMs ?? 0));
      const secrets = this.secretsFor(botConfig);
      turn = {
        sessionId: event.sessionId,
        ...(event.sessionSource ? { sessionSource: event.sessionSource } : {}),
        ...(event.sessionSourceId ? { sessionSourceId: event.sessionSourceId } : {}),
        taskId: taskId ?? `sync_${event.id}`,
        target,
        botConfig,
        syncConfig,
        source,
        prompt,
        ...(taskOrigin ? { taskOrigin } : {}),
        taskName: formatSyncedTaskName(prompt, source, this.pluginRegistry, taskOrigin, secrets),
        startedAt,
        events: [],
        sentViaGroupTool: false,
        settling: true,
        settled: false,
        cardRateLimitFailures: 0,
        cardRateLimitedUntil: 0,
        unsubscribeEvents: () => {}
      };
    } else {
      turn.settling = true;
      if (turn.heartbeatTimer) {
        clearTimeout(turn.heartbeatTimer);
        turn.heartbeatTimer = undefined;
      }
      // 终态拿到完整 sentPrompt 后细化督办徽标摘要（例如补充「验收督办」「异常预警」）。
      if (taskRecord?.sentPrompt && turn.source.category === 'supervision' && !turn.source.detailLabel && !turn.target.isVerboseSubtask) {
        const refined = this.refineSourceForTarget(
          classifyTurnSource({
            taskOrigin: turn.taskOrigin,
            prompt: turn.prompt || taskRecord.prompt,
            sentPrompt: taskRecord.sentPrompt
          }),
          turn.target,
          turn.sessionId,
          turn.sessionSource
        );
        turn.source = refined;
        turn.taskName = formatSyncedTaskName(
          turn.prompt || taskRecord.prompt,
          refined,
          this.pluginRegistry,
          turn.taskOrigin,
          this.secretsFor(turn.botConfig)
        );
      }
    }

    try {
      // 等待正在进行的流式首帧建卡与更新完成，确保 cardMessageId 状态稳定后再收口终态。
      if (turn.streamingSendPromise) {
        await turn.streamingSendPromise.catch(() => undefined);
      }
      if (turn.updateChain) {
        await turn.updateChain.catch(() => undefined);
      }

      const state: 'completed' | 'failed' | 'interrupted' = event.kind === 'completed'
        ? 'completed'
        : event.kind === 'failed'
          ? 'failed'
          : 'interrupted';

      // 用户主动取消且尚未发过流式卡片：静默退出。
      if (state === 'interrupted' && event.interruptIntent === 'user' && !turn.cardMessageId) {
        this.cleanupTurn(turn);
        this.markTerminalSynced(taskId);
        return { action: 'skipped', reason: 'user_interrupted' };
      }

      const secrets = this.secretsFor(turn.botConfig);
      const reloaded = await this.reloadTurnEvents(turn.sessionId, turn.botConfig, turn.events, taskId);
      turn.events = reloaded;

      const rawFinalFromEvents = pickFinalAssistantText(turn.events);
      const rawFinalText = rawFinalFromEvents || event.summary || taskRecord?.finalText || '';
      const redactedFinalText = redactSensitiveContent(rawFinalText, secrets);
      const redactedError = event.error ? redactSensitiveContent(event.error, secrets) : undefined;
      const threadOutcomeOpt = () => (turn.target.threadId ? { threadId: turn.target.threadId } : {});

      // 1. 同轮 group send 智能去重：只有显式 final=true 且作用域匹配的消息才算最终回答已送达；
      //    进度消息、跨话题/主流行消息都不会阻止原位置的最终回答同步。
      const sentViaGroup = this.isGroupSentForTurn(turn);
      if (sentViaGroup) {
        const { chatId: dedupChatId, ...dedupScope } = this.groupSendScopeForTarget(turn.target);
        this.options.turnTracker.consumeGroupSends(turn.sessionId, dedupChatId, this.nowMs(), dedupScope);
        const dedupEnabledOutputPluginIds = state === 'completed'
          ? (turn.enabledOutputPluginIds ?? await this.resolveEnabledOutputPluginIds(turn.sessionId))
          : undefined;
        const dedupExtractedPlugin = state === 'completed' && dedupEnabledOutputPluginIds && dedupEnabledOutputPluginIds.size > 0
          ? this.pluginRegistry.parseTrailingOutput(redactedFinalText, dedupEnabledOutputPluginIds)
          : null;
        if (!turn.cardMessageId) {
          // group send 仅能发文本/富文本，无法发 Schema 2.0 交互插件卡片；若本轮末尾携带已启用交互插件，仍须补推一次交互卡片。
          if (dedupExtractedPlugin) {
            const service = await this.options.resolveService(turn.target.appId);
            await this.pushTrailingOutputPluginCard({
              service,
              turn,
              pluginId: dedupExtractedPlugin.pluginId,
              spec: dedupExtractedPlugin.spec
            }).catch(error => {
              this.options.log.warn({ error, sessionId: turn.sessionId, pluginId: dedupExtractedPlugin.pluginId, ...threadOutcomeOpt() }, 'group send 去重轮次附加推送飞书交互插件卡片失败');
            });
          }
          this.options.log.info(
            { sessionId: turn.sessionId, taskId: turn.taskId, chatId: turn.target.chatId, category: turn.source.category, ...threadOutcomeOpt() },
            '本轮已通过 group send --final 向绑定位置显式交付最终回答，跳过重复同步'
          );
          this.cleanupTurn(turn);
          this.markTerminalSynced(taskId);
          return { action: 'skipped', reason: 'group_send_deduped' };
        }
        // 已建流式卡片但同轮又调用了 group send：原地收口为精简去重态（不重复正文，也不遗留运行中卡片）。
        const service = await this.options.resolveService(turn.target.appId);
        const elapsedSeconds = event.durationMs !== undefined
          ? Math.max(0, event.durationMs / 1_000)
          : Math.max(0, (this.nowMs() - turn.startedAt) / 1_000);
        const dedupLocale = getActiveServerLocale();
        const dedupElements = boundLarkCardElements([
          {
            tag: 'markdown',
            element_id: 'final_output',
            content: turn.target.chatType === 'p2p'
              ? `<font color='grey'>${tShared(dedupLocale, 'lark.sync.dedup.p2p')}</font>`
              : `<font color='grey'>${tShared(dedupLocale, 'lark.sync.dedup.group')}</font>`,
            text_size: 'notation',
            margin: '0px'
          }
        ]);
        const dedupMentionOpenId = await this.resolveMentionForTurn(turn, service);
        turn.pendingUpdate = {
          terminal: true,
          completed: state === 'completed',
          input: {
            messageId: turn.cardMessageId,
            state,
            readOnly: true,
            sourceBadge: sourceBadgeOf(turn.source),
            ...(dedupMentionOpenId ? { mentionOpenId: dedupMentionOpenId } : {}),
            taskId: turn.taskId,
            taskName: turn.taskName,
            elapsedSeconds,
            sessionId: turn.sessionId,
            ...(turn.botConfig.webBaseUrl ? { webBaseUrl: turn.botConfig.webBaseUrl } : {}),
            elements: dedupElements
          }
        };
        await this.flushCardUpdates(turn, service);
        if (dedupExtractedPlugin) {
          await this.pushTrailingOutputPluginCard({
            service,
            turn,
            pluginId: dedupExtractedPlugin.pluginId,
            spec: dedupExtractedPlugin.spec
          }).catch(error => {
            this.options.log.warn({ error, sessionId: turn.sessionId, pluginId: dedupExtractedPlugin.pluginId, ...threadOutcomeOpt() }, '去重收口轮次附加推送飞书交互插件卡片失败');
          });
        }
        const messageId = turn.cardMessageId;
        this.cleanupTurn(turn);
        this.markTerminalSynced(taskId);
        return {
          action: 'finalized_deduped_card',
          messageId,
          category: turn.source.category,
          chatId: turn.target.chatId,
          appId: turn.target.appId,
          chatType: turn.target.chatType,
          bindingKind: turn.target.kind,
          ...threadOutcomeOpt()
        };
      }

      // 2. 静默无动作定时任务过滤
      if (
        turn.source.category === 'schedule'
        && turn.syncConfig.filterSilentSchedule
        && isSilentScheduledOutput(redactedFinalText, state)
        && !turn.cardMessageId
      ) {
        this.options.log.info(
          { sessionId: turn.sessionId, taskId: turn.taskId, chatId: turn.target.chatId, ...threadOutcomeOpt() },
          '定时任务本轮无实质输出，按静默过滤策略跳过同步'
        );
        this.cleanupTurn(turn);
        this.markTerminalSynced(taskId);
        return { action: 'skipped', reason: 'silent_schedule' };
      }

      const enabledOutputPluginIds = turn.enabledOutputPluginIds ?? await this.resolveEnabledOutputPluginIds(turn.sessionId);
      const extractedPlugin = state === 'completed' && enabledOutputPluginIds.size > 0
        ? this.pluginRegistry.parseTrailingOutput(redactedFinalText, enabledOutputPluginIds)
        : null;
      if (!extractedPlugin && state === 'completed' && enabledOutputPluginIds.size > 0) {
        const rawBlockPlugin = this.pluginRegistry.findTrailingRawBlock(redactedFinalText, enabledOutputPluginIds);
        if (rawBlockPlugin) {
          this.options.log.warn(
            { sessionId: turn.sessionId, taskId: turn.taskId, pluginId: rawBlockPlugin.id, ...threadOutcomeOpt() },
            '最终回答末尾交互插件 XML 解析失败，已降级为纯文本；请检查 Agent 输出格式'
          );
        }
      }

      // 2.5 SuperAgent `orchestratorReplyMode === 'final_only'`：本波次仍有在途子任务且未触发 needs_user/交互卡时，暂不推送中间督办文本，等待所有子任务验收完毕汇总结论再推送。
      if (this.shouldDeferFinalOnlySupervision(turn, state, Boolean(extractedPlugin)) && !turn.cardMessageId) {
        this.cleanupTurn(turn);
        this.markTerminalSynced(taskId);
        return { action: 'skipped', reason: 'orchestrator_final_only_pending' };
      }

      const service = await this.options.resolveService(turn.target.appId);
      const elapsedSeconds = event.durationMs !== undefined
        ? Math.max(0, event.durationMs / 1_000)
        : Math.max(0, (this.nowMs() - turn.startedAt) / 1_000);

      // 3. 静默回复模式（quietReply: true 或 SuperAgent deliveryFormat === 'agent_text'）：仅最终回复以纯文本直发原绑定位置（话题绑定则回复回原话题）
      if (this.effectiveQuietReplyFor(turn)) {
        const prose = extractedPlugin ? extractedPlugin.proseText : redactedFinalText;
        if (!prose.trim() && extractedPlugin && state === 'completed') {
          let pluginMsgId: string | undefined;
          try {
            pluginMsgId = await this.pushTrailingOutputPluginCard({
              service,
              turn,
              pluginId: extractedPlugin.pluginId,
              spec: extractedPlugin.spec
            });
          } catch (error) {
            this.options.log.warn({ error, sessionId: turn.sessionId, pluginId: extractedPlugin.pluginId, ...threadOutcomeOpt() }, '静默同步推送飞书交互插件卡片失败');
            if (isThreadScopedTarget(turn.target)) throw error;
            pluginMsgId = undefined;
          }
          this.cleanupTurn(turn);
          this.markTerminalSynced(taskId);
          return pluginMsgId
            ? { action: 'synced_card', messageId: pluginMsgId, category: turn.source.category, chatId: turn.target.chatId, appId: turn.target.appId, chatType: turn.target.chatType, bindingKind: turn.target.kind, ...threadOutcomeOpt() }
            : { action: 'skipped', reason: 'plugin_card_only' };
        }
        const text = this.formatQuietText({
          source: turn.source,
          taskName: turn.taskName,
          body: prose.length > 6_000 ? `${prose.slice(0, 5_999)}…` : prose,
          state,
          ...(redactedError ? { error: redactedError } : {})
        });
        const idempotencyKey = `tsync_q_${turn.taskId}_${state}`.slice(0, 50);
        if (isThreadScopedTarget(turn.target)) {
          if (typeof service.replyText !== 'function') {
            throw new LarkServiceError(
              'LARK_THREAD_REPLY_UNSUPPORTED',
              `Lark service for ${turn.target.appId} does not support replyText() for thread-scoped text sync`,
              500,
              { appId: turn.target.appId, chatId: turn.target.chatId, ...threadOutcomeOpt() }
            );
          }
          await this.resolveReplyAnchor(service, turn.target);
        }
        let sentMessageId = '';
        let lastError: unknown;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const sent = await this.deliverText({ service, target: turn.target, text, idempotencyKey });
            sentMessageId = sent.messageId;
            if (state === 'completed') {
              this.options.turnTracker.trackBotMessage({
                messageId: sent.messageId,
                appId: turn.target.appId,
                sessionId: turn.sessionId,
                chatId: turn.target.chatId,
                chatType: turn.target.chatType,
                ...(turn.target.threadId ? { threadId: turn.target.threadId } : {}),
                ...(turn.target.replyMessageId ? { replyToMessageId: turn.target.replyMessageId } : {}),
                ...(isThreadScopedTarget(turn.target) ? { replyInThread: true } : {}),
                kind: 'sync_text',
                confirmable: true
              });
            } else {
              this.options.turnTracker.markOutboundMessage(sent.messageId);
            }
            lastError = undefined;
            break;
          } catch (error) {
            lastError = error;
            if (attempt < 3) {
              const delay = isLarkMessageRateLimit(error) ? larkRateLimitBackoffMs(attempt) : attempt * 500;
              await new Promise(resolve => setTimeout(resolve, Math.min(delay, 5_000)));
            }
          }
        }
        if (lastError !== undefined) throw lastError;
        if (extractedPlugin) {
          await this.pushTrailingOutputPluginCard({
            service,
            turn,
            pluginId: extractedPlugin.pluginId,
            spec: extractedPlugin.spec
          }).catch(error => {
            this.options.log.warn({ error, sessionId: turn.sessionId, pluginId: extractedPlugin.pluginId, ...threadOutcomeOpt() }, '静默同步附加推送飞书交互插件卡片失败');
          });
        }
        this.cleanupTurn(turn);
        this.markTerminalSynced(taskId);
        return {
          action: 'synced_text',
          messageId: sentMessageId,
          category: turn.source.category,
          chatId: turn.target.chatId,
          appId: turn.target.appId,
          chatType: turn.target.chatType,
          bindingKind: turn.target.kind,
          ...threadOutcomeOpt()
        };
      }

      // 4. Trace 卡片模式（quietReply: false）：复用机器人既有卡片样式发往/更新原绑定位置（话题绑定则严格回复回原话题）
      let renderEvents = turn.events.map(item => sanitizeEventForSync(item, secrets));
      const hasAssistantTextInEvents = Boolean(pickFinalAssistantText(renderEvents));
      if (!hasAssistantTextInEvents && redactedFinalText.trim()) {
        renderEvents = [
          ...renderEvents,
          {
            id: `tsync-text-${turn.taskId}`,
            sessionId: turn.sessionId,
            sequence: Number.MAX_SAFE_INTEGER - 1,
            type: 'text',
            timestamp: event.timestamp,
            data: { role: 'assistant', text: redactedFinalText }
          }
        ];
      }
      if (state === 'failed' && redactedError && !renderEvents.some(item => item.type === 'error')) {
        renderEvents = [
          ...renderEvents,
          {
            id: `tsync-err-${turn.taskId}`,
            sessionId: turn.sessionId,
            sequence: Number.MAX_SAFE_INTEGER,
            type: 'error',
            timestamp: event.timestamp,
            data: { message: redactedError }
          }
        ];
      }

      const interruptedByRestart = state === 'interrupted' && event.interruptIntent === 'daemon_restart';
      const elements = boundLarkCardElements(renderLarkCardElements(renderEvents, turn.botConfig, state === 'completed', false, {
        ...(interruptedByRestart ? { interruptedByRestart: true } : {}),
        outputPluginRegistry: this.pluginRegistry,
        enabledOutputPluginIds,
        larkPluginAdapters: this.larkPluginAdapters
      }));

      const mentionOpenId = await this.resolveMentionForTurn(turn, service);
      const mentionOpt = mentionOpenId ? { mentionOpenId } : {};

      let finalMessageId: string;
      if (turn.cardMessageId) {
        turn.pendingUpdate = {
          terminal: true,
          completed: state === 'completed',
          input: {
            messageId: turn.cardMessageId,
            state,
            readOnly: true,
            sourceBadge: sourceBadgeOf(turn.source),
            ...mentionOpt,
            taskId: turn.taskId,
            taskName: turn.taskName,
            elapsedSeconds,
            sessionId: turn.sessionId,
            ...(turn.botConfig.webBaseUrl ? { webBaseUrl: turn.botConfig.webBaseUrl } : {}),
            elements
          }
        };
        await this.flushCardUpdates(turn, service);
        finalMessageId = turn.cardMessageId;
      } else {
        const terminalRunningTasks = await this.runningTasksFor(turn.sessionId, turn.sessionSource ?? event.sessionSource);
        const sent = await this.deliverCard({
          service,
          target: turn.target,
          card: {
            state,
            readOnly: true,
            sourceBadge: sourceBadgeOf(turn.source),
            ...mentionOpt,
            taskId: turn.taskId,
            taskName: turn.taskName,
            elapsedSeconds,
            sessionId: turn.sessionId,
            ...(turn.botConfig.webBaseUrl ? { webBaseUrl: turn.botConfig.webBaseUrl } : {}),
            ...(terminalRunningTasks.length ? { runningTasks: terminalRunningTasks } : {}),
            elements
          },
          idempotencyKey: `tsync_${turn.taskId}_${state}`.slice(0, 50)
        });
        finalMessageId = sent.messageId;
        this.options.turnTracker.markOutboundMessage(sent.messageId);
      }

      if (state === 'completed' && finalMessageId) {
        this.options.turnTracker.trackBotMessage({
          messageId: finalMessageId,
          appId: turn.target.appId,
          sessionId: turn.sessionId,
          chatId: turn.target.chatId,
          chatType: turn.target.chatType,
          ...(turn.target.threadId ? { threadId: turn.target.threadId } : {}),
          ...(turn.target.replyMessageId ? { replyToMessageId: turn.target.replyMessageId } : {}),
          ...(isThreadScopedTarget(turn.target) ? { replyInThread: true } : {}),
          kind: 'sync_card',
          confirmable: true
        });
      }

      if (extractedPlugin) {
        await this.pushTrailingOutputPluginCard({
          service,
          turn,
          pluginId: extractedPlugin.pluginId,
          spec: extractedPlugin.spec
        }).catch(error => {
          this.options.log.warn({ error, sessionId: turn.sessionId, pluginId: extractedPlugin.pluginId, ...threadOutcomeOpt() }, '同步轮次附加推送飞书交互插件卡片失败');
        });
      }

      this.cleanupTurn(turn);
      this.markTerminalSynced(taskId);
      return {
        action: 'synced_card',
        messageId: finalMessageId,
        category: turn.source.category,
        chatId: turn.target.chatId,
        appId: turn.target.appId,
        chatType: turn.target.chatType,
        bindingKind: turn.target.kind,
        ...threadOutcomeOpt()
      };
    } catch (error) {
      this.cleanupTurn(turn);
      throw error;
    }
  }
}
