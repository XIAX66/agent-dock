import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { buildApp } from '../app.js';
import { issueMasterToken, issueSessionToken } from '../web-access.js';
import { LarkMessageCoordinator, type LarkListenerPool, type LarkMessageEvent, type LarkRuntime } from './listener.js';
import type { StoredLarkConfig } from './config.js';
import {
  buildRegexTriggerPrompt,
  createLarkRegexTriggerRule,
  LARK_REGEX_DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX,
  LARK_REGEX_PROMPT_TEMPLATES,
  LARK_REGEX_TEMPLATE_VARIABLES,
  LarkRegexRateLimiter,
  larkRegexTriggersConfigKey,
  matchLarkTriggerMessages,
  readLarkRegexThreadClaims,
  readLarkRegexTriggerHits,
  readLarkRegexTriggerRules,
  updateLarkRegexTriggerRule,
  validateLarkTriggerRegex
} from './regex-triggers.js';
import { LarkServiceError } from './service.js';

const okJson = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });

const noopLog = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
};

function createMemoryCardMappings() {
  const rows = new Map<string, any>();
  return {
    async save(item: any) { rows.set(`${item.channel}:${item.externalId}`, item); return item; },
    async get(channel: string, externalId: string) { return rows.get(`${channel}:${externalId}`); },
    async list(channel: string) { return [...rows.values()].filter(item => item.channel === channel); },
    async delete(channel: string, externalId: string) { rows.delete(`${channel}:${externalId}`); }
  };
}

const stubListenerPool = (): LarkListenerPool => ({
  listening: false,
  activeAppIds: [],
  sync: vi.fn(async () => undefined),
  stop: vi.fn()
});

