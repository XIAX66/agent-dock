import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createRepositories, openDatabase } from '@agent-dock/agent-dock-storage';
import {
  makeId,
  NODE_AUTH_HEADER,
  NODE_HOP_HEADER,
  NODE_MUTUAL_REGISTER_PATH,
  NODE_ORIGIN_HEADER,
  now,
  type AgentConfig,
  type AgentEvent,
  type NodeDescriptor,
  type NodeInboundPeer,
  type NodeSelfIdentity,
  type RepositoryBundle,
  type Session,
  type SessionState,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { buildApp } from '../app.js';
import { AssistantService } from '../assistant/service.js';
import { larkBotsConfigKey } from '../lark/config.js';
import { OutputPluginService } from '../output-plugins/service.js';
import { issueMasterToken, webAccessCookieNameFor } from '../web-access.js';
import { NodeService } from './service.js';

interface TestNodeInstance {
  name: string;
  dir: string;
  dbPath: string;
  baseUrl: string;
  port: number;
  secret: string;
  masterToken: string;
  masterCookie: string;
  repos: RepositoryBundle;
  runtime: ReturnType<typeof createFakeRuntime>;
  nodes: NodeService;
  assistant: AssistantService;
  outputPlugins: OutputPluginService;
  app: Awaited<ReturnType<typeof buildApp>>;
  close(): Promise<void>;
}

/**
 * 轻量级内存驱动 + 真实 SQLite 持久化 Runtime：
 * 用于双实例端到端集成测试，完整走真实 HTTP / SSE / WebSocket / Fastify / SQLite / Auth 链路，
 * 不依赖外部真实 LLM CLI 进程，保证测试毫秒级确定性收敛。
 */
function createFakeRuntime(repos: RepositoryBundle, defaultCwd: string, agents: AgentConfig[]) {
  const statusListeners = new Set<(event: { sessionId: string; state: SessionState; error?: string; interruptIntent?: 'user' | 'agent_cancelled' | 'daemon_restart'; queued?: boolean }) => void>();
  const eventListeners = new Map<string, Set<(event: AgentEvent) => void>>();
  const seqBySession = new Map<string, number>();

  const nextSeq = async (sessionId: string): Promise<number> => {
    const cached = seqBySession.get(sessionId);
    if (cached !== undefined) {
      seqBySession.set(sessionId, cached + 1);
      return cached + 1;
    }
    const max = await repos.events.maxSequence(sessionId);
    seqBySession.set(sessionId, max + 1);
    return max + 1;
  };

  const emitEvent = async (sessionId: string, type: AgentEvent['type'], data: Record<string, unknown>) => {
    const event: AgentEvent = {
      id: makeId('evt'),
      sessionId,
      sequence: await nextSeq(sessionId),
      type,
      timestamp: now(),
      data
    };
    await repos.events.append(event);
    for (const listener of eventListeners.get(sessionId) ?? []) {
      try { listener(event); } catch { /* ignore */ }
    }
    return event;
  };

  const setState = async (sessionId: string, state: SessionState, error?: string) => {
    const session = await repos.sessions.get(sessionId);
    if (!session) return;
    session.state = state;
    session.error = error;
    session.updatedAt = now();
    await repos.sessions.save(session);
    for (const listener of statusListeners) {
      try { listener({ sessionId, state, ...(error ? { error } : {}) }); } catch { /* ignore */ }
    }
  };

  const runtime = {
    async listAgents(includeDisabled = false) {
      return includeDisabled ? agents : agents.filter(a => !a.disabled);
    },
    async listSessions() {
      return repos.sessions.list();
    },
    async getSession(id: string) {
      return repos.sessions.get(id);
    },
    async getSessionWithTitle(id: string) {
      const s = await repos.sessions.get(id);
      if (!s) return undefined;
      return { ...s, title: s.customTitle || s.agentTitle || s.title };
    },
    async setSessionTitle(id: string, title: string | null) {
      await repos.sessions.saveTitles(id, { customTitle: title, updatedAt: now() });
      return repos.sessions.get(id);
    },
    async start(input: { agentId: string; cwd?: string; model?: string; reasoningEffort?: string; source?: string; sourceId?: string; systemPrompt?: string }) {
      const stamp = now();
      const session: Session = {
        id: makeId('ses'),
        agentId: input.agentId,
        state: 'idle',
        cwd: input.cwd || defaultCwd,
        ...(input.model ? { model: input.model } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.source ? { source: input.source } : {}),
        ...(input.sourceId ? { sourceId: input.sourceId } : {}),
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
        runId: makeId('run'),
        createdAt: stamp,
        updatedAt: stamp
      };
      await repos.sessions.save(session);
      return session;
    },
    async dispatch(sessionId: string, prompt: string, _mode?: string, agentPrompt?: string, _risk?: unknown, origin?: string) {
      const session = await repos.sessions.get(sessionId);
      if (!session) throw new Error(`Session not found: ${sessionId}`);
      const stamp = now();
      const task: TaskRecord = {
        id: makeId('task'),
        sessionId,
        prompt,
        sentPrompt: agentPrompt ?? prompt,
        status: 'running',
        origin: origin ?? null,
        createdAt: stamp,
        updatedAt: stamp
      };
      await repos.tasks.save(task);
      await emitEvent(sessionId, 'text', { role: 'user', text: prompt, ...(origin ? { origin } : {}) });
      await setState(sessionId, 'thinking');
      return task;
    },
    async completeTurn(sessionId: string, assistantReply: string) {
      const tasks = await repos.tasks.listBySession(sessionId);
      for (const t of tasks) {
        if (t.status === 'running') {
          t.status = 'completed';
          t.finalText = assistantReply;
          t.updatedAt = now();
          await repos.tasks.save(t);
        }
      }
      await emitEvent(sessionId, 'text', { role: 'assistant', text: assistantReply });
      await setState(sessionId, 'idle');
    },
    async emitLiveEvent(sessionId: string, type: AgentEvent['type'], data: Record<string, unknown>) {
      return emitEvent(sessionId, type, data);
    },
    async stop(sessionId: string) {
      await setState(sessionId, 'stopped');
    },
    async restart(sessionId: string) {
      await setState(sessionId, 'idle');
      return (await repos.sessions.get(sessionId))!;
    },
    async getTasks(sessionId: string) {
      return repos.tasks.listBySession(sessionId);
    },
    async getRecentEvents(sessionId: string, limit: number, before?: number) {
      return repos.events.listRecent(sessionId, limit, before);
    },
    async getEventPage(sessionId: string, after: number, limit: number) {
      return repos.events.listPage(sessionId, { after, limit });
    },
    async maxEventSequence(sessionId: string) {
      return repos.events.maxSequence(sessionId);
    },
    async countEvents(sessionId: string) {
      return repos.events.countBySession(sessionId);
    },
    subscribe(sessionId: string, listener: (event: AgentEvent) => void) {
      let set = eventListeners.get(sessionId);
      if (!set) { set = new Set(); eventListeners.set(sessionId, set); }
      set.add(listener);
      return () => { set?.delete(listener); };
    },
    onStatus(listener: (event: { sessionId: string; state: SessionState; error?: string; interruptIntent?: 'user' | 'agent_cancelled' | 'daemon_restart'; queued?: boolean }) => void) {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    }
  };
  return runtime;
}

const activeInstances: TestNodeInstance[] = [];
const tempDirs: string[] = [];

async function startTestNode(options: {
  name: string;
  dir?: string;
  agents?: AgentConfig[];
  larkBots?: Array<{ appId: string; appSecret: string; name: string }>;
}): Promise<TestNodeInstance> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), `agentdock-fed-${options.name}-`));
  if (!options.dir) tempDirs.push(dir);
  const dbPath = join(dir, 'agentdock.db');
  const repos = createRepositories(dbPath);
  const secret = `secret_${options.name}_${makeId('s')}`;
  const masterToken = issueMasterToken(secret);
  const masterCookie = `${webAccessCookieNameFor('master', secret)}=${encodeURIComponent(masterToken)}`;

  if (options.larkBots?.length) {
    await repos.config.set(larkBotsConfigKey, JSON.stringify(options.larkBots));
  }

  const agents: AgentConfig[] = options.agents ?? [
    {
      id: 'codex',
      name: 'Codex',
      command: 'codex',
      args: [],
      protocol: 'acp',
      cwd: dir,
      env: { SECRET_API_KEY: 'must-not-leak' },
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true
    }
  ];
  const runtime = createFakeRuntime(repos, dir, agents);

  let actualPort = 0;
  const nodes = new NodeService({
    databaseUrl: dbPath,
    runtime: runtime as never,
    localApiBaseUrl: () => `http://127.0.0.1:${actualPort}`,
    defaultCwd: dir,
    version: '0.4.26-test',
    listLarkBots: async () => (options.larkBots ?? []).map(bot => ({ appId: bot.appId, name: bot.name, listening: true })),
    tunnelHeartbeatIntervalMs: 5_000,
    tunnelHeartbeatTimeoutMs: 2_000,
    spokeInitialReconnectMs: 80,
    spokeMaxReconnectMs: 400,
    spokeSyncIntervalMs: 60_000,
    directHealthIntervalMs: 0
  });
  nodes.setLocalNodeName(options.name);

  const outputPlugins = new OutputPluginService({
    config: repos.config,
    channelMappings: repos.channelMappings,
    runtime: runtime as never,
    disableLocalPlugins: true
  });

  const assistant = new AssistantService({
    databaseUrl: dbPath,
    runtime: runtime as never,
    repos,
    nodes,
    outputPlugins
  });
  await assistant.initialize();

  const app = await buildApp(runtime as never, {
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
  const instance: TestNodeInstance = {
    name: options.name,
    dir,
    dbPath,
    baseUrl,
    port: actualPort,
    secret,
    masterToken,
    masterCookie,
    repos,
    runtime,
    nodes,
    assistant,
    outputPlugins,
    app,
    async close() {
      if (closed) return;
      closed = true;
      await nodes.close();
      await assistant.close();
      await app.close();
      repos.close();
    }
  };
  activeInstances.push(instance);
  return instance;
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000, intervalMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition did not become true within ${timeoutMs}ms`);
}

/** 模拟来自远程浏览器的带 XFF 请求（禁止走本机回环免登兜底，真实检验 master cookie 与节点鉴权）。 */
function authedHeaders(node: TestNodeInstance, extra: Record<string, string> = {}): Record<string, string> {
  return {
    cookie: node.masterCookie,
    'x-forwarded-for': '203.0.113.50',
    ...extra
  };
}

afterEach(async () => {
  for (const inst of activeInstances.splice(0).reverse()) {
    await inst.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Multi-node federation dual-instance E2E', () => {
  it('supports reverse WSS tunnel pairing, HTTP/SSE/Terminal WS proxy, offline cache degradation, restart auto-reconnect, and revocation', async () => {
    const hub = await startTestNode({
      name: 'hub-sg',
      larkBots: [{ appId: 'cli_hub_bot', appSecret: 'hub_super_secret', name: 'Hub 调度机器人' }]
    });
    const spokeDir = mkdtempSync(join(tmpdir(), 'agentdock-fed-spoke-persist-'));
    tempDirs.push(spokeDir);
    let spoke = await startTestNode({
      name: 'mac-mini',
      dir: spokeDir,
      larkBots: [{ appId: 'cli_mac_bot', appSecret: 'mac_super_secret', name: 'Mac 独立机器人' }]
    });

    // 1. Hub 生成一次性配对码，验证不落明文
    const pairRes = await fetch(`${hub.baseUrl}/api/nodes/pair`, {
      method: 'POST',
      headers: authedHeaders(hub, { 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'mac-mini', hubUrl: hub.baseUrl })
    });
    expect(pairRes.status).toBe(201);
    const pairInfo = await pairRes.json() as { pairId: string; pairToken: string; joinCommand: string };
    expect(pairInfo.pairToken.startsWith('adp_')).toBe(true);
    expect(pairInfo.joinCommand).toContain('agent-dock node join');

    const rawHubNodesDb = openDatabase(`${hub.dbPath}.nodes.db`);
    try {
      const rows = rawHubNodesDb.prepare('SELECT * FROM node_pairings').all();
      expect(JSON.stringify(rows)).not.toContain(pairInfo.pairToken);
    } finally {
      rawHubNodesDb.close();
    }

    // 2. Spoke 通过反向 WSS 隧道加入 Hub
    const link = await spoke.nodes.joinHub({ hubUrl: hub.baseUrl, pairToken: pairInfo.pairToken, name: 'mac-mini' });
    expect(link.status).toBe('connected');
    const spokeNodeId = link.nodeId;

    // 一次性配对码禁止重放
    await expect(spoke.nodes.joinHub({ hubUrl: hub.baseUrl, pairToken: pairInfo.pairToken })).rejects.toThrow(/无效|已使用|已过期/);

    // 校验 Hub /api/nodes 看到 Spoke 在线、能力、独立飞书摘要且不泄露 appSecret / env
    await waitForCondition(() => hub.nodes.listRemoteNodes().some(n => n.id === spokeNodeId && n.status === 'online'));
    const listRes = await fetch(`${hub.baseUrl}/api/nodes`, { headers: authedHeaders(hub) });
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as { nodes: Array<Record<string, any>> };
    expect(JSON.stringify(listJson)).not.toContain('hub_super_secret');
    expect(JSON.stringify(listJson)).not.toContain('mac_super_secret');
    expect(JSON.stringify(listJson)).not.toContain('must-not-leak');
    const remoteDesc = listJson.nodes.find(n => n.id === spokeNodeId)!;
    expect(remoteDesc.status).toBe('online');
    expect(remoteDesc.transport).toBe('tunnel');
    expect(remoteDesc.capabilities.larkBots).toEqual([{ appId: 'cli_mac_bot', name: 'Mac 独立机器人', listening: true }]);

    // 3. 经反向 WSS 隧道透明代理 HTTP：在 Spoke 上建会话（严格 Local-First，Hub 库绝不落会话行）
    const createRes = await fetch(`${hub.baseUrl}/api/nodes/${spokeNodeId}/proxy/api/sessions`, {
      method: 'POST',
      headers: authedHeaders(hub, { 'content-type': 'application/json' }),
      body: JSON.stringify({ agentId: 'codex', cwd: spoke.dir })
    });
    expect(createRes.status).toBe(200);
    const remoteSession = await createRes.json() as Session;
    expect(remoteSession.id.startsWith('ses_')).toBe(true);
    expect(await spoke.repos.sessions.get(remoteSession.id)).toBeDefined();
    expect(await hub.repos.sessions.get(remoteSession.id)).toBeUndefined();

    // 4. 经反向 WSS 隧道透明代理实时 SSE 流（流式分块实时透传 + 断连清理）
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${hub.baseUrl}/api/nodes/${spokeNodeId}/proxy/api/sessions/${remoteSession.id}/stream?after=0`, {
      headers: authedHeaders(hub),
      signal: sseAbort.signal
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // 在 Spoke 上实时发出事件，验证 Hub 端流式收到
    await spoke.runtime.emitLiveEvent(remoteSession.id, 'text', { role: 'assistant', text: 'tunnel-sse-chunk-1' });
    let collected = '';
    const sseDeadline = Date.now() + 4_000;
    while (!collected.includes('tunnel-sse-chunk-1') && Date.now() < sseDeadline) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    expect(collected).toContain('tunnel-sse-chunk-1');
    sseAbort.abort();
    await reader.cancel().catch(() => undefined);

    // 5. 经反向 WSS 隧道透明代理终端 WebSocket（验证单条 WSS 复用 HTTP + SSE + Terminal WS）
    const termWsUrl = `ws://127.0.0.1:${hub.port}/api/nodes/${spokeNodeId}/proxy/api/sessions/${remoteSession.id}/terminal`;
    const termWs = new WebSocket(termWsUrl, {
      headers: { cookie: hub.masterCookie, 'x-forwarded-for': '203.0.113.50' }
    });
    const firstTermFrame = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Terminal WS over tunnel timed out')), 5_000);
      termWs.once('message', data => {
        clearTimeout(timer);
        resolve(data.toString('utf8'));
      });
      termWs.once('error', err => {
        clearTimeout(timer);
        reject(err);
      });
    });
    expect(firstTermFrame).toContain('"type":"output"');
    termWs.close();

    // 刷新聚合会话列表，确认缓存已写入 Hub
    const aggOnlineRes = await fetch(`${hub.baseUrl}/api/nodes/sessions`, { headers: authedHeaders(hub) });
    expect(aggOnlineRes.status).toBe(200);
    const aggOnline = await aggOnlineRes.json() as { sessions: Array<{ id: string; nodeId: string; stale?: boolean }>; degradedNodeIds: string[] };
    expect(aggOnline.degradedNodeIds).toEqual([]);
    expect(aggOnline.sessions.some(s => s.id === remoteSession.id && s.nodeId === spokeNodeId && s.stale === false)).toBe(true);

    // 6. Spoke 离线：验证 Hub 优雅降级返回 stale 缓存会话，不报错消失
    await spoke.close();
    await waitForCondition(() => hub.nodes.listRemoteNodes().some(n => n.id === spokeNodeId && n.status === 'offline'));

    const aggOfflineRes = await fetch(`${hub.baseUrl}/api/nodes/sessions`, { headers: authedHeaders(hub) });
    expect(aggOfflineRes.status).toBe(200);
    const aggOffline = await aggOfflineRes.json() as { sessions: Array<{ id: string; nodeId: string; stale?: boolean; nodeStatus: string }>; degradedNodeIds: string[] };
    expect(aggOffline.degradedNodeIds).toContain(spokeNodeId);
    const cachedItem = aggOffline.sessions.find(s => s.id === remoteSession.id);
    expect(cachedItem).toBeDefined();
    expect(cachedItem?.stale).toBe(true);
    expect(cachedItem?.nodeStatus).toBe('offline');

    // 7. Spoke 以同一数据目录重启：无需重新 join，自动从持久化配置重连 Hub！
    spoke = await startTestNode({ name: 'mac-mini', dir: spokeDir });
    await waitForCondition(() => hub.nodes.listRemoteNodes().some(n => n.id === spokeNodeId && n.status === 'online'), 6_000);

    // 8. Hub 一键吊销节点：立即断开隧道，Spoke 标记 revoked 停止重连，后续重连被 401 拒绝
    const revokeRes = await fetch(`${hub.baseUrl}/api/nodes/${spokeNodeId}/revoke`, {
      method: 'POST',
      headers: authedHeaders(hub)
    });
    expect(revokeRes.status).toBe(200);
    await waitForCondition(() => spoke.nodes.listHubLinks().some(l => l.nodeId === spokeNodeId && l.status === 'revoked'), 5_000);
    expect(hub.nodes.listRemoteNodes().find(n => n.id === spokeNodeId)?.status).toBe('revoked');

    // 被吊销节点发起代理请求应直接 403 NODE_REVOKED
    const revokedProxyRes = await fetch(`${hub.baseUrl}/api/nodes/${spokeNodeId}/proxy/api/sessions`, {
      headers: authedHeaders(hub)
    });
    expect(revokedProxyRes.status).toBe(403);
  });

  it('supports Direct HTTP mode with dedicated node tokens, hop-loop protection, path whitelist, and token revocation', async () => {
    const hub = await startTestNode({ name: 'hub-direct' });
    const target = await startTestNode({ name: 'server-b' });

    // Target 签发独立直连访问密钥
    const tokenRes = await fetch(`${target.baseUrl}/api/nodes/access-tokens`, {
      method: 'POST',
      headers: authedHeaders(target, { 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'for-hub-direct' })
    });
    expect(tokenRes.status).toBe(201);
    const createdToken = await tokenRes.json() as { id: string; token: string };
    expect(createdToken.token.startsWith('adn_')).toBe(true);

    // 用错误密钥或 Hub master token 添加直连节点必须失败（401）
    const badAdd = await fetch(`${hub.baseUrl}/api/nodes/direct`, {
      method: 'POST',
      headers: authedHeaders(hub, { 'content-type': 'application/json' }),
      body: JSON.stringify({ url: target.baseUrl, token: 'adn_wrong_token_12345', name: 'bad' })
    });
    expect(badAdd.status).toBe(401);

    // 禁止把自身添加为直连节点（自环拦截）
    const selfToken = hub.nodes.createAccessToken('self-test');
    const selfAdd = await fetch(`${hub.baseUrl}/api/nodes/direct`, {
      method: 'POST',
      headers: authedHeaders(hub, { 'content-type': 'application/json' }),
      body: JSON.stringify({ url: hub.baseUrl, token: selfToken.token, name: 'self' })
    });
    expect(selfAdd.status).toBe(400);

    // 用正确独立密钥添加正向直连节点
    const addRes = await fetch(`${hub.baseUrl}/api/nodes/direct`, {
      method: 'POST',
      headers: authedHeaders(hub, { 'content-type': 'application/json' }),
      body: JSON.stringify({ url: target.baseUrl, token: createdToken.token, name: 'server-b', tags: ['linux'] })
    });
    expect(addRes.status).toBe(201);
    const { node: directNode } = await addRes.json() as { node: { id: string; status: string; transport: string } };
    expect(directNode.status).toBe('online');
    expect(directNode.transport).toBe('direct');

    // 防环路 X-AgentDock-Hop 守卫：携带 hop=1 的代理请求必须被 508 拦截
    const hopBlocked = await fetch(`${hub.baseUrl}/api/nodes/${directNode.id}/proxy/api/sessions`, {
      headers: authedHeaders(hub, { [NODE_HOP_HEADER]: '1' })
    });
    expect(hopBlocked.status).toBe(508);

    // 路径白名单守卫：禁止代理 auth / nodes / agent-tools
    for (const forbidden of ['/api/auth/login', '/api/nodes/pair', '/api/lark/agent-tools/send']) {
      const denied = await fetch(`${hub.baseUrl}/api/nodes/${directNode.id}/proxy${forbidden}`, {
        headers: authedHeaders(hub)
      });
      expect(denied.status).toBe(403);
    }

    // 即使在 localhost，携带 X-AgentDock-Hop 但不带合法节点密钥直打 Target 也不得吃本机免登绕过
    const unauthHopDirect = await fetch(`${target.baseUrl}/api/sessions`, {
      headers: { [NODE_HOP_HEADER]: '1' }
    });
    expect(unauthHopDirect.status).toBe(401);

    // 正常 Direct 透明代理建会话 + SSE 流式转发
    const sesRes = await fetch(`${hub.baseUrl}/api/nodes/${directNode.id}/proxy/api/sessions`, {
      method: 'POST',
      headers: authedHeaders(hub, { 'content-type': 'application/json' }),
      body: JSON.stringify({ agentId: 'codex', cwd: target.dir })
    });
    expect(sesRes.status).toBe(200);
    const remoteSes = await sesRes.json() as Session;

    const sseAbort = new AbortController();
    const sseRes = await fetch(`${hub.baseUrl}/api/nodes/${directNode.id}/proxy/api/sessions/${remoteSes.id}/stream?after=0`, {
      headers: authedHeaders(hub),
      signal: sseAbort.signal
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    await target.runtime.emitLiveEvent(remoteSes.id, 'text', { role: 'assistant', text: 'direct-sse-ok' });
    let buf = '';
    const deadline = Date.now() + 4_000;
    while (!buf.includes('direct-sse-ok') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    expect(buf).toContain('direct-sse-ok');
    sseAbort.abort();
    await reader.cancel().catch(() => undefined);

    // 吊销 Target 的直连密钥后，Hub 代理立即 401
    const revokeTokRes = await fetch(`${target.baseUrl}/api/nodes/access-tokens/${createdToken.id}`, {
      method: 'DELETE',
      headers: authedHeaders(target)
    });
    expect(revokeTokRes.status).toBe(200);
    const afterRevoke = await fetch(`${hub.baseUrl}/api/nodes/${directNode.id}/proxy/api/sessions`, {
      headers: authedHeaders(hub)
    });
    expect(afterRevoke.status).toBe(401);

    // 也验证直接带废弃 token 打 Target 401
    const directInvalid = await fetch(`${target.baseUrl}/api/nodes/identity`, {
      headers: { [NODE_AUTH_HEADER]: createdToken.token }
    });
    expect(directInvalid.status).toBe(401);
  });

  it('executes full cross-node SuperAgent loop: zero single-node bloat -> task start --node -> report -> review -> append -> answer -> accepted', async () => {
    const hub = await startTestNode({ name: 'hub-main' });
    const spoke = await startTestNode({ name: 'worker-mac' });

    // 初始化 Hub 主会话
    const mainSession = await hub.runtime.start({ agentId: 'codex', cwd: hub.dir, source: 'assistant-main' });
    await hub.assistant.setMainSession(mainSession.id);

    // 1. 单机无远端节点时：composePrompt 绝不注入任何远端节点提示（零 prompt 膨胀）
    const singleNodePrompt = await hub.assistant.composePrompt(mainSession, '你好');
    expect(singleNodePrompt).not.toContain('远端节点');

    // 2. Spoke 加入 Hub 后：composePrompt 注入极简 1-2 行远端节点摘要
    const pair = hub.nodes.createPairing({ name: 'worker-mac', hubUrl: hub.baseUrl });
    const link = await spoke.nodes.joinHub({ hubUrl: hub.baseUrl, pairToken: pair.pairToken, name: 'worker-mac' });
    await waitForCondition(() => hub.nodes.listRemoteNodes().some(n => n.id === link.nodeId && n.status === 'online'));

    const multiNodePrompt = await hub.assistant.composePrompt(mainSession, '你好');
    expect(multiNodePrompt).toContain('远端节点');
    expect(multiNodePrompt).toContain('worker-mac');
    expect(multiNodePrompt).toContain('codex');

    // 3. 跨节点派活：task plan --node -> task start <planId>
    const planned = hub.assistant.planTask({
      title: '在 worker-mac 上编译检查',
      notes: '在远端节点验证编译与单测',
      doneWhen: ['给出测试通过证据'],
      nodeId: 'worker-mac',
      cwd: spoke.dir
    });
    expect(planned.plan).toBe(true);
    expect(planned.nodeId).toBe(link.nodeId);
    expect(planned.nodeName).toBe('worker-mac');

    const started = await hub.assistant.startPlannedTask(planned.id);
    expect(started.state).toBe('running');
    expect(started.nodeId).toBe(link.nodeId);
    expect(started.nodeName).toBe('worker-mac');
    expect(started.sessionId).toBeDefined();

    // 验证远端会话真实创建在 Spoke 上，且 Hub 本地不存在该 session
    const remoteSid = started.sessionId!;
    expect(await spoke.repos.sessions.get(remoteSid)).toBeDefined();
    expect(await hub.repos.sessions.get(remoteSid)).toBeUndefined();

    // 4. 远端侧边会话模拟调用 `agent-dock task report --kind done`（打 Spoke 本地 /api/assistant/report）
    const reportRes = await fetch(`${spoke.baseUrl}/api/assistant/report`, {
      method: 'POST',
      headers: authedHeaders(spoke, { 'content-type': 'application/json' }),
      body: JSON.stringify({
        from: remoteSid,
        kind: 'done',
        text: 'worker-mac 编译与单测全部通过',
        evidence: 'vitest 24 passed'
      })
    });
    expect(reportRes.status).toBe(200);

    // 验证 Hub 自动收到汇报并将任务推进至 review，同时唤醒主会话
    await waitForCondition(() => hub.assistant.getTask(started.id)?.state === 'review', 5_000);
    await hub.assistant.flushNow();
    const mainTasksAfterReport = await hub.repos.tasks.listBySession(mainSession.id);
    expect(mainTasksAfterReport.some(t => t.origin === 'injected' && t.sentPrompt?.includes('worker-mac 编译与单测全部通过'))).toBe(true);

    // 5. Hub 端 `GET /api/nodes/:nodeId/sessions/:sid/transcript`（供 session show 自动路由）可读远端完整转录
    const transcriptRes = await fetch(`${hub.baseUrl}/api/nodes/${link.nodeId}/sessions/${remoteSid}/transcript`, {
      headers: authedHeaders(hub)
    });
    expect(transcriptRes.status).toBe(200);
    const transcript = await transcriptRes.json() as { nodeId: string; nodeName: string; session: Session; events: AgentEvent[] };
    expect(transcript.nodeId).toBe(link.nodeId);
    expect(transcript.session.id).toBe(remoteSid);
    expect(transcript.events.length).toBeGreaterThan(0);

    // 6. Hub 端跨节点 `task review --verdict rework` 自动路由到 Spoke
    const reworked = await hub.assistant.reviewTask(started.id, 'rework', [{ criterion: '给出测试通过证据', met: false, evidence: '请补充覆盖率' }]);
    expect(reworked.state).toBe('running');
    expect(reworked.round).toBe(1);
    const spokeTasksAfterRework = await spoke.repos.tasks.listBySession(remoteSid);
    expect(spokeTasksAfterRework.some(t => t.prompt.includes('返工第 1 轮'))).toBe(true);

    // 7. 远端侧边会话发出询问卡片并结束本轮 -> Hub task show 透明识别 pendingInteraction -> Hub task answer 原生跨节点代答！
    const askCardReply = [
      '请确认是否要一起打包制品。',
      '<agentdock-ask-user-question id="ask_remote_1" title="确认打包方式">',
      '  <question id="q1" multi="false" allow-other="false">',
      '    <prompt>是否顺便生成产物？</prompt>',
      '    <option value="yes" recommended="true">是</option>',
      '    <option value="no">否</option>',
      '  </question>',
      '</agentdock-ask-user-question>'
    ].join('\n');
    await spoke.runtime.completeTurn(remoteSid, askCardReply);
    await waitForCondition(() => hub.assistant.getTask(started.id)?.state === 'review', 5_000);

    const pending = await hub.assistant.getPendingTaskInteraction(started.id);
    expect(pending).toBeDefined();
    expect(pending?.widgetId).toBe('ask_remote_1');

    const answered = await hub.assistant.answerTaskInteraction(started.id, {
      quickAnswers: [{ questionId: 'q1', values: ['yes'] }]
    });
    expect(answered.status).toBe('submitted');
    expect(answered.task.state).toBe('running');

    // 8. Hub 端跨节点 `task append` -> Spoke 收到续做消息 -> `task review --verdict accepted` 闭环关闭
    const appended = await hub.assistant.appendTask(started.id, '补跑 lint 检查');
    expect(appended.state).toBe('running');
    const spokeTasksAfterAppend = await spoke.repos.tasks.listBySession(remoteSid);
    expect(spokeTasksAfterAppend.some(t => t.prompt.includes('补跑 lint 检查'))).toBe(true);

    const accepted = await hub.assistant.reviewTask(started.id, 'accepted', [{ criterion: '给出测试通过证据', met: true, evidence: 'vitest 24 passed + lint green' }]);
    expect(accepted.state).toBe('closed');
    expect(accepted.outcome).toBe('accepted');

    // 9. 再验证 Direct HTTP 模式下的跨节点派活 + 远端 report 补拉 + task cancel 停止远端会话
    const directServer = await startTestNode({ name: 'direct-linux' });
    const directTok = directServer.nodes.createAccessToken('hub-dispatch');
    const directAdded = await hub.nodes.addDirectNode({ url: directServer.baseUrl, token: directTok.token, name: 'direct-linux' });

    const directTask = await hub.assistant.startTask({
      title: 'Direct 节点健康检查',
      doneWhen: ['回报健康状态'],
      nodeId: directAdded.id
    });
    expect(directTask.nodeId).toBe(directAdded.id);
    const directSid = directTask.sessionId!;

    // Direct 节点上调用 /api/assistant/report（无反向隧道，走本地 remote_task_reports 持久化 + Hub syncRemoteTasks 补拉）
    const directReportRes = await fetch(`${directServer.baseUrl}/api/assistant/report`, {
      method: 'POST',
      headers: authedHeaders(directServer, { 'content-type': 'application/json' }),
      body: JSON.stringify({ from: directSid, kind: 'done', text: 'Direct 节点健康正常', evidence: 'load 0.12' })
    });
    expect(directReportRes.status).toBe(200);

    await hub.assistant.syncRemoteTasks(directAdded.id);
    expect(hub.assistant.getTask(directTask.id)?.state).toBe('review');

    // Hub cancelTask 应自动停止远端会话
    const cancelled = await hub.assistant.cancelTask(directTask.id, '验证取消');
    expect(cancelled.state).toBe('closed');
    expect(cancelled.outcome).toBe('cancelled');
    expect((await directServer.repos.sessions.get(directSid))?.state).toBe('stopped');
  });

  it('Issue #162: tracks Direct inbound peer visibility, injects main-session context, supports Mutual Direct registration, and links revocation cleanly', async () => {
    const nodeA = await startTestNode({ name: 'node-a-hub' });
    const nodeB = await startTestNode({ name: 'node-b-nas' });

    const bMain = await nodeB.runtime.start({ agentId: 'codex', cwd: nodeB.dir, source: 'assistant-main' });
    await nodeB.assistant.setMainSession(bMain.id);

    // 1. 单机初始态：B 无入站控制端，主会话不注入节点摘要
    const standalonePrompt = await nodeB.assistant.composePrompt(bMain, '查看状态');
    expect(standalonePrompt).not.toContain('入站控制端');
    expect(standalonePrompt).not.toContain('远端节点');

    // 2. B 签发独立直连密钥，A 普通正向直连（非 mutual）接入 B
    const bToken = nodeB.nodes.createAccessToken('for-node-a');
    const addOneWayRes = await fetch(`${nodeA.baseUrl}/api/nodes/direct`, {
      method: 'POST',
      headers: authedHeaders(nodeA, { 'content-type': 'application/json' }),
      body: JSON.stringify({ url: nodeB.baseUrl, token: bToken.token, name: 'node-b-nas' })
    });
    expect(addOneWayRes.status).toBe(201);
    const { node: bOnA } = await addOneWayRes.json() as { node: NodeDescriptor };

    // B 端立即通过 /api/nodes、/api/nodes/inbound-peers 和主会话上下文感知到在线的 A（且绝不回显明文 token）
    const bNodesRes = await fetch(`${nodeB.baseUrl}/api/nodes`, { headers: authedHeaders(nodeB) });
    expect(bNodesRes.status).toBe(200);
    const bNodesJson = await bNodesRes.json() as { self: NodeSelfIdentity; nodes: NodeDescriptor[] };
    expect(JSON.stringify(bNodesJson)).not.toContain(bToken.token);
    expect(bNodesJson.self.inboundPeers).toHaveLength(1);
    expect(bNodesJson.self.inboundPeers![0]).toMatchObject({
      instanceId: nodeA.nodes.localNodeInstanceId,
      name: 'node-a-hub',
      transport: 'direct',
      status: 'online',
      accessTokenId: bToken.id,
      accessTokenName: 'for-node-a',
      accessTokenPrefix: bToken.tokenPrefix
    });

    const inboundPeersRes = await fetch(`${nodeB.baseUrl}/api/nodes/inbound-peers`, { headers: authedHeaders(nodeB) });
    expect(inboundPeersRes.status).toBe(200);
    const inboundPeersJson = await inboundPeersRes.json() as { peers: NodeInboundPeer[] };
    expect(inboundPeersJson.peers).toHaveLength(1);
    expect(inboundPeersJson.peers[0]!.name).toBe('node-a-hub');

    const bPromptOneWay = await nodeB.assistant.composePrompt(bMain, '谁在连我？');
    expect(bPromptOneWay).toContain('已连接的入站控制端（Direct');
    expect(bPromptOneWay).toContain('node-a-hub');

    // 安全守卫：mutual-register 严禁经跨节点 proxy 转发（403），也禁止未鉴权直接调用（401），禁止冒名 origin（400）
    const proxyMutualDenied = await fetch(`${nodeA.baseUrl}/api/nodes/${bOnA.id}/proxy${NODE_MUTUAL_REGISTER_PATH}`, {
      method: 'POST',
      headers: authedHeaders(nodeA, { 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'spoof', url: nodeA.baseUrl, token: 'adn_fake_12345', instanceId: nodeA.nodes.localNodeInstanceId })
    });
    expect(proxyMutualDenied.status).toBe(403);

    const unauthMutualDenied = await fetch(`${nodeB.baseUrl}${NODE_MUTUAL_REGISTER_PATH}`, {
      method: 'POST',
      headers: authedHeaders(nodeB, { 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'spoof', url: nodeA.baseUrl, token: 'adn_fake_12345', instanceId: nodeA.nodes.localNodeInstanceId })
    });
    expect(unauthMutualDenied.status).toBe(401);

    const spoofOriginDenied = await fetch(`${nodeB.baseUrl}${NODE_MUTUAL_REGISTER_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [NODE_AUTH_HEADER]: bToken.token,
        [NODE_HOP_HEADER]: '1',
        [NODE_ORIGIN_HEADER]: 'ninst_other_origin'
      },
      body: JSON.stringify({ name: 'spoof', url: nodeA.baseUrl, token: 'adn_fake_12345', instanceId: nodeA.nodes.localNodeInstanceId })
    });
    expect(spoofOriginDenied.status).toBe(400);

    // 自环来源实例 ID 直打节点也必须被 508 NODE_SELF_LOOP 拦截
    const selfLoopDirect = await fetch(`${nodeB.baseUrl}/api/nodes/identity`, {
      headers: {
        [NODE_AUTH_HEADER]: bToken.token,
        [NODE_HOP_HEADER]: '1',
        [NODE_ORIGIN_HEADER]: nodeB.nodes.localNodeInstanceId
      }
    });
    expect(selfLoopDirect.status).toBe(508);

    // 清理单向记录，改测一步 Mutual Direct 双向直连
    nodeA.nodes.removeNode(bOnA.id);
    const mutualAddRes = await fetch(`${nodeA.baseUrl}/api/nodes/direct`, {
      method: 'POST',
      headers: authedHeaders(nodeA, { 'content-type': 'application/json' }),
      body: JSON.stringify({
        url: nodeB.baseUrl,
        token: bToken.token,
        name: 'node-b-nas',
        mutual: true,
        selfUrl: nodeA.baseUrl
      })
    });
    expect(mutualAddRes.status).toBe(201);
    const mutualJson = await mutualAddRes.json() as {
      node: NodeDescriptor;
      mutual?: { requested: boolean; registered: boolean; remoteNodeId?: string; accessTokenId?: string };
    };
    expect(mutualJson.mutual?.requested).toBe(true);
    expect(mutualJson.mutual?.registered).toBe(true);
    expect(mutualJson.mutual?.remoteNodeId).toBeDefined();
    expect(JSON.stringify(mutualJson)).not.toContain('adn_');

    // 验证 B 端自动拥有指向 A 的远端节点且可反向代理创建会话
    const aOnB = nodeB.nodes.listRemoteNodes().find(n => n.remoteInstanceId === nodeA.nodes.localNodeInstanceId);
    expect(aOnB).toBeDefined();
    expect(aOnB!.status).toBe('online');
    expect(aOnB!.tags).toContain('mutual');

    const reverseCreateRes = await fetch(`${nodeB.baseUrl}/api/nodes/${aOnB!.id}/proxy/api/sessions`, {
      method: 'POST',
      headers: authedHeaders(nodeB, { 'content-type': 'application/json' }),
      body: JSON.stringify({ agentId: 'codex', cwd: nodeA.dir })
    });
    expect(reverseCreateRes.status).toBe(200);
    const createdOnA = await reverseCreateRes.json() as Session;
    expect(await nodeA.repos.sessions.get(createdOnA.id)).toBeDefined();
    expect(await nodeB.repos.sessions.get(createdOnA.id)).toBeUndefined();

    // 验证联动吊销：B 端吊销 bToken -> 立即清零 B 的入站控制端并联动吊销 B 侧反向配对的 A 节点，同时 A->B 立即 401
    const revokeBTokenRes = await fetch(`${nodeB.baseUrl}/api/nodes/access-tokens/${bToken.id}`, {
      method: 'DELETE',
      headers: authedHeaders(nodeB)
    });
    expect(revokeBTokenRes.status).toBe(200);
    expect(nodeB.nodes.listInboundPeers()).toEqual([]);
    expect(nodeB.nodes.listRemoteNodes().find(n => n.id === aOnB!.id)?.status).toBe('revoked');

    const aToBAfterRevoke = await fetch(`${nodeA.baseUrl}/api/nodes/${mutualJson.node.id}/proxy/api/sessions`, {
      headers: authedHeaders(nodeA)
    });
    expect(aToBAfterRevoke.status).toBe(401);

    // 验证另一侧联动吊销：A 端吊销/移除节点时自动吊销其签发的 mutualAccessTokenId
    const bToken2 = nodeB.nodes.createAccessToken('for-node-a-2');
    const mutual2 = await nodeA.nodes.addDirectNodeWithMutual({
      url: nodeB.baseUrl,
      token: bToken2.token,
      name: 'node-b-nas-2',
      mutual: true,
      selfUrl: nodeA.baseUrl
    });
    expect(mutual2.mutual?.registered).toBe(true);
    const aOnB2 = nodeB.nodes.listRemoteNodes().find(n => n.remoteInstanceId === nodeA.nodes.localNodeInstanceId && n.status === 'online')!;
    expect(aOnB2).toBeDefined();

    // A 吊销节点 -> B 再调 A 必须立即 401
    nodeA.nodes.revokeNode(mutual2.node.id);
    const bToAAfterARevoke = await fetch(`${nodeB.baseUrl}/api/nodes/${aOnB2.id}/proxy/api/sessions`, {
      headers: authedHeaders(nodeB)
    });
    expect(bToAAfterARevoke.status).toBe(401);
  });

  it('Issue #162: enforces least-privilege one-way tunnel by default, upgrades to full-duplex bidirectional WSS reuse (HTTP/SSE/WS/SuperAgent), guards loops, and converges on disable/revoke', async () => {
    const hub = await startTestNode({ name: 'hub-sg-bi' });
    const spoke = await startTestNode({ name: 'spoke-mac-nat' });

    const spokeMain = await spoke.runtime.start({ agentId: 'codex', cwd: spoke.dir, source: 'assistant-main' });
    await spoke.assistant.setMainSession(spokeMain.id);

    // 1. 默认配对码不授权双向：Spoke 若单方面传 bidirectional: true 必须被 403 安全拒绝
    const oneWayPair = hub.nodes.createPairing({ name: 'spoke-mac-nat', hubUrl: hub.baseUrl });
    expect(oneWayPair.bidirectional).toBe(false);
    await expect(
      spoke.nodes.joinHub({ hubUrl: hub.baseUrl, pairToken: oneWayPair.pairToken, name: 'spoke-mac-nat', bidirectional: true })
    ).rejects.toThrow(/未开启双向互通授权/);

    // 配对码被拒绝后未被误消费：Spoke 正常以单向模式入网成功
    const oneWayLink = await spoke.nodes.joinHub({ hubUrl: hub.baseUrl, pairToken: oneWayPair.pairToken, name: 'spoke-mac-nat' });
    expect(oneWayLink.status).toBe('connected');
    expect(oneWayLink.bidirectional).toBe(false);
    expect(oneWayLink.hubName).toBe('hub-sg-bi');

    // 单向模式下：Spoke node list 不暴露 Hub，反向代理必须 403，但主会话能感知已接入单向上游 Hub
    expect(spoke.nodes.listRemoteNodes()).toHaveLength(0);
    const blockedReverse = await fetch(`${spoke.baseUrl}/api/nodes/${oneWayLink.id}/proxy/api/sessions`, {
      headers: authedHeaders(spoke)
    });
    expect(blockedReverse.status).toBe(403);

    const spokePromptOneWay = await spoke.assistant.composePrompt(spokeMain, '检查当前连接');
    expect(spokePromptOneWay).toContain('已接入的上游控制端（Tunnel，仅单向被控');
    expect(spokePromptOneWay).toContain('hub-sg-bi');

    // 2. Hub 在线开启双向授权（PATCH /api/nodes/:id { bidirectional: true }）-> 复用同一条 WSS，Spoke 自动浮现 Hub
    const enableBiRes = await fetch(`${hub.baseUrl}/api/nodes/${oneWayLink.nodeId}`, {
      method: 'PATCH',
      headers: authedHeaders(hub, { 'content-type': 'application/json' }),
      body: JSON.stringify({ bidirectional: true })
    });
    expect(enableBiRes.status).toBe(200);
    await waitForCondition(() => spoke.nodes.listRemoteNodes().some(n => n.id === oneWayLink.id && n.status === 'online' && n.bidirectional === true), 5_000);

    const spokePromptBi = await spoke.assistant.composePrompt(spokeMain, '查看可派活节点');
    expect(spokePromptBi).toContain('远端节点（可跨节点派活');
    expect(spokePromptBi).toContain('hub-sg-bi');
    expect(spokePromptBi).toContain('双向Hub');

    // 3. Spoke 复用同一条 WSS 隧道向 Hub 发起 HTTP + SSE + 终端 WS 代理
    const revCreateRes = await fetch(`${spoke.baseUrl}/api/nodes/${oneWayLink.id}/proxy/api/sessions`, {
      method: 'POST',
      headers: authedHeaders(spoke, { 'content-type': 'application/json' }),
      body: JSON.stringify({ agentId: 'codex', cwd: hub.dir })
    });
    expect(revCreateRes.status).toBe(200);
    const hubSession = await revCreateRes.json() as Session;
    expect(await hub.repos.sessions.get(hubSession.id)).toBeDefined();
    expect(await spoke.repos.sessions.get(hubSession.id)).toBeUndefined();

    // 反向 SSE 流式透传
    const revSseAbort = new AbortController();
    const revSseRes = await fetch(`${spoke.baseUrl}/api/nodes/${oneWayLink.id}/proxy/api/sessions/${hubSession.id}/stream?after=0`, {
      headers: authedHeaders(spoke),
      signal: revSseAbort.signal
    });
    expect(revSseRes.status).toBe(200);
    const revReader = revSseRes.body!.getReader();
    const decoder = new TextDecoder();
    await hub.runtime.emitLiveEvent(hubSession.id, 'text', { role: 'assistant', text: 'reverse-tunnel-sse-ok' });
    let revBuf = '';
    const revDeadline = Date.now() + 4_000;
    while (!revBuf.includes('reverse-tunnel-sse-ok') && Date.now() < revDeadline) {
      const { value, done } = await revReader.read();
      if (done) break;
      revBuf += decoder.decode(value, { stream: true });
    }
    expect(revBuf).toContain('reverse-tunnel-sse-ok');

    // 反向终端 WS 透传
    const revTermWs = new WebSocket(`ws://127.0.0.1:${spoke.port}/api/nodes/${oneWayLink.id}/proxy/api/sessions/${hubSession.id}/terminal`, {
      headers: { cookie: spoke.masterCookie, 'x-forwarded-for': '203.0.113.50' }
    });
    const revTermFrame = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Reverse terminal WS over tunnel timed out')), 5_000);
      revTermWs.once('message', data => { clearTimeout(timer); resolve(data.toString('utf8')); });
      revTermWs.once('error', err => { clearTimeout(timer); reject(err); });
    });
    expect(revTermFrame).toContain('"type":"output"');
    revTermWs.close();

    // 4. Spoke 端反向跨节点 SuperAgent 派活到 Hub + Hub 侧 report 实时经同一条 WSS 推回 Spoke
    const reverseTask = await spoke.assistant.startTask({
      title: '反向在 hub-sg-bi 上执行巡检',
      doneWhen: ['返回巡检结论'],
      nodeId: 'hub-sg-bi',
      cwd: hub.dir
    });
    expect(reverseTask.nodeId).toBe(oneWayLink.id);
    expect(reverseTask.nodeName).toBe('hub-sg-bi');
    const hubTaskSid = reverseTask.sessionId!;
    expect(await hub.repos.sessions.get(hubTaskSid)).toBeDefined();

    const hubReportRes = await fetch(`${hub.baseUrl}/api/assistant/report`, {
      method: 'POST',
      headers: authedHeaders(hub, { 'content-type': 'application/json' }),
      body: JSON.stringify({
        from: hubTaskSid,
        kind: 'done',
        text: 'hub-sg-bi 巡检全部绿灯',
        evidence: 'health ok'
      })
    });
    expect(hubReportRes.status).toBe(200);
    await waitForCondition(() => spoke.assistant.getTask(reverseTask.id)?.state === 'review', 5_000);

    // 5. 双向隧道防死循环与路径白名单守卫
    const revHopBlocked = await fetch(`${spoke.baseUrl}/api/nodes/${oneWayLink.id}/proxy/api/sessions`, {
      headers: authedHeaders(spoke, { [NODE_HOP_HEADER]: '1' })
    });
    expect(revHopBlocked.status).toBe(508);

    for (const forbidden of ['/api/auth/login', '/api/nodes/pair', '/api/nodes/inbound-peers', NODE_MUTUAL_REGISTER_PATH, `/api/nodes/${oneWayLink.nodeId}/proxy/api/sessions`]) {
      const denied = await fetch(`${spoke.baseUrl}/api/nodes/${oneWayLink.id}/proxy${forbidden}`, {
        headers: authedHeaders(spoke)
      });
      expect(denied.status).toBe(403);
    }

    // 6. Hub 在线收回双向授权：立即切断在途反向 SSE 流、Spoke 节点列表移除 Hub（零幽灵节点），但正向 Hub -> Spoke 仍正常
    const disableBiRes = await fetch(`${hub.baseUrl}/api/nodes/${oneWayLink.nodeId}`, {
      method: 'PATCH',
      headers: authedHeaders(hub, { 'content-type': 'application/json' }),
      body: JSON.stringify({ bidirectional: false })
    });
    expect(disableBiRes.status).toBe(200);
    await waitForCondition(() => spoke.nodes.listRemoteNodes().length === 0, 5_000);
    revSseAbort.abort();
    await revReader.cancel().catch(() => undefined);

    const revAfterDisable = await fetch(`${spoke.baseUrl}/api/nodes/${oneWayLink.id}/proxy/api/sessions`, {
      headers: authedHeaders(spoke)
    });
    expect(revAfterDisable.status).toBe(403);

    const fwdStillWorks = await fetch(`${hub.baseUrl}/api/nodes/${oneWayLink.nodeId}/proxy/api/sessions`, {
      headers: authedHeaders(hub)
    });
    expect(fwdStillWorks.status).toBe(200);

    // 7. 带 --bidirectional 配对码一步双向入网 + 吊销后双端状态彻底收敛
    const biPair = hub.nodes.createPairing({ name: 'spoke-bi-2', hubUrl: hub.baseUrl, bidirectional: true });
    expect(biPair.bidirectional).toBe(true);
    expect(biPair.joinCommand).toContain('--bidirectional');

    const spoke2 = await startTestNode({ name: 'spoke-bi-2' });
    const biLink = await spoke2.nodes.joinHub({ hubUrl: hub.baseUrl, pairToken: biPair.pairToken, name: 'spoke-bi-2', bidirectional: true });
    expect(biLink.status).toBe('connected');
    expect(biLink.bidirectional).toBe(true);
    await waitForCondition(() => spoke2.nodes.listRemoteNodes().some(n => n.id === biLink.id && n.status === 'online'), 5_000);

    // Hub 吊销 spoke2 -> Spoke2 立即标记 revoked 且 listRemoteNodes 清零，不留幽灵 Hub
    hub.nodes.revokeNode(biLink.nodeId);
    await waitForCondition(() => spoke2.nodes.listHubLinks().some(l => l.id === biLink.id && l.status === 'revoked'), 5_000);
    expect(spoke2.nodes.listRemoteNodes()).toHaveLength(0);
    const revAfterRevoke = await fetch(`${spoke2.baseUrl}/api/nodes/${biLink.id}/proxy/api/sessions`, {
      headers: authedHeaders(spoke2)
    });
    expect(revAfterRevoke.status).toBe(403);
  });
});
