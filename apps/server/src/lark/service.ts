import { abortable } from '../abortable.js';
import { readFile } from 'node:fs/promises';
import {
  classifyLarkAllowlistEntry,
  formatInteractionSourceBadge,
  formatLarkAllowlistInvalidReason,
  normalizeLarkAllowlistEntryKey,
  normalizeLarkAllowlistNameKey,
  tShared,
  type Locale
} from '@agent-dock/agent-dock-shared';
import { degradeMarkdownForLark } from './output-plugins/gen-ui-degrade.js';
import { sleep } from '../daemon/time.js';
import { getActiveServerLocale } from '../locale-service.js';
import { webAccessSessionToken } from '../web-access.js';
import {
  createClientAssertionProvider,
  exchangeClientAssertionForTenantToken,
  LarkServiceError,
  normalizeLarkClientAssertionConfig,
  normalizeLarkEndpointUrl,
  resolveLarkAuthMode,
  resolveOauthBaseUrl,
  type LarkAuthMode,
  type LarkClientAssertionConfig,
  type LarkClientAssertionConfigInput,
  type LarkClientAssertionProvider
} from './auth.js';
import {
  buildLarkCompactCardBody,
  buildLarkCompactCardHeader
} from './card-layout.js';
import {
  buildLarkMentionElement,
  cardHasLarkMention,
  LARK_CARD_MENTION_ELEMENT_ID,
  normalizeLarkMentionOpenId,
  withLarkCardMention
} from './mention.js';
import {
  buildLarkRunningTasksElement,
  withLarkCardRunningTasks,
  createMainSessionRunningTasksProvider,
  createSessionRunningTasksProvider,
  resolveRunningTasksSafely,
  LARK_RUNNING_TASKS_ELEMENT_ID,
  LARK_RUNNING_TASKS_COLLAPSE_THRESHOLD,
  type LarkRunningTask,
  type LarkRunningTasksProvider
} from './running-tasks.js';

export {
  LarkServiceError,
  buildLarkMentionElement,
  cardHasLarkMention,
  LARK_CARD_MENTION_ELEMENT_ID,
  normalizeLarkMentionOpenId,
  withLarkCardMention,
  buildLarkRunningTasksElement,
  withLarkCardRunningTasks,
  createMainSessionRunningTasksProvider,
  createSessionRunningTasksProvider,
  resolveRunningTasksSafely,
  LARK_RUNNING_TASKS_ELEMENT_ID,
  LARK_RUNNING_TASKS_COLLAPSE_THRESHOLD,
  type LarkRunningTask,
  type LarkRunningTasksProvider
};

export const larkCardStates = ['queued', 'running', 'completed', 'failed', 'interrupted', 'steered'] as const;
export type LarkCardState = (typeof larkCardStates)[number];
export const larkReceiveIdTypes = ['open_id', 'union_id', 'user_id', 'email', 'chat_id'] as const;
export type LarkReceiveIdType = (typeof larkReceiveIdTypes)[number];

export type LarkCardActionButton = {
  action: string;
  label: string;
  style?: 'primary' | 'default' | 'danger';
  elementId?: string;
};

export type LarkCardSourceBadgeColor =
  | 'purple'
  | 'blue'
  | 'turquoise'
  | 'indigo'
  | 'violet'
  | 'orange'
  | 'neutral'
  | 'wathet'
  | 'green'
  | 'yellow'
  | 'red'
  | 'carmine'
  | 'lime'
  | 'grey';

export interface LarkCardSourceBadge {
  label: string;
  color?: LarkCardSourceBadgeColor;
}

export type LarkOriginBadgeVariant = 'default' | 'regex' | 'sideChat' | 'cardReply' | 'emoji';

/** 构造飞书发起/触发轮次的统一来源徽标（青绿品牌色 + 胶囊内嵌 🕊️，与小猫督办/网页同步完全视觉对齐，随服务端语言自动切换中英文）。 */
export function buildLarkOriginSourceBadge(
  locale: Locale = getActiveServerLocale(),
  variant: LarkOriginBadgeVariant = 'default'
): LarkCardSourceBadge {
  const key = variant === 'regex'
    ? 'lark.sync.badge.larkRegex'
    : variant === 'sideChat'
      ? 'lark.sync.badge.larkSideChat'
      : variant === 'cardReply'
        ? 'lark.sync.badge.larkCardReply'
        : variant === 'emoji'
          ? 'lark.sync.badge.emoji'
          : 'lark.sync.badge.lark';
  return {
    label: tShared(locale, key),
    color: 'turquoise'
  };
}

/** 构造交互卡片响应/决策来源徽标（🕊️ 飞书 / 💻 网页端 / 🐾 小猫代答 / 🔄 自动恢复）。 */
export function buildInteractionSourceLarkBadge(
  source: 'web' | 'lark' | 'assistant' | 'auto',
  locale: Locale = getActiveServerLocale(),
  options: { responderName?: string } = {}
): LarkCardSourceBadge {
  if (source === 'lark') {
    return {
      label: `🕊️ ${tShared(locale, 'source.lark')}`,
      color: 'turquoise'
    };
  }
  if (source === 'assistant') {
    return {
      label: formatInteractionSourceBadge('assistant', locale, { responderName: options.responderName, variant: 'lark' }),
      color: 'purple'
    };
  }
  if (source === 'auto') {
    return {
      label: `🔄 ${tShared(locale, 'source.auto')}`,
      color: 'wathet'
    };
  }
  return {
    label: `💻 ${tShared(locale, 'source.web')}`,
    color: 'blue'
  };
}

/** 构造 CLI 直接发卡来源徽标。 */
export function buildLarkCliSourceBadge(locale: Locale = getActiveServerLocale()): LarkCardSourceBadge {
  return {
    label: tShared(locale, 'lark.sync.badge.cli'),
    color: 'indigo'
  };
}

/** 构造 HTTP API 直接发卡来源徽标。 */
export function buildLarkApiSourceBadge(locale: Locale = getActiveServerLocale()): LarkCardSourceBadge {
  return {
    label: tShared(locale, 'lark.sync.badge.api'),
    color: 'indigo'
  };
}

/** 构造交互卡片（或预览卡）未显式传入来源时的默认来源徽标。 */
export function buildLarkInteractiveDefaultSourceBadge(
  locale: Locale = getActiveServerLocale(),
  previewMode = false
): LarkCardSourceBadge {
  return previewMode
    ? { label: tShared(locale, 'lark.card.badge.preview'), color: 'wathet' }
    : { label: tShared(locale, 'lark.card.badge.interactive'), color: 'blue' };
}

/** 构造系统/会话通知卡片的来源徽标（按会话来源区分 🕊️ 飞书会话通知 / 🐾 小猫提醒 / 🔔 系统通知）。 */
export function buildLarkNotificationSourceBadge(
  sessionSource?: string,
  locale: Locale = getActiveServerLocale()
): LarkCardSourceBadge {
  if (sessionSource === 'lark') {
    return {
      label: tShared(locale, 'lark.card.badge.notifyLark'),
      color: 'turquoise'
    };
  }
  if (sessionSource === 'assistant-main') {
    return {
      label: tShared(locale, 'lark.card.badge.notifyCompanion'),
      color: 'purple'
    };
  }
  return {
    label: tShared(locale, 'lark.card.badge.notifySystem'),
    color: 'blue'
  };
}

function normalizeTextTagColor(color: LarkCardSourceBadgeColor | undefined): string {
  if (!color) return 'blue';
  // 飞书卡片 Schema 2.0 <text_tag> 灰色枚举值为 neutral，而非 grey。
  return color === 'grey' ? 'neutral' : color;
}

/**
 * 构造飞书卡片 Schema 2.0 统一的顶部来源徽标元素（`element_id: 'task_source_badge'`）。
 * 所有来源统一采用内嵌 emoji 的 `<text_tag>` 胶囊样式，不外挂 `div.icon`，保证视觉整齐协调且零额外上传开销。
 */
export function buildLarkSourceBadgeElement(
  badge: LarkCardSourceBadge,
  options: { note?: string; margin?: string; elementId?: string } = {}
): Record<string, unknown> | undefined {
  const label = badge.label?.trim();
  if (!label) return undefined;
  const escapeInline = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const tag = `<text_tag color='${normalizeTextTagColor(badge.color)}'>${escapeInline(label)}</text_tag>`;
  const note = options.note?.replace(/\s+/g, ' ').trim();
  return {
    tag: 'div',
    element_id: options.elementId ?? 'task_source_badge',
    width: 'fill',
    margin: options.margin ?? '0px 0px 4px 0px',
    text: {
      tag: 'lark_md',
      content: note ? `${tag}　<font color='grey'>${escapeInline(note)}</font>` : tag,
      text_size: 'notation'
    }
  };
}

/**
 * 将 `sourceBadge` 幂等注入任意 Schema 2.0 交互卡片的 body 顶部：
 * 若卡片已包含 `task_source_badge` 则直接返回原卡片，绝不重复叠放两个 Tag。
 */
export function withLarkCardSourceBadge(
  card: Record<string, unknown>,
  badge: LarkCardSourceBadge | undefined,
  options: { note?: string } = {}
): Record<string, unknown> {
  if (!badge?.label?.trim()) return card;
  const body = card.body as { elements?: Array<Record<string, unknown>> } | undefined;
  if (!body || !Array.isArray(body.elements)) return card;
  if (body.elements.some(el => el?.element_id === 'task_source_badge')) return card;
  const el = buildLarkSourceBadgeElement(badge, { note: options.note, margin: '0px' });
  if (!el) return card;
  return {
    ...card,
    body: {
      ...body,
      elements: [el, ...body.elements]
    }
  };
}

/**
 * 确保飞书 Schema 2.0 交互卡片显式声明 `schema: '2.0'` 与 `config.update_multi: true`，
 * 保证经由 `card.action.trigger` 同步返回或 `PATCH /im/v1/messages/:id` 更新时对群内全员生效。
 */
export function ensureLarkCardUpdateMulti(card: Record<string, unknown>): Record<string, unknown> {
  const rawConfig = card.config && typeof card.config === 'object' && !Array.isArray(card.config)
    ? card.config as Record<string, unknown>
    : {};
  if (card.schema === '2.0' && rawConfig.update_multi === true) {
    return card;
  }
  return {
    ...card,
    schema: typeof card.schema === 'string' && card.schema.trim() ? card.schema : '2.0',
    config: {
      ...rawConfig,
      update_multi: true
    }
  };
}

/** 判断飞书卡片更新/发送报错是否属于卡片 Schema 或内容审核拒收（可尝试极简锁定卡兜底）。 */
export function isLarkInteractiveCardSchemaError(error: unknown): boolean {
  if (!(error instanceof LarkServiceError)) return false;
  const code = Number(error.details?.upstreamCode);
  if (!Number.isFinite(code)) return false;
  return code === 230025 || code === 230028 || code === 230099 || (code >= 200600 && code < 201000);
}

/** 提取结构化飞书错误诊断字段（绝不泄露 token / secret），便于日志排障与告警聚合。 */
export function extractLarkErrorTelemetry(error: unknown): Record<string, unknown> {
  if (error instanceof LarkServiceError) {
    return {
      errorCode: error.code,
      errorMessage: error.message,
      statusCode: error.statusCode,
      ...(error.details?.upstreamCode !== undefined ? { upstreamCode: error.details.upstreamCode } : {}),
      ...(error.details?.httpStatus !== undefined ? { httpStatus: error.details.httpStatus } : {})
    };
  }
  return {
    errorMessage: error instanceof Error ? error.message : String(error)
  };
}

/**
 * 可靠更新飞书交互卡片：
 * - 遇到瞬时网络/5xx 或飞书限频（230020）自动有限次退避重试；
 * - 遇到不可更新错误（230012/230030）立即停止，不做无意义重试；
 * - 遇到 Schema/内容审核拒收（230025/230028/230099/2006xx）且调用方提供 `fallbackCard` 时自动降级重试一次；
 * - 所有失败均携带结构化 `upstreamCode` / `httpStatus` 供日志观测。
 */
export async function updateInteractiveCardWithRetry(input: {
  service: Pick<LarkCardService, 'updateInteractiveCard'>;
  messageId: string;
  card: Record<string, unknown>;
  sourceBadge?: LarkCardSourceBadge;
  mentionOpenId?: string;
  fallbackCard?: () => Record<string, unknown>;
  maxAttempts?: number;
  baseDelayMs?: number;
  onRetryWarning?: (details: Record<string, unknown>) => void;
}): Promise<{ ok: true; usedFallback: boolean } | { ok: false; error: unknown; telemetry: Record<string, unknown> }> {
  const maxAttempts = Math.max(1, input.maxAttempts ?? 3);
  const baseDelayMs = Math.max(0, input.baseDelayMs ?? 300);
  const prepareCard = (raw: Record<string, unknown>) => {
    const withBadge = input.sourceBadge ? withLarkCardSourceBadge(raw, input.sourceBadge) : raw;
    const withMention = input.mentionOpenId ? withLarkCardMention(withBadge, input.mentionOpenId) : withBadge;
    return ensureLarkCardUpdateMulti(withMention);
  };
  const preparedCard = prepareCard(input.card);

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await input.service.updateInteractiveCard({
        messageId: input.messageId,
        card: preparedCard,
        ...(input.sourceBadge ? { sourceBadge: input.sourceBadge } : {}),
        ...(input.mentionOpenId ? { mentionOpenId: input.mentionOpenId } : {})
      });
      return { ok: true, usedFallback: false };
    } catch (error) {
      lastError = error;
      const upstreamCode = error instanceof LarkServiceError ? Number(error.details?.upstreamCode) : undefined;
      const httpStatus = error instanceof LarkServiceError ? Number(error.details?.httpStatus) : undefined;
      const unupdatable = upstreamCode === 230012 || upstreamCode === 230030;
      if (unupdatable) break;

      if (isLarkInteractiveCardSchemaError(error)) {
        if (input.fallbackCard) {
          try {
            const rawFallback = input.fallbackCard();
            const fallbackPrepared = prepareCard(rawFallback);
            await input.service.updateInteractiveCard({
              messageId: input.messageId,
              card: fallbackPrepared,
              ...(input.sourceBadge ? { sourceBadge: input.sourceBadge } : {}),
              ...(input.mentionOpenId ? { mentionOpenId: input.mentionOpenId } : {})
            });
            return { ok: true, usedFallback: true };
          } catch (fallbackError) {
            lastError = fallbackError;
          }
        }
        break;
      }

      const isRateLimit = upstreamCode === 230020;
      const isTransient = isRateLimit
        || (error instanceof LarkServiceError && (error.code === 'LARK_TIMEOUT' || error.code === 'LARK_NETWORK_ERROR'))
        || (httpStatus !== undefined && httpStatus >= 500 && httpStatus < 600)
        || !(error instanceof LarkServiceError);

      if (!isTransient || attempt >= maxAttempts) {
        break;
      }

      input.onRetryWarning?.({
        messageId: input.messageId,
        attempt,
        maxAttempts,
        ...extractLarkErrorTelemetry(error)
      });
      const delayMs = baseDelayMs === 0
        ? 0
        : isRateLimit
          ? Math.min(10_000, Math.max(baseDelayMs, 1_000) * attempt)
          : baseDelayMs * attempt;
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  return {
    ok: false,
    error: lastError,
    telemetry: extractLarkErrorTelemetry(lastError)
  };
}

