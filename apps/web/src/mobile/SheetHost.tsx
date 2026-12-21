import { memo, useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronLeft, X } from 'lucide-react';
import { useBi } from '../i18n';
import { useMobileSheetStore } from './sheet-store';

/**
 * Global Singleton Bottom Sheet Host (`z-[70]`):
 * - Enforces the strict layering invariant: AT MOST 1 sheet surface exists at any moment.
 * - Drill-downs (e.g. Add Tray -> Model Picker / Reasoning Effort) push onto the internal stack
 *   inside the SAME sheet and show a top-left back button (`‹`), never stacking a second overlay.
 * - Supports 60fps pointer drag on the grabber handle to dismiss (down > 100px) or expand (`half` -> `full`).
 */
export const SheetHost = memo(function SheetHost() {
  const L = useBi();
  const stack = useMobileSheetStore(state => state.stack);
  const detent = useMobileSheetStore(state => state.detent);
  const popSheet = useMobileSheetStore(state => state.popSheet);
  const closeSheet = useMobileSheetStore(state => state.closeSheet);
  const setDetent = useMobileSheetStore(state => state.setDetent);

  const sheetRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; y0: number; h0: number; lastDy: number } | null>(null);

  const topFrame = stack.length > 0 ? stack[stack.length - 1] : null;
  const canGoBack = stack.length > 1;

  useEffect(() => {
    if (!topFrame) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (useMobileSheetStore.getState().stack.length > 1) popSheet();
        else closeSheet();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeSheet, popSheet, topFrame]);

  const onGrabPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    dragRef.current = {
      pointerId: event.pointerId,
      y0: event.clientY,
      h0: sheet.getBoundingClientRect().height,
      lastDy: 0
    };
    sheet.style.transition = 'none';
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }, []);

  const onGrabPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const sheet = sheetRef.current;
    if (!drag || !sheet || drag.pointerId !== event.pointerId) return;
    const dy = event.clientY - drag.y0;
    drag.lastDy = dy;
    if (dy > 0) {
      sheet.style.transform = `translate3d(0, ${dy}px, 0)`;
    } else if (topFrame?.expandable && detent === 'half') {
      const maxH = Math.max(drag.h0, window.innerHeight - 56);
      sheet.style.height = `${Math.min(maxH, drag.h0 - dy)}px`;
    }
  }, [detent, topFrame?.expandable]);

  const endGrabDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const sheet = sheetRef.current;
    if (!drag || !sheet || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    sheet.style.transition = '';
    sheet.style.transform = '';
    sheet.style.height = '';
    if (drag.lastDy > 100) {
      closeSheet();
      return;
    }
    if (topFrame?.expandable && detent === 'half' && drag.lastDy < -60) {
      setDetent('full');
    } else if (topFrame?.expandable && detent === 'full' && drag.lastDy > 48) {
      setDetent('half');
    }
  }, [closeSheet, detent, setDetent, topFrame?.expandable]);

  if (!topFrame) return null;

  const heightClass = detent === 'full'
    ? 'h-[calc(100%-var(--m-sat)-8px)]'
    : detent === 'half'
      ? 'h-[60%]'
      : 'max-h-[calc(100%-var(--m-sat)-16px)]';

  return (
    <div
      data-testid="mobile-sheet-host"
      data-sheet-id={topFrame.id}
      data-sheet-depth={stack.length}
      className="absolute inset-0 z-[70] flex flex-col justify-end"
    >
      <div
        data-testid="mobile-sheet-scrim"
        onClick={closeSheet}
        className="absolute inset-0 bg-scrim/30 dark:bg-scrim/55"
      />
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={topFrame.title}
        data-testid={topFrame.testId ?? 'mobile-sheet-surface'}
        className={`ui-phone-sheet relative flex w-full flex-col overflow-hidden rounded-t-[22px] bg-[rgb(var(--elevated))] text-zinc-900 ${heightClass}`}
      >
        <div
          data-testid="mobile-sheet-grabber"
          onPointerDown={onGrabPointerDown}
          onPointerMove={onGrabPointerMove}
          onPointerUp={endGrabDrag}
          onPointerCancel={endGrabDrag}
          className="grid h-6 shrink-0 cursor-grab touch-none place-items-center active:cursor-grabbing"
          aria-hidden="true"
        >
          <span className="h-[5px] w-9 rounded-full bg-zinc-300 dark:bg-zinc-600"/>
        </div>
        <header className="flex shrink-0 items-center gap-1.5 px-4 pb-2">
          {canGoBack && (
            <button
              type="button"
              data-testid="mobile-sheet-back"
              onClick={popSheet}
              aria-label={L('返回上一层', 'Back')}
              className="-ml-2 grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
            >
              <ChevronLeft size={22}/>
            </button>
          )}
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <h3 className="m-0 truncate text-[17px] font-semibold tracking-tight text-zinc-900">
              {topFrame.title}
            </h3>
            {topFrame.subtitle && (
              <span className="truncate text-[12.5px] font-normal text-zinc-500">
                {topFrame.subtitle}
              </span>
            )}
          </div>
          {topFrame.headerRight}
          <button
            type="button"
            data-testid="mobile-sheet-close"
            onClick={closeSheet}
            aria-label={L('关闭面板', 'Close sheet')}
            className="-mr-2 grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-500 active:bg-zinc-100"
          >
            <X size={20}/>
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-3">
          {topFrame.content}
        </div>
      </div>
    </div>
  );
});
