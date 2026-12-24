import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Switch } from 'antd';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Clock,
  Download,
  FileCode2,
  FileText,
  LoaderCircle,
  Lock,
  ShieldAlert,
  ShieldCheck,
  X
} from 'lucide-react';
import { api, type Agent, type Session } from './api';
import { sessionLabel } from './session-groups';
import { SlidingSegmented } from './ui-controls';
import { useModalFocusTrap } from './useModalFocusTrap';
import { useBi, useLocale } from './i18n';
import {
  getTraceRedactionRuleSpecs,
  isSessionTraceInProgress,
  localeToTraceLang,
  toggleTraceRedactionRule,
  TRACE_REDACTION_RULE_IDS,
  type TraceExportFormat,
  type TraceRedactionRuleId
} from './trace-export-model';

export function TraceExportDialog({
  session,
  agent,
  onClose,
  onDownloaded
}: {
  session: Session;
  agent?: Agent;
  onClose(): void;
  onDownloaded?(filename: string, redacted: boolean): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const lang = localeToTraceLang(locale);
  const panelRef = useRef<HTMLDivElement>(null);
  const downloadBtnRef = useRef<HTMLButtonElement>(null);

  const [format, setFormat] = useState<TraceExportFormat>('md');
  const [redactEnabled, setRedactEnabled] = useState(true);
  const [selectedRules, setSelectedRules] = useState<TraceRedactionRuleId[]>([...TRACE_REDACTION_RULE_IDS]);
  const lastNonEmptyRulesRef = useRef<TraceRedactionRuleId[]>([...TRACE_REDACTION_RULE_IDS]);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string>();

  const tasksQuery = useQuery({
    queryKey: ['tasks', session.id],
    queryFn: () => api.tasks(session.id),
    staleTime: 2_000
  });

  useEffect(() => {
    setError(undefined);
  }, [session.id]);

  useModalFocusTrap({
    panel: panelRef,
    initial: downloadBtnRef,
    dismissible: !downloading,
    onDismiss: onClose
  });

  const tasks = tasksQuery.data ?? [];
  const inProgress = useMemo(() => isSessionTraceInProgress(session, tasks), [session, tasks]);
  const ruleSpecs = useMemo(() => getTraceRedactionRuleSpecs(locale), [locale]);
  const title = sessionLabel(session, agent?.name);
  const allRulesSelected = selectedRules.length === TRACE_REDACTION_RULE_IDS.length;

  const handleToggleRedact = (next: boolean) => {
    setRedactEnabled(next);
    if (next && selectedRules.length === 0) {
      setSelectedRules(
        lastNonEmptyRulesRef.current.length > 0
          ? [...lastNonEmptyRulesRef.current]
          : [...TRACE_REDACTION_RULE_IDS]
      );
    }
  };

  const handleToggleRule = (ruleId: TraceRedactionRuleId) => {
    const next = toggleTraceRedactionRule(selectedRules, ruleId);
    if (next.length === 0) {
      setSelectedRules([]);
      setRedactEnabled(false);
      return;
    }
    lastNonEmptyRulesRef.current = next;
    setSelectedRules(next);
    if (!redactEnabled) setRedactEnabled(true);
  };

  const handleRestoreDefaults = () => {
    const all = [...TRACE_REDACTION_RULE_IDS];
    lastNonEmptyRulesRef.current = all;
    setSelectedRules(all);
    setRedactEnabled(true);
  };

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    setError(undefined);
    try {
      const effectiveRedact = redactEnabled && selectedRules.length > 0;
      const result = await api.downloadSessionTrace({
        sessionId: session.id,
        scope: 'session',
        format,
        lang,
        redact: effectiveRedact,
        ...(effectiveRedact ? { redactRules: selectedRules } : {})
      });
      const objectUrl = URL.createObjectURL(result.blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = result.filename;
      anchor.rel = 'noopener';
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_500);
      onDownloaded?.(result.filename, result.redacted);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : L('导出失败，请稍后重试', 'Export failed. Please try again.'));
    } finally {
      setDownloading(false);
    }
  };

  const formatExt = format === 'json' ? '.json' : '.md';

  return (
    <div
      className="ui-overlay fixed inset-0 z-50 grid place-items-center bg-scrim/35 p-3 sm:p-4"
      onMouseDown={event => {
        if (!downloading && event.currentTarget === event.target) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="trace-export-dialog-title"
        data-testid="trace-export-dialog"
        className="ui-dialog flex max-h-[90dvh] w-full max-w-[520px] flex-col overflow-hidden rounded-[16px] border border-zinc-200 bg-white shadow-[0_24px_72px_rgba(24,24,27,.22)] outline-none"
      >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-zinc-100 px-4 pb-3 pt-3.5 sm:px-5">
          <div className="min-w-0 flex-1">
            <h2 id="trace-export-dialog-title" className="text-[15px] font-semibold leading-snug tracking-[-.01em] text-zinc-900">
              {L('导出会话 Trace', 'Export Session Trace')}
            </h2>
            <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px] leading-4 text-zinc-500">
              <span className="min-w-0 truncate font-medium text-zinc-700" title={title}>{title}</span>
              {tasksQuery.data !== undefined && (
                <span className="shrink-0 whitespace-nowrap tabular-nums text-zinc-500">
                  · {L(`完整会话 · ${tasks.length} 轮`, `Full session · ${tasks.length} ${tasks.length === 1 ? 'turn' : 'turns'}`)}
                </span>
              )}
              {inProgress && (
                <span
                  data-testid="trace-export-inprogress-badge"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sky-50 px-1.5 py-0.5 text-[10.5px] font-medium text-sky-700"
                >
                  <Clock size={10}/>
                  {L('执行中', 'Running')}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            disabled={downloading}
            onClick={onClose}
            aria-label={L('关闭弹窗', 'Close dialog')}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40"
          >
            <X size={15}/>
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden px-4 py-3.5 sm:px-5">
          {/* Format */}
          <div className="min-w-0 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span id="trace-export-format-label" className="text-[12.5px] font-medium text-zinc-800">
                {L('导出格式', 'Format')}
              </span>
              <span className="truncate text-[11.5px] text-zinc-400">
                {format === 'md'
                  ? L('适合阅读与附到 GitHub Issue', 'Readable report for GitHub Issues')
                  : L('含 schemaVersion，便于脚本分析', 'Structured with schemaVersion')}
              </span>
            </div>
            <SlidingSegmented<TraceExportFormat>
              ariaLabel={L('导出格式', 'Export format')}
              value={format}
              onChange={setFormat}
              size="md"
              className="w-full"
              itemClassName="h-8 text-[12.5px]"
              options={[
                {
                  value: 'md',
                  ariaLabel: 'Markdown (.md)',
                  label: (
                    <>
                      <FileText size={13.5} className="shrink-0"/>
                      <span>Markdown</span>
                      <span className="font-mono text-[11px] opacity-60">.md</span>
                    </>
                  )
                },
                {
                  value: 'json',
                  ariaLabel: 'JSON (.json)',
                  label: (
                    <>
                      <FileCode2 size={13.5} className="shrink-0"/>
                      <span>JSON</span>
                      <span className="font-mono text-[11px] opacity-60">.json</span>
                    </>
                  )
                }
              ]}
            />
            {inProgress && (
              <p
                data-testid="trace-export-inprogress-notice"
                className="m-0 flex items-start gap-1.5 rounded-lg bg-sky-50/80 px-2.5 py-1.5 text-[11.5px] leading-4 text-sky-700"
              >
                <Clock size={12.5} className="mt-0.5 shrink-0"/>
                <span>
                  {L(
                    '当前仍在执行中，导出文件将包含截至目前的已持久化记录并标注截止时间。',
                    'Still running: includes all events persisted so far and stamps the snapshot cutoff time.'
                  )}
                </span>
              </p>
            )}
          </div>

          <div className="border-t border-zinc-100"/>

          {/* Redaction Controls */}
          <div className="min-w-0 space-y-2.5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  {redactEnabled
                    ? <ShieldCheck size={14} className="shrink-0 text-emerald-600"/>
                    : <ShieldAlert size={14} className="shrink-0 text-amber-600"/>}
                  <span className="text-[12.5px] font-medium text-zinc-900">
                    {L('自动脱敏', 'Automatic Redaction')}
                  </span>
                  {redactEnabled ? (
                    <span className="rounded-full bg-emerald-50 px-1.5 py-px text-[10.5px] font-medium text-emerald-700">
                      {allRulesSelected
                        ? L('推荐 · 全选 4 项', 'Recommended · 4/4')
                        : L(`已选 ${selectedRules.length}/${TRACE_REDACTION_RULE_IDS.length} 项`, `${selectedRules.length}/${TRACE_REDACTION_RULE_IDS.length} active`)}
                    </span>
                  ) : (
                    <span className="rounded-full bg-amber-50 px-1.5 py-px text-[10.5px] font-medium text-amber-700">
                      {L('未脱敏 · RAW', 'Unredacted · RAW')}
                    </span>
                  )}
                  {redactEnabled && !allRulesSelected && (
                    <button
                      type="button"
                      data-testid="trace-redact-select-all"
                      onClick={handleRestoreDefaults}
                      className="text-[11px] font-medium text-zinc-500 underline-offset-2 hover:text-zinc-900 hover:underline"
                    >
                      {L('恢复全选', 'Select all')}
                    </button>
                  )}
                </div>
                <p className="m-0 mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                  {redactEnabled
                    ? L('命中勾选规则的凭据将替换为 [REDACTED]，并在文件头如实标注生效规则。', 'Checked categories are replaced with [REDACTED] and listed in the export header.')
                    : L('已关闭自动脱敏，导出文件将保留明文凭据与密钥。', 'Redaction is off — exported file will retain plaintext secrets.')}
                </p>
              </div>
              <div className="shrink-0 pt-0.5">
                <Switch
                  className="shrink-0"
                  size="small"
                  checked={redactEnabled}
                  aria-label={L('自动脱敏开关', 'Toggle automatic redaction')}
                  data-testid="trace-redact-toggle"
                  onChange={handleToggleRedact}
                />
              </div>
            </div>

            {redactEnabled ? (
              <div className="min-w-0 space-y-2">
                <div
                  data-testid="trace-redact-rules"
                  className="divide-y divide-zinc-200/65 overflow-hidden rounded-xl border border-zinc-200/85 bg-zinc-50/40"
                >
                  {ruleSpecs.map(rule => {
                    const checked = selectedRules.includes(rule.id);
                    return (
                      <button
                        key={rule.id}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        data-testid={`trace-redact-rule-${rule.id}`}
                        onClick={() => handleToggleRule(rule.id)}
                        className={`flex w-full min-w-0 items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-white/75 ${
                          checked ? '' : 'opacity-65'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`mt-0.5 grid h-[15px] w-[15px] shrink-0 place-items-center rounded-[4px] border transition-colors ${
                            checked
                              ? 'border-zinc-900 bg-zinc-900 text-white'
                              : 'border-zinc-300 bg-white text-transparent'
                          }`}
                        >
                          <Check size={10.5} strokeWidth={2.8}/>
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-[12.5px] font-medium leading-4 text-zinc-900">
                            {rule.title}
                          </span>
                          <span className="mt-0.5 block text-[11px] leading-[1.4] text-zinc-500">
                            {rule.description}
                          </span>
                          <span className="mt-1 flex flex-wrap items-center gap-1 font-mono text-[10.5px] leading-4">
                            <code className="max-w-full break-all rounded bg-zinc-100 px-1.5 py-px text-zinc-500 line-through decoration-zinc-400/75">
                              {rule.before}
                            </code>
                            <ArrowRight size={10} className="shrink-0 text-zinc-400" aria-hidden="true"/>
                            <code className="max-w-full break-all rounded bg-emerald-50 px-1.5 py-px text-emerald-700">
                              {rule.after}
                            </code>
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* What stays intact */}
                <div
                  data-testid="trace-redact-intact-note"
                  className="space-y-0.5 px-0.5 text-[11px] leading-[1.45] text-zinc-500"
                >
                  <p className="m-0">
                    <span className="font-medium text-zinc-700">{L('不会误伤：', 'Kept intact: ')}</span>
                    {L(
                      '保留 input_tokens / output_tokens 等用量计数、模型、耗时、事件顺序、机器 ID 与错误码原文；导出前仍请自查业务文本。',
                      'Preserves input_tokens / output_tokens usage, model, timing, event order, IDs & error codes. Review business text before sharing.'
                    )}
                  </p>
                </div>
              </div>
            ) : (
              <div
                role="alert"
                data-testid="trace-export-raw-warning"
                className="rounded-xl border border-amber-200 bg-amber-50/75 px-3.5 py-3 text-[12px] leading-5"
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle size={14.5} className="mt-0.5 shrink-0 text-amber-600"/>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="font-semibold text-amber-900">
                      {L('未脱敏文件将保留明文凭据', 'Unredacted file will keep plaintext credentials')}
                    </div>
                    <p className="m-0 text-[11.5px] leading-[1.5] text-amber-800">
                      {L(
                        '导出内容会完整保留 Token、Cookie、App Secret、带凭证 URL 与私钥，并在文件头标注「未脱敏（RAW）」。仅限本地自查，请勿直接外发或粘贴到公开 Issue。',
                        'Tokens, Cookies, App Secrets, credentialed URLs, and private keys will remain verbatim, with an UNREDACTED (RAW) banner in the header. Use for local debugging only — never share publicly.'
                      )}
                    </p>
                    <button
                      type="button"
                      data-testid="trace-redact-restore-btn"
                      onClick={handleRestoreDefaults}
                      className="inline-flex items-center text-[11.5px] font-medium text-amber-900 underline underline-offset-2 hover:opacity-80"
                    >
                      {L('重新开启默认脱敏', 'Re-enable default redaction')}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">
              <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-zinc-100 px-4 py-3 sm:px-5">
          <span className="inline-flex items-center gap-1 text-[11.5px] text-zinc-400">
            <Lock size={11} className="shrink-0"/>
            <span>{L('仅本地下载，绝不上传', 'Local download only')}</span>
          </span>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              disabled={downloading}
              onClick={onClose}
              className="ui-press inline-flex h-8 items-center rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
            >
              {L('取消', 'Cancel')}
            </button>
            <button
              ref={downloadBtnRef}
              type="button"
              data-testid="trace-export-download-btn"
              disabled={downloading}
              onClick={() => void handleDownload()}
              className={`ui-press inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[12.5px] font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
                redactEnabled
                  ? 'bg-zinc-900 text-white hover:bg-zinc-700'
                  : 'border border-amber-200 bg-amber-100 text-amber-900 hover:bg-amber-200/75'
              }`}
            >
              {downloading ? <LoaderCircle size={13} className="animate-spin"/> : <Download size={13}/>}
              <span>
                {downloading
                  ? L('正在导出…', 'Exporting…')
                  : redactEnabled
                    ? L(`下载 Trace (${formatExt})`, `Download Trace (${formatExt})`)
                    : L(`下载原文 (${formatExt})`, `Download RAW (${formatExt})`)}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
