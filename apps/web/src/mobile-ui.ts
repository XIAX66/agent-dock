import { useEffect, useState, type CSSProperties } from 'react';

/** Matches Tailwind's `< sm` breakpoint (`max-width: 639px`). */
export const MOBILE_VIEWPORT_MAX_WIDTH = 639;

const SCALE_TOLERANCE = 0.01;

function safeMatchMedia(win: Window, query: string): boolean {
  try {
    return typeof win.matchMedia === 'function' ? win.matchMedia(query).matches : false;
  } catch {
    return false;
  }
}

/**
 * Returns true when running on a narrow mobile viewport (`<= 639px`).
 * Defaults to `false` in SSR / non-DOM environments so desktop markup stays deterministic.
 */
export function isMobileViewport(win: Window | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  if (!win) return false;
  if (typeof win.innerWidth === 'number' && win.innerWidth > 0) {
    return win.innerWidth <= MOBILE_VIEWPORT_MAX_WIDTH;
  }
  return safeMatchMedia(win, `(max-width: ${MOBILE_VIEWPORT_MAX_WIDTH}px)`);
}

/**
 * Returns true on mobile viewports or primary touch devices (`pointer: coarse` / `hover: none`).
 * Used to avoid automatically summoning the virtual keyboard when opening pickers, drawers, or selects.
 */
export function isTouchOrMobileViewport(win: Window | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  if (!win) return false;
  if (isMobileViewport(win)) return true;
  if (safeMatchMedia(win, '(pointer: coarse)')) return true;
  if (safeMatchMedia(win, '(hover: none)')) return true;
  return false;
}

/**
 * Desktop fine-pointer users benefit from immediate keyboard filtering inside popovers;
 * mobile / touch users must never get slammed by an unexpected soft keyboard on open.
 */
export function shouldAutoFocusPanelInput(win: Window | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  return !isTouchOrMobileViewport(win);
}

/**
 * AntD `<Select showSearch>` mounts a focusable `<input>` inside the trigger.
 * On touch/mobile devices, tapping such a select immediately pulls up the soft keyboard.
 */
export function shouldEnableSelectSearch(
  optionCount: number,
  threshold = 8,
  win: Window | undefined = typeof window === 'undefined' ? undefined : window
): boolean {
  if (optionCount <= threshold) return false;
  return !isTouchOrMobileViewport(win);
}

/**
 * Checks whether an element can open a mobile soft keyboard when focused.
 */
export function isEditableElement(element: Element | null | undefined): element is HTMLElement {
  if (!element || typeof (element as HTMLElement).blur !== 'function') return false;
  const tag = element.tagName?.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (element.getAttribute('type') ?? 'text').toLowerCase();
    return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit' && type !== 'reset' && type !== 'range' && type !== 'color';
  }
  if ((element as HTMLElement).isContentEditable) return true;
  if (element.getAttribute('contenteditable') === 'true' || element.getAttribute('contenteditable') === '') return true;
  if (typeof element.closest === 'function' && Boolean(element.closest('.ProseMirror, .cm-content'))) return true;
  return false;
}

/**
 * Explicitly blurs the currently focused editable element (textarea, input, ProseMirror, CodeMirror)
 * so iOS Safari / Android Chrome / WKWebView dismiss the soft keyboard immediately before opening a picker.
 */
export function blurActiveEditableElement(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): boolean {
  if (!doc) return false;
  const active = doc.activeElement;
  if (!isEditableElement(active)) return false;
  try {
    active.blur();
    return true;
  } catch {
    return false;
  }
}

/**
 * Reactive `< 640px` mobile viewport hook. Defaults to `false` during SSR.
 */
export function useIsMobileViewport(): boolean {
  const [mobile, setMobile] = useState<boolean>(() => isMobileViewport());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setMobile(isMobileViewport(window));
    sync();
    const mq = typeof window.matchMedia === 'function'
      ? window.matchMedia(`(max-width: ${MOBILE_VIEWPORT_MAX_WIDTH}px)`)
      : null;
    mq?.addEventListener?.('change', sync);
    window.addEventListener('resize', sync);
    return () => {
      mq?.removeEventListener?.('change', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);

  return mobile;
}

/**
 * Reactive touch-or-mobile hook (`<= 639px` OR `pointer: coarse` OR `hover: none`).
 */
export function useIsTouchOrMobile(): boolean {
  const [touchOrMobile, setTouchOrMobile] = useState<boolean>(() => isTouchOrMobileViewport());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setTouchOrMobile(isTouchOrMobileViewport(window));
    sync();
    const mqs = typeof window.matchMedia === 'function'
      ? [
          window.matchMedia(`(max-width: ${MOBILE_VIEWPORT_MAX_WIDTH}px)`),
          window.matchMedia('(pointer: coarse)'),
          window.matchMedia('(hover: none)')
        ]
      : [];
    for (const mq of mqs) mq.addEventListener?.('change', sync);
    window.addEventListener('resize', sync);
    return () => {
      for (const mq of mqs) mq.removeEventListener?.('change', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);

  return touchOrMobile;
}

/**
 * Tracks `window.visualViewport` for fixed portaled overlays (such as mobile Bottom Sheets)
 * so that if a user intentionally taps a search input inside the sheet, the sheet stays
 * cleanly docked above the virtual keyboard on iOS Safari overlay mode instead of getting clipped.
 */
export function useVisualViewportOverlayStyle(active: boolean): CSSProperties | undefined {
  const [style, setStyle] = useState<CSSProperties | undefined>(undefined);

  useEffect(() => {
    if (!active || typeof window === 'undefined') {
      setStyle(undefined);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) {
      setStyle(undefined);
      return;
    }
    const sync = () => {
      if (Math.abs(vv.scale - 1) > SCALE_TOLERANCE) {
        setStyle(undefined);
        return;
      }
      setStyle({
        top: `${vv.offsetTop}px`,
        height: `${vv.height}px`
      });
    };
    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
    };
  }, [active]);

  return style;
}
