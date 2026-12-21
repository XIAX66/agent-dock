import { useCallback, useEffect, useRef, useState, type RefCallback } from 'react';
import { isEditableElement } from './mobile-ui';

/** scale≈1 的判定容差：聚焦缩放（iOS focus zoom，实测 ≈1.14）与手动双指缩放都会明显偏离 1。 */
const SCALE_TOLERANCE = 0.01;
/** visualViewport.height 与父容器（#root 100dvh）高度一致的像素容差，避免亚像素抖动锁死内联高度。 */
const HEIGHT_MATCH_EPSILON_PX = 2;
/** 忽略 <= 1px 的亚像素 offsetTop，避免空转 translateY(0px) 制造不必要的 fixed containing block。 */
const OFFSET_TOP_EPSILON_PX = 1;
/** 失焦 / 路由返回后等待 iOS Safari 键盘与底栏动画落稳的多阶段复核时刻（ms）。 */
const SETTLED_RECOVERY_DELAYS_MS = [120, 320, 520] as const;

export interface VisualViewportShellInput {
  /** `window.visualViewport.height` */
  visualHeight: number;
  /** `window.visualViewport.offsetTop` */
  visualOffsetTop: number;
  /** `window.visualViewport.scale` */
  visualScale: number;
  /** 父容器高度（即 `#root` 的实时 `100dvh` 像素高度）。 */
  containerHeight: number;
  /** `window.innerHeight`（非布局环境兜底）。 */
  innerHeight: number;
  /** 当前是否存在已挂载且聚焦中的可编辑元素。 */
  hasFocusedEditable: boolean;
  /** 是否处于键盘收起/导航返回后的落稳复核阶段（此时任何残余 offsetTop 均视为陈旧偏移）。 */
  settledDismissal?: boolean;
}

export interface VisualViewportShellLayout {
  /** 根容器内联 `height`；空字符串表示交回 CSS `height: 100%`（实时跟随 `#root` 的 `100dvh`）。 */
  height: string;
  /** 根容器内联 `transform`；空字符串表示无位移（不写 `translateY(0px)`）。 */
  transform: string;
  /** 是否应复位文档残余滚动（`window.scrollY` / `scrollTop`）以清除 iOS 键盘留下的视口偏移。 */
  shouldResetScroll: boolean;
}

export interface UseVisualViewportShellOptions {
  /**
   * 可选的导航/视图变更键（例如移动端 `activeTab:pushDepth:sessionId:sheetDepth`）。
   * 变更时立即重算并触发多阶段落稳复核，避免切 Tab / 返回后残留陈旧视口高度或滚动偏移。
   */
  resetKey?: string | number;
}

/**
 * 纯函数计算根容器在当前 `visualViewport` 下的内联布局：
 * - 缩放态（scale≠1）：清空内联样式交回 CSS `100dvh`；
 * - 未相对 `#root` 缩小（桌面、空闲态、WKWebView `resizes-content`、或 Safari 工具栏回弹后）：
 *   清空 `height` 与 `transform`，实时贴合 `#root { height: 100dvh }`，绝不写死过期像素高度，
 *   也不让残余 `offsetTop` 把底栏推出 `#root { overflow: hidden }` 裁切区之外；
 * - 键盘弹出导致 `vv.height < containerHeight`（iOS Safari overlay 模式）：
 *   将高度钉为 `vv.height`，并把 `translateY(offsetTop)` 严格钳制在 `[0, containerHeight - vv.height]`
 *   以内，确保底边永不越过 `#root`；若无聚焦输入框且已进入落稳复核阶段，则清零 `transform` 并复位文档滚动。
 */
export function computeVisualViewportShellLayout(input: VisualViewportShellInput): VisualViewportShellLayout {
  if (Math.abs(input.visualScale - 1) > SCALE_TOLERANCE) {
    return { height: '', transform: '', shouldResetScroll: false };
  }

  if (!Number.isFinite(input.visualHeight) || input.visualHeight <= 0) {
    return { height: '', transform: '', shouldResetScroll: !input.hasFocusedEditable };
  }

  const effectiveContainerHeight = input.containerHeight > 0 ? input.containerHeight : input.innerHeight;
  const roundedVisualHeight = Math.round(input.visualHeight);
  const rawOffsetTop = Number.isFinite(input.visualOffsetTop) ? input.visualOffsetTop : 0;

  if (effectiveContainerHeight <= 0 || input.visualHeight >= effectiveContainerHeight - HEIGHT_MATCH_EPSILON_PX) {
    return {
      height: '',
      transform: '',
      shouldResetScroll: !input.hasFocusedEditable
    };
  }

  const maxOffset = Math.max(0, effectiveContainerHeight - input.visualHeight);
  const suppressStaleOffset = !input.hasFocusedEditable && Boolean(input.settledDismissal);
  const clampedOffset = suppressStaleOffset
    ? 0
    : Math.round(Math.max(0, Math.min(rawOffsetTop, maxOffset)));

  return {
    height: `${roundedVisualHeight}px`,
    transform: clampedOffset > OFFSET_TOP_EPSILON_PX ? `translateY(${clampedOffset}px)` : '',
    shouldResetScroll: !input.hasFocusedEditable
  };
}

