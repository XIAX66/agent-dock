/**
 * AgentDock 可选自动更新策略与安全门禁共享契约（#130）。
 *
 * 所有默认值均严格 opt-in（默认关闭自动检查与自动安装），仅在用户显式启用后生效；
 * 时间窗、退避、dist-tag 与 registry 校验逻辑收敛在此，供 server / CLI / Web 单一真源复用。
 */

export const AUTO_UPDATE_CONFIG_KEY = 'system.autoUpdate';
export const AUTO_UPDATE_STATE_KEY = 'system.autoUpdate.state';

/** 服务进程的三种生命周期：npm daemon、Electron 桌面壳、裸前台 serve。 */
export type SelfUpdateRuntime = 'daemon' | 'desktop' | 'foreground';

export interface AutoUpdateWindow {
  /** 是否启用安装时间窗限制（默认 false；开启后仅在本地或指定时区 [start, end) 内允许自动安装）。 */
  enabled: boolean;
  /** 开始时间（24 小时制 HH:MM，例如 "03:00"）。 */
  start: string;
  /** 结束时间（24 小时制 HH:MM，例如 "06:00"；start > end 表示跨午夜窗口，如 "23:00"-"05:00"）。 */
  end: string;
  /** 可选 IANA 时区（例如 "Asia/Singapore"）；留空表示使用本机时区。 */
  timezone?: string;
}

export interface AutoUpdatePolicy {
  /** daemon 侧常驻定时检查新版本（默认 false，opt-in；开启 autoInstall 时自动联动启用）。 */
  autoCheck: boolean;
  /** 定时检查间隔（分钟），默认 30，范围 15–1440。 */
  checkIntervalMinutes: number;
  /** 发现新版本时通过现有通知中心发一次提醒（默认 true，按版本去重）。 */
  notifyOnAvailable: boolean;
  /** 发现新版本后自动安装并安全重启（默认 false，仅 daemon 形态允许）。 */
  autoInstall: boolean;
  /** 仅在空闲静默一段时间后再重启（默认 true；有活跃任务时无论此项真假均严禁重启）。 */
  onlyWhenIdle: boolean;
  /** 空闲静默阈值（分钟）：所有活跃任务结束后持续空闲至少 N 分钟才执行重启，默认 5，范围 0–120。 */
  idleMinutes: number;
  /** 最长等待/排空时间（分钟）：持续推迟超过该时长后告警提醒手动升级（仍不强杀活跃任务；0 表示不限），默认 120，范围 0–1440。 */
  maxDeferMinutes: number;
  /** 安装时间窗约束。 */
  window: AutoUpdateWindow;
  /** 可选覆盖 npm dist-tag（留空则始终跟随当前安装版本的发布通道，如 latest / beta）。 */
  distTag?: string;
  /** 可选自定义 npm/bnpm registry URL（留空则完全跟随当前环境配置，绝不硬编码源）。 */
  registry?: string;
}

export interface AutoUpdateWindowInput {
  enabled?: boolean;
  start?: string;
  end?: string;
  timezone?: string | null;
}

export interface AutoUpdatePolicyInput {
  autoCheck?: boolean;
  checkIntervalMinutes?: number;
  notifyOnAvailable?: boolean;
  autoInstall?: boolean;
  onlyWhenIdle?: boolean;
  idleMinutes?: number;
  maxDeferMinutes?: number;
  window?: AutoUpdateWindowInput;
  distTag?: string | null;
  registry?: string | null;
  /** 可选控制位：显式清除当前版本的失败退避/封禁标记（不持久化到策略本身）。 */
  resetBackoff?: boolean;
}

