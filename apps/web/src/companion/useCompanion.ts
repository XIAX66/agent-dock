import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, WebAccessDeniedError, type AssistantBrandLogoPet, type AssistantCompanion, type AssistantLifecycle, type AssistantLifecycleLight, type AssistantState, type AssistantTask, type LifeStage, type Session } from '../api';
import type { AssistantCompanionPet } from '../api';
import {
  LATE_NIGHT_END_HOUR, LATE_NIGHT_START_HOUR, RECENT_WINDOW_MS, companionStatus, countNotes, deriveMood,
  hasFailedNeedsUserTask, isMainBusy, kittenMoodMeta, sleepyThresholdMs, stabilizeKittenMood,
  type KittenMood, type KittenMoodMeta, type MoodStabilizerState, type NoteCounts
} from './companion-model';
import { useCompanionStore } from './companion-store';
import { useCompanionPetStore } from './companion-pet';
import { useLocale } from '../i18n';

/** 与服务端 DEFAULT_COMPANION_NAME 一致：旧服务端没有 companion 字段时的兜底。 */
export const DEFAULT_KITTEN_NAME = '小A同学';
const EMPTY_TASKS: AssistantTask[] = [];
export const ASSISTANT_STATE_MAX_RETRIES = 2;
export const ASSISTANT_STATE_ERROR_BASE_INTERVAL_MS = 3_000;
export const ASSISTANT_STATE_ERROR_MAX_INTERVAL_MS = 30_000;

type ErrorBackoffTracker = {
  dataUpdateCount: number;
  errorBaseline: number;
};

const assistantStateBackoffTrackers = new WeakMap<object, ErrorBackoffTracker>();

/** 判断错误是否属于访问门拒绝（401 凭证过期 / 403 会话级令牌越权）。 */
export function isAssistantAccessDenied(error: unknown): boolean {
  if (error instanceof WebAccessDeniedError) return true;
  if (!error || typeof error !== 'object') return false;
  if ('name' in error && (error as { name?: unknown }).name === 'WebAccessDeniedError') return true;
  const status = 'status' in error ? (error as { status?: unknown }).status : undefined;
  return status === 401 || status === 403;
}

/**
 * 判断 assistant-state 是否已有可用快照：
 * 后台轮询偶发失败（超时 / 5xx / 网络抖动）时 TanStack Query v5 会将 status 切为 'error'
 * 但保留上次的 data；只要已有缓存数据且未被 401/403 明确拒权，就不应把小猫卡片与右缘入口整块卸载。
 */
export function isAssistantStateLoaded(state: { data: AssistantState | undefined; error?: unknown }): boolean {
  return state.data !== undefined && !isAssistantAccessDenied(state.error);
}

/**
 * assistant-state 重试策略：401/403 访问门拒绝绝不重试（与 main.tsx 一致），
 * 其余瞬时超时 / 5xx / 网络抖动保留少量重试，避免单次抖动直接落入错误态。
 */
export function shouldRetryAssistantState(failureCount: number, error: unknown): boolean {
  if (isAssistantAccessDenied(error)) return false;
  return failureCount < ASSISTANT_STATE_MAX_RETRIES;
}

/**
 * assistant-state 轮询间隔：
 * - 正常时按忙闲自适应（2.5s / 5s / 8s）；
 * - 401/403（如飞书 session 级令牌）保持 30s 低频探活；
 * - 其余瞬时错误按连续失败次数指数退避（3s → 6s → 12s → 24s → 30s），
 *   多 observer 共享同一 query 实例时幂等计算，恢复成功后自动归零。
 */
export function computeAssistantStateRefetchInterval(query: {
  state: {
    data: AssistantState | undefined;
    error: unknown;
    dataUpdateCount: number;
    errorUpdateCount: number;
  };
}): number {
  const { data, error, dataUpdateCount, errorUpdateCount } = query.state;
  if (!error) {
    assistantStateBackoffTrackers.set(query, {
      dataUpdateCount,
      errorBaseline: errorUpdateCount
    });
    const hasRunningTask = Boolean(data?.tasks.some(task => task.state === 'running'));
    if (!data?.mainSessionId) return hasRunningTask ? 2_500 : 8_000;
    const busy = isMainBusy(data.mainSession?.state) || hasRunningTask;
    return busy ? 2_500 : 5_000;
  }

  if (isAssistantAccessDenied(error)) {
    return ASSISTANT_STATE_ERROR_MAX_INTERVAL_MS;
  }

  const prev = assistantStateBackoffTrackers.get(query);
  let errorBaseline = prev?.errorBaseline ?? 0;
  if (prev && prev.dataUpdateCount !== dataUpdateCount) {
    errorBaseline = Math.max(0, errorUpdateCount - 1);
    assistantStateBackoffTrackers.set(query, { dataUpdateCount, errorBaseline });
  } else if (!prev) {
    assistantStateBackoffTrackers.set(query, { dataUpdateCount, errorBaseline: 0 });
  }

  const consecutiveFailures = Math.max(1, errorUpdateCount - errorBaseline);
  return Math.min(
    ASSISTANT_STATE_ERROR_MAX_INTERVAL_MS,
    ASSISTANT_STATE_ERROR_BASE_INTERVAL_MS * 2 ** (consecutiveFailures - 1)
  );
}

