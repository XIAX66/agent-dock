import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Switch } from 'antd';
import { Coffee, RefreshCw } from 'lucide-react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import { api, type KeepAwakeStatus } from './api';
import { HoverTooltip } from './HoverTooltip';
import { getCurrentLocale, tWeb, useLocale, useT } from './i18n';
import { useToast } from './Toast';

export type KeepAwakeVisualState = 'on' | 'off' | 'unsupported' | 'loading' | 'error';

export function summarizeKeepAwakeState(
  input: {
    data?: KeepAwakeStatus;
    isLoading?: boolean;
    isError?: boolean;
    enabled: boolean;
  },
  locale: Locale = getCurrentLocale()
): {
  state: KeepAwakeVisualState;
  tooltip: string;
  badge: string;
  dotClass?: string;
} {
  if (!input.enabled) {
    return {
      state: 'unsupported',
      tooltip: tWeb('power.keepAwake.tooltipUnsupported', undefined, locale),
      badge: tWeb('power.keepAwake.statusUnsupported', undefined, locale)
    };
  }
  if (input.isError) {
    return {
      state: 'error',
      tooltip: tWeb('power.keepAwake.tooltipError', undefined, locale),
      badge: tWeb('power.keepAwake.statusError', undefined, locale),
      dotClass: 'bg-amber-500'
    };
  }
  if (input.isLoading && !input.data) {
    return {
      state: 'loading',
      tooltip: tWeb('power.keepAwake.tooltipLoading', undefined, locale),
      badge: tWeb('power.keepAwake.statusLoading', undefined, locale)
    };
  }
  if (!input.data?.supported) {
    return {
      state: 'unsupported',
      tooltip: tWeb('power.keepAwake.tooltipUnsupported', undefined, locale),
      badge: tWeb('power.keepAwake.statusUnsupported', undefined, locale)
    };
  }
  if (input.data.enabled) {
    return {
      state: 'on',
      tooltip: input.data.keepDisplay
        ? tWeb('power.keepAwake.tooltipOnDisplay', undefined, locale)
        : tWeb('power.keepAwake.tooltipOn', undefined, locale),
      badge: tWeb('power.keepAwake.statusOn', undefined, locale),
      dotClass: 'bg-emerald-500'
    };
  }
  return {
    state: 'off',
    tooltip: tWeb('power.keepAwake.tooltipOff', undefined, locale),
    badge: tWeb('power.keepAwake.statusOff', undefined, locale)
  };
}

/**
 * 「永不休眠」（macOS caffeinate）与「屏幕常亮」控制块。
 * 复用于侧栏左下角常驻快捷菜单与设置中心「系统与电源」区块：
 * - 不再在 loading / 查询失败 / 不支持环境下静默 `return null`，始终展示明确状态与原因；
 * - 两个开关共享串行 mutation scope，避免并发响应后写覆盖前写。
 */
