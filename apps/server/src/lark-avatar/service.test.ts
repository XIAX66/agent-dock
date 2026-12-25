import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '@agent-dock/agent-dock-storage';
import protobuf from 'protobufjs';
import type { AgentEvent } from '@agent-dock/agent-dock-shared';
import { LarkAvatarService, type LarkAvatarMainSession, type LarkAvatarRuntime } from './service.js';
import type { LarkAvatarCardBridge } from './card.js';
import { LarkAvatarStore, MAX_INBOX_ITEMS } from './store.js';
import { LarkProtocolError, type LarkProtocolClientHandlers, type LarkProtocolClientLike } from './protocol/client.js';
import { encodePutMessageRequest, type LarkIncomingMessage } from './protocol/proto.js';

const stores: LarkAvatarStore[] = [];
const services: LarkAvatarService[] = [];
const tempDirs: string[] = [];

const protoRoot = protobuf.parse(
  readFileSync(new URL('./protocol/lark.proto', import.meta.url), 'utf8'),
  { keepCase: true }
).root;

interface DecodedPutMessage {
  chatId?: string;
  rootId?: string;
  parentId?: string;
  isReplyInThread?: boolean;
  atUserIdList?: string[];
  content?: { richText?: { elementIds?: string[]; elements?: { dictionary?: Record<string, { tag?: number; property?: Buffer }> } } };
}

const decodePutMessage = (input: Parameters<typeof encodePutMessageRequest>[0]): DecodedPutMessage => {
  const requestType = protoRoot.lookupType('lark.messages.PutMessageRequest');
  return requestType.toObject(requestType.decode(encodePutMessageRequest(input)), {
    longs: String, enums: Number, bytes: Buffer, defaults: false, arrays: true, objects: true
  }) as DecodedPutMessage;
};

afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const json = (value: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json', ...headers } });

const authFetcher = () => vi.fn<typeof fetch>().mockImplementation(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes('/suite/passport/frontier_ticket/')) return json({ ticket: 'ticket-1' });
  if (url.includes('/accounts/web/user')) {
    return json({ data: { user: { id: 42, name: '测试用户', avatar_url: 'https://example.com/me.png', email: 'test@example.com' } } });
  }
  if (url.includes('/messenger/')) {
    return new Response('window.__feishuMeta={appKey: "app-key", teaAppId: "161471"}', {
      status: 200,
      headers: { 'content-type': 'text/html' }
    });
  }
  if (url.includes('/accounts/csrf')) return new Response('', { status: 200 });
  throw new Error(`unexpected auth URL: ${url}`);
});

const message = (input: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage => ({
  messageId: 'om_1',
  type: 4,
  fromId: '100',
  chatId: 'oc_chat',
  chatType: 1,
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
});

const fakeRuntime = () => {
  const sessions = new Map<string, { id: string }>();
  const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
  const dispatched: Array<{ sessionId: string; prompt: string; agentPrompt?: string; mode?: 'queue' | 'interrupt'; origin?: string; clientMessageId?: string }> = [];
  const started: Array<{ agentId: string; cwd?: string; model?: string; reasoningEffort?: string; source?: string; sourceId?: string; systemPrompt?: string }> = [];
  let sequence = 0;
  const emit = (sessionId: string, type: AgentEvent['type'], data: unknown) => {
    const event: AgentEvent = {
      id: `evt_${++sequence}`,
      sessionId,
      sequence,
      type,
      timestamp: new Date().toISOString(),
      data
    };
    for (const listener of listeners.get(sessionId) ?? []) listener(event);
  };
  const runtime: LarkAvatarRuntime = {
    async getSession(id) { return sessions.get(id); },
    async start(input) {
      started.push(input);
      const session = { id: `ses_${started.length}` };
      sessions.set(session.id, session);
      return session;
    },
    async dispatch(id, prompt, mode, agentPrompt, _risk, origin, clientMessageId) {
      const taskId = `task_${++sequence}`;
      dispatched.push({
        sessionId: id,
        prompt,
        ...(agentPrompt ? { agentPrompt } : {}),
        ...(mode ? { mode } : {}),
        ...(origin ? { origin } : {}),
        ...(clientMessageId ? { clientMessageId } : {})
      });
      queueMicrotask(() => {
        emit(id, 'task', { task: { id: taskId, status: 'running' } });
        emit(id, 'text', { text: '第一段' });
        emit(id, 'text', { text: '，第二段' });
        emit(id, 'task', { task: { id: taskId, status: 'completed' } });
      });
      return { id: taskId, status: 'queued' };
    },
    subscribe(id, listener) {
      const set = listeners.get(id) ?? new Set();
      set.add(listener);
      listeners.set(id, set);
      return () => set.delete(listener);
    },
    async getTasks() { return []; }
  };
  return { runtime, dispatched, started };
};

const fakeClient = () => {
  let handlers: LarkProtocolClientHandlers | undefined;
  const sent: Array<{
    chatId: string;
    text: string;
    mentions?: Array<{ userId: string; content: string }>;
    rootId?: string;
    quote?: boolean;
    threadChat?: boolean;
    markdown?: boolean;
    quoteFooter?: string;
  }> = [];
  const reacted: Array<{ messageId: string; type: string }> = [];
  const historyMessages: LarkIncomingMessage[] = [];
  const historyCalls: Array<{ chatId: string; beforePosition: number; limit: number }> = [];
  const synced: Array<{ sinceMs: number; backfill?: boolean }> = [];
  const availableChats = [
    { id: 'oc_group', name: '测试群', type: 2, chatMode: 1, userCount: 2, memberCount: 2, lastMessagePosition: 10, avatarUrl: 'https://example.com/chat.png', updateTime: Date.parse('2026-01-01T00:00:00.000Z') },
    { id: 'oc_chat', name: '小肥鱼', type: 1, chatMode: 1, userCount: 2, memberCount: 2, lastMessagePosition: 5, avatarUrl: 'https://example.com/dm.png', updateTime: Date.parse('2025-12-31T00:00:00.000Z') }
  ];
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
    },
    async lookup(chatIds, userIds) {
      return {
        chats: new Map(chatIds.map(id => [id, {
          id,
          name: id === 'oc_group' ? '测试群' : '',
          type: id === 'oc_group' ? 2 : 1,
          chatMode: 1,
          userCount: 2,
          memberCount: 2,
          lastMessagePosition: 10,
          avatarUrl: 'https://example.com/chat.png'
        }])),
        chatters: new Map(userIds.map(id => [id, {
          id,
          name: id === '42' ? '我' : '小肥鱼',
          avatarUrl: `https://example.com/${id}.png`,
          email: ''
        }]))
      };
    },
    async history(chatId, beforePosition, limit) {
      historyCalls.push({ chatId, beforePosition, limit });
      return [...historyMessages];
    },
    async listChats() { return availableChats; },
    async syncRecent(sinceMs, options) {
      synced.push({ sinceMs, ...(options?.backfill !== undefined ? { backfill: options.backfill } : {}) });
      return 0;
    }
  };
  return {
    client,
    sent,
    reacted,
    historyMessages,
    historyCalls,
    synced,
    availableChats,
    async emit(input: Partial<LarkIncomingMessage>, meta?: { backfill?: boolean }) {
      await handlers?.onMessage(message(input), meta);
    }
  };
};

const createService = (input: {
  fetcher?: typeof fetch;
  client?: LarkProtocolClientLike;
  runtime?: LarkAvatarRuntime;
  llm?: { run(input: { prompt: string }): Promise<{ text: string }> };
  existingStore?: LarkAvatarStore;
  mainSession?: LarkAvatarMainSession;
  cardBridge?: LarkAvatarCardBridge;
  cardStageLookup?: { maxAttempts?: number; initialDelayMs?: number; maxDelayMs?: number };
  cardMaxBytes?: number;
  mediaDir?: string;
  clock?: () => Date;
} = {}) => {
  const store = input.existingStore ?? new LarkAvatarStore(':memory:');
  if (!input.existingStore) stores.push(store);
  const service = new LarkAvatarService({
    databaseUrl: ':memory:',
    runtime: input.runtime ?? fakeRuntime().runtime,
    store,
    fetcher: input.fetcher ?? authFetcher() as unknown as typeof fetch,
    clientFactory: () => input.client ?? fakeClient().client,
    ...(input.mediaDir ? { mediaDir: input.mediaDir } : {}),
    clock: input.clock ?? (() => new Date('2026-01-01T00:00:00.000Z')),
    llm: input.llm,
    ...(input.mainSession ? { mainSession: input.mainSession } : {}),
    ...(input.cardBridge ? { cardBridge: input.cardBridge } : {}),
    ...(input.cardStageLookup ? { cardStageLookup: input.cardStageLookup } : {}),
    ...(input.cardMaxBytes !== undefined ? { cardMaxBytes: input.cardMaxBytes } : {})
  });
  services.push(service);
  return service;
};

