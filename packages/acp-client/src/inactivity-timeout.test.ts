import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import {
  AgentIdleTimeoutError,
  AcpxAdapter,
  TURN_TIMEOUT_ENV_KEYS,
  TurnInactivityTracker,
  formatAgentIdleTimeoutMessage,
  resolveTurnTimeouts
} from './index.js';

function createTestAgent(overrides: Partial<AgentConfig & { reasoningEffort?: string }> = {}): AgentConfig & { reasoningEffort?: string } {
  return {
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
    builtin: false,
    ...overrides
  };
}

function createControlledAdapter(agentOverrides: Partial<AgentConfig & { reasoningEffort?: string }> = {}) {
  const events: unknown[] = [];
  const adapter = new AcpxAdapter(createTestAgent(agentOverrides), {
    sessionKey: `test-session-${Math.random().toString(36).slice(2)}`,
    onEvent: event => events.push(event)
  });

  let pushEvent: ((value: unknown) => void) | undefined;
  let endStream: (() => void) | undefined;
  const queue: unknown[] = [];
  let done = false;
  const cancelCalls: Array<{ reason?: string }> = [];

  const eventStream = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift(), done: false });
          }
          if (done) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise<IteratorResult<unknown>>(resolve => {
            pushEvent = value => {
              pushEvent = undefined;
              endStream = undefined;
              resolve({ value, done: false });
            };
            endStream = () => {
              pushEvent = undefined;
              endStream = undefined;
              resolve({ value: undefined, done: true });
            };
          });
        }
      };
    }
  };

  let resolveResult!: (value: { status: string; stopReason?: string }) => void;
  const resultPromise = new Promise<{ status: string; stopReason?: string }>(resolve => {
    resolveResult = resolve;
  });

  const fakeRuntime = {
    startTurn: () => ({
      events: eventStream,
      result: resultPromise,
      cancel: async (opts: { reason?: string }) => {
        cancelCalls.push(opts);
        done = true;
        endStream?.();
        resolveResult({ status: 'cancelled' });
      }
    }),
    getStatus: async () => ({ details: {} }),
    setMode: async () => undefined
  };

  const internal = adapter as unknown as {
    runtime: unknown;
    handle: unknown;
    sessionStore: { load: () => Promise<undefined> };
    applyPermissionMode: () => Promise<void>;
    reportAgentTitle: () => Promise<void>;
    reportTurnUsage: () => Promise<void>;
  };
  internal.runtime = fakeRuntime;
  internal.handle = { sessionKey: 'k', backend: 'acpx', runtimeSessionName: 'r' };
  internal.sessionStore = { load: async () => undefined };
  internal.applyPermissionMode = async () => undefined;
  internal.reportAgentTitle = async () => undefined;
  internal.reportTurnUsage = async () => undefined;

  return {
    adapter,
    events,
    cancelCalls,
    emit(event: unknown) {
      if (pushEvent) pushEvent(event);
      else queue.push(event);
    },
    finish(stopReason = 'end_turn') {
      done = true;
      endStream?.();
      resolveResult({ status: 'completed', stopReason });
    }
  };
}

