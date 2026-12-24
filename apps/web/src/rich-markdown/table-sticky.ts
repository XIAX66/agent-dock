import { create } from 'zustand';
import type { WebMessageKey } from '../i18n';

/** Pixel tolerance for detecting real overflow vs subpixel rounding noise. */
export const TABLE_OVERFLOW_EPSILON = 2;

/** Pixel tolerance for showing scroll shadows once the user has actually scrolled. */
export const TABLE_SCROLL_EPSILON = 1;

/** LocalStorage key persisting independent sticky first-column / sticky header preferences. */
export const TABLE_STICKY_PREFS_STORAGE_KEY = 'agentdock.tableStickyPrefs.v1';

export interface TableStickyPrefs {
  pinCol: boolean;
  pinHead: boolean;
}

export const DEFAULT_TABLE_STICKY_PREFS: TableStickyPrefs = {
  pinCol: true,
  pinHead: true
};

export type TableStickyPinInput = boolean | TableStickyPrefs;

function normalizeStickyPrefs(input: TableStickyPinInput): TableStickyPrefs {
  if (typeof input === 'boolean') {
    return { pinCol: input, pinHead: input };
  }
  return input;
}

export function readPersistedTableStickyPrefs(
  storage: Pick<Storage, 'getItem'> | null | undefined = typeof window !== 'undefined' ? window.localStorage : undefined
): TableStickyPrefs {
  if (!storage) return { ...DEFAULT_TABLE_STICKY_PREFS };
  try {
    const raw = storage.getItem(TABLE_STICKY_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_TABLE_STICKY_PREFS };
    const parsed = JSON.parse(raw) as Partial<TableStickyPrefs> | null;
    return {
      pinCol: typeof parsed?.pinCol === 'boolean' ? parsed.pinCol : DEFAULT_TABLE_STICKY_PREFS.pinCol,
      pinHead: typeof parsed?.pinHead === 'boolean' ? parsed.pinHead : DEFAULT_TABLE_STICKY_PREFS.pinHead
    };
  } catch {
    return { ...DEFAULT_TABLE_STICKY_PREFS };
  }
}

export function writePersistedTableStickyPrefs(
  prefs: TableStickyPrefs,
  storage: Pick<Storage, 'setItem'> | null | undefined = typeof window !== 'undefined' ? window.localStorage : undefined
): void {
  if (!storage) return;
  try {
    storage.setItem(TABLE_STICKY_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / private-browsing failures silently
  }
}

interface TableStickyPrefsStore extends TableStickyPrefs {
  setPinCol(pinCol: boolean): void;
  setPinHead(pinHead: boolean): void;
  togglePinCol(): void;
  togglePinHead(): void;
  reset(): void;
}

export const useTableStickyPrefsStore = create<TableStickyPrefsStore>((set, get) => ({
  ...readPersistedTableStickyPrefs(),
  setPinCol: pinCol => {
    const next: TableStickyPrefs = { pinCol, pinHead: get().pinHead };
    writePersistedTableStickyPrefs(next);
    set(next);
  },
  setPinHead: pinHead => {
    const next: TableStickyPrefs = { pinCol: get().pinCol, pinHead };
    writePersistedTableStickyPrefs(next);
    set(next);
  },
  togglePinCol: () => {
    const next: TableStickyPrefs = { pinCol: !get().pinCol, pinHead: get().pinHead };
    writePersistedTableStickyPrefs(next);
    set(next);
  },
  togglePinHead: () => {
    const next: TableStickyPrefs = { pinCol: get().pinCol, pinHead: !get().pinHead };
    writePersistedTableStickyPrefs(next);
    set(next);
  },
  reset: () => {
    const next = { ...DEFAULT_TABLE_STICKY_PREFS };
    writePersistedTableStickyPrefs(next);
    set(next);
  }
}));

export interface TableScrollMetrics {
  hasOverflowX: boolean;
  hasOverflowY: boolean;
  scrolledX: boolean;
  scrolledY: boolean;
  atScrollEndX: boolean;
  atScrollEndY: boolean;
  colCount: number;
  rowCount: number;
  hasHeader: boolean;
  containerWidth: number;
  firstColWidth: number;
  /** True when the rendered table height exceeds the inline max-height cap, even when max-height is released. */
  exceedsInlineHeightCap: boolean;
}

export const INITIAL_TABLE_SCROLL_METRICS: TableScrollMetrics = {
  hasOverflowX: false,
  hasOverflowY: false,
  scrolledX: false,
  scrolledY: false,
  atScrollEndX: true,
  atScrollEndY: true,
  colCount: 0,
  rowCount: 0,
  hasHeader: false,
  containerWidth: 0,
  firstColWidth: 0,
  exceedsInlineHeightCap: false
};

export interface TableStickyState {
  canPin: boolean;
  stickyCol: boolean;
  stickyHead: boolean;
  supportsStickyCol: boolean;
  supportsStickyHead: boolean;
  showColShadow: boolean;
  showHeadShadow: boolean;
}

/** Matches inline CSS vertical cap (`min(68vh, 520px)` on desktop, `min(56dvh, 420px)` on phone). */
export function computeInlineTableMaxHeightPx(viewportHeight: number, isPhone: boolean): number {
  const ceiling = isPhone ? 420 : 520;
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return ceiling;
  }
  const ratio = isPhone ? 0.56 : 0.68;
  return Math.round(Math.min(ceiling, viewportHeight * ratio));
}

