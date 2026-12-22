import { useMemo, useState } from 'react';
import { Slider } from 'antd';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FlaskConical,
  LoaderCircle,
  MessageSquareText,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Sparkles
} from 'lucide-react';
import {
  api,
  type WatchRuleSpec,
  type WatchRuleTestItem,
  type WatchRuleTestResult,
  type WatchWizardTemplateId
} from './api';
import { useBi } from './i18n';
import { SettingsStatusPill } from './settings/SettingsPrimitives';
import {
  buildMatchFromEditableFields,
  buildSampleMessagesForTemplate,
  conditionUsesLlm,
  extractEditableMatchFields,
  formatContextWindowBadge,
  formatWatchAgeSeconds
} from './lark-watch-utils';

export interface LarkWatchTestPanelProps {
  spec: WatchRuleSpec;
  ruleId?: string;
  llmConfigured: boolean;
  templateId?: WatchWizardTemplateId;
  /** 允许在试跑面板内微调关键词 / LLM 问题 / 阈值并即时重跑 */
  onQuickUpdateSpec?: (nextSpec: WatchRuleSpec) => void;
  /** 每次试跑完成回调（向导用于解锁「确认并启用」） */
  onTestCompleted?: (result: WatchRuleTestResult) => void;
  /** 已完成的最近一次试跑结果（受控可选） */
  result?: WatchRuleTestResult | null;
  /** 是否在当前草稿有真实机器人可拉群历史；为 false 时默认引导使用示例消息试跑 */
  canFetchLiveHistory?: boolean;
  compact?: boolean;
}

const SAMPLE_LIMIT_OPTIONS = [20, 50, 100] as const;

