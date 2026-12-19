import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Code2, FolderOpen, RefreshCw } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import type { SystemOpenerApp, SystemOpenersResponse } from '@agent-dock/agent-dock-shared';
import { api } from './api';
import { ExitGate } from './ExitGate';
import { HoverTooltip } from './HoverTooltip';
import { useLocale, useT } from './i18n';
import { workspaceLabel } from './session-groups';
import {
  evaluateLocalOpenEligibility,
  formatOpenPathError,
  formatOpenWithAppLabel,
  localizeOpenerName,
  resolvePreferredOpener,
  savePreferredOpenerId,
  SYSTEM_OPENERS_QUERY_KEY,
  usePreferredOpenerId
} from './system-openers';

const OPEN_WORKSPACE_MENU_WIDTH = 240;
const VIEWPORT_GAP = 8;

function OpenerIcon({ kind, size = 13.5, className = '' }: { kind: SystemOpenerApp['kind']; size?: number; className?: string }) {
  return kind === 'file_manager'
    ? <FolderOpen size={size} className={className}/>
    : <Code2 size={size} className={className}/>;
}

/**
 * 会话顶栏右上角「用 xxx 打开」分割按钮：
 * - 左侧一键用当前首选客户端（自动识别 Cursor/Trae/VS Code/Antigravity 等，兜底 Finder/文件资源管理器）打开工作区；
 * - 右侧下拉箭头列出全部已探测到的本机客户端与文件管理器，点选即打开并记忆偏好到 localStorage；
 * - 远端节点 / SSH / 分享只读会话自动优雅隐藏，绝不误开本机路径；
 * - 390px 移动端自动收窄为紧凑图标 + 下拉箭头，下拉浮层走 Portal 并按视口边界钳制，不溢出不裁切。
 */
