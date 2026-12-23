import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LOG_MAX_BYTES,
  DEFAULT_LOG_MAX_FILES,
  MIN_LOG_MAX_BYTES,
  parseLogRotationConfig,
  rotatedLogPath,
  rotateLogFileIfNeeded,
  RotatingLogWriter
} from './log-rotation.js';
import { readStartupLog } from './command.js';
import { computeWeakEtag, matchesIfNoneMatch } from '../http-cache.js';

describe('daemon log rotation & bounded startup log reader', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'agentdock-log-rot-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('parses rotation config from env with safe defaults and clamping', () => {
    expect(parseLogRotationConfig({})).toEqual({
      maxBytes: DEFAULT_LOG_MAX_BYTES,
      maxFiles: DEFAULT_LOG_MAX_FILES
    });
    expect(parseLogRotationConfig({ AGENTDOCK_LOG_MAX_BYTES: '0', AGENTDOCK_LOG_MAX_FILES: '99' })).toEqual({
      maxBytes: 0,
      maxFiles: 20
    });
    expect(parseLogRotationConfig({ AGENTDOCK_LOG_MAX_BYTES: '100', AGENTDOCK_LOG_MAX_FILES: '3' })).toEqual({
      maxBytes: MIN_LOG_MAX_BYTES,
      maxFiles: 3
    });
  });

  it('rotates oversized log file before startup and enforces maxFiles cap', () => {
    const logFile = join(tmp, 'agentdock.log');
    writeFileSync(logFile, 'A'.repeat(2048));
    writeFileSync(rotatedLogPath(logFile, 1), 'OLD-1');
    writeFileSync(rotatedLogPath(logFile, 2), 'OLD-2');
    writeFileSync(rotatedLogPath(logFile, 3), 'OLD-3');

    // Below threshold -> untouched
    expect(rotateLogFileIfNeeded(logFile, { maxBytes: 4096, maxFiles: 3 })).toEqual({ rotated: false, previousSize: 2048 });
    expect(existsSync(logFile)).toBe(true);

    // At/above threshold -> shift .1 -> .2 -> .3, drop old .3, move current -> .1
    const res = rotateLogFileIfNeeded(logFile, { maxBytes: 1024, maxFiles: 3 });
    expect(res).toEqual({ rotated: true, previousSize: 2048 });
    expect(existsSync(logFile)).toBe(false);
    expect(readFileSync(rotatedLogPath(logFile, 1), 'utf8')).toBe('A'.repeat(2048));
    expect(readFileSync(rotatedLogPath(logFile, 2), 'utf8')).toBe('OLD-1');
    expect(readFileSync(rotatedLogPath(logFile, 3), 'utf8')).toBe('OLD-2');
    expect(existsSync(rotatedLogPath(logFile, 4))).toBe(false);
  });

  it('rotates asynchronously during runtime writes without exceeding maxFiles', async () => {
    const logFile = join(tmp, 'runtime.log');
    const writer = new RotatingLogWriter(logFile, { maxBytes: 1024, maxFiles: 2 });
    try {
      for (let i = 0; i < 12; i += 1) {
        writer.write(`line-${String(i).padStart(2, '0')}-${'x'.repeat(260)}\n`);
        await writer.flush();
      }
    } finally {
      await writer.close();
    }

    expect(existsSync(logFile)).toBe(true);
    expect(existsSync(rotatedLogPath(logFile, 1))).toBe(true);
    expect(existsSync(rotatedLogPath(logFile, 2))).toBe(true);
    expect(existsSync(rotatedLogPath(logFile, 3))).toBe(false);
    expect(statSync(logFile).size).toBeLessThanOrEqual(1024);
    expect(statSync(rotatedLogPath(logFile, 1)).size).toBeLessThanOrEqual(1024);
    expect(readFileSync(logFile, 'utf8')).toContain('line-11-');
  });

  it('degrades gracefully when log path is unwritable instead of throwing', async () => {
    // Point logFile inside a regular file so mkdir/open fails cleanly
    const blocker = join(tmp, 'not-a-dir');
    writeFileSync(blocker, 'block');
    const errors: unknown[] = [];
    const writer = new RotatingLogWriter(join(blocker, 'agentdock.log'), {
      maxBytes: 1024,
      maxFiles: 2,
      onError: err => errors.push(err)
    });
    writer.write('hello\n');
    await writer.flush();
    await writer.close();
    expect(errors.length).toBeGreaterThan(0);
    expect(writer.getStats().droppedChunks).toBeGreaterThan(0);
  });

  it('readStartupLog reads only bounded tail bytes and handles post-rotation offsets safely', () => {
    const logFile = join(tmp, 'big.log');
    const prefix = 'OLD-'.repeat(5_000); // 20 KB
    const suffix = 'AgentDock ready on :4432\n';
    writeFileSync(logFile, prefix + suffix);

    // Reading from offset right before suffix
    expect(readStartupLog(logFile, Buffer.byteLength(prefix, 'utf8'), 4096)).toBe(suffix.trim());
    // Reading from 0 with small maxBytes cap returns bounded tail only
    const tail = readStartupLog(logFile, 0, 64);
    expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(64);
    expect(tail).toContain('AgentDock ready on :4432');
    // Offset larger than file size (e.g. rotated between spawn and read) falls back to tail
    expect(readStartupLog(logFile, 999_999, 64)).toContain('AgentDock ready on :4432');
  });

  it('computes weak ETags and matches If-None-Match per RFC 9110 weak comparison', () => {
    const etag = computeWeakEtag('{"ok":true}');
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]{22}"$/);
    expect(matchesIfNoneMatch(etag, etag)).toBe(true);
    expect(matchesIfNoneMatch(etag.slice(2), etag)).toBe(true);
    expect(matchesIfNoneMatch(`"other", ${etag}`, etag)).toBe(true);
    expect(matchesIfNoneMatch('*', etag)).toBe(true);
    expect(matchesIfNoneMatch('"different"', etag)).toBe(false);
    expect(matchesIfNoneMatch(undefined, etag)).toBe(false);
  });
});
