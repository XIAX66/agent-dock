import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight } from 'lucide-react';
import { ExitGate } from '../ExitGate';
import { HoverTooltip } from '../HoverTooltip';
import { useBi } from '../i18n';
import {
  isMovingTowardSubmenu,
  placeContextMenu,
  placeSubmenu,
  SUBMENU_CLOSE_DELAY_MS,
  type ContextMenuPlacement,
  type RectLike,
  type SubmenuPlacement
} from './placement';
import {
  isFocusableEntry,
  normalizeContextMenuEntries,
  type ContextMenuActionContext,
  type ContextMenuEntry,
  type ContextMenuItemEntry,
  type ContextMenuPoint,
  type ContextMenuSpec,
  type ContextMenuSubmenuEntry
} from './types';

const DEFAULT_ESTIMATED_WIDTH = 236;
const DEFAULT_ESTIMATED_HEIGHT = 240;

interface ManualCopyState {
  label: string;
  value: string;
}

interface ActiveSubmenuState {
  entry: ContextMenuSubmenuEntry;
  parentRect: RectLike;
  viaKeyboard: boolean;
}

function placementAttr(placement: ContextMenuPlacement): string {
  if (placement.flippedVertically) {
    return placement.flippedHorizontally ? 'top-end' : 'top';
  }
  return placement.flippedHorizontally ? 'bottom-end' : 'bottom-start';
}

export interface ContextMenuSurfaceProps {
  spec: ContextMenuSpec | null;
  onClose(restoreFocus?: boolean): void;
  onNotify(text: string, tone?: 'info' | 'success' | 'error'): void;
}

/**
 * 统一右键菜单渲染面：
 * - Portal 挂载到 document.body，z-[10020]（二级子菜单 z-[10021]），高于 Lightbox(9999) 低于 HoverTooltip(10050)；
 * - ExitGate 120ms 退场，量测走 offsetWidth/offsetHeight 避免 scale(0.96) 定位偏移；
 * - 单源高亮（data-highlighted）、安全三角走廊 + 120ms 防抖二级悬浮子菜单、全键盘导航与手动复制兜底槽；
 * - 全程 onMouseDown preventDefault 保活输入框焦点与选区，内部滚动不误关菜单。
 */
