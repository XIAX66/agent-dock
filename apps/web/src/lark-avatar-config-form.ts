import type { Locale } from '@agent-dock/agent-dock-shared';
import type {
  LarkAvatarReactionMultiBotMode,
  LarkAvatarReactionRoute,
  LarkAvatarReactionSessionScope,
  LarkAvatarReactionTargetScope,
  LarkAvatarReplyForwardMode,
  LarkAvatarWakeCommand,
  LarkAvatarWakeSessionScope
} from './api';
import { bi, getCurrentLocale } from './i18n';
import { withSavedOption } from './lark-config-form';

export const DEFAULT_LARK_AVATAR_REPLY_FORWARD_MODE: LarkAvatarReplyForwardMode = 'final_only';
export const DEFAULT_LARK_AVATAR_REACTION_TRIGGER_EMOJI = 'OK';
export const DEFAULT_LARK_AVATAR_REACTION_TARGET_SCOPE: LarkAvatarReactionTargetScope = 'all_messages';
export const DEFAULT_LARK_AVATAR_REACTION_MULTI_BOT_MODE: LarkAvatarReactionMultiBotMode = 'ask';
export const DEFAULT_LARK_AVATAR_REACTION_SESSION_SCOPE: LarkAvatarReactionSessionScope = 'chat';

export function getLarkAvatarReactionRouteOptions(
  locale: Locale = getCurrentLocale()
): Array<{ value: LarkAvatarReactionRoute; label: string }> {
  return [
    { value: 'main', label: bi('主会话', 'Main session', locale) },
    { value: 'independent', label: bi('独立轮次', 'Independent', locale) },
    { value: 'ask', label: bi('先询问', 'Ask first', locale) }
  ];
}

export const LARK_AVATAR_REACTION_ROUTE_OPTIONS: Array<{ value: LarkAvatarReactionRoute; label: string }> =
  getLarkAvatarReactionRouteOptions('zh-CN');

export function normalizeLarkAvatarReactionRoute(value: unknown): LarkAvatarReactionRoute {
  return value === 'ask' || value === 'independent' || value === 'main' ? value : 'main';
}

export function normalizeLarkAvatarReactionTargetScope(value: unknown): LarkAvatarReactionTargetScope {
  return value === 'own_bot_messages' ? 'own_bot_messages' : DEFAULT_LARK_AVATAR_REACTION_TARGET_SCOPE;
}

export function normalizeLarkAvatarReactionMultiBotMode(value: unknown): LarkAvatarReactionMultiBotMode {
  return value === 'first' ? 'first' : DEFAULT_LARK_AVATAR_REACTION_MULTI_BOT_MODE;
}

export function normalizeLarkAvatarReactionSessionScope(value: unknown): LarkAvatarReactionSessionScope {
  return value === 'thread' || value === 'message' || value === 'chat'
    ? value
    : DEFAULT_LARK_AVATAR_REACTION_SESSION_SCOPE;
}

export function normalizeLarkAvatarReactionBotAppIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(item => String(item ?? '').trim()).filter(Boolean))];
}

export function getLarkAvatarReactionTargetScopeOptions(
  locale: Locale = getCurrentLocale()
): Array<{ value: LarkAvatarReactionTargetScope; label: string }> {
  return [
    { value: 'all_messages', label: bi('全部消息', 'All messages', locale) },
    { value: 'own_bot_messages', label: bi('仅本机器人消息', 'Own bot messages', locale) }
  ];
}

export function getLarkAvatarReactionMultiBotOptions(
  locale: Locale = getCurrentLocale()
): Array<{ value: LarkAvatarReactionMultiBotMode; label: string }> {
  return [
    { value: 'ask', label: bi('卡片选择机器人', 'Prompt to choose bot', locale) },
    { value: 'first', label: bi('按优先级承接', 'Highest priority bot', locale) }
  ];
}

export function getLarkAvatarReactionSessionScopeOptions(
  locale: Locale = getCurrentLocale()
): Array<{ value: LarkAvatarReactionSessionScope; label: string }> {
  return [
    { value: 'chat', label: bi('同群共用', 'Shared per chat', locale) },
    { value: 'thread', label: bi('按话题复用', 'Per thread', locale) },
    { value: 'message', label: bi('每条消息新开', 'Per message', locale) }
  ];
}

