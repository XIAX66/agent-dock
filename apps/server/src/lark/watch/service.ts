import { randomUUID } from 'node:crypto';
import type { ConfigRepository } from '@agent-dock/agent-dock-shared';
import type { LlmEndpointService } from '../../llm/service.js';
import { parseLarkMessageContent } from '../message-content.js';
import { LarkServiceError, type LarkCardService, type LarkChatMessage } from '../service.js';
import { WatchLlmJudge, type WatchLlmVerdict } from './judge.js';
import {
  buildContextBody,
  evaluateCheapCondition,
  extractCardFields,
  parseLarkCreateTimeMs,
  renderWatchPrompt,
  selectWatchContextWindow,
  specUsesLlm,
  splitLlm,
  validateRuleSpec,
  type WatchContextCandidateMessage,
  type WatchContextWindowStats,
  type WatchEvaluationMessage,
  type WatchRuleRecord,
  type WatchRuleSpec,
  type WatchRuleWithStats
} from './rules.js';

export const larkWatchRulesConfigKey = 'lark.watch.rules';
export const larkWatchHitsConfigKey = 'lark.watch.hits';
export const LARK_WATCH_MAX_HITS_LEDGER = 2_000;
export const LARK_WATCH_HIGH_HIT_RATE_THRESHOLD = 0.3;

export interface WatchRuleHit {
  id: string;
  ruleId: string;
  ruleName: string;
  botId: string;
  chatId: string;
  messageId: string;
  sessionId?: string;
  cardMessageId?: string;
  senderId?: string;
  senderName?: string;
  messagePreview: string;
  matchedSummary: string;
  llmReason?: string;
  llmConfidence?: number;
  injectedContextCount: number;
  ambientContextCount: number;
  oldestInjectedAgeSeconds: number | null;
  quotedParentExempt: boolean;
  replyPolicy: WatchRuleSpec['reply'];
  status: 'triggered' | 'recorded_only' | 'suppressed' | 'failed';
  suppressReason?: string;
  error?: string;
  triggeredAt: string;
}

export interface WatchTestInputMessage {
  messageId: string;
  chatId?: string;
  senderId?: string;
  senderName?: string;
  senderType?: string;
  msgType?: string;
  text: string;
  rawContent?: string;
  createTime?: string | number;
  createdAt?: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  deleted?: boolean;
}

export interface WatchRuleTestRequest {
  ruleId?: string;
  spec?: WatchRuleSpec;
  limit?: number;
  withLlm?: boolean;
  /** 可选：直接传入历史消息样本（离线/沙箱/自定义样例试跑）；缺省时按 botId + chatId 拉取真实群历史。 */
  messages?: WatchTestInputMessage[];
}

export interface WatchRuleTestItem {
  messageId: string;
  chatId: string;
  senderId?: string;
  senderName: string;
  senderType: string;
  msgType: string;
  text: string;
  createTime: string;
  createdAt: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  deleted?: boolean;
  skippedReason?: 'bot_ignored' | 'sender_ignored' | 'deleted';
  cheapMatched: boolean;
  cheapReasons: string[];
  llmVerdict?: WatchLlmVerdict;
  matched: boolean;
  /** 仅当 matched === true 时计算：该条消息命中后实际会注入 Agent 的上下文窗口详情。 */
  contextWindow?: WatchContextWindowStats;
}

export interface WatchRuleTestResult {
  ruleId?: string;
  ruleName: string;
  botId: string;
  chatId: string;
  /** 评估样本（dry-run 扫描范围）统计，独立于单条命中注入上下文窗口。 */
  evaluation: {
    sampleLimit: number;
    scannedCount: number;
    matchedCount: number;
    cheapMatchedCount: number;
    llmEvaluatedCount: number;
    hitRate: number;
    highHitRateWarning: boolean;
    llmUsed: boolean;
    llmConfigured: boolean;
    source: 'live_chat' | 'provided_messages';
  };
  /** 规则配置的上下文注入双上限策略。 */
  contextWindowPolicy: {
    contextMessages: number;
    contextMaxAgeMinutes: number | null;
    quietGroupNoFallback: true;
    quotedParentExempt: true;
  };
  /** 所有命中消息的实际注入上下文窗口汇总统计。 */
  injectedWindowSummary: {
    matchedWithContextCount: number;
    zeroContextMatchedCount: number;
    avgInjectedCount: number;
    maxInjectedCount: number;
    maxOldestAgeSeconds: number | null;
    quotedParentExemptCount: number;
  };
  items: WatchRuleTestItem[];
}

export interface WatchIncomingDispatchPlan {
  rule: WatchRuleRecord;
  correlationKey: string;
  prompt: string;
  contextBody: string;
  contextWindow: WatchContextWindowStats;
  matchedSummary: string;
  llmVerdict?: WatchLlmVerdict;
  releaseSlot: () => void;
}

export interface LarkWatchServiceOptions {
  config?: ConfigRepository;
  llmService?: Pick<LlmEndpointService, 'endpoint' | 'run'>;
  judge?: WatchLlmJudge;
  resolveLarkService?: (appId: string) => Promise<Pick<LarkCardService, 'listChatMessages' | 'getMessage' | 'getUserName' | 'addReaction'>>;
  now?: () => number;
}