export interface AutoUpdateWorkloadSnapshot {
  /** 正在执行 turn 的会话数 */
  activeTurns: number;
  /** 正在执行的任务数（含 runtime 与 assistant 侧边任务） */
  activeTasks: number;
  /** 队列中等待执行的任务数 */
  queuedTasks: number;
  /** 启动中的驱动子进程、插话/归档/同步、活跃 watch/定时调度等 */
  activeProcesses: number;
  /** 等待审批的工具权限请求数 */
  pendingPermissions: number;
  /** 活跃的飞书入站轮次、派发与消息/卡片发送数 */
  activeLarkTurns: number;
  /** 最近一次活跃时间戳（ms）；从未活动时为 undefined */
  lastActivityAt?: number;
}

export type AutoUpdateSkipReason =
  | 'auto_check_disabled'
  | 'auto_install_disabled'
  | 'desktop_managed'
  | 'requires_daemon'
  | 'up_to_date'
  | 'check_failed'
  | 'update_in_progress'
  | 'busy'
  | 'idle_cooldown'
  | 'outside_window'
  | 'backoff'
  | 'version_blocked'
  | 'defer_timeout';

export type AutoUpdateLastAction =
  | 'idle'
  | 'checked_up_to_date'
  | 'update_available'
  | 'deferred'
  | 'installing'
  | 'failed';

export interface AutoUpdateRuntimeState {
  schedulerActive: boolean;
  effectiveDistTag: string;
  effectiveRegistry?: string;
  effectiveTimezone: string;
  nextCheckAt?: number;
  nextAttemptAt?: number;
  inWindow: boolean;
  nextWindowStartAt?: number;
  lastAction: AutoUpdateLastAction;
  lastEvaluatedAt?: number;
  lastSkipReason?: AutoUpdateSkipReason;
  lastSkipDetail?: string;
  pendingSince?: number;
  deferTimedOut: boolean;
  consecutiveFailures: number;
  failedVersion?: string;
  backoffUntil?: number;
  blockedVersion?: string;
  workload?: AutoUpdateWorkloadSnapshot;
}

export interface SelfUpdateStatus {
  currentVersion: string;
  distTag: string;
  latestVersion?: string;
  updateAvailable: boolean;
  /**
   * 只有 daemon 模式能在界面上升级：前台 serve 重启后没人把它拉起来。
   * 桌面版由 Electron 的自动更新负责，这里恒为 false。
   */
  canUpdate: boolean;
  updating: boolean;
  /** 运行形态。桌面版不能走 npm 升级，前端据此切换成桌面更新入口。 */
  runtime: SelfUpdateRuntime;
  /** 上一次升级失败原因（安装失败时旧服务还活着，能报回来）。 */
  lastError?: string;
  checkedAt?: number;
  checkError?: string;
  /** 自动更新持久化策略（默认关闭）。 */
  policy: AutoUpdatePolicy;
  /** 自动更新调度器与安全门禁状态。 */
  autoUpdate: AutoUpdateRuntimeState;
}

export const AUTO_UPDATE_MIN_CHECK_INTERVAL_MINUTES = 15;
export const AUTO_UPDATE_MAX_CHECK_INTERVAL_MINUTES = 1440;
export const AUTO_UPDATE_MIN_IDLE_MINUTES = 0;
export const AUTO_UPDATE_MAX_IDLE_MINUTES = 120;
export const AUTO_UPDATE_MIN_MAX_DEFER_MINUTES = 0;
export const AUTO_UPDATE_MAX_MAX_DEFER_MINUTES = 1440;

/** 同一坏版本连续自动安装失败的退避阶梯（第 1 次 30m，第 2 次 120m，第 3 次直接暂停该版本自动重试）。 */
export const AUTO_UPDATE_BACKOFF_SCHEDULE_MS = [30 * 60_000, 120 * 60_000] as const;
export const AUTO_UPDATE_MAX_FAILURES_PER_VERSION = 3;

export const DEFAULT_AUTO_UPDATE_POLICY: AutoUpdatePolicy = {
  autoCheck: false,
  checkIntervalMinutes: 30,
  notifyOnAvailable: true,
  autoInstall: false,
  onlyWhenIdle: true,
  idleMinutes: 5,
  maxDeferMinutes: 120,
  window: {
    enabled: false,
    start: '03:00',
    end: '06:00'
  }
};

