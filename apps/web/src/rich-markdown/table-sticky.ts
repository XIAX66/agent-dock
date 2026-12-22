import type { WebMessageKey } from '../i18n';

/** Pixel tolerance for detecting real overflow vs subpixel rounding noise. */
export const TABLE_OVERFLOW_EPSILON = 2;

/** Pixel tolerance for showing scroll shadows once the user has actually scrolled. */
export const TABLE_SCROLL_EPSILON = 1;

export interface TableScrollMetrics {
  hasOverflowX: boolean;
  hasOverflowY: boolean;
  scrolledX: boolean;
  scrolledY: boolean;
  atScrollEndX: boolean;
  colCount: number;
  hasHeader: boolean;
  containerWidth: number;
  firstColWidth: number;
}

export const INITIAL_TABLE_SCROLL_METRICS: TableScrollMetrics = {
  hasOverflowX: false,
  hasOverflowY: false,
  scrolledX: false,
  scrolledY: false,
  atScrollEndX: true,
  colCount: 0,
  hasHeader: false,
  containerWidth: 0,
  firstColWidth: 0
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

/**
 * Computes a responsive max-width ceiling (px) for the sticky first column so that
 * wide labels wrap neatly instead of monopolizing narrow/mobile viewports.
 */
export function computeStickyFirstColMaxWidth(containerWidth: number, isPhone: boolean): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return isPhone ? 152 : 220;
  }
  const ratio = isPhone ? 0.42 : 0.36;
  const minPx = isPhone ? 104 : 120;
  const maxPx = isPhone ? 168 : 240;
  const safeFloor = Math.min(minPx, Math.floor(containerWidth * 0.48));
  return Math.round(Math.min(maxPx, Math.max(safeFloor, containerWidth * ratio)));
}

/**
 * Resolves which sticky behaviors and visual indicators should be active given
 * current measured overflow, scroll offsets, pin preference, and export mode.
 */
export function resolveTableStickyState(
  metrics: TableScrollMetrics,
  pinned: boolean,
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
  const supportsStickyCol = metrics.hasOverflowX && metrics.colCount >= 2;
  const supportsStickyHead = metrics.hasOverflowY && metrics.hasHeader;
  const canPin = supportsStickyCol || supportsStickyHead;
  const stickyCol = pinned && supportsStickyCol;
  const stickyHead = pinned && supportsStickyHead;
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

/** Picks context-aware bilingual tooltip key describing what pinning affects for this table. */
export function resolveTablePinTooltipKey(state: TableStickyState, pinned: boolean): WebMessageKey {
  if (state.supportsStickyCol && state.supportsStickyHead) {
    return pinned ? 'markdown.table.unpinBothTooltip' : 'markdown.table.pinBothTooltip';
  }
  if (state.supportsStickyHead) {
    return pinned ? 'markdown.table.unpinHeadTooltip' : 'markdown.table.pinHeadTooltip';
  }
  return pinned ? 'markdown.table.unpinColTooltip' : 'markdown.table.pinColTooltip';
}

/** Measures overflow, scroll position, and column metadata from live DOM nodes. */
export function measureTableScrollMetrics(
  scrollEl: HTMLElement,
  tableEl: HTMLTableElement | null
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
  const firstCell = firstRowCells[0] as HTMLElement | undefined;
  const firstColWidth = firstCell ? Math.round(firstCell.getBoundingClientRect().width) : 0;

  const hasOverflowX = scrollWidth > clientWidth + TABLE_OVERFLOW_EPSILON;
  const hasOverflowY = scrollHeight > clientHeight + TABLE_OVERFLOW_EPSILON;
  const scrolledX = hasOverflowX && scrollLeft > TABLE_SCROLL_EPSILON;
  const scrolledY = hasOverflowY && scrollTop > TABLE_SCROLL_EPSILON;
  const atScrollEndX = !hasOverflowX || scrollLeft + clientWidth >= scrollWidth - TABLE_OVERFLOW_EPSILON;

  return {
    hasOverflowX,
    hasOverflowY,
    scrolledX,
    scrolledY,
    atScrollEndX,
    colCount,
    hasHeader,
    containerWidth: Math.round(clientWidth),
    firstColWidth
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

  if (
    prev.hasOverflowX === hasOverflowX
    && prev.hasOverflowY === hasOverflowY
    && prev.scrolledX === scrolledX
    && prev.scrolledY === scrolledY
    && prev.atScrollEndX === atScrollEndX
  ) {
    return prev;
  }

  return {
    ...prev,
    hasOverflowX,
    hasOverflowY,
    scrolledX,
    scrolledY,
    atScrollEndX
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
    && a.colCount === b.colCount
    && a.hasHeader === b.hasHeader
    && a.containerWidth === b.containerWidth
    && a.firstColWidth === b.firstColWidth
  );
}