export function LarkWatchTestPanel({
  spec,
  ruleId,
  llmConfigured,
  templateId,
  onQuickUpdateSpec,
  onTestCompleted,
  result: controlledResult,
  canFetchLiveHistory = true,
  compact = false
}: LarkWatchTestPanelProps) {
  const L = useBi();
  const [sampleLimit, setSampleLimit] = useState<number>(50);
  const [withLlm, setWithLlm] = useState<boolean>(llmConfigured && conditionUsesLlm(spec.match));
  const [filterMode, setFilterMode] = useState<'matched' | 'all'>('all');
  const [internalResult, setInternalResult] = useState<WatchRuleTestResult | null>(null);
  const [running, setRunning] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [expandedMsgIds, setExpandedMsgIds] = useState<Set<string>>(() => new Set());
  const [showQuickTune, setShowQuickTune] = useState(false);

  const result = controlledResult !== undefined ? controlledResult : internalResult;
  const usesLlm = useMemo(() => conditionUsesLlm(spec.match), [spec.match]);
  const editableFields = useMemo(() => extractEditableMatchFields(spec.match), [spec.match]);

  const runDryRun = async (mode: 'live' | 'sample') => {
    setRunning(true);
    setErrorMessage(null);
    try {
      const sampleMessages = mode === 'sample'
        ? buildSampleMessagesForTemplate(templateId ?? (spec.presetId as WatchWizardTemplateId | undefined), spec.chatId)
        : undefined;
      const data = await api.testLarkWatchRule({
        ...(ruleId ? { ruleId } : {}),
        spec,
        limit: sampleLimit,
        withLlm: usesLlm ? withLlm : false,
        ...(sampleMessages ? { messages: sampleMessages } : {})
      });
      setInternalResult(data);
      onTestCompleted?.(data);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  };

  const toggleExpand = (messageId: string) => {
    setExpandedMsgIds(prev => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  const visibleItems: WatchRuleTestItem[] = useMemo(() => {
    if (!result) return [];
    if (filterMode === 'matched') return result.items.filter(item => item.matched);
    return result.items;
  }, [result, filterMode]);

  const handleQuickPatch = (patch: Partial<ReturnType<typeof extractEditableMatchFields>>) => {
    if (!onQuickUpdateSpec) return;
    const nextFields = { ...editableFields, ...patch };
    const nextMatch = buildMatchFromEditableFields(nextFields);
    onQuickUpdateSpec({ ...spec, match: nextMatch });
  };

  return (
    <div
      data-testid="lark-watch-test-panel"
      className={`min-w-0 space-y-3 rounded-xl border border-zinc-200/80 bg-white ${compact ? 'p-3' : 'p-4'}`}
    >
      {/* 顶部策略对照条：明确区分「评估样本」与「实际注入上下文窗口」 */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900">
              <FlaskConical size={14} className="text-accent"/>
              {L('历史消息试跑验证', 'Historical Dry-Run Verification')}
            </span>
            <SettingsStatusPill tone="accent" size="xs">
              <Clock size={11}/>
              {formatContextWindowBadge(spec.contextMessages, spec.contextMaxAgeMinutes, L)}
            </SettingsStatusPill>
          </div>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-zinc-500">
            {L(
              '评估样本决定本次试跑扫描多少条历史消息；每条命中下方单独展示真正注入 Agent 的上下文条数与最早时间（安静群不足不回退，引用原消息豁免）。',
              'Sample size controls how many past messages are scanned; each hit shows the exact context window injected into the Agent (no stale fallback in quiet chats; quoted parents exempt).'
            )}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {onQuickUpdateSpec && (
            <button
              type="button"
              onClick={() => setShowQuickTune(prev => !prev)}
              data-testid="lark-watch-quick-tune-toggle"
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 sm:min-h-0 sm:h-8"
            >
              <SlidersHorizontal size={12}/>
              <span>{L('微调条件', 'Tune')}</span>
            </button>
          )}
          <button
            type="button"
            disabled={running}
            onClick={() => void runDryRun('sample')}
            data-testid="lark-watch-run-sample-test"
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-[12px] font-medium text-zinc-800 transition-colors hover:bg-zinc-100 disabled:opacity-50 sm:min-h-0 sm:h-8"
          >
            {running ? <LoaderCircle size={12} className="animate-spin"/> : <Sparkles size={12}/>}
            <span>{L('示例消息试跑', 'Run on Samples')}</span>
          </button>
          {canFetchLiveHistory && (
            <button
              type="button"
              disabled={running}
              onClick={() => void runDryRun('live')}
              data-testid="lark-watch-run-live-test"
              className="ui-press inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-0 sm:h-8"
            >
              {running ? <LoaderCircle size={12} className="animate-spin"/> : <Play size={12}/>}
              <span>{result ? L('重新拉群试跑', 'Re-run Live') : L('拉取群历史试跑', 'Run on Group History')}</span>
            </button>
          )}
        </div>
      </div>

      {/* 评估样本条数 & LLM 精判开关 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-100 bg-zinc-50/70 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11.5px] font-medium text-zinc-600">{L('评估样本扫描：', 'Eval Sample:')}</span>
          <div className="inline-flex items-center gap-1">
            {SAMPLE_LIMIT_OPTIONS.map(n => (
              <button
                key={n}
                type="button"
                onClick={() => setSampleLimit(n)}
                className={`min-h-[34px] rounded-md px-2 text-[11.5px] font-medium tabular-nums transition-colors sm:min-h-0 sm:h-6 ${
                  sampleLimit === n
                    ? 'bg-zinc-900 text-white'
                    : 'border border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100'
                }`}
              >
                {L(`近 ${n} 条`, `Last ${n}`)}
              </button>
            ))}
          </div>
        </div>
        {usesLlm && (
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-zinc-600">
            <input
              type="checkbox"
              checked={withLlm}
              disabled={!llmConfigured}
              onChange={e => setWithLlm(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-zinc-300"
            />
            <span>
              {llmConfigured
                ? L('试跑时执行 LLM 精判（--with-llm）', 'Run LLM judge (--with-llm)')
                : L('未配置模型端点（跳过 LLM 精判）', 'No LLM endpoint (skipping LLM judge)')}
            </span>
          </label>
        )}
      </div>

      {/* 即时微调区（关键词 / LLM 问题 / 阈值） */}
      {showQuickTune && onQuickUpdateSpec && (
        <div className="space-y-2.5 rounded-lg border border-zinc-200/80 bg-zinc-50/60 p-3">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-zinc-600">{L('关键词（逗号分隔）', 'Keywords (comma-separated)')}</span>
              <input
                type="text"
                value={editableFields.keywordsText}
                onChange={e => handleQuickPatch({ keywordsText: e.target.value })}
                placeholder={L('例如：告警, 报错, 求助', 'e.g. alert, error, help')}
                className="h-9 w-full rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] text-zinc-900 outline-none focus:border-zinc-400"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-zinc-600">{L('正则预筛表达式', 'Regex Prefilter')}</span>
              <input
                type="text"
                value={editableFields.regexPattern}
                onChange={e => handleQuickPatch({ regexPattern: e.target.value })}
                placeholder={L('例如：P0|P1|告警', 'e.g. P0|P1|alert')}
                className="h-9 w-full rounded-lg border border-zinc-200 bg-white px-2.5 font-mono text-[12px] text-zinc-900 outline-none focus:border-zinc-400"
              />
            </label>
          </div>
          {editableFields.llmEnabled && (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_140px]">
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-zinc-600">{L('LLM 意图判定问题', 'LLM Judge Question')}</span>
                <input
                  type="text"
                  value={editableFields.llmQuestion}
                  onChange={e => handleQuickPatch({ llmQuestion: e.target.value })}
                  className="h-9 w-full rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] text-zinc-900 outline-none focus:border-zinc-400"
                />
              </label>
              <div className="space-y-1">
                <span className="block text-[11px] font-medium tabular-nums text-zinc-600">
                  {L(`置信阈值 ${Math.round(editableFields.llmThreshold * 100)}%`, `Threshold ${Math.round(editableFields.llmThreshold * 100)}%`)}
                </span>
                <Slider
                  min={0.5}
                  max={0.95}
                  step={0.05}
                  value={editableFields.llmThreshold}
                  tooltip={{ formatter: val => `${Math.round((val ?? 0) * 100)}%` }}
                  ariaLabelForHandle={L('置信阈值', 'Confidence threshold')}
                  onChange={val => handleQuickPatch({ llmThreshold: val })}
                  className="my-2"
                />
              </div>
            </div>
          )}
          <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
            <span>{L('调整条件后请重新运行试跑以刷新命中率与上下文预览。', 'Re-run dry-run after tuning to refresh match rate and context previews.')}</span>
            <button
              type="button"
              disabled={running}
              onClick={() => void runDryRun(result?.evaluation.source === 'provided_messages' || !canFetchLiveHistory ? 'sample' : 'live')}
              className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
            >
              <RefreshCw size={11}/>
              {L('立即重跑', 'Re-run now')}
            </button>
          </div>
        </div>
      )}

      {/* 报错提示 */}
      {errorMessage && (
        <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50/70 px-3 py-2 text-[12px] text-red-700">
          <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
          <div className="min-w-0 flex-1 space-y-1">
            <p className="break-words">{errorMessage}</p>
            <button
              type="button"
              onClick={() => void runDryRun('sample')}
              className="text-[11.5px] font-medium text-red-800 underline"
            >
              {L('改用内置示例消息验证规则与双上限窗口', 'Run on built-in sample messages instead')}
            </button>
          </div>
        </div>
      )}

      {/* 试跑结果摘要（双维度卡片：评估样本 vs 实际注入上下文窗口） */}
      {result && (
        <div className="space-y-3" data-testid="lark-watch-test-result">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="rounded-lg border border-zinc-200/80 bg-zinc-50/50 px-3 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-zinc-500">
                  {L('评估样本（Dry-run 扫描范围）', 'Evaluation Sample (Dry-run Scope)')}
                </span>
                <SettingsStatusPill tone={result.evaluation.highHitRateWarning ? 'warn' : 'ok'} size="xs">
                  {L(`命中率 ${(result.evaluation.hitRate * 100).toFixed(1)}%`, `${(result.evaluation.hitRate * 100).toFixed(1)}% hit`)}
                </SettingsStatusPill>
              </div>
              <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[12px] tabular-nums text-zinc-800">
                <span>
                  {L('扫描', 'Scanned')} <strong>{result.evaluation.scannedCount}</strong> {L('条', '')}
                </span>
                <span>
                  {L('廉价通过', 'Cheap pass')} <strong>{result.evaluation.cheapMatchedCount}</strong>
                </span>
                <span>
                  {L('最终命中', 'Matched')} <strong className="text-emerald-700">{result.evaluation.matchedCount}</strong>
                </span>
              </div>
            </div>

            <div className="rounded-lg border border-zinc-200/80 bg-zinc-50/50 px-3 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-zinc-500">
                  {L('实际注入上下文窗口（每条命中）', 'Actual Injected Context Window')}
                </span>
                <SettingsStatusPill tone="info" size="xs">
                  {formatContextWindowBadge(
                    result.contextWindowPolicy.contextMessages,
                    result.contextWindowPolicy.contextMaxAgeMinutes,
                    L
                  )}
                </SettingsStatusPill>
              </div>
              <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[12px] tabular-nums text-zinc-800">
                <span>
                  {L('平均带入', 'Avg')} <strong>{result.injectedWindowSummary.avgInjectedCount}</strong> {L('条', 'msgs')}
                </span>
                <span>
                  {L('最早距触发', 'Oldest')} <strong>{formatWatchAgeSeconds(result.injectedWindowSummary.maxOldestAgeSeconds, L)}</strong>
                </span>
                {result.injectedWindowSummary.quotedParentExemptCount > 0 && (
                  <span className="text-sky-700">
                    {L(`引用豁免 ${result.injectedWindowSummary.quotedParentExemptCount} 次`, `${result.injectedWindowSummary.quotedParentExemptCount} quoted exempt`)}
                  </span>
                )}
              </div>
            </div>
          </div>

          {result.evaluation.highHitRateWarning && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[12px] text-amber-800">
              <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
              <span>
                {L(
                  '本次试跑命中率超过 30%，规则可能过于宽泛，建议收紧关键词/正则或提高 LLM 判定阈值后再启用，避免误打扰群成员。',
                  'Hit rate exceeds 30%. Consider tightening keywords/regex or raising the LLM threshold before enabling.'
                )}
              </span>
            </div>
          )}

          {/* 过滤条 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 p-0.5">
              <button
                type="button"
                onClick={() => setFilterMode('all')}
                className={`min-h-[32px] rounded-md px-2.5 text-[11.5px] font-medium transition-colors sm:min-h-0 sm:h-6 ${
                  filterMode === 'all' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'
                }`}
              >
                {L(`全部 (${result.items.length})`, `All (${result.items.length})`)}
              </button>
              <button
                type="button"
                onClick={() => setFilterMode('matched')}
                className={`min-h-[32px] rounded-md px-2.5 text-[11.5px] font-medium transition-colors sm:min-h-0 sm:h-6 ${
                  filterMode === 'matched' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'
                }`}
              >
                {L(`仅命中 (${result.evaluation.matchedCount})`, `Matched (${result.evaluation.matchedCount})`)}
              </button>
            </div>
            <span className="text-[11px] text-zinc-400">
              {result.evaluation.source === 'provided_messages'
                ? L('来源：场景示例消息（含窗内、超窗与引用原消息）', 'Source: Scenario sample messages')
                : L('来源：目标群真实历史消息', 'Source: Live group history')}
            </span>
          </div>

          {/* 消息列表 */}
          <div className="max-h-[320px] space-y-2 overflow-y-auto pr-0.5">
            {visibleItems.length === 0 ? (
              <div className="rounded-lg border border-dashed border-zinc-200 px-4 py-6 text-center text-[12px] text-zinc-500">
                {L('当前筛选下没有消息记录。', 'No messages under this filter.')}
              </div>
            ) : (
              visibleItems.map(item => {
                const win = item.contextWindow;
                const expanded = expandedMsgIds.has(item.messageId);
                return (
                  <div
                    key={item.messageId}
                    data-testid={`lark-watch-test-item-${item.messageId}`}
                    data-matched={item.matched ? 'true' : 'false'}
                    className={`rounded-lg border px-3 py-2.5 text-[12px] transition-colors ${
                      item.matched
                        ? 'border-emerald-200/90 bg-emerald-50/35'
                        : 'border-zinc-200/75 bg-white'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="font-medium text-zinc-800">{item.senderName}</span>
                        <span className="rounded bg-zinc-100 px-1.5 py-px text-[10px] text-zinc-500">{item.msgType}</span>
                        {item.matched ? (
                          <SettingsStatusPill tone="ok" size="xs">
                            <CheckCircle2 size={10}/>
                            {L('命中', 'Match')}
                          </SettingsStatusPill>
                        ) : (
                          <SettingsStatusPill tone="neutral" size="xs">
                            {item.skippedReason === 'bot_ignored'
                              ? L('已忽略机器人', 'Bot ignored')
                              : item.skippedReason === 'sender_ignored'
                                ? L('已排除发送人', 'Sender ignored')
                                : L('未命中', 'No match')}
                          </SettingsStatusPill>
                        )}
                      </div>
                      {item.llmVerdict && (
                        <span className="text-[11px] tabular-nums text-zinc-500">
                          {L('LLM', 'LLM')} {Math.round(item.llmVerdict.confidence * 100)}% · {item.llmVerdict.reason}
                        </span>
                      )}
                    </div>

                    <p className="mt-1 break-words text-[12px] leading-relaxed text-zinc-700">
                      {item.text || L('（无文本正文）', '(No text body)')}
                    </p>

                    {item.cheapReasons.length > 0 && (
                      <div className="mt-1 text-[11px] text-zinc-500">
                        {L('过滤依据：', 'Matched via: ')}{item.cheapReasons.join(' · ')}
                      </div>
                    )}

                    {/* 命中时清晰展示实际注入上下文窗口（区别于评估样本） */}
                    {item.matched && win && (
                      <div className="mt-2 rounded-md border border-zinc-200/80 bg-white/90 px-2.5 py-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-700">
                            <MessageSquareText size={12} className="shrink-0 text-accent"/>
                            {win.injectedCount === 0 ? (
                              <span>
                                {L('实际注入上下文：0 条（安静群窗内无历史，不回退）', 'Injected context: 0 msgs (quiet window, no stale fallback)')}
                              </span>
                            ) : (
                              <span className="tabular-nums">
                                {L(
                                  `实际注入 ${win.injectedCount} 条（旁路 ${win.ambientInjectedCount} 条 · 最早 ${formatWatchAgeSeconds(win.oldestInjectedAgeSeconds, L)}）`,
                                  `Injected ${win.injectedCount} msgs (${win.ambientInjectedCount} ambient · oldest ${formatWatchAgeSeconds(win.oldestInjectedAgeSeconds, L)})`
                                )}
                              </span>
                            )}
                            {win.quotedParentExempt && (
                              <SettingsStatusPill tone="info" size="xs">
                                {L('引用原消息豁免', 'Quoted parent exempt')}
                              </SettingsStatusPill>
                            )}
                            {win.droppedByAgeCount > 0 && (
                              <span className="text-[10.5px] text-zinc-400">
                                {L(`已裁超窗 ${win.droppedByAgeCount} 条`, `${win.droppedByAgeCount} trimmed by age`)}
                              </span>
                            )}
                          </div>
                          {win.messages.length > 0 && (
                            <button
                              type="button"
                              onClick={() => toggleExpand(item.messageId)}
                              className="inline-flex items-center gap-0.5 text-[11px] font-medium text-zinc-500 hover:text-zinc-900"
                            >
                              {expanded ? <ChevronDown size={12}/> : <ChevronRight size={12}/>}
                              {expanded ? L('收起上下文', 'Hide') : L('查看带入消息', 'Inspect')}
                            </button>
                          )}
                        </div>
                        {expanded && win.messages.length > 0 && (
                          <ul className="mt-1.5 space-y-1 border-t border-zinc-100 pt-1.5 text-[11px] text-zinc-600">
                            {win.messages.map(ctx => (
                              <li key={ctx.messageId} className="flex flex-wrap items-baseline gap-1.5">
                                {ctx.isQuotedParent && (
                                  <span className="rounded bg-sky-50 px-1 py-px text-[10px] font-medium text-sky-700">
                                    {ctx.exemptFromTimeWindow ? L('引用豁免', 'Quoted exempt') : L('被引用', 'Quoted')}
                                  </span>
                                )}
                                <span className="font-medium text-zinc-700">{ctx.senderName}</span>
                                <span className="text-[10.5px] text-zinc-400">
                                  ({formatWatchAgeSeconds(ctx.ageSeconds, L)})
                                </span>
                                <span className="min-w-0 break-words">{ctx.text}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
