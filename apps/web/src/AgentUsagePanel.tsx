import { useState } from 'react';
import { Activity, AlertCircle, AlertTriangle, ArrowLeftRight, ChevronDown, Clock, RefreshCw, Users, Wallet } from 'lucide-react';
import { WebAccessDeniedError, type AgentUsageWindow, type UsageAccountSummary, type UsageGatewayStats } from './api';
import { formatTokens } from './composer-utils';
import { HoverTooltip, HoverTooltipText } from './HoverTooltip';
import { UsageSourceBadge } from './UsageSourceBadge';
import { useElapsedNow } from './useElapsedNow';
import {
  AGENT_USAGE_CACHE_TTL_MS,
  clampPercent,
  formatQuotaResetClock,
  formatQuotaResetCountdown,
  formatQuotaRunsOutCountdown,
  formatUpdatedAt,
  quotaAgentDisplayName,
  quotaUsageTone,
  useAgentUsage,
  type AgentQuotaData,
  type QuotaAgentId,
  type QuotaTone,
  type UsageSourcePreference
} from './agent-usage-cache';
import { bi, useBi } from './i18n';

const barToneClass: Record<QuotaTone, string> = {
  normal: 'bg-emerald-500',
  warning: 'bg-amber-500',
  danger: 'bg-red-500'
};

const ringStrokeToneClass: Record<QuotaTone, string> = {
  normal: 'stroke-emerald-500',
  warning: 'stroke-amber-500',
  danger: 'stroke-red-500'
};

const ringValueToneClass: Record<QuotaTone, string> = {
  normal: 'text-zinc-900',
  warning: 'text-amber-600',
  danger: 'text-red-600'
};

const remainingToneClass: Record<QuotaTone, string> = {
  normal: 'text-emerald-600',
  warning: 'text-amber-600',
  danger: 'text-red-600'
};

function QuotaRingGauge({
  label,
  usedPercent,
  tone,
  size,
  display,
  usedLabel,
  remainingLabel
}: {
  label: string;
  usedPercent: number;
  tone: QuotaTone;
  size: number;
  display?: string;
  usedLabel: string;
  remainingLabel: string;
}) {
  const used = clampPercent(usedPercent);
  const usedRounded = Math.round(used);
  const remainingRounded = Math.max(0, 100 - usedRounded);
  const strokeWidth = size >= 74 ? 6.5 : 6;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const visiblePercent = used > 0 ? Math.max(2, used) : 0;
  const dashOffset = circumference * (1 - visiblePercent / 100);
  const tooltipText = `${label} · ${usedLabel} ${usedRounded}% · ${remainingLabel} ${remainingRounded}%${display ? ` (${display})` : ''}`;

  return (
    <HoverTooltip content={tooltipText}>
      <div
        data-quota-ring=""
        data-used-percent={usedRounded}
        role="img"
        aria-label={tooltipText}
        className="relative inline-flex shrink-0 items-center justify-center select-none"
        style={{ width: size, height: size }}
      >
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          className="-rotate-90"
          aria-hidden="true"
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            strokeWidth={strokeWidth}
            className="stroke-zinc-200"
          />
          {visiblePercent > 0 && (
            <circle
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              className={`${ringStrokeToneClass[tone]} transition-[stroke-dashoffset] duration-300 ease-out`}
            />
          )}
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center leading-none">
          <span className={`${size >= 74 ? 'text-[15px]' : 'text-[13.5px]'} font-semibold tabular-nums tracking-tight ${ringValueToneClass[tone]}`}>
            {usedRounded}%
          </span>
          <span className="mt-0.5 text-[9.5px] font-medium text-zinc-400">
            {usedLabel}
          </span>
        </div>
      </div>
    </HoverTooltip>
  );
}

function defaultQuotaSourceLabel(agentId: string): string {
  switch (agentId.trim().toLowerCase()) {
    case 'codex': return bi("本机 Codex CLI", "Local Codex CLI");
    case 'claude': return 'Claude statusline';
    case 'cursor': return 'cursor.com';
    case 'antigravity': return 'Antigravity CLI';
    case 'omp': return 'OMP';
    case 'opencode': return 'OpenCode';
    default: return agentId;
  }
}