export interface LarkCardInput {
  agentName?: string;
  state?: LarkCardState;
  taskName?: string;
  /** 可选轻巧来源徽标（如「🐾 小猫督办」「💻 网页同步」「⏰ 定时任务」），用于绑定群同步卡片顶部标注。 */
  sourceBadge?: LarkCardSourceBadge;
  /** 可选：卡片顶部要精确 @ 提醒的人类用户 open_id（ou_*），流式更新全程保持唯一不重复堆叠。 */
  mentionOpenId?: string;
  taskId?: string;
  sessionId?: string;
  webBaseUrl?: string;
  elapsedSeconds?: number;
  markdown?: string;
  elements?: Array<Record<string, unknown>>;
  retryable?: boolean;
  loadingImageKey?: string;
  idempotencyKey?: string;
  readOnly?: boolean;
  /** 显式覆盖卡片操作按钮；传空数组表示不渲染任何按钮。 */
  actions?: LarkCardActionButton[];
  /** 可选语言覆盖（未传时读取服务端持久化有效语言）。 */
  locale?: Locale;
  /** 可选：主会话当前时刻在途进行中的任务快照（纯程序性附加；非主会话或空数组时不渲染）。 */
  runningTasks?: readonly LarkRunningTask[];
}
export interface LarkSendInput extends LarkCardInput { receiveId?: string; receiveIdType?: LarkReceiveIdType; chatId?: string }
export interface LarkReplyInput extends LarkCardInput { messageId: string; replyInThread?: boolean }
export interface LarkUpdateInput extends LarkCardInput { messageId: string }
export interface LarkMessageResult { messageId: string; chatId?: string; threadId?: string; rootId?: string }
export interface LarkReactionResult { messageId: string; reactionId: string; emojiType: string }
export interface LarkBotInfo { appName: string; openId: string; avatarUrl?: string; activateStatus?: number }
export interface LarkIdentityResolutionCheck { verified: true; sampleOpenId: string; sampleName: string; sampleEmails: string[] }
export interface LarkMessageResourceResult { data: Uint8Array; contentType?: string }
export type LarkChatMemberType = 'user' | 'bot';
export interface LarkChatMember {
  memberId: string;
  memberIdType?: string;
  memberType: LarkChatMemberType;
  name: string;
  tenantKey?: string;
  appId?: string;
  openId?: string;
}
export interface LarkChatMembersInput {
  chatId: string;
  memberTypes?: LarkChatMemberType[];
  pageSize?: number;
  pageToken?: string;
}
export interface LarkChatMembersResult {
  items: LarkChatMember[];
  hasMore: boolean;
  pageToken?: string;
  memberTotal?: number;
  securityLimit?: number;
  securityLimited: boolean;
}
export interface LarkChat {
  chatId: string;
  name: string;
  description?: string;
  avatar?: string;
  ownerId?: string;
  external: boolean;
  chatMode?: string;
  chatStatus?: string;
}
export interface LarkChatsResult {
  items: LarkChat[];
  hasMore: boolean;
  pageToken?: string;
}
export interface LarkResolvedUser { openId: string; name: string }
export interface LarkAllowlistCandidate {
  openId: string;
  name: string;
  chatNames: string[];
}
export type LarkAllowlistEntryResolutionStatus =
  | 'matched'
  | 'direct_open_id'
  | 'not_found'
  | 'ambiguous'
  | 'invalid';
export interface LarkAllowlistEntryResolution {
  input: string;
  status: LarkAllowlistEntryResolutionStatus;
  user?: LarkResolvedUser;
  chatNames?: string[];
  candidates?: LarkAllowlistCandidate[];
  reason?: string;
}
export interface LarkResolveChatUsersDetailedResult {
  resolved: LarkResolvedUser[];
  entries: LarkAllowlistEntryResolution[];
  missing: string[];
  ambiguous: Array<{ name: string; candidates: LarkAllowlistCandidate[] }>;
  scannedChats: number;
  scannedMembers: number;
  truncatedChats: string[];
}
export interface LarkVisibleMember {
  openId: string;
  name: string;
  memberType: LarkChatMemberType;
  chatNames: string[];
}
export interface LarkSearchVisibleMembersResult {
  users: LarkVisibleMember[];
  scannedChats: number;
  scannedMembers: number;
  truncatedChats: string[];
}
export interface LarkChatMessageSender { id?: string; idType?: string; type?: string; tenantKey?: string; name?: string }
export interface LarkChatMessageMention { id?: string; idType?: string; key?: string; name?: string; tenantKey?: string }
export interface LarkChatMessage {
  messageId: string;
  chatId?: string;
  messageType: string;
  createTime: string;
  updateTime?: string;
  sender: LarkChatMessageSender;
  rawContent: string;
  mentions: LarkChatMessageMention[];
  deleted: boolean;
  updated: boolean;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  /** 合并转发消息中，上一层级的消息 ID，仅在合并转发场景会有返回值。 */
  upperMessageId?: string;
}
export interface LarkChatMessagesInput {
  chatId?: string;
  /** 传入 threadId 时按话题拉取消息（container_id_type=thread），否则按群拉取。 */
  threadId?: string;
  order?: 'asc' | 'desc';
  pageSize?: number;
  pageToken?: string;
  startTime?: number;
  endTime?: number;
}
export interface LarkChatMessagesResult { items: LarkChatMessage[]; hasMore: boolean; pageToken?: string }
export interface LarkTextMessageInput { text: string; idempotencyKey?: string }
export interface LarkSendTextInput extends LarkTextMessageInput {
  chatId?: string;
  receiveId?: string;
  receiveIdType?: LarkReceiveIdType;
}
export interface LarkReplyTextInput extends LarkTextMessageInput { messageId: string; replyInThread?: boolean }

export interface LarkBotConfig {
  appId: string;
  authMode?: LarkAuthMode;
  appSecret?: string;
  clientAssertion?: LarkClientAssertionConfig;
  clientAssertionProvider?: LarkClientAssertionProvider;
  domain?: string;
  oauthBaseUrl?: string;
  defaultReceiveId?: string;
  defaultReceiveIdType: LarkReceiveIdType;
  defaultAgentName: string;
  baseUrl: string;
}
export interface LarkBotConfigInput {
  appId?: string;
  authMode?: LarkAuthMode;
  appSecret?: string;
  clientAssertion?: LarkClientAssertionConfigInput | LarkClientAssertionConfig;
  clientAssertionProvider?: LarkClientAssertionProvider;
  domain?: string;
  oauthBaseUrl?: string;
  receiveId?: string;
  chatId?: string;
  receiveIdType?: LarkReceiveIdType;
  agentName?: string;
  baseUrl?: string;
}

export interface LarkConfigurationStatus {
  configured: boolean;
  listening: false;
  missing: string[];
  defaultReceiveIdConfigured: boolean;
  defaultReceiveIdType: LarkReceiveIdType;
  defaultAgentName: string;
  baseUrl: string;
}

const statePresentationColor = {
  queued: 'grey',
  running: 'wathet',
  completed: 'green',
  failed: 'yellow',
  interrupted: 'grey',
  steered: 'turquoise'
} as const;

function getStatePresentation(state: LarkCardState, locale: Locale) {
  const color = statePresentationColor[state];
  if (!color) return undefined;
  const titleKey = `lark.card.state.${state}` as const;
  return { title: tShared(locale, titleKey), color };
}
const elapsedLabel = (seconds: number) => {
  const value = Math.max(0, Math.floor(seconds));
  if (value < 60) return `${value}s`;
  const minutes = Math.floor(value / 60);
  const rest = value % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
};
export const larkCardSafeLimits = { bytes: 24 * 1024, components: 180 } as const;
export const larkCardSnapshotLimits = { bytes: 16 * 1024, components: 120 } as const;
const cardBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const cardComponents = (value: unknown): number => {
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + cardComponents(item), 0);
  if (!value || typeof value !== 'object') return 0;
  const record = value as Record<string, unknown>;
  return (typeof record.tag === 'string' ? 1 : 0) + Object.values(record).reduce<number>((sum, item) => sum + cardComponents(item), 0);
};

function isThinkingElementContent(content: unknown): boolean {
  return typeof content === 'string' && (content.includes('思考过程') || content.includes('**Thinking**'));
}

const escapeLarkMarkdownInline = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const balanceInlineBackticks = (line: string): string => {
  let count = 0;
  for (let i = 0; i < line.length; i++) if (line[i] === '`') count++;
  return count % 2 === 1 ? `${line}\`` : line;
};

/**
 * 将多行/多段文本安全渲染为飞书卡片 Schema 2.0 彩色 Markdown 行：
 * - 飞书 `<font color='...'>...</font>` 是行内段落语法，跨 `\n` / `\n\n` 包裹会在前段隐式闭合，
 *   导致后续段落末尾裸露孤立 `</font>`；
 * - 逐非空行转义 `<`/`>`/`&`、中和围栏与奇数反引号后再独立配对 `<font>`，彻底杜绝标签泄漏。
 */
export function formatLarkFontLines(
  rawText: string,
  color: string,
  options: { prefix?: string } = {}
): string {
  const prefix = options.prefix ?? '';
  const normalized = rawText.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return prefix.trimEnd();
  const lines = normalized.split('\n');
  let prefixed = false;
  return lines
    .map(rawLine => {
      if (!rawLine.trim()) return '';
      const safeLine = balanceInlineBackticks(escapeLarkMarkdownInline(rawLine.replaceAll('```', "'''")));
      const wrapped = `<font color='${color}'>${safeLine}</font>`;
      if (!prefixed) {
        prefixed = true;
        return prefix ? `${prefix}${wrapped}` : wrapped;
      }
      return wrapped;
    })
    .join('\n');
}

/**
 * 安全截断可能包含飞书 `<font>` / `<text_tag>` / 围栏代码块的 Markdown 文本：
 * - 不切裂 UTF-16 代理对，也不在 `<...` 标签中途腰斩；
 * - 自动为截断时尚未闭合的 `<font>` / `<text_tag>` 与围栏代码块补齐配对闭合标记。
 */
export function safeTruncateLarkMarkdown(text: string, limit: number, suffix = '…'): string {
  if (!text || text.length <= limit) return text;
  let cut = Math.max(1, limit);
  const prevCode = text.charCodeAt(cut - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && cut > 1) cut -= 1;
  let head = text.slice(0, cut);
  // 仅裁剪末尾被腰斩的 HTML/飞书标签片段（例如 `<font color='gr`、`</fo`），
  // 避免把正文中的普通比较符（例如 `if (x < 10)`）误当成未闭合标签一并砍掉。
  head = head.replace(/<\/?(?:[a-zA-Z][^>\n]{0,60})?$/, '');
  head = head.trimEnd();

  const openStack: Array<'font' | 'text_tag'> = [];
  const tagRe = /<\/?(font|text_tag)(?:\s[^>]*)?>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(head)) !== null) {
    const raw = match[0]!;
    const name = match[1]!.toLowerCase() as 'font' | 'text_tag';
    if (raw.startsWith('</')) {
      const idx = openStack.lastIndexOf(name);
      if (idx >= 0) openStack.splice(idx, 1);
    } else if (!raw.endsWith('/>')) {
      openStack.push(name);
    }
  }
  const fenceMatches = head.match(/^[ \t]{0,3}```/gm);
  const unclosedFence = Boolean(fenceMatches && fenceMatches.length % 2 === 1);
  const closingTags = [...openStack].reverse().map(tag => `</${tag}>`).join('');

  if (unclosedFence) {
    return `${head}\n\`\`\`${suffix ? `\n${suffix}` : ''}${closingTags}`;
  }
  return `${head}${suffix}${closingTags}`;
}

function extractOmittedGroupCount(elements: Array<Record<string, unknown>>): number {
  let total = 0;
  for (const el of elements) {
    if (el.element_id !== 'agentdock_snapshot_omission' && el.element_id !== 'agentdock_omission') continue;
    const content = typeof el.content === 'string' ? el.content : '';
    const matched = content.match(/\b(\d+)\b/) ?? content.match(/(\d+)/);
    if (matched) total += Number(matched[1]);
  }
  return total;
}

export function boundLarkCardElements(
  elements: Array<Record<string, unknown>>,
  locale: Locale = getActiveServerLocale()
): Array<Record<string, unknown>> {
  const withinLimits = (value: unknown) => cardBytes(value) <= larkCardSnapshotLimits.bytes
    && cardComponents(value) <= larkCardSnapshotLimits.components;
  const omissionNotice = (count: number) => ({
    tag: 'markdown', element_id: 'agentdock_snapshot_omission',
    content: `<font color='grey'>${tShared(locale, 'lark.card.omission.groups', { count })}</font>`,
    text_size: 'x-small', margin: '4px 0px'
  });
  const upsertOmissionNotice = (els: Array<Record<string, unknown>>, count: number) => {
    if (count <= 0) return;
    const notice = omissionNotice(count);
    const index = els.findIndex(element => element.element_id === 'agentdock_snapshot_omission');
    if (index >= 0) els[index] = notice;
    else {
      const firstGroup = els.findIndex(element => typeof element.element_id === 'string' && element.element_id.startsWith('trace_group_'));
      els.splice(firstGroup < 0 ? els.length : firstGroup, 0, notice);
    }
  };
  const stripGroupContent = (els: Array<Record<string, unknown>>, idx: number): boolean => {
    const group = els[idx] as Record<string, unknown>;
    const groupElements = Array.isArray(group.elements) ? group.elements as Array<Record<string, unknown>> : [];
    const thinkingIndex = groupElements.findIndex(el => isThinkingElementContent(el.content));
    if (thinkingIndex >= 0) {
      els[idx] = { ...group, elements: groupElements.filter((_, i) => i !== thinkingIndex) };
      return true;
    }
    const toolIndex = groupElements.findIndex(el => typeof el.element_id === 'string' && el.element_id.startsWith('trace_tool_') && Array.isArray(el.elements) && el.elements.length > 0);
    if (toolIndex >= 0) {
      const nextGroupElements = [...groupElements];
      nextGroupElements[toolIndex] = { ...groupElements[toolIndex], elements: [] };
      els[idx] = { ...group, elements: nextGroupElements };
      return true;
    }
    return false;
  };
  const mainElements = [...elements];
  let omittedGroups = 0;
  while (true) {
    const candidate = [...mainElements];
    if (withinLimits(candidate)) return candidate;
    const groupIndex = mainElements.findIndex(element => typeof element.element_id === 'string' && element.element_id.startsWith('trace_group_'));
    if (groupIndex < 0) {
      const fallbackText = String((mainElements.find(element => element.element_id === 'final_output') as any)?.content
        ?? (mainElements.find(element => element.tag === 'markdown') as any)?.content ?? tShared(locale, 'lark.card.omission.tooLong'));
      return [
        { tag: 'markdown', element_id: 'final_output', content: safeTruncateLarkMarkdown(fallbackText, 3_999, '…'), text_align: 'left', text_size: 'normal_v2', margin: '0px' },
        { tag: 'markdown', element_id: 'agentdock_snapshot_omission', content: `<font color='grey'>${tShared(locale, 'lark.card.omission.overflow')}</font>`, text_size: 'x-small', margin: '8px 0px 0px 0px' }
      ];
    }
    const group = mainElements[groupIndex] as Record<string, unknown>;
    const groupElements = Array.isArray(group.elements) ? group.elements as Array<Record<string, unknown>> : [];
    const remainingGroups = mainElements.filter(element => typeof element.element_id === 'string' && element.element_id.startsWith('trace_group_')).length;
    // 优先从最旧分组中剥离内容（思考过程、工具输入输出），保留分组结构；
    // 仅当分组已无内容可剥离时，才删除整个分组。
    if (remainingGroups > 1 && stripGroupContent(mainElements, groupIndex)) continue;
    // 只剩一个 trace 分组时，优先从分组内部移除最旧的子元素，保留最近的活动，避免整组被丢弃后用户什么都看不到。
    if (remainingGroups === 1 && groupElements.length > 1) {
      mainElements[groupIndex] = { ...group, elements: groupElements.slice(1) };
      continue;
    }
    mainElements.splice(groupIndex, 1);
    omittedGroups++;
    upsertOmissionNotice(mainElements, omittedGroups);
  }
}
const required = (value: string | undefined, name: string) => {
  const resolved = value?.trim();
  if (!resolved) throw new LarkServiceError('LARK_NOT_CONFIGURED', `Missing required configuration: ${name}`, 503);
  return resolved;
};

