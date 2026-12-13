import { useSyncExternalStore } from 'react';

export type ComposerSendShortcut = 'enter' | 'mod-enter' | 'button-only';

export const DEFAULT_COMPOSER_SEND_SHORTCUT: ComposerSendShortcut = 'enter';
export const COMPOSER_SEND_SHORTCUT_STORAGE_KEY = 'agentdock:composer-send-shortcut';
const BROADCAST_CHANNEL_NAME = 'agentdock:composer-prefs';

export function isComposerSendShortcut(value: unknown): value is ComposerSendShortcut {
  return value === 'enter' || value === 'mod-enter' || value === 'button-only';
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

let currentSendShortcut: ComposerSendShortcut = readStoredSendShortcut();
const listeners = new Set<() => void>();
let broadcastChannel: BroadcastChannel | null = null;
let crossTabBound = false;

function notify(): void {
  for (const listener of listeners) listener();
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
  if (changed) notify();
}

function ensureCrossTabSync(): void {
  if (crossTabBound || typeof window === 'undefined') return;
  crossTabBound = true;
  window.addEventListener('storage', event => {
    if (event.key !== COMPOSER_SEND_SHORTCUT_STORAGE_KEY) return;
    const next = isComposerSendShortcut(event.newValue) ? event.newValue : DEFAULT_COMPOSER_SEND_SHORTCUT;
    applySendShortcut(next, { persist: false, broadcast: false });
  });
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastChannel ??= new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      broadcastChannel.addEventListener('message', event => {
        const data = event.data as { sendShortcut?: unknown } | null;
        if (data && isComposerSendShortcut(data.sendShortcut)) {
          applySendShortcut(data.sendShortcut, { persist: false, broadcast: false });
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
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useComposerSendShortcut(): ComposerSendShortcut {
  return useSyncExternalStore(
    subscribeComposerSendShortcut,
    getComposerSendShortcut,
    () => DEFAULT_COMPOSER_SEND_SHORTCUT
  );
}

/** 仅用于单测重置内存与 localStorage 状态。 */
export function resetComposerPrefsForTest(shortcut: ComposerSendShortcut = DEFAULT_COMPOSER_SEND_SHORTCUT): void {
  currentSendShortcut = shortcut;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
  notify();
}