function quotaErrorMessage(error: unknown): string {
  if (error instanceof WebAccessDeniedError && error.status === 403) {
    return bi("当前会话链接无权查看账号额度，请使用控制台地址。", "Session links cannot view account quotas; open the admin console URL.");
  }
  return bi("额度读取失败，请点击刷新重试。", "Failed to load quota; click refresh to retry.");
}

function formatUsd(costUsd?: number): string | undefined {
  if (!costUsd || !Number.isFinite(costUsd) || costUsd <= 0) return undefined;
  return `$${costUsd.toFixed(costUsd >= 1 ? 2 : 4)}`;
}

function cacheHintText(cacheTtlMs?: number): string {
  const ttl = cacheTtlMs && cacheTtlMs > 0 ? cacheTtlMs : AGENT_USAGE_CACHE_TTL_MS;
  if (ttl < 60_000) return bi(`${Math.round(ttl / 1000)} 秒后可自动重试`, `Auto-retry in ${Math.round(ttl / 1000)}s`);
  return bi(`自动缓存 ${Math.round(ttl / 60_000)} 分钟`, `Cached for ${Math.round(ttl / 60_000)}m`);
}

function GatewayStatsBlock({ stats }: { stats: UsageGatewayStats }) {
  const L = useBi();
  const costText = formatUsd(stats.costUsd);
  return (
    <div
      data-magpie-gateway-stats=""
      className="mt-2 rounded-lg border border-zinc-200/75 bg-white/80 px-2.5 py-2"
    >
      <div className="flex items-center gap-1 text-[11px] font-medium text-zinc-600">
        <Activity size={11} className="shrink-0 text-sky-600"/>
        <span>{L("Magpie 今日网关统计", "Magpie Today's Gateway Stats")}</span>
      </div>
      <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] tabular-nums">
        <div className="flex items-center justify-between gap-1 text-zinc-500">
          <span>{L("请求", "Requests")}</span>
          <span className="font-medium text-zinc-800">{L(`${stats.calls} 次`, `${stats.calls}`)}</span>
        </div>
        <div className="flex items-center justify-between gap-1 text-zinc-500">
          <span>Token</span>
          <span className="font-medium text-zinc-800">{formatTokens(stats.totalTokens)}</span>
        </div>
        {costText && (
          <div className="flex items-center justify-between gap-1 text-zinc-500">
            <span>{L("费用", "Cost")}</span>
            <span className="font-medium text-zinc-800">{costText}</span>
          </div>
        )}
        {stats.credits !== undefined && stats.credits > 0 && (
          <div className="flex items-center justify-between gap-1 text-zinc-500">
            <span>{L("积分", "Credits")}</span>
            <span className="font-medium text-zinc-800">{stats.credits.toFixed(1)}</span>
          </div>
        )}
        <div className="flex items-center justify-between gap-1 text-zinc-500">
          <span>{L("异常", "Errors")}</span>
          <span className={`font-medium ${stats.errors > 0 ? 'text-amber-600' : 'text-zinc-700'}`}>
            {L(`${stats.errors} 次`, `${stats.errors}`)}
          </span>
        </div>
      </div>
    </div>
  );
}