// 发送人姓名缓存：取到名字后按小时级缓存；取不到时只短暂缓存，避免权限补齐后长时间仍显示 open_id。
const userNameCacheTtlMs = 60 * 60 * 1000;
const emptyUserNameCacheTtlMs = 5 * 60 * 1000;

const imageMimeFromFilename = (filename: string) => {
  const ext = filename.toLowerCase().split('.').pop() || '';
  const mime: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml' };
  return mime[ext] ?? 'application/octet-stream';
};

// config.summary 是飞书会话列表/通知栏展示的卡片预览（纯文本，不渲染 markdown）。
// 终态也必须带：否则列表会一直停在最后一帧运行态摘要（“AgentDock · 执行中”）。
const summaryPreviewLength = 60;
function markdownToPlainPreview(raw: string | undefined): string {
  if (!raw) return '';
  const text = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<br\s*\/?>(?=[\s\S])/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^>+\s?/gm, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > summaryPreviewLength ? `${text.slice(0, summaryPreviewLength)}…` : text;
}

function receiveIdType(value: string | undefined): LarkReceiveIdType {
  const resolved = value?.trim() || 'email';
  if (!(larkReceiveIdTypes as readonly string[]).includes(resolved)) {
    throw new LarkServiceError('INVALID_RECEIVE_ID_TYPE', `Unsupported Lark receive ID type: ${resolved}`, 400);
  }
  return resolved as LarkReceiveIdType;
}

export function larkConfigurationStatus(env: NodeJS.ProcessEnv = process.env, input: LarkBotConfigInput = {}): LarkConfigurationStatus {
  const defaultChatId = input.chatId?.trim() || env.LARK_CHAT_ID?.trim();
  const authMode: LarkAuthMode = input.clientAssertionProvider
    ? 'client_assertion'
    : resolveLarkAuthMode(input.authMode);
  const missing = [
    !input.appId?.trim() && !env.LARK_APP_ID?.trim() ? 'LARK_APP_ID' : undefined,
    authMode === 'client_assertion'
      ? (!input.clientAssertionProvider && !input.clientAssertion ? 'LARK_CLIENT_ASSERTION' : undefined)
      : (!input.appSecret?.trim() && !env.LARK_APP_SECRET?.trim() ? 'LARK_APP_SECRET' : undefined)
  ].filter((name): name is string => Boolean(name));
  return {
    configured: missing.length === 0,
    listening: false,
    missing,
    defaultReceiveIdConfigured: Boolean(defaultChatId || input.receiveId?.trim() || env.LARK_RECEIVE_ID?.trim()),
    defaultReceiveIdType: defaultChatId ? 'chat_id' : receiveIdType(input.receiveIdType ?? env.LARK_RECEIVE_ID_TYPE),
    defaultAgentName: input.agentName?.trim() || env.LARK_AGENT_NAME?.trim() || 'AgentDock',
    baseUrl: (input.baseUrl?.trim() || input.domain?.trim() || env.LARK_OPEN_API_BASE_URL?.trim() || 'https://open.feishu.cn').replace(/\/$/, '')
  };
}

export function loadLarkBotConfig(env: NodeJS.ProcessEnv = process.env, input: LarkBotConfigInput = {}): LarkBotConfig {
  const status = larkConfigurationStatus(env, input);
  const appId = required(input.appId ?? env.LARK_APP_ID, 'LARK_APP_ID or appId');
  const authMode: LarkAuthMode = input.clientAssertionProvider
    ? 'client_assertion'
    : resolveLarkAuthMode(input.authMode);
  const domain = input.domain !== undefined ? normalizeLarkEndpointUrl(input.domain, 'domain') : undefined;
  const oauthBaseUrl = input.oauthBaseUrl !== undefined ? normalizeLarkEndpointUrl(input.oauthBaseUrl, 'oauthBaseUrl') : undefined;
  const baseUrl = (input.baseUrl?.trim() || domain || env.LARK_OPEN_API_BASE_URL?.trim() || 'https://open.feishu.cn').replace(/\/$/, '');

  if (authMode === 'client_assertion') {
    const clientAssertion = input.clientAssertion
      ? normalizeLarkClientAssertionConfig(input.clientAssertion)
      : undefined;
    if (!input.clientAssertionProvider && !clientAssertion) {
      throw new LarkServiceError('MISSING_LARK_CONFIG', 'Missing required Lark client assertion configuration', 400);
    }
    resolveOauthBaseUrl({ domain: baseUrl, oauthBaseUrl });
    return {
      appId,
      authMode,
      ...(input.appSecret?.trim() ? { appSecret: input.appSecret.trim() } : {}),
      ...(clientAssertion ? { clientAssertion } : {}),
      ...(input.clientAssertionProvider ? { clientAssertionProvider: input.clientAssertionProvider } : {}),
      ...(domain ? { domain } : {}),
      ...(oauthBaseUrl ? { oauthBaseUrl } : {}),
      defaultReceiveId: input.chatId?.trim() || env.LARK_CHAT_ID?.trim() || input.receiveId?.trim() || env.LARK_RECEIVE_ID?.trim() || undefined,
      defaultReceiveIdType: status.defaultReceiveIdType,
      defaultAgentName: status.defaultAgentName,
      baseUrl
    };
  }

  return {
    appId,
    authMode: 'app_secret',
    appSecret: required(input.appSecret ?? env.LARK_APP_SECRET, 'LARK_APP_SECRET or appSecret'),
    ...(domain ? { domain } : {}),
    ...(oauthBaseUrl ? { oauthBaseUrl } : {}),
    defaultReceiveId: input.chatId?.trim() || env.LARK_CHAT_ID?.trim() || input.receiveId?.trim() || env.LARK_RECEIVE_ID?.trim() || undefined,
    defaultReceiveIdType: status.defaultReceiveIdType,
    defaultAgentName: status.defaultAgentName,
    baseUrl
  };
}

export function buildLarkCard(input: LarkCardInput = {}) {
  const locale = input.locale ?? getActiveServerLocale();
  const state = input.state ?? 'running';
  const presentation = getStatePresentation(state, locale);
  if (!presentation) throw new LarkServiceError('INVALID_CARD_STATE', `Unsupported Lark card state: ${String(state)}`, 400);
  const taskName = input.taskName?.trim() || 'AgentDock';
  const taskId = String(input.taskId ?? Date.now()).trim();
  const elapsedSeconds = Number(input.elapsedSeconds ?? 0);
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) throw new LarkServiceError('INVALID_ELAPSED_SECONDS', 'elapsedSeconds must be a non-negative number', 400);
  const content = input.markdown !== undefined
    ? String(input.markdown)
    : state === 'completed'
      ? tShared(locale, 'lark.card.completedDefault')
      : state === 'steered'
        ? tShared(locale, 'lark.card.steeredDefault')
        : '';
  const liveTitle = state === 'running' ? tShared(locale, 'lark.card.state.runningLive') : presentation.title;
  const callbackSessionOpt = input.sessionId ? { session_id: input.sessionId } : {};
  const defaultActionButtons = input.readOnly
    ? []
    : state === 'queued'
      ? [
          {
            tag: 'button', text: { tag: 'plain_text', content: tShared(locale, 'lark.card.action.steer') }, type: 'primary', size: 'small',
            behaviors: [{ type: 'callback', value: { action: 'steer', task_id: taskId, ...callbackSessionOpt } }],
            margin: '0px', element_id: 'steer'
          },
          {
            tag: 'button', text: { tag: 'plain_text', content: tShared(locale, 'lark.card.action.cancel') }, type: 'default', size: 'small',
            behaviors: [{ type: 'callback', value: { action: 'cancel', task_id: taskId, ...callbackSessionOpt } }],
            margin: '0px', element_id: 'cancel'
          }
        ]
      : state === 'running'
        ? [{
            tag: 'button', text: { tag: 'plain_text', content: tShared(locale, 'lark.card.action.interrupt') }, type: 'danger', size: 'small',
            behaviors: [{ type: 'callback', value: { action: 'interrupt', task_id: taskId, ...callbackSessionOpt } }],
            margin: '0px', element_id: 'interrupt'
          }]
        : (state === 'failed' || state === 'interrupted') && input.retryable !== false
          ? [{
              tag: 'button', text: { tag: 'plain_text', content: tShared(locale, 'lark.card.action.retry') }, type: 'primary', size: 'small',
              behaviors: [{ type: 'callback', value: { action: 'retry', task_id: taskId, ...callbackSessionOpt } }],
              margin: '0px', element_id: 'retry'
            }]
          : [];
  // input.actions 一旦传入就以它为准（哪怕是空数组，用来清掉按钮）；否则回退到按状态生成的默认操作按钮。
  const actionButtons = input.actions !== undefined
    ? input.actions.map(item => ({
        tag: 'button', text: { tag: 'plain_text', content: item.label }, type: item.style ?? 'default', size: 'small',
        behaviors: [{ type: 'callback', value: { action: item.action, task_id: taskId, ...callbackSessionOpt } }],
        margin: '0px', element_id: item.elementId ?? item.action
      }))
    : defaultActionButtons;
  const footerColumns: any[] = [{
    tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
    elements: [{ tag: 'markdown', content: `<font color='grey'>${tShared(locale, 'lark.card.footer.taskElapsed', { taskId, elapsed: elapsedLabel(elapsedSeconds) })}</font>`, text_size: 'x-small', margin: '0px' }]
  }];
  if (input.webBaseUrl) {
    let traceUrl = input.sessionId ? `${input.webBaseUrl}/sessions/${input.sessionId}` : `${input.webBaseUrl}/sessions`;
    // 本地 Web 有访问门：卡片链接必须携带按会话签名的短期 token，否则点开就是 401。
    const accessToken = input.sessionId ? webAccessSessionToken(input.sessionId) : undefined;
    if (accessToken) traceUrl += `?t=${accessToken}`;
    footerColumns.push({
      tag: 'column', width: 'auto', vertical_align: 'center',
      elements: [{
        tag: 'markdown',
        content: `<font color='grey'>[${tShared(locale, 'lark.card.footer.viewDetails')}](${traceUrl})</font>`,
        text_size: 'x-small', margin: '0px'
      }]
    });
  }
  const normalizedContent = degradeMarkdownForLark(content, locale);
  const sourceMainElements = input.elements?.length
    ? input.elements.map(element =>
        element.tag === 'markdown' && typeof element.content === 'string'
          ? { ...element, content: degradeMarkdownForLark(element.content, locale) }
          : element
      )
    : [{ tag: 'markdown', content: normalizedContent, text_align: 'left', text_size: 'normal_v2', margin: '0px' }];
  const mentionOpenId = normalizeLarkMentionOpenId(input.mentionOpenId);
  const arrange = (mainElements: Array<Record<string, unknown>>) => {
    const filteredMain = mainElements.filter(element => element.element_id !== LARK_CARD_MENTION_ELEMENT_ID);
    const finalElements = filteredMain.filter(element => element.element_id === 'final_output');
    const traceElements = filteredMain.filter(element => typeof element.element_id === 'string' && element.element_id.startsWith('trace_group_'));
    const otherElements = filteredMain.filter(element => element.element_id !== 'final_output' && !(typeof element.element_id === 'string' && element.element_id.startsWith('trace_group_')));
    const statusContent = `<text_tag color='${normalizeTextTagColor(presentation.color)}'>${liveTitle}</text_tag>　${elapsedLabel(elapsedSeconds)}`;
    const loadingIcon = input.loadingImageKey
      ? { tag: 'custom_icon', img_key: input.loadingImageKey, size: '20px 20px' }
      : { tag: 'standard_icon', token: 'loading_outlined', color: 'grey', size: '14px 14px' };
    const overviewLoadingIcon = input.loadingImageKey
      ? { tag: 'custom_icon', img_key: input.loadingImageKey }
      : { tag: 'standard_icon', token: 'loading_outlined', color: 'grey' };
    const statusElement = {
      tag: 'div', element_id: 'task_status', width: 'auto', margin: '0px',
      text: { tag: 'lark_md', content: statusContent, text_size: 'small' },
      ...(state === 'running' ? { icon: loadingIcon } : {})
    };
    const totalTraceSteps = traceElements.length + extractOmittedGroupCount(filteredMain);
    const traceOverview = traceElements.length ? [{
      tag: 'collapsible_panel', element_id: 'trace_overview', expanded: state === 'running',
      direction: 'vertical', vertical_spacing: '2px', padding: '2px 0px 0px 0px', margin: '0px',
      header: {
        title: {
          tag: 'markdown', content: `${state === 'running' ? tShared(locale, 'lark.card.overview.elapsedRunning') : tShared(locale, 'lark.card.overview.elapsedDone')} ${elapsedLabel(elapsedSeconds)}　<font color='${state === 'running' ? 'trace_running' : state === 'failed' ? 'trace_failure' : presentation.color}'>● ${liveTitle}</font>　<font color='grey'>${tShared(locale, 'lark.card.overview.steps', { count: totalTraceSteps })}</font>`, text_size: 'notation',
          ...(state === 'running' ? { icon: overviewLoadingIcon } : {})
        },
        vertical_align: 'center', icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '14px 14px' },
        icon_position: 'right', icon_expanded_angle: -180
      },
      elements: traceElements
    }] : [];
    const compactTaskName = taskName.replace(/\s+/g, ' ').trim();
    const badgeElement = input.sourceBadge
      ? buildLarkSourceBadgeElement(input.sourceBadge, {
          note: compactTaskName && compactTaskName !== 'AgentDock' ? compactTaskName : undefined,
          margin: mentionOpenId ? '0px' : '0px 0px 4px 0px'
        })
      : undefined;
    const taskSummary = badgeElement
      ? [badgeElement]
      : taskName === 'AgentDock' ? [] : [{
          tag: 'div', width: 'fill', margin: mentionOpenId ? '0px' : '0px 0px 4px 0px',
          text: { tag: 'plain_text', content: compactTaskName, text_size: 'notation', text_color: 'grey', lines: 1 }
        }];
    const finals = finalElements.map(element => ({ ...element, margin: traceElements.length || otherElements.length ? '10px 0px 0px 0px' : '8px 0px 0px 0px' }));
    const primaryStatus = traceElements.length ? traceOverview[0] : statusElement;
    const actionSummary = taskSummary[0] ? { ...taskSummary[0], margin: '0px' } : {
      tag: 'div', width: 'fill', margin: '0px',
      text: { tag: 'plain_text', content: compactTaskName || 'AgentDock', text_size: 'notation', text_color: 'grey', lines: 1 }
    };
    const taskHeader = actionButtons.length ? [{
      tag: 'column_set', element_id: 'task_action_row', flex_mode: 'none', horizontal_spacing: '8px', vertical_align: 'center', margin: '0px',
      columns: [
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [actionSummary] },
        ...actionButtons.map(button => ({ tag: 'column', width: 'auto', vertical_align: 'center', elements: [button] }))
      ]
    }] : taskSummary;
    const alreadyMentionsTarget = mentionOpenId
      ? cardHasLarkMention({ body: { elements: [...otherElements, ...finals] } })
      : false;
    const mentionElement = mentionOpenId && !alreadyMentionsTarget
      ? buildLarkMentionElement(mentionOpenId, { margin: '0px 0px 2px 0px' })
      : undefined;
    return [...taskHeader, ...(mentionElement ? [mentionElement] : []), primaryStatus, ...otherElements, ...finals];
  };
  // 终态摘要优先取已降级的 final_output 元素文本；没有时（如纯状态卡片）回落到降级后的 markdown 正文。
  const finalRaw = sourceMainElements.find(element => element.element_id === 'final_output')?.content;
  const summaryBadge = input.sourceBadge?.label?.trim() ? `[${input.sourceBadge.label.trim()}] ` : '';
  const summarySep = locale === 'en-US' ? ': ' : '：';
  const summaryContent = state === 'running' || state === 'queued'
    ? `${summaryBadge}${taskName} · ${liveTitle}`
    : (() => {
        const snippet = markdownToPlainPreview(typeof finalRaw === 'string' ? finalRaw : normalizedContent);
        return snippet ? `${summaryBadge}${taskName} · ${liveTitle}${summarySep}${snippet}` : `${summaryBadge}${taskName} · ${liveTitle}`;
      })();
  const runningTasksElement = buildLarkRunningTasksElement(input.runningTasks, {
    webBaseUrl: input.webBaseUrl,
    locale
  });
  const assemble = (mainElements: Array<Record<string, unknown>>, includeRunningTasks = true) => ({
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      streaming_mode: state === 'running',
      style: { color: {
        trace_success: { light_mode: 'rgba(92,184,119,1)', dark_mode: 'rgba(118,204,142,1)' },
        trace_failure: { light_mode: 'rgba(208,180,92,1)', dark_mode: 'rgba(226,202,124,1)' },
        trace_running: { light_mode: 'rgba(96,184,232,1)', dark_mode: 'rgba(124,202,248,1)' }
      } },
      summary: { content: summaryContent }
    },
    body: {
      direction: 'vertical', vertical_spacing: '2px', padding: '8px 12px 10px 12px',
      elements: [
        ...arrange(mainElements),
        ...(includeRunningTasks && runningTasksElement ? [runningTasksElement] : []),
        {
          tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px', margin: '6px 0px 0px 0px',
          columns: footerColumns
        }
      ]
    }
  });
  const withinLimits = (card: unknown) => cardBytes(card) <= larkCardSafeLimits.bytes && cardComponents(card) <= larkCardSafeLimits.components;
  const omissionNotice = (count: number) => ({
    tag: 'markdown', element_id: 'agentdock_omission',
    content: `<font color='grey'>${tShared(locale, 'lark.card.omission.groups', { count })}</font>`,
    text_size: 'x-small', margin: '4px 0px'
  });
  const upsertOmissionNotice = (elements: Array<Record<string, unknown>>, count: number) => {
    if (count <= 0) return;
    const notice = omissionNotice(count);
    const index = elements.findIndex(element => element.element_id === 'agentdock_omission');
    if (index >= 0) elements[index] = notice;
    else {
      const firstGroup = elements.findIndex(element => typeof element.element_id === 'string' && element.element_id.startsWith('trace_group_'));
      elements.splice(firstGroup < 0 ? elements.length : firstGroup, 0, notice);
    }
  };
  const stripGroupContent = (els: Array<Record<string, unknown>>, idx: number): boolean => {
    const group = els[idx] as Record<string, unknown>;
    const groupElements = Array.isArray(group.elements) ? group.elements as Array<Record<string, unknown>> : [];
    // 1. 先移除思考过程元素
    const thinkingIndex = groupElements.findIndex(el => isThinkingElementContent(el.content));
    if (thinkingIndex >= 0) {
      els[idx] = { ...group, elements: groupElements.filter((_, i) => i !== thinkingIndex) };
      return true;
    }
    // 2. 再移除工具的输入/输出内容，仅保留工具标题
    const toolIndex = groupElements.findIndex(el => typeof el.element_id === 'string' && el.element_id.startsWith('trace_tool_') && Array.isArray(el.elements) && el.elements.length > 0);
    if (toolIndex >= 0) {
      const nextGroupElements = [...groupElements];
      nextGroupElements[toolIndex] = { ...groupElements[toolIndex], elements: [] };
      els[idx] = { ...group, elements: nextGroupElements };
      return true;
    }
    return false;
  };
  let mainElements = [...sourceMainElements];
  let omittedGroups = 0;
  let card = assemble(mainElements);
  while (!withinLimits(card)) {
    const groupIndex = mainElements.findIndex(element => typeof element.element_id === 'string' && element.element_id.startsWith('trace_group_'));
    if (groupIndex < 0) break;
    const group = mainElements[groupIndex] as Record<string, unknown>;
    const groupElements = Array.isArray(group.elements) ? group.elements as Array<Record<string, unknown>> : [];
    const remainingGroups = mainElements.filter(element => typeof element.element_id === 'string' && element.element_id.startsWith('trace_group_')).length;
    // 优先从最旧分组中剥离内容（思考过程、工具输入输出），保留分组结构；
    // 仅当分组已无内容可剥离时，才删除整个分组。
    if (remainingGroups > 1 && stripGroupContent(mainElements, groupIndex)) {
      card = assemble(mainElements);
      continue;
    }
    // 只剩一个 trace 分组时，优先从分组内部移除最旧的子元素，保留最近的活动。
    if (remainingGroups === 1 && groupElements.length > 1) {
      mainElements[groupIndex] = { ...group, elements: groupElements.slice(1) };
    } else {
      mainElements.splice(groupIndex, 1);
      omittedGroups++;
      upsertOmissionNotice(mainElements, omittedGroups);
    }
    card = assemble(mainElements);
  }
  if (withinLimits(card)) return card;
  const fallbackText = String((sourceMainElements.find(element => element.element_id === 'final_output') as any)?.content ?? (sourceMainElements.find(element => element.tag === 'markdown') as any)?.content ?? content ?? tShared(locale, 'lark.card.omission.tooLong'));
  const fallbackElements = [
    { tag: 'markdown', element_id: 'final_output', content: safeTruncateLarkMarkdown(fallbackText, 3_999, '…'), text_align: 'left', text_size: 'normal_v2', margin: '0px' },
    { tag: 'markdown', content: `<font color='grey'>${tShared(locale, 'lark.card.omission.overflow')}</font>`, text_size: 'x-small', margin: '8px 0px 0px 0px' }
  ];
  const fallbackCard = assemble(fallbackElements, true);
  return withinLimits(fallbackCard) ? fallbackCard : assemble(fallbackElements, false);
}

