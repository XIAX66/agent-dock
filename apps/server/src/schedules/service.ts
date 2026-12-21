import { isMainSessionScheduleTarget, makeId, RuntimeError, sanitizeAgentTitle, SCHEDULE_MAIN_SESSION_ID, type HydratedScheduleRecord, type ScheduleDelivery, type ScheduleRecord, type ScheduleRepository, type ScheduleRunRecord, type ScheduleSessionTemplate, type ScheduleTargetKind, type ScheduleTargetLarkInfo, type ScheduleTargetSummary, type Session, type SessionRepository, type StartSessionInput, type TaskRecord } from '@agent-dock/agent-dock-shared';
import { assertValidTimezone, busySessionStates, followingRun, initialNextRun, isRecurring, localTimezone, schedulePrompt, unfinishedTaskStatuses } from './rules.js';

/** 调度器用到的 runtime 能力；单测里可以直接给假实现。 */
export interface ScheduleRuntime {
  getSession(id: string): Promise<Session | undefined>;
  getTasks(sessionId: string): Promise<TaskRecord[]>;
  start(input: StartSessionInput): Promise<Session>;
  dispatch(id: string, prompt: string, mode?: 'queue' | 'interrupt', agentPrompt?: string, riskPolicy?: unknown, origin?: string): Promise<{ id: string; status: string }>;
  archive(id: string): Promise<unknown>;
}

export interface ScheduleLog { info(message: string): void; warn(message: string): void }

/**
 * 两种创建方式：
 * - 给 sessionId：Agent 在会话里注册、或会话标题栏入口。new_session 从该会话拷贝模板并挂在它下面；
 * - 给 template：Web 全局入口直接选 Agent / 目录 / 模型，只用于 new_session，生出的是独立会话。
 * append 只能给 sessionId。
 */
export interface CreateScheduleInput {
  name?: string;
  sessionId?: string;
  /** 动态跟随当前活跃主会话（等价于 sessionId: 'main'）。 */
  followMain?: boolean;
  template?: ScheduleSessionTemplate;
  delivery?: ScheduleDelivery;
  cron?: string;
  runAt?: string;
  intervalMinutes?: number;
  timezone?: string;
  prompt: string;
  createdBySessionId?: string;
}

/**
 * 编辑定时任务。所有字段可选，没给的保持原值；触发时间相关的字段（cron / runAt / intervalMinutes / timezone）
 * 只要动了任何一个，就按新值重新计算下一次触发——给 null 表示清掉那一项（从 cron 换成固定间隔时要把 cron 清掉）。
 * 暂停中的任务编辑后仍保持暂停，不会因为改了内容就悄悄开始跑。
 */
export interface UpdateScheduleInput {
  name?: string;
  prompt?: string;
  delivery?: ScheduleDelivery;
  sessionId?: string | null;
  /** 动态跟随当前活跃主会话；给 true 等价于 sessionId: 'main'，给 false 且未显式给 sessionId 时解除主会话跟随。 */
  followMain?: boolean;
  template?: ScheduleSessionTemplate;
  cron?: string | null;
  runAt?: string | null;
  intervalMinutes?: number | null;
  timezone?: string;
}

export interface ScheduleServiceOptions {
  /** 扫描间隔；分钟级 cron 的触发误差不超过这个值。 */
  intervalMs?: number;
  /** new_session 模式每个任务保留的未归档会话数，更早的自动归档。 */
  keepSessions?: number;
  /** 动态解析当前活跃主会话 ID（用于 sessionId='main' 的定时任务）。 */
  resolveMainSessionId?: () => string | undefined | Promise<string | undefined>;
  /** 可选：列出已配置 Agent（含显示名、默认模型）以丰富定时任务展示。 */
  listAgents?: () => Promise<Array<{ id: string; name: string; model?: string; reasoningEffort?: string }>> | Array<{ id: string; name: string; model?: string; reasoningEffort?: string }>;
  /** 可选：读取带标题解析的会话信息（含首条 prompt 摘要）。 */
  resolveSession?: (id: string) => Promise<Session | undefined>;
  /** 可选：解析会话关联的飞书托管群 / 飞书群 / 私聊绑定。 */
  resolveLarkBinding?: (sessionId: string, hint?: { sessionSource?: string; sessionSourceId?: string }) => Promise<{
    kind: 'handover' | 'lark-group' | 'lark-p2p';
    appId: string;
    chatId: string;
    name?: string;
  } | undefined>;
  /** 可选：列出已配置的飞书机器人名称。 */
  listLarkBots?: () => Promise<Array<{ appId: string; name?: string }>> | Array<{ appId: string; name?: string }>;
  /** 可选：读取当前认领的主会话小猫名称。 */
  resolveCompanionName?: () => Promise<string | undefined>;
  clock?: () => Date;
  log?: ScheduleLog;
}

