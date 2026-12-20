import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { ASSISTANT_REPLY_ORIGIN, now, RuntimeError, type RepositoryBundle } from '@agent-dock/agent-dock-shared';
import {
  AssistantService, buildMainSystemPrompt, buildSuperagentDirective, buildTaskPrompt, classifyMainTurn,
  classifyWatchOutcome, shouldSuppressStopSignal, summarizeLastAssistantReply,
  type AssistantServiceOptions
} from './service.js';
import { createCliProgram } from '../cli-program.js';
import { AssistantStore } from './store.js';
import { HANDOFF_BRIEFING_MARKER, MAINTENANCE_MARKER } from './lifecycle.js';

const repositories: RepositoryBundle[] = [];
const services: AssistantService[] = [];
const directories: string[] = [];

function tempDir(prefix = 'agentdock-task-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()));
  for (const repos of repositories.splice(0)) repos.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function mainSession(repos: RepositoryBundle) {
  const session = { id: 'ses_main', agentId: 'claude', state: 'idle' as const, cwd: '/tmp', runId: 'run_1', createdAt: now(), updatedAt: now() };
  await repos.sessions.save(session);
  return session;
}

function harness(overrides: Partial<Pick<AssistantServiceOptions, 'sendLarkReply' | 'postGithubComment' | 'log'>> & { databaseUrl?: string } = {}) {
  const { databaseUrl = ':memory:', ...rest } = overrides;
  const repos = createRepositories(':memory:');
  repositories.push(repos);
  const listeners: Array<(event: { sessionId: string; state: string }) => void> = [];
  const runtime = {
    onStatus: (listener: (event: { sessionId: string; state: string }) => void) => { listeners.push(listener); return () => undefined; },
    start: vi.fn(async (input: { agentId: string; source?: string; sourceId?: string }) => ({
      id: 'ses_side', agentId: input.agentId, state: 'idle' as const, cwd: '/tmp', runId: 'run_side',
      source: input.source, sourceId: input.sourceId, createdAt: now(), updatedAt: now()
    })),
    dispatch: vi.fn(async (id: string, prompt: string, mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string) => ({
      id: `task_${runtime.dispatch.mock.calls.length}`, sessionId: id, prompt, status: 'queued', origin,
      createdAt: now(), updatedAt: now()
    })),
    getTasks: vi.fn(async () => []),
    stop: vi.fn(async () => undefined)
  };
  const notify = vi.fn(async () => true);
  const service = new AssistantService({ databaseUrl, runtime: runtime as never, repos, notify, ...rest });
  services.push(service);
  return { repos, service, runtime, listeners, notify };
}

describe('user-stop suppression window', () => {
  it('only suppresses a repeat stop inside the 10 minute window', () => {
    const base = Date.parse('2026-11-18T08:00:00.000Z');
    const recent = new Date(base - 60_000).toISOString();
    const longAgo = new Date(base - 11 * 60_000).toISOString();
    expect(shouldSuppressStopSignal(1, recent, base)).toBe(false);
    expect(shouldSuppressStopSignal(2, undefined, base)).toBe(false);
    expect(shouldSuppressStopSignal(2, recent, base)).toBe(true);
    expect(shouldSuppressStopSignal(2, longAgo, base)).toBe(false);
  });
});

describe('AssistantService', () => {
  it('injects a full snapshot first and only changed sections afterwards', async () => {
    const { repos, service } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const first = await service.composePrompt(main, '你好');
    expect(first).toContain('<agentdock-context>');
    expect(first).toContain('现在：');
    expect(first.endsWith('你好')).toBe(true);
    expect(first).not.toContain('<agentdock-superagent>');

    const second = await service.composePrompt(main, '你好');
    expect(second).toBe('你好');

    service.planTask({ title: '修登录超时', doneWhen: ['测试通过'], agentId: 'claude' });
    const third = await service.composePrompt(main, '你好');
    expect(third).toContain('事项：');
    expect(third).toContain('修登录超时');
  });

  it('pushes actionable main-session turns into delegation instead of self-execution', async () => {
    const { repos, service } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const chat = await service.composePrompt(main, '在吗？');
    expect(chat.endsWith('在吗？')).toBe(true);
    expect(chat).not.toContain('<agentdock-superagent>');

    const action = await service.composePrompt(main, '随便看看这个仓库在干嘛，给我讲讲');
    expect(action).toContain('<agentdock-superagent>');
    expect(action).toContain('agent-dock task start');
    expect(action.endsWith('随便看看这个仓库在干嘛，给我讲讲')).toBe(true);

    expect(buildMainSystemPrompt()).toContain('第一个工具调用必须是 `agent-dock task start`');
    expect(buildMainSystemPrompt()).toContain('直接派一个范围明确、可验收的侧边会话');
    expect(buildSuperagentDirective('你好')).toBe('');
    expect(buildSuperagentDirective('以下是 daemon 汇总的督办信号。先看是否需要你处理')).toBe('');
    expect(buildSuperagentDirective('现在任务进度怎么样了？')).toBe('');
    expect(buildSuperagentDirective('帮我查一下 CI')).toContain('task start');
    expect(buildSuperagentDirective('看看这个任务为什么失败')).toContain('task start');
    expect(buildSuperagentDirective(`${MAINTENANCE_MARKER}（amaint_1），不是用户消息`)).toBe('');
    expect(buildSuperagentDirective(`${HANDOFF_BRIEFING_MARKER}，不是用户消息`)).toBe('');
    expect(buildSuperagentDirective('帮我查一下 CI')).toContain('2-3 行');
    expect(buildSuperagentDirective('帮我查一下 CI')).toContain('侧边会话 ID');
    expect(buildSuperagentDirective('帮我查一下 CI')).toContain('硬规则（不是建议');
    expect(buildSuperagentDirective('帮我查一下 CI')).toContain('你是 AgentDock 的灵魂');
  });

  it('limits the main session to delegation, review, reporting and decisions', () => {
    const prompt = buildMainSystemPrompt();
    expect(prompt).toContain('只做四件事：派活、验收、汇报、拍板');
    expect(prompt).toContain('AgentDock 的灵魂');
    expect(prompt).toContain('硬规则，不是建议：不要自己干活');
    expect(prompt).toContain('回复限定 2-3 行');
    expect(prompt).toContain('任务 ID 与侧边会话 ID');
    expect(prompt).toContain('--done-when');
    expect(prompt).toContain('例外（直接回答，不派活）：打招呼/闲聊');
    expect(prompt).toContain('问进度/状态直接看快照和已有事项，不派活');
    expect(prompt).toContain('第一个工具调用必须是 `agent-dock task start`');
    expect(prompt).toContain('禁止调用 Bash、Read、Grep、Glob、数据库客户端、浏览器');
    expect(prompt).toContain('工作区里的 AGENTS.md');
    expect(prompt).toContain('唯一允许自己动手的例外');
    expect(prompt).toContain('两者冲突时以延续规则为准');
    expect(prompt).toContain('冲突裁决');
    expect(prompt).toContain('本轮就禁止用 `task start` 新开便签');
  });

  it('teaches the main session the orchestration commands, examples and delegation criteria', () => {
    const prompt = buildMainSystemPrompt();
    for (const command of [
      'agent-dock task start', 'agent-dock task plan', 'agent-dock task list',
      'agent-dock task show', 'agent-dock task review', 'agent-dock task cancel',
      'agent-dock task append',
      'agent-dock session show', 'agent-dock session send',
      'agent-dock watch add', 'agent-dock notify', 'agent-dock draft create',
      'agent-dock status --json'
    ]) {
      expect(prompt).toContain(command);
    }
    expect(prompt).toContain('什么情况该派活 / 不该派活');
    expect(prompt).toContain('拿不准是不是延续已有事项时');
    expect(prompt).toContain('列出候选问用户');
    expect(prompt).toContain('【常用示例】');
    expect(prompt).toContain('--check "验收标准=met:证据"');
    expect(prompt).toContain('--mode queue');
    expect(prompt).toContain('--mode interrupt');
    expect(prompt).toContain('【既有事项延续】');
    expect(prompt).toContain('已验收/已关闭');
    expect(prompt).toContain('不要 `task start`');
  });

  it('keeps greetings and progress checks out of delegation', async () => {
    const { repos, service } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    for (const prompt of ['你好，在吗？', '现在任务进度怎么样了？']) {
      expect(buildSuperagentDirective(prompt)).toBe('');
      expect(await service.composePrompt(main, prompt)).not.toContain('<agentdock-superagent>');
    }
  });

  it('defaults ordinary executable requests to delegation, including the real-session misses', () => {
    const prompts = [
      '小A同学主会话也是可以建立机器人的，要做两件事：\n1. 还是要支持托管给机器人\n2. 然后如果因为换代变成了新的小猫，那这里还可以加一个按钮\n请你处理一下',
      '你是Agent-dock的主会话啊\n然后这个事件条数老的也太快了，很浪费啊',
      '我们的prompt是有问题的，第二代小猫出现了严重的干活倾向，需要做调整，请你用 agent-dock cli 的能力分派便签去干活，处理上述轮次的所有问题',
      '把登录页的按钮改成小猫头像',
      '帮我查一下 CI 为什么失败',
      '你不要自己做，去派活处理这个 bug',
      '随便看看这个仓库在干嘛，给我讲讲'
    ];
    for (const prompt of prompts) {
      expect(classifyMainTurn(prompt)).toBe('delegate');
      expect(buildSuperagentDirective(prompt)).toContain('这一轮的第一个工具调用才是 `agent-dock task start`');
      expect(buildSuperagentDirective(prompt)).toContain('工作区 AGENTS.md');
    }
  });

  it('does not delegate chat, status checks, explicit self-work, or system turns', () => {
    expect(classifyMainTurn('你好，在吗？')).toBe('chat');
    expect(classifyMainTurn('谢谢，辛苦了')).toBe('chat');
    expect(classifyMainTurn('今天天气不错，哈哈')).toBe('chat');
    expect(classifyMainTurn('你觉得 A 和 B 哪个好？')).toBe('chat');
    expect(classifyMainTurn('现在任务进度怎么样了？')).toBe('status');
    expect(classifyMainTurn('还在跑吗')).toBe('status');
    expect(classifyMainTurn('这个你自己做吧，不用派活')).toBe('chat');
    expect(classifyMainTurn(`${MAINTENANCE_MARKER}（amaint_1），不是用户消息`)).toBe('system');
    expect(classifyMainTurn(`${HANDOFF_BRIEFING_MARKER}，不是用户消息`)).toBe('system');
    expect(classifyMainTurn(buildMainSystemPrompt())).toBe('system');

    for (const prompt of ['你好，在吗？', '谢谢，辛苦了', '今天天气不错，哈哈', '现在任务进度怎么样了？', '这个你自己做吧，不用派活']) {
      expect(buildSuperagentDirective(prompt)).toBe('');
    }
  });

  it('routes rework and continuation of an existing note to append instead of a new task', () => {
    const prompts = [
      '继续',
      '把刚才那个便签再改一下，按钮还是太小',
      'atask_1234abcd-1111-2222-3333-444455556666 打回：缺少测试证据',
      '这个便签补充一下：只改登录页',
      '好了 可以删掉那个了，删掉一下包',
      '你还记得我前面有没有跟你提到过飞书消息发送？需要调研下实现方式。',
      '还是那个主会话的问题，现在咱们的 prompt 是怎么写的啊？怎么感觉还是很喜欢去开新会话，而不是在对应会话追加？你是怎么做的？',
      '还是那个主会话的问题，你是怎么做的？',
      '现在这个 prompt 是怎么写的？',
      '现在咱们的 prompt 是怎么写的？'
    ];
    for (const prompt of prompts) expect(classifyMainTurn(prompt)).toBe('append');
    const typed = buildSuperagentDirective(prompts[2]!);
    expect(typed).toContain('agent-dock task show atask_1234abcd-1111-2222-3333-444455556666');
    expect(typed).toContain('agent-dock task append');
    expect(typed).toContain('本轮禁止 `agent-dock task start` 新开便签');
    expect(typed).toContain('覆盖上面的「第一个工具调用必须 task start」');
    expect(typed).not.toContain('1. 你这一轮的第一个工具调用必须是 `agent-dock task start`');
    const question = buildSuperagentDirective('还是那个主会话的问题，你是怎么做的？');
    expect(question).toContain('只是问「现在怎么写的/你是怎么做的/为什么」');
    expect(question).toContain('agent-dock session show');
    const untyped = buildSuperagentDirective('继续把刚才那个改完');
    expect(untyped).toContain('agent-dock task list');
    expect(untyped).toContain('列出候选问用户');
    // 分类器没抓到的语义续做，delegate 指令里也要留一条回到「既有事项延续」的口子。
    expect(buildSuperagentDirective('感觉应该是按压缩轮次来合理点？你觉得呢')).toContain('【既有事项延续】');
  });

  it('puts the directive immediately before the user message', async () => {
    const { repos, service } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const prompt = '帮我把登录页的按钮改成小猫头像';
    const composed = await service.composePrompt(main, prompt);
    const contextEnd = composed.indexOf('</agentdock-context>');
    const directiveStart = composed.indexOf('<agentdock-superagent>');
    expect(contextEnd).toBeGreaterThanOrEqual(0);
    expect(directiveStart).toBeGreaterThan(contextEnd);
    expect(composed.endsWith(`</agentdock-superagent>\n\n${prompt}`)).toBe(true);
  });

  it('requires criterion-by-criterion evidence and rework when any evidence is missing', () => {
    const prompt = buildMainSystemPrompt();
    expect(prompt).toContain('对 done-when 每一条逐条找证据');
    expect(prompt).toContain('任一条找不到证据');
    expect(prompt).toContain('--verdict rework');
    expect(prompt).toContain('只有每一条都有证据才 `--verdict accepted`');
  });

  it('adopts a named companion, tells the main session its name, and forgets it on release', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    runtime.start.mockImplementationOnce(async (input: { agentId: string; source?: string; sourceId?: string }) => {
      const session = { id: 'ses_kitten', agentId: input.agentId, state: 'idle' as const, cwd: '/tmp', runId: 'run_k', source: input.source, createdAt: now(), updatedAt: now() };
      await repos.sessions.save(session);
      return session;
    });

    const session = await service.createMainSession({ agentId: 'claude', name: '  年糕\n  ' });
    expect(session.id).toBe('ses_kitten');
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({ source: 'assistant-main' }));
    expect(await service.getCompanion()).toMatchObject({ name: '年糕' });
    expect((await repos.sessions.get('ses_kitten'))?.customTitle).toBe('年糕');

    const first = await service.composePrompt(session, '在吗？');
    expect(first).toContain('你的名字：年糕');

    await service.renameCompanion('芝麻');
    expect((await repos.sessions.get('ses_kitten'))?.customTitle).toBe('芝麻');
    const renamed = await service.composePrompt(session, '在吗？');
    expect(renamed).toContain('你的名字：芝麻');
    expect(renamed).not.toContain('现在：');
    await expect(service.renameCompanion('   ')).rejects.toThrow('名字不能为空');

    await service.clearMainSession();
    expect(await service.getCompanion()).toBeUndefined();
  });

  it('expands home-relative cwd in createMainSession and omits blank cwd', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    let seq = 0;
    runtime.start.mockImplementation(async (input: { agentId: string; cwd?: string; source?: string }) => {
      const session = {
        id: `ses_home_${++seq}`,
        agentId: input.agentId,
        state: 'idle' as const,
        cwd: input.cwd ?? '/default',
        runId: `run_${seq}`,
        source: input.source,
        createdAt: now(),
        updatedAt: now()
      };
      await repos.sessions.save(session);
      return session;
    });

    await service.createMainSession({ agentId: 'claude', cwd: '~/code' });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: resolve(homedir(), 'code') }));

    await service.createMainSession({ agentId: 'claude', cwd: '~' });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: homedir() }));

    await service.createMainSession({ agentId: 'claude', cwd: '   ' });
    expect(runtime.start.mock.calls.at(-1)?.[0]).not.toHaveProperty('cwd');
  });

  it('falls back to the default name for a main session that was never named', async () => {
    const { repos, service } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    expect(await service.getCompanion()).toMatchObject({ name: '小A同学', adoptedAt: main.createdAt });
  });

  it('refreshes an existing main-session prompt when the daemon starts', async () => {
    const { repos, service } = harness();
    await repos.sessions.save({
      id: 'ses_main', agentId: 'claude', state: 'idle', cwd: '/tmp', runId: 'run_1',
      source: 'assistant-main', systemPrompt: '旧提示词', createdAt: now(), updatedAt: now()
    });
    await repos.config.set('assistant.main', 'ses_main');
    await service.initialize();
    expect((await repos.sessions.get('ses_main'))?.systemPrompt).toBe(buildMainSystemPrompt());
  });

  it('defaults side tasks to inheriting main cwd and tells the side session to report', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    await repos.sessions.save({
      id: 'ses_side', agentId: 'claude', state: 'idle', cwd: '/tmp', runId: 'run_side',
      createdAt: now(), updatedAt: now()
    });

    const task = await service.startTask({ title: '梳理仓库', doneWhen: ['给出证据'] });
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'claude', cwd: '/tmp', source: 'side-chat', sourceId: 'ses_main'
    }));
    expect((await repos.sessions.get('ses_side'))?.customTitle).toBe('梳理仓库');
    const prompt = runtime.dispatch.mock.calls.at(-1)![1];
    expect(prompt).toContain(`事项 ID：${task.id}`);
    expect(prompt).toContain('agent-dock task report --kind done');
  });

  it('inherits main session cwd by default while supporting optional home policy, --cwd, and --inherit-cwd', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    const mainWorkspace = tempDir('agentdock-main-');
    const anotherWorkspace = tempDir('agentdock-another-');
    const planWorkspace = tempDir('agentdock-plan-');
    await repos.sessions.save({ ...main, cwd: mainWorkspace, model: 'claude-opus-5-5', reasoningEffort: 'high' });
    await service.setMainSession(main.id);
    await repos.sessions.save({
      id: 'ses_side', agentId: 'claude', state: 'idle', cwd: mainWorkspace, runId: 'run_side',
      createdAt: now(), updatedAt: now()
    });

    // Default policy inherits mainWorkspace when --cwd is omitted
    const inheritedDefault = await service.startTask({ title: '默认继承主目录', doneWhen: ['给出证据'] });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: 'claude', cwd: mainWorkspace, model: 'claude-opus-5-5', reasoningEffort: 'high'
    }));
    expect(inheritedDefault).toMatchObject({ agentId: 'claude', cwd: mainWorkspace, model: 'claude-opus-5-5', reasoningEffort: 'high' });

    // Switching policy to 'home' decouples default side-task cwd to homedir(), while --inherit-cwd still opts into mainWorkspace
    await service.saveCwdPolicy({ defaultCwdMode: 'home', warnOnPathMismatch: true, workspaces: [] });
    const neutralWhenHome = await service.startTask({ title: '切换中性目录策略', doneWhen: ['给出证据'] });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: 'claude', cwd: homedir(), model: 'claude-opus-5-5', reasoningEffort: 'high'
    }));
    expect(neutralWhenHome).toMatchObject({ agentId: 'claude', cwd: homedir(), model: 'claude-opus-5-5', reasoningEffort: 'high' });

    // Explicit --inherit-cwd opts into reusing mainWorkspace even under home policy
    const explicitInherit = await service.startTask({ title: '显式继承目录', doneWhen: ['给出证据'], inheritCwd: true });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: 'claude', cwd: mainWorkspace, model: 'claude-opus-5-5', reasoningEffort: 'high'
    }));
    expect(explicitInherit).toMatchObject({ agentId: 'claude', cwd: mainWorkspace, model: 'claude-opus-5-5', reasoningEffort: 'high' });

    // Resetting policy restores default inherit_main
    await service.resetCwdPolicy();

    // 主会话可以随意换 Agent、工作区、模型和思考深度，不受主会话配置限制。
    const overridden = await service.startTask({
      title: '自由组合', doneWhen: ['给出证据'],
      agentId: 'codex', cwd: anotherWorkspace, model: 'gpt-5-codex', reasoningEffort: 'low'
    });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: 'codex', cwd: anotherWorkspace, model: 'gpt-5-codex', reasoningEffort: 'low'
    }));
    expect(overridden).toMatchObject({ agentId: 'codex', cwd: anotherWorkspace, model: 'gpt-5-codex', reasoningEffort: 'low' });

    // 只换 Agent、不指定模型时，用新 Agent 自己的默认，目录默认继承主会话目录。
    await service.startTask({ title: '换 Agent', doneWhen: ['给出证据'], agentId: 'codex' });
    const switched = runtime.start.mock.calls.at(-1)![0] as { agentId: string; cwd?: string; model?: string; reasoningEffort?: string };
    expect(switched).toMatchObject({ agentId: 'codex', cwd: mainWorkspace });
    expect(switched.model).toBeUndefined();
    expect(switched.reasoningEffort).toBeUndefined();

    // 计划卡也要记住配置，开工时不能被默认值冲掉。
    const plan = service.planTask({
      title: '计划也记住配置', doneWhen: ['给出证据'],
      agentId: 'codex', cwd: planWorkspace, model: 'gpt-5-codex', reasoningEffort: 'medium'
    });
    expect(plan).toMatchObject({ agentId: 'codex', cwd: planWorkspace, model: 'gpt-5-codex', reasoningEffort: 'medium' });
    await service.startPlannedTask(plan.id);
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: 'codex', cwd: planWorkspace, model: 'gpt-5-codex', reasoningEffort: 'medium'
    }));

    const defaultPlan = service.planTask({ title: '计划默认继承主目录', doneWhen: ['给出证据'] });
    await service.startPlannedTask(defaultPlan.id);
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: 'claude', cwd: mainWorkspace, model: 'claude-opus-5-5', reasoningEffort: 'high'
    }));

    const inheritPlan = service.planTask({ title: '计划显式继承主目录', doneWhen: ['给出证据'], inheritCwd: true });
    expect(inheritPlan.inheritCwd).toBe(true);
    await service.startPlannedTask(inheritPlan.id);
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: 'claude', cwd: mainWorkspace, model: 'claude-opus-5-5', reasoningEffort: 'high'
    }));
  });

  it('rejects an unusable --cwd before creating a task or spawning a session', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    const missing = join(tempDir(), 'missing');

    await expect(service.startTask({ title: '不存在目录', doneWhen: ['x'], cwd: missing })).rejects.toThrow(/工作目录不存在/);
    expect(runtime.start).not.toHaveBeenCalled();
    expect(service.listTasks()).toHaveLength(0);

    const file = join(tempDir(), 'file.txt');
    writeFileSync(file, 'x');
    await expect(service.startTask({ title: '不是目录', doneWhen: ['x'], cwd: file })).rejects.toThrow(/工作目录不是文件夹/);
    expect(runtime.start).not.toHaveBeenCalled();
  });

  it('validates a planned task cwd again when the plan starts', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    const workspace = tempDir('agentdock-plan-start-');
    const plan = service.planTask({ title: '计划目录消失', doneWhen: ['x'], cwd: workspace });
    rmSync(workspace, { recursive: true, force: true });

    await expect(service.startPlannedTask(plan.id)).rejects.toThrow(/工作目录不存在/);
    expect(runtime.start).not.toHaveBeenCalled();
  });

  it('lets task start <plan> override the recorded workspace', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    const plannedWorkspace = tempDir('agentdock-plan-original-');
    const overrideWorkspace = tempDir('agentdock-plan-override-');
    const plan = service.planTask({ title: '计划换目录', doneWhen: ['x'], cwd: plannedWorkspace });

    const started = await service.startPlannedTask(plan.id, { cwd: overrideWorkspace });
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: overrideWorkspace }));
    expect(started).toMatchObject({ cwd: overrideWorkspace, plan: false });
  });

  it('tells the main session it may freely choose agent, workspace, model and reasoning depth and defaults cwd to main session', () => {
    const prompt = buildMainSystemPrompt();
    expect(prompt).toContain('工作目录默认继承主会话工作目录');
    expect(prompt).toContain('--inherit-cwd');
    expect(prompt).toContain('<agentdock-directory-routing>');
    expect(prompt).toContain('--agent');
    expect(prompt).toContain('任意绝对路径的工作区');
    expect(prompt).toContain('--model');
    expect(prompt).toContain('--reasoning-effort');
    expect(prompt).toContain('不需要先问用户');
  });

  it('turns a side-session completion into one injected review signal', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '调查 CI', doneWhen: ['给出原因'], agentId: 'claude' });
    expect(task.sessionId).toBe('ses_side');
    await service.handleStatus({ sessionId: task.sessionId!, state: 'completed' });
    await service.flushNow();

    const review = runtime.dispatch.mock.calls.at(-1)!;
    expect(review[0]).toBe(main.id);
    expect(review[1]).toContain('📋 督办');
    expect(review[3]).toContain('调查 CI');
    expect(review[5]).toBe('injected');
    expect(service.getTask(task.id)?.state).toBe('review');

    // 这条督办注入回到 composePrompt 时不能再生成派活指令，否则每次验收都会再派一个侧边会话。
    expect(await service.composePrompt(main, review[3] as string, review[5] as string)).not.toContain('<agentdock-superagent>');
    expect(await service.composePrompt(main, `[飞书群工具说明]\n\n${review[3] as string}`)).not.toContain('<agentdock-superagent>');
  });

  it('reports an explicit user stop as user_stopped, never as failed or review', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '发布 v0.3.2', doneWhen: ['发布完成'], agentId: 'claude' });
    await service.handleStatus({ sessionId: task.sessionId!, state: 'interrupted', interruptIntent: 'user' });
    await service.flushNow();

    const injected = runtime.dispatch.mock.calls.at(-1)!;
    expect(injected[1]).toContain('用户已停止');
    expect(injected[1]).not.toContain('督办');
    expect(injected[3]).toContain('[user_stopped]');
    expect(injected[3]).toContain('用户主动停止了侧边会话');
    expect(injected[3]).toContain('不要自动重启/重新派活');
    expect(injected[3]).not.toContain('督办信号');
    expect(injected[3]).not.toContain('[failed]');
    expect(injected[3]).not.toContain('[review]');
    expect(service.getTask(task.id)).toMatchObject({ state: 'needs_user', stopCount: 1, lastStopReason: 'user_stopped' });
  });

  it('keeps passive agent cancellation as interrupted', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: 'Agent 自己取消', doneWhen: ['给出证据'], agentId: 'claude' });
    await service.handleStatus({ sessionId: task.sessionId!, state: 'interrupted', interruptIntent: 'agent_cancelled' });
    await service.flushNow();

    const injected = runtime.dispatch.mock.calls.at(-1)!;
    expect(injected[3]).toContain('[interrupted]');
    expect(injected[3]).toContain('被动中断');
    expect(injected[3]).not.toContain('[failed]');
    expect(service.getTask(task.id)?.lastStopReason).toBe('interrupted');
  });

  it('keeps real failures as failed signals', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '修 CI', doneWhen: ['测试通过'], agentId: 'claude' });
    await service.handleStatus({ sessionId: task.sessionId!, state: 'failed', error: 'Agent exited with code 17' });
    await service.flushNow();

    const injected = runtime.dispatch.mock.calls.at(-1)!;
    expect(injected[3]).toContain('[failed]');
    expect(injected[3]).toContain('Agent exited with code 17');
    expect(injected[3]).not.toContain('[interrupted]');
    expect(injected[3]).not.toContain('[user_stopped]');
    expect(service.getTask(task.id)?.state).toBe('needs_user');
  });

  it('keeps timeouts as failed supervision while recording the timeout reason', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '超时任务', doneWhen: ['给出证据'], agentId: 'claude' });
    await service.handleStatus({ sessionId: task.sessionId!, state: 'failed', error: '等待 Agent 响应超过 60000ms，本轮任务已中断' });
    await service.flushNow();

    const injected = runtime.dispatch.mock.calls.at(-1)!;
    expect(injected[3]).toContain('[failed]');
    expect(injected[3]).toContain('侧边会话超时');
    expect(service.getTask(task.id)?.lastStopReason).toBe('timeout');
  });

  it('reports a crashed turn recovered to idle+error as failed, not review', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '真实崩溃', doneWhen: ['给出证据'], agentId: 'claude' });
    // runtime 对轮次内失败的会话会回到 idle 以便继续接活，错误留在 session.error。
    await service.handleStatus({ sessionId: task.sessionId!, state: 'idle', error: 'ACP agent disconnected during request' });
    await service.flushNow();

    const injected = runtime.dispatch.mock.calls.at(-1)!;
    expect(injected[3]).toContain('[failed]');
    expect(injected[3]).toContain('ACP agent disconnected during request');
    expect(injected[3]).not.toContain('[interrupted]');
    expect(service.getTask(task.id)?.state).toBe('needs_user');
  });

  it('treats an interrupted state without explicit intent as a failure', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '长跑任务', doneWhen: ['给出结果'], agentId: 'claude' });
    await service.handleStatus({ sessionId: task.sessionId!, state: 'interrupted', interruptIntent: 'daemon_restart' });
    await service.flushNow();

    const injected = runtime.dispatch.mock.calls.at(-1)!;
    expect(injected[3]).toContain('[failed]');
    expect(injected[3]).not.toContain('[interrupted]');
  });

  it('scan reports an explicit user stop as user_stopped', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '扫描主动打断', doneWhen: ['给出结果'], agentId: 'claude' });
    await repos.sessions.save({
      id: task.sessionId!, agentId: 'claude', state: 'interrupted', interruptIntent: 'user',
      cwd: '/tmp', runId: 'run_side', createdAt: now(), updatedAt: now()
    });
    await service.scan();
    await service.flushNow();
    expect(runtime.dispatch.mock.calls.at(-1)![3]).toContain('[user_stopped]');
    expect(runtime.dispatch.mock.calls.at(-1)![3]).not.toContain('[failed]');
  });

  it('scan reports an unexpected interrupted session as failed', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '扫描意外中断', doneWhen: ['给出结果'], agentId: 'claude' });
    await repos.sessions.save({
      id: task.sessionId!, agentId: 'claude', state: 'interrupted', interruptIntent: 'daemon_restart',
      cwd: '/tmp', runId: 'run_side', createdAt: now(), updatedAt: now()
    });
    await service.scan();
    await service.flushNow();
    expect(runtime.dispatch.mock.calls.at(-1)![3]).toContain('[failed]');
    expect(runtime.dispatch.mock.calls.at(-1)![3]).not.toContain('[interrupted]');
  });

  it('scan reports an idle session with a task error as failed', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '扫描真实崩溃', doneWhen: ['给出结果'], agentId: 'claude' });
    await repos.sessions.save({
      id: task.sessionId!, agentId: 'claude', state: 'idle', error: 'Agent exited with code 17',
      cwd: '/tmp', runId: 'run_side', createdAt: now(), updatedAt: now()
    });
    await service.scan();
    await service.flushNow();
    expect(runtime.dispatch.mock.calls.at(-1)![3]).toContain('[failed]');
    expect(runtime.dispatch.mock.calls.at(-1)![3]).toContain('Agent exited with code 17');
    expect(runtime.dispatch.mock.calls.at(-1)![3]).not.toContain('[review]');
  });

  it('suppresses repeated user-stop supervision and records each stop', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '反复停止', doneWhen: ['给出证据'], agentId: 'claude' });
    const dispatchesBeforeStop = runtime.dispatch.mock.calls.length;
    await service.handleStatus({ sessionId: task.sessionId!, state: 'interrupted', interruptIntent: 'user' });
    await service.flushNow();
    expect(runtime.dispatch.mock.calls.length).toBe(dispatchesBeforeStop + 1);
    const context = await service.composePrompt(main, '现在怎么样');
    expect(context).toContain('用户已停止');
    expect(context).toContain('已停止 1 次');

    // 用户明确说继续后才恢复；恢复后再次停止属于重复停止，不再注入第二条督办。
    await service.appendTask(task.id, '用户说继续，接着做');
    expect(service.getTask(task.id)).toMatchObject({ state: 'running', resumedStopCount: 1 });
    const dispatchesAfterResume = runtime.dispatch.mock.calls.length;
    await service.handleStatus({ sessionId: task.sessionId!, state: 'interrupted', interruptIntent: 'user' });
    await service.flushNow();
    expect(runtime.dispatch.mock.calls.length).toBe(dispatchesAfterResume);
    expect(service.getTask(task.id)).toMatchObject({ state: 'needs_user', stopCount: 2, lastStopReason: 'user_stopped' });
  });

  it('refuses to restart a user-stopped task without an explicit continuation', async () => {
    const { repos, service } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '停止后不许自动重启', doneWhen: ['给出证据'], agentId: 'claude' });
    await service.handleStatus({ sessionId: task.sessionId!, state: 'interrupted', interruptIntent: 'user' });
    await service.flushNow();

    await expect(service.appendTask(task.id, '再补充一点要求')).rejects.toThrow(/用户主动停止/);
    await expect(service.reviewTask(task.id, 'rework', [{ criterion: '给出证据', met: false }])).rejects.toThrow(/用户主动停止/);
    await expect(service.startTask({ title: '停止后不许自动重启', doneWhen: ['给出证据'], agentId: 'claude' })).rejects.toThrow(/用户主动停止/);

    const resumed = await service.appendTask(task.id, '用户明确说继续，接着做');
    expect(resumed.state).toBe('running');
    expect(resumed.lastResumedAt).toBeTruthy();
    expect(service.listTasks()).toHaveLength(1);
  });

  it('tells the main session never to auto-restart a user-stopped task', () => {
    const prompt = buildMainSystemPrompt();
    expect(prompt).toContain('【用户主动停止】');
    expect(prompt).toContain('禁止自动 `task append`、`task start`、`task review --verdict rework`');
    expect(prompt).toContain('必须等用户明确说「继续」');
    expect(buildSuperagentDirective('继续那个事项')).toContain('lastStopReason=user_stopped');
  });

  it('never delegates an injected review signal when other layers prefix the prompt', async () => {
    const { repos, service } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const larkPrefix = '[飞书群工具说明]\n\n';
    const signalText = '以下是 daemon 汇总的督办信号。先看是否需要你处理；需要用户拍板时用 agent-dock notify --ask。\n\n- [review] 修复登录失败问题：侧边会话这一轮结束，等待验收（task_1）';

    const injected = await service.composePrompt(main, `${larkPrefix}${signalText}`, 'injected');
    expect(injected).not.toContain('<agentdock-superagent>');
    expect(injected.endsWith(`${larkPrefix}${signalText}`)).toBe(true);

    // 文本兜底：旧队列/重放漏传 origin 时，带前缀的督办文本也不能被当成用户请求。
    const fallback = await service.composePrompt(main, `${larkPrefix}${signalText}`);
    expect(fallback).not.toContain('<agentdock-superagent>');
    expect(buildSuperagentDirective(`${larkPrefix}${signalText}`)).toBe('');

    // 正常用户的可执行消息仍然要派活。
    const userPrompt = '帮我检查一下这个仓库的 CI 为什么失败';
    const user = await service.composePrompt(main, userPrompt, 'user');
    expect(user).toContain('<agentdock-superagent>');
    expect(user.endsWith(userPrompt)).toBe(true);
  });

  it('escalates after two reworks and closes on acceptance', async () => {
    const { repos, service } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    const task = service.planTask({ title: '修 bug', doneWhen: ['测试通过'], agentId: 'claude' });
    await service.startPlannedTask(task.id);

    await service.reviewTask(task.id, 'rework', [{ criterion: '测试通过', met: false, evidence: '仍失败' }]);
    await service.reviewTask(task.id, 'rework', [{ criterion: '测试通过', met: false, evidence: '仍失败' }]);
    const third = await service.reviewTask(task.id, 'rework', [{ criterion: '测试通过', met: false, evidence: '仍失败' }]);
    expect(third.state).toBe('needs_user');

    const accepted = await service.reviewTask(task.id, 'accepted', [{ criterion: '测试通过', met: true, evidence: 'pnpm test' }]);
    expect(accepted.state).toBe('closed');
    expect(accepted.outcome).toBe('accepted');
  });

  it('appends new requirements to the original note after it was accepted', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    const task = service.planTask({ title: '修按钮', doneWhen: ['按钮尺寸正确'], agentId: 'claude' });
    await service.startPlannedTask(task.id);
    await service.reviewTask(task.id, 'accepted', [{ criterion: '按钮尺寸正确', met: true, evidence: '截图' }]);

    const reopened = await service.appendTask(task.id, '按钮还是太小，再改一版');
    expect(reopened.id).toBe(task.id);
    expect(reopened.state).toBe('running');
    expect(reopened.round).toBe(1);
    expect(service.listTasks()).toHaveLength(1);
    expect(reopened.notes).toContain('按钮还是太小');
    expect(runtime.dispatch).toHaveBeenLastCalledWith(
      'ses_side',
      expect.stringContaining('按钮还是太小'),
      'queue',
      expect.stringContaining('按钮还是太小'),
      undefined,
      ASSISTANT_REPLY_ORIGIN
    );
  });

  it('reopens an archived side session in the task workspace', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    const workspace = tempDir('agentdock-append-cwd-');
    const task = await service.startTask({ title: '续做目录', doneWhen: ['x'], agentId: 'claude', cwd: workspace });
    await repos.sessions.save({
      id: task.sessionId!, agentId: 'claude', state: 'idle', cwd: workspace, runId: 'run_side',
      createdAt: now(), updatedAt: now(), archivedAt: now()
    });

    await service.appendTask(task.id, '继续在这个目录做');
    expect(runtime.start).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: workspace }));
  });

  it('starts with legacy quiet-hours and silent-emoji settings and ignores them', async () => {
    const directory = tempDir('agentdock-legacy-settings-');
    const databaseUrl = join(directory, 'agentdock');
    const legacy = new AssistantStore(`${databaseUrl}.assistant.db`);
    legacy.setSetting('assistant.quietHours', JSON.stringify({ enabled: true, start: '00:00', end: '23:59' }));
    legacy.setSetting('assistant.silentEmoji', '🐱');
    legacy.setSetting('assistant.silentTriggerEmoji', '🐱');
    legacy.close();

    const warn = vi.fn();
    const { repos, service, notify } = harness({ databaseUrl, log: { info: () => undefined, warn } });
    await expect(service.initialize()).resolves.toBeUndefined();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const result = await service.notify({ text: '普通通知' });
    expect(result).toMatchObject({ sent: true });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ text: '普通通知', ask: false, urgent: false }));

    const urgentResult = await service.notify({ text: '线上告警', ask: true, urgent: true });
    expect(urgentResult).toMatchObject({ sent: true });
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ text: '线上告警', ask: true, urgent: true }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('assistant.quietHours');
    expect(warn.mock.calls[0]?.[0]).toContain('assistant.silentEmoji');
    expect(warn.mock.calls[0]?.[0]).toContain('assistant.silentTriggerEmoji');

    // 旧设置行原样保留，回滚到旧版本也不会丢配置；新代码只是不再读取。
    const reopened = new AssistantStore(`${databaseUrl}.assistant.db`);
    expect(reopened.getSetting('assistant.quietHours')).toContain('"enabled":true');
    expect(reopened.getSetting('assistant.silentEmoji')).toBe('🐱');
    expect(reopened.getSetting('assistant.silentTriggerEmoji')).toBe('🐱');
    reopened.close();
  });

  it('runs a watch script and fires once when the condition becomes true', async () => {
    const { repos, service } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    const directory = mkdtempSync(join(tmpdir(), 'agentdock-watch-'));
    directories.push(directory);
    const marker = join(directory, 'ready');
    const watch = service.addWatch({
      ownerSessionId: main.id, name: '文件出现', command: `test -f ${marker}`,
      every: '5s', timeout: '2s', mode: 'once'
    });

    const before = await service.runWatchNow(watch.id);
    expect(before.lastExitCode).toBe(1);
    expect(before.failCount).toBe(0);

    writeFileSync(marker, 'ok');
    const after = await service.runWatchNow(watch.id);
    expect(after.lastExitCode).toBe(0);
    expect(after.fireCount).toBe(1);
    expect(after.state).toBe('fired');
  });

  it('treats normal exit 1 as a silent miss, resets failure streak, alerts on 3 consecutive real failures, and preserves timeout/signal/startup errors (#43)', async () => {
    const { repos, runtime, service } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    // 1. 连续 5 次正常 exit 1：不告警且 failCount 保持为 0
    const silentMiss = service.addWatch({
      ownerSessionId: main.id, name: '静默轮询', command: 'exit 1',
      every: '5s', timeout: '2s', mode: 'repeat'
    });
    for (let i = 0; i < 5; i++) {
      const ran = await service.runWatchNow(silentMiss.id);
      expect(ran.lastExitCode).toBe(1);
      expect(ran.failCount).toBe(0);
      expect(ran.fireCount).toBe(0);
      expect(ran.state).toBe('active');
    }
    await service.flushNow();
    expect(runtime.dispatch).toHaveBeenCalledTimes(0);

    // 2. 两次真实失败（exit 2）-> 一次 exit 1（清零）-> 两次真实失败：均不告警；第三次连续真实失败才告警
    const dir = tempDir('agentdock-watch-seq-');
    const codeFile = join(dir, 'code');
    const streakWatch = service.addWatch({
      ownerSessionId: main.id, name: '故障序列', command: `exit $(cat ${codeFile})`,
      every: '5s', timeout: '2s', mode: 'repeat'
    });
    writeFileSync(codeFile, '2');
    expect((await service.runWatchNow(streakWatch.id)).failCount).toBe(1);
    expect((await service.runWatchNow(streakWatch.id)).failCount).toBe(2);
    await service.flushNow();
    expect(runtime.dispatch).toHaveBeenCalledTimes(0);

    writeFileSync(codeFile, '1');
    expect((await service.runWatchNow(streakWatch.id)).failCount).toBe(0);
    await service.flushNow();
    expect(runtime.dispatch).toHaveBeenCalledTimes(0);

    writeFileSync(codeFile, '2');
    expect((await service.runWatchNow(streakWatch.id)).failCount).toBe(1);
    expect((await service.runWatchNow(streakWatch.id)).failCount).toBe(2);
    await service.flushNow();
    expect(runtime.dispatch).toHaveBeenCalledTimes(0);

    const thirdFailure = await service.runWatchNow(streakWatch.id);
    expect(thirdFailure.failCount).toBe(3);
    expect(thirdFailure.lastExitCode).toBe(2);
    await service.flushNow();
    expect(runtime.dispatch).toHaveBeenCalledTimes(1);
    expect(String(runtime.dispatch.mock.calls[0]![3])).toContain('watch：故障序列');
    expect(String(runtime.dispatch.mock.calls[0]![3])).toContain('连续 3 次失败');

    // 3. repeat + cooldown 语义：exit 0 触发后保持 active 且累计 fireCount；在冷却窗口内 scan 不重复运行
    const repeatWatch = service.addWatch({
      ownerSessionId: main.id, name: '重复触发', command: 'echo ready',
      every: '5s', timeout: '2s', mode: 'repeat', cooldown: '30m'
    });
    const fired = await service.runWatchNow(repeatWatch.id);
    expect(fired.state).toBe('active');
    expect(fired.fireCount).toBe(1);
    expect(fired.failCount).toBe(0);
    await service.flushNow();
    expect(runtime.dispatch).toHaveBeenCalledTimes(2);
    expect(String(runtime.dispatch.mock.calls[1]![3])).toContain('watch：重复触发');
    expect(String(runtime.dispatch.mock.calls[1]![3])).toContain('条件满足');
    // 冷却期内 scan 不应再次触发
    await service.scan();
    expect(service.getWatch(repeatWatch.id)?.fireCount).toBe(1);

    // 4. 超时且捕获 SIGTERM 后主动 exit 0 或 exit 1：依然必须计为失败，绝不能误判成条件满足或静默未命中
    const timeoutTrap0 = service.addWatch({
      ownerSessionId: main.id, name: '超时捕获0',
      command: "trap 'exit 0' TERM; while true; do sleep 0.1; done",
      every: '5s', timeout: '1s', mode: 'once'
    });
    const t0 = await service.runWatchNow(timeoutTrap0.id);
    expect(t0.failCount).toBe(1);
    expect(t0.fireCount).toBe(0);
    expect(t0.state).toBe('active');

    const timeoutTrap1 = service.addWatch({
      ownerSessionId: main.id, name: '超时捕获1',
      command: "trap 'exit 1' TERM; while true; do sleep 0.1; done",
      every: '5s', timeout: '1s', mode: 'once'
    });
    const t1 = await service.runWatchNow(timeoutTrap1.id);
    expect(t1.failCount).toBe(1);
    expect(t1.fireCount).toBe(0);

    // 5. 信号终止与启动错误（不存在的工作目录）均计为真实失败
    const sigWatch = service.addWatch({
      ownerSessionId: main.id, name: '信号终止', command: 'kill -KILL $$',
      every: '5s', timeout: '2s', mode: 'once'
    });
    expect((await service.runWatchNow(sigWatch.id)).failCount).toBe(1);

    const badCwdWatch = service.addWatch({
      ownerSessionId: main.id, name: '启动失败', command: 'exit 0',
      cwd: join(dir, 'does-not-exist'), every: '5s', timeout: '2s', mode: 'once'
    });
    const badCwdRes = await service.runWatchNow(badCwdWatch.id);
    expect(badCwdRes.failCount).toBe(1);
    expect(badCwdRes.fireCount).toBe(0);

    // 6. classifyWatchOutcome 边界分类单测
    expect(classifyWatchOutcome({ exitCode: 0, signal: null, timedOut: false })).toEqual({ kind: 'matched' });
    expect(classifyWatchOutcome({ exitCode: 1, signal: null, timedOut: false })).toEqual({ kind: 'miss' });
    expect(classifyWatchOutcome({ exitCode: 0, signal: null, timedOut: true }).kind).toBe('failed');
    expect(classifyWatchOutcome({ exitCode: 1, signal: null, timedOut: true }).kind).toBe('failed');
    expect(classifyWatchOutcome({ exitCode: null, signal: 'SIGKILL', timedOut: false }).kind).toBe('failed');
    expect(classifyWatchOutcome({ exitCode: null, signal: null, timedOut: false, spawnError: 'ENOENT' }).kind).toBe('failed');
    expect(classifyWatchOutcome({ exitCode: 2, signal: null, timedOut: false }).kind).toBe('failed');

    // 7. `watch --help` 与 `watch add --help` 均说明退出码契约
    const program = createCliProgram('0.0.0-test');
    const watchCmd = program.commands.find(cmd => cmd.name() === 'watch')!;
    const watchAddCmd = watchCmd.commands.find(cmd => cmd.name() === 'add')!;
    const captureHelp = (cmd: typeof watchCmd) => {
      let out = '';
      cmd.configureOutput({ writeOut: str => { out += str; }, writeErr: str => { out += str; } });
      cmd.outputHelp();
      return out;
    };
    for (const help of [captureHelp(watchCmd), captureHelp(watchAddCmd)]) {
      expect(help).toContain('exit 0');
      expect(help).toContain('exit 1');
      expect(help).toContain('exit >= 2');
    }
  });

  it('sends lark_reply drafts through the avatar channel without changing github_comment', async () => {
    const sendLarkReply = vi.fn(async () => ({ messageId: 'om_lark' }));
    const postGithubComment = vi.fn(async () => undefined);
    const { service } = harness({ sendLarkReply, postGithubComment });

    const lark = service.createDraft({
      channel: 'lark_reply',
      target: '测试群',
      body: '@张三 收到',
      payload: { chat: '测试群', replyTo: 'om_parent', inThread: true, at: ['张三'] }
    });
    expect(lark.payload).toEqual({ chat: '测试群', replyTo: 'om_parent', inThread: true, at: ['张三'] });

    const sent = await service.sendDraft(lark.id);
    expect(sendLarkReply).toHaveBeenCalledWith({
      chat: '测试群',
      text: '@张三 收到',
      replyTo: 'om_parent',
      inThread: true,
      at: ['张三']
    });
    expect(sent).toMatchObject({ state: 'sent' });
    expect(sent.sentAt).toBeTruthy();
    expect(postGithubComment).not.toHaveBeenCalled();

    const github = service.createDraft({ channel: 'github_comment', target: 'github:o/r#1', body: 'LGTM' });
    const githubSent = await service.sendDraft(github.id);
    expect(githubSent.state).toBe('sent');
    expect(postGithubComment).toHaveBeenCalledTimes(1);
    const posted = postGithubComment.mock.calls[0]![0];
    expect(posted).toMatchObject({ owner: 'o', repo: 'r', number: 1 });
    expect(posted.body).toContain('LGTM');
    expect(posted.body).toContain(`<!-- agentdock:${github.idempotencyKey} -->`);
    expect(sendLarkReply).toHaveBeenCalledTimes(1);

    const malformed = service.createDraft({ channel: 'github_comment', target: 'oops', body: 'LGTM' });
    await expect(service.sendDraft(malformed.id)).rejects.toThrow(/GitHub 目标格式/);
    expect(service.getDraft(malformed.id)?.attempts).toBe(0);
    expect(postGithubComment).toHaveBeenCalledTimes(1);
  });

  it('keeps 19-digit lark draft ids as strings', async () => {
    const sendLarkReply = vi.fn(async () => ({ messageId: 'om_lark_big' }));
    const { service } = harness({ sendLarkReply });
    const chat = '7246718914305097756';
    const replyTo = '7246718914305097758';
    const at = '7246718914305097757';
    const draft = service.createDraft({
      channel: 'lark_reply',
      target: chat,
      body: `@${at} 收到`,
      payload: { chat, replyTo, inThread: true, at: [at] }
    });

    await expect(service.sendDraft(draft.id)).resolves.toMatchObject({ state: 'sent' });
    expect(sendLarkReply).toHaveBeenCalledWith({
      chat,
      text: `@${at} 收到`,
      replyTo,
      inThread: true,
      at: [at]
    });
    expect(service.getDraft(draft.id)?.payload).toEqual({ chat, replyTo, inThread: true, at: [at] });
  });

  it('does not mark a task user_stopped or review while queued tasks are still draining (e.g. steer / append)', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: 'Steer 不误判为停止', doneWhen: ['完成'], agentId: 'claude' });
    const dispatchesBefore = runtime.dispatch.mock.calls.length;

    // 模拟用户在队列面板点「立即发送 (steer)」：旧轮次发 interrupted(user)，但 queued=true。
    await service.handleStatus({ sessionId: task.sessionId!, state: 'interrupted', interruptIntent: 'user', queued: true });
    await service.flushNow();
    expect(service.getTask(task.id)?.state).toBe('running');
    expect(service.getTask(task.id)?.lastStopReason).toBeUndefined();
    expect(runtime.dispatch.mock.calls.length).toBe(dispatchesBefore);

    // 模拟上一轮刚 completed，队列里紧接着还有下一轮待跑：不应提前转 review。
    await service.handleStatus({ sessionId: task.sessionId!, state: 'completed', queued: true });
    await service.flushNow();
    expect(service.getTask(task.id)?.state).toBe('running');
    expect(runtime.dispatch.mock.calls.length).toBe(dispatchesBefore);

    // scan() 看到会话暂处 interrupted，但 tasks 表仍有 queued/running 时同样不能误判。
    await repos.sessions.save({
      id: task.sessionId!, agentId: 'claude', state: 'interrupted', interruptIntent: 'user',
      cwd: '/tmp', runId: 'run_side', createdAt: now(), updatedAt: now()
    });
    runtime.getTasks.mockResolvedValueOnce([{
      id: 'task_q_next', sessionId: task.sessionId!, prompt: 'next', status: 'queued', createdAt: now(), updatedAt: now()
    }] as never);
    await service.scan();
    await service.flushNow();
    expect(service.getTask(task.id)?.state).toBe('running');
    expect(runtime.dispatch.mock.calls.length).toBe(dispatchesBefore);
  });

  it('restarts a stopped or failed side session before dispatching appendTask', async () => {
    const { repos, service, runtime } = harness();
    const restart = vi.fn(async (id: string) => ({
      id, agentId: 'claude', state: 'idle' as const, cwd: '/tmp', runId: 'run_restarted',
      createdAt: now(), updatedAt: now()
    }));
    (runtime as any).restart = restart;

    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '失败会话续做', doneWhen: ['完成'], agentId: 'claude' });
    await repos.sessions.save({
      id: task.sessionId!, agentId: 'claude', state: 'failed', error: 'Agent exited with code 1',
      cwd: '/tmp', runId: 'run_side', createdAt: now(), updatedAt: now()
    });

    const appended = await service.appendTask(task.id, '重新继续推进', 'queue');
    expect(restart).toHaveBeenCalledWith(task.sessionId);
    expect(runtime.dispatch).toHaveBeenLastCalledWith(
      task.sessionId,
      expect.stringContaining('重新继续推进'),
      'queue',
      expect.stringContaining('重新继续推进'),
      undefined,
      ASSISTANT_REPLY_ORIGIN
    );
    expect(appended.state).toBe('running');
  });

  it('guides side sessions to ask key questions directly in their reply without forcing an extra CLI call', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    await repos.sessions.save({
      id: 'ses_side', agentId: 'claude', state: 'idle', cwd: '/tmp', runId: 'run_side',
      createdAt: now(), updatedAt: now()
    });

    const task = await service.startTask({ title: '确认方案分叉', doneWhen: ['给出实现与单测'] });
    const dispatchedPrompt = runtime.dispatch.mock.calls.at(-1)![1] as string;
    expect(dispatchedPrompt).toBe(buildTaskPrompt(task));
    expect(dispatchedPrompt).not.toContain('不要向用户提问');
    expect(dispatchedPrompt).not.toContain('--kind blocked|question');
    expect(dispatchedPrompt).not.toContain('--kind question');
    expect(dispatchedPrompt).toContain('琐碎或可自查的技术细节自行决策推进');
    expect(dispatchedPrompt).toContain('直接把问题、你的推荐方案和备选方案清晰写在回复里并结束本轮即可');
    expect(dispatchedPrompt).toContain('无需额外运行提问命令');
    expect(dispatchedPrompt).toContain('主会话会自动看到你的最后回复');
    expect(dispatchedPrompt).toContain('agent-dock task report --kind done');

    // 既有 task report --kind question / blocked / done 兼容性保持不变。
    await service.reportTask(task.sessionId!, 'question', '旧路径仍兼容');
    await service.reportTask(task.sessionId!, 'blocked', '缺少权限');
    await service.reportTask(task.sessionId!, 'done', '已完成', 'pnpm test 通过');
    expect(service.getTask(task.id)?.state).toBe('review');
  });

  it('does not emit a second [review] when a local side session keeps working after task report --kind done', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);
    const task = await service.startTask({ title: '防重督办', doneWhen: ['只督办一次'], agentId: 'claude' });
    const sideId = task.sessionId!;
    const before = runtime.dispatch.mock.calls.length;

    await service.reportTask(sideId, 'done', '已完成', 'vitest 通过');
    // 汇报后同一轮的收尾工具调用：不能把 review 翻回 running。
    await service.handleStatus({ sessionId: sideId, state: 'running_tool' });
    expect(service.getTask(task.id)?.state).toBe('review');
    await service.handleStatus({ sessionId: sideId, state: 'thinking' });
    await service.handleStatus({ sessionId: sideId, state: 'completed' });
    await service.flushNow();

    const reviewDispatches = runtime.dispatch.mock.calls.slice(before)
      .filter(call => String(call[3] ?? '').includes('[review]'));
    expect(reviewDispatches).toHaveLength(1);
    expect(String(reviewDispatches[0]![3]).match(/\[review\]/g)).toHaveLength(1);

    // 本轮空闲后用户在侧边会话追问：守卫已释放，正常切回 running。
    await service.handleStatus({ sessionId: sideId, state: 'thinking' });
    expect(service.getTask(task.id)?.state).toBe('running');
  });

  it('dedupes same-fingerprint signals inside one flush window', async () => {
    const { dedupeSignalsByFingerprint } = await import('./service.js');
    const out = dedupeSignalsByFingerprint([
      { fingerprint: 'review:a', detail: 'old' },
      { fingerprint: 'needs_you:b', detail: 'b' },
      { fingerprint: 'review:a', detail: 'new' }
    ]);
    expect(out.map(item => item.detail)).toEqual(['b', 'new']);
  });

  it('guides the main session to answer technical side-session questions directly and escalate product decisions', () => {
    const prompt = buildMainSystemPrompt();
    expect(prompt).toContain('先看督办信号里的最后回复摘要');
    expect(prompt).toContain('若看到侧边会话最后回复是在提问或求确认');
    expect(prompt).toContain('属于技术细节或上下文明确的，直接帮它回答并用 `agent-dock task append <任务ID> --text "..."` 续跑');
    expect(prompt).toContain('属于产品、偏好或高风险决策的，整理问题、推荐方案与备选方案转呈用户拍板');
    expect(prompt).toContain('拿到结论后再用 `task append` 把答案传回侧边会话续跑');
  });

  it('attaches a concise single-line summary of the last assistant reply to natural [review] signals', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '梳理发布策略', doneWhen: ['确认策略并落地'], agentId: 'claude' });
    const sideId = task.sessionId!;
    await repos.events.append({ id: 'e1', sessionId: sideId, sequence: 1, type: 'text', timestamp: now(), data: { role: 'user', text: '开始做任务' } });
    await repos.events.append({ id: 'e2', sessionId: sideId, sequence: 2, type: 'text', timestamp: now(), data: { role: 'assistant', text: '先读一下配置文件。' } });
    await repos.events.append({ id: 'e3', sessionId: sideId, sequence: 3, type: 'tool_call', timestamp: now(), data: { id: 'tc1', name: 'read_file', status: 'completed' } });
    await repos.events.append({ id: 'e4', sessionId: sideId, sequence: 4, type: 'text', timestamp: now(), data: { role: 'assistant', text: 'Warning: 技能描述被裁剪' } });
    await repos.events.append({ id: 'e5', sessionId: sideId, sequence: 5, type: 'text', timestamp: now(), data: { role: 'assistant', text: '遇到一个产品分叉需要确认：\n' } });
    await repos.events.append({ id: 'e6', sessionId: sideId, sequence: 6, type: 'text', timestamp: now(), data: { role: 'assistant', text: '- 推荐方案 A：自动推送到正式群\n- 备选方案 B：仅保存草稿\n请问按哪个推进？' } });

    await service.handleStatus({ sessionId: sideId, state: 'completed' });
    await service.flushNow();

    const reviewCall = runtime.dispatch.mock.calls.at(-1)!;
    const full = reviewCall[3] as string;
    expect(full).toContain('若看到侧边会话最后回复是在提问/求确认');
    expect(full).toContain('属于技术细节或上下文明确的，直接帮它回答并用 agent-dock task append');
    expect(full).toContain('属于产品/偏好/高风险决策的，整理问题、推荐方案与备选方案转呈用户拍板');
    const reviewLine = full.split('\n').find(line => line.startsWith('- [review] '))!;
    expect(reviewLine).toBeTruthy();
    expect(reviewLine).toContain(`（${task.id}）`);
    expect(reviewLine.endsWith(`（${task.id}）`)).toBe(true);
    expect(reviewLine).toContain('最后回复摘要：遇到一个产品分叉需要确认： - 推荐方案 A：自动推送到正式群 - 备选方案 B：仅保存草稿 请问按哪个推进？');
    expect(reviewLine).not.toContain('先读一下配置文件');
    expect(reviewLine).not.toContain('Warning:');

    // 主会话用 task append 回答问题续跑后，下一轮自然结束也能立即发出新的 [review]，不被 10 分钟节流吞掉。
    await service.appendTask(task.id, '按方案 B 仅保存草稿推进');
    await repos.events.append({ id: 'e7', sessionId: sideId, sequence: 7, type: 'text', timestamp: now(), data: { role: 'user', text: '按方案 B 仅保存草稿推进' } });
    await repos.events.append({ id: 'e8', sessionId: sideId, sequence: 8, type: 'text', timestamp: now(), data: { role: 'assistant', text: '已按方案 B 完成改动，单测 12/12 通过。' } });
    const dispatchesBeforeSecondReview = runtime.dispatch.mock.calls.length;
    await service.handleStatus({ sessionId: sideId, state: 'completed' });
    await service.flushNow();

    expect(runtime.dispatch.mock.calls.length).toBe(dispatchesBeforeSecondReview + 1);
    const secondFull = runtime.dispatch.mock.calls.at(-1)![3] as string;
    expect(secondFull).toContain('最后回复摘要：已按方案 B 完成改动，单测 12/12 通过。');
    expect(secondFull).not.toContain('遇到一个产品分叉需要确认');
  });

  it('attaches the last assistant reply summary during scan() and truncates long replies cleanly', async () => {
    const { repos, service, runtime } = harness();
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const task = await service.startTask({ title: '长回复截断', doneWhen: ['完成'], agentId: 'claude' });
    const sideId = task.sessionId!;
    const longText = `问题背景：${'详情内容'.repeat(200)}请问选哪个方案？`;
    await repos.sessions.save({
      id: sideId, agentId: 'claude', state: 'idle', cwd: '/tmp', runId: 'run_side',
      createdAt: now(), updatedAt: now()
    });
    await repos.events.append({ id: 'l1', sessionId: sideId, sequence: 1, type: 'text', timestamp: now(), data: { role: 'user', text: '开始' } });
    await repos.events.append({ id: 'l2', sessionId: sideId, sequence: 2, type: 'text', timestamp: now(), data: { role: 'assistant', text: longText } });

    await service.scan();
    await service.flushNow();

    const full = runtime.dispatch.mock.calls.at(-1)![3] as string;
    const reviewLine = full.split('\n').find(line => line.startsWith('- [review] '))!;
    expect(reviewLine).toContain('最后回复摘要：问题背景：');
    expect(reviewLine).toContain(`…（${task.id}）`);
    const summaryPart = reviewLine.split('最后回复摘要：')[1]!.replace(`（${task.id}）`, '');
    expect([...summaryPart].length).toBeLessThanOrEqual(501);
  });

  it('does not leak an earlier turn reply when the latest turn has no assistant text', () => {
    const summary = summarizeLastAssistantReply([
      { id: '1', sessionId: 's', sequence: 1, type: 'text', timestamp: now(), data: { role: 'user', text: '第 1 轮' } },
      { id: '2', sessionId: 's', sequence: 2, type: 'text', timestamp: now(), data: { role: 'assistant', text: '第 1 轮的历史回复' } },
      { id: '3', sessionId: 's', sequence: 3, type: 'text', timestamp: now(), data: { role: 'user', text: '第 2 轮' } },
      { id: '4', sessionId: 's', sequence: 4, type: 'tool_call', timestamp: now(), data: { id: 'tc2', name: 'bash', status: 'completed' } }
    ]);
    expect(summary).toBe('');
  });

  it('aligns main session prompt and supervision signals with native AskUserQuestion/ConfirmAction cards instead of plain-text A/B prompts', async () => {
    const prompt = buildMainSystemPrompt();
    expect(prompt).not.toContain('方案 A/B 二选一，请拍板');
    expect(prompt).toContain('<agentdock-ask-user-question>');
    expect(prompt).toContain('<agentdock-confirm-action>');
    expect(prompt).toContain('不要手写纯文本「A / B / C 请回复」');
    expect(prompt).toContain('仅用于需要主动跨端推一条额外强提醒、或当前不在交互卡片回复流内时的补充通知');

    // 验证督办注入文本同样明确优先附带原生交互卡片，并验证 refreshMainSystemPrompt 支持 decorateMainSystemPrompt
    const dir = tempDir('agentdock-assistant-cards-');
    const repos = createRepositories(join(dir, 'dock.db'));
    const runtime = {
      start: vi.fn(async () => ({ id: 'ses_side', agentId: 'claude', state: 'idle', cwd: dir, runId: 'run_s', createdAt: now(), updatedAt: now() })),
      dispatch: vi.fn(async () => ({ id: 't_1', sessionId: 'ses_main', prompt: '', status: 'queued', createdAt: now(), updatedAt: now() })),
      getTasks: vi.fn(async () => []),
      updateQueued: vi.fn(async () => undefined),
      onStatus: vi.fn(() => () => undefined),
      listAgents: vi.fn(async () => [])
    } as any;
    const service = new AssistantService({
      databaseUrl: join(dir, 'dock.db'),
      runtime,
      repos,
      decorateMainSystemPrompt: async (session, basePrompt) => `${basePrompt}\n\n[DECORATED:${session.id}]`
    });
    try {
      await repos.sessions.save({
        id: 'ses_main', agentId: 'claude', state: 'idle', cwd: dir, runId: 'run_m',
        source: 'assistant-main', systemPrompt: '旧主会话提示词', createdAt: now(), updatedAt: now()
      });
      await repos.config.set('assistant.main', 'ses_main');
      await service.initialize();

      expect((await repos.sessions.get('ses_main'))?.systemPrompt).toBe(`${buildMainSystemPrompt()}\n\n[DECORATED:ses_main]`);

      const task = await service.startTask({ title: '确认方案', doneWhen: ['完成'], agentId: 'claude' });
      await service.handleStatus({ sessionId: task.sessionId!, state: 'completed' });
      await service.flushNow();
      const signalFull = runtime.dispatch.mock.calls.at(-1)![3] as string;
      expect(signalFull).toContain('<agentdock-ask-user-question>');
      expect(signalFull).toContain('<agentdock-confirm-action>');
      expect(signalFull).toContain('不要手写纯文本「回我 A/B/C」');
    } finally {
      await service.close();
      repos.close();
    }
  });

  it('assigns distinct clientMessageIds to consecutive supervisor flushes with identical visible titles', async () => {
    const { repos, service, runtime } = harness();
    let sideSeq = 0;
    runtime.start.mockImplementation(async (input: { agentId: string; source?: string; sourceId?: string }) => ({
      id: `ses_side_${++sideSeq}`, agentId: input.agentId, state: 'idle' as const, cwd: process.cwd(), runId: `run_side_${sideSeq}`,
      source: input.source, sourceId: input.sourceId, createdAt: now(), updatedAt: now()
    }));
    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const taskA = await service.startTask({ title: '领取赠金', doneWhen: ['完成'], agentId: 'claude', cwd: process.cwd() });
    const taskB = await service.startTask({ title: '同步软路由变更', doneWhen: ['完成'], agentId: 'claude', cwd: process.cwd() });

    await service.reportTask(taskA.sessionId!, 'done', '已领取');
    await service.flushNow();
    const firstCall = runtime.dispatch.mock.calls.at(-1)!;

    await service.reportTask(taskB.sessionId!, 'blocked', '跨会话权限受限');
    await service.flushNow();
    const secondCall = runtime.dispatch.mock.calls.at(-1)!;

    expect(firstCall[1]).toBe('📋 督办 · 1 个事项有变化');
    expect(secondCall[1]).toBe('📋 督办 · 1 个事项有变化');
    expect((firstCall as unknown[])[6]).toMatch(/^assistant-signal:/);
    expect((secondCall as unknown[])[6]).toMatch(/^assistant-signal:/);
    expect((secondCall as unknown[])[6]).not.toBe((firstCall as unknown[])[6]);
    expect(String(firstCall[3])).toContain(taskA.id);
    expect(String(secondCall[3])).toContain(taskB.id);
  });

  it('merges queued injected signals instead of overwriting earlier ones and falls back to dispatch on race', async () => {
    const { repos, service, runtime } = harness();
    let sideSeq = 0;
    runtime.start.mockImplementation(async (input: { agentId: string; source?: string; sourceId?: string }) => ({
      id: `ses_side_${++sideSeq}`, agentId: input.agentId, state: 'idle' as const, cwd: process.cwd(), runId: `run_side_${sideSeq}`,
      source: input.source, sourceId: input.sourceId, createdAt: now(), updatedAt: now()
    }));
    const updateQueued = vi.fn(async () => undefined);
    (runtime as Record<string, unknown>).updateQueued = updateQueued;

    await service.initialize();
    const main = await mainSession(repos);
    await service.setMainSession(main.id);

    const taskA = await service.startTask({ title: '事项 A', doneWhen: ['完成'], agentId: 'claude', cwd: process.cwd() });
    const taskB = await service.startTask({ title: '事项 B', doneWhen: ['完成'], agentId: 'claude', cwd: process.cwd() });
    const taskC = await service.startTask({ title: '事项 C', doneWhen: ['完成'], agentId: 'claude', cwd: process.cwd() });

    const queuedTasks: Array<{ id: string; sessionId: string; prompt: string; status: string; origin?: string; createdAt: string; updatedAt: string }> = [];
    (runtime.getTasks as ReturnType<typeof vi.fn>).mockImplementation(async (sessionId: string) => (sessionId === main.id ? [...queuedTasks] : []));
    runtime.dispatch.mockImplementation(async (id: string, prompt: string, _mode?: string, _full?: string, _risk?: unknown, origin?: string) => {
      const record = {
        id: `task_q_${runtime.dispatch.mock.calls.length}`,
        sessionId: id,
        prompt,
        status: 'queued',
        origin,
        createdAt: now(),
        updatedAt: now()
      };
      if (id === main.id) queuedTasks.push(record);
      return record;
    });

    // 第一批：进入主会话 queued 队列
    await service.reportTask(taskA.sessionId!, 'done', 'A 已完成');
    await service.flushNow();
    expect(queuedTasks).toHaveLength(1);
    const queuedId = queuedTasks[0]!.id;

    // 第二批：主会话仍在忙，原督办任务还在 queued，合并而非覆盖
    await service.reportTask(taskB.sessionId!, 'blocked', 'B 被阻塞');
    await service.flushNow();
    expect(updateQueued).toHaveBeenCalledTimes(1);
    const updateCall = updateQueued.mock.calls[0]! as unknown[];
    expect(updateCall[0]).toBe(main.id);
    expect(updateCall[1]).toBe(queuedId);
    expect(updateCall[2]).toBe('📋 督办 · 2 个事项有变化');
    expect(String(updateCall[3])).toContain(taskA.id);
    expect(String(updateCall[3])).toContain(taskB.id);

    // 第三批：模拟 getTasks 刚看到 queued、但 updateQueued 时已被取出执行（QUEUED_TASK_NOT_FOUND）
    updateQueued.mockRejectedValueOnce(new RuntimeError('QUEUED_TASK_NOT_FOUND', 'already dequeued', 404));
    const dispatchesBeforeFallback = runtime.dispatch.mock.calls.length;
    await service.reportTask(taskC.sessionId!, 'done', 'C 已完成');
    await service.flushNow();
    expect(runtime.dispatch.mock.calls.length).toBe(dispatchesBeforeFallback + 1);
    const fallbackCall = runtime.dispatch.mock.calls.at(-1)!;
    expect(fallbackCall[0]).toBe(main.id);
    expect(fallbackCall[5]).toBe('injected');
    expect(String(fallbackCall[3])).toContain(taskC.id);
  });
});