describe('resolveTurnTimeouts', () => {
  it('relaxes default 600s model wait timeout based on reasoningEffort and reports timeout sources', () => {
    expect(resolveTurnTimeouts(600, { env: {} })).toMatchObject({
      idle: 600_000,
      modelWaitMs: 600_000,
      toolCall: 1_800_000,
      toolExecutionMs: 1_800_000,
      modelSource: 'default',
      toolSource: 'default'
    });
    expect(resolveTurnTimeouts(600, { reasoningEffort: 'medium', env: {} })).toMatchObject({
      modelWaitMs: 600_000,
      modelSource: 'default'
    });
    expect(resolveTurnTimeouts(600, { reasoningEffort: 'high', env: {} })).toMatchObject({
      modelWaitMs: 750_000,
      modelSource: 'reasoning_effort'
    });
    expect(resolveTurnTimeouts(600, { reasoningEffort: 'xhigh', env: {} })).toMatchObject({
      modelWaitMs: 900_000,
      modelSource: 'reasoning_effort'
    });
    expect(resolveTurnTimeouts(600, { reasoningEffort: 'MAX', env: {} }).modelWaitMs).toBe(900_000);
    expect(resolveTurnTimeouts(600, { reasoningEffort: 'ultra', env: {} }).modelWaitMs).toBe(900_000);
  });

  it('preserves explicit unified timeout without scaling by reasoningEffort', () => {
    const custom = resolveTurnTimeouts(120, { reasoningEffort: 'xhigh', env: {} });
    expect(custom.modelWaitMs).toBe(120_000);
    expect(custom.modelSource).toBe('agent');
    expect(custom.toolExecutionMs).toBe(1_800_000);
    expect(custom.toolSource).toBe('default');

    const large = resolveTurnTimeouts(2_700, { reasoningEffort: 'high', env: {} });
    expect(large.modelWaitMs).toBe(2_700_000);
    expect(large.toolExecutionMs).toBe(2_700_000);
  });

  it('supports explicit model/tool timeout overrides and environment variables with agent > env > reasoningEffort precedence', () => {
    const explicit = resolveTurnTimeouts(600, {
      reasoningEffort: 'xhigh',
      modelTimeoutSeconds: 45,
      toolTimeoutSeconds: 120,
      env: {
        [TURN_TIMEOUT_ENV_KEYS.modelTimeoutSeconds]: '999',
        [TURN_TIMEOUT_ENV_KEYS.toolTimeoutSeconds]: '1999'
      }
    });
    expect(explicit.modelWaitMs).toBe(45_000);
    expect(explicit.toolExecutionMs).toBe(120_000);
    expect(explicit.modelSource).toBe('agent');
    expect(explicit.toolSource).toBe('agent');

    const fromEnvMs = resolveTurnTimeouts(600, {
      reasoningEffort: 'xhigh',
      env: {
        [TURN_TIMEOUT_ENV_KEYS.modelIdleMs]: '30000',
        [TURN_TIMEOUT_ENV_KEYS.toolIdleMs]: '90000'
      }
    });
    expect(fromEnvMs.modelWaitMs).toBe(30_000);
    expect(fromEnvMs.toolExecutionMs).toBe(90_000);
    expect(fromEnvMs.modelSource).toBe('env');
    expect(fromEnvMs.toolSource).toBe('env');

    const fromEnvSec = resolveTurnTimeouts(600, {
      env: {
        [TURN_TIMEOUT_ENV_KEYS.modelTimeoutSeconds]: '50',
        [TURN_TIMEOUT_ENV_KEYS.toolTimeoutSeconds]: '240'
      }
    });
    expect(fromEnvSec.modelWaitMs).toBe(50_000);
    expect(fromEnvSec.toolExecutionMs).toBe(240_000);
    expect(fromEnvSec.modelSource).toBe('env');
    expect(fromEnvSec.toolSource).toBe('env');
  });
});

