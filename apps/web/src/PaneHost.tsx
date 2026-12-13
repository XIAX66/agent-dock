import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocalStorageState } from 'ahooks';
import { BookOpen, ChevronRight, Folder, PanelRight, ScrollText, Terminal as TerminalIcon, X } from 'lucide-react';
import { HoverTooltip } from './HoverTooltip';
import { KittenGlyph } from './KittenGlyph';
import { paneTypeOptions } from './PaneTypeMenu';
import type { PaneTab } from './store';
import type { Shortcut } from './useShortcuts';
import { bi, useBi } from './i18n';

const MIN_WIDTH = 320;
const MAX_WIDTH = 900;
const DEFAULT_WIDTH = 480;

/** 副屏宽度独立记忆。 */
const widthStorageKey = 'agentdock:pane-host-width';

export function clampPaneWidth(width: number | undefined): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) return DEFAULT_WIDTH;
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width));
}

type ResizeEventTarget = {
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
};

/**
 * 绑定桌面端副屏左缘拖拽调宽的全局监听：
 * - pointermove：左移变宽、右移变窄并钳制在 [MIN_WIDTH, MAX_WIDTH]；
 * - pointerup / pointercancel / window blur：任意一种结束或失焦都立即退出拖拽态并清理监听；
 * - 拖拽期间锁定 body 的 userSelect 与 col-resize 光标，避免划过主会话/副屏时误选正文。
 */
