import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import {
  isAllowedNodeProxyPath,
  LOCAL_NODE_ID,
  MAX_NODE_PROXY_HOPS,
  NODE_HOP_HEADER,
  NODE_MUTUAL_REGISTER_PATH,
  NODE_ORIGIN_HEADER,
  nodeAccessTokenCreateSchema,
  nodeDirectAddRequestSchema,
  nodeHubLinkJoinRequestSchema,
  nodeJoinRequestSchema,
  nodeMutualRegisterRequestSchema,
  nodePairRequestSchema,
  nodeUpdateRequestSchema,
  parseNodeProxyHop,
  RuntimeError,
  type AgentEvent,
  type Session,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';
import { openSseStream } from '../sse-stream.js';
import { resolveRemoteTaskTimeouts } from '../assistant/remote-nodes.js';
import { firstHeaderValue, sanitizeProxyRequestHeaders } from './security.js';
import type { NodeService } from './service.js';

function badInput(message: string): RuntimeError {
  return new RuntimeError('INVALID_NODE_INPUT', message, 400);
}

function formatZodIssues(issues: Array<{ path: PropertyKey[]; message: string }>): string {
  return issues.map(issue => `${issue.path.map(String).join('.') || 'body'} ${issue.message}`).join('；');
}

function serializeRequestBody(body: unknown, contentType: string | undefined): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (contentType && contentType.toLowerCase().includes('application/json')) {
    return Buffer.from(JSON.stringify(body), 'utf8');
  }
  return Buffer.from(JSON.stringify(body), 'utf8');
}