export interface LarkAvatarReplyForwardOption {
  value: LarkAvatarReplyForwardMode;
  label: string;
  cardSummary: string;
  description: string;
  shortHint: string;
  badge?: string;
}

export function getLarkAvatarReplyForwardOptions(
  locale: Locale = getCurrentLocale()
): LarkAvatarReplyForwardOption[] {
  return [
    {
      value: 'all',
      label: bi('回复所有 AgentText', 'Forward all AgentText', locale),
      cardSummary: bi('过程文本与最终结果逐条发回', 'Send every progress & final text', locale),
      description: bi(
        '将 Agent 输出的每一段过程文本与最终结果逐条发回飞书，适合需要实时跟进执行进展的场景。',
        'Forwards every intermediate AgentText chunk and the final answer back to Lark—ideal when you want live progress updates.',
        locale
      ),
      shortHint: bi(
        '所有 AgentText 会直接以你的身份发回原会话',
        'all AgentText will be sent back to the chat as you',
        locale
      )
    },
    {
      value: 'final_only',
      label: bi('仅回复最终回复', 'Final reply only', locale),
      cardSummary: bi('屏蔽过程刷屏，只发最终答复', 'Skip chatter, send final reply only', locale),
      description: bi(
        '屏蔽中间过程 AgentText，仅在整轮 Agent 完成后把最终答复发回飞书（默认推荐；无最终文本或主动停止时不发空消息）。',
        'Suppresses intermediate AgentText and sends only the final reply to Lark once the turn finishes (recommended default; sends nothing if empty or stopped).',
        locale
      ),
      shortHint: bi(
        '仅在整轮完成后把最终回复发回原会话',
        'only the final reply will be sent back once the turn finishes',
        locale
      ),
      badge: bi('默认', 'Default', locale)
    },
    {
      value: 'none',
      label: bi('不在飞书回复', 'Do not reply in Lark', locale),
      cardSummary: bi('仅在本地执行留存，不发飞书', 'Run locally only, no Lark messages', locale),
      description: bi(
        'Agent 照常在 AgentDock 会话中运行并留存完整结果，不向飞书发送任何文本或回复消息。',
        'The Agent runs normally and saves full results in AgentDock without sending any text or reply messages to Lark.',
        locale
      ),
      shortHint: bi(
        '仅在 AgentDock 会话内运行并留存结果，不向飞书回复',
        'runs and stores results in AgentDock only, without replying in Lark',
        locale
      ),
      badge: bi('仅本地', 'Local only', locale)
    }
  ];
}

export const LARK_AVATAR_REPLY_FORWARD_OPTIONS: readonly LarkAvatarReplyForwardOption[] =
  getLarkAvatarReplyForwardOptions('zh-CN');

export function getLarkAvatarReplyForwardSummary(locale: Locale = getCurrentLocale()): string {
  return bi(
    '仅回复最终回复（默认）：安静不刷屏；回复所有 AgentText：逐条转发过程与结果；不在飞书回复：仅在 AgentDock 内留存、不发飞书。',
    'Final reply only (default): quiet, no chatter; Forward all AgentText: forward progress and final messages; Do not reply in Lark: keep results in AgentDock only.',
    locale
  );
}

export const LARK_AVATAR_REPLY_FORWARD_SUMMARY = getLarkAvatarReplyForwardSummary('zh-CN');

export function normalizeLarkAvatarReplyForwardMode(value: unknown): LarkAvatarReplyForwardMode {
  return value === 'all' || value === 'final_only' || value === 'none'
    ? value
    : DEFAULT_LARK_AVATAR_REPLY_FORWARD_MODE;
}

export function describeLarkAvatarReplyForwardMode(
  mode: LarkAvatarReplyForwardMode,
  locale: Locale = getCurrentLocale()
): LarkAvatarReplyForwardOption {
  const options = getLarkAvatarReplyForwardOptions(locale);
  return options.find(option => option.value === mode) ?? options[0]!;
}

export interface LarkAvatarAgentOption {
  value: string;
  label: string;
  agentId: string;
}

