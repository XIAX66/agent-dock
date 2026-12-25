import { AutostartService } from './daemon/autostart.js';
import { DAEMON_DIR_ENV, isDaemonChild } from './daemon/daemon.js';
import { acquireDatabaseServerLock } from './daemon/db-lock.js';
import { KeepAwakeService } from './daemon/keep-awake.js';
import { isDesktopRuntime, resolveDesktopDaemonDir } from './desktop-bridge.js';
import { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { isStewardSession, LOCAL_NODE_ID, resolveEffectiveEngine, type StartupFlagSource } from '@agent-dock/agent-dock-shared';
import { builtinAgents, loadConfig, type AppConfig } from '@agent-dock/agent-dock-config';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  assertPortsFreeBeforeListen,
  assertServerPortOwnership,
  extractBoundAddress,
  isAddrInUseError,
  portConflictErrorForListen
} from './port-ownership.js';
import { SelfUpdateService } from './self-update.js';
import { buildApp } from './app.js';
import { getCachedAgentModels, getVerifiedCachedAgentModelIds, invalidateAgentModelsCache } from './agent-models.js';
import { createHandoverLookup, createLarkSessionBindingLookup } from './lark/handover-binding.js';
import { getSessionReplyMode, LarkAgentToolCapabilityRegistry, LarkAgentToolsService, loadOrCreateGroupToolsSigningSecret, resolveActiveLarkReplyContextWithMode } from './lark/agent-tools.js';
import { LarkTurnTracker } from './lark/turn-tracker.js';
import { toLarkBotAuthInput } from './lark/auth.js';
import { readLarkConfigs } from './lark/config.js';
import { createLarkCardService, createMainSessionRunningTasksProvider } from './lark/service.js';
import { LlmEndpointService } from './llm/service.js';
import { SideChatConfigService } from './side-chat-config.js';
import { AskUserQuestionService } from './ask-user-question.js';
import { OutputPluginService } from './output-plugins/index.js';
import { NotificationService } from './notifications/service.js';
import { BoardService } from './boards/service.js';
import { CopilotHubService, type StewardSessionRecord } from './copilot-hub/index.js';
import { ProjectSummaryService } from './project-summary/service.js';
import { ThemeService } from './themes/service.js';
import { LarkAvatarService } from './lark-avatar/service.js';
import { createLarkAvatarCardBridge } from './lark-avatar/card.js';
import { composeSessionSystemPrompt } from './initial-system-prompt.js';
import { ScheduleService } from './schedules/service.js';
import { AssistantService } from './assistant/service.js';
import { createLarkNotifier } from './assistant/notify.js';
import { resolveAgentUsage } from './magpie-usage.js';
import { defaultSessionTokenTtlMs, initWebAccess, issueMasterToken, loadOrCreateWebAccessSecret } from './web-access.js';
import { ShareLinkService } from './share-link.js';
import { TaskRecoveryService } from './task-recovery/service.js';
import { getActiveServerLocale, initServerLocale, LocaleService } from './locale-service.js';
import { ExecutionEngineService } from './execution-engine-service.js';
import { NodeService } from './nodes/service.js';

export interface StartLocalServerOptions {
  env?: NodeJS.ProcessEnv;
  webRoot?: string;
  groupToolsCommand?: string;
  /** 当前 CLI 入口，给界面一键升级跑 `agent-dock update`；不传则不挂升级路由。 */
  cliEntrypoint?: string;
  /** 仅测试用：跳过 listen 前的 TCP 占口预检，直接演练 listen 后的 /health 归属自检。 */
  skipPreflightPortProbe?: boolean;
  /** 可选：daemon 模式下传入的异步轮转日志流，直接接管 Fastify / pino 日志输出。 */
  loggerStream?: Writable;
  /** 飞书监听禁用的触发来源（cli / env / both），供状态接口与 409 报错精准提示。 */
  listeningDisabledSource?: StartupFlagSource;
  /** 仅本机回环监听的触发来源（cli / env / both），供扫码分享对话框精准提示。 */
  localOnlySource?: StartupFlagSource;
}
export interface LocalServer {
  config: AppConfig;
  runtime: AgentDockRuntime;
  nodes: NodeService;
  /** 本次启动生成的唯一实例标识，用于 /health 归属自检（非敏感凭证）。 */
  instanceId: string;
  /** 实际绑定的监听地址（来自 server.address().address），用于精确归属自检。 */
  boundAddress?: string;
  /** 本机管理入口（master token，全权，一年有效）；防护关闭时 enabled=false。 */
  webAccess: { enabled: boolean; adminToken?: string };
  close(): Promise<void>;
}

export function listenOptions(config: Pick<AppConfig, 'host' | 'port'>) {
  if (config.host === '0.0.0.0') {
    return { host: '::', port: config.port, ipv6Only: false, exclusive: true } as const;
  }
  return { host: config.host, port: config.port, exclusive: true };
}

