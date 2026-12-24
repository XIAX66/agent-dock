import { Spinner } from './Loaders';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useInterval, useUpdateEffect } from 'ahooks';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlarmClock,
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  FolderOpen,
  Globe,
  History,
  MessageSquare,
  PauseCircle,
  Pencil,
  Plus,
  Repeat,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
  XCircle,
  Zap
} from 'lucide-react';
import { AutoComplete, Button, Checkbox, DatePicker, Input, InputNumber, Select, Space, Switch, TimePicker } from 'antd';
import dayjs from 'dayjs';
import { sanitizeAgentTitle } from '@agent-dock/agent-dock-shared';
import { api, type Agent, type Schedule, type ScheduleRun, type Session, type UpdateScheduleInput } from './api';
import { CompactSelect } from './CompactSelect';
import { buildConcreteModelSelectState, buildConcreteReasoningEffortState } from './ModelSelect';
import { resolveEffectiveReasoningEffort } from './last-used-prefs';
import { agentModelsQueryKey, loadAgentModels, readCachedAgentModels } from './model-cache';
import {
  describeCronNatural,
  describeInterval,
  describeRunTime,
  intervalUnits,
  nextCronRuns,
  nextIntervalRuns,
  oncePresets,
  recurrenceKinds,
  recurrenceToTrigger,
  weekdayLabels,
  weekdayOrder,
  type IntervalUnit,
  type Recurrence
} from './recurrence';
import { ConfirmDialog, SlidingSegmented } from './ui-controls';
import { AiFieldHeader, AiTextAssistControl, useAiFlash } from './AiTextAssist';
import { DeferredMount, DeferredSkeleton } from './DeferredMount';
import { Disclosure } from './Disclosure';
import { HoverTooltip, HoverTooltipText } from './HoverTooltip';
import { AgentIcon } from './AgentIcon';
import { KittenGlyph } from './KittenGlyph';
import { LarkIcon } from './LarkIcon';
import { modelBadge, modelBadgeText } from './model-label';
import { useModalFocusTrap } from './useModalFocusTrap';
import { useToast } from './Toast';
import {
  bindableSessions,
  canResume,
  computeScheduleUpcomingPreview,
  defaultAppendTarget,
  deliveryHints,
  deliveryLabels,
  describeCountdown,
  describePastRunTime,
  describeScheduleRule,
  emptyScheduleForm,
  filterAndPartitionSchedules,
  formatScheduleTime,
  isImminentRun,
  isMainSessionScheduleTarget,
  parseScheduleTemplate,
  recentWorkspaces,
  resolveScheduleTargetView,
  runStatusLabels,
  SCHEDULE_MAIN_SESSION_ID,
  scheduleFormToInput,
  scheduleFormToUpdate,
  scheduleNeedsAttention,
  scheduleState,
  scheduleToForm,
  summarizeSchedules,
  type HydratedScheduleItem,
  type ScheduleFilterTab,
  type ScheduleFormState
} from './schedule-view';
import { bi, useBi, useLocale } from './i18n';
import { blurActiveEditableElement, shouldAutoFocusPanelInput, useIsTouchOrMobile } from './mobile-ui';
import { focusInvalidField } from './settings/form-validation';
import { InlineFieldError, RequiredMark, SettingsDisclosureSection } from './settings/SettingsPrimitives';
import { useSettingsDeepLink, useSettingsDirtyGuard } from './settings/settings-context';

type PanelViewTab = 'schedules' | 'activity';
type ActivityStatusFilter = 'all' | ScheduleRun['status'];

function useScheduleActions() {
  const qc = useQueryClient();
  const toast = useToast();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['schedules'] });
  const onError = (error: Error) => toast.show(error.message);
  const pause = useMutation({ mutationFn: api.pauseSchedule, onSuccess: refresh, onError });
  const resume = useMutation({ mutationFn: api.resumeSchedule, onSuccess: refresh, onError });
  const remove = useMutation({ mutationFn: api.deleteSchedule, onSuccess: refresh, onError });
  const run = useMutation({
    mutationFn: api.runSchedule,
    onSuccess: result => {
      refresh();
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      toast.show(
        result.status === 'delivered'
          ? bi('已触发一次执行', 'Triggered once')
          : bi(`本次${runStatusLabels[result.status]}：${result.reason ?? ''}`, `Run ${runStatusLabels[result.status]}: ${result.reason ?? ''}`),
        result.status === 'delivered' ? 'info' : 'error'
      );
    },
    onError
  });
  return { pause, resume, remove, run, toast: toast.toast };
}

const statePillStyles = {
  active: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  paused: 'border-zinc-200 bg-zinc-100 text-zinc-600',
  done: 'border-zinc-200 bg-zinc-50 text-zinc-500',
  failed: 'border-red-200 bg-red-50 text-red-700'
} as const;

const runPillStyles = {
  delivered: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  skipped: 'border-amber-200 bg-amber-50 text-amber-700',
  failed: 'border-red-200 bg-red-50 text-red-700'
} as const;

const runDotStyles = {
  delivered: 'bg-emerald-500',
  skipped: 'bg-amber-500',
  failed: 'bg-red-500'
} as const;

function CopySnippetButton({ text, label }: { text: string; label: string }) {
  const L = useBi();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    }).catch(() => undefined);
  };
  return (
    <HoverTooltip content={copied ? L('已复制', 'Copied') : label}>
      <button
        type="button"
        aria-label={label}
        onClick={copy}
        className="ui-press inline-flex h-9 shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:text-zinc-900 sm:h-6 sm:px-2 sm:text-[11px]"
      >
        {copied ? <Check size={11} className="text-emerald-600"/> : <Copy size={11}/>}
        <span>{copied ? L('已复制', 'Copied') : L('复制', 'Copy')}</span>
      </button>
    </HoverTooltip>
  );
}

