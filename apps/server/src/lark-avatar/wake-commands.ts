import { createHash } from 'node:crypto';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import type { LarkIncomingMessage } from './protocol/proto.js';
import {
  BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
  BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
  WAKE_COMMANDS_SCHEMA_VERSION,
  type EffectiveLarkAvatarWakeConfig,
  type LarkAvatarConfig,
  type LarkAvatarContextScope,
  type LarkAvatarMessageRoute,
  type LarkAvatarReplyForwardMode,
  type LarkAvatarReplyMode,
  type LarkAvatarWakeCommand,
  type LarkAvatarWakeCommandKind,
  type LarkAvatarWakeCommandMatch,
  type LarkAvatarWakeSessionScope
} from './types.js';

export const DEFAULT_WAKE_TRIGGER_PREFIX = '/ai';
export const MENTION_SELF_TOKEN = '@self';
export const MAX_WAKE_COMMANDS = 30;
export const MAX_WAKE_PREFIX_LENGTH = 32;
export const MAX_WAKE_LABEL_LENGTH = 40;
export const MAX_WAKE_SIGNATURE_LENGTH = 100;

const WAKE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type LarkAvatarWakeBaseDefaults = Pick<
  LarkAvatarConfig,
  | 'agentId'
  | 'model'
  | 'reasoningEffort'
  | 'workspace'
  | 'agentTimeoutSeconds'
  | 'contextMessages'
  | 'contextScope'
  | 'messageRoute'
  | 'replyMode'
  | 'replyInTopic'
  | 'replyForwardMode'
  | 'replySignature'
>;

export interface NormalizeWakeCommandsOptions {
  fallbackTriggerPrefix?: string;
  schemaVersion?: number;
  materializeFrom?: LarkAvatarWakeBaseDefaults;
}

export function normalizeTriggerPrefix(value: string | undefined): string {
  const prefix = (value ?? '').trim();
  return prefix || DEFAULT_WAKE_TRIGGER_PREFIX;
}

export function defaultWakeCommands(triggerPrefix?: string): LarkAvatarWakeCommand[] {
  return [
    {
      id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
      kind: 'prefix',
      token: normalizeTriggerPrefix(triggerPrefix),
      enabled: true
    },
    {
      id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
      kind: 'mention',
      token: MENTION_SELF_TOKEN,
      enabled: true
    }
  ];
}

/**
 * 将单条唤醒规则的未显式设置字段按当前生效规则物化为具体配置值（Issue #171）。
 * - 升级迁移时保留历史 `sessionScope: undefined` 语义，避免旧独立替身会话哈希发生静默漂移；
 * - 跨 Agent 切换且未显式指定 model / reasoningEffort 时不泄漏全局 Agent 的模型配置。
 */
export function materializeWakeCommand(
  command: LarkAvatarWakeCommand,
  baseConfig: LarkAvatarWakeBaseDefaults,
  runtimeFallback?: { agentId?: string; workspace?: string }
): LarkAvatarWakeCommand {
  const effective = resolveEffectiveWakeConfig(baseConfig, command, runtimeFallback);
  return {
    id: command.id,
    kind: command.kind,
    token: command.token,
    ...(command.label?.trim() ? { label: command.label.trim() } : {}),
    enabled: command.enabled !== false,
    agentId: effective.agentId,
    model: effective.model,
    reasoningEffort: effective.reasoningEffort,
    workspace: effective.workspace,
    agentTimeoutSeconds: effective.agentTimeoutSeconds,
    contextMessages: effective.contextMessages,
    contextScope: effective.contextScope,
    messageRoute: effective.messageRoute,
    ...(effective.sessionScope !== undefined ? { sessionScope: effective.sessionScope } : {}),
    replyMode: effective.replyMode,
    replyInTopic: effective.replyInTopic,
    replyForwardMode: effective.replyForwardMode,
    replySignature: effective.replySignature
  };
}

export function defaultMaterializedWakeCommands(
  baseConfig: LarkAvatarWakeBaseDefaults,
  triggerPrefix?: string,
  runtimeFallback?: { agentId?: string; workspace?: string }
): LarkAvatarWakeCommand[] {
  return defaultWakeCommands(triggerPrefix).map(command =>
    materializeWakeCommand(command, baseConfig, runtimeFallback)
  );
}