/**
 * Computes a responsive max-width ceiling (px) for the sticky first column so that
 * wide labels wrap neatly instead of monopolizing narrow/mobile viewports.
 */
export function computeStickyFirstColMaxWidth(
  containerWidth: number,
  isPhone: boolean,
  inViewer = false
): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return isPhone ? 152 : inViewer ? 260 : 220;
  }
  const ratio = isPhone ? 0.42 : inViewer ? 0.32 : 0.36;
  const minPx = isPhone ? 104 : 120;
  const maxPx = isPhone ? 168 : inViewer ? 280 : 240;
  const safeFloor = Math.min(minPx, Math.floor(containerWidth * 0.48));
  return Math.round(Math.min(maxPx, Math.max(safeFloor, containerWidth * ratio)));
}

/**
 * Resolves which sticky behaviors and visual indicators should be active given
 * current measured overflow, scroll offsets, independent pin preferences, and export mode.
 */
export function resolveTableStickyState(
  metrics: TableScrollMetrics,
  pinInput: TableStickyPinInput,
  staticExport: boolean
): TableStickyState {
  if (staticExport) {
    return {
      canPin: false,
      stickyCol: false,
      stickyHead: false,
      supportsStickyCol: false,
      supportsStickyHead: false,
      showColShadow: false,
      showHeadShadow: false
    };
  }
  const { pinCol, pinHead } = normalizeStickyPrefs(pinInput);
  const supportsStickyCol = metrics.hasOverflowX && metrics.colCount >= 2;
  const supportsStickyHead = (metrics.hasOverflowY || metrics.exceedsInlineHeightCap) && metrics.hasHeader;
  const canPin = supportsStickyCol || supportsStickyHead;
  const stickyCol = pinCol && supportsStickyCol;
  const stickyHead = pinHead && metrics.hasOverflowY && metrics.hasHeader;
  return {
    canPin,
    stickyCol,
    stickyHead,
    supportsStickyCol,
    supportsStickyHead,
    showColShadow: stickyCol && metrics.scrolledX,
    showHeadShadow: stickyHead && metrics.scrolledY
  };
}

/**
 * Determines whether the first column should activate its max-width wrap protection
 * without causing ResizeObserver oscillation when wrapping shrinks a 2-col table below clientWidth.
 */
