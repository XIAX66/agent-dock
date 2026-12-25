import { randomUUID } from 'node:crypto';
import {
  classifyLarkAllowlistEntry,
  DEFAULT_LARK_ACK_REACTION_EMOJI,
  DEFAULT_LARK_SUPERAGENT_CONFIG,
  defaultLarkGroupToolsAllowSend,
  defaultLarkGroupToolsEnabled,
  defaultLarkMentionOnProgressCard,
  defaultLarkTraceLimit,
  formatLarkAllowlistInvalidReason,
  isValidLarkOpenId,
  normalizeLarkAllowlistEntryKey,
  normalizeLarkAllowlistNameKey,
  normalizeLarkReactionEmoji,
  normalizeLarkSuperagentConfig,
  validateHighRiskPattern,
  type AgentRepository,
  type ConfigRepository,
  type LarkAllowlistTarget,
  type LarkSuperagentConfig,
  type LarkSuperagentConfigInput,
  type StartupFlagSource,
  type SteerQueuedMode
} from '@agent-dock/agent-dock-shared';
import { isAbsolute } from 'node:path';
import {
  larkAuthModes,
  LarkServiceError,
  normalizeLarkClientAssertionConfig,
  normalizeLarkEndpointUrl,
  normalizeStoredClientAssertionConfig,
  publicLarkClientAssertion,
  resolveLarkAuthMode,
  resolveOauthBaseUrl,
  type LarkAuthMode,
  type LarkClientAssertionConfig,
  type LarkClientAssertionConfigInput,
  type PublicLarkClientAssertionConfig
} from './auth.js';
import {
  defaultLarkReactionConfirmationConfig,
  normalizeLarkReactionConfirmationConfig,
  validateLarkReactionConfirmationConfigInput,
  type LarkReactionConfirmationConfig,
  type LarkReactionConfirmationConfigInput,
  type LarkReactionConfirmationTargetScope
} from './reaction-confirmation.js';
import {
  defaultLarkBotReactionTriggerConfig,
  larkReactionTriggerAuditKey,
  larkReactionTriggerMigrationKey,
  migrateLarkReactionTriggerToBots,
  normalizeLarkBotReactionTriggerConfig,
  readLarkReactionTriggerMigrationState,
  readReactionTriggerAuditLog,
  recordReactionTriggerAudit,
  resolveEffectiveBotReactionTriggerConfig,
  toReactionTriggerSettings,
  validateLarkBotReactionTriggerConfigInput,
  type LarkBotReactionTriggerConfig,
  type LarkBotReactionTriggerConfigInput,
  type LarkReactionTriggerAuditEntry,
  type LarkReactionTriggerMigrationResult,
  type LegacyAvatarReactionConfigLike,
  type StoredLarkReactionTriggerMigrationState
} from './reaction-trigger-config.js';

export {
  DEFAULT_LARK_SUPERAGENT_CONFIG,
  normalizeLarkSuperagentConfig,
  type LarkSuperagentConfig,
  type LarkSuperagentConfigInput,
  larkAuthModes,
  type LarkAuthMode,
  type LarkClientAssertionConfig,
  type LarkClientAssertionConfigInput,
  type PublicLarkClientAssertionConfig,
  defaultLarkReactionConfirmationConfig,
  normalizeLarkReactionConfirmationConfig,
  type LarkReactionConfirmationConfig,
  type LarkReactionConfirmationConfigInput,
  type LarkReactionConfirmationTargetScope,
  defaultLarkBotReactionTriggerConfig,
  larkReactionTriggerAuditKey,
  larkReactionTriggerMigrationKey,
  normalizeLarkBotReactionTriggerConfig,
  readLarkReactionTriggerMigrationState,
  readReactionTriggerAuditLog,
  recordReactionTriggerAudit,
  resolveEffectiveBotReactionTriggerConfig,
  toReactionTriggerSettings,
  validateLarkBotReactionTriggerConfigInput,
  type LarkBotReactionTriggerConfig,
  type LarkBotReactionTriggerConfigInput,
  type LarkReactionTriggerAuditEntry,
  type LarkReactionTriggerMigrationResult,
  type LegacyAvatarReactionConfigLike,
  type StoredLarkReactionTriggerMigrationState
};

export type LarkQueuedSteerMode = SteerQueuedMode;
export const defaultLarkQueuedSteerMode: LarkQueuedSteerMode = 'mid-turn';
export const defaultLarkQueuedSteerFallbackToInterrupt = false;
export const defaultLarkReactionResponseEnabled = true;
export const defaultLarkAckReactionEnabled = true;
export const defaultLarkAckReactionEmoji = DEFAULT_LARK_ACK_REACTION_EMOJI;
export const defaultLarkShowQueuedCard = true;

export function normalizeLarkAckReactionEmoji(
  input: unknown,
  fallback: string = defaultLarkAckReactionEmoji
): string {
  if (typeof input !== 'string') return fallback;
  const normalized = normalizeLarkReactionEmoji(input);
  return normalized || fallback;
}

function validateLarkAckReactionEmojiInput(input: unknown, fallback: string): string {
  if (input === undefined) return fallback;
  if (typeof input !== 'string') {
    throw new LarkServiceError('INVALID_LARK_CONFIG', 'ackReactionEmoji must be a string', 400);
  }
  const normalized = normalizeLarkReactionEmoji(input);
  if (normalized === undefined) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `Unsupported ackReactionEmoji: ${input}`, 400);
  }
  return normalized || defaultLarkAckReactionEmoji;
}

export const larkBotsConfigKey = 'lark.bots';
export const larkCredentialsConfigKey = 'lark.credentials';
export const larkGroupToolsMigrationKey = 'lark.bots.group_tools_migration';

export interface LarkGroupToolsMigrationNotice {
  id: string;
  completedAt: string;
  migratedAppIds: string[];
  migratedNames: string[];
}

interface StoredLarkGroupToolsMigrationState {
  version: 1;
  completedAt: string;
  migratedAppIds: string[];
  migratedNames: string[];
  noticeId?: string;
  dismissedAt?: string;
}

export interface LarkGroupToolsMigrationResult {
  migrated: boolean;
  alreadyMigrated: boolean;
  migratedAppIds: string[];
  notice?: LarkGroupToolsMigrationNotice;
}

export interface LarkAllowedUser {
  openId: string;
  name: string;
}

export interface LarkTurnSyncSources {
  /** 系统督办轮次（验收通过/打回返工/计划待确认/异常预警等） */
  supervision: boolean;
  /** Web / 桌面端对话轮次（网页/桌面/看板联动发起的对话） */
  web: boolean;
  /** 定时任务轮次（追加到绑定会话的定时任务产出） */
  schedule: boolean;
  /** 整理维护轮次（小猫自动整理归档便签与交接说明） */
  maintenance: boolean;
}

export interface LarkTurnSyncConfig {
  /** 总开关：同步非飞书触发的轮次到绑定飞书群（默认开启） */
  enabled: boolean;
  /** 按轮次来源细粒度控制 */
  sources: LarkTurnSyncSources;
  /** 过滤静默/无实质输出的定时任务轮次（默认开启） */
  filterSilentSchedule: boolean;
}

export interface LarkTurnSyncConfigInput {
  enabled?: boolean;
  sources?: Partial<LarkTurnSyncSources>;
  filterSilentSchedule?: boolean;
}

export const defaultLarkTurnSyncConfig: LarkTurnSyncConfig = {
  enabled: true,
  sources: {
    supervision: true,
    web: true,
    schedule: true,
    maintenance: false
  },
  filterSilentSchedule: true
};

export function normalizeLarkTurnSyncConfig(
  input?: LarkTurnSyncConfigInput | null,
  fallback: LarkTurnSyncConfig = defaultLarkTurnSyncConfig
): LarkTurnSyncConfig {
  const base: LarkTurnSyncConfig = {
    enabled: typeof fallback.enabled === 'boolean' ? fallback.enabled : defaultLarkTurnSyncConfig.enabled,
    sources: {
      supervision: typeof fallback.sources?.supervision === 'boolean' ? fallback.sources.supervision : defaultLarkTurnSyncConfig.sources.supervision,
      web: typeof fallback.sources?.web === 'boolean' ? fallback.sources.web : defaultLarkTurnSyncConfig.sources.web,
      schedule: typeof fallback.sources?.schedule === 'boolean' ? fallback.sources.schedule : defaultLarkTurnSyncConfig.sources.schedule,
      maintenance: typeof fallback.sources?.maintenance === 'boolean' ? fallback.sources.maintenance : defaultLarkTurnSyncConfig.sources.maintenance
    },
    filterSilentSchedule: typeof fallback.filterSilentSchedule === 'boolean' ? fallback.filterSilentSchedule : defaultLarkTurnSyncConfig.filterSilentSchedule
  };
  if (!input || typeof input !== 'object') return base;
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
    sources: {
      supervision: typeof input.sources?.supervision === 'boolean' ? input.sources.supervision : base.sources.supervision,
      web: typeof input.sources?.web === 'boolean' ? input.sources.web : base.sources.web,
      schedule: typeof input.sources?.schedule === 'boolean' ? input.sources.schedule : base.sources.schedule,
      maintenance: typeof input.sources?.maintenance === 'boolean' ? input.sources.maintenance : base.sources.maintenance
    },
    filterSilentSchedule: typeof input.filterSilentSchedule === 'boolean' ? input.filterSilentSchedule : base.filterSilentSchedule
  };
}