export function cloneWakeCommand(command: LarkAvatarWakeCommand): LarkAvatarWakeCommand {
  return {
    id: command.id,
    kind: command.kind,
    token: command.token,
    ...(command.label ? { label: command.label } : {}),
    enabled: command.enabled,
    ...(command.agentId !== undefined ? { agentId: command.agentId } : {}),
    ...(command.model !== undefined ? { model: command.model } : {}),
    ...(command.reasoningEffort !== undefined ? { reasoningEffort: command.reasoningEffort } : {}),
    ...(command.workspace !== undefined ? { workspace: command.workspace } : {}),
    ...(command.agentTimeoutSeconds !== undefined ? { agentTimeoutSeconds: command.agentTimeoutSeconds } : {}),
    ...(command.contextMessages !== undefined ? { contextMessages: command.contextMessages } : {}),
    ...(command.contextScope !== undefined ? { contextScope: command.contextScope } : {}),
    ...(command.messageRoute !== undefined ? { messageRoute: command.messageRoute } : {}),
    ...(command.sessionScope !== undefined ? { sessionScope: command.sessionScope } : {}),
    ...(command.replyMode !== undefined ? { replyMode: command.replyMode } : {}),
    ...(command.replyInTopic !== undefined ? { replyInTopic: command.replyInTopic } : {}),
    ...(command.replyForwardMode !== undefined ? { replyForwardMode: command.replyForwardMode } : {}),
    ...(command.replySignature !== undefined ? { replySignature: command.replySignature } : {})
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeOptionalOverrideText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return undefined;
  return value.trim();
}

function normalizeOptionalNonEmptyText(value: unknown): string | undefined {
  const text = normalizeOptionalOverrideText(value);
  return text ? text : undefined;
}

function parseOptionalContextScope(value: unknown): LarkAvatarContextScope | undefined {
  return value === 'anchor' || value === 'chat' ? value : undefined;
}

function parseOptionalMessageRoute(value: unknown): LarkAvatarMessageRoute | undefined {
  return value === 'avatar' || value === 'main' ? value : undefined;
}

function parseOptionalSessionScope(value: unknown): LarkAvatarWakeSessionScope | undefined {
  return value === 'chat' || value === 'thread' || value === 'message' ? value : undefined;
}

function parseOptionalReplyMode(value: unknown): LarkAvatarReplyMode | undefined {
  return value === 'direct' || value === 'quote' || value === 'thread' ? value : undefined;
}

function parseOptionalReplyForwardMode(value: unknown): LarkAvatarReplyForwardMode | undefined {
  return value === 'all' || value === 'final_only' || value === 'none' ? value : undefined;
}

function ensureBuiltinWakeCommands(
  commands: LarkAvatarWakeCommand[],
  fallbackTriggerPrefix?: string,
  existing?: readonly LarkAvatarWakeCommand[]
): LarkAvatarWakeCommand[] {
  const result = commands.map(cloneWakeCommand);
  const existingPrefix = existing?.find(item => item.id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID);
  const existingMention = existing?.find(item => item.id === BUILTIN_WAKE_COMMAND_MENTION_SELF_ID);

  if (!result.some(item => item.id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID)) {
    const fallbackPrefix = existingPrefix
      ? cloneWakeCommand(existingPrefix)
      : {
          id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
          kind: 'prefix' as const,
          token: normalizeTriggerPrefix(fallbackTriggerPrefix),
          enabled: true
        };
    // 避免与已有自定义前缀指令的 token 冲突；若已有同名 token 则退回默认 /ai
    const tokenTaken = result.some(item => item.kind === 'prefix' && item.token === fallbackPrefix.token);
    if (tokenTaken) {
      fallbackPrefix.token = result.some(item => item.kind === 'prefix' && item.token === DEFAULT_WAKE_TRIGGER_PREFIX)
        ? `${DEFAULT_WAKE_TRIGGER_PREFIX}-default`
        : DEFAULT_WAKE_TRIGGER_PREFIX;
    }
    result.unshift(fallbackPrefix);
  }

  if (!result.some(item => item.id === BUILTIN_WAKE_COMMAND_MENTION_SELF_ID || item.kind === 'mention')) {
    const mentionIndex = result.findIndex(item => item.id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID);
    const fallbackMention = existingMention
      ? cloneWakeCommand(existingMention)
      : {
          id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
          kind: 'mention' as const,
          token: MENTION_SELF_TOKEN,
          enabled: true
        };
    if (mentionIndex >= 0) result.splice(mentionIndex + 1, 0, fallbackMention);
    else result.unshift(fallbackMention);
  }

  return result;
}

/**
 * 读库 / 向后兼容宽容归一化：
 * - v0（无 wakeCommands）自动生成 `/ai` + `@我`，并在提供 `materializeFrom` 时物化所有具体字段；
 * - v1（#167 继承层格式）保留已有规则，并在提供 `materializeFrom` 时把空覆盖字段物化为当前生效值；
 * - v2（#171 自由增删格式）严格尊重用户保存的数组（允许删掉内置 `/ai` / `@我` 或保存为空数组 `[]`），不再强行复活已删项。
 */
export function normalizeWakeCommandsForRead(
  raw: unknown,
  optionsOrFallback?: string | NormalizeWakeCommandsOptions
): LarkAvatarWakeCommand[] {
  const options: NormalizeWakeCommandsOptions = typeof optionsOrFallback === 'string'
    ? { fallbackTriggerPrefix: optionsOrFallback }
    : (optionsOrFallback ?? {});
  const fallbackTriggerPrefix = options.fallbackTriggerPrefix;
  const schemaVersion = typeof options.schemaVersion === 'number' ? options.schemaVersion : 0;
  const isV2 = schemaVersion >= WAKE_COMMANDS_SCHEMA_VERSION;
  const materialize = (commands: LarkAvatarWakeCommand[]) =>
    options.materializeFrom
      ? commands.map(cmd => materializeWakeCommand(cmd, options.materializeFrom!))
      : commands;

  if (!Array.isArray(raw)) {
    return materialize(defaultWakeCommands(fallbackTriggerPrefix));
  }
  if (raw.length === 0) {
    return isV2 ? [] : materialize(defaultWakeCommands(fallbackTriggerPrefix));
  }
  const seenIds = new Set<string>();
  const seenPrefixes = new Set<string>();
  let hasMention = false;
  const parsed: LarkAvatarWakeCommand[] = [];

  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const rawKind = entry.kind;
    const kind: LarkAvatarWakeCommandKind | undefined = rawKind === 'prefix' || rawKind === 'mention'
      ? rawKind
      : undefined;
    if (!kind) continue;

    let id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (kind === 'mention' && !id) id = BUILTIN_WAKE_COMMAND_MENTION_SELF_ID;
    if (!id || !WAKE_ID_RE.test(id) || seenIds.has(id)) continue;

    let token: string;
    if (kind === 'mention') {
      if (hasMention) continue;
      token = MENTION_SELF_TOKEN;
      hasMention = true;
    } else {
      const rawToken = typeof entry.token === 'string' ? entry.token.trim() : '';
      if (!rawToken || /\s/.test(rawToken) || rawToken.startsWith('@') || rawToken.length > MAX_WAKE_PREFIX_LENGTH) {
        if (id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID) {
          token = normalizeTriggerPrefix(fallbackTriggerPrefix);
        } else {
          continue;
        }
      } else {
        token = rawToken;
      }
      if (seenPrefixes.has(token)) continue;
      seenPrefixes.add(token);
    }

    seenIds.add(id);
    const label = typeof entry.label === 'string' && entry.label.trim()
      ? entry.label.trim().slice(0, MAX_WAKE_LABEL_LENGTH)
      : undefined;
    const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : true;

    const agentId = normalizeOptionalNonEmptyText(entry.agentId);
    const model = normalizeOptionalOverrideText(entry.model);
    const reasoningEffort = normalizeOptionalOverrideText(entry.reasoningEffort);
    const workspace = normalizeOptionalOverrideText(entry.workspace);
    const agentTimeoutSeconds = entry.agentTimeoutSeconds !== undefined && entry.agentTimeoutSeconds !== null
      && Number.isFinite(Number(entry.agentTimeoutSeconds))
      ? Math.min(86_400, Math.max(0, Math.floor(Number(entry.agentTimeoutSeconds))))
      : undefined;
    const contextMessages = entry.contextMessages !== undefined && entry.contextMessages !== null
      && Number.isFinite(Number(entry.contextMessages))
      ? Math.min(50, Math.max(1, Math.floor(Number(entry.contextMessages))))
      : undefined;
    const contextScope = parseOptionalContextScope(entry.contextScope);
    const messageRoute = parseOptionalMessageRoute(entry.messageRoute);
    const sessionScope = parseOptionalSessionScope(entry.sessionScope);
    const replyMode = parseOptionalReplyMode(entry.replyMode);
    const replyInTopic = typeof entry.replyInTopic === 'boolean' ? entry.replyInTopic : undefined;
    const replyForwardMode = parseOptionalReplyForwardMode(entry.replyForwardMode);
    const replySignature = normalizeOptionalOverrideText(entry.replySignature)?.slice(0, MAX_WAKE_SIGNATURE_LENGTH);

    parsed.push({
      id,
      kind,
      token,
      ...(label ? { label } : {}),
      enabled,
      ...(agentId !== undefined ? { agentId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(agentTimeoutSeconds !== undefined ? { agentTimeoutSeconds } : {}),
      ...(contextMessages !== undefined ? { contextMessages } : {}),
      ...(contextScope !== undefined ? { contextScope } : {}),
      ...(messageRoute !== undefined ? { messageRoute } : {}),
      ...(sessionScope !== undefined ? { sessionScope } : {}),
      ...(replyMode !== undefined ? { replyMode } : {}),
      ...(replyInTopic !== undefined ? { replyInTopic } : {}),
      ...(replyForwardMode !== undefined ? { replyForwardMode } : {}),
      ...(replySignature !== undefined ? { replySignature } : {})
    });
  }

  if (isV2) {
    return materialize(parsed);
  }
  return materialize(ensureBuiltinWakeCommands(parsed, fallbackTriggerPrefix));
}

/**
 * 写库严格校验（PUT /api/lark-avatar/config）：
 * - 校验结构合法性、ID/前缀唯一性、字段值域；
 * - 允许传 `null` 显式清除某可选字段；
 * - v2（#171）不再强行补回内置 `prefix-ai` 或 `mention-self`，允许用户自由删除任意规则甚至清空列表。
 */
export function parseWakeCommandsForSave(
  raw: unknown,
  _existing?: readonly LarkAvatarWakeCommand[],
  _fallbackTriggerPrefix?: string
): LarkAvatarWakeCommand[] {
  if (!Array.isArray(raw)) {
    throw new RuntimeError('INVALID_WAKE_COMMANDS', 'wakeCommands 必须是数组', 400);
  }
  if (raw.length > MAX_WAKE_COMMANDS) {
    throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令最多配置 ${MAX_WAKE_COMMANDS} 条`, 400);
  }

  const seenIds = new Set<string>();
  const seenPrefixes = new Set<string>();
  let hasMention = false;
  const parsed: LarkAvatarWakeCommand[] = [];

  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!isPlainObject(entry)) {
      throw new RuntimeError('INVALID_WAKE_COMMANDS', `wakeCommands[${index}] 必须是对象`, 400);
    }
    const rawKind = entry.kind;
    if (rawKind !== 'prefix' && rawKind !== 'mention') {
      throw new RuntimeError('INVALID_WAKE_COMMANDS', `wakeCommands[${index}].kind 只能是 prefix 或 mention`, 400);
    }
    const kind: LarkAvatarWakeCommandKind = rawKind;

    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || !WAKE_ID_RE.test(id)) {
      throw new RuntimeError('INVALID_WAKE_COMMANDS', `wakeCommands[${index}].id 必须由 1-64 位字母、数字、下划线或短横线组成`, 400);
    }
    if (seenIds.has(id)) {
      throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 id 重复：${id}`, 400);
    }
    seenIds.add(id);

    let token: string;
    if (kind === 'mention') {
      if (hasMention) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', '最多只能配置一个 @提及 唤醒指令', 400);
      }
      hasMention = true;
      token = MENTION_SELF_TOKEN;
    } else {
      if (typeof entry.token !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `前缀指令 ${id} 缺少有效的 token`, 400);
      }
      token = entry.token.trim();
      if (!token) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `前缀指令 ${id} 的触发前缀不能为空`, 400);
      }
      if (/\s/.test(token)) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `前缀指令 ${id} 的触发前缀不能包含空格或换行`, 400);
      }
      if (token.startsWith('@')) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `前缀指令 ${id} 的触发前缀不能以 @ 开头`, 400);
      }
      if (token.length > MAX_WAKE_PREFIX_LENGTH) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `前缀指令 ${id} 的触发前缀长度不能超过 ${MAX_WAKE_PREFIX_LENGTH} 字符`, 400);
      }
      if (seenPrefixes.has(token)) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `触发前缀重复：${token}`, 400);
      }
      seenPrefixes.add(token);
    }

    let label: string | undefined;
    if (entry.label !== undefined && entry.label !== null) {
      if (typeof entry.label !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 label 必须是字符串`, 400);
      }
      const trimmedLabel = entry.label.trim();
      if (trimmedLabel) label = trimmedLabel.slice(0, MAX_WAKE_LABEL_LENGTH);
    }

    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 enabled 必须是布尔值`, 400);
    }
    const enabled = entry.enabled !== false;

    let agentId: string | undefined;
    if (entry.agentId !== undefined && entry.agentId !== null) {
      if (typeof entry.agentId !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 agentId 必须是字符串`, 400);
      }
      const trimmed = entry.agentId.trim();
      if (trimmed) agentId = trimmed;
    }

    let model: string | undefined;
    if (entry.model !== undefined && entry.model !== null) {
      if (typeof entry.model !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 model 必须是字符串`, 400);
      }
      model = entry.model.trim();
    }

    let reasoningEffort: string | undefined;
    if (entry.reasoningEffort !== undefined && entry.reasoningEffort !== null) {
      if (typeof entry.reasoningEffort !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 reasoningEffort 必须是字符串`, 400);
      }
      reasoningEffort = entry.reasoningEffort.trim();
    }

    let workspace: string | undefined;
    if (entry.workspace !== undefined && entry.workspace !== null) {
      if (typeof entry.workspace !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 workspace 必须是字符串`, 400);
      }
      workspace = entry.workspace.trim();
    }

    let agentTimeoutSeconds: number | undefined;
    if (entry.agentTimeoutSeconds !== undefined && entry.agentTimeoutSeconds !== null) {
      if (typeof entry.agentTimeoutSeconds !== 'number' || !Number.isFinite(entry.agentTimeoutSeconds) || entry.agentTimeoutSeconds < 0 || entry.agentTimeoutSeconds > 86_400) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 agentTimeoutSeconds 必须是 0 到 86400 之间的数字`, 400);
      }
      agentTimeoutSeconds = Math.floor(entry.agentTimeoutSeconds);
    }

    let contextMessages: number | undefined;
    if (entry.contextMessages !== undefined && entry.contextMessages !== null) {
      if (typeof entry.contextMessages !== 'number' || !Number.isFinite(entry.contextMessages) || entry.contextMessages < 1 || entry.contextMessages > 50) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 contextMessages 必须是 1 到 50 之间的整数`, 400);
      }
      contextMessages = Math.floor(entry.contextMessages);
    }

    let contextScope: LarkAvatarContextScope | undefined;
    if (entry.contextScope !== undefined && entry.contextScope !== null) {
      contextScope = parseOptionalContextScope(entry.contextScope);
      if (!contextScope) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 contextScope 只能是 anchor 或 chat`, 400);
      }
    }

    let messageRoute: LarkAvatarMessageRoute | undefined;
    if (entry.messageRoute !== undefined && entry.messageRoute !== null) {
      messageRoute = parseOptionalMessageRoute(entry.messageRoute);
      if (!messageRoute) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 messageRoute 只能是 avatar 或 main`, 400);
      }
    }

    let sessionScope: LarkAvatarWakeSessionScope | undefined;
    if (entry.sessionScope !== undefined && entry.sessionScope !== null) {
      sessionScope = parseOptionalSessionScope(entry.sessionScope);
      if (!sessionScope) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 sessionScope 只能是 chat、thread 或 message`, 400);
      }
    }

    let replyMode: LarkAvatarReplyMode | undefined;
    if (entry.replyMode !== undefined && entry.replyMode !== null) {
      replyMode = parseOptionalReplyMode(entry.replyMode);
      if (!replyMode) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 replyMode 只能是 direct、quote 或 thread`, 400);
      }
    }

    let replyInTopic: boolean | undefined;
    if (entry.replyInTopic !== undefined && entry.replyInTopic !== null) {
      if (typeof entry.replyInTopic !== 'boolean') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 replyInTopic 必须是布尔值`, 400);
      }
      replyInTopic = entry.replyInTopic;
    }

    let replyForwardMode: LarkAvatarReplyForwardMode | undefined;
    if (entry.replyForwardMode !== undefined && entry.replyForwardMode !== null) {
      replyForwardMode = parseOptionalReplyForwardMode(entry.replyForwardMode);
      if (!replyForwardMode) {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 replyForwardMode 只能是 all、final_only 或 none`, 400);
      }
    }

    let replySignature: string | undefined;
    if (entry.replySignature !== undefined && entry.replySignature !== null) {
      if (typeof entry.replySignature !== 'string') {
        throw new RuntimeError('INVALID_WAKE_COMMANDS', `唤醒指令 ${id} 的 replySignature 必须是字符串`, 400);
      }
      replySignature = entry.replySignature.trim().slice(0, MAX_WAKE_SIGNATURE_LENGTH);
    }

    parsed.push({
      id,
      kind,
      token,
      ...(label ? { label } : {}),
      enabled,
      ...(agentId !== undefined ? { agentId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(agentTimeoutSeconds !== undefined ? { agentTimeoutSeconds } : {}),
      ...(contextMessages !== undefined ? { contextMessages } : {}),
      ...(contextScope !== undefined ? { contextScope } : {}),
      ...(messageRoute !== undefined ? { messageRoute } : {}),
      ...(sessionScope !== undefined ? { sessionScope } : {}),
      ...(replyMode !== undefined ? { replyMode } : {}),
      ...(replyInTopic !== undefined ? { replyInTopic } : {}),
      ...(replyForwardMode !== undefined ? { replyForwardMode } : {}),
      ...(replySignature !== undefined ? { replySignature } : {})
    });
  }

  return parsed;
}

