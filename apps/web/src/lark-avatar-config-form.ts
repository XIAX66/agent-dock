import { formatModelDisplayId, type Locale } from '@agent-dock/agent-dock-shared';
import type {
  LarkAvatarReactionMultiBotMode,
  LarkAvatarReactionRoute,
  LarkAvatarReactionSessionScope,
  LarkAvatarReactionTargetScope,
  LarkAvatarReplyForwardMode,
  LarkAvatarWakeCommand,
  LarkAvatarWakeCommandKind,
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
  return options.find(option => option.value === mode) ?? options[1] ?? options[0]!;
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
 * 唤醒规则配置（Wake Rules，Issue #167 / #171）
 * ============================================================================ */

export const BUILTIN_WAKE_COMMAND_PREFIX_AI_ID = 'prefix-ai';
export const BUILTIN_WAKE_COMMAND_MENTION_SELF_ID = 'mention-self';
export const MAX_WAKE_COMMANDS = 30;
export const MAX_WAKE_PREFIX_LENGTH = 32;
export const MAX_WAKE_LABEL_LENGTH = 40;
export const MAX_WAKE_SIGNATURE_LENGTH = 100;
export const DEFAULT_WAKE_TIMEOUT_SECONDS = 7_200;
export const DEFAULT_WAKE_CONTEXT_MESSAGES = 10;
export const QUICK_WAKE_PREFIX_PRESETS = ['/ask', '/code', '/review', '/fast', '/ai'] as const;

export interface LarkAvatarWakeSeed {
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  workspace?: string;
  agentTimeoutSeconds?: number;
  contextMessages?: number;
  contextScope?: 'anchor' | 'chat';
  messageRoute?: 'avatar' | 'main';
  replyMode?: 'direct' | 'quote' | 'thread';
  replyInTopic?: boolean;
  replyForwardMode?: LarkAvatarReplyForwardMode;
  replySignature?: string;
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

/**
 * 解析单条唤醒规则在界面上实际生效的会话隔离粒度（无「跟随默认」虚拟项）。
 * 兼容旧版未显式写 sessionScope 的迁移数据：按 contextScope 映射为同群共用 / 按话题独立。
 */
export function resolveWakeCommandSessionScope(
  cmd: Pick<LarkAvatarWakeCommand, 'sessionScope' | 'contextScope'>
): LarkAvatarWakeSessionScope {
  if (cmd.sessionScope === 'chat' || cmd.sessionScope === 'thread' || cmd.sessionScope === 'message') {
    return cmd.sessionScope;
  }
  return cmd.contextScope === 'chat' ? 'chat' : 'thread';
}

/**
 * 将后端返回的唤醒规则水合为前端编辑器可直接展示/编辑的具体值对象（不再有二层继承心智）。
 */
export function normalizeWakeCommandForEditor(
  cmd: LarkAvatarWakeCommand,
  seed: LarkAvatarWakeSeed = {}
): LarkAvatarWakeCommand {
  const seedAgent = seed.agentId?.trim() || 'codex';
  const agentId = cmd.agentId?.trim() || seedAgent;
  const agentChanged = Boolean(cmd.agentId?.trim() && seed.agentId?.trim() && cmd.agentId.trim() !== seed.agentId.trim());
  const model = cmd.model !== undefined
    ? cmd.model.trim()
    : agentChanged
      ? ''
      : (seed.model?.trim() ?? '');
  const reasoningEffort = cmd.reasoningEffort !== undefined
    ? cmd.reasoningEffort.trim()
    : agentChanged
      ? ''
      : (seed.reasoningEffort?.trim() ?? '');
  const workspace = cmd.workspace !== undefined
    ? cmd.workspace.trim()
    : (seed.workspace?.trim() ?? '');
  const contextScope: 'anchor' | 'chat' = cmd.contextScope === 'chat'
    ? 'chat'
    : cmd.contextScope === 'anchor'
      ? 'anchor'
      : cmd.sessionScope === 'chat'
        ? 'chat'
        : seed.contextScope === 'chat'
          ? 'chat'
          : 'anchor';

  return {
    id: cmd.id,
    kind: cmd.kind,
    token: cmd.kind === 'mention' ? '@self' : cmd.token,
    ...(cmd.label?.trim() ? { label: cmd.label.trim() } : {}),
    enabled: cmd.enabled !== false,
    agentId,
    model,
    reasoningEffort,
    workspace,
    agentTimeoutSeconds: cmd.agentTimeoutSeconds !== undefined
      ? Math.min(86_400, Math.max(0, Math.floor(cmd.agentTimeoutSeconds)))
      : (seed.agentTimeoutSeconds ?? DEFAULT_WAKE_TIMEOUT_SECONDS),
    contextMessages: cmd.contextMessages !== undefined
      ? Math.min(50, Math.max(1, Math.floor(cmd.contextMessages)))
      : (seed.contextMessages ?? DEFAULT_WAKE_CONTEXT_MESSAGES),
    contextScope,
    messageRoute: cmd.messageRoute === 'main' || cmd.messageRoute === 'avatar'
      ? cmd.messageRoute
      : (seed.messageRoute === 'main' ? 'main' : 'avatar'),
    ...(cmd.sessionScope !== undefined ? { sessionScope: cmd.sessionScope } : {}),
    replyMode: cmd.replyMode === 'quote' || cmd.replyMode === 'thread' || cmd.replyMode === 'direct'
      ? cmd.replyMode
      : (seed.replyMode ?? 'direct'),
    replyInTopic: typeof cmd.replyInTopic === 'boolean' ? cmd.replyInTopic : (seed.replyInTopic ?? true),
    replyForwardMode: cmd.replyForwardMode !== undefined
      ? normalizeLarkAvatarReplyForwardMode(cmd.replyForwardMode)
      : normalizeLarkAvatarReplyForwardMode(seed.replyForwardMode),
    replySignature: cmd.replySignature !== undefined
      ? cmd.replySignature
      : (seed.replySignature ?? '')
  };
}

/**
 * 为新建唤醒规则生成稳定、合法且唯一的 id（满足后端 `/^[A-Za-z0-9_-]{1,64}$/` 校验）。
 */
export function buildWakeCommandId(
  kind: LarkAvatarWakeCommandKind,
  token: string,
  existingIds: readonly string[]
): string {
  const used = new Set(existingIds);
  if (kind === 'mention') {
    if (!used.has(BUILTIN_WAKE_COMMAND_MENTION_SELF_ID)) return BUILTIN_WAKE_COMMAND_MENTION_SELF_ID;
    let suffix = 2;
    while (used.has(`${BUILTIN_WAKE_COMMAND_MENTION_SELF_ID}-${suffix}`)) suffix += 1;
    return `${BUILTIN_WAKE_COMMAND_MENTION_SELF_ID}-${suffix}`;
  }

  const slug = token
    .trim()
    .replace(/^[^A-Za-z0-9]+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const base = slug ? `prefix-${slug}` : 'prefix-cmd';
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/**
 * 新建一条自洽具体的唤醒规则（支持从默认预设初始化，或完整复制某条现有规则）。
 */
export function createWakeCommandRule(input: {
  kind: LarkAvatarWakeCommandKind;
  token?: string;
  label?: string;
  existingCommands: readonly LarkAvatarWakeCommand[];
  cloneFrom?: LarkAvatarWakeCommand;
  fallbackAgentId?: string;
  fallbackWorkspace?: string;
}): LarkAvatarWakeCommand {
  const token = input.kind === 'mention' ? '@self' : (input.token ?? '/ask').trim();
  const id = buildWakeCommandId(
    input.kind,
    token,
    input.existingCommands.map(item => item.id)
  );
  const label = input.label?.trim().slice(0, MAX_WAKE_LABEL_LENGTH);

  if (input.cloneFrom) {
    const source = normalizeWakeCommandForEditor(input.cloneFrom, {
      agentId: input.fallbackAgentId,
      workspace: input.fallbackWorkspace
    });
    const resolvedScope = resolveWakeCommandSessionScope(source);
    return {
      ...source,
      id,
      kind: input.kind,
      token,
      ...(label ? { label } : {}),
      enabled: true,
      sessionScope: resolvedScope,
      contextScope: resolvedScope === 'chat' ? 'chat' : 'anchor'
    };
  }

  return {
    id,
    kind: input.kind,
    token,
    ...(label ? { label } : {}),
    enabled: true,
    agentId: input.fallbackAgentId?.trim() || 'codex',
    model: '',
    reasoningEffort: '',
    workspace: input.fallbackWorkspace?.trim() ?? '',
    agentTimeoutSeconds: DEFAULT_WAKE_TIMEOUT_SECONDS,
    contextMessages: DEFAULT_WAKE_CONTEXT_MESSAGES,
    contextScope: 'anchor',
    messageRoute: 'avatar',
    sessionScope: 'thread',
    replyMode: 'direct',
    replyInTopic: true,
    replyForwardMode: DEFAULT_LARK_AVATAR_REPLY_FORWARD_MODE,
    replySignature: ''
  };
}

export function validateWakeCommandPrefixToken(
  rawToken: string,
  otherCommands: readonly LarkAvatarWakeCommand[] = [],
  locale: Locale = getCurrentLocale()
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = rawToken.trim();
  if (!trimmed) {
    return { ok: false, error: bi('触发前缀不能为空（例如 /ai、/ask）', 'Trigger prefix cannot be empty (e.g. /ai, /ask)', locale) };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: bi('触发前缀不能包含空格或换行', 'Trigger prefix cannot contain spaces or newlines', locale) };
  }
  if (trimmed.startsWith('@')) {
    return { ok: false, error: bi('前缀规则不能以 @ 开头，@提及请添加「@我」规则', 'Prefix cannot start with @; add an "@Me" rule for mentions', locale) };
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
  const conflict = otherCommands.find(item => item.kind === 'prefix' && item.token.trim() === trimmed);
  if (conflict) {
    return {
      ok: false,
      error: bi(
        `触发前缀「${trimmed}」与已有唤醒规则重复`,
        `Trigger prefix "${trimmed}" conflicts with an existing wake rule`,
        locale
      )
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * 校验完整 wakeCommands[]，返回逐条错误映射与首条阻塞错误（用于 Tab 红点提示与保存条显式禁用原因）。
 */
export function validateWakeCommandsList(
  commands: readonly LarkAvatarWakeCommand[],
  locale: Locale = getCurrentLocale()
): { errorsById: Record<string, string>; firstError?: string } {
  const errorsById: Record<string, string> = {};
  let firstError: string | undefined;
  let mentionCount = 0;

  for (const cmd of commands) {
    if (cmd.kind === 'mention') {
      mentionCount += 1;
      if (mentionCount > 1) {
        const error = bi('最多只能配置一条「@我」唤醒规则', 'At most one "@Me" wake rule is allowed', locale);
        errorsById[cmd.id] = error;
        if (!firstError) firstError = error;
      }
      continue;
    }
    const others = commands.filter(item => item.id !== cmd.id);
    const result = validateWakeCommandPrefixToken(cmd.token, others, locale);
    if (!result.ok) {
      errorsById[cmd.id] = result.error;
      if (!firstError) firstError = result.error;
    }
  }

  return { errorsById, firstError };
}

/** 序列化保存前的唤醒规则清洗（去除多余首尾空白，保留用户完整增删后的列表）。 */
export function prepareWakeCommandsForSave(
  commands: readonly LarkAvatarWakeCommand[]
): LarkAvatarWakeCommand[] {
  return commands.map(cmd => {
    const cleaned = cloneLarkAvatarWakeCommand(cmd);
    const label = cleaned.label?.trim().slice(0, MAX_WAKE_LABEL_LENGTH);
    if (label) cleaned.label = label;
    else delete cleaned.label;

    cleaned.token = cleaned.kind === 'mention' ? '@self' : cleaned.token.trim();
    if (cleaned.agentId !== undefined) cleaned.agentId = cleaned.agentId.trim();
    if (cleaned.model !== undefined) cleaned.model = cleaned.model.trim();
    if (cleaned.reasoningEffort !== undefined) cleaned.reasoningEffort = cleaned.reasoningEffort.trim();
    if (cleaned.workspace !== undefined) cleaned.workspace = cleaned.workspace.trim();
    if (cleaned.replySignature !== undefined) {
      cleaned.replySignature = cleaned.replySignature.trim().slice(0, MAX_WAKE_SIGNATURE_LENGTH);
    }
    return cleaned;
  });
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
): Array<{ value: LarkAvatarWakeSessionScope; label: string; hint: string }> {
  return [
    {
      value: 'chat',
      label: bi('同群共用', 'Per Chat', locale),
      hint: bi('该规则在同一聊天内复用同一个替身会话，不同话题共享上下文', 'Reuses one Avatar session per chat across all threads for this rule', locale)
    },
    {
      value: 'thread',
      label: bi('按话题独立', 'Per Thread', locale),
      hint: bi('该规则按飞书话题独立维护替身会话，互不串线（推荐）', 'Maintains an isolated Avatar session per Lark thread (recommended)', locale)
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
  options: {
    agentName?: string;
    defaultModelName?: string;
    locale?: Locale;
  } = {}
): string {
  const locale = options.locale ?? getCurrentLocale();
  const normalized = normalizeWakeCommandForEditor(cmd);
  const agentText = options.agentName?.trim() || normalized.agentId || 'codex';
  const rawModel = normalized.model || options.defaultModelName?.trim();
  const modelText = rawModel ? formatModelDisplayId(rawModel) : bi('自动模型', 'Auto model', locale);
  const ctxText = bi(`上下文 ${normalized.contextMessages} 条`, `${normalized.contextMessages} ctx`, locale);
  const scope = resolveWakeCommandSessionScope(normalized);
  const routeText = normalized.messageRoute === 'main'
    ? bi('主会话', 'Main', locale)
    : scope === 'message'
      ? bi('独立替身 · 每条新开', 'Avatar · Per msg', locale)
      : scope === 'chat'
        ? bi('独立替身 · 同群共用', 'Avatar · Per chat', locale)
        : bi('独立替身 · 按话题', 'Avatar · Per thread', locale);
  const forwardText = describeLarkAvatarReplyForwardMode(
    normalizeLarkAvatarReplyForwardMode(normalized.replyForwardMode),
    locale
  ).label;
  const replyModeText = normalized.replyMode === 'thread'
    ? bi('开话题回复', 'Thread reply', locale)
    : normalized.replyMode === 'quote'
      ? bi('引用回复', 'Quote reply', locale)
      : bi('直接发送', 'Direct reply', locale);
  return `${agentText} · ${modelText} · ${ctxText} · ${routeText} · ${forwardText} · ${replyModeText}`;
}
