import { getRedactedCurrentRoute, isChunkLoadError, normalizeError, redactSensitiveText, redactUrl } from './diagnostics';

export const CHUNK_RELOAD_GUARD_KEY = 'agentdock:chunk-reload-guard';
export const CHUNK_RELOAD_COOLDOWN_MS = 60_000;

export interface ChunkReloadGuardRecord {
  at: number;
  reason: string;
  route: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type ChunkRecoveryOutcome =
  | { action: 'reloaded'; record: ChunkReloadGuardRecord }
  | { action: 'fallback'; error: Error; lastReloadAt: number };

let inMemoryGuard: ChunkReloadGuardRecord | null = null;

function resolveStorage(custom?: StorageLike | null): StorageLike | null {
  if (custom !== undefined) return custom;
  try {
    if (typeof sessionStorage !== 'undefined') return sessionStorage;
  } catch {
    // private mode or sandboxed iframe
  }
  return null;
}

export function readChunkReloadGuard(storage?: StorageLike | null): ChunkReloadGuardRecord | null {
  const store = resolveStorage(storage);
  if (store) {
    try {
      const raw = store.getItem(CHUNK_RELOAD_GUARD_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<ChunkReloadGuardRecord> | null;
      if (parsed && typeof parsed.at === 'number' && Number.isFinite(parsed.at)) {
        return {
          at: parsed.at,
          reason: typeof parsed.reason === 'string' ? parsed.reason : '',
          route: typeof parsed.route === 'string' ? parsed.route : '/'
        };
      }
    } catch {
      return null;
    }
    return null;
  }
  return inMemoryGuard;
}

export function writeChunkReloadGuard(record: ChunkReloadGuardRecord, storage?: StorageLike | null): void {
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(CHUNK_RELOAD_GUARD_KEY, JSON.stringify(record));
      return;
    } catch {
      // fall back to in-memory record
    }
  }
  inMemoryGuard = record;
}

export function clearChunkReloadGuard(storage?: StorageLike | null): void {
  inMemoryGuard = null;
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.removeItem(CHUNK_RELOAD_GUARD_KEY);
    } catch {
      // ignore
    }
  }
}

export function tryRecoverFromChunkError(options: {
  error: unknown;
  storage?: StorageLike | null;
  now?: number;
  cooldownMs?: number;
  route?: string;
  reload?: () => void;
  onExhausted?: (error: Error, lastReloadAt: number) => void;
}): ChunkRecoveryOutcome {
  const error = normalizeError(options.error);
  const now = options.now ?? Date.now();
  const cooldownMs = options.cooldownMs ?? CHUNK_RELOAD_COOLDOWN_MS;
  const existing = readChunkReloadGuard(options.storage);

  if (existing && now - existing.at >= 0 && now - existing.at < cooldownMs) {
    options.onExhausted?.(error, existing.at);
    return { action: 'fallback', error, lastReloadAt: existing.at };
  }

  const record: ChunkReloadGuardRecord = {
    at: now,
    reason: redactSensitiveText(error.message || error.name || 'ChunkLoadError').slice(0, 240),
    route: redactUrl(options.route ?? getRedactedCurrentRoute())
  };
  writeChunkReloadGuard(record, options.storage);

  const reloadFn = options.reload ?? (() => {
    if (typeof window !== 'undefined' && window.location) {
      window.location.reload();
    }
  });
  reloadFn();
  return { action: 'reloaded', record };
}

function isFailedAssetElement(target: EventTarget | null): string | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as { tagName?: string; src?: string; href?: string; getAttribute?: (name: string) => string | null };
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'SCRIPT') {
    const src = el.src || el.getAttribute?.('src') || '';
    if (src && /\/assets\/[^/\s]+\.m?js\b/i.test(src)) return src;
  }
  if (tag === 'LINK') {
    const rel = (el.getAttribute?.('rel') || '').toLowerCase();
    const href = el.href || el.getAttribute?.('href') || '';
    if ((rel === 'stylesheet' || rel === 'modulepreload') && href && /\/assets\/[^/\s]+\.(?:m?js|css)\b/i.test(href)) {
      return href;
    }
  }
  return null;
}

export interface ChunkRecoveryListenerOptions {
  target?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  storage?: StorageLike | null;
  now?: () => number;
  cooldownMs?: number;
  reload?: () => void;
  onFallback?: (error: Error, source: 'vite:preloadError' | 'unhandledrejection' | 'asset-error') => void;
}

/**
 * Installs global stale-chunk / dynamic-import recovery listeners:
 * 1. Vite's official `vite:preloadError` event
 * 2. Unhandled dynamic `import()` rejections (`ChunkLoadError`, `Failed to fetch dynamically imported module`, etc.)
 * 3. Capture-phase `<script>` / `<link>` resource load failures under `/assets/`
 */
export function installChunkRecoveryListeners(options: ChunkRecoveryListenerOptions = {}): () => void {
  const target = options.target ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) return () => undefined;

  const recover = (error: unknown, source: 'vite:preloadError' | 'unhandledrejection' | 'asset-error') => {
    tryRecoverFromChunkError({
      error,
      storage: options.storage,
      now: options.now?.(),
      cooldownMs: options.cooldownMs,
      reload: options.reload,
      onExhausted: err => {
        options.onFallback?.(err, source);
      }
    });
  };

  const onPreloadError = (event: Event) => {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const payload = (event as { payload?: unknown; detail?: unknown }).payload
      ?? (event as { detail?: unknown }).detail
      ?? new Error('Failed to preload dynamic module chunk');
    recover(payload, 'vite:preloadError');
  };

  const onUnhandledRejection = (event: Event) => {
    const reason = (event as PromiseRejectionEvent).reason;
    if (!isChunkLoadError(reason)) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    recover(reason, 'unhandledrejection');
  };

  const onWindowError = (event: Event) => {
    const failedAssetUrl = isFailedAssetElement(event.target);
    if (failedAssetUrl) {
      const err = new Error(`Failed to load static asset: ${redactUrl(failedAssetUrl)}`);
      err.name = 'ChunkLoadError';
      recover(err, 'asset-error');
      return;
    }
    const errEvent = event as ErrorEvent;
    const candidate = errEvent.error ?? errEvent.message;
    if (isChunkLoadError(candidate)) {
      recover(candidate, 'asset-error');
    }
  };

  target.addEventListener('vite:preloadError', onPreloadError);
  target.addEventListener('unhandledrejection', onUnhandledRejection);
  target.addEventListener('error', onWindowError, true);

  return () => {
    target.removeEventListener('vite:preloadError', onPreloadError);
    target.removeEventListener('unhandledrejection', onUnhandledRejection);
    target.removeEventListener('error', onWindowError, true);
  };
}