export const scheduleSessionSource = 'side-chat';

/** 定时任务新建的会话：告诉 Agent 它从哪里来、结果怎么回传。走会话级 systemPrompt，不进时间线。 */
export function buildScheduleSessionSeed(schedule: Pick<ScheduleRecord, 'id' | 'name' | 'sessionId'>): string {
  const parent = schedule.sessionId;
  return [
    `你是定时任务 ${schedule.id}（${schedule.name}）本次触发新建的会话${parent ? `，挂在来源会话 ${parent} 下` : ''}。历史不共享，每次触发都是全新的会话。`,
    '接下来的消息由定时器自动发送，用户未必在线：直接把活做完，不要等待确认。',
    ...(parent ? [
      `- 需要来源会话的上下文：\`agent-dock session show ${parent}\``,
      `- 结果需要告诉来源会话时：\`agent-dock session send ${parent} "消息"\``
    ] : []),
    '- 不要在这个会话里再注册新的定时任务，除非定时任务内容明确要求。'
  ].join('\n');
}

const scheduleId = () => makeId('sch');

/**
 * 定时任务的应用服务：注册/管理 + 后台扫描投递。
 *
 * 并发安全靠存储层，不靠进程内状态：
 * - `claim` 是对 nextRunAt 的条件更新，同一个触发点只有一方能抢到；
 * - `addRun` 对 (scheduleId, fireAt) 唯一，即使抢占后进程崩溃重来，也不会把同一次触发投递两遍。
 * 抢占先于投递：崩在两者之间只会丢一次触发，不会重复执行。对「定时发 prompt」来说丢一次比发两次好。
 */
export class ScheduleService {
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<void>;
  private readonly clock: () => Date;

