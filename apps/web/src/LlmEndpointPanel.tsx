import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, RefreshCw, Sparkles, Trash2, Wand2 } from 'lucide-react';
import { Input } from 'antd';
import { api, WebAccessDeniedError, type LlmAuthType, type LlmFormat } from './api';
import { CompactSelect } from './CompactSelect';
import { useBi } from './i18n';
import { Spinner } from './Loaders';
import { ConfirmDialog } from './ui-controls';
import { useSettingsDirtyGuard } from './settings/settings-context';
import { focusInvalidField } from './settings/form-validation';
import {
  InlineFieldError,
  RequiredMark,
  SettingsCard,
  SettingsDirtyBar,
  SettingsDisclosureSection,
  SettingsEmptyOrErrorCard,
  SettingsSectionHeader,
  SettingsStatusPill
} from './settings/SettingsPrimitives';

// 与 Agent 表单同一套输入样式：原生 <select> 的高度/圆角/字体不受控，和旁边的输入框
// 放一起会明显不齐，所以下拉一律用 CompactSelect。
const labelClass = 'text-[12px] font-medium text-zinc-700';
const hintClass = 'mt-1 text-[12px] leading-4 text-zinc-400';
const buttonSecondary = 'ui-press flex h-11 items-center justify-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3.5 text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 sm:h-9 sm:rounded-md sm:px-3 sm:text-[12px]';

/** 表单草稿。apiKey 空串的语义是「沿用已存的那把」，所以它不参与「是否已配置」的判断。 */
interface EndpointDraft {
  format: LlmFormat;
  baseUrl: string;
  /** 只在用户真的输入了新密钥时才非空。 */
  apiKey: string;
  model: string;
  /** Anthropic 兼容端点的鉴权头；其他格式不使用。 */
  auth: LlmAuthType;
}

const emptyDraft: EndpointDraft = { format: 'openai-chat', baseUrl: '', apiKey: '', model: '', auth: 'api-key' };

/**
 * 模型端点配置：平台拿模型能力的唯一来源。
 *
 * 一个 Base URL + 一把 Key + 一种线格式 + 一个模型名，一次 HTTP 往返——不再为了用一次
 * 模型去冷启动一个完整 Agent 进程。格式的选项与 Base URL 示例由服务端下发，前端不抄一份。
 */
