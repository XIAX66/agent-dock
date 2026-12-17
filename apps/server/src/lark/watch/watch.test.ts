import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { ConfigRepository } from '@agent-dock/agent-dock-shared';
import type { LlmEndpointService } from '../../llm/service.js';
import {
  buildContextBody,
  buildTemplateWatchDraft,
  evaluateCheapCondition,
  extractCardFields,
  formatWatchListOutput,
  formatWatchTestOutput,
  generateWatchRuleDraft,
  LarkWatchService,
  larkWatchRulesConfigKey,
  parseAndValidateWizardLlmOutput,
  registerLarkWatchRoutes,
  selectWatchContextWindow,
  specUsesLlm,
  splitLlm,
  validateRuleSpec,
  validateWatchPattern,
  WATCH_WIZARD_SAFE_DEFAULTS,
  WATCH_WIZARD_TEMPLATES,
  WatchLlmJudge,
  WatchWizardError,
  type WatchContextCandidateMessage,
  type WatchRuleSpec
} from './index.js';

function createMemoryConfigRepo(): ConfigRepository {
  const store = new Map<string, string>();
  return {
    get: async key => store.get(key) ?? null,
    set: async (key, value) => { store.set(key, value); }
  } as unknown as ConfigRepository;
}

function createFakeLlmService(options: {
  configured: boolean;
  responseText?: string | (() => Promise<string>);
}): Pick<LlmEndpointService, 'endpoint' | 'run'> {
  return {
    endpoint: vi.fn(async () => (
      options.configured
        ? {
            format: 'openai' as const,
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-4.1-mini',
            apiKey: 'sk-test'
          }
        : undefined
    )),
    run: vi.fn(async () => {
      const text = typeof options.responseText === 'function'
        ? await options.responseText()
        : (options.responseText ?? '{}');
      return {
        format: 'openai' as const,
        model: 'gpt-4.1-mini',
        baseUrl: 'https://api.example.com/v1',
        text
      };
    })
  };
}

const MIN = 60_000;
const BASE_TIME = Date.parse('2026-12-17T10:00:00.000Z');

function makeHistoryMsg(id: string, minutesAgo: number, text = `msg ${id}`): WatchContextCandidateMessage {
  return {
    messageId: id,
    senderName: `User_${id}`,
    senderId: `ou_${id}`,
    senderType: 'user',
    text,
    msgType: 'text',
    createTimeMs: BASE_TIME - minutesAgo * MIN
  };
}

