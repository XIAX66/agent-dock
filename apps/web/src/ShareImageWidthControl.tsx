import { useEffect, useId, useState } from 'react';
import { AlertCircle, Check, Maximize2, Table2 } from 'lucide-react';
import { HoverTooltip } from './HoverTooltip';
import { useBi, useLocale } from './i18n';
import {
  formatShareImageWidthValidationError,
  matchShareImageWidthPreset,
  SHARE_IMAGE_MAX_WIDTH,
  SHARE_IMAGE_MIN_WIDTH,
  SHARE_IMAGE_WIDTH_PRESETS,
  validateShareImageWidthInput,
  type MarkdownTableWidthHint
} from './share-image-width';

export interface ShareImageWidthControlProps {
  /** 当前生效的具体像素宽度（420–2000）。 */
  widthPx: number;
  onChangeWidthPx(nextWidthPx: number): void;
  /** 可选宽表格检测结果：存在宽表时提供一键展开至具体推荐宽度的快捷操作。 */
  tableHint?: MarkdownTableWidthHint;
  /** sidebar：对话分享图左侧栏；bar：划词分享图顶部工具栏。 */
  layout?: 'sidebar' | 'bar';
  testIdPrefix?: string;
}

/**
 * 统一的导出图片宽度选择器（多档具体宽度预设 + 自定义像素输入 + 宽表一键展开）：
 * - 零浏览器原生控件（无 <select> / <input type="range">）；
 * - 所有档位与状态均对应明确具体 px 数值（560 / 720 / 960 / 1280 / 自定义 420–2000px）；
 * - 支持中英双语、亮暗高对比度及 390px 移动端自适应折行。
 */