export function LlmEndpointPanel({ flat = false }: { flat?: boolean } = {}) {
  const L = useBi();
  const queryClient = useQueryClient();
  const state = useQuery({ queryKey: ['llm'], queryFn: api.llm, refetchOnWindowFocus: false });
  // 本机 Agent 配置探测：只读不写，用户点「使用」才应用。403 时不弹访问受限提示，
  // 让面板安静地退回手动配置。
  const detected = useQuery({ queryKey: ['llm-detect'], queryFn: api.detectLlm, refetchOnWindowFocus: false, staleTime: 60_000, retry: false });
  const [draft, setDraft] = useState<EndpointDraft>(emptyDraft);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string }>();
  const [savedNotice, setSavedNotice] = useState<string>();
  const [hydrated, setHydrated] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  // 试跑走流式：增量累积在这里实时渲染。用 ref 存中止函数，面板卸载时要把连接掐掉。
  const [streamed, setStreamed] = useState<string>();
  const [testing, setTesting] = useState(false);
  const abortRef = useRef<(() => void) | undefined>(undefined);
  const savedTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    abortRef.current?.();
    if (savedTimerRef.current !== undefined) window.clearTimeout(savedTimerRef.current);
  }, []);

  const saved = state.data;
  const baseline = useMemo<EndpointDraft>(
    () => ({
      format: saved?.format ?? 'openai-chat',
      baseUrl: saved?.baseUrl ?? '',
      apiKey: '',
      model: saved?.model ?? '',
      auth: saved?.auth ?? 'api-key'
    }),
    [saved?.format, saved?.baseUrl, saved?.model, saved?.auth]
  );

  // 水合：把已存的端点填回表单，但密钥永远留空——服务端不回传它，用户想改再输。
  useEffect(() => {
    if (!saved || hydrated) return;
    setDraft(baseline);
    setHydrated(true);
  }, [saved, hydrated, baseline]);

  const formats = saved?.formats ?? [];
  // 探测失败也要说话：接口 404（服务端还是旧版本）和「本机确实没有配置」如果都静默，
  // 用户只会以为自动识别根本不存在。403 交给访问门静默处理，不弹提示。
  const candidates = detected.data?.candidates ?? [];
  const detectFailed = detected.isError && !(detected.error instanceof WebAccessDeniedError);
  const detectRouteMissing = (detected.error as { status?: number } | null)?.status === 404;
  const activeFormat = formats.find(item => item.value === draft.format);
  const hasKey = Boolean(saved?.apiKeySet);
  const authTypes = saved?.authTypes ?? [];

  const dirty = useMemo(() => {
    return (
      draft.format !== baseline.format
      || draft.baseUrl.trim() !== baseline.baseUrl.trim()
      || draft.model.trim() !== baseline.model.trim()
      || draft.auth !== baseline.auth
      || draft.apiKey.trim().length > 0
    );
  }, [draft, baseline]);

  const missingInitialKey = !hasKey && !draft.apiKey.trim();
  const canSave = Boolean(draft.baseUrl.trim() && draft.model.trim() && draft.format && !missingInitialKey);
  const disabledReason = useMemo(() => {
    if (!draft.baseUrl.trim()) return L('请先填写 Base URL', 'Enter Base URL first');
    if (!draft.model.trim()) return L('请先填写模型 ID', 'Enter Model ID first');
    if (missingInitialKey) return L('首次配置需填写 API Key', 'API Key is required for initial setup');
    return undefined;
  }, [draft.baseUrl, draft.model, missingInitialKey, L]);

  const formatCustomizedCount = (draft.format !== 'openai-chat' ? 1 : 0)
    + (draft.format === 'anthropic-messages' && draft.auth !== 'api-key' ? 1 : 0);

  const patch = (partial: Partial<EndpointDraft>) => {
    setDraft(current => ({ ...current, ...partial }));
    setFeedback(undefined);
    setSavedNotice(undefined);
  };

  const flashSavedNotice = useCallback((message: string) => {
    setSavedNotice(message);
    if (savedTimerRef.current !== undefined) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => setSavedNotice(undefined), 3500);
  }, []);

  const save = useMutation({
    mutationFn: async () => api.saveLlm({
      format: draft.format,
      baseUrl: draft.baseUrl.trim(),
      model: draft.model.trim(),
      auth: draft.auth,
      // 空串不下发：服务端把它当作「沿用已存的密钥」。首次配置已在前端拦截。
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {})
    }),
    onSuccess: result => {
      queryClient.setQueryData(['llm'], (prev: typeof saved) => (
        prev
          ? {
              ...prev,
              ...result,
              configured: true,
              apiKeySet: true
            }
          : result
      ));
      setDraft({
        format: result.format ?? draft.format,
        baseUrl: result.baseUrl ?? draft.baseUrl.trim(),
        apiKey: '',
        model: result.model ?? draft.model.trim(),
        auth: result.auth ?? draft.auth
      });
      setHydrated(true);
      const okMsg = L('配置已保存并生效。', 'Configuration saved and active.');
      setFeedback({ ok: true, message: okMsg });
      flashSavedNotice(okMsg);
      void queryClient.invalidateQueries({ queryKey: ['llm'] });
    },
    onError: error => setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) })
  });

  const applyDetected = useMutation({
    mutationFn: async (id: string) => api.applyDetectedLlm(id),
    onSuccess: result => {
      // 不能只 invalidate 后等水合：旧的 saved（未配置）会先被 effect 灌进表单并
      // 把 hydrated 置回 true，新值就再也进不来了。这里直接用写库结果填。
      queryClient.setQueryData(['llm'], (prev: typeof saved) => (
        prev ? { ...prev, ...result, configured: true, apiKeySet: true } : result
      ));
      setDraft({
        format: result.format ?? 'openai-chat',
        baseUrl: result.baseUrl ?? '',
        apiKey: '',
        model: result.model ?? '',
        auth: result.auth ?? 'api-key'
      });
      setHydrated(true);
      const msg = L(
        '已应用检测到的端点，密钥已保存在服务端；可以直接测试连接或继续修改。',
        'Applied detected endpoint with key saved on the server. Test connection or edit below.'
      );
      setFeedback({ ok: true, message: msg });
      flashSavedNotice(L('已应用并保存检测到的端点', 'Detected endpoint applied & saved'));
      void queryClient.invalidateQueries({ queryKey: ['llm'] });
    },
    onError: error => setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) })
  });

  const clear = useMutation({
    mutationFn: async () => api.clearLlm(),
    onSuccess: () => {
      setClearConfirmOpen(false);
      setDraft(emptyDraft);
      setHydrated(false);
      setStreamed(undefined);
      setFeedback({ ok: true, message: L('已清除模型端点与密钥配置。', 'Model endpoint and API key cleared.') });
      flashSavedNotice(L('已清除端点配置', 'Endpoint cleared'));
      void queryClient.invalidateQueries({ queryKey: ['llm'] });
    },
    onError: error => setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) })
  });

  /**
   * 试跑。走流式把字实时显示出来——冷启动被换成一次 HTTP 往返之后，剩下的等待
   * 主要是模型自己的推理时间，边等边看比盯着转圈好。onDelta 是旁路，最终结果以 done 为准。
   */
  const runTest = useCallback(() => {
    abortRef.current?.();
    setStreamed('');
    setFeedback(undefined);
    setTesting(true);
    abortRef.current = api.testLlmStream({
      onDelta: text => setStreamed(current => (current ?? '') + text),
      onDone: result => {
        setTesting(false);
        // 以 done 的完整文本为准：万一某个增量事件丢了，这里仍能拿到全文。
        setStreamed(result.text);
        setFeedback({
          ok: true,
          message: result.truncated
            ? L('连接测试通过，但回答因长度上限被截断。', 'Connection test passed (response truncated at token limit).')
            : L('连接测试通过，当前配置可用。', 'Connection test passed. Configuration is ready.')
        });
      },
      onFailed: error => {
        setTesting(false);
        setStreamed(undefined);
        setFeedback({ ok: false, message: error.message });
      }
    });
  }, [L]);

  const locateInvalidLlmField = useCallback(() => {
    setSubmitAttempted(true);
    if (!draft.baseUrl.trim()) {
      focusInvalidField({ fieldId: 'llm-base-url' });
      return;
    }
    if (!draft.model.trim()) {
      focusInvalidField({ fieldId: 'llm-model' });
      return;
    }
    if (missingInitialKey) {
      focusInvalidField({ fieldId: 'llm-api-key' });
    }
  }, [draft.baseUrl, draft.model, missingInitialKey]);

  const handleSave = useCallback(async () => {
    if (!canSave) {
      locateInvalidLlmField();
      return false;
    }
    try {
      await save.mutateAsync();
      setSubmitAttempted(false);
      return true;
    } catch {
      return false;
    }
  }, [canSave, locateInvalidLlmField, save]);

  const handleSaveAndTest = useCallback(async () => {
    if (dirty || !saved?.configured) {
      if (!canSave) {
        locateInvalidLlmField();
        return;
      }
      const ok = await handleSave();
      if (!ok) return;
    }
    runTest();
  }, [dirty, saved?.configured, canSave, locateInvalidLlmField, handleSave, runTest]);

  const handleDiscard = useCallback(() => {
    setDraft(baseline);
    setFeedback(undefined);
    setSavedNotice(undefined);
    setSubmitAttempted(false);
  }, [baseline]);

  useSettingsDirtyGuard('llm-endpoint', {
    dirty,
    saving: save.isPending,
    label: L('模型端点', 'Model Endpoint'),
    onSave: handleSave,
    onDiscard: handleDiscard
  });

  const canTest = dirty ? canSave : Boolean(saved?.configured);

  const innerContent = (
    <div className="space-y-4">
      {!flat ? (
        <SettingsSectionHeader
          icon={Sparkles}
          title={L('AI 辅助模型接口（LLM）', 'AI Assist Model Endpoint (LLM)')}
          description={L(
            '自动写标题、AI 写作润色、AI 生成主题与 AI 正则生成均通过此接口直连模型。',
            'Auto-titles, AI writing assist, AI Theme Studio, and AI regex generation call this endpoint directly.'
          )}
          badge={
            saved?.configured
              ? <SettingsStatusPill tone="ok" dot>{L('已配置', 'Configured')}</SettingsStatusPill>
              : <SettingsStatusPill tone="neutral">{L('未配置', 'Not Configured')}</SettingsStatusPill>
          }
          actions={saved?.configured && saved.model ? (
            <span className="max-w-[200px] truncate rounded-md border border-zinc-200/80 bg-zinc-50 px-2 py-0.5 font-mono text-[11px] text-zinc-600" title={saved.model}>
              {saved.model}
            </span>
          ) : undefined}
        />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
          <div className="flex min-w-0 items-center gap-2 text-[12px]">
            <span className={`h-2 w-2 shrink-0 rounded-full ${saved?.configured ? 'bg-emerald-500' : 'bg-zinc-300'}`}/>
            <span className="font-medium text-zinc-800">
              {saved?.configured
                ? (saved.model ? `${L('已连接', 'Configured')} · ${saved.model}` : L('已配置', 'Configured'))
                : L('尚未配置直连模型', 'Not configured')}
            </span>
          </div>
          {candidates.length === 0 && !detectFailed && (
            <button
              type="button"
              onClick={() => void detected.refetch()}
              className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-[12px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 sm:h-7"
              aria-label={L('重新检测本机端点', 'Re-detect local endpoints')}
            >
              <Wand2 size={12}/>
              <span>{L('扫描本机配置', 'Scan local config')}</span>
            </button>
          )}
        </div>
      )}

      {state.isError && (
        <SettingsEmptyOrErrorCard
          kind="error"
          compact
          title={L('读取模型端点配置失败', 'Failed to load model endpoint configuration')}
          description={state.error instanceof Error ? state.error.message : String(state.error)}
          actionLabel={L('重试', 'Retry')}
          onAction={() => void state.refetch()}
        />
      )}

      {candidates.length > 0 ? (
        <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/45 p-3">
          <div className="flex items-center gap-1.5 text-[12px] font-medium text-emerald-800">
            <Wand2 size={13}/>
            <span>{L('检测到本机已有的模型端点', 'Detected local model endpoints')}</span>
          </div>
          <div className="mt-2 space-y-1.5">
            {candidates.map(candidate => (
              <div key={candidate.id} className="flex items-center gap-2 rounded-lg border border-emerald-200/70 bg-white px-2.5 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12px] font-medium text-emerald-900" title={`${candidate.label} · ${candidate.baseUrl} · ${candidate.model}`}>{candidate.label}</div>
                  <div className="truncate font-mono text-[11.5px] text-emerald-700/80" title={`${candidate.baseUrl} · ${candidate.model}`}>{candidate.baseUrl} · {candidate.model}</div>
                </div>
                <button
                  type="button"
                  disabled={applyDetected.isPending}
                  onClick={() => applyDetected.mutate(candidate.id)}
                  className="ui-press flex h-10 shrink-0 items-center gap-1 rounded-lg border border-emerald-300 bg-white px-3 text-[12.5px] font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-40 sm:h-7 sm:rounded-md sm:px-2.5 sm:text-[12px]"
                >
                  {applyDetected.isPending && <Spinner size={11}/>}
                  <span>{L('一键使用', 'Use')}</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : detectFailed ? (
        <SettingsEmptyOrErrorCard
          kind="warning"
          compact
          title={L('自动识别暂不可用', 'Auto-detection unavailable')}
          description={detectRouteMissing
            ? L('服务端暂不支持自动检测，请在下方手动填写。', 'Server does not expose auto-detection yet; enter settings manually below.')
            : detected.error.message}
          actionLabel={L('重试', 'Retry')}
          onAction={() => void detected.refetch()}
        />
      ) : null}

      {/* 首屏核心 3 项：Base URL / Model / API Key */}
      <div className="space-y-3" data-settings-field="llm-endpoint-form">
        <div data-settings-field="llm-base-url" data-validation-field="llm-base-url">
          <span className={labelClass}>{L('接口地址（Base URL）', 'Base URL')}<RequiredMark /></span>
          <Input
            size="large"
            aria-required="true"
            status={submitAttempted && !draft.baseUrl.trim() ? 'error' : undefined}
            data-testid="llm-base-url-input"
            className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
            value={draft.baseUrl}
            placeholder={activeFormat?.baseUrlPlaceholder ?? 'https://api.openai.com/v1'}
            onChange={event => patch({ baseUrl: event.target.value })}
          />
          {submitAttempted && !draft.baseUrl.trim() ? (
            <InlineFieldError message={L('请填写接口地址（Base URL）', 'Enter the endpoint Base URL')} testId="llm-base-url-error"/>
          ) : (
            <p className={hintClass}>{L('带不带 /v1 都可以，会自动补齐。', 'Works with or without trailing /v1.')}</p>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div data-settings-field="llm-model" data-validation-field="llm-model">
            <span className={labelClass}>{L('模型名称（Model ID）', 'Model ID')}<RequiredMark /></span>
            <Input
              size="large"
              aria-required="true"
              status={submitAttempted && !draft.model.trim() ? 'error' : undefined}
              data-testid="llm-model-input"
              className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
              value={draft.model}
              placeholder={L('例如 gpt-5 或 claude-sonnet-4', 'e.g., gpt-5 or claude-sonnet-4')}
              onChange={event => patch({ model: event.target.value })}
            />
            {submitAttempted && !draft.model.trim() ? (
              <InlineFieldError message={L('请填写模型名称（Model ID）', 'Enter the Model ID')} testId="llm-model-error"/>
            ) : (
              <p className={hintClass}>{L('填模型 ID，不是显示名。', 'Enter the model ID, not display name.')}</p>
            )}
          </div>

          <div data-settings-field="llm-api-key" data-validation-field="llm-api-key">
            <div className="flex items-center justify-between gap-2">
              <span className={labelClass}>
                API Key
                {!hasKey && <RequiredMark />}
              </span>
              {hasKey && (
                <SettingsStatusPill tone="ok" size="xs">
                  {L('已保存密钥', 'Key saved')}
                </SettingsStatusPill>
              )}
            </div>
            <Input.Password
              size="large"
              aria-required={!hasKey || undefined}
              status={submitAttempted && missingInitialKey ? 'error' : undefined}
              data-testid="llm-api-key-input"
              className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
              value={draft.apiKey}
              placeholder={hasKey ? L('已保存密钥 · 留空则保持不变', 'Saved key · leave blank to keep') : 'sk-…'}
              autoComplete="off"
              onChange={event => patch({ apiKey: event.target.value })}
            />
            {submitAttempted && missingInitialKey ? (
              <InlineFieldError message={L('首次配置必须填写 API Key 才能保存。', 'API Key is required for initial configuration.')} testId="llm-api-key-error"/>
            ) : (
              <p className={missingInitialKey && (draft.baseUrl.trim() || draft.model.trim()) ? 'mt-1 text-[11.5px] leading-4 text-amber-700' : hintClass}>
                {missingInitialKey && (draft.baseUrl.trim() || draft.model.trim())
                  ? L('首次配置必须填写 API Key 才能保存。', 'API Key is required for initial configuration.')
                  : L('仅存于本机数据库，绝不下发浏览器。', 'Stored locally in SQLite and never exposed to the browser.')}
              </p>
            )}
          </div>
        </div>
      </div>

      {/* 折叠高级区：协议格式与鉴权头 */}
      <SettingsDisclosureSection
        groupId="llm-format-advanced"
        title={L('协议格式与鉴权头（高级）', 'Protocol Format & Auth Header')}
        description={L('按目标接口切换 OpenAI / Anthropic 线协议与鉴权头方式。', 'Switch wire format (OpenAI / Anthropic) and custom auth header.')}
        customizedCount={formatCustomizedCount}
        summaryChips={[
          activeFormat?.label ?? draft.format,
          ...(draft.format === 'anthropic-messages' ? [draft.auth] : [])
        ]}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div data-settings-field="llm-format">
            <span className={labelClass}>{L('接口协议格式', 'Wire Format')}</span>
            <CompactSelect
              popupWidth={360}
              options={formats.map(option => ({ value: option.value, label: option.label, meta: option.value }))}
              value={draft.format}
              placeholder={L('选择格式', 'Select format')}
              disabledText={L('读取中…', 'Loading…')}
              onChange={value => patch({ format: value as LlmFormat })}
            />
          </div>

          {draft.format === 'anthropic-messages' && authTypes.length > 0 && (
            <div data-settings-field="llm-auth-header">
              <span className={labelClass}>{L('鉴权头', 'Auth Header')}</span>
              <CompactSelect
                popupWidth={420}
                options={authTypes.map(option => ({ value: option.value, label: option.label }))}
                value={draft.auth}
                placeholder={L('选择鉴权方式', 'Select auth header')}
                disabledText=""
                onChange={value => patch({ auth: value as LlmAuthType })}
              />
              <p className={hintClass}>
                {L('官方 API Key 用 x-api-key；Claude Code 代理凭证用 Bearer。', 'Use x-api-key for official Anthropic keys; use Bearer for proxy tokens.')}
              </p>
            </div>
          )}
        </div>
      </SettingsDisclosureSection>

      {/* 操作与验证闭环条 */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          type="button"
          data-testid={dirty ? 'llm-save-and-test-btn' : 'llm-test-btn'}
          disabled={testing || save.isPending}
          onClick={() => void handleSaveAndTest()}
          className={`${buttonSecondary} flex-1 sm:flex-none`}
        >
          {testing || (dirty && save.isPending) ? <Spinner size={13}/> : <RefreshCw size={13}/>}
          <span>
            {testing
              ? L('测试连接中…', 'Testing…')
              : dirty
                ? L('保存并测试连接', 'Save & Test Connection')
                : L('测试连接', 'Test Connection')}
          </span>
        </button>

        {saved?.configured && (
          <button
            type="button"
            data-testid="llm-clear-btn"
            disabled={clear.isPending || save.isPending}
            onClick={() => setClearConfirmOpen(true)}
            className={`${buttonSecondary} border-red-200/80 text-red-700 hover:bg-red-50 sm:ml-auto`}
          >
            <Trash2 size={13}/>
            <span>{L('清除配置', 'Clear Config')}</span>
          </button>
        )}
      </div>

      <SettingsDirtyBar
        dirty={dirty}
        saving={save.isPending}
        saveDisabled={!canSave}
        disabledReason={disabledReason}
        disabledAction={!canSave ? { label: L('定位填写', 'Go to field'), onClick: locateInvalidLlmField } : undefined}
        savedMessage={savedNotice}
        errorMessage={!dirty && feedback && !feedback.ok ? feedback.message : undefined}
        sticky={false}
        onInvalidSave={locateInvalidLlmField}
        onSave={() => void handleSave()}
        onDiscard={handleDiscard}
      />

      {/* 流式试跑的实时输出。空串也占位，让用户看到「已经在出了」而不是没反应。 */}
      {streamed !== undefined && (
        <div className="ui-status-banner-in rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2.5">
          <div className="text-[11.5px] font-medium text-zinc-400">
            {L('模型输出', 'Model Output')}
            {testing ? L('（生成中…）', ' (Generating…)') : ''}
          </div>
          <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-zinc-800">
            {streamed || (testing ? '…' : L('（没有返回内容）', '(Empty response)'))}
          </p>
        </div>
      )}

      {feedback && (dirty || feedback.ok) && (
        <div
          role={feedback.ok ? 'status' : 'alert'}
          data-testid="llm-feedback-banner"
          className={`ui-status-banner-in flex items-start gap-2 rounded-xl border px-3 py-2 text-[12px] leading-5 ${
            feedback.ok
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-red-200 bg-red-50 text-red-700'
          }`}
        >
          {feedback.ok
            ? <Check size={13} className="ui-icon-pop mt-0.5 shrink-0"/>
            : <AlertTriangle size={13} className="mt-0.5 shrink-0"/>}
          <span className="min-w-0 break-words">{feedback.message}</span>
        </div>
      )}

      <ConfirmDialog
        open={clearConfirmOpen}
        tone="danger"
        title={L('清除模型端点与密钥？', 'Clear Model Endpoint & API Key?')}
        description={L(
          '清除后将删除服务端保存的 Base URL、模型名与 API Key，AI 写作润色、AI 生成主题与 AI 正则生成将暂停使用。',
          'This removes the saved Base URL, model, and API key from the server. AI writing assist, AI Theme Studio, and AI regex generation will be unavailable until reconfigured.'
        )}
        confirmLabel={L('确认清除', 'Clear Config')}
        busy={clear.isPending}
        error={clear.error instanceof Error ? clear.error.message : undefined}
        onCancel={() => { if (!clear.isPending) setClearConfirmOpen(false); }}
        onConfirm={() => clear.mutate()}
      />
    </div>
  );

  if (flat) {
    return (
      <SettingsCard data-testid="llm-endpoint-panel">
        {innerContent}
      </SettingsCard>
    );
  }

  return (
    <div
      data-testid="llm-endpoint-panel"
      className="min-h-0 flex-1 overflow-y-auto px-3.5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-5"
    >
      <SettingsCard>{innerContent}</SettingsCard>
    </div>
  );
}
