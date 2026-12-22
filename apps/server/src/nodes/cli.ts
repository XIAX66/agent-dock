import type {
  NodeAccessTokenCreated,
  NodeAccessTokenRecord,
  NodeDescriptor,
  NodeInboundPeer,
  NodeMutualDirectResult,
  NodePairingInfo,
  NodeSelfIdentity,
  SpokeHubLinkStatus
} from '@agent-dock/agent-dock-shared';
import { callDaemon, requireDaemon } from '../session-cli.js';

export interface NodeCliCommonOptions {
  json?: boolean;
  daemonDir?: string;
}

export interface NodePairCliOptions extends NodeCliCommonOptions {
  name?: string;
  ttl?: string;
  hubUrl?: string;
  bidirectional?: boolean;
}

export interface NodeAddCliOptions extends NodeCliCommonOptions {
  token?: string;
  name?: string;
  tag?: string[];
  mutual?: boolean;
  selfUrl?: string;
}

export interface NodeJoinCliOptions extends NodeCliCommonOptions {
  token?: string;
  name?: string;
  bidirectional?: boolean;
}

export interface NodeLeaveCliOptions extends NodeCliCommonOptions {
  all?: boolean;
}

export interface NodeTokenCreateCliOptions extends NodeCliCommonOptions {
  name?: string;
}

const daemon = (daemonDir?: string) => requireDaemon(daemonDir);

function formatNodeLine(node: NodeDescriptor): string {
  const mode = node.isLocal
    ? 'local'
    : node.hubLinkId
      ? 'tunnel(hub,bidirectional)'
      : node.transport === 'tunnel' && node.bidirectional
        ? 'tunnel(bidirectional)'
        : node.transport;
  const latency = typeof node.latencyMs === 'number' ? `${node.latencyMs}ms` : '-';
  const platform = node.capabilities?.platform ?? '?';
  const enabledAgents = (node.capabilities?.agents ?? []).filter(agent => !agent.disabled).length;
  const larkTag = node.capabilities?.larkConfigured ? '  [飞书]' : '';
  const urlPart = node.url ? `  ${node.url}` : '';
  const errPart = node.status !== 'online' && node.lastError ? `  (${node.lastError})` : '';
  return `${node.id}  [${node.status}]  ${node.name}  mode=${mode}  ${platform}  rtt=${latency}  agents=${enabledAgents}  sessions=${node.cachedSessionCount}${larkTag}${urlPart}${errPart}`;
}

function formatHubLinkLine(link: SpokeHubLinkStatus): string {
  const latency = typeof link.latencyMs === 'number' ? `${link.latencyMs}ms` : '-';
  const direction = link.bidirectional ? 'bidirectional' : 'one-way';
  const hubTitle = link.hubName ? `${link.hubName} (${link.hubUrl})` : link.hubUrl;
  const heartbeat = link.lastHeartbeatAt ?? link.lastSeenAt ?? '-';
  const retry = link.reconnectAttempt > 0 ? `  retries=${link.reconnectAttempt}` : '';
  const err = link.lastError ? `  (${link.lastError})` : '';
  return `${link.id}  [${link.status}]  mode=tunnel(${direction})  hub=${hubTitle}  localName=${link.nodeName}  rtt=${latency}  lastHeartbeat=${heartbeat}${retry}${err}`;
}

function formatInboundPeerLine(peer: NodeInboundPeer): string {
  const platform = peer.platform ?? '?';
  const version = peer.version ? `  v=${peer.version}` : '';
  const tokenLabel = peer.accessTokenName
    ? `${peer.accessTokenName}(${peer.accessTokenPrefix ?? peer.accessTokenId})`
    : (peer.accessTokenPrefix ?? peer.accessTokenId);
  const urlPart = peer.reachableUrl ? `  url=${peer.reachableUrl}` : '';
  return `${peer.id}  [${peer.status}]  mode=direct  ${peer.name}  ${platform}${version}  token=${tokenLabel}  lastHeartbeat=${peer.lastSeenAt}${urlPart}`;
}

export async function runNodeList(options: NodeCliCommonOptions = {}): Promise<string> {
  const result = await callDaemon<{ self: NodeSelfIdentity; nodes: NodeDescriptor[] }>(daemon(options.daemonDir), '/api/nodes', 'GET');
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  if (!result.nodes.length) return '暂无节点。\n';
  return `${result.nodes.map(formatNodeLine).join('\n')}\n`;
}

