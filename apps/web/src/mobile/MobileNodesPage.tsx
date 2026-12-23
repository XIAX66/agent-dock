import { memo, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  ArrowUpRight,
  Ban,
  ChevronLeft,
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
  Server,
  Sparkles,
  Trash2,
  Unlink,
  Wifi,
  X
} from 'lucide-react';
import {
  api,
  type NodeAccessTokenCreated,
  type NodeDescriptor,
  type NodeLanAddressCandidate,
  type NodePairingInfo,
  type NodeSelfIdentity,
  type NodeStatus
} from '../api';
import { useBi } from '../i18n';
import { Spinner } from '../Loaders';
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
  writeOnboardingDismissed
} from '../nodes/node-onboarding';
import {
  NODE_ACCESS_TOKENS_QUERY_KEY,
  NODE_HUB_LINKS_QUERY_KEY,
  NODE_PAIRINGS_QUERY_KEY,
  NODES_AGENTS_QUERY_KEY,
  NODES_QUERY_KEY,
  NODES_SESSIONS_QUERY_KEY,
  useNodesOverview,
  useNodesStream
} from '../nodes/useNodes';
import { useMobileSheetStore } from './sheet-store';

/**
 * Mobile Nodes Federation Push Page (`< 768px`, Mobile Shell v1):
 * - Root -> Settings Push -> MobileNodesPage Push -> at most 1 Singleton SheetHost (zero stacked sheets, zero native select elements).
 * - Mirrors desktop v2 3-in-1 scenario wizard, smart localhost guard + LAN IPv4 chips, one-click `agent-dock node add` command,
 *   minimalist connected nodes list, and dismissible quickstart strip.
 */
