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
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { OutputPluginService } from '../output-plugins/index.js';
import type { AssistantTask } from '../assistant/types.js';
import { staleThreshold } from './decision-inbox.js';
import { BoardStewardService, cardMatches, CopilotHubService, CopilotHubStore, DecisionInboxService, similarity, splitCardKey } from './index.js';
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

function stewardHarness(tasks: AssistantTask[], options: { git?: Record<string, GitInfo>; cards?: DecisionInboxCard[] } = {}) {
  const store = new CopilotHubStore(':memory:');
  const onChanged = vi.fn();
  const steward = new BoardStewardService({
    store,
    listTasks: () => tasks,
    mainSessionId: () => SESSION,
    pendingCards: async () => options.cards ?? [],
    git: async cwd => options.git?.[cwd],
    onChanged
  });
  cleanups.push(() => { steward.stop(); store.close(); });
  return { store, steward, onChanged };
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
    expect(() => steward.toggleLog(derived.id)).toThrow(/不可撤销/);

    snapshot = steward.toggleLog(link.id);
    expect(snapshot.logs.find(log => log.id === link.id)!.revertedAt).toBeTruthy();
    expect(store.listLinks().some(item => item.entityId === 'atask_b')).toBe(false);
    snapshot = await steward.sync('manual');
    // 被拒绝的归并不会再挂回原事项，而是另起一个事项。
    expect(snapshot.workstreams).toHaveLength(2);

    const wsId = snapshot.workstreams[0]!.id;
    snapshot = steward.update(wsId, { title: '收件箱', pinned: true });
    expect(snapshot.workstreams.find(ws => ws.id === wsId)).toMatchObject({ title: '收件箱', titleLocked: true, pinned: true });
    const edit = snapshot.logs.find(log => log.action === 'user_edit')!;
    snapshot = steward.toggleLog(edit.id);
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
    const after = steward.regenerate('manual');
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
    expect(snapshot.logs).toEqual([]);
    tasks[0]!.state = 'closed';
    snapshot = await steward.sync('manual');
    expect(snapshot.workstreams).toEqual([]);
    expect(snapshot.logs.map(log => log.action)).toEqual(['ignore_ephemeral']);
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
