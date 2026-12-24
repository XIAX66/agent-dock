import { createContext, useContext, useEffect, useState } from 'react';
import { create } from 'zustand';

/** Matches Tailwind's `< md` breakpoint: `< 768px` uses PhoneShell; `>= 768px` stays on DesktopShell. */
export const SHELL_PHONE_MAX_WIDTH = 767;
/** Landscape phone detection threshold: coarse pointer with height <= 500px. */
export const SHELL_LANDSCAPE_PHONE_MAX_HEIGHT = 500;

export type ShellMode = 'phone' | 'desktop';

function safeMatchMedia(win: Window, query: string): boolean {
  try {
    return typeof win.matchMedia === 'function' ? win.matchMedia(query).matches : false;
  } catch {
    return false;
  }
}

/**
 * Pure single source of truth for Phone vs Desktop shell routing.
 * - `< 768px` width -> `'phone'`
 * - Landscape phone (`height <= 500px` AND `pointer: coarse`) -> `'phone'`
 * - `>= 768px` (tablet / desktop) -> `'desktop'`
 * - SSR / non-DOM -> `'desktop'` (deterministic desktop default).
 */
export function resolveShellMode(
  win: Pick<Window, 'innerWidth' | 'innerHeight' | 'matchMedia'> | undefined = typeof window === 'undefined' ? undefined : window
): ShellMode {
  if (!win) return 'desktop';
  const width = typeof win.innerWidth === 'number' && win.innerWidth > 0 ? win.innerWidth : undefined;
  if (width !== undefined) {
    if (width <= SHELL_PHONE_MAX_WIDTH) return 'phone';
  } else if (safeMatchMedia(win as Window, `(max-width: ${SHELL_PHONE_MAX_WIDTH}px)`)) {
    return 'phone';
  }

  const height = typeof win.innerHeight === 'number' && win.innerHeight > 0 ? win.innerHeight : undefined;
  const coarsePointer = safeMatchMedia(win as Window, '(pointer: coarse)');
  if (coarsePointer) {
    if (height !== undefined && height <= SHELL_LANDSCAPE_PHONE_MAX_HEIGHT) return 'phone';
    if (height === undefined && safeMatchMedia(win as Window, `(max-height: ${SHELL_LANDSCAPE_PHONE_MAX_HEIGHT}px)`)) return 'phone';
  }

  return 'desktop';
}

/**
 * Reactive shell mode hook subscribed via `matchMedia` + passive `resize`.
 * Cleans up all listeners cleanly on unmount.
 */
export function useShellMode(): ShellMode {
  const [mode, setMode] = useState<ShellMode>(() => resolveShellMode());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => {
      const next = resolveShellMode(window);
      setMode(prev => (prev === next ? prev : next));
    };
    sync();
    const mqs = typeof window.matchMedia === 'function'
      ? [
          window.matchMedia(`(max-width: ${SHELL_PHONE_MAX_WIDTH}px)`),
          window.matchMedia(`(max-height: ${SHELL_LANDSCAPE_PHONE_MAX_HEIGHT}px) and (pointer: coarse)`)
        ]
      : [];
    for (const mq of mqs) mq.addEventListener?.('change', sync);
    window.addEventListener('resize', sync, { passive: true });
    return () => {
      for (const mq of mqs) mq.removeEventListener?.('change', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);

  return mode;
}

/**
 * Context propagated by `App.tsx` so shared leaf components (Composer, RichBlocks, Cards, etc.)
 * adapt exclusively when mounted inside `PhoneShell`, keeping Desktop rendering 100% untouched.
 */
export const ShellModeContext = createContext<ShellMode>('desktop');

export function useActiveShellMode(): ShellMode {
  return useContext(ShellModeContext);
}

/**
 * Tiny decoupled store allowing desktop & phone Markdown tables to open the unified fullscreen
 * `TableFullscreenModal` without forcing `RichBlocks.tsx` to statically import modal chunks.
 */
export interface MobileTableCoverPayload {
  title?: string;
  columnCount: number;
  rowCount?: number;
  markdown: string;
  /** Normalized raw GFM Markdown table source so fullscreen viewer renders full inline rich formatting. */
  richMarkdown?: string;
  /** Originating session ID so workspace file links inside table cells stay clickable in fullscreen view. */
  sessionId?: string;
  headers: string[];
  rows: string[][];
  alignments: Array<'left' | 'center' | 'right' | 'none'>;
}

interface MobileCoverStore {
  tableCover: MobileTableCoverPayload | null;
  openTableCover(payload: MobileTableCoverPayload): void;
  closeTableCover(): void;
}

export const useMobileCoverStore = create<MobileCoverStore>(set => ({
  tableCover: null,
  openTableCover: payload => set({ tableCover: payload }),
  closeTableCover: () => set({ tableCover: null })
}));

export const useTableViewerStore = useMobileCoverStore;