function localApiBaseUrl(config: Pick<AppConfig, 'host' | 'port'>) {
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  return `http://${host.includes(':') ? `[${host}]` : host}:${config.port}`;
}

function resolveEarlyServerTarget(env: NodeJS.ProcessEnv): { host: string; port: number; databaseUrl: string } {
  const defaultCwd = resolve(env.AGENTDOCK_DEFAULT_CWD ?? process.cwd());
  const host = env.AGENTDOCK_LOCAL_ONLY === 'true' ? '127.0.0.1' : (env.AGENTDOCK_HOST ?? '0.0.0.0');
  const parsedPort = env.AGENTDOCK_PORT ? Number(env.AGENTDOCK_PORT) : 4310;
  const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 4310;
  const databaseUrl = resolve(defaultCwd, env.AGENTDOCK_DATABASE_URL ?? './.agentdock/agentdock.db');
  return { host, port, databaseUrl };
}

/** 解析当前陪伴名称：从 assistant_settings（assistant.getCompanion）读取，避免读错 config 表。 */
export function createCompanionNameResolver(
  assistant: { getCompanion(): Promise<{ name?: string } | undefined> } | undefined
): () => Promise<string | undefined> {
  return async () => {
    const name = (await assistant?.getCompanion())?.name?.trim();
    return name ? name : undefined;
  };
}

