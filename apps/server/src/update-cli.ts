import type { AutoUpdatePolicyInput, SelfUpdateStatus } from '@agent-dock/agent-dock-shared';
import { callDaemon, requireDaemon } from './session-cli.js';

export interface UpdateStatusCliOptions {
  refresh?: boolean;
  json?: boolean;
}

export interface UpdatePolicyShowCliOptions {
  json?: boolean;
}

export interface UpdatePolicySetCliOptions {
  autoCheck?: boolean;
  autoInstall?: boolean;
  notify?: boolean;
  checkInterval?: string;
  onlyWhenIdle?: boolean;
  idleMinutes?: string;
  maxDeferMinutes?: string;
  window?: boolean;
  windowStart?: string;
  windowEnd?: string;
  timezone?: string;
  distTag?: string;
  registry?: string;
  resetBackoff?: boolean;
  json?: boolean;
}

export interface UpdateCliDeps {
  call?: <T>(path: string, method: 'GET' | 'PUT', body?: unknown) => Promise<T>;
}

function parseIntOption(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`--${name} 必须是整数，收到：${raw}`);
  }
  return Number(trimmed);
}

export function buildUpdatePolicyPatchFromCli(options: UpdatePolicySetCliOptions): AutoUpdatePolicyInput {
  const patch: AutoUpdatePolicyInput = {};
  if (typeof options.autoCheck === 'boolean') patch.autoCheck = options.autoCheck;
  if (typeof options.autoInstall === 'boolean') patch.autoInstall = options.autoInstall;
  if (typeof options.notify === 'boolean') patch.notifyOnAvailable = options.notify;
  const checkInterval = parseIntOption('check-interval', options.checkInterval);
  if (checkInterval !== undefined) patch.checkIntervalMinutes = checkInterval;
  if (typeof options.onlyWhenIdle === 'boolean') patch.onlyWhenIdle = options.onlyWhenIdle;
  const idleMinutes = parseIntOption('idle-minutes', options.idleMinutes);
  if (idleMinutes !== undefined) patch.idleMinutes = idleMinutes;
  const maxDeferMinutes = parseIntOption('max-defer-minutes', options.maxDeferMinutes);
  if (maxDeferMinutes !== undefined) patch.maxDeferMinutes = maxDeferMinutes;

  const hasWindowPatch = typeof options.window === 'boolean'
    || options.windowStart !== undefined
    || options.windowEnd !== undefined
    || options.timezone !== undefined;
  if (hasWindowPatch) {
    patch.window = {
      ...(typeof options.window === 'boolean' ? { enabled: options.window } : {}),
      ...(options.windowStart !== undefined ? { start: options.windowStart.trim() } : {}),
      ...(options.windowEnd !== undefined ? { end: options.windowEnd.trim() } : {}),
      ...(options.timezone !== undefined ? { timezone: options.timezone.trim() || null } : {})
    };
  }
  if (options.distTag !== undefined) {
    const tag = options.distTag.trim();
    patch.distTag = !tag || tag.toLowerCase() === 'auto' ? null : tag;
  }
  if (options.registry !== undefined) {
    const reg = options.registry.trim();
    patch.registry = !reg || reg.toLowerCase() === 'auto' ? null : reg;
  }
  if (options.resetBackoff) patch.resetBackoff = true;
  if (Object.keys(patch).length === 0) {
    throw new Error('请至少提供一个要修改的策略参数（例如 --auto-check / --auto-install / --window）。');
  }
  return patch;
}

function formatTs(ts: number | undefined): string {
  if (!ts) return '-';
  return new Date(ts).toISOString();
}