export function ShareImageWidthControl({
  widthPx,
  onChangeWidthPx,
  tableHint,
  layout = 'sidebar',
  testIdPrefix = 'share-width'
}: ShareImageWidthControlProps) {
  const L = useBi();
  const locale = useLocale();
  const inputId = useId();
  const errorId = useId();
  const [draft, setDraft] = useState(() => String(widthPx));
  const [validationState, setValidationState] = useState<{
    message: string;
    clamped?: number;
  } | null>(null);

  useEffect(() => {
    setDraft(String(widthPx));
    setValidationState(null);
  }, [widthPx]);

  const activePreset = matchShareImageWidthPreset(widthPx);
  const isCustomActive = activePreset === null;
  const validationError = validationState?.message ?? null;
  const showTableRecommend = Boolean(
    tableHint?.hasWideTable && tableHint.recommendedWidthPx > widthPx
  );
  const showTableReady = Boolean(
    tableHint?.hasWideTable && tableHint.recommendedWidthPx <= widthPx
  );

  const handleSelectPreset = (nextWidth: number) => {
    setDraft(String(nextWidth));
    setValidationState(null);
    onChangeWidthPx(nextWidth);
  };

  const handleDraftChange = (raw: string) => {
    setDraft(raw);
    const result = validateShareImageWidthInput(raw);
    if (result.ok) {
      setValidationState(null);
      if (result.widthPx !== widthPx) {
        onChangeWidthPx(result.widthPx);
      }
      return;
    }
    setValidationState({
      message: formatShareImageWidthValidationError(result, locale),
      clamped: result.clamped
    });
  };

  const handleCommitOrClamp = () => {
    const result = validateShareImageWidthInput(draft);
    if (result.ok) {
      setDraft(String(result.widthPx));
      setValidationState(null);
      if (result.widthPx !== widthPx) {
        onChangeWidthPx(result.widthPx);
      }
      return;
    }
    if (result.clamped !== undefined) {
      setDraft(String(result.clamped));
      setValidationState(null);
      onChangeWidthPx(result.clamped);
      return;
    }
    setDraft(String(widthPx));
    setValidationState(null);
  };

  const recoveryLabel = validationState?.clamped !== undefined
    ? L(`改为 ${validationState.clamped}px`, `Use ${validationState.clamped}px`)
    : L(`恢复 ${widthPx}px`, `Reset ${widthPx}px`);

  if (layout === 'bar') {
    return (
      <div
        data-testid={`${testIdPrefix}-control`}
        className="flex w-full flex-col gap-2"
      >
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="radiogroup"
            aria-label={L('图片宽度档位', 'Image width presets')}
            className="grid grid-cols-4 gap-0.5 rounded-lg bg-zinc-100 p-0.5"
          >
            {SHARE_IMAGE_WIDTH_PRESETS.map(preset => {
              const active = activePreset === preset.id;
              const label = L(preset.zhLabel, preset.enLabel);
              const tooltip = L(preset.zhHint, preset.enHint);
              return (
                <HoverTooltip key={preset.id} content={tooltip}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={`${label} ${preset.widthPx}px`}
                    data-testid={`${testIdPrefix}-preset-${preset.id}`}
                    onClick={() => handleSelectPreset(preset.widthPx)}
                    className={`inline-flex h-8 items-center justify-center gap-1 rounded-[6px] px-2 text-[11.5px] font-medium whitespace-nowrap transition-colors sm:h-6 ${
                      active
                        ? 'bg-white text-zinc-900 shadow-[0_1px_2px_rgba(0,0,0,.08)] ring-1 ring-zinc-200/80'
                        : 'text-zinc-500 hover:text-zinc-900'
                    }`}
                  >
                    <span>{label}</span>
                    <span className="hidden font-mono text-[10px] tabular-nums opacity-70 sm:inline">
                      {preset.widthPx}
                    </span>
                  </button>
                </HoverTooltip>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5">
            <label
              htmlFor={inputId}
              className="text-[11.5px] font-medium whitespace-nowrap text-zinc-500"
            >
              {L('自定义', 'Custom')}
            </label>
            <div
              className={`ui-field-within flex h-8 items-center gap-1 rounded-lg border px-2 transition-colors sm:h-6 ${
                validationError
                  ? 'border-red-300 bg-red-50/40'
                  : isCustomActive
                    ? 'border-zinc-400 bg-white'
                    : 'border-zinc-200 bg-white'
              }`}
            >
              <input
                id={inputId}
                type="text"
                inputMode="numeric"
                value={draft}
                onChange={event => handleDraftChange(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    handleCommitOrClamp();
                  }
                }}
                aria-label={L('自定义图片宽度（像素）', 'Custom image width in pixels')}
                aria-invalid={Boolean(validationError)}
                aria-describedby={validationError ? errorId : undefined}
                data-testid={`${testIdPrefix}-custom-input`}
                placeholder={`${SHARE_IMAGE_MIN_WIDTH}–${SHARE_IMAGE_MAX_WIDTH}`}
                autoComplete="off"
                spellCheck={false}
                className="w-[62px] bg-transparent text-right font-mono text-[11.5px] tabular-nums text-zinc-900 placeholder:text-zinc-400 focus:outline-none sm:w-[52px]"
              />
              <span className="font-mono text-[10.5px] text-zinc-400 select-none">px</span>
            </div>
          </div>

          {showTableRecommend && tableHint && (
            <button
              type="button"
              data-testid={`${testIdPrefix}-fit-table-btn`}
              onClick={() => handleSelectPreset(tableHint.recommendedWidthPx)}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-blue-200 bg-blue-50/80 px-2.5 text-[11.5px] font-medium text-blue-700 transition-colors hover:bg-blue-100/80 sm:h-6"
            >
              <Maximize2 size={11} className="shrink-0"/>
              <span>
                {L(
                  `适配 ${tableHint.maxColumns} 列宽表 (${tableHint.recommendedWidthPx}px)`,
                  `Fit ${tableHint.maxColumns}-col table (${tableHint.recommendedWidthPx}px)`
                )}
              </span>
            </button>
          )}
        </div>

        {validationError && (
          <div
            id={errorId}
            role="alert"
            data-testid={`${testIdPrefix}-error`}
            className="flex flex-wrap items-center gap-2 text-[11px] text-red-600"
          >
            <span className="inline-flex items-center gap-1">
              <AlertCircle size={12} className="shrink-0"/>
              <span>{validationError}</span>
            </span>
            <button
              type="button"
              data-testid={`${testIdPrefix}-error-clamp-btn`}
              onClick={handleCommitOrClamp}
              className="font-medium underline underline-offset-2 hover:text-red-700"
            >
              {recoveryLabel}
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid={`${testIdPrefix}-control`}
      className="space-y-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12.5px] font-medium text-zinc-800">
          {L('图片宽度', 'Image Width')}
        </span>
        <span
          data-testid={`${testIdPrefix}-active-value`}
          className="font-mono text-[11px] font-medium tabular-nums text-zinc-500"
        >
          {widthPx}px
        </span>
      </div>

      <div
        role="radiogroup"
        aria-label={L('图片宽度档位', 'Image width presets')}
        className="grid grid-cols-4 gap-1 rounded-xl bg-zinc-100 p-1"
      >
        {SHARE_IMAGE_WIDTH_PRESETS.map(preset => {
          const active = activePreset === preset.id;
          const label = L(preset.zhLabel, preset.enLabel);
          const tooltip = L(preset.zhHint, preset.enHint);
          return (
            <HoverTooltip key={preset.id} content={tooltip}>
              <button
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={`${label} ${preset.widthPx}px`}
                data-testid={`${testIdPrefix}-preset-${preset.id}`}
                onClick={() => handleSelectPreset(preset.widthPx)}
                className={`flex flex-col items-center justify-center rounded-lg px-1 py-1.5 text-center transition-colors ${
                  active
                    ? 'bg-white text-zinc-900 shadow-[0_1px_2px_rgba(0,0,0,.08)] ring-1 ring-zinc-200/80'
                    : 'text-zinc-500 hover:text-zinc-900'
                }`}
              >
                <span className="text-[11.5px] font-medium leading-4 whitespace-nowrap">{label}</span>
                <span className="mt-0.5 font-mono text-[10px] leading-3 tabular-nums opacity-75">
                  {preset.widthPx}
                </span>
              </button>
            </HoverTooltip>
          );
        })}
      </div>

      {/* Custom pixel width input */}
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={inputId}
            className="text-[11.5px] text-zinc-500"
          >
            {L(
              `自定义宽度（${SHARE_IMAGE_MIN_WIDTH}–${SHARE_IMAGE_MAX_WIDTH}px）`,
              `Custom width (${SHARE_IMAGE_MIN_WIDTH}–${SHARE_IMAGE_MAX_WIDTH}px)`
            )}
          </label>
          <div
            className={`ui-field-within flex h-8 items-center gap-1 rounded-lg border px-2 transition-colors sm:h-7 ${
              validationError
                ? 'border-red-300 bg-red-50/40'
                : isCustomActive
                  ? 'border-zinc-400 bg-white'
                  : 'border-zinc-200 bg-white'
            }`}
          >
            <input
              id={inputId}
              type="text"
              inputMode="numeric"
              value={draft}
              onChange={event => handleDraftChange(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  handleCommitOrClamp();
                }
              }}
              aria-label={L('自定义图片宽度（像素）', 'Custom image width in pixels')}
              aria-invalid={Boolean(validationError)}
              aria-describedby={validationError ? errorId : undefined}
              data-testid={`${testIdPrefix}-custom-input`}
              placeholder={String(widthPx)}
              autoComplete="off"
              spellCheck={false}
              className="w-[66px] bg-transparent text-right font-mono text-[12px] tabular-nums text-zinc-900 placeholder:text-zinc-400 focus:outline-none sm:w-[56px]"
            />
            <span className="font-mono text-[10.5px] text-zinc-400 select-none">px</span>
          </div>
        </div>

        {validationError && (
          <div
            id={errorId}
            role="alert"
            data-testid={`${testIdPrefix}-error`}
            className="flex items-center justify-between gap-2 rounded-lg border border-red-200/90 bg-red-50/75 px-2.5 py-1.5 text-[11px] leading-4 text-red-700"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <AlertCircle size={12} className="shrink-0 text-red-600"/>
              <span>{validationError}</span>
            </span>
            <button
              type="button"
              data-testid={`${testIdPrefix}-error-clamp-btn`}
              onClick={handleCommitOrClamp}
              className="shrink-0 font-medium text-red-700 underline underline-offset-2 hover:text-red-800"
            >
              {recoveryLabel}
            </button>
          </div>
        )}
      </div>

      {/* Wide table smart width suggestion */}
      {showTableRecommend && tableHint && (
        <div
          data-testid={`${testIdPrefix}-wide-table-tip`}
          className="flex items-center justify-between gap-2 rounded-xl border border-blue-200/80 bg-blue-50/70 px-2.5 py-2 text-[11px] leading-4 text-blue-800"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Table2 size={12.5} className="shrink-0 text-blue-600"/>
            <span className="truncate">
              {L(
                `含 ${tableHint.maxColumns} 列宽表，建议加宽`,
                `${tableHint.maxColumns}-col table detected`
              )}
            </span>
          </span>
          <button
            type="button"
            data-testid={`${testIdPrefix}-fit-table-btn`}
            onClick={() => handleSelectPreset(tableHint.recommendedWidthPx)}
            className="shrink-0 rounded-md border border-blue-200 bg-white px-2 py-0.5 font-mono text-[11px] font-medium text-blue-700 transition-colors hover:bg-blue-100/70"
          >
            {L(`展开 ${tableHint.recommendedWidthPx}px`, `Use ${tableHint.recommendedWidthPx}px`)}
          </button>
        </div>
      )}

      {showTableReady && tableHint && (
        <div
          data-testid={`${testIdPrefix}-wide-table-ready`}
          className="flex items-center gap-1.5 text-[11px] text-emerald-700"
        >
          <Check size={12} className="shrink-0"/>
          <span>
            {L(
              `当前宽度已适配 ${tableHint.maxColumns} 列宽表舒展排版`,
              `Width fits ${tableHint.maxColumns}-col table cleanly`
            )}
          </span>
        </div>
      )}
    </div>
  );
}