export const larkIdentityPermissionHelp = (error?: unknown, appId?: string) => {
  const detail = error instanceof Error ? `\n\n飞书返回：${error.message}` : '';
  const consoleUrl = error instanceof LarkServiceError && typeof error.details?.consoleUrl === 'string'
    ? `\n\n[前往飞书开放平台处理权限](${error.details.consoleUrl})`
    : '';
  const permissionUrl = appId ? `\n\n[打开当前机器人的权限配置](https://open.larkoffice.com/app/${encodeURIComponent(appId)}/auth)` : '';
  return `**无法解析发送人身份，Agent 已停止本轮执行。**${detail}\n\n请为机器人开通以下资源点：\n- API：\`GET /open-apis/contact/v3/users/:open_id\`\n- 权限：\`contact:contact.base:readonly\`（通讯录基本信息）\n- 权限：\`contact:user.base:readonly\`（用户基本信息）\n- 权限：\`contact:user.email:readonly\`（用户邮箱信息）\n- 数据权限：应用通讯录可见范围必须包含当前发送人${consoleUrl}${permissionUrl}`;
};

export type LarkChoiceCardInput = {
  title: string;
  markdown: string;
  sourceBadge?: LarkCardSourceBadge;
  mentionOpenId?: string;
  buttons: Array<{
    action: string;
    label: string;
    style?: 'primary' | 'default' | 'danger';
    value?: Record<string, unknown>;
  }>;
};

/** 卡片 2.0 的纯正文 + 按钮卡片；单独导出，便于用飞书 CardKit 做结构校验。 */
export function buildChoiceCard(input: LarkChoiceCardInput) {
  const badgeEl = input.sourceBadge ? buildLarkSourceBadgeElement(input.sourceBadge, { margin: '0px' }) : undefined;
  const mentionEl = buildLarkMentionElement(input.mentionOpenId, { margin: '0px' });
  const summaryBadge = input.sourceBadge?.label?.trim() ? `[${input.sourceBadge.label.trim()}] ` : '';
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default', summary: { content: `${summaryBadge}${input.title}` } },
    header: buildLarkCompactCardHeader({ template: 'blue', title: input.title }),
    body: buildLarkCompactCardBody([
      ...(badgeEl ? [badgeEl] : []),
      ...(mentionEl ? [mentionEl] : []),
      { tag: 'markdown', content: input.markdown, text_size: 'normal_v2', margin: badgeEl || mentionEl ? '2px 0px 0px 0px' : '0px' },
      // 卡片 2.0 没有 1.0 的 action 容器；按钮必须直接放进 body 或 column_set。
      // 之前套了 action 容器，飞书返回 230099「Failed to create card content」，询问卡片全部发不出去。
      ...(input.buttons.length ? [{
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        margin: '4px 0px 0px 0px',
        columns: input.buttons.map(button => ({
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: button.label },
            type: button.style ?? 'default',
            size: 'small',
            behaviors: [{ type: 'callback', value: { action: button.action, ...(button.value ?? {}) } }]
          }]
        }))
      }] : [])
    ])
  };
}

/** 轻量选择卡片的锁定结果态（同步回调返回与异步 PATCH 兜底共用）。 */
export function buildChoiceResolvedCard(input: { text: string; sourceBadge?: LarkCardSourceBadge; mentionOpenId?: string }): Record<string, unknown> {
  const badgeEl = input.sourceBadge ? buildLarkSourceBadgeElement(input.sourceBadge, { margin: '0px' }) : undefined;
  const mentionEl = buildLarkMentionElement(input.mentionOpenId, { margin: '0px' });
  return {
    schema: '2.0',
    config: { update_multi: true },
    body: buildLarkCompactCardBody([
      ...(badgeEl ? [badgeEl] : []),
      ...(mentionEl ? [mentionEl] : []),
      { tag: 'markdown', content: input.text, text_size: 'normal_v2', margin: badgeEl || mentionEl ? '2px 0px 0px 0px' : '0px' }
    ])
  };
}

/** 源码里是 src/lark/assets；构建后 asset 被复制到 dist/assets，与 dist/cli.js 同级。 */
export const kittenAvatarAssetUrl = new URL('./assets/kitten-avatar.png', import.meta.url);

export function readKittenAvatar(): Promise<Buffer> {
  return readFile(kittenAvatarAssetUrl);
}

type Fetch = typeof globalThis.fetch;

export class LarkCardService {
  private token?: string;
  private tokenExpiresAt = 0;
  private assertionProvider?: LarkClientAssertionProvider;
  private loadingImageKey?: string;
  private loadingImagePromise?: Promise<string | undefined>;
  private defaultChatAvatarKey?: string;
  private defaultChatAvatarPromise?: Promise<string | undefined>;
  private readonly userNameCache = new Map<string, { name: string; expiresAt: number }>();

