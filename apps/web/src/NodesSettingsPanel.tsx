import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Switch } from 'antd';
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  ArrowUpRight,
  Ban,
  Check,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Link2,
  Network,
  Plus,
  Radio,
  RefreshCw,
  Sparkles,
  Terminal,
  Trash2,
  Unlink,
  Wifi,
  X
} from 'lucide-react';
import {
  api,
  type NodeAccessTokenCreated,
  type NodeDescriptor,
  type NodePairingInfo,
  type NodeStatus,
  type SpokeLinkStatus
} from './api';
import { Disclosure } from './Disclosure';
import { HoverTooltip } from './HoverTooltip';
import { useBi, useLocale } from './i18n';
import { Spinner } from './Loaders';
import {
  formatLanCandidateTag,
  formatNodeHeartbeatTime,
  formatNodeLatency,
  formatPlatformLabel,
  getLanCandidates,
  isLoopbackNodeUrl,
  readOnboardingDismissed,
  resolveDirectAddCommand,
  summarizeNodeConnections,
  writeOnboardingDismissed,
  type NodeWizardScenario
} from './nodes/node-onboarding';
import {
  NODE_ACCESS_TOKENS_QUERY_KEY,
  NODE_HUB_LINKS_QUERY_KEY,
  NODE_PAIRINGS_QUERY_KEY,
  NODES_AGENTS_QUERY_KEY,
  NODES_QUERY_KEY,
  NODES_SESSIONS_QUERY_KEY,
  useNodesOverview,
  useNodesStream
} from './nodes/useNodes';
import { focusInvalidField } from './settings/form-validation';
import {
  InlineFieldError,
  RequiredMark,
  SettingsDisclosureSection,
  SettingsStatusPill,
  type SettingsStatusTone
} from './settings/SettingsPrimitives';

export { formatPlatformLabel };

export function nodeStatusTone(status: NodeStatus): SettingsStatusTone {
  switch (status) {
    case 'online': return 'ok';
    case 'connecting': return 'warn';
    case 'revoked': return 'error';
    case 'offline':
    default: return 'neutral';
  }
}

export function spokeLinkTone(status: SpokeLinkStatus): SettingsStatusTone {
  switch (status) {
    case 'connected': return 'ok';
    case 'connecting':
    case 'reconnecting': return 'warn';
    case 'revoked': return 'error';
    case 'disconnected':
    default: return 'neutral';
  }
}

/**
 * 节点互联控制面板（v2 极简重构）：
 * - 遵循 Copilot Hub v2 黑白灰克制排版（仅琥珀色标示需注意项、零卡片套卡片、零原生 select、全 20 套主题亮暗自适应）；
 * - 场景化「3 选 1 接入向导」：同局域网/公网直连、跨网/无公网 IP 反向穿透（配合 tcf）、让本机被别的机器控制；
 * - 智能 `localhost` 误填防护 + 服务端本机局域网 IPv4 一键填入胶囊；
 * - 签发直连密钥瞬间同步生成一键复制 `agent-dock node add <LAN-IP> --token ...` 命令（列表态严格仅脱敏前缀）；
 * - 接入 >=1 台远端节点后提供轻量可关闭的「快速上手引导条」。
 */
