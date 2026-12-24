import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockEvent } from './api';
import { mergeEventBatch, replaceEventTail } from './event-buffer';
import { buildSessionStreamUrl } from './nodes/node-routing';

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: (() => void) | void;
}

const hookRuntime = {
  effectIndex: 0,
  refIndex: 0,
  effects: [] as EffectRecord[],
  refs: [] as Array<{ current: unknown }>,
  pending: [] as Array<() => void>,
  reset() {
    this.unmount();
    this.effectIndex = 0;
    this.refIndex = 0;
    this.effects = [];
    this.refs = [];
    this.pending = [];
  },
  render(fn: () => void) {
    this.effectIndex = 0;
    this.refIndex = 0;
    this.pending = [];
    fn();
    for (const run of this.pending) run();
    this.pending = [];
  },
  unmount() {
    for (const record of this.effects) {
      if (typeof record.cleanup === 'function') record.cleanup();
      record.cleanup = undefined;
    }
    this.effects = [];
    this.refs = [];
  }
};

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef<T>(initialValue: T) {
      const idx = hookRuntime.refIndex++;
      if (!hookRuntime.refs[idx]) {
        hookRuntime.refs[idx] = { current: initialValue };
      }
      return hookRuntime.refs[idx] as { current: T };
    },
    useEffect(effect: () => (() => void) | void, deps?: readonly unknown[]) {
      const idx = hookRuntime.effectIndex++;
      const prev = hookRuntime.effects[idx];
      if (!prev) {
        const record: EffectRecord = { deps, cleanup: undefined };
        hookRuntime.effects[idx] = record;
        hookRuntime.pending.push(() => {
          record.cleanup = effect();
        });
      } else if (depsChanged(prev.deps, deps)) {
        const prevCleanup = prev.cleanup;
        prev.deps = deps;
        hookRuntime.pending.push(() => {
          if (typeof prevCleanup === 'function') prevCleanup();
          prev.cleanup = effect();
        });
      }
    }
  };
});

vi.mock('ahooks', () => ({
  useMemoizedFn: <T extends (...args: never[]) => unknown>(fn: T): T => {
    const idx = hookRuntime.refIndex++;
    if (!hookRuntime.refs[idx]) {
      const box = { fn, stable: ((...args: never[]) => box.fn(...args)) as T };
      hookRuntime.refs[idx] = { current: box };
    }
    const box = hookRuntime.refs[idx]!.current as { fn: T; stable: T };
    box.fn = fn;
    return box.stable;
  }
}));

import {
  createBufferedEventQueue,
  createReconnectNotifier,
  notifyEventSnapshotApplied,
  shouldEnableSessionEventStream,
  useBufferedEventStream
} from './useBufferedEventStream';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  closeCalls = 0;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, payload?: unknown): void {
    if (this.closed) return;
    const event = (payload === undefined ? {} : { data: JSON.stringify(payload) }) as Event;
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  close(): void {
    this.closed = true;
    this.closeCalls += 1;
  }
}

const sourceDir = dirname(fileURLToPath(import.meta.url));

const evt = (sequence: number, text: string, type: DockEvent['type'] = 'text', extraData: Record<string, unknown> = {}): DockEvent => ({
  id: `e_${sequence}`,
  sequence,
  type,
  timestamp: '2026-12-22T00:00:00.000Z',
  data: { role: 'assistant', text, ...extraData }
});

describe('SSE reconnect notification', () => {
  it('does not refetch on the first open, but does after every reconnect', () => {
    // 断线期间漏掉的 task 事件不会补发：重连必须触发一次兜底重取。
    const refetch = vi.fn();
    const onOpen = createReconnectNotifier(refetch);
    onOpen();
    expect(refetch).not.toHaveBeenCalled();
    onOpen();
    expect(refetch).toHaveBeenCalledTimes(1);
    onOpen();
    expect(refetch).toHaveBeenCalledTimes(2);
  });
});