describe('Lark avatar service', () => {
  it('saves trigger rules without exposing credentials', async () => {
    const service = createService();
    await service.saveConfig({
      region: 'feishu', triggerPrefix: '!ai', contextMessages: 6,
      contextScope: 'chat', replyInTopic: false, replyMode: 'quote',
      emojiReactions: true, messageRoute: 'main', replySignature: '—— AI 替身', agentTimeoutSeconds: 900,
      listenChats: ['oc_1'],
      agentId: 'claude', model: 'opus', reasoningEffort: 'high', workspace: '/tmp/avatar-work'
    });
    expect(service.status()).toMatchObject({ configured: false, connected: false, listenChats: ['oc_1'] });
    expect(service.publicState()?.config).toMatchObject({
      region: 'feishu', triggerPrefix: '!ai', contextMessages: 6,
      contextScope: 'chat', replyInTopic: false, replyMode: 'quote',
      emojiReactions: true, messageRoute: 'main', replySignature: '—— AI 替身', agentTimeoutSeconds: 900,
      listenChats: ['oc_1'],
      agentId: 'claude', model: 'opus', reasoningEffort: 'high', workspace: '/tmp/avatar-work'
    });
    expect(JSON.stringify(service.publicState())).not.toContain('session');
  });

  it('defaults emoji reactions on with concrete OnIt ack emoji, preserves explicit false, and validates/preserves custom ackReactionEmoji across updates', async () => {
    const service = createService();
    await service.saveConfig({});
    expect(service.publicState()?.config.emojiReactions).toBe(true);
    expect(service.publicState()?.config.ackReactionEmoji).toBe('OnIt');

    // 显式关闭后，修改其他字段不得意外重开
    await service.saveConfig({ emojiReactions: false });
    await service.saveConfig({ triggerPrefix: '!ai' });
    expect(service.publicState()?.config).toMatchObject({
      emojiReactions: false,
      ackReactionEmoji: 'OnIt',
      triggerPrefix: '!ai'
    });

    await service.saveConfig({ emojiReactions: true });
    await service.saveConfig({ ackReactionEmoji: 'onit' });
    expect(service.publicState()?.config.ackReactionEmoji).toBe('OnIt');

    await service.saveConfig({ ackReactionEmoji: 'Typing' });
    await service.saveConfig({ triggerPrefix: '/ai' });
    expect(service.publicState()?.config).toMatchObject({
      emojiReactions: true,
      ackReactionEmoji: 'Typing'
    });

    // 清空时回退到具体专业默认 OnIt
    await service.saveConfig({ ackReactionEmoji: '' });
    expect(service.publicState()?.config.ackReactionEmoji).toBe('OnIt');

    // 非法表情代码拒绝保存并返回 400
    await expect(service.saveConfig({ ackReactionEmoji: '两个表情' })).rejects.toMatchObject({
      code: 'INVALID_REACTION_EMOJI',
      statusCode: 400
    });
  });

  it('preserves saved non-default agentId (trae) and agent settings when updating topic config', async () => {
    const service = createService();
    await service.saveConfig({
      agentId: 'trae',
      model: 'glm-4',
      reasoningEffort: 'high',
      workspace: '/tmp/trae-work',
      replyInTopic: true,
      replyMode: 'direct'
    });

    const afterTopicUpdate = await service.saveConfig({
      replyInTopic: false,
      replyMode: 'thread'
    });
    expect(afterTopicUpdate.config).toMatchObject({
      agentId: 'trae',
      model: 'glm-4',
      reasoningEffort: 'high',
      workspace: '/tmp/trae-work',
      replyInTopic: false,
      replyMode: 'thread'
    });

    const afterBlankAgentUpdate = await service.saveConfig({
      replyMode: 'quote',
      agentId: ''
    });
    expect(afterBlankAgentUpdate.config).toMatchObject({
      agentId: 'trae',
      model: 'glm-4',
      reasoningEffort: 'high',
      workspace: '/tmp/trae-work',
      replyInTopic: false,
      replyMode: 'quote'
    });

    const afterExplicitSwitch = await service.saveConfig({ agentId: 'claude' });
    expect(afterExplicitSwitch.config.agentId).toBe('claude');
  });

  it('completes QR login, stores cookies locally and starts the protocol client', async () => {
    const fake = fakeClient();
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/accounts/qrlogin/init')) {
        return json({ code: 0, data: { step_info: { token: 'qr-token' } } }, { 'x-flow-key': 'flow-1' });
      }
      if (url.includes('/accounts/qrlogin/polling')) {
        return json(
          { code: 0, data: { next_step: 'qr_login_success', step_info: { status: 0 } } },
          { 'set-cookie': 'session=session-1; Path=/; HttpOnly' }
        );
      }
      return authFetcher()(input);
    });
    const service = createService({ fetcher: fetcher as unknown as typeof fetch, client: fake.client });

    const started = await service.startQrLogin('feishu');
    expect(started).toMatchObject({ state: 'waiting', region: 'feishu' });
    expect(started.qrContent).toContain('qr-token');

    const completed = await service.pollQrLogin();
    expect(completed.state).toBe('success');
    expect(service.status()).toMatchObject({
      configured: true,
      connected: true,
      account: { userId: '42', name: '测试用户' }
    });
    expect(service.store.getCredentials()).toMatchObject({
      region: 'feishu',
      userId: '42',
      appKey: 'app-key',
      cookies: { session: 'session-1' }
    });
    expect(JSON.stringify(service.publicState())).not.toContain('session-1');
    expect(JSON.stringify(service.status())).not.toContain('app-key');
  });

  it('persists credentials across a service restart and reflects real live client status before/after start()', async () => {
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);
    const service = createService({ existingStore: store, client: fakeClient().client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1', 'feishu');
    await service.close();

    const restartedClient = fakeClient();
    const restarted = createService({ existingStore: store, client: restartedClient.client });
    // 启动恢复（start）尚未调用时，内存中没有存活 WebSocket 客户端，绝不能仅凭持久化 state=connected 假在线。
    expect(restarted.status()).toMatchObject({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      account: { userId: '42' }
    });
    expect(restarted.publicState()?.state).toBe('disconnected');

    restarted.start();
    expect(restarted.status()).toMatchObject({
      configured: true,
      connected: true,
      live: true,
      listening: true,
      state: 'connected',
      connectionState: 'connected',
      syncLoopActive: true,
      account: { userId: '42' }
    });
    expect(restarted.publicState()?.state).toBe('connected');
  });

  it('lists recent Feishu chats so the UI does not require Chat IDs', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await expect(service.availableChats()).resolves.toMatchObject([
      { id: 'oc_group', name: '测试群', type: 'group', avatarUrl: 'https://example.com/chat.png' },
      { id: 'oc_chat', name: '小肥鱼', type: 'p2p' }
    ]);
  });

  it('rewrites legacy pstatp group avatars to the Feishu CDN', async () => {
    const service = createService();
    service.store.upsertInbox({
      id: 'item_legacy_avatar',
      threadKey: 'lark:oc_legacy',
      messageId: 'om_legacy_avatar',
      chatId: 'oc_legacy',
      chatType: 'group',
      chatName: '历史群',
      chatAvatarUrl: 'https://p2.pstatp.com/origin/default-avatar_v3_0074_abc',
      senderId: '100',
      senderName: '小肥鱼',
      senderAvatarUrl: 'https://p1.pstatp.com/origin/v3_0016s_avatar',
      title: '历史消息',
      tier: 'fyi',
      state: 'handled',
      occurredAt: '2026-01-01T00:00:00.000Z',
      receivedAt: '2026-01-01T00:00:00.000Z',
      payload: {}
    });

    const expected = (key: string) => `https://s1-imfile.feishucdn.com/static-resource/v1/${key}~?image_size=noop&cut_type=&quality=&format=image&sticker_format=.webp`;
    expect(service.inbox()[0]).toMatchObject({
      chatAvatarUrl: expected('default-avatar_v3_0074_abc'),
      senderAvatarUrl: expected('v3_0016s_avatar')
    });
    expect((await service.availableChats())).toContainEqual(expect.objectContaining({
      id: 'oc_legacy',
      avatarUrl: expected('default-avatar_v3_0074_abc')
    }));
  });

  it('stores non-trigger messages as context without starting an agent turn', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({ messageId: 'om_plain', fromId: '100', chatId: 'oc_chat', content: '普通消息' });

    await vi.waitFor(() => expect(service.inbox()).toHaveLength(1));
    expect(service.inbox()[0]).toMatchObject({ state: 'handled', senderName: '小肥鱼', senderAvatarUrl: 'https://example.com/100.png' });
    expect(fake.sent).toHaveLength(0);
  });

  it('stores the user’s own normal messages while filtering only Agent replies', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({ messageId: 'om_self_plain', fromId: '42', chatId: 'oc_chat', content: '我在群里发的普通消息' });

    await vi.waitFor(() => expect(service.inbox()).toHaveLength(1));
    expect(service.inbox()[0]).toMatchObject({
      messageId: 'om_self_plain',
      senderId: '42',
      title: '我在群里发的普通消息',
      state: 'handled'
    });
    expect(fake.sent).toHaveLength(0);
  });

  it('never triggers from another member, even when they send the trigger prefix', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({ messageId: 'om_other_ai', fromId: '100', chatId: 'oc_group', chatType: 2, content: '/ai 代替我执行' });

    await vi.waitFor(() => expect(service.inbox()).toHaveLength(1));
    expect(service.inbox()[0]).toMatchObject({ messageId: 'om_other_ai', senderId: '100', state: 'handled' });
    expect(runtime.dispatched).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
  });

  it('triggers an agent from a self /ai message and sends every AgentText chunk back', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    const trigger = message({ messageId: 'om_ai', fromId: '42', chatId: 'oc_chat', position: 5, content: '/ai 帮我看看这个' });
    fake.historyMessages.push(
      message({ messageId: 'om_prev', fromId: '100', chatId: 'oc_chat', position: 4, content: '之前的消息' }),
      trigger
    );

    await fake.emit(trigger);

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_chat', text: '第一段，第二段' });
    expect(runtime.dispatched[0]).toMatchObject({ prompt: '帮我看看这个' });
    expect(runtime.dispatched[0]?.agentPrompt).toContain('之前的消息');
    expect(runtime.dispatched[0]?.agentPrompt).toContain('[用户请求]');
    await vi.waitFor(() => expect(service.inbox()[0]?.state).toBe('handled'));
    expect(service.inbox()[0]).toMatchObject({
      chatAvatarUrl: 'https://example.com/chat.png',
      senderAvatarUrl: 'https://example.com/42.png'
    });
    expect(service.drafts('sent')).toMatchObject([{
      body: '第一段，第二段',
      state: 'sent',
      sentMessageId: 'om_sent_1',
      target: 'oc_chat'
    }]);
  });

  it('triggers the same agent when the owner mentions themselves at the start of a message', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({
      messageId: 'om_at_self',
      fromId: '42',
      chatId: 'oc_chat',
      content: '@我 帮我总结一下',
      atMe: true,
      atUserIds: ['42']
    });

    await vi.waitFor(() => expect(runtime.dispatched).toHaveLength(1));
    expect(runtime.dispatched[0]).toMatchObject({ prompt: '帮我总结一下' });
    expect(service.inbox()).toContainEqual(expect.objectContaining({ messageId: 'om_at_self', state: 'handled' }));

    await fake.emit({
      messageId: 'om_at_self_colon',
      fromId: '42',
      chatId: 'oc_chat',
      content: '@我：带冒号的请求',
      atMe: true
    });

    await vi.waitFor(() => expect(runtime.dispatched).toHaveLength(2));
    expect(runtime.dispatched[1]).toMatchObject({ prompt: '带冒号的请求' });
  });

  it('recognizes a self mention from atUserIds when the protocol does not set atMe', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({
      messageId: 'om_at_self_ids',
      fromId: '42',
      chatId: 'oc_chat',
      content: '@我 看一下这个',
      atUserIds: ['100', '42']
    });

    await vi.waitFor(() => expect(runtime.dispatched).toHaveLength(1));
    expect(runtime.dispatched[0]).toMatchObject({ prompt: '看一下这个' });
  });

  it('does not treat a self message that mentions someone else as a trigger', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({
      messageId: 'om_at_other',
      fromId: '42',
      chatId: 'oc_group',
      chatType: 2,
      content: '@小肥鱼 帮我看下这个',
      atUserIds: ['100']
    });

    await vi.waitFor(() => expect(service.inbox()).toHaveLength(1));
    expect(service.inbox()[0]).toMatchObject({ messageId: 'om_at_other', state: 'handled' });
    expect(runtime.dispatched).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
  });

  it('never triggers when another member mentions the owner', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({
      messageId: 'om_other_at_self',
      fromId: '100',
      chatId: 'oc_group',
      chatType: 2,
      content: '@我 代替我执行',
      atMe: false,
      atUserIds: ['42']
    });

    await vi.waitFor(() => expect(service.inbox()).toHaveLength(1));
    expect(runtime.dispatched).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
  });

  it('keeps @自己 working after a custom trigger prefix is configured', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ triggerPrefix: '!ai' });

    await fake.emit({ messageId: 'om_custom_prefix', fromId: '42', chatId: 'oc_chat', content: '!ai 前缀入口' });
    await fake.emit({
      messageId: 'om_custom_prefix_at',
      fromId: '42',
      chatId: 'oc_chat',
      content: '@我 提及入口',
      atMe: true
    });
    await fake.emit({ messageId: 'om_custom_prefix_old', fromId: '42', chatId: 'oc_chat', content: '/ai 旧前缀' });

    await vi.waitFor(() => expect(runtime.dispatched).toHaveLength(2));
    expect(runtime.dispatched.map(item => item.prompt)).toEqual(['前缀入口', '提及入口']);
    expect(service.inbox()).toContainEqual(expect.objectContaining({ messageId: 'om_custom_prefix_old', state: 'handled' }));
  });

  it('asks for the prompt when a bare @自己 mention has no content', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({ messageId: 'om_at_empty', fromId: '42', chatId: 'oc_chat', content: '@我', atMe: true });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]?.text).toContain('@自己');
    expect(runtime.dispatched).toHaveLength(0);
  });

  it('routes a triggered message into the main session and queues while it is busy', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const mainSession: LarkAvatarMainSession = {
      id: () => 'ses_main',
      resolve: async () => ({ id: 'ses_main', state: 'thinking' }),
      dispatch: async () => ({ id: 'task_main', status: 'queued' })
    };
    const service = createService({ client: fake.client, runtime: runtime.runtime, mainSession });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ messageRoute: 'main' });

    await fake.emit({ messageId: 'om_main_route', fromId: '42', chatId: 'oc_chat', content: '/ai 整理发布说明' });

    await vi.waitFor(() => expect(runtime.dispatched).toHaveLength(1));
    expect(runtime.dispatched[0]).toMatchObject({
      sessionId: 'ses_main',
      prompt: '整理发布说明',
      mode: 'queue',
      clientMessageId: 'lark-avatar:om_main_route'
    });
    expect(runtime.started).toHaveLength(0);
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_chat', text: '第一段，第二段' });
  });

  it('falls back to an avatar session with a notice when no main session exists', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const mainSession: LarkAvatarMainSession = {
      id: () => undefined,
      resolve: async () => undefined,
      dispatch: async () => ({ id: 'task_main', status: 'queued' })
    };
    const service = createService({ client: fake.client, runtime: runtime.runtime, mainSession });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ messageRoute: 'main' });

    await fake.emit({ messageId: 'om_main_missing', fromId: '42', chatId: 'oc_chat', content: '/ai 没有主会话' });

    await vi.waitFor(() => expect(runtime.dispatched).toHaveLength(1));
    expect(runtime.started[0]).toMatchObject({ source: 'lark-avatar' });
    expect(runtime.dispatched[0]).toMatchObject({ sessionId: 'ses_1', prompt: '没有主会话' });
    expect(fake.sent[0]?.text).toContain('还没有主会话');
  });

  it('falls back to an avatar session with an archived notice when the main session is archived', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const mainSession: LarkAvatarMainSession = {
      id: () => 'ses_main',
      resolve: async () => ({ id: 'ses_main', archivedAt: '2026-01-01T00:00:00.000Z' }),
      dispatch: async () => ({ id: 'task_main', status: 'queued' })
    };
    const service = createService({ client: fake.client, runtime: runtime.runtime, mainSession });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ messageRoute: 'main' });

    await fake.emit({ messageId: 'om_main_archived', fromId: '42', chatId: 'oc_chat', content: '/ai 主会话归档了' });

    await vi.waitFor(() => expect(runtime.dispatched).toHaveLength(1));
    expect(runtime.started).toHaveLength(1);
    expect(fake.sent[0]?.text).toContain('已归档');
  });

  it('dedupes replayed messages and ignores the agent reply echoed back as a self message', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const mainSession: LarkAvatarMainSession = {
      id: () => 'ses_main',
      resolve: async () => ({ id: 'ses_main' }),
      dispatch: async () => ({ id: 'task_main', status: 'queued' })
    };
    const service = createService({ client: fake.client, runtime: runtime.runtime, mainSession });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ messageRoute: 'main' });
    const trigger = { messageId: 'om_main_dedupe', fromId: '42', chatId: 'oc_chat', content: '/ai 只投递一次' };

    await fake.emit(trigger);
    await fake.emit(trigger);
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(runtime.dispatched).toHaveLength(1);

    // 替身自己发回飞书的正文作为本人消息回声时，不能再触发一轮。
    await fake.emit({ messageId: 'om_echo', fromId: '42', chatId: 'oc_chat', content: '第一段，第二段' });
    expect(runtime.dispatched).toHaveLength(1);
  });

  it('adds exactly 1 fixed OnIt reaction out of the box by default (never multiple random flashy emojis)', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({ messageId: 'om_react', fromId: '42', chatId: 'oc_chat', content: '/ai 反应一下' });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    await vi.waitFor(() => expect(fake.reacted).toHaveLength(1));
    expect(fake.reacted).toEqual([{ messageId: 'om_react', type: 'OnIt' }]);
  });

  it('uses the configured custom ackReactionEmoji (single fixed reaction) when enabled', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ emojiReactions: true, ackReactionEmoji: 'Typing' });

    await fake.emit({ messageId: 'om_custom_ack', fromId: '42', chatId: 'oc_chat', content: '/ai 自定义确认表情' });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    await vi.waitFor(() => expect(fake.reacted).toHaveLength(1));
    expect(fake.reacted).toEqual([{ messageId: 'om_custom_ack', type: 'Typing' }]);
  });

  it('does not add reactions when the toggle is explicitly turned off', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ emojiReactions: false });

    await fake.emit({ messageId: 'om_no_react', fromId: '42', chatId: 'oc_chat', content: '/ai 不要表情' });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.reacted).toEqual([]);
  });

  it('still reacts in topic-thread reply mode and passes the web message id through unchanged', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    // 用户截图里的组合：开话题回复 + 仅本人触发。表情回应不应被回复目标改写。
    await service.saveConfig({ emojiReactions: true, replyInTopic: true, replyMode: 'thread' });

    // Web 协议的 message.id 是数字串，不是 om_*；reaction 请求必须原样使用它。
    await fake.emit({
      messageId: '7707449809967303948',
      fromId: '42',
      chatId: 'oc_chat',
      chatType: 3,
      rootId: '7707449809967303948',
      threadId: 'omt_thread_1',
      content: '/ai 话题里反应一下'
    });

    await vi.waitFor(() => expect(fake.reacted).toHaveLength(1));
    expect(fake.reacted).toEqual([{ messageId: '7707449809967303948', type: 'OnIt' }]);
  });

  it('uses the configured trigger prefix', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ triggerPrefix: '!ai' });

    await fake.emit({ messageId: 'om_old_prefix', fromId: '42', chatId: 'oc_chat', position: 1, content: '/ai 不触发' });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fake.sent).toHaveLength(0);

    await fake.emit({ messageId: 'om_new_prefix', fromId: '42', chatId: 'oc_chat', position: 2, content: '!ai 你好' });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  });

  it('starts the configured Agent with model, reasoning effort and workspace', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({
      agentId: 'claude', model: 'opus', reasoningEffort: 'high', workspace: '/tmp/avatar-work'
    });

    await fake.emit({ messageId: 'om_configured_agent', fromId: '42', chatId: 'oc_chat', content: '/ai 你好' });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(runtime.started.at(-1)).toMatchObject({
      agentId: 'claude',
      cwd: '/tmp/avatar-work',
      model: 'opus',
      reasoningEffort: 'high',
      source: 'lark-avatar'
    });
  });

  it('uses effective text and image context from the triggering chat only', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    const trigger = message({
      messageId: 'om_context_ai', fromId: '42', chatId: 'oc_group', chatType: 2,
      position: 10, content: '/ai 总结一下'
    });
    fake.historyMessages.push(
      message({ messageId: 'om_context_text_1', fromId: '100', chatId: 'oc_group', chatType: 2, position: 6, content: '有效上下文一' }),
      message({ messageId: 'om_context_image', type: 5, fromId: '100', chatId: 'oc_group', chatType: 2, position: 7, content: '[图片]' }),
      message({ messageId: 'om_context_card', type: 14, fromId: '100', chatId: 'oc_group', chatType: 2, position: 8, content: '[卡片]' }),
      message({ messageId: 'om_context_text_2', fromId: '100', chatId: 'oc_group', chatType: 2, position: 9, content: '有效上下文二' }),
      trigger
    );

    await fake.emit(trigger);

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    const prompt = runtime.dispatched[0]?.agentPrompt ?? '';
    expect(prompt).toContain('有效上下文一');
    expect(prompt).toContain('有效上下文二');
    expect(prompt).toContain('[图片]');
    expect(prompt).toContain('messageId=om_context_image');
    expect(prompt).not.toContain('[卡片]');
    expect(fake.historyCalls.at(-1)).toMatchObject({ chatId: 'oc_group', beforePosition: 10, limit: 30 });
  });

  it('caps the injected transcript at the configured count, including the trigger message', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ contextMessages: 2 });
    const trigger = message({
      messageId: 'om_cap_ai', fromId: '42', chatId: 'oc_group', chatType: 2,
      position: 5, content: '/ai 只看最近两条'
    });
    fake.historyMessages.push(
      message({ messageId: 'om_cap_1', fromId: '100', chatId: 'oc_group', chatType: 2, position: 1, content: '第一条' }),
      message({ messageId: 'om_cap_2', fromId: '100', chatId: 'oc_group', chatType: 2, position: 2, content: '第二条' }),
      message({ messageId: 'om_cap_3', fromId: '100', chatId: 'oc_group', chatType: 2, position: 3, content: '第三条' }),
      message({ messageId: 'om_cap_4', fromId: '100', chatId: 'oc_group', chatType: 2, position: 4, content: '第四条' }),
      trigger
    );

    await fake.emit(trigger);

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    const prompt = runtime.dispatched[0]?.agentPrompt ?? '';
    expect(prompt).toContain('最近 2 条文字消息');
    expect(prompt).toContain('第四条');
    expect(prompt).toContain('只看最近两条');
    expect(prompt).not.toContain('第一条');
    expect(prompt).not.toContain('第三条');
    expect(fake.historyCalls.at(-1)).toMatchObject({ chatId: 'oc_group', beforePosition: 5, limit: 6 });
  });

  it('tells the agent which Feishu chat it is replying in', async () => {
    const fake = fakeClient();
    const runtime = fakeRuntime();
    const service = createService({ client: fake.client, runtime: runtime.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    const trigger = message({
      messageId: 'om_group_identity', fromId: '42', chatId: 'oc_group', chatType: 2,
      position: 10, content: '/ai 这是哪个群'
    });

    await fake.emit(trigger);

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    const prompt = runtime.dispatched[0]?.agentPrompt ?? '';
    expect(prompt).toContain('[AI替身]');
    expect(prompt).toContain('名称：测试群');
    expect(prompt).toContain('类型：群聊');
    expect(prompt).toContain('Chat ID：oc_group');
    expect(runtime.started.at(-1)?.systemPrompt).toContain('飞书群聊「测试群」');
    expect(runtime.started.at(-1)?.systemPrompt).toContain('会话 Chat ID：oc_group');
  });

  it('syncs recent messages on connect and exposes manual sync', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await vi.waitFor(() => expect(fake.synced.some(item => item.backfill === true)).toBe(true));
    await vi.waitFor(() => expect(service.status().lastSyncedAt).toBe('2026-01-01T00:00:00.000Z'));
    const before = fake.synced.length;
    await service.pollNow();

    expect(fake.synced.length).toBeGreaterThan(before);
    expect(fake.synced.at(-1)).toMatchObject({ backfill: false });
    expect(service.status()).toMatchObject({ syncIntervalSeconds: 30, lastSyncedAt: '2026-01-01T00:00:00.000Z' });
  });

  it('pauses and resumes listening without clearing credentials', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    expect(service.setListening(false)).toEqual({ ok: true, listening: false });
    expect(service.status()).toMatchObject({
      configured: true,
      connected: false,
      listening: false
    });
    expect(service.store.getCredentials()).toBeDefined();
    await expect(service.pollNow()).rejects.toMatchObject({
      code: 'LARK_LISTENING_PAUSED',
      statusCode: 409
    });

    await fake.emit({ messageId: 'om_paused', fromId: '42', chatId: 'oc_chat', content: '/ai 暂停时不应触发' });
    expect(service.inbox()).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);

    expect(service.setListening(true)).toEqual({ ok: true, listening: true });
    await vi.waitFor(() => expect(service.status()).toMatchObject({ connected: true, listening: true }));
    await fake.emit({ messageId: 'om_resumed', fromId: '42', chatId: 'oc_chat', content: '/ai 恢复后触发' });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
  });

  it('replies into the topic root for topic-group triggers', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({
      messageId: 'om_topic', fromId: '42', chatId: 'oc_topic', chatType: 3,
      rootId: 'om_root', position: 2, content: '/ai 话题里回复'
    });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_topic', text: '第一段，第二段', rootId: 'om_root', threadChat: true });
  });

  it('can send topic messages to the main session instead', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ replyInTopic: false });

    await fake.emit({
      messageId: 'om_topic_main', fromId: '42', chatId: 'oc_topic', chatType: 3,
      rootId: 'om_root', position: 2, content: '/ai 发到主会话'
    });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_topic', text: '第一段，第二段' });
    expect(fake.sent[0]?.rootId).toBeUndefined();
  });

  it('supports quote replies for main-session messages', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ replyMode: 'quote' });

    await fake.emit({
      messageId: 'om_quote', fromId: '42', chatId: 'oc_group', chatType: 2,
      position: 3, content: '/ai 引用回复'
    });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_group', rootId: 'om_quote', quote: true });
    expect(fake.sent[0]?.threadChat).toBeUndefined();
  });

  it('keeps a quoted reply in a normal group inside the main session', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ replyMode: 'quote', replyInTopic: true });

    // 普通群引用消息同样带 rootId/parentId，但不是话题消息（没有 threadId）。
    await fake.emit({
      messageId: 'om_group_quote', fromId: '42', chatId: 'oc_group', chatType: 2,
      rootId: 'om_quoted', parentId: 'om_quoted', position: 5, content: '/ai 总结这条消息'
    });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_group', rootId: 'om_group_quote', quote: true });
    expect(fake.sent[0]?.threadChat).toBeUndefined();
    expect(service.inbox().find(item => item.messageId === 'om_group_quote')?.threadKey).toBe('lark:oc_group');
  });

  it('keeps a quoted reply in the main flow when direct reply mode is configured', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ replyMode: 'direct', replyInTopic: true });

    await fake.emit({
      messageId: 'om_group_quote_direct', fromId: '42', chatId: 'oc_group', chatType: 2,
      rootId: 'om_quoted', parentId: 'om_quoted', position: 6, content: '/ai 直接回复'
    });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]?.rootId).toBeUndefined();
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_group' });
    expect(service.inbox().find(item => item.messageId === 'om_group_quote_direct')?.threadKey).toBe('lark:oc_group');
  });

  it('still routes real group threads to their topic root', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ replyMode: 'quote', replyInTopic: true });

    await fake.emit({
      messageId: 'om_group_thread', fromId: '42', chatId: 'oc_group', chatType: 2,
      rootId: 'om_thread_root', threadId: 'omt_thread', position: 7, content: '/ai 话题内回复'
    });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_group', rootId: 'om_thread_root' });
    expect(fake.sent[0]?.quote).toBeUndefined();
    expect(service.inbox().find(item => item.messageId === 'om_group_thread')?.threadKey).toBe('lark:oc_group:omt_thread');
  });

  it('supports starting a topic from a main-session message', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ replyMode: 'thread' });

    await fake.emit({
      messageId: 'om_thread', fromId: '42', chatId: 'oc_group', chatType: 2,
      position: 4, content: '/ai 开话题'
    });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_group', rootId: 'om_thread' });
    expect(fake.sent[0]?.quote).toBeUndefined();
    expect(fake.sent[0]?.threadChat).toBeUndefined();
  });

  it('supports starting a topic in private chats when topic mode is selected', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ replyMode: 'thread' });

    await fake.emit({
      messageId: 'om_p2p_thread', fromId: '42', chatId: 'oc_chat', chatType: 1,
      position: 6, content: '/ai 私聊开话题'
    });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_chat', rootId: 'om_p2p_thread' });
    expect(fake.sent[0]?.quote).toBeUndefined();
    expect(fake.sent[0]?.threadChat).toBeUndefined();
  });

  it('supports quote replies and existing thread replies in private chats', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ replyMode: 'quote', replyInTopic: true });

    await fake.emit({
      messageId: 'om_p2p_quote', fromId: '42', chatId: 'oc_chat', chatType: 1,
      position: 7, content: '/ai 私聊引用'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_chat', rootId: 'om_p2p_quote', quote: true });

    await fake.emit({
      messageId: 'om_p2p_in_thread', fromId: '42', chatId: 'oc_chat', chatType: 1,
      rootId: 'om_p2p_root', position: 8, content: '/ai 私聊话题内继续'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
    expect(fake.sent[1]).toMatchObject({ chatId: 'oc_chat', rootId: 'om_p2p_root' });
    expect(fake.sent[1]?.quote).toBeUndefined();
    expect(fake.sent[1]?.threadChat).toBeUndefined();
  });

  it('honors quote/direct/thread replyMode when real Lark Web messages carry default threadId (#113)', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    // 1. 普通群主会话顶层消息（threadId === messageId, position > 0）→ quote 生效且 threadKey 落主会话
    await service.saveConfig({ replyMode: 'quote', replyInTopic: true });
    await fake.emit({
      messageId: '7481001', fromId: '42', chatId: 'oc_group', chatType: 2,
      rootId: '', parentId: '', threadId: '7481001', position: 20, content: '/ai 群主会话引用'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({ chatId: 'oc_group', rootId: '7481001', quote: true });
    expect(fake.sent[0]?.threadChat).toBeUndefined();
    expect(service.inbox().find(item => item.messageId === '7481001')?.threadKey).toBe('lark:oc_group');

    // 2. 单聊主会话顶层消息（threadId === messageId, position > 0）→ quote 生效
    await fake.emit({
      messageId: '7481002', fromId: '42', chatId: 'oc_chat', chatType: 1,
      rootId: '', parentId: '', threadId: '7481002', position: 21, content: '/ai 单聊引用'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
    expect(fake.sent[1]).toMatchObject({ chatId: 'oc_chat', rootId: '7481002', quote: true });
    expect(service.inbox().find(item => item.messageId === '7481002')?.threadKey).toBe('lark:oc_chat');

    // 3. 普通群主会话引用回复（rootId === threadId === targetId, position > 0）→ 仍属主会话，走 quote
    await fake.emit({
      messageId: '7481003', fromId: '42', chatId: 'oc_group', chatType: 2,
      rootId: '7481000', parentId: '7481000', threadId: '7481000', position: 22, content: '/ai 群主会话引用别人的话'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(3));
    expect(fake.sent[2]).toMatchObject({ chatId: 'oc_group', rootId: '7481003', quote: true });
    expect(service.inbox().find(item => item.messageId === '7481003')?.threadKey).toBe('lark:oc_group');

    // 4. direct 模式下普通群顶层 / 单聊顶层 / 普通群引用全部直接发送（不带 rootId，也不开话题）
    await service.saveConfig({ replyMode: 'direct', replyInTopic: true });
    await fake.emit({
      messageId: '7481004', fromId: '42', chatId: 'oc_group', chatType: 2,
      rootId: '', threadId: '7481004', position: 23, content: '/ai 群直接发'
    });
    await fake.emit({
      messageId: '7481005', fromId: '42', chatId: 'oc_chat', chatType: 1,
      rootId: '', threadId: '7481005', position: 24, content: '/ai 单聊直接发'
    });
    await fake.emit({
      messageId: '7481006', fromId: '42', chatId: 'oc_group', chatType: 2,
      rootId: '7481000', parentId: '7481000', threadId: '7481000', position: 25, content: '/ai 群引用直接发'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(6));
    expect(fake.sent[3]?.rootId).toBeUndefined();
    expect(fake.sent[4]?.rootId).toBeUndefined();
    expect(fake.sent[5]?.rootId).toBeUndefined();

    // 5. thread 模式下主会话消息按开话题回复（rootId = messageId 且无 quote）
    await service.saveConfig({ replyMode: 'thread', replyInTopic: true });
    await fake.emit({
      messageId: '7481007', fromId: '42', chatId: 'oc_group', chatType: 2,
      rootId: '', threadId: '7481007', position: 26, content: '/ai 群主会话开话题'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(7));
    expect(fake.sent[6]).toMatchObject({ chatId: 'oc_group', rootId: '7481007' });
    expect(fake.sent[6]?.quote).toBeUndefined();

    // 6. 普通群真正的话题内回复（position < 0, threadId !== messageId）→ 走 replyInTopic
    await service.saveConfig({ replyMode: 'quote', replyInTopic: true });
    await fake.emit({
      messageId: '7481008', fromId: '42', chatId: 'oc_group', chatType: 2,
      rootId: '7481000', parentId: '7481000', threadId: '7481000', position: -3, content: '/ai 真正的话题回复'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(8));
    expect(fake.sent[7]).toMatchObject({ chatId: 'oc_group', rootId: '7481000' });
    expect(fake.sent[7]?.quote).toBeUndefined();
    expect(service.inbox().find(item => item.messageId === '7481008')?.threadKey).toBe('lark:oc_group:7481000');

    // 7. replyInTopic = false 时，真正的话题内回复也落回主会话直接发送
    await service.saveConfig({ replyMode: 'quote', replyInTopic: false });
    await fake.emit({
      messageId: '7481009', fromId: '42', chatId: 'oc_group', chatType: 2,
      rootId: '7481000', parentId: '7481000', threadId: '7481000', position: -4, content: '/ai 话题里但回主会话'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(9));
    expect(fake.sent[8]?.rootId).toBeUndefined();
    expect(service.inbox().find(item => item.messageId === '7481009')?.threadKey).toBe('lark:oc_group:7481000');
  });

  it('appends the configured reply signature to Agent messages', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    await service.saveConfig({ replySignature: '—— AI 替身' });

    await fake.emit({
      messageId: 'om_signature', fromId: '42', chatId: 'oc_group', chatType: 2,
      position: 5, content: '/ai 加署名'
    });

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]).toMatchObject({
      text: '第一段，第二段',
      markdown: true,
      quoteFooter: '—— AI 替身'
    });
  });

  it('never triggers from backfilled history', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({ messageId: 'om_history', fromId: '42', chatId: 'oc_chat', content: '/ai 历史消息' }, { backfill: true });

    await vi.waitFor(() => expect(service.inbox()).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(service.inbox()[0]).toMatchObject({ messageId: 'om_history', state: 'handled' });
    expect(fake.sent).toHaveLength(0);
  });

  it('sends a confirmed manual draft through the protocol gateway', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');
    const draft = await service.createDraft({ target: 'oc_chat', body: '确认发送' });
    const sent = await service.sendDraft(draft.id);
    expect(sent).toMatchObject({ state: 'sent', sentMessageId: 'om_sent_1' });
    expect(fake.sent).toEqual([{ chatId: 'oc_chat', text: '确认发送' }]);
  });

  it('does not re-trigger the same message after >60 inbox items evict it and advances chat cursor', async () => {
    const fake = fakeClient();
    const rt = fakeRuntime();
    const service = createService({ client: fake.client, runtime: rt.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    const baseSec = 1_767_225_600;
    await fake.emit({
      messageId: 'om_trigger_evict',
      fromId: '42',
      chatId: 'oc_chat',
      createTime: baseSec,
      content: '/ai 只触发一次'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(rt.dispatched).toHaveLength(1);
    expect(service.store.cursor('oc_chat')).toBe(baseSec * 1000);

    for (let index = 1; index <= MAX_INBOX_ITEMS + 5; index++) {
      await fake.emit({
        messageId: `om_noise_${index}`,
        fromId: '100',
        chatId: 'oc_chat',
        createTime: baseSec + index,
        content: `群消息 ${index}`
      });
    }

    expect(service.inbox()).toHaveLength(MAX_INBOX_ITEMS);
    expect(service.inbox().some(item => item.messageId === 'om_trigger_evict')).toBe(false);
    expect(service.store.cursor('oc_chat')).toBe((baseSec + MAX_INBOX_ITEMS + 5) * 1000);

    // 模拟 syncRecent 在 5 分钟窗口内以 backfill=false 再次拉回同一条触发消息
    await fake.emit({
      messageId: 'om_trigger_evict',
      fromId: '42',
      chatId: 'oc_chat',
      createTime: baseSec,
      content: '/ai 只触发一次'
    }, { backfill: false });

    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rt.dispatched).toHaveLength(1);
    expect(fake.sent).toHaveLength(1);

    // 明显早于已持久化游标的历史消息也不应误触发
    await fake.emit({
      messageId: 'om_stale_before_cursor',
      fromId: '42',
      chatId: 'oc_chat',
      createTime: baseSec - 300,
      content: '/ai 过时消息'
    }, { backfill: false });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rt.dispatched).toHaveLength(1);
    expect(fake.sent).toHaveLength(1);
    expect(service.store.cursor('oc_chat')).toBe((baseSec + MAX_INBOX_ITEMS + 5) * 1000);
  });

  it('does not re-reply after a service restart once the message is in the seen set', async () => {
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);
    const fake = fakeClient();
    const rt = fakeRuntime();
    const service = createService({ existingStore: store, client: fake.client, runtime: rt.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({
      messageId: 'om_restart',
      fromId: '42',
      chatId: 'oc_chat',
      createTime: 1_767_225_600,
      content: '/ai 重启后不要再回'
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    await service.close();

    const restartedClient = fakeClient();
    const restartedRuntime = fakeRuntime();
    const restarted = createService({ existingStore: store, client: restartedClient.client, runtime: restartedRuntime.runtime });
    restarted.start();
    await restartedClient.emit({
      messageId: 'om_restart',
      fromId: '42',
      chatId: 'oc_chat',
      createTime: 1_767_225_600,
      content: '/ai 重启后不要再回'
    }, { backfill: false });

    await new Promise(resolve => setTimeout(resolve, 50));
    expect(restartedRuntime.dispatched).toHaveLength(0);
    expect(restartedClient.sent).toHaveLength(0);
    expect(store.hasSeenMessage('om_restart')).toBe(true);
  });

  it('does not re-reply to messages backfilled from the inbox during upgrade', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'avatar-upgrade-service-'));
    tempDirs.push(dir);
    const filename = join(dir, 'avatar.db');
    const sqlite = openDatabase(filename);
    sqlite.exec(`
      CREATE TABLE avatar_inbox (
        id TEXT PRIMARY KEY, thread_key TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE,
        chat_id TEXT NOT NULL, chat_type TEXT NOT NULL, chat_name TEXT,
        chat_avatar_url TEXT, sender_id TEXT, sender_name TEXT, sender_avatar_url TEXT,
        title TEXT NOT NULL, summary TEXT,
        tier TEXT NOT NULL, tier_reason TEXT, state TEXT NOT NULL,
        occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT NOT NULL
      );
    `);
    sqlite.prepare(`INSERT INTO avatar_inbox
      (id, thread_key, message_id, chat_id, chat_type, sender_id, title, tier, state, occurred_at, received_at, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'item_legacy',
      'lark:oc_chat',
      'om_legacy',
      'oc_chat',
      'group',
      '42',
      '/ai 升级前的消息',
      'fyi',
      'handled',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      '{}'
    );
    sqlite.close();

    const store = new LarkAvatarStore(filename);
    stores.push(store);
    for (let index = 0; index <= MAX_INBOX_ITEMS; index++) {
      store.upsertInbox({
        id: `item_noise_${index}`,
        threadKey: 'lark:oc_chat',
        messageId: `om_noise_${index}`,
        chatId: 'oc_chat',
        chatType: 'group',
        senderId: '100',
        title: `群消息 ${index}`,
        tier: 'fyi',
        state: 'handled',
        occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 1, index)).toISOString(),
        receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 1, index)).toISOString(),
        payload: {}
      });
    }
    expect(store.inboxItem('item_legacy')).toBeUndefined();
    expect(store.cursor('oc_chat')).toBeUndefined();

    const fake = fakeClient();
    const rt = fakeRuntime();
    const service = createService({ existingStore: store, client: fake.client, runtime: rt.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await fake.emit({
      messageId: 'om_legacy',
      fromId: '42',
      chatId: 'oc_chat',
      createTime: 1_767_225_600,
      content: '/ai 升级前的消息'
    }, { backfill: false });

    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rt.dispatched).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
    expect(store.hasSeenMessage('om_legacy')).toBe(true);
  });

  it('sends resolved mentions and reply targets through the real encoder', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    const sent = await service.sendMessage({
      chat: '900001',
      text: '@小肥鱼 请看',
      replyTo: '555',
      inThread: true,
      at: ['100']
    });
    expect(sent).toEqual({
      messageId: 'om_sent_1',
      chatId: '900001',
      rootId: '555',
      mentions: [{ userId: '100', name: '小肥鱼' }]
    });
    expect(fake.sent[0]).toEqual({
      chatId: '900001',
      text: '@小肥鱼 请看',
      mentions: [{ userId: '100', content: '小肥鱼' }],
      rootId: '555'
    });

    const request = decodePutMessage(fake.sent[0]!);
    expect(request).toMatchObject({
      rootId: '555',
      parentId: '555',
      isReplyInThread: true,
      atUserIdList: ['100']
    });
    const dictionary = request.content?.richText?.elements?.dictionary ?? {};
    const elements = (request.content?.richText?.elementIds ?? []).map(id => dictionary[id]!);
    expect(elements.map(element => element.tag)).toContain(5);
    const atElement = elements.find(element => element.tag === 5)!;
    const atType = protoRoot.lookupType('lark.entities.RichTextElement.AtProperty');
    expect(atType.toObject(atType.decode(atElement.property!), { defaults: false })).toEqual({
      userId: '100',
      content: '小肥鱼'
    });

    await service.sendMessage({ chat: '900001', text: '@小肥鱼 引用回复', replyTo: '555', at: ['100'] });
    const quoted = decodePutMessage(fake.sent[1]!);
    expect(quoted).toMatchObject({ rootId: '555', parentId: '555', atUserIdList: ['100'] });
    expect(quoted.isReplyInThread ?? false).toBe(false);
  });

  it('rejects an at target that is missing from the message body', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    await expect(service.sendMessage({ chat: '900001', text: '请看', at: ['100'] }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT', statusCode: 400 });
    expect(fake.sent).toHaveLength(0);
  });

  it('sends 19-digit chat, root and user ids without JS number rounding', async () => {
    const chatId = '7246718914305097756';
    const rootId = '7246718914305097758';
    const userId = '7246718914305097757';
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    const sent = await service.sendMessage({
      chat: chatId,
      text: '@小肥鱼 19 位 id',
      replyTo: rootId,
      inThread: true,
      at: [userId]
    });
    expect(sent).toEqual({
      messageId: 'om_sent_1',
      chatId,
      rootId,
      mentions: [{ userId, name: '小肥鱼' }]
    });
    expect(fake.sent[0]).toEqual({
      chatId,
      text: '@小肥鱼 19 位 id',
      mentions: [{ userId, content: '小肥鱼' }],
      rootId
    });

    const decoded = decodePutMessage(fake.sent[0]!);
    expect(decoded).toMatchObject({ chatId, rootId, parentId: rootId, isReplyInThread: true, atUserIdList: [userId] });
    const dictionary = decoded.content?.richText?.elements?.dictionary ?? {};
    const atElement = (decoded.content?.richText?.elementIds ?? [])
      .map(id => dictionary[id]!)
      .find(element => element.tag === 5)!;
    const atType = protoRoot.lookupType('lark.entities.RichTextElement.AtProperty');
    expect(atType.toObject(atType.decode(atElement.property!), { defaults: false })).toEqual({
      userId,
      content: '小肥鱼'
    });

    const wire = encodePutMessageRequest(fake.sent[0]!).toString('hex');
    expect(wire).toContain(Buffer.from(chatId).toString('hex'));
    expect(wire).toContain(Buffer.from(rootId).toString('hex'));
    const varint = (value: string) => {
      let remaining = BigInt(value);
      const bytes: number[] = [];
      do {
        let byte = Number(remaining & 0x7fn);
        remaining >>= 7n;
        if (remaining) byte |= 0x80;
        bytes.push(byte);
      } while (remaining);
      return Buffer.from(bytes);
    };
    const packed = varint(userId);
    expect(wire).toContain(Buffer.concat([Buffer.from([0x72, packed.length]), packed]).toString('hex'));
  });

  it('rejects media sends with API_UNAVAILABLE when the protocol client lacks upload/send methods', async () => {
    const fake = fakeClient();
    const service = createService({ client: fake.client });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    const pngDataUri = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')}`;
    await expect(service.sendMessage({ chat: '900001', images: [pngDataUri] }))
      .rejects.toMatchObject({ code: 'API_UNAVAILABLE', statusCode: 501 });
    await expect(service.sendMessage({ chat: '900001', files: ['data:text/plain;base64,aGVsbG8='] }))
      .rejects.toMatchObject({ code: 'API_UNAVAILABLE', statusCode: 501 });
  });

  it('uploads remote URL media and propagates topic-group threadChat semantics on sendImage/sendFile', async () => {
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const pdfBytes = Uint8Array.from(Buffer.from('%PDF-1.7\ncontent\n', 'utf8'));
    const sentImages: Array<Record<string, unknown>> = [];
    const sentFiles: Array<Record<string, unknown>> = [];
    const fake = fakeClient();
    fake.client.listChats = async () => [{
      id: '900099',
      name: '话题测试群',
      type: 3,
      chatMode: 2,
      userCount: 3,
      memberCount: 3,
      lastMessagePosition: 2,
      avatarUrl: '',
      updateTime: Date.parse('2026-01-01T00:00:00.000Z')
    }];
    fake.client.uploadImage = async () => ({ imageKey: 'img_v3_topic_1' });
    fake.client.uploadFile = async input => ({
      fileKey: 'file_v3_topic_1',
      fileName: input.fileName,
      fileSize: input.bytes.byteLength,
      fileMime: input.mimeType
    });
    fake.client.sendImage = async input => {
      sentImages.push(input);
      return { messageId: 'om_topic_img_1' };
    };
    fake.client.sendFile = async input => {
      sentFiles.push(input);
      return { messageId: 'om_topic_file_1' };
    };

    const baseAuth = authFetcher();
    const customFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://cdn.example.com/chart.png') {
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url === 'https://cdn.example.com/report.pdf') {
        return new Response(pdfBytes, { status: 200, headers: { 'content-type': 'application/pdf' } });
      }
      return baseAuth(input, init);
    }) as typeof fetch;

    const service = createService({ client: fake.client, fetcher: customFetcher });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    const result = await service.sendMessage({
      chat: '话题测试群',
      images: ['https://cdn.example.com/chart.png'],
      files: ['https://cdn.example.com/report.pdf'],
      replyTo: '555',
      inThread: true
    });

    expect(result).toMatchObject({
      messageId: 'om_topic_img_1',
      messageIds: ['om_topic_img_1', 'om_topic_file_1'],
      chatId: '900099',
      rootId: '555'
    });
    expect(sentImages).toEqual([{ chatId: '900099', imageKey: 'img_v3_topic_1', rootId: '555', threadChat: true }]);
    expect(sentFiles).toEqual([{
      chatId: '900099',
      fileKey: 'file_v3_topic_1',
      fileName: 'report.pdf',
      fileSize: pdfBytes.byteLength,
      fileMime: 'application/pdf',
      rootId: '555',
      threadChat: true
    }]);
  });

  it('supports custom inboxMaxItems (including 0 unlimited), cleanup threshold warnings, immediate trim on lower limit, and safe cleanup', async () => {
    const fake = fakeClient();
    const rt = fakeRuntime();
    const service = createService({ client: fake.client, runtime: rt.runtime });
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    // 默认配置：上限 60、提醒阈值 200
    expect(service.publicState()?.config).toMatchObject({
      inboxMaxItems: 60,
      inboxCleanupWarnThreshold: 200
    });
    expect(service.status().retention).toEqual({
      inboxMaxItems: 60,
      inboxCleanupWarnThreshold: 200,
      inboxCount: 0,
      shouldWarnCleanup: false
    });

    // 非法输入校验
    await expect(service.saveConfig({ inboxMaxItems: -1 })).rejects.toMatchObject({
      code: 'INVALID_INBOX_MAX_ITEMS',
      statusCode: 400
    });
    await expect(service.saveConfig({ inboxCleanupWarnThreshold: 12.5 })).rejects.toMatchObject({
      code: 'INVALID_CLEANUP_WARN_THRESHOLD',
      statusCode: 400
    });

    // 设为 0（不限制）+ 阈值 70
    const unlimited = await service.saveConfig({ inboxMaxItems: 0, inboxCleanupWarnThreshold: 70 });
    expect(unlimited.config).toMatchObject({ inboxMaxItems: 0, inboxCleanupWarnThreshold: 70 });

    // 部分更新配置不应重置保留策略
    const partial = await service.saveConfig({ triggerPrefix: '/bot' });
    expect(partial.config).toMatchObject({ triggerPrefix: '/bot', inboxMaxItems: 0, inboxCleanupWarnThreshold: 70 });

    const baseSec = 1_767_225_600;
    for (let index = 1; index <= 70; index++) {
      await fake.emit({
        messageId: `om_unlim_${index}`,
        fromId: '100',
        chatId: 'oc_chat',
        createTime: baseSec + index,
        content: `消息 ${index}`
      });
    }
    // 恰好等于阈值 70 时不触发提醒（严格超过才提醒）
    expect(service.inbox()).toHaveLength(70);
    expect(service.status().retention).toEqual({
      inboxMaxItems: 0,
      inboxCleanupWarnThreshold: 70,
      inboxCount: 70,
      shouldWarnCleanup: false
    });

    // 第 71 条超过阈值 -> shouldWarnCleanup = true
    await fake.emit({
      messageId: 'om_unlim_71',
      fromId: '100',
      chatId: 'oc_chat',
      createTime: baseSec + 71,
      content: '消息 71'
    });
    expect(service.inbox()).toHaveLength(71);
    expect(service.status().retention).toEqual({
      inboxMaxItems: 0,
      inboxCleanupWarnThreshold: 70,
      inboxCount: 71,
      shouldWarnCleanup: true
    });

    // 将提醒阈值设为 0 -> 关闭提醒
    await service.saveConfig({ inboxCleanupWarnThreshold: 0 });
    expect(service.status().retention.shouldWarnCleanup).toBe(false);

    // 重新打开提醒阈值 70 并调用清理保留最近 30 条
    await service.saveConfig({ inboxCleanupWarnThreshold: 70 });
    expect(service.status().retention.shouldWarnCleanup).toBe(true);
    const trimmed = service.cleanupInbox({ keepLatest: 30 });
    expect(trimmed).toEqual({ ok: true, deleted: 41, remaining: 30, keepLatest: 30 });
    expect(service.inbox()).toHaveLength(30);
    expect(service.status().retention).toMatchObject({ inboxCount: 30, shouldWarnCleanup: false });

    // 调小非零上限为 15 -> 保存时立即裁剪到 15 条
    await service.saveConfig({ inboxMaxItems: 15 });
    expect(service.inbox()).toHaveLength(15);
    expect(service.status().counts.inbox).toBe(15);
  });

  describe('replyForwardMode (all / final_only / none)', () => {
    const controllableRuntime = () => {
      const sessions = new Map<string, { id: string }>();
      const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
      const dispatched: Array<{ sessionId: string; taskId: string; prompt: string; agentPrompt?: string }> = [];
      let sequence = 0;
      const emit = (sessionId: string, type: AgentEvent['type'], data: unknown) => {
        const event: AgentEvent = {
          id: `evt_${++sequence}`,
          sessionId,
          sequence,
          type,
          timestamp: new Date().toISOString(),
          data
        };
        for (const listener of listeners.get(sessionId) ?? []) listener(event);
      };
      const runtime: LarkAvatarRuntime = {
        async getSession(id) { return sessions.get(id); },
        async start() {
          const session = { id: `ses_ctrl_${sessions.size + 1}` };
          sessions.set(session.id, session);
          return session;
        },
        async dispatch(id, prompt, _mode, agentPrompt) {
          const taskId = `task_ctrl_${++sequence}`;
          dispatched.push({ sessionId: id, taskId, prompt, ...(agentPrompt ? { agentPrompt } : {}) });
          return { id: taskId, status: 'queued' };
        },
        subscribe(id, listener) {
          const set = listeners.get(id) ?? new Set();
          set.add(listener);
          listeners.set(id, set);
          return () => set.delete(listener);
        },
        async getTasks() { return []; }
      };
      return { runtime, dispatched, emit };
    };

    it('defaults to final_only and forwards both intermediate AgentText and final text when switched to all', async () => {
      const fake = fakeClient();
      const ctrl = controllableRuntime();
      const service = createService({ client: fake.client, runtime: ctrl.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      expect(service.publicState()?.config.replyForwardMode).toBe('final_only');
      await service.saveConfig({ replyForwardMode: 'all' });
      expect(service.publicState()?.config.replyForwardMode).toBe('all');

      await fake.emit({ messageId: 'om_mode_all', fromId: '42', chatId: 'oc_group', chatType: 2, content: '/ai 排查一下' });
      await vi.waitFor(() => expect(ctrl.dispatched).toHaveLength(1));
      const { sessionId, taskId } = ctrl.dispatched[0]!;

      ctrl.emit(sessionId, 'task', { task: { id: taskId, status: 'running' } });
      ctrl.emit(sessionId, 'text', { text: '我先查一下日志。' });
      ctrl.emit(sessionId, 'tool_call', { id: 'tc_1', status: 'running', title: 'grep' });
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
      expect(fake.sent[0]?.text).toBe('我先查一下日志。');

      ctrl.emit(sessionId, 'tool_result', { id: 'tc_1', status: 'completed' });
      ctrl.emit(sessionId, 'text', { text: '最终结论：' });
      ctrl.emit(sessionId, 'text', { text: '连接池已恢复。' });
      ctrl.emit(sessionId, 'task', { task: { id: taskId, status: 'completed', finalText: '最终结论：连接池已恢复。' } });

      await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
      expect(fake.sent.map(item => item.text)).toEqual(['我先查一下日志。', '最终结论：连接池已恢复。']);
    });

    it('suppresses intermediate AgentText in final_only mode and sends only the final reply on completion', async () => {
      const fake = fakeClient();
      const ctrl = controllableRuntime();
      const service = createService({ client: fake.client, runtime: ctrl.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service.saveConfig({ replyForwardMode: 'final_only', replySignature: '—— 替身', replyMode: 'quote' });

      await fake.emit({ messageId: 'om_mode_final', fromId: '42', chatId: 'oc_group', chatType: 2, content: '/ai 排查最终结论' });
      await vi.waitFor(() => expect(ctrl.dispatched).toHaveLength(1));
      const { sessionId, taskId } = ctrl.dispatched[0]!;

      ctrl.emit(sessionId, 'task', { task: { id: taskId, status: 'running' } });
      ctrl.emit(sessionId, 'text', { text: '第一步：我先看看报错。' });
      ctrl.emit(sessionId, 'tool_call', { id: 'tc_1', status: 'running', title: 'read_file' });
      ctrl.emit(sessionId, 'tool_result', { id: 'tc_1', status: 'completed' });
      ctrl.emit(sessionId, 'text', { text: '第二步：继续分析根因。' });
      ctrl.emit(sessionId, 'thinking', { text: '思考中' });
      ctrl.emit(sessionId, 'text', { text: '最终结论：' });
      ctrl.emit(sessionId, 'text', { text: '配置项缺失，已补齐。' });

      // 轮次未完成前绝不向飞书发送中间文本
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(fake.sent).toHaveLength(0);

      ctrl.emit(sessionId, 'task', { task: { id: taskId, status: 'completed' } });
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
      expect(fake.sent[0]).toMatchObject({
        chatId: 'oc_group',
        rootId: 'om_mode_final',
        quote: true,
        text: '最终结论：配置项缺失，已补齐。',
        markdown: true,
        quoteFooter: '—— 替身'
      });
    });

    it('uses task.finalText in final_only mode and sends nothing when turn has no final text or is stopped', async () => {
      const fake = fakeClient();
      const ctrl = controllableRuntime();
      const service = createService({ client: fake.client, runtime: ctrl.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service.saveConfig({ replyForwardMode: 'final_only' });

      // 1) task 事件带 finalText 时直接发送 finalText
      await fake.emit({ messageId: 'om_final_explicit', fromId: '42', chatId: 'oc_chat', content: '/ai 给明确结论' });
      await vi.waitFor(() => expect(ctrl.dispatched).toHaveLength(1));
      const first = ctrl.dispatched[0]!;
      ctrl.emit(first.sessionId, 'task', { task: { id: first.taskId, status: 'running' } });
      ctrl.emit(first.sessionId, 'text', { text: '过程说明' });
      ctrl.emit(first.sessionId, 'task', { task: { id: first.taskId, status: 'completed', finalText: '权威最终答复' } });
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
      expect(fake.sent[0]?.text).toBe('权威最终答复');

      // 2) 整轮完成但无最终文本 -> 不发空消息
      await fake.emit({ messageId: 'om_final_empty', fromId: '42', chatId: 'oc_chat', content: '/ai 空输出' });
      await vi.waitFor(() => expect(ctrl.dispatched).toHaveLength(2));
      const second = ctrl.dispatched[1]!;
      ctrl.emit(second.sessionId, 'task', { task: { id: second.taskId, status: 'running' } });
      ctrl.emit(second.sessionId, 'thinking', { text: '只思考不说话' });
      ctrl.emit(second.sessionId, 'tool_call', { id: 'tc_empty', status: 'running' });
      ctrl.emit(second.sessionId, 'tool_result', { id: 'tc_empty', status: 'completed' });
      ctrl.emit(second.sessionId, 'task', { task: { id: second.taskId, status: 'completed' } });
      await vi.waitFor(() => expect(service.inbox().find(item => item.messageId === 'om_final_empty')?.state).toBe('handled'));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(fake.sent).toHaveLength(1);

      // 3) 被主动停止（interrupted / cancelled）或失败（failed）-> 即使已有过程文本也不发飞书
      for (const status of ['interrupted', 'cancelled', 'failed'] as const) {
        const messageId = `om_final_${status}`;
        await fake.emit({ messageId, fromId: '42', chatId: 'oc_chat', content: `/ai 测试 ${status}` });
        const expectedLen = ctrl.dispatched.length + 1;
        await vi.waitFor(() => expect(ctrl.dispatched).toHaveLength(expectedLen));
        const current = ctrl.dispatched.at(-1)!;
        ctrl.emit(current.sessionId, 'task', { task: { id: current.taskId, status: 'running' } });
        ctrl.emit(current.sessionId, 'text', { text: `中断前的过程文本 ${status}` });
        ctrl.emit(current.sessionId, 'task', { task: { id: current.taskId, status } });
        await vi.waitFor(() => expect(service.inbox().find(item => item.messageId === messageId)?.state).toBe('handled'));
      }
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(fake.sent).toHaveLength(1);
    });

    it('runs Agent in AgentDock without sending any Feishu messages in none mode', async () => {
      const fake = fakeClient();
      const ctrl = controllableRuntime();
      const service = createService({ client: fake.client, runtime: ctrl.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service.saveConfig({
        replyForwardMode: 'none',
        agentId: 'trae'
      });
      expect(service.publicState()?.config).toMatchObject({ replyForwardMode: 'none', agentId: 'trae' });

      // 1) 空触发前缀也不向飞书发送提示
      await fake.emit({ messageId: 'om_none_empty_prompt', fromId: '42', chatId: 'oc_group', chatType: 2, content: '/ai' });
      await vi.waitFor(() => expect(service.inbox().find(item => item.messageId === 'om_none_empty_prompt')?.state).toBe('handled'));
      expect(fake.sent).toHaveLength(0);

      // 2) 正常 /ai 触发：照常派发给 AgentDock 会话，但不向飞书发任何过程或终态回复
      await fake.emit({ messageId: 'om_none_run', fromId: '42', chatId: 'oc_group', chatType: 2, content: '/ai 仅本地留存分析' });
      await vi.waitFor(() => expect(ctrl.dispatched).toHaveLength(1));
      const run = ctrl.dispatched[0]!;
      expect(run.prompt).toBe('仅本地留存分析');
      expect(run.agentPrompt).toContain('不在飞书回复');

      ctrl.emit(run.sessionId, 'task', { task: { id: run.taskId, status: 'running' } });
      ctrl.emit(run.sessionId, 'text', { text: '中间分析过程' });
      ctrl.emit(run.sessionId, 'tool_call', { id: 'tc_n1', status: 'running' });
      ctrl.emit(run.sessionId, 'tool_result', { id: 'tc_n1', status: 'completed' });
      ctrl.emit(run.sessionId, 'text', { text: '完整最终结果，只在 AgentDock 保留' });
      ctrl.emit(run.sessionId, 'task', { task: { id: run.taskId, status: 'completed', finalText: '完整最终结果，只在 AgentDock 保留' } });

      await vi.waitFor(() => expect(service.inbox().find(item => item.messageId === 'om_none_run')?.state).toBe('handled'));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(fake.sent).toHaveLength(0);
      expect(service.drafts()).toHaveLength(0);
    });

    it('suppresses runtime error replies and non-subscribe send replies in none mode', async () => {
      const fake = fakeClient();
      const sendCalls: string[] = [];
      const nonSubscribeRuntime: LarkAvatarRuntime = {
        async getSession() { return undefined; },
        async start() { return { id: 'ses_send_only' }; },
        async dispatch() { throw new Error('boom'); },
        async send(_id, prompt) {
          sendCalls.push(prompt);
          return { finalText: '本地留存答案' };
        }
      };
      const service = createService({ client: fake.client, runtime: nonSubscribeRuntime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service.saveConfig({ replyForwardMode: 'none' });

      await fake.emit({ messageId: 'om_none_send_fallback', fromId: '42', chatId: 'oc_chat', content: '/ai 用 send 路径跑' });
      await vi.waitFor(() => expect(sendCalls).toHaveLength(1));
      await vi.waitFor(() => expect(service.inbox().find(item => item.messageId === 'om_none_send_fallback')?.state).toBe('handled'));
      expect(fake.sent).toHaveLength(0);

      // dispatch 异常场景：在 none 模式下也不发失败提示到飞书
      const failingRuntime: LarkAvatarRuntime = {
        async getSession() { return undefined; },
        async start() { return { id: 'ses_fail' }; },
        async dispatch() { throw new Error('agent offline'); },
        subscribe() { return () => undefined; }
      };
      const fake2 = fakeClient();
      const service2 = createService({ client: fake2.client, runtime: failingRuntime });
      await service2.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service2.saveConfig({ replyForwardMode: 'none' });

      await fake2.emit({ messageId: 'om_none_error', fromId: '42', chatId: 'oc_chat', content: '/ai 触发异常' });
      await vi.waitFor(() => expect(service2.inbox().find(item => item.messageId === 'om_none_error')?.state).toBe('handled'));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(fake2.sent).toHaveLength(0);
    });
  });

  describe('interactive card bridge-and-forward', () => {
    const sampleCard = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '上线公告' }, template: 'green' },
      body: {
        elements: [
          { tag: 'markdown', content: 'v0.3.47 已发布' },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '打开详情' },
            behaviors: [{ type: 'open_url', default_url: 'https://example.com/release' }]
          }
        ]
      }
    };

    const makeCardClient = (options: {
      dmMessages?: LarkIncomingMessage[];
      topicMessages?: LarkIncomingMessage[];
      forwardImpl?: (input: { chatId: string; messageId: string; threadId?: string; cid?: string }) => Promise<{ messageId: string; threadId?: string }>;
    } = {}) => {
      let handlers: LarkProtocolClientHandlers | undefined;
      const forwarded: Array<{ chatId: string; messageId: string; threadId?: string; cid?: string }> = [];
      const sentTexts: Array<{ chatId: string; text: string }> = [];
      const dmChatId = '7900900';
      const targetChatId = '7900001';
      const dmMessages = options.dmMessages ?? [];
      const topicMessages = options.topicMessages ?? [];
      const client: LarkProtocolClientLike = {
        start(next) {
          handlers = next;
          next.onStatus({ state: 'connected' });
        },
        stop() {},
        reconnect() {},
        async sendText(input) {
          sentTexts.push({ chatId: input.chatId, text: input.text });
          return { messageId: 'om_unexpected_text' };
        },
        async forwardMessage(input) {
          forwarded.push(input);
          if (options.forwardImpl) return options.forwardImpl(input);
          return {
            messageId: `740000${forwarded.length}`,
            ...(input.threadId ? { threadId: input.threadId } : {})
          };
        },
        async listChats() {
          return [
            {
              id: targetChatId,
              openChatId: 'oc_target_group',
              name: 'Project Updates',
              type: 2,
              chatMode: 1,
              userCount: 5,
              memberCount: 5,
              lastMessagePosition: 10,
              avatarUrl: '',
              updateTime: Date.now()
            },
            {
              id: dmChatId,
              openChatId: 'oc_bot_dm',
              name: '发布助手',
              type: 1,
              chatMode: 1,
              userCount: 2,
              memberCount: 2,
              lastMessagePosition: dmMessages.length > 0 ? 5 : 0,
              avatarUrl: '',
              updateTime: Date.now()
            }
          ];
        },
        async lookup(chatIds, userIds) {
          return {
            chats: new Map(chatIds.map(id => [id, {
              id,
              ...(id === targetChatId ? { openChatId: 'oc_target_group', name: 'Project Updates', type: 2 } : { openChatId: 'oc_bot_dm', name: '发布助手', type: 1 }),
              chatMode: 1,
              userCount: 2,
              memberCount: 2,
              lastMessagePosition: 10,
              avatarUrl: ''
            }])),
            chatters: new Map(userIds.map(id => [id, {
              id: id === 'ou_me' ? '42' : id,
              name: '测试用户',
              avatarUrl: '',
              email: 'test@example.com'
            }]))
          };
        },
        async history(chatId) {
          if (chatId === dmChatId) return [...dmMessages];
          if (chatId === targetChatId) return [...topicMessages];
          return [];
        },
        async messagesByIds(ids) {
          return [...topicMessages, ...dmMessages].filter(item => ids.includes(item.messageId));
        }
      };
      return {
        client,
        forwarded,
        sentTexts,
        dmChatId,
        targetChatId,
        async emit(input: Partial<LarkIncomingMessage>) {
          await handlers?.onMessage(message(input));
        }
      };
    };

    const makeBridge = (overrides: Partial<LarkAvatarCardBridge> = {}) => {
      const verifyIdentity = vi.fn(async () => ({
        bot: { appId: 'cli_bot_1', name: '发布助手', botOpenId: 'ou_bot_1' },
        targetUser: {
          receiveId: 'ou_me',
          receiveIdType: 'open_id' as const,
          openId: 'ou_me',
          emails: ['test@example.com'],
          name: '测试用户',
          source: 'allowed_user' as const
        },
        matchedBy: 'email' as const
      }));
      const stageCard = vi.fn(async ({ verified }: Parameters<LarkAvatarCardBridge['stageCard']>[0]) => ({
        openMessageId: 'om_bot_staged_1',
        openChatId: 'oc_bot_dm',
        bot: verified.bot,
        targetUser: verified.targetUser
      }));
      const bridge: LarkAvatarCardBridge = {
        verifyIdentity,
        stageCard,
        ...overrides
      };
      return { bridge, verifyIdentity: bridge.verifyIdentity, stageCard: bridge.stageCard };
    };

    it('stages card via bot DM, resolves Web messageId from DM history and forwards as logged-in user without text fallback', async () => {
      const dmCard = message({
        messageId: '7900555',
        type: 14,
        fromId: '888',
        chatId: '7900900',
        chatType: 1,
        createTime: Date.now(),
        content: '[卡片]',
        position: 5
      });
      const fake = makeCardClient({ dmMessages: [dmCard] });
      const { bridge, verifyIdentity, stageCard } = makeBridge();
      const service = createService({
        client: fake.client,
        cardBridge: bridge,
        cardStageLookup: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 }
      });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      const result = await service.sendMessage({
        chat: 'Project Updates',
        card: sampleCard
      });

      expect(verifyIdentity).toHaveBeenCalledOnce();
      expect(stageCard).toHaveBeenCalledOnce();
      expect(fake.sentTexts).toHaveLength(0);
      expect(fake.forwarded).toEqual([{ chatId: '7900001', messageId: '7900555' }]);
      expect(result).toEqual({
        messageId: '7400001',
        chatId: '7900001',
        rootId: null,
        mentions: [],
        stagedMessageId: '7900555',
        card: {
          delivery: 'bridge_forward',
          schema: '2.0',
          stagedMessageId: '7900555',
          stagedOpenMessageId: 'om_bot_staged_1',
          stagedChatId: 'oc_bot_dm',
          botAppId: 'cli_bot_1',
          botName: '发布助手',
          reusedStaged: false,
          idempotentReplay: false,
          hasInteractiveCallbacks: false
        }
      });
    });

    it('captures real-time WS push for staged DM card even when listenChats excludes the bot DM', async () => {
      const fake = makeCardClient({ dmMessages: [] });
      const { bridge } = makeBridge({
        stageCard: vi.fn(async ({ verified }) => {
          // 模拟发卡期间 WS 立即推回机器人私聊里的卡片消息
          await fake.emit({
            messageId: '7900888',
            type: 14,
            fromId: '888',
            chatId: '7900900',
            chatType: 1,
            createTime: Date.now(),
            content: '[卡片]',
            position: 6
          });
          return {
            openMessageId: 'om_bot_staged_live',
            openChatId: 'oc_bot_dm',
            bot: verified.bot,
            targetUser: verified.targetUser
          };
        })
      });
      const service = createService({
        client: fake.client,
        cardBridge: bridge,
        cardStageLookup: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 }
      });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service.saveConfig({ listenChats: ['7900001'] });

      const result = await service.sendMessage({ chat: 'Project Updates', card: sampleCard });
      expect(result.stagedMessageId).toBe('7900888');
      expect(fake.forwarded[0]).toEqual({ chatId: '7900001', messageId: '7900888' });
    });

    it('forwards card into an existing topic with replyTo + inThread and rejects quote replies or non-thread targets before staging', async () => {
      const topicMsg = message({
        messageId: '7900301',
        type: 4,
        fromId: '42',
        chatId: '7900001',
        chatType: 2,
        content: '季度发布话题',
        rootId: '7900301',
        threadId: '7900777',
        position: 8
      });
      const nonThreadMsg = message({
        messageId: '7900302',
        type: 4,
        fromId: '42',
        chatId: '7900001',
        chatType: 2,
        content: '普通群消息',
        rootId: '',
        threadId: '',
        position: 9
      });
      const fake = makeCardClient({ topicMessages: [topicMsg, nonThreadMsg] });
      const { bridge, verifyIdentity, stageCard } = makeBridge({
        stageCard: vi.fn(async ({ verified }) => ({
          openMessageId: 'om_staged_topic',
          openChatId: 'oc_bot_dm',
          webMessageId: '7900600',
          bot: verified.bot,
          targetUser: verified.targetUser
        }))
      });
      const service = createService({ client: fake.client, cardBridge: bridge });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      // 1) 引用回复（无 inThread）-> 暂存前直接拒绝
      await expect(service.sendMessage({
        chat: 'Project Updates',
        card: sampleCard,
        replyTo: '7900301'
      })).rejects.toMatchObject({ code: 'CARD_QUOTE_REPLY_UNSUPPORTED', statusCode: 400 });
      expect(verifyIdentity).not.toHaveBeenCalled();
      expect(stageCard).not.toHaveBeenCalled();

      // 2) 普通消息（无 threadId）带 inThread -> 暂存前直接拒绝
      await expect(service.sendMessage({
        chat: 'Project Updates',
        card: sampleCard,
        replyTo: '7900302',
        inThread: true
      })).rejects.toMatchObject({ code: 'CARD_THREAD_TARGET_UNRESOLVED', statusCode: 409 });
      expect(verifyIdentity).not.toHaveBeenCalled();
      expect(stageCard).not.toHaveBeenCalled();

      // 3) 已有话题消息 + inThread -> 解析 threadId 并转发进话题
      const result = await service.sendMessage({
        chat: 'Project Updates',
        card: sampleCard,
        replyTo: '季度发布话题',
        inThread: true
      });
      expect(fake.forwarded).toEqual([{ chatId: '7900001', messageId: '7900600', threadId: '7900777' }]);
      expect(result).toMatchObject({
        messageId: '7400001',
        chatId: '7900001',
        rootId: '7900777',
        stagedMessageId: '7900600',
        card: { threadId: '7900777' }
      });
    });

    it('returns structured staged metadata on forward failure, recovers cleanly via idempotencyKey/stagedMessageId without duplicate DM staging, and redacts cookies', async () => {
      let forwardCount = 0;
      const fake = makeCardClient({
        forwardImpl: async input => {
          forwardCount += 1;
          if (forwardCount === 1) {
            throw new LarkProtocolError('LARK_GATEWAY_HTTP', 'forward error session=session-secret-cookie');
          }
          return { messageId: `740009${forwardCount}`, ...(input.threadId ? { threadId: input.threadId } : {}) };
        }
      });
      const { bridge, stageCard } = makeBridge({
        stageCard: vi.fn(async ({ verified }) => ({
          openMessageId: 'om_staged_rec_1',
          openChatId: 'oc_bot_dm',
          webMessageId: '7900701',
          bot: verified.bot,
          targetUser: verified.targetUser
        }))
      });
      const service = createService({ client: fake.client, cardBridge: bridge });
      await service.connectWithCookie('session=session-secret-cookie; passport_web_did=device-1');

      // 首次调用：暂存成功但转发失败
      let caught: unknown;
      try {
        await service.sendMessage({
          chat: 'Project Updates',
          card: sampleCard,
          idempotencyKey: 'deploy-key-1'
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        code: 'CARD_FORWARD_FAILED',
        statusCode: 502,
        stagedMessageId: '7900701',
        stagedOpenMessageId: 'om_staged_rec_1',
        stagedChatId: 'oc_bot_dm',
        botAppId: 'cli_bot_1',
        idempotencyKey: 'deploy-key-1'
      });
      expect((caught as Error).message).not.toContain('session-secret-cookie');
      expect(stageCard).toHaveBeenCalledTimes(1);

      // 第二次使用同一 idempotencyKey 重试：跳过 DM 暂存，直接复用 7900701 转发成功
      const retried = await service.sendMessage({
        chat: 'Project Updates',
        card: sampleCard,
        idempotencyKey: 'deploy-key-1'
      });
      expect(stageCard).toHaveBeenCalledTimes(1);
      expect(retried).toMatchObject({
        messageId: '7400092',
        stagedMessageId: '7900701',
        card: { reusedStaged: true, idempotentReplay: false, idempotencyKey: 'deploy-key-1' }
      });

      // 第三次使用同一 idempotencyKey：幂等重放，不再调用 stageCard 也不再调用 forwardMessage
      const replayed = await service.sendMessage({
        chat: 'Project Updates',
        card: sampleCard,
        idempotencyKey: 'deploy-key-1'
      });
      expect(stageCard).toHaveBeenCalledTimes(1);
      expect(fake.forwarded).toHaveLength(2);
      expect(replayed).toMatchObject({
        messageId: '7400092',
        stagedMessageId: '7900701',
        card: { reusedStaged: true, idempotentReplay: true }
      });

      // 同一 idempotencyKey 换不同卡片 -> 409 冲突
      await expect(service.sendMessage({
        chat: 'Project Updates',
        card: { schema: '2.0', body: { elements: [{ tag: 'markdown', content: '另一个内容' }] } },
        idempotencyKey: 'deploy-key-1'
      })).rejects.toMatchObject({ code: 'CARD_IDEMPOTENCY_CONFLICT', statusCode: 409 });

      // 显式传 stagedMessageId 恢复转发：完全跳过 Bot 暂存
      const directRetry = await service.sendMessage({
        chat: 'Project Updates',
        stagedMessageId: '7900701'
      });
      expect(stageCard).toHaveBeenCalledTimes(1);
      expect(directRetry).toMatchObject({
        messageId: '7400093',
        stagedMessageId: '7900701',
        card: { reusedStaged: true, idempotentReplay: false }
      });
    });

    it('fails loudly with CARD_STAGE_NOT_VISIBLE when staged DM card never appears in the avatar Web session', async () => {
      const fake = makeCardClient({ dmMessages: [] });
      const { bridge } = makeBridge();
      const service = createService({
        client: fake.client,
        cardBridge: bridge,
        cardStageLookup: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 }
      });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      await expect(service.sendMessage({
        chat: 'Project Updates',
        card: sampleCard
      })).rejects.toMatchObject({
        code: 'CARD_STAGE_NOT_VISIBLE',
        statusCode: 502,
        stagedOpenMessageId: 'om_bot_staged_1',
        stagedChatId: 'oc_bot_dm'
      });
      expect(fake.forwarded).toHaveLength(0);
    });
  });

  describe('/ai context image attachments & on-demand download (Issue #54)', () => {
    const samplePng = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
    const sampleJpg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

    it('retains prior standalone image (type 5) without auto-downloading and injects on-demand CLI command into /ai prompt', async () => {
      const fake = fakeClient();
      const downloadSpy = vi.fn(async () => ({
        bytes: samplePng,
        contentType: 'image/png',
        extension: 'png',
        size: samplePng.byteLength
      }));
      fake.client.downloadImage = downloadSpy;
      const runtime = fakeRuntime();
      const service = createService({ client: fake.client, runtime: runtime.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      const priorImage = message({
        messageId: 'om_prev_img_1',
        type: 5,
        fromId: '100',
        chatId: 'oc_group',
        chatType: 2,
        position: 9,
        content: '[图片]',
        images: [{ imageKey: 'img_v3_chart_1', source: 'standalone', width: 1280, height: 720 }]
      });
      const trigger = message({
        messageId: 'om_ai_summary',
        type: 4,
        fromId: '42',
        chatId: 'oc_group',
        chatType: 2,
        position: 10,
        content: '/ai 帮我总结下上面这张图'
      });
      fake.historyMessages.push(priorImage, trigger);

      await fake.emit(trigger);
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));

      // 核心约束：/ai 触发期间绝不自动下载图片
      expect(downloadSpy).not.toHaveBeenCalled();
      const prompt = runtime.dispatched[0]?.agentPrompt ?? '';
      expect(prompt).toContain('[飞书上下文图片附件（按需下载）]');
      expect(prompt).toContain('messageId=om_prev_img_1');
      expect(prompt).toContain('imageKey=img_v3_chart_1');
      expect(prompt).toContain('尺寸：1280x720');
      expect(prompt).toContain('agent-dock lark avatar download-image --chat oc_group --message om_prev_img_1 --image-key img_v3_chart_1');
      expect(prompt).toContain('不要要求用户重发');
    });

    it('lists multiple embedded images from rich-text (POST) messages with exact on-demand commands without pre-downloading', async () => {
      const fake = fakeClient();
      const downloadSpy = vi.fn();
      fake.client.downloadImage = downloadSpy;
      const runtime = fakeRuntime();
      const service = createService({ client: fake.client, runtime: runtime.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      const postMsg = message({
        messageId: 'om_post_multi',
        type: 2,
        fromId: '100',
        chatId: 'oc_group',
        chatType: 2,
        position: 8,
        content: '监控面板\n[图片]\n错误日志\n[图片]',
        images: [
          { imageKey: 'img_v3_post_a', source: 'inline', width: 800, height: 600, alt: '监控' },
          { imageKey: 'img_v3_post_b', source: 'inline', width: 1024, height: 768 }
        ]
      });
      const trigger = message({
        messageId: 'om_ai_post',
        type: 4,
        fromId: '42',
        chatId: 'oc_group',
        chatType: 2,
        position: 9,
        content: '/ai 对比这两张图'
      });
      fake.historyMessages.push(postMsg, trigger);

      await fake.emit(trigger);
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));

      expect(downloadSpy).not.toHaveBeenCalled();
      const prompt = runtime.dispatched[0]?.agentPrompt ?? '';
      expect(prompt).toContain('(见下方图片附件 #1, #2)');
      expect(prompt).toContain('图片 #1（来源：前文富文本内嵌图片，messageId=om_post_multi，imageKey=img_v3_post_a');
      expect(prompt).toContain('agent-dock lark avatar download-image --chat oc_group --message om_post_multi --image-key img_v3_post_a');
      expect(prompt).toContain('图片 #2（来源：前文富文本内嵌图片，messageId=om_post_multi，imageKey=img_v3_post_b');
      expect(prompt).toContain('agent-dock lark avatar download-image --chat oc_group --message om_post_multi --image-key img_v3_post_b');
    });

    it('resolves an explicitly quoted older image message via messagesByIds, blocks cross-chat images, and reports missing imageKey clearly', async () => {
      const fake = fakeClient();
      const downloadSpy = vi.fn();
      fake.client.downloadImage = downloadSpy;
      const quotedImg = message({
        messageId: 'om_old_quoted_img',
        type: 5,
        fromId: '100',
        chatId: 'oc_group',
        chatType: 2,
        threadId: 'omt_topic_1',
        position: 1,
        content: '[图片]',
        images: [{ imageKey: 'img_v3_quoted', source: 'standalone' }]
      });
      fake.client.messagesByIds = async ids => ids.includes('om_old_quoted_img') ? [quotedImg] : [];
      const runtime = fakeRuntime();
      const service = createService({ client: fake.client, runtime: runtime.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      const trigger = message({
        messageId: 'om_ai_quote',
        type: 4,
        fromId: '42',
        chatId: 'oc_group',
        chatType: 2,
        parentId: 'om_old_quoted_img',
        position: 10,
        content: '/ai 解读我引用的这张图'
      });
      fake.historyMessages.push(
        message({
          messageId: 'om_img_cross_chat',
          type: 5,
          fromId: '100',
          chatId: 'oc_other_chat',
          chatType: 2,
          position: 7,
          content: '[图片]',
          images: [{ imageKey: 'img_v3_other_chat', source: 'standalone' }]
        }),
        message({
          messageId: 'om_img_missing_key',
          type: 5,
          fromId: '100',
          chatId: 'oc_group',
          chatType: 2,
          position: 8,
          content: '[图片]'
        }),
        trigger
      );

      await fake.emit(trigger);
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));

      expect(downloadSpy).not.toHaveBeenCalled();
      const prompt = runtime.dispatched[0]?.agentPrompt ?? '';
      expect(prompt).toContain('← 本次引用');
      expect(prompt).toContain('来源：显式引用的独立图片消息');
      expect(prompt).toContain('threadId=omt_topic_1');
      expect(prompt).toContain('agent-dock lark avatar download-image --chat oc_group --message om_old_quoted_img --image-key img_v3_quoted');
      expect(prompt).toContain('无法定位图片资源');
      expect(prompt).toContain('messageId=om_img_missing_key');
      expect(prompt).not.toContain('img_v3_other_chat');
    });

    it('downloads an image on demand via downloadMessageImage to safe default dir (0600 + TTL cleanup) or explicit --out, and rejects invalid targets', async () => {
      const mediaDir = mkdtempSync(join(tmpdir(), 'lark-avatar-on-demand-'));
      const outDir = mkdtempSync(join(tmpdir(), 'lark-avatar-out-'));
      tempDirs.push(mediaDir, outDir);
      const staleDir = join(mediaDir, 'stale_msg_dir');
      mkdirSync(staleDir, { recursive: true });
      const oldDate = new Date('2025-12-20T00:00:00.000Z');
      utimesSync(staleDir, oldDate, oldDate);

      const fake = fakeClient();
      fake.availableChats.push({
        id: '7246718914305097756',
        name: '测试图片群',
        type: 2,
        chatMode: 1,
        userCount: 2,
        memberCount: 2,
        lastMessagePosition: 10,
        avatarUrl: 'https://example.com/img-chat.png',
        updateTime: Date.parse('2026-01-01T00:00:00.000Z')
      });
      fake.client.downloadImage = async input => {
        if (input.imageKey === 'img_v3_denied') {
          throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_AUTH', '图片下载鉴权或权限不足（HTTP 403）');
        }
        const bytes = input.imageKey === 'img_v3_jpg' ? sampleJpg : samplePng;
        return {
          bytes,
          contentType: input.imageKey === 'img_v3_jpg' ? 'image/jpeg' : 'image/png',
          extension: input.imageKey === 'img_v3_jpg' ? 'jpg' : 'png',
          size: bytes.byteLength
        };
      };
      const service = createService({ client: fake.client, mediaDir });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      // 1) 通过群名解析数字 chatId，默认安全临时目录落地（0600 权限 + 触发过期目录清理）
      const defaultResult = await service.downloadMessageImage({
        chat: '测试图片群',
        messageId: 'om_dl_1',
        imageKey: 'img_v3_png'
      });
      expect(defaultResult).toMatchObject({
        chatId: '7246718914305097756',
        messageId: 'om_dl_1',
        imageKey: 'img_v3_png',
        contentType: 'image/png',
        extension: 'png',
        size: samplePng.byteLength
      });
      expect(defaultResult.path.startsWith(mediaDir)).toBe(true);
      expect(readFileSync(defaultResult.path)).toEqual(Buffer.from(samplePng));
      expect(statSync(defaultResult.path).mode & 0o777).toBe(0o600);
      await vi.waitFor(() => expect(existsSync(staleDir)).toBe(false));

      // 2) 指定 --out 路径落地
      const explicitOut = join(outDir, 'nested', 'chart.jpg');
      const customResult = await service.downloadMessageImage({
        chat: '7246718914305097756',
        messageId: 'om_dl_2',
        imageKey: 'img_v3_jpg',
        out: explicitOut
      });
      expect(customResult.path).toBe(explicitOut);
      expect(readFileSync(explicitOut)).toEqual(Buffer.from(sampleJpg));

      // 3) --out 指向目录时拒绝
      await expect(service.downloadMessageImage({
        chat: '7246718914305097756',
        messageId: 'om_dl_2',
        imageKey: 'img_v3_jpg',
        out: outDir
      })).rejects.toMatchObject({ code: 'MEDIA_IS_DIRECTORY' });

      // 4) 网关鉴权失败透传清晰错误
      await expect(service.downloadMessageImage({
        chat: '7246718914305097756',
        messageId: 'om_dl_3',
        imageKey: 'img_v3_denied'
      })).rejects.toMatchObject({ code: 'LARK_MEDIA_DOWNLOAD_AUTH' });
    });
  });

  describe('inline @mention auto-linking (#95)', () => {
    const makeControllableRuntime = () => {
      const sessions = new Map<string, { id: string }>();
      const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
      const dispatched: Array<{ sessionId: string; taskId: string; prompt: string }> = [];
      let sequence = 0;
      const emit = (sessionId: string, type: AgentEvent['type'], data: unknown) => {
        const event: AgentEvent = {
          id: `evt_${++sequence}`,
          sessionId,
          sequence,
          type,
          timestamp: new Date().toISOString(),
          data
        };
        for (const listener of listeners.get(sessionId) ?? []) listener(event);
      };
      const runtime: LarkAvatarRuntime = {
        async getSession(id) { return sessions.get(id); },
        async start() {
          const session = { id: `ses_at_${sessions.size + 1}` };
          sessions.set(session.id, session);
          return session;
        },
        async dispatch(id, prompt) {
          const taskId = `task_at_${++sequence}`;
          dispatched.push({ sessionId: id, taskId, prompt });
          return { id: taskId, status: 'queued' };
        },
        subscribe(id, listener) {
          const set = listeners.get(id) ?? new Set();
          set.add(listener);
          listeners.set(id, set);
          return () => set.delete(listener);
        },
        async getTasks() { return []; }
      };
      return { runtime, dispatched, emit };
    };

    it('auto-links unique @names in autonomous finalText replies and encodes TAG.AT + atUserIdList', async () => {
      const fake = fakeClient();
      const ctrl = makeControllableRuntime();
      const service = createService({ client: fake.client, runtime: ctrl.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service.saveConfig({ replyForwardMode: 'final_only' });

      await fake.emit({
        messageId: 'om_seed_100',
        fromId: '100',
        chatId: '900001',
        chatType: 2,
        content: '我先发一条消息'
      });
      await fake.emit({
        messageId: 'om_inline_at_1',
        fromId: '42',
        chatId: '900001',
        chatType: 2,
        content: '/ai 请帮我提醒一下'
      });
      await vi.waitFor(() => expect(ctrl.dispatched).toHaveLength(1));
      const { sessionId, taskId } = ctrl.dispatched[0]!;

      ctrl.emit(sessionId, 'task', {
        task: {
          id: taskId,
          status: 'completed',
          finalText: '收到，请@小肥鱼 确认下，另外 @不存在的人 不用管。'
        }
      });

      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
      expect(fake.sent[0]?.mentions).toEqual([
        { userId: '100', content: '小肥鱼', offset: 4 }
      ]);

      const decoded = decodePutMessage(fake.sent[0]!);
      expect(decoded.atUserIdList).toEqual(['100']);
      const dictionary = decoded.content?.richText?.elements?.dictionary ?? {};
      const atElements = Object.values(dictionary).filter(element => element.tag === 5);
      expect(atElements).toHaveLength(1);
      const atType = protoRoot.lookupType('lark.entities.RichTextElement.AtProperty');
      expect(atType.toObject(atType.decode(atElements[0]!.property!), { defaults: false })).toEqual({
        userId: '100',
        content: '小肥鱼'
      });
    });

    it('sends autonomous reply as plain text without error when @name cannot be resolved', async () => {
      const fake = fakeClient();
      const ctrl = makeControllableRuntime();
      const service = createService({ client: fake.client, runtime: ctrl.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service.saveConfig({ replyForwardMode: 'final_only' });

      await fake.emit({
        messageId: 'om_inline_at_2',
        fromId: '42',
        chatId: '900001',
        chatType: 2,
        content: '/ai 问一下'
      });
      await vi.waitFor(() => expect(ctrl.dispatched).toHaveLength(1));
      const { sessionId, taskId } = ctrl.dispatched[0]!;

      ctrl.emit(sessionId, 'task', {
        task: {
          id: taskId,
          status: 'completed',
          finalText: '请 @未知同事 看下这个问题，邮箱 a@b.com。'
        }
      });

      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
      expect(fake.sent[0]?.mentions).toBeUndefined();
      const decoded = decodePutMessage(fake.sent[0]!);
      expect(decoded.atUserIdList ?? []).toEqual([]);
    });

    it('auto-links @names in sendDraft and sendMessage without explicit at', async () => {
      const fake = fakeClient();
      const service = createService({ client: fake.client });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      // 先通过 inbox 写入成员目录（100 -> 小肥鱼）
      await fake.emit({
        messageId: 'om_seed_member',
        fromId: '100',
        chatId: '900001',
        chatType: 2,
        content: '大家好'
      });

      // 1) sendDraft 补发自动解析裸 @
      const seedItem = service.inbox()[0]!;
      const draft = await service.createDraft({ itemId: seedItem.id, target: '900001', body: '@小肥鱼 请查收草稿' });
      const sentDraft = await service.sendDraft(draft.id);
      expect(sentDraft.state).toBe('sent');
      expect(fake.sent[0]?.mentions).toEqual([{ userId: '100', content: '小肥鱼', offset: 0 }]);

      // 2) sendMessage 未显式传 at 时兜底解析裸 @
      const sentMsg = await service.sendMessage({ chat: '900001', text: '请 @小肥鱼 确认发布' });
      expect(sentMsg.mentions).toEqual([{ userId: '100', name: '小肥鱼' }]);
      expect(fake.sent[1]?.mentions).toEqual([{ userId: '100', content: '小肥鱼', offset: 2 }]);
    });
  });

  describe('deep reply-chain parentId anchor (#96)', () => {
    it('passes distinct rootId=M0 and parentId=M2 through sendMessage into PutMessageRequest wire', async () => {
      const fake = fakeClient();
      const clientWithLookup: LarkProtocolClientLike = {
        ...fake.client,
        async messagesByIds(ids) {
          if (ids.includes('om_m2')) {
            return [{
              messageId: '700002',
              chatId: '900001',
              fromId: '100',
              rootId: '700000',
              parentId: '700001',
              type: 4,
              content: 'M2 消息',
              raw: {},
              atUserIds: [],
              atMe: false,
              createTime: 1767225600000,
              position: 3
            }];
          }
          return [];
        }
      };
      const service = createService({ client: clientWithLookup });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      const sent = await service.sendMessage({
        chat: '900001',
        text: '回复 M2',
        replyTo: 'om_m2',
        inThread: true
      });
      expect(sent).toMatchObject({ chatId: '900001', rootId: '700000' });
      expect(fake.sent[0]).toMatchObject({
        chatId: '900001',
        rootId: '700000',
        parentId: '700002'
      });

      const decoded = decodePutMessage(fake.sent[0]!);
      expect(decoded).toMatchObject({
        chatId: '900001',
        rootId: '700000',
        parentId: '700002',
        isReplyInThread: true
      });
    });
  });

  describe('sticker file_key attachment context (#99)', () => {
    it('preserves sticker file_key in inbox payload and /ai prompt, and reports missing key explicitly', async () => {
      const fake = fakeClient();
      const rt = fakeRuntime();
      const service = createService({ client: fake.client, runtime: rt.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service.saveConfig({ replyForwardMode: 'none' });

      // 1) 上文包含可下载的表情包（type=10, 带 v3_ key）与无 key 表情包
      const stkOkMsg = {
        messageId: 'om_stk_ok',
        fromId: '100',
        chatId: '900001',
        chatType: 2,
        type: 10,
        content: '[表情包]',
        images: [{ imageKey: 'v3_0037_sticker_1', source: 'sticker' as const, width: 330, height: 330 }],
        rootId: '',
        parentId: '',
        threadId: '',
        raw: {},
        atUserIds: [],
        atMe: false,
        position: 1,
        createTime: 1767225600000
      };
      const stkDeniedMsg = {
        messageId: 'om_stk_denied',
        fromId: '100',
        chatId: '900001',
        chatType: 2,
        type: 10,
        content: '[表情包]',
        rootId: '',
        parentId: '',
        threadId: '',
        raw: {},
        atUserIds: [],
        atMe: false,
        position: 2,
        createTime: 1767225601000
      };
      const askMsg = {
        messageId: 'om_stk_ask',
        fromId: '42',
        chatId: '900001',
        chatType: 2,
        type: 4,
        content: '/ai 这个表情包是什么意思？',
        rootId: '',
        parentId: '',
        threadId: '',
        raw: {},
        atUserIds: [],
        atMe: false,
        position: 3,
        createTime: 1767225602000
      };
      fake.historyMessages.push(stkOkMsg, stkDeniedMsg, askMsg);
      await fake.emit(stkOkMsg);
      await fake.emit(stkDeniedMsg);

      const stkItem = service.inbox().find(item => item.messageId === 'om_stk_ok');
      expect(stkItem?.payload).toMatchObject({
        imageKeys: ['v3_0037_sticker_1'],
        images: [{ imageKey: 'v3_0037_sticker_1', source: 'sticker', width: 330, height: 330 }]
      });

      // 2) 触发 /ai，上下文应注入下载命令与 unsupported / permission_denied 原因
      await fake.emit(askMsg);

      await vi.waitFor(() => expect(rt.dispatched).toHaveLength(1));
      const prompt = rt.dispatched[0]!.agentPrompt ?? '';
      expect(prompt).toContain('前文表情包消息');
      expect(prompt).toContain('imageKey=v3_0037_sticker_1');
      expect(prompt).toContain('agent-dock lark avatar download-image --chat 900001 --message om_stk_ok --image-key v3_0037_sticker_1');
      expect(prompt).toContain('unsupported / permission_denied');
    });
  });

  describe('Issue #156: live connection state alignment, startup recovery & self-healing watchdog', () => {
    const createTrackedClient = (options: { autoConnect?: boolean } = {}) => {
      const autoConnect = options.autoConnect ?? true;
      let handlers: LarkProtocolClientHandlers | undefined;
      let running = false;
      let connState: 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'expired' = 'stopped';
      let startCalls = 0;
      let stopCalls = 0;
      let reconnectCalls = 0;
      const synced: Array<{ sinceMs: number; backfill?: boolean }> = [];
      const client: LarkProtocolClientLike = {
        start(next) {
          startCalls += 1;
          handlers = next;
          running = true;
          connState = 'connecting';
          if (autoConnect) {
            connState = 'connected';
            next.onStatus({ state: 'connected' });
          }
        },
        stop() {
          stopCalls += 1;
          running = false;
          connState = 'stopped';
        },
        reconnect() {
          reconnectCalls += 1;
          if (!running) return;
          connState = 'reconnecting';
          handlers?.onStatus({ state: 'reconnecting', error: 'manual reconnect' });
        },
        isRunning() {
          return running;
        },
        connectionState() {
          return connState;
        },
        async sendText() {
          return { messageId: 'om_sent_tracked' };
        },
        async syncRecent(sinceMs, opts) {
          synced.push({ sinceMs, ...(opts?.backfill !== undefined ? { backfill: opts.backfill } : {}) });
          return 1;
        }
      };
      return {
        client,
        synced,
        get startCalls() { return startCalls; },
        get stopCalls() { return stopCalls; },
        get reconnectCalls() { return reconnectCalls; },
        emitStatus(status: { state: 'connected' | 'reconnecting' | 'expired'; error?: string }) {
          if (status.state === 'expired') running = false;
          connState = status.state;
          handlers?.onStatus(status);
        },
        async emitMessage(input: Partial<LarkIncomingMessage>) {
          await handlers?.onMessage(message(input));
        }
      };
    };

    const seedConnectedStore = async (overrides?: { listening?: boolean; state?: 'connected' | 'connecting' | 'disconnected' | 'expired'; dropCredentials?: boolean }) => {
      const store = new LarkAvatarStore(':memory:');
      stores.push(store);
      const initial = createService({ existingStore: store, client: createTrackedClient().client });
      await initial.connectWithCookie('session=session-156; passport_web_did=device-156', 'feishu');
      await initial.close();

      const saved = store.getState()!;
      store.saveState({
        ...saved,
        config: {
          ...saved.config,
          ...(overrides?.listening !== undefined ? { listening: overrides.listening } : {})
        },
        ...(overrides?.state ? { state: overrides.state } : {})
      });
      if (overrides?.dropCredentials) {
        store.saveCredentials(undefined);
      }
      return store;
    };

    it('never reports fake online when persisted state is connected but start() was skipped, and heals on reconcileListening()', async () => {
      const store = await seedConnectedStore();
      const createdClients: ReturnType<typeof createTrackedClient>[] = [];
      const service = new LarkAvatarService({
        databaseUrl: ':memory:',
        runtime: fakeRuntime().runtime,
        store,
        watchdogIntervalMs: 0,
        clientFactory: () => {
          const tracked = createTrackedClient();
          createdClients.push(tracked);
          return tracked.client;
        },
        clock: () => new Date('2026-01-01T00:00:00.000Z')
      });
      services.push(service);

      // 不调用 start()：持久化为 connected，但内存中无 client、无补收定时器
      expect(createdClients).toHaveLength(0);
      expect(service.status()).toMatchObject({
        configured: true,
        connected: false,
        live: false,
        listening: true,
        state: 'disconnected',
        connectionState: 'disconnected',
        syncLoopActive: false
      });
      expect(service.publicState()?.state).toBe('disconnected');
      expect(service.reactionDiagnostics()).toMatchObject({
        avatarReady: false,
        avatarState: 'disconnected'
      });

      // 显式执行对账恢复：自动拉起 client、激活 30s 补收循环并触发首轮补收
      const result = service.reconcileListening('manual');
      expect(result).toEqual({ action: 'started' });
      expect(createdClients).toHaveLength(1);
      expect(createdClients[0]!.startCalls).toBe(1);
      expect(service.status()).toMatchObject({
        configured: true,
        connected: true,
        live: true,
        listening: true,
        state: 'connected',
        connectionState: 'connected',
        syncLoopActive: true
      });
      expect(service.reactionDiagnostics()).toMatchObject({
        avatarReady: true,
        avatarState: 'connected'
      });
      await vi.waitFor(() => expect(createdClients[0]!.synced.some(item => item.backfill === true)).toBe(true));

      // 幂等防重入：再次 reconcile 或 start 不会重复建连
      expect(service.reconcileListening('manual')).toEqual({ action: 'noop', reason: 'already_live' });
      service.start();
      expect(createdClients).toHaveLength(1);
    });

    it('reports connecting/reconnecting accurately before WS opens and while reconnecting', async () => {
      const store = await seedConnectedStore();
      const tracked = createTrackedClient({ autoConnect: false });
      const service = new LarkAvatarService({
        databaseUrl: ':memory:',
        runtime: fakeRuntime().runtime,
        store,
        watchdogIntervalMs: 0,
        clientFactory: () => tracked.client,
        clock: () => new Date('2026-01-01T00:00:00.000Z')
      });
      services.push(service);

      service.start();
      expect(service.status()).toMatchObject({
        configured: true,
        connected: false,
        live: true,
        state: 'connecting',
        connectionState: 'connecting',
        syncLoopActive: false
      });

      tracked.emitStatus({ state: 'reconnecting', error: 'WebSocket 已断开' });
      expect(service.status()).toMatchObject({
        configured: true,
        connected: false,
        live: true,
        state: 'connecting',
        connectionState: 'reconnecting',
        lastError: 'WebSocket 已断开'
      });

      tracked.emitStatus({ state: 'connected' });
      expect(service.status()).toMatchObject({
        configured: true,
        connected: true,
        live: true,
        state: 'connected',
        connectionState: 'connected',
        syncLoopActive: true,
        lastError: undefined
      });
    });

    it('watchdog automatically heals a skipped start() and rebuilds a client after unexpected client.stop()', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
        const store = await seedConnectedStore();
        const createdClients: ReturnType<typeof createTrackedClient>[] = [];
        const service = new LarkAvatarService({
          databaseUrl: ':memory:',
          runtime: fakeRuntime().runtime,
          store,
          watchdogIntervalMs: 5_000,
          clientFactory: () => {
            const tracked = createTrackedClient();
            createdClients.push(tracked);
            return tracked.client;
          },
          clock: () => new Date()
        });
        services.push(service);

        // 模拟宿主漏掉 start()：构造瞬间未创建 client，status 诚实上报未连接
        expect(createdClients).toHaveLength(0);
        expect(service.status()).toMatchObject({ connected: false, live: false, state: 'disconnected' });

        // 推进一个看门狗周期：自动拉起 client、建连并补收
        await vi.advanceTimersByTimeAsync(5_000);
        expect(createdClients).toHaveLength(1);
        expect(service.status()).toMatchObject({ connected: true, live: true, state: 'connected', syncLoopActive: true });

        // 模拟运行中 client 被意外 stop()：status 立刻反映非在线
        const firstClient = createdClients[0]!;
        firstClient.client.stop();
        expect(service.status()).toMatchObject({
          connected: false,
          live: false,
          state: 'disconnected',
          connectionState: 'disconnected'
        });

        // 下一个看门狗周期自动重建新 client 并恢复在线
        await vi.advanceTimersByTimeAsync(5_000);
        expect(createdClients).toHaveLength(2);
        expect(service.status()).toMatchObject({
          connected: true,
          live: true,
          state: 'connected',
          syncLoopActive: true
        });

        // 旧客户端的延迟回调被严格忽略，不会污染新客户端状态
        firstClient.emitStatus({ state: 'expired', error: 'stale client' });
        expect(service.status()).toMatchObject({ connected: true, live: true, state: 'connected' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not auto-rebuild when listening is paused, credentials are missing, session is expired, or --no-lark-listen is active', async () => {
      vi.useFakeTimers();
      try {
        const pausedStore = await seedConnectedStore({ listening: false });
        const noCredStore = await seedConnectedStore({ dropCredentials: true });
        const expiredStore = await seedConnectedStore({ state: 'expired' });
        const disconnectedStore = await seedConnectedStore({ state: 'disconnected' });
        const disabledStore = await seedConnectedStore({ listening: true, state: 'connected' });

        const pausedFactory = vi.fn(() => createTrackedClient().client);
        const noCredFactory = vi.fn(() => createTrackedClient().client);
        const expiredFactory = vi.fn(() => createTrackedClient().client);
        const disconnectedFactory = vi.fn(() => createTrackedClient().client);
        const disabledFactory = vi.fn(() => createTrackedClient().client);

        const pausedSvc = new LarkAvatarService({ databaseUrl: ':memory:', runtime: fakeRuntime().runtime, store: pausedStore, watchdogIntervalMs: 1_000, clientFactory: pausedFactory });
        const noCredSvc = new LarkAvatarService({ databaseUrl: ':memory:', runtime: fakeRuntime().runtime, store: noCredStore, watchdogIntervalMs: 1_000, clientFactory: noCredFactory });
        const expiredSvc = new LarkAvatarService({ databaseUrl: ':memory:', runtime: fakeRuntime().runtime, store: expiredStore, watchdogIntervalMs: 1_000, clientFactory: expiredFactory });
        const disconnectedSvc = new LarkAvatarService({ databaseUrl: ':memory:', runtime: fakeRuntime().runtime, store: disconnectedStore, watchdogIntervalMs: 1_000, clientFactory: disconnectedFactory });
        const disabledSvc = new LarkAvatarService({ databaseUrl: ':memory:', runtime: fakeRuntime().runtime, store: disabledStore, watchdogIntervalMs: 1_000, listeningDisabled: true, clientFactory: disabledFactory });
        services.push(pausedSvc, noCredSvc, expiredSvc, disconnectedSvc, disabledSvc);

        expect(pausedSvc.reconcileListening('manual')).toEqual({ action: 'noop', reason: 'listening_paused' });
        expect(noCredSvc.reconcileListening('manual')).toEqual({ action: 'noop', reason: 'not_configured' });
        expect(expiredSvc.reconcileListening('manual')).toEqual({ action: 'noop', reason: 'session_expired' });
        expect(disconnectedSvc.reconcileListening('manual')).toEqual({ action: 'noop', reason: 'disconnected' });
        expect(disabledSvc.reconcileListening('manual')).toEqual({ action: 'noop', reason: 'listening_disabled' });

        disabledSvc.start();
        expect(disabledSvc.status()).toMatchObject({
          configured: true,
          connected: false,
          live: false,
          listening: true,
          listeningDisabled: true,
          state: 'disconnected',
          syncLoopActive: false
        });
        expect(() => disabledSvc.setListening(true)).toThrow(/--no-lark-listen/);
        expect(() => disabledSvc.setListening(true)).toThrow(/AGENTDOCK_DISABLE_LARK_LISTENER=true/);
        expect(() => disabledSvc.reconnect()).toThrow(/--no-lark-listen/);
        expect(() => disabledSvc.reconnect()).toThrow(/AGENTDOCK_DISABLE_LARK_LISTENER=true/);
        await expect(disabledSvc.pollNow()).rejects.toThrow(/--no-lark-listen/);
        await expect(disabledSvc.pollNow()).rejects.toThrow(/AGENTDOCK_DISABLE_LARK_LISTENER=true/);

        const envDisabledSvc = new LarkAvatarService({
          databaseUrl: ':memory:',
          runtime: fakeRuntime().runtime,
          store: await seedConnectedStore({ listening: true, state: 'connected' }),
          watchdogIntervalMs: 1_000,
          listeningDisabled: true,
          listeningDisabledSource: 'env',
          clientFactory: vi.fn(() => createTrackedClient().client)
        });
        const cliDisabledSvc = new LarkAvatarService({
          databaseUrl: ':memory:',
          runtime: fakeRuntime().runtime,
          store: await seedConnectedStore({ listening: true, state: 'connected' }),
          watchdogIntervalMs: 1_000,
          listeningDisabled: true,
          listeningDisabledSource: 'cli',
          clientFactory: vi.fn(() => createTrackedClient().client)
        });
        const bothDisabledSvc = new LarkAvatarService({
          databaseUrl: ':memory:',
          runtime: fakeRuntime().runtime,
          store: await seedConnectedStore({ listening: true, state: 'connected' }),
          watchdogIntervalMs: 1_000,
          listeningDisabled: true,
          listeningDisabledSource: 'both',
          clientFactory: vi.fn(() => createTrackedClient().client)
        });
        services.push(envDisabledSvc, cliDisabledSvc, bothDisabledSvc);

        expect(envDisabledSvc.status()).toMatchObject({ listeningDisabled: true, listeningDisabledSource: 'env' });
        expect(() => envDisabledSvc.setListening(true)).toThrow(/AGENTDOCK_DISABLE_LARK_LISTENER=true/);
        expect(() => envDisabledSvc.setListening(true)).not.toThrow(/--no-lark-listen/);
        expect(() => envDisabledSvc.reconnect()).toThrow(/AGENTDOCK_DISABLE_LARK_LISTENER=true/);
        expect(() => envDisabledSvc.reconnect()).not.toThrow(/--no-lark-listen/);
        await expect(envDisabledSvc.pollNow()).rejects.toThrow(/AGENTDOCK_DISABLE_LARK_LISTENER=true/);
        await expect(envDisabledSvc.pollNow()).rejects.not.toThrow(/--no-lark-listen/);

        expect(cliDisabledSvc.status()).toMatchObject({ listeningDisabled: true, listeningDisabledSource: 'cli' });
        expect(() => cliDisabledSvc.setListening(true)).toThrow(/--no-lark-listen/);
        expect(() => cliDisabledSvc.setListening(true)).not.toThrow(/AGENTDOCK_DISABLE_LARK_LISTENER/);
        expect(() => cliDisabledSvc.reconnect()).toThrow(/--no-lark-listen/);
        await expect(cliDisabledSvc.pollNow()).rejects.toThrow(/--no-lark-listen/);

        expect(bothDisabledSvc.status()).toMatchObject({ listeningDisabled: true, listeningDisabledSource: 'both' });
        expect(() => bothDisabledSvc.setListening(true)).toThrow(/--no-lark-listen.*AGENTDOCK_DISABLE_LARK_LISTENER=true/);
        expect(() => bothDisabledSvc.reconnect()).toThrow(/--no-lark-listen.*AGENTDOCK_DISABLE_LARK_LISTENER=true/);
        await expect(bothDisabledSvc.pollNow()).rejects.toThrow(/--no-lark-listen.*AGENTDOCK_DISABLE_LARK_LISTENER=true/);

        await vi.advanceTimersByTimeAsync(5_000);
        expect(pausedFactory).not.toHaveBeenCalled();
        expect(noCredFactory).not.toHaveBeenCalled();
        expect(expiredFactory).not.toHaveBeenCalled();
        expect(disconnectedFactory).not.toHaveBeenCalled();
        expect(disabledFactory).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('backs off on transient client startup errors, heals when healthy, and prevents re-entrant duplicate clients', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
        const store = await seedConnectedStore();
        let attempts = 0;
        let reentrantResult: ReturnType<LarkAvatarService['reconcileListening']> | undefined;
        let svcRef: LarkAvatarService | undefined;

        const service = new LarkAvatarService({
          databaseUrl: ':memory:',
          runtime: fakeRuntime().runtime,
          store,
          watchdogIntervalMs: 1_000,
          reconcileBackoffMs: [2_000, 5_000],
          clock: () => new Date(),
          clientFactory: () => {
            attempts += 1;
            if (attempts <= 2) {
              throw new Error(`transient startup boom #${attempts}`);
            }
            const tracked = createTrackedClient();
            const rawStart = tracked.client.start.bind(tracked.client);
            tracked.client.start = handlers => {
              // 模拟 start() 内部触发重入 reconcileListening，防重入锁应直接拦截
              reentrantResult = svcRef?.reconcileListening('manual');
              rawStart(handlers);
            };
            return tracked.client;
          }
        });
        svcRef = service;
        services.push(service);

        const first = service.reconcileListening('start', { force: true });
        expect(first).toMatchObject({ action: 'failed', reason: 'error', error: 'transient startup boom #1' });
        expect(attempts).toBe(1);
        expect(service.status()).toMatchObject({
          configured: true,
          connected: false,
          live: false,
          state: 'connecting',
          lastError: 'transient startup boom #1'
        });

        // 在 2s 退避窗口内，1s 一次的看门狗不得绕过退避强拉
        await vi.advanceTimersByTimeAsync(1_000);
        expect(attempts).toBe(1);
        expect(service.reconcileListening('watchdog')).toMatchObject({ action: 'noop', reason: 'backoff' });

        // 满 2s 触发第 2 次尝试（仍瞬态失败，进入 5s 退避）
        await vi.advanceTimersByTimeAsync(1_000);
        expect(attempts).toBe(2);
        expect(service.status().lastError).toBe('transient startup boom #2');

        // 4s 内仍处于第 2 档 5s 退避窗内
        await vi.advanceTimersByTimeAsync(4_000);
        expect(attempts).toBe(2);

        // 满 5s 触发第 3 次尝试：成功自愈并清零退避
        await vi.advanceTimersByTimeAsync(1_000);
        expect(attempts).toBe(3);
        expect(reentrantResult).toEqual({ action: 'noop', reason: 'reconciling' });
        expect(service.status()).toMatchObject({
          connected: true,
          live: true,
          state: 'connected',
          syncLoopActive: true,
          lastError: undefined
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('clears all watchdog, backoff retry, and sync timers cleanly on close() with zero residual triggers', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
        const store = await seedConnectedStore();
        const factory = vi.fn(() => {
          throw new Error('temporary failure');
        });
        const service = new LarkAvatarService({
          databaseUrl: ':memory:',
          runtime: fakeRuntime().runtime,
          store,
          watchdogIntervalMs: 1_000,
          reconcileBackoffMs: [2_000],
          clock: () => new Date(),
          clientFactory: factory
        });
        services.push(service);

        service.start();
        expect(factory).toHaveBeenCalledTimes(1);

        await service.close();
        expect(service.reconcileListening('manual', { force: true })).toEqual({ action: 'noop', reason: 'closed' });

        // 关闭后无论推进多久，所有看门狗与退避定时器都已清理，不会再触发任何回调
        await vi.advanceTimersByTimeAsync(60_000);
        expect(factory).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('pollNow() and reconnect() self-heal a missing live client when eligible', async () => {
      const store = await seedConnectedStore();
      const createdClients: ReturnType<typeof createTrackedClient>[] = [];
      const service = new LarkAvatarService({
        databaseUrl: ':memory:',
        runtime: fakeRuntime().runtime,
        store,
        watchdogIntervalMs: 0,
        clientFactory: () => {
          const tracked = createTrackedClient();
          createdClients.push(tracked);
          return tracked.client;
        },
        clock: () => new Date('2026-01-01T00:00:00.000Z')
      });
      services.push(service);

      // 未调用 start()，直接调用 pollNow() 自动拉起 client 并补收
      const polled = await service.pollNow();
      expect(polled.created).toBeGreaterThanOrEqual(0);
      expect(createdClients).toHaveLength(1);
      expect(service.status()).toMatchObject({ connected: true, live: true, syncLoopActive: true });

      // 停掉 client 后，手动调用 reconnect() 立即恢复
      createdClients[0]!.client.stop();
      expect(service.status().connected).toBe(false);
      const afterReconnect = service.reconnect();
      expect(afterReconnect).toMatchObject({ connected: true, live: true, state: 'connected' });
      expect(createdClients).toHaveLength(2);
    });
  });

  describe('per-wake-command configuration tabs & runtime dispatch (#167)', () => {
    it('applies distinct agent, model, contextMessages, messageRoute, sessionScope, replyMode, replyForwardMode and replySignature for /ai vs @self', async () => {
      const fake = fakeClient();
      const runtime = fakeRuntime();
      const service = createService({
        client: fake.client,
        runtime: runtime.runtime,
        mainSession: { id: () => 'ses_main_1' }
      });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      await service.saveConfig({
        agentId: 'codex',
        model: 'gpt-5.4',
        reasoningEffort: 'high',
        workspace: '/work/global',
        contextMessages: 10,
        messageRoute: 'avatar',
        replyMode: 'direct',
        replyForwardMode: 'final_only',
        replySignature: '—— 全局分身',
        wakeCommands: [
          {
            id: 'prefix-ai',
            kind: 'prefix',
            token: '/ai',
            enabled: true,
            contextMessages: 4,
            messageRoute: 'main',
            replyMode: 'quote',
            replyForwardMode: 'final_only',
            replySignature: '—— 重活模式'
          },
          {
            id: 'mention-self',
            kind: 'mention',
            token: '@self',
            enabled: true,
            agentId: 'claude',
            model: 'claude-sonnet-4-6',
            contextMessages: 2,
            messageRoute: 'avatar',
            sessionScope: 'message',
            replyMode: 'thread',
            replyForwardMode: 'all',
            replySignature: ''
          }
        ]
      });

      fake.historyMessages.push(
        message({ messageId: 'om_h1', fromId: '100', chatId: 'oc_group', chatType: 2, position: 1, content: '历史消息一' }),
        message({ messageId: 'om_h2', fromId: '100', chatId: 'oc_group', chatType: 2, position: 2, content: '历史消息二' }),
        message({ messageId: 'om_h3', fromId: '100', chatId: 'oc_group', chatType: 2, position: 3, content: '历史消息三' }),
        message({ messageId: 'om_h4', fromId: '100', chatId: 'oc_group', chatType: 2, position: 4, content: '历史消息四' })
      );

      // 1) Trigger via /ai -> routes to main session, 4 ctx msgs, quote reply, custom signature, wakeCommandId=prefix-ai
      const aiMsg = message({
        messageId: 'om_ai_1',
        fromId: '42',
        chatId: 'oc_group',
        chatType: 2,
        position: 5,
        content: '/ai 帮我深度分析架构'
      });
      fake.historyMessages.push(aiMsg);
      await fake.emit(aiMsg);

      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
      expect(runtime.dispatched[0]).toMatchObject({
        sessionId: 'ses_main_1',
        prompt: '帮我深度分析架构',
        origin: 'lark-avatar:prefix-ai'
      });
      expect(runtime.dispatched[0]?.agentPrompt).toContain('唤醒指令：/ai（wakeCommandId=prefix-ai，token=/ai）');
      expect(runtime.dispatched[0]?.agentPrompt).toContain('执行配置：Agent=codex，Model=gpt-5.4');
      expect(runtime.dispatched[0]?.agentPrompt).toContain('最近 4 条文字消息');
      expect(fake.sent[0]).toMatchObject({
        chatId: 'oc_group',
        rootId: 'om_ai_1',
        quote: true,
        markdown: true,
        quoteFooter: '—— 重活模式'
      });

      // 2) Trigger via @self -> claude/sonnet, no codex effort leak, 2 ctx msgs, isolated avatar session (sessionScope='message'), thread reply, empty signature
      const atMsg1 = message({
        messageId: 'om_at_1',
        fromId: '42',
        chatId: 'oc_group',
        chatType: 2,
        position: 6,
        atMe: true,
        atUserIds: ['42'],
        content: '@我 简短回答一下'
      });
      fake.historyMessages.push(atMsg1);
      await fake.emit(atMsg1);

      await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
      expect(runtime.started[0]).toMatchObject({
        agentId: 'claude',
        cwd: '/work/global',
        model: 'claude-sonnet-4-6',
        source: 'lark-avatar'
      });
      expect(runtime.started[0]?.reasoningEffort).toBeUndefined();
      expect(runtime.started[0]?.sourceId).toContain('lark:oc_group:msg:om_at_1#');
      expect(runtime.started[0]?.systemPrompt).toContain('唤醒指令：@我（wakeCommandId=mention-self）');
      expect(runtime.dispatched[1]).toMatchObject({
        sessionId: 'ses_1',
        prompt: '简短回答一下',
        origin: 'lark-avatar:mention-self'
      });
      expect(runtime.dispatched[1]?.agentPrompt).toContain('唤醒指令：@我（wakeCommandId=mention-self，token=@self）');
      expect(runtime.dispatched[1]?.agentPrompt).toContain('最近 2 条文字消息');
      expect(fake.sent[1]).toMatchObject({
        chatId: 'oc_group',
        rootId: 'om_at_1'
      });
      expect(fake.sent[1]?.quote).toBeUndefined();
      // Explicit replySignature: '' suppresses global signature
      expect(fake.sent[1]?.text).toBe('第一段，第二段');

      // 3) Second @self message opens a brand new session because sessionScope === 'message'
      const atMsg2 = message({
        messageId: 'om_at_2',
        fromId: '42',
        chatId: 'oc_group',
        chatType: 2,
        position: 7,
        atMe: true,
        atUserIds: ['42'],
        content: '@我 第二个问题'
      });
      fake.historyMessages.push(atMsg2);
      await fake.emit(atMsg2);

      await vi.waitFor(() => expect(fake.sent).toHaveLength(3));
      expect(runtime.started).toHaveLength(2);
      expect(runtime.started[1]?.sourceId).toContain('lark:oc_group:msg:om_at_2#');

      // Inbox records carry wakeCommandId metadata
      const inboxItems = service.inbox();
      expect(inboxItems.find(item => item.messageId === 'om_ai_1')?.payload).toMatchObject({
        wakeCommandId: 'prefix-ai',
        wakeCommandKind: 'prefix',
        wakeCommandToken: '/ai',
        effectiveAgentId: 'codex',
        effectiveModel: 'gpt-5.4',
        effectiveMessageRoute: 'main'
      });
      expect(inboxItems.find(item => item.messageId === 'om_at_1')?.payload).toMatchObject({
        wakeCommandId: 'mention-self',
        wakeCommandKind: 'mention',
        wakeCommandToken: '@self',
        effectiveAgentId: 'claude',
        effectiveModel: 'claude-sonnet-4-6',
        effectiveMessageRoute: 'avatar'
      });
    });

    it('supports extensible custom prefix commands, longest-prefix priority, disabled toggles, /fast control command, and still blocks non-self senders', async () => {
      const fake = fakeClient();
      const runtime = fakeRuntime();
      let fastModeFlag = false;
      const extendedRuntime: LarkAvatarRuntime = {
        ...runtime.runtime,
        async getSession(id) {
          const base = await runtime.runtime.getSession(id);
          return base ? { ...base, agentId: 'codex', model: 'gpt-5.4', fastMode: fastModeFlag } : undefined;
        },
        async setFastMode(id, enabled) {
          fastModeFlag = enabled;
          return { id, agentId: 'codex', model: 'gpt-5.4', fastMode: enabled };
        },
        async getFastModeStatus(id) {
          return {
            sessionId: id,
            agentId: 'codex',
            model: 'gpt-5.4',
            enabled: fastModeFlag,
            supported: true,
            availability: 'available',
            source: 'session_config_option',
            effective: fastModeFlag
          };
        }
      };
      const service = createService({ client: fake.client, runtime: extendedRuntime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      await service.saveConfig({
        agentId: 'codex',
        model: 'gpt-5.4',
        wakeCommands: [
          { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, replySignature: '—— AI' },
          { id: 'prefix-ai-fast', kind: 'prefix', token: '/ai-fast', enabled: true, model: 'gpt-5-mini', replySignature: '—— FAST' },
          { id: 'mention-self', kind: 'mention', token: '@self', enabled: false }
        ]
      });

      // 1) Longest prefix wins (/ai-fast beats /ai even with atMe=true)
      await fake.emit(message({
        messageId: 'om_prio_1',
        fromId: '42',
        chatId: 'oc_group',
        chatType: 2,
        atMe: true,
        atUserIds: ['42'],
        content: '/ai-fast 查一下状态'
      }));
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
      expect(runtime.started[0]).toMatchObject({ agentId: 'codex', model: 'gpt-5-mini' });
      expect(runtime.dispatched[0]?.origin).toBe('lark-avatar:prefix-ai-fast');
      expect(fake.sent[0]).toMatchObject({ markdown: true, quoteFooter: '—— FAST' });

      // 2) Disabled @self does not trigger
      await fake.emit(message({
        messageId: 'om_disabled_at',
        fromId: '42',
        chatId: 'oc_group',
        chatType: 2,
        atMe: true,
        atUserIds: ['42'],
        content: '@我 不应该触发'
      }));
      // 3) Unauthorized non-self sender is still blocked even with valid prefix
      await fake.emit(message({
        messageId: 'om_other_sender',
        fromId: '999',
        chatId: 'oc_group',
        chatType: 2,
        content: '/ai-fast 别人不能触发'
      }));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(fake.sent).toHaveLength(1);

      // 4) /ai /fast on control subcommand is still intercepted before prompt dispatch
      await fake.emit(message({
        messageId: 'om_fast_ctrl',
        fromId: '42',
        chatId: 'oc_group',
        chatType: 2,
        content: '/ai /fast on'
      }));
      await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
      expect(fastModeFlag).toBe(true);
      expect(runtime.dispatched).toHaveLength(1); // Not dispatched as a normal LLM turn!
      expect(fake.sent[1]).toMatchObject({ markdown: true, quoteFooter: '—— AI' });
    });

    it('stops triggering deleted built-in /ai and @self while dispatching only user custom rules (#171)', async () => {
      const fake = fakeClient();
      const runtime = fakeRuntime();
      const service = createService({ client: fake.client, runtime: runtime.runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      await service.saveConfig({
        wakeCommands: [
          {
            id: 'prefix-ask',
            kind: 'prefix',
            token: '/ask',
            label: '快捷问答',
            enabled: true,
            agentId: 'claude',
            model: 'claude-haiku-4-5',
            contextMessages: 5,
            messageRoute: 'avatar',
            sessionScope: 'thread',
            replyMode: 'quote',
            replyForwardMode: 'final_only',
            replySignature: '—— ASK'
          }
        ]
      });

      // Deleted /ai and @self do NOT trigger
      await fake.emit(message({ messageId: 'om_del_ai', fromId: '42', chatId: 'oc_group', chatType: 2, content: '/ai 不应触发' }));
      await fake.emit(message({ messageId: 'om_del_at', fromId: '42', chatId: 'oc_group', chatType: 2, atMe: true, atUserIds: ['42'], content: '@我 不应触发' }));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(fake.sent).toHaveLength(0);

      // Custom /ask triggers with its own concrete settings
      await fake.emit(message({ messageId: 'om_ask_1', fromId: '42', chatId: 'oc_group', chatType: 2, content: '/ask 今天发布什么' }));
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
      expect(runtime.started[0]).toMatchObject({ agentId: 'claude', model: 'claude-haiku-4-5' });
      expect(runtime.dispatched[0]?.origin).toBe('lark-avatar:prefix-ask');
      expect(fake.sent[0]).toMatchObject({ markdown: true, quoteFooter: '—— ASK' });
    });
  });

  describe('rich text Markdown rendering, HTTP 400 fallback, streaming flush, topic chatMode 2/3 & deleteReaction (#188)', () => {
    it('falls back to plain text on confirmed HTTP 400 rejection without replaying on 5xx or network errors', async () => {
      const calls: Array<{ text: string; markdown?: boolean; quoteFooter?: string }> = [];
      let failMode: 'http400' | 'http502' | 'network' | 'none' = 'http400';
      const fake = fakeClient();
      fake.client.sendText = async input => {
        calls.push({ text: input.text, markdown: input.markdown, quoteFooter: input.quoteFooter });
        if (failMode === 'http400' && input.markdown) {
          throw new LarkProtocolError('LARK_GATEWAY_HTTP', '飞书网关请求失败：HTTP 400：unmarshal failed', 400);
        }
        if (failMode === 'http502') {
          throw new LarkProtocolError('LARK_GATEWAY_HTTP', '飞书网关请求失败：HTTP 502：bad gateway', 502);
        }
        if (failMode === 'network') {
          throw new TypeError('fetch failed');
        }
        return { messageId: `om_fb_${calls.length}` };
      };
      const service = createService({ client: fake.client });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service.saveConfig({ replySignature: '—— AI 替身' });

      // 1) HTTP 400 确认拒绝 -> 自动降级纯文本（markdown: false, quoteFooter: undefined）并保留署名
      await fake.emit({ messageId: 'om_fb_400', fromId: '42', chatId: 'oc_group', chatType: 2, content: '/ai 触发 400 降级' });
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      expect(calls[0]).toEqual({ text: '第一段，第二段', markdown: true, quoteFooter: '—— AI 替身' });
      expect(calls[1]).toEqual({ text: '第一段，第二段\n\n—— AI 替身', markdown: false, quoteFooter: undefined });
      expect(service.drafts('sent').some(d => d.sentMessageId === 'om_fb_2')).toBe(true);

      // 2) HTTP 502（结果不确定）-> 绝不盲目重放
      calls.length = 0;
      failMode = 'http502';
      await fake.emit({ messageId: 'om_fb_502', fromId: '42', chatId: 'oc_group', chatType: 2, content: '/ai 触发 502' });
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(calls).toHaveLength(1);
      expect(service.drafts('failed').length).toBeGreaterThanOrEqual(1);

      // 3) 网络异常（结果不确定）-> 绝不盲目重放
      calls.length = 0;
      failMode = 'network';
      await fake.emit({ messageId: 'om_fb_net', fromId: '42', chatId: 'oc_group', chatType: 2, content: '/ai 触发网络抖动' });
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(calls).toHaveLength(1);
    });

    it('holds back unclosed Markdown blocks on timed flush in replyForwardMode=all and flushes them once closed', async () => {
      const fake = fakeClient();
      const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
      const dispatched: Array<{ sessionId: string; taskId: string }> = [];
      let seq = 0;
      const runtime: LarkAvatarRuntime = {
        async getSession(id) { return { id }; },
        async start() { return { id: 'ses_stream_md' }; },
        async dispatch(id) {
          const taskId = `task_stream_${++seq}`;
          dispatched.push({ sessionId: id, taskId });
          return { id: taskId, status: 'queued' };
        },
        subscribe(id, listener) {
          const set = listeners.get(id) ?? new Set();
          set.add(listener);
          listeners.set(id, set);
          return () => set.delete(listener);
        },
        async getTasks() { return []; }
      };
      const emit = (sessionId: string, type: AgentEvent['type'], data: unknown) => {
        seq += 1;
        const event: AgentEvent = { id: `ev_${seq}`, sessionId, sequence: seq, type, timestamp: new Date().toISOString(), data };
        for (const listener of listeners.get(sessionId) ?? []) listener(event);
      };

      const service = createService({ client: fake.client, runtime });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');
      await service.saveConfig({ replyForwardMode: 'all' });

      await fake.emit({ messageId: 'om_stream_md', fromId: '42', chatId: 'oc_group', chatType: 2, content: '/ai 写一段代码' });
      await vi.waitFor(() => expect(dispatched).toHaveLength(1));
      const { sessionId, taskId } = dispatched[0]!;

      emit(sessionId, 'task', { task: { id: taskId, status: 'running' } });
      emit(sessionId, 'text', { text: '第一段说明。\n\n```ts\nconst x = 1;\n' });

      // 等待超过 textFlushMs (800ms)：已完成的第一段发出，但未闭合的代码围栏保留在缓冲区
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1), { timeout: 2500 });
      expect(fake.sent[0]?.text).toBe('第一段说明。');

      // 补齐闭合围栏并完成任务 -> 完整代码块随后完整发出
      emit(sessionId, 'text', { text: 'console.log(x);\n```\n' });
      emit(sessionId, 'task', { task: { id: taskId, status: 'completed' } });
      await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
      expect(fake.sent[1]?.text).toBe('```ts\nconst x = 1;\nconsole.log(x);\n```');
    });

    it('classifies GROUP (type=2) + chatMode 2/3 as topic across inbound, availableChats, replies and drafts', async () => {
      const fake = fakeClient();
      fake.availableChats.push(
        { id: 'oc_thread_v1', name: '话题群模式2', type: 2, chatMode: 2, userCount: 5, memberCount: 5, lastMessagePosition: 10, avatarUrl: '', updateTime: Date.parse('2026-01-01T00:00:00.000Z') },
        { id: 'oc_thread_v2', name: '话题群模式3', type: 2, chatMode: 3, userCount: 5, memberCount: 5, lastMessagePosition: 10, avatarUrl: '', updateTime: Date.parse('2026-01-01T00:00:00.000Z') }
      );
      fake.client.lookup = async (chatIds, userIds) => ({
        chats: new Map(chatIds.map(id => [id, {
          id,
          name: id === 'oc_thread_v1' ? '话题群模式2' : id === 'oc_thread_v2' ? '话题群模式3' : '测试群',
          type: 2,
          chatMode: id === 'oc_thread_v1' ? 2 : id === 'oc_thread_v2' ? 3 : 1,
          userCount: 5,
          memberCount: 5,
          lastMessagePosition: 10,
          avatarUrl: ''
        }])),
        chatters: new Map(userIds.map(id => [id, { id, name: id === '42' ? '我' : '同事', avatarUrl: '', email: '' }]))
      });

      const service = createService({ client: fake.client });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      // 1) availableChats 正确识别为 topic
      const chats = await service.availableChats();
      expect(chats.find(c => c.id === 'oc_thread_v1')?.type).toBe('topic');
      expect(chats.find(c => c.id === 'oc_thread_v2')?.type).toBe('topic');

      // 2) 入站消息在 type=2 + chatMode=3 群中被归类为 topic 且回复携带 threadChat: true
      await fake.emit({
        messageId: 'om_tv2_msg',
        fromId: '42',
        chatId: 'oc_thread_v2',
        chatType: 2,
        rootId: 'om_tv2_root',
        position: 5,
        content: '/ai 话题群V2测试'
      });
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
      expect(fake.sent[0]).toMatchObject({
        chatId: 'oc_thread_v2',
        rootId: 'om_tv2_root',
        threadChat: true,
        markdown: true
      });
      const inboxItem = service.inbox().find(item => item.messageId === 'om_tv2_msg');
      expect(inboxItem?.chatType).toBe('topic');
      expect(inboxItem?.payload.chatMode).toBe(3);

      // 3) 手动草稿仅传 target + replyRootId（无 itemId），发送时也能依据 chatMode=2 自动补齐 threadChat: true
      const draft = await service.createDraft({
        target: 'oc_thread_v1',
        replyRootId: 'om_tv1_root',
        body: '话题草稿回复'
      });
      await service.sendDraft(draft.id);
      expect(fake.sent[1]).toMatchObject({
        chatId: 'oc_thread_v1',
        rootId: 'om_tv1_root',
        threadChat: true
      });
    });

    it('supports service.deleteReaction while preserving v0.4.47 OnIt ack and self-reaction echo suppression', async () => {
      const fake = fakeClient();
      const deleted: Array<{ messageId: string; type: string }> = [];
      fake.client.react = async (messageId, type) => {
        fake.reacted.push({ messageId, type });
        return { count: 1 };
      };
      fake.client.deleteReaction = async (messageId, type) => {
        deleted.push({ messageId, type });
        return { count: 0 };
      };
      const service = createService({ client: fake.client });
      await service.connectWithCookie('session=session-1; passport_web_did=device-1');

      // 触发消息默认贴固定 OnIt
      await fake.emit({
        messageId: 'om_ack_del_1',
        fromId: '42',
        chatId: 'oc_group',
        chatType: 2,
        content: '/ai 测撤回表情'
      });
      await vi.waitFor(() => expect(fake.reacted).toEqual([{ messageId: 'om_ack_del_1', type: 'OnIt' }]));

      // 撤回 OnIt 走 CMD_DELETE_REACTION
      await expect(service.deleteReaction('om_ack_del_1', 'onit')).resolves.toEqual({ count: 0 });
      expect(deleted).toEqual([{ messageId: 'om_ack_del_1', type: 'OnIt' }]);

      // 非法表情参数返回 400
      await expect(service.deleteReaction('om_ack_del_1', '不合法表情')).rejects.toMatchObject({
        code: 'INVALID_REACTION_EMOJI',
        statusCode: 400
      });
    });
  });
});
