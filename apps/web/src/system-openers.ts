import { useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Locale, SystemOpenerApp, SystemOpenerPlatform, SystemOpenersResponse } from '@agent-dock/agent-dock-shared';
import { api } from './api';
import { getCurrentLocale, tWeb } from './i18n';
import { isRemoteNodeId } from './nodes/node-routing';

export const PREFERRED_OPENER_STORAGE_KEY = 'agentdock:preferred-opener-app';
export const SYSTEM_OPENERS_QUERY_KEY = ['system-openers'] as const;

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const listeners = new Set<() => void>();
let fallbackPreferredOpenerId: string | undefined;

function notifyPreferredOpenerChange(): void {
  for (const listener of listeners) listener();
}

function defaultStorage(): StorageLike | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function loadPreferredOpenerId(storage?: StorageLike): string | undefined {
  if (storage !== undefined) {
    try {
      const raw = storage.getItem(PREFERRED_OPENER_STORAGE_KEY)?.trim();
      return raw || undefined;
    } catch {
      return undefined;
    }
  }
  const activeStorage = defaultStorage();
  if (!activeStorage) return fallbackPreferredOpenerId;
  try {
    const raw = activeStorage.getItem(PREFERRED_OPENER_STORAGE_KEY)?.trim();
    if (raw) {
      fallbackPreferredOpenerId = raw;
      return raw;
    }
    fallbackPreferredOpenerId = undefined;
    return undefined;
  } catch {
    return fallbackPreferredOpenerId;
  }
}

export function savePreferredOpenerId(appId: string, storage?: StorageLike): void {
  const normalized = appId.trim();
  if (!normalized) return;
  if (storage !== undefined) {
    try {
      storage.setItem(PREFERRED_OPENER_STORAGE_KEY, normalized);
    } catch {
      // 隐私模式或存储受限时忽略持久化错误。
    }
    notifyPreferredOpenerChange();
    return;
  }
  fallbackPreferredOpenerId = normalized;
  const activeStorage = defaultStorage();
  if (activeStorage) {
    try {
      activeStorage.setItem(PREFERRED_OPENER_STORAGE_KEY, normalized);
    } catch {
      // 隐私模式或存储受限时退回当前会话内存记忆。
    }
  }
  notifyPreferredOpenerChange();
}