/**
 * 计算 AI 飞书替身配置页的默认回复器（agentId）。
 *
 * 只有当表单当前未选择、远端配置已加载完毕且远端未保存 agentId 时，
 * 才回退到可用 Agent 列表的首项；否则必须保留当前值或已保存的 agentId，
 * 避免挂载同帧里两个 useEffect 竞态把已保存的 trae 覆写成列表首位（如 codex）。
 */
export function resolveFallbackAgentId(input: {
  currentAgentId: string;
  savedAgentId?: string | null;
  configPending: boolean;
  agents?: Array<{ id: string }>;
}): string {
  const current = input.currentAgentId.trim();
  if (current) return current;
  if (input.configPending) return '';
  const saved = input.savedAgentId?.trim() ?? '';
  if (saved) return saved;
  return input.agents?.[0]?.id ?? '';
}

/**
 * 构造回复器下拉选项；若已保存的 agentId（如 trae）尚未出现在当前可用列表中，
 * 仍保留为「已保存」项展示，避免下拉框显示空白或丢失原值。
 */
export function buildLarkAvatarAgentOptions(
  agents: Array<{ id: string; name: string }> | undefined,
  selectedAgentId: string,
  locale: Locale = getCurrentLocale()
): LarkAvatarAgentOption[] {
  return withSavedOption(agents ?? [], selectedAgentId.trim(), locale).map(agent => ({
    value: agent.id,
    label: agent.name,
    agentId: agent.id
  }));
}

/** 提交保存配置时的 agentId：优先表单值，其次已保存配置，不以空字符串覆写。 */
export function resolveSaveAgentId(draftAgentId: string, savedAgentId?: string | null): string {
  return draftAgentId.trim() || savedAgentId?.trim() || '';
}

/* ============================================================================
 * 唤醒指令画像（Wake Command Profile，Issue #167）
 * ============================================================================ */

export const BUILTIN_WAKE_COMMAND_PREFIX_AI_ID = 'prefix-ai';
export const BUILTIN_WAKE_COMMAND_MENTION_SELF_ID = 'mention-self';
export const WAKE_COMMAND_INHERIT_SENTINEL = '__agentdock_inherit_global__';
export const MAX_WAKE_PREFIX_LENGTH = 32;

export type LarkAvatarSettingsSubTab = 'general' | 'prefix-ai' | 'mention-self';

export interface LarkAvatarWakeGlobalDefaults {
  triggerPrefix: string;
  agentId: string;
  model: string;
  reasoningEffort: string;
  workspace: string;
  agentTimeoutSeconds: number;
  contextMessages: number;
  contextScope: 'anchor' | 'chat';
  messageRoute: 'avatar' | 'main';
  replyMode: 'direct' | 'quote' | 'thread';
  replyInTopic: boolean;
  replyForwardMode: LarkAvatarReplyForwardMode;
  replySignature: string;
}

export interface LarkAvatarWakeEffectivePreview {
  agentId: string;
  agentChanged: boolean;
  model: string;
  reasoningEffort: string;
  workspace: string;
  agentTimeoutSeconds: number;
  contextMessages: number;
  contextScope: 'anchor' | 'chat';
  messageRoute: 'avatar' | 'main';
  sessionScope?: LarkAvatarWakeSessionScope;
  replyMode: 'direct' | 'quote' | 'thread';
  replyInTopic: boolean;
  replyForwardMode: LarkAvatarReplyForwardMode;
  replySignature: string;
}

export function cloneLarkAvatarWakeCommand(cmd: LarkAvatarWakeCommand): LarkAvatarWakeCommand {
  return {
    id: cmd.id,
    kind: cmd.kind,
    token: cmd.token,
    ...(cmd.label ? { label: cmd.label } : {}),
    enabled: cmd.enabled !== false,
    ...(cmd.agentId !== undefined ? { agentId: cmd.agentId } : {}),
    ...(cmd.model !== undefined ? { model: cmd.model } : {}),
    ...(cmd.reasoningEffort !== undefined ? { reasoningEffort: cmd.reasoningEffort } : {}),
    ...(cmd.workspace !== undefined ? { workspace: cmd.workspace } : {}),
    ...(cmd.agentTimeoutSeconds !== undefined ? { agentTimeoutSeconds: cmd.agentTimeoutSeconds } : {}),
    ...(cmd.contextMessages !== undefined ? { contextMessages: cmd.contextMessages } : {}),
    ...(cmd.contextScope !== undefined ? { contextScope: cmd.contextScope } : {}),
    ...(cmd.messageRoute !== undefined ? { messageRoute: cmd.messageRoute } : {}),
    ...(cmd.sessionScope !== undefined ? { sessionScope: cmd.sessionScope } : {}),
    ...(cmd.replyMode !== undefined ? { replyMode: cmd.replyMode } : {}),
    ...(cmd.replyInTopic !== undefined ? { replyInTopic: cmd.replyInTopic } : {}),
    ...(cmd.replyForwardMode !== undefined ? { replyForwardMode: cmd.replyForwardMode } : {}),
    ...(cmd.replySignature !== undefined ? { replySignature: cmd.replySignature } : {})
  };
}

