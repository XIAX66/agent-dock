import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  now,
  RuntimeError,
  type AgentEvent,
  type ChannelReplyContext,
  type RepositoryBundle,
  type RuntimeTurnEvent,
  type RuntimeTurnStartedEvent,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import type { AssistantTask } from '../assistant/types.js';
import { publicLarkConfig, readLarkConfigs, saveLarkConfig, type SaveLarkConfigInput } from './config.js';
import { createSessionRunningTasksProvider } from './running-tasks.js';
import { executeSuperagentCommand, parseSuperagentCommand } from './superagent-command.js';
import { LarkTurnTracker } from './turn-tracker.js';
import { LarkTurnSyncService, type LarkTurnSyncCardPort, type LarkTurnSyncRuntime } from './turn-sync.js';

const bundles: RepositoryBundle[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  for (const bundle of bundles.splice(0)) bundle.close();
});

function createTestRepos() {
  const bundle = createRepositories(':memory:');
  bundles.push(bundle);
  return bundle;
}

async function seedBot(repos: RepositoryBundle, overrides: SaveLarkConfigInput = {}) {
  return (await saveLarkConfig(repos.config, undefined, {
    appId: 'cli_super_bot',
    appSecret: 'secret_super_123',
    name: '编排助手机器人',
    defaultAgentId: 'claude',
    listening: true,
    pushIntervalMs: 500,
    ...overrides
  }))[0]!;
}

class FakeSyncRuntime implements LarkTurnSyncRuntime {
  private readonly emitter = new EventEmitter();
  private readonly sessions = new Map<string, Session>();
  private readonly tasks = new Map<string, TaskRecord[]>();
  private readonly events = new Map<string, AgentEvent[]>();

  addSession(session: Partial<Session> & { id: string }) {
    const full: Session = {
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp/ws',
      permissionMode: 'full-trust',
      runId: `run_${session.id}`,
      createdAt: now(),
      updatedAt: now(),
      ...session
    };
    this.sessions.set(full.id, full);
    return full;
  }

  addTask(task: TaskRecord) {
    this.tasks.set(task.sessionId, [...(this.tasks.get(task.sessionId) ?? []), task]);
  }

  pushSessionEvent(sessionId: string, event: AgentEvent) {
    this.events.set(sessionId, [...(this.events.get(sessionId) ?? []), event]);
    this.emitter.emit(`session:${sessionId}`, event);
  }

  emitStart(event: RuntimeTurnStartedEvent) {
    this.emitter.emit('turn_start', event);
  }

  emitTurn(event: RuntimeTurnEvent) {
    this.emitter.emit('turn', event);
  }

  async getSession(id: string) { return this.sessions.get(id); }
  async getTasks(id: string) { return this.tasks.get(id) ?? []; }
  async getRecentEvents(id: string, limit: number) { return (this.events.get(id) ?? []).slice(-limit); }
  async getEvents(id: string) { return this.events.get(id) ?? []; }

  subscribe(sessionId: string, listener: (event: AgentEvent) => void) {
    this.emitter.on(`session:${sessionId}`, listener);
    return () => this.emitter.off(`session:${sessionId}`, listener);
  }

  onTurnStart(listener: (event: RuntimeTurnStartedEvent) => void) {
    this.emitter.on('turn_start', listener);
    return () => this.emitter.off('turn_start', listener);
  }

  onTurnEvent(listener: (event: RuntimeTurnEvent) => void) {
    this.emitter.on('turn', listener);
    return () => this.emitter.off('turn', listener);
  }
}

