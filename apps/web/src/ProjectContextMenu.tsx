import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Archive, Copy, Pin, Plus, Trash2 } from 'lucide-react';
import { copyText, placeContextMenu, type ContextMenuPoint } from './session-context-menu';
import {
  PROJECT_CONTEXT_MENU_HEIGHT,
  PROJECT_CONTEXT_MENU_WIDTH,
  projectContextMenuEntries,
  type ProjectContextMenuItem,
  type ProjectContextMenuTarget
} from './project-context-menu';
import { useDismissOnOutsidePointer } from './useDismissOnOutsidePointer';
import { useBi, useLocale } from './i18n';

/**
 * 侧栏项目分组行的右键菜单。
 *
 * 与 SessionContextMenu 保持一致的 portal、视口防裁切定位、键盘导航与剪贴板降级行为。
 */
export function ProjectContextMenu({ project, point, anchor, onClose, onNewSession, onTogglePin, onRemove, onNotice }: {
  project: ProjectContextMenuTarget;
  point: ContextMenuPoint;
  anchor?: HTMLElement;
  onClose(): void;
  onNewSession(): void;
  onTogglePin(): void;
  onRemove(): void;
  onNotice(text: string): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const root = useRef<HTMLDivElement>(null);
  const manualRef = useRef<HTMLTextAreaElement>(null);
  const [manual, setManual] = useState<{ label: string; value: string }>();
  const [position, setPosition] = useState(() => placeContextMenu(
    point,
    { width: PROJECT_CONTEXT_MENU_WIDTH, height: PROJECT_CONTEXT_MENU_HEIGHT },
    { width: window.innerWidth, height: window.innerHeight }
  ));
  const entries = projectContextMenuEntries(project, { locale });
  const removeIcon = project.activeSessionCount > 0 ? Archive : Trash2;
  const latestClose = useRef({ onClose, anchor });
  latestClose.current = { onClose, anchor };

  const close = (restoreFocus = false) => {
    const { onClose: closeNow, anchor: anchorNow } = latestClose.current;
    closeNow();
    if (restoreFocus) requestAnimationFrame(() => anchorNow?.focus());
  };

  useDismissOnOutsidePointer(root, true, () => close());

  useLayoutEffect(() => {
    const rect = root.current?.getBoundingClientRect();
    if (!rect) return;
    setPosition(placeContextMenu(
      point,
      { width: rect.width, height: rect.height },
      { width: window.innerWidth, height: window.innerHeight }
    ));
  }, [point.x, point.y, manual]);

  useEffect(() => {
    if (manual) {
      manualRef.current?.focus();
      manualRef.current?.select();
      return;
    }
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [manual]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        close(true);
        return;
      }
      if (manual || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End')) return;
      const buttons = [...(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
      if (!buttons.length) return;
      event.preventDefault();
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : current < 0
            ? (event.key === 'ArrowDown' ? 0 : buttons.length - 1)
            : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    };
    const onViewportChange = () => close();
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onViewportChange, true);
      window.removeEventListener('resize', onViewportChange);
    };
  }, [manual]);

  const runCopy = async (item: ProjectContextMenuItem) => {
    if (!item.value) return;
    const result = await copyText(item.value);
    if (result.ok) {
      onNotice(L('已复制项目路径', 'Copied project path'));
      close();
      return;
    }
    setManual({ label: item.label, value: item.value });
  };

  const choose = (item: ProjectContextMenuItem) => {
    if (item.action === 'new-session') {
      close();
      onNewSession();
      return;
    }
    if (item.action === 'pin') {
      close();
      onTogglePin();
      return;
    }
    if (item.action === 'remove') {
      close();
      onRemove();
      return;
    }
    void runCopy(item);
  };

  const iconFor = (action: ProjectContextMenuItem['action']) => {
    if (action === 'new-session') return Plus;
    if (action === 'pin') return Pin;
    if (action === 'copy-path') return Copy;
    return removeIcon;
  };

  const flippedUp = position.top < point.y - 10;
  const flippedLeft = position.left < point.x - 10;
  const placement = flippedUp
    ? (flippedLeft ? 'bottom-end' : 'top-start')
    : (flippedLeft ? 'top-end' : 'bottom-start');

  return createPortal(<div
    ref={root}
    role="menu"
    aria-label={L(`${project.label} 的项目操作`, `Project actions for ${project.label}`)}
    data-placement={placement}
    style={{ top: position.top, left: position.left, width: PROJECT_CONTEXT_MENU_WIDTH }}
    onContextMenu={event => event.preventDefault()}
    className="ui-popover fixed z-[70] rounded-xl border border-zinc-200 bg-white p-1.5 shadow-[0_16px_48px_rgba(24,24,27,.18)]"
  >
    {entries.map((entry, index) => {
      if (entry.kind === 'separator') return <div key={`separator-${index}`} role="separator" className="my-1 border-t border-zinc-100"/>;
      const Icon = iconFor(entry.action);
      return <button
        key={entry.action}
        type="button"
        role="menuitem"
        tabIndex={-1}
        onClick={() => choose(entry)}
        className={`ui-press flex h-[32px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] transition-colors ${entry.danger ? 'text-red-600 hover:bg-red-50' : 'text-zinc-700 hover:bg-zinc-100'}`}
      >
        <Icon size={14} className={`shrink-0 ${entry.danger ? 'text-red-500' : 'text-zinc-500'}`}/>
        <span className="min-w-0 flex-1 truncate">{entry.label}</span>
      </button>;
    })}
    {manual && <div className="mt-1 border-t border-zinc-100 px-1 pb-1 pt-2">
      <div className="mb-1.5 text-[12px] text-red-600">{manual.label}{L('失败，请手动复制：', ' failed. Copy manually:')}</div>
      <textarea ref={manualRef} readOnly value={manual.value} rows={3} aria-label={L('手动复制项目路径', 'Copy project path manually')} className="w-full resize-none rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1.5 font-mono text-[12px] leading-4 text-zinc-700 outline-none"/>
    </div>}
  </div>, document.body);
}