/** 同步扁平 triggerPrefix 到主前缀指令（优先 prefix-ai，否则首条前缀规则），兼容旧客户端/CLI 局部写入。 */
export function syncPrimaryPrefixToken(
  commands: readonly LarkAvatarWakeCommand[],
  nextTriggerPrefix: string
): LarkAvatarWakeCommand[] {
  const normalized = normalizeTriggerPrefix(nextTriggerPrefix);
  const cloned = commands.map(cloneWakeCommand);
  const primary = cloned.find(item => item.id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID && item.kind === 'prefix')
    ?? cloned.find(item => item.kind === 'prefix');
  const conflict = cloned.find(item => item.kind === 'prefix' && item !== primary && item.token === normalized);
  if (conflict) {
    throw new RuntimeError('INVALID_WAKE_COMMANDS', `触发前缀「${normalized}」已被其他唤醒指令（${conflict.id}）占用`, 400);
  }
  if (primary) {
    primary.token = normalized;
    return cloned;
  }
  cloned.unshift({
    id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
    kind: 'prefix',
    token: normalized,
    enabled: true
  });
  return cloned;
}

/**
 * 兼容旧版扁平字段局部写入（未传 wakeCommands 时）：
 * 仅把本次显式修改的扁平字段同步给仍与旧扁平基线一致（或未覆盖）的唤醒规则，
 * 不覆盖已针对单条规则独立定制过的配置（如单独切了 Claude 的 @self 规则）。
 */
