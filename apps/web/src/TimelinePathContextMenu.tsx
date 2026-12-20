import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Copy } from 'lucide-react';
import type { SystemOpenerApp, SystemOpenersResponse } from '@agent-dock/agent-dock-shared';
import { api } from './api';
import { useLocale, useT } from './i18n';
import { OpenerAppIcon } from './OpenWorkspaceButton';
import { copyText, placeContextMenu, type ContextMenuPoint } from './session-context-menu';
import {
  formatOpenPathError,
  formatOpenWithAppLabel,
  formatRevealInFileManagerLabel,
  localizeOpenerName,
  resolveFileManagerApp,
  resolvePreferredEditor,
  savePreferredOpenerId,
  usePreferredOpenerId
} from './system-openers';
import { resolvePathForCopy, type TimelinePathTarget } from './timeline-path-context';
import { useDismissOnOutsidePointer } from './useDismissOnOutsidePointer';

export const TIMELINE_PATH_MENU_WIDTH = 252;
export const TIMELINE_PATH_MENU_HEIGHT = 216;

function compactPathHeader(target: TimelinePathTarget): string {
  const raw = target.path.replace(/[\\/]+$/, '') || target.path;
  const parts = raw.split(/[\\/]/).filter(Boolean);
  const label = parts.length <= 2 ? raw : `…/${parts.slice(-2).join('/')}`;
  return target.line !== undefined ? `${label}:${target.line}` : label;
}

/**
 * 对话流内文件/目录的自定义右键菜单。
 *
 * - Portal 挂载到 document.body，避免被时间线滚动容器裁切；
 * - 贴边自动翻转并夹回视口内；
 * - 支持点击外部 / Esc / Tab / 滚动 / 视口缩放自动关闭与上下键导航；
 * - 仅在可解析出文件/目录路径时由容器弹出，普通正文与拖选文本保留浏览器原生菜单。
 */
