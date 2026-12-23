import type { SessionTurnIndexEntry, SessionTurnsIndex } from '@agent-dock/agent-dock-shared';
import type { DockEvent, Task } from './api';
import type { QuoteDraft } from './multi-quote';
import type { TimelineTurn } from './timeline';
import { isNavigableTurnOrigin } from './turn-nav-model';

/** 首屏向服务端请求的尾部轮次数：覆盖绝大多数日常会话，超长会话则按需向前分页。 */
export const INITIAL_SERVER_TAIL_TURNS = 30;

/** 用户向上翻阅历史时每次向服务端追加请求的轮次数。 */
export const OLDER_SERVER_PAGE_TURNS = 30;

/** 独立历史跳窗居中请求的单侧半径（2 * 5 + 1 = 11 轮完整对话）。 */
export const DETACHED_AROUND_RADIUS_TURNS = 5;

/** 独立历史跳窗内向上/向下单次续翻的轮次步长。 */
export const DETACHED_STEP_TURNS = 15;

/** 切入或打开会话时前端首帧挂载的尾部轮次窗口大小，避免缓存命中的超长会话一次性挂载数百轮 DOM。 */
export const INITIAL_VISIBLE_TURNS = 24;

/** 向上滚动接近顶部或点击「展开更早对话」时，单次从内存释放挂载的轮次步长。 */
export const VISIBLE_TURN_STEP = 24;

/**
 * 独立历史跳窗（Detached Window）状态：
 * 与后台持续接收 SSE 的实时尾窗（React Query `['events', sessionId]`）彻底隔离，
 * 避免实时尾部新消息被硬拼到早期历史片段后造成中间轮次断层。
 */
export interface DetachedHistoryWindow {
  sessionId: string;
  events: DockEvent[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  oldestSequence: number | null;
  newestSequence: number | null;
  anchorTurnId: string;
  anchorSequence?: number;
  loadingDirection: 'before' | 'after' | null;
  jumpEpoch: number;
  /** 为 true 时跳过跳窗自动居中锚点滚动，交由调用方（如决策收件箱卡片定位或批注定位）直接滚到精确子元素。 */
  suppressAnchorScroll?: boolean;
}

export interface VisibleTurnsWindow<T = TimelineTurn> {
  visibleTurns: T[];
  hiddenCount: number;
  startIndex: number;
}

/**
 * 截取尾部可见轮次窗口。`visibleCount` 超出总轮次数时全量返回（`hiddenCount === 0`）。
 */
export function sliceVisibleTurns<T>(turns: readonly T[], visibleCount: number): VisibleTurnsWindow<T> {
  const total = turns.length;
  if (total === 0) {
    return { visibleTurns: [], hiddenCount: 0, startIndex: 0 };
  }
  const normalized = Math.max(1, Math.trunc(visibleCount));
  if (normalized >= total) {
    return { visibleTurns: turns.slice(), hiddenCount: 0, startIndex: 0 };
  }
  const startIndex = total - normalized;
  return {
    visibleTurns: turns.slice(startIndex),
    hiddenCount: startIndex,
    startIndex
  };
}

/**
 * 当搜索定位、轮次导航跳转、批注锚点或决策收件箱需要访问窗口之上的某个轮次时，
 * 计算恰好涵盖该轮次（并向上多保留少量缓冲轮次）的新窗口大小。
 */
export function expandVisibleCountForTurn(
  turns: readonly Pick<TimelineTurn, 'turnId'>[],
  currentVisibleCount: number,
  targetTurnId: string,
  buffer = 4
): number {
  const index = turns.findIndex(turn => turn.turnId === targetTurnId);
  if (index < 0) return currentVisibleCount;
  const required = turns.length - Math.max(0, index - Math.max(0, buffer));
  return Math.max(currentVisibleCount, required);
}

/**
 * 将服务端返回的更早一页事件合入已缓存的事件数组（按 sequence 升序去重，并保留已缓存事件的对象引用）。
 *
 * 首屏尾部分页可能会把序首的 `status(commands/usage)` 提前带回，后续翻页拉回真正的前置历史时，
 * 通过 sequence 去重且保留已缓存事件引用，避免同一条状态事件重复出现。
 */
export function mergeOlderEventsPage(current: readonly DockEvent[], older: readonly DockEvent[]): DockEvent[] {
  if (!older.length) return current as DockEvent[];
  if (!current.length) return older.slice();

  const existingSeqs = new Set<number>();
  for (const event of current) {
    existingSeqs.add(event.sequence);
  }

  const additions: DockEvent[] = [];
  for (const event of older) {
    if (!existingSeqs.has(event.sequence)) {
      existingSeqs.add(event.sequence);
      additions.push(event);
    }
  }
  if (!additions.length) return current as DockEvent[];

  // 快路径：新增的更早事件全部严格早于当前数组首元素，直接前置拼接无需重排。
  const firstCurrentSeq = current[0]!.sequence;
  let allBeforeFirst = true;
  for (let i = 0; i < additions.length; i++) {
    const seq = additions[i]!.sequence;
    if (seq >= firstCurrentSeq || (i > 0 && additions[i - 1]!.sequence > seq)) {
      allBeforeFirst = false;
      break;
    }
  }
  if (allBeforeFirst) {
    return [...additions, ...current];
  }

  const merged = [...additions, ...current];
  merged.sort((left, right) => left.sequence - right.sequence);
  return merged;
}

/**
 * 尾部分页模式下，定位当前已加载窗口内首条正文/轮次事件的时间戳，
 * 用于阻止 `buildTimeline` 为尚未翻出的历史 tasks 合成「只有提问没有回复」的幽灵用户气泡。
 */
export function resolveOmitHistoricalTasksBefore(
  events: readonly DockEvent[] | undefined,
  hasMore: boolean,
  oldestSequence: number | null
): string | undefined {
  if (!hasMore || oldestSequence === null || !events?.length) return undefined;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (event.sequence >= oldestSequence) return event.timestamp;
  }
  return undefined;
}

