import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SystemOpenersResponse } from '@agent-dock/agent-dock-shared';
import { useLocale } from '../i18n';
import { setThemeMode, useResolvedTheme } from '../theme';
import { ContextMenuSurface } from './ContextMenuSurface';
import { isElectronDesktop, isSecureClipboardContext } from './desktop-clipboard';
import { findSessionContextMenuScope } from './dom-registries';
import { elementFromEventTarget, shouldBypassCustomContextMenu } from './escape-hatch';
import { useCustomContextMenuEnabled } from './prefs';
import { resolveGlobalContextMenu } from './resolvers';
import type { ContextMenuEnvironment, ContextMenuSpec } from './types';

export const CONTEXT_MENU_OPEN_EVENT = 'agentdock:context-menu-open';

export interface ContextMenuController {
  openMenu(spec: ContextMenuSpec): void;
  closeMenu(restoreFocus?: boolean): void;
  shouldBypassEvent(event: { shiftKey: boolean; target: EventTarget | null }): boolean;
  enabled: boolean;
}

const ContextMenuContext = createContext<ContextMenuController | null>(null);

export function useContextMenu(): ContextMenuController {
  const ctx = useContext(ContextMenuContext);
  if (ctx) return ctx;
  // 单元测试或独立组件树未包裹 Provider 时提供无害空实现，避免崩溃。
  return {
    openMenu: () => undefined,
    closeMenu: () => undefined,
    shouldBypassEvent: () => true,
    enabled: false
  };
}

export interface ContextMenuProviderProps {
  children: ReactNode;
  isRestricted: boolean;
  larkConfigured: boolean;
  openers?: SystemOpenersResponse;
  onRefreshOpeners?(): void;
  onNewSession(): void;
  onOpenSettings(): void;
  onNotify(text: string, tone?: 'info' | 'success' | 'error'): void;
}

/**
 * 全局右键菜单单例宿主与调度器：
 * - 在 document 冒泡阶段监听 contextmenu：专有域组件（会话/项目/便签/看板/论文/文件树/终端）先通过
 *   useContextMenuTrigger 声明并 preventDefault，冒泡到 document 见 defaultPrevented 自动跳过，杜绝双菜单；
 * - 统一执行四重原生逃生闸门与「仅局域网非 HTTPS 输入框放行原生」策略；
 * - 打开任何菜单时广播 `agentdock:context-menu-open` 以自动收起左键划词浮层等其他浮层。
 */
export function ContextMenuProvider({
  children,
  isRestricted,
  larkConfigured,
  openers,
  onRefreshOpeners,
  onNewSession,
  onOpenSettings,
  onNotify
}: ContextMenuProviderProps) {
  const locale = useLocale();
  const resolvedTheme = useResolvedTheme();
  const enabled = useCustomContextMenuEnabled();
  const [spec, setSpec] = useState<ContextMenuSpec | null>(null);
  const specRef = useRef<ContextMenuSpec | null>(null);
  specRef.current = spec;
  const lastPointerTypeRef = useRef<string | null>(null);

  const envRef = useRef<ContextMenuEnvironment>({
    locale,
    resolvedTheme,
    isRestricted,
    isElectron: isElectronDesktop(),
    isSecureContext: isSecureClipboardContext(),
    larkConfigured,
    openers,
    onRefreshOpeners,
    onNewSession,
    onToggleTheme: () => setThemeMode(resolvedTheme === 'dark' ? 'light' : 'dark'),
    onOpenSettings,
    notify: onNotify,
    findSessionScope: findSessionContextMenuScope
  });
  envRef.current = {
    locale,
    resolvedTheme,
    isRestricted,
    isElectron: isElectronDesktop(),
    isSecureContext: isSecureClipboardContext(),
    larkConfigured,
    openers,
    onRefreshOpeners,
    onNewSession,
    onToggleTheme: () => setThemeMode(resolvedTheme === 'dark' ? 'light' : 'dark'),
    onOpenSettings,
    notify: onNotify,
    findSessionScope: findSessionContextMenuScope
  };

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const openMenu = useCallback((nextSpec: ContextMenuSpec) => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(CONTEXT_MENU_OPEN_EVENT, { detail: { source: 'global' } }));
    }
    setSpec(nextSpec);
  }, []);

  const closeMenu = useCallback((restoreFocus = false) => {
    const current = specRef.current;
    setSpec(null);
    current?.onClose?.();
    if (restoreFocus && current?.anchor) {
      const anchor = current.anchor;
      requestAnimationFrame(() => anchor.focus());
    }
  }, []);

  const shouldBypassEvent = useCallback((event: { shiftKey: boolean; target: EventTarget | null }) => {
    return shouldBypassCustomContextMenu({
      enabled: enabledRef.current,
      shiftKey: event.shiftKey,
      target: event.target,
      lastPointerType: lastPointerTypeRef.current,
      isElectron: isElectronDesktop(),
      isSecureContext: typeof window !== 'undefined' && Boolean(window.isSecureContext)
    });
  }, []);

  useEffect(() => {
    if (!enabled) setSpec(null);
  }, [enabled]);

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const onPointerDown = (event: PointerEvent) => {
      lastPointerTypeRef.current = event.pointerType || null;
    };

    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const targetEl = elementFromEventTarget(event.target);
      if (targetEl?.closest('[data-agentdock-context-menu]')) {
        event.preventDefault();
        return;
      }

      if (shouldBypassCustomContextMenu({
        enabled: enabledRef.current,
        shiftKey: event.shiftKey,
        target: event.target,
        lastPointerType: lastPointerTypeRef.current,
        isElectron: isElectronDesktop(),
        isSecureContext: typeof window !== 'undefined' && Boolean(window.isSecureContext)
      })) {
        setSpec(null);
        return;
      }

      if (!targetEl) return;
      const resolved = resolveGlobalContextMenu({
        target: targetEl,
        point: { x: event.clientX, y: event.clientY },
        env: envRef.current,
        selection: typeof window !== 'undefined' ? window.getSelection() : null
      });
      event.preventDefault();
      openMenu(resolved);
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('contextmenu', onContextMenu, false);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('contextmenu', onContextMenu, false);
    };
  }, [openMenu]);

  const controller = useMemo<ContextMenuController>(
    () => ({ openMenu, closeMenu, shouldBypassEvent, enabled }),
    [openMenu, closeMenu, shouldBypassEvent, enabled]
  );

  return (
    <ContextMenuContext.Provider value={controller}>
      {children}
      <ContextMenuSurface spec={spec} onClose={closeMenu} onNotify={onNotify} />
    </ContextMenuContext.Provider>
  );
}
