import { useEffect, useRef, useState } from 'react';
import { isEditableElement } from '../mobile-ui';

/** Minimum shrink in visualViewport height (px) that reliably indicates a virtual keyboard is open. */
export const KEYBOARD_HEIGHT_DELTA_PX = 120;

export interface KeyboardDetectionInput {
  baselineHeight: number;
  visualHeight: number;
  focusedEditable: boolean;
}

/**
 * Pure helper to determine whether the mobile soft keyboard / active text-entry mode should hide
 * the bottom tab bar and collapse composer safe-area bottom padding.
 * - Triggers when `visualViewport` shrinks by >= 120px (real iOS Safari / Android Chrome keyboard)
 *   OR when a composer editable element is actively focused on a phone viewport (works reliably in
 *   both native mobile browsers and desktop DevTools mobile emulation).
 */
export function detectMobileKeyboardOpen(input: KeyboardDetectionInput): boolean {
  if (input.focusedEditable) return true;
  if (input.baselineHeight > 0 && input.visualHeight > 0) {
    return input.baselineHeight - input.visualHeight >= KEYBOARD_HEIGHT_DELTA_PX;
  }
  return false;
}

/**
 * Tracks soft keyboard visibility via `window.visualViewport` + `focusin`/`focusout` on composer inputs.
 * Uses passive listeners and tears down every subscription & timeout cleanly on unmount.
 */
export function useKeyboardState(enabled = true): {
  keyboardOpen: boolean;
  visualViewportHeight: number;
} {
  const baselineRef = useRef<number>(typeof window !== 'undefined' ? window.innerHeight : 844);
  const [state, setState] = useState<{ keyboardOpen: boolean; visualViewportHeight: number }>(() => ({
    keyboardOpen: false,
    visualViewportHeight: typeof window !== 'undefined'
      ? Math.round(window.visualViewport?.height ?? window.innerHeight)
      : 844
  }));

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setState(prev => (prev.keyboardOpen ? { ...prev, keyboardOpen: false } : prev));
      return;
    }

    let blurTimer: ReturnType<typeof setTimeout> | undefined;

    const readFocusedEditable = (): boolean => {
      const active = document.activeElement;
      if (!isEditableElement(active)) return false;
      // Only composer/inline inputs hide the tab bar; search inside Push pages already hides TabBar via NavStack.
      return Boolean(active.closest('[data-composer-card], [data-mobile-keyboard-trigger]'));
    };

    const sync = () => {
      const vv = window.visualViewport;
      const visualHeight = Math.round(vv?.height ?? window.innerHeight);
      const focusedEditable = readFocusedEditable();
      // Keep baseline synced with real viewport size whenever no editable element is focused and
      // visualViewport matches layout innerHeight (e.g. phone rotation, split-screen, or resize).
      if (!focusedEditable && Math.abs(window.innerHeight - visualHeight) < 40) {
        baselineRef.current = window.innerHeight;
      } else if (window.innerHeight > baselineRef.current && !focusedEditable) {
        baselineRef.current = window.innerHeight;
      }
      const nextOpen = detectMobileKeyboardOpen({
        baselineHeight: baselineRef.current,
        visualHeight,
        focusedEditable
      });
      setState(prev => (
        prev.keyboardOpen === nextOpen && prev.visualViewportHeight === visualHeight
          ? prev
          : { keyboardOpen: nextOpen, visualViewportHeight: visualHeight }
      ));
    };

    const onFocusIn = () => {
      if (blurTimer !== undefined) {
        clearTimeout(blurTimer);
        blurTimer = undefined;
      }
      sync();
    };

    const onFocusOut = () => {
      // Short debounce avoids flicker when shifting focus from quote note input to main textarea.
      if (blurTimer !== undefined) clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        blurTimer = undefined;
        sync();
      }, 60);
    };

    const onOrientationChange = () => {
      baselineRef.current = window.innerHeight;
      sync();
    };

    sync();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', sync, { passive: true });
    vv?.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('resize', sync, { passive: true });
    window.addEventListener('orientationchange', onOrientationChange, { passive: true });
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);

    return () => {
      if (blurTimer !== undefined) clearTimeout(blurTimer);
      vv?.removeEventListener('resize', sync);
      vv?.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      window.removeEventListener('orientationchange', onOrientationChange);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
    };
  }, [enabled]);

  return state;
}
