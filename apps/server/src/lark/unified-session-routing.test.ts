import { describe, expect, it, vi } from 'vitest';
import type { Session } from '@agent-dock/agent-dock-shared';
import type { StoredLarkConfig } from './config.js';
import { LarkMessageCoordinator, type LarkMessageEvent, type LarkRuntime } from './listener.js';
import type { LarkCardService } from './service.js';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'ses_1',
    agentId: 'codex',
    state: 'idle',
    cwd: '/tmp/work',
    permissionMode: 'full-trust',
    runId: 'run_1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
}

function makeConfig(overrides: Partial<StoredLarkConfig> = {}): StoredLarkConfig {
  return {
    appId: 'cli_route_bot',
    appSecret: 'sec_route_bot',
    name: '路由测试机器人',
    defaultAgentId: 'codex',
    preInjectPrompt: '',
    listening: true,
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    groupSessionScope: 'chat',
    sessionRoute: 'isolated',
    mainRouteFallback: 'isolated',
    pushIntervalMs: 1000,
    traceLimit: 50,
    hideTraceOnComplete: true,
    quietReply: true,
    reactionResponseEnabled: false,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: true,
    highRiskAllowedUsers: [],
    highRiskAllowedEmails: [],
    highRiskPattern: '',
    gateEnabled: false,
    softGateEnabled: false,
    hardGateEnabled: false,
    hookTrustConfirmed: false,
    ...overrides
  };
}

