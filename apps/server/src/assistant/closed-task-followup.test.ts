import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  ASSISTANT_REPLY_ORIGIN,
  now,
  TASK_RECOVERY_ORIGIN,
  type AgentConfig,
  type AgentEvent,
  type RepositoryBundle,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { buildApp } from '../app.js';
import { BoardService } from '../boards/service.js';
import { writeState } from '../daemon/daemon.js';
import type { NodeService } from '../nodes/service.js';
import { OutputPluginService } from '../output-plugins/service.js';
import { runSessionList } from '../session-cli.js';
import { runTaskAdopt, runTaskReopen } from './cli.js';
import {
  AssistantService,
  buildMainSystemPrompt,
  buildSuperagentRolePrompt,
  buildTaskPrompt,
  detectClosedTaskUserFollowUp,
  isClosedTaskFollowUpTrigger,
  isUserStopped,
  isUserTextPaused
} from './service.js';
import { AssistantStore } from './store.js';
import { analyzeSideSessionUserState } from './user-pause.js';

const tempDirs: string[] = [];
const activeServices: AssistantService[] = [];
const activeRepos: RepositoryBundle[] = [];
const activeServers: Server[] = [];

function makeTempDir(prefix = 'agentdock-issue191-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const service of activeServices.splice(0)) {
    await service.close().catch(() => undefined);
  }
  await Promise.all(activeServers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  for (const repos of activeRepos.splice(0)) {
    repos.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(options: { databaseUrl?: string; nodes?: NodeService } = {}) {
  const root = makeTempDir();
  const databaseUrl = options.databaseUrl ?? join(root, 'agentdock.db');
  const repos = createRepositories(databaseUrl);
  activeRepos.push(repos);

  const tasksBySession = new Map<string, TaskRecord[]>();
  const statusListeners = new Set<(event: { sessionId: string; state: Session['state']; error?: string }) => void>();
  let sideSeq = 0;

  const runtime = {
    listAgents: vi.fn(async (): Promise<AgentConfig[]> => [{
      id: 'claude',
      name: 'Claude Code',
      command: 'claude',
      args: [],
      protocol: 'acp',
      env: {},
      permissionMode: 'full-trust',
      timeout: 600_000,
      capabilities: { pause: false, resume: true },
      builtin: true
    }]),
    listSessions: vi.fn(async () => repos.sessions.list()),
    getSession: vi.fn(async (id: string) => repos.sessions.get(id)),
    getTasks: vi.fn(async (sessionId: string) => {
      const live = tasksBySession.get(sessionId);
      if (live) return live;
      return repos.tasks.listBySession(sessionId);
    }),
    start: vi.fn(async (input: {
      agentId: string;
      cwd?: string;
      model?: string;
      reasoningEffort?: string;
      source?: string;
      sourceId?: string;
      systemPrompt?: string;
      orchestrationDepth?: number;
    }) => {
      sideSeq += 1;
      const stamp = now();
      const session: Session = {
        id: `${input.source === 'assistant-main' ? 'ses_main' : 'ses_side'}_${sideSeq}`,
        agentId: input.agentId,
        state: 'idle',
        cwd: input.cwd ?? root,
        ...(input.model ? { model: input.model } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.source ? { source: input.source } : {}),
        ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
        ...(input.orchestrationDepth !== undefined ? { orchestrationDepth: input.orchestrationDepth } : {}),
        runId: `run_${sideSeq}`,
        createdAt: stamp,
        updatedAt: stamp
      };
      await repos.sessions.save(session);
      return session;
    }),
    dispatch: vi.fn(async (sessionId: string, prompt: string, _mode?: 'queue' | 'interrupt', sentPrompt?: string, _risk?: unknown, origin?: string) => {
      const stamp = now();
      const list = tasksBySession.get(sessionId) ?? await repos.tasks.listBySession(sessionId);
      const record: TaskRecord = {
        id: `rtask_${sessionId}_${list.length + 1}`,
        sessionId,
        prompt,
        ...(sentPrompt ? { sentPrompt } : {}),
        status: 'queued',
        ...(origin ? { origin } : {}),
        createdAt: stamp,
        updatedAt: stamp
      };
      const updated = [...list, record];
      tasksBySession.set(sessionId, updated);
      await repos.tasks.save(record);
      return record;
    }),
    updateQueued: vi.fn(async (sessionId: string, taskId: string, prompt: string, sentPrompt?: string) => {
      const list = tasksBySession.get(sessionId) ?? [];
      const target = list.find(item => item.id === taskId);
      if (target) {
        target.prompt = prompt;
        if (sentPrompt !== undefined) target.sentPrompt = sentPrompt;
        await repos.tasks.save(target);
      }
    }),
    stop: vi.fn(async (sessionId: string) => {
      const session = await repos.sessions.get(sessionId);
      if (session) {
        session.state = 'stopped';
        session.updatedAt = now();
        await repos.sessions.save(session);
      }
    }),
    restart: vi.fn(async (sessionId: string) => {
      const session = await repos.sessions.get(sessionId);
      if (!session) throw new Error('missing');
      session.state = 'idle';
      session.updatedAt = now();
      await repos.sessions.save(session);
      return session;
    }),
    onStatus: vi.fn((listener: (event: { sessionId: string; state: Session['state']; error?: string }) => void) => {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    }),
    onEvent: vi.fn(() => () => undefined)
  };

  const outputPlugins = new OutputPluginService({
    config: repos.config,
    channelMappings: repos.channelMappings,
    runtime: {
      getSession: id => repos.sessions.get(id),
      getTasks: id => runtime.getTasks(id),
      dispatch: (id, prompt, mode, agentPrompt, riskPolicy, origin) =>
        runtime.dispatch(id, prompt, mode, agentPrompt, riskPolicy, origin)
    },
    disableLocalPlugins: true
  });

  const mutations: Array<{ id: string; state: string; round: number; archivedAt?: string }> = [];
  const service = new AssistantService({
    databaseUrl,
    runtime: runtime as unknown as AgentDockRuntime,
    repos,
    outputPlugins,
    ...(options.nodes ? { nodes: options.nodes } : {}),
    onTaskMutated: task => mutations.push({ id: task.id, state: task.state, round: task.round, archivedAt: task.archivedAt })
  });
  activeServices.push(service);

  return { root, databaseUrl, repos, runtime, service, mutations, tasksBySession };
}

async function seedSession(repos: RepositoryBundle, overrides: Partial<Session> & { id: string }): Promise<Session> {
  const stamp = now();
  const session: Session = {
    agentId: 'claude',
    state: 'idle',
    cwd: '/tmp/workspace',
    runId: `run_${overrides.id}`,
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides
  };
  await repos.sessions.save(session);
  return (await repos.sessions.get(session.id))!;
}

async function markSessionTasksDone(repos: RepositoryBundle, tasksBySession: Map<string, TaskRecord[]>, sessionId: string) {
  const list = tasksBySession.get(sessionId) ?? await repos.tasks.listBySession(sessionId);
  for (const item of list) {
    if (item.status === 'queued' || item.status === 'running') {
      item.status = 'completed';
      item.updatedAt = now();
      await repos.tasks.save(item);
    }
  }
}

describe('Issue #191: closed side-task direct user follow-up auto-reopen & silent reopen', () => {
  it('auto-reopens a closed task on direct Web /api/sessions/:id/send, restores Board & <agentdock-context>, supervises completion, and supports multi-cycle re-closing', async () => {
    const { databaseUrl, repos, runtime, service, mutations, tasksBySession } = createHarness();
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    const boards = new BoardService({ repos, runtime: runtime as unknown as AgentDockRuntime, assistant: service });
    const app = await buildApp(runtime as unknown as AgentDockRuntime, { assistant: service, boards });

    try {
      // 1. 派活 -> 完成 -> 主会话验收关闭
      const task = await service.startTask({ title: '实现指标导出', doneWhen: ['单测通过'], agentId: 'claude' });
      const sideId = task.sessionId!;
      await markSessionTasksDone(repos, tasksBySession, sideId);
      await repos.events.append({ id: 'ev_1', sessionId: sideId, sequence: 1, type: 'text', timestamp: now(), data: { role: 'user', text: buildTaskPrompt(task), taskId: `rtask_${sideId}_1` } });
      await repos.events.append({ id: 'ev_2', sessionId: sideId, sequence: 2, type: 'text', timestamp: now(), data: { role: 'assistant', text: '第一阶段已完成，单测通过。' } });
      await service.handleStatus({ sessionId: sideId, state: 'completed' });
      await service.flushNow();

      const closed = await service.reviewTask(task.id, 'accepted', [{ criterion: '单测通过', met: true, evidence: 'passed' }], '第一阶段验收通过');
      expect(closed.state).toBe('closed');
      expect(closed.outcome).toBe('accepted');
      expect(closed.closedAt).toBeTruthy();
      expect(closed.round).toBe(0);

      // 关闭态核验：看板进行中为 0、主会话快照不可见、session list 标 reopenable=true、默认 adopt 给出 task reopen 提示
      const boardClosed = await boards.getHydratedBoard();
      expect(boardClosed.summary.running).toBe(0);
      expect(boardClosed.summary.done).toBe(1);
      const closedContext = await service.composePrompt(main, '现在有哪些任务在跑？');
      expect(closedContext).not.toContain(task.id);
      const listJson = JSON.parse(await runSessionList({ database: databaseUrl, json: true })) as Array<{ id: string; adopted: boolean; adoptable: boolean; reopenable: boolean; taskId: string | null; taskState: string | null }>;
      expect(listJson.find(item => item.id === sideId)).toMatchObject({
        adopted: true,
        adoptable: false,
        reopenable: true,
        taskId: task.id,
        taskState: 'closed'
      });
      await expect(service.adoptSession({ sessionId: sideId, from: main.id })).rejects.toThrow(/task reopen/);

      // 2. 用户直接在 Web 打开原侧边会话发送新指令（无 origin）
      const sendRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sideId}/send`,
        payload: { prompt: '请继续第二阶段：补齐 CSV 导出与边界测试', mode: 'queue' }
      });
      expect(sendRes.statusCode).toBe(202);
      const dispatchedTaskId = (sendRes.json() as { task: { id: string } }).task.id;

      // 发送成功后便签立即原子重开为 running（round 0 -> 1，outcome/closedAt 清空）
      const reopened = service.getTask(task.id)!;
      expect(reopened.state).toBe('running');
      expect(reopened.round).toBe(1);
      expect(reopened.outcome).toBeUndefined();
      expect(reopened.closedAt).toBeUndefined();
      expect(reopened.runStartedAt).toBeTruthy();

      // 看板立即进入「进行中」，主会话 <agentdock-context> 立即可见
      const boardRunning = await boards.getHydratedBoard();
      expect(boardRunning.summary.running).toBe(1);
      const runningContext = await service.composePrompt(main, '现在有哪些任务在跑？');
      expect(runningContext).toContain(task.id);
      expect(runningContext).toContain('进行中');

      // 随后到达的 thinking / running_tool 事件严格幂等，不重复递增 round 或重复刷 mutation
      const mutationsAfterSend = mutations.length;
      await repos.events.append({ id: 'ev_3', sessionId: sideId, sequence: 3, type: 'text', timestamp: now(), data: { role: 'user', text: '请继续第二阶段：补齐 CSV 导出与边界测试', taskId: dispatchedTaskId } });
      await service.handleStatus({ sessionId: sideId, state: 'thinking' });
      await service.handleStatus({ sessionId: sideId, state: 'running_tool' });
      expect(service.getTask(task.id)?.round).toBe(1);
      expect(mutations.length).toBe(mutationsAfterSend);

      // 权限确认能正常触发 [needs_you] 督办
      await markSessionTasksDone(repos, tasksBySession, main.id);
      const dispatchesBeforePerm = runtime.dispatch.mock.calls.length;
      await service.handleStatus({ sessionId: sideId, state: 'waiting_for_permission' });
      await service.flushNow();
      expect(runtime.dispatch.mock.calls.length).toBe(dispatchesBeforePerm + 1);
      expect(String(runtime.dispatch.mock.calls.at(-1)![3])).toContain('[needs_you]');

      // 第二阶段完成后立刻触发 [review] 督办（不被第一阶段 10 分钟节流吞掉）并透传用户原话与助手摘要
      await markSessionTasksDone(repos, tasksBySession, main.id);
      await markSessionTasksDone(repos, tasksBySession, sideId);
      await repos.events.append({ id: 'ev_4', sessionId: sideId, sequence: 4, type: 'text', timestamp: now(), data: { role: 'assistant', text: 'CSV 导出与 8 条边界单测全部通过。' } });
      const dispatchesBeforeReview = runtime.dispatch.mock.calls.length;
      await service.handleStatus({ sessionId: sideId, state: 'completed' });
      await service.flushNow();
      expect(service.getTask(task.id)?.state).toBe('review');
      expect(runtime.dispatch.mock.calls.length).toBe(dispatchesBeforeReview + 1);
      const reviewSignal = String(runtime.dispatch.mock.calls.at(-1)![3]);
      expect(reviewSignal).toContain('[review]');
      expect(reviewSignal).toContain('侧边会话最新用户原话：请继续第二阶段：补齐 CSV 导出与边界测试');
      expect(reviewSignal).toContain('最后回复摘要：CSV 导出与 8 条边界单测全部通过。');

      // 3. 再次验收关闭后，第三轮直接追问仍可干净重开（round 1 -> 2）
      const closedAgain = await service.reviewTask(task.id, 'accepted', [{ criterion: '单测通过', met: true, evidence: '8/8' }]);
      expect(closedAgain.state).toBe('closed');
      expect(closedAgain.round).toBe(1);

      const thirdSend = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sideId}/send`,
        payload: { prompt: '第三阶段：顺手补一下文档说明', mode: 'queue' }
      });
      expect(thirdSend.statusCode).toBe(202);
      expect(service.getTask(task.id)).toMatchObject({ state: 'running', round: 2 });
    } finally {
      await app.close();
      boards.close();
    }
  });

  it('auto-reopens via handleStatus, scan(), human card clicks, and reportTask, and unarchives auto-archived notes while refusing archived sessions', async () => {
    const { repos, runtime, service, tasksBySession } = createHarness();
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    // 1. 验收关闭 + 自动折叠进归档区 -> 飞书/非 HTTP 入口直接续聊 -> handleStatus('thinking') 自动重开并解除归档
    const task1 = await service.startTask({ title: '已归档便签自动重开', doneWhen: ['完成'], agentId: 'claude' });
    const side1 = task1.sessionId!;
    await markSessionTasksDone(repos, tasksBySession, side1);
    await service.reviewTask(task1.id, 'accepted', [{ criterion: '完成', met: true, evidence: 'ok' }]);
    const archiveBatch = service.lifecycle.archiveNotes({ taskIds: [task1.id], source: 'ttl', reason: '超期自动折叠' });
    expect(archiveBatch?.taskIds).toEqual([task1.id]);
    expect(service.getTask(task1.id)?.archivedAt).toBeTruthy();

    // 验证 slim 状态里原本属于归档计数
    const app = await buildApp(runtime as unknown as AgentDockRuntime, { assistant: service });
    try {
      const slimBefore = (await app.inject({ method: 'GET', url: '/api/assistant/state?view=slim' })).json() as { tasks: Array<{ id: string }>; archivedTaskCount: number };
      expect(slimBefore.tasks.some(t => t.id === task1.id)).toBe(false);
      expect(slimBefore.archivedTaskCount).toBe(1);

      const afterCloseStamp = new Date(Date.now() + 1_000).toISOString();
      await repos.events.append({ id: 'ev_lark_1', sessionId: side1, sequence: 10, type: 'text', timestamp: afterCloseStamp, data: { role: 'user', text: '再帮我查下线上指标', origin: 'lark', taskId: 'rtask_lark_followup' } });
      await repos.tasks.save({ id: 'rtask_lark_followup', sessionId: side1, prompt: '再帮我查下线上指标', status: 'running', origin: 'lark', createdAt: afterCloseStamp, updatedAt: afterCloseStamp });

      await service.handleStatus({ sessionId: side1, state: 'thinking' });
      const reopened1 = service.getTask(task1.id)!;
      expect(reopened1.state).toBe('running');
      expect(reopened1.round).toBe(1);
      expect(reopened1.archivedAt).toBeUndefined();
      expect(reopened1.archiveBatchId).toBeUndefined();
      // 自动重开不钉死 restoredAt，后续再次关闭后仍允许正常按 TTL 归档
      expect(reopened1.restoredAt).toBeUndefined();

      const slimAfter = (await app.inject({ method: 'GET', url: '/api/assistant/state?view=slim' })).json() as { tasks: Array<{ id: string; state: string }>; archivedTaskCount: number };
      expect(slimAfter.tasks.find(t => t.id === task1.id)?.state).toBe('running');
      expect(slimAfter.archivedTaskCount).toBe(0);
    } finally {
      await app.close();
    }

    // 2. scan() 兜底发现已关闭便签对应的活跃侧边会话并自动重开
    const task2 = await service.startTask({ title: 'scan 兜底重开', doneWhen: ['完成'], agentId: 'claude' });
    const side2 = task2.sessionId!;
    await markSessionTasksDone(repos, tasksBySession, side2);
    await service.reviewTask(task2.id, 'accepted', [{ criterion: '完成', met: true, evidence: 'ok' }]);

    const scanFollowTs = new Date(Date.now() + 1_000).toISOString();
    const s2 = (await repos.sessions.get(side2))!;
    s2.state = 'running_tool';
    s2.updatedAt = scanFollowTs;
    await repos.sessions.save(s2);
    await repos.events.append({ id: 'ev_scan_u', sessionId: side2, sequence: 2, type: 'text', timestamp: scanFollowTs, data: { role: 'user', text: '顺便把日志格式也统一一下', taskId: 'rtask_scan_u' } });
    await repos.tasks.save({ id: 'rtask_scan_u', sessionId: side2, prompt: '顺便把日志格式也统一一下', status: 'running', createdAt: scanFollowTs, updatedAt: scanFollowTs });

    await service.scan();
    expect(service.getTask(task2.id)).toMatchObject({ state: 'running', round: 1 });

    // 3. 人类在 Web 端点击交互卡片（source=web）触发重开；reportTask 在 handleStatus 尚未到达前也能先重开再汇报
    const task3 = await service.startTask({ title: '交互卡与提前汇报', doneWhen: ['完成'], agentId: 'claude' });
    const side3 = task3.sessionId!;
    await markSessionTasksDone(repos, tasksBySession, side3);
    await service.reviewTask(task3.id, 'accepted', [{ criterion: '完成', met: true, evidence: 'ok' }]);

    const cardTs = new Date(Date.now() + 1_000).toISOString();
    await repos.events.append({
      id: 'ev_card_web',
      sessionId: side3,
      sequence: 3,
      type: 'text',
      timestamp: cardTs,
      data: { role: 'user', text: JSON.stringify({ source: 'web', answers: [{ questionId: 'q1', values: ['opt_a'] }] }), origin: ASK_USER_QUESTION_ANSWER_ORIGIN, taskId: 'rtask_card_web' }
    });
    await repos.tasks.save({
      id: 'rtask_card_web',
      sessionId: side3,
      prompt: JSON.stringify({ source: 'web', answers: [{ questionId: 'q1', values: ['opt_a'] }] }),
      status: 'running',
      origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
      createdAt: cardTs,
      updatedAt: cardTs
    });
    await service.reportTask(side3, 'done', '已按网页卡片选择落地', 'vitest 10/10');
    expect(service.getTask(task3.id)).toMatchObject({ state: 'review', round: 1 });

    // 4. 已归档侧边会话（session.archivedAt）绝不自动重开，也不允许静默 reopen
    const task4 = await service.startTask({ title: '已归档会话保护', doneWhen: ['完成'], agentId: 'claude' });
    const side4 = task4.sessionId!;
    await markSessionTasksDone(repos, tasksBySession, side4);
    await service.reviewTask(task4.id, 'accepted', [{ criterion: '完成', met: true, evidence: 'ok' }]);
    const archivedSession = (await repos.sessions.get(side4))!;
    archivedSession.archivedAt = now();
    archivedSession.state = 'thinking';
    await repos.sessions.save(archivedSession);
    await repos.events.append({ id: 'ev_arch_u', sessionId: side4, sequence: 5, type: 'text', timestamp: new Date(Date.now() + 2_000).toISOString(), data: { role: 'user', text: '不应该重开' } });

    await service.handleStatus({ sessionId: side4, state: 'thinking' });
    await service.scan();
    expect(service.getTask(task4.id)?.state).toBe('closed');
    await expect(service.reopenTask(task4.id)).rejects.toMatchObject({ code: 'SESSION_ARCHIVED', statusCode: 409 });
  });

  it('never falsely reopens closed tasks on stale pre-close events, system/internal origins, assistant replies, or legacy pre-close messages', async () => {
    const { repos, runtime, service, tasksBySession } = createHarness();
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    const app = await buildApp(runtime as unknown as AgentDockRuntime, { assistant: service });
    try {
      // 1. 关闭前同毫秒的直接用户发言 -> 关闭记录 closedTurnMarker -> 迟到的 running_tool/thinking 绝不误重开
      const task1 = await service.startTask({ title: '同毫秒迟到状态防误触', doneWhen: ['完成'], agentId: 'claude' });
      const side1 = task1.sessionId!;
      await markSessionTasksDone(repos, tasksBySession, side1);
      const sameStamp = now();
      await repos.events.append({ id: 'ev_pre_close', sessionId: side1, sequence: 2, type: 'text', timestamp: sameStamp, data: { role: 'user', text: '第一阶段最后一句', taskId: 'rtask_pre_close' } });
      await repos.tasks.save({ id: 'rtask_pre_close', sessionId: side1, prompt: '第一阶段最后一句', status: 'running', createdAt: sameStamp, updatedAt: sameStamp });
      const closed1 = await service.reviewTask(task1.id, 'accepted', [{ criterion: '完成', met: true, evidence: 'ok' }]);
      expect(closed1.closedTurnMarker).toBe('task:rtask_pre_close');

      await service.handleStatus({ sessionId: side1, state: 'running_tool' });
      await service.handleStatus({ sessionId: side1, state: 'thinking' });
      expect(service.getTask(task1.id)?.state).toBe('closed');

      // 2. 系统内部消息与非用户来源（schedule / recovery / maintenance / handoff / injected / webhook / sources-router / system / board-mention / assistant_reply）绝不误重开
      const nonUserOrigins = [
        'schedule',
        TASK_RECOVERY_ORIGIN,
        'maintenance',
        'handoff',
        'injected',
        'webhook',
        'sources-router',
        'system',
        'board-mention',
        ASSISTANT_REPLY_ORIGIN
      ];
      let seq = 10;
      for (const origin of nonUserOrigins) {
        expect(isClosedTaskFollowUpTrigger('系统后台任务消息', origin), `origin ${origin} must not trigger`).toBe(false);
        const res = await app.inject({
          method: 'POST',
          url: `/api/sessions/${side1}/send`,
          payload: { prompt: `系统消息 ${origin}`, mode: 'queue', origin }
        });
        expect(res.statusCode).toBe(202);
        const sysTs = new Date(Date.now() + seq * 1000).toISOString();
        await repos.events.append({ id: `ev_sys_${seq}`, sessionId: side1, sequence: seq, type: 'text', timestamp: sysTs, data: { role: 'user', text: `系统消息 ${origin}`, origin, taskId: `rtask_sys_${seq}` } });
        seq += 1;
        await service.handleStatus({ sessionId: side1, state: 'thinking' });
        expect(service.getTask(task1.id)?.state, `origin ${origin} must keep task closed`).toBe('closed');
      }

      // 3. 取消任务后残留的 running_tool 事件绝不误重开
      const task2 = await service.startTask({ title: '取消后迟到事件保护', doneWhen: ['完成'], agentId: 'claude' });
      const side2 = task2.sessionId!;
      await service.cancelTask(task2.id, '改为其他方案', { externalRef: 'GH-191' });
      await service.handleStatus({ sessionId: side2, state: 'running_tool' });
      expect(service.getTask(task2.id)?.state).toBe('closed');
      expect(service.getTask(task2.id)?.outcome).toBe('cancelled');

      // 4. 历史老库兼容（无 closed_turn_marker 列）：平滑迁移且关闭前旧消息不误重开，关闭后新消息正常重开
      const legacyDir = makeTempDir('agentdock-legacy-191-');
      const legacyBase = join(legacyDir, 'dock.db');
      const legacyAssistantDb = `${legacyBase}.assistant.db`;
      const raw = new Database(legacyAssistantDb);
      const tBefore = '2026-12-20T08:00:00.000Z';
      const tClosed = '2026-12-20T09:00:00.000Z';
      const tAfter = '2026-12-20T10:00:00.000Z';
      raw.exec(`
        CREATE TABLE assistant_tasks (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
          done_when TEXT NOT NULL DEFAULT '[]', expect_minutes INTEGER,
          state TEXT NOT NULL, round INTEGER NOT NULL DEFAULT 0,
          session_id TEXT, agent_id TEXT, cwd TEXT, plan INTEGER NOT NULL DEFAULT 0,
          outcome TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
        );
      `);
      raw.prepare(`
        INSERT INTO assistant_tasks (id, title, notes, done_when, state, round, session_id, agent_id, plan, outcome, created_at, updated_at, closed_at)
        VALUES ('atask_legacy_1', '历史已关闭便签', '', '["完成"]', 'closed', 0, 'ses_legacy_side', 'claude', 0, 'accepted', ?, ?, ?)
      `).run(tBefore, tClosed, tClosed);
      raw.close();

      // 验证增量迁移幂等且保留原记录
      const migratedStore = new AssistantStore(legacyAssistantDb);
      expect(migratedStore.getTask('atask_legacy_1')).toMatchObject({ id: 'atask_legacy_1', state: 'closed', closedAt: tClosed });
      expect(migratedStore.getTask('atask_legacy_1')?.closedTurnMarker).toBeUndefined();
      migratedStore.close();

      const legacyH = createHarness({ databaseUrl: legacyBase });
      await legacyH.service.initialize();
      const legacyMain = await seedSession(legacyH.repos, { id: 'ses_legacy_main', source: 'assistant-main' });
      await legacyH.service.setMainSession(legacyMain.id);
      await seedSession(legacyH.repos, { id: 'ses_legacy_side', state: 'idle' });

      // 关闭前的历史用户消息 -> 迟到 thinking 不误重开
      await legacyH.repos.events.append({ id: 'leg_u1', sessionId: 'ses_legacy_side', sequence: 1, type: 'text', timestamp: tBefore, data: { role: 'user', text: '旧需求' } });
      await legacyH.service.handleStatus({ sessionId: 'ses_legacy_side', state: 'thinking' });
      expect(legacyH.service.getTask('atask_legacy_1')?.state).toBe('closed');

      // 关闭后的新用户消息 -> 正常自动重开
      await legacyH.repos.events.append({ id: 'leg_u2', sessionId: 'ses_legacy_side', sequence: 2, type: 'text', timestamp: tAfter, data: { role: 'user', text: '继续补充新需求' } });
      await legacyH.service.handleStatus({ sessionId: 'ses_legacy_side', state: 'thinking' });
      expect(legacyH.service.getTask('atask_legacy_1')).toMatchObject({ state: 'running', round: 1 });
      await markSessionTasksDone(repos, tasksBySession, side1);
    } finally {
      await app.close();
    }
  });

  it('strictly preserves user_stopped and userPausedAt red lines across auto-reopen and explicit reopenTask', async () => {
    const { repos, runtime, service, tasksBySession } = createHarness();
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    const app = await buildApp(runtime as unknown as AgentDockRuntime, { assistant: service });
    try {
      // 场景 A：已关闭便签收到用户在侧边会话直接发的文字暂停指令 -> 重开同时立即打上 userPausedAt，拦截主会话过时续跑
      const taskA = await service.startTask({ title: '暂停红线验证', doneWhen: ['完成'], agentId: 'claude' });
      const sideA = taskA.sessionId!;
      await markSessionTasksDone(repos, tasksBySession, sideA);
      await service.reviewTask(taskA.id, 'accepted', [{ criterion: '完成', met: true, evidence: 'ok' }]);

      const pauseSend = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sideA}/send`,
        payload: { prompt: '后台进程先暂停吧', mode: 'queue' }
      });
      expect(pauseSend.statusCode).toBe(202);
      const pauseTaskId = (pauseSend.json() as { task: { id: string } }).task.id;

      const reopenedPaused = service.getTask(taskA.id)!;
      expect(reopenedPaused.state).toBe('running');
      expect(isUserTextPaused(reopenedPaused)).toBe(true);
      expect(reopenedPaused.userPauseText).toContain('后台进程先暂停吧');

      await repos.events.append({ id: 'p_u', sessionId: sideA, sequence: 10, type: 'text', timestamp: now(), data: { role: 'user', text: '后台进程先暂停吧', taskId: pauseTaskId } });
      await repos.events.append({ id: 'p_a', sessionId: sideA, sequence: 11, type: 'text', timestamp: now(), data: { role: 'assistant', text: '已暂停后台进程。' } });
      await markSessionTasksDone(repos, tasksBySession, sideA);
      await service.handleStatus({ sessionId: sideA, state: 'completed' });
      await service.flushNow();

      expect(service.getTask(taskA.id)?.state).toBe('review');
      expect(isUserTextPaused(service.getTask(taskA.id)!)).toBe(true);
      expect(String(runtime.dispatch.mock.calls.at(-1)![3])).toContain('检测到用户在侧边会话要求暂停');
      await expect(service.appendTask(taskA.id, '从断点继续跑', 'queue', { from: main.id })).rejects.toMatchObject({ code: 'TASK_USER_PAUSED', statusCode: 409 });

      // 对处于暂停态的活跃便签调用 reopenTask：严格幂等 no-op，绝不清掉 userPausedAt
      const noopReopen = await service.reopenTask(taskA.id);
      expect(noopReopen.reopened).toBe(false);
      expect(noopReopen.alreadyOpen).toBe(true);
      expect(isUserTextPaused(service.getTask(taskA.id)!)).toBe(true);

      // 场景 B：重开后的便签若被用户硬停止 -> 正常进入 user_stopped 红线保护
      const taskB = await service.startTask({ title: '硬停止红线验证', doneWhen: ['完成'], agentId: 'claude' });
      const sideB = taskB.sessionId!;
      await markSessionTasksDone(repos, tasksBySession, sideB);
      await service.reviewTask(taskB.id, 'accepted', [{ criterion: '完成', met: true, evidence: 'ok' }]);

      await app.inject({ method: 'POST', url: `/api/sessions/${sideB}/send`, payload: { prompt: '继续做第二阶段', mode: 'queue' } });
      expect(service.getTask(taskB.id)?.state).toBe('running');
      await markSessionTasksDone(repos, tasksBySession, sideB);
      await service.handleStatus({ sessionId: sideB, state: 'interrupted', interruptIntent: 'user' });
      await service.flushNow();

      const stoppedB = service.getTask(taskB.id)!;
      expect(stoppedB.state).toBe('needs_user');
      expect(isUserStopped(stoppedB)).toBe(true);
      expect(stoppedB.stopCount).toBe(1);
      await expect(service.appendTask(taskB.id, '顺便改个标题', 'queue', { from: main.id })).rejects.toMatchObject({ code: 'TASK_USER_STOPPED', statusCode: 409 });

      // 场景 C：曾被用户硬停止后取消关闭的便签 -> 静默 task reopen 绝不清掉 user_stopped，恢复为 needs_user 保持保护
      await service.cancelTask(taskB.id, '先取消');
      const sB = (await repos.sessions.get(sideB))!;
      sB.state = 'interrupted';
      sB.interruptIntent = 'user';
      await repos.sessions.save(sB);

      const silentReopenedB = await service.reopenTask(taskB.id);
      expect(silentReopenedB.reopened).toBe(true);
      expect(silentReopenedB.task.state).toBe('needs_user');
      expect(isUserStopped(silentReopenedB.task)).toBe(true);
      await expect(service.appendTask(taskB.id, '顺便改个样式', 'queue', { from: main.id })).rejects.toMatchObject({ code: 'TASK_USER_STOPPED', statusCode: 409 });
      // 督办系统轮次内即使文案含「继续」也依然被 user_stopped 红线拦截
      tasksBySession.set(main.id, [{
        id: 'rtask_main_sup_stop',
        sessionId: main.id,
        prompt: '⏸ 用户已停止',
        status: 'running',
        origin: 'injected',
        createdAt: now(),
        updatedAt: now()
      }]);
      await expect(service.appendTask(taskB.id, '自动接着跑', 'queue', { from: main.id })).rejects.toMatchObject({ code: 'TASK_USER_STOPPED', statusCode: 409 });
    } finally {
      await app.close();
    }
  });

  it('supports silent zero-injection task reopen & task adopt --reopen via service, HTTP, CLI, concurrent calls, and SuperAgent ownership isolation', async () => {
    const { root, databaseUrl, repos, runtime, service, tasksBySession } = createHarness();
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    const boards = new BoardService({ repos, runtime: runtime as unknown as AgentDockRuntime, assistant: service });
    const app = await buildApp(runtime as unknown as AgentDockRuntime, { assistant: service, boards });

    try {
      // 1. 静默 reopen（按关联会话实时状态恢复为 running / review / needs_user），全程零 runtime.dispatch 注入
      const task1 = await service.startTask({ title: '静默重开测试', doneWhen: ['完成'], agentId: 'claude' });
      const side1 = task1.sessionId!;
      await markSessionTasksDone(repos, tasksBySession, side1);
      await service.cancelTask(task1.id, '暂缓', { externalRef: 'ISSUE-191' });

      // 模拟侧边会话正在 thinking（例如之前外部恢复），静默 reopen 应直接恢复 running、清空 externalRef 且零新消息注入
      const s1 = (await repos.sessions.get(side1))!;
      s1.state = 'thinking';
      await repos.sessions.save(s1);

      const dispatchCountBefore = runtime.dispatch.mock.calls.length;
      const startCountBefore = runtime.start.mock.calls.length;
      const restartCountBefore = runtime.restart.mock.calls.length;

      // 并发调用两次 reopenTask（同一任务）：严格幂等，仅一次重开、round 仅 +1
      const [r1, r2] = await Promise.all([
        service.reopenTask(task1.id, { stageTitle: '第二阶段：补单测', from: main.id }),
        service.reopenTask(side1, { from: main.id })
      ]);
      const reopenedFlags = [r1.reopened, r2.reopened].sort();
      expect(reopenedFlags).toEqual([false, true]);
      const reopenedTask1 = service.getTask(task1.id)!;
      expect(reopenedTask1).toMatchObject({
        state: 'running',
        round: 1,
        stageTitle: '第二阶段：补单测'
      });
      expect(reopenedTask1.externalRef).toBeUndefined();
      expect(reopenedTask1.outcome).toBeUndefined();
      expect(reopenedTask1.closedAt).toBeUndefined();
      expect(runtime.dispatch.mock.calls.length).toBe(dispatchCountBefore);
      expect(runtime.start.mock.calls.length).toBe(startCountBefore);
      expect(runtime.restart.mock.calls.length).toBe(restartCountBefore);

      // 2. HTTP POST /api/assistant/tasks/:id/reopen 与 CLI runTaskReopen / runTaskAdopt(--reopen)
      await service.reviewTask(task1.id, 'accepted', [{ criterion: '完成', met: true, evidence: 'ok' }]);
      s1.state = 'idle';
      await repos.sessions.save(s1);

      await app.listen({ host: '127.0.0.1', port: 0 });
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      const daemonDir = join(root, '.agentdock', 'daemon');
      writeState(daemonDir, {
        pid: process.pid,
        ready: true,
        startedAt: now(),
        cwd: root,
        database: databaseUrl,
        address: `http://127.0.0.1:${address.port}`
      });

      const prevDaemonDir = process.env.AGENTDOCK_DAEMON_DIR;
      process.env.AGENTDOCK_DAEMON_DIR = daemonDir;
      try {
        const notesFile = join(root, 'reopen-notes.txt');
        writeFileSync(notesFile, '静默恢复后按最新输出验收', 'utf8');

        // 未传 --reopen 仍按既有协议 409 SESSION_ALREADY_ADOPTED 拒绝
        await expect(runTaskAdopt(side1, { from: main.id })).rejects.toThrow(/task reopen/);

        // 显式 CLI `task reopen` -> idle 会话恢复为 review，不注入消息、未跑新轮次时 round 不涨
        const reopenText = await runTaskReopen(task1.id, { stage: '待复核', notesFile, from: main.id });
        expect(reopenText).toContain('已静默重开事项');
        expect(reopenText).toContain('未注入新消息');
        expect(service.getTask(task1.id)).toMatchObject({
          state: 'review',
          round: 1,
          stageTitle: '待复核'
        });
        expect(service.getTask(task1.id)?.notes).toContain('静默恢复后按最新输出验收');
        expect(runtime.dispatch.mock.calls.length).toBe(dispatchCountBefore);

        // 再关闭，用 `task adopt <session-id> --reopen` 静默恢复接管
        await service.reviewTask(task1.id, 'accepted', [{ criterion: '完成', met: true, evidence: 'ok' }]);
        s1.state = 'failed';
        s1.error = 'Agent exited with code 1';
        await repos.sessions.save(s1);

        const adoptReopenJson = JSON.parse(await runTaskAdopt(side1, { reopen: true, from: main.id, json: true })) as {
          reopened: boolean;
          task: { id: string; state: string; lastStopReason?: string };
        };
        expect(adoptReopenJson.reopened).toBe(true);
        expect(adoptReopenJson.task).toMatchObject({ id: task1.id, state: 'needs_user', lastStopReason: 'failed' });
        expect(runtime.dispatch.mock.calls.length).toBe(dispatchCountBefore);
      } finally {
        if (prevDaemonDir === undefined) delete process.env.AGENTDOCK_DAEMON_DIR;
        else process.env.AGENTDOCK_DAEMON_DIR = prevDaemonDir;
      }

      // 3. SuperAgent 非主会话所有权隔离：子任务归属原 SuperAgent，不串回主会话，非 owner 调用 reopen 被 403 拦截
      const superSession = await seedSession(repos, { id: 'ses_super_owner', orchestratorMode: 'on' });
      const stranger = await seedSession(repos, { id: 'ses_stranger' });
      const superTask = await service.startTask({ title: 'SuperAgent 子任务', doneWhen: ['完成'], agentId: 'claude', ownerSessionId: superSession.id });
      const superSide = superTask.sessionId!;
      await markSessionTasksDone(repos, tasksBySession, superSide);
      await service.reviewTask(superTask.id, 'accepted', [{ criterion: '完成', met: true, evidence: 'ok' }]);

      const forbiddenReopen = await app.inject({
        method: 'POST',
        url: `/api/assistant/tasks/${superTask.id}/reopen`,
        payload: { from: stranger.id }
      });
      expect(forbiddenReopen.statusCode).toBe(403);
      expect(forbiddenReopen.json().error.code).toBe('TASK_OWNER_MISMATCH');

      // 用户直接向 SuperAgent 已关闭子会话追问 -> 自动重开且督办信号准确回流到 superSession（非全局主会话）
      const superSend = await app.inject({
        method: 'POST',
        url: `/api/sessions/${superSide}/send`,
        payload: { prompt: '请继续完善这个子任务', mode: 'queue' }
      });
      expect(superSend.statusCode).toBe(202);
      expect(service.getTask(superTask.id)).toMatchObject({ state: 'running', ownerSessionId: superSession.id, round: 1 });

      await markSessionTasksDone(repos, tasksBySession, superSide);
      await service.handleStatus({ sessionId: superSide, state: 'completed' });
      await service.flushNow();
      const latestSignalCall = runtime.dispatch.mock.calls.at(-1)!;
      expect(latestSignalCall[0]).toBe(superSession.id);
      expect(String(latestSignalCall[3])).toContain(superTask.id);

      // 主会话与 SuperAgent 提示词均包含静默重开指引
      expect(buildMainSystemPrompt()).toContain('agent-dock task reopen');
      expect(buildSuperagentRolePrompt(superSession)).toContain('agent-dock task reopen');
    } finally {
      await app.close();
      boards.close();
    }
  });

  it('auto-reopens and silently reopens federated remote closed tasks while keeping ordinary non-task sessions untouched', async () => {
    const remoteSessionState: { session: Session; events: AgentEvent[]; tasks: TaskRecord[] } = {
      session: {
        id: 'ses_remote_side',
        agentId: 'claude',
        state: 'idle',
        cwd: '/srv/project',
        runId: 'run_remote',
        createdAt: now(),
        updatedAt: now()
      },
      events: [],
      tasks: []
    };

    const transport = {
      requestJson: vi.fn(async (req: { method: string; path: string }) => {
        if (req.method === 'GET' && req.path === '/api/sessions/ses_remote_side') {
          return remoteSessionState.session;
        }
        if (req.method === 'GET' && req.path.startsWith('/api/sessions/ses_remote_side/events')) {
          return remoteSessionState.events;
        }
        if (req.method === 'GET' && req.path === '/api/sessions/ses_remote_side/tasks') {
          return remoteSessionState.tasks;
        }
        if (req.method === 'GET' && req.path === '/api/sessions/ses_remote_side/output-plugins/interactions') {
          return { items: [] };
        }
        throw new Error(`Unexpected remote request: ${req.method} ${req.path}`);
      })
    };

    const fakeNodes = {
      localNodeInstanceId: 'node_hub',
      localNodeName: 'hub',
      getTransport: vi.fn(() => transport),
      onRemoteSessionStatus: vi.fn(() => () => undefined),
      onRemoteTaskReport: vi.fn(() => () => undefined),
      onNodeReconnected: vi.fn(() => () => undefined),
      snapshotForMainSession: vi.fn(async () => '')
    } as unknown as NodeService;

    const { databaseUrl, repos, runtime, service } = createHarness({ nodes: fakeNodes });
    await service.initialize();
    const main = await seedSession(repos, { id: 'ses_main', source: 'assistant-main' });
    await service.setMainSession(main.id);

    // 1. 种子一条已关闭的远端便签
    const tClosed = '2026-12-25T04:00:00.000Z';
    const store = new AssistantStore(`${databaseUrl}.assistant.db`);
    const remoteTask = store.createTask({
      title: '远端节点任务',
      doneWhen: ['远端完成'],
      state: 'closed',
      ownerSessionId: main.id,
      sessionId: 'ses_remote_side',
      nodeId: 'node_gpu',
      nodeName: 'GPU-Box',
      agentId: 'claude'
    });
    remoteTask.outcome = 'accepted';
    remoteTask.closedAt = tClosed;
    remoteTask.closedTurnMarker = 'task:rt_old';
    store.saveTask(remoteTask);
    store.close();

    // 1a. 系统定时任务触发远端 thinking -> 绝不误重开
    remoteSessionState.events = [{
      id: 'rem_ev_sys',
      sessionId: 'ses_remote_side',
      sequence: 1,
      type: 'text',
      timestamp: '2026-12-25T04:05:00.000Z',
      data: { role: 'user', text: '定时巡检', origin: 'schedule', taskId: 'rt_sys' }
    }];
    remoteSessionState.tasks = [{
      id: 'rt_sys',
      sessionId: 'ses_remote_side',
      prompt: '定时巡检',
      status: 'running',
      origin: 'schedule',
      createdAt: '2026-12-25T04:05:00.000Z',
      updatedAt: '2026-12-25T04:05:00.000Z'
    }];
    await service.handleRemoteSessionStatus('node_gpu', { sessionId: 'ses_remote_side', state: 'thinking', timestamp: now() });
    expect(service.getTask(remoteTask.id)?.state).toBe('closed');

    // 1b. 用户在远端侧边会话直接发新消息 -> 自动重开为 running，完成后回流 [review]
    remoteSessionState.tasks[0]!.status = 'completed';
    remoteSessionState.session.state = 'thinking';
    remoteSessionState.events.push({
      id: 'rem_ev_u2',
      sessionId: 'ses_remote_side',
      sequence: 2,
      type: 'text',
      timestamp: '2026-12-25T04:10:00.000Z',
      data: { role: 'user', text: '远端继续跑第二批数据', taskId: 'rt_u2' }
    });
    remoteSessionState.tasks.push({
      id: 'rt_u2',
      sessionId: 'ses_remote_side',
      prompt: '远端继续跑第二批数据',
      status: 'running',
      createdAt: '2026-12-25T04:10:00.000Z',
      updatedAt: '2026-12-25T04:10:00.000Z'
    });
    await service.handleRemoteSessionStatus('node_gpu', { sessionId: 'ses_remote_side', state: 'thinking', timestamp: now() });
    expect(service.getTask(remoteTask.id)).toMatchObject({ state: 'running', round: 1 });

    remoteSessionState.tasks[1]!.status = 'completed';
    remoteSessionState.session.state = 'completed';
    remoteSessionState.events.push({
      id: 'rem_ev_a2',
      sessionId: 'ses_remote_side',
      sequence: 3,
      type: 'text',
      timestamp: '2026-12-25T04:11:00.000Z',
      data: { role: 'assistant', text: '远端第二批数据已跑完。' }
    });
    await service.handleRemoteSessionStatus('node_gpu', { sessionId: 'ses_remote_side', state: 'completed', timestamp: now() });
    await service.flushNow();
    expect(service.getTask(remoteTask.id)?.state).toBe('review');
    expect(String(runtime.dispatch.mock.calls.at(-1)![3])).toContain('远端继续跑第二批数据');

    // 1c. 再次关闭后，静默 reopenTask 支持远端任务零注入恢复
    await service.reviewTask(remoteTask.id, 'accepted', [{ criterion: '远端完成', met: true, evidence: 'ok' }]);
    remoteSessionState.session.state = 'idle';
    const remoteReopen = await service.reopenTask(remoteTask.id);
    expect(remoteReopen.reopened).toBe(true);
    expect(remoteReopen.task.state).toBe('review');

    // 2. 普通非便签会话发消息 / 状态变化 / scan 完全不受影响
    const plain = await seedSession(repos, { id: 'ses_plain_ordinary', state: 'thinking' });
    await repos.events.append({ id: 'plain_1', sessionId: plain.id, sequence: 1, type: 'text', timestamp: now(), data: { role: 'user', text: '普通会话聊天' } });
    const taskCountBefore = service.listTasks().length;
    const dispatchesBeforePlain = runtime.dispatch.mock.calls.length;
    await service.handleStatus({ sessionId: plain.id, state: 'thinking' });
    await service.handleStatus({ sessionId: plain.id, state: 'completed' });
    await service.scan();
    await service.flushNow();
    expect(service.listTasks().length).toBe(taskCountBefore);
    expect(runtime.dispatch.mock.calls.length).toBe(dispatchesBeforePlain);

    // 纯函数边界验证：无最新轮次或非人类触发返回 undefined；同毫秒内已终态未落事件历史任务不压过同毫秒已落事件进行中轮次
    expect(detectClosedTaskUserFollowUp({ closedAt: tClosed, sideUserState: { supersededByDirectUser: false } })).toBeUndefined();
    const sameMsState = analyzeSideSessionUserState({
      events: [
        { id: 'ev_same_ms', sessionId: 'ses_tie', sequence: 2, type: 'text', timestamp: tClosed, data: { role: 'user', text: '同毫秒新一轮', taskId: 'rtask_new' } }
      ],
      tasks: [
        { id: 'rtask_old_done', sessionId: 'ses_tie', prompt: '旧派活任务', status: 'completed', createdAt: tClosed, updatedAt: tClosed },
        { id: 'rtask_new', sessionId: 'ses_tie', prompt: '同毫秒新一轮', status: 'running', createdAt: tClosed, updatedAt: tClosed }
      ]
    });
    expect(sameMsState.latestTurnMarker).toBe('task:rtask_new');
  });
});