/**
 * 将服务端返回的更新一页事件合入独立跳窗（按 sequence 升序去重，并保留已缓存事件的对象引用）。
 */
export function mergeNewerEventsPage(current: readonly DockEvent[], newer: readonly DockEvent[]): DockEvent[] {
  if (!newer.length) return current as DockEvent[];
  if (!current.length) return newer.slice();

  const existingSeqs = new Set<number>();
  for (const event of current) {
    existingSeqs.add(event.sequence);
  }

  const additions: DockEvent[] = [];
  for (const event of newer) {
    if (!existingSeqs.has(event.sequence)) {
      existingSeqs.add(event.sequence);
      additions.push(event);
    }
  }
  if (!additions.length) return current as DockEvent[];

  const lastCurrentSeq = current[current.length - 1]!.sequence;
  let allAfterLast = true;
  for (let i = 0; i < additions.length; i++) {
    const seq = additions[i]!.sequence;
    if (seq <= lastCurrentSeq || (i > 0 && additions[i - 1]!.sequence > seq)) {
      allAfterLast = false;
      break;
    }
  }
  if (allAfterLast) {
    return [...current, ...additions];
  }

  const merged = [...current, ...additions];
  merged.sort((left, right) => left.sequence - right.sequence);
  return merged;
}

/**
 * 独立历史跳窗仅覆盖历史中段（例如第 1~8 轮），若把全量 tasks 直接喂给 `buildTimeline`，
 * 它会为窗口外的历史/未来 tasks 合成「只有提问没有回复」的幽灵气泡。
 * 仅保留本窗口事件实际引用的 tasks，即可完整保留发送/完成时间与终态，同时零幽灵气泡。
 */
export function filterTasksForEventsWindow(
  events: readonly DockEvent[],
  tasks: readonly Task[] | undefined
): Task[] {
  if (!events.length || !tasks?.length) return [];
  const referenced = new Set<string>();
  for (const event of events) {
    const data = event.data as Record<string, unknown> | undefined;
    if (!data) continue;
    if (typeof data.taskId === 'string' && data.taskId) referenced.add(data.taskId);
    if (typeof data.steeredTaskId === 'string' && data.steeredTaskId) referenced.add(data.steeredTaskId);
    if (typeof data.targetTaskId === 'string' && data.targetTaskId) referenced.add(data.targetTaskId);
  }
  if (!referenced.size) return [];
  return tasks.filter(task => referenced.has(task.id));
}

