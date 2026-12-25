import { readFileSync } from 'node:fs';
import { callDaemon, requireDaemon, sourceSessionId } from '../session-cli.js';
import type { TaskCheck } from './types.js';
import { formatWaitingDurationZh } from './timing.js';
import { resolveCwdArgument } from './cwd.js';
import { resolveRemoteTaskTimeouts } from './remote-nodes.js';

export interface AssistantCliOptions { json?: boolean; from?: string }
export interface TaskListCliOptions extends AssistantCliOptions { owner?: string; all?: boolean }
export interface TaskStartCliOptions extends AssistantCliOptions {
  title?: string; notes?: string; notesFile?: string; doneWhen?: string[];
  expectMinutes?: string; profile?: string; agent?: string; cwd?: string; inheritCwd?: boolean; model?: string; reasoningEffort?: string; node?: string; plan?: boolean;
}
export interface TaskAdoptCliOptions extends AssistantCliOptions {
  title?: string; notes?: string; notesFile?: string; doneWhen?: string[];
  expectMinutes?: string; reopen?: boolean;
}
export interface TaskReopenCliOptions extends AssistantCliOptions {
  stage?: string; notes?: string; notesFile?: string;
}
export interface TaskUpdateCliOptions extends AssistantCliOptions {
  title?: string; stage?: string; clearStage?: boolean;
}
export interface TaskReviewCliOptions extends AssistantCliOptions {
  verdict?: string; check?: string[]; note?: string; supersededBy?: string; externalRef?: string;
}
export interface TaskAppendCliOptions extends AssistantCliOptions {
  text?: string; mode?: string; stage?: string;
}
export interface TaskCancelCliOptions extends AssistantCliOptions {
  reason?: string; supersededBy?: string; externalRef?: string;
}
export interface TaskAnswerCliOptions extends AssistantCliOptions {
  widget?: string;
  plugin?: string;
  answer?: string[];
  answersJson?: string;
  other?: string;
  decision?: string;
  decisionLabel?: string;
  comment?: string;
  action?: string;
  actionLabel?: string;
  note?: string;
  responder?: string;
  mode?: string;
}
export interface TaskReportCliOptions extends AssistantCliOptions {
  kind?: string; text?: string; evidence?: string;
}
export interface WatchAddCliOptions extends AssistantCliOptions {
  name?: string; command?: string; cwd?: string; every?: string; timeout?: string;
  repeat?: boolean; cooldown?: string; expires?: string;
}
export interface NotifyCliOptions extends AssistantCliOptions { ask?: boolean; urgent?: boolean }
export interface MainCliOptions extends AssistantCliOptions { agent?: string; cwd?: string; model?: string; reasoningEffort?: string; name?: string }
export interface DraftCreateCliOptions extends AssistantCliOptions {
  channel?: string; target?: string; bodyFile?: string; task?: string;
  chat?: string; replyTo?: string; inThread?: boolean; at?: string[];
}

const daemon = () => requireDaemon();
const currentSessionId = () => process.env.agentdock_session_id?.trim() || undefined;
/** 主会话命令也可以在普通终端里跑；只有 Agent 环境里才带 from。 */
const fromFields = (from?: string) => {
  const value = from ?? currentSessionId();
  return value ? { from: value } : {};
};

const print = (value: unknown, json?: boolean) => json
  ? `${JSON.stringify(value, null, 2)}\n`
  : `${formatHuman(value)}\n`;

function displayTitleOf(task: Record<string, unknown>): string {
  const stage = typeof task.stageTitle === 'string' ? task.stageTitle.trim() : '';
  return stage || String(task.title ?? '');
}

function formatSupersessionSummary(task: Record<string, unknown>): string | undefined {
  const sup = task.supersededBy && typeof task.supersededBy === 'object'
    ? task.supersededBy as Record<string, unknown>
    : undefined;
  const externalRef = typeof task.externalRef === 'string' && task.externalRef.trim() ? task.externalRef.trim() : undefined;
  if (!sup && !externalRef) return undefined;
  const parts: string[] = [];
  if (sup) {
    if (sup.kind === 'task' && typeof sup.id === 'string' && sup.id.trim()) {
      parts.push(`事项 ${sup.id.trim()}`);
    } else if (typeof sup.url === 'string' && sup.url.trim()) {
      parts.push(sup.url.trim());
    } else if (typeof sup.id === 'string' && sup.id.trim()) {
      parts.push(sup.id.trim());
    }
    if (sup.kind === 'task' && typeof sup.url === 'string' && sup.url.trim()) {
      parts.push(sup.url.trim());
    }
    if (typeof sup.note === 'string' && sup.note.trim()) {
      parts.push(`（${sup.note.trim()}）`);
    }
  }
  if (externalRef && !parts.includes(externalRef)) {
    parts.push(`外部引用：${externalRef}`);
  }
  return parts.length ? parts.join('  ') : undefined;
}

