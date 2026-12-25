import { RotateCcw } from 'lucide-react';
import { Input } from 'antd';
import {
  AGENT_MODEL_TIMEOUT_PRESETS,
  AGENT_TIMEOUT_MAX_SECONDS,
  AGENT_TIMEOUT_MIN_SECONDS,
  AGENT_TOOL_TIMEOUT_PRESETS,
  formatAgentTimeoutDuration,
  isValidAgentTimeoutSeconds
} from '@agent-dock/agent-dock-shared';
import { parseAgentTimeoutInput, type AgentTimeoutDefaults } from './agent-config-form';
import { useBi, useLocale } from './i18n';
import { InlineFieldError, SettingsStatusPill } from './settings/SettingsPrimitives';

export interface AgentTimeoutsEditorProps {
  modelTimeout: string;
  modelTimeoutCustom: boolean;
  toolTimeout: string;
  toolTimeoutCustom: boolean;
  defaults: AgentTimeoutDefaults;
  modelError?: string;
  toolError?: string;
  onModelTimeoutChange(value: string): void;
  onModelTimeoutPreset(seconds: number): void;
  onModelTimeoutReset(): void;
  onToolTimeoutChange(value: string): void;
  onToolTimeoutPreset(seconds: number): void;
  onToolTimeoutReset(): void;
}

interface TimeoutFieldRowProps {
  title: string;
  fieldId: string;
  testIdPrefix: string;
  displayValue: string;
  custom: boolean;
  presets: readonly number[];
  resetTargetSeconds: number;
  statusPill?: { tone: 'info' | 'neutral'; label: string };
  helperText: string;
  error?: string;
  onChange(value: string): void;
  onPreset(seconds: number): void;
  onReset(): void;
}

function TimeoutFieldRow({
  title,
  fieldId,
  testIdPrefix,
  displayValue,
  custom,
  presets,
  resetTargetSeconds,
  statusPill,
  helperText,
  error,
  onChange,
  onPreset,
  onReset
}: TimeoutFieldRowProps) {
  const L = useBi();
  const locale = useLocale();
  const parsedSeconds = parseAgentTimeoutInput(displayValue);
  const validSeconds = parsedSeconds !== undefined && isValidAgentTimeoutSeconds(parsedSeconds)
    ? parsedSeconds
    : undefined;
  const durationLabel = validSeconds !== undefined
    ? formatAgentTimeoutDuration(validSeconds, locale)
    : undefined;

  return (
    <div data-settings-field={fieldId} className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-[12.5px] font-medium text-zinc-800">{title}</span>
          {durationLabel && (
            <span className="inline-flex shrink-0 items-center rounded-full border border-zinc-200/85 bg-zinc-50 px-2 py-px text-[11px] font-medium tabular-nums text-zinc-600">
              {durationLabel}
            </span>
          )}
          {!custom && statusPill && (
            <SettingsStatusPill tone={statusPill.tone} size="xs">
              {statusPill.label}
            </SettingsStatusPill>
          )}
        </div>

        {custom && (
          <button
            type="button"
            onClick={onReset}
            data-testid={`${testIdPrefix}-reset-btn`}
            className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 sm:h-7 sm:px-2"
          >
            <RotateCcw size={11.5} className="shrink-0" />
            <span>
              {L(
                `恢复推荐（${formatAgentTimeoutDuration(resetTargetSeconds, 'zh-CN')}）`,
                `Reset (${formatAgentTimeoutDuration(resetTargetSeconds, 'en-US')})`
              )}
            </span>
          </button>
        )}
      </div>

      {/* 校验定位包裹层：输入框置于首个可聚焦元素，确保 focusInvalidField 直接聚焦输入框而非预设按钮 */}
      <div
        data-validation-field={fieldId}
        className="-mx-1 mt-2 rounded-lg p-1"
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="w-full shrink-0 sm:w-40">
            <Input
              aria-label={title}
              aria-invalid={error ? true : undefined}
              inputMode="numeric"
              status={error ? 'error' : undefined}
              value={displayValue}
              suffix={<span className="text-[11px] text-zinc-400">{L('秒', 's')}</span>}
              placeholder={`${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS}`}
              className="font-mono text-[16px] sm:text-[12px]"
              data-testid={`${testIdPrefix}-input`}
              onChange={event => onChange(event.target.value)}
            />
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-1.5" role="group" aria-label={L('快捷时长', 'Quick presets')}>
            {presets.map(preset => {
              const active = validSeconds === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={active}
                  data-testid={`${testIdPrefix}-preset-${preset}`}
                  onClick={() => onPreset(preset)}
                  className={`inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-md border px-2.5 text-[11.5px] font-medium tabular-nums transition-colors sm:h-7 sm:px-2 ${
                    active
                      ? 'border-zinc-900 bg-zinc-900 text-white'
                      : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900'
                  }`}
                >
                  {formatAgentTimeoutDuration(preset, locale)}
                </button>
              );
            })}
          </div>
        </div>

        <InlineFieldError message={error} testId={`${testIdPrefix}-error`} />
      </div>

      <p className="mt-1 text-[11.5px] leading-4 text-zinc-500">
        {helperText}
      </p>
    </div>
  );
}

