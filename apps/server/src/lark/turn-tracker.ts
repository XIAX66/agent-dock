import { normalizeOutputPluginId, type ChannelReplyContext } from '@agent-dock/agent-dock-shared';

export const larkSyncCardChannel = (appId: string) => `lark-sync-card:${appId}`;

export interface LarkGroupSendRecord {
  sessionId: string;
  appId: string;
  chatId: string;
  messageId: string;
  timestamp: number;
  /**
   * 显式声明这条群发消息就是本轮最终回答。
   * 只有 final=true 的记录才会被当作「最终回答已送达」并跳过后续自动同步；
   * 进度/状态类消息必须省略该字段，避免吞掉真正的最终回答。
   */
  final?: boolean;
  replyTo?: string;
  inThread?: boolean;
  threadId?: string;
  rootId?: string;
}

export interface LarkTrackedBotMessage {
  messageId: string;
  appId: string;
  sessionId: string;
  chatId: string;
  chatType?: string;
  threadId?: string;
  rootId?: string;
  replyToMessageId?: string;
  replyInThread?: boolean;
  kind?: 'task_card' | 'sync_card' | 'quiet_reply' | 'group_send' | 'sync_text';
  /** 是否已完成并允许通过表情回应确认（运行中过程卡为 false）。 */
  confirmable?: boolean;
  recordedAt: number;
}

export interface LarkGroupSendScope {
  chatId: string;
  threadScoped?: boolean;
  threadId?: string;
  replyMessageId?: string;
}

/**
 * 判断一条经由群工具发出的消息是否真正落在了自动同步目标作用域内（#42）：
 * - 话题绑定目标（`thread:omt_*` / `regex-thread:om_*`）只与命中同一话题的投递匹配；
 *   发往同群主流或另一个话题的消息绝不能误触发原话题去重。
 * - 非话题绑定目标（群主流 / 托管群 / 私聊）只与群主流消息匹配，不把子话题内的回复算作已送达主流。
 */
export function matchesGroupSendScope(
  record: Pick<LarkGroupSendRecord, 'chatId' | 'replyTo' | 'inThread' | 'threadId' | 'rootId'>,
  scope: LarkGroupSendScope
): boolean {
  if (record.chatId !== scope.chatId) return false;
  const targetThreadId = scope.threadId?.trim();
  const targetReplyId = scope.replyMessageId?.trim();
  const isThreadTarget = Boolean(scope.threadScoped || targetThreadId || targetReplyId);

  const recordThreadId = record.threadId?.trim();
  const recordReplyTo = record.replyTo?.trim();
  const recordRootId = record.rootId?.trim();

  if (isThreadTarget) {
    if (targetThreadId) {
      if (recordThreadId) return recordThreadId === targetThreadId;
      if (targetReplyId && record.inThread) {
        return recordReplyTo === targetReplyId || recordRootId === targetReplyId;
      }
      return false;
    }
    if (targetReplyId) {
      return Boolean(record.inThread && (recordReplyTo === targetReplyId || recordRootId === targetReplyId));
    }
    return false;
  }

  return !record.inThread && !recordThreadId;
}

/**
 * 只有带显式 final=true 的群发消息才代表最终回答已送达（#42 用户拍板）。
 * 未标记的进度消息即使落在同一 chat/话题，也不能阻止最终回答的自动同步。
 */
export function isFinalGroupSend(record: Pick<LarkGroupSendRecord, 'final'>): boolean {
  return record.final === true;
}

export interface LarkOutputPluginCardDedupKey {
  sessionId: string;
  taskId?: string;
  pluginId: string;
  widgetId: string;
  chatId: string;
}

export interface LarkOutputPluginCardClaim {
  acquired: boolean;
  /** 飞书接口返回 messageId 后调用：将占坑提升为已发送状态，防止后续任意路径重复推送。 */
  markSent(): void;
  /** 飞书发卡前失败或中止时调用：释放占坑，允许后续真实重试。 */
  release(): void;
}

const MAX_OWNED_TASKS = 5_000;
const MAX_OUTBOUND_MESSAGES = 5_000;
const MAX_TRACKED_SESSIONS = 1_000;
const MAX_SENDS_PER_SESSION = 50;
const MAX_SENT_PLUGIN_CARDS = 10_000;

