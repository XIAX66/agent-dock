import { useEffect, useRef, useState } from 'react';
import { blurActiveEditableElement, isEditableElement } from '../mobile-ui';

/** Minimum shrink in visualViewport height (px) that reliably indicates a virtual keyboard is open. */
export const KEYBOARD_HEIGHT_DELTA_PX = 120;

/**
 * Maximum height delta (px) attributable to iOS Safari dynamic top/bottom toolbar transitions
 * (e.g. collapsed 844px vs expanded 715px = 129px) rather than an open virtual keyboard.
 */
export const SAFARI_TOOLBAR_DRIFT_MAX_PX = 180;

/** Match tolerance (px) between layout height (`innerHeight`/`clientHeight`) and `visualViewport.height`. */
const LAYOUT_SYNC_TOLERANCE_PX = 40;

/** Max width variance (px) for treating shrink->expand as a same-orientation keyboard dismissal. */
const SAME_ORIENTATION_WIDTH_TOLERANCE_PX = 20;

/** Debounce on `focusout` to prevent flicker when moving focus between adjacent composer controls. */
const FOCUSOUT_DEBOUNCE_MS = 60;

/** Intermediate check while iOS keyboard dismissal animation is winding down. */
const DISMISS_MID_CHECK_MS = 180;

/** Final settled check after focusout/navigation so dropped iOS `vv.resize` events or toolbar drift never trap `keyboardOpen = true`. */
const DISMISS_SETTLED_MS = 400;

export interface KeyboardDetectionInput {
  baselineHeight: number;
  visualHeight: number;
  focusedEditable: boolean;
  /** True when the OS virtual keyboard shrank and then rebounded back to resting height in the same orientation. */
  dismissedByViewport?: boolean;
  /** True when focus left all editable inputs and the post-dismissal settle window has elapsed. */
  unfocusedSettled?: boolean;
}

/**
 * Pure helper to determine whether the mobile soft keyboard / active text-entry mode should hide
 * the bottom tab bar and collapse composer safe-area bottom padding.
 * - Triggers when `visualViewport` shrinks by >= 120px (real iOS Safari / Android Chrome keyboard)
 *   OR when a composer editable element is actively focused on a phone viewport (works reliably in
 *   both native mobile browsers and desktop DevTools mobile emulation).
 * - Never stays stuck open after a confirmed same-orientation viewport rebound (`dismissedByViewport`)
 *   or after the unfocused post-dismissal settle window elapses (`unfocusedSettled`).
 */
export function detectMobileKeyboardOpen(input: KeyboardDetectionInput): boolean {
  if (input.dismissedByViewport) return false;
  if (input.focusedEditable) return true;
  if (input.unfocusedSettled) return false;
  if (input.baselineHeight > 0 && input.visualHeight > 0) {
    return input.baselineHeight - input.visualHeight >= KEYBOARD_HEIGHT_DELTA_PX;
  }
  return false;
}

export type MobileKeyboardTrigger =
  | 'init'
  | 'focusin'
  | 'focusout-check'
  | 'settled-unfocused'
  | 'viewport'
  | 'orientation'
  | 'navigation';

export interface MobileKeyboardMachineState {
  baselineHeight: number;
  keyboardOpen: boolean;
  visualViewportHeight: number;
  /** Whether visualViewport shrank by >= KEYBOARD_HEIGHT_DELTA_PX during the current open cycle. */
  sawViewportShrink: boolean;
  /** Lowest visualViewport height observed during the current open cycle. */
  minVisualHeightWhileOpen: number;
  /** Visual viewport width when the current focus/open cycle started (guards against rotation/split-screen). */
  openCycleWidth: number;
  /** True when the OS keyboard closed via viewport rebound while an editable element lingered in focus. */
  dismissedByViewport: boolean;
}

export interface MobileKeyboardSample {
  visualHeight: number;
  visualWidth: number;
  innerHeight: number;
  clientHeight?: number;
  focusedEditable: boolean;
  anyEditableFocused: boolean;
  trigger: MobileKeyboardTrigger;
}

export interface MobileKeyboardTransitionResult {
  state: MobileKeyboardMachineState;
  /** True when the OS keyboard collapsed without blurring `document.activeElement`, so the hook should blur it cleanly. */
  shouldBlurLingeringEditable: boolean;
}

export function createInitialMobileKeyboardState(initialHeight: number, initialWidth = 390): MobileKeyboardMachineState {
  const safeHeight = initialHeight > 0 ? Math.round(initialHeight) : 844;
  return {
    baselineHeight: safeHeight,
    keyboardOpen: false,
    visualViewportHeight: safeHeight,
    sawViewportShrink: false,
    minVisualHeightWhileOpen: safeHeight,
    openCycleWidth: initialWidth > 0 ? Math.round(initialWidth) : 390,
    dismissedByViewport: false
  };
}

