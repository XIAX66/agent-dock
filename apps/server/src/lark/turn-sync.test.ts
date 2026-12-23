import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type {
  AgentEvent,
  RepositoryBundle,
  RuntimeTurnEvent,
  RuntimeTurnStartedEvent,
  Session,
  TaskRecord
} from '@agent-dock/agent-dock-shared';
import { saveLarkConfig, type SaveLarkConfigInput } from './config.js';
import { LarkAgentToolCapabilityRegistry, LarkAgentToolsService, larkGroupToolsPrompt } from './agent-tools.js';
import {
  createHandoverLookup,
  larkHandoverChannel,
  parseLarkSessionSourceBinding,
  saveSessionTurnSyncOverride
} from './handover-binding.js';
import type { HandoverCatLike } from './kitten-handover.js';
import { LARK_ASK_CARD_CHANNEL } from './ask-user-question-card.js';
import { LARK_OUTPUT_PLUGIN_CARD_CHANNEL } from './output-plugins/index.js';
import { larkChatProjectChannel } from './project-binding.js';
import { LarkMessageCoordinator } from './listener.js';
import { registerLarkRoutes } from './routes.js';
import { buildLarkCard, createLarkCardService, LarkServiceError, type LarkChatMessage } from './service.js';
import { LarkTurnTracker } from './turn-tracker.js';
import {
  classifyTurnSource,
  formatSyncedTaskName,
  isSilentScheduledOutput,
  larkSyncCardChannel,
  LarkTurnSyncService,
  parseLarkThreadScope,
  redactSensitiveContent,
  type LarkTurnSyncCardPort,
  type LarkTurnSyncRuntime
} from './turn-sync.js';

const bundles: RepositoryBundle[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
  bundles.splice(0).forEach(bundle => bundle.close());
});

function createTestRepos() {
  const bundle = createRepositories(':memory:');
  bundles.push(bundle);
  return bundle;
}

async function seedBot(repos: RepositoryBundle, overrides: SaveLarkConfigInput = {}) {
  return (await saveLarkConfig(repos.config, undefined, {
    appId: 'cli_bot',
    appSecret: 'super-secret-value-999',
    name: '小猫机器人',
    defaultAgentId: 'claude',
    listening: true,
    pushIntervalMs: 500,
    ...overrides
  }))[0]!;
}

async function bindHandover(
  repos: RepositoryBundle,
  input: { appId?: string; chatId?: string; sessionId: string; name?: string; turnSync?: Record<string, unknown> }
) {
  const appId = input.appId ?? 'cli_bot';
  const chatId = input.chatId ?? 'oc_handover_group';
  const channel = larkHandoverChannel(appId);
  await repos.channelMappings.save({
    id: `${channel}:${chatId}`,
    channel,
    externalId: chatId,
    sessionId: input.sessionId,
    extra: JSON.stringify({
      appId,
      chatId,
      sessionId: input.sessionId,
      name: input.name ?? '小猫 · AgentDock',
      ...(input.turnSync ? { turnSync: input.turnSync } : {})
    }),
    createdAt: new Date().toISOString()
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
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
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

function fakeCardService(options: {
  threadMessages?: Record<string, LarkChatMessage[]>;
} = {}) {
  let seq = 0;
  const send = vi.fn(async (input?: { chatId?: string; receiveId?: string }) => ({ messageId: `om_card_${++seq}`, chatId: input?.chatId ?? input?.receiveId ?? 'oc_handover_group' }));
  const reply = vi.fn(async (_input: { messageId: string; replyInThread?: boolean; idempotencyKey?: string }) => ({ messageId: `om_reply_card_${++seq}`, chatId: 'oc_handover_group' }));
  const update = vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId, chatId: 'oc_handover_group' }));
  const sendText = vi.fn(async (input?: { chatId?: string; receiveId?: string }) => ({ messageId: `om_text_${++seq}`, chatId: input?.chatId ?? input?.receiveId ?? 'oc_handover_group' }));
  const replyText = vi.fn(async (_input: { messageId: string; text: string; replyInThread?: boolean; idempotencyKey?: string }) => ({ messageId: `om_reply_text_${++seq}`, chatId: 'oc_handover_group' }));
  const sendInteractiveCard = vi.fn(async (input?: { chatId?: string; receiveId?: string }) => ({ messageId: `om_plugin_${++seq}`, chatId: input?.chatId ?? input?.receiveId ?? 'oc_handover_group' }));
  const replyInteractiveCard = vi.fn(async (_input: { messageId: string; card: Record<string, unknown>; replyInThread?: boolean; idempotencyKey?: string }) => ({ messageId: `om_reply_plugin_${++seq}`, chatId: 'oc_handover_group' }));
  const listChatMessages = vi.fn(async (input: { threadId?: string; chatId?: string; order?: 'asc' | 'desc'; pageSize?: number; pageToken?: string }) => ({
    items: (input.threadId ? options.threadMessages?.[input.threadId] : undefined) ?? [],
    hasMore: false
  }));
  return {
    send,
    reply,
    update,
    sendText,
    replyText,
    sendInteractiveCard,
    replyInteractiveCard,
    listChatMessages
  } satisfies LarkTurnSyncCardPort;
}

function makeLarkThreadMessage(overrides: Partial<LarkChatMessage> & { messageId: string }): LarkChatMessage {
  return {
    chatId: 'oc_normal_grp',
    threadId: 'omt_topic_1',
    messageType: 'text',
    createTime: '1700000000000',
    sender: { id: 'ou_user_1', type: 'user', name: '测试用户' },
    rawContent: JSON.stringify({ text: '话题消息' }),
    mentions: [],
    deleted: false,
    updated: false,
    ...overrides
  };
}

describe('turn sync classification & safety helpers', () => {
  it('classifies supervision (review/plan/failed/user_stopped), web, schedule, and maintenance turns accurately', () => {
    expect(classifyTurnSource({
      taskOrigin: 'injected',
      prompt: '📋 督办 · 1 个事项有变化',
      sentPrompt: '以下是 daemon 汇总的督办信号。\n- [review] 修复登录：侧边会话这一轮结束，等待验收'
    })).toMatchObject({ category: 'supervision', badge: '🐾 小猫督办', detailLabel: '验收督办' });

    expect(classifyTurnSource({
      taskOrigin: 'injected',
      prompt: '📋 督办 · 1 个事项有变化',
      sentPrompt: '- [failed] 构建流水线：侧边会话失败'
    })).toMatchObject({ category: 'supervision', detailLabel: '异常预警' });

    expect(classifyTurnSource({
      taskOrigin: 'injected',
      prompt: '📋 督办 · 1 个事项有变化',
      sentPrompt: '- [plan] 新功能方案：计划待确认'
    })).toMatchObject({ category: 'supervision', detailLabel: '计划待确认' });

    expect(classifyTurnSource({
      taskOrigin: 'injected',
      prompt: '⏸ 用户已停止 · 1 个事项'
    })).toMatchObject({ category: 'supervision', detailLabel: '已暂停' });

    expect(classifyTurnSource({
      taskOrigin: 'schedule',
      prompt: '[AgentDock 定时任务 sch_1 · 每日巡检 · 第 3 次触发]\n检查构建状态'
    })).toMatchObject({ category: 'schedule', badge: '⏰ 定时任务' });

    expect(classifyTurnSource({
      prompt: '[AgentDock 定时任务 sch_legacy · 巡检 · 第 1 次触发]\n检查'
    })).toMatchObject({ category: 'schedule', badge: '⏰ 定时任务' });

    expect(classifyTurnSource({ prompt: '在网页端问个问题' })).toMatchObject({ category: 'web', badge: '💻 网页同步' });
    expect(classifyTurnSource({ taskOrigin: 'board-mention', prompt: '看板讨论' })).toMatchObject({ category: 'web', badge: '💻 网页同步 · 看板' });
    expect(classifyTurnSource({ taskOrigin: 'maintenance', prompt: '整理便签' })).toMatchObject({ category: 'maintenance', badge: '🧹 整理维护' });
    expect(classifyTurnSource({ taskOrigin: 'handoff', prompt: '交接说明' })).toMatchObject({ category: 'maintenance', badge: '🧹 交接说明' });
  });

  it('detects silent scheduled outputs conservatively without swallowing alerts or failures', () => {
    expect(isSilentScheduledOutput('', 'completed')).toBe(true);
    expect(isSilentScheduledOutput('HEARTBEAT_OK', 'completed')).toBe(true);
    expect(isSilentScheduledOutput('本次无异常。', 'completed')).toBe(true);
    expect(isSilentScheduledOutput('一切正常', 'completed')).toBe(true);
    expect(isSilentScheduledOutput('No updates.', 'completed')).toBe(true);

    // 失败、异常词或实质内容绝不过滤
    expect(isSilentScheduledOutput('HEARTBEAT_OK', 'failed')).toBe(false);
    expect(isSilentScheduledOutput('发现 2 条报错异常，请立即处理', 'completed')).toBe(false);
    expect(isSilentScheduledOutput('已巡检 3 个仓库，新增 2 条 PR 待 review：#120、#121。', 'completed')).toBe(false);
  });

  it('redacts secrets and internal tokens without corrupting public IDs', () => {
    const raw = '群 oc_123 bot cli_bot secret=super-secret-value-999 agentdock_group_tools_token=v1.abcdefghijklmnopqrstuvwxyz0123456789 Authorization: Bearer tok_xyz_999';
    const cleaned = redactSensitiveContent(raw, ['super-secret-value-999']);
    expect(cleaned).toContain('oc_123');
    expect(cleaned).toContain('cli_bot');
    expect(cleaned).not.toContain('super-secret-value-999');
    expect(cleaned).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    expect(cleaned).not.toContain('tok_xyz_999');
    expect(cleaned).toContain('[REDACTED]');

    const pemRaw = [
      'key=-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----',
      'client_assertion=eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJjbGlfMSJ9.sig123456',
      'inline=eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiJjbGlfMSJ9.sigabcdef'
    ].join(' ');
    const pemCleaned = redactSensitiveContent(pemRaw);
    expect(pemCleaned).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC');
    expect(pemCleaned).not.toContain('BEGIN PRIVATE KEY');
    expect(pemCleaned).not.toContain('sig123456');
    expect(pemCleaned).not.toContain('sigabcdef');
    expect(pemCleaned).toContain('[REDACTED_PRIVATE_KEY]');
    expect(pemCleaned).toContain('[redacted_jwt]');
  });

  it('renders sourceBadge tag and summary prefix in buildLarkCard', () => {
    const card = buildLarkCard({
      state: 'completed',
      readOnly: true,
      sourceBadge: { label: '🐾 小猫督办', color: 'purple' },
      taskName: '验收督办 · 1 个事项有变化',
      markdown: '验收通过，已关闭便签。'
    });
    expect(card.config.summary.content).toContain('[🐾 小猫督办]');
    const badgeEl = card.body.elements.find((el: any) => el.element_id === 'task_source_badge') as any;
    expect(badgeEl?.text?.content).toContain("<text_tag color='purple'>🐾 小猫督办</text_tag>");
    // readOnly=true 不渲染交互按钮
    expect(card.body.elements.some((el: any) => el.element_id === 'task_action_row')).toBe(false);
  });

  it('formats schedule, web question, and supervision task names cleanly', () => {
    const schSource = classifyTurnSource({ taskOrigin: 'schedule', prompt: '[AgentDock 定时任务 sch_1 · 晚间巡检 · 第 2 次触发]\n检查接口' });
    expect(formatSyncedTaskName('[AgentDock 定时任务 sch_1 · 晚间巡检 · 第 2 次触发]\n检查接口', schSource)).toBe('晚间巡检 · 第 2 次触发');

    const webSource = classifyTurnSource({ prompt: '帮我看下刚才那条 PR 的测试结果' });
    expect(formatSyncedTaskName('帮我看下刚才那条 PR 的测试结果', webSource)).toBe('问：帮我看下刚才那条 PR 的测试结果');

    const supSource = classifyTurnSource({ taskOrigin: 'injected', prompt: '📋 督办 · 1 个事项有变化', sentPrompt: '- [review] 登录重构：等待验收' });
    expect(formatSyncedTaskName('📋 督办 · 1 个事项有变化', supSource)).toBe('验收督办 · 1 个事项有变化');
  });
});