function makeHarness(options: {
  mainSession?: Session;
  appOwnerOpenId?: string;
  appOwnerError?: boolean;
} = {}) {
  const sessions: Session[] = options.mainSession ? [options.mainSession] : [];
  const started: Array<Record<string, unknown>> = [];
  const dispatched: Array<{ sessionId: string; prompt: string }> = [];
  const stopped: string[] = [];
  const sentTexts: Array<Record<string, unknown>> = [];
  const sentCards: Array<Record<string, unknown>> = [];
  const listeners = new Map<string, Array<(event: any) => void>>();

  const runtime: LarkRuntime = {
    async start(input) {
      started.push(input as Record<string, unknown>);
      const created = makeSession({
        id: `ses_iso_${started.length}`,
        agentId: input.agentId,
        source: input.source,
        sourceId: input.sourceId,
        ...(input.orchestratorMode ? { orchestratorMode: input.orchestratorMode } : {})
      });
      sessions.push(created);
      return created;
    },
    async getSession(id) {
      return sessions.find(s => s.id === id);
    },
    async listSessions() {
      return [...sessions];
    },
    async stop(id) {
      stopped.push(id);
      const target = sessions.find(s => s.id === id);
      if (target) target.state = 'stopped';
      return target ?? makeSession({ id, state: 'stopped' });
    },
    async dispatch(sessionId, prompt) {
      dispatched.push({ sessionId, prompt });
      const taskId = `task_${dispatched.length}`;
      queueMicrotask(() => {
        for (const fn of [...(listeners.get(sessionId) ?? [])]) {
          fn({ type: 'task', data: { task: { id: taskId, status: 'completed', finalText: `ok:${sessionId}` } } });
        }
      });
      return { id: taskId, status: 'queued' };
    },
    async send(sessionId, prompt) {
      dispatched.push({ sessionId, prompt });
      return { finalText: `ok:${sessionId}` };
    },
    subscribe(sessionId, listener) {
      const list = listeners.get(sessionId) ?? [];
      list.push(listener);
      listeners.set(sessionId, list);
      return () => {
        const cur = listeners.get(sessionId);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    }
  };

  const service = {
    getBotOpenId: vi.fn(async () => 'ou_bot_self'),
    getAppOwner: vi.fn(async () => {
      if (options.appOwnerError) throw new Error('no app info permission');
      return options.appOwnerOpenId ? { openId: options.appOwnerOpenId } : {};
    }),
    addReaction: vi.fn(async () => ({ reactionId: 'r_1' })),
    deleteReaction: vi.fn(async () => undefined),
    reply: vi.fn(async (input: Record<string, unknown>) => { sentCards.push(input); return { messageId: `om_card_${sentCards.length}` }; }),
    send: vi.fn(async (input: Record<string, unknown>) => { sentCards.push(input); return { messageId: `om_card_${sentCards.length}` }; }),
    update: vi.fn(async () => undefined),
    replyText: vi.fn(async (input: Record<string, unknown>) => { sentTexts.push(input); return { messageId: `om_txt_${sentTexts.length}` }; }),
    sendText: vi.fn(async (input: Record<string, unknown>) => { sentTexts.push(input); return { messageId: `om_txt_${sentTexts.length}` }; }),
    listChatMessages: vi.fn(async () => ({ items: [] })),
    listChats: vi.fn(async () => ({ items: [] })),
    listChatMembers: vi.fn(async () => ({ items: [] }))
  } as unknown as LarkCardService;

  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let activeMain: Session | undefined = options.mainSession;
  const coordinator = new LarkMessageCoordinator(
    runtime,
    service,
    log,
    () => 0,
    'ou_bot_self',
    async () => false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => activeMain
  );

  return {
    coordinator,
    started,
    dispatched,
    stopped,
    sentTexts,
    sentCards,
    service,
    setMainSession(next: Session | undefined) { activeMain = next; }
  };
}

function makeGroupMessage(overrides: Partial<LarkMessageEvent> = {}): LarkMessageEvent {
  return {
    messageId: 'om_msg_1',
    chatId: 'oc_group_1',
    chatType: 'group',
    messageType: 'text',
    content: JSON.stringify({ text: '@_user_1 帮我看一下' }),
    senderOpenId: 'ou_owner',
    senderType: 'user',
    mentions: [{ key: '@_user_1', name: '路由测试机器人', openId: 'ou_bot_self' }],
    ...overrides
  };
}

describe('Lark bot unified session routing (#104)', () => {
  it('routes allowlisted human user into active Main Session without clobbering SuperAgent orchestratorMode or stopping Main Session on config change', async () => {
    const mainSession = makeSession({
      id: 'ses_main_active',
      source: 'assistant-main',
      orchestratorMode: 'on'
    });
    const h = makeHarness({ mainSession });
    const config = makeConfig({
      sessionRoute: 'main',
      allowedUsers: [{ openId: 'ou_member', name: '成员' }],
      superagent: { defaultMode: 'off', deliveryFormat: 'agent_text', orchestratorReplyMode: 'final_only', subtaskVisibility: 'milestones', threadCollapse: true }
    });

    await h.coordinator.handle(makeGroupMessage({ messageId: 'om_m1', senderOpenId: 'ou_member' }), config);
    await vi.waitFor(() => expect(h.dispatched).toHaveLength(1));

    expect(h.dispatched[0]?.sessionId).toBe('ses_main_active');
    expect(h.started).toHaveLength(0);
    // 主会话的 SuperAgent 编排状态绝不被覆盖
    expect(mainSession.orchestratorMode).toBe('on');

    // 即使之后修改机器人默认 Agent/模型配置，也绝不能误停主会话
    await h.coordinator.handle(
      makeGroupMessage({ messageId: 'om_m2', senderOpenId: 'ou_member' }),
      { ...config, defaultAgentId: 'claude', defaultModel: 'sonnet' }
    );
    await vi.waitFor(() => expect(h.dispatched).toHaveLength(2));
    expect(h.stopped).toEqual([]);
  });

  it('enforces owner-only security guardrail when no allowlist is configured (non-owner and bots fall back to isolated)', async () => {
    const mainSession = makeSession({ id: 'ses_main_owner', source: 'assistant-main' });
    const h = makeHarness({ mainSession, appOwnerOpenId: 'ou_owner' });
    const config = makeConfig({ sessionRoute: 'main', allowedUsers: [], allowedEmails: [] });

    // 应用创建者本人 -> 进入主会话
    await h.coordinator.handle(makeGroupMessage({ messageId: 'om_owner_1', senderOpenId: 'ou_owner' }), config);
    await vi.waitFor(() => expect(h.dispatched).toHaveLength(1));
    expect(h.dispatched[0]?.sessionId).toBe('ses_main_owner');

    // 群内其他陌生人 -> fail-closed 自动回退独立会话，绝不污染主会话
    await h.coordinator.handle(makeGroupMessage({ messageId: 'om_other_1', senderOpenId: 'ou_colleague' }), config);
    await vi.waitFor(() => expect(h.dispatched).toHaveLength(2));
    expect(h.dispatched[1]?.sessionId).toBe('ses_iso_1');
    expect(h.started).toHaveLength(1);

    // 机器人发送者 -> 绝不进入主会话，自动回退独立会话
    await h.coordinator.handle(
      makeGroupMessage({ messageId: 'om_bot_1', senderOpenId: 'ou_peer_bot', senderType: 'app' }),
      config
    );
    await vi.waitFor(() => expect(h.dispatched).toHaveLength(3));
    expect(h.dispatched[2]?.sessionId).not.toBe('ses_main_owner');
  });

  it('handles missing or stopped Main Session via configurable mainRouteFallback (isolated vs reject)', async () => {
    const h = makeHarness({ mainSession: undefined, appOwnerOpenId: 'ou_owner' });

    // 1. mainRouteFallback='isolated'：自动回退独立会话
    await h.coordinator.handle(
      makeGroupMessage({ messageId: 'om_fb_1', senderOpenId: 'ou_owner' }),
      makeConfig({ sessionRoute: 'main', mainRouteFallback: 'isolated' })
    );
    await vi.waitFor(() => expect(h.dispatched).toHaveLength(1));
    expect(h.dispatched[0]?.sessionId).toBe('ses_iso_1');

    // 2. mainRouteFallback='reject'：不建独立会话，返回清晰错误提示
    await h.coordinator.handle(
      makeGroupMessage({ messageId: 'om_rej_1', senderOpenId: 'ou_owner' }),
      makeConfig({ sessionRoute: 'main', mainRouteFallback: 'reject', quietReply: true })
    );
    await vi.waitFor(() => expect(h.sentTexts.length + h.sentCards.length).toBeGreaterThanOrEqual(2));
    expect(h.dispatched).toHaveLength(1);
    const allReplies = JSON.stringify([...h.sentTexts, ...h.sentCards]);
    expect(allReplies).toContain('没有活跃的主会话');
  });

  it('creates a brand-new session on every turn when groupSessionScope=per_turn (#104)', async () => {
    const h = makeHarness();
    const config = makeConfig({ sessionRoute: 'isolated', groupSessionScope: 'per_turn' });

    await h.coordinator.handle(makeGroupMessage({ messageId: 'om_turn_1', senderOpenId: 'ou_owner' }), config);
    await vi.waitFor(() => expect(h.dispatched).toHaveLength(1));

    await h.coordinator.handle(makeGroupMessage({ messageId: 'om_turn_2', senderOpenId: 'ou_owner' }), config);
    await vi.waitFor(() => expect(h.dispatched).toHaveLength(2));

    expect(h.started).toHaveLength(2);
    expect(h.dispatched[0]?.sessionId).toBe('ses_iso_1');
    expect(h.dispatched[1]?.sessionId).toBe('ses_iso_2');
    expect(h.started[0]?.sourceId).toBe('cli_route_bot:oc_group_1:group:turn:om_turn_1');
    expect(h.started[1]?.sourceId).toBe('cli_route_bot:oc_group_1:group:turn:om_turn_2');
  });
});
