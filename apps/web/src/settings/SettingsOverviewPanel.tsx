import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  ChevronRight,
  ShieldCheck
} from 'lucide-react';
import type {
  LarkAvatarStatus,
  LarkConfig
} from '../api';
import { useBi, useLocale } from '../i18n';
import { describeLarkAvatarConnection } from '../lark-avatar-status';
import type { SettingsDeepLinkTarget } from './settings-context';
import type {
  SettingsHealthAction,
  SettingsHealthCheckId,
  SettingsHealthReport
} from './settings-health';
import { SettingsGroup } from './SettingsPrimitives';

export type OverviewRowTone = 'ok' | 'idle' | 'warn' | 'blocker' | 'info';

export interface SettingsOverviewPanelProps {
  mainSessionId?: string;
  larkConfig?: LarkConfig;
  larkAvatarStatus?: LarkAvatarStatus;
  healthReport: SettingsHealthReport;
  onNavigateDeep: (target: SettingsDeepLinkTarget) => void;
  onAdopt: () => void;
  onOpenMain: () => void;
}

const DOT_CLASS_BY_TONE: Record<OverviewRowTone, string> = {
  ok: 'bg-emerald-500',
  idle: 'bg-zinc-300',
  warn: 'bg-amber-500',
  blocker: 'bg-red-500',
  info: 'bg-sky-500 ui-status-pulse'
};

const SUMMARY_CLASS_BY_TONE: Record<OverviewRowTone, string> = {
  ok: 'text-zinc-600',
  idle: 'text-zinc-400',
  warn: 'text-amber-700 font-medium',
  blocker: 'text-red-600 font-medium',
  info: 'text-sky-700 font-medium'
};

function checkById(report: SettingsHealthReport, id: SettingsHealthCheckId) {
  return report.checks.find(item => item.id === id);
}

/**
 * 精简版「总览与体检」面板：
 * - 只保留高价值的健康诊断与核心配置直达清单，移除低频场景预设与冗余当前配置卡片；
 * - 严格统一状态灯语义：绿 = 正常运行，灰 = 未配置/未开启，黄/红 = 真正异常需要处理。
 */