describe('Watch context dual-cap window (contextMessages + contextMaxAgeMinutes)', () => {
  it('returns 0 injected messages and NEVER falls back when latest 5 messages are all older than 10 minutes', () => {
    const history = [
      makeHistoryMsg('m1', 45),
      makeHistoryMsg('m2', 30),
      makeHistoryMsg('m3', 20),
      makeHistoryMsg('m4', 15),
      makeHistoryMsg('m5', 11)
    ];
    const win = selectWatchContextWindow({
      triggerMessage: { messageId: 'om_trigger', createTimeMs: BASE_TIME },
      historyMessages: history,
      contextMessages: 5,
      contextMaxAgeMinutes: 10
    });

    expect(win.injectedCount).toBe(0);
    expect(win.ambientInjectedCount).toBe(0);
    expect(win.droppedByAgeCount).toBe(5);
    expect(win.droppedByLimitCount).toBe(0);
    expect(win.oldestInjectedAgeSeconds).toBeNull();
    expect(win.messages).toEqual([]);
    expect(buildContextBody(win)).toContain('不回退捞取陈旧历史');
  });

  it('injects exactly 3 messages when 3 are within 10 minutes and the 4th exceeds the time window', () => {
    const history = [
      makeHistoryMsg('m_old', 12, '12 分钟前的旧消息'),
      makeHistoryMsg('m_in_1', 9, '9 分钟前'),
      makeHistoryMsg('m_in_2', 5, '5 分钟前'),
      makeHistoryMsg('m_in_3', 2, '2 分钟前')
    ];
    const win = selectWatchContextWindow({
      triggerMessage: { messageId: 'om_trigger', createTimeMs: BASE_TIME },
      historyMessages: history,
      contextMessages: 5,
      contextMaxAgeMinutes: 10
    });

    expect(win.injectedCount).toBe(3);
    expect(win.ambientInjectedCount).toBe(3);
    expect(win.droppedByAgeCount).toBe(1);
    expect(win.droppedByLimitCount).toBe(0);
    expect(win.messages.map(m => m.messageId)).toEqual(['m_in_1', 'm_in_2', 'm_in_3']);
    expect(win.oldestInjectedAgeSeconds).toBe(9 * 60);
  });

  it('truncates to latest 5 messages when 12 messages exist inside the 10-minute window', () => {
    const history = Array.from({ length: 12 }, (_, idx) =>
      makeHistoryMsg(`m_${String(idx + 1).padStart(2, '0')}`, 9 - idx * 0.6)
    );
    const win = selectWatchContextWindow({
      triggerMessage: { messageId: 'om_trigger', createTimeMs: BASE_TIME },
      historyMessages: history,
      contextMessages: 5,
      contextMaxAgeMinutes: 10
    });

    expect(win.injectedCount).toBe(5);
    expect(win.ambientInjectedCount).toBe(5);
    expect(win.droppedByAgeCount).toBe(0);
    expect(win.droppedByLimitCount).toBe(7);
    expect(win.messages.map(m => m.messageId)).toEqual(['m_08', 'm_09', 'm_10', 'm_11', 'm_12']);
  });

  it('exempts explicitly quoted parentId message from time window while still trimming old ambient history', async () => {
    const quotedOld = makeHistoryMsg('om_parent_old', 65, '一小时前发布的告警配置');
    const history = [
      makeHistoryMsg('m_old_1', 40),
      makeHistoryMsg('m_old_2', 25),
      makeHistoryMsg('m_old_3', 15),
      makeHistoryMsg('m_in_1', 6, '刚才有人看过了'),
      makeHistoryMsg('m_in_2', 2, '错误率又飙了')
    ];

    // 1) 纯函数验证：被引用原消息豁免时间窗，旁路只保留窗内 2 条，超窗 3 条全裁掉
    const win = selectWatchContextWindow({
      triggerMessage: { messageId: 'om_trigger', createTimeMs: BASE_TIME, parentId: 'om_parent_old' },
      historyMessages: history,
      quotedParentMessage: quotedOld,
      contextMessages: 5,
      contextMaxAgeMinutes: 10
    });
    expect(win.quotedParentIncluded).toBe(true);
    expect(win.quotedParentExempt).toBe(true);
    expect(win.ambientInjectedCount).toBe(2);
    expect(win.injectedCount).toBe(3);
    expect(win.droppedByAgeCount).toBe(3);
    expect(win.messages.map(m => m.messageId)).toEqual(['om_parent_old', 'm_in_1', 'm_in_2']);
    expect(win.messages[0]?.isQuotedParent).toBe(true);
    expect(win.messages[0]?.exemptFromTimeWindow).toBe(true);
    const body = buildContextBody(win);
    expect(body).toContain('被引用原消息（豁免时间窗裁切）');
    expect(body).toContain('一小时前发布的告警配置');

    // 2) 安静群场景：旁路全超窗（0 条），仅保留被引用原消息，绝不顺带捞老旁路消息
    const quietWithQuote = selectWatchContextWindow({
      triggerMessage: { messageId: 'om_trigger', createTimeMs: BASE_TIME, parentId: 'om_parent_old' },
      historyMessages: [makeHistoryMsg('m_old_1', 35), makeHistoryMsg('m_old_2', 18)],
      quotedParentMessage: quotedOld,
      contextMessages: 5,
      contextMaxAgeMinutes: 10
    });
    expect(quietWithQuote.ambientInjectedCount).toBe(0);
    expect(quietWithQuote.injectedCount).toBe(1);
    expect(quietWithQuote.quotedParentExempt).toBe(true);
    expect(quietWithQuote.droppedByAgeCount).toBe(2);
    expect(quietWithQuote.messages.map(m => m.messageId)).toEqual(['om_parent_old']);

    // 3) 若被引用原消息已在时间窗内，去重只出现一次，且 quotedParentExempt 为 false
    const dedupWin = selectWatchContextWindow({
      triggerMessage: { messageId: 'om_trigger', createTimeMs: BASE_TIME, parentId: 'm_in_1' },
      historyMessages: history,
      contextMessages: 5,
      contextMaxAgeMinutes: 10
    });
    expect(dedupWin.messages.filter(m => m.messageId === 'm_in_1')).toHaveLength(1);
    expect(dedupWin.quotedParentIncluded).toBe(true);
    expect(dedupWin.quotedParentExempt).toBe(false);

    // 4) assembleContext 通过 getMessage 回拉不在分页里的 parentId 原消息
    const getMessage = vi.fn(async (id: string) => ({
      messageId: id,
      chatId: 'oc_group_1',
      messageType: 'text',
      createTime: String(BASE_TIME - 90 * MIN),
      sender: { id: 'ou_old', name: '张工', type: 'user' },
      rawContent: JSON.stringify({ text: '90 分钟前的原消息' }),
      mentions: [],
      deleted: false,
      updated: false
    }));
    const listChatMessages = vi.fn(async () => ({
      items: [
        {
          messageId: 'om_stale',
          chatId: 'oc_group_1',
          messageType: 'text',
          createTime: String(BASE_TIME - 25 * MIN),
          sender: { id: 'ou_a', name: '甲', type: 'user' },
          rawContent: JSON.stringify({ text: '25 分钟前的旁路消息' }),
          mentions: [],
          deleted: false,
          updated: false
        }
      ],
      hasMore: false
    }));
    const service = new LarkWatchService({ config: createMemoryConfigRepo() });
    const assembled = await service.assembleContext({
      rule: { chatId: 'oc_group_1', contextMessages: 5, contextMaxAgeMinutes: 10 },
      triggerMessage: { messageId: 'om_now', createTimeMs: BASE_TIME, parentId: 'om_parent_remote' },
      larkService: { listChatMessages, getMessage, getUserName: vi.fn() }
    });
    expect(getMessage).toHaveBeenCalledWith('om_parent_remote');
    expect(assembled.window.quotedParentExempt).toBe(true);
    expect(assembled.window.ambientInjectedCount).toBe(0);
    expect(assembled.window.injectedCount).toBe(1);
    expect(assembled.contextBody).toContain('90 分钟前的原消息');
    expect(assembled.contextBody).not.toContain('25 分钟前的旁路消息');
  });

  it('preserves 100% backward compatibility for legacy rules without contextMaxAgeMinutes', async () => {
    const legacySpec = {
      name: '旧版监听规则',
      enabled: true,
      botId: 'cli_legacy',
      chatId: 'oc_legacy',
      match: { type: 'keyword', keywords: ['告警'] },
      reply: 'thread',
      correlation: 'per_thread',
      promptTemplate: '处理 {{text}}',
      contextMessages: 5,
      allowBots: false,
      cooldownSeconds: 60,
      maxNewCasesPerHour: 10,
      maxTurnsPerCase: 5,
      maxConcurrentWatchSessions: 5
    };
    const checked = validateRuleSpec(legacySpec);
    expect(checked.valid).toBe(true);
    if (!checked.valid) return;
    expect(checked.spec.contextMaxAgeMinutes).toBeUndefined();

    // 旧规则读取自存储后仍不强塞 contextMaxAgeMinutes
    const configRepo = createMemoryConfigRepo();
    await configRepo.set(larkWatchRulesConfigKey, JSON.stringify([{
      ...legacySpec,
      id: 'watch_legacy_1',
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z'
    }]));
    const service = new LarkWatchService({ config: configRepo });
    const loaded = await service.listRules();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.contextMaxAgeMinutes).toBeUndefined();

    // 运行时：无 contextMaxAgeMinutes 时按纯条数取最新 5 条，即使均在数小时前
    const oldHistory = Array.from({ length: 8 }, (_, idx) => makeHistoryMsg(`old_${idx + 1}`, 300 - idx * 20));
    const win = selectWatchContextWindow({
      triggerMessage: { messageId: 'om_trigger', createTimeMs: BASE_TIME },
      historyMessages: oldHistory,
      contextMessages: 5
    });
    expect(win.maxAgeMinutes).toBeNull();
    expect(win.injectedCount).toBe(5);
    expect(win.droppedByAgeCount).toBe(0);
    expect(win.droppedByLimitCount).toBe(3);
    expect(win.messages.map(m => m.messageId)).toEqual(['old_4', 'old_5', 'old_6', 'old_7', 'old_8']);
  });
});

