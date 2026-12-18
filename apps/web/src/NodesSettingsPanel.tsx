import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Ban,
  Check,
  Copy,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Link2,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Unlink
} from 'lucide-react';
import {
  api,
  type NodeAccessTokenCreated,
  type NodeDescriptor,
  type NodePairingInfo,
  type NodeStatus,
  type SpokeLinkStatus
} from './api';
import { useBi, useLocale } from './i18n';
import { Spinner } from './Loaders';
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
import {
  SettingsDisclosureSection,
  SettingsGroup,
  SettingsStatusPill,
  type SettingsStatusTone
} from './settings/SettingsPrimitives';
import { SlidingSegmented } from './ui-controls';

type AddNodeMode = 'tunnel' | 'direct';

export function formatPlatformLabel(platform?: string): string {
  if (!platform) return '';
  switch (platform) {
    case 'darwin': return 'macOS';
    case 'linux': return 'Linux';
    case 'win32': return 'Windows';
    default: return platform;
  }
}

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

export function NodesSettingsPanel({
  webDenied = false,
  flat = true
}: {
  webDenied?: boolean;
  flat?: boolean;
}) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();

  const [addMode, setAddMode] = useState<AddNodeMode>('tunnel');
  const [pairName, setPairName] = useState('');
  const [pairHubUrl, setPairHubUrl] = useState(() => (typeof window !== 'undefined' ? window.location.origin : ''));
  const [latestPairing, setLatestPairing] = useState<NodePairingInfo | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [directUrl, setDirectUrl] = useState('');
  const [directToken, setDirectToken] = useState('');
  const [directName, setDirectName] = useState('');
  const [showDirectToken, setShowDirectToken] = useState(false);

  const [tokenLabel, setTokenLabel] = useState('');
  const [latestAccessToken, setLatestAccessToken] = useState<NodeAccessTokenCreated | null>(null);

  const [joinHubUrl, setJoinHubUrl] = useState('');
  const [joinPairToken, setJoinPairToken] = useState('');
  const [joinName, setJoinName] = useState('');

  const [confirmAction, setConfirmAction] = useState<{ kind: 'revoke' | 'remove'; nodeId: string } | null>(null);
  const [testingNodeId, setTestingNodeId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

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
      ...(pairHubUrl.trim() ? { hubUrl: pairHubUrl.trim() } : {})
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
      ...(directName.trim() ? { name: directName.trim() } : {})
    }),
    onSuccess: ({ node }) => {
      setDirectUrl('');
      setDirectToken('');
      setDirectName('');
      setFeedback({
        tone: 'ok',
        text: L(`已添加直连节点「${node.name}」`, `Added direct node "${node.name}"`)
      });
      invalidateAll();
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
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
        const ms = result.latencyMs !== null ? `${result.latencyMs}ms` : '';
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
    onSuccess: () => void qc.invalidateQueries({ queryKey: NODE_ACCESS_TOKENS_QUERY_KEY }),
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const joinHubMutation = useMutation({
    mutationFn: () => api.joinNodeHub({
      hubUrl: joinHubUrl.trim(),
      pairToken: joinPairToken.trim(),
      ...(joinName.trim() ? { name: joinName.trim() } : {})
    }),
    onSuccess: ({ link }) => {
      setJoinHubUrl('');
      setJoinPairToken('');
      setJoinName('');
      setFeedback({
        tone: 'ok',
        text: L(`已连入 Hub（${link.hubUrl}），daemon 重启后会自动重连`, `Joined Hub (${link.hubUrl}); auto-reconnects after daemon restart`)
      });
      invalidateAll();
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const leaveHubMutation = useMutation({
    mutationFn: (target: string) => api.leaveNodeHub({ target }),
    onSuccess: () => {
      setFeedback({ tone: 'ok', text: L('已退出 Hub 隧道并清理本地凭据', 'Left Hub tunnel and removed saved credentials') });
      invalidateAll();
    },
    onError: error => setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
  });

  const nodes = nodesQuery.data?.nodes ?? [];
  const remoteNodes = useMemo(() => nodes.filter(node => !node.isLocal), [nodes]);
  const onlineRemoteCount = useMemo(() => remoteNodes.filter(node => node.status === 'online').length, [remoteNodes]);
  const activePairings = useMemo(
    () => (pairingsQuery.data?.pairings ?? []).filter(item => !item.usedAt && !item.revokedAt && Date.parse(item.expiresAt) > Date.now()),
    [pairingsQuery.data?.pairings]
  );
  const accessTokens = tokensQuery.data?.tokens ?? [];
  const activeTokenCount = accessTokens.filter(item => !item.revokedAt).length;
  const hubLinks = hubLinksQuery.data?.links ?? [];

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
      parts.push(L('当前入口', 'This host'));
    } else {
      parts.push(node.transport === 'tunnel' ? L('反向隧道', 'Reverse Tunnel') : L('正向直连', 'Direct HTTP'));
    }
    if (!node.isLocal && node.status === 'online' && typeof node.latencyMs === 'number') {
      parts.push(`${node.latencyMs}ms`);
    }
    const platform = formatPlatformLabel(node.capabilities?.platform);
    if (platform) parts.push(platform);
    const agentCount = node.capabilities?.agents?.length ?? 0;
    if (agentCount > 0) parts.push(`${agentCount} ${agentCount === 1 ? 'Agent' : 'Agents'}`);
    if (!node.isLocal && typeof node.cachedSessionCount === 'number' && node.cachedSessionCount > 0) {
      parts.push(L(`${node.cachedSessionCount} 会话`, `${node.cachedSessionCount} sessions`));
    }
    return parts.join(' · ');
  };

  const containerClass = flat ? 'mx-auto max-w-3xl space-y-6' : 'space-y-6';

  return (
    <div data-testid="nodes-settings-panel" className={containerClass}>
      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          data-testid="nodes-settings-feedback"
          className={`flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-[12.5px] leading-5 ${
            feedback.tone === 'error'
              ? 'border-red-200/85 bg-red-50/70 text-red-700'
              : 'border-emerald-200/80 bg-emerald-50/60 text-emerald-800'
          }`}
        >
          <span className="min-w-0 flex-1 break-words">{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="shrink-0 text-[11.5px] font-medium opacity-70 hover:opacity-100"
          >
            {L('关闭', 'Dismiss')}
          </button>
        </div>
      )}

      {/* ==================== 1. 节点清单 ==================== */}
      <SettingsGroup
        sectionId="nodes-list"
        title={L('节点列表', 'Connected Nodes')}
        description={L(
          '每台节点保持本地数据库、工作区与飞书自治，控制面板按需透明代理读写与跨节点派活。',
          'Each node stays local-first with its own database, workspaces, and Lark bots; this panel proxies sessions and dispatches tasks seamlessly.'
        )}
        actions={(
          <div className="flex items-center gap-1.5">
            <SettingsStatusPill tone={onlineRemoteCount > 0 ? 'ok' : 'neutral'} dot size="xs">
              {remoteNodes.length === 0
                ? L('仅本机', 'Local only')
                : L(`远端 ${onlineRemoteCount}/${remoteNodes.length} 在线`, `${onlineRemoteCount}/${remoteNodes.length} remote online`)}
            </SettingsStatusPill>
            <button
              type="button"
              data-testid="nodes-refresh-btn"
              onClick={() => invalidateAll()}
              disabled={nodesQuery.isFetching}
              aria-label={L('刷新节点列表', 'Refresh nodes')}
              className="ui-press grid h-7 w-7 place-items-center rounded-lg border border-zinc-200/80 bg-white text-zinc-500 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50"
            >
              <RefreshCw size={13} className={nodesQuery.isFetching ? 'animate-spin' : ''}/>
            </button>
          </div>
        )}
      >
        {nodesQuery.isLoading ? (
          <div className="flex items-center gap-2 px-4 py-4 text-[12.5px] text-zinc-400">
            <Spinner size={13}/>
            <span>{L('正在加载节点状态…', 'Loading nodes…')}</span>
          </div>
        ) : (
          <>
            {nodes.map(node => {
              const isTesting = testingNodeId === node.id;
              const confirmingRevoke = confirmAction?.kind === 'revoke' && confirmAction.nodeId === node.id;
              const confirmingRemove = confirmAction?.kind === 'remove' && confirmAction.nodeId === node.id;
              return (
                <div
                  key={node.id}
                  data-testid={`node-row-${node.id}`}
                  data-node-status={node.status}
                  className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Server size={14} className="shrink-0 text-zinc-400"/>
                      <span className="truncate text-[13.5px] font-medium text-zinc-900">{node.name}</span>
                      <SettingsStatusPill
                        tone={node.isLocal ? 'ok' : nodeStatusTone(node.status)}
                        dot
                        size="xs"
                      >
                        {node.isLocal ? L('本机', 'Local') : statusLabel(node.status)}
                      </SettingsStatusPill>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-zinc-500">
                      <span className="truncate">{nodeMetaLine(node)}</span>
                      {node.url && (
                        <span className="truncate font-mono text-[11px] text-zinc-400">{node.url}</span>
                      )}
                    </div>
                    {node.lastError && node.status !== 'online' && (
                      <p className="mt-1 break-words text-[11px] text-amber-700">{node.lastError}</p>
                    )}
                  </div>

                  {!node.isLocal && (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`node-test-${node.id}`}
                        disabled={isTesting || node.status === 'revoked'}
                        onClick={() => testNodeMutation.mutate(node.id)}
                        className="ui-press inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-200/90 bg-white px-2.5 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-45 sm:h-7 sm:px-2 sm:text-[11.5px]"
                      >
                        {isTesting ? <Spinner size={11}/> : <Activity size={12}/>}
                        <span>{L('测速', 'Test')}</span>
                      </button>

                      {node.status !== 'revoked' && (
                        <button
                          type="button"
                          data-testid={`node-revoke-${node.id}`}
                          disabled={revokeNodeMutation.isPending}
                          onClick={() => {
                            if (confirmingRevoke) revokeNodeMutation.mutate(node.id);
                            else setConfirmAction({ kind: 'revoke', nodeId: node.id });
                          }}
                          className={`ui-press inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-[12px] font-medium transition-colors disabled:opacity-45 sm:h-7 sm:px-2 sm:text-[11.5px] ${
                            confirmingRevoke
                              ? 'border-amber-300 bg-amber-50 text-amber-800'
                              : 'border-zinc-200/90 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'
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
                        className={`ui-press inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-[12px] font-medium transition-colors disabled:opacity-45 sm:h-7 sm:px-2 sm:text-[11.5px] ${
                          confirmingRemove
                            ? 'border-red-300 bg-red-50 text-red-700'
                            : 'border-zinc-200/90 bg-white text-zinc-500 hover:border-red-200 hover:bg-red-50/50 hover:text-red-700'
                        }`}
                      >
                        <Trash2 size={12}/>
                        <span>{confirmingRemove ? L('确认移除？', 'Confirm?') : L('移除', 'Remove')}</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}

            {remoteNodes.length === 0 && (
              <div className="px-4 py-3.5 text-[12px] leading-5 text-zinc-500">
                {L(
                  '尚未接入远端节点。下方可生成一条内网反向隧道命令，或直接填写公网/局域网服务器地址接入。',
                  'No remote nodes yet. Generate a reverse tunnel join command below for NAT devices, or add a public/LAN server directly.'
                )}
              </div>
            )}
          </>
        )}
      </SettingsGroup>

      {/* ==================== 2. 双入口添加节点（渐进披露） ==================== */}
      <SettingsGroup
        sectionId="nodes-add"
        title={L('接入新节点', 'Add a Node')}
        actions={(
          <SlidingSegmented
            ariaLabel={L('接入方式', 'Connection mode')}
            size="xs"
            value={addMode}
            onChange={mode => { setAddMode(mode); setFeedback(null); }}
            options={[
              { value: 'tunnel', label: L('反向隧道', 'Reverse Tunnel') },
              { value: 'direct', label: L('直连服务器', 'Direct Server') }
            ]}
          />
        )}
      >
        {addMode === 'tunnel' ? (
          <div data-testid="nodes-add-tunnel-pane" className="space-y-3 px-4 py-3.5">
            <p className="text-[12px] leading-5 text-zinc-500">
              {L(
                '适合家里 Mac / Windows / NAS 等无公网 IP 设备：目标机器主动出站建立单条 WSS 隧道，断网合盖自动重连。',
                'Ideal for home Mac, Windows, or NAS devices behind NAT: outbound WSS tunnel with automatic reconnect and zero port forwarding.'
              )}
            </p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="block min-w-0 space-y-1">
                <span className="block text-[11.5px] font-medium text-zinc-600">
                  {L('节点名称（可选）', 'Node Name (optional)')}
                </span>
                <input
                  type="text"
                  data-testid="nodes-pair-name-input"
                  value={pairName}
                  onChange={event => setPairName(event.target.value)}
                  placeholder={L('例如 worker-mac / nas-q4', 'e.g. worker-mac / office-pc')}
                  className="ui-field h-10 w-full min-w-0 rounded-lg border border-zinc-200 bg-white px-3 text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-9 sm:text-[13px]"
                />
              </label>
              <label className="block min-w-0 space-y-1">
                <span className="block text-[11.5px] font-medium text-zinc-600">
                  {L('本机 Hub 访问地址', 'Hub Address')}
                </span>
                <input
                  type="url"
                  data-testid="nodes-pair-hub-url-input"
                  value={pairHubUrl}
                  onChange={event => setPairHubUrl(event.target.value)}
                  placeholder="https://hub.example.com"
                  spellCheck={false}
                  className="ui-field h-10 w-full min-w-0 rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-9 sm:text-[12.5px]"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="nodes-generate-pair-btn"
                disabled={createPairMutation.isPending}
                onClick={() => createPairMutation.mutate()}
                className="ui-press inline-flex h-9 items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 text-[13px] font-medium text-white transition-colors hover:bg-zinc-700 disabled:opacity-50 sm:h-8 sm:text-[12.5px]"
              >
                {createPairMutation.isPending ? <Spinner size={12}/> : <Link2 size={13}/>}
                <span>{L('生成配对命令', 'Generate Join Command')}</span>
              </button>
            </div>

            {latestPairing && (
              <div
                data-testid="nodes-pair-result"
                className="space-y-2 rounded-lg border border-zinc-200/80 bg-zinc-50/80 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11.5px] font-medium text-zinc-700">
                    {L('在目标机器运行以下命令（一次性有效，仅展示一次）：', 'Run on the target machine (one-time token, shown once):')}
                  </span>
                  <button
                    type="button"
                    data-testid="nodes-copy-join-cmd"
                    onClick={() => void copyText('join-cmd', latestPairing.joinCommand)}
                    className="ui-press inline-flex h-7 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-[11.5px] font-medium text-zinc-700 hover:bg-zinc-100"
                  >
                    {copiedId === 'join-cmd' ? <Check size={12} className="text-emerald-600"/> : <Copy size={12}/>}
                    <span>{copiedId === 'join-cmd' ? L('已复制', 'Copied') : L('复制命令', 'Copy Command')}</span>
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-md bg-white px-2.5 py-2 font-mono text-[11.5px] leading-5 text-zinc-800 ring-1 ring-zinc-200/70">
                  {latestPairing.joinCommand}
                </pre>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
                  <span>
                    {L('配对码（也可填到目标机器 UI）：', 'Pair token (also usable in target UI): ')}
                    <code data-testid="nodes-pair-token-value" className="rounded bg-white px-1.5 py-0.5 font-mono text-zinc-700 ring-1 ring-zinc-200/70">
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
              <div className="border-t border-zinc-100 pt-2.5">
                <div className="mb-1.5 text-[11px] font-medium text-zinc-400">
                  {L(`待使用配对码（${activePairings.length}）`, `Pending pairings (${activePairings.length})`)}
                </div>
                <div className="space-y-1">
                  {activePairings.map(item => (
                    <div key={item.id} className="flex items-center justify-between gap-2 text-[12px] text-zinc-600">
                      <span className="min-w-0 truncate">
                        <code className="font-mono text-[11px] text-zinc-500">{item.id}</code>
                        {item.suggestedName ? ` · ${item.suggestedName}` : ''}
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
        ) : (
          <form
            data-testid="nodes-add-direct-pane"
            onSubmit={event => {
              event.preventDefault();
              if (!directUrl.trim() || !directToken.trim()) return;
              addDirectMutation.mutate();
            }}
            className="space-y-3 px-4 py-3.5"
          >
            <p className="text-[12px] leading-5 text-zinc-500">
              {L(
                '适合公网或局域网可直接访问的 AgentDock 服务器：在目标机器签发一把独立节点密钥（adn_*），切勿填入主 ?t= 令牌。',
                'For directly reachable public or LAN AgentDock servers. Use a dedicated node token (adn_*) created on the target machine — never share a master ?t= token.'
              )}
            </p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="block min-w-0 space-y-1 sm:col-span-2">
                <span className="block text-[11.5px] font-medium text-zinc-600">
                  {L('远端服务器地址', 'Server URL')}
                </span>
                <input
                  type="url"
                  required
                  data-testid="nodes-direct-url-input"
                  value={directUrl}
                  onChange={event => setDirectUrl(event.target.value)}
                  placeholder="https://sg-vps.example.com"
                  spellCheck={false}
                  className="ui-field h-10 w-full min-w-0 rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-9 sm:text-[12.5px]"
                />
              </label>
              <label className="block min-w-0 space-y-1">
                <span className="block text-[11.5px] font-medium text-zinc-600">
                  {L('节点访问密钥（adn_*）', 'Node Access Token (adn_*)')}
                </span>
                <div className="relative flex min-w-0 items-center">
                  <input
                    type={showDirectToken ? 'text' : 'password'}
                    required
                    data-testid="nodes-direct-token-input"
                    value={directToken}
                    onChange={event => setDirectToken(event.target.value)}
                    placeholder="adn_..."
                    spellCheck={false}
                    className="ui-field h-10 w-full min-w-0 rounded-lg border border-zinc-200 bg-white pl-3 pr-9 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-9 sm:text-[12.5px]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowDirectToken(v => !v)}
                    aria-label={showDirectToken ? L('隐藏密钥', 'Hide token') : L('显示密钥', 'Show token')}
                    className="absolute right-1.5 grid h-7 w-7 place-items-center rounded-md text-zinc-400 hover:text-zinc-700"
                  >
                    {showDirectToken ? <EyeOff size={13}/> : <Eye size={13}/>}
                  </button>
                </div>
              </label>
              <label className="block min-w-0 space-y-1">
                <span className="block text-[11.5px] font-medium text-zinc-600">
                  {L('显示名称（可选）', 'Display Name (optional)')}
                </span>
                <input
                  type="text"
                  data-testid="nodes-direct-name-input"
                  value={directName}
                  onChange={event => setDirectName(event.target.value)}
                  placeholder={L('例如 新加坡服务器', 'e.g. sg-vps')}
                  className="ui-field h-10 w-full min-w-0 rounded-lg border border-zinc-200 bg-white px-3 text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-9 sm:text-[13px]"
                />
              </label>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="submit"
                data-testid="nodes-direct-submit-btn"
                disabled={addDirectMutation.isPending || !directUrl.trim() || !directToken.trim()}
                className="ui-press inline-flex h-9 items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 text-[13px] font-medium text-white transition-colors hover:bg-zinc-700 disabled:opacity-50 sm:h-8 sm:text-[12.5px]"
              >
                {addDirectMutation.isPending ? <Spinner size={12}/> : <Plus size={13}/>}
                <span>{L('测试并添加', 'Test & Add')}</span>
              </button>
            </div>
          </form>
        )}
      </SettingsGroup>

      {/* ==================== 3. 可折叠：本机凭证与连出隧道 ==================== */}
      <SettingsDisclosureSection
        groupId="nodes-credentials-outbound"
        icon={KeyRound}
        title={L('本机凭证与连出隧道', 'Local Credentials & Outbound Hub Tunnels')}
        description={L(
          '签发本机直连密钥（供其他控制台连接本机），或将本机作为 Spoke 连出到另一台 Hub。',
          'Issue dedicated access tokens for other hubs to connect here, or join this machine as a Spoke to another Hub.'
        )}
        customizedCount={activeTokenCount + hubLinks.length}
        customizedLabel={L(`${activeTokenCount} 密钥 · ${hubLinks.length} 连出`, `${activeTokenCount} tokens · ${hubLinks.length} links`)}
        summaryChips={[
          activeTokenCount > 0 ? L(`${activeTokenCount} 把直连密钥`, `${activeTokenCount} access tokens`) : '',
          hubLinks.length > 0 ? L(`${hubLinks.length} 条连出隧道`, `${hubLinks.length} outbound tunnels`) : ''
        ]}
      >
        <div className="divide-y divide-zinc-100">
          {/* 3a. 本机直连密钥 */}
          <div className="space-y-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium text-zinc-800">
                  {L('本机直连访问密钥', 'Direct Access Tokens')}
                </div>
                <p className="mt-0.5 text-[11.5px] text-zinc-500">
                  {L('仅展示一次明文，数据库只存 SHA-256 哈希；随时可单把吊销。', 'Shown once on creation; stored only as SHA-256 hash and individually revocable.')}
                </p>
              </div>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                type="text"
                data-testid="nodes-token-label-input"
                value={tokenLabel}
                onChange={event => setTokenLabel(event.target.value)}
                placeholder={L('密钥备注（如 hub-sg）', 'Token label (e.g. hub-sg)')}
                className="ui-field h-10 min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-3 text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-8 sm:text-[12.5px]"
              />
              <button
                type="button"
                data-testid="nodes-create-token-btn"
                disabled={createAccessTokenMutation.isPending}
                onClick={() => createAccessTokenMutation.mutate()}
                className="ui-press inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[13px] font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50 sm:h-8 sm:text-[12px]"
              >
                {createAccessTokenMutation.isPending ? <Spinner size={12}/> : <KeyRound size={12}/>}
                <span>{L('签发密钥', 'Create Token')}</span>
              </button>
            </div>

            {latestAccessToken && (
              <div data-testid="nodes-created-token-box" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200/80 bg-zinc-50 px-3 py-2">
                <code className="min-w-0 flex-1 break-all font-mono text-[11.5px] text-zinc-800">
                  {latestAccessToken.token}
                </code>
                <button
                  type="button"
                  onClick={() => void copyText('access-token', latestAccessToken.token)}
                  className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-[11.5px] font-medium text-zinc-700 hover:bg-zinc-100"
                >
                  {copiedId === 'access-token' ? <Check size={12} className="text-emerald-600"/> : <Copy size={12}/>}
                  <span>{copiedId === 'access-token' ? L('已复制', 'Copied') : L('复制', 'Copy')}</span>
                </button>
              </div>
            )}

            {accessTokens.length > 0 && (
              <div className="space-y-1.5 pt-1">
                {accessTokens.map(tok => (
                  <div key={tok.id} className="flex items-center justify-between gap-2 text-[12px]">
                    <div className="min-w-0 flex-1 truncate text-zinc-600">
                      <code className="font-mono text-[11px] text-zinc-500">{tok.tokenPrefix}…</code>
                      <span className="ml-2 font-medium text-zinc-800">{tok.name}</span>
                      {tok.revokedAt && (
                        <span className="ml-2 text-[11px] text-zinc-400">{L('已吊销', 'Revoked')}</span>
                      )}
                    </div>
                    {!tok.revokedAt && (
                      <button
                        type="button"
                        disabled={revokeAccessTokenMutation.isPending}
                        onClick={() => revokeAccessTokenMutation.mutate(tok.id)}
                        className="shrink-0 text-[11.5px] text-zinc-500 hover:text-red-600"
                      >
                        {L('吊销', 'Revoke')}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 3b. 本机连出到远端 Hub（Spoke 模式） */}
          <div className="space-y-3 py-3">
            <div>
              <div className="text-[12.5px] font-medium text-zinc-800">
                {L('将本机接入远端 Hub（Spoke 出站隧道）', 'Join a Remote Hub (Outbound Spoke Tunnel)')}
              </div>
              <p className="mt-0.5 text-[11.5px] text-zinc-500">
                {L('粘贴远端 Hub 地址与一次性配对码即可免命令行接入，重启后自动重连。', 'Enter a remote Hub URL and one-time pair token to join directly from UI with persistent auto-reconnect.')}
              </p>
            </div>

            <form
              onSubmit={event => {
                event.preventDefault();
                if (!joinHubUrl.trim() || !joinPairToken.trim()) return;
                joinHubMutation.mutate();
              }}
              className="grid grid-cols-1 gap-2 sm:grid-cols-3"
            >
              <input
                type="url"
                required
                data-testid="nodes-join-hub-url-input"
                value={joinHubUrl}
                onChange={event => setJoinHubUrl(event.target.value)}
                placeholder={L('Hub 地址（https://...）', 'Hub URL (https://...)')}
                spellCheck={false}
                className="ui-field h-10 min-w-0 rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-8 sm:text-[12px]"
              />
              <input
                type="text"
                required
                data-testid="nodes-join-pair-token-input"
                value={joinPairToken}
                onChange={event => setJoinPairToken(event.target.value)}
                placeholder={L('一次性配对码（adp_...）', 'Pair token (adp_...)')}
                spellCheck={false}
                className="ui-field h-10 min-w-0 rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[16px] text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 sm:h-8 sm:text-[12px]"
              />
              <div className="flex min-w-0 gap-2">
                <input
                  type="text"
                  data-testid="nodes-join-name-input"
                  value={joinName}
                  onChange={event => setJoinName(event.target.value)}
                  placeholder={L('节点名（可选）', 'Name (optional)')}
                  className="ui-field h-10 min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[16px] text-zinc-900 placeholder:text-zinc-400 sm:h-8 sm:text-[12px]"
                />
                <button
                  type="submit"
                  data-testid="nodes-join-hub-submit"
                  disabled={joinHubMutation.isPending || !joinHubUrl.trim() || !joinPairToken.trim()}
                  className="ui-press inline-flex h-10 shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12.5px] font-medium text-white hover:bg-zinc-700 disabled:opacity-50 sm:h-8 sm:text-[12px]"
                >
                  {joinHubMutation.isPending ? <Spinner size={11}/> : <Globe size={12}/>}
                  <span>{L('加入', 'Join')}</span>
                </button>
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
                      className="ui-press inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-[11.5px] text-zinc-600 hover:border-red-200 hover:bg-red-50 hover:text-red-700"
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
      </SettingsDisclosureSection>
      {/* Keep locale referenced for consistent re-render */}
      <span className="sr-only" data-locale={locale}/>
    </div>
  );
}
