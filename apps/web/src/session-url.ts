import type { PaneTab, PaneTabKind } from './store';

export const MAIN_ROUTE_PATH = '/main';
export const NEW_CHAT_ROUTE_PATH = '/new';
export const INBOX_ROUTE_PATH = '/inbox';
export const SESSIONS_ROUTE_PATH = '/sessions';
export const LAST_ROUTE_STORAGE_KEY = 'agentdock:last-route';

export type RouteMode = 'root' | 'main' | 'home' | 'session';
export type HistoryMode = 'push' | 'replace' | 'none';

export type AppRoute =
  | { kind: 'root' }
  | { kind: 'main' }
  | { kind: 'home' }
  | { kind: 'session'; sessionId: string }
  | { kind: 'board'; boardId?: string }
  | { kind: 'inbox' }
  | { kind: 'sessions' };

export type PersistedRoute =
  | { kind: 'main' }
  | { kind: 'home' }
  | { kind: 'session'; sessionId: string }
  | { kind: 'board'; boardId?: string };

function formatRightQuery(primaryId?: string, tab?: PaneTab): string {
  if (!tab) return '';
  // 终端 / 文件 / 原始日志锚定当前主区会话，不需要带 id。
  if (tab.kind === 'terminal' || tab.kind === 'files' || tab.kind === 'raw') return `?right=${tab.kind}`;
  return tab.sessionId && tab.sessionId !== primaryId ? `?pane=${encodeURIComponent(tab.sessionId)}` : '';
}

/**
 * 地址栏 ↔ 右栏标签的编解码。
 *
 * 显式会话路径保持 `/sessions/:id` 不变，所以历史会话、前任主会话及改造前分享出去的
 * 双栏链接必须继续可用——旧格式是 `?pane=<sessionId>`，这里的 parse 要能认出它并还原成会话标签。
 */
export function sessionUrl(primaryId?: string, tab?: PaneTab): string {
  if (!primaryId) return '/';
  const base = `/sessions/${encodeURIComponent(primaryId)}`;
  return `${base}${formatRightQuery(primaryId, tab)}`;
}

/**
 * 当前活跃主会话的固定主路由（`/main`）。
 *
 * 路径本身不绑定具体某一代主会话的 `ses_xxx` ID：刷新、收藏书签、PWA 启动以及换代交接
 * （generation + 1）后都停留在 `/main`，由前端实时绑定到当前活跃主会话。
 */
export function mainSessionUrl(tab?: PaneTab, mainSessionId?: string): string {
  return `${MAIN_ROUTE_PATH}${formatRightQuery(mainSessionId, tab)}`;
}

export interface ParsedRight { kind: PaneTabKind; sessionId?: string }

/** URL 里的右栏描述 → 一个待打开的标签（不含 id，调用方补）。 */
export function parseRightParam(search: string, primaryId?: string): ParsedRight | undefined {
  const params = new URLSearchParams(search);
  const right = params.get('right');
  if (right === 'terminal' || right === 'files' || right === 'raw') return { kind: right };
  const pane = params.get('pane');
  // 与旧实现同一守卫：右栏不重复显示主屏会话。
  if (pane && pane !== primaryId) return { kind: 'session', sessionId: pane };
  return undefined;
}

export function boardUrl(boardId?: string): string {
  return boardId ? `/boards/${encodeURIComponent(boardId)}` : '/boards';
}

export function parseBoardRoute(pathname: string): { isBoard: true; boardId?: string } | null {
  if (pathname === '/boards' || pathname === '/boards/') return { isBoard: true };
  const match = pathname.match(/^\/boards\/([^/]+)$/);
  if (match?.[1]) {
    try { return { isBoard: true, boardId: decodeURIComponent(match[1]) }; }
    catch { return { isBoard: true }; }
  }
  return null;
}

