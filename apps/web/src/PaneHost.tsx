import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocalStorageState } from 'ahooks';
import { BookOpen, ChevronRight, Folder, PanelRight, ScrollText, Terminal as TerminalIcon, X } from 'lucide-react';
import { HoverTooltip } from './HoverTooltip';
import { KittenGlyph } from './KittenGlyph';
import { paneTypeOptions } from './PaneTypeMenu';
import type { PaneTab, PaneTabAttention } from './store';
import type { Shortcut } from './useShortcuts';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { bi, useBi, useLocale } from './i18n';

export const PANE_MIN_WIDTH = 320;
export const PANE_MAX_WIDTH = 900;
export const PANE_DEFAULT_WIDTH = 480;
/** 桌面并排分栏时主会话保留的最小舒适宽度；不足时自动切为右侧叠加抽屉，避免把主会话挤碎或把副屏顶出视口。 */
export const PRIMARY_MIN_SPLIT_WIDTH = 480;
/** 主区域可容纳「主会话 + 副屏」并排的最小宽度（480 + 380 = 860，兼顾 1080px 立屏收起侧栏后可并排、展开侧栏时自动叠加）。 */
export const MIN_MAIN_WIDTH_FOR_SPLIT = 860;
const OVERLAY_FULL_THRESHOLD = 520;
const OVERLAY_SIDE_GUTTER = 48;

const MIN_WIDTH = PANE_MIN_WIDTH;
const MAX_WIDTH = PANE_MAX_WIDTH;
const DEFAULT_WIDTH = PANE_DEFAULT_WIDTH;

/** 副屏宽度独立记忆。 */
const widthStorageKey = 'agentdock:pane-host-width';

export function clampPaneWidth(width: number | undefined, maxWidth: number = MAX_WIDTH): number {
  const effectiveMax = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(maxWidth)));
  if (typeof width !== 'number' || !Number.isFinite(width)) return Math.min(effectiveMax, DEFAULT_WIDTH);
  return Math.min(effectiveMax, Math.max(MIN_WIDTH, width));
}

export interface PaneLayoutResult {
  mode: 'docked' | 'overlay';
  /** 实际渲染宽度（px）；'full' 表示占满整个主容器（如 390px 手机端或 768px 窄立屏主区）。 */
  width: number | 'full';
  /** 当前容器尺寸下允许拖拽到的安全上限（px）。 */
  maxWidth: number;
}

/**
 * 根据记忆宽度与主区域实测宽度决策副屏排布：
 * - 宽屏（containerWidth >= 860）：与主会话并排停靠，同时动态封顶为 containerWidth - 440，
 *   防止大屏记忆的 900px 宽度切回窄屏/立屏后把副屏和右上角关闭按钮顶出屏幕；
 * - 窄屏 / 立屏（containerWidth < 860）：自动切换为右侧叠加抽屉（< 520 占满主区，>= 520 保留左侧遮罩间隙），
 *   主会话不被挤坏，关闭按钮始终位于可见视口内且支持遮罩/Esc 关闭。
 */
export function resolvePaneLayout(
  savedWidth: number | undefined,
  containerWidth: number | undefined
): PaneLayoutResult {
  const preferred = clampPaneWidth(savedWidth);
  if (typeof containerWidth !== 'number' || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return { mode: 'docked', width: preferred, maxWidth: MAX_WIDTH };
  }
  if (containerWidth >= MIN_MAIN_WIDTH_FOR_SPLIT) {
    const maxDocked = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.floor(containerWidth - PRIMARY_MIN_SPLIT_WIDTH)));
    return {
      mode: 'docked',
      width: Math.min(preferred, maxDocked),
      maxWidth: maxDocked
    };
  }
  if (containerWidth < OVERLAY_FULL_THRESHOLD) {
    return { mode: 'overlay', width: 'full', maxWidth: Math.floor(containerWidth) };
  }
  const maxOverlay = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.floor(containerWidth - OVERLAY_SIDE_GUTTER)));
  return {
    mode: 'overlay',
    width: Math.min(preferred, maxOverlay),
    maxWidth: maxOverlay
  };
}

type ResizeEventTarget = {
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
};