/** 飞书机器人会话路由目标（#104）：isolated=按群/人/话题/每轮独立会话，main=发送给主会话。 */
export const larkSessionRoutes = ['isolated', 'main'] as const;
export type LarkSessionRoute = (typeof larkSessionRoutes)[number];

/** 飞书机器人配置「发送给主会话」且当前无活跃主会话时的降级策略（#104）。 */
export const larkMainRouteFallbacks = ['isolated', 'reject'] as const;
export type LarkMainRouteFallback = (typeof larkMainRouteFallbacks)[number];

/** 独立会话模式下群聊主流消息（非话题内）的隔离策略：user=按发送人隔离，chat=全群共享，per_turn=每次新开。 */
export const larkGroupSessionScopes = ['user', 'chat', 'per_turn'] as const;
export type LarkGroupSessionScope = (typeof larkGroupSessionScopes)[number];

/** 普通群主对话流直接 @ 机器人时的默认回复方式（Issue #165）：direct=直接回复主对话流（默认），thread=自动新建话题回复并按话题管理上下文。 */
export const larkGroupMainReplyModes = ['direct', 'thread'] as const;
export type LarkGroupMainReplyMode = (typeof larkGroupMainReplyModes)[number];

export interface StoredLarkConfig {
  /** 管理员每次保存生成新版本；身份绑定写回不改变此版本。 */
  revision?: string;
  appId: string;
  /** 鉴权模式：默认 app_secret（静态密钥），可选 client_assertion（RFC 7523 无密钥）。 */
  authMode?: LarkAuthMode;
  /** 静态 App Secret；authMode === 'client_assertion' 时可选，迁移完成后可通过 clearAppSecret 清空。 */
  appSecret?: string;
  /** 无密钥 ClientAssertion Provider 配置（仅 authMode === 'client_assertion' 时使用；内联私钥绝不下发前端）。 */
  clientAssertion?: LarkClientAssertionConfig;
  /** 可选覆盖飞书 OpenAPI 域名（如 https://open.larksuite.com 或私有化域名）。 */
  domain?: string;
  /** 可选覆盖 OAuth 域名（官方 open.feishu.cn / open.larksuite.com 自动映射，自定义域名需显式配置）。 */
  oauthBaseUrl?: string;
  name?: string;
  /**
   * 飞书应用头像直链。服务端在保存 `stage: 'lark'` 配置（扫码注册 / 设置页保存）时，
   * 从 `/open-apis/bot/v3/info` 已经取回的 `bot.avatar_url` 顺带落盘，用户不可编辑。
   * 用户在飞书换头像后，重存一次机器人配置即可刷新。
   */
  avatarUrl?: string;
  workspace?: string;
  /** 飞书内 `/project new` 或自动建项目时使用的受控根目录（留空时回退到 workspace 或 ~/workspace）。 */
  projectRootDir?: string;
  /** 可选：显式指定允许执行项目绑定/切换/新建/解绑的管理员 open_id（ou_xxx）；留空时自动识别飞书应用创建者。 */
  projectOwnerOpenId?: string;
  webBaseUrl?: string;
  defaultAgentId?: string;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  preInjectPrompt: string;
  listening: boolean;
  groupToolsEnabled: boolean;
  groupToolsAllowSend: boolean;
  /** 一次性默认开启群协作工具升级迁移时间（ISO）；存在时后续即使手动关闭也不会再次强开。 */
  groupToolsMigratedAt?: string;
  /** 群聊主流消息（非话题内）的 Session 隔离策略：user=按发送人隔离，chat=全群共享，per_turn=每次新开。话题内消息始终按 thread_id 隔离（除非 per_turn）。 */
  groupSessionScope: LarkGroupSessionScope;
  /** 普通群主对话流直接 @ 机器人时的默认回复方式：direct=直接回复主对话流（默认），thread=自动新建话题回复并按话题管理上下文（Issue #165）。 */
  groupMainReplyMode?: LarkGroupMainReplyMode;
  /** 会话路由目标：isolated（独立会话，默认）或 main（发送给主会话，仅限白名单/应用所有者）（#104）。 */
  sessionRoute?: LarkSessionRoute;
  /** sessionRoute=main 且无活跃主会话时的降级策略：isolated（回退独立会话，默认）或 reject（提示并拒绝）（#104）。 */
  mainRouteFallback?: LarkMainRouteFallback;
  pushIntervalMs: number;
  traceLimit?: number;
  hideTraceOnComplete: boolean;
  /** 静默模式：不展示 trace 卡片，最终回复由服务自动以文本消息发送到会话。 */
  quietReply: boolean;
  /** 是否开启单人群聊免 @ 自动唤醒（默认 true）：开启后，群里只有 1 名人类成员且未 @ 任何人时免 @ 自动响应；关闭后均需 @。 */
  soloGroupAutoWake?: boolean;
  /** 是否接收并处理入站表情事件（默认 true）：关闭后不再处理用户入站表情事件（确认与触发）；与出站自动贴确认表情 `ackReactionEnabled` 相互独立。 */
  reactionResponseEnabled?: boolean;
  /** 收到消息时是否自动贴确认表情（默认 true）：独立于入站 `reactionResponseEnabled`，关闭后不再主动给消息贴确认表情，也不影响入站表情确认与表情触发。 */
  ackReactionEnabled?: boolean;
  /** 收到消息时固定贴的确认表情代码（飞书 `emoji_type`，默认固定为 `'OnIt'`）。 */
  ackReactionEmoji?: string;
  /** 是否显示排队信息卡片（默认 true）：关闭后排队阶段不发送卡片/排队数提示（含静默模式排队文本），待进入 running 时再建卡。 */
  showQueuedCard?: boolean;
  /** 过程卡片（queued / running）是否 @ 提及用户：默认 false（仅终态或需确认卡片 @），开启后过程卡片也 @。 */
  mentionOnProgressCard?: boolean;
  /** 飞书排队卡片「引导（Steer）」按钮语义：`mid-turn` 优先不中断注入当前轮次，`interrupt` 打断并立即切换。 */
  queuedSteerMode?: LarkQueuedSteerMode;
  /** 仅 `queuedSteerMode === 'mid-turn'` 生效：底层不支持或风控策略不一致时是否回退打断当前轮次（默认 false，安全保持排队）。 */
  queuedSteerFallbackToInterrupt?: boolean;
  /** 绑定飞书群全轮次实时同步策略（系统督办 / Web 对话 / 定时任务 / 整理维护）。 */
  turnSync?: LarkTurnSyncConfig;
  /** 飞书机器人级 SuperAgent 编排适配与输出可见性配置（Issue #119）。 */
  superagent?: LarkSuperagentConfig;
  /** 飞书消息表情回应确认配置（`im.message.reaction.created_v1`）。 */
  reactionConfirmation?: LarkReactionConfirmationConfig;
  /** 飞书机器人级表情触发任务配置（Issue #159，事实来源下沉至机器人维度）。 */
  reactionTrigger?: LarkBotReactionTriggerConfig;
  /** 一次性从旧版分身全局策略迁移至机器人维度的时间（ISO）。 */
  reactionTriggerMigratedAt?: string;
  allowedUsers: LarkAllowedUser[];
  allowedUserNames?: string[];
  allowedEmails: string[];
  allowedBots: LarkAllowedUser[];
  allowedBotNames?: string[];
  peerBotsAllowed: boolean;
  highRiskAllowedUsers: LarkAllowedUser[];
  highRiskAllowedUserNames?: string[];
  highRiskAllowedEmails: string[];
  highRiskPattern: string;
  gateEnabled: boolean;
  softGateEnabled: boolean;
  hardGateEnabled: boolean;
  hookTrustConfirmed: boolean;
}