/**
 * 小猫档案（指标、阈值、血缘、整理和交接记录）。只在档案或交接仪式打开时查；
 * 整理轮次或交接在跑时 1.5 秒一次，否则 15 秒。旧服务端没有这个接口时静默失败。
 */
export function useLifecycleOverview(enabled = true) {
  return useQuery({
    queryKey: ['assistant-lifecycle'],
    queryFn: api.assistantLifecycle,
    enabled,
    retry: false,
    refetchInterval: query => {
      const data = query.state.data as AssistantLifecycle | undefined;
      if (query.state.error) return false;
      const handoffRunning = Boolean(data?.handoff && data.handoff.state !== 'proposed');
      return data?.maintenance?.state === 'running' || handoffRunning ? 1_500 : 15_000;
    }
  });
}

/**
 * 主会话状态的唯一查询。所有用到它的地方（侧栏、右缘、首页、抽屉、设置）共用一个缓存键，
 * 轮询频率按忙闲自适应：主会话在想事情、或者还有便签在跑时 2.5 秒一次，否则 5 秒。
 * session 级访问令牌（飞书卡片链接）没有 /api/assistant 权限，api 层对它静默拒绝，不会整页报错。
 */
export function useAssistantState(enabled = true) {
  const query = useQuery({
    queryKey: ['assistant-state'],
    queryFn: api.assistantState,
    enabled,
    retry: shouldRetryAssistantState,
    refetchInterval: computeAssistantStateRefetchInterval
  });
  const hasData = query.data !== undefined;
  const pet = query.data?.pet;
  const brandLogo = query.data?.brandLogo;
  useEffect(() => {
    if (!hasData) return;
    const store = useCompanionPetStore.getState();
    store.setActive(pet);
    store.setBrandLogo(brandLogo);
  }, [hasData, pet, brandLogo]);
  return query;
}

/** 计算下一次昼夜切换边界（23:00 进入深夜陪伴，05:00 回到日间）。 */
function nextNightBoundary(current: number): number {
  const date = new Date(current);
  const hour = date.getHours();
  const target = new Date(current);
  target.setMinutes(0, 0, 0);
  if (hour >= LATE_NIGHT_START_HOUR) {
    target.setDate(target.getDate() + 1);
    target.setHours(LATE_NIGHT_END_HOUR);
  } else if (hour < LATE_NIGHT_END_HOUR) {
    target.setHours(LATE_NIGHT_END_HOUR);
  } else {
    target.setHours(LATE_NIGHT_START_HOUR);
  }
  return target.getTime();
}

/**
 * 心情里有三个时间窗（刚发生的事 6 秒、按年纪缩放的犯困阈值、23:00/05:00 昼夜边界）。
 * 不用每秒 tick：只在下一个窗口边界到来时刷新一次「现在」。
 */
function useMoodClock(recentAt: number | undefined, lastActiveAt: number, stage?: LifeStage) {
  const [now, setNow] = useState(() => Date.now());
  const sleepyMs = sleepyThresholdMs(stage);
  useEffect(() => {
    const current = Date.now();
    const boundaries = [
      recentAt === undefined ? 0 : recentAt + RECENT_WINDOW_MS,
      lastActiveAt + sleepyMs,
      nextNightBoundary(current),
    ].filter(boundary => boundary > current);
    if (!boundaries.length) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(...boundaries) - current + 60);
    return () => window.clearTimeout(timer);
  }, [recentAt, lastActiveAt, sleepyMs, now]);
  return Math.max(now, recentAt ?? 0, lastActiveAt);
}

/**
 * 防抖平滑：紧急/高优态立即响应，同级工作态（thinking ↔ busy）或回落态至少停留 MIN_MOOD_HOLD_MS，
 * 防止 2 秒轮询与流式事件交替导致小猫头像高频闪烁。
 */
