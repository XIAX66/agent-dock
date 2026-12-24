import { afterEach, describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  DEFAULT_HERDR_ENGINE_SETTINGS,
  EXECUTION_ENGINE_CONFIG_KEY,
  extractTrailingAskUserQuestion,
  type AgentConfig,
  type ExecutionEngineSettings
} from '@agent-dock/agent-dock-shared';
import { MockHerdrServer } from '../../herder-client/src/mock-server.js';
import { AgentDockRuntime, ConsecutiveToolFailureTracker } from './index.js';

function makeAgent(id: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id,
    name: id.toUpperCase(),
    command: 'node',
    args: [],
    protocol: 'acp',
    cwd: process.cwd(),
    env: {},
    permissionMode: 'full-trust',
    timeout: 60,
    capabilities: { pause: false, resume: true },
    builtin: false,
    ...overrides
  };
}

describe('ExecutionEngineRegistry dual-engine switching, inheritance & isolation', () => {
  let mockHerdr: MockHerdrServer | undefined;

  afterEach(async () => {
    if (mockHerdr) {
      await mockHerdr.close();
      mockHerdr = undefined;
    }
  });

  it('enforces 3-level engine inheritance (session > agent > global default) and locks engine per session', async () => {
    mockHerdr = new MockHerdrServer({
      onPrompt: (pane, text, helpers) => {
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, [
            `Herdr reply for: ${text}`,
            '<agentdock-ask-user-question id="rt_q1" title="Continue?">',
            '  <question id="q1" multi="false">',
            '    <prompt>Confirm?</prompt>',
            '    <option value="ok" recommended="true">OK</option>',
            '    <option value="no">Cancel</option>',
            '  </question>',
            '</agentdock-ask-user-question>'
          ].join('\n'));
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 20);
      }
    });
    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');

    const settings: ExecutionEngineSettings = {
      defaultEngine: 'acpx',
      herder: {
        ...DEFAULT_HERDR_ENGINE_SETTINGS,
        socketPath,
        autoStartServer: false,
        enableTranscriptSidecar: false
      }
    };
    await repos.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify(settings));

    const acpxCalls: string[] = [];
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent, _onExit, sessionId) => ({
        async start() { acpxCalls.push(`start:${sessionId}`); },
        async send(prompt) {
          acpxCalls.push(`send:${sessionId}:${prompt}`);
          onEvent({ type: 'text', data: { text: `ACPX reply: ${prompt}` } });
          onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
        },
        async interrupt() {},
        async resume() {},
        async stop() {}
      })
    });

    try {
      await runtime.initialize([
        makeAgent('kimi'),
        makeAgent('qwen', { engine: 'herder' })
      ]);

      // 1. Default global engine is acpx -> kimi uses acpx
      const acpxSession = await runtime.start({ agentId: 'kimi' });
      expect(acpxSession.engine).toBe('acpx');
      expect(acpxSession.engineCapabilities?.liveModelSwitch).toBe(true);
      expect(acpxSession.engineCapabilities?.liveTerminalAttach).toBe(false);
      const acpxTask = await runtime.send(acpxSession.id, 'ping acpx');
      expect(acpxTask.status).toBe('completed');
      expect(acpxTask.finalText).toBe('ACPX reply: ping acpx');
      expect(acpxCalls).toHaveLength(2);

      // 2. Agent-level override (qwen.engine = 'herder') -> qwen uses herder
      const herderByAgent = await runtime.start({ agentId: 'qwen' });
      expect(herderByAgent.engine).toBe('herder');
      expect(herderByAgent.engineCapabilities?.liveTerminalAttach).toBe(true);
      expect(herderByAgent.engineCapabilities?.liveModelSwitch).toBe(false);
      expect(herderByAgent.engineMeta?.paneId).toBeDefined();

      // 3. Per-session override on an acpx-default agent -> kimi uses herder
      const herderBySession = await runtime.start({ agentId: 'kimi', engine: 'herder' });
      expect(herderBySession.engine).toBe('herder');
      const herderTask = await runtime.send(herderBySession.id, 'check xml');
      expect(herderTask.status).toBe('completed');
      expect(herderTask.finalText).toContain('Herdr reply for: check xml');
      expect(extractTrailingAskUserQuestion(herderTask.finalText ?? '').spec?.id).toBe('rt_q1');

      // Live model switch is cleanly rejected on an active Herdr session
      await expect(runtime.setModel(herderBySession.id, 'other-model')).rejects.toMatchObject({
        code: 'MODEL_SWITCH_UNSUPPORTED',
        statusCode: 422
      });

      // sendHerderKeys delivers keys directly to the Herdr pane
      await runtime.sendHerderKeys(herderBySession.id, ['enter']);
      const targetPane = mockHerdr.getPane(herderBySession.engineMeta!.paneId!);
      expect(targetPane?.receivedKeys).toContainEqual(['enter']);

      // Verify sessions stay locked even if global default engine flips later
      await repos.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify({ ...settings, defaultEngine: 'herder' }));
      const reloadedAcpx = await runtime.getSessionWithTitle(acpxSession.id);
      expect(reloadedAcpx?.engine).toBe('acpx');

      // Verify concurrent ACPX + Herdr turns run cleanly without interference
      const [concurrentAcpx, concurrentHerdr] = await Promise.all([
        runtime.send(acpxSession.id, 'concurrent-acpx'),
        runtime.send(herderBySession.id, 'concurrent-herdr')
      ]);
      expect(concurrentAcpx.status).toBe('completed');
      expect(concurrentAcpx.finalText).toBe('ACPX reply: concurrent-acpx');
      expect(concurrentHerdr.status).toBe('completed');
      expect(concurrentHerdr.finalText).toContain('Herdr reply for: concurrent-herdr');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('marks herder_blocked permission as rejected when Esc / Escape / Ctrl+C / C-c is sent via sendHerderKeys', async () => {
    mockHerdr = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        setTimeout(() => {
          helpers.setStatus(pane.pane.pane_id, 'blocked', { stateLabels: { blocked: 'Approve dangerous op?' } });
        }, 15);
      },
      onSendKeys: (pane, keys, helpers) => {
        if (keys.some(k => k.toLowerCase() === 'esc' || k.toLowerCase() === 'escape' || k.toLowerCase() === 'ctrl+c' || k.toLowerCase() === 'c-c')) {
          helpers.appendOutput(pane.pane.pane_id, 'Cancelled by user');
          helpers.setStatus(pane.pane.pane_id, 'done');
        }
      }
    });
    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');
    await repos.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify({
      defaultEngine: 'herder',
      herder: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false }
    }));

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    try {
      await runtime.initialize([makeAgent('kimi')]);
      const session = await runtime.start({ agentId: 'kimi', engine: 'herder' });
      const permissionStatuses: string[] = [];
      runtime.subscribe(session.id, evt => {
        if (evt.type === 'permission_request' && evt.data?.source === 'herder_blocked') {
          permissionStatuses.push(String(evt.data.status));
          if (evt.data.status === 'pending') {
            void runtime.sendHerderKeys(session.id, ['Escape']);
          }
        }
      });

      const task = await runtime.send(session.id, 'trigger blocked');
      expect(task.status).toBe('completed');
      expect(permissionStatuses).toEqual(['pending', 'rejected']);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('keeps herder_blocked pending on navigation keys (down/up) and resolves it when unblocked externally via Live Terminal (BUG-21, BUG-22)', async () => {
    let blockedPaneId = '';
    let mockHelpers: { setStatus(id: string, status: 'idle' | 'working' | 'done' | 'blocked', opts?: { stateLabels?: Record<string, string> }): void; appendOutput(id: string, text: string): void } | undefined;
    mockHerdr = new MockHerdrServer({
      onPrompt: (pane, _text, helpers) => {
        blockedPaneId = pane.pane.pane_id;
        mockHelpers = helpers;
        helpers.appendOutput(pane.pane.pane_id, '❯ No, exit\n  Yes, I trust this folder\n');
        setTimeout(() => {
          helpers.setStatus(pane.pane.pane_id, 'blocked', { stateLabels: { blocked: 'Trust folder check' } });
        }, 15);
      },
      onSendKeys: (pane, keys, helpers) => {
        if (keys.includes('down')) {
          helpers.appendOutput(pane.pane.pane_id, '  No, exit\n❯ Yes, I trust this folder\n');
        }
      }
    });
    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');
    await repos.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify({
      defaultEngine: 'herder',
      herder: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false }
    }));

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    try {
      await runtime.initialize([makeAgent('kimi')]);
      const session = await runtime.start({ agentId: 'kimi', engine: 'herder' });
      const seenStatuses: string[] = [];
      let sentDown = false;
      runtime.subscribe(session.id, evt => {
        if (evt.type === 'permission_request' && evt.data?.source === 'herder_blocked') {
          seenStatuses.push(String(evt.data.status));
          if (evt.data.status === 'pending' && !sentDown) {
            sentDown = true;
            void (async () => {
              // 1. Navigation key ('down') must NOT prematurely resolve the blocked card
              await runtime.sendHerderKeys(session.id, ['down']);
              const duringNav = await runtime.getSessionWithTitle(session.id);
              expect(duringNav?.state).toBe('waiting_for_permission');
              // 2. External unblock directly in Live Terminal transitions pane -> working -> done
              mockHelpers?.appendOutput(blockedPaneId, 'Unblocked in Live Terminal!');
              mockHelpers?.setStatus(blockedPaneId, 'working');
              setTimeout(() => mockHelpers?.setStatus(blockedPaneId, 'done'), 20);
            })();
          }
        }
      });

      const task = await runtime.send(session.id, 'trigger trust modal');
      expect(task.status).toBe('completed');
      expect(seenStatuses[0]).toBe('pending');
      expect(seenStatuses.at(-1)).toBe('approved');
      expect(mockHerdr.getPane(blockedPaneId)?.receivedKeys).toContainEqual(['down']);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('re-anchors startup herder_blocked strictly after Turn 1 user_message and resolves semantic decline without race overwrite', async () => {
    let selectedIdx = 1; // Claude BUG-22: defaults on `2. No, exit`
    mockHerdr = new MockHerdrServer({
      startBlocked: true,
      onSendKeys: (pane, keys, helpers) => {
        if (keys.includes('up')) selectedIdx = 0;
        if (keys.includes('enter') || keys.includes('esc')) {
          if (pane.agent) {
            pane.agent.launch_pending = false;
            pane.agent.interactive_ready = true;
          }
          helpers.setStatus(pane.pane.pane_id, 'idle');
        }
      },
      onPrompt: (pane, text, helpers) => {
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, `Replied cleanly (${selectedIdx}): ${text}`);
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 20);
      }
    });
    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');
    await repos.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify({
      defaultEngine: 'herder',
      herder: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false }
    }));

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    try {
      await runtime.initialize([makeAgent('antigravity')]);
      const session = await runtime.start({ agentId: 'antigravity', engine: 'herder' });
      expect(session.state).toBe('waiting_for_permission');

      // Seed the pane screen with Claude-style trust prompt
      const pane = mockHerdr.getPane(session.engineMeta!.paneId!)!;
      pane.buffer = 'Do you trust the files in this folder?\n/tmp/order-test\n  1. Yes, proceed\n❯ 2. No, exit\n';

      let boundPermId = '';
      const liveEvents: Array<{ type: string; data: any }> = [];
      runtime.subscribe(session.id, evt => {
        liveEvents.push({ type: evt.type, data: evt.data });
        if (evt.type === 'permission_request' && evt.data?.source === 'herder_blocked' && evt.data?.taskId && evt.data?.status === 'pending' && !boundPermId) {
          boundPermId = String(evt.data.id);
          // Test semantic decline (approved=false) — must remain `rejected` with `resolvedVia: 'semantic'` without race overwrite!
          void runtime.resolvePermission(session.id, boundPermId, false);
        }
      });

      const task = await runtime.send(session.id, 'check workspace order');
      expect(task.status).toBe('completed');

      const userLiveIdx = liveEvents.findIndex(e => e.type === 'text' && e.data?.role === 'user');
      const boundPermLiveIdx = liveEvents.findIndex(e => e.type === 'permission_request' && e.data?.taskId === task.id && e.data?.status === 'pending');
      const resolvedPermLive = [...liveEvents].reverse().find(e => e.type === 'permission_request' && e.data?.id === boundPermId);
      expect(userLiveIdx).toBeGreaterThanOrEqual(0);
      expect(boundPermLiveIdx).toBeGreaterThan(userLiveIdx);
      expect(resolvedPermLive?.data.status).toBe('rejected');
      expect(resolvedPermLive?.data.resolvedVia).toBe('semantic');

      // Verify persisted DB event order as well
      const storedEvents = await runtime.getEvents(session.id);
      const storedUserIdx = storedEvents.findIndex(e => e.type === 'text' && (e.data as any)?.role === 'user');
      const storedBoundPermIdx = storedEvents.findIndex(e => e.type === 'permission_request' && (e.data as any)?.taskId === task.id);
      expect(storedUserIdx).toBeGreaterThanOrEqual(0);
      expect(storedBoundPermIdx).toBeGreaterThan(storedUserIdx);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('records a startup prompt rejection that exits the CLI as interrupted, not an agent error', async () => {
    mockHerdr = new MockHerdrServer({
      startBlocked: true,
      onSendKeys: (pane, keys) => {
        if (keys.some(key => key === 'enter' || key === 'esc')) pane.agent = undefined;
      }
    });
    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');
    await repos.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify({
      defaultEngine: 'herder',
      herder: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false }
    }));

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    try {
      await runtime.initialize([makeAgent('antigravity')]);
      const session = await runtime.start({ agentId: 'antigravity', engine: 'herder' });
      expect(session.state).toBe('waiting_for_permission');

      const pane = mockHerdr.getPane(session.engineMeta!.paneId!)!;
      pane.buffer = 'Do you trust the files in this folder?\n/tmp/reject-exit\n❯ No, exit\n  Yes, I trust this folder\n';

      let bound = false;
      const liveEvents: Array<{ type: string; data: any }> = [];
      runtime.subscribe(session.id, evt => {
        liveEvents.push({ type: evt.type, data: evt.data });
        if (!bound && evt.type === 'permission_request' && evt.data?.source === 'herder_blocked' && evt.data?.status === 'pending' && evt.data?.taskId) {
          bound = true;
          void runtime.resolvePermission(session.id, String(evt.data.id), false);
        }
      });

      const task = await runtime.send(session.id, 'check cancellation');
      expect(task.status).toBe('interrupted');
      expect(liveEvents.some(e => e.type === 'error')).toBe(false);
      expect(liveEvents.some(e => e.type === 'permission_request' && e.data?.status === 'rejected')).toBe(true);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('settles pending herder_blocked permissions as rejected/interrupted (never approved/terminal) when user interrupts a blocked turn', async () => {
    mockHerdr = new MockHerdrServer({
      startBlocked: true,
      onSendKeys: (pane, keys, helpers) => {
        if (keys.includes('esc')) {
          helpers.setStatus(pane.pane.pane_id, 'idle');
        }
      }
    });
    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');
    await repos.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify({
      defaultEngine: 'herder',
      herder: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false }
    }));

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    try {
      await runtime.initialize([makeAgent('claude')]);
      const session = await runtime.start({ agentId: 'claude', engine: 'herder' });
      expect(session.state).toBe('waiting_for_permission');

      const permUpdates: Array<{ status?: string; resolvedVia?: string }> = [];
      runtime.subscribe(session.id, evt => {
        if (evt.type === 'permission_request' && evt.data?.source === 'herder_blocked') {
          permUpdates.push({ status: evt.data.status, resolvedVia: evt.data.resolvedVia });
        }
      });

      const sendPromise = runtime.send(session.id, 'hello while blocked');
      await new Promise(resolve => setTimeout(resolve, 120));
      await runtime.interrupt(session.id);
      const task = await sendPromise;

      expect(task.status).toBe('interrupted');
      const settled = permUpdates.filter(item => item.status && item.status !== 'pending');
      expect(settled.length).toBeGreaterThanOrEqual(1);
      expect(settled.every(item => item.status === 'rejected' && item.resolvedVia === 'interrupted')).toBe(true);
      expect(settled.some(item => item.status === 'approved' || item.resolvedVia === 'terminal')).toBe(false);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('emits restrained non-destructive tool_failure_loop status alerts on repeated tool_not_found errors and resets after success', async () => {
    const tracker = new ConsecutiveToolFailureTracker();
    const alerts: Array<{ failureKind: string; consecutiveCount: number }> = [];
    for (let i = 1; i <= 26; i += 1) {
      const alert = tracker.recordToolResult({
        status: 'failed',
        name: 'tool call',
        output: 'Tool client_read not found. Did you mean read?'
      });
      if (alert) alerts.push({ failureKind: alert.failureKind, consecutiveCount: alert.consecutiveCount });
    }
    expect(alerts).toEqual([
      { failureKind: 'tool_not_found', consecutiveCount: 8 },
      { failureKind: 'tool_not_found', consecutiveCount: 25 }
    ]);

    // A single successful tool call resets the streak cleanly
    expect(tracker.recordToolResult({ status: 'completed', name: 'read', output: 'ok' })).toBeUndefined();
    expect(tracker.recordToolResult({ status: 'failed', name: 'read', output: 'Tool client_read not found' })).toBeUndefined();

    // End-to-end runtime check: 8 consecutive tool-not-found failures emit one status alert without aborting the turn
    const repos = createRepositories(':memory:');
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => ({
        async start() {},
        async send() {
          for (let i = 1; i <= 9; i += 1) {
            const callId = `call_loop_${i}`;
            onEvent({ type: 'tool_call', data: { id: callId, name: 'client_read', status: 'running' } });
            onEvent({
              type: 'tool_result',
              data: { id: callId, name: 'tool call', output: 'Tool client_read not found. Did you mean read?', status: 'failed' }
            });
          }
          onEvent({ type: 'text', data: { text: 'Unable to invoke tools due to mismatch.' } });
          onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
        },
        async interrupt() {},
        async stop() {}
      })
    });
    try {
      await runtime.initialize([makeAgent('omp', { protocol: 'acp' })]);
      const session = await runtime.start({ agentId: 'omp', engine: 'acpx' });
      const loopStatuses: any[] = [];
      runtime.subscribe(session.id, evt => {
        if (evt.type === 'status' && evt.data?.state === 'tool_failure_loop') {
          loopStatuses.push(evt.data);
        }
      });
      const task = await runtime.send(session.id, 'update yourself');
      expect(task.status).toBe('completed');
      expect(loopStatuses).toEqual([
        {
          state: 'tool_failure_loop',
          failureKind: 'tool_not_found',
          consecutiveCount: 8,
          sampleError: 'Tool client_read not found. Did you mean read?'
        }
      ]);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });
});
