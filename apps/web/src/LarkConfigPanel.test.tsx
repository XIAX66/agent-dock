import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent, LarkConfig } from './api';
import { DEFAULT_LARK_TURN_SYNC } from './lark-config-form';
import { BotAvatar } from './AgentIcon';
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
      hookTrustConfirmed: false
    }
  ]
};

vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (options: { queryKey: unknown[] }) => {
      const key = options.queryKey[0];
      if (key === 'lark-config') return { data: mockLarkConfig, isLoading: false, isError: false, error: null };
      if (key === 'system-capabilities') return { data: { workingDirectory: '/tmp', directoryPicker: false }, isLoading: false, isError: false, error: null };
      return { data: undefined, isLoading: false, isError: false, error: null };
    }
  };
});

vi.mock('./DeferredMount', () => ({
  DeferredMount: ({ children }: { children: unknown }) => children,
  DeferredSkeleton: () => null
}));

import { applySyncedBotProfileResult, LarkConfigPanel } from './LarkConfigPanel';

const agents: Agent[] = [
  { id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 600, capabilities: { pause: false, resume: true }, builtin: true, version: 'test' }
];

afterEach(() => {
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
    expect(html).toContain('data-testid="lark-add-bot-btn"');
    expect(html).toContain('data-testid="lark-config-footer"');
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
    expect(searchSettingsItems('reactionTriggerBotAppIds').some(item => item.id === 'avatar-reaction-bots' && item.fieldAnchor === 'reaction-trigger-bots')).toBe(true);
    expect(source).toContain('data-settings-field="lark-session-route"');
    expect(source).toContain('data-settings-field="lark-reaction-confirmation"');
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
});
