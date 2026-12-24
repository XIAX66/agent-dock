import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerLarkAvatarRoutes } from './routes.js';
import { LarkAvatarCardError, type LarkAvatarCardBridge } from './card.js';
import { LarkAvatarService } from './service.js';
import { LarkAvatarStore } from './store.js';
import { LarkProtocolError, type LarkAvailableChat, type LarkProtocolClientLike } from './protocol/client.js';

const stores: LarkAvatarStore[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

const json = (value: unknown) => new Response(JSON.stringify(value), {
  status: 200,
  headers: { 'content-type': 'application/json' }
});

const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes('/accounts/qrlogin/init')) {
    return new Response(JSON.stringify({ code: 0, data: { step_info: { token: 'qr-token' } } }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-flow-key': 'flow-1' }
    });
  }
  if (url.includes('/suite/passport/frontier_ticket/')) return json({ ticket: 'ticket-1' });
  if (url.includes('/accounts/web/user')) return json({ data: { user: { id: 42, name: '测试用户' } } });
  if (url.includes('/messenger/')) return new Response('appKey: "app-key" teaAppId: "161471"', { status: 200 });
  if (url.includes('/accounts/csrf')) return new Response('', { status: 200 });
  throw new Error(`unexpected URL: ${url}`);
});

const makeClient = (input: {
  chats?: LarkAvailableChat[];
  history?: Array<{
    messageId: string;
    chatId: string;
    fromId: string;
    type: number;
    chatType: number;
    content: string;
    createTime: number;
    position: number;
    rootId: string;
    parentId: string;
    threadId: string;
    raw: Record<string, unknown>;
  }>;
  nonNumericChatAlias?: string;
  uploadError?: Error;
  forwardError?: Error;
} = {}) => {
  const sent: Array<Parameters<LarkProtocolClientLike['sendText']>[0]> = [];
  const uploadedImages: Array<{ fileName: string; mimeType: string; size: number }> = [];
  const uploadedFiles: Array<{ fileName: string; mimeType: string; size: number }> = [];
  const sentImages: Array<Parameters<NonNullable<LarkProtocolClientLike['sendImage']>>[0]> = [];
  const sentFiles: Array<Parameters<NonNullable<LarkProtocolClientLike['sendFile']>>[0]> = [];
  const forwarded: Array<Parameters<NonNullable<LarkProtocolClientLike['forwardMessage']>>[0]> = [];
  const client: LarkProtocolClientLike = {
    start(handlers) { handlers.onStatus({ state: 'connected' }); },
    stop() {},
    reconnect() {},
    async sendText(body) {
      sent.push(body);
      return { messageId: 'om_sent' };
    },
    async uploadImage(body) {
      if (input.uploadError) throw input.uploadError;
      uploadedImages.push({ fileName: body.fileName, mimeType: body.mimeType, size: body.bytes.byteLength });
      return { imageKey: `img_v3_mock_${uploadedImages.length}` };
    },
    async uploadFile(body) {
      if (input.uploadError) throw input.uploadError;
      uploadedFiles.push({ fileName: body.fileName, mimeType: body.mimeType, size: body.bytes.byteLength });
      return {
        fileKey: `file_v3_mock_${uploadedFiles.length}`,
        fileName: body.fileName,
        fileSize: body.bytes.byteLength,
        fileMime: body.mimeType
      };
    },
    async sendImage(body) {
      sentImages.push(body);
      return { messageId: `om_img_${sentImages.length}` };
    },
    async sendFile(body) {
      sentFiles.push(body);
      return { messageId: `om_file_${sentFiles.length}` };
    },
    async forwardMessage(body) {
      if (input.forwardError) throw input.forwardError;
      forwarded.push(body);
      return {
        messageId: `om_card_${forwarded.length}`,
        ...(body.threadId ? { threadId: body.threadId } : {})
      };
    },
    async messagesByIds(ids) {
      return (input.history ?? [])
        .filter(item => ids.includes(item.messageId))
        .map(item => ({ ...item, cid: '', atUserIds: [], atMe: false }));
    },
    async lookup(chatIds, userIds) {
      return {
        chats: new Map(chatIds.map(id => {
          const matched = input.chats?.find(chat => chat.id === id);
          return [id, {
            id: input.nonNumericChatAlias === id ? 'oc_non_numeric' : id,
            name: matched?.name || (id === 'oc_group' ? '测试群' : ''),
            type: matched?.type ?? 2,
            chatMode: matched?.chatMode ?? 1,
            userCount: matched?.userCount ?? 2,
            memberCount: matched?.memberCount ?? 2,
            lastMessagePosition: matched?.lastMessagePosition ?? 10
          }];
        })),
        chatters: new Map(userIds.map(id => [id, {
          id,
          name: id === '42' ? '张三' : id,
          email: ''
        }]))
      };
    },
    async listChats() { return input.chats ?? []; },
    async history(chatId) {
      return (input.history ?? [])
        .filter(item => item.chatId === chatId)
        .map(item => ({ ...item, cid: '', atUserIds: [], atMe: false }));
    }
  };
  return { client, sent, uploadedImages, uploadedFiles, sentImages, sentFiles, forwarded };
};

const buildApp = async (
  client: LarkProtocolClientLike = makeClient().client,
  options: {
    allowReactionTest?: boolean;
    allowMessageTest?: boolean;
    mediaLimits?: { imageBytes?: number; audioBytes?: number; fileBytes?: number };
    cardBridge?: LarkAvatarCardBridge;
  } = {}
) => {
  const store = new LarkAvatarStore(':memory:');
  stores.push(store);
  const service = new LarkAvatarService({
    databaseUrl: ':memory:',
    store,
    runtime: {
      async getSession() { return undefined; },
      async start() { return { id: 'ses_test' }; },
      async dispatch(id) { return { id, status: 'queued' }; }
    },
    clock: () => new Date('2026-01-01T00:00:00.000Z'),
    fetcher: fetcher as unknown as typeof fetch,
    clientFactory: () => client,
    ...(options.mediaLimits ? { mediaLimits: options.mediaLimits } : {}),
    ...(options.cardBridge ? { cardBridge: options.cardBridge } : {}),
    cardStageLookup: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 }
  });
  const app = Fastify({ logger: false });
  registerLarkAvatarRoutes(app, service, options);
  return { app, service };
};

