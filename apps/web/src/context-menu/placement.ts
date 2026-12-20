import type { ContextMenuPoint, ContextMenuSize, ContextMenuViewport } from './types';

export const CONTEXT_MENU_GAP = 8;
export const SUBMENU_OVERLAP_X = 4;
export const SUBMENU_PADDING_Y = 6;
export const SUBMENU_CLOSE_DELAY_MS = 120;

export type ContextMenuPlacement = {
  left: number;
  top: number;
  flippedHorizontally: boolean;
  flippedVertically: boolean;
};

export type SubmenuPlacement = {
  left: number;
  top: number;
  side: 'right' | 'left';
  flippedVertically: boolean;
};

export type RectLike = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width?: number;
  height?: number;
};

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

/**
 * 主右键菜单四象限碰撞翻转：默认以光标为锚点向右下展开，
 * 右侧或底部空间不足时翻转到光标左侧或上方，最终按 gap 边距钳制进视口内。
 */
export function placeContextMenu(
  point: ContextMenuPoint,
  menu: ContextMenuSize,
  viewport: ContextMenuViewport,
  gap = CONTEXT_MENU_GAP
): ContextMenuPlacement {
  const flippedHorizontally = point.x + menu.width + gap > viewport.width;
  const flippedVertically = point.y + menu.height + gap > viewport.height;
  const preferredLeft = flippedHorizontally ? point.x - menu.width : point.x;
  const preferredTop = flippedVertically ? point.y - menu.height : point.y;
  return {
    left: clamp(preferredLeft, gap, viewport.width - menu.width - gap),
    top: clamp(preferredTop, gap, viewport.height - menu.height - gap),
    flippedHorizontally,
    flippedVertically
  };
}

/**
 * 二级悬浮子菜单碰撞翻转：默认贴父项右侧展开（重叠 4px 形成连贯视觉），
 * 右侧放不下自动翻转到父项左侧，垂直方向优先与父项顶边对齐（抵消容器 6px 内边距）并在溢底时向上收拢。
 */
export function placeSubmenu(
  parentItemRect: RectLike,
  submenu: ContextMenuSize,
  viewport: ContextMenuViewport,
  options: { gap?: number; overlapX?: number; paddingY?: number } = {}
): SubmenuPlacement {
  const gap = options.gap ?? CONTEXT_MENU_GAP;
  const overlapX = options.overlapX ?? SUBMENU_OVERLAP_X;
  const paddingY = options.paddingY ?? SUBMENU_PADDING_Y;

  const rightLeft = parentItemRect.right - overlapX;
  const leftLeft = parentItemRect.left - submenu.width + overlapX;
  const fitsRight = rightLeft + submenu.width + gap <= viewport.width;
  const fitsLeft = leftLeft >= gap;

  let side: 'right' | 'left';
  let preferredLeft: number;
  if (fitsRight) {
    side = 'right';
    preferredLeft = rightLeft;
  } else if (fitsLeft) {
    side = 'left';
    preferredLeft = leftLeft;
  } else {
    // 两侧都偏紧时优先挑剩余空间更大的一侧，再钳制入视口。
    const spaceRight = viewport.width - parentItemRect.right;
    const spaceLeft = parentItemRect.left;
    side = spaceRight >= spaceLeft ? 'right' : 'left';
    preferredLeft = side === 'right' ? rightLeft : leftLeft;
  }

  const alignedTop = parentItemRect.top - paddingY;
  const overflowsBottom = alignedTop + submenu.height + gap > viewport.height;
  const preferredTop = overflowsBottom
    ? parentItemRect.bottom + paddingY - submenu.height
    : alignedTop;

  return {
    left: clamp(preferredLeft, gap, viewport.width - submenu.width - gap),
    top: clamp(preferredTop, gap, viewport.height - submenu.height - gap),
    side,
    flippedVertically: overflowsBottom
  };
}

function cross2d(a: ContextMenuPoint, b: ContextMenuPoint, p: ContextMenuPoint): number {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

/**
 * 判断点 p 是否落在以 apex 为顶点、cornerA/cornerB 为底边的安全三角走廊内。
 * 用于二级悬浮子菜单：鼠标斜向移向子菜单面板时不误触相邻菜单项。
 */
export function isPointInSafeTriangle(
  p: ContextMenuPoint,
  apex: ContextMenuPoint,
  cornerA: ContextMenuPoint,
  cornerB: ContextMenuPoint
): boolean {
  const d1 = cross2d(apex, cornerA, p);
  const d2 = cross2d(cornerA, cornerB, p);
  const d3 = cross2d(cornerB, apex, p);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/**
 * 依据当前鼠标位置、上一次移动点与子菜单矩形，判断光标是否正在朝子菜单安全走廊斜向移动。
 */
export function isMovingTowardSubmenu(
  current: ContextMenuPoint,
  previous: ContextMenuPoint | null,
  submenuRect: RectLike | null,
  side: 'right' | 'left',
  padding = 8
): boolean {
  if (!previous || !submenuRect) return false;
  // 水平朝向与子菜单相反则立刻退出走廊，避免垂直扫菜单项时黏滞。
  if (side === 'right' && current.x < previous.x - 1) return false;
  if (side === 'left' && current.x > previous.x + 1) return false;

  const edgeX = side === 'right' ? submenuRect.left : submenuRect.right;
  const cornerA: ContextMenuPoint = { x: edgeX, y: submenuRect.top - padding };
  const cornerB: ContextMenuPoint = { x: edgeX, y: submenuRect.bottom + padding };
  return isPointInSafeTriangle(current, previous, cornerA, cornerB);
}
