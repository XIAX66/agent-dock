import { useEffect, useRef, useState } from 'react';
import { formatModelDisplayId, type Locale } from '@agent-dock/agent-dock-shared';
import { CompactSelect, type CompactOption } from './CompactSelect';
import { bi, getCurrentLocale } from './i18n';
import { withSavedOption } from './lark-config-form';

export const CUSTOM_MODEL_SENTINEL = '__agentdock_custom_model__';

export interface ModelSelectOption {
  id: string;
  name: string;
  displayId?: string;
  meta?: string;
}

export interface ConcreteSelectState {
  options: CompactOption[];
  displayValue: string;
  resolvedDefault: string;
}

/**
 * 构建具体预选的模型下拉状态（Issue #171）：
 * - 不在列表首位插入虚拟的「Agent 默认（xxx）」项；
 * - 当探测接口返回具体的 defaultModel 时，直接对对应真实选项附轻量「默认」角标并在未显式覆盖时预选该项；
 * - 离线 / 无 defaultModel / 无候选列表时保留「自定义模型 ID…」兜底与清晰占位提示；
 * - 已保存的自定义或下线模型 ID 仍通过 withSavedOption 保留，避免界面回显丢失。
 */
export function buildConcreteModelSelectState({
  models,
  defaultModel,
  value,
  showMeta = false,
  includeCustomEntry = true,
  customEntryLabel,
  locale = getCurrentLocale()
}: {
  models: ModelSelectOption[];
  defaultModel?: string;
  value: string;
  showMeta?: boolean;
  includeCustomEntry?: boolean;
  customEntryLabel?: string;
  locale?: Locale;
}): ConcreteSelectState {
  const trimmedValue = value.trim();
  const trimmedDefault = defaultModel?.trim() || '';
  const defaultBadge = bi('默认', 'Default', locale);

  const baseList = withSavedOption(models, trimmedValue, locale);
  const hasDefaultInList = Boolean(trimmedDefault && baseList.some(item => item.id === trimmedDefault));
  const defaultDisplayId = trimmedDefault ? formatModelDisplayId(trimmedDefault) : '';
  const defaultFallbackItem: ModelSelectOption | undefined = trimmedDefault
    ? {
        id: trimmedDefault,
        name: defaultDisplayId,
        ...(defaultDisplayId !== trimmedDefault ? { displayId: defaultDisplayId } : {})
      }
    : undefined;
  const combined: ModelSelectOption[] = trimmedDefault && !hasDefaultInList && defaultFallbackItem
    ? (() => {
        // 若存在「已保存」兜底项，把它保留在最前，默认模型紧随其后
        if (trimmedValue && baseList[0]?.id === trimmedValue && !models.some(item => item.id === trimmedValue)) {
          return [baseList[0], defaultFallbackItem, ...baseList.slice(1)];
        }
        return [defaultFallbackItem, ...baseList];
      })()
    : baseList;

  const options: CompactOption[] = combined.map(item => {
    const displayId = item.displayId || formatModelDisplayId(item.id);
    const label = item.name === item.id ? displayId : formatModelDisplayId(item.name);
    return {
      value: item.id,
      label,
      ...(trimmedDefault && item.id === trimmedDefault ? { badge: defaultBadge } : {}),
      ...(item.meta
        ? { meta: formatModelDisplayId(item.meta) }
        : showMeta && label !== displayId
          ? { meta: displayId }
          : {})
    };
  });

  if (includeCustomEntry) {
    options.push({
      value: CUSTOM_MODEL_SENTINEL,
      label: customEntryLabel ?? bi('自定义模型 ID…', 'Custom model ID…', locale)
    });
  }

  return {
    options,
    displayValue: trimmedValue || trimmedDefault,
    resolvedDefault: trimmedDefault
  };
}

/**
 * 构建具体预选的推理强度下拉状态（Issue #171）：
 * - 不再插入虚拟的「Agent 默认（medium）」或「跟随默认」选项；
 * - 已知 defaultReasoningEffort 时直接预选对应真实档位并附「默认」角标；
 * - 已保存但不在候选列表中的旧值通过 withSavedOption 保留，避免丢失。
 */