export function TimelinePathContextMenu({
  target,
  point,
  cwd,
  canOpenLocally,
  remoteOnlyReason,
  openers,
  onClose,
  onNotice
}: {
  target: TimelinePathTarget;
  point: ContextMenuPoint;
  cwd?: string;
  canOpenLocally: boolean;
  remoteOnlyReason?: 'remote_node' | 'ssh';
  openers?: SystemOpenersResponse;
  onClose(): void;
  onNotice(text: string, tone?: 'info' | 'success' | 'error'): void;
}) {
  const t = useT();
  const locale = useLocale();
  const preferredId = usePreferredOpenerId();
  const root = useRef<HTMLDivElement>(null);
  const manualRef = useRef<HTMLTextAreaElement>(null);
  const [manualValue, setManualValue] = useState<string>();
  const [othersExpanded, setOthersExpanded] = useState(false);
  const [position, setPosition] = useState(() => placeContextMenu(
    point,
    { width: TIMELINE_PATH_MENU_WIDTH, height: TIMELINE_PATH_MENU_HEIGHT },
    { width: window.innerWidth, height: window.innerHeight }
  ));

  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  const close = () => latestClose.current();

  useDismissOnOutsidePointer(root, true, close);

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    // 用 offsetWidth/offsetHeight 而非 getBoundingClientRect()：入场动画 ui-popover 带 scale(0.96)，
    // 量缩小的视觉盒会让贴边定位多偏移 ~8-10px。
    const width = el.offsetWidth || TIMELINE_PATH_MENU_WIDTH;
    const height = el.offsetHeight || TIMELINE_PATH_MENU_HEIGHT;
    setPosition(placeContextMenu(
      point,
      { width, height },
      { width: window.innerWidth, height: window.innerHeight }
    ));
  }, [point.x, point.y, manualValue, othersExpanded]);

  useEffect(() => {
    if (manualValue !== undefined) {
      manualRef.current?.focus();
      manualRef.current?.select();
      return;
    }
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [manualValue]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (manualValue !== undefined || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End')) return;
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
  }, [manualValue]);

  const availableEditors = canOpenLocally && openers
    ? openers.apps.filter(app => app.available && app.kind === 'editor')
    : [];
  const preferredEditor = canOpenLocally && openers
    ? resolvePreferredEditor(openers, preferredId)
    : undefined;
  const otherEditors = preferredEditor
    ? availableEditors.filter(app => app.id !== preferredEditor.id)
    : [];
  const fileManager = canOpenLocally && openers ? resolveFileManagerApp(openers) : undefined;
  const inlineOtherEditors = otherEditors.length <= 2 ? otherEditors : [];
  const collapsibleOtherEditors = otherEditors.length > 2 ? otherEditors : [];

  const handleOpen = async (mode: 'reveal' | 'open', app?: SystemOpenerApp) => {
    if (mode === 'open' && app) {
      savePreferredOpenerId(app.id);
    }
    close();
    try {
      await api.openPath({
        path: target.path,
        ...(cwd ? { cwd } : {}),
        ...(app ? { appId: app.id } : {}),
        mode,
        ...(mode === 'open' && target.line !== undefined ? { line: target.line } : {}),
        ...(mode === 'open' && target.column !== undefined ? { column: target.column } : {})
      });
    } catch (error) {
      onNotice(formatOpenPathError(error, locale), 'error');
    }
  };

  const handleCopyPath = async () => {
    const value = resolvePathForCopy(target.path, cwd);
    const result = await copyText(value);
    if (result.ok) {
      onNotice(t('opener.copiedPath'), 'success');
      close();
      return;
    }
    setManualValue(value);
  };

  const flippedUp = position.top < point.y - 10;
  const flippedLeft = position.left < point.x - 10;
  const placement = flippedUp
    ? (flippedLeft ? 'bottom-end' : 'top-start')
    : (flippedLeft ? 'top-end' : 'bottom-start');

  return createPortal(
    <div
      ref={root}
      role="menu"
      data-testid="timeline-path-context-menu"
      data-target-path={target.path}
      aria-label={t('opener.contextMenuAria')}
      data-placement={placement}
      style={{ top: position.top, left: position.left, width: TIMELINE_PATH_MENU_WIDTH }}
      onContextMenu={event => event.preventDefault()}
      className="ui-popover fixed z-[70] rounded-xl border border-zinc-200 bg-white p-1.5 shadow-[0_16px_48px_rgba(24,24,27,.18)]"
    >
      <div className="truncate px-2.5 py-1 font-mono text-[11px] leading-4 text-zinc-400">
        {compactPathHeader(target)}
      </div>

      {canOpenLocally && openers && (
        <>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            data-testid="timeline-path-menu-reveal"
            onClick={() => void handleOpen('reveal', fileManager)}
            className="ui-press flex h-[32px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] text-zinc-700 transition-colors hover:bg-zinc-100"
          >
            <OpenerAppIcon app={fileManager ?? { id: 'file_manager', kind: 'file_manager' }} size={14} className="text-zinc-500"/>
            <span className="min-w-0 flex-1 truncate">
              {formatRevealInFileManagerLabel(openers.platform, target.isDirectory, locale)}
            </span>
          </button>

          {preferredEditor && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-testid="timeline-path-menu-open-editor"
              data-opener-id={preferredEditor.id}
              onClick={() => void handleOpen('open', preferredEditor)}
              className="ui-press flex h-[32px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] text-zinc-700 transition-colors hover:bg-zinc-100"
            >
              <OpenerAppIcon app={preferredEditor} size={14} className="text-zinc-500"/>
              <span className="min-w-0 flex-1 truncate">
                {formatOpenWithAppLabel(preferredEditor, openers.platform, locale)}
              </span>
              {target.line !== undefined && (
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-400">:{target.line}</span>
              )}
            </button>
          )}

          {inlineOtherEditors.map(editor => (
            <button
              key={editor.id}
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-testid={`timeline-path-menu-open-${editor.id}`}
              onClick={() => void handleOpen('open', editor)}
              className="ui-press flex h-[32px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] text-zinc-700 transition-colors hover:bg-zinc-100"
            >
              <OpenerAppIcon app={editor} size={14} className="text-zinc-400"/>
              <span className="min-w-0 flex-1 truncate">
                {formatOpenWithAppLabel(editor, openers.platform, locale)}
              </span>
            </button>
          ))}

          {collapsibleOtherEditors.length > 0 && (
            <>
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                aria-expanded={othersExpanded}
                data-testid="timeline-path-menu-other-apps"
                onClick={() => setOthersExpanded(prev => !prev)}
                className="ui-press flex h-[30px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
              >
                <ChevronRight size={13} className={`shrink-0 transition-transform duration-150 ${othersExpanded ? 'rotate-90' : ''}`}/>
                <span className="min-w-0 flex-1 truncate">{t('opener.otherApps')}</span>
              </button>
              {othersExpanded && (
                <div className="space-y-0.5 pl-3">
                  {collapsibleOtherEditors.map(editor => (
                    <button
                      key={editor.id}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      data-testid={`timeline-path-menu-open-${editor.id}`}
                      onClick={() => void handleOpen('open', editor)}
                      className="ui-press flex h-[30px] w-full items-center gap-2 rounded-lg px-2 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100"
                    >
                      <OpenerAppIcon app={editor} size={13.5} className="text-zinc-400"/>
                      <span className="min-w-0 flex-1 truncate">
                        {localizeOpenerName(editor, openers.platform, locale)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}

          <div role="separator" className="my-1 border-t border-zinc-100"/>
        </>
      )}

      {!canOpenLocally && remoteOnlyReason && (
        <>
          <div className="px-2.5 py-1 text-[11.5px] text-zinc-400" data-testid="timeline-path-menu-remote-hint">
            {t('opener.remoteOnlyHint')}
          </div>
          <div role="separator" className="my-1 border-t border-zinc-100"/>
        </>
      )}

      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        data-testid="timeline-path-menu-copy"
        onClick={() => void handleCopyPath()}
        className="ui-press flex h-[32px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] text-zinc-700 transition-colors hover:bg-zinc-100"
      >
        <Copy size={14} className="shrink-0 text-zinc-500"/>
        <span className="min-w-0 flex-1 truncate">{t('opener.copyPath')}</span>
      </button>

      {manualValue !== undefined && (
        <div className="mt-1 border-t border-zinc-100 px-1 pb-1 pt-2">
          <div className="mb-1.5 text-[12px] text-red-600">{t('opener.copyFailedManual')}</div>
          <textarea
            ref={manualRef}
            readOnly
            value={manualValue}
            rows={3}
            aria-label={t('opener.copyManualAria')}
            className="w-full resize-none rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1.5 font-mono text-[12px] leading-4 text-zinc-700 outline-none"
          />
        </div>
      )}
    </div>,
    document.body
  );
}
