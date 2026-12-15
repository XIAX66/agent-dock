import {
  setComposerSendShortcut,
  useComposerSendShortcut,
  type ComposerSendShortcut
} from './composer-prefs';
import { useT } from './i18n';
import { isMac } from './useShortcuts';

const OPTIONS: readonly ComposerSendShortcut[] = ['enter', 'mod-enter', 'button-only'] as const;

const THUMB_METRICS = [
  { left: 'calc(2px + (100% - 4px) * 0)', width: 'calc((100% - 4px) / 3)' },
  { left: 'calc(2px + (100% - 4px) / 3)', width: 'calc((100% - 4px) / 3)' },
  { left: 'calc(2px + (100% - 4px) * 2 / 3)', width: 'calc((100% - 4px) / 3)' }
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
      className="relative grid min-w-0 w-full grid-cols-3 rounded-lg bg-zinc-100 p-0.5 dark:bg-canvas"
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0.5 rounded-md bg-white shadow-sm ring-1 ring-zinc-200 transition-[left,width] duration-[180ms] ease-[var(--ease-out-expo)] dark:bg-elevated dark:ring-zinc-300/70"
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
