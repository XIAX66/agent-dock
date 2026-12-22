import { randomUUID } from 'node:crypto';
import {
  MAX_LARK_REACTION_TRIGGER_EMOJIS,
  resolveLarkReactionTriggerEmojis,
  validateLarkReactionEmojiList,
  type ConfigRepository
} from '@agent-dock/agent-dock-shared';
import type {
  LarkReactionMultiBotMode,
  LarkReactionRoute,
  LarkReactionSessionScope,
  LarkReactionTargetScope,
  LarkReactionTriggerSettings
} from '../lark-avatar/reaction-trigger.js';
import {
  multiBotModeFromUnknown,
  routeFromUnknown,
  sessionScopeFromUnknown,
  targetScopeFromUnknown
} from '../lark-avatar/reaction-trigger.js';
import type { LarkAvatarConfig, LarkReactionReplyMode } from '../lark-avatar/types.js';
import { LarkServiceError } from './service.js';

/**
 * 飞书机器人级表情触发配置（Issue #159）：
 * - 事实来源从 AI 飞书分身单例配置下沉至每个飞书机器人 `StoredLarkConfig.reactionTrigger`；
 * - 哪个机器人的 WS 长连接收到 `im.message.reaction.created_v1`，即按该机器人自身配置评估与派发；
 * - 提供一次性、幂等可重入的 CAS 迁移与单版本读路径回退，保证存量配置平滑无损升级。
 */

export const larkReactionTriggerMigrationKey = 'lark.bots.reaction_trigger_migration';
export const larkReactionTriggerAuditKey = 'lark.reaction_trigger.audit';
export const MAX_REACTION_TRIGGER_AUDIT_ENTRIES = 100;

export interface LarkBotReactionTriggerConfig {
  /** 是否开启本机器人的表情触发任务（默认 false）。 */
  enabled: boolean;
  /** 多选触发表情代码列表（规范化飞书 emoji_type，去重保序，最多 10 个）。 */
  emojis: string[];
  /** 命中后的默认路由：main（主会话）| independent（独立轮次）| ask（先询问）。 */
  route: LarkReactionRoute;
  /** 本轮完成后是否将最终回答静默回复回原飞书消息（默认 false）。 */
  replyEnabled: boolean;
  /** 发回方式：reply（引用回复，原消息在话题内则留在原话题）| thread（开话题）。 */
  replyMode: LarkReactionReplyMode;
  /** 忽略其他机器人/应用添加的表情（默认 true）。 */
  ignoreBots: boolean;
  /** 目标消息范围：all_messages（默认）| own_bot_messages（仅本机器人消息）。 */
  targetScope: LarkReactionTargetScope;
  /** 隐式定向：目标消息由某个机器人发出时，仅对应发送方机器人处理（默认 true）。 */
  directed: boolean;
  /** 同机多机器人均命中同一人类消息时的仲裁策略：ask（默认）| first。 */
  multiBotMode: LarkReactionMultiBotMode;
  /** 独立会话路由的复用粒度：chat（同群共用，默认）| thread（按话题）| message（每条消息新开）。 */
  sessionScope: LarkReactionSessionScope;
}

export interface LarkBotReactionTriggerConfigInput {
  enabled?: boolean;
  /** 兼容单值写法：未传 emojis 时回退为单元素数组。 */
  emoji?: string;
  emojis?: string[];
  route?: LarkReactionRoute;
  replyEnabled?: boolean;
  replyMode?: LarkReactionReplyMode;
  ignoreBots?: boolean;
  targetScope?: LarkReactionTargetScope;
  directed?: boolean;
  multiBotMode?: LarkReactionMultiBotMode;
  sessionScope?: LarkReactionSessionScope;
}

