import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import type { Agent, Session } from './api';
import { SessionHoverCard } from './SessionHoverCard';
import {
  computeHoverBridgeRect,
  createHoverGraceController,
  HOVER_CLOSE_GRACE_MS,
  type HoverGraceController,
  type HoverRect
} from './hover-bridge';

const OPEN_DELAY_MS = 120;
const SKIP_DELAY_WINDOW_MS = 300;
const SIDE_OFFSET_PX = 8;
const VIEWPORT_PADDING_PX = 8;
const DEFAULT_CARD_WIDTH_PX = 340;
const DEFAULT_CARD_HEIGHT_PX = 200;

interface SidebarSessionHoverState {
  sessionId: string | null;
  anchorRect: HoverRect | null;
  open: boolean;
  enterRow(sessionId: string, anchor: HTMLElement): void;
  leaveRow(sessionId: string): void;
  enterCard(): void;
  leaveCard(): void;
  dismiss(): void;
}

let openTimer: ReturnType<typeof setTimeout> | undefined;
let lastClosedAt = 0;
let graceController: HoverGraceController | undefined;

function clearOpenTimer() {
  if (openTimer !== undefined) {
    clearTimeout(openTimer);
    openTimer = undefined;
  }
}

function readRect(el: HTMLElement): HoverRect {
  const rect = el.getBoundingClientRect();
  const asideRight = el.closest('aside')?.getBoundingClientRect().right;
  return {
    left: rect.left,
    right: asideRight !== undefined ? Math.max(rect.right, asideRight) : rect.right,
    top: rect.top,
    bottom: rect.bottom
  };
}

function ensureGraceController(closeNow: () => void): HoverGraceController {
  if (!graceController) {
    graceController = createHoverGraceController({
      closeDelayMs: HOVER_CLOSE_GRACE_MS,
      onClose: closeNow
    });
  }
  return graceController;
}

/**
 * 侧栏会话行单一共享 hover 卡片状态库（Issue #151）：
 * - 全侧栏仅维护 1 份悬浮状态，避免每个 SessionRow 挂载 Radix Tooltip Root/Trigger/Portal；
 * - hover 切换零触发 App 或 SessionRow 重渲染；
 * - 复用公共 hover-bridge 原语（透明桥接 + 220ms 关闭宽限），确保卡片永不被滚动容器 overflow 裁切且移入零死区。
 */
export const useSidebarSessionHoverStore = create<SidebarSessionHoverState>((set, get) => {
  const closeNow = () => {
    clearOpenTimer();
    const wasOpen = get().open;
    if (wasOpen) lastClosedAt = Date.now();
    set(state => (state.sessionId === null && !state.open ? state : { sessionId: null, anchorRect: null, open: false }));
  };

  return {
    sessionId: null,
    anchorRect: null,
    open: false,

    enterRow(sessionId, anchor) {
      const grace = ensureGraceController(closeNow);
      grace.cancel();
      clearOpenTimer();
      const rect = readRect(anchor);
      if (rect.right <= rect.left || rect.bottom <= rect.top) return;

      const current = get();
      const skipDelay = current.open || Date.now() - lastClosedAt < SKIP_DELAY_WINDOW_MS;
      if (skipDelay) {
        set({ sessionId, anchorRect: rect, open: true });
        return;
      }

      set({ sessionId, anchorRect: rect, open: false });
      openTimer = setTimeout(() => {
        openTimer = undefined;
        if (get().sessionId !== sessionId) return;
        const fresh = anchor.isConnected ? readRect(anchor) : rect;
        if (fresh.right <= fresh.left || fresh.bottom <= fresh.top) {
          closeNow();
          return;
        }
        set({ sessionId, anchorRect: fresh, open: true });
      }, OPEN_DELAY_MS);
    },

    leaveRow(sessionId) {
      clearOpenTimer();
      const current = get();
      if (current.sessionId !== sessionId) return;
      if (!current.open) {
        set({ sessionId: null, anchorRect: null, open: false });
        return;
      }
      ensureGraceController(closeNow).scheduleClose();
    },

    enterCard() {
      clearOpenTimer();
      ensureGraceController(closeNow).enterTarget();
    },

    leaveCard() {
      ensureGraceController(closeNow).leaveTarget();
    },

    dismiss() {
      clearOpenTimer();
      graceController?.dispose();
      graceController = undefined;
      if (get().open) lastClosedAt = Date.now();
      set(state => (state.sessionId === null && !state.open ? state : { sessionId: null, anchorRect: null, open: false }));
    }
  };
});

export interface HoverCardPosition {
  readonly left: number;
  readonly top: number;
  readonly side: 'right' | 'left';
}

