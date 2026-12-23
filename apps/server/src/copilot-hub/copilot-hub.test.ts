import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  BATCH_INTERACTION_ORIGIN,
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  DECISION_INBOX_HIGH_RISK_STALE_AFTER_TURNS,
  DECISION_INBOX_STALE_AFTER_TURNS,
  GLOBAL_DECISION_INBOX_SESSION_ID,
  isStewardSession,
  STEWARD_PROPOSAL_PLUGIN_ID,
  STEWARD_SESSION_SOURCE,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { OutputPluginService } from '../output-plugins/index.js';
import type { AssistantTask } from '../assistant/types.js';
import { staleThreshold } from './decision-inbox.js';
import {
  BoardStewardService,
  cardMatches,
  CopilotHubService,
  CopilotHubStore,
  DecisionInboxService,
  parseStewardDirective,
  similarity,
  splitCardKey,
  type StewardAcpAdapter
} from './index.js';
import type { GitInfo } from './steward.js';
import type { DecisionInboxCard } from './types.js';

const SESSION = 'ses_main';

function askReply(id: string, title: string, prose = '请拍板：') {
  return `${prose}\n\n<agentdock-ask-user-question>\n${JSON.stringify({
    id,
    title,
    questions: [{ id: 'q1', question: `${title}？`, options: [{ value: 'a', label: 'A 方案' }, { value: 'b', label: 'B 方案' }] }]
  })}\n</agentdock-ask-user-question>`;
}

function confirmReply(id: string, title: string, risk: 'low' | 'medium' | 'high' = 'medium') {
  return `请确认：\n\n<agentdock-confirm-action>\n${JSON.stringify({ id, title, summary: `${title}，确认后执行`, risk })}\n</agentdock-confirm-action>`;
}

let seq = 0;
function turn(finalText?: string, origin?: string): TaskRecord {
  seq += 1;
  const at = new Date(Date.UTC(2026, 11, 1, 0, seq)).toISOString();
  return {
    id: `task_${seq}`,
    sessionId: SESSION,
    prompt: `第 ${seq} 轮`,
    status: 'completed',
    ...(finalText ? { finalText } : {}),
    ...(origin ? { origin } : {}),
    createdAt: at,
    updatedAt: at
  };
}

const makeSession = (): Session => ({
  id: SESSION,
  agentId: 'codex',
  state: 'completed',
  cwd: '/tmp',
  runId: 'run_1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function harness(tasks: TaskRecord[], closedTasks: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'agentdock-copilot-hub-'));
  const repos = createRepositories(join(dir, 'dock.db'));
  const dispatched: Array<{ prompt: string; agentPrompt?: string; origin?: string }> = [];
  const runtime = {
    getSession: vi.fn(async (id: string) => (id === SESSION ? makeSession() : undefined)),
    getTasks: vi.fn(async () => tasks),
    dispatch: vi.fn(async (sessionId: string, prompt: string, _mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string) => {
      dispatched.push({ prompt, ...(agentPrompt ? { agentPrompt } : {}), ...(origin ? { origin } : {}) });
      const record: TaskRecord = { ...turn(undefined, origin), sessionId, prompt, sentPrompt: agentPrompt ?? null, status: 'queued' };
      tasks.push(record);
      return record;
    })
  };
  const outputPlugins = new OutputPluginService({ config: repos.config, channelMappings: repos.channelMappings, runtime, disableLocalPlugins: true });
  const store = new CopilotHubStore(':memory:');
  const inbox = new DecisionInboxService({
    store,
    outputPlugins,
    listTasks: async () => tasks,
    isAssistantTaskClosed: id => closedTasks.includes(id)
  });
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { inbox, outputPlugins, store, runtime, dispatched, tasks };
}

describe('决策收件箱 DecisionInboxService', () => {
  it('只聚合未答卡片：按主会话轮次计算距离，维护/交接轮不计数，富块与普通回复不出卡', async () => {
    const tasks = [
      turn(askReply('q_db', '选择数据库')),
      turn('普通回复，没有卡片'),
      turn(confirmReply('c_deploy', '发布到生产', 'high')),
      turn(askReply('q_ignored', '维护轮里的卡'), 'maintenance'),
      turn('交接', 'handoff'),
      turn(confirmReply('c_cache', '清理构建缓存', 'low'))
    ];
    const { inbox } = harness(tasks);
    const snapshot = await inbox.snapshot(SESSION);

    // maintenance / handoff 不计入轮次：一共 4 个用户可见轮次。
    expect(snapshot.currentTurn).toBe(4);
    expect(snapshot.staleAfterTurns).toBe(DECISION_INBOX_STALE_AFTER_TURNS);
    expect(snapshot.active.map(card => card.instanceId)).toEqual(['c_deploy', 'c_cache', 'q_db']);
    const deploy = snapshot.active[0]!;
    expect(deploy).toMatchObject({ kind: 'confirm', risk: 'high', pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, turnIndex: 3, distance: 1 });
    expect(deploy.staleAfter).toBe(DECISION_INBOX_HIGH_RISK_STALE_AFTER_TURNS);
    expect(snapshot.active.find(card => card.instanceId === 'q_db')).toMatchObject({ kind: 'ask', title: '选择数据库', distance: 3 });
    expect(snapshot.active.some(card => card.instanceId === 'q_ignored')).toBe(false);
    expect(snapshot.possiblyStale).toEqual([]);
  });

  it('督办等 daemon 自动轮次照常收卡，但不推进轮次距离', async () => {
    const tasks = [
      turn(askReply('q_db', '选择数据库')),
      ...Array.from({ length: DECISION_INBOX_STALE_AFTER_TURNS + 2 }, () => turn('收到督办', 'injected')),
      turn(confirmReply('c_review', '验收侧边产物'), 'injected'),
      turn('定时巡检', 'schedule')
    ];
    const { inbox } = harness(tasks);
    const snapshot = await inbox.snapshot(SESSION);
    expect(snapshot.currentTurn).toBe(1);
    expect(snapshot.possiblyStale).toEqual([]);
    expect(snapshot.active.map(card => [card.instanceId, card.distance])).toEqual([['c_review', 0], ['q_db', 0]]);
  });

  it('超过 N 轮未答的卡片归入「可能过时」，高风险确认卡阈值翻倍', async () => {
    const tasks = [
      turn(askReply('q_old', '旧问题')),
      turn(confirmReply('c_risky', '删除旧分支', 'high')),
      ...Array.from({ length: DECISION_INBOX_STALE_AFTER_TURNS }, (_, index) => turn(`推进 ${index}`))
    ];
    const { inbox } = harness(tasks);
    const snapshot = await inbox.snapshot(SESSION);
    expect(snapshot.possiblyStale.map(card => card.instanceId)).toEqual(['q_old']);
    expect(snapshot.possiblyStale[0]!.distance).toBeGreaterThanOrEqual(snapshot.possiblyStale[0]!.staleAfter);
    // 高风险确认卡距离 6 轮 < 12 轮阈值，仍在待拍板里。
    expect(snapshot.active.map(card => card.instanceId)).toEqual(['c_risky']);
    expect(staleThreshold({ kind: 'confirm', risk: 'high' })).toBe(DECISION_INBOX_HIGH_RISK_STALE_AFTER_TURNS);
    expect(staleThreshold({ kind: 'ask' })).toBe(DECISION_INBOX_STALE_AFTER_TURNS);
  });

  it('关联事件自动失效：同名新卡取代旧卡；卡片提到的侧边便签全部关闭后自动移出', async () => {
    const tasks = [
      turn(askReply('q_v1', '选择 部署 方案')),
      turn(askReply('q_v2', '选择部署方案')),
      turn(askReply('q_side', '验收 atask_abcdef123 的产物', '便签 atask_abcdef123 已交付，请验收：'))
    ];
    const { inbox } = harness(tasks, ['atask_abcdef123']);
    const snapshot = await inbox.snapshot(SESSION);
    expect(snapshot.active.map(card => card.instanceId)).toEqual(['q_v2']);
    expect(snapshot.invalidated.map(item => item.instanceId).sort()).toEqual(['q_side', 'q_v1']);
    expect(snapshot.invalidated.find(item => item.instanceId === 'q_v1')!.reason).toContain('第 2 轮');
    expect(snapshot.invalidated.find(item => item.instanceId === 'q_side')!.reason).toContain('侧边便签已关闭');
  });

  it('跳过严格 0 Token：询问卡走原生 skip，不派发任何轮次；恢复后重新回到收件箱', async () => {
    const tasks = [turn(askReply('q_db', '选择数据库')), turn(confirmReply('c_deploy', '发布到生产'))];
    const { inbox, runtime, outputPlugins } = harness(tasks);
    await inbox.dismiss(SESSION, BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, 'q_db', '选择数据库');
    await inbox.dismiss(SESSION, BUILTIN_CONFIRM_ACTION_PLUGIN_ID, 'c_deploy');
    expect(runtime.dispatch).not.toHaveBeenCalled();
    expect(await outputPlugins.getSubmittedInteraction(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, SESSION, 'q_db')).toBeDefined();
    let snapshot = await inbox.snapshot(SESSION);
    expect(snapshot.active).toEqual([]);

    await inbox.restore(SESSION, BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, 'q_db');
    await inbox.restore(SESSION, BUILTIN_CONFIRM_ACTION_PLUGIN_ID, 'c_deploy');
    snapshot = await inbox.snapshot(SESSION);
    expect(snapshot.active.map(card => card.instanceId).sort()).toEqual(['c_deploy', 'q_db']);
    expect(runtime.dispatch).not.toHaveBeenCalled();
    await expect(inbox.dismiss(SESSION, '', 'x')).rejects.toMatchObject({ code: 'INVALID_DECISION_INBOX_DISMISS' });
  });

  it('聚合作答只派发 1 轮：锁定每张卡的幂等映射，已在别处答过的卡归入 alreadySubmitted 而不是整批报错', async () => {
    const tasks = [
      turn(askReply('q_db', '选择数据库')),
      turn(confirmReply('c_deploy', '发布到生产')),
      turn(confirmReply('c_cache', '清理构建缓存', 'low'))
    ];
    const { inbox, outputPlugins, runtime, dispatched } = harness(tasks);
    await outputPlugins.submitInteraction({
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, sessionId: SESSION, instanceId: 'c_cache', source: 'web', decision: 'confirm', title: '清理构建缓存'
    });
    expect(runtime.dispatch).toHaveBeenCalledTimes(1);
    dispatched.length = 0;

    const result = await outputPlugins.submitBatch({
      sessionId: SESSION,
      note: '都按推荐来',
      items: [
        {
          pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
          instanceId: 'q_db',
          title: '选择数据库',
          answers: [{ questionId: 'q1', prompt: '选择数据库？', selectedValues: ['a'], selectedLabels: ['A 方案'] }]
        },
        { pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, instanceId: 'c_deploy', title: '发布到生产', decision: 'confirm' },
        { pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, instanceId: 'c_deploy', title: '发布到生产', decision: 'confirm' },
        { pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, instanceId: 'c_cache', title: '清理构建缓存', decision: 'confirm' }
      ]
    });

    expect(runtime.dispatch).toHaveBeenCalledTimes(2);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.origin).toBe(BATCH_INTERACTION_ORIGIN);
    expect(dispatched[0]!.prompt).toContain('已拍板 2 项');
    expect(dispatched[0]!.prompt).toContain('都按推荐来');
    expect(dispatched[0]!.agentPrompt).toContain('q_db');
    expect(dispatched[0]!.agentPrompt).toContain('c_deploy');
    expect(result.submitted.map(item => item.instanceId)).toEqual(['q_db', 'c_deploy']);
    expect(result.alreadySubmitted.map(item => item.instanceId)).toEqual(['c_cache']);

    // 原卡片同步变为已答，收件箱清空；重复提交整批走 alreadySubmitted，不再派发。
    expect((await inbox.snapshot(SESSION)).active).toEqual([]);
    const again = await outputPlugins.submitBatch({
      sessionId: SESSION,
      items: [{ pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, instanceId: 'c_deploy', decision: 'confirm' }]
    });
    expect(again.submitted).toEqual([]);
    expect(again.alreadySubmitted.map(item => item.instanceId)).toEqual(['c_deploy']);
    expect(runtime.dispatch).toHaveBeenCalledTimes(2);
    await expect(outputPlugins.submitBatch({ sessionId: SESSION, items: [] })).rejects.toMatchObject({ code: 'EMPTY_BATCH_INTERACTION' });
  });

  it('批量提交 6 张卡片只扫描 1 次会话任务并并发落库，listener 同步异常不影响整批成功', async () => {
    const tasks = [
      turn(askReply('q_1', '问题一')),
      turn(askReply('q_2', '问题二')),
      turn(askReply('q_3', '问题三')),
      turn(confirmReply('c_1', '确认一', 'low')),
      turn(confirmReply('c_2', '确认二', 'low')),
      turn(confirmReply('c_3', '确认三', 'high'))
    ];
    const { inbox, outputPlugins, runtime } = harness(tasks);
    const received: string[] = [];
    outputPlugins.onInteraction(() => { throw new Error('sync listener boom'); });
    outputPlugins.onInteraction(event => { received.push(event.instanceId); });

    runtime.getTasks.mockClear();
    const result = await outputPlugins.submitBatch({
      sessionId: SESSION,
      items: [
        { pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, instanceId: 'q_1', title: '问题一', answers: [{ questionId: 'q1', prompt: '问题一？', selectedValues: ['a'], selectedLabels: ['A 方案'] }] },
        { pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, instanceId: 'q_2', title: '问题二', answers: [{ questionId: 'q1', prompt: '问题二？', selectedValues: ['a'], selectedLabels: ['A 方案'] }] },
        { pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, instanceId: 'q_3', title: '问题三', answers: [{ questionId: 'q1', prompt: '问题三？', selectedValues: ['a'], selectedLabels: ['A 方案'] }] },
        { pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, instanceId: 'c_1', title: '确认一', decision: 'confirm' },
        { pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, instanceId: 'c_2', title: '确认二', decision: 'cancel' },
        { pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, instanceId: 'c_3', title: '确认三', decision: 'confirm' }
      ]
    });

    expect(runtime.getTasks).toHaveBeenCalledTimes(1);
    expect(result.submitted).toHaveLength(6);
    expect(result.alreadySubmitted).toEqual([]);
    expect(received.sort()).toEqual(['c_1', 'c_2', 'c_3', 'q_1', 'q_2', 'q_3']);
    expect((await inbox.snapshot(SESSION)).active).toEqual([]);
  });
});

