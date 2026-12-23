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
  type MouseEvent as ReactMouseEvent,
  type RefObject
} from 'react';
import type { OutputPluginRegistry, SessionTurnPreview, SessionTurnsIndex } from '@agent-dock/agent-dock-shared';
import { MAX_TURN_PREVIEW_BATCH } from '@agent-dock/agent-dock-shared';
import { useBi, useLocale } from './i18n';
import { HOVER_CLOSE_GRACE_MS } from './hover-bridge';
import { formatUserMessageTime } from './send-time';
import type { TimelineTurn } from './timeline';
import {
  buildCompressedTurnNavTicks,
  buildFullTurnNavItems,
  buildTurnNavItems,
  clampPopoverTop,
  computeCenteredTrackScrollTop,
  MAX_VISIBLE_TICKS,
  MIN_CONTAINER_WIDTH_FOR_NAV,
  MIN_TURNS_FOR_NAV,
  POPOVER_BUCKET_ROW_HEIGHT_PX,
  resolveActiveTurnIdFromOffsets,
  resolveActiveTurnIdFromViewport,
  resolveMaxVisibleTicksForHeight,
  resolveTurnIndexFromTrackPointer,
  resolveTurnJumpScrollPlan,
  resolveVisibleBucketTurnIds,
  sliceBucketTurnsWindow,
  TICK_ROW_HEIGHT_PX,
  type TurnContentOffset,
  type TurnNavItem,
  type TurnNavTickBucket,
  type TurnViewportRect
} from './turn-nav-model';

type HoverState = {
  /** 仅存 turnId，展示时从实时 items 派生，避免流式输出或语言切换时浮层内容陈旧。 */
  turnId: string;
  /** 压缩刻度模式下记录所属桶 ID，用于在浮层展示精确区间与桶内各轮直选。 */
  bucketId?: string;
  anchorKind: 'tick' | 'first' | 'last';
  /** 触发按钮中心点相对于 wrapper 顶部的 Y 坐标（px）。 */
  anchorCenterY: number;
};

export interface TurnNavJumpTarget {
  turnId: string;
  startSequence?: number;
  inLoadedWindow: boolean;
}

/** `'handled'` 表示父级已切入独立跳窗并接管居中滚动与高亮，导航条无需再次滚到顶部（消除双重滚动打架）。 */
export type TurnNavJumpOutcome = boolean | 'handled';

