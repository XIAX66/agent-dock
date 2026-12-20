import { ChevronDown, ChevronUp, FilePenLine, PawPrint } from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject
} from 'react';
import type { OutputPluginRegistry } from '@agent-dock/agent-dock-shared';
import { useBi, useLocale } from './i18n';
import { HOVER_CLOSE_GRACE_MS } from './hover-bridge';
import { formatUserMessageTime } from './send-time';
import type { TimelineTurn } from './timeline';
import {
  buildTurnNavItems,
  clampPopoverTop,
  computeCenteredTrackScrollTop,
  MAX_VISIBLE_TICKS,
  MIN_CONTAINER_WIDTH_FOR_NAV,
  MIN_TURNS_FOR_NAV,
  resolveActiveTurnIdFromViewport,
  resolveMaxVisibleTicksForHeight,
  resolveTurnJumpScrollPlan,
  TICK_ROW_HEIGHT_PX,
  type TurnNavItem,
  type TurnViewportRect
} from './turn-nav-model';

type HoverState = {
  /** 仅存 turnId，展示时从实时 items 派生，避免流式输出或语言切换时浮层内容陈旧。 */
  turnId: string;
  anchorKind: 'tick' | 'first' | 'last';
  /** 触发按钮中心点相对于 wrapper 顶部的 Y 坐标（px）。 */
  anchorCenterY: number;
};

export interface TurnNavRailProps {
  sessionId: string;
  turns: readonly TimelineTurn[];
  containerRef: RefObject<HTMLDivElement | null>;
  wrapperRef: RefObject<HTMLDivElement | null>;
  sessionBusy: boolean;
  /** 时间线当前是否处于自动贴底跟随态（首次进入会话时为 true，避免首帧尚未完成贴底时被误测为 #1）。 */
  isFollowing?: boolean;
  outputPluginRegistry?: OutputPluginRegistry;
  /** 多选导出模式或骨架屏加载态下暂时隐藏导航条。 */
  hidden?: boolean;
  onPauseFollowing(options?: { lockUntilUserScroll?: boolean }): void;
}

const SCROLL_INTERRUPT_KEYS = new Set([
  'PageUp',
  'PageDown',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  ' '
]);

/** 根据按键计算刻度轨道内 roving tabIndex 的下一个焦点索引；非导航键返回 null。 */
export function resolveRovingTickNextIndex(
  key: string,
  currentIndex: number,
  totalCount: number
): number | null {
  if (totalCount <= 0) return null;
  if (key === 'ArrowUp') return Math.max(0, currentIndex - 1);
  if (key === 'ArrowDown') return Math.min(totalCount - 1, currentIndex + 1);
  if (key === 'Home') return 0;
  if (key === 'End') return totalCount - 1;
  return null;
}

/** 鼠标悬停在 ^ / v 滚动小条上时的连续滚动速度（px/s，约 14.5 格/秒）。 */
const TRACK_AUTO_SCROLL_PX_PER_SEC = 160;
/** 点击 ^ / v 滚动小条时的单次步进距离（5 格）。 */
const TRACK_STEP_SCROLL_PX = TICK_ROW_HEIGHT_PX * 5;

