import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

export const LONG_PRESS_DELAY_MS = 460;
export const LONG_PRESS_MOVE_THRESHOLD_PX = 8;
export const POST_GESTURE_CLICK_SUPPRESS_MS = 600;
export const SWIPE_AXIS_RATIO = 1.2;
export const SWIPE_DEADZONE_PX = 8;
export const SWIPE_QUOTE_ARM_PX = 52;
export const SWIPE_QUOTE_MAX_PX = 72;
export const HOLD_TO_CONFIRM_MS = 800;

export type SwipeAxis = 'pending' | 'horizontal' | 'vertical';

/**
 * Pure directional classifier for touch gestures so vertical scroll is never hijacked.
 */
export function classifySwipeAxis(
  dx: number,
  dy: number,
  deadzonePx = SWIPE_DEADZONE_PX,
  axisRatio = SWIPE_AXIS_RATIO
): SwipeAxis {
  if (Math.hypot(dx, dy) < deadzonePx) return 'pending';
  if (Math.abs(dx) > Math.abs(dy) * axisRatio) return 'horizontal';
  return 'vertical';
}

/**
 * Computes damped horizontal pull offset for right-swipe-to-quote gesture.
 */
export function computeRightSwipeQuoteOffset(dx: number, maxOffset = SWIPE_QUOTE_MAX_PX): {
  offset: number;
  armed: boolean;
  progress: number;
} {
  const clamped = Math.min(Math.max(dx, 0), maxOffset * 1.25) * 0.8;
  const offset = Math.min(clamped, maxOffset);
  return {
    offset,
    armed: offset >= SWIPE_QUOTE_ARM_PX,
    progress: Math.min(offset / SWIPE_QUOTE_ARM_PX, 1)
  };
}

/**
 * Determines whether a left-swipe row should snap open or closed on pointer release.
 */
export function shouldSnapSwipeRowOpen(baseOffset: number, dx: number, actionsWidth: number): boolean {
  if (actionsWidth <= 0) return false;
  return baseOffset + dx < -actionsWidth / 2.4;
}

/**
 * Determines whether a synthetic click right after a long-press / swipe gesture should be suppressed.
 */
export function shouldSuppressPostGestureClick(suppressUntilMs: number, nowMs = Date.now()): boolean {
  return nowMs < suppressUntilMs;
}

/**
 * Leak-free long-press hook that cancels on movement > 8px and suppresses synthetic trailing clicks.
 */
export function useLongPress<T extends HTMLElement = HTMLElement>({
  delayMs = LONG_PRESS_DELAY_MS,
  moveThresholdPx = LONG_PRESS_MOVE_THRESHOLD_PX,
  enabled = true,
  onTrigger
}: {
  delayMs?: number;
  moveThresholdPx?: number;
  enabled?: boolean;
  onTrigger(point: { x: number; y: number }, target: EventTarget | null): void;
}) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const startRef = useRef<{ x: number; y: number } | undefined>(undefined);
  const triggeredRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const onTriggerRef = useRef(onTrigger);
  onTriggerRef.current = onTrigger;

  const cancel = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    startRef.current = undefined;
  }, []);

  useEffect(() => cancel, [cancel]);

  const onPointerDown = useCallback((event: ReactPointerEvent<T>) => {
    if (!enabled) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    cancel();
    triggeredRef.current = false;
    const point = { x: event.clientX, y: event.clientY };
    const target = event.target;
    startRef.current = point;
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      startRef.current = undefined;
      triggeredRef.current = true;
      suppressClickUntilRef.current = Date.now() + POST_GESTURE_CLICK_SUPPRESS_MS;
      onTriggerRef.current(point, target);
    }, delayMs);
  }, [cancel, delayMs, enabled]);

  const onPointerMove = useCallback((event: ReactPointerEvent<T>) => {
    const start = startRef.current;
    if (!start) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > moveThresholdPx) {
      cancel();
    }
  }, [cancel, moveThresholdPx]);

  const finish = useCallback(() => {
    if (triggeredRef.current) {
      suppressClickUntilRef.current = Date.now() + POST_GESTURE_CLICK_SUPPRESS_MS;
    }
    triggeredRef.current = false;
    cancel();
  }, [cancel]);

  const shouldSuppressClick = useCallback(
    () => shouldSuppressPostGestureClick(suppressClickUntilRef.current),
    []
  );

  return {
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: finish,
      onPointerCancel: finish
    },
    cancel,
    shouldSuppressClick
  };
}

/**
 * 0.8s press-and-hold confirmation controller for high-risk actions on mobile.
 * - Pointer press fills progress cleanly over `durationMs` and fires `onConfirm` only if held to completion.
 * - Releasing or leaving early cancels cleanly with zero leaked timers.
 * - Keyboard Enter / Space triggers an accessible two-step confirm ("press again to confirm" within 3s)
 *   so screen-reader and keyboard users are never locked out.
 */
export function useHoldToConfirm({
  durationMs = HOLD_TO_CONFIRM_MS,
  disabled = false,
  onConfirm
}: {
  durationMs?: number;
  disabled?: boolean;
  onConfirm(): void;
}) {
  const [holding, setHolding] = useState(false);
  const [keyboardArmed, setKeyboardArmed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const armTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;

  const clearTimers = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    if (armTimerRef.current !== undefined) {
      clearTimeout(armTimerRef.current);
      armTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const cancelHold = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    setHolding(false);
  }, []);

  const startHold = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    cancelHold();
    setKeyboardArmed(false);
    setHolding(true);
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      setHolding(false);
      onConfirmRef.current();
    }, durationMs);
  }, [cancelHold, disabled, durationMs]);

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (keyboardArmed) {
      if (armTimerRef.current !== undefined) {
        clearTimeout(armTimerRef.current);
        armTimerRef.current = undefined;
      }
      setKeyboardArmed(false);
      onConfirmRef.current();
      return;
    }
    setKeyboardArmed(true);
    if (armTimerRef.current !== undefined) clearTimeout(armTimerRef.current);
    armTimerRef.current = setTimeout(() => {
      armTimerRef.current = undefined;
      setKeyboardArmed(false);
    }, 3_000);
  }, [disabled, keyboardArmed]);

  return {
    holding,
    keyboardArmed,
    cancelHold,
    handlers: {
      onPointerDown: startHold,
      onPointerUp: cancelHold,
      onPointerCancel: cancelHold,
      onPointerLeave: cancelHold,
      onKeyDown
    }
  };
}