describe('TurnInactivityTracker', () => {
  it('tracks active tools by toolCallId and transitions accurately across phases', () => {
    const tracker = new TurnInactivityTracker();
    expect(tracker.phase).toBe('awaiting_first_model_response');

    tracker.onEvent({ type: 'thinking', data: { text: 'hmm' } });
    expect(tracker.phase).toBe('model_streaming');

    tracker.onEvent({ type: 'tool_call', data: { id: 't1', name: 'Bash', status: 'pending' } });
    tracker.onEvent({ type: 'tool_call', data: { id: 't2', name: 'Read', status: 'running' } });
    expect(tracker.phase).toBe('tool_running');
    expect(tracker.activeToolCount).toBe(2);

    // Completing t1 keeps tool_running because t2 is still active.
    tracker.onEvent({ type: 'tool_result', data: { id: 't1', name: 'Bash', status: 'completed' } });
    expect(tracker.phase).toBe('tool_running');
    expect(tracker.activeToolCount).toBe(1);
    expect(tracker.activeToolNames).toEqual(['Read']);

    // Late tool_call_update without status for already-completed t1 must not reopen it.
    tracker.onEvent({ type: 'tool_call', data: { id: 't1', name: 'Bash' } });
    expect(tracker.activeToolCount).toBe(1);

    // Completing t2 (e.g. cancelled/failed) moves to awaiting_model_after_tool.
    tracker.onEvent({ type: 'tool_result', data: { id: 't2', name: 'Read', status: 'failed' } });
    expect(tracker.phase).toBe('awaiting_model_after_tool');
    expect(tracker.activeToolCount).toBe(0);
    expect(tracker.currentToolName).toBe('Read');

    // Status updates (usage/compaction) must not overwrite awaiting_model_after_tool.
    tracker.onEvent({ type: 'status', data: { state: 'usage' } });
    expect(tracker.phase).toBe('awaiting_model_after_tool');
  });

  it('formats distinct timeout messages for each phase', () => {
    expect(formatAgentIdleTimeoutMessage(600_000, 'awaiting_first_model_response')).toBe(
      '等待模型首次响应连续 600 秒无任何活动，已取消本轮任务'
    );
    expect(formatAgentIdleTimeoutMessage(1_800_000, 'tool_running', 'Bash', ['Bash'])).toBe(
      '工具执行中（Bash）连续 1800 秒无任何活动，已取消本轮任务'
    );
    expect(formatAgentIdleTimeoutMessage(1_800_000, 'tool_running', undefined, ['A', 'B', 'C', 'D'])).toBe(
      '工具执行中（A、B、C 等 4 个工具）连续 1800 秒无任何活动，已取消本轮任务'
    );
    expect(formatAgentIdleTimeoutMessage(600_000, 'awaiting_model_after_tool', 'Bash')).toBe(
      '工具已完成（Bash），等待模型响应连续 600 秒无任何活动，已取消本轮任务'
    );
    expect(formatAgentIdleTimeoutMessage(600_000, 'model_streaming')).toBe(
      '模型输出中断，连续 600 秒无任何活动，已取消本轮任务'
    );
    expect(formatAgentIdleTimeoutMessage(750_000, 'awaiting_first_model_response', undefined, [], 'reasoning_effort')).toBe(
      '等待模型首次响应连续 750 秒无任何活动，已取消本轮任务（当前已按思考深度自动放宽，可在「设置 → AI 助手 → 响应与工具超时」中调大）'
    );
    expect(formatAgentIdleTimeoutMessage(1_200_000, 'awaiting_model_after_tool', 'Bash', [], 'agent')).toBe(
      '工具已完成（Bash），等待模型响应连续 1200 秒无任何活动，已取消本轮任务（当前为自定义超时，可在「设置 → AI 助手 → 响应与工具超时」中调大）'
    );
    expect(formatAgentIdleTimeoutMessage(3_600_000, 'tool_running', 'Bash', ['Bash'], 'env')).toBe(
      '工具执行中（Bash）连续 3600 秒无任何活动，已取消本轮任务（当前由环境变量覆写，可在「设置 → AI 助手 → 响应与工具超时」中单独调整）'
    );
  });
});

