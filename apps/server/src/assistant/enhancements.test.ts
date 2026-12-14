import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories, openDatabase } from '@agent-dock/agent-dock-storage';
import { now, type RepositoryBundle, type Session, type TaskRecord } from '@agent-dock/agent-dock-shared';
import { createCliProgram } from '../cli-program.js';
import { BoardService } from '../boards/service.js';
import { AssistantService } from './service.js';
import { registerAssistantRoutes } from './routes.js';
import { AssistantStore } from './store.js';
import { formatTask, formatTasks } from './cli.js';
import { computeTaskWaiting, resolveWaitingSince } from './timing.js';
import { resolveClosureSupersession } from './supersession.js';

const repositories: RepositoryBundle[] = [];
const services: AssistantService[] = [];
const directories: string[] = [];

function tempDir(prefix = 'agentdock-issue66-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()));
  for (const repos of repositories.splice(0)) repos.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createRuntime(repos: RepositoryBundle) {
  const tasks = new Map<string, TaskRecord[]>();
  const listeners: Array<(event: { sessionId: string; state: Session['state']; error?: string }) => void> = [];
  let sessionCounter = 0;
  let taskCounter = 0;
  const list = (id: string) => { if (!tasks.has(id)) tasks.set(id, []); return tasks.get(id)!; };
  return {
    tasks,
    listeners,
    list,
    onStatus: (listener: (event: { sessionId: string; state: Session['state']; error?: string }) => void) => {
      listeners.push(listener);
      return () => { const idx = listeners.indexOf(listener); if (idx >= 0) listeners.splice(idx, 1); };
    },
    onActivity: () => () => undefined,
    onTurnEvent: () => () => undefined,
    listSessions: vi.fn(async () => repos.sessions.list()),
    listAgents: vi.fn(async () => [{ id: 'claude', name: 'Claude' }]),
    start: vi.fn(async (input: { agentId: string; cwd?: string; source?: string; sourceId?: string; systemPrompt?: string }) => {
      sessionCounter += 1;
      const session: Session = {
        id: `${input.source === 'assistant-main' ? 'ses_main' : 'ses_side'}_${sessionCounter}`,
        agentId: input.agentId,
        state: 'idle',
        cwd: input.cwd ?? '/tmp',
        runId: `run_${sessionCounter}`,
        ...(input.source ? { source: input.source } : {}),
        ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
        createdAt: now(),
        updatedAt: now()
      } as Session;
      await repos.sessions.save(session);
      return session;
    }),
    dispatch: vi.fn(async (id: string, prompt: string, _mode: string = 'queue', agentPrompt: string = prompt, _risk?: unknown, origin?: string) => {
      taskCounter += 1;
      const record: TaskRecord = {
        id: `rt_${taskCounter}`,
        sessionId: id,
        prompt,
        sentPrompt: agentPrompt,
        status: 'queued',
        ...(origin ? { origin } : {}),
        createdAt: now(),
        updatedAt: now()
      };
      list(id).push(record);
      return record;
    }),
    getTasks: vi.fn(async (id: string) => [...list(id)]),
    stop: vi.fn(async () => undefined),
    restart: vi.fn(async (id: string) => {
      const session = await repos.sessions.get(id);
      if (!session) throw new Error(`会话不存在：${id}`);
      session.state = 'idle';
      await repos.sessions.save(session);
      return session;
    })
  };
}

function createHarness(options: { databaseUrl?: string; repos?: RepositoryBundle } = {}) {
  const repos = options.repos ?? createRepositories(':memory:');
  if (!options.repos) repositories.push(repos);
  const runtime = createRuntime(repos);
  const service = new AssistantService({
    databaseUrl: options.databaseUrl ?? ':memory:',
    runtime: runtime as never,
    repos,
    notify: vi.fn(async () => true)
  });
  services.push(service);
  return { repos, runtime, service };
}

describe('Issue #66: SQLite additive idempotent migration', () => {
  it('migrates legacy assistant_tasks databases additively without data loss and stays idempotent on reopen', () => {
    const dir = tempDir();
    const dbPath = join(dir, 'legacy.assistant.db');

    // 构造不含任何 Issue #66 列（且缺部分历史后加列）的旧版 SQLite 数据库。
    const legacy = openDatabase(dbPath);
    legacy.exec(`
      CREATE TABLE assistant_tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        done_when TEXT NOT NULL DEFAULT '[]',
        expect_minutes INTEGER,
        state TEXT NOT NULL,
        round INTEGER NOT NULL DEFAULT 0,
        session_id TEXT,
        agent_id TEXT,
        cwd TEXT,
        plan INTEGER NOT NULL DEFAULT 0,
        outcome TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT
      );
      INSERT INTO assistant_tasks
        (id, title, notes, done_when, state, round, session_id, agent_id, plan, outcome, created_at, updated_at, closed_at)
      VALUES
        ('atask_old_open', '老库进行中事项', '历史说明', '["验收1"]', 'running', 1, 'ses_legacy_1', 'claude', 0, NULL, '2026-10-01T00:00:00.000Z', '2026-10-01T01:00:00.000Z', NULL),
        ('atask_old_closed', '老库已完成事项', '', '["验收2"]', 'closed', 0, 'ses_legacy_2', 'claude', 0, 'accepted', '2026-09-20T00:00:00.000Z', '2026-09-20T02:00:00.000Z', '2026-09-20T02:00:00.000Z');
    `);
    legacy.close();

    // 首次用新版 AssistantStore 打开：自动幂等补齐新列，原有数据毫发无损。
    const store1 = new AssistantStore(dbPath);
    const openRow = store1.getTask('atask_old_open');
    const closedRow = store1.getTask('atask_old_closed');
    expect(openRow).toMatchObject({
      id: 'atask_old_open',
      title: '老库进行中事项',
      notes: '历史说明',
      doneWhen: ['验收1'],
      state: 'running',
      round: 1
    });
    expect(openRow?.stageTitle).toBeUndefined();
    expect(openRow?.staleNotifiedAt).toBeUndefined();
    expect(openRow?.supersededBy).toBeUndefined();
    expect(openRow?.externalRef).toBeUndefined();
    expect(closedRow).toMatchObject({ id: 'atask_old_closed', state: 'closed', outcome: 'accepted' });

    // 写入新字段后关闭，再次打开验证幂等性与持久化。
    openRow!.stageTitle = '实现并验证阶段';
    store1.saveTask(openRow!);
    closedRow!.supersededBy = { kind: 'external', url: 'https://github.com/coding-ax/agent-dock/issues/66' };
    closedRow!.externalRef = 'GH-66';
    store1.saveTask(closedRow!);
    store1.close();

    // 第二次打开：重复迁移不会报错，原有与新增字段均完好保留。
    const store2 = new AssistantStore(dbPath);
    expect(store2.getTask('atask_old_open')).toMatchObject({
      title: '老库进行中事项',
      stageTitle: '实现并验证阶段'
    });
    expect(store2.getTask('atask_old_closed')).toMatchObject({
      title: '老库已完成事项',
      supersededBy: { kind: 'external', url: 'https://github.com/coding-ax/agent-dock/issues/66' },
      externalRef: 'GH-66'
    });
    store2.close();

    const inspect = openDatabase(dbPath);
    const cols = new Set((inspect.prepare('PRAGMA table_info(assistant_tasks)').all() as Array<{ name: string }>).map(c => c.name));
    for (const col of ['stage_title', 'stale_notified_at', 'superseded_by', 'superseded_by_task_id', 'external_ref']) {
      expect(cols.has(col)).toBe(true);
    }
    inspect.close();
  });
});

describe('Issue #66: Enhancement 1 — editable stageTitle while preserving original title', () => {
  it('supports PATCH /api/assistant/tasks/:id, append with stageTitle, keeps custom session title intact, and displays stageTitle ?? title everywhere', async () => {
    const h = createHarness();
    await h.service.initialize();
    const main = await h.service.createMainSession({ agentId: 'claude', name: '团子' });
    const app = Fastify();
    registerAssistantRoutes(app, h.service);

    const task = await h.service.startTask({ title: '调研方案 A', doneWhen: ['结论有证据'] });
    // 用户在侧栏手动改过会话标题：更新阶段标题绝不能静默覆盖用户自定义会话标题。
    await h.repos.sessions.saveTitles(task.sessionId!, { customTitle: '我的自定义会话名', updatedAt: now() });

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/tasks/${task.id}`,
      payload: { stageTitle: '实现并验证方案 B', from: main.id }
    });
    expect(patchRes.statusCode).toBe(200);
    const patched = patchRes.json().task;
    expect(patched.title).toBe('调研方案 A');
    expect(patched.stageTitle).toBe('实现并验证方案 B');

    // 会话自定义标题完好保留。
    expect((await h.repos.sessions.get(task.sessionId!))?.customTitle).toBe('我的自定义会话名');

    // 侧边会话越权调用返回 403；空更新返回 400。
    const forbidden = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/tasks/${task.id}`,
      payload: { stageTitle: '非法改名', from: task.sessionId }
    });
    expect(forbidden.statusCode).toBe(403);
    const emptyPatch = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/tasks/${task.id}`,
      payload: { from: main.id }
    });
    expect(emptyPatch.statusCode).toBe(400);

    // 主会话快照、CLI task list / task show、看板水合均展示 stageTitle ?? title，同时保留原标题。
    const snapshot = await h.service.composePrompt(main, '在吗');
    expect(snapshot).toContain('实现并验证方案 B');
    expect(snapshot).not.toContain('调研方案 A');

    const taskListText = formatTasks(h.service.listTasks() as unknown as Array<Record<string, unknown>>);
    expect(taskListText).toContain('实现并验证方案 B');
    const taskShowText = formatTask(h.service.getTask(task.id) as unknown as Record<string, unknown>);
    expect(taskShowText).toContain('实现并验证方案 B');
    expect(taskShowText).toContain('原标题：调研方案 A');

    const boards = new BoardService({ repos: h.repos, runtime: h.runtime as never, assistant: h.service });
    boards.ensureDefaultBoard();
    const hydrated = await boards.getHydratedBoard();
    const card = hydrated.columns.flatMap(col => col.items).find(item => item.entityId === task.id);
    expect(card?.live.title).toBe('实现并验证方案 B');
    expect(card?.live.originalTitle).toBe('调研方案 A');

    // 关闭后通过 append --stage 重开：更新阶段标题且不丢失原标题；再次无 --stage 续做不抹掉阶段标题。
    await h.service.reviewTask(task.id, 'accepted');
    const appendRes = await app.inject({
      method: 'POST',
      url: `/api/assistant/tasks/${task.id}/append`,
      payload: { text: '补齐压测并上线', stageTitle: '灰度发布与验证', from: main.id }
    });
    expect(appendRes.statusCode).toBe(200);
    expect(appendRes.json().task).toMatchObject({
      title: '调研方案 A',
      stageTitle: '灰度发布与验证',
      state: 'running'
    });
    expect((await h.repos.sessions.get(task.sessionId!))?.customTitle).toBe('我的自定义会话名');

    const appendAgain = await h.service.appendTask(task.id, '再补一条监控告警');
    expect(appendAgain.title).toBe('调研方案 A');
    expect(appendAgain.stageTitle).toBe('灰度发布与验证');

    // 清空 stageTitle 后回退显示原始 title；显式 --title 可修正原标题。
    const cleared = h.service.updateTask(task.id, { stageTitle: null });
    expect(cleared.stageTitle).toBeUndefined();
    expect(cleared.title).toBe('调研方案 A');
    const corrected = h.service.updateTask(task.id, { title: '方案 B 完整落地' });
    expect(corrected.title).toBe('方案 B 完整落地');

    boards.close();
    await app.close();
  });
});

describe('Issue #66: Enhancement 2 — deterministic TTL archival independent of maintenance', () => {
  it('folds only closed notes past cutoff without LLM maintenance, coalesces daily batches, respects restoredAt, and honors off switch', async () => {
    const dir = tempDir();
    const dbUrl = join(dir, 'ttl.db');
    const h = createHarness({ databaseUrl: dbUrl });
    await h.service.initialize();
    await h.service.createMainSession({ agentId: 'claude', name: '团子' });

    // 关闭自动整理，验证 TTL 折叠完全独立于维护轮次运行。
    h.service.lifecycle.updateConfig({ autoMaintenance: false, foldClosedAfterHours: 12 });

    const running = await h.service.startTask({ title: '进行中任务', doneWhen: ['ok'] });
    const plan = h.service.planTask({ title: '未开工计划卡', doneWhen: ['ok'] });
    const needsUser = await h.service.startTask({ title: '需要拍板事项', doneWhen: ['ok'] });
    await h.service.reviewTask(needsUser.id, 'needs_user');
    const inReview = await h.service.startTask({ title: '待验收事项', doneWhen: ['ok'] });
    await h.service.reportTask(inReview.sessionId!, 'done', '好了');

    const closedOld1 = await h.service.startTask({ title: '旧已关闭 1', doneWhen: ['ok'] });
    await h.service.reviewTask(closedOld1.id, 'accepted');
    const closedOld2 = await h.service.startTask({ title: '旧已关闭 2', doneWhen: ['ok'] });
    await h.service.reviewTask(closedOld2.id, 'cancelled');
    const closedFresh = await h.service.startTask({ title: '刚关闭便签', doneWhen: ['ok'] });
    await h.service.reviewTask(closedFresh.id, 'accepted');

    const baseDay = Date.parse('2026-12-07T08:00:00.000Z');
    const rawDb = openDatabase(`${dbUrl}.assistant.db`);
    const backdate = rawDb.prepare('UPDATE assistant_tasks SET created_at = ?, updated_at = ?, closed_at = ? WHERE id = ?');
    // 把所有未关闭任务也改成 100 小时前，确保 TTL 绝不碰任何未关闭任务。
    const veryOld = new Date(baseDay - 100 * 3_600_000).toISOString();
    for (const id of [running.id, plan.id, needsUser.id, inReview.id]) {
      backdate.run(veryOld, veryOld, null, id);
    }
    // closedOld1 已关闭 20 小时；closedOld2 已关闭 10 小时（首次扫描未到期，3 小时后到期）；closedFresh 仅关闭 1 小时。
    const h20Ago = new Date(baseDay - 20 * 3_600_000).toISOString();
    const h10Ago = new Date(baseDay - 10 * 3_600_000).toISOString();
    const h1Ago = new Date(baseDay - 1 * 3_600_000).toISOString();
    backdate.run(h20Ago, h20Ago, h20Ago, closedOld1.id);
    backdate.run(h10Ago, h10Ago, h10Ago, closedOld2.id);
    backdate.run(h1Ago, h1Ago, h1Ago, closedFresh.id);
    rawDb.close();

    // 第一次扫描：只折叠 closedOld1；不发任何 maintenance LLM 轮次。
    await h.service.lifecycle.scan(baseDay);
    expect(h.runtime.dispatch.mock.calls.filter(call => call[5] === 'maintenance')).toHaveLength(0);
    expect(h.service.getTask(closedOld1.id)?.archivedAt).toBeTruthy();
    expect(h.service.getTask(closedOld2.id)?.archivedAt).toBeUndefined();
    expect(h.service.getTask(closedFresh.id)?.archivedAt).toBeUndefined();
    for (const id of [running.id, plan.id, needsUser.id, inReview.id]) {
      expect(h.service.getTask(id)?.archivedAt).toBeUndefined();
    }

    // 同一时间重复扫描幂等：不新增重复批次。
    await h.service.lifecycle.scan(baseDay + 60_000);
    expect(h.service.lifecycle.archiveView().batches).toHaveLength(1);
    const firstBatchId = h.service.lifecycle.archiveView().batches[0]!.id;
    expect(h.service.lifecycle.archiveView().batches[0]!.source).toBe('ttl');

    // 3 小时后仍在同一天（UTC），closedOld2 跨过 12h 门槛：合并到同一个当日 TTL 批次，避免批次刷屏。
    await h.service.lifecycle.scan(baseDay + 3 * 3_600_000);
    expect(h.service.getTask(closedOld2.id)?.archivedAt).toBeTruthy();
    const batchesAfterCoalesce = h.service.lifecycle.archiveView().batches;
    expect(batchesAfterCoalesce).toHaveLength(1);
    expect(batchesAfterCoalesce[0]!.id).toBe(firstBatchId);
    expect(batchesAfterCoalesce[0]!.taskIds).toEqual(expect.arrayContaining([closedOld1.id, closedOld2.id]));

    // 撤销折叠（取出整批）：记下 restoredAt；后续扫描不再把取出的便签重新归档。
    const undone = h.service.lifecycle.unarchiveNotes({ batchId: firstBatchId });
    expect(undone.restored).toEqual(expect.arrayContaining([closedOld1.id, closedOld2.id]));
    expect(h.service.getTask(closedOld1.id)?.restoredAt).toBeTruthy();
    await h.service.lifecycle.scan(baseDay + 4 * 3_600_000);
    expect(h.service.getTask(closedOld1.id)?.archivedAt).toBeUndefined();
    expect(h.service.getTask(closedOld2.id)?.archivedAt).toBeUndefined();

    // 当天晚些时候（12 小时后），之前未到期的 closedFresh 到期：因旧批次已撤销，新建独立批次只折叠 closedFresh。
    await h.service.lifecycle.scan(baseDay + 12 * 3_600_000);
    expect(h.service.getTask(closedFresh.id)?.archivedAt).toBeTruthy();
    expect(h.service.getTask(closedOld1.id)?.archivedAt).toBeUndefined();
    const activeTtlBatches = h.service.lifecycle.archiveView().batches.filter(b => b.source === 'ttl' && !b.undoneAt);
    expect(activeTtlBatches).toHaveLength(1);
    expect(activeTtlBatches[0]!.taskIds).toEqual([closedFresh.id]);

    // 关闭 autoFoldClosedNotes 开关后不再自动折叠新关闭的超期便签。
    h.service.lifecycle.updateConfig({ autoFoldClosedNotes: false });
    const closedOptOut = await h.service.startTask({ title: '关闭开关后到期', doneWhen: ['ok'] });
    await h.service.reviewTask(closedOptOut.id, 'accepted');
    const rawDb2 = openDatabase(`${dbUrl}.assistant.db`);
    rawDb2.prepare('UPDATE assistant_tasks SET closed_at = ?, updated_at = ? WHERE id = ?').run(veryOld, veryOld, closedOptOut.id);
    rawDb2.close();
    await h.service.lifecycle.scan(baseDay + 13 * 3_600_000);
    expect(h.service.getTask(closedOptOut.id)?.archivedAt).toBeUndefined();
  });
});

describe('Issue #66: Enhancement 3 — stale waiting age metadata and one-time stale review signal', () => {
  it('computes waiting age for needs_user and plan cards, fires one-time stale signal across restarts, and resets after new activity', async () => {
    const dir = tempDir();
    const dbUrl = join(dir, 'stale.db');
    const repos = createRepositories(':memory:');
    repositories.push(repos);

    const h1 = createHarness({ databaseUrl: dbUrl, repos });
    await h1.service.initialize();
    const main = await h1.service.createMainSession({ agentId: 'claude', name: '团子' });

    const plan = h1.service.planTask({ title: '等待审批的计划', doneWhen: ['确认范围'] });
    const waiting = await h1.service.startTask({ title: '等用户拍板', doneWhen: ['明确方案'] });
    await h1.service.reviewTask(waiting.id, 'needs_user');
    const running = await h1.service.startTask({ title: '正常运行中', doneWhen: ['完成'] });
    const runningSession = await repos.sessions.get(running.sessionId!);
    if (runningSession) {
      runningSession.state = 'thinking';
      await repos.sessions.save(runningSession);
    }

    const nowMs = Date.now();
    const h50Ago = new Date(nowMs - 50 * 3_600_000).toISOString();
    const rawDb = openDatabase(`${dbUrl}.assistant.db`);
    rawDb.prepare('UPDATE assistant_tasks SET created_at = ?, updated_at = ? WHERE id = ?').run(h50Ago, h50Ago, plan.id);
    rawDb.prepare('UPDATE assistant_tasks SET completed_at = ?, updated_at = ? WHERE id = ?').run(h50Ago, h50Ago, waiting.id);
    rawDb.close();

    // 更新计划卡的阶段标题不应把等待起点重置。
    h1.service.updateTask(plan.id, { stageTitle: '等待审批 · v2' });
    const planView = h1.service.getTask(plan.id, nowMs)!;
    const waitingView = h1.service.getTask(waiting.id, nowMs)!;
    const runningView = h1.service.getTask(running.id, nowMs)!;

    expect(resolveWaitingSince(planView)).toBe(h50Ago);
    expect(planView.waitingForMs).toBe(50 * 3_600_000);
    expect(planView.stale).toBe(true);
    expect(waitingView.waitingSince).toBe(h50Ago);
    expect(waitingView.waitingForMs).toBe(50 * 3_600_000);
    expect(waitingView.stale).toBe(true);
    expect(runningView.waitingSince).toBeUndefined();
    expect(runningView.waitingForMs).toBeUndefined();
    expect(runningView.stale).toBeUndefined();

    // 看板摘要同样透出 waitingSince / waitingForMs / stale。
    const boards = new BoardService({ repos, runtime: h1.runtime as never, assistant: h1.service });
    boards.ensureDefaultBoard();
    const hydrated = await boards.getHydratedBoard();
    const boardPlan = hydrated.columns.flatMap(c => c.items).find(i => i.entityId === plan.id);
    expect(boardPlan?.live.stale).toBe(true);
    expect(boardPlan?.live.waitingForMs).toBeGreaterThanOrEqual(49 * 3_600_000);
    boards.close();

    // 主会话快照包含等待超期提示。
    const snap = await h1.service.composePrompt(main, '在吗');
    expect(snap).toContain('等待审批 · v2');
    expect(snap).toContain('待复查');

    // 首次 scan：每个等待周期仅发送一次 stale_waiting 信号，不自动取消或归档。
    await h1.service.scan(nowMs);
    await h1.service.flushNow();
    const injected1 = h1.runtime.dispatch.mock.calls.filter(call => call[5] === 'injected');
    expect(injected1).toHaveLength(1);
    expect(injected1[0]![3]).toContain('[stale_waiting]');
    expect(injected1[0]![3]).toContain('等待审批 · v2');
    expect(injected1[0]![3]).toContain('等用户拍板');
    expect(h1.service.getTask(plan.id)?.state).toBe('review');
    expect(h1.service.getTask(waiting.id)?.state).toBe('needs_user');

    // 同一等待周期内多次 scan 不重复发信号。
    await h1.service.scan(nowMs + 2 * 3_600_000);
    await h1.service.flushNow();
    expect(h1.runtime.dispatch.mock.calls.filter(call => call[5] === 'injected')).toHaveLength(1);

    // 模拟 daemon 重启：重新构造 AssistantService 打开同一个数据库，依然不会重复发送 stale 信号。
    await h1.service.close();
    services.pop();
    const h2 = createHarness({ databaseUrl: dbUrl, repos });
    await h2.service.initialize();
    expect(h2.service.getTask(plan.id, nowMs)?.staleNotifiedAt).toBeTruthy();
    expect(h2.service.getTask(waiting.id, nowMs)?.staleNotifiedAt).toBeTruthy();
    await h2.service.scan(nowMs + 4 * 3_600_000);
    await h2.service.flushNow();
    expect(h2.runtime.dispatch.mock.calls.filter(call => call[5] === 'injected')).toHaveLength(0);

    // 新活动（appendTask）进入 running：停止提醒并清空去重标记；
    // 之后若再次进入 needs_user 且等待超过阈值，新的等待周期允许再发一次。
    await h2.service.appendTask(waiting.id, '补充方案继续推进');
    expect(h2.service.getTask(waiting.id)?.staleNotifiedAt).toBeUndefined();
    expect(h2.service.getTask(waiting.id)?.waitingSince).toBeUndefined();

    await h2.service.reviewTask(waiting.id, 'needs_user');
    const nextEpisodeBase = nowMs + 10 * 3_600_000;
    const rawDb2 = openDatabase(`${dbUrl}.assistant.db`);
    const nextEpisodeStart = new Date(nextEpisodeBase - 30 * 3_600_000).toISOString();
    rawDb2.prepare('UPDATE assistant_tasks SET completed_at = ?, updated_at = ? WHERE id = ?').run(nextEpisodeStart, nextEpisodeStart, waiting.id);
    rawDb2.close();

    await h2.service.scan(nextEpisodeBase);
    await h2.service.flushNow();
    const injected2 = h2.runtime.dispatch.mock.calls.filter(call => call[5] === 'injected');
    expect(injected2).toHaveLength(1);
    expect(injected2[0]![3]).toContain(waiting.id);
    expect(injected2[0]![3]).not.toContain(plan.id);

    // 关闭开关 staleWaitingSignal=false：新的超期计划卡不再触发信号，但仍保留 waitingForMs / stale 展示信息。
    h2.service.lifecycle.updateConfig({ staleWaitingSignal: false });
    const planQuiet = h2.service.planTask({ title: '静默计划', doneWhen: ['ok'] });
    const rawDb3 = openDatabase(`${dbUrl}.assistant.db`);
    rawDb3.prepare('UPDATE assistant_tasks SET created_at = ?, updated_at = ? WHERE id = ?').run(h50Ago, h50Ago, planQuiet.id);
    rawDb3.close();
    expect(computeTaskWaiting(h2.service.getTask(planQuiet.id, nowMs)!, { nowMs, staleAfterHours: 24 })?.stale).toBe(true);
    await h2.service.scan(nextEpisodeBase + 3_600_000);
    await h2.service.flushNow();
    expect(h2.runtime.dispatch.mock.calls.filter(call => call[5] === 'injected')).toHaveLength(1);
  });
});

describe('Issue #66: Enhancement 4 — structured supersession & external reference on closure', () => {
  it('validates internal task refs and external HTTP(S) URLs strictly', () => {
    const existing = { id: 'atask_new', title: '新任务' } as Parameters<typeof resolveClosureSupersession>[2] extends (id: string) => infer R ? NonNullable<R> : never;
    const lookup = (id: string) => (id === 'atask_new' ? existing : undefined);

    expect(resolveClosureSupersession('atask_old', { supersededBy: 'atask_new' }, lookup)).toEqual({
      supersededBy: { kind: 'task', id: 'atask_new' }
    });
    expect(resolveClosureSupersession('atask_old', {
      supersededBy: 'https://github.com/coding-ax/agent-dock/issues/66',
      externalRef: 'GH-66'
    }, lookup)).toEqual({
      supersededBy: { kind: 'external', url: 'https://github.com/coding-ax/agent-dock/issues/66', id: 'GH-66' },
      externalRef: 'GH-66'
    });

    expect(() => resolveClosureSupersession('atask_old', { supersededBy: 'atask_old' }, lookup)).toThrow('不能标记为被自己取代');
    expect(() => resolveClosureSupersession('atask_old', { supersededBy: 'atask_missing' }, lookup)).toThrow('取代目标事项不存在');
    expect(() => resolveClosureSupersession('atask_old', { supersededBy: 'javascript:alert(1)' }, lookup)).toThrow('http:// 或 https://');
    expect(() => resolveClosureSupersession('atask_old', { supersededBy: 'file:///etc/passwd' }, lookup)).toThrow('http:// 或 https://');
    expect(() => resolveClosureSupersession('atask_old', { supersededBy: 'https://user:pass@example.com/1' }, lookup)).toThrow('用户名或密码');
    expect(() => resolveClosureSupersession('atask_old', { supersededBy: 'not-a-task-or-url' }, lookup)).toThrow('事项 ID');
    expect(() => resolveClosureSupersession('atask_old', { externalRef: 'javascript:alert(1)' }, lookup)).toThrow('http:// 或 https://');
    expect(() => resolveClosureSupersession('atask_old', {
      supersededBy: 'https://github.com/coding-ax/agent-dock/issues/92',
      supersededByTaskId: 'atask_new'
    }, lookup)).toThrow(expect.objectContaining({ code: 'INVALID_ASSISTANT_INPUT' }));
    expect(() => resolveClosureSupersession('atask_old', {
      supersededBy: { kind: 'external', url: 'https://github.com/coding-ax/agent-dock/issues/92' },
      supersededByTaskId: 'atask_new'
    }, lookup)).toThrow(expect.objectContaining({ code: 'INVALID_ASSISTANT_INPUT' }));
    expect(resolveClosureSupersession('atask_old', {
      supersededBy: 'atask_new',
      supersededByTaskId: 'atask_new'
    }, lookup)).toEqual({
      supersededBy: { kind: 'task', id: 'atask_new' }
    });
  });

  it('persists supersession across API/CLI readback and daemon restart, rejects invalid verdicts, and clears on reopen', async () => {
    const dir = tempDir();
    const dbUrl = join(dir, 'superseded.db');
    const repos = createRepositories(':memory:');
    repositories.push(repos);

    const h1 = createHarness({ databaseUrl: dbUrl, repos });
    await h1.service.initialize();
    const main = await h1.service.createMainSession({ agentId: 'claude', name: '团子' });
    const app = Fastify();
    registerAssistantRoutes(app, h1.service);

    const oldTask = await h1.service.startTask({ title: '旧调研事项', doneWhen: ['有结论'] });
    const newTask = await h1.service.startTask({ title: '新实现事项', doneWhen: ['有测试'] });
    const extTask = await h1.service.startTask({ title: '转交外部跟踪', doneWhen: ['已建单'] });

    // 非 cancelled verdict 不允许传 supersededBy。
    const badReview = await app.inject({
      method: 'POST',
      url: `/api/assistant/tasks/${oldTask.id}/review`,
      payload: { verdict: 'accepted', supersededBy: newTask.id, from: main.id }
    });
    expect(badReview.statusCode).toBe(400);

    // review --verdict cancelled --superseded-by <task-id>
    const reviewRes = await app.inject({
      method: 'POST',
      url: `/api/assistant/tasks/${oldTask.id}/review`,
      payload: { verdict: 'cancelled', note: '合并到新实现', supersededBy: newTask.id, from: main.id }
    });
    expect(reviewRes.statusCode).toBe(200);
    expect(reviewRes.json().task.supersededBy).toEqual({ kind: 'task', id: newTask.id });

    // cancel --superseded-by <url> --external-ref <ref>
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/assistant/tasks/${extTask.id}/cancel`,
      payload: {
        reason: '转交 GitHub Issue 跟踪',
        supersededBy: 'https://github.com/coding-ax/agent-dock/issues/66',
        externalRef: 'GH-66',
        from: main.id
      }
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().task).toMatchObject({
      state: 'closed',
      outcome: 'cancelled',
      supersededBy: { kind: 'external', url: 'https://github.com/coding-ax/agent-dock/issues/66', id: 'GH-66' },
      externalRef: 'GH-66'
    });

    // GET /api/assistant/tasks/:id 返回 supersededBy 与 supersededByTask 摘要。
    const getOld = await app.inject({ method: 'GET', url: `/api/assistant/tasks/${oldTask.id}` });
    expect(getOld.statusCode).toBe(200);
    expect(getOld.json().supersededByTask).toMatchObject({ id: newTask.id, title: '新实现事项' });

    // CLI 格式化展示取代去向（已取消的计划卡也不再误显示为 plan / 计划待确认）。
    expect(formatTask(getOld.json().task)).toContain(`取代去向：事项 ${newTask.id}`);
    expect(formatTask(cancelRes.json().task)).toContain('https://github.com/coding-ax/agent-dock/issues/66');
    const cancelledPlan = { ...cancelRes.json().task, plan: true };
    expect(formatTask(cancelledPlan)).toContain('状态：closed');
    expect(formatTasks([cancelledPlan])).toContain('[closed]');

    // 模拟 daemon 重启：元数据完整存活。
    await app.close();
    await h1.service.close();
    services.pop();

    const h2 = createHarness({ databaseUrl: dbUrl, repos });
    await h2.service.initialize();
    expect(h2.service.getTask(oldTask.id)?.supersededBy).toEqual({ kind: 'task', id: newTask.id });
    expect(h2.service.getTask(extTask.id)?.supersededBy).toEqual({
      kind: 'external',
      url: 'https://github.com/coding-ax/agent-dock/issues/66',
      id: 'GH-66'
    });
    expect(h2.service.getTask(extTask.id)?.externalRef).toBe('GH-66');

    // 通过 appendTask 重开已取消任务：自动清空 supersession 元数据并持久化。
    const reopened = await h2.service.appendTask(oldTask.id, '重新开启继续做');
    expect(reopened.state).toBe('running');
    expect(reopened.supersededBy).toBeUndefined();
    expect(reopened.externalRef).toBeUndefined();
    expect(h2.service.getTask(oldTask.id)?.supersededBy).toBeUndefined();

    // 再次重启验证清空已落库。
    await h2.service.close();
    services.pop();
    const h3 = createHarness({ databaseUrl: dbUrl, repos });
    await h3.service.initialize();
    expect(h3.service.getTask(oldTask.id)?.supersededBy).toBeUndefined();
    expect(h3.service.getTask(oldTask.id)?.externalRef).toBeUndefined();
  });

  it('wires new CLI commands and flags for task update/append/review/cancel and maintenance config', async () => {
    const handlers = {
      taskUpdate: vi.fn(),
      taskAppend: vi.fn(),
      taskReview: vi.fn(),
      taskCancel: vi.fn(),
      maintenanceConfig: vi.fn()
    };
    const run = (args: string[]) => createCliProgram('0.0.0', handlers).parseAsync(['node', 'agent-dock', ...args]);

    await run(['task', 'update', 'atask_1', '--stage', '实现阶段', '--title', '原任务修正']);
    expect(handlers.taskUpdate).toHaveBeenLastCalledWith('atask_1', expect.objectContaining({ stage: '实现阶段', title: '原任务修正' }));

    await run(['task', 'update', 'atask_1', '--clear-stage']);
    expect(handlers.taskUpdate).toHaveBeenLastCalledWith('atask_1', expect.objectContaining({ clearStage: true }));

    await run(['task', 'append', 'atask_1', '--text', '补测试', '--stage', '回归测试']);
    expect(handlers.taskAppend).toHaveBeenLastCalledWith('atask_1', expect.objectContaining({ text: '补测试', stage: '回归测试' }));

    await run(['task', 'review', 'atask_1', '--verdict', 'cancelled', '--superseded-by', 'atask_2', '--external-ref', 'GH-66']);
    expect(handlers.taskReview).toHaveBeenLastCalledWith('atask_1', expect.objectContaining({
      verdict: 'cancelled',
      supersededBy: 'atask_2',
      externalRef: 'GH-66'
    }));

    await run(['task', 'cancel', 'atask_1', '--reason', '重复', '--superseded-by', 'https://example.com/1', '--external-ref', 'TICKET-1']);
    expect(handlers.taskCancel).toHaveBeenLastCalledWith('atask_1', expect.objectContaining({
      reason: '重复',
      supersededBy: 'https://example.com/1',
      externalRef: 'TICKET-1'
    }));

    await run(['maintenance', 'config', '--no-auto-fold', '--no-stale-signal', '--stale-after-hours', '48']);
    expect(handlers.maintenanceConfig).toHaveBeenLastCalledWith(expect.objectContaining({
      autoFold: false,
      staleSignal: false,
      staleAfterHours: '48'
    }));
  });
});
