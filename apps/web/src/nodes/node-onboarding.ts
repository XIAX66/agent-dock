import {
  buildDirectNodeAddCommand,
  isLoopbackNodeUrl,
  type NodeAccessTokenCreated,
  type NodeDescriptor,
  type NodeInboundPeer,
  type NodeLanAddressCandidate,
  type NodeSelfIdentity,
  type SpokeHubLinkStatus
} from '@agent-dock/agent-dock-shared';

export type NodeWizardScenario = 'lan_direct' | 'remote_tunnel' | 'expose_self';

export const NODE_ONBOARDING_DISMISSED_KEY = 'agentdock:nodes:onboarding-dismissed';

export { buildDirectNodeAddCommand, isLoopbackNodeUrl };

export function readOnboardingDismissed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(NODE_ONBOARDING_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeOnboardingDismissed(dismissed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (dismissed) window.localStorage.setItem(NODE_ONBOARDING_DISMISSED_KEY, '1');
    else window.localStorage.removeItem(NODE_ONBOARDING_DISMISSED_KEY);
  } catch {
    /* ignore storage errors */
  }
}

export function getLanCandidates(self?: NodeSelfIdentity | null): NodeLanAddressCandidate[] {
  return self?.lanAddresses ?? [];
}

/**
 * 为刚签发的本机直连密钥生成一键复制的 `agent-dock node add` 命令：
 * - 若用户显式点选了某个局域网/VPN 候选地址，则使用该地址实时重拼命令；
 * - 否则优先使用后端随签发返回的 `addCommand` 或 `recommendedUrl`。
 */
export function resolveDirectAddCommand(
  created: NodeAccessTokenCreated,
  options: { selectedUrl?: string; self?: NodeSelfIdentity | null } = {}
): { url: string; command: string } {
  const port = options.self?.listenPort ?? 4310;
  const fallbackUrl = created.recommendedUrl
    ?? options.self?.recommendedDirectUrl
    ?? options.self?.lanAddresses?.[0]?.url
    ?? `http://<LAN-IP>:${port}`;
  const chosenUrl = options.selectedUrl?.trim() || fallbackUrl;
  const isDefaultUrl = chosenUrl === created.recommendedUrl;
  const command = isDefaultUrl && created.addCommand
    ? created.addCommand
    : buildDirectNodeAddCommand(chosenUrl, created.token, options.self?.name);
  return { url: chosenUrl, command };
}

export function formatPlatformLabel(platform?: string): string {
  if (!platform) return '';
  switch (platform) {
    case 'darwin': return 'macOS';
    case 'linux': return 'Linux';
    case 'win32': return 'Windows';
    default: return platform;
  }
}

export function formatNodeLatency(latencyMs?: number | null): string {
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 0) return '';
  return `${Math.round(latencyMs)}ms`;
}

export function formatLanCandidateTag(
  candidate: NodeLanAddressCandidate,
  L: (zh: string, en: string) => string
): string {
  const kindText = candidate.kind === 'lan'
    ? L('局域网', 'LAN')
    : candidate.kind === 'vpn'
      ? L('组网', 'VPN')
      : L('公网', 'Public');
  return `${kindText} · ${candidate.interfaceName}`;
}

export function summarizeRemoteNodes(nodes: readonly NodeDescriptor[]): {
  local?: NodeDescriptor;
  remote: NodeDescriptor[];
  onlineCount: number;
} {
  const local = nodes.find(node => node.isLocal);
  const remote = nodes.filter(node => !node.isLocal);
  const onlineCount = remote.filter(node => node.status === 'online').length;
  return { local, remote, onlineCount };
}

export interface NodeConnectionSummary {
  local?: NodeDescriptor;
  remote: NodeDescriptor[];
  onlineRemoteCount: number;
  inboundPeers: NodeInboundPeer[];
  onlineInboundPeerCount: number;
  hubLinks: SpokeHubLinkStatus[];
  connectedHubLinkCount: number;
  inboundControllerCount: number;
  onlineInboundControllerCount: number;
  hasAnyFederation: boolean;
}

/**
 * 统一汇总本机全部互联关系（主动接入的远端节点 + 入站 Direct 控制端 + 本机作为 Spoke 加入的 Hub 隧道）：
 * 用于设置角标、节点面板头部状态胶囊与移动端设置行，确保远端被连主机不再误显「仅本机」。
 */
export function summarizeNodeConnections(
  nodes: readonly NodeDescriptor[],
  self?: NodeSelfIdentity | null,
  explicitHubLinks?: readonly SpokeHubLinkStatus[]
): NodeConnectionSummary {
  const { local, remote, onlineCount: onlineRemoteCount } = summarizeRemoteNodes(nodes);
  const inboundPeers = self?.inboundPeers ?? [];
  const onlineInboundPeerCount = inboundPeers.filter(peer => peer.status === 'online').length;
  const hubLinks = explicitHubLinks !== undefined ? [...explicitHubLinks] : (self?.hubLinks ?? []);
  const connectedHubLinkCount = hubLinks.filter(link => link.status === 'connected').length;
  const inboundControllerCount = inboundPeers.length + hubLinks.length;
  const onlineInboundControllerCount = onlineInboundPeerCount + connectedHubLinkCount;
  return {
    local,
    remote,
    onlineRemoteCount,
    inboundPeers,
    onlineInboundPeerCount,
    hubLinks,
    connectedHubLinkCount,
    inboundControllerCount,
    onlineInboundControllerCount,
    hasAnyFederation: remote.length > 0 || inboundControllerCount > 0
  };
}

/** 将入站控制端/隧道心跳时间戳格式化为紧凑双语相对时间。 */
export function formatNodeHeartbeatTime(
  iso: string | null | undefined,
  L: (zh: string, en: string) => string,
  nowMs = Date.now()
): string {
  if (!iso) return L('尚无心跳', 'No heartbeat yet');
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1_000));
  if (diffSec < 10) return L('刚刚', 'Just now');
  if (diffSec < 60) return L(`${diffSec} 秒前`, `${diffSec}s ago`);
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return L(`${diffMin} 分钟前`, `${diffMin}m ago`);
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return L(`${diffHour} 小时前`, `${diffHour}h ago`);
  const diffDay = Math.floor(diffHour / 24);
  return L(`${diffDay} 天前`, `${diffDay}d ago`);
}