/**
 * 清除 iOS Safari 聚焦/收起软键盘后残留的根文档滚动与视觉视口偏移。
 * 仅在存在非零滚动或显式 `force`（如残留 `visualViewport.offsetTop > 0`）时调用 `scrollTo(0, 0)`，
 * 避免稳态下产生多余 scroll 事件。
 */
export function resetDocumentScroll(
  win: Pick<Window, 'scrollX' | 'scrollY' | 'pageXOffset' | 'pageYOffset' | 'scrollTo'> | undefined = typeof window === 'undefined' ? undefined : window,
  doc: Pick<Document, 'documentElement' | 'body'> | undefined = typeof document === 'undefined' ? undefined : document,
  force = false
): boolean {
  let reset = false;
  if (win) {
    const scrollX = win.scrollX ?? win.pageXOffset ?? 0;
    const scrollY = win.scrollY ?? win.pageYOffset ?? 0;
    if (force || scrollX !== 0 || scrollY !== 0) {
      reset = true;
      try {
        win.scrollTo(0, 0);
      } catch {
        // Ignore in synthetic environments (e.g. jsdom) where window.scrollTo is unimplemented.
      }
    }
  }
  const docEl = doc?.documentElement;
  if (docEl && (docEl.scrollTop !== 0 || docEl.scrollLeft !== 0)) {
    docEl.scrollTop = 0;
    docEl.scrollLeft = 0;
    reset = true;
  }
  const body = doc?.body;
  if (body && (body.scrollTop !== 0 || body.scrollLeft !== 0)) {
    body.scrollTop = 0;
    body.scrollLeft = 0;
    reset = true;
  }
  return reset;
}

function hasConnectedFocusedEditable(doc: Document): boolean {
  const active = doc.activeElement;
  return isEditableElement(active) && active.isConnected;
}

/** 桌面纯键鼠环境无软键盘 overlay；稳态下跳过失焦/聚焦多阶段复核定时器与冗余布局读取。 */
function isFinePointerDesktop(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  const fineHover = window.matchMedia('(pointer: fine) and (hover: hover)').matches;
  if (!fineHover) return false;
  const touchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0;
  return !(touchPoints > 0 && 'ontouchstart' in window);
}

/**
 * 把根容器钉在「可视视口」上，返回需要挂到该容器上的 ref。
 *
 * 各容器对软键盘的处理分两类：
 * - overlay 模式（iOS Safari）：键盘浮在 layout viewport 之上，layout 不缩小（100dvh 仍是全高），
 *   但 visualViewport 变矮并整体上推（height 缩小、offsetTop > 0）。此时用 vv.height 锁根容器高度、
 *   钳制后的 translateY(offsetTop) 跟随上推，防止整页橡皮筋滚动或 composer 与键盘间留空。
 * - resize 模式（多数 App 内置 WebView，如飞书 WKWebView）以及空闲 / 收起键盘态：
 *   vv.height 与 `#root`（100dvh）一致，此时清空内联 `height` 与 `transform`，彻底交回 CSS `100dvh`，
 *   避免写死过期像素高度或残留 `translateY(offsetTop)` / `window.scrollY` 把底部导航推出可视区。
 *
 * 写入方式必须是事件回调里的命令式 style 赋值，不能走 useState：
 * setState 会让整个 App 重渲染，落在键盘动画下一帧之后；命令式赋值在同一帧内生效，零 React 开销。
 *
 * 调用方必须保证该容器不带受 React 管理的 style（否则重渲染会覆盖这里的赋值）。
 */
