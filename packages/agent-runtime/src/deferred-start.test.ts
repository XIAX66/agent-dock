import { describe, expect, it, vi } from 'vitest';
import { RuntimeError, type AgentConfig, type AgentEvent } from '@agent-dock/agent-dock-shared';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime, type AgentDriver, type NormalizedDriverEvent } from './index.js';

const mockAgent: AgentConfig = {
  id: 'mock',
  name: 'Mock Agent',
  command: process.execPath,
  args: [],
  protocol: 'acp',
  cwd: process.cwd(),
  model: 'model-a',
  env: {},
  permissionMode: 'full-trust',
  timeout: 600,
  capabilities: { pause: false, resume: true },
  builtin: false
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

describe('AgentDockRuntime deferred startup (deferStart)', () => {
  it('returns immediately in starting state while driver cold-start runs in background and reuses the same driver for first task', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(mockAgent);
    const startGate = deferred<void>();
    let driverCreatedCount = 0;
    let startCallCount = 0;
    const sentPrompts: string[] = [];
    let emitEvent!: (event: NormalizedDriverEvent) => void;

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        driverCreatedCount += 1;
        emitEvent = onEvent;
        const driver: AgentDriver = {
          start: async () => {
            startCallCount += 1;
            await startGate.promise;
          },
          send: async (prompt: string) => {
            sentPrompts.push(prompt);
            emitEvent({ type: 'text', data: { text: `echo:${prompt}` } });
            emitEvent({ type: 'completed', data: { reason: 'end_turn' } });
          },
          interrupt: async () => undefined,
          resume: async () => undefined,
          stop: async () => undefined
        };
        return driver;
      }
    });

    try {
      const session = await runtime.start({ agentId: 'mock', deferStart: true });
      expect(session.state).toBe('starting');
      expect(driverCreatedCount).toBe(1);
      expect(startCallCount).toBe(1);

      const task = await runtime.dispatch(session.id, 'first hello', 'queue', 'first hello', undefined, undefined, 'cmsg-1');
      expect(task.status).toBe('queued');

      // Driver has still not resolved; no duplicate driver should be created.
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(driverCreatedCount).toBe(1);
      expect(startCallCount).toBe(1);

      // Release cold start: task should immediately run on the same driver.
      startGate.resolve();
      await waitFor(async () => (await runtime.getTasks(session.id))[0]?.status === 'completed');

      expect(driverCreatedCount).toBe(1);
      expect(startCallCount).toBe(1);
      expect(sentPrompts).toEqual(['first hello']);

      const events = await runtime.getEvents(session.id);
      const userTextEvents = events.filter(e => e.type === 'text' && e.data?.role === 'user');
      expect(userTextEvents).toHaveLength(1);
      expect(userTextEvents[0]?.data?.text).toBe('first hello');
      const finalSession = await runtime.getSession(session.id);
      expect(finalSession?.state).toBe('completed');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('queues model switches made during deferStart and applies them once driver is ready', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(mockAgent);
    const startGate = deferred<void>();
    const setModelCalls: string[] = [];

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => ({
        start: async () => { await startGate.promise; },
        send: async () => undefined,
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: async () => undefined,
        setModel: vi.fn(async (m: string) => { setModelCalls.push(m); })
      })
    });

    try {
      const session = await runtime.start({ agentId: 'mock', deferStart: true });
      // Model switch while starting must succeed immediately without blocking on driver.start().
      const updated = await runtime.setModel(session.id, 'model-b');
      expect(updated.model).toBe('model-b');
      expect(setModelCalls).toEqual([]);

      startGate.resolve();
      await waitFor(async () => (await runtime.getSession(session.id))?.state === 'idle');
      expect(setModelCalls).toEqual(['model-b']);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('recovers session to idle (not stuck in starting) with a single error event when background start fails during first task', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(mockAgent);
    const startGate = deferred<void>();
    const stopMock = vi.fn(async () => undefined);

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => ({
        start: async () => { await startGate.promise; },
        send: async () => undefined,
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: stopMock
      })
    });

    try {
      const session = await runtime.start({ agentId: 'mock', deferStart: true });
      await runtime.dispatch(session.id, 'will fail start', 'queue');
      startGate.reject(new Error('CLI handshake failed'));

      await waitFor(async () => (await runtime.getTasks(session.id))[0]?.status === 'failed');
      const latest = await runtime.getSession(session.id);
      expect(latest?.state).toBe('idle');
      expect(latest?.error).toContain('CLI handshake failed');

      const events = await runtime.getEvents(session.id);
      const errorEvents = events.filter(e => e.type === 'error');
      expect(errorEvents).toHaveLength(1);
      expect(String(errorEvents[0]?.data?.message)).toContain('CLI handshake failed');
      expect(stopMock).toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('allows interrupting a session while deferStart is still booting without emitting fake connection errors', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(mockAgent);
    const startGate = deferred<void>();
    const stopMock = vi.fn(async () => {
      startGate.reject(new RuntimeError('START_ABORTED', 'stopped by user', 409));
    });
    const observed: AgentEvent[] = [];

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => ({
        start: async () => { await startGate.promise; },
        send: async () => undefined,
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: stopMock
      })
    });

    try {
      const session = await runtime.start({ agentId: 'mock', deferStart: true });
      runtime.subscribe(session.id, event => observed.push(event));
      await runtime.dispatch(session.id, 'cancel me while booting', 'queue');

      await runtime.interrupt(session.id);
      await waitFor(async () => {
        const current = await runtime.getSession(session.id);
        return current?.state === 'interrupted';
      });

      const latest = await runtime.getSession(session.id);
      expect(latest?.state).toBe('interrupted');
      expect(stopMock).toHaveBeenCalledWith({ discardSession: true });
      const errorEvents = (await runtime.getEvents(session.id)).filter(e => e.type === 'error');
      expect(errorEvents).toHaveLength(0);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('aborts synchronous slow driver.start() via signal, stops driver with discardSession, and removes orphan row even on late resolve', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(mockAgent);
    const startGate = deferred<void>();
    const stopMock = vi.fn(async () => undefined);

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => ({
        start: async () => { await startGate.promise; },
        send: async () => undefined,
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: stopMock
      })
    });

    try {
      const ac = new AbortController();
      const startPromise = runtime.startWithSignal({ agentId: 'mock', title: '慢启动取消测试', idempotencyKey: 'abort-key-1' }, ac.signal);
      await waitFor(async () => (await repos.sessions.list()).length === 1);
      ac.abort();
      await expect(startPromise).rejects.toMatchObject({ code: 'START_ABORTED', statusCode: 409 });

      // Even after slow driver.start() finishes late, no orphan session may remain and driver.stop({ discardSession: true }) must be invoked.
      startGate.resolve();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(stopMock).toHaveBeenCalledWith({ discardSession: true });
      expect(await repos.sessions.list()).toEqual([]);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('deduplicates idempotencyKey creations, supports discardOrphanSessionByIdempotencyKey, and refuses discarding non-orphan sessions', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(mockAgent);
    let startCalls = 0;

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => ({
        start: async () => { startCalls += 1; },
        send: async () => {
          onEvent({ type: 'text', data: { text: 'done' } });
          onEvent({ type: 'completed', data: { reason: 'end_turn' } });
        },
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: async () => undefined
      })
    });

    try {
      const first = await runtime.start({ agentId: 'mock', title: '幂等会话', idempotencyKey: 'idem-rt-1' });
      const second = await runtime.start({ agentId: 'mock', title: '幂等会话', idempotencyKey: 'idem-rt-1' });
      expect(second.id).toBe(first.id);
      expect(first.customTitle).toBe('幂等会话');
      expect(startCalls).toBe(1);

      const discarded = await runtime.discardOrphanSessionByIdempotencyKey('idem-rt-1');
      expect(discarded).toEqual({ discarded: true, sessionId: first.id });
      expect(await repos.sessions.list()).toEqual([]);

      // Re-creating after discard starts fresh cleanly, and once a task is dispatched discardOrphanSession refuses with 409.
      const third = await runtime.start({ agentId: 'mock', idempotencyKey: 'idem-rt-1' });
      expect(third.id).not.toBe(first.id);
      await runtime.dispatch(third.id, 'real message');
      await waitFor(async () => (await runtime.getTasks(third.id))[0]?.status === 'completed');
      await expect(runtime.discardOrphanSession(third.id)).rejects.toMatchObject({ code: 'SESSION_NOT_ORPHAN', statusCode: 409 });
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });
});