export function buildConcreteReasoningEffortState({
  efforts,
  defaultEffort,
  value,
  fallbackEfforts,
  locale = getCurrentLocale()
}: {
  efforts: ModelSelectOption[];
  defaultEffort?: string;
  value: string;
  fallbackEfforts?: ModelSelectOption[];
  locale?: Locale;
}): ConcreteSelectState {
  const trimmedValue = value.trim();
  const trimmedDefault = defaultEffort?.trim() || '';
  const defaultBadge = bi('默认', 'Default', locale);

  const sourceList = efforts.length > 0 ? efforts : (fallbackEfforts ?? []);
  const baseList = withSavedOption(sourceList, trimmedValue, locale);
  const hasDefaultInList = Boolean(trimmedDefault && baseList.some(item => item.id === trimmedDefault));
  const combined: ModelSelectOption[] = trimmedDefault && !hasDefaultInList
    ? (() => {
        if (trimmedValue && baseList[0]?.id === trimmedValue && !sourceList.some(item => item.id === trimmedValue)) {
          return [baseList[0], { id: trimmedDefault, name: trimmedDefault }, ...baseList.slice(1)];
        }
        return [{ id: trimmedDefault, name: trimmedDefault }, ...baseList];
      })()
    : baseList;

  const options: CompactOption[] = combined.map(item => ({
    value: item.id,
    label: item.name,
    ...(trimmedDefault && item.id === trimmedDefault ? { badge: defaultBadge } : {}),
    ...(item.meta ? { meta: item.meta } : {})
  }));

  return {
    options,
    displayValue: trimmedValue || trimmedDefault,
    resolvedDefault: trimmedDefault
  };
}

export function buildModelSelectOptions({
  models,
  defaultModel,
  value,
  showMeta = false,
  locale = getCurrentLocale()
}: {
  models: ModelSelectOption[];
  defaultModel?: string;
  value: string;
  /** @deprecated 保留兼容签名，不再生成虚拟默认选项。 */
  defaultLabel?: string;
  showMeta?: boolean;
  locale?: Locale;
}): CompactOption[] {
  return buildConcreteModelSelectState({
    models,
    defaultModel,
    value,
    showMeta,
    includeCustomEntry: true,
    locale
  }).options;
}

/**
 * 模型选择器：直接展示探测到的真实模型并预选默认生效模型（附轻量「默认」角标），
 * 同时支持内联切换到手动输入自定义模型 ID，离线或探测列表为空时不禁用。
 */
export function ModelSelect({
  models,
  defaultModel,
  value,
  onChange,
  placeholder,
  inputPlaceholder,
  size = 'default',
  popupWidth = 380,
  disabled = false,
  showMeta = false,
  locale = getCurrentLocale(),
  testIdPrefix
}: {
  models: ModelSelectOption[];
  defaultModel?: string;
  value: string;
  onChange(value: string): void;
  /** @deprecated 仅作无默认模型时的占位回退，不再生成虚拟默认选项。 */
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

  const { options, displayValue, resolvedDefault } = buildConcreteModelSelectState({
    models,
    defaultModel,
    value,
    showMeta,
    includeCustomEntry: true,
    locale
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

  const resolvedDefaultDisplay = resolvedDefault ? formatModelDisplayId(resolvedDefault) : '';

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
          placeholder={
            inputPlaceholder
              ?? (resolvedDefaultDisplay
                ? L(`输入模型 ID（默认 ${resolvedDefaultDisplay}）`, `Enter model ID (default: ${resolvedDefaultDisplay})`)
                : L('输入模型 ID，如 claude-sonnet-4', 'Enter model ID, e.g. claude-sonnet-4'))
          }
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
            {resolvedDefaultDisplay
              ? L(`使用默认（${resolvedDefaultDisplay}）`, `Use default (${resolvedDefaultDisplay})`)
              : L('使用默认模型', 'Use default model')}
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
        value={displayValue}
        disabled={disabled}
        placeholder={
          placeholder
            ?? (models.length === 0
              ? L('未探测到模型（可自定义）', 'No models detected (custom available)')
              : L('选择模型', 'Select model'))
        }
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