export function OpenWorkspaceButton({
  cwd,
  nodeId,
  sshHost,
  accessKind,
  openers,
  onError
}: {
  cwd: string;
  nodeId?: string | null;
  sshHost?: string | null;
  accessKind?: 'master' | 'session';
  openers?: SystemOpenersResponse;
  onError(message: string): void;
}) {
  const t = useT();
  const locale = useLocale();
  const qc = useQueryClient();
  const preferredId = usePreferredOpenerId();
  const [open, setOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; width: number }>({
    top: 48,
    left: VIEWPORT_GAP,
    width: OPEN_WORKSPACE_MENU_WIDTH
  });
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  const updateMenuPosition = useCallback(() => {
    const anchor = root.current?.getBoundingClientRect();
    if (!anchor || typeof window === 'undefined') return;
    const viewportWidth = window.innerWidth;
    const width = Math.min(OPEN_WORKSPACE_MENU_WIDTH, Math.max(180, viewportWidth - VIEWPORT_GAP * 2));
    const preferredLeft = anchor.right - width;
    const maxLeft = Math.max(VIEWPORT_GAP, viewportWidth - width - VIEWPORT_GAP);
    const left = Math.min(Math.max(preferredLeft, VIEWPORT_GAP), maxLeft);
    const top = anchor.bottom + 6;
    setMenuPos({ top, left, width });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (root.current?.contains(target) || menu.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
      const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ?? [])];
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : current < 0
            ? (event.key === 'ArrowDown' ? 0 : items.length - 1)
            : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    };
    const onViewportChange = () => updateMenuPosition();
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, updateMenuPosition]);

  const eligibility = evaluateLocalOpenEligibility({ nodeId, sshHost, cwd, accessKind });
  if (!eligibility.allowed || !openers) return null;

  const availableApps = openers.apps.filter(app => app.available);
  const activeApp = resolvePreferredOpener(openers, preferredId);
  if (!activeApp || !availableApps.length) return null;

  const editors = availableApps.filter(app => app.kind === 'editor');
  const fileManagers = availableApps.filter(app => app.kind === 'file_manager');

  const primaryLabel = formatOpenWithAppLabel(activeApp, openers.platform, locale);
  const activeDisplayName = localizeOpenerName(activeApp, openers.platform, locale);
  const primaryTooltip = t('opener.openWorkspaceTooltip', { app: activeDisplayName, cwd });
  const chooseTooltip = t('opener.chooseAppTooltip');

  const launchWorkspace = async (app: SystemOpenerApp, remember: boolean) => {
    if (remember) savePreferredOpenerId(app.id);
    setOpen(false);
    setOpening(true);
    try {
      await api.openPath({ path: cwd, appId: app.id, mode: 'open' });
    } catch (error) {
      onError(formatOpenPathError(error, locale));
    } finally {
      setOpening(false);
    }
  };

  const refreshDetectedApps = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const fresh = await api.systemOpeners(true);
      qc.setQueryData(SYSTEM_OPENERS_QUERY_KEY, fresh);
    } catch (error) {
      onError(formatOpenPathError(error, locale));
    } finally {
      setRefreshing(false);
    }
  };

  const renderAppOption = (app: SystemOpenerApp) => {
    const selected = app.id === activeApp.id;
    const displayName = localizeOpenerName(app, openers.platform, locale);
    return (
      <button
        key={app.id}
        type="button"
        role="menuitemradio"
        aria-checked={selected}
        data-testid={`open-workspace-opt-${app.id}`}
        onClick={() => void launchWorkspace(app, true)}
        className={`ui-press flex h-[32px] w-full items-center gap-2 rounded-lg px-2.5 text-left text-[12.5px] transition-colors ${
          selected ? 'bg-sky-50/80 font-medium text-zinc-900' : 'text-zinc-700 hover:bg-zinc-100'
        }`}
      >
        <OpenerIcon
          kind={app.kind}
          size={13.5}
          className={`shrink-0 ${selected ? 'text-sky-600 dark:text-sky-400' : 'text-zinc-400'}`}
        />
        <span className="min-w-0 flex-1 truncate">{displayName}</span>
        {selected && <Check size={13} className="shrink-0 text-sky-600 dark:text-sky-400"/>}
      </button>
    );
  };

  const dropdownPortal = typeof document !== 'undefined' ? createPortal(
    <ExitGate open={open} ms={150}>
      <div
        ref={menu}
        role="menu"
        data-testid="open-workspace-menu"
        aria-label={t('opener.menuAria')}
        data-placement="top-end"
        style={{ top: menuPos.top, left: menuPos.left, width: menuPos.width }}
        className="ui-popover fixed z-[65] rounded-xl border border-zinc-200 bg-white p-1.5 shadow-[0_16px_48px_rgba(0,0,0,.16)]"
      >
        <div className="flex items-center gap-1.5 px-2.5 py-1">
          <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-zinc-400">
            {t('opener.menuTitle')} · {workspaceLabel(cwd)}
          </span>
          <HoverTooltip content={t('opener.refreshApps')} hoverOnly>
            <button
              type="button"
              disabled={refreshing}
              data-testid="open-workspace-refresh-btn"
              aria-label={t('opener.refreshApps')}
              onClick={() => void refreshDetectedApps()}
              className="ui-press grid h-5 w-5 shrink-0 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-45"
            >
              <RefreshCw size={11} className={refreshing ? 'animate-spin' : ''}/>
            </button>
          </HoverTooltip>
        </div>
        {editors.map(renderAppOption)}
        {editors.length > 0 && fileManagers.length > 0 && (
          <div role="separator" className="my-1 border-t border-zinc-100"/>
        )}
        {fileManagers.map(renderAppOption)}
      </div>
    </ExitGate>,
    document.body
  ) : null;

  return (
    <div ref={root} className="relative shrink-0" data-testid="open-workspace-split">
      <div className="inline-flex h-8 shrink-0 items-stretch rounded-lg border border-zinc-200 bg-white text-zinc-700 transition-colors hover:border-zinc-300">
        <HoverTooltip content={open ? undefined : primaryTooltip} hoverOnly>
          <button
            type="button"
            disabled={opening}
            data-testid="open-workspace-primary-btn"
            data-opener-id={activeApp.id}
            aria-label={primaryTooltip}
            onClick={() => void launchWorkspace(activeApp, false)}
            className="ui-press inline-flex items-center gap-1.5 rounded-l-[7px] px-1.5 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 disabled:cursor-not-allowed disabled:opacity-50 sm:px-2.5"
          >
            <OpenerIcon kind={activeApp.kind} size={13.5} className="shrink-0 text-zinc-500"/>
            <span className="hidden max-w-[144px] truncate whitespace-nowrap sm:inline">{primaryLabel}</span>
          </button>
        </HoverTooltip>
        <span aria-hidden="true" className="my-1.5 w-px bg-zinc-200"/>
        <HoverTooltip content={open ? undefined : chooseTooltip} hoverOnly>
          <button
            ref={trigger}
            type="button"
            disabled={opening}
            data-testid="open-workspace-menu-btn"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={chooseTooltip}
            onClick={() => setOpen(current => !current)}
            className={`ui-press inline-flex w-5 items-center justify-center rounded-r-[7px] transition-colors hover:bg-zinc-50 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 disabled:cursor-not-allowed disabled:opacity-50 sm:w-6 ${
              open ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-400'
            }`}
          >
            <ChevronDown size={12} className={`transition-transform duration-150 ${open ? 'rotate-180' : ''}`}/>
          </button>
        </HoverTooltip>
      </div>
      {dropdownPortal}
    </div>
  );
}