function formatHuman(value: unknown): string {
  if (!value || typeof value !== 'object') return String(value);
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.tasks)) return formatTasks(record.tasks as Array<Record<string, unknown>>);
  if (Array.isArray(record.watches)) return formatWatches(record.watches as Array<Record<string, unknown>>);
  if (Array.isArray(record.drafts)) return formatDrafts(record.drafts as Array<Record<string, unknown>>);
  if (record.released === true && record.task && typeof record.task === 'object') {
    const task = record.task as Record<string, unknown>;
    return `已解除接管：事项 ${String(task.id ?? '')}「${displayTitleOf(task)}」已解绑，会话 ${String(record.sessionId ?? task.sessionId ?? '')} 回归普通会话（历史对话完整保留）`;
  }
  if (record.accepted === true && record.instanceId && record.task && typeof record.task === 'object') {
    const task = record.task as Record<string, unknown>;
    return `🐾 已代答交互卡 ${String(record.instanceId)}（${String(record.pluginId ?? '')}）并驱动事项 ${String(task.id ?? '')}「${displayTitleOf(task)}」继续执行`;
  }
  if (record.task && typeof record.task === 'object') {
    const task = record.task as Record<string, unknown>;
    const header = record.reopened === true
      ? `🐾 已静默重开事项 ${String(task.id ?? '')}「${displayTitleOf(task)}」（未注入新消息，当前状态：${String(task.state ?? '')}）\n`
      : record.alreadyOpen === true
        ? `事项 ${String(task.id ?? '')}「${displayTitleOf(task)}」当前已处于活跃态（${String(task.state ?? '')}），无需重复重开\n`
        : record.session && typeof record.session === 'object' && task.adopted
          ? `🐾 已接管会话 ${String((record.session as Record<string, unknown>).id ?? task.sessionId ?? '')} → ${String(task.id ?? '')}「${displayTitleOf(task)}」\n`
          : '';
    const base = `${header}${formatTask(task)}`;
    const extras: string[] = [];
    if (record.pendingInteraction && typeof record.pendingInteraction === 'object') {
      const pending = record.pendingInteraction as Record<string, unknown>;
      extras.push(`待答交互卡：widgetId=${String(pending.widgetId ?? '')}（${String(pending.pluginId ?? '')}${pending.title ? ` · ${String(pending.title)}` : ''}）`);
    }
    if (Array.isArray(record.warnings) && record.warnings.length) {
      for (const warning of record.warnings as Array<Record<string, unknown>>) {
        const message = typeof warning?.message === 'string' ? warning.message.trim() : '';
        if (message) extras.push(`⚠ ${message}`);
      }
    }
    return extras.length ? `${base}\n${extras.join('\n')}` : base;
  }
  if (record.watch && typeof record.watch === 'object') return formatWatch(record.watch as Record<string, unknown>);
  if (record.draft && typeof record.draft === 'object') return formatDraft(record.draft as Record<string, unknown>);
  if (record.session && typeof record.session === 'object') return `主会话：${String((record.session as Record<string, unknown>).id ?? '')}`;
  if (record.ok === true) return 'ok';
  return JSON.stringify(value, null, 2);
}

export function formatTask(task: Record<string, unknown>): string {
  const displayTitle = displayTitleOf(task);
  const originalTitle = String(task.title ?? '');
  const hasDistinctStage = typeof task.stageTitle === 'string' && task.stageTitle.trim() !== '' && task.stageTitle.trim() !== originalTitle;
  const userStopped = task.lastStopReason === 'user_stopped'
    && Number(task.stopCount ?? 0) > Number(task.resumedStopCount ?? 0);
  const userPaused = Boolean(
    task.userPausedAt
    && (!task.userPauseMarker || task.userPauseMarker !== task.userPauseResumedMarker)
  );
  const state = task.state === 'closed' ? task.state : task.plan ? '计划待确认' : userStopped ? '用户已停止' : task.state;
  const waitingLine = typeof task.waitingForMs === 'number' && Number.isFinite(task.waitingForMs)
    ? `等待：已等待 ${formatWaitingDurationZh(task.waitingForMs)}${task.stale ? '（待复查）' : ''}`
    : '';
  const supersededLine = formatSupersessionSummary(task);
  const execution = [
    ...(task.nodeId ? [`节点：${task.nodeName ? `${task.nodeName}（${task.nodeId}）` : String(task.nodeId)}`] : []),
    ...(task.routeId ? [`路由：${task.routeId}`] : []),
    `Agent：${task.agentId ?? '开工时继承主会话'}`,
    `目录：${task.cwd ?? (task.inheritCwd ? '开工时继承主会话（--inherit-cwd）' : '开工时按默认目录策略解析')}`,
    ...(task.model ? [`模型：${task.model}`] : []),
    ...(task.reasoningEffort ? [`思考深度：${task.reasoningEffort}`] : [])
  ].join('  ');
  const doneWhenList = Array.isArray(task.doneWhen) ? (task.doneWhen as string[]) : [];
  const lines = [
    `${task.id}  ${displayTitle}`,
    hasDistinctStage ? `原标题：${originalTitle}` : '',
    `状态：${state}  返工：${task.round} 轮${task.sessionId ? `  会话：${task.sessionId}` : ''}${task.ownerSessionId ? `  调度：${task.ownerSessionId}` : ''}`,
    waitingLine,
    supersededLine ? `取代去向：${supersededLine}` : '',
    task.adopted ? `来源：小猫接管${task.adoptedAt ? `（纳编于 ${String(task.adoptedAt)}）` : ''}` : '',
    userStopped ? `停止：用户主动停止 ${task.stopCount ?? 0} 次${task.lastStoppedAt ? ` · ${task.lastStoppedAt}` : ''}（等用户明确说「继续」）` : '',
    userPaused ? `暂停：用户在侧边会话要求暂停${task.userPauseText ? `（「${String(task.userPauseText)}」）` : ''} · ${String(task.userPausedAt)}（禁止按旧指令自动续跑，等用户明确要求恢复后再继续）` : '',
    execution,
    `验收标准：${doneWhenList.length ? doneWhenList.map((item, index) => `\n  ${index + 1}. ${item}`).join('') : '（未填写）'}`,
    task.notes ? `说明：${task.notes}` : ''
  ];
  return lines.filter(Boolean).join('\n');
}

