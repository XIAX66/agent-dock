/**
 * External surface state store that preserves user-modified `$state` and local UI state
 * (active Tabs, open Accordion items, DataTable sort/filter/page) across:
 * 1) Streaming incremental re-parses (zero snap-back while dragging a Slider or switching Tabs);
 * 2) Component remounts when a turn settles from live `ActivityPanel` to final `TimelineItem`.
 */

export interface GenUISurfaceLocalState {
  /** Reactive `$state` values touched by the user (keyed with leading `$`). */
  values: Record<string, unknown>;
  /** Keys explicitly edited by the user; new streaming defaults never overwrite dirty keys. */
  dirty: Set<string>;
  /** Component-scoped ephemeral UI state (e.g. `tabs:<id>`, `table:<id>`, `accordion:<id>`). */
  ui: Record<string, unknown>;
}

const MAX_STORED_SURFACES = 120;
const surfaceStore = new Map<string, GenUISurfaceLocalState>();
const listenersByKey = new Map<string, Set<() => void>>();

function notifyKey(surfaceKey: string): void {
  const listeners = listenersByKey.get(surfaceKey);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function touchEntry(surfaceKey: string): GenUISurfaceLocalState {
  const existing = surfaceStore.get(surfaceKey);
  if (existing) {
    // LRU refresh
    surfaceStore.delete(surfaceKey);
    surfaceStore.set(surfaceKey, existing);
    return existing;
  }
  const created: GenUISurfaceLocalState = {
    values: {},
    dirty: new Set<string>(),
    ui: {}
  };
  surfaceStore.set(surfaceKey, created);
  if (surfaceStore.size > MAX_STORED_SURFACES) {
    const oldest = surfaceStore.keys().next().value;
    if (oldest) {
      surfaceStore.delete(oldest);
      listenersByKey.delete(oldest);
    }
  }
  return created;
}

/**
 * Computes a stable identity key for a GenUI block so its state survives streaming appends
 * and `ActivityPanel -> final TimelineItem` remounts.
 */
export function computeGenUiSurfaceKey(
  sessionId: string | undefined,
  format: string,
  code: string
): string {
  const firstMeaningfulLines = code
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('//') && !l.startsWith('#'))
    .slice(0, 2)
    .join('|')
    .slice(0, 140);
  return `${sessionId || 'anon'}::${format}::${firstMeaningfulLines}`;
}

export function getGenUiSurfaceState(surfaceKey: string): GenUISurfaceLocalState {
  return touchEntry(surfaceKey);
}

export function setGenUiStateValue(surfaceKey: string, stateKey: string, value: unknown): void {
  const entry = touchEntry(surfaceKey);
  const normalized = stateKey.startsWith('$') ? stateKey : `$${stateKey}`;
  entry.values[normalized] = value;
  entry.dirty.add(normalized);
  notifyKey(surfaceKey);
}

export function resetGenUiStateValues(surfaceKey: string, targets?: string[]): void {
  const entry = touchEntry(surfaceKey);
  if (!targets || targets.length === 0) {
    entry.values = {};
    entry.dirty.clear();
  } else {
    for (const raw of targets) {
      const key = raw.startsWith('$') ? raw : `$${raw}`;
      delete entry.values[key];
      entry.dirty.delete(key);
    }
  }
  notifyKey(surfaceKey);
}

export function setGenUiUiState(surfaceKey: string, uiKey: string, value: unknown): void {
  const entry = touchEntry(surfaceKey);
  entry.ui[uiKey] = value;
  notifyKey(surfaceKey);
}

export function getGenUiUiState<T>(surfaceKey: string, uiKey: string, fallback: T): T {
  const entry = surfaceStore.get(surfaceKey);
  if (!entry || !Object.prototype.hasOwnProperty.call(entry.ui, uiKey)) return fallback;
  return entry.ui[uiKey] as T;
}

export function hasDirtyGenUiState(surfaceKey: string): boolean {
  const entry = surfaceStore.get(surfaceKey);
  return Boolean(entry && entry.dirty.size > 0);
}

/**
 * Returns only user-edited overrides so untouched keys always inherit the latest parsed defaults.
 */
export function getGenUiUserOverrides(surfaceKey: string): Record<string, unknown> {
  const entry = surfaceStore.get(surfaceKey);
  if (!entry || entry.dirty.size === 0) return {};
  const overrides: Record<string, unknown> = {};
  for (const key of entry.dirty) {
    if (Object.prototype.hasOwnProperty.call(entry.values, key)) {
      overrides[key] = entry.values[key];
    }
  }
  return overrides;
}

export function subscribeGenUiSurface(surfaceKey: string, listener: () => void): () => void {
  let set = listenersByKey.get(surfaceKey);
  if (!set) {
    set = new Set();
    listenersByKey.set(surfaceKey, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) listenersByKey.delete(surfaceKey);
  };
}

/** Test helper to isolate surface state between unit tests. */
export function clearGenUiSurfaceStoreForTest(): void {
  surfaceStore.clear();
  listenersByKey.clear();
}
