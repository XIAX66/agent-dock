/**
 * 高精度变高扁平虚拟列表引擎（纯函数，零 React 依赖）。
 *
 * 通过预计算前缀和数组 `offsets` + O(log N) 二分查找，在 1,000+ 行规模下保持恒定低 DOM 挂载量，
 * 并保证滚动锚点精确不跳动（无动态测量回弹）、支持强制保活关键行（如拖拽源、就地重命名行）
 * 以及 `scrollToIndex` 与键盘跳过分组头导航。
 */

export interface VirtualItemLike {
  readonly key: string;
  readonly height: number;
}

export interface VirtualLayout {
  /** 长度为 count + 1；offsets[i] 为第 i 项顶边像素，offsets[count] 为总高度。 */
  readonly offsets: readonly number[];
  readonly totalHeight: number;
  readonly count: number;
}

export interface VirtualWindow {
  readonly startIndex: number;
  readonly endIndex: number;
  /** 实际需要挂载的有序去重索引集合（含可视窗 + overscan + extraIndices 保活项）。 */
  readonly mountedIndices: readonly number[];
  readonly totalHeight: number;
  readonly clampedScrollTop: number;
}

export type VirtualScrollAlign = 'auto' | 'start' | 'center';

/** 预计算变高扁平项的前缀和布局（O(N)，1000 行 < 0.05ms）。 */
export function buildVirtualLayout(items: readonly VirtualItemLike[]): VirtualLayout {
  const count = items.length;
  const offsets = new Array<number>(count + 1);
  offsets[0] = 0;
  let acc = 0;
  for (let i = 0; i < count; i++) {
    const raw = items[i]!.height;
    const h = Number.isFinite(raw) && raw > 0 ? raw : 0;
    acc += h;
    offsets[i + 1] = acc;
  }
  return { offsets, totalHeight: acc, count };
}

/** 二分查找第一个底边严格大于 `targetY` 的索引（范围为 [0, count]）。 */
function findFirstIndexEndingAfter(offsets: readonly number[], count: number, targetY: number): number {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! <= targetY) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** 二分查找第一个顶边大于等于 `targetY` 的索引（范围为 [0, count]）。 */
function findFirstIndexStartingAtOrAfter(offsets: readonly number[], count: number, targetY: number): number {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! < targetY) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * 计算当前可视窗口 + overscan 渲染范围，并在列表收缩时自动夹回合法 scrollTop，避免底部白屏。
 */
export function computeVirtualWindow(input: {
  layout: VirtualLayout;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
  extraIndices?: readonly number[];
}): VirtualWindow {
  const { layout } = input;
  const count = layout.count;
  if (count === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      mountedIndices: [],
      totalHeight: 0,
      clampedScrollTop: 0
    };
  }

  const overscan = Math.max(0, Math.floor(input.overscan ?? 6));
  const viewportHeight = Math.max(1, Number.isFinite(input.viewportHeight) ? input.viewportHeight : 320);
  const maxScrollTop = Math.max(0, layout.totalHeight - viewportHeight);
  const rawScrollTop = Number.isFinite(input.scrollTop) ? input.scrollTop : 0;
  const clampedScrollTop = Math.max(0, Math.min(rawScrollTop, maxScrollTop));

  const firstVisible = Math.min(count - 1, findFirstIndexEndingAfter(layout.offsets, count, clampedScrollTop));
  const afterLastVisible = Math.min(
    count,
    Math.max(firstVisible + 1, findFirstIndexStartingAtOrAfter(layout.offsets, count, clampedScrollTop + viewportHeight))
  );

  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(count, afterLastVisible + overscan);

  const extraBefore: number[] = [];
  const extraAfter: number[] = [];
  if (input.extraIndices?.length) {
    const seen = new Set<number>();
    for (const idx of input.extraIndices) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= count) continue;
      if (idx >= startIndex && idx < endIndex) continue;
      if (seen.has(idx)) continue;
      seen.add(idx);
      if (idx < startIndex) extraBefore.push(idx);
      else extraAfter.push(idx);
    }
    extraBefore.sort((a, b) => a - b);
    extraAfter.sort((a, b) => a - b);
  }

  const mountedIndices = new Array<number>(extraBefore.length + (endIndex - startIndex) + extraAfter.length);
  let cursor = 0;
  for (let i = 0; i < extraBefore.length; i++) mountedIndices[cursor++] = extraBefore[i]!;
  for (let i = startIndex; i < endIndex; i++) mountedIndices[cursor++] = i;
  for (let i = 0; i < extraAfter.length; i++) mountedIndices[cursor++] = extraAfter[i]!;

  return {
    startIndex,
    endIndex,
    mountedIndices,
    totalHeight: layout.totalHeight,
    clampedScrollTop
  };
}

/**
 * 计算将 `index` 滚入视口所需的目标 `scrollTop`；若 `align === 'auto'` 且该项已完整可见，返回 `null`（不抖动）。
 */
export function computeScrollToIndexOffset(input: {
  layout: VirtualLayout;
  index: number;
  scrollTop: number;
  viewportHeight: number;
  align?: VirtualScrollAlign;
  padding?: number;
}): number | null {
  const { layout, index } = input;
  if (layout.count === 0 || index < 0 || index >= layout.count) return null;

  const viewportHeight = Math.max(1, Number.isFinite(input.viewportHeight) ? input.viewportHeight : 320);
  const maxScrollTop = Math.max(0, layout.totalHeight - viewportHeight);
  const current = Math.max(0, Math.min(Number.isFinite(input.scrollTop) ? input.scrollTop : 0, maxScrollTop));
  const itemTop = layout.offsets[index]!;
  const itemBottom = layout.offsets[index + 1]!;
  const itemHeight = itemBottom - itemTop;
  const padding = Math.max(0, input.padding ?? 4);
  const align = input.align ?? 'auto';

  let target: number;
  if (align === 'start') {
    target = itemTop - padding;
  } else if (align === 'center') {
    target = itemTop - (viewportHeight - itemHeight) / 2;
  } else {
    const viewTop = current;
    const viewBottom = current + viewportHeight;
    if (itemTop >= viewTop && itemBottom <= viewBottom) {
      return null;
    }
    if (itemTop < viewTop) {
      target = itemTop - padding;
    } else {
      target = itemBottom - viewportHeight + padding;
    }
  }

  return Math.round(Math.max(0, Math.min(target, maxScrollTop)));
}

/**
 * 在扁平虚拟项数组中查找下一个可聚焦项索引（自动跳过时间分组头等不可聚焦行）。
 */
export function findAdjacentFocusableIndex<T>(
  items: readonly T[],
  currentIndex: number,
  move: 'next' | 'prev' | 'first' | 'last',
  isFocusable: (item: T) => boolean
): number {
  const count = items.length;
  if (count === 0) return -1;

  if (move === 'first') {
    for (let i = 0; i < count; i++) {
      if (isFocusable(items[i]!)) return i;
    }
    return -1;
  }
  if (move === 'last') {
    for (let i = count - 1; i >= 0; i--) {
      if (isFocusable(items[i]!)) return i;
    }
    return -1;
  }
  if (move === 'next') {
    const start = Math.max(0, currentIndex + 1);
    for (let i = start; i < count; i++) {
      if (isFocusable(items[i]!)) return i;
    }
    return -1;
  }
  const start = Math.min(count - 1, currentIndex - 1);
  for (let i = start; i >= 0; i--) {
    if (isFocusable(items[i]!)) return i;
  }
  return -1;
}