/** 解析浏览器 pathname 为应用级语义路由。 */
export function parseAppRoute(pathname: string): AppRoute {
  const normalized = pathname || '/';
  if (normalized === '/') return { kind: 'root' };
  if (normalized === MAIN_ROUTE_PATH || normalized === `${MAIN_ROUTE_PATH}/`) return { kind: 'main' };
  if (normalized === INBOX_ROUTE_PATH || normalized === `${INBOX_ROUTE_PATH}/`) return { kind: 'inbox' };
  if (normalized === SESSIONS_ROUTE_PATH || normalized === `${SESSIONS_ROUTE_PATH}/`) return { kind: 'sessions' };
  if (
    normalized === NEW_CHAT_ROUTE_PATH
    || normalized === `${NEW_CHAT_ROUTE_PATH}/`
    || normalized === '/home'
    || normalized === '/home/'
  ) {
    return { kind: 'home' };
  }
  const board = parseBoardRoute(normalized);
  if (board) return { kind: 'board', ...(board.boardId ? { boardId: board.boardId } : {}) };
  const sessionMatch = normalized.match(/^\/sessions\/([^/]+)\/?$/);
  if (sessionMatch?.[1]) {
    try {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      if (sessionId) return { kind: 'session', sessionId };
    } catch {
      return { kind: 'root' };
    }
  }
  return { kind: 'root' };
}

/** 将应用级语义路由 + 可选右栏标签编码为浏览器地址栏路径。 */
export function appRouteUrl(route: AppRoute, options?: { tab?: PaneTab; mainSessionId?: string }): string {
  switch (route.kind) {
    case 'root': return '/';
    case 'home': return NEW_CHAT_ROUTE_PATH;
    case 'main': return mainSessionUrl(options?.tab, options?.mainSessionId);
    case 'session': return sessionUrl(route.sessionId, options?.tab);
    case 'board': return boardUrl(route.boardId);
    case 'inbox': return INBOX_ROUTE_PATH;
    case 'sessions': return SESSIONS_ROUTE_PATH;
  }
}

export type RouteTransitionDecision =
  | { action: 'noop' }
  | { action: 'enter_main'; sessionId: string; history: 'replace' }
  | { action: 'bind_main'; sessionId: string; history: 'replace' }
  | { action: 'unbind_main'; history: 'replace' }
  | { action: 'promote_to_main'; sessionId: string; history: 'replace' };

/**
 * 路由自动收口与换代同步的纯状态决策：
 * - `/` 在已认领主会话时自动落到固定主路由 `/main`（replaceState，避免后退死循环）；
 * - `/main` 始终动态绑定到最新活跃 `mainSessionId`，换代（generation + 1）时自动切换；
 * - `/main` 在解除主会话后清空绑定，平滑回到认领/首页态；
 * - `/sessions/<当前活跃主会话>` 规范化到 `/main`（保留右栏状态）；
 * - `/sessions/<前任已退休主会话>` 与普通会话完整保留，绝不强行重定向；
 * - `/new`（新建对话）保持不动。
 */
export function resolveRouteTransition(input: {
  routeMode: RouteMode;
  boardActive: boolean;
  primarySessionId?: string;
  mainSessionId?: string;
  assistantLoaded: boolean;
}): RouteTransitionDecision {
  if (input.boardActive) return { action: 'noop' };
  if (input.routeMode === 'root') {
    return input.mainSessionId
      ? { action: 'enter_main', sessionId: input.mainSessionId, history: 'replace' }
      : { action: 'noop' };
  }
  if (input.routeMode === 'main') {
    if (input.mainSessionId) {
      return input.primarySessionId !== input.mainSessionId
        ? { action: 'bind_main', sessionId: input.mainSessionId, history: 'replace' }
        : { action: 'noop' };
    }
    return input.assistantLoaded && input.primarySessionId
      ? { action: 'unbind_main', history: 'replace' }
      : { action: 'noop' };
  }
  if (input.routeMode === 'session') {
    if (input.mainSessionId && input.primarySessionId === input.mainSessionId) {
      return { action: 'promote_to_main', sessionId: input.mainSessionId, history: 'replace' };
    }
    return { action: 'noop' };
  }
  return { action: 'noop' };
}

export interface BrowserHistoryLike {
  pushState(data: unknown, unused: string, url?: string | URL | null): void;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

/** 根据导航语义（push / replace / none）与当前 URL 同步浏览器历史栈。 */
export function syncBrowserHistory(
  historyObj: BrowserHistoryLike,
  currentUrl: string,
  targetUrl: string,
  mode: HistoryMode
): 'pushed' | 'replaced' | 'noop' {
  if (mode === 'none' || currentUrl === targetUrl) return 'noop';
  if (mode === 'push') {
    historyObj.pushState(null, '', targetUrl);
    return 'pushed';
  }
  historyObj.replaceState(null, '', targetUrl);
  return 'replaced';
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): StorageLike | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; }
  catch { return undefined; }
}