export interface SaveLarkConfigInput {
  stage?: 'lark' | 'agent';
  originalAppId?: string;
  appId?: string;
  authMode?: LarkAuthMode;
  appSecret?: string;
  /** 仅在 authMode === 'client_assertion' 下允许：显式清除已持久化的旧 App Secret。 */
  clearAppSecret?: boolean;
  clientAssertion?: LarkClientAssertionConfigInput | null;
  domain?: string | null;
  oauthBaseUrl?: string | null;
  name?: string;
  avatarUrl?: string;
  workspace?: string;
  /** 飞书内 `/project new` 或自动建项目时使用的受控根目录（留空时回退到 workspace 或 ~/workspace）。 */
  projectRootDir?: string;
  /** 可选：显式指定允许执行项目绑定/切换/新建/解绑的管理员 open_id（ou_xxx）；留空时自动识别飞书应用创建者。 */
  projectOwnerOpenId?: string;
  webBaseUrl?: string;
  defaultAgentId?: string;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  preInjectPrompt?: string;
  listening?: boolean;
  groupToolsEnabled?: boolean;
  groupToolsAllowSend?: boolean;
  groupSessionScope?: LarkGroupSessionScope;
  groupMainReplyMode?: LarkGroupMainReplyMode;
  sessionRoute?: LarkSessionRoute;
  mainRouteFallback?: LarkMainRouteFallback;
  pushIntervalMs?: number;
  traceLimit?: number | null;
  hideTraceOnComplete?: boolean;
  quietReply?: boolean;
  soloGroupAutoWake?: boolean;
  reactionResponseEnabled?: boolean;
  ackReactionEnabled?: boolean;
  ackReactionEmoji?: string;
  showQueuedCard?: boolean;
  mentionOnProgressCard?: boolean;
  queuedSteerMode?: LarkQueuedSteerMode;
  queuedSteerFallbackToInterrupt?: boolean;
  turnSync?: LarkTurnSyncConfigInput;
  superagent?: LarkSuperagentConfigInput;
  reactionConfirmation?: LarkReactionConfirmationConfigInput;
  reactionTrigger?: LarkBotReactionTriggerConfigInput;
  allowedUsers?: LarkAllowedUser[];
  allowedUserNames?: string[];
  allowedEmails?: string[];
  allowedBots?: LarkAllowedUser[];
  allowedBotNames?: string[];
  peerBotsAllowed?: boolean;
  highRiskAllowedUsers?: LarkAllowedUser[];
  highRiskAllowedUserNames?: string[];
  highRiskAllowedEmails?: string[];
  highRiskPattern?: string;
  gateEnabled?: boolean;
  softGateEnabled?: boolean;
  hardGateEnabled?: boolean;
  hookTrustConfirmed?: boolean;
}

export interface PublicLarkConfig {
  configured: true;
  appId: string;
  authMode: LarkAuthMode;
  hasAppSecret: boolean;
  clientAssertion?: PublicLarkClientAssertionConfig;
  domain?: string;
  oauthBaseUrl?: string;
  name: string;
  tabLabel: string;
  setupComplete: boolean;
  /** 飞书应用头像直链；尚未取到过时缺省，前端回退为通用机器人图标。 */
  avatarUrl?: string;
  workspace?: string;
  /** 飞书内 `/project new` 或自动建项目时使用的受控根目录（留空时回退到 workspace 或 ~/workspace）。 */
  projectRootDir?: string;
  /** 可选：显式指定允许执行项目绑定/切换/新建/解绑的管理员 open_id（ou_xxx）；留空时自动识别飞书应用创建者。 */
  projectOwnerOpenId?: string;
  webBaseUrl?: string;
  defaultAgentId?: string;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  preInjectPrompt: string;
  listening: boolean;
  activeListening: boolean;
  groupToolsEnabled: boolean;
  groupToolsAllowSend: boolean;
  groupSessionScope: LarkGroupSessionScope;
  groupMainReplyMode: LarkGroupMainReplyMode;
  sessionRoute: LarkSessionRoute;
  mainRouteFallback: LarkMainRouteFallback;
  pushIntervalMs: number;
  traceLimit?: number;
  hideTraceOnComplete: boolean;
  /** 静默模式：不展示 trace 卡片，最终回复由服务自动以文本消息发送到会话。 */
  quietReply: boolean;
  /** 是否开启单人群聊免 @ 自动唤醒（默认 true）：开启后，群里只有 1 名人类成员且未 @ 任何人时免 @ 自动响应；关闭后均需 @。 */
  soloGroupAutoWake: boolean;
  /** 是否接收并处理入站表情事件（默认 true）：关闭后不再处理用户入站表情事件（确认与触发）；与出站自动贴确认表情 `ackReactionEnabled` 相互独立。 */
  reactionResponseEnabled: boolean;
  /** 收到消息时是否自动贴确认表情（默认 true）：独立于入站 `reactionResponseEnabled`。 */
  ackReactionEnabled: boolean;
  /** 收到消息时固定贴的确认表情代码（飞书 `emoji_type`，默认固定为 `'OnIt'`）。 */
  ackReactionEmoji: string;
  /** 是否显示排队信息卡片（默认 true）：关闭后排队阶段不发送卡片/排队数提示（含静默模式排队文本），待进入 running 时再建卡。 */
  showQueuedCard: boolean;
  /** 过程卡片（queued / running）是否 @ 提及用户：默认 false（仅终态或需确认卡片 @），开启后过程卡片也 @。 */
  mentionOnProgressCard: boolean;
  /** 飞书排队卡片「引导（Steer）」按钮语义：`mid-turn` 优先不中断注入当前轮次，`interrupt` 打断并立即切换。 */
  queuedSteerMode: LarkQueuedSteerMode;
  /** 仅 `queuedSteerMode === 'mid-turn'` 生效：不支持或风控不一致时是否回退打断（默认 false，安全保持排队）。 */
  queuedSteerFallbackToInterrupt: boolean;
  /** 绑定飞书群全轮次实时同步策略（系统督办 / Web 对话 / 定时任务 / 整理维护）。 */
  turnSync: LarkTurnSyncConfig;
  /** 飞书机器人级 SuperAgent 编排适配与输出可见性配置（Issue #119）。 */
  superagent: LarkSuperagentConfig;
  /** 飞书消息表情回应确认配置（`im.message.reaction.created_v1`）。 */
  reactionConfirmation: LarkReactionConfirmationConfig;
  /** 飞书机器人级表情触发任务配置（Issue #159）。 */
  reactionTrigger: LarkBotReactionTriggerConfig;
  /** 是否已在机器人维度持久化表情触发配置（false 时可能回退旧全局或默认值）。 */
  reactionTriggerConfigured?: boolean;
  /** 表情触发配置生效来源：bot（机器人独立配置）| legacy_fallback（单版本旧全局兼容回退）| default。 */
  reactionTriggerSource?: 'bot' | 'legacy_fallback' | 'default';
  allowedUsers: LarkAllowedUser[];
  allowedUserNames?: string[];
  allowedEmails: string[];
  allowedBots: LarkAllowedUser[];
  allowedBotNames?: string[];
  peerBotsAllowed: boolean;
  highRiskAllowedUsers: LarkAllowedUser[];
  highRiskAllowedUserNames?: string[];
  highRiskAllowedEmails: string[];
  highRiskPattern: string;
  gateEnabled: boolean;
  softGateEnabled: boolean;
  hardGateEnabled: boolean;
  hookTrustConfirmed: boolean;
}

export interface PublicLarkConfigCollection {
  configured: boolean;
  bots: PublicLarkConfig[];
  listeningDisabled: boolean;
  listeningDisabledSource?: StartupFlagSource;
  groupToolsMigrationNotice?: LarkGroupToolsMigrationNotice;
}

export const defaultLarkPushIntervalMs = 1_000;
/** 新建飞书机器人默认群主流消息全群共享；历史已落盘但缺省该字段的旧记录在 normalizeStoredConfig 仍保留 user 兼容。 */
export const defaultLarkGroupSessionScope: LarkGroupSessionScope = 'chat';
export const defaultLarkGroupMainReplyMode: LarkGroupMainReplyMode = 'direct';
export const defaultLarkSessionRoute: LarkSessionRoute = 'isolated';
export const defaultLarkMainRouteFallback: LarkMainRouteFallback = 'isolated';
export {
  defaultLarkGroupToolsAllowSend,
  defaultLarkGroupToolsEnabled,
  defaultLarkMentionOnProgressCard,
  defaultLarkTraceLimit
} from '@agent-dock/agent-dock-shared';
export const defaultHighRiskPattern = String.raw`(?:^|[\s;&|])(?:sudo|rm|shred|dd|mkfs|diskutil|launchctl|kill|pkill|lark-?cli|larkcli|ssh|scp|rsync|osascript)\b|\bgit\s+(?:push|reset|clean|checkout)\b|\b(?:npm|pnpm|yarn)\s+(?:publish|unpublish)\b|\bcurl\b[^\n]*(?:-X|--request)\s*(?:POST|PUT|PATCH|DELETE)\b`;

const normalizeNames = (value: unknown): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string')) throw new LarkServiceError('INVALID_LARK_NAMES', '白名单姓名必须为字符串数组', 400);
  const names = [...new Map(value.map(name => name.trim()).filter(Boolean).map(name => [normalizeLarkAllowlistEntryKey(name), name])).values()];
  if (names.length > 50) throw new LarkServiceError('LARK_TOO_MANY_USER_NAMES', '一次最多配置 50 个白名单成员', 400);
  return names;
};

const normalizeStoredNames = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const entries = new Map<string, string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = normalizeLarkAllowlistEntryKey(trimmed);
    if (!entries.has(key)) entries.set(key, trimmed);
  }
  return [...entries.values()];
};

const normalizeEmails = (value: unknown) => [...new Set((Array.isArray(value) ? value : [])
  .map(item => String(item).trim().toLowerCase()).filter(Boolean))];

const normalizeWebBaseUrl = (value: unknown) => {
  const trimmed = String(value ?? '').trim().replace(/\/$/, '');
  if (!trimmed) return undefined;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
};

