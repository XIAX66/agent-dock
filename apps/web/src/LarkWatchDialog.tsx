import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Slider, Switch } from 'antd';
import {
  AlertTriangle,
  Clock,
  Code2,
  FileSearch,
  LoaderCircle,
  Plus,
  Save,
  Shield,
  Sparkles,
  Trash2,
  Wand2
} from 'lucide-react';
import {
  api,
  type LarkBotConfig,
  type WatchCorrelationMode,
  type WatchMsgType,
  type WatchReplyPolicy,
  type WatchRuleSpec,
  type WatchRuleWithStats
} from './api';
import { CustomSelect } from './CustomSelect';
import { HoverTooltip } from './HoverTooltip';
import { ReactionEmojiPicker } from './ReactionEmojiPicker';
import { useBi } from './i18n';
import { useToast } from './Toast';
import { focusInvalidField } from './settings/form-validation';
import { InlineFieldError, RequiredMark, SettingsStatusPill } from './settings/SettingsPrimitives';
import { LarkWatchWizard } from './LarkWatchWizard';
import { LarkWatchTestPanel } from './LarkWatchTestPanel';
import {
  buildMatchFromEditableFields,
  DEFAULT_WATCH_PROMPT_TEMPLATE,
  extractEditableMatchFields,
  formatContextWindowBadge,
  formatWatchAgeSeconds,
  WATCH_CONTEXT_AGE_PRESETS,
  WATCH_PROMPT_VARIABLES,
  type EditableWatchMatchFields
} from './lark-watch-utils';

export type WatchEditorTab = 'match' | 'delivery' | 'guard' | 'advanced';

export interface LarkWatchDialogProps {
  bots: readonly LarkBotConfig[];
  onOpenLarkSettings(): void;
  onOpenLlmSettings?(): void;
  /** 深链定位：支持直接打开向导、高级编辑或护栏双上限区 */
  initialMode?: 'wizard' | 'advanced';
  initialAdvancedTab?: WatchEditorTab;
  initialSpec?: WatchRuleSpec;
}

const ALL_MSG_TYPES: readonly WatchMsgType[] = ['text', 'post', 'interactive', 'image', 'file', 'merge_forward'];

function buildBlankWatchSpec(bots: readonly LarkBotConfig[]): WatchRuleSpec {
  return {
    name: '',
    description: '',
    enabled: false,
    botId: bots[0]?.appId || '',
    chatId: '',
    chatName: '',
    match: {
      type: 'all',
      conditions: [
        { type: 'msgType', msgTypes: ['text', 'post'] },
        { type: 'keyword', keywords: ['求助', '报错'], mode: 'any' }
      ]
    },
    reply: 'thread',
    ackEmoji: 'EYES',
    correlation: 'per_thread',
    promptTemplate: DEFAULT_WATCH_PROMPT_TEMPLATE,
    contextMessages: 5,
    contextMaxAgeMinutes: 10,
    allowBots: false,
    cooldownSeconds: 60,
    maxNewCasesPerHour: 10,
    maxTurnsPerCase: 5,
    maxConcurrentWatchSessions: 5,
    source: 'advanced'
  };
}