export function formatTasks(tasks: Array<Record<string, unknown>>): string {
  if (!tasks.length) return '没有事项。';
  return tasks.map(task => {
    const userStopped = task.lastStopReason === 'user_stopped'
      && Number(task.stopCount ?? 0) > Number(task.resumedStopCount ?? 0);
    const userPaused = Boolean(
      task.userPausedAt
      && (!task.userPauseMarker || task.userPauseMarker !== task.userPauseResumedMarker)
    );
    const waitingTag = typeof task.waitingForMs === 'number' && Number.isFinite(task.waitingForMs)
      ? `  [等待 ${formatWaitingDurationZh(task.waitingForMs)}${task.stale ? ' · 待复查' : ''}]`
      : '';
    const sup = task.supersededBy && typeof task.supersededBy === 'object'
      ? task.supersededBy as Record<string, unknown>
      : undefined;
    const supTarget = sup
      ? (sup.kind === 'task' ? String(sup.id ?? '') : String(sup.url ?? sup.id ?? ''))
      : (typeof task.externalRef === 'string' ? task.externalRef : '');
    const supTag = supTarget ? `  [→ ${supTarget}]` : '';
    const stateLabel = task.state === 'closed' ? task.state : task.plan ? 'plan' : userStopped ? '用户已停止' : task.state;
    const pausedTag = task.state !== 'closed' && !userStopped && userPaused ? '  [用户已暂停]' : '';
    const nodeTag = task.nodeId ? `  [节点:${String(task.nodeName || task.nodeId)}]` : '';
    return `${task.id}  [${stateLabel}]${nodeTag}${pausedTag}${task.adopted ? '  [接管]' : ''}${task.archivedAt ? '  [已归档]' : ''}${waitingTag}${supTag}  ${displayTitleOf(task)}${task.sessionId ? `  ${task.sessionId}` : ''}`;
  }).join('\n');
}

function formatWatch(watch: Record<string, unknown>): string {
  return [
    `${watch.id}  ${watch.name}  [${watch.state}]`,
    `命令：${watch.command}`,
    `间隔：${watch.intervalSeconds}s  超时：${watch.timeoutSeconds}s  模式：${watch.mode}  冷却：${watch.cooldownSeconds}s`,
    `最近：${watch.lastRunAt ?? '未运行'}  退出码：${watch.lastExitCode ?? '-'}  连续失败：${watch.failCount}`,
    watch.lastOutput ? `输出：${String(watch.lastOutput)}` : ''
  ].filter(Boolean).join('\n');
}

function formatWatches(watches: Array<Record<string, unknown>>): string {
  if (!watches.length) return '没有 watch。';
  return watches.map(watch => `${watch.id}  [${watch.state}]  ${watch.name}  every ${watch.intervalSeconds}s  ${watch.command}`).join('\n');
}

function formatDraft(draft: Record<string, unknown>): string {
  return [
    `${draft.id}  [${draft.state}]  ${draft.channel}`,
    `目标：${draft.target}`,
    `正文：${String(draft.body).slice(0, 500)}${String(draft.body).length > 500 ? '…' : ''}`
  ].join('\n');
}

function formatDrafts(drafts: Array<Record<string, unknown>>): string {
  if (!drafts.length) return '没有草稿。';
  return drafts.map(draft => `${draft.id}  [${draft.state}]  ${draft.channel}  ${draft.target}`).join('\n');
}

function readBody(options: DraftCreateCliOptions): string {
  if (options.bodyFile === '-') return readFileSync(0, 'utf8');
  if (options.bodyFile) return readFileSync(options.bodyFile, 'utf8');
  throw new Error('请用 --body-file - 从标准输入读取，或 --body-file <file>');
}

function parseCheck(value: string): TaskCheck {
  const separator = value.indexOf('=');
  if (separator < 0) throw new Error(`--check 格式应为 '<标准>=met:<证据>'，收到：${value}`);
  const criterion = value.slice(0, separator).trim();
  const rest = value.slice(separator + 1).trim();
  const colon = rest.indexOf(':');
  const status = (colon < 0 ? rest : rest.slice(0, colon)).trim();
  const evidence = colon < 0 ? undefined : rest.slice(colon + 1).trim();
  if (!criterion) throw new Error('--check 的标准不能为空');
  if (status !== 'met' && status !== 'unmet') throw new Error(`--check 状态只能是 met 或 unmet，收到：${status}`);
  return { criterion, met: status === 'met', ...(evidence ? { evidence } : {}) };
}

function readNotesOption(notes?: string, notesFile?: string): string | undefined {
  if (notesFile === '-') return readFileSync(0, 'utf8');
  if (notesFile?.trim()) return readFileSync(notesFile.trim(), 'utf8');
  return notes;
}