const normalizeAllowedUsers = (value: unknown): LarkAllowedUser[] => {
  const users = new Map<string, LarkAllowedUser>();
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object') continue;
    const openId = String((item as Partial<LarkAllowedUser>).openId ?? '').trim();
    if (!isValidLarkOpenId(openId)) continue;
    const name = String((item as Partial<LarkAllowedUser>).name ?? '').trim() || openId;
    users.set(openId, { openId, name });
  }
  return [...users.values()];
};

function normalizeStoredEndpoint(raw: unknown, fieldName: string): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    return normalizeLarkEndpointUrl(raw, fieldName);
  } catch {
    return undefined;
  }
}

function normalizeStoredConfig(parsed: Partial<StoredLarkConfig>): StoredLarkConfig | undefined {
  const appId = typeof parsed.appId === 'string' ? parsed.appId.trim() : '';
  if (!appId) return undefined;
  const authMode = resolveLarkAuthMode(parsed.authMode);
  const appSecret = typeof parsed.appSecret === 'string' && parsed.appSecret.trim() ? parsed.appSecret : undefined;
  const clientAssertion = normalizeStoredClientAssertionConfig(parsed.clientAssertion);
  if (authMode === 'client_assertion') {
    if (!clientAssertion) return undefined;
  } else if (!appSecret) {
    return undefined;
  }
  const domain = normalizeStoredEndpoint(parsed.domain, 'domain');
  const oauthBaseUrl = normalizeStoredEndpoint(parsed.oauthBaseUrl, 'oauthBaseUrl');
  const pushIntervalMs = Number(parsed.pushIntervalMs ?? defaultLarkPushIntervalMs);
  const parsedTraceLimit = Number(parsed.traceLimit ?? defaultLarkTraceLimit);
  const traceLimit = Number.isInteger(parsedTraceLimit) && parsedTraceLimit > 0 ? parsedTraceLimit : defaultLarkTraceLimit;
  const gateEnabled = parsed.gateEnabled === undefined ? parsed.softGateEnabled !== false || parsed.hardGateEnabled === true : parsed.gateEnabled === true;
  return {
    ...(parsed.revision ? { revision: parsed.revision } : {}),
    appId,
    ...(authMode !== 'app_secret' ? { authMode } : {}),
    ...(appSecret ? { appSecret } : {}),
    ...(clientAssertion ? { clientAssertion } : {}),
    ...(domain ? { domain } : {}),
    ...(oauthBaseUrl ? { oauthBaseUrl } : {}),
    ...(parsed.name?.trim() ? { name: parsed.name.trim() } : {}),
    // 必须显式列出：本函数是逐字段重建的字面量，未列出的字段每次读取都会被静默丢弃。
    ...(parsed.avatarUrl?.trim() ? { avatarUrl: parsed.avatarUrl.trim() } : {}),
    ...(parsed.workspace?.trim() ? { workspace: parsed.workspace.trim() } : {}),
    ...(parsed.projectRootDir?.trim() ? { projectRootDir: parsed.projectRootDir.trim() } : {}),
    ...(parsed.projectOwnerOpenId?.trim() ? { projectOwnerOpenId: parsed.projectOwnerOpenId.trim() } : {}),
    ...(normalizeWebBaseUrl(parsed.webBaseUrl) ? { webBaseUrl: normalizeWebBaseUrl(parsed.webBaseUrl) } : {}),
    ...(parsed.defaultAgentId ? { defaultAgentId: parsed.defaultAgentId } : {}),
    ...(parsed.defaultModel ? { defaultModel: parsed.defaultModel } : {}),
    ...(parsed.defaultReasoningEffort ? { defaultReasoningEffort: parsed.defaultReasoningEffort } : {}),
    preInjectPrompt: String(parsed.preInjectPrompt ?? '').trim(),
    listening: parsed.listening === true,
    groupToolsEnabled: parsed.groupToolsEnabled === true,
    groupToolsAllowSend: parsed.groupToolsEnabled === true && parsed.groupToolsAllowSend === true,
    ...(typeof parsed.groupToolsMigratedAt === 'string' && parsed.groupToolsMigratedAt.trim()
      ? { groupToolsMigratedAt: parsed.groupToolsMigratedAt.trim() }
      : {}),
    groupSessionScope: parsed.groupSessionScope === 'chat'
      ? 'chat'
      : parsed.groupSessionScope === 'per_turn'
        ? 'per_turn'
        : 'user',
    groupMainReplyMode: parsed.groupMainReplyMode === 'thread' ? 'thread' : defaultLarkGroupMainReplyMode,
    sessionRoute: parsed.sessionRoute === 'main' ? 'main' : 'isolated',
    mainRouteFallback: parsed.mainRouteFallback === 'reject' ? 'reject' : 'isolated',
    pushIntervalMs: Number.isInteger(pushIntervalMs) && pushIntervalMs >= 500 && pushIntervalMs <= 20_000 ? pushIntervalMs : defaultLarkPushIntervalMs,
    traceLimit,
    hideTraceOnComplete: parsed.hideTraceOnComplete !== false,
    quietReply: parsed.quietReply === true,
    soloGroupAutoWake: parsed.soloGroupAutoWake !== false,
    reactionResponseEnabled: parsed.reactionResponseEnabled !== false,
    ackReactionEnabled: parsed.ackReactionEnabled !== false,
    ackReactionEmoji: normalizeLarkAckReactionEmoji(parsed.ackReactionEmoji),
    showQueuedCard: parsed.showQueuedCard !== false,
    mentionOnProgressCard: parsed.mentionOnProgressCard === true,
    queuedSteerMode: parsed.queuedSteerMode === 'mid-turn' ? 'mid-turn' : 'interrupt',
    queuedSteerFallbackToInterrupt: parsed.queuedSteerMode === 'mid-turn' && parsed.queuedSteerFallbackToInterrupt === true,
    turnSync: normalizeLarkTurnSyncConfig(parsed.turnSync),
    superagent: normalizeLarkSuperagentConfig(parsed.superagent),
    reactionConfirmation: normalizeLarkReactionConfirmationConfig(parsed.reactionConfirmation),
    ...(parsed.reactionTrigger !== undefined
      ? { reactionTrigger: normalizeLarkBotReactionTriggerConfig(parsed.reactionTrigger) }
      : {}),
    ...(typeof parsed.reactionTriggerMigratedAt === 'string' && parsed.reactionTriggerMigratedAt.trim()
      ? { reactionTriggerMigratedAt: parsed.reactionTriggerMigratedAt.trim() }
      : {}),
    allowedUsers: normalizeAllowedUsers(parsed.allowedUsers),
    allowedUserNames: normalizeStoredNames(parsed.allowedUserNames),
    allowedEmails: normalizeEmails(parsed.allowedEmails),
    allowedBots: normalizeAllowedUsers(parsed.allowedBots),
    allowedBotNames: normalizeStoredNames(parsed.allowedBotNames),
    peerBotsAllowed: parsed.peerBotsAllowed !== false,
    highRiskAllowedUsers: normalizeAllowedUsers(parsed.highRiskAllowedUsers),
    highRiskAllowedUserNames: normalizeStoredNames(parsed.highRiskAllowedUserNames),
    highRiskAllowedEmails: normalizeEmails(parsed.highRiskAllowedEmails),
    highRiskPattern: parsed.highRiskPattern?.trim() || defaultHighRiskPattern,
    gateEnabled,
    softGateEnabled: gateEnabled,
    hardGateEnabled: gateEnabled && parsed.hardGateEnabled === true,
    hookTrustConfirmed: parsed.hookTrustConfirmed === true
  };
}

export async function readLarkConfigState(repository?: ConfigRepository): Promise<{ raw: string | undefined; configs: StoredLarkConfig[] }> {
  const raw = await repository?.get(larkBotsConfigKey);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return { raw, configs: parsed.map(item => normalizeStoredConfig(item)).filter((item): item is StoredLarkConfig => Boolean(item)) };
    } catch {}
  }
  const legacy = await repository?.get(larkCredentialsConfigKey);
  if (legacy) {
    try {
      const config = normalizeStoredConfig(JSON.parse(legacy));
      if (config) return { raw, configs: [config] };
    } catch {}
  }
  return { raw, configs: [] };
}

export async function readLarkConfigs(repository?: ConfigRepository): Promise<StoredLarkConfig[]> {
  return (await readLarkConfigState(repository)).configs;
}

/** CAS 保护后台身份绑定和管理员保存，避免互相覆盖。旧存储仍可保存普通配置。 */
async function writeConfigKey(repository: ConfigRepository, key: string, raw: string | undefined, value: string) {
  if (repository.compareAndSet) return repository.compareAndSet(key, raw, value);
  await repository.set(key, value);
  return true;
}

async function writeConfigState(repository: ConfigRepository, raw: string | undefined, configs: StoredLarkConfig[]) {
  return writeConfigKey(repository, larkBotsConfigKey, raw, JSON.stringify(configs));
}

