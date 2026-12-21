import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Check, TextQuote } from 'lucide-react';
import { useBi, useLocale } from './i18n';
import { HoverTooltip } from './HoverTooltip';
import { findQuotableBlock, quotableBlockLabel, type QuotableBlockKind } from './quote-blocks';

interface HoverTarget {
  element: HTMLElement;
  kind: QuotableBlockKind;
  text: string;
  top: number;
  left: number;
}

const BUTTON_SIZE = 24;
const GUTTER = 30;

/**
 * 块级一键引用：鼠标悬停助手回复的段落 / 列表项 / 代码块时，在左侧留白淡入一枚极简把手，
 * 一点即整段收进多段引用构造器，零拖拽、不选歪。仅在精细指针（桌面）下启用，触屏走右键 / 长按菜单与划词浮层。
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
  onQuote(text: string, label: string): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const [target, setTarget] = useState<HoverTarget | null>(null);
  const targetRef = useRef<HoverTarget | null>(null);
  targetRef.current = target;
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || !container) return;
    if (typeof window === 'undefined' || !window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) return;

    const place = (element: HTMLElement, kind: QuotableBlockKind, text: string) => {
      const rect = element.getBoundingClientRect();
      const box = container.getBoundingClientRect();
      const roomLeft = rect.left - box.left;
      const top = rect.top + (kind === 'code' ? 8 : 2);
      const left = roomLeft >= GUTTER + 4 ? rect.left - GUTTER : rect.right - BUTTON_SIZE - 4;
      if (top < box.top || top > box.bottom - BUTTON_SIZE) { setTarget(null); return; }
      setTarget({ element, kind, text, top, left });
    };

    const onMove = (event: PointerEvent) => {
      const hit = event.target instanceof Element ? event.target : null;
      if (hit?.closest('[data-block-quote-button]')) {
        if (hideTimer.current) clearTimeout(hideTimer.current);
        return;
      }
      const block = findQuotableBlock(hit);
      if (!block) {
        if (hideTimer.current) clearTimeout(hideTimer.current);
        hideTimer.current = setTimeout(() => setTarget(null), 140);
        return;
      }
      if (hideTimer.current) clearTimeout(hideTimer.current);
      if (targetRef.current?.element === block.element) return;
      place(block.element, block.kind, block.text);
    };
    const onLeave = () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      hideTimer.current = setTimeout(() => setTarget(null), 160);
    };
    const onScroll = () => setTarget(null);
    container.addEventListener('pointermove', onMove);
    container.addEventListener('pointerleave', onLeave);
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      container.removeEventListener('pointermove', onMove);
      container.removeEventListener('pointerleave', onLeave);
      container.removeEventListener('scroll', onScroll);
      if (hideTimer.current) clearTimeout(hideTimer.current);
    };
  }, [containerRef, enabled]);

  useEffect(() => { if (!enabled) setTarget(null); }, [enabled]);

  if (!target || typeof document === 'undefined') return null;
  const label = quotableBlockLabel(target.kind, locale);
  const quoted = quotedExcerpts.has(target.text.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim());
  const tooltip = quoted ? L(`已在引用里`, 'Already quoted') : L(`引用此${label}`, `Quote this ${label.toLowerCase()}`);
  return createPortal(
    <HoverTooltip content={tooltip} side="left">
    <button
      type="button"
      data-block-quote-button=""
      data-testid="block-quote-button"
      aria-label={tooltip}
      onPointerLeave={() => { hideTimer.current = setTimeout(() => setTarget(null), 160); }}
      onMouseDown={event => event.preventDefault()}
      onClick={() => {
        onQuote(target.text, label);
        setTarget(current => current ? { ...current } : current);
      }}
      style={{ top: target.top, left: target.left, width: BUTTON_SIZE, height: BUTTON_SIZE }}
      className={`ui-block-quote-btn fixed z-[60] grid place-items-center rounded-md transition-colors ${
        quoted ? 'text-zinc-600' : 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800'
      }`}
    >
      {quoted ? <Check size={14} strokeWidth={2}/> : <TextQuote size={14} strokeWidth={1.8}/>}
    </button>
    </HoverTooltip>,
    document.body
  );
}