/**
 * 绑定桌面端副屏左缘拖拽调宽的全局监听：
 * - pointermove：左移变宽、右移变窄并钳制在 [MIN_WIDTH, maxWidth]；
 * - pointerup / pointercancel / window blur：任意一种结束或失焦都立即退出拖拽态并清理监听；
 * - 拖拽期间锁定 body 的 userSelect 与 col-resize 光标，避免划过主会话/副屏时误选正文。
 */
export function bindPaneResizeListeners({
  doc,
  win,
  startX,
  startWidth,
  maxWidth = MAX_WIDTH,
  onResize,
  onEnd,
  bodyStyle
}: {
  doc: ResizeEventTarget;
  win: ResizeEventTarget;
  startX: number;
  startWidth: number;
  maxWidth?: number;
  onResize(nextWidth: number): void;
  onEnd(): void;
  bodyStyle?: { userSelect: string; cursor: string };
}): () => void {
  let active = true;
  const prevUserSelect = bodyStyle?.userSelect;
  const prevCursor = bodyStyle?.cursor;
  if (bodyStyle) {
    bodyStyle.userSelect = 'none';
    bodyStyle.cursor = 'col-resize';
  }
  const onPointerMove = (event: { clientX: number }) => {
    if (!active) return;
    // 拖的是左缘：鼠标左移应当变宽。
    onResize(clampPaneWidth(startWidth + (startX - event.clientX), maxWidth));
  };
  const finish = () => {
    if (!active) return;
    active = false;
    onEnd();
  };
  doc.addEventListener('pointermove', onPointerMove);
  doc.addEventListener('pointerup', finish);
  doc.addEventListener('pointercancel', finish);
  win.addEventListener('blur', finish);
  return () => {
    active = false;
    doc.removeEventListener('pointermove', onPointerMove);
    doc.removeEventListener('pointerup', finish);
    doc.removeEventListener('pointercancel', finish);
    win.removeEventListener('blur', finish);
    if (bodyStyle) {
      bodyStyle.userSelect = prevUserSelect ?? '';
      bodyStyle.cursor = prevCursor ?? '';
    }
  };
}

const paneDescription = (kind: PaneTab['kind'], locale?: Locale): string => {
  if (kind === 'session') return bi("查看会话内容", "View session content", locale);
  if (kind === 'terminal') return bi("在当前工作目录运行命令", "Run commands in the workspace directory", locale);
  if (kind === 'side-chat') return bi("新建对话，与主会话并排协作", "Open a side chat alongside this session", locale);
  if (kind === 'paper') return bi("阅读 PDF 文档，划词翻译/解释并自动保存 Zotero 风格批注", "Read PDFs with hover translate/explain and Zotero-style notes", locale);
  if (kind === 'files') return bi("浏览和预览工作目录里的文件", "Browse and preview workspace files", locale);
  return bi("查看完整输出与运行细节", "Inspect full output and raw execution logs", locale);
};

export const PANE_ATTENTION_DURATION_MS = 950;

export const paneTabIcon = (kind: PaneTab['kind'], size = 12): ReactNode => {
  if (kind === 'terminal') return <TerminalIcon size={size}/>;
  if (kind === 'files') return <Folder size={size}/>;
  if (kind === 'paper') return <BookOpen size={size}/>;
  if (kind === 'side-chat') return <KittenGlyph size={size}/>;
  if (kind === 'raw') return <ScrollText size={size}/>;
  return null;
};

/**
 * 右栏多标签面板区。
 *
 * 两处关键机制：
 * - 左缘拖拽调宽（localStorage 记忆），lg 以上与主区并排、lg 以下全屏覆盖；
 * - **各标签内容常驻挂载、仅 hidden 切换**——终端切走再切回不能丢 xterm 画面与 ws 连接，
 *   这是硬约束，不是优化。
 *
 * 标签按主会话显示；其他会话的标签保持挂载，切回时恢复现场。
 */
