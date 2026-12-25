import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import {
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  ASK_USER_QUESTION_CONFIG_KEY,
  ASK_USER_QUESTION_XML_TAG,
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  BUILTIN_GEN_UI_PLUGIN_ID,
  BUILTIN_RICH_BLOCKS_PLUGIN_ID,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  CONFIRM_ACTION_XML_TAG,
  declarativePluginInteractionOrigin,
  isAskUserQuestionSkipped,
  parseAskUserQuestionAnswer,
  parseConfirmActionInteraction,
  parseDeclarativeInteraction,
  RuntimeError,
  type AskUserQuestionAnswerPayload,
  type ChannelMapping,
  type ChannelMappingRepository,
  type ConfigRepository,
  type DeclarativeOutputPluginManifest,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { AskUserQuestionService, registerAskUserQuestionRoutes } from '../ask-user-question.js';
import { findPendingSessionInteraction } from '../assistant/pending-interaction.js';
import { buildApp } from '../app.js';
import { sessionTokenAllows } from '../web-access.js';
import { OutputPluginService, registerOutputPluginRoutes } from './service.js';

function createMemoryConfig(): ConfigRepository {
  const store = new Map<string, string>();
  return {
    get: async key => store.get(key),
    set: async (key, value) => { store.set(key, value); }
  };
}

function createMemoryChannelMappings(): ChannelMappingRepository {
  const rows = new Map<string, ChannelMapping>();
  return {
    get: async (channel, externalId) => rows.get(`${channel}:${externalId}`),
    list: async channel => [...rows.values()].filter(row => row.channel === channel),
    save: async mapping => { rows.set(`${mapping.channel}:${mapping.externalId}`, mapping); }
  };
}

const makeSession = (overrides: Partial<Session> = {}): Session => ({
  id: 'ses_1',
  agentId: 'codex',
  state: 'completed',
  cwd: '/tmp',
  runId: 'run_1',
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
  ...overrides
});

const approvalManifest: DeclarativeOutputPluginManifest = {
  id: 'local:deploy-approval',
  name: '发布审批卡',
  description: '生产发布前一键确认或驳回。',
  icon: 'shield-check',
  tagName: 'agentdock-deploy-approval',
  version: '1.2.0',
  defaultEnabled: false,
  kind: 'action-card',
  card: {
    accentTone: 'amber',
    headerTitle: '生产发布确认',
    allowNote: true,
    actions: [
      { value: 'approve', label: '确认发布', style: 'primary' },
      { value: 'cancel', label: '取消', style: 'danger' }
    ]
  }
};

describe('OutputPluginService & local declarative plugin loader', () => {
  it('loads local declarative JSON plugins, reports malformed manifests cleanly, and supports hot reload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-outp-local-'));
    try {
      writeFileSync(join(dir, 'deploy-approval.json'), JSON.stringify(approvalManifest, null, 2));
      writeFileSync(join(dir, 'broken.json'), '{ not valid json');
      writeFileSync(join(dir, 'bad-tag.json'), JSON.stringify({
        ...approvalManifest,
        id: 'local:bad-tag',
        tagName: 'div'
      }));

      const config = createMemoryConfig();
      const service = new OutputPluginService({ config, localPluginsDir: dir });

      const catalog = await service.catalog();
      expect(catalog.localDir).toBe(dir);
      expect(catalog.localDirExists).toBe(true);
      expect(catalog.plugins.map(p => p.id)).toEqual([
        BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
        BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
        BUILTIN_GEN_UI_PLUGIN_ID,
        BUILTIN_RICH_BLOCKS_PLUGIN_ID,
        'local:deploy-approval'
      ]);
      expect(catalog.plugins.find(p => p.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID)?.globalEnabled).toBe(true);
      expect(catalog.plugins.find(p => p.id === BUILTIN_CONFIRM_ACTION_PLUGIN_ID)?.globalEnabled).toBe(true);
      expect(catalog.plugins.find(p => p.id === BUILTIN_GEN_UI_PLUGIN_ID)?.globalEnabled).toBe(false);
      expect(catalog.plugins.find(p => p.id === BUILTIN_RICH_BLOCKS_PLUGIN_ID)?.globalEnabled).toBe(false);
      expect(catalog.plugins.find(p => p.id === 'local:deploy-approval')?.globalEnabled).toBe(false);
      expect(catalog.warnings).toHaveLength(2);
      expect(catalog.warnings.some(w => w.file === 'broken.json')).toBe(true);
      expect(catalog.warnings.some(w => w.file === 'bad-tag.json')).toBe(true);

      // 热重载：添加新 info-card 并修复坏文件
      writeFileSync(join(dir, 'release-info.json'), JSON.stringify({
        id: 'local:release-info',
        name: '产物摘要卡',
        description: '展示构建产物摘要',
        icon: 'file-text',
        tagName: 'agentdock-release-info',
        version: '1.0.0',
        defaultEnabled: true,
        kind: 'info-card'
      }));
      rmSync(join(dir, 'broken.json'));
      rmSync(join(dir, 'bad-tag.json'));

      const reloaded = await service.reloadAndCatalog();
      expect(reloaded.warnings).toEqual([]);
      expect(reloaded.plugins.map(p => p.id)).toEqual([
        BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
        BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
        BUILTIN_GEN_UI_PLUGIN_ID,
        BUILTIN_RICH_BLOCKS_PLUGIN_ID,
        'local:deploy-approval',
        'local:release-info'
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates legacy ask_user_question.config and keeps legacy + unified APIs strictly in sync', async () => {
    const config = createMemoryConfig();
    await config.set(ASK_USER_QUESTION_CONFIG_KEY, JSON.stringify({ askUserQuestionXmlEnabled: false }));

    const outputPlugins = new OutputPluginService({ config, disableLocalPlugins: true });
    const askFacade = new AskUserQuestionService({ config, outputPlugins });

    // 启动即无缝继承旧库 askUserQuestionXmlEnabled=false
    const initialCatalog = await outputPlugins.catalog();
    expect(initialCatalog.configured).toBe(true);
    expect(initialCatalog.config.plugins[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]).toBe(false);
    expect(await askFacade.isEnabled()).toBe(false);

    // 通过统一插件接口开启后，旧 AskUserQuestion 接口同步感知
    await outputPlugins.saveGlobalConfig({ plugins: { 'ask-user-question': true } });
    expect(await askFacade.isEnabled()).toBe(true);
    expect((await askFacade.state()).config.askUserQuestionXmlEnabled).toBe(true);

    // 通过旧 AskUserQuestion 接口关闭后，统一插件接口同样同步感知
    await askFacade.save({ askUserQuestionXmlEnabled: false });
    const afterLegacy = await outputPlugins.catalog();
    expect(afterLegacy.config.plugins[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]).toBe(false);
  });

  it('injects prompts strictly on-demand per enabled plugin and sends one-shot disabled notice when turned off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-outp-prompt-'));
    try {
      writeFileSync(join(dir, 'deploy-approval.json'), JSON.stringify(approvalManifest, null, 2));
      const config = createMemoryConfig();
      const service = new OutputPluginService({ config, localPluginsDir: dir });

      // 默认启用内置 ask-user-question 与 confirm-action；local:deploy-approval 默认关闭不消耗 Token
      const session = makeSession({ id: 'ses_prompt_1' });
      const turn1 = await service.promptForSession(session, '帮我部署');
      expect(turn1).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
      expect(turn1).toContain(`<${CONFIRM_ACTION_XML_TAG}`);
      expect(turn1).not.toContain('<agentdock-deploy-approval');

      // 次轮已注入过不再重复
      expect(await service.promptForSession(session, '继续')).toBe('继续');

      // 会话级开启 local:deploy-approval，同时关闭 builtin:ask-user-question
      const toggledSession = makeSession({
        id: 'ses_prompt_1',
        outputPlugins: {
          [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false,
          'local:deploy-approval': true
        }
      });
      const turn3 = await service.promptForSession(toggledSession, '准备发布');
      expect(turn3).toContain('用户询问卡片协议已关闭');
      expect(turn3).toContain('<agentdock-deploy-approval');
      expect(turn3.endsWith('准备发布')).toBe(true);

      // 再次关闭 local:deploy-approval，下发一次停用提醒后恢复裸 prompt
      const turn4 = await service.promptForSession(
        makeSession({
          id: 'ses_prompt_1',
          outputPlugins: {
            [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false,
            'local:deploy-approval': false
          }
        }),
        '取消发布'
      );
      expect(turn4).toContain('交互插件「发布审批卡」已关闭');
      expect(await service.promptForSession(
        makeSession({
          id: 'ses_prompt_1',
          outputPlugins: {
            [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false,
            'local:deploy-approval': false
          }
        }),
        '下一轮'
      )).toBe('下一轮');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles HTTP routes, idempotent declarative interaction submission, session token rules, and session outputPlugins config PATCH', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-outp-http-'));
    try {
      writeFileSync(join(dir, 'deploy-approval.json'), JSON.stringify(approvalManifest, null, 2));
      const config = createMemoryConfig();
      const channelMappings = createMemoryChannelMappings();
      const tasks: TaskRecord[] = [];
      const baseSession = makeSession({ id: 'ses_1' });
      const runtime: any = {
        getSession: vi.fn(async (id: string) => (id === 'ses_1' ? baseSession : undefined)),
        getTasks: vi.fn(async () => tasks),
        dispatch: vi.fn(async (sessionId: string, prompt: string, _mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string) => {
          const rec: TaskRecord = {
            id: `task_${tasks.length + 1}`,
            sessionId,
            prompt,
            sentPrompt: agentPrompt,
            status: 'queued',
            origin: origin ?? null,
            createdAt: '2026-11-27T00:01:00.000Z',
            updatedAt: '2026-11-27T00:01:00.000Z'
          };
          tasks.push(rec);
          return { ...rec, queuedAhead: 0 };
        }),
        start: vi.fn(async (input: Record<string, unknown>) => ({ ...baseSession, ...input })),
        setModel: vi.fn(async () => baseSession),
        setReasoningEffort: vi.fn(async () => baseSession),
        setOutputPlugins: vi.fn(async (_id: string, patch: Record<string, boolean | null>) => ({ ...baseSession, outputPlugins: patch })),
        setAskUserQuestionEnabled: vi.fn(async (_id: string, enabled: boolean | null) => ({ ...baseSession, askUserQuestionEnabled: enabled })),
        getSessionConfigOptions: vi.fn(() => undefined)
      };

      const outputPlugins = new OutputPluginService({ config, channelMappings, runtime, localPluginsDir: dir });
      const askUserQuestion = new AskUserQuestionService({ config, channelMappings, runtime, outputPlugins });
      const app = await buildApp(runtime, { outputPlugins, askUserQuestion });
      try {
        const listRes = await app.inject({ method: 'GET', url: '/api/output-plugins' });
        expect(listRes.statusCode).toBe(200);
        expect(listRes.json().plugins.map((p: any) => p.id)).toEqual([
          BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
          BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
          BUILTIN_GEN_UI_PLUGIN_ID,
          BUILTIN_RICH_BLOCKS_PLUGIN_ID,
          'local:deploy-approval'
        ]);
        expect(listRes.json().config.plugins[BUILTIN_GEN_UI_PLUGIN_ID]).toBe(false);
        expect(listRes.json().config.plugins[BUILTIN_RICH_BLOCKS_PLUGIN_ID]).toBe(false);

        // 非交互式内置插件（gen-ui / rich-blocks）调用 /interact 时应清晰返回 400，不触发审批/决策 dispatch
        const genUiInteractRes = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_1/output-plugins/gen-ui/interact',
          payload: { instanceId: 'gui_1' }
        });
        expect(genUiInteractRes.statusCode).toBe(400);

        // 非交互式内置插件（rich-blocks）调用 /interact 时应清晰返回 400，不触发 dispatch
        const richInteractRes = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_1/output-plugins/rich-blocks/interact',
          payload: { instanceId: 'rb_1' }
        });
        expect(richInteractRes.statusCode).toBe(400);
        expect(tasks).toHaveLength(0);

        // 内置插件 #2（confirm-action）支持短别名路由、补充意见与 409 幂等防重
        const confirmRes = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_1/output-plugins/confirm-action/interact',
          payload: {
            instanceId: 'confirm_prod_1',
            title: '生产发布确认',
            risk: 'high',
            decision: 'confirm',
            decisionLabel: '确认执行',
            comment: '先灰度 1 个节点'
          }
        });
        expect(confirmRes.statusCode).toBe(202);
        expect(confirmRes.json().pluginId).toBe(BUILTIN_CONFIRM_ACTION_PLUGIN_ID);
        expect(tasks).toHaveLength(1);
        expect(tasks[0]!.origin).toBe(CONFIRM_ACTION_INTERACTION_ORIGIN);
        expect(parseConfirmActionInteraction(tasks[0]!.prompt)).toMatchObject({
          actionId: 'confirm_prod_1',
          decision: 'confirm',
          comment: '先灰度 1 个节点'
        });
        const confirmDupRes = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_1/output-plugins/builtin%3Aconfirm-action/interact',
          payload: {
            instanceId: 'confirm_prod_1',
            decision: 'cancel',
            decisionLabel: '取消'
          }
        });
        expect(confirmDupRes.statusCode).toBe(409);
        expect(confirmDupRes.json().alreadySubmitted).toBe(true);
        expect(tasks).toHaveLength(1);

        const putRes = await app.inject({
          method: 'PUT',
          url: '/api/output-plugins/config',
          payload: { plugins: { 'local:deploy-approval': true } }
        });
        expect(putRes.statusCode).toBe(200);
        expect(putRes.json().config.plugins['local:deploy-approval']).toBe(true);

        // 声明式插件交互提交 + 幂等防重
        const interactRes = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_1/output-plugins/local%3Adeploy-approval/interact',
          payload: {
            instanceId: 'rel_100',
            title: '生产发布 v0.4.0',
            actionValue: 'approve',
            actionLabel: '确认发布',
            note: '先发灰度'
          }
        });
        expect(interactRes.statusCode).toBe(202);
        expect(interactRes.json().accepted).toBe(true);
        expect(tasks).toHaveLength(2);
        expect(tasks[1]!.origin).toBe(declarativePluginInteractionOrigin('local:deploy-approval'));
        expect(parseDeclarativeInteraction(tasks[1]!.prompt)?.actionValue).toBe('approve');

        const dupRes = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_1/output-plugins/local%3Adeploy-approval/interact',
          payload: {
            instanceId: 'rel_100',
            actionValue: 'cancel',
            actionLabel: '取消'
          }
        });
        expect(dupRes.statusCode).toBe(409);
        expect(dupRes.json().alreadySubmitted).toBe(true);
        expect(tasks).toHaveLength(2);

        // POST /api/sessions 与 PATCH /api/sessions/:id/config 支持 outputPlugins 且不触碰 setModel
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/sessions',
          payload: { agentId: 'codex', outputPlugins: { 'local:deploy-approval': true } }
        });
        expect(createRes.statusCode).toBe(200);
        expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({
          outputPlugins: { 'local:deploy-approval': true }
        }));

        const patchRes = await app.inject({
          method: 'PATCH',
          url: '/api/sessions/ses_1/config',
          payload: { outputPlugins: { 'local:deploy-approval': false, [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: null } }
        });
        expect(patchRes.statusCode).toBe(200);
        expect(runtime.setOutputPlugins).toHaveBeenCalledWith('ses_1', {
          'local:deploy-approval': false,
          [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: null
        });
        expect(runtime.setModel).not.toHaveBeenCalled();

        // 会话级 token 权限校验：允许读 /api/output-plugins 与本会话 interact，禁止改全局配置与 reload
        expect(sessionTokenAllows('GET', '/api/output-plugins', 'ses_1')).toBe(true);
        expect(sessionTokenAllows('PUT', '/api/output-plugins/config', 'ses_1')).toBe(false);
        expect(sessionTokenAllows('POST', '/api/output-plugins/reload', 'ses_1')).toBe(false);
        expect(sessionTokenAllows('POST', '/api/sessions/ses_1/output-plugins/local:deploy-approval/interact', 'ses_1')).toBe(true);
      } finally {
        await app.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps standalone registerOutputPluginRoutes and registerAskUserQuestionRoutes sharing the same OutputPluginService', async () => {
    const config = createMemoryConfig();
    const outputPlugins = new OutputPluginService({ config, disableLocalPlugins: true });
    const askFacade = new AskUserQuestionService({ config, outputPlugins });
    const app = Fastify();
    registerOutputPluginRoutes(app, outputPlugins);
    registerAskUserQuestionRoutes(app, askFacade);
    try {
      const r1 = await app.inject({
        method: 'PUT',
        url: '/api/output-plugins/config',
        payload: { plugins: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false } }
      });
      expect(r1.statusCode).toBe(200);
      const r2 = await app.inject({ method: 'GET', url: '/api/ask-user-question/config' });
      expect(r2.json()).toEqual({ configured: true, config: { askUserQuestionXmlEnabled: false } });
    } finally {
      await app.close();
    }
  });

  it('isolates per-session outputPlugins overrides across two sessions and global defaults end-to-end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-outp-isolation-'));
    const repos = createRepositories(join(dir, 'test.sqlite'));
    const driver = {
      start: vi.fn(async () => {}),
      send: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      setModel: vi.fn(async () => {}),
      setReasoningEffort: vi.fn(async () => {}),
      setPermissionMode: vi.fn()
    };
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: () => driver
    });
    await runtime.initialize([{
      id: 'mock',
      name: 'Mock Agent',
      command: 'mock',
      args: [],
      protocol: 'acp',
      env: {},
      permissionMode: 'full-trust',
      timeout: 30,
      capabilities: { pause: false, resume: false },
      builtin: true
    }]);
    const outputPlugins = new OutputPluginService({
      config: repos.config,
      channelMappings: repos.channelMappings,
      runtime,
      disableLocalPlugins: true
    });
    const app = await buildApp(runtime, { outputPlugins });
    try {
      const sesA = await runtime.start({ agentId: 'mock', cwd: dir });
      const sesB = await runtime.start({ agentId: 'mock', cwd: dir });

      // 初始状态：会话 A、会话 B 均继承全局默认（2/2 启用）
      const initialCatalog = (await app.inject({ method: 'GET', url: '/api/output-plugins' })).json();
      expect(initialCatalog.config.plugins[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]).toBe(true);
      expect(initialCatalog.config.plugins[BUILTIN_CONFIRM_ACTION_PLUGIN_ID]).toBe(true);

      // 会话 A 单独关闭 ConfirmAction（通过会话级 PATCH /api/sessions/:id/config）
      const patchARes = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${sesA.id}/config`,
        payload: { outputPlugins: { [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false } }
      });
      expect(patchARes.statusCode).toBe(200);
      const updatedA = patchARes.json() as Session;
      expect(updatedA.outputPlugins).toEqual({ [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false });

      // 会话 B 与全局默认配置 100% 不受影响
      const freshB = await runtime.getSession(sesB.id);
      expect(freshB?.outputPlugins).toBeUndefined();
      const catalogAfterA = (await app.inject({ method: 'GET', url: '/api/output-plugins' })).json();
      expect(catalogAfterA.config.plugins[BUILTIN_CONFIRM_ACTION_PLUGIN_ID]).toBe(true);

      // 按需提示词注入同样严格按会话隔离
      const enabledA = await outputPlugins.enabledPluginIdsForSession(updatedA);
      const enabledB = await outputPlugins.enabledPluginIdsForSession(freshB);
      expect([...enabledA]).toEqual([BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]);
      expect([...enabledB].sort()).toEqual([
        BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
        BUILTIN_CONFIRM_ACTION_PLUGIN_ID
      ].sort());

      const promptA = await outputPlugins.promptForSession(updatedA, '执行任务 A');
      const promptB = await outputPlugins.promptForSession(freshB!, '执行任务 B');
      expect(promptA).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
      expect(promptA).not.toContain(`<${CONFIRM_ACTION_XML_TAG}`);
      expect(promptB).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
      expect(promptB).toContain(`<${CONFIRM_ACTION_XML_TAG}`);

      // 修改全局默认关闭 ask-user-question，但会话 A 显式覆写开启 ask-user-question：
      // 会话 A 不被全局覆写强行覆盖，会话 B（无覆写）自动跟随全局关闭
      await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${sesA.id}/config`,
        payload: { outputPlugins: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: true } }
      });
      await app.inject({
        method: 'PUT',
        url: '/api/output-plugins/config',
        payload: { plugins: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false } }
      });
      const reloadedA = await runtime.getSession(sesA.id);
      const reloadedB = await runtime.getSession(sesB.id);
      expect(await outputPlugins.isPluginEnabledForSession(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, reloadedA)).toBe(true);
      expect(await outputPlugins.isPluginEnabledForSession(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, reloadedB)).toBe(false);

      // 会话 A 一键恢复跟随全局默认
      const resetARes = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${sesA.id}/config`,
        payload: {
          outputPlugins: {
            [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: null,
            [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: null
          }
        }
      });
      expect(resetARes.statusCode).toBe(200);
      const resetA = resetARes.json() as Session;
      expect(resetA.outputPlugins).toBeUndefined();
      expect(await outputPlugins.isPluginEnabledForSession(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, resetA)).toBe(false);
      expect(await outputPlugins.isPluginEnabledForSession(BUILTIN_CONFIRM_ACTION_PLUGIN_ID, resetA)).toBe(true);
    } finally {
      await app.close();
      await runtime.shutdown();
      repos.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-injects active XML plugin protocols once after detecting context compaction (usage drop) without spamming subsequent turns', async () => {
    const config = createMemoryConfig();
    const recentEvents: Array<{ id: string; sessionId: string; sequence: number; type: 'status'; timestamp: string; data: Record<string, unknown> }> = [
      { id: 'e1', sessionId: 'ses_compact', sequence: 13865, type: 'status', timestamp: '2026-11-28T05:21:00Z', data: { state: 'usage', used: 500_162, size: 1_048_576 } }
    ];
    const service = new OutputPluginService({
      config,
      disableLocalPlugins: true,
      runtime: {
        getSession: async () => makeSession({ id: 'ses_compact' }),
        getRecentEvents: async () => [...recentEvents],
        dispatch: vi.fn() as any
      }
    });
    const session = makeSession({
      id: 'ses_compact',
      outputPlugins: { [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false }
    });

    // Turn 1：首次注入（仅注入启用的 ask-user-question，不注入关闭的 confirm-action）
    const t1 = await service.promptForSession(session, '第 1 轮提问');
    expect(t1).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
    expect(t1).not.toContain(`<${CONFIRM_ACTION_XML_TAG}`);

    // Turn 2：上下文正常增长（500K -> 511K），不重复注入
    recentEvents.push({ id: 'e2', sessionId: 'ses_compact', sequence: 13921, type: 'status', timestamp: '2026-11-28T05:27:59Z', data: { state: 'usage', used: 511_781, size: 1_048_576 } });
    expect(await service.promptForSession(session, '第 2 轮提问')).toBe('第 2 轮提问');

    // 复现 2026-11-28 05:44:15Z 现场：上下文压缩 520,940 -> 21,186，之后涨到 50,963
    recentEvents.push(
      { id: 'e3', sessionId: 'ses_compact', sequence: 13930, type: 'status', timestamp: '2026-11-28T05:44:09Z', data: { state: 'usage', used: 520_940, size: 1_048_576 } },
      { id: 'e4', sessionId: 'ses_compact', sequence: 13932, type: 'status', timestamp: '2026-11-28T05:44:15Z', data: { state: 'usage', used: 21_186, size: 1_048_576 } },
      { id: 'e5', sessionId: 'ses_compact', sequence: 14042, type: 'status', timestamp: '2026-11-28T06:22:50Z', data: { state: 'usage', used: 50_963, size: 1_048_576 } }
    );

    // Turn 3：识别到上下文压缩，自动重新注入启用的协议（且不会误给关闭的插件发停用提示）
    const t3 = await service.promptForSession(session, '压缩后的用户消息');
    expect(t3).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
    expect(t3).not.toContain('操作确认卡片协议已关闭');
    expect(t3.endsWith('压缩后的用户消息')).toBe(true);

    // Turn 4：虽然 recentEvents 里仍残留旧的 13930/13932 压缩事件，但 lastSeenSeq 已推进，绝不重复刷屏注入
    recentEvents.push({ id: 'e6', sessionId: 'ses_compact', sequence: 14058, type: 'status', timestamp: '2026-11-28T07:12:03Z', data: { state: 'usage', used: 55_000, size: 1_048_576 } });
    expect(await service.promptForSession(session, '压缩后第 2 轮')).toBe('压缩后第 2 轮');
  });

  it('keeps builtin:rich-blocks off by default with zero prompt injection, and injects/re-injects on-demand when enabled', async () => {
    const config = createMemoryConfig();
    const recentEvents: Array<{ id: string; sessionId: string; sequence: number; type: 'status'; timestamp: string; data: Record<string, unknown> }> = [
      { id: 'r1', sessionId: 'ses_rich', sequence: 100, type: 'status', timestamp: '2026-11-28T08:00:00Z', data: { state: 'usage', used: 80_000, size: 1_048_576 } }
    ];
    const service = new OutputPluginService({
      config,
      disableLocalPlugins: true,
      runtime: {
        getSession: async () => makeSession({ id: 'ses_rich' }),
        getRecentEvents: async () => [...recentEvents],
        dispatch: vi.fn() as any
      }
    });

    // 默认目录：4 个内置插件，2/4 开启，rich-blocks 与 gen-ui 默认关闭
    const catalog = await service.catalog();
    expect(catalog.plugins.map(p => p.id)).toEqual([
      BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
      BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      BUILTIN_GEN_UI_PLUGIN_ID,
      BUILTIN_RICH_BLOCKS_PLUGIN_ID
    ]);
    expect(catalog.plugins.filter(p => p.globalEnabled).length).toBe(2);
    expect(catalog.config.plugins[BUILTIN_RICH_BLOCKS_PLUGIN_ID]).toBe(false);
    expect(catalog.config.plugins[BUILTIN_GEN_UI_PLUGIN_ID]).toBe(false);

    // 默认关闭时：零 rich-blocks 提示词注入（0 Token 开销）
    const defaultSession = makeSession({ id: 'ses_rich' });
    const t1 = await service.promptForSession(defaultSession, '做一下发版总结');
    expect(t1).not.toContain('[AgentDock 富文本排版块指引]');
    expect(t1).not.toContain('```metrics');
    expect(t1).not.toContain('```steps');

    // 会话级开启 rich-blocks 后：首次按需注入精简 metrics / steps 语法指引
    const enabledSession = makeSession({
      id: 'ses_rich',
      outputPlugins: { [BUILTIN_RICH_BLOCKS_PLUGIN_ID]: true }
    });
    const t2 = await service.promptForSession(enabledSession, '生成阶段汇报');
    expect(t2).toContain('[AgentDock 富文本排版块指引]');
    expect(t2).toContain('```metrics');
    expect(t2).toContain('```steps');
    expect(t2.endsWith('生成阶段汇报')).toBe(true);

    // 下一轮不再重复注入
    expect(await service.promptForSession(enabledSession, '继续补充')).toBe('继续补充');

    // 上下文压缩后自动重注一次
    recentEvents.push(
      { id: 'r2', sessionId: 'ses_rich', sequence: 110, type: 'status', timestamp: '2026-11-28T08:05:00Z', data: { state: 'usage', used: 200_000, size: 1_048_576 } },
      { id: 'r3', sessionId: 'ses_rich', sequence: 112, type: 'status', timestamp: '2026-11-28T08:05:05Z', data: { state: 'usage', used: 18_000, size: 1_048_576 } }
    );
    const t4 = await service.promptForSession(enabledSession, '压缩后再汇总');
    expect(t4).toContain('[AgentDock 富文本排版块指引]');

    // 中途关闭后下发一次性短提醒，再下一轮回归零注入
    const disabledSession = makeSession({
      id: 'ses_rich',
      outputPlugins: { [BUILTIN_RICH_BLOCKS_PLUGIN_ID]: false }
    });
    const t5 = await service.promptForSession(disabledSession, '普通闲聊');
    expect(t5).toContain('富文本排版块插件（metrics / steps）已关闭');
    expect(await service.promptForSession(disabledSession, '再聊一句')).toBe('再聊一句');
  });

  it('queues busy-session AskUserQuestion/ConfirmAction responses, revokes lock on queue cancel without deadlock, and preserves lock on race 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-outp-queue-cancel-'));
    const repos = createRepositories(join(dir, 'dock.db'));
    try {
      const busySession = makeSession({ id: 'ses_busy', state: 'thinking' });
      const tasks: TaskRecord[] = [
        {
          id: 'task_running_1',
          sessionId: 'ses_busy',
          prompt: '正在执行中的上一轮任务',
          status: 'running',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z'
        }
      ];
      let seq = 1;
      const runtime: any = {
        getSession: vi.fn(async (id: string) => (id === 'ses_busy' ? busySession : undefined)),
        getTasks: vi.fn(async () => tasks),
        dispatch: vi.fn(async (sessionId: string, prompt: string, _mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string) => {
          const rec: TaskRecord = {
            id: `task_q_${++seq}`,
            sessionId,
            prompt,
            sentPrompt: agentPrompt,
            status: 'queued',
            origin: origin ?? null,
            createdAt: `2026-12-01T00:00:0${seq}.000Z`,
            updatedAt: `2026-12-01T00:00:0${seq}.000Z`
          };
          tasks.push(rec);
          return { ...rec, queuedAhead: tasks.filter(item => item.status === 'running' || item.status === 'queued').length - 1 };
        }),
        cancelQueued: vi.fn(async (_sessionId: string, taskId: string) => {
          const target = tasks.find(item => item.id === taskId && item.status === 'queued');
          if (!target) throw new RuntimeError('QUEUED_TASK_NOT_FOUND', `Unknown queued task: ${taskId}`, 404);
          target.status = 'cancelled';
          target.updatedAt = '2026-12-01T00:00:20.000Z';
          return { ...target };
        })
      };

      const outputPlugins = new OutputPluginService({
        config: repos.config,
        channelMappings: repos.channelMappings,
        runtime,
        disableLocalPlugins: true
      });
      const askUserQuestion = new AskUserQuestionService({
        config: repos.config,
        channelMappings: repos.channelMappings,
        runtime,
        outputPlugins
      });
      const app = await buildApp(runtime, { outputPlugins, askUserQuestion });
      try {
        // 1. 会话忙态提交 AskUserQuestion -> 入队（status=queued, queuedAhead>=1）并锁定
        const askSubmit = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_busy/output-plugins/ask-user-question/interact',
          payload: {
            instanceId: 'q_db',
            title: '选择数据库',
            answers: [{
              questionId: 'q1',
              prompt: '数据库方案？',
              selectedValues: ['sqlite'],
              selectedLabels: ['SQLite']
            }]
          }
        });
        expect(askSubmit.statusCode).toBe(202);
        const askTask = askSubmit.json().task as TaskRecord & { queuedAhead: number };
        expect(askTask.status).toBe('queued');
        expect(askTask.origin).toBe(ASK_USER_QUESTION_ANSWER_ORIGIN);
        expect(askTask.queuedAhead).toBeGreaterThanOrEqual(1);

        // 排队期间重复提交仍触发 409 防重
        const askDup = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_busy/output-plugins/ask-user-question/interact',
          payload: {
            instanceId: 'q_db',
            answers: [{
              questionId: 'q1',
              prompt: '数据库方案？',
              selectedValues: ['pg'],
              selectedLabels: ['PostgreSQL']
            }]
          }
        });
        expect(askDup.statusCode).toBe(409);

        // 2. 通过队列 DELETE 接口取消排队任务 -> 释放 channelMappings 幂等锁
        const cancelAsk = await app.inject({
          method: 'DELETE',
          url: `/api/sessions/ses_busy/queue/${askTask.id}`
        });
        expect(cancelAsk.statusCode).toBe(200);
        expect(cancelAsk.json().status).toBe('cancelled');
        expect(await outputPlugins.getSubmittedInteraction(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, 'ses_busy', 'q_db')).toBeUndefined();

        // 3. 取消后允许改选重新提交（绝不出现 409 死锁）
        const askResubmit = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_busy/output-plugins/ask-user-question/interact',
          payload: {
            instanceId: 'q_db',
            title: '选择数据库',
            answers: [{
              questionId: 'q1',
              prompt: '数据库方案？',
              selectedValues: ['pg'],
              selectedLabels: ['PostgreSQL']
            }]
          }
        });
        expect(askResubmit.statusCode).toBe(202);
        const resubmitTask = askResubmit.json().task as TaskRecord;
        expect(parseAskUserQuestionAnswer(resubmitTask.prompt)?.answers[0]?.selectedLabels).toEqual(['PostgreSQL']);

        // 4. 竞态保护：任务已出队进入 running 时，DELETE 返回 404，不误删幂等锁
        tasks.find(item => item.id === resubmitTask.id)!.status = 'running';
        const cancelRunning = await app.inject({
          method: 'DELETE',
          url: `/api/sessions/ses_busy/queue/${resubmitTask.id}`
        });
        expect(cancelRunning.statusCode).toBe(404);
        expect(await outputPlugins.getSubmittedInteraction(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, 'ses_busy', 'q_db')).toBeDefined();

        // 5. ConfirmAction 忙态提交 -> 绕过 HTTP DELETE 直接被底层标记为 failed/cancelled -> getSubmittedInteraction 自动兜底解锁
        const confirmSubmit = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_busy/output-plugins/confirm-action/interact',
          payload: {
            instanceId: 'confirm_release',
            title: '发布生产版本',
            risk: 'high',
            decision: 'confirm',
            decisionLabel: '确认执行',
            comment: '灰度验证通过'
          }
        });
        expect(confirmSubmit.statusCode).toBe(202);
        const confirmTask = confirmSubmit.json().task as TaskRecord;
        expect(confirmTask.origin).toBe(CONFIRM_ACTION_INTERACTION_ORIGIN);
        expect(confirmTask.status).toBe('queued');

        // 模拟 session stop / failRemainingQueue 直接把任务改 cancelled（未经过 HTTP DELETE 路由）
        tasks.find(item => item.id === confirmTask.id)!.status = 'cancelled';
        expect(await outputPlugins.getSubmittedInteraction(BUILTIN_CONFIRM_ACTION_PLUGIN_ID, 'ses_busy', 'confirm_release')).toBeUndefined();

        // 再次提交同一确认卡成功放行
        const confirmResubmit = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_busy/output-plugins/confirm-action/interact',
          payload: {
            instanceId: 'confirm_release',
            title: '发布生产版本',
            risk: 'high',
            decision: 'cancel',
            decisionLabel: '取消'
          }
        });
        expect(confirmResubmit.statusCode).toBe(202);
        expect(parseConfirmActionInteraction(confirmResubmit.json().task.prompt)?.decision).toBe('cancel');
      } finally {
        await app.close();
      }
    } finally {
      repos.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('injects and re-injects protocols on origin="injected" supervision turns and status:compaction completed events while skipping maintenance/handoff', async () => {
    const config = createMemoryConfig();
    const recentEvents: Array<{ id: string; sessionId: string; sequence: number; type: 'status'; timestamp: string; data: Record<string, unknown> }> = [];
    const service = new OutputPluginService({
      config,
      disableLocalPlugins: true,
      runtime: {
        getSession: async () => makeSession({ id: 'ses_main', source: 'assistant-main' }),
        getRecentEvents: async () => [...recentEvents],
        dispatch: vi.fn() as any
      }
    });
    const mainSession = makeSession({
      id: 'ses_main',
      source: 'assistant-main',
      outputPlugins: { [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false }
    });

    // maintenance / handoff 内部轮次仍然跳过，不注入协议
    expect(await service.promptForSession(mainSession, '整理便签', 'maintenance')).toBe('整理便签');
    expect(await service.promptForSession(mainSession, '交接说明', 'handoff')).toBe('交接说明');

    // daemon 重启或首次进入督办轮次（origin='injected'）必须正常注入已启用协议，且关闭的插件零注入
    const injectedTurn1 = await service.promptForSession(mainSession, '督办信号 #1', 'injected');
    expect(injectedTurn1).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
    expect(injectedTurn1).not.toContain(`<${CONFIRM_ACTION_XML_TAG}`);
    expect(injectedTurn1.endsWith('督办信号 #1')).toBe(true);

    // 紧接着的常规轮次不重复刷屏
    expect(await service.promptForSession(mainSession, '常规对话 #2', 'user')).toBe('常规对话 #2');

    // 非 completed 的 compaction 阶段（start / summary / failed / cancelled）不误触发重注
    recentEvents.push(
      { id: 'c1', sessionId: 'ses_main', sequence: 10, type: 'status', timestamp: '2026-12-01T07:00:00Z', data: { state: 'compaction', phase: 'start' } },
      { id: 'c2', sessionId: 'ses_main', sequence: 11, type: 'status', timestamp: '2026-12-01T07:00:01Z', data: { state: 'compaction', phase: 'summary' } },
      { id: 'c3', sessionId: 'ses_main', sequence: 12, type: 'status', timestamp: '2026-12-01T07:00:02Z', data: { state: 'compaction', phase: 'failed' } },
      { id: 'c4', sessionId: 'ses_main', sequence: 13, type: 'status', timestamp: '2026-12-01T07:00:03Z', data: { state: 'compaction', phase: 'cancelled' } }
    );
    expect(await service.promptForSession(mainSession, '未完成压缩后的轮次', 'user')).toBe('未完成压缩后的轮次');

    // status:compaction (phase='completed') 即使没有伴随 status:usage 骤降，也能触发下一次督办轮次重注
    recentEvents.push(
      { id: 'c5', sessionId: 'ses_main', sequence: 14, type: 'status', timestamp: '2026-12-01T07:01:00Z', data: { state: 'compaction', phase: 'completed' } }
    );
    const afterCompactionInjected = await service.promptForSession(mainSession, '压缩后督办信号', 'injected');
    expect(afterCompactionInjected).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
    expect(afterCompactionInjected).not.toContain(`<${CONFIRM_ACTION_XML_TAG}`);
    expect(afterCompactionInjected).not.toContain('操作确认卡片协议已关闭');
    expect(afterCompactionInjected.endsWith('压缩后督办信号')).toBe(true);

    // 之后再次来常规消息不再重复全量注入
    expect(await service.promptForSession(mainSession, '压缩后再下一轮', 'user')).toBe('压缩后再下一轮');

    // 会话中途关闭 ask-user-question：下发一次性停用提醒后彻底归零注入
    const disabledMain = makeSession({
      id: 'ses_main',
      source: 'assistant-main',
      outputPlugins: {
        [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false,
        [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false
      }
    });
    const disableTurn = await service.promptForSession(disabledMain, '关闭卡片后的督办', 'injected');
    expect(disableTurn).toContain('用户询问卡片协议已关闭');
    expect(disableTurn).not.toContain('[AgentDock 交互卡片提醒]');
    expect(await service.promptForSession(disabledMain, '完全关闭后下一轮', 'injected')).toBe('完全关闭后下一轮');
  });

  it('emits concise anti-decay reminders for long sessions and respects disabled switches and initialSystemPromptForSession markInjected semantics', async () => {
    const config = createMemoryConfig();
    const recentEvents: Array<{ id: string; sessionId: string; sequence: number; type: 'status'; timestamp: string; data: Record<string, unknown> }> = [];
    const service = new OutputPluginService({
      config,
      disableLocalPlugins: true,
      runtime: {
        getSession: async () => makeSession({ id: 'ses_long_main', source: 'assistant-main' }),
        getRecentEvents: async () => [...recentEvents],
        dispatch: vi.fn() as any
      }
    });

    // 1. 新建主会话通过 initialSystemPromptForSession（默认 markInjected=true）常驻协议
    const mainSession = makeSession({
      id: 'ses_long_main',
      source: 'assistant-main',
      outputPlugins: { [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false }
    });
    const initialPrompt = await service.initialSystemPromptForSession(mainSession);
    expect(initialPrompt).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
    expect(initialPrompt).not.toContain(`<${CONFIRM_ACTION_XML_TAG}`);

    // 前 2 轮常规消息不重复注入（首轮上报基线 65K token 也不误报为上下文增量）
    recentEvents.push({ id: 'u1', sessionId: 'ses_long_main', sequence: 1, type: 'status', timestamp: '2026-12-01T07:10:00Z', data: { state: 'usage', used: 65_000, size: 1_048_576 } });
    expect(await service.promptForSession(mainSession, '普通对话 1', 'user')).toBe('普通对话 1');
    expect(await service.promptForSession(mainSession, '普通对话 2', 'user')).toBe('普通对话 2');

    // 第 3 轮进入主会话督办（origin='injected'）触发一行轻量防衰减提醒，且仅包含已启用的 ask-user-question
    const turn3Injected = await service.promptForSession(mainSession, '督办信号：侧边会话请求确认', 'injected');
    expect(turn3Injected).toContain('[AgentDock 交互卡片提醒]');
    expect(turn3Injected).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
    expect(turn3Injected).not.toContain(`<${CONFIRM_ACTION_XML_TAG}`);
    expect(turn3Injected.endsWith('督办信号：侧边会话请求确认')).toBe(true);

    // 提醒后计数归零：连续几轮小增量不刷屏，直到上下文显著增长（+65K >= 60K）触发防衰减提醒
    expect(await service.promptForSession(mainSession, '继续聊 1', 'user')).toBe('继续聊 1');
    recentEvents.push({ id: 'u2', sessionId: 'ses_long_main', sequence: 2, type: 'status', timestamp: '2026-12-01T07:15:00Z', data: { state: 'usage', used: 130_000, size: 1_048_576 } });
    const afterGrowth = await service.promptForSession(mainSession, '上下文膨胀后的选择', 'user');
    expect(afterGrowth).toContain('[AgentDock 交互卡片提醒]');
    expect(afterGrowth).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
    expect(afterGrowth).not.toContain(`<${CONFIRM_ACTION_XML_TAG}`);

    // 2. markInjected=false（如 daemon 启动刷新旧主会话 systemPrompt）仅返回协议文本，不阻塞重启后首轮全量注入
    const restartedSession = makeSession({ id: 'ses_restarted_main', source: 'assistant-main' });
    const refreshed = await service.initialSystemPromptForSession(restartedSession, { markInjected: false });
    expect(refreshed).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
    expect(refreshed).toContain(`<${CONFIRM_ACTION_XML_TAG}`);
    const firstTurnAfterRestart = await service.promptForSession(restartedSession, '重启后首轮督办', 'injected');
    expect(firstTurnAfterRestart).toContain('[AgentDock 用户询问卡片协议]');
    expect(firstTurnAfterRestart).toContain('[AgentDock 操作确认卡片协议]');

    // 3. 初始全关会话：initialSystemPromptForSession 返回 undefined，连续 10 轮都保持零 Token 注入
    const allOff = makeSession({
      id: 'ses_all_off',
      source: 'assistant-main',
      outputPlugins: {
        [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false,
        [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false
      }
    });
    expect(await service.initialSystemPromptForSession(allOff)).toBeUndefined();
    for (let i = 1; i <= 10; i++) {
      expect(await service.promptForSession(allOff, `全关第 ${i} 轮`, i % 2 === 0 ? 'injected' : 'user')).toBe(`全关第 ${i} 轮`);
    }
  });

  it('persists AskUserQuestion skip in SQLite without dispatching any turn, survives prior cancelled tasks, clears pendingInteraction, and broadcasts SSE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-ask-skip-'));
    const repos = createRepositories(join(dir, 'dock.db'));
    try {
      const session = makeSession({ id: 'ses_skip_sql' });
      await repos.sessions.save(session);
      await repos.events.append({
        id: 'ev_ask_1',
        sessionId: session.id,
        sequence: 1,
        type: 'text',
        timestamp: '2026-12-01T07:00:00.000Z',
        data: {
          role: 'assistant',
          text: `请确认：\n\n<agentdock-ask-user-question id="q_skip_sql" title="上线节奏">\n  <question id="q1"><prompt>今天发布吗？</prompt><option value="yes">发布</option><option value="no">延后</option></question>\n</agentdock-ask-user-question>`
        }
      });

      const tasks: TaskRecord[] = [];
      const runtime: any = {
        getSession: vi.fn(async (id: string) => (id === session.id ? session : undefined)),
        getTasks: vi.fn(async () => tasks),
        getEventPage: vi.fn(async () => []),
        subscribe: vi.fn(() => () => undefined),
        dispatch: vi.fn(async (
          sid: string,
          prompt: string,
          _mode?: 'queue' | 'interrupt',
          agentPrompt?: string,
          _risk?: unknown,
          origin?: string
        ) => {
          const rec: TaskRecord = {
            id: `task_${tasks.length + 1}`,
            sessionId: sid,
            prompt,
            sentPrompt: agentPrompt ?? null,
            status: 'queued',
            origin: origin ?? null,
            createdAt: '2026-12-01T07:01:00.000Z',
            updatedAt: '2026-12-01T07:01:00.000Z'
          };
          tasks.push(rec);
          return { ...rec, queuedAhead: 0 };
        }),
        cancelQueued: vi.fn(async (_sid: string, taskId: string) => {
          const target = tasks.find(t => t.id === taskId && t.status === 'queued');
          if (!target) throw new RuntimeError('QUEUED_TASK_NOT_FOUND', `Unknown queued task: ${taskId}`, 404);
          target.status = 'cancelled';
          return { ...target };
        })
      };

      const outputPlugins = new OutputPluginService({
        config: repos.config,
        channelMappings: repos.channelMappings,
        runtime,
        disableLocalPlugins: true
      });
      const app = await buildApp(runtime, { outputPlugins });
      try {
        // 1) 跳过前存在 pendingInteraction
        const pendingBefore = await findPendingSessionInteraction({ sessionId: session.id, repos, outputPlugins });
        expect(pendingBefore?.widgetId).toBe('q_skip_sql');

        // 2) 先模拟一次忙态提交再取消（遗留 cancelled task），验证随后点击跳过不会被旧 cancelled task 误删
        const queuedAnswer = await app.inject({
          method: 'POST',
          url: `/api/sessions/${session.id}/output-plugins/ask-user-question/interact`,
          payload: {
            instanceId: 'q_skip_sql',
            title: '上线节奏',
            answers: [{ questionId: 'q1', prompt: '今天发布吗？', selectedValues: ['yes'], selectedLabels: ['发布'] }]
          }
        });
        expect(queuedAnswer.statusCode).toBe(202);
        const cancelledTaskId = queuedAnswer.json().task.id as string;
        const cancelRes = await app.inject({ method: 'DELETE', url: `/api/sessions/${session.id}/queue/${cancelledTaskId}` });
        expect(cancelRes.statusCode).toBe(200);
        expect(runtime.dispatch).toHaveBeenCalledTimes(1);

        // 3) 订阅 interaction 监听（与 SSE /stream 同一事件源），再调用 interact({ skip: true })
        const liveEvents: Array<{ sessionId: string; pluginId: string; instanceId: string; payload: unknown }> = [];
        const off = outputPlugins.onInteraction(ev => {
          liveEvents.push({ sessionId: ev.sessionId, pluginId: ev.pluginId, instanceId: ev.instanceId, payload: ev.payload });
        });

        const skipRes = await app.inject({
          method: 'POST',
          url: `/api/sessions/${session.id}/output-plugins/ask-user-question/interact`,
          payload: { instanceId: 'q_skip_sql', title: '上线节奏', skip: true }
        });
        off();

        expect(skipRes.statusCode).toBe(200);
        expect(skipRes.json()).toMatchObject({
          accepted: true,
          skipped: true,
          pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
          instanceId: 'q_skip_sql',
          payload: {
            version: 1,
            questionId: 'q_skip_sql',
            title: '上线节奏',
            status: 'skipped',
            skipped: true,
            source: 'web',
            answers: []
          }
        });
        expect(skipRes.json().task).toBeUndefined();
        // 硬要求：跳过绝不增加 runtime.dispatch 次数或任务数
        expect(runtime.dispatch).toHaveBeenCalledTimes(1);
        expect(tasks).toHaveLength(1);
        expect(liveEvents).toHaveLength(1);
        expect(isAskUserQuestionSkipped(liveEvents[0]!.payload as AskUserQuestionAnswerPayload)).toBe(true);

        // 4) 刷新读取 GET /api/sessions/:id/output-plugins/interactions 仍稳定返回已跳过终态（不被旧 cancelled task 清掉）
        const listRes = await app.inject({
          method: 'GET',
          url: `/api/sessions/${session.id}/output-plugins/interactions`
        });
        expect(listRes.statusCode).toBe(200);
        expect(listRes.json().items).toEqual([
          expect.objectContaining({
            pluginId: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
            instanceId: 'q_skip_sql',
            payload: expect.objectContaining({ status: 'skipped', skipped: true, answers: [] })
          })
        ]);

        // 5) 跳过后 pendingInteraction 彻底消除（有/无 outputPlugins 两条路径都为 undefined）
        expect(await findPendingSessionInteraction({ sessionId: session.id, repos, outputPlugins })).toBeUndefined();
        expect(await findPendingSessionInteraction({ sessionId: session.id, repos })).toBeUndefined();

        // 6) 重建 OutputPluginService（模拟服务重启）后仍保持幂等终态，再次提交回答或再次跳过均返回 409
        const restartedService = new OutputPluginService({
          config: repos.config,
          channelMappings: repos.channelMappings,
          runtime,
          disableLocalPlugins: true
        });
        expect(isAskUserQuestionSkipped(
          await restartedService.getSubmittedInteraction(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, session.id, 'q_skip_sql') as AskUserQuestionAnswerPayload
        )).toBe(true);

        const retryAnswer = await app.inject({
          method: 'POST',
          url: `/api/sessions/${session.id}/output-plugins/ask-user-question/interact`,
          payload: {
            instanceId: 'q_skip_sql',
            answers: [{ questionId: 'q1', prompt: '今天发布吗？', selectedValues: ['no'], selectedLabels: ['延后'] }]
          }
        });
        expect(retryAnswer.statusCode).toBe(409);
        expect(isAskUserQuestionSkipped(retryAnswer.json().existing)).toBe(true);
        expect(runtime.dispatch).toHaveBeenCalledTimes(1);

        // 7) 非 AskUserQuestion 插件不支持 skip: true -> 400
        const unsupportedSkip = await app.inject({
          method: 'POST',
          url: `/api/sessions/${session.id}/output-plugins/confirm-action/interact`,
          payload: { instanceId: 'c_1', skip: true }
        });
        expect(unsupportedSkip.statusCode).toBe(400);

        // 8) SSE /stream 实时接收新卡片的 output_plugin_interaction 事件
        const address = await app.listen({ host: '127.0.0.1', port: 0 });
        const controller = new AbortController();
        const streamPromise = fetch(`${address}/api/sessions/${session.id}/stream`, { signal: controller.signal });
        const streamRes = await streamPromise;
        const reader = streamRes.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const readUntil = async (needle: string) => {
          const deadline = Date.now() + 5_000;
          while (!buffer.includes(needle) && Date.now() < deadline) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
          }
          return buffer;
        };
        await readUntil(': connected');

        const skipSecond = await app.inject({
          method: 'POST',
          url: `/api/sessions/${session.id}/output-plugins/ask-user-question/interact`,
          payload: { instanceId: 'q_skip_sse', title: 'SSE 同步验证', skip: true }
        });
        expect(skipSecond.statusCode).toBe(200);
        const sseChunk = await readUntil('q_skip_sse');
        controller.abort();
        expect(sseChunk).toContain('event: output_plugin_interaction');
        expect(sseChunk).toContain('"skipped":true');
        expect(runtime.dispatch).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    } finally {
      repos.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports default vs env-controlled strict AskUserQuestion prompt guidance across catalog, main/side injection, reminders, and disabled boundaries', async () => {
    const config = createMemoryConfig();

    // 1. 默认模式（未设置环境变量或显式 default）：克制引导，不包含【强制规则】
    const defaultService = new OutputPluginService({
      config,
      env: {},
      disableLocalPlugins: true
    });
    expect(defaultService.getAskUserQuestionPromptMode()).toBe('default');
    expect(defaultService.resolveAskUserQuestionPromptModeState()).toEqual({ mode: 'default', source: 'default' });

    const defaultCatalogItem = (await defaultService.catalog()).plugins
      .find(item => item.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID);
    expect(defaultCatalogItem?.promptInstruction).not.toContain('【强制规则】');
    expect(defaultCatalogItem?.promptInstruction).toContain('输出该块后必须立即结束当前回合');

    const defaultMainInit = await defaultService.initialSystemPromptForSession(
      makeSession({ id: 'ses_default_main', source: 'assistant-main' })
    );
    expect(defaultMainInit).toContain('[AgentDock 用户询问卡片协议]');
    expect(defaultMainInit).not.toContain('【强制规则】');

    const defaultSideTurn = await defaultService.promptForSession(
      makeSession({ id: 'ses_default_side', source: 'assistant' }),
      '帮我实现这个需求'
    );
    expect(defaultSideTurn).toContain('[AgentDock 用户询问卡片协议]');
    expect(defaultSideTurn).not.toContain('【强制规则】');
    expect(defaultSideTurn).toContain('纯闲聊、确定性单句问答、纯只读结论');

    // 2. 通过 AGENTDOCK_ASK_USER_QUESTION_MODE=strict 开启强引导模式
    const strictByMode = new OutputPluginService({
      config,
      env: { AGENTDOCK_ASK_USER_QUESTION_MODE: 'strict' },
      disableLocalPlugins: true
    });
    expect(strictByMode.getAskUserQuestionPromptMode()).toBe('strict');
    expect(strictByMode.resolveAskUserQuestionPromptModeState()).toEqual({
      mode: 'strict',
      source: 'env',
      envKey: 'AGENTDOCK_ASK_USER_QUESTION_MODE'
    });

    const strictCatalogItem = (await strictByMode.catalog()).plugins
      .find(item => item.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID);
    expect(strictCatalogItem?.promptInstruction).toContain('【强制规则】');
    expect(strictCatalogItem?.promptInstruction).toContain('需求澄清与信息收集');

    const strictMainSession = makeSession({
      id: 'ses_strict_main',
      source: 'assistant-main',
      outputPlugins: { [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false }
    });
    const strictMainInit = await strictByMode.initialSystemPromptForSession(strictMainSession);
    expect(strictMainInit).toContain('【强制规则】');
    expect(strictMainInit).not.toContain(`<${CONFIRM_ACTION_XML_TAG}`);

    // 长会话防衰减提醒同步携带强引导口吻
    expect(await strictByMode.promptForSession(strictMainSession, '普通对话 1', 'user')).toBe('普通对话 1');
    expect(await strictByMode.promptForSession(strictMainSession, '普通对话 2', 'user')).toBe('普通对话 2');
    const strictReminderTurn = await strictByMode.promptForSession(strictMainSession, '督办：侧边会话需确认', 'injected');
    expect(strictReminderTurn).toContain('[AgentDock 交互卡片提醒]');
    expect(strictReminderTurn).toContain('【强制规则】');
    expect(strictReminderTurn).toContain('输出后立即结束本轮');

    // 3. 通过布尔别名 AGENTDOCK_ASK_USER_QUESTION_STRICT=true 开启强引导模式，并验证注入边界不放松
    const strictByBool = new OutputPluginService({
      config,
      env: { AGENTDOCK_ASK_USER_QUESTION_STRICT: 'true' },
      disableLocalPlugins: true
    });
    expect(strictByBool.resolveAskUserQuestionPromptModeState()).toEqual({
      mode: 'strict',
      source: 'env',
      envKey: 'AGENTDOCK_ASK_USER_QUESTION_STRICT'
    });

    const strictSideTurn = await strictByBool.promptForSession(
      makeSession({ id: 'ses_strict_side', source: 'assistant' }),
      '问我几个问题帮我梳理需求'
    );
    expect(strictSideTurn).toContain('【强制规则】');
    expect(strictSideTurn.endsWith('问我几个问题帮我梳理需求')).toBe(true);

    // 边界：非交互来源、maintenance/handoff 轮次、以及关闭插件开关的会话仍保持零注入
    expect(await strictByBool.promptForSession(makeSession({ id: 'ses_router', source: 'router' }), 'route')).toBe('route');
    expect(await strictByBool.promptForSession(makeSession({ id: 'ses_avatar', source: 'lark-avatar' }), 'reply')).toBe('reply');
    expect(await strictByBool.promptForSession(makeSession({ id: 'ses_maint' }), 'clean', 'maintenance')).toBe('clean');
    expect(await strictByBool.promptForSession(makeSession({ id: 'ses_handoff' }), 'handover', 'handoff')).toBe('handover');
    const disabledAsk = makeSession({
      id: 'ses_ask_off',
      outputPlugins: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false, [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false }
    });
    expect(await strictByBool.initialSystemPromptForSession(disabledAsk)).toBeUndefined();
    expect(await strictByBool.promptForSession(disabledAsk, '纯文本提问')).toBe('纯文本提问');

    // 4. 显式配置项 askUserQuestionPromptMode 优先覆盖环境变量
    const overriddenToDefault = new OutputPluginService({
      config,
      env: { AGENTDOCK_ASK_USER_QUESTION_STRICT: 'true' },
      askUserQuestionPromptMode: 'default',
      disableLocalPlugins: true
    });
    expect(overriddenToDefault.getAskUserQuestionPromptMode()).toBe('default');
    expect(overriddenToDefault.resolveAskUserQuestionPromptModeState()).toEqual({ mode: 'default', source: 'config' });
    const overriddenPrompt = await overriddenToDefault.promptForSession(makeSession({ id: 'ses_ovr' }), '确认方向');
    expect(overriddenPrompt).not.toContain('【强制规则】');
  });
});