export const defaultLarkBotReactionTriggerConfig: LarkBotReactionTriggerConfig = {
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

export interface StoredLarkReactionTriggerMigrationState {
  version: 1;
  completedAt: string;
  migratedAppIds: string[];
  migratedNames: string[];
  sourceBotAppIds: string[];
  legacyEnabled: boolean;
  legacyEmojis: string[];
}

export interface LarkReactionTriggerMigrationResult {
  migrated: boolean;
  alreadyMigrated: boolean;
  migratedAppIds: string[];
  migratedNames: string[];
}

export interface LarkReactionTriggerAuditEntry {
  id: string;
  at: string;
  appId: string;
  botName?: string;
  operatorOpenId?: string;
  adminRole?: 'project_owner' | 'high_risk_admin' | 'app_owner' | 'web';
  channel: 'lark_command' | 'lark_card' | 'web_api';
  chatId?: string;
  action: string;
  outcome: 'applied' | 'denied' | 'rejected';
  detail?: string;
  before?: Pick<LarkBotReactionTriggerConfig, 'enabled' | 'emojis' | 'route' | 'replyEnabled'>;
  after?: Pick<LarkBotReactionTriggerConfig, 'enabled' | 'emojis' | 'route' | 'replyEnabled'>;
}

export type LegacyAvatarReactionConfigLike = Partial<Pick<
  LarkAvatarConfig,
  | 'reactionTriggerEnabled'
  | 'reactionTriggerEmoji'
  | 'reactionTriggerEmojis'
  | 'reactionTriggerRoute'
  | 'reactionTriggerIgnoreBots'
  | 'reactionTriggerBotAppIds'
  | 'reactionTriggerTargetScope'
  | 'reactionTriggerDirected'
  | 'reactionTriggerMultiBotMode'
  | 'reactionSessionScope'
  | 'reactionReplyEnabled'
  | 'reactionReplyMode'
>>;

function normalizeReplyMode(value: unknown, fallback: LarkReactionReplyMode = 'reply'): LarkReactionReplyMode {
  return value === 'thread' ? 'thread' : value === 'reply' ? 'reply' : fallback;
}

function normalizeRouteLenient(value: unknown, fallback: LarkReactionRoute): LarkReactionRoute {
  if (value === 'private_chat') return 'main';
  return routeFromUnknown(value) ?? fallback;
}

/** 从持久化记录或可选输入安全还原 `LarkBotReactionTriggerConfig`（容忍旧数据与缺失字段）。 */
export function normalizeLarkBotReactionTriggerConfig(
  input?: LarkBotReactionTriggerConfigInput | null,
  fallback: LarkBotReactionTriggerConfig = defaultLarkBotReactionTriggerConfig
): LarkBotReactionTriggerConfig {
  const baseEmojis = resolveLarkReactionTriggerEmojis({
    reactionTriggerEmojis: fallback.emojis
  });
  const base: LarkBotReactionTriggerConfig = {
    enabled: typeof fallback.enabled === 'boolean' ? fallback.enabled : defaultLarkBotReactionTriggerConfig.enabled,
    emojis: baseEmojis,
    route: normalizeRouteLenient(fallback.route, defaultLarkBotReactionTriggerConfig.route),
    replyEnabled: typeof fallback.replyEnabled === 'boolean' ? fallback.replyEnabled : defaultLarkBotReactionTriggerConfig.replyEnabled,
    replyMode: normalizeReplyMode(fallback.replyMode, defaultLarkBotReactionTriggerConfig.replyMode),
    ignoreBots: typeof fallback.ignoreBots === 'boolean' ? fallback.ignoreBots : defaultLarkBotReactionTriggerConfig.ignoreBots,
    targetScope: targetScopeFromUnknown(fallback.targetScope) ?? defaultLarkBotReactionTriggerConfig.targetScope,
    directed: typeof fallback.directed === 'boolean' ? fallback.directed : defaultLarkBotReactionTriggerConfig.directed,
    multiBotMode: multiBotModeFromUnknown(fallback.multiBotMode) ?? defaultLarkBotReactionTriggerConfig.multiBotMode,
    sessionScope: sessionScopeFromUnknown(fallback.sessionScope) ?? defaultLarkBotReactionTriggerConfig.sessionScope
  };
  if (!input || typeof input !== 'object') return base;
  const emojis = input.emojis !== undefined
    ? (Array.isArray(input.emojis)
        ? resolveLarkReactionTriggerEmojis({ reactionTriggerEmojis: input.emojis })
        : base.emojis)
    : input.emoji !== undefined
      ? resolveLarkReactionTriggerEmojis({ reactionTriggerEmoji: input.emoji })
      : base.emojis;
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
    emojis,
    route: input.route !== undefined ? normalizeRouteLenient(input.route, base.route) : base.route,
    replyEnabled: typeof input.replyEnabled === 'boolean' ? input.replyEnabled : base.replyEnabled,
    replyMode: input.replyMode !== undefined ? normalizeReplyMode(input.replyMode, base.replyMode) : base.replyMode,
    ignoreBots: typeof input.ignoreBots === 'boolean' ? input.ignoreBots : base.ignoreBots,
    targetScope: input.targetScope !== undefined
      ? (targetScopeFromUnknown(input.targetScope) ?? base.targetScope)
      : base.targetScope,
    directed: typeof input.directed === 'boolean' ? input.directed : base.directed,
    multiBotMode: input.multiBotMode !== undefined
      ? (multiBotModeFromUnknown(input.multiBotMode) ?? base.multiBotMode)
      : base.multiBotMode,
    sessionScope: input.sessionScope !== undefined
      ? (sessionScopeFromUnknown(input.sessionScope) ?? base.sessionScope)
      : base.sessionScope
  };
}

