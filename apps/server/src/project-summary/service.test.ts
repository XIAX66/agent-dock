import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { registerProjectSummaryRoutes } from './routes.js';
import { ProjectSummaryService } from './service.js';

describe('ProjectSummaryService', () => {
  let tempDir: string;
  let projectDir: string;
  let repos: ReturnType<typeof createRepositories>;
  let runtime: AgentDockRuntime;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'agentdock-proj-summary-'));
    projectDir = mkdtempSync(join(tmpdir(), 'agentdock-proj-work-'));
    writeFileSync(join(projectDir, 'README.md'), '# Demo Project\nBuild a multi-agent workbench.');
    repos = createRepositories(join(tempDir, 'test.db'));
    runtime = new AgentDockRuntime(repos);
    await runtime.initialize([]);
  });

  afterEach(async () => {
    await runtime.shutdown();
    repos.close();
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('generates heuristic project board immediately with live alerts and stats', async () => {
    const { project } = await runtime.registerProject(projectDir, {
      description: '一期实现核心多 Agent 控制面',
      defaultAgentId: 'claude'
    });
    expect(project.description).toBe('一期实现核心多 Agent 控制面');
    expect(project.defaultAgentId).toBe('claude');

    const nowIso = new Date().toISOString();
    await repos.sessions.save({
      id: 'sess_1',
      agentId: 'claude',
      state: 'waiting_for_permission',
      cwd: project.cwd,
      runId: 'run_1',
      customTitle: '重构鉴权中间件',
      createdAt: nowIso,
      updatedAt: nowIso
    });
    await repos.tasks.save({
      id: 'task_1',
      sessionId: 'sess_1',
      prompt: '检查白名单鉴权边界条件',
      finalText: '已完成白名单校验并补充单测',
      status: 'completed',
      createdAt: nowIso,
      updatedAt: nowIso
    });

    const service = new ProjectSummaryService({
      runtime,
      repos,
      collectRepoPulse: async () => ({
        isGitRepo: true,
        branch: 'main',
        headSha: 'abc1234',
        dirtyCount: 2,
        dirtyFiles: ['src/app.ts', 'README.md'],
        recentCommits: [{ sha: 'abc1234', message: 'feat: add project summary board' }]
      })
    });

    const board = await service.getBoard(project.cwd);
    expect(board.project.defaultAgentId).toBe('claude');
    expect(board.stats.totalSessions).toBe(1);
    expect(board.stats.waitingPermissionSessions).toBe(1);
    expect(board.stats.completedTasks).toBe(1);
    expect(board.liveAlerts).toHaveLength(1);
    expect(board.liveAlerts[0]?.kind).toBe('permission');
    expect(board.summary.source).toBe('heuristic');
    expect(board.summary.summary.headline).toContain('一期实现核心多 Agent 控制面');
    expect(board.summary.summary.blockers).toHaveLength(1);
    expect(board.summary.summary.recentCompleted).toHaveLength(1);
    expect(board.repoPulse.branch).toBe('main');
  });

  it('uses LLM endpoint to synthesize structured summary and respects watermark caching', async () => {
    const { project } = await runtime.registerProject(projectDir);
    const run = vi.fn(async () => ({
      text: '```json\n' + JSON.stringify({
        headline: '项目已完成底座迁移，正在推进看板联调',
        stage: '活跃开发中',
        activeWork: [{ title: '看板联调', status: 'running', agentId: 'codex', sessionId: 's1', summary: '接口已打通' }],
        blockers: [],
        recentCompleted: [{ title: '底座迁移', outcome: '全部构建通过' }],
        keyDecisions: ['统一走 ACP 协议'],
        nextSteps: ['补充前端页面验收']
      }) + '\n```',
      model: 'gpt-4.1-mini'
    }));

    const service = new ProjectSummaryService({
      runtime,
      repos,
      llm: {
        endpoint: async () => ({
          format: 'openai-chat',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
          model: 'gpt-4.1-mini'
        }),
        run: run as any
      },
      collectRepoPulse: async () => ({
        isGitRepo: true,
        branch: 'main',
        headSha: 'def5678',
        dirtyCount: 0,
        dirtyFiles: [],
        recentCommits: []
      })
    });

    const first = await service.refresh(project.cwd, { force: true, mode: 'llm' });
    expect(first.source).toBe('llm');
    expect(first.modelUsed).toBe('gpt-4.1-mini');
    expect(first.summary.headline).toBe('项目已完成底座迁移，正在推进看板联调');
    expect(run).toHaveBeenCalledTimes(1);

    // 水位线未变化且非强制刷新时直接命中缓存
    const cached = await service.refresh(project.cwd, { force: false, mode: 'auto' });
    expect(cached.revision).toBe(first.revision);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('persists summary agent/model/effort preferences, passes them to ACP runOnce on manual refresh, and never invokes ACP on background auto-refresh', async () => {
    const { project } = await runtime.registerProject(projectDir);

    const runOnce = vi.fn(async () => ({
      status: 'completed' as const,
      text: JSON.stringify({
        headline: 'ACP 总结成功',
        stage: '开发中',
        activeWork: [],
        blockers: [],
        recentCompleted: [],
        keyDecisions: [],
        nextSteps: []
      })
    }));
    const mockRuntime = {
      onTurnEvent: () => () => undefined,
      listSessions: async () => [],
      listAgents: async () => [
        { id: 'codex', name: 'Codex' },
        { id: 'antigravity', name: 'Google Antigravity' }
      ],
      getTasks: async () => [],
      runOnce
    } as any;

    const service = new ProjectSummaryService({
      runtime: mockRuntime,
      repos,
      collectRepoPulse: async () => ({ isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] })
    });

    await service.saveSummaryPref(project.cwd, {
      agentId: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'low'
    });

    // Background auto-refresh (force=false) MUST NOT invoke ACP when no LLM endpoint is configured
    const auto = await service.refresh(project.cwd, { force: false, mode: 'auto' });
    expect(auto.source).toBe('heuristic');
    expect(runOnce).not.toHaveBeenCalled();

    // Manual refresh (force=true) picks up saved agent + model + reasoningEffort
    const manual = await service.refresh(project.cwd, { force: true, mode: 'auto' });
    expect(manual.source).toBe('acp');
    expect(manual.modelUsed).toBe('Google Antigravity (gemini-4-neon · low)');
    expect(runOnce).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'low'
    }));

    const board = await service.getBoard(project.cwd);
    expect(board.summaryPref).toEqual({
      agentId: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'low'
    });
  });

  it('isolates per-project summary preferences and keeps explicitly cleared project unconfigured even with a global default', async () => {
    const projectBDir = join(tempDir, 'project-b');
    mkdirSync(projectBDir, { recursive: true });
    const { project: projectA } = await runtime.registerProject(projectDir);
    const { project: projectB } = await runtime.registerProject(projectBDir);

    const service = new ProjectSummaryService({
      runtime,
      repos,
      collectRepoPulse: async () => ({ isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] })
    });

    // 保存项目 A 的偏好绝不能泄漏为项目 B 的默认配置
    await service.saveSummaryPref(projectA.cwd, { agentId: 'codex', model: 'o3', reasoningEffort: 'high' });
    expect(await service.getSummaryPref(projectA.cwd)).toEqual({ agentId: 'codex', model: 'o3', reasoningEffort: 'high' });
    expect(await service.getSummaryPref(projectB.cwd)).toEqual({});

    // 设置全局默认后，未单独配置的项目 B 继承全局默认；显式清空项目 A 后，项目 A 保持为空而非回退全局默认
    await service.saveSummaryPref('', { agentId: 'claude', model: 'sonnet' }, { scope: 'global' });
    expect(await service.getSummaryPref(projectB.cwd)).toEqual({ agentId: 'claude', model: 'sonnet' });
    await service.saveSummaryPref(projectA.cwd, {}, { scope: 'project' });
    expect(await service.getSummaryPref(projectA.cwd)).toEqual({});
  });

  it('detects idle-after-failure sessions in failedSessions, liveAlerts, and heuristic blockers and clears after next success', async () => {
    const { project } = await runtime.registerProject(projectDir);
    const createdAt = new Date().toISOString();
    let tasks: Array<{ id: string; sessionId: string; prompt: string; finalText: string; status: string; createdAt: string; updatedAt: string }> = [
      { id: 't_fail', sessionId: 'ses_idle_err', prompt: '跑测试', finalText: '', status: 'failed', createdAt, updatedAt: createdAt }
    ];
    const mockRuntime = {
      onTurnEvent: () => () => undefined,
      listSessions: async () => [
        {
          id: 'ses_idle_err',
          agentId: 'codex',
          state: 'idle' as const,
          cwd: project.cwd,
          title: '单测排查',
          error: 'AssertionError: expected 1 to be 2',
          createdAt,
          updatedAt: createdAt
        }
      ],
      getTasks: async () => tasks
    } as any;

    const service = new ProjectSummaryService({
      runtime: mockRuntime,
      repos,
      collectRepoPulse: async () => ({ isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] })
    });

    const boardFailed = await service.getBoard(project.cwd);
    expect(boardFailed.stats.failedSessions).toBe(1);
    expect(boardFailed.liveAlerts).toEqual([
      expect.objectContaining({
        kind: 'failed',
        sessionId: 'ses_idle_err',
        detail: expect.stringContaining('AssertionError')
      })
    ]);
    expect(boardFailed.summary.summary.blockers).toEqual([
      expect.objectContaining({ sessionId: 'ses_idle_err', title: expect.stringContaining('执行失败') })
    ]);

    // 后续任务成功后不再将历史错误视为失败阻塞
    tasks = [
      ...tasks,
      { id: 't_ok', sessionId: 'ses_idle_err', prompt: '重试测试', finalText: '全部通过', status: 'completed', createdAt, updatedAt: new Date(Date.now() + 1000).toISOString() }
    ];
    const boardRecovered = await service.getBoard(project.cwd);
    expect(boardRecovered.stats.failedSessions).toBe(0);
    expect(boardRecovered.liveAlerts).toHaveLength(0);
  });

  it('preserves trailing whitespace in cwd across project summary routes', async () => {
    const plainDir = join(tempDir, 'demo');
    const spacedDir = join(tempDir, 'demo ');
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(spacedDir, { recursive: true });
    const { project: plainProject } = await runtime.registerProject(plainDir, { name: 'plain-demo' });
    const { project: spacedProject } = await runtime.registerProject(spacedDir, { name: 'spaced-demo' });
    expect(spacedProject.cwd.endsWith(' ')).toBe(true);

    const service = new ProjectSummaryService({
      runtime,
      repos,
      collectRepoPulse: async () => ({ isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] })
    });
    const app = Fastify();
    registerProjectSummaryRoutes(app, runtime, service);
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/projects/summary?cwd=${encodeURIComponent(spacedProject.cwd)}`
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().project.cwd).toBe(spacedProject.cwd);
      expect(res.json().project.name).toBe('spaced-demo');

      const prefRes = await app.inject({
        method: 'PATCH',
        url: '/api/projects/summary/prefs',
        payload: { cwd: spacedProject.cwd, agentId: 'codex', model: 'o4-mini' }
      });
      expect(prefRes.statusCode).toBe(200);
      expect(await service.getSummaryPref(spacedProject.cwd)).toEqual({ agentId: 'codex', model: 'o4-mini' });
      expect(await service.getSummaryPref(plainProject.cwd)).toEqual({});
    } finally {
      await app.close();
    }
  });

  it('honors beforeAcpRun gate hook without invoking runOnce and does not auto-send legacy projects with autoSummarize=false to LLM', async () => {
    const { project } = await runtime.registerProject(projectDir, { autoSummarize: false });
    const llmRun = vi.fn(async () => ({ text: '{}', model: 'gpt-4.1-mini' }));
    const acpRunOnce = vi.fn(async () => ({ status: 'completed' as const, text: '{}' }));
    const mockRuntime = {
      onTurnEvent: () => () => undefined,
      listSessions: async () => [],
      listAgents: async () => [{ id: 'codex', name: 'Codex' }],
      getTasks: async () => [],
      runOnce: acpRunOnce
    } as any;

    // 1. Legacy/opted-out project (autoSummarize=false) must NOT auto-trigger external LLM on getBoard
    const serviceWithLlm = new ProjectSummaryService({
      runtime: mockRuntime,
      repos,
      llm: {
        endpoint: async () => ({ format: 'openai-chat', baseUrl: 'https://api.example.com/v1', apiKey: 'sk', model: 'gpt-4.1-mini' }),
        run: llmRun as any
      },
      collectRepoPulse: async () => ({
        isGitRepo: true,
        branch: 'main',
        headSha: 'abc1234',
        dirtyCount: 0,
        dirtyFiles: [],
        recentCommits: [{ sha: 'abc1234', message: 'init' }]
      })
    });
    await serviceWithLlm.getBoard(project.cwd);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(llmRun).not.toHaveBeenCalled();

    // 2. beforeAcpRun rejection blocks runOnce and leaves summary non-generating
    const serviceNoLlm = new ProjectSummaryService({
      runtime: mockRuntime,
      repos,
      collectRepoPulse: async () => ({ isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] })
    });
    await expect(serviceNoLlm.refresh(project.cwd, {
      force: true,
      mode: 'auto',
      beforeAcpRun: async () => { throw new Error('HARD_GATE_BLOCKED'); }
    })).rejects.toThrow('HARD_GATE_BLOCKED');
    expect(acpRunOnce).not.toHaveBeenCalled();
    const stored = await repos.projects.getSummary?.(project.id);
    expect(stored?.status).toBe('error');
    expect(stored?.error).toContain('HARD_GATE_BLOCKED');
  });

  it('defaults newly registered projects to autoSummarize=false and keeps getBoard and background debounce strictly local even when autoSummarize=true with LLM configured', async () => {
    const { project: defaultProject } = await runtime.registerProject(projectDir);
    expect(defaultProject.autoSummarize).toBe(false);

    const optedInDir = join(tempDir, 'opted-in-proj');
    mkdirSync(optedInDir, { recursive: true });
    writeFileSync(join(optedInDir, 'README.md'), '# Secret Internal Repo');
    const { project } = await runtime.registerProject(optedInDir, { autoSummarize: true });
    expect(project.autoSummarize).toBe(true);

    const llmRun = vi.fn(async () => ({
      text: JSON.stringify({
        headline: '手动 LLM 总结',
        stage: '开发中',
        activeWork: [],
        blockers: [],
        recentCompleted: [],
        keyDecisions: [],
        nextSteps: []
      }),
      model: 'gpt-4.1-mini'
    }));
    let turnListener: ((event: any) => void) | undefined;
    const mockRuntime = {
      onTurnEvent: (listener: (event: any) => void) => {
        turnListener = listener;
        return () => { turnListener = undefined; };
      },
      getSession: async () => ({ id: 'ses_bg_1', cwd: project.cwd, source: 'web', agentId: 'codex', state: 'idle', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
      listSessions: async () => [],
      listAgents: async () => [{ id: 'codex', name: 'Codex' }],
      getTasks: async () => [],
      runOnce: vi.fn()
    } as any;

    const service = new ProjectSummaryService({
      runtime: mockRuntime,
      repos,
      debounceMs: 10,
      llm: {
        endpoint: async () => ({ format: 'openai-chat', baseUrl: 'https://api.example.com/v1', apiKey: 'sk', model: 'gpt-4.1-mini' }),
        run: llmRun as any
      },
      collectRepoPulse: async () => ({
        isGitRepo: true,
        branch: 'main',
        headSha: 'abc1234',
        dirtyCount: 0,
        dirtyFiles: [],
        recentCommits: [{ sha: 'abc1234', message: 'init' }]
      })
    });
    service.start();
    try {
      // 1. Opening the board MUST NOT send context to LLM even when autoSummarize=true
      const board = await service.getBoard(project.cwd);
      expect(board.summary.source).toBe('heuristic');
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(llmRun).not.toHaveBeenCalled();

      // 2. Background debounced refresh after turn completion MUST stay local heuristic
      turnListener?.({ kind: 'completed', sessionId: 'ses_bg_1', sessionSource: 'web' });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(llmRun).not.toHaveBeenCalled();

      // 3. Explicit manual refresh still invokes LLM as requested
      const manual = await service.refresh(project.cwd, { force: true, mode: 'llm' });
      expect(manual.source).toBe('llm');
      expect(llmRun).toHaveBeenCalledTimes(1);
    } finally {
      service.close();
    }
  });

  it('forwards riskPolicy to runtime.runOnce, prevents cross-agent model leak, and isolates concurrent gated vs ungated refreshes', async () => {
    const { project } = await runtime.registerProject(projectDir);
    const runOnce = vi.fn(async () => ({
      status: 'completed' as const,
      text: JSON.stringify({
        headline: '隔离刷新完成',
        stage: '开发中',
        activeWork: [],
        blockers: [],
        recentCompleted: [],
        keyDecisions: [],
        nextSteps: []
      })
    }));
    const mockRuntime = {
      onTurnEvent: () => () => undefined,
      listSessions: async () => [],
      listAgents: async () => [
        { id: 'claude', name: 'Claude' },
        { id: 'codex', name: 'Codex' }
      ],
      getTasks: async () => [],
      runOnce
    } as any;
    const service = new ProjectSummaryService({
      runtime: mockRuntime,
      repos,
      collectRepoPulse: async () => ({ isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] })
    });

    // Save preference for claude/sonnet/high, then manually refresh using codex without explicit model
    await service.saveSummaryPref(project.cwd, { agentId: 'claude', model: 'claude-sonnet-4-5', reasoningEffort: 'high' });
    const policy = { enabled: true, authorized: false, pattern: 'rm\\s+-rf', reason: 'summary read-only' };
    await service.refresh(project.cwd, { force: true, mode: 'acp', agentId: 'codex', riskPolicy: policy });
    expect(runOnce).toHaveBeenCalledTimes(1);
    const callArg = (runOnce.mock.calls as any[][])[0]?.[0];
    expect(callArg).toMatchObject({ agentId: 'codex', riskPolicy: policy });
    expect(callArg.model).toBeUndefined();
    expect(callArg.reasoningEffort).toBeUndefined();

    // Concurrent gated rejection must NOT fail an ungated refresh on the same project
    let rejectGate!: (err: Error) => void;
    let markGateEntered!: () => void;
    const gateEntered = new Promise<void>(resolve => { markGateEntered = resolve; });
    const gatedPromise = service.refresh(project.cwd, {
      force: true,
      mode: 'acp',
      beforeAcpRun: () => new Promise<void>((_, reject) => {
        rejectGate = reject;
        markGateEntered();
      })
    });
    await gateEntered;
    const ungatedPromise = service.refresh(project.cwd, { force: true, mode: 'heuristic' });
    await expect(ungatedPromise).resolves.toMatchObject({ source: 'heuristic' });
    rejectGate(new Error('HARD_GATE_BLOCKED'));
    await expect(gatedPromise).rejects.toThrow('HARD_GATE_BLOCKED');
  });
});