describe('LarkTurnSyncService', () => {
  it('syncs supervision, web, and substantive schedule turns to bound handover group main thread, while skipping maintenance by default', async () => {
    const repos = createTestRepos();
    await seedBot(repos);
    await bindHandover(repos, { sessionId: 'ses_main' });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_main', source: 'assistant-main' });
    const cardService = fakeCardService();
    const tracker = new LarkTurnTracker();
    const service = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    service.start();
    cleanups.push(() => service.close());

    // 1) 系统督办轮次 -> 默认同步
    runtime.addTask({
      id: 'task_sup',
      sessionId: 'ses_main',
      prompt: '📋 督办 · 1 个事项有变化',
      sentPrompt: '以下是 daemon 汇总的督办信号。\n- [review] 登录重构：等待验收',
      status: 'completed',
      origin: 'injected',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const supOutcome = await service.handleTurnEvent({
      id: 'tevt_1',
      kind: 'completed',
      sessionId: 'ses_main',
      taskId: 'task_sup',
      agentId: 'claude',
      taskOrigin: 'injected',
      durationMs: 4_200,
      summary: '验收通过，单测全绿！',
      timestamp: new Date().toISOString()
    });
    expect(supOutcome).toMatchObject({ action: 'synced_card', category: 'supervision', chatId: 'oc_handover_group' });
    expect(cardService.send).toHaveBeenCalledTimes(1);
    expect(cardService.send.mock.calls[0]![0]).toMatchObject({
      chatId: 'oc_handover_group',
      state: 'completed',
      readOnly: true,
      sourceBadge: { label: '🐾 小猫督办', color: 'purple' }
    });
    // 出站 messageId 自动登记到防自激集合
    expect(tracker.isOutboundMessage('om_card_1')).toBe(true);

    // 2) Web 端对话轮次 -> 默认同步
    runtime.addTask({
      id: 'task_web',
      sessionId: 'ses_main',
      prompt: '帮我查下今天的构建状态',
      status: 'completed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const webOutcome = await service.handleTurnEvent({
      id: 'tevt_2',
      kind: 'completed',
      sessionId: 'ses_main',
      taskId: 'task_web',
      agentId: 'claude',
      durationMs: 2_500,
      summary: '今日 3 次构建全部成功。',
      timestamp: new Date().toISOString()
    });
    expect(webOutcome).toMatchObject({ action: 'synced_card', category: 'web' });
    expect(cardService.send).toHaveBeenCalledTimes(2);
    expect(cardService.send.mock.calls[1]![0]).toMatchObject({
      sourceBadge: { label: '💻 网页同步', color: 'blue' }
    });

    // 3) 定时任务轮次（有实质输出）-> 默认同步；静默无动作 -> 自动过滤
    runtime.addTask({
      id: 'task_sch_silent',
      sessionId: 'ses_main',
      prompt: '[AgentDock 定时任务 sch_1 · 巡检 · 第 1 次触发]\n巡检线上',
      status: 'completed',
      origin: 'schedule',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const silentOutcome = await service.handleTurnEvent({
      id: 'tevt_3',
      kind: 'completed',
      sessionId: 'ses_main',
      taskId: 'task_sch_silent',
      agentId: 'claude',
      taskOrigin: 'schedule',
      summary: 'HEARTBEAT_OK',
      timestamp: new Date().toISOString()
    });
    expect(silentOutcome).toEqual({ action: 'skipped', reason: 'silent_schedule' });
    expect(cardService.send).toHaveBeenCalledTimes(2);

    runtime.addTask({
      id: 'task_sch_real',
      sessionId: 'ses_main',
      prompt: '[AgentDock 定时任务 sch_1 · 巡检 · 第 2 次触发]\n巡检线上',
      status: 'completed',
      origin: 'schedule',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const schOutcome = await service.handleTurnEvent({
      id: 'tevt_4',
      kind: 'completed',
      sessionId: 'ses_main',
      taskId: 'task_sch_real',
      agentId: 'claude',
      taskOrigin: 'schedule',
      summary: '巡检发现 1 个超时告警：API 延迟 3.2s。',
      timestamp: new Date().toISOString()
    });
    expect(schOutcome).toMatchObject({ action: 'synced_card', category: 'schedule' });
    expect(cardService.send).toHaveBeenCalledTimes(3);
    expect(cardService.send.mock.calls[2]![0]).toMatchObject({
      sourceBadge: { label: '⏰ 定时任务', color: 'orange' }
    });

    // 4) 整理维护轮次 -> 默认关闭
    const maintOutcome = await service.handleTurnEvent({
      id: 'tevt_5',
      kind: 'completed',
      sessionId: 'ses_main',
      taskId: 'task_maint',
      agentId: 'claude',
      taskOrigin: 'maintenance',
      summary: '已折叠 8 张已关闭便签。',
      timestamp: new Date().toISOString()
    });
    expect(maintOutcome).toEqual({ action: 'skipped', reason: 'category_disabled:maintenance' });
    expect(cardService.send).toHaveBeenCalledTimes(3);
  });

  it('follows main kitten lineage after handoff (Gen 2 inherits Gen 1 handover group)', async () => {
    const repos = createTestRepos();
    await seedBot(repos);
    await bindHandover(repos, { sessionId: 'ses_gen1', chatId: 'oc_kitten_group' });

    const lineage: HandoverCatLike[] = [
      { id: 'acat_1', familyId: 'fam_1', generation: 1, sessionId: 'ses_gen1', name: '第一代猫', state: 'retired' },
      { id: 'acat_2', familyId: 'fam_1', generation: 2, sessionId: 'ses_gen2', name: '第二代猫', state: 'active' }
    ];
    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_gen2', source: 'assistant-main' });
    const cardService = fakeCardService();
    const service = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardService,
      getLineage: () => lineage,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    service.start();
    cleanups.push(() => service.close());

    const outcome = await service.handleTurnEvent({
      id: 'tevt_gen2',
      kind: 'completed',
      sessionId: 'ses_gen2',
      taskId: 'task_gen2',
      agentId: 'claude',
      taskOrigin: 'injected',
      summary: '第 2 代小猫已完成督办验收。',
      timestamp: new Date().toISOString()
    });
    expect(outcome).toMatchObject({ action: 'synced_card', chatId: 'oc_kitten_group', category: 'supervision' });
  });

  it('deduplicates when Agent already called group send to the same bound chat during the turn (quietReply & streaming)', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: true });
    await bindHandover(repos, { sessionId: 'ses_quiet', chatId: 'oc_same_chat' });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_quiet' });
    const cardService = fakeCardService();
    const tracker = new LarkTurnTracker();
    let clock = 1_700_000_000_000;
    const service = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      nowMs: () => clock,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    service.start();
    cleanups.push(() => service.close());

    // 同轮调用 group send 发到同一个 chatId -> 跳过重复文本同步（0 次发送）
    await service.handleTurnStart({
      sessionId: 'ses_quiet',
      taskId: 'task_dedup_1',
      prompt: '📋 督办 · 1 个事项有变化',
      agentId: 'claude',
      taskOrigin: 'injected',
      timestamp: new Date(clock).toISOString()
    });
    clock += 500;
    tracker.recordGroupSend({
      sessionId: 'ses_quiet',
      appId: 'cli_bot',
      chatId: 'oc_same_chat',
      messageId: 'om_manual_group_send',
      timestamp: clock,
      final: true
    });
    clock += 500;
    const dedupOutcome = await service.handleTurnEvent({
      id: 'tevt_dedup_1',
      kind: 'completed',
      sessionId: 'ses_quiet',
      taskId: 'task_dedup_1',
      agentId: 'claude',
      taskOrigin: 'injected',
      summary: '重复摘要不应发出',
      timestamp: new Date(clock).toISOString()
    });
    expect(dedupOutcome).toEqual({ action: 'skipped', reason: 'group_send_deduped' });
    expect(cardService.sendText).not.toHaveBeenCalled();

    // 发到其他 chatId 的 group send 不影响当前绑定群同步，静默模式直发带来源徽标的纯文本
    clock += 1000;
    await service.handleTurnStart({
      sessionId: 'ses_quiet',
      taskId: 'task_quiet_ok',
      prompt: '在网页端发送的提问',
      agentId: 'claude',
      timestamp: new Date(clock).toISOString()
    });
    tracker.recordGroupSend({
      sessionId: 'ses_quiet',
      appId: 'cli_bot',
      chatId: 'oc_other_chat',
      messageId: 'om_other',
      timestamp: clock + 100
    });
    const textOutcome = await service.handleTurnEvent({
      id: 'tevt_quiet_ok',
      kind: 'completed',
      sessionId: 'ses_quiet',
      taskId: 'task_quiet_ok',
      agentId: 'claude',
      summary: '这是网页同步的最终回复（含机密 super-secret-value-999）',
      timestamp: new Date(clock + 500).toISOString()
    });
    expect(textOutcome).toMatchObject({ action: 'synced_text', category: 'web', chatId: 'oc_same_chat' });
    expect(cardService.sendText).toHaveBeenCalledTimes(1);
    const sentText = (cardService.sendText.mock.calls[0]![0] as { text: string }).text;
    expect(sentText).toContain('【💻 网页同步】');
    expect(sentText).not.toContain('super-secret-value-999');
    expect(sentText).toContain('[REDACTED]');
  });

  it('streams Trace card in real time when quietReply is false, and cleanly finalizes without duplicating if group send occurs mid-turn', async () => {
    vi.useFakeTimers();
    try {
      const repos = createTestRepos();
      await seedBot(repos, { quietReply: false, pushIntervalMs: 500 });
      await bindHandover(repos, { sessionId: 'ses_stream', chatId: 'oc_stream_chat' });

      const runtime = new FakeSyncRuntime();
      runtime.addSession({ id: 'ses_stream' });
      const cardService = fakeCardService();
      const tracker = new LarkTurnTracker();
      const service = new LarkTurnSyncService({
        runtime,
        configRepository: repos.config,
        cardMappings: repos.channelMappings,
        turnTracker: tracker,
        resolveService: async () => cardService,
        nowMs: () => Date.now(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      });
      service.start();
      cleanups.push(() => service.close());

      await service.handleTurnStart({
        sessionId: 'ses_stream',
        taskId: 'task_stream_1',
        prompt: '📋 督办 · 验收任务',
        agentId: 'claude',
        taskOrigin: 'injected',
        timestamp: new Date().toISOString()
      });

      runtime.pushSessionEvent('ses_stream', {
        id: 'ev_1',
        sessionId: 'ses_stream',
        sequence: 1,
        type: 'tool_call',
        timestamp: new Date().toISOString(),
        data: { id: 'tc1', name: 'run_command', input: { command: 'vitest run' }, status: 'running' }
      });

      // 心跳到达 -> 建立 running 流式卡片
      await vi.advanceTimersByTimeAsync(550);
      await service.flushPending();
      expect(cardService.send).toHaveBeenCalledTimes(1);
      expect(cardService.send.mock.calls[0]![0]).toMatchObject({
        chatId: 'oc_stream_chat',
        state: 'running',
        sourceBadge: { label: '🐾 小猫督办', color: 'purple' }
      });

      // 中途 Agent 主动调了 group send 发往同群
      tracker.recordGroupSend({
        sessionId: 'ses_stream',
        appId: 'cli_bot',
        chatId: 'oc_stream_chat',
        messageId: 'om_mid_send',
        timestamp: Date.now(),
        final: true
      });

      // 终态收口：原地更新卡片为精简去重态（不重复正文，不发第二张卡）
      const outcome = await service.handleTurnEvent({
        id: 'tevt_stream_1',
        kind: 'completed',
        sessionId: 'ses_stream',
        taskId: 'task_stream_1',
        agentId: 'claude',
        taskOrigin: 'injected',
        summary: '超长完整正文不应再重复出现在卡片里',
        timestamp: new Date().toISOString()
      });
      expect(outcome).toMatchObject({ action: 'finalized_deduped_card', messageId: 'om_card_1' });
      expect(cardService.send).toHaveBeenCalledTimes(1);
      expect(cardService.update).toHaveBeenCalledTimes(1);
      const updateInput = cardService.update.mock.calls[0]![0] as { state: string; elements: Array<{ content?: string }> };
      expect(updateInput.state).toBe('completed');
      expect(JSON.stringify(updateInput.elements)).toContain('已通过群消息主动发送');
      expect(JSON.stringify(updateInput.elements)).not.toContain('超长完整正文不应再重复出现在卡片里');
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors per-handover-group turnSync override over bot defaults', async () => {
    const repos = createTestRepos();
    await seedBot(repos, {
      turnSync: { enabled: true, sources: { supervision: true, web: true, schedule: true, maintenance: false } }
    });
    // 单群覆盖：关闭 web、开启 maintenance
    await bindHandover(repos, {
      sessionId: 'ses_custom',
      chatId: 'oc_custom_group',
      turnSync: { enabled: true, sources: { web: false, maintenance: true } }
    });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_custom' });
    const cardService = fakeCardService();
    const service = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    service.start();
    cleanups.push(() => service.close());

    const webRes = await service.handleTurnEvent({
      id: 'tevt_c1',
      kind: 'completed',
      sessionId: 'ses_custom',
      taskId: 'task_c1',
      agentId: 'claude',
      summary: '网页消息不应同步',
      timestamp: new Date().toISOString()
    });
    expect(webRes).toEqual({ action: 'skipped', reason: 'category_disabled:web' });

    const maintRes = await service.handleTurnEvent({
      id: 'tevt_c2',
      kind: 'completed',
      sessionId: 'ses_custom',
      taskId: 'task_c2',
      agentId: 'claude',
      taskOrigin: 'maintenance',
      summary: '整理完成，折叠 3 张便签。',
      timestamp: new Date().toISOString()
    });
    expect(maintRes).toMatchObject({ action: 'synced_card', category: 'maintenance', chatId: 'oc_custom_group' });
  });

  it('never double-syncs Lark-owned turns even under concurrent dispatch, and blocks self-loop echoes in LarkMessageCoordinator', async () => {
    const repos = createTestRepos();
    const botConfig = await seedBot(repos);
    await bindHandover(repos, { sessionId: 'ses_lark_bound', chatId: 'oc_bound_chat' });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_lark_bound' });
    const cardService = fakeCardService();
    const tracker = new LarkTurnTracker();
    const service = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    service.start();
    cleanups.push(() => service.close());

    // 模拟竞态：Lark 正在 dispatch（尚未返回 taskId），此时 runtime 已经同步发出 onTurnStart！
    const release = tracker.beginLarkDispatch('ses_lark_bound');
    const startPromise = service.handleTurnStart({
      sessionId: 'ses_lark_bound',
      taskId: 'task_from_lark',
      prompt: '群里 @ 机器人的问题',
      agentId: 'claude',
      timestamp: new Date().toISOString()
    });
    // dispatch 返回后立刻记为 Lark 拥有并释放等待
    tracker.markLarkOwnedTask('task_from_lark');
    release();

    await expect(startPromise).resolves.toEqual({ tracked: false, reason: 'lark_owned' });
    await expect(service.handleTurnEvent({
      id: 'tevt_lark_1',
      kind: 'completed',
      sessionId: 'ses_lark_bound',
      taskId: 'task_from_lark',
      agentId: 'claude',
      summary: '飞书原轮次回复',
      timestamp: new Date().toISOString()
    })).resolves.toEqual({ action: 'skipped', reason: 'lark_owned' });
    expect(cardService.send).not.toHaveBeenCalled();

    // 验证防自激循环：同步发出的 outbound messageId 与机器人自身 senderOpenId 均不可触发新轮次
    const mockRuntime = {
      start: vi.fn(),
      getSession: vi.fn(async () => ({ id: 'ses_lark_bound', agentId: 'claude', state: 'idle', cwd: '/tmp', permissionMode: 'full-trust' as const, createdAt: '', updatedAt: '' })),
      send: vi.fn(),
      dispatch: vi.fn(),
      interrupt: vi.fn(),
      subscribe: vi.fn(() => () => {})
    };
    const coordinator = new LarkMessageCoordinator(
      mockRuntime,
      { ...cardService, addReaction: vi.fn(), deleteReaction: vi.fn() } as any,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      Math.random,
      'ou_self_bot',
      undefined,
      repos.channelMappings,
      repos.config,
      undefined,
      undefined,
      undefined,
      tracker
    );
    tracker.markOutboundMessage('om_synced_echo');
    await coordinator.handle({
      messageId: 'om_synced_echo',
      chatId: 'oc_bound_chat',
      chatType: 'group',
      messageType: 'interactive',
      content: '{}',
      senderOpenId: 'ou_someone',
      senderType: 'app',
      mentions: [{ key: '@bot', name: '小猫', openId: 'ou_self_bot' }]
    }, botConfig);
    await coordinator.handle({
      messageId: 'om_self_sender',
      chatId: 'oc_bound_chat',
      chatType: 'group',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 自己发的消息' }),
      senderOpenId: 'ou_self_bot',
      senderType: 'app',
      mentions: [{ key: '@bot', name: '小猫', openId: 'ou_self_bot' }]
    }, botConfig);
    expect(mockRuntime.dispatch).not.toHaveBeenCalled();
    expect(mockRuntime.send).not.toHaveBeenCalled();
  });

  it('supports POST / GET / PATCH /api/sessions/:id/handover with per-group turnSync config and lineage inheritance', async () => {
    const repos = createTestRepos();
    await seedBot(repos, {
      turnSync: { enabled: true, sources: { supervision: true, web: true, schedule: true, maintenance: false }, filterSilentSchedule: true }
    });
    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_gen1', title: '小猫主会话', source: 'assistant-main' });
    runtime.addSession({ id: 'ses_gen2', title: '二代小猫', source: 'assistant-main' });

    const lineage: HandoverCatLike[] = [
      { id: 'acat_1', familyId: 'fam_k', generation: 1, sessionId: 'ses_gen1', name: '大橘', state: 'retired' },
      { id: 'acat_2', familyId: 'fam_k', generation: 2, sessionId: 'ses_gen2', name: '小橘', state: 'active' }
    ];

    const app = Fastify();
    cleanups.push(() => app.close());
    await registerLarkRoutes(app, {
      config: repos.config,
      cardMappings: repos.channelMappings,
      runtime: runtime as any,
      assistant: { lifecycle: { lineage: () => lineage } } as any,
      listeningDisabled: true,
      fetcher: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/auth/v3/tenant_access_token/internal')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }));
        }
        if (url.includes('/im/v1/chats')) {
          return new Response(JSON.stringify({ code: 0, data: { chat_id: 'oc_created_group' } }));
        }
        return new Response(JSON.stringify({ code: 0, data: {} }));
      }) as typeof globalThis.fetch
    });

    // POST 托管时直接写入群级 turnSync
    const postRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses_gen1/handover',
      payload: {
        appId: 'cli_bot',
        name: '大橘的托管群',
        syncBotProfile: false,
        turnSync: { enabled: true, sources: { maintenance: true, web: false }, filterSilentSchedule: false }
      }
    });
    expect(postRes.statusCode).toBe(200);
    expect(postRes.json()).toMatchObject({
      chatId: 'oc_created_group',
      effectiveTurnSync: {
        enabled: true,
        sources: { supervision: true, web: false, schedule: true, maintenance: true },
        filterSilentSchedule: false
      }
    });

    // 第 2 代在岗小猫通过 GET 自动继承同家族托管群绑定与配置
    const getGen2 = await app.inject({ method: 'GET', url: '/api/sessions/ses_gen2/handover' });
    expect(getGen2.statusCode).toBe(200);
    expect(getGen2.json().handover).toMatchObject({
      chatId: 'oc_created_group',
      effectiveTurnSync: {
        enabled: true,
        sources: { supervision: true, web: false, schedule: true, maintenance: true },
        filterSilentSchedule: false
      }
    });

    // PATCH 修改单群配置
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/sessions/ses_gen2/handover',
      payload: { turnSync: { sources: { web: true, maintenance: false } } }
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().handover.effectiveTurnSync).toEqual({
      enabled: true,
      sources: { supervision: true, web: true, schedule: true, maintenance: false },
      filterSilentSchedule: false
    });

    // PATCH turnSync: null 恢复继承机器人默认
    const resetRes = await app.inject({
      method: 'PATCH',
      url: '/api/sessions/ses_gen2/handover',
      payload: { turnSync: null }
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().handover.turnSync).toBeUndefined();
    expect(resetRes.json().handover.effectiveTurnSync).toEqual({
      enabled: true,
      sources: { supervision: true, web: true, schedule: true, maintenance: false },
      filterSilentSchedule: true
    });
  });

  it('wires LarkAgentToolsService.send -> onGroupSent -> LarkTurnTracker -> LarkTurnSyncService end-to-end dedup and native Lark group sync', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { groupToolsEnabled: true, groupToolsAllowSend: true, quietReply: false });
    await repos.sessions.save({
      id: 'ses_e2e',
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp/ws',
      permissionMode: 'full-trust',
      runId: 'run_e2e',
      source: 'lark',
      sourceId: 'cli_bot:oc_native_grp:group:chat',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    const tracker = new LarkTurnTracker();
    const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://127.0.0.1:4310', 'test-secret');
    capabilities.useHandoverLookup(createHandoverLookup(repos.config, repos.channelMappings));
    const groupClient = {
      getBotInfo: vi.fn(async () => ({ appName: '小猫', openId: 'ou_bot' })),
      listChatMembers: vi.fn(async () => ({ items: [], hasMore: false, securityLimited: false })),
      listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })),
      getMessage: vi.fn(),
      getMessageItems: vi.fn(async () => []),
      sendText: vi.fn(async () => ({ messageId: 'om_tool_sent_1', chatId: 'oc_native_grp' })),
      replyText: vi.fn(),
      sendPost: vi.fn(),
      replyPost: vi.fn(),
      uploadImage: vi.fn(),
      sendImage: vi.fn(),
      replyImage: vi.fn()
    };
    const agentTools = new LarkAgentToolsService(capabilities, repos.config, {
      clientFactory: () => groupClient as any,
      onGroupSent: record => tracker.recordGroupSend(record)
    });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_e2e', source: 'lark', sourceId: 'cli_bot:oc_native_grp:group:chat' });
    const cardService = fakeCardService();
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    syncService.start();
    cleanups.push(() => { syncService.close(); capabilities.close(); });

    // Web 端对原生飞书群会话发消息，且中途 Agent 主动调了 group send -> 同步跳过（零重复）
    const issued = await agentTools.issueCapability('ses_e2e');
    await syncService.handleTurnStart({
      sessionId: 'ses_e2e',
      taskId: 'task_e2e_dedup',
      prompt: '在网页端触发并手动发群',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_native_grp:group:chat',
      timestamp: new Date().toISOString()
    });
    await agentTools.send(issued.agentdock_group_tools_token, { content: '我已主动汇报到群里', final: true });
    expect(tracker.isOutboundMessage('om_tool_sent_1')).toBe(true);

    const dedupRes = await syncService.handleTurnEvent({
      id: 'tevt_e2e_1',
      kind: 'completed',
      sessionId: 'ses_e2e',
      taskId: 'task_e2e_dedup',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_native_grp:group:chat',
      summary: '我已主动汇报到群里',
      timestamp: new Date().toISOString()
    });
    expect(dedupRes).toEqual({ action: 'skipped', reason: 'group_send_deduped' });
    expect(cardService.send).not.toHaveBeenCalled();

    // 下一轮 Web 对话没有调 group send -> 自动同步到原飞书群主线程
    const syncRes = await syncService.handleTurnEvent({
      id: 'tevt_e2e_2',
      kind: 'completed',
      sessionId: 'ses_e2e',
      taskId: 'task_e2e_sync',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_native_grp:group:chat',
      summary: '网页端的新进展同步到原飞书群。',
      timestamp: new Date().toISOString()
    });
    expect(syncRes).toMatchObject({ action: 'synced_card', category: 'web', chatId: 'oc_native_grp' });
    expect(cardService.send).toHaveBeenCalledTimes(1);
  });

  it('integrates seamlessly with LarkOutputPluginAdapterRegistry when a synced non-Lark turn ends with XML plugin output', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: false });
    await bindHandover(repos, { sessionId: 'ses_xml', chatId: 'oc_xml_group' });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_xml' });
    const cardService = fakeCardService();
    const tracker = new LarkTurnTracker();
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    syncService.start();
    cleanups.push(() => syncService.close());

    const xmlReply = [
      '我整理了两个实施方案，请确认采用哪一个：',
      '<agentdock-ask-user-question id="q_sync_1" title="方案选择">',
      '  <question id="plan">',
      '    <prompt>选择发布方案</prompt>',
      '    <option value="canary" recommended="true">灰度发布</option>',
      '    <option value="full">全量发布</option>',
      '  </question>',
      '</agentdock-ask-user-question>'
    ].join('\n');

    const res = await syncService.handleTurnEvent({
      id: 'tevt_xml_1',
      kind: 'completed',
      sessionId: 'ses_xml',
      taskId: 'task_xml_1',
      agentId: 'claude',
      taskOrigin: 'injected',
      summary: xmlReply,
      timestamp: new Date().toISOString()
    });
    expect(res).toMatchObject({ action: 'synced_card', category: 'supervision', chatId: 'oc_xml_group' });
    // 主卡片不泄漏裸 XML，并自动通过 LarkOutputPluginAdapterRegistry 推送 Schema 2.0 交互卡片
    expect(cardService.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(cardService.send.mock.calls[0]![0])).not.toContain('<agentdock-ask-user-question');
    expect(cardService.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(cardService.sendInteractiveCard.mock.calls[0]![0]).toMatchObject({
      chatId: 'oc_xml_group'
    });
    expect(tracker.isOutboundMessage('om_plugin_2')).toBe(true);
    // 持久化落库保证兜底桥接不会重复发送第二张交互卡
    const askMappings = await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL);
    expect(askMappings).toHaveLength(1);
  });

  it('still dispatches the interactive card when the agent closes <prompt> with </p> (Feishu regression q_20261203_rest)', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: false });
    await bindHandover(repos, { sessionId: 'ses_xml_typo', chatId: 'oc_xml_typo_group' });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_xml_typo' });
    const cardService = fakeCardService();
    const tracker = new LarkTurnTracker();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log
    });
    syncService.start();
    cleanups.push(() => syncService.close());

    // 真实事故文本：模型把 <prompt> 用 HTML 习惯的 </p> 闭合，严格 XML 解析会把整张卡丢掉。
    const xmlReply = [
      '剩余两件事等你拍板。',
      '<agentdock-ask-user-question id="q_20261203_rest" title="剩余两件">',
      '<question id="site" multi="false" allow-other="true">',
      '<prompt>xieguangping.win 新主页接下来？</p>',
      '<option value="deploy" recommended="true">用 codex 部署上线</option>',
      '<option value="preview">先给本地预览</option>',
      '</question>',
      '<question id="wifi" multi="false" allow-other="true">',
      '<prompt>小米 BE6500 的 Wi-Fi 7 / WPA3 混合加密要改吗？</p>',
      '<option value="apply" recommended="true">按方案改并验证</option>',
      '<option value="close">不改，关掉 TaskSpace 9</option>',
      '</question>',
      '</agentdock-ask-user-question>'
    ].join('\n');

    const res = await syncService.handleTurnEvent({
      id: 'tevt_xml_typo_1',
      kind: 'completed',
      sessionId: 'ses_xml_typo',
      taskId: 'task_xml_typo_1',
      agentId: 'claude',
      taskOrigin: 'injected',
      summary: xmlReply,
      timestamp: new Date().toISOString()
    });
    expect(res).toMatchObject({ action: 'synced_card', category: 'supervision', chatId: 'oc_xml_typo_group' });
    expect(JSON.stringify(cardService.send.mock.calls[0]![0])).not.toContain('<agentdock-ask-user-question');
    expect(cardService.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(cardService.sendInteractiveCard.mock.calls[0]![0]).toMatchObject({ chatId: 'oc_xml_typo_group' });
    expect(tracker.isOutboundMessage('om_plugin_2')).toBe(true);
    const askMappings = await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL);
    expect(askMappings).toHaveLength(1);
    expect(askMappings[0]!.extra).toContain('q_20261203_rest');
    expect(log.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: 'builtin:ask-user-question' }),
      expect.stringContaining('解析失败')
    );
  });

  it('parses all ordinary Lark session sourceId variants (group, oc_ p2p, legacy 2-part p2p, ou_ p2p)', () => {
    expect(parseLarkSessionSourceBinding('lark', 'cli_bot:oc_grp_1:group:chat')).toEqual({
      appId: 'cli_bot',
      chatId: 'oc_grp_1',
      receiveIdType: 'chat_id',
      chatType: 'group',
      scope: 'chat'
    });
    expect(parseLarkSessionSourceBinding('lark', 'cli_bot:oc_grp_1:group:thread:omt_99')).toEqual({
      appId: 'cli_bot',
      chatId: 'oc_grp_1',
      receiveIdType: 'chat_id',
      chatType: 'group',
      scope: 'thread:omt_99'
    });
    expect(parseLarkSessionSourceBinding('lark', 'cli_bot:oc_dm_1:p2p')).toEqual({
      appId: 'cli_bot',
      chatId: 'oc_dm_1',
      receiveIdType: 'chat_id',
      chatType: 'p2p',
      scope: ''
    });
    expect(parseLarkSessionSourceBinding('lark', 'cli_bot:oc_dm_legacy')).toEqual({
      appId: 'cli_bot',
      chatId: 'oc_dm_legacy',
      receiveIdType: 'chat_id',
      chatType: 'p2p',
      scope: ''
    });
    expect(parseLarkSessionSourceBinding('lark', 'cli_bot:ou_user_42:p2p')).toEqual({
      appId: 'cli_bot',
      chatId: 'ou_user_42',
      receiveIdType: 'open_id',
      chatType: 'p2p',
      scope: ''
    });
    expect(parseLarkSessionSourceBinding('web', 'cli_bot:oc_dm_1:p2p')).toBeUndefined();
    expect(parseLarkSessionSourceBinding('lark', 'cli_bot:bad_id:group:chat')).toBeUndefined();
  });

  it('syncs ordinary Feishu DM (p2p oc_ & ou_) sessions with source badge, quietReply, redaction, XML plugin card, self-loop guard, and per-session override', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { appSecret: 'sec_dm_secret_value', quietReply: false });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_dm_oc', source: 'lark', sourceId: 'cli_bot:oc_dm_room:p2p', title: '和暮雪私聊' });
    runtime.addSession({ id: 'ses_dm_legacy', source: 'lark', sourceId: 'cli_bot:oc_dm_legacy', title: '老私聊会话' });
    runtime.addSession({ id: 'ses_dm_ou', source: 'lark', sourceId: 'cli_bot:ou_user_dm:p2p', title: 'openId 私聊' });

    const cardService = fakeCardService();
    const tracker = new LarkTurnTracker();
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    syncService.start();
    cleanups.push(() => syncService.close());

    // 1) 标准 oc_ 私聊：Web 对话 + 凭据脱敏 + XML 交互插件卡片（chatType === 'p2p'）
    runtime.addTask({
      id: 'task_dm_1',
      sessionId: 'ses_dm_oc',
      prompt: '帮我看下发布状态',
      status: 'completed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const dmXmlReply = [
      '发布准备完成（绝不泄漏 sec_dm_secret_value）。',
      '<agentdock-ask-user-question id="q_dm_1" title="确认发布">',
      '  <question id="go">',
      '    <prompt>是否立刻发布？</prompt>',
      '    <option value="yes" recommended="true">立即发布</option>',
      '  </question>',
      '</agentdock-ask-user-question>'
    ].join('\n');
    const dmRes = await syncService.handleTurnEvent({
      id: 'tevt_dm_1',
      kind: 'completed',
      sessionId: 'ses_dm_oc',
      taskId: 'task_dm_1',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_dm_room:p2p',
      summary: dmXmlReply,
      timestamp: new Date().toISOString()
    });
    expect(dmRes).toMatchObject({
      action: 'synced_card',
      category: 'web',
      chatId: 'oc_dm_room',
      chatType: 'p2p',
      bindingKind: 'lark-p2p'
    });
    expect(cardService.send).toHaveBeenCalledTimes(1);
    const firstSend = cardService.send.mock.calls[0]![0];
    expect(firstSend).toMatchObject({
      chatId: 'oc_dm_room',
      taskName: '问：帮我看下发布状态',
      sourceBadge: { label: '💻 网页同步', color: 'blue' }
    });
    expect(JSON.stringify(firstSend)).not.toContain('sec_dm_secret_value');
    expect(JSON.stringify(firstSend)).toContain('[REDACTED]');
    expect(cardService.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(cardService.sendInteractiveCard.mock.calls[0]![0]).toMatchObject({ chatId: 'oc_dm_room' });
    expect(tracker.isOutboundMessage('om_card_1')).toBe(true);
    expect(tracker.isOutboundMessage('om_plugin_2')).toBe(true);
    const askMappings = await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL);
    expect(askMappings).toHaveLength(1);
    expect(JSON.parse(askMappings[0]!.extra!)).toMatchObject({ chatId: 'oc_dm_room', chatType: 'p2p' });

    // 2) 历史 2 段私聊格式：定时任务同步到私聊
    const legacyRes = await syncService.handleTurnEvent({
      id: 'tevt_dm_2',
      kind: 'completed',
      sessionId: 'ses_dm_legacy',
      taskId: 'task_dm_2',
      agentId: 'claude',
      taskOrigin: 'schedule',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_dm_legacy',
      summary: '早报巡检发现 1 条待处理工单。',
      timestamp: new Date().toISOString()
    });
    expect(legacyRes).toMatchObject({ action: 'synced_card', category: 'schedule', chatId: 'oc_dm_legacy', chatType: 'p2p' });

    // 3) open_id 变体私聊 + quietReply 纯文本模式：应走 receiveId + receiveIdType: 'open_id'
    await seedBot(repos, { originalAppId: 'cli_bot', appSecret: 'sec_dm_secret_value', quietReply: true });
    const ouRes = await syncService.handleTurnEvent({
      id: 'tevt_dm_3',
      kind: 'completed',
      sessionId: 'ses_dm_ou',
      taskId: 'task_dm_3',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:ou_user_dm:p2p',
      summary: '私聊纯文本同步成功。',
      timestamp: new Date().toISOString()
    });
    expect(ouRes).toMatchObject({ action: 'synced_text', category: 'web', chatId: 'ou_user_dm', chatType: 'p2p' });
    expect(cardService.sendText).toHaveBeenCalledWith(expect.objectContaining({
      receiveId: 'ou_user_dm',
      receiveIdType: 'open_id',
      text: expect.stringContaining('【💻 网页同步】')
    }));

    // 4) 单会话覆写关闭该私聊的 Web 同步 -> 跳过，但定时任务仍同步
    await saveSessionTurnSyncOverride(repos.channelMappings, 'ses_dm_oc', {
      enabled: true,
      sources: { web: false, schedule: true }
    });
    const skippedWeb = await syncService.handleTurnEvent({
      id: 'tevt_dm_4',
      kind: 'completed',
      sessionId: 'ses_dm_oc',
      taskId: 'task_dm_4',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_dm_room:p2p',
      summary: '被单会话覆写关闭的网页消息',
      timestamp: new Date().toISOString()
    });
    expect(skippedWeb).toEqual({ action: 'skipped', reason: 'category_disabled:web' });
  });

  it('syncs unscoped ordinary Feishu group chat sessions to group main thread, keeps thread-scoped sessions inside their topic, and honors per-session overrides', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: false });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({
      id: 'ses_grp_unscoped',
      source: 'lark',
      sourceId: 'cli_bot:oc_normal_grp:group:user:ou_alice',
      title: '项目群主线程会话'
    });
    runtime.addSession({
      id: 'ses_grp_thread',
      source: 'lark',
      sourceId: 'cli_bot:oc_normal_grp:group:thread:omt_topic_1',
      title: '项目群话题会话'
    });

    const cardService = fakeCardService({
      threadMessages: {
        omt_topic_1: [
          makeLarkThreadMessage({ messageId: 'om_deleted_first', deleted: true }),
          makeLarkThreadMessage({ messageId: 'om_wrong_chat', chatId: 'oc_other_grp', threadId: 'omt_topic_1' }),
          makeLarkThreadMessage({ messageId: 'om_wrong_thread', chatId: 'oc_normal_grp', threadId: 'omt_other_topic' }),
          makeLarkThreadMessage({ messageId: 'omt_topic_1', chatId: 'oc_normal_grp', threadId: 'omt_topic_1' }),
          makeLarkThreadMessage({ messageId: 'om_topic_anchor_1', chatId: 'oc_normal_grp', threadId: 'omt_topic_1' })
        ]
      }
    });
    const tracker = new LarkTurnTracker();
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    syncService.start();
    cleanups.push(() => syncService.close());

    // 1) 无范围普通群（group:user:...）维持直发群主线程
    const unscopedRes = await syncService.handleTurnEvent({
      id: 'tevt_grp_unscoped',
      kind: 'completed',
      sessionId: 'ses_grp_unscoped',
      taskId: 'task_grp_unscoped',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_normal_grp:group:user:ou_alice',
      summary: '普通群主线程同步。',
      timestamp: new Date().toISOString()
    });
    expect(unscopedRes).toMatchObject({
      action: 'synced_card',
      category: 'web',
      chatId: 'oc_normal_grp',
      chatType: 'group',
      bindingKind: 'lark-group'
    });
    expect(cardService.send).toHaveBeenCalledTimes(1);
    expect(cardService.send.mock.calls[0]![0]).toMatchObject({ chatId: 'oc_normal_grp' });
    expect(cardService.reply).not.toHaveBeenCalled();

    // 2) 话题绑定会话（group:thread:omt_topic_1）严格解析非删除同群同话题 om_* 锚点并在话题内回复
    runtime.addTask({
      id: 'task_grp_1',
      sessionId: 'ses_grp_thread',
      prompt: '汇总一下今天改动',
      status: 'completed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const res = await syncService.handleTurnEvent({
      id: 'tevt_grp_1',
      kind: 'completed',
      sessionId: 'ses_grp_thread',
      taskId: 'task_grp_1',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_normal_grp:group:thread:omt_topic_1',
      summary: '已完成三项核心改动。',
      timestamp: new Date().toISOString()
    });
    expect(res).toMatchObject({
      action: 'synced_card',
      category: 'web',
      chatId: 'oc_normal_grp',
      chatType: 'group',
      bindingKind: 'lark-group',
      threadId: 'omt_topic_1'
    });
    expect(cardService.listChatMessages).toHaveBeenCalledWith({
      threadId: 'omt_topic_1',
      order: 'desc',
      pageSize: 50
    });
    expect(cardService.send).toHaveBeenCalledTimes(1); // 仍只有上面无范围群的 1 次
    expect(cardService.reply).toHaveBeenCalledTimes(1);
    expect(cardService.reply.mock.calls[0]![0]).toMatchObject({
      messageId: 'om_topic_anchor_1',
      replyInThread: true,
      state: 'completed',
      readOnly: true,
      idempotencyKey: 'tsync_task_grp_1_completed'
    });
    expect(tracker.isOutboundMessage('om_reply_card_2')).toBe(true);

    // 3) 单会话覆写关闭该普通飞书群话题会话的总开关
    await saveSessionTurnSyncOverride(repos.channelMappings, 'ses_grp_thread', { enabled: false });
    const skipped = await syncService.handleTurnEvent({
      id: 'tevt_grp_2',
      kind: 'completed',
      sessionId: 'ses_grp_thread',
      taskId: 'task_grp_2',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_normal_grp:group:thread:omt_topic_1',
      summary: '关闭后不应再推送',
      timestamp: new Date().toISOString()
    });
    expect(skipped).toEqual({ action: 'skipped', reason: 'category_disabled:web' });
  });

  it('exposes unified GET/PATCH binding & turnSync override APIs for all three ordinary session types (ordinary handover, Feishu group, Feishu DM)', async () => {
    const repos = createTestRepos();
    await seedBot(repos, {
      name: '普通工作助手',
      turnSync: { enabled: true, sources: { supervision: true, web: true, schedule: true, maintenance: false } }
    });
    await bindHandover(repos, {
      sessionId: 'ses_ord_handover',
      chatId: 'oc_ord_handover',
      name: '普通需求托管群'
    });

    const sessions: Record<string, Session> = {
      ses_ord_handover: {
        id: 'ses_ord_handover',
        agentId: 'claude',
        cwd: '/tmp',
        state: 'idle',
        title: '普通需求会话',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      ses_ord_lark_group: {
        id: 'ses_ord_lark_group',
        agentId: 'claude',
        cwd: '/tmp',
        state: 'idle',
        source: 'lark',
        sourceId: 'cli_bot:oc_ord_group:group:chat',
        title: '前端联调群',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      ses_ord_lark_dm: {
        id: 'ses_ord_lark_dm',
        agentId: 'claude',
        cwd: '/tmp',
        state: 'idle',
        source: 'lark',
        sourceId: 'cli_bot:oc_ord_dm:p2p',
        title: '暮雪私聊',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      ses_unbound_web: {
        id: 'ses_unbound_web',
        agentId: 'claude',
        cwd: '/tmp',
        state: 'idle',
        title: '未托管普通会话',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }
    };

    const app = Fastify();
    await registerLarkRoutes(app, {
      config: repos.config,
      cardMappings: repos.channelMappings,
      runtime: { getSession: async id => sessions[id] } as any,
      listeningDisabled: true
    });
    cleanups.push(() => app.close());

    // 1) 普通托管群：handover 与 larkBinding 均返回，PATCH 更新并可传 null 恢复默认
    const getHandover = await app.inject({ method: 'GET', url: '/api/sessions/ses_ord_handover/handover' });
    expect(getHandover.statusCode).toBe(200);
    expect(getHandover.json()).toMatchObject({
      handover: { appId: 'cli_bot', chatId: 'oc_ord_handover', name: '普通需求托管群' },
      larkBinding: { kind: 'handover', chatType: 'group', chatId: 'oc_ord_handover', botName: '普通工作助手' },
      kitten: null
    });
    const patchHandover = await app.inject({
      method: 'PATCH',
      url: '/api/sessions/ses_ord_handover/handover',
      payload: { turnSync: { enabled: true, sources: { web: false } } }
    });
    expect(patchHandover.statusCode).toBe(200);
    expect(patchHandover.json().larkBinding.effectiveTurnSync.sources.web).toBe(false);

    // 2) 普通飞书群聊：handover 为 null，larkBinding.kind === 'lark-group'，支持独立覆写与恢复默认
    const getGroup = await app.inject({ method: 'GET', url: '/api/sessions/ses_ord_lark_group/handover' });
    expect(getGroup.statusCode).toBe(200);
    expect(getGroup.json()).toMatchObject({
      handover: null,
      larkBinding: {
        kind: 'lark-group',
        chatType: 'group',
        chatId: 'oc_ord_group',
        name: '前端联调群',
        url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_ord_group',
        effectiveTurnSync: { enabled: true, sources: { web: true, schedule: true } }
      }
    });
    const patchGroup = await app.inject({
      method: 'PATCH',
      url: '/api/sessions/ses_ord_lark_group/lark-binding',
      payload: { turnSync: { enabled: false } }
    });
    expect(patchGroup.statusCode).toBe(200);
    expect(patchGroup.json().larkBinding.turnSync.enabled).toBe(false);
    expect(patchGroup.json().larkBinding.effectiveTurnSync.enabled).toBe(false);
    const resetGroup = await app.inject({
      method: 'PATCH',
      url: '/api/sessions/ses_ord_lark_group/handover',
      payload: { turnSync: null }
    });
    expect(resetGroup.statusCode).toBe(200);
    expect(resetGroup.json().larkBinding.turnSync).toBeUndefined();
    expect(resetGroup.json().larkBinding.effectiveTurnSync.enabled).toBe(true);

    // 3) 普通飞书私聊：handover 为 null，larkBinding.kind === 'lark-p2p'，支持独立覆写与恢复默认
    const getDm = await app.inject({ method: 'GET', url: '/api/sessions/ses_ord_lark_dm/lark-binding' });
    expect(getDm.statusCode).toBe(200);
    expect(getDm.json()).toMatchObject({
      handover: null,
      larkBinding: {
        kind: 'lark-p2p',
        chatType: 'p2p',
        chatId: 'oc_ord_dm',
        name: '暮雪私聊',
        url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_ord_dm'
      }
    });
    const patchDm = await app.inject({
      method: 'PATCH',
      url: '/api/sessions/ses_ord_lark_dm/handover',
      payload: { turnSync: { enabled: true, sources: { schedule: false } } }
    });
    expect(patchDm.statusCode).toBe(200);
    expect(patchDm.json().larkBinding.effectiveTurnSync.sources.schedule).toBe(false);
    expect(patchDm.json().larkBinding.effectiveTurnSync.sources.web).toBe(true);

    // 4) 未绑定的普通 Web 会话：GET 返回 null，PATCH 返回 404
    const getUnbound = await app.inject({ method: 'GET', url: '/api/sessions/ses_unbound_web/handover' });
    expect(getUnbound.statusCode).toBe(200);
    expect(getUnbound.json()).toEqual({ handover: null, larkBinding: null, kitten: null });
    const patchUnbound = await app.inject({
      method: 'PATCH',
      url: '/api/sessions/ses_unbound_web/handover',
      payload: { turnSync: { enabled: false } }
    });
    expect(patchUnbound.statusCode).toBe(404);
  });

  it('syncs task recovery turns with 🔄 断点续跑 badge across handover, lark-group, and lark-p2p bindings even when web source toggle is off', async () => {
    const repos = createTestRepos();
    const { appId } = await seedBot(repos, {
      turnSync: { enabled: true, sources: { supervision: true, web: false, schedule: true, maintenance: false } }
    });

    // Classify source + clean title stripping redundant prefix
    const source = classifyTurnSource({ taskOrigin: 'recovery', prompt: '🔄 断点续跑：补齐支付模块回归测试' });
    expect(source).toMatchObject({ badge: '🔄 断点续跑', label: '断点续跑', tagColor: 'wathet' });
    expect(formatSyncedTaskName('🔄 断点续跑：补齐支付模块回归测试', source, undefined, 'recovery')).toBe('补齐支付模块回归测试');

    const fakeRuntime = new FakeSyncRuntime();
    fakeRuntime.addSession({ id: 'ses_rec_handover', runId: 'run_1' });
    fakeRuntime.addSession({ id: 'ses_rec_group', source: 'lark', sourceId: `${appId}:oc_rec_grp:group`, runId: 'run_2' });
    fakeRuntime.addSession({ id: 'ses_rec_p2p', source: 'lark', sourceId: `${appId}:oc_rec_dm:p2p`, runId: 'run_3' });
    await bindHandover(repos, { appId, chatId: 'oc_rec_handover', sessionId: 'ses_rec_handover', name: '普通托管群' });

    const sentCards: Array<{ chatId?: string; sourceBadge?: { label: string; color?: string }; taskName?: string }> = [];
    const cardPort: LarkTurnSyncCardPort = {
      send: vi.fn(async input => {
        sentCards.push({ chatId: input.chatId, sourceBadge: input.sourceBadge, taskName: input.taskName });
        return { messageId: `om_rec_${sentCards.length}`, chatId: input.chatId };
      }),
      update: vi.fn(async input => ({ messageId: input.messageId })),
      sendText: vi.fn(async input => ({ messageId: 'om_txt', chatId: input.chatId }))
    };

    const stamp = new Date().toISOString();
    fakeRuntime.addTask({ id: 'task_rec_1', sessionId: 'ses_rec_handover', prompt: '🔄 断点续跑：继续构建文档', origin: 'recovery', status: 'completed', finalText: '文档构建已完成。', createdAt: stamp, updatedAt: stamp });
    fakeRuntime.addTask({ id: 'task_rec_2', sessionId: 'ses_rec_group', prompt: '🔄 断点续跑：巡检服务状态', origin: 'recovery', status: 'completed', finalText: '巡检正常。', createdAt: stamp, updatedAt: stamp });
    fakeRuntime.addTask({ id: 'task_rec_3', sessionId: 'ses_rec_p2p', prompt: '🔄 断点续跑：整理周报', origin: 'recovery', status: 'completed', finalText: '周报已整理完毕。', createdAt: stamp, updatedAt: stamp });

    const sync = new LarkTurnSyncService({
      runtime: fakeRuntime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardPort,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });

    for (const [sessionId, taskId, expectedChatId] of [
      ['ses_rec_handover', 'task_rec_1', 'oc_rec_handover'],
      ['ses_rec_group', 'task_rec_2', 'oc_rec_grp'],
      ['ses_rec_p2p', 'task_rec_3', 'oc_rec_dm']
    ] as const) {
      const outcome = await sync.handleTurnEvent({
        id: `te_${taskId}`,
        kind: 'completed',
        sessionId,
        taskId,
        agentId: 'claude',
        taskOrigin: 'recovery',
        summary: '已完成断点续跑',
        timestamp: stamp
      });
      expect(outcome).toMatchObject({ action: 'synced_card', chatId: expectedChatId });
    }

    expect(sentCards).toEqual([
      { chatId: 'oc_rec_handover', sourceBadge: { label: '🔄 断点续跑', color: 'wathet' }, taskName: '继续构建文档' },
      { chatId: 'oc_rec_grp', sourceBadge: { label: '🔄 断点续跑', color: 'wathet' }, taskName: '巡检服务状态' },
      { chatId: 'oc_rec_dm', sourceBadge: { label: '🔄 断点续跑', color: 'wathet' }, taskName: '整理周报' }
    ]);
  });

  it('attaches Lark turquoise source badge with Lark logo icon when syncing emoji reaction turns', async () => {
    const repos = createTestRepos();
    const appId = 'cli_emoji_sync';
    await seedBot(repos, { appId });
    await bindHandover(repos, { appId, chatId: 'oc_handover_emoji', sessionId: 'ses_main_emoji', name: '小猫督办群' });

    const fakeRuntime = new FakeSyncRuntime();
    fakeRuntime.addSession({ id: 'ses_main_emoji', source: 'assistant-main' });
    const cardService = fakeCardService();
    const sync = new LarkTurnSyncService({
      runtime: fakeRuntime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    cleanups.push(() => sync.close());

    const stamp = new Date().toISOString();
    fakeRuntime.addTask({
      id: 'task_emoji_1',
      sessionId: 'ses_main_emoji',
      prompt: '飞书表情触发（OK）：请帮我看下这条消息',
      origin: 'emoji',
      status: 'completed',
      finalText: '已处理该消息。',
      createdAt: stamp,
      updatedAt: stamp
    });

    const outcome = await sync.handleTurnEvent({
      id: 'te_emoji_1',
      kind: 'completed',
      sessionId: 'ses_main_emoji',
      taskId: 'task_emoji_1',
      agentId: 'claude',
      taskOrigin: 'emoji',
      summary: '已处理该消息。',
      timestamp: stamp
    });

    expect(outcome).toMatchObject({ action: 'synced_card', category: 'web', chatId: 'oc_handover_emoji' });
    expect(cardService.send).toHaveBeenCalledTimes(1);
    expect(cardService.send.mock.calls[0]![0]).toMatchObject({
      chatId: 'oc_handover_emoji',
      state: 'completed',
      readOnly: true,
      sourceBadge: { label: '🕊️ 飞书表情', color: 'turquoise' }
    });
  });

  it('persists streaming sync cards and finalizes in-flight cards as interrupted-by-restart during graceful close()', async () => {
    vi.useFakeTimers();
    try {
      const repos = createTestRepos();
      await seedBot(repos, { quietReply: false, pushIntervalMs: 500 });
      await bindHandover(repos, { sessionId: 'ses_shutdown', chatId: 'oc_shutdown_chat' });

      const runtime = new FakeSyncRuntime();
      runtime.addSession({ id: 'ses_shutdown' });
      const cardService = fakeCardService();
      const service = new LarkTurnSyncService({
        runtime,
        configRepository: repos.config,
        cardMappings: repos.channelMappings,
        turnTracker: new LarkTurnTracker(),
        resolveService: async () => cardService,
        nowMs: () => Date.now(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      });
      service.start();

      await service.handleTurnStart({
        sessionId: 'ses_shutdown',
        taskId: 'task_shutdown_1',
        prompt: '📋 督办 · 检查夜间构建',
        agentId: 'antigravity',
        taskOrigin: 'injected',
        timestamp: new Date().toISOString()
      });
      runtime.pushSessionEvent('ses_shutdown', {
        id: 'ev_sd_1',
        sessionId: 'ses_shutdown',
        sequence: 1,
        type: 'thinking',
        timestamp: new Date().toISOString(),
        data: { text: '正在检查构建产物\n\n准备汇总结果' }
      });

      // 首帧建卡并持久化到 lark-sync-card:<appId>
      await vi.advanceTimersByTimeAsync(550);
      await service.flushPending();
      expect(cardService.send).toHaveBeenCalledTimes(1);
      const runningRows = await repos.channelMappings.list(larkSyncCardChannel('cli_bot'));
      expect(runningRows).toHaveLength(1);
      expect(JSON.parse(runningRows[0]!.extra ?? '{}')).toMatchObject({
        card_message_id: 'om_card_1',
        task_id: 'task_shutdown_1',
        state: 'running'
      });

      // 模拟 daemon 优雅停机（自更新重启）
      await service.close();

      expect(cardService.update).toHaveBeenCalledTimes(1);
      const finalCall = cardService.update.mock.calls[0]![0] as { messageId: string; state: string; elements: unknown[] };
      expect(finalCall).toMatchObject({ messageId: 'om_card_1', state: 'interrupted' });
      expect(JSON.stringify(finalCall.elements)).toContain('agentdock_restart_interrupted');
      expect(JSON.stringify(finalCall.elements)).toContain('服务重启，本轮执行已中断');
      // 确认思考过程多段落不会产生孤立 </font>
      expect(JSON.stringify(finalCall.elements)).not.toMatch(/<font[^>]*>[^<]*\\n/);

      const closedRows = await repos.channelMappings.list(larkSyncCardChannel('cli_bot'));
      expect(JSON.parse(closedRows[0]!.extra ?? '{}')).toMatchObject({
        card_message_id: 'om_card_1',
        state: 'interrupted'
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconciles orphaned streaming sync cards on startup after crash/restart and falls back to replacement when unupdatable', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: false, pushIntervalMs: 500 });
    await bindHandover(repos, { sessionId: 'ses_orphan', chatId: 'oc_orphan_chat' });

    const startedAt = Date.now() - 25_000;
    const updatedAt = new Date(startedAt + 12_000).toISOString();
    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_orphan', state: 'interrupted', interruptIntent: 'daemon_restart' });
    runtime.addTask({
      id: 'task_orphan_ok',
      sessionId: 'ses_orphan',
      prompt: '📋 督办 · 重启前中断任务',
      origin: 'injected',
      status: 'interrupted',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt
    });
    runtime.addTask({
      id: 'task_orphan_expired',
      sessionId: 'ses_orphan',
      prompt: '📋 督办 · 不可更新旧卡',
      origin: 'injected',
      status: 'interrupted',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt
    });
    runtime.pushSessionEvent('ses_orphan', {
      id: 'ev_o1', sessionId: 'ses_orphan', sequence: 1, type: 'text', timestamp: new Date(startedAt).toISOString(),
      data: { role: 'user', taskId: 'task_orphan_ok', text: '重启前中断任务' }
    });
    runtime.pushSessionEvent('ses_orphan', {
      id: 'ev_o2', sessionId: 'ses_orphan', sequence: 2, type: 'thinking', timestamp: new Date(startedAt + 2_000).toISOString(),
      data: { text: '正在执行步骤一' }
    });
    runtime.pushSessionEvent('ses_orphan', {
      id: 'ev_o3', sessionId: 'ses_orphan', sequence: 3, type: 'task', timestamp: updatedAt,
      data: { task: { id: 'task_orphan_ok', status: 'interrupted' } }
    });
    runtime.pushSessionEvent('ses_orphan', {
      id: 'ev_o4', sessionId: 'ses_orphan', sequence: 4, type: 'status', timestamp: updatedAt,
      data: { state: 'interrupted', interruptIntent: 'daemon_restart' }
    });

    const channel = larkSyncCardChannel('cli_bot');
    await repos.channelMappings.save({
      id: `${channel}:task_orphan_ok`,
      channel,
      externalId: 'task_orphan_ok',
      sessionId: 'ses_orphan',
      createdAt: new Date(startedAt).toISOString(),
      extra: JSON.stringify({
        app_id: 'cli_bot',
        chat_id: 'oc_orphan_chat',
        receive_id_type: 'chat_id',
        chat_type: 'group',
        card_message_id: 'om_orphan_1',
        task_id: 'task_orphan_ok',
        session_id: 'ses_orphan',
        task_name: '重启前中断任务',
        source_badge: { label: '🐾 小猫督办', color: 'purple' },
        state: 'running',
        started_at: startedAt
      })
    });
    await repos.channelMappings.save({
      id: `${channel}:task_orphan_expired`,
      channel,
      externalId: 'task_orphan_expired',
      sessionId: 'ses_orphan',
      createdAt: new Date(startedAt).toISOString(),
      extra: JSON.stringify({
        app_id: 'cli_bot',
        chat_id: 'oc_orphan_chat',
        receive_id_type: 'chat_id',
        chat_type: 'group',
        card_message_id: 'om_orphan_expired',
        task_id: 'task_orphan_expired',
        session_id: 'ses_orphan',
        task_name: '不可更新旧卡',
        source_badge: { label: '🐾 小猫督办', color: 'purple' },
        state: 'running',
        started_at: startedAt
      })
    });

    const cardService: LarkTurnSyncCardPort = {
      send: vi.fn(async input => ({ messageId: 'om_orphan_replacement', chatId: input.chatId })),
      update: vi.fn(async input => {
        if (input.messageId === 'om_orphan_expired') {
          throw new LarkServiceError('LARK_OPENAPI_ERROR', 'message cannot be updated', 502, { upstreamCode: 230012 });
        }
        return { messageId: input.messageId };
      }),
      sendText: vi.fn(async input => ({ messageId: 'om_txt', chatId: input.chatId }))
    };

    const service = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    cleanups.push(() => service.close());

    await expect(service.reconcile()).resolves.toBe(0);

    // 1) 可更新原卡：原地 PATCH 为 interrupted + 服务重启中断提示
    expect(cardService.update).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'om_orphan_1',
      state: 'interrupted',
      readOnly: true
    }));
    const okUpdate = (cardService.update as ReturnType<typeof vi.fn>).mock.calls.find(call => call[0].messageId === 'om_orphan_1')?.[0];
    expect(JSON.stringify(okUpdate.elements)).toContain('agentdock_restart_interrupted');
    expect(JSON.stringify(okUpdate.elements)).toContain('正在执行步骤一');

    // 2) 不可更新原卡：补发幂等终态卡并更新持久化状态
    expect(cardService.send).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'oc_orphan_chat',
      state: 'interrupted',
      readOnly: true,
      idempotencyKey: expect.stringMatching(/^tsync_rec_/)
    }));

    const rows = await repos.channelMappings.list(channel);
    const byTask = new Map(rows.map(row => [row.externalId, JSON.parse(row.extra ?? '{}')]));
    expect(byTask.get('task_orphan_ok')).toMatchObject({ state: 'interrupted', card_message_id: 'om_orphan_1' });
    expect(byTask.get('task_orphan_expired')).toMatchObject({ state: 'interrupted', card_message_id: 'om_orphan_replacement' });
  });

  it('parses thread:<omt_*>, regex-thread:<om_*>, and main-thread:<om_*> scopes strictly while leaving unscoped groups unchanged', () => {
    expect(parseLarkThreadScope('thread:omt_topic_123')).toEqual({ threadId: 'omt_topic_123' });
    expect(parseLarkThreadScope('regex-thread:om_trigger_456')).toEqual({ replyMessageId: 'om_trigger_456' });
    expect(parseLarkThreadScope('main-thread:om_trigger_789')).toEqual({ replyMessageId: 'om_trigger_789' });
    expect(parseLarkThreadScope('')).toEqual({});
    expect(parseLarkThreadScope('chat')).toEqual({});
    expect(parseLarkThreadScope('user:ou_alice')).toEqual({});
    expect(parseLarkThreadScope('message:om_root')).toEqual({});
    expect(parseLarkThreadScope('thread:om_not_thread')).toEqual({ invalidThreadScope: 'thread:om_not_thread' });
    expect(parseLarkThreadScope('regex-thread:omt_not_msg')).toEqual({ invalidThreadScope: 'regex-thread:omt_not_msg' });
    expect(parseLarkThreadScope('main-thread:omt_not_msg')).toEqual({ invalidThreadScope: 'main-thread:omt_not_msg' });
  });

  it('keeps quiet final text and trailing interactive plugin cards strictly inside the bound topic', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: true });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({
      id: 'ses_topic_quiet',
      source: 'lark',
      sourceId: 'cli_bot:oc_topic_grp:group:thread:omt_quiet_1',
      title: '静默话题会话'
    });

    const cardService = fakeCardService({
      threadMessages: {
        omt_quiet_1: [
          makeLarkThreadMessage({ messageId: 'om_quiet_anchor', chatId: 'oc_topic_grp', threadId: 'omt_quiet_1' })
        ]
      }
    });
    const tracker = new LarkTurnTracker();
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    syncService.start();
    cleanups.push(() => syncService.close());

    // 1) 静默文本 + 尾部 AskUserQuestion 交互卡：均严格在原话题内 replyInThread: true，且锚点同轮复用只查一次
    const quietXmlReply = [
      '请拍板接下来的发布窗口：',
      '<agentdock-ask-user-question id="q_topic_quiet_1" title="话题内确认">',
      '  <question id="slot">',
      '    <prompt>选择发布窗口</prompt>',
      '    <option value="now" recommended="true">立刻发布</option>',
      '    <option value="tonight">今晚发布</option>',
      '  </question>',
      '</agentdock-ask-user-question>'
    ].join('\n');
    const quietRes = await syncService.handleTurnEvent({
      id: 'tevt_tq_1',
      kind: 'completed',
      sessionId: 'ses_topic_quiet',
      taskId: 'task_tq_1',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_topic_grp:group:thread:omt_quiet_1',
      summary: quietXmlReply,
      timestamp: new Date().toISOString()
    });
    expect(quietRes).toMatchObject({
      action: 'synced_text',
      chatId: 'oc_topic_grp',
      chatType: 'group',
      bindingKind: 'lark-group',
      threadId: 'omt_quiet_1'
    });
    expect(cardService.listChatMessages).toHaveBeenCalledTimes(1);
    expect(cardService.sendText).not.toHaveBeenCalled();
    expect(cardService.sendInteractiveCard).not.toHaveBeenCalled();
    expect(cardService.replyText).toHaveBeenCalledTimes(1);
    expect(cardService.replyText.mock.calls[0]![0]).toMatchObject({
      messageId: 'om_quiet_anchor',
      replyInThread: true,
      idempotencyKey: 'tsync_q_task_tq_1_completed'
    });
    expect(cardService.replyInteractiveCard).toHaveBeenCalledTimes(1);
    expect(cardService.replyInteractiveCard.mock.calls[0]![0]).toMatchObject({
      messageId: 'om_quiet_anchor',
      replyInThread: true
    });
    expect(tracker.isOutboundMessage('om_reply_text_1')).toBe(true);
    expect(tracker.isOutboundMessage('om_reply_plugin_2')).toBe(true);
    const askRows = await repos.channelMappings.list(LARK_ASK_CARD_CHANNEL);
    expect(askRows).toHaveLength(1);
    expect(JSON.parse(askRows[0]!.extra!)).toMatchObject({
      replyToMessageId: 'om_quiet_anchor',
      replyInThread: true,
      threadId: 'omt_quiet_1'
    });

    // 2) 纯交互卡（无正文）静默模式：同样严格走 replyInteractiveCard + replyInThread: true
    const onlyConfirmXml = [
      '<agentdock-confirm-action id="cfm_topic_only_1" title="确认重启沙箱" risk="medium">',
      '  <summary>仅操作隔离沙箱</summary>',
      '</agentdock-confirm-action>'
    ].join('\n');
    const cardOnlyRes = await syncService.handleTurnEvent({
      id: 'tevt_tq_2',
      kind: 'completed',
      sessionId: 'ses_topic_quiet',
      taskId: 'task_tq_2',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_topic_grp:group:thread:omt_quiet_1',
      summary: onlyConfirmXml,
      timestamp: new Date().toISOString()
    });
    expect(cardOnlyRes).toMatchObject({
      action: 'synced_card',
      chatId: 'oc_topic_grp',
      threadId: 'omt_quiet_1'
    });
    expect(cardService.sendText).not.toHaveBeenCalled();
    expect(cardService.sendInteractiveCard).not.toHaveBeenCalled();
    expect(cardService.replyInteractiveCard).toHaveBeenCalledTimes(2);
    expect(cardService.replyInteractiveCard.mock.calls[1]![0]).toMatchObject({
      messageId: 'om_quiet_anchor',
      replyInThread: true
    });
    const confirmRows = await repos.channelMappings.list(LARK_OUTPUT_PLUGIN_CARD_CHANNEL);
    expect(confirmRows).toHaveLength(1);
    expect(JSON.parse(confirmRows[0]!.extra!)).toMatchObject({
      replyToMessageId: 'om_quiet_anchor',
      replyInThread: true,
      threadId: 'omt_quiet_1'
    });
  });

  it('streams cards inside bound topic, persists thread_id & reply_message_id, and replaces expired cards in the same topic', async () => {
    vi.useFakeTimers();
    try {
      const repos = createTestRepos();
      await seedBot(repos, { quietReply: false, pushIntervalMs: 500 });

      const runtime = new FakeSyncRuntime();
      runtime.addSession({
        id: 'ses_topic_stream',
        source: 'lark',
        sourceId: 'cli_bot:oc_stream_topic_grp:group:thread:omt_stream_1'
      });

      const cardService = fakeCardService({
        threadMessages: {
          omt_stream_1: [
            makeLarkThreadMessage({
              messageId: 'om_stream_anchor_1',
              chatId: 'oc_stream_topic_grp',
              threadId: 'omt_stream_1'
            })
          ]
        }
      });
      let updateCount = 0;
      cardService.update.mockImplementation(async (input: { messageId: string }) => {
        updateCount += 1;
        if (updateCount >= 2) {
          throw new LarkServiceError('LARK_OPENAPI_ERROR', 'message cannot be updated', 502, { upstreamCode: 230012 });
        }
        return { messageId: input.messageId, chatId: 'oc_stream_topic_grp' };
      });

      const tracker = new LarkTurnTracker();
      const service = new LarkTurnSyncService({
        runtime,
        configRepository: repos.config,
        cardMappings: repos.channelMappings,
        turnTracker: tracker,
        resolveService: async () => cardService,
        nowMs: () => Date.now(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      });
      service.start();
      cleanups.push(() => service.close());

      await service.handleTurnStart({
        sessionId: 'ses_topic_stream',
        taskId: 'task_ts_1',
        prompt: '排查话题里的构建报错',
        agentId: 'claude',
        sessionSource: 'lark',
        sessionSourceId: 'cli_bot:oc_stream_topic_grp:group:thread:omt_stream_1',
        timestamp: new Date().toISOString()
      });

      runtime.pushSessionEvent('ses_topic_stream', {
        id: 'ev_ts_1',
        sessionId: 'ses_topic_stream',
        sequence: 1,
        type: 'tool_call',
        timestamp: new Date().toISOString(),
        data: { id: 'tc_ts_1', name: 'run_command', input: { command: 'pnpm test' }, status: 'running' }
      });

      // 首帧心跳：通过 reply(replyInThread: true) 在话题内建卡并落盘 thread_id & reply_message_id
      await vi.advanceTimersByTimeAsync(550);
      await service.flushPending();
      expect(cardService.send).not.toHaveBeenCalled();
      expect(cardService.reply).toHaveBeenCalledTimes(1);
      expect(cardService.reply.mock.calls[0]![0]).toMatchObject({
        messageId: 'om_stream_anchor_1',
        replyInThread: true,
        state: 'running',
        idempotencyKey: 'tsync_task_ts_1'
      });

      const runningRows = await repos.channelMappings.list(larkSyncCardChannel('cli_bot'));
      expect(runningRows).toHaveLength(1);
      expect(JSON.parse(runningRows[0]!.extra!)).toMatchObject({
        card_message_id: 'om_reply_card_1',
        thread_id: 'omt_stream_1',
        reply_message_id: 'om_stream_anchor_1',
        state: 'running'
      });

      // 第二次心跳：原地 update
      runtime.pushSessionEvent('ses_topic_stream', {
        id: 'ev_ts_2',
        sessionId: 'ses_topic_stream',
        sequence: 2,
        type: 'thinking',
        timestamp: new Date().toISOString(),
        data: { text: '正在定位错误堆栈' }
      });
      await vi.advanceTimersByTimeAsync(550);
      await service.flushPending();
      expect(cardService.update).toHaveBeenCalledTimes(1);

      // 终态更新遇到 230012（卡片过期不可更新）+ 末尾交互卡：替换卡与交互卡均留在原话题，且复用已解析锚点
      const terminalReply = [
        '已定位构建错误，请确认是否自动修复。',
        '<agentdock-ask-user-question id="q_stream_topic_1" title="确认修复">',
        '  <question id="fix"><prompt>是否自动应用修复？</prompt><option value="yes">应用</option></question>',
        '</agentdock-ask-user-question>'
      ].join('\n');
      const outcome = await service.handleTurnEvent({
        id: 'tevt_ts_1',
        kind: 'completed',
        sessionId: 'ses_topic_stream',
        taskId: 'task_ts_1',
        agentId: 'claude',
        sessionSource: 'lark',
        sessionSourceId: 'cli_bot:oc_stream_topic_grp:group:thread:omt_stream_1',
        summary: terminalReply,
        timestamp: new Date().toISOString()
      });
      expect(outcome).toMatchObject({
        action: 'synced_card',
        messageId: 'om_reply_card_2',
        chatId: 'oc_stream_topic_grp',
        threadId: 'omt_stream_1'
      });
      expect(cardService.send).not.toHaveBeenCalled();
      expect(cardService.sendInteractiveCard).not.toHaveBeenCalled();
      expect(cardService.listChatMessages).toHaveBeenCalledTimes(1);
      expect(cardService.reply).toHaveBeenCalledTimes(2);
      expect(cardService.reply.mock.calls[1]![0]).toMatchObject({
        messageId: 'om_stream_anchor_1',
        replyInThread: true,
        state: 'completed',
        idempotencyKey: 'tsync_c_task_ts_1_completed'
      });
      expect(cardService.replyInteractiveCard).toHaveBeenCalledTimes(1);
      expect(cardService.replyInteractiveCard.mock.calls[0]![0]).toMatchObject({
        messageId: 'om_stream_anchor_1',
        replyInThread: true
      });
      expect(tracker.isOutboundMessage('om_reply_card_2')).toBe(true);
      expect(tracker.isOutboundMessage('om_reply_plugin_3')).toBe(true);

      const completedRows = await repos.channelMappings.list(larkSyncCardChannel('cli_bot'));
      expect(JSON.parse(completedRows[0]!.extra!)).toMatchObject({
        card_message_id: 'om_reply_card_2',
        thread_id: 'omt_stream_1',
        reply_message_id: 'om_stream_anchor_1',
        state: 'completed'
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves persisted thread routing on restart reconcile over changed session source and infers legacy records from session source', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: false, pushIntervalMs: 500 });

    const startedAt = Date.now() - 20_000;
    const updatedAt = new Date(startedAt + 10_000).toISOString();
    const runtime = new FakeSyncRuntime();
    // 1) 已持久化路由的会话，其 source 后续被改为了无范围群聊/另一话题 -> 必须优先使用已持久化路由
    runtime.addSession({
      id: 'ses_persisted_wins',
      state: 'interrupted',
      interruptIntent: 'daemon_restart',
      source: 'lark',
      sourceId: 'cli_bot:oc_rec_grp:group:thread:omt_mutated_other'
    });
    // 2) 已持久化 thread_id（无 reply_message_id），其 source 后续被改为了普通群聊 -> 必须用持久化 thread_id 查锚点，忽略变更后的 source
    runtime.addSession({
      id: 'ses_persisted_thread_only',
      state: 'interrupted',
      interruptIntent: 'daemon_restart',
      source: 'lark',
      sourceId: 'cli_bot:oc_rec_grp:group:chat'
    });
    // 3) 旧记录缺少 thread_id/reply_message_id，按会话 source 推断 thread:<omt_*>
    runtime.addSession({
      id: 'ses_legacy_thread',
      state: 'interrupted',
      interruptIntent: 'daemon_restart',
      source: 'lark',
      sourceId: 'cli_bot:oc_rec_grp:group:thread:omt_legacy_1'
    });
    // 4) 旧记录缺少 thread_id/reply_message_id，按会话 source 推断 regex-thread:<om_*>
    runtime.addSession({
      id: 'ses_legacy_regex',
      state: 'interrupted',
      interruptIntent: 'daemon_restart',
      source: 'lark',
      sourceId: 'cli_bot:oc_rec_grp:group:regex-thread:om_legacy_regex_1'
    });

    for (const [sessionId, taskId] of [
      ['ses_persisted_wins', 'task_rec_persisted'],
      ['ses_persisted_thread_only', 'task_rec_persisted_thread_only'],
      ['ses_legacy_thread', 'task_rec_legacy_thread'],
      ['ses_legacy_regex', 'task_rec_legacy_regex']
    ] as const) {
      runtime.addTask({
        id: taskId,
        sessionId,
        prompt: '重启前任务',
        status: 'interrupted',
        createdAt: new Date(startedAt).toISOString(),
        updatedAt
      });
    }

    const channel = larkSyncCardChannel('cli_bot');
    await repos.channelMappings.save({
      id: `${channel}:task_rec_persisted`,
      channel,
      externalId: 'task_rec_persisted',
      sessionId: 'ses_persisted_wins',
      createdAt: new Date(startedAt).toISOString(),
      extra: JSON.stringify({
        app_id: 'cli_bot',
        chat_id: 'oc_rec_grp',
        receive_id_type: 'chat_id',
        chat_type: 'group',
        thread_id: 'omt_original_persisted',
        reply_message_id: 'om_original_persisted_anchor',
        card_message_id: 'om_exp_persisted',
        task_id: 'task_rec_persisted',
        session_id: 'ses_persisted_wins',
        task_name: '持久化路由优先任务',
        state: 'running',
        started_at: startedAt
      })
    });
    await repos.channelMappings.save({
      id: `${channel}:task_rec_persisted_thread_only`,
      channel,
      externalId: 'task_rec_persisted_thread_only',
      sessionId: 'ses_persisted_thread_only',
      createdAt: new Date(startedAt).toISOString(),
      extra: JSON.stringify({
        app_id: 'cli_bot',
        chat_id: 'oc_rec_grp',
        receive_id_type: 'chat_id',
        chat_type: 'group',
        thread_id: 'omt_persisted_only',
        card_message_id: 'om_exp_persisted_thread_only',
        task_id: 'task_rec_persisted_thread_only',
        session_id: 'ses_persisted_thread_only',
        task_name: '仅持久化 thread_id 优先任务',
        state: 'running',
        started_at: startedAt
      })
    });
    await repos.channelMappings.save({
      id: `${channel}:task_rec_legacy_thread`,
      channel,
      externalId: 'task_rec_legacy_thread',
      sessionId: 'ses_legacy_thread',
      createdAt: new Date(startedAt).toISOString(),
      extra: JSON.stringify({
        app_id: 'cli_bot',
        chat_id: 'oc_rec_grp',
        receive_id_type: 'chat_id',
        chat_type: 'group',
        card_message_id: 'om_exp_legacy_thread',
        task_id: 'task_rec_legacy_thread',
        session_id: 'ses_legacy_thread',
        task_name: '旧记录推断话题任务',
        state: 'running',
        started_at: startedAt
      })
    });
    await repos.channelMappings.save({
      id: `${channel}:task_rec_legacy_regex`,
      channel,
      externalId: 'task_rec_legacy_regex',
      sessionId: 'ses_legacy_regex',
      createdAt: new Date(startedAt).toISOString(),
      extra: JSON.stringify({
        app_id: 'cli_bot',
        chat_id: 'oc_rec_grp',
        receive_id_type: 'chat_id',
        chat_type: 'group',
        card_message_id: 'om_exp_legacy_regex',
        task_id: 'task_rec_legacy_regex',
        session_id: 'ses_legacy_regex',
        task_name: '旧记录推断正则话题任务',
        state: 'running',
        started_at: startedAt
      })
    });

    const cardService = fakeCardService({
      threadMessages: {
        omt_persisted_only: [
          makeLarkThreadMessage({ messageId: 'om_persisted_only_resolved', chatId: 'oc_rec_grp', threadId: 'omt_persisted_only' })
        ],
        omt_legacy_1: [
          makeLarkThreadMessage({ messageId: 'om_legacy_anchor_resolved', chatId: 'oc_rec_grp', threadId: 'omt_legacy_1' })
        ]
      }
    });
    cardService.update.mockRejectedValue(
      new LarkServiceError('LARK_OPENAPI_ERROR', 'message cannot be updated', 502, { upstreamCode: 230012 })
    );

    const service = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    cleanups.push(() => service.close());

    await expect(service.reconcile()).resolves.toBe(0);

    // 全部走 reply(replyInThread: true)，零 group-stream send
    expect(cardService.send).not.toHaveBeenCalled();
    expect(cardService.reply).toHaveBeenCalledTimes(4);
    // 仅为无 reply_message_id 的两个 thread 任务查 listChatMessages，绝未查询变更后的 omt_mutated_other
    expect(cardService.listChatMessages).toHaveBeenCalledTimes(2);
    expect(cardService.listChatMessages).toHaveBeenCalledWith({
      threadId: 'omt_persisted_only',
      order: 'desc',
      pageSize: 50
    });
    expect(cardService.listChatMessages).toHaveBeenCalledWith({
      threadId: 'omt_legacy_1',
      order: 'desc',
      pageSize: 50
    });

    const replyByTask = new Map(cardService.reply.mock.calls.map(call => [call[0].taskId, call[0]]));
    expect(replyByTask.get('task_rec_persisted')).toMatchObject({
      messageId: 'om_original_persisted_anchor',
      replyInThread: true,
      idempotencyKey: 'tsync_rec_om_exp_persisted_interrupted'
    });
    expect(replyByTask.get('task_rec_persisted_thread_only')).toMatchObject({
      messageId: 'om_persisted_only_resolved',
      replyInThread: true,
      idempotencyKey: 'tsync_rec_om_exp_persisted_thread_only_interrupted'.slice(0, 50)
    });
    expect(replyByTask.get('task_rec_legacy_thread')).toMatchObject({
      messageId: 'om_legacy_anchor_resolved',
      replyInThread: true,
      idempotencyKey: 'tsync_rec_om_exp_legacy_thread_interrupted'
    });
    expect(replyByTask.get('task_rec_legacy_regex')).toMatchObject({
      messageId: 'om_legacy_regex_1',
      replyInThread: true,
      idempotencyKey: 'tsync_rec_om_exp_legacy_regex_interrupted'
    });

    const savedRows = await repos.channelMappings.list(channel);
    const savedByTask = new Map(savedRows.map(row => [row.externalId, JSON.parse(row.extra!)]));
    expect(savedByTask.get('task_rec_persisted')).toMatchObject({
      thread_id: 'omt_original_persisted',
      reply_message_id: 'om_original_persisted_anchor',
      state: 'interrupted'
    });
    expect(savedByTask.get('task_rec_persisted_thread_only')).toMatchObject({
      thread_id: 'omt_persisted_only',
      reply_message_id: 'om_persisted_only_resolved',
      state: 'interrupted'
    });
    expect(savedByTask.get('task_rec_legacy_thread')).toMatchObject({
      thread_id: 'omt_legacy_1',
      reply_message_id: 'om_legacy_anchor_resolved',
      state: 'interrupted'
    });
    expect(savedByTask.get('task_rec_legacy_regex')).toMatchObject({
      reply_message_id: 'om_legacy_regex_1',
      state: 'interrupted'
    });
  });

  it('routes regex-thread:<om_*> sessions directly to the trigger message with replyInThread: true without listChatMessages', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: false });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({
      id: 'ses_regex_topic',
      source: 'lark',
      sourceId: 'cli_bot:oc_regex_grp:group:regex-thread:om_regex_root_1'
    });

    const cardService = fakeCardService();
    const tracker = new LarkTurnTracker();
    const service = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    service.start();
    cleanups.push(() => service.close());

    const xmlSummary = [
      '正则话题告警已分析完毕。',
      '<agentdock-ask-user-question id="q_regex_1" title="处理方式">',
      '  <question id="act"><prompt>是否自动回滚？</prompt><option value="rollback">回滚</option></question>',
      '</agentdock-ask-user-question>'
    ].join('\n');

    const cardRes = await service.handleTurnEvent({
      id: 'tevt_rx_1',
      kind: 'completed',
      sessionId: 'ses_regex_topic',
      taskId: 'task_rx_1',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_regex_grp:group:regex-thread:om_regex_root_1',
      summary: xmlSummary,
      timestamp: new Date().toISOString()
    });
    expect(cardRes).toMatchObject({ action: 'synced_card', chatId: 'oc_regex_grp', bindingKind: 'lark-group' });
    expect(cardService.listChatMessages).not.toHaveBeenCalled();
    expect(cardService.send).not.toHaveBeenCalled();
    expect(cardService.sendInteractiveCard).not.toHaveBeenCalled();
    expect(cardService.reply).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'om_regex_root_1',
      replyInThread: true,
      idempotencyKey: 'tsync_task_rx_1_completed'
    }));
    expect(cardService.replyInteractiveCard).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'om_regex_root_1',
      replyInThread: true
    }));

    // 静默文本模式同样直接 replyText 到 om_regex_root_1
    await seedBot(repos, { originalAppId: 'cli_bot', quietReply: true });
    const textRes = await service.handleTurnEvent({
      id: 'tevt_rx_2',
      kind: 'completed',
      sessionId: 'ses_regex_topic',
      taskId: 'task_rx_2',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_regex_grp:group:regex-thread:om_regex_root_1',
      summary: '回滚已完成。',
      timestamp: new Date().toISOString()
    });
    expect(textRes).toMatchObject({ action: 'synced_text', chatId: 'oc_regex_grp' });
    expect(cardService.listChatMessages).not.toHaveBeenCalled();
    expect(cardService.sendText).not.toHaveBeenCalled();
    expect(cardService.replyText).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'om_regex_root_1',
      replyInThread: true,
      idempotencyKey: 'tsync_q_task_rx_2_completed'
    }));
  });

  it('fails explicitly without ever falling back to the group main stream when anchor lookup or reply fails', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: false });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({
      id: 'ses_fail_topic',
      source: 'lark',
      sourceId: 'cli_bot:oc_fail_grp:group:thread:omt_fail_1'
    });
    runtime.addSession({
      id: 'ses_malformed_regex',
      source: 'lark',
      sourceId: 'cli_bot:oc_fail_grp:group:regex-thread:omt_wrong_prefix'
    });

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    // 1) listChatMessages 只返回已删除或不匹配消息 -> 报 LARK_THREAD_ANCHOR_NOT_FOUND，零 send
    const noAnchorService = fakeCardService({
      threadMessages: {
        omt_fail_1: [
          makeLarkThreadMessage({ messageId: 'om_del', chatId: 'oc_fail_grp', threadId: 'omt_fail_1', deleted: true }),
          makeLarkThreadMessage({ messageId: 'om_other_chat', chatId: 'oc_other', threadId: 'omt_fail_1' }),
          makeLarkThreadMessage({ messageId: 'om_other_thread', chatId: 'oc_fail_grp', threadId: 'omt_other' })
        ]
      }
    });
    const service1 = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => noAnchorService,
      log
    });
    cleanups.push(() => service1.close());

    await expect(service1.handleTurnEvent({
      id: 'tevt_fail_1',
      kind: 'completed',
      sessionId: 'ses_fail_topic',
      taskId: 'task_fail_1',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_fail_grp:group:thread:omt_fail_1',
      summary: '绝不能泄漏到群主流',
      timestamp: new Date().toISOString()
    })).rejects.toMatchObject({ code: 'LARK_THREAD_ANCHOR_NOT_FOUND' });
    expect(noAnchorService.send).not.toHaveBeenCalled();
    expect(noAnchorService.reply).not.toHaveBeenCalled();

    // 2) listChatMessages 抛错 -> 向上报错，零 send
    noAnchorService.listChatMessages.mockRejectedValueOnce(
      new LarkServiceError('LARK_OPENAPI_ERROR', 'permission denied', 403, { upstreamCode: 99991672 })
    );
    await expect(service1.handleTurnEvent({
      id: 'tevt_fail_2',
      kind: 'completed',
      sessionId: 'ses_fail_topic',
      taskId: 'task_fail_2',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_fail_grp:group:thread:omt_fail_1',
      summary: '拉取失败也不能回退群主流',
      timestamp: new Date().toISOString()
    })).rejects.toMatchObject({ code: 'LARK_OPENAPI_ERROR' });
    expect(noAnchorService.send).not.toHaveBeenCalled();

    // 3) 非法 regex-thread:omt_* -> 报 INVALID_LARK_THREAD_SCOPE，绝不传 omt_* 给 reply，零 send
    await expect(service1.handleTurnEvent({
      id: 'tevt_fail_bad_scope',
      kind: 'completed',
      sessionId: 'ses_malformed_regex',
      taskId: 'task_fail_bad_scope',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_fail_grp:group:regex-thread:omt_wrong_prefix',
      summary: '非法 scope 不应回退群主流',
      timestamp: new Date().toISOString()
    })).rejects.toMatchObject({ code: 'INVALID_LARK_THREAD_SCOPE' });
    expect(noAnchorService.reply).not.toHaveBeenCalled();
    expect(noAnchorService.send).not.toHaveBeenCalled();

    // 4) reply() 投递失败 -> 向上报错，零 send；静默模式 replyText() / replyInteractiveCard() 失败 -> 零 sendText / sendInteractiveCard
    const replyFailService = fakeCardService({
      threadMessages: {
        omt_fail_1: [
          makeLarkThreadMessage({ messageId: 'om_fail_anchor', chatId: 'oc_fail_grp', threadId: 'omt_fail_1' })
        ]
      }
    });
    replyFailService.reply.mockRejectedValue(new LarkServiceError('LARK_OPENAPI_ERROR', 'reply failed', 502));
    replyFailService.replyText.mockRejectedValue(new LarkServiceError('LARK_OPENAPI_ERROR', 'replyText failed', 502));
    replyFailService.replyInteractiveCard.mockRejectedValue(new LarkServiceError('LARK_OPENAPI_ERROR', 'replyInteractiveCard failed', 502));

    const service2 = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => replyFailService,
      log
    });
    cleanups.push(() => service2.close());

    await expect(service2.handleTurnEvent({
      id: 'tevt_fail_3',
      kind: 'completed',
      sessionId: 'ses_fail_topic',
      taskId: 'task_fail_3',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_fail_grp:group:thread:omt_fail_1',
      summary: '卡片 reply 失败不能回退群主流',
      timestamp: new Date().toISOString()
    })).rejects.toThrow('reply failed');
    expect(replyFailService.send).not.toHaveBeenCalled();

    // 静默文本模式：纯交互卡失败 -> 报错且零 sendInteractiveCard
    await seedBot(repos, { originalAppId: 'cli_bot', quietReply: true });
    await expect(service2.handleTurnEvent({
      id: 'tevt_fail_4',
      kind: 'completed',
      sessionId: 'ses_fail_topic',
      taskId: 'task_fail_4',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_fail_grp:group:thread:omt_fail_1',
      summary: '<agentdock-confirm-action id="cfm_fail_1" title="失败测试"><summary>不应逃逸</summary></agentdock-confirm-action>',
      timestamp: new Date().toISOString()
    })).rejects.toThrow('replyInteractiveCard failed');
    expect(replyFailService.sendInteractiveCard).not.toHaveBeenCalled();

    // 静默文本模式：replyText 失败 -> 报错且零 sendText（用 fake timers 跳过重试退避等待）
    vi.useFakeTimers();
    try {
      const quietFailPromise = service2.handleTurnEvent({
        id: 'tevt_fail_5',
        kind: 'completed',
        sessionId: 'ses_fail_topic',
        taskId: 'task_fail_5',
        agentId: 'claude',
        sessionSource: 'lark',
        sessionSourceId: 'cli_bot:oc_fail_grp:group:thread:omt_fail_1',
        summary: '纯文本 reply 失败不能回退群主流',
        timestamp: new Date().toISOString()
      });
      const assertion = expect(quietFailPromise).rejects.toThrow('replyText failed');
      await vi.advanceTimersByTimeAsync(5_000);
      await assertion;
      expect(replyFailService.sendText).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }

    // 5) 重启对账期间替换卡 reply 失败 -> unresolved=1，零 send
    const startedAt = Date.now() - 10_000;
    runtime.addTask({
      id: 'task_rec_fail',
      sessionId: 'ses_fail_topic',
      prompt: '重启替换失败测试',
      status: 'interrupted',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date().toISOString()
    });
    const channel = larkSyncCardChannel('cli_bot');
    await repos.channelMappings.save({
      id: `${channel}:task_rec_fail`,
      channel,
      externalId: 'task_rec_fail',
      sessionId: 'ses_fail_topic',
      createdAt: new Date(startedAt).toISOString(),
      extra: JSON.stringify({
        app_id: 'cli_bot',
        chat_id: 'oc_fail_grp',
        receive_id_type: 'chat_id',
        chat_type: 'group',
        thread_id: 'omt_fail_1',
        reply_message_id: 'om_fail_anchor',
        card_message_id: 'om_exp_fail',
        task_id: 'task_rec_fail',
        session_id: 'ses_fail_topic',
        task_name: '重启替换失败测试',
        state: 'running',
        started_at: startedAt
      })
    });
    replyFailService.update.mockRejectedValueOnce(
      new LarkServiceError('LARK_OPENAPI_ERROR', 'unupdatable', 502, { upstreamCode: 230012 })
    );
    await expect(service2.reconcile()).resolves.toBe(1);
    expect(replyFailService.send).not.toHaveBeenCalled();
  });

  it('sends exact Feishu HTTP reply_in_thread requests (never omt_* in path and zero group-stream POSTs), exposes topic URL, and documents topic sync in agent tools prompt', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: false });

    const requests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    let msgSeq = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      requests.push({ method, url, ...(body ? { body } : {}) });
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok_http', expire: 7200 }));
      }
      if (method === 'GET' && url.includes('/open-apis/im/v1/messages?')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                message_id: 'om_http_deleted',
                chat_id: 'oc_http_grp',
                thread_id: 'omt_http_topic',
                msg_type: 'text',
                create_time: '2000',
                deleted: true,
                body: { content: '{"text":"deleted"}' }
              },
              {
                message_id: 'om_http_anchor',
                chat_id: 'oc_http_grp',
                thread_id: 'omt_http_topic',
                msg_type: 'text',
                create_time: '1000',
                deleted: false,
                body: { content: '{"text":"topic root"}' }
              }
            ]
          }
        }));
      }
      if (method === 'POST' && url.includes('/reply')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { message_id: `om_http_sent_${++msgSeq}`, chat_id: 'oc_http_grp' }
        }));
      }
      return new Response(JSON.stringify({ code: 0, data: {} }));
    });

    const realCardService = createLarkCardService(
      { LARK_OPEN_API_BASE_URL: 'http://fake-feishu.local' },
      fetcher as typeof globalThis.fetch,
      { appId: 'cli_bot', appSecret: 'super-secret-value-999' }
    );

    // 底层 LarkCardService 亦拒绝把 omt_* 传给 reply 接口
    await expect(realCardService.reply({ messageId: 'omt_http_topic', state: 'completed', markdown: 'bad' }))
      .rejects.toMatchObject({ code: 'INVALID_MESSAGE_ID' });
    await expect(realCardService.replyText({ messageId: 'omt_http_topic', text: 'bad' }))
      .rejects.toMatchObject({ code: 'INVALID_MESSAGE_ID' });
    await expect(realCardService.replyInteractiveCard({ messageId: 'omt_http_topic', card: {} }))
      .rejects.toMatchObject({ code: 'INVALID_MESSAGE_ID' });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({
      id: 'ses_http_topic',
      source: 'lark',
      sourceId: 'cli_bot:oc_http_grp:group:thread:omt_http_topic',
      title: 'HTTP 校验话题会话'
    });

    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => realCardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    cleanups.push(() => syncService.close());

    // 1) Trace 卡片 + 尾部交互卡
    await syncService.handleTurnEvent({
      id: 'tevt_http_1',
      kind: 'completed',
      sessionId: 'ses_http_topic',
      taskId: 'task_http_1',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_http_grp:group:thread:omt_http_topic',
      summary: [
        '话题同步卡片正文。',
        '<agentdock-ask-user-question id="q_http_1" title="HTTP 确认">',
        '  <question id="ok"><prompt>继续？</prompt><option value="yes">继续</option></question>',
        '</agentdock-ask-user-question>'
      ].join('\n'),
      timestamp: new Date().toISOString()
    });

    // 2) 静默纯文本
    await seedBot(repos, { originalAppId: 'cli_bot', quietReply: true });
    await syncService.handleTurnEvent({
      id: 'tevt_http_2',
      kind: 'completed',
      sessionId: 'ses_http_topic',
      taskId: 'task_http_2',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_http_grp:group:thread:omt_http_topic',
      summary: '话题静默纯文本回复。',
      timestamp: new Date().toISOString()
    });

    // 校验 HTTP 请求路径与参数：
    const listReqs = requests.filter(r => r.method === 'GET' && r.url.includes('/open-apis/im/v1/messages?'));
    expect(listReqs.length).toBeGreaterThanOrEqual(1);
    const listUrl = new URL(listReqs[0]!.url);
    expect(listUrl.searchParams.get('container_id_type')).toBe('thread');
    expect(listUrl.searchParams.get('container_id')).toBe('omt_http_topic');
    expect(listUrl.searchParams.get('page_size')).toBe('50');
    expect(listUrl.searchParams.get('sort_type')).toBe('ByCreateTimeDesc');

    const groupStreamPosts = requests.filter(r => r.method === 'POST' && r.url.includes('/open-apis/im/v1/messages?'));
    expect(groupStreamPosts).toHaveLength(0);

    const omtReplyPosts = requests.filter(r => r.url.includes('/messages/omt_'));
    expect(omtReplyPosts).toHaveLength(0);

    const replyPosts = requests.filter(r => r.method === 'POST' && r.url.includes('/open-apis/im/v1/messages/om_http_anchor/reply'));
    expect(replyPosts).toHaveLength(3); // 主卡片 + 尾部交互卡 + 静默纯文本
    for (const req of replyPosts) {
      expect(req.body?.reply_in_thread).toBe(true);
      expect(typeof req.body?.uuid).toBe('string');
      expect((req.body?.uuid as string).length).toBeGreaterThan(0);
    }
    expect(replyPosts.map(r => r.body?.msg_type)).toEqual(['interactive', 'interactive', 'text']);

    // 3) GET /api/sessions/:id/lark-binding 返回包含话题 ID 的飞书链接
    const app = Fastify();
    cleanups.push(() => app.close());
    await registerLarkRoutes(app, {
      config: repos.config,
      cardMappings: repos.channelMappings,
      runtime: runtime as any,
      listeningDisabled: true
    });
    const bindingRes = await app.inject({ method: 'GET', url: '/api/sessions/ses_http_topic/lark-binding' });
    expect(bindingRes.statusCode).toBe(200);
    expect(bindingRes.json().larkBinding).toMatchObject({
      kind: 'lark-group',
      chatId: 'oc_http_grp',
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_http_grp&threadId=omt_http_topic'
    });

    // 4) agent-tools 提示词准确说明话题绑定回原话题、无范围群绑定同步群主线程
    const prompt = larkGroupToolsPrompt(true, 'agent-dock', true);
    expect(prompt).toContain('绑定到飞书话题的会话会自动回复回原话题');
    expect(prompt).toContain('无话题范围的普通群/托管群绑定同步至群主线程');
    expect(prompt).toContain('--final');
    expect(prompt).toContain('进度消息不要加 --final');
  });

  it('only dedups explicit final group sends in the same thread; progress and cross-thread sends still sync (#42)', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { groupToolsEnabled: true, groupToolsAllowSend: true, quietReply: false });
    const session: Session = {
      id: 'ses_issue42_topic',
      agentId: 'claude',
      state: 'idle',
      cwd: '/tmp',
      source: 'lark',
      sourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      runId: 'run_issue42',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await repos.sessions.save(session);

    const tracker = new LarkTurnTracker();
    const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://127.0.0.1:4310');
    const groupClient = {
      getChatMembers: vi.fn(async () => ({ items: [], hasMore: false, securityLimited: false })),
      listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })),
      getMessage: vi.fn(async (messageId: string) => {
        if (messageId === 'om_other_anchor') {
          return {
            messageId: 'om_other_anchor',
            chatId: 'oc_issue42',
            threadId: 'omt_other',
            rootId: 'om_other_anchor',
            messageType: 'text',
            rawContent: '{"text":"other"}',
            createTime: '1700000000000',
            sender: { id: 'ou_u1', senderType: 'user' },
            mentions: []
          };
        }
        return {
          messageId: 'om_orig_anchor',
          chatId: 'oc_issue42',
          threadId: 'omt_original',
          rootId: 'om_orig_anchor',
          messageType: 'text',
          rawContent: '{"text":"orig"}',
          createTime: '1700000000000',
          sender: { id: 'ou_u1', senderType: 'user' },
          mentions: []
        };
      }),
      sendText: vi.fn(async () => ({ messageId: 'om_main_sent', chatId: 'oc_issue42' })),
      replyText: vi.fn(async (input: { messageId: string; replyInThread?: boolean; text?: string }) => ({
        messageId: `om_reply_${input.messageId}`,
        chatId: 'oc_issue42',
        ...(input.replyInThread ? { threadId: input.messageId === 'om_orig_anchor' ? 'omt_original' : 'omt_other', rootId: input.messageId } : {})
      })),
      sendPost: vi.fn(),
      replyPost: vi.fn(),
      uploadImage: vi.fn(),
      sendImage: vi.fn(),
      replyImage: vi.fn()
    };
    const agentTools = new LarkAgentToolsService(capabilities, repos.config, {
      clientFactory: () => groupClient as any,
      onGroupSent: record => tracker.recordGroupSend(record)
    });

    const runtime = new FakeSyncRuntime();
    runtime.addSession(session);
    const cardService = fakeCardService();
    cardService.listChatMessages.mockResolvedValue({
      items: [{
        messageId: 'om_orig_anchor',
        chatId: 'oc_issue42',
        threadId: 'omt_original',
        messageType: 'text',
        rawContent: '{"text":"root"}',
        createTime: '1700000000000',
        sender: { id: 'ou_u1', senderType: 'user' },
        mentions: []
      }],
      hasMore: false
    });
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    syncService.start();
    cleanups.push(() => { syncService.close(); capabilities.close(); });

    const issued = await agentTools.issueCapability('ses_issue42_topic');

    // Case 1: 同轮用群工具发往同群主流（无 replyTo）-> 不能误去重原话题，原话题仍正常收到同步回复
    await syncService.handleTurnStart({
      sessionId: 'ses_issue42_topic',
      taskId: 'task_42_main_stream',
      prompt: 'Web 追问 1',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      timestamp: new Date().toISOString()
    });
    await agentTools.send(issued.agentdock_group_tools_token, { content: '发到群主流的旁路通知' });
    const res1 = await syncService.handleTurnEvent({
      id: 'tevt_42_1',
      kind: 'completed',
      sessionId: 'ses_issue42_topic',
      taskId: 'task_42_main_stream',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      summary: '原话题应当收到的最终回答 1',
      timestamp: new Date().toISOString()
    });
    expect(res1).toMatchObject({ action: 'synced_card', category: 'web', chatId: 'oc_issue42', threadId: 'omt_original' });
    expect(cardService.reply).toHaveBeenCalledTimes(1);
    expect(cardService.reply).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: 'om_orig_anchor',
      replyInThread: true
    }));

    // Case 2: 同轮用群工具发往同群另一个话题（omt_other）-> 不能误去重原话题
    await syncService.handleTurnStart({
      sessionId: 'ses_issue42_topic',
      taskId: 'task_42_other_thread',
      prompt: 'Web 追问 2',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      timestamp: new Date().toISOString()
    });
    await agentTools.send(issued.agentdock_group_tools_token, {
      content: '发到另一个话题的消息',
      replyTo: 'om_other_anchor',
      inThread: true
    });
    const res2 = await syncService.handleTurnEvent({
      id: 'tevt_42_2',
      kind: 'completed',
      sessionId: 'ses_issue42_topic',
      taskId: 'task_42_other_thread',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      summary: '原话题应当收到的最终回答 2',
      timestamp: new Date().toISOString()
    });
    expect(res2).toMatchObject({ action: 'synced_card', category: 'web', chatId: 'oc_issue42', threadId: 'omt_original' });
    expect(cardService.reply).toHaveBeenCalledTimes(2);

    // Case 3: 同轮在原话题发的是进度消息（无 final）-> 不视为最终回答已送达，仍须同步最终回答
    await syncService.handleTurnStart({
      sessionId: 'ses_issue42_topic',
      taskId: 'task_42_same_thread',
      prompt: 'Web 追问 3',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      timestamp: new Date().toISOString()
    });
    await agentTools.send(issued.agentdock_group_tools_token, {
      content: '正在原话题处理，稍后给结论',
      replyTo: 'om_orig_anchor',
      inThread: true
    });
    const res3 = await syncService.handleTurnEvent({
      id: 'tevt_42_3',
      kind: 'completed',
      sessionId: 'ses_issue42_topic',
      taskId: 'task_42_same_thread',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      summary: '原话题应当收到的最终回答 3',
      timestamp: new Date().toISOString()
    });
    expect(res3).toMatchObject({ action: 'synced_card', category: 'web', chatId: 'oc_issue42', threadId: 'omt_original' });
    expect(cardService.reply).toHaveBeenCalledTimes(3);
    expect(cardService.reply).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: 'om_orig_anchor',
      replyInThread: true
    }));

    // Case 4: 同轮在原话题显式发送 final -> 命中同话题作用域，跳过重复同步
    await syncService.handleTurnStart({
      sessionId: 'ses_issue42_topic',
      taskId: 'task_42_same_thread_final',
      prompt: 'Web 追问 4',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      timestamp: new Date().toISOString()
    });
    await agentTools.send(issued.agentdock_group_tools_token, {
      content: '已在原话题直接交付最终回答',
      replyTo: 'om_orig_anchor',
      inThread: true,
      final: true
    });
    const res4 = await syncService.handleTurnEvent({
      id: 'tevt_42_4',
      kind: 'completed',
      sessionId: 'ses_issue42_topic',
      taskId: 'task_42_same_thread_final',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      summary: '无需重复发送',
      timestamp: new Date().toISOString()
    });
    expect(res4).toEqual({ action: 'skipped', reason: 'group_send_deduped' });
    expect(cardService.reply).toHaveBeenCalledTimes(3);

    // Case 5: 同一轮先发进度、再发 final -> 最终回答只经群工具送达一次，自动同步不再重复
    await syncService.handleTurnStart({
      sessionId: 'ses_issue42_topic',
      taskId: 'task_42_progress_then_final',
      prompt: 'Web 追问 5',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      timestamp: new Date().toISOString()
    });
    await agentTools.send(issued.agentdock_group_tools_token, {
      content: '进度：正在原话题处理',
      replyTo: 'om_orig_anchor',
      inThread: true
    });
    await agentTools.send(issued.agentdock_group_tools_token, {
      content: '最终回答 5：已处理完成',
      replyTo: 'om_orig_anchor',
      inThread: true,
      final: true
    });
    const finalCalls = groupClient.replyText.mock.calls.filter(([input]) => String(input.text).includes('最终回答 5'));
    expect(finalCalls).toHaveLength(1);
    const res5 = await syncService.handleTurnEvent({
      id: 'tevt_42_5',
      kind: 'completed',
      sessionId: 'ses_issue42_topic',
      taskId: 'task_42_progress_then_final',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_issue42:group:thread:omt_original',
      summary: '最终回答 5：已处理完成',
      timestamp: new Date().toISOString()
    });
    expect(res5).toEqual({ action: 'skipped', reason: 'group_send_deduped' });
    expect(cardService.reply).toHaveBeenCalledTimes(3);
    expect(groupClient.replyText.mock.calls.filter(([input]) => String(input.text).includes('最终回答 5'))).toHaveLength(1);
  });

  it('scopes group_send_deduped accurately for regex-thread and main-stream bindings (#42)', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { quietReply: true });
    const tracker = new LarkTurnTracker();
    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_regex_42', source: 'lark', sourceId: 'cli_bot:oc_grp42:group:regex-thread:om_regex_root' });
    runtime.addSession({ id: 'ses_main_42', source: 'lark', sourceId: 'cli_bot:oc_grp42:group:chat' });
    const cardService = fakeCardService();
    let clock = 1_700_000_000_000;
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: tracker,
      resolveService: async () => cardService,
      nowMs: () => clock,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    syncService.start();
    cleanups.push(() => syncService.close());

    // regex-thread 会话：同群发往其他话题不误去重
    await syncService.handleTurnStart({
      sessionId: 'ses_regex_42',
      taskId: 'task_regex_1',
      prompt: '追问 regex 话题',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_grp42:group:regex-thread:om_regex_root',
      timestamp: new Date(clock).toISOString()
    });
    clock += 100;
    tracker.recordGroupSend({
      sessionId: 'ses_regex_42',
      appId: 'cli_bot',
      chatId: 'oc_grp42',
      messageId: 'om_send_other',
      replyTo: 'om_unrelated',
      inThread: true,
      rootId: 'om_unrelated',
      timestamp: clock,
      final: true
    });
    const regexSynced = await syncService.handleTurnEvent({
      id: 'tevt_regex_1',
      kind: 'completed',
      sessionId: 'ses_regex_42',
      taskId: 'task_regex_1',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_grp42:group:regex-thread:om_regex_root',
      summary: 'regex 话题正文',
      timestamp: new Date(clock + 100).toISOString()
    });
    expect(regexSynced).toMatchObject({ action: 'synced_text', chatId: 'oc_grp42' });
    expect(cardService.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_regex_root', replyInThread: true }));

    // 群主流会话：发在子话题内的消息不误去重群主流同步
    clock += 1000;
    await syncService.handleTurnStart({
      sessionId: 'ses_main_42',
      taskId: 'task_main_1',
      prompt: '追问群主流',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_grp42:group:chat',
      timestamp: new Date(clock).toISOString()
    });
    clock += 100;
    tracker.recordGroupSend({
      sessionId: 'ses_main_42',
      appId: 'cli_bot',
      chatId: 'oc_grp42',
      messageId: 'om_send_subthread',
      replyTo: 'om_sub',
      inThread: true,
      threadId: 'omt_sub',
      timestamp: clock,
      final: true
    });
    const mainSynced = await syncService.handleTurnEvent({
      id: 'tevt_main_1',
      kind: 'completed',
      sessionId: 'ses_main_42',
      taskId: 'task_main_1',
      agentId: 'claude',
      sessionSource: 'lark',
      sessionSourceId: 'cli_bot:oc_grp42:group:chat',
      summary: '群主流正文',
      timestamp: new Date(clock + 100).toISOString()
    });
    expect(mainSynced).toMatchObject({ action: 'synced_text', chatId: 'oc_grp42' });
    expect(cardService.sendText).toHaveBeenCalledTimes(1);
  });

  it('redacts inline privateKeyPem from client_assertion bot config in synced turn output', async () => {
    const { privateKey: inlinePem } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const pemBody = inlinePem.split('\n').slice(1, -2).join('\n');
    const repos = createTestRepos();
    await seedBot(repos, {
      appId: 'cli_pem_bot',
      authMode: 'client_assertion',
      appSecret: undefined,
      clientAssertion: {
        type: 'private_key',
        privateKeyPem: inlinePem
      }
    });
    await bindHandover(repos, {
      appId: 'cli_pem_bot',
      chatId: 'oc_pem_chat',
      sessionId: 'ses_pem_1',
      turnSync: { enabled: true, quietReply: true }
    });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_pem_1', source: 'assistant-main' });
    const cardService = fakeCardService();
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    cleanups.push(() => syncService.close());

    runtime.addTask({
      id: 'task_pem_1',
      sessionId: 'ses_pem_1',
      prompt: 'test pem redaction',
      status: 'completed',
      origin: 'user',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const res = await syncService.handleTurnEvent({
      id: 'tevt_pem_1',
      kind: 'completed',
      sessionId: 'ses_pem_1',
      taskId: 'task_pem_1',
      agentId: 'claude',
      summary: `Leaked key: ${inlinePem}`,
      timestamp: new Date().toISOString()
    });
    expect(res).toMatchObject({ action: 'synced_card', chatId: 'oc_pem_chat' });
    const sentPayload = JSON.stringify((cardService.send as any).mock.calls[0]?.[0] ?? {});
    expect(sentPayload).not.toContain(pemBody);
    expect(sentPayload).not.toContain('BEGIN PRIVATE KEY');
  });

  it('surfaces stream error detail without leaking pre-tool prose in quiet sync mode (#124)', async () => {
    const repos = createTestRepos();
    await seedBot(repos, { appId: 'cli_err_bot', quietReply: true });
    await bindHandover(repos, {
      appId: 'cli_err_bot',
      chatId: 'oc_err_chat',
      sessionId: 'ses_err_1',
      turnSync: { enabled: true, quietReply: true }
    });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({ id: 'ses_err_1', source: 'assistant-main' });
    for (const ev of [
      { id: 'e1', sessionId: 'ses_err_1', sequence: 1, type: 'text' as const, timestamp: '2026-12-01T00:00:00Z', data: { role: 'user', taskId: 'task_err_1', text: '排查线上问题' } },
      { id: 'e2', sessionId: 'ses_err_1', sequence: 2, type: 'text' as const, timestamp: '2026-12-01T00:00:01Z', data: { role: 'assistant', text: '我先查一下日志。' } },
      { id: 'e3', sessionId: 'ses_err_1', sequence: 3, type: 'tool_call' as const, timestamp: '2026-12-01T00:00:02Z', data: { id: 't1', name: 'Read', status: 'running' } },
      { id: 'e4', sessionId: 'ses_err_1', sequence: 4, type: 'tool_result' as const, timestamp: '2026-12-01T00:00:03Z', data: { id: 't1', name: 'Read', status: 'completed', output: 'ok' } },
      { id: 'e5', sessionId: 'ses_err_1', sequence: 5, type: 'status' as const, timestamp: '2026-12-01T00:00:04Z', data: { state: 'agent_stream_error', detail: 'Error: RetriableError: WritableIterable is closed' } },
      { id: 'e6', sessionId: 'ses_err_1', sequence: 6, type: 'error' as const, timestamp: '2026-12-01T00:00:05Z', data: { message: 'Agent 输出流异常中断：Error: RetriableError: WritableIterable is closed' } }
    ]) {
      runtime.pushSessionEvent('ses_err_1', ev);
    }
    runtime.addTask({
      id: 'task_err_1',
      sessionId: 'ses_err_1',
      prompt: '排查线上问题',
      finalText: '',
      status: 'failed',
      origin: 'user',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:05Z'
    });
    const cardService = fakeCardService();
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    cleanups.push(() => syncService.close());

    const res = await syncService.handleTurnEvent({
      id: 'tevt_err_1',
      kind: 'failed',
      sessionId: 'ses_err_1',
      taskId: 'task_err_1',
      agentId: 'cursor',
      summary: '',
      error: 'Agent 输出流异常中断：Error: RetriableError: WritableIterable is closed',
      timestamp: '2026-12-01T00:00:05Z'
    });
    expect(res).toMatchObject({ action: 'synced_text', chatId: 'oc_err_chat' });
    const sentText = String((cardService.sendText as any).mock.calls[0]?.[0]?.text ?? '');
    expect(sentText).toContain('WritableIterable is closed');
    expect(sentText).not.toContain('我先查一下日志。');
  });

  it('respects bot master turnSync.enabled=false even when chat project binding sets syncWebTurns=true', async () => {
    const repos = createTestRepos();
    await seedBot(repos, {
      appId: 'cli_web_sync_master',
      turnSync: { enabled: false, sources: { supervision: true, web: true, schedule: true, maintenance: true } }
    });
    await repos.channelMappings.save({
      id: 'lcp_master_off',
      channel: larkChatProjectChannel('cli_web_sync_master'),
      externalId: 'oc_master_off',
      sessionId: 'proj_1',
      extra: JSON.stringify({ cwd: '/tmp/proj-1', syncWebTurns: true }),
      createdAt: new Date().toISOString()
    });

    const runtime = new FakeSyncRuntime();
    runtime.addSession({
      id: 'ses_master_off',
      source: 'lark',
      sourceId: 'cli_web_sync_master:oc_master_off:group:chat',
      cwd: '/tmp/proj-1'
    });
    runtime.addTask({
      id: 'task_master_off',
      sessionId: 'ses_master_off',
      prompt: '从网页发的问题',
      finalText: '回答内容',
      status: 'completed',
      origin: 'user',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:05Z'
    });
    const cardService = fakeCardService();
    const syncService = new LarkTurnSyncService({
      runtime,
      configRepository: repos.config,
      cardMappings: repos.channelMappings,
      turnTracker: new LarkTurnTracker(),
      resolveService: async () => cardService,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    });
    cleanups.push(() => syncService.close());

    const resOff = await syncService.handleTurnEvent({
      id: 'tevt_master_off',
      kind: 'completed',
      sessionId: 'ses_master_off',
      taskId: 'task_master_off',
      agentId: 'codex',
      summary: '回答内容',
      timestamp: new Date().toISOString()
    });
    expect(resOff).toEqual({ action: 'skipped', reason: 'category_disabled:web' });
    expect(cardService.send).not.toHaveBeenCalled();

    // 当机器人总开关开启但群级 syncWebTurns=false 时，仍应拦截 web 来源轮次
    await seedBot(repos, {
      originalAppId: 'cli_web_sync_master',
      appId: 'cli_web_sync_master',
      turnSync: { enabled: true, sources: { supervision: true, web: true, schedule: true, maintenance: true } }
    });
    await repos.channelMappings.save({
      id: 'lcp_master_off',
      channel: larkChatProjectChannel('cli_web_sync_master'),
      externalId: 'oc_master_off',
      sessionId: 'proj_1',
      extra: JSON.stringify({ cwd: '/tmp/proj-1', syncWebTurns: false }),
      createdAt: new Date().toISOString()
    });
    const resSuppressed = await syncService.handleTurnEvent({
      id: 'tevt_web_off',
      kind: 'completed',
      sessionId: 'ses_master_off',
      taskId: 'task_master_off',
      agentId: 'codex',
      summary: '回答内容',
      timestamp: new Date().toISOString()
    });
    expect(resSuppressed).toEqual({ action: 'skipped', reason: 'category_disabled:web' });
    expect(cardService.send).not.toHaveBeenCalled();

    // 若读取或解析群绑定覆写失败，应按 fail-closed 跳过 Web 轮次同步并记录告警，绝不误发到已停发聊天的群
    await repos.channelMappings.save({
      id: 'lcp_master_off',
      channel: larkChatProjectChannel('cli_web_sync_master'),
      externalId: 'oc_master_off',
      sessionId: 'proj_1',
      extra: '{not-valid-json',
      createdAt: new Date().toISOString()
    });
    const resCorrupt = await syncService.handleTurnEvent({
      id: 'tevt_web_corrupt',
      kind: 'completed',
      sessionId: 'ses_master_off',
      taskId: 'task_master_off',
      agentId: 'codex',
      summary: '回答内容',
      timestamp: new Date().toISOString()
    });
    expect(resCorrupt).toEqual({ action: 'skipped', reason: 'category_disabled:web' });
    expect(cardService.send).not.toHaveBeenCalled();
  });
});