function createFakeRuntime(): { runtime: LarkRuntime; starts: any[]; dispatches: any[] } {
  const starts: any[] = [];
  const dispatches: any[] = [];
  const sessions = new Map<string, any>();
  let seq = 0;

  const runtime: LarkRuntime = {
    async start(input) {
      seq += 1;
      const session = {
        id: `sess_${seq}`,
        agentId: input.agentId,
        cwd: input.cwd ?? '/tmp/work',
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        state: 'idle',
        source: input.source,
        sourceId: input.sourceId,
        runId: `run_${seq}`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      starts.push(input);
      sessions.set(session.id, session);
      return session;
    },
    async getSession(id) {
      return sessions.get(id);
    },
    async listSessions() {
      return [...sessions.values()];
    },
    async send() {
      return undefined;
    },
    async dispatch(id, prompt, mode, agentPrompt, riskPolicy) {
      dispatches.push({ id, prompt, mode, agentPrompt, riskPolicy });
      return { id: `task_${dispatches.length}`, status: 'running' };
    },
    async interrupt() {
      return undefined;
    },
    subscribe() {
      return () => undefined;
    }
  };
  return { runtime, starts, dispatches };
}

function makeBotConfig(overrides: Partial<StoredLarkConfig> = {}): StoredLarkConfig {
  return {
    appId: 'cli_ops_bot',
    appSecret: 'sec_super_secret_do_not_leak',
    name: '值班运维机器人',
    workspace: '/srv/ops-repo',
    defaultAgentId: 'claude',
    defaultModel: 'claude-sonnet-4-5',
    defaultReasoningEffort: 'high',
    preInjectPrompt: '回答前先给结论。',
    listening: true,
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    groupSessionScope: 'chat',
    pushIntervalMs: 1_000,
    traceLimit: 50,
    hideTraceOnComplete: true,
    quietReply: false,
    allowedUsers: [],
    allowedUserNames: [],
    allowedEmails: [],
    allowedBots: [],
    allowedBotNames: [],
    peerBotsAllowed: true,
    highRiskAllowedUsers: [],
    highRiskAllowedUserNames: [],
    highRiskAllowedEmails: [],
    highRiskPattern: 'sudo',
    gateEnabled: false,
    softGateEnabled: false,
    hardGateEnabled: false,
    hookTrustConfirmed: false,
    ...overrides
  };
}

describe('Lark group regex triggers', () => {
  const apps: Array<{ close(): Promise<void> }> = [];
  const repositories: Array<{ close(): void }> = [];

  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
    while (repositories.length) repositories.pop()!.close();
  });

  describe('regex validation and ReDoS protection', () => {
    it('validates syntax, normalizes flags, and rejects invalid/oversized/ReDoS patterns', () => {
      expect(validateLarkTriggerRegex('P[01]|告警', 'gi')).toEqual({ valid: true, normalizedFlags: 'i' });
      expect(validateLarkTriggerRegex('error', 'umi')).toEqual({ valid: true, normalizedFlags: 'imu' });
      expect(validateLarkTriggerRegex('   ', 'i')).toMatchObject({ valid: false });
      expect(validateLarkTriggerRegex('[unclosed', 'i')).toMatchObject({ valid: false });
      expect(validateLarkTriggerRegex('foo', 'z')).toMatchObject({ valid: false });
      expect(validateLarkTriggerRegex('a'.repeat(1_025), 'i')).toMatchObject({ valid: false });
      // ReDoS nested quantifiers & quantified backreference & deep nesting
      expect(validateLarkTriggerRegex('(a+)+$', 'i')).toMatchObject({ valid: false });
      expect(validateLarkTriggerRegex('([a-zA-Z]+)*b', 'i')).toMatchObject({ valid: false });
      expect(validateLarkTriggerRegex('(.+)\\1+', 'i')).toMatchObject({ valid: false });
      expect(validateLarkTriggerRegex('('.repeat(15) + 'a' + ')'.repeat(15), 'i')).toMatchObject({ valid: false });
    });

    it('returns exact highlight spans and respects ignoreBotMessages & zero-length safety', () => {
      const preview = matchLarkTriggerMessages(
        '(?:P[01]|报错|502)',
        'i',
        [
          { messageId: 'om_1', text: '线上出现 p0 报错：网关返回 502 Bad Gateway', senderType: 'user' },
          { messageId: 'om_2', text: '中午吃什么？', senderType: 'user' },
          { messageId: 'om_3', text: '机器人播报：P1 报错已恢复', senderType: 'app' }
        ],
        { ignoreBotMessages: true }
      );
      expect(preview.valid).toBe(true);
      expect(preview.totalCount).toBe(3);
      expect(preview.matchedCount).toBe(1);
      expect(preview.results[0]).toMatchObject({
        messageId: 'om_1',
        matched: true,
        matches: [
          { start: 5, end: 7, text: 'p0' },
          { start: 8, end: 10, text: '报错' },
          { start: 16, end: 19, text: '502' }
        ]
      });
      expect(preview.results[1]).toEqual({ messageId: 'om_2', matched: false, matches: [] });
      expect(preview.results[2]).toEqual({ messageId: 'om_3', matched: false, skippedBot: true, matches: [] });

      // Zero-length match must not hang
      const zeroLen = matchLarkTriggerMessages('^', 'm', [{ messageId: 'om_z', text: 'line1\nline2' }]);
      expect(zeroLen.valid).toBe(true);
      expect(zeroLen.matchedCount).toBe(1);
    });
  });

  describe('prompt template rendering and mandatory base context injection', () => {
    it('substitutes variables safely without $& corruption and always attaches structured base context', () => {
      const prompt = buildRegexTriggerPrompt({
        promptTemplate: '请排查「{{chatName}}」中 {{senderName}} 上报的问题（命中：{{matchedText}}），规则 {{ruleName}}。',
        chatName: '核心交易告警群',
        chatId: 'oc_trade_alert',
        botName: '值班运维机器人',
        botId: 'cli_ops_bot',
        ruleName: 'P0 告警监控',
        pattern: 'P[01]|502',
        flags: 'i',
        replyMode: 'thread',
        senderName: '张三',
        senderId: 'ou_zhangsan',
        messageId: 'om_alert_1',
        messageTime: '1732670400000',
        messageText: 'P0 告警：支付接口 $& 502 超时',
        matchedText: 'P0 | 502',
        triggerType: 'realtime'
      });

      expect(prompt).toContain('请排查「核心交易告警群」中 张三 上报的问题（命中：P0 | 502），规则 P0 告警监控。');
      expect(prompt).toContain('[群聊正则自动唤起 · 基础上下文]');
      expect(prompt).toContain('所在群聊：核心交易告警群（chat_id: oc_trade_alert）');
      expect(prompt).toContain('所属机器人：值班运维机器人（app_id: cli_ops_bot）');
      expect(prompt).toContain('命中规则：P0 告警监控（/P[01]|502/i）');
      expect(prompt).toContain('消息发送人：张三（ou_zhangsan）');
      expect(prompt).toContain('P0 告警：支付接口 $& 502 超时');
    });

    it('still injects full base context block when promptTemplate is empty', () => {
      const prompt = buildRegexTriggerPrompt({
        promptTemplate: '',
        chatName: '研发群',
        chatId: 'oc_dev',
        botName: '研发助手',
        botId: 'cli_dev',
        ruleName: '简单规则',
        pattern: '报错',
        replyMode: 'main',
        senderName: '李四',
        messageId: 'om_dev_1',
        messageText: '构建报错了',
        matchedText: '报错',
        triggerType: 'backfill'
      });

      expect(prompt).toContain('[群聊正则自动唤起 · 基础上下文]');
      expect(prompt).toContain('触发方式：历史消息补偿触发');
      expect(prompt).toContain('主线程唤起');
      expect(prompt).toContain('所在群聊：研发群（chat_id: oc_dev）');
      expect(prompt).toContain('构建报错了');
    });
  });

  describe('realtime listener auto-wake, reply modes, and deduplication', () => {
    it('auto-wakes in thread mode when group message matches enabled rule without @bot and reuses bot settings', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig();
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      const rule = await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: 'P0 告警排查',
        botId: botConfig.appId,
        chatId: 'oc_ops',
        chatName: '线上运维群',
        pattern: 'P0|OOM',
        flags: 'i',
        replyMode: 'thread',
        promptTemplate: '快速定位「{{chatName}}」的告警：{{matchedText}}'
      });

      const { runtime, starts, dispatches } = createFakeRuntime();
      const reply = vi.fn(async () => ({ messageId: 'om_card_thread', chatId: 'oc_ops' }));
      const send = vi.fn(async () => ({ messageId: 'om_card_send', chatId: 'oc_ops' }));
      const service = {
        reply,
        send,
        update: vi.fn(async () => ({ messageId: 'om_card_thread', chatId: 'oc_ops' })),
        addReaction: vi.fn(async () => ({ messageId: 'om_msg_1', reactionId: 'r1', emojiType: 'OK' })),
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '王五'),
        getChat: vi.fn(async () => ({ chatId: 'oc_ops', name: '线上运维群', userCount: 5 })),
        listChats: vi.fn(async () => ({ items: [{ chatId: 'oc_ops', name: '线上运维群', external: false }], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);
      const event: LarkMessageEvent = {
        messageId: 'om_msg_1',
        chatId: 'oc_ops',
        chatType: 'group',
        createTime: '1732670400000',
        messageType: 'text',
        content: JSON.stringify({ text: '紧急！订单服务出现 OOM 崩溃' }),
        senderOpenId: 'ou_wangwu',
        senderType: 'user',
        mentions: []
      };

      await coordinator.handle(event, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));

      // 100% 复用机器人已有飞书设置
      expect(starts[0]).toMatchObject({
        agentId: 'claude',
        cwd: '/srv/ops-repo',
        model: 'claude-sonnet-4-5',
        reasoningEffort: 'high'
      });
      // 话题模式强制 replyInThread: true 回复原消息，并携带「🕊️ 飞书 · 正则唤起」青绿 Tag
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'om_msg_1',
        replyInThread: true,
        sourceBadge: { label: '🕊️ 飞书 · 正则唤起', color: 'turquoise' }
      }));
      expect(send).not.toHaveBeenCalled();
      // Prompt 包含模板 + 基础群聊上下文 + 机器人自身 preInjectPrompt
      expect(dispatches[0].prompt).toContain('快速定位「线上运维群」的告警：OOM');
      expect(dispatches[0].prompt).toContain('所在群聊：线上运维群（chat_id: oc_ops）');
      expect(dispatches[0].prompt).toContain('王五');
      expect(dispatches[0].agentPrompt).toContain('[AgentDock 预注入 Prompt]\n回答前先给结论。');

      // 命中账本已记录
      await vi.waitFor(async () => {
        const hits = await readLarkRegexTriggerHits(repos.config);
        expect(hits).toHaveLength(1);
        expect(hits[0]).toMatchObject({
          ruleId: rule.id,
          messageId: 'om_msg_1',
          sessionId: 'sess_1',
          triggerType: 'realtime',
          status: 'triggered'
        });
      });
    });

    it('auto-wakes in main thread mode (reply without replyInThread for main messages, send to chat for sub-thread messages)', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig();
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '上线播报摘要',
        botId: botConfig.appId,
        chatId: 'oc_release',
        chatName: '发版同步群',
        pattern: '发布完成',
        flags: 'i',
        replyMode: 'main',
        promptTemplate: '汇总发布内容'
      });

      const { runtime, dispatches } = createFakeRuntime();
      const reply = vi.fn(async () => ({ messageId: 'om_card_main', chatId: 'oc_release' }));
      const send = vi.fn(async () => ({ messageId: 'om_card_chat', chatId: 'oc_release' }));
      const service = {
        reply,
        send,
        update: vi.fn(async () => ({ messageId: 'om_card_main', chatId: 'oc_release' })),
        addReaction: vi.fn(async () => ({ messageId: 'om_r1', reactionId: 'r1', emojiType: 'OK' })),
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '赵六'),
        getChat: vi.fn(async () => ({ chatId: 'oc_release', name: '发版同步群', userCount: 8 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);

      // 主流消息：主线程回复（不带 replyInThread: true）
      await coordinator.handle({
        messageId: 'om_rel_1',
        chatId: 'oc_release',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'v2.4.0 已发布完成' }),
        senderOpenId: 'ou_zhaoliu',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));
      expect(reply).toHaveBeenCalledTimes(1);
      expect((reply.mock.calls[0] as any)?.[0]?.replyInThread).toBe(false);

      // 子话题消息但规则要求主线程唤起：直接发到群主线程（service.send）
      await coordinator.handle({
        messageId: 'om_rel_2',
        chatId: 'oc_release',
        chatType: 'group',
        threadId: 'omt_sub_thread',
        messageType: 'text',
        content: JSON.stringify({ text: '补丁发布完成' }),
        senderOpenId: 'ou_zhaoliu',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(2));
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'oc_release' }));
    });

    it('deduplicates when a message both @mentions the bot and matches a regex rule (fires only once)', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig();
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '告警规则',
        botId: botConfig.appId,
        chatId: 'oc_ops',
        chatName: '运维群',
        pattern: 'P0',
        replyMode: 'thread'
      });

      const { runtime, dispatches } = createFakeRuntime();
      const service = {
        reply: vi.fn(async () => ({ messageId: 'om_card_1', chatId: 'oc_ops' })),
        send: vi.fn(async () => ({ messageId: 'om_card_1', chatId: 'oc_ops' })),
        update: vi.fn(async () => ({ messageId: 'om_card_1', chatId: 'oc_ops' })),
        addReaction: vi.fn(async () => ({ messageId: 'om_both', reactionId: 'r1', emojiType: 'OK' })),
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '张三'),
        getChat: vi.fn(async () => ({ chatId: 'oc_ops', name: '运维群', userCount: 5 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);
      await coordinator.handle({
        messageId: 'om_both',
        chatId: 'oc_ops',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: '@_user_1 P0 故障请协助' }),
        senderOpenId: 'ou_zhangsan',
        senderType: 'user',
        mentions: [{ key: '@_user_1', name: '值班运维机器人', openId: 'ou_self_bot' }]
      }, botConfig);

      await vi.waitFor(() => expect(dispatches).toHaveLength(1));
      // 再次重复推送同一条 messageId 也绝不再触发
      await coordinator.handle({
        messageId: 'om_both',
        chatId: 'oc_ops',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: '@_user_1 P0 故障请协助' }),
        senderOpenId: 'ou_zhangsan',
        senderType: 'user',
        mentions: [{ key: '@_user_1', name: '值班运维机器人', openId: 'ou_self_bot' }]
      }, botConfig);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(dispatches).toHaveLength(1);
    });

    it('respects ignoreBotMessages and always blocks self-sent bot messages to prevent infinite loops', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig();
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '忽略机器人规则',
        botId: botConfig.appId,
        chatId: 'oc_ops',
        chatName: '运维群',
        pattern: 'ALERT',
        ignoreBotMessages: true,
        replyMode: 'thread'
      });

      const { runtime, dispatches } = createFakeRuntime();
      const service = {
        reply: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        send: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        update: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        addReaction: vi.fn(async () => ({ messageId: 'om_x', reactionId: 'r1', emojiType: 'OK' })),
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '告警机器人'),
        getChat: vi.fn(async () => ({ chatId: 'oc_ops', name: '运维群', userCount: 5 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);

      // 其他机器人消息在 ignoreBotMessages=true 时被忽略
      await coordinator.handle({
        messageId: 'om_bot_other',
        chatId: 'oc_ops',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'ALERT: CPU 99%' }),
        senderOpenId: 'ou_alert_bot',
        senderType: 'app',
        mentions: []
      }, botConfig);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(dispatches).toHaveLength(0);

      // 即使开启 ignoreBotMessages=false，机器人自己发的消息也绝不自激
      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '允许外部告警机器人',
        botId: botConfig.appId,
        chatId: 'oc_ops',
        chatName: '运维群',
        pattern: 'ALERT',
        ignoreBotMessages: false,
        replyMode: 'thread'
      });
      await coordinator.handle({
        messageId: 'om_self_msg',
        chatId: 'oc_ops',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'ALERT: 我自己发的' }),
        senderOpenId: 'ou_self_bot',
        senderType: 'app',
        mentions: []
      }, botConfig);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(dispatches).toHaveLength(0);

      // 外部告警机器人在 ignoreBotMessages=false 规则下可以触发
      await coordinator.handle({
        messageId: 'om_alert_webhook',
        chatId: 'oc_ops',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'ALERT: Redis 连接池耗尽' }),
        senderOpenId: 'ou_alert_bot',
        senderType: 'app',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));
    });
  });

  describe('HTTP API: chats, messages, rule CRUD, preview, backfill idempotency, and auth', () => {
    it('supports full workflow: list chats, read messages, preview matches, CRUD rules, and idempotent backfill without leaking secrets', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const { runtime, starts, dispatches } = createFakeRuntime();

      const fetcher = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/open-apis/auth/v3/tenant_access_token/internal/')) {
          return okJson({ code: 0, tenant_access_token: 't-secret-token-xyz123456', expire: 7200 });
        }
        if (url.includes('/open-apis/im/v1/chats?')) {
          const parsed = new URL(url);
          if (!parsed.searchParams.get('page_token')) {
            return okJson({
              code: 0,
              data: {
                items: [{ chat_id: 'oc_ops', name: '线上值班群', description: '告警响应', avatar: 'https://img.example/ops.png', chat_mode: 'group', external: false }],
                has_more: true,
                page_token: 'page_2'
              }
            });
          }
          return okJson({
            code: 0,
            data: {
              items: [{ chat_id: 'oc_dev', name: '产研需求群', chat_mode: 'group', external: false }],
              has_more: false
            }
          });
        }
        if (url.includes('/open-apis/im/v1/messages?container_id_type=chat&container_id=oc_ops')) {
          return okJson({
            code: 0,
            data: {
              items: [
                {
                  message_id: 'om_h2',
                  chat_id: 'oc_ops',
                  msg_type: 'text',
                  create_time: '1732670500000',
                  sender: { id: 'ou_alice', sender_type: 'user', sender_name: '爱丽丝' },
                  body: { content: JSON.stringify({ text: 'P0 告警：订单支付超时 @_user_1' }) },
                  mentions: [{ key: '@_user_1', name: '值班同学', id: 'ou_oncall' }]
                },
                {
                  message_id: 'om_h1',
                  chat_id: 'oc_ops',
                  msg_type: 'text',
                  create_time: '1732670400000',
                  sender: { id: 'ou_bob', sender_type: 'user' },
                  body: { content: JSON.stringify({ text: '早上好，大家辛苦了' }) }
                }
              ],
              has_more: false
            }
          });
        }
        if (url.includes('/open-apis/contact/v3/users/ou_bob')) {
          return okJson({ code: 0, data: { user: { name: '鲍勃' } } });
        }
        if (url.includes('/open-apis/im/v1/images')) {
          return okJson({ code: 0, data: { image_key: 'img_loading' } });
        }
        if (url.includes('/reactions')) {
          return okJson({ code: 0, data: { reaction_id: 'react_1' } });
        }
        if (url.includes('/reply') && init?.method === 'POST') {
          return okJson({ code: 0, data: { message_id: 'om_reply_card_1', chat_id: 'oc_ops' } });
        }
        if (url.includes('/open-apis/im/v1/chats/oc_ops?')) {
          return okJson({ code: 0, data: { name: '线上值班群', user_count: 6 } });
        }
        return okJson({ code: 0, data: {} });
      });

      const app = await buildApp(runtime as any, {
        lark: {
          env: {},
          config: repos.config,
          cardMappings: createMemoryCardMappings() as any,
          fetcher: fetcher as unknown as typeof fetch,
          listener: stubListenerPool(),
          listeningDisabled: true
        }
      });
      apps.push(app);

      // 配置一个完整机器人（含 Agent、模型、工作区、预注入 Prompt）
      await repos.config.set('lark.bots', JSON.stringify([makeBotConfig()]));

      // 1. 拉取群聊列表（all=1 自动跨页汇总）
      const chatsRes = await app.inject({ method: 'GET', url: '/api/lark/bots/cli_ops_bot/chats?all=1' });
      expect(chatsRes.statusCode).toBe(200);
      expect(chatsRes.json().items).toHaveLength(2);
      expect(chatsRes.json().items[0]).toMatchObject({
        chatId: 'oc_ops',
        name: '线上值班群',
        avatar: 'https://img.example/ops.png'
      });
      expect(chatsRes.body).not.toContain('sec_super_secret');
      expect(chatsRes.body).not.toContain('t-secret-token');

      // 2. 读取群聊历史消息（按时间正序 + 补全缺失发送人姓名 + 展开 mention）
      const msgsRes = await app.inject({ method: 'GET', url: '/api/lark/bots/cli_ops_bot/chats/oc_ops/messages?limit=50' });
      expect(msgsRes.statusCode).toBe(200);
      const msgsBody = msgsRes.json();
      expect(msgsBody.items).toHaveLength(2);
      expect(msgsBody.items[0]).toMatchObject({ messageId: 'om_h1', senderName: '鲍勃', text: '早上好，大家辛苦了' });
      expect(msgsBody.items[1]).toMatchObject({ messageId: 'om_h2', senderName: '爱丽丝', text: 'P0 告警：订单支付超时 @值班同学' });
      expect(msgsRes.body).not.toContain('sec_super_secret');
      expect(msgsRes.body).not.toContain('t-secret-token');

      // 3. 预匹配预览接口
      const previewRes = await app.inject({
        method: 'POST',
        url: '/api/lark/regex-triggers/preview',
        payload: {
          pattern: 'P0|超时',
          flags: 'i',
          messages: msgsBody.items.map((m: any) => ({ messageId: m.messageId, text: m.text, senderType: m.senderType }))
        }
      });
      expect(previewRes.statusCode).toBe(200);
      expect(previewRes.json()).toMatchObject({ valid: true, totalCount: 2, matchedCount: 1 });
      expect(previewRes.json().results[1].matches).toEqual([
        { start: 0, end: 2, text: 'P0' },
        { start: 10, end: 12, text: '超时' }
      ]);

      // 4. 创建 / 查询 / 更新 / 删除规则
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/lark/regex-triggers',
        payload: {
          name: '支付告警自动排查',
          botId: 'cli_ops_bot',
          chatId: 'oc_ops',
          chatName: '线上值班群',
          pattern: 'P0|超时',
          flags: 'i',
          replyMode: 'thread',
          promptTemplate: LARK_REGEX_PROMPT_TEMPLATES[0]!.promptTemplate,
          presetId: LARK_REGEX_PROMPT_TEMPLATES[0]!.id
        }
      });
      expect(createRes.statusCode).toBe(201);
      const createdRule = createRes.json().rule;
      expect(createdRule.id).toMatch(/^lrt_/);

      const listRes = await app.inject({ method: 'GET', url: '/api/lark/regex-triggers' });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().rules).toHaveLength(1);
      expect(listRes.json().templates.length).toBeGreaterThanOrEqual(4);
      expect(listRes.json().variables).toEqual(LARK_REGEX_TEMPLATE_VARIABLES);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/lark/regex-triggers/${createdRule.id}`,
        payload: { enabled: false, replyMode: 'main' }
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().rule).toMatchObject({ enabled: false, replyMode: 'main' });

      // 5. 历史补偿（首次触发成功，第二次幂等跳过，force=true 重新触发）
      const backfillPayload = {
        ruleId: createdRule.id,
        botId: 'cli_ops_bot',
        chatId: 'oc_ops',
        chatName: '线上值班群',
        pattern: 'P0|超时',
        flags: 'i',
        replyMode: 'thread',
        promptTemplate: '请协助定位 {{chatName}} 的 {{matchedText}} 告警',
        messages: [msgsBody.items[1]]
      };
      const bf1 = await app.inject({ method: 'POST', url: '/api/lark/regex-triggers/backfill', payload: backfillPayload });
      expect(bf1.statusCode).toBe(200);
      expect(bf1.json()).toMatchObject({
        triggeredCount: 1,
        skippedCount: 0,
        failedCount: 0,
        results: [{ messageId: 'om_h2', status: 'triggered', sessionId: 'sess_1', cardMessageId: 'om_reply_card_1' }]
      });
      expect(starts[0]).toMatchObject({ agentId: 'claude', model: 'claude-sonnet-4-5', cwd: '/srv/ops-repo' });
      expect(dispatches[0].prompt).toContain('请协助定位 线上值班群 的 P0 | 超时 告警');
      expect(dispatches[0].prompt).toContain('所在群聊：线上值班群（chat_id: oc_ops）');

      // 二次提交同条消息：幂等跳过
      const bf2 = await app.inject({ method: 'POST', url: '/api/lark/regex-triggers/backfill', payload: backfillPayload });
      expect(bf2.statusCode).toBe(200);
      expect(bf2.json()).toMatchObject({
        triggeredCount: 0,
        skippedCount: 1,
        results: [{ messageId: 'om_h2', status: 'skipped', alreadyTriggered: true, sessionId: 'sess_1' }]
      });

      // 显式 force=true：允许再次补偿
      const bf3 = await app.inject({
        method: 'POST',
        url: '/api/lark/regex-triggers/backfill',
        payload: { ...backfillPayload, force: true }
      });
      expect(bf3.statusCode).toBe(200);
      expect(bf3.json().triggeredCount).toBe(1);

      // 删除规则
      const delRes = await app.inject({ method: 'DELETE', url: `/api/lark/regex-triggers/${createdRule.id}` });
      expect(delRes.statusCode).toBe(200);
      expect(delRes.json()).toEqual({ deleted: true, id: createdRule.id });
    });

    it('returns clear 403 permission error without leaking tokens and enforces master-only webAuth', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const { runtime } = createFakeRuntime();
      const secret = 'test-web-auth-secret-32-bytes-long!!';

      const fetcher = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return okJson({ code: 0, tenant_access_token: 't-sensitive-token-999', expire: 7200 });
        }
        return new Response(JSON.stringify({
          code: 99991672,
          msg: 'Access denied. One of the following scopes is required: im:message:readonly (Bearer t-sensitive-token-999)',
          error: { console_url: 'https://open.feishu.cn/app/cli_ops_bot/auth' }
        }), { status: 403 });
      });

      const app = await buildApp(runtime as any, {
        webAuth: { enabled: true, secret },
        lark: {
          env: {},
          config: repos.config,
          fetcher: fetcher as unknown as typeof fetch,
          listener: stubListenerPool(),
          listeningDisabled: true
        }
      });
      apps.push(app);
      await repos.config.set('lark.bots', JSON.stringify([makeBotConfig()]));

      // 会话级 token 禁止访问正则管理与群消息接口（master-only；用非回环源地址模拟局域网/公网访客）
      const sessionToken = issueSessionToken('sess_1', secret);
      const denied = await app.inject({
        method: 'GET',
        url: '/api/lark/regex-triggers',
        remoteAddress: '192.168.1.50',
        headers: { host: 'dock.example.com', cookie: `agentdock_web_session=${encodeURIComponent(sessionToken)}` }
      });
      expect(denied.statusCode).toBe(403);

      // master token 可以访问，且飞书权限错误被清晰转译、绝不泄露 token/appSecret
      const masterToken = issueMasterToken(secret);
      const permErr = await app.inject({
        method: 'GET',
        url: '/api/lark/bots/cli_ops_bot/chats/oc_ops/messages',
        remoteAddress: '192.168.1.50',
        headers: { host: 'dock.example.com', cookie: `agentdock_web=${encodeURIComponent(masterToken)}` }
      });
      expect(permErr.statusCode).toBe(403);
      expect(permErr.json().error.code).toBe('LARK_PERMISSION_DENIED');
      expect(permErr.json().error.message).toContain('im:message:readonly');
      expect(permErr.body).not.toContain('t-sensitive-token-999');
      expect(permErr.body).not.toContain('sec_super_secret');
    });
  });

  describe('#35 same-thread first-only policy, atomic concurrency lock, and explicit @ session continuation', () => {
    it('suppresses unmentioned follow-up messages in the same thread by default while letting explicit @bot continue the exact same session across restarts', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig();
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      const rule = await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: 'P0 告警首次唤起',
        botId: botConfig.appId,
        chatId: 'oc_ops',
        chatName: '线上运维群',
        pattern: 'P0|OOM',
        flags: 'i',
        replyMode: 'thread'
      });
      expect(rule.threadTriggerPolicy).toBe('first_only');

      const { runtime, starts, dispatches } = createFakeRuntime();
      const reply = vi.fn(async () => ({ messageId: 'om_card_1', chatId: 'oc_ops' }));
      const service = {
        reply,
        send: vi.fn(async () => ({ messageId: 'om_send_1', chatId: 'oc_ops' })),
        update: vi.fn(async () => ({ messageId: 'om_card_1', chatId: 'oc_ops' })),
        addReaction: vi.fn(async () => ({ messageId: 'om_1', reactionId: 'r1', emojiType: 'OK' })),
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '张三'),
        getChat: vi.fn(async () => ({ chatId: 'oc_ops', name: '线上运维群', userCount: 5 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);

      // 1. 根消息（无 threadId、无 rootId）命中正则 -> 首次自动唤起，创建 sess_1
      await coordinator.handle({
        messageId: 'om_root_1',
        chatId: 'oc_ops',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'P0 告警：交易服务 OOM' }),
        senderOpenId: 'ou_zhangsan',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));
      expect(starts).toHaveLength(1);
      expect(dispatches[0].id).toBe('sess_1');

      // 2. 同话题后续未 @ 消息（仍包含 P0 / OOM）-> 不应再次自动触发，同时应静默回填 threadId
      await coordinator.handle({
        messageId: 'om_reply_unmentioned',
        chatId: 'oc_ops',
        chatType: 'group',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        messageType: 'text',
        content: JSON.stringify({ text: '补充日志：还是 P0 OOM 报错' }),
        senderOpenId: 'ou_lisi',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(dispatches).toHaveLength(1);

      // 3. 模拟 daemon 重启后（全新 coordinator 实例），用户在同话题内显式 @ 机器人追问 -> 必须复用 sess_1 且话题内回复
      const restartedCoordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);
      await restartedCoordinator.handle({
        messageId: 'om_reply_explicit_at',
        chatId: 'oc_ops',
        chatType: 'group',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        messageType: 'text',
        content: JSON.stringify({ text: '@_user_1 请继续帮我看堆内存堆栈' }),
        senderOpenId: 'ou_zhangsan',
        senderType: 'user',
        mentions: [{ key: '@_user_1', name: '值班运维机器人', openId: 'ou_self_bot' }]
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(2));
      expect(starts).toHaveLength(1); // 绝未新建会话
      expect(dispatches[1].id).toBe('sess_1');
      expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({
        messageId: 'om_reply_explicit_at',
        replyInThread: true
      }));

      // 4. 另一个全新根消息 -> 属于独立话题，仍然正常自动唤起
      await restartedCoordinator.handle({
        messageId: 'om_root_2',
        chatId: 'oc_ops',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: '另一条独立 P0 告警' }),
        senderOpenId: 'ou_wangwu',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(3));
      expect(starts).toHaveLength(2);
      expect(dispatches[2].id).toBe('sess_2');
    });

    it('uses atomic thread claim to prevent duplicate auto-triggers under concurrent messages and releases pending claim on pre-session failure', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig();
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '并发防重规则',
        botId: botConfig.appId,
        chatId: 'oc_ops',
        chatName: '线上运维群',
        pattern: 'ERROR',
        replyMode: 'thread'
      });

      const { runtime, dispatches } = createFakeRuntime();
      const service = {
        reply: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        send: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        update: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        addReaction: vi.fn(async () => ({ messageId: 'om_x', reactionId: 'r1', emojiType: 'OK' })),
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '成员'),
        getChat: vi.fn(async () => ({ chatId: 'oc_ops', name: '线上运维群', userCount: 5 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);

      // 并发到达同话题的两条首触发消息，只有一条能赢得占位
      await Promise.all([
        coordinator.handle({
          messageId: 'om_race_1',
          chatId: 'oc_ops',
          chatType: 'group',
          rootId: 'om_race_root',
          threadId: 'omt_race',
          messageType: 'text',
          content: JSON.stringify({ text: 'ERROR #1' }),
          senderOpenId: 'ou_a',
          senderType: 'user',
          mentions: []
        }, botConfig),
        coordinator.handle({
          messageId: 'om_race_2',
          chatId: 'oc_ops',
          chatType: 'group',
          rootId: 'om_race_root',
          threadId: 'omt_race',
          messageType: 'text',
          content: JSON.stringify({ text: 'ERROR #2' }),
          senderOpenId: 'ou_b',
          senderType: 'user',
          mentions: []
        }, botConfig)
      ]);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(dispatches).toHaveLength(1);

      // 若首次唤起在启动会话前失败，pending 占位应自动释放，允许后续消息重试成功
      let failOnce = true;
      const flakyRuntime: LarkRuntime = {
        ...runtime,
        async start(input) {
          if (failOnce) {
            failOnce = false;
            throw new Error('temporary agent startup error');
          }
          return runtime.start(input);
        }
      };
      const flakyCoordinator = new LarkMessageCoordinator(flakyRuntime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);
      await flakyCoordinator.handle({
        messageId: 'om_fail_1',
        chatId: 'oc_ops',
        chatType: 'group',
        rootId: 'om_flaky_root',
        threadId: 'omt_flaky',
        messageType: 'text',
        content: JSON.stringify({ text: 'ERROR first attempt' }),
        senderOpenId: 'ou_a',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(dispatches).toHaveLength(1);

      await flakyCoordinator.handle({
        messageId: 'om_fail_2',
        chatId: 'oc_ops',
        chatType: 'group',
        rootId: 'om_flaky_root',
        threadId: 'omt_flaky',
        messageType: 'text',
        content: JSON.stringify({ text: 'ERROR second attempt' }),
        senderOpenId: 'ou_a',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(2));
    });

    it('allows repeated auto-triggers in the same thread when threadTriggerPolicy is explicitly set to every_match', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig();
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '每条都触发',
        botId: botConfig.appId,
        chatId: 'oc_ops',
        chatName: '线上运维群',
        pattern: 'PING',
        replyMode: 'thread',
        threadTriggerPolicy: 'every_match'
      });

      const { runtime, starts, dispatches } = createFakeRuntime();
      const service = {
        reply: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        send: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        update: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        addReaction: vi.fn(async () => ({ messageId: 'om_x', reactionId: 'r1', emojiType: 'OK' })),
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '张三'),
        getChat: vi.fn(async () => ({ chatId: 'oc_ops', name: '线上运维群', userCount: 5 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);
      await coordinator.handle({
        messageId: 'om_em_1',
        chatId: 'oc_ops',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'PING 1' }),
        senderOpenId: 'ou_a',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));

      await coordinator.handle({
        messageId: 'om_em_2',
        chatId: 'oc_ops',
        chatType: 'group',
        rootId: 'om_em_1',
        threadId: 'omt_em_1',
        messageType: 'text',
        content: JSON.stringify({ text: 'PING 2' }),
        senderOpenId: 'ou_b',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(2));
      expect(starts).toHaveLength(1);
      expect(dispatches[1].id).toBe('sess_1');
    });
  });

  describe('#34 ignoredSenderIds filtering in realtime trigger, preview, backfill, and rule persistence', () => {
    it('skips ignored senders in realtime trigger, preview, and backfill while preserving rule CRUD persistence', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig();
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));

      const rule = await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '忽略测试账号告警',
        botId: botConfig.appId,
        chatId: 'oc_ops',
        chatName: '线上运维群',
        pattern: 'ALERT',
        replyMode: 'thread',
        ignoredSenderIds: ['ou_noisy_tester', 'ou_noisy_tester', '  '],
        ignoredSenderNames: { ou_noisy_tester: '压测账号', ou_unknown: '应被过滤' }
      });
      expect(rule.ignoredSenderIds).toEqual(['ou_noisy_tester']);
      expect(rule.ignoredSenderNames).toEqual({ ou_noisy_tester: '压测账号' });

      // 预览匹配标记 skippedIgnoredSender
      const preview = matchLarkTriggerMessages(
        'ALERT',
        'i',
        [
          { messageId: 'm_ignored', text: 'ALERT from tester', senderId: 'ou_noisy_tester', senderType: 'user' },
          { messageId: 'm_normal', text: 'ALERT from oncall', senderId: 'ou_oncall', senderType: 'user' }
        ],
        { ignoredSenderIds: rule.ignoredSenderIds }
      );
      expect(preview.matchedCount).toBe(1);
      expect(preview.results[0]).toEqual({ messageId: 'm_ignored', matched: false, skippedIgnoredSender: true, matches: [] });
      expect(preview.results[1]).toMatchObject({ messageId: 'm_normal', matched: true });

      // 实时监听跳过被忽略成员，放行正常成员
      const { runtime, dispatches } = createFakeRuntime();
      const service = {
        reply: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        send: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        update: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_ops' })),
        addReaction: vi.fn(async () => ({ messageId: 'om_x', reactionId: 'r1', emojiType: 'OK' })),
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '值班同学'),
        getChat: vi.fn(async () => ({ chatId: 'oc_ops', name: '线上运维群', userCount: 5 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;
      const coordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);

      await coordinator.handle({
        messageId: 'om_ignored_1',
        chatId: 'oc_ops',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'ALERT 压测噪音' }),
        senderOpenId: 'ou_noisy_tester',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(dispatches).toHaveLength(0);

      await coordinator.handle({
        messageId: 'om_normal_1',
        chatId: 'oc_ops',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'ALERT 真实告警' }),
        senderOpenId: 'ou_oncall',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));

      // Backfill API 也尊重 ignoredSenderIds（非 force 时跳过）
      const app = await buildApp(runtime as any, {
        lark: {
          env: {},
          config: repos.config,
          listener: stubListenerPool(),
          listeningDisabled: true
        }
      });
      apps.push(app);
      const bf = await app.inject({
        method: 'POST',
        url: '/api/lark/regex-triggers/backfill',
        payload: {
          ruleId: rule.id,
          botId: botConfig.appId,
          chatId: 'oc_ops',
          pattern: 'ALERT',
          replyMode: 'thread',
          messages: [{ messageId: 'om_bf_ignored', text: 'ALERT 压测历史消息', senderId: 'ou_noisy_tester', senderType: 'user' }]
        }
      });
      expect(bf.statusCode).toBe(200);
      expect(bf.json().skippedCount).toBe(1);
      expect(bf.json().triggeredCount).toBe(0);
    });
  });

  describe('#184 three-state senderPolicy, dual-layer permission decoupling, silent skip, and sliding-window rate limit', () => {
    it('keeps 100% backward compatibility for legacy rules and validates specific_members & rateLimitMaxPerMinute', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig();
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));

      // 老规则缺少 senderPolicy / allowedSenderIds / rateLimitMaxPerMinute 时自动兼容为同步机器人白名单
      await repos.config.set(larkRegexTriggersConfigKey, JSON.stringify([{
        id: 'lrt_legacy_1',
        name: '存量老规则',
        enabled: true,
        botId: botConfig.appId,
        chatId: 'oc_ops',
        chatName: '线上运维群',
        pattern: 'P0',
        flags: 'i',
        replyMode: 'thread',
        promptTemplate: '',
        ignoreBotMessages: true,
        ignoredSenderIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }]));
      const loaded = await readLarkRegexTriggerRules(repos.config);
      expect(loaded).toHaveLength(1);
      expect(loaded[0]).toMatchObject({
        id: 'lrt_legacy_1',
        senderPolicy: 'bot_allowlist',
        allowedSenderIds: []
      });
      expect(loaded[0]!.rateLimitMaxPerMinute).toBeUndefined();

      // specific_members 留空 allowedSenderIds 必须被服务端 400 拦截
      await expect(createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '空指定成员规则',
        botId: botConfig.appId,
        chatId: 'oc_ops',
        pattern: 'P0',
        senderPolicy: 'specific_members',
        allowedSenderIds: []
      })).rejects.toMatchObject({ code: 'INVALID_ALLOWED_SENDERS', statusCode: 400 });

      // all_members 默认附带开箱可用的滑动窗口限流推荐值（10 次/分钟），且允许显式调整或设为 0 关闭
      const allMembersRule = await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '公群开放规则',
        botId: botConfig.appId,
        chatId: 'oc_ops',
        pattern: 'BUG',
        senderPolicy: 'all_members'
      });
      expect(allMembersRule.senderPolicy).toBe('all_members');
      expect(allMembersRule.rateLimitMaxPerMinute).toBe(LARK_REGEX_DEFAULT_ALL_MEMBERS_RATE_LIMIT_MAX);

      const disabledLimit = await updateLarkRegexTriggerRule(repos.config, [botConfig], allMembersRule.id, {
        rateLimitMaxPerMinute: 0
      });
      expect(disabledLimit.rateLimitMaxPerMinute).toBe(0);

      await expect(updateLarkRegexTriggerRule(repos.config, [botConfig], allMembersRule.id, {
        rateLimitMaxPerMinute: 999
      })).rejects.toMatchObject({ code: 'INVALID_RATE_LIMIT', statusCode: 400 });
    });

    it('silently skips unauthorized group regex hits under bot_allowlist (no OnIt, no rejection card, releases claim) while preserving @bot rejection feedback', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig({
        allowedUsers: [{ openId: 'ou_admin', name: '管理员' }]
      });
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '同步白名单规则',
        botId: botConfig.appId,
        chatId: 'oc_public',
        chatName: '公群',
        pattern: 'BUG',
        senderPolicy: 'bot_allowlist',
        replyMode: 'thread'
      });

      const { runtime, dispatches } = createFakeRuntime();
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const reply = vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_public' }));
      const send = vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_public' }));
      const addReaction = vi.fn(async () => ({ messageId: 'om_x', reactionId: 'r1', emojiType: 'OnIt' }));
      const service = {
        reply,
        send,
        update: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_public' })),
        addReaction,
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '普通群成员'),
        getChat: vi.fn(async () => ({ chatId: 'oc_public', name: '公群', userCount: 50 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, log, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);

      // 普通成员发消息命中正则（未 @ 机器人）：必须在贴 OnIt 之前静默跳过、绝不发拒信卡片、记录结构化日志并释放话题占位
      await coordinator.handle({
        messageId: 'om_unauth_root',
        chatId: 'oc_public',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: '发现一个 BUG 报错' }),
        senderOpenId: 'ou_member',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => {
        expect(log.info).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'lark_regex_trigger_skipped',
            reason: 'sender_not_in_bot_allowlist',
            messageId: 'om_unauth_root',
            senderOpenId: 'ou_member',
            botOperatorAllowed: false,
            regexTriggerAllowed: false
          }),
          expect.any(String)
        );
      });
      expect(dispatches).toHaveLength(0);
      expect(addReaction).not.toHaveBeenCalled();
      expect(reply).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(await readLarkRegexTriggerHits(repos.config)).toHaveLength(0);
      expect(await readLarkRegexThreadClaims(repos.config)).toHaveLength(0);

      // 同一话题内管理员接着发命中消息：因为前一次静默跳过已释放 pending claim，管理员仍可正常首次触发
      await coordinator.handle({
        messageId: 'om_admin_follow',
        chatId: 'oc_public',
        chatType: 'group',
        rootId: 'om_unauth_root',
        threadId: 'omt_pub_1',
        messageType: 'text',
        content: JSON.stringify({ text: '确认是 BUG 立即处理' }),
        senderOpenId: 'ou_admin',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));
      expect(addReaction).toHaveBeenCalledTimes(1);

      // 显式 @ 机器人的未授权普通成员：保持原有拒绝卡片反馈不变
      await coordinator.handle({
        messageId: 'om_at_unauth',
        chatId: 'oc_public',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: '@_user_1 帮我看下' }),
        senderOpenId: 'ou_member',
        senderType: 'user',
        mentions: [{ key: '@_user_1', name: '值班运维机器人', openId: 'ou_self_bot' }]
      }, botConfig);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
      const rejectPayload = JSON.stringify((reply.mock.calls[1] as any)?.[0]);
      expect(rejectPayload).toContain('当前账号不在机器人白名单中');
      expect(dispatches).toHaveLength(1);
    });

    it('prevents high-risk gate privilege escalation under all_members when highRiskAllowedUsers is empty (strictly uses botOperatorAllowed)', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig({
        allowedUsers: [{ openId: 'ou_admin', name: '管理员' }],
        gateEnabled: true,
        softGateEnabled: true,
        hardGateEnabled: true,
        highRiskAllowedUsers: [],
        highRiskAllowedEmails: [],
        highRiskPattern: 'rm\\s+-rf|sudo'
      });
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '公群问题受理',
        botId: botConfig.appId,
        chatId: 'oc_public',
        chatName: '公群',
        pattern: 'ISSUE',
        senderPolicy: 'all_members',
        replyMode: 'thread'
      });

      const { runtime, dispatches } = createFakeRuntime();
      const service = {
        reply: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_public' })),
        send: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_public' })),
        update: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_public' })),
        addReaction: vi.fn(async () => ({ messageId: 'om_x', reactionId: 'r1', emojiType: 'OnIt' })),
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async (id: string) => id === 'ou_admin' ? '管理员' : '公群普通成员'),
        getChat: vi.fn(async () => ({ chatId: 'oc_public', name: '公群', userCount: 50 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, noopLog, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);

      // 普通群成员命中 all_members 规则：成功创建会话，但高危门禁必须严格保持 authorized=false + 软门禁注入
      await coordinator.handle({
        messageId: 'om_pub_member',
        chatId: 'oc_public',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'ISSUE: 请帮忙执行 sudo 清理' }),
        senderOpenId: 'ou_member',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));
      expect(dispatches[0].riskPolicy).toMatchObject({
        enabled: true,
        authorized: false
      });
      expect(dispatches[0].agentPrompt).toContain('[AgentDock 安全策略 · 自动注入]');

      // 机器人白名单管理员命中同一条 all_members 规则：botOperatorAllowed=true，高危门禁正常授权
      await coordinator.handle({
        messageId: 'om_pub_admin',
        chatId: 'oc_public',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'ISSUE: 管理员运维检查' }),
        senderOpenId: 'ou_admin',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(2));
      expect(dispatches[1].riskPolicy).toMatchObject({
        enabled: true,
        authorized: true
      });
      expect(dispatches[1].agentPrompt).not.toContain('[AgentDock 安全策略 · 自动注入]');
    });

    it('tolerates missing contact scope under all_members while failing closed on highRiskAllowedEmails', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig({
        allowedUsers: [],
        allowedEmails: ['admin@example.com'],
        gateEnabled: true,
        softGateEnabled: true,
        hardGateEnabled: true,
        highRiskAllowedUsers: [],
        highRiskAllowedEmails: ['sec@example.com']
      });
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '公群容错测试',
        botId: botConfig.appId,
        chatId: 'oc_public',
        chatName: '公群',
        pattern: 'HELP',
        senderPolicy: 'all_members',
        replyMode: 'thread'
      });

      const { runtime, dispatches } = createFakeRuntime();
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const getUserEmails = vi.fn(async () => {
        throw new LarkServiceError('LARK_PERMISSION_DENIED', 'no contact:user.email:readonly scope', 403, { upstreamCode: 99991672 });
      });
      const service = {
        reply: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_public' })),
        send: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_public' })),
        update: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_public' })),
        addReaction: vi.fn(async () => ({ messageId: 'om_x', reactionId: 'r1', emojiType: 'OnIt' })),
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => { throw new Error('no contact scope'); }),
        getUserEmails,
        getChat: vi.fn(async () => ({ chatId: 'oc_public', name: '公群', userCount: 50 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, log, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);

      await coordinator.handle({
        messageId: 'om_email_fail_1',
        chatId: 'oc_public',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'HELP 我遇到部署问题' }),
        senderOpenId: 'ou_member',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));
      // 普通触发不因缺通讯录权限报错阻断，但高危门禁严格 fail-closed 判 false
      expect(getUserEmails).toHaveBeenCalledWith('ou_member');
      expect(dispatches[0].riskPolicy).toMatchObject({ enabled: true, authorized: false });
      expect(dispatches[0].agentPrompt).toContain('[AgentDock 安全策略 · 自动注入]');
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'lark_regex_high_risk_email_resolve_failed' }),
        expect.any(String)
      );
    });

    it('enforces specific_members allowlist, ignoredSenderIds blacklist precedence, and bot-sender isolation under all_members', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig({
        allowedUsers: [{ openId: 'ou_admin', name: '管理员' }],
        peerBotsAllowed: false,
        allowedBots: [{ openId: 'ou_trusted_bot', name: '受信告警机器人' }],
        gateEnabled: true,
        hardGateEnabled: true
      });
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));

      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '指定成员规则',
        botId: botConfig.appId,
        chatId: 'oc_spec',
        chatName: '指定群',
        pattern: 'SPEC',
        senderPolicy: 'specific_members',
        allowedSenderIds: ['ou_alice', 'ou_excluded'],
        allowedSenderNames: { ou_alice: '爱丽丝', ou_excluded: '被排除成员' },
        ignoredSenderIds: ['ou_excluded'],
        replyMode: 'thread'
      });

      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '全群默认忽略机器人',
        botId: botConfig.appId,
        chatId: 'oc_bot_iso',
        chatName: '机器人隔离群',
        pattern: 'PING',
        senderPolicy: 'all_members',
        ignoreBotMessages: true,
        replyMode: 'thread'
      });

      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '全群显式允许机器人但受 peerBots 约束',
        botId: botConfig.appId,
        chatId: 'oc_bot_peer',
        chatName: '机器人白名单群',
        pattern: 'WEBHOOK',
        senderPolicy: 'all_members',
        ignoreBotMessages: false,
        replyMode: 'thread'
      });

      const { runtime, dispatches } = createFakeRuntime();
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const addReaction = vi.fn(async () => ({ messageId: 'om_x', reactionId: 'r1', emojiType: 'OnIt' }));
      const reply = vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_spec' }));
      const service = {
        reply,
        send: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_spec' })),
        update: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_spec' })),
        addReaction,
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '爱丽丝'),
        getChat: vi.fn(async () => ({ chatId: 'oc_spec', name: '指定群', userCount: 10 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, log, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);

      // 1. 不在 specific_members 名单内的普通成员：静默跳过 + 日志，无表情无卡片
      await coordinator.handle({
        messageId: 'om_spec_bob',
        chatId: 'oc_spec',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'SPEC 请求' }),
        senderOpenId: 'ou_bob',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(dispatches).toHaveLength(0);
      expect(addReaction).not.toHaveBeenCalled();
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'lark_regex_trigger_skipped', reason: 'sender_not_in_rule_allowlist', senderOpenId: 'ou_bob' }),
        expect.any(String)
      );

      // 2. 同时出现在 allowedSenderIds 与 ignoredSenderIds：黑名单优先，仍被跳过
      await coordinator.handle({
        messageId: 'om_spec_excl',
        chatId: 'oc_spec',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'SPEC 忽略优先' }),
        senderOpenId: 'ou_excluded',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(dispatches).toHaveLength(0);

      // 3. 在 specific_members 名单内的人类成员：成功触发，且因不在 bot allowedUsers，高危门禁仍为 false
      await coordinator.handle({
        messageId: 'om_spec_alice',
        chatId: 'oc_spec',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'SPEC 允许成员' }),
        senderOpenId: 'ou_alice',
        senderType: 'user',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(1));
      expect(dispatches[0].riskPolicy).toMatchObject({ enabled: true, authorized: false });

      // 4. all_members + ignoreBotMessages=true：外部机器人绝不因 all_members 顺带放开
      await coordinator.handle({
        messageId: 'om_bot_blocked_1',
        chatId: 'oc_bot_iso',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'PING from another bot' }),
        senderOpenId: 'ou_trusted_bot',
        senderType: 'app',
        mentions: []
      }, botConfig);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(dispatches).toHaveLength(1);

      // 5. all_members + ignoreBotMessages=false + peerBotsAllowed=false：未在 allowedBots 内的外部机器人仍静默拦截
      await coordinator.handle({
        messageId: 'om_bot_blocked_2',
        chatId: 'oc_bot_peer',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'WEBHOOK from stranger bot' }),
        senderOpenId: 'ou_stranger_bot',
        senderType: 'app',
        mentions: []
      }, botConfig);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(dispatches).toHaveLength(1);
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'lark_regex_trigger_skipped', reason: 'bot_not_allowed', senderOpenId: 'ou_stranger_bot' }),
        expect.any(String)
      );

      // 6. 在 allowedBots 内的受信机器人允许触发，且高危门禁仍为 false
      await coordinator.handle({
        messageId: 'om_bot_ok',
        chatId: 'oc_bot_peer',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: 'WEBHOOK from trusted bot' }),
        senderOpenId: 'ou_trusted_bot',
        senderType: 'app',
        mentions: []
      }, botConfig);
      await vi.waitFor(() => expect(dispatches).toHaveLength(2));
      expect(dispatches[1].riskPolicy).toMatchObject({ enabled: true, authorized: false });
    });

    it('enforces sliding-window rate limiting on all_members rules and recovers after the window slides', async () => {
      // 1. 纯限流器滑动窗口行为校验（拒绝不延长窗口，60s 滑过后恢复配额）
      let nowMs = 100_000;
      const limiter = new LarkRegexRateLimiter(() => nowMs, 60_000);
      expect(limiter.tryAcquire('r1', 2)).toMatchObject({ allowed: true, currentCount: 1, limit: 2 });
      nowMs += 10_000;
      expect(limiter.tryAcquire('r1', 2)).toMatchObject({ allowed: true, currentCount: 2, limit: 2 });
      nowMs += 5_000;
      const blocked = limiter.tryAcquire('r1', 2);
      expect(blocked).toMatchObject({ allowed: false, currentCount: 2, limit: 2 });
      if (!blocked.allowed) expect(blocked.retryAfterMs).toBe(45_000);
      // 首条记录滑出 60s 窗口后恢复
      nowMs += 45_001;
      expect(limiter.tryAcquire('r1', 2)).toMatchObject({ allowed: true, currentCount: 2, limit: 2 });

      // 2. 端到端集成：all_members 规则设置 rateLimitMaxPerMinute=2，第 3 条静默跳过且不贴表情不发卡片
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const botConfig = makeBotConfig({ allowedUsers: [{ openId: 'ou_admin', name: '管理员' }] });
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));
      await createLarkRegexTriggerRule(repos.config, [botConfig], {
        name: '公群限流规则',
        botId: botConfig.appId,
        chatId: 'oc_flood',
        chatName: '公群',
        pattern: 'FLOOD',
        senderPolicy: 'all_members',
        rateLimitMaxPerMinute: 2,
        replyMode: 'thread'
      });

      const { runtime, dispatches } = createFakeRuntime();
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const addReaction = vi.fn(async () => ({ messageId: 'om_x', reactionId: 'r1', emojiType: 'OnIt' }));
      const service = {
        reply: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_flood' })),
        send: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_flood' })),
        update: vi.fn(async () => ({ messageId: 'om_card', chatId: 'oc_flood' })),
        addReaction,
        deleteReaction: vi.fn(async () => undefined),
        getUserName: vi.fn(async () => '成员'),
        getChat: vi.fn(async () => ({ chatId: 'oc_flood', name: '公群', userCount: 50 })),
        listChats: vi.fn(async () => ({ items: [], hasMore: false }))
      } as any;

      const coordinator = new LarkMessageCoordinator(runtime, service, log, () => 0, 'ou_self_bot', undefined, createMemoryCardMappings() as any, repos.config);

      for (const idx of [1, 2, 3]) {
        await coordinator.handle({
          messageId: `om_flood_${idx}`,
          chatId: 'oc_flood',
          chatType: 'group',
          messageType: 'text',
          content: JSON.stringify({ text: `FLOOD msg #${idx}` }),
          senderOpenId: `ou_user_${idx}`,
          senderType: 'user',
          mentions: []
        }, botConfig);
      }

      await vi.waitFor(() => {
        expect(log.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'lark_regex_trigger_rate_limited',
            reason: 'rate_limited',
            messageId: 'om_flood_3',
            limit: 2
          }),
          expect.any(String)
        );
      });
      expect(dispatches).toHaveLength(2);
      expect(addReaction).toHaveBeenCalledTimes(2);
      const hits = await readLarkRegexTriggerHits(repos.config);
      expect(hits).toHaveLength(2);
    });

    it('reports sender-policy interception diagnostics in POST /api/lark/regex-triggers/preview', async () => {
      const repos = createRepositories(':memory:');
      repositories.push(repos);
      const { runtime } = createFakeRuntime();
      const botConfig = makeBotConfig({
        allowedUsers: [{ openId: 'ou_admin', name: '管理员' }]
      });
      await repos.config.set('lark.bots', JSON.stringify([botConfig]));

      const app = await buildApp(runtime as any, {
        lark: {
          env: {},
          config: repos.config,
          listener: stubListenerPool(),
          listeningDisabled: true
        }
      });
      apps.push(app);

      const sampleMessages = [
        { messageId: 'm_admin', text: 'P0 告警：管理员发出', senderId: 'ou_admin', senderType: 'user' },
        { messageId: 'm_member', text: 'P0 告警：普通成员发出', senderId: 'ou_member', senderType: 'user' },
        { messageId: 'm_miss', text: '普通闲聊', senderId: 'ou_member', senderType: 'user' }
      ];

      // 1. bot_allowlist：普通成员命中但标记将被拦截
      const resBotAllowlist = await app.inject({
        method: 'POST',
        url: '/api/lark/regex-triggers/preview',
        payload: {
          botId: botConfig.appId,
          pattern: 'P0',
          flags: 'i',
          senderPolicy: 'bot_allowlist',
          messages: sampleMessages
        }
      });
      expect(resBotAllowlist.statusCode).toBe(200);
      expect(resBotAllowlist.json()).toMatchObject({
        valid: true,
        matchedCount: 2,
        blockedBySenderPolicyCount: 1
      });
      expect(resBotAllowlist.json().results[0].blockedBySenderPolicy).toBeUndefined();
      expect(resBotAllowlist.json().results[1]).toMatchObject({
        messageId: 'm_member',
        matched: true,
        blockedBySenderPolicy: true,
        senderBlockReason: 'bot_allowlist_blocked'
      });

      // 2. all_members：全群人类成员均不再被拦截
      const resAllMembers = await app.inject({
        method: 'POST',
        url: '/api/lark/regex-triggers/preview',
        payload: {
          botId: botConfig.appId,
          pattern: 'P0',
          flags: 'i',
          senderPolicy: 'all_members',
          messages: sampleMessages
        }
      });
      expect(resAllMembers.statusCode).toBe(200);
      expect(resAllMembers.json()).toMatchObject({
        valid: true,
        matchedCount: 2,
        blockedBySenderPolicyCount: 0
      });

      // 3. specific_members：仅 ou_member 放行，ou_admin 标记被发送人策略拦截
      const resSpecific = await app.inject({
        method: 'POST',
        url: '/api/lark/regex-triggers/preview',
        payload: {
          botId: botConfig.appId,
          pattern: 'P0',
          flags: 'i',
          senderPolicy: 'specific_members',
          allowedSenderIds: ['ou_member'],
          messages: sampleMessages
        }
      });
      expect(resSpecific.statusCode).toBe(200);
      expect(resSpecific.json()).toMatchObject({
        valid: true,
        matchedCount: 2,
        blockedBySenderPolicyCount: 1
      });
      expect(resSpecific.json().results[0]).toMatchObject({
        messageId: 'm_admin',
        matched: true,
        blockedBySenderPolicy: true,
        senderBlockReason: 'specific_members_blocked'
      });
      expect(resSpecific.json().results[1].blockedBySenderPolicy).toBeUndefined();
    });
  });
});