/** 微型状态脉冲/健康条：展示最近最多 8 次触发结果的色点序列（旧 → 新），每颗点可悬停看详情。 */
function RunHealthDots({ runs, now }: { runs: ScheduleRun[]; now: Date }) {
  const L = useBi();
  if (!runs.length) return null;
  const chronological = [...runs].slice(0, 8).reverse();
  return (
    <div className="flex items-center gap-1" aria-label={L('最近执行健康度', 'Recent run health')}>
      {chronological.map(run => {
        const tip = (
          <div className="space-y-0.5 text-[11.5px]">
            <div className="flex items-center gap-1.5 font-medium text-zinc-900">
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${runDotStyles[run.status]}`}/>
              <span>{runStatusLabels[run.status]}</span>
              <span className="font-normal text-zinc-400">· {describePastRunTime(run.fireAt, now)}</span>
            </div>
            <div className="font-mono text-[11px] text-zinc-500">{formatScheduleTime(run.fireAt)}</div>
            {run.reason && <div className="text-zinc-600">{run.reason}</div>}
          </div>
        );
        return (
          <HoverTooltip key={run.id} content={tip}>
            <span className={`block h-2 w-2 rounded-full transition-transform hover:scale-125 ${runDotStyles[run.status]}`}/>
          </HoverTooltip>
        );
      })}
    </div>
  );
}

function RunStatusIcon({ status }: { status: ScheduleRun['status'] }) {
  if (status === 'delivered') return <CheckCircle2 size={13} className="shrink-0 text-emerald-600"/>;
  if (status === 'skipped') return <PauseCircle size={13} className="shrink-0 text-amber-600"/>;
  return <XCircle size={13} className="shrink-0 text-red-600"/>;
}

/** 一条执行记录（可用于单任务展开时间线，也可用于跨任务全局执行动态）。 */
function RunTimelineItem({
  run,
  scheduleName,
  sessionLookup,
  now,
  onOpenSession,
  last = false
}: {
  run: ScheduleRun;
  scheduleName?: string;
  sessionLookup: Map<string, Session>;
  now: Date;
  onOpenSession(id: string): void;
  last?: boolean;
}) {
  const L = useBi();
  const linkedSession = run.sessionId ? sessionLookup.get(run.sessionId) : undefined;
  const sessionTitle = linkedSession?.customTitle?.trim()
    || (linkedSession?.titleSource === 'user' ? linkedSession?.title?.trim() : sanitizeAgentTitle(linkedSession?.title))
    || sanitizeAgentTitle(linkedSession?.agentTitle);
  return (
    <div className="relative flex min-w-0 items-start gap-2.5 py-2.5 first:pt-1 last:pb-1">
      {!last && (
        <span
          aria-hidden="true"
          className="absolute bottom-0 left-[6px] top-6 w-px bg-zinc-200/80"
        />
      )}
      <span className="relative z-10 mt-0.5 grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full bg-white">
        <RunStatusIcon status={run.status}/>
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className={`inline-flex items-center rounded-md border px-1.5 py-px text-[11px] font-medium leading-4 ${runPillStyles[run.status]}`}>
            {runStatusLabels[run.status]}
          </span>
          {scheduleName && (
            <span className="min-w-0 truncate text-[12.5px] font-medium text-zinc-800">{scheduleName}</span>
          )}
          <span className="text-[12px] font-medium tabular-nums text-zinc-700">
            {describePastRunTime(run.fireAt, now)}
          </span>
          <span className="font-mono text-[11px] tabular-nums text-zinc-400">
            {formatScheduleTime(run.fireAt)}
          </span>
        </div>
        {run.reason && (
          <div className={`mt-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] leading-5 whitespace-pre-wrap break-words ${
            run.status === 'failed'
              ? 'border-red-200/80 bg-red-50/70 text-red-700'
              : 'border-amber-200/80 bg-amber-50/60 text-amber-800'
          }`}>
            {run.reason}
          </div>
        )}
      </div>
      {run.sessionId && (
        <HoverTooltip content={sessionTitle ? L(`打开会话「${sessionTitle}」`, `Open session "${sessionTitle}"`) : L('打开执行会话', 'Open Session')}>
          <button
            type="button"
            onClick={() => onOpenSession(run.sessionId!)}
            className="ui-press inline-flex h-10 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 sm:h-7 sm:px-2 sm:text-[11.5px]"
          >
            <span className="hidden max-w-[120px] truncate sm:inline">{sessionTitle || L('查看会话', 'Open')}</span>
            <span className="sm:hidden">{L('查看', 'Open')}</span>
            {linkedSession?.archivedAt && <span className="text-[10px] text-zinc-400">{L('(归档)', '(Arch)')}</span>}
            <ExternalLink size={11} className="shrink-0 text-zinc-400"/>
          </button>
        </HoverTooltip>
      )}
    </div>
  );
}

/** 展开后的单任务详情抽屉：完整指令、下几次预报、目标参数与完整执行历史时间线。 */
function ScheduleDetailDrawer({
  item,
  sessionLookup,
  now,
  onOpenSession
}: {
  item: HydratedScheduleItem;
  sessionLookup: Map<string, Session>;
  now: Date;
  onOpenSession(id: string): void;
}) {
  const L = useBi();
  const { schedule, rule, target } = item;
  const runs = useQuery({
    queryKey: ['schedules', schedule.id, 'runs'],
    queryFn: () => api.scheduleRuns(schedule.id),
    placeholderData: item.recentRuns.length ? item.recentRuns : undefined
  });

  const upcomingPreview = useMemo(
    () => computeScheduleUpcomingPreview(schedule, rule.isNonLocalTimezone, now),
    [schedule.enabled, schedule.intervalMinutes, schedule.nextRunAt, schedule.cron, schedule.runAt, rule.isNonLocalTimezone, now]
  );

  const runList = runs.data ?? item.recentRuns;

  return (
    <div
      data-testid={`schedule-detail-${schedule.id}`}
      className="border-t border-zinc-200/75 bg-zinc-50/50 px-3.5 py-3.5 sm:px-4"
    >
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-[1.2fr_1fr]">
        {/* 左侧：完整触发指令 */}
        <div className="min-w-0 rounded-xl border border-zinc-200/80 bg-white p-3">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-semibold text-zinc-500">{L('执行指令（Prompt）', 'Task Prompt')}</span>
            <CopySnippetButton text={schedule.prompt} label={L('复制执行指令', 'Copy prompt')}/>
          </div>
          <div className="max-h-44 overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-5 text-zinc-700">
            {schedule.prompt}
          </div>
        </div>

        {/* 右侧：精确调度与目标信息 */}
        <div className="min-w-0 rounded-xl border border-zinc-200/80 bg-white p-3">
          <div className="mb-2 text-[11.5px] font-semibold text-zinc-500">{L('调度与目标明细', 'Schedule & Target Details')}</div>
          <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12px]">
            <dt className="whitespace-nowrap text-zinc-400">{L('规则', 'Rule')}</dt>
            <dd className="m-0 min-w-0 break-words text-zinc-800">
              <span>{rule.primary}</span>
              {rule.expression && (
                <code className="ml-1.5 rounded bg-zinc-100 px-1.5 py-px font-mono text-[11px] text-zinc-600">{rule.expression}</code>
              )}
            </dd>
            <dt className="whitespace-nowrap text-zinc-400">{L('时区', 'Timezone')}</dt>
            <dd className="m-0 min-w-0 break-words font-mono text-[11.5px] text-zinc-700">
              {rule.timezone}
              {rule.isNonLocalTimezone && (
                <span className="ml-1.5 rounded bg-amber-50 px-1.5 py-px font-sans text-[10.5px] text-amber-700">
                  {L('非本机时区', 'Non-local')}
                </span>
              )}
            </dd>
            {upcomingPreview.length > 0 && (
              <>
                <dt className="whitespace-nowrap text-zinc-400">{L('后续预告', 'Upcoming')}</dt>
                <dd className="m-0 min-w-0 text-[11.5px] tabular-nums text-zinc-700">
                  {upcomingPreview.map(date => describeRunTime(date, now)).join(L('、', ', '))}
                </dd>
              </>
            )}
            <dt className="whitespace-nowrap text-zinc-400">{L('投递方式', 'Delivery')}</dt>
            <dd className="m-0 min-w-0 text-zinc-700">
              {target.deliveryLabel} <span className="text-zinc-400">· {target.deliveryHint}</span>
            </dd>
            {target.cwd && (
              <>
                <dt className="whitespace-nowrap text-zinc-400">{L('工作目录', 'Workspace')}</dt>
                <dd className="m-0 min-w-0 break-all font-mono text-[11px] text-zinc-600">{target.cwd}</dd>
              </>
            )}
            <dt className="whitespace-nowrap text-zinc-400">{L('任务 ID', 'ID')}</dt>
            <dd className="m-0 min-w-0 break-all font-mono text-[11px] text-zinc-400">{schedule.id}</dd>
          </dl>
        </div>
      </div>

      {/* 下方：运行历史时间线 */}
      <div className="mt-3 rounded-xl border border-zinc-200/80 bg-white px-3.5 py-2.5">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[11.5px] font-semibold text-zinc-500">
            <History size={12} className="text-zinc-400"/>
            {L('运行历史时间线', 'Run History Timeline')}
          </span>
          {runs.isFetching && <Spinner size={11} className="text-zinc-400"/>}
        </div>
        {runs.isLoading && !runList.length ? (
          <div className="flex items-center gap-1.5 py-2 text-[12px] text-zinc-400">
            <Spinner size={11}/>{L('读取执行历史…', 'Loading run history…')}
          </div>
        ) : !runList.length ? (
          <div className="py-2 text-[12px] text-zinc-400">{L('还没有触发记录，点击右上角⚡可立即试跑一次。', 'No runs recorded yet. Click ⚡ to trigger a test run.')}</div>
        ) : (
          <div>
            {runList.map((run, index) => (
              <RunTimelineItem
                key={run.id}
                run={run}
                sessionLookup={sessionLookup}
                now={now}
                onOpenSession={onOpenSession}
                last={index === runList.length - 1}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** 渲染目标图标（主会话 / 飞书群 / 普通会话 / 独立工作区）。 */
function TargetGlyph({ kind }: { kind: HydratedScheduleItem['target']['kind'] }) {
  if (kind === 'main_session') return <KittenGlyph size={13} className="shrink-0 text-sky-600"/>;
  if (kind === 'lark_handover' || kind === 'lark_group' || kind === 'lark_p2p') {
    return <LarkIcon size={13} className="shrink-0 text-sky-600"/>;
  }
  if (kind === 'session') return <MessageSquare size={12} className="shrink-0 text-zinc-500"/>;
  return <FolderOpen size={12} className="shrink-0 text-zinc-500"/>;
}

/** 单个定时任务卡片：清晰分出「什么时候跑」「谁在跑、跑去哪」「跑得怎么样」与「快捷操作」。 */
function ScheduleCard({
  item,
  sessionLookup,
  now,
  actions,
  onOpenSession,
  onEdit
}: {
  item: HydratedScheduleItem;
  sessionLookup: Map<string, Session>;
  now: Date;
  actions: ReturnType<typeof useScheduleActions>;
  onOpenSession(id: string): void;
  onEdit(schedule: Schedule): void;
}) {
  const L = useBi();
  const { schedule, rule, target, lastRun, recentRuns } = item;
  const [open, setOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const state = scheduleState(schedule);

  const busy = [actions.pause, actions.resume, actions.run, actions.remove].some(action => action.isPending && action.variables === schedule.id);
  const toggling = [actions.pause, actions.resume].some(action => action.isPending && action.variables === schedule.id);
  const switchable = schedule.enabled || canResume(schedule);

  const nextAt = schedule.enabled && schedule.nextRunAt ? new Date(schedule.nextRunAt) : undefined;
  const validNextAt = nextAt && !Number.isNaN(nextAt.getTime()) ? nextAt : undefined;
  const imminent = validNextAt ? isImminentRun(validNextAt, now) : false;

  const statusDotClass = !schedule.enabled
    ? (state.tone === 'failed' ? 'bg-red-500' : 'bg-zinc-300')
    : item.needsAttention
      ? 'bg-red-500'
      : lastRun?.status === 'skipped'
        ? 'bg-amber-500'
        : imminent
          ? 'bg-sky-500 ui-status-pulse'
          : 'bg-emerald-500';

  const inlineAlert = (() => {
    if (!schedule.enabled && state.tone === 'failed') {
      return {
        tone: 'red' as const,
        text: lastRun?.reason || L('任务因异常自动停用，请检查执行目标或点击展开查看详情', 'Stopped automatically due to an error — expand to inspect')
      };
    }
    if (target.sessionArchived) {
      return { tone: 'red' as const, text: L('目标会话已归档，下次触发将失败停用，请重新绑定或改用跟随主会话', 'Target session is archived; rebind or switch to Follow Main') };
    }
    if (target.sessionMissing) {
      return { tone: 'red' as const, text: L('绑定的会话已不存在，请重新选择执行目标', 'Target session no longer exists; please rebind') };
    }
    if (schedule.enabled && target.mainUnavailable) {
      return { tone: 'amber' as const, text: L('当前暂无活跃主会话，到点将安全跳过，认领/恢复主会话后自动恢复投递', 'No active Main Session — skips safely until one is active') };
    }
    if (lastRun?.status === 'failed' && lastRun.reason) {
      return { tone: 'red' as const, text: L(`最近执行失败：${lastRun.reason}`, `Last run failed: ${lastRun.reason}`) };
    }
    if (lastRun?.status === 'skipped' && lastRun.reason) {
      return { tone: 'amber' as const, text: L(`最近触发跳过：${lastRun.reason}`, `Last run skipped: ${lastRun.reason}`) };
    }
    return undefined;
  })();

  const ruleTooltip = (
    <div className="space-y-1 text-[11.5px]">
      <div className="font-medium text-zinc-900">{rule.primary}</div>
      {rule.expression && (
        <div className="font-mono text-[11px] text-zinc-600">cron: {rule.expression}</div>
      )}
      <div className="text-zinc-500">{L('时区：', 'Timezone: ')}{rule.timezone}</div>
    </div>
  );

  const nextRunTooltip = validNextAt
    ? `${formatScheduleTime(schedule.nextRunAt)} (${rule.timezone})`
    : undefined;

  return (
    <article
      data-testid={`schedule-card-${schedule.id}`}
      data-schedule-enabled={schedule.enabled ? 'true' : 'false'}
      className={`group overflow-hidden rounded-xl border transition-colors ${
        schedule.enabled
          ? 'border-zinc-200/90 bg-white hover:border-zinc-300/90'
          : 'border-zinc-200/70 bg-zinc-50/45 hover:border-zinc-300/70'
      }`}
    >
      {/* 头部：状态点 + 标题 + 状态标签 + 倒计时（桌面） + 快捷操作 */}
      <div className="flex min-w-0 items-start gap-2.5 px-3.5 pt-3 sm:gap-3 sm:px-4">
        <button
          type="button"
          onClick={() => setOpen(value => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-start gap-2 text-left"
        >
          <ChevronRight size={14} className={`mt-[4px] shrink-0 text-zinc-400 transition-transform duration-150 ${open ? 'rotate-90 text-zinc-700' : ''}`}/>
          <span className={`mt-[7px] h-2 w-2 shrink-0 rounded-full ${statusDotClass}`} aria-hidden="true"/>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className={`min-w-0 truncate text-[13.5px] font-semibold ${schedule.enabled ? 'text-zinc-900' : 'text-zinc-600'}`}>
                {schedule.name}
              </span>
              <span className={`inline-flex shrink-0 items-center rounded-full border px-2 py-px text-[10.5px] font-medium leading-4 ${statePillStyles[state.tone]}`}>
                {state.label}
              </span>
              {rule.isNonLocalTimezone && (
                <HoverTooltip content={L(`任务时区 ${rule.timezone} 与本机不同`, `Schedule timezone (${rule.timezone}) differs from local`)}>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-1.5 py-px font-mono text-[10px] text-amber-700">
                    <Globe size={9}/>{rule.timezone}
                  </span>
                </HoverTooltip>
              )}
            </div>
            {schedule.prompt.trim() !== schedule.name.trim() && (
              <p className="m-0 mt-1 line-clamp-1 text-[12px] leading-5 text-zinc-500">
                {schedule.prompt}
              </p>
            )}
          </div>
        </button>

        {/* 桌面端右侧：倒计时 + 绝对时刻 + 操作图标 + 启停开关 */}
        <div className="flex shrink-0 items-center gap-2 sm:gap-3">
          {validNextAt && (
            <HoverTooltip content={nextRunTooltip}>
              <div className="hidden min-w-[116px] text-right sm:block">
                <div className={`inline-flex items-center justify-end gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-semibold tabular-nums ${
                  imminent
                    ? 'bg-sky-50 text-sky-700 ring-1 ring-sky-200/80'
                    : 'bg-zinc-100 text-zinc-800'
                }`}>
                  {describeCountdown(validNextAt, now)}
                </div>
                <div className="mt-0.5 text-[11px] tabular-nums text-zinc-400">
                  {describeRunTime(validNextAt, now)}
                </div>
              </div>
            </HoverTooltip>
          )}
          <div className="hidden items-center gap-0.5 sm:flex">
            <HoverTooltip content={L('立即执行一次', 'Run Now')}>
              <button
                type="button"
                aria-label={L('立即执行一次', 'Run Now')}
                disabled={busy}
                onClick={() => actions.run.mutate(schedule.id)}
                className="ui-press grid h-7 w-7 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-40"
              >
                {actions.run.isPending && actions.run.variables === schedule.id ? <Spinner size={13}/> : <Zap size={13.5}/>}
              </button>
            </HoverTooltip>
            <HoverTooltip content={L('编辑定时任务', 'Edit Schedule')}>
              <button
                type="button"
                aria-label={L('编辑定时任务', 'Edit Schedule')}
                disabled={busy}
                onClick={() => onEdit(schedule)}
                className="ui-press grid h-7 w-7 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-40"
              >
                <Pencil size={13.5}/>
              </button>
            </HoverTooltip>
            <HoverTooltip content={L('删除定时任务', 'Delete Schedule')}>
              <button
                type="button"
                aria-label={L('删除定时任务', 'Delete Schedule')}
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
                className="ui-press grid h-7 w-7 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:pointer-events-none disabled:opacity-40"
              >
                <Trash2 size={13.5}/>
              </button>
            </HoverTooltip>
          </div>
          {switchable && (
            <HoverTooltip content={schedule.enabled ? L('暂停定时任务', 'Pause Schedule') : L('恢复定时任务', 'Resume Schedule')}>
              <Switch
                size="small"
                aria-label={schedule.enabled ? L('暂停定时任务', 'Pause Schedule') : L('恢复定时任务', 'Resume Schedule')}
                checked={schedule.enabled}
                loading={toggling}
                disabled={busy && !toggling}
                onChange={on => (on ? actions.resume : actions.pause).mutate(schedule.id)}
              />
            </HoverTooltip>
          )}
        </div>
      </div>

      {/* 移动端（<640px）专属：显眼展示下次触发时刻与倒计时 */}
      {validNextAt && (
        <div className="mx-3.5 mt-2 flex items-center justify-between gap-2 rounded-lg border border-zinc-200/70 bg-zinc-50/80 px-2.5 py-1.5 sm:hidden">
          <span className="flex items-center gap-1.5 text-[11.5px] text-zinc-500">
            <CalendarClock size={12} className="shrink-0 text-zinc-400"/>
            <span>{L('下次触发', 'Next')}</span>
            <span className="font-medium tabular-nums text-zinc-800">{describeRunTime(validNextAt, now)}</span>
          </span>
          <span className={`rounded-full px-2 py-px text-[11px] font-semibold tabular-nums ${
            imminent ? 'bg-sky-50 text-sky-700 ring-1 ring-sky-200/80' : 'bg-white text-zinc-700 ring-1 ring-zinc-200/80'
          }`}>
            {describeCountdown(validNextAt, now)}
          </span>
        </div>
      )}

      {/* 主信息区：左列「什么时候跑」，右列「谁在跑、跑去哪」 */}
      <div className="mt-2.5 grid grid-cols-1 gap-2 px-3.5 pb-2.5 sm:grid-cols-2 sm:gap-2.5 sm:px-4">
        {/* 什么时候跑 */}
        <div className="min-w-0 rounded-lg border border-zinc-200/65 bg-zinc-50/70 px-3 py-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
            <Repeat size={11} className="shrink-0"/>
            <span>{L('触发周期', 'Schedule')}</span>
            {rule.kind === 'once' && <span className="ml-auto text-[10.5px] text-zinc-400">{L('一次性', 'One-time')}</span>}
            {rule.kind === 'interval' && <span className="ml-auto text-[10.5px] text-zinc-400">{L('固定间隔', 'Interval')}</span>}
          </div>
          <div className="mt-1 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="text-[12.5px] font-medium text-zinc-800">{rule.primary}</span>
            {rule.expression && (
              <HoverTooltipText content={ruleTooltip} className="inline-flex max-w-full items-center">
                <code className="truncate rounded border border-zinc-200/80 bg-white px-1.5 py-px font-mono text-[10.5px] text-zinc-500">
                  {rule.expression}
                </code>
              </HoverTooltipText>
            )}
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-zinc-400">
            <span className="truncate">{rule.timezone}</span>
          </div>
        </div>

        {/* 谁在跑、跑去哪 */}
        <div className="min-w-0 rounded-lg border border-zinc-200/65 bg-zinc-50/70 px-3 py-2">
          <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-zinc-400">
            <span className="truncate">{L('执行目标与方式', 'Target & Runner')}</span>
            <span className={`shrink-0 rounded px-1.5 py-px text-[10px] font-medium ${
              target.delivery === 'append'
                ? 'bg-sky-50 text-sky-700'
                : 'bg-zinc-200/70 text-zinc-600'
            }`}>
              {target.deliveryLabel}
            </span>
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-1.5">
            <TargetGlyph kind={target.kind}/>
            {target.targetSessionId ? (
              <HoverTooltip content={L('点击打开目标会话', 'Open target session')}>
                <button
                  type="button"
                  onClick={() => onOpenSession(target.targetSessionId!)}
                  className="inline-flex min-w-0 items-center gap-1 text-left text-[12.5px] font-medium text-zinc-800 transition-colors hover:text-link"
                >
                  <span className="truncate">{target.destinationLabel}</span>
                  <ExternalLink size={11} className="shrink-0 text-zinc-400"/>
                </button>
              </HoverTooltip>
            ) : (
              <span className="min-w-0 truncate text-[12.5px] font-medium text-zinc-800">{target.destinationLabel}</span>
            )}
          </div>
          {target.subDestinationLabel && (
            <div className={`mt-0.5 truncate text-[11px] ${target.hasTargetIssue ? 'font-medium text-amber-700' : 'text-zinc-500'}`}>
              {target.subDestinationLabel}
            </div>
          )}
          {/* Agent + 模型 + 工作目录徽标行 */}
          <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5">
            {target.agentId ? (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-zinc-200/80 bg-white px-1.5 py-0.5 text-[11px] font-medium text-zinc-700">
                <AgentIcon agentId={target.agentId} agentName={target.agentName} size={12}/>
                <span className="truncate">{target.agentName}</span>
              </span>
            ) : (
              <span className="text-[11px] text-zinc-400">{L('未解析到 Agent', 'Agent unresolved')}</span>
            )}
            {target.modelText && (
              <span className="max-w-full truncate rounded-md border border-zinc-200/80 bg-white px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-600">
                {target.isDefaultModel ? `${L('默认', 'default')} · ${target.modelText}` : target.modelText}
              </span>
            )}
            {target.cwdBase && target.delivery === 'new_session' && schedule.sessionId && (
              <HoverTooltipText content={target.cwd} className="inline-flex max-w-[140px] items-center gap-1 rounded-md border border-zinc-200/80 bg-white px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-500">
                <FolderOpen size={10} className="shrink-0 text-zinc-400"/>
                <span className="truncate">{target.cwdBase}</span>
              </HoverTooltipText>
            )}
          </div>
        </div>
      </div>

      {/* 异常/跳过原因内联提示条（不用点开也能一眼发现问题） */}
      {inlineAlert && (
        <div className={`mx-3.5 mb-2.5 flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-[11.5px] leading-4 sm:mx-4 ${
          inlineAlert.tone === 'red'
            ? 'border-red-200/80 bg-red-50/70 text-red-700'
            : 'border-amber-200/80 bg-amber-50/70 text-amber-800'
        }`}>
          {inlineAlert.tone === 'red'
            ? <AlertCircle size={13} className="mt-0.5 shrink-0"/>
            : <AlertTriangle size={13} className="mt-0.5 shrink-0"/>}
          <span className="min-w-0 flex-1 break-words">{inlineAlert.text}</span>
        </div>
      )}

      {/* 底部：运行健康度 + 最近一次结果 + 展开记录/移动端操作 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 bg-zinc-50/40 px-3.5 py-2 sm:px-4">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-zinc-500">
          <RunHealthDots runs={recentRuns} now={now}/>
          <span className="inline-flex items-center gap-1 tabular-nums">
            <History size={11} className="shrink-0 text-zinc-400"/>
            {lastRun ? (
              <>
                <span>{L('上次', 'Last')} {describePastRunTime(lastRun.fireAt, now)}</span>
                <span className={`font-medium ${
                  lastRun.status === 'delivered' ? 'text-emerald-600' : lastRun.status === 'skipped' ? 'text-amber-600' : 'text-red-600'
                }`}>
                  {runStatusLabels[lastRun.status]}
                </span>
              </>
            ) : schedule.lastRunAt ? (
              <span>{L('上次', 'Last')} {describePastRunTime(schedule.lastRunAt, now)}</span>
            ) : (
              <span>{L('还没触发过', 'Never run')}</span>
            )}
            {schedule.runCount > 0 && (
              <span className="text-zinc-400">· {L(`共 ${schedule.runCount} 次`, `${schedule.runCount} runs`)}</span>
            )}
          </span>
        </div>

        <div className="flex w-full items-center justify-between gap-1 sm:w-auto sm:justify-end">
          {/* 移动端操作按钮 */}
          <div className="flex items-center gap-1 sm:hidden">
            <HoverTooltip content={L('立即执行一次', 'Run Now')}>
              <button
                type="button"
                aria-label={L('立即执行一次', 'Run Now')}
                disabled={busy}
                onClick={() => actions.run.mutate(schedule.id)}
                className="ui-press grid h-10 w-10 place-items-center rounded-lg text-zinc-500 hover:bg-zinc-200/60 hover:text-zinc-900 disabled:opacity-40"
              >
                {actions.run.isPending && actions.run.variables === schedule.id ? <Spinner size={14}/> : <Zap size={15}/>}
              </button>
            </HoverTooltip>
            <HoverTooltip content={L('编辑定时任务', 'Edit Schedule')}>
              <button
                type="button"
                aria-label={L('编辑定时任务', 'Edit Schedule')}
                disabled={busy}
                onClick={() => onEdit(schedule)}
                className="ui-press grid h-10 w-10 place-items-center rounded-lg text-zinc-500 hover:bg-zinc-200/60 hover:text-zinc-900 disabled:opacity-40"
              >
                <Pencil size={15}/>
              </button>
            </HoverTooltip>
            <HoverTooltip content={L('删除定时任务', 'Delete Schedule')}>
              <button
                type="button"
                aria-label={L('删除定时任务', 'Delete Schedule')}
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
                className="ui-press grid h-10 w-10 place-items-center rounded-lg text-zinc-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
              >
                <Trash2 size={15}/>
              </button>
            </HoverTooltip>
          </div>
          <button
            type="button"
            onClick={() => setOpen(value => !value)}
            className="ui-press inline-flex h-10 items-center gap-1 rounded-md px-3 text-[12px] font-medium text-zinc-600 transition-colors hover:bg-zinc-200/60 hover:text-zinc-900 sm:h-6 sm:px-2 sm:text-[11.5px] sm:text-zinc-500"
          >
            <span>{open ? L('收起详情', 'Hide Details') : L('指令与历史', 'Prompt & History')}</span>
            <ChevronRight size={13} className={`transition-transform duration-150 ${open ? 'rotate-90' : ''}`}/>
          </button>
        </div>
      </div>

      <Disclosure open={open} unmountOnClose>
        <ScheduleDetailDrawer item={item} sessionLookup={sessionLookup} now={now} onOpenSession={onOpenSession}/>
      </Disclosure>

      <ConfirmDialog
        open={confirmDelete}
        tone="danger"
        title={L('删除这个定时任务？', 'Delete this schedule?')}
        description={L(`「${schedule.name}」不会再触发。已经产生的会话不受影响。`, `"${schedule.name}" will stop running. Existing sessions remain intact.`)}
        confirmLabel={L('删除', 'Delete')}
        busy={actions.remove.isPending}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => actions.remove.mutate(schedule.id, { onSuccess: () => setConfirmDelete(false) })}
      />
    </article>
  );
}

/** 顶部「即将触发 + 24 小时脉搏」窄条，兼顾 Notion Calendar 式聚焦与高信息密度。 */
function SchedulePulseStrip({
  summary,
  now
}: {
  summary: ReturnType<typeof summarizeSchedules>;
  now: Date;
}) {
  const L = useBi();
  const nextAt = summary.next?.nextRunAt ? new Date(summary.next.nextRunAt) : undefined;
  const validNext = nextAt && !Number.isNaN(nextAt.getTime()) ? nextAt : undefined;
  const imminent = validNext ? isImminentRun(validNext, now) : false;

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/70 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-center gap-2 text-[12px]">
        <span className={`h-2 w-2 shrink-0 rounded-full ${validNext ? (imminent ? 'bg-sky-500 ui-status-pulse' : 'bg-emerald-500') : 'bg-zinc-300'}`}/>
        {validNext && summary.next ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span className="shrink-0 text-zinc-500">{L('即将触发', 'Up next')}</span>
            <span className="max-w-[200px] truncate font-semibold text-zinc-900 sm:max-w-[240px]">{summary.next.name}</span>
            <span className="shrink-0 tabular-nums text-zinc-500">· {describeRunTime(validNext, now)}</span>
            <span className={`shrink-0 rounded-full px-1.5 py-px text-[11px] font-semibold tabular-nums ${
              imminent ? 'bg-sky-50 text-sky-700 ring-1 ring-sky-200/80' : 'bg-white text-zinc-700 ring-1 ring-zinc-200/80'
            }`}>
              {describeCountdown(validNext, now)}
            </span>
          </div>
        ) : (
          <span className="text-zinc-500">{L('当前没有待触发的启用任务', 'No active schedules queued')}</span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] tabular-nums text-zinc-500">
        <span>{L('启用', 'Active')} <strong className="font-semibold text-zinc-800">{summary.active}</strong></span>
        <span>{L('今日待跑', 'Due today')} <strong className="font-semibold text-zinc-800">{summary.dueToday}</strong></span>
        <span>{L('24h 投递', '24h sent')} <strong className="font-semibold text-zinc-800">{summary.ran24h}</strong></span>
        <span className={summary.failed24h > 0 ? 'font-medium text-red-600' : ''}>
          {L('24h 失败', '24h failed')} <strong className={`font-semibold ${summary.failed24h > 0 ? 'text-red-600' : 'text-zinc-800'}`}>{summary.failed24h}</strong>
        </span>
      </div>
    </div>
  );
}

/** 跨任务的全局执行动态页签。 */
function GlobalActivityView({
  runs,
  names,
  sessionLookup,
  now,
  onOpenSession
}: {
  runs: ScheduleRun[];
  names: Map<string, string>;
  sessionLookup: Map<string, Session>;
  now: Date;
  onOpenSession(id: string): void;
}) {
  const L = useBi();
  const [statusFilter, setStatusFilter] = useState<ActivityStatusFilter>('all');

  const counts = useMemo(() => ({
    all: runs.length,
    delivered: runs.filter(r => r.status === 'delivered').length,
    skipped: runs.filter(r => r.status === 'skipped').length,
    failed: runs.filter(r => r.status === 'failed').length
  }), [runs]);

  const filtered = useMemo(
    () => statusFilter === 'all' ? runs : runs.filter(run => run.status === statusFilter),
    [runs, statusFilter]
  );

  const filterChips: Array<{ id: ActivityStatusFilter; label: string; count: number }> = [
    { id: 'all', label: L('全部', 'All'), count: counts.all },
    { id: 'delivered', label: L('已投递', 'Delivered'), count: counts.delivered },
    { id: 'skipped', label: L('已跳过', 'Skipped'), count: counts.skipped },
    { id: 'failed', label: L('失败', 'Failed'), count: counts.failed }
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {filterChips.map(chip => {
          const active = statusFilter === chip.id;
          return (
            <button
              key={chip.id}
              type="button"
              onClick={() => setStatusFilter(chip.id)}
              className={`ui-press inline-flex h-10 items-center gap-1.5 rounded-lg border px-3 text-[12.5px] font-medium transition-colors sm:h-7 sm:px-2.5 sm:text-[12px] ${
                active
                  ? 'border-zinc-300 bg-white text-zinc-900 shadow-sm'
                  : 'border-transparent bg-zinc-100/80 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'
              }`}
            >
              <span>{chip.label}</span>
              <span className="tabular-nums text-[11px] text-zinc-400">{chip.count}</span>
            </button>
          );
        })}
      </div>

      {!filtered.length ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-200 bg-zinc-50/40 px-4 py-10 text-center text-[12.5px] text-zinc-400">
          {L('当前筛选下没有执行记录', 'No run records match this filter')}
        </div>
      ) : (
        <div className="rounded-xl border border-zinc-200/90 bg-white px-3.5 py-2.5 sm:px-4">
          {filtered.map((run, index) => (
            <RunTimelineItem
              key={run.id}
              run={run}
              scheduleName={names.get(run.scheduleId) ?? L('已删除的任务', 'Deleted Schedule')}
              sessionLookup={sessionLookup}
              now={now}
              onOpenSession={onOpenSession}
              last={index === filtered.length - 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 新建 / 编辑表单。
 */
function ScheduleForm({
  session,
  mainSessionId,
  agents,
  sessions,
  editing,
  onDone,
  onCancel
}: {
  session?: Session;
  mainSessionId?: string;
  agents: Agent[];
  sessions: Session[];
  editing?: Schedule;
  onDone(name: string): void;
  onCancel(): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const isTouchOrMobile = useIsTouchOrMobile();
  const qc = useQueryClient();
  const candidates = useMemo(() => bindableSessions(sessions), [sessions]);
  const enabledAgents = useMemo(() => agents.filter(agent => !agent.disabled), [agents]);
  const isCurrentMain = Boolean(session && mainSessionId && session.id === mainSessionId);
  const [form, setForm] = useState<ScheduleFormState>(() => editing ? scheduleToForm(editing, { agentId: enabledAgents[0]?.id ?? '', cwd: enabledAgents[0]?.cwd ?? '' }) : ({
    ...emptyScheduleForm,
    runAt: oncePresets(new Date())[1]!.value,
    agentId: session?.agentId ?? candidates.find(item => enabledAgents.some(agent => agent.id === item.agentId))?.agentId ?? enabledAgents[0]?.id ?? '',
    cwd: session?.cwd ?? candidates[0]?.cwd ?? enabledAgents[0]?.cwd ?? '',
    model: session?.model ?? '',
    reasoningEffort: session?.reasoningEffort ?? '',
    appendSessionId: defaultAppendTarget({
      ...(session?.id ? { sessionId: session.id } : {}),
      ...(mainSessionId ? { mainSessionId } : {}),
      ...(candidates[0]?.id ? { fallbackSessionId: candidates[0].id } : {})
    })
  }));
  const initialFormSnapshotRef = useRef<string>(JSON.stringify(form));
  const [error, setError] = useState<string>();
  const [invalidField, setInvalidField] = useState<string>();
  const [now, setNow] = useState(() => new Date());
  useInterval(() => setNow(new Date()), 30_000);

  const workspaces = useMemo(
    () => recentWorkspaces(sessions.filter(item => !item.archivedAt), [session?.cwd, enabledAgents.find(agent => agent.id === form.agentId)?.cwd]),
    [sessions, session?.cwd, enabledAgents, form.agentId]
  );
  const models = useQuery({
    queryKey: agentModelsQueryKey(form.agentId, form.model || undefined),
    queryFn: () => loadAgentModels(form.agentId, form.model || undefined),
    enabled: form.delivery === 'new_session' && Boolean(form.agentId),
    initialData: () => readCachedAgentModels(form.agentId, form.model || undefined),
    initialDataUpdatedAt: 0,
    staleTime: 60_000
  });
  const capabilities = useQuery({ queryKey: ['system-capabilities'], queryFn: api.systemCapabilities, staleTime: 300_000 });
  const cwdTouchedRef = useRef(false);
  // 若初始无会话导致工作目录为空，待系统能力返回默认工作目录后自动回填具体有效路径
  useEffect(() => {
    const fallbackCwd = capabilities.data?.workingDirectory?.trim();
    if (!editing && !cwdTouchedRef.current && !form.cwd.trim() && fallbackCwd) {
      setForm(current => (current.cwd.trim() ? current : { ...current, cwd: fallbackCwd }));
      try {
        const parsed = JSON.parse(initialFormSnapshotRef.current) as ScheduleFormState;
        if (!parsed.cwd.trim()) {
          initialFormSnapshotRef.current = JSON.stringify({ ...parsed, cwd: fallbackCwd });
        }
      } catch { /* ignore snapshot parse errors */ }
    }
  }, [capabilities.data?.workingDirectory, editing, form.cwd]);
  const pickDirectory = useMutation({
    mutationFn: api.selectDirectory,
    onSuccess: result => update({ cwd: result.path }),
    onError: failure => { if (!/cancelled/i.test(failure.message)) setError(failure.message); }
  });
  const create = useMutation({
    mutationFn: api.createSchedule,
    onSuccess: created => { void qc.invalidateQueries({ queryKey: ['schedules'] }); onDone(created.name); },
    onError: failure => setError(failure.message)
  });
  const edit = useMutation({
    mutationFn: (input: UpdateScheduleInput) => api.updateSchedule(editing!.id, input),
    onSuccess: saved => { void qc.invalidateQueries({ queryKey: ['schedules'] }); onDone(saved.name); },
    onError: failure => setError(failure.message)
  });
  const saving = create.isPending || edit.isPending;

  const effectiveReasoningEffort = resolveEffectiveReasoningEffort(form.reasoningEffort, models.data, {
    awaitingExactCatalog: models.isFetching && !models.data
  });

  function update(patch: Partial<ScheduleFormState>) {
    if ('cwd' in patch) cwdTouchedRef.current = true;
    setForm(current => ({ ...current, ...patch }));
    setError(undefined);
    setInvalidField(undefined);
  }
  const setRecurrence = (patch: Partial<Recurrence>) => update({ recurrence: { ...form.recurrence, ...patch } });
  const focusScheduleError = (message: string | undefined, targetForm: ScheduleFormState) => {
    setError(message);
    if (!targetForm.prompt.trim()) {
      setInvalidField('schedule-prompt');
      focusInvalidField({ fieldId: 'schedule-prompt' });
      return;
    }
    if (targetForm.kind === 'once') {
      const at = new Date(targetForm.runAt);
      if (!targetForm.runAt || Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) {
        setInvalidField('schedule-run-at');
        focusInvalidField({ fieldId: 'schedule-run-at' });
        return;
      }
    } else {
      const builtCheck = recurrenceToTrigger(targetForm.recurrence);
      if (builtCheck.error) {
        const fieldId = targetForm.recurrence.kind === 'custom' ? 'schedule-cron' : 'schedule-when';
        setInvalidField(fieldId);
        focusInvalidField({ fieldId });
        return;
      }
    }
    if (targetForm.delivery === 'new_session') {
      if (!targetForm.agentId) {
        setInvalidField('schedule-agent');
        focusInvalidField({ fieldId: 'schedule-agent' });
        return;
      }
      if (!targetForm.cwd.trim()) {
        setInvalidField('schedule-cwd');
        focusInvalidField({ fieldId: 'schedule-cwd' });
        return;
      }
    } else if (!targetForm.appendSessionId) {
      setInvalidField('schedule-append-session');
      focusInvalidField({ fieldId: 'schedule-append-session' });
    }
  };
  const submitAsync = async (): Promise<boolean> => {
    if (saving) return false;
    const normalizedForm = effectiveReasoningEffort === form.reasoningEffort
      ? form
      : { ...form, reasoningEffort: effectiveReasoningEffort };
    if (editing) {
      const updated = scheduleFormToUpdate(normalizedForm);
      if (!updated.input) { focusScheduleError(updated.error, normalizedForm); return false; }
      try {
        await edit.mutateAsync(updated.input);
        return true;
      } catch {
        return false;
      }
    }
    const result = scheduleFormToInput(normalizedForm, session ? { parentSessionId: session.id } : {});
    if (result.error || !result.input) { focusScheduleError(result.error, normalizedForm); return false; }
    try {
      await create.mutateAsync(result.input);
      return true;
    } catch {
      return false;
    }
  };

  const submit = () => { void submitAsync(); };

  const formDirty = useMemo(
    () => JSON.stringify(form) !== initialFormSnapshotRef.current,
    [form]
  );

  useSettingsDirtyGuard('schedules-form', {
    dirty: formDirty,
    label: editing ? L('编辑定时任务', 'Edit Schedule') : L('新建定时任务', 'New Schedule'),
    onSave: submitAsync,
    onDiscard: () => onCancel()
  });

  const scheduleAdvancedCustomizedCount =
    (form.delivery === 'new_session' && form.model ? 1 : 0) +
    (form.delivery === 'new_session' && effectiveReasoningEffort ? 1 : 0) +
    (form.name.trim() ? 1 : 0);

  const built = form.kind === 'recurring' ? recurrenceToTrigger(form.recurrence) : undefined;
  const trigger = built?.trigger;
  const upcoming = useMemo(() => {
    if (form.kind === 'once') {
      const at = new Date(form.runAt);
      return Number.isNaN(at.getTime()) ? [] : [at];
    }
    if (trigger?.intervalMinutes) return nextIntervalRuns(trigger.intervalMinutes, now, 3);
    return trigger?.cron ? nextCronRuns(trigger.cron, now, 3) : [];
  }, [form.kind, form.runAt, trigger?.cron, trigger?.intervalMinutes, now]);
  const oncePast = form.kind === 'once' && upcoming[0] !== undefined && upcoming[0].getTime() <= now.getTime();
  const appendFollowsMain = isMainSessionScheduleTarget(form.appendSessionId);
  const mainSession = useMemo(() => mainSessionId ? sessions.find(item => item.id === mainSessionId && !item.archivedAt) : undefined, [mainSessionId, sessions]);
  const appendTarget = editing ? sessions.find(item => item.id === form.appendSessionId) : session ?? candidates.find(item => item.id === form.appendSessionId);
  const target = form.delivery === 'append'
    ? appendFollowsMain
      ? L('追加到当前活跃主会话（换代自动跟随）', 'Append to active Main Session (auto-follows handover)')
      : appendTarget ? L(`追加到「${appendTarget.title || appendTarget.cwd}」`, `Append to "${appendTarget.title || appendTarget.cwd}"`) : L('还没选要追加的会话', 'No target session selected')
    : L(`用 ${enabledAgents.find(agent => agent.id === form.agentId)?.name ?? '…'} 在 ${form.cwd.split(/[\\/]/).filter(Boolean).pop() || '…'} 新开会话`, `New session with ${enabledAgents.find(agent => agent.id === form.agentId)?.name ?? '…'} in ${form.cwd.split(/[\\/]/).filter(Boolean).pop() || '…'}`);
  const when = form.kind === 'once'
    ? (upcoming[0] ? describeRunTime(upcoming[0], now) : L('未选时间', 'No time selected'))
    : trigger?.intervalMinutes
      ? describeInterval(trigger.intervalMinutes)
      : trigger?.cron
        ? describeCronNatural(trigger.cron).summary
        : L('周期未填完整', 'Incomplete schedule');

  const formTimezone = editing?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const label = 'text-[12px] font-medium text-zinc-700';
  const sub = 'text-[12px] text-zinc-400';
  const promptFlash = useAiFlash();
  const nameFlash = useAiFlash();
  const scheduleResetKey = editing?.id ?? 'new-schedule';
  const selectedAgentName = enabledAgents.find(agent => agent.id === form.agentId)?.name;
  const agentOptions = enabledAgents.map(agent => ({
    value: agent.id,
    label: <span className="flex items-center gap-2"><AgentIcon agentId={agent.id} agentName={agent.name} size={15}/>{agent.name}</span>
  }));
  const modelSelectState = useMemo(
    () => buildConcreteModelSelectState({
      models: models.data?.models ?? [],
      defaultModel: models.data?.defaultModel,
      value: form.model,
      showMeta: true,
      includeCustomEntry: false,
      locale
    }),
    [models.data?.models, models.data?.defaultModel, form.model, locale]
  );
  const availableEfforts = models.data?.reasoningEfforts ?? [];
  const reasoningSelectState = useMemo(
    () => buildConcreteReasoningEffortState({
      efforts: availableEfforts,
      defaultEffort: models.data?.defaultReasoningEffort,
      value: effectiveReasoningEffort,
      locale
    }),
    [availableEfforts, models.data?.defaultReasoningEffort, effectiveReasoningEffort, locale]
  );
  const showReasoningEffort = reasoningSelectState.options.length > 0;
  const workspaceOptions = workspaces.map(path => ({
    value: path,
    label: (
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0">{path.split(/[\\/]/).filter(Boolean).pop() || path}</span>
        <span className="min-w-0 truncate font-mono text-[12px] text-zinc-400">{path}</span>
      </span>
    )
  }));

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          submit();
        }
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
        <div className="flex flex-col gap-1.5" data-validation-field="schedule-prompt">
          <AiFieldHeader
            label={<>{L('到点让 Agent 做什么', 'What should the Agent do')}<RequiredMark /></>}
            htmlFor="schedule-prompt-input"
            assist={
              <AiTextAssistControl
                mode="prompt_write"
                variant="pill"
                size="xs"
                popoverSide="bottom"
                popoverAlign="end"
                value={form.prompt}
                onChange={prompt => update({ prompt })}
                onFlash={promptFlash.triggerFlash}
                resetKey={scheduleResetKey}
                context={() => ({
                  field: L('定时任务执行指令（Prompt）', 'Scheduled task prompt'),
                  purpose: L('到点后发送给 Agent 独立执行的完整任务指令；到点时 Agent 可能看不到当前对话，需要自包含背景、目标和汇报要求', 'Self-contained prompt sent when triggered; include full background, goals, and reporting expectations'),
                  scheduleSummary: `${when} · ${target}`,
                  ...(selectedAgentName ? { agentName: selectedAgentName } : {}),
                  ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
                  ...(form.name.trim() ? { sessionTitle: form.name.trim() } : {})
                })}
                testId="schedule-prompt-ai"
              />
            }
          />
          <div className={`rounded-lg ${promptFlash.flashClass}`}>
            <Input.TextArea
              id="schedule-prompt-input"
              aria-required="true"
              status={invalidField === 'schedule-prompt' ? 'error' : undefined}
              autoFocus={shouldAutoFocusPanelInput()}
              value={form.prompt}
              onChange={event => update({ prompt: event.target.value })}
              autoSize={{ minRows: 3, maxRows: 8 }}
              placeholder={L('写成能独立执行的完整指令，例如：汇总昨天群里的消息，列出待办', 'Write a self-contained instruction, e.g., Summarize yesterday\'s group chat and list action items')}
              className="text-[16px] leading-6 sm:text-[13px] sm:leading-5"
            />
          </div>
          {invalidField === 'schedule-prompt' && error ? (
            <InlineFieldError message={error} testId="schedule-prompt-error"/>
          ) : (
            <span className={sub}>{L('到点时 Agent 看不到现在的对话，把背景写进去。', 'Include all context needed — the Agent may not see this chat when triggered.')}</span>
          )}
        </div>

        <div className="flex flex-col gap-2" data-validation-field="schedule-when">
          <span className={label}>{L('什么时候', 'When')}<RequiredMark /></span>
          <SlidingSegmented<ScheduleFormState['kind']>
            className="w-full sm:w-auto sm:self-start"
            size="sm"
            ariaLabel={L('触发类型', 'Trigger type')}
            value={form.kind}
            onChange={kind => update({ kind })}
            options={[
              { value: 'recurring', label: L('重复', 'Recurring') },
              { value: 'once', label: L('只一次', 'One-time') }
            ]}
          />
          {form.kind === 'recurring' ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  className="min-w-[120px] flex-1 sm:w-28 sm:flex-none"
                  value={form.recurrence.kind}
                  onChange={kind => setRecurrence({ kind })}
                  options={recurrenceKinds.map(item => ({ value: item.kind, label: item.label }))}
                />
                {(form.recurrence.kind === 'daily' || form.recurrence.kind === 'weekdays' || form.recurrence.kind === 'weekly') && (
                  <TimePicker
                    aria-label={L('触发时间', 'Trigger time')}
                    format="HH:mm"
                    minuteStep={5}
                    needConfirm={false}
                    allowClear={false}
                    showNow={false}
                    value={form.recurrence.time ? dayjs(form.recurrence.time, 'HH:mm') : null}
                    onChange={value => setRecurrence({ time: value ? value.format('HH:mm') : '' })}
                    className="min-w-[120px] flex-1 sm:w-28 sm:flex-none"
                  />
                )}
                {form.recurrence.kind === 'hourly' && (
                  <Select
                    aria-label={L('每小时的第几分', 'Minute of hour')}
                    className="min-w-[130px] flex-1 sm:w-32 sm:flex-none"
                    value={form.recurrence.minute}
                    onChange={minute => setRecurrence({ minute })}
                    options={[0, 5, 10, 15, 20, 30, 45].map(minute => ({
                      value: minute,
                      label: minute === 0 ? L('整点', 'On the hour') : L(`第 ${minute} 分`, `Minute :${String(minute).padStart(2, '0')}`)
                    }))}
                  />
                )}
                {form.recurrence.kind === 'interval' && (
                  <Space.Compact className="w-full sm:w-auto">
                    <InputNumber<number>
                      aria-label={L('间隔', 'Interval')}
                      min={1}
                      precision={0}
                      value={form.recurrence.every}
                      onChange={value => setRecurrence({ every: value ?? 0 })}
                      prefix={<span className="text-zinc-400">{L('每', 'Every')}</span>}
                      className="flex-1 sm:w-28 sm:flex-none"
                    />
                    <Select<IntervalUnit>
                      aria-label={L('间隔单位', 'Interval unit')}
                      className="w-24 sm:w-20"
                      value={form.recurrence.everyUnit}
                      onChange={everyUnit => setRecurrence({ everyUnit })}
                      options={intervalUnits.map(item => ({ value: item.unit, label: item.label }))}
                    />
                  </Space.Compact>
                )}
              </div>
              {form.recurrence.kind === 'weekly' && (
                <Checkbox.Group
                  aria-label={L('星期', 'Days of week')}
                  value={form.recurrence.weekdays}
                  onChange={weekdays => setRecurrence({ weekdays })}
                  options={weekdayOrder.map(day => ({ value: day, label: L(`周${weekdayLabels[day]}`, `${weekdayLabels[day]}`) }))}
                />
              )}
              {form.recurrence.kind === 'custom' && (
                <div className="flex flex-col gap-1.5" data-validation-field="schedule-cron">
                  <Input
                    aria-required="true"
                    status={invalidField === 'schedule-cron' ? 'error' : undefined}
                    value={form.recurrence.cron}
                    onChange={event => setRecurrence({ cron: event.target.value })}
                    placeholder="0 9 * * 1-5"
                    aria-label={L('cron 表达式', 'Cron expression')}
                    className="font-mono"
                  />
                  {invalidField === 'schedule-cron' && error && (
                    <InlineFieldError message={error} testId="schedule-cron-error"/>
                  )}
                  {form.recurrence.cron.trim() && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
                      <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">{L('语义预览', 'Meaning')}</span>
                      <span className="font-medium text-zinc-800">{describeCronNatural(form.recurrence.cron).summary}</span>
                      <span className="font-mono text-[11px] text-zinc-400">· {formTimezone}</span>
                    </div>
                  )}
                  <span className={sub}>
                    {L('5 段：分 时 日 月 周。例如', '5 fields: min hour day month weekday. E.g.,')}{' '}
                    <code className="font-mono">0 9 1 * *</code>{' '}
                    {L('是每月 1 号 09:00。', 'runs at 09:00 on the 1st of every month.')}
                  </span>
                </div>
              )}
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-2" data-validation-field="schedule-run-at">
              <DatePicker
                aria-label={L('触发时间', 'Trigger time')}
                showTime={{ format: 'HH:mm' }}
                format="YYYY-MM-DD HH:mm"
                allowClear={false}
                status={oncePast || invalidField === 'schedule-run-at' ? 'error' : undefined}
                disabledDate={day => day.isBefore(dayjs(now), 'day')}
                value={form.runAt ? dayjs(form.runAt) : null}
                onChange={value => update({ runAt: value ? value.format('YYYY-MM-DDTHH:mm') : '' })}
                className="w-full sm:w-48"
              />
              <div className="flex flex-wrap gap-1.5 sm:gap-1">
                {oncePresets(now).map(preset => (
                  <Button
                    key={preset.label}
                    size="small"
                    className="max-sm:!h-9 max-sm:!px-3"
                    type={form.runAt === preset.value ? 'primary' : 'text'}
                    onClick={() => update({ runAt: preset.value })}
                  >
                    {preset.label}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <span className={label}>{L('在哪里执行', 'Where to run')}</span>
          <SlidingSegmented<ScheduleFormState['delivery']>
            className="w-full sm:w-auto sm:self-start"
            size="sm"
            ariaLabel={L('投递方式', 'Delivery mode')}
            value={form.delivery}
            onChange={delivery => update({ delivery })}
            options={(['new_session', 'append'] as const).map(delivery => ({
              value: delivery,
              label: deliveryLabels[delivery]
            }))}
          />
          <span className={sub}>{deliveryHints[form.delivery]}</span>
          {form.delivery === 'new_session' ? (
            <div className="space-y-3">
              <div className="flex flex-col gap-1" data-validation-field="schedule-agent">
                <span className={label}>Agent<RequiredMark /></span>
                <Select
                  status={invalidField === 'schedule-agent' ? 'error' : undefined}
                  value={form.agentId || undefined}
                  placeholder={L('选择 Agent', 'Select Agent')}
                  notFoundContent={L('没有可用 Agent', 'No available Agents')}
                  options={agentOptions}
                  onDropdownVisibleChange={open => { if (open && isTouchOrMobile) blurActiveEditableElement(); }}
                  onChange={agentId => update({ agentId, model: '', reasoningEffort: '' })}
                />
                {invalidField === 'schedule-agent' && error && <InlineFieldError message={error}/>}
              </div>
              <div className="flex flex-col gap-1" data-validation-field="schedule-cwd">
                <span className={label}>
                  {L('工作目录', 'Workspace')}
                  <RequiredMark />{' '}
                  <span className="font-normal text-zinc-400">{L('可以直接输入绝对路径', 'Enter an absolute path')}</span>
                </span>
                <Space.Compact className="w-full">
                  <AutoComplete
                    className="min-w-0 flex-1"
                    value={form.cwd}
                    onChange={cwd => update({ cwd })}
                    options={workspaceOptions}
                    filterOption={(input, option) => String(option?.value ?? '').toLowerCase().includes(input.toLowerCase())}
                    placeholder="/path/to/project"
                    popupMatchSelectWidth
                  >
                    <Input
                      data-testid="schedule-cwd-input"
                      aria-required="true"
                      status={invalidField === 'schedule-cwd' ? 'error' : undefined}
                      className="font-mono text-[12px]"
                      aria-label={L('工作目录', 'Workspace')}
                      allowClear
                    />
                  </AutoComplete>
                  {capabilities.data?.directoryPicker && (
                    <Button icon={<FolderOpen size={13}/>} loading={pickDirectory.isPending} onClick={() => pickDirectory.mutate()}>
                      {L('浏览', 'Browse')}
                    </Button>
                  )}
                </Space.Compact>
                {invalidField === 'schedule-cwd' && error && <InlineFieldError message={error} testId="schedule-cwd-error"/>}
              </div>
            </div>
          ) : session && !editing ? (
            isCurrentMain ? (
              <div className="flex flex-col gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50/70 px-3 py-2.5">
                <Checkbox
                  checked={appendFollowsMain}
                  onChange={event => update({ appendSessionId: event.target.checked ? SCHEDULE_MAIN_SESSION_ID : session.id })}
                >
                  <span className="text-[12px] font-medium text-zinc-800">{L('跟随当前活跃主会话（推荐）', 'Follow active Main Session (Recommended)')}</span>
                </Checkbox>
                <span className="pl-6 text-[12px] text-zinc-500">
                  {appendFollowsMain
                    ? L('主会话交接换代后会自动投递给新一代主会话，不会因旧主会话归档而停用。', 'Automatically delivers to the new Main Session after handover without pausing.')
                    : L(`仅绑定当前会话「${session.title || session.cwd}」，该会话归档后定时任务会自动停用。`, `Bound only to "${session.title || session.cwd}"; pauses automatically if archived.`)}
                </span>
              </div>
            ) : (
              <span className="text-[12px] text-zinc-600">{L('追加到当前会话「', 'Append to current session "')}{session.title || session.cwd}」</span>
            )
          ) : (
            <div className="flex flex-col gap-1" data-validation-field="schedule-append-session">
              <span className={label}>{L('目标会话', 'Target Session')}<RequiredMark /></span>
              <Select
                status={invalidField === 'schedule-append-session' ? 'error' : undefined}
                value={form.appendSessionId || undefined}
                placeholder={L('选择会话', 'Select Session')}
                notFoundContent={L('没有可追加的会话', 'No sessions available')}
                showSearch={!isTouchOrMobile}
                optionFilterProp="title"
                onDropdownVisibleChange={open => { if (open && isTouchOrMobile) blurActiveEditableElement(); }}
                options={[
                  {
                    value: SCHEDULE_MAIN_SESSION_ID,
                    title: L(`当前活跃主会话 跟随主会话 main ${mainSession?.title ?? ''}`, `Active Main Session Follow Main main ${mainSession?.title ?? ''}`),
                    label: (
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sky-50 px-1.5 py-px text-[10.5px] font-medium text-sky-700 ring-1 ring-sky-200/80">
                          <Sparkles size={9}/>{L('自动跟随', 'Auto-follow')}
                        </span>
                        <span className="min-w-0 truncate font-medium text-zinc-800">{L('当前活跃主会话', 'Active Main Session')}</span>
                        <span className="ml-auto shrink-0 text-[12px] text-zinc-400">
                          {mainSession ? (mainSession.title || mainSession.cwd) : L('换代自动跟随', 'Auto-follows handover')}
                        </span>
                      </span>
                    )
                  },
                  ...candidates.map(item => ({
                    value: item.id,
                    title: `${item.title || item.cwd} ${item.cwd}`,
                    label: (
                      <span className="flex min-w-0 items-center gap-2">
                        <AgentIcon agentId={item.agentId} size={15}/>
                        <span className="min-w-0 truncate">{item.title || item.cwd}</span>
                        <span className="ml-auto shrink-0 font-mono text-[12px] text-zinc-400">{item.cwd.split(/[\\/]/).filter(Boolean).pop()}</span>
                      </span>
                    )
                  }))
                ]}
                onChange={appendSessionId => update({ appendSessionId })}
              />
              {invalidField === 'schedule-append-session' && error && <InlineFieldError message={error}/>}
            </div>
          )}
        </div>

        <SettingsDisclosureSection
          groupId="schedule-advanced"
          icon={SlidersHorizontal}
          title={L('高级选项：模型覆盖、任务名称与时区', 'Advanced: Model Override, Custom Name & Timezone')}
          description={L('以下选项均已有默认推荐值；按需自定义模型与思考深度或展示名称。', 'All options below come with ready-to-use defaults; optionally override model/effort or display name.')}
          customizedCount={scheduleAdvancedCustomizedCount}
          summaryChips={[
            formTimezone,
            ...(form.delivery === 'new_session' && form.model ? [form.model] : []),
            ...(form.name.trim() ? [form.name.trim()] : [])
          ]}
        >
          <div className="space-y-4">
            {form.delivery === 'new_session' && (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <span className={sub}>{L('模型', 'Model')}</span>
                  <CompactSelect
                    size="sm"
                    value={modelSelectState.displayValue}
                    options={modelSelectState.options}
                    placeholder={models.isFetching ? L('正在读取模型…', 'Loading models…') : L('选择模型', 'Select model')}
                    disabledText={models.isFetching ? L('正在读取模型…', 'Loading models…') : L('当前 Agent 未提供模型列表', 'No models reported by Agent')}
                    onChange={model => update({ model, reasoningEffort: '' })}
                  />
                </div>
                {showReasoningEffort && (
                  <div className="flex flex-col gap-1">
                    <span className={sub}>{L('思考深度', 'Reasoning Effort')}</span>
                    <CompactSelect
                      size="sm"
                      value={reasoningSelectState.displayValue}
                      options={reasoningSelectState.options}
                      placeholder={L('选择思考深度', 'Select reasoning effort')}
                      disabledText={L('暂无可选深度', 'No reasoning options')}
                      onChange={reasoningEffort => update({ reasoningEffort })}
                    />
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <AiFieldHeader
                label={L('名称', 'Name')}
                htmlFor="schedule-name-input"
                hint={L('可选', 'Optional')}
                assist={
                  <AiTextAssistControl
                    mode="title_generate"
                    variant="pill"
                    size="xs"
                    popoverSide="top"
                    popoverAlign="end"
                    value={form.name}
                    onChange={name => update({ name })}
                    onFlash={nameFlash.triggerFlash}
                    resetKey={scheduleResetKey}
                    context={() => ({
                      field: L('定时任务名称', 'Schedule name'),
                      purpose: L('用于定时任务列表展示的简短中文任务名称（6–18 字）', 'Short descriptive schedule name for list display'),
                      scheduleSummary: `${when} · ${target}`,
                      maxChars: 20,
                      ...(form.prompt.trim() ? { recentMessages: [{ role: L('定时任务内容', 'Schedule prompt'), text: form.prompt.trim().slice(0, 600) }] } : {})
                    })}
                    testId="schedule-name-ai"
                  />
                }
              />
              <div className={`rounded-lg ${nameFlash.flashClass}`}>
                <Input
                  id="schedule-name-input"
                  value={form.name}
                  onChange={event => update({ name: event.target.value })}
                  placeholder={form.prompt.trim() ? form.prompt.trim().slice(0, 24) : L('不填则取内容开头', 'Defaults to prompt opening')}
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-3 py-2 text-[12px]">
              <span className="text-zinc-500">{L('执行时区', 'Execution Timezone')}</span>
              <code className="font-mono text-[11.5px] font-medium text-zinc-700">{formTimezone}</code>
            </div>
          </div>
        </SettingsDisclosureSection>
      </div>

      <div className="shrink-0 border-t border-zinc-100 bg-zinc-50 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
        <div className="mb-2.5 flex min-w-0 items-start gap-2 text-[12px] leading-5">
          <AlarmClock size={13} className="mt-1 shrink-0 text-zinc-400"/>
          <div className="min-w-0">
            <div className="text-zinc-800">
              <span className="font-medium">{when}</span>
              <span className="text-zinc-400"> · </span>
              <span className="text-zinc-600">{target}</span>
              <span className="ml-1.5 font-mono text-[11px] text-zinc-400">({formTimezone})</span>
            </div>
            {oncePast ? (
              <div className="text-[12px] text-red-600">{L('这个时间已经过去了，换一个。', 'This time is in the past; pick a future time.')}</div>
            ) : form.kind === 'recurring' && (
              <div className="text-[12px] tabular-nums text-zinc-500">
                {upcoming.length
                  ? L(`接下来：${upcoming.map(at => describeRunTime(at, now)).join('、')}`, `Next: ${upcoming.map(at => describeRunTime(at, now)).join(', ')}`)
                  : trigger?.cron
                    ? L('未来两周内不会触发，确认表达式没写错', 'Will not trigger within the next two weeks — double-check the expression')
                    : built?.error}
              </div>
            )}
          </div>
        </div>
        {error && (
          <div role="alert" className="mb-2.5 rounded-md border border-red-100 bg-red-50 px-2.5 py-1.5 text-[12px] leading-5 text-red-700">
            {error}
          </div>
        )}
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto hidden text-[12px] text-zinc-400 sm:inline">
            ⌘/Ctrl + Enter {editing ? L('保存', 'Save') : L('创建', 'Create')}
          </span>
          <Button className="max-sm:!h-11 max-sm:flex-1" onClick={onCancel} disabled={saving}>{L('取消', 'Cancel')}</Button>
          <Button className="max-sm:!h-11 max-sm:flex-1" type="primary" data-testid="schedule-submit-btn" onClick={submit} loading={saving}>
            {editing ? L('保存修改', 'Save Changes') : L('创建', 'Create')}
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * 定时任务面板：
 * - 独立弹窗模式（会话标题栏入口）：带顶部标题栏与关闭按钮；
 * - 嵌入模式（设置中心右侧）：省去重复的「定时任务」大标题，直接呈现控制条与任务列表。
 */
export function ScheduleDialog({
  session,
  mainSessionId,
  sessions,
  onClose,
  onOpenSession,
  embedded = false
}: {
  session?: Session;
  mainSessionId?: string;
  sessions: Session[];
  onClose(): void;
  onOpenSession(id: string): void;
  embedded?: boolean;
}) {
  const L = useBi();
  const { deepLink } = useSettingsDeepLink('schedules');
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api.agents() });
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap({ panel: panelRef, initial: panelRef, dismissible: true, onDismiss: onClose, enabled: !embedded });
  const schedules = useQuery({ queryKey: ['schedules', session?.id ?? 'all'], queryFn: () => api.schedules(session?.id), refetchInterval: 15_000 });
  const actions = useScheduleActions();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Schedule>();
  const [viewTab, setViewTab] = useState<PanelViewTab>('schedules');
  const [filterTab, setFilterTab] = useState<ScheduleFilterTab>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const formOpen = creating || Boolean(editing);
  const closeForm = () => { setCreating(false); setEditing(undefined); };

  // 全局搜索命中「定时任务高级选项」时自动打开表单以展示 schedule-advanced 折叠区
  useEffect(() => {
    if (deepLink?.expandAdvancedGroup === 'schedule-advanced' && !formOpen) {
      setCreating(true);
    }
  }, [deepLink?.expandAdvancedGroup, deepLink?.nonce, formOpen]);

  const recentRuns = useQuery({
    queryKey: ['schedules', 'recent-runs', session?.id ?? 'all'],
    queryFn: () => api.recentScheduleRuns(session?.id),
    refetchInterval: 15_000,
    enabled: !formOpen
  });
  const [now, setNow] = useState(() => new Date());
  useInterval(() => setNow(new Date()), 30_000);

  const sessionLookup = useMemo(() => new Map(sessions.map(item => [item.id, item])), [sessions]);
  const rawSchedules = schedules.data ?? [];

  const fallbackLastRunMap = useMemo(() => {
    const map = new Map<string, ScheduleRun[]>();
    for (const run of recentRuns.data ?? []) {
      const list = map.get(run.scheduleId);
      if (list) list.push(run);
      else map.set(run.scheduleId, [run]);
    }
    return map;
  }, [recentRuns.data]);

  const hydratedItems = useMemo<HydratedScheduleItem[]>(() => {
    return rawSchedules.map(schedule => {
      const rule = describeScheduleRule(schedule);
      const target = resolveScheduleTargetView(schedule, {
        sessions,
        agents: agents.data ?? [],
        ...(mainSessionId ? { mainSessionId } : {})
      });
      const runs = schedule.recentRuns?.length ? schedule.recentRuns : (fallbackLastRunMap.get(schedule.id) ?? []);
      const lastRun = schedule.lastRun ?? runs[0];
      const needsAttention = scheduleNeedsAttention({ ...schedule, ...(lastRun ? { lastRun } : {}) }, target);
      return {
        schedule,
        rule,
        target,
        lastRun,
        recentRuns: runs,
        needsAttention
      };
    });
  }, [rawSchedules, sessions, agents.data, mainSessionId, fallbackLastRunMap]);

  const { activeItems, inactiveItems, counts } = useMemo(
    () => filterAndPartitionSchedules(hydratedItems, filterTab, searchQuery),
    [hydratedItems, filterTab, searchQuery]
  );

  const summary = useMemo(
    () => summarizeSchedules(rawSchedules, recentRuns.data ?? [], now),
    [rawSchedules, recentRuns.data, now]
  );
  const names = useMemo(() => new Map(rawSchedules.map(item => [item.id, item.name])), [rawSchedules]);
  const loadError = schedules.error instanceof Error ? schedules.error.message : undefined;
  const toast = useToast();
  useUpdateEffect(() => {
    if (loadError) toast.show(L(`读取定时任务失败：${loadError}`, `Failed to load schedules: ${loadError}`));
  }, [loadError]);

  const openSession = (id: string) => { onOpenSession(id); onClose(); };

  const filterChips: Array<{ id: ScheduleFilterTab; label: string; count: number; dot?: string }> = [
    { id: 'all', label: L('全部', 'All'), count: counts.all },
    { id: 'active', label: L('启用中', 'Active'), count: counts.active, dot: 'bg-emerald-500' },
    { id: 'inactive', label: L('已停用', 'Inactive'), count: counts.inactive, dot: 'bg-zinc-300' },
    ...(counts.attention > 0 || filterTab === 'attention'
      ? [{ id: 'attention' as const, label: L('需关注', 'Attention'), count: counts.attention, dot: 'bg-red-500' }]
      : [])
  ];

  const showTopChrome = !embedded || formOpen;
  const recentFailures = (recentRuns.data ?? []).filter(r => r.status === 'failed').length;

  const inner = (
    <div
      ref={panelRef}
      data-testid="schedules-panel"
      role={embedded ? undefined : 'dialog'}
      aria-modal={embedded ? undefined : 'true'}
      aria-label={embedded ? undefined : L('定时任务', 'Schedules')}
      className={embedded
        ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
        : 'ui-dialog flex h-[100dvh] w-full max-w-4xl flex-col overflow-hidden rounded-none border-0 bg-white shadow-[0_24px_80px_rgba(24,24,27,.2)] sm:h-[min(780px,88dvh)] sm:rounded-[14px] sm:border sm:border-zinc-200'}
    >
      {showTopChrome && (
        <div className="flex min-h-12 shrink-0 items-center gap-2 border-b border-zinc-100 px-3.5 py-1.5 sm:h-12 sm:px-5 sm:py-0">
          {formOpen ? (
            <>
              <button
                type="button"
                onClick={closeForm}
                aria-label={L('返回列表', 'Back to list')}
                className="ui-press -ml-1.5 grid h-10 w-10 place-items-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 sm:h-8 sm:w-8"
              >
                <ArrowLeft size={18} className="sm:h-4 sm:w-4"/>
              </button>
              <div className={embedded ? 'text-[14px] font-semibold text-zinc-900' : 'text-[15px] font-semibold text-zinc-900'}>
                {editing ? L('编辑定时任务', 'Edit Schedule') : L('新建定时任务', 'New Schedule')}
              </div>
            </>
          ) : (
            <>
              <div className="flex min-w-0 items-center gap-2">
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent ring-1 ring-inset ring-zinc-200/70">
                  <AlarmClock size={14}/>
                </span>
                <span className="text-[15px] font-semibold text-zinc-900">{L('定时任务', 'Schedules')}</span>
              </div>
              <span className="hidden min-w-0 truncate rounded-full border border-zinc-200 bg-zinc-50 px-2 py-px text-[11px] font-medium text-zinc-500 sm:inline">
                {session ? L(`「${session.title || session.cwd}」`, `"${session.title || session.cwd}"`) : L('全部会话', 'All Sessions')}
              </span>
            </>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            {!formOpen && rawSchedules.length > 0 && (
              <button
                type="button"
                data-testid="schedule-new-btn"
                onClick={() => setCreating(true)}
                className="ui-press inline-flex h-10 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-[12.5px] font-medium text-accent-fg transition-opacity hover:opacity-90 sm:h-8 sm:px-3 sm:text-[12px]"
              >
                <Plus size={14}/>
                <span>{L('新建任务', 'New')}</span>
              </button>
            )}
            {!embedded && (
              <HoverTooltip content={L('关闭', 'Close')}>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={L('关闭', 'Close')}
                  className="ui-press grid h-10 w-10 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 sm:h-8 sm:w-8"
                >
                  <X size={18} className="sm:h-4 sm:w-4"/>
                </button>
              </HoverTooltip>
            )}
          </div>
        </div>
      )}

      {formOpen ? (
        <DeferredMount
          key={editing?.id ?? 'new'}
          placeholder={<div className="min-h-0 flex-1 overflow-y-auto px-5 py-4"><DeferredSkeleton/></div>}
        >
          <ScheduleForm
            {...(session ? { session } : {})}
            {...(mainSessionId ? { mainSessionId } : {})}
            {...(editing ? { editing } : {})}
            agents={agents.data ?? []}
            sessions={sessions}
            onDone={name => {
              const wasEditing = Boolean(editing);
              closeForm();
              toast.show(wasEditing ? L(`已保存「${name}」`, `Saved "${name}"`) : L(`已创建「${name}」`, `Created "${name}"`), 'info');
            }}
            onCancel={closeForm}
          />
        </DeferredMount>
      ) : (
        <DeferredMount placeholder={<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3"><DeferredSkeleton/></div>}>
          <div data-settings-field="schedules-list" className="scroll-mt-4 min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-6">
            <div className="mx-auto w-full max-w-3xl space-y-3.5">
              {schedules.isLoading && (
                <div className="flex items-center gap-2 py-3 text-[12px] text-zinc-400">
                  <Spinner size={13}/>{L('正在读取定时任务…', 'Loading schedules…')}
                </div>
              )}

              {!schedules.isLoading && !rawSchedules.length && (
                <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-200 bg-zinc-50/40 px-6 py-12 text-center">
                  <div className="grid h-11 w-11 place-items-center rounded-2xl bg-zinc-100 text-zinc-500">
                    <AlarmClock size={20}/>
                  </div>
                  <div className="mt-3 text-[14px] font-semibold text-zinc-800">
                    {session ? L('这个会话还没有定时任务', 'No schedules for this session yet') : L('还没有定时任务', 'No schedules yet')}
                  </div>
                  <p className="mt-1 max-w-sm text-[12px] leading-5 text-zinc-400">
                    {L('让 Agent 按时做事：每天早上汇总、工作日巡检、某个时间点提醒。也可以直接在对话里让 Agent 注册。', 'Automate recurring summaries, weekday checks, or timed reminders. You can also ask any Agent to register schedules in chat.')}
                  </p>
                  <button
                    type="button"
                    data-testid="schedule-empty-new-btn"
                    onClick={() => setCreating(true)}
                    className="ui-press mt-3 inline-flex h-11 items-center gap-1.5 rounded-lg bg-accent px-5 text-[13.5px] font-medium text-accent-fg transition-opacity hover:opacity-90 sm:h-9 sm:px-4 sm:text-[13px]"
                  >
                    <Plus size={14}/>
                    <span>{L('新建定时任务', 'New Schedule')}</span>
                  </button>
                </div>
              )}

              {rawSchedules.length > 0 && (
                <>
                  {/* 顶部控制栏：视图切换 + （嵌入模式下的）新建按钮 */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <SlidingSegmented<PanelViewTab>
                      role="tablist"
                      size="sm"
                      ariaLabel={L('定时任务视图', 'Schedules View')}
                      value={viewTab}
                      onChange={setViewTab}
                      options={[
                        {
                          value: 'schedules',
                          label: (
                            <span className="inline-flex items-center gap-1.5">
                              <span>{L('任务列表', 'Schedules')}</span>
                              <span className="tabular-nums text-[11px] text-zinc-400">{rawSchedules.length}</span>
                            </span>
                          )
                        },
                        {
                          value: 'activity',
                          label: (
                            <span className="inline-flex items-center gap-1.5">
                              <span>{L('执行动态', 'Activity')}</span>
                              {recentFailures > 0 && <span className="h-1.5 w-1.5 rounded-full bg-red-500"/>}
                            </span>
                          )
                        }
                      ]}
                    />

                    {embedded && (
                      <button
                        type="button"
                        data-testid="schedule-new-btn"
                        onClick={() => setCreating(true)}
                        className="ui-press inline-flex h-10 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-[12.5px] font-medium text-accent-fg transition-opacity hover:opacity-90 sm:h-8 sm:px-3 sm:text-[12px]"
                      >
                        <Plus size={13.5}/>
                        <span>{L('新建定时任务', 'New Schedule')}</span>
                      </button>
                    )}
                  </div>

                  {/* 「即将触发 + 24 小时脉搏」条 */}
                  <SchedulePulseStrip summary={summary} now={now}/>

                  {viewTab === 'schedules' ? (
                    <>
                      {/* 筛选条 + 搜索框 */}
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar sm:gap-1">
                          {filterChips.map(chip => {
                            const active = filterTab === chip.id;
                            return (
                              <button
                                key={chip.id}
                                type="button"
                                data-testid={`schedule-filter-${chip.id}`}
                                onClick={() => setFilterTab(chip.id)}
                                className={`ui-press inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-[12.5px] font-medium whitespace-nowrap transition-colors sm:h-7 sm:px-2.5 sm:text-[12px] ${
                                  active
                                    ? 'border-zinc-300 bg-white text-zinc-900 shadow-sm'
                                    : 'border-transparent bg-zinc-100/80 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'
                                }`}
                              >
                                {chip.dot && <span className={`h-1.5 w-1.5 rounded-full ${chip.dot}`}/>}
                                <span>{chip.label}</span>
                                <span className="tabular-nums text-[11px] text-zinc-400">{chip.count}</span>
                              </button>
                            );
                          })}
                        </div>

                        <div className="ui-field-within relative flex h-11 w-full items-center rounded-lg border border-zinc-200/90 bg-white px-3 sm:h-8 sm:w-56 sm:px-2.5">
                          <Search size={14} className="shrink-0 text-zinc-400 sm:h-[13px] sm:w-[13px]"/>
                          <input
                            type="text"
                            data-testid="schedule-search-input"
                            value={searchQuery}
                            onChange={event => setSearchQuery(event.target.value)}
                            placeholder={L('搜索名称、指令、会话、cron…', 'Search tasks, prompts, cron…')}
                            aria-label={L('搜索定时任务', 'Search schedules')}
                            className="min-w-0 flex-1 bg-transparent pl-2 pr-1 text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:text-[12px]"
                          />
                          {searchQuery && (
                            <HoverTooltip content={L('清空搜索', 'Clear search')}>
                              <button
                                type="button"
                                aria-label={L('清空搜索', 'Clear search')}
                                onClick={() => setSearchQuery('')}
                                className="grid h-9 w-9 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 sm:h-5 sm:w-5"
                              >
                                <X size={13} className="sm:h-[11px] sm:w-[11px]"/>
                              </button>
                            </HoverTooltip>
                          )}
                        </div>
                      </div>

                      {/* 列表分组展示：启用中 vs 已暂停/已结束 */}
                      {!activeItems.length && !inactiveItems.length ? (
                        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-200 bg-zinc-50/40 px-4 py-10 text-center">
                          <div className="text-[13px] font-medium text-zinc-700">{L('没有匹配的定时任务', 'No matching schedules')}</div>
                          <div className="mt-1 text-[12px] text-zinc-400">
                            {searchQuery
                              ? L('试试换个关键词，或清空筛选条件。', 'Try another keyword or clear your filters.')
                              : L('当前分组下暂无定时任务。', 'Nothing in this status filter.')}
                          </div>
                          {(searchQuery || filterTab !== 'all') && (
                            <button
                              type="button"
                              onClick={() => { setSearchQuery(''); setFilterTab('all'); }}
                              className="ui-press mt-3 h-10 rounded-lg border border-zinc-200 bg-white px-4 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 sm:h-auto sm:px-3 sm:py-1.5 sm:text-[12px]"
                            >
                              {L('重置筛选', 'Reset filters')}
                            </button>
                          )}
                        </div>
                      ) : (
                        <div className="space-y-4">
                          {activeItems.length > 0 && (
                            <section className="space-y-2" aria-label={L('启用中的任务', 'Active schedules')}>
                              {filterTab === 'all' && inactiveItems.length > 0 && (
                                <div className="flex items-center gap-2 px-0.5 text-[11px] font-semibold tracking-wide text-zinc-400">
                                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500"/>
                                  <span>{L(`运行计划中 · ${activeItems.length}`, `Active Schedules · ${activeItems.length}`)}</span>
                                </div>
                              )}
                              <div className="space-y-2.5">
                                {activeItems.map(item => (
                                  <ScheduleCard
                                    key={item.schedule.id}
                                    item={item}
                                    sessionLookup={sessionLookup}
                                    now={now}
                                    actions={actions}
                                    onOpenSession={openSession}
                                    onEdit={setEditing}
                                  />
                                ))}
                              </div>
                            </section>
                          )}

                          {inactiveItems.length > 0 && (
                            <section className="space-y-2" aria-label={L('已暂停与已结束的任务', 'Paused and finished schedules')}>
                              {filterTab === 'all' && activeItems.length > 0 && (
                                <div className="flex items-center gap-2 px-0.5 pt-1 text-[11px] font-semibold tracking-wide text-zinc-400">
                                  <span className="h-1.5 w-1.5 rounded-full bg-zinc-300"/>
                                  <span>{L(`已暂停与已结束 · ${inactiveItems.length}`, `Paused & Completed · ${inactiveItems.length}`)}</span>
                                </div>
                              )}
                              <div className="space-y-2.5">
                                {inactiveItems.map(item => (
                                  <ScheduleCard
                                    key={item.schedule.id}
                                    item={item}
                                    sessionLookup={sessionLookup}
                                    now={now}
                                    actions={actions}
                                    onOpenSession={openSession}
                                    onEdit={setEditing}
                                  />
                                ))}
                              </div>
                            </section>
                          )}
                        </div>
                      )}
                    </>
                  ) : (
                    <GlobalActivityView
                      runs={recentRuns.data ?? []}
                      names={names}
                      sessionLookup={sessionLookup}
                      now={now}
                      onOpenSession={openSession}
                    />
                  )}
                </>
              )}
            </div>
          </div>
        </DeferredMount>
      )}
    </div>
  );

  if (embedded) return <>{inner}{actions.toast}{toast.toast}</>;

  return (
    <div
      className="ui-overlay ui-overlay-sheet fixed inset-0 z-[60] grid place-items-center bg-scrim/30 p-0 sm:p-4"
      onMouseDown={event => { if (event.currentTarget === event.target) onClose(); }}
    >
      {inner}
      {actions.toast}{toast.toast}
    </div>
  );
}