function AccountDetailRow({ account, now }: { account: UsageAccountSummary; now: number }) {
  const L = useBi();
  const primaryWindows = account.windows.length
    ? (account.windows.some(w => /^total\s+credits$/i.test(w.label))
      ? account.windows.filter(w => !/^(credits|extra\s+credits)$/i.test(w.label))
      : account.windows)
    : [];

  return (
    <div
      data-magpie-account-row=""
      className="rounded-lg border border-zinc-200/75 bg-white px-2.5 py-2"
    >
      <div className="flex items-center gap-1.5">
        <span className="min-w-0 truncate text-[11.5px] font-medium text-zinc-800">{account.label}</span>
        {account.active && (
          <span className="shrink-0 rounded-full border border-sky-200 bg-sky-50 px-1.5 py-px text-[10px] font-medium leading-3.5 text-sky-700">
            
            {L("当前活跃", "Active")}
          </span>
        )}
        {account.plan && (
          <span className="ml-auto shrink-0 text-[10.5px] text-zinc-400">{account.plan}</span>
        )}
      </div>

      {account.balance && (
        <div className="mt-1 flex items-baseline justify-between text-[11px] tabular-nums">
          <span className="text-zinc-500">{L("余额", "Balance")}</span>
          <span className="font-semibold text-zinc-800">{account.balance.display}</span>
        </div>
      )}

      {primaryWindows.length > 0 && (
        <div className="mt-1.5 space-y-1.5">
          {primaryWindows.map(win => {
            const used = clampPercent(win.usedPercent);
            const remaining = Math.round(100 - used);
            const tone = quotaUsageTone(used);
            const width = used > 0 ? Math.max(2, used) : 0;
            const runsOut = formatQuotaRunsOutCountdown(win.runsOutAt, now);
            return (
              <div key={win.label}>
                <div className="flex items-baseline justify-between gap-2 text-[11px]">
                  <span className="min-w-0 truncate text-zinc-600">{win.label}</span>
                  <span className={`shrink-0 font-medium tabular-nums ${remainingToneClass[tone]}`}>
                    
                    {L("剩余", "left")} {remaining}%
                  </span>
                </div>
                <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-zinc-200">
                  <div
                    className={`h-full rounded-full ${barToneClass[tone]}`}
                    style={{ width: `${width}%` }}
                  />
                </div>
                {(win.display || runsOut) && (
                  <div className="mt-0.5 flex items-center justify-between gap-2 text-[10.5px] tabular-nums text-zinc-400">
                    <span className="min-w-0 truncate">{win.display ?? L(`已用 ${Math.round(used)}%`, `Used ${Math.round(used)}%`)}</span>
                    {runsOut && <span className="shrink-0 text-amber-600">{runsOut}</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface AgentQuotaViewProps {
  agentId: string;
  variant?: 'card' | 'embedded';
  data?: AgentQuotaData;
  updatedAt?: number;
  now?: number;
  isLoading?: boolean;
  isRefreshing?: boolean;
  error?: unknown;
  sourcePreference?: UsageSourcePreference;
  onSourceChange?(next: UsageSourcePreference): void;
  onRefresh(): void;
}

/**
 * 账号额度纯展示层：会话顶栏聚合面板（embedded）与设置菜单（card）共用同一套
 * 来源显式徽标（Provenance UI）+ 卡片 + 柔和细进度条 + 重置倒计时 + 多账号明细 + 余额/无额度四态展示。
 */
export function AgentQuotaView({
  agentId,
  variant = 'card',
  data,
  updatedAt,
  now = Date.now(),
  isLoading = false,
  isRefreshing = false,
  error,
  sourcePreference = 'auto',
  onSourceChange,
  onRefresh
}: AgentQuotaViewProps) {
  const L = useBi();
  const [accountsExpanded, setAccountsExpanded] = useState(false);

  const embedded = variant === 'embedded';
  const displayName = quotaAgentDisplayName(agentId);
  const title = embedded ? L("账号额度", "Account Quota") : L(`${displayName} 账号额度`, `${displayName} Account Quota`);
  const stale = Boolean(data && 'stale' in data && data.stale);
  const source = (data && 'source' in data && data.source) || defaultQuotaSourceLabel(agentId);
  const sourceMeta = data?.sourceMeta;
  const isMagpie = sourceMeta?.service === 'magpie';
  const isMagpieIssue = isMagpie && (data?.unavailableCode === 'magpie_unreachable' || data?.unavailableCode === 'magpie_auth_required');
  const isProviderNoQuota = isMagpie && data?.unavailableCode === 'provider_no_quota';
  const updatedText = formatUpdatedAt(updatedAt ?? data?.checkedAt, now);
  const cardSurface = embedded ? 'bg-zinc-50/75' : 'bg-white';
  const cardPad = embedded ? 'px-2.5 py-2' : 'px-3 py-2.5';
  const windows: AgentUsageWindow[] = data?.windows ?? [];
  const accounts = data?.accounts ?? [];
  const hasMultipleAccounts = accounts.length > 1;

  const alternate = data?.alternateSources?.[0];
  const canSwitchSource = Boolean(onSourceChange && (alternate || sourcePreference !== 'auto'));
  const nextSourceTarget: UsageSourcePreference = alternate
    ? (alternate.kind === 'magpie' && sourcePreference === 'official' ? 'auto' : alternate.kind)
    : 'auto';
  const switchLabel = alternate
    ? (alternate.kind === 'official' ? L("查看官方", "View Official") : L("切回 Magpie", "Switch to Magpie"))
    : L("恢复自动识别", "Auto-Detect");

  const content = <>
    <div className="flex items-center gap-1.5">
      <div className="min-w-0 flex items-center gap-1.5">
        <span className="text-[12px] font-semibold text-zinc-800">{title}</span>
        {data?.plan && (
          <span className="shrink-0 rounded-full border border-zinc-200 bg-white px-1.5 py-px text-[10.5px] font-medium leading-4 text-zinc-600">
            {data.plan}
          </span>
        )}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {updatedText && (
          <span className="text-[11px] tabular-nums text-zinc-400">{updatedText}</span>
        )}
        <HoverTooltip content={isRefreshing ? L("正在刷新账号额度…", "Refreshing account quota…") : L("手动刷新账号额度", "Refresh account quota")}>
          <button
            type="button"
            onClick={onRefresh}
            disabled={isRefreshing}
            aria-label={L(`刷新 ${displayName} 额度`, `Refresh ${displayName} quota`)}
            className="grid h-10 w-10 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:cursor-wait disabled:opacity-50 sm:h-6 sm:w-6"
          >
            <RefreshCw size={14} className={`${isRefreshing ? 'animate-spin' : ''} sm:h-3 sm:w-3`}/>
          </button>
        </HoverTooltip>
      </div>
    </div>

    {/* 来源显式提示条（Provenance Bar）：一眼区分 Magpie 供应商 vs 官方直连，并支持轻量源切换 */}
    {data && (sourceMeta || canSwitchSource) && (
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5">
        <UsageSourceBadge
          agentDisplayName={displayName}
          sourceMeta={sourceMeta}
          unavailableCode={data.unavailableCode}
          fallbackSourceLabel={source}
        />
        {canSwitchSource && (
          <HoverTooltip content={alternate?.label ?? L("恢复按当前代理配置自动识别来源", "Reset to automatic source detection")}>
            <button
              type="button"
              onClick={() => onSourceChange?.(nextSourceTarget)}
              data-usage-source-switch={nextSourceTarget}
              className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:min-h-0 sm:px-1.5 sm:py-0.5 sm:text-[11px]"
            >
              <ArrowLeftRight size={10} className="shrink-0"/>
              <span>{switchLabel}</span>
            </button>
          </HoverTooltip>
        )}
      </div>
    )}

    {Boolean(error) && Boolean(data) && (
      <div className="mt-2 flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] text-amber-700">
        <AlertCircle size={12} className="shrink-0"/>
        <span>{L("刷新失败，当前展示最近一次缓存", "Refresh failed; showing cached snapshot")}</span>
      </div>
    )}

    {isLoading ? (
      <div className="mt-2.5 space-y-2" aria-label={L("正在读取账号额度", "Loading account quota")}>
        <div className={`rounded-xl border border-zinc-200/80 ${cardSurface} px-3 py-2.5`}>
          <div className="flex items-center justify-between">
            <div className="ui-skeleton h-3 w-16 rounded bg-zinc-200/80"/>
            <div className="ui-skeleton h-3 w-12 rounded bg-zinc-200/80"/>
          </div>
          <div className="ui-skeleton mt-2 h-1.5 w-full rounded-full bg-zinc-200/80"/>
        </div>
        <div className={`rounded-xl border border-zinc-200/80 ${cardSurface} px-3 py-2.5`}>
          <div className="flex items-center justify-between">
            <div className="ui-skeleton h-3 w-20 rounded bg-zinc-200/80"/>
            <div className="ui-skeleton h-3 w-12 rounded bg-zinc-200/80"/>
          </div>
          <div className="ui-skeleton mt-2 h-1.5 w-full rounded-full bg-zinc-200/80"/>
        </div>
      </div>
    ) : Boolean(error) && !data ? (
      <div className={`mt-2.5 flex items-start gap-2 rounded-xl border border-dashed border-zinc-200 ${cardSurface} px-3 py-2.5 text-[12px] leading-5 text-zinc-500`}>
        <AlertCircle size={13} className="mt-0.5 shrink-0 text-zinc-400"/>
        <span>{quotaErrorMessage(error)}</span>
      </div>
    ) : !data ? (
      <div className={`mt-2.5 rounded-xl border border-dashed border-zinc-200 ${cardSurface} px-3 py-2.5 text-[12px] leading-5 text-zinc-500`}>
        
        {L("点击右上角刷新按钮读取", "Click the refresh button above to load")} {displayName}  {L("账号额度。", " account quota.")}
      </div>
    ) : isMagpieIssue ? (
      <div
        data-magpie-issue={data.unavailableCode}
        className="mt-2.5 flex items-start gap-2 rounded-xl border border-dashed border-amber-200 bg-amber-50/70 px-3 py-2.5 text-[12px] leading-5 text-amber-800"
      >
        <AlertTriangle size={13} className="mt-0.5 shrink-0 text-amber-600"/>
        <div className="min-w-0 flex-1">
          <div>{data.reason || L("Magpie 网关暂不可用。", "Magpie gateway is currently unavailable.")}</div>
          <button
            type="button"
            onClick={onRefresh}
            disabled={isRefreshing}
            className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-amber-200 bg-white px-2 py-0.5 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-50 disabled:opacity-50"
          >
            <RefreshCw size={10} className={isRefreshing ? 'animate-spin' : ''}/>
            <span>{L("重新检测", "Re-detect")}</span>
          </button>
        </div>
      </div>
    ) : isProviderNoQuota ? (
      <div
        data-magpie-no-quota=""
        className={`mt-2.5 rounded-xl border border-zinc-200/80 ${cardSurface} px-3 py-2.5 text-[12px] leading-5 text-zinc-600`}
      >
        <div>{data.reason || L("该供应商未提供上游额度/余额查询。", "This provider does not expose upstream quota or balance queries.")}</div>
        {data.gatewayStats && <GatewayStatsBlock stats={data.gatewayStats}/>}
      </div>
    ) : data.status === 'unavailable' ? (
      <div className={`mt-2.5 rounded-xl border border-dashed border-zinc-200 ${cardSurface} px-3 py-2.5 text-[12px] leading-5 text-zinc-500`}>
        {data.reason || L("当前暂无法获取账号额度。", "Unable to fetch account quota right now.")}
      </div>
    ) : (
      <div className={`${embedded ? 'mt-2' : 'mt-2.5'} space-y-2`}>
        {/* B 类 API Key 余额卡片（如 DeepSeek ¥256.16） */}
        {data.balance && (
          <div
            data-quota-balance=""
            className={`flex items-center justify-between gap-2 rounded-xl border border-zinc-200/80 ${cardSurface} ${cardPad}`}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-zinc-700">
                <Wallet size={12} className="shrink-0 text-sky-600"/>
                <span>{L("账户余额", "Account Balance")}</span>
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-400">
                {sourceMeta?.providerName ? L(`${sourceMeta.providerName} API 余额`, `${sourceMeta.providerName} API Balance`) : L("API Key 余额", "API Key Balance")}
              </div>
            </div>
            <div className="shrink-0 text-[16px] font-semibold tabular-nums text-zinc-900">
              {data.balance.display}
            </div>
          </div>
        )}

        {/* A 类订阅/积分窗口圆环卡片（#36：统一以圆环展示已用比例与重置倒计时） */}
        {windows.length > 0 && (
          <div
            data-quota-ring-grid=""
            className={
              embedded
                ? (windows.length === 1 ? 'grid grid-cols-1 gap-2' : 'grid grid-cols-2 gap-2')
                : (windows.length === 1
                    ? 'grid grid-cols-1 gap-2.5 sm:grid-cols-2'
                    : windows.length >= 3
                      ? 'grid grid-cols-2 gap-2.5 sm:grid-cols-3'
                      : 'grid grid-cols-2 gap-2.5')
            }
          >
            {windows.map(window => {
              const used = clampPercent(window.usedPercent);
              const tone = window.status === 'cooldown' ? 'warning' : quotaUsageTone(used);
              const countdown = formatQuotaResetCountdown(window.resetsAt, now);
              const exactClock = formatQuotaResetClock(window.resetsAt);
              const runsOut = formatQuotaRunsOutCountdown(window.runsOutAt, now);
              const runsOutClock = formatQuotaResetClock(window.runsOutAt);
              return (
                <div
                  key={window.label}
                  data-quota-window={window.label}
                  className={`flex flex-col items-center rounded-xl border border-zinc-200/80 text-center ${cardSurface} ${embedded ? 'px-2.5 py-2.5' : 'px-3 py-3'}`}
                >
                  <QuotaRingGauge
                    label={window.label}
                    usedPercent={used}
                    tone={tone}
                    size={embedded ? 64 : 76}
                    display={window.display}
                    usedLabel={L("已用", "Used")}
                    remainingLabel={L("剩余", "Left")}
                  />
                  <div className="mt-2 flex max-w-full items-center justify-center gap-1">
                    <HoverTooltipText
                      content={window.label}
                      className="max-w-full truncate text-[12px] font-medium text-zinc-800"
                    >
                      {window.label}
                    </HoverTooltipText>
                  </div>
                  {(window.status === 'cooldown' || (window.aggregated && sourceMeta?.accountCount && sourceMeta.accountCount > 1)) && (
                    <div className="mt-1 flex flex-wrap items-center justify-center gap-1">
                      {window.aggregated && sourceMeta?.accountCount && sourceMeta.accountCount > 1 && (
                        <span className="shrink-0 rounded bg-zinc-200/70 px-1.5 py-px text-[10px] font-medium text-zinc-600">
                          {L(`${sourceMeta.accountCount} 账号汇总`, `${sourceMeta.accountCount} accounts`)}
                        </span>
                      )}
                      {window.status === 'cooldown' && (
                        <span className="shrink-0 rounded bg-amber-100 px-1.5 py-px text-[10px] font-medium text-amber-700">
                          {L("冷却中", "Cooldown")}
                        </span>
                      )}
                    </div>
                  )}
                  {window.display && (
                    <div className="mt-0.5 max-w-full truncate text-[10.5px] tabular-nums text-zinc-500">
                      {window.display}
                    </div>
                  )}
                  {countdown && (
                    <HoverTooltipText
                      content={exactClock ? L(`将于 ${exactClock} 重置`, `Resets at ${exactClock}`) : undefined}
                      className="mt-1 inline-flex max-w-full items-center justify-center gap-1 text-[10.5px] tabular-nums text-zinc-400"
                    >
                      <Clock size={10} className="shrink-0"/>
                      <span className="truncate">{countdown}</span>
                    </HoverTooltipText>
                  )}
                  {runsOut && (
                    <div className="mt-1 flex max-w-full items-center justify-center gap-1 text-[10px] tabular-nums text-amber-600">
                      <AlertTriangle size={10} className="shrink-0"/>
                      <HoverTooltipText
                        content={runsOutClock ? L(`按当前速率预计 ${runsOutClock} 耗尽`, `Est. depletion at ${runsOutClock}`) : undefined}
                        className="truncate"
                      >
                        {runsOut}
                      </HoverTooltipText>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* 多账号池可展开明细（脱敏短名 / alias + 活跃标记） */}
        {hasMultipleAccounts && (
          <div>
            <button
              type="button"
              aria-expanded={accountsExpanded}
              data-magpie-accounts-toggle=""
              onClick={() => setAccountsExpanded(v => !v)}
              className="flex min-h-[44px] w-full items-center justify-between rounded-lg border border-zinc-200/75 bg-white/80 px-3 py-2 text-[12px] font-medium text-zinc-600 transition-colors hover:bg-white hover:text-zinc-900 sm:min-h-0 sm:px-2.5 sm:py-1.5 sm:text-[11px]"
            >
              <span className="inline-flex items-center gap-1.5">
                <Users size={11} className="shrink-0 text-zinc-400"/>
                <span>{accountsExpanded ? L(`收起 ${accounts.length} 个账号明细`, `Hide ${accounts.length} account(s)`) : L(`查看 ${accounts.length} 个账号明细`, `View ${accounts.length} account(s)`)}</span>
              </span>
              <ChevronDown
                size={12}
                className={`shrink-0 text-zinc-400 transition-transform duration-150 ${accountsExpanded ? 'rotate-180' : ''}`}
              />
            </button>
            {accountsExpanded && (
              <div className="mt-1.5 space-y-1.5" data-magpie-accounts-list="">
                {accounts.map((acc, idx) => (
                  <AccountDetailRow key={`${acc.label}-${idx}`} account={acc} now={now}/>
                ))}
              </div>
            )}
          </div>
        )}

        {data.notices && data.notices.length > 0 && (
          <div className="rounded-lg border border-zinc-200/60 bg-zinc-50/60 px-2.5 py-1.5 text-[11px] leading-4 text-zinc-500">
            {data.notices[0]}
          </div>
        )}
      </div>
    )}

    <div className={`${embedded ? 'mt-2' : 'mt-2.5'} flex items-center justify-between gap-2 text-[11px] leading-4 text-zinc-400`}>
      <span className="min-w-0 truncate">
        {stale
          ? L("快照超过 5 分钟，数据可能较旧", "Snapshot is over 5 minutes old")
          : isMagpie
            ? (sourceMeta?.providerName ? L(`由 Magpie 同步 · ${sourceMeta.providerName}`, `Synced via Magpie · ${sourceMeta.providerName}`) : L("由本机 Magpie 同步", "Synced via local Magpie"))
            : L(`来源：${source}`, `Source: ${source}`)}
      </span>
      <span className="shrink-0">{cacheHintText(data?.cacheTtlMs)}</span>
    </div>
  </>;

  if (embedded) {
    return <section aria-label={L(`${displayName} 账号额度`, `${displayName} Account Quota`)}>{content}</section>;
  }

  return (
    <section
      className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3.5"
      aria-label={L(`${displayName} 账号额度`, `${displayName} Account Quota`)}
    >
      {content}
    </section>
  );
}

/** 供会话顶栏与设置页共用的账号额度区块，统一接入 5 分钟前端缓存、Magpie 识别与手动刷新。 */
export function AgentQuotaSection({
  agentId,
  model,
  sessionId,
  variant = 'card',
  active = true
}: {
  agentId: string;
  model?: string;
  sessionId?: string;
  variant?: 'card' | 'embedded';
  active?: boolean;
}) {
  const [sourcePreference, setSourcePreference] = useState<UsageSourcePreference>('auto');
  const usage = useAgentUsage(agentId, { enabled: active, model, sessionId, source: sourcePreference });
  const now = useElapsedNow(active, 30_000);
  return (
    <AgentQuotaView
      agentId={agentId}
      variant={variant}
      data={usage.data}
      updatedAt={usage.updatedAt}
      now={now}
      isLoading={usage.isLoading}
      isRefreshing={usage.isRefreshing}
      error={usage.error}
      sourcePreference={sourcePreference}
      onSourceChange={setSourcePreference}
      onRefresh={usage.refresh}
    />
  );
}

/** 设置菜单（Agent 设置）中复用的账号额度面板。 */
export function AgentUsagePanel({ agentId }: { agentId: QuotaAgentId | string }) {
  return <AgentQuotaSection agentId={agentId} variant="card" active/>;
}
