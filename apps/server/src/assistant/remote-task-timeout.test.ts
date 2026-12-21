import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import { AgentDockRuntime, type AgentDriver, type NormalizedDriverEvent } from '@agent-dock/agent-dock-runtime';
import {
  makeId,
  RuntimeError,
  type AgentConfig,
  type RepositoryBundle
} from '@agent-dock/agent-dock-shared';
import { buildApp } from '../app.js';
import { writeState } from '../daemon/daemon.js';
import { NodeService } from '../nodes/service.js';
import { OutputPluginService } from '../output-plugins/service.js';
import { callDaemonRaw, DEFAULT_DAEMON_CALL_TIMEOUT_MS } from '../session-cli.js';
import { issueMasterToken, webAccessCookieNameFor } from '../web-access.js';
import { runTaskAppend, runTaskAnswer, runTaskReview, runTaskStart } from './cli.js';
import {
  CLI_TASK_TIMEOUT_MARGIN_MS,
  cleanupRemoteOrphanSession,
  REMOTE_SESSION_CREATE_TIMEOUT_MS,
  REMOTE_SESSION_RESTART_TIMEOUT_MS,
  REMOTE_SESSION_SEND_TIMEOUT_MS,
  REMOTE_SESSION_TITLE_TIMEOUT_MS,
  REMOTE_TASK_BIND_TIMEOUT_MS,
  REMOTE_TASK_DISPATCH_TIMEOUT_MS,
  REMOTE_TASK_TIMEOUT_ENV_KEYS,
  resolveRemoteTaskTimeouts,
  TASK_CONTROL_CLI_TIMEOUT_MS,
  TASK_START_CLI_TIMEOUT_MS,
  type RemoteTaskTimeoutBudgets
} from './remote-nodes.js';
import { AssistantService } from './service.js';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition did not become true within ${timeoutMs}ms`);
}

interface RealNodeInstance {
  name: string;
  dir: string;
  dbPath: string;
  baseUrl: string;
  port: number;
  masterToken: string;
  masterCookie: string;
  repos: RepositoryBundle;
  runtime: AgentDockRuntime;
  nodes: NodeService;
  assistant: AssistantService;
  app: Awaited<ReturnType<typeof buildApp>>;
  close(): Promise<void>;
}

const activeNodes: RealNodeInstance[] = [];
const tempDirs: string[] = [];
const rawServers: Server[] = [];

function createMockAgent(cwd: string, id = 'claude'): AgentConfig {
  return {
    id,
    name: id === 'claude' ? 'Claude Code' : id,
    command: process.execPath,
    args: [],
    protocol: 'acp',
    cwd,
    model: 'claude-sonnet-4-6',
    env: {},
    permissionMode: 'full-trust',
    timeout: 600,
    capabilities: { pause: false, resume: true },
    builtin: true
  };
}

async function startRealNode(options: {
  name: string;
  driverFactory?: (
    agent: AgentConfig,
    protocol: string,
    onEvent: (event: NormalizedDriverEvent) => void
  ) => AgentDriver;
  remoteTaskTimeouts?: Partial<RemoteTaskTimeoutBudgets>;
  remoteSessionDeferStart?: boolean;
}): Promise<RealNodeInstance> {
  const dir = mkdtempSync(join(tmpdir(), `agentdock-issue138-${options.name}-`));
  tempDirs.push(dir);
  const dbPath = join(dir, 'agentdock.db');
  const repos = createRepositories(dbPath);
  await repos.agents.save(createMockAgent(dir, 'claude'));

  const runtime = new AgentDockRuntime(repos, {
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: options.driverFactory ?? ((_agent, _protocol, onEvent) => ({
      start: async () => undefined,
      send: async (prompt: string) => {
        onEvent({ type: 'text', data: { text: `ok:${prompt.slice(0, 40)}` } });
        onEvent({ type: 'completed', data: { reason: 'end_turn' } });
      },
      interrupt: async () => undefined,
      resume: async () => undefined,
      stop: async () => undefined
    }))
  });

  const secret = `secret_${options.name}_${makeId('s')}`;
  const masterToken = issueMasterToken(secret);
  const masterCookie = `${webAccessCookieNameFor('master', secret)}=${encodeURIComponent(masterToken)}`;

  let actualPort = 0;
  const nodes = new NodeService({
    databaseUrl: dbPath,
    runtime,
    localApiBaseUrl: () => `http://127.0.0.1:${actualPort}`,
    defaultCwd: dir,
    version: '0.4.38-test',
    tunnelHeartbeatIntervalMs: 5_000,
    tunnelHeartbeatTimeoutMs: 2_000,
    spokeInitialReconnectMs: 80,
    spokeMaxReconnectMs: 300,
    spokeSyncIntervalMs: 60_000,
    directHealthIntervalMs: 0
  });
  nodes.setLocalNodeName(options.name);

  const outputPlugins = new OutputPluginService({
    config: repos.config,
    channelMappings: repos.channelMappings,
    runtime,
    disableLocalPlugins: true
  });

  const assistant = new AssistantService({
    databaseUrl: dbPath,
    runtime,
    repos,
    nodes,
    outputPlugins,
    ...(options.remoteTaskTimeouts ? { remoteTaskTimeouts: options.remoteTaskTimeouts } : {}),
    ...(options.remoteSessionDeferStart !== undefined ? { remoteSessionDeferStart: options.remoteSessionDeferStart } : {})
  });
  await assistant.initialize();

  const app = await buildApp(runtime, {
    webAuth: { enabled: true, secret },
    nodes,
    assistant,
    outputPlugins,
    config: repos.config
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  actualPort = (app.server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${actualPort}`;

  nodes.start();
  assistant.start();

  let closed = false;
  const instance: RealNodeInstance = {
    name: options.name,
    dir,
    dbPath,
    baseUrl,
    port: actualPort,
    masterToken,
    masterCookie,
    repos,
    runtime,
    nodes,
    assistant,
    app,
    async close() {
      if (closed) return;
      closed = true;
      await nodes.close();
      await assistant.close();
      await runtime.shutdown();
      await app.close();
      repos.close();
    }
  };
  activeNodes.push(instance);
  return instance;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const inst of activeNodes.splice(0).reverse()) {
    await inst.close().catch(() => undefined);
  }
  await Promise.all(rawServers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Issue #138: three-tier timeout budget hierarchy and CLI timeout alignment', () => {
  it('enforces strict Tier 1 (CLI) > Tier 2 (daemon dispatch) >= sum(Tier 3 remote steps) > 30s slow cold start', () => {
    const defaults = resolveRemoteTaskTimeouts({});
    expect(defaults.createSessionTimeoutMs).toBe(REMOTE_SESSION_CREATE_TIMEOUT_MS);
    expect(defaults.createSessionTimeoutMs).toBeGreaterThan(30_000);
    expect(defaults.restartSessionTimeoutMs).toBe(REMOTE_SESSION_RESTART_TIMEOUT_MS);
    expect(defaults.restartSessionTimeoutMs).toBeGreaterThan(30_000);

    const serialSum = defaults.createSessionTimeoutMs
      + defaults.titleTimeoutMs
      + defaults.bindTaskTimeoutMs
      + defaults.sendPromptTimeoutMs;
    expect(serialSum).toBe(REMOTE_TASK_DISPATCH_TIMEOUT_MS);
    expect(defaults.daemonDispatchTimeoutMs).toBeGreaterThanOrEqual(serialSum);
    expect(defaults.cliTaskStartTimeoutMs).toBe(TASK_START_CLI_TIMEOUT_MS);
    expect(defaults.cliTaskStartTimeoutMs).toBeGreaterThan(defaults.daemonDispatchTimeoutMs);
    expect(defaults.cliTaskStartTimeoutMs - defaults.daemonDispatchTimeoutMs).toBeGreaterThanOrEqual(CLI_TASK_TIMEOUT_MARGIN_MS);
    expect(defaults.cliTaskStartTimeoutMs).toBeGreaterThan(DEFAULT_DAEMON_CALL_TIMEOUT_MS);
    expect(defaults.cliTaskControlTimeoutMs).toBe(TASK_CONTROL_CLI_TIMEOUT_MS);
    expect(defaults.cliTaskControlTimeoutMs).toBeGreaterThan(REMOTE_SESSION_SEND_TIMEOUT_MS);
    expect(defaults.titleTimeoutMs).toBe(REMOTE_SESSION_TITLE_TIMEOUT_MS);
    expect(defaults.bindTaskTimeoutMs).toBe(REMOTE_TASK_BIND_TIMEOUT_MS);

    // Even when env tries to set inverted smaller outer budgets, resolver refuses inversion and lifts outer tiers.
    const adjusted = resolveRemoteTaskTimeouts({
      [REMOTE_TASK_TIMEOUT_ENV_KEYS.createSessionMs]: '120000',
      [REMOTE_TASK_TIMEOUT_ENV_KEYS.daemonDispatchMs]: '20000',
      [REMOTE_TASK_TIMEOUT_ENV_KEYS.cliTaskStartMs]: '15000'
    });
    const adjustedSum = adjusted.createSessionTimeoutMs
      + adjusted.titleTimeoutMs
      + adjusted.bindTaskTimeoutMs
      + adjusted.sendPromptTimeoutMs;
    expect(adjusted.createSessionTimeoutMs).toBe(120_000);
    expect(adjusted.daemonDispatchTimeoutMs).toBeGreaterThanOrEqual(adjustedSum);
    expect(adjusted.cliTaskStartTimeoutMs).toBeGreaterThan(adjusted.daemonDispatchTimeoutMs);
  });

  it('passes aligned >15s timeouts from CLI task start / start-plan / append / review / answer and reports clear timeout errors', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-cli-timeout-'));
    tempDirs.push(root);
    const daemonDir = join(root, 'daemon');
    const database = join(root, 'agentdock.db');
    writeState(daemonDir, {
      pid: process.pid,
      ready: true,
      startedAt: new Date().toISOString(),
      cwd: root,
      database,
      address: 'http://127.0.0.1:4414'
    });

    const savedDaemonDir = process.env.AGENTDOCK_DAEMON_DIR;
    process.env.AGENTDOCK_DAEMON_DIR = daemonDir;

    const observedTimeouts: Array<{ path: string; timeoutMs?: number }> = [];
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      const lastCall = timeoutSpy.mock.calls.at(-1);
      observedTimeouts.push({ path: url.pathname, timeoutMs: lastCall?.[0] });
      return new Response(JSON.stringify({
        task: { id: 'atask_1', title: 'demo', state: 'running', round: 0, doneWhen: ['ok'], plan: false },
        accepted: true,
        instanceId: 'w1',
        pluginId: 'builtin:ask-user-question'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    try {
      await runTaskStart(undefined, { title: '跨节点任务', doneWhen: ['ok'], node: 'linux-box', json: true });
      await runTaskStart('atask_plan_1', { json: true });
      await runTaskStart(undefined, { title: '纯计划卡', doneWhen: ['ok'], plan: true, json: true });
      await runTaskAppend('atask_1', { text: '补跑一次', json: true });
      await runTaskReview('atask_1', { verdict: 'rework', json: true });
      await runTaskAnswer('atask_1', { decision: 'confirm', json: true });

      expect(observedTimeouts).toEqual([
        { path: '/api/assistant/tasks', timeoutMs: TASK_START_CLI_TIMEOUT_MS },
        { path: '/api/assistant/tasks/atask_plan_1/start', timeoutMs: TASK_START_CLI_TIMEOUT_MS },
        { path: '/api/assistant/tasks', timeoutMs: DEFAULT_DAEMON_CALL_TIMEOUT_MS },
        { path: '/api/assistant/tasks/atask_1/append', timeoutMs: TASK_START_CLI_TIMEOUT_MS },
        { path: '/api/assistant/tasks/atask_1/review', timeoutMs: TASK_CONTROL_CLI_TIMEOUT_MS },
        { path: '/api/assistant/tasks/atask_1/answer', timeoutMs: TASK_START_CLI_TIMEOUT_MS }
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(6);
    } finally {
      fetchSpy.mockRestore();
      timeoutSpy.mockRestore();
      if (savedDaemonDir === undefined) delete process.env.AGENTDOCK_DAEMON_DIR;
      else process.env.AGENTDOCK_DAEMON_DIR = savedDaemonDir;
    }

    // Verify callDaemonRaw formats actionable timeout errors instead of bare DOMException text.
    const slowServer = createServer((_req, _res) => { /* intentionally hang */ });
    rawServers.push(slowServer);
    await new Promise<void>(resolve => slowServer.listen(0, '127.0.0.1', resolve));
    const addr = slowServer.address() as AddressInfo;

    await expect(
      callDaemonRaw({ address: `http://127.0.0.1:${addr.port}` }, '/api/assistant/tasks', 'POST', { title: 'x' }, { timeoutMs: 60 })
    ).rejects.toThrow(/请求本地 daemon 超时（POST \/api\/assistant\/tasks/);
  });
});

