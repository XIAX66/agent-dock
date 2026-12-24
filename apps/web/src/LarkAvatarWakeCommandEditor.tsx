import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Button, Switch } from 'antd';
import {
  Bot,
  Check,
  FolderOpen,
  GitBranch,
  LoaderCircle,
  MessageCircle,
  Sparkles,
  Terminal,
  Trash2
} from 'lucide-react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { AiFieldHeader, AiTextAssistControl, useAiFlash } from './AiTextAssist';
import { CompactSelect } from './CompactSelect';
import { ModelSelect, buildConcreteReasoningEffortState } from './ModelSelect';
import { SuggestedValueInput } from './SuggestedValueInput';
import { SlidingSegmented } from './ui-controls';
import { agentModelsQueryKey, loadAgentModels, readCachedAgentModels } from './model-cache';
import {
  DEFAULT_WAKE_CONTEXT_MESSAGES,
  DEFAULT_WAKE_TIMEOUT_SECONDS,
  MAX_WAKE_LABEL_LENGTH,
  MAX_WAKE_PREFIX_LENGTH,
  MAX_WAKE_SIGNATURE_LENGTH,
  buildLarkAvatarAgentOptions,
  formatWakeCommandEffectiveSummary,
  formatWakeCommandTabLabel,
  getLarkAvatarReplyForwardOptions,
  getLarkAvatarWakeSessionScopeOptions,
  normalizeLarkAvatarReplyForwardMode,
  normalizeWakeCommandForEditor,
  resolveWakeCommandSessionScope
} from './lark-avatar-config-form';
import {
  api,
  type LarkAvatarReplyForwardMode,
  type LarkAvatarWakeCommand,
  type LarkAvatarWakeSessionScope
} from './api';
import { bi } from './i18n';
import {
  InlineFieldError,
  RequiredMark,
  SettingsCard,
  SettingsEmptyOrErrorCard,
  SettingsSectionHeader,
  SettingsStatusPill
} from './settings/SettingsPrimitives';

const inputClass =
  'mt-1.5 h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 text-[16px] text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-zinc-500 sm:h-9 sm:rounded-lg sm:text-[12px]';
const fieldLabelClass = 'text-[12px] font-medium text-zinc-700';

export interface LarkAvatarWakeCommandEditorProps {
  command: LarkAvatarWakeCommand;
  onChange(next: LarkAvatarWakeCommand): void;
  onDelete?(): void;
  isLastRule?: boolean;
  agents?: Array<{ id: string; name: string; cwd?: string }>;
  capabilities?: { directoryPicker?: boolean; workingDirectory?: string };
  hasMainSession: boolean;
  companionName?: string;
  accountName?: string;
  onAdoptMain(): void;
  tokenError?: string;
  locale: Locale;
}

