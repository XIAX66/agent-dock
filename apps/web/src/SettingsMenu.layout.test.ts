import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import { BUILTIN_THEMES } from '@agent-dock/agent-dock-shared';
import type { LarkBotConfig } from './api';
import { DEFAULT_LARK_TURN_SYNC } from './lark-config-form';
import type { ThemeMode } from './theme';

let mockedMode: ThemeMode = 'system';

const queryValues = new Map<string, unknown>([
  ['autostart', { supported: true, enabled: true, plistPath: '/Users/me/Library/LaunchAgents/dev.agentdock.plist' }],
  ['keep-awake', { supported: true, enabled: true, keepDisplay: false }]
]);

vi.mock('./theme', () => ({
  useThemeMode: () => mockedMode,
  useResolvedTheme: () => (mockedMode === 'dark' ? 'dark' : 'light'),
  useActiveTheme: () => (mockedMode === 'dark' ? BUILTIN_THEMES[1]! : BUILTIN_THEMES[0]!),
  setThemeMode: (mode: ThemeMode) => { mockedMode = mode; }
}));

vi.mock('./api', () => ({
  api: {
    selfUpdateStatus: vi.fn(async () => ({
      currentVersion: '0.4.60',
      distTag: 'latest',
      latestVersion: '0.4.60',
      updateAvailable: false,
      canUpdate: false,
      updating: false,
      runtime: 'daemon'
    })),
    autostartStatus: vi.fn(async () => queryValues.get('autostart')),
    setAutostart: vi.fn(async () => queryValues.get('autostart')),
    keepAwakeStatus: vi.fn(async () => queryValues.get('keep-awake')),
    setKeepAwake: vi.fn(async () => queryValues.get('keep-awake'))
  }
}));

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: (opts: { queryKey?: unknown[] }) => {
    const key = Array.isArray(opts.queryKey) ? String(opts.queryKey[0]) : '';
    return { data: queryValues.get(key), refetch: vi.fn(), isPending: false };
  }
}));

vi.mock('./desktop-update', async importOriginal => ({
  ...(await importOriginal<typeof import('./desktop-update')>()),
  desktopUpdateApi: () => undefined,
  useDesktopUpdate: () => ({ api: undefined, state: undefined, installing: false, check: vi.fn(), download: vi.fn(), install: vi.fn() })
}));

vi.mock('./SelfUpdateNotice', () => ({
  SelfUpdateNotice: () => null,
  SelfUpdateWatcher: () => null
}));
vi.mock('./Toast', () => ({ useToast: () => ({ toast: null, show: () => undefined }) }));

import { AutostartToggle } from './AutostartToggle';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { KeepAwakeMenuButton, KeepAwakeToggle, summarizeKeepAwakeState } from './KeepAwakeToggle';
import { LarkQuickTriggerButton, summarizeLarkQuickEntry } from './LarkIcon';
import {
  resolveSidebarFooterLayoutMode,
  SettingsMenu,
  settingsCenterTooltipLabel,
  SIDEBAR_FOOTER_BREAKPOINTS
} from './SettingsMenu';
import { QuickThemeToggleButton, quickThemeTooltipLabel, ThemeSegmented } from './ThemeToggle';
import { resolveDialogKindToSettingsTarget } from './settings/settings-registry';
import { setThemeMode } from './theme';

const sourceDir = dirname(fileURLToPath(import.meta.url));
const noop = () => undefined;

function fakeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return {
    configured: true,
    appId: 'cli_test_bot',
    name: '测试机器人',
    tabLabel: '测试机器人',
    setupComplete: true,
    preInjectPrompt: '',
    listening: true,
    activeListening: true,
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    groupSessionScope: 'chat',
    pushIntervalMs: 1500,
    hideTraceOnComplete: false,
    quietReply: false,
    turnSync: DEFAULT_LARK_TURN_SYNC,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: false,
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

function render(node: ReturnType<typeof createElement>) {
  const queryClient = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TooltipProvider, null, node)
    )
  );
}