export async function runTaskStart(taskId: string | undefined, options: TaskStartCliOptions): Promise<string> {
  if (options.cwd && options.inheritCwd) {
    throw new Error('不能同时指定 --cwd 和 --inherit-cwd，请二选一');
  }
  const nodeId = options.node?.trim() || undefined;
  const isRemoteNode = Boolean(nodeId && nodeId !== 'local');
  // 跨节点任务的工作目录在远端机器文件系统上，不能按本机路径解析/展开 ~
  const cwd = options.cwd ? (isRemoteNode ? options.cwd.trim() : resolveCwdArgument(options.cwd)) : undefined;
  const inheritCwd = options.inheritCwd === true;
  const profileId = options.profile?.trim() || undefined;
  const timeouts = resolveRemoteTaskTimeouts();
  if (taskId) {
    // 计划卡开工时也允许显式覆盖执行配置（含 --profile / --cwd / --inherit-cwd / --node）；不传则沿用登记时的值。
    // 计划卡本身可能已绑定远端节点（即使未重复传 --node），统一给足高于 daemon 远端建联总预算的 CLI 超时。
    const result = await callDaemon(daemon(), `/api/assistant/tasks/${encodeURIComponent(taskId)}/start`, 'POST', {
      ...(profileId ? { profileId } : {}),
      ...(options.agent ? { agentId: options.agent } : {}),
      ...(cwd ? { cwd } : {}),
      ...(inheritCwd ? { inheritCwd: true } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...fromFields(options.from)
    }, { timeoutMs: timeouts.cliTaskStartTimeoutMs });
    return print(result, options.json);
  }
  const title = options.title?.trim();
  if (!title) throw new Error('--title 必填');
  const doneWhen = (options.doneWhen ?? []).map(item => item.trim()).filter(Boolean);
  if (!doneWhen.length) throw new Error('至少用 --done-when 写一条验收标准');
  const notes = readNotesOption(options.notes, options.notesFile);
  const isPlan = options.plan === true;
  const result = await callDaemon(daemon(), '/api/assistant/tasks', 'POST', {
    title, ...(notes ? { notes } : {}), doneWhen,
    ...(options.expectMinutes ? { expectMinutes: Number(options.expectMinutes) } : {}),
    ...(profileId ? { profileId } : {}),
    ...(options.agent ? { agentId: options.agent } : {}),
    ...(cwd ? { cwd } : {}),
    ...(inheritCwd ? { inheritCwd: true } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(nodeId ? { nodeId } : {}),
    plan: isPlan,
    ...fromFields(options.from)
  }, isPlan ? undefined : { timeoutMs: timeouts.cliTaskStartTimeoutMs });
  return print(result, options.json);
}

export async function runTaskAdopt(sessionId: string, options: TaskAdoptCliOptions): Promise<string> {
  const target = sessionId?.trim();
  if (!target) throw new Error('session-id 必填');
  const expectMinutes = options.expectMinutes === undefined ? undefined : Number(options.expectMinutes);
  if (expectMinutes !== undefined && (!Number.isFinite(expectMinutes) || expectMinutes <= 0)) {
    throw new Error('--expect-minutes 必须是大于 0 的数字');
  }
  const doneWhen = (options.doneWhen ?? []).map(item => item.trim()).filter(Boolean);
  const notes = readNotesOption(options.notes, options.notesFile);
  const result = await callDaemon(daemon(), '/api/assistant/tasks/adopt', 'POST', {
    sessionId: target,
    ...(options.title?.trim() ? { title: options.title.trim() } : {}),
    ...(notes?.trim() ? { notes: notes.trim() } : {}),
    ...(doneWhen.length ? { doneWhen } : {}),
    ...(expectMinutes === undefined ? {} : { expectMinutes }),
    ...(options.reopen === true ? { reopen: true } : {}),
    ...fromFields(options.from)
  });
  return print(result, options.json);
}

export async function runTaskReopen(id: string, options: TaskReopenCliOptions = {}): Promise<string> {
  const target = id?.trim();
  if (!target) throw new Error('task-id 必填');
  const notes = readNotesOption(options.notes, options.notesFile);
  const timeouts = resolveRemoteTaskTimeouts();
  const result = await callDaemon(daemon(), `/api/assistant/tasks/${encodeURIComponent(target)}/reopen`, 'POST', {
    ...(options.stage !== undefined ? { stageTitle: options.stage } : {}),
    ...(notes?.trim() ? { notes: notes.trim() } : {}),
    ...fromFields(options.from)
  }, { timeoutMs: timeouts.cliTaskControlTimeoutMs });
  return print(result, options.json);
}

export async function runTaskRelease(id: string, options: AssistantCliOptions): Promise<string> {
  const target = id?.trim();
  if (!target) throw new Error('task-id 必填');
  const result = await callDaemon(daemon(), `/api/assistant/tasks/${encodeURIComponent(target)}/release`, 'POST', {
    ...fromFields(options.from)
  });
  return print(result, options.json);
}

export async function runTaskPlan(options: TaskStartCliOptions): Promise<string> {
  return runTaskStart(undefined, { ...options, plan: true });
}

export async function runTaskList(options: TaskListCliOptions): Promise<string> {
  const owner = options.all
    ? undefined
    : (options.owner?.trim() || options.from?.trim() || currentSessionId());
  const query = owner ? `?ownerSessionId=${encodeURIComponent(owner)}` : '';
  return print(await callDaemon(daemon(), `/api/assistant/tasks${query}`, 'GET'), options.json);
}

export async function runTaskShow(id: string, options: AssistantCliOptions): Promise<string> {
  return print(await callDaemon(daemon(), `/api/assistant/tasks/${encodeURIComponent(id)}`, 'GET'), options.json);
}

export async function runTaskUpdate(id: string, options: TaskUpdateCliOptions): Promise<string> {
  const target = id?.trim();
  if (!target) throw new Error('task-id 必填');
  const stageTitle = options.clearStage ? null : options.stage;
  if (options.title === undefined && stageTitle === undefined) {
    throw new Error('请至少提供 --stage、--clear-stage 或 --title 中的一项');
  }
  const result = await callDaemon(daemon(), `/api/assistant/tasks/${encodeURIComponent(target)}`, 'PATCH', {
    ...(options.title !== undefined ? { title: options.title } : {}),
    ...(stageTitle !== undefined ? { stageTitle } : {}),
    ...fromFields(options.from)
  });
  return print(result, options.json);
}

export async function runTaskReview(id: string, options: TaskReviewCliOptions): Promise<string> {
  const verdict = options.verdict;
  if (verdict !== 'accepted' && verdict !== 'rework' && verdict !== 'needs_user' && verdict !== 'cancelled') {
    throw new Error('--verdict 必须是 accepted / rework / needs_user / cancelled');
  }
  const checks = (options.check ?? []).map(parseCheck);
  const timeouts = resolveRemoteTaskTimeouts();
  const result = await callDaemon(daemon(), `/api/assistant/tasks/${encodeURIComponent(id)}/review`, 'POST', {
    verdict, checks, ...(options.note ? { note: options.note } : {}),
    ...(options.supersededBy !== undefined ? { supersededBy: options.supersededBy } : {}),
    ...(options.externalRef !== undefined ? { externalRef: options.externalRef } : {}),
    ...fromFields(options.from)
  }, { timeoutMs: timeouts.cliTaskControlTimeoutMs });
  return print(result, options.json);
}

export async function runTaskAppend(id: string, options: TaskAppendCliOptions): Promise<string> {
  const text = options.text?.trim();
  if (!text) throw new Error('--text 必填');
  const mode = options.mode ?? 'queue';
  if (mode !== 'queue' && mode !== 'interrupt') throw new Error('--mode 必须是 queue / interrupt');
  const timeouts = resolveRemoteTaskTimeouts();
  const result = await callDaemon(daemon(), `/api/assistant/tasks/${encodeURIComponent(id)}/append`, 'POST', {
    text, mode,
    ...(options.stage !== undefined ? { stageTitle: options.stage } : {}),
    ...fromFields(options.from)
  }, { timeoutMs: timeouts.cliTaskStartTimeoutMs });
  return print(result, options.json);
}

/** 解析 `--answer` 参数：支持 `q1=opt_a,opt_b`、`q1=opt_a|补充理由` 或单题快捷值 `opt_a`。 */
export function parseQuickAnswerArg(raw: string): { questionId?: string; values?: string[]; otherText?: string } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('--answer 不能为空');
  const eq = trimmed.indexOf('=');
  const questionId = eq > 0 ? trimmed.slice(0, eq).trim() : undefined;
  const valuePart = (eq > 0 ? trimmed.slice(eq + 1) : trimmed).trim();
  if (!valuePart) throw new Error(`--answer 缺少作答内容：${raw}`);
  const pipe = valuePart.indexOf('|');
  const choicesRaw = (pipe >= 0 ? valuePart.slice(0, pipe) : valuePart).trim();
  const otherText = pipe >= 0 ? valuePart.slice(pipe + 1).trim() : undefined;
  const values = choicesRaw ? choicesRaw.split(',').map(item => item.trim()).filter(Boolean) : [];
  return {
    ...(questionId ? { questionId } : {}),
    ...(values.length ? { values } : {}),
    ...(otherText ? { otherText } : {})
  };
}

export async function runTaskAnswer(id: string, options: TaskAnswerCliOptions): Promise<string> {
  const mode = options.mode ?? 'queue';
  if (mode !== 'queue' && mode !== 'interrupt') throw new Error('--mode 必须是 queue / interrupt');
  if (options.decision && options.decision !== 'confirm' && options.decision !== 'cancel') {
    throw new Error('--decision 必须是 confirm 或 cancel');
  }
  let answers: unknown;
  if (options.answersJson?.trim()) {
    try {
      answers = JSON.parse(options.answersJson);
    } catch (error) {
      throw new Error(`--answers-json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(answers)) throw new Error('--answers-json 必须是数组');
  }
  const quickAnswers = (options.answer ?? []).map(parseQuickAnswerArg);
  const hasPayload = Boolean(
    answers
    || quickAnswers.length
    || options.other?.trim()
    || options.decision
    || options.action?.trim()
    || options.note?.trim()
  );
  if (!hasPayload) {
    throw new Error('请至少提供 --answer、--other、--answers-json、--decision 或 --action 中的一项');
  }
  const timeouts = resolveRemoteTaskTimeouts();
  const result = await callDaemon(daemon(), `/api/assistant/tasks/${encodeURIComponent(id)}/answer`, 'POST', {
    ...(options.widget?.trim() ? { widgetId: options.widget.trim() } : {}),
    ...(options.plugin?.trim() ? { pluginId: options.plugin.trim() } : {}),
    ...(answers ? { answers } : {}),
    ...(quickAnswers.length ? { quickAnswers } : {}),
    ...(options.other?.trim() ? { otherText: options.other.trim() } : {}),
    ...(options.decision ? { decision: options.decision } : {}),
    ...(options.decisionLabel?.trim() ? { decisionLabel: options.decisionLabel.trim() } : {}),
    ...(options.comment?.trim() ? { comment: options.comment.trim() } : {}),
    ...(options.action?.trim() ? { actionValue: options.action.trim() } : {}),
    ...(options.actionLabel?.trim() ? { actionLabel: options.actionLabel.trim() } : {}),
    ...(options.note?.trim() ? { note: options.note.trim() } : {}),
    ...(options.responder?.trim() ? { responderName: options.responder.trim() } : {}),
    mode,
    ...fromFields(options.from)
  }, { timeoutMs: timeouts.cliTaskStartTimeoutMs });
  return print(result, options.json);
}

export async function runTaskReport(options: TaskReportCliOptions): Promise<string> {
  const kind = options.kind;
  if (kind !== 'done' && kind !== 'question' && kind !== 'blocked') throw new Error('--kind 必须是 done / question / blocked');
  const text = options.text?.trim();
  if (!text) throw new Error('--text 必填');
  const result = await callDaemon(daemon(), '/api/assistant/report', 'POST', {
    from: options.from ?? sourceSessionId(), kind, text,
    ...(options.evidence ? { evidence: options.evidence } : {})
  });
  return print(result, options.json);
}

export async function runTaskCancel(id: string, options: TaskCancelCliOptions): Promise<string> {
  return print(await callDaemon(daemon(), `/api/assistant/tasks/${encodeURIComponent(id)}/cancel`, 'POST', {
    ...(options.reason ? { reason: options.reason } : {}),
    ...(options.supersededBy !== undefined ? { supersededBy: options.supersededBy } : {}),
    ...(options.externalRef !== undefined ? { externalRef: options.externalRef } : {}),
    ...fromFields(options.from)
  }), options.json);
}

export async function runWatchAdd(options: WatchAddCliOptions): Promise<string> {
  const name = options.name?.trim();
  const command = options.command?.trim();
  if (!name) throw new Error('--name 必填');
  if (!command) throw new Error('--command 必填');
  const result = await callDaemon(daemon(), '/api/assistant/watches', 'POST', {
    name, command,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    every: options.every ?? '60s',
    ...(options.timeout ? { timeout: options.timeout } : {}),
    mode: options.repeat ? 'repeat' : 'once',
    ...(options.cooldown ? { cooldown: options.cooldown } : {}),
    ...(options.expires ? { expires: options.expires } : {}),
    ...fromFields(options.from)
  });
  return print(result, options.json);
}

export async function runWatchList(options: AssistantCliOptions): Promise<string> {
  return print(await callDaemon(daemon(), '/api/assistant/watches', 'GET'), options.json);
}

export async function runWatchShow(id: string, options: AssistantCliOptions): Promise<string> {
  const result = await callDaemon<{ watches: Array<Record<string, unknown>> }>(daemon(), '/api/assistant/watches', 'GET');
  const watch = result.watches.find(item => item.id === id);
  if (!watch) throw new Error(`watch 不存在：${id}`);
  return print({ watch }, options.json);
}

export async function runWatchControl(id: string, action: 'pause' | 'resume' | 'run', options: AssistantCliOptions): Promise<string> {
  return print(await callDaemon(daemon(), `/api/assistant/watches/${encodeURIComponent(id)}/${action}`, 'POST', {
    ...fromFields(options.from)
  }), options.json);
}

export async function runWatchRemove(id: string, options: AssistantCliOptions): Promise<string> {
  return print(await callDaemon(daemon(), `/api/assistant/watches/${encodeURIComponent(id)}`, 'DELETE', {
    ...fromFields(options.from)
  }), options.json);
}

export async function runNotify(text: string, options: NotifyCliOptions): Promise<string> {
  const result = await callDaemon(daemon(), '/api/assistant/notify', 'POST', {
    text, ask: options.ask === true, urgent: options.urgent === true,
    ...fromFields(options.from)
  });
  return print(result, options.json);
}

export async function runMainGet(options: AssistantCliOptions): Promise<string> {
  return print(await callDaemon(daemon(), '/api/assistant/main', 'GET'), options.json);
}

export async function runMainSet(sessionId: string | undefined, options: MainCliOptions): Promise<string> {
  const name = options.name?.trim() ? { name: options.name.trim() } : {};
  const cwd = options.cwd?.trim() ? resolveCwdArgument(options.cwd) : undefined;
  const body = sessionId
    ? { sessionId, ...name, ...fromFields(options.from) }
    : { agentId: options.agent ?? 'claude', ...(cwd ? { cwd } : {}), ...(options.model ? { model: options.model } : {}), ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}), ...name, ...fromFields(options.from) };
  return print(await callDaemon(daemon(), '/api/assistant/main', 'PUT', body), options.json);
}

export async function runMainClear(options: AssistantCliOptions): Promise<string> {
  return print(await callDaemon(daemon(), '/api/assistant/main', 'DELETE', { ...fromFields(options.from) }), options.json);
}

/** 旧版本把主会话归档后的补救：解除归档并重新拉起 driver。 */
export async function runMainRestore(sessionId: string | undefined, options: AssistantCliOptions): Promise<string> {
  const body = sessionId?.trim() ? { sessionId: sessionId.trim() } : {};
  return print(await callDaemon(daemon(), '/api/assistant/main/restore', 'POST', body), options.json);
}

export async function runDraftCreate(options: DraftCreateCliOptions): Promise<string> {
  const channel = options.channel;
  if (channel !== 'github_comment' && channel !== 'lark_reply') throw new Error('--channel 必须是 github_comment 或 lark_reply');
  const chat = channel === 'lark_reply' ? (options.chat?.trim() || options.target?.trim()) : undefined;
  const target = channel === 'lark_reply' ? chat : options.target?.trim();
  if (!target) throw new Error(channel === 'lark_reply' ? '--chat 或 --target 必填' : '--target 必填');
  const body = readBody(options);
  const at = (options.at ?? []).map(item => item.trim()).filter(Boolean);
  return print(await callDaemon(daemon(), '/api/assistant/drafts', 'POST', {
    channel, target, body,
    ...(channel === 'lark_reply' ? {
      payload: {
        chat,
        ...(options.replyTo?.trim() ? { replyTo: options.replyTo.trim() } : {}),
        ...(options.inThread === true ? { inThread: true } : {}),
        ...(at.length ? { at } : {})
      }
    } : {}),
    ...(options.task ? { taskId: options.task } : {}),
    ...fromFields(options.from)
  }), options.json);
}

export async function runDraftList(options: AssistantCliOptions): Promise<string> {
  return print(await callDaemon(daemon(), '/api/assistant/drafts', 'GET'), options.json);
}

export async function runDraftSend(id: string, options: AssistantCliOptions): Promise<string> {
  return print(await callDaemon(daemon(), `/api/assistant/drafts/${encodeURIComponent(id)}/send`, 'POST', {
    ...fromFields(options.from)
  }), options.json);
}

export async function runDraftDiscard(id: string, options: AssistantCliOptions): Promise<string> {
  return print(await callDaemon(daemon(), `/api/assistant/drafts/${encodeURIComponent(id)}/discard`, 'POST', {
    ...fromFields(options.from)
  }), options.json);
}

export interface RoutingShowCliOptions extends AssistantCliOptions { refresh?: boolean }
export interface RoutingResetBreakerCliOptions extends AssistantCliOptions { agent?: string; model?: string }

function fmtResetShort(resetsAt?: number): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return '';
  const diffMin = Math.ceil((resetsAt * 1_000 - Date.now()) / 60_000);
  if (diffMin <= 0) return '即将重置';
  if (diffMin < 60) return `${diffMin}m 后重置`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return h < 24 ? `${h}h${m ? `${m}m` : ''} 后重置` : `${Math.floor(h / 24)}d${h % 24 ? `${h % 24}h` : ''} 后重置`;
}

function fmtAgeShort(ageSeconds?: number): string {
  if (ageSeconds === undefined || !Number.isFinite(ageSeconds)) return '';
  if (ageSeconds < 60) return `${Math.max(0, Math.floor(ageSeconds))}s 前`;
  const mins = Math.floor(ageSeconds / 60);
  return mins < 60 ? `${mins}m 前` : `${Math.floor(mins / 60)}h 前`;
}

function fmtCooldownShort(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '即将恢复';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  return `${Math.ceil(seconds / 60)}m`;
}

function formatFallbackEntryCli(entry: unknown): string {
  if (typeof entry === 'string') return `profile:${entry}`;
  if (entry && typeof entry === 'object') {
    const rec = entry as Record<string, unknown>;
    const parts = [String(rec.agentId ?? '')];
    if (rec.model) parts.push(String(rec.model));
    if (rec.reasoningEffort) parts.push(`reasoning=${String(rec.reasoningEffort)}`);
    return parts.filter(Boolean).join('/');
  }
  return String(entry ?? '');
}

export function formatRoutingPolicyState(state: Record<string, unknown>): string {
  const policy = (state.policy && typeof state.policy === 'object' ? state.policy : {}) as Record<string, unknown>;
  const enabled = policy.enabled === true;
  const fallbackMode = String(policy.fallbackMode ?? 'inherit_main');
  const defaultRouteId = typeof policy.defaultRouteId === 'string' ? policy.defaultRouteId : undefined;
  const routes = Array.isArray(policy.routes) ? (policy.routes as Array<Record<string, unknown>>) : [];
  const warnings = Array.isArray(state.warnings) ? (state.warnings as Array<Record<string, unknown>>) : [];
  const routeStatuses = Array.isArray(state.routeStatuses) ? (state.routeStatuses as Array<Record<string, unknown>>) : [];
  const activeBreakers = Array.isArray(state.activeBreakers) ? (state.activeBreakers as Array<Record<string, unknown>>) : [];
  const statusByRouteId = new Map<string, Record<string, unknown>>();
  for (const st of routeStatuses) {
    if (typeof st.routeId === 'string') statusByRouteId.set(st.routeId, st);
  }
  const quotaPolicy = policy.quotaPolicy && typeof policy.quotaPolicy === 'object'
    ? policy.quotaPolicy as Record<string, unknown>
    : undefined;
  const renderedPrompt = typeof state.renderedPrompt === 'string' ? state.renderedPrompt : '';

  const lines: string[] = [
    `侧边任务模型路由策略：${enabled ? '已启用' : '已停用'}`,
    `兜底行为：${fallbackMode === 'default_route' ? `默认路由（${defaultRouteId ?? '未指定'}）` : '继承主会话'}  用户显式指令优先：${policy.userOverrideFirst !== false ? '是' : '否'}`
  ];
  if (quotaPolicy) {
    const qEnabled = quotaPolicy.enabled === true;
    const strategy = quotaPolicy.strategy === 'least_remaining' ? '按剩余优先 (least_remaining)' : '阈值切热备 (threshold_backup)';
    const minRem = typeof quotaPolicy.minRemainingPercent === 'number' ? `${quotaPolicy.minRemainingPercent}%` : '20%';
    const cooldown = typeof quotaPolicy.cooldownSeconds === 'number' ? `${quotaPolicy.cooldownSeconds}s` : '300s';
    const threshold = typeof quotaPolicy.cooldownThreshold === 'number' ? `${quotaPolicy.cooldownThreshold} 次` : '2 次';
    const maxFailovers = typeof quotaPolicy.maxFailovers === 'number' ? `${quotaPolicy.maxFailovers} 次` : '1 次';
    const windows = Array.isArray(quotaPolicy.windows) && quotaPolicy.windows.length
      ? `  窗口：${(quotaPolicy.windows as string[]).join(', ')}`
      : '';
    lines.push(
      `额度感知调度：${qEnabled ? '已启用' : '已停用'}  策略：${strategy}  最低阈值：${minRem}${windows}  429 冷却：${cooldown}（连续 ${threshold} 触发，首轮最多改派 ${maxFailovers}）`
    );
  } else {
    lines.push('额度感知调度：已停用（反代无额度时仍支持热备链 + 被动 429 熔断）');
  }

  if (routes.length) {
    lines.push('规则列表：');
    for (const route of routes) {
      const id = String(route.id ?? '');
      const name = String(route.name ?? id);
      const status = route.enabled === false ? '停用' : '启用';
      const isDefault = fallbackMode === 'default_route' && defaultRouteId === id ? ' [默认]' : '';
      const target = [
        `agent=${String(route.agentId ?? '')}`,
        ...(route.model ? [`model=${String(route.model)}`] : []),
        ...(route.reasoningEffort ? [`reasoning=${String(route.reasoningEffort)}`] : [])
      ].join(', ');
      lines.push(`  - [${status}] ${id}（${name}）${isDefault} -> ${target}${route.when ? ` | ${String(route.when)}` : ''}`);

      const rt = statusByRouteId.get(id);
      if (rt) {
        const quota = (rt.quota && typeof rt.quota === 'object' ? rt.quota : {}) as Record<string, unknown>;
        const breaker = (rt.breaker && typeof rt.breaker === 'object' ? rt.breaker : {}) as Record<string, unknown>;
        const quotaPart = quota.known === true && typeof quota.remainingPercent === 'number'
          ? `剩余 ${Math.round(quota.remainingPercent)}%${quota.window ? ` (${String(quota.window)})` : ''}${typeof quota.resetsAt === 'number' ? ` · ${fmtResetShort(quota.resetsAt)}` : ''}${typeof quota.ageSeconds === 'number' ? ` · 快照 ${fmtAgeShort(quota.ageSeconds)}` : ''}`
          : `未知（中性${quota.stale === true ? ' · 快照已过期' : ''}${typeof quota.unavailableCode === 'string' ? ` · ${quota.unavailableCode}` : ''}）`;
        const breakerPart = breaker.state === 'open'
          ? `冷却中（${String(breaker.lastErrorCode ?? 'HTTP_429')}，剩余 ${fmtCooldownShort(typeof breaker.remainingCooldownSeconds === 'number' ? breaker.remainingCooldownSeconds : undefined)}）`
          : quota.rateLimitedRecently === true
            ? '正常（近期观测到上游 429）'
            : Number(breaker.consecutiveFailures ?? 0) > 0
              ? `正常（近期 429: ${String(breaker.consecutiveFailures)}/${String(breaker.cooldownThreshold ?? 2)}）`
              : '正常';
        lines.push(`      额度：${quotaPart}  |  熔断：${breakerPart}`);
      }
      if (Array.isArray(route.fallbackChain) && route.fallbackChain.length) {
        lines.push(`      热备链：${route.fallbackChain.map(formatFallbackEntryCli).join(' -> ')}`);
      }
    }
  } else {
    lines.push('规则列表：（空）');
  }

  if (activeBreakers.length) {
    lines.push('活跃 429 熔断：');
    for (const b of activeBreakers) {
      const target = b.model ? `${String(b.agentId)}/${String(b.model)}` : String(b.agentId);
      lines.push(`  * ${target}  [${String(b.lastErrorCode ?? 'HTTP_429')}]  剩余冷却 ${fmtCooldownShort(typeof b.remainingCooldownSeconds === 'number' ? b.remainingCooldownSeconds : undefined)}（连续 ${String(b.consecutiveFailures ?? 0)} 次）`);
    }
  }

  if (warnings.length) {
    lines.push('健康告警：');
    for (const warning of warnings) {
      lines.push(`  ! ${String(warning.message ?? warning.code ?? '')}`);
    }
  }
  if (renderedPrompt) {
    lines.push('', '注入预览：', renderedPrompt);
  }
  return lines.join('\n');
}

export async function runRoutingShow(options: RoutingShowCliOptions): Promise<string> {
  const qs = options.refresh ? '?refresh=1' : '';
  const result = await callDaemon(daemon(), `/api/assistant/routing-policy${qs}`, 'GET');
  return options.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatRoutingPolicyState(result)}\n`;
}

export async function runRoutingResetBreaker(options: RoutingResetBreakerCliOptions): Promise<string> {
  const result = await callDaemon<{ cleared: number; state: Record<string, unknown> }>(
    daemon(),
    '/api/assistant/routing-policy/breaker/reset',
    'POST',
    {
      ...(options.agent?.trim() ? { agentId: options.agent.trim() } : {}),
      ...(options.model?.trim() ? { model: options.model.trim() } : {})
    }
  );
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  return `已清除 ${result.cleared} 条路由 429 熔断记录。\n`;
}

export function formatCwdPolicyState(state: Record<string, unknown>): string {
  const policy = (state.policy && typeof state.policy === 'object' ? state.policy : {}) as Record<string, unknown>;
  const mode = String(policy.defaultCwdMode ?? 'inherit_main');
  const modeLabel = mode === 'custom'
    ? `自定义默认目录（${String(policy.defaultSideTaskCwd ?? '')}）`
    : mode === 'home'
      ? '中性主目录（~）'
      : '继承主会话目录（默认）';
  const effectiveDefaultCwd = typeof state.effectiveDefaultCwd === 'string' ? state.effectiveDefaultCwd : '';
  const workspaces = Array.isArray(policy.workspaces) ? (policy.workspaces as Array<Record<string, unknown>>) : [];
  const warnings = Array.isArray(state.warnings) ? (state.warnings as Array<Record<string, unknown>>) : [];
  const renderedPrompt = typeof state.renderedPrompt === 'string' ? state.renderedPrompt : '';

  const lines: string[] = [
    `侧边任务默认目录策略：${modeLabel}`,
    `当前有效默认目录：${effectiveDefaultCwd || '（未解析）'}  路径错配提醒：${policy.warnOnPathMismatch !== false ? '开启' : '关闭'}`
  ];
  if (workspaces.length) {
    lines.push('工作区目录路由表：');
    for (const ws of workspaces) {
      const id = String(ws.id ?? '');
      const name = String(ws.name ?? id);
      const status = ws.enabled === false ? '停用' : '启用';
      const path = String(ws.path ?? '');
      const aliases = Array.isArray(ws.aliases) && ws.aliases.length
        ? ` [别名: ${(ws.aliases as string[]).join(', ')}]`
        : '';
      lines.push(`  - [${status}] ${id}（${name}）-> ${path}${ws.when ? ` | ${String(ws.when)}` : ''}${aliases}`);
    }
  } else {
    lines.push('工作区目录路由表：（空）');
  }
  if (warnings.length) {
    lines.push('健康告警：');
    for (const warning of warnings) {
      lines.push(`  ! ${String(warning.message ?? warning.code ?? '')}`);
    }
  }
  if (renderedPrompt) {
    lines.push('', '注入预览：', renderedPrompt);
  }
  return lines.join('\n');
}

export async function runRoutingCwd(options: AssistantCliOptions): Promise<string> {
  const result = await callDaemon(daemon(), '/api/assistant/cwd-policy', 'GET');
  return options.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatCwdPolicyState(result)}\n`;
}
