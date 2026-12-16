import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { api, type AssistantState, type AssistantTask, type Session } from '../api';
import { bi, getCurrentLocale, useLocale } from '../i18n';

const INTERNAL_SESSION_PREFIXES = ['lark-avatar', 'router', 'delegated'] as const;

export function isInternalSessionSource(source?: string | null): boolean {
  return Boolean(source && INTERNAL_SESSION_PREFIXES.some(prefix => source.startsWith(prefix)));
}

/**
 * 校验工作目录是否为绝对路径（与服务端 `expandHomePath` + `path.isAbsolute` 对齐）：
 * - POSIX 绝对路径：`/Users/you/project`
 * - Windows 盘符绝对路径：`D:\code`、`D:/code`、`C:\`
 * - Windows UNC 网络路径：`\\server\share`
 * - 家目录简写：`~`、`~/project`、`~\project`
 */
export function isAbsoluteWorkspacePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/')) return true;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return true;
  if (/^\\\\[^\\]+\\[^\\]+/.test(trimmed)) return true;
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return true;
  return false;
}

/** 找出绑定到某个会话的便签（优先未关闭便签，其次最近一条）。 */
export function findTaskForSession(tasks: readonly AssistantTask[] | undefined, sessionId: string): AssistantTask | undefined {
  if (!tasks?.length) return undefined;
  let fallback: AssistantTask | undefined;
  for (const task of tasks) {
    if (task.sessionId !== sessionId) continue;
    if (task.state !== 'closed') return task;
    if (!fallback) fallback = task;
  }
  return fallback;
}

/** 建立 sessionId → AssistantTask 查找表（优先未关闭便签），供侧栏/菜单 O(1) 查询。 */
export function indexTasksBySession(tasks: readonly AssistantTask[] | undefined): Map<string, AssistantTask> {
  const map = new Map<string, AssistantTask>();
  if (!tasks?.length) return map;
  for (const task of tasks) {
    if (!task.sessionId) continue;
    const current = map.get(task.sessionId);
    if (!current || (current.state === 'closed' && task.state !== 'closed')) {
      map.set(task.sessionId, task);
    }
  }
  return map;
}

export interface SessionAdoptState {
  hasMain: boolean;
  companionName: string;
  isMain: boolean;
  isAncestorMain: boolean;
  isInternal: boolean;
  task?: AssistantTask;
  canAdopt: boolean;
  canRelease: boolean;
}

export function resolveSessionAdoptState(input: {
  session: Pick<Session, 'id' | 'source' | 'archivedAt' | 'orchestratorMode' | 'orchestrationDepth'>;
  mainSessionId?: string | null;
  ancestorSessionIds?: readonly string[];
  companionName?: string | null;
  task?: AssistantTask;
  tasks?: readonly AssistantTask[];
  hasOwnedOpenTasks?: boolean;
  locale?: Locale;
}): SessionAdoptState {
  const mainId = input.mainSessionId?.trim() || undefined;
  const hasMain = Boolean(mainId);
  const isMain = Boolean(mainId && input.session.id === mainId) || input.session.source === 'assistant-main';
  const isAncestorMain = Boolean(input.ancestorSessionIds?.includes(input.session.id));
  const isInternal = isInternalSessionSource(input.session.source);
  const task = input.task ?? findTaskForSession(input.tasks, input.session.id);
  const isOrchestratorActive = input.session.orchestratorMode === 'on' || input.session.orchestratorMode === 'once';
  const isOrchestratedWorker = (input.session.orchestrationDepth ?? 0) >= 1;
  const ownsOpenTasks = input.hasOwnedOpenTasks ?? Boolean(
    input.tasks?.some(item => item.ownerSessionId === input.session.id && item.state !== 'closed' && !item.archivedAt)
  );
  const companionName = input.companionName?.trim() || bi('小猫', 'Companion', input.locale ?? getCurrentLocale());
  const canAdopt = hasMain && !isMain && !isAncestorMain && !isInternal && !input.session.archivedAt && !task && !isOrchestratorActive && !isOrchestratedWorker && !ownsOpenTasks;
  const canRelease = hasMain && !isMain && !isAncestorMain && Boolean(task && !task.plan && task.sessionId);
  return {
    hasMain,
    companionName,
    isMain,
    isAncestorMain,
    isInternal,
    ...(task ? { task } : {}),
    canAdopt,
    canRelease
  };
}

/** 按行拆出验收标准，去掉常见列表前缀（`- ` / `* ` / `1. `）和空行。 */
export function parseDoneWhenLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim())
    .filter(Boolean);
}

/** 构造 /api/assistant/tasks/adopt 请求体：所有附加字段皆可选，允许零输入一键接管。 */
export function buildAdoptPayload(input: {
  sessionId: string;
  title?: string;
  notes?: string;
  doneWhenText?: string;
}): { sessionId: string; title?: string; notes?: string; doneWhen?: string[] } {
  const title = input.title?.trim();
  const notes = input.notes?.trim();
  const doneWhen = input.doneWhenText ? parseDoneWhenLines(input.doneWhenText) : [];
  return {
    sessionId: input.sessionId,
    ...(title ? { title } : {}),
    ...(notes ? { notes } : {}),
    ...(doneWhen.length ? { doneWhen } : {})
  };
}

const selectMainId = (state: AssistantState) => state.mainSessionId;
const selectCompanionName = (state: AssistantState) => state.companion?.name ?? null;
const selectAncestors = (state: AssistantState) => state.lifecycle?.ancestorSessionIds;

/**
 * 订阅单个会话的小猫接管态。各字段都从 React Query 结构共享后的缓存里直接选出，
 * 无关便签轮询变动时不会拖着整条时间线重渲染。
 */
export function useSessionAdoptState(session: Pick<Session, 'id' | 'source' | 'archivedAt' | 'orchestratorMode' | 'orchestrationDepth'>): SessionAdoptState {
  const locale = useLocale();
  const mainSessionId = useQuery({
    queryKey: ['assistant-state'],
    queryFn: api.assistantState,
    retry: false,
    staleTime: 5_000,
    select: selectMainId
  }).data;
  const companionName = useQuery({
    queryKey: ['assistant-state'],
    queryFn: api.assistantState,
    retry: false,
    staleTime: 5_000,
    select: selectCompanionName
  }).data;
  const ancestorSessionIds = useQuery({
    queryKey: ['assistant-state'],
    queryFn: api.assistantState,
    retry: false,
    staleTime: 5_000,
    select: selectAncestors
  }).data;
  const selectTask = useCallback(
    (state: AssistantState) => findTaskForSession(state.tasks, session.id),
    [session.id]
  );
  const task = useQuery({
    queryKey: ['assistant-state'],
    queryFn: api.assistantState,
    retry: false,
    staleTime: 5_000,
    select: selectTask
  }).data;
  const selectHasOwnedOpenTasks = useCallback(
    (state: AssistantState) => state.tasks.some(item => item.ownerSessionId === session.id && item.state !== 'closed' && !item.archivedAt),
    [session.id]
  );
  const hasOwnedOpenTasks = useQuery({
    queryKey: ['assistant-state'],
    queryFn: api.assistantState,
    retry: false,
    staleTime: 5_000,
    select: selectHasOwnedOpenTasks
  }).data;

  return useMemo(
    () => resolveSessionAdoptState({ session, mainSessionId, ancestorSessionIds, companionName, task, hasOwnedOpenTasks, locale }),
    [session.id, session.source, session.archivedAt, session.orchestratorMode, session.orchestrationDepth, mainSessionId, ancestorSessionIds, companionName, task, hasOwnedOpenTasks, locale]
  );
}