export function SettingsOverviewPanel({
  mainSessionId,
  larkAvatarStatus,
  healthReport,
  onNavigateDeep,
  onAdopt,
  onOpenMain
}: SettingsOverviewPanelProps) {
  const locale = useLocale();
  const L = useBi();

  const runHealthAction = (action: SettingsHealthAction) => {
    if (action.kind === 'adopt-main') {
      onAdopt();
      return;
    }
    if (action.target) {
      onNavigateDeep(action.target);
    }
  };

  const chkAgents = checkById(healthReport, 'CHK-01');
  const chkReaction = checkById(healthReport, 'CHK-02');
  const chkMain = checkById(healthReport, 'CHK-03');
  const chkEngine = checkById(healthReport, 'CHK-04');
  const chkReactionReply = checkById(healthReport, 'CHK-05');
  const chkLarkBots = checkById(healthReport, 'CHK-06');
  const chkLlm = checkById(healthReport, 'CHK-07');
  const chkLarkNotify = checkById(healthReport, 'CHK-08');

  const avatarConn = describeLarkAvatarConnection(larkAvatarStatus, locale);
  const avatarHasIssue = healthReport.issues.some(
    issue => issue.id === 'CHK-03' && issue.secondaryAction?.target?.category === 'lark-avatar'
  );
  const avatarTone: OverviewRowTone = avatarHasIssue
    ? 'blocker'
    : avatarConn.isLiveConnected
      ? 'ok'
      : avatarConn.kind === 'reconnecting'
        ? 'info'
        : avatarConn.kind === 'expired' || avatarConn.kind === 'unconnected' || avatarConn.kind === 'disabled'
          ? 'warn'
          : 'idle';

  // 飞书机器人行聚合机器人配置完整性与表情触发通道的真实故障，未配置保持中性灰
  const larkTone: OverviewRowTone = chkReaction?.status === 'blocker'
    ? 'blocker'
    : chkLarkBots?.status === 'warn' || chkReaction?.status === 'warn' || chkReactionReply?.status === 'warn'
      ? 'warn'
      : chkLarkBots?.status === 'ok'
        ? 'ok'
        : 'idle';
  const larkSummary = chkReaction?.status === 'blocker' || chkReaction?.status === 'warn'
    ? chkReaction.summary
    : chkLarkBots?.status === 'warn'
      ? chkLarkBots.summary
      : chkReactionReply?.status === 'warn'
        ? chkReactionReply.summary
        : (chkLarkBots?.summary ?? L('未配置', 'Not configured'));

  const statusRows: Array<{
    id: string;
    label: string;
    tone: OverviewRowTone;
    summary: string;
    onClick: () => void;
  }> = [
    {
      id: 'agents',
      label: L('AI 助手', 'AI Agents'),
      tone: chkAgents?.status ?? 'idle',
      summary: chkAgents?.summary ?? L('未检测', 'Checking'),
      onClick: () => onNavigateDeep({ category: 'agents' })
    },
    {
      id: 'engine',
      label: L('执行引擎', 'Execution Engine'),
      tone: chkEngine?.status ?? 'ok',
      summary: chkEngine?.summary ?? 'Direct',
      onClick: () => onNavigateDeep({ category: 'models-engines', section: 'engines' })
    },
    {
      id: 'llm',
      label: L('辅助模型接口（LLM）', 'AI Assist LLM'),
      tone: chkLlm?.status ?? 'idle',
      summary: chkLlm?.summary ?? L('未配置', 'Not configured'),
      onClick: () => onNavigateDeep({ category: 'models-engines', section: 'llm', fieldAnchor: 'llm-endpoint-form' })
    },
    {
      id: 'lark-bots',
      label: L('飞书机器人', 'Lark Bots'),
      tone: larkTone,
      summary: larkSummary,
      onClick: () => onNavigateDeep({ category: 'lark' })
    },
    {
      id: 'lark-avatar',
      label: L('AI 飞书分身', 'Lark Avatar'),
      tone: avatarTone,
      summary: avatarConn.overviewLabel,
      onClick: () => onNavigateDeep({ category: 'lark-avatar', subTab: 'settings' })
    },
    {
      id: 'main-session',
      label: L('主会话', 'Main Session'),
      tone: chkMain?.status ?? (mainSessionId ? 'ok' : 'idle'),
      summary: chkMain?.summary ?? (mainSessionId ? L('已认领', 'Active') : L('未认领', 'Not adopted')),
      onClick: () => {
        if (mainSessionId) onOpenMain();
        else onAdopt();
      }
    },
    {
      id: 'notifications',
      label: L('飞书通知推送', 'Lark Push Alerts'),
      tone: chkLarkNotify?.status ?? 'idle',
      summary: chkLarkNotify?.summary ?? L('未开启', 'Off'),
      onClick: () => onNavigateDeep({ category: 'notifications', section: 'notifications-lark' })
    }
  ];

  return (
    <div data-testid="settings-overview-panel" className="mx-auto max-w-3xl space-y-5">
      {/* ==================== 1. 实时健康诊断（仅真实异常标黄/红，正常克制呈现） ==================== */}
      <section data-settings-field="overview-health-card" className="scroll-mt-4">
        {healthReport.status === 'healthy' ? (
          <div
            data-testid="overview-health-ready"
            className="flex items-center justify-between gap-3 rounded-xl border border-emerald-200/80 bg-emerald-50/45 px-4 py-3"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <ShieldCheck size={16} className="shrink-0 text-emerald-600" aria-hidden="true"/>
              <span className="truncate text-[13px] font-medium text-zinc-900">
                {L('运行状态正常，核心依赖均已就绪', 'All core checks passed')}
              </span>
            </div>
            <span className="shrink-0 text-[11.5px] font-medium text-emerald-700">
              {L('无异常', 'Healthy')}
            </span>
          </div>
        ) : (
          <div
            data-testid="overview-health-issues"
            className={`overflow-hidden rounded-xl border bg-white ${
              healthReport.status === 'blocker' ? 'border-red-200/90' : 'border-amber-200/90'
            }`}
          >
            <div
              className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 ${
                healthReport.status === 'blocker' ? 'bg-red-50/55' : 'bg-amber-50/55'
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                {healthReport.status === 'blocker' ? (
                  <AlertCircle size={14} className="shrink-0 text-red-600" aria-hidden="true"/>
                ) : (
                  <AlertTriangle size={14} className="shrink-0 text-amber-700" aria-hidden="true"/>
                )}
                <span className="text-[13px] font-semibold text-zinc-900">
                  {L('发现待处理项', 'Needs Attention')}
                </span>
                <span className="text-[11.5px] tabular-nums text-zinc-500">
                  {healthReport.blockers.length > 0
                    ? L(`${healthReport.blockers.length} 项阻塞`, `${healthReport.blockers.length} blocker(s)`)
                    : L(`${healthReport.warnings.length} 项异常`, `${healthReport.warnings.length} issue(s)`)}
                </span>
              </div>
            </div>

            <div className="divide-y divide-zinc-100">
              {healthReport.issues.map(issue => {
                const isBlocker = issue.severity === 'blocker';
                return (
                  <div
                    key={issue.id}
                    data-testid={`overview-health-issue-${issue.id}`}
                    className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <span
                        aria-hidden="true"
                        className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${isBlocker ? 'bg-red-500' : 'bg-amber-500'}`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium text-zinc-900">{issue.title}</div>
                        <p className="mt-0.5 text-[12px] leading-[1.45] text-zinc-500">{issue.description}</p>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-4 sm:pl-3">
                      {issue.secondaryAction && (
                        <button
                          type="button"
                          data-testid={`overview-health-secondary-${issue.id}`}
                          onClick={() => runHealthAction(issue.secondaryAction!)}
                          className="ui-press inline-flex min-h-[38px] items-center justify-center rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-[30px]"
                        >
                          {issue.secondaryAction.label}
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid={`overview-health-primary-${issue.id}`}
                        onClick={() => runHealthAction(issue.primaryAction)}
                        className={`ui-press inline-flex min-h-[38px] items-center justify-center gap-1 rounded-lg px-3 text-[12px] font-medium sm:min-h-[30px] ${
                          isBlocker
                            ? 'bg-accent text-accent-fg hover:opacity-90'
                            : 'border border-zinc-200 bg-white text-zinc-800 hover:bg-zinc-50'
                        }`}
                      >
                        <span>{issue.primaryAction.label}</span>
                        <ArrowRight size={12}/>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* ==================== 2. 体检清单与直达入口（单层分组列表，无套娃卡片） ==================== */}
      <SettingsGroup
        title={L('检查项与快捷入口', 'Checks & Quick Access')}
        fieldId="overview-status-list"
      >
        {statusRows.map(row => (
          <button
            key={row.id}
            type="button"
            data-testid={`overview-status-row-${row.id}`}
            data-status-tone={row.tone}
            onClick={row.onClick}
            className="flex min-h-[46px] w-full min-w-0 items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-zinc-50/80 sm:min-h-[42px]"
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${DOT_CLASS_BY_TONE[row.tone]}`}
              />
              <span className="truncate text-[13px] font-medium text-zinc-900">{row.label}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              <span className={`max-w-[180px] truncate text-[12px] ${SUMMARY_CLASS_BY_TONE[row.tone]}`}>
                {row.summary}
              </span>
              <ChevronRight size={14} className="shrink-0 text-zinc-300" aria-hidden="true"/>
            </span>
          </button>
        ))}
      </SettingsGroup>
    </div>
  );
}
