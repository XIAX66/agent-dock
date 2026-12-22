import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type UIEvent
} from 'react';
import {
  buildVirtualLayout,
  computeScrollToIndexOffset,
  computeVirtualWindow,
  findAdjacentFocusableIndex,
  type VirtualItemLike,
  type VirtualScrollAlign
} from './virtual-list-engine';

export interface VirtualScrollAreaHandle {
  scrollToIndex(index: number, options?: { align?: VirtualScrollAlign; behavior?: ScrollBehavior }): void;
  scrollToKey(key: string, options?: { align?: VirtualScrollAlign; behavior?: ScrollBehavior }): boolean;
  scrollToTop(): void;
  getElement(): HTMLDivElement | null;
}

export interface VirtualScrollAreaProps<T extends VirtualItemLike> {
  items: readonly T[];
  renderItem: (item: T, index: number) => ReactNode;
  /** 诊断与测试用列表标识（输出到 `data-virtual-list`）。 */
  listId?: string;
  testId?: string;
  ariaLabel?: string;
  role?: string;
  className?: string;
  style?: CSSProperties;
  /** 容器底部额外留白（如移动端避让底部 Tab Bar），不干扰行偏移计算。 */
  contentPaddingBottom?: string;
  /** 首帧 / SSR（ResizeObserver 触发前）兜底视口高度，保证首屏即严格窗口化。 */
  defaultViewportHeight?: number;
  overscan?: number;
  /** 无论是否在视口内都强制保持挂载的项 key（例如正在拖拽的源行、正在就地改名的行）。 */
  forceMountKeys?: readonly (string | undefined)[];
  /** 变化时自动滚回顶部（如移动端切换分区 Tab 或搜索词变化）。 */
  resetScrollKey?: string;
  /** 判断某行是否参与 ArrowUp / ArrowDown / Home / End 键盘焦点导航。 */
  isItemFocusable?: (item: T) => boolean;
  /** 滚动活动回调（用于即时收起 hover 预览卡或关闭移动端已滑开行）。 */
  onScrollActivity?: () => void;
}

