import { createElement, type ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent, LarkAvatarConfigRecord, LarkConfig } from './api';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { DEFAULT_LARK_TURN_SYNC } from './lark-config-form';
import { BotAvatar } from './AgentIcon';
import { SettingsDeepLinkProvider } from './settings/settings-context';
import { searchSettingsItems } from './settings/settings-registry';

const mockLarkConfig: LarkConfig = {
  configured: true,
  listeningDisabled: false,
  bots: [
    {
      configured: true,
      appId: 'cli_sync_ui',
      authMode: 'app_secret',
      hasAppSecret: true,
      name: '小助手旧名',
      tabLabel: '小助手旧名',
      setupComplete: true,
      avatarUrl: 'https://example.com/bot-old.png',
      defaultAgentId: 'codex',
      preInjectPrompt: '',
      listening: true,
      activeListening: true,
      groupToolsEnabled: false,
      groupToolsAllowSend: false,
      groupSessionScope: 'chat',
      pushIntervalMs: 1000,
      traceLimit: 50,
      hideTraceOnComplete: true,
      quietReply: false,
      mentionOnProgressCard: false,
      queuedSteerMode: 'interrupt',
      queuedSteerFallbackToInterrupt: false,
      turnSync: DEFAULT_LARK_TURN_SYNC,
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
      reactionTrigger: {
        enabled: true,
        emojis: ['OK', 'DONE'],
        route: 'main',
        replyEnabled: true,
        replyMode: 'reply',
        ignoreBots: true,
        targetScope: 'all_messages',
        directed: true,
        multiBotMode: 'ask',
        sessionScope: 'chat'
      }
    },
    {
      configured: true,
      appId: 'cli_second_bot',
      authMode: 'app_secret',
      hasAppSecret: true,
      name: '研发助手',
      tabLabel: '研发助手',
      setupComplete: true,
      defaultAgentId: 'codex',
      preInjectPrompt: '',
      listening: false,
      activeListening: false,
      reactionResponseEnabled: false,
      groupToolsEnabled: false,
      groupToolsAllowSend: false,
      groupSessionScope: 'chat',
      pushIntervalMs: 1000,
      traceLimit: 50,
      hideTraceOnComplete: true,
      quietReply: false,
      mentionOnProgressCard: false,
      queuedSteerMode: 'interrupt',
      queuedSteerFallbackToInterrupt: false,
      turnSync: DEFAULT_LARK_TURN_SYNC,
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
      reactionTrigger: {
        enabled: false,
        emojis: ['HEART'],
        route: 'independent',
        replyEnabled: false,
        replyMode: 'thread',
        ignoreBots: true,
        targetScope: 'own_bot_messages',
        directed: true,
        multiBotMode: 'first',
        sessionScope: 'thread'
      }
    }
  ]
};

const mockAvatarConfig: LarkAvatarConfigRecord = {
  id: 'avatar_mock',
  state: 'disconnected',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: {
    region: 'feishu',
    triggerPrefix: '/ai',
    contextMessages: 10,
    contextScope: 'anchor',
    replyInTopic: true,
    replyMode: 'direct',
    replyForwardMode: 'final_only',
    emojiReactions: false,
    messageRoute: 'avatar',
    reactionTriggerEnabled: true,
    reactionTriggerEmoji: 'OK',
    reactionTriggerEmojis: ['OK', 'DONE'],
    reactionTriggerRoute: 'main',
    reactionTriggerIgnoreBots: true,
    reactionTriggerBotAppIds: ['cli_sync_ui'],
    reactionTriggerTargetScope: 'all_messages',
    reactionTriggerDirected: true,
    reactionTriggerMultiBotMode: 'ask',
    reactionSessionScope: 'chat',
    reactionReplyEnabled: true,
    reactionReplyMode: 'reply',
    replySignature: '',
    agentTimeoutSeconds: 7200,
    listening: true,
    listenChats: [],
    allowedSenders: [],
    agentId: 'codex',
    model: '',
    reasoningEffort: '',
    workspace: ''
  }
};

let activeMockLarkConfig: LarkConfig = mockLarkConfig;
let activeMockListenerDisabled = false;
let activeMockListenerDisabledSource: LarkConfig['listeningDisabledSource'];

vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (options: { queryKey: unknown[] }) => {
      const key = options.queryKey[0];
      if (key === 'lark-config') return { data: activeMockLarkConfig, isLoading: false, isPending: false, isError: false, error: null };
      if (key === 'lark-avatar-config') return { data: mockAvatarConfig, isLoading: false, isPending: false, isError: false, error: null };
      if (key === 'lark-avatar-reaction-diagnostics') {
        return {
          data: {
            triggers: [],
            avatarReady: false,
            avatarState: 'disconnected',
            source: {
              botConfigured: true,
              botEnabled: 1,
              botAppIds: ['cli_sync_ui'],
              listenerActive: !activeMockListenerDisabled,
              activeAppIds: activeMockListenerDisabled ? [] : ['cli_sync_ui'],
              listenerDisabled: activeMockListenerDisabled,
              ...(activeMockListenerDisabledSource ? { listenerDisabledSource: activeMockListenerDisabledSource } : {}),
              boundBotAppIds: ['cli_sync_ui'],
              bindingState: 'bound_ready',
              bots: [
                {
                  appId: 'cli_sync_ui',
                  name: '小助手旧名',
                  listening: true,
                  activeListening: true,
                  reactionResponseEnabled: true,
                  bound: true,
                  chatCount: 3,
                  wsState: 'online',
                  permissionState: 'ready',
                  reactionTriggerEnabled: true,
                  reactionTriggerEmojis: ['OK', 'DONE'],
                  reactionTriggerRoute: 'main',
                  reactionReplyEnabled: true
                },
                {
                  appId: 'cli_second_bot',
                  name: '研发助手',
                  listening: false,
                  activeListening: false,
                  reactionResponseEnabled: false,
                  bound: false,
                  chatCount: 0,
                  wsState: 'offline',
                  permissionState: 'unknown',
                  reactionTriggerEnabled: false,
                  reactionTriggerEmojis: ['HEART'],
                  reactionTriggerRoute: 'independent',
                  reactionReplyEnabled: false
                }
              ]
            }
          },
          isLoading: false,
          isPending: false,
          isError: false,
          error: null,
          refetch: vi.fn()
        };
      }
      if (key === 'system-capabilities') return { data: { workingDirectory: '/tmp', directoryPicker: false }, isLoading: false, isPending: false, isError: false, error: null };
      return { data: undefined, isLoading: false, isPending: false, isError: false, error: null };
    }
  };
});

vi.mock('./DeferredMount', () => ({
  DeferredMount: ({ children }: { children: unknown }) => children,
  DeferredSkeleton: () => null
}));

import { applySyncedBotProfileResult, LarkConfigPanel } from './LarkConfigPanel';
import { LarkListenerPipelinePanel } from './LarkListenerPipelinePanel';
import {
  LarkReactionTriggerPanel,
  buildLarkBotReactionTriggerPayload,
  buildLarkReactionTriggerSavePayload,
  selectDefaultReactionTriggerBotAppId
} from './LarkReactionTriggerPanel';

const agents: Agent[] = [
  { id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true, version: 'test' }
];

afterEach(() => {
  activeMockLarkConfig = mockLarkConfig;
  activeMockListenerDisabled = false;
  activeMockListenerDisabledSource = undefined;
  vi.unstubAllGlobals();
});