/** 严格校验写入请求的 `reactionTrigger` 输入；合法时返回合并后的最终配置，非法时抛出 400。 */
export function validateLarkBotReactionTriggerConfigInput(
  input: LarkBotReactionTriggerConfigInput | null | undefined,
  fallback: LarkBotReactionTriggerConfig = defaultLarkBotReactionTriggerConfig
): LarkBotReactionTriggerConfig {
  const base = normalizeLarkBotReactionTriggerConfig(fallback);
  if (input === undefined || input === null) return base;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new LarkServiceError('INVALID_REACTION_TRIGGER_CONFIG', 'reactionTrigger 必须是对象', 400);
  }

  let emojis = [...base.emojis];
  if (input.emojis !== undefined) {
    const checked = validateLarkReactionEmojiList(input.emojis, MAX_LARK_REACTION_TRIGGER_EMOJIS);
    if (!checked.ok) {
      if (checked.reason === 'not_array') {
        throw new LarkServiceError('INVALID_REACTION_TRIGGER_CONFIG', '触发 emoji 列表必须是字符串数组', 400);
      }
      if (checked.reason === 'too_many') {
        throw new LarkServiceError(
          'INVALID_REACTION_TRIGGER_CONFIG',
          `触发 emoji 最多配置 ${MAX_LARK_REACTION_TRIGGER_EMOJIS} 个`,
          400
        );
      }
      throw new LarkServiceError(
        'INVALID_REACTION_TRIGGER_CONFIG',
        '触发 emoji 必须是飞书表情代码（如 OK / DONE / THUMBSUP / HEART）或常见 emoji',
        400
      );
    }
    emojis = checked.emojis;
  } else if (input.emoji !== undefined) {
    const checked = validateLarkReactionEmojiList(input.emoji ? [input.emoji] : [], MAX_LARK_REACTION_TRIGGER_EMOJIS);
    if (!checked.ok) {
      throw new LarkServiceError(
        'INVALID_REACTION_TRIGGER_CONFIG',
        '触发 emoji 必须是飞书表情代码（如 OK / DONE / THUMBSUP / HEART）或常见 emoji',
        400
      );
    }
    emojis = checked.emojis;
  }

  let route = base.route;
  if (input.route !== undefined) {
    if ((input.route as string) === 'private_chat') {
      route = 'main';
    } else {
      const parsed = routeFromUnknown(input.route);
      if (!parsed) {
        throw new LarkServiceError('INVALID_REACTION_TRIGGER_CONFIG', '默认路由只能是 main、independent 或 ask', 400);
      }
      route = parsed;
    }
  }

  let replyMode = base.replyMode;
  if (input.replyMode !== undefined) {
    if (input.replyMode !== 'reply' && input.replyMode !== 'thread') {
      throw new LarkServiceError('INVALID_REACTION_TRIGGER_CONFIG', '回复方式只能是 reply 或 thread', 400);
    }
    replyMode = input.replyMode;
  }

  let targetScope = base.targetScope;
  if (input.targetScope !== undefined) {
    const parsed = targetScopeFromUnknown(input.targetScope);
    if (!parsed) {
      throw new LarkServiceError(
        'INVALID_REACTION_TRIGGER_CONFIG',
        '表情触发目标范围只能是 all_messages 或 own_bot_messages',
        400
      );
    }
    targetScope = parsed;
  }

  let multiBotMode = base.multiBotMode;
  if (input.multiBotMode !== undefined) {
    const parsed = multiBotModeFromUnknown(input.multiBotMode);
    if (!parsed) {
      throw new LarkServiceError('INVALID_REACTION_TRIGGER_CONFIG', '多机器人仲裁策略只能是 ask 或 first', 400);
    }
    multiBotMode = parsed;
  }

  let sessionScope = base.sessionScope;
  if (input.sessionScope !== undefined) {
    const parsed = sessionScopeFromUnknown(input.sessionScope);
    if (!parsed) {
      throw new LarkServiceError(
        'INVALID_REACTION_TRIGGER_CONFIG',
        '独立会话复用粒度只能是 chat、thread 或 message',
        400
      );
    }
    sessionScope = parsed;
  }

  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
    emojis,
    route,
    replyEnabled: typeof input.replyEnabled === 'boolean' ? input.replyEnabled : base.replyEnabled,
    replyMode,
    ignoreBots: typeof input.ignoreBots === 'boolean' ? input.ignoreBots : base.ignoreBots,
    targetScope,
    directed: typeof input.directed === 'boolean' ? input.directed : base.directed,
    multiBotMode,
    sessionScope
  };
}

