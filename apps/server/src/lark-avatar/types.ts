import type {
  LarkReactionMultiBotMode,
  LarkReactionRoute,
  LarkReactionSessionScope,
  LarkReactionTargetScope
} from './reaction-trigger.js';

export const inboxTiers = ['action', 'fyi', 'noise'] as const;
export type InboxTier = (typeof inboxTiers)[number];

export const inboxStates = ['new', 'handled'] as const;
export type InboxState = (typeof inboxStates)[number];

export const draftStates = ['pending', 'sent', 'failed', 'discarded'] as const;
export type DraftState = (typeof draftStates)[number];

export const avatarStates = ['disconnected', 'connecting', 'connected', 'expired'] as const;
export type AvatarState = (typeof avatarStates)[number];

export const larkRegionNames = ['feishu', 'lark'] as const;
export type LarkRegionName = (typeof larkRegionNames)[number];

export const replyModes = ['direct', 'quote', 'thread'] as const;
export type LarkAvatarReplyMode = (typeof replyModes)[number];

export const replyForwardModes = ['all', 'final_only', 'none'] as const;
export type LarkAvatarReplyForwardMode = (typeof replyForwardModes)[number];

export const messageRoutes = ['avatar', 'main'] as const;
/** avatar：按聊天/话题复用独立替身会话；main：直接投递到当前主会话。 */
export type LarkAvatarMessageRoute = (typeof messageRoutes)[number];
/** 表情触发回复方式：reply 引用回复原消息（原消息在话题里则留在话题），thread 以原消息为根开话题。 */
export type LarkReactionReplyMode = 'reply' | 'thread';

export const contextScopes = ['anchor', 'chat'] as const;
export type LarkAvatarContextScope = (typeof contextScopes)[number];

export const wakeCommandKinds = ['prefix', 'mention'] as const;
export type LarkAvatarWakeCommandKind = (typeof wakeCommandKinds)[number];

export const wakeCommandSessionScopes = ['chat', 'thread', 'message'] as const;
export type LarkAvatarWakeSessionScope = (typeof wakeCommandSessionScopes)[number];

export const BUILTIN_WAKE_COMMAND_PREFIX_AI_ID = 'prefix-ai';
export const BUILTIN_WAKE_COMMAND_MENTION_SELF_ID = 'mention-self';
/**
 * 唤醒规则 schema 版本：
 * - v1（#167）：生成内置 /ai + @self，覆盖字段留空依赖全局扁平字段继承；
 * - v2（#171）：去继承层，每条唤醒规则自洽存储具体生效配置，且允许自由增删内置项及清空列表。
 */
export const WAKE_COMMANDS_SCHEMA_VERSION = 2;

/**
 * 飞书分身唤醒规则配置（Issue #167 / #171）。
 * v2 起每条规则自洽持有完整的具体配置，允许自由增删；若外部调用方省略部分可选字段，
 * 运行时仍由 `resolveEffectiveWakeConfig` 安全兜底，确保向后兼容。
 */
export interface LarkAvatarWakeCommand {
  /** 稳定标识，例如 'prefix-ai' / 'mention-self' / 'prefix-ask'。 */
  id: string;
  /** 前缀指令（如 /ai、/ask）或 @自己 提及。 */
  kind: LarkAvatarWakeCommandKind;
  /** prefix 时为 '/ai'、'/ask' 等；mention 固定为 '@self'。 */
  token: string;
  /** 可选展示名。 */
  label?: string;
  /** 是否启用该唤醒指令。 */
  enabled: boolean;

  // —— 仅以下因指令意图而异的字段允许按指令覆盖 ——
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  workspace?: string;
  agentTimeoutSeconds?: number;
  contextMessages?: number;
  contextScope?: LarkAvatarContextScope;
  messageRoute?: LarkAvatarMessageRoute;
  /** 独立替身会话复用粒度（对齐 #104）；未设置时保持全局 contextScope 历史语义。 */
  sessionScope?: LarkAvatarWakeSessionScope;
  replyMode?: LarkAvatarReplyMode;
  replyInTopic?: boolean;
  replyForwardMode?: LarkAvatarReplyForwardMode;
  replySignature?: string;
}

