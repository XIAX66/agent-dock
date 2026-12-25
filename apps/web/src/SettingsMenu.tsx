import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { ChevronRight, Settings, Smartphone } from 'lucide-react';
import { api, type LarkConfig } from './api';
import { resolveDesktopUpdateBadge, useDesktopUpdate } from './desktop-update';
import { HoverTooltip } from './HoverTooltip';
import { getCurrentLocale, tWeb, useLocale, useT } from './i18n';
import { KeepAwakeMenuButton } from './KeepAwakeToggle';
import { LarkQuickTriggerButton } from './LarkIcon';
import { Spinner } from './Loaders';
import { SelfUpdateWatcher } from './SelfUpdateNotice';
import {
  resolveServerUpdateBadge,
  SELF_UPDATE_QUERY_KEY,
  SELF_UPDATE_REFETCH_INTERVAL_MS,
  shortVersion,
  useSelfUpdateClientState,
  type UpdateBadgeState
} from './self-update-progress';
import { QuickThemeToggleButton } from './ThemeToggle';
import { QuickUpdateConfirmDialog } from './UpdateConfirmDialog';

/**
 * 侧栏底部状态栏的容器宽度断点（与 index.css 中的 `@container settings-footer` 规则一一对应）：
 * - `iconOnlyMaxWidth`：低于该容器宽度时隐藏「设置 / Settings」文本，收口为 5 枚对称图标按钮；
 * - `stackUpdateMaxWidth`：低于该容器宽度且存在更新/升级状态时，将更新提示提升为底栏顶部的全宽轻提示条；
 * - `hideUpdateVersionMaxWidth`：极窄宽度下隐藏顶部提示条中的次要版本号，防止长预发布版本发生截断。
 */
export const SIDEBAR_FOOTER_BREAKPOINTS = {
  zh: { iconOnlyMaxWidth: 227, stackUpdateMaxWidth: 315 },
  en: { iconOnlyMaxWidth: 261, stackUpdateMaxWidth: 357 },
  hideUpdateVersionMaxWidth: 231
} as const;

export type SidebarFooterLocaleBucket = 'zh' | 'en';

export type SidebarFooterLayoutMode = {
  localeBucket: SidebarFooterLocaleBucket;
  iconOnlySettings: boolean;
  stackUpdateBanner: boolean;
  showInlineVersion: boolean;
  showBannerVersion: boolean;
};

export function resolveSidebarFooterLocaleBucket(locale: Locale = getCurrentLocale()): SidebarFooterLocaleBucket {
  return locale.startsWith('zh') ? 'zh' : 'en';
}

/** 按容器宽度、语言与更新态计算侧栏底部栏的响应降级状态（与 CSS 容器查询保持一致）。 */
export function resolveSidebarFooterLayoutMode(
  containerWidth: number,
  locale: Locale,
  updateBadge: UpdateBadgeState
): SidebarFooterLayoutMode {
  const localeBucket = resolveSidebarFooterLocaleBucket(locale);
  const bp = SIDEBAR_FOOTER_BREAKPOINTS[localeBucket];
  const hasUpdate = updateBadge !== 'none';
  const stackUpdateBanner = hasUpdate && containerWidth <= bp.stackUpdateMaxWidth;
  return {
    localeBucket,
    iconOnlySettings: containerWidth <= bp.iconOnlyMaxWidth,
    stackUpdateBanner,
    showInlineVersion: !hasUpdate && containerWidth > bp.stackUpdateMaxWidth,
    showBannerVersion: stackUpdateBanner && containerWidth > SIDEBAR_FOOTER_BREAKPOINTS.hideUpdateVersionMaxWidth
  };
}

/** 生成左下角「设置」入口的 Hover Tooltip，同步呈现版本升级状态。 */
export function settingsCenterTooltipLabel(
  updateBadge: UpdateBadgeState | null | undefined,
  locale: Locale = getCurrentLocale()
): string {
  if (updateBadge === 'available') {
    return tWeb('settings.menu.tooltipAvailable', undefined, locale);
  }
  if (updateBadge === 'updating') {
    return tWeb('settings.menu.tooltipUpdating', undefined, locale);
  }
  return tWeb('settings.menu.tooltipDefault', undefined, locale);
}