function parseGroupToolsMigrationState(raw: string | undefined): StoredLarkGroupToolsMigrationState | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredLarkGroupToolsMigrationState>;
    if (parsed?.version !== 1 || typeof parsed.completedAt !== 'string' || !parsed.completedAt.trim()) return undefined;
    const migratedAppIds = Array.isArray(parsed.migratedAppIds)
      ? parsed.migratedAppIds.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      : [];
    const migratedNames = Array.isArray(parsed.migratedNames)
      ? parsed.migratedNames.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      : [];
    return {
      version: 1,
      completedAt: parsed.completedAt.trim(),
      migratedAppIds,
      migratedNames,
      ...(typeof parsed.noticeId === 'string' && parsed.noticeId.trim() ? { noticeId: parsed.noticeId.trim() } : {}),
      ...(typeof parsed.dismissedAt === 'string' && parsed.dismissedAt.trim() ? { dismissedAt: parsed.dismissedAt.trim() } : {})
    };
  } catch {
    return undefined;
  }
}

function toPendingMigrationNotice(state: StoredLarkGroupToolsMigrationState | undefined): LarkGroupToolsMigrationNotice | undefined {
  if (!state || !state.noticeId || state.dismissedAt || state.migratedAppIds.length === 0) return undefined;
  return {
    id: state.noticeId,
    completedAt: state.completedAt,
    migratedAppIds: state.migratedAppIds,
    migratedNames: state.migratedNames.length === state.migratedAppIds.length
      ? state.migratedNames
      : state.migratedAppIds
  };
}

export async function readLarkGroupToolsMigrationNotice(repository?: ConfigRepository): Promise<LarkGroupToolsMigrationNotice | undefined> {
  if (!repository) return undefined;
  return toPendingMigrationNotice(parseGroupToolsMigrationState(await repository.get(larkGroupToolsMigrationKey)));
}

export async function ackLarkGroupToolsMigrationNotice(repository: ConfigRepository | undefined, noticeId: string): Promise<boolean> {
  const id = noticeId.trim();
  if (!repository || !id) return false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await repository.get(larkGroupToolsMigrationKey);
    const state = parseGroupToolsMigrationState(raw);
    if (!state || state.noticeId !== id) return false;
    if (state.dismissedAt) return true;
    const next: StoredLarkGroupToolsMigrationState = { ...state, dismissedAt: new Date().toISOString() };
    if (await writeConfigKey(repository, larkGroupToolsMigrationKey, raw, JSON.stringify(next))) return true;
  }
  return false;
}

/**
 * 一次性升级迁移（Issue #145）：将存量 `groupToolsEnabled !== true` 且未迁移过的机器人
 * 置为 `groupToolsEnabled: true, groupToolsAllowSend: true`，并写入全局与单机器人迁移标记。
 * 迁移完成后即使管理员再手动关闭，后续启动也不会再次强开；已有显式 `true` 的机器人不被改写。
 */
export async function migrateLarkGroupToolsDefaultOn(
  repository?: ConfigRepository,
  options: { now?: () => string; maxAttempts?: number } = {}
): Promise<LarkGroupToolsMigrationResult> {
  if (!repository) return { migrated: false, alreadyMigrated: false, migratedAppIds: [] };
  const maxAttempts = options.maxAttempts ?? 5;
  const completedAt = (options.now ?? (() => new Date().toISOString()))();
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const rawFlag = await repository.get(larkGroupToolsMigrationKey);
    if (parseGroupToolsMigrationState(rawFlag)) {
      return { migrated: false, alreadyMigrated: true, migratedAppIds: [] };
    }
    const { raw, configs } = await readLarkConfigState(repository);
    const targets = configs.filter(config => config.groupToolsEnabled !== true && !config.groupToolsMigratedAt);
    if (targets.length === 0) {
      const doneState: StoredLarkGroupToolsMigrationState = {
        version: 1,
        completedAt,
        migratedAppIds: [],
        migratedNames: []
      };
      if (await writeConfigKey(repository, larkGroupToolsMigrationKey, rawFlag, JSON.stringify(doneState))) {
        return { migrated: false, alreadyMigrated: false, migratedAppIds: [] };
      }
      continue;
    }
    const targetIds = new Set(targets.map(config => config.appId));
    const nextConfigs = configs.map(config => (
      targetIds.has(config.appId)
        ? {
            ...config,
            revision: randomUUID(),
            groupToolsEnabled: true,
            groupToolsAllowSend: true,
            groupToolsMigratedAt: completedAt
          }
        : config
    ));
    if (!await writeConfigState(repository, raw, nextConfigs)) {
      continue;
    }
    const migratedAppIds = targets.map(config => config.appId);
    const migratedNames = targets.map(config => config.name?.trim() || config.appId);
    const noticeId = randomUUID();
    const doneState: StoredLarkGroupToolsMigrationState = {
      version: 1,
      completedAt,
      migratedAppIds,
      migratedNames,
      noticeId
    };
    const recorded = await writeConfigKey(repository, larkGroupToolsMigrationKey, rawFlag, JSON.stringify(doneState));
    if (!recorded) {
      return { migrated: false, alreadyMigrated: true, migratedAppIds: [] };
    }
    return {
      migrated: true,
      alreadyMigrated: false,
      migratedAppIds,
      notice: toPendingMigrationNotice(doneState)
    };
  }
  return { migrated: false, alreadyMigrated: false, migratedAppIds: [] };
}

export async function readLarkConfig(repository?: ConfigRepository, appId?: string): Promise<StoredLarkConfig | undefined> {
  const configs = await readLarkConfigs(repository);
  return appId ? configs.find(config => config.appId === appId) : configs[0];
}

export const publicLarkConfig = (
  config: StoredLarkConfig,
  activeAppIds: ReadonlySet<string> = new Set(),
  duplicateNames: ReadonlySet<string> = new Set(),
  reactionFallback?: {
    legacyAvatarConfig?: LegacyAvatarReactionConfigLike | null;
    migrationCompleted?: boolean;
  }
): PublicLarkConfig => {
  const authMode = resolveLarkAuthMode(config.authMode);
  const clientAssertion = publicLarkClientAssertion(config.clientAssertion);
  const effectiveReactionTrigger = resolveEffectiveBotReactionTriggerConfig(
    config,
    reactionFallback?.legacyAvatarConfig,
    { migrationCompleted: reactionFallback?.migrationCompleted === true }
  );
  return {
    configured: true,
    appId: config.appId,
    authMode,
    hasAppSecret: Boolean(config.appSecret?.trim()),
    ...(clientAssertion ? { clientAssertion } : {}),
    ...(config.domain ? { domain: config.domain } : {}),
    ...(config.oauthBaseUrl ? { oauthBaseUrl: config.oauthBaseUrl } : {}),
    name: config.name ?? config.appId,
    tabLabel: duplicateNames.has((config.name ?? config.appId).toLowerCase()) ? `${config.name ?? config.appId} · ${config.appId}` : config.name ?? config.appId,
    setupComplete: Boolean(config.defaultAgentId),
    ...(config.avatarUrl ? { avatarUrl: config.avatarUrl } : {}),
    ...(config.workspace ? { workspace: config.workspace } : {}),
    ...(config.projectRootDir ? { projectRootDir: config.projectRootDir } : {}),
    ...(config.projectOwnerOpenId ? { projectOwnerOpenId: config.projectOwnerOpenId } : {}),
    ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
    ...(config.defaultAgentId ? { defaultAgentId: config.defaultAgentId } : {}),
    ...(config.defaultModel ? { defaultModel: config.defaultModel } : {}),
    ...(config.defaultReasoningEffort ? { defaultReasoningEffort: config.defaultReasoningEffort } : {}),
    preInjectPrompt: config.preInjectPrompt,
    listening: config.listening,
    activeListening: activeAppIds.has(config.appId),
    groupToolsEnabled: config.groupToolsEnabled,
    groupToolsAllowSend: config.groupToolsAllowSend,
    groupSessionScope: config.groupSessionScope,
    groupMainReplyMode: config.groupMainReplyMode === 'thread' ? 'thread' : defaultLarkGroupMainReplyMode,
    sessionRoute: config.sessionRoute === 'main' ? 'main' : defaultLarkSessionRoute,
    mainRouteFallback: config.mainRouteFallback === 'reject' ? 'reject' : defaultLarkMainRouteFallback,
    pushIntervalMs: config.pushIntervalMs,
    traceLimit: config.traceLimit ?? defaultLarkTraceLimit,
    hideTraceOnComplete: config.hideTraceOnComplete,
    quietReply: config.quietReply === true,
    soloGroupAutoWake: config.soloGroupAutoWake !== false,
    reactionResponseEnabled: config.reactionResponseEnabled !== false,
    ackReactionEnabled: config.ackReactionEnabled !== false,
    ackReactionEmoji: normalizeLarkAckReactionEmoji(config.ackReactionEmoji),
    showQueuedCard: config.showQueuedCard !== false,
    mentionOnProgressCard: config.mentionOnProgressCard === true,
    queuedSteerMode: config.queuedSteerMode === 'mid-turn' ? 'mid-turn' : 'interrupt',
    queuedSteerFallbackToInterrupt: config.queuedSteerMode === 'mid-turn' && config.queuedSteerFallbackToInterrupt === true,
    turnSync: normalizeLarkTurnSyncConfig(config.turnSync),
    superagent: normalizeLarkSuperagentConfig(config.superagent),
    reactionConfirmation: normalizeLarkReactionConfirmationConfig(config.reactionConfirmation),
    reactionTrigger: effectiveReactionTrigger.config,
    reactionTriggerConfigured: config.reactionTrigger !== undefined,
    reactionTriggerSource: effectiveReactionTrigger.source,
    allowedUsers: config.allowedUsers,
    allowedUserNames: config.allowedUserNames ?? [],
    allowedEmails: config.allowedEmails,
    allowedBots: config.allowedBots,
    allowedBotNames: config.allowedBotNames ?? [],
    peerBotsAllowed: config.peerBotsAllowed,
    highRiskAllowedUsers: config.highRiskAllowedUsers,
    highRiskAllowedUserNames: config.highRiskAllowedUserNames ?? [],
    highRiskAllowedEmails: config.highRiskAllowedEmails,
    highRiskPattern: config.highRiskPattern,
    gateEnabled: config.gateEnabled,
    softGateEnabled: config.softGateEnabled,
    hardGateEnabled: config.hardGateEnabled,
    hookTrustConfirmed: config.hookTrustConfirmed
  };
};