export interface LarkAvatarWakeCommandMatch {
  command: LarkAvatarWakeCommand;
  prompt: string;
  matchedBy: LarkAvatarWakeCommandKind;
}

export interface EffectiveLarkAvatarWakeConfig {
  wakeCommandId?: string;
  wakeCommandKind?: LarkAvatarWakeCommandKind;
  wakeCommandToken?: string;
  wakeCommandLabel?: string;
  agentId: string;
  model: string;
  reasoningEffort: string;
  workspace: string;
  agentTimeoutSeconds: number;
  contextMessages: number;
  contextScope: LarkAvatarContextScope;
  messageRoute: LarkAvatarMessageRoute;
  sessionScope?: LarkAvatarWakeSessionScope;
  replyMode: LarkAvatarReplyMode;
  replyInTopic: boolean;
  replyForwardMode: LarkAvatarReplyForwardMode;
  replySignature: string;
}

export const loginStates = ['idle', 'starting', 'waiting', 'scanned', 'success', 'failed', 'expired'] as const;
export type LarkAvatarLoginState = (typeof loginStates)[number];

export type JsonObject = Record<string, unknown>;

export interface LarkAvatarAccount {
  userId: string;
  name: string;
  avatarUrl?: string;
  email?: string;
}

export interface LarkAvatarChatSummary {
  id: string;
  name: string;
  type: 'p2p' | 'group' | 'topic' | 'unknown';
  avatarUrl?: string;
  memberCount?: number;
  lastMessageAt?: string;
}

/** 飞书网页端本人身份凭证。只保存在本地，管理面不会下发。 */
export interface LarkAvatarCredentials {
  region: LarkRegionName;
  cookies: Record<string, string>;
  savedAt: number;
  deviceId: string;
  appKey: string;
  userId: string;
  csrfToken: string;
  webAppId: string;
}

