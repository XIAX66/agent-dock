import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  now,
  type AgentEvent,
  type ChannelReplyContext,
  type RepositoryBundle,
  type RuntimeTurnEvent,
  type RuntimeTurnStartedEvent,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { AssistantStore } from '../assistant/store.js';
import type { AssistantTask } from '../assistant/types.js';
import { clearSessionReplyMode, getSessionReplyMode, resolveActiveLarkReplyContextWithMode, setSessionReplyMode } from './agent-tools.js';
import { LARK_ASK_ACTION_PICK, LARK_ASK_CARD_CHANNEL } from './ask-user-question-card.js';
import { saveLarkConfig, type SaveLarkConfigInput } from './config.js';
import { larkHandoverChannel } from './handover-binding.js';
import { LarkMessageCoordinator } from './listener.js';
import { LARK_OUTPUT_PLUGIN_CARD_CHANNEL } from './output-plugins/declarative-adapter.js';
import { LarkTurnTracker } from './turn-tracker.js';
import { LarkTurnSyncService, type LarkTurnSyncCardPort, type LarkTurnSyncRuntime } from './turn-sync.js';

const bundles: RepositoryBundle[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  await new Promise(resolve => setTimeout(resolve, 25));
  for (const bundle of bundles.splice(0)) bundle.close();
});

function createTestRepos() {
  const bundle = createRepositories(':memory:');
  bundles.push(bundle);
  return bundle;
}

async function seedBot(repos: RepositoryBundle, overrides: SaveLarkConfigInput = {}) {
  const targetAppId = overrides.appId ?? 'cli_handover_mt_bot';
  const saved = await saveLarkConfig(repos.config, undefined, {
    appId: targetAppId,
    appSecret: 'secret_handover_mt',
    name: '托管主线程测试机器人',
    defaultAgentId: 'claude',
    listening: true,
    groupToolsEnabled: true,
    groupToolsAllowSend: true,
    pushIntervalMs: 500,
    ...overrides
  });
  return saved.find(bot => bot.appId === targetAppId) ?? saved[0]!;
}