/**
 * Deterministic state-machine transition for mobile soft-keyboard tracking across all iOS Safari /
 * WKWebView / Android Chrome timings:
 * - `focusin` -> `vv.resize` shrink -> `focusout` before `vv.resize`
 * - `focusin` -> `vv.resize` shrink -> `vv.resize` expand before/without `focusout` (iOS Done/hide key)
 * - Unmounting a focused input (tab switch, back navigation, session switch, sheet close) without `focusout`
 * - iOS Safari dynamic toolbar height drift (80–135px) after keyboard dismissal
 * - Orientation change where `orientationchange` fires before updated `innerHeight`
 */
export function reconcileMobileKeyboardState(
  prev: MobileKeyboardMachineState,
  sample: MobileKeyboardSample
): MobileKeyboardTransitionResult {
  const visualHeight = Math.round(sample.visualHeight > 0 ? sample.visualHeight : sample.innerHeight);
  const visualWidth = Math.round(sample.visualWidth > 0 ? sample.visualWidth : prev.openCycleWidth);
  const innerHeight = Math.round(sample.innerHeight > 0 ? sample.innerHeight : visualHeight);
  const clientHeight = sample.clientHeight && sample.clientHeight > 0 ? Math.round(sample.clientHeight) : 0;

  let baselineHeight = prev.baselineHeight > 0 ? prev.baselineHeight : innerHeight;
  let sawViewportShrink = prev.sawViewportShrink;
  let minVisualHeightWhileOpen = prev.minVisualHeightWhileOpen > 0 ? prev.minVisualHeightWhileOpen : visualHeight;
  let openCycleWidth = prev.openCycleWidth > 0 ? prev.openCycleWidth : visualWidth;
  let dismissedByViewport = prev.dismissedByViewport;
  let shouldBlurLingeringEditable = false;

  const widthChanged = Math.abs(visualWidth - openCycleWidth) >= SAME_ORIENTATION_WIDTH_TOLERANCE_PX;

  if (sample.trigger === 'orientation' || widthChanged) {
    // Rotation or split-screen resize invalidates prior baseline & shrink tracking.
    sawViewportShrink = false;
    minVisualHeightWhileOpen = visualHeight;
    openCycleWidth = visualWidth;
    dismissedByViewport = false;
    baselineHeight = sample.anyEditableFocused
      ? Math.max(innerHeight, visualHeight)
      : visualHeight;
  } else if (sample.trigger === 'focusin') {
    dismissedByViewport = false;
    if (!prev.keyboardOpen) {
      sawViewportShrink = false;
      minVisualHeightWhileOpen = visualHeight;
      openCycleWidth = visualWidth;
    }
  }

  // Calibrate baseline whenever no editable element is focused.
  if (!sample.anyEditableFocused) {
    dismissedByViewport = false;
    const matchesInner = Math.abs(innerHeight - visualHeight) < LAYOUT_SYNC_TOLERANCE_PX;
    const matchesClient = clientHeight > 0 && Math.abs(clientHeight - visualHeight) < LAYOUT_SYNC_TOLERANCE_PX;

    if (matchesInner || matchesClient) {
      baselineHeight = visualHeight;
    } else if (visualHeight > baselineHeight) {
      // Only grow baseline from observed visualHeight (never from a lagged innerHeight that exceeds vv.height).
      baselineHeight = visualHeight;
    }
  }

  // Detect real OS keyboard rebound (shrunk >= 120px, then expanded back >= 120px to resting / Safari-toolbar height).
  // MUST be evaluated BEFORE the shrink check so an 844 -> 500 -> 715 Safari-toolbar return triggers dismissal.
  const reboundedFromKeyboard = sawViewportShrink
    && !widthChanged
    && visualHeight - minVisualHeightWhileOpen >= KEYBOARD_HEIGHT_DELTA_PX
    && baselineHeight - visualHeight <= SAFARI_TOOLBAR_DRIFT_MAX_PX;

  if (reboundedFromKeyboard) {
    sawViewportShrink = false;
    minVisualHeightWhileOpen = visualHeight;
    if (baselineHeight - visualHeight <= SAFARI_TOOLBAR_DRIFT_MAX_PX) {
      baselineHeight = visualHeight;
    }
    if (sample.focusedEditable) {
      dismissedByViewport = true;
      shouldBlurLingeringEditable = true;
    }
  } else if (baselineHeight - visualHeight >= KEYBOARD_HEIGHT_DELTA_PX) {
    // Active viewport shrink consistent with a real soft keyboard.
    sawViewportShrink = true;
    minVisualHeightWhileOpen = prev.sawViewportShrink
      ? Math.min(minVisualHeightWhileOpen, visualHeight)
      : visualHeight;
    if (sample.focusedEditable) {
      dismissedByViewport = false;
    }
  }

  // Settled unfocused / navigation recovery: once no editable element is focused and the dismissal
  // window elapsed, recalibrate Safari toolbar drift and guarantee keyboardOpen never stays trapped.
  const unfocusedSettled = !sample.anyEditableFocused
    && (sample.trigger === 'settled-unfocused' || sample.trigger === 'navigation');

  if (unfocusedSettled) {
    sawViewportShrink = false;
    minVisualHeightWhileOpen = visualHeight;
    dismissedByViewport = false;
    if (baselineHeight - visualHeight <= SAFARI_TOOLBAR_DRIFT_MAX_PX) {
      baselineHeight = visualHeight;
    }
  }

  const nextOpen = detectMobileKeyboardOpen({
    baselineHeight,
    visualHeight,
    focusedEditable: sample.focusedEditable,
    dismissedByViewport,
    unfocusedSettled
  });

  if (!nextOpen) {
    sawViewportShrink = false;
    minVisualHeightWhileOpen = visualHeight;
    openCycleWidth = visualWidth;
  } else if (!prev.keyboardOpen) {
    openCycleWidth = visualWidth;
    if (!sawViewportShrink) {
      minVisualHeightWhileOpen = visualHeight;
    }
  }

  return {
    state: {
      baselineHeight,
      keyboardOpen: nextOpen,
      visualViewportHeight: visualHeight,
      sawViewportShrink,
      minVisualHeightWhileOpen,
      openCycleWidth,
      dismissedByViewport
    },
    shouldBlurLingeringEditable
  };
}

