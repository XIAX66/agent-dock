import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useBi } from '../i18n';

interface ToastState {
  id: number;
  text: string;
  tone: 'info' | 'error';
  undo?: () => void;
}

/**
 * 顶部居中的墨色小提示条：跟随所在区域居中（停靠抽屉打开时也居中于对话区），不遮挡输入框。
 * 可撤销的操作（跳过、完结、清空引用）统一给 4 秒「撤销」。
 */
export function useHubToast(anchorRef?: { current: HTMLElement | null }) {
  const [toast, setToast] = useState<ToastState>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const seq = useRef(0);

  const dismiss = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    setToast(undefined);
  }, []);

  const show = useCallback((text: string, options: { undo?: () => void; tone?: 'info' | 'error'; durationMs?: number } = {}) => {
    if (timer.current) clearTimeout(timer.current);
    seq.current += 1;
    setToast({ id: seq.current, text, tone: options.tone ?? 'info', ...(options.undo ? { undo: options.undo } : {}) });
    timer.current = setTimeout(() => setToast(undefined), options.durationMs ?? (options.undo ? 4_000 : 2_600));
  }, []);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const node: ReactNode = toast ? <HubToastView key={toast.id} toast={toast} anchorRef={anchorRef} onDismiss={dismiss}/> : null;
  return { node, show, dismiss };
}

function HubToastView({ toast, anchorRef, onDismiss }: { toast: ToastState; anchorRef?: { current: HTMLElement | null }; onDismiss(): void }) {
  const L = useBi();
  const [box, setBox] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    const anchor = anchorRef?.current;
    if (!anchor) { setBox(null); return; }
    const rect = anchor.getBoundingClientRect();
    setBox({ left: rect.left + rect.width / 2, top: rect.top + 12 });
  }, [anchorRef]);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      role="status"
      aria-live="polite"
      data-testid="hub-toast"
      style={box ? { left: box.left, top: box.top } : undefined}
      className={`ui-hub-toast pointer-events-auto fixed z-[90] inline-flex max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-3 rounded-[11px] py-1.5 pl-3.5 text-[13px] ${
        box ? '' : 'left-1/2 top-[calc(64px+env(safe-area-inset-top))]'
      } ${toast.undo ? 'pr-1.5' : 'pr-3.5'} ${toast.tone === 'error' ? 'ui-hub-toast-error' : ''}`}
    >
      <span className="min-w-0 truncate">{toast.text}</span>
      {toast.undo && (
        <button
          type="button"
          data-testid="hub-toast-undo"
          onClick={() => { toast.undo?.(); onDismiss(); }}
          className="h-6 shrink-0 rounded-md px-2 text-[12.5px] opacity-75 transition-opacity hover:bg-white/15 hover:opacity-100"
        >
          {L('撤销', 'Undo')}
        </button>
      )}
    </div>,
    document.body
  );
}
