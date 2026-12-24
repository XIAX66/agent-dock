import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BellOff,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  EyeOff,
  FileSearch,
  Info,
  LoaderCircle,
  MessageSquareReply,
  Power,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Wand2
} from 'lucide-react';
import {
  api,
  type LarkBotChatItem,
  type LarkBotConfig,
  type WatchDraftResponse,
  type WatchReplyPolicy,
  type WatchRuleSpec,
  type WatchRuleTestResult,
  type WatchRuleWithStats,
  type WatchWizardTemplateId,
  type WatchWizardTemplateMeta
} from './api';
import { CustomSelect } from './CustomSelect';
import { useBi } from './i18n';
import { focusInvalidField } from './settings/form-validation';
import { InlineFieldError, RequiredMark, SettingsStatusPill } from './settings/SettingsPrimitives';
import { LarkWatchTestPanel } from './LarkWatchTestPanel';
import {
  computeWatchDraftDryRunFingerprint,
  FALLBACK_WATCH_TEMPLATES,
  formatContextWindowBadge,
  summarizeWatchCondition
} from './lark-watch-utils';

export interface LarkWatchWizardProps {
  bots: readonly LarkBotConfig[];
  llmConfigured: boolean;
  templates?: readonly WatchWizardTemplateMeta[];
  onOpenLarkSettings(): void;
  onOpenLlmSettings?(): void;
  onOpenAdvancedEdit(spec: WatchRuleSpec, savedRuleId?: string): void;
  onSavedRule(rule: WatchRuleWithStats): void;
  onOpenHits?(ruleId: string): void;
  /** 允许组件测试直接预置初始步骤/草稿/试跑状态 */
  initialStep?: 1 | 2 | 3;
  initialDraft?: WatchRuleSpec;
  initialTestResult?: WatchRuleTestResult | null;
}

type WizardStep = 1 | 2 | 3;

