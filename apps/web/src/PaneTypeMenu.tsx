import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BookOpen, Folder, ScrollText, Terminal as TerminalIcon } from 'lucide-react';
import { KittenGlyph } from './KittenGlyph';
import { useDismissOnOutsidePointer } from './useDismissOnOutsidePointer';
import type { Shortcut } from './useShortcuts';
import type { PaneTab, PaneTabKind } from './store';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { bi, useLocale } from './i18n';
import { isElectronDesktopRuntime } from './pwa-install';

const MENU_WIDTH = 264;
const MENU_FALLBACK_HEIGHT = 260;
const GAP = 6;

export interface PaneTypeOption { kind: PaneTabKind; label: string; group: 'work' | 'context'; shortcut?: Shortcut }

export type PaneOptionStatus = 'new' | 'closed' | 'open' | 'active';

export interface PaneOptionAvailability {
  /** 该类型是否按会话单例复用（不会重复新建标签）。 */
  singleton: boolean;
  /** new=可多开；closed=单例未打开；open=单例已在后台标签打开；active=单例已打开且当前激活可见。 */
  status: PaneOptionStatus;
  tabId?: string;
}

export interface PaneOptionContext {
  tabs: readonly PaneTab[];
  activeTabId?: string;
  paneOpen: boolean;
  primarySessionId?: string;
}

/** 计算单例面板对应的目标 tabId；可多开类型（side-chat / paper）返回 undefined。 */
export function resolveSingletonPaneTabId(
  kind: PaneTabKind,
  context: Pick<PaneOptionContext, 'tabs' | 'activeTabId' | 'primarySessionId'>
): string | undefined {
  if (kind === 'terminal') {
    return context.primarySessionId
      ? `terminal:${context.primarySessionId}`
      : context.tabs.find(tab => tab.kind === 'terminal')?.id;
  }
  if (kind === 'files') {
    return context.primarySessionId
      ? `files:${context.primarySessionId}`
      : context.tabs.find(tab => tab.kind === 'files')?.id;
  }
  if (kind === 'raw') {
    const active = context.tabs.find(tab => tab.id === context.activeTabId);
    const targetSessionId = active?.sessionId ?? active?.anchorSessionId ?? context.primarySessionId;
    return targetSessionId ? `raw:${targetSessionId}` : undefined;
  }
  return undefined;
}

/**
 * 解析「+」菜单中每一项面板的当前可用态，保证菜单标注与 `openPaneKind` 行为完全一致：
 * - terminal / files / raw 为单例复用，已打开时明确标注「已打开」并提示将聚焦或切回；
 * - side-chat / paper 支持多实例新建，保持「新建」语义。
 */
export function resolvePaneOptionAvailability(
  kind: PaneTabKind,
  context: PaneOptionContext
): PaneOptionAvailability {
  if (kind !== 'terminal' && kind !== 'files' && kind !== 'raw') {
    return { singleton: false, status: 'new' };
  }
  const targetTabId = resolveSingletonPaneTabId(kind, context);
  const existing = targetTabId ? context.tabs.find(tab => tab.id === targetTabId) : undefined;
  if (!existing) return { singleton: true, status: 'closed' };
  if (context.paneOpen && context.activeTabId === existing.id) {
    return { singleton: true, status: 'active', tabId: existing.id };
  }
  return { singleton: true, status: 'open', tabId: existing.id };
}

/** 单例面板已打开且处于激活态时，再次触发后展示的克制轻提示文案。 */
export function paneAlreadyOpenFeedback(kind: PaneTabKind, locale?: Locale): string | undefined {
  if (kind === 'terminal') return bi('终端已在右侧打开，已聚焦', 'Terminal is already open and focused', locale);
  if (kind === 'files') return bi('文件面板已在右侧打开', 'Files panel is already open', locale);
  if (kind === 'raw') return bi('原始日志已在右侧打开', 'Raw Logs panel is already open', locale);
  return undefined;
}

export function paneOptionStatusMeta(
  kind: PaneTabKind,
  status: PaneOptionStatus,
  locale?: Locale
): { badge?: string; hint?: string } {
  if (status === 'active') {
    return {
      badge: bi('已打开', 'Open', locale),
      hint: kind === 'terminal'
        ? bi('点击聚焦已有终端', 'Click to focus open terminal', locale)
        : bi('当前已在右侧打开', 'Currently open in pane', locale)
    };
  }
  if (status === 'open') {
    return {
      badge: bi('已打开', 'Open', locale),
      hint: kind === 'terminal'
        ? bi('点击切回并聚焦终端', 'Switch to & focus terminal', locale)
        : bi('点击切回已有标签', 'Switch to open tab', locale)
    };
  }
  return {};
}

export const paneTypeOptions = (
  shortcuts: Shortcut[],
  options?: { locale?: Locale; isDesktopClient?: boolean }
): PaneTypeOption[] => {
  const locale = options?.locale;
  const isDesktopClient = options?.isDesktopClient ?? isElectronDesktopRuntime();
  const visibleShortcut = (shortcut?: Shortcut) => (shortcut && (!shortcut.desktopOnly || isDesktopClient) ? shortcut : undefined);
  const paperShortcut = shortcuts.find(item => item.key === 'r' && item.shift);
  return [
    { kind: 'terminal', label: bi('终端', 'Terminal', locale), group: 'work', shortcut: visibleShortcut(shortcuts.find(item => item.key === 't' && !item.shift)) },
    { kind: 'side-chat', label: bi('侧边聊天', 'Side Chat', locale), group: 'work', shortcut: visibleShortcut(shortcuts.find(item => item.key === 's' && item.shift)) },
    // 会话分享链接不暴露阅读模式入口（shortcuts 里不会带上 Shift+R）。
    ...(paperShortcut ? [{ kind: 'paper' as const, label: bi('阅读模式', 'Reading Mode', locale), group: 'work' as const, shortcut: visibleShortcut(paperShortcut) }] : []),
    { kind: 'files', label: bi('文件', 'Files', locale), group: 'context', shortcut: visibleShortcut(shortcuts.find(item => item.key === 'p')) },
    { kind: 'raw', label: bi('原始日志', 'Raw Logs', locale), group: 'context', shortcut: undefined }
  ];
};