  constructor(
    private readonly schedules: ScheduleRepository,
    private readonly sessions: SessionRepository,
    private readonly runtime: ScheduleRuntime,
    private readonly options: ScheduleServiceOptions = {}
  ) {
    this.clock = options.clock ?? (() => new Date());
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.options.intervalMs ?? 15_000);
    this.timer.unref?.();
    void this.tick();
  }

  isTicking(): boolean {
    return Boolean(this.ticking);
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.ticking;
  }

  private async resolveMainSessionId(): Promise<string | undefined> {
    const id = (await this.options.resolveMainSessionId?.())?.trim();
    return id || undefined;
  }

  /**
   * 列出定时任务；指定 sessionId 时只看该会话的任务：
   * - sessionId='main'：只看跟随当前主会话的任务；
   * - sessionId 恰好是当前活跃主会话 ID：同时包含直接绑在该会话上的和跟随主会话的任务。
   */
  async list(sessionId?: string) {
    const all = await this.schedules.list();
    const target = sessionId?.trim();
    if (!target) return all;
    if (isMainSessionScheduleTarget(target)) return all.filter(item => isMainSessionScheduleTarget(item.sessionId));
    const mainId = await this.resolveMainSessionId();
    const includeMain = Boolean(mainId && mainId === target);
    return all.filter(item => item.sessionId === target || (includeMain && isMainSessionScheduleTarget(item.sessionId)));
  }

  async get(id: string) {
    const schedule = await this.schedules.get(id);
    if (!schedule) throw new RuntimeError('SCHEDULE_NOT_FOUND', `定时任务不存在：${id}`, 404);
    return schedule;
  }

  async listHydrated(sessionId?: string): Promise<HydratedScheduleRecord[]> {
    const items = await this.list(sessionId);
    return this.hydrate(items);
  }

  async getHydrated(id: string): Promise<HydratedScheduleRecord> {
    const schedule = await this.get(id);
    const [hydrated] = await this.hydrate([schedule]);
    return hydrated!;
  }

  private async hydrate(items: ScheduleRecord[]): Promise<HydratedScheduleRecord[]> {
    if (!items.length) return [];
    const mainSessionId = await this.resolveMainSessionId();
    const needsMain = Boolean(mainSessionId && items.some(item => isMainSessionScheduleTarget(item.sessionId)));
    const [agentsList, botsList, companionName] = await Promise.all([
      Promise.resolve(this.options.listAgents?.()).catch(() => undefined),
      Promise.resolve(this.options.listLarkBots?.()).catch(() => undefined),
      needsMain ? Promise.resolve(this.options.resolveCompanionName?.()).catch(() => undefined) : Promise.resolve(undefined)
    ]);
    const agentMap = new Map((agentsList ?? []).map(agent => [agent.id, agent]));
    const botNameMap = new Map((botsList ?? []).map(bot => [bot.appId, bot.name]));

    const concreteSessionIds = new Set<string>();
    if (needsMain && mainSessionId) concreteSessionIds.add(mainSessionId);
    for (const item of items) {
      if (item.sessionId && !isMainSessionScheduleTarget(item.sessionId)) {
        concreteSessionIds.add(item.sessionId);
      }
    }

    const sessionMap = new Map<string, Session | undefined>();
    const larkMap = new Map<string, ScheduleTargetLarkInfo | null>();
    await Promise.all([...concreteSessionIds].map(async id => {
      const resolved = await (
        this.options.resolveSession
          ? this.options.resolveSession(id)
          : this.runtime.getSession(id)
      ).catch(() => undefined)
        ?? await this.sessions.get(id).catch(() => undefined);
      sessionMap.set(id, resolved);
      if (resolved && this.options.resolveLarkBinding) {
        const binding = await this.options.resolveLarkBinding(id, {
          ...(resolved.source ? { sessionSource: resolved.source } : {}),
          ...(resolved.sourceId ? { sessionSourceId: resolved.sourceId } : {})
        }).catch(() => undefined);
        if (binding) {
          const chatName = binding.name?.trim()
            || resolved.customTitle?.trim()
            || sanitizeAgentTitle(resolved.title)
            || sanitizeAgentTitle(resolved.agentTitle)
            || undefined;
          larkMap.set(id, {
            kind: binding.kind,
            appId: binding.appId,
            ...(botNameMap.get(binding.appId) ? { botName: botNameMap.get(binding.appId) } : {}),
            chatId: binding.chatId,
            ...(chatName ? { chatName } : {})
          });
        } else {
          larkMap.set(id, null);
        }
      }
    }));

    return Promise.all(items.map(async item => {
      const recentRuns = await this.schedules.listRuns(item.id, 8).catch(() => []);
      const followsMain = isMainSessionScheduleTarget(item.sessionId);
      const concreteId = followsMain ? (mainSessionId ?? null) : (item.sessionId ?? null);
      const targetSession = concreteId ? sessionMap.get(concreteId) : undefined;
      const lark = concreteId ? (larkMap.get(concreteId) ?? null) : null;
      const template = item.delivery === 'new_session' ? safeParseTemplate(item) : undefined;

      let kind: ScheduleTargetKind = 'standalone';
      if (followsMain) kind = 'main_session';
      else if (lark?.kind === 'handover') kind = 'lark_handover';
      else if (lark?.kind === 'lark-group') kind = 'lark_group';
      else if (lark?.kind === 'lark-p2p') kind = 'lark_p2p';
      else if (item.sessionId) kind = 'session';

      const agentId = item.delivery === 'new_session'
        ? (template?.agentId ?? targetSession?.agentId ?? null)
        : (targetSession?.agentId ?? null);
      const model = item.delivery === 'new_session'
        ? (template?.model ?? null)
        : (targetSession?.model ?? null);
      const reasoningEffort = item.delivery === 'new_session'
        ? (template?.reasoningEffort ?? null)
        : (targetSession?.reasoningEffort ?? null);
      const cwd = item.delivery === 'new_session'
        ? (template?.cwd ?? targetSession?.cwd ?? null)
        : (targetSession?.cwd ?? null);
      const agentName = agentId ? (agentMap.get(agentId)?.name ?? agentId) : null;
      const sessionTitle = targetSession?.customTitle?.trim()
        || sanitizeAgentTitle(targetSession?.title)
        || sanitizeAgentTitle(targetSession?.agentTitle)
        || null;

      const resolvedTarget: ScheduleTargetSummary = {
        kind,
        followsMain,
        boundSessionId: item.sessionId ?? null,
        resolvedSessionId: concreteId,
        sessionTitle,
        companionName: followsMain ? (companionName ?? null) : null,
        sessionExists: Boolean(targetSession),
        sessionArchived: Boolean(targetSession?.archivedAt),
        sessionState: targetSession?.state ?? null,
        agentId,
        agentName,
        model,
        reasoningEffort,
        cwd,
        lark
      };

      return {
        ...item,
        resolvedTarget,
        lastRun: recentRuns[0] ?? null,
        recentRuns
      };
    }));
  }

  async runs(id: string, limit?: number) { await this.get(id); return this.schedules.listRuns(id, limit); }

  /** 最近执行（跨任务）；给 sessionId 时只看绑在这个会话上的任务（主会话同时含跟随主会话的任务）。 */
  async recentRuns(limit = 50, sessionId?: string) {
    if (!sessionId) return this.schedules.listRecentRuns(limit);
    const ids = (await this.list(sessionId)).map(item => item.id);
    return this.schedules.listRecentRuns(limit, ids);
  }

  /**
   * 主会话交接换代时，把旧主会话上存量写死 sessionId 的 append 定时任务平滑迁移为跟随当前主会话，
   * 避免旧主会话归档后存量任务在下次触发时被误停用。
   */
  async migrateSessionAppendSchedulesToMain(fromSessionId: string): Promise<number> {
    const all = await this.schedules.list();
    const targets = all.filter(item => item.delivery === 'append' && item.sessionId === fromSessionId);
    if (!targets.length) return 0;
    const stamp = this.clock().toISOString();
    for (const item of targets) {
      await this.schedules.save({ ...item, sessionId: SCHEDULE_MAIN_SESSION_ID, updatedAt: stamp });
    }
    this.options.log?.info(`主会话交接：已将 ${targets.length} 条绑定旧主会话 ${fromSessionId} 的追加型定时任务迁移为跟随当前主会话`);
    return targets.length;
  }

  async create(input: CreateScheduleInput): Promise<ScheduleRecord> {
    const prompt = input.prompt?.trim();
    if (!prompt) throw new RuntimeError('INVALID_SCHEDULE', '定时任务内容不能为空', 400);
    const delivery = input.delivery ?? 'new_session';
    if (delivery !== 'append' && delivery !== 'new_session') throw new RuntimeError('INVALID_SCHEDULE', `未知的投递方式：${String(delivery)}`, 400);
    const followMain = input.followMain === true || isMainSessionScheduleTarget(input.sessionId?.trim());
    const sessionId = followMain ? SCHEDULE_MAIN_SESSION_ID : input.sessionId?.trim();
    if (!sessionId && delivery === 'append') throw new RuntimeError('INVALID_SCHEDULE', '追加到会话必须指定会话', 400);
    let session: Session | undefined;
    if (followMain) {
      const mainId = await this.resolveMainSessionId();
      const main = mainId ? await this.sessions.get(mainId) : undefined;
      if (main && !main.archivedAt) session = main;
    } else if (sessionId) {
      session = await this.sessions.get(sessionId);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `会话不存在：${sessionId}`, 404);
      if (session.archivedAt) throw new RuntimeError('SESSION_ARCHIVED', `会话已归档：${sessionId}`, 409);
    }
    // 模板在注册时定下：之后改了来源会话的模型或目录，定时任务仍按注册时的配置跑。显式传入的优先。
    const template = delivery === 'new_session' ? normalizeTemplate(input.template) ?? (session ? templateFrom(session) : undefined) : undefined;
    if (delivery === 'new_session' && !template) throw new RuntimeError('INVALID_SCHEDULE', '每次新开会话需要指定 Agent 和工作目录，或绑定一个会话', 400);
    const timezone = input.timezone?.trim() || localTimezone();
    assertValidTimezone(timezone);
    const cron = input.cron?.trim() || null;
    const runAt = input.runAt?.trim() || null;
    const intervalMinutes = input.intervalMinutes ?? null;
    const at = this.clock();
    const nextRunAt = initialNextRun({ cron, runAt, intervalMinutes, timezone }, at);
    const stamp = at.toISOString();
    const schedule: ScheduleRecord = {
      id: scheduleId(),
      name: input.name?.trim() || prompt.replace(/\s+/g, ' ').slice(0, 40),
      sessionId: followMain ? SCHEDULE_MAIN_SESSION_ID : (session?.id ?? null),
      delivery,
      sessionTemplate: template ? JSON.stringify(template) : null,
      cron, runAt, intervalMinutes, timezone, prompt,
      enabled: true,
      nextRunAt, lastRunAt: null, lastStatus: null, runCount: 0,
      createdBySessionId: input.createdBySessionId ?? null,
      extra: null,
      createdAt: stamp, updatedAt: stamp
    };
    await this.schedules.save(schedule);
    return schedule;
  }

  async update(id: string, input: UpdateScheduleInput): Promise<ScheduleRecord> {
    const current = await this.get(id);
    const prompt = input.prompt !== undefined ? input.prompt.trim() : current.prompt;
    if (!prompt) throw new RuntimeError('INVALID_SCHEDULE', '定时任务内容不能为空', 400);
    const delivery = input.delivery ?? current.delivery;
    if (delivery !== 'append' && delivery !== 'new_session') throw new RuntimeError('INVALID_SCHEDULE', `未知的投递方式：${String(delivery)}`, 400);
    let sessionId: string | null;
    if (input.followMain === true) {
      sessionId = SCHEDULE_MAIN_SESSION_ID;
    } else if (input.sessionId !== undefined) {
      const trimmed = input.sessionId?.trim() || null;
      sessionId = isMainSessionScheduleTarget(trimmed) ? SCHEDULE_MAIN_SESSION_ID : trimmed;
    } else if (input.followMain === false && isMainSessionScheduleTarget(current.sessionId)) {
      sessionId = null;
    } else {
      sessionId = current.sessionId ?? null;
    }
    if (delivery === 'append' && !sessionId) throw new RuntimeError('INVALID_SCHEDULE', '追加到会话必须指定会话', 400);
    const followMain = isMainSessionScheduleTarget(sessionId);
    let session: Session | undefined;
    if (followMain) {
      const mainId = await this.resolveMainSessionId();
      const main = mainId ? await this.sessions.get(mainId) : undefined;
      if (main && !main.archivedAt) session = main;
    } else if (sessionId) {
      session = await this.sessions.get(sessionId);
      // 只在换绑会话时校验；任务原本绑着的会话后来被归档了，不该让「改个名字」也失败。
      if (sessionId !== current.sessionId) {
        if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `会话不存在：${sessionId}`, 404);
        if (session.archivedAt) throw new RuntimeError('SESSION_ARCHIVED', `会话已归档：${sessionId}`, 409);
      }
    }
    let template: ScheduleSessionTemplate | undefined;
    if (delivery === 'new_session') {
      let saved: Partial<ScheduleSessionTemplate> | undefined;
      try { saved = current.sessionTemplate ? JSON.parse(current.sessionTemplate) as ScheduleSessionTemplate : undefined; } catch { saved = undefined; }
      template = normalizeTemplate(input.template) ?? normalizeTemplate(saved) ?? (session ? templateFrom(session) : undefined);
      if (!template) throw new RuntimeError('INVALID_SCHEDULE', '每次新开会话需要指定 Agent 和工作目录，或绑定一个会话', 400);
    }
    const timezone = input.timezone?.trim() || current.timezone;
    assertValidTimezone(timezone);
    const cron = input.cron !== undefined ? input.cron?.trim() || null : current.cron ?? null;
    const runAt = input.runAt !== undefined ? input.runAt?.trim() || null : current.runAt ?? null;
    const intervalMinutes = input.intervalMinutes !== undefined ? input.intervalMinutes : current.intervalMinutes ?? null;
    const timingChanged = input.cron !== undefined || input.runAt !== undefined || input.intervalMinutes !== undefined || input.timezone !== undefined;
    const at = this.clock();
    const nextRunAt = !current.enabled ? null : timingChanged ? initialNextRun({ cron, runAt, intervalMinutes, timezone }, at) : current.nextRunAt ?? null;
    const updated: ScheduleRecord = {
      ...current,
      name: input.name !== undefined ? input.name.trim() || prompt.replace(/\s+/g, ' ').slice(0, 40) : current.name,
      prompt, delivery, sessionId,
      sessionTemplate: template ? JSON.stringify(template) : null,
      cron, runAt, intervalMinutes, timezone, nextRunAt,
      updatedAt: at.toISOString()
    };
    await this.schedules.save(updated);
    return updated;
  }

  async pause(id: string) {
    const schedule = await this.get(id);
    if (!schedule.enabled) return schedule;
    const paused = { ...schedule, enabled: false, nextRunAt: null, updatedAt: this.clock().toISOString() };
    await this.schedules.save(paused);
    return paused;
  }

  async resume(id: string) {
    const schedule = await this.get(id);
    if (schedule.enabled) return schedule;
    if (!isRecurring(schedule) && schedule.lastRunAt) throw new RuntimeError('INVALID_SCHEDULE', '单次任务已经执行过，不能恢复；请重新注册。', 409);
    const at = this.clock();
    const resumed = { ...schedule, enabled: true, nextRunAt: initialNextRun(schedule, at), updatedAt: at.toISOString() };
    await this.schedules.save(resumed);
    return resumed;
  }

  async remove(id: string) { await this.get(id); await this.schedules.delete(id); return { deleted: true, id }; }

  /** 手动触发一次：不动 nextRunAt，用当前时刻当 fireAt 记一条执行记录。 */
  async runNow(id: string) {
    const schedule = await this.get(id);
    return this.deliver(schedule, this.clock(), true);
  }

  /** 扫描一次到期任务。重入保护：上一轮没扫完时跳过，避免同一进程内自己和自己抢。 */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.scanDue().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }

  private async scanDue() {
    const at = this.clock();
    let due: ScheduleRecord[];
    try { due = await this.schedules.listDue(at.toISOString()); }
    catch (error) { this.options.log?.warn(`定时任务扫描失败：${error instanceof Error ? error.message : String(error)}`); return; }
    for (const schedule of due) {
      try { await this.fire(schedule, at); }
      catch (error) { this.options.log?.warn(`定时任务 ${schedule.id} 触发异常：${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  private async fire(schedule: ScheduleRecord, at: Date) {
    const expected = schedule.nextRunAt!;
    const fireAt = new Date(expected);
    let next: string | null;
    try { next = followingRun(schedule, fireAt, at); }
    catch (error) {
      // cron 在注册后变得不可解析（依赖升级等）：停用并记录，而不是每 15 秒报一次错。
      if (!(await this.schedules.claim(schedule.id, expected, null, at.toISOString()))) return;
      const reason = error instanceof Error ? error.message : String(error);
      await this.schedules.addRun({ id: makeId('schrun'), scheduleId: schedule.id, fireAt: fireAt.toISOString(), status: 'failed', reason, sessionId: null, taskId: null, createdAt: at.toISOString() });
      await this.disable(schedule.id, reason);
      return;
    }
    if (!(await this.schedules.claim(schedule.id, expected, next, at.toISOString()))) return;
    await this.deliver({ ...schedule, nextRunAt: next }, fireAt, false);
  }

  private async deliver(schedule: ScheduleRecord, fireAt: Date, manual: boolean): Promise<ScheduleRunRecord> {
    const run: ScheduleRunRecord = { id: makeId('schrun'), scheduleId: schedule.id, fireAt: fireAt.toISOString(), status: 'skipped', reason: null, sessionId: null, taskId: null, createdAt: this.clock().toISOString() };
    if (!(await this.schedules.addRun(run))) return run;
    let outcome: Pick<ScheduleRunRecord, 'status' | 'reason' | 'sessionId' | 'taskId'>;
    try { outcome = await this.attempt(schedule); }
    catch (error) { outcome = { status: 'failed', reason: error instanceof Error ? error.message : String(error), sessionId: null, taskId: null }; }
    const finished = { ...run, ...outcome };
    await this.schedules.updateRun(finished);
    await this.finish(schedule, fireAt, outcome, manual);
    // 本次记录写入后再清理：刚建的会话要计入保留名额。
    if (schedule.delivery === 'new_session' && finished.status === 'delivered') await this.pruneSessions(schedule);
    this.options.log?.info(`定时任务 ${schedule.id} ${finished.status}${finished.reason ? `：${finished.reason}` : ''}`);
    return finished;
  }

  private async attempt(schedule: ScheduleRecord): Promise<Pick<ScheduleRunRecord, 'status' | 'reason' | 'sessionId' | 'taskId'>> {
    const followMain = isMainSessionScheduleTarget(schedule.sessionId);
    let source: Session | undefined;
    if (followMain) {
      const mainId = await this.resolveMainSessionId();
      source = mainId ? await this.runtime.getSession(mainId) : undefined;
      if (!source || source.archivedAt) {
        // 动态跟随主会话：暂无活跃主会话（或正在换代空窗期）时优雅跳过，不自动停用。
        return { status: 'skipped', reason: '当前没有活跃的主会话，本次跳过', sessionId: null, taskId: null };
      }
    } else if (schedule.sessionId) {
      // 没绑定会话的 new_session 任务不依赖任何已有会话；绑定了固定会话的，来源会话没了就停用。
      source = await this.runtime.getSession(schedule.sessionId);
      if (!source || source.archivedAt) {
        // 核对任务最新绑定：若在抢占与投递之间已被改绑到其他会话，跳过本次旧投递而不是误停用新绑定。
        const latest = await this.schedules.get(schedule.id);
        if (!latest || !latest.enabled) {
          return { status: 'skipped', reason: '定时任务已暂停或删除，本次跳过', sessionId: null, taskId: null };
        }
        if ((latest.sessionId ?? null) !== (schedule.sessionId ?? null)) {
          return { status: 'skipped', reason: '定时任务在触发期间已换绑目标会话，本次跳过', sessionId: null, taskId: null };
        }
        const disabled = await this.disable(schedule.id, '来源会话不存在或已归档', schedule.sessionId);
        if (!disabled) {
          return { status: 'skipped', reason: '定时任务在触发期间已暂停、删除或换绑目标会话，本次跳过', sessionId: null, taskId: null };
        }
        return { status: 'failed', reason: '来源会话不存在或已归档，定时任务已停用', sessionId: schedule.sessionId, taskId: null };
      }
    }
    const previous = await this.unfinishedPrevious(schedule);
    if (previous) return { status: 'skipped', reason: `上一次触发的任务还未结束（${previous}）`, sessionId: null, taskId: null };
    const prompt = schedulePrompt(schedule, schedule.runCount + 1);
    if (schedule.delivery === 'append') {
      if (!source) return { status: 'failed', reason: '追加模式没有绑定会话', sessionId: null, taskId: null };
      if (busySessionStates.has(source.state)) return { status: 'skipped', reason: `目标会话正忙（${source.state}）`, sessionId: source.id, taskId: null };
      const task = await this.runtime.dispatch(source.id, prompt, 'queue', prompt, undefined, 'schedule');
      return { status: 'delivered', reason: null, sessionId: source.id, taskId: task.id };
    }
    const parentSessionId = source?.id ?? null;
    const template = parseTemplate(schedule);
    const created = await this.runtime.start({
      agentId: template.agentId, cwd: template.cwd,
      ...(template.model ? { model: template.model } : {}),
      ...(template.reasoningEffort ? { reasoningEffort: template.reasoningEffort } : {}),
      systemPrompt: buildScheduleSessionSeed({ ...schedule, sessionId: parentSessionId }),
      ...(parentSessionId ? { source: scheduleSessionSource, sourceId: parentSessionId } : {})
    });
    const task = await this.runtime.dispatch(created.id, prompt, 'queue', prompt, undefined, 'schedule');
    return { status: 'delivered', reason: null, sessionId: created.id, taskId: task.id };
  }

  /** 上一条已投递的任务若仍在排队/执行，返回它的状态。已归档会话（如换代后的前任主会话）上的旧任务不再阻塞新触发。 */
  private async unfinishedPrevious(schedule: ScheduleRecord): Promise<string | undefined> {
    const last = (await this.schedules.listRuns(schedule.id, 10)).find(run => run.status === 'delivered' && run.sessionId && run.taskId);
    if (!last) return undefined;
    const lastSession = await this.runtime.getSession(last.sessionId!);
    if (lastSession?.archivedAt) return undefined;
    const task = (await this.runtime.getTasks(last.sessionId!)).find(item => item.id === last.taskId);
    return task && unfinishedTaskStatuses.has(task.status) ? task.status : undefined;
  }

  /** new_session 模式只保留最近 keepSessions 个未归档会话，更早的归档（不删除，仍可查看）。 */
  private async pruneSessions(schedule: ScheduleRecord) {
    const keep = this.options.keepSessions ?? 20;
    const runs = await this.schedules.listRuns(schedule.id, keep + 50);
    const sessionIds = [...new Set(runs.filter(run => run.status === 'delivered' && run.sessionId && run.sessionId !== schedule.sessionId).map(run => run.sessionId!))];
    for (const id of sessionIds.slice(keep)) {
      const session = await this.runtime.getSession(id);
      if (!session || session.archivedAt || busySessionStates.has(session.state)) continue;
      try { await this.runtime.archive(id); }
      catch (error) { this.options.log?.warn(`归档定时任务会话 ${id} 失败：${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  private async disable(id: string, reason: string, expectedSessionId?: string | null): Promise<boolean> {
    const current = await this.schedules.get(id);
    if (!current?.enabled) return false;
    if (expectedSessionId !== undefined && (current.sessionId ?? null) !== expectedSessionId) return false;
    await this.schedules.save({ ...current, enabled: false, nextRunAt: null, lastStatus: 'failed', updatedAt: this.clock().toISOString() });
    this.options.log?.warn(`定时任务 ${id} 已停用：${reason}`);
    return true;
  }

  /** 回写汇总字段。重新读一次再写：投递期间可能已被暂停或删除。 */
  private async finish(schedule: ScheduleRecord, fireAt: Date, outcome: Pick<ScheduleRunRecord, 'status'>, manual: boolean) {
    const current = await this.schedules.get(schedule.id);
    if (!current) return;
    const stamp = this.clock().toISOString();
    // 单次任务由定时器触发后结束（nextRunAt 已在抢占时置空）；手动触发或投递期间已改绑重排的不误关。
    const rescheduled = Boolean(current.nextRunAt && current.nextRunAt !== schedule.nextRunAt);
    const completedOnce = !manual && !isRecurring(current) && !(outcome.status === 'skipped' && rescheduled);
    await this.schedules.save({
      ...current,
      lastRunAt: fireAt.toISOString(),
      lastStatus: outcome.status,
      runCount: current.runCount + (outcome.status === 'delivered' ? 1 : 0),
      ...(completedOnce ? { enabled: false, nextRunAt: null } : {}),
      updatedAt: stamp
    });
  }
}

function templateFrom(session: Session): ScheduleSessionTemplate {
  return { agentId: session.agentId, cwd: session.cwd, ...(session.model ? { model: session.model } : {}), ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}) };
}

function normalizeTemplate(input?: Partial<ScheduleSessionTemplate>): ScheduleSessionTemplate | undefined {
  const agentId = input?.agentId?.trim();
  const cwd = input?.cwd?.trim();
  if (!agentId && !cwd) return undefined;
  if (!agentId || !cwd) throw new RuntimeError('INVALID_SCHEDULE', '新开会话需要同时指定 Agent 和工作目录', 400);
  const model = input?.model?.trim();
  const reasoningEffort = input?.reasoningEffort?.trim();
  return { agentId, cwd, ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) };
}

function safeParseTemplate(schedule: ScheduleRecord): ScheduleSessionTemplate | undefined {
  try {
    const value = JSON.parse(schedule.sessionTemplate ?? '') as Partial<ScheduleSessionTemplate>;
    if (typeof value.agentId === 'string' && typeof value.cwd === 'string') return value as ScheduleSessionTemplate;
  } catch { /* 容错 */ }
  return undefined;
}

function parseTemplate(schedule: ScheduleRecord): ScheduleSessionTemplate {
  const parsed = safeParseTemplate(schedule);
  if (parsed) return parsed;
  throw new RuntimeError('INVALID_SCHEDULE', `定时任务 ${schedule.id} 缺少新建会话所需的配置`, 500);
}