function useStableMood(rawMood: KittenMood): KittenMood {
  const [shown, setShown] = useState<MoodStabilizerState>(() => ({ mood: rawMood, changedAt: Date.now() }));
  const pendingTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    window.clearTimeout(pendingTimer.current);
    pendingTimer.current = undefined;
    const decision = stabilizeKittenMood(shown, rawMood, Date.now());
    if (decision.mood !== shown.mood) {
      setShown({ mood: decision.mood, changedAt: decision.changedAt });
      return;
    }
    if (decision.pendingDelayMs && decision.pendingDelayMs > 0) {
      pendingTimer.current = window.setTimeout(() => {
        setShown({ mood: rawMood, changedAt: Date.now() });
      }, decision.pendingDelayMs + 20);
    }
    return () => {
      window.clearTimeout(pendingTimer.current);
      pendingTimer.current = undefined;
    };
  }, [rawMood, shown]);

  return shown.mood;
}

export type CompanionInfo = {
  /** 是否已有可用快照（至少成功拉取过一次且未被 401/403 拒权）；后台刷新失败时不重置。 */
  loaded: boolean;
  /** 最近一次 assistant-state 轮询在重试耗尽后仍处于错误态（保留上次快照时用于轻提示）。 */
  isError: boolean;
  adopted: boolean;
  mainId?: string;
  mainSession?: Session;
  companion?: AssistantCompanion;
  /** 当前主会话形象（旧服务端没有时为空，Kitten 会回退内置小猫）。 */
  pet?: AssistantCompanionPet;
  /** 侧栏左上角品牌 Logo 配置（旧服务端没有时为空，回退官方 KittenMark）。 */
  brandLogo?: AssistantBrandLogoPet;
  name: string;
  /** 仅主会话（及历代前任）归属的未归档便签：驱动小猫心情、计数和气泡。 */
  tasks: AssistantTask[];
  /** 全站所有编排会话（主会话 + 启用 SuperAgent 模式的普通会话）的未归档便签。 */
  allTasks: AssistantTask[];
  counts: NoteCounts;
  /** 等用户确认发送的草稿（GitHub 评论、飞书回复）。 */
  pendingDrafts: number;
  mood: KittenMood;
  moodMeta: KittenMoodMeta;
  status: string;
  busy: boolean;
  /** 已折叠进归档区的便签：不上墙、不计数，归档区里只读可取出。 */
  archivedTasks: AssistantTask[];
  /** 已折叠进归档区的便签总数（slim 轮询下无需下发全量归档条目即可展示角标）。 */
  archivedTaskCount: number;
  /** 小猫的一生：代数、阶段、交接提议、整理轮次。旧服务端为空。 */
  lifecycle?: AssistantLifecycleLight;
  stage?: LifeStage;
  generation?: number;
};

