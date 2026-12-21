import { describe, expect, it, vi } from 'vitest';
import {
  computeHoverBridgeRect,
  createHoverGraceController,
  HOVER_CLOSE_GRACE_MS,
  isPointInHoverCorridor,
  type HoverPoint,
  type HoverRect
} from './hover-bridge';
import { findQuotableBlock } from './quote-blocks';

describe('hover-bridge（悬浮交互防死区原语）', () => {
  const paragraph: HoverRect = { left: 320, right: 920, top: 200, bottom: 296 };
  const leftQuoteBtn: HoverRect = { left: 290, right: 314, top: 202, bottom: 226 };

  it('computeHoverBridgeRect 消除左侧 gutter 按钮与正文之间的 6px 像素死区', () => {
    const bridge = computeHoverBridgeRect(paragraph, leftQuoteBtn);
    // 桥接层左包按钮、右接段落左缘（>= trigger.left），彻底零缝隙
    expect(bridge.left).toBeLessThanOrEqual(leftQuoteBtn.left);
    expect(bridge.right).toBeGreaterThanOrEqual(paragraph.left);
    expect(bridge.top).toBeLessThanOrEqual(leftQuoteBtn.top);
    expect(bridge.bottom).toBeGreaterThanOrEqual(paragraph.bottom);
    // 不侵占段落内部文字区（最多贴边重叠 <= 4px）
    expect(bridge.right - paragraph.left).toBeLessThanOrEqual(4);
  });

  it('computeHoverBridgeRect 消除右侧浮层与左侧触发条之间的像素间隙', () => {
    const rail: HoverRect = { left: 10, right: 38, top: 150, bottom: 450 };
    const popover: HoverRect = { left: 44, right: 308, top: 220, bottom: 320 };
    const bridge = computeHoverBridgeRect(rail, popover);
    expect(bridge.left).toBeLessThanOrEqual(rail.right);
    expect(bridge.right).toBeGreaterThanOrEqual(popover.right);
  });

  it('computeHoverBridgeRect 与 isPointInHoverCorridor 消除角标与上下预览卡之间的垂直间隙死区', () => {
    const badge: HoverRect = { left: 520, right: 540, top: 300, bottom: 320 };
    const cardAbove: HoverRect = { left: 370, right: 690, top: 140, bottom: 292 };
    const bridgeAbove = computeHoverBridgeRect(badge, cardAbove, { overlapPx: 3, padX: 4, padY: 4 });
    // 桥接层向下无缝贴合角标顶缘，彻底消除 8px 垂直死区
    expect(bridgeAbove.bottom).toBeGreaterThanOrEqual(badge.top);
    expect(bridgeAbove.top).toBeLessThanOrEqual(cardAbove.top);
    // 鼠标从角标顶缘垂直与斜向滑向预览卡左右角全程不断链
    expect(isPointInHoverCorridor({ x: 530, y: 296 }, { x: 530, y: 302 }, badge, cardAbove)).toBe(true);
    expect(isPointInHoverCorridor({ x: 460, y: 295 }, { x: 530, y: 302 }, badge, cardAbove)).toBe(true);

    const cardBelow: HoverRect = { left: 370, right: 690, top: 328, bottom: 480 };
    const bridgeBelow = computeHoverBridgeRect(badge, cardBelow, { overlapPx: 3, padX: 4, padY: 4 });
    expect(bridgeBelow.top).toBeLessThanOrEqual(badge.bottom);
    expect(bridgeBelow.bottom).toBeGreaterThanOrEqual(cardBelow.bottom);
    expect(isPointInHoverCorridor({ x: 530, y: 324 }, { x: 530, y: 318 }, badge, cardBelow)).toBe(true);
    expect(isPointInHoverCorridor({ x: 600, y: 325 }, { x: 530, y: 318 }, badge, cardBelow)).toBe(true);
  });

  it('isPointInHoverCorridor 沿水平直线与多行斜线轨迹移向按钮全程不断链', () => {
    // 路径 1：第一行水平左移跨过 6px gutter（x=318, 316, 314, 305）
    const horizontal: HoverPoint[] = [
      { x: 340, y: 212 },
      { x: 322, y: 212 },
      { x: 317, y: 212 },
      { x: 314, y: 212 },
      { x: 302, y: 214 }
    ];
    for (let i = 1; i < horizontal.length; i++) {
      expect(isPointInHoverCorridor(horizontal[i]!, horizontal[i - 1]!, paragraph, leftQuoteBtn)).toBe(true);
    }

    // 路径 2：从第 3 行（y=282）沿斜线朝左上按钮（x=302, y=214）移动，全程不丢失
    const diagonal: HoverPoint[] = [
      { x: 460, y: 282 },
      { x: 410, y: 262 },
      { x: 360, y: 242 },
      { x: 326, y: 226 },
      { x: 316, y: 220 },
      { x: 302, y: 214 }
    ];
    for (let i = 1; i < diagonal.length; i++) {
      expect(isPointInHoverCorridor(diagonal[i]!, diagonal[i - 1]!, paragraph, leftQuoteBtn)).toBe(true);
    }

    // 路径 3：向右/向下明显远离按钮时立即退出走廊，避免切换其他块时黏滞
    expect(isPointInHoverCorridor({ x: 520, y: 340 }, { x: 480, y: 320 }, paragraph, leftQuoteBtn)).toBe(false);
  });

  it('createHoverGraceController 绝不 0ms 瞬关，进入目标立刻保活锁定，离开目标后按宽限关闭', () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      const ctrl = createHoverGraceController({ closeDelayMs: HOVER_CLOSE_GRACE_MS, onClose });

      // 离开段落进入间隙 → 触发宽限倒计时，未满 220ms 不得关闭
      ctrl.scheduleClose();
      vi.advanceTimersByTime(150);
      expect(onClose).not.toHaveBeenCalled();

      // 在宽限期内鼠标进入 Portal 按钮/桥接区 → 立即取消关闭并锁定
      ctrl.enterTarget();
      expect(ctrl.isTargetHovered()).toBe(true);
      vi.advanceTimersByTime(1_000);
      expect(onClose).not.toHaveBeenCalled();

      // 目标锁定期间即便触发区补发 scheduleClose（如 container pointerleave）也不得反杀按钮
      ctrl.scheduleClose();
      vi.advanceTimersByTime(1_000);
      expect(onClose).not.toHaveBeenCalled();

      // 鼠标离开按钮 → 解除锁定并在宽限期满后正常关闭
      ctrl.leaveTarget();
      expect(ctrl.isTargetHovered()).toBe(false);
      vi.advanceTimersByTime(HOVER_CLOSE_GRACE_MS - 1);
      expect(onClose).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onClose).toHaveBeenCalledTimes(1);

      ctrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('列表项按钮对齐到父列表左缘时，桥接层无缝跨过 • / 1. 编号区零死区', () => {
    const listItem: HoverRect = { left: 435, right: 1124, top: 215, bottom: 241 };
    const listAnchoredBtn: HoverRect = { left: 382, right: 406, top: 217, bottom: 241 };
    const bridge = computeHoverBridgeRect(listItem, listAnchoredBtn);
    expect(bridge.left).toBeLessThanOrEqual(listAnchoredBtn.left);
    expect(bridge.right).toBeGreaterThanOrEqual(listItem.left);
    // 鼠标停在编号区中点（x=420）仍落在安全走廊与桥接区内
    expect(isPointInHoverCorridor({ x: 420, y: 228 }, { x: 450, y: 228 }, listItem, listAnchoredBtn)).toBe(true);
  });

  it('findQuotableBlock 将 blockquote 内层 <p> 提升为引用块，避免按钮压在引用竖线上', () => {
    interface FakeEl {
      tagName: string;
      innerText: string;
      parent: FakeEl | null;
      attrs: Record<string, string>;
      classList: { contains(c: string): boolean };
      contains(other: FakeEl | null): boolean;
      closest(sel: string): FakeEl | null;
    }
    const matches = (el: FakeEl, sel: string): boolean => {
      const parts = sel.split(',').map(s => s.trim());
      return parts.some(part => {
        if (part.startsWith('[') && part.endsWith(']')) return part.slice(1, -1) in el.attrs;
        if (part.startsWith('.')) return el.classList.contains(part.slice(1));
        return el.tagName.toLowerCase() === part.toLowerCase();
      });
    };
    const makeEl = (tagName: string, innerText: string, parent: FakeEl | null, attrs: Record<string, string> = {}): FakeEl => {
      const el: FakeEl = {
        tagName: tagName.toUpperCase(),
        innerText,
        parent,
        attrs,
        classList: { contains: () => false },
        contains(other) {
          let cur = other;
          while (cur) {
            if (cur === el) return true;
            cur = cur.parent;
          }
          return false;
        },
        closest(sel) {
          let cur: FakeEl | null = el;
          while (cur) {
            if (matches(cur, sel)) return cur;
            cur = cur.parent;
          }
          return null;
        }
      };
      return el;
    };

    const root = makeEl('div', '', null, { 'data-assistant-output': '' });
    const bq = makeEl('blockquote', '管家只提议完结，完结权永远在用户手里。', root);
    const p = makeEl('p', '管家只提议完结，完结权永远在用户手里。', bq);
    const hit = findQuotableBlock(p as unknown as Element);
    expect(hit?.kind).toBe('quote');
    expect(hit?.element).toBe(bq);
  });
});
