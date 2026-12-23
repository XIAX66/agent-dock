import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { GLOBAL_DECISION_INBOX_SESSION_ID, isStewardSession, RuntimeError, type Session, type TaskRecord } from '@agent-dock/agent-dock-shared';
import type { OutputPluginService } from '../output-plugins/index.js';
import type { AssistantTask } from '../assistant/types.js';
import { DecisionInboxService } from './decision-inbox.js';
import {
  BoardStewardService,
  buildStewardSystemPrompt,
  cardMatches,
  parseStewardDirective,
  similarity,
  type GitProbe,
  type StewardAcpAdapter,
  type StewardSessionRecord
} from './steward.js';
import { CopilotHubStore } from './store.js';

export { CopilotHubStore } from './store.js';
export { DecisionInboxService } from './decision-inbox.js';
export {
  BoardStewardService,
  buildStewardSystemPrompt,
  cardMatches,
  normalizeWorkstreamFilter,
  parseStewardDirective,
  similarity,
  tokenize,
  defaultGitProbe,
  splitCardKey,
  type ParsedStewardDirective,
  type ParsedStewardProposal,
  type StewardDirectiveDiagnostics,
  type StewardAcpAdapter,
  type StewardSessionRecord
} from './steward.js';

export interface CopilotHubServiceOptions {
  databaseUrl: string;
  outputPlugins: OutputPluginService;
  listSessionTasks(sessionId: string): Promise<TaskRecord[]>;
  listAssistantTasks(): AssistantTask[];
  /** 解耦主会话：提供全量会话列表（可含跨节点远端会话），管家按可逆开关决定是否纳管普通会话。 */
  listSessions?(): Promise<StewardSessionRecord[]> | StewardSessionRecord[];
  /** 可选：根据远端 nodeId 解析友好节点名，供事项总览展示 `@节点名`。 */
  resolveNodeName?(nodeId: string): string | undefined;
  archiveSession?(sessionId: string): Promise<void>;
  unarchiveSession?(sessionId: string): Promise<void>;
  reworkAssistantTask?(taskId: string, reason: string): Promise<{ taskId: string; sessionId?: string }>;
  dispatchSessionMessage?(sessionId: string, prompt: string): Promise<void>;
  mainSessionId(): string | undefined;
  defaultCwd?: string;
  acp?: StewardAcpAdapter;
  git?: GitProbe;
  log?: { warn(message: string): void };
}

/**
 * Copilot Hub 门面：决策收件箱 + 看板管家（方案 2A 托管 ACP 会话）+ Workstream 事项总览，共用一份 SQLite 真源。
 */
export class CopilotHubService {
  readonly store: CopilotHubStore;
  readonly inbox: DecisionInboxService;
  readonly steward: BoardStewardService;
  private version = 0;
  private readonly listeners = new Set<(version: number) => void>();
  private readonly taskStates = new Map<string, string>();