describe('Watch rule validation, ReDoS guard, Card 2.0 cardField, and LLM placement', () => {
  it('rejects out-of-range contextMaxAgeMinutes, ReDoS regex, and invalid LLM nesting', () => {
    expect(validateWatchPattern('(a+)+$', 'i').valid).toBe(false);
    expect(validateWatchPattern('P0|P1', 'g').valid).toBe(false);
    expect(validateWatchPattern('P0|P1', 'i').valid).toBe(true);

    const base: WatchRuleSpec = {
      name: '校验测试',
      enabled: false,
      botId: 'cli_1',
      chatId: 'oc_1',
      match: { type: 'keyword', keywords: ['告警'] },
      reply: 'thread',
      correlation: 'per_thread',
      promptTemplate: '处理 {{text}}',
      contextMessages: 5,
      contextMaxAgeMinutes: 10,
      allowBots: false,
      cooldownSeconds: 60,
      maxNewCasesPerHour: 10,
      maxTurnsPerCase: 5,
      maxConcurrentWatchSessions: 5
    };

    expect(validateRuleSpec({ ...base, contextMaxAgeMinutes: 0 }).valid).toBe(false);
    expect(validateRuleSpec({ ...base, contextMaxAgeMinutes: 1441 }).valid).toBe(false);
    expect(validateRuleSpec({ ...base, contextMaxAgeMinutes: 10.5 }).valid).toBe(false);
    expect(validateRuleSpec({ ...base, match: { type: 'regex', pattern: '(a+)+$' } }).valid).toBe(false);

    // LLM 不允许嵌在 any 或 not 下
    const badAny = validateRuleSpec({
      ...base,
      match: {
        type: 'any',
        conditions: [
          { type: 'keyword', keywords: ['报错'] },
          { type: 'llm', question: '是否在求助技术问题？' }
        ]
      }
    });
    expect(badAny.valid).toBe(false);

    // LLM 作为顶层 all 的直接子节点合法，且 splitLlm 正确拆分
    const goodAll = validateRuleSpec({
      ...base,
      match: {
        type: 'all',
        conditions: [
          { type: 'keyword', keywords: ['报错'] },
          { type: 'llm', question: '是否在求助技术问题？', threshold: 0.75 }
        ]
      }
    });
    expect(goodAll.valid).toBe(true);
    if (goodAll.valid) {
      expect(specUsesLlm(goodAll.spec)).toBe(true);
      const split = splitLlm(goodAll.spec.match);
      expect(split.cheapConditions).toHaveLength(1);
      expect(split.llmConditions).toHaveLength(1);
    }
  });

  it('extracts and matches Card 2.0 json_card fields via cardField condition', async () => {
    const rawContent = JSON.stringify({
      json_card: JSON.stringify({
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: 'P0 告警：支付网关超时' } },
        body: { elements: [{ tag: 'markdown', content: '级别：P0\n区域：Singapore' }] }
      })
    });
    const cardFields = await extractCardFields(rawContent, 'interactive');
    expect(cardFields.title).toContain('P0 告警');
    expect(cardFields.fields['级别']).toBe('P0');

    const res = evaluateCheapCondition(
      { type: 'cardField', field: 'title', pattern: 'P0|P1', flags: 'i' },
      {
        messageId: 'om_card',
        chatId: 'oc_1',
        msgType: 'interactive',
        text: cardFields.allText,
        rawContent,
        createTimeMs: BASE_TIME,
        cardFields
      }
    );
    expect(res.matched).toBe(true);
  });
});