export function ContextMenuSurface({ spec, onClose, onNotify }: ContextMenuSurfaceProps) {
  const L = useBi();
  const rootRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const manualRef = useRef<HTMLTextAreaElement>(null);
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());
  const prevPointerRef = useRef<ContextMenuPoint | null>(null);
  const submenuTimerRef = useRef<number | undefined>(undefined);
  const latestOnClose = useRef(onClose);
  latestOnClose.current = onClose;
  const latestOnNotify = useRef(onNotify);
  latestOnNotify.current = onNotify;

  const [manual, setManual] = useState<ManualCopyState | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [activeSubmenu, setActiveSubmenu] = useState<ActiveSubmenuState | null>(null);
  const [subHighlightedId, setSubHighlightedId] = useState<string | null>(null);

  const normalizedEntries = useMemo(
    () => (spec ? normalizeContextMenuEntries(spec.entries) : []),
    [spec]
  );

  const focusableRootEntries = useMemo(
    () => normalizedEntries.filter(isFocusableEntry),
    [normalizedEntries]
  );

  const focusableSubEntries = useMemo(
    () => (activeSubmenu ? activeSubmenu.entry.entries.filter(isFocusableEntry) : []),
    [activeSubmenu]
  );

  const [position, setPosition] = useState<ContextMenuPlacement>(() => {
    if (!spec || typeof window === 'undefined') {
      return { left: 8, top: 8, flippedHorizontally: false, flippedVertically: false };
    }
    return placeContextMenu(
      spec.point,
      { width: spec.width ?? DEFAULT_ESTIMATED_WIDTH, height: DEFAULT_ESTIMATED_HEIGHT },
      { width: window.innerWidth, height: window.innerHeight }
    );
  });

  const [submenuPosition, setSubmenuPosition] = useState<SubmenuPlacement>({
    left: -9999,
    top: -9999,
    side: 'right',
    flippedVertically: false
  });

  const clearSubmenuTimer = useCallback(() => {
    if (submenuTimerRef.current !== undefined) {
      window.clearTimeout(submenuTimerRef.current);
      submenuTimerRef.current = undefined;
    }
  }, []);

  // 每次打开新菜单时重置高亮、子菜单和手动复制槽
  useEffect(() => {
    clearSubmenuTimer();
    setManual(null);
    setActiveSubmenu(null);
    setSubHighlightedId(null);
    setHighlightedId(null);
    prevPointerRef.current = null;
    itemRefs.current.clear();
  }, [spec, clearSubmenuTimer]);

  useEffect(() => () => clearSubmenuTimer(), [clearSubmenuTimer]);

  // 主菜单精确量测与四象限防裁切
  useLayoutEffect(() => {
    if (!spec || typeof window === 'undefined') return;
    const el = rootRef.current;
    const width = el?.offsetWidth || spec.width || DEFAULT_ESTIMATED_WIDTH;
    const height = el?.offsetHeight || DEFAULT_ESTIMATED_HEIGHT;
    setPosition(placeContextMenu(
      spec.point,
      { width, height },
      { width: window.innerWidth, height: window.innerHeight }
    ));
  }, [spec, normalizedEntries.length, manual]);

  // 二级子菜单精确量测与左右翻转
  useLayoutEffect(() => {
    if (!activeSubmenu || typeof window === 'undefined') return;
    const el = submenuRef.current;
    const width = el?.offsetWidth || DEFAULT_ESTIMATED_WIDTH;
    const height = el?.offsetHeight || 160;
    setSubmenuPosition(placeSubmenu(
      activeSubmenu.parentRect,
      { width, height },
      { width: window.innerWidth, height: window.innerHeight }
    ));
  }, [activeSubmenu]);

  // 手动复制兜底自动聚焦并全选
  useEffect(() => {
    if (!manual) return;
    manualRef.current?.focus();
    manualRef.current?.select();
  }, [manual]);

  const close = useCallback((restoreFocus = false) => {
    clearSubmenuTimer();
    setActiveSubmenu(null);
    setSubHighlightedId(null);
    setManual(null);
    latestOnClose.current(restoreFocus);
  }, [clearSubmenuTimer]);

  const openSubmenuFor = useCallback((entry: ContextMenuSubmenuEntry, viaKeyboard: boolean) => {
    clearSubmenuTimer();
    if (entry.disabled) return;
    const triggerEl = itemRefs.current.get(entry.id);
    const parentRect = triggerEl
      ? triggerEl.getBoundingClientRect()
      : { left: position.left, right: position.left + DEFAULT_ESTIMATED_WIDTH, top: position.top, bottom: position.top + 30 };
    setActiveSubmenu({ entry, parentRect, viaKeyboard });
    if (viaKeyboard) {
      const first = entry.entries.find(isFocusableEntry);
      setSubHighlightedId(first?.id ?? null);
    } else {
      setSubHighlightedId(null);
    }
  }, [clearSubmenuTimer, position.left, position.top]);

  const runItem = useCallback((item: ContextMenuItemEntry) => {
    if (item.disabled) return;
    const actionCtx: ContextMenuActionContext = {
      close: () => close(false),
      showManualCopy: (label, value) => {
        setActiveSubmenu(null);
        setSubHighlightedId(null);
        setManual({ label, value });
      },
      notify: (text, tone) => latestOnNotify.current(text, tone)
    };
    if (!item.keepOpen) {
      close(false);
    }
    void Promise.resolve(item.onSelect(actionCtx)).catch(() => {
      // 单个动作异常不崩溃菜单宿主
    });
  }, [close]);

  // 外部点击 / 滚动 / resize / blur 自动关闭
  useEffect(() => {
    if (!spec) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      if (submenuRef.current?.contains(target)) return;
      close(false);
    };
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && (rootRef.current?.contains(target) || submenuRef.current?.contains(target))) {
        return;
      }
      close(false);
    };
    const onViewportDismiss = () => close(false);

    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onViewportDismiss);
    window.addEventListener('blur', onViewportDismiss);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onViewportDismiss);
      window.removeEventListener('blur', onViewportDismiss);
    };
  }, [spec, close]);

  // 全局键盘导航（捕获阶段，不强行 blur 原输入框，保持输入选区高亮可见）
  useEffect(() => {
    if (!spec) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (activeSubmenu && !manual) {
          clearSubmenuTimer();
          setHighlightedId(activeSubmenu.entry.id);
          setActiveSubmenu(null);
          setSubHighlightedId(null);
          return;
        }
        close(true);
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }
      if (manual) return;

      const inSubmenu = Boolean(activeSubmenu && (subHighlightedId !== null || activeSubmenu.viaKeyboard));

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        const list = inSubmenu ? focusableSubEntries : focusableRootEntries;
        if (!list.length) return;
        event.preventDefault();
        event.stopPropagation();
        const currentId = inSubmenu ? subHighlightedId : highlightedId;
        const currentIdx = list.findIndex(item => item.id === currentId);
        const nextIdx = event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? list.length - 1
            : currentIdx < 0
              ? (event.key === 'ArrowDown' ? 0 : list.length - 1)
              : (currentIdx + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
        const nextItem = list[nextIdx];
        if (!nextItem) return;
        if (inSubmenu) {
          setSubHighlightedId(nextItem.id);
        } else {
          setHighlightedId(nextItem.id);
          if (activeSubmenu && activeSubmenu.entry.id !== nextItem.id) {
            setActiveSubmenu(null);
            setSubHighlightedId(null);
          }
        }
        return;
      }

      if (event.key === 'ArrowRight') {
        if (inSubmenu) return;
        const target = focusableRootEntries.find(item => item.id === highlightedId);
        if (target?.kind === 'submenu') {
          event.preventDefault();
          event.stopPropagation();
          openSubmenuFor(target, true);
        }
        return;
      }

      if (event.key === 'ArrowLeft') {
        if (!activeSubmenu) return;
        event.preventDefault();
        event.stopPropagation();
        clearSubmenuTimer();
        setHighlightedId(activeSubmenu.entry.id);
        setActiveSubmenu(null);
        setSubHighlightedId(null);
        return;
      }

      if (event.key === 'Enter' || event.key === ' ') {
        const list = inSubmenu ? focusableSubEntries : focusableRootEntries;
        const currentId = inSubmenu ? subHighlightedId : highlightedId;
        const hit = list.find(item => item.id === currentId);
        if (!hit) return;
        event.preventDefault();
        event.stopPropagation();
        if (hit.kind === 'submenu') {
          openSubmenuFor(hit, true);
        } else {
          runItem(hit);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    spec,
    manual,
    activeSubmenu,
    highlightedId,
    subHighlightedId,
    focusableRootEntries,
    focusableSubEntries,
    openSubmenuFor,
    runItem,
    close,
    clearSubmenuTimer
  ]);

  const handleRootItemMouseMove = useCallback((entry: ContextMenuItemEntry | ContextMenuSubmenuEntry, event: React.MouseEvent) => {
    const current: ContextMenuPoint = { x: event.clientX, y: event.clientY };
    const previous = prevPointerRef.current;
    prevPointerRef.current = current;

    if (entry.kind === 'submenu' && !entry.disabled) {
      clearSubmenuTimer();
      setHighlightedId(entry.id);
      if (activeSubmenu?.entry.id !== entry.id) {
        openSubmenuFor(entry, false);
      }
      return;
    }

    if (activeSubmenu && activeSubmenu.entry.id !== entry.id) {
      const submenuRect = submenuRef.current?.getBoundingClientRect() ?? null;
      if (isMovingTowardSubmenu(current, previous, submenuRect, submenuPosition.side)) {
        // 光标正沿安全三角走廊斜向移入子菜单：仅延后 120ms，防止意外切走或关闭子菜单。
        clearSubmenuTimer();
        submenuTimerRef.current = window.setTimeout(() => {
          setActiveSubmenu(null);
          setSubHighlightedId(null);
          setHighlightedId(entry.disabled ? null : entry.id);
        }, SUBMENU_CLOSE_DELAY_MS);
        return;
      }
      clearSubmenuTimer();
      setActiveSubmenu(null);
      setSubHighlightedId(null);
    }

    setHighlightedId(entry.disabled ? null : entry.id);
  }, [activeSubmenu, submenuPosition.side, clearSubmenuTimer, openSubmenuFor]);

  const renderEntry = (entry: ContextMenuEntry, index: number, isSubmenuLevel: boolean) => {
    if (entry.kind === 'separator') {
      return (
        <div
          key={entry.id ?? `sep-${index}`}
          role="separator"
          className="my-1 border-t border-zinc-100"
        />
      );
    }
    if (entry.kind === 'header') {
      return (
        <div
          key={entry.id}
          className={`truncate px-2.5 py-1 text-[11px] leading-4 text-zinc-400 ${entry.mono ? 'font-mono' : ''}`}
        >
          {entry.text}
        </div>
      );
    }
    if (entry.kind === 'custom') {
      return (
        <div key={entry.id} className="mb-0.5">
          {entry.render({ close: () => close(false) })}
        </div>
      );
    }

    const Icon = entry.icon;
    const isSubmenuEntry = entry.kind === 'submenu';
    const isOpenSubmenu = isSubmenuEntry && activeSubmenu?.entry.id === entry.id;
    const isHighlighted = isSubmenuLevel
      ? subHighlightedId === entry.id
      : (highlightedId === entry.id || isOpenSubmenu);
    const danger = entry.kind === 'item' && Boolean(entry.danger);
    const disabled = Boolean(entry.disabled);

    const button = (
      <button
        key={entry.id}
        ref={el => {
          if (!isSubmenuLevel) {
            if (el) itemRefs.current.set(entry.id, el);
            else itemRefs.current.delete(entry.id);
          }
        }}
        type="button"
        role="menuitem"
        tabIndex={-1}
        disabled={disabled}
        aria-disabled={disabled || undefined}
        aria-haspopup={isSubmenuEntry ? 'menu' : undefined}
        aria-expanded={isSubmenuEntry ? isOpenSubmenu : undefined}
        data-testid={entry.testId}
        data-highlighted={isHighlighted && !disabled ? 'true' : undefined}
        data-submenu-open={isOpenSubmenu ? 'true' : undefined}
        onMouseDown={event => event.preventDefault()}
        onMouseEnter={event => {
          if (isSubmenuLevel) {
            clearSubmenuTimer();
            setSubHighlightedId(disabled ? null : entry.id);
          } else {
            handleRootItemMouseMove(entry, event);
          }
        }}
        onMouseMove={event => {
          if (!isSubmenuLevel) {
            handleRootItemMouseMove(entry, event);
          }
        }}
        onClick={() => {
          if (disabled) return;
          if (isSubmenuEntry) {
            openSubmenuFor(entry, false);
          } else {
            runItem(entry);
          }
        }}
        className={`flex h-[30px] w-full select-none items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] outline-none transition-colors ${
          disabled
            ? 'cursor-not-allowed text-zinc-500 opacity-40'
            : danger
              ? 'text-red-600 data-[highlighted=true]:bg-red-50 data-[highlighted=true]:text-red-600'
              : 'text-zinc-700 data-[highlighted=true]:bg-zinc-100 data-[highlighted=true]:text-zinc-900'
        }`}
      >
        {Icon && (
          <Icon
            size={14}
            strokeWidth={1.8}
            className={`shrink-0 ${
              entry.iconClassName
                ? entry.iconClassName
                : danger
                  ? 'text-red-500'
                  : 'text-zinc-500'
            }`}
          />
        )}
        <span className="min-w-0 flex-1 truncate">{entry.label}</span>
        {entry.kind === 'item' && entry.hint && (
          <span className="ml-auto shrink-0 pl-3 text-[11px] text-zinc-400">{entry.hint}</span>
        )}
        {entry.kind === 'item' && entry.shortcut && (
          <span className="ml-auto shrink-0 pl-4 font-mono text-[11px] tabular-nums text-zinc-400">
            {entry.shortcut}
          </span>
        )}
        {isSubmenuEntry && (
          <ChevronRight size={13} className="ml-auto shrink-0 text-zinc-400" aria-hidden="true" />
        )}
      </button>
    );

    if (disabled && entry.disabledReason) {
      return (
        <HoverTooltip key={entry.id} content={entry.disabledReason} side="right">
          <div className="w-full">{button}</div>
        </HoverTooltip>
      );
    }

    return button;
  };

  if (typeof document === 'undefined') return null;

  const open = Boolean(spec && normalizedEntries.length > 0);
  const activeSpec = spec;

  return createPortal(
    <>
      <ExitGate open={open} ms={120}>
        {activeSpec && (
          <div
            ref={rootRef}
            role="menu"
            aria-label={activeSpec.ariaLabel}
            data-agentdock-context-menu="root"
            data-testid={activeSpec.testId ?? 'global-context-menu'}
            data-placement={placementAttr(position)}
            style={{
              top: position.top,
              left: position.left,
              ...(activeSpec.width ? { width: activeSpec.width } : {})
            }}
            onMouseDown={event => {
              // 允许在手动复制 textarea 内拖选文本，其余区域阻止默认焦点转移。
              if (event.target instanceof HTMLTextAreaElement) return;
              event.preventDefault();
            }}
            onMouseLeave={() => {
              if (!activeSubmenu) {
                setHighlightedId(null);
                return;
              }
              clearSubmenuTimer();
              submenuTimerRef.current = window.setTimeout(() => {
                setActiveSubmenu(null);
                setSubHighlightedId(null);
              }, SUBMENU_CLOSE_DELAY_MS);
            }}
            onContextMenu={event => {
              event.preventDefault();
              event.stopPropagation();
            }}
            className={`ui-popover ui-context-menu fixed z-[10020] max-h-[calc(100dvh-16px)] min-w-[212px] max-w-[276px] overflow-y-auto rounded-xl border border-zinc-200 bg-elevated p-1.5 ${
              position.flippedVertically ? 'ui-popover-up' : ''
            }`}
          >
            {normalizedEntries.map((entry, idx) => renderEntry(entry, idx, false))}

            {manual && (
              <div className="mt-1 border-t border-zinc-100 px-1 pb-1 pt-2">
                <div className="mb-1.5 text-[12px] text-red-600">
                  {manual.label}
                  {L('失败，请手动复制：', ' failed. Copy manually:')}
                </div>
                <textarea
                  ref={manualRef}
                  readOnly
                  value={manual.value}
                  rows={4}
                  aria-label={L(
                    `手动复制${manual.label.replace(/^复制/, '')}`,
                    `Copy ${manual.label.replace(/^Copy\s+/i, '')} manually`
                  )}
                  className="w-full resize-none rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1.5 font-mono text-[12px] leading-4 text-zinc-700 outline-none"
                />
              </div>
            )}
          </div>
        )}
      </ExitGate>

      {open && activeSubmenu && (
        <div
          ref={submenuRef}
          role="menu"
          aria-label={activeSubmenu.entry.label}
          data-agentdock-context-menu="submenu"
          data-testid={activeSubmenu.entry.testId ? `${activeSubmenu.entry.testId}-panel` : 'global-context-submenu'}
          data-side={submenuPosition.side}
          style={{
            top: submenuPosition.top,
            left: submenuPosition.left
          }}
          onMouseDown={event => event.preventDefault()}
          onMouseEnter={() => {
            clearSubmenuTimer();
            setHighlightedId(activeSubmenu.entry.id);
          }}
          onMouseLeave={() => {
            setSubHighlightedId(null);
            clearSubmenuTimer();
            submenuTimerRef.current = window.setTimeout(() => {
              setActiveSubmenu(null);
              setSubHighlightedId(null);
            }, SUBMENU_CLOSE_DELAY_MS);
          }}
          onContextMenu={event => {
            event.preventDefault();
            event.stopPropagation();
          }}
          className="ui-popover ui-context-menu fixed z-[10021] max-h-[calc(100dvh-16px)] min-w-[204px] max-w-[268px] overflow-y-auto rounded-xl border border-zinc-200 bg-elevated p-1.5"
        >
          {activeSubmenu.entry.entries.map((entry, idx) => renderEntry(entry, idx, true))}
        </div>
      )}
    </>,
    document.body
  );
}