export function PaneHost({ tabs, mountedTabs, activeTabId, attentionTab, onClearAttention, visible, containerWidth, shortcuts, acceptsDrop = false, onDropSession, onActivate, onClose, onAdd, onPick, onHide, children }: {
  tabs: PaneTab[];
  mountedTabs: PaneTab[];
  activeTabId?: string;
  /** 单例标签已激活时被再次触发的短暂视觉高亮信号。 */
  attentionTab?: PaneTabAttention;
  onClearAttention?(nonce: number): void;
  visible: boolean;
  /** 主区域（main）实测可用宽度，用于动态决定停靠分栏或叠加抽屉，并封顶安全宽度。 */
  containerWidth?: number;
  shortcuts: Shortcut[];
  /** 正在被拖进副屏的会话：为真时整块面板区变成落点。载荷在 App 上，这里只需要知道「有没有」。 */
  acceptsDrop?: boolean;
  onDropSession(): void;
  onActivate(id: string): void;
  onClose(id: string): void;
  onAdd(anchor?: HTMLElement): void;
  onPick(kind: PaneTab['kind']): void;
  onHide(): void;
  children: Record<string, ReactNode>;
}) {
  const L = useBi();
  const locale = useLocale();
  const [width, setWidth] = useLocalStorageState<number>(widthStorageKey, { defaultValue: DEFAULT_WIDTH });
  const [dragging, setDragging] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const startX = useRef(0);
  const startWidth = useRef(0);

  const layout = resolvePaneLayout(width, containerWidth);
  const isOverlay = layout.mode === 'overlay';
  const isFullOverlay = isOverlay && layout.width === 'full';
  const effectiveNumericWidth = typeof layout.width === 'number' ? layout.width : layout.maxWidth;
  const activeDragging = dragging && visible && !isFullOverlay;

  useEffect(() => {
    if ((!visible || isFullOverlay) && dragging) setDragging(false);
  }, [visible, isFullOverlay, dragging]);

  // 单例面板在已打开且激活态被再次触发时：滚入对应标签，并在短暂反馈窗结束后自动清零，避免重开副屏误回放。
  useEffect(() => {
    if (!attentionTab) return;
    if (visible) {
      tabRefs.current[attentionTab.tabId]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    const timer = window.setTimeout(() => {
      onClearAttention?.(attentionTab.nonce);
    }, PANE_ATTENTION_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [attentionTab, visible, onClearAttention]);

  useEffect(() => {
    if (!activeDragging) return;
    return bindPaneResizeListeners({
      doc: document,
      win: window,
      startX: startX.current,
      startWidth: startWidth.current,
      maxWidth: layout.maxWidth,
      onResize: setWidth,
      onEnd: () => setDragging(false),
      bodyStyle: document.body?.style
    });
  }, [activeDragging, layout.maxWidth, setWidth]);

  // 窄屏/立屏叠加抽屉态支持 Esc 顺畅关闭；避免抢占终端（如 vim）、弹层菜单、模态对话框或输入框的 Esc。
  useEffect(() => {
    if (!visible || !isOverlay) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest('.xterm, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], input, textarea, [contenteditable="true"]')) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')) return;
      event.preventDefault();
      onHide();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visible, isOverlay, onHide]);

  const panelPositionClass = isOverlay
    ? isFullOverlay
      ? 'absolute inset-0 z-30 w-full shadow-none'
      : 'absolute inset-y-0 right-0 z-30 w-[var(--pane-w)] border-l border-zinc-200 shadow-[-16px_0_44px_rgba(24,24,27,.16)]'
    : 'fixed inset-0 z-30 border-l border-zinc-200 shadow-[-12px_0_36px_rgba(24,24,27,.1)] lg:relative lg:inset-auto lg:z-auto lg:w-[var(--pane-w)] lg:shrink-0 lg:shadow-none';

  const resizeHandleVisibilityClass = isOverlay
    ? isFullOverlay ? 'hidden' : 'block'
    : 'hidden lg:block';

  return <>
    {visible && isOverlay && (
      <button
        type="button"
        data-testid="pane-host-backdrop"
        aria-label={L("隐藏副屏", "Hide Side Pane")}
        onClick={onHide}
        className="absolute inset-0 z-[29] bg-scrim/20 backdrop-blur-[1px] transition-opacity"
      />
    )}
    <div
      data-pane-host=""
      data-pane-mode={layout.mode}
      className={`ui-side-panel min-h-0 max-w-full flex-col overflow-hidden bg-white ${panelPositionClass} ${visible ? 'flex' : 'hidden'}`}
      style={{ ['--pane-w' as string]: `${effectiveNumericWidth}px` }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={L("拖拽调整宽度", "Drag to resize")}
        data-pane-resize-handle=""
        onPointerDown={event => {
          if (event.button !== 0 || isFullOverlay) return;
          event.preventDefault();
          startX.current = event.clientX;
          startWidth.current = effectiveNumericWidth;
          setDragging(true);
        }}
        className={`absolute inset-y-0 left-0 z-20 w-2 -translate-x-1/2 cursor-col-resize touch-none transition-colors hover:bg-blue-400/30 ${resizeHandleVisibilityClass} ${activeDragging ? 'bg-blue-400/40' : 'bg-transparent'}`}
        title={L("拖拽调整宽度", "Drag to resize")}
      />

      <div
        className={`flex shrink-0 items-center gap-0.5 overflow-hidden border-b border-zinc-200 px-1.5 ${
          isFullOverlay ? 'min-h-11 pt-[env(safe-area-inset-top)] md:h-9 md:min-h-0 md:pt-0' : 'h-9'
        }`}
      >
        <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {tabs.length === 0 && <span className="truncate pl-2 text-[12px] font-medium text-zinc-500">{L("副屏", "Side Pane")}</span>}
          {tabs.map(tab => {
            const isTabAttention = visible && attentionTab?.tabId === tab.id;
            return <div
              key={tab.id}
              ref={el => {
                if (el) tabRefs.current[tab.id] = el;
                else delete tabRefs.current[tab.id];
              }}
              data-pane-tab-id={tab.id}
              data-pane-tab-kind={tab.kind}
              data-pane-tab-attention={isTabAttention ? 'true' : undefined}
              className={`group relative flex h-7 min-w-0 max-w-[180px] shrink-0 items-center rounded-md pl-2 pr-0.5 text-[12px] font-medium transition-colors ${activeTabId === tab.id ? 'bg-zinc-900 text-white' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'}`}
            >
              <button type="button" onClick={() => onActivate(tab.id)} title={tab.title} className="flex min-w-0 flex-1 items-center gap-1.5">
                {paneTabIcon(tab.kind)}
                <span className="min-w-0 truncate">{tab.title}</span>
              </button>
              <HoverTooltip content={L(`关闭 ${tab.title ?? '面板'}`, `Close ${tab.title ?? 'Panel'}`)}><button type="button" onClick={() => onClose(tab.id)} aria-label={L(`关闭 ${tab.title ?? '面板'}`, `Close ${tab.title ?? 'Panel'}`)} className={`grid h-5 w-5 shrink-0 place-items-center rounded transition-opacity ${activeTabId === tab.id ? 'text-white/60 hover:bg-white/15 hover:text-white' : 'text-zinc-400 opacity-0 hover:bg-zinc-200 hover:text-zinc-800 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100'}`}><X size={11}/></button></HoverTooltip>
              {isTabAttention && (
                <span
                  key={attentionTab.nonce}
                  aria-hidden="true"
                  data-testid="pane-tab-attention-ring"
                  className="ui-pane-tab-attention pointer-events-none absolute inset-0 rounded-md"
                />
              )}
            </div>;
          })}
        </div>
        {tabs.length > 0 && <HoverTooltip content={L("新建面板（终端 / 侧边聊天 / 阅读模式 / 文件 / 原始日志）", "New panel (Terminal / Side Chat / Reading Mode / Files / Raw Logs)")}><button ref={addButtonRef} type="button" data-testid="pane-host-add-btn" onClick={() => onAdd(addButtonRef.current ?? undefined)} aria-label={L("新建面板", "New Panel")} className="ml-auto grid h-8 w-8 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 md:h-7 md:w-7"><PlusGlyph/></button></HoverTooltip>}
        <HoverTooltip content={isOverlay ? L("隐藏副屏（Esc）", "Hide Side Pane (Esc)") : L("隐藏副屏", "Hide Side Pane")}><button type="button" data-testid="pane-host-hide-btn" onClick={onHide} aria-label={L("隐藏副屏", "Hide Side Pane")} className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 md:h-7 md:w-7"><X size={14}/></button></HoverTooltip>
      </div>

      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
        {tabs.length === 0 && <div className="absolute inset-0 overflow-y-auto px-5 py-8 pb-[max(2rem,env(safe-area-inset-bottom))]">
          <div className="mx-auto flex min-h-full w-full max-w-[380px] flex-col justify-center">
            <div className="mb-8 text-center">
              <span className="mx-auto mb-4 grid h-10 w-10 place-items-center rounded-xl border border-zinc-200 bg-zinc-50 text-zinc-600"><PanelRight size={19} strokeWidth={1.7}/></span>
              <h2 className="text-[15px] font-semibold text-zinc-900">{L("把需要的工具放在右边", "Keep tools side by side")}</h2>
              <p className="mt-1.5 text-[12px] leading-5 text-zinc-500">{L("选择一个面板，和当前会话并排使用。", "Pick a panel to open alongside the current session.")}</p>
            </div>
            {([
              { id: 'work' as const, title: L("继续工作", "Continue") },
              { id: 'context' as const, title: L("查看上下文", "View Context") }
            ]).map((group, groupIndex) => <section key={group.id} className={groupIndex === 0 ? '' : 'mt-6'}>
              <h3 className="mb-2 px-1 text-[12px] font-semibold tracking-[.12em] text-zinc-400">{group.title}</h3>
              <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-[0_2px_8px_rgba(24,24,27,.03)]">
                {paneTypeOptions(shortcuts, { locale }).filter(option => option.group === group.id).map((option, index) => <button key={option.kind} type="button" onClick={() => onPick(option.kind)} className={`group flex w-full items-center gap-3 px-3.5 py-3 text-left transition-colors hover:bg-zinc-50 focus-visible:relative focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 ${index > 0 ? 'border-t border-zinc-100' : ''}`}>
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-zinc-100 bg-zinc-50 text-zinc-600">{paneTabIcon(option.kind, 17)}</span>
                  <span className="min-w-0 flex-1"><span className="block text-[12px] font-medium text-zinc-800">{option.label}</span><span className="mt-0.5 block text-[12px] leading-4 text-zinc-400">{paneDescription(option.kind, locale)}</span></span>
                  {option.shortcut && <span className="shrink-0 font-mono text-[12px] text-zinc-400">{option.shortcut.label}</span>}
                  <ChevronRight size={13} className="shrink-0 text-zinc-300 transition-colors group-hover:text-zinc-500"/>
                </button>)}
              </div>
            </section>)}
          </div>
        </div>}
        {/* 常驻挂载 + hidden 切换：终端靠这条活着，不能改成条件渲染。 */}
        {mountedTabs.map(tab => {
          const isVisibleTab = tabs.includes(tab) && activeTabId === tab.id;
          const isBodyAttention = visible && isVisibleTab && attentionTab?.tabId === tab.id;
          return <div key={tab.id} className={`absolute inset-0 min-w-0 overflow-hidden ${isVisibleTab ? '' : 'hidden'}`}>
            {children[tab.id]}
            {isBodyAttention && (
              <span
                key={attentionTab.nonce}
                aria-hidden="true"
                data-testid="pane-body-attention-ring"
                className="ui-pane-body-attention pointer-events-none absolute inset-0 z-10"
              />
            )}
          </div>;
        })}
        {/* 落点铺在内容区之上（不是整个面板）：拖拽时标签栏仍可点。onDragOver 必须 preventDefault 才收得到 drop。 */}
        {acceptsDrop && <div onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); onDropSession(); }} className="absolute inset-0 z-20 grid place-items-center border-2 border-dashed border-zinc-400 bg-zinc-900/5">
          <span className="rounded-lg bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 shadow-[0_2px_8px_rgba(24,24,27,.08)]">{L("放到这里，在副屏打开", "Drop here to open in Side Pane")}</span>
        </div>}
      </div>
    </div>
  </>;
}

/**
 * 窄桌面/立屏下限制左栏实际占宽（保留用户 localStorage 偏好，仅按当前视口封顶至 36%），
 * 防止大屏拖宽到 480px 的侧栏在 768px/900px/1080px 立屏上挤爆主区与副屏。
 */
export function clampSidebarWidthForViewport(
  savedWidth: number | undefined,
  viewportWidth: number | undefined
): number {
  const preferred = Math.min(480, Math.max(200, typeof savedWidth === 'number' && Number.isFinite(savedWidth) ? savedWidth : 268));
  if (typeof viewportWidth !== 'number' || !Number.isFinite(viewportWidth) || viewportWidth <= 0) return preferred;
  const maxForViewport = Math.max(200, Math.floor(viewportWidth * 0.36));
  return Math.min(preferred, maxForViewport);
}

/** 内联的加号，避免为一个字形再引一个图标名。 */
function PlusGlyph() {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 5v14M5 12h14"/></svg>;
}