export interface LarkAvatarConfig {
  region: LarkRegionName;
  /** 飞书消息以此前缀触发 Agent，默认 /ai；本人以「@自己」开头的消息也始终可触发。 */
  triggerPrefix: string;
  /** 每次触发时带入最近多少条消息作为上下文。 */
  contextMessages: number;
  /** 哪些消息共用同一个 Agent 会话：按聊天+话题，或只按聊天。 */
  contextScope: LarkAvatarContextScope;
  /** 话题内的消息是否回到原话题；关闭后发到主会话。 */
  replyInTopic: boolean;
  /** 主会话消息的回复方式：直接发送、引用回复或开话题回复。 */
  replyMode: LarkAvatarReplyMode;
  /** Agent 输出转发到飞书的策略：all 转发每段 AgentText；final_only 仅发最终回复；none 不在飞书回复。 */
  replyForwardMode: LarkAvatarReplyForwardMode;
  /** 触发后在原消息上贴 1 个固定飞书确认表情作为已读回执（默认开启，固定 OnIt）。 */
  emojiReactions: boolean;
  /** 收到消息确认表情代码（飞书 emoji_type，默认固定为 OnIt）。 */
  ackReactionEmoji?: string;
  /** 消息路由：独立替身会话，或直接进入当前主会话（忙时排队）。 */
  messageRoute: LarkAvatarMessageRoute;
  /** 用飞书 reaction 触发 Agent 轮次（与 emojiReactions 的出站反馈是两件事）。 */
  reactionTriggerEnabled: boolean;
  /** 兼容视图：首个触发用的飞书 emoji_type（如 OK）；空串表示未配置。 */
  reactionTriggerEmoji: string;
  /** 多选触发表情列表（规范化飞书 emoji_type，去重保序，命中任一即触发）（#148）。 */
  reactionTriggerEmojis?: string[];
  /** 命中后的默认路由：发到主会话、独立轮次或先询问。 */
  reactionTriggerRoute: LarkReactionRoute;
  /** 忽略机器人/应用添加的表情，默认 true。 */
  reactionTriggerIgnoreBots: boolean;
  /** 显式绑定负责监听表情事件的本机机器人 appId 列表（空数组表示兼容旧行为，自动监听全部已启用机器人）（#103）。 */
  reactionTriggerBotAppIds?: string[];
  /** 表情触发目标消息范围：all_messages（默认）或 own_bot_messages（仅本机器人消息）（#102）。 */
  reactionTriggerTargetScope?: LarkReactionTargetScope;
  /** 隐式定向：目标消息由某个机器人发出时，仅对应机器人响应，其余忽略（默认 true）（#102）。 */
  reactionTriggerDirected?: boolean;
  /** 同机多机器人同时命中同一人类消息时的仲裁策略：ask（轻量机器人选择卡，默认）或 first（按优先级承接）（#102）。 */
  reactionTriggerMultiBotMode?: LarkReactionMultiBotMode;
  /** 独立会话路由的会话复用粒度：chat（同群共用，默认）/ thread（按话题）/ message（每条消息新开）（#104）。 */
  reactionSessionScope?: LarkReactionSessionScope;
  /** 表情触发轮次结束后，把最终回答静默回复到原消息；默认关。 */
  reactionReplyEnabled: boolean;
  reactionReplyMode: LarkReactionReplyMode;
  /** 加在 Agent 发出的每条消息末尾。 */
  replySignature: string;
  /** Agent 单轮超时秒数；0 表示不限制。 */
  agentTimeoutSeconds: number;
  /** 是否接收 WebSocket 推送和定时补拉；关闭后保留登录凭证。 */
  listening: boolean;
  listenChats: string[];
  /** 最近消息面板最多保留条数；默认 60，设为 0 表示不限制。 */
  inboxMaxItems: number;
  /** 打开飞书替身面板时，消息记录超过该条数则提醒清理；默认 200，设为 0 表示关闭提醒。 */
  inboxCleanupWarnThreshold: number;
  /** 兼容旧配置；触发权限固定为本人，其他发送者只作为上下文。 */
  allowedSenders: string[];
  /** 触发时使用的 Agent；为空时跟随服务默认值。 */
  agentId: string;
  /** 空字符串表示使用 Agent 的默认模型。 */
  model: string;
  /** 空字符串表示使用 Agent 的默认推理强度。 */
  reasoningEffort: string;
  /** 空字符串表示使用服务默认工作目录。 */
  workspace: string;
  /** 唤醒指令画像迁移版本标记（>= 1 表示已完成扁平配置到 wakeCommands 的幂等迁移）。 */
  wakeCommandsVersion?: number;
  /** 按唤醒指令拆分的配置画像列表（含内置 prefix-ai、mention-self 及可扩展自定义前缀指令）。 */
  wakeCommands?: LarkAvatarWakeCommand[];
}