export function defaultBuiltinWakeCommands(fallbackTriggerPrefix = '/ai'): {
  prefixAi: LarkAvatarWakeCommand;
  mentionSelf: LarkAvatarWakeCommand;
} {
  const token = fallbackTriggerPrefix.trim() || '/ai';
  return {
    prefixAi: {
      id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
      kind: 'prefix',
      token,
      enabled: true
    },
    mentionSelf: {
      id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
      kind: 'mention',
      token: '@self',
      enabled: true
    }
  };
}

/**
 * 从后端返回的 wakeCommands 中拆出两个内置画像（/ai 与 @我）并完整保留任何已存在的自定义前缀画像，
 * 避免首版 UI 只编辑内置 Tab 时误删通过 API/CLI 预置的自定义指令。
 */
export function extractBuiltinWakeCommands(
  raw: readonly LarkAvatarWakeCommand[] | undefined,
  fallbackTriggerPrefix = '/ai'
): {
  prefixAi: LarkAvatarWakeCommand;
  mentionSelf: LarkAvatarWakeCommand;
  customCommands: LarkAvatarWakeCommand[];
} {
  const defaults = defaultBuiltinWakeCommands(fallbackTriggerPrefix);
  const list = Array.isArray(raw) ? raw : [];
  const prefixEntry = list.find(item => item.id === BUILTIN_WAKE_COMMAND_PREFIX_AI_ID)
    ?? list.find(item => item.kind === 'prefix');
  const mentionEntry = list.find(item => item.id === BUILTIN_WAKE_COMMAND_MENTION_SELF_ID)
    ?? list.find(item => item.kind === 'mention');

  const prefixAi: LarkAvatarWakeCommand = prefixEntry
    ? {
        ...cloneLarkAvatarWakeCommand(prefixEntry),
        id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
        kind: 'prefix',
        token: prefixEntry.token?.trim() || defaults.prefixAi.token
      }
    : defaults.prefixAi;
  const mentionSelf: LarkAvatarWakeCommand = mentionEntry
    ? {
        ...cloneLarkAvatarWakeCommand(mentionEntry),
        id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
        kind: 'mention',
        token: '@self'
      }
    : defaults.mentionSelf;

  const customCommands = list
    .filter(item => item !== prefixEntry && item !== mentionEntry && item.id !== BUILTIN_WAKE_COMMAND_PREFIX_AI_ID && item.id !== BUILTIN_WAKE_COMMAND_MENTION_SELF_ID)
    .map(cloneLarkAvatarWakeCommand);

  return { prefixAi, mentionSelf, customCommands };
}

/** 合并保存给后端的完整 wakeCommands[]（两个内置画像 + 保留所有已有自定义指令）。 */
export function mergeWakeCommandsForSave(input: {
  prefixAi: LarkAvatarWakeCommand;
  mentionSelf: LarkAvatarWakeCommand;
  customCommands?: readonly LarkAvatarWakeCommand[];
}): LarkAvatarWakeCommand[] {
  const prefixAi: LarkAvatarWakeCommand = {
    ...cloneLarkAvatarWakeCommand(input.prefixAi),
    id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
    kind: 'prefix',
    token: input.prefixAi.token.trim() || '/ai'
  };
  const mentionSelf: LarkAvatarWakeCommand = {
    ...cloneLarkAvatarWakeCommand(input.mentionSelf),
    id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
    kind: 'mention',
    token: '@self'
  };
  return [
    prefixAi,
    mentionSelf,
    ...(input.customCommands ?? []).map(cloneLarkAvatarWakeCommand)
  ];
}