/** 将旧版 AI 飞书分身单例全局字段映射为机器人级 `LarkBotReactionTriggerConfig`。 */
export function buildReactionTriggerFromLegacyAvatar(
  legacy?: LegacyAvatarReactionConfigLike | null
): LarkBotReactionTriggerConfig {
  if (!legacy) return { ...defaultLarkBotReactionTriggerConfig, emojis: [] };
  const emojis = resolveLarkReactionTriggerEmojis({
    reactionTriggerEmojis: legacy.reactionTriggerEmojis,
    reactionTriggerEmoji: legacy.reactionTriggerEmoji
  });
  return normalizeLarkBotReactionTriggerConfig({
    enabled: legacy.reactionTriggerEnabled === true,
    emojis,
    route: normalizeRouteLenient(legacy.reactionTriggerRoute, 'main'),
    replyEnabled: legacy.reactionReplyEnabled === true,
    replyMode: legacy.reactionReplyMode === 'thread' ? 'thread' : 'reply',
    ignoreBots: legacy.reactionTriggerIgnoreBots !== false,
    targetScope: targetScopeFromUnknown(legacy.reactionTriggerTargetScope) ?? 'all_messages',
    directed: legacy.reactionTriggerDirected !== false,
    multiBotMode: multiBotModeFromUnknown(legacy.reactionTriggerMultiBotMode) ?? 'ask',
    sessionScope: sessionScopeFromUnknown(legacy.reactionSessionScope) ?? 'chat'
  });
}

/** 判断旧版分身全局配置是否包含需要迁移的非默认表情触发设置。 */
export function hasLegacyAvatarReactionTriggerSettings(
  legacy?: LegacyAvatarReactionConfigLike | null
): boolean {
  if (!legacy) return false;
  const emojis = resolveLarkReactionTriggerEmojis({
    reactionTriggerEmojis: legacy.reactionTriggerEmojis,
    reactionTriggerEmoji: legacy.reactionTriggerEmoji
  });
  const boundIds = Array.isArray(legacy.reactionTriggerBotAppIds)
    ? legacy.reactionTriggerBotAppIds.map(item => String(item ?? '').trim()).filter(Boolean)
    : [];
  return legacy.reactionTriggerEnabled === true
    || emojis.length > 0
    || boundIds.length > 0
    || legacy.reactionReplyEnabled === true;
}

