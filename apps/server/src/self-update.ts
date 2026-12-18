import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  AUTO_UPDATE_BACKOFF_SCHEDULE_MS,
  AUTO_UPDATE_CONFIG_KEY,
  AUTO_UPDATE_MAX_FAILURES_PER_VERSION,
  AUTO_UPDATE_STATE_KEY,
  DEFAULT_AUTO_UPDATE_POLICY,
  evaluateAutoUpdateWindow,
  normalizeAutoUpdatePolicy,
  normalizeAutoUpdateRegistry,
  parseAutoUpdatePolicyPatch,
  RuntimeError,
  totalBusyWorkloadCount,
  type AutoUpdateLastAction,
  type AutoUpdatePolicy,
  type AutoUpdateRuntimeState,
  type AutoUpdateSkipReason,
  type AutoUpdateWindowEvaluation,
  type AutoUpdateWorkloadSnapshot,
  type ConfigRepository,
  type SelfUpdateRuntime,
  type SelfUpdateStatus
} from '@agent-dock/agent-dock-shared';
import { DAEMON_CWD_ENV, DAEMON_ENV_FLAG, DAEMON_STARTED_AT_ENV, isDaemonChild, pidAlive } from './daemon/daemon.js';
import { compareVersions, createRunNpmForAgentDockUpdate, distTagForVersion, runNpmForAgentDockUpdate } from './update.js';

export type { SelfUpdateRuntime, SelfUpdateStatus };

export interface AutoUpdateNotificationEvent {
  kind: 'update_available' | 'defer_timeout' | 'install_failed';
  currentVersion: string;
  targetVersion?: string;
  distTag: string;
  detail?: string;
  waitedMinutes?: number;
}

export interface SelfUpdateLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface SelfUpdateOptions {
  currentVersion: string;
  packageName: string;
  /** 当前安装的 CLI 入口（dist/cli.js），升级子进程用它跑 `agent-dock update`。 */
  cliEntrypoint: string;
  env?: NodeJS.ProcessEnv;
  /** 可选配置仓库：持久化自动更新策略与失败退避状态。 */
  config?: ConfigRepository;
  /** 读取实时活跃会话/任务/飞书轮次/子进程负载（由 service.ts 注入现有注册表）。 */
  getWorkload?: () => AutoUpdateWorkloadSnapshot | Promise<AutoUpdateWorkloadSnapshot>;
  /** 可选通知回调：发现新版本 / 排空超时 / 自动安装失败时投递到现有通知通道。 */
  onNotify?: (event: AutoUpdateNotificationEvent) => Promise<void> | void;
  log?: SelfUpdateLog;
  runNpm?: (args: string[]) => Promise<string>;
  spawnUpdate?: (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; logFile: string }) => { pid?: number; onExit(listener: (code: number | null) => void): void };
  lockFile?: string;
  now?: () => number;
  /** 忙/推迟状态下的下次再评估间隔（毫秒），默认 60 秒；单测可覆写。 */
  deferRetryIntervalMs?: number;
  /** 后台调度启动后的首次检查延迟（毫秒），默认 15 秒；单测可覆写。 */
  initialCheckDelayMs?: number;
}

export interface AutoUpdateFailureState {
  failedVersion?: string;
  consecutiveFailures: number;
  backoffUntil?: number;
  blockedVersion?: string;
  lastError?: string;
}

export type AutoInstallGateDecision =
  | { action: 'install'; targetVersion: string; window: AutoUpdateWindowEvaluation }
  | {
      action: 'skip';
      reason: AutoUpdateSkipReason;
      detail: string;
      window: AutoUpdateWindowEvaluation;
      nextAttemptAt?: number;
      deferTimedOut?: boolean;
    };

export interface EvaluateAutoInstallGateInput {
  runtime: SelfUpdateRuntime;
  policy: AutoUpdatePolicy;
  nowMs: number;
  currentVersion: string;
  latestVersion?: string;
  checkError?: string;
  updating: boolean;
  workload: AutoUpdateWorkloadSnapshot;
  failureState: AutoUpdateFailureState;
  pendingSince?: number;
}

const DEFAULT_CHECK_TTL_MS = 30 * 60_000;
const CHECK_ERROR_TTL_MS = 2 * 60_000;
const DEFAULT_DEFER_RETRY_MS = 60_000;
const DEFAULT_INITIAL_CHECK_DELAY_MS = 15_000;
/** 防止 setTimeout 超过 32 位有符号整数上限导致 Node 立即触发。 */
const MAX_TIMER_DELAY_MS = 24 * 60 * 60_000;

const EMPTY_WORKLOAD: AutoUpdateWorkloadSnapshot = {
  activeTurns: 0,
  activeTasks: 0,
  queuedTasks: 0,
  activeProcesses: 0,
  pendingPermissions: 0,
  activeLarkTurns: 0
};

