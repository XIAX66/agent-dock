import { EventEmitter } from 'node:events';
import { get, type IncomingMessage, type ServerResponse } from 'node:http';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeAllSseStreams, openSseStream, parseStreamAfter, streamSessionEvents } from './sse-stream.js';

class FakeRawRequest extends EventEmitter {
  destroyed = false;
}

class FakeRawResponse extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  headers: Record<string, string> | undefined;
  statusCode: number | undefined;
  chunks: string[] = [];
  writeResult = true;
  throwOnWriteHead: Error | undefined;
  throwOnWrite: Error | undefined;
  throwOnEnd: Error | undefined;
  endCalls = 0;

  writeHead(statusCode: number, headers?: Record<string, string>) {
    if (this.throwOnWriteHead) throw this.throwOnWriteHead;
    this.statusCode = statusCode;
    this.headers = headers;
    return this;
  }

  write(chunk: string) {
    if (this.throwOnWrite) throw this.throwOnWrite;
    this.chunks.push(chunk);
    return this.writeResult;
  }

  end() {
    this.endCalls += 1;
    if (this.throwOnEnd) throw this.throwOnEnd;
    this.writableEnded = true;
    return this;
  }
}

function createFakePair() {
  const reqRaw = new FakeRawRequest();
  const resRaw = new FakeRawResponse();
  const hijack = vi.fn();
  const request = { raw: reqRaw as unknown as IncomingMessage };
  const reply = { raw: resRaw as unknown as ServerResponse, hijack };
  return { reqRaw, resRaw, request, reply, hijack };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('openSseStream & closeAllSseStreams (#40)', () => {
  it('handles pre-closed streams safely without calling writeHead, adding to streams, or leaking timers', () => {
    vi.useFakeTimers();
    const { reqRaw, resRaw, request, reply, hijack } = createFakePair();
    reqRaw.destroyed = true;
    const streams = new Set<ServerResponse>();
    const cleanup = vi.fn();

    const stream = openSseStream({ request, reply, streams, heartbeatMs: 1_000 });

    expect(hijack).toHaveBeenCalledTimes(1);
    expect(stream.isClosed()).toBe(true);
    expect(resRaw.statusCode).toBeUndefined();
    expect(resRaw.chunks).toEqual([]);
    expect(streams.size).toBe(0);

    stream.onClose(cleanup);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(stream.write('data: late\n\n')).toBe(false);
    expect(resRaw.chunks).toEqual([]);

    vi.advanceTimersByTime(5_000);
    expect(resRaw.chunks).toEqual([]);

    // 即使关闭后底层 socket 才发出 EPIPE，也不能抛出未捕获异常
    expect(() => resRaw.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    expect(() => reqRaw.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow();
  });

  it('guards synchronous write throws (ERR_STREAM_WRITE_AFTER_END) and runs idempotent cleanup', () => {
    vi.useFakeTimers();
    const { resRaw, request, reply } = createFakePair();
    const streams = new Set<ServerResponse>();
    const cleanup = vi.fn();

    const stream = openSseStream({ request, reply, streams, heartbeatMs: 1_000 });
    stream.onClose(cleanup);
    expect(streams.size).toBe(1);
    expect(resRaw.chunks).toEqual([': connected\n\n']);

    resRaw.throwOnWrite = Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' });
    expect(stream.write('data: boom\n\n')).toBe(false);
    expect(stream.isClosed()).toBe(true);
    expect(streams.size).toBe(0);
    expect(cleanup).toHaveBeenCalledTimes(1);

    // 再次写入或调用 close/end 均为幂等无副作用
    expect(stream.write('data: again\n\n')).toBe(false);
    stream.close();
    stream.end();
    expect(cleanup).toHaveBeenCalledTimes(1);

    // 心跳定时器已清除，不会继续写入
    vi.advanceTimersByTime(10_000);
    expect(resRaw.chunks).toEqual([': connected\n\n']);
  });

  it('catches EPIPE / ECONNRESET error events before and after close without crashing', () => {
    const { reqRaw, resRaw, request, reply } = createFakePair();
    const streams = new Set<ServerResponse>();
    const cleanup = vi.fn();

    const stream = openSseStream({ request, reply, streams });
    stream.onClose(cleanup);

    expect(() => resRaw.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    expect(stream.isClosed()).toBe(true);
    expect(streams.size).toBe(0);
    expect(cleanup).toHaveBeenCalledTimes(1);

    // 关闭后再次收到延迟 socket error 也不能抛出 unhandled error
    expect(() => resRaw.emit('error', Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow();
    expect(() => reqRaw.emit('error', Object.assign(new Error('aborted'), { code: 'ECONNRESET' }))).not.toThrow();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('resolves backpressure drain() on drain event and aborts immediately on close or error', async () => {
    const first = createFakePair();
    const stream1 = openSseStream({ request: first.request, reply: first.reply, heartbeatMs: 0 });
    first.resRaw.writeResult = false;
    expect(stream1.write('data: big\n\n')).toBe(false);
    let drained = false;
    const drainPromise1 = stream1.drain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    first.resRaw.emit('drain');
    await drainPromise1;
    expect(drained).toBe(true);
    stream1.close();

    // 等待 drain 期间对端断连（close）-> 立刻 resolve，绝不挂死
    const second = createFakePair();
    const stream2 = openSseStream({ request: second.request, reply: second.reply, heartbeatMs: 0 });
    second.resRaw.writeResult = false;
    expect(stream2.write('data: big\n\n')).toBe(false);
    const drainPromise2 = stream2.drain();
    second.resRaw.emit('close');
    await drainPromise2;
    expect(stream2.isClosed()).toBe(true);

    // 等待 drain 期间触发 EPIPE error -> 立刻 resolve，绝不挂死也不抛未捕获异常
    const third = createFakePair();
    const stream3 = openSseStream({ request: third.request, reply: third.reply, heartbeatMs: 0 });
    third.resRaw.writeResult = false;
    expect(stream3.write('data: big\n\n')).toBe(false);
    const drainPromise3 = stream3.drain();
    third.resRaw.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
    await drainPromise3;
    expect(stream3.isClosed()).toBe(true);
  });

  it('ignores request.raw close when closeOnRequestClose is false (POST SSE endpoints)', () => {
    const { reqRaw, resRaw, request, reply } = createFakePair();
    const streams = new Set<ServerResponse>();
    const cleanup = vi.fn();

    const stream = openSseStream({
      request,
      reply,
      streams,
      closeOnRequestClose: false,
      initialPayload: false,
      heartbeatMs: 0
    });
    stream.onClose(cleanup);

    // POST 请求体读完触发 request.raw close，不能关闭响应流
    reqRaw.destroyed = true;
    reqRaw.emit('close');
    expect(stream.isClosed()).toBe(false);
    expect(stream.write('event: delta\ndata: {"text":"hi"}\n\n')).toBe(true);
    expect(resRaw.chunks).toEqual(['event: delta\ndata: {"text":"hi"}\n\n']);
    expect(cleanup).not.toHaveBeenCalled();

    // 只有 reply.raw close / end 才关闭流
    resRaw.emit('close');
    expect(stream.isClosed()).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(streams.size).toBe(0);
  });

  it('closeAllSseStreams safely ends active streams and skips ended/destroyed/throwing streams on shutdown', () => {
    const active = new FakeRawResponse();
    const alreadyEnded = new FakeRawResponse();
    alreadyEnded.writableEnded = true;
    const destroyed = new FakeRawResponse();
    destroyed.destroyed = true;
    const throwing = new FakeRawResponse();
    throwing.throwOnEnd = new Error('ERR_STREAM_DESTROYED');

    const streams = new Set<ServerResponse>([
      active as unknown as ServerResponse,
      alreadyEnded as unknown as ServerResponse,
      destroyed as unknown as ServerResponse,
      throwing as unknown as ServerResponse
    ]);

    expect(() => closeAllSseStreams(streams)).not.toThrow();
    expect(streams.size).toBe(0);
    expect(active.endCalls).toBe(1);
    expect(active.writableEnded).toBe(true);
    expect(alreadyEnded.endCalls).toBe(0);
    expect(destroyed.endCalls).toBe(0);
    expect(throwing.endCalls).toBe(1);
  });

  it('survives abrupt client disconnect and cleanly ends active SSE streams on Fastify preClose', async () => {
    const app = Fastify();
    const streams = new Set<ServerResponse>();
    let closedCount = 0;
    app.addHook('preClose', async () => {
      closeAllSseStreams(streams);
    });
    app.get('/sse', async (request, reply) => {
      const stream = openSseStream({ request, reply, streams, heartbeatMs: 60_000 });
      stream.onClose(() => { closedCount += 1; });
    });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      // 1. 客户端收到首帧后突然 destroy socket
      await new Promise<void>((resolve, reject) => {
        const req = get(`${address}/sse`, res => {
          res.once('data', () => {
            res.destroy();
            req.destroy();
            resolve();
          });
        });
        req.on('error', () => resolve());
        setTimeout(() => reject(new Error('timed out waiting for SSE chunk')), 3_000);
      });

      // 等待服务端感知 socket 断开并清理
      for (let i = 0; i < 40 && closedCount === 0; i++) {
        await new Promise(r => setTimeout(r, 20));
      }
      expect(closedCount).toBe(1);
      expect(streams.size).toBe(0);

      // 2. 保持一条活跃连接，调用 app.close() 验证 preClose 安全收口且不挂死
      let secondEnded = false;
      await new Promise<void>((resolve, reject) => {
        const req = get(`${address}/sse`, res => {
          res.on('end', () => { secondEnded = true; });
          res.on('close', () => { secondEnded = true; });
          res.once('data', () => resolve());
        });
        req.on('error', () => { secondEnded = true; });
        setTimeout(() => reject(new Error('timed out waiting for second SSE chunk')), 3_000);
      });
      expect(streams.size).toBe(1);
      await app.close();
      expect(streams.size).toBe(0);
      expect(secondEnded || closedCount >= 2).toBe(true);
    } finally {
      await app.close().catch(() => undefined);
    }
  });
});

describe('parseStreamAfter & streamSessionEvents replay backpressure (Issue #172)', () => {
  it('sanitizes invalid, NaN, negative, non-finite, and unsafe stream cursors back to 0', () => {
    expect(parseStreamAfter(undefined)).toBe(0);
    expect(parseStreamAfter(null)).toBe(0);
    expect(parseStreamAfter('')).toBe(0);
    expect(parseStreamAfter('   ')).toBe(0);
    expect(parseStreamAfter('0')).toBe(0);
    expect(parseStreamAfter('-1')).toBe(0);
    expect(parseStreamAfter(-42)).toBe(0);
    expect(parseStreamAfter('NaN')).toBe(0);
    expect(parseStreamAfter(Number.NaN)).toBe(0);
    expect(parseStreamAfter('not-a-number')).toBe(0);
    expect(parseStreamAfter('12abc')).toBe(0);
    expect(parseStreamAfter('Infinity')).toBe(0);
    expect(parseStreamAfter('-Infinity')).toBe(0);
    expect(parseStreamAfter(Number.POSITIVE_INFINITY)).toBe(0);
    expect(parseStreamAfter('1e30')).toBe(0);
    expect(parseStreamAfter({ bad: 1 })).toBe(0);

    expect(parseStreamAfter('42')).toBe(42);
    expect(parseStreamAfter(' 128 ')).toBe(128);
    expect(parseStreamAfter('19.9')).toBe(19);
    expect(parseStreamAfter(7.8)).toBe(7);
    expect(parseStreamAfter(['bad', '7'])).toBe(7);
    expect(parseStreamAfter(['4', '9'])).toBe(9);
    expect(parseStreamAfter(['NaN', '-5'])).toBe(0);
  });

  it('keeps strict order with zero drops or duplicates when live events arrive during backpressured replay drain', async () => {
    const { resRaw, request, reply } = createFakePair();
    const stream = openSseStream({ request, reply, heartbeatMs: 0, initialPayload: false });
    const makeEvt = (sequence: number, type: 'text' | 'thinking' | 'tool_call' | 'tool_result', label: string) => ({
      id: `e_${sequence}`,
      sessionId: 'ses_bp',
      sequence,
      type,
      timestamp: '2026-12-24T00:00:00.000Z',
      data: { label }
    });

    // 在写入 seq=2 和 seq=5 时主动制造 socket 背压（write 返回 false）
    const backpressureSeqs = new Set([2, 5]);
    const origWrite = resRaw.write.bind(resRaw);
    resRaw.write = (chunk: string) => {
      origWrite(chunk);
      const match = /^id: (\d+)\n/.exec(chunk);
      const seq = match ? Number(match[1]) : -1;
      return !backpressureSeqs.has(seq);
    };

    let liveListener: ((event: ReturnType<typeof makeEvt>) => void) | undefined;
    let unsubscribed = false;

    const pumpDone = streamSessionEvents({
      stream,
      after: 0,
      subscribe: listener => {
        liveListener = listener;
        return () => { unsubscribed = true; };
      },
      replay: async function* () {
        yield makeEvt(1, 'text', 'history-1');
        // 回放进行中并发产生实时事件：含重复的 seq=1 以及 seq=2(thinking)/3(tool_call)/4(tool_result)
        liveListener?.(makeEvt(1, 'text', 'dup-1'));
        liveListener?.(makeEvt(2, 'thinking', 'think-2'));
        liveListener?.(makeEvt(3, 'tool_call', 'call-3'));
        liveListener?.(makeEvt(4, 'tool_result', 'result-4'));
      }
    });

    // 等待 pump 写完 seq=1、进入 buffered 排空并在 seq=2 触发背压挂起在 drain()
    await new Promise(r => setTimeout(r, 10));
    const parsedSeqs = () => resRaw.chunks.map(chunk => Number(/^id: (\d+)\n/.exec(chunk)?.[1]));
    expect(parsedSeqs()).toEqual([1, 2]);

    // 关键竞态场景：排空 seq=2 挂起在 await stream.drain() 期间，又有新实时过程事件到达！
    // 旧代码因提前置 replaying=false，此处会直接写出 seq=5/6/7 并把 lastSequence 推高到 7，
    // 导致恢复后 buffered 里的 seq=3(tool_call) 与 seq=4(tool_result) 被静默丢弃。
    liveListener?.(makeEvt(3, 'tool_call', 'dup-3'));
    liveListener?.(makeEvt(5, 'thinking', 'think-5'));
    liveListener?.(makeEvt(6, 'tool_call', 'call-6'));
    liveListener?.(makeEvt(7, 'tool_result', 'result-7'));

    // drain 前新事件必须乖乖待在缓冲队列里，不得超车写出
    expect(parsedSeqs()).toEqual([1, 2]);

    // 第一次 drain：写出 3, 4，接着下一轮排空写到 seq=5 时再次触发背压挂起
    resRaw.emit('drain');
    await new Promise(r => setTimeout(r, 10));
    expect(parsedSeqs()).toEqual([1, 2, 3, 4, 5]);

    // 第二轮排空背压期间继续到达 seq=8
    liveListener?.(makeEvt(8, 'text', 'reply-8'));
    expect(parsedSeqs()).toEqual([1, 2, 3, 4, 5]);

    // 第二次 drain：排空 6, 7, 8，随后原子切回实时直写
    resRaw.emit('drain');
    await pumpDone;
    expect(parsedSeqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // 已原子切回实时直写：新事件 seq=9 立即写出；且若在实时直写阶段再遇背压，也能串行排空不丢序
    liveListener?.(makeEvt(9, 'text', 'live-9'));
    expect(parsedSeqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

    backpressureSeqs.add(10);
    liveListener?.(makeEvt(10, 'thinking', 'live-bp-10'));
    liveListener?.(makeEvt(11, 'tool_call', 'live-queued-11'));
    liveListener?.(makeEvt(12, 'tool_result', 'live-queued-12'));
    expect(parsedSeqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    resRaw.emit('drain');
    await new Promise(r => setTimeout(r, 10));
    expect(parsedSeqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    // 核实完整事件类型顺序与零重复
    const types = resRaw.chunks.map(chunk => /event: ([^\n]+)\n/.exec(chunk)?.[1]);
    expect(types).toEqual([
      'text', 'thinking', 'tool_call', 'tool_result',
      'thinking', 'tool_call', 'tool_result', 'text',
      'text', 'thinking', 'tool_call', 'tool_result'
    ]);

    stream.close();
    expect(unsubscribed).toBe(true);
  });

  it('closes slow consumer stream cleanly when buffered events exceed maxBufferedEvents and unsubscribes on disconnect', async () => {
    // 1. 超过 maxBufferedEvents 保护上限 -> 主动 stream.end() 释放内存并退订
    const pair1 = createFakePair();
    const stream1 = openSseStream({ request: pair1.request, reply: pair1.reply, heartbeatMs: 0, initialPayload: false });
    pair1.resRaw.writeResult = false;
    let live1: ((evt: { sequence: number; type: string }) => void) | undefined;
    let unsub1 = 0;

    const done1 = streamSessionEvents({
      stream: stream1,
      after: 0,
      maxBufferedEvents: 3,
      subscribe: listener => {
        live1 = listener;
        return () => { unsub1 += 1; };
      },
      replay: async function* () {
        yield { sequence: 1, type: 'text' };
      }
    });

    await new Promise(r => setTimeout(r, 10));
    // 此时挂起在 seq=1 的 drain()，连续塞入 4 条超出 maxBufferedEvents=3
    live1?.({ sequence: 2, type: 'thinking' });
    live1?.({ sequence: 3, type: 'tool_call' });
    live1?.({ sequence: 4, type: 'tool_result' });
    expect(stream1.isClosed()).toBe(false);
    live1?.({ sequence: 5, type: 'text' });
    await done1;
    expect(stream1.isClosed()).toBe(true);
    expect(pair1.resRaw.writableEnded).toBe(true);
    expect(unsub1).toBe(1);

    // 2. 排空背压期间客户端直接断连 -> 立刻 resolve 退出并退订，绝不挂死
    const pair2 = createFakePair();
    const stream2 = openSseStream({ request: pair2.request, reply: pair2.reply, heartbeatMs: 0, initialPayload: false });
    pair2.resRaw.writeResult = false;
    let live2: ((evt: { sequence: number; type: string }) => void) | undefined;
    let unsub2 = 0;

    const done2 = streamSessionEvents({
      stream: stream2,
      after: 0,
      subscribe: listener => {
        live2 = listener;
        return () => { unsub2 += 1; };
      },
      replay: async function* () {
        live2?.({ sequence: 2, type: 'thinking' });
        live2?.({ sequence: 3, type: 'tool_call' });
        yield { sequence: 1, type: 'text' };
      }
    });

    await new Promise(r => setTimeout(r, 10));
    pair2.resRaw.emit('close');
    await done2;
    expect(stream2.isClosed()).toBe(true);
    expect(unsub2).toBe(1);
    const writtenBefore = pair2.resRaw.chunks.length;
    live2?.({ sequence: 4, type: 'text' });
    expect(pair2.resRaw.chunks.length).toBe(writtenBefore);
  });
});
