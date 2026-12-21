import {
  buildDirectNodeAddCommand,
  isLoopbackNodeUrl,
  type NodeAccessTokenCreated,
  type NodeDescriptor,
  type NodeLanAddressCandidate,
  type NodeSelfIdentity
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