/**
 * 将当前路由转为可写入 localStorage 的语义记录：
 * - 当前主会话永远存 `{ kind: 'main' }`，绝不把某一代 `ses_xxx` 写死；
 * - 已退休前任主会话或已归档会话不覆盖持久化落点（返回 null）。
 */
export function toPersistableRoute(
  route: AppRoute,
  context: {
    mainSessionId?: string;
    ancestorSessionIds?: readonly string[];
    archivedSessionIds?: ReadonlySet<string>;
  } = {}
): PersistedRoute | null {
  switch (route.kind) {
    case 'root': return null;
    case 'main': return { kind: 'main' };
    case 'home': return { kind: 'home' };
    case 'board': return { kind: 'board', ...(route.boardId ? { boardId: route.boardId } : {}) };
    case 'inbox': return null;
    case 'sessions': return null;
    case 'session': {
      if (context.mainSessionId && route.sessionId === context.mainSessionId) return { kind: 'main' };
      if (context.ancestorSessionIds?.includes(route.sessionId)) return null;
      if (context.archivedSessionIds?.has(route.sessionId)) return null;
      return { kind: 'session', sessionId: route.sessionId };
    }
  }
}

/** 读取 localStorage 中记录的上次语义路由；损坏或不可用时安全返回 null。 */
export function readPersistedRoute(storage: StorageLike | undefined = defaultStorage()): PersistedRoute | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(LAST_ROUTE_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    if (record.kind === 'main') return { kind: 'main' };
    if (record.kind === 'home') return { kind: 'home' };
    if (record.kind === 'session' && typeof record.sessionId === 'string' && record.sessionId.trim()) {
      return { kind: 'session', sessionId: record.sessionId };
    }
    if (record.kind === 'board') {
      const boardId = typeof record.boardId === 'string' && record.boardId.trim() ? record.boardId : undefined;
      return { kind: 'board', ...(boardId ? { boardId } : {}) };
    }
    return null;
  } catch {
    return null;
  }
}

export function writePersistedRoute(route: PersistedRoute | null, storage: StorageLike | undefined = defaultStorage()): void {
  if (!storage) return;
  try {
    if (!route) storage.removeItem(LAST_ROUTE_STORAGE_KEY);
    else storage.setItem(LAST_ROUTE_STORAGE_KEY, JSON.stringify(route));
  } catch {
    /* 隐私模式或配额满时忽略 */
  }
}

/**
 * 归一化 / 自愈 localStorage 里的上次路由记录：
 * - 若记录了当前主会话 ID、已退休的前任主会话 ID、已归档或已不存在的会话，
 *   绝不恢复到旧会话 ID，而是收口到 `{ kind: 'main' }`（已认领）或清空（未认领）。
 */
export function sanitizePersistedRoute(
  stored: PersistedRoute | null,
  context: {
    mainSessionId?: string;
    ancestorSessionIds?: readonly string[];
    sessions?: ReadonlyArray<{ id: string; archivedAt?: string | null }>;
  }
): PersistedRoute | null {
  if (!stored) return context.mainSessionId ? { kind: 'main' } : null;
  if (stored.kind === 'main') return context.mainSessionId ? { kind: 'main' } : null;
  if (stored.kind === 'home' || stored.kind === 'board') return stored;
  // stored.kind === 'session'
  if (context.mainSessionId && stored.sessionId === context.mainSessionId) return { kind: 'main' };
  if (context.ancestorSessionIds?.includes(stored.sessionId)) {
    return context.mainSessionId ? { kind: 'main' } : null;
  }
  if (context.sessions) {
    const found = context.sessions.find(item => item.id === stored.sessionId);
    if (!found || found.archivedAt) return context.mainSessionId ? { kind: 'main' } : null;
  }
  return stored;
}

/**
 * 应用默认根入口（`/`）的落点决策：
 * - 只要已认领活跃主会话，默认入口始终进入固定主路由 `/main`，不会因 localStorage 残留而跳回先前会话；
 * - 未认领时停留在 `/` 首页（展示认领与新建对话入口）。
 */
export function resolveRootLandingRoute(context: {
  mainSessionId?: string;
  persisted?: PersistedRoute | null;
  ancestorSessionIds?: readonly string[];
  sessions?: ReadonlyArray<{ id: string; archivedAt?: string | null }>;
}): AppRoute {
  if (context.mainSessionId) return { kind: 'main' };
  return { kind: 'root' };
}