export interface LarkAvatarState {
  id: string;
  config: LarkAvatarConfig;
  account?: LarkAvatarAccount;
  state: AvatarState;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

/** 管理面可安全下发的配置：Cookie 和 ticket 永远不进入这个对象。 */
export interface PublicLarkAvatarConfig {
  region: LarkRegionName;
  triggerPrefix: string;
  contextMessages: number;
  contextScope: LarkAvatarContextScope;
  replyInTopic: boolean;
  replyMode: LarkAvatarReplyMode;
  replyForwardMode: LarkAvatarReplyForwardMode;
  emojiReactions: boolean;
  ackReactionEmoji: string;
  messageRoute: LarkAvatarMessageRoute;
  reactionTriggerEnabled: boolean;
  reactionTriggerEmoji: string;
  reactionTriggerEmojis: string[];
  reactionTriggerRoute: LarkReactionRoute;
  reactionTriggerIgnoreBots: boolean;
  reactionTriggerBotAppIds: string[];
  reactionTriggerTargetScope: LarkReactionTargetScope;
  reactionTriggerDirected: boolean;
  reactionTriggerMultiBotMode: LarkReactionMultiBotMode;
  reactionSessionScope: LarkReactionSessionScope;
  reactionReplyEnabled: boolean;
  reactionReplyMode: LarkReactionReplyMode;
  replySignature: string;
  agentTimeoutSeconds: number;
  listening: boolean;
  listenChats: string[];
  inboxMaxItems: number;
  inboxCleanupWarnThreshold: number;
  allowedSenders: string[];
  agentId: string;
  model: string;
  reasoningEffort: string;
  workspace: string;
  wakeCommandsVersion: number;
  wakeCommands: LarkAvatarWakeCommand[];
}

export interface PublicLarkAvatarState extends Omit<LarkAvatarState, 'config'> {
  config: PublicLarkAvatarConfig;
}

export interface LarkAvatarRetentionStatus {
  inboxMaxItems: number;
  inboxCleanupWarnThreshold: number;
  inboxCount: number;
  shouldWarnCleanup: boolean;
}

export interface LarkAvatarLoginSnapshot {
  state: LarkAvatarLoginState;
  message: string;
  region: LarkRegionName;
  qrContent?: string;
  attempt: number;
  expiresAt?: string;
}

export interface LarkAvatarInboxItem {
  id: string;
  threadKey: string;
  messageId: string;
  chatId: string;
  chatType: string;
  chatName?: string;
  chatAvatarUrl?: string;
  senderId?: string;
  senderName?: string;
  senderAvatarUrl?: string;
  title: string;
  summary?: string;
  tier: InboxTier;
  tierReason?: string;
  state: InboxState;
  occurredAt: string;
  receivedAt: string;
  payload: JsonObject;
}

export interface LarkAvatarDraft {
  id: string;
  itemId?: string;
  threadKey?: string;
  target: string;
  replyRootId?: string;
  replyQuote?: boolean;
  replyThreadChat?: boolean;
  body: string;
  state: DraftState;
  sentMessageId?: string;
  idempotencyKey: string;
  attempts: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  sentAt?: string;
}

export const reactionTriggerStates = ['pending', 'dispatching', 'awaiting_route', 'dispatched', 'ignored', 'failed'] as const;
export type LarkAvatarReactionTriggerState = (typeof reactionTriggerStates)[number];

/** 表情触发账本：同一 key（消息+操作人，跨表情去重）只允许触发一次；emoji 记录实际触发的表情代码，失败原因也留在这里。 */
export interface LarkAvatarReactionTrigger {
  key: string;
  messageId: string;
  chatId?: string;
  operatorId?: string;
  operatorType?: string;
  emoji: string;
  route: LarkReactionRoute;
  state: LarkAvatarReactionTriggerState;
  /** 飞书事件里的 action_time；用于区分“重投”与“失败后重新加表情”。 */
  actionTime?: string;
  reason?: string;
  sessionId?: string;
  taskId?: string;
  payload: JsonObject;
  createdAt: string;
  updatedAt: string;
}

export const cardSendStates = ['staged', 'forwarded', 'failed'] as const;
export type LarkAvatarCardSendState = (typeof cardSendStates)[number];

/** 交互卡片桥接发送账本：用于幂等重试与失败恢复（只存 ID/哈希/状态，绝不存密钥或 Cookie）。 */
export interface LarkAvatarCardSendRecord {
  idempotencyKey: string;
  cardHash: string;
  targetChatId: string;
  targetThreadId?: string;
  state: LarkAvatarCardSendState;
  botAppId?: string;
  botName?: string;
  stagedOpenMessageId?: string;
  stagedWebMessageId?: string;
  stagedChatId?: string;
  forwardedMessageId?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}
