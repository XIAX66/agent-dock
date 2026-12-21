import { isMainSessionScheduleTarget, sanitizeAgentTitle, SCHEDULE_MAIN_SESSION_ID } from '@agent-dock/agent-dock-shared';
import type { Agent, CreateScheduleInput, Schedule, ScheduleDelivery, ScheduleRun, ScheduleTargetKind, ScheduleTargetLarkInfo, Session, UpdateScheduleInput } from './api';
import { defaultRecurrence, describeCron, describeCronNatural, describeInterval, nextCronRuns, nextIntervalRuns, recurrenceToTrigger, toLocalInput, type Recurrence } from './recurrence';
import { modelBadge, modelBadgeText } from './model-label';
import { describeActivityTime } from './session-details';
import { bi, localizedRecord } from './i18n';

export { isMainSessionScheduleTarget, SCHEDULE_MAIN_SESSION_ID };

/**
 * 定时任务面板的展示与表单规则。纯函数，不依赖 React，组件只管渲染。
 * cron 本身的合法性由服务端（croner）判定，这里只拦明显不对的输入，避免两套解析规则打架。
 */

export const deliveryLabels: Record<ScheduleDelivery, string> = localizedRecord(
  { new_session: '每次新开会话', append: '追加到已有会话' },
  { new_session: 'New Session Each Run', append: 'Append to Session' }
);
export const deliveryHints: Record<ScheduleDelivery, string> = localizedRecord(
  {
    new_session: '每次触发用下面的 Agent 和目录新建一个会话，互不干扰。适合巡检、汇总、提醒。',
    append: '接着在选定的会话里发，上下文连续。选择「当前活跃主会话」可在换代交接后自动跟随；会话正忙时本次跳过。'
  },
  {
    new_session: 'Starts an isolated session on each run with the selected Agent and workspace. Great for checks, summaries, and reminders.',
    append: 'Appends directly to the chosen session to keep context continuous. Pick Active Main Session to auto-follow handovers; skipped if busy.'
  }
);

/** 新建表单里「追加到已有会话」的默认目标：在主会话内打开时默认跟随主会话换代。 */
export function defaultAppendTarget(options: { sessionId?: string; mainSessionId?: string; fallbackSessionId?: string }): string {
  if (options.sessionId && options.mainSessionId && options.sessionId === options.mainSessionId) {
    return SCHEDULE_MAIN_SESSION_ID;
  }
  return options.sessionId ?? options.fallbackSessionId ?? '';
}

export const runStatusLabels: Record<ScheduleRun['status'], string> = localizedRecord(
  { delivered: '已投递', skipped: '已跳过', failed: '失败' },
  { delivered: 'Delivered', skipped: 'Skipped', failed: 'Failed' }
);

const pad = (n: number) => String(n).padStart(2, '0');

