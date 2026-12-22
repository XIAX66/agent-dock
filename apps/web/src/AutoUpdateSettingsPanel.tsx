import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Switch, TimePicker } from 'antd';
import dayjs from 'dayjs';
import { AlertTriangle, ChevronDown, Clock, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  DEFAULT_AUTO_UPDATE_POLICY,
  isOvernightAutoUpdateWindow,
  totalBusyWorkloadCount,
  type Locale
} from '@agent-dock/agent-dock-shared';
import {
  api,
  type AutoUpdatePolicyInput,
  type SelfUpdateStatus
} from './api';
import { CustomSelect } from './CustomSelect';
import { desktopUpdateApi } from './desktop-update';
import { Disclosure } from './Disclosure';
import { formatLocalizedRelativeTime, getCurrentLocale, tWeb, useLocale, useT } from './i18n';
import { useIsTouchOrMobile } from './mobile-ui';
import {
  SELF_UPDATE_QUERY_KEY,
  SELF_UPDATE_REFETCH_INTERVAL_MS,
  shortVersion
} from './self-update-progress';
import { SettingsStatusPill, type SettingsStatusTone } from './settings/SettingsPrimitives';
import { useToast } from './Toast';

const CHECK_INTERVAL_OPTIONS = [15, 30, 60, 180, 360, 720, 1440] as const;
const IDLE_MINUTE_OPTIONS = [0, 2, 5, 10, 15, 30, 60] as const;
const MAX_DEFER_OPTIONS = [0, 30, 60, 120, 240, 720, 1440] as const;

export function formatAutoUpdateScheduleTime(ts: number | undefined, locale: Locale = getCurrentLocale()): string {
  if (!ts) return '-';
  try {
    return new Intl.DateTimeFormat(locale === 'en-US' ? 'en-US' : 'zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString();
  }
}

export function summarizeAutoUpdateBadge(
  status: SelfUpdateStatus,
  locale: Locale = getCurrentLocale()
): { label: string; tone: SettingsStatusTone; dot?: boolean; pulse?: boolean } {
  if (status.runtime === 'desktop') {
    return { label: tWeb('settings.autoUpdate.badgeDesktop', undefined, locale), tone: 'neutral' };
  }
  if (status.updating) {
    return { label: tWeb('settings.autoUpdate.badgeUpdating', undefined, locale), tone: 'info', dot: true, pulse: true };
  }
  const policy = status.policy ?? DEFAULT_AUTO_UPDATE_POLICY;
  if (policy.autoInstall && status.canUpdate) {
    return { label: tWeb('settings.autoUpdate.badgeAutoInstall', undefined, locale), tone: 'ok', dot: true };
  }
  if (policy.autoCheck) {
    return { label: tWeb('settings.autoUpdate.badgeCheckOnly', undefined, locale), tone: 'info', dot: true };
  }
  return { label: tWeb('settings.autoUpdate.badgeManual', undefined, locale), tone: 'neutral' };
}

export function summarizeAutoUpdateResult(
  status: SelfUpdateStatus,
  locale: Locale = getCurrentLocale()
): string {
  const state = status.autoUpdate;
  if (!state) {
    return status.updateAvailable && status.latestVersion
      ? tWeb('settings.autoUpdate.actionAvailable', { version: shortVersion(status.latestVersion) }, locale)
      : tWeb('settings.autoUpdate.actionIdle', undefined, locale);
  }
  if (status.updating || state.lastAction === 'installing') {
    return tWeb('settings.autoUpdate.actionInstalling', undefined, locale);
  }
  switch (state.lastSkipReason) {
    case 'busy':
      return tWeb('settings.autoUpdate.skipBusy', { count: Math.max(1, totalBusyWorkloadCount(state.workload)) }, locale);
    case 'idle_cooldown':
      return tWeb('settings.autoUpdate.skipIdleCooldown', undefined, locale);
    case 'outside_window':
      return tWeb('settings.autoUpdate.skipOutsideWindow', undefined, locale);
    case 'backoff':
      return tWeb('settings.autoUpdate.skipBackoff', { count: Math.max(1, state.consecutiveFailures) }, locale);
    case 'version_blocked':
      return tWeb(
        'settings.autoUpdate.skipVersionBlocked',
        { version: shortVersion(state.blockedVersion ?? status.latestVersion ?? ''), count: Math.max(1, state.consecutiveFailures) },
        locale
      );
    case 'requires_daemon':
      return tWeb('settings.autoUpdate.skipRequiresDaemon', undefined, locale);
    case 'update_in_progress':
      return tWeb('settings.autoUpdate.skipUpdateInProgress', undefined, locale);
    case 'check_failed':
      return tWeb('settings.autoUpdate.actionFailed', undefined, locale);
    case 'up_to_date':
      return tWeb('settings.autoUpdate.actionUpToDate', undefined, locale);
    case 'auto_install_disabled':
      if (status.updateAvailable && status.latestVersion) {
        return tWeb('settings.autoUpdate.actionAvailable', { version: shortVersion(status.latestVersion) }, locale);
      }
      return tWeb('settings.autoUpdate.actionUpToDate', undefined, locale);
    default:
      break;
  }
  if (state.lastAction === 'failed') {
    return tWeb('settings.autoUpdate.actionFailed', undefined, locale);
  }
  if (state.lastAction === 'update_available' && status.latestVersion) {
    return tWeb('settings.autoUpdate.actionAvailable', { version: shortVersion(status.latestVersion) }, locale);
  }
  if (state.lastAction === 'checked_up_to_date') {
    return tWeb('settings.autoUpdate.actionUpToDate', undefined, locale);
  }
  if (status.policy?.autoCheck) {
    return tWeb('settings.autoUpdate.actionScheduledPending', undefined, locale);
  }
  return tWeb('settings.autoUpdate.actionIdle', undefined, locale);
}

function formatIntervalLabel(minutes: number, locale: Locale): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    return tWeb('settings.autoUpdate.intervalHours', { hours: minutes / 60 }, locale);
  }
  return tWeb('settings.autoUpdate.intervalMinutes', { minutes }, locale);
}