export function propagateLegacyFlatPatchToWakeCommands(
  commands: readonly LarkAvatarWakeCommand[],
  previousConfig: LarkAvatarWakeBaseDefaults,
  nextConfig: LarkAvatarWakeBaseDefaults,
  input: Partial<LarkAvatarWakeBaseDefaults>
): LarkAvatarWakeCommand[] {
  const prevDefaultSessionScope: LarkAvatarWakeSessionScope = previousConfig.contextScope === 'chat' ? 'chat' : 'thread';
  const nextDefaultSessionScope: LarkAvatarWakeSessionScope = nextConfig.contextScope === 'chat' ? 'chat' : 'thread';
  return commands.map(raw => {
    const cmd = cloneWakeCommand(raw);
    const followedGlobalAgent = cmd.agentId === undefined || cmd.agentId.trim() === previousConfig.agentId.trim();

    if (input.agentId !== undefined && input.agentId.trim() && followedGlobalAgent) {
      cmd.agentId = nextConfig.agentId;
    }
    const nextEffectiveAgent = cmd.agentId?.trim() || nextConfig.agentId.trim();
    const matchesNextAgent = nextEffectiveAgent === nextConfig.agentId.trim();

    if (input.model !== undefined && matchesNextAgent && (cmd.model === undefined || cmd.model === previousConfig.model)) {
      cmd.model = nextConfig.model;
    }
    if (
      input.reasoningEffort !== undefined
      && matchesNextAgent
      && (cmd.reasoningEffort === undefined || cmd.reasoningEffort === previousConfig.reasoningEffort)
    ) {
      cmd.reasoningEffort = nextConfig.reasoningEffort;
    }
    if (input.workspace !== undefined && (cmd.workspace === undefined || cmd.workspace === previousConfig.workspace)) {
      cmd.workspace = nextConfig.workspace;
    }
    if (
      input.agentTimeoutSeconds !== undefined
      && (cmd.agentTimeoutSeconds === undefined || cmd.agentTimeoutSeconds === previousConfig.agentTimeoutSeconds)
    ) {
      cmd.agentTimeoutSeconds = nextConfig.agentTimeoutSeconds;
    }
    if (
      input.contextMessages !== undefined
      && (cmd.contextMessages === undefined || cmd.contextMessages === previousConfig.contextMessages)
    ) {
      cmd.contextMessages = nextConfig.contextMessages;
    }
    if (
      input.contextScope !== undefined
      && (cmd.contextScope === undefined || cmd.contextScope === previousConfig.contextScope)
    ) {
      cmd.contextScope = nextConfig.contextScope;
      if (cmd.sessionScope === prevDefaultSessionScope) {
        cmd.sessionScope = nextDefaultSessionScope;
      }
    }
    if (
      input.messageRoute !== undefined
      && (cmd.messageRoute === undefined || cmd.messageRoute === previousConfig.messageRoute)
    ) {
      cmd.messageRoute = nextConfig.messageRoute;
    }
    if (input.replyMode !== undefined && (cmd.replyMode === undefined || cmd.replyMode === previousConfig.replyMode)) {
      cmd.replyMode = nextConfig.replyMode;
    }
    if (
      input.replyInTopic !== undefined
      && (cmd.replyInTopic === undefined || cmd.replyInTopic === previousConfig.replyInTopic)
    ) {
      cmd.replyInTopic = nextConfig.replyInTopic;
    }
    if (
      input.replyForwardMode !== undefined
      && (cmd.replyForwardMode === undefined || cmd.replyForwardMode === previousConfig.replyForwardMode)
    ) {
      cmd.replyForwardMode = nextConfig.replyForwardMode;
    }
    if (
      input.replySignature !== undefined
      && (cmd.replySignature === undefined || cmd.replySignature === previousConfig.replySignature)
    ) {
      cmd.replySignature = nextConfig.replySignature;
    }
    return cmd;
  });
}

