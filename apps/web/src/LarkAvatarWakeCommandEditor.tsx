import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { Button, Switch } from 'antd';
import {
  Bot,
  Check,
  FolderOpen,
  GitBranch,
  LoaderCircle,
  MessageCircle,
  RotateCcw,
  Sparkles,
  Terminal
} from 'lucide-react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { AiFieldHeader, AiTextAssistControl, useAiFlash } from './AiTextAssist';
import { CompactSelect } from './CompactSelect';
import { ModelSelect } from './ModelSelect';
import { SuggestedValueInput } from './SuggestedValueInput';
import { SlidingSegmented } from './ui-controls';
import { agentModelsQueryKey, loadAgentModels, readCachedAgentModels } from './model-cache';
import {
  WAKE_COMMAND_INHERIT_SENTINEL,
  buildLarkAvatarAgentOptions,
  clearWakeCommandOverrides,
  countWakeCommandOverrides,
  describeLarkAvatarReplyForwardMode,
  formatWakeCommandEffectiveSummary,
  getLarkAvatarReplyForwardOptions,
  getLarkAvatarWakeSessionScopeOptions,
  resolveWakeCommandEffectivePreview,
  type LarkAvatarWakeGlobalDefaults
} from './lark-avatar-config-form';
import { withSavedOption } from './lark-config-form';
import {
  api,
  type LarkAvatarReplyForwardMode,
  type LarkAvatarWakeCommand,
  type LarkAvatarWakeSessionScope
} from './api';
import { bi } from './i18n';
import {
  SettingsCard,
  SettingsEmptyOrErrorCard,
  SettingsSectionHeader,
  SettingsStatusPill
} from './settings/SettingsPrimitives';

const inputClass =
  'mt-1.5 h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 text-[16px] text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-zinc-500 sm:h-9 sm:rounded-lg sm:text-[12px]';
const fieldLabelClass = 'text-[12px] font-medium text-zinc-700';