export async function startLocalServer(options: StartLocalServerOptions = {}): Promise<LocalServer> {
  const env = options.env ?? process.env;
  const early = resolveEarlyServerTarget(env);
  // 先独占数据库服务锁，再做端口占口预检与耗时较长的 loadConfig / runtime.initialize()：
  // 杜绝重复起服破坏在线会话，也让端口被占时毫秒级报错而不是卡在内置 Agent CLI 探测上。
  const dbLock = acquireDatabaseServerLock(early.databaseUrl, { home: env.HOME });
  if (!options.skipPreflightPortProbe) {
    try {
      await assertPortsFreeBeforeListen({ host: early.host, port: early.port });
    } catch (error) {
      dbLock.release();
      throw error;
    }
  }
  let config: AppConfig;
  try { config = loadConfig(env); }
  catch (error) { dbLock.release(); throw error; }
  const instanceId = randomUUID();
  let actualPort = config.port;
  let boundAddress: string | undefined;
  let repos: ReturnType<typeof createRepositories>;
  try { repos = createRepositories(config.databaseUrl); }
  catch (error) { dbLock.release(); throw error; }
  let groupToolsSigningSecret: string;
  try { groupToolsSigningSecret = await loadOrCreateGroupToolsSigningSecret(repos.config); }
  catch (error) { repos.close(); dbLock.release(); throw error; }
  const larkTurnTracker = new LarkTurnTracker();
  let assistant: AssistantService | undefined;
  const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, localApiBaseUrl(config), groupToolsSigningSecret);
  capabilities.useHandoverLookup(createHandoverLookup(repos.config, repos.channelMappings, () => assistant?.lifecycle.lineage() ?? []));
  const agentTools = new LarkAgentToolsService(capabilities, repos.config, {
    env,
    groupToolsCommand: options.groupToolsCommand,
    onGroupSent: record => larkTurnTracker.recordGroupSend(record)
  });
  let outputPlugins: OutputPluginService | undefined;
  let askUserQuestion: AskUserQuestionService | undefined;
  const executionEngine = new ExecutionEngineService({
    config: repos.config,
    defaults: config.executionEngine,
    env
  });
  const runtimeMode = isDesktopRuntime(env) ? 'desktop' as const : (isDaemonChild(env) ? 'daemon' as const : 'foreground' as const);
  const effectiveDaemonDir = env[DAEMON_DIR_ENV]?.trim()
    || (runtimeMode === 'desktop' ? resolveDesktopDaemonDir(config.databaseUrl, env) : undefined);
  const runtime = new AgentDockRuntime(repos, {
    acpxCommand: config.acpxCommand,
    getExecutionEngineSettings: () => executionEngine.getSettings(),
    getVerifiedAgentModels: async agent => {
      const settings = await executionEngine.getSettings().catch(() => undefined);
      const effectiveEngine = resolveEffectiveEngine({
        agentEngine: agent.engine,
        defaultEngine: settings?.defaultEngine
      });
      return getVerifiedCachedAgentModelIds(agent, effectiveEngine);
    },
    onAgentConfigChanged: agentId => {
      invalidateAgentModelsCache(agentId);
    },
    driverIdleTimeoutMs: config.driverIdleTimeoutMs,
    cleanupIntervalMs: config.cleanupIntervalMs,
    // agentdock_database：告诉 Agent 自己跑在哪个 daemon 上，CLI 的自杀保护靠它区分「重启自己」和「操作沙箱」；
    // AGENTDOCK_DAEMON_DIR：确保 ACPX / Herdr / PTY 等所有执行引擎派生的子进程都能精准连回当前桌面端或 daemon 实例。
    sessionEnvironment: session => ({
      agentdock_database: config.databaseUrl,
      ...(effectiveDaemonDir ? { [DAEMON_DIR_ENV]: effectiveDaemonDir } : {}),
      ...capabilities.environmentFor(session)
    }),
    createSystemPrompt: async (session, context) => (
      isStewardSession(session)
        ? session.systemPrompt
        : composeSessionSystemPrompt(session, {
            hasExplicitSystemPrompt: context?.hasExplicitSystemPrompt,
            getPluginGuidance: target => outputPlugins?.initialSystemPromptForSession(target, { markInjected: true })
          })
    ),
    // 先串飞书工具提示，再串编排快照/动态 SuperAgent 提示，最后按开关注入所有启用的纯 XML 交互插件协议；均只影响实际发给 Agent 的文本，不改变时间线用户原话。
    sessionPrompt: async (session, prompt, origin, context) => {
      if (isStewardSession(session)) return prompt;
      const withTools = await agentTools.promptForSession(session, prompt);
      const withAssistant = assistant ? await assistant.composePrompt(session, withTools, origin, context) : withTools;
      return outputPlugins ? outputPlugins.promptForSession(session, withAssistant, origin, { taskId: context?.taskId }) : withAssistant;
    }
  });
  outputPlugins = new OutputPluginService({
    config: repos.config,
    channelMappings: repos.channelMappings,
    runtime,
    env,
    askUserQuestionPromptMode: config.askUserQuestionPromptMode,
    resolveTurnChannel: (session, origin, context) => {
      if (session.source === 'lark' || origin === 'lark' || origin === 'emoji') return 'lark';
      if (context?.taskId && larkTurnTracker.isLarkOwnedTask(context.taskId)) return 'lark';
      if (larkTurnTracker.isLarkSendActive(session.id)) return 'lark';
      if (larkTurnTracker.getActiveSessionReplyContext(session.id)?.channel === 'lark') return 'lark';
      return undefined;
    }
  });
  askUserQuestion = new AskUserQuestionService({ config: repos.config, channelMappings: repos.channelMappings, runtime, outputPlugins });
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let schedules: ScheduleService | undefined;
  let notifications: NotificationService | undefined;
  let boards: BoardService | undefined;
  let copilotHub: CopilotHubService | undefined;
  let projectSummaries: ProjectSummaryService | undefined;
  let themes: ThemeService | undefined;
  let larkAvatar: LarkAvatarService | undefined;
  let keepAwake: KeepAwakeService | undefined;
  let localeService: LocaleService | undefined;
  let taskRecovery: TaskRecoveryService | undefined;
  let nodes: NodeService | undefined;
  let selfUpdate: SelfUpdateService | undefined;
  let closed = false;
  let webAuth: { enabled: boolean; secret?: string; sessionTokenTtlMs?: number } = { enabled: false };
  try {
    await runtime.initialize(config.agents);
    // 本地 Web 访问防护默认开启（AGENTDOCK_WEB_AUTH=off 可关）：secret 持久化，重启不换。
    const webAuthEnabled = !['off', '0', 'false'].includes((env.AGENTDOCK_WEB_AUTH ?? '').trim().toLowerCase());
    if (webAuthEnabled) {
      const secret = await loadOrCreateWebAccessSecret(repos.config);
      const ttlDays = Number(env.AGENTDOCK_WEB_TOKEN_TTL_DAYS);
      const sessionTokenTtlMs = Number.isFinite(ttlDays) && ttlDays > 0 ? ttlDays * 24 * 60 * 60_000 : defaultSessionTokenTtlMs;
      initWebAccess(secret, sessionTokenTtlMs);
      webAuth = { enabled: true, secret, sessionTokenTtlMs };
    }
    const webRoot = options.webRoot ?? fileURLToPath(new URL('../public', import.meta.url));
    const llm = new LlmEndpointService({ config: repos.config });
    projectSummaries = new ProjectSummaryService({ runtime, repos, llm });
    themes = new ThemeService({ config: repos.config, llm });
    const sideChatConfig = new SideChatConfigService({ config: repos.config, listAgents: () => runtime.listAgents() });
    const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
    nodes = new NodeService({
      databaseUrl: config.databaseUrl,
      runtime,
      localApiBaseUrl: () => localApiBaseUrl({ host: config.host, port: actualPort }),
      defaultCwd: config.defaultCwd,
      version: packageJson.version,
      listLarkBots: async () => (await readLarkConfigs(repos.config)).map(bot => ({
        appId: bot.appId,
        ...(bot.name ? { name: bot.name } : {}),
        listening: bot.listening !== false
      })),
      log: { info: () => undefined, warn: message => console.warn(String(message)) }
    });
    selfUpdate = options.cliEntrypoint
      ? new SelfUpdateService({
          currentVersion: packageJson.version,
          packageName: packageJson.name,
          cliEntrypoint: options.cliEntrypoint,
          env,
          config: repos.config,
          getWorkload: () => {
            const rt = runtime.getActivitySnapshot();
            const ast = assistant?.getActivitySnapshot() ?? { runningTasks: 0, runningWatches: 0 };
            const lark = larkTurnTracker.getActivitySnapshot();
            const scheduleTicking = schedules?.isTicking() ? 1 : 0;
            return {
              activeTurns: rt.activeTurns,
              activeTasks: rt.activeTasks + ast.runningTasks,
              queuedTasks: rt.queuedTasks,
              activeProcesses: rt.pendingStarts + rt.inFlightSteers + rt.syncingSessions + rt.inFlightArchives + rt.activeQueueRuns + ast.runningWatches + scheduleTicking,
              pendingPermissions: rt.pendingPermissions,
              activeLarkTurns: lark.pendingDispatches + lark.activeLarkSends + lark.inFlightPluginCards + lark.activeReplyTurns,
              ...(rt.lastActivityAt !== undefined ? { lastActivityAt: rt.lastActivityAt } : {})
            };
          },
          onNotify: async event => {
            if (!notifications) return;
            const en = getActiveServerLocale() === 'en-US';
            const title = en ? 'AgentDock Update' : 'AgentDock 版本更新';
            if (event.kind === 'update_available') {
              const ver = event.targetVersion ?? 'new version';
              const text = en
                ? `New version ${ver} (${event.distTag}) is available. Current: ${event.currentVersion}.`
                : `发现新版本 ${ver}（${event.distTag} 通道），当前版本 ${event.currentVersion}。`;
              await notifications.emitSystemNotify({ title, text, urgent: false });
            } else if (event.kind === 'defer_timeout') {
              const ver = event.targetVersion ?? 'new version';
              const mins = event.waitedMinutes ?? 0;
              const text = en
                ? `Auto-update to ${ver} has been deferred for ${mins}m (${event.detail ?? 'busy/outside window'}). Active tasks were not interrupted; upgrade manually when convenient.`
                : `自动升级到 ${ver} 已推迟 ${mins} 分钟（${event.detail ?? '持续繁忙或未进入时间窗'}）。未中断任何活跃任务，可择机手动升级。`;
              await notifications.emitSystemNotify({ title, text, urgent: false });
            } else if (event.kind === 'install_failed') {
              const ver = event.targetVersion ?? 'new version';
              const text = en
                ? `Auto-update to ${ver} failed; existing service stays running. ${event.detail ?? ''}`.trim()
                : `自动升级到 ${ver} 失败，旧服务继续运行。${event.detail ?? ''}`.trim();
              await notifications.emitSystemNotify({ title, text, urgent: true });
            }
          }
        })
      : undefined;
    await selfUpdate?.initialize();
    const scheduleLarkLookup = createLarkSessionBindingLookup(
      repos.config,
      repos.channelMappings,
      id => runtime.getSessionWithTitle(id),
      () => assistant?.lifecycle.lineage() ?? []
    );
    schedules = new ScheduleService(repos.schedules, repos.sessions, runtime, {
      resolveMainSessionId: () => assistant?.mainSessionId,
      listAgents: () => runtime.listAgents(true),
      resolveSession: id => runtime.getSessionWithTitle(id),
      resolveLarkBinding: (sessionId, hint) => scheduleLarkLookup(sessionId, hint),
      listLarkBots: async () => (await readLarkConfigs(repos.config)).map(bot => ({ appId: bot.appId, name: bot.name })),
      resolveCompanionName: createCompanionNameResolver(assistant)
    });
    const legacyLarkNotify = createLarkNotifier(repos, env, () => assistant?.lifecycle.lineage() ?? []);
    notifications = new NotificationService({
      runtime,
      repos,
      env,
      cwd: config.defaultCwd,
      isAssistantSubtask: sessionId => assistant?.isTaskSession(sessionId) ?? false,
      getLineage: () => assistant?.lifecycle.lineage() ?? [],
      resolveRunningTasks: createMainSessionRunningTasksProvider({
        listTasks: () => assistant?.listTasks() ?? [],
        getMainSessionId: () => assistant?.mainSessionId,
        getSession: sessionId => runtime.getSession(sessionId)
      })
    });
    let larkHandoverRuntimeSync: ((change: { fromSessionIds: readonly string[]; toSessionId: string; chatIds?: readonly string[] }) => void) | undefined;
    let larkTaskMutatedHook: ((task: import('./assistant/types.js').AssistantTask) => void) | undefined;
    // 主会话/事项/watch/督办。旧 sources-router 从 M0 起不再构造，代码留到 M2 删除。
    assistant = new AssistantService({
      databaseUrl: config.databaseUrl,
      runtime,
      repos,
      runtimeMode,
      log: { info: () => undefined, warn: message => console.warn(String(message)) },
      fetchAgentUsage: input => resolveAgentUsage({
        agentId: input.agentId,
        ...(input.model ? { model: input.model } : {}),
        ...(input.agentEnv ? { agentEnv: input.agentEnv } : {}),
        ...(input.refresh ? { refresh: true } : {})
      }),
      resolveActiveReplyContext: sessionId => resolveActiveLarkReplyContextWithMode(
        larkTurnTracker.getActiveSessionReplyContext(sessionId),
        getSessionReplyMode(sessionId)
      ),
      onSupervisionDispatched: info => {
        if (info.replyContext) {
          larkTurnTracker.recordTurnReplyContext(info.runtimeTaskId, info.replyContext, info.taskIds);
        }
      },
      notify: async input => {
        if (!notifications) return legacyLarkNotify(input);
        const state = await notifications.getPublicState();
        const dispatched = await notifications.emitManualNotify(input);
        if (!state.config.lark.enabled) {
          const legacySent = await legacyLarkNotify(input).catch(() => false);
          return dispatched || legacySent;
        }
        return dispatched;
      },
      // larkAvatar 在下面才构造；回调在真正发草稿时才解析到实例。
      sendLarkReply: input => {
        if (!larkAvatar) throw new Error('飞书替身尚未初始化');
        return larkAvatar.sendMessage(input);
      },
      onMainSessionHandoff: async fromSessionId => {
        await schedules?.migrateSessionAppendSchedulesToMain(fromSessionId);
      },
      onHandoverBindingsChanged: change => {
        for (const oldId of change.fromSessionIds) capabilities.evictSession(oldId);
        larkHandoverRuntimeSync?.(change);
      },
      boardSnapshot: () => boards ? boards.snapshotForMainSession() : Promise.resolve(''),
      nodes,
      onTaskMutated: task => {
        boards?.hub.broadcast({
          event: 'task.updated',
          data: { taskId: task.id, sessionId: task.sessionId, ownerSessionId: task.ownerSessionId, state: task.state, timestamp: task.updatedAt }
        });
        larkTaskMutatedHook?.(task);
        copilotHub?.notifyTaskMutated(task);
      },
      onTaskReleased: task => {
        boards?.hub.broadcast({
          event: 'task.updated',
          data: { taskId: task.id, sessionId: task.sessionId, state: 'released', timestamp: new Date().toISOString() }
        });
      },
      outputPlugins,
      decorateMainSystemPrompt: (session, basePrompt) => composeSessionSystemPrompt(
        { ...session, systemPrompt: basePrompt },
        {
          hasExplicitSystemPrompt: true,
          // 启动/刷新已有主会话落库提示词时不预写内存态，避免旧 ACP 线程在 daemon 重启后跳过首轮协议重注。
          getPluginGuidance: target => outputPlugins?.initialSystemPromptForSession(target, { markInjected: false })
        }
      )
    });
    await assistant.initialize();
    boards = new BoardService({ repos, runtime, assistant });
    // Copilot Hub：决策收件箱 + 看板管家（方案 2A：默认关闭、显式确认开启、受控真实 ACP 会话 + 双源统一 + 跨节点感知）。
    const remoteSessionNodeIds = new Map<string, string>();
    const findRemoteNodeForSession = (sessionId: string): string | undefined => remoteSessionNodeIds.get(sessionId);
    copilotHub = new CopilotHubService({
      databaseUrl: config.databaseUrl,
      outputPlugins,
      listSessionTasks: sessionId => repos.tasks.listBySession(sessionId),
      listAssistantTasks: () => assistant?.listTasks() ?? [],
      resolveNodeName: nodeId => nodes?.listRemoteNodes().find(node => node.id === nodeId)?.name,
      listSessions: async () => {
        const localSessions = await runtime.listSessions();
        const remoteNodes = nodes?.listRemoteNodes() ?? [];
        if (!nodes || remoteNodes.length === 0) return localSessions;
        const aggregated = await nodes.getAggregatedSessions({ includeArchived: false }).catch(() => undefined);
        if (!aggregated) return localSessions;
        const localIds = new Set(localSessions.map(s => s.id));
        const merged: StewardSessionRecord[] = [...localSessions];
        for (const item of aggregated.sessions) {
          if (!item.nodeId || item.nodeId === LOCAL_NODE_ID || localIds.has(item.id)) continue;
          remoteSessionNodeIds.set(item.id, item.nodeId);
          merged.push({
            id: item.id,
            agentId: item.agentId,
            state: item.state,
            ...(item.interruptIntent ? { interruptIntent: item.interruptIntent } : {}),
            cwd: item.cwd,
            ...(item.model ? { model: item.model } : {}),
            ...(item.title ? { title: item.title } : {}),
            ...(item.source ? { source: item.source } : {}),
            ...(item.sourceId ? { sourceId: item.sourceId } : {}),
            ...(item.archivedAt ? { archivedAt: item.archivedAt } : {}),
            ...(item.pinnedAt !== undefined ? { pinnedAt: item.pinnedAt } : {}),
            runId: `remote:${item.nodeId}:${item.id}`,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            ...(item.lastMessageAt !== undefined ? { lastMessageAt: item.lastMessageAt } : {}),
            ...(item.error ? { error: item.error } : {}),
            nodeId: item.nodeId,
            nodeName: item.nodeName || item.nodeId
          });
        }
        return merged;
      },
      archiveSession: async sessionId => {
        const remoteNodeId = findRemoteNodeForSession(sessionId);
        if (remoteNodeId && nodes) {
          await nodes.getTransport(remoteNodeId).requestJson({
            method: 'POST',
            path: `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
            headers: { 'content-type': 'application/json' },
            body: '{}'
          });
          return;
        }
        await runtime.archive(sessionId);
      },
      unarchiveSession: async sessionId => {
        const remoteNodeId = findRemoteNodeForSession(sessionId);
        if (remoteNodeId && nodes) {
          await nodes.getTransport(remoteNodeId).requestJson({
            method: 'POST',
            path: `/api/sessions/${encodeURIComponent(sessionId)}/unarchive`,
            headers: { 'content-type': 'application/json' },
            body: '{}'
          });
          return;
        }
        await runtime.unarchive(sessionId);
      },
      reworkAssistantTask: async (taskId, reason) => {
        if (!assistant) throw new Error('主会话助手未初始化，无法返工便签');
        const updated = await assistant.appendTask(taskId, reason, 'queue');
        return { taskId: updated.id, ...(updated.sessionId ? { sessionId: updated.sessionId } : {}) };
      },
      dispatchSessionMessage: async (sessionId, prompt) => {
        const remoteNodeId = findRemoteNodeForSession(sessionId);
        if (remoteNodeId && nodes) {
          const transport = nodes.getTransport(remoteNodeId);
          await transport.requestJson({
            method: 'POST',
            path: `/api/sessions/${encodeURIComponent(sessionId)}/send`,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt, mode: 'queue' })
          });
          return;
        }
        const existing = await runtime.getSession(sessionId);
        if (existing?.archivedAt) await runtime.unarchive(sessionId);
        const current = await runtime.getSession(sessionId);
        if (current && (current.state === 'stopped' || current.state === 'failed')) {
          await runtime.restart(sessionId);
        }
        await runtime.dispatch(sessionId, prompt, 'queue');
      },
      mainSessionId: () => assistant?.mainSessionId,
      defaultCwd: config.defaultCwd,
      acp: {
        listAgents: async () => (await repos.agents.list())
          .filter(agent => !agent.disabled)
          .map(agent => ({ id: agent.id, name: agent.name, ...(agent.model ? { model: agent.model } : {}) })),
        getKnownModelIds: async agentId => {
          const agent = (await repos.agents.list()).find(item => item.id === agentId);
          if (!agent) return undefined;
          const cached = getCachedAgentModels(agent);
          const ids = new Set<string>();
          for (const item of cached?.models ?? []) {
            if (item.id) ids.add(item.id);
          }
          for (const extra of agent.extraModels ?? []) {
            if (extra) ids.add(extra);
          }
          return ids.size > 0 ? [...ids] : undefined;
        },
        getSession: sessionId => runtime.getSession(sessionId),
        startSession: async input => {
          const created = await runtime.start({
            agentId: input.agentId,
            cwd: input.cwd,
            ...(input.model ? { model: input.model } : {}),
            ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
            permissionMode: 'approve-reads',
            systemPrompt: input.systemPrompt,
            source: input.source,
            sourceId: input.sourceId
          });
          await runtime.setSessionTitle(created.id, input.title).catch(() => undefined);
          return (await runtime.getSession(created.id)) ?? created;
        },
        sendTurn: async (sessionId, displayPrompt, agentPrompt) => {
          const task = await runtime.send(sessionId, displayPrompt, agentPrompt);
          const text = await runtime.getTurnText(sessionId, task.id).catch(() => '');
          const sessionError = task.status === 'failed' ? (await runtime.getSession(sessionId))?.error : undefined;
          return {
            taskId: task.id,
            text,
            status: task.status,
            ...(sessionError ? { error: sessionError } : {})
          };
        },
        interrupt: async sessionId => { await runtime.interrupt(sessionId); },
        setModel: async (sessionId, model) => { await runtime.setModel(sessionId, model); },
        setReasoningEffort: async (sessionId, effort) => { await runtime.setReasoningEffort(sessionId, effort); },
        stopSession: async sessionId => { await runtime.stop(sessionId); },
        archiveSession: async sessionId => { await runtime.archive(sessionId); },
        recordReceipt: async (sessionId, prompt, receiptText) => {
          await runtime.recordSystemReceipt(sessionId, prompt, receiptText);
        },
        getUsage: async (sessionIds, todayIsoDate) => {
          const activeId = sessionIds[0];
          const sessionDetail = activeId ? await repos.usage.getSessionUsage(activeId).catch(() => undefined) : undefined;
          let todayTotalTokens = 0;
          let todayTurns = 0;
          let todayCostUsd = 0;
          for (const sid of sessionIds) {
            const summary = await repos.usage.summary({ sessionId: sid, from: todayIsoDate }).catch(() => undefined);
            if (!summary) continue;
            todayTotalTokens += summary.totals.totalTokens;
            todayTurns += summary.totals.turnCount;
            todayCostUsd += summary.totals.costUsd;
          }
          return {
            sessionInputTokens: sessionDetail?.totals.inputTokens ?? 0,
            sessionOutputTokens: sessionDetail?.totals.outputTokens ?? 0,
            sessionCacheReadTokens: sessionDetail?.totals.cacheReadTokens ?? 0,
            sessionTotalTokens: sessionDetail?.totals.totalTokens ?? 0,
            todayTotalTokens,
            todayTurns,
            todayCostUsd
          };
        }
      },
      log: { warn: message => console.warn(String(message)) }
    });
    outputPlugins.onInteraction(() => { copilotHub?.notifyInteraction(); });
    runtime.onTurnEvent(event => {
      copilotHub?.notifySessionMutated({
        sessionId: event.sessionId,
        ...(event.sessionSource ? { sessionSource: event.sessionSource } : {}),
        kind: event.kind
      });
    });
    copilotHub.start();
    let openChatService: ReturnType<typeof createLarkCardService> | undefined;
    const openChatLookup = async (openChatId: string) => {
      try {
        if (!openChatService) {
          const stored = (await readLarkConfigs(repos.config))[0];
          if (stored) {
            openChatService = createLarkCardService(env, globalThis.fetch, toLarkBotAuthInput(stored));
          } else {
            const appId = env.LARK_APP_ID?.trim();
            const appSecret = env.LARK_APP_SECRET?.trim();
            if (!appId || !appSecret) return undefined;
            openChatService = createLarkCardService(env, globalThis.fetch, { appId, appSecret });
          }
        }
        return await openChatService.getChat(openChatId);
      } catch (error) {
        console.warn(`飞书替身 OpenAPI 反查群 ${openChatId} 失败：${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    };
    const listeningDisabled = env.AGENTDOCK_DISABLE_LARK_LISTENER === 'true' || Boolean(options.listeningDisabledSource);
    const listeningDisabledSource: StartupFlagSource | undefined = listeningDisabled
      ? (options.listeningDisabledSource ?? (env.AGENTDOCK_DISABLE_LARK_LISTENER === 'true' ? 'env' : undefined))
      : undefined;
    const localOnlySource: StartupFlagSource | undefined =
      options.localOnlySource ?? (env.AGENTDOCK_LOCAL_ONLY === 'true' ? 'env' : undefined);
    larkAvatar = new LarkAvatarService({
      databaseUrl: config.databaseUrl, runtime, llm,
      workspace: config.defaultCwd,
      listeningDisabled,
      ...(listeningDisabledSource ? { listeningDisabledSource } : {}),
      log: { info: message => console.info(String(message)), warn: message => console.warn(String(message)) },
      openChatLookup,
      cardBridge: createLarkAvatarCardBridge({ config: repos.config, env, fetcher: globalThis.fetch }),
      mainSession: {
        id: () => assistant?.mainSessionId,
        resolve: async () => {
          const session = await assistant?.getMainSession();
          if (!session) return undefined;
          return {
            id: session.id,
            state: session.state,
            ...(session.archivedAt ? { archivedAt: session.archivedAt } : {})
          };
        },
        dispatch: async input => {
          const sessionId = assistant?.mainSessionId;
          if (!sessionId) throw new Error('还没有指定主会话');
          return runtime.dispatch(sessionId, input.prompt, 'queue', input.agentPrompt, undefined, input.origin, input.clientMessageId);
        }
      }
    });
    const autostart = options.cliEntrypoint ? new AutostartService({ entrypoint: options.cliEntrypoint, env }) : undefined;
    // 偏好存库：daemon 重启后按上次的选择恢复；caffeinate 用 -w 绑定本进程，异常退出时不会留孤儿。
    keepAwake = new KeepAwakeService({ config: repos.config });
    await keepAwake.restore();
    localeService = new LocaleService({ config: repos.config });
    await localeService.load();
    initServerLocale(localeService);
    // 分享链接接口始终挂载：访问防护关闭时 build() 会返回可操作的 409，
    // 界面据此提示用户开启局域网访问，而不是显示一个 404「接口不存在」。
    const shareLinks = new ShareLinkService({ host: config.host, port: config.port, secret: webAuth.secret ?? '', config: repos.config, env, ...(localOnlySource ? { localOnlySource } : {}) });
    taskRecovery = new TaskRecoveryService({
      repos,
      runtime,
      isAssistantManaged: session => {
        if (session.source === 'assistant-main' || session.source === 'assistant-task') return true;
        if (assistant?.mainSessionId && session.id === assistant.mainSessionId) return true;
        if (assistant?.isTaskSession(session.id)) return true;
        if (assistant?.lifecycle.lineage().some(cat => cat.sessionId === session.id)) return true;
        return false;
      }
    });
    app = await buildApp(runtime, { webRoot, webAuth, shareLinks, schedules, instanceId, config: repos.config, ...(options.loggerStream ? { loggerStream: options.loggerStream } : {}), discoverBuiltinAgents: () => builtinAgents(config.defaultCwd, { refresh: true }), ...(assistant ? { assistant } : {}), ...(selfUpdate ? { selfUpdate } : {}), system: { keepAwake, locale: localeService, ...(autostart ? { autostart } : {}) }, executionEngine, nodes, llm: { service: llm }, sideChatConfig, outputPlugins, askUserQuestion, notifications, boards, copilotHub, projectSummaries, themes, taskRecovery, lark: { env, config: repos.config, agents: repos.agents, cardMappings: repos.channelMappings, runtime, agentTools, turnTracker: larkTurnTracker, listeningDisabled, ...(listeningDisabledSource ? { listeningDisabledSource } : {}), onHandoverCacheSyncReady: sync => { larkHandoverRuntimeSync = sync; }, onTaskMutatedHandlerReady: handler => { larkTaskMutatedHook = handler; } }, larkAvatar });
    // 先静默 Fastify 在 listen 回调里自动打印的 "Server listening at ..."，
    // 待回环 /health 实例归属自检真正通过后再恢复日志并输出，杜绝任何假成功日志。
    const previousLogLevel = typeof app.log.level === 'string' ? app.log.level : undefined;
    if (previousLogLevel) app.log.level = 'silent';
    let listeningAddress: string;
    try {
      listeningAddress = await app.listen(listenOptions(config));
    } catch (error) {
      if (previousLogLevel) app.log.level = previousLogLevel;
      if (isAddrInUseError(error)) {
        throw portConflictErrorForListen(config.host, config.port, error);
      }
      throw error;
    }
    // Windows / macOS 下当其他进程绑定 127.0.0.1:<port> 时，通配双栈 :: 仍可能 listen 成功；
    // 在宣称就绪和启动后台调度前，必须通过回环 /health 自检确认对外地址确实指向本实例。
    const bound = extractBoundAddress(app.server.address());
    boundAddress = bound.address;
    actualPort = bound.port ?? config.port;
    try {
      await assertServerPortOwnership({
        configuredHost: config.host,
        boundAddress,
        port: actualPort,
        instanceId
      });
    } finally {
      if (previousLogLevel) app.log.level = previousLogLevel;
    }
    if (previousLogLevel && previousLogLevel !== 'silent') {
      app.log.info(`Server listening at ${listeningAddress}`);
    }
    // 听到端口且确认归属本实例后再开始扫描：启动失败时不会先投递出去一半。
    nodes.start();
    notifications.start();
    boards.start();
    projectSummaries.start();
    schedules.start();
    assistant?.start();
    larkAvatar.start();
    taskRecovery.start();
    selfUpdate?.startScheduler();
  } catch (error) {
    keepAwake?.close();
    localeService?.close();
    boards?.close();
    projectSummaries?.close();
    themes?.close();
    const results = await Promise.allSettled([
      selfUpdate?.close() ?? Promise.resolve(),
      nodes?.close() ?? Promise.resolve(),
      taskRecovery?.close() ?? Promise.resolve(),
      notifications?.close() ?? Promise.resolve(),
      schedules?.stop() ?? Promise.resolve(),
      app?.close() ?? Promise.resolve(),
      assistant?.close() ?? Promise.resolve(),
      larkAvatar?.close() ?? Promise.resolve(),
      runtime.shutdown()
    ]);
    capabilities.close();
    repos.close();
    dbLock.release();
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
    if (failures.length === 0) throw error;
    const primary = error instanceof Error ? error.message : String(error);
    throw new AggregateError([error, ...failures], `AgentDock 启动失败: ${primary}`);
  }
  const effectiveConfig = actualPort === config.port ? config : { ...config, port: actualPort };
  return {
    config: effectiveConfig,
    runtime,
    nodes,
    instanceId,
    ...(boundAddress ? { boundAddress } : {}),
    webAccess: webAuth.enabled && webAuth.secret ? { enabled: true, adminToken: issueMasterToken(webAuth.secret) } : { enabled: false },
    async close() {
      if (closed) return;
      closed = true;
      // 先停调度（等当前一轮扫完），再关 runtime：避免关到一半时还在往里投递。
      keepAwake?.close();
      localeService?.close();
      boards?.close();
      copilotHub?.stop();
      projectSummaries?.close();
      themes?.close();
      await selfUpdate?.close();
      await nodes?.close();
      await taskRecovery?.close();
      await notifications?.close();
      await larkAvatar?.close();
      await schedules?.stop();
      await assistant?.close();
      const results = await Promise.allSettled([app?.close() ?? Promise.resolve(), runtime.shutdown()]);
      capabilities.close();
      repos.close();
      dbLock.release();
      const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'AgentDock did not shut down cleanly');
    }
  };
}