/** 计算 hover 卡片固定定位坐标（优先右侧、空间不足翻左、垂直夹回视口防止上下裁切）。 */
export function computeSessionHoverCardPosition(input: {
  anchorRect: HoverRect;
  cardWidth: number;
  cardHeight: number;
  viewportWidth: number;
  viewportHeight: number;
}): HoverCardPosition {
  const { anchorRect, cardWidth, cardHeight, viewportWidth, viewportHeight } = input;
  const rightCandidate = anchorRect.right + SIDE_OFFSET_PX;
  const fitsRight = rightCandidate + cardWidth + VIEWPORT_PADDING_PX <= viewportWidth;
  const leftCandidate = anchorRect.left - SIDE_OFFSET_PX - cardWidth;
  const side: 'right' | 'left' = fitsRight || leftCandidate < VIEWPORT_PADDING_PX ? 'right' : 'left';
  const rawLeft = side === 'right' ? rightCandidate : leftCandidate;
  const left = Math.round(
    Math.max(VIEWPORT_PADDING_PX, Math.min(rawLeft, Math.max(VIEWPORT_PADDING_PX, viewportWidth - cardWidth - VIEWPORT_PADDING_PX)))
  );
  const maxTop = Math.max(VIEWPORT_PADDING_PX, viewportHeight - cardHeight - VIEWPORT_PADDING_PX);
  const top = Math.round(Math.max(VIEWPORT_PADDING_PX, Math.min(anchorRect.top, maxTop)));
  return { left, top, side };
}

/**
 * 侧栏全局唯一 SessionHoverCard Portal 宿主。
 * 渲染到 `document.body`，脱离一切 `overflow-y-auto` / `overflow-hidden` 滚动裁切层。
 */
export function SidebarSessionHoverOverlay({
  resolveMeta
}: {
  resolveMeta(sessionId: string): {
    session: Session;
    agent?: Agent;
    botName?: string;
    parentLabel?: string;
  } | undefined;
}) {
  const sessionId = useSidebarSessionHoverStore(state => state.sessionId);
  const anchorRect = useSidebarSessionHoverStore(state => state.anchorRect);
  const open = useSidebarSessionHoverStore(state => state.open);
  const cardRef = useRef<HTMLDivElement>(null);
  const [cardSize, setCardSize] = useState({ width: DEFAULT_CARD_WIDTH_PX, height: DEFAULT_CARD_HEIGHT_PX });

  const meta = open && sessionId ? resolveMeta(sessionId) : undefined;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') useSidebarSessionHoverStore.getState().dismiss();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && cardRef.current?.contains(target)) return;
      useSidebarSessionHoverStore.getState().dismiss();
    };
    const onWindowBlur = () => useSidebarSessionHoverStore.getState().dismiss();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [open]);

  useEffect(() => {
    if (open && sessionId && !meta) {
      useSidebarSessionHoverStore.getState().dismiss();
    }
  }, [open, sessionId, meta]);

  useLayoutEffect(() => {
    if (!open || !meta || !cardRef.current) return;
    const rect = cardRef.current.getBoundingClientRect();
    const width = Math.ceil(rect.width);
    const height = Math.ceil(rect.height);
    if (width > 0 && height > 0) {
      setCardSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }));
    }
  }, [open, meta, sessionId]);

  if (!open || !meta || !anchorRect || typeof document === 'undefined') return null;

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
  const pos = computeSessionHoverCardPosition({
    anchorRect,
    cardWidth: cardSize.width,
    cardHeight: cardSize.height,
    viewportWidth,
    viewportHeight
  });
  const cardRect: HoverRect = {
    left: pos.left,
    right: pos.left + cardSize.width,
    top: pos.top,
    bottom: pos.top + cardSize.height
  };
  const bridgeRect = computeHoverBridgeRect(anchorRect, cardRect, { overlapPx: 2, padX: 2, padY: 4 });

  const handleEnter = () => useSidebarSessionHoverStore.getState().enterCard();
  const handleLeave = () => useSidebarSessionHoverStore.getState().leaveCard();

  return createPortal(
    <>
      <div
        aria-hidden="true"
        data-session-hover-bridge=""
        onPointerEnter={handleEnter}
        onPointerLeave={handleLeave}
        style={{
          position: 'fixed',
          left: `${bridgeRect.left}px`,
          top: `${bridgeRect.top}px`,
          width: `${Math.max(1, bridgeRect.right - bridgeRect.left)}px`,
          height: `${Math.max(1, bridgeRect.bottom - bridgeRect.top)}px`,
          zIndex: 10049
        }}
      />
      <div
        ref={cardRef}
        role="tooltip"
        data-testid="sidebar-session-hover-card"
        data-session-id={meta.session.id}
        data-side={pos.side}
        onPointerEnter={handleEnter}
        onPointerLeave={handleLeave}
        style={{
          position: 'fixed',
          left: `${pos.left}px`,
          top: `${pos.top}px`,
          zIndex: 10050
        }}
        className="ui-tooltip"
      >
        <div className="ui-tooltip-surface max-h-[46vh] max-w-[460px] overflow-hidden whitespace-pre-wrap break-words rounded-lg border border-zinc-200 bg-white px-2.5 py-2 text-[12px] leading-5 text-zinc-700 shadow-[0_10px_30px_rgba(24,24,27,.14)]">
          <SessionHoverCard
            session={meta.session}
            agentName={meta.agent?.name ?? meta.session.agentId}
            botName={meta.botName}
            parentLabel={meta.parentLabel}
            now={new Date()}
          />
        </div>
      </div>
    </>,
    document.body
  );
}