export interface UseKeyboardStateOptions {
  /**
   * Optional navigation / view key (e.g. `activeTab:pushDepth:sessionId:sheetDepth`).
   * Changing it triggers immediate + settled reconciliation so unmounting a focused composer or
   * returning from a subpage/tab can never strand `keyboardOpen = true`.
   */
  navigationKey?: string | number;
}

/**
 * Tracks soft keyboard visibility via `window.visualViewport` + `focusin`/`focusout` on composer inputs.
 * Uses passive listeners and tears down every subscription & timeout cleanly on unmount.
 */
export function useKeyboardState(enabled = true, options?: UseKeyboardStateOptions): {
  keyboardOpen: boolean;
  visualViewportHeight: number;
} {
  const initialHeight = typeof window !== 'undefined'
    ? Math.round(window.visualViewport?.height ?? window.innerHeight)
    : 844;
  const initialWidth = typeof window !== 'undefined'
    ? Math.round(window.visualViewport?.width ?? window.innerWidth)
    : 390;

  const machineRef = useRef<MobileKeyboardMachineState>(createInitialMobileKeyboardState(initialHeight, initialWidth));
  const reconcileNavRef = useRef<(() => void) | null>(null);
  const [state, setState] = useState<{ keyboardOpen: boolean; visualViewportHeight: number }>(() => ({
    keyboardOpen: false,
    visualViewportHeight: initialHeight
  }));

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof document === 'undefined') {
      reconcileNavRef.current = null;
      machineRef.current = {
        ...machineRef.current,
        keyboardOpen: false,
        sawViewportShrink: false,
        dismissedByViewport: false
      };
      setState(prev => (prev.keyboardOpen ? { ...prev, keyboardOpen: false } : prev));
      return;
    }

    const timers = new Set<ReturnType<typeof setTimeout>>();
    let clickRafId: number | undefined;

    const clearTimers = () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };

    const scheduleTimer = (fn: () => void, ms: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        fn();
      }, ms);
      timers.add(timer);
    };

    const readFocusFlags = (): { focusedEditable: boolean; anyEditableFocused: boolean } => {
      const active = document.activeElement;
      if (!isEditableElement(active) || !active.isConnected) {
        return { focusedEditable: false, anyEditableFocused: false };
      }
      // Only composer/inline inputs explicitly hide the tab bar on focus; other inputs still count as anyEditableFocused.
      const focusedEditable = Boolean(active.closest('[data-composer-card], [data-mobile-keyboard-trigger]'));
      return { focusedEditable, anyEditableFocused: true };
    };

    const sync = (trigger: MobileKeyboardTrigger) => {
      const vv = window.visualViewport;
      const visualHeight = Math.round(vv?.height ?? window.innerHeight);
      const visualWidth = Math.round(vv?.width ?? window.innerWidth);
      const { focusedEditable, anyEditableFocused } = readFocusFlags();

      const result = reconcileMobileKeyboardState(machineRef.current, {
        visualHeight,
        visualWidth,
        innerHeight: window.innerHeight,
        clientHeight: document.documentElement?.clientHeight,
        focusedEditable,
        anyEditableFocused,
        trigger
      });
      machineRef.current = result.state;

      if (result.shouldBlurLingeringEditable) {
        blurActiveEditableElement(document);
      }

      const nextOpen = result.state.keyboardOpen;
      const nextHeight = result.state.visualViewportHeight;
      setState(prev => (
        prev.keyboardOpen === nextOpen && prev.visualViewportHeight === nextHeight
          ? prev
          : { keyboardOpen: nextOpen, visualViewportHeight: nextHeight }
      ));
    };

    const scheduleDismissalChecks = (includeImmediate = false) => {
      clearTimers();
      if (includeImmediate) sync('focusout-check');
      scheduleTimer(() => sync('focusout-check'), FOCUSOUT_DEBOUNCE_MS);
      scheduleTimer(() => sync('focusout-check'), DISMISS_MID_CHECK_MS);
      scheduleTimer(() => sync('settled-unfocused'), DISMISS_SETTLED_MS);
    };

    const onFocusIn = () => {
      clearTimers();
      sync('focusin');
    };

    const onFocusOut = () => {
      // Short debounce avoids flicker when shifting focus from quote note input to main textarea,
      // while mid + settled passes guarantee recovery after iOS keyboard dismissal / Safari toolbar transitions.
      scheduleDismissalChecks(false);
    };

    const onViewport = () => {
      sync('viewport');
      // If no editable element is focused yet keyboardOpen is still true (e.g. Safari toolbar drift or mid-dismiss),
      // guarantee a settled re-check even if iOS omits a final resize event.
      if (machineRef.current.keyboardOpen && !readFocusFlags().anyEditableFocused && timers.size === 0) {
        scheduleTimer(() => sync('settled-unfocused'), DISMISS_SETTLED_MS);
      }
    };

    const onOrientationChange = () => {
      clearTimers();
      sync('orientation');
      // iOS Safari often fires `orientationchange` before updating `window.innerHeight` / `visualViewport`.
      scheduleTimer(() => sync('orientation'), 120);
      scheduleTimer(() => sync('orientation'), 360);
    };

    const onPageOrRouteRecovery = () => {
      clearTimers();
      sync('navigation');
      scheduleTimer(() => sync('focusout-check'), FOCUSOUT_DEBOUNCE_MS);
      scheduleTimer(() => sync('settled-unfocused'), DISMISS_SETTLED_MS);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        onPageOrRouteRecovery();
      }
    };

    const onDocumentClickCapture = () => {
      // Fast no-op when keyboard is closed; when open, catches focused inputs unmounted by button clicks
      // (which do not fire `focusout` in DOM/WebKit).
      if (!machineRef.current.keyboardOpen) return;
      if (clickRafId !== undefined) cancelAnimationFrame(clickRafId);
      if (typeof requestAnimationFrame === 'function') {
        clickRafId = requestAnimationFrame(() => {
          clickRafId = undefined;
          if (!readFocusFlags().anyEditableFocused) {
            scheduleDismissalChecks(true);
          }
        });
      }
    };

    reconcileNavRef.current = onPageOrRouteRecovery;

    sync('init');
    const vv = window.visualViewport;
    vv?.addEventListener('resize', onViewport, { passive: true });
    vv?.addEventListener('scroll', onViewport, { passive: true });
    window.addEventListener('resize', onViewport, { passive: true });
    window.addEventListener('orientationchange', onOrientationChange, { passive: true });
    window.addEventListener('pageshow', onPageOrRouteRecovery, { passive: true });
    window.addEventListener('popstate', onPageOrRouteRecovery, { passive: true });
    window.addEventListener('blur', onFocusOut, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('click', onDocumentClickCapture, true);

    return () => {
      reconcileNavRef.current = null;
      clearTimers();
      if (clickRafId !== undefined) cancelAnimationFrame(clickRafId);
      vv?.removeEventListener('resize', onViewport);
      vv?.removeEventListener('scroll', onViewport);
      window.removeEventListener('resize', onViewport);
      window.removeEventListener('orientationchange', onOrientationChange);
      window.removeEventListener('pageshow', onPageOrRouteRecovery);
      window.removeEventListener('popstate', onPageOrRouteRecovery);
      window.removeEventListener('blur', onFocusOut);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('click', onDocumentClickCapture, true);
    };
  }, [enabled]);

  const navigationKey = options?.navigationKey;
  const prevNavKeyRef = useRef(navigationKey);
  useEffect(() => {
    if (prevNavKeyRef.current === navigationKey) return;
    prevNavKeyRef.current = navigationKey;
    reconcileNavRef.current?.();
  }, [navigationKey]);

  return state;
}