function escapeTurnSelectorValue(turnId: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(turnId);
  }
  return turnId.replace(/["\\]/g, '\\$&');
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** 计算每条横杠在默认态、活跃态与悬停波浪态下的视觉宽度（px）和样式类。 */
function resolveTickVisual(input: {
  isActive: boolean;
  isOngoing: boolean;
  itemIndex: number;
  hoveredItemIndex: number | null;
}): { widthPx: number; heightClass: string; colorClass: string } {
  const { isActive, isOngoing, itemIndex, hoveredItemIndex } = input;
  const distance =
    hoveredItemIndex === null ? Infinity : Math.abs(itemIndex - hoveredItemIndex);

  if (distance === 0) {
    return {
      widthPx: 18,
      heightClass: 'h-[2.5px]',
      colorClass: 'bg-zinc-900'
    };
  }
  if (distance === 1) {
    return {
      widthPx: isActive ? 16 : 13,
      heightClass: isActive ? 'h-[2.5px]' : 'h-[2px]',
      colorClass: isActive ? 'bg-zinc-800' : 'bg-zinc-500'
    };
  }
  if (distance === 2) {
    return {
      widthPx: isActive ? 15 : 10,
      heightClass: isActive ? 'h-[2.5px]' : 'h-[2px]',
      colorClass: isActive ? 'bg-zinc-800' : 'bg-zinc-400'
    };
  }
  if (isActive) {
    return {
      widthPx: 15,
      heightClass: 'h-[2.5px]',
      colorClass: isOngoing ? 'bg-emerald-600' : 'bg-zinc-800'
    };
  }
  return {
    widthPx: 8,
    heightClass: 'h-[2px]',
    colorClass: isOngoing ? 'bg-emerald-500/75' : 'bg-zinc-300'
  };
}

export const TurnNavRail = memo(function TurnNavRail({
  sessionId,
  turns,
  containerRef,
  wrapperRef,
  sessionBusy,
  isFollowing = false,
  outputPluginRegistry,
  hidden = false,
  onPauseFollowing
}: TurnNavRailProps) {
  const L = useBi();
  const locale = useLocale();

  const [wrapperSize, setWrapperSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0
  });
  const [activeTurnId, setActiveTurnId] = useState<string | undefined>(undefined);
  const [focusedTurnId, setFocusedTurnId] = useState<string | undefined>(undefined);
  const [hoverState, setHoverState] = useState<HoverState | null>(null);
  const [isPointerInside, setIsPointerInside] = useState(false);
  const [popoverHeight, setPopoverHeight] = useState(104);
  const [recentlyScrolling, setRecentlyScrolling] = useState(false);
  const [trackEdges, setTrackEdges] = useState<{ canScrollUp: boolean; canScrollDown: boolean }>({
    canScrollUp: false,
    canScrollDown: false
  });
  const [autoScrollDir, setAutoScrollDir] = useState<'up' | 'down' | null>(null);

  const trackRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const tickButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const hoverDismissTimerRef = useRef<number | null>(null);
  const scrollFadeTimerRef = useRef<number | null>(null);
  const resizeMeasureTimerRef = useRef<number | null>(null);
  const rafMeasureRef = useRef<number | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const autoScrollLastTsRef = useRef<number | null>(null);
  /** 清理跳转注册的 scrollend 监听与兜底定时器，防止组件卸载、切会话或连续点击时泄漏。 */
  const jumpCleanupRef = useRef<(() => void) | null>(null);
  /** 标记当前会话的轨道是否已完成首次居中定位（首次定位用 auto 避免首帧闪动）。 */
  const hasCenteredTrackRef = useRef(false);
  /** 点击跳转期间短暂锁定高亮目标，防止滚过中间轮次时高亮闪烁。 */
  const jumpLockRef = useRef<{ turnId: string; expiresAt: number } | null>(null);
  /** 点击落点钉住保护：目标轮次很短时防止落稳后被视口 28% 参考线误判为下一轮，用户主动滚动后即释放。 */
  const pinnedJumpRef = useRef<{ turnId: string; targetScrollTop: number } | null>(null);
  const prevIsFollowingRef = useRef(isFollowing);

  const cancelHoverDismiss = useCallback(() => {
    if (hoverDismissTimerRef.current !== null) {
      window.clearTimeout(hoverDismissTimerRef.current);
      hoverDismissTimerRef.current = null;
    }
  }, []);

  const clearScrollFadeTimer = useCallback(() => {
    if (scrollFadeTimerRef.current !== null) {
      window.clearTimeout(scrollFadeTimerRef.current);
      scrollFadeTimerRef.current = null;
    }
  }, []);

  const clearResizeMeasureTimer = useCallback(() => {
    if (resizeMeasureTimerRef.current !== null) {
      window.clearTimeout(resizeMeasureTimerRef.current);
      resizeMeasureTimerRef.current = null;
    }
  }, []);

  const clearJumpCleanup = useCallback(() => {
    const cleanup = jumpCleanupRef.current;
    if (cleanup) {
      jumpCleanupRef.current = null;
      cleanup();
    }
  }, []);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
    autoScrollLastTsRef.current = null;
    setAutoScrollDir(null);
  }, []);

  // 切换会话时重置局部状态并清理所有挂起的定时器和监听
  useEffect(() => {
    cancelHoverDismiss();
    clearScrollFadeTimer();
    clearResizeMeasureTimer();
    clearJumpCleanup();
    stopAutoScroll();
    setActiveTurnId(undefined);
    setFocusedTurnId(undefined);
    setHoverState(null);
    setIsPointerInside(false);
    setRecentlyScrolling(false);
    hasCenteredTrackRef.current = false;
    jumpLockRef.current = null;
    pinnedJumpRef.current = null;
  }, [
    sessionId,
    cancelHoverDismiss,
    clearScrollFadeTimer,
    clearResizeMeasureTimer,
    clearJumpCleanup,
    stopAutoScroll
  ]);

  // 监听外层对话容器宽高：窄容器（分屏、抽屉、窄窗口、移动端）自动隐藏。
  // 注意必须使用 useEffect 而非 useLayoutEffect：父级 HostComponent 的 ref 在子组件 layout effect 之后才 attach。
  useEffect(() => {
    const wrapper = wrapperRef.current ?? containerRef.current?.parentElement;
    if (!wrapper) return;
    const syncSize = () => {
      const nextWidth = wrapper.clientWidth;
      const nextHeight = wrapper.clientHeight;
      setWrapperSize(prev =>
        prev.width === nextWidth && prev.height === nextHeight
          ? prev
          : { width: nextWidth, height: nextHeight }
      );
    };
    syncSize();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncSize);
    observer.observe(wrapper);
    return () => observer.disconnect();
  }, [wrapperRef, containerRef, sessionId]);

  // 隐藏态或窄容器下推迟条目构建，避免不可见时在流式更新期间浪费提取开销
  const canBuildItems = !hidden && wrapperSize.width >= MIN_CONTAINER_WIDTH_FOR_NAV;
  const items = useMemo(
    () =>
      canBuildItems
        ? buildTurnNavItems(turns, {
            sessionBusy,
            locale,
            registry: outputPluginRegistry
          })
        : [],
    [canBuildItems, turns, sessionBusy, locale, outputPluginRegistry]
  );

  const isVisible = canBuildItems && items.length >= MIN_TURNS_FOR_NAV;

  const maxVisible = resolveMaxVisibleTicksForHeight(wrapperSize.height, MAX_VISIBLE_TICKS);
  const isScrollable = items.length > maxVisible;
  const trackHeightPx = maxVisible * TICK_ROW_HEIGHT_PX;

  const resolvedActiveIndex = useMemo(() => {
    if (items.length === 0) return 0;
    if (!activeTurnId) return items.length - 1;
    const idx = items.findIndex(item => item.turnId === activeTurnId);
    return idx >= 0 ? idx : items.length - 1;
  }, [items, activeTurnId]);

  const syncTrackEdges = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const maxScroll = Math.max(0, track.scrollHeight - track.clientHeight);
    const nextUp = track.scrollTop > 1;
    const nextDown = maxScroll - track.scrollTop > 1;
    setTrackEdges(prev =>
      prev.canScrollUp === nextUp && prev.canScrollDown === nextDown
        ? prev
        : { canScrollUp: nextUp, canScrollDown: nextDown }
    );
  }, []);

  const centerTrackOnIndex = useCallback(
    (index: number, behavior: 'auto' | 'smooth') => {
      const track = trackRef.current;
      if (!track || !isScrollable) return;
      const viewportHeightPx = track.clientHeight || trackHeightPx;
      const targetTop = computeCenteredTrackScrollTop({
        activeIndex: index,
        totalCount: items.length,
        viewportHeightPx,
        tickHeightPx: TICK_ROW_HEIGHT_PX
      });
      const resolvedBehavior = behavior === 'smooth' && prefersReducedMotion() ? 'auto' : behavior;
      if (Math.abs(track.scrollTop - targetTop) < 1) {
        syncTrackEdges();
        return;
      }
      track.scrollTo({ top: targetTop, behavior: resolvedBehavior });
      if (resolvedBehavior === 'auto') {
        syncTrackEdges();
      }
    },
    [isScrollable, items.length, trackHeightPx, syncTrackEdges]
  );

  // 不可见或退出可滚动态时重置首帧居中标记、及时收起悬停态与自动滚动
  useEffect(() => {
    if (!isVisible || !isScrollable) {
      hasCenteredTrackRef.current = false;
    }
    if (!isVisible) {
      cancelHoverDismiss();
      clearJumpCleanup();
      stopAutoScroll();
      setHoverState(prev => (prev === null ? prev : null));
      setIsPointerInside(prev => (prev ? false : prev));
    }
  }, [isVisible, isScrollable, cancelHoverDismiss, clearJumpCleanup, stopAutoScroll]);

  // 首次显示可滚动轨道时，在绘制前同步定位到当前活跃轮次居中位置（零闪动、无需鼠标触发）
  useLayoutEffect(() => {
    if (!isVisible || !isScrollable || hasCenteredTrackRef.current) return;
    const track = trackRef.current;
    if (!track) return;
    const targetTop = computeCenteredTrackScrollTop({
      activeIndex: resolvedActiveIndex,
      totalCount: items.length,
      viewportHeightPx: track.clientHeight || trackHeightPx,
      tickHeightPx: TICK_ROW_HEIGHT_PX
    });
    track.scrollTop = targetTop;
    hasCenteredTrackRef.current = true;
    syncTrackEdges();
  }, [isVisible, isScrollable, resolvedActiveIndex, items.length, trackHeightPx, syncTrackEdges]);

  // 鼠标移开导航区域、或非悬停态下活跃轮次/高度变化时，将当前活跃轮次平滑居中到轨道正中
  useEffect(() => {
    if (!isVisible || !isScrollable || !hasCenteredTrackRef.current) return;
    if (isPointerInside) {
      syncTrackEdges();
      return;
    }
    centerTrackOnIndex(resolvedActiveIndex, 'smooth');
  }, [
    isVisible,
    isScrollable,
    isPointerInside,
    resolvedActiveIndex,
    trackHeightPx,
    items.length,
    centerTrackOnIndex,
    syncTrackEdges
  ]);

  // 悬停在 ^ / v 滚动小条上时持续平滑滚动中间轨道
  const startAutoScroll = useCallback(
    (direction: 'up' | 'down') => {
      stopAutoScroll();
      setHoverState(null);
      setAutoScrollDir(direction);

      const step = (timestamp: number) => {
        const track = trackRef.current;
        if (!track) {
          stopAutoScroll();
          return;
        }
        const prevTs = autoScrollLastTsRef.current ?? timestamp;
        autoScrollLastTsRef.current = timestamp;
        const deltaSec = Math.min(0.05, Math.max(0, (timestamp - prevTs) / 1000));
        const deltaPx = TRACK_AUTO_SCROLL_PX_PER_SEC * deltaSec * (direction === 'up' ? -1 : 1);
        const maxScroll = Math.max(0, track.scrollHeight - track.clientHeight);
        const nextTop = Math.max(0, Math.min(maxScroll, track.scrollTop + deltaPx));
        track.scrollTop = nextTop;
        syncTrackEdges();

        const reachedEdge =
          (direction === 'up' && nextTop <= 0.5) ||
          (direction === 'down' && nextTop >= maxScroll - 0.5);
        if (reachedEdge) {
          stopAutoScroll();
          return;
        }
        autoScrollRafRef.current = requestAnimationFrame(step);
      };

      autoScrollRafRef.current = requestAnimationFrame(step);
    },
    [stopAutoScroll, syncTrackEdges]
  );

  const nudgeTrack = useCallback(
    (direction: 'up' | 'down') => {
      const track = trackRef.current;
      if (!track) return;
      const maxScroll = Math.max(0, track.scrollHeight - track.clientHeight);
      const delta = direction === 'up' ? -TRACK_STEP_SCROLL_PX : TRACK_STEP_SCROLL_PX;
      const nextTop = Math.max(0, Math.min(maxScroll, track.scrollTop + delta));
      track.scrollTo({ top: nextTop, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    },
    []
  );

  const navTurnIds = useMemo(() => new Set(items.map(item => item.turnId)), [items]);
  const latestTurnId = items.at(-1)?.turnId;

  const measureActiveTurn = useCallback(() => {
    const container = containerRef.current;
    if (!container || navTurnIds.size === 0) return;

    const lock = jumpLockRef.current;
    if (lock) {
      if (performance.now() < lock.expiresAt && navTurnIds.has(lock.turnId)) {
        setActiveTurnId(prev => (prev === lock.turnId ? prev : lock.turnId));
        return;
      }
      jumpLockRef.current = null;
    }

    const pinned = pinnedJumpRef.current;
    if (pinned) {
      if (
        navTurnIds.has(pinned.turnId) &&
        Math.abs(container.scrollTop - pinned.targetScrollTop) <= 10
      ) {
        setActiveTurnId(prev => (prev === pinned.turnId ? prev : pinned.turnId));
        return;
      }
      pinnedJumpRef.current = null;
    }

    // 时间线处于自动贴底跟随态（例如首次进入长会话等待首帧贴底或流式输出贴底）时，
    // 直接锁定最新一轮，避免正文尚未滚到底（scrollTop === 0）时被误测为 #1。
    if (isFollowing && latestTurnId) {
      setActiveTurnId(prev => (prev === latestTurnId ? prev : latestTurnId));
      return;
    }

    const containerRect = container.getBoundingClientRect();
    const turnNodes = container.querySelectorAll<HTMLElement>('[data-timeline-turn]');
    const rects: TurnViewportRect[] = [];
    for (const node of turnNodes) {
      const turnId = node.getAttribute('data-timeline-turn');
      if (!turnId || !navTurnIds.has(turnId)) continue;
      const r = node.getBoundingClientRect();
      rects.push({
        turnId,
        top: r.top - containerRect.top,
        bottom: r.bottom - containerRect.top
      });
    }

    const scrollBottomGap = Math.max(
      0,
      container.scrollHeight - container.scrollTop - container.clientHeight
    );
    const resolved = resolveActiveTurnIdFromViewport({
      rects,
      containerHeight: container.clientHeight,
      scrollBottomGap
    });
    if (resolved) {
      setActiveTurnId(prev => (prev === resolved ? prev : resolved));
    }
  }, [containerRef, navTurnIds, isFollowing, latestTurnId]);

  const scheduleMeasure = useCallback(() => {
    if (rafMeasureRef.current !== null) return;
    rafMeasureRef.current = requestAnimationFrame(() => {
      rafMeasureRef.current = null;
      measureActiveTurn();
    });
  }, [measureActiveTurn]);

  // 监听滚动容器 scroll 与用户主动打断跳转锁
  useEffect(() => {
    if (!isVisible) return;
    const container = containerRef.current;
    if (!container) return;

    scheduleMeasure();

    const onScroll = () => {
      scheduleMeasure();
      setRecentlyScrolling(true);
      if (scrollFadeTimerRef.current !== null) {
        window.clearTimeout(scrollFadeTimerRef.current);
      }
      scrollFadeTimerRef.current = window.setTimeout(() => {
        scrollFadeTimerRef.current = null;
        setRecentlyScrolling(false);
      }, 900);
    };

    const clearJumpLockOnUserInput = () => {
      if (jumpLockRef.current) {
        jumpLockRef.current = null;
      }
      if (pinnedJumpRef.current) {
        pinnedJumpRef.current = null;
      }
    };

    const clearJumpLockOnKeyDown = (event: KeyboardEvent) => {
      if (SCROLL_INTERRUPT_KEYS.has(event.key)) {
        clearJumpLockOnUserInput();
      }
    };

    container.addEventListener('scroll', onScroll, { passive: true });
    container.addEventListener('wheel', clearJumpLockOnUserInput, { passive: true });
    container.addEventListener('touchmove', clearJumpLockOnUserInput, { passive: true });
    container.addEventListener('pointerdown', clearJumpLockOnUserInput, { passive: true });
    container.addEventListener('keydown', clearJumpLockOnKeyDown);

    // 正文异步加载（代码块、折叠过程块、图片等）撑开高度后自动补测活跃轮次；
    // 做轻量节流避免非跟随态流式输出时每帧全量读取 getBoundingClientRect。
    let contentResizeObserver: ResizeObserver | undefined;
    const contentEl = container.firstElementChild;
    if (contentEl && typeof ResizeObserver !== 'undefined') {
      contentResizeObserver = new ResizeObserver(() => {
        if (resizeMeasureTimerRef.current !== null) return;
        resizeMeasureTimerRef.current = window.setTimeout(() => {
          resizeMeasureTimerRef.current = null;
          scheduleMeasure();
        }, 160);
      });
      contentResizeObserver.observe(contentEl);
    }

    return () => {
      container.removeEventListener('scroll', onScroll);
      container.removeEventListener('wheel', clearJumpLockOnUserInput);
      container.removeEventListener('touchmove', clearJumpLockOnUserInput);
      container.removeEventListener('pointerdown', clearJumpLockOnUserInput);
      container.removeEventListener('keydown', clearJumpLockOnKeyDown);
      contentResizeObserver?.disconnect();
      clearScrollFadeTimer();
      clearResizeMeasureTimer();
      if (rafMeasureRef.current !== null) {
        cancelAnimationFrame(rafMeasureRef.current);
        rafMeasureRef.current = null;
      }
    };
  }, [isVisible, containerRef, scheduleMeasure, clearScrollFadeTimer, clearResizeMeasureTimer]);

  // 轮次列表长度、跟随状态或容器高度变化时刷新一次当前活跃轮次；
  // 当用户点击「回到最新消息」恢复跟随时，立即释放旧跳转锁防止高亮卡在历史轮次。
  useEffect(() => {
    const resumedFollowing = isFollowing && !prevIsFollowingRef.current;
    prevIsFollowingRef.current = isFollowing;
    if (resumedFollowing) {
      clearJumpCleanup();
      jumpLockRef.current = null;
      pinnedJumpRef.current = null;
    }
    if (!isVisible) return;
    scheduleMeasure();
  }, [isVisible, items.length, isFollowing, wrapperSize.height, scheduleMeasure, clearJumpCleanup]);

  // 从实时 items 派生当前悬停条目与索引，保证流式输出或语言切换时浮层内容同步刷新
  const hoveredIndex = useMemo(
    () => (hoverState ? items.findIndex(item => item.turnId === hoverState.turnId) : -1),
    [items, hoverState]
  );
  const hoveredItem = hoveredIndex >= 0 ? items[hoveredIndex] : undefined;
  const hoveredTickIndex = hoverState?.anchorKind === 'tick' && hoveredIndex >= 0 ? hoveredIndex : null;

  // 键盘 Escape 关闭当前预览浮层（WCAG 1.4.13）
  useEffect(() => {
    if (!hoveredItem) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        cancelHoverDismiss();
        setHoverState(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hoveredItem, cancelHoverDismiss]);

  // 组件卸载时清理定时器、监听与 rAF
  useEffect(
    () => () => {
      cancelHoverDismiss();
      clearScrollFadeTimer();
      clearResizeMeasureTimer();
      clearJumpCleanup();
      if (rafMeasureRef.current !== null) cancelAnimationFrame(rafMeasureRef.current);
      if (autoScrollRafRef.current !== null) cancelAnimationFrame(autoScrollRafRef.current);
    },
    [cancelHoverDismiss, clearScrollFadeTimer, clearResizeMeasureTimer, clearJumpCleanup]
  );

  // 测量浮层实际高度以精确钳制上下安全边界
  useLayoutEffect(() => {
    if (!hoveredItem || !popoverRef.current) return;
    const h = popoverRef.current.offsetHeight;
    if (h > 0 && h !== popoverHeight) {
      setPopoverHeight(h);
    }
  }, [hoveredItem, hoverState?.anchorKind, popoverHeight]);

  const handleRailMouseEnter = useCallback(() => {
    cancelHoverDismiss();
    setIsPointerInside(true);
  }, [cancelHoverDismiss]);

  const scheduleHoverDismiss = useCallback(() => {
    cancelHoverDismiss();
    stopAutoScroll();
    hoverDismissTimerRef.current = window.setTimeout(() => {
      hoverDismissTimerRef.current = null;
      setHoverState(null);
      setIsPointerInside(false);
    }, HOVER_CLOSE_GRACE_MS);
  }, [cancelHoverDismiss, stopAutoScroll]);

  const openHoverForButton = useCallback(
    (
      buttonEl: HTMLElement,
      turnId: string,
      anchorKind: HoverState['anchorKind']
    ) => {
      cancelHoverDismiss();
      const wrapper = wrapperRef.current ?? containerRef.current?.parentElement;
      if (!wrapper) return;
      const wrapperRect = wrapper.getBoundingClientRect();
      const btnRect = buttonEl.getBoundingClientRect();
      const anchorCenterY = btnRect.top - wrapperRect.top + btnRect.height / 2;
      setHoverState({
        turnId,
        anchorKind,
        anchorCenterY
      });
    },
    [cancelHoverDismiss, wrapperRef, containerRef]
  );

  const jumpToTurn = useCallback(
    (turnId: string) => {
      const container = containerRef.current;
      if (!container) return;

      const targetEl = container.querySelector<HTMLElement>(
        `[data-timeline-turn="${escapeTurnSelectorValue(turnId)}"]`
      );
      if (!targetEl) return;

      clearJumpCleanup();
      onPauseFollowing({ lockUntilUserScroll: true });
      setActiveTurnId(turnId);

      const containerRect = container.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const rawTop = container.scrollTop + (targetRect.top - containerRect.top) - 18;
      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const clampedTop = Math.max(0, Math.min(rawTop, maxScrollTop));

      const plan = resolveTurnJumpScrollPlan({
        currentScrollTop: container.scrollTop,
        targetScrollTop: clampedTop,
        containerHeight: container.clientHeight,
        reducedMotion: prefersReducedMotion()
      });

      pinnedJumpRef.current = { turnId, targetScrollTop: clampedTop };

      if (plan.behavior === 'auto') {
        const lockToken = { turnId, expiresAt: performance.now() + 120 };
        jumpLockRef.current = lockToken;
        let autoTimer: number | null = null;
        const cleanupAuto = () => {
          if (autoTimer !== null) {
            window.clearTimeout(autoTimer);
            autoTimer = null;
          }
        };
        autoTimer = window.setTimeout(() => {
          autoTimer = null;
          if (jumpCleanupRef.current === cleanupAuto) {
            jumpCleanupRef.current = null;
          }
          if (jumpLockRef.current === lockToken) {
            jumpLockRef.current = null;
          }
          scheduleMeasure();
        }, 130);
        jumpCleanupRef.current = cleanupAuto;
        container.scrollTo({ top: clampedTop, behavior: 'auto' });
        return;
      }

      const lockToken = {
        turnId,
        expiresAt: performance.now() + 520
      };
      jumpLockRef.current = lockToken;

      let fallbackTimer: number | null = null;
      const cleanup = () => {
        container.removeEventListener('scrollend', unlockAndMeasure);
        if (fallbackTimer !== null) {
          window.clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
      };
      const unlockAndMeasure = () => {
        cleanup();
        if (jumpCleanupRef.current === cleanup) {
          jumpCleanupRef.current = null;
        }
        if (jumpLockRef.current === lockToken) {
          jumpLockRef.current = null;
        }
        scheduleMeasure();
      };
      jumpCleanupRef.current = cleanup;
      container.addEventListener('scrollend', unlockAndMeasure, { once: true, passive: true });
      fallbackTimer = window.setTimeout(unlockAndMeasure, 540);

      container.scrollTo({
        top: clampedTop,
        behavior: 'smooth'
      });
    },
    [containerRef, clearJumpCleanup, onPauseFollowing, scheduleMeasure]
  );

  const rovingTickIndex = useMemo(() => {
    if (items.length === 0) return 0;
    if (focusedTurnId) {
      const idx = items.findIndex(item => item.turnId === focusedTurnId);
      if (idx >= 0) return idx;
    }
    return resolvedActiveIndex;
  }, [items, focusedTurnId, resolvedActiveIndex]);

  const handleTickKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, itemIndex: number) => {
      const nextIndex = resolveRovingTickNextIndex(event.key, itemIndex, items.length);
      if (nextIndex === null || nextIndex === itemIndex) return;
      event.preventDefault();
      const nextItem = items[nextIndex];
      if (!nextItem) return;
      setFocusedTurnId(nextItem.turnId);
      const nextButton = tickButtonRefs.current.get(nextItem.turnId);
      if (nextButton) {
        nextButton.scrollIntoView?.({ block: 'nearest' });
        nextButton.focus();
      }
    },
    [items]
  );

  if (!isVisible) return null;

  const firstItem = items[0]!;
  const lastItem = items[items.length - 1]!;
  const effectiveActiveTurnId = items[resolvedActiveIndex]?.turnId;

  const isRailHighlighted = isPointerInside || hoveredItem !== undefined || recentlyScrolling;
  const clampedPopoverTop =
    hoverState && hoveredItem
      ? clampPopoverTop({
          anchorCenterY: hoverState.anchorCenterY,
          popoverHeight,
          containerHeight: wrapperSize.height,
          margin: 12
        })
      : 12;

  const renderAssistantFallback = (status: TurnNavItem['status']) => {
    if (status === 'ongoing') return L('正在思考与执行…', 'Thinking and executing…');
    if (status === 'interrupted') return L('该轮已中断', 'Interrupted');
    if (status === 'failed') return L('该轮执行出错', 'Execution failed');
    if (status === 'waiting') return L('等待回复…', 'Waiting for reply…');
    return L('已完成（无文本回复）', 'Completed (no text reply)');
  };

  return (
    <>
      <nav
        aria-label={L('对话轮次导航', 'Conversation turns navigation')}
        data-testid="turn-nav-rail"
        onMouseEnter={handleRailMouseEnter}
        onMouseLeave={scheduleHoverDismiss}
        className={`pointer-events-auto absolute left-2.5 top-1/2 z-[15] flex -translate-y-1/2 select-none flex-col items-start py-1.5 transition-opacity duration-200 ${
          isRailHighlighted ? 'opacity-100' : 'opacity-60 hover:opacity-100'
        }`}
      >
        {isScrollable && (
          <>
            <button
              type="button"
              data-testid="turn-nav-anchor-first"
              aria-label={L(
                `跳到最早一轮 #1：${firstItem.userTitle}`,
                `Jump to first turn #1: ${firstItem.userTitle}`
              )}
              onMouseEnter={event =>
                openHoverForButton(event.currentTarget, firstItem.turnId, 'first')
              }
              onFocus={event =>
                openHoverForButton(event.currentTarget, firstItem.turnId, 'first')
              }
              onBlur={scheduleHoverDismiss}
              onClick={() => {
                jumpToTurn(firstItem.turnId);
                centerTrackOnIndex(0, 'smooth');
              }}
              className={`mb-0.5 flex h-5 items-center rounded-md px-1.5 text-[10px] font-medium tabular-nums transition-colors hover:bg-zinc-100 hover:text-zinc-900 ${
                effectiveActiveTurnId === firstItem.turnId
                  ? 'font-semibold text-zinc-800'
                  : 'text-zinc-400'
              }`}
            >
              #1
            </button>

            <button
              type="button"
              data-testid="turn-nav-scroll-up"
              data-scrolling={autoScrollDir === 'up' ? 'true' : 'false'}
              disabled={!trackEdges.canScrollUp}
              aria-label={L('悬停向上滚动轮次列表', 'Hover to scroll turns upward')}
              onMouseEnter={() => {
                if (trackEdges.canScrollUp) startAutoScroll('up');
              }}
              onMouseLeave={stopAutoScroll}
              onClick={() => nudgeTrack('up')}
              className={`mb-0.5 flex h-3.5 w-7 items-center justify-center rounded transition-colors ${
                trackEdges.canScrollUp
                  ? autoScrollDir === 'up'
                    ? 'bg-zinc-200/80 text-zinc-900'
                    : 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700'
                  : 'cursor-default text-zinc-300 opacity-35'
              }`}
            >
              <ChevronUp size={12} strokeWidth={2.2} />
            </button>
          </>
        )}

        <div
          ref={trackRef}
          data-testid="turn-nav-track"
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setFocusedTurnId(undefined);
            }
          }}
          onScroll={() => {
            syncTrackEdges();
            // 轨道滚动时收起旧刻度预览卡片，避免卡片与滚动后的刻度错位
            if (hoverState?.anchorKind === 'tick') {
              setHoverState(null);
            }
          }}
          style={isScrollable ? { height: `${trackHeightPx}px` } : undefined}
          className={`flex flex-col ${
            isScrollable ? 'ui-scrollbar-none overflow-y-auto overscroll-contain' : ''
          }`}
        >
          {items.map((item, itemIndex) => {
            const isActive = item.turnId === effectiveActiveTurnId;
            const isOngoing = item.status === 'ongoing';
            const tickVisual = resolveTickVisual({
              isActive,
              isOngoing,
              itemIndex,
              hoveredItemIndex: hoveredTickIndex
            });

            return (
              <button
                key={item.turnId}
                ref={el => {
                  if (el) tickButtonRefs.current.set(item.turnId, el);
                  else tickButtonRefs.current.delete(item.turnId);
                }}
                type="button"
                tabIndex={itemIndex === rovingTickIndex ? 0 : -1}
                data-testid={`turn-nav-tick-${item.index}`}
                data-turn-id={item.turnId}
                data-active={isActive ? 'true' : 'false'}
                aria-current={isActive ? 'location' : undefined}
                aria-label={`#${item.index}: ${item.userTitle}`}
                onMouseEnter={event =>
                  openHoverForButton(event.currentTarget, item.turnId, 'tick')
                }
                onFocus={event => {
                  setFocusedTurnId(item.turnId);
                  openHoverForButton(event.currentTarget, item.turnId, 'tick');
                }}
                onKeyDown={event => handleTickKeyDown(event, itemIndex)}
                onBlur={scheduleHoverDismiss}
                onClick={() => jumpToTurn(item.turnId)}
                className="group/tick flex h-[11px] w-7 shrink-0 items-center pl-1.5 focus-visible:rounded focus-visible:ring-2 focus-visible:ring-zinc-400/50"
              >
                <span
                  aria-hidden="true"
                  style={{ width: `${tickVisual.widthPx}px` }}
                  className={`block rounded-full transition-[width,background-color,height] duration-150 ease-out ${tickVisual.heightClass} ${tickVisual.colorClass}`}
                />
              </button>
            );
          })}
        </div>

        {isScrollable && (
          <>
            <button
              type="button"
              data-testid="turn-nav-scroll-down"
              data-scrolling={autoScrollDir === 'down' ? 'true' : 'false'}
              disabled={!trackEdges.canScrollDown}
              aria-label={L('悬停向下滚动轮次列表', 'Hover to scroll turns downward')}
              onMouseEnter={() => {
                if (trackEdges.canScrollDown) startAutoScroll('down');
              }}
              onMouseLeave={stopAutoScroll}
              onClick={() => nudgeTrack('down')}
              className={`mt-0.5 flex h-3.5 w-7 items-center justify-center rounded transition-colors ${
                trackEdges.canScrollDown
                  ? autoScrollDir === 'down'
                    ? 'bg-zinc-200/80 text-zinc-900'
                    : 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700'
                  : 'cursor-default text-zinc-300 opacity-35'
              }`}
            >
              <ChevronDown size={12} strokeWidth={2.2} />
            </button>

            <button
              type="button"
              data-testid="turn-nav-anchor-last"
              aria-label={L(
                `跳到最新一轮 #${lastItem.index}：${lastItem.userTitle}`,
                `Jump to latest turn #${lastItem.index}: ${lastItem.userTitle}`
              )}
              onMouseEnter={event =>
                openHoverForButton(event.currentTarget, lastItem.turnId, 'last')
              }
              onFocus={event =>
                openHoverForButton(event.currentTarget, lastItem.turnId, 'last')
              }
              onBlur={scheduleHoverDismiss}
              onClick={() => {
                jumpToTurn(lastItem.turnId);
                centerTrackOnIndex(items.length - 1, 'smooth');
              }}
              className={`mt-0.5 flex h-5 items-center rounded-md px-1.5 text-[10px] font-medium tabular-nums transition-colors hover:bg-zinc-100 hover:text-zinc-900 ${
                effectiveActiveTurnId === lastItem.turnId
                  ? 'font-semibold text-zinc-800'
                  : 'text-zinc-400'
              }`}
            >
              #{lastItem.index}
            </button>
          </>
        )}
      </nav>

      {hoverState && hoveredItem && (
        <div
          ref={popoverRef}
          role="region"
          aria-label={L(
            `轮次 #${hoveredItem.index} 预览`,
            `Turn #${hoveredItem.index} preview`
          )}
          data-testid="turn-nav-popover"
          style={{ top: `${clampedPopoverTop}px` }}
          onMouseEnter={handleRailMouseEnter}
          onMouseDown={cancelHoverDismiss}
          onMouseLeave={scheduleHoverDismiss}
          onFocusCapture={handleRailMouseEnter}
          onBlurCapture={scheduleHoverDismiss}
          onClick={() => {
            jumpToTurn(hoveredItem.turnId);
            if (hoverState.anchorKind === 'first') {
              centerTrackOnIndex(0, 'smooth');
            } else if (hoverState.anchorKind === 'last') {
              centerTrackOnIndex(items.length - 1, 'smooth');
            }
          }}
          className="pointer-events-auto absolute left-11 z-20 w-[264px] cursor-pointer rounded-xl border border-zinc-200/90 bg-[rgb(var(--elevated))]/95 p-3 shadow-[0_14px_34px_-8px_rgba(0,0,0,.16),0_2px_8px_rgba(0,0,0,.06)] backdrop-blur-md transition-[top] duration-100 ease-out"
        >
          {/* 零死区透明桥接带：无缝跨过 rail(left:10+w:28=38px) 与浮层(left:44px) 之间的 6px 间隙 */}
          <span aria-hidden="true" data-turn-nav-bridge="" className="absolute -left-3 inset-y-0 w-3 bg-transparent"/>
          <div className="flex items-center justify-between gap-2 text-[11px] leading-4">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                data-testid="turn-nav-popover-index"
                className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 font-semibold tabular-nums text-zinc-700"
              >
                #{hoveredItem.index}
              </span>
              {hoveredItem.sourceBadge && (
                <span
                  data-testid="turn-nav-popover-source"
                  className="ui-kitten-a-badge inline-flex min-w-0 max-w-[116px] items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium"
                >
                  <PawPrint size={10} className="shrink-0" />
                  <span className="truncate">{hoveredItem.sourceBadge}</span>
                </span>
              )}
              {hoverState.anchorKind === 'first' && (
                <span className="truncate text-zinc-400">
                  {L('最早一轮', 'First turn')}
                </span>
              )}
              {hoverState.anchorKind === 'last' && (
                <span className="truncate text-zinc-400">
                  {L('最新一轮', 'Latest turn')}
                </span>
              )}
              {hoveredItem.status === 'ongoing' && (
                <span className="inline-flex shrink-0 items-center gap-1 text-emerald-600">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  <span>{L('进行中', 'Running')}</span>
                </span>
              )}
            </div>
            {hoveredItem.timestamp && (
              <time
                dateTime={hoveredItem.timestamp}
                className="shrink-0 tabular-nums text-zinc-400"
              >
                {formatUserMessageTime(hoveredItem.timestamp, undefined, locale)}
              </time>
            )}
          </div>

          <div
            data-testid="turn-nav-popover-title"
            className="mt-1.5 truncate text-[13px] font-semibold leading-5 text-zinc-900"
          >
            {hoveredItem.userTitle}
          </div>

          <div
            data-testid="turn-nav-popover-reply"
            className={`mt-1 line-clamp-2 text-[12px] leading-[1.45] ${
              hoveredItem.assistantPreview ? 'text-zinc-500' : 'italic text-zinc-400'
            }`}
          >
            {hoveredItem.assistantPreview || renderAssistantFallback(hoveredItem.status)}
          </div>

          {hoveredItem.editedFiles && (
            <div
              data-testid="turn-nav-popover-files"
              className="mt-2 flex items-center gap-1.5 rounded-lg bg-zinc-100/80 px-2 py-1 text-[11px] leading-4 text-zinc-600"
            >
              <FilePenLine size={12} className="shrink-0 text-zinc-400" />
              <span
                data-testid="turn-nav-popover-first-file"
                className="min-w-0 flex-1 truncate font-mono text-zinc-700"
              >
                {hoveredItem.editedFiles.firstFile}
              </span>
              {hoveredItem.editedFiles.extraCount > 0 && (
                <span
                  data-testid="turn-nav-popover-extra-files"
                  className="shrink-0 rounded bg-zinc-200/80 px-1 py-px text-[10.5px] font-medium tabular-nums text-zinc-600"
                >
                  +{hoveredItem.editedFiles.extraCount}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
});
