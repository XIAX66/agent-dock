import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Check, TextQuote } from 'lucide-react';
import { useBi, useLocale } from './i18n';
import { HoverTooltip } from './HoverTooltip';
import {
  computeHoverBridgeRect,
  createHoverGraceController,
  HOVER_CLOSE_GRACE_MS,
  isPointInHoverCorridor,
  type HoverPoint,
  type HoverRect
} from './hover-bridge';
import { findQuotableBlock, quotableBlockLabel, type QuotableBlockKind } from './quote-blocks';
import { captureBlockAnchor } from './inline-annotations';
import type { QuoteAnchor } from './multi-quote';

interface HoverTarget {
  element: HTMLElement;
  kind: QuotableBlockKind;
  text: string;
  top: number;
  left: number;
  triggerRect: HoverRect;
}

const BUTTON_SIZE = 24;
const GUTTER = 30;

function toRect(rect: DOMRect): HoverRect {
  return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
}

function targetButtonRect(target: Pick<HoverTarget, 'left' | 'top'>): HoverRect {
  return {
    left: target.left,
    right: target.left + BUTTON_SIZE,
    top: target.top,
    bottom: target.top + BUTTON_SIZE
  };
}

/**
 * 块级一键引用：鼠标悬停助手回复的段落 / 列表项 / 代码块时，在左侧留白淡入一枚极简把手，
 * 一点即整段收进多段引用构造器，零拖拽、不选歪。仅在精细指针（桌面）下启用，触屏走右键 / 长按菜单与划词浮层。
 *
 * 防死区设计（基于 hover-bridge）：
 * - Portal 渲染连续透明桥接层（[data-block-quote-bridge]），把按钮与段落左缘无缝衔接，消除 6px gutter 像素死区；
 * - 指针进入桥接区/按钮或键盘聚焦时立即 cancel 关闭计时器并锁定，杜绝离开段落后倒计时反杀按钮；
 * - 鼠标从多行段落任意位置沿直线或斜线朝按钮移动时受安全走廊/安全三角保护，不闪烁、不跳块、稳定可点。
 */
