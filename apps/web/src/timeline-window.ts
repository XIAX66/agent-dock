import type { DockEvent, Task } from './api';
import type { TimelineTurn } from './timeline';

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
