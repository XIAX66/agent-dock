import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { makeId, now, RuntimeError, type ChannelMapping, type RepositoryBundle, type Session, type TaskRecord } from '@agent-dock/agent-dock-shared';
import type { AssistantStore } from './store.js';
import { validateCwd } from './cwd.js';
import { taskDisplayTitle, type AssistantTask, type CompanionProfile } from './types.js';
import {
  applyHandoverBindingMigrations,
  healRetiredMainHandoverBindings,
  planHandoverBindingMigrations,
  restoreHandoverBindings
} from '../lark/handover-binding.js';
import {
  DEFAULT_LIFECYCLE_CONFIG,
  acknowledgeAll, advanceAge, applyLifecycleConfigPatch, assertTransition, buildHandoffPackage, buildMaintenancePrompt,
  computeAgeScore, computeLevels, countRounds, decideLifecycleAction, emptyAlertState, extractFileRefs, handoffOutcome,
  handoffVisibleText, isHandoffExecuting, isHandoffOpen, latestContextPercent, lifeStageFor, lifecycleMetricKeys, maintenanceVisibleText,
  normalizeAlertState, normalizeLifecycleConfig, overallLevel, planTransfers, reasonsFor, recoveryAction, renderHandoffBriefing, serializeLifecycleConfig,
  resolveHandoffSuccessorConfig, STAGE_POLICY, stageCatLabel, stageLabel, stageProgress,
  type ArchiveBatch, type ArchiveSource, type CatRecord, type HandoffRecord, type HandoffStep, type HandoffStepRecord,
  type HandoffAgentOption, type HandoffSuccessorConfig, type HandoffTrigger, type LifecycleAlertState, type LifecycleConfig, type LifecycleConfigPatch, type LifecycleMetrics,
  type MaintenanceRun, type MetricReason, type TransferRecord
} from './lifecycle.js';

const CONFIG_KEY = 'assistant.lifecycle.config';
const ALERTS_KEY = 'assistant.lifecycle.alerts';
const CONFIG_VERSION_KEY = 'assistant.lifecycle.configVersion';
/** v1：补齐压缩阈值，并把为防旧构建回推而临时抬高的 events 守卫值恢复成默认口径。 */
const LIFECYCLE_CONFIG_VERSION = 1;
/** 0.3.4 正式库为防旧构建把 peak 回推，临时把 events 阈值调到了这两个值。 */
const LEGACY_EVENTS_GUARD = { tidy: 200_000, handoff: 300_000 } as const;
const METRIC_VERSION_KEY = 'assistant.lifecycle.metricVersion';
/** v2：events 从原始行改为对话段，并加入压缩次数主指标。旧 peak 必须按新口径重算一次。 */
const LIFECYCLE_METRIC_VERSION = 2;
const METRICS_TTL_MS = 60_000;
const DAY_MS = 86_400_000;
const BUSY_STATES = new Set(['starting', 'thinking', 'running_tool', 'waiting_for_permission', 'interrupting']);
const FINISHED_TASK_STATES = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
/** 系统轮次：整理与交接说明。进行中时 Agent 不能派活。 */
const SYSTEM_ORIGINS = new Set(['maintenance', 'handoff']);

export interface LifecycleLogger { info(message: string): void; warn(message: string): void }

/** AssistantService 提供给生命周期的最小接口：主会话指针、小猫档案、会话命名。 */
export interface LifecycleHost {
  mainSessionId(): string | undefined;
  /** 只改主会话指针（含快照重置、提示词刷新），不碰血缘。 */
  switchMainPointer(sessionId: string): Promise<void>;
  companionProfile(): Promise<CompanionProfile | undefined>;
  saveCompanionProfile(profile: CompanionProfile): void;
  nameSession(sessionId: string, title: string): Promise<void>;
  mainSystemPrompt(): string;
  normalizeName(value: unknown): string | undefined;
  /** 校验接班配置用：Agent 是否存在、可用模型和思考深度。 */
  agentCatalog(agentId: string): Promise<HandoffAgentOption | undefined>;
  /** 主会话交接完成切换、即将归档旧主会话前的钩子（如迁移旧主会话上的存量定时任务）。 */
  onMainSessionHandoff?(fromSessionId: string, toSessionId: string): Promise<void> | void;
  /** 飞书托管群绑定在交接迁移、失败回滚或启动期存量自愈后变更时的通知钩子（用于刷新内存缓存）。 */
  onHandoverBindingsChanged?(change: { fromSessionIds: string[]; toSessionId: string; chatIds: string[] }): Promise<void> | void;
  /** 便签被自动或手动折叠/取出后的通知钩子，供看板 SSE 及时刷新卡片可见性。 */
  onTasksArchiveChanged?(taskIds: string[]): void;
}

export interface AssistantLifecycleOptions {
  store: AssistantStore;
  runtime: AgentDockRuntime;
  repos: RepositoryBundle;
  log: LifecycleLogger;
  host: LifecycleHost;
}

export interface CollectedMetrics { cat: CatRecord; metrics: LifecycleMetrics; ageScore: number }

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const conflict = (code: string, message: string) => new RuntimeError(code, message, 409);

/**
 * 小猫的一生：指标、整理轮次、交接仪式、归档区。
 * 纯逻辑在 lifecycle.ts；这里负责读库、发系统轮次、改主会话指针，以及失败回滚和重启恢复。
 */
export class AssistantLifecycle {
  private readonly store: AssistantStore;
  private readonly runtime: AgentDockRuntime;
  private readonly repos: RepositoryBundle;
  private readonly log: LifecycleLogger;
  private readonly host: LifecycleHost;
  private metricsCache?: { sessionId: string; at: number; value: CollectedMetrics };
  private configCache?: { dataVersion: number; value: LifecycleConfig };
  private execution?: Promise<void>;
  private executingHandoffId?: string;
  private unsubscribe?: () => void;
  private stopped = false;

  constructor(options: AssistantLifecycleOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.repos = options.repos;
    this.log = options.log;
    this.host = options.host;
  }

  /** 启动时收拾上次没收完的摊子：交接提交点之前的回滚，整理轮次标成中断。 */
  async initialize() {
    this.migrateConfig();
    const open = this.store.openHandoff();
    if (open) {
      const predecessor = open.state === 'retiring' ? await this.repos.sessions.get(open.fromSessionId) : undefined;
      const action = recoveryAction(open.state, { predecessorArchived: Boolean(predecessor?.archivedAt) });
      if (action === 'rollback') await this.rollbackHandoff(open.id, 'daemon 重启时交接还没完成，已自动回滚');
      else if (action === 'mark_partial') this.finishHandoff(open.id, false, `交接说明未确认送达（daemon 重启），可用 agent-dock main handoff resend ${open.id} 重发`);
    }
    const run = this.store.activeMaintenanceRun();
    if (run) await this.checkMaintenanceCompletion(true);
    await this.ensureCat();
    await this.healRetiredHandoverBindings();
  }

  /**
   * 存量托管群自愈：仅对明确属于 `assistant_lineage` 血缘、指向已退休主会话且同家族存在未归档在岗继任者的
   * 飞书托管群绑定，原子迁移到当前在岗主会话；绝不触碰普通会话或普通飞书群。
   */
  async healRetiredHandoverBindings() {
    try {
      const healed = await healRetiredMainHandoverBindings({
        mappings: this.repos.channelMappings,
        configs: this.repos.config,
        lineage: this.lineage(),
        getSession: id => this.repos.sessions.get(id),
        log: {
          info: (details, message) => this.log.info(`${message ?? '自愈飞书托管群绑定'}：${JSON.stringify(details)}`),
          warn: (details, message) => this.log.warn(`${message ?? '自愈飞书托管群绑定警告'}：${JSON.stringify(details)}`)
        }
      });
      if (healed.length) {
        const byTarget = new Map<string, { fromSessionIds: Set<string>; chatIds: Set<string> }>();
        for (const item of healed) {
          const bucket = byTarget.get(item.toSessionId) ?? { fromSessionIds: new Set<string>(), chatIds: new Set<string>() };
          bucket.fromSessionIds.add(item.fromSessionId);
          bucket.chatIds.add(item.chatId);
          byTarget.set(item.toSessionId, bucket);
        }
        for (const [toSessionId, bucket] of byTarget) {
          try {
            await this.host.onHandoverBindingsChanged?.({
              fromSessionIds: [...bucket.fromSessionIds],
              toSessionId,
              chatIds: [...bucket.chatIds]
            });
          } catch (error) {
            this.log.warn(`自愈托管群后刷新飞书内存缓存失败：${errorMessage(error)}`);
          }
        }
      }
      return healed;
    } catch (error) {
      this.log.warn(`启动期自愈主会话飞书托管群绑定失败：${errorMessage(error)}`);
      return [];
    }
  }

  start() {
    if (this.unsubscribe) return;
    this.unsubscribe = this.runtime.onStatus(event => {
      // 主会话一轮结束：轮次、事件、上下文都变了。丢掉缓存，年纪和阈值检测不用等缓存过期。
      if (event.sessionId === this.host.mainSessionId() && !BUSY_STATES.has(event.state)) this.metricsCache = undefined;
      const run = this.store.activeMaintenanceRun();
      if (run && run.sessionId === event.sessionId && !BUSY_STATES.has(event.state)) void this.checkMaintenanceCompletion();
    });
  }

