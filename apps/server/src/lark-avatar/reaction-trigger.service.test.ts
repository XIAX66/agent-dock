import { afterEach, describe, expect, it, vi } from 'vitest';
import { LarkAvatarService, type LarkAvatarMainSession, type LarkAvatarRuntime, type LarkReactionPort } from './service.js';
import { legacyReactionTriggerKey } from './reaction-trigger.js';
import { LarkAvatarStore } from './store.js';
import type { LarkAvatarConfig, LarkAvatarCredentials } from './types.js';
import type { LarkProtocolClientHandlers, LarkProtocolClientLike } from './protocol/client.js';
import type { LarkIncomingMessage } from './protocol/proto.js';

const stores: LarkAvatarStore[] = [];
const services: LarkAvatarService[] = [];
const now = () => new Date('2026-01-01T00:00:00.000Z');

afterEach(async () => {
  vi.restoreAllMocks();
  for (const service of services.splice(0)) await service.close();
  for (const store of stores.splice(0)) store.close();
});

const baseConfig = (overrides: Partial<LarkAvatarConfig> = {}): LarkAvatarConfig => ({
  region: 'feishu',
  triggerPrefix: '/ai',
  contextMessages: 10,
  contextScope: 'anchor',
  replyInTopic: true,
  replyMode: 'direct',
  replyForwardMode: 'all',
  emojiReactions: false,
  messageRoute: 'avatar',
  reactionTriggerEnabled: true,
  reactionTriggerEmoji: 'THUMBSUP',
  reactionTriggerRoute: 'main',
  reactionTriggerIgnoreBots: true,
  reactionReplyEnabled: false,
  reactionReplyMode: 'reply',
  replySignature: '',
  agentTimeoutSeconds: 0,
  listening: true,
  listenChats: [],
  inboxMaxItems: 60,
  inboxCleanupWarnThreshold: 200,
  allowedSenders: [],
  agentId: 'codex',
  model: '',
  reasoningEffort: '',
  workspace: '/tmp/avatar-work',
  ...overrides
});

const message = {
  messageId: 'om_target',
  chatId: 'oc_chat',
  chatName: '测试群',
  chatType: 'group',
  senderId: 'ou_alice',
  senderName: '张三',
  content: '把发布说明整理一下',
  messageType: 'text',
  createTime: '1767225600000'
};

const credentials: LarkAvatarCredentials = {
  region: 'feishu',
  cookies: { session: 'session-1' },
  savedAt: Date.parse('2026-01-01T00:00:00.000Z'),
  deviceId: 'device-1',
  appKey: 'app-key',
  userId: '42',
  csrfToken: 'csrf',
  webAppId: 'web-app'
};

const fakeClient = () => {
  let handlers: LarkProtocolClientHandlers | undefined;
  const reacted: Array<{ messageId: string; type: string }> = [];
  const deletedReactions: Array<{ messageId: string; type: string }> = [];
  const sent: Array<{ chatId: string; text: string }> = [];
  /** 模拟「reaction 事件先于 HTTP 响应到达」：react() 挂起直到 release。 */
  let gate: Promise<void> | undefined;
  let openGate: (() => void) | undefined;
  let reactResult: { count: number } = { count: 1 };
  let reactError: Error | undefined;
  const client: LarkProtocolClientLike = {
    start(next) {
      handlers = next;
      next.onStatus({ state: 'connected' });
    },
    stop() {},
    reconnect() {},
    async sendText(input) {
      sent.push(input);
      return { messageId: `om_sent_${sent.length}` };
    },
    async react(messageId, type) {
      reacted.push({ messageId, type });
      if (gate) await gate;
      if (reactError) throw reactError;
      return reactResult;
    },
    async deleteReaction(messageId, type) {
      deletedReactions.push({ messageId, type });
      return { count: 0 };
    },
    async lookup(chatIds, userIds) {
      return {
        chats: new Map(chatIds.map(id => [id, { id, name: '测试群', type: 2, chatMode: 1, userCount: 2, memberCount: 2, lastMessagePosition: 10 }])),
        chatters: new Map(userIds.map(id => [id, { id, name: id === '42' ? '我' : '张三', avatarUrl: '', email: '' }]))
      };
    },
    async history() { return []; },
    async listChats() { return []; },
    async syncRecent() { return 0; }
  };
  return {
    client,
    reacted,
    deletedReactions,
    sent,
    holdReactions() {
      gate = new Promise<void>(resolve => { openGate = resolve; });
    },
    releaseReactions() {
      openGate?.();
      gate = undefined;
      openGate = undefined;
    },
    setReactionResult(result: { count: number }) { reactResult = result; },
    setReactionError(error: Error | undefined) { reactError = error; },
    async emit(input: Partial<LarkIncomingMessage>) {
      await handlers?.onMessage({
        messageId: 'om_1',
        type: 4,
        fromId: '42',
        chatId: 'oc_chat',
        chatType: 2,
        createTime: 1_767_225_600,
        content: '你好',
        rootId: '',
        parentId: '',
        threadId: '',
        position: 1,
        cid: '',
        atUserIds: [],
        atMe: false,
        raw: {},
        ...input
      }, { backfill: false });
    }
  };
};

const harness = (input: {
  config?: Partial<LarkAvatarConfig>;
  mainSessionId?: string;
  withCredentials?: boolean;
  sendReply?: string | null;
  store?: LarkAvatarStore;
} = {}) => {
  const store = input.store ?? new LarkAvatarStore(':memory:');
  if (!input.store) {
    stores.push(store);
    store.saveState({
      id: 'avatar_1',
      config: baseConfig(input.config),
      ...(input.withCredentials ? { account: { userId: '42', name: '测试用户' } } : {}),
      state: 'connected',
      createdAt: now().toISOString(),
      updatedAt: now().toISOString()
    });
    if (input.withCredentials) store.saveCredentials(credentials);
  }

  const started: Array<{ source?: string; sourceId?: string; systemPrompt?: string }> = [];
  const dispatched: Array<{ sessionId: string; prompt: string; agentPrompt?: string; origin?: string; clientMessageId?: string }> = [];
  const sessions: Array<{ id: string; source?: string; sourceId?: string }> = [];
  let sequence = 0;
  const runtime: LarkAvatarRuntime = {
    async getSession(id) { return sessions.find(session => session.id === id); },
    async listSessions() { return sessions; },
    async start(options) {
      started.push(options);
      const session = { id: `ses_${sessions.length + 1}`, ...(options.source ? { source: options.source } : {}), ...(options.sourceId ? { sourceId: options.sourceId } : {}) };
      sessions.push(session);
      return session;
    },
    async dispatch(id, prompt, _mode, agentPrompt, _risk, origin, clientMessageId) {
      dispatched.push({
        sessionId: id,
        prompt,
        ...(agentPrompt ? { agentPrompt } : {}),
        ...(origin ? { origin } : {}),
        ...(clientMessageId ? { clientMessageId } : {})
      });
      return { id: `task_${++sequence}`, status: 'queued' };
    },
    async send() { return { finalText: input.sendReply ?? null }; }
  };
  const mainDispatches: Array<{ prompt: string; agentPrompt: string; origin?: string; clientMessageId?: string }> = [];
  const mainSession: LarkAvatarMainSession = {
    id: () => input.mainSessionId,
    async dispatch(request) {
      mainDispatches.push(request);
      return { id: `task_main_${mainDispatches.length}`, status: 'queued' };
    }
  };
  const client = fakeClient();
  const warnings: unknown[] = [];
  const service = new LarkAvatarService({
    databaseUrl: ':memory:',
    runtime,
    store,
    mainSession,
    clientFactory: () => client.client,
    clock: now,
    reactionArbitrationWindowMs: 25,
    log: { info: () => undefined, warn: msg => { warnings.push(msg); } }
  });
  services.push(service);
  return { service, store, runtime, mainSession, started, dispatched, mainDispatches, client, warnings };
};

const port = (overrides: Partial<LarkReactionPort> = {}): LarkReactionPort => ({
  getMessage: vi.fn(async () => message),
  listContext: vi.fn(async () => [message]),
  sendAskCard: vi.fn(async () => ({ messageId: 'om_card' })),
  updateAskCard: vi.fn(async () => undefined),
  ...overrides
});

const userReaction = { messageId: 'om_target', emojiType: 'THUMBSUP', operatorId: 'ou_me', operatorType: 'user' as const };

