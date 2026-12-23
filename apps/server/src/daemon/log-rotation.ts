import { mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { open, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Writable } from 'node:stream';

/** 单份日志文件默认上限：20 MB。 */
export const DEFAULT_LOG_MAX_BYTES = 20 * 1024 * 1024;
/** 历史轮转备份默认保留份数（.1 ~ .5，总磁盘上限 ≈ 120 MB）。 */
export const DEFAULT_LOG_MAX_FILES = 5;
/** 最小合法单文件阈值（16 KB），兼顾测试与防误配。 */
export const MIN_LOG_MAX_BYTES = 16 * 1024;
/** 单份日志最大保留份数封顶。 */
export const MAX_LOG_MAX_FILES = 20;
/** 内存待刷写队列硬上限（4 MB）：磁盘满/阻塞时优雅丢弃最旧未落盘日志，绝不拖垮主进程内存。 */
const DEFAULT_MAX_PENDING_BYTES = 4 * 1024 * 1024;
/** 每写入 N 次或间隔满周期后顺带校准一次文件真实大小，感知外部清空/截断。 */
const STAT_RECONCILE_EVERY = 200;

export const LOG_MAX_BYTES_ENV = 'AGENTDOCK_LOG_MAX_BYTES';
export const LOG_MAX_FILES_ENV = 'AGENTDOCK_LOG_MAX_FILES';

export interface LogRotationConfig {
  /** 单文件轮转阈值（字节）；设为 0 表示关闭大小轮转。 */
  maxBytes: number;
  /** 保留的历史轮转文件数（logFile.1 .. logFile.<maxFiles>）。 */
  maxFiles: number;
}

export function parseLogRotationConfig(env: NodeJS.ProcessEnv = process.env): LogRotationConfig {
  let maxBytes = DEFAULT_LOG_MAX_BYTES;
  const rawBytes = env[LOG_MAX_BYTES_ENV]?.trim();
  if (rawBytes !== undefined && rawBytes !== '') {
    const parsed = Number(rawBytes);
    if (Number.isFinite(parsed) && parsed >= 0) {
      maxBytes = parsed === 0 ? 0 : Math.max(MIN_LOG_MAX_BYTES, Math.floor(parsed));
    }
  }
  let maxFiles = DEFAULT_LOG_MAX_FILES;
  const rawFiles = env[LOG_MAX_FILES_ENV]?.trim();
  if (rawFiles !== undefined && rawFiles !== '') {
    const parsed = Number(rawFiles);
    if (Number.isFinite(parsed) && parsed >= 1) {
      maxFiles = Math.min(MAX_LOG_MAX_FILES, Math.max(1, Math.floor(parsed)));
    }
  }
  return { maxBytes, maxFiles };
}

export function rotatedLogPath(logFile: string, index: number): string {
  return `${logFile}.${index}`;
}

/**
 * 启动前同步检查并执行一次日志轮转（供 daemonize 在打开 fd 前调用，避免在已膨胀至数百 MB/GB 的旧日志上继续追加）。
 * 全程容错，任何文件系统错误都不阻塞 daemon 启动。
 */
export function rotateLogFileIfNeeded(
  logFile: string,
  options: Partial<LogRotationConfig> = {}
): { rotated: boolean; previousSize: number } {
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const maxFiles = Math.min(MAX_LOG_MAX_FILES, Math.max(1, options.maxFiles ?? DEFAULT_LOG_MAX_FILES));
  if (maxBytes <= 0) return { rotated: false, previousSize: 0 };
  let previousSize = 0;
  try {
    previousSize = statSync(logFile).size;
  } catch {
    return { rotated: false, previousSize: 0 };
  }
  if (previousSize < maxBytes) return { rotated: false, previousSize };
  try {
    try { unlinkSync(rotatedLogPath(logFile, maxFiles)); } catch { /* absent */ }
    for (let i = maxFiles - 1; i >= 1; i -= 1) {
      try { renameSync(rotatedLogPath(logFile, i), rotatedLogPath(logFile, i + 1)); } catch { /* absent */ }
    }
    renameSync(logFile, rotatedLogPath(logFile, 1));
    return { rotated: true, previousSize };
  } catch {
    return { rotated: false, previousSize };
  }
}

async function rotateFilesAsync(logFile: string, maxFiles: number): Promise<void> {
  try { await unlink(rotatedLogPath(logFile, maxFiles)); } catch { /* absent */ }
  for (let i = maxFiles - 1; i >= 1; i -= 1) {
    try { await rename(rotatedLogPath(logFile, i), rotatedLogPath(logFile, i + 1)); } catch { /* absent */ }
  }
  try { await rename(logFile, rotatedLogPath(logFile, 1)); } catch { /* absent or already moved */ }
}

export interface RotatingLogWriterOptions extends Partial<LogRotationConfig> {
  /** 内存队列上限（默认 4 MB）。 */
  maxPendingBytes?: number;
  /** 错误降级回调（仅内部监控，不向 stdout/stderr 递归打印）。 */
  onError?: (error: unknown) => void;
}

/**
 * 异步非阻塞、按大小自动轮转的日志写入器：
 * - 实现 Node `Writable` 接口，可直接作为 Fastify / pino `logger: { stream }`，也可接管 daemon 进程 stdout/stderr；
 * - 写入路径全程走 `fs/promises` 异步队列，不阻塞 Node 事件循环；
 * - 超过 `maxBytes` 时自动关闭当前句柄、滚动重命名 `.1 ~ .N` 并打开新文件；
 * - 队列设有内存上限与完整容错，磁盘满/权限异常时静默降级而不抛未捕获异常。
 */
export class RotatingLogWriter extends Writable {
  readonly logFile: string;
  readonly maxBytes: number;
  readonly maxFiles: number;
  private readonly maxPendingBytes: number;
  private readonly onError?: (error: unknown) => void;

  private handle: FileHandle | null = null;
  private currentSize = -1;
  private writeCountSinceStat = 0;
  private queue: Buffer[] = [];
  private pendingBytes = 0;
  private droppedChunks = 0;
  private draining = false;
  private closing = false;
  private isClosed = false;
  private flushWaiters: Array<() => void> = [];

  constructor(logFile: string, options: RotatingLogWriterOptions = {}) {
    super({ decodeStrings: true });
    this.logFile = logFile;
    this.maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
    this.maxFiles = Math.min(MAX_LOG_MAX_FILES, Math.max(1, options.maxFiles ?? DEFAULT_LOG_MAX_FILES));
    this.maxPendingBytes = Math.max(64 * 1024, options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES);
    this.onError = options.onError;
  }

  /** 将数据排入异步写入队列（零同步 I/O，支持直接调用，也供 `_write` 复用）。 */
  enqueue(chunk: string | Uint8Array): boolean {
    if (this.isClosed || this.closing) return false;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (!buf.length) return true;

    // 内存水位保护：防止磁盘异常阻塞时队列无限膨胀 OOM。
    while (this.pendingBytes + buf.length > this.maxPendingBytes && this.queue.length > 0) {
      const evicted = this.queue.shift()!;
      this.pendingBytes -= evicted.length;
      this.droppedChunks += 1;
    }
    if (buf.length <= this.maxPendingBytes) {
      this.queue.push(buf);
      this.pendingBytes += buf.length;
    } else {
      this.droppedChunks += 1;
      return false;
    }
    this.scheduleDrain();
    return true;
  }

  override _write(chunk: unknown, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk, encoding === 'buffer' as unknown as BufferEncoding ? 'utf8' : encoding)
        : Buffer.from(String(chunk), 'utf8');
    this.enqueue(buf);
    // 立刻回调：绝不让 pino / stdout 背压卡住事件循环或 HTTP 响应。
    callback();
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.close().then(() => callback(), () => callback());
  }

  /** 等待当前已入队的所有日志落盘（用于 daemon 启动完成前确保启动日志完整可读）。 */
  async flush(): Promise<void> {
    if (!this.draining && this.queue.length === 0) return;
    await new Promise<void>(resolve => {
      this.flushWaiters.push(resolve);
      this.scheduleDrain();
    });
  }

  /** 刷完当前队列并安全关闭文件句柄。 */
  async close(): Promise<void> {
    if (this.isClosed) return;
    this.closing = true;
    await this.flush();
    await this.closeHandle();
    this.isClosed = true;
  }

  getStats(): { currentSize: number; pendingBytes: number; droppedChunks: number } {
    return {
      currentSize: Math.max(0, this.currentSize),
      pendingBytes: this.pendingBytes,
      droppedChunks: this.droppedChunks
    };
  }

  private scheduleDrain() {
    if (this.draining) return;
    this.draining = true;
    void this.drainLoop();
  }

  private notifyFlushWaiters() {
    if (this.flushWaiters.length === 0) return;
    const waiters = this.flushWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private async closeHandle(): Promise<void> {
    const h = this.handle;
    this.handle = null;
    if (!h) return;
    try { await h.close(); } catch { /* ignore */ }
  }

  private async ensureHandle(): Promise<FileHandle | null> {
    if (this.handle) return this.handle;
    try {
      mkdirSync(dirname(this.logFile), { recursive: true });
      this.handle = await open(this.logFile, 'a', 0o600);
      try {
        const info = await this.handle.stat();
        this.currentSize = info.size;
      } catch {
        this.currentSize = 0;
      }
      this.writeCountSinceStat = 0;
      return this.handle;
    } catch (error) {
      this.onError?.(error);
      return null;
    }
  }

  private async rotateNow(): Promise<void> {
    await this.closeHandle();
    try {
      await rotateFilesAsync(this.logFile, this.maxFiles);
      this.currentSize = 0;
      this.writeCountSinceStat = 0;
    } catch (error) {
      this.onError?.(error);
    }
  }

  private async drainLoop(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        // 把当前连续小块合并为一次大 write（上限 256 KB），大幅减少 syscall 次数。
        const batch: Buffer[] = [];
        let batchBytes = 0;
        while (this.queue.length > 0 && batchBytes < 256 * 1024) {
          const next = this.queue[0]!;
          if (batch.length > 0 && batchBytes + next.length > 256 * 1024) break;
          this.queue.shift();
          this.pendingBytes -= next.length;
          batch.push(next);
          batchBytes += next.length;
        }
        const payload = batch.length === 1 ? batch[0]! : Buffer.concat(batch, batchBytes);

        let handle = await this.ensureHandle();
        if (!handle) {
          // 磁盘不可用时静默丢弃当前批，防止死循环。
          this.droppedChunks += batch.length;
          continue;
        }

        if (this.maxBytes > 0) {
          // 定期通过 stat 校准，感知外部工具截断或重命名。
          if (this.writeCountSinceStat >= STAT_RECONCILE_EVERY) {
            this.writeCountSinceStat = 0;
            try {
              const info = await stat(this.logFile);
              this.currentSize = info.size;
            } catch {
              // 目标文件已被外部移走：关闭旧句柄，下次写入会重新创建新文件。
              await this.closeHandle();
              this.currentSize = 0;
              handle = await this.ensureHandle();
              if (!handle) continue;
            }
          }
          if (this.currentSize > 0 && this.currentSize + payload.length > this.maxBytes) {
            await this.rotateNow();
            handle = await this.ensureHandle();
            if (!handle) continue;
          }
        }

        try {
          await handle.write(payload);
          this.currentSize = Math.max(0, this.currentSize) + payload.length;
          this.writeCountSinceStat += 1;
        } catch (error) {
          this.onError?.(error);
          await this.closeHandle();
        }
      }
    } finally {
      this.draining = false;
      if (this.queue.length > 0 && !this.isClosed) {
        this.scheduleDrain();
      } else {
        this.notifyFlushWaiters();
      }
    }
  }
}