export async function runNodeStatus(options: NodeCliCommonOptions = {}): Promise<string> {
  const result = await callDaemon<{ self: NodeSelfIdentity; nodes: NodeDescriptor[] }>(daemon(options.daemonDir), '/api/nodes', 'GET');
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  const { self, nodes } = result;
  const remotes = nodes.filter(node => !node.isLocal);
  const onlineRemotes = remotes.filter(node => node.status === 'online').length;
  const inboundPeers = self.inboundPeers ?? [];
  const onlineInboundDirect = inboundPeers.filter(peer => peer.status === 'online').length;
  const connectedHubLinks = self.hubLinks.filter(link => link.status === 'connected').length;
  const totalInboundControllers = inboundPeers.length + self.hubLinks.length;
  const onlineInboundControllers = onlineInboundDirect + connectedHubLinks;
  const enabledAgents = self.agents.filter(agent => !agent.disabled).map(agent => agent.id);
  const lines = [
    `本机节点：${self.name}（instanceId=${self.instanceId}）`,
    `平台：${self.platform}/${self.arch}  主机：${self.hostname}${self.version ? `  版本：${self.version}` : ''}`,
    `可用 Agent（${enabledAgents.length}）：${enabledAgents.length ? enabledAgents.join(', ') : '无'}`,
    `独立飞书：${self.larkConfigured ? `已配置 ${self.larkBots.length} 个机器人` : '未配置'}  已签发直连密钥：${self.issuedDirectTokensCount} 个`,
    `远端节点：在线 ${onlineRemotes} / 总计 ${remotes.length}`,
    `已连接本机的控制端（Inbound Hubs）：在线 ${onlineInboundControllers} / 总计 ${totalInboundControllers}`
  ];
  if (remotes.length) {
    lines.push('', '已接入远端节点：', ...remotes.map(node => `  ${formatNodeLine(node)}`));
  }
  if (totalInboundControllers > 0) {
    lines.push('', '已连接本机的控制端（Inbound Hubs）：');
    for (const peer of inboundPeers) {
      lines.push(`  ${formatInboundPeerLine(peer)}`);
    }
    for (const link of self.hubLinks) {
      lines.push(`  ${formatHubLinkLine(link)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export async function runNodePair(options: NodePairCliOptions = {}): Promise<string> {
  const ttlMinutes = options.ttl ? Number(options.ttl) : undefined;
  if (ttlMinutes !== undefined && (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 1440)) {
    throw new Error('--ttl 必须是 1~1440 的整数（分钟）');
  }
  const state = daemon(options.daemonDir);
  const hubUrl = options.hubUrl?.trim() || undefined;
  const info = await callDaemon<NodePairingInfo>(state, '/api/nodes/pair', 'POST', {
    ...(options.name?.trim() ? { name: options.name.trim() } : {}),
    ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
    ...(hubUrl ? { hubUrl } : {}),
    ...(options.bidirectional ? { bidirectional: true } : {})
  });
  if (options.json) return `${JSON.stringify(info, null, 2)}\n`;
  return [
    `已生成一次性节点配对码（仅展示这一次，Hub 仅保存 SHA-256 哈希）：`,
    `  Pair ID ：${info.pairId}`,
    `  配对码  ：${info.pairToken}`,
    `  双向互通：${info.bidirectional ? '已开启（授权对端复用同一条 WSS 隧道反向查看与派活）' : '未开启（默认仅 Hub → Spoke 单向被控）'}`,
    `  有效期至：${info.expiresAt}`,
    '',
    '在目标节点机器上运行：',
    `  ${info.joinCommand}`,
    ''
  ].join('\n');
}

export async function runNodeAdd(url: string, options: NodeAddCliOptions = {}): Promise<string> {
  const targetUrl = url?.trim();
  if (!targetUrl) throw new Error('节点地址 <url> 必填');
  const token = options.token?.trim();
  if (!token) throw new Error('--token 必填（请在目标节点上运行 agent-dock node token create 获取独立节点密钥，切勿使用 ?t= 主凭证）');
  const result = await callDaemon<{ node: NodeDescriptor; mutual?: NodeMutualDirectResult }>(daemon(options.daemonDir), '/api/nodes/direct', 'POST', {
    url: targetUrl,
    token,
    ...(options.name?.trim() ? { name: options.name.trim() } : {}),
    ...(options.tag?.length ? { tags: options.tag } : {}),
    ...(options.mutual ? { mutual: true } : {}),
    ...(options.selfUrl?.trim() ? { selfUrl: options.selfUrl.trim() } : {})
  });
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  const lines = [
    '已添加正向直连节点：',
    `  ${formatNodeLine(result.node)}`
  ];
  if (result.mutual?.requested) {
    if (result.mutual.registered) {
      lines.push(`  双向直连：已完成反向注册（本机地址 ${result.mutual.selfUrl ?? '-'}，对端节点 ID ${result.mutual.remoteNodeId ?? '-'}）`);
    } else {
      lines.push(`  双向直连：未完成（${result.mutual.error ?? '反向注册失败'}），正向直连仍可用`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export async function runNodeJoin(hubUrl: string, options: NodeJoinCliOptions = {}): Promise<string> {
  const targetHub = hubUrl?.trim();
  if (!targetHub) throw new Error('Hub 地址 <hub-url> 必填');
  const pairToken = options.token?.trim();
  if (!pairToken) throw new Error('--token 必填（请在 Hub 上运行 agent-dock node pair 生成一次性配对码）');
  const result = await callDaemon<{ link: SpokeHubLinkStatus }>(daemon(options.daemonDir), '/api/nodes/hub-links/join', 'POST', {
    hubUrl: targetHub,
    pairToken,
    ...(options.name?.trim() ? { name: options.name.trim() } : {}),
    ...(options.bidirectional !== undefined ? { bidirectional: options.bidirectional } : {})
  }, { timeoutMs: 25_000 });
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  const lines = [
    `已加入 Hub（凭据已持久化，daemon 重启将自动重连）：`,
    `  ${formatHubLinkLine(result.link)}`
  ];
  if (result.link.bidirectional) {
    const hubDisplay = result.link.hubName || result.link.hubUrl;
    lines.push(`  双向互通已启用：Hub「${hubDisplay}」已自动纳入本机 node list，可反向查看或使用 --node ${hubDisplay} 派活`);
  }
  return `${lines.join('\n')}\n`;
}

export async function runNodeLeave(target?: string, options: NodeLeaveCliOptions = {}): Promise<string> {
  const result = await callDaemon<{ left: SpokeHubLinkStatus[] }>(daemon(options.daemonDir), '/api/nodes/hub-links/leave', 'POST', {
    ...(target?.trim() ? { target: target.trim() } : {}),
    ...(options.all ? { all: true } : {})
  });
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  return [
    `已断开并移除 ${result.left.length} 条 Hub 隧道连接：`,
    ...result.left.map(link => `  ${link.id}  hub=${link.hubUrl}  nodeId=${link.nodeId}`),
    ''
  ].join('\n');
}

export async function runNodeTest(idOrName: string, options: NodeCliCommonOptions = {}): Promise<string> {
  const key = idOrName?.trim();
  if (!key) throw new Error('请指定节点 ID 或名称');
  const result = await callDaemon<{ ok: boolean; node: NodeDescriptor; latencyMs: number | null; error?: string }>(
    daemon(options.daemonDir),
    `/api/nodes/${encodeURIComponent(key)}/test`,
    'POST'
  );
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  if (!result.ok) {
    return `节点连通测试失败：${result.node.name}（${result.node.id}） · ${result.error ?? '不可达'}\n`;
  }
  return `节点连通正常：${formatNodeLine(result.node)}\n`;
}

export async function runNodeRevoke(idOrName: string, options: NodeCliCommonOptions = {}): Promise<string> {
  const key = idOrName?.trim();
  if (!key) throw new Error('请指定节点 ID 或名称');
  const result = await callDaemon<{ ok: boolean; node: NodeDescriptor }>(
    daemon(options.daemonDir),
    `/api/nodes/${encodeURIComponent(key)}/revoke`,
    'POST'
  );
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  return `已吊销节点：${result.node.name}（${result.node.id}），活跃隧道已断开并拒绝后续重连。\n`;
}

export async function runNodeRemove(idOrName: string, options: NodeCliCommonOptions = {}): Promise<string> {
  const key = idOrName?.trim();
  if (!key) throw new Error('请指定节点 ID 或名称');
  const result = await callDaemon<{ deleted: boolean; nodeId: string; name: string }>(
    daemon(options.daemonDir),
    `/api/nodes/${encodeURIComponent(key)}`,
    'DELETE'
  );
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  return `已移除节点：${result.name}（${result.nodeId}）。\n`;
}

export async function runNodeTokenCreate(options: NodeTokenCreateCliOptions = {}): Promise<string> {
  const created = await callDaemon<NodeAccessTokenCreated>(daemon(options.daemonDir), '/api/nodes/access-tokens', 'POST', {
    ...(options.name?.trim() ? { name: options.name.trim() } : {})
  });
  if (options.json) return `${JSON.stringify(created, null, 2)}\n`;
  return [
    `已签发本机直连访问密钥（仅展示这一次，数据库仅存 SHA-256 哈希）：`,
    `  Token ID：${created.id}`,
    `  名称    ：${created.name}`,
    `  密钥    ：${created.token}`,
    '',
    '在控制面板（Hub）上添加本机作为正向直连节点：',
    `  ${created.addCommand ?? `agent-dock node add <本机可访问URL> --token ${created.token}`}`,
    '  （如需一次操作完成双向直连互通，可在末尾追加 --mutual）',
    ''
  ].join('\n');
}

export async function runNodeTokenList(options: NodeCliCommonOptions = {}): Promise<string> {
  const result = await callDaemon<{ tokens: NodeAccessTokenRecord[] }>(daemon(options.daemonDir), '/api/nodes/access-tokens', 'GET');
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  if (!result.tokens.length) return '暂未签发直连访问密钥。\n';
  return `${result.tokens.map(token => {
    const status = token.revokedAt ? 'revoked' : 'active';
    return `${token.id}  [${status}]  ${token.name}  prefix=${token.tokenPrefix}  lastUsed=${token.lastUsedAt ?? '-'}`;
  }).join('\n')}\n`;
}

export async function runNodeTokenRevoke(id: string, options: NodeCliCommonOptions = {}): Promise<string> {
  const key = id?.trim();
  if (!key) throw new Error('token-id 必填');
  const result = await callDaemon<{ revoked: boolean; id: string }>(
    daemon(options.daemonDir),
    `/api/nodes/access-tokens/${encodeURIComponent(key)}`,
    'DELETE'
  );
  if (options.json) return `${JSON.stringify(result, null, 2)}\n`;
  return `已吊销直连访问密钥：${result.id}\n`;
}