/** 从 wakeCommands 中提取主前缀（优先第一条启用中的前缀规则）用于保持只读兼容的扁平 triggerPrefix 一致。 */
export function extractPrimaryTriggerPrefix(
  commands: readonly LarkAvatarWakeCommand[],
  fallback?: string
): string {
  const primary = commands.find(item => item.enabled && item.kind === 'prefix' && Boolean(item.token.trim()))
    ?? commands.find(item => item.kind === 'prefix' && Boolean(item.token.trim()));
  if (primary) return primary.token.trim();
  return fallback !== undefined ? fallback.trim() : '';
}

export function formatWakeCommandDisplay(command: Pick<LarkAvatarWakeCommand, 'kind' | 'token' | 'label'>): string {
  if (command.label?.trim()) return command.label.trim();
  return command.kind === 'mention' ? '@我' : command.token;
}

/**
 * 按「全局默认 → 指令画像覆盖」两层解析最终生效配置。
 * 当指令覆盖了不同于全局默认的 agentId 且未显式指定 model / reasoningEffort 时，
 * 不继承全局 Agent 的 model / reasoningEffort，避免跨 Agent 传递不兼容模型名。
 */
export function resolveEffectiveWakeConfig(
  config: LarkAvatarWakeBaseDefaults,
  command?: LarkAvatarWakeCommand,
  runtimeFallback?: { agentId?: string; workspace?: string }
): EffectiveLarkAvatarWakeConfig {
  const globalAgentId = config.agentId.trim() || runtimeFallback?.agentId?.trim() || 'codex';
  const overriddenAgentId = command?.agentId?.trim();
  const agentId = overriddenAgentId || globalAgentId;
  const agentChanged = Boolean(overriddenAgentId && overriddenAgentId !== globalAgentId);

  const model = command?.model !== undefined
    ? command.model.trim()
    : agentChanged
      ? ''
      : config.model.trim();
  const reasoningEffort = command?.reasoningEffort !== undefined
    ? command.reasoningEffort.trim()
    : agentChanged
      ? ''
      : config.reasoningEffort.trim();
  const workspace = command?.workspace !== undefined
    ? command.workspace.trim()
    : config.workspace.trim();

  return {
    ...(command
      ? {
          wakeCommandId: command.id,
          wakeCommandKind: command.kind,
          wakeCommandToken: command.token,
          wakeCommandLabel: formatWakeCommandDisplay(command)
        }
      : {}),
    agentId,
    model,
    reasoningEffort,
    workspace,
    agentTimeoutSeconds: command?.agentTimeoutSeconds !== undefined
      ? command.agentTimeoutSeconds
      : config.agentTimeoutSeconds,
    contextMessages: command?.contextMessages !== undefined
      ? command.contextMessages
      : config.contextMessages,
    contextScope: command?.contextScope !== undefined
      ? command.contextScope
      : config.contextScope,
    messageRoute: command?.messageRoute !== undefined
      ? command.messageRoute
      : config.messageRoute,
    ...(command?.sessionScope !== undefined ? { sessionScope: command.sessionScope } : {}),
    replyMode: command?.replyMode !== undefined
      ? command.replyMode
      : config.replyMode,
    replyInTopic: command?.replyInTopic !== undefined
      ? command.replyInTopic
      : config.replyInTopic,
    replyForwardMode: command?.replyForwardMode !== undefined
      ? command.replyForwardMode
      : config.replyForwardMode,
    replySignature: command?.replySignature !== undefined
      ? command.replySignature.trim()
      : config.replySignature.trim()
  };
}