describe('LarkConfigPanel profile sync UI', () => {
  it('renders bot avatar, name, and the sync avatar & name button for a configured bot', () => {
    vi.stubGlobal('document', { body: {} });
    const queryClient = new QueryClient();
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(LarkConfigPanel, { agents, onClose: () => undefined, embedded: true })
      )
    );

    expect(html).toContain('data-testid="lark-bot-sync-profile"');
    expect(html).toContain('同步头像与昵称');
    expect(html).toContain('小助手旧名');
    expect(html).toContain('cli_sync_ui');
    expect(html).toContain('https://example.com/bot-old.png');
    // 顶部链路条 + Step 1 渐进式披露折叠区 + 既有关键 data-testid 零回归
    expect(html).toContain('data-testid="settings-pipeline-strip"');
    expect(html).toContain('data-testid="lark-bot-switcher"');
    expect(html).toContain('data-testid="lark-reaction-trigger-tab"');
    expect(html).toContain('data-testid="lark-add-bot-btn"');
    expect(html).toContain('data-testid="lark-config-footer"');
    expect(html).not.toContain('data-testid="lark-reaction-footer"');
    expect(html).toContain('data-settings-disclosure="lark-access-advanced"');
    expect(html).toContain('data-settings-disclosure="lark-display-advanced"');
    expect(html).toContain('data-settings-disclosure="lark-superagent-advanced"');
    expect(html).toContain('data-settings-disclosure="lark-auth-domain-advanced"');
    expect(html).toContain('SuperAgent 编排模式与输出可见性');
  });

  it('closes BUG-01 & BUG-05: dirty guard, cross-step blocker reason/jump, traceLimit validation, partial save recovery, and Hook tooltip', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(dir, 'LarkConfigPanel.tsx'), 'utf8');
    // BUG-01: 接入全站脏状态拦截与切 Bot 守卫
    expect(source).toContain("useSettingsDirtyGuard('lark-config'");
    expect(source).toContain('confirmBeforeSwitch(');
    // BUG-05: 显式 disabledReason + 跨 Step 跳转 + traceLimit 正整数校验 + 两阶段部分成功提示 + Hook 置灰提示
    expect(source).toContain('data-testid="lark-save-disabled-reason"');
    expect(source).toContain('data-testid="lark-save-blocker-jump-btn"');
    expect(source).toContain('data-testid="lark-trace-limit-error"');
    expect(source).toContain('data-testid="lark-hook-disabled-hint"');
    expect(source).toContain('catch (stage2Err)');
    expect(source).toContain('groupId="lark-superagent-advanced"');
    expect(source).toContain('data-testid="lark-superagent-settings"');
    expect(source).toContain('groupId="lark-agent-advanced"');
    expect(source).toContain('groupId="lark-gate-advanced"');

    // 深搜索索引应能直达飞书 SuperAgent、表情确认与统一会话路由、以及分身绑定机器人
    const hits = searchSettingsItems('superagent');
    const superagentHit = hits.find(item => item.id === 'lark-bot-superagent');
    expect(superagentHit).toBeDefined();
    expect(superagentHit?.category).toBe('lark');
    expect(superagentHit?.step).toBe(1);
    expect(superagentHit?.expandAdvancedGroup).toBe('lark-superagent-advanced');
    expect(superagentHit?.fieldAnchor).toBe('lark-superagent-settings');

    expect(searchSettingsItems('sessionRoute').some(item => item.id === 'lark-bot-group-session-scope' && item.fieldAnchor === 'lark-session-route')).toBe(true);
    expect(searchSettingsItems('reactionConfirmation').some(item => item.id === 'lark-bot-reaction-confirmation' && item.expandAdvancedGroup === 'lark-display-advanced')).toBe(true);
    expect(
      searchSettingsItems('reactionTriggerBotAppIds').some(
        item =>
          item.id === 'lark-reaction-bots' &&
          item.category === 'lark' &&
          item.subTab === 'reaction-trigger' &&
          item.fieldAnchor === 'reaction-trigger-bots'
      )
    ).toBe(true);
    expect(source).toContain('data-settings-field="lark-session-route"');
    expect(source).toContain('data-settings-field="lark-reaction-confirmation"');
    expect(source).toContain('data-testid="lark-jump-reaction-trigger-btn"');
  });

  it('renders the bot-dimension Emoji Trigger panel without shared policy copy, with Feishu /reaction tip, Apply All, and zero CJK leaks in en-US (#159)', () => {
    vi.stubGlobal('document', { body: {} });
    const queryClient = new QueryClient();
    const renderReactionView = (locale: 'zh-CN' | 'en-US') =>
      renderToStaticMarkup(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale={locale}>
            <TooltipProvider>
              <SettingsDeepLinkProvider
                activeCategory="lark"
                deepLink={{ category: 'lark', subTab: 'reaction-trigger', fieldAnchor: 'reaction-trigger-enabled', nonce: 1 }}
                navigateDeep={() => undefined}
              >
                <LarkConfigPanel agents={agents} onClose={() => undefined} embedded/>
              </SettingsDeepLinkProvider>
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>
      );

    const zhHtml = renderReactionView('zh-CN');
    expect(zhHtml).toContain('data-testid="lark-reaction-trigger-panel"');
    expect(zhHtml).toContain('data-testid="lark-listener-pipeline-tab"');
    expect(zhHtml).toContain('data-testid="lark-reaction-bot-selector"');
    expect(zhHtml).toContain('data-testid="lark-reaction-bot-tab-cli_sync_ui"');
    expect(zhHtml).toContain('data-testid="lark-reaction-bot-tab-cli_second_bot"');
    expect(zhHtml).toContain('data-testid="lark-reaction-core-card"');
    expect(zhHtml).toContain('data-testid="lark-reaction-footer"');
    expect(zhHtml).toContain('data-testid="lark-reaction-save-btn"');
    expect(zhHtml).toContain('data-testid="lark-reaction-apply-all-btn"');
    expect(zhHtml).toContain('data-testid="lark-reaction-feishu-command-tip"');
    expect(zhHtml).toContain('/reaction');
    expect(zhHtml).not.toContain('data-testid="lark-config-footer"');
    expect(zhHtml).toContain('data-settings-field="reaction-trigger-enabled"');
    expect(zhHtml).toContain('data-settings-field="reaction-trigger-emoji"');
    expect(zhHtml).toContain('data-settings-field="reaction-trigger-route"');
    expect(zhHtml).toContain('data-testid="reaction-emoji-multi-picker"');
    expect(zhHtml).toContain('data-testid="reaction-emoji-chip-OK"');
    expect(zhHtml).toContain('data-testid="reaction-emoji-chip-DONE"');
    expect(zhHtml).toContain('data-settings-field="reaction-reply-enabled"');
    expect(zhHtml).toContain('data-settings-disclosure="reaction-trigger-advanced"');
    expect(zhHtml).toContain('机器人独立规则');
    expect(zhHtml).not.toContain('全局共享策略');
    expect(zhHtml).not.toContain('绑定监听机器人');
    expect(zhHtml).not.toContain('<select');

    const enHtml = renderReactionView('en-US');
    expect(enHtml).toContain('data-testid="lark-reaction-trigger-panel"');
    expect(enHtml).toContain('data-testid="lark-reaction-bot-selector"');
    expect(enHtml).toContain('data-testid="reaction-emoji-chip-OK"');
    expect(enHtml).toContain('data-testid="reaction-emoji-chip-DONE"');
    expect(enHtml).toContain('Per-Bot Rule');
    expect(enHtml).toContain('Save Rules');
    expect(enHtml).toContain('Apply to All Bots');
    expect(enHtml).toContain('/emoji-trigger');
    expect(enHtml).not.toContain('Shared Policy');
    expect(enHtml).not.toContain('<select');
    const withoutMockBotName = enHtml
      .replaceAll('小助手旧名', '')
      .replaceAll('研发助手', '')
      .replaceAll('小A同学', '');
    expect(/[\u4e00-\u9fff]/.test(withoutMockBotName)).toBe(false);
  });

  it('renders the dedicated Listener Pipeline panel per bot with WS state, permissions, recover button, zero native select, and zero CJK in en-US (#159)', () => {
    vi.stubGlobal('document', { body: {} });
    const queryClient = new QueryClient();
    const renderPipelineView = (locale: 'zh-CN' | 'en-US') =>
      renderToStaticMarkup(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale={locale}>
            <TooltipProvider>
              <SettingsDeepLinkProvider
                activeCategory="lark"
                deepLink={{ category: 'lark', subTab: 'listener-pipeline', fieldAnchor: 'lark-listener-pipeline', nonce: 2 }}
                navigateDeep={() => undefined}
              >
                <LarkConfigPanel agents={agents} onClose={() => undefined} embedded/>
              </SettingsDeepLinkProvider>
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>
      );

    const zhHtml = renderPipelineView('zh-CN');
    expect(zhHtml).toContain('data-testid="lark-listener-pipeline-panel"');
    expect(zhHtml).toContain('data-testid="lark-listener-bot-card-cli_sync_ui"');
    expect(zhHtml).toContain('data-testid="lark-listener-bot-card-cli_second_bot"');
    expect(zhHtml).toContain('data-testid="lark-listener-recover-cli_second_bot"');
    expect(zhHtml).toContain('data-testid="lark-listener-open-rules-cli_sync_ui"');
    expect(zhHtml).toContain('data-testid="lark-listener-reauth-cli_sync_ui"');
    expect(zhHtml).toContain('data-testid="lark-listener-recent-events"');
    expect(zhHtml).toContain('WS 在线');
    expect(zhHtml).toContain('未监听');
    expect(zhHtml).toContain('一键恢复监听与表情回应');
    expect(zhHtml).not.toContain('data-testid="lark-config-footer"');
    expect(zhHtml).not.toContain('<select');

    const enHtml = renderPipelineView('en-US');
    expect(enHtml).toContain('data-testid="lark-listener-pipeline-panel"');
    expect(enHtml).toContain('WS Online');
    expect(enHtml).toContain('Restore Listener');
    expect(enHtml).not.toContain('<select');
    const withoutMockBotName = enHtml
      .replaceAll('小助手旧名', '')
      .replaceAll('研发助手', '')
      .replaceAll('小A同学', '');
    expect(/[\u4e00-\u9fff]/.test(withoutMockBotName)).toBe(false);
  });

  it('builds lossless per-bot reaction trigger payload (#159)', () => {
    const payload = buildLarkBotReactionTriggerPayload({
      enabled: true,
      emojis: ['❤️', 'OK', 'HEART', 'Custom_Emoji'],
      route: 'ask',
      replyEnabled: true,
      replyMode: 'thread',
      ignoreBots: false,
      targetScope: 'own_bot_messages',
      directed: false,
      multiBotMode: 'first',
      sessionScope: 'message'
    });
    expect(payload).toEqual({
      enabled: true,
      emojis: ['HEART', 'OK', 'Custom_Emoji'],
      route: 'ask',
      replyEnabled: true,
      replyMode: 'thread',
      ignoreBots: false,
      targetScope: 'own_bot_messages',
      directed: false,
      multiBotMode: 'first',
      sessionScope: 'message'
    });
  });

  it('builds lossless multi-select save payload with legacy reactionTriggerEmoji compatibility in LarkReactionTriggerPanel (#143 + #148)', () => {
    const payload = buildLarkReactionTriggerSavePayload({
      reactionTriggerEnabled: true,
      reactionTriggerEmojis: ['👌', ':done:', 'OK', 'Legacy_Custom'],
      reactionTriggerRoute: 'independent',
      reactionTriggerIgnoreBots: true,
      reactionTriggerBotAppIds: ['cli_sync_ui'],
      reactionTriggerTargetScope: 'all_messages',
      reactionTriggerDirected: true,
      reactionTriggerMultiBotMode: 'ask',
      reactionSessionScope: 'chat',
      reactionReplyEnabled: true,
      reactionReplyMode: 'reply'
    });
    expect(payload.reactionTriggerEmojis).toEqual(['OK', 'DONE', 'Legacy_Custom']);
    expect(payload.reactionTriggerEmoji).toBe('OK');
    expect(payload.reactionTriggerBotAppIds).toEqual(['cli_sync_ui']);

    const emptyPayload = buildLarkReactionTriggerSavePayload({
      reactionTriggerEnabled: false,
      reactionTriggerEmojis: [],
      reactionTriggerRoute: 'main',
      reactionTriggerIgnoreBots: true,
      reactionTriggerBotAppIds: [],
      reactionTriggerTargetScope: 'all_messages',
      reactionTriggerDirected: true,
      reactionTriggerMultiBotMode: 'ask',
      reactionSessionScope: 'chat',
      reactionReplyEnabled: false,
      reactionReplyMode: 'reply'
    });
    expect(emptyPayload.reactionTriggerEmojis).toEqual([]);
    expect(emptyPayload.reactionTriggerEmoji).toBe('');
  });

  it('renders BotAvatar img with the provided avatar url', () => {
    const html = renderToStaticMarkup(createElement(BotAvatar, { url: 'https://example.com/bot-new.png', size: 20 }));
    expect(html).toContain('src="https://example.com/bot-new.png"');
  });

  it('skips overwriting name and banner when user switched bot tabs while profile sync was in flight (#108)', () => {
    const setName = vi.fn();
    const setSavedBanner = vi.fn();

    // User switched to Bot B while Bot A's sync was in flight
    const appliedWhenSwitched = applySyncedBotProfileResult({
      activeAppId: 'cli_bot_b',
      targetAppId: 'cli_bot_a',
      appName: 'Bot A Synced Name',
      bannerText: 'Synced Bot A',
      setName,
      setSavedBanner
    });
    expect(appliedWhenSwitched).toBe(false);
    expect(setName).not.toHaveBeenCalled();
    expect(setSavedBanner).not.toHaveBeenCalled();

    // User is still on Bot A when Bot A's sync resolves
    const appliedWhenMatching = applySyncedBotProfileResult({
      activeAppId: 'cli_bot_a',
      targetAppId: 'cli_bot_a',
      appName: 'Bot A Synced Name',
      bannerText: 'Synced Bot A',
      setName,
      setSavedBanner
    });
    expect(appliedWhenMatching).toBe(true);
    expect(setName).toHaveBeenCalledWith('Bot A Synced Name');
    expect(setSavedBanner).toHaveBeenCalledWith('Synced Bot A');
  });

  it('documents group collaboration tool benefits and unchanged allowlist permissions next to the toggles (#145)', () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'LarkConfigPanel.tsx'), 'utf8');
    expect(source).toContain('data-testid="lark-group-tools-benefits"');
    expect(source).toContain('读群上下文');
    expect(source).toContain('多 Agent 协作');
    expect(source).toContain('减少搬运');
    expect(source).toContain('权限不变');
    expect(source).toContain('Read group context');
    expect(source).toContain('Multi-Agent collaboration');
    expect(source).toContain('Less context switching');
    expect(source).toContain('Permissions unchanged');
  });

  it('renders groupMainReplyMode segmented control in Step 2 with zh/en i18n, zero CJK leaks in en-US, zero native <select>, and settings search index (#165)', () => {
    vi.stubGlobal('document', { body: {} });
    const queryClient = new QueryClient();
    const renderStep2 = (locale: 'zh-CN' | 'en-US') =>
      renderToStaticMarkup(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale={locale}>
            <TooltipProvider>
              <SettingsDeepLinkProvider
                activeCategory="lark"
                deepLink={{ category: 'lark', step: 2, fieldAnchor: 'group-main-reply-mode', nonce: 1 }}
                navigateDeep={() => undefined}
              >
                <LarkConfigPanel agents={agents} onClose={() => undefined} embedded/>
              </SettingsDeepLinkProvider>
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>
      );

    const zhHtml = renderStep2('zh-CN');
    expect(zhHtml).toContain('data-testid="lark-group-main-reply-mode"');
    expect(zhHtml).toContain('data-settings-field="group-main-reply-mode"');
    expect(zhHtml).toContain('群主对话流 @ 触发回复方式');
    expect(zhHtml).toContain('直接回复主流');
    expect(zhHtml).toContain('自动新建话题');
    expect(zhHtml).not.toContain('<select');

    const enHtml = renderStep2('en-US');
    expect(enHtml).toContain('data-testid="lark-group-main-reply-mode"');
    expect(enHtml).toContain('Group Main-Stream @Mention Reply');
    expect(enHtml).toContain('Direct Reply');
    expect(enHtml).toContain('Auto-New Thread');
    expect(enHtml).not.toContain('<select');
    // Extract the groupMainReplyMode section and verify zero CJK leaks in en-US
    const fieldStart = enHtml.indexOf('data-testid="lark-group-main-reply-mode"');
    const fieldEnd = enHtml.indexOf('data-settings-field="lark-gate-config"', fieldStart);
    expect(fieldStart).toBeGreaterThan(-1);
    expect(fieldEnd).toBeGreaterThan(fieldStart);
    const enFieldSlice = enHtml.slice(fieldStart, fieldEnd);
    expect(enFieldSlice).not.toMatch(/[\u4e00-\u9fff]/);

    // Deep search hits the new field on Step 2
    const hits = searchSettingsItems('groupMainReplyMode');
    expect(hits.some(item => item.id === 'lark-bot-group-main-reply-mode' && item.step === 2 && item.fieldAnchor === 'group-main-reply-mode')).toBe(true);
    expect(searchSettingsItems('自动新建话题').some(item => item.id === 'lark-bot-group-main-reply-mode')).toBe(true);
  });

  it('renders accurate env / cli / both / fallback listening-disabled copy across LarkConfigPanel, LarkListenerPipelinePanel, and LarkReactionTriggerPanel in zh-CN & en-US (#173)', () => {
    vi.stubGlobal('document', { body: {} });
    const sources: Array<LarkConfig['listeningDisabledSource']> = ['env', 'cli', 'both', undefined];

    for (const source of sources) {
      const disabledConfig: LarkConfig = {
        ...mockLarkConfig,
        listeningDisabled: true,
        ...(source ? { listeningDisabledSource: source } : {})
      };
      activeMockLarkConfig = disabledConfig;
      activeMockListenerDisabled = true;
      activeMockListenerDisabledSource = source;

      for (const locale of ['zh-CN', 'en-US'] as const) {
        const queryClient = new QueryClient();
        const wrap = (node: ReactNode) =>
          renderToStaticMarkup(
            <QueryClientProvider client={queryClient}>
              <I18nProvider locale={locale}>
                <TooltipProvider>
                  <SettingsDeepLinkProvider activeCategory="lark" deepLink={null} navigateDeep={() => undefined}>
                    {node}
                  </SettingsDeepLinkProvider>
                </TooltipProvider>
              </I18nProvider>
            </QueryClientProvider>
          );

        const configHtml = wrap(<LarkConfigPanel agents={agents} onClose={() => undefined} embedded/>);
        const pipelineHtml = wrap(
          <LarkListenerPipelinePanel
            larkConfig={disabledConfig}
            embedded
            onOpenBot={() => undefined}
            onOpenReactionTrigger={() => undefined}
          />
        );
        const triggerHtml = wrap(
          <LarkReactionTriggerPanel
            larkConfig={disabledConfig}
            embedded
            onClose={() => undefined}
            onOpenBot={() => undefined}
          />
        );

        for (const html of [configHtml, pipelineHtml, triggerHtml]) {
          expect(html).not.toContain('<select');
          if (source === 'env') {
            expect(html).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
            expect(html).not.toContain('--no-lark-listen');
          } else if (source === 'cli') {
            expect(html).toContain('--no-lark-listen');
            expect(html).not.toContain('AGENTDOCK_DISABLE_LARK_LISTENER');
          } else {
            expect(html).toContain('--no-lark-listen');
            expect(html).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
          }
        }

        if (locale === 'en-US') {
          const bannerStart = pipelineHtml.indexOf('data-testid="lark-listener-disabled-banner"');
          expect(bannerStart).toBeGreaterThan(-1);
          const bannerEnd = pipelineHtml.indexOf('</div>', bannerStart + 40);
          expect(pipelineHtml.slice(bannerStart, bannerEnd)).not.toMatch(/[\u4e00-\u9fff]/);

          const warnStart = triggerHtml.indexOf('data-testid="lark-reaction-bot-warning"');
          expect(warnStart).toBeGreaterThan(-1);
          const warnEnd = triggerHtml.indexOf('</div>', warnStart + 40);
          expect(triggerHtml.slice(warnStart, warnEnd)).not.toMatch(/[\u4e00-\u9fff]/);
        }
      }
    }
  });

  it('renders decoupled arrival ack emoji setting pre-selected to concrete OnIt (zero virtual default, zero native select, zero CJK leak in en-US)', () => {
    vi.stubGlobal('document', { body: {} });
    const queryClient = new QueryClient();
    const renderDisplay = (locale: 'zh-CN' | 'en-US') =>
      renderToStaticMarkup(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale={locale}>
            <TooltipProvider>
              <SettingsDeepLinkProvider
                activeCategory="lark"
                deepLink={{ category: 'lark', step: 1, expandAdvancedGroup: 'lark-display-advanced', fieldAnchor: 'lark-ack-reaction', nonce: 3 }}
                navigateDeep={() => undefined}
              >
                <LarkConfigPanel agents={agents} onClose={() => undefined} embedded/>
              </SettingsDeepLinkProvider>
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>
      );

    const zhHtml = renderDisplay('zh-CN');
    expect(zhHtml).toContain('data-settings-field="lark-ack-reaction"');
    expect(zhHtml).toContain('data-testid="lark-ack-reaction-enabled-switch"');
    expect(zhHtml).toContain('data-testid="lark-ack-reaction-emoji-picker"');
    expect(zhHtml).toContain('在办了 / 收到');
    expect(zhHtml).toContain('OnIt');
    expect(zhHtml).not.toContain('跟随默认');
    expect(zhHtml).not.toContain('默认 (OnIt)');
    expect(zhHtml).not.toContain('<select');

    const enHtml = renderDisplay('en-US');
    const ackStart = enHtml.indexOf('data-settings-field="lark-ack-reaction"');
    const ackEnd = enHtml.indexOf('data-settings-field="lark-reaction-confirmation"', ackStart);
    expect(ackStart).toBeGreaterThan(-1);
    expect(ackEnd).toBeGreaterThan(ackStart);
    const ackSlice = enHtml.slice(ackStart, ackEnd);
    expect(ackSlice).toContain('Auto-React on Message Arrival');
    expect(ackSlice).toContain('Arrival Ack Emoji');
    expect(ackSlice).toContain('On it');
    expect(ackSlice).toContain('OnIt');
    expect(ackSlice).not.toContain('Follow Default');
    expect(ackSlice).not.toContain('<select');
    expect(ackSlice).not.toMatch(/[\u4e00-\u9fff]/);

    expect(searchSettingsItems('OnIt').some(item => item.id === 'lark-bot-ack-reaction' && item.fieldAnchor === 'lark-ack-reaction')).toBe(true);
    expect(searchSettingsItems('ackReactionEmoji').some(item => item.id === 'lark-bot-ack-reaction')).toBe(true);
  });

  it('selects configured or non-empty-emoji bot before blank bots[0] when all reaction triggers are off (#159)', () => {
    const baseTrigger = {
      enabled: false,
      emojis: [] as string[],
      route: 'main' as const,
      replyEnabled: false,
      replyMode: 'reply' as const,
      ignoreBots: true,
      targetScope: 'all_messages' as const,
      directed: true,
      multiBotMode: 'ask' as const,
      sessionScope: 'chat' as const
    };
    const blankBot = {
      ...mockLarkConfig.bots[1]!,
      appId: 'cli_blank',
      name: '空白机器人',
      tabLabel: '空白机器人',
      reactionTriggerConfigured: false,
      reactionTrigger: { ...baseTrigger, emojis: [] }
    };
    const configuredEmptyBot = {
      ...mockLarkConfig.bots[1]!,
      appId: 'cli_configured_empty',
      name: '已迁移空机器人',
      tabLabel: '已迁移空机器人',
      reactionTriggerConfigured: true,
      reactionTrigger: { ...baseTrigger, emojis: [] }
    };
    const configuredWithEmojiBot = {
      ...mockLarkConfig.bots[1]!,
      appId: 'cli_has_onit',
      name: '已配 OnIt 机器人',
      tabLabel: '已配 OnIt 机器人',
      reactionTriggerConfigured: true,
      reactionTrigger: { ...baseTrigger, enabled: false, emojis: ['OnIt'] }
    };
    const enabledBot = {
      ...mockLarkConfig.bots[0]!,
      appId: 'cli_enabled',
      name: '已启用机器人',
      tabLabel: '已启用机器人',
      reactionTriggerConfigured: true,
      reactionTrigger: { ...baseTrigger, enabled: true, emojis: ['OK'] }
    };

    // Priority: initialAppId > deepLink > enabled > non-empty emojis > reactionTriggerConfigured > bots[0]
    expect(selectDefaultReactionTriggerBotAppId([blankBot, configuredWithEmojiBot, enabledBot], { initialAppId: 'cli_blank' })).toBe('cli_blank');
    expect(selectDefaultReactionTriggerBotAppId([blankBot, configuredWithEmojiBot, enabledBot], { deepLinkItemId: 'cli_has_onit' })).toBe('cli_has_onit');
    expect(selectDefaultReactionTriggerBotAppId([blankBot, configuredWithEmojiBot, enabledBot])).toBe('cli_enabled');
    expect(selectDefaultReactionTriggerBotAppId([blankBot, configuredEmptyBot, configuredWithEmojiBot])).toBe('cli_has_onit');
    expect(selectDefaultReactionTriggerBotAppId([blankBot, configuredEmptyBot])).toBe('cli_configured_empty');
    expect(selectDefaultReactionTriggerBotAppId([blankBot])).toBe('cli_blank');

    // Render LarkReactionTriggerPanel directly when all bots are disabled: must highlight configured bot and display OnIt chip
    vi.stubGlobal('document', { body: {} });
    const queryClient = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <I18nProvider locale="zh-CN">
          <TooltipProvider>
            <LarkReactionTriggerPanel
              larkConfig={{ configured: true, listeningDisabled: false, bots: [blankBot, configuredWithEmojiBot] }}
              embedded
              onClose={() => undefined}
              onOpenBot={() => undefined}
            />
          </TooltipProvider>
        </I18nProvider>
      </QueryClientProvider>
    );
    expect(html).toContain('data-testid="reaction-emoji-chip-OnIt"');
    expect(html).toContain('已配 OnIt 机器人 · 表情触发任务');

    // LarkConfigPanel must not force selectedAppId (bots[0]) into LarkReactionTriggerPanel when entering via top-level tab
    const panelSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'LarkConfigPanel.tsx'), 'utf8');
    expect(panelSource).toContain('initialAppId={reactionTargetAppId}');
    expect(panelSource).not.toContain('initialAppId={reactionTargetAppId ?? selectedAppId}');
  });
});
