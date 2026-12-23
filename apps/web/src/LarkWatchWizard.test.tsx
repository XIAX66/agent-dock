import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { WatchRuleSpec, WatchRuleTestResult } from './api';
import { TooltipProvider } from './HoverTooltip';
import { LarkWatchWizard } from './LarkWatchWizard';
import { LarkWatchDialog } from './LarkWatchDialog';
import {
  buildMatchFromEditableFields,
  buildSampleMessagesForTemplate,
  computeWatchDraftDryRunFingerprint,
  DEFAULT_WATCH_PROMPT_TEMPLATE,
  extractEditableMatchFields,
  formatContextWindowBadge,
  WATCH_CONTEXT_AGE_PRESETS
} from './lark-watch-utils';
import { searchSettingsItems } from './settings/settings-registry';

const noop = () => undefined;

const sampleDraft: WatchRuleSpec = {
  name: '技术求助值班',
  description: '识别群里求助技术问题的消息',
  enabled: false,
  botId: 'cli_demo_bot',
  chatId: 'oc_demo_group',
  chatName: '研发值班群',
  match: {
    type: 'all',
    conditions: [
      { type: 'msgType', msgTypes: ['text', 'post'] },
      { type: 'keyword', keywords: ['求助', '报错', '排查'], mode: 'any' }
    ]
  },
  reply: 'thread',
  ackEmoji: 'EYES',
  correlation: 'per_thread',
  promptTemplate: DEFAULT_WATCH_PROMPT_TEMPLATE,
  contextMessages: 5,
  contextMaxAgeMinutes: 10,
  allowBots: false,
  cooldownSeconds: 60,
  maxNewCasesPerHour: 10,
  maxTurnsPerCase: 5,
  maxConcurrentWatchSessions: 5,
  presetId: 'tech_help_duty',
  source: 'wizard'
};

const sampleTestResult: WatchRuleTestResult = {
  ruleName: sampleDraft.name,
  botId: sampleDraft.botId,
  chatId: sampleDraft.chatId,
  evaluation: {
    sampleLimit: 50,
    scannedCount: 5,
    matchedCount: 1,
    cheapMatchedCount: 1,
    llmEvaluatedCount: 0,
    hitRate: 0.2,
    highHitRateWarning: false,
    llmUsed: false,
    llmConfigured: false,
    source: 'provided_messages'
  },
  contextWindowPolicy: {
    contextMessages: 5,
    contextMaxAgeMinutes: 10,
    quietGroupNoFallback: true,
    quotedParentExempt: true
  },
  injectedWindowSummary: {
    matchedWithContextCount: 1,
    zeroContextMatchedCount: 0,
    avgInjectedCount: 2,
    maxInjectedCount: 2,
    maxOldestAgeSeconds: 2700,
    quotedParentExemptCount: 1
  },
  items: [
    {
      messageId: 'om_sample_recent_2',
      chatId: 'oc_demo_group',
      senderName: '王珂',
      senderType: 'user',
      msgType: 'text',
      text: '请问启动本地服务一直报错 EADDRINUSE，求助排查',
      createTime: '1734420000000',
      createdAt: '2026-12-17T08:00:00.000Z',
      parentId: 'om_sample_old_1',
      cheapMatched: true,
      cheapReasons: ['关键词命中: 求助 / 报错'],
      matched: true,
      contextWindow: {
        limitMessages: 5,
        maxAgeMinutes: 10,
        injectedCount: 2,
        ambientInjectedCount: 1,
        quotedParentIncluded: true,
        quotedParentExempt: true,
        droppedByAgeCount: 1,
        droppedByLimitCount: 0,
        oldestInjectedAgeSeconds: 2700,
        oldestAmbientAgeSeconds: 240,
        messages: [
          {
            messageId: 'om_sample_old_1',
            senderName: '林晓',
            text: '升级 CLI 到 v0.4.13',
            ageSeconds: 2700,
            isQuotedParent: true,
            exemptFromTimeWindow: true
          },
          {
            messageId: 'om_sample_recent_1',
            senderName: '周宁',
            text: '我刚拉了最新代码',
            ageSeconds: 240
          }
        ]
      }
    }
  ]
};

