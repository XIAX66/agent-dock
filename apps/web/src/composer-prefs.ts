import { useSyncExternalStore } from 'react';

export type ComposerSendShortcut = 'enter' | 'mod-enter' | 'button-only';
export type ComposerEditorMode = 'rich' | 'plain';

export const DEFAULT_COMPOSER_SEND_SHORTCUT: ComposerSendShortcut = 'enter';
export const COMPOSER_SEND_SHORTCUT_STORAGE_KEY = 'agentdock:composer-send-shortcut';

export const DEFAULT_COMPOSER_EDITOR_MODE: ComposerEditorMode = 'rich';
export const COMPOSER_EDITOR_MODE_STORAGE_KEY = 'agentdock:composer-editor-mode';

const BROADCAST_CHANNEL_NAME = 'agentdock:composer-prefs';

interface PrefVersion {
  clock: number;
  tabId: string;
}

interface PrefBroadcastPayload {
  sendShortcut?: unknown;
  sendShortcutVersion?: unknown;
  editorMode?: unknown;
  editorModeVersion?: unknown;
}

export interface ComposerPrefsStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ComposerPrefsBroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  close?(): void;
}

export interface ComposerPrefsStoreOptions {
  tabId?: string;
  getStorage?: () => ComposerPrefsStorageLike | undefined;
  createBroadcastChannel?: (name: string) => ComposerPrefsBroadcastChannelLike | null;
  addStorageListener?: (listener: (event: { key: string | null; newValue?: string | null }) => void) => () => void;
}

export function isComposerSendShortcut(value: unknown): value is ComposerSendShortcut {
  return value === 'enter' || value === 'mod-enter' || value === 'button-only';
}

export function isComposerEditorMode(value: unknown): value is ComposerEditorMode {
  return value === 'rich' || value === 'plain';
}

function isPrefVersion(value: unknown): value is PrefVersion {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.clock === 'number'
    && Number.isFinite(candidate.clock)
    && candidate.clock >= 0
    && typeof candidate.tabId === 'string';
}

function compareVersions(a: PrefVersion, b: PrefVersion): number {
  if (a.clock !== b.clock) return a.clock - b.clock;
  if (a.tabId === b.tabId) return 0;
  return a.tabId < b.tabId ? -1 : 1;
}

function defaultGetStorage(): ComposerPrefsStorageLike | undefined {
  return typeof localStorage !== 'undefined' ? localStorage : undefined;
}

function defaultCreateBroadcastChannel(name: string): ComposerPrefsBroadcastChannelLike | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  try {
    return new BroadcastChannel(name);
  } catch {
    return null;
  }
}

function defaultAddStorageListener(
  listener: (event: { key: string | null; newValue?: string | null }) => void
): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const wrapped = (event: StorageEvent) => {
    listener({ key: event.key, newValue: event.newValue });
  };
  window.addEventListener('storage', wrapped);
  return () => {
    window.removeEventListener('storage', wrapped);
  };
}

let nextTabSeq = 0;

