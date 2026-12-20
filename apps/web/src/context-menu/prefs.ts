import { useSyncExternalStore } from 'react';

export const CUSTOM_CONTEXT_MENU_STORAGE_KEY = 'agentdock:custom-context-menu';

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const listeners = new Set<() => void>();

function notifyChange(): void {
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

/**
 * 读取全局自定义右键菜单开关（默认开启；显式写入 `'false'` 或 `'0'` 时关闭并回退浏览器原生菜单）。
 */
export function loadCustomContextMenuEnabled(
  storage: StorageLike | undefined = defaultStorage()
): boolean {
  if (!storage) return true;
  try {
    const raw = storage.getItem(CUSTOM_CONTEXT_MENU_STORAGE_KEY);
    if (raw === null) return true;
    const normalized = raw.trim().toLowerCase();
    return normalized !== 'false' && normalized !== '0';
  } catch {
    return true;
  }
}

export function setCustomContextMenuEnabled(
  enabled: boolean,
  storage: StorageLike | undefined = defaultStorage()
): void {
  if (storage) {
    try {
      storage.setItem(CUSTOM_CONTEXT_MENU_STORAGE_KEY, enabled ? 'true' : 'false');
    } catch {
      // 忽略隐私模式或配额受限错误
    }
  }
  notifyChange();
}

export function useCustomContextMenuEnabled(): boolean {
  return useSyncExternalStore(
    onStoreChange => {
      listeners.add(onStoreChange);
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === CUSTOM_CONTEXT_MENU_STORAGE_KEY) onStoreChange();
      };
      if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
      return () => {
        listeners.delete(onStoreChange);
        if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
      };
    },
    () => loadCustomContextMenuEnabled(),
    () => true
  );
}