  close() {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** 测试用：等进行中的交接执行完。 */
  async settle() { await this.execution; }

  // ---------------------------------------------------------------- 配置

  /**
   * 配置口径迁移。旧正式库为了不让 0.3.4 按原始行重算 peak，把 events 阈值临时设成
   * 200000/300000，而且没有 compactions 阈值；新版本必须把它们落库修正，否则事件上限保护
   * 在装上新版后仍然形同虚设。版本标记保证只执行一次，之后用户再手动设置也不会被覆盖。
   */
  private migrateConfig() {
    const stored = Number(this.store.getSetting(CONFIG_VERSION_KEY) ?? 0);
    if (Number.isFinite(stored) && stored >= LIFECYCLE_CONFIG_VERSION) return;
    const raw = this.store.getSetting(CONFIG_KEY);
    let parsed: unknown;
    try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
    const config = normalizeLifecycleConfig(parsed);
    const events = config.thresholds.events;
    const restoredEvents = events.tidy === LEGACY_EVENTS_GUARD.tidy && events.handoff === LEGACY_EVENTS_GUARD.handoff;
    if (restoredEvents) config.thresholds.events = { ...DEFAULT_LIFECYCLE_CONFIG.thresholds.events };
    this.store.setSetting(CONFIG_KEY, serializeLifecycleConfig(config));
    this.store.setSetting(CONFIG_VERSION_KEY, String(LIFECYCLE_CONFIG_VERSION));
    this.configCache = undefined;
    this.log.info(
      `生命周期配置迁移到 v${LIFECYCLE_CONFIG_VERSION}：compactions=${config.thresholds.compactions.tidy ?? '-'}/${config.thresholds.compactions.handoff ?? '-'}`
      + `，events=${config.thresholds.events.tidy ?? '-'}/${config.thresholds.events.handoff ?? '-'}`
      + (restoredEvents ? `（已从临时守卫值 ${LEGACY_EVENTS_GUARD.tidy}/${LEGACY_EVENTS_GUARD.handoff} 恢复）` : '')
    );
  }

  getConfig(): LifecycleConfig {
    const version = this.store.dataVersion();
    if (this.configCache && this.configCache.dataVersion === version) {
      return this.configCache.value;
    }
    const raw = this.store.getSetting(CONFIG_KEY);
    let value: LifecycleConfig;
    try { value = normalizeLifecycleConfig(raw ? JSON.parse(raw) : undefined); } catch { value = normalizeLifecycleConfig(undefined); }
    this.configCache = { dataVersion: version, value };
    return value;
  }

  updateConfig(patch: LifecycleConfigPatch): LifecycleConfig {
    let next: LifecycleConfig;
    try { next = applyLifecycleConfigPatch(this.getConfig(), patch); }
    catch (error) { throw new RuntimeError('INVALID_LIFECYCLE_CONFIG', errorMessage(error), 400); }
    this.store.setSetting(CONFIG_KEY, serializeLifecycleConfig(next));
    this.configCache = undefined;
    this.metricsCache = undefined;
    return next;
  }

  private readAlerts(): LifecycleAlertState {
    const raw = this.store.getSetting(ALERTS_KEY);
    try { return normalizeAlertState(raw ? JSON.parse(raw) : undefined); } catch { return emptyAlertState(); }
  }

  private writeAlerts(alerts: LifecycleAlertState) { this.store.setSetting(ALERTS_KEY, JSON.stringify(alerts)); }

  // ---------------------------------------------------------------- 血缘

  /**
   * 当前主会话对应的那只猫。老版本升级上来没有血缘记录时懒创建第 1 代；
   * 主会话被 `main set` 换成别的会话时，旧猫标 released（交接进行中除外：那由仪式自己处理）。
   */
  async ensureCat(): Promise<CatRecord | undefined> {
    const mainId = this.host.mainSessionId();
    if (!mainId) return undefined;
    const existing = this.store.findCatBySession(mainId, ['active']);
    if (!this.executingHandoffId) this.releaseOtherCats(mainId, 'replaced');
    if (existing) return existing;
    const session = await this.repos.sessions.get(mainId);
    if (!session) return undefined;
    const profile = await this.host.companionProfile();
    const stamp = now();
    const cat: CatRecord = {
      id: makeId('acat'), familyId: makeId('afam'), generation: 1, sessionId: mainId,
      name: profile?.name ?? session.customTitle ?? '小A同学',
      agentId: session.agentId,
      ...(session.model ? { model: session.model } : {}),
      ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
      cwd: session.cwd,
      state: 'active', lifeStage: 'kitten', peakAgeScore: 0, rounds: 0,
      adoptedAt: profile?.adoptedAt ?? session.createdAt,
      createdAt: stamp, updatedAt: stamp
    };
    this.store.saveCat(cat);
    this.writeAlerts(emptyAlertState(cat.id));
    this.metricsCache = undefined;
    return cat;
  }

  private releaseOtherCats(mainId: string | undefined, reason: string) {
    for (const cat of this.store.listCats()) {
      if (cat.state !== 'active' || cat.sessionId === mainId) continue;
      cat.state = 'released';
      cat.retiredAt = now();
      cat.retiredReason = reason;
      this.store.saveCat(cat);
    }
  }

  /** 交接仪式执行中不允许换主会话、解除主会话：仪式自己会改指针，并发改会互相踩。 */
  assertIdle() {
    if (this.executingHandoffId) throw conflict('HANDOFF_IN_PROGRESS', '交接仪式进行中，等它结束再操作主会话');
  }

  /** 让它休息（解除主会话）：猫的记录留着，标成 released。 */
  releaseActiveCat(reason = 'released') {
    this.assertIdle();
    this.releaseOtherCats(undefined, reason);
    this.metricsCache = undefined;
  }

  renameActiveCat(name: string) {
    const mainId = this.host.mainSessionId();
    const cat = mainId ? this.store.findCatBySession(mainId, ['active']) : undefined;
    if (!cat) return;
    cat.name = name;
    this.store.saveCat(cat);
  }

  /** 当前这只猫所在的血缘，从第 1 代排起；也带上更早认领过、已休息的猫。 */
  lineage(): CatRecord[] {
    return this.store.listCats().sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  /** 当前血缘里所有前任的主会话 id：网页据此把旧猫派出的侧边会话也认作便签。 */
  ancestorSessionIds(cat?: CatRecord): string[] {
    if (!cat) return [];
    return this.store.listCats().filter(item => item.familyId === cat.familyId && item.generation < cat.generation).map(item => item.sessionId);
  }

  /** 预计算全局主会话及其历代血缘前任 ID 集合，避免遍历数百条任务时循环查 assistant_lineage。 */
  private mainOwnerSessionSet(cat?: CatRecord): Set<string> {
    const owners = new Set<string>();
    const mainId = this.host.mainSessionId();
    if (mainId) owners.add(mainId);
    const activeCat = cat ?? (mainId ? this.store.findCatBySession(mainId, ['active']) : undefined);
    if (activeCat) {
      owners.add(activeCat.sessionId);
      for (const ancestorId of this.ancestorSessionIds(activeCat)) {
        owners.add(ancestorId);
      }
    }
    return owners;
  }

  private isMainOwnedWithSet(ownerSessionId: string | undefined, mainOwners: ReadonlySet<string>): boolean {
    const owner = ownerSessionId?.trim();
    if (!owner) return true;
    return mainOwners.has(owner);
  }

  /** 判断某事项/watch/草稿是否归属全局主会话（及其历代血缘前任），隔离普通会话按需开启 SuperAgent 派出的事项。 */
  private isMainOwned(ownerSessionId: string | undefined, cat?: CatRecord): boolean {
    const owner = ownerSessionId?.trim();
    if (!owner) return true;
    const mainId = this.host.mainSessionId();
    if (mainId && owner === mainId) return true;
    const activeCat = cat ?? (mainId ? this.store.findCatBySession(mainId, ['active']) : undefined);
    if (activeCat && owner === activeCat.sessionId) return true;
    return this.ancestorSessionIds(activeCat).includes(owner);
  }

  // ---------------------------------------------------------------- 指标

  async collectMetrics(force = false): Promise<CollectedMetrics | undefined> {
    const mainId = this.host.mainSessionId();
    if (!mainId) return undefined;
    const cached = this.metricsCache;
    if (!force && cached && cached.sessionId === mainId && Date.now() - cached.at < METRICS_TTL_MS) return cached.value;
    const cat = await this.ensureCat();
    if (!cat) return undefined;
    const config = this.getConfig();
    const [tasks, compactions, events, recent] = await Promise.all([
      this.runtime.getTasks(mainId),
      this.repos.events.countCompletedCompactions(mainId),
      this.repos.events.countConversationSegments(mainId),
      this.repos.events.listRecent(mainId, 400)
    ]);
    const mainOwners = this.mainOwnerSessionSet(cat);
    const notes = this.store.listTasks().filter(task => this.isMainOwnedWithSet(task.ownerSessionId, mainOwners));
    const metrics: LifecycleMetrics = {
      rounds: countRounds(tasks),
      compactions,
      events,
      ...withContext(latestContextPercent([...recent].sort((left, right) => left.sequence - right.sequence))),
      openNotes: notes.filter(task => task.state !== 'closed').length,
      // 用户亲手取出的便签不算「待整理」：自动折叠不会再收它们，计进来只会让档位永远降不下去。
      closedNotes: notes.filter(task => task.state === 'closed' && !task.archivedAt && !task.restoredAt).length,
      archivedNotes: notes.filter(task => task.archivedAt).length,
      uptimeDays: Math.max(0, (Date.now() - Date.parse(cat.adoptedAt)) / DAY_MS) || 0,
      computedAt: now()
    };
    const ageScore = computeAgeScore(metrics, config);
    const migrated = this.migrateMetricVersion(cat, metrics, config, ageScore);
    const { peak, stage } = advanceAge(migrated.peakAgeScore, ageScore);
    if (peak !== cat.peakAgeScore || stage !== cat.lifeStage || metrics.rounds !== cat.rounds) {
      cat.peakAgeScore = peak;
      cat.lifeStage = stage;
      cat.rounds = metrics.rounds;
      this.store.saveCat(cat);
    }
    const value = { cat, metrics, ageScore };
    this.metricsCache = { sessionId: mainId, at: Date.now(), value };
    return value;
  }

  /**
   * 一次性口径迁移。旧版 events 数的是 ACP 的原始流式行，会把刚接班的小猫直接推到老年；
   * 升级后第一次拿到新指标时，用新口径重算当前猫的 peak/stage，并清掉旧档位记录。
   * 只做一次：之后 peak 仍按单调规则增长。
   */
  private migrateMetricVersion(cat: CatRecord, metrics: LifecycleMetrics, config: LifecycleConfig, ageScore: number): CatRecord {
    const stored = Number(this.store.getSetting(METRIC_VERSION_KEY) ?? 0);
    if (Number.isFinite(stored) && stored >= LIFECYCLE_METRIC_VERSION) return cat;
    cat.peakAgeScore = ageScore;
    cat.lifeStage = lifeStageFor(ageScore);
    cat.rounds = metrics.rounds;
    this.store.saveCat(cat);
    this.invalidateLegacyProposal(cat, metrics, config);
    this.writeAlerts(emptyAlertState(cat.id));
    this.store.setSetting(METRIC_VERSION_KEY, String(LIFECYCLE_METRIC_VERSION));
    this.log.info(`生命周期指标迁移到 v${LIFECYCLE_METRIC_VERSION}：${cat.name} peak=${ageScore} stage=${cat.lifeStage}`);
    return cat;
  }

  /** 旧提议的越线理由若只靠旧 events 口径，新口径下已经不再成立，就直接作废，等下一轮扫描重新判断。 */
  private invalidateLegacyProposal(cat: CatRecord, metrics: LifecycleMetrics, config: LifecycleConfig) {
    const open = this.store.openHandoff();
    if (!open || open.state !== 'proposed' || open.fromCatId !== cat.id || open.trigger !== 'threshold') return;
    const levels = computeLevels(metrics, config);
    if (!open.reasons.some(reason => reason.metric === 'events' && levels.events !== 'handoff')) return;
    if (!this.store.compareAndSetHandoffState(open.id, 'proposed', 'cancelled')) return;
    const fresh = this.store.getHandoff(open.id)!;
    fresh.completedAt = now();
    fresh.error = '指标口径升级：旧的 events 行数口径已废弃，这张交接提议作废';
    fresh.steps = [...fresh.steps, { step: 'recovery', at: now(), ok: true, detail: '指标口径升级，旧提议作废' }];
    this.store.saveHandoff(fresh);
    this.log.info(`已作废旧口径交接提议 ${open.id}`);
  }

  // ---------------------------------------------------------------- 视图

  async overview() {
    const collected = await this.collectMetrics();
    const config = this.getConfig();
    const cat = collected?.cat;
    const levels = collected ? computeLevels(collected.metrics, config) : undefined;
    const open = this.store.openHandoff();
    const predecessor = cat?.predecessorId ? this.store.getCat(cat.predecessorId) : undefined;
    return {
      cat: cat ? { ...cat, stageLabel: stageLabel[cat.lifeStage], ageScore: collected!.ageScore, stageProgress: stageProgress(cat.peakAgeScore) } : null,
      predecessor: predecessor ?? null,
      metrics: collected?.metrics ?? null,
      levels: levels ?? null,
      level: levels ? overallLevel(levels) : 'ok',
      reasons: collected ? reasonsFor(collected.metrics, config, [...lifecycleMetricKeys]) : [],
      config,
      alerts: this.readAlerts(),
      policy: cat ? STAGE_POLICY[cat.lifeStage] : null,
      handoff: open ? this.handoffView(open) : null,
      handoffs: this.store.listHandoffs(10).map(record => this.handoffSummary(record)),
      maintenance: this.runView(this.store.activeMaintenanceRun()),
      maintenanceRuns: this.store.listMaintenanceRuns(10).map(run => this.runView(run)!),
      lineage: this.lineage(),
      ancestorSessionIds: this.ancestorSessionIds(cat)
    };
  }

  /** 整理记录带上它折叠出来的批次（张数、是否已撤销），时间线卡片据此显示「撤销折叠」。 */
  private runView(run: MaintenanceRun | undefined) {
    if (!run) return null;
    const batch = run.archiveBatchId ? this.store.getArchiveBatch(run.archiveBatchId) : undefined;
    return { ...run, batch: batch ? { count: batch.taskIds.length, ...(batch.undoneAt ? { undoneAt: batch.undoneAt } : {}) } : null };
  }

  /** `/api/assistant/state` 里带的轻量版：网页每几秒轮询一次，只用缓存过的指标。 */
  async light() {
    const collected = await this.collectMetrics().catch(() => undefined);
    const cat = collected?.cat;
    const open = this.store.openHandoff();
    const latest = this.store.listHandoffs(1)[0];
    const active = this.store.activeMaintenanceRun();
    const predecessor = cat?.predecessorId ? this.store.getCat(cat.predecessorId) : undefined;
    return {
      cat: cat ? {
        id: cat.id, familyId: cat.familyId, generation: cat.generation, name: cat.name, lifeStage: cat.lifeStage,
        peakAgeScore: cat.peakAgeScore, rounds: cat.rounds, adoptedAt: cat.adoptedAt,
        ...(predecessor ? { predecessor: { name: predecessor.name, generation: predecessor.generation, sessionId: predecessor.sessionId } } : {})
      } : null,
      level: collected ? overallLevel(computeLevels(collected.metrics, this.getConfig())) : 'ok',
      handoff: open ? this.handoffSummary(open) : null,
      lastHandoff: latest && !isHandoffOpen(latest.state) ? this.handoffSummary(latest) : null,
      maintenance: active ? { id: active.id, trigger: active.trigger, createdAt: active.createdAt, reasons: active.reasons } : null,
      ancestorSessionIds: this.ancestorSessionIds(cat)
    };
  }

  /** 进快照：主会话知道自己第几代、几岁、前任是谁。变化很少，基本不占上下文。 */
  async snapshotLine(): Promise<string> {
    const cat = await this.ensureCat();
    if (!cat) return '';
    const predecessor = cat.predecessorId ? this.store.getCat(cat.predecessorId) : undefined;
    const open = this.store.openHandoff();
    return [
      `你的身份：第 ${cat.generation} 代 · ${stageCatLabel[cat.lifeStage]}（${STAGE_POLICY[cat.lifeStage].selfDescription}）`,
      predecessor ? `前任：第 ${predecessor.generation} 代${predecessor.name}（${predecessor.sessionId}，已归档只读）` : '',
      open?.state === 'proposed' ? '用户面前有一张交接提议等确认；确认只能由用户在网页或终端完成' : ''
    ].filter(Boolean).join('；');
  }

  handoffSummary(record: HandoffRecord) {
    return {
      id: record.id, state: record.state, outcome: record.outcome ?? null, trigger: record.trigger, reason: record.reason ?? null,
      reasons: record.reasons, fromSessionId: record.fromSessionId, toSessionId: record.toSessionId ?? null,
      successorName: record.successorName ?? null, successorConfig: record.successorConfig ?? null, error: record.error ?? null,
      createdAt: record.createdAt, confirmedAt: record.confirmedAt ?? null, completedAt: record.completedAt ?? null
    };
  }

  handoffView(record: HandoffRecord) {
    const fromCat = this.store.getCat(record.fromCatId);
    const toCat = record.toCatId ? this.store.getCat(record.toCatId) : undefined;
    return {
      ...this.handoffSummary(record),
      steps: record.steps,
      archiveBatchId: record.archiveBatchId ?? null,
      briefingTaskId: record.briefingTaskId ?? null,
      metrics: record.metrics,
      fromCat: fromCat ?? null,
      toCat: toCat ?? null,
      transfers: this.store.listTransfers(record.id),
      package: record.package ?? null
    };
  }

  // ---------------------------------------------------------------- 自动检测

  /** 30 秒扫描的一部分：先收尾整理轮次、确定性 TTL 折叠超期已关闭便签，再按档位决定要不要整理或提议交接。 */
  async scan(nowMs = Date.now()) {
    if (this.stopped) return;
    await this.checkMaintenanceCompletion();
    if (this.executingHandoffId || this.store.openHandoff() && isHandoffExecuting(this.store.openHandoff()!.state)) return;
    this.foldClosedNotesByTtl(nowMs);
    const mainId = this.host.mainSessionId();
    if (!mainId) return;
    const collected = await this.collectMetrics();
    if (!collected) return;
    const decision = decideLifecycleAction({
      catId: collected.cat.id,
      stage: collected.cat.lifeStage,
      metrics: collected.metrics,
      config: this.getConfig(),
      alerts: this.readAlerts(),
      now: nowMs,
      mainBusy: await this.isMainBusy(mainId),
      maintenanceActive: Boolean(this.store.activeMaintenanceRun()),
      handoffOpen: Boolean(this.store.openHandoff())
    });
    this.writeAlerts(decision.alerts);
    if (decision.action === 'maintenance') {
      await this.runMaintenance({ trigger: 'auto', reasons: decision.reasons }).catch(error => this.log.warn(`自动整理没开起来：${errorMessage(error)}`));
    } else if (decision.action === 'propose_handoff') {
      await this.proposeHandoff({ trigger: 'threshold', reasons: decision.reasons, ...(decision.remind ? { reason: '又过了一阵，老猫还是有点累，再问一次要不要交接' } : {}) })
        .catch(error => this.log.warn(`交接提议没生成：${errorMessage(error)}`));
    }
  }

  /**
   * 独立于整理轮次的确定性 TTL 折叠：不开 LLM 轮次，只折叠已关闭且超过 foldClosedAfterHours 的便签，
   * 尊重用户手动取出的 restoredAt，并按自然日（UTC）合并进同一批次避免批次刷屏。
   */
  foldClosedNotesByTtl(nowMs = Date.now()): ArchiveBatch | undefined {
    const config = this.getConfig();
    if (!config.autoFoldClosedNotes) return undefined;
    return this.archiveNotes({
      closedBeforeHours: config.foldClosedAfterHours,
      source: 'ttl',
      reason: `关闭超过 ${config.foldClosedAfterHours} 小时自动折叠`,
      coalesceDaily: true,
      nowMs
    });
  }

  private async isMainBusy(mainId: string): Promise<boolean> {
    const session = await this.repos.sessions.get(mainId);
    if (!session || BUSY_STATES.has(session.state)) return true;
    const tasks = await this.runtime.getTasks(mainId);
    return tasks.some(task => task.status === 'queued' || task.status === 'running');
  }

  // ---------------------------------------------------------------- 整理轮次

  /**
   * 系统轮次（整理 / 交接说明）进行中时，Agent 发起的派活一律拒绝：
   * 整理轮次只汇总和提建议，绝不能再派出侧边会话，也不能自己再开一轮整理。
   */
  async assertNoSystemRound(from: string | undefined, action: string) {
    const mainId = this.host.mainSessionId();
    if (!from || !mainId || from !== mainId) return;
    const tasks = await this.runtime.getTasks(mainId);
    const running = tasks.find(task => task.status === 'running');
    if (running && SYSTEM_ORIGINS.has(running.origin ?? '')) {
      throw conflict('SYSTEM_ROUND_ACTIVE', `${running.origin === 'maintenance' ? '整理轮次' : '交接说明轮次'}里不能${action}；这一轮只汇总和提建议，派活等用户下一条消息。`);
    }
  }

  async runMaintenance(input: { trigger: 'auto' | 'manual'; reason?: string; reasons?: MetricReason[]; from?: string }): Promise<MaintenanceRun> {
    const mainId = this.host.mainSessionId();
    if (!mainId) throw new RuntimeError('INVALID_ASSISTANT_INPUT', '还没有指定主会话', 400);
    await this.assertNoSystemRound(input.from, '再开一轮整理');
    const active = this.store.activeMaintenanceRun();
    if (active) return active;
    const open = this.store.openHandoff();
    if (open && isHandoffExecuting(open.state)) throw conflict('HANDOFF_IN_PROGRESS', '交接仪式进行中，结束后再整理');
    const collected = await this.collectMetrics(true);
    if (!collected) throw new RuntimeError('INVALID_ASSISTANT_INPUT', '主会话不存在', 400);
    const config = this.getConfig();
    const reasons = input.reasons ?? reasonsFor(collected.metrics, config, [...lifecycleMetricKeys]);
    const mainOwners = this.mainOwnerSessionSet(collected.cat);
    const closedNotes = this.store.listTasks()
      .filter(task => this.isMainOwnedWithSet(task.ownerSessionId, mainOwners) && task.state === 'closed' && !task.archivedAt)
      .map(task => ({ id: task.id, title: taskDisplayTitle(task), ...(task.closedAt ? { closedAt: task.closedAt } : {}), ...(task.outcome ? { outcome: task.outcome } : {}), ...(task.cwd ? { cwd: task.cwd } : {}) }));
    const fileRefs = extractFileRefs(await this.repos.events.listRecent(mainId, 1_000));
    const stamp = now();
    const run: MaintenanceRun = {
      id: makeId('amaint'), trigger: input.trigger, state: 'running',
      ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 300) } : {}),
      reasons, sessionId: mainId, catId: collected.cat.id, createdAt: stamp, updatedAt: stamp
    };
    this.store.saveMaintenanceRun(run);
    // 带 from 的只能是主会话自己（路由已校验）；用户在网页或终端发起时没有 from。
    const requester = input.from ? 'main' : 'user';
    try {
      const task = await this.runtime.dispatch(mainId, maintenanceVisibleText(input.trigger, reasons, requester), 'queue', buildMaintenancePrompt({
        runId: run.id, trigger: input.trigger, requester, ...(run.reason ? { reason: run.reason } : {}), reasons, metrics: collected.metrics,
        catName: collected.cat.name, generation: collected.cat.generation, stage: collected.cat.lifeStage,
        closedNotes, fileRefs, foldClosedAfterHours: config.foldClosedAfterHours
      }), undefined, 'maintenance');
      run.runtimeTaskId = task.id;
      this.store.saveMaintenanceRun(run);
    } catch (error) {
      run.state = 'failed';
      run.error = errorMessage(error);
      run.completedAt = now();
      this.store.saveMaintenanceRun(run);
      throw error;
    }
    if (input.trigger === 'manual') this.writeAlerts(acknowledgeAll(this.readAlerts(), collected.cat.id, collected.metrics, config));
    return run;
  }

  /**
   * 整理轮次结束：取最终回复当摘要，再把关闭够久的便签折叠进归档区（可撤销）。
   * 由主会话的状态事件触发，30 秒扫描兜底；重复调用幂等。
   */
  async checkMaintenanceCompletion(afterRestart = false) {
    const run = this.store.activeMaintenanceRun();
    if (!run) return;
    // 刚落库、dispatch 还没返回任务 id 的那一小段：别把它误判成「没有执行」。
    if (!run.runtimeTaskId && !afterRestart && Date.now() - Date.parse(run.createdAt) < 120_000) return;
    const session = await this.repos.sessions.get(run.sessionId);
    const tasks = await this.runtime.getTasks(run.sessionId);
    const task = run.runtimeTaskId ? tasks.find(item => item.id === run.runtimeTaskId) : undefined;
    if (task && !FINISHED_TASK_STATES.has(task.status) && !(afterRestart && task.status === 'running')) {
      if (session && !session.archivedAt && session.state !== 'stopped' && session.state !== 'failed') return;
    }
    if (task?.status === 'completed') {
      run.state = 'completed';
      run.summary = (task.finalText ?? '').trim().slice(0, 8_000) || undefined;
      const config = this.getConfig();
      const batch = this.archiveNotes({
        closedBeforeHours: config.foldClosedAfterHours, source: 'maintenance', runId: run.id,
        reason: `整理轮次 ${run.id} 自动折叠`
      });
      if (batch) run.archiveBatchId = batch.id;
    } else {
      run.state = task?.status === 'interrupted' || afterRestart ? 'interrupted' : 'failed';
      run.error = task ? `整理轮次${task.status === 'interrupted' ? '被打断' : task.status === 'cancelled' ? '被取消' : '失败'}` : '整理轮次没有执行（主会话已不可用或 daemon 重启）';
    }
    run.completedAt = now();
    this.store.saveMaintenanceRun(run);
    this.metricsCache = undefined;
  }

  latestLetter(catId: string): { runId: string; createdAt: string; summary: string } | undefined {
    const run = this.store.listMaintenanceRuns(50).find(item => item.catId === catId && item.state === 'completed' && item.summary);
    return run ? { runId: run.id, createdAt: run.completedAt ?? run.createdAt, summary: run.summary! } : undefined;
  }

  // ---------------------------------------------------------------- 归档区

  /** 只折叠已关闭的便签；返回本次的批次，没有可折叠的返回 undefined。 */
  archiveNotes(input: {
    taskIds?: string[];
    closedBeforeHours?: number;
    reason?: string;
    source: ArchiveSource;
    runId?: string;
    handoffId?: string;
    batchId?: string;
    coalesceDaily?: boolean;
    nowMs?: number;
  }): ArchiveBatch | undefined {
    const all = this.store.listTasks();
    if (input.taskIds?.length) {
      const missing = input.taskIds.filter(id => !all.some(task => task.id === id));
      if (missing.length) throw new RuntimeError('TASK_NOT_FOUND', `事项不存在：${missing.join(', ')}`, 404);
      const open = all.filter(task => input.taskIds!.includes(task.id) && task.state !== 'closed');
      if (open.length) throw new RuntimeError('INVALID_ASSISTANT_INPUT', `只能归档已关闭的便签；还没关闭：${open.map(task => task.id).join(', ')}`, 400);
    }
    const currentMs = input.nowMs ?? Date.now();
    const stamp = new Date(currentMs).toISOString();
    const cutoff = input.closedBeforeHours === undefined ? undefined : currentMs - input.closedBeforeHours * 3_600_000;
    // 撤销要算数：用户取出过的便签，整理轮次、交接与 TTL 都不再自动折叠；用户自己 notes archive 时照常折叠。
    const automatic = input.source !== 'manual';
    const mainOwners = automatic && !input.taskIds?.length ? this.mainOwnerSessionSet() : undefined;
    const candidates = all.filter(task => {
      if (task.state !== 'closed' || task.archivedAt) return false;
      if (mainOwners && !this.isMainOwnedWithSet(task.ownerSessionId, mainOwners)) return false;
      if (automatic && task.restoredAt) return false;
      if (input.taskIds?.length && !input.taskIds.includes(task.id)) return false;
      if (cutoff === undefined) return true;
      const closedTs = Date.parse(task.closedAt ?? task.updatedAt);
      return Number.isFinite(closedTs) && closedTs <= cutoff;
    });
    if (!candidates.length) return undefined;

    const dayKey = stamp.slice(0, 10);
    const existingBatch = input.coalesceDaily && !input.batchId
      ? this.store.listArchiveBatches(50).find(batch =>
        batch.source === input.source && !batch.undoneAt && batch.createdAt.slice(0, 10) === dayKey
      )
      : undefined;

    const batch: ArchiveBatch = existingBatch
      ? {
          ...existingBatch,
          ...(input.reason?.trim() && !existingBatch.reason ? { reason: input.reason.trim().slice(0, 300) } : {}),
          taskIds: [...existingBatch.taskIds]
        }
      : {
          id: input.batchId ?? makeId('aarch'),
          source: input.source,
          ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 300) } : {}),
          ...(input.handoffId ? { handoffId: input.handoffId } : {}),
          ...(input.runId ? { runId: input.runId } : {}),
          taskIds: [],
          createdAt: stamp
        };

    let newlyArchived: string[] = [];
    this.store.transaction(() => {
      newlyArchived = this.store.archiveTasks(candidates.map(task => task.id), batch.id, stamp);
      if (newlyArchived.length) {
        batch.taskIds = [...new Set([...batch.taskIds, ...newlyArchived])];
        this.store.saveArchiveBatch(batch);
      }
    });
    if (!newlyArchived.length) return undefined;
    this.metricsCache = undefined;
    this.host.onTasksArchiveChanged?.(newlyArchived);
    return batch;
  }

  /**
   * 从归档区取出。by=user（默认）记下 restoredAt：之后的自动折叠不再收这些便签；
   * by=system 是交接回滚把便签放回原处，不代表用户的意思。
   */
  unarchiveNotes(input: { batchId?: string; taskIds?: string[] }, by: 'user' | 'system' = 'user'): { restored: string[]; batch?: ArchiveBatch } {
    const restoredAt = by === 'user' ? now() : undefined;
    if (input.batchId) {
      const batch = this.store.getArchiveBatch(input.batchId);
      if (!batch) throw new RuntimeError('ARCHIVE_BATCH_NOT_FOUND', `归档批次不存在：${input.batchId}`, 404);
      const restored = this.store.transaction(() => {
        const ids = this.store.unarchiveTasks(batch.taskIds, restoredAt);
        batch.undoneAt = batch.undoneAt ?? now();
        this.store.saveArchiveBatch(batch);
        return ids;
      });
      this.metricsCache = undefined;
      if (restored.length) this.host.onTasksArchiveChanged?.(restored);
      return { restored, batch };
    }
    if (!input.taskIds?.length) throw new RuntimeError('INVALID_ASSISTANT_INPUT', 'batchId 或 taskIds 至少给一个', 400);
    const restored = this.store.unarchiveTasks(input.taskIds, restoredAt);
    this.metricsCache = undefined;
    if (restored.length) this.host.onTasksArchiveChanged?.(restored);
    return { restored };
  }

  archiveView() {
    const tasks = this.store.listTasks().filter(task => task.archivedAt);
    return { batches: this.store.listArchiveBatches(), tasks };
  }

  // ---------------------------------------------------------------- 交接仪式

  getHandoff(id: string) {
    const record = this.store.getHandoff(id);
    if (!record) throw new RuntimeError('HANDOFF_NOT_FOUND', `交接不存在：${id}`, 404);
    return this.handoffView(record);
  }

  listHandoffs() { return this.store.listHandoffs(50).map(record => this.handoffSummary(record)); }

  /**
   * 解析并校验接班配置：不传覆盖时逐字段继承旧会话；传了就查 Agent 目录和模型/思考深度。
   * 错误统一成 400，方便网页在发起前就提示，而不是等到 spawning 才回滚。
   */
  private async resolveSuccessor(fromSession: Session, overrides?: HandoffSuccessorConfig): Promise<HandoffSuccessorConfig> {
    const from = {
      agentId: fromSession.agentId,
      ...(fromSession.model ? { model: fromSession.model } : {}),
      ...(fromSession.reasoningEffort ? { reasoningEffort: fromSession.reasoningEffort } : {}),
      ...(fromSession.cwd ? { cwd: fromSession.cwd } : {})
    };
    const validatedCwd = overrides?.cwd !== undefined
      ? (overrides.cwd.trim() ? validateCwd(overrides.cwd) : '')
      : undefined;
    const normalizedOverrides: HandoffSuccessorConfig | undefined = overrides
      ? {
          ...(overrides.agentId !== undefined ? { agentId: overrides.agentId } : {}),
          ...(overrides.model !== undefined ? { model: overrides.model } : {}),
          ...(overrides.reasoningEffort !== undefined ? { reasoningEffort: overrides.reasoningEffort } : {}),
          ...(validatedCwd !== undefined ? { cwd: validatedCwd } : {})
        }
      : undefined;
    const hasModelOverride = normalizedOverrides && (
      normalizedOverrides.agentId !== undefined
      || normalizedOverrides.model !== undefined
      || normalizedOverrides.reasoningEffort !== undefined
    );
    try {
      if (!hasModelOverride) {
        return resolveHandoffSuccessorConfig({
          from,
          ...(normalizedOverrides ? { overrides: normalizedOverrides } : {}),
          catalog: []
        });
      }
      const agentId = normalizedOverrides.agentId?.trim() || fromSession.agentId;
      const option = await this.host.agentCatalog(agentId);
      if (!option) throw new Error(`Agent 不存在：${agentId}`);
      return resolveHandoffSuccessorConfig({ from, overrides: normalizedOverrides, catalog: [option] });
    } catch (error) {
      throw new RuntimeError('INVALID_HANDOFF_CONFIG', errorMessage(error), 400);
    }
  }

  private successorOverrides(input: { agentId?: string; model?: string; reasoningEffort?: string; cwd?: string }): HandoffSuccessorConfig | undefined {
    if (input.agentId === undefined && input.model === undefined && input.reasoningEffort === undefined && input.cwd === undefined) return undefined;
    return {
      ...(input.agentId !== undefined ? { agentId: input.agentId.trim() } : {}),
      ...(input.model !== undefined ? { model: input.model.trim() } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort.trim() } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd.trim() } : {})
    };
  }

  /** 提议交接。同一时刻只有一单：已有未结束的直接返回它（幂等）。 */
  async proposeHandoff(input: {
    trigger: HandoffTrigger; reason?: string; name?: string; reasons?: MetricReason[];
    agentId?: string; model?: string; reasoningEffort?: string; cwd?: string;
  }): Promise<HandoffRecord> {
    const open = this.store.openHandoff();
    if (open) return open;
    const mainId = this.host.mainSessionId();
    if (!mainId) throw new RuntimeError('INVALID_ASSISTANT_INPUT', '还没有指定主会话', 400);
    const collected = await this.collectMetrics(true);
    if (!collected) throw new RuntimeError('INVALID_ASSISTANT_INPUT', '主会话不存在', 400);
    const fromSession = await this.repos.sessions.get(mainId);
    if (!fromSession) throw new RuntimeError('INVALID_ASSISTANT_INPUT', '主会话不存在', 400);
    const config = this.getConfig();
    const name = input.name === undefined ? undefined : this.host.normalizeName(input.name);
    const overrides = this.successorOverrides(input);
    // 没改配置就不落 successorConfig：确认时再按旧会话当时的值逐项继承，保持加选择器前的行为。
    const successorConfig = overrides ? await this.resolveSuccessor(fromSession, overrides) : undefined;
    const stamp = now();
    const record: HandoffRecord = {
      id: makeId('ahand'), state: 'proposed', trigger: input.trigger,
      ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 300) } : {}),
      fromCatId: collected.cat.id, fromSessionId: mainId,
      successorName: name ?? collected.cat.name,
      ...(successorConfig ? { successorConfig } : {}),
      metrics: collected.metrics,
      reasons: input.reasons ?? reasonsFor(collected.metrics, config, [...lifecycleMetricKeys]).filter(reason => reason.level === 'handoff'),
      steps: [], createdAt: stamp, updatedAt: stamp
    };
    this.store.saveHandoff(record);
    if (input.trigger === 'threshold') this.writeAlerts({ ...this.readAlerts(), lastProposalAt: stamp });
    return record;
  }

  /** 婉拒提议（「再陪我一阵」）。资深/老年猫过一阵会再问一次。 */
  cancelHandoff(id: string) {
    const record = this.store.getHandoff(id);
    if (!record) throw new RuntimeError('HANDOFF_NOT_FOUND', `交接不存在：${id}`, 404);
    if (record.state === 'cancelled') return this.handoffView(record);
    if (record.state !== 'proposed') throw conflict('HANDOFF_NOT_CANCELLABLE', record.state === 'done' ? '交接已经完成，不能取消' : '交接已经开始执行，不能取消；失败会自动回滚');
    if (!this.store.compareAndSetHandoffState(id, 'proposed', 'cancelled')) return this.getHandoff(id);
    const fresh = this.store.getHandoff(id)!;
    fresh.completedAt = now();
    this.store.saveHandoff(fresh);
    this.writeAlerts({ ...this.readAlerts(), lastDismissedAt: now() });
    return this.handoffView(fresh);
  }

  /**
   * 用户确认后开始执行。仪式在后台跑（新建会话可能要十几秒），立即返回当前进度；
   * 网页和 CLI 轮询 `GET /handoff/:id` 看步骤。重复确认只返回进度，不会执行两次。
   */
  async confirmHandoff(id: string, input: { name?: string; agentId?: string; model?: string; reasoningEffort?: string; cwd?: string } = {}) {
    const record = this.store.getHandoff(id);
    if (!record) throw new RuntimeError('HANDOFF_NOT_FOUND', `交接不存在：${id}`, 404);
    if (record.state !== 'proposed') {
      if (record.state === 'cancelled') throw conflict('HANDOFF_CANCELLED', '这张交接提议已经取消了，重新发起一次吧');
      return this.handoffView(record);
    }
    const mainId = this.host.mainSessionId();
    if (mainId !== record.fromSessionId) {
      if (this.store.compareAndSetHandoffState(id, 'proposed', 'cancelled')) this.appendStep(id, { step: 'recovery', at: now(), ok: false, detail: '主会话已经换了，这张提议作废' });
      throw conflict('HANDOFF_STALE', '主会话已经换了，这张交接提议作废了');
    }
    if (await this.isMainBusy(mainId)) throw conflict('MAIN_BUSY', '主会话正在忙（这一轮还没结束或有排队消息），等它停下来再交接');
    const fromSession = await this.repos.sessions.get(mainId);
    if (!fromSession) throw conflict('HANDOFF_STALE', '旧主会话不存在，这张交接提议作废了');
    const overrides = this.successorOverrides(input);
    const base = record.successorConfig ?? {
      agentId: fromSession.agentId,
      ...(fromSession.model ? { model: fromSession.model } : {}),
      ...(fromSession.reasoningEffort ? { reasoningEffort: fromSession.reasoningEffort } : {})
    } as HandoffSuccessorConfig;
    const effectiveOverrides: HandoffSuccessorConfig | undefined = overrides
      ? {
          ...overrides,
          ...(overrides.cwd === undefined && base.cwd ? { cwd: base.cwd } : {})
        }
      : (base.cwd ? { cwd: base.cwd } : undefined);
    const successorConfig = await this.resolveSuccessor(
      { ...fromSession, agentId: base.agentId ?? fromSession.agentId, ...(base.model ? { model: base.model } : {}), ...(base.reasoningEffort ? { reasoningEffort: base.reasoningEffort } : {}), ...(base.cwd ? { cwd: base.cwd } : {}) },
      effectiveOverrides
    );
    const name = input.name === undefined ? undefined : this.host.normalizeName(input.name);
    if (!this.store.compareAndSetHandoffState(id, 'proposed', 'confirmed')) return this.getHandoff(id);
    const confirmed = this.store.getHandoff(id)!;
    confirmed.confirmedAt = now();
    if (name) confirmed.successorName = name;
    confirmed.successorConfig = successorConfig;
    this.store.saveHandoff(confirmed);
    this.executingHandoffId = id;
    this.execution = this.executeHandoff(id)
      .catch(error => this.log.warn(`交接执行异常：${errorMessage(error)}`))
      .finally(() => { this.executingHandoffId = undefined; this.metricsCache = undefined; });
    return this.getHandoff(id);
  }

  private appendStep(id: string, step: HandoffStepRecord) {
    const record = this.store.getHandoff(id);
    if (!record) return;
    record.steps = [...record.steps, step];
    this.store.saveHandoff(record);
  }

  private advance(id: string, step: HandoffStep, mutate?: (record: HandoffRecord) => void) {
    const record = this.store.getHandoff(id)!;
    assertTransition(record.state, step);
    record.state = step;
    mutate?.(record);
    this.store.saveHandoff(record);
    return record;
  }

  private markStep(id: string, step: HandoffStep, detail?: string) {
    this.appendStep(id, { step, at: now(), ok: true, ...(detail ? { detail } : {}) });
  }

  private async executeHandoff(id: string) {
    let current: HandoffStep = 'packing';
    let committed = false;
    try {
      // ---- packing：交接包是纯数据，先落库，后面每一步都按它走
      const record = this.advance(id, 'packing');
      const fromCat = this.store.getCat(record.fromCatId);
      const fromSession = await this.repos.sessions.get(record.fromSessionId);
      if (!fromCat || !fromSession) throw new Error('旧主会话或它的血缘记录不存在');
      if (fromSession.archivedAt) throw new Error('旧主会话已经归档了');
      const collected = await this.collectMetrics(true);
      const metrics = collected?.metrics ?? record.metrics as LifecycleMetrics;
      const notes = this.store.listTasks().filter(task => this.isMainOwned(task.ownerSessionId, fromCat));
      const mainWatches = this.store.listWatches().filter(watch => this.isMainOwned(watch.ownerSessionId, fromCat));
      const mainDrafts = this.store.listDrafts().filter(draft => !draft.createdBy || this.isMainOwned(draft.createdBy, fromCat));
      const closedCount = notes.filter(task => task.state === 'closed' && !task.archivedAt).length;
      const batchId = makeId('aarch');
      const runtimeTasks = await this.runtime.getTasks(fromSession.id);
      const fileRefs = extractFileRefs(await this.repos.events.listRecent(fromSession.id, 1_000));
      const successorName = record.successorName ?? fromCat.name;
      const ancestors = this.store.listCats()
        .filter(cat => cat.familyId === fromCat.familyId && cat.generation < fromCat.generation)
        .sort((left, right) => left.generation - right.generation)
        .map(cat => ({ generation: cat.generation, name: cat.name, sessionId: cat.sessionId }));
      const letter = this.latestLetter(fromCat.id);
      const pkg = buildHandoffPackage({
        handoffId: id, createdAt: now(), trigger: record.trigger, ...(record.reason ? { reason: record.reason } : {}),
        predecessor: {
          catId: fromCat.id, familyId: fromCat.familyId, generation: fromCat.generation, sessionId: fromSession.id, name: fromCat.name,
          adoptedAt: fromCat.adoptedAt, lifeStage: collected?.cat.lifeStage ?? fromCat.lifeStage, agentId: fromSession.agentId,
          ...(fromSession.model ? { model: fromSession.model } : {}),
          ...(fromSession.reasoningEffort ? { reasoningEffort: fromSession.reasoningEffort } : {}),
          cwd: fromSession.cwd
        },
        successorName, metrics, ...(letter ? { letter } : {}),
        tasks: runtimeTasks, openTasks: notes, watches: mainWatches, drafts: mainDrafts, fileRefs,
        closedNotes: { archived: closedCount, ...(closedCount ? { batchId } : {}) }, ancestors
      });
      this.store.saveHandoff({ ...this.store.getHandoff(id)!, package: pkg, metrics });
      this.markStep(id, 'packing', `交接包：${pkg.openTasks.length} 件事项、${pkg.watches.length} 个 watch、${pkg.pendingDrafts.length} 份草稿`);

      // ---- spawning：用确认时的接班配置（没改就是继承）新建会话；允许显式切到中性目录（如 ~）
      current = 'spawning';
      this.advance(id, 'spawning');
      const target = record.successorConfig ?? {
        agentId: fromSession.agentId,
        ...(fromSession.model ? { model: fromSession.model } : {}),
        ...(fromSession.reasoningEffort ? { reasoningEffort: fromSession.reasoningEffort } : {})
      };
      const targetCwd = target.cwd ? validateCwd(target.cwd) : fromSession.cwd;
      const session = await this.runtime.start({
        agentId: target.agentId!, cwd: targetCwd,
        ...(target.model ? { model: target.model } : {}),
        ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
        source: 'assistant-main', systemPrompt: this.host.mainSystemPrompt()
      });
      this.store.saveHandoff({ ...this.store.getHandoff(id)!, toSessionId: session.id });
      await this.host.nameSession(session.id, successorName);
      this.markStep(id, 'spawning', `新主会话 ${session.id}`);

      // ---- transferring：便签与飞书托管群交接，每条单独记账；已关闭的折叠进归档区
      current = 'transferring';
      this.advance(id, 'transferring');
      await this.transferItems(id, fromCat, fromSession.id, session.id);
      const batch = closedCount ? this.archiveNotes({ source: 'handoff', handoffId: id, batchId, reason: `交接 ${id}：已完成便签折叠进归档区` }) : undefined;
      if (batch) this.store.saveHandoff({ ...this.store.getHandoff(id)!, archiveBatchId: batch.id });
      const transfers = this.store.listTransfers(id);
      this.markStep(id, 'transferring', `转交 ${transfers.length} 条，归档 ${batch?.taskIds.length ?? 0} 张已完成便签`);

      // ---- switching：主会话指针换成新猫，新猫从幼猫开始
      current = 'switching';
      this.advance(id, 'switching');
      const stamp = now();
      const newCat: CatRecord = {
        id: makeId('acat'), familyId: fromCat.familyId, generation: fromCat.generation + 1, sessionId: session.id, name: successorName,
        agentId: session.agentId, ...(session.model ? { model: session.model } : {}),
        ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}), cwd: session.cwd,
        state: 'active', lifeStage: 'kitten', peakAgeScore: 0, rounds: 0, adoptedAt: stamp,
        predecessorId: fromCat.id, handoffId: id, createdAt: stamp, updatedAt: stamp
      };
      this.store.saveCat(newCat);
      this.store.saveHandoff({ ...this.store.getHandoff(id)!, toCatId: newCat.id });
      await this.host.switchMainPointer(session.id);
      this.host.saveCompanionProfile({ name: successorName, adoptedAt: stamp });
      this.writeAlerts(emptyAlertState(newCat.id));
      this.metricsCache = undefined;
      this.markStep(id, 'switching', `第 ${newCat.generation} 代${successorName}接班`);

      // ---- retiring（提交点）：先把旧猫的记录写好，最后一个动作才是归档旧会话
      current = 'retiring';
      this.advance(id, 'retiring');
      const retired = this.store.getCat(fromCat.id)!;
      retired.state = 'retired';
      retired.retiredAt = now();
      retired.retiredReason = record.reason ?? (record.trigger === 'threshold' ? '指标到了交接档' : '用户发起交接');
      retired.successorId = newCat.id;
      retired.handoffId = id;
      retired.rounds = metrics.rounds;
      if (collected) { retired.lifeStage = collected.cat.lifeStage; retired.peakAgeScore = collected.cat.peakAgeScore; }
      this.store.saveCat(retired);
      try { await this.host.onMainSessionHandoff?.(fromSession.id, session.id); }
      catch (error) { this.log.warn(`主会话交接迁移定时任务失败：${errorMessage(error)}`); }
      await this.runtime.archive(fromSession.id);
      committed = true;
      this.markStep(id, 'retiring', `旧主会话 ${fromSession.id} 已归档（只读，记录全部保留）`);
    } catch (error) {
      try { this.appendStep(id, { step: current, at: now(), ok: false, detail: errorMessage(error) }); } catch { /* 记账失败不影响回滚 */ }
      // 旧会话已经归档就过了提交点：不能再把指针改回一个只读会话，继续发交接说明。
      if (!committed) { await this.rollbackHandoff(id, `${current} 失败：${errorMessage(error)}`); return; }
    }
    await this.deliverBriefing(id);
  }

  private async transferItems(id: string, fromCat: CatRecord, fromSessionId: string, toSessionId: string) {
    const watches = this.store.listWatches().filter(watch => this.isMainOwned(watch.ownerSessionId, fromCat));
    const sessions = new Map<string, { archivedAt?: string; state: string } | undefined>();
    const tasks = this.store.listTasks().filter(task => this.isMainOwned(task.ownerSessionId, fromCat));
    const drafts = this.store.listDrafts().filter(draft => !draft.createdBy || this.isMainOwned(draft.createdBy, fromCat));
    for (const task of tasks) {
      if (!task.sessionId || task.state === 'closed' || sessions.has(task.sessionId)) continue;
      const session = await this.repos.sessions.get(task.sessionId);
      sessions.set(task.sessionId, session ? { ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}), state: session.state } : undefined);
    }
    const plan = planTransfers({ tasks, watches, drafts, sessions });
    for (const item of plan) {
      const existing = this.store.getTransfer(id, item.kind, item.itemId);
      if (existing && existing.status !== 'failed' && existing.status !== 'reverted') continue;
      const stamp = now();
      const record: TransferRecord = {
        id: existing?.id ?? makeId('atransfer'), handoffId: id, kind: item.kind, itemId: item.itemId, title: item.title,
        status: item.status, detail: item.detail, createdAt: existing?.createdAt ?? stamp, updatedAt: stamp
      };
      try {
        if (item.kind === 'task') {
          const task = this.store.getTask(item.itemId);
          if (!task) throw new Error('事项已被删除');
          record.previous = { ownerSessionId: existing?.previous?.ownerSessionId ?? task.ownerSessionId ?? fromSessionId };
          if (!this.store.setTaskOwner(task.id, toSessionId)) throw new Error('事项已被删除');
        } else if (item.kind === 'watch') {
          const watch = this.store.getWatch(item.itemId);
          if (!watch) throw new Error('watch 已被删除');
          record.previous = { ownerSessionId: existing?.previous?.ownerSessionId ?? watch.ownerSessionId };
          if (!this.store.setWatchOwner(watch.id, toSessionId)) throw new Error('watch 已被删除');
        }
      } catch (error) {
        record.status = 'failed';
        record.detail = `转交失败：${errorMessage(error)}`;
      }
      this.store.saveTransfer(record);
    }

    // 迁移飞书托管群绑定与会话级同步覆写（Write-Ahead 记账 + 单事务原子写库 + 刷新内存缓存）。
    // 任意一步持久化失败都直接抛出，交由外层回滚机制在提交点前整体回滚，杜绝「交接成功但群绑定落空」。
    const ancestorIds = this.ancestorSessionIds(fromCat);
    const handoverPlan = await planHandoverBindingMigrations({
      mappings: this.repos.channelMappings,
      configs: this.repos.config,
      fromSessionId,
      toSessionId,
      sourceSessionIds: ancestorIds
    });
    if (handoverPlan.bindings.length || handoverPlan.turnSyncMigration) {
      const plannedRecords: TransferRecord[] = [];
      for (let index = 0; index < handoverPlan.bindings.length; index++) {
        const binding = handoverPlan.bindings[index]!;
        const existing = this.store.getTransfer(id, 'lark_handover', binding.previousMapping.id);
        if (existing && existing.status !== 'failed' && existing.status !== 'reverted') continue;
        const stamp = now();
        const previousData: Record<string, unknown> = {
          mapping: existing?.previous?.mapping ?? binding.previousMapping,
          appId: binding.appId,
          chatId: binding.chatId,
          fromSessionId: binding.fromSessionId,
          toSessionId: binding.toSessionId,
          ...(index === 0 && handoverPlan.turnSyncMigration ? {
            turnSyncRevert: {
              toSessionId,
              ...(handoverPlan.turnSyncMigration.previousTargetMapping
                ? { previousTargetMapping: handoverPlan.turnSyncMigration.previousTargetMapping }
                : {})
            }
          } : {})
        };
        const record: TransferRecord = {
          id: existing?.id ?? makeId('atransfer'),
          handoffId: id,
          kind: 'lark_handover',
          itemId: binding.previousMapping.id,
          title: binding.name ?? binding.chatId,
          status: 'transferred',
          detail: '飞书托管群绑定、入站路由与全轮次同步策略已转交给新猫',
          previous: previousData,
          createdAt: existing?.createdAt ?? stamp,
          updatedAt: stamp
        };
        this.store.saveTransfer(record);
        plannedRecords.push(record);
      }

      if (!handoverPlan.bindings.length && handoverPlan.turnSyncMigration) {
        const itemId = handoverPlan.turnSyncMigration.nextMapping.id;
        const existing = this.store.getTransfer(id, 'lark_handover', itemId);
        if (!existing || existing.status === 'failed' || existing.status === 'reverted') {
          const stamp = now();
          const record: TransferRecord = {
            id: existing?.id ?? makeId('atransfer'),
            handoffId: id,
            kind: 'lark_handover',
            itemId,
            title: '飞书同步策略覆写',
            status: 'transferred',
            detail: '会话级飞书同步覆写已继承给新猫',
            previous: {
              fromSessionId: handoverPlan.turnSyncMigration.fromSessionId,
              toSessionId,
              turnSyncRevert: {
                toSessionId,
                ...(handoverPlan.turnSyncMigration.previousTargetMapping
                  ? { previousTargetMapping: handoverPlan.turnSyncMigration.previousTargetMapping }
                  : {})
              }
            },
            createdAt: existing?.createdAt ?? stamp,
            updatedAt: stamp
          };
          this.store.saveTransfer(record);
          plannedRecords.push(record);
        }
      }

      if (plannedRecords.length) {
        try {
          await applyHandoverBindingMigrations(this.repos.channelMappings, handoverPlan);
        } catch (error) {
          for (const rec of plannedRecords) {
            rec.status = 'failed';
            rec.detail = `飞书托管群迁移失败：${errorMessage(error)}`;
            this.store.saveTransfer(rec);
          }
          throw new Error(`迁移飞书托管群绑定失败：${errorMessage(error)}`);
        }
        if (handoverPlan.bindings.length) {
          try {
            await this.host.onHandoverBindingsChanged?.({
              fromSessionIds: [...new Set([fromSessionId, ...handoverPlan.bindings.map(item => item.fromSessionId)])],
              toSessionId,
              chatIds: handoverPlan.bindings.map(item => item.chatId)
            });
          } catch (error) {
            this.log.warn(`交接后刷新飞书托管群内存缓存失败（入站消息仍会自动按库解析）：${errorMessage(error)}`);
          }
        }
      }
    }
  }

  /** 交接说明轮次：`origin=handoff`，不是用户消息，也不会触发派活。 */
  private async deliverBriefing(id: string) {
    const record = this.store.getHandoff(id);
    if (!record?.toSessionId || !record.package) { this.finishHandoff(id, false, '没有交接包或新主会话，交接说明没发出去'); return; }
    try {
      this.advance(id, 'briefing');
      const task = await this.runtime.dispatch(record.toSessionId, handoffVisibleText(record.package), 'queue', renderHandoffBriefing(record.package), undefined, 'handoff');
      this.store.saveHandoff({ ...this.store.getHandoff(id)!, briefingTaskId: task.id });
      this.markStep(id, 'briefing', `交接说明已送达新主会话（${task.id}）`);
      this.finishHandoff(id, true);
    } catch (error) {
      this.appendStep(id, { step: 'briefing', at: now(), ok: false, detail: errorMessage(error) });
      this.finishHandoff(id, false, `交接说明没送达：${errorMessage(error)}。可用 agent-dock main handoff resend ${id} 重发`);
    }
  }

  private finishHandoff(id: string, briefingDelivered: boolean, error?: string) {
    const record = this.store.getHandoff(id);
    if (!record) return;
    if (record.state !== 'briefing' && record.state !== 'retiring' && record.state !== 'done') return;
    record.state = 'done';
    record.outcome = handoffOutcome(this.store.listTransfers(id), briefingDelivered);
    record.completedAt = record.completedAt ?? now();
    if (error) record.error = error;
    else delete record.error;
    this.store.saveHandoff(record);
  }

  /** 交接已完成但交接说明没送达时重发；已送达的不会重复发。 */
  async resendBriefing(id: string) {
    const record = this.store.getHandoff(id);
    if (!record) throw new RuntimeError('HANDOFF_NOT_FOUND', `交接不存在：${id}`, 404);
    if (record.state !== 'done' || !record.toSessionId || !record.package) throw conflict('HANDOFF_NOT_RESENDABLE', '只有已完成的交接可以重发交接说明');
    if (record.briefingTaskId) return this.handoffView(record);
    const task = await this.runtime.dispatch(record.toSessionId, handoffVisibleText(record.package), 'queue', renderHandoffBriefing(record.package), undefined, 'handoff');
    const fresh = this.store.getHandoff(id)!;
    fresh.briefingTaskId = task.id;
    fresh.steps = [...fresh.steps, { step: 'briefing', at: now(), ok: true, detail: `重发交接说明（${task.id}）` }];
    fresh.outcome = handoffOutcome(this.store.listTransfers(id), true);
    delete fresh.error;
    this.store.saveHandoff(fresh);
    return this.handoffView(fresh);
  }

  /**
   * 回滚：旧主会话在提交点之前从不归档，所以只需要把指针改回、transfer 复原、
   * 归档批次撤销、新会话归档留档。每一步单独兜底，任何一步失败都不影响其余步骤。
   */
  private async rollbackHandoff(id: string, reason: string) {
    const record = this.store.getHandoff(id);
    if (!record || record.state === 'rolled_back') return;
    if (record.state !== 'rolling_back') {
      record.state = 'rolling_back';
      record.error = reason;
      this.store.saveHandoff(record);
    }
    const problems: string[] = [];
    const attempt = async (label: string, work: () => unknown) => {
      try { await work(); } catch (error) { problems.push(`${label}：${errorMessage(error)}`); }
    };
    const fromCat = this.store.getCat(record.fromCatId);
    await attempt('主会话指针', async () => {
      if (this.host.mainSessionId() !== record.fromSessionId) await this.host.switchMainPointer(record.fromSessionId);
      if (fromCat) this.host.saveCompanionProfile({ name: fromCat.name, adoptedAt: fromCat.adoptedAt });
    });
    await attempt('血缘', () => {
      if (record.toCatId) {
        const cat = this.store.getCat(record.toCatId);
        if (cat && cat.state === 'active') { cat.state = 'aborted'; cat.retiredAt = now(); cat.retiredReason = '交接回滚'; this.store.saveCat(cat); }
      }
      if (fromCat && fromCat.state !== 'active') {
        fromCat.state = 'active';
        delete fromCat.retiredAt; delete fromCat.retiredReason; delete fromCat.successorId; delete fromCat.handoffId;
        this.store.saveCat(fromCat);
      }
      // 档位记录在换指针时已经切给新猫了：切回旧猫，并按交接时的指标记账，
      // 免得回滚完立刻又冒出一张一模一样的提议。
      if (fromCat && this.readAlerts().catId !== fromCat.id) {
        this.writeAlerts(acknowledgeAll(emptyAlertState(fromCat.id), fromCat.id, record.metrics as LifecycleMetrics, this.getConfig()));
      }
    });
    await attempt('便签交接', async () => {
      const transfers = this.store.listTransfers(id);
      const handoverTransfers: TransferRecord[] = [];
      const handoverToRestore: ChannelMapping[] = [];
      let revertTurnSync: { toSessionId: string; previousTargetMapping?: ChannelMapping } | undefined;
      const revertedChatsByTarget = new Map<string, { fromSessionIds: Set<string>; chatIds: Set<string> }>();

      for (const transfer of transfers) {
        if (transfer.status === 'reverted') continue;
        if (transfer.kind === 'lark_handover') {
          handoverTransfers.push(transfer);
          const prevMapping = transfer.previous?.mapping as ChannelMapping | undefined;
          if (
            prevMapping
            && typeof prevMapping.id === 'string'
            && typeof prevMapping.channel === 'string'
            && typeof prevMapping.externalId === 'string'
            && typeof prevMapping.sessionId === 'string'
          ) {
            handoverToRestore.push(prevMapping);
            const bucket = revertedChatsByTarget.get(prevMapping.sessionId) ?? { fromSessionIds: new Set<string>(), chatIds: new Set<string>() };
            if (typeof transfer.previous?.toSessionId === 'string') bucket.fromSessionIds.add(transfer.previous.toSessionId);
            if (record.toSessionId) bucket.fromSessionIds.add(record.toSessionId);
            bucket.chatIds.add(prevMapping.externalId);
            revertedChatsByTarget.set(prevMapping.sessionId, bucket);
          }
          const turnSyncRevert = transfer.previous?.turnSyncRevert as { toSessionId?: string; previousTargetMapping?: ChannelMapping } | undefined;
          if (turnSyncRevert?.toSessionId) {
            revertTurnSync = {
              toSessionId: turnSyncRevert.toSessionId,
              ...(turnSyncRevert.previousTargetMapping ? { previousTargetMapping: turnSyncRevert.previousTargetMapping } : {})
            };
          }
          continue;
        }
        if (transfer.kind === 'task' && typeof transfer.previous?.ownerSessionId === 'string') {
          this.store.setTaskOwner(transfer.itemId, transfer.previous.ownerSessionId);
        } else if (transfer.kind === 'watch' && typeof transfer.previous?.ownerSessionId === 'string') {
          this.store.setWatchOwner(transfer.itemId, transfer.previous.ownerSessionId);
        }
        transfer.status = 'reverted';
        transfer.detail = `已回滚${transfer.detail ? `（原：${transfer.detail}）` : ''}`;
        this.store.saveTransfer(transfer);
      }

      if (handoverToRestore.length || revertTurnSync) {
        await restoreHandoverBindings(this.repos.channelMappings, {
          previousMappings: handoverToRestore,
          ...(revertTurnSync ? { revertTurnSync } : {})
        });
        for (const [restoredSessionId, bucket] of revertedChatsByTarget) {
          try {
            await this.host.onHandoverBindingsChanged?.({
              fromSessionIds: [...bucket.fromSessionIds],
              toSessionId: restoredSessionId,
              chatIds: [...bucket.chatIds]
            });
          } catch (error) {
            this.log.warn(`交接回滚后刷新飞书托管群内存缓存失败：${errorMessage(error)}`);
          }
        }
      }
      for (const transfer of handoverTransfers) {
        transfer.status = 'reverted';
        transfer.detail = `已回滚${transfer.detail ? `（原：${transfer.detail}）` : ''}`;
        this.store.saveTransfer(transfer);
      }
    });
    await attempt('归档区', () => {
      if (record.archiveBatchId) this.unarchiveNotes({ batchId: record.archiveBatchId }, 'system');
    });
    await attempt('新主会话', async () => {
      if (!record.toSessionId) return;
      await this.host.nameSession(record.toSessionId, `交接失败 · ${record.successorName ?? '新猫'}`);
      await this.runtime.archive(record.toSessionId);
    });
    await attempt('旧主会话', async () => {
      // 正常情况下旧会话没被动过；万一归档的 stop 已经执行而写库失败，重新拉起它。
      const session = await this.repos.sessions.get(record.fromSessionId);
      if (session && !session.archivedAt && session.state === 'stopped') await this.runtime.restart(record.fromSessionId);
      if (session?.archivedAt) problems.push('旧主会话已经被归档（只读保留），需要手动处理');
    });
    const fresh = this.store.getHandoff(id)!;
    fresh.state = 'rolled_back';
    fresh.completedAt = now();
    fresh.error = problems.length ? `${reason}；回滚时有问题：${problems.join('；')}` : `${reason}；已回滚，旧主会话完好`;
    fresh.steps = [...fresh.steps, { step: 'rollback', at: now(), ok: !problems.length, detail: problems.join('；') || '已回滚' }];
    this.store.saveHandoff(fresh);
    this.metricsCache = undefined;
  }
}

function withContext(percent: number | undefined): { contextPercent?: number } {
  return percent === undefined ? {} : { contextPercent: percent };
}

export type LifecycleOverview = Awaited<ReturnType<AssistantLifecycle['overview']>>;
export type LifecycleLight = Awaited<ReturnType<AssistantLifecycle['light']>>;
export type { AssistantTask, Session, TaskRecord };