async function bindHandoverGroup(
  repos: RepositoryBundle,
  input: { appId: string; chatId: string; sessionId: string; name?: string }
) {
  await repos.channelMappings.save({
    id: `${larkHandoverChannel(input.appId)}:${input.chatId}`,
    channel: larkHandoverChannel(input.appId),
    externalId: input.chatId,
    sessionId: input.sessionId,
    extra: JSON.stringify({
      appId: input.appId,
      chatId: input.chatId,
      sessionId: input.sessionId,
      name: input.name ?? '托管测试群'
    }),
    createdAt: now()
  });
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

function makeAskXml(id: string, prompt = '确认继续？') {
  return [
    '请拍板：',
    `<agentdock-ask-user-question id="${id}" title="确认方案">`,
    `  <question id="q1"><prompt>${prompt}</prompt><option value="ok" recommended="true">继续</option></question>`,
    '</agentdock-ask-user-question>'
  ].join('\n');
}

function makeConfirmXml(id: string, summary = '确认执行') {
  return [
    '请确认操作：',
    `<agentdock-confirm-action id="${id}" title="执行确认" risk="medium"><summary>${summary}</summary></agentdock-confirm-action>`
  ].join('\n');
}

describe('Handover group (lark-handover:<appId>) unified inbound routing & forced main-thread card delivery', () => {
  it('routes both main-stream and thread replies to the same bound session, retains root/quoted context, shares groupKey cache, and delivers all cards/quiet replies to main stream', async () => {
    const repos = createTestRepos();
    const bot = await seedBot(repos, {
      groupSessionScope: 'user',
      superagent: {
        defaultMode: 'on',
        deliveryFormat: 'card',
        orchestratorReplyMode: 'all',
        subtaskVisibility: 'milestones',
        threadCollapse: true
      }
    });

    const boundSession: Session = {
      id: 'ses_handover_1',
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp/ws',
      permissionMode: 'full-trust',
      source: 'assistant-main',
      runId: 'run_handover_1',
      createdAt: now(),
      updatedAt: now()
    };
    await repos.sessions.save(boundSession);
    await bindHandoverGroup(repos, { appId: bot.appId, chatId: 'oc_handover_1', sessionId: boundSession.id });

    const tracker = new LarkTurnTracker();
    const capturedContexts: Array<ChannelReplyContext | undefined> = [];
    const dispatchedPrompts: Array<{ sessionId: string; prompt: string; agentPrompt?: string }> = [];
    const subscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
    const allEvents = new Map<string, AgentEvent[]>();
    const emitEvent = (sid: string, ev: AgentEvent) => {
      allEvents.set(sid, [...(allEvents.get(sid) ?? []), ev]);
      for (const fn of subscribers.get(sid) ?? []) fn(ev);
    };

    const replyTexts = [
      makeAskXml('ask_ho_main_1', '主线程确认？'),
      makeAskXml('ask_ho_thread_2', '话题入站回主线程确认？'),
      makeConfirmXml('cfm_ho_quiet_3', '静默模式话题入站回主线程确认')
    ];
    let turnIndex = 0;

    const runtime = {
      start: vi.fn(async () => { throw new Error('handover group must never create a new session'); }),
      getSession: vi.fn(async (id: string) => id === boundSession.id ? boundSession : undefined),
      getEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      getRecentEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      subscribe: vi.fn((id: string, fn: (ev: AgentEvent) => void) => {
        if (!subscribers.has(id)) subscribers.set(id, new Set());
        subscribers.get(id)!.add(fn);
        return () => subscribers.get(id)?.delete(fn);
      }),
      dispatch: vi.fn(async (id: string, prompt: string, _mode: string, agentPrompt?: string) => {
        const idx = turnIndex++;
        const taskId = `rt_ho_${idx + 1}`;
        dispatchedPrompts.push({ sessionId: id, prompt, agentPrompt });
        capturedContexts.push(tracker.getActiveSessionReplyContext(id));
        const text = replyTexts[idx]!;
        setTimeout(() => {
          emitEvent(id, { id: `ev_r_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 1, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'running' } } });
          emitEvent(id, { id: `ev_t_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 2, type: 'text', timestamp: now(), data: { role: 'assistant', text } });
          emitEvent(id, { id: `ev_c_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 3, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'completed' } } });
        }, 5);
        return { id: taskId, status: 'running' };
      }),
      send: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {})
    };

    let msgSeq = 0;
    const sendCardCalls: Array<Record<string, unknown>> = [];
    const replyCardCalls: Array<Record<string, unknown>> = [];
    const sendTextCalls: Array<Record<string, unknown>> = [];
    const replyTextCalls: Array<Record<string, unknown>> = [];
    const sendPluginCalls: Array<Record<string, unknown>> = [];
    const replyPluginCalls: Array<Record<string, unknown>> = [];

    const service = {
      addReaction: vi.fn(async () => ({ reactionId: `r_${++msgSeq}` })),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async (input: Record<string, unknown>) => {
        sendCardCalls.push(input);
        return { messageId: `om_send_card_${++msgSeq}`, chatId: String(input.chatId) };
      }),
      reply: vi.fn(async (input: Record<string, unknown>) => {
        replyCardCalls.push(input);
        return { messageId: `om_reply_card_${++msgSeq}`, chatId: 'oc_handover_1' };
      }),
      update: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_handover_1' })),
      sendText: vi.fn(async (input: Record<string, unknown>) => {
        sendTextCalls.push(input);
        return { messageId: `om_send_text_${++msgSeq}`, chatId: String(input.chatId) };
      }),
      replyText: vi.fn(async (input: Record<string, unknown>) => {
        replyTextCalls.push(input);
        return { messageId: `om_reply_text_${++msgSeq}`, chatId: 'oc_handover_1' };
      }),
      sendInteractiveCard: vi.fn(async (input: Record<string, unknown>) => {
        sendPluginCalls.push(input);
        return { messageId: `om_send_plugin_${++msgSeq}`, chatId: String(input.chatId) };
      }),
      replyInteractiveCard: vi.fn(async (input: Record<string, unknown>) => {
        replyPluginCalls.push(input);
        return { messageId: `om_reply_plugin_${++msgSeq}`, chatId: 'oc_handover_1' };
      }),
      getUserName: vi.fn(async () => '小明'),
      getChat: vi.fn(async () => ({ chatId: 'oc_handover_1', name: '托管测试群', userCount: 2 })),
      listChats: vi.fn(async () => ({ items: [{ chatId: 'oc_handover_1', name: '托管测试群' }], hasMore: false })),
      getMessage: vi.fn(async (messageId: string) => {
        if (messageId === 'om_topic_root') {
          return {
            messageId: 'om_topic_root',
            chatId: 'oc_handover_1',
            messageType: 'text',
            createTime: '1000',
            sender: { id: 'ou_root', name: '产品经理', type: 'user' },
            rawContent: JSON.stringify({ text: '原始话题根需求正文' }),
            mentions: [],
            deleted: false,
            updated: false
          };
        }
        return {
          messageId,
          chatId: 'oc_handover_1',
          messageType: 'text',
          createTime: '1005',
          sender: { id: 'ou_parent', name: '测试同学', type: 'user' },
          rawContent: JSON.stringify({ text: '被直接引用的中间回复' }),
          mentions: [],
          deleted: false,
          updated: false
        };
      })
    };

    const coordinator = new LarkMessageCoordinator(
      runtime as any,
      service as any,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      tracker
    );
    cleanups.push(() => coordinator.stop());

    // (a) Turn 1: Main-stream inbound in handover group -> bound session + main-stream card & interactive card
    await coordinator.handle({
      messageId: 'om_main_1',
      chatId: 'oc_handover_1',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 主线程提问' }),
      senderOpenId: 'ou_alice',
      mentions: [{ key: '@bot', name: '托管主线程测试机器人', openId: 'ou_bot' }]
    }, bot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(1));
    expect(runtime.start).not.toHaveBeenCalled();
    expect(dispatchedPrompts[0]?.sessionId).toBe(boundSession.id);
    expect(dispatchedPrompts[0]?.agentPrompt).toContain('当前群为会话挂载专属群（托管群）');
    expect(replyCardCalls).toHaveLength(1);
    expect(replyCardCalls[0]?.replyInThread).toBe(false);
    expect(replyPluginCalls[0]).toMatchObject({ messageId: 'om_main_1', replyInThread: false });
    expect(sendPluginCalls).toHaveLength(0);
    // Even with superagent.threadCollapse: true, handover group keeps subtaskThreadCollapse off
    expect(capturedContexts[0]).toMatchObject({
      chatId: 'oc_handover_1',
      replyInThread: false
    });
    expect(capturedContexts[0]?.threadId).toBeUndefined();
    expect(capturedContexts[0]?.subtaskThreadCollapse).toBeUndefined();

    // (b) Turn 2: Thread reply (threadId + rootId + parentId) in the same handover group ->
    //     routes to SAME session, retains BOTH root & quoted context, shares unified groupKey (no duplicate staticPrompt),
    //     and uses service.send + service.sendInteractiveCard (escaping Feishu's thread-trapping /reply!)
    await coordinator.handle({
      messageId: 'om_thread_2',
      threadId: 'omt_topic_1',
      rootId: 'om_topic_root',
      parentId: 'om_parent_quote',
      chatId: 'oc_handover_1',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 在话题里补充一下' }),
      senderOpenId: 'ou_alice',
      mentions: [{ key: '@bot', name: '托管主线程测试机器人', openId: 'ou_bot' }]
    }, bot);

    await vi.waitFor(() => expect(sendPluginCalls).toHaveLength(1));
    expect(runtime.start).not.toHaveBeenCalled();
    expect(dispatchedPrompts[1]?.sessionId).toBe(boundSession.id);
    // Root & quoted parent context are preserved
    expect(dispatchedPrompts[1]?.prompt).toContain('==== 话题根消息 ====');
    expect(dispatchedPrompts[1]?.prompt).toContain('原始话题根需求正文');
    expect(dispatchedPrompts[1]?.prompt).toContain('==== 引用消息 ====');
    expect(dispatchedPrompts[1]?.prompt).toContain('om_parent_quote');
    expect(dispatchedPrompts[1]?.prompt).toContain('测试同学');
    // Unified groupKey (<chatId>:handover) reuses staticPrompt cache across main-stream & thread turns
    expect(dispatchedPrompts[1]?.agentPrompt).not.toContain('[AgentDock 飞书回复方式]');
    // Dynamic context retains source thread_id while instructing main-stream group send
    expect(dispatchedPrompts[1]?.agentPrompt).toContain('omt_topic_1');
    expect(dispatchedPrompts[1]?.agentPrompt).toContain("group send '...'");
    expect(dispatchedPrompts[1]?.agentPrompt).toContain('不要加 --reply-to om_thread_2 或 --in-thread');
    // Outbound card & trailing interactive card BOTH escaped thread via send / sendInteractiveCard (never reply)
    expect(sendCardCalls).toHaveLength(1);
    expect(sendCardCalls[0]?.chatId).toBe('oc_handover_1');
    expect(replyCardCalls).toHaveLength(1); // still only Turn 1's main-stream reply
    expect(sendPluginCalls).toHaveLength(1);
    expect(sendPluginCalls[0]?.chatId).toBe('oc_handover_1');
    expect(replyPluginCalls).toHaveLength(1); // still only Turn 1
    expect(capturedContexts[1]).toMatchObject({
      chatId: 'oc_handover_1',
      replyInThread: false
    });
    expect(capturedContexts[1]?.threadId).toBeUndefined();
    expect(capturedContexts[1]?.subtaskThreadCollapse).toBeUndefined();

    // Persisted card task & AskUserQuestion card record for Turn 2 must NOT carry thread/reply traps
    const askCards = await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL);
    const turn2Ask = askCards
      .map(item => JSON.parse(item.extra ?? '{}'))
      .find(rec => rec.questionId === 'ask_ho_thread_2');
    expect(turn2Ask).toBeDefined();
    expect(turn2Ask.replyInThread).toBeUndefined();
    expect(turn2Ask.threadId).toBeUndefined();
    expect(turn2Ask.replyToMessageId).toBeUndefined();

    // (b-quiet) Turn 3: Thread reply under quietReply -> sendText + sendInteractiveCard to main stream
    const quietBot = (await saveLarkConfig(repos.config, undefined, {
      ...bot,
      originalAppId: bot.appId,
      quietReply: true,
      superagent: { ...bot.superagent!, deliveryFormat: 'agent_text' }
    })).find(item => item.appId === bot.appId)!;
    await coordinator.handle({
      messageId: 'om_thread_3',
      threadId: 'omt_topic_2',
      chatId: 'oc_handover_1',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 静默话题追问' }),
      senderOpenId: 'ou_alice',
      mentions: [{ key: '@bot', name: '托管主线程测试机器人', openId: 'ou_bot' }]
    }, quietBot);

    await vi.waitFor(() => expect(sendPluginCalls).toHaveLength(2));
    expect(sendTextCalls).toHaveLength(1);
    expect(sendTextCalls[0]?.chatId).toBe('oc_handover_1');
    expect(replyTextCalls).toHaveLength(0);
    expect(sendPluginCalls[1]?.chatId).toBe('oc_handover_1');
    expect(replyPluginCalls).toHaveLength(1);
  });

  it('forces legacy handover thread card callbacks, emoji reactions, and legacy persisted threadCollapse/replyInThread supervision/subtasks back to main stream with aligned --final dedup', async () => {
    const repos = createTestRepos();
    const bot = await seedBot(repos, {
      appId: 'cli_ho_legacy_bot',
      superagent: {
        defaultMode: 'on',
        deliveryFormat: 'card',
        orchestratorReplyMode: 'all',
        subtaskVisibility: 'milestones',
        threadCollapse: true
      },
      reactionConfirmation: {
        enabled: true,
        targetScope: 'bot_messages',
        ackReply: true,
        confirmEmojis: ['THUMBSUP', 'OK'],
        rejectEmojis: ['NO']
      }
    });

    const boundSession: Session = {
      id: 'ses_ho_legacy',
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp/ws',
      permissionMode: 'full-trust',
      source: 'assistant-main',
      runId: 'run_ho_legacy',
      createdAt: now(),
      updatedAt: now()
    };
    await repos.sessions.save(boundSession);
    await bindHandoverGroup(repos, { appId: bot.appId, chatId: 'oc_ho_legacy', sessionId: boundSession.id });

    // 1) Legacy interactive cards persisted with replyInThread: true (one with threadId, one missing threadId)
    const legacyCardWithThread = 'askc_ho_legacy_1';
    const legacyCardNoThread = 'askc_ho_legacy_2';
    for (const [cardId, msgId, replyTo, threadId] of [
      [legacyCardWithThread, 'om_leg_card_1', 'om_leg_thread_msg_1', 'omt_legacy_1'],
      [legacyCardNoThread, 'om_leg_card_2', 'om_leg_thread_msg_2', undefined]
    ] as const) {
      await repos.channelMappings.save({
        id: `${LARK_ASK_CARD_CHANNEL}:${cardId}`,
        channel: LARK_ASK_CARD_CHANNEL,
        externalId: cardId,
        sessionId: boundSession.id,
        extra: JSON.stringify({
          cardId,
          pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
          appId: bot.appId,
          chatId: 'oc_ho_legacy',
          chatType: 'group',
          messageId: msgId,
          replyToMessageId: replyTo,
          replyInThread: true,
          ...(threadId ? { threadId } : {}),
          sessionId: boundSession.id,
          instanceId: `q_${cardId}`,
          questionId: `q_${cardId}`,
          spec: {
            id: `q_${cardId}`,
            questions: [{ id: 'q1', prompt: '确认？', multi: false, allowOther: false, options: [{ value: 'ok', label: '确认' }] }]
          },
          createdAt: now()
        }),
        createdAt: now()
      });
    }

    const tracker = new LarkTurnTracker();
    // Legacy bot card tracked inside a thread for emoji reaction test
    tracker.trackBotMessage({
      messageId: 'om_legacy_bot_thread_card',
      appId: bot.appId,
      sessionId: boundSession.id,
      chatId: 'oc_ho_legacy',
      chatType: 'group',
      threadId: 'omt_legacy_react',
      replyToMessageId: 'om_legacy_react_root',
      replyInThread: true,
      kind: 'task_card',
      confirmable: true
    });

    const subscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
    const allEvents = new Map<string, AgentEvent[]>();
    const emitEvent = (sid: string, ev: AgentEvent) => {
      allEvents.set(sid, [...(allEvents.get(sid) ?? []), ev]);
      for (const fn of subscribers.get(sid) ?? []) fn(ev);
    };
    const capturedCtxs: Array<ChannelReplyContext | undefined> = [];
    let seq = 0;

    const runtime = {
      start: vi.fn(async () => boundSession),
      getSession: vi.fn(async (id: string) => id === boundSession.id ? boundSession : undefined),
      getEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      getRecentEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      subscribe: vi.fn((id: string, fn: (ev: AgentEvent) => void) => {
        if (!subscribers.has(id)) subscribers.set(id, new Set());
        subscribers.get(id)!.add(fn);
        return () => subscribers.get(id)?.delete(fn);
      }),
      dispatch: vi.fn(async (id: string) => {
        const idx = ++seq;
        const taskId = `rt_leg_${idx}`;
        capturedCtxs.push(tracker.getActiveSessionReplyContext(id));
        const text = idx === 1 ? makeConfirmXml('cfm_after_legacy_cb', '续跑确认') : '续跑完成';
        setTimeout(() => {
          emitEvent(id, { id: `e1_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 1, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'running' } } });
          emitEvent(id, { id: `e2_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 2, type: 'text', timestamp: now(), data: { role: 'assistant', text } });
          emitEvent(id, { id: `e3_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 3, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'completed' } } });
        }, 5);
        return { id: taskId, status: 'running' };
      }),
      send: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {})
    };

    const sendCardCalls: Array<Record<string, unknown>> = [];
    const replyCardCalls: Array<Record<string, unknown>> = [];
    const sendPluginCalls: Array<Record<string, unknown>> = [];
    const replyPluginCalls: Array<Record<string, unknown>> = [];
    const replyTextCalls: Array<Record<string, unknown>> = [];
    const sendTextCalls: Array<Record<string, unknown>> = [];
    let mSeq = 0;

    const service = {
      addReaction: vi.fn(async () => ({ reactionId: `rx_${++mSeq}` })),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async (input: Record<string, unknown>) => { sendCardCalls.push(input); return { messageId: `om_s_${++mSeq}`, chatId: 'oc_ho_legacy' }; }),
      reply: vi.fn(async (input: Record<string, unknown>) => { replyCardCalls.push(input); return { messageId: `om_r_${++mSeq}`, chatId: 'oc_ho_legacy' }; }),
      update: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_ho_legacy' })),
      sendText: vi.fn(async (input: Record<string, unknown>) => { sendTextCalls.push(input); return { messageId: `om_st_${++mSeq}`, chatId: 'oc_ho_legacy' }; }),
      replyText: vi.fn(async (input: Record<string, unknown>) => { replyTextCalls.push(input); return { messageId: `om_rt_${++mSeq}`, chatId: 'oc_ho_legacy' }; }),
      sendInteractiveCard: vi.fn(async (input: Record<string, unknown>) => { sendPluginCalls.push(input); return { messageId: `om_sp_${++mSeq}`, chatId: 'oc_ho_legacy' }; }),
      replyInteractiveCard: vi.fn(async (input: Record<string, unknown>) => { replyPluginCalls.push(input); return { messageId: `om_rp_${++mSeq}`, chatId: 'oc_ho_legacy' }; }),
      updateInteractiveCard: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_ho_legacy' })),
      getUserName: vi.fn(async () => '小明'),
      getChat: vi.fn(async () => ({ chatId: 'oc_ho_legacy', name: '托管测试群', userCount: 2 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false })),
      getMessage: vi.fn(async () => { throw new Error('should not need getMessage backfill for handover legacy card'); })
    };

    const coordinator = new LarkMessageCoordinator(
      runtime as any,
      service as any,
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
      0
    );
    cleanups.push(() => coordinator.stop());

    // Click legacy card WITH threadId -> follow-up card AND trailing confirm card go to main stream via send/sendInteractiveCard
    const res1 = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: legacyCardWithThread, question_id: 'q1', option_value: 'ok' },
      'ou_alice',
      { openMessageId: 'om_leg_card_1', openChatId: 'oc_ho_legacy' }
    );
    expect(res1.type).toBe('success');
    await vi.waitFor(() => expect(sendPluginCalls).toHaveLength(1));
    expect(sendCardCalls).toHaveLength(1);
    expect(replyCardCalls).toHaveLength(0);
    expect(replyPluginCalls).toHaveLength(0);
    expect(capturedCtxs[0]).toMatchObject({ chatId: 'oc_ho_legacy', replyInThread: false });
    expect(capturedCtxs[0]?.subtaskThreadCollapse).toBeUndefined();

    // Click legacy card MISSING threadId (only replyInThread: true) -> STILL escapes to main stream via forceSendInMainStream!
    const res2 = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: legacyCardNoThread, question_id: 'q1', option_value: 'ok' },
      'ou_alice',
      { openMessageId: 'om_leg_card_2', openChatId: 'oc_ho_legacy' }
    );
    expect(res2.type).toBe('success');
    await vi.waitFor(() => expect(sendCardCalls).toHaveLength(2));
    expect(replyCardCalls).toHaveLength(0);
    expect(service.getMessage).not.toHaveBeenCalled();

    // Emoji reaction 👍 on legacy thread bot card -> follow-up card escapes to main stream AND ack omits replyInThread: true
    const reactRes = await coordinator.handleReaction({
      messageId: 'om_legacy_bot_thread_card',
      emojiType: 'THUMBSUP',
      operatorType: 'user',
      operatorId: 'ou_alice',
      operatorIdentity: 'open_id'
    }, bot);
    expect(reactRes).toMatchObject({ handled: true, outcome: 'confirmed', targetKind: 'bot_reply_message' });
    await vi.waitFor(() => expect(sendCardCalls).toHaveLength(3));
    expect(replyCardCalls).toHaveLength(0);
    expect(replyTextCalls).toHaveLength(1);
    expect(replyTextCalls[0]?.replyInThread).toBeUndefined();

    // 2) TurnSyncService with legacy persisted reply_context (replyInThread: true, subtaskThreadCollapse: true, NO explicitReplyInThread)
    //    -> supervision card, trailing interactive card, milestones, verbose subtask ALL forced to main stream,
    //    and group send --final dedup matches main stream (NOT the stale thread)!
    const syncRuntime = new FakeSyncRuntime();
    syncRuntime.addSession(boundSession);
    const verboseSubSession = syncRuntime.addSession({ id: 'ses_sub_verbose', source: 'side-chat' });

    const legacyReplyCtx: ChannelReplyContext = {
      channel: 'lark',
      appId: bot.appId,
      chatId: 'oc_ho_legacy',
      chatType: 'group',
      triggerMessageId: 'om_legacy_trigger',
      threadId: 'omt_legacy_sup',
      replyInThread: true,
      subtaskThreadCollapse: true,
      requesterOpenId: 'ou_alice',
      rootTurnTaskId: 'rt_root_legacy',
      deliveryFormat: 'card',
      orchestratorReplyMode: 'all',
      subtaskVisibility: 'verbose'
    };

    const verboseTask: AssistantTask = {
      id: 'atask_ho_verbose',
      title: '托管子任务',
      state: 'running',
      round: 0,
      sessionId: verboseSubSession.id,
      ownerSessionId: boundSession.id,
      replyContext: legacyReplyCtx,
      createdAt: now(),
      updatedAt: now()
    };
    const milestoneTask: AssistantTask = {
      ...verboseTask,
      id: 'atask_ho_ms',
      replyContext: { ...legacyReplyCtx, subtaskVisibility: 'milestones' }
    };

    const syncTracker = new LarkTurnTracker();
    const syncService = new LarkTurnSyncService({
      runtime: syncRuntime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: syncTracker,
      resolveService: async () => service as unknown as LarkTurnSyncCardPort,
      assistant: {
        mainSessionId: boundSession.id,
        listTasks: () => [verboseTask, milestoneTask],
        findTaskBySession: sid => sid === verboseSubSession.id ? verboseTask : undefined
      },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    syncService.start();
    cleanups.push(() => syncService.close());

    // 2a. Milestones -> main stream via sendText
    const msRes = await syncService.handleAssistantTaskMutated(milestoneTask);
    expect(msRes.sent).toBe(true);
    expect(sendTextCalls).toHaveLength(1);
    expect(sendTextCalls[0]?.chatId).toBe('oc_ho_legacy');
    expect(replyTextCalls).toHaveLength(1); // unchanged from reaction ack

    // 2b. Verbose subtask -> main stream via send
    const subPrompt = '执行子任务';
    syncRuntime.addTask({ id: 'task_sub_v1', sessionId: verboseSubSession.id, prompt: subPrompt, finalText: '子任务完成', status: 'completed', createdAt: now(), updatedAt: now() });
    syncRuntime.pushSessionEvent(verboseSubSession.id, { id: 'sv1', sessionId: verboseSubSession.id, taskId: 'task_sub_v1', sequence: 1, type: 'text', timestamp: now(), data: { role: 'assistant', text: '子任务完成' } });
    syncRuntime.emitStart({ sessionId: verboseSubSession.id, taskId: 'task_sub_v1', prompt: subPrompt, agentId: 'claude', sessionSource: 'side-chat', timestamp: now() });
    syncRuntime.emitTurn({ id: 'te_sv1', kind: 'completed', sessionId: verboseSubSession.id, taskId: 'task_sub_v1', agentId: 'claude', sessionSource: 'side-chat', summary: '子任务完成', timestamp: now() });
    await syncService.flushPending();
    expect(sendCardCalls).toHaveLength(4); // 3 from coordinator + 1 from verbose subtask
    expect(replyCardCalls).toHaveLength(0);

    // 2c. Supervision turn with trailing AskUserQuestion + in-thread group send --final must NOT suppress main-stream sync
    const supTaskId = 'task_sup_leg_1';
    const supText = makeAskXml('ask_sup_ho_1', '督办结果确认？');
    syncTracker.recordTurnReplyContext(supTaskId, legacyReplyCtx, ['atask_ho_ms']);
    syncRuntime.addTask({ id: supTaskId, sessionId: boundSession.id, prompt: '督办验收', origin: 'assistant-supervision', finalText: supText, status: 'completed', createdAt: now(), updatedAt: now() });
    syncRuntime.pushSessionEvent(boundSession.id, { id: 'sup_e1', sessionId: boundSession.id, taskId: supTaskId, sequence: 1, type: 'text', timestamp: now(), data: { role: 'assistant', text: supText } });
    syncRuntime.emitStart({ sessionId: boundSession.id, taskId: supTaskId, prompt: '督办验收', origin: 'assistant-supervision', agentId: 'claude', sessionSource: 'assistant-main', timestamp: now() });
    // In-thread group send --final does NOT match handover main-stream scope
    syncTracker.recordGroupSend({
      sessionId: boundSession.id,
      appId: bot.appId,
      chatId: 'oc_ho_legacy',
      messageId: 'om_gs_in_thread',
      timestamp: Date.now() + 10,
      final: true,
      replyTo: 'om_legacy_trigger',
      inThread: true,
      threadId: 'omt_legacy_sup'
    });
    syncRuntime.emitTurn({ id: 'te_sup1', kind: 'completed', sessionId: boundSession.id, taskId: supTaskId, origin: 'assistant-supervision', agentId: 'claude', sessionSource: 'assistant-main', summary: supText, timestamp: now() });
    await syncService.flushPending();
    expect(sendCardCalls).toHaveLength(5);
    expect(sendPluginCalls).toHaveLength(2); // 1 from coordinator + 1 from supervision
    expect(replyCardCalls).toHaveLength(0);
    expect(replyPluginCalls).toHaveLength(0);

    // 2d. Main-stream group send --final DOES suppress the handover supervision card
    const supTaskId2 = 'task_sup_leg_2';
    syncTracker.recordTurnReplyContext(supTaskId2, legacyReplyCtx, ['atask_ho_ms']);
    syncRuntime.addTask({ id: supTaskId2, sessionId: boundSession.id, prompt: '督办验收2', origin: 'assistant-supervision', finalText: '已完成2', status: 'completed', createdAt: now(), updatedAt: now() });
    syncRuntime.pushSessionEvent(boundSession.id, { id: 'sup_e2', sessionId: boundSession.id, taskId: supTaskId2, sequence: 2, type: 'text', timestamp: now(), data: { role: 'assistant', text: '已完成2' } });
    syncRuntime.emitStart({ sessionId: boundSession.id, taskId: supTaskId2, prompt: '督办验收2', origin: 'assistant-supervision', agentId: 'claude', sessionSource: 'assistant-main', timestamp: now() });
    syncTracker.recordGroupSend({
      sessionId: boundSession.id,
      appId: bot.appId,
      chatId: 'oc_ho_legacy',
      messageId: 'om_gs_main_stream',
      timestamp: Date.now() + 20,
      final: true
    });
    syncRuntime.emitTurn({ id: 'te_sup2', kind: 'completed', sessionId: boundSession.id, taskId: supTaskId2, origin: 'assistant-supervision', agentId: 'claude', sessionSource: 'assistant-main', summary: '已完成2', timestamp: now() });
    await syncService.flushPending();
    expect(sendCardCalls).toHaveLength(5); // deduplicated cleanly!
    expect(replyCardCalls).toHaveLength(0);
  });

  it('preserves /btw side-chat in-thread behavior inside a handover group (initial /btw, follow-up thread reply, and /btw interactive card callback)', async () => {
    const repos = createTestRepos();
    const bot = await seedBot(repos, { appId: 'cli_ho_btw_bot' });

    const boundSession: Session = {
      id: 'ses_ho_parent',
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp/ws',
      permissionMode: 'full-trust',
      source: 'assistant-main',
      runId: 'run_ho_parent',
      createdAt: now(),
      updatedAt: now()
    };
    const sideSession: Session = {
      id: 'ses_ho_side_btw',
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp/ws',
      permissionMode: 'full-trust',
      source: 'side-chat',
      runId: 'run_ho_side_btw',
      createdAt: now(),
      updatedAt: now()
    };
    await repos.sessions.save(boundSession);
    await repos.sessions.save(sideSession);
    await bindHandoverGroup(repos, { appId: bot.appId, chatId: 'oc_ho_btw', sessionId: boundSession.id });

    const tracker = new LarkTurnTracker();
    const subscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
    const allEvents = new Map<string, AgentEvent[]>();
    const emitEvent = (sid: string, ev: AgentEvent) => {
      allEvents.set(sid, [...(allEvents.get(sid) ?? []), ev]);
      for (const fn of subscribers.get(sid) ?? []) fn(ev);
    };
    const dispatchedSessions: string[] = [];
    let seq = 0;

    const runtime = {
      start: vi.fn(async () => sideSession),
      getSession: vi.fn(async (id: string) => id === boundSession.id ? boundSession : id === sideSession.id ? sideSession : undefined),
      getEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      getRecentEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      subscribe: vi.fn((id: string, fn: (ev: AgentEvent) => void) => {
        if (!subscribers.has(id)) subscribers.set(id, new Set());
        subscribers.get(id)!.add(fn);
        return () => subscribers.get(id)?.delete(fn);
      }),
      dispatch: vi.fn(async (id: string) => {
        const idx = ++seq;
        const taskId = `rt_btw_${idx}`;
        dispatchedSessions.push(id);
        const text = idx === 1 ? makeAskXml('ask_btw_ho_1', '侧聊确认？') : '侧聊完成';
        setTimeout(() => {
          emitEvent(id, { id: `be1_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 1, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'running' } } });
          emitEvent(id, { id: `be2_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 2, type: 'text', timestamp: now(), data: { role: 'assistant', text } });
          emitEvent(id, { id: `be3_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 3, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'completed' } } });
        }, 5);
        return { id: taskId, status: 'running' };
      }),
      send: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {})
    };

    const sendCardCalls: Array<Record<string, unknown>> = [];
    const replyCardCalls: Array<Record<string, unknown>> = [];
    const sendPluginCalls: Array<Record<string, unknown>> = [];
    const replyPluginCalls: Array<Record<string, unknown>> = [];
    let mSeq = 0;

    const service = {
      addReaction: vi.fn(async () => ({ reactionId: `rx_${++mSeq}` })),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async (input: Record<string, unknown>) => { sendCardCalls.push(input); return { messageId: `om_s_${++mSeq}`, chatId: 'oc_ho_btw' }; }),
      reply: vi.fn(async (input: Record<string, unknown>) => { replyCardCalls.push(input); return { messageId: `om_r_${++mSeq}`, chatId: 'oc_ho_btw', threadId: 'omt_btw_thread', rootId: 'om_btw_1' }; }),
      update: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_ho_btw' })),
      sendInteractiveCard: vi.fn(async (input: Record<string, unknown>) => { sendPluginCalls.push(input); return { messageId: `om_sp_${++mSeq}`, chatId: 'oc_ho_btw' }; }),
      replyInteractiveCard: vi.fn(async (input: Record<string, unknown>) => { replyPluginCalls.push(input); return { messageId: `om_rp_${++mSeq}`, chatId: 'oc_ho_btw', threadId: 'omt_btw_thread', rootId: 'om_btw_1' }; }),
      updateInteractiveCard: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_ho_btw' })),
      getUserName: vi.fn(async () => '小明'),
      getChat: vi.fn(async () => ({ chatId: 'oc_ho_btw', name: '托管测试群', userCount: 2 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false }))
    };

    const coordinator = new LarkMessageCoordinator(
      runtime as any,
      service as any,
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
      0
    );
    cleanups.push(() => coordinator.stop());

    // 1) Initial /btw inside handover group -> starts side-chat session & replies IN THREAD
    await coordinator.handle({
      messageId: 'om_btw_1',
      chatId: 'oc_ho_btw',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot /btw 查下临时日志' }),
      senderOpenId: 'ou_alice',
      mentions: [{ key: '@bot', name: '托管主线程测试机器人', openId: 'ou_bot' }]
    }, bot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(1));
    expect(dispatchedSessions[0]).toBe(sideSession.id);
    expect(replyCardCalls[0]).toMatchObject({ messageId: 'om_btw_1', replyInThread: true });
    expect(replyPluginCalls[0]).toMatchObject({ messageId: 'om_btw_1', replyInThread: true });
    expect(sendCardCalls).toHaveLength(0);
    expect(sendPluginCalls).toHaveLength(0);

    // 2) Follow-up reply inside /btw thread -> stays in side-chat session & replies IN THREAD
    await coordinator.handle({
      messageId: 'om_btw_2',
      threadId: 'omt_btw_thread',
      rootId: 'om_btw_1',
      chatId: 'oc_ho_btw',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 再看下下一段' }),
      senderOpenId: 'ou_alice',
      mentions: [{ key: '@bot', name: '托管主线程测试机器人', openId: 'ou_bot' }]
    }, bot);

    await vi.waitFor(() => expect(service.update.mock.calls.filter(([arg]) => (arg as any).state === 'completed')).toHaveLength(2));
    expect(replyCardCalls).toHaveLength(2);
    expect(dispatchedSessions[1]).toBe(sideSession.id);
    expect(replyCardCalls[1]).toMatchObject({ messageId: 'om_btw_2', replyInThread: true });
    expect(sendCardCalls).toHaveLength(0);

    // 3) Clicking an interactive card emitted by the /btw session inside the handover group stays IN THREAD
    const savedCards = await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL);
    const btwCard = JSON.parse(savedCards[0]!.extra!);
    const clickRes = await coordinator.handleAction(
      { action: LARK_ASK_ACTION_PICK, card_id: btwCard.cardId, question_id: 'q1', option_value: 'ok' },
      'ou_alice',
      { openMessageId: btwCard.messageId, openChatId: 'oc_ho_btw' }
    );
    expect(clickRes.type).toBe('success');
    await vi.waitFor(() => expect(service.update.mock.calls.filter(([arg]) => (arg as any).state === 'completed')).toHaveLength(3));
    expect(replyCardCalls).toHaveLength(3);
    expect(dispatchedSessions[2]).toBe(sideSession.id);
    expect(replyCardCalls[2]?.replyInThread).toBe(true);
    expect(sendCardCalls).toHaveLength(0);
  });

  it('honors explicit group reply-mode --mode thread as an escape hatch in handover groups (cards, quietReply + interactive card, and explicitReplyInThread supervision/milestones)', async () => {
    const repos = createTestRepos();
    const bot = await seedBot(repos, { appId: 'cli_ho_escape_bot' });

    const boundSession: Session = {
      id: 'ses_ho_escape',
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp/ws',
      permissionMode: 'full-trust',
      source: 'assistant-main',
      runId: 'run_ho_escape',
      createdAt: now(),
      updatedAt: now()
    };
    await repos.sessions.save(boundSession);
    await bindHandoverGroup(repos, { appId: bot.appId, chatId: 'oc_ho_escape', sessionId: boundSession.id });
    cleanups.push(() => clearSessionReplyMode(boundSession.id));

    const tracker = new LarkTurnTracker();
    const subscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
    const allEvents = new Map<string, AgentEvent[]>();
    const emitEvent = (sid: string, ev: AgentEvent) => {
      allEvents.set(sid, [...(allEvents.get(sid) ?? []), ev]);
      for (const fn of subscribers.get(sid) ?? []) fn(ev);
    };

    const turnScript = [
      { override: 'thread' as const, text: makeAskXml('ask_esc_card_1', '逃生口卡片确认？') },
      { override: 'thread' as const, text: makeAskXml('ask_esc_quiet_2', '逃生口静默确认？') },
      { override: undefined, text: '恢复默认主线程回复' }
    ];
    let turnIdx = 0;
    let capturedEscapeReplyCtx: ChannelReplyContext | undefined;

    const runtime = {
      start: vi.fn(async () => boundSession),
      getSession: vi.fn(async (id: string) => id === boundSession.id ? boundSession : undefined),
      getEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      getRecentEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      subscribe: vi.fn((id: string, fn: (ev: AgentEvent) => void) => {
        if (!subscribers.has(id)) subscribers.set(id, new Set());
        subscribers.get(id)!.add(fn);
        return () => subscribers.get(id)?.delete(fn);
      }),
      dispatch: vi.fn(async (id: string) => {
        const idx = turnIdx++;
        const spec = turnScript[idx]!;
        const taskId = `rt_esc_${idx + 1}`;
        setTimeout(() => {
          emitEvent(id, { id: `ee1_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 1, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'running' } } });
          if (spec.override) {
            setSessionReplyMode(id, spec.override);
            if (idx === 0) {
              capturedEscapeReplyCtx = resolveActiveLarkReplyContextWithMode(
                tracker.getActiveSessionReplyContext(id),
                getSessionReplyMode(id)
              );
            }
          }
          emitEvent(id, { id: `ee2_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 2, type: 'text', timestamp: now(), data: { role: 'assistant', text: spec.text } });
          emitEvent(id, { id: `ee3_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 3, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'completed' } } });
        }, 5);
        return { id: taskId, status: 'running' };
      }),
      send: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {})
    };

    const sendCardCalls: Array<Record<string, unknown>> = [];
    const replyCardCalls: Array<Record<string, unknown>> = [];
    const sendTextCalls: Array<Record<string, unknown>> = [];
    const replyTextCalls: Array<Record<string, unknown>> = [];
    const sendPluginCalls: Array<Record<string, unknown>> = [];
    const replyPluginCalls: Array<Record<string, unknown>> = [];
    let mSeq = 0;

    const service = {
      addReaction: vi.fn(async () => ({ reactionId: `rx_${++mSeq}` })),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async (input: Record<string, unknown>) => { sendCardCalls.push(input); return { messageId: `om_s_${++mSeq}`, chatId: 'oc_ho_escape' }; }),
      reply: vi.fn(async (input: Record<string, unknown>) => { replyCardCalls.push(input); return { messageId: `om_r_${++mSeq}`, chatId: 'oc_ho_escape', threadId: 'omt_esc_1', rootId: 'om_esc_root' }; }),
      update: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_ho_escape' })),
      sendText: vi.fn(async (input: Record<string, unknown>) => { sendTextCalls.push(input); return { messageId: `om_st_${++mSeq}`, chatId: 'oc_ho_escape' }; }),
      replyText: vi.fn(async (input: Record<string, unknown>) => { replyTextCalls.push(input); return { messageId: `om_rt_${++mSeq}`, chatId: 'oc_ho_escape', threadId: 'omt_esc_1', rootId: 'om_esc_root' }; }),
      sendInteractiveCard: vi.fn(async (input: Record<string, unknown>) => { sendPluginCalls.push(input); return { messageId: `om_sp_${++mSeq}`, chatId: 'oc_ho_escape' }; }),
      replyInteractiveCard: vi.fn(async (input: Record<string, unknown>) => { replyPluginCalls.push(input); return { messageId: `om_rp_${++mSeq}`, chatId: 'oc_ho_escape', threadId: 'omt_esc_1', rootId: 'om_esc_root' }; }),
      getUserName: vi.fn(async () => '小明'),
      getChat: vi.fn(async () => ({ chatId: 'oc_ho_escape', name: '托管测试群', userCount: 2 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false }))
    };

    const coordinator = new LarkMessageCoordinator(
      runtime as any,
      service as any,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      tracker
    );
    cleanups.push(() => coordinator.stop());

    // 1) Card mode + explicit group reply-mode --mode thread on thread reply -> replacement card AND trailing AskUserQuestion go IN THREAD
    await coordinator.handle({
      messageId: 'om_esc_thread_1',
      threadId: 'omt_esc_1',
      chatId: 'oc_ho_escape',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 显式要求回话题' }),
      senderOpenId: 'ou_alice',
      mentions: [{ key: '@bot', name: '托管主线程测试机器人', openId: 'ou_bot' }]
    }, bot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(1));
    expect(sendCardCalls).toHaveLength(1); // initial thinking card in main stream
    expect(replyCardCalls).toHaveLength(1); // replacement final card in thread!
    expect(replyCardCalls[0]).toMatchObject({ messageId: 'om_esc_thread_1', replyInThread: true, state: 'completed' });
    expect(replyPluginCalls[0]).toMatchObject({ messageId: 'om_esc_thread_1', replyInThread: true });
    expect(sendPluginCalls).toHaveLength(0);

    // 2) Quiet mode + explicit group reply-mode --mode thread -> BOTH replyText and replyInteractiveCard go IN THREAD
    const quietEscapeBot = (await saveLarkConfig(repos.config, undefined, { ...bot, originalAppId: bot.appId, quietReply: true })).find(item => item.appId === bot.appId)!;
    await coordinator.handle({
      messageId: 'om_esc_thread_2',
      threadId: 'omt_esc_1',
      chatId: 'oc_ho_escape',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 静默显式回话题' }),
      senderOpenId: 'ou_alice',
      mentions: [{ key: '@bot', name: '托管主线程测试机器人', openId: 'ou_bot' }]
    }, quietEscapeBot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(2));
    expect(replyTextCalls).toHaveLength(1);
    expect(replyTextCalls[0]).toMatchObject({ messageId: 'om_esc_thread_2', replyInThread: true });
    expect(replyPluginCalls[1]).toMatchObject({ messageId: 'om_esc_thread_2', replyInThread: true });
    expect(sendTextCalls).toHaveLength(0);
    expect(sendPluginCalls).toHaveLength(0);

    // 3) Next turn WITHOUT group reply-mode --mode thread reverts immediately to main stream!
    const cardEscapeBot = (await saveLarkConfig(repos.config, undefined, { ...bot, originalAppId: bot.appId, quietReply: false })).find(item => item.appId === bot.appId)!;
    await coordinator.handle({
      messageId: 'om_esc_thread_3',
      threadId: 'omt_esc_1',
      chatId: 'oc_ho_escape',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 恢复默认' }),
      senderOpenId: 'ou_alice',
      mentions: [{ key: '@bot', name: '托管主线程测试机器人', openId: 'ou_bot' }]
    }, cardEscapeBot);

    await vi.waitFor(() => expect(service.update.mock.calls.filter(([arg]) => (arg as any).state === 'completed')).toHaveLength(2));
    expect(sendCardCalls).toHaveLength(2);
    expect(replyCardCalls).toHaveLength(1); // no new thread reply!

    // 4) Real resolveActiveLarkReplyContextWithMode + AssistantStore SQLite round-trip + LarkTurnSyncService honor explicitReplyInThread: true in handover group
    expect(capturedEscapeReplyCtx).toMatchObject({
      channel: 'lark',
      appId: bot.appId,
      chatId: 'oc_ho_escape',
      triggerMessageId: 'om_esc_thread_1',
      replyInThread: true,
      explicitReplyInThread: true
    });
    const revertedDirectCtx = resolveActiveLarkReplyContextWithMode(capturedEscapeReplyCtx, 'direct');
    expect(revertedDirectCtx?.replyInThread).toBe(false);
    expect(revertedDirectCtx?.explicitReplyInThread).toBeUndefined();
    expect(revertedDirectCtx?.threadId).toBeUndefined();

    const store = new AssistantStore(':memory:');
    cleanups.push(() => store.close());
    const explicitCtx: ChannelReplyContext = {
      ...capturedEscapeReplyCtx!,
      subtaskVisibility: 'milestones'
    };
    const createdTask = store.createTask({
      title: '显式逃生口子任务',
      ownerSessionId: boundSession.id,
      replyContext: explicitCtx
    });
    const reloadedTask = store.getTask(createdTask.id);
    expect(reloadedTask?.replyContext).toEqual(explicitCtx);

    const syncRuntime = new FakeSyncRuntime();
    syncRuntime.addSession(boundSession);
    const syncTracker = new LarkTurnTracker();
    const syncService = new LarkTurnSyncService({
      runtime: syncRuntime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: syncTracker,
      resolveService: async () => service as unknown as LarkTurnSyncCardPort,
      assistant: {
        mainSessionId: boundSession.id,
        listTasks: () => (reloadedTask ? [reloadedTask] : []),
        findTaskBySession: () => undefined
      },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    syncService.start();
    cleanups.push(() => syncService.close());

    // Milestone honors explicitReplyInThread -> replyText in thread
    const msRes = await syncService.handleAssistantTaskMutated({ ...reloadedTask!, state: 'running', round: 0 });
    expect(msRes.sent).toBe(true);
    expect(replyTextCalls).toHaveLength(2);
    expect(replyTextCalls[1]).toMatchObject({ messageId: 'om_esc_thread_1', replyInThread: true });

    // Supervision card + trailing ConfirmAction honor explicitReplyInThread -> reply + replyInteractiveCard in thread
    const supId = 'task_sup_esc_1';
    const supBody = makeConfirmXml('cfm_sup_esc_1', '显式逃生口督办确认');
    syncTracker.recordTurnReplyContext(supId, reloadedTask!.replyContext!, [reloadedTask!.id]);
    syncRuntime.addTask({ id: supId, sessionId: boundSession.id, prompt: '逃生口督办', origin: 'assistant-supervision', finalText: supBody, status: 'completed', createdAt: now(), updatedAt: now() });
    syncRuntime.pushSessionEvent(boundSession.id, { id: 'se_esc_1', sessionId: boundSession.id, taskId: supId, sequence: 1, type: 'text', timestamp: now(), data: { role: 'assistant', text: supBody } });
    syncRuntime.emitStart({ sessionId: boundSession.id, taskId: supId, prompt: '逃生口督办', origin: 'assistant-supervision', agentId: 'claude', sessionSource: 'assistant-main', timestamp: now() });
    syncRuntime.emitTurn({ id: 'te_esc_1', kind: 'completed', sessionId: boundSession.id, taskId: supId, origin: 'assistant-supervision', agentId: 'claude', sessionSource: 'assistant-main', summary: supBody, timestamp: now() });
    await syncService.flushPending();
    expect(replyCardCalls).toHaveLength(2);
    expect(replyCardCalls[1]).toMatchObject({ messageId: 'om_esc_thread_1', replyInThread: true });
    expect(replyPluginCalls).toHaveLength(3);
    expect(replyPluginCalls[2]).toMatchObject({ messageId: 'om_esc_thread_1', replyInThread: true });
    expect(sendPluginCalls).toHaveLength(0);
    // ConfirmAction persisted under output plugin channel with replyInThread: true
    const pluginMappings = await repos.channelMappings.list(LARK_OUTPUT_PLUGIN_CARD_CHANNEL);
    expect(pluginMappings.some(m => JSON.parse(m.extra ?? '{}').replyInThread === true)).toBe(true);
  });

  it('keeps zero impact on ordinary multi-topic groups, topic-bound sessions (thread:omt_*), and non-handover sessionRoute=main groups even when the main session owns a separate handover group', async () => {
    const repos = createTestRepos();
    const bot = await seedBot(repos, {
      appId: 'cli_neg_reg_bot',
      sessionRoute: 'main',
      allowedUsers: [{ openId: 'ou_alice', name: '小明' }],
      superagent: {
        defaultMode: 'on',
        deliveryFormat: 'card',
        orchestratorReplyMode: 'all',
        subtaskVisibility: 'milestones',
        threadCollapse: true
      }
    });

    const mainSession: Session = {
      id: 'ses_main_shared',
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp/ws',
      permissionMode: 'full-trust',
      source: 'assistant-main',
      runId: 'run_main_shared',
      createdAt: now(),
      updatedAt: now()
    };
    const ordinaryThreadSession: Session = {
      id: 'ses_ordinary_thread',
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp/ws',
      permissionMode: 'full-trust',
      source: 'lark',
      sourceId: `${bot.appId}:oc_ordinary_group:group:thread:omt_ord_1`,
      runId: 'run_ord',
      createdAt: now(),
      updatedAt: now()
    };
    await repos.sessions.save(mainSession);
    await repos.sessions.save(ordinaryThreadSession);
    // mainSession owns handover group `oc_other_handover`, NOT `oc_collab_main_route` or `oc_ordinary_group`
    await bindHandoverGroup(repos, { appId: bot.appId, chatId: 'oc_other_handover', sessionId: mainSession.id });

    const tracker = new LarkTurnTracker();
    const subscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
    const allEvents = new Map<string, AgentEvent[]>();
    const emitEvent = (sid: string, ev: AgentEvent) => {
      allEvents.set(sid, [...(allEvents.get(sid) ?? []), ev]);
      for (const fn of subscribers.get(sid) ?? []) fn(ev);
    };
    const capturedCtxs: Array<ChannelReplyContext | undefined> = [];
    let seq = 0;

    const runtime = {
      start: vi.fn(async () => ordinaryThreadSession),
      getSession: vi.fn(async (id: string) => id === mainSession.id ? mainSession : id === ordinaryThreadSession.id ? ordinaryThreadSession : undefined),
      getEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      getRecentEvents: vi.fn(async (id: string) => allEvents.get(id) ?? []),
      subscribe: vi.fn((id: string, fn: (ev: AgentEvent) => void) => {
        if (!subscribers.has(id)) subscribers.set(id, new Set());
        subscribers.get(id)!.add(fn);
        return () => subscribers.get(id)?.delete(fn);
      }),
      dispatch: vi.fn(async (id: string) => {
        const idx = ++seq;
        const taskId = `rt_neg_${idx}`;
        capturedCtxs.push(tracker.getActiveSessionReplyContext(id));
        const text = makeAskXml(`ask_neg_${idx}`, '非托管群话题确认？');
        setTimeout(() => {
          emitEvent(id, { id: `ne1_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 1, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'running' } } });
          emitEvent(id, { id: `ne2_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 2, type: 'text', timestamp: now(), data: { role: 'assistant', text } });
          emitEvent(id, { id: `ne3_${idx}`, sessionId: id, taskId, sequence: idx * 3 + 3, type: 'task', timestamp: now(), data: { task: { id: taskId, status: 'completed' } } });
        }, 5);
        return { id: taskId, status: 'running' };
      }),
      send: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {})
    };

    const sendCardCalls: Array<Record<string, unknown>> = [];
    const replyCardCalls: Array<Record<string, unknown>> = [];
    const replyPluginCalls: Array<Record<string, unknown>> = [];
    const sendPluginCalls: Array<Record<string, unknown>> = [];
    const replyTextCalls: Array<Record<string, unknown>> = [];
    const sendTextCalls: Array<Record<string, unknown>> = [];
    let mSeq = 0;

    const service = {
      addReaction: vi.fn(async () => ({ reactionId: `rx_${++mSeq}` })),
      deleteReaction: vi.fn(async () => {}),
      send: vi.fn(async (input: Record<string, unknown>) => { sendCardCalls.push(input); return { messageId: `om_s_${++mSeq}`, chatId: String(input.chatId) }; }),
      reply: vi.fn(async (input: Record<string, unknown>) => { replyCardCalls.push(input); return { messageId: `om_r_${++mSeq}`, chatId: 'oc_collab_main_route' }; }),
      update: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_collab_main_route' })),
      sendText: vi.fn(async (input: Record<string, unknown>) => { sendTextCalls.push(input); return { messageId: `om_st_${++mSeq}`, chatId: String(input.chatId) }; }),
      replyText: vi.fn(async (input: Record<string, unknown>) => { replyTextCalls.push(input); return { messageId: `om_rt_${++mSeq}`, chatId: 'oc_collab_main_route' }; }),
      sendInteractiveCard: vi.fn(async (input: Record<string, unknown>) => { sendPluginCalls.push(input); return { messageId: `om_sp_${++mSeq}`, chatId: String(input.chatId) }; }),
      replyInteractiveCard: vi.fn(async (input: Record<string, unknown>) => { replyPluginCalls.push(input); return { messageId: `om_rp_${++mSeq}`, chatId: 'oc_collab_main_route' }; }),
      getUserName: vi.fn(async () => '小明'),
      getChat: vi.fn(async () => ({ chatId: 'oc_collab_main_route', name: '普通协作群', userCount: 5 })),
      listChats: vi.fn(async () => ({ items: [], hasMore: false })),
      listChatMessages: vi.fn(async ({ threadId }: { threadId?: string }) => ({
        items: threadId === 'omt_ord_1'
          ? [{ messageId: 'om_ord_anchor', chatId: 'oc_ordinary_group', threadId: 'omt_ord_1', messageType: 'text', rawContent: '{}', createTime: '1000', sender: { id: 'ou_alice' }, mentions: [], deleted: false, updated: false }]
          : [],
        hasMore: false
      }))
    };

    const coordinator = new LarkMessageCoordinator(
      runtime as any,
      service as any,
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
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => mainSession
    );
    cleanups.push(() => coordinator.stop());

    // 1) Ordinary multi-topic group (sessionRoute='isolated'): thread reply stays IN THREAD
    const sessionRouteBot = (await saveLarkConfig(repos.config, undefined, { ...bot, originalAppId: bot.appId, sessionRoute: 'isolated' })).find(item => item.appId === bot.appId)!;
    await coordinator.handle({
      messageId: 'om_ord_msg_1',
      threadId: 'omt_ord_1',
      chatId: 'oc_ordinary_group',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 普通多话题群回复' }),
      senderOpenId: 'ou_alice',
      mentions: [{ key: '@bot', name: '托管主线程测试机器人', openId: 'ou_bot' }]
    }, sessionRouteBot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(1));
    expect(replyCardCalls[0]).toMatchObject({ messageId: 'om_ord_msg_1', replyInThread: true });
    expect(replyPluginCalls[0]).toMatchObject({ messageId: 'om_ord_msg_1', replyInThread: true });
    expect(capturedCtxs[0]).toMatchObject({ chatId: 'oc_ordinary_group', replyInThread: true, threadId: 'omt_ord_1', subtaskThreadCollapse: true });
    expect(sendCardCalls).toHaveLength(0);
    expect(sendPluginCalls).toHaveLength(0);

    // 2) Non-handover sessionRoute='main' group (`oc_collab_main_route`) when mainSession owns a DIFFERENT handover group (`oc_other_handover`):
    //    inbound thread reply AND async supervision/milestone ALL stay in `omt_collab_1`!
    const mainRouteBot = (await saveLarkConfig(repos.config, undefined, { ...bot, originalAppId: bot.appId, sessionRoute: 'main' })).find(item => item.appId === bot.appId)!;
    await coordinator.handle({
      messageId: 'om_collab_msg_1',
      threadId: 'omt_collab_1',
      chatId: 'oc_collab_main_route',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 在协作群话题里找主会话' }),
      senderOpenId: 'ou_alice',
      mentions: [{ key: '@bot', name: '托管主线程测试机器人', openId: 'ou_bot' }]
    }, mainRouteBot);

    await vi.waitFor(() => expect(replyPluginCalls).toHaveLength(2));
    expect(replyCardCalls[1]).toMatchObject({ messageId: 'om_collab_msg_1', replyInThread: true });
    expect(replyPluginCalls[1]).toMatchObject({ messageId: 'om_collab_msg_1', replyInThread: true });
    expect(capturedCtxs[1]).toMatchObject({ chatId: 'oc_collab_main_route', replyInThread: true, threadId: 'omt_collab_1', subtaskThreadCollapse: true });
    expect(sendCardCalls).toHaveLength(0);

    // 3) TurnSyncService:
    //    3a. Supervision & milestone for `oc_collab_main_route` (NOT `oc_other_handover`) stay in thread `omt_collab_1`
    //    3b. Topic-bound session (`thread:omt_ord_1`) stays in thread `omt_ord_1`
    const syncRuntime = new FakeSyncRuntime();
    syncRuntime.addSession(mainSession);
    syncRuntime.addSession(ordinaryThreadSession);
    const syncTracker = new LarkTurnTracker();
    const collabCtx = capturedCtxs[1]!;
    const collabMilestoneTask: AssistantTask = {
      id: 'atask_collab_ms',
      title: '协作群子任务',
      state: 'running',
      round: 0,
      ownerSessionId: mainSession.id,
      replyContext: collabCtx,
      createdAt: now(),
      updatedAt: now()
    };

    const syncService = new LarkTurnSyncService({
      runtime: syncRuntime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: syncTracker,
      resolveService: async () => service as unknown as LarkTurnSyncCardPort,
      assistant: {
        mainSessionId: mainSession.id,
        listTasks: () => [collabMilestoneTask],
        findTaskBySession: () => undefined
      },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    syncService.start();
    cleanups.push(() => syncService.close());

    // 3a. Milestone & supervision for oc_collab_main_route stay in thread
    const msRes = await syncService.handleAssistantTaskMutated(collabMilestoneTask);
    expect(msRes.sent).toBe(true);
    expect(replyTextCalls).toHaveLength(1);
    expect(replyTextCalls[0]).toMatchObject({ messageId: 'om_collab_msg_1', replyInThread: true });
    expect(sendTextCalls).toHaveLength(0);

    const supCollabId = 'task_sup_collab_1';
    syncTracker.recordTurnReplyContext(supCollabId, collabCtx, [collabMilestoneTask.id]);
    syncRuntime.addTask({ id: supCollabId, sessionId: mainSession.id, prompt: '协作群督办', origin: 'assistant-supervision', finalText: '协作群话题督办结论', status: 'completed', createdAt: now(), updatedAt: now() });
    syncRuntime.pushSessionEvent(mainSession.id, { id: 'sc_e1', sessionId: mainSession.id, taskId: supCollabId, sequence: 1, type: 'text', timestamp: now(), data: { role: 'assistant', text: '协作群话题督办结论' } });
    syncRuntime.emitStart({ sessionId: mainSession.id, taskId: supCollabId, prompt: '协作群督办', origin: 'assistant-supervision', agentId: 'claude', sessionSource: 'assistant-main', timestamp: now() });
    syncRuntime.emitTurn({ id: 'te_sc1', kind: 'completed', sessionId: mainSession.id, taskId: supCollabId, origin: 'assistant-supervision', agentId: 'claude', sessionSource: 'assistant-main', summary: '协作群话题督办结论', timestamp: now() });
    await syncService.flushPending();
    expect(replyCardCalls).toHaveLength(3);
    expect(replyCardCalls[2]).toMatchObject({ messageId: 'om_collab_msg_1', replyInThread: true });

    // 3b. Topic-bound session (`sourceId: ...:group:thread:omt_ord_1`) syncs into topic `omt_ord_1` via resolved anchor `om_ord_anchor`
    const topicTurnId = 'task_topic_bound_1';
    syncRuntime.addTask({ id: topicTurnId, sessionId: ordinaryThreadSession.id, prompt: 'Web 端追加', finalText: '话题绑定同步结论', status: 'completed', createdAt: now(), updatedAt: now() });
    syncRuntime.pushSessionEvent(ordinaryThreadSession.id, { id: 'tb_e1', sessionId: ordinaryThreadSession.id, taskId: topicTurnId, sequence: 1, type: 'text', timestamp: now(), data: { role: 'assistant', text: '话题绑定同步结论' } });
    syncRuntime.emitStart({ sessionId: ordinaryThreadSession.id, taskId: topicTurnId, prompt: 'Web 端追加', agentId: 'claude', sessionSource: 'lark', sessionSourceId: ordinaryThreadSession.sourceId, timestamp: now() });
    syncRuntime.emitTurn({ id: 'te_tb1', kind: 'completed', sessionId: ordinaryThreadSession.id, taskId: topicTurnId, agentId: 'claude', sessionSource: 'lark', sessionSourceId: ordinaryThreadSession.sourceId, summary: '话题绑定同步结论', timestamp: now() });
    await syncService.flushPending();
    expect(replyCardCalls).toHaveLength(4);
    expect(replyCardCalls[3]).toMatchObject({ messageId: 'om_ord_anchor', replyInThread: true });
    expect(sendCardCalls).toHaveLength(0);
    expect(sendPluginCalls).toHaveLength(0);
  });
});
