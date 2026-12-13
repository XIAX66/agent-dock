import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime, type AgentDriver, type NormalizedDriverEvent } from './index.js';

const baseAgent: AgentConfig = {
  id: 'codex',
  name: 'Codex',
  command: 'codex',
  args: [],
  protocol: 'acp',
  cwd: process.cwd(),
  model: 'gpt-5',
  env: {},
  permissionMode: 'full-trust',
  timeout: 600,
  capabilities: { pause: false, resume: true },
  builtin: false
};

describe('AgentDockRuntime mid-turn config deferral and diagnostics (#26)', () => {
  it('defers setModel / setReasoningEffort / setFastMode while a turn is active and applies them before the next turn', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let emitEvent!: (event: NormalizedDriverEvent) => void;
    let releaseTurn!: () => void;
    const setModelCalls: string[] = [];
    const setReasoningCalls: string[] = [];
    const setFastModeCalls: boolean[] = [];
    let sendCount = 0;

    const configOptions = [
      { id: 'model', category: 'model', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5' }, { value: 'gpt-5.4', name: 'GPT-5.4' }] },
      { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }
    ];

    const driver: AgentDriver = {
      protocol: 'acp',
      start: async () => undefined,
      send: async () => {
        sendCount += 1;
        if (sendCount === 1) {
          await new Promise<void>(resolve => { releaseTurn = resolve; });
        }
        emitEvent({ type: 'text', data: { text: `reply-${sendCount}`, role: 'assistant' } });
        emitEvent({ type: 'completed', data: { reason: 'end_turn' } });
      },
      interrupt: async () => undefined,
      stop: async () => undefined,
      resolvePermission: async () => false,
      getConfigOptions: () => configOptions,
      setModel: vi.fn(async (m: string) => { setModelCalls.push(m); }),
      setReasoningEffort: vi.fn(async (r: string) => { setReasoningCalls.push(r); }),
      setFastMode: vi.fn(async (enabled: boolean) => { setFastModeCalls.push(enabled); })
    };

    const runtime = new AgentDockRuntime(repos, {
      workspaceRoot: process.cwd(),
      builtinAgents: [],
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _session, onEvent) => {
        emitEvent = onEvent;
        return driver;
      }
    });

    try {
      const session = await runtime.start({ agentId: 'codex', cwd: process.cwd() });
      expect(runtime.getDiagnostics()).toEqual({ activeDrivers: 1, activeTurns: 0 });

      // Active session configOptions reuse helper works for local sessions
      expect(await runtime.getActiveSessionConfigOptions('codex', 'gpt-5')).toEqual(configOptions);
      expect(await runtime.getActiveSessionConfigOptions('other-agent')).toBeUndefined();

      // Start turn 1 and leave it running
      const turn1Task = await runtime.dispatch(session.id, 'first turn', 'queue');
      expect(turn1Task.id).toBeTruthy();
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(runtime.getDiagnostics()).toEqual({ activeDrivers: 1, activeTurns: 1 });

      // Mid-turn config changes MUST return immediately without calling live driver methods while turn is active
      const started = Date.now();
      const afterModel = await runtime.setModel(session.id, 'gpt-5.4');
      const afterReasoning = await runtime.setReasoningEffort(session.id, 'high');
      const afterFast = await runtime.setFastMode(session.id, true);
      expect(Date.now() - started).toBeLessThan(200);

      expect(afterModel.model).toBe('gpt-5.4');
      expect(afterReasoning.reasoningEffort).toBe('high');
      expect(afterFast.fastMode).toBe(true);
      expect(setModelCalls).toEqual([]);
      expect(setReasoningCalls).toEqual([]);
      expect(setFastModeCalls).toEqual([]);

      // Complete turn 1
      releaseTurn();
      await runtime.waitForTurn(session.id);
      expect(runtime.getDiagnostics()).toEqual({ activeDrivers: 1, activeTurns: 0 });

      // Dispatch turn 2 -> deferred config MUST be flushed before turn 2 sends!
      await runtime.dispatch(session.id, 'second turn', 'queue');
      await runtime.waitForTurn(session.id);
      expect(setModelCalls).toEqual(['gpt-5.4']);
      expect(setReasoningCalls).toEqual(['high']);
      expect(setFastModeCalls).toEqual([true]);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });
});
