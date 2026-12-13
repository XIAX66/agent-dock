export interface SavedSessionReadingState {
  open: boolean;
  /** 仅保存 24 位不透明 SHA-256 内容哈希，绝不将宿主机本地路径写入 localStorage。 */
  paperId?: string;
  paperTitle?: string;
  page?: number;
  scrollTop?: number;
  updatedAt: number;
}

const STORAGE_KEY = 'agentdock:paper-reading:sessions:v1';
const MAX_SAVED_SESSIONS = 50;

function getStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function readAll(): Record<string, SavedSessionReadingState> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, SavedSessionReadingState>) : {};
  } catch {
    return {};
  }
}

function writeAll(map: Record<string, SavedSessionReadingState>): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const entries = Object.entries(map);
    if (entries.length > MAX_SAVED_SESSIONS) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
      map = Object.fromEntries(entries.slice(0, MAX_SAVED_SESSIONS));
    }
    storage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* ignore quota errors */
  }
}

export function loadSessionReadingState(sessionId: string | undefined): SavedSessionReadingState | undefined {
  if (!sessionId) return undefined;
  const entry = readAll()[sessionId];
  return entry && typeof entry === 'object' ? entry : undefined;
}

export function saveSessionReadingState(
  sessionId: string | undefined,
  patch: Partial<Omit<SavedSessionReadingState, 'updatedAt'>>
): void {
  if (!sessionId) return;
  const all = readAll();
  const prev = all[sessionId] ?? { open: false, updatedAt: 0 };
  const merged: SavedSessionReadingState = {
    open: patch.open ?? prev.open,
    ...(patch.paperId !== undefined ? { paperId: patch.paperId } : prev.paperId ? { paperId: prev.paperId } : {}),
    ...(patch.paperTitle !== undefined ? { paperTitle: patch.paperTitle } : prev.paperTitle ? { paperTitle: prev.paperTitle } : {}),
    ...(patch.page !== undefined ? { page: patch.page } : prev.page !== undefined ? { page: prev.page } : {}),
    ...(patch.scrollTop !== undefined ? { scrollTop: patch.scrollTop } : prev.scrollTop !== undefined ? { scrollTop: prev.scrollTop } : {}),
    updatedAt: Date.now()
  };
  all[sessionId] = merged;
  writeAll(all);
}