/**
 * 确定性多指令唤醒匹配（Issue #167）：
 * 1. 仅匹配 `enabled === true` 的指令；
 * 2. 优先级：**最长前缀优先 > 精确前缀 > @提及**；
 *    - 前缀指令按 token 长度降序排列（同长度保持配置顺序），且保留词边界判断，
 *      避免 `/ai` 吞掉 `/ai-fast` 或 `/ai2`；
 * 3. `@提及` 仅在协议确认提及当前登录用户本人（`atMe` 或 `atUserIds` 含 `selfId`）时生效。
 */
export function matchWakeCommand(
  message: Pick<LarkIncomingMessage, 'content' | 'atMe' | 'atUserIds'>,
  commands: readonly LarkAvatarWakeCommand[],
  selfId: string,
  selfName?: string
): LarkAvatarWakeCommandMatch | undefined {
  const text = message.content.trim();
  if (!text) return undefined;

  const enabledPrefixes = commands
    .map((command, index) => ({ command, index }))
    .filter(({ command }) => command.enabled && command.kind === 'prefix' && Boolean(command.token.trim()))
    .sort((left, right) => right.command.token.length - left.command.token.length || left.index - right.index);

  for (const { command } of enabledPrefixes) {
    const token = command.token.trim();
    if (!text.startsWith(token)) continue;
    const rest = text.slice(token.length);
    if (rest && !/^\s/.test(rest) && /^[A-Za-z0-9_-]/.test(rest)) continue;
    const prompt = rest.replace(/^[\s:：,，]+/, '').trim();
    return { command, prompt, matchedBy: 'prefix' };
  }

  const enabledMention = commands.find(command => command.enabled && command.kind === 'mention');
  if (!enabledMention || !text.startsWith('@')) return undefined;
  const id = selfId.trim();
  if (!message.atMe && !(id && message.atUserIds.includes(id))) return undefined;

  // 优先按本人在该会话里的显示名（含群备注）精确去掉首个 @；取不到名字时
  // 退回按空白/标点切分，避免把「@我：帮我总结」整段吞掉。
  const name = (selfName ?? '').trim();
  const mention = name ? `@${name}` : '';
  const rest = mention && text.startsWith(mention)
    ? text.slice(mention.length)
    : text.replace(/^@[^\s:：,，]+/, '');
  const prompt = rest.replace(/^[\s\u200b:：,，]+/, '').trim();
  return { command: enabledMention, prompt, matchedBy: 'mention' };
}

