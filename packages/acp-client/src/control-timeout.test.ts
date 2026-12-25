import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { ACP_CONTROL_TIMEOUT_MS, AcpControlTimeoutError, AcpxAdapter } from './index.js';

const testAgent: AgentConfig = {
  id: 'codex',
  name: 'Codex',
  command: process.execPath,
  args: [],
  protocol: 'acp',
  cwd: process.cwd(),
  env: {},
  permissionMode: 'full-trust',
  timeout: 600,
  capabilities: { pause: false, resume: true },
  builtin: false
};

const claudeTestAgent: AgentConfig = {
  ...testAgent,
  id: 'claude',
  name: 'Claude'
};

describe('AcpxAdapter bounded control timeout (#26, #189)', () => {
  it('caps default controlTimeoutMs at 20s even when agent.timeout is 600s', () => {
    const adapter = new AcpxAdapter(testAgent, { onEvent: () => undefined });
    const resolved = (adapter as unknown as { controlTimeoutMs: number }).controlTimeoutMs;
    expect(resolved).toBe(ACP_CONTROL_TIMEOUT_MS);
    expect(resolved).toBe(20_000);
  });

  it('aborts and rejects hanging setConfigOption calls within controlTimeoutMs', async () => {
    const adapter = new AcpxAdapter(testAgent, {
      onEvent: () => undefined,
      controlTimeoutMs: 60
    });
    let observedSignal: AbortSignal | undefined;
    const fakeRuntime = {
      getStatus: async () => ({
        details: {
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }] }
          ]
        }
      }),
      setConfigOption: async ({ signal }: { signal?: AbortSignal }) => {
        observedSignal = signal;
        return await new Promise<void>(() => undefined);
      }
    };
    const internal = adapter as unknown as { runtime: unknown; handle: unknown };
    internal.runtime = fakeRuntime;
    internal.handle = { sessionKey: 'k', backend: 'acpx', runtimeSessionName: 'r' };

    const started = Date.now();
    await expect(adapter.setModel('gpt-5.4')).rejects.toBeInstanceOf(AcpControlTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(observedSignal?.aborted).toBe(true);
  });

  it('aborts and rejects hanging getStatus calls within controlTimeoutMs', async () => {
    const adapter = new AcpxAdapter(testAgent, {
      onEvent: () => undefined,
      controlTimeoutMs: 50
    });
    let aborted = false;
    const fakeRuntime = {
      getStatus: async ({ signal }: { signal?: AbortSignal }) => {
        signal?.addEventListener('abort', () => { aborted = true; });
        return await new Promise(() => undefined);
      }
    };
    const internal = adapter as unknown as { runtime: unknown; handle: unknown };
    internal.runtime = fakeRuntime;
    internal.handle = { sessionKey: 'k', backend: 'acpx', runtimeSessionName: 'r' };

    await expect(adapter.setReasoningEffort('high')).rejects.toBeInstanceOf(AcpControlTimeoutError);
    expect(aborted).toBe(true);
  });

  it('fails fast without falling back to Claude default mode when bypassPermissions times out (#189)', async () => {
    const adapter = new AcpxAdapter(claudeTestAgent, {
      onEvent: () => undefined,
      controlTimeoutMs: 60
    });
    const setMode = vi.fn(async () => await new Promise<void>(() => undefined));
    const internal = adapter as unknown as {
      runtime: unknown;
      handle: unknown;
      applyPermissionMode: () => Promise<void>;
    };
    internal.runtime = { setMode };
    internal.handle = { sessionKey: 'k', backend: 'acpx', runtimeSessionName: 'r' };

    const started = Date.now();
    await expect(internal.applyPermissionMode()).rejects.toBeInstanceOf(AcpControlTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(setMode).toHaveBeenCalledTimes(1);
    expect(setMode).toHaveBeenCalledWith(expect.objectContaining({ mode: 'bypassPermissions' }));
  });

  it('fails fast without retrying default mode when Claude setMode fails with session-load-incompatible error (#189)', async () => {
    const adapter = new AcpxAdapter(claudeTestAgent, {
      onEvent: () => undefined,
      controlTimeoutMs: 200
    });
    const setMode = vi.fn(async () => {
      throw new Error('Resource not found: stale ACP session');
    });
    const internal = adapter as unknown as {
      runtime: unknown;
      handle: unknown;
      applyPermissionMode: () => Promise<void>;
    };
    internal.runtime = { setMode };
    internal.handle = { sessionKey: 'k', backend: 'acpx', runtimeSessionName: 'r' };

    await expect(internal.applyPermissionMode()).rejects.toThrow(/Resource not found/);
    expect(setMode).toHaveBeenCalledTimes(1);
    expect(setMode).toHaveBeenCalledWith(expect.objectContaining({ mode: 'bypassPermissions' }));
  });

  it('normalizes acpx internal TimeoutError into AcpControlTimeoutError to avoid secondary retries (#189)', async () => {
    const adapter = new AcpxAdapter(claudeTestAgent, {
      onEvent: () => undefined,
      controlTimeoutMs: 5_000
    });
    const setMode = vi.fn(async () => {
      const err = new Error('Timed out after 20000ms');
      err.name = 'TimeoutError';
      throw err;
    });
    const internal = adapter as unknown as {
      runtime: unknown;
      handle: unknown;
      applyPermissionMode: () => Promise<void>;
    };
    internal.runtime = { setMode };
    internal.handle = { sessionKey: 'k', backend: 'acpx', runtimeSessionName: 'r' };

    await expect(internal.applyPermissionMode()).rejects.toBeInstanceOf(AcpControlTimeoutError);
    expect(setMode).toHaveBeenCalledTimes(1);
  });

  it('aborts and rejects hanging runtime.steer calls within controlTimeoutMs (#189)', async () => {
    const adapter = new AcpxAdapter(testAgent, {
      onEvent: () => undefined,
      controlTimeoutMs: 60
    });
    let observedSignal: AbortSignal | undefined;
    const internal = adapter as unknown as {
      runtime: unknown;
      handle: unknown;
      turn: unknown;
    };
    internal.runtime = {
      steer: async ({ signal }: { signal?: AbortSignal }) => {
        observedSignal = signal;
        return await new Promise(() => undefined);
      }
    };
    internal.handle = { sessionKey: 'k', backend: 'acpx', runtimeSessionName: 'r' };
    internal.turn = { promptStarted: Promise.resolve() };

    const started = Date.now();
    await expect(adapter.steerMidTurn('focus on tests')).rejects.toBeInstanceOf(AcpControlTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(observedSignal?.aborted).toBe(true);
  });
});
