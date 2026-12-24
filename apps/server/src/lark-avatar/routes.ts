import type { FastifyInstance } from 'fastify';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import { LarkAvatarService, type LarkReactionPort } from './service.js';
import { LarkAvatarResolutionError, larkAvatarResolutionHttpStatus, type LarkChatMatchMode } from './id-resolution.js';
import { LarkAvatarCardError, type LarkAvatarCardBridge } from './card.js';
import { LarkAvatarMediaError } from './media.js';
import type { LarkAvatarReplyForwardMode, LarkAvatarWakeCommand, LarkRegionName } from './types.js';
import type {
  LarkReactionMultiBotMode,
  LarkReactionRoute,
  LarkReactionSessionScope,
  LarkReactionTargetScope
} from './reaction-trigger.js';
import { LarkProtocolError, type LarkProtocolClientLike } from './protocol/client.js';
import type { LarkIncomingMessage } from './protocol/proto.js';

export interface LarkAvatarRouteOptions {
  /**
   * 仅隔离沙箱开启：通过 HTTP 注入 fake reaction 事件，验证「加表情 → 轮次」链路。
   * 正式实例必须保持关闭，避免本地脚本伪造触发。
   */
  allowReactionTest?: boolean;
  /** 仅隔离沙箱开启：注入 mock 协议客户端和模拟飞书推送，验证消息路由链路。 */
  allowMessageTest?: boolean;
  /**
   * 内嵌宿主兜底：Fastify 完成 listen 后若宿主忘记调用 `larkAvatar.start()`，
   * 延迟该毫秒数后自动调用 `ensureStarted()`（默认 2000ms；传 0 关闭兜底）。
   * 仅在 `onListen` 触发（`app.inject()` 单测不触发），并在 `preClose` 清理定时器。
   */
  listenStartFallbackMs?: number;
}

const DEFAULT_LISTEN_START_FALLBACK_MS = 2_000;