function VirtualScrollAreaInner<T extends VirtualItemLike>(
  {
    items,
    renderItem,
    listId,
    testId,
    ariaLabel,
    role,
    className = '',
    style,
    contentPaddingBottom,
    defaultViewportHeight = 420,
    overscan = 6,
    forceMountKeys,
    resetScrollKey,
    isItemFocusable,
    onScrollActivity
  }: VirtualScrollAreaProps<T>,
  ref: Ref<VirtualScrollAreaHandle>
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);
  const pendingScrollTopRef = useRef<number>(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(defaultViewportHeight);
  const prevResetKeyRef = useRef(resetScrollKey);

  const layout = useMemo(() => buildVirtualLayout(items), [items]);

  const keyToIndex = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < items.length; i++) {
      map.set(items[i]!.key, i);
    }
    return map;
  }, [items]);

  const extraIndices = useMemo(() => {
    if (!forceMountKeys?.length) return undefined;
    const indices: number[] = [];
    for (const key of forceMountKeys) {
      if (!key) continue;
      const idx = keyToIndex.get(key);
      if (idx !== undefined) indices.push(idx);
    }
    return indices.length > 0 ? indices : undefined;
  }, [forceMountKeys, keyToIndex]);

  useEffect(() => {
    if (prevResetKeyRef.current === resetScrollKey) return;
    prevResetKeyRef.current = resetScrollKey;
    pendingScrollTopRef.current = 0;
    setScrollTop(0);
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [resetScrollKey]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const syncHeight = () => {
      const next = Math.round(el.clientHeight);
      if (next > 0) {
        setViewportHeight(prev => (prev === next ? prev : next));
      }
    };
    syncHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const windowSlice = useMemo(
    () =>
      computeVirtualWindow({
        layout,
        scrollTop,
        viewportHeight,
        overscan,
        extraIndices
      }),
    [layout, scrollTop, viewportHeight, overscan, extraIndices]
  );

  // 列表收缩导致容器 scrollTop 越界时，同步把真实 DOM scrollTop 夹回合法范围，避免滚动条悬空。
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, layout.totalHeight - viewportHeight);
    if (el.scrollTop > maxScroll + 1) {
      el.scrollTop = maxScroll;
      pendingScrollTopRef.current = maxScroll;
      setScrollTop(prev => (prev === maxScroll ? prev : maxScroll));
    }
  }, [layout.totalHeight, viewportHeight]);

  const scrollToIndex = useCallback(
    (index: number, options?: { align?: VirtualScrollAlign; behavior?: ScrollBehavior }) => {
      const el = containerRef.current;
      if (!el) return;
      const liveViewport = el.clientHeight > 0 ? el.clientHeight : viewportHeight;
      const target = computeScrollToIndexOffset({
        layout,
        index,
        scrollTop: el.scrollTop,
        viewportHeight: liveViewport,
        align: options?.align ?? 'auto'
      });
      if (target === null) return;
      if (options?.behavior === 'smooth' && typeof el.scrollTo === 'function') {
        el.scrollTo({ top: target, behavior: 'smooth' });
      } else {
        el.scrollTop = target;
      }
      pendingScrollTopRef.current = target;
      setScrollTop(prev => (prev === target ? prev : target));
    },
    [layout, viewportHeight]
  );

  const scrollToKey = useCallback(
    (key: string, options?: { align?: VirtualScrollAlign; behavior?: ScrollBehavior }): boolean => {
      const idx = keyToIndex.get(key);
      if (idx === undefined) return false;
      scrollToIndex(idx, options);
      return true;
    },
    [keyToIndex, scrollToIndex]
  );

  const scrollToTop = useCallback(() => {
    const el = containerRef.current;
    if (el) el.scrollTop = 0;
    pendingScrollTopRef.current = 0;
    setScrollTop(0);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex,
      scrollToKey,
      scrollToTop,
      getElement: () => containerRef.current
    }),
    [scrollToIndex, scrollToKey, scrollToTop]
  );

  const handleScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const nextTop = event.currentTarget.scrollTop;
      pendingScrollTopRef.current = nextTop;
      onScrollActivity?.();
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const settled = pendingScrollTopRef.current;
        setScrollTop(prev => (Math.abs(prev - settled) < 1 ? prev : settled));
      });
    },
    [onScrollActivity]
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!isItemFocusable) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;
      // 输入框/可编辑区内部（如重命名会话的 Input）不劫持方向键与 Home/End。
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;

      const move: 'next' | 'prev' | 'first' | 'last' | null =
        event.key === 'ArrowDown'
          ? 'next'
          : event.key === 'ArrowUp'
            ? 'prev'
            : event.key === 'Home'
              ? 'first'
              : event.key === 'End'
                ? 'last'
                : null;
      if (!move) return;

      const rowWrapper = target.closest<HTMLElement>('[data-virtual-index]');
      if (!rowWrapper) return;
      const currentIdx = Number(rowWrapper.dataset.virtualIndex);
      if (!Number.isInteger(currentIdx)) return;

      const nextIdx = findAdjacentFocusableIndex(items, currentIdx, move, isItemFocusable);
      if (nextIdx < 0 || nextIdx === currentIdx) return;

      event.preventDefault();
      scrollToIndex(nextIdx, { align: 'auto' });

      const focusTarget = () => {
        const container = containerRef.current;
        if (!container) return;
        const nextRow = container.querySelector<HTMLElement>(`[data-virtual-index="${nextIdx}"]`);
        const focusable = nextRow?.querySelector<HTMLElement>('[tabindex="0"], button:not([disabled])') ?? nextRow;
        focusable?.focus({ preventScroll: true });
      };
      requestAnimationFrame(focusTarget);
    },
    [isItemFocusable, items, scrollToIndex]
  );

  return (
    <div
      ref={containerRef}
      role={role}
      aria-label={ariaLabel}
      data-testid={testId}
      data-virtual-list={listId}
      data-total-count={items.length}
      data-rendered-count={windowSlice.mountedIndices.length}
      onScroll={handleScroll}
      onKeyDown={isItemFocusable ? handleKeyDown : undefined}
      style={style}
      className={`overflow-y-auto overscroll-contain ${className}`}
    >
      <div
        style={{
          position: 'relative',
          height: `${windowSlice.totalHeight}px`,
          width: '100%'
        }}
      >
        {windowSlice.mountedIndices.map(index => {
          const item = items[index]!;
          const top = layout.offsets[index]!;
          return (
            <div
              key={item.key}
              data-virtual-index={index}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                height: `${item.height}px`,
                transform: `translate3d(0, ${top}px, 0)`
              }}
            >
              {renderItem(item, index)}
            </div>
          );
        })}
      </div>
      {contentPaddingBottom && (
        <div aria-hidden="true" style={{ height: contentPaddingBottom }} />
      )}
    </div>
  );
}

export const VirtualScrollArea = forwardRef(VirtualScrollAreaInner) as <T extends VirtualItemLike>(
  props: VirtualScrollAreaProps<T> & { ref?: Ref<VirtualScrollAreaHandle> }
) => ReactNode;