export interface JumpRequestController {
  /** 开启一次新的远程跳窗请求：先递增代际并 abort 旧请求，返回当前代际与独立 AbortSignal。 */
  begin(): { gen: number; signal: AbortSignal };
  /** 取消一切在途远程跳窗请求并递增代际，供本地命中、DOM 直滚、退窗或切会话调用。 */
  cancel(): number;
  /** 校验该代际是否仍为最新一次用户意图（防止旧远程请求竞态覆写新选轮）。 */
  isCurrent(gen: number): boolean;
  /** 仅当仍指向本代际时清理内部 AbortController 引用。 */
  clear(gen: number): void;
  currentGen(): number;
}

/**
 * 统一跳转代际与取消控制器（MF-4）：
 * 任何本地跳转、DOM 直滚、退窗或新远程跳转都会先递增代际并 abort 旧请求，
 * 提交远程跳窗前严格核验 `isCurrent(gen)`，彻底杜绝远程跳窗 A 覆写本地/DOM 选轮 B。
 */
export function createJumpRequestController(): JumpRequestController {
  let generation = 0;
  let activeController: AbortController | null = null;
  let activeGen = 0;

  const cancel = (): number => {
    generation += 1;
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    return generation;
  };

  return {
    begin() {
      const gen = cancel();
      const ctl = new AbortController();
      activeController = ctl;
      activeGen = gen;
      return { gen, signal: ctl.signal };
    },
    cancel,
    isCurrent(gen: number) {
      return gen === generation;
    },
    clear(gen: number) {
      if (activeGen === gen) {
        activeController = null;
      }
    },
    currentGen() {
      return generation;
    }
  };
}

/**
 * 非跟随态阅读历史时，若底部有新轮次到达，根据当前已挂载首轮锚点自动扩展可见窗口，
 * 防止 `sliceVisibleTurns` 从尾部截取把用户正在阅读的首轮瞬间卸载掉（SF-4）。
 */
export function resolvePreservedVisibleTurnCount(
  turns: readonly Pick<TimelineTurn, 'turnId'>[],
  requestedCount: number,
  anchoredFirstTurnId: string | null | undefined
): number {
  if (!anchoredFirstTurnId) return requestedCount;
  return expandVisibleCountForTurn(turns, requestedCount, anchoredFirstTurnId, 0);
}

/**
 * 合并独立跳窗轮次与后台实时尾窗轮次供导航条与移动端选择器水合（SF-7）：
 * - 非跳窗态直接复用 `liveTurns` 原引用，零额外分配；
 * - 跳窗态按 `turnId` 去重合并（实时尾窗优先），确保尾窗实时轮次永不缺失且零重复预览请求。
 */
export function mergeLoadedTurnsForNav(
  liveTurns: readonly TimelineTurn[],
  detachedTurns: readonly TimelineTurn[]
): readonly TimelineTurn[] {
  if (!detachedTurns.length) return liveTurns;
  if (!liveTurns.length) return detachedTurns;
  const liveIds = new Set(liveTurns.map(turn => turn.turnId));
  const combined: TimelineTurn[] = [];
  for (const turn of detachedTurns) {
    if (!liveIds.has(turn.turnId)) combined.push(turn);
  }
  for (const turn of liveTurns) {
    combined.push(turn);
  }
  return combined;
}

/**
 * 为决策收件箱卡片查找全量轮次索引中的目标轮次（SF-2）：
 * - 优先按 `card.taskId`（匹配 `entry.taskId` 或 `turn-${card.taskId}`）精确匹配，不受维护/交接系统轮次偏移影响；
 * - 仅当 taskId 未命中时，回退到过滤系统轮次后的 1-based `card.turnIndex`。
 */
export function findTurnIndexEntryForInboxCard(
  turns: readonly SessionTurnIndexEntry[] | undefined,
  card: { taskId?: string; turnIndex: number }
): SessionTurnIndexEntry | undefined {
  if (!turns?.length) return undefined;
  const taskId = card.taskId?.trim();
  if (taskId) {
    const expectedTurnId = `turn-${taskId}`;
    const byTask = turns.find(entry => entry.taskId === taskId || entry.turnId === expectedTurnId);
    if (byTask) return byTask;
  }
  if (card.turnIndex > 0) {
    const navigable = turns.filter(entry => isNavigableTurnOrigin(entry.origin));
    return navigable[card.turnIndex - 1];
  }
  return undefined;
}

