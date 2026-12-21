/**
 * 悬浮交互控件防死区（Hover Bridge & Safe Corridor）公共原语。
 *
 * 设计目的：彻底杜绝「鼠标离开触发区移向悬浮按钮时，因像素间隙、斜线路径或 Portal 事件断链导致按钮消失点不到」的 badcase。
 *
 * 三道防线：
 * 1. 零死区透明桥接（computeHoverBridgeRect）：把悬浮按钮与触发区边缘无缝拼成一个连续命中区（重叠 >=1px 消解小数像素缝）；
 * 2. 安全走廊 / 安全三角（isPointInHoverCorridor）：鼠标从触发区任意位置（含多行段落底部）沿直线或斜线朝按钮移动时保持锁定、不误切/不消失；
 * 3. 关闭宽限计时器（createHoverGraceController）：离开触发区绝不 0ms 瞬关，默认 220ms 宽限；进入按钮、桥接区或键盘聚焦立即取消关闭。
 */

export interface HoverPoint {
  x: number;
  y: number;
}

export interface HoverRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** JS 显隐悬浮交互控件的标准关闭宽限（150–250ms 区间，兼顾斜移容错与离场干脆）。 */
export const HOVER_CLOSE_GRACE_MS = 220;

export function isPointInRect(point: HoverPoint, rect: HoverRect, pad = 0): boolean {
  return (
    point.x >= rect.left - pad
    && point.x <= rect.right + pad
    && point.y >= rect.top - pad
    && point.y <= rect.bottom + pad
  );
}

/**
 * 计算把触发元素与悬浮目标连成零间隙连续命中区的透明桥接矩形。
 * 桥接区仅覆盖二者之间的缝隙与按钮周围安全垫，不侵入触发区内部正文选区。
 */
export function computeHoverBridgeRect(
  triggerRect: HoverRect,
  targetRect: HoverRect,
  options: { overlapPx?: number; padX?: number; padY?: number; maxSpanY?: number } = {}
): HoverRect {
  const overlap = options.overlapPx ?? 2;
  const padX = options.padX ?? 4;
  const padY = options.padY ?? 8;
  const maxSpanY = options.maxSpanY ?? 260;

  // 目标在触发区左侧（如 BlockQuoteHover 左侧 gutter 按钮）：纵向顺延覆盖触发块左侧留白，从多行段落底部左移也能直接进桥接区
  if (targetRect.right <= triggerRect.left + overlap) {
    const top = Math.floor(Math.min(targetRect.top - padY, triggerRect.top));
    const desiredBottom = Math.max(targetRect.bottom + padY, triggerRect.bottom);
    const bottom = Math.ceil(Math.min(desiredBottom, top + maxSpanY));
    return {
      left: Math.floor(targetRect.left - padX),
      right: Math.ceil(Math.max(targetRect.right + padX, triggerRect.left + overlap)),
      top,
      bottom: Math.max(bottom, Math.ceil(targetRect.bottom + padY))
    };
  }

  // 目标在触发区右侧（如 TurnNavRail 右侧预览卡片）
  if (targetRect.left >= triggerRect.right - overlap) {
    return {
      left: Math.floor(Math.min(targetRect.left - padX, triggerRect.right - overlap)),
      right: Math.ceil(targetRect.right + padX),
      top: Math.floor(targetRect.top - padY),
      bottom: Math.ceil(targetRect.bottom + padY)
    };
  }

  // 目标在触发区上方（如正文序号角标上方的批注预览卡）：纵向向下无缝贴合角标顶缘，消除垂直间隙死区
  if (targetRect.bottom <= triggerRect.top + overlap) {
    return {
      left: Math.floor(Math.min(targetRect.left - padX, triggerRect.left - padX)),
      right: Math.ceil(Math.max(targetRect.right + padX, triggerRect.right + padX)),
      top: Math.floor(targetRect.top - padY),
      bottom: Math.ceil(Math.max(targetRect.bottom + padY, triggerRect.top + overlap))
    };
  }

  // 目标在触发区下方（如正文序号角标下方的批注预览卡）：纵向向上无缝贴合角标底缘，消除垂直间隙死区
  if (targetRect.top >= triggerRect.bottom - overlap) {
    return {
      left: Math.floor(Math.min(targetRect.left - padX, triggerRect.left - padX)),
      right: Math.ceil(Math.max(targetRect.right + padX, triggerRect.right + padX)),
      top: Math.floor(Math.min(targetRect.top - padY, triggerRect.bottom - overlap)),
      bottom: Math.ceil(targetRect.bottom + padY)
    };
  }

  // 目标叠加在触发区内部（如窄屏右内侧回退态）
  return {
    left: Math.floor(targetRect.left - padX),
    right: Math.ceil(targetRect.right + padX),
    top: Math.floor(targetRect.top - padY),
    bottom: Math.ceil(targetRect.bottom + padY)
  };
}