describe('buffered SSE queue snapshot floor synchronization (MF-3)', () => {
  it('prunes pending chunks <= snapshotMaxSeq so compact=timeline merged text is never overwritten by trailing SSE chunk', () => {
    let cache: DockEvent[] = [evt(100, 'prev')];
    const queue = createBufferedEventQueue({
      initialLastSequence: 100,
      onFlush: batch => {
        cache = mergeEventBatch(cache, batch);
      }
    });

    // SSE 收到未 flush 的逐片分片 101 ("Hel")、102 ("lo") 和更新的 103 (" world")
    expect(queue.enqueue(evt(101, 'Hel'))).toBe(true);
    expect(queue.enqueue(evt(102, 'lo'))).toBe(true);
    expect(queue.enqueue(evt(103, ' world'))).toBe(true);
    expect(queue.getPendingCount()).toBe(3);

    // 就在 rAF flush 前，compact=timeline 快照写入合并后的 seq=102 ("Hello") 并同步通知水位 102
    const snapshot = [evt(102, 'Hello')];
    queue.applySnapshotFloor(102);
    cache = replaceEventTail(cache, 100, snapshot);

    // pending 中 <= 102 的分片已被同步清掉，只剩 103
    expect(queue.getPendingCount()).toBe(1);
    // 即使此后有更迟到的 seq 102 旧分片再次到达，也会被 snapshotFloor 拦截
    expect(queue.enqueue(evt(102, 'lo'))).toBe(false);

    // 下一帧 flush 仅合入 103，102 的合并整段正文 "Hello" 完整保留、零重复零丢字
    queue.flush();
    expect(cache.map(item => [item.sequence, item.data.text])).toEqual([
      [100, 'prev'],
      [102, 'Hello'],
      [103, ' world']
    ]);
  });

  it('sanitizes NaN/negative initialLastSequence and session stream URL cursor back to 0', () => {
    const queue = createBufferedEventQueue({
      initialLastSequence: Number.NaN,
      onFlush: () => {}
    });
    expect(queue.getLastSequence()).toBe(0);
    queue.advanceLastSequence(-5);
    queue.advanceLastSequence(Number.NaN);
    expect(queue.getLastSequence()).toBe(0);
    queue.advanceLastSequence(14.8);
    expect(queue.getLastSequence()).toBe(14);

    expect(buildSessionStreamUrl('ses_nan', Number.NaN)).toBe('/api/sessions/ses_nan/stream?after=0');
    expect(buildSessionStreamUrl('ses_neg', -9)).toBe('/api/sessions/ses_neg/stream?after=0');
    expect(buildSessionStreamUrl('ses_float', 12.9)).toBe('/api/sessions/ses_float/stream?after=12');
  });
});

