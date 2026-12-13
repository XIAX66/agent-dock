import { useSyncExternalStore } from 'react';

export type ComposerSendShortcut = 'enter' | 'mod-enter' | 'button-only';
export type ComposerEditorMode = 'rich' | 'plain';

export const DEFAULT_COMPOSER_SEND_SHORTCUT: ComposerSendShortcut = 'enter';
export const COMPOSER_SEND_SHORTCUT_STORAGE_KEY = 'agentdock:composer-send-shortcut';

export const DEFAULT_COMPOSER_EDITOR_MODE: ComposerEditorMode = 'rich';
export const COMPOSER_EDITOR_MODE_STORAGE_KEY = 'agentdock:composer-editor-mode';

const BROADCAST_CHANNEL_NAME = 'agentdock:composer-prefs';

export function isComposerSendShortcut(value: unknown): value is ComposerSendShortcut {
  return value === 'enter' || value === 'mod-enter' || value === 'button-only';
}

export function isComposerEditorMode(value: unknown): value is ComposerEditorMode {
  return value === 'rich' || value === 'plain';
}

function readStoredSendShortcut(): ComposerSendShortcut {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_COMPOSER_SEND_SHORTCUT;
    const raw = localStorage.getItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY);
    return isComposerSendShortcut(raw) ? raw : DEFAULT_COMPOSER_SEND_SHORTCUT;
  } catch {
    return DEFAULT_COMPOSER_SEND_SHORTCUT;
  }
}

function readStoredEditorMode(): ComposerEditorMode {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_COMPOSER_EDITOR_MODE;
    const raw = localStorage.getItem(COMPOSER_EDITOR_MODE_STORAGE_KEY);
    return isComposerEditorMode(raw) ? raw : DEFAULT_COMPOSER_EDITOR_MODE;
  } catch {
    return DEFAULT_COMPOSER_EDITOR_MODE;
  }
}

let currentSendShortcut: ComposerSendShortcut = readStoredSendShortcut();
let currentEditorMode: ComposerEditorMode = readStoredEditorMode();
const sendShortcutListeners = new Set<() => void>();
const editorModeListeners = new Set<() => void>();
let broadcastChannel: BroadcastChannel | null = null;
let crossTabBound = false;

function notifySendShortcut(): void {
  for (const listener of sendShortcutListeners) listener();
}

function notifyEditorMode(): void {
  for (const listener of editorModeListeners) listener();
}

function applySendShortcut(next: ComposerSendShortcut, options: { persist?: boolean; broadcast?: boolean } = {}): void {
  if (!isComposerSendShortcut(next)) return;
  const changed = currentSendShortcut !== next;
  currentSendShortcut = next;
  if (options.persist !== false) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, next);
      }
    } catch {
      /* ignore storage errors in private mode */
    }
  }
  if (options.broadcast && typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastChannel ??= new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      broadcastChannel.postMessage({ sendShortcut: next });
    } catch {
      /* ignore */
    }
  }
  if (changed) notifySendShortcut();
}

function applyEditorMode(next: ComposerEditorMode, options: { persist?: boolean; broadcast?: boolean } = {}): void {
  if (!isComposerEditorMode(next)) return;
  const changed = currentEditorMode !== next;
  currentEditorMode = next;
  if (options.persist !== false) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(COMPOSER_EDITOR_MODE_STORAGE_KEY, next);
      }
    } catch {
      /* ignore storage errors in private mode */
    }
  }
  if (options.broadcast && typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastChannel ??= new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      broadcastChannel.postMessage({ editorMode: next });
    } catch {
      /* ignore */
    }
  }
  if (changed) notifyEditorMode();
}

function ensureCrossTabSync(): void {
  if (crossTabBound || typeof window === 'undefined') return;
  crossTabBound = true;
  window.addEventListener('storage', event => {
    if (event.key === COMPOSER_SEND_SHORTCUT_STORAGE_KEY) {
      const next = isComposerSendShortcut(event.newValue) ? event.newValue : DEFAULT_COMPOSER_SEND_SHORTCUT;
      applySendShortcut(next, { persist: false, broadcast: false });
      return;
    }
    if (event.key === COMPOSER_EDITOR_MODE_STORAGE_KEY) {
      const next = isComposerEditorMode(event.newValue) ? event.newValue : DEFAULT_COMPOSER_EDITOR_MODE;
      applyEditorMode(next, { persist: false, broadcast: false });
    }
  });
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastChannel ??= new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      broadcastChannel.addEventListener('message', event => {
        const data = event.data as { sendShortcut?: unknown; editorMode?: unknown } | null;
        if (data && isComposerSendShortcut(data.sendShortcut)) {
          applySendShortcut(data.sendShortcut, { persist: false, broadcast: false });
        }
        if (data && isComposerEditorMode(data.editorMode)) {
          applyEditorMode(data.editorMode, { persist: false, broadcast: false });
        }
      });
    } catch {
      /* ignore */
    }
  }
}

export function getComposerSendShortcut(): ComposerSendShortcut {
  return currentSendShortcut;
}

export function setComposerSendShortcut(shortcut: ComposerSendShortcut): void {
  applySendShortcut(shortcut, { persist: true, broadcast: true });
}

export function subscribeComposerSendShortcut(listener: () => void): () => void {
  ensureCrossTabSync();
  sendShortcutListeners.add(listener);
  return () => {
    sendShortcutListeners.delete(listener);
  };
}

export function useComposerSendShortcut(): ComposerSendShortcut {
  return useSyncExternalStore(
    subscribeComposerSendShortcut,
    getComposerSendShortcut,
    () => DEFAULT_COMPOSER_SEND_SHORTCUT
  );
}

export function getComposerEditorMode(): ComposerEditorMode {
  return currentEditorMode;
}

export function setComposerEditorMode(mode: ComposerEditorMode): void {
  applyEditorMode(mode, { persist: true, broadcast: true });
}

export function subscribeComposerEditorMode(listener: () => void): () => void {
  ensureCrossTabSync();
  editorModeListeners.add(listener);
  return () => {
    editorModeListeners.delete(listener);
  };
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
  currentSendShortcut = options.sendShortcut ?? DEFAULT_COMPOSER_SEND_SHORTCUT;
  currentEditorMode = options.editorMode ?? DEFAULT_COMPOSER_EDITOR_MODE;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY);
      localStorage.removeItem(COMPOSER_EDITOR_MODE_STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
  notifySendShortcut();
  notifyEditorMode();
}