export function NodesSettingsPanel({
  webDenied = false,
  flat = true,
  onQuickStartNewChat
}: {
  webDenied?: boolean;
  flat?: boolean;
  onQuickStartNewChat?(): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();

  const [scenario, setScenario] = useState<NodeWizardScenario>('lan_direct');
  const [pairName, setPairName] = useState('');
  const [pairHubUrl, setPairHubUrl] = useState(() => (typeof window !== 'undefined' ? window.location.origin : ''));
  const [pairBidirectional, setPairBidirectional] = useState(false);
  const [latestPairing, setLatestPairing] = useState<NodePairingInfo | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [directUrl, setDirectUrl] = useState('');
  const [directToken, setDirectToken] = useState('');
  const [directFormError, setDirectFormError] = useState<{ field: 'url' | 'token'; message: string } | null>(null);
  const [joinFormError, setJoinFormError] = useState<{ field: 'url' | 'token'; message: string } | null>(null);
  const [directName, setDirectName] = useState('');
  const [directMutual, setDirectMutual] = useState(false);
  const [directSelfUrl, setDirectSelfUrl] = useState('');
  const [showDirectToken, setShowDirectToken] = useState(false);
  const [showCliHelper, setShowCliHelper] = useState(false);

  const [tokenLabel, setTokenLabel] = useState('');
  const [latestAccessToken, setLatestAccessToken] = useState<NodeAccessTokenCreated | null>(null);
  const [selectedSelfUrl, setSelectedSelfUrl] = useState<string>('');

  const [joinHubUrl, setJoinHubUrl] = useState('');
  const [joinPairToken, setJoinPairToken] = useState('');
  const [joinName, setJoinName] = useState('');
  const [joinBidirectional, setJoinBidirectional] = useState(false);

  const [confirmAction, setConfirmAction] = useState<{ kind: 'revoke' | 'remove' | 'leave-hub' | 'revoke-token'; nodeId: string } | null>(null);
  const [testingNodeId, setTestingNodeId] = useState<string | null>(null);
  const [togglingBiNodeId, setTogglingBiNodeId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [guideDismissed, setGuideDismissed] = useState<boolean>(() => readOnboardingDismissed());

  useNodesStream(!webDenied);
  const nodesQuery = useNodesOverview(!webDenied);
  const pairingsQuery = useQuery({
    queryKey: NODE_PAIRINGS_QUERY_KEY,
    queryFn: api.nodePairings,
    enabled: !webDenied,
    staleTime: 10_000
  });
  const tokensQuery = useQuery({
    queryKey: NODE_ACCESS_TOKENS_QUERY_KEY,
    queryFn: api.nodeAccessTokens,
    enabled: !webDenied,
    staleTime: 15_000
  });
  const hubLinksQuery = useQuery({
    queryKey: NODE_HUB_LINKS_QUERY_KEY,
    queryFn: api.nodeHubLinks,
    enabled: !webDenied,
    staleTime: 10_000
  });

  useEffect(() => {
    if (!confirmAction) return;
    const timer = window.setTimeout(() => setConfirmAction(null), 4_000);
    return () => window.clearTimeout(timer);
  }, [confirmAction]);

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: NODES_QUERY_KEY });
    void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
    void qc.invalidateQueries({ queryKey: NODES_AGENTS_QUERY_KEY });
    void qc.invalidateQueries({ queryKey: NODE_PAIRINGS_QUERY_KEY });
    void qc.invalidateQueries({ queryKey: NODE_ACCESS_TOKENS_QUERY_KEY });
    void qc.invalidateQueries({ queryKey: NODE_HUB_LINKS_QUERY_KEY });
  };

  const copyText = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(current => (current === id ? null : current)), 1_800);
    } catch {
      setFeedback({ tone: 'error', text: L('复制失败，请手动选中复制', 'Failed to copy; please select and copy manually') });
    }
  };

  const createPairMutation = useMutation({
    mutationFn: () => api.createNodePairing({
      ...(pairName.trim() ? { name: pairName.trim() } : {}),
      ...(pairHubUrl.trim() ? { hubUrl: pairHubUrl.trim() } : {}),
      ...(pairBidirectional ? { bidirectional: true } : {})
    }),
    onSuccess: info => {
      setLatestPairing(info);
      setFeedback(null);
      void qc.invalidateQueries({ queryKey: NODE_PAIRINGS_QUERY_KEY });
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const revokePairMutation = useMutation({
    mutationFn: (pairId: string) => api.revokeNodePairing(pairId),
    onSuccess: (_res, pairId) => {
      if (latestPairing?.pairId === pairId) setLatestPairing(null);
      void qc.invalidateQueries({ queryKey: NODE_PAIRINGS_QUERY_KEY });
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const addDirectMutation = useMutation({
    mutationFn: () => api.addDirectNode({
      url: directUrl.trim(),
      token: directToken.trim(),
      ...(directName.trim() ? { name: directName.trim() } : {}),
      ...(directMutual ? { mutual: true } : {}),
      ...(directMutual && directSelfUrl.trim() ? { selfUrl: directSelfUrl.trim() } : {})
    }),
    onSuccess: ({ node, mutual }) => {
      setDirectUrl('');
      setDirectToken('');
      setDirectName('');
      setDirectSelfUrl('');
      if (mutual?.requested) {
        setFeedback({
          tone: mutual.registered ? 'ok' : 'error',
          text: mutual.registered
            ? L(`已添加双向直连节点「${node.name}」，对端已同步反向注册`, `Added mutual direct node "${node.name}"; peer registered back`)
            : L(
              `已添加直连节点「${node.name}」，但反向注册未完成：${mutual.error ?? '对端无法回连本机'}`,
              `Added direct node "${node.name}", but reverse registration failed: ${mutual.error ?? 'peer could not reach this host'}`
            )
        });
      } else {
        setFeedback({
          tone: 'ok',
          text: L(`已添加直连节点「${node.name}」`, `Added direct node "${node.name}"`)
        });
      }
      invalidateAll();
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const toggleBidirectionalMutation = useMutation({
    mutationFn: async ({ nodeId, bidirectional }: { nodeId: string; bidirectional: boolean }) => {
      setTogglingBiNodeId(nodeId);
      return await api.updateNode(nodeId, { bidirectional });
    },
    onSuccess: ({ node }) => {
      setTogglingBiNodeId(null);
      setFeedback({
        tone: 'ok',
        text: node.bidirectional
          ? L(`已开启「${node.name}」的双向连接，双方可互相派发任务`, `Enabled two-way access for "${node.name}"`)
          : L(`已关闭「${node.name}」的双向连接`, `Disabled two-way access for "${node.name}"`)
      });
      invalidateAll();
    },
    onError: error => {
      setTogglingBiNodeId(null);
      setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  });

  const testNodeMutation = useMutation({
    mutationFn: async (nodeId: string) => {
      setTestingNodeId(nodeId);
      return await api.testNode(nodeId);
    },
    onSuccess: result => {
      setTestingNodeId(null);
      invalidateAll();
      if (result.ok) {
        const ms = formatNodeLatency(result.latencyMs);
        setFeedback({
          tone: 'ok',
          text: L(
            `节点「${result.node.name}」连通正常${ms ? `（延迟 ${ms}）` : ''}`,
            `Node "${result.node.name}" reachable${ms ? ` (${ms})` : ''}`
          )
        });
      } else {
        setFeedback({
          tone: 'error',
          text: L(
            `节点「${result.node.name}」检测未通过：${result.error ?? '无法连接'}`,
            `Node "${result.node.name}" probe failed: ${result.error ?? 'unreachable'}`
          )
        });
      }
    },
    onError: error => {
      setTestingNodeId(null);
      setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  });

  const revokeNodeMutation = useMutation({
    mutationFn: (nodeId: string) => api.revokeNode(nodeId),
    onSuccess: ({ node }) => {
      setConfirmAction(null);
      setFeedback({
        tone: 'ok',
        text: L(`已吊销节点「${node.name}」并断开活跃隧道`, `Revoked node "${node.name}" and closed active tunnel`)
      });
      invalidateAll();
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const removeNodeMutation = useMutation({
    mutationFn: (nodeId: string) => api.removeNode(nodeId),
    onSuccess: () => {
      setConfirmAction(null);
      setFeedback({ tone: 'ok', text: L('已移除节点及离线缓存', 'Removed node and cached metadata') });
      invalidateAll();
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const createAccessTokenMutation = useMutation({
    mutationFn: () => api.createNodeAccessToken(tokenLabel.trim() ? { name: tokenLabel.trim() } : {}),
    onSuccess: created => {
      setLatestAccessToken(created);
      setTokenLabel('');
      setFeedback(null);
      void qc.invalidateQueries({ queryKey: NODE_ACCESS_TOKENS_QUERY_KEY });
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const revokeAccessTokenMutation = useMutation({
    mutationFn: (id: string) => api.revokeNodeAccessToken(id),
    onSuccess: () => {
      setConfirmAction(null);
      setFeedback({ tone: 'ok', text: L('已撤销连接口令并断开对应连接', 'Revoked connection key and disconnected peer') });
      invalidateAll();
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const joinHubMutation = useMutation({
    mutationFn: () => api.joinNodeHub({
      hubUrl: joinHubUrl.trim(),
      pairToken: joinPairToken.trim(),
      ...(joinName.trim() ? { name: joinName.trim() } : {}),
      ...(joinBidirectional ? { bidirectional: true } : {})
    }),
    onSuccess: ({ link }) => {
      setJoinHubUrl('');
      setJoinPairToken('');
      setJoinName('');
      setJoinBidirectional(false);
      setFeedback({
        tone: 'ok',
        text: link.bidirectional
          ? L(
            `已双向连入 Hub（${link.hubName ?? link.hubUrl}），现已在节点清单可见并支持反向派活`,
            `Joined Hub (${link.hubName ?? link.hubUrl}) with bidirectional access enabled`
          )
          : L(`已连入 Hub（${link.hubUrl}），daemon 重启后会自动重连`, `Joined Hub (${link.hubUrl}); auto-reconnects after daemon restart`)
      });
      invalidateAll();
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const leaveHubMutation = useMutation({
    mutationFn: (target: string) => api.leaveNodeHub({ target }),
    onSuccess: () => {
      setConfirmAction(null);
      setFeedback({ tone: 'ok', text: L('已退出 Hub 隧道并清理本地凭据', 'Left Hub tunnel and removed saved credentials') });
      invalidateAll();
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const self = nodesQuery.data?.self;
  const nodes = nodesQuery.data?.nodes ?? [];
  const hubLinks = hubLinksQuery.data?.links ?? self?.hubLinks ?? [];
  const connectionSummary = useMemo(
    () => summarizeNodeConnections(nodes, self, hubLinksQuery.data?.links),
    [hubLinksQuery.data?.links, nodes, self]
  );
  const remoteNodes = connectionSummary.remote;
  const onlineRemoteCount = connectionSummary.onlineRemoteCount;
  const inboundPeers = connectionSummary.inboundPeers;
  const remoteInstanceIds = useMemo(
    () => new Set(remoteNodes.map(n => n.remoteInstanceId).filter((id): id is string => Boolean(id))),
    [remoteNodes]
  );
  const lanCandidates = useMemo(() => getLanCandidates(self), [self]);
  const activeSelfUrl = selectedSelfUrl || self?.recommendedDirectUrl || lanCandidates[0]?.url || '';
  const pairUrlIsLoopback = useMemo(() => isLoopbackNodeUrl(pairHubUrl), [pairHubUrl]);
  const directUrlIsLoopback = useMemo(() => isLoopbackNodeUrl(directUrl), [directUrl]);

  const activePairings = useMemo(
    () => (pairingsQuery.data?.pairings ?? []).filter(item => !item.usedAt && !item.revokedAt && Date.parse(item.expiresAt) > Date.now()),
    [pairingsQuery.data?.pairings]
  );
  const accessTokens = tokensQuery.data?.tokens ?? [];
  const activeTokenCount = accessTokens.filter(item => !item.revokedAt).length;

  const createdDirectSummary = useMemo(() => {
    if (!latestAccessToken) return null;
    return resolveDirectAddCommand(latestAccessToken, { selectedUrl: activeSelfUrl, self });
  }, [activeSelfUrl, latestAccessToken, self]);

  const statusLabel = (status: NodeStatus): string => {
    switch (status) {
      case 'online': return L('在线', 'Online');
      case 'connecting': return L('连接中', 'Connecting');
      case 'revoked': return L('已吊销', 'Revoked');
      case 'offline':
      default: return L('离线', 'Offline');
    }
  };

  const spokeStatusLabel = (status: SpokeLinkStatus): string => {
    switch (status) {
      case 'connected': return L('已连接', 'Connected');
      case 'connecting': return L('连接中', 'Connecting');
      case 'reconnecting': return L('重连中', 'Reconnecting');
      case 'revoked': return L('已吊销', 'Revoked');
      case 'disconnected':
      default: return L('已断开', 'Disconnected');
    }
  };

  const nodeMetaLine = (node: NodeDescriptor): string => {
    const parts: string[] = [];
    if (node.isLocal) {
      parts.push(L('当前主机', 'This host'));
    } else if (node.hubLinkId) {
      parts.push(L('双向隧道 Hub', 'Bidirectional Hub Tunnel'));
    } else {
      parts.push(node.transport === 'tunnel' ? L('反向穿透', 'Reverse Tunnel') : L('直连', 'Direct'));
    }
    const ms = !node.isLocal && node.status === 'online' ? formatNodeLatency(node.latencyMs) : '';
    if (ms) parts.push(ms);
    const platform = formatPlatformLabel(node.capabilities?.platform);
    if (platform) parts.push(platform);
    const agentCount = node.capabilities?.agents?.length ?? 0;
    if (agentCount > 0) parts.push(`${agentCount} ${agentCount === 1 ? 'Agent' : 'Agents'}`);
    if (!node.isLocal && typeof node.cachedSessionCount === 'number' && node.cachedSessionCount > 0) {
      parts.push(L(`${node.cachedSessionCount} 会话`, `${node.cachedSessionCount} sessions`));
    }
    return parts.join(' · ');
  };

  const scenarios: Array<{
    id: NodeWizardScenario;
    icon: typeof Wifi;
    title: string;
    desc: string;
    badge?: string;
  }> = [
    {
      id: 'lan_direct',
      icon: Wifi,
      title: L('直接连接', 'Direct Connect'),
      desc: L('同局域网或有固定地址（NAS / 主机 / 服务器）', 'Same network or reachable URL (NAS / Server)')
    },
    {
      id: 'remote_tunnel',
      icon: Network,
      title: L('跨网配对', 'Remote Pairing'),
      desc: L('对方在内网无公网地址，生成配对命令接入', 'Behind NAT — connect with a one-time command')
    },
    {
      id: 'expose_self',
      icon: KeyRound,
      title: L('让别的机器连这台', 'Share This Machine'),
      desc: L('生成连接口令，或连入其他主控机', 'Create a connection key or join another host'),
      badge: activeTokenCount + hubLinks.length > 0
        ? String(activeTokenCount + hubLinks.length)
        : undefined
    }
  ];

  const firstRemoteName = remoteNodes[0]?.name ?? 'worker-node';
  const containerClass = flat ? 'mx-auto max-w-3xl space-y-7' : 'space-y-7';

  return (
    <div data-testid="nodes-settings-panel" className={containerClass}>
      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          data-testid="nodes-settings-feedback"
          className={`flex items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2.5 text-[12.5px] leading-5 ${
            feedback.tone === 'error'
              ? 'border-red-200 bg-red-50/70 text-red-700'
              : 'border-zinc-200 bg-zinc-50 text-zinc-800'
          }`}
        >
          <span className="min-w-0 flex-1 break-words">{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="shrink-0 text-[11.5px] font-medium text-zinc-500 hover:text-zinc-900"
          >
            {L('关闭', 'Dismiss')}
          </button>
        </div>
      )}

      {/* ==================== 1. 已连接节点（v2 极简无嵌套列表） ==================== */}
      <section data-testid="nodes-list-section" data-settings-field="nodes-list">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-[14px] font-semibold tracking-tight text-zinc-900">
              {L('已连接设备', 'Connected Machines')}
            </h3>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span
              data-testid="nodes-summary-pill"
              className="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-0.5 text-[11.5px] font-medium tabular-nums text-zinc-600"
            >
              <i
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  remoteNodes.length > 0
                    ? (onlineRemoteCount > 0 ? 'bg-emerald-500' : 'bg-zinc-400')
                    : connectionSummary.onlineInboundControllerCount > 0
                      ? 'bg-emerald-500'
                      : 'bg-zinc-400'
                }`}
              />
              {remoteNodes.length > 0
                ? L(`远端 ${onlineRemoteCount}/${remoteNodes.length} 在线`, `${onlineRemoteCount}/${remoteNodes.length} remote online`)
                : connectionSummary.inboundControllerCount > 0
                  ? L(
                    `控制端 ${connectionSummary.onlineInboundControllerCount}/${connectionSummary.inboundControllerCount} 在线`,
                    `${connectionSummary.onlineInboundControllerCount}/${connectionSummary.inboundControllerCount} hubs online`
                  )
                  : L('仅本机', 'Local only')}
            </span>
            <HoverTooltip content={L('刷新节点状态', 'Refresh node status')}>
              <button
                type="button"
                data-testid="nodes-refresh-btn"
                onClick={() => invalidateAll()}
                disabled={nodesQuery.isFetching}
                aria-label={L('刷新节点列表', 'Refresh nodes')}
                className="ui-press grid h-7 w-7 place-items-center rounded-lg border border-zinc-200 bg-canvas text-zinc-500 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50"
              >
                <RefreshCw size={13} className={nodesQuery.isFetching ? 'animate-spin' : ''}/>
              </button>
            </HoverTooltip>
          </div>
        </div>

        <div className="divide-y divide-zinc-200/80 border-y border-zinc-200/80">
          {nodesQuery.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-[12.5px] text-zinc-400">
              <Spinner size={13}/>
              <span>{L('正在加载节点状态…', 'Loading nodes…')}</span>
            </div>
          ) : (
            nodes.map(node => {
              const isTesting = testingNodeId === node.id;
              const isProjectedHub = Boolean(node.hubLinkId);
              const isHubTunnelSpoke = !node.isLocal && node.transport === 'tunnel' && !isProjectedHub;
              const confirmingRevoke = confirmAction?.kind === 'revoke' && confirmAction.nodeId === node.id;
              const confirmingRemove = confirmAction?.kind === 'remove' && confirmAction.nodeId === node.id;
              const confirmingLeave = confirmAction?.kind === 'leave-hub' && confirmAction.nodeId === node.id;
              const dotClass = node.isLocal || node.status === 'online'
                ? 'bg-emerald-500'
                : node.status === 'connecting'
                  ? 'ui-attn-dot'
                  : node.status === 'revoked'
                    ? 'bg-red-500'
                    : 'bg-zinc-400';

              return (
                <div
                  key={node.id}
                  data-testid={`node-row-${node.id}`}
                  data-node-status={node.status}
                  data-node-bidirectional={node.bidirectional ? 'true' : undefined}
                  className="flex flex-col gap-2.5 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <i aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`}/>
                      <span className="truncate text-[13.5px] font-semibold text-zinc-900">{node.name}</span>
                      <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">
                        {node.isLocal ? L('本机', 'Local') : statusLabel(node.status)}
                      </span>
                      {isProjectedHub && (
                        <SettingsStatusPill tone="accent" size="xs">
                          <ArrowLeftRight size={10} aria-hidden="true"/>
                          <span>{L('双向 Hub', 'Bidirectional Hub')}</span>
                        </SettingsStatusPill>
                      )}
                      {isHubTunnelSpoke && node.bidirectional && (
                        <SettingsStatusPill tone="info" size="xs">
                          <ArrowLeftRight size={10} aria-hidden="true"/>
                          <span>{L('双向互通', 'Bidirectional')}</span>
                        </SettingsStatusPill>
                      )}
                      {!node.isLocal && node.transport === 'direct' && node.tags?.includes('mutual') && (
                        <SettingsStatusPill tone="neutral" size="xs">
                          <ArrowLeftRight size={10} aria-hidden="true"/>
                          <span>{L('双向直连', 'Mutual Direct')}</span>
                        </SettingsStatusPill>
                      )}
                      {node.isLocal && self?.recommendedDirectUrl && (
                        <span className="truncate font-mono text-[11px] text-zinc-400">
                          {self.recommendedDirectUrl}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-4 text-[12px] text-zinc-500">
                      <span className="truncate tabular-nums">{nodeMetaLine(node)}</span>
                      {node.url && (
                        <span className="truncate font-mono text-[11px] text-zinc-400">{node.url}</span>
                      )}
                    </div>
                    {node.lastError && node.status !== 'online' && (
                      <p className="ui-attn-text mt-1 break-words pl-4 text-[11.5px]">{node.lastError}</p>
                    )}
                  </div>

                  {!node.isLocal && (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-4 sm:pl-0">
                      {isHubTunnelSpoke && node.status !== 'revoked' && (
                        <HoverTooltip
                          content={L(
                            '开启后该 Spoke 可复用同一条 WSS 隧道反向查看并向本机派活；关闭后立即切断所有在途反向流',
                            'Allow this Spoke to reuse the same WSS tunnel for reverse queries and dispatch; disabling immediately terminates reverse streams'
                          )}
                        >
                          <div className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-zinc-200 bg-canvas px-2 text-[11.5px] text-zinc-600">
                            <span>{L('双向', '2-way')}</span>
                            <Switch
                              className="shrink-0"
                              size="small"
                              data-testid={`node-bidirectional-switch-${node.id}`}
                              checked={Boolean(node.bidirectional)}
                              loading={togglingBiNodeId === node.id}
                              aria-label={L(`切换节点「${node.name}」双向互通授权`, `Toggle bidirectional access for ${node.name}`)}
                              onChange={checked => toggleBidirectionalMutation.mutate({ nodeId: node.id, bidirectional: checked })}
                            />
                          </div>
                        </HoverTooltip>
                      )}

                      <button
                        type="button"
                        data-testid={`node-test-${node.id}`}
                        disabled={isTesting || node.status === 'revoked'}
                        onClick={() => testNodeMutation.mutate(node.id)}
                        className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {isTesting ? <Spinner size={11}/> : <Activity size={12}/>}
                        <span>{node.status === 'online' ? L('测速', 'Test') : L('重连测速', 'Retry')}</span>
                      </button>

                      {node.url && (
                        <HoverTooltip content={L('复制节点地址', 'Copy node URL')}>
                          <button
                            type="button"
                            data-testid={`node-copy-url-${node.id}`}
                            aria-label={L('复制节点地址', 'Copy node URL')}
                            onClick={() => void copyText(`node-url-${node.id}`, node.url!)}
                            className="ui-press grid h-7 w-7 place-items-center rounded-lg border border-zinc-200 bg-canvas text-zinc-500 transition-colors hover:bg-zinc-50 hover:text-zinc-900"
                          >
                            {copiedId === `node-url-${node.id}` ? <Check size={12} className="text-emerald-600"/> : <Copy size={12}/>}
                          </button>
                        </HoverTooltip>
                      )}

                      {isProjectedHub ? (
                        <button
                          type="button"
                          data-testid={`node-leave-hub-${node.id}`}
                          disabled={leaveHubMutation.isPending}
                          onClick={() => {
                            if (confirmingLeave) leaveHubMutation.mutate(node.hubLinkId!);
                            else setConfirmAction({ kind: 'leave-hub', nodeId: node.id });
                          }}
                          className={`ui-press inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[12px] font-medium transition-colors disabled:opacity-45 ${
                            confirmingLeave
                              ? 'border-red-300 bg-red-50 text-red-700'
                              : 'border-zinc-200 bg-canvas text-zinc-600 hover:border-red-200 hover:bg-red-50/50 hover:text-red-700'
                          }`}
                        >
                          <Unlink size={12}/>
                          <span>{confirmingLeave ? L('确认退出？', 'Confirm?') : L('退出隧道', 'Leave')}</span>
                        </button>
                      ) : (
                        <>
                          {node.status !== 'revoked' && (
                            <button
                              type="button"
                              data-testid={`node-revoke-${node.id}`}
                              disabled={revokeNodeMutation.isPending}
                              onClick={() => {
                                if (confirmingRevoke) revokeNodeMutation.mutate(node.id);
                                else setConfirmAction({ kind: 'revoke', nodeId: node.id });
                              }}
                              className={`ui-press inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[12px] font-medium transition-colors disabled:opacity-45 ${
                                confirmingRevoke
                                  ? 'ui-attn-soft ui-attn-text border-amber-300'
                                  : 'border-zinc-200 bg-canvas text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
                              }`}
                            >
                              <Ban size={12}/>
                              <span>{confirmingRevoke ? L('确认吊销？', 'Confirm?') : L('吊销', 'Revoke')}</span>
                            </button>
                          )}

                          <button
                            type="button"
                            data-testid={`node-remove-${node.id}`}
                            disabled={removeNodeMutation.isPending}
                            onClick={() => {
                              if (confirmingRemove) removeNodeMutation.mutate(node.id);
                              else setConfirmAction({ kind: 'remove', nodeId: node.id });
                            }}
                            className={`ui-press inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[12px] font-medium transition-colors disabled:opacity-45 ${
                              confirmingRemove
                                ? 'border-red-300 bg-red-50 text-red-700'
                                : 'border-zinc-200 bg-canvas text-zinc-500 hover:border-red-200 hover:bg-red-50/50 hover:text-red-700'
                            }`}
                          >
                            <Trash2 size={12}/>
                            <span>{confirmingRemove ? L('确认移除？', 'Confirm?') : L('移除', 'Remove')}</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* 接入 >=1 台远端节点后的轻量可关闭「快速上手引导条」 */}
        {remoteNodes.length > 0 && !guideDismissed && (
          <div
            data-testid="nodes-quickstart-bar"
            className="mt-3 flex flex-col gap-2 rounded-xl border border-zinc-200 bg-zinc-50/80 px-3.5 py-3 text-[12px] text-zinc-600"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-zinc-900">
                <Sparkles size={13} className="text-zinc-500"/>
                {L('远端节点已就绪 · 3 个常用入口', 'Remote nodes ready · 3 ways to use them')}
              </span>
              <HoverTooltip content={L('不再显示引导条', 'Dismiss guide')}>
                <button
                  type="button"
                  data-testid="nodes-quickstart-dismiss"
                  aria-label={L('关闭快速上手引导', 'Dismiss quick start guide')}
                  onClick={() => {
                    setGuideDismissed(true);
                    writeOnboardingDismissed(true);
                  }}
                  className="grid h-6 w-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700"
                >
                  <X size={13}/>
                </button>
              </HoverTooltip>
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
              <div className="flex items-start gap-1.5 leading-5">
                <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-zinc-200/80 text-[10.5px] font-semibold text-zinc-700">1</span>
                <span>
                  {onQuickStartNewChat ? (
                    <button
                      type="button"
                      onClick={onQuickStartNewChat}
                      className="inline-flex items-center gap-0.5 font-medium text-zinc-900 underline decoration-zinc-300 underline-offset-2 hover:decoration-zinc-900"
                    >
                      {L('去首页新建对话选节点', 'New chat & pick node')}
                      <ArrowUpRight size={11}/>
                    </button>
                  ) : (
                    <span className="font-medium text-zinc-800">{L('首页新建对话选运行节点', 'Pick target node on New Chat')}</span>
                  )}
                </span>
              </div>
              <div className="flex items-start gap-1.5 leading-5">
                <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-zinc-200/80 text-[10.5px] font-semibold text-zinc-700">2</span>
                <span>{L('侧边栏顶部胶囊按节点过滤会话', 'Filter sessions by node in sidebar')}</span>
              </div>
              <div className="flex items-start gap-1.5 leading-5">
                <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-zinc-200/80 text-[10.5px] font-semibold text-zinc-700">3</span>
                <span>{L(`主会话直接说「让 ${firstRemoteName} 帮我…」`, `Tell main session: "Ask ${firstRemoteName} to…"`)}</span>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* ==================== 1b. 已连接本机的控制端（Inbound Hubs：Direct 入站 + Tunnel 上游） ==================== */}
      {connectionSummary.inboundControllerCount > 0 && (
        <section data-testid="nodes-inbound-controllers-section" data-settings-field="nodes-inbound-hubs">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h3 className="flex items-center gap-1.5 text-[14px] font-semibold tracking-tight text-zinc-900">
                <Radio size={14} className="shrink-0 text-zinc-500" aria-hidden="true"/>
                <span>{L('正在控制本机的设备', 'Connected Controllers')}</span>
              </h3>
              <p className="mt-0.5 text-[12px] text-zinc-500">
                {L(
                  '已通过连接口令或配对隧道接入本机的其他设备，默认仅单向控制。',
                  'Machines connected to this host via key or tunnel. Two-way access stays off unless enabled.'
                )}
              </p>
            </div>
            <SettingsStatusPill
              tone={connectionSummary.onlineInboundControllerCount > 0 ? 'ok' : 'neutral'}
              dot
              size="sm"
            >
              {L(
                `在线 ${connectionSummary.onlineInboundControllerCount}/${connectionSummary.inboundControllerCount}`,
                `${connectionSummary.onlineInboundControllerCount}/${connectionSummary.inboundControllerCount} online`
              )}
            </SettingsStatusPill>
          </div>

          <div className="divide-y divide-zinc-200/80 border-y border-zinc-200/80">
            {inboundPeers.map(peer => {
              const online = peer.status === 'online';
              const hasReverse = remoteInstanceIds.has(peer.instanceId);
              const confirmingRevokeTok = confirmAction?.kind === 'revoke-token' && confirmAction.nodeId === peer.accessTokenId;
              const platformLabel = formatPlatformLabel(peer.platform);
              const metaParts = [
                platformLabel,
                peer.version ? `v${peer.version}` : '',
                `${L('最近心跳', 'Heartbeat')}: ${formatNodeHeartbeatTime(peer.lastSeenAt, L)}`,
                `${L('口令', 'Key')}: ${peer.accessTokenName ? `${peer.accessTokenName} (${peer.accessTokenPrefix ?? peer.accessTokenId})` : (peer.accessTokenPrefix ?? peer.accessTokenId)}`
              ].filter(Boolean);

              return (
                <div
                  key={peer.id}
                  data-testid={`inbound-peer-row-${peer.id}`}
                  data-peer-status={peer.status}
                  className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <i aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${online ? 'bg-emerald-500' : 'bg-zinc-400'}`}/>
                      <span className="truncate text-[13.5px] font-semibold text-zinc-900">{peer.name}</span>
                      <SettingsStatusPill tone={online ? 'ok' : 'neutral'} size="xs">
                        {online ? L('在线', 'Online') : L('离线', 'Offline')}
                      </SettingsStatusPill>
                      <SettingsStatusPill tone="neutral" size="xs">
                        {L('Direct 入站', 'Direct Inbound')}
                      </SettingsStatusPill>
                      <SettingsStatusPill tone={hasReverse ? 'accent' : 'neutral'} size="xs">
                        {hasReverse ? L('已双向互通', 'Bidirectional') : L('仅入站可见', 'Inbound Only')}
                      </SettingsStatusPill>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-4 text-[12px] text-zinc-500">
                      <span className="truncate tabular-nums">{metaParts.join(' · ')}</span>
                      {peer.reachableUrl && (
                        <span className="truncate font-mono text-[11px] text-zinc-400">{peer.reachableUrl}</span>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 pl-4 sm:pl-0">
                    <button
                      type="button"
                      data-testid={`inbound-peer-revoke-${peer.accessTokenId}`}
                      disabled={revokeAccessTokenMutation.isPending}
                      onClick={() => {
                        if (confirmingRevokeTok) revokeAccessTokenMutation.mutate(peer.accessTokenId);
                        else setConfirmAction({ kind: 'revoke-token', nodeId: peer.accessTokenId });
                      }}
                      className={`ui-press inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[12px] font-medium transition-colors disabled:opacity-45 ${
                        confirmingRevokeTok
                          ? 'border-red-300 bg-red-50 text-red-700'
                          : 'border-zinc-200 bg-canvas text-zinc-600 hover:border-red-200 hover:bg-red-50/50 hover:text-red-700'
                      }`}
                    >
                      <Ban size={12}/>
                      <span>{confirmingRevokeTok ? L('确认撤销？', 'Confirm?') : L('撤销口令', 'Revoke Key')}</span>
                    </button>
                  </div>
                </div>
              );
            })}

            {hubLinks.map(link => {
              const dotClass = link.status === 'connected'
                ? 'bg-emerald-500'
                : link.status === 'connecting' || link.status === 'reconnecting'
                  ? 'ui-attn-dot'
                  : link.status === 'revoked'
                    ? 'bg-red-500'
                    : 'bg-zinc-400';
              const displayName = link.hubName || link.hubUrl;
              const latency = link.status === 'connected' ? formatNodeLatency(link.latencyMs) : '';
              const heartbeat = formatNodeHeartbeatTime(link.lastHeartbeatAt ?? link.lastSeenAt, L);
              const metaParts = [
                `${L('本机别名', 'As')}: ${link.nodeName}`,
                latency,
                `${L('最近心跳', 'Heartbeat')}: ${heartbeat}`
              ].filter(Boolean);

              return (
                <div
                  key={`inbound-hub-${link.id}`}
                  data-testid={`inbound-hub-link-row-${link.id}`}
                  data-link-status={link.status}
                  data-link-bidirectional={link.bidirectional ? 'true' : 'false'}
                  className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <i aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`}/>
                      <span className="truncate text-[13.5px] font-semibold text-zinc-900">{displayName}</span>
                      <SettingsStatusPill tone={spokeLinkTone(link.status)} size="xs">
                        {spokeStatusLabel(link.status)}
                      </SettingsStatusPill>
                      <SettingsStatusPill tone="neutral" size="xs">
                        {L('Tunnel 隧道', 'Tunnel')}
                      </SettingsStatusPill>
                      <SettingsStatusPill tone={link.bidirectional ? 'accent' : 'neutral'} size="xs">
                        {link.bidirectional ? L('已授权双向', 'Bidirectional') : L('仅单向被控', 'One-way')}
                      </SettingsStatusPill>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-4 text-[12px] text-zinc-500">
                      <span className="truncate tabular-nums">{metaParts.join(' · ')}</span>
                      <span className="truncate font-mono text-[11px] text-zinc-400">{link.hubUrl}</span>
                    </div>
                    {link.lastError && link.status !== 'connected' && (
                      <p className="ui-attn-text mt-1 break-words pl-4 text-[11.5px]">{link.lastError}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 pl-4 sm:pl-0">
                    <button
                      type="button"
                      data-testid={`inbound-hub-leave-${link.id}`}
                      disabled={leaveHubMutation.isPending}
                      onClick={() => leaveHubMutation.mutate(link.id)}
                      className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-canvas px-2 text-[12px] font-medium text-zinc-600 transition-colors hover:border-red-200 hover:bg-red-50/50 hover:text-red-700 disabled:opacity-45"
                    >
                      <Unlink size={12}/>
                      <span>{L('退出', 'Leave')}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* ==================== 2. 场景化「3 选 1 连接引导」 ==================== */}
      <section data-testid="nodes-wizard-section" data-settings-field="nodes-add" className="space-y-4">
        <div>
          <h3 className="text-[14px] font-semibold tracking-tight text-zinc-900">
            {L('连接新机器', 'Add a Machine')}
          </h3>
        </div>

        <div
          role="radiogroup"
          aria-label={L('节点接入场景', 'Node connection scenario')}
          data-testid="nodes-scenario-picker"
          className="grid grid-cols-1 gap-2 sm:grid-cols-3"
        >
          {scenarios.map(item => {
            const Icon = item.icon;
            const active = scenario === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={active}
                data-testid={`nodes-scenario-${item.id}`}
                onClick={() => { setScenario(item.id); setFeedback(null); }}
                className={`ui-press flex flex-col items-start rounded-xl border px-3.5 py-3 text-left transition-colors ${
                  active
                    ? 'border-accent bg-zinc-50 text-zinc-900 ring-1 ring-accent/15'
                    : 'border-zinc-200 bg-canvas text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50/50'
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className={`grid h-7 w-7 place-items-center rounded-lg ${active ? 'bg-accent text-accent-fg' : 'bg-zinc-100 text-zinc-600'}`}>
                    <Icon size={14}/>
                  </span>
                  {item.badge && (
                    <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-zinc-600">
                      {item.badge}
                    </span>
                  )}
                </div>
                <div className="mt-2.5 text-[13px] font-semibold text-zinc-900">{item.title}</div>
                <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">{item.desc}</div>
              </button>
            );
          })}
        </div>

        {/* 场景 1：直接连接（极简两步引导 + 清晰表单） */}
        {scenario === 'lan_direct' && (
          <form
            noValidate
            data-testid="nodes-add-direct-pane"
            onSubmit={event => {
              event.preventDefault();
              if (!directUrl.trim()) {
                setDirectFormError({ field: 'url', message: L('请填写对方机器地址（如 http://192.168.1.111:4310）', 'Enter the machine URL') });
                focusInvalidField({ fieldId: 'nodes-direct-url' });
                return;
              }
              if (!directToken.trim()) {
                setDirectFormError({ field: 'token', message: L('请粘贴对方生成的连接口令', 'Paste the connection key') });
                focusInvalidField({ fieldId: 'nodes-direct-token' });
                return;
              }
              setDirectFormError(null);
              addDirectMutation.mutate();
            }}
            className="space-y-4 rounded-xl border border-zinc-200 bg-canvas p-4"
          >
            <div className="space-y-2 border-b border-zinc-200/70 pb-3">
              <div className="text-[13px] font-semibold text-zinc-900">
                {L('两步连入另一台机器', 'Connect another machine in 2 steps')}
              </div>
              <ol className="space-y-1.5 text-[12px] leading-5 text-zinc-600">
                <li className="flex items-start gap-2">
                  <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-[10.5px] font-semibold text-zinc-700">1</span>
                  <span>
                    {L(
                      '在对方机器打开「节点互联 → 让别的机器连这台」，生成一个连接口令。',
                      'On the other machine, open "Nodes → Share This Machine" and create a connection key.'
                    )}
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-[10.5px] font-semibold text-zinc-700">2</span>
                  <span>
                    {L(
                      '把对方地址和连接口令填在下方，点「测试并连接」即可。',
                      'Enter its address and connection key below, then click Test & Connect.'
                    )}
                  </span>
                </li>
              </ol>
              <div>
                <button
                  type="button"
                  aria-expanded={showCliHelper}
                  data-testid="nodes-direct-cli-toggle"
                  onClick={() => setShowCliHelper(prev => !prev)}
                  className="inline-flex items-center gap-1 text-[11.5px] font-medium text-zinc-500 transition-colors hover:text-zinc-800"
                >
                  <Terminal size={11.5} className="shrink-0"/>
                  <span>{L('也可以在对方终端生成口令', 'Or create a key via terminal')}</span>
                  <ChevronRight
                    size={12}
                    className={`shrink-0 transition-transform duration-150 ${showCliHelper ? 'rotate-90' : ''}`}
                  />
                </button>
                <Disclosure open={showCliHelper}>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200/80 bg-zinc-50/75 px-3 py-2 text-[11.5px]">
                    <code className="font-mono text-zinc-800">agent-dock node token create</code>
                    <button
                      type="button"
                      onClick={() => void copyText('cli-token-cmd', 'agent-dock node token create')}
                      className="inline-flex items-center gap-1 font-medium text-zinc-600 hover:text-zinc-900"
                    >
                      {copiedId === 'cli-token-cmd' ? <Check size={11.5} className="text-emerald-600"/> : <Copy size={11.5}/>}
                      <span>{copiedId === 'cli-token-cmd' ? L('已复制', 'Copied') : L('复制', 'Copy')}</span>
                    </button>
                  </div>
                </Disclosure>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block min-w-0 space-y-1 sm:col-span-2" data-validation-field="nodes-direct-url">
                <span className="block text-[12px] font-medium text-zinc-700">
                  {L('对方机器地址', 'Machine URL')}
                  <RequiredMark />
                </span>
                <input
                  type="url"
                  aria-required="true"
                  aria-invalid={directFormError?.field === 'url'}
                  data-testid="nodes-direct-url-input"
                  value={directUrl}
                  onChange={event => { setDirectUrl(event.target.value); setDirectFormError(null); }}
                  placeholder="http://192.168.1.111:4310"
                  spellCheck={false}
                  className={`ui-field h-10 w-full min-w-0 rounded-lg border bg-canvas px-3 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-9 sm:text-[12.5px] ${directFormError?.field === 'url' ? 'border-red-400 ring-2 ring-red-500/15' : 'border-zinc-200'}`}
                />
                {directFormError?.field === 'url' && (
                  <InlineFieldError message={directFormError.message} testId="nodes-direct-url-error"/>
                )}
                {directUrlIsLoopback && (
                  <div
                    data-testid="nodes-direct-loopback-warning"
                    className="ui-attn-soft ui-attn-text mt-1.5 flex items-start gap-1.5 rounded-lg px-2.5 py-2 text-[11.5px] leading-5"
                  >
                    <AlertTriangle size={13} className="mt-0.5 shrink-0"/>
                    <span>
                      {L(
                        'localhost 只指向当前电脑，请改填另一台机器的局域网或公网地址。',
                        'localhost points to this computer. Enter the other machine LAN IP or public URL.'
                      )}
                    </span>
                  </div>
                )}
              </label>

              <label className="block min-w-0 space-y-1" data-validation-field="nodes-direct-token">
                <span className="block text-[12px] font-medium text-zinc-700">
                  {L('连接口令', 'Connection Key')}
                  <RequiredMark />
                </span>
                <div className="relative flex min-w-0 items-center">
                  <input
                    type={showDirectToken ? 'text' : 'password'}
                    aria-required="true"
                    aria-invalid={directFormError?.field === 'token'}
                    data-testid="nodes-direct-token-input"
                    value={directToken}
                    onChange={event => { setDirectToken(event.target.value); setDirectFormError(null); }}
                    placeholder={L('粘贴口令（adn_...）', 'Paste key (adn_...)')}
                    spellCheck={false}
                    className={`ui-field h-10 w-full min-w-0 rounded-lg border bg-canvas pl-3 pr-9 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-9 sm:text-[12.5px] ${directFormError?.field === 'token' ? 'border-red-400 ring-2 ring-red-500/15' : 'border-zinc-200'}`}
                  />
                  <HoverTooltip content={showDirectToken ? L('隐藏口令', 'Hide key') : L('显示口令', 'Show key')}>
                    <button
                      type="button"
                      onClick={() => setShowDirectToken(v => !v)}
                      aria-label={showDirectToken ? L('隐藏口令', 'Hide key') : L('显示口令', 'Show key')}
                      className="absolute right-1.5 grid h-7 w-7 place-items-center rounded-md text-zinc-400 hover:text-zinc-700"
                    >
                      {showDirectToken ? <EyeOff size={13}/> : <Eye size={13}/>}
                    </button>
                  </HoverTooltip>
                </div>
                {directFormError?.field === 'token' && (
                  <InlineFieldError message={directFormError.message} testId="nodes-direct-token-error"/>
                )}
              </label>

              <label className="block min-w-0 space-y-1">
                <span className="block text-[12px] font-medium text-zinc-700">
                  {L('备注名称（可选）', 'Display Name (optional)')}
                </span>
                <input
                  type="text"
                  data-testid="nodes-direct-name-input"
                  value={directName}
                  onChange={event => setDirectName(event.target.value)}
                  placeholder={L('例如 家里 NAS / 新加坡服务器', 'e.g. Home NAS / SG Server')}
                  className="ui-field h-10 w-full min-w-0 rounded-lg border border-zinc-200 bg-canvas px-3 text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-9 sm:text-[13px]"
                />
              </label>
            </div>

            <div className="space-y-2.5 rounded-lg border border-zinc-200/80 bg-zinc-50/60 px-3 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[12.5px] font-medium text-zinc-800">
                    {L('允许对方也连接本机', 'Allow two-way connection')}
                  </div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                    {L(
                      '开启后两台机器可以互相查看和分配任务。',
                      'Both machines can view and run tasks on each other.'
                    )}
                  </div>
                </div>
                <Switch
                  className="shrink-0"
                  size="small"
                  data-testid="nodes-direct-mutual-switch"
                  checked={directMutual}
                  aria-label={L('允许对方也连接本机', 'Allow two-way connection')}
                  onChange={checked => setDirectMutual(checked)}
                />
              </div>

              {directMutual && (
                <div className="space-y-1.5 border-t border-zinc-200/70 pt-2">
                  <label className="block min-w-0 space-y-1">
                    <span className="block text-[11.5px] font-medium text-zinc-600">
                      {L('本机地址（留空自动选择）', 'This Machine URL (auto if blank)')}
                    </span>
                    <input
                      type="url"
                      data-testid="nodes-direct-self-url-input"
                      value={directSelfUrl}
                      onChange={event => setDirectSelfUrl(event.target.value)}
                      placeholder={self?.recommendedDirectUrl || 'http://192.168.1.x:4310'}
                      spellCheck={false}
                      className="ui-field h-9 w-full min-w-0 rounded-lg border border-zinc-200 bg-canvas px-3 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-8 sm:text-[12px]"
                    />
                  </label>
                  {lanCandidates.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                      <span>{L('快捷填入：', 'Quick fill:')}</span>
                      {lanCandidates.slice(0, 3).map(item => (
                        <button
                          key={`mutual-self-${item.address}`}
                          type="button"
                          onClick={() => setDirectSelfUrl(item.url)}
                          className={`ui-press inline-flex h-6 items-center rounded-full border px-2 font-mono text-[11px] transition-colors ${
                            directSelfUrl.trim().replace(/\/+$/, '') === item.url
                              ? 'border-accent bg-accent text-accent-fg'
                              : 'border-zinc-200 bg-canvas text-zinc-700 hover:border-zinc-300'
                          }`}
                        >
                          {item.url}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <button
                type="submit"
                data-testid="nodes-direct-submit-btn"
                disabled={addDirectMutation.isPending}
                className="ui-press inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-[13px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-45 sm:h-8 sm:text-[12.5px]"
              >
                {addDirectMutation.isPending ? <Spinner size={12}/> : <Plus size={13}/>}
                <span>{L('测试并连接', 'Test & Connect')}</span>
              </button>
              <button
                type="button"
                onClick={() => setScenario('expose_self')}
                className="text-[12px] text-zinc-500 underline decoration-zinc-300 underline-offset-2 hover:text-zinc-900"
              >
                {L('让别的机器连这台 →', 'Let another machine connect here →')}
              </button>
            </div>
          </form>
        )}

        {/* 场景 2：跨网配对（对方在内网） */}
        {scenario === 'remote_tunnel' && (
          <div data-testid="nodes-add-tunnel-pane" className="space-y-4 rounded-xl border border-zinc-200 bg-canvas p-4">
            <p className="text-[12px] leading-5 text-zinc-500">
              {L(
                '对方在内网没有固定地址时，在这里生成一次性配对命令，去对方终端运行即可接入，断网会自动重连。',
                'When the other machine has no reachable address, generate a one-time pairing command here and run it there. It reconnects automatically.'
              )}
            </p>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block min-w-0 space-y-1">
                <span className="block text-[12px] font-medium text-zinc-700">
                  {L('节点名称（可选）', 'Node Name (optional)')}
                </span>
                <input
                  type="text"
                  data-testid="nodes-pair-name-input"
                  value={pairName}
                  onChange={event => setPairName(event.target.value)}
                  placeholder={L('例如 worker-mac / office-pc', 'e.g. worker-mac / office-pc')}
                  className="ui-field h-10 w-full min-w-0 rounded-lg border border-zinc-200 bg-canvas px-3 text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-9 sm:text-[13px]"
                />
              </label>

              <label className="block min-w-0 space-y-1">
                <span className="block text-[12px] font-medium text-zinc-700">
                  {L('本机访问地址（供对方连接）', 'This Machine URL')}
                </span>
                <input
                  type="url"
                  data-testid="nodes-pair-hub-url-input"
                  value={pairHubUrl}
                  onChange={event => setPairHubUrl(event.target.value)}
                  placeholder="http://192.168.1.x:4310  /  https://your-host.example.com"
                  spellCheck={false}
                  className="ui-field h-10 w-full min-w-0 rounded-lg border border-zinc-200 bg-canvas px-3 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-9 sm:text-[12.5px]"
                />
              </label>
            </div>

            {/* 智能 localhost 误填防护 + 局域网 IPv4 一键填入胶囊 */}
            {pairUrlIsLoopback && (
              <div
                data-testid="nodes-loopback-warning"
                className="ui-attn-soft space-y-2 rounded-xl px-3.5 py-3 text-[12px] leading-5"
              >
                <div className="ui-attn-text flex items-start gap-2 font-medium">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
                  <span>
                    {L(
                      'localhost 仅本机有效，请点选下方局域网地址或填入可访问的公网地址。',
                      'localhost only works on this computer. Pick a LAN IP below or enter a public URL.'
                    )}
                  </span>
                </div>
                {lanCandidates.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pl-5">
                    {lanCandidates.map((item, idx) => (
                      <button
                        key={item.address}
                        type="button"
                        data-testid={`nodes-lan-chip-${idx}`}
                        onClick={() => setPairHubUrl(item.url)}
                        className="ui-press inline-flex h-7 items-center gap-1.5 rounded-full border border-zinc-300/90 bg-canvas px-2.5 font-mono text-[11.5px] font-medium text-zinc-900 transition-colors hover:border-zinc-400 hover:bg-zinc-50"
                      >
                        <span>{item.url}</span>
                        <span className="font-sans text-[10.5px] font-normal text-zinc-500">
                          {formatLanCandidateTag(item, L)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {!pairUrlIsLoopback && lanCandidates.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-zinc-500">
                <span>{L('快捷填入本机地址：', 'Local addresses:')}</span>
                {lanCandidates.slice(0, 3).map((item, idx) => (
                  <button
                    key={item.address}
                    type="button"
                    data-testid={`nodes-lan-chip-${idx}`}
                    onClick={() => setPairHubUrl(item.url)}
                    className={`ui-press inline-flex h-6 items-center gap-1 rounded-full border px-2 font-mono text-[11px] transition-colors ${
                      pairHubUrl.trim().replace(/\/+$/, '') === item.url
                        ? 'border-accent bg-accent text-accent-fg'
                        : 'border-zinc-200 bg-zinc-50 text-zinc-700 hover:border-zinc-300'
                    }`}
                  >
                    <span>{item.url}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="flex items-center justify-between gap-3 rounded-lg border border-zinc-200/80 bg-zinc-50/60 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-medium text-zinc-800">
                  {L('允许对方也连接本机', 'Allow two-way connection')}
                </div>
                <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                  {L(
                    '默认仅本机控制对方；开启后对方也能查看并给本机分配任务。',
                    'Off by default. When enabled, the other machine can also view and run tasks here.'
                  )}
                </div>
              </div>
              <Switch
                className="shrink-0"
                size="small"
                data-testid="nodes-pair-bidirectional-switch"
                checked={pairBidirectional}
                aria-label={L('授权双向互通', 'Authorize bidirectional tunnel')}
                onChange={checked => setPairBidirectional(checked)}
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="nodes-generate-pair-btn"
                disabled={createPairMutation.isPending}
                onClick={() => createPairMutation.mutate()}
                className="ui-press inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-[13px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-45 sm:h-8 sm:text-[12.5px]"
              >
                {createPairMutation.isPending ? <Spinner size={12}/> : <Link2 size={13}/>}
                <span>{L('生成配对命令', 'Generate Join Command')}</span>
              </button>
            </div>

            {latestPairing && (
              <div
                data-testid="nodes-pair-result"
                className="space-y-2 rounded-xl border border-zinc-200 bg-zinc-50/80 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[12px] font-medium text-zinc-800">
                      {L('在目标机器运行以下命令（一次性有效，仅展示一次）：', 'Run on the target machine (one-time token, shown once):')}
                    </span>
                    <SettingsStatusPill tone={latestPairing.bidirectional ? 'accent' : 'neutral'} size="xs">
                      {latestPairing.bidirectional ? L('双向互通', 'Bidirectional') : L('仅单向被控', 'One-way')}
                    </SettingsStatusPill>
                  </div>
                  <button
                    type="button"
                    data-testid="nodes-copy-join-cmd"
                    onClick={() => void copyText('join-cmd', latestPairing.joinCommand)}
                    className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[11.5px] font-medium text-zinc-800 hover:bg-zinc-100"
                  >
                    {copiedId === 'join-cmd' ? <Check size={12} className="text-emerald-600"/> : <Copy size={12}/>}
                    <span>{copiedId === 'join-cmd' ? L('已复制', 'Copied') : L('复制命令', 'Copy Command')}</span>
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-zinc-200/80 bg-canvas px-3 py-2 font-mono text-[11.5px] leading-5 text-zinc-900">
                  {latestPairing.joinCommand}
                </pre>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-zinc-500">
                  <span>
                    {L('配对码（也可在目标机 UI 填写）：', 'Pair token (for target UI): ')}
                    <code data-testid="nodes-pair-token-value" className="rounded border border-zinc-200/80 bg-canvas px-1.5 py-0.5 font-mono text-zinc-800">
                      {latestPairing.pairToken}
                    </code>
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText('pair-token', latestPairing.pairToken)}
                    className="font-medium text-zinc-600 underline-offset-2 hover:text-zinc-900 hover:underline"
                  >
                    {copiedId === 'pair-token' ? L('已复制配对码', 'Token Copied') : L('仅复制配对码', 'Copy Token')}
                  </button>
                </div>
              </div>
            )}

            {activePairings.length > 0 && (
              <div className="border-t border-zinc-200/70 pt-3">
                <div className="mb-1.5 text-[11.5px] font-medium text-zinc-400">
                  {L(`待使用配对码（${activePairings.length}）`, `Pending pairings (${activePairings.length})`)}
                </div>
                <div className="space-y-1.5">
                  {activePairings.map(item => (
                    <div key={item.id} className="flex items-center justify-between gap-2 text-[12px] text-zinc-600">
                      <span className="min-w-0 truncate">
                        <code className="font-mono text-[11.5px] text-zinc-500">{item.id}</code>
                        {item.suggestedName ? ` · ${item.suggestedName}` : ''}
                        {item.bidirectional ? ` · ${L('双向', 'Bidirectional')}` : ''}
                      </span>
                      <button
                        type="button"
                        disabled={revokePairMutation.isPending}
                        onClick={() => revokePairMutation.mutate(item.id)}
                        className="shrink-0 text-[11.5px] text-zinc-500 hover:text-red-600"
                      >
                        {L('撤销', 'Revoke')}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 场景 3：让别的机器连这台（生成连接口令 + 加入其他主控机） */}
        {scenario === 'expose_self' && (
          <div data-testid="nodes-expose-self-pane" className="divide-y divide-zinc-200/80 rounded-xl border border-zinc-200 bg-canvas">
            {/* 3A. 生成本机连接口令 */}
            <div className="space-y-3 p-4">
              <div>
                <div className="text-[13px] font-semibold text-zinc-900">
                  {L('方式 A · 生成本机连接口令', 'Option A · Create a Connection Key')}
                </div>
                <p className="mt-0.5 text-[12px] text-zinc-500">
                  {L(
                    '供另一台机器直接连接本机。口令仅显示一次，随时可撤销。',
                    'For another machine to connect directly here. Shown once and revocable anytime.'
                  )}
                </p>
              </div>

              {lanCandidates.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-zinc-500">
                  <span>{L('本机地址：', 'This machine:')}</span>
                  {lanCandidates.map((item, idx) => {
                    const selected = activeSelfUrl === item.url;
                    return (
                      <button
                        key={item.address}
                        type="button"
                        data-testid={`nodes-self-lan-chip-${idx}`}
                        onClick={() => setSelectedSelfUrl(item.url)}
                        className={`ui-press inline-flex h-6 items-center gap-1 rounded-full border px-2 font-mono text-[11px] transition-colors ${
                          selected
                            ? 'border-accent bg-accent text-accent-fg'
                            : 'border-zinc-200 bg-zinc-50 text-zinc-700 hover:border-zinc-300'
                        }`}
                      >
                        <span>{item.url}</span>
                        <span className="font-sans text-[10px] opacity-80">{item.interfaceName}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <input
                  type="text"
                  data-testid="nodes-token-label-input"
                  value={tokenLabel}
                  onChange={event => setTokenLabel(event.target.value)}
                  placeholder={L('备注（如 公司 Mac，可选）', 'Label (e.g. Work Mac, optional)')}
                  className="ui-field h-10 min-w-0 flex-1 rounded-lg border border-zinc-200 bg-canvas px-3 text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-9 sm:text-[12.5px]"
                />
                <button
                  type="button"
                  data-testid="nodes-create-token-btn"
                  disabled={createAccessTokenMutation.isPending}
                  onClick={() => createAccessTokenMutation.mutate()}
                  className="ui-press inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-accent px-3.5 text-[13px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-45 sm:h-9 sm:text-[12.5px]"
                >
                  {createAccessTokenMutation.isPending ? <Spinner size={12}/> : <KeyRound size={13}/>}
                  <span>{L('生成口令', 'Create Key')}</span>
                </button>
              </div>

              {latestAccessToken && createdDirectSummary && (
                <div
                  data-testid="nodes-created-token-box"
                  className="space-y-3 rounded-xl border border-zinc-200 bg-zinc-50/80 p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-zinc-800">
                      {L('已生成连接口令（仅展示一次）', 'Connection key created (shown once)')}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="nodes-copy-access-token"
                        onClick={() => void copyText('access-token', latestAccessToken.token)}
                        className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 text-[11.5px] font-medium text-accent-fg hover:opacity-90"
                      >
                        {copiedId === 'access-token' ? <Check size={12}/> : <Copy size={12}/>}
                        <span>{copiedId === 'access-token' ? L('已复制口令', 'Key Copied') : L('复制连接口令', 'Copy Key')}</span>
                      </button>
                      <button
                        type="button"
                        data-testid="nodes-copy-add-cmd"
                        onClick={() => void copyText('direct-add-cmd', createdDirectSummary.command)}
                        className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[11.5px] font-medium text-zinc-700 hover:bg-zinc-100"
                      >
                        {copiedId === 'direct-add-cmd' ? <Check size={12} className="text-emerald-600"/> : <Terminal size={12}/>}
                        <span>{copiedId === 'direct-add-cmd' ? L('已复制命令', 'Command Copied') : L('复制终端命令', 'Copy CLI Command')}</span>
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-2 text-[11.5px] sm:grid-cols-2">
                    <div className="rounded-lg border border-zinc-200/80 bg-canvas px-2.5 py-2">
                      <div className="text-[10.5px] text-zinc-400">{L('本机地址', 'Machine URL')}</div>
                      <div className="mt-0.5 truncate font-mono text-zinc-800">{createdDirectSummary.url}</div>
                    </div>
                    <div className="rounded-lg border border-zinc-200/80 bg-canvas px-2.5 py-2">
                      <div className="text-[10.5px] text-zinc-400">{L('连接口令', 'Connection Key')}</div>
                      <div className="mt-0.5 truncate font-mono text-zinc-800">{latestAccessToken.token}</div>
                    </div>
                  </div>
                  <pre
                    data-testid="nodes-created-add-command"
                    className="overflow-x-auto rounded-lg border border-zinc-200/80 bg-canvas px-3 py-2 font-mono text-[11px] leading-5 text-zinc-600"
                  >
                    {createdDirectSummary.command}
                  </pre>
                </div>
              )}

              {accessTokens.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  <div className="text-[11.5px] font-medium text-zinc-400">
                    {L(`已生成口令（${activeTokenCount} 个有效）`, `Active keys (${activeTokenCount})`)}
                  </div>
                  {accessTokens.map(tok => (
                    <div key={tok.id} className="flex items-center justify-between gap-2 text-[12px]">
                      <div className="min-w-0 flex-1 truncate text-zinc-600">
                        <code className="font-mono text-[11.5px] text-zinc-500">{tok.tokenPrefix}</code>
                        <span className="ml-2 font-medium text-zinc-800">{tok.name}</span>
                        {tok.revokedAt && (
                          <span className="ml-2 text-[11px] text-zinc-400">{L('已撤销', 'Revoked')}</span>
                        )}
                      </div>
                      {!tok.revokedAt && (
                        <button
                          type="button"
                          disabled={revokeAccessTokenMutation.isPending}
                          onClick={() => revokeAccessTokenMutation.mutate(tok.id)}
                          className="shrink-0 text-[11.5px] text-zinc-500 hover:text-red-600"
                        >
                          {L('撤销', 'Revoke')}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 3B. 加入其他主控机 */}
            <div className="space-y-3 p-4">
              <div>
                <div className="text-[13px] font-semibold text-zinc-900">
                  {L('方式 B · 加入其他主控机', 'Option B · Join Another Host')}
                </div>
                <p className="mt-0.5 text-[12px] text-zinc-500">
                  {L(
                    '填入对方提供的地址和一次性配对码即可连入，重启自动重连。',
                    'Enter the host URL and one-time pairing code. Reconnects automatically after restarts.'
                  )}
                </p>
              </div>

              <form
                noValidate
                onSubmit={event => {
                  event.preventDefault();
                  if (!joinHubUrl.trim()) {
                    setJoinFormError({ field: 'url', message: L('请填写远端 Hub 地址（https://...）', 'Enter remote Hub URL') });
                    focusInvalidField({ fieldId: 'nodes-join-hub-url' });
                    return;
                  }
                  if (!joinPairToken.trim()) {
                    setJoinFormError({ field: 'token', message: L('请填写一次性配对码（adp_*）', 'Enter one-time pair token (adp_*)') });
                    focusInvalidField({ fieldId: 'nodes-join-pair-token' });
                    return;
                  }
                  setJoinFormError(null);
                  joinHubMutation.mutate();
                }}
                className="grid grid-cols-1 gap-2 sm:grid-cols-3"
              >
                <label className="block min-w-0 space-y-1" data-validation-field="nodes-join-hub-url">
                  <span className="block text-[11.5px] font-medium text-zinc-600">{L('对方主控机地址', 'Host URL')}<RequiredMark /></span>
                  <input
                    type="url"
                    aria-required="true"
                    aria-invalid={joinFormError?.field === 'url'}
                    data-testid="nodes-join-hub-url-input"
                    value={joinHubUrl}
                    onChange={event => { setJoinHubUrl(event.target.value); setJoinFormError(null); }}
                    placeholder={L('对方地址（https://...）', 'Host URL (https://...)')}
                    spellCheck={false}
                    className={`ui-field h-10 w-full min-w-0 rounded-lg border bg-canvas px-3 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-9 sm:text-[12px] ${joinFormError?.field === 'url' ? 'border-red-400 ring-2 ring-red-500/15' : 'border-zinc-200'}`}
                  />
                  {joinFormError?.field === 'url' && <InlineFieldError message={joinFormError.message}/>}
                </label>
                <label className="block min-w-0 space-y-1" data-validation-field="nodes-join-pair-token">
                  <span className="block text-[11.5px] font-medium text-zinc-600">{L('一次性配对码', 'Pair Token')}<RequiredMark /></span>
                  <input
                    type="text"
                    aria-required="true"
                    aria-invalid={joinFormError?.field === 'token'}
                    data-testid="nodes-join-pair-token-input"
                    value={joinPairToken}
                    onChange={event => { setJoinPairToken(event.target.value); setJoinFormError(null); }}
                    placeholder={L('一次性配对码（adp_...）', 'Pair token (adp_...)')}
                    spellCheck={false}
                    className={`ui-field h-10 w-full min-w-0 rounded-lg border bg-canvas px-3 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-9 sm:text-[12px] ${joinFormError?.field === 'token' ? 'border-red-400 ring-2 ring-red-500/15' : 'border-zinc-200'}`}
                  />
                  {joinFormError?.field === 'token' && <InlineFieldError message={joinFormError.message}/>}
                </label>
                <div className="flex min-w-0 flex-col justify-end space-y-1">
                  <span className="block text-[11.5px] font-medium text-zinc-600">{L('本机显示名（可选）', 'Name (optional)')}</span>
                  <div className="flex min-w-0 gap-2">
                    <input
                      type="text"
                      data-testid="nodes-join-name-input"
                      value={joinName}
                      onChange={event => setJoinName(event.target.value)}
                      placeholder={L('本机显示名（可选）', 'Name (optional)')}
                      className="ui-field h-10 min-w-0 flex-1 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-9 sm:text-[12px]"
                    />
                    <button
                      type="submit"
                      data-testid="nodes-join-hub-submit"
                      disabled={joinHubMutation.isPending}
                      className="ui-press inline-flex h-10 shrink-0 items-center gap-1 rounded-lg bg-accent px-3 text-[12.5px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-45 sm:h-9 sm:text-[12px]"
                    >
                      {joinHubMutation.isPending ? <Spinner size={11}/> : <Globe size={12}/>}
                      <span>{L('加入', 'Join')}</span>
                    </button>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-3 rounded-lg border border-zinc-200/80 bg-zinc-50/60 px-3 py-2 sm:col-span-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] font-medium text-zinc-800">
                      {L('仅在对方支持双向时才加入', 'Require two-way access to join')}
                    </div>
                    <div className="mt-0.5 text-[11px] leading-4 text-zinc-500">
                      {L(
                        '若对方已允许双向会自动生效；开启此项则在未授权双向时拒绝连接。',
                        'Automatically enabled when allowed by the host; enable to reject one-way links.'
                      )}
                    </div>
                  </div>
                  <Switch
                    className="shrink-0"
                    size="small"
                    data-testid="nodes-join-bidirectional-switch"
                    checked={joinBidirectional}
                    aria-label={L('严格要求双向互通', 'Require bidirectional access')}
                    onChange={checked => setJoinBidirectional(checked)}
                  />
                </div>
              </form>

              {hubLinks.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  {hubLinks.map(link => (
                    <div key={link.id} data-testid={`hub-link-${link.id}`} className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                        <SettingsStatusPill tone={spokeLinkTone(link.status)} dot size="xs">
                          {spokeStatusLabel(link.status)}
                        </SettingsStatusPill>
                        <span className="truncate font-mono text-[11.5px] text-zinc-700">{link.hubUrl}</span>
                        <span className="text-[11px] text-zinc-400">({link.nodeName})</span>
                      </div>
                      <button
                        type="button"
                        disabled={leaveHubMutation.isPending}
                        onClick={() => leaveHubMutation.mutate(link.id)}
                        className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-canvas px-2 text-[11.5px] text-zinc-600 hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                      >
                        <Unlink size={11}/>
                        <span>{L('退出', 'Leave')}</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* ==================== 3. 已生成的连接口令与外连记录（兼容设置搜索锚点与快捷管理） ==================== */}
      <div data-settings-field="nodes-credentials-outbound">
        <SettingsDisclosureSection
          groupId="nodes-credentials-outbound"
          title={L('已生成的连接口令与外连记录', 'Connection Keys & Outbound Links')}
          description={L(
            '查看或撤销本机已生成的连接口令，以及管理本机连向其他主控机的连接。',
            'Review or revoke connection keys created on this machine and manage outbound links.'
          )}
          customizedCount={activeTokenCount + hubLinks.length}
          customizedLabel={L(`${activeTokenCount + hubLinks.length} 项生效`, `${activeTokenCount + hubLinks.length} active`)}
          summaryChips={[
            activeTokenCount > 0
              ? L(`${activeTokenCount} 个有效口令`, `${activeTokenCount} active keys`)
              : L('暂无有效口令', 'No active keys'),
            hubLinks.length > 0
              ? L(`${hubLinks.length} 条外连`, `${hubLinks.length} outbound links`)
              : L('无外连记录', 'No outbound links')
          ]}
        >
          <div className="space-y-3 text-[12px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-zinc-500">
                {L('需要生成新口令或加入其他主控机？切到上方「让别的机器连这台」即可。', 'Need a new key or outbound link? Switch to "Share This Machine" above.')}
              </span>
              <button
                type="button"
                onClick={() => setScenario('expose_self')}
                className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[11.5px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900"
              >
                <KeyRound size={11}/>
                <span>{L('去生成口令', 'Create Key')}</span>
              </button>
            </div>
            {accessTokens.length > 0 && (
              <div className="space-y-1.5 border-t border-zinc-200/70 pt-2.5">
                <div className="text-[11px] font-medium text-zinc-400">
                  {L('已生成的连接口令', 'Created Connection Keys')}
                </div>
                {accessTokens.map(tok => (
                  <div key={`summary-tok-${tok.id}`} className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 truncate text-zinc-600">
                      <code className="font-mono text-[11.5px] text-zinc-500">{tok.tokenPrefix}</code>
                      <span className="ml-2 font-medium text-zinc-800">{tok.name}</span>
                      {tok.revokedAt && <span className="ml-2 text-[11px] text-zinc-400">{L('已撤销', 'Revoked')}</span>}
                    </div>
                    {!tok.revokedAt && (
                      <button
                        type="button"
                        disabled={revokeAccessTokenMutation.isPending}
                        onClick={() => revokeAccessTokenMutation.mutate(tok.id)}
                        className="shrink-0 text-[11.5px] text-zinc-500 hover:text-red-600"
                      >
                        {L('撤销', 'Revoke')}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
            {hubLinks.length > 0 && (
              <div className="space-y-1.5 border-t border-zinc-200/70 pt-2.5">
                <div className="text-[11px] font-medium text-zinc-400">
                  {L('已连入的主控机', 'Connected Hosts')}
                </div>
                {hubLinks.map(link => (
                  <div key={`summary-link-${link.id}`} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-zinc-700">
                      {link.hubUrl} <span className="font-sans text-zinc-400">({link.nodeName})</span>
                    </span>
                    <button
                      type="button"
                      disabled={leaveHubMutation.isPending}
                      onClick={() => leaveHubMutation.mutate(link.id)}
                      className="shrink-0 text-[11.5px] text-zinc-500 hover:text-red-600"
                    >
                      {L('退出', 'Leave')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </SettingsDisclosureSection>
      </div>

      <span className="sr-only" data-locale={locale}/>
    </div>
  );
}