export const MobileNodesPage = memo(function MobileNodesPage({
  onBack,
  onQuickStartNewChat,
  onToast
}: {
  onBack(): void;
  onQuickStartNewChat(): void;
  onToast(text: string): void;
}) {
  const L = useBi();
  const qc = useQueryClient();
  const [testingNodeId, setTestingNodeId] = useState<string | null>(null);
  const [guideDismissed, setGuideDismissed] = useState<boolean>(() => readOnboardingDismissed());

  useNodesStream(true);
  const nodesQuery = useNodesOverview(true);
  const tokensQuery = useQuery({
    queryKey: NODE_ACCESS_TOKENS_QUERY_KEY,
    queryFn: api.nodeAccessTokens,
    staleTime: 15_000
  });
  const hubLinksQuery = useQuery({
    queryKey: NODE_HUB_LINKS_QUERY_KEY,
    queryFn: api.nodeHubLinks,
    staleTime: 10_000
  });

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: NODES_QUERY_KEY });
    void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
    void qc.invalidateQueries({ queryKey: NODES_AGENTS_QUERY_KEY });
    void qc.invalidateQueries({ queryKey: NODE_PAIRINGS_QUERY_KEY });
    void qc.invalidateQueries({ queryKey: NODE_ACCESS_TOKENS_QUERY_KEY });
    void qc.invalidateQueries({ queryKey: NODE_HUB_LINKS_QUERY_KEY });
  };

  const copyWithToast = async (text: string, okMsg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast(okMsg);
    } catch {
      onToast(L('复制失败，请长按文本手动复制', 'Copy failed; select text manually'));
    }
  };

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
        onToast(L(`节点「${result.node.name}」连通正常${ms ? ` (${ms})` : ''}`, `"${result.node.name}" reachable${ms ? ` (${ms})` : ''}`));
      } else {
        onToast(L(`检测失败：${result.error ?? '无法连接'}`, `Probe failed: ${result.error ?? 'unreachable'}`));
      }
    },
    onError: error => {
      setTestingNodeId(null);
      onToast(error instanceof Error ? error.message : String(error));
    }
  });

  const revokeNodeMutation = useMutation({
    mutationFn: (nodeId: string) => api.revokeNode(nodeId),
    onSuccess: ({ node }) => {
      invalidateAll();
      onToast(L(`已吊销节点「${node.name}」`, `Revoked "${node.name}"`));
    },
    onError: error => onToast(error instanceof Error ? error.message : String(error))
  });

  const removeNodeMutation = useMutation({
    mutationFn: (nodeId: string) => api.removeNode(nodeId),
    onSuccess: () => {
      invalidateAll();
      onToast(L('已移除节点', 'Node removed'));
    },
    onError: error => onToast(error instanceof Error ? error.message : String(error))
  });

  const toggleBidirectionalMutation = useMutation({
    mutationFn: ({ nodeId, bidirectional }: { nodeId: string; bidirectional: boolean }) =>
      api.updateNode(nodeId, { bidirectional }),
    onSuccess: ({ node }) => {
      invalidateAll();
      onToast(
        node.bidirectional
          ? L(`已开启「${node.name}」双向互通`, `Bidirectional enabled for "${node.name}"`)
          : L(`已关闭「${node.name}」双向互通`, `Bidirectional disabled for "${node.name}"`)
      );
    },
    onError: error => onToast(error instanceof Error ? error.message : String(error))
  });

  const revokeTokenMutation = useMutation({
    mutationFn: (id: string) => api.revokeNodeAccessToken(id),
    onSuccess: () => {
      invalidateAll();
      onToast(L('已吊销密钥并清理入站连接', 'Token revoked and inbound peer cleared'));
    },
    onError: error => onToast(error instanceof Error ? error.message : String(error))
  });

  const leaveHubMutation = useMutation({
    mutationFn: (target: string) => api.leaveNodeHub({ target }),
    onSuccess: () => {
      invalidateAll();
      onToast(L('已退出远端 Hub 隧道', 'Left remote Hub'));
    },
    onError: error => onToast(error instanceof Error ? error.message : String(error))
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
  const accessTokens = tokensQuery.data?.tokens ?? [];
  const activeTokens = accessTokens.filter(t => !t.revokedAt);

  const statusText = (status: NodeStatus) => (
    status === 'online'
      ? L('在线', 'Online')
      : status === 'connecting'
        ? L('连接中', 'Connecting')
        : status === 'revoked'
          ? L('已吊销', 'Revoked')
          : L('离线', 'Offline')
  );

  // ---- Singleton Sheet 1: 远端节点操作表 ----
  const openNodeActionSheet = (node: NodeDescriptor) => {
    const NodeActionBody = () => {
      const [confirmKind, setConfirmKind] = useState<'revoke' | 'remove' | 'leave' | null>(null);
      const [biChecked, setBiChecked] = useState(Boolean(node.bidirectional));
      const isProjectedHub = Boolean(node.hubLinkId);
      const isHubTunnelSpoke = node.transport === 'tunnel' && !isProjectedHub;
      return (
        <div className="divide-y divide-zinc-200/70 pb-2">
          <div className="pb-3 text-[13px] text-zinc-500">
            <div>
              {isProjectedHub
                ? L('双向隧道 Hub', 'Bidirectional Hub Tunnel')
                : node.transport === 'tunnel'
                  ? L('反向穿透隧道', 'Reverse Tunnel')
                  : L('直连服务器', 'Direct Server')}
              {node.status === 'online' && formatNodeLatency(node.latencyMs) ? ` · ${formatNodeLatency(node.latencyMs)}` : ''}
              {formatPlatformLabel(node.capabilities?.platform) ? ` · ${formatPlatformLabel(node.capabilities?.platform)}` : ''}
            </div>
            {node.url && <div className="mt-1 break-all font-mono text-[12px] text-zinc-400">{node.url}</div>}
            {node.lastError && node.status !== 'online' && (
              <div className="ui-attn-text mt-1 text-[12.5px]">{node.lastError}</div>
            )}
          </div>

          {isHubTunnelSpoke && node.status !== 'revoked' && (
            <div className="flex min-h-[60px] items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="text-[15px] font-medium text-zinc-900">{L('允许双向互通', 'Allow Bidirectional')}</div>
                <div className="mt-0.5 text-[12.5px] leading-[1.4] text-zinc-500">
                  {L('复用同一条 WSS 隧道允许对端反向查看并向本机派活', 'Allow peer to query and dispatch back over this WSS tunnel')}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={biChecked}
                aria-label={L('切换双向互通授权', 'Toggle bidirectional access')}
                data-testid="mobile-node-bidirectional-switch"
                onClick={() => {
                  const next = !biChecked;
                  setBiChecked(next);
                  toggleBidirectionalMutation.mutate({ nodeId: node.id, bidirectional: next });
                }}
                className="ui-phone-switch"
              />
            </div>
          )}

          <button
            type="button"
            disabled={node.status === 'revoked'}
            onClick={() => {
              useMobileSheetStore.getState().closeSheet();
              testNodeMutation.mutate(node.id);
            }}
            className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100 disabled:opacity-40"
          >
            <Activity size={18} className="text-zinc-500"/>
            <span>{node.status === 'online' ? L('测速探活', 'Test latency') : L('重连并测速', 'Reconnect & test')}</span>
          </button>

          {node.url && (
            <button
              type="button"
              onClick={() => {
                useMobileSheetStore.getState().closeSheet();
                void copyWithToast(node.url!, L('已复制节点地址', 'Node URL copied'));
              }}
              className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
            >
              <Copy size={18} className="text-zinc-500"/>
              <span>{L('复制节点地址', 'Copy node URL')}</span>
            </button>
          )}

          {isProjectedHub ? (
            <button
              type="button"
              onClick={() => {
                if (confirmKind === 'leave') {
                  useMobileSheetStore.getState().closeSheet();
                  leaveHubMutation.mutate(node.hubLinkId!);
                } else {
                  setConfirmKind('leave');
                }
              }}
              className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-red-600 active:bg-red-50 dark:text-red-400"
            >
              <Unlink size={18}/>
              <span>{confirmKind === 'leave' ? L('再次点击确认退出隧道', 'Tap again to leave Hub') : L('退出 Hub 隧道', 'Leave Hub Tunnel')}</span>
            </button>
          ) : (
            <>
              {node.status !== 'revoked' && (
                <button
                  type="button"
                  onClick={() => {
                    if (confirmKind === 'revoke') {
                      useMobileSheetStore.getState().closeSheet();
                      revokeNodeMutation.mutate(node.id);
                    } else {
                      setConfirmKind('revoke');
                    }
                  }}
                  className={`flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] active:bg-zinc-100 ${
                    confirmKind === 'revoke' ? 'ui-attn-text font-semibold' : 'text-zinc-800'
                  }`}
                >
                  <Ban size={18}/>
                  <span>{confirmKind === 'revoke' ? L('再次点击确认吊销', 'Tap again to confirm revoke') : L('吊销节点凭证', 'Revoke node')}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  if (confirmKind === 'remove') {
                    useMobileSheetStore.getState().closeSheet();
                    removeNodeMutation.mutate(node.id);
                  } else {
                    setConfirmKind('remove');
                  }
                }}
                className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-red-600 active:bg-red-50 dark:text-red-400"
              >
                <Trash2 size={18}/>
                <span>{confirmKind === 'remove' ? L('再次点击确认移除', 'Tap again to confirm remove') : L('移除节点', 'Remove node')}</span>
              </button>
            </>
          )}
        </div>
      );
    };

    useMobileSheetStore.getState().openSheet({
      id: `node-actions-${node.id}`,
      title: node.name,
      testId: 'mobile-node-action-sheet',
      content: <NodeActionBody/>
    });
  };

  // ---- Singleton Sheet 2: 场景 1 —— 同局域网 / 公网直连 ----
  const openDirectSheet = () => {
    const DirectSheetBody = () => {
      const [url, setUrl] = useState('');
      const [token, setToken] = useState('');
      const [name, setName] = useState('');
      const [mutual, setMutual] = useState(false);
      const [selfUrl, setSelfUrl] = useState('');
      const [showToken, setShowToken] = useState(false);
      const [err, setErr] = useState<string | null>(null);
      const [submitting, setSubmitting] = useState(false);
      const loopback = isLoopbackNodeUrl(url);

      const submit = async () => {
        if (!url.trim() || !token.trim() || submitting) return;
        setSubmitting(true);
        setErr(null);
        try {
          const { node, mutual: mutualRes } = await api.addDirectNode({
            url: url.trim(),
            token: token.trim(),
            ...(name.trim() ? { name: name.trim() } : {}),
            ...(mutual ? { mutual: true } : {}),
            ...(mutual && selfUrl.trim() ? { selfUrl: selfUrl.trim() } : {})
          });
          invalidateAll();
          useMobileSheetStore.getState().closeSheet();
          if (mutualRes?.requested) {
            onToast(
              mutualRes.registered
                ? L(`已双向接入「${node.name}」`, `Added mutual node "${node.name}"`)
                : L(`已添加「${node.name}」（反向注册失败）`, `Added "${node.name}" (reverse failed)`)
            );
          } else {
            onToast(L(`已接入直连节点「${node.name}」`, `Added "${node.name}"`));
          }
        } catch (error) {
          setErr(error instanceof Error ? error.message : String(error));
        } finally {
          setSubmitting(false);
        }
      };

      return (
        <div data-testid="mobile-nodes-direct-body" className="space-y-3.5 pb-3">
          <p className="text-[13.5px] leading-[1.5] text-zinc-500">
            {L(
              '在目标机运行 agent-dock node token create 获取 adn_* 密钥，填入地址与密钥即可直连。',
              'Run agent-dock node token create on the target machine, then enter its URL and adn_* token.'
            )}
          </p>
          {err && (
            <div className="rounded-xl border border-red-200 bg-red-50/70 px-3 py-2 text-[13px] text-red-700">{err}</div>
          )}
          <label className="block space-y-1">
            <span className="text-[12.5px] font-medium text-zinc-600">{L('目标机器地址', 'Server URL')}</span>
            <input
              type="url"
              data-testid="mobile-nodes-direct-url"
              value={url}
              onChange={e => setUrl(e.target.value)}
              placeholder="http://192.168.1.111:4310"
              spellCheck={false}
              className="h-11 w-full rounded-xl border border-zinc-200 bg-canvas px-3 font-mono text-[16px] text-zinc-900 outline-none focus:border-zinc-400"
            />
          </label>
          {loopback && (
            <div className="ui-attn-soft ui-attn-text flex items-start gap-1.5 rounded-xl px-3 py-2 text-[12.5px]">
              <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
              <span>{L('localhost 指向当前设备自身，请改填另一台设备的局域网 IP 或公网地址。', 'localhost points to this device. Enter the remote LAN IP or public URL.')}</span>
            </div>
          )}
          <label className="block space-y-1">
            <span className="text-[12.5px] font-medium text-zinc-600">{L('目标机直连密钥（adn_*）', 'Access Token (adn_*)')}</span>
            <div className="relative flex items-center">
              <input
                type={showToken ? 'text' : 'password'}
                data-testid="mobile-nodes-direct-token"
                value={token}
                onChange={e => setToken(e.target.value)}
                placeholder="adn_..."
                spellCheck={false}
                className="h-11 w-full rounded-xl border border-zinc-200 bg-canvas pl-3 pr-10 font-mono text-[16px] text-zinc-900 outline-none focus:border-zinc-400"
              />
              <button
                type="button"
                onClick={() => setShowToken(v => !v)}
                aria-label={showToken ? L('隐藏密钥', 'Hide token') : L('显示密钥', 'Show token')}
                className="absolute right-1.5 grid h-8 w-8 place-items-center rounded-lg text-zinc-400"
              >
                {showToken ? <EyeOff size={16}/> : <Eye size={16}/>}
              </button>
            </div>
          </label>
          <label className="block space-y-1">
            <span className="text-[12.5px] font-medium text-zinc-600">{L('节点名称（可选）', 'Display Name (optional)')}</span>
            <input
              type="text"
              data-testid="mobile-nodes-direct-name"
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder={L('例如 nas-q4 / sg-vps', 'e.g. nas-q4')}
              className="h-11 w-full rounded-xl border border-zinc-200 bg-canvas px-3 text-[16px] text-zinc-900 outline-none focus:border-zinc-400"
            />
          </label>
          <div className="space-y-2.5 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-medium text-zinc-900">{L('同时开启双向直连', 'Enable Mutual Direct')}</div>
                <div className="mt-0.5 text-[12px] leading-[1.4] text-zinc-500">
                  {L('自动签发密钥并反向注册本机，一次操作双向互通', 'Mints a token and registers this host back on the peer')}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={mutual}
                aria-label={L('同时开启双向直连', 'Enable Mutual Direct')}
                data-testid="mobile-nodes-direct-mutual-switch"
                onClick={() => setMutual(v => !v)}
                className="ui-phone-switch"
              />
            </div>
            {mutual && (
              <input
                type="url"
                data-testid="mobile-nodes-direct-self-url"
                value={selfUrl}
                onChange={e => setSelfUrl(e.target.value)}
                placeholder={self?.recommendedDirectUrl || L('本机可达地址（可选）', 'This host URL (optional)')}
                spellCheck={false}
                className="h-11 w-full rounded-xl border border-zinc-200 bg-canvas px-3 font-mono text-[16px] text-zinc-900 outline-none focus:border-zinc-400"
              />
            )}
          </div>
          <button
            type="button"
            data-testid="mobile-nodes-direct-submit"
            disabled={submitting || !url.trim() || !token.trim()}
            onClick={() => void submit()}
            className="flex h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-accent text-[15px] font-semibold text-accent-fg active:opacity-85 disabled:opacity-45"
          >
            {submitting ? <Spinner size={15}/> : <Plus size={16}/>}
            <span>{L('测试并添加节点', 'Test & Add Node')}</span>
          </button>
        </div>
      );
    };

    useMobileSheetStore.getState().openSheet({
      id: 'mobile-nodes-direct',
      title: L('同局域网 / 公网直连', 'LAN / Public Direct'),
      detent: 'full',
      testId: 'mobile-nodes-wizard-sheet',
      content: <DirectSheetBody/>
    });
  };

  // ---- Singleton Sheet 3: 场景 2 —— 跨网 / 无公网 IP 反向穿透 ----
  const openTunnelSheet = () => {
    const TunnelSheetBody = ({ candidates }: { candidates: NodeLanAddressCandidate[] }) => {
      const [name, setName] = useState('');
      const [hubUrl, setHubUrl] = useState(() => (typeof window !== 'undefined' ? window.location.origin : ''));
      const [bidirectional, setBidirectional] = useState(false);
      const [pairing, setPairing] = useState<NodePairingInfo | null>(null);
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState<string | null>(null);
      const loopback = isLoopbackNodeUrl(hubUrl);

      const generate = async () => {
        if (busy) return;
        setBusy(true);
        setErr(null);
        try {
          const info = await api.createNodePairing({
            ...(name.trim() ? { name: name.trim() } : {}),
            ...(hubUrl.trim() ? { hubUrl: hubUrl.trim() } : {}),
            ...(bidirectional ? { bidirectional: true } : {})
          });
          setPairing(info);
          void qc.invalidateQueries({ queryKey: NODE_PAIRINGS_QUERY_KEY });
        } catch (error) {
          setErr(error instanceof Error ? error.message : String(error));
        } finally {
          setBusy(false);
        }
      };

      return (
        <div data-testid="mobile-nodes-tunnel-body" className="space-y-3.5 pb-3">
          <p className="text-[13.5px] leading-[1.5] text-zinc-500">
            {L(
              '生成一次性配对命令在目标机器运行，出站 WSS 隧道自动重连；跨公网可填入本机 tcf 公网地址。',
              'Generate a one-time pairing command to run on the target machine. Supports tcf public URLs across networks.'
            )}
          </p>
          {err && (
            <div className="rounded-xl border border-red-200 bg-red-50/70 px-3 py-2 text-[13px] text-red-700">{err}</div>
          )}
          <label className="block space-y-1">
            <span className="text-[12.5px] font-medium text-zinc-600">{L('节点名称（可选）', 'Node Name (optional)')}</span>
            <input
              type="text"
              data-testid="mobile-nodes-pair-name"
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder={L('例如 worker-mac', 'e.g. worker-mac')}
              className="h-11 w-full rounded-xl border border-zinc-200 bg-canvas px-3 text-[16px] text-zinc-900 outline-none focus:border-zinc-400"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[12.5px] font-medium text-zinc-600">{L('本机 Hub 访问地址', 'This Hub URL')}</span>
            <input
              type="url"
              data-testid="mobile-nodes-pair-hub-url"
              value={hubUrl}
              onChange={e => setHubUrl(e.target.value)}
              placeholder="http://192.168.1.x:4310"
              spellCheck={false}
              className="h-11 w-full rounded-xl border border-zinc-200 bg-canvas px-3 font-mono text-[16px] text-zinc-900 outline-none focus:border-zinc-400"
            />
          </label>

          {loopback && (
            <div
              data-testid="mobile-nodes-loopback-warning"
              className="ui-attn-soft space-y-2 rounded-xl p-3 text-[12.5px] leading-[1.45]"
            >
              <div className="ui-attn-text flex items-start gap-1.5 font-medium">
                <AlertTriangle size={14} className="mt-0.5 shrink-0"/>
                <span>
                  {L(
                    'localhost 仅本机可达，请点选下方局域网地址一键填入，或改填 tcf 公网地址。',
                    'localhost only works locally. Tap a LAN IP below or paste a tcf public URL.'
                  )}
                </span>
              </div>
              {candidates.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {candidates.map((item, idx) => (
                    <button
                      key={item.address}
                      type="button"
                      data-testid={`mobile-nodes-lan-chip-${idx}`}
                      onClick={() => setHubUrl(item.url)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-full border border-zinc-300 bg-canvas px-3 font-mono text-[12px] font-medium text-zinc-900 active:bg-zinc-100"
                    >
                      <span>{item.url}</span>
                      <span className="font-sans text-[11px] font-normal text-zinc-500">{formatLanCandidateTag(item, L)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-medium text-zinc-900">{L('授权双向互通', 'Authorize Bidirectional')}</div>
              <div className="mt-0.5 text-[12px] leading-[1.4] text-zinc-500">
                {L('允许对端复用同一条 WSS 隧道反向查看并向本机派活', 'Let Spoke view and dispatch back over this WSS tunnel')}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={bidirectional}
              aria-label={L('授权双向互通', 'Authorize Bidirectional')}
              data-testid="mobile-nodes-pair-bidirectional-switch"
              onClick={() => setBidirectional(v => !v)}
              className="ui-phone-switch"
            />
          </div>

          <button
            type="button"
            data-testid="mobile-nodes-generate-pair"
            disabled={busy}
            onClick={() => void generate()}
            className="flex h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-accent text-[15px] font-semibold text-accent-fg active:opacity-85 disabled:opacity-45"
          >
            {busy ? <Spinner size={15}/> : <Link2 size={16}/>}
            <span>{L('生成配对命令', 'Generate Join Command')}</span>
          </button>

          {pairing && (
            <div data-testid="mobile-nodes-pair-result" className="space-y-2 rounded-xl border border-zinc-200 bg-zinc-50 p-3">
              <div className="text-[12.5px] font-medium text-zinc-800">
                {L('一次性配对命令（仅展示一次）：', 'One-time join command (shown once):')}
              </div>
              <pre className="overflow-x-auto rounded-lg border border-zinc-200 bg-canvas px-2.5 py-2 font-mono text-[12px] leading-5 text-zinc-900">
                {pairing.joinCommand}
              </pre>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void copyWithToast(pairing.joinCommand, L('已复制配对命令', 'Join command copied'))}
                  className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent text-[13.5px] font-medium text-accent-fg"
                >
                  <Copy size={14}/>
                  <span>{L('复制命令', 'Copy Command')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void copyWithToast(pairing.pairToken, L('已复制配对码', 'Pair token copied'))}
                  className="flex h-10 items-center justify-center rounded-xl border border-zinc-200 bg-canvas px-3 text-[13.5px] font-medium text-zinc-700"
                >
                  {L('仅复制码', 'Token')}
                </button>
              </div>
            </div>
          )}
        </div>
      );
    };

    useMobileSheetStore.getState().openSheet({
      id: 'mobile-nodes-tunnel',
      title: L('跨网 / 反向穿透', 'Reverse Tunnel'),
      detent: 'full',
      testId: 'mobile-nodes-wizard-sheet',
      content: <TunnelSheetBody candidates={lanCandidates}/>
    });
  };

  // ---- Singleton Sheet 4: 场景 3 —— 让本机被别的机器控制 ----
  const openExposeSelfSheet = () => {
    const ExposeSelfBody = ({ currentSelf, candidates }: { currentSelf?: NodeSelfIdentity; candidates: NodeLanAddressCandidate[] }) => {
      const [mode, setMode] = useState<'token' | 'join'>('token');
      const [label, setLabel] = useState('');
      const [selectedUrl, setSelectedUrl] = useState(currentSelf?.recommendedDirectUrl ?? candidates[0]?.url ?? '');
      const [created, setCreated] = useState<NodeAccessTokenCreated | null>(null);
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState<string | null>(null);

      const [joinHubUrl, setJoinHubUrl] = useState('');
      const [joinToken, setJoinToken] = useState('');
      const [joinName, setJoinName] = useState('');
      const [joinBidirectional, setJoinBidirectional] = useState(false);

      const summary = created ? resolveDirectAddCommand(created, { selectedUrl, self: currentSelf }) : null;

      const issueToken = async () => {
        if (busy) return;
        setBusy(true);
        setErr(null);
        try {
          const res = await api.createNodeAccessToken(label.trim() ? { name: label.trim() } : {});
          setCreated(res);
          setLabel('');
          void qc.invalidateQueries({ queryKey: NODE_ACCESS_TOKENS_QUERY_KEY });
        } catch (error) {
          setErr(error instanceof Error ? error.message : String(error));
        } finally {
          setBusy(false);
        }
      };

      const submitJoin = async () => {
        if (!joinHubUrl.trim() || !joinToken.trim() || busy) return;
        setBusy(true);
        setErr(null);
        try {
          const { link } = await api.joinNodeHub({
            hubUrl: joinHubUrl.trim(),
            pairToken: joinToken.trim(),
            ...(joinName.trim() ? { name: joinName.trim() } : {}),
            ...(joinBidirectional ? { bidirectional: true } : {})
          });
          invalidateAll();
          useMobileSheetStore.getState().closeSheet();
          onToast(
            link.bidirectional
              ? L(`已双向连入 Hub (${link.hubName ?? link.hubUrl})`, `Joined Hub (${link.hubName ?? link.hubUrl}) bidirectionally`)
              : L(`已连入 Hub (${link.hubUrl})`, `Joined Hub (${link.hubUrl})`)
          );
        } catch (error) {
          setErr(error instanceof Error ? error.message : String(error));
        } finally {
          setBusy(false);
        }
      };

      return (
        <div data-testid="mobile-nodes-expose-body" className="space-y-3.5 pb-3">
          <div role="tablist" className="flex h-9 rounded-xl bg-zinc-100 p-0.5">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'token'}
              onClick={() => { setMode('token'); setErr(null); }}
              className={`flex-1 rounded-[9px] text-[13.5px] font-medium transition-colors ${
                mode === 'token' ? 'bg-canvas text-zinc-900 shadow-sm' : 'text-zinc-500'
              }`}
            >
              {L('签发直连密钥', 'Issue Direct Token')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'join'}
              onClick={() => { setMode('join'); setErr(null); }}
              className={`flex-1 rounded-[9px] text-[13.5px] font-medium transition-colors ${
                mode === 'join' ? 'bg-canvas text-zinc-900 shadow-sm' : 'text-zinc-500'
              }`}
            >
              {L('加入远端 Hub', 'Join Remote Hub')}
            </button>
          </div>

          {err && (
            <div className="rounded-xl border border-red-200 bg-red-50/70 px-3 py-2 text-[13px] text-red-700">{err}</div>
          )}

          {mode === 'token' ? (
            <div className="space-y-3">
              {candidates.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {candidates.map(item => (
                    <button
                      key={item.address}
                      type="button"
                      onClick={() => setSelectedUrl(item.url)}
                      className={`inline-flex h-8 items-center gap-1 rounded-full border px-2.5 font-mono text-[12px] ${
                        selectedUrl === item.url
                          ? 'border-accent bg-accent text-accent-fg'
                          : 'border-zinc-200 bg-canvas text-zinc-700'
                      }`}
                    >
                      <span>{item.url}</span>
                    </button>
                  ))}
                </div>
              )}

              <input
                type="text"
                data-testid="mobile-nodes-token-label"
                value={label}
                onChange={e => setLabel(e.target.value)}
                placeholder={L('密钥备注（如 work-mac）', 'Token label (e.g. work-mac)')}
                className="h-11 w-full rounded-xl border border-zinc-200 bg-canvas px-3 text-[16px] text-zinc-900 outline-none focus:border-zinc-400"
              />
              <button
                type="button"
                data-testid="mobile-nodes-issue-token-btn"
                disabled={busy}
                onClick={() => void issueToken()}
                className="flex h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-accent text-[15px] font-semibold text-accent-fg active:opacity-85 disabled:opacity-45"
              >
                {busy ? <Spinner size={15}/> : <KeyRound size={16}/>}
                <span>{L('签发直连密钥', 'Issue Token')}</span>
              </button>

              {created && summary && (
                <div data-testid="mobile-nodes-created-token" className="space-y-2 rounded-xl border border-zinc-200 bg-zinc-50 p-3">
                  <div className="text-[12.5px] font-medium text-zinc-800">
                    {L('在主控机运行以下完整命令（仅展示一次）：', 'Run on controller machine (shown once):')}
                  </div>
                  <pre className="overflow-x-auto rounded-lg border border-zinc-200 bg-canvas px-2.5 py-2 font-mono text-[12px] leading-5 text-zinc-900">
                    {summary.command}
                  </pre>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      data-testid="mobile-nodes-copy-add-cmd"
                      onClick={() => void copyWithToast(summary.command, L('已复制完整命令', 'Full command copied'))}
                      className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent text-[13.5px] font-medium text-accent-fg"
                    >
                      <Copy size={14}/>
                      <span>{L('复制完整命令', 'Copy Command')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void copyWithToast(created.token, L('已复制纯密钥', 'Token copied'))}
                      className="flex h-10 items-center justify-center rounded-xl border border-zinc-200 bg-canvas px-3 text-[13.5px] font-medium text-zinc-700"
                    >
                      {L('仅密钥', 'Token')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <input
                type="url"
                value={joinHubUrl}
                onChange={e => setJoinHubUrl(e.target.value)}
                placeholder={L('远端 Hub 地址（https://...）', 'Remote Hub URL (https://...)')}
                spellCheck={false}
                className="h-11 w-full rounded-xl border border-zinc-200 bg-canvas px-3 font-mono text-[16px] text-zinc-900 outline-none focus:border-zinc-400"
              />
              <input
                type="text"
                value={joinToken}
                onChange={e => setJoinToken(e.target.value)}
                placeholder={L('一次性配对码（adp_...）', 'Pair token (adp_...)')}
                spellCheck={false}
                className="h-11 w-full rounded-xl border border-zinc-200 bg-canvas px-3 font-mono text-[16px] text-zinc-900 outline-none focus:border-zinc-400"
              />
              <input
                type="text"
                value={joinName}
                onChange={e => setJoinName(e.target.value)}
                placeholder={L('本机显示名（可选）', 'Name (optional)')}
                className="h-11 w-full rounded-xl border border-zinc-200 bg-canvas px-3 text-[16px] text-zinc-900 outline-none focus:border-zinc-400"
              />
              <div className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-medium text-zinc-900">{L('严格要求双向互通', 'Require Bidirectional')}</div>
                  <div className="mt-0.5 text-[12px] leading-[1.4] text-zinc-500">
                    {L('Hub 未授权双向时拒绝加入', 'Fail closed if Hub did not authorize bidirectional mode')}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={joinBidirectional}
                  aria-label={L('严格要求双向互通', 'Require Bidirectional')}
                  data-testid="mobile-nodes-join-bidirectional-switch"
                  onClick={() => setJoinBidirectional(v => !v)}
                  className="ui-phone-switch"
                />
              </div>
              <button
                type="button"
                disabled={busy || !joinHubUrl.trim() || !joinToken.trim()}
                onClick={() => void submitJoin()}
                className="flex h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-accent text-[15px] font-semibold text-accent-fg active:opacity-85 disabled:opacity-45"
              >
                {busy ? <Spinner size={15}/> : <Globe size={16}/>}
                <span>{L('连入远端 Hub', 'Join Remote Hub')}</span>
              </button>
            </div>
          )}
        </div>
      );
    };

    useMobileSheetStore.getState().openSheet({
      id: 'mobile-nodes-expose',
      title: L('让本机被控制', 'Expose This Host'),
      detent: 'full',
      testId: 'mobile-nodes-wizard-sheet',
      content: <ExposeSelfBody currentSelf={self} candidates={lanCandidates}/>
    });
  };

  return (
    <div data-testid="mobile-nodes-page" className="flex h-full min-h-0 flex-col bg-canvas text-zinc-900">
      <header className="ui-phone-topbar relative flex shrink-0 items-center border-b border-zinc-200/80 bg-canvas px-1">
        <button
          type="button"
          data-testid="mobile-push-back"
          onClick={onBack}
          className="inline-flex h-11 items-center gap-0.5 rounded-xl px-2 text-[15.5px] font-medium text-zinc-900 active:bg-zinc-100"
        >
          <ChevronLeft size={22}/>
          <span>{L('设置', 'Settings')}</span>
        </button>
        <span className="pointer-events-none absolute inset-x-24 truncate text-center text-[15.5px] font-semibold text-zinc-900">
          {L('节点互联', 'Nodes')}
        </span>
        <button
          type="button"
          data-testid="mobile-nodes-refresh"
          aria-label={L('刷新节点列表', 'Refresh nodes')}
          onClick={() => invalidateAll()}
          className="ml-auto grid h-11 w-11 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
        >
          <RefreshCw size={18} className={nodesQuery.isFetching ? 'animate-spin' : ''}/>
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-12 pt-4">
        {/* 已连接节点 */}
        <div className="flex items-center justify-between text-[13px] text-zinc-400">
          <span>{L('节点清单', 'Connected Nodes')}</span>
          <span data-testid="mobile-nodes-summary-text" className="tabular-nums">
            {remoteNodes.length > 0
              ? L(`远端 ${onlineRemoteCount}/${remoteNodes.length} 在线`, `${onlineRemoteCount}/${remoteNodes.length} online`)
              : connectionSummary.inboundControllerCount > 0
                ? L(
                  `控制端 ${connectionSummary.onlineInboundControllerCount}/${connectionSummary.inboundControllerCount} 在线`,
                  `${connectionSummary.onlineInboundControllerCount}/${connectionSummary.inboundControllerCount} hubs online`
                )
                : L('仅本机', 'Local only')}
          </span>
        </div>

        <div className="mt-1.5 divide-y divide-zinc-200/70 overflow-hidden rounded-2xl bg-zinc-100/80">
          {nodesQuery.isLoading ? (
            <div className="flex items-center gap-2 px-4 py-4 text-[14px] text-zinc-400">
              <Spinner size={14}/>
              <span>{L('加载中…', 'Loading…')}</span>
            </div>
          ) : (
            nodes.map(node => {
              const dotClass = node.isLocal || node.status === 'online'
                ? 'bg-emerald-500'
                : node.status === 'connecting'
                  ? 'ui-attn-dot'
                  : node.status === 'revoked'
                    ? 'bg-red-500'
                    : 'bg-zinc-400';
              const meta = [
                node.isLocal
                  ? L('本机', 'Local')
                  : node.hubLinkId
                    ? L('双向 Hub', 'Bidirectional Hub')
                    : node.transport === 'tunnel'
                      ? (node.bidirectional ? L('双向穿透', '2-way Tunnel') : L('反向穿透', 'Tunnel'))
                      : (node.tags?.includes('mutual') ? L('双向直连', 'Mutual Direct') : L('直连', 'Direct')),
                !node.isLocal && node.status === 'online' ? formatNodeLatency(node.latencyMs) : '',
                formatPlatformLabel(node.capabilities?.platform)
              ].filter(Boolean).join(' · ');

              return (
                <button
                  key={node.id}
                  type="button"
                  disabled={Boolean(node.isLocal)}
                  data-testid={`mobile-node-row-${node.id}`}
                  onClick={() => { if (!node.isLocal) openNodeActionSheet(node); }}
                  className="flex min-h-[60px] w-full items-center gap-3 px-3.5 py-2.5 text-left active:bg-zinc-200/60 disabled:active:bg-transparent"
                >
                  <span className="relative grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-canvas text-zinc-600">
                    {node.bidirectional ? <ArrowLeftRight size={16}/> : <Server size={17}/>}
                    <i aria-hidden="true" className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[rgb(var(--bg))] ${dotClass}`}/>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-[15.5px] font-medium text-zinc-900">{node.name}</span>
                      {!node.isLocal && testingNodeId === node.id && <Spinner size={12}/>}
                    </span>
                    <span className="mt-0.5 block truncate text-[12.5px] tabular-nums text-zinc-500">
                      {meta}
                      {node.isLocal && self?.recommendedDirectUrl ? ` · ${self.recommendedDirectUrl}` : ''}
                    </span>
                  </span>
                  {!node.isLocal && (
                    <span className="flex shrink-0 items-center gap-1 text-[13px] text-zinc-400">
                      <span>{statusText(node.status)}</span>
                      <ChevronRight size={16}/>
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>

        {/* 已连接本机的控制端（Inbound Hubs：Direct 入站 + Tunnel 上游） */}
        {connectionSummary.inboundControllerCount > 0 && (
          <div data-testid="mobile-nodes-inbound-section" className="mt-5">
            <div className="flex items-center justify-between text-[13px] text-zinc-400">
              <span className="inline-flex items-center gap-1">
                <Radio size={12} aria-hidden="true"/>
                <span>{L('已连接本机的控制端', 'Connected Controllers')}</span>
              </span>
              <span className="tabular-nums">
                {L(
                  `${connectionSummary.onlineInboundControllerCount}/${connectionSummary.inboundControllerCount} 在线`,
                  `${connectionSummary.onlineInboundControllerCount}/${connectionSummary.inboundControllerCount} online`
                )}
              </span>
            </div>
            <div className="mt-1.5 divide-y divide-zinc-200/70 overflow-hidden rounded-2xl bg-zinc-100/80">
              {inboundPeers.map(peer => {
                const online = peer.status === 'online';
                const hasReverse = remoteInstanceIds.has(peer.instanceId);
                return (
                  <div
                    key={peer.id}
                    data-testid={`mobile-inbound-peer-${peer.id}`}
                    className="flex min-h-[60px] items-center gap-2.5 px-3.5 py-2.5"
                  >
                    <span className="relative grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-canvas text-zinc-600">
                      <Wifi size={15}/>
                      <i aria-hidden="true" className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[rgb(var(--bg))] ${online ? 'bg-emerald-500' : 'bg-zinc-400'}`}/>
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14.5px] font-medium text-zinc-900">{peer.name}</span>
                      <span className="mt-0.5 block truncate text-[12px] text-zinc-500">
                        {L('Direct 入站', 'Direct')} · {hasReverse ? L('双向', '2-way') : L('仅入站', 'Inbound')} · {formatNodeHeartbeatTime(peer.lastSeenAt, L)}
                      </span>
                      <span className="block truncate font-mono text-[11px] text-zinc-400">
                        {peer.accessTokenName ? `${peer.accessTokenName} · ` : ''}{peer.accessTokenPrefix ?? peer.accessTokenId}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => revokeTokenMutation.mutate(peer.accessTokenId)}
                      className="h-8 shrink-0 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[12.5px] text-red-600 active:bg-red-50 dark:text-red-400"
                    >
                      {L('吊销', 'Revoke')}
                    </button>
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
                return (
                  <div
                    key={link.id}
                    data-testid={`mobile-inbound-hub-${link.id}`}
                    className="flex min-h-[60px] items-center gap-2.5 px-3.5 py-2.5"
                  >
                    <span className="relative grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-canvas text-zinc-600">
                      <Network size={15}/>
                      <i aria-hidden="true" className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[rgb(var(--bg))] ${dotClass}`}/>
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14.5px] font-medium text-zinc-900">
                        {link.hubName || link.hubUrl}
                      </span>
                      <span className="mt-0.5 block truncate text-[12px] text-zinc-500">
                        {L('Tunnel', 'Tunnel')} · {link.bidirectional ? L('双向', '2-way') : L('单向', '1-way')} · {formatNodeHeartbeatTime(link.lastHeartbeatAt ?? link.lastSeenAt, L)}
                      </span>
                      <span className="block truncate font-mono text-[11px] text-zinc-400">{link.hubUrl}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => leaveHubMutation.mutate(link.id)}
                      className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[12.5px] text-zinc-600 active:bg-red-50 active:text-red-700"
                    >
                      <Unlink size={12}/>
                      <span>{L('退出', 'Leave')}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* >=1 远端节点时的快速上手引导 */}
        {remoteNodes.length > 0 && !guideDismissed && (
          <div
            data-testid="mobile-nodes-quickstart"
            className="mt-4 rounded-2xl border border-zinc-200 bg-zinc-50 p-3.5 text-[13px] text-zinc-600"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-zinc-900">
                <Sparkles size={14} className="text-zinc-500"/>
                {L('远端节点已就绪', 'Remote nodes ready')}
              </span>
              <button
                type="button"
                aria-label={L('关闭引导', 'Dismiss guide')}
                onClick={() => {
                  setGuideDismissed(true);
                  writeOnboardingDismissed(true);
                }}
                className="grid h-7 w-7 place-items-center rounded-lg text-zinc-400 active:bg-zinc-200/70"
              >
                <X size={14}/>
              </button>
            </div>
            <p className="mt-1 leading-[1.5]">
              {L('可在「会话」Tab 顶部按节点筛选，或在「新建对话」选择目标运行节点。', 'Filter sessions by node in the Sessions tab, or pick a target node in New Chat.')}
            </p>
            <button
              type="button"
              onClick={onQuickStartNewChat}
              className="mt-2.5 inline-flex h-9 items-center gap-1 rounded-xl bg-accent px-3.5 text-[13.5px] font-medium text-accent-fg active:opacity-85"
            >
              <span>{L('去新建对话选节点', 'New chat & pick node')}</span>
              <ArrowUpRight size={14}/>
            </button>
          </div>
        )}

        {/* 场景化 3 选 1 接入入口 */}
        <div className="mt-6 text-[13px] text-zinc-400">{L('接入新节点 · 选择场景', 'Connect · Choose Scenario')}</div>
        <div className="mt-1.5 divide-y divide-zinc-200/70 overflow-hidden rounded-2xl bg-zinc-100/80">
          <button
            type="button"
            data-testid="mobile-nodes-scenario-direct"
            onClick={openDirectSheet}
            className="flex min-h-[60px] w-full items-center gap-3 px-3.5 py-2.5 text-left active:bg-zinc-200/60"
          >
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-canvas text-zinc-700">
              <Wifi size={17}/>
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-medium text-zinc-900">{L('同局域网 / 公网直连', 'LAN / Public Direct')}</span>
              <span className="mt-0.5 block truncate text-[12.5px] text-zinc-500">{L('Mac 连家里 NAS 或公网 VPS', 'Connect to home NAS or VPS')}</span>
            </span>
            <ChevronRight size={16} className="shrink-0 text-zinc-400"/>
          </button>

          <button
            type="button"
            data-testid="mobile-nodes-scenario-tunnel"
            onClick={openTunnelSheet}
            className="flex min-h-[60px] w-full items-center gap-3 px-3.5 py-2.5 text-left active:bg-zinc-200/60"
          >
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-canvas text-zinc-700">
              <Network size={17}/>
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-medium text-zinc-900">{L('跨网 / 无公网 IP 穿透', 'Cross-Net Reverse Tunnel')}</span>
              <span className="mt-0.5 block truncate text-[12.5px] text-zinc-500">{L('生成一次性配对命令（支持 tcf）', 'Generate one-time join command')}</span>
            </span>
            <ChevronRight size={16} className="shrink-0 text-zinc-400"/>
          </button>

          <button
            type="button"
            data-testid="mobile-nodes-scenario-expose"
            onClick={openExposeSelfSheet}
            className="flex min-h-[60px] w-full items-center gap-3 px-3.5 py-2.5 text-left active:bg-zinc-200/60"
          >
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-canvas text-zinc-700">
              <KeyRound size={17}/>
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-medium text-zinc-900">{L('让本机被别的机器控制', 'Let Others Control This Host')}</span>
              <span className="mt-0.5 block truncate text-[12.5px] text-zinc-500">
                {L(`签发密钥 / 加入 Hub（${activeTokens.length} 密钥 · ${hubLinks.length} 连出）`, `Issue token / Join Hub (${activeTokens.length} tokens · ${hubLinks.length} links)`)}
              </span>
            </span>
            <ChevronRight size={16} className="shrink-0 text-zinc-400"/>
          </button>
        </div>

        {/* 已签发直连密钥（仅脱敏前缀，支持一键吊销） */}
        {activeTokens.length > 0 && (
          <>
            <div className="mt-6 text-[13px] text-zinc-400">
              {L(`有效直连密钥 · ${activeTokens.length}`, `Active Direct Tokens · ${activeTokens.length}`)}
            </div>
            <div className="mt-1.5 divide-y divide-zinc-200/70 overflow-hidden rounded-2xl bg-zinc-100/80">
              {activeTokens.map(tok => (
                <div key={tok.id} className="flex min-h-[48px] items-center gap-2.5 px-3.5 py-2">
                  <span className="min-w-0 flex-1 truncate text-[14px] text-zinc-800">
                    <code className="font-mono text-[12.5px] text-zinc-500">{tok.tokenPrefix}</code>
                    <span className="ml-2 font-medium">{tok.name}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => revokeTokenMutation.mutate(tok.id)}
                    className="h-8 shrink-0 rounded-lg px-2.5 text-[13px] text-red-600 active:bg-red-50 dark:text-red-400"
                  >
                    {L('吊销', 'Revoke')}
                  </button>
                </div>
              ))}
            </div>
          </>
        )}

        {lanCandidates.length > 0 && (
          <div className="mt-6 rounded-2xl bg-zinc-100/60 px-3.5 py-3 text-[12.5px] text-zinc-500">
            <div className="font-medium text-zinc-700">{L('本机局域网候选地址', 'Local Network Addresses')}</div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {lanCandidates.map(item => (
                <button
                  key={item.address}
                  type="button"
                  onClick={() => void copyWithToast(item.url, L(`已复制 ${item.url}`, `Copied ${item.url}`))}
                  className="inline-flex h-7 items-center gap-1 rounded-full border border-zinc-200 bg-canvas px-2.5 font-mono text-[11.5px] text-zinc-800 active:bg-zinc-100"
                >
                  <span>{item.url}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
