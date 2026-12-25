import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_THEMES } from '@agent-dock/agent-dock-shared';
import type { ThemeMode } from '../theme';
import type { PwaInstallSnapshot } from '../pwa-install';
import { resolvePwaInstallSnapshot } from '../pwa-install';

const chromeDesktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const electronDefaultUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) AgentDock/0.3.29 Chrome/134.0.0.0 Electron/45.3.0 Safari/537.36';

let mockedMode: ThemeMode = 'system';
let mockedDesktopUpdateApi: unknown = undefined;
let mockedPwaSnapshot: PwaInstallSnapshot = resolvePwaInstallSnapshot({
  hasElectronDesktop: false,
  standalone: false,
  userAgent: chromeDesktopUa,
  hasDeferredPrompt: true
});

const queryValues = new Map<string, unknown>([
  ['autostart', { supported: true, enabled: true, plistPath: '/Users/me/Library/LaunchAgents/dev.agentdock.plist' }],
  ['keep-awake', { supported: true, enabled: true, keepDisplay: false }]
]);

vi.mock('../theme', () => ({
  useThemeMode: () => mockedMode,
  useResolvedTheme: () => (mockedMode === 'dark' ? 'dark' : 'light'),
  useActiveTheme: () => (mockedMode === 'dark' ? BUILTIN_THEMES[1]! : BUILTIN_THEMES[0]!),
  useThemesState: () => ({
    themes: BUILTIN_THEMES,
    preferences: {
      modePreference: mockedMode,
      activeThemeId: BUILTIN_THEMES[0]!.id,
      activeLightThemeId: BUILTIN_THEMES[0]!.id,
      activeDarkThemeId: BUILTIN_THEMES[1]!.id
    },
    activeTheme: mockedMode === 'dark' ? BUILTIN_THEMES[1]! : BUILTIN_THEMES[0]!,
    previewTheme: null
  }),
  setThemeMode: (mode: ThemeMode) => { mockedMode = mode; }
}));

vi.mock('../DeferredMount', () => ({
  DeferredMount: ({ children }: { children: unknown }) => children,
  DeferredSkeleton: () => null
}));

vi.mock('../useModalFocusTrap', () => ({
  useModalFocusTrap: () => undefined
}));

vi.mock('../desktop-update', async importOriginal => ({
  ...(await importOriginal<typeof import('../desktop-update')>()),
  desktopUpdateApi: () => mockedDesktopUpdateApi,
  useDesktopUpdate: () => ({
    api: mockedDesktopUpdateApi,
    state: undefined,
    installing: false,
    check: vi.fn(),
    download: vi.fn(),
    install: vi.fn()
  })
}));

vi.mock('../pwa-install', async importOriginal => ({
  ...(await importOriginal<typeof import('../pwa-install')>()),
  usePwaInstall: () => mockedPwaSnapshot
}));

vi.mock('../SelfUpdateNotice', () => ({
  SelfUpdateNotice: () => createElement('div', { 'data-testid': 'mock-self-update' }, 'AgentDock 0.3.29'),
  SelfUpdateWatcher: () => null
}));