export function KeepAwakeToggle({ enabled }: { enabled: boolean }) {
  const t = useT();
  const toast = useToast(8_000);
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ['keep-awake'],
    queryFn: api.keepAwakeStatus,
    enabled,
    retry: false,
    refetchOnWindowFocus: false
  });
  const toggle = useMutation({
    mutationFn: api.setKeepAwake,
    scope: { id: 'keep-awake' },
    onSuccess: next => qc.setQueryData(['keep-awake'], next),
    onError: error => { toast.show(error.message); void status.refetch(); }
  });

  const keepAwakeLabel = t('power.keepAwake.label');
  const keepDisplayLabel = t('power.keepDisplay.label');
  const data = status.data;

  if (!enabled) {
    return (
      <div className="py-2 text-[12px]" data-keep-awake-state="unsupported">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-zinc-700">{keepAwakeLabel}</span>
          <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[10.5px] font-medium text-zinc-500">
            {t('power.keepAwake.statusUnsupported')}
          </span>
        </div>
        <p className="mt-1 text-[11px] leading-4 text-zinc-400">
          {t('power.keepAwake.unsupportedHint')}
        </p>
      </div>
    );
  }

  if (status.isError) {
    const errorReason = status.error instanceof Error && status.error.message ? status.error.message : t('power.keepAwake.errorHint');
    return (
      <div className="py-2 text-[12px]" data-keep-awake-state="error">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-zinc-700">{keepAwakeLabel}</span>
          <button
            type="button"
            onClick={() => void status.refetch()}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-[11px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900"
          >
            <RefreshCw size={10}/>
            <span>{t('power.keepAwake.retry')}</span>
          </button>
        </div>
        <p className="mt-1 text-[11px] leading-4 text-amber-600">{errorReason}</p>
      </div>
    );
  }

  if (!data && status.isPending) {
    return (
      <div className="flex h-[34px] items-center justify-between gap-2 text-[12px]" data-keep-awake-state="loading">
        <span className="min-w-0 flex-1 truncate text-zinc-600">{keepAwakeLabel}</span>
        <span className="shrink-0 text-[11px] text-zinc-400">{t('power.keepAwake.statusLoading')}</span>
      </div>
    );
  }

  if (!data?.supported) {
    return (
      <div className="py-2 text-[12px]" data-keep-awake-state="unsupported">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-zinc-700">{keepAwakeLabel}</span>
          <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[10.5px] font-medium text-zinc-500">
            {t('power.keepAwake.statusUnsupported')}
          </span>
        </div>
        <p className="mt-1 text-[11px] leading-4 text-zinc-400">
          {data?.reason || t('power.keepAwake.unsupportedHint')}
        </p>
      </div>
    );
  }

  const pending = toggle.isPending;
  // 请求回来前先用刚提交的目标值，避免开关闪回旧状态。
  const checked = pending && toggle.variables?.enabled !== undefined ? toggle.variables.enabled : data.enabled;
  const keepDisplay = pending && toggle.variables?.keepDisplay !== undefined ? toggle.variables.keepDisplay : data.keepDisplay;
  const mainPending = pending && toggle.variables?.enabled !== undefined;
  const displayPending = pending && toggle.variables?.keepDisplay !== undefined;

  return <>
    <div className="flex min-h-[44px] items-center gap-2 py-1 text-[13px] sm:min-h-0 sm:h-[34px] sm:py-0 sm:text-[12px]" data-keep-awake-state={checked ? 'on' : 'off'}>
      <HoverTooltip content={t('power.keepAwake.tooltip')}>
        <span className="min-w-0 flex-1 truncate">{keepAwakeLabel}</span>
      </HoverTooltip>
      <Switch size="small" className="!ml-auto shrink-0" aria-label={keepAwakeLabel} checked={checked} loading={mainPending} disabled={displayPending} onChange={value => toggle.mutate({ enabled: value })}/>
    </div>
    <div className={`flex min-h-[44px] items-center gap-2 py-1 text-[13px] transition-opacity sm:min-h-0 sm:h-[34px] sm:py-0 sm:text-[12px] ${checked ? '' : 'opacity-50'}`}>
      <HoverTooltip content={t('power.keepDisplay.tooltip')}>
        <span className="min-w-0 flex-1 truncate">{keepDisplayLabel}</span>
      </HoverTooltip>
      <Switch size="small" className="!ml-auto shrink-0" aria-label={t('power.keepDisplay.aria')} disabled={!checked || mainPending} checked={keepDisplay} loading={displayPending} onChange={value => toggle.mutate({ keepDisplay: value })}/>
    </div>
    {toast.toast}
  </>;
}

/**
 * 侧栏左下角常驻「永不休眠」图标按钮与轻量浮层菜单（#32）：
 * - 展开侧栏、收起细条、移动端抽屉均可一键触达，无需进入多层设置页；
 * - 实时用咖啡图标 + 绿点徽标呈现开启状态，不支持或失败时同样清晰展示原因与重试。
 */