  constructor(options: CopilotHubServiceOptions) {
    this.store = new CopilotHubStore(options.databaseUrl === ':memory:' ? ':memory:' : `${options.databaseUrl}.copilot-hub.db`);
    this.inbox = new DecisionInboxService({
      store: this.store,
      outputPlugins: options.outputPlugins,
      listTasks: sessionId => options.listSessionTasks(sessionId),
      listAssistantTaskStates: () => {
        const map = new Map<string, string>();
        for (const task of options.listAssistantTasks()) map.set(task.id, task.state);
        return map;
      },
      createWorkstreamResolver: () => {
        const open = this.store.listWorkstreams().filter(ws => ws.status === 'open');
        const directByCard = new Map<string, { id: string; title: string }>();
        for (const ws of open) {
          for (const cardId of ws.cardIds) {
            if (!directByCard.has(cardId)) directByCard.set(cardId, { id: ws.id, title: ws.title });
          }
        }
        return card => {
          const direct = directByCard.get(`${card.pluginId}:${card.instanceId}`);
          if (direct) return direct;
          let best: { id: string; title: string; score: number } | undefined;
          for (const ws of open) {
            if (!cardMatches(card.title, ws.title, 0.3)) continue;
            const score = similarity(card.title, ws.title);
            if (!best || score > best.score) best = { id: ws.id, title: ws.title, score };
          }
          return best ? { id: best.id, title: best.title } : undefined;
        };
      },
      listPendingStewardProposals: () => this.steward.listPendingProposals(),
      dismissStewardProposal: (proposalId, comment) => this.steward.dismissProposal(proposalId, comment),
      restoreStewardProposal: proposalId => this.steward.restoreProposal(proposalId)
    });
    this.steward = new BoardStewardService({
      store: this.store,
      listTasks: () => options.listAssistantTasks(),
      ...(options.listSessions ? { listSessions: options.listSessions } : {}),
      ...(options.resolveNodeName ? { resolveNodeName: options.resolveNodeName } : {}),
      ...(options.archiveSession ? { archiveSession: options.archiveSession } : {}),
      ...(options.unarchiveSession ? { unarchiveSession: options.unarchiveSession } : {}),
      ...(options.reworkAssistantTask ? { reworkAssistantTask: options.reworkAssistantTask } : {}),
      ...(options.dispatchSessionMessage ? { dispatchSessionMessage: options.dispatchSessionMessage } : {}),
      mainSessionId: () => options.mainSessionId(),
      pendingCards: async sessionId => (await this.inbox.snapshot(sessionId)).active,
      ...(options.defaultCwd ? { defaultCwd: options.defaultCwd } : {}),
      ...(options.acp ? { acp: options.acp } : {}),
      ...(options.git ? { git: options.git } : {}),
      onChanged: () => this.bump(),
      ...(options.log ? { log: options.log } : {})
    });
  }

  start() { this.steward.start(); }
  stop() { this.steward.stop(); this.store.close(); }

  /** 变更版本号：前端轻量轮询 / SSE 依据它判断是否需要刷新。 */
  get changeVersion() { return this.version; }