function OverrideBadge({
  overridden,
  onReset,
  locale,
  resetTestId
}: {
  overridden: boolean;
  onReset(): void;
  locale: Locale;
  resetTestId?: string;
}) {
  const L = (zh: string, en: string) => bi(zh, en, locale);
  if (!overridden) {
    return (
      <span className="inline-flex items-center rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-px text-[10px] font-medium text-zinc-500">
        {L('跟随默认', 'Default')}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-flex items-center rounded-full border border-accent/25 bg-accent-soft px-1.5 py-px text-[10px] font-medium text-accent">
        {L('独立覆盖', 'Override')}
      </span>
      <button
        type="button"
        data-testid={resetTestId}
        onClick={onReset}
        className="text-[10.5px] font-medium text-zinc-500 transition-colors hover:text-zinc-900 hover:underline"
      >
        {L('恢复默认', 'Reset')}
      </button>
    </span>
  );
}

export interface LarkAvatarWakeCommandEditorProps {
  command: LarkAvatarWakeCommand;
  onChange(next: LarkAvatarWakeCommand): void;
  defaults: LarkAvatarWakeGlobalDefaults;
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
  defaults,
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

  const effective = useMemo(
    () => resolveWakeCommandEffectivePreview(command, defaults),
    [command, defaults]
  );
  const overrideCount = useMemo(() => countWakeCommandOverrides(command), [command]);

  const models = useQuery({
    queryKey: agentModelsQueryKey(effective.agentId, effective.model || undefined),
    queryFn: () => loadAgentModels(effective.agentId, effective.model || undefined),
    enabled: Boolean(effective.agentId),
    initialData: () => readCachedAgentModels(effective.agentId, effective.model || undefined),
    initialDataUpdatedAt: 0,
    refetchOnMount: 'always',
    staleTime: 5 * 60_000
  });

  const pickWorkspace = useMutation({
    mutationFn: api.selectDirectory,
    onSuccess: result => onChange({ ...command, workspace: result.path })
  });

  const update = (patch: Partial<LarkAvatarWakeCommand>) => {
    const next: LarkAvatarWakeCommand = { ...command, ...patch };
    // 删除值为 undefined 的可选覆盖键，保证序列化和脏状态对比干净一致
    const cleaned = { ...next };
    const overrideKeys = [
      'agentId',
      'model',
      'reasoningEffort',
      'workspace',
      'agentTimeoutSeconds',
      'contextMessages',
      'contextScope',
      'messageRoute',
      'sessionScope',
      'replyMode',
      'replyInTopic',
      'replyForwardMode',
      'replySignature'
    ] as const;
    for (const key of overrideKeys) {
      if (cleaned[key] === undefined) delete cleaned[key];
    }
    onChange(cleaned);
  };

  const globalAgent = agents?.find(item => item.id === defaults.agentId);
  const globalAgentLabel = globalAgent?.name || defaults.agentId || L('默认 Agent', 'Default Agent');
  const effectiveAgent = agents?.find(item => item.id === effective.agentId);

  const agentSelectOptions = useMemo(() => [
    {
      value: WAKE_COMMAND_INHERIT_SENTINEL,
      label: L(`跟随全局默认（${globalAgentLabel}）`, `Follow Default (${globalAgentLabel})`)
    },
    ...buildLarkAvatarAgentOptions(agents, command.agentId ?? '', locale)
  ], [agents, command.agentId, globalAgentLabel, locale]); // eslint-disable-line react-hooks/exhaustive-deps

  const globalEffortLabel = defaults.reasoningEffort
    ? defaults.reasoningEffort
    : models.data?.defaultReasoningEffort
      ? L(`Agent 默认（${models.data.defaultReasoningEffort}）`, `Agent Default (${models.data.defaultReasoningEffort})`)
      : L('Agent 默认', 'Agent Default');

  const reasoningOptions = useMemo(() => {
    const baseOptions = withSavedOption(models.data?.reasoningEfforts ?? [], command.reasoningEffort ?? '', locale)
      .map(opt => ({ value: opt.id, label: opt.name }));
    if (effective.agentChanged) {
      return [
        {
          value: '',
          label: models.data?.defaultReasoningEffort
            ? L(`Agent 默认（${models.data.defaultReasoningEffort}）`, `Agent Default (${models.data.defaultReasoningEffort})`)
            : L('Agent 默认强度', 'Agent Default Effort')
        },
        ...baseOptions
      ];
    }
    return [
      {
        value: WAKE_COMMAND_INHERIT_SENTINEL,
        label: L(`跟随全局默认（${globalEffortLabel}）`, `Follow Default (${globalEffortLabel})`)
      },
      {
        value: '',
        label: models.data?.defaultReasoningEffort
          ? L(`Agent 默认（${models.data.defaultReasoningEffort}）`, `Agent Default (${models.data.defaultReasoningEffort})`)
          : L('Agent 默认强度', 'Agent Default Effort')
      },
      ...baseOptions
    ];
  }, [models.data?.reasoningEfforts, models.data?.defaultReasoningEffort, command.reasoningEffort, effective.agentChanged, globalEffortLabel, locale]); // eslint-disable-line react-hooks/exhaustive-deps

  const modelDefaultLabel = effective.agentChanged
    ? models.data?.defaultModel
      ? L(`Agent 默认（${models.data.defaultModel}）`, `Agent Default (${models.data.defaultModel})`)
      : L('Agent 默认模型', 'Agent Default Model')
    : defaults.model
      ? L(`跟随全局默认（${defaults.model}）`, `Follow Default (${defaults.model})`)
      : models.data?.defaultModel
        ? L(`跟随全局默认（Agent 默认：${models.data.defaultModel}）`, `Follow Default (Agent: ${models.data.defaultModel})`)
        : L('跟随全局默认（Agent 默认）', 'Follow Default (Agent Default)');

  const replyForwardOptions = useMemo(() => getLarkAvatarReplyForwardOptions(locale), [locale]);
  const globalReplyForwardMeta = useMemo(
    () => describeLarkAvatarReplyForwardMode(defaults.replyForwardMode, locale),
    [defaults.replyForwardMode, locale]
  );
  const sessionScopeOptions = useMemo(() => getLarkAvatarWakeSessionScopeOptions(locale), [locale]);
  const activeSessionScopeValue: 'inherit' | LarkAvatarWakeSessionScope = command.sessionScope ?? 'inherit';
  const activeSessionScopeMeta = sessionScopeOptions.find(opt => opt.value === activeSessionScopeValue) ?? sessionScopeOptions[0]!;

  const signatureMode: 'inherit' | 'custom' | 'none' =
    command.replySignature === undefined
      ? 'inherit'
      : command.replySignature === ''
        ? 'none'
        : 'custom';

  const effectiveSummary = useMemo(
    () => formatWakeCommandEffectiveSummary(command, defaults, {
      agentName: effectiveAgent?.name,
      defaultModelName: models.data?.defaultModel,
      locale
    }),
    [command, defaults, effectiveAgent?.name, models.data?.defaultModel, locale]
  );

  const isMention = command.kind === 'mention';
  const globalRouteLabel = defaults.messageRoute === 'main' ? L('主会话', 'Main') : L('独立替身', 'Avatar');
  const globalContextScopeLabel = defaults.contextScope === 'chat' ? L('整会话共享', 'Whole Chat') : L('按话题隔离', 'Per Thread');
  const globalReplyInTopicLabel = defaults.replyInTopic ? L('话题内', 'In Thread') : L('主会话', 'Main Chat');
  const globalReplyModeLabel = defaults.replyMode === 'thread'
    ? L('开话题回复', 'Thread')
    : defaults.replyMode === 'quote'
      ? L('引用回复', 'Quote')
      : L('直接发送', 'Direct');

  return (
    <div className="space-y-4" data-testid={`wake-command-editor-${command.id}`}>
      {/* 卡片 #1：指令身份、启用开关与当前生效总览 */}
      <SettingsCard data-testid="wake-command-header-card">
        <SettingsSectionHeader
          icon={isMention ? Sparkles : Terminal}
          title={
            isMention
              ? L('@我（提及自己）唤醒配置', '@Me (Mention Self) Wake Profile')
              : L(`前缀指令「${command.token.trim() || '/ai'}」唤醒配置`, `Prefix "${command.token.trim() || '/ai'}" Wake Profile`)
          }
          description={
            isMention
              ? L(
                  '本人发送以 @自己 开头的消息时触发（若同时匹配前缀指令，按最长前缀优先于 @我）。留空项自动跟随「通用 / 默认」。',
                  'Triggered when you send a message starting with @yourself (prefix commands take precedence over @Me). Unset fields inherit General / Defaults.'
                )
              : L(
                  '本人发送以该前缀开头的消息时触发（支持设置独立模型、上下文与路由；未覆盖项自动跟随「通用 / 默认」）。',
                  'Triggered when you send a message starting with this prefix. Unset fields automatically inherit General / Defaults.'
                )
          }
          badge={
            <div className="flex flex-wrap items-center gap-1.5">
              <SettingsStatusPill tone={command.enabled ? 'ok' : 'neutral'} dot size="xs">
                {command.enabled ? L('已启用', 'Enabled') : L('已停用', 'Disabled')}
              </SettingsStatusPill>
              <SettingsStatusPill tone={overrideCount > 0 ? 'accent' : 'neutral'} size="xs">
                {overrideCount > 0
                  ? L(`已独立覆盖 ${overrideCount} 项`, `${overrideCount} override(s)`)
                  : L('全部跟随默认', 'All Default')}
              </SettingsStatusPill>
            </div>
          }
          actions={
            <div className="flex items-center gap-2">
              {overrideCount > 0 && (
                <Button
                  size="small"
                  data-testid="wake-command-reset-all-btn"
                  icon={<RotateCcw size={12}/>}
                  onClick={() => onChange(clearWakeCommandOverrides(command))}
                >
                  {L('全部恢复默认', 'Reset All')}
                </Button>
              )}
              <span className="text-[11.5px] text-zinc-500">{L('启用', 'Enable')}</span>
              <Switch
                size="small"
                data-testid="wake-command-enabled-switch"
                aria-label={isMention ? L('启用 @我 唤醒指令', 'Enable @Me wake command') : L('启用前缀唤醒指令', 'Enable prefix wake command')}
                checked={command.enabled}
                onChange={enabled => update({ enabled })}
              />
            </div>
          }
        />

        {!command.enabled && (
          <div className="mb-3 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3.5 py-2 text-[11.5px] leading-5 text-amber-900">
            {isMention
              ? L('当前已停用「@我」唤醒；群聊或私聊中 @自己 不会再触发分身（已有覆盖项会继续保留）。', '"@Me" wake trigger is paused; mentioning yourself will not trigger the Avatar (saved overrides are preserved).')
              : L(`当前已停用「${command.token.trim() || '/ai'}」唤醒；发送该前缀不会再触发分身（已有覆盖项会继续保留）。`, `Prefix "${command.token.trim() || '/ai'}" is paused; messages with this prefix will not trigger the Avatar (overrides are preserved).`)}
          </div>
        )}

        {/* 当前指令实际生效摘要条 */}
        <div
          data-testid="wake-command-effective-summary"
          className="rounded-xl border border-zinc-200/80 bg-zinc-50/75 px-3.5 py-2.5 text-[11.5px] leading-5 text-zinc-700"
        >
          <span className="font-semibold text-zinc-900">{L('当前生效：', 'Effective: ')}</span>
          <span className="break-words">{effectiveSummary}</span>
        </div>

        {/* 触发入口标识：前缀可编辑，@我只读展示 */}
        {!isMention ? (
          <div className="mt-3" data-settings-field="avatar-trigger-prefix">
            <label className="flex flex-col">
              <span className={fieldLabelClass}>{L('触发前缀（仅本人消息触发）', 'Trigger Prefix (Your Messages Only)')}</span>
              <input
                data-testid="wake-command-token-input"
                aria-invalid={Boolean(tokenError)}
                className={`${inputClass} font-mono`}
                value={command.token}
                maxLength={32}
                placeholder="/ai"
                onChange={event => update({ token: event.target.value })}
              />
              {tokenError ? (
                <p className="mt-1.5 text-[11px] leading-4 text-red-600">{tokenError}</p>
              ) : (
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">
                  {L('修改后同步作为默认主前缀生效，不能包含空格或以 @ 开头。', 'Synced as the primary trigger prefix; cannot contain spaces or start with @.')}
                </p>
              )}
            </label>
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200/80 bg-white px-3.5 py-2.5">
            <div className="min-w-0">
              <p className="text-[12px] font-medium text-zinc-800">{L('触发方式：飞书原生 @自己', 'Trigger: Native Lark @self Mention')}</p>
              <p className="mt-0.5 text-[11px] leading-4 text-zinc-500">
                {L('仅在飞书协议确认提及当前登录本人账号时触发，不会误响应 @其他人。', 'Only fires when Lark confirms your own account is mentioned — never triggers on @others.')}
              </p>
            </div>
            <span className="inline-flex shrink-0 items-center rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 font-mono text-[11.5px] font-medium text-zinc-700">
              @self
            </span>
          </div>
        )}
      </SettingsCard>

      {/* 卡片 #2：执行大脑与运行参数（Agent / 模型 / 推理强度 / 工作目录 / 超时） */}
      <SettingsCard data-testid="wake-command-brain-card">
        <SettingsSectionHeader
          icon={Bot}
          title={L('执行大脑与运行环境', 'Execution Brain & Runtime')}
          description={L(
            '为该指令指定独立的 Agent、模型、推理强度、工作目录或单轮超时；留空项自动继承「通用 / 默认」。',
            'Override Agent, model, reasoning effort, workspace, or turn timeout for this command; unset items inherit General / Defaults.'
          )}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          {/* Agent */}
          <div className="flex flex-col">
            <div className="flex items-center justify-between gap-2">
              <span className={fieldLabelClass}>Agent</span>
              <OverrideBadge
                overridden={command.agentId !== undefined}
                onReset={() => update({ agentId: undefined, model: undefined, reasoningEffort: undefined })}
                locale={locale}
                resetTestId="wake-command-reset-agent"
              />
            </div>
            <CompactSelect
              options={agentSelectOptions}
              value={command.agentId ?? WAKE_COMMAND_INHERIT_SENTINEL}
              placeholder={L('选择 Agent', 'Select Agent')}
              disabledText={L('没有可用 Agent', 'No available Agents')}
              popupWidth={380}
              onChange={value => {
                if (value === WAKE_COMMAND_INHERIT_SENTINEL) {
                  update({ agentId: undefined, model: undefined, reasoningEffort: undefined });
                } else {
                  update({ agentId: value, model: undefined, reasoningEffort: undefined });
                }
              }}
            />
          </div>

          {/* Model */}
          <div className="flex flex-col">
            <div className="flex items-center justify-between gap-2">
              <span className={fieldLabelClass}>{L('模型', 'Model')}</span>
              <OverrideBadge
                overridden={command.model !== undefined}
                onReset={() => update({ model: undefined })}
                locale={locale}
                resetTestId="wake-command-reset-model"
              />
            </div>
            <ModelSelect
              key={`${command.id}:${effective.agentId}`}
              models={models.data?.models ?? []}
              defaultModel={models.data?.defaultModel}
              defaultLabel={modelDefaultLabel}
              value={command.model ?? ''}
              onChange={value => {
                const trimmed = value.trim();
                update({ model: trimmed ? trimmed : undefined });
              }}
              popupWidth={380}
              locale={locale}
              testIdPrefix={`wake-command-model-${command.id}`}
            />
            {effective.agentChanged && command.model === undefined && defaults.model && (
              <p className="mt-1 text-[10.5px] leading-4 text-zinc-400">
                {L('已切换独立 Agent，默认使用该 Agent 的默认模型（不沿用全局其他 Agent 的模型）。', 'Using a different Agent — defaults to this Agent’s default model instead of the global model.')}
              </p>
            )}
          </div>

          {/* Reasoning Effort */}
          <div className="flex flex-col">
            <div className="flex items-center justify-between gap-2">
              <span className={fieldLabelClass}>{L('推理强度', 'Reasoning Effort')}</span>
              <OverrideBadge
                overridden={command.reasoningEffort !== undefined}
                onReset={() => update({ reasoningEffort: undefined })}
                locale={locale}
                resetTestId="wake-command-reset-effort"
              />
            </div>
            <CompactSelect
              options={reasoningOptions}
              value={
                command.reasoningEffort !== undefined
                  ? command.reasoningEffort
                  : effective.agentChanged
                    ? ''
                    : WAKE_COMMAND_INHERIT_SENTINEL
              }
              placeholder={L('选择推理强度', 'Select reasoning effort')}
              disabledText={L('当前 Agent 未提供推理强度', 'No reasoning options available')}
              disabled={!models.data?.reasoningEfforts.length}
              popupWidth={300}
              onChange={value => {
                if (value === WAKE_COMMAND_INHERIT_SENTINEL) {
                  update({ reasoningEffort: undefined });
                } else {
                  update({ reasoningEffort: value });
                }
              }}
            />
          </div>

          {/* Turn Timeout */}
          <label className="flex flex-col">
            <div className="flex items-center justify-between gap-2">
              <span className={fieldLabelClass}>{L('单轮超时（秒）', 'Turn Timeout (sec)')}</span>
              <OverrideBadge
                overridden={command.agentTimeoutSeconds !== undefined}
                onReset={() => update({ agentTimeoutSeconds: undefined })}
                locale={locale}
                resetTestId="wake-command-reset-timeout"
              />
            </div>
            <input
              data-testid={`wake-command-timeout-input-${command.id}`}
              className={`${inputClass} tabular-nums`}
              type="number"
              min={0}
              max={86400}
              value={command.agentTimeoutSeconds === undefined ? '' : command.agentTimeoutSeconds}
              placeholder={L(`跟随默认（${defaults.agentTimeoutSeconds}）`, `Follow Default (${defaults.agentTimeoutSeconds})`)}
              onChange={event => {
                const raw = event.target.value.trim();
                if (raw === '') {
                  update({ agentTimeoutSeconds: undefined });
                } else {
                  const num = Number(raw);
                  if (Number.isFinite(num)) {
                    update({ agentTimeoutSeconds: Math.min(86_400, Math.max(0, Math.floor(num))) });
                  }
                }
              }}
            />
            <p className="mt-1 text-[10.5px] leading-4 text-zinc-400">
              {L('留空跟随全局默认；填 0 表示不限制超时。', 'Leave blank to inherit global default; 0 = unlimited.')}
            </p>
          </label>
        </div>

        {/* Workspace */}
        <div className="mt-4 flex flex-col">
          <div className="flex items-center justify-between gap-2">
            <span className={fieldLabelClass}>{L('工作目录', 'Workspace')}</span>
            <OverrideBadge
              overridden={command.workspace !== undefined}
              onReset={() => update({ workspace: undefined })}
              locale={locale}
              resetTestId="wake-command-reset-workspace"
            />
          </div>
          <div className="mt-1.5 flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <SuggestedValueInput
                size="compact"
                wrapperClassName=""
                value={command.workspace ?? ''}
                onChange={value => update({ workspace: value.trim() ? value : undefined })}
                label={L('工作目录', 'Workspace')}
                placeholder={
                  defaults.workspace
                    ? L(`跟随全局默认（${defaults.workspace}）`, `Follow Default (${defaults.workspace})`)
                    : L('留空跟随全局默认工作目录', 'Leave blank to inherit global workspace')
                }
                suggestion={effectiveAgent?.cwd || capabilities?.workingDirectory}
                suggestionLabel={L('使用 Agent 默认工作目录', 'Use Agent default workspace')}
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
        </div>
      </SettingsCard>

      {/* 卡片 #3：上下文条数、会话路由与隔离粒度 */}
      <SettingsCard data-testid="wake-command-routing-card">
        <SettingsSectionHeader
          icon={GitBranch}
          title={L('上下文与会话路由', 'Context & Session Routing')}
          description={L(
            '独立控制该指令注入的聊天上下文条数、进入主会话还是独立替身会话，以及不同指令之间的上下文隔离粒度。',
            'Control context message count, target session routing, and session isolation granularity for this command.'
          )}
        />
        <div className="space-y-3">
          {/* Context Messages */}
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-medium text-zinc-900">
                {L('每轮注入上下文条数（1–50）', 'Context Messages per Turn (1–50)')}
              </span>
              <OverrideBadge
                overridden={command.contextMessages !== undefined}
                onReset={() => update({ contextMessages: undefined })}
                locale={locale}
                resetTestId="wake-command-reset-context-messages"
              />
            </div>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                data-testid={`wake-command-context-messages-${command.id}`}
                className="h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 text-[16px] tabular-nums text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-zinc-500 sm:h-9 sm:w-44 sm:rounded-lg sm:text-[12px]"
                type="number"
                min={1}
                max={50}
                value={command.contextMessages === undefined ? '' : command.contextMessages}
                placeholder={L(`跟随默认（${defaults.contextMessages} 条）`, `Default (${defaults.contextMessages})`)}
                onChange={event => {
                  const raw = event.target.value.trim();
                  if (raw === '') {
                    update({ contextMessages: undefined });
                  } else {
                    const num = Number(raw);
                    if (Number.isFinite(num)) {
                      update({ contextMessages: Math.min(50, Math.max(1, Math.floor(num))) });
                    }
                  }
                }}
              />
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => update({ contextMessages: undefined })}
                  className={`inline-flex h-9 items-center rounded-lg px-2.5 text-[11.5px] font-medium transition-colors sm:h-7 sm:text-[11px] ${
                    command.contextMessages === undefined
                      ? 'bg-zinc-900 text-white'
                      : 'bg-zinc-50 text-zinc-600 ring-1 ring-zinc-200 hover:bg-zinc-100 hover:text-zinc-900'
                  }`}
                >
                  {L(`默认 (${defaults.contextMessages})`, `Default (${defaults.contextMessages})`)}
                </button>
                {[3, 5, 10, 20, 30].map(preset => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => update({ contextMessages: preset })}
                    className={`inline-flex h-9 items-center rounded-lg px-2.5 text-[11.5px] font-medium tabular-nums transition-colors sm:h-7 sm:text-[11px] ${
                      command.contextMessages === preset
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
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[13px] font-medium text-zinc-900">{L('消息路由（进哪聊）', 'Message Route (Target Session)')}</p>
                  <OverrideBadge
                    overridden={command.messageRoute !== undefined}
                    onReset={() => update({ messageRoute: undefined })}
                    locale={locale}
                    resetTestId="wake-command-reset-route"
                  />
                </div>
                <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                  {L(`全局默认：${globalRouteLabel}。可让重活指令汇入主会话、轻问答留独立替身会话。`, `Global default: ${globalRouteLabel}. Route heavy tasks to Main or keep lightweight Q&A in Avatar sessions.`)}
                </p>
              </div>
              <div className="w-full shrink-0 sm:w-[270px]">
                <SlidingSegmented<'inherit' | 'avatar' | 'main'>
                  ariaLabel={L('指令消息路由', 'Command message route')}
                  size="md"
                  className="h-9 w-full"
                  itemClassName="px-2"
                  value={command.messageRoute ?? 'inherit'}
                  onChange={value => update({ messageRoute: value === 'inherit' ? undefined : value })}
                  options={[
                    { value: 'inherit', label: L('跟随默认', 'Default') },
                    { value: 'avatar', label: L('独立替身', 'Avatar') },
                    { value: 'main', label: L('主会话', 'Main') }
                  ]}
                />
              </div>
            </div>
            {effective.messageRoute === 'main' && !hasMainSession && (
              <div className="mt-2.5" data-testid={`wake-command-missing-main-${command.id}`}>
                <SettingsEmptyOrErrorCard
                  kind="warning"
                  compact
                  title={L('尚未认领主会话', 'No main session adopted yet')}
                  description={L(
                    `当前指令将汇入主会话（${companionName || '主会话'}），但尚未指定主会话；请先认领一个主会话，或改用「独立替身」。`,
                    'This command routes to Main Session, which is not adopted yet. Adopt one now or switch to Avatar.'
                  )}
                  actionLabel={L('去认领主会话', 'Adopt Main Session')}
                  onAction={onAdoptMain}
                />
              </div>
            )}
          </div>

          {/* Session Scope (when effective messageRoute === 'avatar') */}
          {effective.messageRoute === 'avatar' && (
            <div className="rounded-xl border border-zinc-200 px-3.5 py-3" data-testid={`wake-command-session-scope-${command.id}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[13px] font-medium text-zinc-900">
                  {L('独立替身会话隔离粒度', 'Avatar Session Isolation Scope')}
                </p>
                <OverrideBadge
                  overridden={command.sessionScope !== undefined}
                  onReset={() => update({ sessionScope: undefined })}
                  locale={locale}
                  resetTestId="wake-command-reset-session-scope"
                />
              </div>
              <div
                role="radiogroup"
                aria-label={L('独立替身会话隔离粒度', 'Avatar session isolation scope')}
                className="mt-2.5 grid grid-cols-2 gap-1.5 sm:grid-cols-4"
              >
                {sessionScopeOptions.map(opt => {
                  const active = activeSessionScopeValue === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-testid={`wake-session-scope-${command.id}-${opt.value}`}
                      onClick={() => update({ sessionScope: opt.value === 'inherit' ? undefined : opt.value })}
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

              {/* 当 sessionScope 为跟随默认时，允许独立覆盖 contextScope */}
              {command.sessionScope === undefined && (
                <div className="mt-3 flex flex-col gap-2 border-t border-zinc-100 pt-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[12px] font-medium text-zinc-800">{L('记忆范围（跟随默认模式）', 'Memory Scope (Default Mode)')}</span>
                      <OverrideBadge
                        overridden={command.contextScope !== undefined}
                        onReset={() => update({ contextScope: undefined })}
                        locale={locale}
                        resetTestId="wake-command-reset-context-scope"
                      />
                    </div>
                    <p className="mt-0.5 text-[10.5px] leading-4 text-zinc-400">
                      {L(`全局默认：${globalContextScopeLabel}。`, `Global default: ${globalContextScopeLabel}.`)}
                    </p>
                  </div>
                  <div className="w-full shrink-0 sm:w-[270px]">
                    <SlidingSegmented<'inherit' | 'anchor' | 'chat'>
                      ariaLabel={L('指令记忆范围', 'Command memory scope')}
                      size="sm"
                      className="w-full"
                      itemClassName="px-2"
                      value={command.contextScope ?? 'inherit'}
                      onChange={value => update({ contextScope: value === 'inherit' ? undefined : value })}
                      options={[
                        { value: 'inherit', label: L('跟随默认', 'Default') },
                        { value: 'anchor', label: L('按话题', 'Per Thread') },
                        { value: 'chat', label: L('整会话', 'Whole Chat') }
                      ]}
                    />
                  </div>
                </div>
              )}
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
            '独立控制该指令的回复转发策略、话题内/主会话回复位置及末尾署名。',
            'Override reply forwarding strategy, thread/main-chat placement, and reply signature for this command.'
          )}
        />
        <div className="space-y-3">
          {/* Reply Forward Mode */}
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[13px] font-medium text-zinc-900">{L('飞书回复转发策略', 'Reply Forwarding Strategy')}</p>
              <OverrideBadge
                overridden={command.replyForwardMode !== undefined}
                onReset={() => update({ replyForwardMode: undefined })}
                locale={locale}
                resetTestId="wake-command-reset-forward-mode"
              />
            </div>
            <div
              role="radiogroup"
              aria-label={L('指令回复转发策略', 'Command reply forwarding strategy')}
              className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2"
            >
              {/* Inherit Card */}
              <button
                type="button"
                role="radio"
                aria-checked={command.replyForwardMode === undefined}
                data-testid={`wake-reply-forward-${command.id}-inherit`}
                onClick={() => update({ replyForwardMode: undefined })}
                className={`flex flex-col justify-between rounded-xl border px-3 py-2.5 text-left transition-colors ${
                  command.replyForwardMode === undefined
                    ? 'border-zinc-900 bg-zinc-50/90 shadow-[0_1px_2px_rgba(24,24,27,.06)] ring-1 ring-zinc-900/10'
                    : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50/50'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className={`text-[12px] font-semibold leading-5 ${command.replyForwardMode === undefined ? 'text-zinc-900' : 'text-zinc-700'}`}>
                    {L('跟随全局默认', 'Follow Global Default')}
                  </span>
                  <span className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border transition-colors ${command.replyForwardMode === undefined ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 text-transparent'}`}>
                    <Check size={10}/>
                  </span>
                </div>
                <p className="mt-1 text-[11px] leading-4 text-zinc-500">
                  {L(`当前默认：${globalReplyForwardMeta.label}`, `Current default: ${globalReplyForwardMeta.label}`)}
                </p>
              </button>

              {replyForwardOptions.map(option => {
                const active = command.replyForwardMode === option.value;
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
                      <span className={`text-[12px] font-semibold leading-5 ${active ? 'text-zinc-900' : 'text-zinc-700'}`}>
                        {option.label}
                      </span>
                      <span className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border transition-colors ${active ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 text-transparent'}`}>
                        <Check size={10}/>
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] leading-4 text-zinc-500">{option.cardSummary}</p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Reply In Topic */}
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[13px] font-medium text-zinc-900">{L('话题内的消息', 'Messages Inside a Thread')}</p>
                  <OverrideBadge
                    overridden={command.replyInTopic !== undefined}
                    onReset={() => update({ replyInTopic: undefined })}
                    locale={locale}
                    resetTestId="wake-command-reset-reply-in-topic"
                  />
                </div>
                <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                  {L(`全局默认：${globalReplyInTopicLabel}。`, `Global default: ${globalReplyInTopicLabel}.`)}
                </p>
              </div>
              <div className="w-full shrink-0 sm:w-[270px]">
                <SlidingSegmented<'inherit' | 'in' | 'out'>
                  ariaLabel={L('指令话题内回复位置', 'Command thread reply target')}
                  size="md"
                  className="h-9 w-full"
                  itemClassName="px-2"
                  value={command.replyInTopic === undefined ? 'inherit' : command.replyInTopic ? 'in' : 'out'}
                  onChange={value => update({ replyInTopic: value === 'inherit' ? undefined : value === 'in' })}
                  options={[
                    { value: 'inherit', label: L('跟随默认', 'Default') },
                    { value: 'in', label: L('话题内', 'In Thread') },
                    { value: 'out', label: L('主会话', 'Main Chat') }
                  ]}
                />
              </div>
            </div>
          </div>

          {/* Reply Mode (Main Chat) */}
          <div className="rounded-xl border border-zinc-200 px-3.5 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[13px] font-medium text-zinc-900">{L('主会话的消息回复方式', 'Main Chat Reply Style')}</p>
                  <OverrideBadge
                    overridden={command.replyMode !== undefined}
                    onReset={() => update({ replyMode: undefined })}
                    locale={locale}
                    resetTestId="wake-command-reset-reply-mode"
                  />
                </div>
                <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                  {L(`全局默认：${globalReplyModeLabel}。例如让 @我 在群里自动开话题回复、不打断主对话流。`, `Global default: ${globalReplyModeLabel}. For example, let @Me start a thread to keep group chats tidy.`)}
                </p>
              </div>
            </div>
            <div
              role="radiogroup"
              aria-label={L('指令主会话回复方式', 'Command main chat reply mode')}
              className="mt-2.5 grid grid-cols-2 gap-1.5 sm:grid-cols-4"
            >
              {([
                ['inherit', L('跟随默认', 'Default')],
                ['direct', L('直接发送', 'Direct')],
                ['quote', L('引用回复', 'Quote')],
                ['thread', L('开话题回复', 'Thread')]
              ] as const).map(([val, label]) => {
                const active = (command.replyMode ?? 'inherit') === val;
                return (
                  <button
                    key={val}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={`wake-reply-mode-${command.id}-${val}`}
                    onClick={() => update({ replyMode: val === 'inherit' ? undefined : val })}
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
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[13px] font-medium text-zinc-900">{L('回复署名', 'Reply Signature')}</p>
                  <OverrideBadge
                    overridden={command.replySignature !== undefined}
                    onReset={() => update({ replySignature: undefined })}
                    locale={locale}
                    resetTestId="wake-command-reset-signature"
                  />
                </div>
                <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
                  {signatureMode === 'inherit'
                    ? defaults.replySignature.trim()
                      ? L(`当前跟随全局署名：「${defaults.replySignature.trim()}」`, `Inheriting global signature: "${defaults.replySignature.trim()}"`)
                      : L('当前跟随全局默认（不加署名）。', 'Inheriting global default (no signature).')
                    : signatureMode === 'none'
                      ? L('该指令回复时不附加任何署名（即使全局默认配置了署名）。', 'Omits signature for this command even if a global signature is set.')
                      : L('仅附在该指令自动发出的回复末尾。', 'Appended only to automated replies triggered by this command.')}
                </p>
              </div>
              <div className="w-full shrink-0 sm:w-[270px]">
                <SlidingSegmented<'inherit' | 'custom' | 'none'>
                  ariaLabel={L('指令回复署名模式', 'Command reply signature mode')}
                  size="md"
                  className="h-9 w-full"
                  itemClassName="px-2"
                  value={signatureMode}
                  onChange={mode => {
                    if (mode === 'inherit') update({ replySignature: undefined });
                    else if (mode === 'none') update({ replySignature: '' });
                    else update({ replySignature: command.replySignature || defaults.replySignature || L('—— 🤖 AI 分身', '— 🤖 AI Avatar') });
                  }}
                  options={[
                    { value: 'inherit', label: L('跟随默认', 'Default') },
                    { value: 'custom', label: L('自定义', 'Custom') },
                    { value: 'none', label: L('不加署名', 'None') }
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
                      value={command.replySignature ?? ''}
                      onChange={value => update({ replySignature: value })}
                      onFlash={signatureFlash.triggerFlash}
                      context={() => ({
                        field: L('飞书分身唤醒指令回复署名', 'Lark Avatar wake command signature'),
                        purpose: L('附在飞书分身该唤醒指令回复末尾的简短得体署名，单行不超过 36 字', 'Short signature appended to replies for this wake command'),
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
                  value={command.replySignature ?? ''}
                  maxLength={100}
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
