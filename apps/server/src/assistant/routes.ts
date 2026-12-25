import type { FastifyInstance } from 'fastify';
import {
  askUserQuestionAnswerItemSchema,
  confirmActionDecisions,
  confirmActionRisks,
  declarativeInteractionFieldSchema,
  RuntimeError
} from '@agent-dock/agent-dock-shared';
import { z } from 'zod';
import type { AssistantService } from './service.js';
import type { ClosureSupersessionInput } from './supersession.js';
import type { DraftRecord, TaskCheck } from './types.js';
import { registerLifecycleRoutes } from './lifecycle-routes.js';
import { CodexPetPackageError } from './codex-pet-package.js';
import { computeWeakEtag, sendCachedJson } from '../http-cache.js';

const assistantQuickAnswerSchema = z.object({
  questionId: z.string().trim().min(1).max(120).optional(),
  values: z.array(z.string().trim().min(1).max(400)).optional(),
  otherText: z.string().trim().max(4_000).optional()
});

const answerTaskBodySchema = z.object({
  widgetId: z.string().trim().min(1).max(200).optional(),
  instanceId: z.string().trim().min(1).max(200).optional(),
  pluginId: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().max(300).optional(),
  answers: z.array(askUserQuestionAnswerItemSchema).optional(),
  quickAnswers: z.array(assistantQuickAnswerSchema).optional(),
  otherText: z.string().trim().max(4_000).optional(),
  decision: z.enum(confirmActionDecisions).optional(),
  decisionLabel: z.string().trim().max(120).optional(),
  risk: z.enum(confirmActionRisks).optional(),
  comment: z.string().trim().max(4_000).optional(),
  actionValue: z.string().trim().max(200).optional(),
  actionLabel: z.string().trim().max(200).optional(),
  fields: z.array(declarativeInteractionFieldSchema).optional(),
  note: z.string().trim().max(4_000).optional(),
  responderName: z.string().trim().max(200).optional(),
  mode: z.enum(['queue', 'interrupt']).optional(),
  from: z.string().trim().max(200).optional()
});

type TaskBody = {
  title?: string; notes?: string; doneWhen?: string[]; expectMinutes?: number;
  profileId?: string;
  agentId?: string; cwd?: string; inheritCwd?: boolean; model?: string; reasoningEffort?: string; nodeId?: string; node?: string; plan?: boolean;
  idempotencyKey?: string;
};

function attachClientDisconnectAbort(reply: { raw: { writableEnded: boolean; once(event: 'close', listener: () => void): unknown; off(event: 'close', listener: () => void): unknown } }) {
  const controller = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableEnded) {
      controller.abort(new Error('Client disconnected'));
    }
  };
  reply.raw.once('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => {
      reply.raw.off('close', onClose);
    }
  };
}

const bad = (message: string) => new RuntimeError('INVALID_ASSISTANT_INPUT', message, 400);
const badPet = (error: unknown) => error instanceof CodexPetPackageError
  ? new RuntimeError('INVALID_PET_PACKAGE', error.message, 400)
  : error;

/** CLI 传了 from 就必须是主会话；网页调用不带 from，由本地 Web 凭证保护。 */
function assertMain(assistant: AssistantService, from?: string) {
  const main = assistant.mainSessionId;
  if (!main) throw bad('还没有指定主会话');
  if (from && from !== main) throw new RuntimeError('FORBIDDEN', '只有主会话能执行这个操作', 403);
  return main;
}

export interface RegisterAssistantRoutesOptions {
  /** 可选：读取主库 sessions 变更版本号，供 `/api/assistant/state?view=slim` 进程内缓存一致性校验。 */
  getSessionsVersion?: () => string | undefined;
}

const SLIM_TASK_NOTES_LIMIT = 512;
const SLIM_MAIN_SYSTEM_PROMPT_LIMIT = 200;
const SLIM_MAIN_SYSTEM_PROMPT_PREVIEW = 160;