export function formatScheduleTime(iso?: string | null): string {
  if (!iso) return '—';
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return iso;
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

/** 「触发规则」一列：常见周期用人话，其余原样显示 cron。 */
export function describeTrigger(schedule: Pick<Schedule, 'cron' | 'runAt' | 'intervalMinutes'>): string {
  if (schedule.cron) return describeCron(schedule.cron);
  if (schedule.intervalMinutes) return describeInterval(schedule.intervalMinutes);
  return bi(`单次 ${formatScheduleTime(schedule.runAt)}`, `Once ${formatScheduleTime(schedule.runAt)}`);
}

/** 距离下次触发还有多久，给列表右侧的小字用。 */
export function describeCountdown(at: Date, now: Date): string {
  const minutes = Math.round((at.getTime() - now.getTime()) / 60_000);
  if (minutes <= 0) return bi('即将触发', 'Due soon');
  if (minutes < 60) return bi(`${minutes} 分钟后`, `in ${minutes}m`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? bi(`${hours} 小时 ${minutes % 60} 分后`, `in ${hours}h ${minutes % 60}m`) : bi(`${hours} 小时后`, `in ${hours}h`);
  return bi(`${Math.round(hours / 24)} 天后`, `in ${Math.round(hours / 24)}d`);
}

export type ScheduleSummary = { active: number; inactive: number; dueToday: number; ran24h: number; failed24h: number; next?: Schedule };

/** 顶部概览：启用数、今天还要触发几个、最近 24 小时执行与失败次数、最近一个要触发的任务。 */
export function summarizeSchedules(schedules: Schedule[], runs: ScheduleRun[], now: Date): ScheduleSummary {
  const endOfDay = new Date(now); endOfDay.setHours(23, 59, 59, 999);
  const active = schedules.filter(item => item.enabled);
  const upcoming = active.filter(item => item.nextRunAt).sort((a, b) => a.nextRunAt!.localeCompare(b.nextRunAt!));
  const since = now.getTime() - 86_400_000;
  const recent = runs.filter(run => new Date(run.fireAt).getTime() >= since);
  return {
    active: active.length,
    inactive: schedules.length - active.length,
    dueToday: upcoming.filter(item => new Date(item.nextRunAt!).getTime() <= endOfDay.getTime()).length,
    ran24h: recent.filter(run => run.status === 'delivered').length,
    failed24h: recent.filter(run => run.status === 'failed').length,
    ...(upcoming[0] ? { next: upcoming[0] } : {})
  };
}

/** 状态徽标：启用中看下次时间；停用时区分「单次已执行」和「已暂停」。 */
export function scheduleState(schedule: Pick<Schedule, 'enabled' | 'cron' | 'intervalMinutes' | 'lastRunAt' | 'lastStatus'>): { label: string; tone: 'active' | 'paused' | 'done' | 'failed' } {
  if (schedule.enabled) return { label: bi('启用中', 'Active'), tone: 'active' };
  if (!isRecurringSchedule(schedule) && schedule.lastRunAt) return { label: bi('已执行', 'Completed'), tone: 'done' };
  if (schedule.lastStatus === 'failed') return { label: bi('已停用', 'Stopped'), tone: 'failed' };
  return { label: bi('已暂停', 'Paused'), tone: 'paused' };
}

/** 只有周期任务、或还没执行过的单次任务能恢复；与服务端 resume 的规则一致。 */
export function canResume(schedule: Pick<Schedule, 'enabled' | 'cron' | 'intervalMinutes' | 'lastRunAt'>): boolean {
  return !schedule.enabled && (isRecurringSchedule(schedule) || !schedule.lastRunAt);
}

export function isRecurringSchedule(schedule: Pick<Schedule, 'cron' | 'intervalMinutes'>): boolean {
  return Boolean(schedule.cron || schedule.intervalMinutes);
}

/**
 * 表单状态。投递目标按方式分开：
 * - new_session：直接选 Agent / 目录 / 模型 / 思考深度；
 * - append：选一个已有会话。
 * 会话标题栏入口由调用方把本会话的配置预填进来，并传 `parentSessionId` 把新会话挂在它下面。
 */
export type ScheduleFormState = {
  name: string;
  prompt: string;
  kind: 'recurring' | 'once';
  recurrence: Recurrence;
  runAt: string;
  delivery: ScheduleDelivery;
  agentId: string;
  cwd: string;
  model: string;
  reasoningEffort: string;
  appendSessionId: string;
};

export const emptyScheduleForm: ScheduleFormState = { name: '', prompt: '', kind: 'recurring', recurrence: defaultRecurrence, runAt: '', delivery: 'new_session', agentId: '', cwd: '', model: '', reasoningEffort: '', appendSessionId: '' };

/**
 * 表单 → 请求体。返回 error 时不发请求。
 * `runAt` 来自 <input type="datetime-local">，没有时区，按浏览器本地时间解释后转成 ISO。
 */
export function scheduleFormToInput(form: ScheduleFormState, options: { parentSessionId?: string; now?: Date } = {}): { input?: CreateScheduleInput; error?: string } {
  const prompt = form.prompt.trim();
  if (!prompt) return { error: bi('请填写到点要发给 Agent 的内容。', 'Please enter the prompt to send to the Agent.') };
  let target: Pick<CreateScheduleInput, 'sessionId' | 'template'>;
  if (form.delivery === 'append') {
    if (!form.appendSessionId) return { error: bi('请选择要追加到的会话。', 'Please select a target session.') };
    target = { sessionId: form.appendSessionId };
  } else {
    if (!form.agentId) return { error: bi('请选择 Agent。', 'Please select an Agent.') };
    if (!form.cwd.trim()) return { error: bi('请选择工作目录。', 'Please select a workspace directory.') };
    const reasoningEffort = form.reasoningEffort.trim();
    target = {
      template: {
        agentId: form.agentId,
        cwd: form.cwd.trim(),
        ...(form.model ? { model: form.model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {})
      },
      ...(options.parentSessionId ? { sessionId: options.parentSessionId } : {})
    };
  }
  const base = { ...target, prompt, delivery: form.delivery, ...(form.name.trim() ? { name: form.name.trim() } : {}) };
  if (form.kind === 'recurring') {
    const built = recurrenceToTrigger(form.recurrence);
    if (!built.trigger) return { error: built.error };
    return { input: { ...base, ...built.trigger, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } };
  }
  const at = new Date(form.runAt);
  if (!form.runAt || Number.isNaN(at.getTime())) return { error: bi('请选择触发时间。', 'Please select a trigger time.') };
  if (at.getTime() <= (options.now ?? new Date()).getTime()) return { error: bi('触发时间已经过去。', 'The trigger time is in the past.') };
  return { input: { ...base, runAt: at.toISOString() } };
}

/**
 * 「追加到已有会话」可选的会话：未归档（服务端会拒绝归档会话），且不是定时任务自己生出来的——
 * 那些会话会被自动归档，绑上去过几天任务就停了。按最近对话时间倒序。
 */
export function bindableSessions<T extends { archivedAt?: string | null; systemPrompt?: string; lastMessageAt?: string | null; updatedAt: string }>(sessions: T[]): T[] {
  return sessions
    .filter(session => !session.archivedAt && !isScheduledSession(session))
    .sort((a, b) => (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt));
}

/** 最近用过的工作目录（去重），给目录下拉当候选。 */
export function recentWorkspaces(sessions: Array<{ cwd: string; archivedAt?: string | null; lastMessageAt?: string | null; updatedAt: string }>, extra: Array<string | undefined> = []): string[] {
  const ordered = [...sessions].sort((a, b) => (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt));
  return [...new Set([...extra, ...ordered.map(session => session.cwd)].filter((path): path is string => Boolean(path)))].slice(0, 30);
}

export function parseScheduleTemplate(raw?: string | null): { agentId: string; cwd: string; model?: string; reasoningEffort?: string } | undefined {
  try {
    const value = JSON.parse(raw ?? '') as { agentId?: unknown; cwd?: unknown; model?: unknown; reasoningEffort?: unknown };
    return typeof value.agentId === 'string' && typeof value.cwd === 'string'
      ? {
          agentId: value.agentId,
          cwd: value.cwd,
          ...(typeof value.model === 'string' && value.model ? { model: value.model } : {}),
          ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {})
        }
      : undefined;
  } catch { return undefined; }
}

/** 由定时任务新建的会话。依据是它的 systemPrompt 种子（见 server 的 buildScheduleSessionSeed），不加表列。 */
export function isScheduledSession(session: { systemPrompt?: string }): boolean {
  return /^你是定时任务 sch_/.test(session.systemPrompt ?? '');
}


const pad2 = (value: number) => String(value).padStart(2, '0');

/**
 * cron 反解回表单里的「周期」选项。只认表单自己能生成的几种形态；其余原样落到「自定义」，
 * 这样编辑时不会把用户手写的表达式悄悄改掉。
 */
export function cronToRecurrence(cron: string): Recurrence {
  const parts = cron.trim().split(/\s+/);
  const custom: Recurrence = { ...defaultRecurrence, kind: 'custom', cron };
  if (parts.length !== 5) return custom;
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  if (!/^\d+$/.test(minute) || dom !== '*' || month !== '*') return custom;
  if (hour === '*' && dow === '*') return { ...defaultRecurrence, kind: 'hourly', minute: Number(minute), cron };
  if (!/^\d+$/.test(hour)) return custom;
  const time = `${pad2(Number(hour))}:${pad2(Number(minute))}`;
  if (dow === '*') return { ...defaultRecurrence, kind: 'daily', time, cron };
  if (dow === '1-5') return { ...defaultRecurrence, kind: 'weekdays', time, cron };
  if (/^[0-6](,[0-6])*$/.test(dow)) return { ...defaultRecurrence, kind: 'weekly', time, weekdays: dow.split(',').map(Number), cron };
  return custom;
}

/** 已有任务 → 编辑表单的初始值。 */
export function scheduleToForm(schedule: Schedule, fallback: Pick<ScheduleFormState, 'agentId' | 'cwd'>): ScheduleFormState {
  const template = parseScheduleTemplate(schedule.sessionTemplate);
  const base: ScheduleFormState = {
    ...emptyScheduleForm,
    name: schedule.name,
    prompt: schedule.prompt,
    delivery: schedule.delivery,
    agentId: template?.agentId ?? fallback.agentId,
    cwd: template?.cwd ?? fallback.cwd,
    model: template?.model ?? '',
    reasoningEffort: template?.reasoningEffort ?? '',
    appendSessionId: schedule.delivery === 'append' ? schedule.sessionId ?? '' : ''
  };
  if (schedule.intervalMinutes) {
    const minutes = schedule.intervalMinutes;
    const unit = minutes % 1440 === 0 ? { everyUnit: 'day' as const, every: minutes / 1440 } : minutes % 60 === 0 ? { everyUnit: 'hour' as const, every: minutes / 60 } : { everyUnit: 'minute' as const, every: minutes };
    return { ...base, kind: 'recurring', recurrence: { ...defaultRecurrence, kind: 'interval', ...unit } };
  }
  if (schedule.cron) return { ...base, kind: 'recurring', recurrence: cronToRecurrence(schedule.cron) };
  return { ...base, kind: 'once', runAt: schedule.runAt ? toLocalInput(new Date(schedule.runAt)) : '' };
}

/**
 * 编辑表单 → PATCH 请求体。和创建共用同一套校验；触发时间的三个字段都显式给出（没用到的给 null），
 * 因为服务端把「没给」当作「保持原值」，从 cron 换成固定间隔时必须把 cron 清掉。
 */
export function scheduleFormToUpdate(form: ScheduleFormState, options: { now?: Date } = {}): { input?: UpdateScheduleInput; error?: string } {
  const result = scheduleFormToInput(form, options);
  if (!result.input) return { error: result.error };
  const { sessionId, template, prompt, delivery, name, cron, intervalMinutes, runAt, timezone } = result.input;
  return { input: {
    name: name ?? '', prompt, ...(delivery ? { delivery } : {}),
    ...(delivery === 'append' && sessionId ? { sessionId } : {}),
    ...(template ? { template } : {}),
    cron: cron ?? null, intervalMinutes: intervalMinutes ?? null, runAt: runAt ?? null,
    ...(timezone ? { timezone } : {})
  } };
}

export interface ScheduleRuleView {
  kind: 'cron' | 'interval' | 'once';
  primary: string;
  expression?: string;
  timezone: string;
  isNonLocalTimezone: boolean;
}

export function currentBrowserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** 面向任务列表展示的触发规则视图：翻译 cron/间隔/单次时间，并保留原始表达式与时区。 */
export function describeScheduleRule(
  schedule: Pick<Schedule, 'cron' | 'runAt' | 'intervalMinutes' | 'timezone'>,
  localTimezone = currentBrowserTimezone()
): ScheduleRuleView {
  const timezone = schedule.timezone || localTimezone;
  const isNonLocalTimezone = Boolean(timezone && localTimezone && timezone !== localTimezone);
  if (schedule.cron) {
    const natural = describeCronNatural(schedule.cron);
    return {
      kind: 'cron',
      primary: natural.summary,
      expression: natural.raw,
      timezone,
      isNonLocalTimezone
    };
  }
  if (schedule.intervalMinutes) {
    return {
      kind: 'interval',
      primary: describeInterval(schedule.intervalMinutes),
      timezone,
      isNonLocalTimezone
    };
  }
  return {
    kind: 'once',
    primary: bi(`单次 ${formatScheduleTime(schedule.runAt)}`, `Once ${formatScheduleTime(schedule.runAt)}`),
    timezone,
    isNonLocalTimezone
  };
}

/** 过去触发时间的可读描述（刚刚 / N 分钟前 / 今天 HH:mm / 昨天 HH:mm）。 */
export function describePastRunTime(iso: string, now: Date): string {
  return describeActivityTime(iso, now);
}

/** 下次触发是否在指定分钟窗口内（默认 60 分钟内），用于视觉高亮即将执行的任务。 */
export function isImminentRun(at: Date, now: Date, windowMinutes = 60): boolean {
  return at.getTime() - now.getTime() <= windowMinutes * 60_000;
}

/**
 * 计算任务详情抽屉里的后续触发时间预览。
 * 非本地时区或客户端无法解析的 cron（如 @daily / 6 段表达式）直接回退服务端权威 `nextRunAt`，
 * 避免用浏览器本地时区算出一组漂移的时间。
 */
export function computeScheduleUpcomingPreview(
  schedule: Pick<Schedule, 'enabled' | 'intervalMinutes' | 'nextRunAt' | 'cron' | 'runAt'>,
  isNonLocalTimezone: boolean,
  now: Date
): Date[] {
  if (!schedule.enabled) return [];
  if (schedule.intervalMinutes) {
    const first = schedule.nextRunAt ? new Date(schedule.nextRunAt) : new Date(now.getTime() + schedule.intervalMinutes * 60_000);
    if (Number.isNaN(first.getTime())) return [];
    return [first, ...nextIntervalRuns(schedule.intervalMinutes, first, 2)];
  }
  if (schedule.cron) {
    if (!isNonLocalTimezone) {
      const runs = nextCronRuns(schedule.cron, now, 3);
      if (runs.length > 0) return runs;
    }
    if (schedule.nextRunAt) {
      const next = new Date(schedule.nextRunAt);
      return Number.isNaN(next.getTime()) ? [] : [next];
    }
    return [];
  }
  if (schedule.runAt) {
    const at = new Date(schedule.runAt);
    return Number.isNaN(at.getTime()) ? [] : [at];
  }
  return [];
}

export interface ScheduleTargetView {
  kind: ScheduleTargetKind;
  followsMain: boolean;
  delivery: ScheduleDelivery;
  deliveryLabel: string;
  deliveryHint: string;
  destinationLabel: string;
  subDestinationLabel?: string;
  targetSessionId?: string;
  sessionArchived: boolean;
  sessionMissing: boolean;
  mainUnavailable: boolean;
  agentId?: string;
  agentName?: string;
  modelText?: string;
  isDefaultModel: boolean;
  cwd?: string;
  cwdBase?: string;
  lark?: ScheduleTargetLarkInfo | null;
  hasTargetIssue: boolean;
}

function pathBaseName(path?: string | null): string | undefined {
  if (!path) return undefined;
  if (path === '/') return '/';
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.pop() || path;
}

/**
 * 统一解析定时任务「谁在跑、跑去哪」展示视图：
 * 优先采用服务端 `resolvedTarget`（包含跨代主会话、飞书托管群/群聊/私聊及已归档会话标题），
 * 并融合前端最新的 `sessions` / `agents` / `mainSessionId` 状态。
 */
export function resolveScheduleTargetView(
  schedule: Schedule,
  context: {
    sessions?: Session[];
    agents?: Agent[];
    mainSessionId?: string;
  } = {}
): ScheduleTargetView {
  const { sessions = [], agents = [], mainSessionId } = context;
  const sessionMap = new Map(sessions.map(item => [item.id, item]));
  const agentMap = new Map(agents.map(item => [item.id, item]));
  const serverTarget = schedule.resolvedTarget;
  const template = schedule.delivery === 'new_session' ? parseScheduleTemplate(schedule.sessionTemplate) : undefined;
  const followsMain = serverTarget?.followsMain ?? isMainSessionScheduleTarget(schedule.sessionId);

  const concreteSessionId = followsMain
    ? (mainSessionId ?? serverTarget?.resolvedSessionId ?? undefined)
    : (schedule.sessionId ?? serverTarget?.resolvedSessionId ?? undefined);
  const liveSession = concreteSessionId ? sessionMap.get(concreteSessionId) : undefined;

  const sessionExists = Boolean(liveSession ?? serverTarget?.sessionExists);
  const sessionArchived = Boolean(liveSession?.archivedAt ?? serverTarget?.sessionArchived);
  const mainUnavailable = followsMain && (!concreteSessionId || !sessionExists || sessionArchived);
  const sessionMissing = !followsMain && Boolean(schedule.sessionId) && !sessionExists;

  const lark = serverTarget?.lark ?? null;
  let kind: ScheduleTargetKind = serverTarget?.kind ?? 'standalone';
  if (followsMain) {
    kind = 'main_session';
  } else if (lark?.kind === 'handover') {
    kind = 'lark_handover';
  } else if (lark?.kind === 'lark-group') {
    kind = 'lark_group';
  } else if (lark?.kind === 'lark-p2p') {
    kind = 'lark_p2p';
  } else if (liveSession?.source === 'lark') {
    kind = liveSession.sourceId?.includes(':group') ? 'lark_group' : 'lark_p2p';
  } else if (schedule.sessionId) {
    kind = 'session';
  } else {
    kind = 'standalone';
  }

  const agentId = schedule.delivery === 'new_session'
    ? (template?.agentId ?? serverTarget?.agentId ?? liveSession?.agentId ?? undefined)
    : (liveSession?.agentId ?? serverTarget?.agentId ?? undefined);
  const agentObj = agentId ? agentMap.get(agentId) : undefined;
  const agentName = agentObj?.name ?? serverTarget?.agentName ?? agentId ?? undefined;

  const explicitModel = schedule.delivery === 'new_session'
    ? (template?.model ?? serverTarget?.model ?? undefined)
    : (liveSession?.model ?? serverTarget?.model ?? undefined);
  const explicitEffort = schedule.delivery === 'new_session'
    ? (template?.reasoningEffort ?? serverTarget?.reasoningEffort ?? undefined)
    : (liveSession?.reasoningEffort ?? serverTarget?.reasoningEffort ?? undefined);
  const effectiveModel = explicitModel || (schedule.delivery === 'new_session' ? agentObj?.model : undefined);
  const isDefaultModel = Boolean(!explicitModel && effectiveModel);
  const modelText = modelBadgeText(modelBadge(effectiveModel ?? undefined, explicitEffort ?? undefined));

  const cwd = schedule.delivery === 'new_session'
    ? (template?.cwd ?? serverTarget?.cwd ?? liveSession?.cwd ?? undefined)
    : (liveSession?.cwd ?? serverTarget?.cwd ?? undefined);
  const cwdBase = pathBaseName(cwd);

  const sessionTitle = liveSession?.customTitle?.trim()
    || (liveSession?.titleSource === 'user' ? liveSession?.title?.trim() : sanitizeAgentTitle(liveSession?.title))
    || sanitizeAgentTitle(liveSession?.agentTitle)
    || sanitizeAgentTitle(serverTarget?.sessionTitle)
    || undefined;
  const companionName = serverTarget?.companionName ?? undefined;
  const resolvedDisplayName = companionName && sessionTitle && !sessionTitle.includes(companionName)
    ? `${companionName} · ${sessionTitle}`
    : (companionName || sessionTitle);

  const deliveryLabel = schedule.delivery === 'append'
    ? bi('追加到会话', 'Append to Session')
    : bi('每次新开会话', 'New Session');
  const deliveryHint = schedule.delivery === 'append'
    ? bi('上下文连续', 'Continuous context')
    : bi('独立上下文', 'Isolated session');

  let destinationLabel = '';
  let subDestinationLabel: string | undefined;

  if (followsMain) {
    destinationLabel = bi('跟随主会话 · 自动换代', 'Follow Main · Auto-handoff');
    if (mainUnavailable) {
      subDestinationLabel = bi('当前暂无活跃主会话（到点将跳过）', 'No active Main Session (skips until available)');
    } else {
      const targetName = resolvedDisplayName || concreteSessionId;
      const larkSuffix = lark?.chatName ? bi(` · 飞书「${lark.chatName}」`, ` · Lark "${lark.chatName}"`) : '';
      subDestinationLabel = schedule.delivery === 'append'
        ? bi(`当前指向：${targetName}${larkSuffix}`, `Currently: ${targetName}${larkSuffix}`)
        : bi(`新会话挂靠于：${targetName}${larkSuffix}`, `Attached to: ${targetName}${larkSuffix}`);
    }
  } else if (kind === 'lark_handover' && lark) {
    const chatLabel = lark.chatName || sessionTitle || lark.chatId;
    destinationLabel = bi(`飞书托管群「${chatLabel}」`, `Lark Hosted "${chatLabel}"`);
    if (lark.botName) subDestinationLabel = bi(`机器人：${lark.botName}`, `Bot: ${lark.botName}`);
  } else if (kind === 'lark_group') {
    const chatLabel = lark?.chatName || sessionTitle || schedule.sessionId || '';
    destinationLabel = bi(`飞书群「${chatLabel}」`, `Lark Group "${chatLabel}"`);
    if (lark?.botName) subDestinationLabel = bi(`机器人：${lark.botName}`, `Bot: ${lark.botName}`);
  } else if (kind === 'lark_p2p') {
    const chatLabel = lark?.chatName || sessionTitle || schedule.sessionId || '';
    destinationLabel = bi(`飞书私聊「${chatLabel}」`, `Lark DM "${chatLabel}"`);
    if (lark?.botName) subDestinationLabel = bi(`机器人：${lark.botName}`, `Bot: ${lark.botName}`);
  } else if (schedule.sessionId) {
    const label = sessionTitle || schedule.sessionId;
    destinationLabel = schedule.delivery === 'append'
      ? label
      : bi(`挂靠「${label}」`, `Under "${label}"`);
    if (sessionArchived) subDestinationLabel = bi('绑定的会话已归档', 'Target session is archived');
    else if (sessionMissing) subDestinationLabel = bi('绑定的会话已不存在', 'Target session missing');
  } else {
    destinationLabel = cwdBase
      ? bi(`独立会话 · ${cwdBase}`, `Standalone · ${cwdBase}`)
      : bi('独立会话', 'Standalone Session');
  }

  return {
    kind,
    followsMain,
    delivery: schedule.delivery,
    deliveryLabel,
    deliveryHint,
    destinationLabel,
    ...(subDestinationLabel ? { subDestinationLabel } : {}),
    ...(concreteSessionId && sessionExists ? { targetSessionId: concreteSessionId } : {}),
    sessionArchived,
    sessionMissing,
    mainUnavailable,
    ...(agentId ? { agentId } : {}),
    ...(agentName ? { agentName } : {}),
    ...(modelText ? { modelText } : {}),
    isDefaultModel,
    ...(cwd ? { cwd } : {}),
    ...(cwdBase ? { cwdBase } : {}),
    lark,
    hasTargetIssue: sessionArchived || sessionMissing || (schedule.enabled && mainUnavailable)
  };
}

export type ScheduleFilterTab = 'all' | 'active' | 'inactive' | 'attention';

export interface HydratedScheduleItem {
  schedule: Schedule;
  rule: ScheduleRuleView;
  target: ScheduleTargetView;
  lastRun: ScheduleRun | undefined;
  recentRuns: ScheduleRun[];
  needsAttention: boolean;
}

export function scheduleNeedsAttention(
  schedule: Pick<Schedule, 'enabled' | 'lastStatus' | 'lastRun'>,
  target: Pick<ScheduleTargetView, 'hasTargetIssue'>
): boolean {
  if (target.hasTargetIssue) return true;
  if (!schedule.enabled && schedule.lastStatus === 'failed') return true;
  if (schedule.enabled && (schedule.lastRun?.status === 'failed' || schedule.lastStatus === 'failed')) return true;
  return false;
}

export function matchesScheduleSearch(item: HydratedScheduleItem, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const haystacks = [
    item.schedule.name,
    item.schedule.prompt,
    item.schedule.cron ?? '',
    item.schedule.timezone,
    item.rule.primary,
    item.target.destinationLabel,
    item.target.subDestinationLabel ?? '',
    item.target.agentName ?? '',
    item.target.agentId ?? '',
    item.target.modelText ?? '',
    item.target.cwd ?? '',
    item.target.lark?.chatName ?? '',
    item.target.lark?.botName ?? ''
  ];
  return haystacks.some(value => value.toLowerCase().includes(q));
}

export function filterAndPartitionSchedules(
  items: HydratedScheduleItem[],
  filter: ScheduleFilterTab,
  query: string
): {
  activeItems: HydratedScheduleItem[];
  inactiveItems: HydratedScheduleItem[];
  counts: Record<ScheduleFilterTab, number>;
} {
  const searched = items.filter(item => matchesScheduleSearch(item, query));
  const counts: Record<ScheduleFilterTab, number> = {
    all: searched.length,
    active: searched.filter(item => item.schedule.enabled).length,
    inactive: searched.filter(item => !item.schedule.enabled).length,
    attention: searched.filter(item => item.needsAttention).length
  };
  const visible = searched.filter(item => {
    if (filter === 'active') return item.schedule.enabled;
    if (filter === 'inactive') return !item.schedule.enabled;
    if (filter === 'attention') return item.needsAttention;
    return true;
  });
  const activeItems = visible
    .filter(item => item.schedule.enabled)
    .sort((a, b) => (a.schedule.nextRunAt ?? '9').localeCompare(b.schedule.nextRunAt ?? '9') || b.schedule.createdAt.localeCompare(a.schedule.createdAt));
  const inactiveItems = visible
    .filter(item => !item.schedule.enabled)
    .sort((a, b) => {
      const aFailed = Number(a.schedule.lastStatus === 'failed');
      const bFailed = Number(b.schedule.lastStatus === 'failed');
      if (aFailed !== bFailed) return bFailed - aFailed;
      return (b.schedule.lastRunAt ?? b.schedule.updatedAt).localeCompare(a.schedule.lastRunAt ?? a.schedule.updatedAt);
    });
  return { activeItems, inactiveItems, counts };
}