export function useVisualViewportShell<T extends HTMLElement>(
  options?: UseVisualViewportShellOptions
): RefCallback<T> {
  const [element, setElement] = useState<T | null>(null);
  const scheduleRecoveryRef = useRef<(() => void) | null>(null);

  const ref = useCallback<RefCallback<T>>(node => {
    setElement(node);
  }, []);

  useEffect(() => {
    if (!element || typeof window === 'undefined' || typeof document === 'undefined') {
      scheduleRecoveryRef.current = null;
      return;
    }

    const vv = window.visualViewport;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let rafId: number | undefined;
    let syncing = false;

    const clearRecoveryTimers = () => {
      if (rafId !== undefined) {
        cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };

    const applySync = (settledDismissal: boolean) => {
      if (syncing) return;
      syncing = true;
      try {
        const focusedEditable = hasConnectedFocusedEditable(document);
        if (!vv) {
          if (element.style.height !== '') element.style.height = '';
          if (element.style.transform !== '') element.style.transform = '';
          if (!focusedEditable) resetDocumentScroll(window, document);
          return;
        }

        const containerHeight = element.parentElement?.clientHeight || window.innerHeight;
        const layout = computeVisualViewportShellLayout({
          visualHeight: vv.height,
          visualOffsetTop: vv.offsetTop,
          visualScale: vv.scale,
          containerHeight,
          innerHeight: window.innerHeight,
          hasFocusedEditable: focusedEditable,
          settledDismissal
        });

        if (element.style.height !== layout.height) element.style.height = layout.height;
        if (element.style.transform !== layout.transform) element.style.transform = layout.transform;

        if (layout.shouldResetScroll) {
          const hasResidualOffset = Number.isFinite(vv.offsetTop) && vv.offsetTop > OFFSET_TOP_EPSILON_PX;
          resetDocumentScroll(window, document, hasResidualOffset);
        }
      } finally {
        syncing = false;
      }
    };

    const scheduleSettledRecovery = () => {
      clearRecoveryTimers();
      applySync(false);
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = undefined;
          applySync(false);
        });
      }
      for (let i = 0; i < SETTLED_RECOVERY_DELAYS_MS.length; i += 1) {
        const delay = SETTLED_RECOVERY_DELAYS_MS[i]!;
        const isSettledPass = i >= 1;
        const timer = setTimeout(() => {
          timers.delete(timer);
          applySync(isSettledPass);
        }, delay);
        timers.add(timer);
      }
    };

    scheduleRecoveryRef.current = scheduleSettledRecovery;

    const onViewportEvent = () => {
      applySync(false);
      // 若此时已无聚焦输入框但 iOS 仍留有高度差或非零 offsetTop，安排一次落稳兜底复核。
      if (vv && !hasConnectedFocusedEditable(document)) {
        const containerHeight = element.parentElement?.clientHeight || window.innerHeight;
        const hasResidual = vv.height < containerHeight - HEIGHT_MATCH_EPSILON_PX || vv.offsetTop > OFFSET_TOP_EPSILON_PX;
        if (hasResidual && timers.size === 0) {
          const timer = setTimeout(() => {
            timers.delete(timer);
            applySync(true);
          }, SETTLED_RECOVERY_DELAYS_MS[1]);
          timers.add(timer);
        }
      }
    };

    const isDesktopSteadyState = () => {
      if (!isFinePointerDesktop()) return false;
      if (element.style.height !== '' || element.style.transform !== '') return false;
      const scrollX = window.scrollX ?? window.pageXOffset ?? 0;
      const scrollY = window.scrollY ?? window.pageYOffset ?? 0;
      if (scrollX !== 0 || scrollY !== 0) return false;
      if (!vv) return true;
      return Math.abs(vv.scale - 1) <= SCALE_TOLERANCE
        && vv.height >= window.innerHeight - HEIGHT_MATCH_EPSILON_PX
        && vv.offsetTop <= OFFSET_TOP_EPSILON_PX;
    };

    const onFocusIn = () => {
      if (hasConnectedFocusedEditable(document)) {
        clearRecoveryTimers();
      }
      if (timers.size === 0 && isDesktopSteadyState()) return;
      applySync(false);
    };

    const onFocusOut = () => {
      if (timers.size === 0 && isDesktopSteadyState()) return;
      scheduleSettledRecovery();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        scheduleSettledRecovery();
      }
    };

    applySync(false);
    // height 与 offsetTop 的变化分别伴随 resize / scroll 两个事件；同时监听窗口、失焦与导航恢复事件。
    vv?.addEventListener('resize', onViewportEvent, { passive: true });
    vv?.addEventListener('scroll', onViewportEvent, { passive: true });
    window.addEventListener('resize', onViewportEvent, { passive: true });
    window.addEventListener('orientationchange', scheduleSettledRecovery, { passive: true });
    window.addEventListener('pageshow', scheduleSettledRecovery, { passive: true });
    window.addEventListener('popstate', scheduleSettledRecovery, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);

    return () => {
      scheduleRecoveryRef.current = null;
      clearRecoveryTimers();
      vv?.removeEventListener('resize', onViewportEvent);
      vv?.removeEventListener('scroll', onViewportEvent);
      window.removeEventListener('resize', onViewportEvent);
      window.removeEventListener('orientationchange', scheduleSettledRecovery);
      window.removeEventListener('pageshow', scheduleSettledRecovery);
      window.removeEventListener('popstate', scheduleSettledRecovery);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      element.style.height = '';
      element.style.transform = '';
    };
  }, [element]);

  const resetKey = options?.resetKey;
  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    scheduleRecoveryRef.current?.();
  }, [resetKey]);

  return ref;
}