export const publicLarkConfigs = (
  configs: StoredLarkConfig[],
  runtime: {
    activeAppIds?: readonly string[];
    listeningDisabled?: boolean;
    listeningDisabledSource?: StartupFlagSource;
    groupToolsMigrationNotice?: LarkGroupToolsMigrationNotice;
    legacyAvatarReactionConfig?: LegacyAvatarReactionConfigLike | null;
    reactionTriggerMigrationCompleted?: boolean;
  } = {}
): PublicLarkConfigCollection => {
  const active = new Set(runtime.activeAppIds ?? []);
  const counts = new Map<string, number>();
  for (const config of configs) {
    const key = (config.name ?? config.appId).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const duplicateNames = new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
  const reactionFallback = {
    legacyAvatarConfig: runtime.legacyAvatarReactionConfig,
    migrationCompleted: runtime.reactionTriggerMigrationCompleted === true
  };
  return {
    configured: configs.length > 0,
    bots: configs.map(config => publicLarkConfig(config, active, duplicateNames, reactionFallback)),
    listeningDisabled: runtime.listeningDisabled === true,
    ...(runtime.listeningDisabled === true && runtime.listeningDisabledSource ? { listeningDisabledSource: runtime.listeningDisabledSource } : {}),
    ...(runtime.groupToolsMigrationNotice ? { groupToolsMigrationNotice: runtime.groupToolsMigrationNotice } : {})
  };
};

/**
 * 更新白名单（支持飞书显示姓名与 `ou_` 开头 `open_id` 混填，并支持显式传入已选定的 `LarkAllowedUser[]`）：
 * - 格式非法条目（如含 `@` 的邮箱、`on_`/`oc_`/`cli_` 错误前缀、残缺 `ou_`）在配置保存期直接拦截；
 * - 合法 `ou_*` 直填条目直接落盘至 `users`，跳过运行时扫群，彻底解决重名与纯私聊场景；
 * - 未修改的已绑定姓名保留原 `open_id`；新姓名延后解析；空数组显式清除限制。
 */
function updateAllowlist(
  inputUsers: LarkAllowedUser[] | undefined,
  inputNames: string[] | undefined,
  currentUsers: LarkAllowedUser[] = [],
  currentNames: string[] = [],
  preserveBinding = true,
  target: LarkAllowlistTarget = 'user'
) {
  if (inputNames === undefined) {
    if (inputUsers === undefined) return { users: currentUsers, names: currentNames };
    const normalizedUsers = normalizeAllowedUsers(inputUsers);
    if (normalizedUsers.length > 50) throw new LarkServiceError('LARK_TOO_MANY_USER_NAMES', '一次最多配置 50 个白名单成员', 400);
    return { users: normalizedUsers, names: [] };
  }

  const rawEntries = normalizeNames(inputNames);
  const usersMap = new Map<string, LarkAllowedUser>();
  const pendingNamesMap = new Map<string, string>();

  if (inputUsers !== undefined) {
    for (const user of normalizeAllowedUsers(inputUsers)) {
      usersMap.set(user.openId, user);
    }
  }

  const currentByOpenId = new Map<string, LarkAllowedUser>();
  const currentByNameKey = new Map<string, LarkAllowedUser[]>();
  if (preserveBinding) {
    for (const user of currentUsers) {
      currentByOpenId.set(user.openId, user);
      const nameKey = normalizeLarkAllowlistNameKey(user.name);
      if (nameKey) {
        const list = currentByNameKey.get(nameKey);
        if (list) list.push(user);
        else currentByNameKey.set(nameKey, [user]);
      }
    }
  }

  for (const entry of rawEntries) {
    const classified = classifyLarkAllowlistEntry(entry);
    if (classified.kind === 'invalid') {
      throw new LarkServiceError(
        'INVALID_LARK_ALLOWLIST_ENTRY',
        formatLarkAllowlistInvalidReason(entry, classified.invalidReason ?? 'empty', 'zh-CN', target),
        400,
        { entry, reason: classified.invalidReason }
      );
    }
    if (classified.kind === 'open_id') {
      if (!usersMap.has(classified.normalized)) {
        const preserved = currentByOpenId.get(classified.normalized);
        usersMap.set(classified.normalized, {
          openId: classified.normalized,
          name: preserved?.name || classified.normalized
        });
      }
      continue;
    }
    const nameKey = normalizeLarkAllowlistNameKey(classified.normalized);
    if (preserveBinding) {
      const currentMatches = currentByNameKey.get(nameKey) ?? [];
      if (currentMatches.length === 1) {
        const only = currentMatches[0]!;
        if (!usersMap.has(only.openId)) usersMap.set(only.openId, only);
        continue;
      }
    }
    if (!pendingNamesMap.has(nameKey)) {
      pendingNamesMap.set(nameKey, classified.normalized);
    }
  }

  if (usersMap.size + pendingNamesMap.size > 50) {
    throw new LarkServiceError('LARK_TOO_MANY_USER_NAMES', '一次最多配置 50 个白名单成员', 400);
  }
  return { users: [...usersMap.values()], names: [...pendingNamesMap.values()] };
}

export async function saveLarkConfig(repository: ConfigRepository | undefined, agents: AgentRepository | undefined, input: SaveLarkConfigInput): Promise<StoredLarkConfig[]> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const saved = await saveLarkConfigAttempt(repository, agents, input);
    if (saved) return saved;
  }
  throw new LarkServiceError('LARK_CONFIG_CONFLICT', '配置正在被并发更新，请重试保存', 409);
}