describe('Lark avatar routes', () => {
  it('returns status, config and empty lists', async () => {
    const { app } = await buildApp();
    const status = await app.inject({ method: 'GET', url: '/api/lark-avatar/status' });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ configured: false, connected: false, counts: { inbox: 0, action: 0, pendingDrafts: 0 } });
    const inbox = await app.inject({ method: 'GET', url: '/api/lark-avatar/inbox' });
    expect(inbox.statusCode).toBe(200);
    expect(inbox.json()).toEqual([]);
    const drafts = await app.inject({ method: 'GET', url: '/api/lark-avatar/drafts' });
    expect(drafts.statusCode).toBe(200);
    expect(drafts.json()).toEqual([]);
    const chats = await app.inject({ method: 'GET', url: '/api/lark-avatar/chats' });
    expect(chats.statusCode).toBe(200);
    expect(chats.json()).toEqual([]);
  });

  it('validates draft creation', async () => {
    const { app } = await buildApp();
    const response = await app.inject({ method: 'POST', url: '/api/lark-avatar/drafts', payload: { target: '', body: '' } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('INVALID_DRAFT');
  });

  it('saves listening rules without returning cookies or app credentials', async () => {
    const { app } = await buildApp();
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        region: 'feishu', triggerPrefix: '!ai', contextMessages: 6, listenChats: ['oc_1'],
        reactionTriggerEnabled: true, reactionTriggerEmoji: '👍', reactionTriggerRoute: 'main', reactionTriggerIgnoreBots: false,
        agentId: 'claude', model: 'opus', reasoningEffort: 'high', workspace: '/tmp/avatar-work'
      }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().config).toMatchObject({
      region: 'feishu', triggerPrefix: '!ai', contextMessages: 6, listenChats: ['oc_1'],
      reactionTriggerEnabled: true, reactionTriggerEmoji: 'THUMBSUP', reactionTriggerRoute: 'main', reactionTriggerIgnoreBots: false,
      agentId: 'claude', model: 'opus', reasoningEffort: 'high', workspace: '/tmp/avatar-work'
    });
    expect(saved.body).not.toContain('appSecret');
    expect(saved.body).not.toContain('cookies');
  });

  it('preserves trae agentId and agent settings when updating topic configuration via PUT /api/lark-avatar/config', async () => {
    const { app } = await buildApp();
    const initial = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        agentId: 'trae',
        model: 'glm-4',
        reasoningEffort: 'medium',
        workspace: '/tmp/trae-work',
        replyInTopic: true,
        replyMode: 'direct'
      }
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().config.agentId).toBe('trae');

    const updatedTopic = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        replyInTopic: false,
        replyMode: 'thread'
      }
    });
    expect(updatedTopic.statusCode).toBe(200);
    expect(updatedTopic.json().config).toMatchObject({
      agentId: 'trae',
      model: 'glm-4',
      reasoningEffort: 'medium',
      workspace: '/tmp/trae-work',
      replyInTopic: false,
      replyMode: 'thread'
    });

    const updatedWithBlankAgent = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        replyMode: 'quote',
        agentId: ''
      }
    });
    expect(updatedWithBlankAgent.statusCode).toBe(200);
    expect(updatedWithBlankAgent.json().config).toMatchObject({
      agentId: 'trae',
      model: 'glm-4',
      reasoningEffort: 'medium',
      workspace: '/tmp/trae-work',
      replyInTopic: false,
      replyMode: 'quote'
    });

    const fetched = await app.inject({ method: 'GET', url: '/api/lark-avatar/config' });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().config.agentId).toBe('trae');
  });

  it('rejects invalid reaction settings and lists recent reaction triggers', async () => {
    const { app } = await buildApp();
    const badEmoji = await app.inject({
      method: 'PUT', url: '/api/lark-avatar/config', payload: { reactionTriggerEmoji: '两个表情' }
    });
    expect(badEmoji.statusCode).toBe(400);
    expect(badEmoji.json().error.code).toBe('INVALID_REACTION_EMOJI');

    const badRoute = await app.inject({
      method: 'PUT', url: '/api/lark-avatar/config', payload: { reactionTriggerRoute: 'somewhere' }
    });
    expect(badRoute.statusCode).toBe(400);
    expect(badRoute.json().error.code).toBe('INVALID_REACTION_ROUTE');

    const badReplyMode = await app.inject({
      method: 'PUT', url: '/api/lark-avatar/config', payload: { reactionReplyMode: 'dm' }
    });
    expect(badReplyMode.statusCode).toBe(400);
    expect(badReplyMode.json().error.code).toBe('INVALID_REACTION_REPLY_MODE');

    const triggers = await app.inject({ method: 'GET', url: '/api/lark-avatar/reaction-triggers' });
    expect(triggers.statusCode).toBe(200);
    expect(triggers.json()).toEqual([]);
  });

  it('gates fake reaction injection to sandboxes and exposes diagnostics', async () => {
    const { app } = await buildApp();
    const hidden = await app.inject({ method: 'POST', url: '/api/lark-avatar/reaction-test', payload: { messageId: 'om_1', emojiType: 'THUMBSUP' } });
    expect(hidden.statusCode).toBe(404);
    const diagnostics = await app.inject({ method: 'GET', url: '/api/lark-avatar/reaction-diagnostics' });
    expect(diagnostics.statusCode).toBe(200);
    expect(diagnostics.json()).toEqual({ triggers: [], avatarReady: false, avatarState: 'disconnected' });
  });

  it('persists and validates reaction bot binding, target scope, multi-bot mode and session scope (#102/#103/#104)', async () => {
    const { app } = await buildApp();
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        reactionTriggerEnabled: true,
        reactionTriggerEmoji: 'THUMBSUP',
        reactionTriggerRoute: 'independent',
        reactionTriggerBotAppIds: ['cli_bot_a', 'cli_bot_b', 'cli_bot_a'],
        reactionTriggerTargetScope: 'own_bot_messages',
        reactionTriggerDirected: false,
        reactionTriggerMultiBotMode: 'first',
        reactionSessionScope: 'thread'
      }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().config).toMatchObject({
      reactionTriggerBotAppIds: ['cli_bot_a', 'cli_bot_b'],
      reactionTriggerTargetScope: 'own_bot_messages',
      reactionTriggerDirected: false,
      reactionTriggerMultiBotMode: 'first',
      reactionSessionScope: 'thread'
    });

    const aliasSaved = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { reactionTriggerBotAppId: 'cli_single' }
    });
    expect(aliasSaved.statusCode).toBe(200);
    expect(aliasSaved.json().config.reactionTriggerBotAppIds).toEqual(['cli_single']);

    const badScope = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { reactionSessionScope: 'invalid' }
    });
    expect(badScope.statusCode).toBe(400);
    expect(badScope.json().error.code).toBe('INVALID_REACTION_SESSION_SCOPE');

    const badTarget = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { reactionTriggerTargetScope: 'invalid' }
    });
    expect(badTarget.statusCode).toBe(400);
    expect(badTarget.json().error.code).toBe('INVALID_REACTION_TARGET_SCOPE');
  });

  it('injects a fake reaction, then resolves the ask card route', async () => {
    const { app, service } = await buildApp(makeClient().client, { allowReactionTest: true });
    await service.saveConfig({
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'THUMBSUP',
      reactionTriggerRoute: 'ask',
      listening: true
    });
    const injected = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/reaction-test',
      payload: {
        messageId: 'om_fake', emojiType: 'THUMBSUP', operatorId: 'ou_me',
        operatorType: 'user', actionTime: '1000', chatId: 'oc_test', content: '把发布说明整理一下'
      }
    });
    expect(injected.statusCode).toBe(200);
    expect(injected.json()).toMatchObject({ ok: true, action: 'awaiting_route' });
    expect(injected.json().diagnostics.lastEvent).toMatchObject({ outcome: 'awaiting_route:ask', chatId: 'oc_test' });
    const trigger = injected.json().diagnostics.triggers[0];
    expect(trigger).toMatchObject({ state: 'awaiting_route', emoji: 'THUMBSUP', messageId: 'om_fake' });

    const routed = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/reaction-route-test',
      payload: { triggerId: trigger.key, route: 'independent', operatorId: 'ou_me' }
    });
    expect(routed.statusCode).toBe(200);
    expect(routed.json()).toMatchObject({ type: 'success', content: '已单独处理' });
    expect(routed.json().diagnostics.lastEvent).toMatchObject({ outcome: 'route:independent', sessionId: 'ses_test' });
  });

  it('validates and persists pause and resume requests', async () => {
    const { app } = await buildApp();
    const invalid = await app.inject({ method: 'PUT', url: '/api/lark-avatar/listening', payload: { enabled: 'yes' } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_LISTENING_STATE');

    await app.inject({ method: 'PUT', url: '/api/lark-avatar/config', payload: { region: 'feishu' } });
    const paused = await app.inject({ method: 'PUT', url: '/api/lark-avatar/listening', payload: { enabled: false } });
    expect(paused.statusCode).toBe(200);
    expect(paused.json()).toEqual({ ok: true, listening: false });
    expect((await app.inject({ method: 'GET', url: '/api/lark-avatar/status' })).json()).toMatchObject({
      configured: false,
      connected: false,
      listening: false
    });

    const resumed = await app.inject({ method: 'PUT', url: '/api/lark-avatar/listening', payload: { enabled: true } });
    expect(resumed.statusCode).toBe(409);
    expect(resumed.json().error.code).toBe('LARK_NOT_CONNECTED');
  });

  it('starts a QR login and returns the QR content without credentials', async () => {
    const { app } = await buildApp();
    const started = await app.inject({ method: 'POST', url: '/api/lark-avatar/login/qr', payload: { region: 'feishu' } });
    expect(started.statusCode).toBe(200);
    expect(started.json()).toMatchObject({ state: 'waiting', region: 'feishu' });
    expect(started.json().qrContent).toContain('qr-token');
    const status = await app.inject({ method: 'GET', url: '/api/lark-avatar/login/status' });
    expect(status.json()).toMatchObject({ state: 'waiting', region: 'feishu' });
  });

  it('imports a cookie through the advanced fallback', async () => {
    const { app } = await buildApp();
    const imported = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/login/cookie',
      payload: { cookie: 'session=session-1; passport_web_did=device-1', region: 'feishu' }
    });
    expect(imported.statusCode).toBe(200);
    expect(imported.json()).toMatchObject({ connected: true, account: { userId: '42' } });
    expect(imported.body).not.toContain('session-1');
  });

  describe('POST /api/lark-avatar/send', () => {
    const login = (app: Awaited<ReturnType<typeof buildApp>>['app']) => app.inject({
      method: 'POST',
      url: '/api/lark-avatar/login/cookie',
      payload: { cookie: 'session=session-1; passport_web_did=device-1', region: 'feishu' }
    });

    it('resolves chat, reply target and mentions, then sends through the web gateway', async () => {
      const fake = makeClient();
      const { app } = await buildApp(fake.client);
      const logged = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/login/cookie',
        payload: { cookie: 'session=abc; swp_csrf_token=csrf; passport_web_did=did', region: 'feishu' }
      });
      expect(logged.statusCode).toBe(200);

      const response = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', text: '@张三 收到', replyTo: '555', at: ['42'] }
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        ok: true,
        messageId: 'om_sent',
        chatId: '900001',
        rootId: '555',
        mentions: [{ userId: '42', name: '张三' }]
      });
      expect(fake.sent).toEqual([{
        chatId: '900001',
        text: '@张三 收到',
        mentions: [{ userId: '42', content: '张三' }],
        rootId: '555',
        quote: true
      }]);
    });

    it('replies inside the thread when inThread is true', async () => {
      const fake = makeClient();
      const { app } = await buildApp(fake.client);
      const logged = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/login/cookie',
        payload: { cookie: 'session=abc; swp_csrf_token=csrf; passport_web_did=did', region: 'feishu' }
      });
      expect(logged.statusCode).toBe(200);

      const response = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', text: '收到', replyTo: '555', inThread: true }
      });

      expect(response.statusCode).toBe(200);
      expect(fake.sent[0]).toEqual({ chatId: '900001', text: '收到', rootId: '555' });
    });

    it('accepts 19-digit chat, root and user ids as strings', async () => {
      const fake = makeClient();
      const { app } = await buildApp(fake.client);
      const logged = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/login/cookie',
        payload: { cookie: 'session=abc; swp_csrf_token=csrf; passport_web_did=did', region: 'feishu' }
      });
      expect(logged.statusCode).toBe(200);
      const chatId = '7246718914305097756';
      const rootId = '7246718914305097758';
      const userId = '7246718914305097757';

      const response = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: chatId, text: `@${userId} 收到`, replyTo: rootId, inThread: true, at: [userId] }
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        ok: true,
        messageId: 'om_sent',
        chatId,
        rootId,
        mentions: [{ userId, name: userId }]
      });
      expect(fake.sent[0]).toMatchObject({ chatId, rootId, mentions: [{ userId, content: userId }] });
    });

    it('maps empty body and malformed fields to 400 INVALID_INPUT', async () => {
      const { app } = await buildApp();
      const empty = await app.inject({ method: 'POST', url: '/api/lark-avatar/send', payload: { chat: '900001', text: '   ' } });
      expect(empty.statusCode).toBe(400);
      expect(empty.json().error.code).toBe('INVALID_INPUT');

      const badAt = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', text: 'hi', at: [42] }
      });
      expect(badAt.statusCode).toBe(400);
      expect(badAt.json().error.code).toBe('INVALID_INPUT');
    });

    it('maps missing login, missing chats, ambiguity and unmappable oc ids to 401/404/409/404', async () => {
      const loggedOut = await buildApp();
      const unauthorized = await loggedOut.app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', text: 'hi' }
      });
      expect(unauthorized.statusCode).toBe(401);
      expect(unauthorized.json().error.code).toBe('NOT_LOGGED_IN');

      const missing = makeClient();
      const missingApp = await buildApp(missing.client);
      await login(missingApp.app);
      const notFound = await missingApp.app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '不存在的群', text: 'hi' }
      });
      expect(notFound.statusCode).toBe(404);
      expect(notFound.json().error.code).toBe('CHAT_NOT_FOUND');

      const ambiguous = makeClient({
        chats: [
          { id: 'oc_a', name: '同名群', type: 2, chatMode: 1, userCount: 2, memberCount: 2, lastMessagePosition: 1, updateTime: 0 },
          { id: 'oc_b', name: '同名群', type: 2, chatMode: 1, userCount: 2, memberCount: 2, lastMessagePosition: 1, updateTime: 0 }
        ]
      });
      const ambiguousApp = await buildApp(ambiguous.client);
      await login(ambiguousApp.app);
      const conflicted = await ambiguousApp.app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '同名群', text: 'hi' }
      });
      expect(conflicted.statusCode).toBe(409);
      expect(conflicted.json().error.code).toBe('CHAT_AMBIGUOUS');
      expect(conflicted.json().error.candidates).toHaveLength(2);

      const nonNumeric = makeClient({ nonNumericChatAlias: 'oc_alias' });
      const nonNumericApp = await buildApp(nonNumeric.client);
      await login(nonNumericApp.app);
      const invalid = await nonNumericApp.app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: 'oc_alias', text: 'hi' }
      });
      expect(invalid.statusCode).toBe(404);
      expect(invalid.json().error.code).toBe('CHAT_NOT_FOUND');
      expect(invalid.json().error.hint).toContain('openChatId');
    });

    it('sends standalone images, files, inline <img> and mixed text+attachments with reply/thread/mentions', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'agent-dock-avatar-routes-'));
      tempDirs.push(dir);
      const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
      const pdfBytes = Uint8Array.from(Buffer.from('%PDF-1.7\nhello\n', 'utf8'));
      const pngPath = join(dir, 'chart.png');
      const pdfPath = join(dir, 'report.pdf');
      await writeFile(pngPath, pngBytes);
      await writeFile(pdfPath, pdfBytes);

      const fake = makeClient();
      const { app } = await buildApp(fake.client);
      await login(app);

      // 1. 单独发图（data URI）+ image_key 透传
      const pngDataUri = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;
      const imageOnly = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', images: [pngDataUri, 'img_v3_passthrough_123'] }
      });
      expect(imageOnly.statusCode).toBe(200);
      expect(imageOnly.json()).toMatchObject({
        ok: true,
        messageId: 'om_img_1',
        messageIds: ['om_img_1', 'om_img_2'],
        chatId: '900001',
        rootId: null,
        mentions: [],
        attachments: [
          { kind: 'image', key: 'img_v3_mock_1', imageKey: 'img_v3_mock_1', messageId: 'om_img_1', mimeType: 'image/png', uploaded: true },
          { kind: 'image', key: 'img_v3_passthrough_123', imageKey: 'img_v3_passthrough_123', messageId: 'om_img_2', uploaded: false }
        ]
      });
      expect(fake.sent).toHaveLength(0);

      // 2. 图文混排（内联 <img src="./chart.png"/> + files + replyTo + inThread + at）
      const mixed = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: {
          chat: '900001',
          text: '@张三 周报结果 <img src="./chart.png"/> 请查收',
          files: ['./report.pdf'],
          cwd: dir,
          replyTo: '555',
          inThread: true,
          at: ['42']
        }
      });
      expect(mixed.statusCode).toBe(200);
      expect(mixed.json()).toMatchObject({
        ok: true,
        messageId: 'om_sent',
        messageIds: ['om_sent', 'om_img_3', 'om_file_1'],
        chatId: '900001',
        rootId: '555',
        mentions: [{ userId: '42', name: '张三' }],
        attachments: [
          { kind: 'image', key: 'img_v3_mock_2', imageKey: 'img_v3_mock_2', messageId: 'om_img_3', fileName: 'chart.png', mimeType: 'image/png', uploaded: true },
          { kind: 'file', key: 'file_v3_mock_1', fileKey: 'file_v3_mock_1', messageId: 'om_file_1', fileName: 'report.pdf', mimeType: 'application/pdf', size: pdfBytes.byteLength, uploaded: true }
        ]
      });
      expect(fake.sent[0]).toEqual({
        chatId: '900001',
        text: '@张三 周报结果 请查收',
        mentions: [{ userId: '42', content: '张三' }],
        rootId: '555'
      });
      expect(fake.sentImages[2]).toEqual({ chatId: '900001', imageKey: 'img_v3_mock_2', rootId: '555' });
      expect(fake.sentFiles[0]).toEqual({
        chatId: '900001',
        fileKey: 'file_v3_mock_1',
        fileName: 'report.pdf',
        fileSize: pdfBytes.byteLength,
        fileMime: 'application/pdf',
        rootId: '555'
      });
    });

    it('rejects invalid media, oversized attachments and upload errors atomically without sending partial messages', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'agent-dock-avatar-err-'));
      tempDirs.push(dir);
      const svgPath = join(dir, 'icon.svg');
      const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1, 2, 3, 4, 5]);
      const pngPath = join(dir, 'chart.png');
      await writeFile(svgPath, '<svg></svg>');
      await writeFile(pngPath, pngBytes);

      const fake = makeClient();
      const { app } = await buildApp(fake.client, { mediaLimits: { imageBytes: 12, fileBytes: 12 } });
      await login(app);

      // 不支持的图片类型，即使同时传了 text 也不发半截消息
      const badType = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', text: '绝不能先发出去', images: [svgPath] }
      });
      expect(badType.statusCode).toBe(400);
      expect(badType.json().error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
      expect(fake.sent).toHaveLength(0);
      expect(fake.uploadedImages).toHaveLength(0);

      // 缺少本地文件 -> 404
      const missing = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', files: [join(dir, 'nope.pdf')] }
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.code).toBe('MEDIA_NOT_FOUND');

      // 目录 -> 400
      const directory = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', files: [dir] }
      });
      expect(directory.statusCode).toBe(400);
      expect(directory.json().error.code).toBe('MEDIA_IS_DIRECTORY');

      // 超出体积限制 -> 413
      const tooLarge = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', images: [pngPath] }
      });
      expect(tooLarge.statusCode).toBe(413);
      expect(tooLarge.json().error.code).toBe('MEDIA_TOO_LARGE');

      // 上传鉴权失败 -> 401，且不发正文
      const authBroken = makeClient({ uploadError: new LarkProtocolError('LARK_MEDIA_UPLOAD_AUTH', 'cookie 已过期') });
      const authApp = await buildApp(authBroken.client);
      await login(authApp.app);
      const uploadRejected = await authApp.app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', text: '不该发出', images: [pngPath] }
      });
      expect(uploadRejected.statusCode).toBe(401);
      expect(uploadRejected.json().error.code).toBe('LARK_MEDIA_UPLOAD_AUTH');
      expect(authBroken.sent).toHaveLength(0);
    });

    it('sends interactive cards via bridge-and-forward, validates card payloads/flags and returns structured recovery metadata on failure', async () => {
      const cardV2 = {
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: '周报汇总' }, template: 'blue' },
        body: { elements: [{ tag: 'markdown', content: '**全部验收通过**' }] }
      };
      const fake = makeClient({
        chats: [{
          id: '900001',
          openChatId: 'oc_group',
          name: '发布群',
          type: 2,
          chatMode: 1,
          userCount: 5,
          memberCount: 5,
          lastMessagePosition: 10,
          avatarUrl: '',
          updateTime: Date.now()
        }],
        history: [{
          messageId: '7900555',
          chatId: '900001',
          fromId: '42',
          type: 4,
          chatType: 2,
          content: '话题消息',
          createTime: 1_767_225_600,
          position: 3,
          rootId: '7900555',
          parentId: '',
          threadId: '7900777',
          raw: {}
        }]
      });
      const okBridge: LarkAvatarCardBridge = {
        async verifyIdentity() {
          return {
            bot: { appId: 'cli_bridge', name: '桥接机器人', botOpenId: 'ou_bot' },
            targetUser: { receiveId: 'ou_self', receiveIdType: 'open_id', openId: 'ou_self', source: 'allowed_user' },
            matchedBy: 'email'
          };
        },
        async stageCard({ verified }) {
          return {
            openMessageId: 'om_route_staged_1',
            openChatId: 'oc_dm_self',
            webMessageId: '7900101',
            bot: verified.bot,
            targetUser: verified.targetUser
          };
        }
      };

      const { app } = await buildApp(fake.client, { cardBridge: okBridge });
      await login(app);

      // 1) 正常发送 Card JSON 2.0
      const sent = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '发布群', card: cardV2, idempotencyKey: 'route-key-1' }
      });
      expect(sent.statusCode).toBe(200);
      expect(sent.json()).toMatchObject({
        ok: true,
        messageId: 'om_card_1',
        stagedMessageId: '7900101',
        chatId: '900001',
        rootId: null,
        card: {
          delivery: 'bridge_forward',
          schema: '2.0',
          stagedMessageId: '7900101',
          stagedOpenMessageId: 'om_route_staged_1',
          botAppId: 'cli_bridge',
          reusedStaged: false,
          idempotentReplay: false
        }
      });

      // 2) 转发到已有话题
      const topicSent = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '发布群', card: cardV2, replyTo: '7900555', inThread: true }
      });
      expect(topicSent.statusCode).toBe(200);
      expect(topicSent.json()).toMatchObject({
        ok: true,
        messageId: 'om_card_2',
        rootId: '7900777',
        card: { threadId: '7900777' }
      });
      expect(fake.forwarded[1]).toMatchObject({ chatId: '900001', messageId: '7900101', threadId: '7900777' });

      // 3) 非法卡片/不兼容参数 -> 400
      const badFormat = await app.inject({ method: 'POST', url: '/api/lark-avatar/send', payload: { chat: '900001', card: 'not-object' } });
      expect(badFormat.statusCode).toBe(400);
      expect(badFormat.json().error.code).toBe('CARD_INVALID_FORMAT');

      const forwardDisabled = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', card: { ...cardV2, config: { enable_forward: false } } }
      });
      expect(forwardDisabled.statusCode).toBe(400);
      expect(forwardDisabled.json().error.code).toBe('CARD_FORWARD_DISABLED');

      const mixedWithText = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', card: cardV2, text: 'conflict' }
      });
      expect(mixedWithText.statusCode).toBe(400);
      expect(mixedWithText.json().error.code).toBe('CARD_INCOMPATIBLE_OPTIONS');

      const quoteUnsupported = await app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', card: cardV2, replyTo: '7900555' }
      });
      expect(quoteUnsupported.statusCode).toBe(400);
      expect(quoteUnsupported.json().error.code).toBe('CARD_QUOTE_REPLY_UNSUPPORTED');

      // 4) 未配置桥接机器人 -> 409
      const unconfigured = await buildApp(makeClient().client);
      await login(unconfigured.app);
      const noBot = await unconfigured.app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', card: cardV2 }
      });
      expect(noBot.statusCode).toBe(409);
      expect(noBot.json().error.code).toBe('CARD_BRIDGE_NOT_CONFIGURED');

      // 5) 身份不一致 -> 409
      const mismatch = await buildApp(makeClient().client, {
        cardBridge: {
          async verifyIdentity() { throw new LarkAvatarCardError('CARD_IDENTITY_MISMATCH', '身份不一致'); },
          async stageCard() { throw new Error('must not stage'); }
        }
      });
      await login(mismatch.app);
      const mismatchResp = await mismatch.app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '900001', card: cardV2 }
      });
      expect(mismatchResp.statusCode).toBe(409);
      expect(mismatchResp.json().error.code).toBe('CARD_IDENTITY_MISMATCH');

      // 6) 转发失败返回结构化 stagedMessageId，且可由沙箱 message-test 演练重试恢复
      const sandbox = await buildApp(makeClient().client, { allowMessageTest: true });
      const attach = await sandbox.app.inject({
        method: 'POST',
        url: '/api/lark-avatar/message-test',
        payload: { attachOnly: true, cardBridgeMode: 'forward_fail_once' }
      });
      expect(attach.statusCode).toBe(200);

      const firstTry = await sandbox.app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '沙箱群', card: cardV2, idempotencyKey: 'sandbox-retry-1' }
      });
      expect(firstTry.statusCode).toBe(502);
      expect(firstTry.json().error).toMatchObject({
        code: 'CARD_FORWARD_FAILED',
        stagedMessageId: '7900101',
        stagedOpenMessageId: 'om_sandbox_staged_1',
        idempotencyKey: 'sandbox-retry-1'
      });

      const secondTry = await sandbox.app.inject({
        method: 'POST',
        url: '/api/lark-avatar/send',
        payload: { chat: '沙箱群', card: cardV2, idempotencyKey: 'sandbox-retry-1' }
      });
      expect(secondTry.statusCode).toBe(200);
      expect(secondTry.json()).toMatchObject({
        ok: true,
        stagedMessageId: '7900101',
        card: { reusedStaged: true, idempotentReplay: false }
      });
    });
  });

  it('persists retention config, exposes over-threshold status, supports unlimited inbox query and cleanup endpoint', async () => {
    const { app, service } = await buildApp();

    // 默认配置与状态
    const initial = await app.inject({ method: 'GET', url: '/api/lark-avatar/status' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().retention).toEqual({
      inboxMaxItems: 60,
      inboxCleanupWarnThreshold: 200,
      inboxCount: 0,
      shouldWarnCleanup: false
    });

    // 非法保留参数返回 400
    const badMax = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { inboxMaxItems: -5 }
    });
    expect(badMax.statusCode).toBe(400);
    expect(badMax.json().error.code).toBe('INVALID_INBOX_MAX_ITEMS');

    const badThreshold = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { inboxCleanupWarnThreshold: 1.5 }
    });
    expect(badThreshold.statusCode).toBe(400);
    expect(badThreshold.json().error.code).toBe('INVALID_CLEANUP_WARN_THRESHOLD');

    // 保存为 0 不限制、阈值 65
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { inboxMaxItems: 0, inboxCleanupWarnThreshold: 65 }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().config).toMatchObject({ inboxMaxItems: 0, inboxCleanupWarnThreshold: 65 });

    // 写入 75 条消息（超过旧硬编码 60 与新阈值 65）
    for (let index = 0; index < 75; index++) {
      service.store.upsertInbox({
        id: `item_route_${index}`,
        threadKey: 'lark:oc_group',
        messageId: `om_route_${index}`,
        chatId: 'oc_group',
        chatType: 'group',
        chatName: '测试群',
        senderId: '42',
        senderName: '张三',
        title: `群消息 ${index}`,
        tier: 'fyi',
        state: 'handled',
        occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        payload: {}
      });
    }

    const overStatus = await app.inject({ method: 'GET', url: '/api/lark-avatar/status' });
    expect(overStatus.json().retention).toEqual({
      inboxMaxItems: 0,
      inboxCleanupWarnThreshold: 65,
      inboxCount: 75,
      shouldWarnCleanup: true
    });

    const allInbox = await app.inject({ method: 'GET', url: '/api/lark-avatar/inbox' });
    expect(allInbox.json()).toHaveLength(75);
    const limitedInbox = await app.inject({ method: 'GET', url: '/api/lark-avatar/inbox?limit=10' });
    expect(limitedInbox.json()).toHaveLength(10);

    // 非法清理参数返回 400
    const badCleanup = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/inbox/cleanup',
      payload: { keepLatest: -1 }
    });
    expect(badCleanup.statusCode).toBe(400);
    expect(badCleanup.json().error.code).toBe('INVALID_CLEANUP_KEEP_LATEST');

    // 保留最近 20 条
    const trimmed = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/inbox/cleanup',
      payload: { keepLatest: 20 }
    });
    expect(trimmed.statusCode).toBe(200);
    expect(trimmed.json()).toEqual({ ok: true, deleted: 55, remaining: 20, keepLatest: 20 });

    const afterTrim = await app.inject({ method: 'GET', url: '/api/lark-avatar/status' });
    expect(afterTrim.json().retention).toMatchObject({ inboxCount: 20, shouldWarnCleanup: false });

    // 清空全部
    const cleared = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/inbox/cleanup',
      payload: { keepLatest: 0 }
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ ok: true, deleted: 20, remaining: 0, keepLatest: 0 });
  });

  it('persists replyForwardMode (all / final_only / none), rejects invalid values, downgrades legacy private_chat and preserves saved agentId', async () => {
    const { app } = await buildApp();

    const initial = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        agentId: 'trae',
        model: 'glm-4',
        inboxMaxItems: 120
      }
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().config).toMatchObject({
      agentId: 'trae',
      model: 'glm-4',
      inboxMaxItems: 120,
      replyForwardMode: 'final_only'
    });

    const invalid = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { replyForwardMode: 'streaming_invalid' }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_REPLY_FORWARD_MODE');

    // 已下线的私密分析路由不再暴露，历史 private_chat 路由平滑降级为 main
    const removedPrivateRoute = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/private-analyze',
      payload: { chatId: 'oc_1' }
    });
    expect(removedPrivateRoute.statusCode).toBe(404);

    const legacyRoute = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { reactionTriggerRoute: 'private_chat' }
    });
    expect(legacyRoute.statusCode).toBe(200);
    expect(legacyRoute.json().config.reactionTriggerRoute).toBe('main');

    for (const mode of ['final_only', 'none', 'all'] as const) {
      const updated = await app.inject({
        method: 'PUT',
        url: '/api/lark-avatar/config',
        payload: { replyForwardMode: mode }
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().config).toMatchObject({
        replyForwardMode: mode,
        agentId: 'trae',
        model: 'glm-4',
        inboxMaxItems: 120
      });

      const fetched = await app.inject({ method: 'GET', url: '/api/lark-avatar/config' });
      expect(fetched.statusCode).toBe(200);
      expect(fetched.json().config.replyForwardMode).toBe(mode);
      expect(fetched.json().config.agentId).toBe('trae');
    }
  });

  it('downloads an image on demand via POST /api/lark-avatar/download-image and maps protocol/validation errors cleanly', async () => {
    const mediaDir = await mkdtemp(join(tmpdir(), 'lark-avatar-route-dl-'));
    tempDirs.push(mediaDir);
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22]);
    const client: LarkProtocolClientLike = {
      start(handlers) { handlers.onStatus({ state: 'connected' }); },
      stop() {},
      reconnect() {},
      async sendText() { return { messageId: 'om_sent' }; },
      async downloadImage(input) {
        if (input.imageKey.includes('..')) {
          throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_INVALID_INPUT', 'imageKey 格式无效');
        }
        if (input.imageKey === 'img_v3_auth_fail') {
          throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_AUTH', '登录态已失效（HTTP 401）');
        }
        if (input.imageKey === 'img_v3_missing') {
          throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_NOT_FOUND', '图片已过期（HTTP 404）');
        }
        if (input.imageKey === 'img_v3_big') {
          throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_TOO_LARGE', '图片过大');
        }
        if (input.imageKey === 'img_v3_html') {
          throw new LarkProtocolError('LARK_MEDIA_DOWNLOAD_UNSUPPORTED', '不是受支持的图片格式');
        }
        return {
          bytes: pngBytes,
          contentType: 'image/png',
          extension: 'png',
          size: pngBytes.byteLength
        };
      }
    };
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);
    const service = new LarkAvatarService({
      databaseUrl: ':memory:',
      runtime: { async getSession() { return undefined; }, async start() { return { id: 'ses_1' }; }, async getTasks() { return []; } },
      store,
      fetcher: fetcher as unknown as typeof fetch,
      clientFactory: () => client,
      mediaDir
    });
    const app = Fastify();
    registerLarkAvatarRoutes(app, service);
    await service.connectWithCookie('session=session-1; passport_web_did=device-1');

    // 缺少必填参数 -> 400
    const badReq = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/download-image',
      payload: { chat: '7246718914305097756', messageId: '7300010' }
    });
    expect(badReq.statusCode).toBe(400);
    expect(badReq.json().error.code).toBe('INVALID_INPUT');

    // 路径穿越 imageKey -> 400
    const traversal = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/download-image',
      payload: { chat: '7246718914305097756', messageId: '7300010', imageKey: '../secret' }
    });
    expect(traversal.statusCode).toBe(400);
    expect(traversal.json().error.code).toBe('LARK_MEDIA_DOWNLOAD_INVALID_INPUT');

    // 鉴权/过期/过大/格式错误分别映射 401/404/413/422
    const authFail = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/download-image',
      payload: { chat: '7246718914305097756', messageId: '7300010', imageKey: 'img_v3_auth_fail' }
    });
    expect(authFail.statusCode).toBe(401);
    expect(authFail.json().error.code).toBe('LARK_MEDIA_DOWNLOAD_AUTH');

    const notFound = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/download-image',
      payload: { chat: '7246718914305097756', messageId: '7300010', imageKey: 'img_v3_missing' }
    });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json().error.code).toBe('LARK_MEDIA_DOWNLOAD_NOT_FOUND');

    const tooLarge = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/download-image',
      payload: { chat: '7246718914305097756', messageId: '7300010', imageKey: 'img_v3_big' }
    });
    expect(tooLarge.statusCode).toBe(413);

    const unsupported = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/download-image',
      payload: { chat: '7246718914305097756', messageId: '7300010', imageKey: 'img_v3_html' }
    });
    expect(unsupported.statusCode).toBe(422);

    // 正常按需下载 -> 200 返回本地绝对路径且文件落地，绝不泄露 cookie
    const ok = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/download-image',
      payload: { chat: '7246718914305097756', messageId: '7300010', imageKey: 'img_v3_ok' }
    });
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(body).toMatchObject({
      ok: true,
      chatId: '7246718914305097756',
      messageId: '7300010',
      imageKey: 'img_v3_ok',
      contentType: 'image/png',
      extension: 'png',
      size: pngBytes.byteLength
    });
    expect(JSON.stringify(body)).not.toContain('session-1');
    expect(await readFile(body.path)).toEqual(Buffer.from(pngBytes));

    await service.close();
  });

  it('supports saving reaction trigger config from Lark Bots domain without Avatar QR login and isolates partial saves (#143)', async () => {
    const { app } = await buildApp();

    // 1. Fresh instance without Avatar QR sign-in saves ONLY reaction trigger fields
    const savedReaction = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        reactionTriggerEnabled: true,
        reactionTriggerEmoji: 'OK',
        reactionTriggerRoute: 'independent',
        reactionTriggerBotAppIds: ['cli_bot_primary'],
        reactionTriggerTargetScope: 'all_messages',
        reactionTriggerDirected: true,
        reactionTriggerMultiBotMode: 'first',
        reactionSessionScope: 'thread',
        reactionReplyEnabled: true,
        reactionReplyMode: 'thread',
        reactionTriggerIgnoreBots: true
      }
    });
    expect(savedReaction.statusCode).toBe(200);
    expect(savedReaction.json().config).toMatchObject({
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'OK',
      reactionTriggerRoute: 'independent',
      reactionTriggerBotAppIds: ['cli_bot_primary'],
      reactionTriggerMultiBotMode: 'first',
      reactionSessionScope: 'thread',
      reactionReplyEnabled: true,
      reactionReplyMode: 'thread',
      listening: true
    });

    // Status remains configured=false, connected=false so Avatar panel stays on QR connect view
    const status = await app.inject({ method: 'GET', url: '/api/lark-avatar/status' });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ configured: false, connected: false, listening: true });

    // Diagnostics endpoint works even without Avatar QR login
    const diag = await app.inject({ method: 'GET', url: '/api/lark-avatar/reaction-diagnostics' });
    expect(diag.statusCode).toBe(200);
    expect(diag.json()).toMatchObject({ avatarReady: false, triggers: [] });

    // 2. Saving personal Avatar fields (without reactionTrigger* fields) preserves reaction trigger config untouched
    const savedAvatar = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        triggerPrefix: '/bot',
        replyForwardMode: 'all',
        replySignature: '— AI Avatar',
        messageRoute: 'main'
      }
    });
    expect(savedAvatar.statusCode).toBe(200);
    expect(savedAvatar.json().config).toMatchObject({
      triggerPrefix: '/bot',
      replyForwardMode: 'all',
      replySignature: '— AI Avatar',
      messageRoute: 'main',
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'OK',
      reactionTriggerRoute: 'independent',
      reactionTriggerBotAppIds: ['cli_bot_primary'],
      reactionTriggerMultiBotMode: 'first',
      reactionSessionScope: 'thread',
      reactionReplyEnabled: true,
      reactionReplyMode: 'thread'
    });

    // 3. Updating reaction trigger fields again (including legacy empty botAppIds = auto all) preserves personal Avatar fields
    const updatedReaction = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        reactionTriggerEmoji: 'THUMBSUP',
        reactionTriggerBotAppIds: []
      }
    });
    expect(updatedReaction.statusCode).toBe(200);
    expect(updatedReaction.json().config).toMatchObject({
      triggerPrefix: '/bot',
      replyForwardMode: 'all',
      replySignature: '— AI Avatar',
      messageRoute: 'main',
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'THUMBSUP',
      reactionTriggerBotAppIds: [],
      reactionSessionScope: 'thread',
      reactionReplyEnabled: true
    });
  });

  it('persists multi-select reactionTriggerEmojis, keeps legacy reactionTriggerEmoji compatibility, and deduplicates cross-emoji sandbox events (#148)', async () => {
    const { app, service } = await buildApp(makeClient().client, { allowReactionTest: true });

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        reactionTriggerEnabled: true,
        reactionTriggerEmojis: ['👌', ':done:', 'OK'],
        reactionTriggerRoute: 'independent',
        listening: true
      }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().config).toMatchObject({
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'OK',
      reactionTriggerEmojis: ['OK', 'DONE']
    });

    const invalidList = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { reactionTriggerEmojis: ['OK', '两个表情'] }
    });
    expect(invalidList.statusCode).toBe(400);
    expect(invalidList.json().error.code).toBe('INVALID_REACTION_EMOJI');

    const tooMany = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { reactionTriggerEmojis: Array.from({ length: 11 }, (_, i) => `E_${i}`) }
    });
    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.json().error.code).toBe('INVALID_REACTION_EMOJI');

    // 同一操作者对同一条消息依次点 OK 与 DONE：首次触发，第二次跨表情去重
    const first = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/reaction-test',
      payload: {
        messageId: 'om_multi_1',
        emojiType: 'OK',
        operatorId: 'ou_me',
        operatorType: 'user',
        actionTime: '1000',
        chatId: 'oc_test',
        content: '多选表情触发测试'
      }
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ ok: true, action: 'trigger' });

    const second = await app.inject({
      method: 'POST',
      url: '/api/lark-avatar/reaction-test',
      payload: {
        messageId: 'om_multi_1',
        emojiType: 'DONE',
        operatorId: 'ou_me',
        operatorType: 'user',
        actionTime: '2000',
        chatId: 'oc_test',
        content: '多选表情触发测试'
      }
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ ok: false, action: 'ignore', reason: 'duplicate' });

    // 旧单值写入仍然兼容
    const legacySingle = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { reactionTriggerEmoji: '👍' }
    });
    expect(legacySingle.statusCode).toBe(200);
    expect(legacySingle.json().config).toMatchObject({
      reactionTriggerEmoji: 'THUMBSUP',
      reactionTriggerEmojis: ['THUMBSUP']
    });

    await service.close();
  });

  it('exposes real live status and POST /api/lark-avatar/reconnect, and recovers via Fastify onListen fallback when embedded host skips start() (#156)', async () => {
    const store = new LarkAvatarStore(':memory:');
    let clientCreates = 0;
    const makeLiveClient = (): LarkProtocolClientLike => {
      let running = false;
      let connState: 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'expired' = 'stopped';
      return {
        start(handlers) {
          running = true;
          connState = 'connected';
          handlers.onStatus({ state: 'connected' });
        },
        stop() {
          running = false;
          connState = 'stopped';
        },
        reconnect() {},
        isRunning: () => running,
        connectionState: () => connState,
        async sendText() { return { messageId: 'om_route_156' }; },
        async syncRecent() { return 0; }
      };
    };

    const minimalRuntime = {
      async getSession() { return undefined; },
      async start() { return { id: 'ses_test' }; },
      async dispatch(id: string) { return { id, status: 'queued' }; }
    };

    // 预置已登录且持久化 state=connected 的 store，模拟进程重启
    const seed = new LarkAvatarService({
      databaseUrl: ':memory:',
      runtime: minimalRuntime,
      store,
      fetcher: fetcher as unknown as typeof fetch,
      clientFactory: () => makeLiveClient(),
      watchdogIntervalMs: 0
    });
    await seed.connectWithCookie('session=session-156; passport_web_did=device-156', 'feishu');
    await seed.close();

    // 1) 未调用 start() 时，GET /api/lark-avatar/status 绝不能假在线；POST /api/lark-avatar/reconnect 可一键拉起
    const service = new LarkAvatarService({
      databaseUrl: ':memory:',
      runtime: minimalRuntime,
      store,
      fetcher: fetcher as unknown as typeof fetch,
      clientFactory: () => {
        clientCreates += 1;
        return makeLiveClient();
      },
      watchdogIntervalMs: 0
    });
    const app = Fastify({ logger: false });
    registerLarkAvatarRoutes(app, service, { listenStartFallbackMs: 0 });
    try {
      const before = await app.inject({ method: 'GET', url: '/api/lark-avatar/status' });
      expect(before.statusCode).toBe(200);
      expect(before.json()).toMatchObject({
        configured: true,
        connected: false,
        live: false,
        listening: true,
        state: 'disconnected',
        connectionState: 'disconnected',
        syncLoopActive: false
      });

      const reconnected = await app.inject({ method: 'POST', url: '/api/lark-avatar/reconnect' });
      expect(reconnected.statusCode).toBe(200);
      expect(reconnected.json()).toMatchObject({
        configured: true,
        connected: true,
        live: true,
        state: 'connected',
        connectionState: 'connected',
        syncLoopActive: true
      });
      expect(clientCreates).toBe(1);

      // 暂停监听后，reconnect 必须返回 409 LARK_LISTENING_PAUSED，不能越权强拉
      await app.inject({ method: 'PUT', url: '/api/lark-avatar/listening', payload: { enabled: false } });
      const pausedReconnect = await app.inject({ method: 'POST', url: '/api/lark-avatar/reconnect' });
      expect(pausedReconnect.statusCode).toBe(409);
      expect(pausedReconnect.json().error.code).toBe('LARK_LISTENING_PAUSED');
      await app.inject({ method: 'PUT', url: '/api/lark-avatar/listening', payload: { enabled: true } });
    } finally {
      await app.close();
      await service.close();
    }

    // 2) 内嵌宿主通过 Fastify listen() 装配路由但跳过 service.start()：onListen 兜底自动恢复建连
    let embeddedCreates = 0;
    const embeddedService = new LarkAvatarService({
      databaseUrl: ':memory:',
      runtime: minimalRuntime,
      store,
      fetcher: fetcher as unknown as typeof fetch,
      clientFactory: () => {
        embeddedCreates += 1;
        return makeLiveClient();
      },
      watchdogIntervalMs: 0
    });
    const embeddedApp = Fastify({ logger: false });
    registerLarkAvatarRoutes(embeddedApp, embeddedService, { listenStartFallbackMs: 25 });
    try {
      await embeddedApp.listen({ host: '127.0.0.1', port: 0 });
      await vi.waitFor(() => expect(embeddedCreates).toBe(1), { timeout: 2_000 });
      expect(embeddedService.status()).toMatchObject({
        connected: true,
        live: true,
        state: 'connected',
        syncLoopActive: true
      });
    } finally {
      await embeddedApp.close();
      await embeddedService.close();
      store.close();
    }
  });

  it('persists per-command wakeCommands via PUT/GET /api/lark-avatar/config, validates input, and keeps legacy flat clients compatible (#167)', async () => {
    const { app } = await buildApp(makeClient().client);

    // 1. Save structured wakeCommands (/ai heavy main-session + @self lightweight thread + custom /ask)
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        agentId: 'codex',
        model: 'gpt-5.4',
        contextMessages: 10,
        messageRoute: 'avatar',
        replyForwardMode: 'final_only',
        wakeCommands: [
          {
            id: 'prefix-ai',
            kind: 'prefix',
            token: '/ai',
            enabled: true,
            reasoningEffort: 'high',
            contextMessages: 20,
            messageRoute: 'main'
          },
          {
            id: 'mention-self',
            kind: 'mention',
            token: '@self',
            enabled: true,
            agentId: 'claude',
            model: 'claude-sonnet-4-6',
            contextMessages: 4,
            messageRoute: 'avatar',
            sessionScope: 'thread',
            replyMode: 'thread',
            replySignature: ''
          },
          {
            id: 'prefix-ask',
            kind: 'prefix',
            token: '/ask',
            enabled: true,
            contextMessages: 3
          }
        ]
      }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().config).toMatchObject({
      triggerPrefix: '/ai',
      wakeCommandsVersion: 2,
      wakeCommands: [
        { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, reasoningEffort: 'high', contextMessages: 20, messageRoute: 'main' },
        { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, agentId: 'claude', model: 'claude-sonnet-4-6', contextMessages: 4, messageRoute: 'avatar', sessionScope: 'thread', replyMode: 'thread', replySignature: '' },
        { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, contextMessages: 3 }
      ]
    });

    // 2. GET returns the exact persisted wakeCommands
    const loaded = await app.inject({ method: 'GET', url: '/api/lark-avatar/config' });
    expect(loaded.statusCode).toBe(200);
    expect(loaded.json().config.wakeCommands).toHaveLength(3);

    // 3. Legacy flat client update (only triggerPrefix + model, no wakeCommands) syncs prefix-ai.token without clobbering @self
    const legacyPatch = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { triggerPrefix: '/go', model: 'gpt-5-mini' }
    });
    expect(legacyPatch.statusCode).toBe(200);
    expect(legacyPatch.json().config).toMatchObject({
      triggerPrefix: '/go',
      model: 'gpt-5-mini',
      wakeCommands: [
        { id: 'prefix-ai', kind: 'prefix', token: '/go', enabled: true, model: 'gpt-5-mini', reasoningEffort: 'high', contextMessages: 20, messageRoute: 'main' },
        { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, agentId: 'claude', model: 'claude-sonnet-4-6', contextMessages: 4, messageRoute: 'avatar', sessionScope: 'thread', replyMode: 'thread', replySignature: '' },
        { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, model: 'gpt-5-mini', contextMessages: 3 }
      ]
    });

    // 4. Deleting built-in /ai & @self via PUT wakeCommands is respected (never resurrected) (#171)
    const customOnlySave = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        wakeCommands: [
          { id: 'prefix-ask', kind: 'prefix', token: '/ask', label: '问答', enabled: true, agentId: 'claude', contextMessages: 5 }
        ]
      }
    });
    expect(customOnlySave.statusCode).toBe(200);
    expect(customOnlySave.json().config).toMatchObject({
      triggerPrefix: '/ask',
      wakeCommandsVersion: 2,
      wakeCommands: [
        { id: 'prefix-ask', kind: 'prefix', token: '/ask', label: '问答', enabled: true, agentId: 'claude', contextMessages: 5 }
      ]
    });

    // 5. Clearing all rules ([]) is valid and stays empty on GET (#171)
    const clearedSave = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: { wakeCommands: [] }
    });
    expect(clearedSave.statusCode).toBe(200);
    expect(clearedSave.json().config.wakeCommands).toEqual([]);
    expect(clearedSave.json().config.triggerPrefix).toBe('');
    const loadedEmpty = await app.inject({ method: 'GET', url: '/api/lark-avatar/config' });
    expect(loadedEmpty.json().config.wakeCommands).toEqual([]);

    // 6. Invalid wakeCommands returns 400 INVALID_WAKE_COMMANDS
    const invalid = await app.inject({
      method: 'PUT',
      url: '/api/lark-avatar/config',
      payload: {
        wakeCommands: [
          { id: 'prefix-ai', kind: 'prefix', token: '@bad', enabled: true }
        ]
      }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_WAKE_COMMANDS');
  });
});