export function registerLarkAvatarRoutes(app: FastifyInstance, service: LarkAvatarService, options: LarkAvatarRouteOptions = {}) {
  const fallbackDelayMs = typeof options.listenStartFallbackMs === 'number'
    && Number.isFinite(options.listenStartFallbackMs)
    && options.listenStartFallbackMs >= 0
    ? Math.floor(options.listenStartFallbackMs)
    : DEFAULT_LISTEN_START_FALLBACK_MS;
  let listenFallbackTimer: NodeJS.Timeout | undefined;
  const clearListenFallback = () => {
    if (listenFallbackTimer) {
      clearTimeout(listenFallbackTimer);
      listenFallbackTimer = undefined;
    }
  };
  if (fallbackDelayMs > 0) {
    app.addHook('onListen', () => {
      if (service.isStarted()) return;
      clearListenFallback();
      listenFallbackTimer = setTimeout(() => {
        listenFallbackTimer = undefined;
        service.ensureStarted();
      }, fallbackDelayMs);
      listenFallbackTimer.unref?.();
    });
    app.addHook('preClose', async () => {
      clearListenFallback();
    });
  }
  const handleError = (reply: { code(code: number): { send(value: unknown): unknown } }, error: unknown) => {
    if (error instanceof RuntimeError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    if (error instanceof LarkAvatarResolutionError) {
      const body = error.toJSON();
      return reply.code(larkAvatarResolutionHttpStatus(error.code)).send({
        error: {
          ...body,
          message: error.hint && error.hint !== error.message ? `${error.message}（${error.hint}）` : error.message
        }
      });
    }
    if (error instanceof LarkAvatarMediaError) {
      const body = error.toJSON();
      return reply.code(error.statusCode).send({
        error: {
          ...body,
          message: error.hint && error.hint !== error.message ? `${error.message}（${error.hint}）` : error.message
        }
      });
    }
    if (error instanceof LarkAvatarCardError) {
      const body = error.toJSON();
      return reply.code(error.statusCode).send({
        error: {
          ...body,
          message: error.hint && error.hint !== error.message ? `${error.message}（${error.hint}）` : error.message
        }
      });
    }
    if (error instanceof LarkProtocolError) {
      const status = error.code === 'LARK_MEDIA_UPLOAD_AUTH'
        || error.code === 'LARK_MEDIA_DOWNLOAD_AUTH'
        || error.code === 'LARK_TICKET_FAILED'
        ? 401
        : error.code === 'LARK_MEDIA_UPLOAD_INVALID_INPUT'
          || error.code === 'LARK_MEDIA_DOWNLOAD_INVALID_INPUT'
          || error.code === 'LARK_FORWARD_INVALID_INPUT'
          ? 400
          : error.code === 'LARK_MEDIA_DOWNLOAD_NOT_FOUND'
            ? 404
            : error.code === 'LARK_MEDIA_DOWNLOAD_TOO_LARGE'
              ? 413
              : error.code === 'LARK_MEDIA_DOWNLOAD_UNSUPPORTED' || error.code === 'LARK_MEDIA_DOWNLOAD_EMPTY'
                ? 422
                : error.code === 'LARK_MEDIA_DOWNLOAD_TIMEOUT'
                  ? 504
                  : 502;
      return reply.code(status).send({ error: { code: error.code, message: error.message } });
    }
    const message = error instanceof Error ? error.message : String(error);
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message } });
  };

  app.get('/api/lark-avatar/status', async () => service.status());
  app.get('/api/lark-avatar/config', async () => service.publicState() ?? null);
  app.get('/api/lark-avatar/chats', async () => service.availableChats());
  app.put<{ Body: { region?: LarkRegionName; triggerPrefix?: string; contextMessages?: number; contextScope?: 'anchor' | 'chat'; replyInTopic?: boolean; replyMode?: 'direct' | 'quote' | 'thread'; replyForwardMode?: LarkAvatarReplyForwardMode; emojiReactions?: boolean; ackReactionEmoji?: string; messageRoute?: 'avatar' | 'main'; reactionTriggerEnabled?: boolean; reactionTriggerEmoji?: string; reactionTriggerEmojis?: string[]; reactionTriggerRoute?: LarkReactionRoute; reactionTriggerIgnoreBots?: boolean; reactionTriggerBotAppId?: string; reactionTriggerBotAppIds?: string[]; reactionTriggerTargetScope?: LarkReactionTargetScope; reactionTriggerDirected?: boolean; reactionTriggerMultiBotMode?: LarkReactionMultiBotMode; reactionSessionScope?: LarkReactionSessionScope; reactionReplyEnabled?: boolean; reactionReplyMode?: 'reply' | 'thread'; replySignature?: string; agentTimeoutSeconds?: number; listening?: boolean; listenChats?: string[]; inboxMaxItems?: number; inboxCleanupWarnThreshold?: number; allowedSenders?: string[]; agentId?: string; model?: string; reasoningEffort?: string; workspace?: string; wakeCommands?: LarkAvatarWakeCommand[] } }>('/api/lark-avatar/config', async (request, reply) => {
    try { return await service.saveConfig(request.body ?? {}); }
    catch (error) { return handleError(reply, error); }
  });
  app.post<{ Body: { region?: LarkRegionName } }>('/api/lark-avatar/login/qr', async request =>
    service.startQrLogin(request.body?.region)
  );
  app.get('/api/lark-avatar/login/status', async () => service.loginStatus());
  app.post('/api/lark-avatar/login/poll', async (request, reply) => {
    try { return await service.pollQrLogin(); }
    catch (error) { return handleError(reply, error); }
  });
  app.delete('/api/lark-avatar/login', async () => service.cancelQrLogin());
  app.post<{ Body: { cookie?: string; region?: LarkRegionName } }>('/api/lark-avatar/login/cookie', async (request, reply) => {
    try { return await service.connectWithCookie(request.body?.cookie ?? '', request.body?.region); }
    catch (error) { return handleError(reply, error); }
  });
  app.post('/api/lark-avatar/disconnect', async () => {
    service.disconnect();
    return { ok: true };
  });
  app.post('/api/lark-avatar/poll', async (request, reply) => {
    try { return await service.pollNow(); }
    catch (error) { return handleError(reply, error); }
  });
  app.post('/api/lark-avatar/reconnect', async (_request, reply) => {
    try { return service.reconnect(); }
    catch (error) { return handleError(reply, error); }
  });
  app.post<{
    Body: {
      chat?: string;
      text?: string;
      images?: string[];
      files?: string[];
      card?: unknown;
      stagedMessageId?: string;
      idempotencyKey?: string;
      bot?: string;
      cwd?: string;
      replyTo?: string;
      inThread?: boolean;
      at?: string[];
      match?: LarkChatMatchMode;
    };
  }>('/api/lark-avatar/send', async (request, reply) => {
    try {
      const body = request.body ?? {};
      if (typeof body.chat !== 'string' || !body.chat.trim()) {
        throw new RuntimeError('INVALID_INPUT', 'chat 必填：群名、oc_* chat_id 或数字 chat_id', 400);
      }
      if (body.text !== undefined && typeof body.text !== 'string') {
        throw new RuntimeError('INVALID_INPUT', 'text 必须是字符串', 400);
      }
      if (body.images !== undefined && (!Array.isArray(body.images) || body.images.some(item => typeof item !== 'string'))) {
        throw new RuntimeError('INVALID_INPUT', 'images 必须是字符串数组', 400);
      }
      if (body.files !== undefined && (!Array.isArray(body.files) || body.files.some(item => typeof item !== 'string'))) {
        throw new RuntimeError('INVALID_INPUT', 'files 必须是字符串数组', 400);
      }
      if (body.card !== undefined && (!body.card || typeof body.card !== 'object' || Array.isArray(body.card))) {
        throw new LarkAvatarCardError('CARD_INVALID_FORMAT', 'card 必须是飞书交互卡片 JSON 对象');
      }
      if (body.stagedMessageId !== undefined && (typeof body.stagedMessageId !== 'string' || !body.stagedMessageId.trim())) {
        throw new RuntimeError('INVALID_INPUT', 'stagedMessageId 必须是非空字符串', 400);
      }
      if (body.idempotencyKey !== undefined && typeof body.idempotencyKey !== 'string') {
        throw new RuntimeError('INVALID_INPUT', 'idempotencyKey 必须是字符串', 400);
      }
      if (body.bot !== undefined && typeof body.bot !== 'string') {
        throw new RuntimeError('INVALID_INPUT', 'bot 必须是字符串', 400);
      }
      if (body.cwd !== undefined && typeof body.cwd !== 'string') {
        throw new RuntimeError('INVALID_INPUT', 'cwd 必须是字符串', 400);
      }
      const hasText = typeof body.text === 'string' && Boolean(body.text.trim());
      const hasImages = Array.isArray(body.images) && body.images.length > 0;
      const hasFiles = Array.isArray(body.files) && body.files.length > 0;
      const hasCard = body.card !== undefined;
      const hasStagedMessageId = typeof body.stagedMessageId === 'string' && Boolean(body.stagedMessageId.trim());
      if (!hasText && !hasImages && !hasFiles && !hasCard && !hasStagedMessageId) {
        throw new RuntimeError('INVALID_INPUT', 'text、images、files、card 或 stagedMessageId 至少需要提供一个', 400);
      }
      if (body.replyTo !== undefined && typeof body.replyTo !== 'string') {
        throw new RuntimeError('INVALID_INPUT', 'replyTo 必须是字符串', 400);
      }
      if (body.inThread !== undefined && typeof body.inThread !== 'boolean') {
        throw new RuntimeError('INVALID_INPUT', 'inThread 必须是布尔值', 400);
      }
      if (body.at !== undefined && (!Array.isArray(body.at) || body.at.some(item => typeof item !== 'string'))) {
        throw new RuntimeError('INVALID_INPUT', 'at 必须是字符串数组', 400);
      }
      if (body.match !== undefined && body.match !== 'exact' && body.match !== 'fuzzy') {
        throw new RuntimeError('INVALID_INPUT', 'match 只能是 exact 或 fuzzy', 400);
      }
      const sent = await service.sendMessage({
        chat: body.chat,
        ...(body.text !== undefined ? { text: body.text } : {}),
        ...(body.images?.length ? { images: body.images } : {}),
        ...(body.files?.length ? { files: body.files } : {}),
        ...(hasCard ? { card: body.card as Record<string, unknown> } : {}),
        ...(hasStagedMessageId ? { stagedMessageId: body.stagedMessageId!.trim() } : {}),
        ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
        ...(body.bot?.trim() ? { bot: body.bot.trim() } : {}),
        ...(body.cwd?.trim() ? { cwd: body.cwd.trim() } : {}),
        ...(body.replyTo ? { replyTo: body.replyTo } : {}),
        ...(body.inThread === true ? { inThread: true } : {}),
        ...(body.at?.length ? { at: body.at } : {}),
        ...(body.match ? { match: body.match } : {})
      });
      return { ok: true, ...sent };
    } catch (error) { return handleError(reply, error); }
  });
  app.post<{
    Body: {
      chat?: string;
      messageId?: string;
      imageKey?: string;
      out?: string;
      cwd?: string;
    };
  }>('/api/lark-avatar/download-image', async (request, reply) => {
    try {
      const body = request.body ?? {};
      if (typeof body.chat !== 'string' || !body.chat.trim()) {
        throw new RuntimeError('INVALID_INPUT', 'chat 必填：群名、oc_* chat_id 或数字 chat_id', 400);
      }
      if (typeof body.messageId !== 'string' || !body.messageId.trim()) {
        throw new RuntimeError('INVALID_INPUT', 'messageId 必填：图片所在消息 ID', 400);
      }
      if (typeof body.imageKey !== 'string' || !body.imageKey.trim()) {
        throw new RuntimeError('INVALID_INPUT', 'imageKey 必填：飞书图片资源 key', 400);
      }
      if (body.out !== undefined && typeof body.out !== 'string') {
        throw new RuntimeError('INVALID_INPUT', 'out 必须是字符串', 400);
      }
      if (body.cwd !== undefined && typeof body.cwd !== 'string') {
        throw new RuntimeError('INVALID_INPUT', 'cwd 必须是字符串', 400);
      }
      const downloaded = await service.downloadMessageImage({
        chat: body.chat.trim(),
        messageId: body.messageId.trim(),
        imageKey: body.imageKey.trim(),
        ...(body.out !== undefined ? { out: body.out } : {}),
        ...(body.cwd?.trim() ? { cwd: body.cwd.trim() } : {})
      });
      return { ok: true, ...downloaded };
    } catch (error) { return handleError(reply, error); }
  });
  app.put<{ Body: { enabled?: unknown } }>('/api/lark-avatar/listening', async (request, reply) => {
    const enabled = request.body?.enabled;
    if (typeof enabled !== 'boolean') {
      return reply.code(400).send({ error: { code: 'INVALID_LISTENING_STATE', message: 'enabled 必须是布尔值' } });
    }
    try { return service.setListening(enabled); }
    catch (error) { return handleError(reply, error); }
  });
  app.get<{ Querystring: { state?: string; tier?: string; limit?: string } }>('/api/lark-avatar/inbox', async request => {
    const requested = request.query.limit !== undefined ? Number(request.query.limit) : undefined;
    const limit = requested !== undefined && Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : undefined;
    return service.inbox(request.query.state?.split(',').filter(Boolean), request.query.tier, limit);
  });
  app.post<{ Body: { keepLatest?: unknown } }>('/api/lark-avatar/inbox/cleanup', async (request, reply) => {
    try {
      const keepLatest = request.body?.keepLatest;
      return service.cleanupInbox(keepLatest === undefined ? {} : { keepLatest: keepLatest as number });
    } catch (error) { return handleError(reply, error); }
  });
  app.get<{ Querystring: { limit?: string } }>('/api/lark-avatar/reaction-triggers', async request => {
    const requested = Number(request.query.limit);
    const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.floor(requested))) : 20;
    return service.reactionTriggers(limit);
  });
  app.get<{ Querystring: { limit?: string } }>('/api/lark-avatar/reaction-diagnostics', async request => {
    const requested = Number(request.query.limit);
    const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.floor(requested))) : 10;
    await service.refreshReactionSourceStatus();
    return service.reactionDiagnostics(limit);
  });
  app.post<{ Body: {
    messageId?: string;
    emojiType?: string;
    operatorId?: string;
    operatorType?: string;
    actionTime?: string;
    appId?: string;
    botName?: string;
    botOpenId?: string;
    chatId?: string;
    chatName?: string;
    threadId?: string;
    senderId?: string;
    senderName?: string;
    senderType?: string;
    senderIdType?: string;
    content?: string;
  } }>('/api/lark-avatar/reaction-test', async (request, reply) => {
    if (!options.allowReactionTest) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'reaction-test 只在隔离沙箱开启' } });
    }
    const body = request.body ?? {};
    const messageId = body.messageId?.trim();
    const emojiType = body.emojiType?.trim();
    if (!messageId || !emojiType) {
      return reply.code(400).send({ error: { code: 'INVALID_INPUT', message: 'messageId 和 emojiType 必填' } });
    }
    const message = {
      messageId,
      chatId: body.chatId?.trim() || 'oc_test_chat',
      chatName: body.chatName?.trim() || '测试群',
      chatType: 'group',
      ...(body.threadId?.trim() ? { threadId: body.threadId.trim() } : {}),
      senderId: body.senderId?.trim() || 'ou_test_sender',
      senderName: body.senderName?.trim() || '测试用户',
      ...(body.senderType?.trim() ? { senderType: body.senderType.trim() } : {}),
      ...(body.senderIdType?.trim() ? { senderIdType: body.senderIdType.trim() } : {}),
      content: body.content?.trim() || '表情触发测试消息',
      messageType: 'text',
      createTime: String(Date.now())
    };
    const port: LarkReactionPort = {
      async getMessage(id) { return id === message.messageId ? message : undefined; },
      async listContext() { return [message]; },
      async sendAskCard(input) {
        return { messageId: `om_test_card_${input.triggerId.replace(/[^A-Za-z0-9]/g, '').slice(-12)}` };
      },
      async updateAskCard() { /* fake 端口不更新真实卡片 */ }
    };
    const operatorType = body.operatorType === 'bot' || body.operatorType === 'app' || body.operatorType === 'user'
      ? body.operatorType
      : 'user';
    const result = await service.handleReaction({
      messageId,
      emojiType,
      ...(body.operatorId?.trim() ? { operatorId: body.operatorId.trim() } : { operatorId: 'ou_test_operator' }),
      operatorType,
      ...(body.appId?.trim() ? { appId: body.appId.trim() } : {}),
      actionTime: body.actionTime?.trim() || String(Date.now())
    }, port, {
      ...(body.appId?.trim() ? { appId: body.appId.trim() } : {}),
      ...(body.botName?.trim() ? { botName: body.botName.trim() } : {}),
      ...(body.botOpenId?.trim() ? { botOpenId: body.botOpenId.trim() } : {})
    });
    return { ...result, diagnostics: service.reactionDiagnostics(5) };
  });
  app.post<{ Body: { triggerId?: string; route?: string; operatorId?: string } }>('/api/lark-avatar/reaction-route-test', async (request, reply) => {
    if (!options.allowReactionTest) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'reaction-route-test 只在隔离沙箱开启' } });
    }
    const result = await service.resolveReactionRoute({
      value: {
        action: 'avatar_reaction_route',
        trigger_id: request.body?.triggerId ?? '',
        route: request.body?.route ?? ''
      },
      ...(request.body?.operatorId ? { operatorId: request.body.operatorId } : {}),
      authorize: () => true
    });
    if (!result) return reply.code(400).send({ error: { code: 'INVALID_INPUT', message: 'triggerId / route 不合法' } });
    return { ...result, diagnostics: service.reactionDiagnostics(5) };
  });
  app.post<{
    Body: {
      messageId?: string;
      chatId?: string;
      chatType?: number;
      fromId?: string;
      content?: string;
      rootId?: string;
      position?: number;
      atMe?: boolean;
      atUserIds?: string[];
      testSelfId?: string;
      testSelfName?: string;
      testSelfEmail?: string;
      attachOnly?: boolean;
      connectionState?: 'connected' | 'reconnecting';
      lastError?: string;
      cardBridgeMode?: 'ok' | 'mismatch' | 'unconfigured' | 'forward_fail_once';
    };
  }>('/api/lark-avatar/message-test', async (request, reply) => {
    if (!options.allowMessageTest) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'message-test 只在隔离沙箱开启' } });
    }
    const body = request.body ?? {};
    const selfId = body.testSelfId?.trim() || 'sandbox_self';
    const selfName = body.testSelfName?.trim() || '沙箱本人';
    const selfEmail = body.testSelfEmail?.trim() || 'sandbox@example.com';
    const sent: Array<{ chatId: string; text: string }> = [];
    let imageSeq = 0;
    let fileSeq = 0;
    let forwardAttempts = 0;
    let stagedSeq = 0;
    const client: LarkProtocolClientLike = {
      start() {},
      stop() {},
      reconnect() {},
      async sendText(input) {
        sent.push({ chatId: input.chatId, text: input.text });
        return { messageId: `om_sandbox_sent_${sent.length}` };
      },
      async uploadImage() {
        imageSeq += 1;
        return { imageKey: `img_v3_sandbox_${imageSeq}` };
      },
      async uploadFile(input) {
        fileSeq += 1;
        return {
          fileKey: `file_v3_sandbox_${fileSeq}`,
          fileName: input.fileName,
          fileSize: input.bytes.byteLength,
          fileMime: input.mimeType
        };
      },
      async sendImage(input) {
        sent.push({ chatId: input.chatId, text: `[image:${input.imageKey}]` });
        return { messageId: `om_sandbox_img_${sent.length}` };
      },
      async sendFile(input) {
        sent.push({ chatId: input.chatId, text: `[file:${input.fileKey}:${input.fileName}]` });
        return { messageId: `om_sandbox_file_${sent.length}` };
      },
      async forwardMessage(input) {
        forwardAttempts += 1;
        if (body.cardBridgeMode === 'forward_fail_once' && forwardAttempts === 1) {
          throw new LarkProtocolError('LARK_FORWARD_REJECTED', '沙箱模拟首次转发失败');
        }
        sent.push({ chatId: input.chatId, text: `[card:${input.messageId}${input.threadId ? `:thread=${input.threadId}` : ''}]` });
        return {
          messageId: `om_sandbox_card_${sent.length}`,
          ...(input.threadId ? { threadId: input.threadId } : {})
        };
      },
      async messagesByIds(ids) {
        if (ids.includes('7900555') || ids.includes('om_sandbox_topic_root')) {
          return [{
            messageId: ids[0]!,
            type: 4,
            fromId: selfId,
            chatId: '900001',
            chatType: 2,
            createTime: Date.now(),
            content: '话题根消息',
            rootId: '7900555',
            parentId: '',
            threadId: '7900777',
            position: 2,
            cid: '',
            atUserIds: [],
            atMe: false,
            raw: {}
          }];
        }
        return [];
      },
      async lookup(chatIds, userIds) {
        return {
          chats: new Map(chatIds.map(id => [id, {
            id,
            name: id === '900001' ? '沙箱群' : id,
            type: 2,
            chatMode: 1,
            userCount: 2,
            memberCount: 2,
            lastMessagePosition: 2,
            avatarUrl: ''
          }])),
          chatters: new Map(userIds.map(id => [id, {
            id,
            name: id === '42' ? '张三' : id === selfId ? selfName : id,
            avatarUrl: '',
            email: id === selfId ? selfEmail : ''
          }]))
        };
      },
      async listChats() {
        return [{
          id: '900001',
          openChatId: 'oc_sandbox_group',
          name: '沙箱群',
          type: 2,
          chatMode: 1,
          userCount: 2,
          memberCount: 2,
          lastMessagePosition: 2,
          avatarUrl: '',
          updateTime: Date.now()
        }];
      }
    };
    service.attachTestClient(
      client,
      { userId: selfId, name: selfName, email: selfEmail },
      {
        ...(body.connectionState ? { connectionState: body.connectionState } : {}),
        ...(body.lastError ? { lastError: body.lastError } : {})
      }
    );
    if (body.cardBridgeMode === 'unconfigured') {
      service.attachTestCardBridge(undefined);
    } else if (body.cardBridgeMode === 'mismatch') {
      const mismatchBridge: LarkAvatarCardBridge = {
        async verifyIdentity() {
          throw new LarkAvatarCardError(
            'CARD_IDENTITY_MISMATCH',
            '机器人配置的私聊目标与当前飞书替身账号不匹配：邮箱不一致（沙箱模拟）',
            { botAppId: 'cli_sandbox_bot', botName: '沙箱桥接机器人' }
          );
        },
        async stageCard() {
          throw new Error('should not stage on mismatch');
        }
      };
      service.attachTestCardBridge(mismatchBridge);
    } else if (body.cardBridgeMode === 'ok' || body.cardBridgeMode === 'forward_fail_once') {
      const okBridge: LarkAvatarCardBridge = {
        async verifyIdentity() {
          return {
            bot: { appId: 'cli_sandbox_bot', name: '沙箱桥接机器人', botOpenId: 'ou_sandbox_bot' },
            targetUser: { receiveId: 'ou_sandbox_self', receiveIdType: 'open_id', openId: 'ou_sandbox_self', emails: [selfEmail], name: selfName, source: 'allowed_user' },
            matchedBy: 'email'
          };
        },
        async stageCard({ verified }) {
          stagedSeq += 1;
          return {
            openMessageId: `om_sandbox_staged_${stagedSeq}`,
            openChatId: 'oc_sandbox_dm',
            webMessageId: String(7900100 + stagedSeq),
            bot: verified.bot,
            targetUser: verified.targetUser
          };
        }
      };
      service.attachTestCardBridge(okBridge);
    }
    if (body.attachOnly === true) {
      return { ok: true, attached: true, selfId, ...(body.cardBridgeMode ? { cardBridgeMode: body.cardBridgeMode } : {}) };
    }
    const message: LarkIncomingMessage = {
      messageId: body.messageId?.trim() || `om_sandbox_${Date.now()}`,
      type: 4,
      fromId: body.fromId?.trim() || selfId,
      chatId: body.chatId?.trim() || 'oc_sandbox',
      chatType: body.chatType ?? 1,
      createTime: Date.now(),
      content: body.content?.trim() || '/ai 沙箱消息',
      rootId: body.rootId?.trim() || '',
      parentId: '',
      threadId: '',
      position: body.position ?? 1,
      cid: '',
      atUserIds: body.atUserIds ?? [],
      atMe: body.atMe === true,
      raw: {}
    };
    const handled = await service.ingestTestMessage(message);
    return { handled, selfId, messageId: message.messageId, chatId: message.chatId, sent };
  });
  app.post<{ Params: { id: string }; Body: { regenerate?: boolean } }>('/api/lark-avatar/inbox/:id/draft', async (request, reply) => {
    try { return await service.draftForItem(request.params.id, request.body?.regenerate === true); }
    catch (error) { return handleError(reply, error); }
  });
  app.get<{ Querystring: { state?: string } }>('/api/lark-avatar/drafts', async request => service.drafts(request.query.state));
  app.post<{ Body: { itemId?: string; target?: string; body?: string; threadKey?: string; replyRootId?: string } }>('/api/lark-avatar/drafts', async (request, reply) => {
    try {
      return await service.createDraft({
        itemId: request.body?.itemId, target: request.body?.target ?? '', body: request.body?.body ?? '',
        threadKey: request.body?.threadKey, replyRootId: request.body?.replyRootId
      });
    } catch (error) { return handleError(reply, error); }
  });
  app.patch<{ Params: { id: string }; Body: { body?: string } }>('/api/lark-avatar/drafts/:id', async (request, reply) => {
    try {
      if (typeof request.body?.body !== 'string') throw new RuntimeError('INVALID_DRAFT', '草稿正文必须是字符串', 400);
      return service.updateDraft(request.params.id, request.body.body);
    } catch (error) { return handleError(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: { body?: string } }>('/api/lark-avatar/drafts/:id/send', async (request, reply) => {
    try { return await service.sendDraft(request.params.id, request.body?.body); }
    catch (error) { return handleError(reply, error); }
  });
  app.post<{ Params: { id: string } }>('/api/lark-avatar/drafts/:id/discard', async (request, reply) => {
    try { return service.discardDraft(request.params.id); }
    catch (error) { return handleError(reply, error); }
  });
}