export function resetPreferredOpenerForTest(): void {
  fallbackPreferredOpenerId = undefined;
  const activeStorage = defaultStorage();
  if (activeStorage) {
    try {
      activeStorage.removeItem(PREFERRED_OPENER_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  notifyPreferredOpenerChange();
}

export function usePreferredOpenerId(): string | undefined {
  return useSyncExternalStore(
    onStoreChange => {
      listeners.add(onStoreChange);
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === PREFERRED_OPENER_STORAGE_KEY) {
          fallbackPreferredOpenerId = event.newValue?.trim() || undefined;
          onStoreChange();
        }
      };
      if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
      return () => {
        listeners.delete(onStoreChange);
        if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
      };
    },
    () => loadPreferredOpenerId(),
    () => loadPreferredOpenerId()
  );
}

export function resolvePreferredOpener(
  openers: SystemOpenersResponse | undefined,
  preferredId: string | undefined
): SystemOpenerApp | undefined {
  if (!openers?.apps.length) return undefined;
  const available = openers.apps.filter(app => app.available);
  if (!available.length) return undefined;
  if (preferredId) {
    const matched = available.find(app => app.id === preferredId);
    if (matched) return matched;
  }
  return available.find(app => app.id === openers.defaultAppId) ?? available[0];
}

export function resolvePreferredEditor(
  openers: SystemOpenersResponse | undefined,
  preferredId: string | undefined
): SystemOpenerApp | undefined {
  if (!openers?.apps.length) return undefined;
  const editors = openers.apps.filter(app => app.available && app.kind === 'editor');
  if (!editors.length) return undefined;
  if (preferredId) {
    const matched = editors.find(app => app.id === preferredId);
    if (matched) return matched;
  }
  const defaultEditor = editors.find(app => app.id === openers.defaultAppId);
  return defaultEditor ?? editors[0];
}

export function resolveFileManagerApp(openers: SystemOpenersResponse | undefined): SystemOpenerApp | undefined {
  if (!openers?.apps.length) return undefined;
  return openers.apps.find(app => app.available && app.kind === 'file_manager')
    ?? openers.apps.find(app => app.kind === 'file_manager');
}

export function localizeOpenerName(
  app: Pick<SystemOpenerApp, 'kind' | 'name'>,
  platform: SystemOpenerPlatform,
  locale: Locale = getCurrentLocale()
): string {
  if (app.kind === 'file_manager') {
    return tWeb(`opener.fileManager.${platform}`, undefined, locale);
  }
  return app.name;
}

export function formatOpenWithAppLabel(
  app: Pick<SystemOpenerApp, 'kind' | 'name'>,
  platform: SystemOpenerPlatform,
  locale: Locale = getCurrentLocale()
): string {
  const displayName = localizeOpenerName(app, platform, locale);
  const startsWithCjk = /[\u4e00-\u9fff]/.test(displayName[0] ?? '');
  return tWeb(
    startsWithCjk ? 'opener.openWithCompact' : 'opener.openWith',
    { app: displayName },
    locale
  );
}

export function formatRevealInFileManagerLabel(
  platform: SystemOpenerPlatform,
  isDirectory: boolean,
  locale: Locale = getCurrentLocale()
): string {
  const target = isDirectory ? 'dir' : 'file';
  return tWeb(`opener.reveal.${platform}.${target}`, undefined, locale);
}

export type LocalOpenEligibility =
  | { allowed: true }
  | { allowed: false; reason: 'remote_node' | 'ssh' | 'restricted' | 'missing_cwd' };

/**
 * 判断当前会话是否允许直接调用本机客户端打开工作区/路径：
 * - 远端联邦节点会话、SSH 远端会话与受限分享链接会话一律禁止，避免误开本地路径。
 */
export function evaluateLocalOpenEligibility(input: {
  nodeId?: string | null;
  sshHost?: string | null;
  cwd?: string | null;
  accessKind?: 'master' | 'session';
  requireCwd?: boolean;
}): LocalOpenEligibility {
  if (input.accessKind === 'session') return { allowed: false, reason: 'restricted' };
  if (isRemoteNodeId(input.nodeId)) return { allowed: false, reason: 'remote_node' };
  if (input.sshHost?.trim()) return { allowed: false, reason: 'ssh' };
  if (input.requireCwd !== false && !input.cwd?.trim()) return { allowed: false, reason: 'missing_cwd' };
  return { allowed: true };
}

export function formatOpenPathError(error: unknown, locale: Locale = getCurrentLocale()): string {
  const code = (error as { code?: unknown })?.code;
  const status = (error as { status?: unknown })?.status;
  if (code === 'PATH_NOT_FOUND' || status === 404) {
    return tWeb('opener.error.notFound', undefined, locale);
  }
  if (code === 'OPENER_UNAVAILABLE') {
    return tWeb('opener.error.unavailable', undefined, locale);
  }
  if (code === 'REMOTE_NODE_UNSUPPORTED') {
    return tWeb('opener.error.remote', undefined, locale);
  }
  if (code === 'FORBIDDEN' || status === 403) {
    return tWeb('opener.error.forbidden', undefined, locale);
  }
  const message = error instanceof Error ? error.message : String(error);
  return tWeb('opener.error.failed', { message }, locale);
}

export function useSystemOpeners(enabled: boolean) {
  return useQuery({
    queryKey: SYSTEM_OPENERS_QUERY_KEY,
    queryFn: () => api.systemOpeners(),
    enabled,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false
  });
}