describe('AcpxAdapter phased inactivity timeouts with fake timers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cancels with first-response message at 600s when no event arrives', async () => {
    vi.useFakeTimers();
    const { adapter, cancelCalls } = createControlledAdapter();

    const sending = adapter.send('hello');
    const rejection = expect(sending).rejects.toThrow('等待模型首次响应连续 600 秒无任何活动，已取消本轮任务');

    await vi.advanceTimersByTimeAsync(599_999);
    expect(cancelCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(cancelCalls).toEqual([{
      reason: '等待模型首次响应连续 600 秒无任何活动，已取消本轮任务（当前为默认超时，可在「设置 → AI 助手 → 响应与工具超时」中调大）'
    }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('relaxes model timeout to 750s for high and 900s for xhigh reasoningEffort', async () => {
    vi.useFakeTimers();
    const high = createControlledAdapter({ reasoningEffort: 'high' });
    const highSend = high.adapter.send('think hard');
    const highRejection = expect(highSend).rejects.toThrow('等待模型首次响应连续 750 秒无任何活动，已取消本轮任务');

    await vi.advanceTimersByTimeAsync(600_000);
    expect(high.cancelCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150_000);
    await highRejection;

    const xhigh = createControlledAdapter({ reasoningEffort: 'xhigh' });
    const xhighSend = xhigh.adapter.send('think harder');
    const xhighRejection = expect(xhighSend).rejects.toThrow('等待模型首次响应连续 900 秒无任何活动，已取消本轮任务');

    await vi.advanceTimersByTimeAsync(750_000);
    expect(xhigh.cancelCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150_000);
    await xhighRejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows tool execution beyond 600s and switches back to model timeout after tool completes', async () => {
    vi.useFakeTimers();
    const { adapter, cancelCalls, emit } = createControlledAdapter();

    const sending = adapter.send('run long build');
    const rejection = expect(sending).rejects.toThrow('工具已完成（Bash），等待模型响应连续 600 秒无任何活动，已取消本轮任务');

    // Allow microtasks to enter the first wait.
    await vi.advanceTimersByTimeAsync(100);
    emit({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Bash', status: 'in_progress' });

    // 900s > 600s model wait, but < 1800s tool execution timeout: must NOT be killed!
    await vi.advanceTimersByTimeAsync(900_000);
    expect(cancelCalls).toHaveLength(0);

    // Tool finishes -> switches back to awaiting_model_after_tool (600s).
    emit({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', title: 'Bash', status: 'completed' });
    await vi.advanceTimersByTimeAsync(599_999);
    expect(cancelCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports tool_running timeout with tool name at 1800s when tool hangs', async () => {
    vi.useFakeTimers();
    const { adapter, emit } = createControlledAdapter();

    const sending = adapter.send('hang tool');
    const rejection = expect(sending).rejects.toThrow('工具执行中（pnpm build）连续 1800 秒无任何活动，已取消本轮任务');

    await vi.advanceTimersByTimeAsync(100);
    emit({ sessionUpdate: 'tool_call', toolCallId: 'call-build', title: 'pnpm build', status: 'running' });

    await vi.advanceTimersByTimeAsync(1_799_999);
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports model_streaming interruption when output stalls mid-stream', async () => {
    vi.useFakeTimers();
    const { adapter, emit } = createControlledAdapter();

    const sending = adapter.send('stream and stall');
    const rejection = expect(sending).rejects.toThrow('模型输出中断，连续 600 秒无任何活动，已取消本轮任务');

    await vi.advanceTimersByTimeAsync(100);
    emit({ sessionUpdate: 'agent_message_chunk', content: { text: 'Partial answer...' } });

    await vi.advanceTimersByTimeAsync(600_000);
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honors explicit modelTimeout/toolTimeout and cleans up timers on normal completion', async () => {
    vi.useFakeTimers();
    const { adapter, emit, finish } = createControlledAdapter({
      reasoningEffort: 'xhigh',
      modelTimeout: 20,
      toolTimeout: 50
    });

    const sending = adapter.send('custom timeouts');
    await vi.advanceTimersByTimeAsync(100);
    emit({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'CustomTool', status: 'running' });
    await vi.advanceTimersByTimeAsync(40_000);
    emit({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', title: 'CustomTool', status: 'completed' });
    await vi.advanceTimersByTimeAsync(10_000);
    emit({ sessionUpdate: 'agent_message_chunk', content: { text: 'Done!' } });
    finish();

    await expect(sending).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('attaches phase and source metadata to AgentIdleTimeoutError and supports live updateTimeouts', async () => {
    vi.useFakeTimers();
    const err = new AgentIdleTimeoutError(750_000, {
      phase: 'awaiting_model_after_tool',
      toolName: 'Read',
      source: 'reasoning_effort'
    });
    expect(err.phase).toBe('awaiting_model_after_tool');
    expect(err.toolName).toBe('Read');
    expect(err.source).toBe('reasoning_effort');
    expect(err.message).toBe('工具已完成（Read），等待模型响应连续 750 秒无任何活动，已取消本轮任务（当前已按思考深度自动放宽，可在「设置 → AI 助手 → 响应与工具超时」中调大）');

    const { adapter } = createControlledAdapter();
    adapter.updateTimeouts({ timeout: 600, modelTimeout: 45, toolTimeout: 90 });
    expect(adapter.agent.modelTimeout).toBe(45);
    expect(adapter.agent.toolTimeout).toBe(90);

    const sending = adapter.send('live updated timeout');
    const rejection = expect(sending).rejects.toThrow('等待模型首次响应连续 45 秒无任何活动，已取消本轮任务（当前为自定义超时，可在「设置 → AI 助手 → 响应与工具超时」中调大）');
    await vi.advanceTimersByTimeAsync(45_000);
    await rejection;

    adapter.updateTimeouts({ timeout: 600 });
    expect(adapter.agent.modelTimeout).toBeUndefined();
    expect(adapter.agent.toolTimeout).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
