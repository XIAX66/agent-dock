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

const IMAGE_OPENER_ICONS: Record<string, string> = {
  antigravity: '/agent-icons/antigravity.svg',
  trae: '/agent-icons/trae.svg'
};

/**
 * 本机打开客户端图标：
 * - Cursor / Zed 走 currentColor 线条或单色轮廓，与顶栏搜索/导出/副屏按钮保持同等克制视觉重量，明暗主题自动适配；
 * - Antigravity / Trae 复用全局 /agent-icons 资产；
 * - VS Code / Insiders / Windsurf / WebStorm / IntelliJ IDEA / Finder 提供轻量可辨识矢量图标；
 * - 其他文件管理器与未知编辑器分别回退 FolderOpen / Code2。
 */
export function OpenerAppIcon({
  app,
  size = 15,
  className = ''
}: {
  app: Pick<SystemOpenerApp, 'id' | 'kind'>;
  size?: number;
  className?: string;
}) {
  const imageSrc = IMAGE_OPENER_ICONS[app.id];
  if (imageSrc) {
    return (
      <img
        src={imageSrc}
        width={size}
        height={size}
        alt=""
        aria-hidden="true"
        data-opener-icon={app.id}
        className={`shrink-0 object-contain ${className}`}
      />
    );
  }

  switch (app.id) {
    case 'cursor':
      return (
        <svg
          viewBox="0 0 24 24"
          width={size}
          height={size}
          fill="currentColor"
          fillRule="evenodd"
          aria-hidden="true"
          data-opener-icon="cursor"
          className={`shrink-0 ${className}`}
        >
          <path d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z"/>
        </svg>
      );
    case 'vscode':
    case 'vscode-insiders': {
      const insiders = app.id === 'vscode-insiders';
      return (
        <svg
          viewBox="0 0 24 24"
          width={size}
          height={size}
          fill="none"
          aria-hidden="true"
          data-opener-icon={app.id}
          className={`shrink-0 ${className}`}
        >
          <path d="M2.5 15.4L17.5 3.1V7.9L5.2 17.2L2.5 15.4Z" fill={insiders ? '#138474' : '#0065A9'}/>
          <path d="M2.5 8.6L5.2 6.8L17.5 16.1V20.9L2.5 8.6Z" fill={insiders ? '#1FA692' : '#007ACC'}/>
          <path d="M17.5 3.1L21.5 5V19L17.5 20.9V3.1Z" fill={insiders ? '#2DD4BF' : '#1F9CF0'}/>
        </svg>
      );
    }
    case 'windsurf':
      return (
        <svg
          viewBox="0 0 24 24"
          width={size}
          height={size}
          fill="none"
          aria-hidden="true"
          data-opener-icon="windsurf"
          className={`shrink-0 ${className}`}
        >
          <path d="M3.5 16.5C5.5 12 8.2 7.5 11.5 7.5C13.6 7.5 13.8 10.6 15.8 10.6C17.4 10.6 18.8 8.4 20.5 6.5" stroke="#09B6A2" strokeWidth="2.4" strokeLinecap="round"/>
          <path d="M3.5 19.5C5.8 15.3 8.5 12.2 11.6 12.2C13.8 12.2 14.1 15 16.2 15C17.8 15 19.2 13.2 20.5 11.5" stroke="#09B6A2" strokeWidth="2.4" strokeLinecap="round" strokeOpacity="0.65"/>
        </svg>
      );
    case 'zed':
      return (
        <svg
          viewBox="0 0 24 24"
          width={size}
          height={size}
          fill="none"
          aria-hidden="true"
          data-opener-icon="zed"
          className={`shrink-0 ${className}`}
        >
          <rect x="3" y="3" width="18" height="18" rx="3.5" stroke="currentColor" strokeWidth="2"/>
          <path d="M7.5 8.5H16.5L7.5 15.5H16.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
      );
    case 'webstorm':
    case 'idea': {
      const isWebStorm = app.id === 'webstorm';
      return (
        <svg
          viewBox="0 0 24 24"
          width={size}
          height={size}
          fill="none"
          aria-hidden="true"
          data-opener-icon={app.id}
          className={`shrink-0 ${className}`}
        >
          <rect x="2.5" y="2.5" width="19" height="19" rx="4.5" fill={isWebStorm ? '#07C3F2' : '#FE315D'}/>
          <rect x="5" y="5" width="14" height="14" rx="2.5" fill="#18181B"/>
          <path d="M7.5 16H12.5" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round"/>
          <text x="12" y="13.2" textAnchor="middle" fill="#FFFFFF" fontSize="6.8" fontWeight="700" fontFamily="ui-sans-serif, system-ui, sans-serif">
            {isWebStorm ? 'WS' : 'IJ'}
          </text>
        </svg>
      );
    }
    case 'finder':
      return (
        <svg
          viewBox="0 0 24 24"
          width={size}
          height={size}
          fill="none"
          aria-hidden="true"
          data-opener-icon="finder"
          className={`shrink-0 ${className}`}
        >
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#DBEAFE"/>
          <path d="M7 2H12.5C11.1 6.7 10.7 10.4 11.4 13.5H13.5C12.7 16.5 12.6 19.3 13.1 22H7C4.24 22 2 19.76 2 17V7C2 4.24 4.24 2 7 2Z" fill="#3B82F6"/>
          <path d="M12.5 2C11.1 6.7 10.7 10.4 11.4 13.5H13.5C12.7 16.5 12.6 19.3 13.1 22" stroke="#1E3A8A" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round"/>
          <path d="M7.6 8.3V10.5M16.4 8.3V10.5" stroke="#1E3A8A" strokeWidth="1.7" strokeLinecap="round"/>
          <path d="M7.3 15.2C9.2 17.4 14.8 17.4 16.7 15.2" stroke="#1E3A8A" strokeWidth="1.55" strokeLinecap="round"/>
        </svg>
      );
    default:
      return app.kind === 'file_manager'
        ? <FolderOpen size={size} aria-hidden="true" data-opener-icon={app.id || 'file_manager'} className={`shrink-0 ${className}`}/>
        : <Code2 size={size} aria-hidden="true" data-opener-icon="editor" className={`shrink-0 ${className}`}/>;
  }
}