/**
 * 计算独立替身会话的 sourceId：
 * - 当 `sessionScope` 未显式设置（升级迁移默认态）时，保持与历史完全一致的哈希格式，
 *   确保现有替身会话归属不发生静默漂移；
 * - 当指令显式配置 `sessionScope`（chat / thread / message）时，将 `wakeCommandId` 与粒度纳入隔离键，
 *   保证重活指令与轻问答指令互不污染上下文。
 */
export function buildAvatarSessionSourceId(input: {
  chatId: string;
  threadKey: string;
  messageId: string;
  agentId: string;
  cwd: string;
  model: string;
  reasoningEffort: string;
  contextScope: LarkAvatarContextScope;
  sessionScope?: LarkAvatarWakeSessionScope;
  wakeCommandId?: string;
}): string {
  if (!input.sessionScope) {
    const scopeKey = input.contextScope === 'chat' ? `lark:${input.chatId}` : input.threadKey;
    const configKey = createHash('sha256')
      .update([
        input.agentId,
        input.cwd,
        input.model,
        input.reasoningEffort,
        input.contextScope === 'anchor' ? '' : input.contextScope
      ].join('\0'))
      .digest('hex')
      .slice(0, 16);
    return `${scopeKey}#${configKey}`;
  }

  const scopeKey = input.sessionScope === 'chat'
    ? `lark:${input.chatId}`
    : input.sessionScope === 'message'
      ? `lark:${input.chatId}:msg:${input.messageId}`
      : input.threadKey;
  const configKey = createHash('sha256')
    .update([
      input.agentId,
      input.cwd,
      input.model,
      input.reasoningEffort,
      `sessionScope:${input.sessionScope}`,
      `wake:${input.wakeCommandId || 'default'}`
    ].join('\0'))
    .digest('hex')
    .slice(0, 16);
  return `${scopeKey}#${configKey}`;
}

export function needsWakeCommandsMigration(rawConfig: Record<string, unknown>): boolean {
  const version = typeof rawConfig.wakeCommandsVersion === 'number' ? rawConfig.wakeCommandsVersion : 0;
  if (version >= WAKE_COMMANDS_SCHEMA_VERSION) {
    return !Array.isArray(rawConfig.wakeCommands);
  }
  return true;
}
