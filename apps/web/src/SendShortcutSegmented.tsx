import {
  setComposerSendShortcut,
  useComposerSendShortcut,
  type ComposerSendShortcut
} from './composer-prefs';
import { useT } from './i18n';
import { isMac } from './useShortcuts';

const OPTIONS: readonly ComposerSendShortcut[] = ['enter', 'mod-enter', 'button-only'] as const;

// 按 4:6:5（共 15 份）分配三列宽度：给 `Ctrl+Enter` / `⌘+Enter` 与 `Click only` 充足水平空间，
// 避免在 Pad / 非 macOS 设备或英文界面下出现 `Ctrl+Ent...` 挤压截断。
const THUMB_METRICS = [
  { left: 'calc(3px + (100% - 6px) * 0)', width: 'calc((100% - 6px) * 4 / 15)' },
  { left: 'calc(3px + (100% - 6px) * 4 / 15)', width: 'calc((100% - 6px) * 6 / 15)' },
  { left: 'calc(3px + (100% - 6px) * 10 / 15)', width: 'calc((100% - 6px) * 5 / 15)' }
] as const;

/**
 * 3-segment Composer Send Shortcut Switcher (Enter / ⌘+Enter or Ctrl+Enter / Click only).
 */
export function SendShortcutSegmented() {
  const shortcut = useComposerSendShortcut();
  const t = useT();
  const index = Math.max(0, OPTIONS.indexOf(shortcut));
  const thumb = THUMB_METRICS[index] ?? THUMB_METRICS[0];
  const modKey = isMac() ? '⌘' : 'Ctrl';

  const labels: Record<ComposerSendShortcut, string> = {
    enter: t('settings.general.input.sendShortcut.enter'),
    'mod-enter': t('settings.general.input.sendShortcut.modEnter', { mod: modKey }),
    'button-only': t('settings.general.input.sendShortcut.buttonOnly')
  };

  return (
    <div
      role="radiogroup"
      aria-label={t('settings.general.input.sendShortcut.ariaGroup')}
      data-testid="send-shortcut-segmented"
      className="relative grid min-w-0 w-full shrink-0 grid-cols-[minmax(0,4fr)_minmax(0,6fr)_minmax(0,5fr)] rounded-lg bg-zinc-100 p-[3px] dark:bg-canvas"
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-[3px] rounded-md bg-white shadow-sm ring-1 ring-zinc-200/90 transition-[left,width] duration-[180ms] ease-[var(--ease-out-expo)] dark:bg-elevated dark:ring-zinc-300/70"
        style={{ left: thumb.left, width: thumb.width }}
      />
      {OPTIONS.map(value => {
        const label = labels[value];
        const active = shortcut === value;
        return (
          <button
            key={value}
            type="button"
            role="radio"
            data-testid={`send-shortcut-option-${value}`}
            aria-checked={active}
            aria-label={label}
            onClick={() => setComposerSendShortcut(value)}
            className={`relative z-10 flex h-10 min-w-0 items-center justify-center whitespace-nowrap rounded-md px-1.5 text-[13px] leading-none transition-colors touch-manipulation active:scale-[.98] sm:h-[30px] sm:text-[12px] ${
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