export function LarkWatchWizard({
  bots,
  llmConfigured,
  templates: templatesProp,
  onOpenLarkSettings,
  onOpenLlmSettings,
  onOpenAdvancedEdit,
  onSavedRule,
  onOpenHits,
  initialStep = 1,
  initialDraft,
  initialTestResult = null
}: LarkWatchWizardProps) {
  const L = useBi();
  const templates = templatesProp?.length ? templatesProp : FALLBACK_WATCH_TEMPLATES;

  const [step, setStep] = useState<WizardStep>(initialStep);
  const [botId, setBotId] = useState<string>(initialDraft?.botId || bots[0]?.appId || '');
  const [chatId, setChatId] = useState<string>(initialDraft?.chatId || '');
  const [chatName, setChatName] = useState<string>(initialDraft?.chatName || '');
  const [manualChatInput, setManualChatInput] = useState<boolean>(bots.length === 0);

  const [selectedTemplateId, setSelectedTemplateId] = useState<WatchWizardTemplateId | undefined>(
    (initialDraft?.presetId as WatchWizardTemplateId | undefined) ?? 'tech_help_duty'
  );
  const [description, setDescription] = useState<string>(initialDraft?.description ?? '');
  const [draftResponse, setDraftResponse] = useState<WatchDraftResponse | null>(null);
  const [draftSpec, setDraftSpec] = useState<WatchRuleSpec | null>(initialDraft ?? null);
  const [draftError, setDraftError] = useState<string | null>(null);

  const [testResult, setTestResult] = useState<WatchRuleTestResult | null>(initialTestResult);
  const [verifiedFingerprint, setVerifiedFingerprint] = useState<string | null>(
    initialDraft && initialTestResult ? computeWatchDraftDryRunFingerprint(initialDraft) : null
  );

  const [savedRule, setSavedRule] = useState<WatchRuleWithStats | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [step1Error, setStep1Error] = useState<{ field: 'bot' | 'chat'; message: string } | null>(null);

  // 自动选择第一个可用机器人
  useEffect(() => {
    if (!botId && bots[0]?.appId) {
      setBotId(bots[0].appId);
    }
  }, [botId, bots]);

  const selectedBot = useMemo(() => bots.find(b => b.appId === botId), [bots, botId]);
  const enabledBotsCount = useMemo(() => bots.filter(b => b.listening).length, [bots]);

  const chatsQuery = useQuery({
    queryKey: ['lark-watch-bot-chats', botId],
    queryFn: () => api.larkBotChats(botId, { all: true }),
    enabled: Boolean(botId && selectedBot),
    refetchOnWindowFocus: false
  });
  const chats: LarkBotChatItem[] = chatsQuery.data?.items ?? [];

  const currentFingerprint = useMemo(
    () => (draftSpec ? computeWatchDraftDryRunFingerprint(draftSpec) : null),
    [draftSpec]
  );
  const dryRunVerified = Boolean(currentFingerprint && verifiedFingerprint && currentFingerprint === verifiedFingerprint);

  const effectiveBotId = botId.trim() || 'cli_sandbox_preview';
  const effectiveChatId = chatId.trim();
  const canProceedStep1 = Boolean(effectiveBotId && effectiveChatId.startsWith('oc_'));

  const generateDraftMutation = useMutation({
    mutationFn: (opts: { templateOnly?: boolean; templateId?: WatchWizardTemplateId } = {}) =>
      api.generateLarkWatchDraft({
        botId: effectiveBotId,
        chatId: effectiveChatId,
        ...(chatName.trim() ? { chatName: chatName.trim() } : {}),
        ...(opts.templateId ?? selectedTemplateId ? { templateId: opts.templateId ?? selectedTemplateId } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(opts.templateOnly ? { templateOnly: true } : {})
      }),
    onSuccess: data => {
      setDraftError(null);
      setDraftResponse(data);
      setDraftSpec(data.spec);
      // 每次重新生成草稿后清空已验证试跑指纹，确保重新试跑后再启用
      setTestResult(null);
      setVerifiedFingerprint(null);
      setSavedRule(null);
    },
    onError: error => {
      setDraftError(error instanceof Error ? error.message : String(error));
    }
  });

  const saveRuleMutation = useMutation({
    mutationFn: (payload: { spec: WatchRuleSpec; enabled: boolean }) =>
      api.createLarkWatchRule({ ...payload.spec, enabled: payload.enabled, source: 'wizard' }),
    onSuccess: data => {
      setSaveError(null);
      setSavedRule(data.rule);
      onSavedRule(data.rule);
    },
    onError: error => {
      setSaveError(error instanceof Error ? error.message : String(error));
    }
  });

  const toggleSavedEnabledMutation = useMutation({
    mutationFn: (nextEnabled: boolean) => {
      if (!savedRule) throw new Error('Rule not saved');
      return api.setLarkWatchRuleEnabled(savedRule.id, nextEnabled);
    },
    onSuccess: data => {
      setSavedRule(data.rule);
      onSavedRule(data.rule);
    }
  });

  const handleSelectChat = (selectedId: string) => {
    setChatId(selectedId);
    const hit = chats.find(item => item.chatId === selectedId);
    setChatName(hit?.name || selectedId);
  };

  const handleUseSandboxDemoTarget = () => {
    if (!botId) setBotId('cli_sandbox_demo');
    setChatId('oc_demo_watch_group');
    setChatName(L('值守体验示例群', 'Watch Demo Group'));
    setManualChatInput(true);
  };

  const handleUpdateReply = (reply: WatchReplyPolicy) => {
    if (!draftSpec) return;
    setDraftSpec({ ...draftSpec, reply });
  };

  const handleTestCompleted = (result: WatchRuleTestResult) => {
    setTestResult(result);
    if (draftSpec) {
      setVerifiedFingerprint(computeWatchDraftDryRunFingerprint(draftSpec));
    }
  };

  const stepMeta: Array<{ num: WizardStep; title: string }> = [
    { num: 1, title: L('选机器人与群', 'Select Scope') },
    { num: 2, title: L('说需求生成草稿', 'Draft Rule') },
    { num: 3, title: L('试跑并启用', 'Test & Enable') }
  ];

  const replyOptions: Array<{
    value: WatchReplyPolicy;
    title: string;
    badge?: string;
    desc: string;
    icon: typeof MessageSquareReply;
  }> = [
    {
      value: 'thread',
      title: L('话题内答复', 'Reply in Thread'),
      badge: L('推荐', 'Recommended'),
      desc: L('在触发消息的话题内展开答复，不刷屏大群主消息流。', 'Replies inside the message thread to keep the main chat clean.'),
      icon: MessageSquareReply
    },
    {
      value: 'quiet',
      title: L('安静文本 / 摘要', 'Quiet Summary'),
      desc: L('以克制精简文本同步摘要，可按需只发给值班负责人。', 'Sends a concise summary text, optionally to a specific owner.'),
      icon: BellOff
    },
    {
      value: 'none',
      title: L('只记录不回复', 'Record Only'),
      desc: L('纯感知建档，命中仅写入账本不发任何群消息。', 'Silent observation: logs hits without posting to the group.'),
      icon: EyeOff
    }
  ];

  return (
    <div data-testid="lark-watch-wizard" data-settings-field="lark-watch-wizard" className="mx-auto max-w-3xl space-y-4">
      {/* 极简步骤条 */}
      <nav aria-label={L('智能值守向导步骤', 'Smart Watch Wizard Steps')} className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/60 px-3 py-2.5">
        {stepMeta.map((item, idx) => {
          const active = step === item.num;
          const completed = step > item.num || (item.num === 3 && Boolean(savedRule));
          const clickable = item.num === 1 || (item.num === 2 && canProceedStep1) || (item.num === 3 && Boolean(draftSpec));
          return (
            <div key={item.num} className="flex items-center gap-2">
              <button
                type="button"
                disabled={!clickable}
                onClick={() => clickable && setStep(item.num)}
                data-testid={`lark-watch-step-${item.num}`}
                className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors sm:min-h-0 ${
                  active
                    ? 'bg-zinc-900 text-white'
                    : completed
                      ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100/80'
                      : 'text-zinc-500 hover:text-zinc-800 disabled:cursor-not-allowed disabled:opacity-45'
                }`}
              >
                <span className={`grid h-4 w-4 shrink-0 place-items-center rounded-full text-[10px] font-semibold ${
                  active ? 'bg-white/20 text-white' : completed ? 'bg-emerald-600 text-white' : 'bg-zinc-200 text-zinc-600'
                }`}>
                  {completed && !active ? <Check size={10}/> : item.num}
                </span>
                <span className="whitespace-nowrap">{item.title}</span>
              </button>
              {idx < stepMeta.length - 1 && (
                <span aria-hidden="true" className="hidden text-zinc-300 sm:inline">/</span>
              )}
            </div>
          );
        })}
      </nav>

      {/* ==================== Step 1: 选机器人与群 ==================== */}
      {step === 1 && (
        <section data-testid="lark-watch-step1-panel" className="space-y-4 rounded-xl border border-zinc-200/80 bg-white p-4">
          <div>
            <h3 className="text-[14px] font-semibold text-zinc-900">
              {L('第 1 步：选择值守机器人与目标飞书群', 'Step 1: Choose Bot & Target Group')}
            </h3>
            <p className="mt-0.5 text-[12px] text-zinc-500">
              {L(
                '向导先按单机器人 + 单群粒度创建保守值守规则，复用该机器人的凭证、默认 Agent 与安全门禁。',
                'Scoped to a single bot and group, reusing its credentials, default Agent, and security gates.'
              )}
            </p>
          </div>

          {bots.length === 0 && (
            <div className="rounded-xl border border-amber-200/90 bg-amber-50/55 p-3.5 text-[12px] text-amber-900">
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-start gap-2">
                  <Bot size={16} className="mt-0.5 shrink-0 text-amber-700"/>
                  <div className="min-w-0">
                    <p className="font-medium">
                      {L('当前尚未配置飞书机器人', 'No Lark Bot Configured Yet')}
                    </p>
                    <p className="mt-0.5 text-[11.5px] text-amber-800/90">
                      {L(
                        '你可以先前往添加机器人，或先点击右侧体验示例群草稿与双上限试跑效果。',
                        'Add a Lark bot first, or load a demo target to preview rule drafting and dual-cap dry-run right now.'
                      )}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleUseSandboxDemoTarget}
                    data-testid="lark-watch-use-demo-target"
                    className="inline-flex min-h-[40px] items-center gap-1 rounded-lg border border-amber-300 bg-white px-3 text-[12px] font-medium text-amber-900 hover:bg-amber-50 sm:min-h-0 sm:h-8"
                  >
                    <Sparkles size={12}/>
                    {L('填入示例群体验', 'Use Demo Group')}
                  </button>
                  <button
                    type="button"
                    onClick={onOpenLarkSettings}
                    className="inline-flex min-h-[40px] items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white hover:opacity-90 sm:min-h-0 sm:h-8"
                  >
                    {L('去配置机器人', 'Configure Bot')}
                  </button>
                </div>
              </div>
            </div>
          )}

          {enabledBotsCount >= 2 && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-200/85 bg-amber-50/50 px-3 py-2 text-[11.5px] text-amber-800">
              <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
              <span>
                {L(
                  `检测到本机启用了 ${enabledBotsCount} 个飞书机器人：若多个机器人同在一个群里，请只为其中一个开启智能值守，避免重复响应。`,
                  `${enabledBotsCount} Lark bots are active. If multiple bots share a group, only enable watch rules on one bot to avoid duplicate replies.`
                )}
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1" data-validation-field="lark-watch-wizard-bot">
              <label htmlFor="lark-watch-bot-select" className="block text-[12px] font-medium text-zinc-700">
                {L('飞书机器人', 'Lark Bot')}
                <RequiredMark />
              </label>
              {bots.length > 0 ? (
                <CustomSelect
                  id="lark-watch-bot-select"
                  testId="lark-watch-bot-select"
                  ariaLabel={L('飞书机器人', 'Lark Bot')}
                  searchable={bots.length > 5}
                  searchPlaceholder={L('搜索机器人名称或 App ID…', 'Search bot name or App ID…')}
                  value={botId}
                  onChange={nextBotId => {
                    setBotId(nextBotId);
                    setChatId('');
                    setChatName('');
                  }}
                  options={bots.map(bot => ({
                    value: bot.appId,
                    label: `${bot.name || bot.appId}${bot.listening ? '' : L('（未开启监听）', ' (listener off)')}`,
                    sublabel: bot.name ? bot.appId : undefined,
                    keywords: bot.appId
                  }))}
                  popupMaxWidth={420}
                  className="h-11 w-full px-3 text-[13px] sm:h-9 sm:text-[12.5px]"
                />
              ) : (
                <input
                  id="lark-watch-bot-select"
                  type="text"
                  value={botId}
                  onChange={e => setBotId(e.target.value)}
                  data-testid="lark-watch-bot-input"
                  placeholder="cli_xxxxxxxx"
                  className="h-11 w-full rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[13px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9 sm:text-[12.5px]"
                />
              )}
            </div>

            <div className="space-y-1" data-validation-field="lark-watch-wizard-chat">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-zinc-700">
                  {L('目标群聊', 'Target Group')}
                  <RequiredMark />
                </span>
                {bots.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setManualChatInput(prev => !prev)}
                    className="text-[11px] font-medium text-accent hover:underline"
                  >
                    {manualChatInput ? L('从机器人群列表选择', 'Pick from bot groups') : L('手动输入 oc_ 群 ID', 'Enter oc_ ID manually')}
                  </button>
                )}
              </div>
              {!manualChatInput && bots.length > 0 ? (
                <CustomSelect
                  id="lark-watch-chat-select"
                  testId="lark-watch-chat-select"
                  ariaLabel={L('目标群聊', 'Target Group')}
                  searchable
                  searchPlaceholder={L('搜索群聊名称或 oc_ 群 ID…', 'Search group name or oc_ ID…')}
                  loading={chatsQuery.isLoading}
                  loadingText={L('正在加载机器人所在群聊…', 'Loading group chats…')}
                  placeholder={chats.length
                    ? L('请选择目标飞书群', 'Select a Lark group')
                    : L('未读取到群列表，可切手动输入 oc_ ID', 'No chats fetched — enter oc_ ID manually')}
                  emptyText={chats.length
                    ? L('未找到匹配的飞书群聊', 'No matching Lark groups')
                    : L('暂未读取到群列表，可点右上角手动输入 oc_ ID', 'No chats fetched yet — switch to manual oc_ ID input')}
                  value={chatId}
                  onChange={handleSelectChat}
                  options={chats.map(chat => ({
                    value: chat.chatId,
                    label: chat.name || chat.chatId,
                    sublabel: chat.name ? chat.chatId : undefined,
                    keywords: chat.chatId
                  }))}
                  popupMinWidth={300}
                  popupMaxWidth={420}
                  className="h-11 w-full px-3 text-[13px] sm:h-9 sm:text-[12.5px]"
                />
              ) : (
                <input
                  type="text"
                  value={chatId}
                  onChange={e => { setChatId(e.target.value); setStep1Error(null); }}
                  data-testid="lark-watch-chat-input"
                  aria-required="true"
                  aria-invalid={step1Error?.field === 'chat'}
                  placeholder="oc_xxxxxxxxxxxxxxxx"
                  className={`h-11 w-full rounded-lg border bg-white px-3 font-mono text-[13px] text-zinc-900 outline-none sm:h-9 sm:text-[12.5px] ${step1Error?.field === 'chat' ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : 'border-zinc-200 focus:border-zinc-400'}`}
                />
              )}
              {step1Error?.field === 'chat' && (
                <InlineFieldError message={step1Error.message} testId="lark-watch-wizard-chat-error"/>
              )}
              {manualChatInput && (
                <input
                  type="text"
                  value={chatName}
                  onChange={e => setChatName(e.target.value)}
                  placeholder={L('可选：群显示名称（如 线上值班群）', 'Optional group display name')}
                  className="mt-1.5 h-10 w-full rounded-lg border border-zinc-200 bg-zinc-50/50 px-3 text-[12px] text-zinc-800 outline-none focus:border-zinc-400 sm:h-8"
                />
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 pt-3">
            <span className="text-[11.5px] text-zinc-500">
              {!effectiveChatId
                ? L('请选择一个目标群，或填写以 oc_ 开头的群 ID。', 'Pick a group chat or enter an oc_ chat ID.')
                : !effectiveChatId.startsWith('oc_')
                  ? L('群 ID 需以 oc_ 开头。', 'Chat ID must start with oc_.')
                  : L(`已选目标：${chatName || effectiveChatId}`, `Selected: ${chatName || effectiveChatId}`)}
            </span>
            <button
              type="button"
              onClick={() => {
                if (!effectiveBotId) {
                  setStep1Error({ field: 'bot', message: L('请先选择或输入飞书机器人 ID', 'Select or enter a Lark Bot ID') });
                  focusInvalidField({ fieldId: 'lark-watch-wizard-bot' });
                  return;
                }
                if (!effectiveChatId) {
                  setStep1Error({ field: 'chat', message: L('请选择目标飞书群，或手动输入以 oc_ 开头的群 ID', 'Select a target group or enter an oc_ chat ID') });
                  focusInvalidField({ fieldId: 'lark-watch-wizard-chat' });
                  return;
                }
                if (!effectiveChatId.startsWith('oc_')) {
                  setStep1Error({ field: 'chat', message: L('群 ID 必须以 oc_ 开头', 'Chat ID must start with oc_') });
                  focusInvalidField({ fieldId: 'lark-watch-wizard-chat' });
                  return;
                }
                setStep1Error(null);
                setStep(2);
              }}
              data-testid="lark-watch-step1-next"
              className="ui-press inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-zinc-900 px-4 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40 sm:min-h-0 sm:h-9 sm:text-[12.5px]"
            >
              <span>{L('下一步：描述值守需求', 'Next: Describe Need')}</span>
              <ArrowRight size={14}/>
            </button>
          </div>
        </section>
      )}

      {/* ==================== Step 2: 选模板或自然语言生成草稿 ==================== */}
      {step === 2 && (
        <section data-testid="lark-watch-step2-panel" className="space-y-4 rounded-xl border border-zinc-200/80 bg-white p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-[14px] font-semibold text-zinc-900">
                {L('第 2 步：选一个场景模板，或用一句话说明值守需求', 'Step 2: Pick a Scenario Template or Describe in Plain Language')}
              </h3>
              <p className="mt-0.5 text-[12px] text-zinc-500">
                {L(
                  '系统会优先用廉价条件（关键词/正则/卡片字段）过滤，再按需叠加轻量 LLM 精判，并默认套用安全护栏。',
                  'Cheap filters (keywords/regex/card fields) always run first, with optional LLM refinement and conservative safety guardrails.'
                )}
              </p>
            </div>
            <SettingsStatusPill tone={llmConfigured ? 'ok' : 'neutral'} size="xs">
              {llmConfigured ? L('模型端点已就绪', 'LLM Ready') : L('无模型端点（模板降级可用）', 'Template Fallback Ready')}
            </SettingsStatusPill>
          </div>

          {!llmConfigured && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200/80 bg-zinc-50/75 px-3 py-2 text-[11.5px] text-zinc-600">
              <div className="flex items-start gap-1.5">
                <Info size={14} className="mt-0.5 shrink-0 text-zinc-500"/>
                <span>
                  {L(
                    '当前未配置平台模型端点：自然语言输入会自动降级为场景模板 + 关键词提取，依然可完整生成、试跑并启用规则。',
                    'No LLM endpoint configured: natural language input gracefully falls back to scenario templates + keyword extraction so you can still test and enable rules.'
                  )}
                </span>
              </div>
              {onOpenLlmSettings && (
                <button
                  type="button"
                  onClick={onOpenLlmSettings}
                  className="shrink-0 font-medium text-accent hover:underline"
                >
                  {L('去配置模型端点', 'Configure LLM')}
                </button>
              )}
            </div>
          )}

          {/* 4 个内置典型场景模板 */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {templates.map(tpl => {
              const selected = selectedTemplateId === tpl.id;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => {
                    setSelectedTemplateId(tpl.id);
                    if (!description.trim()) {
                      setDescription(L(tpl.examplePrompt, tpl.examplePromptEn));
                    }
                  }}
                  data-testid={`lark-watch-template-${tpl.id}`}
                  aria-pressed={selected}
                  className={`flex min-h-[44px] flex-col items-start rounded-xl border p-3 text-left transition-all ${
                    selected
                      ? 'border-accent bg-accent-soft/40 ring-1 ring-accent/25'
                      : 'border-zinc-200/80 bg-white hover:border-zinc-300 hover:bg-zinc-50/60'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold text-zinc-900">{L(tpl.name, tpl.nameEn)}</span>
                    <SettingsStatusPill tone={selected ? 'accent' : 'neutral'} size="xs">
                      {tpl.defaultReply === 'thread'
                        ? L('话题答复', 'Thread')
                        : tpl.defaultReply === 'quiet'
                          ? L('安静摘要', 'Quiet')
                          : L('只记录', 'Silent')}
                    </SettingsStatusPill>
                  </div>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-zinc-600">
                    {L(tpl.tagline, tpl.taglineEn)}
                  </p>
                  {tpl.botNote && selected && (
                    <p className="mt-1.5 text-[11px] leading-snug text-amber-800">
                      {L(tpl.botNote, tpl.botNoteEn ?? tpl.botNote)}
                    </p>
                  )}
                </button>
              );
            })}
          </div>

          {/* 自然语言输入框 */}
          <div className="space-y-1.5">
            <label className="block text-[12px] font-medium text-zinc-700" htmlFor="lark-watch-nl-input">
              {L('一句话描述你的值守需求（可配合上方模板微调）', 'Describe what messages to watch and how to respond')}
            </label>
            <textarea
              id="lark-watch-nl-input"
              rows={3}
              value={description}
              onChange={e => setDescription(e.target.value)}
              data-testid="lark-watch-nl-input"
              placeholder={L(
                '例如：群里有人贴报错日志或问部署怎么排查时，在话题内给出排查步骤；平时闲聊不要插话。',
                'e.g. When someone posts an error log or asks how to debug deployment, reply with steps in thread; ignore casual chat.'
              )}
              className="w-full rounded-xl border border-zinc-200 bg-white px-3 py-2 text-[13px] leading-relaxed text-zinc-900 outline-none focus:border-zinc-400 sm:text-[12.5px]"
            />
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <button
                type="button"
                disabled={generateDraftMutation.isPending}
                onClick={() => generateDraftMutation.mutate({})}
                data-testid="lark-watch-generate-draft"
                className="ui-press inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-zinc-900 px-4 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-0 sm:h-9 sm:text-[12.5px]"
              >
                {generateDraftMutation.isPending ? <LoaderCircle size={14} className="animate-spin"/> : <Wand2 size={14}/>}
                <span>
                  {llmConfigured && description.trim()
                    ? L('AI 生成规则草稿', 'Generate Draft with AI')
                    : L('一键生成规则草稿', 'Generate Rule Draft')}
                </span>
              </button>
              {selectedTemplateId && (
                <button
                  type="button"
                  disabled={generateDraftMutation.isPending}
                  onClick={() => generateDraftMutation.mutate({ templateOnly: true, templateId: selectedTemplateId })}
                  data-testid="lark-watch-use-template-direct"
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 sm:min-h-0 sm:h-9 sm:text-[12px]"
                >
                  <Sparkles size={13}/>
                  <span>{L('直接套用当前模板', 'Use Selected Template Directly')}</span>
                </button>
              )}
            </div>
          </div>

          {/* 解析/校验失败恢复区 */}
          {draftError && (
            <div data-testid="lark-watch-draft-error" className="space-y-2 rounded-xl border border-red-200 bg-red-50/70 p-3 text-[12px] text-red-800">
              <div className="flex items-start gap-2">
                <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
                <p className="min-w-0 flex-1 break-words">{draftError}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2 pl-5">
                <button
                  type="button"
                  onClick={() => generateDraftMutation.mutate({})}
                  className="inline-flex h-8 items-center gap-1 rounded-md border border-red-200 bg-white px-2.5 text-[11.5px] font-medium text-red-700 hover:bg-red-50"
                >
                  <RefreshCw size={11}/>
                  {L('重试生成', 'Retry')}
                </button>
                <button
                  type="button"
                  onClick={() => generateDraftMutation.mutate({ templateOnly: true, templateId: selectedTemplateId ?? 'tech_help_duty' })}
                  className="inline-flex h-8 items-center gap-1 rounded-md border border-red-200 bg-white px-2.5 text-[11.5px] font-medium text-red-700 hover:bg-red-50"
                >
                  {L('改用预设模板', 'Fallback to Template')}
                </button>
              </div>
            </div>
          )}

          {/* 已生成的规则草稿预览 + 明示安全护栏（最多 5 条 / 近 10 分钟） */}
          {draftSpec && (
            <div data-testid="lark-watch-draft-preview" className="space-y-3 rounded-xl border border-zinc-200 bg-zinc-50/65 p-3.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[13px] font-semibold text-zinc-900">{draftSpec.name}</span>
                    <SettingsStatusPill tone={draftResponse?.llmUsed ? 'accent' : 'ok'} size="xs">
                      {draftResponse?.llmUsed
                        ? L('AI 生成 · 已通过安全校验', 'AI Draft · Validated')
                        : L('模板生成 · 已通过安全校验', 'Template Draft · Validated')}
                    </SettingsStatusPill>
                  </div>
                  {draftResponse?.explanation && (
                    <p className="mt-1 text-[11.5px] leading-relaxed text-zinc-600">{draftResponse.explanation}</p>
                  )}
                  {draftResponse?.degradedReason && (
                    <p className="mt-1 text-[11px] text-amber-800">{draftResponse.degradedReason}</p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onOpenAdvancedEdit(draftSpec)}
                  data-testid="lark-watch-wizard-to-advanced"
                  className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-0 sm:h-8"
                >
                  <SlidersHorizontal size={12}/>
                  <span>{L('切到高级编辑', 'Advanced Edit')}</span>
                </button>
              </div>

              {/* 匹配条件摘要 */}
              <div className="flex flex-wrap gap-1.5">
                {summarizeWatchCondition(draftSpec.match, L).map((line, i) => (
                  <span
                    key={i}
                    className="inline-flex max-w-full items-center rounded-md border border-zinc-200/80 bg-white px-2 py-0.5 text-[11px] text-zinc-700"
                  >
                    <span className="truncate">{line}</span>
                  </span>
                ))}
              </div>

              {/* 明示保守安全护栏（条数 + 时间窗双上限） */}
              <div className="rounded-lg border border-emerald-200/80 bg-emerald-50/45 px-3 py-2 text-[11.5px] text-emerald-900">
                <div className="flex flex-wrap items-center gap-1.5 font-medium">
                  <ShieldCheck size={14} className="shrink-0 text-emerald-600"/>
                  <span>{L('默认安全护栏已全开', 'Conservative Safety Guardrails Active')}</span>
                  <SettingsStatusPill tone="ok" size="xs">
                    <Clock size={10}/>
                    {formatContextWindowBadge(draftSpec.contextMessages, draftSpec.contextMaxAgeMinutes, L)}
                  </SettingsStatusPill>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-emerald-800">
                  {L(
                    `历史上下文最多带入 ${draftSpec.contextMessages} 条且仅限近 ${draftSpec.contextMaxAgeMinutes ?? 10} 分钟（安静群窗口内不足不回退捞旧消息，触发消息显式引用的原消息豁免）；忽略机器人 · 按话题聚合 · 冷却 ${draftSpec.cooldownSeconds}s · 每小时最多 ${draftSpec.maxNewCasesPerHour} Case · 并发上限 ${draftSpec.maxConcurrentWatchSessions}。`,
                    `Context capped at ${draftSpec.contextMessages} msgs within ${draftSpec.contextMaxAgeMinutes ?? 10}m (no stale fallback in quiet chats; quoted parent exempt). Ignores bots · per-thread · ${draftSpec.cooldownSeconds}s cooldown · max ${draftSpec.maxNewCasesPerHour} cases/hr · concurrency ${draftSpec.maxConcurrentWatchSessions}.`
                  )}
                </p>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 pt-3">
            <button
              type="button"
              onClick={() => setStep(1)}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-0 sm:h-9"
            >
              <ArrowLeft size={13}/>
              <span>{L('上一步', 'Back')}</span>
            </button>
            <button
              type="button"
              disabled={!draftSpec}
              onClick={() => setStep(3)}
              data-testid="lark-watch-step2-next"
              className="ui-press inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-zinc-900 px-4 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40 sm:min-h-0 sm:h-9 sm:text-[12.5px]"
            >
              <span>{L('下一步：历史消息试跑', 'Next: Dry-Run Test')}</span>
              <ArrowRight size={14}/>
            </button>
          </div>
        </section>
      )}

      {/* ==================== Step 3: 历史试跑验证 + 选交付 + 一键启用 ==================== */}
      {step === 3 && draftSpec && (
        <section data-testid="lark-watch-step3-panel" className="space-y-4">
          {/* 试跑验证面板（不可跳过） */}
          <LarkWatchTestPanel
            spec={draftSpec}
            llmConfigured={llmConfigured}
            templateId={selectedTemplateId}
            result={testResult}
            canFetchLiveHistory={Boolean(selectedBot)}
            onQuickUpdateSpec={nextSpec => {
              setDraftSpec(nextSpec);
              // 修改条件后需重新试跑确认
              setVerifiedFingerprint(null);
            }}
            onTestCompleted={handleTestCompleted}
          />

          {/* 3 档交付方式选择 */}
          <div className="space-y-3 rounded-xl border border-zinc-200/80 bg-white p-4">
            <div>
              <h3 className="text-[13.5px] font-semibold text-zinc-900">
                {L('选择命中后的交付方式', 'Choose Delivery Action on Match')}
              </h3>
              <p className="mt-0.5 text-[11.5px] text-zinc-500">
                {L('推荐默认使用话题内答复，或先选「安静摘要 / 只记录」观察一段时间。', 'Thread reply is recommended; or start with Quiet Summary / Record Only.')}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {replyOptions.map(opt => {
                const Icon = opt.icon;
                const active = draftSpec.reply === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => handleUpdateReply(opt.value)}
                    data-testid={`lark-watch-reply-${opt.value}`}
                    aria-pressed={active}
                    className={`flex min-h-[44px] flex-col items-start rounded-xl border p-3 text-left transition-all ${
                      active
                        ? 'border-accent bg-accent-soft/40 ring-1 ring-accent/25'
                        : 'border-zinc-200/80 bg-white hover:border-zinc-300'
                    }`}
                  >
                    <div className="flex w-full items-center justify-between gap-1.5">
                      <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-zinc-900">
                        <Icon size={13} className={active ? 'text-accent' : 'text-zinc-500'}/>
                        {opt.title}
                      </span>
                      {opt.badge && <SettingsStatusPill tone="accent" size="xs">{opt.badge}</SettingsStatusPill>}
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">{opt.desc}</p>
                  </button>
                );
              })}
            </div>

            {draftSpec.reply === 'quiet' && (
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium text-zinc-600">
                  {L('可选：安静摘要接收人 open_id（留空则在群内安静文本回复）', 'Optional quiet summary recipient open_id (leave blank for quiet in-chat text)')}
                </span>
                <input
                  type="text"
                  value={draftSpec.quietRecipientId ?? ''}
                  onChange={e => setDraftSpec({ ...draftSpec, quietRecipientId: e.target.value.trim() || undefined })}
                  placeholder="ou_xxxxxxxxxxxxxxxx"
                  className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[12px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-8"
                />
              </label>
            )}

            {saveError && (
              <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50/70 px-3 py-2 text-[12px] text-red-700">
                <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
                <span className="break-words">{saveError}</span>
              </div>
            )}

            {/* 已保存启用后的状态回执 + 一键停用 */}
            {savedRule ? (
              <div data-testid="lark-watch-saved-banner" className="space-y-2.5 rounded-xl border border-emerald-200 bg-emerald-50/55 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 size={16} className="shrink-0 text-emerald-600"/>
                    <span className="text-[13px] font-semibold text-emerald-950">
                      {savedRule.enabled
                        ? L(`规则「${savedRule.name}」已启用值守`, `Rule "${savedRule.name}" is now active`)
                        : L(`规则「${savedRule.name}」已保存（暂停态）`, `Rule "${savedRule.name}" saved (paused)`)}
                    </span>
                    <SettingsStatusPill tone={savedRule.enabled ? 'ok' : 'neutral'} dot size="xs">
                      {savedRule.enabled ? L('值守中', 'Active') : L('已停用', 'Paused')}
                    </SettingsStatusPill>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {onOpenHits && (
                      <button
                        type="button"
                        onClick={() => onOpenHits(savedRule.id)}
                        className="inline-flex min-h-[38px] items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-0 sm:h-8"
                      >
                        <FileSearch size={12}/>
                        {L('命中记录', 'Hit Log')}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenAdvancedEdit(savedRule, savedRule.id)}
                      className="inline-flex min-h-[38px] items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-0 sm:h-8"
                    >
                      <SlidersHorizontal size={12}/>
                      {L('高级编辑', 'Advanced Edit')}
                    </button>
                    <button
                      type="button"
                      disabled={toggleSavedEnabledMutation.isPending}
                      onClick={() => toggleSavedEnabledMutation.mutate(!savedRule.enabled)}
                      data-testid="lark-watch-one-click-pause"
                      className={`inline-flex min-h-[38px] items-center gap-1 rounded-lg px-3 text-[12px] font-medium sm:min-h-0 sm:h-8 ${
                        savedRule.enabled
                          ? 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                          : 'bg-zinc-900 text-white hover:opacity-90'
                      }`}
                    >
                      <Power size={12}/>
                      {savedRule.enabled ? L('一键停用', 'Pause Now') : L('重新启用', 'Re-enable')}
                    </button>
                  </div>
                </div>
                <p className="text-[11.5px] text-emerald-800">
                  {L(
                    `上下文双上限：${formatContextWindowBadge(savedRule.contextMessages, savedRule.contextMaxAgeMinutes, L)} · 如需随时微调正则、卡片字段或冷却参数，点击「高级编辑」即可无缝衔接。`,
                    `Context cap: ${formatContextWindowBadge(savedRule.contextMessages, savedRule.contextMaxAgeMinutes, L)} · Click Advanced Edit anytime to fine-tune regex, card fields, or guardrails.`
                  )}
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-2.5 border-t border-zinc-100 pt-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setStep(2)}
                    className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-0 sm:h-9"
                  >
                    <ArrowLeft size={13}/>
                    <span>{L('上一步', 'Back')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenAdvancedEdit(draftSpec)}
                    data-testid="lark-watch-step3-to-advanced"
                    className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-0 sm:h-9"
                  >
                    <SlidersHorizontal size={13}/>
                    <span>{L('切到高级编辑', 'Advanced Edit')}</span>
                  </button>
                </div>

                <div className="flex flex-col items-stretch gap-1.5 sm:items-end">
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={saveRuleMutation.isPending}
                      onClick={() => saveRuleMutation.mutate({ spec: draftSpec, enabled: false })}
                      data-testid="lark-watch-save-disabled"
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 sm:min-h-0 sm:h-9"
                    >
                      {L('存为暂停草稿', 'Save Paused Draft')}
                    </button>
                    <button
                      type="button"
                      disabled={!dryRunVerified || saveRuleMutation.isPending}
                      onClick={() => saveRuleMutation.mutate({ spec: draftSpec, enabled: true })}
                      data-testid="lark-watch-confirm-enable"
                      className="ui-press inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg bg-zinc-900 px-4 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-0 sm:h-9 sm:text-[12.5px]"
                    >
                      {saveRuleMutation.isPending ? <LoaderCircle size={13} className="animate-spin"/> : <CheckCircle2 size={14}/>}
                      <span>{L('确认试跑结果并启用', 'Confirm Dry-Run & Enable')}</span>
                    </button>
                  </div>
                  {!dryRunVerified && (
                    <span data-testid="lark-watch-enable-lock-hint" className="text-[11px] text-amber-700">
                      {L('需先完成上方历史消息试跑验证（示例或真实群历史），确认命中效果后才能一键启用。', 'Run dry-run verification above before enabling this rule.')}
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