/**
 * 解析某个飞书机器人最终生效的表情触发配置（单版本向后兼容读路径）：
 * 1. 机器人自身已持久化 `reactionTrigger` → 以机器人维度为最高事实来源；
 * 2. 机器人尚未配置且尚未完成迁移时，按旧版 `lark-avatar` 全局字段回退：
 *    - 若旧版显式配置了 `reactionTriggerBotAppIds`，仅命中的机器人继承启用态，其余机器人关闭；
 *    - 若旧版未显式绑定（自动全部），仅开启 `listening` 的机器人继承启用态；
 * 3. 否则返回默认关闭配置。
 */
export function resolveEffectiveBotReactionTriggerConfig(
  bot: { appId: string; listening: boolean; reactionTrigger?: LarkBotReactionTriggerConfig },
  legacy?: LegacyAvatarReactionConfigLike | null,
  options: { migrationCompleted?: boolean } = {}
): { config: LarkBotReactionTriggerConfig; source: 'bot' | 'legacy_fallback' | 'default' } {
  if (bot.reactionTrigger !== undefined) {
    return {
      config: normalizeLarkBotReactionTriggerConfig(bot.reactionTrigger),
      source: 'bot'
    };
  }
  if (legacy && !options.migrationCompleted && hasLegacyAvatarReactionTriggerSettings(legacy)) {
    const legacyConfig = buildReactionTriggerFromLegacyAvatar(legacy);
    const boundIds = Array.isArray(legacy.reactionTriggerBotAppIds)
      ? [...new Set(legacy.reactionTriggerBotAppIds.map(item => String(item ?? '').trim()).filter(Boolean))]
      : [];
    const appliesToBot = boundIds.length > 0
      ? boundIds.includes(bot.appId)
      : bot.listening;
    if (appliesToBot) {
      return {
        config: legacyConfig,
        source: 'legacy_fallback'
      };
    }
    return {
      config: { ...defaultLarkBotReactionTriggerConfig, emojis: [] },
      source: 'default'
    };
  }
  return {
    config: { ...defaultLarkBotReactionTriggerConfig, emojis: [] },
    source: 'default'
  };
}

/** 将机器人级表情触发配置转为 `evaluateReactionTrigger` 所需的运行时结构。 */
export function toReactionTriggerSettings(
  config: LarkBotReactionTriggerConfig
): LarkReactionTriggerSettings & { replyEnabled: boolean; replyMode: LarkReactionReplyMode } {
  const normalized = normalizeLarkBotReactionTriggerConfig(config);
  return {
    enabled: normalized.enabled,
    emoji: normalized.emojis[0] ?? '',
    emojis: [...normalized.emojis],
    route: normalized.route,
    ignoreBots: normalized.ignoreBots,
    targetScope: normalized.targetScope,
    directed: normalized.directed,
    multiBotMode: normalized.multiBotMode,
    sessionScope: normalized.sessionScope,
    replyEnabled: normalized.replyEnabled,
    replyMode: normalized.replyMode
  };
}

export function parseReactionTriggerMigrationState(
  raw: string | undefined
): StoredLarkReactionTriggerMigrationState | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredLarkReactionTriggerMigrationState>;
    if (parsed?.version !== 1 || typeof parsed.completedAt !== 'string' || !parsed.completedAt.trim()) {
      return undefined;
    }
    const strArray = (value: unknown) =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())) : [];
    return {
      version: 1,
      completedAt: parsed.completedAt.trim(),
      migratedAppIds: strArray(parsed.migratedAppIds),
      migratedNames: strArray(parsed.migratedNames),
      sourceBotAppIds: strArray(parsed.sourceBotAppIds),
      legacyEnabled: parsed.legacyEnabled === true,
      legacyEmojis: strArray(parsed.legacyEmojis)
    };
  } catch {
    return undefined;
  }
}

export async function readLarkReactionTriggerMigrationState(
  repository?: ConfigRepository
): Promise<StoredLarkReactionTriggerMigrationState | undefined> {
  if (!repository) return undefined;
  return parseReactionTriggerMigrationState(await repository.get(larkReactionTriggerMigrationKey));
}

async function writeKeyCas(
  repository: ConfigRepository,
  key: string,
  expectedRaw: string | undefined,
  nextValue: string
): Promise<boolean> {
  if (repository.compareAndSet) {
    return repository.compareAndSet(key, expectedRaw, nextValue);
  }
  await repository.set(key, nextValue);
  return true;
}

