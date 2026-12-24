import { AlertTriangle, RotateCcw } from 'lucide-react';
import { formatModelDisplayId } from '@agent-dock/agent-dock-shared';
import { Spinner } from './Loaders';
import { ModelSelect } from './ModelSelect';
import type { AgentModelAvailabilityState } from './agent-config-form';
import { useBi, useLocale } from './i18n';

export interface AgentDefaultModelFieldProps {
  value: string;
  availability: AgentModelAvailabilityState;
  loading?: boolean;
  error?: string;
  onChange(model: string): void;
}

/**
 * Agent 设置页默认模型选择器（同时适用于内置与自定义 Agent）：
 * - 展示当前持久化的默认 model，支持从已探测列表选择、手填自定义 ID 或一键清空恢复运行时默认；
 * - 当检测到已保存的 model 不在最新可用列表中（或探测异常且存在自定义 model）时，给出清晰警示与一键修复入口。
 */
export function AgentDefaultModelField({
  value,
  availability,
  loading = false,
  error,
  onChange
}: AgentDefaultModelFieldProps) {
  const L = useBi();
  const locale = useLocale();
  const trimmed = value.trim();
  const trimmedDisplay = trimmed ? formatModelDisplayId(trimmed) : '';
  const configuredDisplay = availability.configuredModel ? formatModelDisplayId(availability.configuredModel) : '';
  const suggestedDisplay = availability.suggestedModel ? formatModelDisplayId(availability.suggestedModel) : undefined;
  const runtimeDefaultDisplay = availability.runtimeDefaultModel
    ? formatModelDisplayId(availability.runtimeDefaultModel)
    : undefined;
  const emptyPlaceholder = runtimeDefaultDisplay
    ? runtimeDefaultDisplay
    : L('选择模型或输入自定义 ID', 'Select model or enter custom ID');

  return (
    <div
      data-settings-field="agent-default-model"
      data-testid="agent-default-model-field"
      className="space-y-1.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-[12px] font-medium text-zinc-700">
            {L('默认模型（可选）', 'Default Model (Optional)')}
          </span>
          {availability.isUnavailable ? (
            <span
              data-testid="agent-model-unavailable-badge"
              className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800"
            >
              <AlertTriangle size={11} className="shrink-0 text-amber-600" />
              <span>{L('当前配置不可用', 'Unavailable')}</span>
            </span>
          ) : !trimmed ? (
            <span
              data-testid="agent-model-runtime-default-badge"
              className="inline-flex items-center rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] font-medium text-zinc-500"
            >
              {L('运行时默认', 'Runtime default')}
            </span>
          ) : null}
          {loading && (
            <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
              <Spinner size={11} />
              <span>{L('探测中…', 'Probing…')}</span>
            </span>
          )}
        </div>

        {trimmed && (
          <button
            type="button"
            onClick={() => onChange('')}
            data-testid="agent-model-clear-btn"
            className="inline-flex h-10 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 sm:h-7 sm:px-2 sm:text-[11.5px]"
          >
            <RotateCcw size={12} className="shrink-0" />
            <span>{L('清空恢复默认', 'Reset to default')}</span>
          </button>
        )}
      </div>

      <ModelSelect
        models={availability.availableModels}
        defaultModel={availability.runtimeDefaultModel}
        value={value}
        onChange={onChange}
        size="sm"
        popupWidth={false}
        showMeta
        locale={locale}
        placeholder={emptyPlaceholder}
        inputPlaceholder={L(
          '输入默认模型 ID，留空则跟随运行时默认',
          'Enter default model ID, or leave blank for runtime default'
        )}
        testIdPrefix="agent-default-model"
      />

      {error && (
        <p data-testid="agent-model-error" className="text-[12px] leading-4 text-red-600">
          {error}
        </p>
      )}

      {availability.isUnavailable ? (
        <div
          data-testid="agent-model-unavailable-banner"
          role="alert"
          className="rounded-lg border border-amber-200 bg-amber-50/90 px-3 py-2.5 text-[12px] leading-5 text-amber-900"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-600" />
            <div className="min-w-0 flex-1 space-y-2">
              <p>
                {L(
                  `当前保存的默认模型「${configuredDisplay}」不在该 Agent 最新可用模型列表中，新建会话可能被网关拒绝（如 403）。建议清空恢复运行时默认，或改选可用模型后保存。`,
                  `Saved default model "${configuredDisplay}" is not in this Agent's latest available model list and may be rejected by the gateway (e.g. 403). Clear it to use the runtime default or switch to an available model, then save.`
                )}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => onChange('')}
                  data-testid="agent-model-clear-stale-btn"
                  className="inline-flex h-10 items-center gap-1.5 rounded-md border border-amber-200 bg-white px-3 text-[12px] font-medium text-amber-900 hover:bg-amber-100/70 sm:h-7 sm:px-2.5 sm:text-[11.5px]"
                >
                  <RotateCcw size={12} className="shrink-0" />
                  <span>{L('清空并恢复默认', 'Clear to runtime default')}</span>
                </button>
                {availability.suggestedModel && suggestedDisplay && (
                  <button
                    type="button"
                    onClick={() => onChange(availability.suggestedModel!)}
                    data-testid="agent-model-apply-suggested-btn"
                    className="inline-flex h-10 items-center rounded-md border border-amber-200 bg-amber-100/80 px-3 font-mono text-[12px] font-medium text-amber-950 hover:bg-amber-200/70 sm:h-7 sm:px-2.5 sm:text-[11.5px]"
                  >
                    {L(
                      `切换为 ${suggestedDisplay}`,
                      `Switch to ${suggestedDisplay}`
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : trimmed && availability.probeWarning && availability.availableModels.length === 0 ? (
        <div
          data-testid="agent-model-probe-warning-banner"
          role="status"
          className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2.5 text-[12px] leading-5 text-amber-900"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-600" />
            <div className="min-w-0 flex-1 space-y-2">
              <p>
                {L(
                  `未能读取可用模型列表，且当前持久化了默认模型「${trimmedDisplay}」。若该模型已从网关下线或触发 403，请先清空默认模型并保存后再重新探测。`,
                  `Could not load available models while default model "${trimmedDisplay}" is persisted. If this model is no longer served or returns 403, clear it, save, and re-probe.`
                )}
              </p>
              <button
                type="button"
                onClick={() => onChange('')}
                data-testid="agent-model-clear-stale-btn"
                className="inline-flex h-10 items-center gap-1.5 rounded-md border border-amber-200 bg-white px-3 text-[12px] font-medium text-amber-900 hover:bg-amber-100/70 sm:h-7 sm:px-2.5 sm:text-[11.5px]"
              >
                <RotateCcw size={12} className="shrink-0" />
                <span>{L('清空并恢复默认', 'Clear to runtime default')}</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <p className="text-[11.5px] leading-4 text-zinc-500">
          {L(
            '留空时由 Agent 或模型网关自动选择默认模型；修改后仅对新建会话生效。',
            'Leave empty to let the Agent or gateway choose the default model; applies to new sessions.'
          )}
        </p>
      )}
    </div>
  );
}