function formatDurationLabel(minutes: number, locale: Locale): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    return tWeb('settings.autoUpdate.durationHours', { hours: minutes / 60 }, locale);
  }
  return tWeb('settings.autoUpdate.durationMinutes', { minutes }, locale);
}

function registryHostLabel(registry: string | undefined): string | undefined {
  if (!registry) return undefined;
  try { return new URL(registry).host; }
  catch { return registry; }
}

/**
 * 可选自动更新策略面板（#130）：
 * - 默认严格关闭（opt-in），仅在 daemon 形态开放「自动安装并安全重启」；
 * - 与 SelfUpdateNotice 共享同一份 SELF_UPDATE_QUERY_KEY 状态，操作即时热生效；
 * - 清晰展示当前通道/源、上次检查、下次计划时间与最近推迟/退避原因。
 */
export function AutoUpdateSettingsPanel({ enabled }: { enabled: boolean }) {
  if (desktopUpdateApi()) return null;
  return <ServerAutoUpdateSettingsPanel enabled={enabled}/>;
}

function ServerAutoUpdateSettingsPanel({ enabled }: { enabled: boolean }) {
  const t = useT();
  const locale = useLocale();
  const isTouchOrMobile = useIsTouchOrMobile();
  const toast = useToast(6_000);
  const qc = useQueryClient();

  const statusQuery = useQuery({
    queryKey: SELF_UPDATE_QUERY_KEY,
    queryFn: () => api.selfUpdateStatus(),
    enabled,
    retry: false,
    refetchInterval: SELF_UPDATE_REFETCH_INTERVAL_MS,
    refetchOnWindowFocus: false
  });

  const data = statusQuery.data;
  const policy = data?.policy ?? DEFAULT_AUTO_UPDATE_POLICY;
  const autoState = data?.autoUpdate;

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [windowStartDraft, setWindowStartDraft] = useState(policy.window.start);
  const [windowEndDraft, setWindowEndDraft] = useState(policy.window.end);
  const [distTagDraft, setDistTagDraft] = useState(policy.distTag ?? '');
  const [registryDraft, setRegistryDraft] = useState(policy.registry ?? '');
  const [timezoneDraft, setTimezoneDraft] = useState(policy.window.timezone ?? '');
  const [formError, setFormError] = useState<string | undefined>(undefined);

  useEffect(() => {
    setWindowStartDraft(policy.window.start);
    setWindowEndDraft(policy.window.end);
    setDistTagDraft(policy.distTag ?? '');
    setRegistryDraft(policy.registry ?? '');
    setTimezoneDraft(policy.window.timezone ?? '');
  }, [policy.window.start, policy.window.end, policy.distTag, policy.registry, policy.window.timezone]);

  const saveMutation = useMutation({
    mutationFn: (patch: AutoUpdatePolicyInput) => api.saveAutoUpdatePolicy(patch),
    scope: { id: 'auto-update-policy' },
    onMutate: () => { setFormError(undefined); },
    onSuccess: (next, variables) => {
      qc.setQueryData(SELF_UPDATE_QUERY_KEY, next);
      if (variables.resetBackoff) {
        toast.show(t('settings.autoUpdate.backoffClearedToast'), 'info');
      } else {
        toast.show(t('settings.autoUpdate.savedToast'), 'info');
      }
    },
    onError: error => {
      const message = error instanceof Error ? error.message : String(error);
      setFormError(message);
      toast.show(message);
    }
  });

  if (!enabled || !data) return null;

  const badge = summarizeAutoUpdateBadge(data, locale);
  const busy = saveMutation.isPending;

  if (data.runtime === 'desktop') {
    return (
      <div data-testid="auto-update-settings-panel" className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <ShieldCheck size={14} className="shrink-0 text-zinc-500"/>
            <span className="truncate text-[13px] font-medium text-zinc-900">{t('settings.autoUpdate.title')}</span>
          </div>
          <SettingsStatusPill tone={badge.tone} size="xs">{badge.label}</SettingsStatusPill>
        </div>
        <p className="text-[12px] leading-5 text-zinc-500">{t('settings.autoUpdate.desktopManagedHint')}</p>
      </div>
    );
  }

  const isDaemon = data.canUpdate && data.runtime !== 'foreground';
  const effectiveDistTag = autoState?.effectiveDistTag ?? data.distTag;
  const effectiveTimezone = autoState?.effectiveTimezone ?? 'UTC';
  const customRegistryHost = registryHostLabel(autoState?.effectiveRegistry);
  const overnight = isOvernightAutoUpdateWindow({ start: windowStartDraft, end: windowEndDraft });
  const nextScheduledTs = policy.autoCheck
    ? (policy.autoInstall && autoState?.nextAttemptAt ? autoState.nextAttemptAt : autoState?.nextCheckAt)
    : undefined;
  const resultSummary = summarizeAutoUpdateResult(data, locale);
  const hasBackoffOrBlock = Boolean(autoState?.blockedVersion || (autoState?.backoffUntil && autoState.backoffUntil > Date.now()));
  const advancedDirty = distTagDraft.trim() !== (policy.distTag ?? '')
    || registryDraft.trim() !== (policy.registry ?? '')
    || timezoneDraft.trim() !== (policy.window.timezone ?? '');

  const commitWindowTime = (nextStart: string, nextEnd: string) => {
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(nextStart) || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(nextEnd)) return;
    if (nextStart === policy.window.start && nextEnd === policy.window.end) return;
    saveMutation.mutate({ window: { start: nextStart, end: nextEnd } });
  };

  const handleSaveAdvanced = () => {
    saveMutation.mutate({
      distTag: distTagDraft.trim() || null,
      registry: registryDraft.trim() || null,
      window: { timezone: timezoneDraft.trim() || null }
    });
  };

  return (
    <div data-testid="auto-update-settings-panel" className="space-y-3 text-[12px]">
      {/* 头部标题与运行态胶囊 */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <ShieldCheck size={14} className="shrink-0 text-zinc-500"/>
            <span className="text-[13px] font-medium text-zinc-900">{t('settings.autoUpdate.title')}</span>
          </div>
          <p className="mt-0.5 text-[12px] leading-5 text-zinc-500">{t('settings.autoUpdate.desc')}</p>
        </div>
        <SettingsStatusPill tone={badge.tone} dot={Boolean(badge.dot)} pulse={Boolean(badge.pulse)} size="xs">
          {badge.label}
        </SettingsStatusPill>
      </div>

      {/* 前台模式明确提示 */}
      {data.runtime === 'foreground' && (
        <div
          data-testid="auto-update-foreground-warning"
          className="flex items-start gap-2 rounded-xl border border-amber-200/80 bg-amber-50/75 px-3 py-2 text-[12px] leading-5 text-amber-800"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-600"/>
          <span className="min-w-0 flex-1">{t('settings.autoUpdate.foregroundWarn')}</span>
        </div>
      )}

      {/* 开关 1：后台定时检查 */}
      <div className="space-y-2.5 rounded-xl border border-zinc-200/80 bg-white px-3 py-2.5">
        <div className="flex min-h-[40px] items-center justify-between gap-3 sm:min-h-0">
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-medium text-zinc-900">{t('settings.autoUpdate.autoCheckLabel')}</div>
            <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">{t('settings.autoUpdate.autoCheckDesc')}</div>
          </div>
          <Switch
            size="small"
            className="shrink-0"
            data-testid="auto-update-check-switch"
            aria-label={t('settings.autoUpdate.autoCheckLabel')}
            checked={policy.autoCheck}
            disabled={busy}
            onChange={checked => saveMutation.mutate({ autoCheck: checked })}
          />
        </div>

        {policy.autoCheck && (
          <div className="space-y-2.5 border-t border-zinc-100 pt-2.5">
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
              <label htmlFor="auto-update-interval" className="text-[12px] text-zinc-700">
                {t('settings.autoUpdate.intervalLabel')}
              </label>
              <CustomSelect
                id="auto-update-interval"
                testId="auto-update-interval-select"
                ariaLabel={t('settings.autoUpdate.intervalLabel')}
                value={String(policy.checkIntervalMinutes)}
                disabled={busy}
                onChange={val => saveMutation.mutate({ checkIntervalMinutes: Number(val) })}
                options={CHECK_INTERVAL_OPTIONS.map(minutes => ({
                  value: String(minutes),
                  label: formatIntervalLabel(minutes, locale)
                }))}
                className="h-9 w-full text-[12px] text-zinc-800 sm:h-7 sm:w-auto sm:min-w-[140px]"
              />
            </div>

            <div className="flex min-h-[36px] items-center justify-between gap-3 sm:min-h-0">
              <div className="min-w-0 flex-1">
                <div className="text-[12px] font-medium text-zinc-800">{t('settings.autoUpdate.notifyLabel')}</div>
                <div className="text-[11px] leading-4 text-zinc-500">{t('settings.autoUpdate.notifyDesc')}</div>
              </div>
              <Switch
                size="small"
                className="shrink-0"
                data-testid="auto-update-notify-switch"
                aria-label={t('settings.autoUpdate.notifyLabel')}
                checked={policy.notifyOnAvailable}
                disabled={busy}
                onChange={checked => saveMutation.mutate({ notifyOnAvailable: checked })}
              />
            </div>
          </div>
        )}
      </div>

      {/* 开关 2：空闲/时间窗自动安装重启（仅 daemon） */}
      <div className={`space-y-2.5 rounded-xl border border-zinc-200/80 bg-white px-3 py-2.5 ${!isDaemon ? 'opacity-65' : ''}`}>
        <div className="flex min-h-[40px] items-center justify-between gap-3 sm:min-h-0">
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-medium text-zinc-900">{t('settings.autoUpdate.autoInstallLabel')}</div>
            <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">{t('settings.autoUpdate.autoInstallDesc')}</div>
          </div>
          <Switch
            size="small"
            className="shrink-0"
            data-testid="auto-update-install-switch"
            aria-label={t('settings.autoUpdate.autoInstallLabel')}
            checked={policy.autoInstall && isDaemon}
            disabled={busy || !isDaemon}
            onChange={checked => saveMutation.mutate({ autoInstall: checked })}
          />
        </div>

        {policy.autoInstall && isDaemon && (
          <div className="space-y-2.5 border-t border-zinc-100 pt-2.5">
            {/* 空闲静默阈值 */}
            <div className="flex min-h-[36px] items-center justify-between gap-3 sm:min-h-0">
              <div className="min-w-0 flex-1">
                <div className="text-[12px] font-medium text-zinc-800">{t('settings.autoUpdate.onlyWhenIdleLabel')}</div>
                <div className="text-[11px] leading-4 text-zinc-500">{t('settings.autoUpdate.onlyWhenIdleDesc')}</div>
              </div>
              <Switch
                size="small"
                className="shrink-0"
                data-testid="auto-update-idle-switch"
                aria-label={t('settings.autoUpdate.onlyWhenIdleLabel')}
                checked={policy.onlyWhenIdle}
                disabled={busy}
                onChange={checked => saveMutation.mutate({ onlyWhenIdle: checked })}
              />
            </div>

            {policy.onlyWhenIdle && (
              <div className="flex flex-col gap-1.5 pl-0 sm:flex-row sm:items-center sm:justify-between">
                <label htmlFor="auto-update-idle-minutes" className="text-[12px] text-zinc-700">
                  {t('settings.autoUpdate.idleMinutesLabel')}
                </label>
                <CustomSelect
                  id="auto-update-idle-minutes"
                  testId="auto-update-idle-select"
                  ariaLabel={t('settings.autoUpdate.idleMinutesLabel')}
                  value={String(policy.idleMinutes)}
                  disabled={busy}
                  onChange={val => saveMutation.mutate({ idleMinutes: Number(val) })}
                  options={IDLE_MINUTE_OPTIONS.map(minutes => ({
                    value: String(minutes),
                    label: minutes === 0
                      ? t('settings.autoUpdate.idleImmediate')
                      : t('settings.autoUpdate.idleMinutes', { minutes })
                  }))}
                  className="h-9 w-full text-[12px] text-zinc-800 sm:h-7 sm:w-auto sm:min-w-[140px]"
                />
              </div>
            )}

            {/* 安装时间窗 */}
            <div className="border-t border-zinc-100 pt-2.5">
              <div className="flex min-h-[36px] items-center justify-between gap-3 sm:min-h-0">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[12px] font-medium text-zinc-800">{t('settings.autoUpdate.windowLabel')}</span>
                    {policy.window.enabled && overnight && (
                      <SettingsStatusPill tone="accent" size="xs">{t('settings.autoUpdate.windowOvernight')}</SettingsStatusPill>
                    )}
                    {policy.window.enabled && autoState && (
                      <SettingsStatusPill tone={autoState.inWindow ? 'ok' : 'neutral'} size="xs">
                        {autoState.inWindow ? t('settings.autoUpdate.windowStatusIn') : t('settings.autoUpdate.windowStatusOut')}
                      </SettingsStatusPill>
                    )}
                  </div>
                  <div className="text-[11px] leading-4 text-zinc-500">{t('settings.autoUpdate.windowDesc')}</div>
                </div>
                <Switch
                  size="small"
                  className="shrink-0"
                  data-testid="auto-update-window-switch"
                  aria-label={t('settings.autoUpdate.windowLabel')}
                  checked={policy.window.enabled}
                  disabled={busy}
                  onChange={checked => saveMutation.mutate({ window: { enabled: checked } })}
                />
              </div>

              {policy.window.enabled && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1.5">
                    <Clock size={13} className="shrink-0 text-zinc-400"/>
                    <TimePicker
                      data-testid="auto-update-window-start"
                      aria-label={t('settings.autoUpdate.windowStartAria')}
                      format="HH:mm"
                      minuteStep={5}
                      needConfirm={false}
                      allowClear={false}
                      showNow={false}
                      size="small"
                      disabled={busy}
                      inputReadOnly={isTouchOrMobile}
                      placeholder="00:00"
                      value={windowStartDraft ? dayjs(windowStartDraft, 'HH:mm') : null}
                      onChange={val => {
                        const value = val ? val.format('HH:mm') : '';
                        setWindowStartDraft(value);
                        commitWindowTime(value, windowEndDraft);
                      }}
                      className="h-9 w-[108px] font-mono sm:h-7 sm:w-[96px]"
                    />
                    <span className="text-zinc-400">–</span>
                    <TimePicker
                      data-testid="auto-update-window-end"
                      aria-label={t('settings.autoUpdate.windowEndAria')}
                      format="HH:mm"
                      minuteStep={5}
                      needConfirm={false}
                      allowClear={false}
                      showNow={false}
                      size="small"
                      disabled={busy}
                      inputReadOnly={isTouchOrMobile}
                      placeholder="06:00"
                      value={windowEndDraft ? dayjs(windowEndDraft, 'HH:mm') : null}
                      onChange={val => {
                        const value = val ? val.format('HH:mm') : '';
                        setWindowEndDraft(value);
                        commitWindowTime(windowStartDraft, value);
                      }}
                      className="h-9 w-[108px] font-mono sm:h-7 sm:w-[96px]"
                    />
                  </div>
                  <span className="text-[11px] text-zinc-500">
                    {t('settings.autoUpdate.windowTimezone', { timezone: effectiveTimezone })}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 高级设置（最长排空等待 / 自定义通道 / 自定义 npm/bnpm 源 / 自定义时区） */}
      <div className="rounded-xl border border-zinc-200/80 bg-white">
        <button
          type="button"
          data-testid="auto-update-advanced-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen(open => !open)}
          className="flex min-h-[40px] w-full items-center justify-between gap-2 px-3 py-2 text-left text-[12px] font-medium text-zinc-700 transition-colors hover:text-zinc-900 sm:min-h-0"
        >
          <span className="truncate">{t('settings.autoUpdate.advancedTitle')}</span>
          <ChevronDown size={14} className={`shrink-0 text-zinc-400 transition-transform duration-150 ${advancedOpen ? 'rotate-180' : ''}`}/>
        </button>
        <Disclosure open={advancedOpen}>
          <div className="space-y-3 border-t border-zinc-100 px-3 py-3">
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <label htmlFor="auto-update-max-defer" className="text-[12px] font-medium text-zinc-800">
                  {t('settings.autoUpdate.maxDeferLabel')}
                </label>
                <div className="text-[11px] leading-4 text-zinc-500">{t('settings.autoUpdate.maxDeferDesc')}</div>
              </div>
              <CustomSelect
                id="auto-update-max-defer"
                testId="auto-update-max-defer-select"
                ariaLabel={t('settings.autoUpdate.maxDeferLabel')}
                value={String(policy.maxDeferMinutes)}
                disabled={busy}
                onChange={val => saveMutation.mutate({ maxDeferMinutes: Number(val) })}
                options={MAX_DEFER_OPTIONS.map(minutes => ({
                  value: String(minutes),
                  label: minutes === 0
                    ? t('settings.autoUpdate.maxDeferUnlimited')
                    : formatDurationLabel(minutes, locale)
                }))}
                className="h-9 w-full shrink-0 text-[12px] text-zinc-800 sm:h-7 sm:w-auto sm:min-w-[140px]"
              />
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="auto-update-dist-tag" className="block text-[11.5px] font-medium text-zinc-700">
                  {t('settings.autoUpdate.distTagLabel')}
                </label>
                <input
                  id="auto-update-dist-tag"
                  data-testid="auto-update-dist-tag-input"
                  type="text"
                  value={distTagDraft}
                  disabled={busy}
                  onChange={event => setDistTagDraft(event.target.value)}
                  placeholder={t('settings.autoUpdate.distTagPlaceholder', { distTag: data.distTag })}
                  className="h-9 w-full rounded-lg border border-zinc-200 bg-white px-2.5 font-mono text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:border-zinc-400 focus:outline-none sm:h-8"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="auto-update-timezone" className="block text-[11.5px] font-medium text-zinc-700">
                  {t('settings.autoUpdate.timezoneLabel')}
                </label>
                <input
                  id="auto-update-timezone"
                  data-testid="auto-update-timezone-input"
                  type="text"
                  value={timezoneDraft}
                  disabled={busy}
                  onChange={event => setTimezoneDraft(event.target.value)}
                  placeholder={t('settings.autoUpdate.timezonePlaceholder', { timezone: effectiveTimezone })}
                  className="h-9 w-full rounded-lg border border-zinc-200 bg-white px-2.5 font-mono text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:border-zinc-400 focus:outline-none sm:h-8"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="auto-update-registry" className="block text-[11.5px] font-medium text-zinc-700">
                {t('settings.autoUpdate.registryLabel')}
              </label>
              <input
                id="auto-update-registry"
                data-testid="auto-update-registry-input"
                type="url"
                value={registryDraft}
                disabled={busy}
                onChange={event => setRegistryDraft(event.target.value)}
                placeholder={t('settings.autoUpdate.registryPlaceholder')}
                className="h-9 w-full rounded-lg border border-zinc-200 bg-white px-2.5 font-mono text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:border-zinc-400 focus:outline-none sm:h-8"
              />
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                data-testid="auto-update-save-advanced-btn"
                disabled={busy || !advancedDirty}
                onClick={handleSaveAdvanced}
                className="ui-press h-9 rounded-lg border border-zinc-200 bg-zinc-900 px-3 text-[12px] font-medium text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-45 sm:h-7"
              >
                {t('settings.autoUpdate.saveAdvancedBtn')}
              </button>
            </div>
          </div>
        </Disclosure>
      </div>

      {/* 可观测状态摘要 */}
      <div
        data-testid="auto-update-status-summary"
        className="grid grid-cols-1 gap-x-4 gap-y-2 rounded-xl border border-zinc-200/75 bg-zinc-50/75 px-3 py-2.5 text-[11.5px] sm:grid-cols-2"
      >
        <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:gap-0.5">
          <span className="text-zinc-400">{t('settings.autoUpdate.statusChannel')}</span>
          <span className="truncate font-mono text-zinc-800">
            {effectiveDistTag}{customRegistryHost ? ` · ${customRegistryHost}` : ''}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:gap-0.5">
          <span className="text-zinc-400">{t('settings.autoUpdate.statusLastCheck')}</span>
          <span className="truncate text-zinc-700">
            {data.checkedAt
              ? formatLocalizedRelativeTime(new Date(data.checkedAt).toISOString(), Date.now(), locale)
              : t('settings.autoUpdate.statusNever')}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:gap-0.5">
          <span className="text-zinc-400">{t('settings.autoUpdate.statusNextRun')}</span>
          <span className="truncate font-mono text-zinc-700">
            {nextScheduledTs
              ? formatAutoUpdateScheduleTime(nextScheduledTs, locale)
              : t('settings.autoUpdate.statusManual')}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:gap-0.5">
          <span className="text-zinc-400">{t('settings.autoUpdate.statusLastResult')}</span>
          <span className="truncate text-zinc-800" data-testid="auto-update-last-result">
            {resultSummary}
          </span>
        </div>
      </div>

      {/* 排空超时提示 */}
      {autoState?.deferTimedOut && data.latestVersion && (
        <div className="flex items-start gap-2 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3 py-2 text-[11.5px] leading-5 text-amber-800">
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-600"/>
          <span className="min-w-0 flex-1">
            {t('settings.autoUpdate.deferTimeoutWarn', { version: shortVersion(data.latestVersion) })}
          </span>
        </div>
      )}

      {/* 失败原因 / 校验错误 / 退避重置入口 */}
      {(formError || data.lastError || data.checkError || hasBackoffOrBlock) && (
        <div
          data-testid="auto-update-error-box"
          className="space-y-2 rounded-xl border border-red-200/80 bg-red-50/70 px-3 py-2 text-[11.5px] leading-5 text-red-700"
        >
          {(formError || data.lastError || data.checkError) && (
            <div className="break-words">{formError || data.lastError || data.checkError}</div>
          )}
          {hasBackoffOrBlock && isDaemon && (
            <button
              type="button"
              data-testid="auto-update-reset-backoff-btn"
              disabled={busy}
              onClick={() => saveMutation.mutate({ resetBackoff: true })}
              className="ui-press inline-flex h-8 items-center gap-1.5 rounded-lg border border-red-200 bg-white px-2.5 text-[11.5px] font-medium text-red-700 transition-colors hover:bg-red-50 disabled:opacity-50 sm:h-7"
            >
              <RefreshCw size={12}/>
              <span>{t('settings.autoUpdate.resetBackoffBtn')}</span>
            </button>
          )}
        </div>
      )}

      {toast.toast && typeof document !== 'undefined' && document.body ? createPortal(toast.toast, document.body) : toast.toast}
    </div>
  );
}
