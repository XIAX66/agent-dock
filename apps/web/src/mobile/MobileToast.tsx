import { memo } from 'react';
import { useBi } from '../i18n';

export interface MobileToastState {
  id: number;
  text: string;
  tone?: 'info' | 'error';
  undo?: () => void;
}

/** Top-floating undoable toast (`z-[90]`), matching Opus's minimal monochrome capsule. */
export const MobileToast = memo(function MobileToast({
  toast,
  onDismiss
}: {
  toast: MobileToastState | null;
  onDismiss(): void;
}) {
  const L = useBi();
  if (!toast) return null;
  const isError = toast.tone === 'error';
  return (
    <div
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      data-testid="mobile-toast"
      data-tone={toast.tone ?? 'info'}
      className="pointer-events-none absolute inset-x-4 z-[90] flex justify-center"
      style={{ top: 'calc(var(--m-sat) + 52px)' }}
    >
      <div className={`pointer-events-auto flex max-w-full items-center gap-2.5 rounded-2xl px-3.5 py-2.5 text-[13.5px] font-medium shadow-[0_8px_24px_rgba(0,0,0,0.2)] ${
        isError ? 'ui-hub-toast-error' : 'bg-accent text-accent-fg'
      }`}>
        <span className="truncate">{toast.text}</span>
        {toast.undo && (
          <button
            type="button"
            data-testid="mobile-toast-undo"
            onClick={() => {
              const fn = toast.undo;
              onDismiss();
              fn?.();
            }}
            className="h-7 shrink-0 rounded-lg bg-white/20 px-2.5 text-[13px] font-semibold text-current active:opacity-80"
          >
            {L('撤销', 'Undo')}
          </button>
        )}
      </div>
    </div>
  );
});