describe('Lark avatar reaction trigger', () => {
  it('does nothing when disabled or when the emoji does not match', async () => {
    const disabled = harness({ config: { reactionTriggerEnabled: false } });
    const disabledPort = port();
    await expect(disabled.service.handleReaction(userReaction, disabledPort)).resolves.toMatchObject({ ok: false, reason: 'disabled' });
    expect(disabledPort.getMessage).not.toHaveBeenCalled();

    const mismatch = harness({ config: { reactionTriggerEmoji: 'DONE' } });
    await expect(mismatch.service.handleReaction(userReaction, port())).resolves.toMatchObject({ ok: false, reason: 'emoji_mismatch' });
    expect(mismatch.mainDispatches).toHaveLength(0);
  });

  it('respects paused listening and the listenChats allowlist', async () => {
    const paused = harness({ config: { listening: false } });
    const pausedPort = port();
    await expect(paused.service.handleReaction(userReaction, pausedPort)).resolves.toMatchObject({ ok: false, reason: 'listening_paused' });
    expect(pausedPort.getMessage).not.toHaveBeenCalled();
    expect(paused.store.listReactionTriggers()[0]).toMatchObject({ state: 'ignored', reason: 'listening_paused' });

    const filtered = harness({ config: { listenChats: ['oc_other'] }, mainSessionId: 'ses_main' });
    await expect(filtered.service.handleReaction(userReaction, port())).resolves.toMatchObject({ ok: false, reason: 'chat_not_listened' });
    expect(filtered.mainDispatches).toHaveLength(0);
    expect(filtered.store.listReactionTriggers()[0]).toMatchObject({ state: 'ignored', reason: 'chat_not_listened' });
  });

  it('routes to the main session with origin=emoji so no user bubble appears', async () => {
    const { service, mainDispatches, store } = harness({ mainSessionId: 'ses_main' });
    const result = await service.handleReaction(userReaction, port());
    expect(result).toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_main', taskId: 'task_main_1' });
    expect(mainDispatches).toHaveLength(1);
    expect(mainDispatches[0]).toMatchObject({ origin: 'emoji' });
    expect(mainDispatches[0]!.agentPrompt).toContain('← 表情触发目标');
    expect(mainDispatches[0]!.agentPrompt).toContain('把发布说明整理一下');
    expect(store.listReactionTriggers()[0]).toMatchObject({
      state: 'dispatched',
      route: 'main',
      sessionId: 'ses_main',
      taskId: 'task_main_1',
      emoji: 'THUMBSUP'
    });
  });

  it('exposes the last event and the skip reason through diagnostics', async () => {
    const mismatch = harness({ config: { reactionTriggerEmoji: 'DONE' } });
    await mismatch.service.handleReaction(userReaction, port());
    expect(mismatch.service.reactionDiagnostics().lastEvent).toMatchObject({
      messageId: 'om_target',
      emojiType: 'THUMBSUP',
      outcome: 'ignored:emoji_mismatch'
    });

    const bot = harness({ config: { reactionTriggerEmoji: 'THUMBSUP' } });
    await bot.service.handleReaction({ ...userReaction, operatorType: 'bot', operatorId: 'cli_bot', actionTime: '1' }, port());
    expect(bot.service.reactionDiagnostics().lastEvent).toMatchObject({ outcome: 'ignored:bot_reaction' });
    expect(bot.store.listReactionTriggers()[0]).toMatchObject({ state: 'ignored', reason: 'bot_reaction', actionTime: '1' });
  });

  it('quietly replies only the final answer to the original message once the turn completes', async () => {
    const { service, runtime, mainDispatches } = harness({ mainSessionId: 'ses_main', config: { reactionReplyEnabled: true } });
    const listeners: Array<(event: any) => void> = [];
    runtime.subscribe = (_id, listener) => { listeners.push(listener); return () => { listeners.splice(listeners.indexOf(listener), 1); }; };
    const replyText = vi.fn(async () => ({ messageId: 'om_reply' }));
    await service.handleReaction(userReaction, port({ replyText, getMessage: vi.fn(async () => ({ ...message, threadId: 'omt_1' })) }));
    const emit = (task: Record<string, unknown>) => { for (const listener of [...listeners]) listener({ type: 'task', data: { task } }); };
    emit({ id: 'task_other', status: 'completed', finalText: '别的轮次' });
    emit({ id: 'task_main_1', status: 'running' });
    expect(replyText).not.toHaveBeenCalled();
    emit({ id: 'task_main_1', status: 'completed', finalText: '整理好了' });
    expect(replyText).toHaveBeenCalledTimes(1);
    expect(replyText).toHaveBeenCalledWith({ messageId: 'om_target', text: '整理好了', replyInThread: true });
    expect(listeners).toHaveLength(0);
    expect(mainDispatches[0]!.agentPrompt).toContain('自动回复到目标消息下');
  });

  it('opens a thread on the original message in thread mode', async () => {
    const { service, runtime } = harness({ mainSessionId: 'ses_main', config: { reactionReplyEnabled: true, reactionReplyMode: 'thread' } });
    let listener: ((event: any) => void) | undefined;
    runtime.subscribe = (_id, next) => { listener = next; return () => { listener = undefined; }; };
    const replyText = vi.fn(async () => ({ messageId: 'om_reply' }));
    await service.handleReaction(userReaction, port({ replyText }));
    listener?.({ type: 'task', data: { task: { id: 'task_main_1', status: 'completed', finalText: '好了' } } });
    expect(replyText).toHaveBeenCalledWith({ messageId: 'om_target', text: '好了', replyInThread: true });
  });

  it('does not force replyInThread when reactionReplyMode=reply and target only carries default Web threadId (#113)', async () => {
    const { service, runtime } = harness({ mainSessionId: 'ses_main', config: { reactionReplyEnabled: true, reactionReplyMode: 'reply' } });
    let listener: ((event: any) => void) | undefined;
    runtime.subscribe = (_id, next) => { listener = next; return () => { listener = undefined; }; };
    const replyText = vi.fn(async () => ({ messageId: 'om_reply' }));

    // 1. 顶层消息携带 threadId === messageId（position >= 0）：不应强制开话题
    await service.handleReaction(
      userReaction,
      port({ replyText, getMessage: vi.fn(async () => ({ ...message, chatType: 'group', threadId: message.messageId, position: 12 })) })
    );
    listener?.({ type: 'task', data: { task: { id: 'task_main_1', status: 'completed', finalText: '主会话引用即可' } } });
    expect(replyText).toHaveBeenCalledWith({ messageId: 'om_target', text: '主会话引用即可' });

    // 2. 普通群真正的话题回复（position < 0 且 threadId !== messageId）：应保持留在话题内
    replyText.mockClear();
    await service.handleReaction(
      { ...userReaction, messageId: 'om_real_thread_msg', actionTime: '1700000000999' },
      port({
        replyText,
        getMessage: vi.fn(async () => ({
          ...message,
          messageId: 'om_real_thread_msg',
          chatType: 'group',
          rootId: '7481000',
          threadId: '7481000',
          position: -3
        }))
      })
    );
    listener?.({ type: 'task', data: { task: { id: 'task_main_2', status: 'completed', finalText: '留在话题里' } } });
    expect(replyText).toHaveBeenCalledWith({ messageId: 'om_real_thread_msg', text: '留在话题里', replyInThread: true });
  });

  it('does not reply or promise a reply when the switch is off', async () => {
    const { service, runtime, mainDispatches } = harness({ mainSessionId: 'ses_main' });
    const subscribe = vi.fn(() => () => undefined);
    runtime.subscribe = subscribe;
    const replyText = vi.fn(async () => ({ messageId: 'om_reply' }));
    await service.handleReaction(userReaction, port({ replyText }));
    expect(subscribe).not.toHaveBeenCalled();
    expect(mainDispatches[0]!.agentPrompt).toContain('不要向飞书发送消息');
  });

  it('does not reply when the turn is interrupted', async () => {
    const { service, runtime } = harness({ mainSessionId: 'ses_main', config: { reactionReplyEnabled: true } });
    let listener: ((event: any) => void) | undefined;
    runtime.subscribe = (_id, next) => { listener = next; return () => { listener = undefined; }; };
    const replyText = vi.fn(async () => ({ messageId: 'om_reply' }));
    await service.handleReaction(userReaction, port({ replyText }));
    listener?.({ type: 'task', data: { task: { id: 'task_main_1', status: 'interrupted', finalText: '半截' } } });
    expect(replyText).not.toHaveBeenCalled();
    expect(listener).toBeUndefined();
  });

  it('replies without replyInThread on top-level messages in reply mode and ignores empty finalText', async () => {
    const topLevel = harness({ mainSessionId: 'ses_main', config: { reactionReplyEnabled: true, reactionReplyMode: 'reply' } });
    const listeners: Array<(event: any) => void> = [];
    topLevel.runtime.subscribe = (_id, listener) => {
      listeners.push(listener);
      return () => { const idx = listeners.indexOf(listener); if (idx >= 0) listeners.splice(idx, 1); };
    };
    const replyText = vi.fn(async () => ({ messageId: 'om_reply' }));
    await topLevel.service.handleReaction(userReaction, port({ replyText }));
    listeners[0]?.({ type: 'task', data: { task: { id: 'task_main_1', status: 'completed', finalText: '直接引用回复' } } });
    expect(replyText).toHaveBeenCalledTimes(1);
    expect(replyText).toHaveBeenCalledWith({ messageId: 'om_target', text: '直接引用回复' });
    expect(listeners).toHaveLength(0);

    await topLevel.service.handleReaction({ ...userReaction, operatorId: 'ou_empty' }, port({ replyText }));
    listeners[0]?.({ type: 'task', data: { task: { id: 'task_main_2', status: 'completed', finalText: '   \n\t  ' } } });
    expect(replyText).toHaveBeenCalledTimes(1);
    expect(listeners).toHaveLength(0);
  });

  it('subscribes before dispatch so synchronous/fast terminal events are never missed and never leak listeners', async () => {
    const { service, runtime, mainSession } = harness({ mainSessionId: 'ses_main', config: { reactionReplyEnabled: true } });
    const listeners: Array<(event: any) => void> = [];
    runtime.subscribe = (_id, listener) => {
      listeners.push(listener);
      return () => { const idx = listeners.indexOf(listener); if (idx >= 0) listeners.splice(idx, 1); };
    };
    const origDispatch = mainSession.dispatch;
    mainSession.dispatch = async request => {
      // 模拟 enqueueTask 在 dispatch 返回前就同步触发终态 task 事件
      const task = await origDispatch(request);
      for (const listener of [...listeners]) {
        listener({ type: 'task', data: { task: { id: task.id, status: 'completed', finalText: '秒回结果' } } });
      }
      return task;
    };
    const replyText = vi.fn(async () => ({ messageId: 'om_reply' }));
    await service.handleReaction(userReaction, port({ replyText }));
    expect(replyText).toHaveBeenCalledTimes(1);
    expect(replyText).toHaveBeenCalledWith({ messageId: 'om_target', text: '秒回结果' });
    expect(listeners).toHaveLength(0);
  });

  it('handles already-terminal deduplicated dispatch results and cleans up listeners on dispatch error or close()', async () => {
    const dedup = harness({ mainSessionId: 'ses_main', config: { reactionReplyEnabled: true } });
    const dedupListeners: Array<(event: any) => void> = [];
    dedup.runtime.subscribe = (_id, listener) => {
      dedupListeners.push(listener);
      return () => { const idx = dedupListeners.indexOf(listener); if (idx >= 0) dedupListeners.splice(idx, 1); };
    };
    dedup.mainSession.dispatch = async () => ({ id: 'task_dedup_1', status: 'completed', finalText: '命中去重终态' });
    const replyText = vi.fn(async () => ({ messageId: 'om_reply' }));
    await dedup.service.handleReaction(userReaction, port({ replyText }));
    expect(replyText).toHaveBeenCalledWith({ messageId: 'om_target', text: '命中去重终态' });
    expect(dedupListeners).toHaveLength(0);

    // dispatch 抛错时立即退订，不泄漏监听
    const failing = harness({ mainSessionId: 'ses_main', config: { reactionReplyEnabled: true } });
    const failListeners: Array<(event: any) => void> = [];
    failing.runtime.subscribe = (_id, listener) => {
      failListeners.push(listener);
      return () => { const idx = failListeners.indexOf(listener); if (idx >= 0) failListeners.splice(idx, 1); };
    };
    failing.mainSession.dispatch = async () => { throw new Error('dispatch boom'); };
    await expect(failing.service.handleReaction(userReaction, port({ replyText }))).resolves.toMatchObject({ ok: false, action: 'failed' });
    expect(failListeners).toHaveLength(0);

    // failed / cancelled 终态不回复且退订；close() 统一清理仍在等待的订阅
    const lifecycle = harness({ mainSessionId: 'ses_main', config: { reactionReplyEnabled: true } });
    const lcListeners: Array<(event: any) => void> = [];
    lifecycle.runtime.subscribe = (_id, listener) => {
      lcListeners.push(listener);
      return () => { const idx = lcListeners.indexOf(listener); if (idx >= 0) lcListeners.splice(idx, 1); };
    };
    const lcReply = vi.fn(async () => ({ messageId: 'om_reply' }));
    await lifecycle.service.handleReaction({ ...userReaction, operatorId: 'ou_fail' }, port({ replyText: lcReply }));
    lcListeners[0]?.({ type: 'task', data: { task: { id: 'task_main_1', status: 'failed', finalText: '失败输出' } } });
    expect(lcReply).not.toHaveBeenCalled();
    expect(lcListeners).toHaveLength(0);

    await lifecycle.service.handleReaction({ ...userReaction, operatorId: 'ou_cancel' }, port({ replyText: lcReply }));
    lcListeners[0]?.({ type: 'task', data: { task: { id: 'task_main_2', status: 'cancelled', finalText: '取消输出' } } });
    expect(lcReply).not.toHaveBeenCalled();
    expect(lcListeners).toHaveLength(0);

    await lifecycle.service.handleReaction({ ...userReaction, operatorId: 'ou_stop' }, port({ replyText: lcReply }));
    lcListeners[0]?.({ type: 'status', data: { state: 'stopped' } });
    expect(lcListeners).toHaveLength(0);

    await lifecycle.service.handleReaction({ ...userReaction, operatorId: 'ou_close' }, port({ replyText: lcReply }));
    expect(lcListeners).toHaveLength(1);
    await lifecycle.service.close();
    expect(lcListeners).toHaveLength(0);
  });

  it('splits long replies into chunks and logs a warning when replyText rejects', async () => {
    const { service, runtime, warnings } = harness({ mainSessionId: 'ses_main', config: { reactionReplyEnabled: true } });
    let listener: ((event: any) => void) | undefined;
    runtime.subscribe = (_id, next) => { listener = next; return () => { listener = undefined; }; };
    const sentChunks: string[] = [];
    const replyText = vi.fn(async (input: { messageId: string; text: string; replyInThread?: boolean }) => {
      sentChunks.push(input.text);
      return { messageId: `om_chunk_${sentChunks.length}` };
    });
    await service.handleReaction(userReaction, port({ replyText }));
    const longAnswer = `${'第一段。'.repeat(700)}\n${'第二段。'.repeat(700)}`;
    listener?.({ type: 'task', data: { task: { id: 'task_main_1', status: 'completed', finalText: longAnswer } } });
    await vi.waitFor(() => expect(sentChunks.length).toBeGreaterThan(1));
    expect(sentChunks.every(chunk => chunk.length <= 3_500)).toBe(true);
    expect(sentChunks.join('\n').replace(/\s+/g, '')).toBe(longAnswer.replace(/\s+/g, ''));

    // replyText 抛错仅记 warn，不抛出未捕获拒绝
    const failingReply = vi.fn(async () => { throw new Error('lark rate limited'); });
    await service.handleReaction({ ...userReaction, operatorId: 'ou_err' }, port({ replyText: failingReply }));
    listener?.({ type: 'task', data: { task: { id: 'task_main_2', status: 'completed', finalText: '要发送的正文' } } });
    await vi.waitFor(() => expect(warnings.some(msg => String(msg).includes('lark rate limited'))).toBe(true));
  });

  it('supports quiet reply on ask-card route resolution after restart and degrades safely when no port is available', async () => {
    const beforeRestart = harness({
      config: { reactionTriggerRoute: 'ask', reactionReplyEnabled: true, reactionReplyMode: 'thread' },
      mainSessionId: 'ses_main'
    });
    await expect(beforeRestart.service.handleReaction(userReaction, port({ replyText: vi.fn(async () => ({ messageId: 'om_r' })) }), { appId: 'cli_bot_1' }))
      .resolves.toMatchObject({ ok: true, action: 'awaiting_route' });
    const triggerKey = beforeRestart.store.listReactionTriggers()[0]!.key;

    // 模拟进程重启：新建同 store 实例，内存 reactionPorts 为空；传入新 port 后仍可静默回复
    const afterRestart = harness({ store: beforeRestart.store, mainSessionId: 'ses_main' });
    let listener: ((event: any) => void) | undefined;
    afterRestart.runtime.subscribe = (_id, next) => { listener = next; return () => { listener = undefined; }; };
    const replyText = vi.fn(async () => ({ messageId: 'om_reply_after_restart' }));
    const restartedPort = port({ replyText });
    const resolved = await afterRestart.service.resolveReactionRoute({
      value: { action: 'avatar_reaction_route', trigger_id: triggerKey, route: 'main' },
      operatorId: 'ou_me',
      authorize: () => true,
      port: restartedPort
    });
    expect(resolved).toMatchObject({ type: 'success' });
    expect(afterRestart.mainDispatches[0]!.agentPrompt).toContain('自动回复到目标消息下');
    listener?.({ type: 'task', data: { task: { id: 'task_main_1', status: 'completed', finalText: '重启后卡片选路回复' } } });
    expect(replyText).toHaveBeenCalledWith({ messageId: 'om_target', text: '重启后卡片选路回复', replyInThread: true });

    // 若重启后确实拿不到可用 port，必须降级 replyToLark=false 并记录 warn，保证提示词承诺与实际发送一致
    await expect(beforeRestart.service.handleReaction({ ...userReaction, operatorId: 'ou_no_port' }, port(), { appId: 'cli_bot_2' }))
      .resolves.toMatchObject({ ok: true, action: 'awaiting_route' });
    const secondKey = beforeRestart.store.listReactionTriggers()[0]!.key;
    const noPortRestart = harness({ store: beforeRestart.store, mainSessionId: 'ses_main' });
    const subscribeSpy = vi.fn(() => () => undefined);
    noPortRestart.runtime.subscribe = subscribeSpy;
    const degraded = await noPortRestart.service.resolveReactionRoute({
      value: { action: 'avatar_reaction_route', trigger_id: secondKey, route: 'main' },
      operatorId: 'ou_me',
      authorize: () => true
    });
    expect(degraded).toMatchObject({ type: 'success' });
    expect(noPortRestart.mainDispatches[0]!.agentPrompt).toContain('不要向飞书发送消息');
    expect(subscribeSpy).not.toHaveBeenCalled();
    expect(noPortRestart.warnings.some(msg => String(msg).includes('降级为不自动回复'))).toBe(true);
  });

  it('creates an independent session according to reactionSessionScope (chat default, thread, message) (#104)', async () => {
    // 默认 chat 粒度：同群连续对不同消息贴表情复用同一个会话
    const byChat = harness({ config: { reactionTriggerRoute: 'independent' } });
    const first = await byChat.service.handleReaction({ ...userReaction, messageId: 'om_target' }, port());
    expect(first).toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_1' });
    expect(byChat.started[0]).toMatchObject({ source: 'lark-avatar-reaction', sourceId: 'lark-reaction:oc_chat' });
    expect(byChat.dispatched).toHaveLength(1);
    expect(byChat.dispatched[0]).toMatchObject({ sessionId: 'ses_1' });
    expect(byChat.dispatched[0]!.origin).toBeUndefined();

    const second = await byChat.service.handleReaction(
      { ...userReaction, messageId: 'om_other' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_other' })) })
    );
    expect(second).toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_1' });
    expect(byChat.started).toHaveLength(1);

    // thread 粒度：真话题按话题复用，主消息流按群复用
    const byThread = harness({ config: { reactionTriggerRoute: 'independent', reactionSessionScope: 'thread' } });
    await byThread.service.handleReaction(
      { ...userReaction, messageId: 'om_main_top' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_main_top' })) })
    );
    await byThread.service.handleReaction(
      { ...userReaction, messageId: 'om_in_thread' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_in_thread', threadId: 'omt_42' })) })
    );
    expect(byThread.started.map(s => s.sourceId)).toEqual(['lark-reaction:oc_chat', 'lark-reaction:oc_chat:omt_42']);

    // message 粒度：兼容旧行为，每条消息单独起新会话
    const byMessage = harness({ config: { reactionTriggerRoute: 'independent', reactionSessionScope: 'message' } });
    await byMessage.service.handleReaction({ ...userReaction, messageId: 'om_target' }, port());
    expect(byMessage.started[0]).toMatchObject({ source: 'lark-avatar-reaction', sourceId: 'lark-reaction:oc_chat:om_target' });
  });

  it('asks first, then dispatches only after an authorised card action', async () => {
    const { service, mainDispatches, store } = harness({ config: { reactionTriggerRoute: 'ask' }, mainSessionId: 'ses_main' });
    const reactionPort = port();
    await expect(service.handleReaction(userReaction, reactionPort)).resolves.toMatchObject({ ok: true, action: 'awaiting_route' });
    expect(reactionPort.sendAskCard).toHaveBeenCalledOnce();
    const trigger = store.listReactionTriggers()[0]!;
    expect(trigger.state).toBe('awaiting_route');

    const denied = await service.resolveReactionRoute({
      value: { action: 'avatar_reaction_route', trigger_id: trigger.key, route: 'main' },
      operatorId: 'ou_stranger',
      authorize: () => false
    });
    expect(denied).toMatchObject({ type: 'warning' });
    expect(mainDispatches).toHaveLength(0);

    const accepted = await service.resolveReactionRoute({
      value: { action: 'avatar_reaction_route', trigger_id: trigger.key, route: 'main' },
      operatorId: 'ou_me',
      authorize: () => true
    });
    expect(accepted).toMatchObject({ type: 'success' });
    expect(mainDispatches).toHaveLength(1);
    expect(reactionPort.updateAskCard).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_card', ok: true }));
    expect(store.reactionTrigger(trigger.key)?.state).toBe('dispatched');

    const again = await service.resolveReactionRoute({
      value: { action: 'avatar_reaction_route', trigger_id: trigger.key, route: 'main' },
      authorize: () => true
    });
    expect(again).toMatchObject({ type: 'warning' });
    expect(mainDispatches).toHaveLength(1);
  });

  it('triggers once per user + message + emoji even if the event is redelivered', async () => {
    const { service, mainDispatches } = harness({ mainSessionId: 'ses_main' });
    await expect(service.handleReaction(userReaction, port())).resolves.toMatchObject({ ok: true });
    await expect(service.handleReaction(userReaction, port())).resolves.toMatchObject({ ok: false, reason: 'duplicate' });
    expect(mainDispatches).toHaveLength(1);

    // 不同用户对同一消息加同一个表情，是另一次触发。
    await expect(service.handleReaction({ ...userReaction, operatorId: 'ou_other' }, port())).resolves.toMatchObject({ ok: true });
    expect(mainDispatches).toHaveLength(2);
  });

  it('allows a retry after failure only when the user re-adds the reaction', async () => {
    const { service, mainDispatches, store } = harness({ mainSessionId: 'ses_main' });
    const denied = port({
      getMessage: vi.fn(async () => {
        throw Object.assign(new Error('403 Forbidden: no permission'), { code: 'LARK_PERMISSION_DENIED' });
      })
    });
    const first = { ...userReaction, operatorId: 'ou_retry', actionTime: '1000' };
    await expect(service.handleReaction(first, denied)).resolves.toMatchObject({ ok: false, reason: 'permission_denied' });
    // 同一条事件重投（action_time 相同）仍然是重复，不能自动重跑。
    await expect(service.handleReaction(first, port())).resolves.toMatchObject({ ok: false, reason: 'duplicate' });
    expect(mainDispatches).toHaveLength(0);

    // 用户重新加了一次表情（新 action_time），失败记录允许重试并成功派发。
    await expect(service.handleReaction({ ...first, actionTime: '2000' }, port()))
      .resolves.toMatchObject({ ok: true, action: 'trigger' });
    expect(mainDispatches).toHaveLength(1);
    expect(store.listReactionTriggers()[0]).toMatchObject({ state: 'dispatched', actionTime: '2000' });
  });

  it('excludes the avatar’s own acknowledgement reactions', async () => {
    const { service, client } = harness({
      config: { emojiReactions: true, ackReactionEmoji: 'OnIt', reactionTriggerEmoji: 'OnIt' },
      withCredentials: true
    });
    service.start();
    await client.emit({ messageId: 'om_self', content: '/ai 你好', fromId: '42' });
    await vi.waitFor(() => expect(client.reacted).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(client.reacted).toEqual([{ messageId: 'om_self', type: 'OnIt' }]);
    const result = await service.handleReaction(
      { messageId: 'om_self', emojiType: 'OnIt', operatorId: '42', operatorType: 'user' },
      port()
    );
    expect(result).toMatchObject({ ok: false, reason: 'self_reaction' });
  });

  it('ignores bot reactions by default and allows them when configured', async () => {
    const { service, mainDispatches } = harness({ mainSessionId: 'ses_main' });
    await expect(service.handleReaction({ ...userReaction, operatorType: 'bot', operatorId: 'cli_bot', actionTime: '100' }, port()))
      .resolves.toMatchObject({ ok: false, reason: 'bot_reaction' });
    expect(mainDispatches).toHaveLength(0);

    await service.saveConfig({ reactionTriggerIgnoreBots: false });
    await expect(service.handleReaction({ ...userReaction, operatorType: 'bot', operatorId: 'cli_bot', actionTime: '200' }, port()))
      .resolves.toMatchObject({ ok: true, action: 'trigger' });
    expect(mainDispatches).toHaveLength(1);
  });

  it('records permission failures with the underlying reason', async () => {
    const { service, store } = harness({ mainSessionId: 'ses_main' });
    const deniedPort = port({
      getMessage: vi.fn(async () => {
        throw Object.assign(new Error('403 Forbidden: no permission to read message'), { code: 'LARK_PERMISSION_DENIED' });
      })
    });
    const result = await service.handleReaction(userReaction, deniedPort);
    expect(result).toMatchObject({ ok: false, action: 'failed', reason: 'permission_denied' });
    expect(result.detail).toContain('no permission');
    expect(store.listReactionTriggers()[0]).toMatchObject({ state: 'failed' });
    expect(store.listReactionTriggers()[0]!.reason).toContain('permission_denied');
    expect(store.listReactionTriggers()[0]!.reason).toContain('403 Forbidden');
  });

  it('records a deleted or invisible message as missing_message', async () => {
    const { service } = harness({ mainSessionId: 'ses_main' });
    const missingPort = port({
      getMessage: vi.fn(async () => {
        throw Object.assign(new Error('Message om_target not found'), { code: 'LARK_MESSAGE_NOT_FOUND' });
      })
    });
    await expect(service.handleReaction(userReaction, missingPort))
      .resolves.toMatchObject({ ok: false, action: 'failed', reason: 'missing_message' });
  });

  it('fails cleanly when there is no main session or no ask-card support', async () => {
    const noMain = harness({ mainSessionId: undefined });
    await expect(noMain.service.handleReaction(userReaction, port())).resolves.toMatchObject({ ok: false, reason: 'no_main_session' });
    expect(noMain.mainDispatches).toHaveLength(0);

    const ask = harness({ config: { reactionTriggerRoute: 'ask' } });
    await expect(ask.service.handleReaction(userReaction, port({ sendAskCard: undefined })))
      .resolves.toMatchObject({ ok: false, reason: 'ask_card_failed' });
  });

  it('saves, clamps and round-trips the reaction settings', async () => {
    const { service } = harness({ config: { reactionTriggerEnabled: false, reactionTriggerEmoji: '', reactionTriggerRoute: 'ask' } });
    const saved = await service.saveConfig({
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: '👍',
      reactionTriggerRoute: 'independent',
      reactionTriggerIgnoreBots: false
    });
    expect(saved.config).toMatchObject({
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'THUMBSUP',
      reactionTriggerRoute: 'independent',
      reactionTriggerIgnoreBots: false
    });
    expect(service.publicState()?.config).toMatchObject({ reactionTriggerRoute: 'independent', reactionTriggerEmoji: 'THUMBSUP' });
    await expect(service.saveConfig({ reactionTriggerEmoji: '两个表情' })).rejects.toThrow('触发 emoji');
  });

  it('consumes its own reaction echo once and still lets a later user reaction trigger', async () => {
    const { service, client, mainDispatches } = harness({
      config: { emojiReactions: true, ackReactionEmoji: 'THUMBSUP', reactionTriggerEmoji: 'THUMBSUP' },
      withCredentials: true,
      mainSessionId: 'ses_main'
    });
    service.start();
    await client.emit({ messageId: 'om_echo', content: '/ai 你好', fromId: '42' });
    await vi.waitFor(() => expect(client.reacted).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 10));

    const echoPort = port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_echo' })) });
    // 第一条同 emoji 事件是替身自己加的表情回声：忽略，但只消费一次。
    await expect(service.handleReaction(
      { messageId: 'om_echo', emojiType: 'THUMBSUP', operatorId: 'ou_me', operatorType: 'user' },
      echoPort
    )).resolves.toMatchObject({ ok: false, reason: 'self_reaction' });
    // 真实用户随后加同一个表情，不能再被 selfReaction 永久排掉。
    await expect(service.handleReaction(
      { messageId: 'om_echo', emojiType: 'THUMBSUP', operatorId: 'ou_me', operatorType: 'user', actionTime: '2' },
      echoPort
    )).resolves.toMatchObject({ ok: true, action: 'trigger' });
    expect(mainDispatches).toHaveLength(1);
  });

  it('reports a generic message fetch failure instead of calling it dispatch_failed', async () => {
    const { service, store } = harness({ mainSessionId: 'ses_main' });
    const brokenPort = port({
      getMessage: vi.fn(async () => { throw new Error('socket hang up'); })
    });
    await expect(service.handleReaction(userReaction, brokenPort))
      .resolves.toMatchObject({ ok: false, action: 'failed', reason: 'message_fetch_failed' });
    expect(store.listReactionTriggers()[0]?.reason).toContain('message_fetch_failed');
  });

  it('matches the listenChats whitelist against the web chat id for oc_* events', async () => {
    const { service, mainDispatches } = harness({
      config: { listenChats: ['7654321'] },
      mainSessionId: 'ses_main'
    });
    const openApiMessage = { ...message, chatId: 'oc_chat_open', webChatId: '7654321' };
    await expect(service.handleReaction(userReaction, port({
      getMessage: vi.fn(async () => openApiMessage),
      listContext: vi.fn(async () => [openApiMessage])
    }))).resolves.toMatchObject({ ok: true, action: 'trigger' });
    expect(mainDispatches).toHaveLength(1);
  });

  it('records outbound emoji reaction failures for the settings diagnostics', async () => {
    const { service, client } = harness({
      config: { emojiReactions: true },
      withCredentials: true
    });
    client.client.react = vi.fn(async () => { throw new Error('gateway 500'); });
    service.start();
    await client.emit({ messageId: 'om_react_fail', content: '/ai 你好', fromId: '42' });
    await vi.waitFor(() => {
      expect(service.reactionDiagnostics().lastOutboundReaction?.failed.length).toBeGreaterThan(0);
    });
    const outbound = service.reactionDiagnostics().lastOutboundReaction!;
    expect(outbound).toMatchObject({ messageId: 'om_react_fail' });
    expect(outbound.picked).toEqual(['OnIt']);
    expect(outbound.failed[0]?.error).toContain('gateway 500');
  });
});

describe('Lark avatar reaction authorization and failure classification', () => {
  it('refuses a reaction from an operator outside the bot allow list on all routes', async () => {
    for (const route of ['main', 'independent', 'ask'] as const) {
      const { service, mainDispatches, dispatched, store } = harness({
        config: { reactionTriggerRoute: route },
        mainSessionId: 'ses_main'
      });
      const event = { ...userReaction, operatorId: `ou_stranger_${route}`, actionTime: '100' };
      await expect(service.handleReaction(event, port(), { authorizeOperator: () => false }))
        .resolves.toMatchObject({ ok: false, action: 'ignore', reason: 'operator_not_allowed' });
      expect(mainDispatches).toHaveLength(0);
      expect(dispatched).toHaveLength(0);
      expect(store.listReactionTriggers()[0]).toMatchObject({ state: 'ignored', reason: 'operator_not_allowed' });
    }
  });

  it('allows a reaction once the operator is authorized', async () => {
    const { service, mainDispatches } = harness({ mainSessionId: 'ses_main' });
    await expect(service.handleReaction(userReaction, port(), { authorizeOperator: operatorId => operatorId === 'ou_me' }))
      .resolves.toMatchObject({ ok: true, action: 'trigger' });
    expect(mainDispatches).toHaveLength(1);
  });

  it('classifies a real ask-card failure as ask_card_failed, not dispatch_failed', async () => {
    const { service, store, mainDispatches } = harness({ config: { reactionTriggerRoute: 'ask' } });
    const failing = port({
      sendAskCard: vi.fn(async () => {
        throw Object.assign(new Error('uuid too long'), { code: 'INVALID_IDEMPOTENCY_KEY' });
      })
    });
    await expect(service.handleReaction(userReaction, failing))
      .resolves.toMatchObject({ ok: false, action: 'failed', reason: 'ask_card_failed' });
    expect(store.listReactionTriggers()[0]).toMatchObject({ state: 'failed' });
    expect(store.listReactionTriggers()[0]!.reason).toContain('uuid too long');
    expect(mainDispatches).toHaveLength(0);
  });

  it('maps the OpenAPI missing-message code to missing_message', async () => {
    const { service } = harness({ mainSessionId: 'ses_main' });
    const missing = port({
      getMessage: vi.fn(async () => {
        throw Object.assign(new Error('message not found'), { code: 'LARK_OPENAPI_ERROR', details: { upstreamCode: 230030 } });
      })
    });
    await expect(service.handleReaction(userReaction, missing))
      .resolves.toMatchObject({ ok: false, action: 'failed', reason: 'missing_message' });
  });

  it('records the ask-card trigger id as a short, NUL-free id and keeps the uuid under 50 chars', async () => {
    const { service } = harness({ config: { reactionTriggerRoute: 'ask' } });
    const sendAskCard = vi.fn(async () => ({ messageId: 'om_card' }));
    await service.handleReaction(userReaction, port({ sendAskCard }));
    const input = sendAskCard.mock.calls[0]![0] as { triggerId: string };
    expect(input.triggerId).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(input.triggerId).not.toContain('\u0000');
    expect(`avatar-reaction-ask:${input.triggerId}`.length).toBeLessThanOrEqual(50);
  });

  it('does not expose message bodies or context through the diagnostics ledger', async () => {
    const { service } = harness({ mainSessionId: 'ses_main' });
    await service.handleReaction(userReaction, port());
    const diagnostics = service.reactionDiagnostics() as unknown as { triggers: Array<Record<string, unknown>> };
    expect(diagnostics.triggers[0]).toMatchObject({ messageId: 'om_target', state: 'dispatched' });
    expect(diagnostics.triggers[0]).not.toHaveProperty('payload');
    expect(JSON.stringify(diagnostics)).not.toContain('把发布说明整理一下');
  });

  it('passes a stable clientMessageId so a crash-and-replay cannot run the turn twice', async () => {
    const main = harness({ mainSessionId: 'ses_main' });
    await main.service.handleReaction(userReaction, port());
    const key = main.store.listReactionTriggers()[0]!.key;
    expect(main.mainDispatches[0]).toMatchObject({ clientMessageId: key });

    const independent = harness({ config: { reactionTriggerRoute: 'independent' } });
    await independent.service.handleReaction(userReaction, port());
    expect(independent.dispatched[0]).toMatchObject({ clientMessageId: key });
  });

  it('re-claims a stale pending record because dispatch never started', async () => {
    const { service, store, mainDispatches } = harness({ mainSessionId: 'ses_main' });
    await expect(service.handleReaction(userReaction, port())).resolves.toMatchObject({ ok: true });
    // 模拟「落账后、派发前崩溃」：pending 超过 2 分钟，派发从未发生，可以安全重领。
    const key = store.listReactionTriggers()[0]!.key;
    store.updateReactionTrigger(key, { state: 'pending', updatedAt: '2020-01-01T00:00:00.000Z' });
    await expect(service.handleReaction(userReaction, port())).resolves.toMatchObject({ ok: true });
    expect(mainDispatches).toHaveLength(2);
    // 两次派发共用同一个 clientMessageId，30 秒内的并发/网络重放会被 runtime 去重。
    expect(new Set(mainDispatches.map(item => item.clientMessageId)).size).toBe(1);
  });

  it('does not re-dispatch a stale dispatching record: the Agent turn may already have started', async () => {
    const { service, store, mainDispatches } = harness({ mainSessionId: 'ses_main' });
    await expect(service.handleReaction(userReaction, port())).resolves.toMatchObject({ ok: true });
    // 模拟「派发已开始、进程在写 dispatched 前崩溃」：runtime 的内存去重窗口只有 30 秒，
    // 2 分钟后自动重领会真的跑第二轮，所以这里必须停下来等用户重新加表情。
    const key = store.listReactionTriggers()[0]!.key;
    store.updateReactionTrigger(key, { state: 'dispatching', updatedAt: '2020-01-01T00:00:00.000Z' });
    await expect(service.handleReaction(userReaction, port())).resolves.toMatchObject({
      ok: false,
      action: 'failed',
      reason: 'dispatch_uncertain'
    });
    expect(mainDispatches).toHaveLength(1);
    expect(store.listReactionTriggers()[0]).toMatchObject({ state: 'failed' });
    expect(store.listReactionTriggers()[0]!.reason).toContain('dispatch_uncertain');
    // 用户重新加表情（新 action_time）才是明确的“再跑一次”。
    await expect(service.handleReaction({ ...userReaction, actionTime: '2' }, port())).resolves.toMatchObject({ ok: true });
    expect(mainDispatches).toHaveLength(2);
  });

  it('sends only one ask card when the same reaction is re-delivered', async () => {
    const { service } = harness({ config: { reactionTriggerRoute: 'ask' } });
    const sendAskCard = vi.fn(async () => ({ messageId: 'om_card' }));
    const shared = port({ sendAskCard });
    await service.handleReaction(userReaction, shared);
    await expect(service.handleReaction(userReaction, shared)).resolves.toMatchObject({ ok: false, reason: 'duplicate' });
    expect(sendAskCard).toHaveBeenCalledTimes(1);
  });

  it('records operator_identity_unresolved when the event only carries user_id/union_id', async () => {
    const { service, store } = harness({ mainSessionId: 'ses_main' });
    await expect(service.handleReaction(
      { ...userReaction, operatorIdentity: 'user_id' },
      port(),
      { authorizeOperator: () => false }
    )).resolves.toMatchObject({ ok: false, action: 'ignore', reason: 'operator_identity_unresolved' });
    expect(store.listReactionTriggers()[0]).toMatchObject({ state: 'ignored', reason: 'operator_identity_unresolved' });
  });

  it('treats an outbound reaction with count=0 as a failure and does not consume the user echo token', async () => {
    const { service, client, mainDispatches } = harness({
      config: { emojiReactions: true, ackReactionEmoji: 'THUMBSUP', reactionTriggerEmoji: 'THUMBSUP' },
      withCredentials: true,
      mainSessionId: 'ses_main'
    });
    client.setReactionResult({ count: 0 });
    service.start();
    await client.emit({ messageId: 'om_zero', content: '/ai 你好', fromId: '42' });
    await vi.waitFor(() => expect(service.reactionDiagnostics().lastOutboundReaction).toBeDefined());
    const outbound = service.reactionDiagnostics().lastOutboundReaction!;
    expect(outbound.picked).toEqual(['THUMBSUP']);
    expect(outbound.succeeded).toHaveLength(0);
    expect(outbound.failed).toHaveLength(1);
    expect(outbound.failed[0]!.error).toContain('count=0');
    // 没有真正加上表情，就不能留下「自己加过」的令牌，否则真实用户的表情会被吞掉。
    await expect(service.handleReaction(
      { messageId: 'om_zero', emojiType: 'THUMBSUP', operatorId: 'ou_me', operatorType: 'user' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_zero' })) })
    )).resolves.toMatchObject({ ok: true, action: 'trigger' });
    expect(mainDispatches).toHaveLength(1);
  });

  it('ignores its own feedback reaction even when the event arrives before the HTTP response', async () => {
    const { service, client, mainDispatches } = harness({
      config: { emojiReactions: true, ackReactionEmoji: 'THUMBSUP', reactionTriggerEmoji: 'THUMBSUP' },
      withCredentials: true,
      mainSessionId: 'ses_main'
    });
    client.holdReactions();
    service.start();
    const emitting = client.emit({ messageId: 'om_race', content: '/ai 你好', fromId: '42' });
    // react() 还挂着（HTTP 响应未返回），事件先到。
    await vi.waitFor(() => expect(client.reacted).toHaveLength(1));
    await expect(service.handleReaction(
      { messageId: 'om_race', emojiType: 'THUMBSUP', operatorId: 'ou_me', operatorType: 'user' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_race' })) })
    )).resolves.toMatchObject({ ok: false, reason: 'self_reaction' });
    expect(mainDispatches).toHaveLength(0);
    client.releaseReactions();
    await emitting;
  });

  it('downgrades legacy private_chat route smoothly to main without throwing', async () => {
    const { service, mainDispatches } = harness({
      config: { reactionTriggerRoute: 'main' },
      withCredentials: true,
      mainSessionId: 'ses_main'
    });
    const saved = await service.saveConfig({
      reactionTriggerRoute: 'private_chat' as unknown as 'main'
    });
    expect(saved.config.reactionTriggerRoute).toBe('main');
    service.start();
    const res = await service.handleReaction(
      { messageId: 'om_legacy_priv', emojiType: 'THUMBSUP', operatorId: 'ou_me', operatorType: 'user' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_legacy_priv' })) })
    );
    expect(res).toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_main' });
    expect(mainDispatches).toHaveLength(1);
  });

  it('retains outbound reaction failure count and lastFailed snapshot across subsequent successful triggers (#117)', async () => {
    const { service, client } = harness({
      config: { emojiReactions: true },
      withCredentials: true,
      mainSessionId: 'ses_main'
    });
    service.start();

    client.setReactionError(new Error('飞书网关请求失败：HTTP 400：message not found'));
    await client.emit({ messageId: 'om_fail_1', content: '/ai 第一次失败', fromId: '42' });
    await vi.waitFor(() => expect(service.reactionDiagnostics().outboundReactionStats?.failed).toBe(1));

    client.setReactionError(undefined);
    client.setReactionResult({ count: 1 });
    await client.emit({ messageId: 'om_ok_2', content: '/ai 第二次成功', fromId: '42' });
    await vi.waitFor(() => expect(service.reactionDiagnostics().outboundReactionStats?.total).toBe(2));

    const diag = service.reactionDiagnostics();
    expect(diag.lastOutboundReaction?.messageId).toBe('om_ok_2');
    expect(diag.lastOutboundReaction?.picked).toEqual(['OnIt']);
    expect(diag.lastOutboundReaction?.failed).toEqual([]);
    expect(diag.outboundReactionStats).toMatchObject({
      total: 2,
      succeeded: 1,
      failed: 1,
      lastFailed: {
        messageId: 'om_fail_1'
      }
    });
    expect(diag.outboundReactionStats?.lastFailed?.failed[0]?.error).toContain('message not found');
  });
});

describe('Lark avatar multi-bot binding, direction & arbitration (#102/#103)', () => {
  it('filters unbound bots before claiming lock and records per-app attempts without clobbering bound outcome (#103)', async () => {
    const { service, mainDispatches } = harness({
      config: { reactionTriggerBotAppIds: ['cli_bound'] },
      mainSessionId: 'ses_main'
    });
    const unboundPort = port();
    const boundPort = port();

    // 非绑定机器人先到达：必须忽略且不拉消息、不抢占锁
    const ignored = await service.handleReaction(
      { ...userReaction, actionTime: '5000', appId: 'cli_other' },
      unboundPort,
      { appId: 'cli_other', botName: '无关机器人' }
    );
    expect(ignored).toMatchObject({ ok: false, action: 'ignore', reason: 'bot_not_bound' });
    expect(unboundPort.getMessage).not.toHaveBeenCalled();

    // 绑定机器人随后到达：正常触发
    const triggered = await service.handleReaction(
      { ...userReaction, actionTime: '5000', appId: 'cli_bound' },
      boundPort,
      { appId: 'cli_bound', botName: '绑定机器人' }
    );
    expect(triggered).toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_main' });
    expect(mainDispatches).toHaveLength(1);

    // 另一非绑定机器人在绑定机器人之后到达：不得覆盖顶层 outcome，但记录在 appAttempts
    await service.handleReaction(
      { ...userReaction, actionTime: '5000', appId: 'cli_third' },
      unboundPort,
      { appId: 'cli_third', botName: '第三个机器人' }
    );
    const diag = service.reactionDiagnostics();
    expect(diag.lastEvent?.outcome).toBe('triggered:main');
    expect(diag.lastEvent?.appId).toBe('cli_bound');
    expect(diag.lastEvent?.appAttempts?.map(a => `${a.appId}:${a.outcome}`)).toEqual([
      'cli_other:ignored:bot_not_bound',
      'cli_bound:triggered:main',
      'cli_third:ignored:bot_not_bound'
    ]);
  });

  it('implicitly directs bot-authored messages to the sending bot without lock poisoning (#102)', async () => {
    const { service, mainDispatches } = harness({
      config: { reactionTriggerDirected: true, reactionTriggerTargetScope: 'all_messages' },
      mainSessionId: 'ses_main'
    });
    const botBMessage = { ...message, messageId: 'om_from_b', senderId: 'cli_bot_b', senderType: 'app', senderIdType: 'app_id' };
    const portA = port({ getMessage: vi.fn(async () => botBMessage) });
    const portB = port({ getMessage: vi.fn(async () => botBMessage) });
    const commonEvent = { ...userReaction, messageId: 'om_from_b', actionTime: '6000' };

    // Bot A 先收到事件：识别到是 Bot B 发出的消息，按 target_not_self 忽略且不抢账本锁
    const resA = await service.handleReaction(commonEvent, portA, {
      appId: 'cli_bot_a',
      botName: 'Bot A',
      eligibleBotAppIds: ['cli_bot_a', 'cli_bot_b']
    });
    expect(resA).toMatchObject({ ok: false, action: 'ignore', reason: 'target_not_self' });

    // Bot B 后收到事件：精准命中 ownedBySelf，零延迟直接触发（不弹选择卡）
    const resB = await service.handleReaction(commonEvent, portB, {
      appId: 'cli_bot_b',
      botName: 'Bot B',
      eligibleBotAppIds: ['cli_bot_a', 'cli_bot_b']
    });
    expect(resB).toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_main' });
    expect(portA.sendAskCard).not.toHaveBeenCalled();
    expect(portB.sendAskCard).not.toHaveBeenCalled();
    expect(mainDispatches).toHaveLength(1);
  });

  it('enforces own_bot_messages target scope by appId and botOpenId (#102)', async () => {
    const { service, mainDispatches } = harness({
      config: { reactionTriggerTargetScope: 'own_bot_messages' },
      mainSessionId: 'ses_main'
    });
    // 人类消息被忽略
    const humanRes = await service.handleReaction(
      { ...userReaction, messageId: 'om_human', actionTime: '7000' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_human', senderId: 'ou_alice', senderType: 'user' })) }),
      { appId: 'cli_bot_a', botOpenId: 'ou_bot_a' }
    );
    expect(humanRes).toMatchObject({ ok: false, action: 'ignore', reason: 'target_not_own_bot' });

    // 自己通过 botOpenId 发出的消息正常触发
    const ownRes = await service.handleReaction(
      { ...userReaction, messageId: 'om_own', actionTime: '7001' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_own', senderId: 'ou_bot_a', senderType: 'app', senderIdType: 'open_id' })) }),
      { appId: 'cli_bot_a', botOpenId: 'ou_bot_a' }
    );
    expect(ownRes).toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_main' });
    expect(mainDispatches).toHaveLength(1);
  });

  it('arbitrates same-daemon multi-bot human message collisions with a single bot-choice card and routes reply to chosen bot (#102)', async () => {
    const { service, runtime, mainDispatches, store } = harness({
      config: { reactionTriggerMultiBotMode: 'ask', reactionTriggerRoute: 'main', reactionReplyEnabled: true },
      mainSessionId: 'ses_main'
    });
    let listener: ((event: any) => void) | undefined;
    runtime.subscribe = (_id, next) => { listener = next; return () => { listener = undefined; }; };

    const sendAskCardA = vi.fn(async () => ({ messageId: 'om_bot_select_card' }));
    const updateAskCardA = vi.fn(async () => undefined);
    const replyTextA = vi.fn(async () => ({ messageId: 'om_reply_a' }));
    const sendAskCardB = vi.fn(async () => ({ messageId: 'om_should_not_send' }));
    const updateAskCardB = vi.fn(async () => undefined);
    const replyTextB = vi.fn(async () => ({ messageId: 'om_reply_b' }));

    const portA = port({ sendAskCard: sendAskCardA, updateAskCard: updateAskCardA, replyText: replyTextA });
    const portB = port({ sendAskCard: sendAskCardB, updateAskCard: updateAskCardB, replyText: replyTextB });
    const sharedEvent = { ...userReaction, messageId: 'om_multi_human', actionTime: '8000' };

    const [resA, resB] = await Promise.all([
      service.handleReaction(sharedEvent, portA, {
        appId: 'cli_bot_a',
        botName: '研发助手 A',
        eligibleBotAppIds: ['cli_bot_a', 'cli_bot_b'],
        botPriorityOrder: ['cli_bot_a', 'cli_bot_b']
      }),
      service.handleReaction(sharedEvent, portB, {
        appId: 'cli_bot_b',
        botName: '运维助手 B',
        eligibleBotAppIds: ['cli_bot_a', 'cli_bot_b'],
        botPriorityOrder: ['cli_bot_a', 'cli_bot_b']
      })
    ]);

    expect(resA).toMatchObject({ ok: true, action: 'awaiting_route' });
    expect(resB).toMatchObject({ ok: false, action: 'ignore', reason: 'arbitrated_other_bot' });
    expect(sendAskCardA).toHaveBeenCalledTimes(1);
    expect(sendAskCardB).not.toHaveBeenCalled();
    expect(sendAskCardA).toHaveBeenCalledWith(expect.objectContaining({
      candidates: [
        { appId: 'cli_bot_a', name: '研发助手 A' },
        { appId: 'cli_bot_b', name: '运维助手 B' }
      ],
      defaultRoute: 'main'
    }));

    // 用户点击卡片选择 Bot B：必须用发卡方 Bot A 更新原卡，同时用被选中的 Bot B 发最终静默回复！
    const triggerKey = store.listReactionTriggers()[0]!.key;
    const resolved = await service.resolveReactionRoute({
      value: { action: 'avatar_reaction_route', trigger_id: triggerKey, route: 'main', app_id: 'cli_bot_b' },
      operatorId: 'ou_me',
      appId: 'cli_bot_a',
      authorize: () => true,
      port: portA
    });
    expect(resolved).toMatchObject({ type: 'success' });
    expect(resolved?.content).toContain('运维助手 B');
    expect(updateAskCardA).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_bot_select_card', ok: true }));
    expect(updateAskCardB).not.toHaveBeenCalled();
    expect(mainDispatches).toHaveLength(1);

    listener?.({ type: 'task', data: { task: { id: 'task_main_1', status: 'completed', finalText: '由运维助手 B 回复' } } });
    expect(replyTextB).toHaveBeenCalledWith(expect.objectContaining({ text: '由运维助手 B 回复' }));
    expect(replyTextA).not.toHaveBeenCalled();
  });

  it('supports deterministic priority arbitration (first mode), single-bot direct execution, and cancel action (#102)', async () => {
    // 1. first 模式：优先级最高的 bot 自动执行，其余按 arbitrated_other_bot 忽略
    const firstMode = harness({
      config: { reactionTriggerMultiBotMode: 'first', reactionTriggerRoute: 'main' },
      mainSessionId: 'ses_main'
    });
    const ev1 = { ...userReaction, messageId: 'om_first', actionTime: '9001' };
    const [rB, rA] = await Promise.all([
      firstMode.service.handleReaction(ev1, port(), {
        appId: 'cli_bot_b',
        botName: 'Bot B',
        eligibleBotAppIds: ['cli_bot_a', 'cli_bot_b'],
        botPriorityOrder: ['cli_bot_a', 'cli_bot_b']
      }),
      firstMode.service.handleReaction(ev1, port(), {
        appId: 'cli_bot_a',
        botName: 'Bot A',
        eligibleBotAppIds: ['cli_bot_a', 'cli_bot_b'],
        botPriorityOrder: ['cli_bot_a', 'cli_bot_b']
      })
    ]);
    expect(rA).toMatchObject({ ok: true, action: 'trigger' });
    expect(rB).toMatchObject({ ok: false, action: 'ignore', reason: 'arbitrated_other_bot' });
    expect(firstMode.mainDispatches).toHaveLength(1);

    // 2. 只有 1 个在线机器人真正收到事件（另一个不在该群）：窗口结束后直接执行，不弹多余选择卡
    const soleBot = harness({
      config: { reactionTriggerMultiBotMode: 'ask', reactionTriggerRoute: 'main' },
      mainSessionId: 'ses_main'
    });
    const solePort = port();
    const soleRes = await soleBot.service.handleReaction(
      { ...userReaction, messageId: 'om_sole', actionTime: '9002' },
      solePort,
      {
        appId: 'cli_bot_a',
        botName: 'Bot A',
        eligibleBotAppIds: ['cli_bot_a', 'cli_bot_b']
      }
    );
    expect(soleRes).toMatchObject({ ok: true, action: 'trigger' });
    expect(solePort.sendAskCard).not.toHaveBeenCalled();

    // 3. 选择卡支持 cancel 取消
    const cancelCase = harness({ config: { reactionTriggerRoute: 'ask' }, mainSessionId: 'ses_main' });
    const cancelPort = port();
    await cancelCase.service.handleReaction({ ...userReaction, messageId: 'om_cancel', actionTime: '9003' }, cancelPort);
    const cancelKey = cancelCase.store.listReactionTriggers()[0]!.key;
    const cancelled = await cancelCase.service.resolveReactionRoute({
      value: { action: 'avatar_reaction_route', trigger_id: cancelKey, route: 'cancel' },
      operatorId: 'ou_me',
      authorize: () => true,
      port: cancelPort
    });
    expect(cancelled).toMatchObject({ type: 'success', content: '已取消' });
    expect(cancelCase.store.reactionTrigger(cancelKey)).toMatchObject({ state: 'ignored', reason: 'cancelled_by_user' });
    expect(cancelCase.mainDispatches).toHaveLength(0);
  });

  it('triggers on any configured emoji and deduplicates cross-emoji reactions per user + message (#148)', async () => {
    const { service, mainDispatches, store } = harness({
      config: { reactionTriggerEmoji: 'OK', reactionTriggerEmojis: ['OK', 'DONE'] },
      mainSessionId: 'ses_main'
    });

    // 1. 同一用户对同一条消息依次点 OK 与 DONE：只派发一次，第二次跨表情去重
    await expect(service.handleReaction(
      { messageId: 'om_target', emojiType: '👌', operatorId: 'ou_me', operatorType: 'user', actionTime: '1000' },
      port()
    )).resolves.toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_main' });
    expect(mainDispatches).toHaveLength(1);
    expect(store.listReactionTriggers()[0]).toMatchObject({ emoji: 'OK', state: 'dispatched' });

    const second = await service.handleReaction(
      { messageId: 'om_target', emojiType: 'done', operatorId: 'ou_me', operatorType: 'user', actionTime: '2000' },
      port()
    );
    expect(second).toMatchObject({ ok: false, action: 'ignore', reason: 'duplicate' });
    expect(second.detail).toContain('OK');
    expect(mainDispatches).toHaveLength(1);

    // 2. 另一位操作者对同一条消息点 DONE：独立触发
    await expect(service.handleReaction(
      { messageId: 'om_target', emojiType: '✅', operatorId: 'ou_other', operatorType: 'user', actionTime: '3000' },
      port()
    )).resolves.toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_main' });
    expect(mainDispatches).toHaveLength(2);
    expect(store.listReactionTriggers()[0]).toMatchObject({ emoji: 'DONE', operatorId: 'ou_other', state: 'dispatched' });

    // 3. 未配置的表情返回 emoji_mismatch
    await expect(service.handleReaction(
      { messageId: 'om_target', emojiType: 'SMILE', operatorId: 'ou_third', operatorType: 'user', actionTime: '4000' },
      port()
    )).resolves.toMatchObject({ ok: false, action: 'ignore', reason: 'emoji_mismatch' });
    expect(mainDispatches).toHaveLength(2);

    // 4. 机器人添加列表中的第 2 个表情（DONE）时，账本记录实际表情 DONE 而非首项 OK
    await expect(service.handleReaction(
      { messageId: 'om_bot_done', emojiType: 'DONE', operatorId: 'cli_bot', operatorType: 'bot', actionTime: '5000' },
      port()
    )).resolves.toMatchObject({ ok: false, action: 'ignore', reason: 'bot_reaction' });
    expect(store.listReactionTriggers()[0]).toMatchObject({
      messageId: 'om_bot_done',
      emoji: 'DONE',
      state: 'ignored',
      reason: 'bot_reaction'
    });
  });

  it('allows retrying with another configured emoji after a failed trigger and respects legacy upgrade ledger rows (#148)', async () => {
    const { service, mainDispatches, store } = harness({
      config: { reactionTriggerEmoji: 'OK', reactionTriggerEmojis: ['OK', 'DONE'] },
      mainSessionId: 'ses_main'
    });

    // 首次点 OK 因权限失败
    const denied = port({
      getMessage: vi.fn(async () => {
        throw Object.assign(new Error('403 Forbidden'), { code: 'LARK_PERMISSION_DENIED' });
      })
    });
    await expect(service.handleReaction(
      { messageId: 'om_retry_multi', emojiType: 'OK', operatorId: 'ou_me', operatorType: 'user', actionTime: '1000' },
      denied
    )).resolves.toMatchObject({ ok: false, action: 'failed', reason: 'permission_denied' });

    // 用户补点 DONE（新 actionTime）：允许重试并成功，账本记录最新命中的 DONE
    await expect(service.handleReaction(
      { messageId: 'om_retry_multi', emojiType: 'DONE', operatorId: 'ou_me', operatorType: 'user', actionTime: '2000' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_retry_multi' })) })
    )).resolves.toMatchObject({ ok: true, action: 'trigger' });
    expect(mainDispatches).toHaveLength(1);
    expect(store.listReactionTriggers()[0]).toMatchObject({ messageId: 'om_retry_multi', emoji: 'DONE', state: 'dispatched' });

    // 升级兼容：旧版含 emoji 的 dispatched 记录同样拦住升级后的同消息跨表情重复派发
    const legacyKey = legacyReactionTriggerKey({ messageId: 'om_pre_upgrade', operatorId: 'ou_me', emoji: 'OK' });
    store.claimReactionTrigger({
      key: legacyKey,
      messageId: 'om_pre_upgrade',
      operatorId: 'ou_me',
      operatorType: 'user',
      emoji: 'OK',
      route: 'main',
      state: 'dispatched',
      actionTime: '900',
      payload: {},
      createdAt: now().toISOString(),
      updatedAt: now().toISOString()
    });
    await expect(service.handleReaction(
      { messageId: 'om_pre_upgrade', emojiType: 'DONE', operatorId: 'ou_me', operatorType: 'user', actionTime: '3000' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_pre_upgrade' })) })
    )).resolves.toMatchObject({ ok: false, action: 'ignore', reason: 'duplicate' });
    expect(mainDispatches).toHaveLength(1);
  });

  it('saves, normalizes, validates and backward-compatibly migrates multi-emoji configs (#148)', async () => {
    const { service } = harness({ config: { reactionTriggerEnabled: false, reactionTriggerEmoji: '' } });

    // 1. 数组写入：归一化、大小写去重、保序并回填 reactionTriggerEmoji
    const savedMulti = await service.saveConfig({
      reactionTriggerEnabled: true,
      reactionTriggerEmojis: [':ok:', '✅', 'OK', 'done', 'fire']
    });
    expect(savedMulti.config).toMatchObject({
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'OK',
      reactionTriggerEmojis: ['OK', 'DONE', 'Fire']
    });

    // 2. 兼容老单值写入：同步更新数组
    const savedLegacy = await service.saveConfig({ reactionTriggerEmoji: '👍' });
    expect(savedLegacy.config).toMatchObject({
      reactionTriggerEmoji: 'THUMBSUP',
      reactionTriggerEmojis: ['THUMBSUP']
    });

    // 3. 局部更新其他字段不丢失多选列表
    await service.saveConfig({ reactionTriggerEmojis: ['OK', 'DONE'] });
    const partial = await service.saveConfig({ reactionTriggerRoute: 'independent' });
    expect(partial.config).toMatchObject({
      reactionTriggerEmoji: 'OK',
      reactionTriggerEmojis: ['OK', 'DONE'],
      reactionTriggerRoute: 'independent'
    });

    // 4. 清空列表同时清空兼容单值
    const cleared = await service.saveConfig({ reactionTriggerEmojis: [] });
    expect(cleared.config).toMatchObject({
      reactionTriggerEmoji: '',
      reactionTriggerEmojis: []
    });

    // 5. 非法项与超上限校验
    await expect(service.saveConfig({ reactionTriggerEmojis: ['OK', '两个表情'] })).rejects.toThrow('触发 emoji');
    const eleven = Array.from({ length: 11 }, (_, idx) => `Custom_${idx}`);
    await expect(service.saveConfig({ reactionTriggerEmojis: eleven })).rejects.toThrow('最多配置 10 个');
  });

  it('keeps self-reaction echo suppression intact across deleteReaction after default OnIt ack (#188)', async () => {
    const { service, client, mainDispatches } = harness({
      withCredentials: true,
      mainSessionId: 'ses_main',
      config: {
        emojiReactions: true,
        ackReactionEmoji: 'OnIt',
        reactionTriggerEnabled: true,
        reactionTriggerEmoji: 'OnIt',
        reactionTriggerEmojis: ['OnIt'],
        reactionTriggerRoute: 'main'
      }
    });
    service.start();

    await client.emit({ messageId: 'om_echo_del', fromId: '42', chatId: 'oc_chat', content: '/ai 验证撤回表情与回声令牌' });
    await vi.waitFor(() => expect(client.reacted).toEqual([{ messageId: 'om_echo_del', type: 'OnIt' }]));

    // 在延迟的 reaction.created_v1 到达前主动撤回 OnIt
    await expect(service.deleteReaction('om_echo_del', 'OnIt')).resolves.toEqual({ count: 0 });
    expect(client.deletedReactions).toEqual([{ messageId: 'om_echo_del', type: 'OnIt' }]);

    // 1) 先前 PutReaction 产生的延迟回声事件仍应被识别为 self_reaction 并拦截
    await expect(service.handleReaction(
      { messageId: 'om_echo_del', emojiType: 'OnIt', operatorId: 'ou_me', operatorType: 'user', actionTime: '1001' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_echo_del' })) })
    )).resolves.toMatchObject({ ok: false, action: 'ignore', reason: 'self_reaction' });
    expect(mainDispatches).toHaveLength(0);

    // 2) deleteReaction 没有多登记额外回声令牌，因此后续真实用户再次贴 OnIt 可以正常触发
    await expect(service.handleReaction(
      { messageId: 'om_echo_del', emojiType: 'OnIt', operatorId: 'ou_me', operatorType: 'user', actionTime: '2002' },
      port({ getMessage: vi.fn(async () => ({ ...message, messageId: 'om_echo_del' })) })
    )).resolves.toMatchObject({ ok: true, action: 'trigger' });
    expect(mainDispatches).toHaveLength(1);
  });
});
