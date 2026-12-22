import { useEffect } from 'react';

export const BASE_DOCUMENT_TITLE = 'AgentDock';
const INSTANCE_LABEL_STORAGE_KEY = 'agentdock.instanceLabel';

export function resolveInstanceBadge(): { label: string; isRemote: boolean; host: string } {
  if (typeof window === 'undefined') return { label: '', isRemote: false, host: '127.0.0.1' };
  const hostname = window.location.hostname || 'localhost';
  const host = window.location.host || hostname;
  const isRemote = hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '::1' && hostname !== '[::1]';
  let label = '';
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get('appLabel')?.trim();
    if (fromQuery) {
      label = fromQuery.slice(0, 24);
      window.sessionStorage.setItem(INSTANCE_LABEL_STORAGE_KEY, label);
    } else {
      label = window.sessionStorage.getItem(INSTANCE_LABEL_STORAGE_KEY)?.trim() || '';
    }
  } catch {
    label = '';
  }
  if (!label && isRemote) {
    label = hostname;
  }
  return { label, isRemote, host };
}

export interface DocumentTitleUnreadOptions {
  unreadCount?: number;
  badgeEnabled?: boolean;
  /** @deprecated Alias for `badgeEnabled`. */
  flashEnabled?: boolean;
  /** 可选实例标签（如 `Local` / `Staging`），仅远端访问或显式传 `?appLabel=` 时显示，便于多实例窗口区分。 */
  instanceLabel?: string;
}

export function formatDocumentTitle(sessionLabel?: string, unread?: DocumentTitleUnreadOptions): string {
  const brand = unread?.instanceLabel?.trim()
    ? `${BASE_DOCUMENT_TITLE} [${unread.instanceLabel.trim()}]`
    : BASE_DOCUMENT_TITLE;
  const base = sessionLabel ? `${sessionLabel} - ${brand}` : brand;
  const enabled = unread?.badgeEnabled ?? unread?.flashEnabled ?? false;
  const rawCount = unread?.unreadCount ?? 0;
  const count = Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0;
  if (!enabled || count <= 0) return base;
  return `(${count}) ${base}`;
}

/**
 * 把浏览器标签页标题跟着当前会话走：`<会话名> - AgentDock`，没有选中会话时回到 `AgentDock`。
 *
 * 当存在未确认的后台页签提醒且启用了标题角标时：
 * - 静态稳定显示 `(N) <会话名> - AgentDock`，不再用定时器交替闪烁；
 * - 切回标签页确认或清空提醒后立即恢复原标题；
 * - 依赖变更时直接写入新标题，不在 effect cleanup 中闪回 base，仅在真正卸载时按需恢复。
 */
export function useDocumentTitle(sessionLabel?: string, unread?: DocumentTitleUnreadOptions) {
  const title = formatDocumentTitle(sessionLabel, unread);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (document.title !== title) {
      document.title = title;
    }
  }, [title]);

  useEffect(() => () => {
    if (typeof document !== 'undefined' && document.title !== BASE_DOCUMENT_TITLE) {
      document.title = BASE_DOCUMENT_TITLE;
    }
  }, []);
}
