import type { FastifyReply, FastifyRequest } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface OpenSseStreamOptions {
  request: Pick<FastifyRequest, 'raw'>;
  reply: Pick<FastifyReply, 'hijack' | 'raw'>;
  streams?: Set<ServerResponse>;
  /**
   * GET 长连接应在 `request.raw` 关闭时立即清理；
   * POST SSE 端点（如 `/api/llm/test/stream`、`/api/lark/bot/oneclick`）必须传 `false`，
   * 因为请求体读完 EOF 时 `IncomingMessage` 就会触发 `close`，不能把尚未写完的响应提前掐断。
   */
  closeOnRequestClose?: boolean;
  headers?: Record<string, string>;
  /** 建连后立刻发送的初始帧，传 `false` 可跳过（例如自带首帧的 POST SSE）。 */
  initialPayload?: string | false;
  /** 心跳间隔（毫秒），默认 15s；传 `0` 关闭心跳定时器。 */
  heartbeatMs?: number;
  /** 心跳内容，默认 `: heartbeat\n\n`。 */
  heartbeatPayload?: string;
}

export interface SseStreamHandle {
  isClosed(): boolean;
  /**
   * 写入一段 SSE 文本。流已关闭或写入同步抛错时立刻执行幂等清理并返回 `false`；
   * 正常写入时透传 `ServerResponse.write()` 的背压返回值（`false` 表示需等待 `drain()`）。
   */
  write(chunk: string): boolean;
  /** 等待底层 socket 可写；流在等待期间关闭或报错时立即 resolve，永不永久挂起。 */
  drain(): Promise<void>;
  /** 注册断连/关闭清理回调；若流已关闭会立刻同步执行一次。 */
  onClose(listener: () => void): () => void;
  /** 幂等释放心跳定时器、订阅回调与活跃流集合成员（不强行调用 `raw.end()`）。 */
  close(): void;
  /** 执行 `close()` 并在响应尚未结束/销毁时安全调用 `raw.end()`。 */
  end(): void;
}

const DEFAULT_SSE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no'
};

function isRawAlreadyClosed(
  raw: Pick<ServerResponse, 'destroyed' | 'writableEnded'>,
  reqRaw: Pick<IncomingMessage, 'destroyed'>,
  closeOnRequestClose: boolean
): boolean {
  return Boolean(raw.destroyed || raw.writableEnded || (closeOnRequestClose && reqRaw.destroyed));
}

export function openSseStream(options: OpenSseStreamOptions): SseStreamHandle {
  const {
    request,
    reply,
    streams,
    closeOnRequestClose = true,
    headers,
    initialPayload = ': connected\n\n',
    heartbeatMs = 15_000,
    heartbeatPayload = ': heartbeat\n\n'
  } = options;

  const raw = reply.raw;
  const reqRaw = request.raw;

  reply.hijack();

  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const closeListeners = new Set<() => void>();

  const close = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    raw.off('close', close);
    if (closeOnRequestClose) {
      reqRaw.off('close', close);
    }
    streams?.delete(raw);
    const snapshot = [...closeListeners];
    closeListeners.clear();
    for (const listener of snapshot) {
      try {
        listener();
      } catch {
        /* 清理回调异常不能打断后续释放 */
      }
    }
  };

  // 永久挂接 error 监听器（关闭后保持为 no-op）：半开 TCP socket 在 close 之后仍可能延迟触发
  // EPIPE / ECONNRESET，移除 error 监听会导致 Node 抛出未捕获的 unhandled 'error' event 崩掉 daemon。
  const onSocketError = () => {
    close();
  };
  raw.on('error', onSocketError);
  if (closeOnRequestClose) {
    reqRaw.on('error', onSocketError);
  }

  const isClosed = (): boolean => {
    if (closed) return true;
    if (isRawAlreadyClosed(raw, reqRaw, closeOnRequestClose)) {
      close();
      return true;
    }
    return false;
  };

  const write = (chunk: string): boolean => {
    if (isClosed()) return false;
    try {
      return raw.write(chunk);
    } catch {
      close();
      return false;
    }
  };

  const onClose = (listener: () => void): (() => void) => {
    if (isClosed()) {
      try {
        listener();
      } catch {
        /* ignore */
      }
      return () => {};
    }
    closeListeners.add(listener);
    return () => {
      closeListeners.delete(listener);
    };
  };

  const drain = (): Promise<void> => {
    if (isClosed()) return Promise.resolve();
    return new Promise<void>(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        raw.off('drain', finish);
        raw.off('close', finish);
        raw.off('error', finish);
        offClose();
        resolve();
      };
      const offClose = onClose(finish);
      if (settled) return;
      raw.once('drain', finish);
      raw.once('close', finish);
      raw.once('error', finish);
    });
  };

  const end = () => {
    close();
    if (!raw.writableEnded && !raw.destroyed) {
      try {
        raw.end();
      } catch {
        /* ignore */
      }
    }
  };

  // 写响应头前先检查是否已断连，避免在 pre-closed 流上调用 writeHead / 启动定时器。
  if (isRawAlreadyClosed(raw, reqRaw, closeOnRequestClose)) {
    closed = true;
    return { isClosed, write, drain, onClose, close, end };
  }

  raw.once('close', close);
  if (closeOnRequestClose) {
    reqRaw.once('close', close);
  }
  streams?.add(raw);

  const mergedHeaders = headers ? { ...DEFAULT_SSE_HEADERS, ...headers } : DEFAULT_SSE_HEADERS;
  try {
    raw.writeHead(200, mergedHeaders);
  } catch {
    close();
    return { isClosed, write, drain, onClose, close, end };
  }

  if (initialPayload !== false) {
    write(initialPayload);
  }

  if (!closed && heartbeatMs > 0) {
    heartbeat = setInterval(() => {
      write(heartbeatPayload);
    }, heartbeatMs);
    heartbeat.unref?.();
  }

  return { isClosed, write, drain, onClose, close, end };
}

