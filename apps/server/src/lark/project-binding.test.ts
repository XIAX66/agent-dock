import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type {
  ChannelMapping,
  ChannelMappingRepository,
  ConfigRepository,
  ProjectMetaPatch,
  ProjectRecord,
  Session
} from '@agent-dock/agent-dock-shared';
import { larkBotsConfigKey, type StoredLarkConfig } from './config.js';
import { LarkMessageCoordinator, type LarkMessageEvent, type LarkRuntime } from './listener.js';
import {
  LarkProjectAmbiguousError,
  LarkProjectBindingService,
  LarkProjectNameConflictError,
  validateProjectFolderName,
  type LarkProjectRuntimeAdapter
} from './project-binding.js';
import {
  buildProjectOwnerPanelCard,
  buildProjectPickerCard,
  executeLarkProjectCommand,
  formatProjectDisplayLabel,
  parseLarkProjectCommand,
  projectOptionKey
} from './project-command.js';
import { larkHookStatus } from './security-hooks.js';
import type { LarkCardService } from './service.js';

function createMemoryMappings(): ChannelMappingRepository {
  const store = new Map<string, ChannelMapping>();
  const keyOf = (channel: string, externalId: string) => `${channel}\0${externalId}`;
  return {
    async save(mapping) {
      store.set(keyOf(mapping.channel, mapping.externalId), {
        ...mapping,
        updatedAt: mapping.updatedAt || new Date().toISOString()
      });
    },
    async get(channel, externalId) {
      return store.get(keyOf(channel, externalId));
    },
    async list(channel) {
      return [...store.values()].filter(item => item.channel === channel);
    },
    async listByChannelPrefix(prefix) {
      return [...store.values()].filter(item => item.channel.startsWith(prefix));
    },
    async listBySession(sessionId) {
      return [...store.values()].filter(item => item.sessionId === sessionId);
    },
    async delete(channel, externalId) {
      store.delete(keyOf(channel, externalId));
    }
  };
}

function createMemoryConfigRepo(configs: StoredLarkConfig[]): ConfigRepository {
  const map = new Map<string, string>([
    [larkBotsConfigKey, JSON.stringify(configs)]
  ]);
  return {
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    }
  };
}

function makeConfig(overrides: Partial<StoredLarkConfig> = {}): StoredLarkConfig {
  return {
    appId: 'cli_proj_bot',
    appSecret: 'sec_proj_bot',
    name: '项目绑定测试机器人',
    defaultAgentId: 'codex',
    preInjectPrompt: '',
    listening: true,
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    groupSessionScope: 'chat',
    sessionRoute: 'isolated',
    mainRouteFallback: 'isolated',
    pushIntervalMs: 1000,
    traceLimit: 50,
    hideTraceOnComplete: true,
    quietReply: true,
    reactionResponseEnabled: false,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: true,
    highRiskAllowedUsers: [],
    highRiskAllowedEmails: [],
    highRiskPattern: '',
    gateEnabled: false,
    softGateEnabled: false,
    hardGateEnabled: false,
    hookTrustConfirmed: false,
    ...overrides
  };
}

function makeProjectAdapter(initial: ProjectRecord[] = []): {
  adapter: LarkProjectRuntimeAdapter;
  projects: ProjectRecord[];
} {
  const projects = [...initial];
  const adapter: LarkProjectRuntimeAdapter = {
    async listProjects() {
      return [...projects];
    },
    async registerProject(rawPath, meta) {
      const existing = projects.find(p => p.cwd === rawPath);
      if (existing) {
        if (meta?.defaultAgentId !== undefined) existing.defaultAgentId = meta.defaultAgentId ?? undefined;
        if (meta?.description !== undefined) existing.description = meta.description ?? undefined;
        return { project: existing, created: false };
      }
      const created: ProjectRecord = {
        cwd: rawPath,
        name: basename(rawPath) || rawPath,
        isGitRepo: false,
        exists: true,
        autoSummarize: true,
        ...(meta?.defaultAgentId ? { defaultAgentId: meta.defaultAgentId } : {}),
        ...(meta?.description ? { description: meta.description } : {})
      };
      projects.push(created);
      return { project: created, created: true };
    },
    async updateProjectMeta(cwd, patch: ProjectMetaPatch) {
      const target = projects.find(p => p.cwd === cwd);
      if (!target) throw new Error(`Project not found: ${cwd}`);
      if (patch.defaultAgentId !== undefined) target.defaultAgentId = patch.defaultAgentId ?? undefined;
      if (patch.description !== undefined) target.description = patch.description ?? undefined;
      return target;
    }
  };
  return { adapter, projects };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'ses_1',
    agentId: 'codex',
    state: 'idle',
    cwd: '/tmp/default',
    permissionMode: 'full-trust',
    runId: 'run_1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
}

describe('validateProjectFolderName', () => {
  it('accepts safe ASCII and CJK project names', () => {
    expect(validateProjectFolderName('billing-service')).toBe('billing-service');
    expect(validateProjectFolderName('订单中心_v2.1')).toBe('订单中心_v2.1');
  });

  it('rejects traversal, slashes, hidden names, and empty input', () => {
    expect(() => validateProjectFolderName('')).toThrow();
    expect(() => validateProjectFolderName('../escape')).toThrow();
    expect(() => validateProjectFolderName('a/b')).toThrow();
    expect(() => validateProjectFolderName('a\\b')).toThrow();
    expect(() => validateProjectFolderName('.env')).toThrow();
  });
});

describe('parseLarkProjectCommand', () => {
  it('parses all /project subcommands and flags', () => {
    expect(parseLarkProjectCommand('/project')).toEqual({ kind: 'status' });
    expect(parseLarkProjectCommand('/project status')).toEqual({ kind: 'status' });
    expect(parseLarkProjectCommand('/project list')).toEqual({ kind: 'list' });
    expect(parseLarkProjectCommand('/project unbind')).toEqual({ kind: 'unbind' });
    expect(parseLarkProjectCommand('/project help')).toEqual({ kind: 'help' });
    expect(parseLarkProjectCommand('/project summary')).toEqual({ kind: 'summary', refresh: false });
    expect(parseLarkProjectCommand('/project summary --refresh')).toEqual({ kind: 'summary', refresh: true });
    expect(parseLarkProjectCommand('/project bind billing --agent claude')).toEqual({
      kind: 'bind',
      target: 'billing',
      agentId: 'claude'
    });
    expect(parseLarkProjectCommand('/project new demo-app --agent codex --desc "结算重构"')).toEqual({
      kind: 'new',
      name: 'demo-app',
      agentId: 'codex',
      description: '结算重构'
    });
    expect(parseLarkProjectCommand('/project quick-proj')).toEqual({
      kind: 'bind',
      target: 'quick-proj'
    });
    expect(parseLarkProjectCommand('帮我看下代码')).toBeUndefined();
  });
});

