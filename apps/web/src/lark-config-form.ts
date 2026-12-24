import {
  DEFAULT_LARK_ACK_REACTION_EMOJI,
  DEFAULT_LARK_SUPERAGENT_CONFIG,
  defaultLarkGroupToolsAllowSend,
  defaultLarkGroupToolsEnabled,
  defaultLarkMentionOnProgressCard,
  formatModelDisplayId,
  normalizeLarkReactionEmoji,
  normalizeLarkSuperagentConfig,
  resolveLarkReactionTriggerEmojis,
  type Locale
} from '@agent-dock/agent-dock-shared';
import type {
  LarkAssertionProviderType,
  LarkAuthMode,
  LarkAvatarConfigRecord,
  LarkBotConfig,
  LarkBotReactionTriggerConfig,
  LarkBotReactionTriggerConfigInput,
  LarkClientAssertionConfigInput,
  LarkGroupMainReplyMode,
  LarkGroupSessionScope,
  LarkGroupToolsMigrationNotice,
  LarkJwtAlgorithm,
  LarkMainRouteFallback,
  LarkReactionConfirmationConfig,
  LarkReactionConfirmationConfigInput,
  LarkSessionRoute,
  LarkSuperagentConfig,
  LarkSuperagentConfigInput,
  LarkTurnSyncConfig,
  LarkTurnSyncConfigInput
} from './api';
import { bi, getCurrentLocale } from './i18n';

export function normalizeLarkAckEmojiForm(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_LARK_ACK_REACTION_EMOJI;
  return normalizeLarkReactionEmoji(value) || DEFAULT_LARK_ACK_REACTION_EMOJI;
}

export const DEFAULT_LARK_SUPERAGENT: LarkSuperagentConfig = {
  ...DEFAULT_LARK_SUPERAGENT_CONFIG
};

export function normalizeLarkSuperagentForm(
  input?: LarkSuperagentConfigInput | null,
  fallback: LarkSuperagentConfig = DEFAULT_LARK_SUPERAGENT
): LarkSuperagentConfig {
  return normalizeLarkSuperagentConfig(input, fallback);
}

export const DEFAULT_LARK_TURN_SYNC: LarkTurnSyncConfig = {
  enabled: true,
  sources: {
    supervision: true,
    web: true,
    schedule: true,
    maintenance: false
  },
  filterSilentSchedule: true
};