  onChange(listener: (version: number) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  bump() {
    this.version += 1;
    for (const listener of this.listeners) {
      try { listener(this.version); } catch { /* ignore */ }
    }
  }

  /**
   * 便签状态跃迁（如受阻 → 运行中、运行中 → 待验收）会改变球权，按里程碑尽快重算；
   * 同一状态下的进度刷新只进合并窗口，避免持续活动把梳理一直往后推。
   */
  notifyTaskMutated(task: { id: string; state: string }) {
    const previous = this.taskStates.get(task.id);
    if (task.state === 'closed') this.taskStates.delete(task.id);
    else this.taskStates.set(task.id, task.state);
    const milestone = previous !== task.state || task.state === 'review' || task.state === 'closed' || task.state === 'needs_user';
    this.steward.notifyActivity(milestone, 'task');
    this.bump();
  }

  /** 普通会话轮次结束 / 等审批 / 失败通知：严格跳过管家自身会话防止递归，并受 includeRegularSessions & autoTrack 门禁控制。 */
  notifySessionMutated(session: { sessionId: string; sessionSource?: string; kind?: string }) {
    if (isStewardSession({ source: session.sessionSource })) return;
    const milestone = session.kind === 'failed' || session.kind === 'waiting_approval' || session.kind === 'interrupted' || session.kind === 'completed';
    this.steward.notifyActivity(milestone, 'session');
    this.bump();
  }

  notifyInteraction() {
    this.steward.notifyActivity(true, 'card');
    this.bump();
  }
}

const dismissSchema = z.object({ title: z.string().trim().max(300).optional() });
const prefSchema = z.object({ text: z.string().trim().min(1).max(400) });
const chatSchema = z.object({ message: z.string().trim().min(1).max(2000) });
const modeSchema = z.object({ mode: z.enum(['hybrid', 'event_debounced', 'periodic_batch', 'manual_only']) });
const configSchema = z.object({
  enabled: z.boolean().optional(),
  autoTrack: z.boolean().optional(),
  includeRegularSessions: z.boolean().optional(),
  mode: z.enum(['hybrid', 'event_debounced', 'periodic_batch', 'manual_only']).optional(),
  agentId: z.string().trim().max(120).optional(),
  model: z.string().trim().max(200).optional(),
  reasoningEffort: z.string().trim().max(120).optional(),
  confirmed: z.boolean().optional()
});
const patchSchema = z.object({ title: z.string().trim().min(1).max(80).optional(), pinned: z.boolean().optional() });
const closeSchema = z.object({ force: z.boolean().optional() });
const reworkSchema = z.object({
  reason: z.string().trim().min(1).max(2000),
  targetTaskId: z.string().trim().min(1).max(120).optional(),
  targetSessionId: z.string().trim().min(1).max(120).optional()
});
const applyProposalSchema = z.object({
  force: z.boolean().optional(),
  workstreamIds: z.array(z.string().trim().min(1)).max(5000).optional(),
  sessionIds: z.array(z.string().trim().min(1)).max(5000).optional(),
  archiveLinkedSessions: z.boolean().optional(),
  comment: z.string().trim().max(500).optional()
});
const dismissProposalSchema = z.object({ comment: z.string().trim().max(500).optional() });
const workstreamFilterSchema = z.object({
  status: z.enum(['open', 'done', 'dismissed']).optional(),
  balls: z.array(z.enum(['user_decision', 'user_review_merge', 'blocked', 'ai_working', 'ready_to_close', 'done'])).max(10).optional(),
  minInactiveHours: z.number().min(0).max(24 * 3650).optional(),
  maxInactiveHours: z.number().min(0).max(24 * 3650).optional(),
  olderThanDays: z.number().min(0).max(3650).optional(),
  excludeUnmerged: z.boolean().optional(),
  unmergedOnly: z.boolean().optional(),
  excludeActive: z.boolean().optional(),
  excludePinned: z.boolean().optional(),
  titleIncludes: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  excludeTitleIncludes: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  cwdIncludes: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  excludeCwdIncludes: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  limit: z.number().int().min(1).max(5000).optional(),
  offset: z.number().int().min(0).max(50000).optional()
});
const proposeByFilterSchema = z.object({
  kind: z.enum(['close_workstreams', 'reopen_workstreams']),
  summary: z.string().trim().max(120).optional(),
  reason: z.string().trim().max(200).optional(),
  filter: workstreamFilterSchema,
  archiveLinkedSessions: z.boolean().optional()
});

function parse<T>(schema: z.ZodType<T>, body: unknown, label: string): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new RuntimeError('INVALID_COPILOT_HUB_REQUEST', `${label}参数不合法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'body'} ${issue.message}`).join('；')}`, 400);
  }
  return parsed.data;
}

export function registerCopilotHubRoutes(app: FastifyInstance, hub: CopilotHubService): void {
  app.get('/api/copilot-hub/decision-inbox', async () => hub.inbox.snapshot(GLOBAL_DECISION_INBOX_SESSION_ID));
  app.get<{ Params: { id: string } }>('/api/sessions/:id/decision-inbox', async request => hub.inbox.snapshot(request.params.id));

  app.post<{ Params: { id: string; pluginId: string; instanceId: string } }>(
    '/api/sessions/:id/decision-inbox/:pluginId/:instanceId/dismiss',
    async request => {
      const body = parse(dismissSchema, request.body, '跳过');
      const result = await hub.inbox.dismiss(request.params.id, decodeURIComponent(request.params.pluginId), decodeURIComponent(request.params.instanceId), body.title);
      hub.bump();
      return result;
    }
  );

  app.post<{ Params: { id: string; pluginId: string; instanceId: string } }>(
    '/api/sessions/:id/decision-inbox/:pluginId/:instanceId/restore',
    async request => {
      const result = await hub.inbox.restore(request.params.id, decodeURIComponent(request.params.pluginId), decodeURIComponent(request.params.instanceId));
      hub.bump();
      return result;
    }
  );

  app.get('/api/copilot-hub/workstreams', async () => hub.steward.snapshotWithModel());
  app.get<{
    Querystring: Record<string, string | string[] | undefined>;
  }>('/api/copilot-hub/workstreams/query', async request => {
    const q = request.query ?? {};
    const splitList = (value: string | string[] | undefined) => {
      if (!value) return undefined;
      const arr = Array.isArray(value) ? value : [value];
      const items = arr.flatMap(v => v.split(',')).map(v => v.trim()).filter(Boolean);
      return items.length > 0 ? items : undefined;
    };
    const num = (value: string | string[] | undefined) => {
      const raw = Array.isArray(value) ? value[0] : value;
      if (!raw?.trim()) return undefined;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const bool = (value: string | string[] | undefined) => {
      const raw = Array.isArray(value) ? value[0] : value;
      if (raw === 'true' || raw === '1') return true;
      if (raw === 'false' || raw === '0') return false;
      return undefined;
    };
    const olderThanDays = num(q.olderThanDays);
    const minInactiveHours = num(q.minInactiveHours) ?? (olderThanDays !== undefined ? Math.round(olderThanDays * 24) : undefined);
    const balls = splitList(q.balls ?? q.ball)?.filter(
      (b): b is 'user_decision' | 'user_review_merge' | 'blocked' | 'ai_working' | 'ready_to_close' | 'done' =>
        ['user_decision', 'user_review_merge', 'blocked', 'ai_working', 'ready_to_close', 'done'].includes(b)
    );
    const rawStatus = Array.isArray(q.status) ? q.status[0] : q.status;
    const status = rawStatus === 'open' || rawStatus === 'done' || rawStatus === 'dismissed' ? rawStatus : undefined;
    return hub.steward.queryWorkstreams({
      ...(status ? { status } : {}),
      ...(balls?.length ? { balls } : {}),
      ...(minInactiveHours !== undefined ? { minInactiveHours } : {}),
      ...(num(q.maxInactiveHours) !== undefined ? { maxInactiveHours: num(q.maxInactiveHours)! } : {}),
      ...(bool(q.excludeUnmerged) !== undefined ? { excludeUnmerged: bool(q.excludeUnmerged)! } : {}),
      ...(bool(q.unmergedOnly) !== undefined ? { unmergedOnly: bool(q.unmergedOnly)! } : {}),
      ...(bool(q.excludeActive) !== undefined ? { excludeActive: bool(q.excludeActive)! } : {}),
      ...(bool(q.excludePinned) !== undefined ? { excludePinned: bool(q.excludePinned)! } : {}),
      ...(splitList(q.titleIncludes ?? q.query) ? { titleIncludes: splitList(q.titleIncludes ?? q.query)! } : {}),
      ...(splitList(q.excludeTitleIncludes ?? q.excludeQuery) ? { excludeTitleIncludes: splitList(q.excludeTitleIncludes ?? q.excludeQuery)! } : {}),
      ...(splitList(q.cwdIncludes) ? { cwdIncludes: splitList(q.cwdIncludes)! } : {}),
      ...(splitList(q.excludeCwdIncludes) ? { excludeCwdIncludes: splitList(q.excludeCwdIncludes)! } : {}),
      ...(num(q.limit) !== undefined ? { limit: num(q.limit)! } : {}),
      ...(num(q.offset) !== undefined ? { offset: num(q.offset)! } : {})
    });
  });
  app.get('/api/copilot-hub/version', async () => ({ version: hub.changeVersion }));
  app.put('/api/copilot-hub/steward/config', async request => hub.steward.updateConfig(parse(configSchema, request.body, '管家配置')));
  app.post('/api/copilot-hub/steward/sync', async () => hub.steward.sync('manual'));
  app.post('/api/copilot-hub/steward/stop', async () => hub.steward.stopRun());
  app.post('/api/copilot-hub/steward/chat', async request => hub.steward.chat(parse(chatSchema, request.body, '管家对话').message));
  app.post('/api/copilot-hub/steward/regenerate', async () => hub.steward.regenerate('manual'));
  app.put('/api/copilot-hub/steward/mode', async request => {
    hub.steward.setMode(parse(modeSchema, request.body, '触发方式').mode);
    return hub.steward.snapshotWithModel();
  });
  app.post('/api/copilot-hub/steward/prefs', async request => {
    hub.steward.addPreference(parse(prefSchema, request.body, '纠偏').text);
    return hub.steward.snapshotWithModel();
  });
  app.delete<{ Params: { prefId: string } }>('/api/copilot-hub/steward/prefs/:prefId', async request => {
    hub.steward.deletePreference(request.params.prefId);
    return hub.steward.snapshotWithModel();
  });
  app.post('/api/copilot-hub/steward/proposals/by-filter', async request => {
    const body = parse(proposeByFilterSchema, request.body, '按条件生成建议');
    const { olderThanDays, ...restFilter } = body.filter;
    const minInactiveHours = restFilter.minInactiveHours ?? (olderThanDays !== undefined ? Math.round(olderThanDays * 24) : undefined);
    return hub.steward.proposeByFilter({
      kind: body.kind,
      ...(body.summary ? { summary: body.summary } : {}),
      ...(body.reason ? { reason: body.reason } : {}),
      ...(body.archiveLinkedSessions !== undefined ? { archiveLinkedSessions: body.archiveLinkedSessions } : {}),
      filter: {
        ...restFilter,
        ...(minInactiveHours !== undefined ? { minInactiveHours } : {})
      }
    });
  });
  app.post<{ Params: { proposalId: string } }>('/api/copilot-hub/steward/proposals/:proposalId/apply', async request => {
    const body = parse(applyProposalSchema, request.body, '执行建议');
    return hub.steward.applyProposal(request.params.proposalId, body);
  });
  app.post<{ Params: { proposalId: string } }>('/api/copilot-hub/steward/proposals/:proposalId/dismiss', async request => {
    const body = parse(dismissProposalSchema, request.body, '忽略建议');
    return hub.steward.dismissProposal(request.params.proposalId, body.comment);
  });
  app.post<{ Params: { proposalId: string } }>('/api/copilot-hub/steward/proposals/:proposalId/restore', async request => {
    hub.steward.restoreProposal(request.params.proposalId);
    return hub.steward.snapshotWithModel();
  });
  app.post<{ Params: { logId: string } }>('/api/copilot-hub/steward/logs/:logId/toggle', async request => {
    return hub.steward.toggleLog(request.params.logId);
  });
  app.patch<{ Params: { wsId: string } }>('/api/copilot-hub/workstreams/:wsId', async request => {
    hub.steward.update(request.params.wsId, parse(patchSchema, request.body, '事项'));
    return hub.steward.snapshotWithModel();
  });
  app.post<{ Params: { wsId: string } }>('/api/copilot-hub/workstreams/:wsId/close', async request => {
    hub.steward.close(request.params.wsId, parse(closeSchema, request.body, '完结').force ?? false);
    return hub.steward.snapshotWithModel();
  });
  app.post<{ Params: { wsId: string } }>('/api/copilot-hub/workstreams/:wsId/reopen', async request => {
    hub.steward.reopen(request.params.wsId);
    return hub.steward.snapshotWithModel();
  });
  app.post<{ Params: { wsId: string } }>('/api/copilot-hub/workstreams/:wsId/rework', async request => {
    const body = parse(reworkSchema, request.body, '打回重看');
    return hub.steward.rework(request.params.wsId, body);
  });
}