export interface BotConfigLikeForMigration {
  revision?: string;
  appId: string;
  name?: string;
  listening: boolean;
  reactionTrigger?: LarkBotReactionTriggerConfig;
  reactionTriggerMigratedAt?: string;
}

/**
 * 一次性、幂等可重入的 CAS 迁移（Issue #159）：
 * 将 `lark-avatar` 全局 `reactionTrigger*` 映射到对应飞书机器人的 `reactionTrigger` 块：
 * - 显式 `reactionTriggerBotAppIds` 非空时，只写入这些目标机器人；
 * - 为空（自动全部）时，写入所有已启用 `listening` 的机器人；
 * - 已有机器人维度 `reactionTrigger` 的记录绝不被覆盖；
 * - 使用版本标记（version=1）+ CAS 条件更新，保证多实例并发启动与重启幂等不互相覆盖。
 */
export async function migrateLarkReactionTriggerToBots<T extends BotConfigLikeForMigration>(
  repository: ConfigRepository | undefined,
  legacyAvatarConfig: LegacyAvatarReactionConfigLike | null | undefined,
  io: {
    readState: (repo: ConfigRepository) => Promise<{ raw: string | undefined; configs: T[] }>;
    writeState: (repo: ConfigRepository, raw: string | undefined, configs: T[]) => Promise<boolean>;
  },
  options: { now?: () => string; maxAttempts?: number } = {}
): Promise<LarkReactionTriggerMigrationResult> {
  if (!repository) {
    return { migrated: false, alreadyMigrated: false, migratedAppIds: [], migratedNames: [] };
  }
  const maxAttempts = options.maxAttempts ?? 5;
  const completedAt = (options.now ?? (() => new Date().toISOString()))();

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const rawFlag = await repository.get(larkReactionTriggerMigrationKey);
    const existingFlag = parseReactionTriggerMigrationState(rawFlag);
    if (existingFlag) {
      return {
        migrated: false,
        alreadyMigrated: true,
        migratedAppIds: existingFlag.migratedAppIds,
        migratedNames: existingFlag.migratedNames
      };
    }

    const { raw, configs } = await io.readState(repository);
    const hasLegacy = hasLegacyAvatarReactionTriggerSettings(legacyAvatarConfig);

    // 若旧配置开启了表情触发但本机尚无任何机器人，先不写死迁移完成标记，避免后续导入机器人配置时漏迁移。
    if (hasLegacy && configs.length === 0) {
      return { migrated: false, alreadyMigrated: false, migratedAppIds: [], migratedNames: [] };
    }

    if (!hasLegacy) {
      const doneState: StoredLarkReactionTriggerMigrationState = {
        version: 1,
        completedAt,
        migratedAppIds: [],
        migratedNames: [],
        sourceBotAppIds: [],
        legacyEnabled: false,
        legacyEmojis: []
      };
      if (await writeKeyCas(repository, larkReactionTriggerMigrationKey, rawFlag, JSON.stringify(doneState))) {
        return { migrated: false, alreadyMigrated: false, migratedAppIds: [], migratedNames: [] };
      }
      continue;
    }

    const legacyTrigger = buildReactionTriggerFromLegacyAvatar(legacyAvatarConfig);
    const boundBotAppIds = Array.isArray(legacyAvatarConfig?.reactionTriggerBotAppIds)
      ? [...new Set(legacyAvatarConfig!.reactionTriggerBotAppIds.map(id => String(id ?? '').trim()).filter(Boolean))]
      : [];
    const boundSet = new Set(boundBotAppIds);

    const targets = configs.filter(bot => {
      if (bot.reactionTrigger !== undefined || bot.reactionTriggerMigratedAt) return false;
      if (boundSet.size > 0) return boundSet.has(bot.appId);
      return bot.listening === true;
    });

    const targetIds = new Set(targets.map(bot => bot.appId));
    if (targets.length > 0) {
      const nextConfigs = configs.map(bot => (
        targetIds.has(bot.appId)
          ? {
              ...bot,
              revision: randomUUID(),
              reactionTrigger: { ...legacyTrigger, emojis: [...legacyTrigger.emojis] },
              reactionTriggerMigratedAt: completedAt
            }
          : bot
      ));
      if (!(await io.writeState(repository, raw, nextConfigs))) {
        continue;
      }
    }

    const migratedAppIds = targets.map(bot => bot.appId);
    const migratedNames = targets.map(bot => bot.name?.trim() || bot.appId);
    const doneState: StoredLarkReactionTriggerMigrationState = {
      version: 1,
      completedAt,
      migratedAppIds,
      migratedNames,
      sourceBotAppIds: boundBotAppIds,
      legacyEnabled: legacyTrigger.enabled,
      legacyEmojis: [...legacyTrigger.emojis]
    };
    const recorded = await writeKeyCas(repository, larkReactionTriggerMigrationKey, rawFlag, JSON.stringify(doneState));
    if (!recorded) {
      // 并发实例抢先写入迁移完成标记，返回已迁移态
      const winner = parseReactionTriggerMigrationState(await repository.get(larkReactionTriggerMigrationKey));
      return {
        migrated: false,
        alreadyMigrated: true,
        migratedAppIds: winner?.migratedAppIds ?? migratedAppIds,
        migratedNames: winner?.migratedNames ?? migratedNames
      };
    }

    return {
      migrated: migratedAppIds.length > 0,
      alreadyMigrated: false,
      migratedAppIds,
      migratedNames
    };
  }

  return { migrated: false, alreadyMigrated: false, migratedAppIds: [], migratedNames: [] };
}

