import {
  setComposerEditorMode,
  useComposerEditorMode,
  type ComposerEditorMode
} from './composer-prefs';
import { useT } from './i18n';

const OPTIONS: readonly ComposerEditorMode[] = ['rich', 'plain'] as const;

const THUMB_METRICS = [
  { left: 'calc(2px + (100% - 4px) * 0)', width: 'calc((100% - 4px) / 2)' },
  { left: 'calc(2px + (100% - 4px) / 2)', width: 'calc((100% - 4px) / 2)' }
] as const;

/**
 * 2-segment Composer Editor Mode Switcher (富文本 / 纯文本 | Rich Text / Plain Text).
 */
export function EditorModeSegmented() {
  const mode = useComposerEditorMode();
  const t = useT();
  const index = Math.max(0, OPTIONS.indexOf(mode));
  const thumb = THUMB_METRICS[index] ?? THUMB_METRICS[0];

  const labels: Record<ComposerEditorMode, string> = {
    rich: t('settings.general.input.editorMode.rich'),
    plain: t('settings.general.input.editorMode.plain')
  };

  return (
    <div
      role="radiogroup"
      aria-label={t('settings.general.input.editorMode.ariaGroup')}
      data-testid="editor-mode-segmented"
      className="relative grid min-w-0 w-full grid-cols-2 rounded-lg bg-zinc-100 p-0.5 dark:bg-canvas"
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0.5 rounded-md bg-white shadow-sm ring-1 ring-zinc-200 transition-[left,width] duration-[180ms] ease-[var(--ease-out-expo)] dark:bg-elevated dark:ring-zinc-300/70"
        style={{ left: thumb.left, width: thumb.width }}
      />
      {OPTIONS.map(value => {
        const label = labels[value];
        const active = mode === value;
        return (
          <button
            key={value}
            type="button"
            role="radio"
            data-testid={`editor-mode-option-${value}`}
            aria-checked={active}
            aria-label={label}
            onClick={() => setComposerEditorMode(value)}
            className={`relative z-10 flex h-10 min-w-0 items-center justify-center whitespace-nowrap rounded-md px-1 text-[13px] leading-none transition-colors touch-manipulation active:scale-[.98] sm:h-7 sm:text-[12px] ${
              active ? 'font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-800'
            }`}
          >
            <span className="truncate">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
