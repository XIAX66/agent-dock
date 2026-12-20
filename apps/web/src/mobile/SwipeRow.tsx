import { memo, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { create } from 'zustand';
import { classifySwipeAxis, POST_GESTURE_CLICK_SUPPRESS_MS, shouldSnapSwipeRowOpen, shouldSuppressPostGestureClick } from './gestures';

interface SwipeRowRegistryStore {
  openRowId: string | null;
  setOpenRowId(id: string | null): void;
}

const useSwipeRowRegistry = create<SwipeRowRegistryStore>(set => ({
  openRowId: null,
  setOpenRowId: id => set({ openRowId: id })
}));

export function closeAllSwipeRows() {
  useSwipeRowRegistry.getState().setOpenRowId(null);
}

export interface SwipeActionItem {
  id: string;
  label: string;
  icon: ReactNode;
  tone?: 'muted' | 'ink' | 'danger';
  testId?: string;
  onSelect(): void;
}

const ACTION_BTN_WIDTH = 74;

/**
 * Reusable left-swipeable list row with strict vertical-scroll preservation (`touch-action: pan-y`)
 * and direct DOM transform updates during drag (60fps, zero React re-render per pointermove).
 */
export const SwipeRow = memo(function SwipeRow({
  rowId,
  actions,
  disabled = false,
  children
}: {
  rowId: string;
  actions: readonly SwipeActionItem[];
  disabled?: boolean;
  children: ReactNode;
}) {
  const open = useSwipeRowRegistry(state => state.openRowId === rowId);
  const fgRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const suppressClickUntilRef = useRef(0);
  const gestureRef = useRef<{
    pointerId: number;
    x0: number;
    y0: number;
    base: number;
    dx: number;
    axis: 'pending' | 'horizontal' | 'vertical';
  } | null>(null);

  const totalActionsWidth = actions.length * ACTION_BTN_WIDTH;

  useEffect(() => {
    const fg = fgRef.current;
    if (!fg || dragging) return;
    fg.style.transform = open ? `translate3d(${-totalActionsWidth}px, 0, 0)` : '';
  }, [open, dragging, totalActionsWidth]);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || actions.length === 0) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target;
    if (target instanceof Element && target.closest('[data-swipe-actions]')) return;
    gestureRef.current = {
      pointerId: event.pointerId,
      x0: event.clientX,
      y0: event.clientY,
      base: open ? -totalActionsWidth : 0,
      dx: 0,
      axis: 'pending'
    };
  }, [actions.length, disabled, open, totalActionsWidth]);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;
    const dx = event.clientX - g.x0;
    const dy = event.clientY - g.y0;
    if (g.axis === 'pending') {
      const axis = classifySwipeAxis(dx, dy);
      if (axis === 'pending') return;
      g.axis = axis;
      if (axis === 'vertical') {
        gestureRef.current = null;
        return;
      }
      if (!open && dx > 0) {
        gestureRef.current = null;
        return;
      }
      if (useSwipeRowRegistry.getState().openRowId && useSwipeRowRegistry.getState().openRowId !== rowId) {
        useSwipeRowRegistry.getState().setOpenRowId(null);
      }
      setDragging(true);
    }
    g.dx = dx;
    const nextX = Math.min(0, Math.max(g.base + dx, -totalActionsWidth - 24));
    if (fgRef.current) {
      fgRef.current.style.transform = `translate3d(${nextX}px, 0, 0)`;
    }
  }, [open, rowId, totalActionsWidth]);

  const endGesture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    if (g.axis !== 'horizontal') return;
    setDragging(false);
    const shouldOpen = shouldSnapSwipeRowOpen(g.base, g.dx, totalActionsWidth);
    useSwipeRowRegistry.getState().setOpenRowId(shouldOpen ? rowId : null);
    if (fgRef.current) {
      fgRef.current.style.transform = shouldOpen ? `translate3d(${-totalActionsWidth}px, 0, 0)` : '';
    }
    suppressClickUntilRef.current = Date.now() + POST_GESTURE_CLICK_SUPPRESS_MS;
  }, [rowId, totalActionsWidth]);

  const onClickCapture = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target instanceof Element && target.closest('[data-swipe-actions]')) return;
    if (shouldSuppressPostGestureClick(suppressClickUntilRef.current)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (open) {
      event.preventDefault();
      event.stopPropagation();
      useSwipeRowRegistry.getState().setOpenRowId(null);
    }
  }, [open]);

  if (actions.length === 0) return <>{children}</>;

  return (
    <div
      className="ui-phone-swipe-row"
      data-swipe-row={rowId}
      data-swipe-open={open ? 'true' : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endGesture}
      onPointerCancel={endGesture}
      onClickCapture={onClickCapture}
    >
      <div
        data-swipe-actions=""
        aria-hidden={!open && !dragging}
        className={`absolute inset-y-0 right-0 flex ${open || dragging ? 'visible' : 'invisible'}`}
      >
        {actions.map(action => {
          const toneClass = action.tone === 'danger'
            ? 'bg-red-600 text-white'
            : action.tone === 'ink'
              ? 'bg-zinc-800 text-white dark:bg-zinc-200 dark:text-zinc-900'
              : 'bg-zinc-500 text-white dark:bg-zinc-600 dark:text-zinc-100';
          return (
            <button
              key={action.id}
              type="button"
              tabIndex={open ? 0 : -1}
              data-testid={action.testId}
              onClick={() => {
                useSwipeRowRegistry.getState().setOpenRowId(null);
                action.onSelect();
              }}
              style={{ width: `${ACTION_BTN_WIDTH}px` }}
              className={`flex flex-col items-center justify-center gap-1 text-[12px] font-medium transition-opacity active:opacity-80 ${toneClass}`}
            >
              {action.icon}
              <span>{action.label}</span>
            </button>
          );
        })}
      </div>
      <div ref={fgRef} data-dragging={dragging ? 'true' : undefined} className="ui-phone-swipe-fg">
        {children}
      </div>
    </div>
  );
});