vi.mock('../LlmEndpointPanel', () => ({
  LlmEndpointPanel: ({ flat }: { flat?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-llm-panel', 'data-flat': String(Boolean(flat)) }, '模型端点与 AI 文本辅助')
}));
vi.mock('../SideChatConfigPanel', () => ({
  SideChatConfigPanel: ({ flat }: { flat?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-side-chat-panel', 'data-flat': String(Boolean(flat)) }, '侧边对话设置')
}));
vi.mock('../output-plugins/OutputPluginsCenterPanel', () => ({
  OutputPluginsCenterPanel: ({ flat }: { flat?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-output-plugins-panel', 'data-flat': String(Boolean(flat)) }, '全局交互插件中心')
}));
vi.mock('../LarkConfigPanel', () => ({
  LarkConfigPanel: () => createElement('div', { 'data-testid': 'mock-lark-bots-panel' }, '飞书机器人面板')
}));
vi.mock('../LarkRegexTriggerDialog', () => ({
  LarkRegexTriggerDialog: () => createElement('div', { 'data-testid': 'mock-lark-regex-panel' }, '群聊正则唤起面板')
}));
vi.mock('../LarkAvatarPanel', () => ({
  LarkAvatarPanel: () => createElement('div', { 'data-testid': 'mock-lark-avatar-panel' }, 'AI 飞书替身面板')
}));
vi.mock('../NotificationSettingsDialog', () => ({
  NotificationSettingsDialog: ({ flat }: { flat?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-notifications-panel', 'data-flat': String(Boolean(flat)) }, '通知渠道面板')
}));
vi.mock('../ScheduleDialog', () => ({
  ScheduleDialog: () => createElement('div', { 'data-testid': 'mock-schedule-panel' }, '定时任务面板')
}));
vi.mock('../AssistantSettingsDialog', () => ({
  AssistantSettingsDialog: ({ flat }: { flat?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-assistant-panel', 'data-flat': String(Boolean(flat)) }, '小猫与督办面板')
}));
vi.mock('../TaskRecoverySettingsDialog', () => ({
  TaskRecoverySettingsDialog: ({ flat }: { flat?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-recovery-panel', 'data-flat': String(Boolean(flat)) }, '中断自动恢复面板'),
  taskRecoveryModeShortLabel: (mode?: string) => (mode === 'confirm' ? '确认卡' : mode === 'off' ? '已关闭' : '自动续跑')
}));
vi.mock('../ThemeStudioDialog', () => ({
  ThemeStudioDialog: () => createElement('div', { 'data-testid': 'mock-theme-studio-panel' }, '主题工坊面板')
}));
vi.mock('../NodesSettingsPanel', () => ({
  NodesSettingsPanel: ({ flat }: { flat?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-nodes-panel', 'data-flat': String(Boolean(flat)) }, '节点互联面板')
}));
vi.mock('../AgentConfigDialog', () => ({
  AgentsManagePanel: () => createElement('div', { 'data-testid': 'mock-agents-panel' }, 'Agent 管理面板')
}));
vi.mock('../ExecutionEnginePanel', () => ({
  ExecutionEnginePanel: ({ flat }: { flat?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-engines-panel', 'data-flat': String(Boolean(flat)) }, '执行引擎面板')
}));
vi.mock('../companion/useCompanion', () => ({
  useCompanion: () => ({
    adopted: false,
    name: '小A同学',
    mainSession: null,
    companion: null,
    counts: { needsUser: 0, planned: 0, pendingDrafts: 0, open: 0 },
    status: '',
    mood: 'curious',
    stage: 'kitten'
  })
}));
vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: (opts: { queryKey?: unknown[] }) => {
    const key = Array.isArray(opts.queryKey) ? String(opts.queryKey[0]) : '';
    return { data: queryValues.get(key), refetch: vi.fn(), isPending: false };
  }
}));

import { TooltipProvider } from '../HoverTooltip';
import { I18nProvider } from '../i18n';
import { SettingsCenterDialog, type SettingsCenterDialogProps } from './SettingsCenterDialog';
import { useSettingsDeepLink, useSettingsDirtyGuard } from './settings-context';
import {
  SettingsCard,
  SettingsDirtyBar,
  SettingsDisclosureSection,
  SettingsEmptyOrErrorCard,
  SettingsPipelineStrip,
  SettingsScopeBanner,
  SettingsSectionHeader,
  SettingsStatusPill
} from './SettingsPrimitives';
import {
  getSettingsGroups,
  normalizeSettingsDeepLink,
  normalizeSettingsTarget,
  resolveDialogKindToSettingsTarget,
  searchSettingsItems,
  SETTINGS_CATEGORIES,
  SETTINGS_SEARCH_ITEMS,
  type SettingsCategoryId
} from './settings-registry';

const noop = () => undefined;

const baseProps: SettingsCenterDialogProps = {
  webDenied: false,
  agents: [],
  sessions: [],
  archivedCount: 4,
  outputPluginsEnabledCount: 2,
  outputPluginsTotalCount: 3,
  taskRecoveryMode: 'auto',
  onClose: noop,
  onOpenSession: noop,
  onOpenMain: noop,
  onAdopt: noop,
  onOpenUsage: noop,
  onOpenArchived: noop,
  onOpenImport: noop,
  onOpenShare: noop
};

function renderDialog(overrides: Partial<SettingsCenterDialogProps> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        TooltipProvider,
        null,
        createElement(SettingsCenterDialog, { ...baseProps, ...overrides })
      )
    )
  );
}

afterEach(() => {
  mockedMode = 'system';
  mockedDesktopUpdateApi = undefined;
  mockedPwaSnapshot = resolvePwaInstallSnapshot({
    hasElectronDesktop: false,
    standalone: false,
    userAgent: chromeDesktopUa,
    hasDeferredPrompt: true
  });
});

describe('settings-registry 5-group / 13-category IA, legacy mapping & field-level search', () => {
  it('organizes all settings into 13 flat top-level categories across 5 visual groups with zero sub-tabs', () => {
    expect(SETTINGS_CATEGORIES.map(c => c.id)).toEqual([
      'overview',
      'general',
      'theme-studio',
      'nodes',
      'models-engines',
      'agents',
      'capabilities',
      'automation',
      'schedules',
      'lark',
      'lark-avatar',
      'lark-regex',
      'notifications'
    ]);
    expect(SETTINGS_CATEGORIES.map(c => c.label)).toEqual([
      '总览与体检',
      '通用与习惯',
      '外观与主题',
      '节点互联',
      '模型与运行引擎',
      'AI 助手（Agents）',
      '旁聊与输出插件',
      '主会话与托管策略',
      '定时任务',
      '飞书机器人',
      'AI 飞书分身',
      '群消息自动触发',
      '消息与打扰控制'
    ]);

    const groups = getSettingsGroups('zh-CN');
    expect(groups.map(g => g.id)).toEqual(['start', 'system', 'agents', 'automation', 'collaboration']);
    expect(groups.flatMap(g => g.categories.map(c => c.id))).toEqual(SETTINGS_CATEGORIES.map(c => c.id));
  });

  it('defaults bare settings entry to overview while preserving 100% of legacy dialog and alias mappings', () => {
    expect(resolveDialogKindToSettingsTarget('settings')).toEqual({ category: 'overview' });
    expect(resolveDialogKindToSettingsTarget('settings', { settingsCategory: 'general' })).toEqual({ category: 'general' });
    expect(normalizeSettingsTarget('overview')).toEqual({ category: 'overview' });
    expect(normalizeSettingsTarget('general')).toEqual({ category: 'general' });
    expect(normalizeSettingsTarget('general', 'appearance')).toEqual({ category: 'general', section: 'appearance' });

    expect(resolveDialogKindToSettingsTarget('settings', { settingsCategory: 'lark', settingsSubTab: 'avatar' })).toEqual({
      category: 'lark-avatar'
    });
    expect(resolveDialogKindToSettingsTarget('settings', { settingsCategory: 'lark', settingsSubTab: 'regex' })).toEqual({
      category: 'lark-regex'
    });
    expect(resolveDialogKindToSettingsTarget('settings', { settingsCategory: 'agent', settingsSubTab: 'engines' })).toEqual({
      category: 'models-engines',
      section: 'engines'
    });
    expect(resolveDialogKindToSettingsTarget('settings', { settingsCategory: 'agent', settingsSubTab: 'agents' })).toEqual({
      category: 'agents'
    });
    expect(resolveDialogKindToSettingsTarget('settings', { settingsCategory: 'agent', settingsSubTab: 'schedules' })).toEqual({
      category: 'schedules'
    });
    expect(resolveDialogKindToSettingsTarget('settings', { settingsCategory: 'general', settingsSubTab: 'theme-studio' })).toEqual({
      category: 'theme-studio'
    });
    expect(resolveDialogKindToSettingsTarget('theme-studio')).toEqual({ category: 'theme-studio' });
    expect(resolveDialogKindToSettingsTarget('agent')).toEqual({ category: 'models-engines', section: 'llm' });
    expect(resolveDialogKindToSettingsTarget('side-chat')).toEqual({ category: 'capabilities', section: 'side-chat' });
    expect(resolveDialogKindToSettingsTarget('output-plugins')).toEqual({ category: 'capabilities', section: 'output-plugins' });
    expect(resolveDialogKindToSettingsTarget('schedule')).toEqual({ category: 'schedules' });
    expect(resolveDialogKindToSettingsTarget('schedule', { sessionId: 'ses_123' })).toBeNull();
    expect(resolveDialogKindToSettingsTarget('session-output-plugins', { sessionId: 'ses_123' })).toBeNull();
    expect(resolveDialogKindToSettingsTarget('assistant')).toEqual({ category: 'automation', section: 'assistant' });
    expect(resolveDialogKindToSettingsTarget('task-recovery')).toEqual({ category: 'automation', section: 'task-recovery' });
    expect(resolveDialogKindToSettingsTarget('lark')).toEqual({ category: 'lark' });
    expect(resolveDialogKindToSettingsTarget('lark-regex')).toEqual({ category: 'lark-regex' });
    expect(resolveDialogKindToSettingsTarget('lark-avatar')).toEqual({ category: 'lark-avatar' });
    expect(resolveDialogKindToSettingsTarget('notifications')).toEqual({ category: 'notifications' });
    expect(resolveDialogKindToSettingsTarget('usage')).toBeNull();
    expect(resolveDialogKindToSettingsTarget('archived')).toBeNull();
    expect(resolveDialogKindToSettingsTarget('import')).toBeNull();
    expect(resolveDialogKindToSettingsTarget('share')).toBeNull();
  });

  it('normalizes historical subTab/section aliases and unknown targets gracefully', () => {
    expect(normalizeSettingsTarget('lark', 'unknown')).toEqual({ category: 'lark' });
    expect(normalizeSettingsTarget('notifications', 'extensions')).toEqual({ category: 'notifications', section: 'notifications-extensions' });
    expect(normalizeSettingsTarget('notifications', 'lark')).toEqual({ category: 'notifications', section: 'notifications-lark' });
    expect(normalizeSettingsTarget('notifications', 'bots')).toEqual({ category: 'lark' });
    expect(normalizeSettingsTarget('engines')).toEqual({ category: 'models-engines', section: 'engines' });
    expect(normalizeSettingsTarget('models')).toEqual({ category: 'models-engines', section: 'llm' });
    expect(normalizeSettingsTarget('llm-endpoint')).toEqual({ category: 'models-engines', section: 'llm' });
    expect(normalizeSettingsTarget('ask-user-question')).toEqual({ category: 'capabilities', section: 'output-plugins' });
    expect(normalizeSettingsTarget('unknown-cat')).toEqual({ category: 'general' });
    // Issue #143 / #159: 旧表情触发深链与独立监听链路 subTab 自动归一化至飞书机器人配置域
    expect(normalizeSettingsTarget('lark', 'reaction-trigger')).toEqual({ category: 'lark', subTab: 'reaction-trigger' });
    expect(normalizeSettingsTarget('lark', 'listener-pipeline')).toEqual({ category: 'lark', subTab: 'listener-pipeline' });
    expect(normalizeSettingsTarget('lark-avatar', 'reaction-trigger')).toEqual({ category: 'lark', subTab: 'reaction-trigger' });
    expect(normalizeSettingsTarget('reaction-trigger')).toEqual({ category: 'lark', subTab: 'reaction-trigger' });
    expect(normalizeSettingsTarget('listener-pipeline')).toEqual({ category: 'lark', subTab: 'listener-pipeline' });
    expect(searchSettingsItems('监听链路').some(item => item.id === 'lark-listener-pipeline' && item.subTab === 'listener-pipeline')).toBe(true);
    expect(searchSettingsItems('listener pipeline', { locale: 'en-US' }).some(item => item.id === 'lark-listener-pipeline')).toBe(true);
    expect(
      normalizeSettingsDeepLink({
        category: 'lark-avatar',
        subTab: 'settings',
        fieldAnchor: 'reaction-trigger-enabled'
      })
    ).toEqual({
      category: 'lark',
      subTab: 'reaction-trigger',
      fieldAnchor: 'reaction-trigger-enabled'
    });
    expect(
      normalizeSettingsDeepLink({
        category: 'lark-avatar',
        subTab: 'settings',
        expandAdvancedGroup: 'reaction-trigger-advanced',
        fieldAnchor: 'reaction-trigger-bots'
      })
    ).toEqual({
      category: 'lark',
      subTab: 'reaction-trigger',
      expandAdvancedGroup: 'reaction-trigger-advanced',
      fieldAnchor: 'reaction-trigger-bots'
    });
    expect(
      normalizeSettingsDeepLink({
        category: 'lark-avatar',
        subTab: 'settings',
        fieldAnchor: 'message-route'
      })
    ).toEqual({
      category: 'lark-avatar',
      subTab: 'settings',
      fieldAnchor: 'message-route'
    });
    // 历史指向 Step 1 的工作区 / 白名单 / SuperAgent 深链自动归一化到 Step 2
    expect(
      normalizeSettingsDeepLink({
        category: 'lark',
        step: 1,
        fieldAnchor: 'lark-workspace'
      })
    ).toEqual({
      category: 'lark',
      step: 2,
      fieldAnchor: 'lark-workspace'
    });
    expect(
      normalizeSettingsDeepLink({
        category: 'lark',
        step: 1,
        expandAdvancedGroup: 'lark-access-advanced'
      })
    ).toEqual({
      category: 'lark',
      step: 2,
      expandAdvancedGroup: 'lark-access-advanced'
    });
  });

  it('provides ~80 field/concept-level bilingual search entries with accurate deep-link anchors and advanced group IDs', () => {
    expect(SETTINGS_SEARCH_ITEMS.length).toBeGreaterThanOrEqual(75);
    expect(searchSettingsItems('')).toEqual([]);
    expect(searchSettingsItems('   ')).toEqual([]);

    // 区分表情触发（归属飞书机器人域 #143）vs 表情已读回执（AI 飞书分身，Issue #101）
    const emojiHits = searchSettingsItems('表情');
    const reactionTriggerHit = emojiHits.find(item => item.id === 'lark-reaction-trigger');
    expect(reactionTriggerHit).toBeDefined();
    expect(reactionTriggerHit?.category).toBe('lark');
    expect(reactionTriggerHit?.subTab).toBe('reaction-trigger');
    expect(reactionTriggerHit?.breadcrumb).toContain('飞书机器人');
    expect(emojiHits.some(item => item.id === 'avatar-emoji-receipt')).toBe(true);
    const receiptHit = emojiHits.find(item => item.id === 'avatar-emoji-receipt')!;
    expect(receiptHit.category).toBe('lark-avatar');
    expect(receiptHit.fieldAnchor).toBe('emoji-reactions');
    expect(receiptHit.expandAdvancedGroup).toBeUndefined();

    const enReactionHits = searchSettingsItems('reaction', { locale: 'en-US' });
    const enTriggerHit = enReactionHits.find(item => item.id === 'lark-reaction-trigger');
    expect(enTriggerHit?.category).toBe('lark');
    expect(enTriggerHit?.subTab).toBe('reaction-trigger');
    expect(enTriggerHit?.breadcrumb).toContain('Lark Bots');

    // Webhook 精准指向 notifications-webhooks 高级折叠区（BUG-03）
    const webhookHits = searchSettingsItems('webhook');
    expect(webhookHits[0]?.id).toBe('notifications-webhooks');
    expect(webhookHits[0]?.category).toBe('notifications');
    expect(webhookHits[0]?.section).toBe('notifications-extensions');
    expect(webhookHits[0]?.expandAdvancedGroup).toBe('notifications-webhooks');
    expect(webhookHits[0]?.inAdvanced).toBe(true);

    // 声音 / 提示音 -> notifications-sound-advanced
    const soundHits = searchSettingsItems('提示音');
    expect(soundHits[0]?.id).toBe('notifications-sound');
    expect(soundHits[0]?.expandAdvancedGroup).toBe('notifications-sound-advanced');

    // 门禁 -> lark step 2 + lark-gate-advanced
    const gateHits = searchSettingsItems('门禁');
    expect(gateHits[0]?.id).toBe('lark-bot-gate');
    expect(gateHits[0]?.category).toBe('lark');
    expect(gateHits[0]?.step).toBe(2);
    expect(gateHits[0]?.expandAdvancedGroup).toBe('lark-gate-advanced');

    // 私钥 / PEM -> lark step 1 + lark-auth-domain-advanced
    const pemHits = searchSettingsItems('私钥');
    expect(pemHits[0]?.id).toBe('lark-bot-jwt-domain');
    expect(pemHits[0]?.step).toBe(1);
    expect(pemHits[0]?.expandAdvancedGroup).toBe('lark-auth-domain-advanced');

    // 白名单 -> Step 2 安全与访问控制（不再藏在 Step 1 杂烩折叠区）
    const allowlistHits = searchSettingsItems('白名单');
    expect(allowlistHits.some(i => i.id === 'lark-bot-allowlist' && i.step === 2 && i.fieldAnchor === 'lark-allowed-users')).toBe(true);

    // 工作区 -> Step 2 AI 执行环境；Web Base URL -> Step 1 飞书消息呈现、卡片与同步
    const workspaceHits = searchSettingsItems('机器人工作区');
    expect(workspaceHits.some(i => i.id === 'lark-bot-workspace-hook' && i.step === 2 && i.fieldAnchor === 'lark-workspace')).toBe(true);
    const webUrlHits = searchSettingsItems('webBaseUrl');
    expect(webUrlHits.some(i => i.id === 'lark-bot-web-base-url' && i.step === 1 && i.expandAdvancedGroup === 'lark-display-advanced')).toBe(true);

    // 零幽灵/泄密/死链索引项：移除不存在的 agent-system-prompt/agent-permission-mode 幽灵项、#76 内部编号及已删除的场景预设索引
    expect(SETTINGS_SEARCH_ITEMS.some(i => i.id === 'agent-system-prompt' || i.id === 'agent-permission-mode')).toBe(false);
    expect(SETTINGS_SEARCH_ITEMS.some(i => i.title.includes('#76'))).toBe(false);
    expect(SETTINGS_SEARCH_ITEMS.some(i => i.id === 'overview-presets' || i.id.startsWith('preset-'))).toBe(false);

    // VS Code -> theme-studio subTab='vscode'
    const vscodeHits = searchSettingsItems('VS Code');
    expect(vscodeHits[0]?.id).toBe('theme-vscode-import');
    expect(vscodeHits[0]?.category).toBe('theme-studio');
    expect(vscodeHits[0]?.subTab).toBe('vscode');

    // 环境变量 -> agents + agent-env-advanced
    const envHits = searchSettingsItems('环境变量');
    expect(envHits[0]?.id).toBe('agent-env-vars');
    expect(envHits[0]?.expandAdvancedGroup).toBe('agent-env-advanced');

    // 超时 / modelTimeout / toolTimeout -> agents + agent-timeouts-advanced (Issue #193)
    const timeoutZhHits = searchSettingsItems('响应超时');
    expect(timeoutZhHits[0]?.id).toBe('agent-timeouts');
    expect(timeoutZhHits[0]?.category).toBe('agents');
    expect(timeoutZhHits[0]?.expandAdvancedGroup).toBe('agent-timeouts-advanced');
    expect(searchSettingsItems('超时').some(item => item.id === 'agent-timeouts')).toBe(true);
    expect(searchSettingsItems('modelTimeout')[0]?.id).toBe('agent-timeouts');
    expect(searchSettingsItems('toolTimeout')[0]?.id).toBe('agent-timeouts');
    expect(searchSettingsItems('model timeout', { locale: 'en-US' })[0]?.id).toBe('agent-timeouts');

    // 既有高频检索回归保持
    expect(searchSettingsItems('飞书 正则')[0]?.category).toBe('lark-regex');
    expect(searchSettingsItems('主题工坊')[0]?.id).toBe('theme-studio');
    expect(searchSettingsItems('屏幕常亮')[0]?.id).toBe('keep-awake');
    expect(searchSettingsItems('AskUserQuestion')[0]?.id).toBe('output-plugins');
    expect(searchSettingsItems('Herdr')[0]?.id).toBe('execution-engines');
    expect(searchSettingsItems('归档')[0]?.quickAction).toBe('archived');
    expect(searchSettingsItems('PWA', { showPwaInstall: true }).some(item => item.id === 'pwa-install')).toBe(true);
    expect(searchSettingsItems('PWA', { showPwaInstall: false }).some(item => item.id === 'pwa-install')).toBe(false);
  });

  it('supports full-pinyin and pinyin-initial keyword search across all categories', () => {
    expect(searchSettingsItems('zhuti')[0]?.id).toBe('theme-studio');
    expect(searchSettingsItems('xiumian')[0]?.id).toBe('keep-awake');
    expect(searchSettingsItems('chajian')[0]?.id).toBe('output-plugins');
    expect(searchSettingsItems('huifu')[0]?.id).toBe('task-recovery');
    expect(searchSettingsItems('dingshi')[0]?.id).toBe('schedules');
    expect(searchSettingsItems('tishen')[0]?.id).toBe('lark-avatar');
    expect(searchSettingsItems('zhengze')[0]?.id).toBe('lark-regex');
    expect(searchSettingsItems('feishu zhengze')[0]?.id).toBe('lark-regex');
    expect(searchSettingsItems('tongzhi')[0]?.id).toBe('notifications');
    expect(searchSettingsItems('xiaomao')[0]?.id).toBe('assistant');
    expect(searchSettingsItems('kj')[0]?.id).toBe('autostart');
    expect(searchSettingsItems('biaoqingchufa')[0]?.id).toBe('lark-reaction-trigger');
    expect(searchSettingsItems('biaoqingchufa')[0]?.category).toBe('lark');
    expect(searchSettingsItems('menjin')[0]?.id).toBe('lark-bot-gate');
  });
});

describe('SettingsCenterDialog 5-group / 12-category rendering, Overview, General & Primitives', () => {
  it('renders 13 flat top-level categories in 5 visual groups, defaults to streamlined Overview & Health without presets/active-setup cards, and renders zero 2nd-level tabs', () => {
    const html = renderDialog();
    expect(html).toContain('data-testid="settings-center-dialog"');
    expect(html).toContain('设置中心');
    expect(html).toContain('data-testid="settings-search-input"');
    expect(html).toContain('data-testid="settings-search-input-mobile"');
    expect(html).toContain('data-testid="settings-overview-panel"');
    // 已移除低价值「场景预设」和冗余「当前生效配置」区块
    expect(html).not.toContain('overview-presets-section');
    expect(html).not.toContain('overview-preset-preview-');
    expect(html).not.toContain('overview-effective-cards');
    expect(html).not.toContain('场景预设');
    expect(html).not.toContain('当前生效配置');
    // 保留高价值健康诊断与快捷直达清单
    expect(html).toContain('data-settings-field="overview-health-card"');
    expect(html).toContain('data-testid="overview-status-row-agents"');
    expect(html).toContain('data-testid="overview-status-row-llm"');
    expect(html).toContain('data-testid="overview-status-row-lark-bots"');
    expect(html).toContain('data-testid="overview-status-row-lark-avatar"');

    for (const groupId of ['start', 'system', 'agents', 'automation', 'collaboration']) {
      expect(html).toContain(`data-testid="settings-nav-group-${groupId}"`);
    }
    for (const cat of SETTINGS_CATEGORIES) {
      expect(html).toContain(`data-testid="settings-nav-${cat.id}"`);
      expect(html).toContain(`data-testid="settings-mobile-nav-${cat.id}"`);
    }

    expect(html).not.toContain('data-testid="settings-subtabs-');
    expect(html).not.toContain('data-testid="settings-subtab-');
    expect(html).toContain('2/3');
  });

  it('uses gray/neutral indicators for unconfigured optional features instead of amber warnings across Overview and Sidebar', () => {
    const savedLlm = queryValues.get('llm');
    const savedEngines = queryValues.get('execution-engines');
    const savedLark = queryValues.get('lark-config');
    const savedAvatar = queryValues.get('lark-avatar-status');
    try {
      queryValues.set('llm', { configured: false, formats: [] });
      queryValues.set('execution-engines', {
        settings: { defaultEngine: 'acpx', herder: { socketPath: '', sessionName: '', binaryPath: 'herdr', enableTranscriptSidecar: true, autoStartServer: true } },
        herderStatus: { binaryFound: false }
      });
      queryValues.set('lark-config', { bots: [], listeningDisabled: false });
      queryValues.set('lark-avatar-status', { configured: false, connected: false, live: false, listening: true, listeningDisabled: true });

      const healthyHtml = renderDialog({
        agents: [{
          id: 'claude',
          name: 'Claude Code',
          command: 'claude',
          args: [],
          protocol: 'acp',
          env: {},
          permissionMode: 'ask',
          timeout: 600,
          capabilities: { pause: true, resume: true },
          builtin: true,
          disabled: false
        }]
      });

      // 总览应显示无异常健康态，未配置的可选功能行全部为中性灰 idle，绝不标黄
      expect(healthyHtml).toContain('data-testid="overview-health-ready"');
      expect(healthyHtml).toContain('data-testid="overview-status-row-llm" data-status-tone="idle"');
      expect(healthyHtml).toContain('data-testid="overview-status-row-lark-bots" data-status-tone="idle"');
      expect(healthyHtml).toContain('data-testid="overview-status-row-lark-avatar" data-status-tone="idle"');

      // 左侧导航栏对应分类均不得亮黄灯 bg-amber-500
      const extractNavBtn = (id: string) =>
        healthyHtml.match(new RegExp(`<button[^>]*data-testid="settings-nav-${id}"[\\s\\S]*?<\\/button>`))?.[0] ?? '';
      expect(extractNavBtn('overview')).not.toContain('bg-amber-500');
      expect(extractNavBtn('models-engines')).not.toContain('bg-amber-500');
      expect(extractNavBtn('lark')).not.toContain('bg-amber-500');
      expect(extractNavBtn('lark-avatar')).not.toContain('bg-amber-500');
      expect(extractNavBtn('lark')).toContain('data-status-tone="idle"');
      expect(extractNavBtn('lark-avatar')).toContain('data-status-tone="idle"');

      // 仅真正异常（如 Herdr 未安装 / 已配置飞书分身登录态失效）才亮红/黄灯
      queryValues.set('execution-engines', {
        settings: { defaultEngine: 'herder', herder: { socketPath: '', sessionName: '', binaryPath: 'herdr', enableTranscriptSidecar: true, autoStartServer: true } },
        herderStatus: { binaryFound: false }
      });
      queryValues.set('lark-avatar-status', { configured: true, connected: false, live: false, listening: true, state: 'expired', connectionState: 'expired' });
      const brokenHtml = renderDialog({
        agents: [{
          id: 'claude',
          name: 'Claude Code',
          command: 'claude',
          args: [],
          protocol: 'acp',
          env: {},
          permissionMode: 'ask',
          timeout: 600,
          capabilities: { pause: true, resume: true },
          builtin: true,
          disabled: false
        }]
      });
      const extractBrokenNav = (id: string) =>
        brokenHtml.match(new RegExp(`<button[^>]*data-testid="settings-nav-${id}"[\\s\\S]*?<\\/button>`))?.[0] ?? '';
      expect(extractBrokenNav('models-engines')).toContain('bg-red-500');
      expect(extractBrokenNav('lark-avatar')).toContain('bg-amber-500');
    } finally {
      if (savedLlm === undefined) queryValues.delete('llm'); else queryValues.set('llm', savedLlm);
      if (savedEngines === undefined) queryValues.delete('execution-engines'); else queryValues.set('execution-engines', savedEngines);
      if (savedLark === undefined) queryValues.delete('lark-config'); else queryValues.set('lark-config', savedLark);
      if (savedAvatar === undefined) queryValues.delete('lark-avatar-status'); else queryValues.set('lark-avatar-status', savedAvatar);
    }
  });

  it('preserves GeneralFlatPanel section order, controls, and all data-testid contracts', () => {
    const html = renderDialog({ initialCategory: 'general' });
    const powerIdx = html.indexOf('data-testid="settings-power-section"');
    const versionIdx = html.indexOf('data-testid="settings-app-version-section"');
    const langIdx = html.indexOf('data-testid="settings-language-section"');
    const toolsIdx = html.indexOf('data-testid="settings-workspace-tools"');
    expect(powerIdx).toBeGreaterThan(-1);
    expect(versionIdx).toBeGreaterThan(powerIdx);
    expect(langIdx).toBeGreaterThan(versionIdx);
    expect(toolsIdx).toBeGreaterThan(langIdx);

    expect(html).toContain('开机自启');
    expect(html).toContain('永不休眠');
    expect(html).toContain('屏幕常亮');
    expect(html).toContain('AgentDock 0.3.29');
    expect(html).toContain('安装为桌面应用');
    expect(html).toContain('浅色');
    expect(html).toContain('跟随系统');
    expect(html).toContain('深色');
    expect(html).toContain('data-testid="settings-open-theme-studio"');
    expect(html).toContain('data-testid="settings-tool-usage"');
    expect(html).toContain('data-testid="settings-tool-archived"');
    expect(html).toContain('data-testid="settings-tool-import"');
    expect(html).toContain('data-testid="settings-tool-share"');
    expect(html).not.toContain('data-testid="settings-general-overview-hint"');
  });

  it('never renders a 2nd-level sub-tab bar in any of the 12 flat categories', () => {
    for (const cat of SETTINGS_CATEGORIES) {
      const html = renderDialog({ initialCategory: cat.id as SettingsCategoryId });
      expect(html, `Category ${cat.id} must not render sub-tabs`).not.toContain('settings-subtabs-');
      expect(html, `Category ${cat.id} must not render sub-tab buttons`).not.toContain('settings-subtab-');
    }
  });

  it('vertically stacks Models + Execution Engines, Side Chat + Output Plugins, and Companion + Auto-Recovery with flat=true', () => {
    const modelsHtml = renderDialog({ initialCategory: 'models-engines' });
    expect(modelsHtml).toContain('data-settings-section="llm"');
    expect(modelsHtml).toContain('data-settings-section="engines"');
    expect(modelsHtml).toContain('data-testid="mock-llm-panel"');
    expect(modelsHtml).toContain('data-testid="mock-engines-panel"');
    expect(modelsHtml).toContain('data-flat="true"');

    const capHtml = renderDialog({ initialCategory: 'capabilities' });
    expect(capHtml).toContain('data-settings-section="side-chat"');
    expect(capHtml).toContain('data-settings-section="output-plugins"');
    expect(capHtml).toContain('data-testid="mock-side-chat-panel"');
    expect(capHtml).toContain('data-testid="mock-output-plugins-panel"');

    const autoHtml = renderDialog({ initialCategory: 'automation' });
    expect(autoHtml).toContain('data-settings-section="assistant"');
    expect(autoHtml).toContain('data-settings-section="task-recovery"');
    expect(autoHtml).toContain('data-testid="mock-assistant-panel"');
    expect(autoHtml).toContain('data-testid="mock-recovery-panel"');

    const notifHtml = renderDialog({ initialCategory: 'notifications' });
    expect(notifHtml).toContain('data-testid="mock-notifications-panel"');
    expect(notifHtml).toContain('data-flat="true"');
  });

  it('maps legacy initialCategory + initialSubTab / initialTab callers straight to the matching flat category', () => {
    expect(renderDialog({ initialCategory: 'general', initialSubTab: 'theme-studio' })).toContain('data-testid="mock-theme-studio-panel"');
    expect(renderDialog({ initialCategory: 'agent', initialSubTab: 'agents' })).toContain('data-testid="mock-agents-panel"');
    expect(renderDialog({ initialCategory: 'agent', initialSubTab: 'engines' })).toContain('data-testid="mock-engines-panel"');
    expect(renderDialog({ initialCategory: 'agent', initialSubTab: 'side-chat' })).toContain('data-testid="mock-side-chat-panel"');
    expect(renderDialog({ initialCategory: 'agent', initialSubTab: 'output-plugins' })).toContain('data-testid="mock-output-plugins-panel"');
    expect(renderDialog({ initialCategory: 'agent', initialSubTab: 'schedules' })).toContain('data-testid="mock-schedule-panel"');
    expect(renderDialog({ initialCategory: 'lark', initialSubTab: 'bots' })).toContain('data-testid="mock-lark-bots-panel"');
    expect(renderDialog({ initialCategory: 'lark', initialSubTab: 'regex' })).toContain('data-testid="mock-lark-regex-panel"');
    expect(renderDialog({ initialCategory: 'lark', initialSubTab: 'avatar' })).toContain('data-testid="mock-lark-avatar-panel"');
    expect(renderDialog({ initialTab: 'task-recovery' })).toContain('data-testid="mock-recovery-panel"');
  });

  it('double-locks PWA install row off in Electron desktop shell', () => {
    mockedDesktopUpdateApi = { getState: vi.fn() };
    mockedPwaSnapshot = resolvePwaInstallSnapshot({
      hasElectronDesktop: true,
      standalone: false,
      userAgent: electronDefaultUa,
      hasDeferredPrompt: true
    });
    const html = renderDialog({ initialCategory: 'general' });
    expect(html).not.toContain('settings-pwa-install-row');
    expect(html).not.toContain('安装为桌面应用');
  });

  it('keeps the dialog shadow on an unclipped wrapper that cannot be widened by its content', () => {
    const html = renderDialog();
    const wrapper = html.match(/<div class="ui-dialog[^"]*"/)?.[0] ?? '';
    expect(wrapper).toContain('min-w-0');
    expect(wrapper).toContain('shadow-[0_28px_90px');
    expect(wrapper).toContain('[contain:paint]');
    expect(wrapper).toContain('[transform:translateZ(0)]');
    const panelStart = html.indexOf('data-testid="settings-center-dialog"');
    const panel = html.slice(panelStart, html.indexOf('>', panelStart));
    expect(panel).toContain('overflow-hidden');
    expect(panel).not.toContain('shadow-[0_28px_90px');
  });

  it('paints the mobile safe-area strip on the unclipped wrapper with the panel surface', () => {
    const html = renderDialog();
    const wrapper = html.match(/<div class="ui-dialog[^"]*"/)?.[0] ?? '';
    expect(wrapper).toContain('max-sm:bg-white');
    expect(wrapper).not.toMatch(/(^|[\s"])bg-white/);
  });

  it('gives every settings scroll pane its own compositor layer and compliant flash pulse CSS', () => {
    const html = renderDialog();
    const scrollers = html.match(/class="[^"]*ui-settings-scroller[^"]*"/g) ?? [];
    expect(scrollers.length).toBeGreaterThan(0);
    const css = readFileSync(new URL('../motion.css', import.meta.url), 'utf8');
    const rule = css.match(/\.ui-settings-scroller\s*\{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('contain: paint');
    expect(rule).toContain('translateZ(0)');
    expect(css).toMatch(/\.ui-settings-scroller\[data-scrolling\][^{]*\{[^}]*transition:\s*none\s*!important/);
    expect(css).toMatch(/\.ui-settings-scroller\s*\{[^}]*scrollbar-width:\s*none/);
    expect(css).toContain('ui-settings-flash');
    expect(css).toContain('ui-settings-flash-pulse');
    expect(html).toContain('ui-settings-scrollbar-thumb');
  });

  it('switches SettingsCenter shell, Overview, and General cleanly to en-US with zero CJK leaks', () => {
    const zhGeneralHtml = renderDialog({ initialCategory: 'general' });
    expect(zhGeneralHtml).toContain('data-testid="settings-language-section"');
    expect(zhGeneralHtml).toContain('data-testid="language-segmented"');
    expect(zhGeneralHtml).toContain('语言与外观');
    expect(zhGeneralHtml).toContain('简体中文');
    expect(zhGeneralHtml).toContain('English');

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const enOverviewHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(
            TooltipProvider,
            null,
            createElement(SettingsCenterDialog, baseProps)
          )
        )
      )
    );
    expect(enOverviewHtml).toContain('Settings Center');
    expect(enOverviewHtml).toContain('Overview &amp; Health');
    expect(enOverviewHtml).toContain('General');
    expect(enOverviewHtml).toContain('Appearance');
    expect(enOverviewHtml).toContain('Models &amp; Engines');
    expect(enOverviewHtml).toContain('Agents');
    expect(enOverviewHtml).toContain('Side Chat &amp; Plugins');
    expect(enOverviewHtml).toContain('Main Session &amp; Policies');
    expect(enOverviewHtml).toContain('Schedules');
    expect(enOverviewHtml).toContain('Lark Bots');
    expect(enOverviewHtml).toContain('Lark Avatar');
    expect(enOverviewHtml).toContain('Regex Triggers');
    expect(enOverviewHtml).toContain('Notifications');
    expect(/[\u4e00-\u9fff]/.test(enOverviewHtml)).toBe(false);

    const enGeneralHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(
            TooltipProvider,
            null,
            createElement(SettingsCenterDialog, { ...baseProps, initialCategory: 'general' })
          )
        )
      )
    );
    expect(enGeneralHtml).toContain('Version &amp; Updates');
    expect(enGeneralHtml).toContain('Open Theme Studio');
    const withoutNativeZh = enGeneralHtml.replaceAll('简体中文', '');
    expect(/[\u4e00-\u9fff]/.test(withoutNativeZh)).toBe(false);
  });

  it('renders Send Message Shortcut and Default Input Mode switchers in General and indexes both in bilingual search', () => {
    const html = renderDialog({ initialCategory: 'general' });
    expect(html).toContain('data-testid="settings-input-section"');
    expect(html).toContain('data-testid="send-shortcut-segmented"');
    expect(html).toContain('data-testid="send-shortcut-option-enter"');
    expect(html).toContain('data-testid="send-shortcut-option-mod-enter"');
    expect(html).toContain('data-testid="send-shortcut-option-button-only"');
    expect(html).toContain('data-testid="editor-mode-segmented"');
    expect(html).toContain('data-testid="editor-mode-option-rich"');
    expect(html).toContain('data-testid="editor-mode-option-plain"');

    expect(searchSettingsItems('误触')[0]?.id).toBe('send-shortcut');
    expect(searchSettingsItems('send shortcut', { locale: 'en-US' })[0]?.id).toBe('send-shortcut');
    expect(normalizeSettingsTarget('general', 'send-shortcut')).toEqual({ category: 'general', section: 'input' });

    expect(searchSettingsItems('纯文本')[0]?.id).toBe('editor-mode');
    expect(searchSettingsItems('plain text', { locale: 'en-US' })[0]?.id).toBe('editor-mode');
    expect(normalizeSettingsTarget('general', 'editor-mode')).toEqual({ category: 'general', section: 'input' });
  });

  it('safely degrades useSettingsDeepLink and useSettingsDirtyGuard outside providers and renders all 8 SettingsPrimitives', () => {
    let proceeded = false;
    function StandaloneProbe() {
      const deep = useSettingsDeepLink('lark');
      const guard = useSettingsDirtyGuard('standalone', { dirty: true, label: 'Standalone' });
      guard.confirmSwitch(() => {
        proceeded = true;
      });
      return createElement(
        'div',
        null,
        createElement('span', { 'data-in-center': String(deep.inSettingsCenter) }),
        createElement(
          SettingsCard,
          { fieldId: 'demo-card' },
          createElement(SettingsSectionHeader, { title: 'Section Title', badge: createElement(SettingsStatusPill, { tone: 'ok', dot: true }, 'Ready') }),
          createElement(
            SettingsDisclosureSection,
            { groupId: 'demo-adv', title: 'Advanced', customizedCount: 2, summaryChips: ['Final only'] },
            createElement('div', null, 'Hidden detail')
          ),
          createElement(SettingsPipelineStrip, {
            steps: [
              { role: 'receive', label: 'Receive', value: 'Lark Bot', status: 'ok' },
              { role: 'route', label: 'Route', value: 'Main Session', status: 'warn' },
              { role: 'reply', label: 'Reply', value: 'Final only', status: 'ok' }
            ]
          }),
          createElement(SettingsScopeBanner, {
            scope: 'overridden',
            globalSummary: 'Direct',
            overrideSummary: 'Herdr',
            onResetToGlobal: noop
          }),
          createElement(SettingsDirtyBar, {
            dirty: true,
            saveDisabled: true,
            disabledReason: 'Step 2 invalid',
            disabledAction: { label: 'Go to Step 2', onClick: noop },
            onSave: noop,
            onDiscard: noop
          }),
          createElement(SettingsEmptyOrErrorCard, {
            kind: 'error',
            title: 'Load failed',
            description: 'Retry later',
            actionLabel: 'Retry',
            onAction: noop
          })
        )
      );
    }

    const html = renderToStaticMarkup(createElement(StandaloneProbe));
    expect(proceeded).toBe(true);
    expect(html).toContain('data-in-center="false"');
    expect(html).toContain('data-settings-field="demo-card"');
    expect(html).toContain('data-settings-disclosure="demo-adv"');
    expect(html).toContain('data-testid="settings-pipeline-strip"');
    expect(html).toContain('data-settings-scope="overridden"');
    expect(html).toContain('data-testid="settings-dirty-bar-disabled-reason"');
    expect(html).toContain('Step 2 invalid');
  });
});