function outputPluginCardDedupKeys(input: LarkOutputPluginCardDedupKey): string[] {
  const sessionId = input.sessionId.trim();
  const pluginId = normalizeOutputPluginId(input.pluginId);
  const widgetId = input.widgetId.trim();
  const chatId = input.chatId.trim();
  const taskId = input.taskId?.trim() ?? '';
  if (!sessionId || !pluginId || !widgetId || !chatId) return [];
  const keys = [
    // 会话 + 插件 + 组件 + 目标群/私聊级去重键：即便不同路径 taskId 口径不一致，同一交互卡仍绝不双发
    `w:${sessionId}\u0000${pluginId}\u0000${widgetId}\u0000${chatId}`
  ];
  if (taskId) {
    // 精确五元组键：(sessionId, taskId, pluginId, widgetId, chatId)
    keys.push(`t:${sessionId}\u0000${taskId}\u0000${pluginId}\u0000${widgetId}\u0000${chatId}`);
  }
  return keys;
}

/**
 * 跨组件共享的飞书轮次归属与发送追踪器：
 * 1. 记录由飞书入站消息发起的 runtime task（`LarkMessageCoordinator` 拥有），防止同步管道重复转发；
 * 2. 提供 `beginLarkDispatch` / `waitForPendingLarkDispatch` 消除「dispatch 尚未返回 taskId、
 *    runtime 已抢先触发 onTurnStart」的竞态窗口；
 * 3. 记录本轮通过 `group send` 发往某绑定群的消息，供全轮次同步做同轮去重；
 * 4. 记录所有由同步管道或群工具主动发出的 `messageId`，防止飞书回声反向唤醒机器人形成自激循环；
 * 5. 提供跨 listener / turn-sync 共享的交互插件卡片同步占坑与已发幂等去重表，彻底消灭并发竞态双发。
 */
export class LarkTurnTracker {
  private readonly larkOwnedTasks = new Set<string>();
  private readonly pendingDispatches = new Map<string, Set<Promise<void>>>();
  private readonly activeLarkSendSessions = new Map<string, number>();
  private readonly outboundMessageIds = new Set<string>();
  private readonly botMessages = new Map<string, LarkTrackedBotMessage>();
  private readonly groupSendsBySession = new Map<string, LarkGroupSendRecord[]>();
  private readonly groupSendListeners = new Set<(record: LarkGroupSendRecord) => void>();
  private readonly inFlightPluginCards = new Set<string>();
  private readonly sentPluginCards = new Set<string>();
  private readonly sessionInitiators = new Map<string, string>();
  private readonly taskInitiators = new Map<string, string>();
  /** 当前正在执行的飞书入站轮次回复上下文（按 sessionId 索引），供 AssistantService 派活时持久化到任务。 */
  private readonly activeSessionReplyContexts = new Map<string, ChannelReplyContext>();
  /** 异步督办轮次与来源渠道回复上下文映射（按 runtimeTaskId 索引），供 LarkTurnSyncService 精准回推。 */
  private readonly turnReplyContexts = new Map<string, { replyContext: ChannelReplyContext; taskIds?: string[] }>();

  setActiveSessionReplyContext(sessionId: string | undefined, context: ChannelReplyContext): void {
    const sid = sessionId?.trim();
    if (!sid) return;
    if (this.activeSessionReplyContexts.has(sid)) {
      this.activeSessionReplyContexts.delete(sid);
    }
    this.activeSessionReplyContexts.set(sid, { ...context });
    if (this.activeSessionReplyContexts.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.activeSessionReplyContexts.keys().next().value;
      if (oldest) this.activeSessionReplyContexts.delete(oldest);
    }
  }

  clearActiveSessionReplyContext(sessionId: string | undefined, rootTurnTaskId?: string): void {
    const sid = sessionId?.trim();
    if (!sid) return;
    const current = this.activeSessionReplyContexts.get(sid);
    if (!current) return;
    if (rootTurnTaskId && current.rootTurnTaskId && current.rootTurnTaskId !== rootTurnTaskId) return;
    this.activeSessionReplyContexts.delete(sid);
  }

  getActiveSessionReplyContext(sessionId: string | undefined): ChannelReplyContext | undefined {
    const sid = sessionId?.trim();
    if (!sid) return undefined;
    const ctx = this.activeSessionReplyContexts.get(sid);
    return ctx ? { ...ctx } : undefined;
  }

