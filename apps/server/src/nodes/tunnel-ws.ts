import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import {
  isAllowedNodeProxyWsPath,
  LOCAL_NODE_ID,
  MAX_NODE_PROXY_HOPS,
  NODE_HOP_HEADER,
  NODE_ID_HEADER,
  NODE_ORIGIN_HEADER,
  parseNodeProxyHop,
  RuntimeError
} from '@agent-dock/agent-dock-shared';
import { isLocalOwnerRequest, issueMasterToken, verifyWebToken, verifyWebTokenFromCookies } from '../web-access.js';
import { extractNodeAuthToken, firstHeaderValue, sanitizeProxyRequestHeaders } from './security.js';
import type { NodeService } from './service.js';

const TUNNEL_PATH = '/api/nodes/tunnel';
const PROXY_WS_PATH = /^\/api\/nodes\/([^/]+)\/proxy(\/.*)$/;

export interface NodeWsOptions {
  webAuth?: { enabled?: boolean; secret?: string };
}

function rejectUpgrade(socket: Duplex, status: number, code: string, message: string): void {
  const statusText: Record<number, string> = {
    400: 'Bad Request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not Found',
    502: 'Bad Gateway',
    503: 'Service Unavailable',
    504: 'Gateway Timeout',
    508: 'Loop Detected',
    500: 'Internal Server Error'
  };
  const body = JSON.stringify({ error: { code, message } });
  socket.write(
    `HTTP/1.1 ${status} ${statusText[status] ?? 'Error'}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  );
  socket.destroy();
}

/**
 * 挂载节点联邦相关的两条 HTTP Upgrade WebSocket 路由：
 * 1. `WS /api/nodes/tunnel`：接收 Spoke 主动建立的反向多路复用 WSS 隧道（使用独立节点密钥 SHA-256 鉴权）；
 * 2. `WS /api/nodes/:nodeId/proxy/api/sessions/:sid/terminal`：透明代理浏览器终端 WS 到目标节点（Direct 或 Tunnel）。
 */
export function registerNodeWebSockets(server: Server, nodes: NodeService, options: NodeWsOptions = {}): void {
  const tunnelWss = new WebSocketServer({ noServer: true });
  const proxyWss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    void (async () => {
      let url: URL;
      try {
        url = new URL(request.url ?? '/', 'http://agent-dock.local');
      } catch {
        return;
      }

      // ---- 1. Spoke 反向出站隧道接入（/api/nodes/tunnel） ----
      if (url.pathname === TUNNEL_PATH) {
        const nodeId = firstHeaderValue(request.headers, NODE_ID_HEADER);
        const token = extractNodeAuthToken(request.headers);
        const record = nodes.authenticateTunnelUpgrade(nodeId, token);
        if (!record) {
          return rejectUpgrade(socket, 401, 'INVALID_NODE_TOKEN', '节点隧道鉴权失败或节点已被吊销');
        }
        tunnelWss.handleUpgrade(request, socket, head, ws => {
          nodes.attachTunnelSocket(record, ws);
        });
        return;
      }

      // ---- 2. 跨节点终端 WebSocket 透明代理（/api/nodes/:nodeId/proxy/*） ----
      const proxyMatch = url.pathname.match(PROXY_WS_PATH);
      if (!proxyMatch) return; // 非节点路径，交给 terminal-ws 等其他处理方

      let nodeId: string;
      try {
        nodeId = decodeURIComponent(proxyMatch[1]!);
      } catch {
        return rejectUpgrade(socket, 400, 'INVALID_PATH', 'Invalid nodeId');
      }
      const targetPath = `${proxyMatch[2]!}${url.search}`;

      if (nodeId === LOCAL_NODE_ID) {
        return rejectUpgrade(socket, 400, 'NODE_SELF_LOOP', '本机终端请直接连接 /api/sessions/:id/terminal');
      }

      // Web 鉴权：跨节点代理仅允许主控制台所有者（master token / local owner），禁止会话分享令牌越权代理
      if (options.webAuth?.enabled === true && options.webAuth.secret) {
        const secret = options.webAuth.secret;
        const queryClaim = verifyWebToken(url.searchParams.get('t') ?? undefined, secret);
        const presented = queryClaim ?? verifyWebTokenFromCookies(request.headers.cookie, secret);
        const forwardedFor = request.headers['x-forwarded-for'];
        const hasHopHeader = Boolean(firstHeaderValue(request.headers, NODE_HOP_HEADER));
        const localOwner = !hasHopHeader && isLocalOwnerRequest({
          address: request.socket.remoteAddress,
          host: request.headers.host,
          fetchSite: request.headers['sec-fetch-site'] as string | undefined,
          forwardedFor: Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor
        });
        const claim = !queryClaim && localOwner && presented?.kind !== 'master'
          ? verifyWebToken(issueMasterToken(secret), secret)
          : presented;
        if (!claim) {
          return rejectUpgrade(socket, 401, 'UNAUTHORIZED', '访问凭证缺失或已过期');
        }
        if (claim.kind !== 'master') {
          return rejectUpgrade(socket, 403, 'FORBIDDEN', '会话分享链接无权访问跨节点终端');
        }
      }

      const parsedHop = parseNodeProxyHop(request.headers[NODE_HOP_HEADER]);
      if (!parsedHop.valid || parsedHop.hop >= MAX_NODE_PROXY_HOPS) {
        return rejectUpgrade(socket, 508, 'NODE_PROXY_HOP_LIMIT', `跨节点代理跳数超限（最多 ${MAX_NODE_PROXY_HOPS} 跳）`);
      }
      const originNode = firstHeaderValue(request.headers, NODE_ORIGIN_HEADER);
      if (originNode && originNode === nodes.localNodeInstanceId) {
        return rejectUpgrade(socket, 508, 'NODE_SELF_LOOP', '检测到代理自环，已拒绝');
      }
      if (!isAllowedNodeProxyWsPath(targetPath)) {
        return rejectUpgrade(socket, 403, 'NODE_PROXY_PATH_DENIED', `禁止跨节点代理该 WebSocket 路径：${targetPath}`);
      }

      let bridge;
      try {
        const transport = nodes.getTransport(nodeId);
        bridge = await transport.openWebSocket({
          path: targetPath,
          headers: sanitizeProxyRequestHeaders(request.headers),
          hop: parsedHop.hop
        });
      } catch (error) {
        if (error instanceof RuntimeError) {
          return rejectUpgrade(socket, error.statusCode, error.code, error.message);
        }
        return rejectUpgrade(socket, 502, 'NODE_WS_ERROR', error instanceof Error ? error.message : String(error));
      }

      proxyWss.handleUpgrade(request, socket, head, clientWs => {
        bridge.onMessage((data, isBinary) => {
          if (clientWs.readyState === clientWs.OPEN) {
            clientWs.send(data, { binary: isBinary });
          }
        });
        bridge.onClose((code, reason) => {
          if (clientWs.readyState === clientWs.OPEN || clientWs.readyState === clientWs.CONNECTING) {
            const safeCode = code && code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
            clientWs.close(safeCode, (reason ?? '').slice(0, 120));
          }
        });
        bridge.onError(() => {
          if (clientWs.readyState === clientWs.OPEN || clientWs.readyState === clientWs.CONNECTING) {
            clientWs.close(1011, '远端节点终端连接异常');
          }
        });
        clientWs.on('message', (raw, isBinary) => {
          const buf = Buffer.isBuffer(raw)
            ? raw
            : Array.isArray(raw)
              ? Buffer.concat(raw)
              : Buffer.from(raw);
          bridge.send(buf, isBinary);
        });
        const cleanup = () => {
          bridge.close(1000, 'client_closed');
        };
        clientWs.on('close', cleanup);
        clientWs.on('error', cleanup);
      });
    })().catch(error => {
      if (!socket.destroyed) {
        rejectUpgrade(socket, 500, 'NODE_WS_INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
      }
    });
  });
}