describe('Issue #138: slow cold-start cross-node dispatch, orphan cleanup, and retry safety', () => {
  it('succeeds on slow cold-start (deferStart) across Direct HTTP without blocking CLI or prematurely flipping to review', async () => {
    const startGate = createDeferred<void>();
    let remoteStartCount = 0;
    const sentPrompts: string[] = [];

    const remote = await startRealNode({
      name: 'linux-direct-slow',
      driverFactory: (_agent, _protocol, onEvent) => ({
        start: async () => {
          remoteStartCount += 1;
          await startGate.promise;
        },
        send: async (prompt: string) => {
          sentPrompts.push(prompt);
          onEvent({ type: 'text', data: { text: 'remote slow cold-start succeeded' } });
          onEvent({ type: 'completed', data: { reason: 'end_turn' } });
        },
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: async () => undefined
      })
    });

    const hub = await startRealNode({ name: 'mac-hub-direct' });
    const main = await hub.runtime.start({ agentId: 'claude', cwd: hub.dir, source: 'assistant-main' });
    await hub.assistant.setMainSession(main.id);

    const token = remote.nodes.createAccessToken('hub-direct');
    const directNode = await hub.nodes.addDirectNode({
      url: remote.baseUrl,
      token: token.token,
      name: 'linux-direct-slow'
    });

    // Dispatch via real HTTP POST /api/assistant/tasks while remote driver.start() is still blocked (simulating >30s cold start).
    const t0 = Date.now();
    const task = await hub.assistant.startTask({
      title: '慢冷启动 Claude 远端任务',
      doneWhen: ['远端成功执行并回复'],
      nodeId: directNode.id,
      agentId: 'claude',
      cwd: remote.dir
    });
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThan(3_000);
    expect(task.state).toBe('running');
    expect(task.nodeId).toBe(directNode.id);
    expect(task.sessionId).toBeDefined();
    const remoteSid = task.sessionId!;

    // Remote session already has atomic customTitle, remote_task_bindings, and queued initial task while booting.
    const remoteSessionBooting = await remote.repos.sessions.get(remoteSid);
    expect(remoteSessionBooting).toBeDefined();
    expect(remoteSessionBooting?.customTitle).toBe('慢冷启动 Claude 远端任务');
    expect(remoteSessionBooting?.state).toBe('starting');
    expect(remote.nodes.getRemoteTaskBinding(remoteSid)?.hubTaskId).toBe(task.id);
    expect(await remote.repos.tasks.listBySession(remoteSid)).toHaveLength(1);
    expect(remoteStartCount).toBe(1);

    // Periodic sync while booting must NOT falsely flip the task to review.
    await hub.assistant.syncRemoteTasks(directNode.id);
    expect(hub.assistant.getTask(task.id)?.state).toBe('running');

    // Release slow cold start: queued prompt executes on the same driver and transitions hub task to review.
    startGate.resolve();
    await waitForCondition(async () => {
      const tasks = await remote.repos.tasks.listBySession(remoteSid);
      return tasks[0]?.status === 'completed';
    });
    await hub.assistant.syncRemoteTasks(directNode.id);
    await waitForCondition(() => hub.assistant.getTask(task.id)?.state === 'review');

    expect(remoteStartCount).toBe(1);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toContain(task.id);
    expect(await remote.repos.sessions.list()).toHaveLength(1);
  });

  it('succeeds on slow cold-start (deferStart) across Reverse WSS Tunnel mode without leaking or prematurely completing', async () => {
    const startGate = createDeferred<void>();
    const sentPrompts: string[] = [];

    const spoke = await startRealNode({
      name: 'spoke-tunnel-slow',
      driverFactory: (_agent, _protocol, onEvent) => ({
        start: async () => {
          await startGate.promise;
        },
        send: async (prompt: string) => {
          sentPrompts.push(prompt);
          onEvent({ type: 'text', data: { text: 'tunnel slow cold-start succeeded' } });
          onEvent({ type: 'completed', data: { reason: 'end_turn' } });
        },
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: async () => undefined
      })
    });

    const hub = await startRealNode({ name: 'hub-tunnel-slow' });
    const main = await hub.runtime.start({ agentId: 'claude', cwd: hub.dir, source: 'assistant-main' });
    await hub.assistant.setMainSession(main.id);

    const pair = hub.nodes.createPairing({ name: 'spoke-tunnel-slow', hubUrl: hub.baseUrl });
    const link = await spoke.nodes.joinHub({ hubUrl: hub.baseUrl, pairToken: pair.pairToken, name: 'spoke-tunnel-slow' });
    await waitForCondition(() => hub.nodes.listRemoteNodes().some(n => n.id === link.nodeId && n.status === 'online'));

    const task = await hub.assistant.startTask({
      title: '隧道慢冷启动任务',
      doneWhen: ['隧道远端执行成功'],
      nodeId: link.nodeId,
      agentId: 'claude',
      cwd: spoke.dir
    });
    expect(task.state).toBe('running');
    expect(task.sessionId).toBeDefined();
    const remoteSid = task.sessionId!;

    expect((await spoke.repos.sessions.get(remoteSid))?.state).toBe('starting');
    expect((await spoke.repos.sessions.get(remoteSid))?.customTitle).toBe('隧道慢冷启动任务');

    startGate.resolve();
    await waitForCondition(() => hub.assistant.getTask(task.id)?.state === 'review', 5_000);
    expect(sentPrompts).toHaveLength(1);
    expect(await spoke.repos.sessions.list()).toHaveLength(1);
  });

  it('sweeps deferred remote orphan cleanups on syncRemoteTasks after a transient disconnect during rollback', async () => {
    const remote = await startRealNode({ name: 'remote-deferred-sweep' });
    const hub = await startRealNode({ name: 'hub-deferred-sweep' });
    const main = await hub.runtime.start({ agentId: 'claude', cwd: hub.dir, source: 'assistant-main' });
    await hub.assistant.setMainSession(main.id);

    const tok = remote.nodes.createAccessToken('sweep');
    const directNode = await hub.nodes.addDirectNode({ url: remote.baseUrl, token: tok.token, name: 'remote-deferred-sweep' });

    // Simulate send failure AND immediate cleanup transient failure (node briefly unreachable)
    const origGetTransport = hub.nodes.getTransport.bind(hub.nodes);
    let failNextCleanup = true;
    vi.spyOn(hub.nodes, 'getTransport').mockImplementation(nodeId => {
      const real = origGetTransport(nodeId);
      return {
        ...real,
        mode: real.mode,
        nodeId: real.nodeId,
        isConnected: () => real.isConnected(),
        openWebSocket: opts => real.openWebSocket(opts),
        ping: ms => real.ping(ms),
        close: reason => real.close(reason),
        request: req => real.request(req),
        requestJson: async <T = unknown>(req: Parameters<typeof real.requestJson>[0]): Promise<T> => {
          if (req.method === 'POST' && req.path.endsWith('/send')) {
            throw new RuntimeError('NODE_TIMEOUT', '模拟瞬断超时', 504);
          }
          if (req.method === 'DELETE' && req.path.includes('/orphan') && failNextCleanup) {
            failNextCleanup = false;
            throw new RuntimeError('NODE_UNREACHABLE', '模拟清理时节点瞬断', 502);
          }
          return await real.requestJson<T>(req);
        }
      };
    });

    await expect(hub.assistant.startTask({
      title: '瞬断延迟回收测试',
      doneWhen: ['重连后自动清理'],
      nodeId: directNode.id,
      agentId: 'claude',
      cwd: remote.dir
    })).rejects.toMatchObject({ code: 'REMOTE_TASK_DISPATCH_TIMEOUT' });

    // Orphan still exists immediately after transient cleanup failure
    expect(await remote.repos.sessions.list()).toHaveLength(1);

    // Next syncRemoteTasks (e.g. on reconnect / 4s interval) sweeps the queued orphan cleanly!
    await hub.assistant.syncRemoteTasks(directNode.id);
    expect(await remote.repos.sessions.list()).toEqual([]);
  });

  it('succeeds via real CLI runTaskStart when legacy synchronous remote cold-start exceeds 15s (16s real wall-clock)', async () => {
    const remote = await startRealNode({
      name: 'linux-sync-16s',
      driverFactory: (_agent, _protocol, onEvent) => ({
        start: async () => {
          // Exceeds the old 15s CLI AbortSignal.timeout default to verify end-to-end >15s resilience!
          await new Promise(resolve => setTimeout(resolve, 16_000));
        },
        send: async () => {
          onEvent({ type: 'text', data: { text: '16s cold start ok' } });
          onEvent({ type: 'completed', data: { reason: 'end_turn' } });
        },
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: async () => undefined
      })
    });

    // Disable deferStart on Hub to explicitly exercise the legacy synchronous slow POST /api/sessions path.
    const hub = await startRealNode({ name: 'mac-hub-sync-16s', remoteSessionDeferStart: false });
    const main = await hub.runtime.start({ agentId: 'claude', cwd: hub.dir, source: 'assistant-main' });
    await hub.assistant.setMainSession(main.id);

    const token = remote.nodes.createAccessToken('hub-sync-16s');
    const directNode = await hub.nodes.addDirectNode({
      url: remote.baseUrl,
      token: token.token,
      name: 'linux-sync-16s'
    });

    // Point real CLI runTaskStart at the live Hub daemon HTTP server.
    const cliDaemonDir = join(hub.dir, 'cli-daemon');
    writeState(cliDaemonDir, {
      pid: process.pid,
      ready: true,
      startedAt: new Date().toISOString(),
      cwd: hub.dir,
      database: hub.dbPath,
      webConsoleUrl: `${hub.baseUrl}/?t=${encodeURIComponent(hub.masterToken)}`
    });
    const savedDaemonDir = process.env.AGENTDOCK_DAEMON_DIR;
    const savedSessionId = process.env.agentdock_session_id;
    process.env.AGENTDOCK_DAEMON_DIR = cliDaemonDir;
    delete process.env.agentdock_session_id;

    try {
      const t0 = Date.now();
      const rawOut = await runTaskStart(undefined, {
        title: '16秒同步慢冷启动验证',
        doneWhen: ['跨节点派发不触发 15s 超时'],
        node: directNode.id,
        agent: 'claude',
        cwd: remote.dir,
        from: main.id,
        json: true
      });
      const elapsedMs = Date.now() - t0;
      expect(elapsedMs).toBeGreaterThanOrEqual(15_500);

      const parsed = JSON.parse(rawOut) as { task: { id: string; state: string; sessionId?: string; nodeId?: string } };
      expect(parsed.task.state).toBe('running');
      expect(parsed.task.nodeId).toBe(directNode.id);
      expect(parsed.task.sessionId).toBeDefined();

      const remoteSession = await remote.repos.sessions.get(parsed.task.sessionId!);
      expect(remoteSession?.customTitle).toBe('16秒同步慢冷启动验证');
      expect(remote.nodes.getRemoteTaskBinding(parsed.task.sessionId!)?.hubTaskId).toBe(parsed.task.id);
      await waitForCondition(async () => (await remote.repos.tasks.listBySession(parsed.task.sessionId!))[0]?.status === 'completed');
    } finally {
      if (savedDaemonDir === undefined) delete process.env.AGENTDOCK_DAEMON_DIR;
      else process.env.AGENTDOCK_DAEMON_DIR = savedDaemonDir;
      if (savedSessionId === undefined) delete process.env.agentdock_session_id;
      else process.env.agentdock_session_id = savedSessionId;
    }
  }, 30_000);

  it('reclaims remote orphan session on mid-flight cold-start timeout in both Direct and Tunnel modes even when driver resolves late', async () => {
    for (const mode of ['direct', 'tunnel'] as const) {
      const startGates: Array<Deferred<void>> = [];
      const stopSpy = vi.fn(async () => undefined);

      const remote = await startRealNode({
        name: `remote-timeout-${mode}`,
        driverFactory: () => ({
          start: async () => {
            const gate = createDeferred<void>();
            startGates.push(gate);
            await gate.promise;
          },
          send: async () => undefined,
          interrupt: async () => undefined,
          resume: async () => undefined,
          stop: stopSpy
        })
      });

      const hub = await startRealNode({
        name: `hub-timeout-${mode}`,
        remoteSessionDeferStart: false,
        remoteTaskTimeouts: {
          createSessionTimeoutMs: 180,
          titleTimeoutMs: 100,
          bindTaskTimeoutMs: 100,
          sendPromptTimeoutMs: 180,
          daemonDispatchTimeoutMs: 560
        }
      });
      const main = await hub.runtime.start({ agentId: 'claude', cwd: hub.dir, source: 'assistant-main' });
      await hub.assistant.setMainSession(main.id);

      let targetNodeId: string;
      if (mode === 'direct') {
        const tok = remote.nodes.createAccessToken('direct-timeout');
        const added = await hub.nodes.addDirectNode({ url: remote.baseUrl, token: tok.token, name: `node-${mode}` });
        targetNodeId = added.id;
      } else {
        const pair = hub.nodes.createPairing({ name: `node-${mode}`, hubUrl: hub.baseUrl });
        const link = await remote.nodes.joinHub({ hubUrl: hub.baseUrl, pairToken: pair.pairToken, name: `node-${mode}` });
        await waitForCondition(() => hub.nodes.listRemoteNodes().some(n => n.id === link.nodeId && n.status === 'online'));
        targetNodeId = link.nodeId;
      }

      // Repeat 3 consecutive timeouts (simulating user/agent retrying N times): zero orphan shells must accumulate!
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await expect(hub.assistant.startTask({
          title: `超时重试 #${attempt}`,
          doneWhen: ['无孤儿遗留'],
          nodeId: targetNodeId,
          agentId: 'claude',
          cwd: remote.dir
        })).rejects.toMatchObject({ code: 'REMOTE_TASK_DISPATCH_TIMEOUT', statusCode: 504 });
      }

      // Release all late-finishing driver.start() promises (simulating T+31s late completion after T+30s timeout).
      for (const gate of startGates) gate.resolve();
      await waitForCondition(async () => (await remote.repos.sessions.list()).length === 0, 4_000);

      expect(stopSpy).toHaveBeenCalledWith({ discardSession: true });
      expect(await remote.repos.sessions.list()).toEqual([]);
      expect(hub.assistant.listTasks()).toEqual([]);
    }
  });

  it('rolls back and deletes remote orphan session + binding when bind or prompt dispatch fails, preserving planned task and preventing leaks across N retries', async () => {
    const remote = await startRealNode({ name: 'remote-rollback' });
    const hub = await startRealNode({ name: 'hub-rollback' });
    const main = await hub.runtime.start({ agentId: 'claude', cwd: hub.dir, source: 'assistant-main' });
    await hub.assistant.setMainSession(main.id);

    const tok = remote.nodes.createAccessToken('rollback');
    const directNode = await hub.nodes.addDirectNode({ url: remote.baseUrl, token: tok.token, name: 'remote-rollback' });

    // Inject failure on remote runtime.dispatch for the first 3 attempts (session creation + bind succeed, send fails!)
    let remainingSendFailures = 3;
    const origDispatch = remote.runtime.dispatch.bind(remote.runtime);
    vi.spyOn(remote.runtime, 'dispatch').mockImplementation(async (...args) => {
      if (remainingSendFailures > 0) {
        remainingSendFailures -= 1;
        throw new RuntimeError('MOCK_SEND_FAILED', '模拟远端首条消息下发失败', 503);
      }
      return origDispatch(...args);
    });

    // Create a planned remote task and fail 2 retries: planned task must remain untouched (`plan: true, state: 'review'`)
    // and remote must have 0 sessions and 0 bindings after each failure.
    const planned = hub.assistant.planTask({
      title: '失败回滚与重复重试验证',
      doneWhen: ['重试不泄漏空壳'],
      nodeId: directNode.id,
      agentId: 'claude',
      cwd: remote.dir
    });

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await expect(hub.assistant.startPlannedTask(planned.id)).rejects.toThrow(/模拟远端首条消息下发失败/);
      expect(await remote.repos.sessions.list()).toEqual([]);
      const stillPlanned = hub.assistant.getTask(planned.id)!;
      expect(stillPlanned.plan).toBe(true);
      expect(stillPlanned.state).toBe('review');
      expect(stillPlanned.sessionId).toBeUndefined();
    }

    // 3rd attempt (new task) also fails -> still 0 remote sessions and 0 extra hub tasks!
    await expect(hub.assistant.startTask({
      title: '新任务派发失败回滚',
      doneWhen: ['无空壳'],
      nodeId: directNode.id,
      agentId: 'claude',
      cwd: remote.dir
    })).rejects.toThrow(/模拟远端首条消息下发失败/);
    expect(await remote.repos.sessions.list()).toEqual([]);
    expect(hub.assistant.listTasks()).toHaveLength(1); // Only the untouched planned task

    // 4th attempt (retry planned task after fault clears) -> succeeds cleanly with exactly 1 remote session!
    const started = await hub.assistant.startPlannedTask(planned.id);
    expect(started.plan).toBe(false);
    expect(started.state).toBe('running');
    expect(started.sessionId).toBeDefined();
    expect(await remote.repos.sessions.list()).toHaveLength(1);
    expect(remote.nodes.getRemoteTaskBinding(started.sessionId!)?.hubTaskId).toBe(planned.id);
  });

  it('aborts in-flight HTTP POST /api/assistant/tasks when caller disconnects and cleans up remote orphan session', async () => {
    const startGate = createDeferred<void>();
    const remote = await startRealNode({
      name: 'remote-http-abort',
      driverFactory: () => ({
        start: async () => { await startGate.promise; },
        send: async () => undefined,
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: async () => undefined
      })
    });
    const hub = await startRealNode({ name: 'hub-http-abort', remoteSessionDeferStart: false });
    const main = await hub.runtime.start({ agentId: 'claude', cwd: hub.dir, source: 'assistant-main' });
    await hub.assistant.setMainSession(main.id);

    const tok = remote.nodes.createAccessToken('http-abort');
    const directNode = await hub.nodes.addDirectNode({ url: remote.baseUrl, token: tok.token, name: 'remote-http-abort' });

    const clientAbort = new AbortController();
    const reqPromise = fetch(`${hub.baseUrl}/api/assistant/tasks`, {
      method: 'POST',
      headers: {
        cookie: hub.masterCookie,
        'x-forwarded-for': '203.0.113.50',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        title: '客户端中途断连测试',
        doneWhen: ['断连后回收孤儿'],
        nodeId: directNode.id,
        agentId: 'claude',
        cwd: remote.dir
      }),
      signal: clientAbort.signal
    });

    // Wait until remote has actually created the session row and entered driver.start()
    await waitForCondition(async () => (await remote.repos.sessions.list()).length === 1);

    // Abort client HTTP connection mid-flight (simulating Ctrl+C or client abort)
    clientAbort.abort();
    await expect(reqPromise).rejects.toThrow();

    // Release driver.start() late and verify zero orphan sessions and zero hub tasks remain
    startGate.resolve();
    await waitForCondition(async () => (await remote.repos.sessions.list()).length === 0, 4_000);
    expect(hub.assistant.listTasks()).toEqual([]);
  });

  it('deduplicates POST /api/sessions with idempotencyKey and protects non-orphan sessions from DELETE /orphan', async () => {
    let startCount = 0;
    const remote = await startRealNode({
      name: 'remote-idem',
      driverFactory: (_agent, _protocol, onEvent) => ({
        start: async () => { startCount += 1; },
        send: async () => {
          onEvent({ type: 'text', data: { text: 'real conversation' } });
          onEvent({ type: 'completed', data: { reason: 'end_turn' } });
        },
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: async () => undefined
      })
    });

    const headers = {
      cookie: remote.masterCookie,
      'x-forwarded-for': '203.0.113.50',
      'content-type': 'application/json'
    };

    const res1 = await fetch(`${remote.baseUrl}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'claude', cwd: remote.dir, title: '幂等会话', idempotencyKey: 'idem-key-1' })
    });
    expect(res1.status).toBe(200);
    const s1 = await res1.json() as { id: string; customTitle?: string };
    expect(s1.customTitle).toBe('幂等会话');

    const res2 = await fetch(`${remote.baseUrl}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'claude', cwd: remote.dir, title: '幂等会话', idempotencyKey: 'idem-key-1' })
    });
    expect(res2.status).toBe(200);
    const s2 = await res2.json() as { id: string };
    expect(s2.id).toBe(s1.id);
    expect(startCount).toBe(1);
    expect(await remote.repos.sessions.list()).toHaveLength(1);

    // Send a real message -> DELETE /api/sessions/:id/orphan MUST refuse with 409 SESSION_NOT_ORPHAN!
    await remote.runtime.dispatch(s1.id, 'real prompt');
    await waitForCondition(async () => (await remote.repos.tasks.listBySession(s1.id))[0]?.status === 'completed');

    const refused = await fetch(`${remote.baseUrl}/api/sessions/${s1.id}/orphan`, {
      method: 'DELETE',
      headers: { cookie: remote.masterCookie, 'x-forwarded-for': '203.0.113.50' }
    });
    expect(refused.status).toBe(409);
    expect((await refused.json() as { error: { code: string } }).error.code).toBe('SESSION_NOT_ORPHAN');
    expect(await remote.repos.sessions.get(s1.id)).toBeDefined();
  });

  it('falls back to archive when legacy remote lacks DELETE /orphan and preserves local single-node task start regression', async () => {
    // 1. Legacy remote fallback test for cleanupRemoteOrphanSession
    const calls: Array<{ method: string; path: string }> = [];
    const fakeNodes = {
      getTransport: () => ({
        requestJson: async (req: { method: string; path: string }) => {
          calls.push({ method: req.method, path: req.path });
          if (req.method === 'DELETE' && req.path.includes('/orphan')) {
            throw new RuntimeError('REMOTE_NODE_ERROR', 'Not Found', 404);
          }
          return { ok: true };
        }
      })
    };
    const cleanup = await cleanupRemoteOrphanSession(fakeNodes as never, 'node_legacy', 'ses_legacy_1', { hubTaskId: 'atask_1' });
    expect(cleanup).toEqual({ cleaned: true, method: 'archive' });
    expect(calls).toEqual([
      { method: 'DELETE', path: '/api/sessions/ses_legacy_1/orphan?hubTaskId=atask_1' },
      { method: 'POST', path: '/api/sessions/ses_legacy_1/archive' }
    ]);

    // 2. Local single-node task start regression (no NodeService required)
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-local-reg-'));
    tempDirs.push(dir);
    const repos = createRepositories(':memory:');
    await repos.agents.save(createMockAgent(dir, 'claude'));
    const runtime = new AgentDockRuntime(repos, {
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, onEvent) => ({
        start: async () => undefined,
        send: async () => {
          onEvent({ type: 'text', data: { text: 'local done' } });
          onEvent({ type: 'completed', data: { reason: 'end_turn' } });
        },
        interrupt: async () => undefined,
        resume: async () => undefined,
        stop: async () => undefined
      })
    });
    const assistant = new AssistantService({ databaseUrl: ':memory:', runtime, repos });
    try {
      await assistant.initialize();
      const main = await runtime.start({ agentId: 'claude', cwd: dir, source: 'assistant-main' });
      await assistant.setMainSession(main.id);
      const localTask = await assistant.startTask({
        title: '本机回归任务',
        doneWhen: ['正常启动执行'],
        cwd: dir
      });
      expect(localTask.state).toBe('running');
      expect(localTask.nodeId).toBeUndefined();
      expect(localTask.sessionId).toBeDefined();
      await waitForCondition(async () => (await repos.tasks.listBySession(localTask.sessionId!))[0]?.status === 'completed');
    } finally {
      await assistant.close();
      await runtime.shutdown();
      repos.close();
    }
  });
});