export interface TurnNavRailProps {
  sessionId: string;
  turns: readonly TimelineTurn[];
  /** 可选服务端全量轻量轮次索引；传入后刻度条一次展示全量轮次，缺省时自动降级回 v1（仅展示已加载轮次）。 */
  turnsIndex?: SessionTurnsIndex | null;
  /** 是否正处于独立历史跳窗（detached window）中。 */
  detachedActive?: boolean;
  /** 独立跳窗当前定位的目标轮次 ID。 */
  detachedAnchorTurnId?: string;
  containerRef: RefObject<HTMLDivElement | null>;
  wrapperRef: RefObject<HTMLDivElement | null>;
  sessionBusy: boolean;
  /** 时间线当前是否处于自动贴底跟随态（首次进入会话时为 true，避免首帧尚未完成贴底时被误测为 #1）。 */
  isFollowing?: boolean;
  outputPluginRegistry?: OutputPluginRegistry;
  /** 多选导出模式或骨架屏加载态下暂时隐藏导航条。 */
  hidden?: boolean;
  /** 目标轮次位于渐进渲染窗口之上尚未挂载时，触发按需展开后再滚动定位（v1 降级路径）。 */
  onEnsureTurnVisible?(turnId: string): boolean | Promise<boolean>;
  /** 点击任意轮次（含尚未加载进当前窗口的早期轮次）时的统一跳转回调。 */
  onJumpToTurn?(target: TurnNavJumpTarget): TurnNavJumpOutcome | Promise<TurnNavJumpOutcome>;
  /** 直接命中已挂载 DOM 选轮时通知父级取消可能仍在途的远程跳窗请求（MF-4）。 */
  onCancelPendingJump?(): void;
  /** hover 尚未加载的刻度时按需批量拉取目标及相邻预览摘要。 */
  onLoadTurnPreviews?(turnIds: string[]): Promise<SessionTurnPreview[]>;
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

/**
 * 计算每条横杠在默认态、首尾锚点态、活跃态与悬停波浪态下的视觉宽度（px）和样式类。
 * 全部严格使用 AgentDock 主题 CSS 变量映射的 Tailwind token（zinc-* / accent），
 * 零硬编码色值，自动适配浅色、深色及所有自定义主题。
 */
export function resolveTickVisual(input: {
  isActive: boolean;
  isOngoing: boolean;
  isEndpoint?: boolean;
  itemIndex: number;
  hoveredItemIndex: number | null;
}): { widthPx: number; heightClass: string; colorClass: string } {
  const { isActive, isOngoing, isEndpoint = false, itemIndex, hoveredItemIndex } = input;
  const distance =
    hoveredItemIndex === null ? Infinity : Math.abs(itemIndex - hoveredItemIndex);

  if (distance === 0) {
    return {
      widthPx: 18,
      heightClass: 'h-[2.5px]',
      colorClass: 'bg-accent'
    };
  }
  if (distance === 1) {
    return {
      widthPx: isActive ? 16 : 13,
      heightClass: isActive ? 'h-[2.5px]' : 'h-[2px]',
      colorClass: isActive ? 'bg-accent/85' : isEndpoint ? 'bg-accent/65' : 'bg-accent/55'
    };
  }
  if (distance === 2) {
    return {
      widthPx: isActive ? 15 : isEndpoint ? 11 : 10,
      heightClass: isActive ? 'h-[2.5px]' : 'h-[2px]',
      colorClass: isActive ? 'bg-accent/85' : isEndpoint ? 'bg-zinc-500' : 'bg-zinc-400'
    };
  }
  if (isActive) {
    return {
      widthPx: 15,
      heightClass: 'h-[2.5px]',
      colorClass: isOngoing ? 'bg-accent animate-pulse' : 'bg-accent'
    };
  }
  if (isOngoing) {
    return {
      widthPx: isEndpoint ? 11 : 10,
      heightClass: 'h-[2px]',
      colorClass: 'bg-accent/70 animate-pulse'
    };
  }
  if (isEndpoint) {
    return {
      widthPx: 11,
      heightClass: 'h-[2px]',
      colorClass: 'bg-zinc-500/80'
    };
  }
  return {
    widthPx: 8,
    heightClass: 'h-[2px]',
    colorClass: 'bg-zinc-300'
  };
}

export const TurnNavRail = memo(function TurnNavRail({
  sessionId,
  turns,
  turnsIndex,
  detachedActive = false,
  detachedAnchorTurnId,
  containerRef,
  wrapperRef,
  sessionBusy,
  isFollowing = false,
  outputPluginRegistry,
  hidden = false,
  onEnsureTurnVisible,
  onJumpToTurn,
  onCancelPendingJump,
  onLoadTurnPreviews,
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
  const [previewCacheVersion, setPreviewCacheVersion] = useState(0);
  const previewCacheRef = useRef<Map<string, SessionTurnPreview>>(new Map());
  /** 仅记录已进入终态（completed/failed/interrupted）的预览，绝不永久固化 ongoing/waiting 轮次（SF-7）。 */
  const previewSettledRef = useRef<Set<string>>(new Set());
  /** 记录非终态或空结果预览的最近拉取时间戳，短冷却期内避免连续 hover 重复请求，过期后允许刷新。 */
  const previewNonTerminalFetchedAtRef = useRef<Map<string, number>>(new Map());
  const previewInFlightRef = useRef<Set<string>>(new Set());
  const previewThrottleTimerRef = useRef<number | null>(null);
  const previewPendingSeedsRef = useRef<string[]>([]);
  const previewSessionRef = useRef(sessionId);
  previewSessionRef.current = sessionId;
  /** 标记鼠标按下刻度按钮到 click 之间的短暂窗口，阻止压缩模式下 onFocus 把滑轨精确选中的轮次覆写为桶代表轮（SF-3）。 */
  const pointerClickingTickRef = useRef(false);
  /** 导航条内部跳转代际计数器：拦截过期异步跳转回调的二次滚动（MF-4）。 */
  const localJumpGenRef = useRef(0);

  const trackRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const bucketListRef = useRef<HTMLDivElement>(null);
  const hoverSourceRef = useRef<'rail' | 'popover'>('rail');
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
  /** 缓存各轮次在滚动内容坐标系下的偏移（top/bottom），仅在布局/轮次变化时重建，滚动帧 O(log N) 零回流读取。 */
  const turnOffsetsRef = useRef<TurnContentOffset[]>([]);
  const turnOffsetsDirtyRef = useRef(true);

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
    turnOffsetsRef.current = [];
    turnOffsetsDirtyRef.current = true;
    previewCacheRef.current.clear();
    previewSettledRef.current.clear();
    previewNonTerminalFetchedAtRef.current.clear();
    previewInFlightRef.current.clear();
    pointerClickingTickRef.current = false;
    localJumpGenRef.current += 1;
    if (previewThrottleTimerRef.current !== null) {
      window.clearTimeout(previewThrottleTimerRef.current);
      previewThrottleTimerRef.current = null;
    }
    previewPendingSeedsRef.current = [];
    setPreviewCacheVersion(v => v + 1);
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
  const loadedTurnIds = useMemo(() => new Set(turns.map(turn => turn.turnId)), [turns]);
  const items = useMemo(() => {
    if (!canBuildItems) return [];
    if (turnsIndex && turnsIndex.turns.length > 0) {
      return buildFullTurnNavItems({
        turnsIndex,
        loadedTurns: turns,
        previewsByTurnId: previewCacheRef.current,
        loadingTurnIds: previewInFlightRef.current,
        sessionBusy,
        locale,
        registry: outputPluginRegistry
      });
    }
    return buildTurnNavItems(turns, {
      sessionBusy,
      locale,
      registry: outputPluginRegistry
    });
    // previewCacheVersion 驱动懒拉摘要到达后的重算
  }, [canBuildItems, turnsIndex, turns, sessionBusy, locale, outputPluginRegistry, previewCacheVersion]);

  const requestPreviewsForTurns = useCallback(
    (seedTurnIds: readonly string[]) => {
      if (!onLoadTurnPreviews || !turnsIndex || turnsIndex.turns.length === 0 || !seedTurnIds.length) return;
      const nowMs = Date.now();
      const NON_TERMINAL_COOLDOWN_MS = 3_000;
      const missing: string[] = [];
      const pushed = new Set<string>();
      const tryPush = (candidate: TurnNavItem | undefined) => {
        if (!candidate || missing.length >= MAX_TURN_PREVIEW_BATCH) return;
        const cached = previewCacheRef.current.get(candidate.turnId);
        const isTerminalCached = cached !== undefined
          && (cached.status === 'completed' || cached.status === 'failed' || cached.status === 'interrupted');
        const lastNonTerminalAt = previewNonTerminalFetchedAtRef.current.get(candidate.turnId);
        const withinCooldown = lastNonTerminalAt !== undefined && nowMs - lastNonTerminalAt < NON_TERMINAL_COOLDOWN_MS;
        if (
          (candidate.previewLoaded && !cached)
          || isTerminalCached
          || pushed.has(candidate.turnId)
          || previewSettledRef.current.has(candidate.turnId)
          || previewInFlightRef.current.has(candidate.turnId)
          || withinCooldown
        ) {
          return;
        }
        pushed.add(candidate.turnId);
        missing.push(candidate.turnId);
      };

      const itemIndexById = new Map<string, number>();
      for (let i = 0; i < items.length; i++) itemIndexById.set(items[i]!.turnId, i);

      // 优先拉取目标桶内全部未加载轮次，再用剩余预算预取相邻轮次。
      let primaryIdx = -1;
      for (const id of seedTurnIds) {
        const idx = itemIndexById.get(id);
        if (idx === undefined) continue;
        if (primaryIdx < 0) primaryIdx = idx;
        tryPush(items[idx]);
      }
      if (primaryIdx >= 0 && missing.length < MAX_TURN_PREVIEW_BATCH) {
        const NEIGHBORS = 4;
        const start = Math.max(0, primaryIdx - NEIGHBORS);
        const end = Math.min(items.length - 1, primaryIdx + NEIGHBORS);
        for (let i = start; i <= end; i++) {
          tryPush(items[i]);
        }
      }
      if (!missing.length) return;

      const reqSessionId = sessionId;
      for (const id of missing) previewInFlightRef.current.add(id);
      setPreviewCacheVersion(v => v + 1);
      void onLoadTurnPreviews(missing)
        .then(previews => {
          if (previewSessionRef.current !== reqSessionId) return;
          const settledAt = Date.now();
          const returnedById = new Map(previews.map(p => [p.turnId, p]));
          for (const id of missing) {
            previewInFlightRef.current.delete(id);
            const preview = returnedById.get(id);
            if (preview) {
              previewCacheRef.current.set(preview.turnId, preview);
              const isTerminal = preview.status === 'completed' || preview.status === 'failed' || preview.status === 'interrupted';
              if (isTerminal) {
                previewSettledRef.current.add(id);
                previewNonTerminalFetchedAtRef.current.delete(id);
              } else {
                previewSettledRef.current.delete(id);
                previewNonTerminalFetchedAtRef.current.set(id, settledAt);
              }
            } else {
              // 服务端未返回该轮预览时不永久固化，短冷却后可重试
              previewNonTerminalFetchedAtRef.current.set(id, settledAt);
            }
          }
          setPreviewCacheVersion(v => v + 1);
        })
        .catch(() => {
          if (previewSessionRef.current !== reqSessionId) return;
          for (const id of missing) previewInFlightRef.current.delete(id);
          setPreviewCacheVersion(v => v + 1);
        });
    },
    [items, onLoadTurnPreviews, sessionId, turnsIndex]
  );

  const isVisible = canBuildItems && items.length >= MIN_TURNS_FOR_NAV;

  const resolvedActiveIndex = useMemo(() => {
    if (items.length === 0) return 0;
    if (!activeTurnId) return items.length - 1;
    const idx = items.findIndex(item => item.turnId === activeTurnId);
    return idx >= 0 ? idx : items.length - 1;
  }, [items, activeTurnId]);

  const effectiveActiveTurnId = items[resolvedActiveIndex]?.turnId;

  // 全量索引保留在 `items` 中，右侧视觉刻度按总轮数与视口高度自适应稀疏采样（上限严格 <= 30 条），
  // 一屏容纳且无需内部滚动条，配合连续指针映射与浮窗邻域直选实现任意轮精准直跳。
  const compressedPlan = useMemo(
    () => buildCompressedTurnNavTicks(items, effectiveActiveTurnId, { containerHeight: wrapperSize.height || undefined }),
    [items, effectiveActiveTurnId, wrapperSize.height]
  );
  const buckets = compressedPlan.buckets;
  const resolvedActiveBucketIndex = compressedPlan.activeBucketIndex;

  const maxVisible = resolveMaxVisibleTicksForHeight(wrapperSize.height, MAX_VISIBLE_TICKS);
  const isScrollable = !compressedPlan.compressed && buckets.length > maxVisible;
  const showEndpointAnchors = isScrollable || compressedPlan.compressed;
  const trackHeightPx = maxVisible * TICK_ROW_HEIGHT_PX;

  const scheduleThrottledPreviews = useCallback(
    (seedTurnIds: readonly string[], immediate = false) => {
      if (immediate) {
        if (previewThrottleTimerRef.current !== null) {
          window.clearTimeout(previewThrottleTimerRef.current);
          previewThrottleTimerRef.current = null;
        }
        previewPendingSeedsRef.current = [];
        requestPreviewsForTurns(seedTurnIds);
        return;
      }
      previewPendingSeedsRef.current = [...seedTurnIds];
      if (previewThrottleTimerRef.current !== null) return;
      previewThrottleTimerRef.current = window.setTimeout(() => {
        previewThrottleTimerRef.current = null;
        const nextSeeds = previewPendingSeedsRef.current;
        previewPendingSeedsRef.current = [];
        if (nextSeeds.length) requestPreviewsForTurns(nextSeeds);
      }, 75);
    },
    [requestPreviewsForTurns]
  );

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
        totalCount: buckets.length,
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
    [isScrollable, buckets.length, trackHeightPx, syncTrackEdges]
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
      activeIndex: resolvedActiveBucketIndex,
      totalCount: buckets.length,
      viewportHeightPx: track.clientHeight || trackHeightPx,
      tickHeightPx: TICK_ROW_HEIGHT_PX
    });
    track.scrollTop = targetTop;
    hasCenteredTrackRef.current = true;
    syncTrackEdges();
  }, [isVisible, isScrollable, resolvedActiveBucketIndex, buckets.length, trackHeightPx, syncTrackEdges]);

  // 鼠标移开导航区域、或非悬停态下活跃轮次/高度变化时，将当前活跃轮次平滑居中到轨道正中
  useEffect(() => {
    if (!isVisible || !isScrollable || !hasCenteredTrackRef.current) return;
    if (isPointerInside) {
      syncTrackEdges();
      return;
    }
    centerTrackOnIndex(resolvedActiveBucketIndex, 'smooth');
  }, [
    isVisible,
    isScrollable,
    isPointerInside,
    resolvedActiveBucketIndex,
    trackHeightPx,
    buckets.length,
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

  const rebuildTurnOffsets = useCallback(() => {
    const container = containerRef.current;
    if (!container || navTurnIds.size === 0) {
      turnOffsetsRef.current = [];
      turnOffsetsDirtyRef.current = false;
      return;
    }
    const containerRect = container.getBoundingClientRect();
    const scrollTop = container.scrollTop;
    const turnNodes = container.querySelectorAll<HTMLElement>('[data-timeline-turn]');
    const next: TurnContentOffset[] = [];
    for (const node of turnNodes) {
      const turnId = node.getAttribute('data-timeline-turn');
      if (!turnId || !navTurnIds.has(turnId)) continue;
      const r = node.getBoundingClientRect();
      next.push({
        turnId,
        top: r.top - containerRect.top + scrollTop,
        bottom: r.bottom - containerRect.top + scrollTop
      });
    }
    turnOffsetsRef.current = next;
    turnOffsetsDirtyRef.current = false;
  }, [containerRef, navTurnIds]);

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

    if (turnOffsetsDirtyRef.current || turnOffsetsRef.current.length === 0) {
      rebuildTurnOffsets();
    }

    const scrollBottomGap = Math.max(
      0,
      container.scrollHeight - container.scrollTop - container.clientHeight
    );
    const offsets = turnOffsetsRef.current;
    let resolved: string | undefined;
    if (offsets.length > 0) {
      resolved = resolveActiveTurnIdFromOffsets({
        offsets,
        scrollTop: container.scrollTop,
        containerHeight: container.clientHeight,
        scrollBottomGap
      });
    } else {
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
      resolved = resolveActiveTurnIdFromViewport({
        rects,
        containerHeight: container.clientHeight,
        scrollBottomGap
      });
    }
    if (resolved) {
      setActiveTurnId(prev => (prev === resolved ? prev : resolved));
    }
  }, [containerRef, navTurnIds, isFollowing, latestTurnId, rebuildTurnOffsets]);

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
        turnOffsetsDirtyRef.current = true;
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

  // 切换进入独立跳窗或锚点变化时，立即同步高亮刻度并居中轨道。
  useEffect(() => {
    if (!detachedActive || !detachedAnchorTurnId) return;
    turnOffsetsDirtyRef.current = true;
    setActiveTurnId(detachedAnchorTurnId);
    scheduleMeasure();
  }, [detachedActive, detachedAnchorTurnId, scheduleMeasure]);

  // 轮次列表长度、跟随状态或容器高度变化时刷新一次当前活跃轮次；
  // 当用户点击「回到最新消息」恢复跟随时，立即释放旧跳转锁防止高亮卡在历史轮次。
  useEffect(() => {
    const resumedFollowing = isFollowing && !prevIsFollowingRef.current;
    prevIsFollowingRef.current = isFollowing;
    if (resumedFollowing) {
      localJumpGenRef.current += 1;
      clearJumpCleanup();
      jumpLockRef.current = null;
      pinnedJumpRef.current = null;
    }
    if (!isVisible) return;
    turnOffsetsDirtyRef.current = true;
    scheduleMeasure();
  }, [isVisible, items.length, isFollowing, wrapperSize.height, wrapperSize.width, scheduleMeasure, clearJumpCleanup]);

  // 从实时 items / buckets 派生当前悬停条目与压缩桶，保证流式输出、懒拉预览到达或语言切换时浮层同步刷新
  const hoveredIndex = useMemo(
    () => (hoverState ? items.findIndex(item => item.turnId === hoverState.turnId) : -1),
    [items, hoverState]
  );
  const hoveredItem = hoveredIndex >= 0 ? items[hoveredIndex] : undefined;
  const hoveredBucketIndex = useMemo(() => {
    if (!hoverState || hoverState.anchorKind !== 'tick') return -1;
    if (hoverState.bucketId) {
      const byId = buckets.findIndex(bucket => bucket.id === hoverState.bucketId);
      if (byId >= 0) return byId;
    }
    return buckets.findIndex(bucket => bucket.turns.some(turn => turn.turnId === hoverState.turnId));
  }, [buckets, hoverState]);
  const hoveredBucket: TurnNavTickBucket | undefined = hoveredBucketIndex >= 0 ? buckets[hoveredBucketIndex] : undefined;
  const hoveredTickIndex = hoveredBucketIndex >= 0 ? hoveredBucketIndex : null;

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
      localJumpGenRef.current += 1;
      cancelHoverDismiss();
      clearScrollFadeTimer();
      clearResizeMeasureTimer();
      clearJumpCleanup();
      if (rafMeasureRef.current !== null) cancelAnimationFrame(rafMeasureRef.current);
      if (autoScrollRafRef.current !== null) cancelAnimationFrame(autoScrollRafRef.current);
      if (previewThrottleTimerRef.current !== null) window.clearTimeout(previewThrottleTimerRef.current);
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
  }, [hoveredItem, hoverState?.anchorKind, hoveredBucket?.id, popoverHeight]);

  // 仅当指针在左侧刻度轨道上移动切换轮次时，将目标行柔和对齐到浮窗可滚列表视野内，不干扰用户在浮窗内手动滚动。
  useEffect(() => {
    if (hoverSourceRef.current !== 'rail' || !hoveredBucket?.compressed || !hoveredItem) return;
    const listEl = bucketListRef.current;
    if (!listEl) return;
    const idx = hoveredBucket.turns.findIndex(turn => turn.turnId === hoveredItem.turnId);
    if (idx < 0) return;
    const itemTop = idx * POPOVER_BUCKET_ROW_HEIGHT_PX;
    const itemBottom = itemTop + POPOVER_BUCKET_ROW_HEIGHT_PX;
    const viewHeight = listEl.clientHeight || 184;
    if (itemTop < listEl.scrollTop) {
      listEl.scrollTop = Math.max(0, itemTop - 8);
    } else if (itemBottom > listEl.scrollTop + viewHeight) {
      listEl.scrollTop = Math.max(0, itemBottom - viewHeight + 8);
    }
  }, [hoveredBucket, hoveredItem]);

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
      anchorKind: HoverState['anchorKind'],
      bucket?: TurnNavTickBucket
    ) => {
      cancelHoverDismiss();
      const wrapper = wrapperRef.current ?? containerRef.current?.parentElement;
      if (!wrapper) return;
      const wrapperRect = wrapper.getBoundingClientRect();
      const btnRect = buttonEl.getBoundingClientRect();
      const anchorCenterY = btnRect.top - wrapperRect.top + btnRect.height / 2;
      hoverSourceRef.current = 'rail';
      setHoverState({
        turnId,
        ...(bucket ? { bucketId: bucket.id } : {}),
        anchorKind,
        anchorCenterY
      });
      const seedIds = bucket
        ? [turnId, ...sliceBucketTurnsWindow(bucket.turns, turnId).items.map(turn => turn.turnId)]
        : [turnId];
      scheduleThrottledPreviews(seedIds, true);
    },
    [cancelHoverDismiss, wrapperRef, containerRef, scheduleThrottledPreviews]
  );

  // 压缩模式下沿轨道连续滑轨：将指针纵坐标精确映射到全量轮次中的精确单轮，
  // 浮窗实时展示精确轮次与所属区间，点击时 100% 跳往浮窗展示的精确目标轮。
  const handleTrackMouseMove = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!compressedPlan.compressed || items.length === 0) return;
      const track = trackRef.current;
      const wrapper = wrapperRef.current ?? containerRef.current?.parentElement;
      if (!track || !wrapper) return;
      const trackRect = track.getBoundingClientRect();
      if (trackRect.height <= 0) return;
      cancelHoverDismiss();
      const exactIndex = resolveTurnIndexFromTrackPointer({
        clientY: event.clientY,
        trackTop: trackRect.top,
        trackHeight: trackRect.height,
        totalTurns: items.length
      });
      const exactItem = items[exactIndex];
      if (!exactItem) return;
      const bucket = buckets.find(
        candidate => exactItem.index >= candidate.startIndex && exactItem.index <= candidate.endIndex
      );
      const wrapperRect = wrapper.getBoundingClientRect();
      const anchorCenterY = event.clientY - wrapperRect.top;
      hoverSourceRef.current = 'rail';
      setHoverState(prev =>
        prev
        && prev.anchorKind === 'tick'
        && prev.turnId === exactItem.turnId
        && prev.bucketId === bucket?.id
        && Math.abs(prev.anchorCenterY - anchorCenterY) < 2
          ? prev
          : {
              turnId: exactItem.turnId,
              ...(bucket ? { bucketId: bucket.id } : {}),
              anchorKind: 'tick',
              anchorCenterY
            }
      );
      const neighborIds = bucket
        ? sliceBucketTurnsWindow(bucket.turns, exactItem.turnId).items.map(t => t.turnId)
        : [];
      scheduleThrottledPreviews(
        [exactItem.turnId, ...neighborIds],
        false
      );
    },
    [compressedPlan.compressed, items, buckets, wrapperRef, containerRef, cancelHoverDismiss, scheduleThrottledPreviews]
  );

  const jumpToTurn = useCallback(
    (turnId: string) => {
      const scrollToMounted = (targetEl: HTMLElement) => {
        const container = containerRef.current;
        if (!container) return;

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
      };

      const container = containerRef.current;
      if (!container) return;
      const myJumpGen = ++localJumpGenRef.current;
      const selector = `[data-timeline-turn="${escapeTurnSelectorValue(turnId)}"]`;
      const existingEl = container.querySelector<HTMLElement>(selector);
      if (existingEl) {
        // 先取消父级可能仍在途的远程跳窗请求，防止旧远程请求返回后覆写当前 DOM 选轮（MF-4）。
        onCancelPendingJump?.();
        scrollToMounted(existingEl);
        return;
      }
      const itemMeta = items.find(item => item.turnId === turnId);
      const inLoadedWindow = loadedTurnIds.has(turnId);
      if (onJumpToTurn) {
        onPauseFollowing({ lockUntilUserScroll: true });
        setActiveTurnId(turnId);
        void Promise.resolve(
          onJumpToTurn({
            turnId,
            ...(itemMeta?.startSequence !== undefined ? { startSequence: itemMeta.startSequence } : {}),
            inLoadedWindow
          })
        ).then(outcome => {
          if (myJumpGen !== localJumpGenRef.current || !outcome) return;
          // 远程独立跳窗已由父级 SessionPane 的 useLayoutEffect 接管居中滚动与柔光提示，
          // 此处绝不再执行第二次 scrollToMounted 拽顶，彻底消除双重滚动打架（SF-1）。
          if (outcome === 'handled') {
            turnOffsetsDirtyRef.current = true;
            return;
          }
          requestAnimationFrame(() => {
            if (myJumpGen !== localJumpGenRef.current) return;
            requestAnimationFrame(() => {
              if (myJumpGen !== localJumpGenRef.current) return;
              const liveContainer = containerRef.current;
              if (!liveContainer) return;
              turnOffsetsDirtyRef.current = true;
              const revealed = liveContainer.querySelector<HTMLElement>(selector);
              if (revealed) scrollToMounted(revealed);
            });
          });
        });
        return;
      }
      if (!onEnsureTurnVisible) return;
      onPauseFollowing({ lockUntilUserScroll: true });
      setActiveTurnId(turnId);
      void Promise.resolve(onEnsureTurnVisible(turnId)).then(ok => {
        if (myJumpGen !== localJumpGenRef.current || !ok) return;
        requestAnimationFrame(() => {
          if (myJumpGen !== localJumpGenRef.current) return;
          requestAnimationFrame(() => {
            if (myJumpGen !== localJumpGenRef.current) return;
            const liveContainer = containerRef.current;
            if (!liveContainer) return;
            turnOffsetsDirtyRef.current = true;
            const revealed = liveContainer.querySelector<HTMLElement>(selector);
            if (revealed) scrollToMounted(revealed);
          });
        });
      });
    },
    [containerRef, clearJumpCleanup, onCancelPendingJump, onPauseFollowing, onJumpToTurn, onEnsureTurnVisible, scheduleMeasure, items, loadedTurnIds]
  );

  const rovingTickIndex = useMemo(() => {
    if (buckets.length === 0) return 0;
    if (focusedTurnId) {
      const idx = buckets.findIndex(bucket => bucket.id === focusedTurnId || bucket.representative.turnId === focusedTurnId);
      if (idx >= 0) return idx;
    }
    return resolvedActiveBucketIndex;
  }, [buckets, focusedTurnId, resolvedActiveBucketIndex]);

  const handleTickKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, bucketIndex: number) => {
      const nextIndex = resolveRovingTickNextIndex(event.key, bucketIndex, buckets.length);
      if (nextIndex === null || nextIndex === bucketIndex) return;
      event.preventDefault();
      const nextBucket = buckets[nextIndex];
      if (!nextBucket) return;
      setFocusedTurnId(nextBucket.id);
      const nextButton = tickButtonRefs.current.get(nextBucket.id);
      if (nextButton) {
        nextButton.scrollIntoView?.({ block: 'nearest' });
        nextButton.focus();
      }
    },
    [buckets]
  );

  if (!isVisible) return null;

  const firstItem = items[0]!;
  const lastItem = items[items.length - 1]!;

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
        data-total-turns={items.length}
        data-bucket-count={buckets.length}
        data-compression-step={compressedPlan.step}
        onMouseEnter={handleRailMouseEnter}
        onMouseLeave={scheduleHoverDismiss}
        className={`pointer-events-auto absolute left-2.5 top-1/2 z-[15] flex -translate-y-1/2 select-none flex-col items-start py-1.5 transition-opacity duration-200 ${
          isRailHighlighted ? 'opacity-100' : 'opacity-60 hover:opacity-100'
        }`}
      >
        {showEndpointAnchors && (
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
            className={`mb-0.5 flex h-5 items-center rounded-md px-1.5 text-[10px] font-medium tabular-nums transition-colors hover:bg-accent-soft hover:text-accent ${
              effectiveActiveTurnId === firstItem.turnId || hoverState?.anchorKind === 'first'
                ? 'bg-accent-soft font-semibold text-accent'
                : 'text-zinc-500'
            }`}
          >
            #1
          </button>
        )}

        {isScrollable && (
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
                  ? 'bg-accent-soft text-accent'
                  : 'text-zinc-400 hover:bg-accent-soft/70 hover:text-accent'
                : 'cursor-default text-zinc-300 opacity-35'
            }`}
          >
            <ChevronUp size={12} strokeWidth={2.2} />
          </button>
        )}

        <div
          ref={trackRef}
          data-testid="turn-nav-track"
          onMouseMove={handleTrackMouseMove}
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
          {buckets.map((bucket, bucketIndex) => {
            const rep = bucket.representative;
            const isActive = bucket.containsActive;
            const isOngoing = bucket.hasOngoing;
            const isEndpoint = bucket.containsFirst || bucket.containsLast;
            const tickVisual = resolveTickVisual({
              isActive,
              isOngoing,
              isEndpoint,
              itemIndex: bucketIndex,
              hoveredItemIndex: hoveredTickIndex
            });
            const tickAriaLabel = bucket.compressed
              ? L(
                  `第 #${bucket.startIndex}–#${bucket.endIndex} 轮（共 ${bucket.count} 轮，点击跳到 #${rep.index}）：${rep.userTitle}`,
                  `Turns #${bucket.startIndex}–#${bucket.endIndex} (${bucket.count} turns, click to jump to #${rep.index}): ${rep.userTitle}`
                )
              : `#${rep.index}: ${rep.userTitle}`;

            return (
              <button
                key={bucket.id}
                ref={el => {
                  if (el) tickButtonRefs.current.set(bucket.id, el);
                  else tickButtonRefs.current.delete(bucket.id);
                }}
                type="button"
                tabIndex={bucketIndex === rovingTickIndex ? 0 : -1}
                data-testid={`turn-nav-tick-${rep.index}`}
                data-turn-id={rep.turnId}
                data-bucket-range={bucket.compressed ? `${bucket.startIndex}-${bucket.endIndex}` : undefined}
                data-active={isActive ? 'true' : 'false'}
                data-endpoint={isEndpoint ? 'true' : 'false'}
                aria-current={isActive ? 'location' : undefined}
                aria-label={tickAriaLabel}
                onMouseEnter={event => {
                  if (!compressedPlan.compressed) {
                    openHoverForButton(event.currentTarget, rep.turnId, 'tick', bucket);
                  }
                }}
                onMouseDown={() => {
                  if (!compressedPlan.compressed) return;
                  pointerClickingTickRef.current = true;
                  const reset = () => {
                    pointerClickingTickRef.current = false;
                  };
                  window.addEventListener('mouseup', reset, { once: true });
                }}
                onFocus={event => {
                  setFocusedTurnId(bucket.id);
                  // 压缩刻度下鼠标按下导致的 focus 绝不能把滑轨精确选中的轮次覆写回桶代表轮（SF-3）。
                  if (compressedPlan.compressed && pointerClickingTickRef.current) {
                    return;
                  }
                  openHoverForButton(event.currentTarget, rep.turnId, 'tick', bucket);
                }}
                onKeyDown={event => handleTickKeyDown(event, bucketIndex)}
                onBlur={scheduleHoverDismiss}
                onClick={() => {
                  pointerClickingTickRef.current = false;
                  // 100% 所见即所得：压缩模式下浮窗展示的是哪一轮，点击就精准跳往哪一轮。
                  const targetTurnId =
                    compressedPlan.compressed && hoverState?.anchorKind === 'tick' && hoveredItem
                      ? hoveredItem.turnId
                      : rep.turnId;
                  jumpToTurn(targetTurnId);
                }}
                className="group/tick flex h-[11px] w-7 shrink-0 items-center pl-1.5 focus-visible:rounded focus-visible:ring-2 focus-visible:ring-accent/35"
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
                  ? 'bg-accent-soft text-accent'
                  : 'text-zinc-400 hover:bg-accent-soft/70 hover:text-accent'
                : 'cursor-default text-zinc-300 opacity-35'
            }`}
          >
            <ChevronDown size={12} strokeWidth={2.2} />
          </button>
        )}

        {showEndpointAnchors && (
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
              centerTrackOnIndex(buckets.length - 1, 'smooth');
            }}
            className={`mt-0.5 flex h-5 items-center rounded-md px-1.5 text-[10px] font-medium tabular-nums transition-colors hover:bg-accent-soft hover:text-accent ${
              effectiveActiveTurnId === lastItem.turnId || hoverState?.anchorKind === 'last'
                ? 'bg-accent-soft font-semibold text-accent'
                : 'text-zinc-500'
            }`}
          >
            #{lastItem.index}
          </button>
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
              centerTrackOnIndex(buckets.length - 1, 'smooth');
            }
          }}
          className="pointer-events-auto absolute left-11 z-20 w-[264px] cursor-pointer rounded-xl border border-zinc-200/90 bg-elevated/95 p-3 shadow-[0_14px_34px_-8px_rgba(0,0,0,.16),0_2px_8px_rgba(0,0,0,.06)] backdrop-blur-md transition-[top] duration-100 ease-out dark:border-zinc-300/70 dark:shadow-[0_16px_40px_-8px_rgba(0,0,0,.55),0_2px_10px_rgba(0,0,0,.32)]"
        >
          {/* 零死区透明桥接带：无缝跨过 rail(left:10+w:28=38px) 与浮层(left:44px) 之间的 6px 间隙 */}
          <span aria-hidden="true" data-turn-nav-bridge="" className="absolute -left-3 inset-y-0 w-3 bg-transparent"/>
          <div className="flex items-center justify-between gap-2 text-[11px] leading-4">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                data-testid="turn-nav-popover-index"
                className={`shrink-0 rounded px-1.5 py-0.5 font-semibold tabular-nums ${
                  hoveredItem.turnId === effectiveActiveTurnId
                    ? 'bg-accent text-accent-fg'
                    : 'bg-accent-soft text-accent'
                }`}
              >
                #{hoveredItem.index}
              </span>
              {hoveredBucket?.compressed && (
                <span
                  data-testid="turn-nav-popover-range"
                  className="shrink-0 rounded bg-zinc-100/80 px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-zinc-500"
                >
                  #{hoveredBucket.startIndex}–#{hoveredBucket.endIndex}
                </span>
              )}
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
                <span className="truncate text-zinc-500">
                  {L('最早一轮', 'First turn')}
                </span>
              )}
              {hoverState.anchorKind === 'last' && (
                <span className="truncate text-zinc-500">
                  {L('最新一轮', 'Latest turn')}
                </span>
              )}
              {hoveredItem.status === 'ongoing' && (
                <span className="inline-flex shrink-0 items-center gap-1 font-medium text-accent">
                  <span className="h-1.5 w-1.5 rounded-full bg-accent ui-live-dot" />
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
            {hoveredItem.previewLoading
              || (hoveredItem.previewLoaded === false
                && Boolean(onLoadTurnPreviews)
                && !previewSettledRef.current.has(hoveredItem.turnId)
                && !previewNonTerminalFetchedAtRef.current.has(hoveredItem.turnId))
              ? L('正在加载预览…', 'Loading preview…')
              : hoveredItem.assistantPreview || renderAssistantFallback(hoveredItem.status)}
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

          {hoveredBucket?.compressed && (
            <div
              ref={bucketListRef}
              data-testid="turn-nav-popover-bucket-list"
              data-scrollable={hoveredBucket.turns.length > 7 ? 'true' : 'false'}
              className="mt-2.5 max-h-[184px] space-y-0.5 overflow-y-auto overscroll-contain border-t border-zinc-200/80 pt-2 pr-0.5"
              onClick={event => event.stopPropagation()}
              onScroll={event => {
                const el = event.currentTarget;
                const visibleIds = resolveVisibleBucketTurnIds({
                  turns: hoveredBucket.turns,
                  scrollTop: el.scrollTop,
                  viewportHeight: el.clientHeight || 184,
                  maxBatch: MAX_TURN_PREVIEW_BATCH
                });
                if (visibleIds.length) {
                  scheduleThrottledPreviews(visibleIds, false);
                }
              }}
            >
              {hoveredBucket.turns.map(bucketTurn => {
                const isSelectedInPopover = bucketTurn.turnId === hoveredItem.turnId;
                const isActiveTurn = bucketTurn.turnId === effectiveActiveTurnId;
                return (
                  <button
                    key={bucketTurn.turnId}
                    type="button"
                    data-testid={`turn-nav-bucket-item-${bucketTurn.index}`}
                    onMouseEnter={() => {
                      hoverSourceRef.current = 'popover';
                      setHoverState(prev => (prev ? { ...prev, turnId: bucketTurn.turnId } : prev));
                      const neighborIds = sliceBucketTurnsWindow(hoveredBucket.turns, bucketTurn.turnId).items.map(t => t.turnId);
                      scheduleThrottledPreviews([bucketTurn.turnId, ...neighborIds], false);
                    }}
                    onFocus={() => {
                      hoverSourceRef.current = 'popover';
                      setHoverState(prev => (prev ? { ...prev, turnId: bucketTurn.turnId } : prev));
                      const neighborIds = sliceBucketTurnsWindow(hoveredBucket.turns, bucketTurn.turnId).items.map(t => t.turnId);
                      scheduleThrottledPreviews([bucketTurn.turnId, ...neighborIds], false);
                    }}
                    onClick={() => jumpToTurn(bucketTurn.turnId)}
                    className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11.5px] leading-4 transition-colors ${
                      isSelectedInPopover
                        ? 'bg-accent-soft font-medium text-zinc-900'
                        : 'text-zinc-600 hover:bg-zinc-100/70 hover:text-zinc-900'
                    }`}
                  >
                    <span className={`w-7 shrink-0 tabular-nums ${isActiveTurn ? 'font-semibold text-accent' : isSelectedInPopover ? 'font-medium text-accent' : 'text-zinc-400'}`}>
                      #{bucketTurn.index}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{bucketTurn.userTitle}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
});