async function saveLarkConfigAttempt(repository: ConfigRepository | undefined, agents: AgentRepository | undefined, input: SaveLarkConfigInput): Promise<StoredLarkConfig[] | undefined> {
  if (!repository) throw new LarkServiceError('LARK_CONFIG_STORAGE_UNAVAILABLE', 'Lark configuration storage is unavailable', 503);
  const { raw, configs } = await readLarkConfigState(repository);
  const originalAppId = input.originalAppId?.trim();
  const index = originalAppId ? configs.findIndex(config => config.appId === originalAppId) : -1;
  if (originalAppId && index < 0) throw new LarkServiceError('LARK_BOT_NOT_FOUND', `Unknown Lark bot: ${originalAppId}`, 404);
  const current = index >= 0 ? configs[index] : undefined;
  const appId = input.appId?.trim() || current?.appId;
  if (input.authMode !== undefined && !(larkAuthModes as readonly string[]).includes(input.authMode)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `Unsupported authMode: ${String(input.authMode)}`, 400);
  }
  const authMode: LarkAuthMode = input.authMode ?? resolveLarkAuthMode(current?.authMode);
  const clearAppSecret = input.clearAppSecret === true;
  if (clearAppSecret && authMode !== 'client_assertion') {
    throw new LarkServiceError('INVALID_LARK_CONFIG', 'Cannot clear App Secret while authMode is app_secret', 400);
  }
  const appSecret = clearAppSecret ? undefined : (input.appSecret?.trim() || current?.appSecret);
  const clientAssertion = input.clientAssertion !== undefined
    ? normalizeLarkClientAssertionConfig(input.clientAssertion, current?.clientAssertion)
    : current?.clientAssertion;
  const domain = input.domain === undefined ? current?.domain : normalizeLarkEndpointUrl(input.domain, 'domain');
  const oauthBaseUrl = input.oauthBaseUrl === undefined ? current?.oauthBaseUrl : normalizeLarkEndpointUrl(input.oauthBaseUrl, 'oauthBaseUrl');
  const name = input.name === undefined ? current?.name : input.name.trim() || undefined;
  // 未提供时保留当前值：头像只在 stage: 'lark' 的保存里带上，其余保存不能把它抹掉。
  const avatarUrl = input.avatarUrl === undefined ? current?.avatarUrl : input.avatarUrl.trim() || undefined;
  const workspace = input.workspace === undefined ? current?.workspace : input.workspace.trim() || undefined;
  const projectRootDir = input.projectRootDir === undefined ? current?.projectRootDir : input.projectRootDir.trim() || undefined;
  const projectOwnerOpenId = input.projectOwnerOpenId === undefined ? current?.projectOwnerOpenId : input.projectOwnerOpenId.trim() || undefined;
  const webBaseUrl = input.webBaseUrl === undefined ? current?.webBaseUrl : normalizeWebBaseUrl(input.webBaseUrl);
  const defaultAgentId = input.defaultAgentId?.trim() || current?.defaultAgentId;
  const listening = input.listening ?? current?.listening ?? false;
  const groupToolsEnabled = input.groupToolsEnabled ?? current?.groupToolsEnabled ?? defaultLarkGroupToolsEnabled;
  const groupToolsAllowSend = groupToolsEnabled && (input.groupToolsAllowSend ?? current?.groupToolsAllowSend ?? defaultLarkGroupToolsAllowSend);
  if (input.groupSessionScope !== undefined && !(larkGroupSessionScopes as readonly string[]).includes(input.groupSessionScope)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `Unsupported groupSessionScope: ${String(input.groupSessionScope)}`, 400);
  }
  if (input.groupMainReplyMode !== undefined && !(larkGroupMainReplyModes as readonly string[]).includes(input.groupMainReplyMode)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `Unsupported groupMainReplyMode: ${String(input.groupMainReplyMode)}`, 400);
  }
  if (input.sessionRoute !== undefined && !(larkSessionRoutes as readonly string[]).includes(input.sessionRoute)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `Unsupported sessionRoute: ${String(input.sessionRoute)}`, 400);
  }
  if (input.mainRouteFallback !== undefined && !(larkMainRouteFallbacks as readonly string[]).includes(input.mainRouteFallback)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `Unsupported mainRouteFallback: ${String(input.mainRouteFallback)}`, 400);
  }
  const groupSessionScope: LarkGroupSessionScope = input.groupSessionScope
    ?? current?.groupSessionScope
    ?? defaultLarkGroupSessionScope;
  const groupMainReplyMode: LarkGroupMainReplyMode = input.groupMainReplyMode
    ?? current?.groupMainReplyMode
    ?? defaultLarkGroupMainReplyMode;
  const sessionRoute: LarkSessionRoute = input.sessionRoute
    ?? current?.sessionRoute
    ?? defaultLarkSessionRoute;
  const mainRouteFallback: LarkMainRouteFallback = input.mainRouteFallback
    ?? current?.mainRouteFallback
    ?? defaultLarkMainRouteFallback;
  const pushIntervalMs = input.pushIntervalMs ?? current?.pushIntervalMs ?? defaultLarkPushIntervalMs;
  const traceLimit = input.traceLimit === undefined ? current?.traceLimit ?? defaultLarkTraceLimit : input.traceLimit ?? defaultLarkTraceLimit;
  const hideTraceOnComplete = input.hideTraceOnComplete ?? current?.hideTraceOnComplete ?? true;
  const quietReply = input.quietReply ?? current?.quietReply ?? false;
  const soloGroupAutoWake = input.soloGroupAutoWake ?? current?.soloGroupAutoWake ?? true;
  const reactionResponseEnabled = input.reactionResponseEnabled ?? current?.reactionResponseEnabled ?? defaultLarkReactionResponseEnabled;
  const ackReactionEnabled = input.ackReactionEnabled ?? current?.ackReactionEnabled ?? defaultLarkAckReactionEnabled;
  const ackReactionEmoji = validateLarkAckReactionEmojiInput(
    input.ackReactionEmoji,
    normalizeLarkAckReactionEmoji(current?.ackReactionEmoji)
  );
  const showQueuedCard = input.showQueuedCard ?? current?.showQueuedCard ?? defaultLarkShowQueuedCard;
  const mentionOnProgressCard = input.mentionOnProgressCard ?? current?.mentionOnProgressCard ?? defaultLarkMentionOnProgressCard;
  const queuedSteerMode: LarkQueuedSteerMode = input.queuedSteerMode === 'mid-turn' || input.queuedSteerMode === 'interrupt'
    ? input.queuedSteerMode
    : (current?.queuedSteerMode ?? defaultLarkQueuedSteerMode);
  const queuedSteerFallbackToInterrupt = queuedSteerMode === 'mid-turn'
    && (input.queuedSteerFallbackToInterrupt ?? current?.queuedSteerFallbackToInterrupt ?? defaultLarkQueuedSteerFallbackToInterrupt);
  const turnSync = normalizeLarkTurnSyncConfig(input.turnSync, normalizeLarkTurnSyncConfig(current?.turnSync));
  const superagent = normalizeLarkSuperagentConfig(input.superagent, normalizeLarkSuperagentConfig(current?.superagent));
  const reactionConfirmation = validateLarkReactionConfirmationConfigInput(
    input.reactionConfirmation,
    normalizeLarkReactionConfirmationConfig(current?.reactionConfirmation)
  );
  const reactionTrigger = input.reactionTrigger !== undefined
    ? validateLarkBotReactionTriggerConfigInput(
        input.reactionTrigger,
        normalizeLarkBotReactionTriggerConfig(current?.reactionTrigger)
      )
    : current?.reactionTrigger;
  const defaultModel = input.defaultModel === undefined ? current?.defaultModel : input.defaultModel.trim() || undefined;
  const defaultReasoningEffort = input.defaultReasoningEffort === undefined ? current?.defaultReasoningEffort : input.defaultReasoningEffort.trim() || undefined;
  const preInjectPrompt = input.preInjectPrompt === undefined ? current?.preInjectPrompt ?? '' : input.preInjectPrompt.trim();
  const identityUnchanged = current?.appId === appId;
  const { users: allowedUsers, names: allowedUserNames } = updateAllowlist(input.allowedUsers, input.allowedUserNames, current?.allowedUsers, current?.allowedUserNames, identityUnchanged, 'user');
  const allowedEmails = input.allowedEmails === undefined ? current?.allowedEmails ?? [] : normalizeEmails(input.allowedEmails);
  const { users: allowedBots, names: allowedBotNames } = updateAllowlist(input.allowedBots, input.allowedBotNames, current?.allowedBots, current?.allowedBotNames, identityUnchanged, 'bot');
  const peerBotsAllowed = input.peerBotsAllowed === undefined ? current?.peerBotsAllowed ?? true : input.peerBotsAllowed;
  const { users: highRiskAllowedUsers, names: highRiskAllowedUserNames } = updateAllowlist(input.highRiskAllowedUsers, input.highRiskAllowedUserNames, current?.highRiskAllowedUsers, current?.highRiskAllowedUserNames, identityUnchanged, 'user');
  const highRiskAllowedEmails = input.highRiskAllowedEmails === undefined ? current?.highRiskAllowedEmails ?? [] : normalizeEmails(input.highRiskAllowedEmails);
  const highRiskPattern = input.highRiskPattern === undefined ? current?.highRiskPattern ?? defaultHighRiskPattern : input.highRiskPattern.trim() || defaultHighRiskPattern;
  const gateEnabled = input.gateEnabled ?? current?.gateEnabled ?? false;
  const softGateEnabled = gateEnabled;
  const hardGateEnabled = gateEnabled && (input.hardGateEnabled ?? current?.hardGateEnabled ?? false);
  const hookTrustConfirmed = input.hookTrustConfirmed ?? current?.hookTrustConfirmed ?? false;
  if (!appId) throw new LarkServiceError('INVALID_LARK_CONFIG', 'App ID is required', 400);
  if (authMode === 'app_secret' && !appSecret) throw new LarkServiceError('INVALID_LARK_CONFIG', 'App Secret is required', 400);
  if (authMode === 'client_assertion') {
    if (!clientAssertion) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Client assertion configuration is required when authMode is client_assertion', 400);
    // Validate that OAuth base URL can be resolved for the configured domain.
    resolveOauthBaseUrl({ domain, oauthBaseUrl });
  }
  if (input.stage === 'agent' && !defaultAgentId) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Default Agent is required', 400);
  if (current?.hardGateEnabled && defaultAgentId !== current.defaultAgentId) throw new LarkServiceError('HARD_GATE_AGENT_LOCKED', 'Disable and save the hard gate before changing the default Agent', 409);
  if (workspace && !isAbsolute(workspace)) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Workspace must be an absolute path', 400);
  if (projectRootDir && !isAbsolute(projectRootDir) && !projectRootDir.startsWith('~/') && projectRootDir !== '~') {
    throw new LarkServiceError('INVALID_LARK_CONFIG', 'Project root directory must be an absolute path or start with ~/', 400);
  }
  if (projectOwnerOpenId && !projectOwnerOpenId.startsWith('ou_')) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', 'Project owner open_id must start with ou_', 400);
  }
  if (!Number.isInteger(pushIntervalMs) || pushIntervalMs < 500 || pushIntervalMs > 20_000) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Push interval must be an integer between 500 and 20000 milliseconds', 400);
  if (!Number.isInteger(traceLimit) || traceLimit < 1) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Trace limit must be a positive integer', 400);
  const patternValidation = validateHighRiskPattern(highRiskPattern);
  if (!patternValidation.valid) throw new LarkServiceError('INVALID_HIGH_RISK_PATTERN', patternValidation.error, 400);
  const validatingDefaultAgent = input.defaultAgentId !== undefined || input.stage !== 'lark';
  if (validatingDefaultAgent && agents && defaultAgentId && !(await agents.get(defaultAgentId))) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `Unknown default Agent: ${defaultAgentId}`, 400);
  }
  const duplicate = configs.find((config, configIndex) => config.appId === appId && configIndex !== index);
  if (duplicate) throw new LarkServiceError('LARK_BOT_ALREADY_CONFIGURED', `Lark bot ${appId} already has a configuration panel`, 409);
  const config: StoredLarkConfig = {
    revision: randomUUID(),
    appId,
    ...(authMode !== 'app_secret' ? { authMode } : {}),
    ...(appSecret ? { appSecret } : {}),
    ...(clientAssertion ? { clientAssertion } : {}),
    ...(domain ? { domain } : {}),
    ...(oauthBaseUrl ? { oauthBaseUrl } : {}),
    ...(name ? { name } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(workspace ? { workspace } : {}),
    ...(projectRootDir ? { projectRootDir } : {}),
    ...(projectOwnerOpenId ? { projectOwnerOpenId } : {}),
    ...(webBaseUrl ? { webBaseUrl } : {}),
    ...(defaultAgentId ? { defaultAgentId } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    preInjectPrompt,
    listening,
    groupToolsEnabled,
    groupToolsAllowSend,
    ...(current?.groupToolsMigratedAt ? { groupToolsMigratedAt: current.groupToolsMigratedAt } : {}),
    groupSessionScope,
    groupMainReplyMode,
    sessionRoute,
    mainRouteFallback,
    pushIntervalMs,
    traceLimit,
    hideTraceOnComplete,
    quietReply,
    soloGroupAutoWake,
    reactionResponseEnabled,
    ackReactionEnabled,
    ackReactionEmoji,
    showQueuedCard,
    mentionOnProgressCard,
    queuedSteerMode,
    queuedSteerFallbackToInterrupt,
    turnSync,
    superagent,
    reactionConfirmation,
    ...(reactionTrigger !== undefined ? { reactionTrigger } : {}),
    ...(current?.reactionTriggerMigratedAt ? { reactionTriggerMigratedAt: current.reactionTriggerMigratedAt } : {}),
    allowedUsers,
    allowedUserNames,
    allowedEmails,
    allowedBots,
    allowedBotNames,
    peerBotsAllowed,
    highRiskAllowedUsers,
    highRiskAllowedUserNames,
    highRiskAllowedEmails,
    highRiskPattern,
    gateEnabled,
    softGateEnabled,
    hardGateEnabled,
    hookTrustConfirmed
  };
  if (index >= 0) configs[index] = config;
  else configs.push(config);
  return await writeConfigState(repository, raw, configs) ? configs : undefined;
}

export async function deleteLarkConfig(repository: ConfigRepository | undefined, appId: string): Promise<StoredLarkConfig[]> {
  if (!repository) throw new LarkServiceError('LARK_CONFIG_STORAGE_UNAVAILABLE', 'Lark configuration storage is unavailable', 503);
  for (let attempt = 0; attempt < 5; attempt++) {
    const { raw, configs } = await readLarkConfigState(repository);
    const next = configs.filter(config => config.appId !== appId);
    if (next.length === configs.length) throw new LarkServiceError('LARK_BOT_NOT_FOUND', `Unknown Lark bot: ${appId}`, 404);
    if (await writeConfigState(repository, raw, next)) return next;
  }
  throw new LarkServiceError('LARK_CONFIG_CONFLICT', '配置正在被并发更新，请重试删除', 409);
}

/** 一次性幂等 CAS 迁移：将旧版 AI 飞书分身全局表情触发策略迁入对应飞书机器人配置（Issue #159）。 */
export async function migrateLarkReactionTriggerConfig(
  repository: ConfigRepository | undefined,
  legacyAvatarConfig: LegacyAvatarReactionConfigLike | null | undefined,
  options: { now?: () => string; maxAttempts?: number } = {}
): Promise<LarkReactionTriggerMigrationResult> {
  return migrateLarkReactionTriggerToBots(
    repository,
    legacyAvatarConfig,
    {
      readState: repo => readLarkConfigState(repo),
      writeState: (repo, raw, configs) => writeConfigState(repo, raw, configs)
    },
    options
  );
}

/** 原子 CAS 更新单个飞书机器人的表情触发配置（供 Web 设置页与飞书内指令/卡片共用）。 */
export async function updateBotReactionTrigger(
  repository: ConfigRepository | undefined,
  appId: string,
  input: LarkBotReactionTriggerConfigInput,
  options: {
    legacyAvatarConfig?: LegacyAvatarReactionConfigLike | null;
    migrationCompleted?: boolean;
  } = {}
): Promise<{
  configs: StoredLarkConfig[];
  bot: StoredLarkConfig;
  before: LarkBotReactionTriggerConfig;
  after: LarkBotReactionTriggerConfig;
}> {
  if (!repository) throw new LarkServiceError('LARK_CONFIG_STORAGE_UNAVAILABLE', 'Lark configuration storage is unavailable', 503);
  const targetAppId = appId.trim();
  if (!targetAppId) throw new LarkServiceError('INVALID_LARK_CONFIG', 'appId is required', 400);
  for (let attempt = 0; attempt < 5; attempt++) {
    const { raw, configs } = await readLarkConfigState(repository);
    const index = configs.findIndex(item => item.appId === targetAppId);
    if (index < 0) throw new LarkServiceError('LARK_BOT_NOT_FOUND', `Unknown Lark bot: ${targetAppId}`, 404);
    const current = configs[index]!;
    const before = resolveEffectiveBotReactionTriggerConfig(current, options.legacyAvatarConfig, {
      migrationCompleted: options.migrationCompleted === true
    }).config;
    const after = validateLarkBotReactionTriggerConfigInput(input, before);
    const updatedBot: StoredLarkConfig = {
      ...current,
      revision: randomUUID(),
      reactionTrigger: after
    };
    const nextConfigs = configs.map((item, idx) => (idx === index ? updatedBot : item));
    if (await writeConfigState(repository, raw, nextConfigs)) {
      return { configs: nextConfigs, bot: updatedBot, before, after };
    }
  }
  throw new LarkServiceError('LARK_CONFIG_CONFLICT', '表情触发配置正在被并发更新，请重试', 409);
}

/** 原子 CAS 批量动作：将某个机器人（或指定规则）的表情触发设置复制/应用到全部或指定机器人（Issue #159）。 */
export async function applyReactionTriggerToBots(
  repository: ConfigRepository | undefined,
  input: {
    sourceAppId?: string;
    reactionTrigger?: LarkBotReactionTriggerConfigInput;
    targetAppIds?: string[];
    legacyAvatarConfig?: LegacyAvatarReactionConfigLike | null;
    migrationCompleted?: boolean;
  }
): Promise<{
  configs: StoredLarkConfig[];
  updatedAppIds: string[];
  appliedConfig: LarkBotReactionTriggerConfig;
}> {
  if (!repository) throw new LarkServiceError('LARK_CONFIG_STORAGE_UNAVAILABLE', 'Lark configuration storage is unavailable', 503);
  for (let attempt = 0; attempt < 5; attempt++) {
    const { raw, configs } = await readLarkConfigState(repository);
    if (configs.length === 0) {
      throw new LarkServiceError('LARK_BOT_NOT_FOUND', '尚未配置任何飞书机器人', 404);
    }
    const sourceAppId = input.sourceAppId?.trim();
    const sourceBot = sourceAppId ? configs.find(item => item.appId === sourceAppId) : undefined;
    if (sourceAppId && !sourceBot) {
      throw new LarkServiceError('LARK_BOT_NOT_FOUND', `Unknown source Lark bot: ${sourceAppId}`, 404);
    }
    const sourceBase = sourceBot
      ? resolveEffectiveBotReactionTriggerConfig(sourceBot, input.legacyAvatarConfig, {
          migrationCompleted: input.migrationCompleted === true
        }).config
      : defaultLarkBotReactionTriggerConfig;
    const appliedConfig = input.reactionTrigger !== undefined
      ? validateLarkBotReactionTriggerConfigInput(input.reactionTrigger, sourceBase)
      : normalizeLarkBotReactionTriggerConfig(sourceBase);

    const requestedTargets = Array.isArray(input.targetAppIds) && input.targetAppIds.length > 0
      ? new Set(input.targetAppIds.map(id => id.trim()).filter(Boolean))
      : undefined;
    const updatedAppIds: string[] = [];
    const nextConfigs = configs.map(bot => {
      if (requestedTargets && !requestedTargets.has(bot.appId)) return bot;
      updatedAppIds.push(bot.appId);
      return {
        ...bot,
        revision: randomUUID(),
        reactionTrigger: { ...appliedConfig, emojis: [...appliedConfig.emojis] }
      };
    });
    if (updatedAppIds.length === 0) {
      throw new LarkServiceError('LARK_BOT_NOT_FOUND', '未找到可应用的目标飞书机器人', 404);
    }
    if (await writeConfigState(repository, raw, nextConfigs)) {
      return { configs: nextConfigs, updatedAppIds, appliedConfig };
    }
  }
  throw new LarkServiceError('LARK_CONFIG_CONFLICT', '表情触发配置正在被并发更新，请重试', 409);
}
