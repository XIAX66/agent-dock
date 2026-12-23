import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type { AgentConfig, Session } from '@agent-dock/agent-dock-shared';
import { AgentDockRuntime, type AgentDriver, type RuntimeOptions } from './index.js';
import { SESSION_TITLE_MAX_CHARS } from './session-title.js';

const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };

function harness(options: { onSend?: (emit: (event: any) => void) => void; exitOnSend?: number; driverIdleTimeoutMs?: number; streamCoalesce?: { maxBytes?: number; maxDelayMs?: number }; sessionEnvironment?: (session: Session) => Record<string, string>; createSystemPrompt?: RuntimeOptions['createSystemPrompt']; sessionPrompt?: (session: Session, prompt: string, origin?: string) => string | Promise<string> } = {}) {
  const repos = createRepositories(':memory:'); let emit!: (event: any) => void; let exit!: (code: number | null) => void; const configuredAgents: AgentConfig[] = [];
  const driver: AgentDriver = { start: vi.fn(async () => {}), send: vi.fn(async () => { options.onSend?.(emit); if (options.exitOnSend) exit(options.exitOnSend); }), interrupt: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}), setModel: vi.fn(async () => {}), setReasoningEffort: vi.fn(async () => {}), setPermissionMode: vi.fn() };
  const runtime = new AgentDockRuntime(repos, { probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }), driverFactory: (configuredAgent, _p, onEvent, onExit) => { configuredAgents.push(configuredAgent); emit = onEvent; exit = onExit; return driver; }, driverIdleTimeoutMs: options.driverIdleTimeoutMs, streamCoalesce: options.streamCoalesce, sessionEnvironment: options.sessionEnvironment, createSystemPrompt: options.createSystemPrompt, sessionPrompt: options.sessionPrompt });
  return { repos, runtime, driver, configuredAgents, emit: (event: any) => emit(event), exit: (code: number | null) => exit(code) };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('runtime lifecycle acceptance', () => {
  it('removes stale built-in demo agents during configuration sync', async () => {
    const h = harness();
    await h.repos.agents.save({ ...agent, id: 'mock-acp', name: 'Mock ACP', builtin: true });
    await h.runtime.initialize([agent]);
    expect((await h.runtime.listAgents()).map(item => item.id)).toEqual(['mock']);
    h.repos.close();
  });

  it('starts, streams a prompt, and completes while preserving tool correlation', async () => {
    const h = harness({ onSend: emit => { emit({ type: 'thinking', data: { text: 'think' } }); emit({ type: 'tool_call', data: { id: 't', name: 'read', input: '.', status: 'running' } }); emit({ type: 'tool_result', data: { id: 't', name: 'read', output: 'ok', status: 'completed' } }); emit({ type: 'text', data: { text: 'done' } }); } });
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' }); await h.runtime.send(session.id, 'work');
    expect((await h.runtime.getSession(session.id))?.state).toBe('completed');
    const events = await h.runtime.getEvents(session.id); expect(events.map(e => e.type)).toEqual(expect.arrayContaining(['thinking', 'tool_call', 'tool_result', 'text', 'completed']));
    expect((events.find(e => e.type === 'tool_result')?.data as any).completedAt).toBeTruthy(); h.repos.close();
  });

  it('coalesces token-level thinking and text into one persisted event each without losing live or final text', async () => {
    const thinking = '思'.repeat(300);
    const answer = '答'.repeat(300);
    const h = harness({ onSend: emit => {
      for (const text of thinking) emit({ type: 'thinking', data: { text } });
      for (const text of answer) emit({ type: 'text', data: { text } });
    } });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const live: any[] = [];
    const unsubscribe = h.runtime.subscribe(session.id, event => live.push(event));
    const task = await h.runtime.send(session.id, 'work');
    unsubscribe();

    const rows = await h.repos.events.list(session.id);
    const thinkingRows = rows.filter(event => event.type === 'thinking');
    const answerRows = rows.filter(event => event.type === 'text' && (event.data as any).role !== 'user');
    // 300 个分片、每个 3 字节，远不到 2 KB 阈值：整段思考/正文各只落一行。
    expect(thinkingRows).toHaveLength(1);
    expect(answerRows).toHaveLength(1);
    expect((thinkingRows[0]?.data as any).text).toBe(thinking);
    expect((answerRows[0]?.data as any).text).toBe(answer);

    // 实时订阅拿到的是 flush 后的完整分段，页面照常一段段流出来。
    expect(live.filter(event => event.type === 'thinking').map(event => event.data.text).join('')).toBe(thinking);
    expect(live.filter(event => event.type === 'text' && event.data.role !== 'user').map(event => event.data.text).join('')).toBe(answer);
    // 终态判定读的是已落库事件，不能因为合并看不到正文。
    expect(await h.runtime.getTurnText(session.id, task.id)).toBe(answer);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('最后一次对话时间由提问与收尾刷新，纯状态切换不动它', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'done' } }) });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    // 新会话还没聊过：留给调用方回退 updatedAt。
    expect((await h.repos.sessions.get(session.id))?.lastMessageAt ?? null).toBeNull();
    await h.runtime.send(session.id, 'work');
    const talked = (await h.repos.sessions.get(session.id))?.lastMessageAt;
    expect(talked).toBeTruthy();
    // 换模型只动 updatedAt；如果这里也跟着变，排序又会退化成「最近动过的」。
    await h.runtime.setModel(session.id, 'other');
    expect((await h.repos.sessions.get(session.id))?.lastMessageAt).toBe(talked);
    h.repos.close();
  });

  it('waits for asynchronously persisted driver events before publishing task completion', async () => {
    const gate = deferred();
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'late final answer' } }) });
    const append = h.repos.events.append.bind(h.repos.events);
    h.repos.events.append = vi.fn(async event => {
      if (event.type === 'text' && (event.data as any)?.text === 'late final answer') await gate.promise;
      await append(event);
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    let completed = false;
    const turn = h.runtime.send(session.id, 'work').then(result => { completed = true; return result; });
    await vi.waitFor(() => expect(h.repos.events.append).toHaveBeenCalledWith(expect.objectContaining({ type: 'text', data: expect.objectContaining({ text: 'late final answer' }) })));
    await Promise.resolve();
    expect(completed).toBe(false);
    gate.resolve();
    await turn;
    const events = await h.runtime.getEvents(session.id);
    const finalIndex = events.findIndex(event => event.type === 'text' && (event.data as any)?.text === 'late final answer');
    const terminalTaskIndex = events.findIndex(event => event.type === 'task' && (event.data as any)?.task?.status === 'completed');
    expect(finalIndex).toBeGreaterThanOrEqual(0);
    expect(terminalTaskIndex).toBeGreaterThan(finalIndex);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('passes explicit model and reasoning effort to the Agent driver', async () => {
    const h = harness(); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', model: 'model-selected-in-web', reasoningEffort: 'high' });
    expect(session.model).toBe('model-selected-in-web');
    expect(session.reasoningEffort).toBe('high');
    expect(h.configuredAgents[0]?.model).toBe('model-selected-in-web');
    expect(h.configuredAgents[0]?.reasoningEffort).toBe('high');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('archives a session and discards partial driver state when startup fails', async () => {
    const h = harness(); await h.runtime.initialize([agent]);
    h.driver.start = vi.fn(async () => { throw new Error('SDK unavailable'); });
    await expect(h.runtime.start({ agentId: 'mock' })).rejects.toMatchObject({ code: 'START_FAILED', statusCode: 503 });
    const [session] = await h.runtime.listSessions();
    expect(session).toMatchObject({ state: 'failed', error: 'SDK unavailable' });
    expect(session?.archivedAt).toBeTruthy();
    expect(h.driver.stop).toHaveBeenCalledWith({ discardSession: true });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('switches the active ACP model and persists the selection between turns', async () => {
    const h = harness(); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', model: 'model-a' });
    await expect(h.runtime.setModel(session.id, 'model-b')).resolves.toMatchObject({ model: 'model-b' });
    expect(h.driver.setModel).toHaveBeenCalledWith('model-b');
    expect(await h.runtime.getSession(session.id)).toMatchObject({ model: 'model-b' });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('switches reasoning effort without recreating the Session', async () => {
    const h = harness(); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', reasoningEffort: 'medium' });
    await expect(h.runtime.setReasoningEffort(session.id, 'high')).resolves.toMatchObject({ reasoningEffort: 'high' });
    expect(h.driver.setReasoningEffort).toHaveBeenCalledWith('high');
    expect(await h.runtime.getSession(session.id)).toMatchObject({ reasoningEffort: 'high', runId: session.runId });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('edits a queued task prompt and persists the update', async () => {
    const gate = deferred();
    const h = harness();
    h.driver.send = vi.fn(async () => { await gate.promise; });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const turn = h.runtime.send(session.id, 'first');
    await vi.waitFor(() => expect(h.runtime.getSession(session.id)).toBeTruthy());
    const queued = await h.runtime.dispatch(session.id, 'draft', 'queue');
    await expect(h.runtime.updateQueued(session.id, queued.id, '  edited  ')).resolves.toMatchObject({ prompt: 'edited' });
    expect((await h.runtime.getTasks(session.id)).find(task => task.id === queued.id)).toMatchObject({ prompt: 'edited' });
    await expect(h.runtime.updateQueued(session.id, 'missing', 'x')).rejects.toMatchObject({ code: 'QUEUED_TASK_NOT_FOUND', statusCode: 404 });
    await expect(h.runtime.updateQueued(session.id, queued.id, '   ')).rejects.toMatchObject({ code: 'INVALID_PROMPT', statusCode: 400 });
    gate.resolve();
    await turn;
    await h.runtime.shutdown(); h.repos.close();
  });

  it('forces complete access even when Agent config or session input requests approval', async () => {
    const h = harness(); await h.runtime.initialize([{ ...agent, permissionMode: 'ask' }]);
    const session = await h.runtime.start({ agentId: 'mock', permissionMode: 'deny-all' });
    expect(session.permissionMode).toBe('full-trust');
    expect(h.configuredAgents[0]?.permissionMode).toBe('full-trust');
    expect((await h.runtime.listAgents())[0]?.permissionMode).toBe('full-trust');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('migrates persisted sessions to complete access during initialization', async () => {
    const h = harness();
    await h.repos.sessions.save({ id: 'ses_old', agentId: 'mock', state: 'idle', cwd: '/tmp', permissionMode: 'ask', runId: 'run_old', createdAt: '', updatedAt: '' });
    await h.runtime.initialize([agent]);
    expect(await h.runtime.getSession('ses_old')).toMatchObject({ permissionMode: 'full-trust' });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('marks tasks left running by a previous process as interrupted during initialization', async () => {
    const h = harness();
    const timestamp = new Date().toISOString();
    await h.repos.sessions.save({ id: 'ses_orphaned', agentId: 'mock', state: 'running_tool', cwd: '/tmp', permissionMode: 'full-trust', protocol: 'acp', runId: 'run_old', createdAt: timestamp, updatedAt: timestamp });
    await h.repos.tasks.save({ id: 'task_orphaned', sessionId: 'ses_orphaned', prompt: 'long task', status: 'running', createdAt: timestamp, updatedAt: timestamp });
    await h.runtime.initialize([agent]);
    expect((await h.runtime.getTasks('ses_orphaned'))[0]?.status).toBe('interrupted');
    expect((await h.runtime.getSession('ses_orphaned'))).toMatchObject({ state: 'interrupted', interruptIntent: 'daemon_restart' });
    const events = await h.runtime.getEvents('ses_orphaned');
    expect(events.some(e => e.type === 'error' && e.data.message.includes('守护进程重启'))).toBe(true);
    expect(h.runtime.getStartupInterruptedTasks()).toEqual([
      expect.objectContaining({
        sessionId: 'ses_orphaned',
        taskId: 'task_orphaned',
        prompt: 'long task',
        previousSessionState: 'running_tool',
        lastActiveAt: timestamp
      })
    ]);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('preserves pre-restart lastActiveAt from latest event and marks interrupting sessions as user stop', async () => {
    const h = harness();
    const createdAt = '2026-11-28T06:00:00.000Z';
    const lastEventAt = '2026-11-28T06:12:30.000Z';
    await h.repos.sessions.save({ id: 'ses_active_event', agentId: 'mock', state: 'thinking', cwd: '/tmp', permissionMode: 'full-trust', protocol: 'acp', runId: 'run_old', createdAt, updatedAt: createdAt });
    await h.repos.tasks.save({ id: 'task_active_event', sessionId: 'ses_active_event', prompt: 'active task', status: 'running', createdAt, updatedAt: createdAt });
    await h.repos.events.append({ id: 'evt_last', sessionId: 'ses_active_event', sequence: 1, type: 'thinking', timestamp: lastEventAt, data: { text: 'working' } });

    await h.repos.sessions.save({ id: 'ses_interrupting', agentId: 'mock', state: 'interrupting', cwd: '/tmp', permissionMode: 'full-trust', protocol: 'acp', runId: 'run_old', createdAt, updatedAt: createdAt });
    await h.repos.tasks.save({ id: 'task_interrupting', sessionId: 'ses_interrupting', prompt: 'stopping task', status: 'running', createdAt, updatedAt: createdAt });

    await h.runtime.initialize([agent]);
    expect(await h.runtime.getSession('ses_interrupting')).toMatchObject({ state: 'interrupted', interruptIntent: 'user' });
    const candidates = h.runtime.getStartupInterruptedTasks();
    expect(candidates.find(c => c.taskId === 'task_active_event')).toMatchObject({
      lastActiveAt: lastEventAt,
      previousSessionState: 'thinking'
    });
    expect(candidates.find(c => c.taskId === 'task_interrupting')).toMatchObject({
      previousSessionState: 'interrupting'
    });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('stores detail on anchor event for recovery origin turns', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'resumed ok' } }) });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const dispatched = await h.runtime.dispatch(session.id, '🔄 断点续跑：检查任务', 'queue', '[AgentDock 系统断点续跑指令]\n请先检查工作区', undefined, 'recovery');
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === dispatched.id)?.status).toBe('completed'));
    const events = await h.runtime.getEvents(session.id);
    const anchor = events.find(e => e.type === 'text' && e.data?.taskId === dispatched.id && e.data?.role === 'user');
    expect(anchor?.data).toMatchObject({
      origin: 'recovery',
      text: '🔄 断点续跑：检查任务',
      detail: '[AgentDock 系统断点续跑指令]\n请先检查工作区'
    });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('archives incomplete startup sessions left behind by a previous process', async () => {
    const h = harness();
    const timestamp = new Date().toISOString();
    await h.repos.sessions.save({ id: 'ses_starting', agentId: 'mock', state: 'starting', cwd: '/tmp', permissionMode: 'full-trust', protocol: 'acp', runId: 'run_old', createdAt: timestamp, updatedAt: timestamp });
    await h.runtime.initialize([agent]);
    expect(await h.runtime.getSession('ses_starting')).toMatchObject({ state: 'failed', error: expect.stringContaining('未完成启动') });
    expect((await h.runtime.getSession('ses_starting'))?.archivedAt).toBeTruthy();
    await h.runtime.shutdown(); h.repos.close();
  });

  it('persists the source metadata used by external chat channels', async () => {
    const h = harness(); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', source: 'lark', sourceId: 'cli_test:oc_chat' });
    expect(await h.runtime.getSession(session.id)).toMatchObject({ source: 'lark', sourceId: 'cli_test:oc_chat' });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('injects session-scoped environment without replacing the Agent environment', async () => {
    const h = harness({ sessionEnvironment: current => current.source === 'lark' ? { GROUP_TOKEN: current.id, RESERVED: 'scoped' } : {} });
    await h.runtime.initialize([{ ...agent, env: { KEEP_ME: 'yes', RESERVED: 'agent' } }]);
    const session = await h.runtime.start({ agentId: 'mock', source: 'lark', sourceId: 'cli_test:oc_chat' });
    expect(h.configuredAgents[0]?.env).toEqual({ KEEP_ME: 'yes', RESERVED: 'scoped', GROUP_TOKEN: session.id });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('applies session-scoped prompt context to every entry point without changing persisted user text', async () => {
    const h = harness({ sessionPrompt: (current, prompt) => current.source === 'lark' ? `[group:${current.sourceId}]\n${prompt}` : prompt });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', source: 'lark', sourceId: 'cli_test:oc_chat:group' });
    await h.runtime.dispatch(session.id, 'from web');
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('[group:cli_test:oc_chat:group]\nfrom web'));
    expect((await h.runtime.getTasks(session.id))[0]).toMatchObject({ prompt: 'from web', sentPrompt: '[group:cli_test:oc_chat:group]\nfrom web' });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('passes the task origin to sessionPrompt for injected turns', async () => {
    const origins: Array<string | undefined> = [];
    const h = harness({
      onSend: emit => emit({ type: 'text', data: { text: 'done' } }),
      sessionPrompt: (_session, prompt, origin) => { origins.push(origin); return prompt; }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });

    await h.runtime.send(session.id, '普通消息');
    await h.runtime.dispatch(session.id, '📋 督办', 'queue', '以下是 daemon 汇总的督办信号', undefined, 'injected');
    await vi.waitFor(async () => {
      const tasks = await h.runtime.getTasks(session.id);
      expect(tasks.find(task => task.prompt === '📋 督办')?.status).toBe('completed');
    });

    expect(origins).toEqual([undefined, 'injected']);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('persists the final request with per-turn injection before invoking the Agent', async () => {
    const h = harness({ sessionPrompt: (_session, prompt) => `[runtime context]\n${prompt}` });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', systemPrompt: 'session instructions' });
    h.driver.send = vi.fn(async () => {
      expect((await h.repos.tasks.listBySession(session.id))[0]).toMatchObject({
        prompt: 'visible user message',
        sentPrompt: '[runtime context]\n[bot context]\nvisible user message'
      });
      h.emit({ type: 'text', data: { text: 'done' } });
    });
    await h.runtime.send(session.id, 'visible user message', '[bot context]\nvisible user message');
    expect((await h.runtime.getSession(session.id))?.systemPrompt).toBe('session instructions');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('persists the turn final output alongside its status', async () => {
    const h = harness({ onSend: emit => { emit({ type: 'thinking', data: { text: '先想一下' } }); emit({ type: 'text', data: { text: '最终' } }); emit({ type: 'text', data: { text: '输出' } }); } });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(session.id, '写点东西');
    // 这段文本 runtime 判成败时本来就算了出来（走 shared 的 pickFinalAssistantText，分片合并
    // 由它负责）。落库后轨迹面板不必为「显示每轮最终输出」再扫一遍该轮事件。
    expect((await h.runtime.getTasks(session.id))[0]).toMatchObject({ status: 'completed', finalText: '最终输出' });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('keeps each turn final output to its own turn after later turns exist', async () => {
    const h = harness();
    h.driver.send = vi.fn(async (prompt: string) => { h.emit({ type: 'text', data: { text: `答案:${prompt}` } }); });
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' });
    const first = await h.runtime.send(session.id, '第一轮');
    await h.runtime.send(session.id, '第二轮');
    expect(first.finalText).toBe('答案:第一轮');
    expect((await h.runtime.getTasks(session.id)).map(task => task.finalText)).toEqual(['答案:第一轮', '答案:第二轮']);
    // 晚到的按轮读取（飞书对账、轨迹面板）必须还拿到第一轮自己的输出。runtime 手里那个
    // 「本轮锚点序号」的快捷上界只在本轮存续期间成立，轮次结束后再被问到绝不能把后面几轮
    // 的文本算进来——宁可退回按锚点精确查边界。
    expect(await h.runtime.getTurnText(session.id, first.id)).toBe('答案:第一轮');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('keeps the same agent session across consecutive turns', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) });
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(session.id, 'first'); await h.runtime.send(session.id, 'second');
    expect(h.driver.start).toHaveBeenCalledOnce(); expect(h.driver.send).toHaveBeenCalledTimes(2);
    expect((await h.runtime.getTasks(session.id)).map(task => task.prompt)).toEqual(['first', 'second']); h.repos.close();
  });

  it('persists queued prompts, runs them in order, and supports cancellation', async () => {
    const gate = deferred(); const h = harness();
    h.driver.send = vi.fn(async prompt => { if (prompt === 'first') await gate.promise; h.emit({ type: 'text', data: { text: `answer:${prompt}` } }); });
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' });
    const first = await h.runtime.dispatch(session.id, 'first'); expect(first.queuedAhead).toBe(0); await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('first'));
    const second = await h.runtime.dispatch(session.id, 'second');
    const third = await h.runtime.dispatch(session.id, 'third');
    expect(second.queuedAhead).toBe(1);
    expect(third.queuedAhead).toBe(2);
    expect((await h.runtime.getTasks(session.id)).find(task => task.id === second.id)?.status).toBe('queued');
    await h.runtime.cancelQueued(session.id, second.id);
    gate.resolve();
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('third'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(task => task.prompt === 'third')?.status).toBe('completed'));
    expect((h.driver.send as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0])).toEqual(['first', 'third']);
    expect((await h.runtime.getTasks(session.id)).find(task => task.id === second.id)?.status).toBe('cancelled');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('collapses a replayed send with the same clientMessageId into one task', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) });
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' });
    // 浏览器断网/切网后会把没收到响应的 POST 原样重放：prompt 与 clientMessageId 都不变。
    const [first, replay] = await Promise.all([
      h.runtime.dispatch(session.id, 'same prompt', 'queue', 'same prompt', undefined, undefined, 'send-a'),
      h.runtime.dispatch(session.id, 'same prompt', 'queue', 'same prompt', undefined, undefined, 'send-a')
    ]);
    expect(replay.id).toBe(first.id);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(task => task.id === first.id)?.status).toBe('completed'));
    expect(await h.runtime.getTasks(session.id)).toHaveLength(1);
    expect(h.driver.send).toHaveBeenCalledOnce();
    await h.runtime.shutdown(); h.repos.close();
  });

  it('collapses identical prompts in a short window for clients without an id', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) });
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' });
    const first = await h.runtime.dispatch(session.id, '继续');
    const replay = await h.runtime.dispatch(session.id, '继续');
    expect(replay.id).toBe(first.id);
    // 但另一句话不能被吞掉。
    const next = await h.runtime.dispatch(session.id, '下一步');
    expect(next.id).not.toBe(first.id);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('does not collapse dispatches with the same visible prompt when agentPrompt differs', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'ack' } }) });
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' });
    // 回归测试：主会话 30 秒内连续收到两批「可见标题相同（如 📋 督办 · 2 个事项有变化）、实际正文不同」的注入，
    // 即使未传 clientMessageId 也不能被当成 HTTP 重复重放而静默吞掉。
    const first = await h.runtime.dispatch(
      session.id,
      '📋 督办 · 2 个事项有变化',
      'queue',
      '以下是 daemon 汇总的督办信号。\n- [review] 事项 A（atask_a）',
      undefined,
      'injected'
    );
    const second = await h.runtime.dispatch(
      session.id,
      '📋 督办 · 2 个事项有变化',
      'queue',
      '以下是 daemon 汇总的督办信号。\n- [needs_you] 事项 B（atask_b）',
      undefined,
      'injected'
    );
    expect(second.id).not.toBe(first.id);
    await vi.waitFor(async () => {
      const tasks = await h.runtime.getTasks(session.id);
      expect(tasks).toHaveLength(2);
      expect(tasks.every(task => task.status === 'completed')).toBe(true);
    });
    expect(h.driver.send).toHaveBeenCalledTimes(2);
    expect(h.driver.send).toHaveBeenNthCalledWith(1, expect.stringContaining('atask_a'));
    expect(h.driver.send).toHaveBeenNthCalledWith(2, expect.stringContaining('atask_b'));
    await h.runtime.shutdown(); h.repos.close();
  });

  it('runs the same prompt again when the client sends a new message id', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) });
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' });
    const first = await h.runtime.dispatch(session.id, '继续', 'queue', '继续', undefined, undefined, 'send-a');
    const second = await h.runtime.dispatch(session.id, '继续', 'queue', '继续', undefined, undefined, 'send-b');
    expect(second.id).not.toBe(first.id);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).every(task => task.status === 'completed')).toBe(true));
    expect(h.driver.send).toHaveBeenCalledTimes(2);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('does not reuse a cancelled task when the user retries the same message', async () => {
    const gate = deferred(); const h = harness();
    h.driver.send = vi.fn(async prompt => { if (prompt === 'first') await gate.promise; h.emit({ type: 'text', data: { text: `answer:${prompt}` } }); });
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.dispatch(session.id, 'first'); await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('first'));
    const queued = await h.runtime.dispatch(session.id, 'retry me', 'queue', 'retry me', undefined, undefined, 'send-a');
    await h.runtime.cancelQueued(session.id, queued.id);
    const retried = await h.runtime.dispatch(session.id, 'retry me', 'queue', 'retry me', undefined, undefined, 'send-a');
    expect(retried.id).not.toBe(queued.id);
    gate.resolve();
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('retry me'));
    await h.runtime.shutdown(); h.repos.close();
  });

  it('hard-stops the current driver before immediately sending the replacement prompt', async () => {
    const gate = deferred(); const h = harness();
    h.driver.send = vi.fn(async prompt => { if (prompt === 'first') await gate.promise; h.emit({ type: 'text', data: { text: `answer:${prompt}` } }); });
    h.driver.stop = vi.fn(async () => gate.resolve());
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.dispatch(session.id, 'first'); await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('first'));
    await h.runtime.dispatch(session.id, 'replacement', 'interrupt');
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('replacement'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(task => task.prompt === 'replacement')?.status).toBe('completed'));
    const tasks = await h.runtime.getTasks(session.id);
    expect(tasks.find(task => task.prompt === 'first')?.status).toBe('interrupted');
    expect(h.driver.stop).toHaveBeenCalledOnce(); expect(h.driver.start).toHaveBeenCalledTimes(2);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('promotes an existing queued task, interrupts the active turn, and preserves its task id', async () => {
    const gate = deferred(); const h = harness();
    h.driver.send = vi.fn(async prompt => { if (prompt === 'first') await gate.promise; h.emit({ type: 'text', data: { text: `answer:${prompt}` } }); });
    h.driver.stop = vi.fn(async () => gate.resolve());
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.dispatch(session.id, 'first'); await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('first'));
    const second = await h.runtime.dispatch(session.id, 'second');
    const third = await h.runtime.dispatch(session.id, 'third');
    await expect(h.runtime.steerQueued(session.id, third.id)).resolves.toMatchObject({ id: third.id, prompt: 'third' });
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('third'));
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('second'));
    expect((h.driver.send as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0])).toEqual(['first', 'third', 'second']);
    const tasks = await h.runtime.getTasks(session.id);
    expect(tasks.find(task => task.id === third.id)?.status).toBe('completed');
    expect(tasks.find(task => task.prompt === 'first')?.status).toBe('interrupted');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('reconnects a persisted completed session before its next turn', async () => {
    const first = harness({ onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) }); await first.runtime.initialize([agent]); const session = await first.runtime.start({ agentId: 'mock' }); await first.runtime.send(session.id, 'before restart');
    const driver: AgentDriver = { start: vi.fn(async () => {}), send: vi.fn(async () => {}), interrupt: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const restored = new AgentDockRuntime(first.repos, { probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }), driverFactory: () => driver });
    await restored.send(session.id, 'after restart');
    expect(driver.start).toHaveBeenCalledOnce(); expect(driver.send).toHaveBeenCalledWith('after restart');
    expect((await restored.getTasks(session.id)).map(task => task.prompt)).toEqual(['before restart', 'after restart']); first.repos.close();
  });

  it('uses the persisted session system prompt when reconnecting after config changes', async () => {
    const first = harness({ onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) });
    await first.runtime.initialize([{ ...agent, systemPrompt: 'session prompt' }]);
    const session = await first.runtime.start({ agentId: 'mock' });
    await first.runtime.send(session.id, 'before restart');
    await first.repos.agents.save({ ...agent, systemPrompt: 'new global prompt' });
    let configured: AgentConfig | undefined;
    const driver: AgentDriver = { start: vi.fn(async () => {}), send: vi.fn(async () => {}), interrupt: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const restored = new AgentDockRuntime(first.repos, { driverFactory: current => { configured = current; return driver; } });
    await restored.send(session.id, 'after restart');
    expect(configured?.systemPrompt).toBe('session prompt');
    first.repos.close();
  });

  it('lets a caller set a per-session system prompt that overrides the agent one', async () => {
    const h = harness();
    await h.runtime.initialize([{ ...agent, systemPrompt: 'agent 级提示词' }]);
    const session = await h.runtime.start({ agentId: 'mock', systemPrompt: '会话级提示词' });
    expect(session.systemPrompt).toBe('会话级提示词');
    // 真正送到驱动上的必须是会话级那份（configureAgentForSession 里会话优先）。
    expect(h.configuredAgents[0]?.systemPrompt).toBe('会话级提示词');
    h.repos.close();
  });

  it('writes the initial system prompt once and sends later turns without repeating it', async () => {
    const createSystemPrompt = vi.fn((session: Session) => `${session.systemPrompt ?? ''}\n一次性说明`);
    const h = harness({ createSystemPrompt, onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) });
    await h.runtime.initialize([{ ...agent, systemPrompt: 'Agent 提示词' }]);
    const session = await h.runtime.start({ agentId: 'mock' });
    expect(createSystemPrompt).toHaveBeenCalledOnce();
    expect(session.systemPrompt).toBe('Agent 提示词\n一次性说明');
    expect(h.configuredAgents[0]?.systemPrompt).toBe(session.systemPrompt);
    await h.runtime.send(session.id, '第一轮');
    await h.runtime.send(session.id, '第二轮');
    expect(h.driver.send).toHaveBeenNthCalledWith(1, '第一轮');
    expect(h.driver.send).toHaveBeenNthCalledWith(2, '第二轮');
    expect(createSystemPrompt).toHaveBeenCalledOnce();
    h.repos.close();
  });

  it('invokes createSystemPrompt with hasExplicitSystemPrompt when caller sets systemPrompt and preserves it on undefined return', async () => {
    const createSystemPrompt = vi.fn((session: Session, context?: { hasExplicitSystemPrompt?: boolean }) => {
      if (session.source === 'assistant-main' && context?.hasExplicitSystemPrompt) {
        return `${session.systemPrompt ?? ''}\n\n[插件常驻协议]`;
      }
      return undefined;
    });
    const h = harness({ createSystemPrompt, onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) });
    await h.runtime.initialize([{ ...agent, systemPrompt: 'Agent 默认提示词' }]);

    const main = await h.runtime.start({ agentId: 'mock', source: 'assistant-main', systemPrompt: '主会话提示词' });
    expect(createSystemPrompt).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: main.id, source: 'assistant-main' }), { hasExplicitSystemPrompt: true });
    expect(main.systemPrompt).toBe('主会话提示词\n\n[插件常驻协议]');
    expect(h.configuredAgents[0]?.systemPrompt).toBe('主会话提示词\n\n[插件常驻协议]');

    const router = await h.runtime.start({ agentId: 'mock', source: 'router', systemPrompt: '路由专用提示词' });
    expect(createSystemPrompt).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: router.id, source: 'router' }), { hasExplicitSystemPrompt: true });
    expect(router.systemPrompt).toBe('路由专用提示词');
    expect(h.configuredAgents[1]?.systemPrompt).toBe('路由专用提示词');
    h.repos.close();
  });

  it('falls back to the agent system prompt when the caller does not set one', async () => {
    const h = harness();
    await h.runtime.initialize([{ ...agent, systemPrompt: 'agent 级提示词' }]);
    const session = await h.runtime.start({ agentId: 'mock' });
    expect(session.systemPrompt).toBe('agent 级提示词');
    h.repos.close();
  });

  it('never renders the injected system prompt as a user message', async () => {
    // 这是侧边会话改用 systemPrompt 的全部理由：注入的上下文不能出现在转录里。
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) });
    await h.runtime.initialize([agent]);
    const seed = '【注入的上下文】主会话是 ses_main';
    const session = await h.runtime.start({ agentId: 'mock', systemPrompt: seed });
    await h.runtime.send(session.id, '用户真正打的字');
    const userTexts = (await h.runtime.getEvents(session.id)).filter(event => event.type === 'text' && (event.data as any)?.role === 'user').map(event => (event.data as any).text);
    expect(userTexts).toEqual(['用户真正打的字']);
    expect(JSON.stringify(userTexts)).not.toContain('注入的上下文');
    h.repos.close();
  });

  it('releases idle drivers and reconnects them on the next turn', async () => {
    const h = harness({ driverIdleTimeoutMs: 10, onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) }); await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: 'mock' }); await h.runtime.send(session.id, 'first');
    await h.runtime.cleanupIdleDrivers(Date.now() + 100);
    expect(h.driver.stop).toHaveBeenCalledOnce();
    await h.runtime.send(session.id, 'second');
    expect(h.driver.start).toHaveBeenCalledTimes(2); expect(h.driver.send).toHaveBeenCalledTimes(2); await h.runtime.shutdown(); h.repos.close();
  });

  it('reaps idle drivers according to each agent idleTimeoutMs while keeping others at default', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'answer' } }) });
    const shortIdle = { ...agent, id: 'antigravity', name: 'Google Antigravity', idleTimeoutMs: 15 * 60_000 };
    await h.runtime.initialize([agent, shortIdle]);
    const otherSession = await h.runtime.start({ agentId: 'mock' });
    const agSession = await h.runtime.start({ agentId: 'antigravity' });
    await h.runtime.send(otherSession.id, 'hi');
    await h.runtime.send(agSession.id, 'hi');
    await h.runtime.cleanupIdleDrivers(Date.now() + 16 * 60_000);
    expect(h.driver.stop).toHaveBeenCalledOnce();
    await h.runtime.send(agSession.id, 'again');
    expect(h.driver.start).toHaveBeenCalledTimes(3);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('evicts and retries once when an agent emits text matching its authErrorPattern', async () => {
    let sends = 0;
    const h = harness({
      onSend: emit => {
        sends += 1;
        emit({ type: 'text', data: { text: sends === 1 ? '\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.\n' : 'recovered' } });
      }
    });
    await h.runtime.initialize([{ ...agent, id: 'antigravity', name: 'Google Antigravity', authErrorPattern: '^\\s*(?:⚠\\s*)?UNAUTHENTICATED\\s*\\(code\\s+401\\)' }]);
    const session = await h.runtime.start({ agentId: 'antigravity' });
    const task = await h.runtime.send(session.id, 'hello');
    expect(task.status).toBe('completed');
    expect(task.finalText).toBe('recovered');
    expect(h.driver.stop).toHaveBeenCalledOnce();
    expect(h.driver.start).toHaveBeenCalledTimes(2);
    expect(h.driver.send).toHaveBeenCalledTimes(2);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('auto-corrects once when a non-main session ends a turn with a deferred background wait promise', async () => {
    let sends = 0;
    const h = harness({
      onSend: emit => {
        sends += 1;
        emit({ type: 'text', data: { text: sends === 1 ? '正在等待 pnpm build 完成，随后立刻汇报结果。' : '构建已完成，所有测试通过。' } });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const task = await h.runtime.send(session.id, '帮我跑一下构建');
    expect(task.status).toBe('completed');
    expect(task.finalText).toBe('构建已完成，所有测试通过。');
    expect(h.driver.send).toHaveBeenCalledTimes(2);
    expect(vi.mocked(h.driver.send).mock.calls[1]?.[0]).toContain('ACPX 按轮次收口');

    // 主会话允许派活后立即结束，不触发同步守卫
    const mainSession = await h.runtime.start({ agentId: 'mock', source: 'assistant-main' });
    sends = 0;
    const mainTask = await h.runtime.send(mainSession.id, '派个活');
    expect(mainTask.status).toBe('completed');
    expect(h.driver.send).toHaveBeenCalledTimes(3);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('intercepts Issue #160 IsDaemon=true + 2031-char report and completes cleanly when correction resolves it', async () => {
    let sends = 0;
    const longReport = `${'20 轮评估配置与目录结构说明：归因校验、metrics.csv 与日志文件均已准备就绪。\n'.repeat(42)}\n已用 Daemon 后台模式启动，不会因为单轮对话结束被杀掉，任务退出或报错时系统会自动通知我。\n${'监控命令说明与指标字段定义。'.repeat(28)}`;
    expect(longReport.length).toBeGreaterThan(2000);
    const h = harness({
      onSend: emit => {
        sends += 1;
        if (sends === 1) {
          emit({
            type: 'tool_call',
            data: {
              id: 'tc-413',
              name: 'run_command',
              input: { CommandLine: 'python3 -u -m eval.runner --cycles 20', IsDaemon: true, WaitMsBeforeAsync: 500 },
              status: 'running'
            }
          });
          emit({
            type: 'tool_result',
            data: {
              id: 'tc-413',
              name: 'run_command',
              output: 'Tool is running as a background task with task id: conv-1/task-413',
              status: 'completed'
            }
          });
          emit({ type: 'text', data: { text: longReport } });
          return;
        }
        emit({ type: 'tool_call', data: { id: 'tc-kill', name: 'manage_task', input: { Action: 'kill', TaskId: 'conv-1/task-413' }, status: 'running' } });
        emit({ type: 'tool_result', data: { id: 'tc-kill', name: 'manage_task', output: 'killed', status: 'completed' } });
        emit({ type: 'text', data: { text: '已停止非托管 Daemon 进程并改用同步执行完成，20 轮全部通过。' } });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const task = await h.runtime.send(session.id, '帮我跑一个 20 轮迭代的长评估任务');
    expect(task.status).toBe('completed');
    expect(task.finalText).toBe('已停止非托管 Daemon 进程并改用同步执行完成，20 轮全部通过。');
    expect(h.driver.send).toHaveBeenCalledTimes(2);
    expect(vi.mocked(h.driver.send).mock.calls[1]?.[0]).toContain('run_command(IsDaemon=true)');
    expect(vi.mocked(h.driver.send).mock.calls[1]?.[0]).toContain('python3 -u -m eval.runner --cycles 20');
    const events = await h.runtime.getEvents(session.id);
    expect(events.some(e => e.type === 'status' && (e.data as any)?.state === 'acpx_sync_guard' && (e.data as any)?.phase === 'correction_injected' && (e.data as any)?.reason === 'unmanaged_background_tool')).toBe(true);
    expect(events.some(e => e.type === 'status' && (e.data as any)?.state === 'acpx_sync_guard' && (e.data as any)?.phase === 'unmanaged_background_notice')).toBe(false);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('caps sync-guard retries at 1 and emits explicit unmanaged-background risk notice when daemon remains active (#160)', async () => {
    let sends = 0;
    const h = harness({
      onSend: emit => {
        sends += 1;
        if (sends === 1) {
          emit({
            type: 'tool_call',
            data: {
              id: 'tc-413',
              name: 'run_command',
              input: { CommandLine: 'python3 -u -m eval.runner --cycles 20', IsDaemon: true },
              status: 'running'
            }
          });
          emit({
            type: 'tool_result',
            data: {
              id: 'tc-413',
              name: 'run_command',
              output: 'Tool is running as a background task with task id: conv-1/task-413',
              status: 'completed'
            }
          });
          emit({ type: 'text', data: { text: '已启动后台评估任务，任务退出或报错时系统会自动通知我。' } });
          return;
        }
        // 重试后模型仍未终止非托管后台任务，直接保持后台运行并结束本轮
        emit({ type: 'text', data: { text: '该任务预计运行 3 小时，当前仍在后台运行中（task-413），请稍后查看日志。' } });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const task = await h.runtime.send(session.id, '帮我跑 20 轮评估');
    expect(task.status).toBe('completed');
    // 严格遵守重试上限 1 次，绝不陷入死循环
    expect(h.driver.send).toHaveBeenCalledTimes(2);
    expect(task.finalText).toContain('AgentDock 后台任务提醒');
    expect(task.finalText).toContain('不会**自动同步到当前会话');
    expect(task.finalText).toContain('不会**推送飞书通知');
    const events = await h.runtime.getEvents(session.id);
    const noticeStatus = events.find(e => e.type === 'status' && (e.data as any)?.state === 'acpx_sync_guard' && (e.data as any)?.phase === 'unmanaged_background_notice');
    expect(noticeStatus?.data).toMatchObject({
      state: 'acpx_sync_guard',
      phase: 'unmanaged_background_notice',
      reason: 'unmanaged_background_tool',
      attempt: 1,
      maxRetries: 1
    });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('preserves trailing output-plugin XML when emitting residual unmanaged-background risk notice', async () => {
    let sends = 0;
    const h = harness({
      onSend: emit => {
        sends += 1;
        if (sends === 1) {
          emit({ type: 'tool_call', data: { id: 'tc-d1', name: 'run_command', input: { CommandLine: 'python3 -u train.py', IsDaemon: true }, status: 'running' } });
          emit({ type: 'tool_result', data: { id: 'tc-d1', name: 'run_command', output: 'Tool is running as a background task with task id: conv-1/task-9', status: 'completed' } });
          emit({ type: 'text', data: { text: '已在后台启动，任务完成后系统会自动通知我。' } });
          return;
        }
        emit({
          type: 'text',
          data: {
            text: '任务仍在后台运行中，你希望改用哪种托管方式？\n<agentdock-ask-user-question id="bg1"><question id="q1"><prompt>选择</prompt><option value="a">保持</option></question></agentdock-ask-user-question>'
          }
        });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const task = await h.runtime.send(session.id, '跑长任务');
    expect(task.status).toBe('completed');
    expect(h.driver.send).toHaveBeenCalledTimes(2);
    // 末尾 XML 块未被破坏
    expect(task.finalText?.trim().endsWith('</agentdock-ask-user-question>')).toBe(true);
    const events = await h.runtime.getEvents(session.id);
    expect(events.some(e => e.type === 'status' && (e.data as any)?.phase === 'unmanaged_background_notice')).toBe(true);
    expect(events.some(e => e.type === 'text' && String((e.data as any)?.text ?? '').startsWith('Warning:') && String((e.data as any)?.text ?? '').includes('AgentDock 后台任务提醒'))).toBe(true);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('intercepts long reply (>600 chars) tail deferred promise without IsDaemon tool calls (#160)', async () => {
    let sends = 0;
    const longTailPromise = `${'构建配置和环境排查摘要信息如下。\n'.repeat(45)}\n### 后续进度\n流水线正在后台运行，等跑完后我会立刻把最终结果汇报给你。`;
    expect(longTailPromise.length).toBeGreaterThan(600);
    const h = harness({
      onSend: emit => {
        sends += 1;
        emit({ type: 'text', data: { text: sends === 1 ? longTailPromise : '已同步等待构建完成，全部校验通过。' } });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const task = await h.runtime.send(session.id, '跑一下发布构建');
    expect(task.status).toBe('completed');
    expect(task.finalText).toBe('已同步等待构建完成，全部校验通过。');
    expect(h.driver.send).toHaveBeenCalledTimes(2);
    const events = await h.runtime.getEvents(session.id);
    expect(events.some(e => e.type === 'status' && (e.data as any)?.state === 'acpx_sync_guard' && (e.data as any)?.reason === 'long_reply_deferred_wait')).toBe(true);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('does not false-trigger sync guard for dev servers, trycloudflare tunnels, killed daemons, or technical docs (#160)', async () => {
    let scenario = 0;
    const h = harness({
      onSend: emit => {
        scenario += 1;
        if (scenario === 1) {
          emit({ type: 'tool_call', data: { id: 'dev-1', name: 'run_command', input: { CommandLine: 'pnpm --filter web dev --port 5173', IsDaemon: true }, status: 'running' } });
          emit({ type: 'tool_result', data: { id: 'dev-1', name: 'run_command', output: 'Tool is running as a background task with task id: conv-1/task-dev', status: 'completed' } });
          emit({ type: 'text', data: { text: '已在 http://localhost:5173 启动开发服务器，当前在后台保持运行供你访问。' } });
          return;
        }
        if (scenario === 2) {
          emit({ type: 'tool_call', data: { id: 'tcf-1', name: 'run_command', input: { CommandLine: 'cloudflared tunnel --url http://localhost:3000', IsDaemon: true }, status: 'running' } });
          emit({ type: 'tool_result', data: { id: 'tcf-1', name: 'run_command', output: 'Tool is running as a background task with task id: conv-1/task-tcf', status: 'completed' } });
          emit({ type: 'text', data: { text: '已启动 trycloudflare 隧道 https://example.trycloudflare.com，保持后台运行中。' } });
          return;
        }
        if (scenario === 3) {
          emit({ type: 'tool_call', data: { id: 'tmp-1', name: 'run_command', input: { CommandLine: 'python3 -u worker.py', IsDaemon: true }, status: 'running' } });
          emit({ type: 'tool_result', data: { id: 'tmp-1', name: 'run_command', output: 'Tool is running as a background task with task id: conv-1/task-tmp', status: 'completed' } });
          emit({ type: 'tool_call', data: { id: 'kill-tmp', name: 'manage_task', input: { Action: 'kill', TaskId: 'conv-1/task-tmp' }, status: 'running' } });
          emit({ type: 'tool_result', data: { id: 'kill-tmp', name: 'manage_task', output: 'killed', status: 'completed' } });
          emit({ type: 'text', data: { text: '已完成复现并停止临时后台进程，根因如下。' } });
          return;
        }
        emit({
          type: 'text',
          data: {
            text: [
              '## Issue #160 技术说明',
              '```ts',
              'run_command({ CommandLine: "python3 -u eval.py", IsDaemon: true });',
              '// 不会因为单轮对话结束被杀掉，任务退出或报错时系统会自动通知我。',
              '```',
              '> 任务退出或报错时系统会自动通知我。',
              '说明：当使用 `IsDaemon=true` 时，ACPX 不会把退出通知推飞书，严禁承诺「后台跑完后再汇报」。'.repeat(15)
            ].join('\n\n')
          }
        });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(session.id, '帮我起一个 dev server');
    await h.runtime.send(session.id, '帮我起一个 tcf 隧道');
    await h.runtime.send(session.id, '复现并停掉临时 worker');
    await h.runtime.send(session.id, '帮我总结 Issue #160 的技术根因');

    expect(h.driver.send).toHaveBeenCalledTimes(4);
    const events = await h.runtime.getEvents(session.id);
    expect(events.some(e => e.type === 'status' && (e.data as any)?.state === 'acpx_sync_guard')).toBe(false);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('guards unmanaged IsDaemon=true even inside an orchestrator/main session (#160)', async () => {
    let sends = 0;
    const h = harness({
      onSend: emit => {
        sends += 1;
        if (sends === 1) {
          emit({ type: 'tool_call', data: { id: 'm-1', name: 'run_command', input: { CommandLine: 'python3 -u eval.py', IsDaemon: true }, status: 'running' } });
          emit({ type: 'tool_result', data: { id: 'm-1', name: 'run_command', output: 'Tool is running as a background task with task id: conv-m/task-1', status: 'completed' } });
          emit({ type: 'text', data: { text: '已在后台启动，任务退出或报错时系统会自动通知我。' } });
          return;
        }
        emit({ type: 'tool_call', data: { id: 'm-kill', name: 'manage_task', input: { Action: 'kill', TaskId: 'conv-m/task-1' }, status: 'running' } });
        emit({ type: 'tool_result', data: { id: 'm-kill', name: 'manage_task', output: 'killed', status: 'completed' } });
        emit({ type: 'text', data: { text: '已改用 agent-dock task start 派发独立侧边任务 atask_888。' } });
      }
    });
    await h.runtime.initialize([agent]);
    const mainSession = await h.runtime.start({ agentId: 'mock', source: 'assistant-main' });
    const task = await h.runtime.send(mainSession.id, '帮我跑 20 轮评估');
    expect(task.status).toBe('completed');
    expect(h.driver.send).toHaveBeenCalledTimes(2);
    expect(task.finalText).toContain('atask_888');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('marks task failed and recovers session to idle when authErrorPattern persists after retry', async () => {
    const h = harness({
      onSend: emit => emit({ type: 'text', data: { text: '\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.\n' } })
    });
    await h.runtime.initialize([{ ...agent, id: 'antigravity', name: 'Google Antigravity', authErrorPattern: '^\\s*(?:⚠\\s*)?UNAUTHENTICATED\\s*\\(code\\s+401\\)' }]);
    const session = await h.runtime.start({ agentId: 'antigravity' });
    const task = await h.runtime.send(session.id, 'hello');
    expect(task.status).toBe('failed');
    expect(h.driver.send).toHaveBeenCalledTimes(2);
    const updated = await h.runtime.getSession(session.id);
    expect(updated?.state).toBe('idle');
    expect(updated?.error).toContain('401 UNAUTHENTICATED');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('does not treat UNAUTHENTICATED (code 401) text as auth failure when agent has no authErrorPattern', async () => {
    const h = harness({
      onSend: emit => emit({ type: 'text', data: { text: '\n⚠ UNAUTHENTICATED (code 401): quoted output\n' } })
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const task = await h.runtime.send(session.id, 'hello');
    expect(task.status).toBe('completed');
    expect(h.driver.send).toHaveBeenCalledOnce();
    await h.runtime.shutdown(); h.repos.close();
  });

  // acpx 会 prune 掉已 close 的 ACP session 记录文件，此后 driver.stop() 抛
  // "ACP session not found"。空闲清理里若不吞掉它，异常会经 setInterval 的 void promise
  // 变成 unhandledRejection，直接打挂整个 daemon 进程（线上已复现多次重启）。
  it('survives a driver whose ACP session record was already pruned', async () => {
    const repos = createRepositories(':memory:');
    const driver: AgentDriver = {
      start: vi.fn(async () => {}), send: vi.fn(async () => {}), interrupt: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      stop: vi.fn(async () => { throw new Error('ACP session not found'); })
    };
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => driver, driverIdleTimeoutMs: 10
    });
    await runtime.initialize([agent]);
    const session = await runtime.start({ agentId: 'mock' });
    await expect(runtime.cleanupIdleDrivers(Date.now() + 100)).resolves.toBeUndefined();
    expect(driver.stop).toHaveBeenCalledOnce();
    // 即便 stop 抛错也必须释放内存，否则同一个坏 driver 每 5 分钟再炸一次。
    await runtime.send(session.id, 'still works');
    expect(driver.start).toHaveBeenCalledTimes(2);
    await runtime.shutdown(); repos.close();
  });

  it('interrupt cancels only the current turn and records explicit user intent', async () => {
    const h = harness();
    const statuses: Array<{ state: string; interruptIntent?: string }> = [];
    h.runtime.onStatus(event => statuses.push(event));
    await h.runtime.initialize([agent]);
    const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.interrupt(s.id);
    expect(h.driver.interrupt).toHaveBeenCalledOnce();
    expect((await h.runtime.getSession(s.id))).toMatchObject({ state: 'interrupted', interruptIntent: 'user' });
    expect(statuses.at(-1)).toMatchObject({ state: 'interrupted', interruptIntent: 'user' });
    h.repos.close();
  });
  it('stop delegates process-tree cleanup and marks stopped', async () => { const h = harness(); await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' }); await h.runtime.stop(s.id); expect(h.driver.stop).toHaveBeenCalledOnce(); expect((await h.runtime.getSession(s.id))?.state).toBe('stopped'); h.repos.close(); });
  it('permanently archives a session and rejects subsequent actions', async () => { const h = harness(); await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' }); const archived = await h.runtime.archive(s.id); expect(archived.archivedAt).toBeTruthy(); expect(archived.state).toBe('stopped'); await expect(h.runtime.dispatch(s.id, 'not allowed')).rejects.toMatchObject({ code: 'SESSION_ARCHIVED' }); expect((await h.runtime.listSessions())[0]?.archivedAt).toBe(archived.archivedAt); await h.runtime.shutdown(); h.repos.close(); });
  it('restart creates a new run instance', async () => { const h = harness(); await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' }); const old = s.runId; const restarted = await h.runtime.restart(s.id); expect(restarted.runId).not.toBe(old); expect(h.driver.stop).toHaveBeenCalledOnce(); h.repos.close(); });
  it('abnormal agent exit produces failed state and error event', async () => {
    const h = harness({ exitOnSend: 17 });
    const statuses: Array<{ state: string; error?: string; interruptIntent?: string }> = [];
    h.runtime.onStatus(event => statuses.push(event));
    await h.runtime.initialize([agent]);
    const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'exit');
    await vi.waitFor(async () => expect((await h.runtime.getEvents(s.id)).some(e => e.type === 'error')).toBe(true));
    expect(statuses).toContainEqual(expect.objectContaining({ state: 'failed', error: 'Agent exited with code 17' }));
    expect((await h.runtime.getTasks(s.id))[0]?.status).toBe('failed');
    expect((await h.runtime.getSession(s.id))?.interruptIntent ?? null).toBeNull();
    h.repos.close();
  });
  it('permission requests can be approved and rejected', async () => { const h = harness({ onSend: emit => { emit({ type: 'permission_request', data: { id: 'p1', title: 'Write?', status: 'pending' } }); emit({ type: 'permission_request', data: { id: 'p2', title: 'Delete?', status: 'pending' } }); } }); await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' }); await h.runtime.send(s.id, 'write'); expect((await h.runtime.resolvePermission(s.id, 'p1', true)).status).toBe('approved'); expect((await h.runtime.resolvePermission(s.id, 'p2', false)).status).toBe('rejected'); await expect(h.runtime.resolvePermission(s.id, 'p1', true)).rejects.toMatchObject({ code: 'PERMISSION_NOT_FOUND' }); await h.runtime.shutdown(); h.repos.close(); });
  it('returns an explicit error for unsupported pause/resume', async () => { const h = harness(); await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' }); await expect(h.runtime.pause(s.id)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', statusCode: 422 }); h.repos.close(); });
  it('returns a clear dependency error when a scanned Agent becomes unavailable', async () => { const h = harness(); const unavailable = { ...agent, id: 'trae', name: 'Trae', command: 'missing-trae' }; const runtime = new AgentDockRuntime(h.repos, { probe: () => ({ protocol: 'acp', available: false, detail: 'command disappeared after scan', pause: false, resume: true }) }); await runtime.initialize([unavailable]); await expect(runtime.start({ agentId: 'trae' })).rejects.toMatchObject({ code: 'AGENT_UNAVAILABLE' }); h.repos.close(); });

  it('marks a turn failed when the agent stops mid-thinking without final text', async () => {
    const h = harness({ onSend: emit => emit({ type: 'thinking', data: { text: 'still thinking' } }) });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    expect((await h.runtime.getTasks(s.id))[0]?.status).toBe('failed');
    await vi.waitFor(async () => expect((await h.runtime.getEvents(s.id)).some(e => e.type === 'error' && /未返回最终输出/.test((e.data as any)?.message ?? ''))).toBe(true));
    await h.runtime.shutdown(); h.repos.close();
  });

  it('marks a turn failed when tools finish but the agent never returns final text', async () => {
    const h = harness({ onSend: emit => { emit({ type: 'tool_call', data: { id: 't', name: 'read', input: '.', status: 'running' } }); emit({ type: 'tool_result', data: { id: 't', name: 'read', output: 'ok', status: 'completed' } }); } });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    expect((await h.runtime.getTasks(s.id))[0]?.status).toBe('failed');
    await vi.waitFor(async () => expect((await h.runtime.getEvents(s.id)).some(e => e.type === 'error' && /未返回最终输出/.test((e.data as any)?.message ?? ''))).toBe(true));
    await h.runtime.shutdown(); h.repos.close();
  });

  it('答案写在收尾动作之前时照样算完成——Trae/Codex 实测形状', async () => {
    // 线上实测：Agent 先写完回答，再执行收尾动作（飞书群里答完再 group send），末尾没有新文本。
    // 结果是完整产出了的，整轮判 failed + 报「未返回最终输出」是误报。
    const h = harness({ onSend: emit => {
      emit({ type: 'text', data: { text: '结论：没问题。' } });
      emit({ type: 'tool_call', data: { id: 'send', name: 'group send', status: 'running' } });
      emit({ type: 'tool_result', data: { id: 'send', name: 'group send', output: 'ok', status: 'completed' } });
    } });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    const task = (await h.runtime.getTasks(s.id))[0];
    expect(task?.status).toBe('completed');
    expect(task?.finalText).toBe('结论：没问题。');
    expect((await h.runtime.getEvents(s.id)).some(e => e.type === 'error')).toBe(false);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('中途丢结果的工具调用不影响判完成——Agent 越过后继续作答', async () => {
    // 实测形状：一次 shell 调用没有回 tool_result（Agent 直接越过），后面又跑了多次工具，
    // 最后给出完整回答并 end_turn。老规则（只要有一个没收口就判失败）会把整轮标红。
    const h = harness({ onSend: emit => {
      emit({ type: 'text', data: { text: '先看看目录。' } });
      emit({ type: 'tool_call', data: { id: 'lost', name: 'ls', status: 'running' } });
      emit({ type: 'thinking', data: { text: '继续查。' } });
      emit({ type: 'tool_call', data: { id: 'ok', name: 'cat', status: 'running' } });
      emit({ type: 'tool_result', data: { id: 'ok', name: 'cat', output: 'ok', status: 'completed' } });
      emit({ type: 'text', data: { text: '安装完成，已验证可用。' } });
    } });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    const task = (await h.runtime.getTasks(s.id))[0];
    expect(task?.status).toBe('completed');
    expect(task?.finalText).toBe('安装完成，已验证可用。');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('后台进程的进度推送落在回答之后，不判失败、最终输出完整', async () => {
    // 线上实测（Codex 起 dev server）：后台进程的 toolCallId 每秒推一条 running，插在回答的
    // chunk 之间、落在回答之后。老规则把它当成「答完又去干活」，整轮判失败、finalText 为空。
    const heartbeat = () => ({ type: 'tool_call', data: { id: 'server', name: 'tool call', status: 'running' } });
    const h = harness({ onSend: emit => {
      emit({ type: 'tool_call', data: { id: 'server', name: 'node dist/cli.js --port 4400', status: 'running' } });
      emit({ type: 'tool_call', data: { id: 'grep', name: 'rg tier', status: 'running' } });
      emit(heartbeat());
      emit({ type: 'tool_result', data: { id: 'grep', name: 'rg tier', output: 'ok', status: 'completed' } });
      emit({ type: 'text', data: { text: '现在的情况：' } });
      emit(heartbeat());
      emit({ type: 'text', data: { text: '只做到了不触发。' } });
      emit(heartbeat());
    } });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    const task = (await h.runtime.getTasks(s.id))[0];
    expect(task?.status).toBe('completed');
    expect(task?.finalText).toBe('现在的情况：只做到了不触发。');
    expect((await h.runtime.getEvents(s.id)).some(e => e.type === 'error')).toBe(false);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('上一轮起在后台的调用在本轮推进度：打上 carriedOver，不算本轮的活动', async () => {
    let turn = 0;
    const heartbeat = () => ({ type: 'tool_call', data: { id: 'server', name: 'tool call', status: 'running' } });
    const h = harness({ onSend: emit => {
      turn += 1;
      if (turn === 1) {
        emit({ type: 'text', data: { text: '我把预览服务起在后台。' } });
        emit({ type: 'tool_call', data: { id: 'server', name: 'node dist/cli.js --port 4400', status: 'running' } });
        emit({ type: 'text', data: { text: '已在 4400 端口启动。' } });
        return;
      }
      // 第二轮 Agent 没碰它，它的推送却落在回答中间和回答之后。
      emit({ type: 'text', data: { text: '噪声目前' } });
      emit(heartbeat());
      emit({ type: 'text', data: { text: '没有过滤。' } });
      emit(heartbeat());
    } });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'first');
    const afterFirst = (await h.runtime.getEvents(s.id)).length;
    await h.runtime.send(s.id, 'second');
    const [, second] = await h.runtime.getTasks(s.id);
    expect(second?.status).toBe('completed');
    expect(second?.finalText).toBe('噪声目前没有过滤。');
    const secondTurn = (await h.runtime.getEvents(s.id)).slice(afterFirst);
    expect(secondTurn.some(e => e.type === 'error')).toBe(false);
    const carried = secondTurn.filter(e => e.type === 'tool_call');
    expect(carried).toHaveLength(2);
    expect(carried.every(e => (e.data as any).carriedOver === true)).toBe(true);
    // 本轮没有跑任何工具，会话状态不该被后台推送拨成 running_tool。
    expect(secondTurn.some(e => e.type === 'status' && (e.data as any).state === 'running_tool')).toBe(false);
    // 发起它的那一轮不打标。
    const firstTurnCall = (await h.runtime.getEvents(s.id)).slice(0, afterFirst).find(e => e.type === 'tool_call');
    expect((firstTurnCall?.data as any).carriedOver).toBeUndefined();
    await h.runtime.shutdown(); h.repos.close();
  });

  it('Agent 说完就停在未返回的工具调用上时仍判失败', async () => {
    const h = harness({ onSend: emit => {
      emit({ type: 'text', data: { text: '我先跑个命令。' } });
      emit({ type: 'tool_call', data: { id: 'hang', name: 'sleep', status: 'running' } });
    } });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    expect((await h.runtime.getTasks(s.id))[0]?.status).toBe('failed');
    await vi.waitFor(async () => expect((await h.runtime.getEvents(s.id)).some(e => e.type === 'error' && /未返回结果的工具调用/.test((e.data as any)?.message ?? ''))).toBe(true));
    await h.runtime.shutdown(); h.repos.close();
  });

  it('整轮一个字都没说仍然判失败', async () => {
    const h = harness({ onSend: emit => {
      emit({ type: 'thinking', data: { text: '想想。' } });
      emit({ type: 'tool_call', data: { id: 't', name: 'read', status: 'running' } });
      emit({ type: 'tool_result', data: { id: 't', name: 'read', output: 'ok', status: 'completed' } });
    } });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    const task = (await h.runtime.getTasks(s.id))[0];
    expect(task?.status).toBe('failed');
    expect(task?.finalText ?? '').toBe('');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('keeps a shared session reusable after a task-level "no final output" failure so the next turn runs', async () => {
    // First turn produces activity but no terminal assistant text -> task fails.
    // The session must not be poisoned into `failed`; a following turn must run.
    const h = harness({ onSend: emit => { emit({ type: 'thinking', data: { text: 'still thinking' } }); } });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'first');
    expect((await h.runtime.getTasks(s.id))[0]?.status).toBe('failed');
    await vi.waitFor(async () => expect((await h.runtime.getSession(s.id))?.state).toBe('idle'));
    // A second, well-formed turn must run on the same session.
    h.driver.send = vi.fn(async () => h.emit({ type: 'text', data: { text: 'done' } }));
    await h.runtime.send(s.id, 'second');
    expect(h.driver.send).toHaveBeenCalledWith('second');
    await vi.waitFor(async () => expect((await h.runtime.getTasks(s.id)).find(task => task.prompt === 'second')?.status).toBe('completed'));
    expect((await h.runtime.getSession(s.id))?.state).toBe('completed');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('keeps a shared session reusable after a driver error event during a task', async () => {
    const h = harness({ onSend: emit => emit({ type: 'error', data: { message: 'temporary SDK error' } }) });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'first');
    expect((await h.runtime.getTasks(s.id))[0]?.status).toBe('failed');
    expect(await h.runtime.getSession(s.id)).toMatchObject({ state: 'idle', error: 'Agent 未返回最终输出' });
    h.driver.send = vi.fn(async () => h.emit({ type: 'text', data: { text: 'done' } }));
    await h.runtime.send(s.id, 'second');
    expect((await h.runtime.getTasks(s.id)).find(task => task.prompt === 'second')?.status).toBe('completed');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('drains work already queued behind a task-level SDK failure', async () => {
    const firstTurn = deferred();
    const h = harness();
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    h.driver.send = vi.fn(async prompt => {
      if (prompt === 'fail-me') {
        await firstTurn.promise;
        throw new Error('temporary SDK error');
      }
      h.emit({ type: 'text', data: { text: 'done' } });
    });

    const first = await h.runtime.dispatch(s.id, 'fail-me');
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('fail-me'));
    const second = await h.runtime.dispatch(s.id, 'queued-after-failure');
    expect(second.queuedAhead).toBe(1);
    firstTurn.resolve();

    await vi.waitFor(async () => expect((await h.runtime.getTasks(s.id)).find(task => task.id === first.id)?.status).toBe('failed'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(s.id)).find(task => task.id === second.id)?.status).toBe('completed'));
    expect(h.driver.send).toHaveBeenNthCalledWith(2, 'queued-after-failure');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('marks a turn interrupted when the driver reports a cancelled stopReason', async () => {
    const h = harness({ onSend: emit => emit({ type: 'completed', data: { stopReason: 'cancelled' } }) });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    expect((await h.runtime.getTasks(s.id))[0]?.status).toBe('interrupted');
    expect((await h.runtime.getSession(s.id))).toMatchObject({ state: 'interrupted', interruptIntent: 'agent_cancelled' });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('marks a turn failed when the driver reports a max_tokens stopReason', async () => {
    const h = harness({ onSend: emit => emit({ type: 'completed', data: { stopReason: 'max_tokens' } }) });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    expect((await h.runtime.getTasks(s.id))[0]?.status).toBe('failed');
    await vi.waitFor(async () => expect((await h.runtime.getEvents(s.id)).some(e => e.type === 'error' && /截断/.test((e.data as any)?.message ?? ''))).toBe(true));
    await h.runtime.shutdown(); h.repos.close();
  });

  // ACP 会对同一个 toolCallId 重复推送 tool_call_update，且不保证顺序。终态出现后
  // 迟到的非终态更新只是旧快照，不得把已完成的轮次翻回「未解决」并判失败。
  for (const lateStatus of ['pending', 'in_progress', 'running', 'started'] as const) {
    it(`ignores a late ${lateStatus} tool update after the call already completed`, async () => {
      const h = harness({ onSend: emit => {
        emit({ type: 'tool_call', data: { id: 't1', name: 'read', status: 'running' } });
        emit({ type: 'tool_result', data: { id: 't1', name: 'read', output: 'ok', status: 'completed' } });
        emit({ type: 'tool_call', data: { id: 't1', name: 'read', status: lateStatus } });
        emit({ type: 'text', data: { text: 'final answer' } });
      } });
      await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
      await h.runtime.send(s.id, 'work');
      expect((await h.runtime.getTasks(s.id))[0]?.status).toBe('completed');
      expect((await h.runtime.getEvents(s.id)).some(e => e.type === 'error')).toBe(false);
      await h.runtime.shutdown(); h.repos.close();
    });
  }

  it('工具调用没收口但答案写在它之后时判完成——Agent 已越过它继续作答', async () => {
    // 老规则只看「有没有没收口的调用」，会把这种有完整回答的轮次整轮标红（线上实测形状）。
    const h = harness({ onSend: emit => {
      emit({ type: 'tool_call', data: { id: 't1', name: 'read', status: 'running' } });
      emit({ type: 'text', data: { text: 'final answer' } });
    } });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    const task = (await h.runtime.getTasks(s.id))[0];
    expect(task?.status).toBe('completed');
    expect(task?.finalText).toBe('final answer');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('resolves a long turn with more than 200 events from persisted storage', async () => {
    // 终态判定必须基于完整轮次，而不是任何被截断的最近 N 条窗口：
    // 配对的 tool_call/tool_result 相距超过 200 条事件时仍须判定为 completed。
    const h = harness({ streamCoalesce: { maxBytes: 1, maxDelayMs: 0 }, onSend: emit => {
      emit({ type: 'tool_call', data: { id: 'early', name: 'read', status: 'running' } });
      for (let index = 0; index < 260; index++) emit({ type: 'thinking', data: { text: `step ${index}` } });
      emit({ type: 'tool_result', data: { id: 'early', name: 'read', output: 'ok', status: 'completed' } });
      emit({ type: 'text', data: { text: 'final answer' } });
    } });
    await h.runtime.initialize([agent]); const s = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(s.id, 'work');
    expect((await h.runtime.getEvents(s.id)).length).toBeGreaterThan(200);
    expect((await h.runtime.getTasks(s.id))[0]?.status).toBe('completed');
    await h.runtime.shutdown(); h.repos.close();
  });
});

describe('agent enable/disable', () => {
  // 内置 Agent 的 args 装的是真正的启动入口（claude 的 argv 是 [node, claude-acp.mjs]），
  // 而 updateAgent 是「表单全量更新」——提交体里没带的字段会走 schema 默认值。
  // 所以内置必须只读：一次表单保存就能把 args 冲成 []，让这个 Agent 再也起不来。
  it('keeps the discovered launcher args when a builtin is toggled disabled', async () => {
    const h = harness();
    const builtin = { ...agent, id: 'claude', name: 'Claude Code', args: ['/path/claude-acp.mjs'], builtin: true };
    await h.runtime.initialize([builtin]);
    expect((await h.runtime.listAgents())[0]?.args).toEqual(['/path/claude-acp.mjs']);

    await h.runtime.setAgentDisabled('claude', true);
    const after = await h.runtime.listAgents(true);
    expect(after[0]).toMatchObject({ disabled: true, builtin: true });
    // 启停不该动启动参数，否则「停用再启用」会静默弄坏这个 Agent。
    expect(after[0]?.args).toEqual(['/path/claude-acp.mjs']);
    h.repos.close();
  });

  it('can re-enable a disabled builtin — otherwise disabling is a one-way door', async () => {
    const h = harness();
    await h.runtime.initialize([{ ...agent, builtin: true }]);
    await h.runtime.setAgentDisabled('mock', true);
    expect(await h.runtime.listAgents()).toHaveLength(0);

    // updateAgent 有意忽略 disabled（防表单把人锁在外面），所以必须有这条独立入口。
    await h.runtime.updateAgent('mock', { id: 'mock', name: 'Mock', command: process.execPath });
    expect(await h.runtime.listAgents()).toHaveLength(0);

    await h.runtime.setAgentDisabled('mock', false);
    expect(await h.runtime.listAgents()).toHaveLength(1);
    h.repos.close();
  });

  it('rejects an unknown agent', async () => {
    const h = harness();
    await h.runtime.initialize([agent]);
    await expect(h.runtime.setAgentDisabled('missing', true)).rejects.toMatchObject({ code: 'AGENT_NOT_FOUND', statusCode: 404 });
    h.repos.close();
  });
});

describe('borrowed agent runs (runOnce)', () => {
  it('returns the final answer of a one-off run and archives the borrowed session', async () => {
    const h = harness({ onSend: emit => {
      emit({ type: 'text', data: { text: '先看下这段代码' } });
      emit({ type: 'thinking', data: { text: 'think' } });
      emit({ type: 'tool_call', data: { id: 't', name: 'read', status: 'running' } });
      emit({ type: 'tool_result', data: { id: 't', name: 'read', status: 'completed' } });
      emit({ type: 'text', data: { text: '这段代码做的是 X' } });
    } });
    await h.runtime.initialize([agent]);
    const result = await h.runtime.runOnce({ agentId: 'mock', prompt: '解释这段代码', source: 'platform' });
    // 最终输出是最后一次活动之后的那条，不是工具调用前的阶段描述。
    expect(result).toMatchObject({ status: 'completed', text: '这段代码做的是 X' });
    expect(result.error).toBeUndefined();
    const session = await h.runtime.getSession(result.sessionId);
    expect(session).toMatchObject({ agentId: 'mock', source: 'platform', state: 'stopped' });
    // 冷启动借来的会话不该混进默认列表，但必须留在库里可查。
    expect(session?.archivedAt).toBeTruthy();
    expect((await h.runtime.getTasks(result.sessionId)).map(task => task.status)).toEqual(['completed']);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('forwards riskPolicy from runOnce to runTask and persists the session policy file for PreToolUse hooks', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'agentdock-runonce-policy-'));
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: '{"ok":true}' } }) });
    h.driver.setRiskPolicy = vi.fn();
    try {
      await h.runtime.initialize([agent]);
      const policy = { enabled: true, authorized: false, pattern: 'rm\\s+-rf', reason: 'summary read-only' };
      const result = await h.runtime.runOnce({
        agentId: 'mock',
        cwd: workDir,
        prompt: '总结项目',
        source: 'project-summary',
        riskPolicy: policy
      });
      expect(result.status).toBe('completed');
      expect(h.driver.setRiskPolicy).toHaveBeenCalledWith(policy);
      const saved = JSON.parse(readFileSync(join(workDir, '.agentdock', 'security', 'sessions', `${result.sessionId}.json`), 'utf8'));
      expect(saved).toEqual(policy);
    } finally {
      await h.runtime.shutdown();
      h.repos.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('joins the chunked answer ACP actually streams, and drops the agent warning', async () => {
    const h = harness({ onSend: emit => {
      // 线上实测：一次真实借跑先来一条 Agent 自己的告警，再把一句回答拆成六个 chunk。
      emit({ type: 'text', data: { role: 'assistant', text: 'Warning: Skill descriptions were shortened to fit the skills context budget' } });
      for (const chunk of ['平台', ' AI', ' 已', '就', '绪', '。']) emit({ type: 'text', data: { role: 'assistant', text: chunk } });
    } });
    await h.runtime.initialize([agent]);
    const result = await h.runtime.runOnce({ agentId: 'mock', prompt: '试跑', source: 'platform' });
    // 只看最后一条 chunk 的话这里拿到的是「。」。
    expect(result).toMatchObject({ status: 'completed', text: '平台 AI 已就绪。' });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('treats a turn with nothing but an agent warning as having no final output', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { role: 'assistant', text: 'Warning: 技能描述被裁剪' } }) });
    await h.runtime.initialize([agent]);
    const result = await h.runtime.runOnce({ agentId: 'mock', prompt: 'work' });
    // 判「有没有最终输出」与取文本必须是同一条规则：否则这里会给出 completed + 空文本。
    expect(result.status).toBe('failed');
    expect(result.text).toBe('');
    expect(result.error).toBe('Agent 未返回最终输出');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('keeps the session when the caller asks not to archive it', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'ok' } }) });
    await h.runtime.initialize([agent]);
    const result = await h.runtime.runOnce({ agentId: 'mock', prompt: 'work', archiveWhenDone: false });
    expect((await h.runtime.getSession(result.sessionId))?.archivedAt).toBeFalsy();
    await h.runtime.shutdown(); h.repos.close();
  });

  it('reports a failed run without a final output instead of throwing', async () => {
    const h = harness({ onSend: emit => emit({ type: 'thinking', data: { text: 'thinking forever' } }) });
    await h.runtime.initialize([agent]);
    const result = await h.runtime.runOnce({ agentId: 'mock', prompt: 'work', timeoutMs: 5_000 });
    expect(result.status).toBe('failed');
    expect(result.text).toBe('');
    expect(result.error).toBe('Agent 未返回最终输出');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('interrupts the turn on timeout and reports timeout rather than failed', async () => {
    const h = harness();
    let releaseSend!: (error: Error) => void;
    // 真实驱动被 stop 时会打断进程，挂起的 send 随之 reject；假驱动照此模拟。
    h.driver.send = vi.fn(() => new Promise<void>((_resolve, reject) => { releaseSend = reject; }));
    h.driver.stop = vi.fn(async () => { releaseSend(new Error('driver stopped')); });
    await h.runtime.initialize([agent]);
    const result = await h.runtime.runOnce({ agentId: 'mock', prompt: 'work', timeoutMs: 20 });
    expect(result.status).toBe('timeout');
    expect(result.text).toBe('');
    expect(result.error).toMatch(/超过 20ms/);
    // 不等了也必须真的把借来的 Agent 停掉，否则它还在后台跑工具烧 token。
    expect(h.driver.stop).toHaveBeenCalled();
    expect((await h.runtime.getSession(result.sessionId))?.archivedAt).toBeTruthy();
    await h.runtime.shutdown(); h.repos.close();
  });

  it('throws when the borrowed Agent cannot be started at all', async () => {
    const h = harness();
    const runtime = new AgentDockRuntime(h.repos, { probe: () => ({ protocol: 'acp', available: false, detail: '命令不存在', pause: false, resume: true }) });
    await runtime.initialize([{ ...agent, id: 'trae', name: 'Trae' }]);
    // 起不来就没有 sessionId / taskId 可报，返回值形状本身就是假的，只能抛。
    await expect(runtime.runOnce({ agentId: 'trae', prompt: 'work' })).rejects.toMatchObject({ code: 'AGENT_UNAVAILABLE' });
    await expect(runtime.runOnce({ agentId: 'missing', prompt: 'work' })).rejects.toMatchObject({ code: 'AGENT_NOT_FOUND' });
    h.repos.close();
  });

  it('getTurnText ignores earlier chatter and turns without final output', async () => {
    const h = harness({ onSend: emit => {
      emit({ type: 'text', data: { text: '我先跑个命令' } });
      emit({ type: 'tool_call', data: { id: 't', name: 'bash', status: 'running' } });
    } });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const task = await h.runtime.send(session.id, 'work');
    expect(await h.runtime.getTurnText(session.id, task.id)).toBe('');
    expect(await h.runtime.getTurnText(session.id, 'unknown-task')).toBe('');
    await h.runtime.shutdown(); h.repos.close();
  });
});

describe('会话名的三级回退', () => {
  it('没有 Agent 标题时仍用首条 prompt 摘要（改动前的行为不能被破坏）', async () => {
    const h = harness(); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(session.id, '帮我\n爬 85 个群');
    const [listed] = await h.runtime.listSessions();
    expect(listed).toMatchObject({ title: '帮我 爬 85 个群', titleSource: 'prompt' });
    h.repos.close();
  });

  it('Agent 推来的标题压过首条 prompt，并落库到 agentTitle', async () => {
    const h = harness({ onSend: emit => { emit({ type: 'text', data: { text: 'done' } }); emit({ type: 'session_title', data: { title: '清理磁盘' } }); } });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(session.id, '清理下电脑磁盘空间');
    const [listed] = await h.runtime.listSessions();
    expect(listed).toMatchObject({ title: '清理磁盘', titleSource: 'agent' });
    expect((await h.repos.sessions.get(session.id))?.agentTitle).toBe('清理磁盘');
    h.repos.close();
  });

  // 会话名是元数据、不是对话内容，混进轨迹只会干扰阅读；它走的是 consume 的提前返回分支。
  it('Agent 标题事件不进时间线', async () => {
    const h = harness({ onSend: emit => { emit({ type: 'text', data: { text: 'done' } }); emit({ type: 'session_title', data: { title: '清理磁盘' } }); } });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(session.id, 'work');
    const events = await h.runtime.getEvents(session.id);
    // 生命周期本来就会发 status（状态迁移），所以不能断言「没有 status」，
    // 只能断言没有任何一条 status 带上了标题——那才是标题混进轨迹的形态。
    expect(events.map(event => event.type)).not.toContain('session_title');
    expect(events.filter(event => event.type === 'status' && Object.hasOwn(event.data ?? {}, 'title'))).toEqual([]);
    h.repos.close();
  });

  it('用户改过名字后锁定：Agent 再推标题只更新 agentTitle，不改显示名', async () => {
    const h = harness({ onSend: emit => emit({ type: 'session_title', data: { title: 'Agent 起的' } }) });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.setSessionTitle(session.id, '我自己起的');
    await h.runtime.send(session.id, 'work');
    const [listed] = await h.runtime.listSessions();
    expect(listed).toMatchObject({ title: '我自己起的', titleSource: 'user' });
    expect((await h.repos.sessions.get(session.id))?.agentTitle).toBe('Agent 起的');
    h.repos.close();
  });

  it('清空自定义名 = 恢复自动，回落到 Agent 名而不是留一个空标题', async () => {
    const h = harness({ onSend: emit => emit({ type: 'session_title', data: { title: 'Agent 起的' } }) });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(session.id, 'work');
    await h.runtime.setSessionTitle(session.id, '我自己起的');
    expect((await h.runtime.listSessions())[0]).toMatchObject({ title: '我自己起的', titleSource: 'user' });
    await h.runtime.setSessionTitle(session.id, '   ');
    expect((await h.runtime.listSessions())[0]).toMatchObject({ title: 'Agent 起的', titleSource: 'agent' });
    expect((await h.repos.sessions.get(session.id))?.customTitle ?? null).toBeNull();
    h.repos.close();
  });

  it('改名会 emit 一条 status（用户在轨迹里看得到自己改过什么），Agent 标题则不会', async () => {
    const h = harness(); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.setSessionTitle(session.id, '改个名');
    const statuses = (await h.runtime.getEvents(session.id)).filter(event => event.type === 'status');
    expect(statuses.at(-1)?.data).toMatchObject({ title: '改个名', titleSource: 'user' });
    // Agent 那条走 setAgentTitle，不发事件。
    const before = (await h.runtime.getEvents(session.id)).length;
    await h.runtime.setAgentTitle(await h.runtime.getSession(session.id) as Session, 'Agent 起的');
    expect((await h.runtime.getEvents(session.id)).length).toBe(before);
    h.repos.close();
  });

  it('getSessionWithTitle 与 listSessions 口径一致，且不存在的会话返回 undefined', async () => {
    const h = harness(); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(session.id, '原问题');
    const [listed] = await h.runtime.listSessions();
    expect(await h.runtime.getSessionWithTitle(session.id)).toMatchObject({ title: listed?.title, titleSource: listed?.titleSource });
    expect(await h.runtime.getSessionWithTitle('ses_missing')).toBeUndefined();
    h.repos.close();
  });

  it('拒绝超长标题', async () => {
    const h = harness(); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await expect(h.runtime.setSessionTitle(session.id, 'a'.repeat(SESSION_TITLE_MAX_CHARS + 1))).rejects.toMatchObject({ code: 'INVALID_SESSION_TITLE' });
    await expect(h.runtime.setSessionTitle('ses_missing', 'x')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    h.repos.close();
  });

  it('Issue #146：Agent 上报的协议/飞书信封标题不落库，并回退到清洗后的首条 prompt；已存历史脏标题读时忽略并在再次上报污染标题时清理', async () => {
    const h = harness(); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', source: 'lark-avatar' });
    await h.runtime.send(session.id, '[当前飞书会话]\n名称：张三\n类型：私聊\nChat ID：oc_123\n\n[用户请求]\n帮我看下超时原因');

    // 1. 直接通过 setAgentTitle 写入污染标题：不落库，展示回退为清洗后的纯核心内容（来源由尾标承载，不再拼前置 [AI替身]）
    const afterPolluted = await h.runtime.setAgentTitle(
      await h.runtime.getSession(session.id) as Session,
      '[AgentDock 用户询问卡片协议] 【强制规则】只要本轮需要向用户提问…'
    );
    expect((await h.repos.sessions.get(session.id))?.agentTitle ?? null).toBeNull();
    expect(afterPolluted.title).toBe('帮我看下超时原因');
    expect(afterPolluted.titleSource).toBe('prompt');

    // 2. 模拟历史已落盘的脏 agentTitle：读时直接回退，再收到污染上报时一并清掉
    await h.repos.sessions.saveTitles(session.id, { agentTitle: '[当前飞书会话] 名称：张三 类型：私聊 Chat ID：oc_123' });
    expect((await h.runtime.getSessionWithTitle(session.id))?.title).toBe('帮我看下超时原因');
    expect((await h.runtime.getSessionWithTitle(session.id))?.titleSource).toBe('prompt');
    await h.runtime.setAgentTitle(
      await h.runtime.getSession(session.id) as Session,
      '[AgentDock 操作确认卡片协议] 仅在高风险操作前附带'
    );
    expect((await h.repos.sessions.get(session.id))?.agentTitle ?? null).toBeNull();

    // 3. 干净标题正常落库，再次收到污染上报时不会被覆盖
    await h.runtime.setAgentTitle(await h.runtime.getSession(session.id) as Session, '超时原因排查');
    expect((await h.repos.sessions.get(session.id))?.agentTitle).toBe('超时原因排查');
    expect((await h.runtime.getSessionWithTitle(session.id))?.title).toBe('超时原因排查');
    await h.runtime.setAgentTitle(await h.runtime.getSession(session.id) as Session, '[AgentDock 用户询问卡片协议] 截断…');
    expect((await h.repos.sessions.get(session.id))?.agentTitle).toBe('超时原因排查');

    h.repos.close();
  });

  it('onTurnEvent 发出 completed / waiting_approval / reconnect 失败 status 与 turn 事件', async () => {
    const turnEvents: Array<{ kind: string; sessionId: string; summary?: string; error?: string; durationMs?: number }> = [];
    const statuses: Array<{ sessionId: string; state: string; error?: string }> = [];
    let startCalls = 0;
    const repos = createRepositories(':memory:');
    let emitRef: ((e: NormalizedDriverEvent) => void) | undefined;
    const driver: AgentDriver = {
      start: vi.fn(async () => {
        startCalls += 1;
        if (startCalls === 2) throw new Error('driver offline');
      }),
      send: vi.fn(async () => {
        emitRef?.({ type: 'permission_request', data: { id: 'p1', title: '确认运行命令', status: 'pending' } });
        emitRef?.({ type: 'text', data: { text: '已经处理完成' } });
      }),
      interrupt: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    };
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_a, _p, onEvent) => { emitRef = onEvent; return driver; },
      driverIdleTimeoutMs: 10
    });
    runtime.onTurnEvent(event => turnEvents.push(event));
    runtime.onStatus(event => statuses.push(event));
    await runtime.initialize([agent]);
    const session = await runtime.start({ agentId: 'mock' });
    await runtime.send(session.id, '帮我跑一下');

    expect(turnEvents.some(e => e.kind === 'waiting_approval' && e.summary === '确认运行命令')).toBe(true);
    expect(turnEvents.some(e => e.kind === 'completed' && e.summary === '已经处理完成' && typeof e.durationMs === 'number')).toBe(true);

    // 驱逐空闲驱动后模拟重连失败：应同时发 status(带 error) 与 failed turn 事件
    await runtime.cleanupIdleDrivers(Date.now() + 100);
    await expect(runtime.send(session.id, '重连会失败')).rejects.toThrow('driver offline');
    expect(statuses.some(s => s.sessionId === session.id && s.error?.includes('driver offline'))).toBe(true);
    expect(turnEvents.some(e => e.kind === 'failed' && e.error?.includes('driver offline'))).toBe(true);

    await runtime.shutdown();
    repos.close();
  });

  it('recovers stale thinking/running_tool state without a running task on initialize and drains queued tasks', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'recovered answer' } }) });
    const t0 = '2026-11-26T17:30:00.000Z';
    const t1 = '2026-11-26T17:35:00.000Z';
    await h.repos.sessions.save({
      id: 'ses_stale_thinking', agentId: 'mock', state: 'thinking', cwd: '/tmp',
      permissionMode: 'full-trust', protocol: 'acp', runId: 'run_old',
      error: 'AgentDock 守护进程重启，正在进行的任务已中断', interruptIntent: 'daemon_restart',
      createdAt: t0, updatedAt: t1
    });
    await h.repos.tasks.save({ id: 'task_done', sessionId: 'ses_stale_thinking', prompt: 'earlier', status: 'interrupted', createdAt: t0, updatedAt: t0 });
    await h.repos.tasks.save({ id: 'task_queued', sessionId: 'ses_stale_thinking', prompt: 'queued-after-restart', status: 'queued', createdAt: t1, updatedAt: t1 });

    await h.runtime.initialize([agent]);
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('queued-after-restart'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks('ses_stale_thinking')).find(t => t.id === 'task_queued')?.status).toBe('completed'));
    const updated = await h.runtime.getSession('ses_stale_thinking');
    expect(updated?.state).toBe('completed');
    // 正常完成后旧的 error 与 interruptIntent 必须从 DB 清空，不再永久残留。
    expect(updated?.error ?? null).toBeNull();
    expect(updated?.interruptIntent ?? null).toBeNull();
    await h.runtime.shutdown(); h.repos.close();
  });

  it('marks dangling queued tasks on stopped/failed sessions as failed during initialize', async () => {
    const h = harness();
    const ts = new Date().toISOString();
    await h.repos.sessions.save({ id: 'ses_stopped_q', agentId: 'mock', state: 'stopped', cwd: '/tmp', permissionMode: 'full-trust', protocol: 'acp', runId: 'run_s', createdAt: ts, updatedAt: ts });
    await h.repos.tasks.save({ id: 'task_q_dead', sessionId: 'ses_stopped_q', prompt: 'never runs', status: 'queued', createdAt: ts, updatedAt: ts });
    await h.runtime.initialize([agent]);
    expect((await h.runtime.getTasks('ses_stopped_q'))[0]?.status).toBe('failed');
    expect(h.runtime.hasQueuedTasks('ses_stopped_q')).toBe(false);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('self-heals external event sequence gaps without failing dispatch or stranding queued tasks', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'ok' } }) });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.send(session.id, 'first');

    // 模拟外部进程往同一会话写入了 3 条事件，导致 runtime 内存里的 sequence 缓存落后。
    const currentMax = await h.repos.events.maxSequence(session.id);
    for (let offset = 1; offset <= 3; offset++) {
      await h.repos.events.append({
        id: `evt_ext_${offset}`, sessionId: session.id, sequence: currentMax + offset,
        type: 'status', timestamp: new Date().toISOString(), data: { state: 'interrupted', interruptIntent: 'daemon_restart' }
      });
    }

    const queued = await h.runtime.dispatch(session.id, 'after-sequence-gap', 'queue');
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('after-sequence-gap'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === queued.id)?.status).toBe('completed'));
    expect(await h.repos.events.maxSequence(session.id)).toBeGreaterThan(currentMax + 3);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('releases activeTurns lock and keeps draining queue when runTask fails before driver.send', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'second ok' } }) });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    // 模拟 applyRiskPolicy（位于 activeTurns.add 之后、driver.send 之前）抛错。
    const badPolicy = { enabled: true } as any;
    const origSave = h.repos.events.append;
    let failOnce = true;
    h.repos.events.append = async event => {
      if (failOnce && event.type === 'text' && (event.data as any)?.role === 'user') {
        failOnce = false;
        throw new Error('transient disk error');
      }
      return origSave(event);
    };

    const first = await h.runtime.dispatch(session.id, 'first-fails-anchor', 'queue', 'first-fails-anchor', badPolicy);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === first.id)?.status).toBe('failed'));

    // activeTurns 必须已释放，后续入队消息不能被永远卡在队列里。
    const second = await h.runtime.dispatch(session.id, 'second-must-run', 'queue');
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('second-must-run'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === second.id)?.status).toBe('completed'));
    await h.runtime.shutdown(); h.repos.close();
  });

  it('still drains steered task and clears hardInterrupts even when driver.stop rejects', async () => {
    const gate = deferred();
    const h = harness();
    h.driver.send = vi.fn(async prompt => {
      if (prompt === 'first') await gate.promise;
      h.emit({ type: 'text', data: { text: `done:${prompt}` } });
    });
    h.driver.stop = vi.fn(async () => {
      gate.resolve();
      throw new Error('ACP session not found');
    });
    const statuses: Array<{ state: string; interruptIntent?: string; queued?: boolean }> = [];
    h.runtime.onStatus(event => statuses.push(event));

    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    await h.runtime.dispatch(session.id, 'first');
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('first'));
    const second = await h.runtime.dispatch(session.id, 'steered-second');

    await expect(h.runtime.steerQueued(session.id, second.id)).resolves.toMatchObject({ id: second.id });
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('steered-second'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === second.id)?.status).toBe('completed'));
    // Steer 打断旧轮次时，onStatus 必须携带 queued: true，供督办器区分 Steer 与真正的用户停止。
    expect(statuses.some(s => s.state === 'interrupted' && s.queued === true)).toBe(true);

    // 确认 hardInterrupts 没有泄漏：后续再排新消息仍能正常排空。
    const third = await h.runtime.dispatch(session.id, 'third-after-steer');
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === third.id)?.status).toBe('completed'));
    await h.runtime.shutdown(); h.repos.close();
  });

  it('does not wipe newly queued tasks when cleanupIdleDrivers runs concurrently with dispatch', async () => {
    const stopGate = deferred();
    let driverIdx = 0;
    const oldStop = vi.fn(async () => { await stopGate.promise; });
    const newSend = vi.fn(async () => {});
    const repos = createRepositories(':memory:');
    let emitFn: ((e: NormalizedDriverEvent) => void) | undefined;
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_a, _p, onEvent) => {
        emitFn = onEvent;
        driverIdx += 1;
        return driverIdx === 1
          ? { start: vi.fn(async () => {}), send: vi.fn(async () => {}), interrupt: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: oldStop }
          : { start: vi.fn(async () => {}), send: vi.fn(async () => { emitFn?.({ type: 'text', data: { text: 'fresh answer' } }); await newSend(); }), interrupt: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
      },
      driverIdleTimeoutMs: 10
    });
    await runtime.initialize([agent]);
    const session = await runtime.start({ agentId: 'mock' });

    const cleanup = runtime.cleanupIdleDrivers(Date.now() + 100);
    await vi.waitFor(() => expect(oldStop).toHaveBeenCalledOnce());

    // 在旧驱动 stop() 异步阻塞期间到达的新消息，必须走新驱动跑完，绝不能被 cleanup 的 finally 清空队列。
    const queued = await runtime.dispatch(session.id, 'arrived-during-cleanup');
    stopGate.resolve();
    await cleanup;

    await vi.waitFor(async () => expect((await runtime.getTasks(session.id)).find(t => t.id === queued.id)?.status).toBe('completed'));
    expect(newSend).toHaveBeenCalledOnce();
    await runtime.shutdown(); repos.close();
  });

  it('transitions out of thinking and drains next queued task when driver.send throws after cancelled stopReason', async () => {
    const firstGate = deferred();
    const h = harness();
    h.driver.send = vi.fn(async prompt => {
      if (prompt === 'cancel-throw') {
        await firstGate.promise;
        h.emit({ type: 'completed', data: { stopReason: 'cancelled' } });
        throw new Error('turn cancelled by agent');
      }
      h.emit({ type: 'text', data: { text: 'next ok' } });
    });

    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const first = await h.runtime.dispatch(session.id, 'cancel-throw');
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('cancel-throw'));
    const second = await h.runtime.dispatch(session.id, 'after-cancel-throw');
    firstGate.resolve();

    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === first.id)?.status).toBe('interrupted'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === second.id)?.status).toBe('completed'));
    expect((await h.runtime.getSession(session.id))?.state).toBe('completed');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('recovers a disconnected session stuck in stale thinking state on interrupt()', async () => {
    const h = harness();
    const ts = new Date().toISOString();
    await h.repos.sessions.save({ id: 'ses_stale_busy', agentId: 'mock', state: 'thinking', cwd: '/tmp', permissionMode: 'full-trust', protocol: 'acp', runId: 'run_1', createdAt: ts, updatedAt: ts });
    await h.runtime.interrupt('ses_stale_busy');
    expect(await h.runtime.getSession('ses_stale_busy')).toMatchObject({ state: 'interrupted', interruptIntent: 'user' });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('re-schedules queue drain when a new task arrives right as drainQueue finishes (no lost wakeup)', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'ok' } }) });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });

    // 连续 8 次在上一轮刚好落完 completed 的同一事件循环波次里入队，覆盖 queueRuns.finally 边界窗口。
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const task = await h.runtime.dispatch(session.id, `burst-${i}`, 'queue');
      ids.push(task.id);
      if (i % 2 === 1) {
        await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === task.id)?.status).toBe('completed'));
      }
    }
    await vi.waitFor(async () => {
      const tasks = await h.runtime.getTasks(session.id);
      expect(ids.every(id => tasks.find(t => t.id === id)?.status === 'completed')).toBe(true);
    });
    expect(h.runtime.hasQueuedTasks(session.id)).toBe(false);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('fails remaining queued tasks and evicts dead driver when process exits abnormally mid-queue', async () => {
    const gate = deferred();
    const h = harness();
    h.driver.send = vi.fn(async prompt => {
      if (prompt === 'crash-turn') {
        await gate.promise;
        h.exit(17);
        throw new Error('process exited');
      }
      h.emit({ type: 'text', data: { text: 'ok' } });
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const first = await h.runtime.dispatch(session.id, 'crash-turn');
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('crash-turn'));
    const second = await h.runtime.dispatch(session.id, 'queued-behind-crash');
    gate.resolve();

    await vi.waitFor(async () => expect((await h.runtime.getSession(session.id))?.state).toBe('failed'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === first.id)?.status).toBe('failed'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === second.id)?.status).toBe('failed'));
    expect(h.runtime.hasQueuedTasks(session.id)).toBe(false);
    await h.runtime.shutdown(); h.repos.close();
  });

  it('persists model and reasoningEffort on a dormant session without cold-starting the CLI driver, and applies them on next wake', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'woken' } }) });
    await h.runtime.initialize([agent]);
    const ts = new Date().toISOString();
    await h.repos.sessions.save({
      id: 'ses_dormant_cfg',
      agentId: 'mock',
      state: 'completed',
      cwd: '/tmp',
      model: 'model-old',
      reasoningEffort: 'low',
      permissionMode: 'ask',
      protocol: 'acp',
      runId: 'run_old',
      createdAt: ts,
      updatedAt: ts
    });

    const events: any[] = [];
    const unsubscribe = h.runtime.subscribe('ses_dormant_cfg', event => events.push(event));
    const afterModel = await h.runtime.setModel('ses_dormant_cfg', 'model-new');
    const afterEffort = await h.runtime.setReasoningEffort('ses_dormant_cfg', 'high');
    unsubscribe();

    expect(afterModel).toMatchObject({ model: 'model-new', state: 'completed' });
    expect(afterEffort).toMatchObject({ model: 'model-new', reasoningEffort: 'high', state: 'completed' });
    // 休眠会话绝不因切换配置冷启动 CLI/ACP 进程。
    expect(h.configuredAgents).toHaveLength(0);
    expect(h.driver.start).not.toHaveBeenCalled();
    expect(h.driver.setModel).not.toHaveBeenCalled();
    expect(h.driver.setReasoningEffort).not.toHaveBeenCalled();
    expect(events.some(event => event.type === 'status' && event.data?.model === 'model-new')).toBe(true);
    expect(events.some(event => event.type === 'status' && event.data?.reasoningEffort === 'high')).toBe(true);

    // 下次真正发消息唤醒 driver 时自动携带最新持久化配置。
    await h.runtime.send('ses_dormant_cfg', 'hello after switch');
    expect(h.configuredAgents).toHaveLength(1);
    expect(h.configuredAgents[0]).toMatchObject({ model: 'model-new', reasoningEffort: 'high' });
    await h.runtime.shutdown(); h.repos.close();
  });

  it('short-circuits no-op model and reasoningEffort updates on an active driver', async () => {
    const h = harness();
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', model: 'model-a', reasoningEffort: 'medium' });

    await expect(h.runtime.setModel(session.id, 'model-a')).resolves.toMatchObject({ model: 'model-a' });
    await expect(h.runtime.setReasoningEffort(session.id, 'medium')).resolves.toMatchObject({ reasoningEffort: 'medium' });
    expect(h.driver.setModel).not.toHaveBeenCalled();
    expect(h.driver.setReasoningEffort).not.toHaveBeenCalled();
    await h.runtime.shutdown(); h.repos.close();
  });

  it('applies last-write-wins for rapid concurrent setModel switches without stale overwrites', async () => {
    const firstGate = deferred();
    const calls: string[] = [];
    const h = harness();
    h.driver.setModel = vi.fn(async (nextModel: string) => {
      calls.push(nextModel);
      if (nextModel === 'model-1') await firstGate.promise;
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', model: 'model-0' });

    const p1 = h.runtime.setModel(session.id, 'model-1');
    await vi.waitFor(() => expect(calls).toEqual(['model-1']));
    const p2 = h.runtime.setModel(session.id, 'model-2');
    const p3 = h.runtime.setModel(session.id, 'model-3');
    firstGate.resolve();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    // 排队中被覆盖的 model-2 直接跳过，不浪费 ACP 往返；最终落库必为 model-3。
    expect(calls).toEqual(['model-1', 'model-3']);
    expect(r3.model).toBe('model-3');
    expect(r1.model).not.toBe('model-1');
    expect(r2.model).not.toBe('model-2');
    expect((await h.runtime.getSession(session.id))?.model).toBe('model-3');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('applies last-write-wins for rapid concurrent setReasoningEffort switches without stale overwrites', async () => {
    const firstGate = deferred();
    const calls: string[] = [];
    const h = harness();
    h.driver.setReasoningEffort = vi.fn(async (nextEffort: string) => {
      calls.push(nextEffort);
      if (nextEffort === 'low') await firstGate.promise;
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', reasoningEffort: 'medium' });

    const p1 = h.runtime.setReasoningEffort(session.id, 'low');
    await vi.waitFor(() => expect(calls).toEqual(['low']));
    const p2 = h.runtime.setReasoningEffort(session.id, 'high');
    const p3 = h.runtime.setReasoningEffort(session.id, 'xhigh');
    firstGate.resolve();

    const [, , r3] = await Promise.all([p1, p2, p3]);
    expect(calls).toEqual(['low', 'xhigh']);
    expect(r3.reasoningEffort).toBe('xhigh');
    expect((await h.runtime.getSession(session.id))?.reasoningEffort).toBe('xhigh');
    await h.runtime.shutdown(); h.repos.close();
  });

  it('persists askUserQuestionEnabled on start and toggles dormant sessions instantly without cold-starting CLI', async () => {
    const h = harness();
    await h.runtime.initialize([agent]);

    // 创建时可显式关闭
    const created = await h.runtime.start({ agentId: 'mock', askUserQuestionEnabled: false });
    expect(created.askUserQuestionEnabled).toBe(false);
    expect((await h.runtime.getSession(created.id))?.askUserQuestionEnabled).toBe(false);

    // 构造一个无活跃驱动的休眠会话，切换开关不得冷启 CLI，并立即广播 status SSE
    const dormantAt = '2026-11-27T00:00:00.000Z';
    await h.repos.sessions.save({
      id: 'ses_dormant_ask',
      agentId: 'mock',
      state: 'idle',
      cwd: '/tmp',
      permissionMode: 'full-trust',
      protocol: 'acp',
      runId: 'run_dormant_ask',
      createdAt: dormantAt,
      updatedAt: dormantAt
    });
    const sseEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const unsubscribe = h.runtime.subscribe('ses_dormant_ask', event => {
      sseEvents.push({ type: event.type, data: event.data as Record<string, unknown> });
    });

    const initialStarts = h.configuredAgents.length;
    const turnedOff = await h.runtime.setAskUserQuestionEnabled('ses_dormant_ask', false);
    expect(turnedOff.askUserQuestionEnabled).toBe(false);
    expect((await h.runtime.getSession('ses_dormant_ask'))?.askUserQuestionEnabled).toBe(false);

    const restored = await h.runtime.setAskUserQuestionEnabled('ses_dormant_ask', null);
    expect(restored.askUserQuestionEnabled).toBeNull();
    expect((await h.runtime.getSession('ses_dormant_ask'))?.askUserQuestionEnabled ?? null).toBeNull();

    // 零冷启动 CLI 进程
    expect(h.configuredAgents).toHaveLength(initialStarts);
    expect(sseEvents.filter(e => e.type === 'status' && 'askUserQuestionEnabled' in e.data).map(e => e.data.askUserQuestionEnabled)).toEqual([false, null]);

    // 非法入参与归档会话校验
    await expect(h.runtime.setAskUserQuestionEnabled('ses_dormant_ask', 'yes' as any)).rejects.toMatchObject({ code: 'INVALID_ASK_USER_QUESTION_ENABLED' });
    await h.runtime.archive('ses_dormant_ask');
    await expect(h.runtime.setAskUserQuestionEnabled('ses_dormant_ask', true)).rejects.toMatchObject({ code: 'SESSION_ARCHIVED' });

    unsubscribe();
    await h.runtime.shutdown(); h.repos.close();
  });

  it('persists outputPlugins on start, updates dormant sessions via setOutputPlugins, and broadcasts SSE', async () => {
    const h = harness();
    await h.runtime.initialize([agent]);

    const created = await h.runtime.start({
      agentId: 'mock',
      outputPlugins: {
        'builtin:ask-user-question': false,
        'local:deploy-approval': true
      }
    });
    expect(created.askUserQuestionEnabled).toBe(false);
    expect(created.outputPlugins).toEqual({
      'builtin:ask-user-question': false,
      'local:deploy-approval': true
    });

    const sseEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const unsubscribe = h.runtime.subscribe(created.id, event => {
      sseEvents.push({ type: event.type, data: event.data as Record<string, unknown> });
    });

    const updated = await h.runtime.setOutputPlugins(created.id, {
      'ask-user-question': true,
      'local:deploy-approval': null
    });
    expect(updated.askUserQuestionEnabled).toBe(true);
    expect(updated.outputPlugins).toEqual({ 'builtin:ask-user-question': true });
    expect(sseEvents.some(e => e.type === 'status' && e.data.askUserQuestionEnabled === true && (e.data.outputPlugins as Record<string, boolean>)?.['builtin:ask-user-question'] === true)).toBe(true);

    await expect(h.runtime.setOutputPlugins(created.id, {})).rejects.toMatchObject({ code: 'INVALID_OUTPUT_PLUGINS' });
    unsubscribe();
    await h.runtime.shutdown(); h.repos.close();
  });

  it('marks an active turn interrupted during shutdown() with interruptIntent daemon_restart instead of agent_cancelled', async () => {
    const sendStarted = deferred();
    const releaseSend = deferred();
    const repos = createRepositories(':memory:');
    let emit!: (event: any) => void;
    const driver: AgentDriver = {
      start: vi.fn(async () => {}),
      send: vi.fn(async () => {
        emit({ type: 'thinking', data: { text: '正在执行长任务' } });
        sendStarted.resolve();
        await releaseSend.promise;
        emit({ type: 'completed', data: { stopReason: 'cancelled' } });
      }),
      interrupt: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      stop: vi.fn(async () => { releaseSend.resolve(); }),
      setModel: vi.fn(async () => {}),
      setReasoningEffort: vi.fn(async () => {}),
      setPermissionMode: vi.fn()
    };
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_configuredAgent, _p, onEvent) => { emit = onEvent; return driver; }
    });
    await runtime.initialize([agent]);
    const session = await runtime.start({ agentId: 'mock' });
    const turnEvents: any[] = [];
    const unsubscribeTurn = runtime.onTurnEvent(event => turnEvents.push(event));

    const sendPromise = runtime.send(session.id, '长任务').catch(() => undefined);
    await sendStarted.promise;

    await runtime.shutdown();
    await sendPromise;
    unsubscribeTurn();

    const updatedSession = await runtime.getSession(session.id);
    expect(updatedSession?.state).toBe('interrupted');
    expect(updatedSession?.interruptIntent).toBe('daemon_restart');
    expect(turnEvents).toContainEqual(expect.objectContaining({
      kind: 'interrupted',
      sessionId: session.id,
      interruptIntent: 'daemon_restart'
    }));
    const events = await runtime.getEvents(session.id);
    expect(events.some(e => e.type === 'error' && String((e.data as any)?.message ?? '').includes('守护进程重启'))).toBe(true);
    expect(events.some(e => e.type === 'status' && (e.data as any)?.interruptIntent === 'daemon_restart')).toBe(true);
    repos.close();
  });

  describe('native non-interrupting mid-turn steering (Issue #13)', () => {
    it('injects queued prompt into the active turn without interrupting, transitions task to steered, and keeps turn anchors intact', async () => {
      const gate = deferred();
      const steeredPrompts: string[] = [];
      const h = harness();
      h.driver.supportsMidTurnSteering = () => true;
      h.driver.steerMidTurn = vi.fn(async (prompt: string) => {
        steeredPrompts.push(prompt);
        return { outcome: 'injected' as const };
      });
      h.driver.send = vi.fn(async (prompt: string) => {
        h.emit({ type: 'text', data: { text: `part1:${prompt}` } });
        if (prompt === 'first') await gate.promise;
        h.emit({ type: 'text', data: { text: `|part2:${steeredPrompts.join(',')}` } });
      });

      await h.runtime.initialize([agent]);
      const session = await h.runtime.start({ agentId: 'mock' });
      expect(session.engineCapabilities?.midTurnSteering).toBe(true);
      expect(h.runtime.supportsMidTurnSteering(session.id)).toBe(true);

      const first = await h.runtime.dispatch(session.id, 'first');
      await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('first'));
      const second = await h.runtime.dispatch(session.id, 'extra guidance', 'queue', 'wrapped: extra guidance');

      const result = await h.runtime.steerQueued(session.id, second.id, { mode: 'mid-turn' });
      expect(result).toMatchObject({
        id: second.id,
        status: 'steered',
        sentPrompt: 'wrapped: extra guidance',
        steerOutcome: 'injected'
      });
      expect(h.driver.steerMidTurn).toHaveBeenCalledWith('wrapped: extra guidance');
      expect(h.driver.stop).not.toHaveBeenCalled();
      expect(h.driver.interrupt).not.toHaveBeenCalled();

      // 释放首轮，确认其在不被打断的情况下完整收尾，且轮次边界不被轮中用户事件截断。
      gate.resolve();
      await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === first.id)?.status).toBe('completed'));
      expect(h.driver.send).toHaveBeenCalledTimes(1);

      const turns = await h.runtime.getTurns(session.id);
      expect(turns.map(t => t.taskId)).toEqual([first.id]);
      const firstTurnText = await h.runtime.getTurnText(session.id, first.id);
      expect(firstTurnText).toContain('part1:first');
      expect(firstTurnText).toContain('|part2:wrapped: extra guidance');

      const events = await h.runtime.getEvents(session.id);
      const steeredUserEvent = events.find(e => e.type === 'text' && (e.data as any).steeredTaskId === second.id);
      expect(steeredUserEvent).toBeDefined();
      expect((steeredUserEvent?.data as any)).toMatchObject({
        role: 'user',
        text: 'extra guidance',
        steered: true,
        steeredTaskId: second.id,
        targetTaskId: first.id
      });
      expect((steeredUserEvent?.data as any).taskId).toBeUndefined();

      await h.runtime.shutdown();
      h.repos.close();
    });

    it('gracefully requeues at the front when the active turn finishes before steering lands (promptRequired / idle race)', async () => {
      const gate = deferred();
      const h = harness();
      h.driver.supportsMidTurnSteering = () => true;
      h.driver.steerMidTurn = vi.fn(async () => ({ outcome: 'idle' as const, reason: 'noRunningTurn' }));
      h.driver.send = vi.fn(async (prompt: string) => {
        if (prompt === 'first') await gate.promise;
        h.emit({ type: 'text', data: { text: `answer:${prompt}` } });
      });

      await h.runtime.initialize([agent]);
      const session = await h.runtime.start({ agentId: 'mock' });
      const first = await h.runtime.dispatch(session.id, 'first');
      await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('first'));
      const second = await h.runtime.dispatch(session.id, 'second');
      const third = await h.runtime.dispatch(session.id, 'third');

      const steered = await h.runtime.steerQueued(session.id, third.id, { mode: 'mid-turn' });
      expect(steered).toMatchObject({ id: third.id, status: 'queued', steerOutcome: 'requeued' });
      expect(h.driver.stop).not.toHaveBeenCalled();

      gate.resolve();
      await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === second.id)?.status).toBe('completed'));
      expect((h.driver.send as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0])).toEqual(['first', 'third', 'second']);
      expect((await h.runtime.getTasks(session.id)).find(t => t.id === first.id)?.status).toBe('completed');
      expect((await h.runtime.getTasks(session.id)).find(t => t.id === third.id)?.status).toBe('completed');

      await h.runtime.shutdown();
      h.repos.close();
    });

    it('rejects mid-turn steering with STEERING_RISK_POLICY when risk policies diverge and safely keeps the message queued unless fallbackToInterrupt is enabled', async () => {
      const gate = deferred();
      const h = harness();
      h.driver.supportsMidTurnSteering = () => true;
      h.driver.steerMidTurn = vi.fn(async () => ({ outcome: 'injected' as const }));
      h.driver.setRiskPolicy = vi.fn();
      h.driver.send = vi.fn(async (prompt: string) => {
        if (prompt === 'admin-turn') await gate.promise;
        h.emit({ type: 'text', data: { text: `done:${prompt}` } });
      });
      h.driver.stop = vi.fn(async () => gate.resolve());

      await h.runtime.initialize([agent]);
      const session = await h.runtime.start({ agentId: 'mock' });
      const adminPolicy = { enabled: true, authorized: true, pattern: 'rm', actorEmail: 'admin@example.com' };
      const restrictedPolicy = { enabled: true, authorized: false, pattern: 'rm', actorEmail: 'guest@example.com' };

      const first = await h.runtime.dispatch(session.id, 'admin-turn', 'queue', undefined, adminPolicy);
      await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('admin-turn'));
      const queued = await h.runtime.dispatch(session.id, 'guest-turn', 'queue', undefined, restrictedPolicy);

      // 默认 fallbackToInterrupt=false：严格拒绝，不调用 steerMidTurn，也不打断正在运行的轮次。
      await expect(h.runtime.steerQueued(session.id, queued.id, { mode: 'mid-turn' }))
        .rejects.toMatchObject({ code: 'STEERING_RISK_POLICY', statusCode: 409 });
      expect(h.driver.steerMidTurn).not.toHaveBeenCalled();
      expect(h.driver.stop).not.toHaveBeenCalled();
      expect((await h.runtime.getTasks(session.id)).find(t => t.id === queued.id)?.status).toBe('queued');

      // 显式开启 fallbackToInterrupt=true：安全回退为打断当前轮次并按 queued 自身风控策略执行。
      const promoted = await h.runtime.steerQueued(session.id, queued.id, { mode: 'mid-turn', fallbackToInterrupt: true });
      expect(promoted).toMatchObject({ id: queued.id, steerOutcome: 'fallback_interrupt' });
      await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === queued.id)?.status).toBe('completed'));
      expect((await h.runtime.getTasks(session.id)).find(t => t.id === first.id)?.status).toBe('interrupted');
      expect(h.driver.setRiskPolicy).toHaveBeenLastCalledWith(restrictedPolicy);

      await h.runtime.shutdown();
      h.repos.close();
    });

    it('rejects mid-turn steering with STEERING_UNSUPPORTED when driver lacks support and safely preserves the queue, or falls back when explicitly opted in', async () => {
      const gate = deferred();
      const h = harness();
      h.driver.supportsMidTurnSteering = () => false;
      h.driver.send = vi.fn(async (prompt: string) => {
        if (prompt === 'first') await gate.promise;
        h.emit({ type: 'text', data: { text: `ok:${prompt}` } });
      });
      h.driver.stop = vi.fn(async () => gate.resolve());

      await h.runtime.initialize([agent]);
      const session = await h.runtime.start({ agentId: 'mock' });
      expect(session.engineCapabilities?.midTurnSteering).toBe(false);
      const first = await h.runtime.dispatch(session.id, 'first');
      await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('first'));
      const second = await h.runtime.dispatch(session.id, 'second');

      await expect(h.runtime.steerQueued(session.id, second.id, { mode: 'mid-turn' }))
        .rejects.toMatchObject({ code: 'STEERING_UNSUPPORTED', statusCode: 409 });
      expect(h.driver.stop).not.toHaveBeenCalled();
      expect((await h.runtime.getTasks(session.id)).find(t => t.id === second.id)?.status).toBe('queued');

      const fallback = await h.runtime.steerQueued(session.id, second.id, { mode: 'mid-turn', fallbackToInterrupt: true });
      expect(fallback).toMatchObject({ id: second.id, steerOutcome: 'fallback_interrupt' });
      await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === second.id)?.status).toBe('completed'));
      expect((await h.runtime.getTasks(session.id)).find(t => t.id === first.id)?.status).toBe('interrupted');

      await h.runtime.shutdown();
      h.repos.close();
    });

    it('cancels an in-flight mid-turn steered task cleanly if stop() happens before steering resolves', async () => {
      const turnGate = deferred();
      const steerGate = deferred();
      const h = harness();
      h.driver.supportsMidTurnSteering = () => true;
      h.driver.steerMidTurn = vi.fn(async () => {
        await steerGate.promise;
        return { outcome: 'idle' as const };
      });
      h.driver.send = vi.fn(async () => { await turnGate.promise; });
      h.driver.stop = vi.fn(async () => { turnGate.resolve(); });

      await h.runtime.initialize([agent]);
      const session = await h.runtime.start({ agentId: 'mock' });
      await h.runtime.dispatch(session.id, 'first');
      await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('first'));
      const queued = await h.runtime.dispatch(session.id, 'queued-during-stop');

      const steerPromise = h.runtime.steerQueued(session.id, queued.id, { mode: 'mid-turn' });
      await vi.waitFor(() => expect(h.driver.steerMidTurn).toHaveBeenCalledOnce());

      await h.runtime.stop(session.id);
      steerGate.resolve();
      const settled = await steerPromise;
      expect(settled.status).toBe('cancelled');
      expect((await h.runtime.getTasks(session.id)).find(t => t.id === queued.id)?.status).toBe('cancelled');

      await h.runtime.shutdown();
      h.repos.close();
    });
  });

  it('persists model_fallback updates/clears to SQLite without being overwritten by turn completion saveState (#27)', async () => {
    const h = harness();
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', model: 'sonnet[1m]' });
    expect((await h.repos.sessions.get(session.id))?.model).toBe('sonnet[1m]');

    // 模拟休眠后唤醒发消息，driver 在 send() 期间触发 model_fallback -> sonnet
    h.driver.send = vi.fn(async () => {
      h.emit({
        type: 'status',
        data: { state: 'model_fallback', rejectedModel: 'sonnet[1m]', fallbackModel: 'sonnet', message: 'fallback to sonnet' }
      });
      h.emit({ type: 'text', data: { text: 'recovered answer' } });
      h.emit({ type: 'completed', data: { stopReason: 'end_turn' } });
    });
    const task1 = await h.runtime.dispatch(session.id, 'first after upgrade');
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === task1.id)?.status).toBe('completed'));
    expect((await h.repos.sessions.get(session.id))?.model).toBe('sonnet');

    // 再测试无同系列回退模型（fallbackModel: null）时，SQLite model 被清空为 null/undefined
    h.driver.send = vi.fn(async () => {
      h.emit({
        type: 'status',
        data: { state: 'model_fallback', rejectedModel: 'sonnet', fallbackModel: null, message: 'fallback to default' }
      });
      h.emit({ type: 'text', data: { text: 'default model answer' } });
      h.emit({ type: 'completed', data: { stopReason: 'end_turn' } });
    });
    const task2 = await h.runtime.dispatch(session.id, 'second fallback to default');
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === task2.id)?.status).toBe('completed'));
    expect((await h.repos.sessions.get(session.id))?.model ?? null).toBeNull();

    await h.runtime.shutdown();
    h.repos.close();
  });

  it('主会话唤醒/续跑侧边会话时立即刷新 lastMessageAt，且 driver 旧快照的 saveState 不会将其回滚', async () => {
    let toolGate = deferred();
    const h = harness({
      onSend: emit => {
        emit({ type: 'text', data: { text: 'round 1 done' } });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', source: 'side-chat', sourceId: 'ses_main' });

    // Round 1 完成后把 lastMessageAt 回拨到昨天，模拟历史侧边会话
    await h.runtime.send(session.id, 'initial task');
    const oldAt = '2026-09-01T08:00:00.000Z';
    const existing = (await h.repos.sessions.get(session.id))!;
    await h.repos.sessions.save({ ...existing, lastMessageAt: oldAt, updatedAt: oldAt });

    // Round 2：driver 在工具执行期间触发 saveState(staleDriverSession, 'running_tool')
    h.driver.send = vi.fn(async () => {
      h.emit({ type: 'tool_call', data: { id: 'tc_1', name: 'bash', status: 'running' } });
      await toolGate.promise;
      h.emit({ type: 'tool_result', data: { id: 'tc_1', name: 'bash', output: 'ok', status: 'completed' } });
      h.emit({ type: 'text', data: { text: 'round 2 done' } });
      h.emit({ type: 'completed', data: { stopReason: 'end_turn' } });
    });

    // 主会话通过 assistant_reply 续跑（还在工具执行中，尚未收尾）
    const task2 = await h.runtime.dispatch(session.id, 'follow up', 'queue', 'follow up', undefined, 'assistant_reply');
    await vi.waitFor(async () => expect((await h.repos.sessions.get(session.id))?.state).toBe('running_tool'));

    // 关键断言：即便 driver 回调拿着旧 session 快照触发了 running_tool saveState，lastMessageAt 也必须保持为新时间
    const midSession = (await h.repos.sessions.get(session.id))!;
    expect(midSession.lastMessageAt).toBeTruthy();
    expect(midSession.lastMessageAt! > oldAt).toBe(true);

    toolGate.resolve();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === task2.id)?.status).toBe('completed'));
    const doneSession = (await h.repos.sessions.get(session.id))!;
    expect(doneSession.lastMessageAt! >= midSession.lastMessageAt!).toBe(true);

    // 停止后通过 restart + dispatch 唤醒，同样刷新且不回滚
    toolGate = deferred();
    await h.runtime.stop(session.id);
    await h.repos.sessions.save({ ...(await h.repos.sessions.get(session.id))!, lastMessageAt: oldAt, updatedAt: oldAt });
    await h.runtime.restart(session.id);
    const task3 = await h.runtime.dispatch(session.id, 'wake after stop', 'queue', 'wake after stop', undefined, 'assistant_reply');
    await vi.waitFor(async () => expect((await h.repos.sessions.get(session.id))?.state).toBe('running_tool'));
    expect((await h.repos.sessions.get(session.id))?.lastMessageAt! > oldAt).toBe(true);
    toolGate.resolve();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === task3.id)?.status).toBe('completed'));

    await h.runtime.shutdown();
    h.repos.close();
  });

  it('纯内部后台轮次（maintenance / handoff / injected / recovery）不刷新 lastMessageAt', async () => {
    const h = harness({ onSend: emit => emit({ type: 'text', data: { text: 'ok' } }) });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const oldAt = '2026-09-01T08:00:00.000Z';
    await h.repos.sessions.save({ ...(await h.repos.sessions.get(session.id))!, lastMessageAt: oldAt, updatedAt: oldAt });

    for (const origin of ['maintenance', 'handoff', 'injected', 'recovery']) {
      const t = await h.runtime.dispatch(session.id, `bg-${origin}`, 'queue', `bg-${origin}`, undefined, origin);
      await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(item => item.id === t.id)?.status).toBe('completed'));
      expect((await h.repos.sessions.get(session.id))?.lastMessageAt).toBe(oldAt);
      const events = await h.repos.events.list(session.id);
      const completedEvents = events.filter(e => e.type === 'completed');
      expect(completedEvents.at(-1)?.data).toMatchObject({ stopReason: 'end_turn', origin });
    }

    await h.runtime.shutdown();
    h.repos.close();
  });

  it('updates orchestratorMode via setOrchestratorMode with SSE status broadcast and passes context to sessionPrompt', async () => {
    const promptCalls: Array<{ prompt: string; rawPrompt?: string; mode?: string }> = [];
    const h = harness({
      onSend: emit => emit({ type: 'text', data: { text: 'delegated ok' } }),
      sessionPrompt: async (session, prompt) => {
        promptCalls.push({ prompt, mode: session.orchestratorMode });
        if (session.orchestratorMode === 'once') {
          await h.runtime.setOrchestratorMode(session.id, { orchestratorMode: 'off' });
        }
        return `[ORCH] ${prompt}`;
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock', orchestratorMode: 'off', orchestrationDepth: 0 });
    const statusEvents: any[] = [];
    const unsub = h.runtime.subscribe(session.id, event => {
      if (event.type === 'status') statusEvents.push(event.data);
    });

    const updated = await h.runtime.setOrchestratorMode(session.id, { orchestratorMode: 'once', orchestratorMaxDepth: 2 });
    expect(updated.orchestratorMode).toBe('once');
    expect(updated.orchestratorMaxDepth).toBe(2);
    expect(statusEvents.some(d => d.orchestratorMode === 'once' && d.orchestratorMaxDepth === 2)).toBe(true);

    await h.runtime.send(session.id, '帮我拆活');
    expect(promptCalls).toEqual([{ prompt: '帮我拆活', mode: 'once' }]);
    expect((await h.runtime.getSession(session.id))?.orchestratorMode).toBe('off');

    unsub();
    await h.runtime.shutdown();
    h.repos.close();
  });

  it('marks turn failed and surfaces error detail when unrecovered agent_stream_error follows completed tool calls (#124)', async () => {
    const turnEvents: any[] = [];
    const h = harness({
      onSend: emit => {
        emit({ type: 'text', data: { text: '我先查一下代码再给你回复。' } });
        emit({ type: 'tool_call', data: { id: 't1', name: 'read', input: 'src/index.ts', status: 'running' } });
        emit({ type: 'tool_result', data: { id: 't1', name: 'read', output: 'ok', status: 'completed' } });
        emit({ type: 'status', data: { state: 'agent_stream_error', detail: 'Error: RetriableError: WritableIterable is closed' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });
    h.runtime.onTurnEvent(event => turnEvents.push(event));
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });

    const task = await h.runtime.send(session.id, '帮我排查这个问题');
    expect(task.status).toBe('failed');
    expect(task.finalText).toBe('');
    expect(await h.runtime.getTurnText(session.id, task.id)).toBe('');

    const events = await h.runtime.getEvents(session.id);
    const errorEvent = events.find(event => event.type === 'error');
    expect((errorEvent?.data as any)?.message).toContain('Error: RetriableError: WritableIterable is closed');
    expect(events.some(event => event.type === 'completed')).toBe(false);

    const updatedSession = await h.runtime.getSession(session.id);
    expect(updatedSession?.state).toBe('idle');
    expect(updatedSession?.error).toContain('Error: RetriableError: WritableIterable is closed');

    expect(turnEvents.at(-1)).toMatchObject({
      kind: 'failed',
      taskId: task.id,
      error: expect.stringContaining('Error: RetriableError: WritableIterable is closed')
    });
    expect(turnEvents.at(-1)?.summary ?? '').toBe('');

    // 会话必须保持可复用：下一轮正常输出能继续完成。
    h.driver.send = vi.fn(async () => {
      h.emit({ type: 'text', data: { text: '恢复后正常完成。' } });
      h.emit({ type: 'completed', data: { stopReason: 'end_turn' } });
    });
    const next = await h.runtime.send(session.id, '重试一下');
    expect(next.status).toBe('completed');
    expect(next.finalText).toBe('恢复后正常完成。');

    await h.runtime.shutdown();
    h.repos.close();
  });

  it('marks turn failed when assistant text chunk carries trailing agent_stream_error suffix (#132)', async () => {
    const h = harness({
      onSend: emit => {
        emit({ type: 'text', data: { text: 'partial response...\n\nError: RetriableError: WritableIterable is closed' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });

    const task = await h.runtime.send(session.id, '排查这个问题');
    expect(task.status).toBe('failed');
    expect(task.finalText).toBe('');
    const events = await h.runtime.getEvents(session.id);
    const errorEvent = events.find(event => event.type === 'error');
    expect((errorEvent?.data as any)?.message).toContain('Error: RetriableError: WritableIterable is closed');
    const updatedSession = await h.runtime.getSession(session.id);
    expect(updatedSession?.error).toContain('Error: RetriableError: WritableIterable is closed');

    await h.runtime.shutdown();
    h.repos.close();
  });

  it('marks turn failed and surfaces detail when unrecovered compaction failed status follows pre-tool prose (#124)', async () => {
    const h = harness({
      onSend: emit => {
        emit({ type: 'text', data: { text: '好的，我先读取文件。' } });
        emit({ type: 'tool_call', data: { id: 't1', name: 'read', input: 'README.md', status: 'running' } });
        emit({ type: 'tool_result', data: { id: 't1', name: 'read', output: 'ok', status: 'completed' } });
        emit({ type: 'status', data: { state: 'compaction', phase: 'start' } });
        emit({ type: 'status', data: { state: 'compaction', phase: 'failed', detail: 'context window exceeded' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });

    const task = await h.runtime.send(session.id, '分析一下仓库');
    expect(task.status).toBe('failed');
    expect(task.finalText).toBe('');
    const updatedSession = await h.runtime.getSession(session.id);
    expect(updatedSession?.state).toBe('idle');
    expect(updatedSession?.error).toContain('context window exceeded');
    const errorEvent = (await h.runtime.getEvents(session.id)).find(event => event.type === 'error');
    expect((errorEvent?.data as any)?.message).toContain('context window exceeded');

    await h.runtime.shutdown();
    h.repos.close();
  });

  it('surfaces stream/compaction failure detail even when no assistant text was emitted or a tool remained unresolved (#124)', async () => {
    const h1 = harness({
      onSend: emit => {
        emit({ type: 'tool_call', data: { id: 't1', name: 'bash', status: 'running' } });
        emit({ type: 'status', data: { state: 'agent_stream_error', detail: 'Error: T: [resource_exhausted] Error' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });
    await h1.runtime.initialize([agent]);
    const result = await h1.runtime.runOnce({ agentId: 'mock', prompt: 'run check' });
    expect(result.status).toBe('failed');
    expect(result.text).toBe('');
    expect(result.error).toContain('Error: T: [resource_exhausted] Error');
    await h1.runtime.shutdown();
    h1.repos.close();
  });

  it('does not treat whitespace or non-prose events after agent_stream_error as recovery (#124)', async () => {
    const h = harness({
      onSend: emit => {
        emit({ type: 'text', data: { text: '先看一下目录。' } });
        emit({ type: 'tool_call', data: { id: 't1', name: 'ls', status: 'running' } });
        emit({ type: 'tool_result', data: { id: 't1', name: 'ls', output: '.', status: 'completed' } });
        emit({ type: 'status', data: { state: 'agent_stream_error', detail: 'Error: RetriableError: stream reset' } });
        emit({ type: 'text', data: { text: '   \n  ' } });
        emit({ type: 'thinking', data: { text: '再试一下' } });
        emit({ type: 'status', data: { state: 'usage', used: 1200, size: 200000 } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const task = await h.runtime.send(session.id, '查一下');
    expect(task.status).toBe('failed');
    expect(task.finalText).toBe('');
    expect((await h.runtime.getSession(session.id))?.error).toContain('Error: RetriableError: stream reset');
    await h.runtime.shutdown();
    h.repos.close();
  });

  it('completes normally when recovery assistant prose follows an earlier stream error or compaction failure (#124)', async () => {
    let turn = 0;
    const h = harness({
      onSend: emit => {
        turn += 1;
        if (turn === 1) {
          emit({ type: 'text', data: { text: '我先查一下代码。' } });
          emit({ type: 'tool_call', data: { id: 't1', name: 'read', status: 'running' } });
          emit({ type: 'tool_result', data: { id: 't1', name: 'read', output: 'ok', status: 'completed' } });
          emit({ type: 'status', data: { state: 'agent_stream_error', detail: 'Error: RetriableError: temporary reset' } });
          emit({ type: 'text', data: { text: '已自动重试并定位问题：缺少状态错误检查。' } });
          emit({ type: 'completed', data: { stopReason: 'end_turn' } });
          return;
        }
        if (turn === 2) {
          emit({ type: 'status', data: { state: 'compaction', phase: 'start' } });
          emit({ type: 'status', data: { state: 'compaction', phase: 'failed', detail: 'transient 502' } });
          emit({ type: 'text', data: { text: '压缩失败后继续作答：结论已同步。' } });
          emit({ type: 'tool_call', data: { id: 'send', name: 'group send', status: 'running' } });
          emit({ type: 'tool_result', data: { id: 'send', name: 'group send', output: 'ok', status: 'completed' } });
          emit({ type: 'completed', data: { stopReason: 'end_turn' } });
          return;
        }
        // 第三轮：正常完成的 compaction 绝不被误伤。
        emit({ type: 'text', data: { text: '先总结一下。' } });
        emit({ type: 'status', data: { state: 'compaction', phase: 'start' } });
        emit({ type: 'status', data: { state: 'compaction', phase: 'completed' } });
        emit({ type: 'tool_call', data: { id: 'done', name: 'group send', status: 'running' } });
        emit({ type: 'tool_result', data: { id: 'done', name: 'group send', output: 'ok', status: 'completed' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });

    const t1 = await h.runtime.send(session.id, 'first');
    expect(t1.status).toBe('completed');
    expect(t1.finalText).toBe('已自动重试并定位问题：缺少状态错误检查。');

    const t2 = await h.runtime.send(session.id, 'second');
    expect(t2.status).toBe('completed');
    expect(t2.finalText).toBe('压缩失败后继续作答：结论已同步。');

    const t3 = await h.runtime.send(session.id, 'third');
    expect(t3.status).toBe('completed');
    expect(t3.finalText).toBe('先总结一下。');

    expect((await h.runtime.getEvents(session.id)).some(event => event.type === 'error')).toBe(false);
    await h.runtime.shutdown();
    h.repos.close();
  });

  it('keeps interrupted outcome when cancelled stopReason arrives after agent_stream_error (#124)', async () => {
    const h = harness({
      onSend: emit => {
        emit({ type: 'status', data: { state: 'agent_stream_error', detail: 'Error: RetriableError: canceled' } });
        emit({ type: 'completed', data: { stopReason: 'cancelled' } });
      }
    });
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: 'mock' });
    const task = await h.runtime.send(session.id, 'cancel me');
    expect(task.status).toBe('interrupted');
    await h.runtime.shutdown();
    h.repos.close();
  });

  it('reports active turns, queued tasks, and lastActivityAt accurately in getActivitySnapshot()', async () => {
    const gate = deferred();
    const h = harness();
    h.driver.send = vi.fn(async prompt => {
      if (prompt === 'first') await gate.promise;
      h.emit({ type: 'text', data: { text: `ok:${prompt}` } });
    });
    await h.runtime.initialize([agent]);
    expect(h.runtime.getActivitySnapshot()).toMatchObject({
      activeTurns: 0,
      activeTasks: 0,
      queuedTasks: 0,
      pendingStarts: 0,
      pendingPermissions: 0
    });

    const session = await h.runtime.start({ agentId: 'mock' });
    const first = await h.runtime.dispatch(session.id, 'first', 'queue');
    await vi.waitFor(() => expect(h.driver.send).toHaveBeenCalledWith('first'));
    const second = await h.runtime.dispatch(session.id, 'second', 'queue');

    const busySnap = h.runtime.getActivitySnapshot();
    expect(busySnap.activeTurns).toBe(1);
    expect(busySnap.activeTasks).toBe(1);
    expect(busySnap.queuedTasks).toBe(1);
    expect(typeof busySnap.lastActivityAt).toBe('number');

    gate.resolve();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === first.id)?.status).toBe('completed'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(t => t.id === second.id)?.status).toBe('completed'));
    await vi.waitFor(() => expect(h.runtime.getActivitySnapshot()).toMatchObject({
      activeTurns: 0,
      activeTasks: 0,
      queuedTasks: 0,
      activeQueueRuns: 0
    }));

    await h.runtime.shutdown();
    h.repos.close();
  });
});