export function countWakeCommandOverrides(cmd: LarkAvatarWakeCommand): number {
  let count = 0;
  if (cmd.agentId !== undefined) count += 1;
  if (cmd.model !== undefined) count += 1;
  if (cmd.reasoningEffort !== undefined) count += 1;
  if (cmd.workspace !== undefined) count += 1;
  if (cmd.agentTimeoutSeconds !== undefined) count += 1;
  if (cmd.contextMessages !== undefined) count += 1;
  if (cmd.contextScope !== undefined) count += 1;
  if (cmd.messageRoute !== undefined) count += 1;
  if (cmd.sessionScope !== undefined) count += 1;
  if (cmd.replyMode !== undefined) count += 1;
  if (cmd.replyInTopic !== undefined) count += 1;
  if (cmd.replyForwardMode !== undefined) count += 1;
  if (cmd.replySignature !== undefined) count += 1;
  return count;
}

export function clearWakeCommandOverrides(cmd: LarkAvatarWakeCommand): LarkAvatarWakeCommand {
  return {
    id: cmd.id,
    kind: cmd.kind,
    token: cmd.token,
    ...(cmd.label ? { label: cmd.label } : {}),
    enabled: cmd.enabled !== false
  };
}

export function resolveWakeCommandEffectivePreview(
  cmd: LarkAvatarWakeCommand,
  defaults: LarkAvatarWakeGlobalDefaults
): LarkAvatarWakeEffectivePreview {
  const globalAgentId = defaults.agentId.trim();
  const overriddenAgentId = cmd.agentId?.trim();
  const agentId = overriddenAgentId || globalAgentId;
  const agentChanged = Boolean(overriddenAgentId && overriddenAgentId !== globalAgentId);
  return {
    agentId,
    agentChanged,
    model: cmd.model !== undefined ? cmd.model.trim() : agentChanged ? '' : defaults.model.trim(),
    reasoningEffort: cmd.reasoningEffort !== undefined ? cmd.reasoningEffort.trim() : agentChanged ? '' : defaults.reasoningEffort.trim(),
    workspace: cmd.workspace !== undefined ? cmd.workspace.trim() : defaults.workspace.trim(),
    agentTimeoutSeconds: cmd.agentTimeoutSeconds !== undefined ? cmd.agentTimeoutSeconds : defaults.agentTimeoutSeconds,
    contextMessages: cmd.contextMessages !== undefined ? cmd.contextMessages : defaults.contextMessages,
    contextScope: cmd.contextScope !== undefined ? cmd.contextScope : defaults.contextScope,
    messageRoute: cmd.messageRoute !== undefined ? cmd.messageRoute : defaults.messageRoute,
    ...(cmd.sessionScope !== undefined ? { sessionScope: cmd.sessionScope } : {}),
    replyMode: cmd.replyMode !== undefined ? cmd.replyMode : defaults.replyMode,
    replyInTopic: cmd.replyInTopic !== undefined ? cmd.replyInTopic : defaults.replyInTopic,
    replyForwardMode: cmd.replyForwardMode !== undefined ? cmd.replyForwardMode : defaults.replyForwardMode,
    replySignature: cmd.replySignature !== undefined ? cmd.replySignature.trim() : defaults.replySignature.trim()
  };
}

export function validateWakeCommandPrefixToken(
  rawToken: string,
  customCommands: readonly LarkAvatarWakeCommand[] = [],
  locale: Locale = getCurrentLocale()
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = rawToken.trim();
  if (!trimmed) {
    return { ok: false, error: bi('触发前缀不能为空（例如 /ai）', 'Trigger prefix cannot be empty (e.g. /ai)', locale) };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: bi('触发前缀不能包含空格或换行', 'Trigger prefix cannot contain spaces or newlines', locale) };
  }
  if (trimmed.startsWith('@')) {
    return { ok: false, error: bi('前缀指令不能以 @ 开头，@提及请使用「@我」Tab', 'Prefix cannot start with @; use the "@Me" tab for mentions', locale) };
  }
  if (trimmed.length > MAX_WAKE_PREFIX_LENGTH) {
    return {
      ok: false,
      error: bi(
        `触发前缀长度不能超过 ${MAX_WAKE_PREFIX_LENGTH} 字符`,
        `Trigger prefix must be ${MAX_WAKE_PREFIX_LENGTH} characters or fewer`,
        locale
      )
    };
  }
  const conflict = customCommands.find(item => item.kind === 'prefix' && item.token.trim() === trimmed);
  if (conflict) {
    return {
      ok: false,
      error: bi(
        `触发前缀「${trimmed}」与已存在的自定义指令冲突`,
        `Trigger prefix "${trimmed}" conflicts with an existing custom command`,
        locale
      )
    };
  }
  return { ok: true, value: trimmed };
}