export function shouldWrapStickyFirstCol(params: {
  hasOverflowX: boolean;
  colCount: number;
  firstColWidth: number;
  maxColWidth: number;
  prevWrappedAtWidth: number | null;
  containerWidth: number;
  pinned: boolean;
  staticExport: boolean;
}): { wrap: boolean; wrappedAtWidth: number | null } {
  const {
    hasOverflowX,
    colCount,
    firstColWidth,
    maxColWidth,
    prevWrappedAtWidth,
    containerWidth,
    pinned,
    staticExport
  } = params;
  if (staticExport || !pinned || colCount < 2) {
    return { wrap: false, wrappedAtWidth: null };
  }
  if (hasOverflowX && firstColWidth > maxColWidth + TABLE_SCROLL_EPSILON) {
    return {
      wrap: true,
      wrappedAtWidth: containerWidth > 0 ? containerWidth : prevWrappedAtWidth
    };
  }
  // Keep wrap latched at the same (or narrower) container width to guarantee a single-tick fixed point.
  if (prevWrappedAtWidth !== null && containerWidth > 0 && containerWidth <= prevWrappedAtWidth + TABLE_OVERFLOW_EPSILON) {
    return { wrap: true, wrappedAtWidth: prevWrappedAtWidth };
  }
  return { wrap: false, wrappedAtWidth: null };
}

/** Picks context-aware bilingual tooltip key describing what combined pinning affects for this table. */
export function resolveTablePinTooltipKey(state: TableStickyState, pinned: boolean): WebMessageKey {
  if (state.supportsStickyCol && state.supportsStickyHead) {
    return pinned ? 'markdown.table.unpinBothTooltip' : 'markdown.table.pinBothTooltip';
  }
  if (state.supportsStickyHead) {
    return pinned ? 'markdown.table.unpinHeadTooltip' : 'markdown.table.pinHeadTooltip';
  }
  return pinned ? 'markdown.table.unpinColTooltip' : 'markdown.table.pinColTooltip';
}

export function resolveTablePinColTooltipKey(pinCol: boolean): WebMessageKey {
  return pinCol ? 'markdown.table.unpinColTooltip' : 'markdown.table.pinColTooltip';
}

export function resolveTablePinHeadTooltipKey(pinHead: boolean, inline = false): WebMessageKey {
  if (inline) {
    return pinHead ? 'markdown.table.unpinHeadInlineTooltip' : 'markdown.table.pinHeadInlineTooltip';
  }
  return pinHead ? 'markdown.table.unpinHeadTooltip' : 'markdown.table.pinHeadTooltip';
}

/** Measures overflow, scroll position, and column/row metadata from live DOM nodes. */
export function measureTableScrollMetrics(
  scrollEl: HTMLElement,
  tableEl: HTMLTableElement | null,
  options?: { inlineHeightCapPx?: number }
): TableScrollMetrics {
  const clientWidth = scrollEl.clientWidth;
  const scrollWidth = scrollEl.scrollWidth;
  const clientHeight = scrollEl.clientHeight;
  const scrollHeight = scrollEl.scrollHeight;
  const scrollLeft = scrollEl.scrollLeft;
  const scrollTop = scrollEl.scrollTop;

  const firstRow = tableEl?.querySelector('tr') ?? null;
  const firstRowCells = firstRow ? Array.from(firstRow.children).filter(el => el.tagName === 'TH' || el.tagName === 'TD') : [];
  const colCount = firstRowCells.length;
  const hasHeader = Boolean(tableEl?.querySelector('thead th, thead td'));
  const tbodyRows = tableEl && typeof tableEl.querySelectorAll === 'function'
    ? tableEl.querySelectorAll('tbody tr').length
    : 0;
  const totalRows = tableEl && typeof tableEl.querySelectorAll === 'function'
    ? tableEl.querySelectorAll('tr').length
    : 0;
  const rowCount = tbodyRows > 0 ? tbodyRows : Math.max(0, totalRows - (hasHeader ? 1 : 0));
  const firstCell = firstRowCells[0] as HTMLElement | undefined;
  const firstColWidth = firstCell ? Math.round(firstCell.getBoundingClientRect().width) : 0;
  const tableHeight = tableEl && typeof tableEl.getBoundingClientRect === 'function'
    ? Math.round(tableEl.getBoundingClientRect().height)
    : scrollHeight;

  const hasOverflowX = scrollWidth > clientWidth + TABLE_OVERFLOW_EPSILON;
  const hasOverflowY = scrollHeight > clientHeight + TABLE_OVERFLOW_EPSILON;
  const scrolledX = hasOverflowX && scrollLeft > TABLE_SCROLL_EPSILON;
  const scrolledY = hasOverflowY && scrollTop > TABLE_SCROLL_EPSILON;
  const atScrollEndX = !hasOverflowX || scrollLeft + clientWidth >= scrollWidth - TABLE_OVERFLOW_EPSILON;
  const atScrollEndY = !hasOverflowY || scrollTop + clientHeight >= scrollHeight - TABLE_OVERFLOW_EPSILON;
  const inlineCapPx = options?.inlineHeightCapPx ?? 0;
  const exceedsInlineHeightCap = inlineCapPx > 0
    ? Math.max(scrollHeight, tableHeight) > inlineCapPx + TABLE_OVERFLOW_EPSILON
    : false;

  return {
    hasOverflowX,
    hasOverflowY,
    scrolledX,
    scrolledY,
    atScrollEndX,
    atScrollEndY,
    colCount,
    rowCount,
    hasHeader,
    containerWidth: Math.round(clientWidth),
    firstColWidth,
    exceedsInlineHeightCap
  };
}