function renderMentionsInText(
  text: string,
  mentions?: Array<{ key?: string; name?: string }>
): string {
  if (!mentions?.length) return text;
  let rendered = text;
  for (const mention of mentions) {
    if (mention.key && mention.name) {
      rendered = rendered.split(mention.key).join(`@${mention.name}`);
    }
  }
  return rendered;
}

function toIsoString(ms: number): string {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : new Date().toISOString();
}

export class LarkWatchService {
  private readonly judge: WatchLlmJudge;
  private readonly now: () => number;
  private readonly lastTriggerByRuleChat = new Map<string, number>();
  private readonly hourlyCasesByRule = new Map<string, number[]>();
  private readonly turnsByRuleCase = new Map<string, number>();
  private activeSessions = 0;

  constructor(private readonly options: LarkWatchServiceOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.judge = options.judge ?? new WatchLlmJudge({
      llmService: options.llmService,
      now: this.now
    });
  }

  async isLlmConfigured(): Promise<boolean> {
    return this.judge.isConfigured();
  }

  private async readStoredRules(): Promise<WatchRuleRecord[]> {
    const raw = await this.options.config?.get(larkWatchRulesConfigKey);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const rules: WatchRuleRecord[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const checked = validateRuleSpec(rec);
        if (!checked.valid) continue;
        // 保留旧规则原样：若旧规则没有 contextMaxAgeMinutes，checked.spec.contextMaxAgeMinutes 为 undefined（不限时间）
        rules.push({
          ...checked.spec,
          id: typeof rec.id === 'string' && rec.id.trim() ? rec.id : randomUUID(),
          createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date(this.now()).toISOString(),
          updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date(this.now()).toISOString()
        });
      }
      return rules;
    } catch {
      return [];
    }
  }

  private async writeStoredRules(rules: WatchRuleRecord[]): Promise<void> {
    if (!this.options.config) {
      throw new LarkServiceError('WATCH_STORAGE_UNAVAILABLE', '配置存储不可用，无法保存监听规则', 503);
    }
    await this.options.config.set(larkWatchRulesConfigKey, JSON.stringify(rules));
  }

  async readHits(filter?: { ruleId?: string; botId?: string; chatId?: string; limit?: number }): Promise<WatchRuleHit[]> {
    const raw = await this.options.config?.get(larkWatchHitsConfigKey);
    let hits: WatchRuleHit[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) hits = parsed as WatchRuleHit[];
      } catch {
        hits = [];
      }
    }
    const filtered = hits.filter(item =>
      (!filter?.ruleId || item.ruleId === filter.ruleId)
      && (!filter?.botId || item.botId === filter.botId)
      && (!filter?.chatId || item.chatId === filter.chatId)
    );
    const limit = Math.min(200, Math.max(1, filter?.limit ?? 100));
    return filtered.slice(-limit).reverse();
  }

  async recordHit(hit: Omit<WatchRuleHit, 'id' | 'triggeredAt'> & { triggeredAt?: string }): Promise<WatchRuleHit> {
    const entry: WatchRuleHit = {
      ...hit,
      id: `${hit.ruleId}:${hit.messageId}:${randomUUID().slice(0, 8)}`,
      triggeredAt: hit.triggeredAt ?? new Date(this.now()).toISOString()
    };
    if (!this.options.config) return entry;
    const raw = await this.options.config.get(larkWatchHitsConfigKey);
    let hits: WatchRuleHit[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) hits = parsed as WatchRuleHit[];
      } catch {
        hits = [];
      }
    }
    hits.push(entry);
    if (hits.length > LARK_WATCH_MAX_HITS_LEDGER) {
      hits = hits.slice(hits.length - LARK_WATCH_MAX_HITS_LEDGER);
    }
    await this.options.config.set(larkWatchHitsConfigKey, JSON.stringify(hits));
    return entry;
  }

  async listRules(): Promise<WatchRuleWithStats[]> {
    const [rules, rawHits] = await Promise.all([
      this.readStoredRules(),
      this.options.config?.get(larkWatchHitsConfigKey)
    ]);
    let hits: WatchRuleHit[] = [];
    if (rawHits) {
      try {
        const parsed = JSON.parse(rawHits);
        if (Array.isArray(parsed)) hits = parsed as WatchRuleHit[];
      } catch {
        hits = [];
      }
    }
    const statsByRule = new Map<string, { count: number; last?: string }>();
    for (const hit of hits) {
      if (hit.status !== 'triggered' && hit.status !== 'recorded_only') continue;
      const prev = statsByRule.get(hit.ruleId) ?? { count: 0 };
      prev.count += 1;
      if (!prev.last || hit.triggeredAt > prev.last) prev.last = hit.triggeredAt;
      statsByRule.set(hit.ruleId, prev);
    }
    return rules.map(rule => {
      const stat = statsByRule.get(rule.id);
      return {
        ...rule,
        hitCount: stat?.count ?? 0,
        ...(stat?.last ? { lastTriggeredAt: stat.last } : {})
      };
    });
  }

  async getRule(id: string): Promise<WatchRuleRecord | undefined> {
    const rules = await this.readStoredRules();
    return rules.find(rule => rule.id === id);
  }

  async createRule(input: unknown): Promise<WatchRuleWithStats> {
    const checked = validateRuleSpec(input);
    if (!checked.valid) {
      throw new LarkServiceError('INVALID_WATCH_RULE', checked.error, 400);
    }
    const nowIso = new Date(this.now()).toISOString();
    const record: WatchRuleRecord = {
      ...checked.spec,
      id: `watch_${randomUUID().slice(0, 12)}`,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const existing = await this.readStoredRules();
    existing.push(record);
    await this.writeStoredRules(existing);
    return { ...record, hitCount: 0 };
  }

  async updateRule(id: string, patch: Record<string, unknown>): Promise<WatchRuleWithStats> {
    const existing = await this.readStoredRules();
    const index = existing.findIndex(item => item.id === id);
    if (index < 0) {
      throw new LarkServiceError('WATCH_RULE_NOT_FOUND', `未找到监听规则：${id}`, 404);
    }
    const current = existing[index]!;
    const merged: Record<string, unknown> = { ...current, ...patch };
    // 允许前端显式传 null 清除 contextMaxAgeMinutes（切回「不限时间」）
    if (patch.contextMaxAgeMinutes === null || patch.contextMaxAgeMinutes === '') {
      delete merged.contextMaxAgeMinutes;
    }
    const checked = validateRuleSpec(merged);
    if (!checked.valid) {
      throw new LarkServiceError('INVALID_WATCH_RULE', checked.error, 400);
    }
    const updated: WatchRuleRecord = {
      ...checked.spec,
      id: current.id,
      createdAt: current.createdAt,
      updatedAt: new Date(this.now()).toISOString()
    };
    existing[index] = updated;
    await this.writeStoredRules(existing);
    const allWithStats = await this.listRules();
    return allWithStats.find(item => item.id === id) ?? { ...updated, hitCount: 0 };
  }

  async setRuleEnabled(id: string, enabled: boolean): Promise<WatchRuleWithStats> {
    return this.updateRule(id, { enabled });
  }

  async deleteRule(id: string): Promise<{ deleted: boolean; id: string }> {
    const existing = await this.readStoredRules();
    const next = existing.filter(item => item.id !== id);
    if (next.length === existing.length) {
      throw new LarkServiceError('WATCH_RULE_NOT_FOUND', `未找到监听规则：${id}`, 404);
    }
    await this.writeStoredRules(next);
    return { deleted: true, id };
  }

  private async toContextCandidate(
    item: LarkChatMessage,
    larkService?: Pick<LarkCardService, 'getUserName'>,
    nameCache?: Map<string, string>
  ): Promise<WatchContextCandidateMessage> {
    const parsed = await parseLarkMessageContent(item.messageType, item.rawContent, {
      messageId: item.messageId
    }).catch(() => ({ text: item.rawContent || '', resources: [] }));
    const text = renderMentionsInText(parsed.text, item.mentions).trim();
    let senderName = item.sender.name?.trim();
    if (!senderName && item.sender.id) {
      const cached = nameCache?.get(item.sender.id);
      if (cached) {
        senderName = cached;
      } else if (
        item.sender.id.startsWith('ou_')
        && item.sender.type !== 'app'
        && item.sender.type !== 'bot'
        && larkService?.getUserName
      ) {
        const fetched = await larkService.getUserName(item.sender.id).catch(() => undefined);
        if (fetched) {
          senderName = fetched;
          nameCache?.set(item.sender.id, fetched);
        }
      }
    }
    return {
      messageId: item.messageId,
      senderName: senderName || item.sender.id || (item.sender.type === 'app' || item.sender.type === 'bot' ? '飞书机器人' : '群成员'),
      ...(item.sender.id ? { senderId: item.sender.id } : {}),
      ...(item.sender.type ? { senderType: item.sender.type } : {}),
      text: item.deleted ? '（该消息已撤回）' : text,
      msgType: item.messageType,
      createTimeMs: parseLarkCreateTimeMs(item.createTime),
      ...(item.deleted ? { deleted: true } : {})
    };
  }

  /**
   * 拼装单次触发的上下文窗口：
   * - 遵守条数（contextMessages）+ 时间窗（contextMaxAgeMinutes）双上限；
   * - 安静群窗口内不足或为 0 条时绝不回退捞更老消息；
   * - 若触发消息显式引用了原消息（parentId），该被引用原消息豁免时间窗裁切（必要时通过 getMessage 拉取）。
   */
  async assembleContext(input: {
    rule: Pick<WatchRuleSpec, 'chatId' | 'contextMessages' | 'contextMaxAgeMinutes'>;
    triggerMessage: {
      messageId: string;
      createTimeMs: number;
      parentId?: string;
      threadId?: string;
    };
    larkService?: Pick<LarkCardService, 'listChatMessages' | 'getMessage' | 'getUserName'>;
    preloadedHistory?: readonly WatchContextCandidateMessage[];
    preloadedQuotedParent?: WatchContextCandidateMessage;
  }): Promise<{ window: WatchContextWindowStats; contextBody: string }> {
    const { rule, triggerMessage, larkService } = input;
    const parentId = triggerMessage.parentId?.trim() || undefined;
    const nameCache = new Map<string, string>();
    let historyMessages: WatchContextCandidateMessage[] = [];
    let quotedParentMessage = input.preloadedQuotedParent;

    if (input.preloadedHistory) {
      historyMessages = [...input.preloadedHistory];
    } else if (larkService && (rule.contextMessages > 0 || Boolean(parentId))) {
      if (rule.contextMessages > 0) {
        const fetchSize = Math.min(50, Math.max(rule.contextMessages + 5, 20));
        const threadId = triggerMessage.threadId?.trim();
        const batch = await larkService.listChatMessages({
          ...(threadId && threadId.startsWith('omt_') ? { threadId } : { chatId: rule.chatId }),
          order: 'desc',
          pageSize: fetchSize
        }).catch(() => ({ items: [] as LarkChatMessage[], hasMore: false }));
        historyMessages = await Promise.all(
          batch.items.map(item => this.toContextCandidate(item, larkService, nameCache))
        );
      }
      // 若触发消息引用了原消息且原消息不在本次拉取窗口中，单独回拉该原消息（豁免时间窗裁切）
      if (parentId && !quotedParentMessage && !historyMessages.some(m => m.messageId === parentId) && larkService.getMessage) {
        const parentRaw = await larkService.getMessage(parentId).catch(() => undefined);
        if (parentRaw && !parentRaw.deleted) {
          quotedParentMessage = await this.toContextCandidate(parentRaw, larkService, nameCache);
        }
      }
    }

    const window = selectWatchContextWindow({
      triggerMessage: {
        messageId: triggerMessage.messageId,
        createTimeMs: triggerMessage.createTimeMs,
        ...(parentId ? { parentId } : {})
      },
      historyMessages,
      contextMessages: rule.contextMessages,
      ...(rule.contextMaxAgeMinutes !== undefined ? { contextMaxAgeMinutes: rule.contextMaxAgeMinutes } : {}),
      ...(quotedParentMessage ? { quotedParentMessage } : {})
    });

    return {
      window,
      contextBody: buildContextBody(window)
    };
  }

  private async fetchMessagesForDryRun(
    botId: string,
    chatId: string,
    limit: number
  ): Promise<WatchEvaluationMessage[]> {
    if (!this.options.resolveLarkService) {
      throw new LarkServiceError('LARK_SERVICE_UNAVAILABLE', '当前无法连接飞书服务拉取群消息历史', 503);
    }
    const larkService = await this.options.resolveLarkService(botId);
    const rawMessages: LarkChatMessage[] = [];
    let pageToken: string | undefined;
    const maxPages = Math.ceil(limit / 50);
    for (let page = 0; page < maxPages && rawMessages.length < limit; page++) {
      const remaining = limit - rawMessages.length;
      const batch = await larkService.listChatMessages({
        chatId,
        order: 'desc',
        pageSize: Math.min(50, remaining),
        ...(pageToken ? { pageToken } : {})
      });
      rawMessages.push(...batch.items);
      pageToken = batch.hasMore ? batch.pageToken : undefined;
      if (!pageToken) break;
    }

    const nameCache = new Map<string, string>();
    const unresolvedOpenIds = [...new Set(
      rawMessages
        .filter(item => !item.sender.name && item.sender.id?.startsWith('ou_') && item.sender.type !== 'app' && item.sender.type !== 'bot')
        .map(item => item.sender.id!)
    )].slice(0, 25);

    if (unresolvedOpenIds.length && typeof larkService.getUserName === 'function') {
      await Promise.all(unresolvedOpenIds.map(async openId => {
        const name = await larkService.getUserName(openId).catch(() => undefined);
        if (name) nameCache.set(openId, name);
      }));
    }

    const evalMessages = await Promise.all(rawMessages.map(async (item): Promise<WatchEvaluationMessage> => {
      const parsed = await parseLarkMessageContent(item.messageType, item.rawContent, {
        messageId: item.messageId,
        omitDowngradedCardHint: true
      }).catch(() => ({ text: item.rawContent || '', resources: [] }));
      const text = renderMentionsInText(parsed.text, item.mentions).trim();
      const cardFields = item.messageType === 'interactive'
        ? await extractCardFields(item.rawContent, item.messageType, text)
        : undefined;
      const senderType = item.sender.type || 'unknown';
      const senderName = item.sender.name?.trim()
        || (item.sender.id ? nameCache.get(item.sender.id) : undefined)
        || item.sender.id
        || (senderType === 'app' || senderType === 'bot' ? '飞书机器人' : '群成员');
      const createTimeMs = parseLarkCreateTimeMs(item.createTime) ?? this.now();
      return {
        messageId: item.messageId,
        chatId: item.chatId || chatId,
        msgType: item.messageType,
        text: item.deleted ? '（该消息已撤回）' : text,
        rawContent: item.rawContent,
        ...(item.sender.id ? { senderId: item.sender.id } : {}),
        senderName,
        senderType,
        createTimeMs,
        createTimeRaw: item.createTime,
        ...(item.threadId ? { threadId: item.threadId } : {}),
        ...(item.rootId ? { rootId: item.rootId } : {}),
        ...(item.parentId ? { parentId: item.parentId } : {}),
        ...(item.deleted ? { deleted: true } : {}),
        ...(cardFields ? { cardFields } : {})
      };
    }));

    evalMessages.sort((a, b) => a.createTimeMs - b.createTimeMs || a.messageId.localeCompare(b.messageId));
    return evalMessages;
  }

  private async normalizeProvidedMessages(
    messages: readonly WatchTestInputMessage[],
    chatId: string
  ): Promise<WatchEvaluationMessage[]> {
    const out = await Promise.all(messages.map(async (item, index): Promise<WatchEvaluationMessage> => {
      const msgType = item.msgType || 'text';
      const cardFields = msgType === 'interactive'
        ? await extractCardFields(item.rawContent, msgType, item.text)
        : undefined;
      const createTimeMs =
        parseLarkCreateTimeMs(item.createTime)
        ?? parseLarkCreateTimeMs(item.createdAt)
        ?? (this.now() - (messages.length - index) * 60_000);
      return {
        messageId: item.messageId || `sample_${index + 1}`,
        chatId: item.chatId || chatId,
        msgType,
        text: item.deleted ? '（该消息已撤回）' : (item.text ?? ''),
        ...(item.rawContent ? { rawContent: item.rawContent } : {}),
        ...(item.senderId ? { senderId: item.senderId } : {}),
        senderName: item.senderName?.trim() || item.senderId || '群成员',
        senderType: item.senderType || 'user',
        createTimeMs,
        createTimeRaw: String(createTimeMs),
        ...(item.threadId ? { threadId: item.threadId } : {}),
        ...(item.rootId ? { rootId: item.rootId } : {}),
        ...(item.parentId ? { parentId: item.parentId } : {}),
        ...(item.deleted ? { deleted: true } : {}),
        ...(cardFields ? { cardFields } : {})
      };
    }));
    out.sort((a, b) => a.createTimeMs - b.createTimeMs || a.messageId.localeCompare(b.messageId));
    return out;
  }

  /**
   * 历史消息试跑（dry-run）：
   * 严格区分「评估样本（扫描范围）」与「命中后实际注入上下文窗口（实际带入条数、最早距触发时长、引用豁免）」。
   */
  async testRule(request: WatchRuleTestRequest): Promise<WatchRuleTestResult> {
    let spec: WatchRuleSpec;
    let resolvedRuleId: string | undefined;
    if (request.spec) {
      const checked = validateRuleSpec(request.spec);
      if (!checked.valid) {
        throw new LarkServiceError('INVALID_WATCH_RULE', checked.error, 400);
      }
      spec = checked.spec;
      resolvedRuleId = request.ruleId;
    } else if (request.ruleId) {
      const stored = await this.getRule(request.ruleId);
      if (!stored) {
        throw new LarkServiceError('WATCH_RULE_NOT_FOUND', `未找到监听规则：${request.ruleId}`, 404);
      }
      spec = stored;
      resolvedRuleId = stored.id;
    } else {
      throw new LarkServiceError('INVALID_WATCH_TEST_REQUEST', '必须提供 ruleId 或待试跑的 spec 草稿', 400);
    }

    const sampleLimit = Math.min(200, Math.max(1, Math.floor(request.limit ?? 50)));
    const llmConfigured = await this.isLlmConfigured();
    const ruleHasLlm = specUsesLlm(spec);
    const shouldRunLlm = ruleHasLlm && (request.withLlm ?? llmConfigured);

    const source: 'live_chat' | 'provided_messages' = request.messages ? 'provided_messages' : 'live_chat';
    const evalMessages = request.messages
      ? (await this.normalizeProvidedMessages(request.messages, spec.chatId)).slice(-sampleLimit)
      : await this.fetchMessagesForDryRun(spec.botId, spec.chatId, sampleLimit);

    const contextPool: WatchContextCandidateMessage[] = evalMessages.map(msg => ({
      messageId: msg.messageId,
      senderName: msg.senderName || msg.senderId || '群成员',
      ...(msg.senderId ? { senderId: msg.senderId } : {}),
      ...(msg.senderType ? { senderType: msg.senderType } : {}),
      text: msg.text,
      msgType: msg.msgType,
      createTimeMs: msg.createTimeMs,
      ...(msg.deleted ? { deleted: true } : {})
    }));

    const { cheapConditions, llmConditions } = splitLlm(spec.match);
    const ignoredSet = new Set(spec.ignoredSenderIds ?? []);

    let cheapMatchedCount = 0;
    let llmEvaluatedCount = 0;
    let matchedCount = 0;
    const items: WatchRuleTestItem[] = [];

    for (const msg of evalMessages) {
      const baseItem: Omit<WatchRuleTestItem, 'cheapMatched' | 'cheapReasons' | 'matched'> = {
        messageId: msg.messageId,
        chatId: msg.chatId,
        ...(msg.senderId ? { senderId: msg.senderId } : {}),
        senderName: msg.senderName || msg.senderId || '群成员',
        senderType: msg.senderType || 'user',
        msgType: msg.msgType,
        text: msg.text,
        createTime: msg.createTimeRaw ?? String(msg.createTimeMs),
        createdAt: toIsoString(msg.createTimeMs),
        ...(msg.threadId ? { threadId: msg.threadId } : {}),
        ...(msg.rootId ? { rootId: msg.rootId } : {}),
        ...(msg.parentId ? { parentId: msg.parentId } : {}),
        ...(msg.deleted ? { deleted: true } : {})
      };

      if (msg.deleted) {
        items.push({ ...baseItem, skippedReason: 'deleted', cheapMatched: false, cheapReasons: [], matched: false });
        continue;
      }
      const isBot = msg.senderType === 'app' || msg.senderType === 'bot';
      if (isBot && !spec.allowBots) {
        items.push({ ...baseItem, skippedReason: 'bot_ignored', cheapMatched: false, cheapReasons: [], matched: false });
        continue;
      }
      if (msg.senderId && ignoredSet.has(msg.senderId)) {
        items.push({ ...baseItem, skippedReason: 'sender_ignored', cheapMatched: false, cheapReasons: [], matched: false });
        continue;
      }

      // 第一道：廉价条件过滤
      let cheapMatched = true;
      const cheapReasons: string[] = [];
      for (const cheap of cheapConditions) {
        const r = evaluateCheapCondition(cheap, msg);
        if (!r.matched) {
          cheapMatched = false;
          break;
        }
        cheapReasons.push(...r.reasons);
      }

      if (!cheapMatched) {
        items.push({ ...baseItem, cheapMatched: false, cheapReasons: [], matched: false });
        continue;
      }
      cheapMatchedCount += 1;

      // 第二道：可选 LLM 精判（仅在通过廉价过滤后触发）
      let matched = true;
      let llmVerdict: WatchLlmVerdict | undefined;
      if (llmConditions.length > 0) {
        if (!shouldRunLlm) {
          llmVerdict = {
            matched: false,
            confidence: 0,
            reason: llmConfigured
              ? '已关闭 LLM 试跑（--no-llm），仅展示了廉价条件预筛结果'
              : '未配置模型端点，跳过 LLM 精判（按不命中处理）',
            skipped: 'unconfigured'
          };
          matched = false;
        } else {
          for (const llmCond of llmConditions) {
            llmEvaluatedCount += 1;
            const verdict = await this.judge.evaluate(llmCond, msg);
            llmVerdict = verdict;
            if (!verdict.matched) {
              matched = false;
              break;
            }
          }
        }
      }

      let contextWindow: WatchContextWindowStats | undefined;
      if (matched) {
        matchedCount += 1;
        contextWindow = selectWatchContextWindow({
          triggerMessage: {
            messageId: msg.messageId,
            createTimeMs: msg.createTimeMs,
            ...(msg.parentId ? { parentId: msg.parentId } : {})
          },
          historyMessages: contextPool,
          contextMessages: spec.contextMessages,
          ...(spec.contextMaxAgeMinutes !== undefined ? { contextMaxAgeMinutes: spec.contextMaxAgeMinutes } : {})
        });
      }

      items.push({
        ...baseItem,
        cheapMatched,
        cheapReasons,
        ...(llmVerdict ? { llmVerdict } : {}),
        matched,
        ...(contextWindow ? { contextWindow } : {})
      });
    }

    const scannedCount = evalMessages.length;
    const hitRate = scannedCount > 0 ? Number((matchedCount / scannedCount).toFixed(4)) : 0;
    const highHitRateWarning = scannedCount >= 5 && hitRate > LARK_WATCH_HIGH_HIT_RATE_THRESHOLD;

    const matchedWindows = items
      .filter(item => item.matched && item.contextWindow)
      .map(item => item.contextWindow!);
    const totalInjected = matchedWindows.reduce((sum, w) => sum + w.injectedCount, 0);
    const maxInjectedCount = matchedWindows.reduce((max, w) => Math.max(max, w.injectedCount), 0);
    const oldestAges = matchedWindows
      .map(w => w.oldestInjectedAgeSeconds)
      .filter((v): v is number => v !== null);

    return {
      ...(resolvedRuleId ? { ruleId: resolvedRuleId } : {}),
      ruleName: spec.name,
      botId: spec.botId,
      chatId: spec.chatId,
      evaluation: {
        sampleLimit,
        scannedCount,
        matchedCount,
        cheapMatchedCount,
        llmEvaluatedCount,
        hitRate,
        highHitRateWarning,
        llmUsed: shouldRunLlm && llmEvaluatedCount > 0,
        llmConfigured,
        source
      },
      contextWindowPolicy: {
        contextMessages: spec.contextMessages,
        contextMaxAgeMinutes: spec.contextMaxAgeMinutes ?? null,
        quietGroupNoFallback: true,
        quotedParentExempt: true
      },
      injectedWindowSummary: {
        matchedWithContextCount: matchedWindows.filter(w => w.injectedCount > 0).length,
        zeroContextMatchedCount: matchedWindows.filter(w => w.injectedCount === 0).length,
        avgInjectedCount: matchedWindows.length ? Number((totalInjected / matchedWindows.length).toFixed(2)) : 0,
        maxInjectedCount,
        maxOldestAgeSeconds: oldestAges.length ? Math.max(...oldestAges) : null,
        quotedParentExemptCount: matchedWindows.filter(w => w.quotedParentExempt).length
      },
      items
    };
  }

  private computeCorrelationKey(rule: WatchRuleRecord, msg: WatchEvaluationMessage): string {
    switch (rule.correlation) {
      case 'per_message':
        return `${rule.id}:msg:${msg.messageId}`;
      case 'per_sender':
        return `${rule.id}:sender:${msg.chatId}:${msg.senderId || msg.senderName || 'unknown'}`;
      case 'fixed_session':
        return `fixed:${rule.fixedSessionId}`;
      case 'template': {
        const rendered = (rule.correlationTemplate || '{{chatId}}:{{rootId}}')
          .replace(/\{\{\s*chatId\s*\}\}/g, msg.chatId)
          .replace(/\{\{\s*rootId\s*\}\}/g, msg.rootId || msg.messageId)
          .replace(/\{\{\s*threadId\s*\}\}/g, msg.threadId || msg.rootId || msg.messageId)
          .replace(/\{\{\s*senderId\s*\}\}/g, msg.senderId || 'unknown')
          .replace(/\{\{\s*messageId\s*\}\}/g, msg.messageId);
        return `${rule.id}:tpl:${rendered}`;
      }
      case 'per_thread':
      default:
        return `${rule.id}:thread:${msg.chatId}:${msg.threadId || msg.rootId || msg.messageId}`;
    }
  }

  /**
   * 实时入站消息评估：按顺序匹配启用规则（廉价条件优先 -> 可选 LLM 精判 -> 频率/并发护栏 -> 双上限上下文拼装）。
   */
  async evaluateIncomingMessage(input: {
    botId: string;
    chatId: string;
    chatName?: string;
    message: WatchEvaluationMessage;
    larkService?: Pick<LarkCardService, 'listChatMessages' | 'getMessage' | 'getUserName' | 'addReaction'>;
  }): Promise<WatchIncomingDispatchPlan | undefined> {
    const rules = (await this.readStoredRules()).filter(
      rule => rule.enabled && rule.botId === input.botId && rule.chatId === input.chatId
    );
    if (!rules.length) return undefined;

    const msg = input.message;
    if (msg.deleted) return undefined;
    const isBot = msg.senderType === 'app' || msg.senderType === 'bot';

    for (const rule of rules) {
      if (isBot && !rule.allowBots) continue;
      if (msg.senderId && rule.ignoredSenderIds?.includes(msg.senderId)) continue;

      const { cheapConditions, llmConditions } = splitLlm(rule.match);
      let cheapMatched = true;
      const reasons: string[] = [];
      for (const cheap of cheapConditions) {
        const res = evaluateCheapCondition(cheap, msg);
        if (!res.matched) {
          cheapMatched = false;
          break;
        }
        reasons.push(...res.reasons);
      }
      if (!cheapMatched) continue;

      let llmVerdict: WatchLlmVerdict | undefined;
      if (llmConditions.length > 0) {
        let allLlmOk = true;
        for (const llmCond of llmConditions) {
          const verdict = await this.judge.evaluate(llmCond, msg);
          llmVerdict = verdict;
          if (!verdict.matched) {
            allLlmOk = false;
            break;
          }
        }
        if (!allLlmOk) continue;
      }

      // 护栏检查：冷却 / 每小时新 Case 上限 / 单 Case 轮次上限 / 并发上限
      const currentMs = this.now();
      const cooldownKey = `${rule.id}:${input.chatId}`;
      const lastMs = this.lastTriggerByRuleChat.get(cooldownKey);
      if (rule.cooldownSeconds > 0 && lastMs !== undefined && currentMs - lastMs < rule.cooldownSeconds * 1_000) {
        await this.recordHit({
          ruleId: rule.id,
          ruleName: rule.name,
          botId: rule.botId,
          chatId: rule.chatId,
          messageId: msg.messageId,
          senderId: msg.senderId,
          senderName: msg.senderName,
          messagePreview: msg.text.slice(0, 120),
          matchedSummary: reasons.join('；') || llmVerdict?.reason || '规则命中',
          llmReason: llmVerdict?.reason,
          llmConfidence: llmVerdict?.confidence,
          injectedContextCount: 0,
          ambientContextCount: 0,
          oldestInjectedAgeSeconds: null,
          quotedParentExempt: false,
          replyPolicy: rule.reply,
          status: 'suppressed',
          suppressReason: `处于冷却期（${rule.cooldownSeconds}s）`
        });
        continue;
      }

      const correlationKey = this.computeCorrelationKey(rule, msg);
      const caseKey = `${rule.id}:${correlationKey}`;
      const prevTurns = this.turnsByRuleCase.get(caseKey) ?? 0;
      if (prevTurns >= rule.maxTurnsPerCase) {
        await this.recordHit({
          ruleId: rule.id,
          ruleName: rule.name,
          botId: rule.botId,
          chatId: rule.chatId,
          messageId: msg.messageId,
          senderId: msg.senderId,
          senderName: msg.senderName,
          messagePreview: msg.text.slice(0, 120),
          matchedSummary: reasons.join('；') || llmVerdict?.reason || '规则命中',
          llmReason: llmVerdict?.reason,
          llmConfidence: llmVerdict?.confidence,
          injectedContextCount: 0,
          ambientContextCount: 0,
          oldestInjectedAgeSeconds: null,
          quotedParentExempt: false,
          replyPolicy: rule.reply,
          status: 'suppressed',
          suppressReason: `当前 Case 已达最大轮次上限（${rule.maxTurnsPerCase}）`
        });
        continue;
      }

      if (prevTurns === 0) {
        const hourWindow = (this.hourlyCasesByRule.get(rule.id) ?? []).filter(ts => currentMs - ts < 3_600_000);
        if (hourWindow.length >= rule.maxNewCasesPerHour) {
          await this.recordHit({
            ruleId: rule.id,
            ruleName: rule.name,
            botId: rule.botId,
            chatId: rule.chatId,
            messageId: msg.messageId,
            senderId: msg.senderId,
            senderName: msg.senderName,
            messagePreview: msg.text.slice(0, 120),
            matchedSummary: reasons.join('；') || llmVerdict?.reason || '规则命中',
            llmReason: llmVerdict?.reason,
            llmConfidence: llmVerdict?.confidence,
            injectedContextCount: 0,
            ambientContextCount: 0,
            oldestInjectedAgeSeconds: null,
            quotedParentExempt: false,
            replyPolicy: rule.reply,
            status: 'suppressed',
            suppressReason: `达到每小时新 Case 上限（${rule.maxNewCasesPerHour}/小时）`
          });
          continue;
        }
        hourWindow.push(currentMs);
        this.hourlyCasesByRule.set(rule.id, hourWindow);
      }

      if (this.activeSessions >= rule.maxConcurrentWatchSessions) {
        await this.recordHit({
          ruleId: rule.id,
          ruleName: rule.name,
          botId: rule.botId,
          chatId: rule.chatId,
          messageId: msg.messageId,
          senderId: msg.senderId,
          senderName: msg.senderName,
          messagePreview: msg.text.slice(0, 120),
          matchedSummary: reasons.join('；') || llmVerdict?.reason || '规则命中',
          llmReason: llmVerdict?.reason,
          llmConfidence: llmVerdict?.confidence,
          injectedContextCount: 0,
          ambientContextCount: 0,
          oldestInjectedAgeSeconds: null,
          quotedParentExempt: false,
          replyPolicy: rule.reply,
          status: 'suppressed',
          suppressReason: `达到最大并发值守会话数上限（${rule.maxConcurrentWatchSessions}）`
        });
        continue;
      }

      // 通过所有护栏，占用并发槽并拼装双上限上下文
      this.activeSessions += 1;
      let released = false;
      const releaseSlot = () => {
        if (released) return;
        released = true;
        this.activeSessions = Math.max(0, this.activeSessions - 1);
      };

      this.lastTriggerByRuleChat.set(cooldownKey, currentMs);
      this.turnsByRuleCase.set(caseKey, prevTurns + 1);

      const { window, contextBody } = await this.assembleContext({
        rule,
        triggerMessage: {
          messageId: msg.messageId,
          createTimeMs: msg.createTimeMs,
          ...(msg.parentId ? { parentId: msg.parentId } : {}),
          ...(msg.threadId ? { threadId: msg.threadId } : {})
        },
        larkService: input.larkService
      });

      const matchedSummary = [
        ...reasons,
        ...(llmVerdict ? [`LLM(${Math.round(llmVerdict.confidence * 100)}%): ${llmVerdict.reason}`] : [])
      ].join('；') || '规则命中';

      const prompt = renderWatchPrompt({
        promptTemplate: rule.promptTemplate,
        ruleName: rule.name,
        chatName: input.chatName || rule.chatName || input.chatId,
        chatId: input.chatId,
        senderName: msg.senderName || msg.senderId || '群成员',
        senderId: msg.senderId,
        text: msg.text,
        messageId: msg.messageId,
        contextBody,
        matchedSummary
      });

      if (rule.ackEmoji?.trim() && input.larkService?.addReaction) {
        void input.larkService.addReaction(msg.messageId, rule.ackEmoji.trim()).catch(() => undefined);
      }

      return {
        rule,
        correlationKey,
        prompt,
        contextBody,
        contextWindow: window,
        matchedSummary,
        ...(llmVerdict ? { llmVerdict } : {}),
        releaseSlot
      };
    }

    return undefined;
  }
}
