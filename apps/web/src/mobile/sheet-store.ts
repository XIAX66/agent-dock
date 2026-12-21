import type { ReactNode } from 'react';
import { create } from 'zustand';
import { blurActiveEditableElement } from '../mobile-ui';

function blurActiveEditableInsideSheet(): void {
  if (typeof document === 'undefined') return;
  const active = document.activeElement;
  if (active && typeof active.closest === 'function' && active.closest('[data-testid="mobile-sheet-host"]')) {
    blurActiveEditableElement(document);
  }
}

export type MobileSheetDetent = 'auto' | 'half' | 'full';

export interface MobileSheetFrame {
  id: string;
  title: string;
  subtitle?: string;
  detent?: MobileSheetDetent;
  /** Allow dragging up from `half` detent to `full` height (e.g., Steward live ACP Trace). */
  expandable?: boolean;
  headerRight?: ReactNode;
  content: ReactNode;
  testId?: string;
}

interface MobileSheetStore {
  /**
   * Internal drill-down history stack rendered inside ONE single Sheet container (`z-[70]`).
   * At most 1 sheet DOM surface is ever mounted at a time (strict layering invariant: no sheet-on-sheet).
   */
  stack: MobileSheetFrame[];
  detent: MobileSheetDetent;
  /** Replace any active sheet with a fresh root frame (enforces single-sheet invariant). */
  openSheet(frame: MobileSheetFrame): void;
  /** Drill down inside the SAME sheet (adds a back button in the header; never opens a second sheet). */
  pushSheet(frame: MobileSheetFrame): void;
  /** Replace the current top frame in place (useful for live state updates inside an open sheet). */
  updateTopSheet(patch: Partial<MobileSheetFrame>): void;
  /** Navigate back one level inside the sheet; closes sheet if only 1 frame remains. */
  popSheet(): void;
  /** Dismiss the singleton sheet completely. */
  closeSheet(): void;
  /** Switch between half and full height detents. */
  setDetent(detent: MobileSheetDetent): void;
}

export const useMobileSheetStore = create<MobileSheetStore>(set => ({
  stack: [],
  detent: 'auto',
  openSheet: frame => set({
    stack: [frame],
    detent: frame.detent ?? 'auto'
  }),
  pushSheet: frame => set(state => ({
    stack: [...state.stack, frame],
    detent: frame.detent ?? state.detent
  })),
  updateTopSheet: patch => set(state => {
    if (state.stack.length === 0) return state;
    const next = [...state.stack];
    next[next.length - 1] = { ...next[next.length - 1]!, ...patch };
    return { stack: next };
  }),
  popSheet: () => {
    blurActiveEditableInsideSheet();
    set(state => {
      if (state.stack.length <= 1) return { stack: [], detent: 'auto' };
      const next = state.stack.slice(0, -1);
      const top = next[next.length - 1]!;
      return { stack: next, detent: top.detent ?? 'auto' };
    });
  },
  closeSheet: () => {
    blurActiveEditableInsideSheet();
    set({ stack: [], detent: 'auto' });
  },
  setDetent: detent => set({ detent })
}));