const CLOCK_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DIST_TAG_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/;

export function parseClockTimeMinutes(value: string): number | undefined {
  const match = CLOCK_TIME_RE.exec(value.trim());
  if (!match) return undefined;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function isValidAutoUpdateTimezone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function resolveEffectiveAutoUpdateTimezone(tz?: string): string {
  const trimmed = tz?.trim();
  if (trimmed && isValidAutoUpdateTimezone(trimmed)) return trimmed;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function normalizeAutoUpdateDistTag(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new Error('distTag must be a string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return undefined;
  if (!DIST_TAG_RE.test(trimmed)) {
    throw new Error(`Invalid npm dist-tag: ${JSON.stringify(trimmed)}`);
  }
  return trimmed;
}

export function normalizeAutoUpdateRegistry(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new Error('registry must be a string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return undefined;
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new Error('registry URL must not contain whitespace or control characters');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid registry URL: ${JSON.stringify(trimmed)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('registry URL must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('registry URL must not contain embedded credentials');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function safeClockTime(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return parseClockTimeMinutes(trimmed) !== undefined ? trimmed : fallback;
}

function safeDistTag(value: unknown, fallback?: string): string | undefined {
  try { return normalizeAutoUpdateDistTag(value); }
  catch { return fallback; }
}

function safeRegistry(value: unknown, fallback?: string): string | undefined {
  try { return normalizeAutoUpdateRegistry(value); }
  catch { return fallback; }
}

/** 宽容归一化（用于读取持久化存储，避免坏数据阻断 daemon 启动）。 */
export function normalizeAutoUpdatePolicy(
  input?: AutoUpdatePolicyInput | null,
  fallback: AutoUpdatePolicy = DEFAULT_AUTO_UPDATE_POLICY
): AutoUpdatePolicy {
  const baseWindow: AutoUpdateWindow = {
    enabled: fallback.window?.enabled === true,
    start: safeClockTime(fallback.window?.start, DEFAULT_AUTO_UPDATE_POLICY.window.start),
    end: safeClockTime(fallback.window?.end, DEFAULT_AUTO_UPDATE_POLICY.window.end),
    ...(fallback.window?.timezone && isValidAutoUpdateTimezone(fallback.window.timezone)
      ? { timezone: fallback.window.timezone.trim() }
      : {})
  };
  const base: AutoUpdatePolicy = {
    autoCheck: fallback.autoCheck === true,
    checkIntervalMinutes: clampInt(fallback.checkIntervalMinutes, DEFAULT_AUTO_UPDATE_POLICY.checkIntervalMinutes, AUTO_UPDATE_MIN_CHECK_INTERVAL_MINUTES, AUTO_UPDATE_MAX_CHECK_INTERVAL_MINUTES),
    notifyOnAvailable: fallback.notifyOnAvailable !== false,
    autoInstall: fallback.autoInstall === true,
    onlyWhenIdle: fallback.onlyWhenIdle !== false,
    idleMinutes: clampInt(fallback.idleMinutes, DEFAULT_AUTO_UPDATE_POLICY.idleMinutes, AUTO_UPDATE_MIN_IDLE_MINUTES, AUTO_UPDATE_MAX_IDLE_MINUTES),
    maxDeferMinutes: clampInt(fallback.maxDeferMinutes, DEFAULT_AUTO_UPDATE_POLICY.maxDeferMinutes, AUTO_UPDATE_MIN_MAX_DEFER_MINUTES, AUTO_UPDATE_MAX_MAX_DEFER_MINUTES),
    window: baseWindow,
    ...(fallback.distTag ? { distTag: safeDistTag(fallback.distTag) } : {}),
    ...(fallback.registry ? { registry: safeRegistry(fallback.registry) } : {})
  };

  if (!input || typeof input !== 'object') {
    if (base.autoInstall && !base.autoCheck) base.autoCheck = true;
    return base;
  }

  let autoCheck = typeof input.autoCheck === 'boolean' ? input.autoCheck : base.autoCheck;
  let autoInstall = typeof input.autoInstall === 'boolean' ? input.autoInstall : base.autoInstall;
  if (input.autoCheck === false && input.autoInstall === undefined) {
    autoInstall = false;
  } else if (autoInstall && !autoCheck) {
    autoCheck = true;
  }

  const rawWin = input.window && typeof input.window === 'object' ? input.window : undefined;
  let timezone = base.window.timezone;
  if (rawWin && 'timezone' in rawWin) {
    const rawTz = rawWin.timezone;
    if (rawTz === null || rawTz === undefined || (typeof rawTz === 'string' && !rawTz.trim())) {
      timezone = undefined;
    } else if (typeof rawTz === 'string' && isValidAutoUpdateTimezone(rawTz)) {
      timezone = rawTz.trim();
    }
  }

  const distTag = 'distTag' in input
    ? safeDistTag(input.distTag, undefined)
    : base.distTag;
  const registry = 'registry' in input
    ? safeRegistry(input.registry, undefined)
    : base.registry;

  return {
    autoCheck,
    checkIntervalMinutes: input.checkIntervalMinutes !== undefined
      ? clampInt(input.checkIntervalMinutes, base.checkIntervalMinutes, AUTO_UPDATE_MIN_CHECK_INTERVAL_MINUTES, AUTO_UPDATE_MAX_CHECK_INTERVAL_MINUTES)
      : base.checkIntervalMinutes,
    notifyOnAvailable: typeof input.notifyOnAvailable === 'boolean' ? input.notifyOnAvailable : base.notifyOnAvailable,
    autoInstall,
    onlyWhenIdle: typeof input.onlyWhenIdle === 'boolean' ? input.onlyWhenIdle : base.onlyWhenIdle,
    idleMinutes: input.idleMinutes !== undefined
      ? clampInt(input.idleMinutes, base.idleMinutes, AUTO_UPDATE_MIN_IDLE_MINUTES, AUTO_UPDATE_MAX_IDLE_MINUTES)
      : base.idleMinutes,
    maxDeferMinutes: input.maxDeferMinutes !== undefined
      ? clampInt(input.maxDeferMinutes, base.maxDeferMinutes, AUTO_UPDATE_MIN_MAX_DEFER_MINUTES, AUTO_UPDATE_MAX_MAX_DEFER_MINUTES)
      : base.maxDeferMinutes,
    window: {
      enabled: typeof rawWin?.enabled === 'boolean' ? rawWin.enabled : base.window.enabled,
      start: rawWin?.start !== undefined ? safeClockTime(rawWin.start, base.window.start) : base.window.start,
      end: rawWin?.end !== undefined ? safeClockTime(rawWin.end, base.window.end) : base.window.end,
      ...(timezone ? { timezone } : {})
    },
    ...(distTag ? { distTag } : {}),
    ...(registry ? { registry } : {})
  };
}

/** 严格校验用户输入补丁（供 API PUT/PATCH 与 CLI 使用，非法参数直接抛错返回 400）。 */
export function parseAutoUpdatePolicyPatch(
  raw: unknown,
  current: AutoUpdatePolicy = DEFAULT_AUTO_UPDATE_POLICY
): { policy: AutoUpdatePolicy; resetBackoff: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Request body must be a JSON object');
  }
  const input = raw as Record<string, unknown>;
  const assertBool = (key: string) => {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') {
      throw new Error(`${key} must be a boolean`);
    }
  };
  const assertIntRange = (key: string, min: number, max: number) => {
    const val = input[key];
    if (val === undefined) return;
    if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
      throw new Error(`${key} must be an integer between ${min} and ${max}`);
    }
  };

  assertBool('autoCheck');
  assertBool('notifyOnAvailable');
  assertBool('autoInstall');
  assertBool('onlyWhenIdle');
  assertBool('resetBackoff');
  assertIntRange('checkIntervalMinutes', AUTO_UPDATE_MIN_CHECK_INTERVAL_MINUTES, AUTO_UPDATE_MAX_CHECK_INTERVAL_MINUTES);
  assertIntRange('idleMinutes', AUTO_UPDATE_MIN_IDLE_MINUTES, AUTO_UPDATE_MAX_IDLE_MINUTES);
  assertIntRange('maxDeferMinutes', AUTO_UPDATE_MIN_MAX_DEFER_MINUTES, AUTO_UPDATE_MAX_MAX_DEFER_MINUTES);

  if (input.autoCheck === false && input.autoInstall === true) {
    throw new Error('autoInstall requires autoCheck to be enabled');
  }

  let validatedWindow: AutoUpdateWindowInput | undefined;
  if (input.window !== undefined) {
    if (!input.window || typeof input.window !== 'object' || Array.isArray(input.window)) {
      throw new Error('window must be an object');
    }
    const w = input.window as Record<string, unknown>;
    if (w.enabled !== undefined && typeof w.enabled !== 'boolean') {
      throw new Error('window.enabled must be a boolean');
    }
    if (w.start !== undefined) {
      if (typeof w.start !== 'string' || parseClockTimeMinutes(w.start) === undefined) {
        throw new Error('window.start must be in HH:MM 24-hour format');
      }
    }
    if (w.end !== undefined) {
      if (typeof w.end !== 'string' || parseClockTimeMinutes(w.end) === undefined) {
        throw new Error('window.end must be in HH:MM 24-hour format');
      }
    }
    if (w.timezone !== undefined && w.timezone !== null) {
      if (typeof w.timezone !== 'string') throw new Error('window.timezone must be a string');
      const trimmedTz = w.timezone.trim();
      if (trimmedTz && !isValidAutoUpdateTimezone(trimmedTz)) {
        throw new Error(`Invalid IANA timezone: ${JSON.stringify(trimmedTz)}`);
      }
    }
    validatedWindow = {
      ...(typeof w.enabled === 'boolean' ? { enabled: w.enabled } : {}),
      ...(typeof w.start === 'string' ? { start: w.start.trim() } : {}),
      ...(typeof w.end === 'string' ? { end: w.end.trim() } : {}),
      ...('timezone' in w ? { timezone: typeof w.timezone === 'string' ? (w.timezone.trim() || null) : null } : {})
    };
  }

  const normalizedDistTag = 'distTag' in input ? normalizeAutoUpdateDistTag(input.distTag) : undefined;
  const normalizedRegistry = 'registry' in input ? normalizeAutoUpdateRegistry(input.registry) : undefined;

  const patch: AutoUpdatePolicyInput = {
    ...(typeof input.autoCheck === 'boolean' ? { autoCheck: input.autoCheck } : {}),
    ...(typeof input.checkIntervalMinutes === 'number' ? { checkIntervalMinutes: input.checkIntervalMinutes } : {}),
    ...(typeof input.notifyOnAvailable === 'boolean' ? { notifyOnAvailable: input.notifyOnAvailable } : {}),
    ...(typeof input.autoInstall === 'boolean' ? { autoInstall: input.autoInstall } : {}),
    ...(typeof input.onlyWhenIdle === 'boolean' ? { onlyWhenIdle: input.onlyWhenIdle } : {}),
    ...(typeof input.idleMinutes === 'number' ? { idleMinutes: input.idleMinutes } : {}),
    ...(typeof input.maxDeferMinutes === 'number' ? { maxDeferMinutes: input.maxDeferMinutes } : {}),
    ...(validatedWindow ? { window: validatedWindow } : {}),
    ...('distTag' in input ? { distTag: normalizedDistTag ?? null } : {}),
    ...('registry' in input ? { registry: normalizedRegistry ?? null } : {})
  };

  return {
    policy: normalizeAutoUpdatePolicy(patch, current),
    resetBackoff: input.resetBackoff === true
  };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function extractZonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = getZonedFormatter(timeZone).formatToParts(new Date(ms));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return {
    year: map.year ?? 1970,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: (map.hour ?? 0) % 24,
    minute: map.minute ?? 0,
    second: map.second ?? 0
  };
}

function zonedWallTimeToEpochMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): number {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = targetUtc;
  for (let i = 0; i < 4; i++) {
    const p = extractZonedParts(guess, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = targetUtc - asUtc;
    if (diff === 0) return guess;
    guess += diff;
  }
  return guess;
}

export interface AutoUpdateWindowEvaluation {
  inWindow: boolean;
  timezone: string;
  localMinutes: number;
  nextWindowStartAt?: number;
}

/**
 * 判定给定时间戳是否处于允许自动安装的时间窗 [start, end) 内：
 * - 支持任意 IANA 时区或本机时区；
 * - 完整支持跨午夜窗口（如 23:00–05:00：curMin >= 23:00 或 curMin < 05:00）；
 * - start === end 视为全天允许（避免配置自锁）；
 * - 窗口外时同时计算精确的下次窗口开启时间戳（兼容夏令时）。
 */
export function evaluateAutoUpdateWindow(nowMs: number, window: AutoUpdateWindow): AutoUpdateWindowEvaluation {
  const timezone = resolveEffectiveAutoUpdateTimezone(window.timezone);
  const parts = extractZonedParts(nowMs, timezone);
  const localMinutes = parts.hour * 60 + parts.minute;
  if (!window.enabled) {
    return { inWindow: true, timezone, localMinutes };
  }
  const startMin = parseClockTimeMinutes(window.start) ?? 180;
  const endMin = parseClockTimeMinutes(window.end) ?? 360;
  if (startMin === endMin) {
    return { inWindow: true, timezone, localMinutes };
  }
  const inWindow = startMin < endMin
    ? (localMinutes >= startMin && localMinutes < endMin)
    : (localMinutes >= startMin || localMinutes < endMin);
  if (inWindow) {
    return { inWindow: true, timezone, localMinutes };
  }
  const dayOffset = startMin > localMinutes ? 0 : 1;
  const targetCalendar = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + dayOffset));
  const startHour = Math.floor(startMin / 60);
  const startMinute = startMin % 60;
  let nextStart = zonedWallTimeToEpochMs(
    targetCalendar.getUTCFullYear(),
    targetCalendar.getUTCMonth() + 1,
    targetCalendar.getUTCDate(),
    startHour,
    startMinute,
    timezone
  );
  // 极端 DST 跳变兜底：确保返回严格大于 nowMs 的开启时刻。
  if (nextStart <= nowMs) {
    const fallbackCalendar = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + dayOffset + 1));
    nextStart = zonedWallTimeToEpochMs(
      fallbackCalendar.getUTCFullYear(),
      fallbackCalendar.getUTCMonth() + 1,
      fallbackCalendar.getUTCDate(),
      startHour,
      startMinute,
      timezone
    );
  }
  return { inWindow: false, timezone, localMinutes, nextWindowStartAt: nextStart };
}

export function totalBusyWorkloadCount(workload?: AutoUpdateWorkloadSnapshot): number {
  if (!workload) return 0;
  return Math.max(0, workload.activeTurns)
    + Math.max(0, workload.activeTasks)
    + Math.max(0, workload.queuedTasks)
    + Math.max(0, workload.activeProcesses)
    + Math.max(0, workload.pendingPermissions)
    + Math.max(0, workload.activeLarkTurns);
}

export function isOvernightAutoUpdateWindow(window: Pick<AutoUpdateWindow, 'start' | 'end'>): boolean {
  const startMin = parseClockTimeMinutes(window.start);
  const endMin = parseClockTimeMinutes(window.end);
  return startMin !== undefined && endMin !== undefined && startMin > endMin;
}