/** 读取表情触发配置变更审计记录（最新在前）。 */
export async function readReactionTriggerAuditLog(
  repository?: ConfigRepository,
  limit = 30
): Promise<LarkReactionTriggerAuditEntry[]> {
  if (!repository) return [];
  const raw = await repository.get(larkReactionTriggerAuditKey);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const bounded = Math.min(MAX_REACTION_TRIGGER_AUDIT_ENTRIES, Math.max(1, Math.floor(limit)));
    return (parsed as LarkReactionTriggerAuditEntry[]).slice(0, bounded);
  } catch {
    return [];
  }
}

/** 追加一条表情触发配置变更/鉴权拒绝审计日志（CAS 重试 + 上限裁剪，绝不阻塞主流程）。 */
export async function recordReactionTriggerAudit(
  repository: ConfigRepository | undefined,
  entry: Omit<LarkReactionTriggerAuditEntry, 'id' | 'at'> & { at?: string }
): Promise<LarkReactionTriggerAuditEntry> {
  const full: LarkReactionTriggerAuditEntry = {
    id: `rta_${randomUUID().slice(0, 12)}`,
    at: entry.at ?? new Date().toISOString(),
    appId: entry.appId,
    ...(entry.botName ? { botName: entry.botName } : {}),
    ...(entry.operatorOpenId ? { operatorOpenId: entry.operatorOpenId } : {}),
    ...(entry.adminRole ? { adminRole: entry.adminRole } : {}),
    channel: entry.channel,
    ...(entry.chatId ? { chatId: entry.chatId } : {}),
    action: entry.action,
    outcome: entry.outcome,
    ...(entry.detail ? { detail: entry.detail } : {}),
    ...(entry.before ? { before: entry.before } : {}),
    ...(entry.after ? { after: entry.after } : {})
  };
  if (!repository) return full;
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await repository.get(larkReactionTriggerAuditKey);
    let list: LarkReactionTriggerAuditEntry[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) list = parsed as LarkReactionTriggerAuditEntry[];
      } catch {
        list = [];
      }
    }
    const next = [full, ...list].slice(0, MAX_REACTION_TRIGGER_AUDIT_ENTRIES);
    if (await writeKeyCas(repository, larkReactionTriggerAuditKey, raw, JSON.stringify(next))) {
      return full;
    }
  }
  return full;
}

export function reactionTriggerAuditSummary(
  config: LarkBotReactionTriggerConfig
): Pick<LarkBotReactionTriggerConfig, 'enabled' | 'emojis' | 'route' | 'replyEnabled'> {
  return {
    enabled: config.enabled,
    emojis: [...config.emojis],
    route: config.route,
    replyEnabled: config.replyEnabled
  };
}
