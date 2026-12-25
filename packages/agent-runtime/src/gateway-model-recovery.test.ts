import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  DEFAULT_HERDR_ENGINE_SETTINGS,
  EXECUTION_ENGINE_CONFIG_KEY,
  type AgentConfig
} from '@agent-dock/agent-dock-shared';
import { MockHerdrServer } from '../../herder-client/src/mock-server.js';
import {
  AgentDockRuntime,
  buildSessionContextBridge,
  isRecoverableTurnSessionError,
  prependContextBridge,
  type AgentDriver,
  type RuntimeDriverEvent
} from './index.js';

const baseAgent: AgentConfig = {
  id: 'claude',
  name: 'Claude',
  command: 'claude',
  args: [],
  protocol: 'acp',
  cwd: process.cwd(),
  model: 'claude-opus',
  env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' },
  permissionMode: 'full-trust',
  timeout: 60,
  capabilities: { pause: false, resume: true },
  builtin: false
};

describe('session-context-bridge & error classification', () => {
  it('builds a bounded context bridge from completed history excluding the active task', () => {
    const tasks = [
      { id: 't1', sessionId: 's1', prompt: '请记住项目代号：ORION-7', finalText: '已记住，项目代号为 ORION-7。', status: 'completed', createdAt: '2026-01-01T00:00:01Z', updatedAt: '2026-01-01T00:00:02Z' },
      { id: 't2', sessionId: 's1', prompt: '失败轮次', finalText: null, status: 'failed', createdAt: '2026-01-01T00:00:03Z', updatedAt: '2026-01-01T00:00:04Z' },
      { id: 't3', sessionId: 's1', prompt: '当前正在重试的提问', finalText: null, status: 'running', createdAt: '2026-01-01T00:00:05Z', updatedAt: '2026-01-01T00:00:06Z' }
    ];
    const bridge = buildSessionContextBridge(tasks, { excludeTaskId: 't3' });
    expect(bridge).toContain('ORION-7');
    expect(bridge).not.toContain('失败轮次');
    expect(bridge).not.toContain('当前正在重试的提问');
    const combined = prependContextBridge('下一步做什么？', bridge);
    expect(combined).toContain('[当前用户消息]\n下一步做什么？');
    expect(buildSessionContextBridge([], {})).toBeUndefined();
  });

  it('distinguishes cross-gateway/thinking-signature incompatibility from quota/auth/network errors', () => {
    // 无条件可重建（Claude thinking signature / Codex encrypted_content / provider mismatch / session ended）
    expect(isRecoverableTurnSessionError('400 invalid_request_error: Invalid signature in thinking block', { recentlySwitched: false })).toBe(true);
    expect(isRecoverableTurnSessionError('thinking or redacted_thinking blocks in the latest assistant message cannot be modified', { recentlySwitched: false })).toBe(true);
    expect(isRecoverableTurnSessionError('invalid encrypted_content in reasoning item', { recentlySwitched: false })).toBe(true);
    expect(isRecoverableTurnSessionError('Cannot replay saved model "llmbox/old": the ACP agent did not advertise that model', { recentlySwitched: false })).toBe(true);
    expect(isRecoverableTurnSessionError('Session has ended', { recentlySwitched: false })).toBe(true);

    // 刚切模型/网关后的首次 400 / invalid params 可重建，但未切换时不应误伤普通退出
    expect(isRecoverableTurnSessionError('400 Bad Request: does not support thinking', { recentlySwitched: true })).toBe(true);
    expect(isRecoverableTurnSessionError('Agent exited with code 1', { recentlySwitched: true })).toBe(true);
    expect(isRecoverableTurnSessionError('Agent exited with code 17', { recentlySwitched: false })).toBe(false);

    // 额度耗尽 / 429 / 401 / 网络错误 / 超时 / 取消 绝不可误重建
    expect(isRecoverableTurnSessionError('429 Too Many Requests: rate limit exceeded', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('insufficient_quota: credit balance is too low', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('401 Unauthorized: invalid_api_key', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('fetch failed: ECONNREFUSED', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('Agent 连续 60 秒无任何活动，已取消本轮任务', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('等待模型首次响应连续 600 秒无任何活动，已取消本轮任务', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('工具执行中（Bash）连续 1800 秒无任何活动，已取消本轮任务', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('工具已完成（Bash），等待模型响应连续 600 秒无任何活动，已取消本轮任务', { recentlySwitched: true })).toBe(false);
    expect(isRecoverableTurnSessionError('模型输出中断，连续 600 秒无任何活动，已取消本轮任务', { recentlySwitched: true })).toBe(false);
  });
});

describe('AgentDockRuntime never-brick model/gateway recovery', () => {
  let mockHerdr: MockHerdrServer | undefined;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (mockHerdr) {
      await mockHerdr.close();
      mockHerdr = undefined;
    }
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  it('injects one-time SQLite context bridge on the next turn after setModel rebuilds the native session', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    const receivedPrompts: string[] = [];
    let emitEvent!: (event: RuntimeDriverEvent) => void;
    let lastOutcome: 'switched' | 'recycled' | 'rebuilt' | undefined;

    const driver: AgentDriver = {
      start: vi.fn(async () => undefined),
      send: vi.fn(async (prompt: string) => {
        receivedPrompts.push(prompt);
        emitEvent({ type: 'text', data: { text: `ok:${receivedPrompts.length}` } });
        emitEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
      }),
      interrupt: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      setModel: vi.fn(async () => { lastOutcome = 'rebuilt'; }),
      consumeLastModelSwitchOutcome: () => {
        const out = lastOutcome;
        lastOutcome = undefined;
        return out;
      }
    };

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        emitEvent = onEvent;
        return driver;
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      await runtime.send(session.id, '记住暗号：BLUE-WHALE');
      expect(receivedPrompts[0]).toBe('记住暗号：BLUE-WHALE');

      const events: any[] = [];
      const unsub = runtime.subscribe(session.id, e => events.push(e));
      const switched = await runtime.setModel(session.id, 'deepseek/deepseek-chat');
      unsub();

      expect(switched.model).toBe('deepseek/deepseek-chat');
      expect(runtime.consumeLastModelSwitchRebuilt(session.id)).toBe(true);
      expect(events.some(e => e.type === 'status' && e.data?.state === 'session_rebuilt')).toBe(true);

      // 下一轮自动携带上下文衔接摘要，且原始气泡只显示用户提问
      await runtime.send(session.id, '暗号是什么？');
      expect(receivedPrompts[1]).toContain('BLUE-WHALE');
      expect(receivedPrompts[1]).toContain('ok:1');
      expect(receivedPrompts[1]).toContain('[当前用户消息]\n暗号是什么？');

      // 第三轮不再重复注入衔接摘要
      await runtime.send(session.id, '继续下一个问题');
      expect(receivedPrompts[2]).toBe('继续下一个问题');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('auto-rebuilds with context bridge and retries once when Claude/Magpie hits thinking-signature mismatch on first turn after model switch', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let driverInstanceCount = 0;
    const stopCalls: Array<{ instance: number; discardSession?: boolean }> = [];
    const sentByInstance: Array<{ instance: number; prompt: string }> = [];

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        const instance = ++driverInstanceCount;
        let currentModel = _agent.model;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async (prompt: string) => {
            sentByInstance.push({ instance, prompt });
            // 切换模型后旧原生会话发往新网关时因 thinking block signature 不兼容报 400
            if (instance === 1 && currentModel === 'glm-5.3') {
              throw new Error('400 invalid_request_error: Invalid signature in thinking block');
            }
            onEvent({ type: 'text', data: { text: `reply-from-${instance}-${currentModel}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async opts => { stopCalls.push({ instance, discardSession: opts?.discardSession }); }),
          setModel: vi.fn(async m => { currentModel = m; }),
          consumeLastModelSwitchOutcome: () => 'switched'
        };
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      const t1 = await runtime.send(session.id, '帮我排查 magpie 网关');
      expect(t1.status).toBe('completed');

      await runtime.setModel(session.id, 'glm-5.3');
      const t2 = await runtime.send(session.id, '继续分析');
      expect(t2.status).toBe('completed');
      expect(t2.finalText).toBe('reply-from-2-glm-5.3');
      // 旧驱动必须被以 discardSession: true 丢弃
      expect(stopCalls).toContainEqual({ instance: 1, discardSession: true });
      // 重建后的第二实例收到了包含第 1 轮历史的上下文衔接提示词
      const retryPrompt = sentByInstance.find(item => item.instance === 2)?.prompt ?? '';
      expect(retryPrompt).toContain('帮我排查 magpie 网关');
      expect(retryPrompt).toContain('[当前用户消息]\n继续分析');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('does NOT auto-rebuild when a turn fails AFTER already executing tool calls or on quota exhaustion', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let driverCount = 0;
    let mode: 'after_tool' | 'quota' = 'after_tool';
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        driverCount += 1;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async () => {
            if (mode === 'after_tool') {
              onEvent({ type: 'tool_call', data: { id: 'tc-1', name: 'edit_file', status: 'running' } });
              onEvent({ type: 'tool_result', data: { id: 'tc-1', name: 'edit_file', status: 'completed', output: 'done' } });
              throw new Error('400 invalid_request_error: Invalid signature in thinking block');
            }
            throw new Error('429 insufficient_quota: credit balance is too low');
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          setModel: vi.fn(async () => undefined)
        };
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      await runtime.setModel(session.id, 'sonnet');
      await expect(runtime.send(session.id, 'run edit')).rejects.toThrow(/Invalid signature/);
      // 已执行过工具调用，绝不重建重跑避免副作用重复
      expect(driverCount).toBe(1);

      mode = 'quota';
      await expect(runtime.send(session.id, 'hit quota')).rejects.toThrow(/insufficient_quota/);
      // 额度不足绝不误重建
      expect(driverCount).toBe(1);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('revives a failed session to idle when user switches to a backup model so next turn succeeds immediately', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let exitCb!: (code: number | null) => void;
    let instance = 0;
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (agent, _protocol, onEvent, onExit) => {
        instance += 1;
        const myId = instance;
        exitCb = onExit;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async () => {
            if (myId === 1) {
              exitCb(1);
              throw new Error('process crashed');
            }
            onEvent({ type: 'text', data: { text: `recovered-with-${agent.model}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          setModel: vi.fn(async () => undefined)
        };
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      await expect(runtime.send(session.id, 'crash')).rejects.toThrow();
      await vi.waitFor(async () => expect((await runtime.getSession(session.id))?.state).toBe('failed'));

      // 切换备用模型自动复活会话（failed -> idle）
      const revived = await runtime.setModel(session.id, 'backup-model');
      expect(revived.state).toBe('idle');
      expect(revived.error).toBeUndefined();
      expect(revived.model).toBe('backup-model');

      // 立刻可以发起新一轮！
      const nextTurn = await runtime.send(session.id, 'continue');
      expect(nextTurn.status).toBe('completed');
      expect(nextTurn.finalText).toBe('recovered-with-backup-model');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('evicts idle ACPX and Herdr drivers when updateAgent changes gateway env so next turn boots with new env', async () => {
    mockHerdr = new MockHerdrServer({
      onPrompt: (pane, text, helpers) => {
        setTimeout(() => {
          helpers.appendOutput(pane.pane.pane_id, `herdr-env=${pane.env.ANTHROPIC_BASE_URL ?? ''} reply=${text}`);
          helpers.setStatus(pane.pane.pane_id, 'done');
        }, 15);
      }
    });
    const socketPath = await mockHerdr.listen();
    const repos = createRepositories(':memory:');
    await repos.config.set(EXECUTION_ENGINE_CONFIG_KEY, JSON.stringify({
      defaultEngine: 'acpx',
      herder: { ...DEFAULT_HERDR_ENGINE_SETTINGS, socketPath, autoStartServer: false, enableTranscriptSidecar: false }
    }));
    await repos.agents.save(baseAgent);

    const seenBaseUrls: string[] = [];
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (agent, _protocol, onEvent) => ({
        start: vi.fn(async () => { seenBaseUrls.push(agent.env.ANTHROPIC_BASE_URL ?? 'none'); }),
        send: vi.fn(async () => {
          onEvent({ type: 'text', data: { text: `acpx-env=${agent.env.ANTHROPIC_BASE_URL ?? 'none'}` } });
          onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
        }),
        interrupt: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined)
      })
    });

    try {
      const acpxSession = await runtime.start({ agentId: 'claude', engine: 'acpx' });
      const herdrSession = await runtime.start({ agentId: 'claude', engine: 'herder' });
      const oldPaneId = herdrSession.engineMeta?.paneId;
      expect(oldPaneId).toBeTruthy();
      expect(seenBaseUrls).toEqual(['http://127.0.0.1:3425']);

      // 修改 Agent 网关 env -> 空闲 ACPX 与 Herdr 驱动都必须被回收
      await runtime.updateAgent('claude', { ...baseAgent, env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4444' } });
      expect(runtime.getDiagnostics().activeDrivers).toBe(0);

      const acpxTurn = await runtime.send(acpxSession.id, 'check acpx');
      expect(acpxTurn.finalText).toBe('acpx-env=http://127.0.0.1:4444');
      expect(seenBaseUrls).toEqual(['http://127.0.0.1:3425', 'http://127.0.0.1:4444']);

      const herdrTurn = await runtime.send(herdrSession.id, 'check herdr');
      expect(herdrTurn.finalText).toContain('herdr-env=http://127.0.0.1:4444');
      const updatedHerdrSession = await runtime.getSession(herdrSession.id);
      expect(updatedHerdrSession?.engineMeta?.paneId).not.toBe(oldPaneId);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('skips stale active session configOptions that omit a newly requested model and persists canonical model/effort on setModel', async () => {
    const repos = createRepositories(':memory:');
    const agyAgent: AgentConfig = {
      ...baseAgent,
      id: 'antigravity',
      name: 'Google Antigravity',
      command: 'agy',
      args: ['acp'],
      model: undefined
    };
    await repos.agents.save(agyAgent);

    let liveModel: string | undefined = 'gemini-4-neon';
    let liveEffort: string | undefined = 'high';
    let advertisedModels = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }
    ];

    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => ({
        start: vi.fn(async () => undefined),
        send: vi.fn(async () => undefined),
        interrupt: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        getConfigOptions: () => [
          { id: 'model', category: 'model', type: 'select', currentValue: liveModel, options: advertisedModels },
          { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: liveEffort, options: [{ value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] }
        ],
        getCurrentModel: () => liveModel,
        getCurrentReasoningEffort: () => liveEffort,
        setModel: vi.fn(async (requested: string) => {
          if (requested === 'gemini-helium-xhigh') {
            advertisedModels = [...advertisedModels, { value: 'gemini-helium', name: 'Gemini Helium' }];
            liveModel = 'gemini-helium';
            liveEffort = 'xhigh';
            return;
          }
          liveModel = requested;
        })
      })
    });

    try {
      const session = await runtime.start({ agentId: 'antigravity', model: 'gemini-4-neon' });

      // 老活跃会话里没有 gemini-helium -> 请求 model=gemini-helium 时不得返回旧会话的陈旧 configOptions
      await expect(runtime.getActiveSessionConfigOptions('antigravity', 'gemini-helium')).resolves.toBeUndefined();
      // 请求已包含在目录内的模型仍可复用，避免冷启风暴
      const reused = await runtime.getActiveSessionConfigOptions('antigravity', 'gemini-4-neon');
      expect(reused?.find(o => o.id === 'model')?.currentValue).toBe('gemini-4-neon');

      // 切到带 effort 后缀的 gemini-helium-xhigh -> 持久化规范模型 ID 与同步后的思考深度
      const updated = await runtime.setModel(session.id, 'gemini-helium-xhigh');
      expect(updated.model).toBe('gemini-helium');
      expect(updated.reasoningEffort).toBe('xhigh');
      const persisted = await runtime.getSession(session.id);
      expect(persisted?.model).toBe('gemini-helium');
      expect(persisted?.reasoningEffort).toBe('xhigh');

      // 切换刷新目录后，活跃会话已包含 gemini-helium -> 此时可以安全复用
      const reusedHelium = await runtime.getActiveSessionConfigOptions('antigravity', 'gemini-helium');
      expect(reusedHelium?.find(o => o.id === 'model')?.currentValue).toBe('gemini-helium');
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });

  it('rebuilds with SQLite context bridge on the CURRENT turn (not delayed to next turn) when a dormant real ACPX session is rejected on session/load (#198)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-issue198-acpx-bridge-'));
    tempDirs.push(cwd);
    const requestLog = join(cwd, 'acp-requests.jsonl');
    const fixture = resolve('tests/fixtures/mock-acp-agent.mjs');
    const staleAgent: AgentConfig = {
      id: 'antigravity',
      name: 'Google Antigravity',
      command: process.execPath,
      args: [fixture],
      protocol: 'acp',
      cwd,
      env: {
        mock_acp_reject_unknown_load: '1',
        mock_request_log: requestLog
      },
      permissionMode: 'full-trust',
      timeout: 15,
      capabilities: { pause: false, resume: true },
      builtin: false
    };

    const repos = createRepositories(':memory:');
    await repos.agents.save(staleAgent);

    const runtime1 = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    let sessionId = '';
    try {
      const session = await runtime1.start({ agentId: 'antigravity', cwd });
      sessionId = session.id;
      const t1 = await runtime1.send(sessionId, '请记住暗号：ORION-198');
      expect(t1.status).toBe('completed');
    } finally {
      // 模拟空闲回收/守护进程重启：旧进程退出但持久化 .agentdock/acpx 记录保留在磁盘上。
      await runtime1.shutdown();
    }

    const runtime2 = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true })
    });
    try {
      const turn2Events: any[] = [];
      const unsub = runtime2.subscribe(sessionId, e => turn2Events.push(e));
      const t2 = await runtime2.send(sessionId, '暗号是什么？');
      unsub();

      expect(t2.status).toBe('completed');
      expect(turn2Events.some(e => e.type === 'status' && e.data?.state === 'session_rebuilt')).toBe(true);
      // 关键断言 1：当前轮次（Turn 2）本身就必须收到包含 Turn 1 历史的上下文衔接摘要，绝不能裸跑丢上下文。
      expect(t2.sentPrompt).toContain('<previous-conversation-summary');
      expect(t2.sentPrompt).toContain('ORION-198');
      expect(t2.sentPrompt).toContain('[当前用户消息]\n暗号是什么？');

      // 关键断言 2：下一轮（Turn 3）复用新建好的底层会话，不得再延迟/重复注入上下文摘要。
      const t3 = await runtime2.send(sessionId, '继续下一个问题');
      expect(t3.status).toBe('completed');
      expect(t3.sentPrompt).toBe('继续下一个问题');

      // 核实真实发送到底层 ACP 进程的 session/prompt 载荷与预期完全一致。
      const requests = (await readFile(requestLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      const prompts = requests.filter(r => r.method === 'session/prompt').map(r => r.params.prompt[0].text as string);
      expect(prompts).toHaveLength(3);
      expect(prompts[0]).toBe('请记住暗号：ORION-198');
      expect(prompts[1]).toContain('<previous-conversation-summary');
      expect(prompts[1]).toContain('ORION-198');
      expect(prompts[2]).toBe('继续下一个问题');
    } finally {
      await runtime2.shutdown();
      repos.close();
    }
  }, 30_000);

  it('recovers when a session-incompatible reason is nested inside Error.cause or JSON-RPC data.details (#198)', async () => {
    const repos = createRepositories(':memory:');
    await repos.agents.save(baseAgent);

    let instanceCount = 0;
    const prompts: Array<{ instance: number; prompt: string }> = [];
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => {
        const instance = ++instanceCount;
        return {
          start: vi.fn(async () => undefined),
          send: vi.fn(async (prompt: string) => {
            prompts.push({ instance, prompt });
            if (instance === 1 && prompts.length === 2) {
              const cause = Object.assign(new Error('Internal error'), {
                data: { details: 'Resource not found: ACP session expired' }
              });
              throw new Error('ACP request failed', { cause });
            }
            onEvent({ type: 'text', data: { text: `ok-${instance}-${prompts.length}` } });
            onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
          }),
          interrupt: vi.fn(async () => undefined),
          resume: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined)
        };
      }
    });

    try {
      const session = await runtime.start({ agentId: 'claude' });
      await runtime.send(session.id, '记住关键词：NEBULA-42');
      const t2 = await runtime.send(session.id, '关键词是什么？');
      expect(t2.status).toBe('completed');
      expect(t2.sentPrompt).toContain('NEBULA-42');
      expect(instanceCount).toBe(2);
    } finally {
      await runtime.shutdown();
      repos.close();
    }
  });
});