export function BlockQuoteHover({
  containerRef,
  enabled,
  quotedExcerpts,
  onQuote
}: {
  containerRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  quotedExcerpts: ReadonlySet<string>;
  onQuote(text: string, label: string, anchor?: QuoteAnchor): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const [target, setTarget] = useState<HoverTarget | null>(null);
  const targetRef = useRef<HoverTarget | null>(null);
  targetRef.current = target;
  const prevPointerRef = useRef<HoverPoint | null>(null);
  const graceRef = useRef<ReturnType<typeof createHoverGraceController> | null>(null);

  if (!graceRef.current) {
    graceRef.current = createHoverGraceController({
      closeDelayMs: HOVER_CLOSE_GRACE_MS,
      onClose: () => setTarget(null)
    });
  }

  useEffect(() => {
    const container = containerRef.current;
    const grace = graceRef.current!;
    if (!enabled || !container) return;
    if (typeof window === 'undefined' || !window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) return;

    const place = (element: HTMLElement, kind: QuotableBlockKind, text: string) => {
      const rect = element.getBoundingClientRect();
      const box = container.getBoundingClientRect();
      // 列表项的 • / 1. 编号绘在 <li> 左外侧（父级 <ul>/<ol> 缩进区），按钮锚到父级列表左缘避免盖住序号，同时桥接层无缝跨过编号区。
      const parentList = kind === 'list-item' ? element.parentElement?.closest('ul, ol') : null;
      const anchorLeft = parentList ? Math.min(rect.left, parentList.getBoundingClientRect().left) : rect.left;
      const roomLeft = anchorLeft - box.left;
      const top = rect.top + (kind === 'code' ? 8 : 2);
      const left = roomLeft >= GUTTER + 4 ? anchorLeft - GUTTER : rect.right - BUTTON_SIZE - 4;
      if (top < box.top || top > box.bottom - BUTTON_SIZE) {
        grace.cancel();
        setTarget(null);
        return;
      }
      setTarget({ element, kind, text, top, left, triggerRect: toRect(rect) });
    };

    const onMove = (event: PointerEvent) => {
      const curr: HoverPoint = { x: event.clientX, y: event.clientY };
      const prev = prevPointerRef.current;
      prevPointerRef.current = curr;

      // 鼠标或键盘焦点正在桥接区/按钮上：严禁隐藏或切换目标块。
      if (grace.isTargetHovered()) {
        grace.cancel();
        return;
      }

      const hit = event.target instanceof Element ? event.target : null;
      if (hit?.closest('[data-block-quote-bridge], [data-block-quote-button]')) {
        grace.enterTarget();
        return;
      }

      const current = targetRef.current;
      const block = findQuotableBlock(hit);

      if (current) {
        const liveTriggerRect = toRect(current.element.getBoundingClientRect());
        const liveBtnRect = targetButtonRect(current);
        // 只要仍在同一块内，或沿直线/斜线走在通往按钮的安全走廊/安全三角内，立即保活且不跳块。
        if (block?.element === current.element) {
          grace.cancel();
          return;
        }
        if (isPointInHoverCorridor(curr, prev, liveTriggerRect, liveBtnRect)) {
          grace.cancel();
          return;
        }
      }

      if (!block) {
        grace.scheduleClose();
        return;
      }
      grace.cancel();
      place(block.element, block.kind, block.text);
    };

    const onLeave = () => {
      prevPointerRef.current = null;
      grace.scheduleClose();
    };

    const onScroll = () => {
      prevPointerRef.current = null;
      grace.dispose();
      setTarget(null);
    };

    container.addEventListener('pointermove', onMove);
    container.addEventListener('pointerleave', onLeave);
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      container.removeEventListener('pointermove', onMove);
      container.removeEventListener('pointerleave', onLeave);
      container.removeEventListener('scroll', onScroll);
      grace.dispose();
    };
  }, [containerRef, enabled]);

  useEffect(() => {
    if (!enabled) {
      graceRef.current?.dispose();
      setTarget(null);
    }
  }, [enabled]);

  if (!target || typeof document === 'undefined') return null;
  const label = quotableBlockLabel(target.kind, locale);
  const quoted = quotedExcerpts.has(target.text.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim());
  const tooltip = quoted ? L('编辑此段批注', 'Edit annotation') : L(`批注此${label}`, `Annotate this ${label.toLowerCase()}`);
  const btnRect = targetButtonRect(target);
  const bridge = computeHoverBridgeRect(target.triggerRect, btnRect);
  const grace = graceRef.current!;

  return createPortal(
    <div
      data-block-quote-bridge=""
      data-testid="block-quote-bridge"
      onPointerEnter={() => grace.enterTarget()}
      onPointerMove={() => grace.enterTarget()}
      onPointerLeave={() => grace.leaveTarget()}
      onFocusCapture={() => grace.enterTarget()}
      onBlurCapture={() => grace.leaveTarget()}
      style={{
        top: bridge.top,
        left: bridge.left,
        width: bridge.right - bridge.left,
        height: bridge.bottom - bridge.top
      }}
      className="fixed z-[60] bg-transparent"
    >
      <HoverTooltip content={tooltip} side="left">
        <button
          type="button"
          data-block-quote-button=""
          data-testid="block-quote-button"
          aria-label={tooltip}
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            const anchor = captureBlockAnchor(target.element, target.text, 'block');
            onQuote(target.text, label, anchor);
            setTarget(current => (current ? { ...current } : current));
          }}
          style={{
            top: target.top - bridge.top,
            left: target.left - bridge.left,
            width: BUTTON_SIZE,
            height: BUTTON_SIZE
          }}
          className={`ui-block-quote-btn absolute grid place-items-center rounded-md transition-colors ${
            quoted ? 'text-zinc-600' : 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800'
          }`}
        >
          {quoted ? <Check size={14} strokeWidth={2}/> : <TextQuote size={14} strokeWidth={1.8}/>}
        </button>
      </HoverTooltip>
    </div>,
    document.body
  );
}