describe('Smart Watch Wizard draft generation (templates + NL LLM + graceful degradation)', () => {
  it('generates valid guarded drafts for all 4 built-in templates with contextMessages: 5 and contextMaxAgeMinutes: 10', () => {
    expect(WATCH_WIZARD_TEMPLATES).toHaveLength(4);
    for (const tpl of WATCH_WIZARD_TEMPLATES) {
      for (const llmConfigured of [false, true]) {
        const built = buildTemplateWatchDraft({
          botId: 'cli_bot_1',
          chatId: 'oc_group_1',
          chatName: '研发值班群',
          templateId: tpl.id,
          llmConfigured
        });
        const checked = validateRuleSpec(built.spec);
        expect(checked.valid, `template ${tpl.id} (llm=${llmConfigured}) must pass zod`).toBe(true);
        expect(built.spec.enabled).toBe(false);
        expect(built.spec.contextMessages).toBe(5);
        expect(built.spec.contextMaxAgeMinutes).toBe(10);
        expect(built.spec.allowBots).toBe(false);
        expect(built.spec.correlation).toBe('per_thread');
        expect(built.spec.maxConcurrentWatchSessions).toBe(WATCH_WIZARD_SAFE_DEFAULTS.maxConcurrentWatchSessions);
        expect(built.spec.promptTemplate).toContain('不可信');
        expect(built.spec.promptTemplate).toContain('{{text}}');
        if (!llmConfigured) {
          expect(specUsesLlm(built.spec)).toBe(false);
        }
      }
    }
  });

  it('gracefully falls back to template + keyword extraction when LLM endpoint is unconfigured', async () => {
    const result = await generateWatchRuleDraft(
      {
        botId: 'cli_bot_1',
        chatId: 'oc_group_1',
        description: '群里提到「数据库慢查询」或「锁超时」时安静汇总给负责人'
      },
      { llmService: createFakeLlmService({ configured: false }) }
    );
    expect(result.mode).toBe('template_fallback');
    expect(result.llmConfigured).toBe(false);
    expect(result.llmUsed).toBe(false);
    expect(result.degradedReason).toBeTruthy();
    expect(validateRuleSpec(result.spec).valid).toBe(true);
    expect(result.spec.contextMessages).toBe(5);
    expect(result.spec.contextMaxAgeMinutes).toBe(10);
    expect(result.spec.allowBots).toBe(false);
    expect(result.spec.enabled).toBe(false);
  });

  it('parses valid LLM JSON into guarded WatchRuleSpec and rejects malformed, ReDoS, or match-all outputs', async () => {
    const validLlmJson = JSON.stringify({
      name: '部署排障助手',
      description: '识别群内部署报错求助',
      explanation: '先按报错词初筛，再由 LLM 确认是否为求助',
      reply: 'thread',
      match: {
        type: 'all',
        conditions: [
          { type: 'keyword', keywords: ['部署', '报错', '失败'], mode: 'any' },
          { type: 'llm', question: '群成员是否在求助解决部署报错问题？', threshold: 0.75 }
        ]
      },
      promptTemplate: '请针对 {{senderName}} 的问题给出排查步骤：{{text}}'
    });
    const draft = await generateWatchRuleDraft(
      {
        botId: 'cli_bot_1',
        chatId: 'oc_group_1',
        description: '部署报错求助时在话题内答复'
      },
      { llmService: createFakeLlmService({ configured: true, responseText: validLlmJson }) }
    );
    expect(draft.mode).toBe('llm');
    expect(draft.llmUsed).toBe(true);
    expect(draft.spec.enabled).toBe(false);
    expect(draft.spec.contextMessages).toBe(5);
    expect(draft.spec.contextMaxAgeMinutes).toBe(10);
    expect(draft.spec.allowBots).toBe(false);
    expect(draft.spec.promptTemplate).toContain('不可信');
    expect(draft.spec.promptTemplate).toContain('{{context}}');

    // 解析失败路径：非 JSON 输出
    expect(() =>
      parseAndValidateWizardLlmOutput('抱歉，我无法理解这个需求', { botId: 'cli_1', chatId: 'oc_1' })
    ).toThrowError(WatchWizardError);

    // 校验失败路径：ReDoS 危险正则
    expect(() =>
      parseAndValidateWizardLlmOutput(
        JSON.stringify({ name: '坏正则', match: { type: 'regex', pattern: '(a+)+$' } }),
        { botId: 'cli_1', chatId: 'oc_1' }
      )
    ).toThrowError(/回溯风险|ReDoS/);

    // 安全护栏拒绝路径：通配全群消息
    expect(() =>
      parseAndValidateWizardLlmOutput(
        JSON.stringify({ name: '全群接话', match: { type: 'regex', pattern: '.*' } }),
        { botId: 'cli_1', chatId: 'oc_1' }
      )
    ).toThrowError(/过于宽泛/);
  });
});