/** Lightweight scroll-only update that avoids DOM queries and layout reads on every scroll frame. */
export function updateTableScrollOffsets(
  prev: TableScrollMetrics,
  scrollEl: HTMLElement
): TableScrollMetrics {
  const clientWidth = scrollEl.clientWidth;
  const scrollWidth = scrollEl.scrollWidth;
  const clientHeight = scrollEl.clientHeight;
  const scrollHeight = scrollEl.scrollHeight;
  const scrollLeft = scrollEl.scrollLeft;
  const scrollTop = scrollEl.scrollTop;

  const hasOverflowX = scrollWidth > clientWidth + TABLE_OVERFLOW_EPSILON;
  const hasOverflowY = scrollHeight > clientHeight + TABLE_OVERFLOW_EPSILON;
  const scrolledX = hasOverflowX && scrollLeft > TABLE_SCROLL_EPSILON;
  const scrolledY = hasOverflowY && scrollTop > TABLE_SCROLL_EPSILON;
  const atScrollEndX = !hasOverflowX || scrollLeft + clientWidth >= scrollWidth - TABLE_OVERFLOW_EPSILON;
  const atScrollEndY = !hasOverflowY || scrollTop + clientHeight >= scrollHeight - TABLE_OVERFLOW_EPSILON;

  if (
    prev.hasOverflowX === hasOverflowX
    && prev.hasOverflowY === hasOverflowY
    && prev.scrolledX === scrolledX
    && prev.scrolledY === scrolledY
    && prev.atScrollEndX === atScrollEndX
    && prev.atScrollEndY === atScrollEndY
  ) {
    return prev;
  }

  return {
    ...prev,
    hasOverflowX,
    hasOverflowY,
    scrolledX,
    scrolledY,
    atScrollEndX,
    atScrollEndY
  };
}

/** Shallow equality check so passive scroll events trigger zero React re-renders between edge crossings. */
export function sameTableScrollMetrics(a: TableScrollMetrics, b: TableScrollMetrics): boolean {
  return (
    a.hasOverflowX === b.hasOverflowX
    && a.hasOverflowY === b.hasOverflowY
    && a.scrolledX === b.scrolledX
    && a.scrolledY === b.scrolledY
    && a.atScrollEndX === b.atScrollEndX
    && a.atScrollEndY === b.atScrollEndY
    && a.colCount === b.colCount
    && a.rowCount === b.rowCount
    && a.hasHeader === b.hasHeader
    && a.containerWidth === b.containerWidth
    && a.firstColWidth === b.firstColWidth
    && a.exceedsInlineHeightCap === b.exceedsInlineHeightCap
  );
}