export function registerAssistantRoutes(
  app: FastifyInstance,
  assistant: AssistantService,
  options: RegisterAssistantRoutesOptions = {}
) {
  let petMutationSeq = 0;
  let slimStateCache: { cacheKey: string; serialized: string; etag: string } | undefined;
  app.get('/api/assistant/main', async () => ({
    sessionId: assistant.mainSessionId ?? null,
    session: (await assistant.getMainSession()) ?? null
  }));

  app.put<{ Body: { sessionId?: string; agentId?: string; cwd?: string; model?: string; reasoningEffort?: string; name?: string; from?: string } }>('/api/assistant/main', async request => {
    const body = request.body ?? {};
    if (body.from && assistant.mainSessionId && body.from !== assistant.mainSessionId) {
      throw new RuntimeError('FORBIDDEN', '只有主会话能更换主会话', 403);
    }
    if (body.sessionId?.trim()) {
      const session = await assistant.setMainSession(body.sessionId.trim());
      const companion = body.name?.trim() ? await assistant.renameCompanion(body.name) : await assistant.getCompanion();
      return { session: (await assistant.getMainSession()) ?? session, companion: companion ?? null };
    }
    if (body.agentId?.trim()) {
      const session = await assistant.createMainSession({
        agentId: body.agentId.trim(),
        ...(body.cwd?.trim() ? { cwd: body.cwd.trim() } : {}),
        ...(body.model?.trim() ? { model: body.model.trim() } : {}),
        ...(body.reasoningEffort?.trim() ? { reasoningEffort: body.reasoningEffort.trim() } : {}),
        ...(body.name?.trim() ? { name: body.name } : {})
      });
      return { session, companion: (await assistant.getCompanion()) ?? null };
    }
    throw bad('sessionId 或 agentId 必填');
  });

  // 旧版本允许直接归档主会话，导致指针停在只读会话上。网页和 CLI 都用这条恢复。
  app.post<{ Body: { sessionId?: string } }>('/api/assistant/main/restore', async request => {
    const sessionId = request.body?.sessionId?.trim() || undefined;
    return assistant.restoreMainSession(sessionId);
  });

  // 给小猫改名：同时改主会话标题，下一轮快照把新名字告诉主会话。
  app.put<{ Body: { name?: string; from?: string } }>('/api/assistant/companion', async request => {
    assertMain(assistant, request.body?.from);
    if (!request.body?.name?.trim()) throw bad('name 必填');
    return { companion: await assistant.renameCompanion(request.body.name) };
  });

  app.delete<{ Body: { from?: string } }>('/api/assistant/main', async request => {
    if (request.body?.from && assistant.mainSessionId && request.body.from !== assistant.mainSessionId) {
      throw new RuntimeError('FORBIDDEN', '只有主会话能清除主会话', 403);
    }
    await assistant.clearMainSession();
    return { ok: true };
  });

  app.get<{ Querystring: { view?: string } }>('/api/assistant/state', async (request, reply) => {
    const slim = request.query?.view === 'slim';
    if (slim) {
      const sessionsVersion = options.getSessionsVersion?.();
      const assistantVersion = typeof assistant.stateVersion === 'function' ? assistant.stateVersion() : undefined;
      const nowMs = Date.now();
      const lifecycleBucket = Math.floor(nowMs / 30_000);
      const cacheKey = sessionsVersion !== undefined && assistantVersion !== undefined
        ? `${assistantVersion}|${sessionsVersion}|${petMutationSeq}|${lifecycleBucket}`
        : undefined;
      if (cacheKey && slimStateCache && slimStateCache.cacheKey === cacheKey) {
        return sendCachedJson(request, reply, slimStateCache.serialized, slimStateCache.etag);
      }
      // 按分钟量化 waitingForMs，避免每 2.5s 毫秒级跳动击穿 ETag/304（前端 companion-model 优先按 waitingSince 本地计时）。
      const minuteNowMs = Math.floor(nowMs / 60_000) * 60_000;
      const [rawMainSession, companion, pet, brandLogo, lifecycle] = await Promise.all([
        assistant.getMainSession(),
        assistant.getCompanion(),
        assistant.getCompanionPet(),
        assistant.getBrandLogoPet(),
        assistant.lifecycle.light()
      ]);
      const mainSessionId = assistant.mainSessionId ?? null;
      const mainSession = rawMainSession && typeof rawMainSession.systemPrompt === 'string' && rawMainSession.systemPrompt.length > SLIM_MAIN_SYSTEM_PROMPT_LIMIT
        ? { ...rawMainSession, systemPrompt: rawMainSession.systemPrompt.slice(0, SLIM_MAIN_SYSTEM_PROMPT_PREVIEW), systemPromptTruncated: true }
        : (rawMainSession ?? null);
      const ancestorSet = new Set<string>(lifecycle.ancestorSessionIds ?? []);
      const allTasks = assistant.listTasks(minuteNowMs);
      const activeTasks: Array<ReturnType<AssistantService['listTasks']>[number] & { notesTruncated?: boolean }> = [];
      let archivedTaskCount = 0;
      const archivedSessionIdSet = new Set<string>();
      for (const task of allTasks) {
        if (task.archivedAt) {
          const belongsToMain = Boolean(mainSessionId)
            && (!task.ownerSessionId || task.ownerSessionId === mainSessionId || ancestorSet.has(task.ownerSessionId));
          if (belongsToMain) {
            archivedTaskCount += 1;
            if (task.sessionId) archivedSessionIdSet.add(task.sessionId);
          }
          continue;
        }
        if (task.notes.length > SLIM_TASK_NOTES_LIMIT) {
          activeTasks.push({ ...task, notes: task.notes.slice(0, SLIM_TASK_NOTES_LIMIT), notesTruncated: true });
        } else {
          activeTasks.push(task);
        }
      }
      const pendingDrafts = assistant.listDrafts().filter(draft => draft.state === 'pending');
      const payload = {
        mainSessionId,
        mainSession,
        companion: companion ?? null,
        pet,
        brandLogo,
        tasks: activeTasks,
        archivedTaskCount,
        archivedTaskSessionIds: [...archivedSessionIdSet],
        watches: [],
        drafts: pendingDrafts,
        lifecycle
      };
      const serialized = JSON.stringify(payload);
      const etag = computeWeakEtag(serialized);
      if (cacheKey) {
        slimStateCache = { cacheKey, serialized, etag };
      }
      return sendCachedJson(request, reply, serialized, etag);
    }

    const payload = {
      mainSessionId: assistant.mainSessionId ?? null,
      mainSession: (await assistant.getMainSession()) ?? null,
      companion: (await assistant.getCompanion()) ?? null,
      pet: await assistant.getCompanionPet(),
      brandLogo: await assistant.getBrandLogoPet(),
      tasks: assistant.listTasks(),
      watches: assistant.listWatches(),
      drafts: assistant.listDrafts(),
      // 小猫的代数、阶段、交接提议、进行中的整理：网页不用再多轮询一个接口。
      lifecycle: await assistant.lifecycle.light()
    };
    const serialized = JSON.stringify(payload);
    const etag = computeWeakEtag(serialized);
    return sendCachedJson(request, reply, serialized, etag);
  });

  // 侧边任务模型路由策略（Issue #69 / #126）：GET 附带实时注入预览、每路由额度/熔断状态与健康告警，PUT/DELETE 立即触发下一轮热注入。
  app.get<{ Querystring: { refresh?: string } }>('/api/assistant/routing-policy', async request => {
    const refresh = request.query?.refresh === '1' || request.query?.refresh === 'true';
    return assistant.getRoutingPolicy({ refresh });
  });
  app.put('/api/assistant/routing-policy', async request => assistant.saveRoutingPolicy(request.body));
  app.delete('/api/assistant/routing-policy', async () => assistant.resetRoutingPolicy());
  app.post<{ Body: { agentId?: string; model?: string } }>('/api/assistant/routing-policy/breaker/reset', async request => {
    const body = request.body ?? {};
    return assistant.resetRoutingBreakers({
      ...(body.agentId?.trim() ? { agentId: body.agentId.trim() } : {}),
      ...(body.model?.trim() ? { model: body.model.trim() } : {})
    });
  });

  // 侧边任务默认目录与目录路由策略（Issue #74）：解耦主会话 cwd，GET 附带有效默认目录、预览与目录健康告警，PUT/DELETE 热生效。
  app.get('/api/assistant/cwd-policy', async () => assistant.getCwdPolicy());
  app.put('/api/assistant/cwd-policy', async request => assistant.saveCwdPolicy(request.body));
  app.delete('/api/assistant/cwd-policy', async () => assistant.resetCwdPolicy());

  // 主会话形象：内置小猫 + Codex Pets ZIP 导入。素材存本地目录，DB 只存选中 id。
  app.get('/api/assistant/companion/pets', async () => assistant.listCompanionPets());

  app.post('/api/assistant/companion/pets', async (request, reply) => {
    const buffer = request.body;
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new RuntimeError('INVALID_PET_PACKAGE', '请以二进制 ZIP 方式上传宠物包', 400);
    }
    const headerName = request.headers['x-upload-filename'];
    const rawName = Array.isArray(headerName) ? headerName[0] : headerName;
    let originalFilename: string | undefined;
    try { originalFilename = rawName ? decodeURIComponent(rawName) : undefined; } catch { originalFilename = rawName; }
    try {
      const result = await assistant.importCompanionPet(buffer, originalFilename);
      petMutationSeq += 1;
      slimStateCache = undefined;
      return reply.code(201).send(result);
    } catch (error) {
      throw badPet(error);
    }
  });

  app.put<{ Body: { id?: string | null } }>('/api/assistant/companion/pets/active', async request => {
    try {
      const result = await assistant.activateCompanionPet(request.body?.id ?? null);
      petMutationSeq += 1;
      slimStateCache = undefined;
      return result;
    } catch (error) {
      throw badPet(error);
    }
  });

  app.put<{ Body: { mode?: string | null; id?: string | null } }>('/api/assistant/companion/pets/brand-logo', async request => {
    try {
      const result = await assistant.setBrandLogoPet({
        mode: request.body?.mode ?? null,
        id: request.body?.id ?? null
      });
      petMutationSeq += 1;
      slimStateCache = undefined;
      return result;
    } catch (error) {
      throw badPet(error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/assistant/companion/pets/:id', async request => {
    if (request.params.id === 'builtin') throw bad('内置小猫不能删除');
    try {
      const result = await assistant.removeCompanionPet(request.params.id);
      petMutationSeq += 1;
      slimStateCache = undefined;
      return result;
    } catch (error) {
      throw badPet(error);
    }
  });

  for (const kind of ['spritesheet', 'preview'] as const) {
    app.get<{ Params: { id: string } }>(`/api/assistant/companion/pets/:id/${kind}`, async (request, reply) => {
      const asset = await assistant.companionPetAsset(request.params.id, kind);
      if (!asset) throw new RuntimeError('PET_ASSET_NOT_FOUND', '这个形象没有对应的素材', 404);
      return reply
        .header('Content-Type', asset.mime)
        .header('Cache-Control', 'public, max-age=31536000, immutable')
        .header('X-Content-Type-Options', 'nosniff')
        .send(asset.data);
    });
  }

  app.get<{ Querystring: { ownerSessionId?: string } }>('/api/assistant/tasks', async request => {
    const owner = request.query?.ownerSessionId?.trim();
    return { tasks: owner ? assistant.listTasksByOwner(owner) : assistant.listTasks() };
  });

  app.get<{ Params: { id: string } }>('/api/assistant/tasks/:id', async (request, reply) => {
    const task = assistant.getTask(request.params.id);
    if (!task) return reply.code(404).send({ error: { code: 'TASK_NOT_FOUND', message: '事项不存在' } });
    const pendingInteraction = await assistant.getPendingTaskInteraction(task.id).catch(() => undefined);
    const successor = task.supersededBy?.kind === 'task' && task.supersededBy.id
      ? assistant.getTask(task.supersededBy.id)
      : undefined;
    return {
      task,
      reviews: assistant.listReviews(task.id),
      ...(pendingInteraction ? { pendingInteraction } : {}),
      ...(successor ? {
        supersededByTask: {
          id: successor.id,
          title: successor.title,
          ...(successor.stageTitle ? { stageTitle: successor.stageTitle } : {}),
          state: successor.state,
          ...(successor.sessionId ? { sessionId: successor.sessionId } : {})
        }
      } : {})
    };
  });

  app.patch<{ Params: { id: string }; Body: { title?: string; stageTitle?: string | null; from?: string } }>('/api/assistant/tasks/:id', async request => {
    assistant.assertTaskOwnership(request.params.id, request.body?.from);
    const body = request.body ?? {};
    return {
      task: assistant.updateTask(request.params.id, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.stageTitle !== undefined ? { stageTitle: body.stageTitle } : {})
      })
    };
  });

  app.post<{ Body: TaskBody & { from?: string } }>('/api/assistant/tasks', async (request, reply) => {
    const { ownerId } = await assistant.resolveDispatchOwner(request.body?.from);
    await assistant.lifecycle.assertNoSystemRound(request.body?.from, request.body?.plan === true ? '记计划卡' : '派活');
    const body = request.body ?? {};
    const title = body.title?.trim();
    if (!title) throw bad('title 必填');
    const doneWhen = (body.doneWhen ?? []).map(item => item.trim()).filter(Boolean);
    if (!doneWhen.length) throw bad('至少写一条验收标准');
    const targetNode = (body.nodeId ?? body.node)?.trim();
    const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim().slice(0, 200)
      : undefined;
    const input = {
      title,
      ...(body.notes?.trim() ? { notes: body.notes.trim() } : {}),
      doneWhen,
      ...(body.expectMinutes === undefined ? {} : { expectMinutes: body.expectMinutes }),
      ...(body.profileId?.trim() ? { profileId: body.profileId.trim() } : {}),
      ...(body.agentId?.trim() ? { agentId: body.agentId.trim() } : {}),
      ...(body.cwd?.trim() ? { cwd: body.cwd.trim() } : {}),
      ...(body.inheritCwd === true ? { inheritCwd: true } : {}),
      ...(body.model?.trim() ? { model: body.model.trim() } : {}),
      ...(body.reasoningEffort?.trim() ? { reasoningEffort: body.reasoningEffort.trim() } : {}),
      ...(targetNode ? { nodeId: targetNode } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ownerSessionId: ownerId
    };
    if (body.plan === true) {
      const task = assistant.planTask(input);
      const mismatch = !task.nodeId && task.cwd
        ? await assistant.inspectTaskCwdMismatch({ title: task.title, notes: task.notes, cwd: task.cwd })
        : undefined;
      return { task, ...(mismatch ? { warnings: [mismatch] } : {}) };
    }
    const disconnect = attachClientDisconnectAbort(reply);
    try {
      const task = await assistant.startTask(input, { signal: disconnect.signal });
      const mismatch = !task.nodeId
        ? await assistant.inspectTaskCwdMismatch({ title: task.title, notes: task.notes, cwd: task.cwd })
        : undefined;
      return { task, ...(mismatch ? { warnings: [mismatch] } : {}) };
    } finally {
      disconnect.cleanup();
    }
  });

  app.post<{ Body: { sessionId?: string; title?: string; notes?: string; doneWhen?: string[]; expectMinutes?: number; reopen?: boolean; from?: string } }>('/api/assistant/tasks/adopt', async request => {
    assertMain(assistant, request.body?.from);
    await assistant.lifecycle.assertNoSystemRound(request.body?.from, '接管普通会话');
    const body = request.body ?? {};
    const sessionId = body.sessionId?.trim();
    if (!sessionId) throw bad('sessionId 必填');
    if (body.expectMinutes !== undefined && (!Number.isFinite(body.expectMinutes) || body.expectMinutes <= 0)) {
      throw bad('expectMinutes 必须是大于 0 的数字');
    }
    const doneWhen = Array.isArray(body.doneWhen)
      ? body.doneWhen.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean)
      : undefined;
    return await assistant.adoptSession({
      sessionId,
      ...(body.title?.trim() ? { title: body.title.trim() } : {}),
      ...(body.notes?.trim() ? { notes: body.notes.trim() } : {}),
      ...(doneWhen ? { doneWhen } : {}),
      ...(body.expectMinutes === undefined ? {} : { expectMinutes: body.expectMinutes }),
      ...(body.reopen === true ? { reopen: true } : {}),
      ...(body.from?.trim() ? { from: body.from.trim() } : {})
    });
  });

  app.post<{ Params: { id: string }; Body: { stageTitle?: string | null; stage?: string | null; notes?: string; from?: string } }>('/api/assistant/tasks/:id/reopen', async request => {
    assistant.assertTaskOwnership(request.params.id, request.body?.from);
    await assistant.lifecycle.assertNoSystemRound(request.body?.from, '重开事项');
    const body = request.body ?? {};
    const stageTitle = body.stageTitle !== undefined ? body.stageTitle : body.stage;
    return await assistant.reopenTask(request.params.id, {
      ...(stageTitle !== undefined ? { stageTitle } : {}),
      ...(body.notes?.trim() ? { notes: body.notes.trim() } : {}),
      ...(body.from?.trim() ? { from: body.from.trim() } : {})
    });
  });

  app.post<{ Params: { id: string }; Body: { from?: string } }>('/api/assistant/tasks/:id/release', async request => {
    assistant.assertTaskOwnership(request.params.id, request.body?.from);
    await assistant.lifecycle.assertNoSystemRound(request.body?.from, '解除会话接管');
    return await assistant.releaseTask(request.params.id);
  });

  app.post<{ Params: { id: string }; Body: { from?: string; profileId?: string; agentId?: string; cwd?: string; inheritCwd?: boolean; model?: string; reasoningEffort?: string; nodeId?: string; node?: string; idempotencyKey?: string } }>('/api/assistant/tasks/:id/start', async (request, reply) => {
    assistant.assertTaskOwnership(request.params.id, request.body?.from);
    await assistant.lifecycle.assertNoSystemRound(request.body?.from, '让计划卡开工');
    const body = request.body ?? {};
    const targetNode = (body.nodeId ?? body.node)?.trim();
    const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim().slice(0, 200)
      : undefined;
    const disconnect = attachClientDisconnectAbort(reply);
    try {
      const task = await assistant.startPlannedTask(request.params.id, {
        ...(body.profileId?.trim() ? { profileId: body.profileId.trim() } : {}),
        ...(body.agentId?.trim() ? { agentId: body.agentId.trim() } : {}),
        ...(body.cwd?.trim() ? { cwd: body.cwd.trim() } : {}),
        ...(body.inheritCwd === true ? { inheritCwd: true } : {}),
        ...(body.model?.trim() ? { model: body.model.trim() } : {}),
        ...(body.reasoningEffort?.trim() ? { reasoningEffort: body.reasoningEffort.trim() } : {}),
        ...(targetNode ? { nodeId: targetNode } : {}),
        ...(body.from?.trim() ? { from: body.from.trim() } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {})
      }, { signal: disconnect.signal });
      const mismatch = !task.nodeId
        ? await assistant.inspectTaskCwdMismatch({ title: task.title, notes: task.notes, cwd: task.cwd })
        : undefined;
      return { task, ...(mismatch ? { warnings: [mismatch] } : {}) };
    } finally {
      disconnect.cleanup();
    }
  });

  app.post<{ Params: { id: string }; Body: { verdict?: string; checks?: TaskCheck[]; note?: string; from?: string } & ClosureSupersessionInput }>('/api/assistant/tasks/:id/review', async request => {
    assistant.assertTaskOwnership(request.params.id, request.body?.from);
    const verdict = request.body?.verdict;
    if (verdict !== 'accepted' && verdict !== 'rework' && verdict !== 'needs_user' && verdict !== 'cancelled') {
      throw bad('verdict 必须是 accepted / rework / needs_user / cancelled');
    }
    const closure: ClosureSupersessionInput = {
      ...(request.body?.supersededBy !== undefined ? { supersededBy: request.body.supersededBy } : {}),
      ...(request.body?.supersededByTaskId !== undefined ? { supersededByTaskId: request.body.supersededByTaskId } : {}),
      ...(request.body?.externalRef !== undefined ? { externalRef: request.body.externalRef } : {})
    };
    return { task: await assistant.reviewTask(request.params.id, verdict, request.body?.checks ?? [], request.body?.note, closure) };
  });

  app.post<{ Params: { id: string }; Body: { text?: string; mode?: string; stageTitle?: string | null; stage?: string | null; from?: string } }>('/api/assistant/tasks/:id/append', async request => {
    assistant.assertTaskOwnership(request.params.id, request.body?.from);
    const text = request.body?.text?.trim();
    if (!text) throw bad('text 必填');
    const mode = request.body?.mode ?? 'queue';
    if (mode !== 'queue' && mode !== 'interrupt') throw bad('mode 必须是 queue / interrupt');
    const stageTitle = request.body?.stageTitle !== undefined ? request.body.stageTitle : request.body?.stage;
    return {
      task: await assistant.appendTask(request.params.id, text, mode, {
        ...(stageTitle !== undefined ? { stageTitle } : {}),
        ...(request.body?.from ? { from: request.body.from } : {})
      })
    };
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/api/assistant/tasks/:id/answer', async (request, reply) => {
    const parsed = answerTaskBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw bad(`代答参数不合法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'body'} ${issue.message}`).join('；')}`);
    }
    const ownedTask = assistant.assertTaskOwnership(request.params.id, parsed.data.from);
    const responderSessionId = parsed.data.from ?? assistant.effectiveOwnerSessionId(ownedTask);
    const result = await assistant.answerTaskInteraction(request.params.id, {
      widgetId: parsed.data.widgetId ?? parsed.data.instanceId,
      pluginId: parsed.data.pluginId,
      title: parsed.data.title,
      answers: parsed.data.answers,
      quickAnswers: parsed.data.quickAnswers,
      otherText: parsed.data.otherText,
      decision: parsed.data.decision,
      decisionLabel: parsed.data.decisionLabel,
      risk: parsed.data.risk,
      comment: parsed.data.comment,
      actionValue: parsed.data.actionValue,
      actionLabel: parsed.data.actionLabel,
      fields: parsed.data.fields,
      note: parsed.data.note,
      responderName: parsed.data.responderName,
      responderSessionId,
      mode: parsed.data.mode
    });
    if (result.status === 'already_submitted') {
      return reply.code(409).send({
        error: {
          code: 'OUTPUT_PLUGIN_ALREADY_SUBMITTED',
          message: '该交互卡片已完成响应，无需重复代答'
        },
        alreadySubmitted: true,
        alreadyAnswered: true,
        pluginId: result.pluginId,
        instanceId: result.instanceId,
        existing: result.existing,
        task: result.task
      });
    }
    return reply.code(202).send({
      accepted: true,
      pluginId: result.pluginId,
      instanceId: result.instanceId,
      payload: result.payload,
      task: result.task,
      dispatchedTask: result.dispatchedTask
    });
  });

  app.post<{ Params: { id: string }; Body: { reason?: string; from?: string } & ClosureSupersessionInput }>('/api/assistant/tasks/:id/cancel', async request => {
    assistant.assertTaskOwnership(request.params.id, request.body?.from);
    const closure: ClosureSupersessionInput = {
      ...(request.body?.supersededBy !== undefined ? { supersededBy: request.body.supersededBy } : {}),
      ...(request.body?.supersededByTaskId !== undefined ? { supersededByTaskId: request.body.supersededByTaskId } : {}),
      ...(request.body?.externalRef !== undefined ? { externalRef: request.body.externalRef } : {})
    };
    return { task: await assistant.cancelTask(request.params.id, request.body?.reason, closure) };
  });

  app.post<{ Body: { from?: string; kind?: string; text?: string; evidence?: string } }>('/api/assistant/report', async request => {
    const from = request.body?.from;
    if (!from) throw bad('from 必填（侧边会话 ID）');
    const kind = request.body?.kind;
    if (kind !== 'done' && kind !== 'question' && kind !== 'blocked') throw bad('kind 必须是 done / question / blocked');
    const text = request.body?.text?.trim();
    if (!text) throw bad('text 必填');
    return { task: await assistant.reportTask(from, kind, text, request.body?.evidence) };
  });

  app.get<{ Querystring: { ownerSessionId?: string } }>('/api/assistant/watches', async request => {
    const owner = request.query?.ownerSessionId?.trim();
    const watches = assistant.listWatches();
    return { watches: owner ? watches.filter(watch => watch.ownerSessionId === owner) : watches };
  });

  app.post<{ Body: {
    name?: string; command?: string; cwd?: string; every?: string; timeout?: string;
    mode?: 'once' | 'repeat'; cooldown?: string; expires?: string; from?: string;
  } }>('/api/assistant/watches', async request => {
    const { ownerId } = await assistant.resolveDispatchOwner(request.body?.from);
    await assistant.lifecycle.assertNoSystemRound(request.body?.from, '加 watch');
    const body = request.body ?? {};
    const name = body.name?.trim();
    const command = body.command?.trim();
    if (!name) throw bad('name 必填');
    if (!command) throw bad('command 必填');
    return { watch: assistant.addWatch({
      ownerSessionId: ownerId, name, command,
      ...(body.cwd?.trim() ? { cwd: body.cwd.trim() } : {}),
      every: body.every?.trim() || '60s',
      ...(body.timeout ? { timeout: body.timeout } : {}),
      ...(body.mode ? { mode: body.mode } : {}),
      ...(body.cooldown ? { cooldown: body.cooldown } : {}),
      ...(body.expires ? { expires: body.expires } : {})
    }) };
  });

  app.post<{ Params: { id: string }; Body: { from?: string } }>('/api/assistant/watches/:id/pause', async request => {
    assistant.assertWatchOwnership(request.params.id, request.body?.from);
    return { watch: assistant.pauseWatch(request.params.id) };
  });
  app.post<{ Params: { id: string }; Body: { from?: string } }>('/api/assistant/watches/:id/resume', async request => {
    assistant.assertWatchOwnership(request.params.id, request.body?.from);
    return { watch: assistant.resumeWatch(request.params.id) };
  });
  app.post<{ Params: { id: string }; Body: { from?: string } }>('/api/assistant/watches/:id/run', async request => {
    assistant.assertWatchOwnership(request.params.id, request.body?.from);
    return { watch: await assistant.runWatchNow(request.params.id) };
  });
  app.delete<{ Params: { id: string }; Body: { from?: string } }>('/api/assistant/watches/:id', async request => {
    assistant.assertWatchOwnership(request.params.id, request.body?.from);
    return assistant.removeWatch(request.params.id);
  });

  app.get('/api/assistant/drafts', async () => ({ drafts: assistant.listDrafts() }));

  app.post<{ Body: { channel?: DraftRecord['channel']; target?: string; body?: string; payload?: Record<string, unknown>; taskId?: string; from?: string } }>('/api/assistant/drafts', async request => {
    const callerId = await assistant.resolveOrchestratorOrOwnerCaller(request.body?.from);
    const body = request.body ?? {};
    if (body.channel !== 'github_comment' && body.channel !== 'lark_reply') throw bad('channel 必须是 github_comment 或 lark_reply');
    if (!body.target?.trim()) throw bad('target 必填');
    if (!body.body?.trim()) throw bad('body 必填');
    return { draft: assistant.createDraft({
      channel: body.channel, target: body.target.trim(), body: body.body,
      ...(body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) ? { payload: body.payload } : {}),
      ...(body.taskId ? { taskId: body.taskId } : {}),
      ...(callerId ? { createdBy: callerId } : {})
    }) };
  });

  app.post<{ Params: { id: string }; Body: { from?: string } }>('/api/assistant/drafts/:id/send', async request => {
    await assistant.resolveOrchestratorOrOwnerCaller(request.body?.from);
    return { draft: await assistant.sendDraft(request.params.id) };
  });
  app.post<{ Params: { id: string }; Body: { from?: string } }>('/api/assistant/drafts/:id/discard', async request => {
    await assistant.resolveOrchestratorOrOwnerCaller(request.body?.from);
    return { draft: assistant.discardDraft(request.params.id) };
  });

  app.post<{ Body: { text?: string; ask?: boolean; urgent?: boolean; from?: string } }>('/api/assistant/notify', async request => {
    const callerId = await assistant.resolveOrchestratorOrOwnerCaller(request.body?.from);
    // 系统轮次（整理 / 交接说明）不打扰用户；真要紧的 --urgent 仍放行。
    if (request.body?.urgent !== true) await assistant.lifecycle.assertNoSystemRound(request.body?.from, '发通知');
    const text = request.body?.text?.trim();
    if (!text) throw bad('text 必填');
    return await assistant.notify({
      text,
      ask: request.body?.ask === true,
      urgent: request.body?.urgent === true,
      ...(callerId ? { sessionId: callerId } : {})
    });
  });

  // 给测试和脚本用：立刻跑一轮扫描，不必等 30 秒。
  app.post('/api/assistant/scan', async () => { await assistant.scan(); return { ok: true }; });

  registerLifecycleRoutes(app, assistant);
}