/**
 * 会话顶栏右上角极简纯图标「打开工作区」分割按钮：
 * - 常态无边框、无常驻大段文字，仅展示当前记住默认客户端的小图标 + 极轻下拉切换箭头，与旁边搜索/导出/副屏按钮和谐统一；
 * - 鼠标 hover 图标时通过轻量 Tooltip 展示完整本地化文案（如「用 Cursor 打开」+ 工作区路径），hover 箭头提示切换打开方式；
 * - 下拉列表选任一客户端后立即持久化到 localStorage，跨会话与刷新生效；不可用时自动优雅回落到系统可用首选；
 * - 远端节点 / SSH / 分享只读会话自动优雅隐藏，绝不误开本机路径。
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
  const primaryAriaLabel = `${primaryLabel} · ${workspaceLabel(cwd)}`;
  const primaryTooltip = (
    <div className="flex flex-col gap-0.5">
      <span className="font-medium text-zinc-900">{primaryLabel}</span>
      <span className="max-w-[260px] truncate font-mono text-[11px] text-zinc-400">{cwd}</span>
    </div>
  );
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
        <OpenerAppIcon
          app={app}
          size={15}
          className={selected ? 'text-zinc-800' : 'text-zinc-500'}
        />
        <span className="min-w-0 flex-1 truncate">{displayName}</span>
        {selected && (
          <span className="inline-flex shrink-0 items-center gap-1">
            <span className="rounded bg-sky-100/80 px-1.5 py-0.5 text-[10px] font-medium leading-none text-sky-700 dark:text-sky-300">
              {t('opener.defaultBadge')}
            </span>
            <Check size={13} className="text-sky-600 dark:text-sky-400"/>
          </span>
        )}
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
          <HoverTooltip content={t('opener.refreshApps')} side="bottom" align="end" hoverOnly>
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
      <div className={`group/opener inline-flex h-8 shrink-0 items-center rounded-lg transition-colors ${
        open ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100/80 hover:text-zinc-900'
      }`}>
        <HoverTooltip content={open ? undefined : primaryTooltip} side="bottom" align="end" hoverOnly>
          <button
            type="button"
            disabled={opening}
            data-testid="open-workspace-primary-btn"
            data-opener-id={activeApp.id}
            aria-label={primaryAriaLabel}
            onClick={() => void launchWorkspace(activeApp, false)}
            className="ui-press inline-flex h-8 w-7 items-center justify-center rounded-l-lg transition-colors hover:bg-zinc-200/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <OpenerAppIcon app={activeApp} size={15}/>
          </button>
        </HoverTooltip>
        <span
          aria-hidden="true"
          className={`h-3.5 w-px transition-colors ${
            open ? 'bg-zinc-300/80' : 'bg-transparent group-hover/opener:bg-zinc-200/90'
          }`}
        />
        <HoverTooltip content={open ? undefined : chooseTooltip} side="bottom" align="end" hoverOnly>
          <button
            ref={trigger}
            type="button"
            disabled={opening}
            data-testid="open-workspace-menu-btn"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={chooseTooltip}
            onClick={() => setOpen(current => !current)}
            className={`ui-press inline-flex h-8 w-4 items-center justify-center rounded-r-lg transition-colors hover:bg-zinc-200/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 disabled:cursor-not-allowed disabled:opacity-45 ${
              open ? 'text-zinc-900' : 'text-zinc-400 group-hover/opener:text-zinc-700'
            }`}
          >
            <ChevronDown size={11} strokeWidth={2} className={`transition-transform duration-150 ${open ? 'rotate-180' : ''}`}/>
          </button>
        </HoverTooltip>
      </div>
      {dropdownPortal}
    </div>
  );
}