describe('SettingsMenu, Lark quick shortcut & Tooltip alignment', () => {
  it('renders ThemeSegmented single-line with proportional 2:3:2 columns and whitespace-nowrap across all modes', () => {
    setThemeMode('light');
    const lightHtml = render(createElement(ThemeSegmented));
    expect(lightHtml).toContain('calc(3px + (100% - 6px) * 0)');
    expect(lightHtml).toContain('calc((100% - 6px) * 2 / 7)');

    setThemeMode('system');
    const systemHtml = render(createElement(ThemeSegmented));
    expect(systemHtml).toContain('grid-cols-[minmax(0,2fr)_minmax(0,3fr)_minmax(0,2fr)]');
    expect(systemHtml).toContain('whitespace-nowrap');
    expect(systemHtml).toContain('calc(3px + (100% - 6px) * 2 / 7)');
    expect(systemHtml).toContain('calc((100% - 6px) * 3 / 7)');
    expect(systemHtml).toContain('浅色');
    expect(systemHtml).toContain('跟随系统');
    expect(systemHtml).toContain('深色');
    expect(systemHtml).not.toContain('theme-studio-quick-trigger');

    setThemeMode('dark');
    const darkHtml = render(createElement(ThemeSegmented));
    expect(darkHtml).toContain('calc(3px + (100% - 6px) * 5 / 7)');
    expect(darkHtml).toContain('calc((100% - 6px) * 2 / 7)');

    setThemeMode('system');
  });

  it('replaces the crowded 15+ item popover with Settings trigger + dedicated Lark shortcut + theme toggle + share button', () => {
    const html = render(
      createElement(SettingsMenu, {
        webDenied: false,
        larkConfig: { bots: [fakeBot()], listeningDisabled: false },
        onOpenSettings: noop,
        onOpenLark: noop,
        onShare: noop
      })
    );

    expect(html).toContain('data-testid="settings-footer-bar"');
    expect(html).toContain('data-testid="settings-center-trigger"');
    expect(html).toContain('data-testid="settings-keep-awake-trigger"');
    expect(html).toContain('data-keep-awake-status="on"');
    expect(html).toContain('data-testid="settings-lark-trigger"');
    expect(html).toContain('data-lark-status="online"');
    expect(html).toContain('aria-label="飞书与协同设置"');
    expect(html).toContain('bg-emerald-500');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('data-testid="quick-theme-toggle"');
    expect(html).toContain('data-testid="settings-share-trigger"');
    expect(html).toContain('aria-label="在手机上打开"');
    expect(html).toContain('w-full min-w-0');
    expect(html).toContain('md:h-8 md:w-8');
    expect(html).not.toContain('min-w-[268px]');
    expect(html).not.toContain('title=');
    // 守卫：不再在侧栏左下角渲染 15+ 项拥挤的 role="menu" 弹出层
    expect(html).not.toContain('role="menu"');
    expect(html).not.toContain('role="menuitem"');
  });

  it('summarizes Lark quick-entry tooltip and dark-mode-safe status indicator across all bot states', () => {
    const none = summarizeLarkQuickEntry({ bots: [], listeningDisabled: false });
    expect(none.statusTone).toBe('none');
    expect(none.dotClass).toBeUndefined();
    expect(none.tooltip).toBe('飞书与协同设置（机器人、群聊正则唤起、AI 飞书替身）');

    const allOnline = summarizeLarkQuickEntry({
      bots: [fakeBot({ appId: 'cli_1', activeListening: true }), fakeBot({ appId: 'cli_2', activeListening: true })],
      listeningDisabled: false
    });
    expect(allOnline.statusTone).toBe('online');
    expect(allOnline.dotClass).toBe('bg-emerald-500');
    expect(allOnline.tooltip).toContain('2 个机器人在线');
    expect(allOnline.tooltip).toContain('群聊正则唤起');

    const partialOnline = summarizeLarkQuickEntry({
      bots: [fakeBot({ appId: 'cli_1', activeListening: true }), fakeBot({ appId: 'cli_2', activeListening: false })],
      listeningDisabled: false
    });
    expect(partialOnline.statusTone).toBe('online');
    expect(partialOnline.tooltip).toContain('1/2 个机器人在线');

    const paused = summarizeLarkQuickEntry({
      bots: [fakeBot({ appId: 'cli_1', activeListening: false })],
      listeningDisabled: true
    });
    expect(paused.statusTone).toBe('paused');
    expect(paused.dotClass).toBe('bg-amber-500');
    expect(paused.tooltip).toContain('已配置 1 个机器人，监听已暂停');

    const standby = summarizeLarkQuickEntry({
      bots: [fakeBot({ appId: 'cli_1', activeListening: false })],
      listeningDisabled: false
    });
    expect(standby.statusTone).toBe('configured');
    expect(standby.dotClass).toBe('bg-sky-500');
    expect(standby.tooltip).toContain('已配置 1 个机器人');

    // 未配置机器人时不展示多余指示点，保持视觉清爽；收起态 compact 模式保持 32x32 按钮尺寸
    const unconfiguredHtml = render(createElement(LarkQuickTriggerButton, {
      compact: true,
      side: 'right',
      testId: 'collapsed-lark-trigger',
      larkConfig: { bots: [], listeningDisabled: false },
      onClick: noop
    }));
    expect(unconfiguredHtml).toContain('data-testid="collapsed-lark-trigger"');
    expect(unconfiguredHtml).toContain('data-lark-status="none"');
    expect(unconfiguredHtml).toContain('h-8 w-8');
    expect(unconfiguredHtml).not.toContain('bg-emerald-500');
    expect(unconfiguredHtml).not.toContain('title=');
  });

  it('produces clear, descriptive HoverTooltip labels for Settings, Theme toggle, and Share controls', () => {
    expect(settingsCenterTooltipLabel(null)).toBe('打开设置中心（外观、Agent、小猫、飞书、通知）');
    expect(settingsCenterTooltipLabel('available')).toContain('有新版本可升级');
    expect(settingsCenterTooltipLabel('updating')).toContain('正在升级中');

    expect(quickThemeTooltipLabel('light', 'light', '默认浅色')).toBe('外观：默认浅色 · 点击切换深色');
    expect(quickThemeTooltipLabel('dark', 'dark', '默认深色')).toBe('外观：默认深色 · 点击切换浅色');
    expect(quickThemeTooltipLabel('system', 'light', '默认浅色')).toBe('外观：跟随系统（当前默认浅色） · 点击切换深色');
    expect(quickThemeTooltipLabel('dark', 'dark', 'Tokyo Night')).toBe('外观：Tokyo Night · 点击切换浅色');

    setThemeMode('light');
    const lightBtn = render(createElement(QuickThemeToggleButton));
    expect(lightBtn).toContain('aria-label="切换为深色模式"');
    expect(lightBtn).not.toContain('title=');

    setThemeMode('dark');
    const darkBtn = render(createElement(QuickThemeToggleButton));
    expect(darkBtn).toContain('aria-label="切换为浅色模式"');
    expect(darkBtn).not.toContain('title=');

    setThemeMode('system');
  });

  it('wires both expanded footer and collapsed strip Lark triggers straight to SettingsCenter lark category with full HoverTooltip coverage', () => {
    const appSource = readFileSync(join(sourceDir, 'App.tsx'), 'utf8');
    const settingsMenuSource = readFileSync(join(sourceDir, 'SettingsMenu.tsx'), 'utf8');
    const settingsDialogSource = readFileSync(join(sourceDir, 'settings', 'SettingsCenterDialog.tsx'), 'utf8');

    // 展开态与收起态均直达 openAppDialog('lark') -> SettingsCenterDialog('lark')
    expect(appSource).toContain("onOpenLark={() => { setSidebarOpen(false); openAppDialog('lark'); }}");
    expect(appSource).toContain("onClick={() => openAppDialog('lark')} testId=\"collapsed-lark-trigger\"");
    expect(resolveDialogKindToSettingsTarget('lark')).toEqual({ category: 'lark' });

    // 左侧新版本标签点击直接唤起二次确认更新弹窗，不再跳转到「总览与体检」
    expect(settingsMenuSource).toContain('QuickUpdateConfirmDialog');
    expect(settingsMenuSource).toContain('setUpdateConfirmOpen(true)');
    expect(settingsMenuSource).toContain('updateTriggerTooltip');
    const updateTriggerBlock = settingsMenuSource.slice(
      settingsMenuSource.indexOf('data-testid="settings-update-trigger"'),
      settingsMenuSource.indexOf('data-testid="settings-update-trigger"') + 320
    );
    expect(updateTriggerBlock).toContain('onClick={() => setUpdateConfirmOpen(true)}');
    expect(updateTriggerBlock).not.toContain('onClick={onOpenSettings}');
    // 底栏全部控件包裹 HoverTooltip 且文案走 i18n 词条
    expect(settingsMenuSource).toContain('<HoverTooltip content={settingsTooltip}');
    expect(settingsMenuSource).toContain('<KeepAwakeMenuButton');
    expect(settingsMenuSource).toContain('<LarkQuickTriggerButton');
    expect(settingsMenuSource).toContain('<QuickThemeToggleButton');
    expect(settingsMenuSource).toContain("t('settings.menu.shareTooltip')");

    // 收起态细条全部右侧 HoverTooltip（含永不休眠常驻入口）
    expect(appSource).toContain('data-testid="collapsed-sidebar-strip"');
    expect(appSource).toContain('testId="collapsed-keep-awake-trigger"');
    expect(appSource).toContain('<QuickThemeToggleButton compact side="right"/>');
    expect(appSource).toContain("t('settings.menu.tooltipDefault')");

    // 设置中心底部「消耗看板 / 归档」同样包裹 HoverTooltip
    expect(settingsDialogSource).toContain('data-testid="settings-footer-usage"');
    expect(settingsDialogSource).toContain('data-testid="settings-footer-archived"');
    expect(settingsDialogSource).toContain("t('settings.center.footer.usageTooltip')");
  });

  it('keeps 开机自启, 永不休眠, and 屏幕常亮 flush-left aligned with no extra left padding on 屏幕常亮', () => {
    const autostartHtml = render(createElement(AutostartToggle, { enabled: true }));
    const keepAwakeHtml = render(createElement(KeepAwakeToggle, { enabled: true }));

    expect(autostartHtml).toContain('开机自启');
    expect(keepAwakeHtml).toContain('永不休眠');
    expect(keepAwakeHtml).toContain('屏幕常亮');
    expect(keepAwakeHtml).not.toContain('pl-4');
    expect(keepAwakeHtml).not.toMatch(/\b(?:pl|ml)-[1-9]/);

    // Keep disabled opacity feedback when 永不休眠 is off, still with zero left indentation
    queryValues.set('keep-awake', { supported: true, enabled: false, keepDisplay: false });
    const offHtml = render(createElement(KeepAwakeToggle, { enabled: true }));
    expect(offHtml).toContain('opacity-50');
    expect(offHtml).not.toContain('pl-4');

    // #32: 不支持环境也绝不静默返回 null，明确展示原因与常驻入口按钮
    queryValues.set('keep-awake', { supported: false, enabled: false, keepDisplay: false, reason: '当前为 Linux 环境，缺少 caffeinate' });
    const unsupportedToggleHtml = render(createElement(KeepAwakeToggle, { enabled: true }));
    expect(unsupportedToggleHtml).toContain('永不休眠');
    expect(unsupportedToggleHtml).toContain('暂不支持');
    expect(unsupportedToggleHtml).toContain('当前为 Linux 环境，缺少 caffeinate');

    const unsupportedBtnHtml = render(createElement(KeepAwakeMenuButton, { enabled: true, compact: true, side: 'right', testId: 'collapsed-keep-awake-trigger' }));
    expect(unsupportedBtnHtml).toContain('data-testid="collapsed-keep-awake-trigger"');
    expect(unsupportedBtnHtml).toContain('data-keep-awake-status="unsupported"');
    expect(unsupportedBtnHtml).not.toContain('title=');

    expect(summarizeKeepAwakeState({ enabled: true, data: { supported: true, enabled: true, keepDisplay: true } }).tooltip).toContain('屏幕常亮');
    expect(summarizeKeepAwakeState({ enabled: true, isError: true }).state).toBe('error');

    queryValues.set('keep-awake', { supported: true, enabled: true, keepDisplay: false });
  });

  it('decouples update pill from Settings button and keeps container-query breakpoints aligned across 200–480px in zh-CN and en-US (Issue #155)', () => {
    const css = readFileSync(join(sourceDir, 'index.css'), 'utf8');
    expect(css).toContain('container-name: settings-footer;');
    expect(css).toContain(`@container settings-footer (max-width: ${SIDEBAR_FOOTER_BREAKPOINTS.zh.iconOnlyMaxWidth}px)`);
    expect(css).toContain(`@container settings-footer (max-width: ${SIDEBAR_FOOTER_BREAKPOINTS.zh.stackUpdateMaxWidth}px)`);
    expect(css).toContain(`@container settings-footer (min-width: ${SIDEBAR_FOOTER_BREAKPOINTS.zh.stackUpdateMaxWidth + 1}px)`);
    expect(css).toContain(`@container settings-footer (max-width: ${SIDEBAR_FOOTER_BREAKPOINTS.en.iconOnlyMaxWidth}px)`);
    expect(css).toContain(`@container settings-footer (max-width: ${SIDEBAR_FOOTER_BREAKPOINTS.en.stackUpdateMaxWidth}px)`);
    expect(css).toContain(`@container settings-footer (min-width: ${SIDEBAR_FOOTER_BREAKPOINTS.en.stackUpdateMaxWidth + 1}px)`);
    expect(css).toContain(`@container settings-footer (max-width: ${SIDEBAR_FOOTER_BREAKPOINTS.hideUpdateVersionMaxWidth}px)`);

    // 200px 最小侧栏（容器宽 199px）：中英均收口为 5 枚对称图标 + 独立更新顶条（隐藏次要版本号）
    expect(resolveSidebarFooterLayoutMode(199, 'zh-CN', 'available')).toEqual({
      localeBucket: 'zh',
      iconOnlySettings: true,
      stackUpdateBanner: true,
      showInlineVersion: false,
      showBannerVersion: false
    });
    expect(resolveSidebarFooterLayoutMode(199, 'en-US', 'available')).toEqual({
      localeBucket: 'en',
      iconOnlySettings: true,
      stackUpdateBanner: true,
      showInlineVersion: false,
      showBannerVersion: false
    });

    // 240px 窄侧栏（容器宽 239px）：中文完整展示「设置」，英文收口为图标不半字裁切；更新条展示版本号
    expect(resolveSidebarFooterLayoutMode(239, 'zh-CN', 'available')).toEqual({
      localeBucket: 'zh',
      iconOnlySettings: false,
      stackUpdateBanner: true,
      showInlineVersion: false,
      showBannerVersion: true
    });
    expect(resolveSidebarFooterLayoutMode(239, 'en-US', 'available')).toEqual({
      localeBucket: 'en',
      iconOnlySettings: true,
      stackUpdateBanner: true,
      showInlineVersion: false,
      showBannerVersion: true
    });

    // 268px 默认侧栏（容器宽 267px）：中英均完整展示「设置 / Settings」，更新提示独立成顶条不抢行宽
    expect(resolveSidebarFooterLayoutMode(267, 'zh-CN', 'available')).toEqual({
      localeBucket: 'zh',
      iconOnlySettings: false,
      stackUpdateBanner: true,
      showInlineVersion: false,
      showBannerVersion: true
    });
    expect(resolveSidebarFooterLayoutMode(267, 'en-US', 'available')).toEqual({
      localeBucket: 'en',
      iconOnlySettings: false,
      stackUpdateBanner: true,
      showInlineVersion: false,
      showBannerVersion: true
    });

    // 320px 侧栏（容器宽 319px）：中文单行容纳胶囊/版本号；英文保留顶条以免 Settings + Updating… 挤压
    expect(resolveSidebarFooterLayoutMode(319, 'zh-CN', 'available').stackUpdateBanner).toBe(false);
    expect(resolveSidebarFooterLayoutMode(319, 'zh-CN', 'none').showInlineVersion).toBe(true);
    expect(resolveSidebarFooterLayoutMode(319, 'en-US', 'available').stackUpdateBanner).toBe(true);
    expect(resolveSidebarFooterLayoutMode(319, 'en-US', 'none').showInlineVersion).toBe(false);

    // 360px / 480px 宽侧栏：中英均单行紧凑呈现，无更新时展示版本号
    expect(resolveSidebarFooterLayoutMode(359, 'en-US', 'available').stackUpdateBanner).toBe(false);
    expect(resolveSidebarFooterLayoutMode(359, 'en-US', 'none').showInlineVersion).toBe(true);
    expect(resolveSidebarFooterLayoutMode(479, 'zh-CN', 'updating').stackUpdateBanner).toBe(false);
    expect(resolveSidebarFooterLayoutMode(479, 'en-US', 'updating').stackUpdateBanner).toBe(false);

    // 验证渲染结构：更新胶囊已移出 settings-center-trigger 成为独立按钮，中英双语零中文泄漏，无原生 title 与 viewport xl:inline
    try {
      queryValues.set('self-update', {
        currentVersion: '0.4.40',
        distTag: 'latest',
        latestVersion: '0.4.41',
        updateAvailable: true,
        canUpdate: true,
        updating: false,
        runtime: 'daemon'
      });

      const zhAvailHtml = render(
        createElement(
          I18nProvider,
          { locale: 'zh-CN' },
          createElement(SettingsMenu, {
            webDenied: false,
            larkConfig: { bots: [fakeBot()], listeningDisabled: false },
            onOpenSettings: noop,
            onOpenLark: noop,
            onShare: noop
          })
        )
      );
      expect(zhAvailHtml).toContain('ui-settings-footer');
      expect(zhAvailHtml).toContain('overflow-hidden');
      expect(zhAvailHtml).toContain('data-footer-locale="zh"');
      expect(zhAvailHtml).toContain('data-has-update="true"');
      expect(zhAvailHtml).toContain('data-testid="settings-update-trigger"');
      expect(zhAvailHtml).toContain('data-update-state="available"');
      expect(zhAvailHtml).toContain('aria-label="设置"');
      expect(zhAvailHtml).toContain('有新版本');
      expect(zhAvailHtml).toContain('v0.4.41');
      expect(zhAvailHtml).not.toContain('title=');
      expect(zhAvailHtml).not.toContain('xl:inline');
      const zhSettingsBtn = zhAvailHtml.match(/<button[^>]*data-testid="settings-center-trigger"[\s\S]*?<\/button>/)?.[0] ?? '';
      expect(zhSettingsBtn).toContain('设置');
      expect(zhSettingsBtn).not.toContain('有新版本');

      const enAvailHtml = render(
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(SettingsMenu, {
            webDenied: false,
            larkConfig: { bots: [fakeBot()], listeningDisabled: false },
            onOpenSettings: noop,
            onOpenLark: noop,
            onShare: noop
          })
        )
      );
      expect(enAvailHtml).toContain('data-footer-locale="en"');
      expect(enAvailHtml).toContain('data-has-update="true"');
      expect(enAvailHtml).toContain('aria-label="Settings"');
      expect(enAvailHtml).toContain('data-testid="settings-update-trigger"');
      expect(enAvailHtml).toContain('Update');
      expect(enAvailHtml).toContain('v0.4.41');
      expect(/[\u4e00-\u9fff]/.test(enAvailHtml)).toBe(false);
      const enSettingsBtn = enAvailHtml.match(/<button[^>]*data-testid="settings-center-trigger"[\s\S]*?<\/button>/)?.[0] ?? '';
      expect(enSettingsBtn).toContain('Settings');
      expect(enSettingsBtn).not.toContain('Update');

      // 无更新状态：渲染容器查询控制的版本号节点，不渲染更新按钮
      queryValues.set('self-update', {
        currentVersion: '0.4.40',
        distTag: 'latest',
        latestVersion: '0.4.40',
        updateAvailable: false,
        canUpdate: false,
        updating: false,
        runtime: 'daemon'
      });
      const idleHtml = render(
        createElement(
          I18nProvider,
          { locale: 'zh-CN' },
          createElement(SettingsMenu, {
            webDenied: false,
            larkConfig: { bots: [fakeBot()], listeningDisabled: false },
            onOpenSettings: noop,
            onOpenLark: noop,
            onShare: noop
          })
        )
      );
      expect(idleHtml).toContain('data-has-update="false"');
      expect(idleHtml).toContain('data-testid="settings-version-pill"');
      expect(idleHtml).toContain('ui-settings-version');
      expect(idleHtml).toContain('v0.4.40');
      expect(idleHtml).not.toContain('data-testid="settings-update-trigger"');
    } finally {
      queryValues.delete('self-update');
    }
  });
});