export function registerNodeRoutes(
  app: FastifyInstance,
  nodes: NodeService,
  streams?: Set<ServerResponse>
): void {
  // 1. 本机身份与能力声明（直连探活与控制面板共用；不含任何明文密钥）
  app.get('/api/nodes/identity', async () => nodes.getSelfIdentity());

  // 2. 节点列表（local 排首位 + 全部远端节点，含实时在线态、延迟、能力与离线缓存计数）
  app.get('/api/nodes', async () => ({
    self: await nodes.getSelfIdentity(),
    nodes: await nodes.listNodes()
  }));

  // 3. 节点状态实时推送 SSE（供 Phase 2 控制面板实时感知上下线/延迟/同步变化）
  app.get('/api/nodes/stream', async (request, reply) => {
    const stream = openSseStream({ request, reply, streams });
    if (stream.isClosed()) return;
    const unsubscribe = nodes.subscribe(event => {
      if (stream.isClosed()) return;
      stream.write(`id: ${event.revision}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    });
    stream.onClose(unsubscribe);
  });

  // 4. 聚合跨节点会话列表（在线节点实时拉取并刷新缓存；离线/故障节点优雅降级返回 stale 缓存）
  app.get<{ Querystring: { nodeId?: string; includeArchived?: string } }>('/api/nodes/sessions', async request => {
    const includeArchived = request.query?.includeArchived === '1' || request.query?.includeArchived === 'true';
    return await nodes.getAggregatedSessions({
      ...(request.query?.nodeId?.trim() ? { nodeId: request.query.nodeId.trim() } : {}),
      includeArchived
    });
  });

  // 5. 聚合全部节点可用 Agent 清单（供 Phase 2 新建会话弹窗跨节点选机器+选 Agent）
  app.get('/api/nodes/agents', async () => {
    const list = await nodes.listNodes();
    return {
      nodes: list.map(node => ({
        nodeId: node.id,
        nodeName: node.name,
        isLocal: Boolean(node.isLocal),
        status: node.status,
        platform: node.capabilities?.platform,
        defaultCwd: node.capabilities?.defaultCwd,
        agents: node.capabilities?.agents ?? []
      }))
    };
  });

  // 6. 按节点取完整会话转录（给 CLI `session show` 与跨节点验收复用）
  app.get<{ Params: { nodeId: string; sessionId: string } }>('/api/nodes/:nodeId/sessions/:sessionId/transcript', async request => {
    const nodeId = decodeURIComponent(request.params.nodeId);
    const sessionId = decodeURIComponent(request.params.sessionId);
    if (nodeId === LOCAL_NODE_ID) {
      throw badInput('本机节点会话请直接访问 /api/sessions/:id');
    }
    const transport = nodes.getTransport(nodeId);
    const [session, tasks, events] = await Promise.all([
      transport.requestJson<Session>({ method: 'GET', path: `/api/sessions/${encodeURIComponent(sessionId)}` }),
      transport.requestJson<TaskRecord[]>({ method: 'GET', path: `/api/sessions/${encodeURIComponent(sessionId)}/tasks` }),
      transport.requestJson<AgentEvent[]>({ method: 'GET', path: `/api/sessions/${encodeURIComponent(sessionId)}/events` })
    ]);
    const detail = await nodes.getNodeDetail(nodeId);
    return {
      nodeId: detail.node.id,
      nodeName: detail.node.name,
      session,
      tasks,
      events
    };
  });

  // 7. Hub 配对码管理（一次性短时配对码，仅生成时返回一次）
  app.post('/api/nodes/pair', async (request, reply) => {
    const parsed = nodePairRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badInput(`配对参数不合法：${formatZodIssues(parsed.error.issues)}`);
    const info = nodes.createPairing(parsed.data);
    return reply.code(201).send(info);
  });

  app.get('/api/nodes/pairings', async () => ({ pairings: nodes.listPairings() }));

  app.delete<{ Params: { pairId: string } }>('/api/nodes/pairings/:pairId', async request =>
    nodes.revokePairing(request.params.pairId)
  );

  // 8. Spoke 入网换取持久化 nodeToken（公开端点，仅靠一次性 pairToken SHA-256 + 限流鉴权）
  app.post('/api/nodes/join', async (request, reply) => {
    const parsed = nodeJoinRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badInput(`入网参数不合法：${formatZodIssues(parsed.error.issues)}`);
    const result = nodes.acceptSpokeJoin(parsed.data, request.ip || 'unknown');
    return reply.code(201).send(result);
  });

  // 9. Hub 添加正向直连节点（可选 --mutual 双向直连注册）
  app.post('/api/nodes/direct', async (request, reply) => {
    const parsed = nodeDirectAddRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badInput(`直连节点参数不合法：${formatZodIssues(parsed.error.issues)}`);
    const result = await nodes.addDirectNodeWithMutual(parsed.data);
    return reply.code(201).send(result);
  });

  // 9b. 接收已通过 Direct 密钥鉴权的对端发起的 Mutual Direct 反向注册（禁止经 proxy 转发）
  app.post(NODE_MUTUAL_REGISTER_PATH, async (request, reply) => {
    const authReq = request as unknown as { nodeAuth?: 'internal' | 'direct'; inboundDirectTokenId?: string };
    if (authReq.nodeAuth !== 'direct' || !authReq.inboundDirectTokenId) {
      throw new RuntimeError('INVALID_NODE_TOKEN', '双向直连反向注册必须使用有效的直连节点访问密钥鉴权', 401);
    }
    const parsed = nodeMutualRegisterRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badInput(`双向直连注册参数不合法：${formatZodIssues(parsed.error.issues)}`);
    const originHeader = firstHeaderValue(request.headers, NODE_ORIGIN_HEADER);
    if (originHeader && originHeader !== parsed.data.instanceId.trim()) {
      throw new RuntimeError('MUTUAL_IDENTITY_MISMATCH', '请求来源节点实例 ID 与声明不一致，已拒绝双向注册', 400);
    }
    const node = await nodes.acceptMutualDirectRegistration(parsed.data, authReq.inboundDirectTokenId);
    return reply.code(201).send({ node });
  });

  // 9c. 查询当前连接到本机的 Direct 入站控制端列表（仅含脱敏元数据）
  app.get('/api/nodes/inbound-peers', async () => ({ peers: nodes.listInboundPeers() }));

  // 10. 本机作为被直连方签发/吊销独立访问密钥（绝不复用 master ?t=）
  app.get('/api/nodes/access-tokens', async () => ({ tokens: nodes.listAccessTokens() }));

  app.post('/api/nodes/access-tokens', async (request, reply) => {
    const parsed = nodeAccessTokenCreateSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badInput(`访问密钥参数不合法：${formatZodIssues(parsed.error.issues)}`);
    const created = nodes.createAccessToken(parsed.data.name);
    return reply.code(201).send(created);
  });

  app.delete<{ Params: { id: string } }>('/api/nodes/access-tokens/:id', async request =>
    nodes.revokeAccessToken(request.params.id)
  );

  // 11. Spoke 侧主动加入/退出远端 Hub（持久化落库，daemon 重启自动重连）
  app.get('/api/nodes/hub-links', async () => ({ links: nodes.listHubLinks() }));

  app.post('/api/nodes/hub-links/join', async (request, reply) => {
    const parsed = nodeHubLinkJoinRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badInput(`加入 Hub 参数不合法：${formatZodIssues(parsed.error.issues)}`);
    const link = await nodes.joinHub(parsed.data);
    return reply.code(201).send({ link });
  });

  app.delete<{ Params: { id: string } }>('/api/nodes/hub-links/:id', async request =>
    nodes.leaveHub({ idOrUrl: decodeURIComponent(request.params.id) })
  );

  app.post<{ Body: { target?: string; all?: boolean } }>('/api/nodes/hub-links/leave', async request =>
    nodes.leaveHub({
      ...(request.body?.target?.trim() ? { idOrUrl: request.body.target.trim() } : {}),
      ...(request.body?.all === true ? { all: true } : {})
    })
  );

  // 12. 跨节点任务执行侧绑定与汇报拉取（供 Hub 跨节点派活后登记绑定、以及 Direct/重连补拉 report）
  app.post<{ Body: { sessionId?: string; hubTaskId?: string; hubInstanceId?: string; hubNodeId?: string } }>(
    '/api/nodes/remote-tasks/bind',
    async request => {
      const sessionId = request.body?.sessionId?.trim();
      const hubTaskId = request.body?.hubTaskId?.trim();
      if (!sessionId || !hubTaskId) throw badInput('sessionId 与 hubTaskId 必填');
      nodes.registerRemoteTaskBinding({
        sessionId,
        hubTaskId,
        ...(request.body?.hubInstanceId?.trim() ? { hubInstanceId: request.body.hubInstanceId.trim() } : {}),
        ...(request.body?.hubNodeId?.trim() ? { hubNodeId: request.body.hubNodeId.trim() } : {})
      });
      return { ok: true, sessionId, hubTaskId };
    }
  );

  app.get<{ Params: { sessionId: string }; Querystring: { undelivered?: string; ack?: string } }>(
    '/api/nodes/remote-tasks/:sessionId/reports',
    async request => {
      const onlyUndelivered = request.query?.undelivered === '1' || request.query?.undelivered === 'true';
      const ack = request.query?.ack === '1' || request.query?.ack === 'true';
      const reports = nodes.listRemoteTaskReports(decodeURIComponent(request.params.sessionId), { onlyUndelivered, ack });
      return { reports };
    }
  );

  // 13. 单节点查询、改名/标签、测试连通、吊销、移除
  app.get<{ Params: { nodeId: string } }>('/api/nodes/:nodeId', async request =>
    nodes.getNodeDetail(decodeURIComponent(request.params.nodeId))
  );

  app.patch<{ Params: { nodeId: string } }>('/api/nodes/:nodeId', async request => {
    const parsed = nodeUpdateRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badInput(`节点更新参数不合法：${formatZodIssues(parsed.error.issues)}`);
    return { node: await nodes.updateNode(decodeURIComponent(request.params.nodeId), parsed.data) };
  });

  app.post<{ Params: { nodeId: string } }>('/api/nodes/:nodeId/test', async request =>
    nodes.testNode(decodeURIComponent(request.params.nodeId))
  );

  app.post<{ Params: { nodeId: string } }>('/api/nodes/:nodeId/revoke', async request => ({
    ok: true,
    node: nodes.revokeNode(decodeURIComponent(request.params.nodeId))
  }));

  app.delete<{ Params: { nodeId: string } }>('/api/nodes/:nodeId', async request =>
    nodes.removeNode(decodeURIComponent(request.params.nodeId))
  );

  // 14. 透明 HTTP + SSE 反向代理（统一覆盖 DirectHttpTransport 与 ReverseWsTunnelTransport）
  app.all<{ Params: { nodeId: string; '*': string } }>('/api/nodes/:nodeId/proxy/*', async (request, reply) => {
    const nodeId = decodeURIComponent(request.params.nodeId);
    if (nodeId === LOCAL_NODE_ID) {
      throw new RuntimeError('NODE_SELF_LOOP', '本机节点无需走跨节点代理，请直接调用本地 /api/*', 400);
    }

    // 防环路跳数检测（最多允许 1 跳，禁止链式转发）
    const parsedHop = parseNodeProxyHop(request.headers[NODE_HOP_HEADER]);
    if (!parsedHop.valid || parsedHop.hop >= MAX_NODE_PROXY_HOPS) {
      throw new RuntimeError('NODE_PROXY_HOP_LIMIT', `跨节点代理跳数超限（最多允许 ${MAX_NODE_PROXY_HOPS} 跳）`, 508);
    }
    const originNode = firstHeaderValue(request.headers, NODE_ORIGIN_HEADER);
    if (originNode && originNode === nodes.localNodeInstanceId) {
      throw new RuntimeError('NODE_SELF_LOOP', '检测到代理自环请求，已拒绝转发', 508);
    }

    // 提取受控目标路径与查询串并执行白名单校验
    const rawSuffix = request.params['*'] ?? '';
    const parsedUrl = new URL(request.url, 'http://agent-dock.local');
    const targetPath = `/${rawSuffix.replace(/^\/+/, '')}${parsedUrl.search}`;
    if (!isAllowedNodeProxyPath(targetPath)) {
      throw new RuntimeError('NODE_PROXY_PATH_DENIED', `禁止跨节点代理该路径：${targetPath}`, 403);
    }

    const transport = nodes.getTransport(nodeId);
    const controller = new AbortController();
    const isGetOrHead = request.method === 'GET' || request.method === 'HEAD';
    const contentType = firstHeaderValue(request.headers, 'content-type');
    const bodyBuf = isGetOrHead ? undefined : serializeRequestBody(request.body, contentType);
    const forwardHeaders = sanitizeProxyRequestHeaders(request.headers);
    if (contentType) forwardHeaders['content-type'] = contentType;

    const onEarlyClose = () => {
      controller.abort();
    };
    if (isGetOrHead) request.raw.once('close', onEarlyClose);
    reply.raw.once('close', onEarlyClose);

    const targetPathname = targetPath.split('?')[0] ?? targetPath;
    const isSlowSessionLifecycle = request.method === 'POST'
      && (targetPathname === '/api/sessions' || /^\/api\/sessions\/[^/]+\/restart$/.test(targetPathname));
    const isSlowSummaryRefresh = request.method === 'POST'
      && targetPathname === '/api/projects/summary/refresh';
    const proxyTimeoutMs = isSlowSessionLifecycle
      ? resolveRemoteTaskTimeouts().createSessionTimeoutMs
      : isSlowSummaryRefresh
        ? 120_000
        : undefined;

    let upstream;
    try {
      upstream = await transport.request({
        method: request.method,
        path: targetPath,
        headers: forwardHeaders,
        body: bodyBuf,
        signal: controller.signal,
        ...(proxyTimeoutMs ? { timeoutMs: proxyTimeoutMs } : {}),
        hop: parsedHop.hop
      });
    } finally {
      request.raw.off('close', onEarlyClose);
      reply.raw.off('close', onEarlyClose);
    }

    const responseContentType = (upstream.headers['content-type'] ?? '').toLowerCase();
    const isSse = responseContentType.includes('text/event-stream');

    // 使用原生 ServerResponse 流式写回，完整保留 SSE 实时分块、背压与客户端断连取消
    reply.hijack();
    const rawRes = reply.raw;
    const responseHeaders: Record<string, string> = { ...upstream.headers };
    if (isSse) {
      responseHeaders['cache-control'] = responseHeaders['cache-control'] || 'no-cache, no-transform';
      responseHeaders['x-accel-buffering'] = 'no';
      responseHeaders.connection = 'keep-alive';
    }

    let cleaned = false;
    const cleanup = (reason: string) => {
      if (cleaned) return;
      cleaned = true;
      streams?.delete(rawRes);
      rawRes.off('close', onClientClose);
      if (isGetOrHead) request.raw.off('close', onClientClose);
      upstream.cancel(reason);
    };
    const onClientClose = () => cleanup('client_closed');
    // 永久挂接 error 监听（关闭后为幂等 no-op），防止半开 TCP socket 延迟 EPIPE/ECONNRESET 触发未捕获异常。
    const onClientError = () => cleanup('client_error');

    if (isSse) streams?.add(rawRes);
    rawRes.once('close', onClientClose);
    rawRes.on('error', onClientError);
    if (isGetOrHead) {
      request.raw.once('close', onClientClose);
      request.raw.on('error', onClientError);
    }

    if (rawRes.destroyed || rawRes.writableEnded || (isGetOrHead && request.raw.destroyed)) {
      cleanup('pre_closed');
      return;
    }

    rawRes.writeHead(upstream.status, responseHeaders);

    try {
      for await (const chunk of upstream.stream) {
        if (cleaned || rawRes.destroyed || rawRes.writableEnded) break;
        const ok = rawRes.write(chunk);
        if (!ok) {
          if (cleaned || rawRes.destroyed || rawRes.writableEnded || (isGetOrHead && request.raw.destroyed)) break;
          upstream.pause?.();
          await new Promise<void>(resolveDrain => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              rawRes.off('drain', done);
              rawRes.off('close', done);
              rawRes.off('error', done);
              if (isGetOrHead) request.raw.off('close', done);
              resolveDrain();
            };
            if (cleaned || rawRes.destroyed || rawRes.writableEnded || (isGetOrHead && request.raw.destroyed)) {
              done();
              return;
            }
            rawRes.once('drain', done);
            rawRes.once('close', done);
            rawRes.once('error', done);
            if (isGetOrHead) request.raw.once('close', done);
          });
          if (!cleaned) upstream.resume?.();
        }
      }
    } catch {
      /* 上游断开或取消时优雅结束下游响应 */
    } finally {
      cleaned = true;
      streams?.delete(rawRes);
      rawRes.off('close', onClientClose);
      if (isGetOrHead) request.raw.off('close', onClientClose);
      if (!rawRes.writableEnded && !rawRes.destroyed) {
        try { rawRes.end(); } catch { /* ignore */ }
      }
    }
  });
}
