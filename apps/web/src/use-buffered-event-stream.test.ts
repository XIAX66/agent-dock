import { describe, expect, it, vi } from 'vitest';
import type { DockEvent } from './api';
import { mergeEventBatch, replaceEventTail } from './event-buffer';
import { createBufferedEventQueue, createReconnectNotifier } from './useBufferedEventStream';

const evt = (sequence: number, text: string): DockEvent => ({
  id: `e_${sequence}`,
  sequence,
  type: 'text',
  timestamp: '2026-12-22T00:00:00.000Z',
  data: { role: 'assistant', text }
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
});