const icon = (kind: PaneTabKind) => kind === 'terminal' ? <TerminalIcon size={14}/> : kind === 'side-chat' ? <KittenGlyph size={14}/> : kind === 'paper' ? <BookOpen size={14}/> : kind === 'raw' ? <ScrollText size={14}/> : <Folder size={14}/>;

/**
 * 「新建面板」的类型选择菜单。
 *
 * 定位比照 App.tsx 里那个 AgentPickerMenu 多做了两件事：超出视口下边缘时向上翻，
 * 以及滚动/缩放后跟随锚点。原实现是点击时算一次坐标就不管了，列表一滚菜单就飘在空处。
 */
export function PaneTypeMenu({
  anchor,
  shortcuts,
  tabs = [],
  activeTabId,
  paneOpen = true,
  primarySessionId,
  isDesktopClient,
  onPick,
  onClose
}: {
  anchor?: HTMLElement;
  shortcuts: Shortcut[];
  tabs?: readonly PaneTab[];
  activeTabId?: string;
  paneOpen?: boolean;
  primarySessionId?: string;
  isDesktopClient?: boolean;
  onPick(kind: PaneTabKind): void;
  onClose(): void;
}) {
  const locale = useLocale();
  const root = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number; flipped: boolean }>();
  useDismissOnOutsidePointer(root, true, onClose);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (root.current?.closest('[data-closing]')) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // 用 layout effect 而不是普通 effect：先量再画，避免第一帧出现在错误位置后跳一下。
  useLayoutEffect(() => {
    if (!anchor) return;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const menuHeight = root.current?.offsetHeight || MENU_FALLBACK_HEIGHT;
      const left = Math.max(GAP, Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - GAP));
      // 下方放不下就翻到锚点上方——菜单贴着屏幕底边时这是唯一能看全的做法。
      const below = rect.bottom + GAP;
      const flipped = below + menuHeight + GAP > window.innerHeight;
      const top = flipped ? Math.max(GAP, rect.top - menuHeight - GAP) : below;
      setPosition({ top, left, flipped });
    };
    place();
    // 捕获阶段才收得到内层滚动容器的滚动事件。
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [anchor, tabs.length, activeTabId, paneOpen]);

  const options = paneTypeOptions(shortcuts, { locale, isDesktopClient });
  const optionContext: PaneOptionContext = { tabs, activeTabId, paneOpen, primarySessionId };

  return <div ref={root} role="menu" data-testid="pane-type-menu" data-placement={position?.flipped ? 'bottom-end' : 'top-end'} className="ui-popover fixed z-50 rounded-xl border border-zinc-200 bg-white p-1 shadow-[0_12px_32px_rgba(24,24,27,.12)]" style={{ top: position?.top ?? -9999, left: position?.left ?? -9999, width: MENU_WIDTH }}>
    {options.map(option => {
      const availability = resolvePaneOptionAvailability(option.kind, optionContext);
      const statusMeta = paneOptionStatusMeta(option.kind, availability.status, locale);
      const isActive = availability.status === 'active';
      const isOpen = availability.status === 'open';
      return <button
        key={option.kind}
        type="button"
        role="menuitem"
        data-testid={`pane-type-option-${option.kind}`}
        data-pane-option-status={availability.status}
        onClick={() => onPick(option.kind)}
        className={`ui-press flex w-full gap-2.5 rounded-lg px-2.5 py-2 text-left text-[12px] transition-colors ${statusMeta.hint ? 'items-start' : 'items-center'} ${isActive ? 'bg-zinc-50 text-zinc-900 hover:bg-zinc-100' : 'text-zinc-700 hover:bg-zinc-100'}`}
      >
        <span className={`shrink-0 ${statusMeta.hint ? 'mt-0.5' : ''} ${isActive ? 'text-emerald-600' : isOpen ? 'text-zinc-600' : 'text-zinc-500'}`}>{icon(option.kind)}</span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span
                data-testid={`pane-option-label-${option.kind}`}
                className={`min-w-0 truncate ${isActive ? 'font-medium text-zinc-900' : isOpen ? 'text-zinc-800' : ''}`}
              >
                {option.label}
              </span>
              {statusMeta.badge && (
                <span
                  data-testid={`pane-option-badge-${option.kind}`}
                  className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${isActive ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-zinc-200 bg-zinc-100 text-zinc-600'}`}
                >
                  {isActive && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500"/>}
                  <span>{statusMeta.badge}</span>
                </span>
              )}
            </span>
            {option.shortcut && (
              <span
                data-testid={`pane-option-shortcut-${option.kind}`}
                className="shrink-0 whitespace-nowrap pl-1 font-mono text-[11px] leading-none text-zinc-400"
              >
                {option.shortcut.label}
              </span>
            )}
          </span>
          {statusMeta.hint && <span className="mt-0.5 block truncate text-[11px] leading-4 text-zinc-500">{statusMeta.hint}</span>}
        </span>
      </button>;
    })}
  </div>;
}