export function createComposerPrefsStore(options: ComposerPrefsStoreOptions = {}) {
  const tabId = options.tabId ?? `tab-${Date.now().toString(36)}-${++nextTabSeq}-${Math.random().toString(36).slice(2, 8)}`;
  const getStorage = options.getStorage ?? defaultGetStorage;
  const createBroadcastChannel = options.createBroadcastChannel ?? defaultCreateBroadcastChannel;
  const addStorageListener = options.addStorageListener ?? defaultAddStorageListener;

  const readStorageRaw = (key: string): { available: true; value: string | null } | { available: false } => {
    try {
      const storage = getStorage();
      if (!storage) return { available: false };
      return { available: true, value: storage.getItem(key) };
    } catch {
      return { available: false };
    }
  };

  const writeStorageRaw = (key: string, value: string): boolean => {
    try {
      const storage = getStorage();
      if (!storage) return false;
      storage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  };

  const parseSendShortcut = (raw: string | null): ComposerSendShortcut =>
    isComposerSendShortcut(raw) ? raw : DEFAULT_COMPOSER_SEND_SHORTCUT;

  const parseEditorMode = (raw: string | null): ComposerEditorMode =>
    isComposerEditorMode(raw) ? raw : DEFAULT_COMPOSER_EDITOR_MODE;

  const initialSendShortcut = readStorageRaw(COMPOSER_SEND_SHORTCUT_STORAGE_KEY);
  const initialEditorMode = readStorageRaw(COMPOSER_EDITOR_MODE_STORAGE_KEY);

  let currentSendShortcut: ComposerSendShortcut = initialSendShortcut.available
    ? parseSendShortcut(initialSendShortcut.value)
    : DEFAULT_COMPOSER_SEND_SHORTCUT;
  let currentEditorMode: ComposerEditorMode = initialEditorMode.available
    ? parseEditorMode(initialEditorMode.value)
    : DEFAULT_COMPOSER_EDITOR_MODE;

  let lamportClock = 0;
  let sendShortcutVersion: PrefVersion = { clock: 0, tabId: '' };
  let editorModeVersion: PrefVersion = { clock: 0, tabId: '' };

  const sendShortcutListeners = new Set<() => void>();
  const editorModeListeners = new Set<() => void>();
  let broadcastChannel: ComposerPrefsBroadcastChannelLike | null = null;
  let crossTabBound = false;
  let unbindStorageListener: (() => void) | null = null;

  const notifySendShortcut = (): void => {
    for (const listener of sendShortcutListeners) listener();
  };

  const notifyEditorMode = (): void => {
    for (const listener of editorModeListeners) listener();
  };

  const getChannel = (): ComposerPrefsBroadcastChannelLike | null => {
    if (!broadcastChannel) {
      broadcastChannel = createBroadcastChannel(BROADCAST_CHANNEL_NAME);
    }
    return broadcastChannel;
  };

  const postBroadcast = (payload: PrefBroadcastPayload): void => {
    try {
      getChannel()?.postMessage(payload);
    } catch {
      /* ignore broadcast errors */
    }
  };

  const reconcileSendShortcutFromRemote = (incomingValue: unknown, incomingVersion?: unknown): void => {
    const validVersion = isPrefVersion(incomingVersion) ? incomingVersion : undefined;
    if (validVersion) {
      lamportClock = Math.max(lamportClock, validVersion.clock);
    }
    const stored = readStorageRaw(COMPOSER_SEND_SHORTCUT_STORAGE_KEY);
    if (stored.available) {
      const persisted = parseSendShortcut(stored.value);
      if (validVersion && compareVersions(validVersion, sendShortcutVersion) > 0) {
        sendShortcutVersion = validVersion;
      }
      if (currentSendShortcut !== persisted) {
        currentSendShortcut = persisted;
        notifySendShortcut();
      }
      return;
    }
    if (!isComposerSendShortcut(incomingValue)) return;
    if (validVersion) {
      if (compareVersions(validVersion, sendShortcutVersion) <= 0) return;
      sendShortcutVersion = validVersion;
    }
    if (currentSendShortcut !== incomingValue) {
      currentSendShortcut = incomingValue;
      notifySendShortcut();
    }
  };

  const reconcileEditorModeFromRemote = (incomingValue: unknown, incomingVersion?: unknown): void => {
    const validVersion = isPrefVersion(incomingVersion) ? incomingVersion : undefined;
    if (validVersion) {
      lamportClock = Math.max(lamportClock, validVersion.clock);
    }
    const stored = readStorageRaw(COMPOSER_EDITOR_MODE_STORAGE_KEY);
    if (stored.available) {
      const persisted = parseEditorMode(stored.value);
      if (validVersion && compareVersions(validVersion, editorModeVersion) > 0) {
        editorModeVersion = validVersion;
      }
      if (currentEditorMode !== persisted) {
        currentEditorMode = persisted;
        notifyEditorMode();
      }
      return;
    }
    if (!isComposerEditorMode(incomingValue)) return;
    if (validVersion) {
      if (compareVersions(validVersion, editorModeVersion) <= 0) return;
      editorModeVersion = validVersion;
    }
    if (currentEditorMode !== incomingValue) {
      currentEditorMode = incomingValue;
      notifyEditorMode();
    }
  };

  const ensureCrossTabSync = (): void => {
    if (crossTabBound) return;
    crossTabBound = true;
    unbindStorageListener = addStorageListener(event => {
      if (event.key === null) {
        reconcileSendShortcutFromRemote(DEFAULT_COMPOSER_SEND_SHORTCUT);
        reconcileEditorModeFromRemote(DEFAULT_COMPOSER_EDITOR_MODE);
        return;
      }
      if (event.key === COMPOSER_SEND_SHORTCUT_STORAGE_KEY) {
        const fallback = isComposerSendShortcut(event.newValue) ? event.newValue : DEFAULT_COMPOSER_SEND_SHORTCUT;
        reconcileSendShortcutFromRemote(fallback);
        return;
      }
      if (event.key === COMPOSER_EDITOR_MODE_STORAGE_KEY) {
        const fallback = isComposerEditorMode(event.newValue) ? event.newValue : DEFAULT_COMPOSER_EDITOR_MODE;
        reconcileEditorModeFromRemote(fallback);
      }
    });
    const channel = getChannel();
    if (channel) {
      try {
        channel.addEventListener('message', event => {
          const data = event.data as PrefBroadcastPayload | null;
          if (!data || typeof data !== 'object') return;
          if (data.sendShortcut !== undefined) {
            reconcileSendShortcutFromRemote(data.sendShortcut, data.sendShortcutVersion);
          }
          if (data.editorMode !== undefined) {
            reconcileEditorModeFromRemote(data.editorMode, data.editorModeVersion);
          }
        });
      } catch {
        /* ignore */
      }
    }
  };

  const setSendShortcut = (next: ComposerSendShortcut): void => {
    if (!isComposerSendShortcut(next)) return;
    ensureCrossTabSync();
    const stored = readStorageRaw(COMPOSER_SEND_SHORTCUT_STORAGE_KEY);
    if (stored.available) {
      const persisted = parseSendShortcut(stored.value);
      if (persisted === next) {
        // 与持久化值一致时跳过重复写盘与广播，但同步校正可能滞后的本地内存态。
        if (currentSendShortcut !== next) {
          currentSendShortcut = next;
          notifySendShortcut();
        }
        return;
      }
      writeStorageRaw(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, next);
    } else if (currentSendShortcut === next) {
      return;
    }

    const changed = currentSendShortcut !== next;
    currentSendShortcut = next;
    lamportClock += 1;
    sendShortcutVersion = { clock: lamportClock, tabId };
    postBroadcast({ sendShortcut: next, sendShortcutVersion });
    if (changed) notifySendShortcut();
  };

  const setEditorMode = (next: ComposerEditorMode): void => {
    if (!isComposerEditorMode(next)) return;
    ensureCrossTabSync();
    const stored = readStorageRaw(COMPOSER_EDITOR_MODE_STORAGE_KEY);
    if (stored.available) {
      const persisted = parseEditorMode(stored.value);
      if (persisted === next) {
        if (currentEditorMode !== next) {
          currentEditorMode = next;
          notifyEditorMode();
        }
        return;
      }
      writeStorageRaw(COMPOSER_EDITOR_MODE_STORAGE_KEY, next);
    } else if (currentEditorMode === next) {
      return;
    }

    const changed = currentEditorMode !== next;
    currentEditorMode = next;
    lamportClock += 1;
    editorModeVersion = { clock: lamportClock, tabId };
    postBroadcast({ editorMode: next, editorModeVersion });
    if (changed) notifyEditorMode();
  };

  const subscribeSendShortcut = (listener: () => void): () => void => {
    ensureCrossTabSync();
    sendShortcutListeners.add(listener);
    return () => {
      sendShortcutListeners.delete(listener);
    };
  };

  const subscribeEditorMode = (listener: () => void): () => void => {
    ensureCrossTabSync();
    editorModeListeners.add(listener);
    return () => {
      editorModeListeners.delete(listener);
    };
  };

  const reset = (
    resetOptions: { sendShortcut?: ComposerSendShortcut; editorMode?: ComposerEditorMode } = {}
  ): void => {
    currentSendShortcut = resetOptions.sendShortcut ?? DEFAULT_COMPOSER_SEND_SHORTCUT;
    currentEditorMode = resetOptions.editorMode ?? DEFAULT_COMPOSER_EDITOR_MODE;
    lamportClock = 0;
    sendShortcutVersion = { clock: 0, tabId: '' };
    editorModeVersion = { clock: 0, tabId: '' };
    unbindStorageListener?.();
    unbindStorageListener = null;
    try {
      broadcastChannel?.close?.();
    } catch {
      /* ignore */
    }
    broadcastChannel = null;
    crossTabBound = false;
    try {
      const storage = getStorage();
      storage?.removeItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY);
      storage?.removeItem(COMPOSER_EDITOR_MODE_STORAGE_KEY);
    } catch {
      /* ignore */
    }
    notifySendShortcut();
    notifyEditorMode();
  };

  return {
    getSendShortcut: () => currentSendShortcut,
    setSendShortcut,
    subscribeSendShortcut,
    getEditorMode: () => currentEditorMode,
    setEditorMode,
    subscribeEditorMode,
    reset
  };
}