describe('WatchLlmJudge safety protections', () => {
  it('fails closed on unconfigured endpoint, invalid JSON, and per-minute rate limit', async () => {
    const unconfiguredJudge = new WatchLlmJudge({ llmService: createFakeLlmService({ configured: false }) });
    const msg = {
      messageId: 'om_1',
      chatId: 'oc_1',
      msgType: 'text',
      text: '怎么修这个报错？',
      createTimeMs: BASE_TIME
    };
    const r1 = await unconfiguredJudge.evaluate({ type: 'llm', question: '是否在求助？', threshold: 0.7 }, msg);
    expect(r1.matched).toBe(false);
    expect(r1.skipped).toBe('unconfigured');

    // 限流与正常判定
    let calls = 0;
    const llm = createFakeLlmService({
      configured: true,
      responseText: async () => {
        calls += 1;
        return JSON.stringify({ match: true, confidence: 0.85, reason: '明确的技术求助' });
      }
    });
    const judge = new WatchLlmJudge({ llmService: llm, maxCallsPerMinute: 2, now: () => BASE_TIME });
    const ok1 = await judge.evaluate({ type: 'llm', question: '是否在求助？', threshold: 0.7 }, msg);
    const ok2 = await judge.evaluate({ type: 'llm', question: '是否在求助？', threshold: 0.9 }, msg);
    const limited = await judge.evaluate({ type: 'llm', question: '是否在求助？', threshold: 0.7 }, msg);
    expect(ok1.matched).toBe(true);
    expect(ok2.matched).toBe(false); // 0.85 < 0.90 threshold
    expect(limited.matched).toBe(false);
    expect(limited.skipped).toBe('rate_limited');
    expect(calls).toBe(2);
  });
});

