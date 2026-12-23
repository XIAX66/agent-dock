import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiRequestTimeoutError, DEFAULT_API_TIMEOUT_MS, json, resetLegacyTimelineCompatibilityState } from './api';

describe('web api default request timeout (#26)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetLegacyTimelineCompatibilityState();
    vi.restoreAllMocks();
  });

  it('defaults to 30s timeout constant', () => {
    expect(DEFAULT_API_TIMEOUT_MS).toBe(30_000);
  });

  it('aborts hanging requests and throws ApiRequestTimeoutError when timeoutMs elapses', async () => {
    let observedAborted = false;
    globalThis.fetch = vi.fn((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        observedAborted = true;
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })) as typeof fetch;

    await expect(json('/api/sessions/test/config', { timeoutMs: 40 })).rejects.toBeInstanceOf(ApiRequestTimeoutError);
    expect(observedAborted).toBe(true);
  });

  it('propagates caller AbortSignal cancellation without misclassifying as timeout', async () => {
    globalThis.fetch = vi.fn((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('User cancelled');
        err.name = 'AbortError';
        reject(err);
      });
    })) as typeof fetch;

    const controller = new AbortController();
    const pending = json('/api/sessions', { signal: controller.signal, timeoutMs: 5_000 });
    controller.abort();

    await expect(pending).rejects.toSatisfy((error: unknown) => {
      return !(error instanceof ApiRequestTimeoutError) && error instanceof Error && error.name === 'AbortError';
    });
  });

  it('downgrades legacy Spoke/server responses that do not support compact=timeline to compact=thinking (SF-9)', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('compact=timeline') && url.includes('tailTurns=')) {
        // 模拟旧版 Spoke 不识 compact=timeline&tailTurns，直接返回裸数组
        return new Response(JSON.stringify([
          { id: 'e1', sequence: 1, type: 'text', timestamp: '2026-12-22T00:00:00Z', data: { role: 'user', text: 'hi' }, raw: '{}' }
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify([
        { id: 'e2', sequence: 2, type: 'text', timestamp: '2026-12-22T00:00:01Z', data: { role: 'assistant', text: 'ok' } }
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const page = await api.eventsTimelinePage('ses_legacy_spoke', { tailTurns: 30 });
    expect(page.hasMore).toBe(false);
    expect(page.events).toHaveLength(1);

    // 后续增量拉取必须自动降级为 compact=thinking，避免继续触发旧版未压缩全量流
    const inc = await api.eventsTimeline('ses_legacy_spoke', 1);
    expect(inc).toHaveLength(1);
    expect(requestedUrls[1]).toContain('compact=thinking');
    expect(requestedUrls[1]).not.toContain('compact=timeline');
  });
});