export function formatSelfUpdateStatusText(status: SelfUpdateStatus): string {
  const { policy, autoUpdate } = status;
  const lines = [
    `AgentDock 更新状态`,
    `  当前版本      ${status.currentVersion}（通道 ${autoUpdate.effectiveDistTag}，运行形态 ${status.runtime}）`,
    `  最新版本      ${status.latestVersion ?? (status.checkError ? `检查失败：${status.checkError}` : '尚未检查')}${status.updateAvailable ? '（可升级）' : ''}`,
    `  支持自动重启  ${status.canUpdate ? '是（daemon）' : `否（${status.runtime}）`}`,
    `  后台定时检查  ${policy.autoCheck ? `开启（每 ${policy.checkIntervalMinutes} 分钟）` : '关闭'}`,
    `  自动安装重启  ${policy.autoInstall ? '开启' : '关闭（仅提醒）'}`,
    `  空闲门禁      ${policy.onlyWhenIdle ? `静默满 ${policy.idleMinutes} 分钟且无活跃任务` : '仅等待活跃任务结束（不额外静默）'}`,
    `  安装时间窗    ${policy.window.enabled ? `${policy.window.start}–${policy.window.end}（${autoUpdate.effectiveTimezone}，当前${autoUpdate.inWindow ? '窗口内' : '窗口外'}）` : '不限'}`,
    `  最长排空等待  ${policy.maxDeferMinutes > 0 ? `${policy.maxDeferMinutes} 分钟` : '不限'}`,
    ...(autoUpdate.effectiveRegistry ? [`  自定义源      ${autoUpdate.effectiveRegistry}`] : []),
    `  上次检查      ${formatTs(status.checkedAt)}`,
    `  下次计划      ${formatTs(autoUpdate.nextAttemptAt ?? autoUpdate.nextCheckAt)}`,
    `  最近动作      ${autoUpdate.lastAction}${autoUpdate.lastSkipReason ? `（${autoUpdate.lastSkipReason}${autoUpdate.lastSkipDetail ? `: ${autoUpdate.lastSkipDetail}` : ''}）` : ''}`,
    ...(autoUpdate.blockedVersion ? [`  已暂停坏版本  ${autoUpdate.blockedVersion}（连续失败 ${autoUpdate.consecutiveFailures} 次）`] : []),
    ...(status.lastError ? [`  上次失败      ${status.lastError}`] : [])
  ];
  return `${lines.join('\n')}\n`;
}

async function defaultCall<T>(path: string, method: 'GET' | 'PUT', body?: unknown): Promise<T> {
  const state = requireDaemon();
  return callDaemon<T>(state, path, method, body);
}

export async function runUpdateStatus(options: UpdateStatusCliOptions = {}, deps: UpdateCliDeps = {}): Promise<string> {
  const call = deps.call ?? defaultCall;
  const path = `/api/system/update${options.refresh ? '?refresh=1' : ''}`;
  const status = await call<SelfUpdateStatus>(path, 'GET');
  if (options.json) return `${JSON.stringify({ ok: true, ...status })}\n`;
  return formatSelfUpdateStatusText(status);
}

export async function runUpdatePolicyShow(options: UpdatePolicyShowCliOptions = {}, deps: UpdateCliDeps = {}): Promise<string> {
  const call = deps.call ?? defaultCall;
  const status = await call<SelfUpdateStatus>('/api/system/update', 'GET');
  if (options.json) {
    return `${JSON.stringify({ ok: true, policy: status.policy, runtime: status.runtime, canUpdate: status.canUpdate, autoUpdate: status.autoUpdate })}\n`;
  }
  return formatSelfUpdateStatusText(status);
}

export async function runUpdatePolicySet(options: UpdatePolicySetCliOptions, deps: UpdateCliDeps = {}): Promise<string> {
  const call = deps.call ?? defaultCall;
  const patch = buildUpdatePolicyPatchFromCli(options);
  const status = await call<SelfUpdateStatus>('/api/system/update/policy', 'PUT', patch);
  if (options.json) return `${JSON.stringify({ ok: true, ...status })}\n`;
  return formatSelfUpdateStatusText(status);
}