/** 小猫此刻的样子：名字、心情、状态文案、便签计数。纯派生，不发请求以外的副作用。 */
export function useCompanion(): CompanionInfo {
  const locale = useLocale();
  const state = useAssistantState();
  const data = state.data;
  const pet = data?.pet ?? undefined;
  const brandLogo = data?.brandLogo ?? undefined;
  const mainId = data?.mainSessionId ?? undefined;
  // 主会话的实时状态以会话列表为准（2 秒轮询 + 打开时 SSE 直写），比 assistant-state 更快。
  const select = useCallback((sessions: Session[]) => sessions.find(session => session.id === mainId), [mainId]);
  const live = useQuery({ queryKey: ['sessions'], queryFn: api.sessions, refetchInterval: 2_000, refetchIntervalInBackground: true, enabled: Boolean(mainId), select }).data;
  const mainSession = mainId ? live ?? data?.mainSession ?? undefined : undefined;
  const rawTasks = data?.tasks ?? EMPTY_TASKS;
  const lifecycle = data?.lifecycle ?? undefined;
  const ancestorIds = lifecycle?.ancestorSessionIds;
  // 全站未归档便签（含普通 SuperAgent 会话派出的任务）。
  const allTasks = useMemo(
    () => (rawTasks.some(task => task.archivedAt) ? rawTasks.filter(task => !task.archivedAt) : rawTasks),
    [rawTasks]
  );
  // 主会话归属便签：严格隔离普通 SuperAgent 会话派活，避免污染小猫心情与计数。
  const tasks = useMemo(() => {
    if (!mainId) return EMPTY_TASKS;
    return allTasks.filter(
      task => !task.ownerSessionId || task.ownerSessionId === mainId || Boolean(ancestorIds?.includes(task.ownerSessionId))
    );
  }, [allTasks, mainId, ancestorIds]);
  const archivedTasks = useMemo(() => {
    if (!rawTasks.some(task => task.archivedAt)) return EMPTY_TASKS;
    return rawTasks.filter(task => {
      if (!task.archivedAt) return false;
      if (!mainId) return false;
      return !task.ownerSessionId || task.ownerSessionId === mainId || Boolean(ancestorIds?.includes(task.ownerSessionId));
    });
  }, [rawTasks, mainId, ancestorIds]);
  const archivedTaskCount = typeof data?.archivedTaskCount === 'number'
    ? data.archivedTaskCount
    : archivedTasks.length;
  const stage = lifecycle?.cat?.lifeStage;
  const recent = useCompanionStore(store => store.recent);
  const lastActiveAt = useCompanionStore(store => store.lastActiveAt);
  const now = useMoodClock(recent?.at, lastActiveAt, stage);
  const companion = data?.companion ?? undefined;
  const drafts = data?.drafts;
  const pendingDrafts = useMemo(() => (drafts ?? []).filter(draft => draft.state === 'pending').length, [drafts]);
  const maintenanceRunning = Boolean(lifecycle?.maintenance);
  const mainState = mainSession?.state;
  const mainError = mainSession?.error;
  const archived = Boolean(mainSession?.archivedAt);

  const rawMood = useMemo(() => deriveMood({
    mainState,
    mainError,
    archived,
    tasks,
    pendingDrafts,
    maintenanceRunning,
    stage,
    recent,
    lastActiveAt,
    now,
    localHour: new Date(now).getHours(),
  }), [mainState, mainError, archived, tasks, pendingDrafts, maintenanceRunning, stage, recent, lastActiveAt, now]);

  const mood = useStableMood(rawMood);
  const loaded = isAssistantStateLoaded(state);

  return useMemo(() => {
    const counts = countNotes(tasks);
    const hasFailedNeedsUser = hasFailedNeedsUserTask(tasks);
    const name = companion?.name ?? (mainSession?.customTitle?.trim() || DEFAULT_KITTEN_NAME);
    const moodMeta = kittenMoodMeta(mood, locale);
    return {
      loaded,
      isError: state.isError,
      adopted: Boolean(mainId),
      mainId,
      mainSession,
      companion,
      ...(pet ? { pet } : {}),
      ...(brandLogo ? { brandLogo } : {}),
      name,
      tasks,
      allTasks,
      counts,
      pendingDrafts,
      mood,
      moodMeta,
      status: companionStatus({
        mainState,
        mainError,
        archived,
        counts,
        pendingDrafts,
        maintenanceRunning: Boolean(lifecycle?.maintenance) && !isMainBusy(mainState),
        hasFailedNeedsUser,
        mood,
        ...(recent ? { recent: recent.kind } : {}),
      }, locale),
      busy: isMainBusy(mainState) || maintenanceRunning,
      archivedTasks,
      archivedTaskCount,
      ...(lifecycle ? { lifecycle } : {}),
      ...(lifecycle?.cat ? { stage: lifecycle.cat.lifeStage, generation: lifecycle.cat.generation } : {})
    };
  }, [loaded, state.isError, locale, mainId, mainSession, companion, pet, brandLogo, tasks, allTasks, archivedTasks, archivedTaskCount, lifecycle, pendingDrafts, maintenanceRunning, mainState, mainError, archived, mood, recent]);
}

/* ---------- 导航：小猫的各处入口都要能「去主会话 / 打开便签对应的会话 / 去认领」 ---------- */

export type CompanionNav = {
  /** 打开主会话（小猫从当前位置形变过去）。没认领时转去认领；刚认领还没轮询到时可以直接给 id。 */
  openMain(sessionId?: string): void;
  /** 打开便签对应的侧边会话：`pane` 在右侧副屏打开，`primary` 直接切换主视图，`auto` 在主会话视图时走右侧副屏、其余切过去。 */
  openTask(task: AssistantTask, where?: 'auto' | 'primary' | 'pane'): void;
  /** 回首页并展开认领卡片。 */
  goAdopt(): void;
  openSettings(): void;
  /** 打开任意会话（例如已退休小猫的只读旧会话）。 */
  openSession(sessionId: string): void;
  /** 切到自由拖拽看板视图。 */
  openBoard(boardId?: string): void;
};

const noop = () => undefined;
const fallbackNav: CompanionNav = { openMain: noop, openTask: noop, goAdopt: noop, openSettings: noop, openSession: noop, openBoard: noop };
const CompanionNavContext = createContext<CompanionNav>(fallbackNav);
export const CompanionNavProvider = CompanionNavContext.Provider;
export const useCompanionNav = () => useContext(CompanionNavContext);
