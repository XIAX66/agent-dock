import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ImageDown, MessageSquarePlus } from 'lucide-react';
import {
  computeSelectionPopoverPosition,
  resolveAssistantSelection,
  type SelectionPopoverPosition,
  type SelectionQuoteTarget
} from './selection-quote';
import { captureSelectionAnchor } from './inline-annotations';
import type { QuoteAnchor } from './multi-quote';
import {
  extractSelectionMarkdown,
  type SelectionExportPayload
} from './selection-image-export';
import { useBi } from './i18n';
import { CONTEXT_MENU_OPEN_EVENT } from './context-menu/ContextMenuProvider';
import { useActiveShellMode } from './mobile/shell-mode';

const ESTIMATED_SINGLE_POPOVER_SIZE = { width: 108, height: 36 };
const ESTIMATED_DUAL_POPOVER_SIZE = { width: 208, height: 36 };

/**
 * Agent 回复区域的划词浮层：
 * 仅当选区落在当前时间线容器的 `[data-assistant-output]` 内部且非空时显示。
 * 支持「引用回复」与「导出为图片」并列操作；点击外部、选区清空、按 Esc 或容器滚动时立即收起，
 * 不干扰原生复制与右键菜单。
 */
export function SelectionQuotePopover({
  containerRef,
  enabled = true,
  canQuote = true,
  quoteCount = 0,
  onQuote,
  onExportImage
}: {
  containerRef: RefObject<HTMLElement | null>;
  enabled?: boolean;
  canQuote?: boolean;
  /** 已累加的引用段数：> 0 时按钮提示「添加批注 · #N」，强化累加不覆盖与原地批注心智。 */
  quoteCount?: number;
  onQuote(text: string, anchor?: QuoteAnchor): void;
  onExportImage?(payload: SelectionExportPayload): void;
}) {
  const L = useBi();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const hasAnyAction = canQuote || Boolean(onExportImage);
  const active = enabled && hasAnyAction;
  const estimatedPopoverSize = canQuote && onExportImage ? ESTIMATED_DUAL_POPOVER_SIZE : ESTIMATED_SINGLE_POPOVER_SIZE;
  const [target, setTarget] = useState<SelectionQuoteTarget | null>(null);
  const [position, setPosition] = useState<SelectionPopoverPosition | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const pointerDownRef = useRef(false);
  const rafRef = useRef<number | undefined>(undefined);

  const dismiss = useCallback(() => {
    setTarget(null);
    setPosition(null);
  }, []);

  const syncFromSelection = useCallback(() => {
    if (!active) {
      dismiss();
      return;
    }
    const next = resolveAssistantSelection(window.getSelection(), containerRef.current);
    if (!next) {
      dismiss();
      return;
    }
    setTarget(next);
  }, [active, containerRef, dismiss]);

  const scheduleSync = useCallback(() => {
    if (rafRef.current !== undefined) window.cancelAnimationFrame(rafRef.current);
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = undefined;
      syncFromSelection();
    });
  }, [syncFromSelection]);

  useEffect(() => {
    if (!active) dismiss();
  }, [active, dismiss]);

  useEffect(() => {
    if (!active) return;

    const onPointerDown = (event: PointerEvent) => {
      const node = event.target;
      if (node instanceof Node && popoverRef.current?.contains(node)) return;
      // 鼠标左键开始拖拽选词期间暂不闪烁弹出，等松手后统一计算。
      if (event.pointerType === 'mouse' && event.button === 0) {
        pointerDownRef.current = true;
      }
      dismiss();
    };

    const onPointerUp = (event: PointerEvent) => {
      const node = event.target;
      if (node instanceof Node && popoverRef.current?.contains(node)) return;
      pointerDownRef.current = false;
      // 右键松开交给原生上下文菜单，不弹划词浮层遮挡。
      if (event.pointerType === 'mouse' && event.button === 2) return;
      scheduleSync();
    };

    const onSelectionChange = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        dismiss();
        return;
      }
      // 鼠标拖拽中不频繁重算；触摸屏调整选区手柄或键盘 Shift+方向键扩选时跟进。
      if (!pointerDownRef.current) scheduleSync();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.shiftKey || event.key === 'Shift') scheduleSync();
    };

    const onWindowResize = () => dismiss();
    const onContextMenuOpen = () => dismiss();

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('resize', onWindowResize);
    window.addEventListener(CONTEXT_MENU_OPEN_EVENT, onContextMenuOpen);

    return () => {
      if (rafRef.current !== undefined) window.cancelAnimationFrame(rafRef.current);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener(CONTEXT_MENU_OPEN_EVENT, onContextMenuOpen);
    };
  }, [active, dismiss, scheduleSync]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !active) return;
    const onScroll = () => dismiss();
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => container.removeEventListener('scroll', onScroll);
  }, [active, containerRef, dismiss]);

  useLayoutEffect(() => {
    if (!target) {
      setPosition(null);
      return;
    }
    const popoverRect = popoverRef.current?.getBoundingClientRect();
    const popoverSize = popoverRect && popoverRect.width > 0 && popoverRect.height > 0
      ? { width: popoverRect.width, height: popoverRect.height }
      : estimatedPopoverSize;
    const containerRect = containerRef.current?.getBoundingClientRect();
    setPosition(
      computeSelectionPopoverPosition({
        selectionRect: target.rect,
        popoverSize,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        preferPlacement: isPhoneShell ? 'bottom' : 'top',
        gap: isPhoneShell ? 14 : 8,
        bounds: containerRect
          ? {
              top: containerRect.top,
              bottom: containerRect.bottom,
              left: containerRect.left,
              right: containerRect.right
            }
          : undefined
      })
    );
  }, [containerRef, estimatedPopoverSize, isPhoneShell, target]);

  if (!target || typeof document === 'undefined') return null;

  const fallback = computeSelectionPopoverPosition({
    selectionRect: target.rect,
    popoverSize: estimatedPopoverSize,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    preferPlacement: isPhoneShell ? 'bottom' : 'top',
    gap: isPhoneShell ? 14 : 8
  });
  const coords = position ?? fallback;

  return createPortal(
    <div
      ref={popoverRef}
      role="toolbar"
      aria-label={L("选中文本操作", "Selection actions")}
      data-testid="selection-quote-popover"
      data-placement={coords.placement}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      className="ui-popover fixed z-50 flex items-center gap-0.5 rounded-full border border-zinc-200/90 bg-white/95 p-1 shadow-[0_8px_24px_rgba(0,0,0,.14)] backdrop-blur-sm"
    >
      {canQuote && (
        <button
          type="button"
          data-testid="selection-quote-button"
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            const quoted = target.text;
            const anchor = captureSelectionAnchor(window.getSelection(), containerRef.current);
            dismiss();
            window.getSelection()?.removeAllRanges();
            onQuote(quoted, anchor);
          }}
          className={`flex items-center gap-1.5 whitespace-nowrap rounded-full font-medium text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-900 active:scale-[0.98] ${isPhoneShell ? 'h-10 px-3.5 text-[13.5px]' : 'h-7 px-2.5 text-[12px]'}`}
        >
          <MessageSquarePlus size={13} className="shrink-0 text-amber-600" />
          <span>{quoteCount > 0 ? L(`添加批注 · #${quoteCount + 1}`, `Annotate · #${quoteCount + 1}`) : L("原地批注", "Annotate")}</span>
        </button>
      )}
      {canQuote && onExportImage && (
        <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-zinc-200/90" />
      )}
      {onExportImage && (
        <button
          type="button"
          data-testid="selection-export-image-button"
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            const payload = extractSelectionMarkdown(window.getSelection(), target.text);
            dismiss();
            window.getSelection()?.removeAllRanges();
            if (payload.plainText) onExportImage(payload);
          }}
          className={`flex items-center gap-1.5 whitespace-nowrap rounded-full font-medium text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-900 active:scale-[0.98] ${isPhoneShell ? 'h-10 px-3.5 text-[13.5px]' : 'h-7 px-2.5 text-[12px]'}`}
        >
          <ImageDown size={13} className="shrink-0 text-zinc-500" />
          <span>{L("导出为图片", "Export as Image")}</span>
        </button>
      )}
    </div>,
    document.body
  );
}