export function KeepAwakeMenuButton({
  enabled,
  compact = false,
  side = 'top',
  testId = 'settings-keep-awake-trigger'
}: {
  enabled: boolean;
  compact?: boolean;
  side?: 'top' | 'right';
  testId?: string;
}) {
  const t = useT();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState<{ left: number; bottom: number }>({ left: 12, bottom: 52 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const status = useQuery({
    queryKey: ['keep-awake'],
    queryFn: api.keepAwakeStatus,
    enabled,
    retry: false,
    refetchOnWindowFocus: false
  });

  const updatePopoverPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    const popoverWidth = 256;
    const margin = 8;
    if (compact) {
      const left = Math.min(window.innerWidth - popoverWidth - margin, rect.right + 8);
      const bottom = Math.max(margin, window.innerHeight - rect.bottom);
      setPopoverStyle({ left: Math.max(margin, left), bottom });
    } else {
      const preferredLeft = rect.left + rect.width / 2 - popoverWidth / 2;
      const clampedLeft = Math.max(margin, Math.min(window.innerWidth - popoverWidth - margin, preferredLeft));
      const bottom = Math.max(margin, window.innerHeight - rect.top + 8);
      setPopoverStyle({ left: clampedLeft, bottom });
    }
  }, [compact]);

  useEffect(() => {
    if (!open) return;
    updatePopoverPosition();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('resize', updatePopoverPosition);
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', updatePopoverPosition);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, updatePopoverPosition]);

  const summary = summarizeKeepAwakeState(
    {
      data: status.data,
      isLoading: status.isPending,
      isError: status.isError,
      enabled
    },
    locale
  );

  const badgeToneClass = summary.state === 'on'
    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
    : summary.state === 'error'
      ? 'bg-amber-50 text-amber-700 border-amber-200'
      : 'bg-zinc-100 text-zinc-500 border-zinc-200';

  const buttonToneClass = open
    ? 'bg-zinc-100 text-zinc-900'
    : summary.state === 'on'
      ? 'text-emerald-600 hover:bg-zinc-100 hover:text-emerald-700'
      : summary.state === 'unsupported'
        ? 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700'
        : compact
          ? 'text-zinc-500 hover:bg-white hover:text-zinc-900'
          : 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900';

  const popoverNode = open ? (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t('power.keepAwake.menuAria')}
      data-testid="keep-awake-popover"
      style={{ left: popoverStyle.left, bottom: popoverStyle.bottom }}
      className="ui-popover fixed z-[65] w-[256px] rounded-xl border border-zinc-200 bg-white p-3 text-zinc-900 shadow-[0_14px_36px_rgba(12,13,16,.18)]"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-zinc-100 pb-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Coffee size={14} className={summary.state === 'on' ? 'shrink-0 text-emerald-600' : 'shrink-0 text-zinc-500'}/>
          <span className="truncate text-[12.5px] font-semibold text-zinc-900">{t('power.keepAwake.label')}</span>
        </div>
        <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${badgeToneClass}`}>
          {summary.badge}
        </span>
      </div>
      <KeepAwakeToggle enabled={enabled}/>
      {summary.state === 'on' || summary.state === 'off' ? (
        <p className="mt-1.5 border-t border-zinc-100 pt-2 text-[10.5px] leading-4 text-zinc-400">
          {t('power.keepAwake.footerHint')}
        </p>
      ) : null}
    </div>
  ) : null;

  return (
    <div className="relative shrink-0">
      <HoverTooltip content={summary.tooltip} side={side}>
        <button
          ref={triggerRef}
          type="button"
          data-testid={testId}
          data-keep-awake-status={summary.state}
          aria-label={t('power.keepAwake.menuAria')}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(current => !current)}
          className={`ui-press relative grid shrink-0 place-items-center rounded-lg transition-colors ${compact ? 'h-8 w-8' : 'h-9 w-9 md:h-8 md:w-8'} ${buttonToneClass}`}
        >
          <Coffee size={compact ? 15 : 16}/>
          {summary.dotClass && (
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full ring-2 ring-white ${summary.dotClass} ${summary.state === 'on' ? 'ui-status-pulse' : ''}`}
            />
          )}
        </button>
      </HoverTooltip>
      {popoverNode && typeof document !== 'undefined' && document.body ? createPortal(popoverNode, document.body) : popoverNode}
    </div>
  );
}
