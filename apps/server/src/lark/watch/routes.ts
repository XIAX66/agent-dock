import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import type { LlmEndpointService } from '../../llm/service.js';
import { LarkServiceError } from '../service.js';
import type { LarkWatchService, WatchRuleTestRequest } from './service.js';
import {
  generateWatchRuleDraft,
  WATCH_WIZARD_SAFE_DEFAULTS,
  WATCH_WIZARD_TEMPLATES,
  WatchWizardError,
  type WatchDraftInput
} from './wizard.js';

export interface LarkWatchRoutesDeps {
  watchService: LarkWatchService;
  llmService?: Pick<LlmEndpointService, 'endpoint' | 'run'>;
  listAgents?: () => Promise<AgentConfig[]>;
  resolveBotDefaultAgentId?: (botId: string) => Promise<string | undefined>;
}

export function registerLarkWatchRoutes(app: FastifyInstance, deps: LarkWatchRoutesDeps) {
  const handleError = <Req extends FastifyRequest>(
    handler: (request: Req, reply: FastifyReply) => Promise<unknown>
  ) => async (request: Req, reply: FastifyReply) => {
    try {
      return await handler(request, reply);
    } catch (error) {
      if (error instanceof WatchWizardError) {
        return reply.code(error.statusCode).send({
          error: {
            code: error.code,
            message: error.message,
            ...(error.details?.issues ? { issues: error.details.issues } : {})
          }
        });
      }
      if (error instanceof LarkServiceError) {
        return reply.code(error.statusCode).send({
          error: {
            code: error.code,
            message: error.message,
            ...(error.details?.consoleUrl ? { consoleUrl: error.details.consoleUrl } : {})
          }
        });
      }
      throw error;
    }
  };

  /** 获取智能值守向导的 4 个内置场景模板、安全默认护栏与当前 LLM 端点可用状态。 */
  app.get('/api/lark/watch/templates', handleError(async () => ({
    templates: WATCH_WIZARD_TEMPLATES,
    defaults: WATCH_WIZARD_SAFE_DEFAULTS,
    llmConfigured: await deps.watchService.isLlmConfigured()
  })));

  /** 根据自然语言描述和/或场景模板生成严格校验过的 WatchRuleSpec 草稿（无 LLM 时优雅降级到模板）。 */
  app.post<{ Body: WatchDraftInput }>('/api/lark/watch/draft', handleError(async request => {
    const body = request.body ?? ({} as WatchDraftInput);
    const [availableAgents, defaultAgentId] = await Promise.all([
      deps.listAgents ? deps.listAgents().catch(() => undefined) : Promise.resolve(undefined),
      deps.resolveBotDefaultAgentId && body.botId?.trim()
        ? deps.resolveBotDefaultAgentId(body.botId.trim()).catch(() => undefined)
        : Promise.resolve(undefined)
    ]);
    return generateWatchRuleDraft(body, {
      llmService: deps.llmService,
      ...(availableAgents ? { availableAgents } : {}),
      ...(defaultAgentId ? { defaultAgentId } : {})
    });
  }));

  /** 列出全部飞书智能值守规则及命中统计。 */
  app.get('/api/lark/watch/rules', handleError(async () => ({
    rules: await deps.watchService.listRules(),
    llmConfigured: await deps.watchService.isLlmConfigured()
  })));

  /** 获取单条智能值守规则。 */
  app.get<{ Params: { id: string } }>('/api/lark/watch/rules/:id', handleError(async request => {
    const rule = await deps.watchService.getRule(request.params.id);
    if (!rule) {
      throw new LarkServiceError('WATCH_RULE_NOT_FOUND', `未找到监听规则：${request.params.id}`, 404);
    }
    return { rule };
  }));

  /** 创建智能值守规则（全量 zod + ReDoS 校验）。 */
  app.post<{ Body: unknown }>('/api/lark/watch/rules', handleError(async (request, reply) => {
    const rule = await deps.watchService.createRule(request.body ?? {});
    return reply.code(201).send({ rule });
  }));

  /** 更新智能值守规则（支持传入 contextMaxAgeMinutes: null 切换回不限时间）。 */
  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>('/api/lark/watch/rules/:id', handleError(async request => ({
    rule: await deps.watchService.updateRule(request.params.id, request.body ?? {})
  })));

  /** 一键启用或停用监听规则。 */
  app.post<{ Params: { id: string }; Body: { enabled?: boolean } }>('/api/lark/watch/rules/:id/enabled', handleError(async request => {
    if (typeof request.body?.enabled !== 'boolean') {
      throw new LarkServiceError('INVALID_WATCH_RULE', 'enabled 字段必须为布尔值', 400);
    }
    return { rule: await deps.watchService.setRuleEnabled(request.params.id, request.body.enabled) };
  }));

  /** 删除监听规则。 */
  app.delete<{ Params: { id: string } }>('/api/lark/watch/rules/:id', handleError(async request => (
    deps.watchService.deleteRule(request.params.id)
  )));

  /** 查询全局或筛选后的智能值守命中账本。 */
  app.get<{ Querystring: { ruleId?: string; botId?: string; chatId?: string; limit?: string } }>(
    '/api/lark/watch/hits',
    handleError(async request => ({
      hits: await deps.watchService.readHits({
        ...(request.query.ruleId ? { ruleId: request.query.ruleId.trim() } : {}),
        ...(request.query.botId ? { botId: request.query.botId.trim() } : {}),
        ...(request.query.chatId ? { chatId: request.query.chatId.trim() } : {}),
        ...(request.query.limit ? { limit: Number(request.query.limit) || 100 } : {})
      })
    }))
  );

  /** 查询单条规则的命中账本。 */
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/api/lark/watch/rules/:id/hits',
    handleError(async request => ({
      hits: await deps.watchService.readHits({
        ruleId: request.params.id,
        ...(request.query.limit ? { limit: Number(request.query.limit) || 100 } : {})
      })
    }))
  );

  /**
   * 历史消息试跑（dry-run）：
   * 支持传 ruleId（已保存规则）或 inline spec（向导草稿未落库前强制试跑），
   * 返回分离的评估样本统计（evaluation）与单条命中的实际注入上下文窗口（contextWindow）。
   */
  app.post<{ Body: WatchRuleTestRequest }>('/api/lark/watch/test', handleError(async request => (
    deps.watchService.testRule(request.body ?? {})
  )));
}