describe('session SSE survives transient events.refetch() failures (Issue #172)', () => {
  const originalWindow = globalThis.window;
  const originalEventSource = globalThis.EventSource;
  const originalRAF = globalThis.requestAnimationFrame;
  const originalCAF = globalThis.cancelAnimationFrame;

  let rafCallbacks = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  let windowListeners = new Map<string, Set<EventListener>>();

  const flushFrames = () => {
    const pending = [...rafCallbacks.entries()];
    rafCallbacks.clear();
    for (const [, cb] of pending) cb(0);
  };

  beforeEach(() => {
    hookRuntime.reset();
    FakeEventSource.instances = [];
    rafCallbacks = new Map();
    nextRafId = 1;
    windowListeners = new Map();

    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafCallbacks.delete(id);
    });
    vi.stubGlobal('window', {
      addEventListener(type: string, listener: EventListener) {
        let set = windowListeners.get(type);
        if (!set) {
          set = new Set();
          windowListeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        windowListeners.get(type)?.delete(listener);
      }
    });
  });

  afterEach(() => {
    hookRuntime.reset();
    vi.unstubAllGlobals();
    if (originalWindow !== undefined) globalThis.window = originalWindow;
    if (originalEventSource !== undefined) globalThis.EventSource = originalEventSource;
    if (originalRAF !== undefined) globalThis.requestAnimationFrame = originalRAF;
    if (originalCAF !== undefined) globalThis.cancelAnimationFrame = originalCAF;
  });

  it('shouldEnableSessionEventStream keeps SSE alive whenever cached snapshot exists unless remote node is offline', () => {
    expect(shouldEnableSessionEventStream({ isSuccess: false, hasData: false, isRemoteNodeOffline: false })).toBe(false);
    expect(shouldEnableSessionEventStream({ isSuccess: true, hasData: true, isRemoteNodeOffline: false })).toBe(true);
    // 后台 refetch 瞬时失败：TanStack Query 将 isSuccess 翻为 false，但 data 仍在 -> 必须保持 SSE 存活
    expect(shouldEnableSessionEventStream({ isSuccess: false, hasData: true, isRemoteNodeOffline: false })).toBe(true);
    // 远端节点离线时仍正常断开
    expect(shouldEnableSessionEventStream({ isSuccess: true, hasData: true, isRemoteNodeOffline: true })).toBe(false);
    expect(shouldEnableSessionEventStream({ isSuccess: false, hasData: true, isRemoteNodeOffline: true })).toBe(false);
  });

  it('does not tear down EventSource on transient TanStack Query refetch failure, keeps streaming process events, and reconciles cleanly on recovery', async () => {
    const sessionId = 'ses_172_refetch';
    const queryKey = ['events', sessionId] as const;
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false }
      }
    });
    queryClient.setQueryDefaults(['events'], { structuralSharing: false });

    let fetchCount = 0;
    const observer = new QueryObserver<DockEvent[]>(queryClient, {
      queryKey,
      retry: false,
      queryFn: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          // 1. 首次加载返回初始快照 seq 1..2
          const initial = [
            evt(1, '请帮我排查问题', 'text', { role: 'user' }),
            evt(2, '开始分析', 'text', { role: 'assistant' })
          ];
          notifyEventSnapshotApplied(sessionId, 2);
          return initial;
        }
        if (fetchCount === 2) {
          // 2. 后台 refetch 瞬时失败
          throw new Error('502 Bad Gateway (transient)');
        }
        // 3. 后续恢复 refetch 返回 compact=timeline 合并快照（覆盖到 seq=5）
        const live = queryClient.getQueryData<DockEvent[]>(queryKey) ?? [];
        const fresh = [
          evt(3, '先检查服务端背压与前端 refetch', 'thinking'),
          evt(4, 'run_command', 'tool_call', { id: 'tc_1', status: 'running' }),
          evt(5, 'done', 'tool_result', { id: 'tc_1', status: 'completed' })
        ];
        notifyEventSnapshotApplied(sessionId, 5);
        return replaceEventTail(live, 2, fresh);
      }
    });

    let isRemoteNodeOffline = false;
    const sidecarEvents: DockEvent[] = [];
    const renderHook = () => {
      const state = observer.getCurrentResult();
      const enabled = shouldEnableSessionEventStream({
        isSuccess: state.isSuccess,
        hasData: state.data !== undefined,
        isRemoteNodeOffline
      });
      hookRuntime.render(() => {
        useBufferedEventStream({
          sessionId,
          enabled,
          runId: 'run_1',
          queryClient,
          onSidecarEvent: event => sidecarEvents.push(event)
        });
      });
      return { state, enabled };
    };

    const unsubscribeObserver = observer.subscribe(() => {
      renderHook();
    });

    try {
      // 初始挂载：pending 无数据 -> 不建连
      const initial = renderHook();
      expect(initial.state.isSuccess).toBe(false);
      expect(initial.state.data).toBeUndefined();
      expect(initial.enabled).toBe(false);
      expect(FakeEventSource.instances).toHaveLength(0);

      // 等待首次加载完成 -> 建立唯一一条 EventSource（after=2）
      await observer.refetch();
      const afterLoad = renderHook();
      expect(afterLoad.state.isSuccess).toBe(true);
      expect(afterLoad.enabled).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(1);
      const sse = FakeEventSource.instances[0]!;
      expect(sse.url).toBe(`/api/sessions/${sessionId}/stream?after=2`);
      expect(sse.closed).toBe(false);

      // 触发后台 refetch 且瞬时抛错：TanStack Query 将 isSuccess 置为 false，但保留 data
      const failedRefetch = await observer.refetch();
      expect(failedRefetch.isError).toBe(true);
      expect(failedRefetch.isSuccess).toBe(false);
      expect(failedRefetch.data).toHaveLength(2);

      const duringFailure = renderHook();
      expect(duringFailure.state.isSuccess).toBe(false);
      expect(duringFailure.state.data).toHaveLength(2);
      expect(duringFailure.enabled).toBe(true);
      // 关键断言：SSE 连接绝对不能被拆毁或重建！
      expect(sse.closed).toBe(false);
      expect(sse.closeCalls).toBe(0);
      expect(FakeEventSource.instances).toHaveLength(1);

      // 在 refetch 报错态下，持续推入 thinking / tool_call / tool_result 过程事件，全部正常入队渲染
      sse.emit('thinking', evt(3, '先检查服务端背压', 'thinking'));
      sse.emit('tool_call', evt(4, 'run_command', 'tool_call', { id: 'tc_1', status: 'running' }));
      sse.emit('tool_result', evt(5, 'done', 'tool_result', { id: 'tc_1', status: 'completed' }));
      flushFrames();

      const liveAfterStream = queryClient.getQueryData<DockEvent[]>(queryKey) ?? [];
      expect(liveAfterStream.map(item => [item.sequence, item.type])).toEqual([
        [1, 'text'],
        [2, 'text'],
        [3, 'thinking'],
        [4, 'tool_call'],
        [5, 'tool_result']
      ]);
      expect(sidecarEvents.map(item => item.sequence)).toEqual([3, 4, 5]);

      // 后续恢复 refetch 成功，并紧接着收到旧分片 seq=5（应被 snapshotFloor 拦截）与新事件 seq=6（正常保留）
      const recovered = await observer.refetch();
      expect(recovered.isSuccess).toBe(true);
      expect(sse.closed).toBe(false);
      expect(FakeEventSource.instances).toHaveLength(1);

      sse.emit('tool_result', evt(5, 'stale-duplicate', 'tool_result'));
      sse.emit('text', evt(6, '修复完成', 'text'));
      flushFrames();

      const finalEvents = queryClient.getQueryData<DockEvent[]>(queryKey) ?? [];
      expect(finalEvents.map(item => [item.sequence, item.type, item.data.text])).toEqual([
        [1, 'text', '请帮我排查问题'],
        [2, 'text', '开始分析'],
        [3, 'thinking', '先检查服务端背压与前端 refetch'],
        [4, 'tool_call', 'run_command'],
        [5, 'tool_result', 'done'],
        [6, 'text', '修复完成']
      ]);

      // 远端节点离线时仍按预期释放 SSE 连接
      isRemoteNodeOffline = true;
      const offline = renderHook();
      expect(offline.enabled).toBe(false);
      expect(sse.closed).toBe(true);
    } finally {
      unsubscribeObserver();
      queryClient.clear();
    }
  });

  it('guards SessionPane against gating useBufferedEventStream on bare events.isSuccess and preserves healNextFetch across failures', () => {
    const sessionPaneSrc = readFileSync(join(sourceDir, 'SessionPane.tsx'), 'utf8');
    expect(sessionPaneSrc).not.toMatch(/enabled:\s*events\.isSuccess\s*&&\s*!isRemoteNodeOffline/);
    expect(sessionPaneSrc).toContain('shouldEnableSessionEventStream({');
    expect(sessionPaneSrc).toContain('hasData: events.data !== undefined');
    expect(sessionPaneSrc).toContain('if (heal && activeSessionIdRef.current === sessionId)');
  });
});
