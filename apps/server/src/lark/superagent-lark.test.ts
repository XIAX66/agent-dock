import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  DEFAULT_LARK_SUPERAGENT_CONFIG,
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
import { LARK_ASK_ACTION_PICK, LARK_ASK_CARD_CHANNEL } from './ask-user-question-card.js';
import { publicLarkConfig, readLarkConfigs, saveLarkConfig, type SaveLarkConfigInput } from './config.js';
import { LarkMessageCoordinator } from './listener.js';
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
  const targetAppId = overrides.appId ?? 'cli_super_bot';
  const saved = await saveLarkConfig(repos.config, undefined, {
    appId: targetAppId,
    appSecret: 'secret_super_123',
    name: '编排助手机器人',
    defaultAgentId: 'claude',
    listening: true,
    pushIntervalMs: 500,
    ...overrides
  });
  return saved.find(bot => bot.appId === targetAppId) ?? saved[0]!;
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

  it('defaults threadCollapse to false and keeps main-stream supervision, interactive cards, group send --final dedup, and card callbacks in the main stream (#127)', async () => {
    expect(DEFAULT_LARK_SUPERAGENT_CONFIG.threadCollapse).toBe(false);

    const repos = createTestRepos();
    const defaultBot = await seedBot(repos, {
      groupToolsEnabled: true,
      groupToolsAllowSend: true
    });
    expect(defaultBot.superagent?.threadCollapse).toBe(false);

    // Even when a bot explicitly opts into threadCollapse: true (or carried it from older versions),
    // top-level group turns must keep replyInThread: false and only set subtaskThreadCollapse: true.
    const optedInBot = await seedBot(repos, {
      appId: 'cli_super_127',
      groupToolsEnabled: true,
      groupToolsAllowSend: true,
      superagent: {
        defaultMode: 'on',
        deliveryFormat: 'card',
        orchestratorReplyMode: 'all',
        subtaskVisibility: 'milestones',
        threadCollapse: true
      }
    });

    const tracker = new LarkTurnTracker();
    const runtime = new FakeSyncRuntime();
    const mainSession = runtime.addSession({
      id: 'ses_issue127_main',
      source: 'lark',
      sourceId: 'cli_super_127:oc_group_127:group:chat',
      orchestratorMode: 'on'
    });
    const dispatchedPrompts: Array<{ prompt: string; agentPrompt?: string }> = [];
    let capturedReplyCtx: ChannelReplyContext | undefined;

    const coordRuntime = {
      start: vi.fn(async () => mainSession),
      getSession: vi.fn(async (id: string) => runtime.getSession(id)),
      listSessions: vi.fn(async () => [mainSession]),
      subscribe: (id: string, listener: (event: AgentEvent) => void) => runtime.subscribe(id, listener),
      send: vi.fn(async () => undefined),
      dispatch: vi.fn(async (_sid: string, prompt: string, _mode: string, agentPrompt?: string) => {
        dispatchedPrompts.push({ prompt, agentPrompt });
        // Capture the active reply context at the exact moment a background task would be started
        if (!capturedReplyCtx) {
          capturedReplyCtx = tracker.getActiveSessionReplyContext(mainSession.id);
        }
        return { id: `rtask_${dispatchedPrompts.length}`, status: 'running' };
      }),
      interrupt: vi.fn(async () => undefined)
    };

    const replyCardCalls: Array<Record<string, unknown>> = [];
    const sendCardCalls: Array<Record<string, unknown>> = [];
    const sendInteractiveCalls: Array<Record<string, unknown>> = [];
    const replyInteractiveCalls: Array<Record<string, unknown>> = [];
    const sendTextCalls: Array<Record<string, unknown>> = [];
    const replyTextCalls: Array<Record<string, unknown>> = [];
    let msgSeq = 0;

    const larkService = {
      addReaction: vi.fn(async () => ({ reactionId: 'react_1' })),
      deleteReaction: vi.fn(async () => undefined),
      send: vi.fn(async (input: Record<string, unknown>) => {
        sendCardCalls.push(input);
        return { messageId: `om_send_card_${++msgSeq}`, chatId: 'oc_group_127' };
      }),
      reply: vi.fn(async (input: Record<string, unknown>) => {
        replyCardCalls.push(input);
        return { messageId: `om_reply_card_${++msgSeq}`, chatId: 'oc_group_127' };
      }),
      update: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_group_127' })),
      sendText: vi.fn(async (input: Record<string, unknown>) => {
        sendTextCalls.push(input);
        return { messageId: `om_send_text_${++msgSeq}`, chatId: 'oc_group_127' };
      }),
      replyText: vi.fn(async (input: Record<string, unknown>) => {
        replyTextCalls.push(input);
        return { messageId: `om_reply_text_${++msgSeq}`, chatId: 'oc_group_127' };
      }),
      sendInteractiveCard: vi.fn(async (input: Record<string, unknown>) => {
        sendInteractiveCalls.push(input);
        return { messageId: `om_send_plugin_${++msgSeq}`, chatId: 'oc_group_127' };
      }),
      replyInteractiveCard: vi.fn(async (input: Record<string, unknown>) => {
        replyInteractiveCalls.push(input);
        return { messageId: `om_reply_plugin_${++msgSeq}`, chatId: 'oc_group_127' };
      }),
      updateInteractiveCard: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_group_127' })),
      getUserName: vi.fn(async () => 'AX'),
      getChat: vi.fn(async () => ({ chatId: 'oc_group_127', name: '测试群', userCount: 2 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false }))
    };

    const coordinator = new LarkMessageCoordinator(
      coordRuntime as any,
      larkService as any,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      tracker,
      5
    );
    cleanups.push(() => coordinator.stop());

    // Step 1: User sends a top-level message in the main group stream (no threadId)
    await coordinator.handle({
      messageId: 'om_top_root_127',
      chatId: 'oc_group_127',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 帮我跑后台分析' }),
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      mentions: [{ key: '@bot', name: 'bot', openId: 'ou_bot' }]
    }, optedInBot);
    await vi.waitFor(() => expect(dispatchedPrompts).toHaveLength(1));

    // Initial card is in main stream (not replyInThread), and persisted replyContext distinguishes
    // main-stream replyInThread: false from opt-in subtaskThreadCollapse: true!
    expect(replyCardCalls[0]?.replyInThread).toBeUndefined();
    expect(capturedReplyCtx).toMatchObject({
      channel: 'lark',
      appId: 'cli_super_127',
      chatId: 'oc_group_127',
      chatType: 'group',
      triggerMessageId: 'om_top_root_127',
      replyInThread: false,
      subtaskThreadCollapse: true
    });
    expect(capturedReplyCtx?.threadId).toBeUndefined();

    // Complete initial turn
    runtime.pushSessionEvent(mainSession.id, {
      id: 'ev_init_done',
      sessionId: mainSession.id,
      sequence: 1,
      type: 'task',
      timestamp: now(),
      data: { task: { id: 'rtask_1', status: 'completed' } }
    });

    const subtask: AssistantTask = {
      id: 'atask_127_sub',
      ownerSessionId: mainSession.id,
      replyContext: capturedReplyCtx,
      title: '后台排查子任务',
      notes: '',
      doneWhen: ['ok'],
      state: 'running',
      round: 0,
      plan: false,
      sessionId: 'ses_side_127',
      createdAt: now(),
      updatedAt: now()
    };
    const defaultSubtask: AssistantTask = {
      ...subtask,
      id: 'atask_127_default',
      replyContext: { ...capturedReplyCtx!, subtaskThreadCollapse: false }
    };

    const sync = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => larkService as unknown as LarkTurnSyncCardPort,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      assistant: {
        mainSessionId: 'ses_other_main',
        findTaskBySession: sid => (sid === 'ses_side_127' ? subtask : undefined),
        listTasks: () => [subtask]
      }
    });
    sync.start();
    cleanups.push(() => sync.close());

    // Step 2: Subtask milestones respect subtaskThreadCollapse (thread when opted in, main stream when off)
    await sync.handleAssistantTaskMutated(subtask);
    expect(replyTextCalls).toHaveLength(1);
    expect(replyTextCalls[0]).toMatchObject({ messageId: 'om_top_root_127', replyInThread: true });

    await sync.handleAssistantTaskMutated(defaultSubtask);
    expect(sendTextCalls).toHaveLength(1);
    expect(sendTextCalls[0]).toMatchObject({ chatId: 'oc_group_127' });

    // Step 3a: Async supervision turn with trailing <agentdock-ask-user-question> stays in MAIN STREAM!
    const askXml = [
      '排查完成，请确认方案：',
      '<agentdock-ask-user-question id="ask_127_main" title="方案选择">',
      '  <question id="q1"><prompt>选哪个方案？</prompt><option value="a">方案 A</option><option value="b">方案 B</option></question>',
      '</agentdock-ask-user-question>'
    ].join('\n');
    tracker.recordTurnReplyContext('turn_sup_127_card', capturedReplyCtx!, [subtask.id]);
    runtime.addTask({
      id: 'turn_sup_127_card',
      sessionId: mainSession.id,
      prompt: '📋 督办 · 1 个事项有变化',
      sentPrompt: '- [review] 后台排查子任务',
      origin: 'injected',
      status: 'completed',
      finalText: askXml,
      createdAt: now(),
      updatedAt: now()
    });
    const supOutcome = await sync.handleTurnEvent({
      id: 'evt_sup_127_card',
      sessionId: mainSession.id,
      sessionSource: mainSession.source,
      sessionSourceId: mainSession.sourceId,
      taskId: 'turn_sup_127_card',
      taskOrigin: 'injected',
      kind: 'completed',
      timestamp: now(),
      finalText: askXml
    });
    expect(supOutcome).toMatchObject({ action: 'synced_card', chatId: 'oc_group_127' });
    expect(supOutcome).not.toHaveProperty('threadId');
    // Main-stream send + sendInteractiveCard (zero thread creation for supervision or interactive card!)
    expect(sendCardCalls).toHaveLength(1);
    expect(sendInteractiveCalls).toHaveLength(1);
    expect(replyInteractiveCalls).toHaveLength(0);

    // Step 3b: Async supervision turn where Agent runs `group send --final` to main stream deduplicates cleanly!
    const ts = Date.now();
    tracker.recordTurnReplyContext('turn_sup_127_dedup', capturedReplyCtx!, [subtask.id]);
    await sync.handleTurnStart({
      sessionId: mainSession.id,
      taskId: 'turn_sup_127_dedup',
      prompt: '📋 督办 · 1 个事项有变化',
      agentId: 'claude',
      taskOrigin: 'injected',
      sessionSource: mainSession.source,
      sessionSourceId: mainSession.sourceId,
      timestamp: new Date(ts).toISOString()
    });
    tracker.recordGroupSend({
      sessionId: mainSession.id,
      appId: 'cli_super_127',
      chatId: 'oc_group_127',
      messageId: 'om_group_final_main',
      timestamp: ts + 10,
      final: true
    });
    const dedupOutcome = await sync.handleTurnEvent({
      id: 'evt_sup_127_dedup',
      sessionId: mainSession.id,
      sessionSource: mainSession.source,
      sessionSourceId: mainSession.sourceId,
      taskId: 'turn_sup_127_dedup',
      taskOrigin: 'injected',
      kind: 'completed',
      timestamp: new Date(ts + 20).toISOString(),
      finalText: '已在群主流发送最终结论'
    });
    expect(dedupOutcome).toEqual({ action: 'skipped', reason: 'group_send_deduped' });
    expect(sendCardCalls).toHaveLength(1);

    // Step 4: User clicks an option on the interactive card -> follow-up card & prompt BOTH stay in MAIN STREAM!
    const savedAskMappings = await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL);
    expect(savedAskMappings).toHaveLength(1);
    const savedCard = JSON.parse(savedAskMappings[0]!.extra!);
    expect(savedCard.replyInThread).toBeUndefined();
    expect(savedCard.threadId).toBeUndefined();

    const clickRes = await coordinator.handleAction(
      {
        action: LARK_ASK_ACTION_PICK,
        card_id: savedCard.cardId,
        question_id: 'q1',
        option_value: 'a'
      },
      'ou_user_1',
      { openMessageId: savedCard.messageId, openChatId: 'oc_group_127' }
    );
    expect(clickRes.type).toBe('success');
    await vi.waitFor(() => expect(dispatchedPrompts).toHaveLength(2));

    // Follow-up 「飞书 · 卡片响应」 card must NOT have replyInThread: true!
    const followUpReplyCall = replyCardCalls[replyCardCalls.length - 1];
    expect(followUpReplyCall?.replyInThread).toBeUndefined();
    // System context accurately tells the Agent this turn is in the main group stream
    expect(dispatchedPrompts[1]?.agentPrompt).toContain('当前位于群主消息流');
  });

  it('backfills threadId on thread-scoped interactive cards and legacy card callbacks so follow-up turns never report missing thread_id while forceReplyInThread is active (#127)', async () => {
    const repos = createTestRepos();
    const bot = await seedBot(repos, {
      appId: 'cli_thread_127',
      groupToolsEnabled: true,
      groupToolsAllowSend: true
    });
    const tracker = new LarkTurnTracker();
    const runtime = new FakeSyncRuntime();
    const session = runtime.addSession({
      id: 'ses_thread_127',
      source: 'lark',
      sourceId: 'cli_thread_127:oc_grp_t127:group:chat',
      orchestratorMode: 'on'
    });

    const dispatchedPrompts: Array<{ prompt: string; agentPrompt?: string }> = [];
    const coordRuntime = {
      start: vi.fn(async () => session),
      getSession: vi.fn(async (id: string) => runtime.getSession(id)),
      listSessions: vi.fn(async () => [session]),
      subscribe: (id: string, listener: (event: AgentEvent) => void) => runtime.subscribe(id, listener),
      send: vi.fn(async () => undefined),
      dispatch: vi.fn(async (_sid: string, prompt: string, _mode: string, agentPrompt?: string) => {
        dispatchedPrompts.push({ prompt, agentPrompt });
        return { id: `rtask_t_${dispatchedPrompts.length}`, status: 'running' };
      }),
      interrupt: vi.fn(async () => undefined)
    };

    const replyCalls: Array<Record<string, unknown>> = [];
    const getMessage = vi.fn(async (messageId: string) => ({
      messageId,
      chatId: 'oc_grp_t127',
      messageType: 'interactive',
      createTime: '1700000000000',
      sender: { id: 'ou_bot', type: 'app' },
      rawContent: '{}',
      mentions: [],
      deleted: false,
      updated: false,
      threadId: 'omt_backfilled_legacy',
      rootId: 'om_legacy_root'
    }));

    const larkService = {
      addReaction: vi.fn(async () => ({ reactionId: 'r1' })),
      deleteReaction: vi.fn(async () => undefined),
      send: vi.fn(async () => ({ messageId: 'om_s', chatId: 'oc_grp_t127' })),
      reply: vi.fn(async (input: Record<string, unknown>) => {
        replyCalls.push(input);
        return { messageId: `om_rc_${replyCalls.length}`, chatId: 'oc_grp_t127' };
      }),
      update: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_grp_t127' })),
      sendText: vi.fn(async () => ({ messageId: 'om_st', chatId: 'oc_grp_t127' })),
      replyText: vi.fn(async () => ({ messageId: 'om_rt', chatId: 'oc_grp_t127', threadId: 'omt_created_sup', rootId: 'om_thread_root' })),
      sendInteractiveCard: vi.fn(async () => ({ messageId: 'om_sp', chatId: 'oc_grp_t127' })),
      replyInteractiveCard: vi.fn(async () => ({
        messageId: 'om_rp_1',
        chatId: 'oc_grp_t127',
        threadId: 'omt_created_sup',
        rootId: 'om_thread_root'
      })),
      updateInteractiveCard: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_grp_t127' })),
      getMessage,
      getUserName: vi.fn(async () => 'AX'),
      getChat: vi.fn(async () => ({ chatId: 'oc_grp_t127', name: '话题测试群', userCount: 2 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false }))
    };

    const sync = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => larkService as unknown as LarkTurnSyncCardPort,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    sync.start();
    cleanups.push(() => sync.close());

    const coordinator = new LarkMessageCoordinator(
      coordRuntime as any,
      larkService as any,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      tracker,
      5
    );
    cleanups.push(() => coordinator.stop());

    // Case 1: Thread-scoped supervision turn without initial threadId -> replyInteractiveCard returns threadId & persists it
    const threadReplyCtx: ChannelReplyContext = {
      channel: 'lark',
      appId: 'cli_thread_127',
      chatId: 'oc_grp_t127',
      chatType: 'group',
      triggerMessageId: 'om_thread_root',
      replyInThread: true
    };
    const askXml = [
      '请确认：',
      '<agentdock-ask-user-question id="ask_thread_backfill" title="话题确认">',
      '  <question id="q1"><prompt>继续吗？</prompt><option value="go">继续</option></question>',
      '</agentdock-ask-user-question>'
    ].join('\n');
    tracker.recordTurnReplyContext('turn_sup_thread_1', threadReplyCtx, ['atask_t1']);
    runtime.addTask({
      id: 'turn_sup_thread_1',
      sessionId: session.id,
      prompt: '📋 督办 · 1 个事项有变化',
      sentPrompt: '- [review] 话题任务',
      origin: 'injected',
      status: 'completed',
      finalText: askXml,
      createdAt: now(),
      updatedAt: now()
    });
    const out1 = await sync.handleTurnEvent({
      id: 'evt_sup_thread_1',
      sessionId: session.id,
      sessionSource: session.source,
      sessionSourceId: session.sourceId,
      taskId: 'turn_sup_thread_1',
      taskOrigin: 'injected',
      kind: 'completed',
      timestamp: now(),
      finalText: askXml
    });
    expect(out1).toMatchObject({ action: 'synced_card', threadId: 'omt_created_sup' });

    const persisted = (await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL)).map(m => JSON.parse(m.extra!));
    expect(persisted[0]).toMatchObject({
      replyToMessageId: 'om_thread_root',
      replyInThread: true,
      threadId: 'omt_created_sup',
      rootId: 'om_thread_root'
    });

    const click1 = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: persisted[0].cardId, question_id: 'q1', option_value: 'go' },
      'ou_user_1',
      { openMessageId: 'om_rp_1', openChatId: 'oc_grp_t127' }
    );
    expect(click1.type).toBe('success');
    await vi.waitFor(() => expect(dispatchedPrompts).toHaveLength(1));
    expect(replyCalls[0]?.replyInThread).toBe(true);
    expect(dispatchedPrompts[0]?.agentPrompt).toContain('当前消息 thread_id：omt_created_sup');
    expect(dispatchedPrompts[0]?.agentPrompt).toContain('--reply-to om_thread_root --in-thread');

    // Case 2: Legacy persisted card record with replyInThread: true and missing threadId -> backfilled via getMessage at callback time
    const legacyCardId = 'askc_legacy_127';
    await repos.channelMappings.save({
      id: `${LARK_ASK_CARD_CHANNEL}:${legacyCardId}`,
      channel: LARK_ASK_CARD_CHANNEL,
      externalId: legacyCardId,
      sessionId: session.id,
      extra: JSON.stringify({
        cardId: legacyCardId,
        pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
        appId: bot.appId,
        chatId: 'oc_grp_t127',
        chatType: 'group',
        messageId: 'om_legacy_card_msg',
        replyToMessageId: 'om_legacy_root',
        replyInThread: true,
        sessionId: session.id,
        instanceId: 'ask_legacy_127',
        questionId: 'ask_legacy_127',
        spec: {
          id: 'ask_legacy_127',
          questions: [{ id: 'q1', prompt: '确认？', multi: false, allowOther: false, options: [{ value: 'ok', label: '确认' }] }]
        },
        createdAt: now()
      }),
      createdAt: now()
    });

    const click2 = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: legacyCardId, question_id: 'q1', option_value: 'ok' },
      'ou_user_1',
      { openMessageId: 'om_legacy_card_msg', openChatId: 'oc_grp_t127' }
    );
    expect(click2.type).toBe('success');
    await vi.waitFor(() => expect(dispatchedPrompts).toHaveLength(2));
    expect(getMessage).toHaveBeenCalledWith('om_legacy_card_msg');
    expect(replyCalls[1]?.replyInThread).toBe(true);
    expect(dispatchedPrompts[1]?.agentPrompt).toContain('当前消息 thread_id：omt_backfilled_legacy');
    expect(dispatchedPrompts[1]?.agentPrompt).toContain('--reply-to om_legacy_root --in-thread');

    // Case 3: Even when getMessage fails and no threadId can be resolved while forceReplyInThread is true,
    // prompt still explicitly instructs in-thread delivery and never reports bare "事件未提供"
    getMessage.mockRejectedValueOnce(new Error('network unavailable'));
    const unresolvableCardId = 'askc_no_meta_127';
    await repos.channelMappings.save({
      id: `${LARK_ASK_CARD_CHANNEL}:${unresolvableCardId}`,
      channel: LARK_ASK_CARD_CHANNEL,
      externalId: unresolvableCardId,
      sessionId: session.id,
      extra: JSON.stringify({
        cardId: unresolvableCardId,
        pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
        appId: bot.appId,
        chatId: 'oc_grp_t127',
        chatType: 'group',
        messageId: 'om_no_meta_card',
        replyToMessageId: 'om_no_meta_root',
        replyInThread: true,
        sessionId: session.id,
        instanceId: 'ask_no_meta_127',
        questionId: 'ask_no_meta_127',
        spec: {
          id: 'ask_no_meta_127',
          questions: [{ id: 'q1', prompt: '继续？', multi: false, allowOther: false, options: [{ value: 'yes', label: '是' }] }]
        },
        createdAt: now()
      }),
      createdAt: now()
    });

    const click3 = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: unresolvableCardId, question_id: 'q1', option_value: 'yes' },
      'ou_user_1',
      { openMessageId: 'om_no_meta_card', openChatId: 'oc_grp_t127' }
    );
    expect(click3.type).toBe('success');
    await vi.waitFor(() => expect(dispatchedPrompts).toHaveLength(3));
    expect(replyCalls[2]?.replyInThread).toBe(true);
    expect(dispatchedPrompts[2]?.agentPrompt).toContain('位于消息 om_no_meta_root 所属话题内');
    expect(dispatchedPrompts[2]?.agentPrompt).toContain('--reply-to om_no_meta_root --in-thread');
    expect(dispatchedPrompts[2]?.agentPrompt).not.toContain('当前消息 thread_id：事件未提供');
  });
});