  recordTurnReplyContext(runtimeTaskId: string | undefined, replyContext: ChannelReplyContext, taskIds?: string[]): void {
    const tid = runtimeTaskId?.trim();
    if (!tid) return;
    if (this.turnReplyContexts.has(tid)) {
      this.turnReplyContexts.delete(tid);
    }
    this.turnReplyContexts.set(tid, {
      replyContext: { ...replyContext },
      ...(taskIds?.length ? { taskIds: [...taskIds] } : {})
    });
    if (this.turnReplyContexts.size > MAX_OWNED_TASKS) {
      const oldest = this.turnReplyContexts.keys().next().value;
      if (oldest) this.turnReplyContexts.delete(oldest);
    }
  }

  getTurnReplyContext(runtimeTaskId: string | undefined): { replyContext: ChannelReplyContext; taskIds?: string[] } | undefined {
    const tid = runtimeTaskId?.trim();
    if (!tid) return undefined;
    const entry = this.turnReplyContexts.get(tid);
    if (!entry) return undefined;
    return {
      replyContext: { ...entry.replyContext },
      ...(entry.taskIds ? { taskIds: [...entry.taskIds] } : {})
    };
  }

  recordSessionInitiator(sessionId: string | undefined, openId: string | undefined): void {
    const sid = sessionId?.trim();
    const uid = openId?.trim();
    if (!sid || !uid || !uid.startsWith('ou_')) return;
    if (this.sessionInitiators.has(sid)) {
      this.sessionInitiators.delete(sid);
    }
    this.sessionInitiators.set(sid, uid);
    if (this.sessionInitiators.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.sessionInitiators.keys().next().value;
      if (oldest) this.sessionInitiators.delete(oldest);
    }
  }

  getSessionInitiator(sessionId: string | undefined): string | undefined {
    const sid = sessionId?.trim();
    return sid ? this.sessionInitiators.get(sid) : undefined;
  }

  recordTaskInitiator(taskId: string | undefined, openId: string | undefined): void {
    const tid = taskId?.trim();
    const uid = openId?.trim();
    if (!tid || !uid || !uid.startsWith('ou_')) return;
    if (this.taskInitiators.has(tid)) {
      this.taskInitiators.delete(tid);
    }
    this.taskInitiators.set(tid, uid);
    if (this.taskInitiators.size > MAX_OWNED_TASKS) {
      const oldest = this.taskInitiators.keys().next().value;
      if (oldest) this.taskInitiators.delete(oldest);
    }
  }

  getTaskInitiator(taskId: string | undefined): string | undefined {
    const tid = taskId?.trim();
    return tid ? this.taskInitiators.get(tid) : undefined;
  }