function assistantTask(overrides: Partial<AssistantTask> & Pick<AssistantTask, 'id' | 'title'>): AssistantTask {
  return {
    notes: '',
    doneWhen: [],
    state: 'running',
    round: 1,
    plan: false,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

function stewardHarness(
  tasks: AssistantTask[],
  options: {
    git?: Record<string, GitInfo>;
    cards?: DecisionInboxCard[];
    sessions?: Session[];
    mainSessionId?: string;
    acp?: StewardAcpAdapter;
    archiveSession?: (sessionId: string) => Promise<void>;
    unarchiveSession?: (sessionId: string) => Promise<void>;
    reworkAssistantTask?: (taskId: string, prompt: string) => Promise<void>;
    dispatchSessionMessage?: (sessionId: string, prompt: string) => Promise<void>;
    enable?: boolean;
  } = {}
) {
  const store = new CopilotHubStore(':memory:');
  const onChanged = vi.fn();
  const steward = new BoardStewardService({
    store,
    listTasks: () => tasks,
    ...(options.sessions ? { listSessions: () => options.sessions! } : {}),
    ...(options.archiveSession ? { archiveSession: options.archiveSession } : {}),
    ...(options.unarchiveSession ? { unarchiveSession: options.unarchiveSession } : {}),
    ...(options.reworkAssistantTask ? { reworkAssistantTask: options.reworkAssistantTask } : {}),
    ...(options.dispatchSessionMessage ? { dispatchSessionMessage: options.dispatchSessionMessage } : {}),
    mainSessionId: () => ('mainSessionId' in options ? options.mainSessionId : SESSION),
    pendingCards: async () => options.cards ?? [],
    ...(options.acp ? { acp: options.acp } : {}),
    git: async cwd => options.git?.[cwd],
    onChanged
  });
  if (options.enable !== false) {
    // 既有业务测试直接启用总开关（显式确认），默认关闭的红线由专门用例独立验证。
    void steward.updateConfig({ enabled: true, confirmed: true });
  }
  cleanups.push(() => { steward.stop(); store.close(); });
  return { store, steward, onChanged };
}

function mockAcpAdapter(replyText = '已完成梳理。'): {
  adapter: StewardAcpAdapter;
  sessions: Map<string, Session>;
  startSession: ReturnType<typeof vi.fn>;
  sendTurn: ReturnType<typeof vi.fn>;
  interrupt: ReturnType<typeof vi.fn>;
  archiveSession: ReturnType<typeof vi.fn>;
  recordReceipt: ReturnType<typeof vi.fn>;
  setModel: ReturnType<typeof vi.fn>;
  setReasoningEffort: ReturnType<typeof vi.fn>;
} {
  const sessions = new Map<string, Session>();
  let seqId = 0;
  const startSession = vi.fn(async (input: Parameters<StewardAcpAdapter['startSession']>[0]) => {
    seqId += 1;
    const created: Session = {
      id: `ses_steward_${seqId}`,
      agentId: input.agentId,
      state: 'idle',
      cwd: input.cwd,
      ...(input.model ? { model: input.model } : {}),
      source: input.source,
      sourceId: input.sourceId,
      title: input.title,
      runId: `run_st_${seqId}`,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z'
    };
    sessions.set(created.id, created);
    return created;
  });
  const sendTurn = vi.fn(async () => ({ taskId: 'task_st_1', text: replyText, status: 'completed' }));
  const interrupt = vi.fn(async () => undefined);
  const archiveSession = vi.fn(async (id: string) => {
    const s = sessions.get(id);
    if (s) sessions.set(id, { ...s, archivedAt: '2026-12-10T01:00:00.000Z' });
  });
  const recordReceipt = vi.fn(async () => undefined);
  const setModel = vi.fn(async (id: string, model: string) => {
    const s = sessions.get(id);
    if (s) sessions.set(id, { ...s, model });
  });
  const setReasoningEffort = vi.fn(async () => undefined);
  const adapter: StewardAcpAdapter = {
    listAgents: async () => [{ id: 'codex', name: 'Codex', model: 'gpt-5-mini' }],
    getSession: async id => sessions.get(id),
    startSession,
    sendTurn,
    interrupt,
    stopSession: async () => undefined,
    archiveSession,
    recordReceipt,
    setModel,
    setReasoningEffort,
    getUsage: async () => ({
      sessionInputTokens: 320,
      sessionOutputTokens: 110,
      sessionCacheReadTokens: 60,
      sessionTotalTokens: 430,
      todayTotalTokens: 430,
      todayTurns: 1,
      todayCostUsd: 0.0012
    })
  };
  return { adapter, sessions, startSession, sendTurn, interrupt, archiveSession, recordReceipt, setModel, setReasoningEffort };
}

const wtGit = (branch: string, ahead: number): GitInfo => ({ repoRoot: '/repo', branch, defaultBranch: 'main', ahead });

describe('看板管家 BoardStewardService', () => {
  it('同分支便签归并成一个事项；一次性问答不建事项；未合入分支提醒并要求 force 才能完结', async () => {
    const tasks = [
      assistantTask({ id: 'atask_ui_1', title: '收件箱 UI 落地', cwd: '/wt/inbox', state: 'closed', outcome: 'accepted' }),
      assistantTask({ id: 'atask_ui_2', title: '修复移动端溢出', cwd: '/wt/inbox', state: 'closed', outcome: 'accepted' }),
      assistantTask({ id: 'atask_fx', title: '新币兑人民币汇率是多少', state: 'closed' })
    ];
    const { steward } = stewardHarness(tasks, { git: { '/wt/inbox': wtGit('feat/inbox', 3) } });
    const snapshot = await steward.sync('manual');

    expect(snapshot.workstreams).toHaveLength(1);
    const ws = snapshot.workstreams[0]!;
    expect(ws.tasks.map(task => task.id)).toEqual(['atask_ui_1', 'atask_ui_2']);
    expect(ws).toMatchObject({ ball: 'user_review_merge', branch: 'feat/inbox', stage: '合入 main' });
    expect(ws.deliverables[0]).toMatchObject({ kind: 'branch', label: 'feat/inbox', unmerged: true, aheadCount: 3 });
    expect(ws.progress).toContain('3 个提交未合入 main');
    expect(snapshot.logs.some(log => log.action === 'ignore_ephemeral')).toBe(true);
    expect(snapshot.logs.some(log => log.action === 'create')).toBe(true);

    expect(() => steward.close(ws.id)).toThrow(/force/);
    const closed = steward.close(ws.id, true);
    expect(closed.workstreams[0]).toMatchObject({ status: 'done', ball: 'done', closedBy: 'user' });
    const reopened = steward.reopen(ws.id);
    expect(reopened.workstreams[0]!.status).toBe('open');
  });

  it('球权推导：待拍板卡 > 待验收 > AI 推进中 > 可以收尾；管家只提议完结，不替用户关闭', async () => {
    const tasks = [
      assistantTask({ id: 'atask_deploy', title: '生产发布 流程 自动化', state: 'running' }),
      assistantTask({ id: 'atask_docs', title: '整理 月度 周报', state: 'closed', outcome: 'accepted' })
    ];
    const card: DecisionInboxCard = {
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, instanceId: 'c_1', kind: 'confirm', title: '确认 atask_deploy 的发布窗口',
      taskId: 'task_1', turnIndex: 1, distance: 0, staleAfter: 6, createdAt: '2026-12-10T00:00:00.000Z', spec: {}
    };
    const { steward } = stewardHarness(tasks, { cards: [card] });
    let snapshot = await steward.sync('manual');
    const deploy = snapshot.workstreams.find(ws => ws.tasks.some(task => task.id === 'atask_deploy'))!;
    const docs = snapshot.workstreams.find(ws => ws.tasks.some(task => task.id === 'atask_docs'))!;
    expect(deploy).toMatchObject({ ball: 'user_decision', stage: '等你拍板' });
    expect(deploy.cardIds).toEqual([`${BUILTIN_CONFIRM_ACTION_PLUGIN_ID}:c_1`]);
    expect(deploy.pendingCards[0]).toMatchObject({ pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID, instanceId: 'c_1', title: card.title });
    expect(docs).toMatchObject({ ball: 'ready_to_close', completionProposed: true, status: 'open' });
    expect(snapshot.logs.some(log => log.action === 'propose_complete' && log.workstreamId === docs.id)).toBe(true);

    tasks[0]!.state = 'review';
    const { steward: second } = stewardHarness(tasks);
    snapshot = await second.sync('manual');
    expect(snapshot.workstreams.find(ws => ws.tasks.some(task => task.id === 'atask_deploy'))!.ball).toBe('user_review_merge');
  });

  it('便签出错 / 超时中断时标为阻塞（红），而不是当成提问', async () => {
    const tasks = [
      assistantTask({ id: 'atask_fail', title: '迁移 订单 数据库', state: 'needs_user', lastStopReason: 'failed' }),
      assistantTask({ id: 'atask_ask', title: '设计 新版 首页', state: 'needs_user' }),
      assistantTask({ id: 'atask_paused', title: '整理 发票 归档', state: 'needs_user', lastStopReason: 'user_stopped' })
    ];
    const { steward } = stewardHarness(tasks);
    const snapshot = await steward.sync('manual');
    const byTask = (id: string) => snapshot.workstreams.find(ws => ws.tasks.some(task => task.id === id))!;
    expect(byTask('atask_fail')).toMatchObject({ ball: 'blocked', stage: '执行受阻', nextAction: '「迁移 订单 数据库」出错中断了，去看看原因' });
    expect(byTask('atask_fail').tasks[0]).toMatchObject({ stopReason: 'failed' });
    expect(byTask('atask_ask')).toMatchObject({ ball: 'user_decision', nextAction: '处理「设计 新版 首页」的提问' });
    expect(byTask('atask_paused')).toMatchObject({ ball: 'user_decision', nextAction: '你停下了「整理 发票 归档」，决定是否继续' });
  });

  it('真实撤销：撤销归并会记住拒绝，下次梳理不再挂回；重命名锁定标题；用户偏好持久化', async () => {
    const tasks = [
      assistantTask({ id: 'atask_a', title: '决策收件箱 后端 服务', state: 'running' }),
      assistantTask({ id: 'atask_b', title: '决策收件箱 前端 面板', state: 'running', createdAt: '2026-12-10T00:00:01.000Z' })
    ];
    const { steward, store } = stewardHarness(tasks);
    let snapshot = await steward.sync('manual');
    expect(snapshot.workstreams).toHaveLength(1);
    const link = snapshot.logs.find(log => log.action === 'link_task')!;
    expect(link.diff).toMatchObject({ type: 'link', entityId: 'atask_b' });
    // 「阶段更新」是按便签事实推导的，撤销会被下一次梳理改回去，所以不可撤销。
    const derived = snapshot.logs.find(log => log.action === 'update')!;
    expect(derived).toBeTruthy();
    await expect(steward.toggleLog(derived.id)).rejects.toThrow(/不可撤销/);

    snapshot = await steward.toggleLog(link.id);
    expect(snapshot.logs.find(log => log.id === link.id)!.revertedAt).toBeTruthy();
    expect(store.listLinks().some(item => item.entityId === 'atask_b')).toBe(false);
    snapshot = await steward.sync('manual');
    // 被拒绝的归并不会再挂回原事项，而是另起一个事项。
    expect(snapshot.workstreams).toHaveLength(2);

    const wsId = snapshot.workstreams[0]!.id;
    snapshot = steward.update(wsId, { title: '收件箱', pinned: true });
    expect(snapshot.workstreams.find(ws => ws.id === wsId)).toMatchObject({ title: '收件箱', titleLocked: true, pinned: true });
    const edit = snapshot.logs.find(log => log.action === 'user_edit')!;
    snapshot = await steward.toggleLog(edit.id);
    expect(snapshot.workstreams.find(ws => ws.id === wsId)).toMatchObject({ titleLocked: false, pinned: false });
    expect(() => steward.update(wsId, { title: '   ' })).toThrow();

    steward.addPreference('翻译类问答不要建事项');
    snapshot = steward.snapshot();
    expect(snapshot.prefs.map(pref => pref.text)).toEqual(['翻译类问答不要建事项']);
    expect(snapshot.logs[0]).toMatchObject({ action: 'correction', actor: 'user' });
    expect(() => steward.addPreference('  ')).toThrow();
    steward.deletePreference(snapshot.prefs[0]!.id);
    expect(steward.snapshot().prefs).toEqual([]);
  });

  it('静默换代零失忆：世代 +1、轮次清零，事项与偏好原样保留；触发方式可切换', async () => {
    const tasks = [assistantTask({ id: 'atask_x', title: '看板管家 换代', state: 'running' })];
    const { steward } = stewardHarness(tasks);
    await steward.sync('manual');
    steward.addPreference('保持中文');
    const before = steward.snapshot();
    const after = await steward.regenerate('manual');
    expect(after.steward.generation).toBe(before.steward.generation + 1);
    expect(after.steward.rounds).toBe(0);
    expect(after.workstreams.map(ws => ws.id)).toEqual(before.workstreams.map(ws => ws.id));
    expect(after.prefs).toEqual(before.prefs);
    expect(after.logs[0]).toMatchObject({ action: 'regenerate', actor: 'user' });
    expect(steward.setMode('manual_only').steward.mode).toBe('manual_only');
    const snap = await steward.snapshotWithModel();
    expect(snap.steward).toMatchObject({ model: 'rules', llm: false });
  });

  it('疑似一次性问答在运行中先观望不建事项，结束后直接忽略', async () => {
    const tasks = [assistantTask({ id: 'atask_fx', title: '新币兑人民币汇率是多少', state: 'running', createdAt: new Date().toISOString() })];
    const { steward } = stewardHarness(tasks);
    let snapshot = await steward.sync('manual');
    expect(snapshot.workstreams).toEqual([]);
    expect(snapshot.logs.filter(l => l.action !== 'toggle_on')).toEqual([]);
    tasks[0]!.state = 'closed';
    snapshot = await steward.sync('manual');
    expect(snapshot.workstreams).toEqual([]);
    expect(snapshot.logs.filter(l => l.action !== 'toggle_on').map(log => log.action)).toEqual(['ignore_ephemeral']);
  });

  it('默认全关 0 后台偷跑 Token；开启需显式确认；关闭立即中止 ACP 并 100% 无损保留快照与 Trace', async () => {
    const tasks = [assistantTask({ id: 'atask_guard', title: '看板管家防偷跑验证', state: 'running' })];
    const mock = mockAcpAdapter('梳理完成。\n\n```json steward-update\n{"workstreams":[],"proposals":[]}\n```');
    const { steward } = stewardHarness(tasks, { acp: mock.adapter, enable: false });

    // 1. 默认态全关
    const initial = await steward.snapshotWithModel();
    expect(initial.steward).toMatchObject({
      enabled: false,
      autoTrack: false,
      includeRegularSessions: false,
      sessionState: 'off',
      acp: true
    });

    // 2. 启动 + 通知活动 + 自动 sync 均硬阻断：0 次 ACP 会话创建、0 次调用
    steward.start();
    steward.notifyActivity(true, 'task');
    await steward.sync('event');
    await steward.sync('periodic');
    expect(mock.startSession).not.toHaveBeenCalled();
    expect(mock.sendTurn).not.toHaveBeenCalled();
    await expect(steward.sync('manual')).rejects.toMatchObject({ code: 'STEWARD_DISABLED' });
    await expect(steward.chat('整理一下')).rejects.toMatchObject({ code: 'STEWARD_DISABLED' });

    // 3. 未确认禁止开启总开关或自动追踪
    await expect(steward.updateConfig({ enabled: true })).rejects.toMatchObject({ code: 'STEWARD_CONFIRMATION_REQUIRED' });
    await expect(steward.updateConfig({ autoTrack: true })).rejects.toMatchObject({ code: 'STEWARD_CONFIRMATION_REQUIRED' });

    // 4. 显式确认开启（仍保持仅手动）→ 手动梳理创建 source="steward" 托管 ACP 会话并上报真实 Token
    await steward.updateConfig({ enabled: true, confirmed: true });
    const synced = await steward.sync('manual');
    expect(mock.startSession).toHaveBeenCalledTimes(1);
    expect(mock.startSession.mock.calls[0]![0]).toMatchObject({ source: STEWARD_SESSION_SOURCE });
    expect(mock.sendTurn).toHaveBeenCalledTimes(1);
    expect(synced.workstreams).toHaveLength(1);
    expect(synced.steward.sessionId).toBe('ses_steward_1');
    expect(synced.steward.usage.sessionTotalTokens).toBe(430);
    expect(synced.steward.usage.todayTotalTokens).toBe(430);
    expect(isStewardSession(mock.sessions.get('ses_steward_1'))).toBe(true);

    // 5. 关闭总开关 → 立即 interrupt 中止 + 100% 无损保留事项与历史 sessionId
    const turnedOff = await steward.updateConfig({ enabled: false });
    expect(mock.interrupt).toHaveBeenCalledWith('ses_steward_1');
    expect(turnedOff.steward.enabled).toBe(false);
    expect(turnedOff.steward.sessionId).toBe('ses_steward_1');
    expect(turnedOff.workstreams).toHaveLength(1);

    // 6. 随时可逆重新开启，复用既有快照与会话
    const reopened = await steward.updateConfig({ enabled: true, confirmed: true });
    expect(reopened.steward.enabled).toBe(true);
    expect(reopened.workstreams).toHaveLength(1);
    expect(reopened.steward.sessionId).toBe('ses_steward_1');
  });

  it('解耦主会话模式：无主会话时支持双源统一聚合普通会话、过滤 steward/归档/重复会话，且开关可逆无损', async () => {
    const regularSessions: Session[] = [
      {
        id: 'ses_reg_perm',
        agentId: 'codex',
        state: 'waiting_for_permission',
        cwd: '/repo/a',
        title: '重构支付网关配置',
        runId: 'r1',
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:05:00.000Z'
      },
      {
        id: 'ses_reg_fail',
        agentId: 'claude',
        state: 'failed',
        cwd: '/repo/b',
        title: '排查新加坡节点超时',
        runId: 'r2',
        createdAt: '2026-12-10T00:01:00.000Z',
        updatedAt: '2026-12-10T00:06:00.000Z'
      },
      {
        id: 'ses_steward_hidden',
        agentId: 'codex',
        state: 'idle',
        cwd: '/repo',
        source: STEWARD_SESSION_SOURCE,
        title: '看板管家 · Gen 1',
        runId: 'r3',
        createdAt: '2026-12-10T00:02:00.000Z',
        updatedAt: '2026-12-10T00:02:00.000Z'
      },
      {
        id: 'ses_bound_task',
        agentId: 'codex',
        state: 'thinking',
        cwd: '/repo/c',
        title: '已绑定便签的侧边会话',
        runId: 'r4',
        createdAt: '2026-12-10T00:03:00.000Z',
        updatedAt: '2026-12-10T00:04:00.000Z'
      }
    ];
    const tasks = [assistantTask({ id: 'atask_bound', title: '已绑定便签任务', sessionId: 'ses_bound_task', state: 'running' })];
    const { steward } = stewardHarness(tasks, { sessions: regularSessions, mainSessionId: undefined });

    // 默认未开启普通会话纳管时，只建立便签对应的 1 个事项
    let snap = await steward.sync('manual');
    expect(snap.workstreams).toHaveLength(1);

    // 开启「纳管普通会话列表」后，自动纳管 ses_reg_perm 与 ses_reg_fail，同时排除 steward 会话与已绑定便签的重复会话
    await steward.updateConfig({ includeRegularSessions: true });
    snap = await steward.sync('manual');
    expect(snap.workstreams).toHaveLength(3);
    const permWs = snap.workstreams.find(ws => ws.sessions.some(s => s.id === 'ses_reg_perm'))!;
    const failWs = snap.workstreams.find(ws => ws.sessions.some(s => s.id === 'ses_reg_fail'))!;
    expect(permWs).toMatchObject({ ball: 'user_decision' });
    expect(failWs).toMatchObject({ ball: 'blocked' });
    expect(snap.workstreams.some(ws => ws.sessions.some(s => s.id === 'ses_steward_hidden'))).toBe(false);
    expect(snap.workstreams.some(ws => ws.sessions.some(s => s.id === 'ses_bound_task'))).toBe(false);

    // 关闭「纳管普通会话列表」后无损保留已有事项快照，但不再纳管新增普通会话
    await steward.updateConfig({ includeRegularSessions: false });
    regularSessions.push({
      id: 'ses_reg_after_off',
      agentId: 'codex',
      state: 'completed',
      cwd: '/repo/d',
      title: '关闭后的新普通会话',
      runId: 'r5',
      createdAt: '2026-12-10T01:00:00.000Z',
      updatedAt: '2026-12-10T01:05:00.000Z'
    });
    snap = await steward.sync('manual');
    expect(snap.workstreams).toHaveLength(3);
    expect(snap.workstreams.some(ws => ws.sessions.some(s => s.id === 'ses_reg_after_off'))).toBe(false);
  });

  it('管家对话纠偏走真实 ACP 会话并产出待确认建议卡：绝不静默完结，确认后才执行', async () => {
    const tasks = [
      assistantTask({ id: 'atask_ad', title: 'agent-dock 看板改造', state: 'running' }),
      assistantTask({ id: 'atask_other', title: '个人笔记整理脚本', state: 'closed', outcome: 'accepted' })
    ];
    let targetWsId = '';
    const mock = mockAcpAdapter();
    mock.sendTurn.mockImplementation(async (_sid: string, displayPrompt: string) => {
      if (displayPrompt.includes('完结掉')) {
        return {
          taskId: 'task_chat_1',
          status: 'completed',
          text: `已核查全部事项，发现 1 个非 agent-dock 事项可收尾。\n\n\`\`\`json steward-update\n${JSON.stringify({
            workstreams: [],
            proposals: [{
              kind: 'close_workstreams',
              summary: '完结 1 个非 agent-dock 事项',
              reason: '符合你的指令，且无未合入分支',
              workstreamIds: [targetWsId]
            }]
          })}\n\`\`\``
        };
      }
      return { taskId: 'task_sync_1', status: 'completed', text: '常规梳理完成。' };
    });

    const { steward } = stewardHarness(tasks, { acp: mock.adapter });
    const first = await steward.sync('manual');
    targetWsId = first.workstreams.find(ws => ws.title.includes('个人笔记'))!.id;

    const chatted = await steward.chat('完结掉 agent-dock 以外的事项');
    expect(chatted.proposals).toHaveLength(1);
    expect(chatted.proposals[0]).toMatchObject({ kind: 'close_workstreams', status: 'pending', workstreamIds: [targetWsId] });
    // 未经用户点击确认，事项仍保持 open
    expect(chatted.workstreams.find(ws => ws.id === targetWsId)!.status).toBe('open');

    const applied = await steward.applyProposal(chatted.proposals[0]!.id);
    expect(applied.proposals[0]!.status).toBe('applied');
    expect(applied.workstreams.find(ws => ws.id === targetWsId)!.status).toBe('done');
    expect(applied.applied?.closedWorkstreamIds).toEqual([targetWsId]);
    expect(applied.applied?.auditLogId).toBeTruthy();
    expect(mock.recordReceipt).toHaveBeenCalledTimes(1);
    expect(mock.recordReceipt.mock.calls[0]![2]).toContain('已按你的确认完成 Agentic 完结');
  });

  it('Agentic 完结逐项勾选、未合入分支高风险闸门、联动归档普通会话与原子一键撤销', async () => {
    const regularSessions: Session[] = [
      {
        id: 'ses_clean_reg',
        agentId: 'codex',
        state: 'completed',
        cwd: '/repo/clean',
        title: '整理文档脚本',
        runId: 'r_clean',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z'
      }
    ];
    const tasks = [
      assistantTask({ id: 'atask_unmerged', title: '实验分支改造', cwd: '/wt/risky', state: 'closed', outcome: 'accepted' }),
      assistantTask({ id: 'atask_keep', title: 'agent-dock 核心迭代', state: 'running' })
    ];
    const archived = new Set<string>();
    const archiveSession = vi.fn(async (id: string) => {
      archived.add(id);
      const s = regularSessions.find(item => item.id === id);
      if (s) s.archivedAt = '2026-12-10T12:00:00.000Z';
    });
    const unarchiveSession = vi.fn(async (id: string) => {
      archived.delete(id);
      const s = regularSessions.find(item => item.id === id);
      if (s) delete s.archivedAt;
    });

    let targetIds: string[] = [];
    const mock = mockAcpAdapter();
    mock.sendTurn.mockImplementation(async (_sid: string, displayPrompt: string) => {
      if (displayPrompt.includes('完结')) {
        return {
          taskId: 'task_chat_batch',
          status: 'completed',
          text: `已分析候选事项，其中 1 项存在未合入分支风险。\n\n\`\`\`json steward-update\n${JSON.stringify({
            workstreams: [],
            proposals: [{
              kind: 'close_workstreams',
              summary: '完结 2 个非核心事项',
              reason: '匹配你的筛选条件，注意实验分支仍有未合入提交',
              workstreamIds: targetIds,
              archiveLinkedSessions: true
            }]
          })}\n\`\`\``
        };
      }
      return { taskId: 'task_sync_batch', status: 'completed', text: '常规梳理完成。' };
    });

    const { steward } = stewardHarness(tasks, {
      sessions: regularSessions,
      git: { '/wt/risky': wtGit('feat/risky', 4) },
      acp: mock.adapter,
      archiveSession,
      unarchiveSession
    });
    await steward.updateConfig({ includeRegularSessions: true });
    const synced = await steward.sync('manual');
    const cleanWs = synced.workstreams.find(ws => ws.sessions.some(s => s.id === 'ses_clean_reg'))!;
    const riskyWs = synced.workstreams.find(ws => ws.tasks.some(t => t.id === 'atask_unmerged'))!;
    const keepWs = synced.workstreams.find(ws => ws.tasks.some(t => t.id === 'atask_keep'))!;
    targetIds = [cleanWs.id, riskyWs.id];

    const chatted = await steward.chat('帮我完结非核心事项并清理旧会话');
    const proposal = chatted.proposals[0]!;
    expect(proposal.status).toBe('pending');
    expect(proposal.risk).toBe('high');
    expect(proposal.archiveLinkedSessions).toBe(true);
    expect(proposal.items).toHaveLength(2);
    expect(proposal.items!.find(i => i.id === riskyWs.id)).toMatchObject({ unmerged: true, aheadCount: 4 });
    expect(proposal.items!.find(i => i.id === cleanWs.id)?.archivableSessionIds).toEqual(['ses_clean_reg']);

    // 1. 未经 force 试图把含未合入分支的全集完结 → 被 409 拦截，0 状态改动
    await expect(steward.applyProposal(proposal.id, { force: false })).rejects.toMatchObject({ code: 'WORKSTREAM_UNMERGED_BRANCH' });
    expect(steward.snapshot().workstreams.filter(w => w.status === 'open')).toHaveLength(3);

    // 2. 空勾选拦截
    await expect(steward.applyProposal(proposal.id, { workstreamIds: [] })).rejects.toMatchObject({ code: 'STEWARD_PROPOSAL_EMPTY_SELECTION' });

    // 3. 逐项剔除未合入事项，仅勾选 cleanWs 并开启联动归档 → 无需 force 即可安全执行 + 写 0 Token 执行回执
    const applied = await steward.applyProposal(proposal.id, {
      workstreamIds: [cleanWs.id],
      archiveLinkedSessions: true,
      comment: '保留未合入分支先手动合入'
    });
    expect(applied.applied).toMatchObject({
      proposalId: proposal.id,
      closedWorkstreamIds: [cleanWs.id],
      skippedWorkstreamIds: [riskyWs.id],
      archivedSessionIds: ['ses_clean_reg']
    });
    expect(applied.workstreams.find(w => w.id === cleanWs.id)!.status).toBe('done');
    expect(applied.workstreams.find(w => w.id === riskyWs.id)!.status).toBe('open');
    expect(applied.workstreams.find(w => w.id === keepWs.id)!.status).toBe('open');
    expect(archived.has('ses_clean_reg')).toBe(true);
    expect(mock.recordReceipt).toHaveBeenCalledTimes(1);
    expect(mock.recordReceipt.mock.calls[0]![2]).toContain('保留未合入分支先手动合入');

    // 4. 一键撤销 batch_close 日志 → 原子重开事项 + 取消归档关联会话
    const undone = await steward.toggleLog(applied.applied!.auditLogId!);
    expect(undone.workstreams.find(w => w.id === cleanWs.id)!.status).toBe('open');
    expect(unarchiveSession).toHaveBeenCalledWith('ses_clean_reg');
    expect(archived.has('ses_clean_reg')).toBe(false);
  });

  it('applyProposal（无会话归档）与 dismissProposal 跳过重复 listSessions 刷新，多提案并发无多余扫描', async () => {
    const store = new CopilotHubStore(':memory:');
    const nowIso = new Date().toISOString();
    const listSessions = vi.fn(async () => [{
      id: 'ses_warm',
      title: 'Warm session',
      state: 'idle',
      createdAt: nowIso,
      updatedAt: nowIso
    }]);
    const steward = new BoardStewardService({
      store,
      listTasks: () => [],
      listSessions,
      mainSessionId: () => undefined,
      pendingCards: async () => []
    });
    cleanups.push(() => { steward.stop(); store.close(); });

    const baseWs = {
      titleLocked: false,
      status: 'open' as const,
      ball: 'ready_to_close' as const,
      stage: '建议完结',
      stageTrail: ['建议完结'],
      stageIndex: 0,
      progress: 1,
      nextAction: '',
      pinned: false,
      deliverables: [],
      cardIds: [],
      completionProposed: true,
      lastActivityAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    store.saveWorkstream({ ...baseWs, id: 'ws_p1', title: '待完结事项 1' });
    store.saveWorkstream({ ...baseWs, id: 'ws_p2', title: '待完结事项 2' });
    const propApply = store.addProposal({
      kind: 'close_workstreams',
      summary: '完结事项 1',
      workstreamIds: ['ws_p1']
    });
    const propDismiss = store.addProposal({
      kind: 'close_workstreams',
      summary: '完结事项 2',
      workstreamIds: ['ws_p2']
    });

    // 先预热 cachedSessions
    await steward.snapshotWithModel();
    expect(listSessions).toHaveBeenCalledTimes(1);

    // applyProposal 不归档会话时：仅在开头刷新一次 listSessions，尾部 snapshotWithModel 不重复调用
    listSessions.mockClear();
    const applied = await steward.applyProposal(propApply.id, { workstreamIds: ['ws_p1'] });
    expect(applied.applied?.closedWorkstreamIds).toEqual(['ws_p1']);
    expect(listSessions).toHaveBeenCalledTimes(1);

    // dismissProposal 不修改任何会话：命中预热缓存，0 次 listSessions 调用
    listSessions.mockClear();
    const dismissed = await steward.dismissProposal(propDismiss.id, '先保留');
    expect(dismissed.proposals.find(p => p.id === propDismiss.id)?.status).toBe('dismissed');
    expect(listSessions).toHaveBeenCalledTimes(0);
  });

  it('决策收件箱与管家抽屉原生打通、解耦模式可用、跳过/恢复/手工完结三端实时同步去重', async () => {
    const tasks = [
      assistantTask({ id: 'atask_ready_1', title: '发布检查清单整理', state: 'closed', outcome: 'accepted' })
    ];
    let targetWsId = '';
    const mock = mockAcpAdapter();
    mock.sendTurn.mockImplementation(async (_sid: string, displayPrompt: string) => {
      if (displayPrompt.includes('收尾')) {
        return {
          taskId: 'task_inbox_sync',
          status: 'completed',
          text: `建议收尾。\n\n\`\`\`json steward-update\n${JSON.stringify({
            workstreams: [],
            proposals: [{
              kind: 'close_workstreams',
              summary: '收尾 1 个已完成事项',
              reason: '所有子任务均已验收通过',
              workstreamIds: [targetWsId]
            }]
          })}\n\`\`\``
        };
      }
      return { taskId: 'task_sync_ok', status: 'completed', text: '梳理完成。' };
    });

    const { outputPlugins } = harness([]);
    const hub = new CopilotHubService({
      databaseUrl: ':memory:',
      outputPlugins,
      listSessionTasks: async () => [],
      listAssistantTasks: () => tasks,
      mainSessionId: () => undefined,
      acp: mock.adapter
    });
    cleanups.push(() => hub.stop());
    await hub.steward.updateConfig({ enabled: true, confirmed: true });
    const first = await hub.steward.sync('manual');
    targetWsId = first.workstreams[0]!.id;

    await hub.steward.chat('把已验收的事项收尾');
    const proposalId = hub.steward.snapshot().proposals[0]!.id;

    // 1. 无主会话解耦模式：GLOBAL_DECISION_INBOX_SESSION_ID 与任意会话均能原生看到管家提案卡
    const globalInbox = await hub.inbox.snapshot(GLOBAL_DECISION_INBOX_SESSION_ID);
    expect(globalInbox.active).toHaveLength(1);
    expect(globalInbox.active[0]).toMatchObject({
      pluginId: STEWARD_PROPOSAL_PLUGIN_ID,
      instanceId: proposalId,
      kind: 'confirm',
      source: 'steward',
      title: '收尾 1 个已完成事项'
    });
    expect(globalInbox.active[0]!.stewardProposal?.items?.map(i => i.id)).toEqual([targetWsId]);

    // 2. 再次 sync 时管家不会把自己投射进收件箱的提案误认成用户询问卡导致 ball 退回 user_decision
    const resynced = await hub.steward.sync('manual');
    expect(resynced.workstreams[0]!.ball).toBe('ready_to_close');

    // 3. 在收件箱跳过 → 同步驳回管家提案；在收件箱撤销恢复 → 同步回到 pending
    await hub.inbox.dismiss(GLOBAL_DECISION_INBOX_SESSION_ID, STEWARD_PROPOSAL_PLUGIN_ID, proposalId);
    expect((await hub.inbox.snapshot(GLOBAL_DECISION_INBOX_SESSION_ID)).active).toEqual([]);
    expect(hub.steward.snapshot().proposals[0]!.status).toBe('dismissed');

    await hub.inbox.restore(GLOBAL_DECISION_INBOX_SESSION_ID, STEWARD_PROPOSAL_PLUGIN_ID, proposalId);
    expect((await hub.inbox.snapshot(GLOBAL_DECISION_INBOX_SESSION_ID)).active).toHaveLength(1);
    expect(hub.steward.snapshot().proposals[0]!.status).toBe('pending');

    // 4. 在事项总览手工完结后 → 自动清理已无目标的待确认提案，收件箱与管家抽屉同时归零（0 脏卡片）
    hub.steward.close(targetWsId);
    expect((await hub.inbox.snapshot(GLOBAL_DECISION_INBOX_SESSION_ID)).active).toEqual([]);
    expect(hub.steward.snapshot().proposals.filter(p => p.status === 'pending')).toEqual([]);
  });

  it('打回重看 rework 同时支持主会话便签与解耦普通会话：拉回 AI 推进中、清理待完结提案、写入审计与回执', async () => {
    const regularSessions: Session[] = [
      {
        id: 'ses_reg_done',
        agentId: 'codex',
        state: 'completed',
        cwd: '/repo/notes',
        title: '个人笔记脚本',
        runId: 'r_notes',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z'
      }
    ];
    const tasks = [
      assistantTask({ id: 'atask_done_1', title: '看板性能专项', state: 'closed', outcome: 'accepted' })
    ];
    const reworkAssistantTask = vi.fn(async () => undefined);
    const dispatchSessionMessage = vi.fn(async () => undefined);
    const mock = mockAcpAdapter();

    let proposalTargets: string[] = [];
    mock.sendTurn.mockImplementation(async (_sid: string, displayPrompt: string) => {
      if (displayPrompt.includes('收尾')) {
        return {
          taskId: 'task_rework_prop',
          status: 'completed',
          text: `建议收尾。\n\n\`\`\`json steward-update\n${JSON.stringify({
            workstreams: [],
            proposals: [{
              kind: 'close_workstreams',
              summary: '收尾 2 个已完成事项',
              reason: '均已完成',
              workstreamIds: proposalTargets
            }]
          })}\n\`\`\``
        };
      }
      return { taskId: 'task_rework_sync', status: 'completed', text: '梳理完成。' };
    });

    const { steward } = stewardHarness(tasks, {
      sessions: regularSessions,
      acp: mock.adapter,
      reworkAssistantTask,
      dispatchSessionMessage
    });
    await steward.updateConfig({ includeRegularSessions: true });
    const synced = await steward.sync('manual');
    const taskWs = synced.workstreams.find(ws => ws.tasks.some(t => t.id === 'atask_done_1'))!;
    const regWs = synced.workstreams.find(ws => ws.sessions.some(s => s.id === 'ses_reg_done'))!;
    proposalTargets = [taskWs.id, regWs.id];

    await steward.chat('把完成的事项收尾');
    expect(steward.snapshot().proposals.filter(p => p.status === 'pending')).toHaveLength(1);

    // 1. 先完结 taskWs，再打回重看 → 恢复 open + ball='ai_working' + stage='返工重看' + 触发 reworkAssistantTask
    steward.close(taskWs.id);
    expect(steward.snapshot().workstreams.find(w => w.id === taskWs.id)!.status).toBe('done');
    const reworkedTask = await steward.rework(taskWs.id, { reason: '补充 390px 移动端暗色验证' });
    expect(reworkAssistantTask).toHaveBeenCalledTimes(1);
    expect(reworkAssistantTask.mock.calls[0]![0]).toBe('atask_done_1');
    expect(reworkAssistantTask.mock.calls[0]![1]).toContain('补充 390px 移动端暗色验证');
    expect(reworkedTask.reworked).toMatchObject({
      workstreamId: taskWs.id,
      mode: 'assistant_task',
      targetId: 'atask_done_1'
    });
    expect(reworkedTask.workstreams.find(w => w.id === taskWs.id)).toMatchObject({
      status: 'open',
      ball: 'ai_working',
      stage: '返工重看',
      completionProposed: false
    });
    expect(reworkedTask.logs[0]?.action).toBe('rework');

    // 2. 打回解耦普通会话事项 → 触发 dispatchSessionMessage，并自动清掉仅剩它的待完结提案
    const reworkedSession = await steward.rework(regWs.id, { reason: '脚本在空目录会报错，请补单测' });
    expect(dispatchSessionMessage).toHaveBeenCalledTimes(1);
    expect(dispatchSessionMessage.mock.calls[0]![0]).toBe('ses_reg_done');
    expect(dispatchSessionMessage.mock.calls[0]![1]).toContain('脚本在空目录会报错，请补单测');
    expect(reworkedSession.reworked).toMatchObject({
      workstreamId: regWs.id,
      mode: 'regular_session',
      targetId: 'ses_reg_done'
    });
    expect(reworkedSession.proposals.filter(p => p.status === 'pending')).toEqual([]);
    expect(mock.recordReceipt).toHaveBeenCalled();

    // 3. 在标准 Composer 里热切模型与思考深度 → 持久化并热同步到活跃管家 ACP 会话
    const switched = await steward.updateConfig({ model: 'gpt-5.4', reasoningEffort: 'high' });
    expect(switched.steward.model).toBe('gpt-5.4');
    expect(switched.steward.reasoningEffort).toBe('high');
    expect(mock.setModel).toHaveBeenCalledWith(switched.steward.sessionId, 'gpt-5.4');
    expect(mock.setReasoningEffort).toHaveBeenCalledWith(switched.steward.sessionId, 'high');
  });

  it('Issue #133 回归：Agent 无默认 model 时绝不将展示名泄漏成 steward.model，自动清洗历史 SQLite 脏数据并支持优雅切换 Agent', async () => {
    const tasks = [
      assistantTask({ id: 'atask_i133', title: '看板管家模型级联修复', state: 'running' })
    ];
    const mock = mockAcpAdapter();
    mock.adapter.listAgents = async () => [
      { id: 'antigravity', name: 'Google Antigravity' },
      { id: 'codex', name: 'Codex' },
      { id: 'claude', name: 'Claude Code', model: 'claude-sonnet-4-5' }
    ];
    mock.adapter.getKnownModelIds = async agentId => (
      agentId === 'antigravity'
        ? ['gemini-4-neon', 'gemini-helium', 'claude-opus-5-5']
        : agentId === 'codex'
          ? ['gpt-5.4', 'gpt-5.4-mini']
          : ['claude-sonnet-4-5', 'claude-opus-4-6']
    );

    const { store, steward } = stewardHarness(tasks, { acp: mock.adapter, enable: false });

    // 1. 首次开启并选择无默认 model 字段的 Google Antigravity → steward.model 不得等于 agent.name
    const enabled = await steward.updateConfig({ enabled: true, confirmed: true, agentId: 'antigravity' });
    expect(enabled.steward.agentId).toBe('antigravity');
    expect(enabled.steward.agentName).toBe('Google Antigravity');
    expect(enabled.steward.model).toBe('rules');
    expect(enabled.steward.model).not.toBe('Google Antigravity');
    expect(enabled.steward.model).not.toBe('antigravity');

    // 2. 服务端拒绝把 Agent 展示名或 Agent ID 保存成 model，也不调用 acp.setModel
    await expect(steward.updateConfig({ model: 'Google Antigravity' })).rejects.toMatchObject({
      code: 'INVALID_STEWARD_MODEL',
      statusCode: 400
    });
    await expect(steward.updateConfig({ model: 'antigravity' })).rejects.toMatchObject({
      code: 'INVALID_STEWARD_MODEL',
      statusCode: 400
    });
    expect(mock.setModel).not.toHaveBeenCalled();

    // 3. 兼容清洗历史版本已落盘进 SQLite 的脏 model（"Google Antigravity"）以及受污染的 liveSession.model
    const rawState = store.getJson<Record<string, unknown>>('steward.state', {});
    store.setJson('steward.state', { ...rawState, model: 'Google Antigravity' });
    const cleanedSnap = await steward.snapshotWithModel();
    expect(cleanedSnap.steward.model).toBe('rules');
    expect(cleanedSnap.steward.agentName).toBe('Google Antigravity');
    expect(store.getJson<Record<string, unknown>>('steward.state', {}).model).toBeUndefined();

    // 若 SQLite 里是 agentId 脏值，在 ensureStewardSession 启动 ACP 会话前也会被自动清洗，绝不传给 startSession
    const rawState2 = store.getJson<Record<string, unknown>>('steward.state', {});
    store.setJson('steward.state', { ...rawState2, model: 'antigravity' });
    const synced = await steward.sync('manual');
    expect(mock.startSession).toHaveBeenCalledTimes(1);
    expect(mock.startSession.mock.calls[0]![0]).toMatchObject({ agentId: 'antigravity' });
    expect(mock.startSession.mock.calls[0]![0]).not.toHaveProperty('model');
    const firstSessionId = synced.steward.sessionId!;
    expect(firstSessionId).toBeTruthy();

    // 即使旧托管会话对象本身曾被写入脏 model，snapshotWithModel 仍会拦截清洗
    mock.sessions.set(firstSessionId, { ...mock.sessions.get(firstSessionId)!, model: 'Google Antigravity' });
    expect((await steward.snapshotWithModel()).steward.model).toBe('rules');

    // 4. 在 Antigravity 下设置合法模型与思考深度 → 持久化并热同步
    const configured = await steward.updateConfig({ model: 'gemini-4-neon', reasoningEffort: 'xhigh' });
    expect(configured.steward.model).toBe('gemini-4-neon');
    expect(configured.steward.reasoningEffort).toBe('xhigh');
    expect(mock.setModel).toHaveBeenCalledWith(firstSessionId, 'gemini-4-neon');
    expect(mock.setReasoningEffort).toHaveBeenCalledWith(firstSessionId, 'xhigh');

    // 5. 切换管家 Agent（antigravity -> codex）：
    //    - 清空不兼容的旧模型（gemini-4-neon）与思考深度（xhigh）
    //    - 归档旧托管会话并换代，绝不静默启动新会话或偷跑 Token
    const startCallsBeforeSwitch = mock.startSession.mock.calls.length;
    const sendCallsBeforeSwitch = mock.sendTurn.mock.calls.length;
    const switchedAgent = await steward.updateConfig({ agentId: 'codex' });
    expect(switchedAgent.steward.agentId).toBe('codex');
    expect(switchedAgent.steward.agentName).toBe('Codex');
    expect(switchedAgent.steward.model).toBe('rules');
    expect(switchedAgent.steward.reasoningEffort).toBeUndefined();
    expect(switchedAgent.steward.sessionId).toBeUndefined();
    expect(switchedAgent.steward.ancestorSessionIds).toContain(firstSessionId);
    expect(switchedAgent.steward.generation).toBe(2);
    expect(mock.archiveSession).toHaveBeenCalledWith(firstSessionId);
    expect(mock.startSession).toHaveBeenCalledTimes(startCallsBeforeSwitch);
    expect(mock.sendTurn).toHaveBeenCalledTimes(sendCallsBeforeSwitch);
    expect(switchedAgent.logs[0]?.action).toBe('switch_agent');

    // 6. 切到带合法默认模型的 Agent（claude）→ 返回其合法默认模型，下一次显式对话惰性建新会话
    const switchedClaude = await steward.updateConfig({ agentId: 'claude' });
    expect(switchedClaude.steward.agentId).toBe('claude');
    expect(switchedClaude.steward.agentName).toBe('Claude Code');
    expect(switchedClaude.steward.model).toBe('claude-sonnet-4-5');

    // 切换至不存在的 Agent 应拒绝
    await expect(steward.updateConfig({ agentId: 'non-existent-agent' })).rejects.toMatchObject({
      code: 'STEWARD_AGENT_NOT_FOUND',
      statusCode: 400
    });
  });

  it('跨节点便签与普通会话正确透传 nodeId / nodeName 到事项总览，且跳过远端路径的本地 git 探测', async () => {
    const remoteTask = assistantTask({
      id: 'atask_remote_1',
      title: 'NAS 备份脚本优化',
      cwd: '/volume1/scripts/backup',
      state: 'running',
      sessionId: 'ses_remote_task_1',
      nodeId: 'node_nas',
      nodeName: 'nas-q4'
    });
    const remoteSession = {
      id: 'ses_remote_reg_1',
      agentId: 'codex',
      state: 'completed' as const,
      cwd: '/srv/sg-vps/app',
      title: '新加坡 VPS 监控面板排查',
      runId: 'remote:node_vps:ses_remote_reg_1',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:05:00.000Z',
      nodeId: 'node_vps',
      nodeName: 'sg-vps'
    };
    const gitProbe = vi.fn(async () => wtGit('feat/should-not-run', 3));
    const store = new CopilotHubStore(':memory:');
    const steward = new BoardStewardService({
      store,
      listTasks: () => [remoteTask],
      listSessions: () => [remoteSession],
      resolveNodeName: id => (id === 'node_nas' ? 'nas-q4' : id === 'node_vps' ? 'sg-vps' : undefined),
      mainSessionId: () => undefined,
      pendingCards: async () => [],
      git: gitProbe
    });
    cleanups.push(() => { steward.stop(); store.close(); });
    await steward.updateConfig({ enabled: true, confirmed: true, includeRegularSessions: true });
    const snap = await steward.sync('manual');

    expect(gitProbe).not.toHaveBeenCalled();
    const nasWs = snap.workstreams.find(ws => ws.tasks.some(t => t.id === 'atask_remote_1'))!;
    const vpsWs = snap.workstreams.find(ws => ws.sessions.some(s => s.id === 'ses_remote_reg_1'))!;
    expect(nasWs.tasks[0]).toMatchObject({ id: 'atask_remote_1', nodeId: 'node_nas', nodeName: 'nas-q4' });
    expect(vpsWs.sessions[0]).toMatchObject({ id: 'ses_remote_reg_1', nodeId: 'node_vps', nodeName: 'sg-vps' });
  });

  it('parseStewardDirective 容错解析结构化指令与普通文本', () => {
    expect(parseStewardDirective('纯文本回复')).toEqual({ workstreams: [], proposals: [], preferences: [] });
    const parsed = parseStewardDirective('说明\n```json steward-update\n{"workstreams":[{"id":"ws_1","progress":"推进中"}],"proposals":[{"kind":"close_workstreams","summary":"收尾","workstreamIds":["ws_1"]}],"preferences":["中文回复"]}\n```');
    expect(parsed.workstreams).toEqual([{ id: 'ws_1', progress: '推进中' }]);
    expect(parsed.proposals).toHaveLength(1);
    expect(parsed.preferences).toEqual(['中文回复']);
    expect(parsed.diagnostics).toBeUndefined();
  });

  it('Issue #139：parseStewardDirective 宽容兼容 title/nextAction/蛇形字段与缺省 summary，且不静默吞掉异常块', () => {
    // 1. 兼容 title、nextAction、workstream_ids、close_workstream 单数别名、尾逗号及多代码块取最后一个 steward-update
    const reply = [
      '先看一个普通示例：',
      '```json',
      '{"note": "ignore me"}',
      '```',
      '以下是真正指令：',
      '```json steward-update',
      '{',
      '  "workstreams": [{"workstream_id": "ws_1", "progress": "已验证", "nextAction": "合入 main",}],',
      '  "proposals": [',
      '    {"kind": "close_workstream", "title": "完结 7 天前的旧事项", "description": "全部已结束", "workstream_ids": ["ws_1", {"id": "ws_2"}], "archive_linked_sessions": true},',
      '    {"type": "closeWorkstreams", "filter": {"ball": "ready_to_close", "olderThanDays": 7, "excludeUnmerged": true, "excludeProjects": ["agent-dock"]},}',
      '  ],',
      '  "preferences": [{"text": "7天前无分支事项优先收尾"}]',
      '}',
      '```'
    ].join('\n');
    const parsed = parseStewardDirective(reply);
    expect(parsed.diagnostics).toBeUndefined();
    expect(parsed.workstreams).toEqual([{ id: 'ws_1', progress: '已验证', next: '合入 main' }]);
    expect(parsed.proposals).toHaveLength(2);
    expect(parsed.proposals[0]).toMatchObject({
      kind: 'close_workstreams',
      summary: '完结 7 天前的旧事项',
      reason: '全部已结束',
      workstreamIds: ['ws_1', 'ws_2'],
      archiveLinkedSessions: true
    });
    expect(parsed.proposals[1]).toMatchObject({
      kind: 'close_workstreams',
      summarySynthesized: true,
      filter: {
        balls: ['ready_to_close'],
        minInactiveHours: 168,
        excludeUnmerged: true,
        excludeCwdIncludes: ['agent-dock']
      }
    });
    expect(parsed.preferences).toEqual(['7天前无分支事项优先收尾']);

    // 2. JSON 损坏时保留可观测 diagnostics，不静默返回空
    const broken = parseStewardDirective('说明\n```json steward-update\n{"proposals": [{"kind": "close_workstreams"\n```');
    expect(broken.proposals).toEqual([]);
    expect(broken.diagnostics?.hasBlock).toBe(true);
    expect(broken.diagnostics?.parseError).toBeTruthy();
    expect(broken.diagnostics?.warnings.length).toBeGreaterThan(0);

    // 3. 未知提案 kind 与缺 id 的 workstream 记录在 dropped 诊断中，同批次合法提案仍保留
    const mixed = parseStewardDirective([
      '```json steward-update',
      JSON.stringify({
        workstreams: [{ progress: '缺少 id' }, { id: 'ws_ok', nextAction: '下一步' }],
        proposals: [
          { kind: 'destroy_world', title: '无效动作' },
          { kind: 'close_workstreams', title: '合法提案', workstreamIds: ['ws_ok'] }
        ]
      }),
      '```'
    ].join('\n'));
    expect(mixed.workstreams).toEqual([{ id: 'ws_ok', next: '下一步' }]);
    expect(mixed.proposals).toHaveLength(1);
    expect(mixed.proposals[0]!.summary).toBe('合法提案');
    expect(mixed.diagnostics?.droppedProposals).toHaveLength(1);
    expect(mixed.diagnostics?.droppedWorkstreams).toHaveLength(1);
  });

  it('Issue #139：模型输出 title 字段的 close_workstreams 提案稳定入库并联动待拍板；异常指令留痕 warn 与 UI 提醒', async () => {
    const tasks = [
      assistantTask({ id: 'atask_alias_1', title: '历史巡检脚本整理', state: 'closed', outcome: 'accepted' })
    ];
    let targetWsId = '';
    const warn = vi.fn();
    const mock = mockAcpAdapter();
    let mode: 'alias' | 'broken' | 'clean' = 'alias';
    mock.sendTurn.mockImplementation(async () => {
      if (mode === 'broken') {
        return { taskId: 't_broken', status: 'completed', text: '处理中\n```json steward-update\n{"proposals":[{"kind":"close_workstreams",\n```' };
      }
      if (mode === 'alias') {
        return {
          taskId: 't_alias',
          status: 'completed',
          text: `已整理完成。\n\n\`\`\`json steward-update\n${JSON.stringify({
            workstreams: [{ id: targetWsId, nextAction: '确认即可完结' }],
            proposals: [{ kind: 'close_workstreams', title: '收尾 1 个历史巡检事项', workstream_ids: [targetWsId] }]
          })}\n\`\`\``
        };
      }
      return { taskId: 't_clean', status: 'completed', text: '一切正常。' };
    });

    const { outputPlugins } = harness([]);
    const hub = new CopilotHubService({
      databaseUrl: ':memory:',
      outputPlugins,
      listSessionTasks: async () => [],
      listAssistantTasks: () => tasks,
      mainSessionId: () => undefined,
      acp: mock.adapter,
      log: { warn }
    });
    cleanups.push(() => hub.stop());
    await hub.steward.updateConfig({ enabled: true, confirmed: true });

    // 首次同步只建事项（使用 clean 响应）
    mode = 'clean';
    const first = await hub.steward.sync('manual');
    targetWsId = first.workstreams[0]!.id;

    // 1. 模型用 title + workstream_ids + nextAction → 不再静默丢弃，稳定进 proposals、待拍板与关联 proposalId 的审计日志
    mode = 'alias';
    const chatted = await hub.steward.chat('把历史巡检收尾');
    expect(chatted.proposals).toHaveLength(1);
    const prop = chatted.proposals[0]!;
    expect(prop).toMatchObject({ kind: 'close_workstreams', status: 'pending', summary: '收尾 1 个历史巡检事项', workstreamIds: [targetWsId] });
    expect(chatted.workstreams[0]!.nextAction).toBe('确认即可完结');
    const actionLog = chatted.logs.find(l => l.action === 'propose_action');
    expect(actionLog?.diff).toEqual({ type: 'proposal', proposalId: prop.id, kind: 'close_workstreams' });
    const inboxSnap = await hub.inbox.snapshot(GLOBAL_DECISION_INBOX_SESSION_ID);
    expect(inboxSnap.active.some(card => card.instanceId === prop.id && card.pluginId === STEWARD_PROPOSAL_PLUGIN_ID)).toBe(true);

    // 2. JSON 损坏时：记 log.warn + 写 directive_warning 审计日志 + 暴露 lastDirectiveWarning
    mode = 'broken';
    const afterBroken = await hub.steward.chat('再来一次');
    expect(warn).toHaveBeenCalled();
    expect(afterBroken.steward.lastDirectiveWarning).toContain('JSON 解析失败');
    expect(afterBroken.logs.some(l => l.action === 'directive_warning')).toBe(true);

    // 3. 下一轮干净解析后自动清除 lastDirectiveWarning
    mode = 'clean';
    const afterClean = await hub.steward.chat('确认状态');
    expect(afterClean.steward.lastDirectiveWarning).toBeUndefined();
  });

  it('Issue #139：突破 25/35 硬截断，支持 300+ 历史事项全量统计、按条件批量提案、一键确认与原子撤销', async () => {
    const store = new CopilotHubStore(':memory:');
    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 14 * 86_400_000).toISOString();
    const recentIso = new Date(nowMs - 12 * 3_600_000).toISOString();
    const liveTasks: AssistantTask[] = [];

    // 预置 40 条早期已完结事项（验证不会被早期的 done 事项挤占快照窗口）
    for (let i = 0; i < 40; i++) {
      store.createWorkstream({
        id: `ws_done_${i}`,
        title: `早期已完结事项 ${i}`,
        status: 'done',
        ball: 'done',
        stage: '已完结',
        createdAt: new Date(nowMs - (60 - i * 0.1) * 86_400_000).toISOString(),
        lastActivityAt: oldIso,
        closedAt: oldIso,
        closedBy: 'user'
      });
    }
    // 预置 160 条超过 7 天未动的安全可收尾事项（跨越 25 / 35 / 100 阈值）
    for (let i = 0; i < 160; i++) {
      store.createWorkstream({
        id: `ws_old_safe_${i}`,
        title: `陈旧历史任务 ${i}`,
        status: 'open',
        ball: 'ready_to_close',
        stage: '建议完结',
        cwd: i % 2 === 0 ? '/workspace/side-notes' : '/workspace/legacy-tools',
        completionProposed: true,
        lastActivityAt: oldIso
      });
    }
    // 预置 8 条超过 7 天但有未合入分支的风险事项（通过 git probe 保持真实未合入分支事实）
    const gitMap: Record<string, GitInfo> = {};
    for (let i = 0; i < 8; i++) {
      const cwd = `/workspace/unmerged-old-${i}`;
      gitMap[cwd] = wtGit(`feat/old-${i}`, 2);
      store.createWorkstream({
        id: `ws_old_unmerged_${i}`,
        title: `未合入旧分支 ${i}`,
        status: 'open',
        ball: 'user_review_merge',
        stage: '合入 main',
        cwd,
        branch: `feat/old-${i}`,
        deliverables: [{ kind: 'branch', label: `feat/old-${i}`, unmerged: true, aheadCount: 2 }],
        lastActivityAt: oldIso
      });
    }
    // 预置 12 条最近活跃的 agent-dock 事项（前 6 条绑定运行中便签，后 6 条可收尾）
    for (let i = 0; i < 12; i++) {
      const wsId = `ws_recent_${i}`;
      store.createWorkstream({
        id: wsId,
        title: `agent-dock 新需求 ${i}`,
        status: 'open',
        ball: i < 6 ? 'ai_working' : 'ready_to_close',
        stage: i < 6 ? '执行' : '建议完结',
        cwd: '/workspace/agent-dock',
        lastActivityAt: recentIso
      });
      if (i < 6) {
        const taskId = `atask_recent_${i}`;
        liveTasks.push(assistantTask({ id: taskId, title: `agent-dock 新需求 ${i}`, state: 'running', updatedAt: recentIso }));
        store.addLink({ workstreamId: wsId, entityKind: 'task', entityId: taskId, role: 'primary', linkedBy: 'steward' });
      }
    }

    // 验证大量日志（> 520 条）下 getLog / getProposal 直查不被 500 上限截断
    const earlyLog = store.addLog({ generation: 1, action: 'create', summary: '最早日志', actor: 'steward' });
    for (let i = 0; i < 520; i++) {
      store.addLog({ generation: 1, action: 'update', summary: `日志 ${i}`, actor: 'steward' });
    }
    expect(store.getLog(earlyLog.id)?.id).toBe(earlyLog.id);

    const mock = mockAcpAdapter();
    mock.sendTurn.mockImplementation(async () => ({
      taskId: 'task_bulk_filter',
      status: 'completed',
      text: `已按全量统计筛查出 160 个 7 天前且无未合入分支的可收尾事项。\n\n\`\`\`json steward-update\n${JSON.stringify({
        proposals: [{
          kind: 'close_workstreams',
          title: '批量完结 7 天前安全可收尾事项',
          reason: '超过 7 天未动且排除了 8 个含未合入分支事项',
          filter: { balls: ['ready_to_close'], olderThanDays: 7, excludeUnmerged: true }
        }]
      })}\n\`\`\``
    }));

    const { outputPlugins } = harness([]);
    const steward = new BoardStewardService({
      store,
      listTasks: () => liveTasks,
      mainSessionId: () => undefined,
      pendingCards: async () => [],
      git: async cwd => gitMap[cwd],
      acp: mock.adapter
    });
    const inbox = new DecisionInboxService({
      store,
      outputPlugins,
      listTasks: async () => [],
      listPendingStewardProposals: () => steward.listPendingProposals(),
      dismissStewardProposal: (id, comment) => steward.dismissProposal(id, comment),
      restoreStewardProposal: id => steward.restoreProposal(id)
    });
    cleanups.push(() => { steward.stop(); store.close(); });
    await steward.updateConfig({ enabled: true, confirmed: true });

    // 1. 分页查询接口：全量统计准确 + 分页无截断
    const page1 = steward.queryWorkstreams({ status: 'open', balls: ['ready_to_close'], minInactiveHours: 7 * 24, excludeUnmerged: true, limit: 50, offset: 0 });
    expect(page1.total).toBe(160);
    expect(page1.items).toHaveLength(50);
    expect(page1.hasMore).toBe(true);
    expect(page1.summary.totalOpen).toBe(180);
    expect(page1.summary.totalDone).toBe(40);
    expect(page1.summary.totalReadyToClose).toBe(166);
    expect(page1.summary.totalSafeReadyToClose).toBe(166);
    expect(page1.summary.totalUnmerged).toBe(8);
    expect(page1.summary.olderThan.days7.safeReadyToClose).toBe(160);

    // 2. 对话 Prompt 注入了 totalOpen / totalReadyToClose / truncated 标记，并展开了全部 160 条规则命中项
    const chatted = await steward.chat('所有 7 天以前的都可以关掉');
    const sentPrompt = String(mock.sendTurn.mock.calls[0]![2]);
    expect(sentPrompt).toContain('"totalOpen": 180');
    expect(sentPrompt).toContain('"totalReadyToClose": 166');
    expect(sentPrompt).toContain('"totalUnmerged": 8');
    expect(sentPrompt).toContain('"truncated": true');
    expect(sentPrompt).not.toContain('ws_done_0');

    expect(chatted.proposals).toHaveLength(1);
    const bulkProposal = chatted.proposals[0]!;
    expect(bulkProposal.workstreamIds).toHaveLength(160);
    expect(bulkProposal.items).toHaveLength(160);
    expect(bulkProposal.risk).toBe('medium');

    // 3. 决策收件箱「待拍板」同步可见全部 160 项
    const inboxSnap = await inbox.snapshot(GLOBAL_DECISION_INBOX_SESSION_ID);
    expect(inboxSnap.active).toHaveLength(1);
    expect(inboxSnap.active[0]!.stewardProposal?.items).toHaveLength(160);

    // 4. 一键确认批量完结全部 160 项（事务写入）+ 原子一键撤销全部恢复为 open
    const applied = await steward.applyProposal(bulkProposal.id, { workstreamIds: bulkProposal.workstreamIds });
    expect(applied.applied?.closedWorkstreamIds).toHaveLength(160);
    expect(applied.workstreams.filter(w => w.status === 'open')).toHaveLength(20);
    expect(applied.workstreams.filter(w => w.id.startsWith('ws_old_unmerged_') && w.status === 'open')).toHaveLength(8);
    expect(mock.recordReceipt.mock.calls[0]![2]).toContain('其余 140 个事项');

    const undone = await steward.toggleLog(applied.applied!.auditLogId!);
    expect(undone.workstreams.filter(w => w.status === 'open')).toHaveLength(180);

    // 5. 0 Token 确定性按规则生成提案（proposeByFilter）同样不自动关闭、支持按目录排除 agent-dock
    const byFilterSnap = await steward.proposeByFilter({
      kind: 'close_workstreams',
      filter: { balls: ['ready_to_close'], excludeCwdIncludes: ['agent-dock'], excludeUnmerged: true }
    });
    const pendingFilterProposal = byFilterSnap.proposals.find(p => p.status === 'pending')!;
    expect(pendingFilterProposal.workstreamIds).toHaveLength(160);
    expect(byFilterSnap.workstreams.filter(w => w.status === 'open')).toHaveLength(180);
  });

  it('卡片只在共享至少 2 个词元时才按相似度挂到事项', () => {
    expect(cardMatches('发布 @agent-dock/cli@beta', '生产发布流程自动化', 0.3)).toBe(false);
    expect(cardMatches('发布流程：发布 beta', '生产发布流程自动化', 0.3)).toBe(true);
  });

  it('相似度与卡片键拆分', () => {
    expect(similarity('决策收件箱前端', '决策收件箱后端')).toBeGreaterThan(0.5);
    expect(similarity('发布 beta', '新加坡天气')).toBe(0);
    expect(splitCardKey('builtin:ask-user-question:q_1')).toMatchObject({ pluginId: 'builtin:ask-user-question', instanceId: 'q_1' });
    expect(splitCardKey('local:deploy-approval:abc')).toMatchObject({ pluginId: 'local:deploy-approval', instanceId: 'abc' });
  });
});

describe('CopilotHubService 触发分级', () => {
  it('便签状态跃迁（受阻 → 运行中）按里程碑尽快重算球权，同状态进度刷新只进合并窗口', () => {
    const { outputPlugins } = harness([]);
    const hub = new CopilotHubService({
      databaseUrl: ':memory:',
      outputPlugins,
      listSessionTasks: async () => [],
      listAssistantTasks: () => [],
      mainSessionId: () => undefined
    });
    cleanups.push(() => hub.stop());
    const notify = vi.spyOn(hub.steward, 'notifyActivity').mockImplementation(() => undefined);
    hub.notifyTaskMutated({ id: 'atask_a', state: 'running' });
    hub.notifyTaskMutated({ id: 'atask_a', state: 'running' });
    hub.notifyTaskMutated({ id: 'atask_a', state: 'needs_user' });
    hub.notifyTaskMutated({ id: 'atask_a', state: 'running' });
    hub.notifyTaskMutated({ id: 'atask_a', state: 'running' });
    expect(notify.mock.calls.map(call => call[0])).toEqual([true, false, true, true, false]);
  });
});