export function LarkAvatarWakeCommandEditor({
  command,
  onChange,
  onDelete,
  isLastRule = false,
  agents,
  capabilities,
  hasMainSession,
  companionName,
  accountName,
  onAdoptMain,
  tokenError,
  locale
}: LarkAvatarWakeCommandEditorProps) {
  const L = (zh: string, en: string) => bi(zh, en, locale);
  const signatureFlash = useAiFlash();
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  // 切换规则 Tab 时自动关闭未确认的删除二次确认条
  useEffect(() => {
    setConfirmDeleteOpen(false);
  }, [command.id]);

  const fallbackAgentId = agents?.[0]?.id || 'codex';
  const normalized = useMemo(
    () => normalizeWakeCommandForEditor(command, {
      agentId: fallbackAgentId,
      workspace: ''
    }),
    [command, fallbackAgentId]
  );

  const effectiveAgentId = normalized.agentId || fallbackAgentId;
  const effectiveAgent = agents?.find(item => item.id === effectiveAgentId);
  const suggestedWorkspace = effectiveAgent?.cwd || capabilities?.workingDirectory || '';

  const models = useQuery({
    queryKey: agentModelsQueryKey(effectiveAgentId, normalized.model || undefined),
    queryFn: () => loadAgentModels(effectiveAgentId, normalized.model || undefined),
    enabled: Boolean(effectiveAgentId),
    initialData: () => readCachedAgentModels(effectiveAgentId, normalized.model || undefined),
    initialDataUpdatedAt: 0,
    refetchOnMount: 'always',
    staleTime: 5 * 60_000
  });

  const pickWorkspace = useMutation({
    mutationFn: api.selectDirectory,
    onSuccess: result => update({ workspace: result.path })
  });

  const update = (patch: Partial<LarkAvatarWakeCommand>) => {
    const next: LarkAvatarWakeCommand = { ...normalized, ...patch };
    if (!next.label?.trim()) delete next.label;
    onChange(next);
  };

  const agentSelectOptions = useMemo(
    () => buildLarkAvatarAgentOptions(agents, effectiveAgentId, locale),
    [agents, effectiveAgentId, locale]
  );

  const reasoningState = useMemo(
    () => buildConcreteReasoningEffortState({
      efforts: models.data?.reasoningEfforts ?? [],
      defaultEffort: models.data?.defaultReasoningEffort,
      value: normalized.reasoningEffort ?? '',
      locale
    }),
    [models.data?.reasoningEfforts, models.data?.defaultReasoningEffort, normalized.reasoningEffort, locale]
  );

  const replyForwardOptions = useMemo(() => getLarkAvatarReplyForwardOptions(locale), [locale]);
  const sessionScopeOptions = useMemo(() => getLarkAvatarWakeSessionScopeOptions(locale), [locale]);
  const activeSessionScope: LarkAvatarWakeSessionScope = resolveWakeCommandSessionScope(normalized);
  const activeSessionScopeMeta = sessionScopeOptions.find(opt => opt.value === activeSessionScope) ?? sessionScopeOptions[1]!;

  const activeReplyForwardMode = normalizeLarkAvatarReplyForwardMode(normalized.replyForwardMode);
  const activeReplyMode = normalized.replyMode ?? 'direct';
  const activeReplyInTopic = normalized.replyInTopic ?? true;
  const activeContextMessages = normalized.contextMessages ?? DEFAULT_WAKE_CONTEXT_MESSAGES;
  const activeTimeoutSeconds = normalized.agentTimeoutSeconds ?? DEFAULT_WAKE_TIMEOUT_SECONDS;
  const activeMessageRoute = normalized.messageRoute ?? 'avatar';

  const signatureMode: 'none' | 'custom' = (normalized.replySignature ?? '').trim() ? 'custom' : 'none';

  const effectiveSummary = useMemo(
    () => formatWakeCommandEffectiveSummary(normalized, {
      agentName: effectiveAgent?.name,
      defaultModelName: models.data?.defaultModel,
      locale
    }),
    [normalized, effectiveAgent?.name, models.data?.defaultModel, locale]
  );

  const isMention = command.kind === 'mention';
  const displayName = formatWakeCommandTabLabel(normalized, locale);

  return (
    <div className="space-y-4" data-testid={`wake-command-editor-${command.id}`}>
      {/* 卡片 #1：规则身份、启用开关、删除确认与当前生效总览 */}
      <SettingsCard data-testid="wake-command-header-card">
        <SettingsSectionHeader
          icon={isMention ? Sparkles : Terminal}
          title={
            isMention
              ? L(`规则「${displayName}」（@我 提及触发）`, `Rule "${displayName}" (@Me Mention)`)
              : L(`规则「${displayName}」`, `Rule "${displayName}"`)
          }
          description={
            isMention
              ? L(
                  '本人发送以 @自己 开头的消息时触发（若同时匹配前缀规则，按最长前缀优先于 @我）。以下均为本规则独立生效的完整配置。',
                  'Triggered when you send a message starting with @yourself (longest prefix takes precedence over @Me). All settings below apply directly to this rule.'
                )
              : L(
                  '本人发送以该前缀开头的消息时触发。以下均为本规则独立生效的完整配置，互不继承、所见即所得。',
                  'Triggered when you send a message starting with this prefix. All settings below are self-contained for this rule.'
                )
          }
          badge={
            <SettingsStatusPill tone={normalized.enabled ? 'ok' : 'neutral'} dot size="xs">
              {normalized.enabled ? L('已启用', 'Enabled') : L('已停用', 'Disabled')}
            </SettingsStatusPill>
          }
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-[11.5px] text-zinc-500">{L('启用', 'Enable')}</span>
                <Switch
                  className="shrink-0"
                  size="small"
                  data-testid="wake-command-enabled-switch"
                  aria-label={isMention ? L('启用 @我 唤醒规则', 'Enable @Me wake rule') : L('启用前缀唤醒规则', 'Enable prefix wake rule')}
                  checked={normalized.enabled}
                  onChange={enabled => update({ enabled })}
                />
              </div>
              {onDelete && !confirmDeleteOpen && (
                <Button
                  size="small"
                  danger
                  data-testid="wake-command-delete-btn"
                  icon={<Trash2 size={12}/>}
                  onClick={() => setConfirmDeleteOpen(true)}
                >
                  {L('删除规则', 'Delete')}
                </Button>
              )}
            </div>
          }
        />

        {onDelete && confirmDeleteOpen && (
          <div
            role="alert"
            data-testid="wake-command-delete-confirm-bar"
            className="mb-3 flex flex-col gap-2 rounded-xl border border-red-200 bg-red-50/75 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0 text-[11.5px] leading-5 text-red-800">
              <p className="font-medium">
                {L(`确认删除唤醒规则「${displayName}」？`, `Delete wake rule "${displayName}"?`)}
              </p>
              <p className="text-[11px] text-red-700/90">
                {isLastRule
                  ? L('这是最后一条唤醒规则，删除并保存后将暂停所有飞书消息触发（可随时重新添加）。', 'This is the last wake rule. Saving after deletion pauses all message triggers until you add a new rule.')
                  : L('删除并保存后该规则不会自动复活；若需恢复可随时重新新增。', 'Deleted rules will not be auto-restored after saving; you can recreate them anytime.')}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                size="small"
                type="primary"
                danger
                data-testid="wake-command-delete-confirm-btn"
                onClick={() => {
                  setConfirmDeleteOpen(false);
                  onDelete();
                }}
              >
                {L('确认删除', 'Confirm Delete')}
              </Button>
              <Button
                size="small"
                data-testid="wake-command-delete-cancel-btn"
                onClick={() => setConfirmDeleteOpen(false)}
              >
                {L('取消', 'Cancel')}
              </Button>
            </div>
          </div>
        )}

        {!normalized.enabled && (
          <div className="mb-3 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3.5 py-2 text-[11.5px] leading-5 text-amber-900">
            {isMention
              ? L('当前已停用「@我」唤醒；群聊或私聊中 @自己 不会再触发分身（已有配置会继续保留）。', '"@Me" wake trigger is paused; mentioning yourself will not trigger the Avatar (settings are preserved).')
              : L(`当前已停用「${normalized.token.trim() || '/ai'}」唤醒；发送该前缀不会再触发分身（已有配置会继续保留）。`, `Prefix "${normalized.token.trim() || '/ai'}" is paused; messages with this prefix will not trigger the Avatar (settings are preserved).`)}
          </div>
        )}

        {/* 当前规则实际生效摘要条 */}
        <div
          data-testid="wake-command-effective-summary"
          className="rounded-xl border border-zinc-200/80 bg-zinc-50/75 px-3.5 py-2.5 text-[11.5px] leading-5 text-zinc-700"
        >
          <span className="font-semibold text-zinc-900">{L('当前生效：', 'Effective: ')}</span>
          <span className="break-words">{effectiveSummary}</span>
        </div>

        {/* 触发入口标识与可选展示名称 */}
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {!isMention ? (
            <div data-settings-field="avatar-trigger-prefix" data-validation-field="avatar-trigger-prefix">
              <label className="flex flex-col">
                <span className={fieldLabelClass}>
                  {L('触发前缀（仅本人消息触发）', 'Trigger Prefix (Your Messages Only)')}
                  <RequiredMark />
                </span>
                <input
                  data-testid="wake-command-token-input"
                  aria-required="true"
                  aria-invalid={Boolean(tokenError)}
                  className={`${inputClass} font-mono ${tokenError ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : ''}`}
                  value={normalized.token}
                  maxLength={MAX_WAKE_PREFIX_LENGTH}
                  placeholder="/ai"
                  onChange={event => update({ token: event.target.value })}
                />
                {tokenError ? (
                  <InlineFieldError message={tokenError} testId="wake-command-token-error"/>
                ) : (
                  <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">
                    {L('例如 /ai、/ask、/code；不能包含空格、不能以 @ 开头，且不能与其他规则重复。', 'e.g. /ai, /ask, /code; no spaces, cannot start with @, must be unique.')}
                  </p>
                )}
              </label>
            </div>
          ) : (
            <div className="flex flex-col justify-center rounded-xl border border-zinc-200/80 bg-white px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[12px] font-medium text-zinc-800">{L('触发方式：飞书原生 @自己', 'Trigger: Native Lark @self')}</p>
                <span className="inline-flex shrink-0 items-center rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[11px] font-medium text-zinc-700">
                  @self
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-4 text-zinc-500">
                {L('仅在飞书协议确认提及本人账号时触发，不误响应 @其他人。', 'Fires only when Lark confirms your own account is mentioned.')}
              </p>
            </div>
          )}

          <label className="flex flex-col">
            <span className={fieldLabelClass}>{L('规则名称（可选）', 'Rule Name (Optional)')}</span>
            <input
              data-testid="wake-command-label-input"
              className={inputClass}
              value={normalized.label ?? ''}
              maxLength={MAX_WAKE_LABEL_LENGTH}
              placeholder={isMention ? L('留空显示为「@我」', 'Leave blank for "@Me"') : L(`留空显示为「${normalized.token.trim() || '/ai'}」`, `Leave blank for "${normalized.token.trim() || '/ai'}"`)}
              onChange={event => update({ label: event.target.value })}
            />
            <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">
              {L('用于 Tab 栏展示（如「快捷问答」「代码评审」），不影响实际触发词。', 'Shown on the tab label (e.g. "Quick Q&A"); does not change the trigger token.')}
            </p>
          </label>
        </div>
      </SettingsCard>

      {/* 卡片 #2：执行大脑与运行参数（Agent / 模型 / 推理强度 / 单轮超时 / 工作目录） */}
      <SettingsCard fieldId="avatar-agent-model" data-testid="wake-command-brain-card">
        <SettingsSectionHeader
          icon={Bot}
          title={L('执行大脑与运行环境', 'Execution Brain & Runtime')}
          description={L(
            '直接设置本规则使用的 Agent、模型、推理强度、单轮超时与工作目录。',
            'Configure the concrete Agent, model, reasoning effort, turn timeout, and workspace for this rule.'
          )}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          {/* Agent */}
          <div className="flex flex-col">
            <span className={fieldLabelClass}>Agent</span>
            <CompactSelect
              options={agentSelectOptions}
              value={effectiveAgentId}
              placeholder={L('选择 Agent', 'Select Agent')}
              disabledText={L('没有可用 Agent', 'No available Agents')}
              popupWidth={380}
              onChange={value => {
                update({ agentId: value, model: '', reasoningEffort: '' });
              }}
            />
          </div>

          {/* Model */}
          <div className="flex flex-col">
            <span className={fieldLabelClass}>{L('模型', 'Model')}</span>
            <ModelSelect
              key={`${command.id}:${effectiveAgentId}`}
              models={models.data?.models ?? []}
              defaultModel={models.data?.defaultModel}
              value={normalized.model ?? ''}
              onChange={value => update({ model: value.trim() })}
              popupWidth={380}
              showMeta
              locale={locale}
              testIdPrefix={`wake-command-model-${command.id}`}
            />
          </div>

          {/* Reasoning Effort */}
          <div className="flex flex-col">
            <span className={fieldLabelClass}>{L('推理强度', 'Reasoning Effort')}</span>
            <CompactSelect
              options={reasoningState.options}
              value={reasoningState.displayValue}
              placeholder={L('选择推理强度', 'Select reasoning effort')}
              disabledText={L('当前 Agent 未提供推理强度', 'No reasoning options available')}
              disabled={reasoningState.options.length === 0}
              popupWidth={300}
              onChange={value => update({ reasoningEffort: value })}
            />
          </div>

          {/* Turn Timeout */}
          <label className="flex flex-col">
            <span className={fieldLabelClass}>{L('单轮超时（秒）', 'Turn Timeout (sec)')}</span>
            <input
              data-testid={`wake-command-timeout-input-${command.id}`}
              className={`${inputClass} tabular-nums`}
              type="number"
              min={0}
              max={86400}
              value={activeTimeoutSeconds}
              onChange={event => {
                const raw = event.target.value.trim();
                if (raw === '') {
                  update({ agentTimeoutSeconds: 0 });
                } else {
                  const num = Number(raw);
                  if (Number.isFinite(num)) {
                    update({ agentTimeoutSeconds: Math.min(86_400, Math.max(0, Math.floor(num))) });
                  }
                }
              }}
            />
            <p className="mt-1 text-[10.5px] leading-4 text-zinc-400">
              {L('0 表示不限制超时；超时后自动结束本轮。', '0 = unlimited; cancels the turn after timeout.')}
            </p>
          </label>
        </div>

        {/* Workspace */}
        <div className="mt-4 flex flex-col">
          <span className={fieldLabelClass}>{L('工作目录', 'Workspace')}</span>
          <div className="mt-1.5 flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <SuggestedValueInput
                size="compact"
                wrapperClassName=""
                value={normalized.workspace ?? ''}
                onChange={value => update({ workspace: value })}
                label={L('工作目录', 'Workspace')}
                placeholder={suggestedWorkspace || L('输入工作目录绝对路径', 'Enter absolute workspace directory')}
                suggestion={suggestedWorkspace || undefined}
                suggestionLabel={L('填入默认工作目录', 'Fill default workspace')}
              />
            </div>
            <button
              type="button"
              disabled={!capabilities?.directoryPicker || pickWorkspace.isPending}
              onClick={() => pickWorkspace.mutate()}
              className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-3 text-[12.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:rounded-lg sm:text-[12px]"
            >
              {pickWorkspace.isPending ? <LoaderCircle size={12} className="animate-spin"/> : <FolderOpen size={13}/>}
              {L('选择', 'Browse')}
            </button>
          </div>
          {models.isFetching && (
            <p className="mt-2 text-[11px] leading-4 text-zinc-400">{L('正在读取 Agent 可用模型与推理档位…', 'Loading Agent models and reasoning efforts…')}</p>
          )}
          {!models.isFetching && models.data?.warning && (
            <p className="mt-2 text-[11px] leading-4 text-amber-700">{models.data.warning}</p>
          )}
        </div>
      </SettingsCard>

      {/* 卡片 #3：上下文条数、会话路由与隔离粒度 */}
      <SettingsCard data-testid="wake-command-routing-card">
        <SettingsSectionHeader
          icon={GitBranch}
          title={L('上下文与会话路由', 'Context & Session Routing')}
          description={L(
            '控制本规则带入的聊天上下文条数、进入独立替身还是主会话，以及会话上下文的复用隔离粒度。',
            'Control context message count, target session routing, and Avatar session isolation scope for this rule.'
          )}
        />
        <div className="space-y-3">
          {/* Context Messages */}
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
            <span className="text-[13px] font-medium text-zinc-900">
              {L('每轮注入上下文条数（1–50）', 'Context Messages per Turn (1–50)')}
            </span>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                data-testid={`wake-command-context-messages-${command.id}`}
                className="h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 text-[16px] tabular-nums text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-zinc-500 sm:h-9 sm:w-40 sm:rounded-lg sm:text-[12px]"
                type="number"
                min={1}
                max={50}
                value={activeContextMessages}
                onChange={event => {
                  const num = Number(event.target.value);
                  if (Number.isFinite(num) && num >= 1) {
                    update({ contextMessages: Math.min(50, Math.max(1, Math.floor(num))) });
                  }
                }}
              />
              <div className="flex flex-wrap gap-1.5">
                {[3, 5, 10, 20, 30].map(preset => (
                  <button
                    key={preset}
                    type="button"
                    data-testid={`wake-context-preset-${command.id}-${preset}`}
                    onClick={() => update({ contextMessages: preset })}
                    className={`inline-flex h-9 items-center rounded-lg px-2.5 text-[11.5px] font-medium tabular-nums transition-colors sm:h-7 sm:text-[11px] ${
                      activeContextMessages === preset
                        ? 'bg-zinc-900 text-white'
                        : 'bg-white text-zinc-600 ring-1 ring-zinc-200 hover:bg-zinc-100 hover:text-zinc-900'
                    }`}
                  >
                    {L(`${preset} 条`, `${preset}`)}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Message Route */}
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="message-route">
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-zinc-900">{L('消息路由（进哪聊）', 'Message Route (Target Session)')}</p>
                <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                  {L('独立替身：按聊天/话题维护独立会话；主会话：直接汇入主会话上下文，忙时自动排队。', 'Avatar: dedicated per-chat/thread session; Main: route into your Main Session and queue when busy.')}
                </p>
              </div>
              <div className="w-full shrink-0 sm:w-[220px]">
                <SlidingSegmented<'avatar' | 'main'>
                  ariaLabel={L('规则消息路由', 'Rule message route')}
                  size="md"
                  className="w-full sm:h-9"
                  itemClassName="px-2.5"
                  value={activeMessageRoute}
                  onChange={value => update({ messageRoute: value })}
                  options={[
                    { value: 'avatar', label: L('独立替身', 'Avatar') },
                    { value: 'main', label: L('主会话', 'Main') }
                  ]}
                />
              </div>
            </div>
            {activeMessageRoute === 'main' && !hasMainSession && (
              <div className="mt-2.5" data-testid={`wake-command-missing-main-${command.id}`}>
                <SettingsEmptyOrErrorCard
                  kind="warning"
                  compact
                  title={L('尚未认领主会话', 'No main session adopted yet')}
                  description={L(
                    `当前规则将汇入主会话（${companionName || '主会话'}），但尚未指定主会话；请先认领一个主会话，或切回「独立替身」。`,
                    'This rule routes to Main Session, which is not adopted yet. Adopt one now or switch to Avatar.'
                  )}
                  actionLabel={L('去认领主会话', 'Adopt Main Session')}
                  onAction={onAdoptMain}
                />
              </div>
            )}
          </div>

          {/* Session Scope (when messageRoute === 'avatar') */}
          {activeMessageRoute === 'avatar' && (
            <div
              className="rounded-xl border border-zinc-200 px-3.5 py-3"
              data-settings-field="avatar-context-scope"
              data-testid={`wake-command-session-scope-${command.id}`}
            >
              <p className="text-[13px] font-medium text-zinc-900">
                {L('独立替身会话隔离粒度', 'Avatar Session Isolation Scope')}
              </p>
              <div
                role="radiogroup"
                aria-label={L('独立替身会话隔离粒度', 'Avatar session isolation scope')}
                className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-3"
              >
                {sessionScopeOptions.map(opt => {
                  const active = activeSessionScope === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-testid={`wake-session-scope-${command.id}-${opt.value}`}
                      onClick={() => update({
                        sessionScope: opt.value,
                        contextScope: opt.value === 'chat' ? 'chat' : 'anchor'
                      })}
                      className={`flex min-h-[38px] items-center justify-center rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition-colors sm:min-h-0 sm:h-8 sm:text-[11.5px] ${
                        active
                          ? 'border-zinc-900 bg-zinc-900 text-white'
                          : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              <p className="mt-2 text-[11px] leading-4 text-zinc-500">{activeSessionScopeMeta.hint}</p>
            </div>
          )}
        </div>
      </SettingsCard>

      {/* 卡片 #4：飞书回复策略、位置与署名 */}
      <SettingsCard data-testid="wake-command-reply-card">
        <SettingsSectionHeader
          icon={MessageCircle}
          title={L('飞书回复方式与署名', 'Lark Reply Delivery & Signature')}
          description={L(
            '直接设置本规则的回复转发策略、话题内/主会话回复位置及末尾署名。',
            'Configure reply forwarding strategy, thread/main-chat placement, and reply signature for this rule.'
          )}
        />
        <div className="space-y-3">
          {/* Reply Forward Mode */}
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-settings-field="reply-forward-mode">
            <p className="text-[13px] font-medium text-zinc-900">{L('飞书回复转发策略', 'Reply Forwarding Strategy')}</p>
            <div
              role="radiogroup"
              aria-label={L('规则回复转发策略', 'Rule reply forwarding strategy')}
              className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3"
            >
              {replyForwardOptions.map(option => {
                const active = activeReplyForwardMode === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={`wake-reply-forward-${command.id}-${option.value}`}
                    onClick={() => update({ replyForwardMode: option.value as LarkAvatarReplyForwardMode })}
                    className={`flex flex-col justify-between rounded-xl border px-3 py-2.5 text-left transition-colors ${
                      active
                        ? 'border-zinc-900 bg-zinc-50/90 shadow-[0_1px_2px_rgba(24,24,27,.06)] ring-1 ring-zinc-900/10'
                        : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50/50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className={`text-[12px] font-semibold leading-5 ${active ? 'text-zinc-900' : 'text-zinc-700'}`}>
                          {option.label}
                        </span>
                        {option.badge && (
                          <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none ${option.value === 'none' ? 'bg-emerald-50 text-emerald-700' : 'bg-zinc-100 text-zinc-500'}`}>
                            {option.badge}
                          </span>
                        )}
                      </span>
                      <span className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border transition-colors ${active ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 text-transparent'}`}>
                        <Check size={10}/>
                      </span>
                    </div>
                    <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">{option.cardSummary}</p>
                  </button>
                );
              })}
            </div>
          </div>

          {activeReplyForwardMode === 'none' && (
            <p className="rounded-xl border border-amber-200/70 bg-amber-50/60 px-3.5 py-2 text-[11px] leading-5 text-amber-800">
              {L('当前已选择「不在飞书回复」，下方回复位置与署名设置会继续保留，仅在重新开启飞书回复后生效。', 'Lark replies are off; placement and signature settings remain saved for later.')}
            </p>
          )}

          {/* Reply In Topic */}
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-zinc-900">{L('话题内的消息', 'Messages Inside a Thread')}</p>
                <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                  {L('选择在原话题内回复，或发到外面的主会话。', 'Reply inside the thread or post to the main chat.')}
                </p>
              </div>
              <div className="w-full shrink-0 sm:w-[220px]">
                <SlidingSegmented<'in' | 'out'>
                  ariaLabel={L('规则话题内回复位置', 'Rule thread reply target')}
                  size="md"
                  className="w-full sm:h-9"
                  itemClassName="px-2.5"
                  value={activeReplyInTopic ? 'in' : 'out'}
                  onChange={value => update({ replyInTopic: value === 'in' })}
                  options={[
                    { value: 'in', label: L('话题内', 'In Thread') },
                    { value: 'out', label: L('主会话', 'Main Chat') }
                  ]}
                />
              </div>
            </div>
          </div>

          {/* Reply Mode (Main Chat) */}
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
            <div>
              <p className="text-[13px] font-medium text-zinc-900">{L('主会话的消息回复方式', 'Main Chat Reply Style')}</p>
              <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                {L('单聊和普通群都支持直接发送、引用回复或开话题回复（例如让 @我 在群里自动开话题、不打断主对话流）。', 'Send directly, quote-reply, or start a thread to keep group chats tidy.')}
              </p>
            </div>
            <div
              role="radiogroup"
              aria-label={L('规则主会话回复方式', 'Rule main chat reply mode')}
              className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-3"
            >
              {([
                ['direct', L('直接发送', 'Direct')],
                ['quote', L('引用回复', 'Quote')],
                ['thread', L('开话题回复', 'Thread')]
              ] as const).map(([val, label]) => {
                const active = activeReplyMode === val;
                return (
                  <button
                    key={val}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={`wake-reply-mode-${command.id}-${val}`}
                    onClick={() => update({ replyMode: val })}
                    className={`flex min-h-[38px] items-center justify-center rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition-colors sm:min-h-0 sm:h-8 sm:text-[11.5px] ${
                      active
                        ? 'border-zinc-900 bg-zinc-900 text-white'
                        : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Reply Signature */}
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-zinc-900">{L('回复署名', 'Reply Signature')}</p>
                <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                  {signatureMode === 'none'
                    ? L('该规则自动回复时不附加任何署名。', 'No signature is appended to automated replies from this rule.')
                    : L('仅附在该规则自动发出的回复末尾；手动发送消息不加。', 'Appended only to automated replies triggered by this rule.')}
                </p>
              </div>
              <div className="w-full shrink-0 sm:w-[220px]">
                <SlidingSegmented<'none' | 'custom'>
                  ariaLabel={L('规则回复署名模式', 'Rule reply signature mode')}
                  size="md"
                  className="w-full sm:h-9"
                  itemClassName="px-2.5"
                  value={signatureMode}
                  onChange={mode => {
                    if (mode === 'none') update({ replySignature: '' });
                    else update({ replySignature: normalized.replySignature?.trim() || L('—— 🤖 AI 分身', '— 🤖 AI Avatar') });
                  }}
                  options={[
                    { value: 'none', label: L('不加署名', 'No Signature') },
                    { value: 'custom', label: L('自定义署名', 'Custom') }
                  ]}
                />
              </div>
            </div>
            {signatureMode === 'custom' && (
              <div className="mt-3 border-t border-zinc-100 pt-3">
                <AiFieldHeader
                  label={<span className="text-[12px] font-medium text-zinc-700">{L('自定义署名文本', 'Custom Signature Text')}</span>}
                  htmlFor={`wake-command-signature-${command.id}`}
                  assist={
                    <AiTextAssistControl
                      mode="description_polish"
                      variant="pill"
                      size="xs"
                      popoverSide="top"
                      popoverAlign="end"
                      value={normalized.replySignature ?? ''}
                      onChange={value => update({ replySignature: value })}
                      onFlash={signatureFlash.triggerFlash}
                      context={() => ({
                        field: L('飞书分身唤醒规则回复署名', 'Lark Avatar wake rule signature'),
                        purpose: L('附在飞书分身该唤醒规则回复末尾的简短得体署名，单行不超过 36 字', 'Short signature appended to replies for this wake rule'),
                        maxChars: 36,
                        ...(accountName ? { extra: L(`飞书账号：${accountName}`, `Lark Account: ${accountName}`) } : {})
                      })}
                      testId={`wake-command-signature-ai-${command.id}`}
                    />
                  }
                />
                <input
                  id={`wake-command-signature-${command.id}`}
                  data-testid={`wake-command-signature-input-${command.id}`}
                  className={`${inputClass} ${signatureFlash.flashClass}`}
                  value={normalized.replySignature ?? ''}
                  maxLength={MAX_WAKE_SIGNATURE_LENGTH}
                  onChange={event => update({ replySignature: event.target.value })}
                  placeholder={L('例如：—— ⚡ 快捷问答', 'e.g., — ⚡ Quick Reply')}
                />
              </div>
            )}
          </div>
        </div>
      </SettingsCard>
    </div>
  );
}