const defaultStore = createComposerPrefsStore();

export function getComposerSendShortcut(): ComposerSendShortcut {
  return defaultStore.getSendShortcut();
}

export function setComposerSendShortcut(shortcut: ComposerSendShortcut): void {
  defaultStore.setSendShortcut(shortcut);
}

export function subscribeComposerSendShortcut(listener: () => void): () => void {
  return defaultStore.subscribeSendShortcut(listener);
}

export function useComposerSendShortcut(): ComposerSendShortcut {
  return useSyncExternalStore(
    subscribeComposerSendShortcut,
    getComposerSendShortcut,
    () => DEFAULT_COMPOSER_SEND_SHORTCUT
  );
}

export function getComposerEditorMode(): ComposerEditorMode {
  return defaultStore.getEditorMode();
}

export function setComposerEditorMode(mode: ComposerEditorMode): void {
  defaultStore.setEditorMode(mode);
}

export function subscribeComposerEditorMode(listener: () => void): () => void {
  return defaultStore.subscribeEditorMode(listener);
}

export function useComposerEditorMode(): ComposerEditorMode {
  return useSyncExternalStore(
    subscribeComposerEditorMode,
    getComposerEditorMode,
    () => DEFAULT_COMPOSER_EDITOR_MODE
  );
}

/** 仅用于单测重置内存与 localStorage 状态。 */
export function resetComposerPrefsForTest(
  options: { sendShortcut?: ComposerSendShortcut; editorMode?: ComposerEditorMode } = {}
): void {
  defaultStore.reset(options);
}
