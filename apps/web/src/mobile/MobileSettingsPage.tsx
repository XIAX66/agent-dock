import { memo } from 'react';
import { Archive, BarChart3, Bell, ChevronLeft, ChevronRight, Globe, Moon, Palette, PawPrint, Puzzle, Send, Server, Smartphone, Sparkles } from 'lucide-react';
import { setLocalePreference, useBi, useLocale } from '../i18n';
import { setThemeMode, useThemeMode, type ThemeMode } from '../theme';
import { openAppDialog } from '../dialog-store';

/**
 * Mobile Settings Push Page (`z-30+`):
 * Clean iOS grouped rounded list replacing the cramped horizontal-tab desktop settings chrome.
 * Direct inline Light/Dark/System + Language toggles, plus clean one-tap routes into specific settings categories.
 */
export const MobileSettingsPage = memo(function MobileSettingsPage({
  archivedCount,
  outputPluginsEnabledCount,
  larkConnected,
  remoteNodeCount = 0,
  onlineRemoteNodeCount = 0,
  inboundControllerCount = 0,
  onlineInboundControllerCount = 0,
  onOpenNodes,
  onBack
}: {
  archivedCount: number;
  outputPluginsEnabledCount: number;
  larkConnected: boolean;
  remoteNodeCount?: number;
  onlineRemoteNodeCount?: number;
  inboundControllerCount?: number;
  onlineInboundControllerCount?: number;
  onOpenNodes(): void;
  onBack(): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const themeMode = useThemeMode();

  const themeOptions: Array<{ value: ThemeMode; label: string }> = [
    { value: 'light', label: L('浅色', 'Light') },
    { value: 'dark', label: L('深色', 'Dark') },
    { value: 'system', label: L('跟随', 'Auto') }
  ];

  const row = (icon: React.ReactNode, label: string, value: string | undefined, onClick: () => void, testId?: string) => (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="relative flex min-h-[50px] w-full items-center gap-3 px-3.5 text-left text-[15.5px] text-zinc-900 active:bg-zinc-200/60"
    >
      <span className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-[7px] bg-zinc-200/80 text-zinc-700">
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="flex shrink-0 items-center gap-1 text-[14.5px] text-zinc-400">
        {value && <span>{value}</span>}
        <ChevronRight size={16}/>
      </span>
    </button>
  );

  return (
    <div data-testid="mobile-settings-page" className="flex h-full min-h-0 flex-col bg-canvas text-zinc-900">
      <header className="ui-phone-topbar relative flex shrink-0 items-center border-b border-zinc-200/80 bg-canvas px-1">
        <button
          type="button"
          data-testid="mobile-push-back"
          onClick={onBack}
          className="inline-flex h-11 items-center gap-0.5 rounded-xl px-2 text-[15.5px] font-medium text-zinc-900 active:bg-zinc-100"
        >
          <ChevronLeft size={22}/>
          <span>{L('会话', 'Sessions')}</span>
        </button>
        <span className="pointer-events-none absolute inset-x-24 truncate text-center text-[15.5px] font-semibold text-zinc-900">
          {L('设置', 'Settings')}
        </span>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-12 pt-4">
        <div className="text-[13px] text-zinc-400">{L('外观与语言', 'Appearance & Language')}</div>
        <div className="mt-1.5 divide-y divide-zinc-200/70 overflow-hidden rounded-2xl bg-zinc-100/80">
          <div className="flex min-h-[50px] items-center gap-3 px-3.5">
            <span className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-[7px] bg-zinc-200/80 text-zinc-700">
              <Moon size={15}/>
            </span>
            <span className="min-w-0 flex-1 text-[15.5px] text-zinc-900">{L('主题', 'Theme')}</span>
            <div className="flex rounded-[9px] bg-zinc-200/80 p-0.5">
              {themeOptions.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  data-testid={`mobile-settings-theme-${opt.value}`}
                  onClick={() => setThemeMode(opt.value)}
                  className={`h-7 rounded-[7px] px-2.5 text-[13px] font-medium transition-colors ${
                    themeMode === opt.value
                      ? 'bg-canvas text-zinc-900 shadow-sm'
                      : 'text-zinc-500'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex min-h-[50px] items-center gap-3 px-3.5">
            <span className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-[7px] bg-zinc-200/80 text-zinc-700">
              <Globe size={15}/>
            </span>
            <span className="min-w-0 flex-1 text-[15.5px] text-zinc-900">{L('语言', 'Language')}</span>
            <div className="flex rounded-[9px] bg-zinc-200/80 p-0.5">
              {([
                ['zh-CN', '中文'],
                ['en-US', 'EN']
              ] as const).map(([val, lab]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setLocalePreference(val)}
                  className={`h-7 rounded-[7px] px-2.5 text-[13px] font-medium transition-colors ${
                    locale === val ? 'bg-canvas text-zinc-900 shadow-sm' : 'text-zinc-500'
                  }`}
                >
                  {lab}
                </button>
              ))}
            </div>
          </div>
          {row(<Palette size={15}/>, L('主题工坊', 'Theme Studio'), undefined, () => openAppDialog('theme-studio'))}
        </div>

        <div className="mt-6 text-[13px] text-zinc-400">{L('智能体与插件', 'Agents & Plugins')}</div>
        <div className="mt-1.5 divide-y divide-zinc-200/70 overflow-hidden rounded-2xl bg-zinc-100/80">
          {row(<Sparkles size={15}/>, L('模型与执行引擎', 'Models & Engines'), undefined, () => openAppDialog('settings', { settingsCategory: 'models-engines' }), 'mobile-settings-models-row')}
          {row(<Puzzle size={15}/>, L('输出插件中心', 'Output Plugins'), L(`${outputPluginsEnabledCount} 个启用`, `${outputPluginsEnabledCount} on`), () => openAppDialog('output-plugins'))}
        </div>

        <div className="mt-6 text-[13px] text-zinc-400">{L('协作与设备', 'Collaboration & Mobile')}</div>
        <div className="mt-1.5 divide-y divide-zinc-200/70 overflow-hidden rounded-2xl bg-zinc-100/80">
          {row(
            <Server size={15}/>,
            L('节点互联', 'Multi-Node Federation'),
            remoteNodeCount > 0
              ? L(`${onlineRemoteNodeCount}/${remoteNodeCount} 在线`, `${onlineRemoteNodeCount}/${remoteNodeCount} online`)
              : inboundControllerCount > 0
                ? L(`${onlineInboundControllerCount}/${inboundControllerCount} 控制端`, `${onlineInboundControllerCount}/${inboundControllerCount} hubs`)
                : L('仅本机', 'Local only'),
            onOpenNodes,
            'mobile-settings-nodes-row'
          )}
          {row(<Send size={15}/>, L('飞书机器人', 'Lark Bots'), larkConnected ? L('已连接', 'Connected') : undefined, () => openAppDialog('lark'))}
          {row(<PawPrint size={15}/>, L('主会话与托管策略', 'Main Session & Policies'), undefined, () => openAppDialog('assistant'), 'mobile-settings-assistant-row')}
          {row(<Bell size={15}/>, L('消息与打扰控制', 'Notifications'), undefined, () => openAppDialog('notifications'), 'mobile-settings-notifications-row')}
          {row(<Smartphone size={15}/>, L('手机扫码 · 安装到主屏幕', 'Mobile QR & PWA'), undefined, () => openAppDialog('share'))}
        </div>

        <div className="mt-6 text-[13px] text-zinc-400">{L('数据与诊断', 'Data & Diagnostics')}</div>
        <div className="mt-1.5 divide-y divide-zinc-200/70 overflow-hidden rounded-2xl bg-zinc-100/80">
          {row(<BarChart3 size={15}/>, L('用量统计', 'Usage Dashboard'), undefined, () => openAppDialog('usage'))}
          {row(<Archive size={15}/>, L('归档会话', 'Archived Sessions'), String(archivedCount), () => openAppDialog('archived'))}
        </div>

        <p className="mt-6 text-center text-[12px] tabular-nums text-zinc-400">
          AgentDock · Mobile Shell v1
        </p>
      </div>
    </div>
  );
});