/**
 * 在 daemon 子进程内接管 `process.stdout.write` 与 `process.stderr.write`，
 * 统一汇入 `RotatingLogWriter`，避免继承自父进程的裸 fd 在日志轮转后继续向旧 inode（`.1`）无限追加。
 * 返回卸载函数供优雅关闭或测试恢复。
 */
export function installProcessLogRedirect(writer: RotatingLogWriter): () => void {
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let active = true;
  let reentering = false;

  const makeRedirect = (fallback: typeof process.stdout.write): typeof process.stdout.write => {
    const redirected = (
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void
    ): boolean => {
      const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      if (!active || reentering) {
        return typeof encodingOrCb === 'function'
          ? fallback(chunk, encodingOrCb)
          : fallback(chunk, encodingOrCb, cb);
      }
      reentering = true;
      try {
        const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8';
        const data = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
        const ok = writer.enqueue(data);
        if (!ok) {
          return typeof encodingOrCb === 'function'
            ? fallback(chunk, encodingOrCb)
            : fallback(chunk, encodingOrCb, cb);
        }
        done?.(null);
        return true;
      } finally {
        reentering = false;
      }
    };
    return redirected as typeof process.stdout.write;
  };

  process.stdout.write = makeRedirect(origStdoutWrite);
  process.stderr.write = makeRedirect(origStderrWrite);

  return () => {
    if (!active) return;
    active = false;
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
  };
}
