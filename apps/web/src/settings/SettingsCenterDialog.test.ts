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
import {
  getSettingsGroups,
  normalizeSettingsTarget,
  resolveDialogKindToSettingsTarget,
  searchSettingsItems,
  SETTINGS_CATEGORIES,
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

describe('settings-registry flat single-level navigation, legacy mapping, and search', () => {
  it('organizes all settings into 11 flat top-level categories across 4 visual groups with zero sub-tabs', () => {
    expect(SETTINGS_CATEGORIES.map(c => c.id)).toEqual([
      'general',
      'theme-studio',
      'models-engines',
      'agents',
      'capabilities',
      'automation',
      'schedules',
      'lark',
      'lark-regex',
      'lark-avatar',
      'notifications'
    ]);
    expect(SETTINGS_CATEGORIES.map(c => c.label)).toEqual([
      '常规与系统',
      '主题工坊',
      '模型与引擎',
      'Agent 管理',
      '对话与插件',
      '小猫与恢复',
      '定时任务',
      '飞书机器人',
      '群聊正则唤起',
      'AI 飞书替身',
      '通知渠道'
    ]);

    const groups = getSettingsGroups('zh-CN');
    expect(groups.map(g => g.id)).toEqual(['system', 'agents', 'automation', 'collaboration']);
    expect(groups.flatMap(g => g.categories.map(c => c.id))).toEqual(SETTINGS_CATEGORIES.map(c => c.id));
  });

  it('routes every legacy global dialog kind and historical 2nd-level tab key cleanly without regressions', () => {
    expect(resolveDialogKindToSettingsTarget('settings')).toEqual({ category: 'general' });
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
    // 会话级定时任务与会话级交互插件弹窗必须保持独立，不劫持进全局设置中心
    expect(resolveDialogKindToSettingsTarget('schedule', { sessionId: 'ses_123' })).toBeNull();
    expect(resolveDialogKindToSettingsTarget('session-output-plugins', { sessionId: 'ses_123' })).toBeNull();
    expect(resolveDialogKindToSettingsTarget('assistant')).toEqual({ category: 'automation', section: 'assistant' });
    expect(resolveDialogKindToSettingsTarget('task-recovery')).toEqual({ category: 'automation', section: 'task-recovery' });
    expect(resolveDialogKindToSettingsTarget('lark')).toEqual({ category: 'lark' });
    expect(resolveDialogKindToSettingsTarget('lark-regex')).toEqual({ category: 'lark-regex' });
    expect(resolveDialogKindToSettingsTarget('lark-avatar')).toEqual({ category: 'lark-avatar' });
    expect(resolveDialogKindToSettingsTarget('notifications')).toEqual({ category: 'notifications' });
    // 独立工作区工具弹窗不走 SettingsCenter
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
    expect(normalizeSettingsTarget('ask-user-question')).toEqual({ category: 'capabilities', section: 'output-plugins' });
    expect(normalizeSettingsTarget('unknown-cat')).toEqual({ category: 'general' });
  });

  it('filters settings across Chinese, English, and multi-token queries with flat category & section targets', () => {
    expect(searchSettingsItems('')).toEqual([]);
    expect(searchSettingsItems('   ')).toEqual([]);

    const regexHits = searchSettingsItems('飞书 正则');
    expect(regexHits[0]?.id).toBe('lark-regex');
    expect(regexHits[0]?.category).toBe('lark-regex');

    const themeHits = searchSettingsItems('主题工坊');
    expect(themeHits[0]?.id).toBe('theme-studio');
    expect(themeHits[0]?.category).toBe('theme-studio');

    const wakeHits = searchSettingsItems('屏幕常亮');
    expect(wakeHits[0]?.id).toBe('keep-awake');
    expect(wakeHits[0]?.category).toBe('general');
    expect(wakeHits[0]?.section).toBe('power');

    const pluginHits = searchSettingsItems('AskUserQuestion');
    expect(pluginHits[0]?.id).toBe('output-plugins');
    expect(pluginHits[0]?.category).toBe('capabilities');
    expect(pluginHits[0]?.section).toBe('output-plugins');

    const engineHits = searchSettingsItems('Herdr');
    expect(engineHits[0]?.id).toBe('execution-engines');
    expect(engineHits[0]?.category).toBe('models-engines');
    expect(engineHits[0]?.section).toBe('engines');

    const webhookHits = searchSettingsItems('webhook');
    expect(webhookHits[0]?.id).toBe('notifications');

    const archiveHits = searchSettingsItems('归档');
    expect(archiveHits[0]?.id).toBe('archived-sessions');
    expect(archiveHits[0]?.quickAction).toBe('archived');

    // Electron 桌面壳隐藏 PWA 安装项后，搜索也不再泄露该入口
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
  });
});

describe('SettingsCenterDialog flat single-level rendering across categories & viewports', () => {
  it('renders 11 flat top-level categories in 4 visual groups, surfaces power & version updates first, and renders zero 2nd-level tabs', () => {
    const html = renderDialog();
    expect(html).toContain('data-testid="settings-center-dialog"');
    expect(html).toContain('设置中心');
    expect(html).toContain('data-testid="settings-search-input"');
    expect(html).toContain('data-testid="settings-search-input-mobile"');

    // 4 个轻量视觉分组标题 + 11 个单层平级分类（桌面左侧 + 移动端顶部单层横向 tabs）
    for (const groupId of ['system', 'agents', 'automation', 'collaboration']) {
      expect(html).toContain(`data-testid="settings-nav-group-${groupId}"`);
    }
    for (const cat of SETTINGS_CATEGORIES) {
      expect(html).toContain(`data-testid="settings-nav-${cat.id}"`);
      expect(html).toContain(`data-testid="settings-mobile-nav-${cat.id}"`);
    }

    // 彻底移除二级 Tab 条
    expect(html).not.toContain('data-testid="settings-subtabs-');
    expect(html).not.toContain('data-testid="settings-subtab-');

    // 高频系统项（系统与电源、版本与更新）位于首屏前列，早于语言外观与工作区工具
    const powerIdx = html.indexOf('data-testid="settings-power-section"');
    const versionIdx = html.indexOf('data-testid="settings-app-version-section"');
    const langIdx = html.indexOf('data-testid="settings-language-section"');
    const toolsIdx = html.indexOf('data-testid="settings-workspace-tools"');
    expect(powerIdx).toBeGreaterThan(-1);
    expect(versionIdx).toBeGreaterThan(powerIdx);
    expect(langIdx).toBeGreaterThan(versionIdx);
    expect(toolsIdx).toBeGreaterThan(langIdx);

    // 常规与系统核心项全部直出平铺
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
    expect(html).toContain('2/3');
  });

  it('never renders a 2nd-level sub-tab bar in any of the 11 flat categories', () => {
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
    const html = renderDialog();
    expect(html).not.toContain('settings-pwa-install-row');
    expect(html).not.toContain('安装为桌面应用');
  });

  it('keeps the dialog shadow on an unclipped wrapper that cannot be widened by its content', () => {
    const html = renderDialog();
    // 阴影必须挂在无 overflow 裁剪的外层，且外层要 min-w-0：否则窄屏下会被移动端 tabs 的
    // min-content 撑宽（实测 390px 视口下 dialog 变 982px），桌面端也会在滚动时整层重绘发闪。
    const wrapper = html.match(/<div class="ui-dialog[^"]*"/)?.[0] ?? '';
    expect(wrapper).toContain('min-w-0');
    expect(wrapper).toContain('shadow-[0_28px_90px');
    // 遮罩是整屏 backdrop-filter。不允许滚动内容的重绘逃逸到遮罩/宿主层：
    // contain:paint 把子树失效范围钉在这个不裁剪阴影的包装层内；translateZ(0) 保证冷启动首帧
    // 就是独立层，否则 Chromium 会先合并到遮罩层、滚动开始后才重新分层（Electron 45 实测 80+ → 0）。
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
    // 手机端 index.css 把 safe-area padding-top 加在 .ui-dialog（即这一层）上，这一条不能透出遮罩。
    expect(wrapper).toContain('max-sm:bg-white');
    // 桌面端外层仍保持无背景：只负责投影，不再叠一层白底重绘。
    expect(wrapper).not.toMatch(/(^|[\s"])bg-white/);
  });

  it('gives every settings scroll pane its own compositor layer', () => {
    const html = renderDialog();
    const scrollers = html.match(/class="[^"]*ui-settings-scroller[^"]*"/g) ?? [];
    expect(scrollers.length).toBeGreaterThan(0);
    const css = readFileSync(new URL('../motion.css', import.meta.url), 'utf8');
    const rule = css.match(/\.ui-settings-scroller\s*\{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('contain: paint');
    expect(rule).toContain('translateZ(0)');
    expect(css).toMatch(/\.ui-settings-scroller\[data-scrolling\][^{]*\{[^}]*transition:\s*none\s*!important/);
    expect(css).toMatch(/\.ui-settings-scroller\s*\{[^}]*scrollbar-width:\s*none/);
    expect(html).toContain('ui-settings-scrollbar-thumb');
  });

  it('renders Language & Region switcher in General and switches SettingsCenter chrome cleanly to en-US', () => {
    const zhHtml = renderDialog();
    expect(zhHtml).toContain('data-testid="settings-language-section"');
    expect(zhHtml).toContain('data-testid="language-segmented"');
    expect(zhHtml).toContain('语言与外观');
    expect(zhHtml).toContain('简体中文');
    expect(zhHtml).toContain('English');

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const enHtml = renderToStaticMarkup(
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
    expect(enHtml).toContain('Settings Center');
    expect(enHtml).toContain('General &amp; System');
    expect(enHtml).toContain('Theme Studio');
    expect(enHtml).toContain('Models &amp; Engines');
    expect(enHtml).toContain('Agent Management');
    expect(enHtml).toContain('Chat &amp; Plugins');
    expect(enHtml).toContain('Companion &amp; Recovery');
    expect(enHtml).toContain('Scheduled Tasks');
    expect(enHtml).toContain('Lark Bots');
    expect(enHtml).toContain('Group Regex');
    expect(enHtml).toContain('AI Lark Avatar');
    expect(enHtml).toContain('Notifications');
    expect(enHtml).toContain('Version &amp; Updates');
    expect(enHtml).toContain('Open Theme Studio');
    // Only native language name "简体中文" should appear in English SettingsCenter shell
    const withoutNativeZh = enHtml.replaceAll('简体中文', '');
    expect(/[\u4e00-\u9fff]/.test(withoutNativeZh)).toBe(false);
  });

  it('renders Send Message Shortcut switcher in General and indexes it in bilingual search', () => {
    const html = renderDialog();
    expect(html).toContain('data-testid="settings-input-section"');
    expect(html).toContain('data-testid="send-shortcut-segmented"');
    expect(html).toContain('data-testid="send-shortcut-option-enter"');
    expect(html).toContain('data-testid="send-shortcut-option-mod-enter"');
    expect(html).toContain('data-testid="send-shortcut-option-button-only"');

    const zhHits = searchSettingsItems('误触');
    expect(zhHits[0]?.id).toBe('send-shortcut');
    expect(zhHits[0]?.category).toBe('general');
    expect(zhHits[0]?.section).toBe('input');

    const enHits = searchSettingsItems('send shortcut', { locale: 'en-US' });
    expect(enHits[0]?.id).toBe('send-shortcut');
    expect(normalizeSettingsTarget('general', 'send-shortcut')).toEqual({ category: 'general', section: 'input' });
  });

  it('renders Default Input Mode switcher in General and indexes it in bilingual search', () => {
    const html = renderDialog();
    expect(html).toContain('data-testid="settings-input-section"');
    expect(html).toContain('data-testid="editor-mode-segmented"');
    expect(html).toContain('data-testid="editor-mode-option-rich"');
    expect(html).toContain('data-testid="editor-mode-option-plain"');

    const zhHits = searchSettingsItems('纯文本');
    expect(zhHits[0]?.id).toBe('editor-mode');
    expect(zhHits[0]?.category).toBe('general');
    expect(zhHits[0]?.section).toBe('input');

    const enHits = searchSettingsItems('plain text', { locale: 'en-US' });
    expect(enHits[0]?.id).toBe('editor-mode');
    expect(normalizeSettingsTarget('general', 'editor-mode')).toEqual({ category: 'general', section: 'input' });
  });
});