function renderWithProviders(node: ReturnType<typeof createElement>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(TooltipProvider, null, node)
    )
  );
}

describe('LarkWatchWizard utils & dual-cap presets', () => {
  it('ships quick time-window presets (10m / 30m / 2h / unlimited) and formats window badges cleanly', () => {
    expect(WATCH_CONTEXT_AGE_PRESETS.map(p => p.minutes)).toEqual([10, 30, 120, undefined]);
    const L = (zh: string) => zh;
    expect(formatContextWindowBadge(5, 10, L)).toBe('最多 5 条 / 近 10 分钟');
    expect(formatContextWindowBadge(5, undefined, L)).toBe('最多 5 条 / 不限时间');
  });

  it('keeps cheap conditions first and LLM judge inside top-level all during round-trip editing', () => {
    const editable = extractEditableMatchFields(sampleDraft.match);
    expect(editable.keywordsText).toContain('求助');
    const rebuilt = buildMatchFromEditableFields({
      ...editable,
      llmEnabled: true,
      llmQuestion: '群成员是否在求助技术问题？',
      llmThreshold: 0.8
    });
    expect(rebuilt.type).toBe('all');
    if (rebuilt.type === 'all') {
      const llmNodes = rebuilt.conditions.filter(c => c.type === 'llm');
      expect(llmNodes).toHaveLength(1);
      expect(rebuilt.conditions[rebuilt.conditions.length - 1]?.type).toBe('llm');
    }
  });

  it('invalidates dry-run fingerprint when match condition or dual-cap window changes', () => {
    const fp1 = computeWatchDraftDryRunFingerprint(sampleDraft);
    const fp2 = computeWatchDraftDryRunFingerprint({ ...sampleDraft, contextMaxAgeMinutes: 30 });
    const fp3 = computeWatchDraftDryRunFingerprint({
      ...sampleDraft,
      match: { type: 'keyword', keywords: ['新词'], mode: 'any' }
    });
    expect(fp1).not.toBe(fp2);
    expect(fp1).not.toBe(fp3);

    const samples = buildSampleMessagesForTemplate('alert_triage', 'oc_demo');
    expect(samples.length).toBeGreaterThanOrEqual(4);
    expect(samples.some(m => Boolean(m.parentId))).toBe(true);
  });
});

