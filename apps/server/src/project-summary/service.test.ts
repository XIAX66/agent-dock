import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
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
});