function cross2d(a: HoverPoint, b: HoverPoint, p: HoverPoint): number {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

function isPointInTriangle(p: HoverPoint, apex: HoverPoint, cornerA: HoverPoint, cornerB: HoverPoint): boolean {
  const d1 = cross2d(apex, cornerA, p);
  const d2 = cross2d(cornerA, cornerB, p);
  const d3 = cross2d(cornerB, apex, p);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/**
 * 判断光标是否正处于从触发区移向悬浮目标的安全走廊（桥接带 + 安全三角）内：
 * - 命中悬浮目标本身或零间隙桥接区 → true；
 * - 处于触发区与悬浮目标之间的垂直全高 gutter 走廊内 → true；
 * - 从上一点沿直线/斜线朝目标方向移动且落在安全三角内 → true；
 * - 反向远离目标 → false（避免切到其他块时黏滞）。
 */
export function isPointInHoverCorridor(
  point: HoverPoint,
  previousPoint: HoverPoint | null,
  triggerRect: HoverRect,
  targetRect: HoverRect,
  padding = 14
): boolean {
  if (isPointInRect(point, targetRect, 6)) return true;

  const bridge = computeHoverBridgeRect(triggerRect, targetRect);
  if (isPointInRect(point, bridge, 2)) return true;

  const targetOnLeft = targetRect.right <= triggerRect.left + 4;
  const targetOnRight = targetRect.left >= triggerRect.right - 4;
  const targetAbove = targetRect.bottom <= triggerRect.top + 4;
  const targetBelow = targetRect.top >= triggerRect.bottom - 4;

  if (targetOnLeft) {
    // 整个左侧 gutter 通道（从按钮左缘到段落左缘 + 6px，纵跨目标与段落并集）：从段落任意行先左再上也能稳稳接住
    const gutterBand: HoverRect = {
      left: targetRect.left - 8,
      right: triggerRect.left + 8,
      top: Math.min(targetRect.top, triggerRect.top) - 6,
      bottom: Math.max(targetRect.bottom, triggerRect.bottom) + 6
    };
    if (isPointInRect(point, gutterBand)) return true;

    // 斜向安全三角：从段落右侧/底部朝左上角按钮斜移时，即便短时掠过空白边距或邻块边缘也不误关/不跳块
    if (previousPoint && point.x <= previousPoint.x + 1 && point.x >= targetRect.left - 8 && point.x <= triggerRect.right + 8) {
      const cornerA: HoverPoint = { x: targetRect.left - 4, y: targetRect.top - padding };
      const cornerB: HoverPoint = { x: targetRect.right + 4, y: targetRect.bottom + padding };
      if (isPointInTriangle(point, previousPoint, cornerA, cornerB)) return true;
    }
  } else if (targetOnRight) {
    const gutterBand: HoverRect = {
      left: triggerRect.right - 8,
      right: targetRect.right + 8,
      top: Math.min(targetRect.top, triggerRect.top) - 6,
      bottom: Math.max(targetRect.bottom, triggerRect.bottom) + 6
    };
    if (isPointInRect(point, gutterBand)) return true;

    if (previousPoint && point.x >= previousPoint.x - 1 && point.x <= targetRect.right + 8 && point.x >= triggerRect.left - 8) {
      const cornerA: HoverPoint = { x: targetRect.right + 4, y: targetRect.top - padding };
      const cornerB: HoverPoint = { x: targetRect.left - 4, y: targetRect.bottom + padding };
      if (isPointInTriangle(point, previousPoint, cornerA, cornerB)) return true;
    }
  } else if (targetAbove) {
    // 垂直上方走廊 + 斜向安全三角：鼠标从角标斜向上滑向预览卡左右角不掉落
    const verticalBand: HoverRect = {
      left: Math.min(targetRect.left, triggerRect.left) - 6,
      right: Math.max(targetRect.right, triggerRect.right) + 6,
      top: targetRect.top - 8,
      bottom: triggerRect.top + 8
    };
    if (isPointInRect(point, verticalBand)) return true;

    if (previousPoint && point.y <= previousPoint.y + 1 && point.y >= targetRect.top - 8 && point.y <= triggerRect.bottom + 8) {
      const cornerA: HoverPoint = { x: targetRect.left - padding, y: targetRect.bottom + 4 };
      const cornerB: HoverPoint = { x: targetRect.right + padding, y: targetRect.bottom + 4 };
      if (isPointInTriangle(point, previousPoint, cornerA, cornerB)) return true;
    }
  } else if (targetBelow) {
    // 垂直下方走廊 + 斜向安全三角：鼠标从角标斜向下滑向预览卡左右角不掉落
    const verticalBand: HoverRect = {
      left: Math.min(targetRect.left, triggerRect.left) - 6,
      right: Math.max(targetRect.right, triggerRect.right) + 6,
      top: triggerRect.bottom - 8,
      bottom: targetRect.bottom + 8
    };
    if (isPointInRect(point, verticalBand)) return true;

    if (previousPoint && point.y >= previousPoint.y - 1 && point.y <= targetRect.bottom + 8 && point.y >= triggerRect.top - 8) {
      const cornerA: HoverPoint = { x: targetRect.left - padding, y: targetRect.top - 4 };
      const cornerB: HoverPoint = { x: targetRect.right + padding, y: targetRect.top - 4 };
      if (isPointInTriangle(point, previousPoint, cornerA, cornerB)) return true;
    }
  }

  return false;
}

export interface HoverGraceController {
  /** 进入悬浮按钮 / 桥接区 / 键盘聚焦：立即取消关闭并锁定，防止触发区离场事件误关。 */
  enterTarget(): void;
  /** 离开悬浮按钮 / 桥接区 / 失焦：解除锁定并启动宽限倒计时。 */
  leaveTarget(): void;
  /** 进入或停留在触发区：取消任何待执行关闭。 */
  cancel(): void;
  /** 离开触发区或进入死区：仅在未停留在目标上时启动宽限倒计时（绝不 0ms 瞬关）。 */
  scheduleClose(): void;
  /** 光标/焦点当前是否正停留在悬浮目标或桥接区上。 */
  isTargetHovered(): boolean;
  /** 卸载清理。 */
  dispose(): void;
}

export function createHoverGraceController(options: {
  closeDelayMs?: number;
  onClose(): void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}): HoverGraceController {
  const delay = Math.max(150, options.closeDelayMs ?? HOVER_CLOSE_GRACE_MS);
  const schedule = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = options.clearTimer ?? (id => clearTimeout(id));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let overTarget = false;

  const clear = () => {
    if (timer !== undefined) {
      cancelTimer(timer);
      timer = undefined;
    }
  };

  const scheduleClose = () => {
    if (overTarget) return;
    clear();
    timer = schedule(() => {
      timer = undefined;
      if (!overTarget) options.onClose();
    }, delay);
  };

  return {
    enterTarget() {
      overTarget = true;
      clear();
    },
    leaveTarget() {
      overTarget = false;
      scheduleClose();
    },
    cancel() {
      clear();
    },
    scheduleClose,
    isTargetHovered() {
      return overTarget;
    },
    dispose() {
      overTarget = false;
      clear();
    }
  };
}