export function bindPaneResizeListeners({
  doc,
  win,
  startX,
  startWidth,
  onResize,
  onEnd,
  bodyStyle
}: {
  doc: ResizeEventTarget;
  win: ResizeEventTarget;
  startX: number;
  startWidth: number;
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
    onResize(clampPaneWidth(startWidth + (startX - event.clientX)));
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

const paneDescriptions: Record<PaneTab['kind'], string> = {
  get session() { return bi("查看会话内容", "View session content"); },
  get terminal() { return bi("在当前工作目录运行命令", "Run commands in the workspace directory"); },
  get 'side-chat'() { return bi("新建对话，与主会话并排协作", "Open a side chat alongside this session"); },
  get paper() { return bi("阅读 PDF 文档，划词翻译/解释并自动保存 Zotero 风格批注", "Read PDFs with hover translate/explain and Zotero-style notes"); },
  get files() { return bi("浏览和预览工作目录里的文件", "Browse and preview workspace files"); },
  get raw() { return bi("查看完整输出与运行细节", "Inspect full output and raw execution logs"); },
};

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
export function PaneHost({ tabs, mountedTabs, activeTabId, visible, shortcuts, acceptsDrop = false, onDropSession, onActivate, onClose, onAdd, onPick, onHide, children }: {
  tabs: PaneTab[];
  mountedTabs: PaneTab[];
  activeTabId?: string;
  visible: boolean;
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
  const [width, setWidth] = useLocalStorageState<number>(widthStorageKey, { defaultValue: DEFAULT_WIDTH });
  const [dragging, setDragging] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const startX = useRef(0);
  const startWidth = useRef(0);

  const clampedWidth = clampPaneWidth(width);
  const activeDragging = dragging && visible;

  useEffect(() => {
    if (!visible && dragging) setDragging(false);
  }, [visible, dragging]);

  useEffect(() => {
    if (!activeDragging) return;
    return bindPaneResizeListeners({
      doc: document,
      win: window,
      startX: startX.current,
      startWidth: startWidth.current,
      onResize: setWidth,
      onEnd: () => setDragging(false),
      bodyStyle: document.body?.style
    });
  }, [activeDragging, setWidth]);

  return <div data-pane-host="" className={`ui-side-panel fixed inset-0 z-30 min-h-0 flex-col border-l border-zinc-200 bg-white shadow-[-12px_0_36px_rgba(24,24,27,.1)] lg:relative lg:inset-auto lg:z-auto lg:w-[var(--pane-w)] lg:shrink-0 lg:shadow-none ${visible ? 'flex' : 'hidden'}`} style={{ ['--pane-w' as string]: `${clampedWidth}px` }}>
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={L("拖拽调整宽度", "Drag to resize")}
      data-pane-resize-handle=""
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault();
        startX.current = event.clientX;
        startWidth.current = clampedWidth;
        setDragging(true);
      }}
      className={`absolute inset-y-0 left-0 z-20 hidden w-2 -translate-x-1/2 cursor-col-resize touch-none transition-colors hover:bg-blue-400/30 lg:block ${activeDragging ? 'bg-blue-400/40' : 'bg-transparent'}`}
      title={L("拖拽调整宽度", "Drag to resize")}
    />

    <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-zinc-200 px-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
        {tabs.length === 0 && <span className="pl-2 text-[12px] font-medium text-zinc-500">{L("副屏", "Side Pane")}</span>}
        {tabs.map(tab => <div key={tab.id} className={`group flex h-7 min-w-0 max-w-[180px] shrink-0 items-center rounded-md pl-2 pr-0.5 text-[12px] font-medium transition-colors ${activeTabId === tab.id ? 'bg-zinc-900 text-white' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'}`}>
          <button type="button" onClick={() => onActivate(tab.id)} title={tab.title} className="flex min-w-0 flex-1 items-center gap-1.5">
            {paneTabIcon(tab.kind)}
            <span className="min-w-0 truncate">{tab.title}</span>
          </button>
          <HoverTooltip content={L(`关闭 ${tab.title ?? '面板'}`, `Close ${tab.title ?? 'Panel'}`)}><button type="button" onClick={() => onClose(tab.id)} aria-label={L(`关闭 ${tab.title ?? '面板'}`, `Close ${tab.title ?? 'Panel'}`)} className={`grid h-5 w-5 shrink-0 place-items-center rounded transition-opacity ${activeTabId === tab.id ? 'text-white/60 hover:bg-white/15 hover:text-white' : 'text-zinc-400 opacity-0 hover:bg-zinc-200 hover:text-zinc-800 group-hover:opacity-100'}`}><X size={11}/></button></HoverTooltip>
        </div>)}
      </div>
      {tabs.length > 0 && <HoverTooltip content={L("新建面板（终端 / 侧边聊天 / 阅读模式 / 文件 / 原始日志）", "New panel (Terminal / Side Chat / Reading Mode / Files / Raw Logs)")}><button ref={addButtonRef} type="button" onClick={() => onAdd(addButtonRef.current ?? undefined)} aria-label={L("新建面板", "New Panel")} className="ml-auto grid h-7 w-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800"><PlusGlyph/></button></HoverTooltip>}
      <HoverTooltip content={L("隐藏副屏", "Hide Side Pane")}><button type="button" onClick={onHide} aria-label={L("隐藏副屏", "Hide Side Pane")} className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800"><X size={14}/></button></HoverTooltip>
    </div>

    <div className="relative min-h-0 flex-1">
      {tabs.length === 0 && <div className="absolute inset-0 overflow-y-auto px-5 py-8">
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
              {paneTypeOptions(shortcuts).filter(option => option.group === group.id).map((option, index) => <button key={option.kind} type="button" onClick={() => onPick(option.kind)} className={`group flex w-full items-center gap-3 px-3.5 py-3 text-left transition-colors hover:bg-zinc-50 focus-visible:relative focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 ${index > 0 ? 'border-t border-zinc-100' : ''}`}>
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-zinc-100 bg-zinc-50 text-zinc-600">{paneTabIcon(option.kind, 17)}</span>
                <span className="min-w-0 flex-1"><span className="block text-[12px] font-medium text-zinc-800">{option.label}</span><span className="mt-0.5 block text-[12px] leading-4 text-zinc-400">{paneDescriptions[option.kind]}</span></span>
                {option.shortcut && <span className="shrink-0 font-mono text-[12px] text-zinc-400">{option.shortcut.label}</span>}
                <ChevronRight size={13} className="shrink-0 text-zinc-300 transition-colors group-hover:text-zinc-500"/>
              </button>)}
            </div>
          </section>)}
        </div>
      </div>}
      {/* 常驻挂载 + hidden 切换：终端靠这条活着，不能改成条件渲染。 */}
      {mountedTabs.map(tab => <div key={tab.id} className={`absolute inset-0 ${tabs.includes(tab) && activeTabId === tab.id ? '' : 'hidden'}`}>{children[tab.id]}</div>)}
      {/* 落点铺在内容区之上（不是整个面板）：拖拽时标签栏仍可点。onDragOver 必须 preventDefault 才收得到 drop。 */}
      {acceptsDrop && <div onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); onDropSession(); }} className="absolute inset-0 z-20 grid place-items-center border-2 border-dashed border-zinc-400 bg-zinc-900/5">
        <span className="rounded-lg bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 shadow-[0_2px_8px_rgba(24,24,27,.08)]">{L("放到这里，在副屏打开", "Drop here to open in Side Pane")}</span>
      </div>}
    </div>
  </div>;
}

/** 内联的加号，避免为一个字形再引一个图标名。 */
function PlusGlyph() {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 5v14M5 12h14"/></svg>;
}