/**
 * Agent 响应与工具执行超时编辑器（内置与自定义 Agent 通用）：
 * - 直接展示真实具体生效秒数与常用时长档位，不提供虚拟「默认」空占位；
 * - 未自定义时保留高思考深度自动放宽与环境变量覆写语义，自定义后支持一键恢复推荐值。
 */
export function AgentTimeoutsEditor({
  modelTimeout,
  modelTimeoutCustom,
  toolTimeout,
  toolTimeoutCustom,
  defaults,
  modelError,
  toolError,
  onModelTimeoutChange,
  onModelTimeoutPreset,
  onModelTimeoutReset,
  onToolTimeoutChange,
  onToolTimeoutPreset,
  onToolTimeoutReset
}: AgentTimeoutsEditorProps) {
  const L = useBi();

  const displayedModelTimeout = modelTimeoutCustom
    ? modelTimeout
    : String(defaults.baseModelSeconds);
  const displayedToolTimeout = toolTimeoutCustom
    ? toolTimeout
    : String(defaults.baseToolSeconds);

  const modelStatusPill = defaults.envModelSeconds !== undefined
    ? { tone: 'info' as const, label: L('环境变量生效', 'From env') }
    : defaults.relaxesWithReasoningEffort
      ? { tone: 'neutral' as const, label: L('高思考自动放宽', 'Auto-extends on high effort') }
      : undefined;

  const toolStatusPill = defaults.envToolSeconds !== undefined
    ? { tone: 'info' as const, label: L('环境变量生效', 'From env') }
    : undefined;

  const modelHelper = modelTimeoutCustom
    ? L(
        `已固定按设定时长生效，不再随思考深度放宽（范围 ${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS} 秒）。`,
        `Fixed to this duration; high-effort auto-extension is bypassed (${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS}s).`
      )
    : defaults.envModelSeconds !== undefined
      ? L(
          `当前受环境变量影响（${defaults.envModelSeconds} 秒）；直接调整数值可单独覆盖。`,
          `Currently overridden via environment (${defaults.envModelSeconds}s); edit to override directly.`
        )
      : defaults.relaxesWithReasoningEffort
        ? L(
            '高思考深度会自动放宽至 750–900 秒；调整数值后将固定按设定时长生效。',
            'Auto-extends to 750–900s on high reasoning effort; editing fixes the exact duration.'
          )
        : L(
            `等待模型返回内容时的无输出上限（${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS} 秒）。`,
            `Max idle wait for model output (${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS}s).`
          );

  const toolHelper = toolTimeoutCustom
    ? L(
        `工具运行中连续无新输出超过此时长将取消本轮（范围 ${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS} 秒）。`,
        `Cancels the turn if a running tool stays silent for this duration (${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS}s).`
      )
    : defaults.envToolSeconds !== undefined
      ? L(
          `当前受环境变量影响（${defaults.envToolSeconds} 秒）；直接调整数值可单独覆盖。`,
          `Currently overridden via environment (${defaults.envToolSeconds}s); edit to override directly.`
        )
      : L(
          `执行命令或工具期间的无输出上限，自动不低于模型等待超时（${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS} 秒）。`,
          `Max idle time during tool execution; at least the model wait timeout (${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS}s).`
        );

  return (
    <div data-testid="agent-timeouts-editor" className="divide-y divide-zinc-100">
      <TimeoutFieldRow
        title={L('等待模型响应超时', 'Model response timeout')}
        fieldId="agent-model-timeout"
        testIdPrefix="agent-model-timeout"
        displayValue={displayedModelTimeout}
        custom={modelTimeoutCustom}
        presets={AGENT_MODEL_TIMEOUT_PRESETS}
        resetTargetSeconds={defaults.baseModelSeconds}
        statusPill={modelStatusPill}
        helperText={modelHelper}
        error={modelError}
        onChange={onModelTimeoutChange}
        onPreset={onModelTimeoutPreset}
        onReset={onModelTimeoutReset}
      />

      <TimeoutFieldRow
        title={L('工具执行超时', 'Tool execution timeout')}
        fieldId="agent-tool-timeout"
        testIdPrefix="agent-tool-timeout"
        displayValue={displayedToolTimeout}
        custom={toolTimeoutCustom}
        presets={AGENT_TOOL_TIMEOUT_PRESETS}
        resetTargetSeconds={defaults.baseToolSeconds}
        statusPill={toolStatusPill}
        helperText={toolHelper}
        error={toolError}
        onChange={onToolTimeoutChange}
        onPreset={onToolTimeoutPreset}
        onReset={onToolTimeoutReset}
      />
    </div>
  );
}