/**
 * 在事件列表中反查批注所属轮次 ID（SF-5）：
 * 兼容升级前未存 `anchor.turnId` 的持久化草稿，按 `messageKey`（事件 ID）或摘录片段匹配并回溯最近的 user 锚点。
 */
export function findTurnIdForQuoteInEvents(
  events: readonly DockEvent[],
  draft: Pick<QuoteDraft, 'excerpt' | 'anchor'>
): string | undefined {
  if (draft.anchor?.turnId) return draft.anchor.turnId;
  if (!events.length) return undefined;
  const messageKey = draft.anchor?.messageKey;
  const normalizedExcerpt = draft.excerpt.replace(/\s+/g, ' ').trim();
  const firstLine = normalizedExcerpt.split('\n').map(s => s.trim()).find(s => s.length >= 6) ?? normalizedExcerpt;

  let currentTurnId: string | undefined;
  let fallbackExcerptTurnId: string | undefined;
  for (const event of events) {
    const data = event.data as Record<string, unknown> | undefined;
    if (event.type === 'text' && data?.role === 'user') {
      const rawTaskId = typeof data.taskId === 'string' && data.taskId
        ? data.taskId
        : typeof data.steeredTaskId === 'string' && data.steeredTaskId
          ? data.steeredTaskId
          : undefined;
      currentTurnId = `turn-${rawTaskId ?? event.id}`;
    }
    if (messageKey && event.id === messageKey && currentTurnId) {
      return currentTurnId;
    }
    if (
      !fallbackExcerptTurnId
      && currentTurnId
      && event.type === 'text'
      && data?.role !== 'user'
      && typeof data?.text === 'string'
      && firstLine
    ) {
      const normalizedText = data.text.replace(/\s+/g, ' ');
      if (normalizedText.includes(normalizedExcerpt) || (firstLine.length >= 6 && normalizedText.includes(firstLine))) {
        fallbackExcerptTurnId = currentTurnId;
      }
    }
  }
  return fallbackExcerptTurnId;
}

/** 统计单页事件中包含多少个独立用户轮次锚点（同 taskId 连续用户事件去重，与服务端 session_turns 口径一致）。 */
export function countUserTurnsInEvents(events: readonly DockEvent[]): number {
  let count = 0;
  let lastTaskId: string | null = null;
  for (const event of events) {
    if (event.type !== 'text') continue;
    const data = event.data as Record<string, unknown> | undefined;
    if (!data || data.role !== 'user') continue;
    const rawTaskId = typeof data.taskId === 'string' && data.taskId
      ? data.taskId
      : typeof data.steeredTaskId === 'string' && data.steeredTaskId
        ? data.steeredTaskId
        : null;
    if (rawTaskId && rawTaskId === lastTaskId) continue;
    lastTaskId = rawTaskId;
    count += 1;
  }
  return count;
}

/**
 * 计算顶部「加载更早对话（还有 N 轮）」的精确剩余隐藏轮次：
 * - 优先依据全量 `turnsIndex` 统计 `startSequence < olderOldestSequence` 的有效轮次数；
 * - 无 `turnsIndex` 时使用分页响应时固化的 `olderUnloadedTurns` 不变量，避免底部 SSE 新轮到达后误减顶部未加载历史数。
 */
export function countRemainingHiddenTurns(input: {
  localHiddenCount: number;
  olderHasMore: boolean;
  olderOldestSequence: number | null;
  olderUnloadedTurns: number;
  turnsIndex?: SessionTurnsIndex | null;
}): number {
  const local = Math.max(0, input.localHiddenCount);
  if (!input.olderHasMore) return local;
  if (input.turnsIndex?.turns.length && input.olderOldestSequence !== null) {
    let earlierServerTurns = 0;
    for (const entry of input.turnsIndex.turns) {
      if (entry.startSequence < input.olderOldestSequence && isNavigableTurnOrigin(entry.origin)) {
        earlierServerTurns += 1;
      }
    }
    return local + earlierServerTurns;
  }
  return local + Math.max(0, input.olderUnloadedTurns);
}
