import type { FastifyInstance } from 'fastify';
import { projectMetaPatchSchema, RuntimeError } from '@agent-dock/agent-dock-shared';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import type { ProjectSummaryRefreshMode, ProjectSummaryService } from './service.js';

export function registerProjectSummaryRoutes(
  app: FastifyInstance,
  runtime: AgentDockRuntime,
  service: ProjectSummaryService
): void {
  app.get<{ Querystring: { cwd?: string } }>('/api/projects/summary', async request => {
    const cwd = typeof request.query?.cwd === 'string' ? request.query.cwd : '';
    if (!cwd.trim()) throw new RuntimeError('PROJECT_PATH_REQUIRED', '缺少项目路径 cwd 参数', 400);
    return service.getBoard(cwd);
  });

  app.post<{
    Body: {
      cwd?: string;
      force?: boolean;
      mode?: ProjectSummaryRefreshMode;
      agentId?: string;
      model?: string;
      reasoningEffort?: string;
      saveAsDefault?: boolean;
    };
  }>('/api/projects/summary/refresh', async request => {
    const cwd = typeof request.body?.cwd === 'string' ? request.body.cwd : '';
    if (!cwd.trim()) throw new RuntimeError('PROJECT_PATH_REQUIRED', '缺少项目路径 cwd 参数', 400);
    const mode = request.body?.mode;
    if (mode !== undefined && !['auto', 'llm', 'acp', 'heuristic'].includes(mode)) {
      throw new RuntimeError('INVALID_MODE', `不支持的总结模式：${String(mode)}`, 400);
    }
    const agentId = typeof request.body?.agentId === 'string' ? request.body.agentId.trim() || undefined : undefined;
    const model = typeof request.body?.model === 'string' ? request.body.model.trim() || undefined : undefined;
    const reasoningEffort = typeof request.body?.reasoningEffort === 'string' ? request.body.reasoningEffort.trim() || undefined : undefined;
    await service.refresh(cwd, {
      force: request.body?.force ?? true,
      mode: mode ?? 'auto',
      ...(agentId ? { agentId } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(request.body?.saveAsDefault === true ? { saveAsDefault: true } : {})
    });
    return service.getBoard(cwd);
  });

  app.patch<{
    Body: { cwd?: string; agentId?: string; model?: string; reasoningEffort?: string; scope?: 'project' | 'global' };
  }>('/api/projects/summary/prefs', async request => {
    const cwd = typeof request.body?.cwd === 'string' ? request.body.cwd : '';
    if (!cwd.trim() && request.body?.scope !== 'global') {
      throw new RuntimeError('PROJECT_PATH_REQUIRED', '缺少项目路径 cwd 参数', 400);
    }
    const summaryPref = await service.saveSummaryPref(
      cwd,
      {
        agentId: typeof request.body?.agentId === 'string' ? request.body.agentId : undefined,
        model: typeof request.body?.model === 'string' ? request.body.model : undefined,
        reasoningEffort: typeof request.body?.reasoningEffort === 'string' ? request.body.reasoningEffort : undefined
      },
      { scope: request.body?.scope === 'global' ? 'global' : 'project' }
    );
    return { summaryPref };
  });

  app.patch<{ Body: { cwd?: string; name?: string | null; description?: string | null; defaultAgentId?: string | null; autoSummarize?: boolean } }>('/api/projects/meta', async request => {
    const cwd = typeof request.body?.cwd === 'string' ? request.body.cwd : '';
    if (!cwd.trim()) throw new RuntimeError('PROJECT_PATH_REQUIRED', '缺少项目路径 cwd 参数', 400);
    const parsed = projectMetaPatchSchema.safeParse({
      name: request.body?.name,
      description: request.body?.description,
      defaultAgentId: request.body?.defaultAgentId,
      autoSummarize: request.body?.autoSummarize
    });
    if (!parsed.success) {
      throw new RuntimeError('INVALID_PROJECT_META', '项目配置参数不合法', 400);
    }
    return runtime.updateProjectMeta(cwd, parsed.data);
  });
}