export function normalizeLarkTurnSyncForm(
  input?: LarkTurnSyncConfigInput | null,
  fallback: LarkTurnSyncConfig = DEFAULT_LARK_TURN_SYNC
): LarkTurnSyncConfig {
  const base: LarkTurnSyncConfig = {
    enabled: typeof fallback.enabled === 'boolean' ? fallback.enabled : DEFAULT_LARK_TURN_SYNC.enabled,
    sources: {
      supervision: typeof fallback.sources?.supervision === 'boolean' ? fallback.sources.supervision : DEFAULT_LARK_TURN_SYNC.sources.supervision,
      web: typeof fallback.sources?.web === 'boolean' ? fallback.sources.web : DEFAULT_LARK_TURN_SYNC.sources.web,
      schedule: typeof fallback.sources?.schedule === 'boolean' ? fallback.sources.schedule : DEFAULT_LARK_TURN_SYNC.sources.schedule,
      maintenance: typeof fallback.sources?.maintenance === 'boolean' ? fallback.sources.maintenance : DEFAULT_LARK_TURN_SYNC.sources.maintenance
    },
    filterSilentSchedule: typeof fallback.filterSilentSchedule === 'boolean' ? fallback.filterSilentSchedule : DEFAULT_LARK_TURN_SYNC.filterSilentSchedule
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

/**
 * 新建飞书机器人表单的推荐默认值（仅作用于新建草稿；已保存的机器人始终按远端配置回填）。
 *
 * - `listening: true`：填完凭证并完成配置后直接上线接收消息，避免保存后无响应再折返开开关。
 * - `groupToolsEnabled / groupToolsAllowSend: true`：默认支持群内多 Agent 协作与 @ 交接。
 * - `groupSessionScope: 'chat'`：普通群主流消息默认全群共享上下文（话题内仍按话题隔离）。
 * - `turnSync`：默认开启系统督办 + Web 对话 + 定时任务（静默过滤）同步，关闭整理维护避免刷屏。
 */
export const DEFAULT_LARK_REACTION_CONFIRMATION: LarkReactionConfirmationConfig = {
  enabled: true,
  confirmEmojis: ['THUMBSUP', 'DONE', 'OK', 'CheckMark'],
  rejectEmojis: ['THUMBSDOWN', 'CROSS', 'NO', 'CrossMark'],
  targetScope: 'bot_messages',
  ackReply: true
};

export function normalizeLarkReactionConfirmationForm(
  input?: LarkReactionConfirmationConfigInput | null,
  fallback: LarkReactionConfirmationConfig = DEFAULT_LARK_REACTION_CONFIRMATION
): LarkReactionConfirmationConfig {
  return {
    enabled: typeof input?.enabled === 'boolean' ? input.enabled : fallback.enabled,
    confirmEmojis: Array.isArray(input?.confirmEmojis) && input.confirmEmojis.length > 0
      ? [...input.confirmEmojis]
      : [...fallback.confirmEmojis],
    rejectEmojis: Array.isArray(input?.rejectEmojis) && input.rejectEmojis.length > 0
      ? [...input.rejectEmojis]
      : [...fallback.rejectEmojis],
    targetScope: input?.targetScope === 'pending_only' ? 'pending_only' : input?.targetScope === 'bot_messages' ? 'bot_messages' : fallback.targetScope,
    ackReply: typeof input?.ackReply === 'boolean' ? input.ackReply : fallback.ackReply
  };
}

export const DEFAULT_LARK_BOT_REACTION_TRIGGER: LarkBotReactionTriggerConfig = {
  enabled: false,
  emojis: [],
  route: 'main',
  replyEnabled: false,
  replyMode: 'reply',
  ignoreBots: true,
  targetScope: 'all_messages',
  directed: true,
  multiBotMode: 'ask',
  sessionScope: 'chat'
};

export function normalizeLarkBotReactionTriggerForm(
  input?: LarkBotReactionTriggerConfigInput | null,
  fallback: LarkBotReactionTriggerConfig = DEFAULT_LARK_BOT_REACTION_TRIGGER
): LarkBotReactionTriggerConfig {
  const emojis = input?.emojis !== undefined
    ? resolveLarkReactionTriggerEmojis({ reactionTriggerEmojis: input.emojis })
    : input?.emoji !== undefined
      ? resolveLarkReactionTriggerEmojis({ reactionTriggerEmoji: input.emoji })
      : [...fallback.emojis];
  return {
    enabled: typeof input?.enabled === 'boolean' ? input.enabled : fallback.enabled,
    emojis,
    route: input?.route === 'ask' || input?.route === 'independent' || input?.route === 'main' ? input.route : fallback.route,
    replyEnabled: typeof input?.replyEnabled === 'boolean' ? input.replyEnabled : fallback.replyEnabled,
    replyMode: input?.replyMode === 'thread' ? 'thread' : input?.replyMode === 'reply' ? 'reply' : fallback.replyMode,
    ignoreBots: typeof input?.ignoreBots === 'boolean' ? input.ignoreBots : fallback.ignoreBots,
    targetScope: input?.targetScope === 'own_bot_messages'
      ? 'own_bot_messages'
      : input?.targetScope === 'all_messages'
        ? 'all_messages'
        : fallback.targetScope,
    directed: typeof input?.directed === 'boolean' ? input.directed : fallback.directed,
    multiBotMode: input?.multiBotMode === 'first'
      ? 'first'
      : input?.multiBotMode === 'ask'
        ? 'ask'
        : fallback.multiBotMode,
    sessionScope: input?.sessionScope === 'thread' || input?.sessionScope === 'message' || input?.sessionScope === 'chat'
      ? input.sessionScope
      : fallback.sessionScope
  };
}

/**
 * 读取某个飞书机器人最终生效的表情触发配置：
 * 优先采用服务端返回的机器人维度 `bot.reactionTrigger`；仅在旧版测试夹具/未迁移快照缺少该字段时回退旧全局 `avatarConfig`。
 */
export function resolveBotReactionTriggerConfig(
  bot: Pick<LarkBotConfig, 'appId' | 'listening' | 'reactionTrigger'> | undefined,
  legacyAvatarConfig?: LarkAvatarConfigRecord['config'] | null
): LarkBotReactionTriggerConfig {
  if (!bot) return { ...DEFAULT_LARK_BOT_REACTION_TRIGGER, emojis: [] };
  if (bot.reactionTrigger) {
    return normalizeLarkBotReactionTriggerForm(bot.reactionTrigger);
  }
  if (legacyAvatarConfig?.reactionTriggerEnabled) {
    const bound = legacyAvatarConfig.reactionTriggerBotAppIds ?? [];
    const applies = bound.length > 0 ? bound.includes(bot.appId) : bot.listening;
    if (applies) {
      return normalizeLarkBotReactionTriggerForm({
        enabled: true,
        emojis: resolveLarkReactionTriggerEmojis(legacyAvatarConfig),
        route: legacyAvatarConfig.reactionTriggerRoute,
        replyEnabled: legacyAvatarConfig.reactionReplyEnabled ?? false,
        replyMode: legacyAvatarConfig.reactionReplyMode ?? 'reply',
        ignoreBots: legacyAvatarConfig.reactionTriggerIgnoreBots ?? true,
        targetScope: legacyAvatarConfig.reactionTriggerTargetScope ?? 'all_messages',
        directed: legacyAvatarConfig.reactionTriggerDirected !== false,
        multiBotMode: legacyAvatarConfig.reactionTriggerMultiBotMode ?? 'ask',
        sessionScope: legacyAvatarConfig.reactionSessionScope ?? 'chat'
      });
    }
  }
  return { ...DEFAULT_LARK_BOT_REACTION_TRIGGER, emojis: [] };
}

export function normalizeLarkGroupSessionScope(value: unknown, fallback: LarkGroupSessionScope = 'chat'): LarkGroupSessionScope {
  return value === 'user' || value === 'chat' || value === 'per_turn' ? value : fallback;
}

export function normalizeLarkGroupMainReplyMode(value: unknown): LarkGroupMainReplyMode {
  return value === 'thread' ? 'thread' : 'direct';
}

export function normalizeLarkSessionRoute(value: unknown): LarkSessionRoute {
  return value === 'main' ? 'main' : 'isolated';
}

export function normalizeLarkMainRouteFallback(value: unknown): LarkMainRouteFallback {
  return value === 'reject' ? 'reject' : 'isolated';
}

export const DEFAULT_NEW_LARK_BOT_FORM = {
  listening: true,
  groupToolsEnabled: defaultLarkGroupToolsEnabled,
  groupToolsAllowSend: defaultLarkGroupToolsAllowSend,
  groupSessionScope: 'chat' as LarkGroupSessionScope,
  groupMainReplyMode: 'direct' as LarkGroupMainReplyMode,
  sessionRoute: 'isolated' as LarkSessionRoute,
  mainRouteFallback: 'isolated' as LarkMainRouteFallback,
  peerBotsAllowed: true,
  quietReply: false,
  reactionResponseEnabled: true,
  ackReactionEnabled: true,
  ackReactionEmoji: DEFAULT_LARK_ACK_REACTION_EMOJI,
  reactionConfirmation: DEFAULT_LARK_REACTION_CONFIRMATION,
  showQueuedCard: true,
  mentionOnProgressCard: defaultLarkMentionOnProgressCard,
  queuedSteerMode: 'mid-turn' as const,
  queuedSteerFallbackToInterrupt: false,
  pushIntervalMs: 1_000,
  gateEnabled: false,
  turnSync: DEFAULT_LARK_TURN_SYNC,
  superagent: DEFAULT_LARK_SUPERAGENT
} as const;

export function formatLarkGroupToolsMigrationNotice(
  notice: Pick<LarkGroupToolsMigrationNotice, 'migratedAppIds' | 'migratedNames'>,
  locale: Locale = getCurrentLocale()
): string {
  const count = notice.migratedAppIds.length;
  const names = notice.migratedNames.length > 0 ? notice.migratedNames.join('、') : notice.migratedAppIds.join('、');
  const namesEn = notice.migratedNames.length > 0 ? notice.migratedNames.join(', ') : notice.migratedAppIds.join(', ');
  const suffixZh = count === 1 ? `（${names}）` : `（共 ${count} 个机器人：${names}）`;
  const suffixEn = count === 1 ? ` (${namesEn})` : ` (${count} bots: ${namesEn})`;
  return bi(
    `已为你开启「Agent 群协作工具」${suffixZh}。开启后，Agent 可以直接读取群内最新消息与上下文、发现同群的其他 Agent 并 @ 交接任务，无需手动转发或复制粘贴；谁能指挥机器人仍由白名单决定，不会因为开启群协作而放宽。`,
    `Enabled Group Collaboration Tools${suffixEn}. Agents can now read incremental group messages and context, discover peer Agents in the same chat, and hand off tasks via @mentions without manual copy-paste. Allowlists and high-risk confirmations remain unchanged.`,
    locale
  );
}

export type HardGateFormState = {
  enabled: boolean;
  persisted: boolean;
  agentSelectionSaved: boolean;
  hookInstalled: boolean;
};

export function canSaveHardGate(state: HardGateFormState): boolean {
  if (!state.enabled) return true;
  if (!state.agentSelectionSaved) return false;
  return state.persisted || state.hookInstalled;
}

export function canToggleHardGate(state: HardGateFormState): boolean {
  return state.enabled || (state.agentSelectionSaved && state.hookInstalled);
}

/**
 * 已选推理强度在当前 Agent / 模型下是否仍然有效，无效时回落到「使用默认」。
 *
 * 做成渲染期派生而不是用 Effect 纠正 state：Effect 版本会先渲染一帧非法值再改写，
 * 既多一次渲染，也让「表单当前值」在这一帧里是不可提交的。
 * 列表还在加载时保持原值，避免请求途中把用户的选择清掉。
 */
export function resolveReasoningEffort(
  selected: string,
  options: { reasoningEfforts: Array<{ id: string }> } | undefined,
  loading: boolean
): string {
  if (!selected || loading || !options || !options.reasoningEfforts.length) return selected;
  return options.reasoningEfforts.some(option => option.id === selected) ? selected : '';
}

/** 保留已保存但暂未发现的选项，避免加载/降级时显示空白或静默清空。 */
export function withSavedOption<T extends { id: string; name: string; displayId?: string }>(
  options: T[],
  selected: string,
  locale: Locale = getCurrentLocale()
): Array<T | { id: string; name: string; displayId?: string }> {
  if (!selected || options.some(option => option.id === selected)) return options;
  const displayId = formatModelDisplayId(selected);
  return [
    {
      id: selected,
      name: bi(`${displayId}（已保存）`, `${displayId} (Saved)`, locale),
      ...(displayId !== selected ? { displayId } : {})
    },
    ...options
  ];
}

export type LarkPrivateKeySource = 'path' | 'pem';

export interface LarkAuthFormState {
  authMode: LarkAuthMode;
  appSecret: string;
  clearAppSecret: boolean;
  assertionProviderType: LarkAssertionProviderType;
  privateKeySource: LarkPrivateKeySource;
  privateKeyPath: string;
  privateKeyPem: string;
  keyId: string;
  algorithm: '' | LarkJwtAlgorithm;
  ttlSeconds: number;
  execCommand: string;
  execArgsText: string;
  execTimeoutMs: number;
  domain: string;
  oauthBaseUrl: string;
}

export const DEFAULT_LARK_AUTH_FORM: LarkAuthFormState = {
  authMode: 'app_secret',
  appSecret: '',
  clearAppSecret: false,
  assertionProviderType: 'private_key',
  privateKeySource: 'path',
  privateKeyPath: '',
  privateKeyPem: '',
  keyId: '',
  algorithm: '',
  ttlSeconds: 120,
  execCommand: '',
  execArgsText: '',
  execTimeoutMs: 10_000,
  domain: '',
  oauthBaseUrl: ''
};

export function hydrateLarkAuthForm(bot?: LarkBotConfig): LarkAuthFormState {
  if (!bot) return { ...DEFAULT_LARK_AUTH_FORM };
  const authMode: LarkAuthMode = bot.authMode === 'client_assertion' ? 'client_assertion' : 'app_secret';
  const assertion = bot.clientAssertion;
  const isExec = assertion?.type === 'exec';
  const isPk = assertion?.type === 'private_key';
  return {
    authMode,
    appSecret: '',
    clearAppSecret: false,
    assertionProviderType: isExec ? 'exec' : 'private_key',
    privateKeySource: isPk && assertion.hasPrivateKeyPem && !assertion.privateKeyPath ? 'pem' : 'path',
    privateKeyPath: isPk ? (assertion.privateKeyPath ?? '') : '',
    privateKeyPem: '',
    keyId: isPk ? (assertion.keyId ?? '') : '',
    algorithm: isPk ? (assertion.algorithm ?? '') : '',
    ttlSeconds: isPk ? (assertion.ttlSeconds ?? 120) : 120,
    execCommand: isExec ? assertion.command : '',
    execArgsText: isExec && assertion.args?.length ? assertion.args.join('\n') : '',
    execTimeoutMs: isExec ? (assertion.timeoutMs ?? 10_000) : 10_000,
    domain: bot.domain ?? '',
    oauthBaseUrl: bot.oauthBaseUrl ?? ''
  };
}

export function parseExecArgsLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
}

export function hasSavedAppSecret(bot?: LarkBotConfig): boolean {
  if (!bot) return false;
  if (typeof bot.hasAppSecret === 'boolean') return bot.hasAppSecret;
  return bot.authMode !== 'client_assertion';
}

export function hasSavedPrivateKeyPem(bot?: LarkBotConfig): boolean {
  return bot?.clientAssertion?.type === 'private_key' && bot.clientAssertion.hasPrivateKeyPem === true;
}

export function isLarkAuthFormReady(state: LarkAuthFormState, appId: string, current?: LarkBotConfig): boolean {
  if (!appId.trim()) return false;
  if (state.authMode === 'app_secret') {
    return Boolean(state.appSecret.trim() || hasSavedAppSecret(current));
  }
  if (state.assertionProviderType === 'exec') {
    return Boolean(
      state.execCommand.trim()
      && Number.isInteger(state.execTimeoutMs)
      && state.execTimeoutMs >= 500
      && state.execTimeoutMs <= 60_000
    );
  }
  const hasKey = state.privateKeySource === 'path'
    ? Boolean(state.privateKeyPath.trim())
    : Boolean(state.privateKeyPem.trim() || hasSavedPrivateKeyPem(current));
  return Boolean(
    hasKey
    && Number.isInteger(state.ttlSeconds)
    && state.ttlSeconds >= 30
    && state.ttlSeconds <= 300
  );
}

export function buildLarkAuthPayload(
  state: LarkAuthFormState,
  appId: string,
  current?: LarkBotConfig
): {
  originalAppId?: string;
  appId: string;
  authMode: LarkAuthMode;
  appSecret?: string;
  clearAppSecret?: boolean;
  clientAssertion?: LarkClientAssertionConfigInput;
  domain?: string | null;
  oauthBaseUrl?: string | null;
} {
  const domainTrimmed = state.domain.trim();
  const oauthTrimmed = state.oauthBaseUrl.trim();
  const domainField = domainTrimmed ? domainTrimmed : (current?.domain ? null : undefined);
  const oauthField = oauthTrimmed ? oauthTrimmed : (current?.oauthBaseUrl ? null : undefined);

  if (state.authMode === 'app_secret') {
    return {
      ...(current ? { originalAppId: current.appId } : {}),
      appId: appId.trim(),
      authMode: 'app_secret',
      ...(state.appSecret.trim() ? { appSecret: state.appSecret.trim() } : {}),
      ...(domainField !== undefined ? { domain: domainField } : {}),
      ...(oauthField !== undefined ? { oauthBaseUrl: oauthField } : {})
    };
  }

  const clientAssertion: LarkClientAssertionConfigInput = state.assertionProviderType === 'exec'
    ? {
        type: 'exec',
        command: state.execCommand.trim(),
        args: parseExecArgsLines(state.execArgsText),
        timeoutMs: state.execTimeoutMs
      }
    : {
        type: 'private_key',
        ...(state.privateKeySource === 'path'
          ? { privateKeyPath: state.privateKeyPath.trim(), privateKeyPem: '' }
          : { privateKeyPath: '', ...(state.privateKeyPem.trim() ? { privateKeyPem: state.privateKeyPem.trim() } : {}) }),
        keyId: state.keyId.trim() || null,
        algorithm: state.algorithm || null,
        ttlSeconds: state.ttlSeconds
      };

  return {
    ...(current ? { originalAppId: current.appId } : {}),
    appId: appId.trim(),
    authMode: 'client_assertion',
    ...(state.clearAppSecret && hasSavedAppSecret(current) ? { clearAppSecret: true } : {}),
    clientAssertion,
    ...(domainField !== undefined ? { domain: domainField } : {}),
    ...(oauthField !== undefined ? { oauthBaseUrl: oauthField } : {})
  };
}
