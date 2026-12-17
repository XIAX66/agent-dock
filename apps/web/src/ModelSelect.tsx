import { useEffect, useRef, useState } from 'react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { CompactSelect, type CompactOption } from './CompactSelect';
import { bi, getCurrentLocale } from './i18n';
import { withSavedOption } from './lark-config-form';

export const CUSTOM_MODEL_SENTINEL = '__agentdock_custom_model__';

export interface ModelSelectOption {
  id: string;
  name: string;
}

export function buildModelSelectOptions({
  models,
  defaultModel,
  value,
  defaultLabel,
  showMeta = false,
  locale = getCurrentLocale(),
}: {
  models: ModelSelectOption[];
  defaultModel?: string;
  value: string;
  defaultLabel?: string;
  showMeta?: boolean;
  locale?: Locale;
}): CompactOption[] {
  const resolvedDefaultLabel = defaultLabel ?? (
    defaultModel
      ? bi(`Agent 默认（${defaultModel}）`, `Agent Default (${defaultModel})`, locale)
      : bi('Agent 默认模型', 'Agent Default Model', locale)
  );
  return [
    { value: '', label: resolvedDefaultLabel },
    ...withSavedOption(models, value.trim(), locale).map(item => ({
      value: item.id,
      label: item.name,
      ...(showMeta && item.name !== item.id ? { meta: item.id } : {}),
    })),
    {
      value: CUSTOM_MODEL_SENTINEL,
      label: bi('自定义模型 ID…', 'Custom model ID…', locale),
    },
  ];
}

/**
 * 模型选择器：保留探测列表作为快捷候选，同时支持内联切换到手动输入自定义模型 ID，
 * 且在探测列表为空时不禁用，随时可手填或一键切回「跟随 Agent 默认」/ 候选列表。
 */
export function ModelSelect({
  models,
  defaultModel,
  value,
  onChange,
  defaultLabel,
  placeholder,
  inputPlaceholder,
  size = 'default',
  popupWidth = 380,
  disabled = false,
  showMeta = false,
  locale = getCurrentLocale(),
  testIdPrefix,
}: {
  models: ModelSelectOption[];
  defaultModel?: string;
  value: string;
  onChange(value: string): void;
  defaultLabel?: string;
  placeholder?: string;
  inputPlaceholder?: string;
  size?: 'default' | 'sm';
  popupWidth?: number | false;
  disabled?: boolean;
  showMeta?: boolean;
  locale?: Locale;
  testIdPrefix?: string;
}) {
  const [manualMode, setManualMode] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const L = (zh: string, en: string) => bi(zh, en, locale);

  useEffect(() => {
    if (!manualMode) return;
    const rafId = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [manualMode]);

  const options = buildModelSelectOptions({
    models,
    defaultModel,
    value,
    defaultLabel,
    showMeta,
    locale,
  });

  const commitTrimmed = () => {
    const trimmed = value.trim();
    if (trimmed !== value) onChange(trimmed);
  };

  const exitToList = () => {
    commitTrimmed();
    setManualMode(false);
  };

  const resetToDefault = () => {
    onChange('');
    setManualMode(false);
  };

  if (manualMode) {
    return (
      <div
        className={size === 'sm' ? 'min-w-0 max-w-full' : 'mt-1.5 min-w-0 max-w-full'}
        data-testid={testIdPrefix ? `${testIdPrefix}-manual-root` : undefined}
      >
        <input
          ref={inputRef}
          type="text"
          value={value}
          disabled={disabled}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-label={L('自定义模型 ID', 'Custom Model ID')}
          data-testid={testIdPrefix ? `${testIdPrefix}-manual-input` : undefined}
          placeholder={inputPlaceholder ?? L('输入模型 ID，如 claude-sonnet-4', 'Enter model ID, e.g. claude-sonnet-4')}
          onChange={event => onChange(event.target.value)}
          onBlur={commitTrimmed}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.preventDefault();
              exitToList();
            } else if (event.key === 'Enter') {
              event.preventDefault();
              exitToList();
            }
          }}
          className={`ui-field w-full min-w-0 rounded-lg border border-zinc-200 bg-white px-2.5 font-mono text-[16px] text-zinc-900 outline-none placeholder:font-sans placeholder:text-zinc-400 focus:border-zinc-400 disabled:opacity-50 ${
            size === 'sm' ? 'h-10 sm:h-8 sm:text-[12.5px]' : 'h-10 sm:text-[13px]'
          }`}
        />
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11.5px]">
          <button
            type="button"
            disabled={disabled}
            data-testid={testIdPrefix ? `${testIdPrefix}-back-to-list` : undefined}
            onClick={exitToList}
            className="min-h-[28px] rounded px-1 font-medium text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40 sm:min-h-0 sm:py-0.5"
          >
            {L('返回候选列表', 'Back to list')}
          </button>
          <button
            type="button"
            disabled={disabled}
            data-testid={testIdPrefix ? `${testIdPrefix}-reset-default` : undefined}
            onClick={resetToDefault}
            className="min-h-[28px] rounded px-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40 sm:min-h-0 sm:py-0.5"
          >
            {L('跟随 Agent 默认', 'Follow Agent Default')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="min-w-0 max-w-full"
      data-testid={testIdPrefix ? `${testIdPrefix}-select-root` : undefined}
    >
      <CompactSelect
        size={size}
        popupWidth={popupWidth}
        options={options}
        value={value.trim()}
        disabled={disabled}
        placeholder={placeholder ?? L('选择模型', 'Select model')}
        disabledText={L('暂无可用模型', 'No available models')}
        onChange={next => {
          if (next === CUSTOM_MODEL_SENTINEL) {
            setManualMode(true);
            return;
          }
          onChange(next);
        }}
      />
    </div>
  );
}