describe('LarkWatchWizard component & mandatory dry-run guard', () => {
  it('renders Step 1 bot & target group selectors with CustomSelect (zero native <select>) and preserves testids', () => {
    const html = renderWithProviders(
      createElement(LarkWatchWizard, {
        bots: [
          {
            appId: 'cli_demo_bot',
            name: '研发值班助手',
            tabLabel: '值班',
            listening: true,
            setupComplete: true
          } as never
        ],
        llmConfigured: true,
        initialStep: 1,
        onOpenLarkSettings: noop,
        onOpenAdvancedEdit: noop,
        onSavedRule: noop
      })
    );
    expect(html).toContain('data-testid="lark-watch-bot-select"');
    expect(html).toContain('data-testid="lark-watch-chat-select"');
    expect(html).toContain('role="combobox"');
    expect(html).not.toMatch(/<select(?:\s|>)/i);
  });

  it('renders Step 2 with all 4 scenario templates, safe defaults (5 msgs / 10m), and graceful unconfigured-LLM hint', () => {
    const html = renderWithProviders(
      createElement(LarkWatchWizard, {
        bots: [],
        llmConfigured: false,
        initialStep: 2,
        initialDraft: sampleDraft,
        onOpenLarkSettings: noop,
        onOpenAdvancedEdit: noop,
        onSavedRule: noop
      })
    );
    expect(html).toContain('data-testid="lark-watch-template-alert_triage"');
    expect(html).toContain('data-testid="lark-watch-template-tech_help_duty"');
    expect(html).toContain('data-testid="lark-watch-template-keyword_duty"');
    expect(html).toContain('data-testid="lark-watch-template-meeting_notice_extract"');
    expect(html).toContain('最多 5 条 / 近 10 分钟');
    expect(html).toContain('自动降级为场景模板');
    expect(html).toContain('data-testid="lark-watch-wizard-to-advanced"');
  });

  it('blocks one-click enable in Step 3 BEFORE dry-run test runs (未试跑不能启用)', () => {
    const htmlBeforeTest = renderWithProviders(
      createElement(LarkWatchWizard, {
        bots: [],
        llmConfigured: false,
        initialStep: 3,
        initialDraft: sampleDraft,
        initialTestResult: null,
        onOpenLarkSettings: noop,
        onOpenAdvancedEdit: noop,
        onSavedRule: noop
      })
    );
    // 确认按钮必须处于 disabled，并展示明确解锁提示
    const enableBtnMatch = htmlBeforeTest.match(/<button[^>]*data-testid="lark-watch-confirm-enable"[^>]*>/);
    expect(enableBtnMatch?.[0]).toBeTruthy();
    expect(enableBtnMatch?.[0]).toContain('disabled=""');
    expect(htmlBeforeTest).toContain('data-testid="lark-watch-enable-lock-hint"');

    // 完成试跑后，确认并启用按钮解锁，同时展示评估样本与实际注入上下文窗口（含引用原消息豁免）
    const htmlAfterTest = renderWithProviders(
      createElement(LarkWatchWizard, {
        bots: [],
        llmConfigured: false,
        initialStep: 3,
        initialDraft: sampleDraft,
        initialTestResult: sampleTestResult,
        onOpenLarkSettings: noop,
        onOpenAdvancedEdit: noop,
        onSavedRule: noop
      })
    );
    const unlockedBtnMatch = htmlAfterTest.match(/<button[^>]*data-testid="lark-watch-confirm-enable"[^>]*>/);
    expect(unlockedBtnMatch?.[0]).toBeTruthy();
    expect(unlockedBtnMatch?.[0]).not.toContain('disabled=""');
    expect(htmlAfterTest).not.toContain('data-testid="lark-watch-enable-lock-hint"');
    expect(htmlAfterTest).toContain('评估样本（Dry-run 扫描范围）');
    expect(htmlAfterTest).toContain('实际注入上下文窗口');
    expect(htmlAfterTest).toContain('引用原消息豁免');
  });

  it('renders Advanced Editor Guard tab with dual-cap presets (10m / 30m / 2h / unlimited) and quiet-group no-fallback note', () => {
    const html = renderWithProviders(
      createElement(LarkWatchDialog, {
        bots: [],
        initialMode: 'advanced',
        initialAdvancedTab: 'guard',
        initialSpec: sampleDraft,
        onOpenLarkSettings: noop
      })
    );
    expect(html).toContain('data-testid="lark-watch-age-preset-10m"');
    expect(html).toContain('data-testid="lark-watch-age-preset-30m"');
    expect(html).toContain('data-testid="lark-watch-age-preset-2h"');
    expect(html).toContain('data-testid="lark-watch-age-preset-unlimited"');
    expect(html).toContain('data-testid="lark-watch-quiet-group-note"');
    expect(html).toContain('绝不回退去捞更老的历史消息');
  });

  it('indexes Smart Watch Wizard and contextMaxAgeMinutes dual-cap in settings deep search', () => {
    expect(searchSettingsItems('智能值守').some(i => i.id === 'lark-watch-wizard' && i.category === 'lark-regex')).toBe(true);
    expect(searchSettingsItems('时间窗').some(i => i.id === 'lark-watch-context-window' && i.category === 'lark-regex')).toBe(true);
    expect(searchSettingsItems('contextMaxAgeMinutes').some(i => i.id === 'lark-watch-context-window')).toBe(true);
  });
});