/**
 * 侧栏底部极简设置入口：
 * - 点击「设置」直达统一「设置中心」模态大窗（不再弹出 15+ 项狭长菜单）；
 * - 同步展示服务端/桌面端更新徽标（「有新版本」/「正在更新…」），并常驻后台升级轮询守卫；
 * - 更新提示作为独立可点按钮按侧栏容器宽度自适应：宽侧栏单行紧凑胶囊、默认/窄侧栏自动折行到顶部的全宽轻提示条；
 * - 极窄侧栏隐藏「设置 / Settings」文本收口为 5 枚对称图标按钮，避免任何半字裁切与图标重叠；
 * - 右侧保留 4 枚高频快捷图标：保持唤醒、飞书与协同直达、浅/暗外观速切、手机扫码访问，全量统一 HoverTooltip。
 */
export function SettingsMenu({ webDenied, larkConfig, onOpenSettings, onOpenLark, onShare }: {
  webDenied: boolean;
  larkConfig?: Pick<LarkConfig, 'bots' | 'listeningDisabled'>;
  onOpenSettings(): void;
  onOpenLark(): void;
  onShare(): void;
}) {
  const locale = useLocale();
  const t = useT();
  const [updateConfirmOpen, setUpdateConfirmOpen] = useState(false);
  const desktopUpdate = useDesktopUpdate();
  const selfUpdateClient = useSelfUpdateClientState();
  const update = useQuery({
    queryKey: SELF_UPDATE_QUERY_KEY,
    queryFn: () => api.selfUpdateStatus(),
    enabled: !webDenied && !desktopUpdate.api,
    retry: false,
    refetchInterval: SELF_UPDATE_REFETCH_INTERVAL_MS,
    refetchOnWindowFocus: false
  });
  const updateBadge = desktopUpdate.api
    ? resolveDesktopUpdateBadge(desktopUpdate.state, desktopUpdate.installing)
    : resolveServerUpdateBadge(update.data, selfUpdateClient);
  const currentVersion = desktopUpdate.api ? desktopUpdate.state?.currentVersion : update.data?.currentVersion;
  const latestVersion = desktopUpdate.api
    ? desktopUpdate.state?.latestVersion
    : (selfUpdateClient.watch?.targetVersion ?? update.data?.latestVersion);
  const footerLocale = resolveSidebarFooterLocaleBucket(locale);
  const hasUpdate = updateBadge !== 'none';
  const shortCurrentVersion = currentVersion ? shortVersion(currentVersion) : undefined;
  const shortLatestVersion = latestVersion ? shortVersion(latestVersion) : undefined;
  const settingsTooltip = shortCurrentVersion && updateBadge === 'none'
    ? `${settingsCenterTooltipLabel(updateBadge, locale)} · v${shortCurrentVersion}`
    : shortLatestVersion && updateBadge === 'available'
      ? `${settingsCenterTooltipLabel(updateBadge, locale)} · v${shortLatestVersion}`
      : settingsCenterTooltipLabel(updateBadge, locale);
  const updateTriggerTooltip = updateBadge === 'updating'
    ? shortLatestVersion
      ? t('settings.menu.updateTooltipUpdating', { version: shortLatestVersion })
      : t('settings.menu.updateTooltipUpdatingNoVer')
    : shortLatestVersion
      ? t('settings.menu.updateTooltipAvailable', { version: shortLatestVersion })
      : t('settings.menu.updateTooltipAvailableNoVer');

  return (
    <div
      data-testid="settings-footer-bar"
      className="ui-settings-footer w-full min-w-0 shrink-0 overflow-hidden border-t border-zinc-200"
    >
      <SelfUpdateWatcher enabled={!webDenied}/>
      <div
        data-testid="settings-footer-row"
        data-footer-locale={footerLocale}
        data-has-update={hasUpdate ? 'true' : 'false'}
        className="ui-settings-footer-row flex w-full min-w-0 items-center gap-0.5 p-2"
      >
        <HoverTooltip content={settingsTooltip} side="top" align="start" hoverOnly>
          <button
            type="button"
            data-testid="settings-center-trigger"
            aria-label={t('settings.menu.label')}
            aria-haspopup="dialog"
            onClick={onOpenSettings}
            className="ui-settings-trigger ui-press flex h-9 min-w-0 flex-1 items-center gap-1.5 overflow-hidden rounded-lg px-2 text-[13.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 md:h-8"
          >
            <Settings size={16} className="shrink-0"/>
            <span data-testid="settings-center-label" className="ui-settings-label whitespace-nowrap">
              {t('settings.menu.label')}
            </span>
            {updateBadge === 'none' && shortCurrentVersion && (
              <span
                data-testid="settings-version-pill"
                className="ui-settings-version ml-auto truncate font-mono text-[10.5px] font-normal text-zinc-400"
              >
                v{shortCurrentVersion}
              </span>
            )}
          </button>
        </HoverTooltip>
        {hasUpdate && (
          <HoverTooltip content={updateTriggerTooltip} side="top" align="start" hoverOnly>
            <button
              type="button"
              data-testid="settings-update-trigger"
              data-update-state={updateBadge}
              aria-haspopup="dialog"
              onClick={() => setUpdateConfirmOpen(true)}
              className={`ui-settings-update-pill ui-press inline-flex shrink-0 items-center justify-center gap-1.5 overflow-hidden border font-medium transition-colors ${
                updateBadge === 'available'
                  ? 'border-emerald-200/80 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                  : 'border-zinc-200 bg-zinc-100/80 text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900'
              }`}
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                {updateBadge === 'updating' ? (
                  <Spinner size={11} label={t('settings.menu.updatingAria')} className="shrink-0 text-zinc-500"/>
                ) : (
                  <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 ui-status-pulse"/>
                )}
                <span data-testid="settings-update-label" className="whitespace-nowrap">
                  {updateBadge === 'updating' ? t('settings.menu.updating') : t('settings.menu.updateAvailable')}
                </span>
              </span>
              <span className="ui-settings-update-meta shrink-0 items-center gap-1">
                {updateBadge === 'available' && shortLatestVersion && (
                  <span
                    data-testid="settings-update-version"
                    className="ui-settings-update-version font-mono text-[10px] font-normal opacity-80"
                  >
                    v{shortLatestVersion}
                  </span>
                )}
                <ChevronRight size={12} aria-hidden="true" className="ui-settings-update-chevron shrink-0 opacity-75"/>
              </span>
            </button>
          </HoverTooltip>
        )}
        <KeepAwakeMenuButton enabled={!webDenied} side="top" testId="settings-keep-awake-trigger"/>
        <LarkQuickTriggerButton larkConfig={larkConfig} onClick={onOpenLark} side="top" testId="settings-lark-trigger"/>
        <QuickThemeToggleButton side="top"/>
        <HoverTooltip content={t('settings.menu.shareTooltip')} side="top">
          <button
            type="button"
            data-testid="settings-share-trigger"
            onClick={onShare}
            aria-label={t('settings.menu.shareAria')}
            className="ui-press grid h-9 w-9 shrink-0 place-items-center rounded-lg text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 md:h-8 md:w-8"
          >
            <Smartphone size={16}/>
          </button>
        </HoverTooltip>
      </div>
      <QuickUpdateConfirmDialog
        open={updateConfirmOpen}
        onClose={() => setUpdateConfirmOpen(false)}
        serverStatus={update.data}
        desktop={desktopUpdate.api ? {
          state: desktopUpdate.state,
          installing: desktopUpdate.installing,
          download: desktopUpdate.download,
          install: desktopUpdate.install
        } : undefined}
      />
    </div>
  );
}