export function LarkWatchDialog({
  bots,
  onOpenLarkSettings,
  onOpenLlmSettings,
  initialMode,
  initialAdvancedTab = 'match',
  initialSpec
}: LarkWatchDialogProps) {
  const L = useBi();
  const qc = useQueryClient();
  const toast = useToast();

  const rulesQuery = useQuery({
    queryKey: ['lark-watch-rules'],
    queryFn: api.larkWatchRules,
    refetchOnWindowFocus: false
  });
  const templatesQuery = useQuery({
    queryKey: ['lark-watch-templates'],
    queryFn: api.larkWatchTemplates,
    refetchOnWindowFocus: false
  });

  const rules = rulesQuery.data?.rules ?? [];
  const llmConfigured = rulesQuery.data?.llmConfigured ?? templatesQuery.data?.llmConfigured ?? false;

  const [mode, setMode] = useState<'wizard' | 'advanced'>(initialMode ?? (initialSpec ? 'advanced' : 'wizard'));
  const [advancedTab, setAdvancedTab] = useState<WatchEditorTab>(initialAdvancedTab);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [spec, setSpec] = useState<WatchRuleSpec>(() => initialSpec ?? buildBlankWatchSpec(bots));
  const [matchFields, setMatchFields] = useState<EditableWatchMatchFields>(() =>
    extractEditableMatchFields((initialSpec ?? buildBlankWatchSpec(bots)).match)
  );
  const [ignoredSendersInput, setIgnoredSendersInput] = useState<string>(
    (initialSpec?.ignoredSenderIds ?? []).join(', ')
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(null);

  useEffect(() => {
    if (initialMode) setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (initialAdvancedTab) setAdvancedTab(initialAdvancedTab);
  }, [initialAdvancedTab]);

  const hitsQuery = useQuery({
    queryKey: ['lark-watch-hits', editingRuleId],
    queryFn: () => api.larkWatchHits({ ...(editingRuleId ? { ruleId: editingRuleId } : {}), limit: 30 }),
    enabled: mode === 'advanced' && advancedTab === 'advanced',
    refetchOnWindowFocus: false
  });

  const hydrateAdvanced = (targetSpec: WatchRuleSpec, ruleId: string | null, tab?: WatchEditorTab) => {
    setEditingRuleId(ruleId);
    setSpec(targetSpec);
    setMatchFields(extractEditableMatchFields(targetSpec.match));
    setIgnoredSendersInput((targetSpec.ignoredSenderIds ?? []).join(', '));
    setSaveError(null);
    setMode('advanced');
    if (tab) setAdvancedTab(tab);
  };

  const updateMatchFields = (patch: Partial<EditableWatchMatchFields>) => {
    setMatchFields(prev => {
      const next = { ...prev, ...patch };
      setSpec(curr => ({ ...curr, match: buildMatchFromEditableFields(next) }));
      return next;
    });
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      const ignoredSenderIds = ignoredSendersInput
        .split(/[,，、\n]+/)
        .map(s => s.trim())
        .filter(Boolean);
      const payload: WatchRuleSpec = {
        ...spec,
        ignoredSenderIds: ignoredSenderIds.length ? ignoredSenderIds : undefined
      };
      if (editingRuleId) {
        return api.updateLarkWatchRule(editingRuleId, {
          ...payload,
          contextMaxAgeMinutes: payload.contextMaxAgeMinutes ?? null
        });
      }
      return api.createLarkWatchRule({ ...payload, source: payload.source ?? 'advanced' });
    },
    onSuccess: data => {
      setSaveError(null);
      setEditingRuleId(data.rule.id);
      setSpec(data.rule);
      void qc.invalidateQueries({ queryKey: ['lark-watch-rules'] });
      toast.show(L('智能值守规则已保存', 'Watch rule saved'), 'success');
    },
    onError: error => {
      setSaveError(error instanceof Error ? error.message : String(error));
    }
  });

  const handleSaveAdvanced = () => {
    if (!spec.name.trim()) {
      setAdvancedTab('match');
      setFieldError({ field: 'lark-watch-name', message: L('请填写值守规则名称', 'Enter a watch rule name') });
      focusInvalidField({ fieldId: 'lark-watch-name' });
      return;
    }
    if (!spec.botId.trim()) {
      setAdvancedTab('match');
      setFieldError({ field: 'lark-watch-bot-id', message: L('请选择或输入飞书机器人 ID', 'Select or enter a Lark Bot ID') });
      focusInvalidField({ fieldId: 'lark-watch-bot-id' });
      return;
    }
    if (!spec.chatId.trim() || !spec.chatId.trim().startsWith('oc_')) {
      setAdvancedTab('match');
      setFieldError({ field: 'lark-watch-chat-id', message: L('请填写以 oc_ 开头的目标群 ID', 'Enter a target Chat ID starting with oc_') });
      focusInvalidField({ fieldId: 'lark-watch-chat-id' });
      return;
    }
    if (matchFields.llmEnabled && !matchFields.llmQuestion.trim()) {
      setAdvancedTab('match');
      setFieldError({ field: 'lark-watch-llm-question', message: L('已开启 LLM 精判，请填写判定问题', 'Enter the LLM classification question') });
      focusInvalidField({ fieldId: 'lark-watch-llm-question' });
      return;
    }
    if (spec.correlation === 'template' && !(spec.correlationTemplate ?? '').trim()) {
      setAdvancedTab('delivery');
      setFieldError({ field: 'lark-watch-correlation-template', message: L('请填写自定义聚合键模板', 'Enter a correlation template') });
      focusInvalidField({ fieldId: 'lark-watch-correlation-template' });
      return;
    }
    if (spec.correlation === 'fixed_session' && !(spec.fixedSessionId ?? '').trim()) {
      setAdvancedTab('delivery');
      setFieldError({ field: 'lark-watch-fixed-session', message: L('请填写固定会话 ID', 'Enter a fixed session ID') });
      focusInvalidField({ fieldId: 'lark-watch-fixed-session' });
      return;
    }
    if (!spec.promptTemplate.trim()) {
      setAdvancedTab('delivery');
      setFieldError({ field: 'lark-watch-prompt', message: L('请填写执行 Prompt 模板', 'Enter a prompt template') });
      focusInvalidField({ fieldId: 'lark-watch-prompt' });
      return;
    }
    setFieldError(null);
    saveMutation.mutate();
  };

  const toggleEnabledMutation = useMutation({
    mutationFn: (input: { id: string; enabled: boolean }) => api.setLarkWatchRuleEnabled(input.id, input.enabled),
    onSuccess: data => {
      void qc.invalidateQueries({ queryKey: ['lark-watch-rules'] });
      if (editingRuleId === data.rule.id) setSpec(data.rule);
    },
    onError: error => {
      toast.show(error instanceof Error ? error.message : String(error), 'error');
    }
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteLarkWatchRule(id),
    onSuccess: (_, id) => {
      void qc.invalidateQueries({ queryKey: ['lark-watch-rules'] });
      if (editingRuleId === id) {
        setEditingRuleId(null);
        setMode('wizard');
      }
      toast.show(L('规则已删除', 'Rule deleted'), 'success');
    },
    onError: error => {
      toast.show(error instanceof Error ? error.message : String(error), 'error');
    }
  });

  const activeCount = useMemo(() => rules.filter(r => r.enabled).length, [rules]);
  const selectedBotForAdvanced = useMemo(() => bots.find(b => b.appId === spec.botId), [bots, spec.botId]);

  const editorTabs: Array<{ id: WatchEditorTab; label: string }> = [
    { id: 'match', label: L('匹配条件', 'Match') },
    { id: 'delivery', label: L('交付与提示词', 'Delivery') },
    { id: 'guard', label: L('护栏与上下文窗', 'Guard & Window') },
    { id: 'advanced', label: L('试跑与账本', 'Test & Hits') }
  ];

  const handleSavedFromWizard = (rule: WatchRuleWithStats) => {
    void qc.invalidateQueries({ queryKey: ['lark-watch-rules'] });
    setEditingRuleId(rule.id);
    setSpec(rule);
  };

  return (
    <div data-testid="lark-watch-dialog" className="flex min-h-0 flex-1 flex-col overflow-hidden bg-white">
      {/* 极简工具顶栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-100 px-4 py-2 sm:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[12px] text-zinc-600">
            <span className={`h-1.5 w-1.5 rounded-full ${activeCount > 0 ? 'bg-emerald-500' : 'bg-zinc-300'}`}/>
            <span className="tabular-nums">
              {L(`${activeCount} 条值守生效中 / 共 ${rules.length} 条`, `${activeCount} active / ${rules.length} total`)}
            </span>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setMode('wizard')}
            data-testid="lark-watch-open-wizard-btn"
            className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-3 text-[12px] font-medium transition-colors sm:min-h-0 sm:h-8 ${
              mode === 'wizard'
                ? 'bg-zinc-900 text-white'
                : 'border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
            }`}
          >
            <Wand2 size={12}/>
            <span>{L('智能值守向导', 'Smart Wizard')}</span>
          </button>
          <button
            type="button"
            onClick={() => hydrateAdvanced(buildBlankWatchSpec(bots), null, 'match')}
            data-testid="lark-watch-open-advanced-new-btn"
            className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-3 text-[12px] font-medium transition-colors sm:min-h-0 sm:h-8 ${
              mode === 'advanced' && editingRuleId === null
                ? 'bg-zinc-900 text-white'
                : 'border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
            }`}
          >
            <Plus size={12}/>
            <span>{L('高级编辑', 'Advanced Edit')}</span>
          </button>
        </div>
      </div>

      {/* 已保存规则横向条（含状态点、上下文双上限胶囊、一键停用 Switch） */}
      {rules.length > 0 && (
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-zinc-100 bg-zinc-50/70 px-4 py-2 no-scrollbar sm:px-6">
          {rules.map(rule => {
            const selected = mode === 'advanced' && editingRuleId === rule.id;
            return (
              <div
                key={rule.id}
                className={`flex min-h-[44px] shrink-0 items-center gap-2 rounded-xl border px-2.5 py-1 text-[12px] transition-all sm:min-h-0 ${
                  selected
                    ? 'border-zinc-300 bg-white text-zinc-900 shadow-sm'
                    : 'border-transparent bg-transparent text-zinc-600 hover:border-zinc-200/80 hover:bg-white/80 hover:text-zinc-900'
                }`}
              >
                <button
                  type="button"
                  onClick={() => hydrateAdvanced(rule, rule.id, 'match')}
                  className="flex items-center gap-1.5 text-left"
                >
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${rule.enabled ? 'bg-emerald-500' : 'bg-zinc-300'}`}/>
                  <span className="max-w-[130px] truncate font-medium">{rule.name}</span>
                  <span className="hidden rounded bg-zinc-100 px-1.5 py-px text-[10px] tabular-nums text-zinc-500 sm:inline">
                    {rule.contextMaxAgeMinutes !== undefined
                      ? L(`${rule.contextMessages}条/${rule.contextMaxAgeMinutes}分`, `${rule.contextMessages}/${rule.contextMaxAgeMinutes}m`)
                      : L(`${rule.contextMessages}条/不限`, `${rule.contextMessages}/∞`)}
                  </span>
                  <span className="rounded-full bg-zinc-100 px-1.5 py-px text-[10px] tabular-nums text-zinc-500">
                    {rule.hitCount}
                  </span>
                </button>
                <HoverTooltip content={rule.enabled ? L('一键停用规则', 'Pause rule') : L('启用规则', 'Enable rule')}>
                  <span className="inline-flex items-center">
                    <Switch
                      className="shrink-0"
                      size="small"
                      checked={rule.enabled}
                      loading={toggleEnabledMutation.isPending && toggleEnabledMutation.variables?.id === rule.id}
                      onChange={checked => toggleEnabledMutation.mutate({ id: rule.id, enabled: checked })}
                    />
                  </span>
                </HoverTooltip>
              </div>
            );
          })}
        </div>
      )}

      {/* 主内容滚动区 */}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-5">
        {mode === 'wizard' ? (
          <LarkWatchWizard
            bots={bots}
            llmConfigured={llmConfigured}
            templates={templatesQuery.data?.templates}
            onOpenLarkSettings={onOpenLarkSettings}
            onOpenLlmSettings={onOpenLlmSettings}
            onOpenAdvancedEdit={(draft, savedId) => hydrateAdvanced(draft, savedId ?? null, 'match')}
            onSavedRule={handleSavedFromWizard}
            onOpenHits={ruleId => {
              const target = rules.find(r => r.id === ruleId);
              if (target) hydrateAdvanced(target, target.id, 'advanced');
              else setAdvancedTab('advanced');
            }}
          />
        ) : (
          <div data-testid="lark-watch-advanced-editor" data-settings-field="lark-watch-advanced" className="mx-auto max-w-3xl space-y-4">
            {/* 4 页签导航：match / delivery / guard / advanced */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div role="tablist" aria-label={L('高级编辑页签', 'Advanced Editor Tabs')} className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-zinc-200/80 bg-zinc-50/75 p-1">
                {editorTabs.map(tab => {
                  const active = advancedTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-testid={`lark-watch-tab-${tab.id}`}
                      onClick={() => setAdvancedTab(tab.id)}
                      className={`min-h-[44px] rounded-lg px-3 text-[12px] font-medium transition-colors sm:min-h-0 sm:h-7 ${
                        active
                          ? 'bg-white text-zinc-900 shadow-sm'
                          : 'text-zinc-500 hover:text-zinc-800'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
              <SettingsStatusPill tone="accent" size="xs">
                <Clock size={11}/>
                {formatContextWindowBadge(spec.contextMessages, spec.contextMaxAgeMinutes, L)}
              </SettingsStatusPill>
            </div>

            {/* ==================== Tab 1: Match ==================== */}
            {advancedTab === 'match' && (
              <div data-testid="lark-watch-panel-match" className="space-y-4 rounded-xl border border-zinc-200/80 bg-white p-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="block space-y-1" data-validation-field="lark-watch-name">
                    <span className="text-[12px] font-medium text-zinc-700">{L('规则名称', 'Rule Name')}<RequiredMark /></span>
                    <input
                      type="text"
                      aria-required="true"
                      aria-invalid={fieldError?.field === 'lark-watch-name'}
                      value={spec.name}
                      onChange={e => { setSpec({ ...spec, name: e.target.value }); setFieldError(null); }}
                      placeholder={L('例如：核心群技术求助值班', 'e.g. Tech Help On-Call')}
                      className={`h-10 w-full rounded-lg border bg-white px-3 text-[12.5px] text-zinc-900 outline-none sm:h-9 ${fieldError?.field === 'lark-watch-name' ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : 'border-zinc-200 focus:border-zinc-400'}`}
                    />
                    {fieldError?.field === 'lark-watch-name' && <InlineFieldError message={fieldError.message}/>}
                  </label>
                  <div className="space-y-1" data-validation-field="lark-watch-bot-id">
                    <span className="block text-[12px] font-medium text-zinc-700">{L('飞书机器人 ID', 'Lark Bot ID')}<RequiredMark /></span>
                    {bots.length > 0 ? (
                      <CustomSelect
                        ariaLabel={L('飞书机器人 ID', 'Lark Bot ID')}
                        placeholder={L('请选择机器人', 'Select bot')}
                        searchable={bots.length > 5}
                        value={spec.botId}
                        onChange={val => { setSpec({ ...spec, botId: val }); setFieldError(null); }}
                        options={bots.map(b => ({
                          value: b.appId,
                          label: b.name || b.appId,
                          sublabel: b.name ? b.appId : undefined,
                          keywords: b.appId
                        }))}
                        className="h-10 w-full px-3 text-[12.5px] sm:h-9"
                      />
                    ) : (
                      <input
                        type="text"
                        aria-required="true"
                        aria-invalid={fieldError?.field === 'lark-watch-bot-id'}
                        value={spec.botId}
                        onChange={e => { setSpec({ ...spec, botId: e.target.value }); setFieldError(null); }}
                        placeholder="cli_xxxxxxxx"
                        className={`h-10 w-full rounded-lg border bg-white px-3 font-mono text-[12.5px] text-zinc-900 outline-none sm:h-9 ${fieldError?.field === 'lark-watch-bot-id' ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : 'border-zinc-200 focus:border-zinc-400'}`}
                      />
                    )}
                    {fieldError?.field === 'lark-watch-bot-id' && <InlineFieldError message={fieldError.message}/>}
                  </div>
                  <label className="block space-y-1" data-validation-field="lark-watch-chat-id">
                    <span className="text-[12px] font-medium text-zinc-700">{L('目标群 ID (oc_*)', 'Target Chat ID (oc_*)')}<RequiredMark /></span>
                    <input
                      type="text"
                      aria-required="true"
                      aria-invalid={fieldError?.field === 'lark-watch-chat-id'}
                      value={spec.chatId}
                      onChange={e => { setSpec({ ...spec, chatId: e.target.value }); setFieldError(null); }}
                      placeholder="oc_xxxxxxxxxxxxxxxx"
                      className={`h-10 w-full rounded-lg border bg-white px-3 font-mono text-[12.5px] text-zinc-900 outline-none sm:h-9 ${fieldError?.field === 'lark-watch-chat-id' ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : 'border-zinc-200 focus:border-zinc-400'}`}
                    />
                    {fieldError?.field === 'lark-watch-chat-id' && <InlineFieldError message={fieldError.message}/>}
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[12px] font-medium text-zinc-700">{L('群备注名（可选）', 'Chat Display Name (Optional)')}</span>
                    <input
                      type="text"
                      value={spec.chatName ?? ''}
                      onChange={e => setSpec({ ...spec, chatName: e.target.value })}
                      placeholder={L('例如：研发值班群', 'e.g. Eng On-Call')}
                      className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                    />
                  </label>
                </div>

                {/* 廉价过滤条件 */}
                <div className="space-y-3 border-t border-zinc-100 pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12.5px] font-semibold text-zinc-800">
                      {L('第一道：廉价前置过滤（零模型成本）', 'Stage 1: Cheap Prefilter (Zero LLM Cost)')}
                    </span>
                  </div>

                  <div className="space-y-1.5">
                    <span className="text-[11.5px] font-medium text-zinc-600">{L('限定消息类型（留空不限）', 'Message Types (empty = any)')}</span>
                    <div className="flex flex-wrap gap-1.5">
                      {ALL_MSG_TYPES.map(mt => {
                        const checked = matchFields.msgTypes.includes(mt);
                        return (
                          <button
                            key={mt}
                            type="button"
                            onClick={() => {
                              const next = checked
                                ? matchFields.msgTypes.filter(item => item !== mt)
                                : [...matchFields.msgTypes, mt];
                              updateMatchFields({ msgTypes: next });
                            }}
                            className={`min-h-[34px] rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors sm:min-h-0 sm:h-7 ${
                              checked
                                ? 'border-zinc-900 bg-zinc-900 text-white'
                                : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50'
                            }`}
                          >
                            {mt}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="block space-y-1">
                      <span className="text-[11.5px] font-medium text-zinc-600">{L('关键词（逗号分隔，任一命中）', 'Keywords (comma-separated)')}</span>
                      <input
                        type="text"
                        value={matchFields.keywordsText}
                        onChange={e => updateMatchFields({ keywordsText: e.target.value })}
                        placeholder={L('线上, 故障, 回滚', 'prod, outage, rollback')}
                        className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 text-[12px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11.5px] font-medium text-zinc-600">{L('正则表达式（自动 ReDoS 校验）', 'Regex Pattern (ReDoS Checked)')}</span>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={matchFields.regexPattern}
                          onChange={e => updateMatchFields({ regexPattern: e.target.value })}
                          placeholder="P0|P1|告警"
                          className="h-10 min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[12px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                        />
                        <input
                          type="text"
                          value={matchFields.regexFlags}
                          onChange={e => updateMatchFields({ regexFlags: e.target.value })}
                          aria-label={L('正则标志位', 'Regex flags')}
                          placeholder="i"
                          className="h-10 w-14 rounded-lg border border-zinc-200 bg-white px-2 text-center font-mono text-[12px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                        />
                      </div>
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11.5px] font-medium text-zinc-600">{L('卡片字段名（如 title / *）', 'Card Field Name (e.g. title / *)')}</span>
                      <input
                        type="text"
                        value={matchFields.cardField}
                        onChange={e => updateMatchFields({ cardField: e.target.value })}
                        placeholder="*"
                        className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[12px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11.5px] font-medium text-zinc-600">{L('卡片字段匹配正则', 'Card Field Regex')}</span>
                      <input
                        type="text"
                        value={matchFields.cardPattern}
                        onChange={e => updateMatchFields({ cardPattern: e.target.value })}
                        placeholder="P0|P1|CRITICAL"
                        className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[12px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                      />
                    </label>
                  </div>
                </div>

                {/* 第二道：LLM 精判 */}
                <div className="space-y-2.5 border-t border-zinc-100 pt-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <span className="text-[12.5px] font-semibold text-zinc-800">
                        {L('第二道：轻量 LLM 意图精判（WatchLlmJudge）', 'Stage 2: Lightweight LLM Intent Judge')}
                      </span>
                      <p className="text-[11px] text-zinc-500">
                        {L('仅对通过上方廉价过滤的消息调用；异常、超时或超每分钟 30 次上限均保守按不命中处理。', 'Only runs on messages passing cheap filters; fails closed on timeout, errors, or >30 calls/min.')}
                      </p>
                    </div>
                    <Switch
                      className="shrink-0"
                      size="small"
                      checked={matchFields.llmEnabled}
                      onChange={checked => updateMatchFields({ llmEnabled: checked })}
                    />
                  </div>
                  {matchFields.llmEnabled && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_160px]">
                      <label className="block space-y-1" data-validation-field="lark-watch-llm-question">
                        <span className="text-[11.5px] font-medium text-zinc-600">{L('判定问题（是/否）', 'Classification Question')}<RequiredMark /></span>
                        <input
                          type="text"
                          aria-required="true"
                          aria-invalid={fieldError?.field === 'lark-watch-llm-question'}
                          value={matchFields.llmQuestion}
                          onChange={e => { updateMatchFields({ llmQuestion: e.target.value }); setFieldError(null); }}
                          placeholder={L('群里是否有人在求助具体技术问题？', 'Is someone asking for technical help?')}
                          className={`h-10 w-full rounded-lg border bg-white px-3 text-[12px] text-zinc-900 outline-none sm:h-9 ${fieldError?.field === 'lark-watch-llm-question' ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : 'border-zinc-200 focus:border-zinc-400'}`}
                        />
                        {fieldError?.field === 'lark-watch-llm-question' && <InlineFieldError message={fieldError.message}/>}
                      </label>
                      <div className="space-y-1">
                        <span className="block text-[11.5px] font-medium tabular-nums text-zinc-600">
                          {L(`阈值 ${Math.round(matchFields.llmThreshold * 100)}%`, `Threshold ${Math.round(matchFields.llmThreshold * 100)}%`)}
                        </span>
                        <Slider
                          min={0.5}
                          max={0.95}
                          step={0.05}
                          value={matchFields.llmThreshold}
                          tooltip={{ formatter: val => `${Math.round((val ?? 0) * 100)}%` }}
                          ariaLabelForHandle={L('LLM 判定阈值', 'LLM judge threshold')}
                          onChange={val => updateMatchFields({ llmThreshold: val })}
                          className="my-2"
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ==================== Tab 2: Delivery ==================== */}
            {advancedTab === 'delivery' && (
              <div data-testid="lark-watch-panel-delivery" className="space-y-4 rounded-xl border border-zinc-200/80 bg-white p-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <span className="block text-[12px] font-medium text-zinc-700">{L('交付方式', 'Reply Policy')}</span>
                    <CustomSelect
                      ariaLabel={L('交付方式', 'Reply Policy')}
                      value={spec.reply}
                      onChange={val => setSpec({ ...spec, reply: val as WatchReplyPolicy })}
                      options={[
                        { value: 'thread', label: L('话题内答复（推荐）', 'Reply in thread') },
                        { value: 'quiet', label: L('安静文本 / 摘要', 'Quiet summary') },
                        { value: 'none', label: L('只记录不回复', 'Record only (silent)') }
                      ]}
                      className="h-10 w-full px-3 text-[12.5px] sm:h-9"
                    />
                  </div>

                  <div className="space-y-1">
                    <span className="block text-[12px] font-medium text-zinc-700">{L('会话聚合策略', 'Session Correlation')}</span>
                    <CustomSelect
                      ariaLabel={L('会话聚合策略', 'Session Correlation')}
                      value={spec.correlation}
                      onChange={val => setSpec({ ...spec, correlation: val as WatchCorrelationMode })}
                      options={[
                        { value: 'per_thread', label: L('按话题聚合（per_thread）', 'Per thread') },
                        { value: 'per_message', label: L('每条消息独立（per_message）', 'Per message') },
                        { value: 'per_sender', label: L('按发送人聚合（per_sender）', 'Per sender') },
                        { value: 'template', label: L('自定义模板键（template）', 'Template key') },
                        { value: 'fixed_session', label: L('固定会话（fixed_session）', 'Fixed session') }
                      ]}
                      className="h-10 w-full px-3 text-[12.5px] sm:h-9"
                    />
                  </div>

                  <div className="space-y-1">
                    <span className="block text-[12px] font-medium text-zinc-700">{L('命中确认表情（可选）', 'Ack Emoji (Optional)')}</span>
                    <ReactionEmojiPicker
                      value={spec.ackEmoji ?? ''}
                      onChange={code => setSpec({ ...spec, ackEmoji: code.trim() || undefined })}
                      allowEmpty
                      searchable
                      className=""
                      testId="lark-watch-ack-emoji-picker"
                      ariaLabel={L('命中确认表情', 'Ack Emoji')}
                    />
                  </div>
                </div>

                {spec.correlation === 'template' && (
                  <label className="block space-y-1" data-validation-field="lark-watch-correlation-template">
                    <span className="text-[11.5px] font-medium text-zinc-600">{L('聚合键模板', 'Correlation Template')}<RequiredMark /></span>
                    <input
                      type="text"
                      aria-required="true"
                      aria-invalid={fieldError?.field === 'lark-watch-correlation-template'}
                      value={spec.correlationTemplate ?? ''}
                      onChange={e => { setSpec({ ...spec, correlationTemplate: e.target.value }); setFieldError(null); }}
                      placeholder="{{chatId}}:{{rootId}}"
                      className={`h-10 w-full rounded-lg border bg-white px-3 font-mono text-[12px] text-zinc-900 outline-none sm:h-9 ${fieldError?.field === 'lark-watch-correlation-template' ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : 'border-zinc-200 focus:border-zinc-400'}`}
                    />
                    {fieldError?.field === 'lark-watch-correlation-template' && <InlineFieldError message={fieldError.message}/>}
                  </label>
                )}

                {spec.correlation === 'fixed_session' && (
                  <label className="block space-y-1" data-validation-field="lark-watch-fixed-session">
                    <span className="text-[11.5px] font-medium text-zinc-600">{L('固定会话 ID', 'Fixed Session ID')}<RequiredMark /></span>
                    <input
                      type="text"
                      aria-required="true"
                      aria-invalid={fieldError?.field === 'lark-watch-fixed-session'}
                      value={spec.fixedSessionId ?? ''}
                      onChange={e => { setSpec({ ...spec, fixedSessionId: e.target.value }); setFieldError(null); }}
                      placeholder="sess_xxxxxxxx"
                      className={`h-10 w-full rounded-lg border bg-white px-3 font-mono text-[12px] text-zinc-900 outline-none sm:h-9 ${fieldError?.field === 'lark-watch-fixed-session' ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : 'border-zinc-200 focus:border-zinc-400'}`}
                    />
                    {fieldError?.field === 'lark-watch-fixed-session' && <InlineFieldError message={fieldError.message}/>}
                  </label>
                )}

                <div className="space-y-1.5" data-validation-field="lark-watch-prompt">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-zinc-700">{L('执行 Prompt 模板', 'Prompt Template')}<RequiredMark /></span>
                    <div className="flex flex-wrap gap-1">
                      {WATCH_PROMPT_VARIABLES.map(v => (
                        <button
                          key={v.token}
                          type="button"
                          onClick={() => setSpec({ ...spec, promptTemplate: `${spec.promptTemplate}\n${v.token}` })}
                          className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"
                        >
                          {v.token}
                        </button>
                      ))}
                    </div>
                  </div>
                  <textarea
                    rows={7}
                    aria-required="true"
                    aria-invalid={fieldError?.field === 'lark-watch-prompt'}
                    value={spec.promptTemplate}
                    onChange={e => { setSpec({ ...spec, promptTemplate: e.target.value }); setFieldError(null); }}
                    className={`w-full rounded-xl border bg-white px-3 py-2 font-mono text-[12px] leading-relaxed text-zinc-900 outline-none ${fieldError?.field === 'lark-watch-prompt' ? 'border-red-400 focus:border-red-500 ring-2 ring-red-500/15' : 'border-zinc-200 focus:border-zinc-400'}`}
                  />
                  {fieldError?.field === 'lark-watch-prompt' && <InlineFieldError message={fieldError.message}/>}
                </div>
              </div>
            )}

            {/* ==================== Tab 3: Guard & Dual-Cap Context Window ==================== */}
            {advancedTab === 'guard' && (
              <div
                data-testid="lark-watch-panel-guard"
                data-settings-field="lark-watch-context-window"
                className="space-y-4 rounded-xl border border-zinc-200/80 bg-white p-4"
              >
                {/* 条数 + 时间窗双上限专设区 */}
                <div className="space-y-3 rounded-xl border border-zinc-200/80 bg-zinc-50/55 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Shield size={14} className="text-accent"/>
                      <h4 className="text-[13px] font-semibold text-zinc-900">
                        {L('历史感知上下文双上限（条数 + 时间窗）', 'Historical Context Dual Cap (Count + Time Window)')}
                      </h4>
                    </div>
                    <SettingsStatusPill tone="accent" size="xs">
                      {formatContextWindowBadge(spec.contextMessages, spec.contextMaxAgeMinutes, L)}
                    </SettingsStatusPill>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="block space-y-1">
                      <span className="text-[12px] font-medium text-zinc-700">
                        {L('最多带入历史消息条数（0–20）', 'Max Context Messages (0–20)')}
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={20}
                        value={spec.contextMessages}
                        onChange={e => setSpec({ ...spec, contextMessages: Math.max(0, Math.min(20, Math.floor(Number(e.target.value) || 0))) })}
                        data-testid="lark-watch-context-messages-input"
                        className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 tabular-nums text-[13px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                      />
                    </label>

                    <div className="space-y-1.5">
                      <span className="block text-[12px] font-medium text-zinc-700">
                        {L('时间窗上限（contextMaxAgeMinutes）', 'Max Age Window (contextMaxAgeMinutes)')}
                      </span>
                      {/* 快捷预设档位：10 分钟 / 30 分钟 / 2 小时 / 不限 */}
                      <div className="flex flex-wrap gap-1.5" data-testid="lark-watch-age-presets">
                        {WATCH_CONTEXT_AGE_PRESETS.map(preset => {
                          const active = spec.contextMaxAgeMinutes === preset.minutes;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              aria-pressed={active}
                              data-testid={`lark-watch-age-preset-${preset.id}`}
                              onClick={() => setSpec({ ...spec, contextMaxAgeMinutes: preset.minutes })}
                              className={`min-h-[44px] rounded-lg border px-2.5 text-[12px] font-medium transition-colors sm:min-h-0 sm:h-8 ${
                                active
                                  ? 'border-zinc-900 bg-zinc-900 text-white'
                                  : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
                              }`}
                            >
                              {L(preset.labelZh, preset.labelEn)}
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-2 pt-1">
                        <input
                          type="number"
                          min={1}
                          max={1440}
                          value={spec.contextMaxAgeMinutes ?? ''}
                          placeholder={L('留空表示不限时间', 'Empty = unlimited')}
                          onChange={e => {
                            const raw = e.target.value.trim();
                            if (!raw) {
                              setSpec({ ...spec, contextMaxAgeMinutes: undefined });
                              return;
                            }
                            const val = Math.max(1, Math.min(1440, Math.floor(Number(raw) || 1)));
                            setSpec({ ...spec, contextMaxAgeMinutes: val });
                          }}
                          data-testid="lark-watch-context-age-input"
                          className="h-9 w-36 rounded-lg border border-zinc-200 bg-white px-2.5 tabular-nums text-[12px] text-zinc-900 outline-none focus:border-zinc-400"
                        />
                        <span className="text-[11.5px] text-zinc-500">
                          {L('分钟（1–1440；留空 = 不限时间，兼容旧规则）', 'min (1–1440; empty = unlimited)')}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* 安静群不回退 & 引用原消息豁免说明 */}
                  <div data-testid="lark-watch-quiet-group-note" className="rounded-lg border border-zinc-200/80 bg-white px-3 py-2 text-[11.5px] leading-relaxed text-zinc-600">
                    <strong className="font-semibold text-zinc-800">{L('安静群不回退策略：', 'Quiet-Group No-Fallback Policy: ')}</strong>
                    {L(
                      '条数与时间窗同时生效、取更紧上限。当群内最近窗口不足设定条数甚至为 0 条时，系统按实际条数带入（0 条即只带触发消息），绝不回退去捞更老的历史消息——陈旧上下文比没有上下文更容易误导 Agent。若触发消息显式引用了某条原消息（parentId），该被引用原消息本身豁免时间窗裁切，时间窗仅裁剪旁路群历史。',
                      'Both caps apply together (tighter wins). When fewer or 0 messages exist in the window, the engine never falls back to older stale messages. If the trigger message explicitly quotes a parent message (parentId), that quoted parent is exempt from the time window.'
                    )}
                  </div>
                </div>

                {/* 频率、并发与防循环护栏 */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="block space-y-1">
                    <span className="text-[12px] font-medium text-zinc-700">{L('同群触发冷却（秒）', 'Cooldown (seconds)')}</span>
                    <input
                      type="number"
                      min={0}
                      max={86400}
                      value={spec.cooldownSeconds}
                      onChange={e => setSpec({ ...spec, cooldownSeconds: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
                      className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 tabular-nums text-[12.5px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[12px] font-medium text-zinc-700">{L('每小时最多新建 Case 数', 'Max New Cases / Hour')}</span>
                    <input
                      type="number"
                      min={1}
                      max={500}
                      value={spec.maxNewCasesPerHour}
                      onChange={e => setSpec({ ...spec, maxNewCasesPerHour: Math.max(1, Math.floor(Number(e.target.value) || 1)) })}
                      className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 tabular-nums text-[12.5px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[12px] font-medium text-zinc-700">{L('单个 Case 最大追问轮次', 'Max Turns / Case')}</span>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={spec.maxTurnsPerCase}
                      onChange={e => setSpec({ ...spec, maxTurnsPerCase: Math.max(1, Math.floor(Number(e.target.value) || 1)) })}
                      className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 tabular-nums text-[12.5px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[12px] font-medium text-zinc-700">{L('最大并发值守会话数', 'Max Concurrent Watch Sessions')}</span>
                    <input
                      type="number"
                      min={1}
                      max={20}
                      value={spec.maxConcurrentWatchSessions}
                      onChange={e => setSpec({ ...spec, maxConcurrentWatchSessions: Math.max(1, Math.min(20, Math.floor(Number(e.target.value) || 1))) })}
                      className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 tabular-nums text-[12.5px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                    />
                  </label>
                </div>

                <div className="flex items-center justify-between gap-3 rounded-lg border border-zinc-200/80 px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-medium text-zinc-800">{L('允许匹配其他机器人消息（allowBots）', 'Allow Bot Senders (allowBots)')}</div>
                    <p className="text-[11px] text-zinc-500">
                      {L('默认关闭防止机器人互回循环；仅当需要捕获监控告警机器人卡片时按需开启。', 'Disabled by default to prevent bot-to-bot loops; enable only for monitoring/alert bots.')}
                    </p>
                  </div>
                  <Switch
                    className="shrink-0"
                    size="small"
                    checked={spec.allowBots}
                    onChange={checked => setSpec({ ...spec, allowBots: checked })}
                  />
                </div>

                <label className="block space-y-1">
                  <span className="text-[12px] font-medium text-zinc-700">{L('排除发送人 open_id（逗号分隔）', 'Ignored Sender IDs (comma-separated)')}</span>
                  <input
                    type="text"
                    value={ignoredSendersInput}
                    onChange={e => setIgnoredSendersInput(e.target.value)}
                    placeholder="ou_xxx, ou_yyy"
                    className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[12px] text-zinc-900 outline-none focus:border-zinc-400 sm:h-9"
                  />
                </label>
              </div>
            )}

            {/* ==================== Tab 4: Advanced (Test Panel + Hit Ledger + JSON) ==================== */}
            {advancedTab === 'advanced' && (
              <div data-testid="lark-watch-panel-advanced" className="space-y-4">
                <LarkWatchTestPanel
                  spec={spec}
                  ruleId={editingRuleId ?? undefined}
                  llmConfigured={llmConfigured}
                  canFetchLiveHistory={Boolean(selectedBotForAdvanced)}
                  onQuickUpdateSpec={nextSpec => {
                    setSpec(nextSpec);
                    setMatchFields(extractEditableMatchFields(nextSpec.match));
                  }}
                />

                {/* 命中账本 */}
                <div className="space-y-2.5 rounded-xl border border-zinc-200/80 bg-white p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900">
                      <FileSearch size={14} className="text-zinc-500"/>
                      {L('最近命中账本', 'Recent Watch Hits')}
                    </span>
                    <span className="text-[11px] tabular-nums text-zinc-400">
                      {(hitsQuery.data?.hits ?? []).length} {L('条', 'records')}
                    </span>
                  </div>
                  {(hitsQuery.data?.hits ?? []).length === 0 ? (
                    <p className="rounded-lg border border-dashed border-zinc-200 px-3 py-5 text-center text-[12px] text-zinc-500">
                      {L('暂无实时命中记录。', 'No realtime hit records yet.')}
                    </p>
                  ) : (
                    <div className="max-h-[220px] space-y-1.5 overflow-y-auto">
                      {(hitsQuery.data?.hits ?? []).map(hit => (
                        <div key={hit.id} className="rounded-lg border border-zinc-100 bg-zinc-50/50 px-3 py-2 text-[11.5px]">
                          <div className="flex flex-wrap items-center justify-between gap-1">
                            <span className="font-medium text-zinc-800">{hit.senderName || hit.senderId || L('群成员', 'Member')}</span>
                            <div className="flex items-center gap-1.5">
                              <SettingsStatusPill tone={hit.status === 'triggered' ? 'ok' : hit.status === 'suppressed' ? 'warn' : hit.status === 'failed' ? 'error' : 'neutral'} size="xs">
                                {hit.status}
                              </SettingsStatusPill>
                              <span className="text-[10.5px] tabular-nums text-zinc-400">
                                {L(`带入 ${hit.injectedContextCount} 条`, `${hit.injectedContextCount} ctx`)}
                                {hit.oldestInjectedAgeSeconds !== null ? ` · ${formatWatchAgeSeconds(hit.oldestInjectedAgeSeconds, L)}` : ''}
                              </span>
                            </div>
                          </div>
                          <p className="mt-0.5 truncate text-zinc-600">{hit.messagePreview}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Spec JSON 只读预览 */}
                <details className="rounded-xl border border-zinc-200/80 bg-zinc-50/50 px-3.5 py-2.5">
                  <summary className="flex cursor-pointer items-center gap-1.5 text-[12px] font-medium text-zinc-700">
                    <Code2 size={13}/>
                    {L('查看当前 WatchRuleSpec JSON', 'Inspect WatchRuleSpec JSON')}
                  </summary>
                  <pre className="mt-2 max-h-56 overflow-auto rounded-lg border border-zinc-200 bg-white p-2.5 font-mono text-[11px] text-zinc-700">
                    {JSON.stringify(spec, null, 2)}
                  </pre>
                </details>
              </div>
            )}

            {/* 底部保存 / 启用 / 删除操作栏 */}
            {saveError && (
              <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50/70 px-3 py-2 text-[12px] text-red-700">
                <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
                <span className="break-words">{saveError}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/60 px-3.5 py-2.5">
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] font-medium text-zinc-700">
                  <Switch
                    className="shrink-0"
                    size="small"
                    checked={spec.enabled}
                    onChange={checked => setSpec({ ...spec, enabled: checked })}
                  />
                  <span>{spec.enabled ? L('启用中', 'Enabled') : L('暂停态', 'Paused')}</span>
                </label>
                {editingRuleId && (
                  <button
                    type="button"
                    disabled={deleteMutation.isPending}
                    onClick={() => deleteMutation.mutate(editingRuleId)}
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 text-[12px] font-medium text-red-600 hover:bg-red-50 sm:min-h-0 sm:h-8"
                  >
                    <Trash2 size={12}/>
                    <span>{L('删除规则', 'Delete')}</span>
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setMode('wizard')}
                  className="inline-flex min-h-[40px] items-center gap-1 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-0 sm:h-8"
                >
                  <Sparkles size={12}/>
                  <span>{L('返回向导', 'Back to Wizard')}</span>
                </button>
                <button
                  type="button"
                  disabled={saveMutation.isPending}
                  onClick={handleSaveAdvanced}
                  data-testid="lark-watch-advanced-save"
                  className="ui-press inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-zinc-900 px-4 text-[12.5px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-0 sm:h-8"
                >
                  {saveMutation.isPending ? <LoaderCircle size={13} className="animate-spin"/> : <Save size={13}/>}
                  <span>{editingRuleId ? L('保存修改', 'Save Changes') : L('保存规则', 'Save Rule')}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      {toast.toast}
    </div>
  );
}