export function formatWakeCommandTabLabel(
  cmd: Pick<LarkAvatarWakeCommand, 'kind' | 'token' | 'label'>,
  locale: Locale = getCurrentLocale()
): string {
  if (cmd.label?.trim()) return cmd.label.trim();
  if (cmd.kind === 'mention') return bi('@我', '@Me', locale);
  return cmd.token.trim() || '/ai';
}

export function getLarkAvatarWakeSessionScopeOptions(
  locale: Locale = getCurrentLocale()
): Array<{ value: 'inherit' | LarkAvatarWakeSessionScope; label: string; hint: string }> {
  return [
    {
      value: 'inherit',
      label: bi('跟随默认', 'Follow Default', locale),
      hint: bi('保持与全局记忆范围一致（升级默认，不改变历史会话归属）', 'Follows global memory scope (migration default; keeps legacy session ownership)', locale)
    },
    {
      value: 'chat',
      label: bi('同群共用', 'Per Chat', locale),
      hint: bi('该指令在同一聊天内复用专属会话，不与其他指令混用上下文', 'Reuses a dedicated session per chat for this command, isolated from other commands', locale)
    },
    {
      value: 'thread',
      label: bi('按话题独立', 'Per Thread', locale),
      hint: bi('该指令按飞书话题独立维护会话，适合群内轻问答与重任务隔离', 'Maintains an isolated session per Lark thread for this command', locale)
    },
    {
      value: 'message',
      label: bi('每条新开', 'Per Message', locale),
      hint: bi('每次触发新开干净会话，零历史上下文干扰', 'Starts a fresh session for every trigger with zero cross-turn history', locale)
    }
  ];
}

export function formatWakeCommandEffectiveSummary(
  cmd: LarkAvatarWakeCommand,
  defaults: LarkAvatarWakeGlobalDefaults,
  options: {
    agentName?: string;
    defaultModelName?: string;
    locale?: Locale;
  } = {}
): string {
  const locale = options.locale ?? getCurrentLocale();
  const eff = resolveWakeCommandEffectivePreview(cmd, defaults);
  const agentText = options.agentName?.trim() || eff.agentId || bi('默认 Agent', 'Default Agent', locale);
  const modelText = eff.model || options.defaultModelName?.trim() || bi('默认模型', 'Default model', locale);
  const ctxText = bi(`上下文 ${eff.contextMessages} 条`, `${eff.contextMessages} ctx`, locale);
  const routeText = eff.messageRoute === 'main'
    ? bi('主会话', 'Main', locale)
    : eff.sessionScope === 'message'
      ? bi('独立替身 · 每条新开', 'Avatar · Per msg', locale)
      : eff.sessionScope === 'thread'
        ? bi('独立替身 · 按话题', 'Avatar · Per thread', locale)
        : eff.sessionScope === 'chat'
          ? bi('独立替身 · 同群共用', 'Avatar · Per chat', locale)
          : bi('独立替身', 'Avatar', locale);
  const forwardText = describeLarkAvatarReplyForwardMode(eff.replyForwardMode, locale).label;
  const replyModeText = eff.replyMode === 'thread'
    ? bi('开话题回复', 'Thread reply', locale)
    : eff.replyMode === 'quote'
      ? bi('引用回复', 'Quote reply', locale)
      : bi('直接发送', 'Direct reply', locale);
  return `${agentText} · ${modelText} · ${ctxText} · ${routeText} · ${forwardText} · ${replyModeText}`;
}