describe('LarkProjectBindingService', () => {
  let rootDir: string;
  let existingDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'agentdock-lark-proj-'));
    existingDir = join(rootDir, 'alpha-service');
    await mkdir(existingDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('matches an existing registered project by name without creating a duplicate', async () => {
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([{
      cwd: existingDir,
      name: 'alpha-service',
      isGitRepo: false,
      exists: true,
      autoSummarize: true
    }]);
    const service = new LarkProjectBindingService(mappings, adapter);
    const botConfig = makeConfig({ projectRootDir: rootDir });

    const res = await service.bindByQuery({
      appId: botConfig.appId,
      chatId: 'oc_group_1',
      chatType: 'group',
      query: 'alpha-service',
      allowArbitraryPath: false,
      botConfig
    });

    expect(res.created).toBe(false);
    expect(res.binding.cwd).toBe(existingDir);
    expect(await service.getBinding(botConfig.appId, 'oc_group_1')).toMatchObject({
      cwd: existingDir,
      projectName: 'alpha-service'
    });
  });

  it('auto-creates a new directory under projectRootDir when project name does not exist', async () => {
    const mappings = createMemoryMappings();
    const { adapter, projects } = makeProjectAdapter();
    const service = new LarkProjectBindingService(mappings, adapter);
    const botConfig = makeConfig({ projectRootDir: rootDir });

    const res = await service.bindByQuery({
      appId: botConfig.appId,
      chatId: 'oc_group_2',
      chatType: 'group',
      query: 'beta-portal',
      defaultAgentId: 'claude',
      allowArbitraryPath: false,
      botConfig
    });

    expect(res.created).toBe(true);
    expect(res.project.name).toBe('beta-portal');
    expect(existsSync(res.project.cwd)).toBe(true);
    expect(projects.some(p => p.cwd === res.project.cwd && p.defaultAgentId === 'claude')).toBe(true);
    expect(await service.listBindingsByCwd(res.project.cwd)).toHaveLength(1);
  });

  it('blocks unregistered arbitrary paths for non-privileged users and sensitive paths for everyone', async () => {
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter();
    const service = new LarkProjectBindingService(mappings, adapter);
    const botConfig = makeConfig({ projectRootDir: rootDir });

    await expect(service.bindByQuery({
      appId: botConfig.appId,
      chatId: 'oc_group_3',
      chatType: 'group',
      query: existingDir,
      allowArbitraryPath: false,
      botConfig
    })).rejects.toThrow(/普通白名单成员仅支持绑定/);

    await expect(service.bindByQuery({
      appId: botConfig.appId,
      chatId: 'oc_group_3',
      chatType: 'group',
      query: '/etc',
      allowArbitraryPath: true,
      botConfig
    })).rejects.toThrow(/系统敏感目录/);
  });

  it('detects duplicate exact project names, conflicts on existing folder, and supports per-chat syncWebTurns toggle', async () => {
    const mappings = createMemoryMappings();
    const dirA = join(rootDir, 'team-a', 'portal');
    const dirB = join(rootDir, 'team-b', 'portal');
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const { adapter } = makeProjectAdapter([
      { id: `local:${dirA}`, cwd: dirA, name: 'portal', isGitRepo: false, exists: true, autoSummarize: true },
      { id: `local:${dirB}`, cwd: dirB, name: 'portal', isGitRepo: false, exists: true, autoSummarize: true }
    ]);
    const service = new LarkProjectBindingService(mappings, adapter);
    const botConfig = makeConfig({ projectRootDir: rootDir });

    // 1. Disambiguation labels show parent dir when project names collide
    const all = await adapter.listProjects();
    expect(formatProjectDisplayLabel(all[0]!, all)).toBe('team-a/portal');
    expect(formatProjectDisplayLabel(all[1]!, all)).toBe('team-b/portal');

    // 2. bindByQuery throws LarkProjectAmbiguousError instead of silently picking the first match
    await expect(service.bindByQuery({
      appId: botConfig.appId,
      chatId: 'oc_dup',
      chatType: 'group',
      query: 'portal',
      allowArbitraryPath: false,
      botConfig
    })).rejects.toBeInstanceOf(LarkProjectAmbiguousError);

    // 3. createAndBind throws LarkProjectNameConflictError with suggested suffix -2 when folder/name exists
    let conflictErr: unknown;
    try {
      await service.createAndBind({
        appId: botConfig.appId,
        chatId: 'oc_dup',
        chatType: 'group',
        projectName: 'alpha-service',
        botConfig
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(LarkProjectNameConflictError);
    expect((conflictErr as LarkProjectNameConflictError).conflict.dirExists).toBe(true);
    expect((conflictErr as LarkProjectNameConflictError).conflict.suggestedName).toBe('alpha-service-2');

    // 4. Creating with the suggested suffix succeeds cleanly
    const created = await service.createAndBind({
      appId: botConfig.appId,
      chatId: 'oc_dup',
      chatType: 'group',
      projectName: 'alpha-service-2',
      botConfig
    });
    expect(created.project.name).toBe('alpha-service-2');

    // 5. Per-chat syncWebTurns toggle persists and can be cleared back to inherit
    const disabled = await service.updateSyncWebTurns(botConfig.appId, 'oc_dup', false);
    expect(disabled?.syncWebTurns).toBe(false);
    expect((await service.getBinding(botConfig.appId, 'oc_dup'))?.syncWebTurns).toBe(false);

    const inherited = await service.updateSyncWebTurns(botConfig.appId, 'oc_dup', null);
    expect(inherited?.syncWebTurns).toBeUndefined();

    // 6. Lazily resolved chatName can be backfilled via updateChatName without losing binding fields
    const renamed = await service.updateChatName(botConfig.appId, 'oc_dup', '项目协作测试群');
    expect(renamed?.chatName).toBe('项目协作测试群');
    expect((await service.getBinding(botConfig.appId, 'oc_dup'))?.chatName).toBe('项目协作测试群');
  });
});

describe('LarkMessageCoordinator /project integration', () => {
  let rootDir: string;
  let defaultWorkspace: string;
  let projectADir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'agentdock-lark-coord-'));
    defaultWorkspace = join(rootDir, 'default-ws');
    projectADir = join(rootDir, 'proj-a');
    await mkdir(defaultWorkspace, { recursive: true });
    await mkdir(projectADir, { recursive: true });
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('routes unbound chat to default workspace, auto-creates on /project new, and isolates sessions on project switch', async () => {
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([{
      cwd: projectADir,
      name: 'proj-a',
      isGitRepo: false,
      exists: true,
      autoSummarize: true
    }]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    const config = makeConfig({
      workspace: defaultWorkspace,
      projectRootDir: rootDir,
      allowedUsers: [
        { openId: 'ou_alice', name: 'Alice' },
        { openId: 'ou_bob', name: 'Bob' }
      ]
    });
    const configRepo = createMemoryConfigRepo([config]);

    const sessions: Session[] = [];
    const started: Array<{ agentId: string; cwd?: string }> = [];
    const stopped: string[] = [];
    const interactiveCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];
    const listeners = new Map<string, Array<(event: any) => void>>();

    const runtime: LarkRuntime = {
      async start(input) {
        started.push({ agentId: input.agentId, cwd: input.cwd });
        const created = makeSession({
          id: `ses_${started.length}`,
          agentId: input.agentId,
          cwd: input.cwd ?? defaultWorkspace,
          source: input.source,
          sourceId: input.sourceId
        });
        sessions.push(created);
        return created;
      },
      async getSession(id) {
        return sessions.find(s => s.id === id);
      },
      async listSessions() {
        return [...sessions];
      },
      async listProjects() {
        return adapter.listProjects();
      },
      async stop(id) {
        stopped.push(id);
        const s = sessions.find(item => item.id === id);
        if (s) s.state = 'stopped';
        return s;
      },
      async dispatch(sessionId) {
        const taskId = `task_${Date.now()}`;
        queueMicrotask(() => {
          for (const fn of [...(listeners.get(sessionId) ?? [])]) {
            fn({ type: 'task', data: { task: { id: taskId, status: 'completed', finalText: `reply:${sessionId}` } } });
          }
        });
        return { id: taskId, status: 'queued' };
      },
      async send(sessionId) {
        return { finalText: `reply:${sessionId}` };
      },
      async interrupt() {
        return undefined;
      },
      subscribe(sessionId, listener) {
        const list = listeners.get(sessionId) ?? [];
        list.push(listener);
        listeners.set(sessionId, list);
        return () => {
          const cur = listeners.get(sessionId);
          if (!cur) return;
          const idx = cur.indexOf(listener);
          if (idx >= 0) cur.splice(idx, 1);
        };
      }
    };

    const service = {
      getBotOpenId: vi.fn(async () => 'ou_bot_self'),
      getAppOwner: vi.fn(async () => ({ openId: 'ou_alice' })),
      addReaction: vi.fn(async () => ({ reactionId: 'r_1' })),
      deleteReaction: vi.fn(async () => undefined),
      reply: vi.fn(async () => ({ messageId: 'om_card_1' })),
      send: vi.fn(async () => ({ messageId: 'om_card_2' })),
      update: vi.fn(async () => undefined),
      replyText: vi.fn(async () => ({ messageId: 'om_txt_1' })),
      sendText: vi.fn(async () => ({ messageId: 'om_txt_2' })),
      replyInteractiveCard: vi.fn(async (input: { messageId: string; card: Record<string, unknown> }) => {
        interactiveCards.push(input);
        return { messageId: `om_proj_${interactiveCards.length}` };
      }),
      updateInteractiveCard: vi.fn(async () => ({ messageId: 'om_upd_1' })),
      listChatMessages: vi.fn(async () => ({ items: [] })),
      listChats: vi.fn(async () => ({ items: [] })),
      listChatMembers: vi.fn(async () => ({ items: [] }))
    } as unknown as LarkCardService;

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const summaryBoard = {
      project: {
        cwd: projectADir,
        name: 'proj-a',
        isGitRepo: false,
        exists: true,
        autoSummarize: true
      },
      summary: {
        cwd: projectADir,
        source: 'heuristic' as const,
        fingerprint: 'fp_1',
        summary: {
          headline: 'proj-a ok',
          stage: '开发中',
          activeWork: [],
          recentCompleted: [],
          keyDecisions: [],
          risks: [],
          nextSteps: []
        },
        updatedAt: '2026-01-01T00:00:00.000Z'
      },
      repoPulse: { isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] },
      stats: { totalSessions: 0, activeSessions: 0, completedTasks: 0, failedTasks: 0, pendingTasks: 0 },
      usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, turnCount: 0 },
      liveAlerts: [],
      llmConfigured: false
    };
    const fakeSummaries = {
      getBoard: vi.fn(async () => summaryBoard),
      refresh: vi.fn(async () => summaryBoard.summary)
    } as any;

    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      log,
      () => 0,
      'ou_bot_self',
      async () => false,
      mappings,
      configRepo,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { bindings, summaries: fakeSummaries }
    );

    const sendMsg = (messageId: string, chatId: string, text: string, senderOpenId = 'ou_alice') => {
      const ev: LarkMessageEvent = {
        messageId,
        chatId,
        chatType: 'p2p',
        messageType: 'text',
        content: JSON.stringify({ text }),
        senderOpenId,
        senderType: 'user',
        mentions: []
      };
      return coordinator.handle(ev, config);
    };

    // 1. Unbound chat falls back to default workspace
    await sendMsg('om_1', 'oc_unbound', 'hello default');
    await vi.waitFor(() => expect(started).toHaveLength(1));
    expect(started).toHaveLength(1);
    expect(started[0]?.cwd).toBe(defaultWorkspace);

    // 2. /project new creates & binds a new project without starting a session
    await sendMsg('om_2', 'oc_proj_chat', '/project new fresh-proj --agent claude');
    await vi.waitFor(() => expect(interactiveCards).toHaveLength(1));
    expect(started).toHaveLength(1);
    expect(interactiveCards).toHaveLength(1);
    const createdBinding = await bindings.getBinding(config.appId, 'oc_proj_chat');
    expect(createdBinding?.projectName).toBe('fresh-proj');
    expect(createdBinding?.defaultAgentId).toBe('claude');

    // 3. Normal message in bound chat routes to new project's cwd & agent
    await sendMsg('om_3', 'oc_proj_chat', 'build feature');
    await vi.waitFor(() => expect(started).toHaveLength(2));
    expect(started).toHaveLength(2);
    expect(started[1]).toEqual({ agentId: 'claude', cwd: createdBinding?.cwd });

    // 4. Non-owner allowlisted user (Bob) is blocked from mutating project bindings via command & card,
    //    but IS allowed to view status & view/refresh summary; stranger is blocked from summary too.
    await sendMsg('om_bob_new', 'oc_proj_chat', '/project new bob-hijack', 'ou_bob');
    await vi.waitFor(() => expect(service.sendText).toHaveBeenCalledWith({
      chatId: 'oc_proj_chat',
      text: expect.stringContaining('仅机器人创建者本人')
    }));
    expect((await bindings.getBinding(config.appId, 'oc_proj_chat'))?.projectName).toBe('fresh-proj');

    await sendMsg('om_bob_status', 'oc_proj_chat', '/project status', 'ou_bob');
    await vi.waitFor(() => expect(interactiveCards).toHaveLength(2));
    expect(interactiveCards).toHaveLength(2);

    const bobDeniedCard = await coordinator.handleAction(
      { action: 'project_bind', app_id: config.appId, chat_id: 'oc_proj_chat', chat_type: 'p2p', cwd: projectADir },
      'ou_bob',
      { openChatId: 'oc_proj_chat' }
    );
    expect(bobDeniedCard.type).toBe('warning');
    expect(bobDeniedCard.content).toContain('仅机器人创建者本人');

    const bobDeniedUnbind = await coordinator.handleAction(
      { action: 'project_unbind', app_id: config.appId, chat_id: 'oc_proj_chat' },
      'ou_bob',
      { openChatId: 'oc_proj_chat' }
    );
    expect(bobDeniedUnbind.type).toBe('warning');

    const bobSummaryOk = await coordinator.handleAction(
      { action: 'project_summary', app_id: config.appId, chat_id: 'oc_proj_chat', cwd: createdBinding!.cwd },
      'ou_bob',
      { openChatId: 'oc_proj_chat' }
    );
    expect(bobSummaryOk.type).toBe('success');

    const strangerSummaryDenied = await coordinator.handleAction(
      { action: 'project_summary', app_id: config.appId, chat_id: 'oc_proj_chat', cwd: createdBinding!.cwd },
      'ou_stranger',
      { openChatId: 'oc_proj_chat' }
    );
    expect(strangerSummaryDenied.type).toBe('warning');

    // Owner (Alice) CAN switch project via card callback
    const switched = await coordinator.handleAction(
      { action: 'project_bind', app_id: config.appId, chat_id: 'oc_proj_chat', chat_type: 'p2p', cwd: projectADir },
      'ou_alice',
      { openChatId: 'oc_proj_chat' }
    );
    expect(switched.type).toBe('success');
    expect(switched.card).toBeDefined();

    // 5. Next message stops old session and creates isolated session in proj-a
    await sendMsg('om_4', 'oc_proj_chat', 'inspect proj-a');
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(stopped).toContain('ses_2');
    expect(started).toHaveLength(3);
    expect(started[2]).toEqual({ agentId: 'codex', cwd: projectADir });
  });

  it('fails closed when getAppOwner is unavailable unless projectOwnerOpenId is explicitly configured', async () => {
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([{
      cwd: projectADir,
      name: 'proj-a',
      isGitRepo: false,
      exists: true,
      autoSummarize: true
    }]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    const configNoOwner = makeConfig({ workspace: defaultWorkspace, projectRootDir: rootDir });
    const configWithOwner = makeConfig({
      appId: 'cli_explicit_owner',
      workspace: defaultWorkspace,
      projectRootDir: rootDir,
      projectOwnerOpenId: 'ou_explicit_admin'
    });
    const configRepo = createMemoryConfigRepo([configNoOwner, configWithOwner]);

    const runtime: LarkRuntime = {
      async start() { return makeSession(); },
      async getSession() { return undefined; },
      async listProjects() { return adapter.listProjects(); },
      async send() { return {}; },
      async interrupt() { return undefined; },
      subscribe() { return () => undefined; }
    };
    const service = {
      getBotOpenId: vi.fn(async () => 'ou_bot_self'),
      getAppOwner: vi.fn(async () => { throw new Error('missing scope'); }),
      replyInteractiveCard: vi.fn(async () => ({ messageId: 'om_1' })),
      updateInteractiveCard: vi.fn(async () => ({ messageId: 'om_2' }))
    } as unknown as LarkCardService;
    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot_self',
      async () => false,
      mappings,
      configRepo,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { bindings }
    );

    // Without explicit projectOwnerOpenId and with failing getAppOwner -> fail closed
    const blocked = await coordinator.handleAction(
      { action: 'project_bind', app_id: configNoOwner.appId, chat_id: 'oc_c1', chat_type: 'group', cwd: projectADir },
      'ou_anyone',
      { openChatId: 'oc_c1' }
    );
    expect(blocked.type).toBe('warning');
    expect(blocked.content).toContain('无法识别飞书应用创建者身份');

    // With explicit projectOwnerOpenId -> only matching owner succeeds
    const nonOwnerBlocked = await coordinator.handleAction(
      { action: 'project_bind', app_id: configWithOwner.appId, chat_id: 'oc_c2', chat_type: 'group', cwd: projectADir },
      'ou_other',
      { openChatId: 'oc_c2' }
    );
    expect(nonOwnerBlocked.type).toBe('warning');

    const ownerAllowed = await coordinator.handleAction(
      { action: 'project_bind', app_id: configWithOwner.appId, chat_id: 'oc_c2', chat_type: 'group', cwd: projectADir },
      'ou_explicit_admin',
      { openChatId: 'oc_c2' }
    );
    expect(ownerAllowed.type).toBe('success');

    // Scheme A conflict card action: project_create_and_bind is also owner-only and creates suffixed project
    const nonOwnerCreate = await coordinator.handleAction(
      { action: 'project_create_and_bind', app_id: configWithOwner.appId, chat_id: 'oc_c2', chat_type: 'group', project_name: 'proj-a-2' },
      'ou_other',
      { openChatId: 'oc_c2' }
    );
    expect(nonOwnerCreate.type).toBe('warning');

    const ownerCreate = await coordinator.handleAction(
      { action: 'project_create_and_bind', app_id: configWithOwner.appId, chat_id: 'oc_c2', chat_type: 'group', project_name: 'proj-a-2' },
      'ou_explicit_admin',
      { openChatId: 'oc_c2' }
    );
    expect(ownerCreate.type).toBe('success');
    expect((await bindings.getBinding(configWithOwner.appId, 'oc_c2'))?.projectName).toBe('proj-a-2');
  });

  it('keeps public group cards free of candidate project lists and serves searchable dropdown panel only to owner via ephemeral card', async () => {
    const mappings = createMemoryMappings();
    const secretProjectDir = join(rootDir, 'secret-finance-repo');
    const betaProjectDir = join(rootDir, 'beta-payment-service');
    await mkdir(secretProjectDir, { recursive: true });
    await mkdir(betaProjectDir, { recursive: true });
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: true },
      { cwd: secretProjectDir, name: 'secret-finance-repo', isGitRepo: false, exists: true, autoSummarize: true },
      { cwd: betaProjectDir, name: 'beta-payment-service', isGitRepo: false, exists: true, autoSummarize: true }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    const config = makeConfig({
      appId: 'cli_privacy',
      workspace: defaultWorkspace,
      projectRootDir: rootDir,
      projectOwnerOpenId: 'ou_owner',
      allowedUsers: [
        { openId: 'ou_owner', name: 'Owner' },
        { openId: 'ou_teammate', name: 'Teammate' }
      ]
    });
    const configRepo = createMemoryConfigRepo([config]);
    const ephemeralCalls: Array<{ chatId: string; openId: string; card: Record<string, unknown> }> = [];
    const replyCalls: Array<{ messageId: string; card: Record<string, unknown> }> = [];

    const runtime: LarkRuntime = {
      async start() { throw new Error('unexpected start'); },
      async getSession() { return undefined; },
      async listSessions() { return []; },
      async listProjects() { return adapter.listProjects(); },
      async send() { return {}; },
      async interrupt() { return undefined; },
      subscribe() { return () => undefined; }
    };
    const service = {
      getBotOpenId: vi.fn(async () => 'ou_bot_self'),
      getAppOwner: vi.fn(async () => ({ openId: 'ou_owner' })),
      replyInteractiveCard: vi.fn(async (input: { messageId: string; card: Record<string, unknown> }) => {
        replyCalls.push(input);
        return { messageId: `om_reply_${replyCalls.length}` };
      }),
      sendEphemeralCard: vi.fn(async (input: { chatId: string; openId: string; card: Record<string, unknown> }) => {
        ephemeralCalls.push(input);
        return { messageId: `om_eph_${ephemeralCalls.length}` };
      }),
      updateInteractiveCard: vi.fn(async () => ({ messageId: 'om_upd' }))
    } as unknown as LarkCardService;
    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot_self',
      async () => false,
      mappings,
      configRepo,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { bindings }
    );

    // 1. Public group picker card NEVER exposes other local project names or input/select controls
    const groupPublicCard = buildProjectPickerCard({
      appId: config.appId,
      chatId: 'oc_grp',
      chatType: 'group',
      projects: await adapter.listProjects(),
      config,
      showCandidateProjects: true
    });
    const groupPublicJson = JSON.stringify(groupPublicCard);
    expect(groupPublicJson).not.toContain('secret-finance-repo');
    expect(groupPublicJson).not.toContain('beta-payment-service');
    expect(groupPublicJson).not.toContain('select_static');
    expect(groupPublicJson).not.toContain('"tag":"input"');

    // 2. Non-owner clicking project_manage / project_filter / project_bind_select is blocked
    const nonOwnerManage = await coordinator.handleAction(
      { action: 'project_manage', app_id: config.appId, chat_id: 'oc_grp', chat_type: 'group' },
      'ou_teammate',
      { openChatId: 'oc_grp' }
    );
    expect(nonOwnerManage.type).toBe('warning');
    expect(ephemeralCalls).toHaveLength(0);

    // 3. Owner clicking project_manage in group receives ephemeral card with search input + select_static dropdown
    const ownerManage = await coordinator.handleAction(
      { action: 'project_manage', app_id: config.appId, chat_id: 'oc_grp', chat_type: 'group' },
      'ou_owner',
      { openChatId: 'oc_grp' }
    );
    expect(ownerManage.type).toBe('success');
    expect(ephemeralCalls).toHaveLength(1);
    expect(ephemeralCalls[0]?.openId).toBe('ou_owner');
    const ephJson = JSON.stringify(ephemeralCalls[0]?.card);
    expect(ephJson).toContain('"tag":"input"');
    expect(ephJson).toContain('"tag":"select_static"');
    expect(ephJson).toContain('beta-payment-service');
    expect(ephJson).toContain('secret-finance-repo');

    // 4. Owner filtering by keyword narrows the select_static options in-place
    const filtered = await coordinator.handleAction(
      { action: 'project_filter', app_id: config.appId, chat_id: 'oc_grp', chat_type: 'group', ephemeral: true },
      'ou_owner',
      { openChatId: 'oc_grp', formValue: { keyword: 'payment' } }
    );
    expect(filtered.type).toBe('info');
    const filteredJson = JSON.stringify(filtered.card);
    expect(filteredJson).toContain('beta-payment-service');
    expect(filteredJson).not.toContain('secret-finance-repo');

    // 5. Owner selecting an option from select_static binds the project cleanly
    const selected = await coordinator.handleAction(
      { action: 'project_bind_select', app_id: config.appId, chat_id: 'oc_grp', chat_type: 'group', ephemeral: true },
      'ou_owner',
      { openChatId: 'oc_grp', formValue: { project_key: projectOptionKey(betaProjectDir) } }
    );
    expect(selected.type).toBe('success');
    expect((await bindings.getBinding(config.appId, 'oc_grp'))?.projectName).toBe('beta-payment-service');

    // 6. Owner panel card uses short deterministic option values (<= 20 chars) safe for Feishu Schema 2.0
    const ownerPanel = buildProjectOwnerPanelCard({
      appId: config.appId,
      chatId: 'oc_grp',
      chatType: 'group',
      projects: await adapter.listProjects(),
      config,
      ephemeral: true
    });
    expect(projectOptionKey(betaProjectDir).length).toBeLessThanOrEqual(20);
    expect(JSON.stringify(ownerPanel)).toContain(projectOptionKey(betaProjectDir));
  });

  it('rebinds across projects cleanly on real SQLite without UNIQUE violation and prevents unbind resurrection', async () => {
    const projectBDir = join(rootDir, 'proj-b');
    await mkdir(projectBDir, { recursive: true });
    const repos = createRepositories(':memory:');
    try {
      const { adapter } = makeProjectAdapter([
        { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: true },
        { cwd: projectBDir, name: 'proj-b', isGitRepo: false, exists: true, autoSummarize: true }
      ]);
      const bindings = new LarkProjectBindingService(repos.channelMappings, adapter);

      const first = await bindings.bindExistingPath({
        appId: 'cli_sqlite',
        chatId: 'oc_switch',
        chatType: 'group',
        cwd: projectADir,
        allowArbitraryPath: true
      });
      expect(first.binding.projectName).toBe('proj-a');

      // Rebinding the same chat to Project B must reuse mapping id and succeed under SQLite UNIQUE(channel, external_id)
      const second = await bindings.bindExistingPath({
        appId: 'cli_sqlite',
        chatId: 'oc_switch',
        chatType: 'group',
        cwd: projectBDir,
        allowArbitraryPath: true
      });
      expect(second.binding.projectName).toBe('proj-b');
      expect((await bindings.getBinding('cli_sqlite', 'oc_switch'))?.cwd).toBe(projectBDir);

      // Concurrent rebind (same mapping id, changed extra) vs updateChatName must NOT clobber the new project's cwd
      const originalUpdateExtra = repos.channelMappings.updateExtra!.bind(repos.channelMappings);
      const spyRebindRace = vi.spyOn(repos.channelMappings, 'updateExtra').mockImplementationOnce(async (ch, ext, expectedId, expectedExtra, extra) => {
        await bindings.bindExistingPath({
          appId: 'cli_sqlite',
          chatId: 'oc_switch',
          chatType: 'group',
          cwd: projectADir,
          allowArbitraryPath: true
        });
        return originalUpdateExtra(ch, ext, expectedId, expectedExtra, extra);
      });
      const clobbered = await bindings.updateChatName('cli_sqlite', 'oc_switch', 'Stale Name For B');
      expect(spyRebindRace).toHaveBeenCalledTimes(1);
      expect(clobbered).toBeUndefined();
      expect((await bindings.getBinding('cli_sqlite', 'oc_switch'))?.cwd).toBe(projectADir);

      // Concurrent unbind vs updateChatName / updateSyncWebTurns must NOT resurrect a deleted binding
      const spyUnbindRace = vi.spyOn(repos.channelMappings, 'updateExtra').mockImplementationOnce(async (ch, ext, expectedId, expectedExtra, extra) => {
        await bindings.unbind('cli_sqlite', 'oc_switch');
        return originalUpdateExtra(ch, ext, expectedId, expectedExtra, extra);
      });
      const updated = await bindings.updateChatName('cli_sqlite', 'oc_switch', 'Late Group Name');
      expect(spyUnbindRace).toHaveBeenCalledTimes(2);
      expect(updated).toBeUndefined();
      expect(await bindings.getBinding('cli_sqlite', 'oc_switch')).toBeUndefined();
    } finally {
      repos.close();
    }
  });

  it('enforces hardGateEnabled readiness before committing a project binding', async () => {
    const projectBDir = join(rootDir, 'proj-b-hg');
    await mkdir(projectBDir, { recursive: true });
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: true, defaultAgentId: 'unsupported-agent' },
      { cwd: projectBDir, name: 'proj-b', isGitRepo: false, exists: true, autoSummarize: true, defaultAgentId: 'codex' }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    const botConfig = { hardGateEnabled: true, defaultAgentId: 'codex' };

    // Project A's own defaultAgentId does not support workspace PreToolUse hooks -> binding must be rejected before saving
    await expect(bindings.bindExistingPath({
      appId: 'cli_hardgate',
      chatId: 'oc_hg',
      chatType: 'group',
      cwd: projectADir,
      allowArbitraryPath: true,
      botConfig
    })).rejects.toMatchObject({ code: 'HARD_GATE_NOT_READY', statusCode: 409 });
    expect(await bindings.getBinding('cli_hardgate', 'oc_hg')).toBeUndefined();

    // Project B uses supported codex agent -> hook is installed and binding succeeds
    const ok = await bindings.bindExistingPath({
      appId: 'cli_hardgate',
      chatId: 'oc_hg',
      chatType: 'group',
      cwd: projectBDir,
      allowArbitraryPath: true,
      botConfig
    });
    expect(ok.binding.projectName).toBe('proj-b');
    expect((await larkHookStatus('codex', projectBDir)).installed).toBe(true);
  });

  it('routes group conflict and ambiguous cards through ownerPanelCard + ephemeralOnly without leaking candidate names publicly', async () => {
    const mappings = createMemoryMappings();
    const alpha1 = join(rootDir, 'alpha-secret-one');
    const alpha2 = join(rootDir, 'alpha-secret-two');
    await mkdir(alpha1, { recursive: true });
    await mkdir(alpha2, { recursive: true });
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: true },
      { cwd: alpha1, name: 'alpha-secret-one', isGitRepo: false, exists: true, autoSummarize: true },
      { cwd: alpha2, name: 'alpha-secret-two', isGitRepo: false, exists: true, autoSummarize: true }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    const config = makeConfig({ appId: 'cli_priv_err', projectRootDir: rootDir });

    const conflictRes = await executeLarkProjectCommand({
      command: { kind: 'new', name: 'proj-a' },
      config,
      chatId: 'oc_grp_priv',
      chatType: 'group',
      operatorOpenId: 'ou_owner',
      isProjectOwner: true,
      allowArbitraryPath: true,
      bindings,
      listProjects: () => adapter.listProjects()
    });
    expect(conflictRes.ephemeralOnly).toBe(true);
    expect(conflictRes.ownerPanelCard).toBeDefined();
    expect(JSON.stringify(conflictRes.card)).not.toContain('alpha-secret-one');
    expect(JSON.stringify(conflictRes.card)).not.toContain(projectADir);

    const ambigRes = await executeLarkProjectCommand({
      command: { kind: 'bind', target: 'alpha' },
      config,
      chatId: 'oc_grp_priv',
      chatType: 'group',
      operatorOpenId: 'ou_owner',
      isProjectOwner: true,
      allowArbitraryPath: true,
      bindings,
      listProjects: () => adapter.listProjects()
    });
    expect(ambigRes.ephemeralOnly).toBe(true);
    expect(ambigRes.ownerPanelCard).toBeDefined();
    expect(JSON.stringify(ambigRes.card)).not.toContain('alpha-secret-one');
    expect(JSON.stringify(ambigRes.card)).not.toContain('alpha-secret-two');
  });

  it('rejects stale project_summary card actions after unbind or rebind', async () => {
    const projectBDir = join(rootDir, 'proj-b-stale');
    await mkdir(projectBDir, { recursive: true });
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: true },
      { cwd: projectBDir, name: 'proj-b', isGitRepo: false, exists: true, autoSummarize: true }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    await bindings.bindExistingPath({
      appId: 'cli_stale',
      chatId: 'oc_stale',
      chatType: 'group',
      cwd: projectBDir,
      allowArbitraryPath: true
    });
    const config = makeConfig({ appId: 'cli_stale', workspace: '', projectOwnerOpenId: 'ou_owner' });
    const configRepo = createMemoryConfigRepo([config]);
    const getBoard = vi.fn();
    const coordinator = new LarkMessageCoordinator(
      {
        async start() { throw new Error('unused'); },
        async getSession() { return undefined; },
        async listSessions() { return []; },
        async listProjects() { return adapter.listProjects(); },
        async send() { return {}; },
        async interrupt() { return undefined; },
        subscribe() { return () => undefined; }
      },
      { getBotOpenId: vi.fn(async () => 'ou_bot') } as unknown as LarkCardService,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      async () => false,
      mappings,
      configRepo,
      undefined, undefined, undefined, undefined, 0, undefined, undefined, undefined, undefined, undefined, undefined,
      { bindings, summaries: { getBoard, refresh: vi.fn() } as any }
    );

    // Card still points to projectADir while chat is now bound to projectBDir -> must be rejected
    const staleRebound = await coordinator.handleAction(
      { action: 'project_summary', app_id: config.appId, chat_id: 'oc_stale', cwd: projectADir },
      'ou_owner',
      { openChatId: 'oc_stale' }
    );
    expect(staleRebound.type).toBe('warning');
    expect(getBoard).not.toHaveBeenCalled();

    // After unbind (and empty bot workspace), old card must also be rejected
    await bindings.unbind(config.appId, 'oc_stale');
    const staleUnbound = await coordinator.handleAction(
      { action: 'project_summary', app_id: config.appId, chat_id: 'oc_stale', cwd: projectBDir },
      'ou_owner',
      { openChatId: 'oc_stale' }
    );
    expect(staleUnbound.type).toBe('warning');
    expect(getBoard).not.toHaveBeenCalled();
  });

  it('does not leak bot defaultModel across switched project agents and does not reuse old bound project session when unbound with empty workspace', async () => {
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: true, defaultAgentId: 'claude' }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    await bindings.bindExistingPath({
      appId: 'cli_agent_model',
      chatId: 'oc_am',
      chatType: 'group',
      cwd: projectADir,
      allowArbitraryPath: true
    });

    const config = makeConfig({
      appId: 'cli_agent_model',
      workspace: '',
      defaultAgentId: 'codex',
      defaultModel: 'o3-pro',
      defaultReasoningEffort: 'high'
    });
    const startedInputs: Array<{ agentId: string; cwd?: string; model?: string; reasoningEffort?: string }> = [];
    const oldProjectSession: Session = {
      id: 'ses_old_proj',
      agentId: 'codex',
      state: 'idle',
      cwd: projectADir,
      source: 'lark',
      sourceId: 'cli_agent_model:oc_am:group:chat',
      permissionMode: 'full-trust',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const runtime: LarkRuntime = {
      async start(input) {
        startedInputs.push({ agentId: input.agentId, cwd: input.cwd, model: input.model, reasoningEffort: input.reasoningEffort });
        return {
          id: `ses_${startedInputs.length}`,
          agentId: input.agentId,
          state: 'idle',
          cwd: input.cwd ?? defaultWorkspace,
          source: input.source,
          sourceId: input.sourceId,
          permissionMode: 'full-trust',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
      },
      async getSession() { return undefined; },
      async listSessions() { return [oldProjectSession]; },
      async listProjects() { return adapter.listProjects(); },
      async listAgents() { return [{ id: 'codex', name: 'Codex', command: 'codex', args: [], cwd: defaultWorkspace }]; },
      async send() { return {}; },
      async interrupt() { return undefined; },
      subscribe() { return () => undefined; }
    };
    const service = {
      getBotOpenId: vi.fn(async () => 'ou_bot'),
      addReaction: vi.fn(async () => ({ reactionId: 'r1' })),
      deleteReaction: vi.fn(async () => undefined),
      send: vi.fn(async () => ({ messageId: 'om_1' })),
      update: vi.fn(async () => ({ messageId: 'om_1' })),
      reply: vi.fn(async () => ({ messageId: 'om_1' }))
    } as unknown as LarkCardService;
    const coordinator = new LarkMessageCoordinator(
      runtime,
      service,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      async () => false,
      mappings,
      createMemoryConfigRepo([config]),
      undefined, undefined, undefined, undefined, 0, undefined, undefined, undefined, undefined, undefined, undefined,
      { bindings }
    );

    // 1. Bound to projectADir with project.defaultAgentId='claude' -> must NOT pass codex's o3-pro / high
    await coordinator.handle({
      messageId: 'om_m1',
      chatId: 'oc_am',
      chatType: 'group',
      senderOpenId: 'ou_u1',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 检查代码' }),
      mentions: [{ key: '@bot', name: 'bot', openId: 'ou_bot' }]
    }, config);
    await vi.waitFor(() => expect(startedInputs).toHaveLength(1));
    expect(startedInputs[0]).toEqual({ agentId: 'claude', cwd: projectADir, model: undefined, reasoningEffort: undefined });

    // 2. Unbind + fresh coordinator (simulating daemon restart) with empty bot workspace -> must NOT reuse oldProjectSession (cwd=projectADir)
    await bindings.unbind(config.appId, 'oc_am');
    const restartedCoordinator = new LarkMessageCoordinator(
      runtime,
      service,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      async () => false,
      mappings,
      createMemoryConfigRepo([config]),
      undefined, undefined, undefined, undefined, 0, undefined, undefined, undefined, undefined, undefined, undefined,
      { bindings }
    );
    await restartedCoordinator.handle({
      messageId: 'om_m2',
      chatId: 'oc_am',
      chatType: 'group',
      senderOpenId: 'ou_u1',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot 回到默认目录' }),
      mentions: [{ key: '@bot', name: 'bot', openId: 'ou_bot' }]
    }, config);
    await vi.waitFor(() => expect(startedInputs).toHaveLength(2));
    expect(startedInputs[1]).toEqual({ agentId: 'codex', cwd: undefined, model: 'o3-pro', reasoningEffort: 'high' });
  });

  it('does not overwrite shared project defaultAgentId when binding an already-registered project with an explicit agent', async () => {
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: true, defaultAgentId: 'codex' }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);

    // 1. Even when hardGateEnabled rejects binding with an unsupported agent, shared project metadata stays 'codex'
    await expect(bindings.bindExistingPath({
      appId: 'cli_shared_meta',
      chatId: 'oc_sm_1',
      chatType: 'group',
      cwd: projectADir,
      defaultAgentId: 'unsupported-agent',
      allowArbitraryPath: true,
      botConfig: { hardGateEnabled: true, defaultAgentId: 'codex' }
    })).rejects.toMatchObject({ code: 'HARD_GATE_NOT_READY' });
    expect((await adapter.listProjects())[0]?.defaultAgentId).toBe('codex');

    // 2. Successful bind with explicit defaultAgentId scopes the override strictly to this chat binding
    const ok = await bindings.bindExistingPath({
      appId: 'cli_shared_meta',
      chatId: 'oc_sm_2',
      chatType: 'group',
      cwd: projectADir,
      defaultAgentId: 'claude',
      allowArbitraryPath: true
    });
    expect(ok.binding.defaultAgentId).toBe('claude');
    expect((await adapter.listProjects())[0]?.defaultAgentId).toBe('codex');
  });

  it('skips async summary card write-back if chat unbinds or rebinds while refresh is in flight', async () => {
    const projectBDir = join(rootDir, 'proj-b-toctou');
    await mkdir(projectBDir, { recursive: true });
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: true },
      { cwd: projectBDir, name: 'proj-b', isGitRepo: false, exists: true, autoSummarize: true }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    await bindings.bindExistingPath({
      appId: 'cli_toctou',
      chatId: 'oc_toctou',
      chatType: 'group',
      cwd: projectADir,
      allowArbitraryPath: true
    });
    const config = makeConfig({ appId: 'cli_toctou', workspace: '', projectOwnerOpenId: 'ou_owner' });
    let resolveRefresh!: () => void;
    const refresh = vi.fn(() => new Promise<void>(resolve => { resolveRefresh = resolve; }));
    const getBoard = vi.fn(async () => ({ project: { cwd: projectADir, name: 'proj-a' } }));
    const updateInteractiveCard = vi.fn(async () => ({ messageId: 'om_card_1' }));
    const coordinator = new LarkMessageCoordinator(
      {
        async start() { throw new Error('unused'); },
        async getSession() { return undefined; },
        async listSessions() { return []; },
        async listProjects() { return adapter.listProjects(); },
        async send() { return {}; },
        async interrupt() { return undefined; },
        subscribe() { return () => undefined; }
      },
      { getBotOpenId: vi.fn(async () => 'ou_bot'), updateInteractiveCard } as unknown as LarkCardService,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      async () => false,
      mappings,
      createMemoryConfigRepo([config]),
      undefined, undefined, undefined, undefined, 0, undefined, undefined, undefined, undefined, undefined, undefined,
      { bindings, summaries: { getBoard, refresh } as any }
    );

    const actionRes = await coordinator.handleAction(
      { action: 'project_summary_refresh', app_id: config.appId, chat_id: 'oc_toctou', cwd: projectADir },
      'ou_owner',
      { openChatId: 'oc_toctou', openMessageId: 'om_card_1' }
    );
    expect(actionRes.type).toBe('info');
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

    // Unbind while refresh is still in flight, then finish refresh
    await bindings.unbind(config.appId, 'oc_toctou');
    resolveRefresh();
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(getBoard).not.toHaveBeenCalled();
    expect(updateInteractiveCard).not.toHaveBeenCalled();
  });

  it('blocks Lark /project summary --refresh from launching ACP runOnce when hardGateEnabled hook is missing', async () => {
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: true }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    await bindings.bindExistingPath({
      appId: 'cli_sum_hg',
      chatId: 'oc_sum_hg',
      chatType: 'p2p',
      cwd: projectADir,
      allowArbitraryPath: true
    });
    const config = makeConfig({
      appId: 'cli_sum_hg',
      workspace: '',
      gateEnabled: true,
      hardGateEnabled: true,
      defaultAgentId: 'codex',
      projectOwnerOpenId: 'ou_owner'
    });
    const runOnce = vi.fn();
    const refresh = vi.fn(async (_cwd: string, opts?: { beforeAcpRun?: (input: { agentId: string; cwd: string }) => Promise<void> }) => {
      if (opts?.beforeAcpRun) {
        await opts.beforeAcpRun({ agentId: 'codex', cwd: projectADir });
      }
      await runOnce();
    });
    const sendCard = vi.fn(async () => ({ messageId: 'om_fail' }));
    const coordinator = new LarkMessageCoordinator(
      {
        async start() { throw new Error('unused'); },
        async getSession() { return undefined; },
        async listSessions() { return []; },
        async listProjects() { return adapter.listProjects(); },
        async send() { return {}; },
        async interrupt() { return undefined; },
        subscribe() { return () => undefined; }
      },
      {
        getBotOpenId: vi.fn(async () => 'ou_bot'),
        addReaction: vi.fn(async () => ({ reactionId: 'r1' })),
        deleteReaction: vi.fn(async () => undefined),
        send: sendCard,
        reply: sendCard,
        replyInteractiveCard: sendCard,
        update: vi.fn(async () => ({ messageId: 'om_fail' }))
      } as unknown as LarkCardService,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      async () => false,
      mappings,
      createMemoryConfigRepo([config]),
      undefined, undefined, undefined, undefined, 0, undefined, undefined, undefined, undefined, undefined, undefined,
      { bindings, summaries: { getBoard: vi.fn(), refresh } as any }
    );

    await coordinator.handle({
      messageId: 'om_sum_refresh',
      chatId: 'oc_sum_hg',
      chatType: 'p2p',
      senderOpenId: 'ou_owner',
      messageType: 'text',
      content: JSON.stringify({ text: '/project summary --refresh' }),
      mentions: []
    }, config);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 20));
    // Hook is not installed in projectADir -> beforeAcpRun MUST throw and prevent runOnce from launching
    expect(runOnce).not.toHaveBeenCalled();
  });

  it('passes non-authorized execution riskPolicy for summary refresh even when PreToolUse hook is already installed', async () => {
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: false }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    await bindings.bindExistingPath({
      appId: 'cli_sum_policy',
      chatId: 'oc_sum_policy',
      chatType: 'group',
      cwd: projectADir,
      allowArbitraryPath: true
    });
    const config = makeConfig({
      appId: 'cli_sum_policy',
      workspace: '',
      gateEnabled: true,
      hardGateEnabled: true,
      allowedUsers: [{ openId: 'ou_restricted', name: 'Member' }],
      highRiskAllowedUsers: [{ openId: 'ou_admin', name: 'Admin' }],
      highRiskPattern: 'rm\\s+-rf|git\\s+push',
      defaultAgentId: 'codex',
      projectOwnerOpenId: 'ou_admin'
    });
    const refreshCalls: Array<{ cwd: string; opts?: Record<string, unknown> }> = [];
    const refresh = vi.fn(async (cwd: string, opts?: Record<string, unknown>) => {
      refreshCalls.push({ cwd, opts });
    });
    const getBoard = vi.fn(async () => ({
      project: { id: `local:${projectADir}`, name: 'proj-a', cwd: projectADir, exists: true, createdAt: '', updatedAt: '' },
      summary: { projectId: `local:${projectADir}`, cwd: projectADir, revision: 1, status: 'idle', source: 'acp', summary: { headline: 'ok', activeWork: [], blockers: [], recentCompleted: [], keyDecisions: [], nextSteps: [] }, createdAt: '', updatedAt: '' },
      repoPulse: { isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] },
      stats: { totalSessions: 0, activeSessions: 0, runningSessions: 0, waitingPermissionSessions: 0, failedSessions: 0, totalTasks: 0, completedTasks: 0, agentBreakdown: [] },
      usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalTokens: 0, costUsd: 0 },
      liveAlerts: [],
      llmConfigured: false
    }));
    const sendCard = vi.fn(async () => ({ messageId: 'om_sum_ok' }));
    const updateInteractiveCard = vi.fn(async () => ({ messageId: 'om_sum_ok' }));
    const coordinator = new LarkMessageCoordinator(
      {
        async start() { throw new Error('unused'); },
        async getSession() { return undefined; },
        async listSessions() { return []; },
        async listProjects() { return adapter.listProjects(); },
        async send() { return {}; },
        async interrupt() { return undefined; },
        subscribe() { return () => undefined; }
      },
      {
        getBotOpenId: vi.fn(async () => 'ou_bot'),
        addReaction: vi.fn(async () => ({ reactionId: 'r1' })),
        deleteReaction: vi.fn(async () => undefined),
        send: sendCard,
        reply: sendCard,
        replyInteractiveCard: sendCard,
        update: vi.fn(async () => ({ messageId: 'om_sum_ok' })),
        updateInteractiveCard
      } as unknown as LarkCardService,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      async () => false,
      mappings,
      createMemoryConfigRepo([config]),
      undefined, undefined, undefined, undefined, 0, undefined, undefined, undefined, undefined, undefined, undefined,
      { bindings, summaries: { getBoard, refresh } as any }
    );

    // 1. Slash command /project summary --refresh by restricted member passes riskPolicy(enabled=true, authorized=false)
    await coordinator.handle({
      messageId: 'om_sum_restricted_cmd',
      chatId: 'oc_sum_policy',
      chatType: 'group',
      senderOpenId: 'ou_restricted',
      messageType: 'text',
      content: JSON.stringify({ text: '@bot /project summary --refresh' }),
      mentions: [{ key: '@bot', name: 'bot', openId: 'ou_bot' }]
    }, config);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(refreshCalls[0]?.opts?.riskPolicy).toMatchObject({
      enabled: true,
      authorized: false,
      pattern: 'rm\\s+-rf|git\\s+push'
    });

    // 2. Card button project_summary_refresh by restricted member also passes riskPolicy(enabled=true, authorized=false)
    await coordinator.handleAction(
      { action: 'project_summary_refresh', app_id: config.appId, chat_id: 'oc_sum_policy', cwd: projectADir },
      'ou_restricted',
      { openChatId: 'oc_sum_policy', openMessageId: 'om_sum_ok' }
    );
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    expect(refreshCalls[1]?.opts?.riskPolicy).toMatchObject({
      enabled: true,
      authorized: false,
      pattern: 'rm\\s+-rf|git\\s+push'
    });
  });

  it('rejects /project summary --refresh output and late getBoard write-back when chat unbinds or rebinds mid-flight (TOCTOU)', async () => {
    const projectBDir = join(rootDir, 'proj-b-toctou2');
    await mkdir(projectBDir, { recursive: true });
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: false },
      { cwd: projectBDir, name: 'proj-b', isGitRepo: false, exists: true, autoSummarize: false }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    const config = makeConfig({ appId: 'cli_toctou2', workspace: '', projectOwnerOpenId: 'ou_owner' });
    await bindings.bindExistingPath({
      appId: config.appId,
      chatId: 'oc_cmd_toctou',
      chatType: 'group',
      cwd: projectADir,
      allowArbitraryPath: true
    });

    // 1. Slash command /project summary --refresh: unbind during refresh -> must NOT return old project's summary card
    const cmdResult = await executeLarkProjectCommand({
      command: { kind: 'summary', refresh: true },
      config,
      chatId: 'oc_cmd_toctou',
      chatType: 'group',
      operatorOpenId: 'ou_owner',
      isProjectOwner: true,
      allowArbitraryPath: true,
      bindings,
      listProjects: () => adapter.listProjects(),
      getProjectSummary: vi.fn(),
      refreshProjectSummary: async () => {
        await bindings.unbind(config.appId, 'oc_cmd_toctou');
        return { project: { name: 'proj-a', cwd: projectADir } } as any;
      }
    });
    expect(cmdResult.ok).toBe(false);
    expect(JSON.stringify(cmdResult.card)).toContain('项目绑定已变更');
    expect(JSON.stringify(cmdResult.card)).not.toContain(projectADir);

    // 2. Card button project_summary_refresh: unbind DURING getBoard() (after refresh passed) -> must NOT updateInteractiveCard
    await bindings.bindExistingPath({
      appId: config.appId,
      chatId: 'oc_board_toctou',
      chatType: 'group',
      cwd: projectADir,
      allowArbitraryPath: true
    });
    let resolveBoard!: (val: any) => void;
    const getBoard = vi.fn(() => new Promise(resolve => { resolveBoard = resolve; }));
    const updateInteractiveCard = vi.fn(async () => ({ messageId: 'om_card_2' }));
    const coordinator = new LarkMessageCoordinator(
      {
        async start() { throw new Error('unused'); },
        async getSession() { return undefined; },
        async listSessions() { return []; },
        async listProjects() { return adapter.listProjects(); },
        async send() { return {}; },
        async interrupt() { return undefined; },
        subscribe() { return () => undefined; }
      },
      { getBotOpenId: vi.fn(async () => 'ou_bot'), updateInteractiveCard } as unknown as LarkCardService,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      async () => false,
      mappings,
      createMemoryConfigRepo([config]),
      undefined, undefined, undefined, undefined, 0, undefined, undefined, undefined, undefined, undefined, undefined,
      { bindings, summaries: { getBoard, refresh: vi.fn(async () => undefined) } as any }
    );
    await coordinator.handleAction(
      { action: 'project_summary_refresh', app_id: config.appId, chat_id: 'oc_board_toctou', cwd: projectADir },
      'ou_owner',
      { openChatId: 'oc_board_toctou', openMessageId: 'om_card_2' }
    );
    await vi.waitFor(() => expect(getBoard).toHaveBeenCalledTimes(1));
    await bindings.unbind(config.appId, 'oc_board_toctou');
    resolveBoard({ project: { name: 'proj-a', cwd: projectADir }, summary: { summary: { headline: 'stale', activeWork: [], blockers: [], recentCompleted: [], keyDecisions: [], nextSteps: [] } }, repoPulse: { isGitRepo: false, dirtyCount: 0, dirtyFiles: [], recentCommits: [] }, stats: { activeSessions: 0, completedTasks: 0 }, usage: { totalTokens: 0, costUsd: 0 }, liveAlerts: [] });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(updateInteractiveCard).not.toHaveBeenCalled();
  });

  it('prevents concurrent createAndBind from deleting winner directory, rolls back registerProject/saveBinding failures cleanly, and supports atomic SQLite upsertByExternal', async () => {
    const repos = createRepositories(':memory:');
    try {
      const registered = new Map<string, ProjectRecord>();
      const adapter: LarkProjectRuntimeAdapter = {
        async listProjects() { return [...registered.values()]; },
        async registerProject(rawPath, meta) {
          const cwd = String(rawPath);
          const existing = registered.get(cwd);
          if (existing) return { project: existing, created: false };
          const rec: ProjectRecord = {
            id: `local:${cwd}`,
            machineId: 'local',
            name: meta?.name ?? basename(cwd),
            cwd,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };
          registered.set(cwd, rec);
          return { project: rec, created: true };
        },
        async removeProject(cwd) {
          registered.delete(cwd);
        }
      };
      const bindings = new LarkProjectBindingService(repos.channelMappings, adapter);
      const botConfig = { projectRootDir: rootDir, hardGateEnabled: false, defaultAgentId: 'codex' };

      // 1. Concurrent createAndBind with same projectName: one wins, loser throws conflict without deleting winner's dir
      const results = await Promise.allSettled([
        bindings.createAndBind({ appId: 'cli_race', chatId: 'oc_race_1', chatType: 'group', projectName: 'race-proj', botConfig }),
        bindings.createAndBind({ appId: 'cli_race', chatId: 'oc_race_2', chatType: 'group', projectName: 'race-proj', botConfig })
      ]);
      const fulfilled = results.filter(r => r.status === 'fulfilled');
      const rejected = results.filter(r => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(LarkProjectNameConflictError);
      const winnerDir = (fulfilled[0] as PromiseFulfilledResult<any>).value.project.cwd;
      expect(existsSync(winnerDir)).toBe(true);

      // 2. When saveBinding fails after hardGate installed hooks + registerProject, directory (with hooks) & project record are rolled back
      const failingMappings = {
        ...repos.channelMappings,
        upsertByExternal: async () => { throw new Error('DB_WRITE_FAIL'); },
        save: async () => { throw new Error('DB_WRITE_FAIL'); }
      };
      const rollbackBindings = new LarkProjectBindingService(failingMappings, adapter);
      await expect(rollbackBindings.createAndBind({
        appId: 'cli_rb',
        chatId: 'oc_rb',
        chatType: 'group',
        projectName: 'rollback-hook-proj',
        botConfig: { projectRootDir: rootDir, hardGateEnabled: true, defaultAgentId: 'codex' }
      })).rejects.toThrow('DB_WRITE_FAIL');
      expect(existsSync(join(rootDir, 'rollback-hook-proj'))).toBe(false);
      expect([...registered.keys()].some(p => p.endsWith('rollback-hook-proj'))).toBe(false);

      // 3. bindExistingPath rolls back newly registered project if saveBinding throws
      const unregDir = join(rootDir, 'unreg-rollback');
      await mkdir(unregDir, { recursive: true });
      await expect(rollbackBindings.bindExistingPath({
        appId: 'cli_rb',
        chatId: 'oc_rb_existing',
        chatType: 'group',
        cwd: unregDir,
        allowArbitraryPath: true
      })).rejects.toThrow('DB_WRITE_FAIL');
      expect(registered.has(unregDir)).toBe(false);

      // 4. Concurrent first-time saveBinding on same (appId, chatId) succeeds atomically via upsertByExternal
      await Promise.all([
        bindings.bindExistingPath({ appId: 'cli_upsert', chatId: 'oc_same', chatType: 'group', cwd: projectADir, allowArbitraryPath: true }),
        bindings.bindExistingPath({ appId: 'cli_upsert', chatId: 'oc_same', chatType: 'group', cwd: unregDir, allowArbitraryPath: true })
      ]);
      expect(await bindings.getBinding('cli_upsert', 'oc_same')).toBeDefined();
    } finally {
      repos.close();
    }
  });

  it('enforces hardGateEnabled PreToolUse hook check in sideChatSessionFor on bound project', async () => {
    const mappings = createMemoryMappings();
    const { adapter } = makeProjectAdapter([
      { cwd: projectADir, name: 'proj-a', isGitRepo: false, exists: true, autoSummarize: false, defaultAgentId: 'unsupported-agent' }
    ]);
    const bindings = new LarkProjectBindingService(mappings, adapter);
    await bindings.bindExistingPath({
      appId: 'cli_side_hg',
      chatId: 'oc_side_hg',
      chatType: 'group',
      cwd: projectADir,
      allowArbitraryPath: true
    });
    const config = makeConfig({
      appId: 'cli_side_hg',
      workspace: '',
      gateEnabled: true,
      hardGateEnabled: true,
      defaultAgentId: 'codex'
    });
    const startMock = vi.fn();
    const coordinator = new LarkMessageCoordinator(
      {
        start: startMock,
        async getSession() { return undefined; },
        async listSessions() { return []; },
        async listProjects() { return adapter.listProjects(); },
        async send() { return {}; },
        async interrupt() { return undefined; },
        subscribe() { return () => undefined; }
      },
      { getBotOpenId: vi.fn(async () => 'ou_bot') } as unknown as LarkCardService,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0,
      'ou_bot',
      async () => false,
      mappings,
      createMemoryConfigRepo([config]),
      undefined, undefined, undefined, undefined, 0, undefined, undefined, undefined, undefined, undefined, undefined,
      { bindings }
    );
    await expect((coordinator as any).sideChatSessionFor({
      group: {},
      event: { chatId: 'oc_side_hg', chatType: 'group', messageId: 'om_side_1', text: '/btw check', mentions: [] },
      config,
      sideChat: {
        parentGroupKey: 'cli_side_hg:oc_side_hg:chat',
        parentSourceId: 'cli_side_hg:oc_side_hg:group:chat',
        triggerRootId: 'om_side_1',
        config: { btwEnabled: true, triggerPrefix: '/btw', targetMode: 'follow_parent' }
      }
    })).rejects.toMatchObject({ code: 'HARD_GATE_NOT_READY', statusCode: 409 });
    expect(startMock).not.toHaveBeenCalled();
  });
});