const defaultSpawnUpdate: NonNullable<SelfUpdateOptions['spawnUpdate']> = (args, options) => {
  mkdirSync(dirname(options.logFile), { recursive: true });
  const fd = openSync(options.logFile, 'w', 0o600);
  // detached：重启会杀掉当前服务进程，升级进程必须活过它才能把新版本拉起来。
  const child = spawn(process.execPath, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', fd, fd], detached: true });
  closeSync(fd);
  child.unref();
  return { ...(child.pid ? { pid: child.pid } : {}), onExit: listener => { child.once('exit', listener); child.once('error', () => listener(1)); } };
};

const tail = (file: string, lines = 6) => {
  try { return readFileSync(file, 'utf8').trim().split('\n').slice(-lines).join('\n'); } catch { return ''; }
};

function safeEnvRegistry(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  try { return normalizeAutoUpdateRegistry(raw); }
  catch { return undefined; }
}

function summarizeBusyDetail(workload: AutoUpdateWorkloadSnapshot): string {
  const parts: string[] = [];
  if (workload.activeTurns > 0) parts.push(`activeTurns=${workload.activeTurns}`);
  if (workload.activeTasks > 0) parts.push(`activeTasks=${workload.activeTasks}`);
  if (workload.queuedTasks > 0) parts.push(`queuedTasks=${workload.queuedTasks}`);
  if (workload.activeProcesses > 0) parts.push(`activeProcesses=${workload.activeProcesses}`);
  if (workload.pendingPermissions > 0) parts.push(`pendingPermissions=${workload.pendingPermissions}`);
  if (workload.activeLarkTurns > 0) parts.push(`activeLarkTurns=${workload.activeLarkTurns}`);
  return parts.join(', ') || 'busy';
}

/**
 * 纯函数自动安装安全门禁判定器（按严格优先级逐层校验）：
 * 1. 运行形态必须为 daemon（desktop / foreground 恒拒绝自动安装）；
 * 2. 策略必须显式开启 autoCheck 与 autoInstall；
 * 3. 无进行中升级、版本检查有效且存在更新版本；
 * 4. 未命中坏版本封禁或失败退避期；
 * 5. 若启用安装时间窗，当前本地/配置时区时间必须在 [start, end) 内；
 * 6. 硬安全门禁：任何活跃 turn / 任务 / 排队 / 子进程 / 待审批权限 / 飞书轮次均绝对禁止重启；
 * 7. 若开启 onlyWhenIdle 且配置 idleMinutes > 0，距上次活动须已静默满阈值。
 */
export function evaluateAutoInstallGate(input: EvaluateAutoInstallGateInput): AutoInstallGateDecision {
  const windowEval = evaluateAutoUpdateWindow(input.nowMs, input.policy.window);

  if (input.runtime === 'desktop') {
    return { action: 'skip', reason: 'desktop_managed', detail: 'desktop runtime uses Electron auto-updater', window: windowEval };
  }
  if (input.runtime !== 'daemon') {
    return { action: 'skip', reason: 'requires_daemon', detail: 'foreground serve cannot self-restart; use agent-dock start', window: windowEval };
  }
  if (!input.policy.autoCheck) {
    return { action: 'skip', reason: 'auto_check_disabled', detail: 'background check disabled', window: windowEval };
  }
  if (!input.policy.autoInstall) {
    return { action: 'skip', reason: 'auto_install_disabled', detail: 'notify-only mode (autoInstall=false)', window: windowEval };
  }
  if (input.updating) {
    return { action: 'skip', reason: 'update_in_progress', detail: 'an update process is already running', window: windowEval };
  }
  if (input.checkError && !input.latestVersion) {
    return { action: 'skip', reason: 'check_failed', detail: input.checkError, window: windowEval };
  }
  if (!input.latestVersion || compareVersions(input.latestVersion, input.currentVersion) <= 0) {
    return { action: 'skip', reason: 'up_to_date', detail: `already on ${input.currentVersion}`, window: windowEval };
  }

  const targetVersion = input.latestVersion;
  if (input.failureState.blockedVersion === targetVersion) {
    return {
      action: 'skip',
      reason: 'version_blocked',
      detail: `version ${targetVersion} failed ${input.failureState.consecutiveFailures} times; auto-retry paused`,
      window: windowEval
    };
  }
  if (
    input.failureState.failedVersion === targetVersion
    && input.failureState.backoffUntil !== undefined
    && input.nowMs < input.failureState.backoffUntil
  ) {
    return {
      action: 'skip',
      reason: 'backoff',
      detail: `backing off after failure #${input.failureState.consecutiveFailures} for ${targetVersion}`,
      window: windowEval,
      nextAttemptAt: input.failureState.backoffUntil
    };
  }

  const deferTimedOut = Boolean(
    input.policy.maxDeferMinutes > 0
    && input.pendingSince !== undefined
    && (input.nowMs - input.pendingSince) >= input.policy.maxDeferMinutes * 60_000
  );

  if (!windowEval.inWindow) {
    return {
      action: 'skip',
      reason: 'outside_window',
      detail: `outside install window ${input.policy.window.start}-${input.policy.window.end} (${windowEval.timezone})`,
      window: windowEval,
      ...(windowEval.nextWindowStartAt !== undefined ? { nextAttemptAt: windowEval.nextWindowStartAt } : {}),
      deferTimedOut
    };
  }

  const busyCount = totalBusyWorkloadCount(input.workload);
  if (busyCount > 0) {
    return {
      action: 'skip',
      reason: 'busy',
      detail: summarizeBusyDetail(input.workload),
      window: windowEval,
      deferTimedOut
    };
  }

  if (input.policy.onlyWhenIdle && input.policy.idleMinutes > 0 && input.workload.lastActivityAt !== undefined) {
    const requiredIdleMs = input.policy.idleMinutes * 60_000;
    const elapsedMs = Math.max(0, input.nowMs - input.workload.lastActivityAt);
    if (elapsedMs < requiredIdleMs) {
      const remainingSec = Math.ceil((requiredIdleMs - elapsedMs) / 1_000);
      return {
        action: 'skip',
        reason: 'idle_cooldown',
        detail: `waiting for idle cooldown (${remainingSec}s remaining)`,
        window: windowEval,
        nextAttemptAt: input.workload.lastActivityAt + requiredIdleMs,
        deferTimedOut
      };
    }
  }

  return { action: 'install', targetVersion, window: windowEval };
}

/** 一次升级（npm install + 重启）的上限；超过就不再信任锁里的 pid。 */
const UPDATE_LOCK_MAX_AGE_MS = 15 * 60_000;

/**
 * 界面与 daemon 后台共用的自更新服务：
 * - 缓存并周期检查当前 dist-tag / registry 的最新版本；
 * - 持久化可选自动更新策略（默认严格 opt-in 关闭）；
 * - 共用同一把 `update.lock` 与 `updating` 状态机，避免手动与自动触发并发拉起两个 updater；
 * - 自动安装前执行双阶段安全门禁（请求 npm view 前与 spawn 前二次复核），有活跃任务或不在时间窗时绝不重启；
 * - 同一坏版本失败采用指数退避并在达到上限后暂停自动重试，彻底避免重启死循环。
 */
export class SelfUpdateService {
  private cached?: { latestVersion?: string; checkError?: string; checkedAt: number };
  private checking?: Promise<void>;
  private updating = false;
  private updateStartedAt?: number;
  private lastError?: string;
  private policy: AutoUpdatePolicy = { ...DEFAULT_AUTO_UPDATE_POLICY, window: { ...DEFAULT_AUTO_UPDATE_POLICY.window } };
  private failureState: AutoUpdateFailureState = { consecutiveFailures: 0 };
  private lastAction: AutoUpdateLastAction = 'idle';
  private lastEvaluatedAt?: number;
  private lastSkipReason?: AutoUpdateSkipReason;
  private lastSkipDetail?: string;
  private pendingSince?: number;
  private pendingVersion?: string;
  private deferTimedOut = false;
  private lastNotifiedVersion?: string;
  private lastLoggedFoundVersion?: string;
  private deferTimeoutNotifiedVersion?: string;
  private lastWorkload?: AutoUpdateWorkloadSnapshot;
  private nextCheckAt?: number;
  private nextAttemptAt?: number;
  private schedulerStarted = false;
  private schedulerTimer?: NodeJS.Timeout;
  private tickRunning?: Promise<void>;
  private policyQueue: Promise<unknown> = Promise.resolve();
  private closed = false;

  private readonly env: NodeJS.ProcessEnv;
  private readonly lockFile: string;
  private readonly now: () => number;
  private readonly log: SelfUpdateLog;
  private readonly deferRetryIntervalMs: number;
  private readonly initialCheckDelayMs: number;

  constructor(private readonly options: SelfUpdateOptions) {
    this.env = options.env ?? process.env;
    this.lockFile = options.lockFile ?? join(this.env.HOME ?? homedir(), '.agentdock', 'update.lock');
    this.now = options.now ?? Date.now;
    this.log = options.log ?? {
      info: message => console.info(message),
      warn: message => console.warn(message)
    };
    this.deferRetryIntervalMs = options.deferRetryIntervalMs ?? DEFAULT_DEFER_RETRY_MS;
    this.initialCheckDelayMs = options.initialCheckDelayMs ?? DEFAULT_INITIAL_CHECK_DELAY_MS;
  }

  /** 当前生效 dist-tag（策略显式指定优先，否则严格跟随当前安装版本所在通道）。 */
  get distTag(): string {
    return this.policy.distTag || distTagForVersion(this.options.currentVersion);
  }

  /** 当前生效自定义 registry（留空表示完全跟随当前 npm / bnpm 环境配置）。 */
  get registry(): string | undefined {
    return this.policy.registry || safeEnvRegistry(this.env.AGENTDOCK_UPDATE_REGISTRY);
  }

  /**
   * 桌面壳把打包好的 CLI 当普通前台子进程 spawn，但它自己就是 supervisor。
   * 先判 desktop：Electron 从终端继承环境时可能带上 AGENTDOCK_DAEMONIZED，
   * 把桌面实例误认成 daemon 会放开一条完全错误（而且危险）的 npm 升级路径。
   */
  get runtime(): SelfUpdateRuntime {
    if (this.env.AGENTDOCK_DESKTOP_INSTANCE?.trim()) return 'desktop';
    return isDaemonChild(this.env) ? 'daemon' : 'foreground';
  }

  getPolicy(): AutoUpdatePolicy {
    return { ...this.policy, window: { ...this.policy.window } };
  }

  /** 启动前从 configs 表恢复自动更新策略与失败退避态；异常不阻断启动。 */
  async initialize(): Promise<void> {
    if (!this.options.config) return;
    try {
      const raw = await this.options.config.get(AUTO_UPDATE_CONFIG_KEY);
      if (raw?.trim()) {
        this.policy = normalizeAutoUpdatePolicy(JSON.parse(raw));
      }
    } catch (error) {
      this.log.warn(`[auto-update] event=policy_load_failed error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
      this.policy = normalizeAutoUpdatePolicy(undefined);
    }
    try {
      const rawState = await this.options.config.get(AUTO_UPDATE_STATE_KEY);
      if (rawState?.trim()) {
        const parsed = JSON.parse(rawState) as Partial<AutoUpdateFailureState>;
        const failedVersion = typeof parsed.failedVersion === 'string' && parsed.failedVersion.trim() ? parsed.failedVersion.trim() : undefined;
        // 如果当前 daemon 已成功升级到 >= failedVersion，自动清掉旧版本的失败退避态。
        if (failedVersion && compareVersions(this.options.currentVersion, failedVersion) >= 0) {
          this.failureState = { consecutiveFailures: 0 };
          await this.persistFailureState();
        } else if (failedVersion) {
          this.failureState = {
            failedVersion,
            consecutiveFailures: typeof parsed.consecutiveFailures === 'number' && Number.isFinite(parsed.consecutiveFailures) ? Math.max(0, Math.round(parsed.consecutiveFailures)) : 0,
            ...(typeof parsed.backoffUntil === 'number' && Number.isFinite(parsed.backoffUntil) ? { backoffUntil: parsed.backoffUntil } : {}),
            ...(typeof parsed.blockedVersion === 'string' && parsed.blockedVersion.trim() ? { blockedVersion: parsed.blockedVersion.trim() } : {}),
            ...(typeof parsed.lastError === 'string' && parsed.lastError.trim() ? { lastError: parsed.lastError.trim() } : {})
          };
          if (this.failureState.lastError) this.lastError = this.failureState.lastError;
        }
      }
    } catch {
      this.failureState = { consecutiveFailures: 0 };
    }
  }

  /** 启动 daemon 侧常驻自动检查/安装调度循环（desktop 形态恒不启动；关闭策略时保持休眠）。 */
  startScheduler(): void {
    if (this.closed || this.schedulerStarted) return;
    this.schedulerStarted = true;
    if (this.runtime === 'desktop') return;
    if (this.policy.autoCheck) {
      this.scheduleTimer(this.initialCheckDelayMs);
    }
  }

  /** 停机清理：取消定时器并等待当前这一轮调度评估收尾。 */
  async close(): Promise<void> {
    this.closed = true;
    this.clearTimer();
    await this.tickRunning;
  }

  /** 热更新自动更新策略：严格校验、落库并立即重算调度计划。 */
  async updatePolicy(rawInput: unknown): Promise<SelfUpdateStatus> {
    const run = this.policyQueue.then(() => this.applyPolicyUpdate(rawInput));
    this.policyQueue = run.catch(() => undefined);
    return run;
  }

  private async applyPolicyUpdate(rawInput: unknown): Promise<SelfUpdateStatus> {
    let parsed: { policy: AutoUpdatePolicy; resetBackoff: boolean };
    try {
      parsed = parseAutoUpdatePolicyPatch(rawInput, this.policy);
    } catch (error) {
      throw new RuntimeError('INVALID_AUTO_UPDATE_POLICY', error instanceof Error ? error.message : String(error), 400);
    }

    const prev = this.policy;
    const prevDistTag = this.distTag;
    const prevRegistry = this.registry;
    this.policy = parsed.policy;

    const channelChanged = this.distTag !== prevDistTag || this.registry !== prevRegistry;
    if (channelChanged) {
      this.cached = undefined;
      this.pendingSince = undefined;
      this.pendingVersion = undefined;
      this.deferTimedOut = false;
      this.lastNotifiedVersion = undefined;
      this.lastLoggedFoundVersion = undefined;
      this.deferTimeoutNotifiedVersion = undefined;
    }

    const reEnabledAutoInstall = !prev.autoInstall && this.policy.autoInstall;
    if (parsed.resetBackoff || reEnabledAutoInstall || channelChanged) {
      this.resetFailureState(parsed.resetBackoff || reEnabledAutoInstall);
      await this.persistFailureState();
    }

    if (!this.policy.autoCheck) {
      this.clearTimer();
      this.nextCheckAt = undefined;
      this.nextAttemptAt = undefined;
      this.lastSkipReason = 'auto_check_disabled';
      this.lastSkipDetail = 'background check disabled';
      this.deferTimedOut = false;
    } else if (!this.policy.autoInstall) {
      this.deferTimedOut = false;
      this.nextAttemptAt = undefined;
    }

    await this.options.config?.set(AUTO_UPDATE_CONFIG_KEY, JSON.stringify(this.policy));
    this.log.info(
      `[auto-update] event=policy_updated autoCheck=${this.policy.autoCheck} autoInstall=${this.policy.autoInstall}`
      + ` intervalMin=${this.policy.checkIntervalMinutes} onlyWhenIdle=${this.policy.onlyWhenIdle}`
      + ` idleMin=${this.policy.idleMinutes} window=${this.policy.window.enabled ? `${this.policy.window.start}-${this.policy.window.end}` : 'off'}`
      + ` distTag=${this.distTag}${this.registry ? ` registry=${this.registry}` : ''}`
    );

    if (this.schedulerStarted && !this.closed && this.runtime !== 'desktop') {
      if (this.policy.autoCheck) {
        const shouldRunSoon = (!prev.autoCheck && this.policy.autoCheck)
          || reEnabledAutoInstall
          || channelChanged
          || parsed.resetBackoff;
        this.scheduleNextTick({ immediate: shouldRunSoon });
      } else {
        this.clearTimer();
      }
    }

    return this.buildStatusSnapshot();
  }

  private checkTtlMs(): number {
    if (this.cached?.checkError) return CHECK_ERROR_TTL_MS;
    return this.policy.autoCheck
      ? this.policy.checkIntervalMinutes * 60_000
      : DEFAULT_CHECK_TTL_MS;
  }

  async status(refresh = false): Promise<SelfUpdateStatus> {
    const runtime = this.runtime;
    if (runtime === 'desktop') {
      // 桌面版的版本检查在 Electron 主进程里走 GitHub Releases；这里不碰 npm：
      // 打包运行时不含 npm，而且 npm 上的 CLI 版本也不是桌面安装包。
      return this.buildStatusSnapshot();
    }
    const age = this.cached ? this.now() - this.cached.checkedAt : Infinity;
    const ttl = this.checkTtlMs();
    if (refresh || age > ttl) {
      await (this.checking ??= this.check().finally(() => { this.checking = undefined; }));
    }
    return this.buildStatusSnapshot();
  }

  getPolicySnapshot(): Pick<SelfUpdateStatus, 'policy' | 'runtime' | 'canUpdate' | 'autoUpdate'> {
    const snapshot = this.buildStatusSnapshot();
    return {
      policy: snapshot.policy,
      runtime: snapshot.runtime,
      canUpdate: snapshot.canUpdate,
      autoUpdate: snapshot.autoUpdate
    };
  }

  private buildStatusSnapshot(): SelfUpdateStatus {
    const runtime = this.runtime;
    const nowMs = this.now();
    const windowEval = evaluateAutoUpdateWindow(nowMs, this.policy.window);
    const effectiveDistTag = this.distTag;
    const effectiveRegistry = this.registry;

    if (runtime === 'desktop') {
      return {
        currentVersion: this.options.currentVersion,
        distTag: effectiveDistTag,
        updateAvailable: false,
        canUpdate: false,
        updating: false,
        runtime,
        policy: this.getPolicy(),
        autoUpdate: {
          schedulerActive: false,
          effectiveDistTag,
          ...(effectiveRegistry ? { effectiveRegistry } : {}),
          effectiveTimezone: windowEval.timezone,
          inWindow: windowEval.inWindow,
          ...(windowEval.nextWindowStartAt !== undefined ? { nextWindowStartAt: windowEval.nextWindowStartAt } : {}),
          lastAction: 'idle',
          lastSkipReason: 'desktop_managed',
          lastSkipDetail: 'desktop runtime uses Electron auto-updater',
          deferTimedOut: false,
          consecutiveFailures: 0
        }
      };
    }

    const latestVersion = this.cached?.latestVersion;
    const updateAvailable = Boolean(latestVersion && compareVersions(latestVersion, this.options.currentVersion) > 0);
    const updating = this.updateActive() || this.lockHeld();

    const autoUpdate: AutoUpdateRuntimeState = {
      schedulerActive: this.schedulerStarted && !this.closed && this.policy.autoCheck,
      effectiveDistTag,
      ...(effectiveRegistry ? { effectiveRegistry } : {}),
      effectiveTimezone: windowEval.timezone,
      ...(this.nextCheckAt !== undefined ? { nextCheckAt: this.nextCheckAt } : {}),
      ...(this.nextAttemptAt !== undefined ? { nextAttemptAt: this.nextAttemptAt } : {}),
      inWindow: windowEval.inWindow,
      ...(windowEval.nextWindowStartAt !== undefined ? { nextWindowStartAt: windowEval.nextWindowStartAt } : {}),
      lastAction: updating ? 'installing' : this.lastAction,
      ...(this.lastEvaluatedAt !== undefined ? { lastEvaluatedAt: this.lastEvaluatedAt } : {}),
      ...(this.lastSkipReason ? { lastSkipReason: this.lastSkipReason } : {}),
      ...(this.lastSkipDetail ? { lastSkipDetail: this.lastSkipDetail } : {}),
      ...(this.pendingSince !== undefined && updateAvailable ? { pendingSince: this.pendingSince } : {}),
      deferTimedOut: updateAvailable && this.deferTimedOut,
      consecutiveFailures: this.failureState.consecutiveFailures,
      ...(this.failureState.failedVersion ? { failedVersion: this.failureState.failedVersion } : {}),
      ...(this.failureState.backoffUntil !== undefined ? { backoffUntil: this.failureState.backoffUntil } : {}),
      ...(this.failureState.blockedVersion ? { blockedVersion: this.failureState.blockedVersion } : {}),
      ...(this.lastWorkload ? { workload: { ...this.lastWorkload } } : {})
    };

    return {
      currentVersion: this.options.currentVersion,
      distTag: effectiveDistTag,
      ...(latestVersion ? { latestVersion } : {}),
      updateAvailable,
      canUpdate: runtime === 'daemon',
      updating,
      runtime,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.cached ? { checkedAt: this.cached.checkedAt } : {}),
      ...(this.cached?.checkError ? { checkError: this.cached.checkError } : {}),
      policy: this.getPolicy(),
      autoUpdate
    };
  }

  /**
   * 执行单轮后台自动检查与安全安装评估（单测可直接 await 调用以驱动确定性状态机）。
   */
  async runSchedulerTick(options: { forceCheck?: boolean } = {}): Promise<AutoInstallGateDecision | undefined> {
    if (this.closed) return undefined;
    if (this.tickRunning) {
      await this.tickRunning;
      return undefined;
    }
    let result: AutoInstallGateDecision | undefined;
    const run = (async () => {
      result = await this.executeSchedulerTick(options);
    })();
    this.tickRunning = run;
    try {
      await run;
    } finally {
      if (this.tickRunning === run) this.tickRunning = undefined;
      if (this.schedulerStarted && !this.closed && this.runtime !== 'desktop') {
        this.scheduleNextTick();
      }
    }
    return result;
  }

  private async executeSchedulerTick(options: { forceCheck?: boolean }): Promise<AutoInstallGateDecision | undefined> {
    const runtime = this.runtime;
    const nowMs = this.now();
    this.lastEvaluatedAt = nowMs;

    if (runtime === 'desktop') {
      const decision = evaluateAutoInstallGate({
        runtime,
        policy: this.policy,
        nowMs,
        currentVersion: this.options.currentVersion,
        updating: false,
        workload: EMPTY_WORKLOAD,
        failureState: this.failureState
      });
      this.lastSkipReason = decision.action === 'skip' ? decision.reason : undefined;
      this.lastSkipDetail = decision.action === 'skip' ? decision.detail : undefined;
      return decision;
    }

    if (!this.policy.autoCheck) {
      const decision = evaluateAutoInstallGate({
        runtime,
        policy: this.policy,
        nowMs,
        currentVersion: this.options.currentVersion,
        latestVersion: this.cached?.latestVersion,
        checkError: this.cached?.checkError,
        updating: this.updateActive() || this.lockHeld(),
        workload: EMPTY_WORKLOAD,
        failureState: this.failureState
      });
      this.lastSkipReason = 'auto_check_disabled';
      this.lastSkipDetail = 'background check disabled';
      this.nextCheckAt = undefined;
      this.nextAttemptAt = undefined;
      return decision;
    }

    const age = this.cached ? nowMs - this.cached.checkedAt : Infinity;
    const ttl = this.checkTtlMs();
    if (options.forceCheck || age >= ttl) {
      await (this.checking ??= this.check().finally(() => { this.checking = undefined; }));
    }

    const afterCheckMs = this.now();
    this.lastEvaluatedAt = afterCheckMs;
    const latestVersion = this.cached?.latestVersion;
    const checkError = this.cached?.checkError;
    const updateAvailable = Boolean(latestVersion && compareVersions(latestVersion, this.options.currentVersion) > 0);

    if (checkError && !latestVersion) {
      this.log.warn(`[auto-update] event=check_failed distTag=${this.distTag} error=${JSON.stringify(checkError)}`);
    } else if (updateAvailable && latestVersion) {
      if (this.pendingVersion !== latestVersion) {
        this.pendingVersion = latestVersion;
        this.pendingSince = afterCheckMs;
        this.deferTimedOut = false;
        this.deferTimeoutNotifiedVersion = undefined;
      }
      if (this.failureState.failedVersion && this.failureState.failedVersion !== latestVersion) {
        // 新版本发布：自动清除上一个旧版本的失败退避/封禁标记。
        this.resetFailureState(false);
        await this.persistFailureState();
      }
      if (this.lastLoggedFoundVersion !== latestVersion) {
        this.lastLoggedFoundVersion = latestVersion;
        this.log.info(
          `[auto-update] event=check_found current=${this.options.currentVersion} latest=${latestVersion}`
          + ` distTag=${this.distTag}${this.registry ? ` registry=${this.registry}` : ''}`
        );
      }
      if (this.policy.notifyOnAvailable && this.lastNotifiedVersion !== latestVersion) {
        this.lastNotifiedVersion = latestVersion;
        await this.emitNotification({
          kind: 'update_available',
          currentVersion: this.options.currentVersion,
          targetVersion: latestVersion,
          distTag: this.distTag
        });
      }
    } else {
      this.pendingVersion = undefined;
      this.pendingSince = undefined;
      this.deferTimedOut = false;
      this.deferTimeoutNotifiedVersion = undefined;
      if (this.failureState.failedVersion && compareVersions(this.options.currentVersion, this.failureState.failedVersion) >= 0) {
        this.resetFailureState(false);
        await this.persistFailureState();
      }
    }

    const workload = await this.readWorkload();
    this.lastWorkload = workload;

    const decision = evaluateAutoInstallGate({
      runtime,
      policy: this.policy,
      nowMs: afterCheckMs,
      currentVersion: this.options.currentVersion,
      latestVersion,
      checkError,
      updating: this.updateActive() || this.lockHeld(),
      workload,
      failureState: this.failureState,
      pendingSince: this.pendingSince
    });

    if (decision.action === 'skip') {
      this.applySkipDecision(decision, latestVersion, afterCheckMs);
      if (decision.deferTimedOut && latestVersion && this.deferTimeoutNotifiedVersion !== latestVersion) {
        this.deferTimeoutNotifiedVersion = latestVersion;
        const waitedMinutes = this.pendingSince !== undefined ? Math.floor((afterCheckMs - this.pendingSince) / 60_000) : this.policy.maxDeferMinutes;
        this.log.warn(
          `[auto-update] event=defer_timeout target=${latestVersion} waitedMin=${waitedMinutes}`
          + ` maxDeferMin=${this.policy.maxDeferMinutes} reason=${decision.reason} detail=${JSON.stringify(decision.detail)}`
        );
        await this.emitNotification({
          kind: 'defer_timeout',
          currentVersion: this.options.currentVersion,
          targetVersion: latestVersion,
          distTag: this.distTag,
          detail: decision.detail,
          waitedMinutes
        });
      }
      return decision;
    }

    // 门禁全绿：走统一的 start({ source: 'auto' })，内部会在 npm view 后二次复核门禁与锁。
    try {
      await this.start({ source: 'auto' });
      this.lastAction = 'installing';
      this.lastSkipReason = undefined;
      this.lastSkipDetail = undefined;
      this.nextAttemptAt = undefined;
      return decision;
    } catch (error) {
      if (error instanceof RuntimeError && (error.code === 'UPDATE_DEFERRED' || error.code === 'UPDATE_IN_PROGRESS' || error.code === 'UPDATE_NOT_AVAILABLE')) {
        // 二次复核发现刚变忙或已有升级在进行：按正常推迟处理，不记失败。
        const refreshedWorkload = await this.readWorkload();
        this.lastWorkload = refreshedWorkload;
        const fallback = evaluateAutoInstallGate({
          runtime,
          policy: this.policy,
          nowMs: this.now(),
          currentVersion: this.options.currentVersion,
          latestVersion: this.cached?.latestVersion,
          checkError: this.cached?.checkError,
          updating: this.updateActive() || this.lockHeld(),
          workload: refreshedWorkload,
          failureState: this.failureState,
          pendingSince: this.pendingSince
        });
        if (fallback.action === 'skip') {
          this.applySkipDecision(fallback, this.cached?.latestVersion, this.now());
          return fallback;
        }
        return {
          action: 'skip',
          reason: error.code === 'UPDATE_IN_PROGRESS' ? 'update_in_progress' : 'busy',
          detail: error.message,
          window: decision.window
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      await this.recordInstallFailure(decision.targetVersion, message, 'auto');
      return {
        action: 'skip',
        reason: this.failureState.blockedVersion === decision.targetVersion ? 'version_blocked' : 'backoff',
        detail: message,
        window: decision.window,
        ...(this.failureState.backoffUntil !== undefined ? { nextAttemptAt: this.failureState.backoffUntil } : {})
      };
    }
  }

  private applySkipDecision(decision: Extract<AutoInstallGateDecision, { action: 'skip' }>, latestVersion: string | undefined, nowMs: number): void {
    this.lastSkipReason = decision.reason;
    this.lastSkipDetail = decision.detail;
    this.deferTimedOut = Boolean(decision.deferTimedOut);

    if (decision.reason === 'up_to_date') {
      this.lastAction = 'checked_up_to_date';
    } else if (decision.reason === 'check_failed') {
      this.lastAction = 'failed';
    } else if (decision.reason === 'auto_install_disabled' || decision.reason === 'requires_daemon' || decision.reason === 'desktop_managed') {
      this.lastAction = latestVersion && compareVersions(latestVersion, this.options.currentVersion) > 0
        ? 'update_available'
        : 'checked_up_to_date';
    } else if (decision.reason === 'auto_check_disabled') {
      this.lastAction = 'idle';
    } else {
      this.lastAction = 'deferred';
      this.log.info(
        `[auto-update] event=deferred reason=${decision.reason} target=${latestVersion ?? 'unknown'}`
        + ` detail=${JSON.stringify(decision.detail)}${decision.deferTimedOut ? ' deferTimedOut=true' : ''}`
      );
    }

    if (decision.reason === 'busy') {
      this.nextAttemptAt = nowMs + this.deferRetryIntervalMs;
    } else if (decision.nextAttemptAt !== undefined) {
      this.nextAttemptAt = decision.nextAttemptAt;
    } else {
      this.nextAttemptAt = undefined;
    }
  }

  private async readWorkload(): Promise<AutoUpdateWorkloadSnapshot> {
    if (!this.options.getWorkload) return { ...EMPTY_WORKLOAD };
    try {
      return await this.options.getWorkload();
    } catch (error) {
      // 无法获取负载时保守视为忙碌（Fail-Closed），绝不盲目重启！
      this.log.warn(`[auto-update] event=workload_probe_failed error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
      return { ...EMPTY_WORKLOAD, activeProcesses: 1 };
    }
  }

  private scheduleNextTick(options: { immediate?: boolean } = {}): void {
    this.clearTimer();
    if (this.closed || !this.schedulerStarted || this.runtime === 'desktop' || !this.policy.autoCheck) {
      this.nextCheckAt = undefined;
      this.nextAttemptAt = undefined;
      return;
    }

    const nowMs = this.now();
    const intervalMs = this.policy.checkIntervalMinutes * 60_000;
    const baseCheckAt = this.cached
      ? this.cached.checkedAt + (this.cached.checkError ? CHECK_ERROR_TTL_MS : intervalMs)
      : nowMs;
    this.nextCheckAt = options.immediate ? nowMs : Math.max(nowMs, baseCheckAt);

    let targetAt = this.nextCheckAt;
    const latestVersion = this.cached?.latestVersion;
    const updateAvailable = Boolean(latestVersion && compareVersions(latestVersion, this.options.currentVersion) > 0);
    if (!options.immediate && this.policy.autoInstall && this.runtime === 'daemon' && updateAvailable && this.nextAttemptAt !== undefined) {
      targetAt = Math.min(targetAt, Math.max(nowMs + 1_000, this.nextAttemptAt));
    }

    const delayMs = options.immediate
      ? 50
      : Math.min(MAX_TIMER_DELAY_MS, Math.max(1_000, targetAt - nowMs));
    this.scheduleTimer(delayMs);
  }

  private scheduleTimer(delayMs: number): void {
    this.clearTimer();
    if (this.closed) return;
    const clamped = Math.min(MAX_TIMER_DELAY_MS, Math.max(10, Math.round(delayMs)));
    if (this.nextCheckAt === undefined) {
      this.nextCheckAt = this.now() + clamped;
    }
    this.schedulerTimer = setTimeout(() => {
      this.schedulerTimer = undefined;
      void this.runSchedulerTick().catch(error => {
        this.log.warn(`[auto-update] event=scheduler_tick_error error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
      });
    }, clamped);
    this.schedulerTimer.unref?.();
  }

  private clearTimer(): void {
    if (this.schedulerTimer) {
      clearTimeout(this.schedulerTimer);
      this.schedulerTimer = undefined;
    }
  }

  /** 超过升级最长时限的「进行中」标记视为过期，避免子进程卡死时页面永远转圈。 */
  private updateActive(): boolean {
    if (!this.updating) return false;
    return this.updateStartedAt !== undefined && this.now() - this.updateStartedAt < UPDATE_LOCK_MAX_AGE_MS;
  }

  private async check(): Promise<void> {
    const runNpm = this.options.runNpm ?? (this.options.env ? createRunNpmForAgentDockUpdate(this.env) : runNpmForAgentDockUpdate);
    const distTag = this.distTag;
    const registry = this.registry;
    try {
      const args = ['view', `${this.options.packageName}@${distTag}`, 'version', '--json', ...(registry ? [`--registry=${registry}`] : [])];
      const raw = await runNpm(args);
      const value = JSON.parse(raw);
      if (typeof value !== 'string' || !value.trim()) throw new Error(`dist-tag ${distTag} 没有对应版本`);
      this.cached = { latestVersion: value.trim(), checkedAt: this.now() };
    } catch (error) {
      this.cached = { checkError: `检查新版本失败：${error instanceof Error ? error.message.split('\n')[0] : String(error)}`, checkedAt: this.now() };
    }
  }

  /**
   * 另一个 AgentDock 实例或上一次升级的子进程还在跑时，锁文件里的 pid 仍活着。
   *
   * 只看 pid 不够：升级成功时旧 daemon 被重启杀掉，走不到 onExit 删锁；之后这个 pid 被系统进程复用，
   * 界面就永远停在「正在升级」。升级进程本身只是 npm install + restart，超过时限的锁一律当作过期。
   */
  private lockHeld(): boolean {
    try {
      if (this.now() - statSync(this.lockFile).mtimeMs > UPDATE_LOCK_MAX_AGE_MS) return false;
      return pidAlive(Number(readFileSync(this.lockFile, 'utf8').trim()));
    } catch { return false; }
  }

  private acquireLock(pid: number): boolean {
    mkdirSync(dirname(this.lockFile), { recursive: true });
    try { writeFileSync(this.lockFile, String(pid), { flag: 'wx', mode: 0o600 }); return true; }
    catch {
      if (this.lockHeld()) return false;
      // 锁的主人已经不在了（升级子进程退出、机器重启）：当作过期锁接管。
      rmSync(this.lockFile, { force: true });
      try { writeFileSync(this.lockFile, String(pid), { flag: 'wx', mode: 0o600 }); return true; } catch { return false; }
    }
  }

  private resetFailureState(clearLastError: boolean): void {
    this.failureState = { consecutiveFailures: 0 };
    if (clearLastError) this.lastError = undefined;
  }

  private async persistFailureState(): Promise<void> {
    if (!this.options.config) return;
    try {
      await this.options.config.set(AUTO_UPDATE_STATE_KEY, JSON.stringify(this.failureState));
    } catch { /* 状态写失败不影响主链路 */ }
  }

  private async recordInstallFailure(targetVersion: string | undefined, message: string, source: 'manual' | 'auto'): Promise<void> {
    this.lastError = message;
    this.lastAction = 'failed';
    const nowMs = this.now();
    if (targetVersion && (source === 'auto' || this.policy.autoInstall)) {
      const sameVersion = this.failureState.failedVersion === targetVersion;
      const failures = sameVersion ? this.failureState.consecutiveFailures + 1 : 1;
      const blocked = failures >= AUTO_UPDATE_MAX_FAILURES_PER_VERSION;
      const backoffMs = !blocked
        ? (AUTO_UPDATE_BACKOFF_SCHEDULE_MS[Math.min(failures - 1, AUTO_UPDATE_BACKOFF_SCHEDULE_MS.length - 1)] ?? 120 * 60_000)
        : undefined;
      this.failureState = {
        failedVersion: targetVersion,
        consecutiveFailures: failures,
        ...(backoffMs !== undefined ? { backoffUntil: nowMs + backoffMs } : {}),
        ...(blocked ? { blockedVersion: targetVersion } : {}),
        lastError: message
      };
      this.lastSkipReason = blocked ? 'version_blocked' : 'backoff';
      this.lastSkipDetail = message;
      this.nextAttemptAt = this.failureState.backoffUntil;
      await this.persistFailureState();
      this.log.warn(
        `[auto-update] event=install_failed source=${source} target=${targetVersion} failures=${failures}`
        + `${blocked ? ' blocked=true' : ` backoffUntil=${this.failureState.backoffUntil}`} error=${JSON.stringify(message)}`
      );
      if (source === 'auto') {
        await this.emitNotification({
          kind: 'install_failed',
          currentVersion: this.options.currentVersion,
          targetVersion,
          distTag: this.distTag,
          detail: message
        });
      }
      if (this.schedulerStarted && !this.closed && this.policy.autoCheck) {
        this.scheduleNextTick();
      }
      return;
    }
    this.log.warn(`[auto-update] event=install_failed source=${source} target=${targetVersion ?? 'unknown'} error=${JSON.stringify(message)}`);
  }

  private async emitNotification(event: AutoUpdateNotificationEvent): Promise<void> {
    if (!this.options.onNotify) return;
    try {
      await this.options.onNotify(event);
    } catch (error) {
      this.log.warn(`[auto-update] event=notify_failed kind=${event.kind} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
    }
  }

  async start(options: { source?: 'manual' | 'auto' } = {}): Promise<SelfUpdateStatus> {
    const source = options.source ?? 'manual';
    const runtime = this.runtime;
    if (runtime === 'desktop') throw new RuntimeError('UPDATE_DESKTOP_MANAGED', '桌面版由应用内自动更新负责，请在侧边栏的更新入口升级', 409);
    if (runtime !== 'daemon') throw new RuntimeError('UPDATE_REQUIRES_DAEMON', '当前是前台运行（agent-dock serve），界面升级后无法自动拉起新版本；请先停止前台进程，再在终端执行 npm install -g 或改用 agent-dock start', 409);
    if (!this.updateActive() && this.updating) { this.updating = false; this.updateStartedAt = undefined; }
    if (this.updateActive() || this.lockHeld()) throw new RuntimeError('UPDATE_IN_PROGRESS', '已有升级在进行，稍等片刻', 409);

    // 必须在任何 await 之前同步占位：无论是两个并发 POST、还是手动与自动竞态，都绝不会穿透去拉起两个升级进程。
    this.updating = true;
    this.updateStartedAt = this.now();
    this.lastError = undefined;

    const cwd = this.env[DAEMON_CWD_ENV] ?? process.cwd();
    const logFile = join(cwd, '.agentdock', 'daemon', 'update.log');
    // 子进程是一个普通的 CLI 调用，不能带 daemon 标记，否则它里面的 `daemon restart` 会把自己当成 daemon 本体。
    const env = { ...this.env };
    delete env[DAEMON_ENV_FLAG]; delete env[DAEMON_CWD_ENV]; delete env[DAEMON_STARTED_AT_ENV];

    const distTag = this.distTag;
    const registry = this.registry;
    try {
      // 手动触发时允许突破历史退避/封禁，清掉上次失败记录。
      if (source === 'manual') {
        this.resetFailureState(true);
        await this.persistFailureState();
      }
      const status = await this.status(true);
      if (!status.updateAvailable || !status.latestVersion) {
        throw new RuntimeError('UPDATE_NOT_AVAILABLE', status.checkError ?? `已是最新版本（${status.currentVersion}）`, 409);
      }
      const targetVersion = status.latestVersion;

      // 自动升级 TOCTOU 二次复核：npm view 耗时数秒，期间若新到达了用户轮次/飞书任务/出窗/关闭策略，立即中止！
      if (source === 'auto') {
        const workload = await this.readWorkload();
        this.lastWorkload = workload;
        const recheck = evaluateAutoInstallGate({
          runtime,
          policy: this.policy,
          nowMs: this.now(),
          currentVersion: this.options.currentVersion,
          latestVersion: targetVersion,
          updating: false,
          workload,
          failureState: this.failureState,
          pendingSince: this.pendingSince
        });
        if (recheck.action === 'skip') {
          this.log.info(
            `[auto-update] event=install_aborted_recheck reason=${recheck.reason} target=${targetVersion} detail=${JSON.stringify(recheck.detail)}`
          );
          this.applySkipDecision(recheck, targetVersion, this.now());
          throw new RuntimeError('UPDATE_DEFERRED', recheck.detail, 409);
        }
      }

      this.log.info(
        `[auto-update] event=install_start source=${source} current=${this.options.currentVersion}`
        + ` target=${targetVersion} distTag=${distTag}${registry ? ` registry=${registry}` : ''}`
      );
      const spawnArgs = [
        this.options.cliEntrypoint,
        'update',
        '--dist-tag',
        distTag,
        ...(registry ? ['--registry', registry] : [])
      ];
      const child = (this.options.spawnUpdate ?? defaultSpawnUpdate)(spawnArgs, { cwd, env, logFile });
      if (!child.pid) throw new Error('无法启动升级进程');
      if (!this.acquireLock(child.pid)) {
        // 另一个实例抢到了锁：它的升级进程已经在跑，这个刚 spawn 出来的必须
        // 停掉，否则两个 npm install -g 会同时写全局目录。
        try { process.kill(child.pid, 'SIGTERM'); } catch { /* 已退出 */ }
        throw new RuntimeError('UPDATE_IN_PROGRESS', '另一个实例已经在升级', 409);
      }
      const lockedPid = child.pid;
      this.lastAction = 'installing';
      child.onExit(code => {
        this.updating = false;
        this.updateStartedAt = undefined;
        try { if (readFileSync(this.lockFile, 'utf8').trim() === String(lockedPid)) rmSync(this.lockFile, { force: true }); } catch { /* 已被清理 */ }
        // 成功时当前进程已被重启杀掉，走不到这里；还活着说明安装或校验失败。
        if (code !== 0) {
          const message = describeUpdateFailure(tail(logFile), this.options.packageName, distTag, registry);
          void this.recordInstallFailure(targetVersion, message, source);
        }
      });
    } catch (error) {
      this.updating = false;
      this.updateStartedAt = undefined;
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError('UPDATE_FAILED', error instanceof Error ? error.message : String(error), 500);
    }
    return this.buildStatusSnapshot();
  }
}

/** 把 npm 的报错翻成可操作的提示；最常见的是全局目录当初用 sudo 装的，没有写权限。 */
export function describeUpdateFailure(log: string, packageName: string, distTag: string, registry?: string) {
  const registryFlag = registry ? ` --registry=${registry}` : '';
  const manual = `npm install -g ${packageName}@${distTag}${registryFlag} && agent-dock restart`;
  if (/EACCES|permission denied/i.test(log)) return `没有 npm 全局目录的写权限，请在终端手动执行：${manual}`;
  const last = log.split('\n').filter(line => line.trim()).at(-1);
  return `升级失败${last ? `：${last.slice(0, 300)}` : ''}。可在终端手动执行：${manual}`;
}

export function registerSelfUpdateRoutes(app: FastifyInstance, service: SelfUpdateService) {
  app.get<{ Querystring: { refresh?: string } }>('/api/system/update', async request => service.status(request.query.refresh === '1'));
  app.post('/api/system/update', async () => service.start({ source: 'manual' }));
  app.get('/api/system/update/policy', async () => service.getPolicySnapshot());
  app.put('/api/system/update/policy', async request => service.updatePolicy(request.body));
  app.patch('/api/system/update/policy', async request => service.updatePolicy(request.body));
}