/**
 * 安全解析 SSE 游标（`query.after` 或 `Last-Event-ID`）：
 * 仅接受有限正安全整数（向下截断小数），其余非法值（`NaN`、非数字串、负数、`Infinity`、超界值）一律回退为 `0`，
 * 避免 `Math.max(NaN, ...)` 污染游标或破坏历史回放与 `lastSequence` 单调去重（Issue #172）。
 */
export function parseStreamAfter(raw: unknown): number {
  if (Array.isArray(raw)) {
    let max = 0;
    for (const item of raw) {
      const parsed = parseStreamAfter(item);
      if (parsed > max) max = parsed;
    }
    return max;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    const truncated = Math.trunc(raw);
    return Number.isSafeInteger(truncated) ? truncated : 0;
  }
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  const truncated = Math.trunc(parsed);
  return Number.isSafeInteger(truncated) ? truncated : 0;
}

/** 单条会话 SSE 连接在回放/背压排空阶段允许暂存的最大实时事件数，防止慢消费者无限堆积导致 OOM。 */
export const MAX_SSE_BUFFERED_EVENTS = 10_000;

export interface StreamSessionEventsOptions<TEvent extends { sequence?: number; type?: string }> {
  stream: SseStreamHandle;
  after: number;
  replay: (after: number) => AsyncIterable<TEvent>;
  subscribe: (listener: (event: TEvent) => void) => () => void;
  transform?: (event: TEvent) => TEvent;
  maxBufferedEvents?: number;
}

/**
 * 会话事件 SSE 统一排空泵（历史回放 -> 缓冲排空 -> 实时直写 + 实时背压串行化）：
 *
 * 1. 先订阅再回放，回放期间实时事件进入 `buffered`；
 * 2. 回放结束后循环排空 `buffered`（全程保持 `buffering = true`），哪怕排空期间 `write()` 触发 socket 背压进入
 *    `await stream.drain()`，新到达的实时事件也继续入队而非超车直写，彻底消除「高序号提前推进 `lastSequence`
 *    导致 `buffered` 里更小序号的 `thinking` / `tool_call` / `tool_result` 被静默丢弃」竞态（Issue #172）；
 * 3. 只有当 `buffered` 彻底为空且没有任何挂起 `drain()` 时，才在同一同步 tick 原子切回 `buffering = false`；
 * 4. 切回实时直写后若再次遭遇 socket 背压，自动重新切回 `buffering = true` 并等待 `drain()` 后按序排空，
 *    超过 `maxBufferedEvents` 保护上限时主动 `stream.end()`，由客户端 `EventSource` 携 `Last-Event-ID` 无损续连。
 */
export async function streamSessionEvents<TEvent extends { sequence?: number; type?: string }>(
  options: StreamSessionEventsOptions<TEvent>
): Promise<void> {
  const {
    stream,
    after,
    replay,
    subscribe,
    transform,
    maxBufferedEvents = MAX_SSE_BUFFERED_EVENTS
  } = options;

  if (stream.isClosed()) return;

  let lastSequence = parseStreamAfter(after);
  let buffering = true;
  let draining = false;
  const buffered: TEvent[] = [];

  const writeEvent = (event: TEvent): boolean => {
    const payload = transform ? transform(event) : event;
    if (typeof payload?.sequence === 'number' && Number.isFinite(payload.sequence)) {
      if (payload.sequence <= lastSequence) return true;
      lastSequence = payload.sequence;
    }
    return stream.write(`id: ${payload.sequence}\nevent: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const enqueueBuffered = (event: TEvent) => {
    if (typeof event?.sequence === 'number' && Number.isFinite(event.sequence) && event.sequence <= lastSequence) {
      return;
    }
    if (buffered.length >= maxBufferedEvents) {
      stream.end();
      return;
    }
    buffered.push(event);
  };

  const drainBuffered = async (waitForDrainFirst: boolean): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      if (waitForDrainFirst && !stream.isClosed()) {
        await stream.drain();
      }
      while (!stream.isClosed() && buffered.length > 0) {
        const batch = buffered.splice(0);
        for (const event of batch) {
          if (stream.isClosed()) return;
          if (!writeEvent(event)) {
            if (stream.isClosed()) return;
            await stream.drain();
          }
        }
      }
      if (!stream.isClosed()) {
        buffering = false;
      }
    } catch {
      stream.end();
    } finally {
      draining = false;
    }
  };

  const unsubscribe = subscribe(event => {
    if (stream.isClosed()) return;
    if (buffering) {
      enqueueBuffered(event);
      return;
    }
    try {
      if (!writeEvent(event) && !stream.isClosed()) {
        buffering = true;
        void drainBuffered(true);
      }
    } catch {
      stream.end();
    }
  });

  stream.onClose(() => {
    buffered.length = 0;
    unsubscribe();
  });

  try {
    for await (const event of replay(lastSequence)) {
      if (stream.isClosed()) break;
      if (!writeEvent(event)) {
        if (stream.isClosed()) break;
        await stream.drain();
      }
    }
    await drainBuffered(false);
  } catch {
    stream.end();
  }
}

/**
 * Fastify `preClose` 安全收口所有活跃 SSE 连接：跳过已结束/已销毁连接并隔离单个流异常。
 */
export function closeAllSseStreams(streams: Set<ServerResponse>): void {
  const active = [...streams];
  streams.clear();
  for (const stream of active) {
    if (stream.writableEnded || stream.destroyed) continue;
    try {
      stream.end();
    } catch {
      /* ignore */
    }
  }
}