describe('Watch dry-run test, Fastify routes, guardrails, and CLI output', () => {
  it('separates evaluation sample stats from actual injected context window in testRule & CLI formatter', async () => {
    const configRepo = createMemoryConfigRepo();
    const watchService = new LarkWatchService({ config: configRepo, now: () => BASE_TIME });

    const created = await watchService.createRule({
      name: '告警值守试跑',
      enabled: false,
      botId: 'cli_1',
      chatId: 'oc_1',
      match: { type: 'keyword', keywords: ['P0', '报错'], mode: 'any' },
      reply: 'thread',
      correlation: 'per_thread',
      promptTemplate: '处理 {{text}}\n{{context}}',
      contextMessages: 5,
      contextMaxAgeMinutes: 10,
      allowBots: false,
      cooldownSeconds: 60,
      maxNewCasesPerHour: 10,
      maxTurnsPerCase: 5,
      maxConcurrentWatchSessions: 5
    });

    const testResult = await watchService.testRule({
      ruleId: created.id,
      limit: 50,
      messages: [
        // 45 分钟前：将被 m_hit_2 引用
        { messageId: 'm_parent_old', senderName: '林晓', text: '下午发布单 #412', createTime: String(BASE_TIME - 45 * MIN) },
        // 25 分钟前：超窗，不应被带入
        { messageId: 'm_stale', senderName: '陈默', text: '旧闲聊', createTime: String(BASE_TIME - 25 * MIN) },
        // 20 分钟前：命中但窗口内无历史 -> 实际注入 0 条（不回退）
        { messageId: 'm_hit_quiet', senderName: '周宁', text: 'P0 告警首次出现', createTime: String(BASE_TIME - 20 * MIN) },
        // 4 分钟前：窗内旁路
        { messageId: 'm_recent_1', senderName: '王珂', text: '我这边复现了', createTime: String(BASE_TIME - 4 * MIN) },
        // 1 分钟前：命中 + 引用 45 分钟前原消息 -> 旁路 1 条 + 引用豁免 1 条 = 2 条
        { messageId: 'm_hit_quoted', senderName: '林晓', text: '服务持续报错 502', parentId: 'm_parent_old', createTime: String(BASE_TIME - 1 * MIN) },
        // 30 秒前：未命中
        { messageId: 'm_chat', senderName: '陈默', text: '收到', createTime: String(BASE_TIME - 30_000) }
      ]
    });

    // 评估样本统计（扫描 6 条，命中 2 条 -> 33.3% > 30% 触发偏宽警告）
    expect(testResult.evaluation.sampleLimit).toBe(50);
    expect(testResult.evaluation.scannedCount).toBe(6);
    expect(testResult.evaluation.matchedCount).toBe(2);
    expect(testResult.evaluation.highHitRateWarning).toBe(true);

    // 命中 1（20m 前）：其前一条 m_stale 在 25m 前（5 分钟前 -> 窗内 1 条！wait：25m-20m=5m 在 10 分钟窗内）
    // 让我们核实每条命中的实际注入窗口统计
    const hitQuiet = testResult.items.find(i => i.messageId === 'm_hit_quiet');
    expect(hitQuiet?.matched).toBe(true);
    expect(hitQuiet?.contextWindow?.ambientInjectedCount).toBe(1); // m_stale is 5m before m_hit_quiet, m_parent_old is 25m before (dropped)
    expect(hitQuiet?.contextWindow?.droppedByAgeCount).toBe(1);

    const hitQuoted = testResult.items.find(i => i.messageId === 'm_hit_quoted');
    expect(hitQuoted?.matched).toBe(true);
    expect(hitQuoted?.contextWindow?.quotedParentExempt).toBe(true);
    expect(hitQuoted?.contextWindow?.ambientInjectedCount).toBe(1); // only m_recent_1 within 10m
    expect(hitQuoted?.contextWindow?.injectedCount).toBe(2); // m_parent_old (exempt) + m_recent_1

    // CLI 输出清晰区分「评估样本」与「实际注入上下文窗口」
    const cliText = formatWatchTestOutput(testResult);
    expect(cliText).toContain('评估样本（dry-run 扫描范围）：扫描 6 条（上限 50 条）');
    expect(cliText).toContain('注入上下文窗口策略：最多 5 条 / 近 10 分钟');
    expect(cliText).toContain('引用原消息豁免');
    expect(cliText).toContain('命中率超过 30%');

    const listText = formatWatchListOutput(await watchService.listRules(), false);
    expect(listText).toContain('告警值守试跑');
    expect(listText).toContain('5条/近10分');
  });

  it('round-trips Fastify /api/lark/watch/* endpoints including clearing contextMaxAgeMinutes back to unlimited', async () => {
    const configRepo = createMemoryConfigRepo();
    const llmService = createFakeLlmService({ configured: false });
    const watchService = new LarkWatchService({ config: configRepo, llmService, now: () => BASE_TIME });
    const app = Fastify();
    registerLarkWatchRoutes(app, { watchService, llmService });

    const tplRes = await app.inject({ method: 'GET', url: '/api/lark/watch/templates' });
    expect(tplRes.statusCode).toBe(200);
    expect(tplRes.json().templates).toHaveLength(4);
    expect(tplRes.json().defaults.contextMessages).toBe(5);
    expect(tplRes.json().defaults.contextMaxAgeMinutes).toBe(10);

    const draftRes = await app.inject({
      method: 'POST',
      url: '/api/lark/watch/draft',
      payload: { botId: 'cli_1', chatId: 'oc_1', templateId: 'keyword_duty' }
    });
    expect(draftRes.statusCode).toBe(200);
    const draftSpec = draftRes.json().spec as WatchRuleSpec;
    expect(draftSpec.enabled).toBe(false);
    expect(draftSpec.contextMaxAgeMinutes).toBe(10);

    // 试跑未保存草稿
    const testRes = await app.inject({
      method: 'POST',
      url: '/api/lark/watch/test',
      payload: {
        spec: draftSpec,
        messages: [
          { messageId: 'm1', senderName: 'A', text: '线上出现故障', createTime: String(BASE_TIME - 1 * MIN) }
        ]
      }
    });
    expect(testRes.statusCode).toBe(200);
    expect(testRes.json().evaluation.matchedCount).toBe(1);
    expect(testRes.json().injectedWindowSummary.zeroContextMatchedCount).toBe(1);

    // 保存启用 -> PATCH 清空 contextMaxAgeMinutes 为不限 -> 一键停用 -> 删除
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/lark/watch/rules',
      payload: { ...draftSpec, enabled: true }
    });
    expect(createRes.statusCode).toBe(201);
    const ruleId = createRes.json().rule.id as string;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/lark/watch/rules/${ruleId}`,
      payload: { contextMaxAgeMinutes: null }
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().rule.contextMaxAgeMinutes).toBeUndefined();

    const pauseRes = await app.inject({
      method: 'POST',
      url: `/api/lark/watch/rules/${ruleId}/enabled`,
      payload: { enabled: false }
    });
    expect(pauseRes.statusCode).toBe(200);
    expect(pauseRes.json().rule.enabled).toBe(false);

    const delRes = await app.inject({ method: 'DELETE', url: `/api/lark/watch/rules/${ruleId}` });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);

    await app.close();
  });

  it('enforces cooldown and concurrency guardrails during realtime evaluateIncomingMessage', async () => {
    const configRepo = createMemoryConfigRepo();
    let currentTime = BASE_TIME;
    const watchService = new LarkWatchService({ config: configRepo, now: () => currentTime });
    await watchService.createRule({
      name: '实时护栏测试',
      enabled: true,
      botId: 'cli_1',
      chatId: 'oc_1',
      match: { type: 'keyword', keywords: ['告警'], mode: 'any' },
      reply: 'thread',
      correlation: 'per_message',
      promptTemplate: '{{text}}\n{{context}}',
      contextMessages: 5,
      contextMaxAgeMinutes: 10,
      allowBots: false,
      cooldownSeconds: 60,
      maxNewCasesPerHour: 10,
      maxTurnsPerCase: 5,
      maxConcurrentWatchSessions: 1
    });

    const plan1 = await watchService.evaluateIncomingMessage({
      botId: 'cli_1',
      chatId: 'oc_1',
      message: { messageId: 'om_1', chatId: 'oc_1', msgType: 'text', text: '触发告警 1', createTimeMs: currentTime }
    });
    expect(plan1).toBeDefined();

    // 10 秒后命中冷却期 -> 抑制
    currentTime += 10_000;
    const planCooldown = await watchService.evaluateIncomingMessage({
      botId: 'cli_1',
      chatId: 'oc_1',
      message: { messageId: 'om_2', chatId: 'oc_1', msgType: 'text', text: '触发告警 2', createTimeMs: currentTime }
    });
    expect(planCooldown).toBeUndefined();

    // 70 秒后冷却已过但 plan1 未释放槽位 -> 命中并发上限抑制
    currentTime += 70_000;
    const planConcurrent = await watchService.evaluateIncomingMessage({
      botId: 'cli_1',
      chatId: 'oc_1',
      message: { messageId: 'om_3', chatId: 'oc_1', msgType: 'text', text: '触发告警 3', createTimeMs: currentTime }
    });
    expect(planConcurrent).toBeUndefined();

    // 释放槽位后恢复可派发
    plan1?.releaseSlot();
    const planAfterRelease = await watchService.evaluateIncomingMessage({
      botId: 'cli_1',
      chatId: 'oc_1',
      message: { messageId: 'om_4', chatId: 'oc_1', msgType: 'text', text: '触发告警 4', createTimeMs: currentTime }
    });
    expect(planAfterRelease).toBeDefined();
    planAfterRelease?.releaseSlot();
  });
});