function fakeCardService() {
  let seq = 0;
  const send = vi.fn(async (input?: { chatId?: string; receiveId?: string }) => ({ messageId: `om_card_${++seq}`, chatId: input?.chatId ?? input?.receiveId ?? 'oc_chat' }));
  const reply = vi.fn(async () => ({ messageId: `om_reply_card_${++seq}`, chatId: 'oc_chat' }));
  const update = vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_chat' }));
  const sendText = vi.fn(async (input?: { chatId?: string; receiveId?: string }) => ({ messageId: `om_text_${++seq}`, chatId: input?.chatId ?? input?.receiveId ?? 'oc_chat' }));
  const replyText = vi.fn(async () => ({ messageId: `om_reply_text_${++seq}`, chatId: 'oc_chat' }));
  const listChatMessages = vi.fn(async () => ({ items: [], hasMore: false }));
  return { send, reply, update, sendText, replyText, listChatMessages } satisfies LarkTurnSyncCardPort;
}

describe('Lark SuperAgent Config, Slash Command & Async Callback', () => {
  it('persists and reloads bot-level superagent config with safe defaults and public exposure', async () => {
    const repos = createTestRepos();
    const saved = await seedBot(repos, {
      superagent: {
        defaultMode: 'on',
        deliveryFormat: 'agent_text',
        orchestratorReplyMode: 'final_only',
        subtaskVisibility: 'milestones',
        threadCollapse: false
      }
    });
    expect(saved.superagent).toEqual({
      defaultMode: 'on',
      deliveryFormat: 'agent_text',
      orchestratorReplyMode: 'final_only',
      subtaskVisibility: 'milestones',
      threadCollapse: false
    });

    const reloaded = await readLarkConfigs(repos.config);
    expect(reloaded[0]?.superagent).toEqual(saved.superagent);

    const pub = publicLarkConfig(reloaded[0]!, new Set(['cli_super_bot']), new Set());
    expect(pub.superagent).toEqual(saved.superagent);
  });

  it('parses and executes /superagent slash commands including follow-up prompts and worker rejection', async () => {
    expect(parseSuperagentCommand('/superagent')).toEqual({ kind: 'status' });
    expect(parseSuperagentCommand('/superagent status')).toEqual({ kind: 'status' });
    expect(parseSuperagentCommand('/superagent on')).toEqual({ kind: 'set', mode: 'on' });
    expect(parseSuperagentCommand('/superagent once 帮我并行查两个服务')).toEqual({
      kind: 'set',
      mode: 'once',
      followUpPrompt: '帮我并行查两个服务'
    });
    expect(parseSuperagentCommand('/superagent bogus')).toEqual({ kind: 'help', invalidArg: 'bogus' });

    const setOrchestratorMode = vi.fn(async (id: string, patch: { orchestratorMode?: 'off' | 'on' | 'once' | null }) => ({
      id,
      orchestratorMode: patch.orchestratorMode ?? 'off',
      orchestrationDepth: 0,
      orchestratorMaxDepth: 1
    }));
    const session: Session = {
      id: 'ses_lark_1',
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp',
      source: 'lark',
      runId: 'run_1',
      orchestratorMode: 'off',
      orchestrationDepth: 0,
      createdAt: now(),
      updatedAt: now()
    };

    const resOn = await executeSuperagentCommand(
      { setOrchestratorMode },
      session,
      parseSuperagentCommand('/superagent once 并行分析三个目录')!
    );
    expect(resOn.ok).toBe(true);
    expect(resOn.mode).toBe('once');
    expect(resOn.followUpPrompt).toBe('并行分析三个目录');
    expect(setOrchestratorMode).toHaveBeenCalledWith('ses_lark_1', { orchestratorMode: 'once' });

    const resBlocked = await executeSuperagentCommand(
      { setOrchestratorMode },
      { ...session, orchestrationDepth: 1 },
      parseSuperagentCommand('/superagent on')!,
      {
        validate: async () => {
          throw new RuntimeError('CANNOT_ENABLE_ORCHESTRATOR_ON_WORKER', '子工作会话禁止开启 SuperAgent', 409);
        }
      }
    );
    expect(resBlocked.ok).toBe(false);
    expect(resBlocked.plainText).toContain('子工作会话禁止开启 SuperAgent');
  });

  it('pushes async supervision agent_text conclusions back via persisted ChannelReplyContext (even without permanent handover) and enforces final_only wave gating', async () => {
    const repos = createTestRepos();
    await seedBot(repos, {
      superagent: {
        defaultMode: 'on',
        deliveryFormat: 'agent_text',
        orchestratorReplyMode: 'final_only',
        subtaskVisibility: 'silent',
        threadCollapse: true
      }
    });

    const runtime = new FakeSyncRuntime();
    const cardService = fakeCardService();
    const tracker = new LarkTurnTracker();
    const replyCtx: ChannelReplyContext = {
      channel: 'lark',
      appId: 'cli_super_bot',
      chatId: 'oc_external_group',
      chatType: 'group',
      triggerMessageId: 'om_origin_99',
      replyInThread: true,
      orchestratorReplyMode: 'final_only',
      deliveryFormat: 'agent_text',
      subtaskVisibility: 'silent'
    };

    // Session is a plain web session routed temporarily from Lark (no permanent handover binding!)
    runtime.addSession({ id: 'ses_orch_1', source: 'web', orchestratorMode: 'on' });

    const assistantTasks: AssistantTask[] = [
      {
        id: 'atask_a',
        ownerSessionId: 'ses_orch_1',
        replyContext: replyCtx,
        title: '子任务 A',
        notes: '',
        doneWhen: ['ok'],
        state: 'closed',
        outcome: 'accepted',
        round: 0,
        plan: false,
        sessionId: 'ses_side_a',
        createdAt: now(),
        updatedAt: now()
      },
      {
        id: 'atask_b',
        ownerSessionId: 'ses_orch_1',
        replyContext: replyCtx,
        title: '子任务 B',
        notes: '',
        doneWhen: ['ok'],
        state: 'running',
        round: 0,
        plan: false,
        sessionId: 'ses_side_b',
        createdAt: now(),
        updatedAt: now()
      }
    ];

    const sync = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      assistant: {
        mainSessionId: 'ses_main',
        findTaskBySession: (sid) => assistantTasks.find(t => t.sessionId === sid),
        listTasks: () => assistantTasks
      }
    });
    sync.start();
    cleanups.push(() => sync.close());

    // Wave 1: atask_b is still running -> final_only must suppress intermediate supervision reply!
    tracker.recordTurnReplyContext('turn_sup_1', replyCtx, ['atask_a']);
    const supTask1: TaskRecord = {
      id: 'turn_sup_1',
      sessionId: 'ses_orch_1',
      prompt: '📋 督办 · 1 个事项有变化',
      sentPrompt: '- [review] 子任务 A',
      origin: 'injected',
      status: 'completed',
      finalText: '子任务 A 已完成，还在等子任务 B。',
      createdAt: now(),
      updatedAt: now()
    };
    runtime.addTask(supTask1);
    const outcome1 = await sync.handleTurnEvent({
      id: 'evt_sup_1',
      sessionId: 'ses_orch_1',
      sessionSource: 'web',
      taskId: 'turn_sup_1',
      taskOrigin: 'injected',
      kind: 'completed',
      timestamp: now(),
      finalText: supTask1.finalText!
    });
    expect(outcome1.action).toBe('skipped');
    expect(cardService.replyText).not.toHaveBeenCalled();
    expect(cardService.sendText).not.toHaveBeenCalled();
    expect(cardService.send).not.toHaveBeenCalled();

    // Wave 2: atask_b settles -> final_only releases final summarized agent_text back to om_origin_99 in thread!
    assistantTasks[1]!.state = 'closed';
    assistantTasks[1]!.outcome = 'accepted';
    tracker.recordTurnReplyContext('turn_sup_2', replyCtx, ['atask_b']);
    const supTask2: TaskRecord = {
      id: 'turn_sup_2',
      sessionId: 'ses_orch_1',
      prompt: '📋 督办 · 1 个事项有变化',
      sentPrompt: '- [review] 子任务 B',
      origin: 'injected',
      status: 'completed',
      finalText: '所有子任务均已验收完成：A 与 B 均通过。',
      createdAt: now(),
      updatedAt: now()
    };
    runtime.addTask(supTask2);
    const outcome2 = await sync.handleTurnEvent({
      id: 'evt_sup_2',
      sessionId: 'ses_orch_1',
      sessionSource: 'web',
      taskId: 'turn_sup_2',
      taskOrigin: 'injected',
      kind: 'completed',
      timestamp: now(),
      finalText: supTask2.finalText!
    });
    expect(outcome2.action).toBe('synced_text');
    expect(cardService.replyText).toHaveBeenCalledTimes(1);
    expect(cardService.replyText).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'om_origin_99',
      replyInThread: true,
      text: expect.stringContaining('所有子任务均已验收完成：A 与 B 均通过。')
    }));
  });

  it('supports subtaskVisibility modes: silent (no subtask noise), milestones (deduped node notices), and verbose (thread-collapsed side-chat sync)', async () => {
    const repos = createTestRepos();
    await seedBot(repos, {
      superagent: {
        defaultMode: 'on',
        deliveryFormat: 'agent_text',
        orchestratorReplyMode: 'all',
        subtaskVisibility: 'milestones',
        threadCollapse: true
      }
    });
    const runtime = new FakeSyncRuntime();
    const cardService = fakeCardService();
    const tracker = new LarkTurnTracker();

    const makeReplyCtx = (visibility: 'silent' | 'milestones' | 'verbose'): ChannelReplyContext => ({
      channel: 'lark',
      appId: 'cli_super_bot',
      chatId: 'oc_group_vis',
      chatType: 'group',
      triggerMessageId: 'om_vis_root',
      replyInThread: true,
      subtaskVisibility: visibility,
      deliveryFormat: 'agent_text'
    });

    const verboseTask: AssistantTask = {
      id: 'atask_verbose',
      ownerSessionId: 'ses_orch',
      replyContext: makeReplyCtx('verbose'),
      title: '详细过程子任务',
      notes: '',
      doneWhen: ['ok'],
      state: 'running',
      round: 0,
      plan: false,
      sessionId: 'ses_side_verbose',
      createdAt: now(),
      updatedAt: now()
    };
    const silentTask: AssistantTask = {
      ...verboseTask,
      id: 'atask_silent',
      sessionId: 'ses_side_silent',
      replyContext: makeReplyCtx('silent')
    };
    const milestoneTask: AssistantTask = {
      ...verboseTask,
      id: 'atask_milestone',
      title: '关键节点子任务',
      sessionId: 'ses_side_milestone',
      replyContext: makeReplyCtx('milestones')
    };

    runtime.addSession({ id: 'ses_side_silent', source: 'side-chat', sourceId: 'ses_orch', orchestrationDepth: 1 });
    runtime.addSession({ id: 'ses_side_verbose', source: 'side-chat', sourceId: 'ses_orch', orchestrationDepth: 1 });

    const allTasks = [verboseTask, silentTask, milestoneTask];
    const sync = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      assistant: {
        mainSessionId: 'ses_main',
        findTaskBySession: (sid) => allTasks.find(t => t.sessionId === sid),
        listTasks: () => allTasks
      }
    });
    sync.start();
    cleanups.push(() => sync.close());

    // 1. silent -> milestone hook & side-chat turn both suppressed
    const silentMs = await sync.handleAssistantTaskMutated(silentTask);
    expect(silentMs.sent).toBe(false);
    const silentTurn: TaskRecord = {
      id: 'turn_silent_1',
      sessionId: 'ses_side_silent',
      prompt: 'do silent work',
      status: 'completed',
      finalText: 'quiet internal trace',
      createdAt: now(),
      updatedAt: now()
    };
    runtime.addTask(silentTurn);
    const silentOutcome = await sync.handleTurnEvent({
      id: 'evt_silent_1',
      sessionId: 'ses_side_silent',
      sessionSource: 'side-chat',
      taskId: 'turn_silent_1',
      kind: 'completed',
      timestamp: now(),
      finalText: silentTurn.finalText!
    });
    expect(silentOutcome.action).toBe('skipped');
    expect(cardService.replyText).not.toHaveBeenCalled();

    // 2. milestones -> sends deduplicated start & review notifications into trigger thread
    const msStart1 = await sync.handleAssistantTaskMutated(milestoneTask);
    const msStart2 = await sync.handleAssistantTaskMutated(milestoneTask); // duplicate same state must be deduped
    expect(msStart1.sent).toBe(true);
    expect(msStart2.sent).toBe(false);
    expect(cardService.replyText).toHaveBeenCalledTimes(1);
    expect(cardService.replyText).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: 'om_vis_root',
      replyInThread: true,
      text: expect.stringContaining('子任务已启动：关键节点子任务')
    }));

    const msReview = await sync.handleAssistantTaskMutated({ ...milestoneTask, state: 'review' });
    expect(msReview.sent).toBe(true);
    expect(cardService.replyText).toHaveBeenCalledTimes(2);
    expect(cardService.replyText).toHaveBeenLastCalledWith(expect.objectContaining({
      text: expect.stringContaining('子任务已汇报，等待编排验收：关键节点子任务')
    }));

    // 3. verbose -> forwards side-chat turn output into trigger thread
    const verboseTurn: TaskRecord = {
      id: 'turn_verbose_1',
      sessionId: 'ses_side_verbose',
      prompt: 'check logs',
      status: 'completed',
      finalText: '子会话输出了详细诊断结果',
      createdAt: now(),
      updatedAt: now()
    };
    runtime.addTask(verboseTurn);
    const verboseOutcome = await sync.handleTurnEvent({
      id: 'evt_verbose_1',
      sessionId: 'ses_side_verbose',
      sessionSource: 'side-chat',
      taskId: 'turn_verbose_1',
      kind: 'completed',
      timestamp: now(),
      finalText: verboseTurn.finalText!
    });
    expect(verboseOutcome.action).toBe('synced_text');
    expect(cardService.replyText).toHaveBeenCalledTimes(3);
    expect(cardService.replyText).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: 'om_vis_root',
      replyInThread: true,
      text: expect.stringContaining('子会话输出了详细诊断结果')
    }));
  });

  it('scopes running-tasks provider per orchestrator session without leaking across owners or querying on plain sessions', async () => {
    const listTasks = vi.fn(() => [
      { id: 'atask_main', ownerSessionId: 'ses_main', title: '主猫任务', state: 'running' as const, sessionId: 'ses_w_main' },
      { id: 'atask_lark_orch', ownerSessionId: 'ses_lark_orch', title: '飞书群编排任务', state: 'running' as const, sessionId: 'ses_w_lark' }
    ]);
    const sessions = new Map<string, Pick<Session, 'id' | 'source' | 'orchestratorMode'>>([
      ['ses_main', { id: 'ses_main', source: 'assistant-main' }],
      ['ses_lark_orch', { id: 'ses_lark_orch', source: 'lark', orchestratorMode: 'on' }],
      ['ses_lark_plain', { id: 'ses_lark_plain', source: 'lark', orchestratorMode: 'off' }]
    ]);
    const provider = createSessionRunningTasksProvider({
      listTasks,
      getMainSessionId: () => 'ses_main',
      getSession: (id) => sessions.get(id)
    });

    // Plain lark session: returns [] and does NOT invoke listTasks
    expect(await provider('ses_lark_plain', { sessionSource: 'lark' })).toEqual([]);
    expect(listTasks).not.toHaveBeenCalled();

    // SuperAgent lark session: returns ONLY its own running task
    expect(await provider('ses_lark_orch', { sessionSource: 'lark' })).toEqual([
      { id: 'atask_lark_orch', title: '飞书群编排任务', sessionId: 'ses_w_lark' }
    ]);

    // Main session: returns ONLY main's running task
    expect(await provider('ses_main', { sessionSource: 'assistant-main' })).toEqual([
      { id: 'atask_main', title: '主猫任务', sessionId: 'ses_w_main' }
    ]);
  });
});