  constructor(
    private readonly config: LarkBotConfig,
    private readonly fetcher: Fetch = globalThis.fetch,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {}

  private async cardInput<T extends LarkCardInput>(input: T): Promise<T> {
    if ((input.state ?? 'running') !== 'running' || input.loadingImageKey) return input;
    const loadingImageKey = await this.ensureLoadingImageKey();
    return loadingImageKey ? { ...input, loadingImageKey } : input;
  }

  private ensureLoadingImageKey() {
    if (this.loadingImageKey) return Promise.resolve(this.loadingImageKey);
    if (this.loadingImagePromise) return this.loadingImagePromise;
    this.loadingImagePromise = (async () => {
      try {
        const form = new FormData();
        form.append('image_type', 'message');
        form.append('image', new Blob([await readFile(new URL('./assets/agentdock-bouncing-ball.webp', import.meta.url))], { type: 'image/webp' }), 'agentdock-bouncing-ball.webp');
        const response = await this.fetcher(`${this.config.baseUrl}/open-apis/im/v1/images`, {
          method: 'POST', headers: { authorization: `Bearer ${await this.tenantToken()}` }, body: form
        });
        const payload: any = await response.json();
        if (!response.ok || Number(payload.code ?? 0) !== 0 || !payload.data?.image_key) return undefined;
        this.loadingImageKey = String(payload.data.image_key);
        return this.loadingImageKey;
      } catch { return undefined; }
    })();
    return this.loadingImagePromise;
  }

  async send(input: LarkSendInput): Promise<LarkMessageResult> {
    if (input.chatId && input.receiveId) throw new LarkServiceError('CONFLICTING_RECIPIENTS', 'chatId and receiveId cannot be used together', 400);
    const chatId = input.chatId?.trim();
    if (chatId && !chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    const receiveId = required(chatId ?? input.receiveId ?? this.config.defaultReceiveId, 'chatId, receiveId, LARK_CHAT_ID, or LARK_RECEIVE_ID');
    const resolvedReceiveIdType = receiveIdType(chatId ? 'chat_id' : input.receiveIdType ?? this.config.defaultReceiveIdType);
    const cardInput = await this.cardInput(input);
    const payload = await this.request(`/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(resolvedReceiveIdType)}`, {
      body: {
        receive_id: receiveId,
        msg_type: 'interactive',
        content: JSON.stringify(buildLarkCard({ ...cardInput, agentName: input.agentName ?? this.config.defaultAgentName })),
        ...(input.idempotencyKey?.trim() ? { uuid: input.idempotencyKey.trim() } : {})
      }
    });
    const messageId = payload.data?.message_id;
    if (!messageId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark send response did not include message_id', 502);
    return {
      messageId,
      chatId: payload.data?.chat_id,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  /**
   * 发送一张只有正文和按钮的轻量卡片（用于 AI 替身表情触发的「这一轮交给谁」）。
   * 不复用 buildLarkCard：那张卡带任务状态、耗时和 trace 链接，不适合做一次性选择。
   */
  async sendChoiceCard(input: LarkChoiceCardInput & {
    chatId: string;
    replyTo?: string;
    idempotencyKey?: string;
  }): Promise<LarkMessageResult> {
    const chatId = required(input.chatId, 'chatId');
    if (!chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    const replyTo = input.replyTo?.trim();
    // 飞书 im/v1/messages 的 uuid 上限 50 字符且不接受控制字符；超限时直接报错，
    // 不要静默发出去再被网关拒绝（默认 ask 路由曾因此完全不可用）。
    const idempotencyKey = input.idempotencyKey?.trim();
    if (idempotencyKey && (idempotencyKey.length > 50 || /[\u0000-\u001f\u007f]/.test(idempotencyKey))) {
      throw new LarkServiceError('INVALID_IDEMPOTENCY_KEY', '飞书消息 uuid 最多 50 个字符，且不能包含控制字符', 400);
    }
    const card = buildChoiceCard(input);
    const payload = await this.request(
      replyTo
        ? `/open-apis/im/v1/messages/${encodeURIComponent(replyTo)}/reply`
        : '/open-apis/im/v1/messages?receive_id_type=chat_id',
      {
        body: {
          ...(replyTo ? {} : { receive_id: chatId }),
          msg_type: 'interactive',
          content: JSON.stringify(card),
          ...(idempotencyKey ? { uuid: idempotencyKey } : {})
        }
      }
    );
    const messageId = payload.data?.message_id;
    if (!messageId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark card response did not include message_id', 502);
    return {
      messageId,
      chatId: payload.data?.chat_id ?? chatId,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  /** 选择完成后把询问卡片改成结果态，避免用户重复点击。 */
  async updateChoiceCard(input: { messageId: string; text: string; sourceBadge?: LarkCardSourceBadge; mentionOpenId?: string }): Promise<LarkMessageResult> {
    const messageId = required(input.messageId, 'messageId');
    const card = buildChoiceResolvedCard({
      text: input.text,
      ...(input.sourceBadge ? { sourceBadge: input.sourceBadge } : {}),
      ...(input.mentionOpenId ? { mentionOpenId: input.mentionOpenId } : {})
    });
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      body: { content: JSON.stringify(card) }
    });
    return { messageId: payload.data?.message_id || messageId, chatId: payload.data?.chat_id };
  }

  /** 发送自定义 Schema 2.0 交互卡片（用于 AskUserQuestion 等富交互场景）。 */
  async sendInteractiveCard(input: {
    chatId?: string;
    receiveId?: string;
    receiveIdType?: LarkReceiveIdType;
    card: Record<string, unknown>;
    sourceBadge?: LarkCardSourceBadge;
    mentionOpenId?: string;
    idempotencyKey?: string;
  }): Promise<LarkMessageResult> {
    if (input.chatId && input.receiveId) {
      throw new LarkServiceError('CONFLICTING_RECIPIENTS', 'chatId and receiveId cannot be used together', 400);
    }
    const chatId = input.chatId?.trim();
    if (chatId && !chatId.startsWith('oc_')) {
      throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    }
    const receiveId = required(chatId ?? input.receiveId ?? this.config.defaultReceiveId, 'chatId or receiveId');
    const resolvedType = receiveIdType(chatId ? 'chat_id' : input.receiveIdType ?? this.config.defaultReceiveIdType);
    const idempotencyKey = input.idempotencyKey?.trim().slice(0, 50);
    const withBadge = input.sourceBadge ? withLarkCardSourceBadge(input.card, input.sourceBadge) : input.card;
    const card = input.mentionOpenId ? withLarkCardMention(withBadge, input.mentionOpenId) : withBadge;
    const payload = await this.request(`/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(resolvedType)}`, {
      body: {
        receive_id: receiveId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
        ...(idempotencyKey ? { uuid: idempotencyKey } : {})
      }
    });
    const messageId = payload.data?.message_id;
    if (!messageId) {
      throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark interactive card response did not include message_id', 502);
    }
    return {
      messageId,
      chatId: payload.data?.chat_id ?? chatId,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  /** 在指定消息下回复自定义 Schema 2.0 交互卡片（支持 reply_in_thread）。 */
  async replyInteractiveCard(input: {
    messageId: string;
    card: Record<string, unknown>;
    sourceBadge?: LarkCardSourceBadge;
    mentionOpenId?: string;
    replyInThread?: boolean;
    idempotencyKey?: string;
  }): Promise<LarkMessageResult> {
    const messageId = required(input.messageId, 'messageId');
    if (messageId.startsWith('omt_')) {
      throw new LarkServiceError('INVALID_MESSAGE_ID', 'messageId must be an om_* message ID, not an omt_* thread ID', 400);
    }
    const idempotencyKey = input.idempotencyKey?.trim().slice(0, 50);
    const withBadge = input.sourceBadge ? withLarkCardSourceBadge(input.card, input.sourceBadge) : input.card;
    const card = input.mentionOpenId ? withLarkCardMention(withBadge, input.mentionOpenId) : withBadge;
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      body: {
        msg_type: 'interactive',
        content: JSON.stringify(card),
        ...(input.replyInThread ? { reply_in_thread: true } : {}),
        ...(idempotencyKey ? { uuid: idempotencyKey } : {})
      }
    });
    const replyId = payload.data?.message_id;
    if (!replyId) {
      throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark interactive card reply response did not include message_id', 502);
    }
    return {
      messageId: replyId,
      chatId: payload.data?.chat_id,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  /** 原地更新已发送的自定义 Schema 2.0 交互卡片（如切换为「✅ 已回答」锁定态）。 */
  async updateInteractiveCard(input: { messageId: string; card: Record<string, unknown>; sourceBadge?: LarkCardSourceBadge; mentionOpenId?: string }): Promise<LarkMessageResult> {
    const messageId = required(input.messageId, 'messageId');
    const withBadge = input.sourceBadge ? withLarkCardSourceBadge(input.card, input.sourceBadge) : input.card;
    const card = input.mentionOpenId ? withLarkCardMention(withBadge, input.mentionOpenId) : withBadge;
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      body: { content: JSON.stringify(card) }
    });
    return { messageId: payload.data?.message_id || messageId, chatId: payload.data?.chat_id };
  }

  /**
   * 发送仅指定群成员可见的临时交互卡片（`POST /open-apis/ephemeral/v1/send`）。
   * 仅群聊有效，其他群成员不可见；用于仅向机器人创建者展示本机项目切换/搜索面板，避免群内泄露隐私。
   */
  async sendEphemeralCard(input: {
    chatId: string;
    openId: string;
    card: Record<string, unknown>;
  }): Promise<{ messageId?: string }> {
    const chatId = required(input.chatId, 'chatId');
    const openId = required(input.openId, 'openId');
    const payload = await this.request('/open-apis/ephemeral/v1/send', {
      body: {
        chat_id: chatId,
        open_id: openId,
        msg_type: 'interactive',
        card: input.card
      }
    });
    const messageId = payload.data?.message_id ? String(payload.data.message_id) : undefined;
    return { ...(messageId ? { messageId } : {}) };
  }

  /**
   * 发送轻量终态通知卡片（支持私聊 open_id 或群聊 chat_id），用于「Agent 运行完成 / 失败 / 待审批」通知推送。
   * 带 config.summary 以便手机锁屏和飞书会话列表直接展示清晰摘要。
   */
  async sendNotificationCard(input: {
    receiveId: string;
    receiveIdType: LarkReceiveIdType;
    title: string;
    subtitle?: string;
    markdown: string;
    summary?: string;
    template?: 'green' | 'red' | 'orange' | 'blue' | 'grey';
    actionUrl?: string;
    actionLabel?: string;
    sourceBadge?: LarkCardSourceBadge;
    mentionOpenId?: string;
    locale?: Locale;
    idempotencyKey?: string;
    webBaseUrl?: string;
    runningTasks?: readonly LarkRunningTask[];
  }): Promise<LarkMessageResult> {
    const receiveId = required(input.receiveId, 'receiveId');
    const resolvedType = receiveIdType(input.receiveIdType);
    const idempotencyKey = input.idempotencyKey?.trim().slice(0, 50);
    const locale = input.locale ?? getActiveServerLocale();
    const resolvedBadge = input.sourceBadge ?? buildLarkNotificationSourceBadge(undefined, locale);
    const badgeEl = buildLarkSourceBadgeElement(resolvedBadge, { margin: '0px' });
    const mentionEl = buildLarkMentionElement(input.mentionOpenId, { margin: '0px' });
    const runningTasksEl = buildLarkRunningTasksElement(input.runningTasks, {
      webBaseUrl: input.webBaseUrl,
      locale
    });
    const elements: Array<Record<string, unknown>> = [
      ...(badgeEl ? [badgeEl] : []),
      ...(mentionEl ? [mentionEl] : []),
      { tag: 'markdown', content: degradeMarkdownForLark(input.markdown, locale), text_align: 'left', text_size: 'normal_v2', margin: badgeEl || mentionEl ? '2px 0px 0px 0px' : '0px' },
      ...(runningTasksEl ? [runningTasksEl] : [])
    ];
    if (input.actionUrl) {
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: input.actionLabel || tShared(locale, 'lark.card.footer.viewSession') },
        type: 'primary_text',
        size: 'small',
        behaviors: [{ type: 'open_url', default_url: input.actionUrl }],
        margin: '4px 0px 0px 0px'
      });
    }
    const summaryBadge = resolvedBadge?.label?.trim() ? `[${resolvedBadge.label.trim()}] ` : '';
    const card = {
      schema: '2.0',
      config: {
        wide_screen_mode: true,
        ...(input.summary ? { summary: { content: `${summaryBadge}${input.summary}`.slice(0, 120) } } : {})
      },
      header: buildLarkCompactCardHeader({
        template: input.template ?? 'blue',
        title: input.title,
        ...(input.subtitle ? { subtitle: input.subtitle } : {})
      }),
      body: buildLarkCompactCardBody(elements)
    };
    const payload = await this.request(`/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(resolvedType)}`, {
      body: {
        receive_id: receiveId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
        ...(idempotencyKey ? { uuid: idempotencyKey } : {})
      },
      timeoutMs: 10_000
    });
    const messageId = payload.data?.message_id;
    if (!messageId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark notification card response did not include message_id', 502);
    return {
      messageId,
      chatId: payload.data?.chat_id,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  async reply(input: LarkReplyInput): Promise<LarkMessageResult> {
    const messageId = required(input.messageId, 'messageId');
    if (messageId.startsWith('omt_')) {
      throw new LarkServiceError('INVALID_MESSAGE_ID', 'messageId must be an om_* message ID, not an omt_* thread ID', 400);
    }
    const cardInput = await this.cardInput(input);
    // messageId 必须是 om_* 消息 ID；话题回复通过 reply_in_thread 显式声明，不能把 omt_* thread_id 当成 messageId。
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      body: {
        msg_type: 'interactive',
        content: JSON.stringify(buildLarkCard({ ...cardInput, agentName: input.agentName ?? this.config.defaultAgentName })),
        ...(input.replyInThread ? { reply_in_thread: true } : {}),
        ...(input.idempotencyKey?.trim() ? { uuid: input.idempotencyKey.trim() } : {})
      }
    });
    const replyId = payload.data?.message_id;
    if (!replyId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reply response did not include message_id', 502);
    return {
      messageId: replyId,
      chatId: payload.data?.chat_id,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  async update(input: LarkUpdateInput): Promise<LarkMessageResult> {
    const messageId = required(input.messageId, 'messageId');
    const cardInput = await this.cardInput(input);
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH', body: { content: JSON.stringify(buildLarkCard({ ...cardInput, taskId: input.taskId ?? messageId, agentName: input.agentName ?? this.config.defaultAgentName })) }
    });
    return { messageId: payload.data?.message_id || messageId, chatId: payload.data?.chat_id };
  }

  /**
   * 创建群聊并把机器人放进群（机器人即群主），可选拉人。
   * 用于「托管给机器人」：建群后把该群与某个 AgentDock 会话绑定，群消息即驱动该会话。
   * 默认自动上传内置的新猫咪 Logo PNG（image_type: 'avatar'）作为群头像；上传失败时记 warning 日志并降级为不带 avatar 建群。
   */
  async createChat(input: { name: string; memberOpenIds?: string[]; avatar?: string }): Promise<{ chatId: string }> {
    const name = input.name.trim();
    if (!name) throw new LarkServiceError('INVALID_CHAT_NAME', 'chat name is required', 400);
    const memberOpenIds = (input.memberOpenIds ?? []).map(id => id.trim()).filter(id => id.startsWith('ou_'));
    const avatar = input.avatar?.trim() || await this.ensureDefaultChatAvatarKey();
    const payload = await this.request('/open-apis/im/v1/chats?user_id_type=open_id', {
      body: {
        name,
        chat_mode: 'group',
        chat_type: 'private',
        ...(avatar ? { avatar } : {}),
        ...(memberOpenIds.length ? { user_id_list: memberOpenIds } : {})
      }
    });
    const chatId = String(payload.data?.chat_id ?? '').trim();
    if (!chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'create chat response did not include chat_id', 502);
    return { chatId };
  }

  /**
   * 上传内置新猫咪 Logo PNG 为飞书 avatar 图片并缓存 image_key。
   * 上传或读图失败时仅记 warning 日志并清空并发占位，让下次建群仍可重试，绝不阻断建群。
   */
  private ensureDefaultChatAvatarKey(): Promise<string | undefined> {
    if (this.defaultChatAvatarKey) return Promise.resolve(this.defaultChatAvatarKey);
    if (this.defaultChatAvatarPromise) return this.defaultChatAvatarPromise;
    this.defaultChatAvatarPromise = (async () => {
      try {
        const bytes = await readKittenAvatar();
        const imageKey = await this.uploadImage(bytes, 'kitten-avatar.png', 'avatar');
        this.defaultChatAvatarKey = imageKey;
        return imageKey;
      } catch (error) {
        this.defaultChatAvatarPromise = undefined;
        console.warn('[lark] failed to upload default chat avatar; creating chat without avatar:', error instanceof Error ? error.message : String(error));
        return undefined;
      }
    })();
    return this.defaultChatAvatarPromise;
  }

  /**
   * 单群信息：问指定 chatId 拿群名与群内人类成员数（user_count）。
   *
   * 和 `listChats` 的关键差别是**不受「机器人所在群列表」的缓存、分页和范围影响**：注入里
   * 「当前群聊」的名字必须可靠，而群列表那条路径有 5 分钟 TTL，新建的托管群在那之前根本
   * 不在里面。失败向上抛，由调用方决定降级，这里不返回空壳结果掩盖故障。
   */
  async getChat(chatId: string): Promise<{ chatId: string; name?: string; userCount?: number } | undefined> {
    const id = chatId.trim();
    if (!id.startsWith('oc_')) return undefined;
    const payload = await this.request(`/open-apis/im/v1/chats/${encodeURIComponent(id)}?user_id_type=open_id`, { method: 'GET' });
    const name = String(payload.data?.name ?? '').trim();
    const rawUserCount = payload.data?.user_count;
    const parsedUserCount = rawUserCount !== undefined && rawUserCount !== null && String(rawUserCount).trim() !== ''
      ? Number(rawUserCount)
      : Number.NaN;
    const userCount = Number.isInteger(parsedUserCount) && parsedUserCount >= 0 ? parsedUserCount : undefined;
    return { chatId: id, ...(name ? { name } : {}), ...(userCount !== undefined ? { userCount } : {}) };
  }

  async listChats(pageToken?: string): Promise<LarkChatsResult> {
    const query = new URLSearchParams({ user_id_type: 'open_id', page_size: '100', sort_type: 'ByActiveTimeDesc' });
    if (pageToken) query.set('page_token', pageToken);
    const payload = await this.request(`/open-apis/im/v1/chats?${query}`, { method: 'GET' });
    const items = (Array.isArray(payload.data?.items) ? payload.data.items : []).flatMap((item: any): LarkChat[] => {
      const chatId = String(item.chat_id ?? '').trim();
      if (!chatId.startsWith('oc_')) return [];
      const description = String(item.description ?? '').trim() || undefined;
      const avatar = String(item.avatar ?? '').trim() || undefined;
      const ownerId = String(item.owner_id ?? '').trim() || undefined;
      const chatMode = String(item.chat_mode ?? '').trim() || undefined;
      const chatStatus = String(item.chat_status ?? '').trim() || undefined;
      return [{
        chatId,
        name: String(item.name ?? '').trim() || chatId,
        ...(description ? { description } : {}),
        ...(avatar ? { avatar } : {}),
        ...(ownerId ? { ownerId } : {}),
        external: item.external === true,
        ...(chatMode ? { chatMode } : {}),
        ...(chatStatus ? { chatStatus } : {})
      }];
    });
    const nextPageToken = String(payload.data?.page_token ?? '').trim() || undefined;
    return { items, hasMore: payload.data?.has_more === true, ...(nextPageToken ? { pageToken: nextPageToken } : {}) };
  }

  async listChatMembers(input: LarkChatMembersInput): Promise<LarkChatMembersResult> {
    const chatId = required(input.chatId, 'chatId');
    if (!chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    const pageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 100)));
    const memberTypes: LarkChatMemberType[] = input.memberTypes?.length ? [...new Set(input.memberTypes)] : ['user', 'bot'];
    if (memberTypes.some(type => type !== 'user' && type !== 'bot')) throw new LarkServiceError('INVALID_MEMBER_TYPE', 'memberTypes must contain only user or bot', 400);
    const query = new URLSearchParams({ member_id_type: 'open_id', member_types: memberTypes.join(','), page_size: String(pageSize) });
    if (input.pageToken) query.set('page_token', input.pageToken);
    const payload = await this.request(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/list?${query}`, { method: 'GET' });
    const users = Array.isArray(payload.data?.users) ? payload.data.users.map((item: any) => ({ ...item, member_type: 'user' })) : [];
    const bots = Array.isArray(payload.data?.bots) ? payload.data.bots.map((item: any) => ({ ...item, member_type: 'bot' })) : [];
    const rawItems = users.length || bots.length ? [...users, ...bots] : Array.isArray(payload.data?.items) ? payload.data.items : [];
    const fallbackType = memberTypes.length === 1 ? memberTypes[0] : undefined;
    const items = rawItems.flatMap((item: any): LarkChatMember[] => {
      const memberId = String(item.member_id ?? item.open_id ?? '').trim();
      if (!memberId) return [];
      const memberType = String(item.member_type ?? fallbackType ?? (item.app_id ? 'bot' : 'user')) as LarkChatMemberType;
      if (memberType !== 'user' && memberType !== 'bot') return [];
      const openId = String(item.open_id ?? (memberId.startsWith('ou_') ? memberId : '')).trim() || undefined;
      const appId = String(item.app_id ?? '').trim() || undefined;
      const memberIdType = String(item.member_id_type ?? '').trim() || undefined;
      const tenantKey = String(item.tenant_key ?? '').trim() || undefined;
      return [{ memberId, memberType, name: String(item.name ?? appId ?? memberId), ...(memberIdType ? { memberIdType } : {}), ...(tenantKey ? { tenantKey } : {}), ...(appId ? { appId } : {}), ...(openId ? { openId } : {}) }];
    });
    const pageToken = String(payload.data?.page_token ?? '').trim() || undefined;
    const directTotal = Number(payload.data?.member_total);
    const userTotal = Number(payload.data?.user_total);
    const botTotal = Number(payload.data?.bot_total);
    const bucketTotals = [userTotal, botTotal].filter(Number.isFinite);
    const memberTotal = Number.isFinite(directTotal) ? directTotal : bucketTotals.length ? bucketTotals.reduce((sum, total) => sum + total, 0) : undefined;
    const truncations = Array.isArray(payload.data?.truncations) ? payload.data.truncations : [];
    const securityLimit = Number(payload.data?.security_conf_limit ?? truncations.map((item: any) => Number(item?.limit)).filter(Number.isFinite).sort((left: number, right: number) => right - left)[0]);
    return {
      items,
      hasMore: payload.data?.has_more === true,
      ...(pageToken ? { pageToken } : {}),
      ...(Number.isFinite(memberTotal) ? { memberTotal } : {}),
      ...(Number.isFinite(securityLimit) ? { securityLimit } : {}),
      securityLimited: payload.data?.trigger_security_conf_limit === true || truncations.length > 0
    };
  }

  private async scanVisibleChatMembers(memberTypes: LarkChatMemberType[] = ['user']): Promise<{
    scannedChats: number;
    truncatedChats: string[];
    byOpenId: Map<string, { openId: string; name: string; memberType: LarkChatMemberType; chatNames: Set<string> }>;
    byNameKey: Map<string, Map<string, { openId: string; name: string; chatNames: Set<string> }>>;
  }> {
    const byOpenId = new Map<string, { openId: string; name: string; memberType: LarkChatMemberType; chatNames: Set<string> }>();
    const byNameKey = new Map<string, Map<string, { openId: string; name: string; chatNames: Set<string> }>>();
    const truncatedChats = new Set<string>();
    let scannedChats = 0;
    let chatPageToken: string | undefined;
    let chatPages = 0;
    let memberPageRequests = 0;
    do {
      if (++chatPages > 10) throw new LarkServiceError('LARK_NAME_RESOLUTION_LIMIT', '机器人所在群过多，无法安全完成成员扫描', 409);
      const chats = await this.listChats(chatPageToken);
      for (const chat of chats.items) {
        scannedChats += 1;
        let memberPageToken: string | undefined;
        do {
          if (++memberPageRequests > 500) throw new LarkServiceError('LARK_NAME_RESOLUTION_LIMIT', '群成员数据过多，无法安全完成成员扫描', 409);
          const members = await this.listChatMembers({
            chatId: chat.chatId,
            memberTypes,
            pageSize: 100,
            ...(memberPageToken ? { pageToken: memberPageToken } : {})
          });
          if (members.securityLimited) truncatedChats.add(chat.name);
          for (const member of members.items) {
            const openId = member.openId ?? (member.memberId.startsWith('ou_') ? member.memberId : undefined);
            if (!openId) continue;
            const displayName = member.name.trim() || openId;
            const existing = byOpenId.get(openId);
            if (existing) {
              existing.chatNames.add(chat.name);
              if (existing.name === existing.openId && displayName !== openId) existing.name = displayName;
            } else {
              byOpenId.set(openId, { openId, name: displayName, memberType: member.memberType, chatNames: new Set([chat.name]) });
            }
            const nameKey = normalizeLarkAllowlistNameKey(displayName);
            if (nameKey) {
              let bucket = byNameKey.get(nameKey);
              if (!bucket) {
                bucket = new Map();
                byNameKey.set(nameKey, bucket);
              }
              const hit = bucket.get(openId);
              if (hit) {
                hit.chatNames.add(chat.name);
              } else {
                bucket.set(openId, { openId, name: displayName, chatNames: new Set([chat.name]) });
              }
            }
          }
          if (members.hasMore && !members.pageToken) throw new LarkServiceError('LARK_PAGINATION_ERROR', '飞书返回了不完整的群成员分页信息', 502);
          memberPageToken = members.hasMore ? members.pageToken : undefined;
        } while (memberPageToken);
      }
      if (chats.hasMore && !chats.pageToken) throw new LarkServiceError('LARK_PAGINATION_ERROR', '飞书返回了不完整的群聊分页信息', 502);
      chatPageToken = chats.hasMore ? chats.pageToken : undefined;
    } while (chatPageToken);
    return {
      scannedChats,
      truncatedChats: [...truncatedChats],
      byOpenId,
      byNameKey
    };
  }

  /** 列出并按关键词模糊检索机器人可见群成员（含所属群列表，用于白名单直选与重名消歧）。 */
  async searchVisibleChatMembers(options: {
    query?: string;
    memberTypes?: LarkChatMemberType[];
    limit?: number;
  } = {}): Promise<LarkSearchVisibleMembersResult> {
    const memberTypes: LarkChatMemberType[] = options.memberTypes?.length ? options.memberTypes : ['user'];
    const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 50)));
    const scan = await this.scanVisibleChatMembers(memberTypes);
    const rawQuery = String(options.query ?? '').trim();
    const queryKey = normalizeLarkAllowlistNameKey(rawQuery);
    const scored: Array<{ rank: number; member: LarkVisibleMember }> = [];
    for (const item of scan.byOpenId.values()) {
      const chatNames = [...item.chatNames];
      if (!queryKey) {
        scored.push({ rank: 10, member: { openId: item.openId, name: item.name, memberType: item.memberType, chatNames } });
        continue;
      }
      const nameKey = normalizeLarkAllowlistNameKey(item.name);
      const idKey = item.openId.toLowerCase();
      let rank = -1;
      if (nameKey === queryKey || idKey === queryKey) rank = 0;
      else if (nameKey.startsWith(queryKey) || idKey.startsWith(queryKey)) rank = 1;
      else if (nameKey.includes(queryKey) || idKey.includes(queryKey)) rank = 2;
      else if (chatNames.some(chatName => normalizeLarkAllowlistNameKey(chatName).includes(queryKey))) rank = 3;
      if (rank >= 0) {
        scored.push({ rank, member: { openId: item.openId, name: item.name, memberType: item.memberType, chatNames } });
      }
    }
    scored.sort((a, b) => a.rank - b.rank || a.member.name.localeCompare(b.member.name, 'zh-CN') || a.member.openId.localeCompare(b.member.openId));
    return {
      users: scored.slice(0, limit).map(item => item.member),
      scannedChats: scan.scannedChats,
      scannedMembers: scan.byOpenId.size,
      truncatedChats: scan.truncatedChats
    };
  }

  /**
   * 逐条解析白名单输入（同时支持飞书显示姓名与 `ou_` 开头 `open_id`）：
   * - 单条未命中/重名/格式非法不会连坐其他已命中成员，全部在结构化结果中独立回报；
   * - 仅在真正需要按姓名扫群时才拉取群成员（纯 `ou_*` 名单直接跳过扫群，兼容纯私聊与重名场景）；
   * - 仅在飞书 OpenAPI 权限不足/网络异常/分页异常/扫描超限时抛出错误，与「已读到成员但名字未命中」明确区分。
   */
  async resolveChatUsersByNamesDetailed(
    inputNames: string[],
    memberTypes: LarkChatMemberType[] = ['user']
  ): Promise<LarkResolveChatUsersDetailedResult> {
    const target = memberTypes.length === 1 && memberTypes[0] === 'bot' ? 'bot' : 'user';
    const deduped = new Map<string, string>();
    for (const raw of inputNames) {
      const trimmed = String(raw).trim();
      if (!trimmed) continue;
      const key = normalizeLarkAllowlistEntryKey(trimmed);
      if (!deduped.has(key)) deduped.set(key, trimmed);
    }
    const items = [...deduped.values()];
    if (items.length > 50) throw new LarkServiceError('LARK_TOO_MANY_USER_NAMES', '一次最多解析 50 个成员条目', 400);
    if (!items.length) {
      return { resolved: [], entries: [], missing: [], ambiguous: [], scannedChats: 0, scannedMembers: 0, truncatedChats: [] };
    }

    const classified = items.map(input => ({ input, info: classifyLarkAllowlistEntry(input) }));
    const needsGroupScan = classified.some(item => item.info.kind === 'name');
    const scan = needsGroupScan
      ? await this.scanVisibleChatMembers(memberTypes)
      : {
          scannedChats: 0,
          truncatedChats: [] as string[],
          byOpenId: new Map<string, { openId: string; name: string; memberType: LarkChatMemberType; chatNames: Set<string> }>(),
          byNameKey: new Map<string, Map<string, { openId: string; name: string; chatNames: Set<string> }>>()
        };

    const resolvedMap = new Map<string, LarkResolvedUser>();
    const entries: LarkAllowlistEntryResolution[] = [];
    const missing: string[] = [];
    const ambiguous: Array<{ name: string; candidates: LarkAllowlistCandidate[] }> = [];

    for (const { input, info } of classified) {
      if (info.kind === 'invalid') {
        entries.push({
          input,
          status: 'invalid',
          reason: formatLarkAllowlistInvalidReason(input, info.invalidReason ?? 'empty', 'zh-CN', target)
        });
        continue;
      }
      if (info.kind === 'open_id') {
        const seen = scan.byOpenId.get(info.normalized);
        const user: LarkResolvedUser = {
          openId: info.normalized,
          name: seen?.name || info.normalized
        };
        resolvedMap.set(user.openId, user);
        entries.push({
          input,
          status: 'direct_open_id',
          user,
          ...(seen ? { chatNames: [...seen.chatNames] } : {})
        });
        continue;
      }
      const nameKey = normalizeLarkAllowlistNameKey(info.normalized);
      const bucket = scan.byNameKey.get(nameKey);
      if (!bucket || bucket.size === 0) {
        missing.push(input);
        entries.push({
          input,
          status: 'not_found',
          reason: scan.scannedChats === 0
            ? '机器人尚未加入任何群聊，无法按姓名查找；请拉入同群或改填 ou_ 开头的成员 ID'
            : `已在 ${scan.scannedChats} 个群（${scan.byOpenId.size} 位成员）中查找，未匹配到该显示姓名`
        });
        continue;
      }
      if (bucket.size > 1) {
        const candidates: LarkAllowlistCandidate[] = [...bucket.values()].map(item => ({
          openId: item.openId,
          name: item.name,
          chatNames: [...item.chatNames]
        }));
        ambiguous.push({ name: input, candidates });
        entries.push({
          input,
          status: 'ambiguous',
          candidates,
          reason: `匹配到 ${candidates.length} 位同名成员，请改选或直填 ou_ 开头 ID`
        });
        continue;
      }
      const only = [...bucket.values()][0]!;
      const user: LarkResolvedUser = { openId: only.openId, name: only.name || input };
      if (!resolvedMap.has(user.openId)) {
        resolvedMap.set(user.openId, user);
      }
      entries.push({
        input,
        status: 'matched',
        user,
        chatNames: [...only.chatNames]
      });
    }

    return {
      resolved: [...resolvedMap.values()],
      entries,
      missing,
      ambiguous,
      scannedChats: scan.scannedChats,
      scannedMembers: scan.byOpenId.size,
      truncatedChats: scan.truncatedChats
    };
  }

  async resolveChatUsersByNames(inputNames: string[], memberTypes: LarkChatMemberType[] = ['user']): Promise<LarkResolvedUser[]> {
    const result = await this.resolveChatUsersByNamesDetailed(inputNames, memberTypes);
    const invalidEntries = result.entries.filter(entry => entry.status === 'invalid');
    if (invalidEntries.length) {
      throw new LarkServiceError(
        'INVALID_LARK_ALLOWLIST_ENTRY',
        invalidEntries[0]!.reason ?? `白名单条目格式无效：${invalidEntries.map(entry => entry.input).join('、')}`,
        400,
        { invalid: invalidEntries.map(entry => entry.input) }
      );
    }
    if (result.truncatedChats.length) {
      throw new LarkServiceError(
        'LARK_MEMBER_LIST_TRUNCATED',
        `群“${result.truncatedChats[0]}”的成员列表被飞书安全策略截断，无法可靠解析姓名`,
        409,
        { truncatedChats: result.truncatedChats, scannedChats: result.scannedChats, scannedMembers: result.scannedMembers }
      );
    }
    if (result.missing.length) {
      throw new LarkServiceError(
        'LARK_USER_NAME_NOT_FOUND',
        result.scannedChats === 0
          ? `机器人尚未加入任何群聊，无法按姓名找到成员：${result.missing.join('、')}`
          : `已在 ${result.scannedChats} 个群中查找，找不到成员：${result.missing.join('、')}`,
        409,
        {
          missing: result.missing,
          ambiguous: result.ambiguous,
          scannedChats: result.scannedChats,
          scannedMembers: result.scannedMembers,
          resolvedCount: result.resolved.length
        }
      );
    }
    if (result.ambiguous.length) {
      throw new LarkServiceError(
        'LARK_USER_NAME_AMBIGUOUS',
        `以下姓名对应多个不同成员，无法安全选择：${result.ambiguous.map(item => item.name).join('、')}`,
        409,
        {
          ambiguous: result.ambiguous,
          scannedChats: result.scannedChats,
          scannedMembers: result.scannedMembers,
          resolvedCount: result.resolved.length
        }
      );
    }
    return result.resolved;
  }

  private normalizeMessageItem(item: any): LarkChatMessage | undefined {
    const messageId = String(item?.message_id ?? '').trim();
    if (!messageId) return undefined;
    const sender = item?.sender && typeof item.sender === 'object' ? item.sender : {};
    // 飞书 IM 接口开 with_sender_name 后回的是 `sender_name` / `sender_i18n_names`，
    // 不是 `name`。只读 name 会让所有 IM 来源的名字被静默丢掉，prompt 里只剩裸 open_id。
    const senderNames = sender.sender_i18n_names && typeof sender.sender_i18n_names === 'object' ? sender.sender_i18n_names : {};
    const senderName = String(sender.name ?? sender.sender_name ?? senderNames.zh_cn ?? senderNames.en_us ?? '').trim();
    const normalizedSender: LarkChatMessageSender = {
      ...(sender.id ? { id: String(sender.id) } : {}),
      ...(sender.id_type ? { idType: String(sender.id_type) } : {}),
      ...(sender.sender_type ? { type: String(sender.sender_type) } : {}),
      ...(sender.tenant_key ? { tenantKey: String(sender.tenant_key) } : {}),
      ...(senderName ? { name: senderName } : {})
    };
    const mentions = (Array.isArray(item?.mentions) ? item.mentions : []).map((mention: any): LarkChatMessageMention => ({
      ...(mention.id ? { id: String(mention.id) } : {}),
      ...(mention.id_type ? { idType: String(mention.id_type) } : {}),
      ...(mention.key ? { key: String(mention.key) } : {}),
      ...(mention.name ? { name: String(mention.name) } : {}),
      ...(mention.tenant_key ? { tenantKey: String(mention.tenant_key) } : {})
    }));
    const updateTime = String(item?.update_time ?? '').trim() || undefined;
    const threadId = String(item?.thread_id ?? '').trim() || undefined;
    const rootId = String(item?.root_id ?? '').trim() || undefined;
    const parentId = String(item?.parent_id ?? '').trim() || undefined;
    const itemChatId = String(item?.chat_id ?? '').trim() || undefined;
    const upperMessageId = String(item?.upper_message_id ?? '').trim() || undefined;
    return {
      messageId, messageType: String(item?.msg_type ?? 'unknown'), createTime: String(item?.create_time ?? '0'),
      sender: normalizedSender, rawContent: String(item?.body?.content ?? item?.content ?? ''), mentions,
      deleted: item?.deleted === true, updated: item?.updated === true,
      ...(itemChatId ? { chatId: itemChatId } : {}), ...(updateTime ? { updateTime } : {}), ...(threadId ? { threadId } : {}),
      ...(rootId ? { rootId } : {}), ...(parentId ? { parentId } : {}),
      ...(upperMessageId ? { upperMessageId } : {})
    };
  }

  async listChatMessages(input: LarkChatMessagesInput): Promise<LarkChatMessagesResult> {
    const threadId = input.threadId?.trim();
    const chatId = input.chatId?.trim();
    // 话题消息优先按 thread 拉取，确保上下文限定在当前话题内；否则按群拉取。
    const containerIdType = threadId ? 'thread' : 'chat';
    const containerId = threadId ?? chatId;
    if (!containerId) throw new LarkServiceError('INVALID_CONTAINER_ID', 'chatId or threadId is required', 400);
    if (containerIdType === 'chat' && !containerId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    if (containerIdType === 'thread' && !containerId.startsWith('omt_')) throw new LarkServiceError('INVALID_THREAD_ID', 'threadId must start with omt_', 400);
    const pageSize = Math.min(50, Math.max(1, Math.floor(input.pageSize ?? 50)));
    const query = new URLSearchParams({
      container_id_type: containerIdType, container_id: containerId, page_size: String(pageSize),
      sort_type: input.order === 'asc' ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc',
      // 群协作需要看到话题内的连续回复；只取 root 会让后续轮次从 messages/wait 中永久消失。
      only_thread_root_messages: 'false', with_sender_name: 'true', card_msg_content_type: 'raw_card_content'
    });
    if (input.pageToken) query.set('page_token', input.pageToken);
    if (Number.isFinite(input.startTime)) query.set('start_time', String(Math.max(0, Math.floor(input.startTime!))));
    if (Number.isFinite(input.endTime)) query.set('end_time', String(Math.max(0, Math.floor(input.endTime!))));
    const payload = await this.request(`/open-apis/im/v1/messages?${query}`, { method: 'GET' });
    const rawItems = Array.isArray(payload.data?.items) ? payload.data.items : [];
    const items = rawItems.map((item: any) => this.normalizeMessageItem(item)).filter((item: LarkChatMessage | undefined): item is LarkChatMessage => Boolean(item));
    const pageToken = String(payload.data?.page_token ?? '').trim() || undefined;
    return { items, hasMore: payload.data?.has_more === true, ...(pageToken ? { pageToken } : {}) };
  }

  async getMessage(messageId: string): Promise<LarkChatMessage> {
    const resolvedMessageId = required(messageId, 'messageId');
    const items = await this.getMessageItems(resolvedMessageId);
    const first = items[0];
    if (!first) throw new LarkServiceError('LARK_MESSAGE_NOT_FOUND', `Message ${resolvedMessageId} not found`, 404);
    return first;
  }

  /**
   * 获取指定消息的全部 items。
   * 对于普通消息，items 仅包含该消息本身；
   * 对于合并转发（merge_forward）消息，items[0] 为合并转发消息本身，其余为被转发的子消息。
   */
  async getMessageItems(messageId: string): Promise<LarkChatMessage[]> {
    const resolvedMessageId = required(messageId, 'messageId');
    // with_sender_name：单条消息默认只回 sender.id。走 IM 接口要名字，比查通讯录可靠——
    // 发送人不在应用通讯录可见范围时 contact 接口会直接 41050，而 IM 接口照样回 sender_name。
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(resolvedMessageId)}?user_id_type=open_id&with_sender_name=true&card_msg_content_type=raw_card_content`, { method: 'GET', timeoutMs: 3000 });
    const rawItems = Array.isArray(payload.data?.items) ? payload.data.items : (payload.data?.message ? [payload.data.message] : []);
    return rawItems.map((item: any) => this.normalizeMessageItem(item)).filter((item: LarkChatMessage | undefined): item is LarkChatMessage => Boolean(item));
  }

  async sendText(input: LarkSendTextInput): Promise<LarkMessageResult> {
    if (input.chatId && input.receiveId) throw new LarkServiceError('CONFLICTING_RECIPIENTS', 'chatId and receiveId cannot be used together', 400);
    const chatId = input.chatId?.trim();
    if (chatId && !chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    const receiveId = required(chatId ?? input.receiveId, 'chatId or receiveId');
    const resolvedType = receiveIdType(chatId ? 'chat_id' : input.receiveIdType ?? 'open_id');
    const payload = await this.request(`/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(resolvedType)}`, {
      body: { receive_id: receiveId, msg_type: 'text', content: JSON.stringify({ text: required(input.text, 'text') }), ...(input.idempotencyKey ? { uuid: input.idempotencyKey } : {}) }
    });
    const messageId = payload.data?.message_id;
    if (!messageId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark send response did not include message_id', 502);
    return {
      messageId,
      chatId: payload.data?.chat_id ?? chatId,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  async replyText(input: LarkReplyTextInput): Promise<LarkMessageResult> {
    const messageId = required(input.messageId, 'messageId');
    if (messageId.startsWith('omt_')) {
      throw new LarkServiceError('INVALID_MESSAGE_ID', 'messageId must be an om_* message ID, not an omt_* thread ID', 400);
    }
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      body: {
        msg_type: 'text', content: JSON.stringify({ text: required(input.text, 'text') }),
        ...(input.replyInThread ? { reply_in_thread: true } : {}),
        ...(input.idempotencyKey ? { uuid: input.idempotencyKey } : {})
      }
    });
    const replyId = payload.data?.message_id;
    if (!replyId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reply response did not include message_id', 502);
    return {
      messageId: replyId,
      chatId: payload.data?.chat_id,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  async sendPost(input: { chatId: string; content: unknown; idempotencyKey?: string }): Promise<LarkMessageResult> {
    const chatId = required(input.chatId, 'chatId');
    if (!chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    const payload = await this.request('/open-apis/im/v1/messages?receive_id_type=chat_id', {
      body: { receive_id: chatId, msg_type: 'post', content: JSON.stringify(input.content ?? (() => { throw new LarkServiceError('INVALID_POST_CONTENT', 'post content is required', 400); })()), ...(input.idempotencyKey ? { uuid: input.idempotencyKey } : {}) }
    });
    const messageId = payload.data?.message_id;
    if (!messageId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark send response did not include message_id', 502);
    return {
      messageId,
      chatId: payload.data?.chat_id ?? chatId,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  async replyPost(input: { messageId: string; content: unknown; replyInThread?: boolean; idempotencyKey?: string }): Promise<LarkMessageResult> {
    const resolvedMessageId = required(input.messageId, 'messageId');
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(resolvedMessageId)}/reply`, {
      body: {
        msg_type: 'post', content: JSON.stringify(input.content ?? (() => { throw new LarkServiceError('INVALID_POST_CONTENT', 'post content is required', 400); })()),
        ...(input.replyInThread ? { reply_in_thread: true } : {}),
        ...(input.idempotencyKey ? { uuid: input.idempotencyKey } : {})
      }
    });
    const replyId = payload.data?.message_id;
    if (!replyId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reply response did not include message_id', 502);
    return {
      messageId: replyId,
      chatId: payload.data?.chat_id,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  /** 上传图片到飞书开放平台，返回 image_key。默认 image_type 为 message，建群头像等场景可传 avatar。 */
  async uploadImage(bytes: Uint8Array, filename = 'image.png', imageType: 'message' | 'avatar' = 'message'): Promise<string> {
    if (!bytes.length) throw new LarkServiceError('INVALID_IMAGE', '要发送的图片内容为空。', 400);
    const form = new FormData();
    form.append('image_type', imageType);
    const mime = imageMimeFromFilename(filename);
    form.append('image', new Blob([new Uint8Array(bytes)], { type: mime }), filename);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await this.fetcher(`${this.config.baseUrl}/open-apis/im/v1/images`, {
        method: 'POST', headers: { authorization: `Bearer ${await this.tenantToken(controller.signal)}` }, body: form, signal: controller.signal
      });
      const payload: any = await response.json().catch(() => ({}));
      if (!response.ok || Number(payload.code ?? 0) !== 0 || !payload.data?.image_key) {
        throw new LarkServiceError('LARK_IMAGE_UPLOAD_FAILED', `上传图片到飞书失败：${payload.msg || payload.message || `HTTP ${response.status}`}（code: ${payload.code ?? 'HTTP_ERROR'}）`, 502);
      }
      return String(payload.data.image_key);
    } catch (error) {
      if (controller.signal.aborted) throw new LarkServiceError('LARK_TIMEOUT', '上传图片超时，请稍后重试。', 504);
      if (error instanceof LarkServiceError) throw error;
      throw new LarkServiceError('LARK_NETWORK_ERROR', `上传图片失败：${error instanceof Error ? error.message : String(error)}`, 502);
    } finally {
      clearTimeout(timer);
    }
  }

  async sendImage(input: { chatId: string; imageKey: string; idempotencyKey?: string }): Promise<LarkMessageResult> {
    const chatId = required(input.chatId, 'chatId');
    if (!chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    const payload = await this.request('/open-apis/im/v1/messages?receive_id_type=chat_id', {
      body: { receive_id: chatId, msg_type: 'image', content: JSON.stringify({ image_key: required(input.imageKey, 'imageKey') }), ...(input.idempotencyKey ? { uuid: input.idempotencyKey } : {}) }
    });
    const messageId = payload.data?.message_id;
    if (!messageId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark send response did not include message_id', 502);
    return {
      messageId,
      chatId: payload.data?.chat_id ?? chatId,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  async replyImage(input: { messageId: string; imageKey: string; replyInThread?: boolean; idempotencyKey?: string }): Promise<LarkMessageResult> {
    const messageId = required(input.messageId, 'messageId');
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      body: {
        msg_type: 'image', content: JSON.stringify({ image_key: required(input.imageKey, 'imageKey') }),
        ...(input.replyInThread ? { reply_in_thread: true } : {}),
        ...(input.idempotencyKey ? { uuid: input.idempotencyKey } : {})
      }
    });
    const replyId = payload.data?.message_id;
    if (!replyId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reply response did not include message_id', 502);
    return {
      messageId: replyId,
      chatId: payload.data?.chat_id,
      ...(payload.data?.thread_id ? { threadId: String(payload.data.thread_id) } : {}),
      ...(payload.data?.root_id ? { rootId: String(payload.data.root_id) } : {})
    };
  }

  async addReaction(messageId: string, emojiType: string): Promise<LarkReactionResult> {
    const resolvedMessageId = required(messageId, 'messageId');
    const resolvedEmojiType = required(emojiType, 'emojiType');
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(resolvedMessageId)}/reactions`, {
      body: { reaction_type: { emoji_type: resolvedEmojiType } }
    });
    const reactionId = payload.data?.reaction_id;
    if (!reactionId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reaction response did not include reaction_id', 502);
    return { messageId: resolvedMessageId, reactionId, emojiType: resolvedEmojiType };
  }

  async deleteReaction(messageId: string, reactionId: string): Promise<void> {
    await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(required(messageId, 'messageId'))}/reactions/${encodeURIComponent(required(reactionId, 'reactionId'))}`, {
      method: 'DELETE'
    });
  }

  async downloadMessageResource(messageId: string, fileKey: string, type: 'image' | 'file'): Promise<LarkMessageResourceResult> {
    const resolvedMessageId = required(messageId, 'messageId');
    const resolvedFileKey = required(fileKey, 'fileKey');
    const url = `${this.config.baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(resolvedMessageId)}/resources/${encodeURIComponent(resolvedFileKey)}?type=${type}`;
    // 飞书消息资源下载接口偶发返回 5xx（如 code 40007 的内部错误），属于服务端瞬时故障，
    // 做有限次退避重试，避免把瞬时抖动误判为权限或附件问题。
    const maxAttempts = 3;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let response: Response;
      try {
        response = await this.fetcher(url, {
          method: 'GET', headers: { authorization: `Bearer ${await this.tenantToken()}` }
        });
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) {
          await sleep(500 * attempt);
          continue;
        }
        throw new LarkServiceError('LARK_NETWORK_ERROR', `Lark message resource download failed: ${error instanceof Error ? error.message : String(error)}`, 502);
      }
      if (response.ok) {
        const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() || undefined;
        return { data: new Uint8Array(await response.arrayBuffer()), ...(contentType ? { contentType } : {}) };
      }
      const payload = await response.json().catch(() => ({})) as any;
      const message = payload.msg || payload.message || `${response.status} ${response.statusText}`;
      const violation = Array.isArray(payload.error?.permission_violations) ? payload.error.permission_violations[0] : undefined;
      const consoleUrl = payload.error?.console_url ?? payload.console_url ?? violation?.url;
      const upstreamCode = payload.code ?? 'HTTP_ERROR';
      // 仅对 5xx 服务端错误重试；4xx（权限、参数、资源不存在等）直接抛出，避免无意义重试。
      const retryable = response.status >= 500 && response.status < 600;
      if (retryable && attempt < maxAttempts) {
        lastError = { response, payload };
        await sleep(500 * attempt);
        continue;
      }
      throw new LarkServiceError('LARK_RESOURCE_DOWNLOAD_FAILED', `Lark message resource download failed: ${message} (code: ${upstreamCode})`, 502, {
        upstreamCode,
        httpStatus: response.status,
        ...(consoleUrl ? { consoleUrl: String(consoleUrl) } : {}),
        ...(payload.error?.permission_violations ? { permissionViolations: payload.error.permission_violations } : {})
      });
    }
    // 理论上不会走到这里；兜底抛出最后一次错误。
    throw lastError instanceof Error ? lastError : new LarkServiceError('LARK_RESOURCE_DOWNLOAD_FAILED', 'Lark message resource download failed after retries', 502);
  }

  async getBotOpenId(): Promise<string> {
    const payload = await this.request('/open-apis/bot/v3/info', { method: 'GET', timeoutMs: 3000 });
    return required(payload.bot?.open_id, 'bot.open_id');
  }

  async getBotInfo(): Promise<LarkBotInfo> {
    const payload = await this.request('/open-apis/bot/v3/info', { method: 'GET', timeoutMs: 3000 });
    return {
      appName: required(payload.bot?.app_name, 'bot.app_name'),
      openId: required(payload.bot?.open_id, 'bot.open_id'),
      ...(payload.bot?.avatar_url ? { avatarUrl: String(payload.bot.avatar_url) } : {}),
      ...(Number.isFinite(Number(payload.bot?.activate_status)) ? { activateStatus: Number(payload.bot.activate_status) } : {})
    };
  }

  /**
   * 更新应用资料（机器人名称 / 头像）。飞书 v7 的 application.base 接口以应用为单位，
   * 不是群内昵称：改的是这个机器人所有群里的显示名。
   * 头像传公网 URL；调用方拿不到公网地址时只传名称。
   */
  async updateAppBase(input: { name?: string; avatarUrl?: string }): Promise<void> {
    const name = input.name?.trim();
    const avatarUrl = input.avatarUrl?.trim();
    if (!name && !avatarUrl) return;
    await this.request(`/open-apis/application/v7/applications/${encodeURIComponent(this.config.appId)}/base`, {
      method: 'PATCH',
      body: {
        ...(name ? {
          i18ns: [
            { i18n_key: 'zh_cn', name },
            { i18n_key: 'en_us', name }
          ]
        } : {}),
        ...(avatarUrl ? { avatar_url: avatarUrl } : {})
      },
      timeoutMs: 8_000
    });
  }

  async getUserEmails(openId: string): Promise<string[]> {
    const payload = await this.request(`/open-apis/contact/v3/users/${encodeURIComponent(required(openId, 'openId'))}?user_id_type=open_id`, { method: 'GET' });
    const user = payload.data?.user ?? {};
    return [...new Set([user.email, user.enterprise_email].map(value => String(value ?? '').trim().toLowerCase()).filter(Boolean))];
  }

  /** 读取单个用户的身份核验字段（open_id / union_id / user_id / name / email）。 */
  async getUserIdentity(
    id: string,
    idType: 'open_id' | 'union_id' | 'user_id' = 'open_id'
  ): Promise<{ openId?: string; unionId?: string; userId?: string; name?: string; emails: string[] }> {
    const payload = await this.request(
      `/open-apis/contact/v3/users/${encodeURIComponent(required(id, 'id'))}?user_id_type=${encodeURIComponent(idType)}`,
      { method: 'GET', timeoutMs: 5_000 }
    );
    const user = (payload.data?.user ?? {}) as Record<string, unknown>;
    const openId = String(user.open_id ?? '').trim() || undefined;
    const unionId = String(user.union_id ?? '').trim() || undefined;
    const userId = String(user.user_id ?? '').trim() || undefined;
    const name = String(user.name ?? user.en_name ?? '').trim() || undefined;
    const emails = [...new Set([user.email, user.enterprise_email].map(value => String(value ?? '').trim().toLowerCase()).filter(Boolean))];
    return {
      ...(openId ? { openId } : {}),
      ...(unionId ? { unionId } : {}),
      ...(userId ? { userId } : {}),
      ...(name ? { name } : {}),
      emails
    };
  }

  /** 按邮箱反查当前应用作用域下的 open_id（需要 contact:user.id:readonly 权限）。 */
  async resolveUserOpenIdByEmail(email: string): Promise<string | undefined> {
    const normalized = required(email, 'email').toLowerCase();
    const payload = await this.request('/open-apis/contact/v3/users/batch_get_id?user_id_type=open_id', {
      body: { emails: [normalized] },
      timeoutMs: 5_000
    });
    const list = Array.isArray(payload.data?.user_list) ? payload.data.user_list : [];
    for (const item of list) {
      const candidate = String((item as Record<string, unknown>)?.user_id ?? '').trim();
      if (candidate.startsWith('ou_')) return candidate;
    }
    return undefined;
  }

  /**
   * 读取本应用的创建者/所有者（用于「托管」默认邀请人：机器人 + 创建者自己）。
   * 走 application/v6 应用信息接口；owner.owner_id 用 user_id_type=open_id 取。
   */
  async getAppOwner(): Promise<{ openId?: string; ownerType?: string }> {
    const payload = await this.request(`/open-apis/application/v6/applications/${encodeURIComponent(this.config.appId)}?lang=zh_cn&user_id_type=open_id`, { method: 'GET', timeoutMs: 5_000 });
    const app = (payload.data?.app ?? payload.data ?? {}) as Record<string, any>;
    const owner = (app.owner ?? app.owner_info ?? {}) as Record<string, any>;
    const ownerId = String(owner.owner_id ?? owner.ownerId ?? owner.id ?? '').trim();
    const ownerType = String(owner.owner_type ?? owner.ownerType ?? owner.type ?? '').trim() || undefined;
    return { ...(ownerId.startsWith('ou_') ? { openId: ownerId } : {}), ...(ownerType ? { ownerType } : {}) };
  }

  /** 取用户姓名 + 头像（托管弹窗选人展示用）。取不到头像就只回姓名。 */
  async getUserProfile(openId: string): Promise<{ name: string; avatarUrl?: string }> {
    const payload = await this.request(`/open-apis/contact/v3/users/${encodeURIComponent(required(openId, 'openId'))}?user_id_type=open_id`, { method: 'GET', timeoutMs: 3_000 });
    const user = (payload.data?.user ?? {}) as Record<string, any>;
    const name = String(user.name ?? '').trim() || openId;
    // v3 用户信息里头像是嵌套对象：avatar.avatar_72/240/640/origin。取最小的 72 够用。
    const avatar = (user.avatar ?? {}) as Record<string, any>;
    const avatarUrl = String(avatar.avatar_72 ?? avatar.avatar_240 ?? avatar.avatar_640 ?? avatar.avatar_origin ?? user.avatar_url ?? '').trim() || undefined;
    return { name, ...(avatarUrl ? { avatarUrl } : {}) };
  }

  async getUserName(openId: string): Promise<string> {
    const cached = this.userNameCache.get(openId);
    if (cached && cached.expiresAt > Date.now()) return cached.name;
    const payload = await this.request(`/open-apis/contact/v3/users/${encodeURIComponent(required(openId, 'openId'))}?user_id_type=open_id`, { method: 'GET', timeoutMs: 3000 });
    const name = String(payload.data?.user?.name ?? '').trim();
    // 用户名变更频率低，取到名字缓存 1 小时。
    // 取不到姓名时飞书不报错、只是省略 name 字段（应用缺少 contact:user.base:readonly，
    // 或该用户不在应用通讯录可见范围内），这种情况下只缓存 5 分钟：长缓存会把权限补齐后的
    // 恢复拖到一小时，表现成「偶发失败」，极难排查。
    const ttl = name ? userNameCacheTtlMs : emptyUserNameCacheTtlMs;
    if (this.userNameCache.size >= 1000) this.userNameCache.delete(this.userNameCache.keys().next().value!);
    this.userNameCache.set(openId, { name, expiresAt: Date.now() + ttl });
    return name;
  }

  async checkIdentityResolution(): Promise<LarkIdentityResolutionCheck> {
    const payload = await this.request('/open-apis/contact/v3/scopes?user_id_type=open_id&page_size=100', { method: 'GET' });
    const sampleOpenId = (Array.isArray(payload.data?.user_ids) ? payload.data.user_ids : [])
      .map((value: unknown) => String(value ?? '').trim()).find(Boolean);
    if (!sampleOpenId) {
      throw new LarkServiceError(
        'LARK_CONTACT_DATA_SCOPE_EMPTY',
        '身份解析预检失败：应用通讯录数据权限中没有可用于校验的用户。请把至少一位用户（建议包含测试发送人）加入应用通讯录可见范围；资源点 GET /open-apis/contact/v3/scopes。',
        409
      );
    }
    const userPayload = await this.request(`/open-apis/contact/v3/users/${encodeURIComponent(sampleOpenId)}?user_id_type=open_id`, { method: 'GET' });
    // 姓名和邮箱都要校验：飞书对没权限的字段是静默省略（code 仍为 0），只查邮箱会漏掉
    // 「有邮箱权限、没有姓名权限」的应用，而姓名缺失才会让每轮 prompt 退化成裸 open_id。
    const name = String(userPayload.data?.user?.name ?? '').trim();
    if (!name) {
      throw new LarkServiceError(
        'LARK_USER_NAME_PERMISSION_REQUIRED',
        '身份解析预检失败：可见用户未返回姓名。请开通 contact:user.base:readonly（用户基本信息），并确认该用户在应用通讯录可见范围内且已配置姓名；资源点 GET /open-apis/contact/v3/users/:open_id。',
        409
      );
    }
    const email = String(userPayload.data?.user?.email ?? '').trim().toLowerCase();
    if (!email) {
      throw new LarkServiceError(
        'LARK_EMAIL_PERMISSION_REQUIRED',
        '身份解析预检失败：可见用户未返回邮箱。请开通 contact:user.email:readonly（用户邮箱信息），并确认该用户已配置邮箱；资源点 GET /open-apis/contact/v3/users/:open_id。',
        409
      );
    }
    return { verified: true, sampleOpenId, sampleName: name, sampleEmails: [email] };
  }

  private resolveAssertionProvider(): LarkClientAssertionProvider {
    if (this.config.clientAssertionProvider) return this.config.clientAssertionProvider;
    if (!this.assertionProvider) {
      if (!this.config.clientAssertion) {
        throw new LarkServiceError('MISSING_LARK_CONFIG', 'Missing required Lark client assertion configuration', 400);
      }
      this.assertionProvider = createClientAssertionProvider(this.config.appId, this.config.clientAssertion, {
        env: this.env
      });
    }
    return this.assertionProvider;
  }

  private async tenantToken(signal?: AbortSignal) {
    if (this.token && Date.now() < this.tokenExpiresAt) return this.token;
    if (this.config.authMode === 'client_assertion' || this.config.clientAssertionProvider) {
      const exchanged = await exchangeClientAssertionForTenantToken({
        appId: this.config.appId,
        domain: this.config.baseUrl || this.config.domain || 'https://open.feishu.cn',
        ...(this.config.oauthBaseUrl ? { oauthBaseUrl: this.config.oauthBaseUrl } : {}),
        provider: this.resolveAssertionProvider(),
        fetcher: this.fetcher,
        signal
      });
      this.token = exchanged.accessToken;
      this.tokenExpiresAt = exchanged.expiresAt;
      return this.token;
    }
    const payload = await this.request('/open-apis/auth/v3/tenant_access_token/internal/', {
      token: false, signal, body: { app_id: this.config.appId, app_secret: this.config.appSecret }
    });
    this.token = payload.tenant_access_token;
    if (!this.token) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark token response did not include tenant_access_token', 502);
    this.tokenExpiresAt = Date.now() + Math.max(60, Number(payload.expire ?? 7200) - 60) * 1000;
    return this.token;
  }

  private async request(path: string, options: { method?: string; body?: unknown; token?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<any> {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const timer = options.timeoutMs ? setTimeout(() => controller.abort(), options.timeoutMs) : undefined;
    try {
      return await abortable((async () => {
        const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
        if (options.token !== false) headers.authorization = `Bearer ${await this.tenantToken(signal)}`;
        signal.throwIfAborted();
        const response = await this.fetcher(`${this.config.baseUrl}${path}`, {
          method: options.method ?? 'POST', headers, signal,
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
        });
        const payload = await response.json().catch(() => ({})) as any;
        if (!response.ok || payload.code !== 0) {
          const message = payload.msg || payload.message || `${response.status} ${response.statusText}`;
          const violation = Array.isArray(payload.error?.permission_violations) ? payload.error.permission_violations[0] : undefined;
          const consoleUrl = payload.error?.console_url ?? payload.console_url ?? violation?.url;
          throw new LarkServiceError('LARK_OPENAPI_ERROR', `Lark OpenAPI request failed: ${message} (code: ${payload.code ?? 'HTTP_ERROR'})`, 502, {
            upstreamCode: payload.code,
            httpStatus: response.status,
            ...(consoleUrl ? { consoleUrl: String(consoleUrl) } : {}),
            ...(payload.error?.permission_violations ? { permissionViolations: payload.error.permission_violations } : {})
          });
        }
        return payload;
      })(), signal);
    } catch (error) {
      if (signal.aborted) throw new LarkServiceError('LARK_TIMEOUT', '飞书请求超时，请稍后重试。', 504);
      if (error instanceof LarkServiceError) throw error;
      throw new LarkServiceError('LARK_NETWORK_ERROR', `Lark OpenAPI request failed: ${error instanceof Error ? error.message : String(error)}`, 502);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

}

export function createLarkCardService(env: NodeJS.ProcessEnv = process.env, fetcher: Fetch = globalThis.fetch, input: LarkBotConfigInput = {}) {
  return new LarkCardService(loadLarkBotConfig(env, input), fetcher, env);
}