  beginLarkDispatch(sessionId: string): () => void {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    let set = this.pendingDispatches.get(sessionId);
    if (!set) {
      set = new Set();
      this.pendingDispatches.set(sessionId, set);
    }
    set.add(promise);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
      const current = this.pendingDispatches.get(sessionId);
      if (current) {
        current.delete(promise);
        if (current.size === 0) this.pendingDispatches.delete(sessionId);
      }
    };
  }

  async waitForPendingLarkDispatch(sessionId: string): Promise<void> {
    while (true) {
      const pending = this.pendingDispatches.get(sessionId);
      if (!pending || pending.size === 0) return;
      await Promise.all([...pending]);
    }
  }

  markLarkOwnedTask(taskId: string | undefined): void {
    const trimmed = taskId?.trim();
    if (!trimmed) return;
    this.larkOwnedTasks.add(trimmed);
    if (this.larkOwnedTasks.size > MAX_OWNED_TASKS) {
      const oldest = this.larkOwnedTasks.values().next().value;
      if (oldest) this.larkOwnedTasks.delete(oldest);
    }
  }

  isLarkOwnedTask(taskId: string | undefined): boolean {
    const trimmed = taskId?.trim();
    return Boolean(trimmed && this.larkOwnedTasks.has(trimmed));
  }

  beginLarkSend(sessionId: string): () => void {
    this.activeLarkSendSessions.set(sessionId, (this.activeLarkSendSessions.get(sessionId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.activeLarkSendSessions.get(sessionId) ?? 1) - 1;
      if (next <= 0) this.activeLarkSendSessions.delete(sessionId);
      else this.activeLarkSendSessions.set(sessionId, next);
    };
  }

  isLarkSendActive(sessionId: string): boolean {
    return (this.activeLarkSendSessions.get(sessionId) ?? 0) > 0;
  }

  markOutboundMessage(messageId: string | undefined): void {
    const trimmed = messageId?.trim();
    if (!trimmed) return;
    this.outboundMessageIds.add(trimmed);
    if (this.outboundMessageIds.size > MAX_OUTBOUND_MESSAGES) {
      const oldest = this.outboundMessageIds.values().next().value;
      if (oldest) this.outboundMessageIds.delete(oldest);
    }
  }

  isOutboundMessage(messageId: string | undefined): boolean {
    const trimmed = messageId?.trim();
    return Boolean(trimmed && this.outboundMessageIds.has(trimmed));
  }

  trackBotMessage(input: Omit<LarkTrackedBotMessage, 'recordedAt'> & { recordedAt?: number }): void {
    const messageId = input.messageId?.trim();
    const appId = input.appId?.trim();
    const sessionId = input.sessionId?.trim();
    const chatId = input.chatId?.trim();
    if (!messageId || !appId || !sessionId || !chatId) return;
    this.markOutboundMessage(messageId);
    if (this.botMessages.has(messageId)) {
      this.botMessages.delete(messageId);
    }
    this.botMessages.set(messageId, {
      ...input,
      messageId,
      appId,
      sessionId,
      chatId,
      recordedAt: input.recordedAt ?? Date.now()
    });
    if (this.botMessages.size > MAX_OUTBOUND_MESSAGES) {
      const oldest = this.botMessages.keys().next().value;
      if (oldest) this.botMessages.delete(oldest);
    }
  }

  getBotMessage(messageId: string | undefined): LarkTrackedBotMessage | undefined {
    const trimmed = messageId?.trim();
    return trimmed ? this.botMessages.get(trimmed) : undefined;
  }

  recordGroupSend(record: LarkGroupSendRecord): void {
    this.markOutboundMessage(record.messageId);
    this.trackBotMessage({
      messageId: record.messageId,
      appId: record.appId,
      sessionId: record.sessionId,
      chatId: record.chatId,
      ...(record.threadId ? { threadId: record.threadId } : {}),
      ...(record.rootId ? { rootId: record.rootId } : {}),
      ...(record.replyTo ? { replyToMessageId: record.replyTo } : {}),
      ...(record.inThread ? { replyInThread: true } : {}),
      kind: 'group_send',
      confirmable: true,
      recordedAt: record.timestamp
    });
    let list = this.groupSendsBySession.get(record.sessionId);
    if (!list) {
      list = [];
      this.groupSendsBySession.set(record.sessionId, list);
      if (this.groupSendsBySession.size > MAX_TRACKED_SESSIONS) {
        const oldest = this.groupSendsBySession.keys().next().value;
        if (oldest) this.groupSendsBySession.delete(oldest);
      }
    }
    list.push(record);
    if (list.length > MAX_SENDS_PER_SESSION) {
      list.splice(0, list.length - MAX_SENDS_PER_SESSION);
    }
    for (const listener of this.groupSendListeners) {
      try { listener(record); } catch { /* 监听方异常不影响 group send 主路径 */ }
    }
  }

  onGroupSend(listener: (record: LarkGroupSendRecord) => void): () => void {
    this.groupSendListeners.add(listener);
    return () => this.groupSendListeners.delete(listener);
  }

  hasGroupSendSince(
    sessionId: string,
    chatId: string,
    sinceMs: number,
    scope?: Omit<LarkGroupSendScope, 'chatId'>,
    options?: { finalOnly?: boolean }
  ): boolean {
    const list = this.groupSendsBySession.get(sessionId);
    if (!list?.length) return false;
    const resolvedScope: LarkGroupSendScope = { chatId, ...scope };
    const finalOnly = options?.finalOnly !== false;
    return list.some(item => item.timestamp >= sinceMs
      && matchesGroupSendScope(item, resolvedScope)
      && (!finalOnly || isFinalGroupSend(item)));
  }

  /**
   * 轮次结束消费该轮的 group send 记录：同一会话紧接着开始下一轮时，
   * 上一轮已触发去重的 group send 绝不会误伤下一轮的同步。
   * 这里同时清理同作用域的进度消息；是否去重由 `hasGroupSendSince` 的 final 过滤决定。
   */
  consumeGroupSends(
    sessionId: string,
    chatId: string,
    upToMs: number,
    scope?: Omit<LarkGroupSendScope, 'chatId'>
  ): void {
    const list = this.groupSendsBySession.get(sessionId);
    if (!list?.length) return;
    const resolvedScope: LarkGroupSendScope = { chatId, ...scope };
    const remaining = list.filter(item => !(item.timestamp <= upToMs && matchesGroupSendScope(item, resolvedScope)));
    if (remaining.length === 0) this.groupSendsBySession.delete(sessionId);
    else this.groupSendsBySession.set(sessionId, remaining);
  }

  /**
   * 同步占坑飞书输出插件卡片派发权（必须在任何 await / 网络发卡前调用）：
   * 同一 `(sessionId, taskId, pluginId, widgetId, chatId)` 或 `(sessionId, pluginId, widgetId, chatId)`
   * 只要已有进行中或已完成的发送，后续并发或重复路径立即返回 `acquired: false`。
   */
  tryClaimOutputPluginCard(input: LarkOutputPluginCardDedupKey): LarkOutputPluginCardClaim {
    const keys = outputPluginCardDedupKeys(input);
    if (keys.length === 0) {
      return { acquired: false, markSent() {}, release() {} };
    }
    for (const key of keys) {
      if (this.inFlightPluginCards.has(key) || this.sentPluginCards.has(key)) {
        return { acquired: false, markSent() {}, release() {} };
      }
    }
    for (const key of keys) {
      this.inFlightPluginCards.add(key);
    }
    let settled = false;
    return {
      acquired: true,
      markSent: () => {
        if (settled) return;
        settled = true;
        for (const key of keys) {
          this.inFlightPluginCards.delete(key);
          this.addSentPluginCardKey(key);
        }
      },
      release: () => {
        if (settled) return;
        settled = true;
        for (const key of keys) {
          this.inFlightPluginCards.delete(key);
        }
      }
    };
  }

  markOutputPluginCardSent(input: LarkOutputPluginCardDedupKey): void {
    const keys = outputPluginCardDedupKeys(input);
    for (const key of keys) {
      this.inFlightPluginCards.delete(key);
      this.addSentPluginCardKey(key);
    }
  }

  hasOutputPluginCard(input: LarkOutputPluginCardDedupKey): boolean {
    const keys = outputPluginCardDedupKeys(input);
    return keys.some(key => this.inFlightPluginCards.has(key) || this.sentPluginCards.has(key));
  }

  private addSentPluginCardKey(key: string): void {
    this.sentPluginCards.add(key);
    if (this.sentPluginCards.size > MAX_SENT_PLUGIN_CARDS) {
      const oldest = this.sentPluginCards.values().next().value;
      if (oldest) this.sentPluginCards.delete(oldest);
    }
  }

  /** 返回飞书侧正在派发、进行中回复轮次、活跃发送与发卡占坑计数，供自动更新空闲门禁复用。 */
  getActivitySnapshot(): {
    pendingDispatches: number;
    activeLarkSends: number;
    inFlightPluginCards: number;
    activeReplyTurns: number;
  } {
    let pendingDispatches = 0;
    for (const pending of this.pendingDispatches.values()) pendingDispatches += pending.size;
    let activeLarkSends = 0;
    for (const count of this.activeLarkSendSessions.values()) activeLarkSends += count;
    let inFlightPluginCards = 0;
    for (const key of this.inFlightPluginCards) {
      if (key.startsWith('w:')) inFlightPluginCards += 1;
    }
    return {
      pendingDispatches,
      activeLarkSends,
      inFlightPluginCards,
      activeReplyTurns: this.activeSessionReplyContexts.size
    };
  }

  clear(): void {
    this.larkOwnedTasks.clear();
    this.pendingDispatches.clear();
    this.activeLarkSendSessions.clear();
    this.outboundMessageIds.clear();
    this.botMessages.clear();
    this.groupSendsBySession.clear();
    this.groupSendListeners.clear();
    this.inFlightPluginCards.clear();
    this.sentPluginCards.clear();
    this.sessionInitiators.clear();
    this.taskInitiators.clear();
    this.activeSessionReplyContexts.clear();
    this.turnReplyContexts.clear();
  }
}
