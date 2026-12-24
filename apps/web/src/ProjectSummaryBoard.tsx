import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Switch } from 'antd';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Coins,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Layers,
  Link2,
  ListChecks,
  Menu,
  MessageSquare,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  Sparkles,
  Unlink,
  Zap
} from 'lucide-react';
import { formatModelDisplayId, type Locale } from '@agent-dock/agent-dock-shared';
import { api, type Agent, type Session } from './api';
import { AgentIcon } from './AgentIcon';
import { CustomSelect } from './CustomSelect';
import { buildConcreteModelSelectState, buildConcreteReasoningEffortState } from './ModelSelect';
import { useBi, useLocale } from './i18n';
import { agentModelsQueryKey } from './model-cache';
import { isRemoteNodeId, LOCAL_NODE_ID, matchesProjectNode, registerSessionNode } from './nodes/node-routing';
import { InlineFieldError, RequiredMark } from './settings/SettingsPrimitives';
import { focusInvalidField } from './settings/form-validation';

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatCost(usd: number): string {
  if (!usd) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function relativeShortTime(iso?: string | null, locale: Locale = 'zh-CN'): string {
  if (!iso) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (locale === 'en-US') {
    if (diffSec < 60) return 'just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  }
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

export function ProjectSummaryBoard({
  cwd,
  nodeId,
  nodeName,
  nodeOffline = false,
  agents,
  sessions,
  onOpenSession,
  onCreateSession,
  onOpenSidebar,
  onOpenLlmSettings
}: {
  cwd: string;
  nodeId?: string;
  nodeName?: string;
  nodeOffline?: boolean;
  agents: Agent[];
  sessions: Session[];
  onOpenSession(sessionId: string): void;
  onCreateSession(input: { agentId: string; cwd: string; nodeId?: string }): void;
  onOpenSidebar(): void;
  onOpenLlmSettings?: () => void;
}) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const isRemote = isRemoteNodeId(nodeId);
  const effectiveNodeId = isRemote ? nodeId : undefined;
  const nodeScopeKey = effectiveNodeId ?? LOCAL_NODE_ID;
  const displayNodeName = isRemote ? (nodeName || effectiveNodeId) : undefined;
  const writeDisabled = Boolean(isRemote && nodeOffline);

  const boardQuery = useQuery({
    queryKey: ['project-summary', nodeScopeKey, cwd],
    queryFn: () => api.projectSummary(cwd, effectiveNodeId),
    enabled: !writeDisabled,
    refetchInterval: writeDisabled ? false : 30_000,
    retry: isRemote ? false : undefined
  });

  const [editingMeta, setEditingMeta] = useState(false);
  const [descDraft, setDescDraft] = useState('');
  const [defaultAgentDraft, setDefaultAgentDraft] = useState('');
  const [autoSummarizeDraft, setAutoSummarizeDraft] = useState(false);
  const [addingLarkBinding, setAddingLarkBinding] = useState(false);
  const [bindBotAppId, setBindBotAppId] = useState('');
  const [bindChatId, setBindChatId] = useState('');
  const [bindChatType, setBindChatType] = useState<'group' | 'p2p'>('group');
  const [bindAgentId, setBindAgentId] = useState('');
  const [bindError, setBindError] = useState<string | null>(null);

  const larkConfigQueryKey = effectiveNodeId ? (['lark-config', effectiveNodeId] as const) : (['lark-config'] as const);
  const larkConfigQuery = useQuery({
    queryKey: larkConfigQueryKey,
    queryFn: () => api.larkConfigForNode(effectiveNodeId),
    enabled: !writeDisabled,
    staleTime: 60_000,
    retry: isRemote ? false : undefined
  });
  const larkBindingsQuery = useQuery({
    queryKey: ['lark-project-bindings', nodeScopeKey, cwd],
    queryFn: () => api.larkProjectBindings({ cwd }, effectiveNodeId),
    enabled: !writeDisabled,
    retry: isRemote ? false : undefined
  });
  const availableBots = larkConfigQuery.data?.bots ?? [];
  const effectiveBotAppId = bindBotAppId || availableBots[0]?.appId || '';
  const botChatsQuery = useQuery({
    queryKey: ['lark-bot-chats', nodeScopeKey, effectiveBotAppId],
    queryFn: () => api.larkBotChats(effectiveBotAppId, { all: true }, effectiveNodeId),
    enabled: !writeDisabled && addingLarkBinding && Boolean(effectiveBotAppId),
    staleTime: 30_000
  });
  const bindLarkMutation = useMutation({
    mutationFn: () => {
      const selectedChat = botChatsQuery.data?.items.find(item => item.chatId === bindChatId.trim());
      return api.bindLarkProject({
        appId: effectiveBotAppId,
        chatId: bindChatId.trim(),
        chatType: bindChatType,
        ...(selectedChat?.name ? { chatName: selectedChat.name } : {}),
        cwd,
        ...(bindAgentId ? { defaultAgentId: bindAgentId } : {})
      }, effectiveNodeId);
    },
    onSuccess: () => {
      setBindError(null);
      setBindChatId('');
      setBindAgentId('');
      setAddingLarkBinding(false);
      void qc.invalidateQueries({ queryKey: ['lark-project-bindings', nodeScopeKey] });
    },
    onError: error => {
      setBindError(error instanceof Error ? error.message : String(error));
    }
  });
  const unbindLarkMutation = useMutation({
    mutationFn: ({ appId, chatId }: { appId: string; chatId: string }) => api.unbindLarkProject(appId, chatId, effectiveNodeId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['lark-project-bindings', nodeScopeKey] });
    }
  });
  const toggleSyncWebMutation = useMutation({
    mutationFn: (body: { appId: string; chatId: string; syncWebTurns: boolean | null }) =>
      api.updateLarkProjectSyncWebTurns(body, effectiveNodeId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['lark-project-bindings', nodeScopeKey] });
    }
  });
  const [selectedNewAgentId, setSelectedNewAgentId] = useState('');
  const [summaryAgentDraft, setSummaryAgentDraft] = useState('');
  const [summaryModelDraft, setSummaryModelDraft] = useState('');
  const [summaryEffortDraft, setSummaryEffortDraft] = useState('');
  const [summaryConfigNotice, setSummaryConfigNotice] = useState(false);
  const [summaryAgentError, setSummaryAgentError] = useState<string | null>(null);
  const [hydratedProjectId, setHydratedProjectId] = useState('');

  const data = boardQuery.data;
  const savedSummaryPref = data?.summaryPref;
  const activeModelsAgentId = editingMeta ? summaryAgentDraft : (savedSummaryPref?.agentId ?? '');
  const activeModelsModelId = editingMeta ? summaryModelDraft : (savedSummaryPref?.model ?? '');

  const summaryAgentModelsQuery = useQuery({
    queryKey: agentModelsQueryKey(activeModelsAgentId, activeModelsModelId || undefined, undefined, undefined, effectiveNodeId),
    queryFn: () => api.agentModels(activeModelsAgentId, activeModelsModelId || undefined, false, undefined, undefined, effectiveNodeId),
    enabled: !writeDisabled && Boolean(activeModelsAgentId),
    staleTime: 60_000
  });
  const availableModels = summaryAgentModelsQuery.data?.models ?? [];
  const availableEfforts = summaryAgentModelsQuery.data?.reasoningEfforts ?? [];
  const summaryModelState = buildConcreteModelSelectState({
    models: availableModels,
    defaultModel: summaryAgentModelsQuery.data?.defaultModel,
    value: summaryModelDraft,
    showMeta: true,
    includeCustomEntry: false,
    locale
  });
  const summaryEffortState = buildConcreteReasoningEffortState({
    efforts: availableEfforts,
    defaultEffort: summaryAgentModelsQuery.data?.defaultReasoningEffort,
    value: summaryEffortDraft,
    locale
  });

  const projectSessions = sessions
    .filter(session => session.cwd === cwd && !session.archivedAt && matchesProjectNode(session, effectiveNodeId))
    .sort((a, b) => (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt));

  const openBoardSession = (sessionId: string) => {
    if (effectiveNodeId) {
      registerSessionNode(sessionId, {
        nodeId: effectiveNodeId,
        nodeName: displayNodeName || effectiveNodeId,
        nodeStatus: nodeOffline ? 'offline' : 'online',
        stale: Boolean(nodeOffline)
      });
    }
    onOpenSession(sessionId);
  };

  useEffect(() => {
    if (!data) return;
    const scopeProjectKey = `${nodeScopeKey}\0${data.project.id}`;
    setDescDraft(data.project.description ?? '');
    setDefaultAgentDraft(data.project.defaultAgentId ?? '');
    setAutoSummarizeDraft(data.project.autoSummarize === true);
    if (hydratedProjectId !== scopeProjectKey) {
      const fallbackNewAgent = (data.project.defaultAgentId && agents.some(a => a.id === data.project.defaultAgentId) ? data.project.defaultAgentId : undefined)
        || agents.find(a => a.id === 'claude')?.id
        || agents.find(a => a.id === 'codex')?.id
        || agents[0]?.id
        || '';
      setSelectedNewAgentId(fallbackNewAgent);
      setSummaryAgentDraft(data.summaryPref?.agentId ?? '');
      setSummaryModelDraft(data.summaryPref?.model ?? '');
      setSummaryEffortDraft(data.summaryPref?.reasoningEffort ?? '');
      setSummaryConfigNotice(false);
      setHydratedProjectId(scopeProjectKey);
    }
  }, [nodeScopeKey, data?.project.id, data?.project.description, data?.project.defaultAgentId, data?.project.autoSummarize, data?.summaryPref?.agentId, data?.summaryPref?.model, data?.summaryPref?.reasoningEffort, agents, hydratedProjectId]);

  const refreshMutation = useMutation({
    mutationFn: (opts?: { mode?: 'auto' | 'llm' | 'acp' | 'heuristic'; agentId?: string; model?: string; reasoningEffort?: string }) => {
      const targetAgent = opts?.agentId ?? savedSummaryPref?.agentId;
      const targetModel = opts?.model !== undefined ? opts.model : savedSummaryPref?.model;
      const targetEffort = opts?.reasoningEffort !== undefined ? opts.reasoningEffort : savedSummaryPref?.reasoningEffort;
      return api.refreshProjectSummary(cwd, {
        force: true,
        mode: opts?.mode ?? 'auto',
        ...(targetAgent ? { agentId: targetAgent } : {}),
        ...(targetModel ? { model: targetModel } : {}),
        ...(targetEffort ? { reasoningEffort: targetEffort } : {})
      }, effectiveNodeId);
    },
    onSuccess: updated => {
      qc.setQueryData(['project-summary', nodeScopeKey, cwd], updated);
      if (effectiveNodeId) {
        void qc.invalidateQueries({ queryKey: ['node-projects', effectiveNodeId] });
      } else {
        void qc.invalidateQueries({ queryKey: ['projects'] });
      }
    }
  });

  const updateSettingsMutation = useMutation({
    mutationFn: async (input: {
      description?: string | null;
      defaultAgentId?: string | null;
      autoSummarize?: boolean;
      summaryAgentId: string;
      summaryModel: string;
      summaryEffort: string;
      runSummaryAfter?: boolean;
    }) => {
      await api.updateProjectMeta(cwd, {
        description: input.description,
        defaultAgentId: input.defaultAgentId,
        autoSummarize: input.autoSummarize
      }, effectiveNodeId);
      await api.saveProjectSummaryPref({
        cwd,
        agentId: input.summaryAgentId || '',
        model: input.summaryModel || '',
        reasoningEffort: input.summaryEffort || '',
        scope: 'project'
      }, effectiveNodeId);
      return input;
    },
    onSuccess: async input => {
      setSummaryConfigNotice(false);
      setEditingMeta(false);
      await qc.invalidateQueries({ queryKey: ['project-summary', nodeScopeKey, cwd] });
      if (effectiveNodeId) {
        void qc.invalidateQueries({ queryKey: ['node-projects', effectiveNodeId] });
      } else {
        void qc.invalidateQueries({ queryKey: ['projects'] });
      }
      if (input.runSummaryAfter && (input.summaryAgentId || data?.llmConfigured)) {
        refreshMutation.mutate({
          mode: 'auto',
          agentId: input.summaryAgentId || undefined,
          model: input.summaryModel || undefined,
          reasoningEffort: input.summaryEffort || undefined
        });
      }
    }
  });

  const agentName = (id?: string) => (id ? (agents.find(a => a.id === id)?.name ?? id) : 'Agent');

  if (writeDisabled && !data) {
    return (
      <div data-testid="project-summary-board" className="flex flex-1 flex-col items-center justify-center gap-3 bg-canvas p-6 text-center">
        <AlertTriangle size={24} className="text-amber-500"/>
        <div className="text-[14px] font-medium text-zinc-800">
          {L(`远端节点「${displayNodeName}」当前离线`, `Remote node "${displayNodeName}" is offline`)}
        </div>
        <div className="max-w-md text-[12px] text-zinc-500">
          {L('节点恢复在线后即可读取并操作该项目总结看板。', 'The Project Summary Board will be available once this remote node is back online.')}
        </div>
        <div className="font-mono text-[11px] text-zinc-400">{cwd}</div>
      </div>
    );
  }

  if (boardQuery.isLoading) {
    return (
      <div className="flex flex-1 flex-col bg-canvas p-6">
        <div className="mx-auto w-full max-w-5xl space-y-4">
          <div className="h-10 w-64 ui-skeleton rounded-lg bg-zinc-200/70"/>
          <div className="h-24 w-full ui-skeleton rounded-xl bg-zinc-200/60"/>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {[0, 1, 2, 3].map(idx => <div key={idx} className="h-20 ui-skeleton rounded-xl bg-zinc-200/50"/>)}
          </div>
        </div>
      </div>
    );
  }

  if (boardQuery.isError || !data) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-canvas p-6 text-center">
        <AlertTriangle size={24} className="text-amber-500"/>
        <div className="text-[14px] font-medium text-zinc-800">{L('加载项目总结看板失败', 'Failed to load project summary board')}</div>
        <div className="max-w-md text-[12px] text-zinc-500">{boardQuery.error instanceof Error ? boardQuery.error.message : cwd}</div>
        <button type="button" onClick={() => void boardQuery.refetch()} className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white hover:bg-zinc-800">{L('重试', 'Retry')}</button>
      </div>
    );
  }

  const { project, summary, repoPulse, stats, usage, liveAlerts, llmConfigured } = data;
  const payload = summary.summary;
  const hasSummaryModelConfigured = Boolean(savedSummaryPref?.agentId || llmConfigured);
  const configuredSummaryModelLabel = (() => {
    if (savedSummaryPref?.agentId) {
      const matchedModel = availableModels.find(m => m.id === savedSummaryPref.model);
      const matchedEffort = availableEfforts.find(e => e.id === savedSummaryPref.reasoningEffort);
      const modelPart = matchedModel?.name || (savedSummaryPref.model ? formatModelDisplayId(savedSummaryPref.model) : '') || agentName(savedSummaryPref.agentId);
      const effortPart = matchedEffort?.name || savedSummaryPref.reasoningEffort;
      return effortPart ? `${modelPart} · ${effortPart}` : modelPart;
    }
    if (llmConfigured) return L('独立 LLM', 'LLM Endpoint');
    return '';
  })();
  const handleManualSummarizeClick = () => {
    if (!hasSummaryModelConfigured) {
      setSummaryAgentDraft(savedSummaryPref?.agentId || selectedNewAgentId || agents[0]?.id || '');
      setSummaryModelDraft(savedSummaryPref?.model ?? '');
      setSummaryEffortDraft(savedSummaryPref?.reasoningEffort ?? '');
      setSummaryConfigNotice(true);
      setEditingMeta(true);
      return;
    }
    refreshMutation.mutate({ mode: 'auto' });
  };
  const openProjectSettings = () => {
    if (!editingMeta) {
      setSummaryAgentDraft(savedSummaryPref?.agentId ?? '');
      setSummaryModelDraft(savedSummaryPref?.model ?? '');
      setSummaryEffortDraft(savedSummaryPref?.reasoningEffort ?? '');
      setSummaryConfigNotice(false);
    }
    setEditingMeta(prev => !prev);
  };
  const sourceLabel = summary.source === 'llm'
    ? `LLM${summary.modelUsed ? ` · ${summary.modelUsed}` : ''}`
    : summary.source === 'acp'
      ? `ACP${summary.modelUsed ? ` · ${summary.modelUsed}` : ''}`
      : L('实时聚合', 'Live Synthesis');

  return (
    <div data-testid="project-summary-board" className="flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
      {/* 顶部栏 */}
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-zinc-200/80 bg-white/80 px-4 py-3 backdrop-blur-sm">
        <button type="button" onClick={onOpenSidebar} aria-label={L('打开侧边栏', 'Open sidebar')} className="grid h-8 w-8 place-items-center rounded-lg text-zinc-600 hover:bg-zinc-100 md:hidden">
          <Menu size={16}/>
        </button>
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-zinc-900 text-white shadow-sm">
            <FolderGit2 size={17}/>
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-[16px] font-semibold text-zinc-900">{project.name}</h1>
              {isRemote && displayNodeName && (
                <span
                  data-testid="project-board-node-badge"
                  data-node-id={effectiveNodeId}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                    nodeOffline
                      ? 'border-amber-200 bg-amber-50 text-amber-700'
                      : 'border-sky-200/80 bg-sky-50 text-sky-700'
                  }`}
                >
                  <Server size={10} className="shrink-0"/>
                  <span className="max-w-[140px] truncate">{displayNodeName}</span>
                  {nodeOffline && <span>· {L('离线', 'Offline')}</span>}
                </span>
              )}
              {payload.stage && (
                <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-medium text-zinc-700">{payload.stage}</span>
              )}
              {repoPulse.isGitRepo && repoPulse.branch && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-700">
                  <GitBranch size={11}/>{repoPulse.branch}
                  {repoPulse.dirtyCount > 0 && <span className="text-amber-600">· {repoPulse.dirtyCount}M</span>}
                </span>
              )}
              <button
                type="button"
                onClick={() => {
                  setSummaryAgentDraft(savedSummaryPref?.agentId ?? '');
                  setSummaryModelDraft(savedSummaryPref?.model ?? '');
                  setSummaryEffortDraft(savedSummaryPref?.reasoningEffort ?? '');
                  setSummaryConfigNotice(false);
                  setEditingMeta(true);
                }}
                title={L('点击修改项目总结模型与档位', 'Click to configure summary model and reasoning effort')}
                className="rounded-full bg-zinc-100/80 px-2 py-0.5 text-[11px] text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-700"
              >
                {configuredSummaryModelLabel
                  ? L(`总结：${configuredSummaryModelLabel}`, `Summary: ${configuredSummaryModelLabel}`)
                  : L('总结模型未配置', 'Summary model unset')}
              </button>
              {!project.exists && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">
                  <AlertTriangle size={11}/>{L('目录不可用', 'Missing path')}
                </span>
              )}
            </div>
            <div className="truncate font-mono text-[11px] text-zinc-500">{project.cwd}</div>
          </div>
        </div>

        {/* 右侧操作：切换 Agent 新建会话 + 立即总结 + 项目配置 */}
        <div className="flex flex-wrap items-center gap-2">
          {agents.length > 0 && (
            <div className="flex items-center overflow-hidden rounded-lg border border-zinc-200 bg-white">
              <CustomSelect
                value={selectedNewAgentId}
                onChange={setSelectedNewAgentId}
                disabled={writeDisabled}
                ariaLabel={L('选择新建会话 Agent', 'Select agent for new session')}
                options={agents.map(agent => ({ value: agent.id, label: agent.name }))}
                popupMinWidth={168}
                className="h-8 min-w-[110px] max-w-[180px] rounded-none border-0 bg-transparent px-2 text-[12px] text-zinc-700 hover:bg-zinc-50"
              />
              <button
                type="button"
                disabled={writeDisabled || !selectedNewAgentId}
                onClick={() => selectedNewAgentId && onCreateSession({ agentId: selectedNewAgentId, cwd: project.cwd, ...(effectiveNodeId ? { nodeId: effectiveNodeId } : {}) })}
                className="flex h-8 items-center gap-1 border-l border-zinc-200 bg-zinc-900 px-2.5 text-[12px] font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
              >
                <Plus size={13}/>{L('新建会话', 'New Session')}
              </button>
            </div>
          )}

          <button
            type="button"
            disabled={writeDisabled || refreshMutation.isPending}
            onClick={handleManualSummarizeClick}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-60"
          >
            <RefreshCw size={12} className={refreshMutation.isPending ? 'animate-spin' : ''}/>
            {refreshMutation.isPending ? L('总结提炼中…', 'Summarizing…') : L('立即总结', 'Refresh Summary')}
          </button>

          <button
            type="button"
            disabled={writeDisabled}
            onClick={openProjectSettings}
            className="h-8 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] text-zinc-600 hover:bg-zinc-50 disabled:opacity-50"
          >
            {L('项目配置', 'Settings')}
          </button>
        </div>
      </header>

      {writeDisabled && (
        <div data-testid="project-board-offline-banner" className="flex shrink-0 items-center gap-2 border-b border-amber-200/80 bg-amber-50 px-4 py-2 text-[12px] text-amber-800">
          <AlertTriangle size={14} className="shrink-0"/>
          <span>{L(`远端节点「${displayNodeName}」当前离线，当前仅展示缓存摘要，写操作已禁用。`, `Remote node "${displayNodeName}" is offline. Showing cached summary; write actions are disabled.`)}</span>
        </div>
      )}

      {/* 内容滚动区 */}
      <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6">
        <div className="mx-auto max-w-5xl space-y-5">
          {/* 项目配置折叠编辑区 */}
          {editingMeta && (
            <section className="rounded-xl border border-zinc-200 bg-white p-4 shadow-xs">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-[13px] font-semibold text-zinc-900">{L('项目设置与总结模型配置', 'Project Settings & Summary Model')}</h2>
                <button
                  type="button"
                  onClick={() => {
                    setSummaryConfigNotice(false);
                    setEditingMeta(false);
                  }}
                  className="text-[12px] text-zinc-400 hover:text-zinc-700"
                >
                  {L('收起', 'Close')}
                </button>
              </div>
              {summaryConfigNotice && (
                <div className="mb-3 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
                  <AlertTriangle size={14} className="shrink-0"/>
                  <span>{L('尚未绑定项目总结模型，请先在下方选择用于总结的 Agent、模型与思考强度，点击「保存并立即总结」即可开始。', 'Please bind a summary agent, model, and reasoning effort below before running summary.')}</span>
                </div>
              )}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] font-medium text-zinc-600">{L('项目简介 / 目标（会作为上下文注入自动总结）', 'Project Description / Goals')}</label>
                  <textarea
                    rows={2}
                    value={descDraft}
                    onChange={event => setDescDraft(event.target.value)}
                    placeholder={L('说明该项目核心目标、约束或当前里程碑…', 'Describe goals, architecture notes, or current milestone…')}
                    className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-[12px] text-zinc-800 outline-none focus:border-zinc-400"
                  />
                </div>
                <div>
                  <span className="mb-1 block text-[11px] font-medium text-zinc-600">{L('默认会话 Agent（不限制使用其他 Agent）', 'Default Session Agent')}</span>
                  <CustomSelect
                    ariaLabel={L('默认会话 Agent', 'Default Session Agent')}
                    value={defaultAgentDraft}
                    onChange={setDefaultAgentDraft}
                    options={[
                      { value: '', label: L('不固定', 'None') },
                      ...agents.map(agent => ({ value: agent.id, label: agent.name }))
                    ]}
                    className="h-9 w-full text-[12px] text-zinc-800"
                  />
                </div>
                <div className="flex items-end">
                  <div className="flex h-9 items-center gap-2 text-[12px] text-zinc-700">
                    <Switch
                      size="small"
                      checked={autoSummarizeDraft}
                      disabled={writeDisabled}
                      onChange={setAutoSummarizeDraft}
                      aria-label={L('任务完成后自动防抖刷新总结看板', 'Auto-refresh summary after tasks complete')}
                      className="shrink-0"
                    />
                    <span>{L('任务完成后自动防抖刷新总结看板', 'Auto-refresh summary after tasks complete')}</span>
                  </div>
                </div>

                {/* 总结模型与思考强度收敛配置 */}
                <div className="sm:col-span-2 rounded-lg border border-zinc-200/80 bg-zinc-50/70 p-3">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-zinc-800">{L('项目总结模型与思考强度', 'Project Summary Model & Effort')}</span>
                    <span className="text-[11px] text-zinc-500">
                      {L('仅在你点击「立即总结」或飞书刷新总结时调用，后台不会自动消耗本地额度', 'Used only on manual summary refresh; never invoked automatically in background')}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div data-validation-field="project-summary-agent">
                      <span className="mb-1 block text-[11px] font-medium text-zinc-600">
                        {L('总结 Agent', 'Summary Agent')}
                        {summaryConfigNotice && !llmConfigured && <RequiredMark/>}
                      </span>
                      <CustomSelect
                        ariaLabel={L('总结 Agent', 'Summary Agent')}
                        value={summaryAgentDraft}
                        onChange={val => {
                          setSummaryAgentDraft(val);
                          setSummaryModelDraft('');
                          setSummaryEffortDraft('');
                          if (summaryAgentError) setSummaryAgentError(null);
                        }}
                        options={[
                          { value: '', label: L('未配置', 'Not configured') },
                          ...agents.map(agent => ({ value: agent.id, label: agent.name }))
                        ]}
                        className={`h-9 w-full text-[12px] text-zinc-800 ${summaryAgentError ? 'border-red-400 ring-1 ring-red-400/40' : ''}`}
                      />
                      <InlineFieldError message={summaryAgentError ?? undefined}/>
                    </div>
                    <div>
                      <span className="mb-1 block text-[11px] font-medium text-zinc-600">{L('总结模型', 'Summary Model')}</span>
                      <CustomSelect
                        ariaLabel={L('总结模型', 'Summary Model')}
                        searchable={summaryModelState.options.length > 6}
                        value={summaryModelState.displayValue}
                        disabled={!summaryAgentDraft || summaryModelState.options.length === 0}
                        placeholder={L('选择模型', 'Select model')}
                        onChange={val => {
                          setSummaryModelDraft(val);
                          setSummaryEffortDraft('');
                        }}
                        options={summaryModelState.options.map(opt => ({
                          value: opt.value,
                          label: opt.label,
                          badge: opt.badge,
                          sublabel: opt.meta,
                          keywords: opt.value
                        }))}
                        className="h-9 w-full text-[12px] text-zinc-800"
                      />
                    </div>
                    <div>
                      <span className="mb-1 block text-[11px] font-medium text-zinc-600">{L('思考强度 / 档位', 'Reasoning Effort')}</span>
                      <CustomSelect
                        ariaLabel={L('思考强度 / 档位', 'Reasoning Effort')}
                        value={summaryEffortState.displayValue}
                        disabled={!summaryAgentDraft || summaryEffortState.options.length === 0}
                        placeholder={L('选择思考强度', 'Select effort')}
                        onChange={setSummaryEffortDraft}
                        options={summaryEffortState.options.map(opt => ({
                          value: opt.value,
                          label: opt.label,
                          badge: opt.badge
                        }))}
                        className="h-9 w-full text-[12px] text-zinc-800"
                      />
                    </div>
                  </div>
                </div>
              </div>
              <div className="mt-3 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setSummaryConfigNotice(false);
                    setEditingMeta(false);
                  }}
                  className="h-8 rounded-lg px-3 text-[12px] text-zinc-600 hover:bg-zinc-100"
                >
                  {L('取消', 'Cancel')}
                </button>
                {summaryConfigNotice && (
                  <button
                    type="button"
                    disabled={writeDisabled || updateSettingsMutation.isPending}
                    onClick={() => {
                      if (!summaryAgentDraft && !llmConfigured) {
                        setSummaryAgentError(L('请先选择用于总结的 Agent。', 'Please select a summary Agent first.'));
                        focusInvalidField({ fieldId: 'project-summary-agent' });
                        return;
                      }
                      setSummaryAgentError(null);
                      updateSettingsMutation.mutate({
                        description: descDraft.trim() || null,
                        defaultAgentId: defaultAgentDraft || null,
                        autoSummarize: autoSummarizeDraft,
                        summaryAgentId: summaryAgentDraft,
                        summaryModel: summaryModelDraft,
                        summaryEffort: summaryEffortDraft,
                        runSummaryAfter: true
                      });
                    }}
                    className="h-8 rounded-lg border border-blue-200 bg-blue-50 px-3.5 text-[12px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
                  >
                    {updateSettingsMutation.isPending ? L('保存中…', 'Saving…') : L('保存并立即总结', 'Save & Summarize')}
                  </button>
                )}
                <button
                  type="button"
                  disabled={writeDisabled || updateSettingsMutation.isPending}
                  onClick={() => updateSettingsMutation.mutate({
                    description: descDraft.trim() || null,
                    defaultAgentId: defaultAgentDraft || null,
                    autoSummarize: autoSummarizeDraft,
                    summaryAgentId: summaryAgentDraft,
                    summaryModel: summaryModelDraft,
                    summaryEffort: summaryEffortDraft
                  })}
                  className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
                >
                  {updateSettingsMutation.isPending ? L('保存中…', 'Saving…') : L('保存设置', 'Save')}
                </button>
              </div>
            </section>
          )}

          {/* 核心概览卡 */}
          <section className="rounded-2xl border border-zinc-200/90 bg-white p-5 shadow-xs">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-medium text-blue-700">
                <Sparkles size={11}/>{sourceLabel}
              </span>
              {summary.generatedAt && (
                <span className="text-[11px] text-zinc-400">
                  {L(`更新于 ${relativeShortTime(summary.generatedAt, locale)}`, `Updated ${relativeShortTime(summary.generatedAt, locale)}`)}
                </span>
              )}
              {!llmConfigured && (
                <span className="ml-auto flex items-center gap-2 text-[11px] text-zinc-500">
                  {isRemote
                    ? L('该远端节点未配置独立 LLM 端点，点击「立即总结」将由远端 ACP Agent 提炼', 'No LLM endpoint on this remote node; manual refresh uses remote ACP Agent')
                    : L('未配置独立 LLM 端点，点击「立即总结」将由本地 ACP Agent 提炼', 'No LLM endpoint configured; manual refresh uses local ACP Agent')}
                  {!isRemote && onOpenLlmSettings && (
                    <button type="button" onClick={onOpenLlmSettings} className="font-medium text-blue-600 hover:underline">{L('去配置', 'Configure')}</button>
                  )}
                </span>
              )}
            </div>
            <p className="text-[15px] font-medium leading-6 text-zinc-900">{payload.headline}</p>
            {project.description && (
              <p className="mt-2 rounded-lg bg-zinc-50 px-3 py-2 text-[12px] leading-5 text-zinc-600">
                <span className="font-medium text-zinc-700">{L('项目目标：', 'Goal: ')}</span>
                {project.description}
              </p>
            )}
            {summary.error && (
              <div className="mt-2.5 flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-[12px] text-amber-800">
                <AlertTriangle size={13} className="shrink-0"/>
                <span>{L(`上次 AI 总结异常（已展示实时聚合）：${summary.error}`, `AI summary error (showing live synthesis): ${summary.error}`)}</span>
              </div>
            )}
          </section>

          {/* 4 格 KPI 指标 */}
          <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-zinc-200/80 bg-white p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-500"><Layers size={12}/>{L('会话数（活跃/总计）', 'Sessions (Active/Total)')}</div>
              <div className="mt-1.5 text-[20px] font-semibold tabular-nums text-zinc-900">{stats.activeSessions} <span className="text-[13px] font-normal text-zinc-400">/ {stats.totalSessions}</span></div>
              <div className="mt-1 flex flex-wrap gap-1">
                {stats.agentBreakdown.map(item => (
                  <span key={item.agentId} className="inline-flex items-center gap-1 rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-600">
                    <AgentIcon agentId={item.agentId} agentName={agentName(item.agentId)} size={11}/>{item.sessions}
                  </span>
                ))}
              </div>
            </div>
            <div className="rounded-xl border border-zinc-200/80 bg-white p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-500"><Activity size={12}/>{L('运行中 / 已完成轮次', 'Running / Completed')}</div>
              <div className="mt-1.5 text-[20px] font-semibold tabular-nums text-zinc-900">
                <span className={stats.runningSessions > 0 ? 'text-blue-600' : ''}>{stats.runningSessions}</span>
                <span className="text-[13px] font-normal text-zinc-400"> / {stats.completedTasks}</span>
              </div>
              <div className="mt-1 text-[11px] text-zinc-500">{L(`共发起 ${stats.totalTasks} 轮任务`, `${stats.totalTasks} total turns`)}</div>
            </div>
            <div className="rounded-xl border border-zinc-200/80 bg-white p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-500"><ShieldAlert size={12}/>{L('待审批 / 异常告警', 'Approvals / Alerts')}</div>
              <div className={`mt-1.5 text-[20px] font-semibold tabular-nums ${liveAlerts.length > 0 ? 'text-red-600' : 'text-emerald-600'}`}>{liveAlerts.length}</div>
              <div className="mt-1 text-[11px] text-zinc-500">
                {stats.waitingPermissionSessions > 0
                  ? L(`${stats.waitingPermissionSessions} 项等待权限确认`, `${stats.waitingPermissionSessions} waiting approval`)
                  : L('暂无阻塞告警', 'All clear')}
              </div>
            </div>
            <div className="rounded-xl border border-zinc-200/80 bg-white p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-500"><Coins size={12}/>{L('Token 消耗与成本（含回填）', 'Tokens & Cost (Backfilled)')}</div>
              <div className="mt-1.5 text-[20px] font-semibold tabular-nums text-zinc-900">{formatTokens(usage.totalTokens)}</div>
              <div className="mt-1 text-[11px] text-zinc-500">{formatCost(usage.costUsd)} · {usage.turns} {L('轮记账', 'turns')}</div>
            </div>
          </section>

          {/* 实时阻塞 / 待审批告警（最高优先级） */}
          {(liveAlerts.length > 0 || payload.blockers.length > 0) && (
            <section className="rounded-xl border border-red-200/80 bg-red-50/40 p-4">
              <div className="mb-2.5 flex items-center gap-2 text-[13px] font-semibold text-red-800">
                <ShieldAlert size={15}/>{L('待我处理与风险阻塞', 'Action Needed & Blockers')}
              </div>
              <div className="space-y-2">
                {liveAlerts.map(alert => (
                  <button
                    key={`live-${alert.sessionId}-${alert.kind}`}
                    type="button"
                    onClick={() => openBoardSession(alert.sessionId)}
                    className="flex w-full items-start justify-between gap-3 rounded-lg border border-red-200 bg-white p-3 text-left transition-colors hover:border-red-300 hover:bg-red-50/30"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${alert.level === 'urgent' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>
                          {alert.kind === 'permission' ? L('待审批', 'Approval') : alert.kind === 'failed' ? L('失败', 'Failed') : L('中断', 'Interrupted')}
                        </span>
                        <span className="truncate text-[13px] font-medium text-zinc-900">{alert.sessionTitle}</span>
                        <span className="text-[11px] text-zinc-400">{agentName(alert.agentId)}</span>
                      </div>
                      <div className="mt-1 text-[12px] text-zinc-600">{alert.detail}</div>
                    </div>
                    <ArrowUpRight size={14} className="mt-1 shrink-0 text-zinc-400"/>
                  </button>
                ))}
                {payload.blockers
                  .filter(b => !liveAlerts.some(a => a.sessionId && a.sessionId === b.sessionId))
                  .map((blocker, idx) => (
                    <div key={`b-${idx}`} className="flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-white p-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium text-zinc-900">{blocker.title}</div>
                        <div className="mt-0.5 text-[12px] text-zinc-600">{blocker.reason}</div>
                        {blocker.suggestedAction && <div className="mt-1 text-[11px] text-amber-700">→ {blocker.suggestedAction}</div>}
                      </div>
                      {blocker.sessionId && (
                        <button type="button" onClick={() => openBoardSession(blocker.sessionId!)} className="shrink-0 rounded-md border border-zinc-200 px-2 py-1 text-[11px] text-zinc-700 hover:bg-zinc-50">
                          {L('查看会话', 'Open')}
                        </button>
                      )}
                    </div>
                  ))}
              </div>
            </section>
          )}

          {/* 主体双列：进行中 + 近期完成 / 决策与下一步 */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {/* 左列：进行中事项 & 活跃会话 */}
            <section className="rounded-xl border border-zinc-200/80 bg-white p-4">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900">
                  <Zap size={14} className="text-blue-600"/>{L('进行中事项与活跃会话', 'Active Work & Sessions')}
                </h2>
                <span className="text-[11px] text-zinc-400">{projectSessions.length} {L('个活跃会话', 'active')}</span>
              </div>
              {payload.activeWork.length > 0 ? (
                <div className="space-y-2">
                  {payload.activeWork.map((item, idx) => (
                    <div
                      key={`${item.sessionId ?? 'w'}-${idx}`}
                      onClick={() => item.sessionId && openBoardSession(item.sessionId)}
                      className={`rounded-lg border border-zinc-100 bg-zinc-50/70 p-3 transition-colors ${item.sessionId ? 'cursor-pointer hover:border-zinc-300 hover:bg-white' : ''}`}
                    >
                      <div className="flex items-center gap-2">
                        {item.agentId && <AgentIcon agentId={item.agentId} agentName={agentName(item.agentId)} size={14}/>}
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-900">{item.title}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${item.status === 'running' ? 'bg-blue-50 text-blue-700' : item.status === 'waiting' ? 'bg-amber-50 text-amber-700' : item.status === 'blocked' ? 'bg-red-50 text-red-700' : 'bg-zinc-200/70 text-zinc-600'}`}>
                          {item.status}
                        </span>
                      </div>
                      {item.summary && <p className="mt-1 text-[12px] leading-5 text-zinc-600">{item.summary}</p>}
                    </div>
                  ))}
                </div>
              ) : projectSessions.length > 0 ? (
                <div className="space-y-1.5">
                  {projectSessions.slice(0, 6).map(session => (
                    <button
                      key={session.id}
                      type="button"
                      onClick={() => openBoardSession(session.id)}
                      className="flex w-full items-center gap-2 rounded-lg border border-zinc-100 bg-zinc-50/60 px-3 py-2 text-left hover:border-zinc-300 hover:bg-white"
                    >
                      <AgentIcon agentId={session.agentId} agentName={agentName(session.agentId)} size={14}/>
                      <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-800">{session.title || agentName(session.agentId)}</span>
                      <span className="text-[11px] text-zinc-400">{relativeShortTime(session.lastMessageAt ?? session.updatedAt, locale)}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-zinc-200 px-3 py-6 text-center text-[12px] text-zinc-400">
                  {L('该项目还没有活跃会话，点击右上角「新建会话」开始协作。', 'No active sessions in this project yet.')}
                </div>
              )}
            </section>

            {/* 右列：近期已完成 */}
            <section className="rounded-xl border border-zinc-200/80 bg-white p-4">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900">
                  <CheckCircle2 size={14} className="text-emerald-600"/>{L('近期已完成产出', 'Recent Completed')}
                </h2>
                <span className="text-[11px] text-zinc-400">{payload.recentCompleted.length}</span>
              </div>
              {payload.recentCompleted.length > 0 ? (
                <div className="space-y-2">
                  {payload.recentCompleted.map((item, idx) => (
                    <div
                      key={`${item.sessionId ?? 'c'}-${idx}`}
                      onClick={() => item.sessionId && openBoardSession(item.sessionId)}
                      className={`rounded-lg border border-zinc-100 bg-zinc-50/70 p-3 transition-colors ${item.sessionId ? 'cursor-pointer hover:border-zinc-300 hover:bg-white' : ''}`}
                    >
                      <div className="flex items-center gap-2">
                        {item.agentId && <AgentIcon agentId={item.agentId} agentName={agentName(item.agentId)} size={13}/>}
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-900">{item.title}</span>
                        {item.completedAt && <span className="shrink-0 text-[10px] text-zinc-400">{relativeShortTime(item.completedAt, locale)}</span>}
                      </div>
                      {item.outcome && <p className="mt-1 text-[12px] leading-5 text-zinc-600">{item.outcome}</p>}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-zinc-200 px-3 py-6 text-center text-[12px] text-zinc-400">
                  {L('暂无已完成任务记录。', 'No completed tasks yet.')}
                </div>
              )}
            </section>
          </div>

          {/* 底部双列：关键决策与下一步 + Git 仓库脉搏 */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <section className="rounded-xl border border-zinc-200/80 bg-white p-4">
              <h2 className="mb-3 flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900">
                <ListChecks size={14} className="text-blue-600"/>{L('关键决策与建议下一步', 'Key Decisions & Next Steps')}
              </h2>
              {payload.nextSteps.length > 0 && (
                <div className="mb-3">
                  <div className="mb-1.5 text-[11px] font-medium text-zinc-500">{L('建议下一步', 'Next Steps')}</div>
                  <ul className="space-y-1.5 text-[12px] text-zinc-700">
                    {payload.nextSteps.map((step, idx) => (
                      <li key={`ns-${idx}`} className="flex items-start gap-2">
                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500"/>
                        <span>{step}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {payload.keyDecisions.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[11px] font-medium text-zinc-500">{L('关键决策 / 重要变更', 'Key Decisions')}</div>
                  <ul className="space-y-1.5 text-[12px] text-zinc-600">
                    {payload.keyDecisions.map((decision, idx) => (
                      <li key={`kd-${idx}`} className="flex items-start gap-2">
                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-400"/>
                        <span>{decision}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {payload.nextSteps.length === 0 && payload.keyDecisions.length === 0 && (
                <div className="text-[12px] text-zinc-400">{L('完成几轮会话后会自动提炼关键决策与下一步建议。', 'Decisions and next steps will appear as work progresses.')}</div>
              )}
            </section>

            <section className="rounded-xl border border-zinc-200/80 bg-white p-4">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900">
                  <GitCommitHorizontal size={14} className="text-emerald-600"/>{L('Git 仓库动态', 'Git Repository Pulse')}
                </h2>
                {repoPulse.isGitRepo && repoPulse.dirtyCount > 0 && (
                  <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-700">
                    {repoPulse.dirtyCount} {L('个未提交文件', 'uncommitted')}
                  </span>
                )}
              </div>
              {repoPulse.isGitRepo ? (
                <div className="space-y-2.5">
                  {repoPulse.dirtyFiles.length > 0 && (
                    <div className="rounded-lg bg-amber-50/60 px-2.5 py-2 font-mono text-[11px] text-amber-900">
                      {repoPulse.dirtyFiles.slice(0, 6).join('  ·  ')}
                      {repoPulse.dirtyCount > 6 && `  …+${repoPulse.dirtyCount - 6}`}
                    </div>
                  )}
                  {repoPulse.recentCommits.length > 0 ? (
                    <div className="space-y-1.5">
                      {repoPulse.recentCommits.slice(0, 6).map(commit => (
                        <div key={commit.sha} className="flex items-baseline gap-2 text-[12px]">
                          <code className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[11px] text-zinc-600">{commit.sha}</code>
                          <span className="min-w-0 flex-1 truncate text-zinc-800">{commit.message}</span>
                          {commit.date && <span className="shrink-0 text-[10px] text-zinc-400">{relativeShortTime(commit.date, locale)}</span>}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-[12px] text-zinc-400">{L('暂无提交记录。', 'No commits yet.')}</div>
                  )}
                </div>
              ) : (
                <div className="text-[12px] text-zinc-400">{L('当前目录未初始化 Git 仓库。', 'Not a Git repository.')}</div>
              )}
            </section>
          </div>

          {/* 关联飞书群 / 私聊绑定区 */}
          <section className="rounded-xl border border-zinc-200/80 bg-white p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-900">
                  <MessageSquare size={14} className="text-sky-600"/>{L('关联飞书群 / 私聊', 'Linked Lark Chats')}
                </h2>
                <p className="mt-0.5 text-[11px] text-zinc-500">
                  {L('绑定后，对应飞书群或私聊发给机器人的消息会自动进入本项目目录；也可直接在飞书发送 /project bind 或 /project new 管理。', 'Bound Lark chats route messages directly into this project workspace. You can also manage bindings in Lark via /project.')}
                </p>
              </div>
              {availableBots.length > 0 && !writeDisabled && (
                <button
                  type="button"
                  onClick={() => {
                    setBindError(null);
                    setAddingLarkBinding(prev => !prev);
                  }}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50"
                >
                  <Link2 size={13}/>{addingLarkBinding ? L('收起', 'Close') : L('绑定飞书会话', 'Link Lark Chat')}
                </button>
              )}
            </div>

            {addingLarkBinding && availableBots.length > 0 && (
              <div className="mb-3 rounded-lg border border-zinc-200 bg-zinc-50/70 p-3">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div>
                    <span className="mb-1 block text-[11px] font-medium text-zinc-600">{L('飞书机器人', 'Lark Bot')}<RequiredMark/></span>
                    <CustomSelect
                      ariaLabel={L('飞书机器人', 'Lark Bot')}
                      searchable={availableBots.length > 5}
                      value={effectiveBotAppId}
                      onChange={val => {
                        setBindBotAppId(val);
                        setBindChatId('');
                      }}
                      options={availableBots.map(bot => ({
                        value: bot.appId,
                        label: bot.name || bot.appId,
                        sublabel: bot.name ? bot.appId : undefined,
                        keywords: bot.appId
                      }))}
                      className="h-9 w-full text-[12px] text-zinc-800"
                    />
                  </div>
                  <div>
                    <span className="mb-1 block text-[11px] font-medium text-zinc-600">{L('会话类型', 'Chat Type')}</span>
                    <CustomSelect
                      ariaLabel={L('会话类型', 'Chat Type')}
                      value={bindChatType}
                      onChange={val => setBindChatType(val === 'p2p' ? 'p2p' : 'group')}
                      options={[
                        { value: 'group', label: L('群聊 (group)', 'Group Chat') },
                        { value: 'p2p', label: L('私聊 (p2p)', 'Direct Message') }
                      ]}
                      className="h-9 w-full text-[12px] text-zinc-800"
                    />
                  </div>
                  <div>
                    <span className="mb-1 block text-[11px] font-medium text-zinc-600">{L('会话默认 Agent（可选）', 'Default Agent (optional)')}</span>
                    <CustomSelect
                      ariaLabel={L('会话默认 Agent（可选）', 'Default Agent (optional)')}
                      value={bindAgentId}
                      onChange={setBindAgentId}
                      options={[
                        { value: '', label: L('继承项目 / 机器人默认', 'Inherit Project / Bot Default') },
                        ...agents.map(agent => ({ value: agent.id, label: agent.name }))
                      ]}
                      className="h-9 w-full text-[12px] text-zinc-800"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                      {L('选择群聊或输入 chat_id', 'Select Group Chat or Enter chat_id')}<RequiredMark/>
                    </label>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      {bindChatType === 'group' && (botChatsQuery.data?.items?.length ?? 0) > 0 && (
                        <CustomSelect
                          ariaLabel={L('从机器人已加入的群选择', 'Pick from bot groups')}
                          searchable
                          searchPlaceholder={L('搜索群聊名称或 oc_ 群 ID…', 'Search group name or oc_ ID…')}
                          placeholder={L('从机器人已加入的群选择…', 'Pick from bot groups…')}
                          value={botChatsQuery.data?.items.some(item => item.chatId === bindChatId) ? bindChatId : ''}
                          onChange={val => {
                            if (val) {
                              setBindChatId(val);
                              if (bindError) setBindError(null);
                            }
                          }}
                          options={botChatsQuery.data!.items.map(chat => ({
                            value: chat.chatId,
                            label: chat.name || chat.chatId,
                            sublabel: chat.name ? chat.chatId : undefined,
                            keywords: chat.chatId
                          }))}
                          popupMinWidth={280}
                          popupMaxWidth={420}
                          className="h-9 w-full text-[12px] text-zinc-800 sm:w-64"
                        />
                      )}
                      <input
                        type="text"
                        data-validation-field="project-bind-chat-id"
                        value={bindChatId}
                        onChange={event => {
                          setBindChatId(event.target.value);
                          if (bindError) setBindError(null);
                        }}
                        placeholder={L('输入飞书 chat_id（如 oc_xxxx）', 'Enter Lark chat_id (e.g. oc_xxxx)')}
                        className={`h-9 min-w-0 flex-1 rounded-lg border bg-white px-3 font-mono text-[12px] text-zinc-800 outline-none focus:border-zinc-400 ${
                          bindError ? 'border-red-400 ring-1 ring-red-400/40' : 'border-zinc-200'
                        }`}
                      />
                      <button
                        type="button"
                        disabled={!effectiveBotAppId || bindLarkMutation.isPending}
                        onClick={() => {
                          if (!bindChatId.trim()) {
                            setBindError(L('请选择一个群聊或输入飞书 chat_id（如 oc_xxxx）。', 'Select a group or enter a Lark chat_id (e.g. oc_xxxx).'));
                            focusInvalidField({ fieldId: 'project-bind-chat-id' });
                            return;
                          }
                          bindLarkMutation.mutate();
                        }}
                        className="h-9 shrink-0 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white hover:bg-zinc-800 disabled:opacity-40"
                      >
                        {bindLarkMutation.isPending ? L('绑定中…', 'Linking…') : L('确认绑定', 'Link')}
                      </button>
                    </div>
                    <InlineFieldError message={bindError ?? undefined}/>
                  </div>
                </div>
              </div>
            )}

            {(larkBindingsQuery.data?.bindings?.length ?? 0) > 0 ? (
              <div className="space-y-2">
                {larkBindingsQuery.data!.bindings.map(binding => (
                  <div
                    key={`${binding.appId}:${binding.chatId}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200/80 bg-zinc-50/50 px-3 py-2 text-[12px]"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      <span className="mt-0.5 shrink-0 rounded bg-sky-50 px-1.5 py-0.5 text-[11px] font-medium text-sky-700">
                        {binding.botName || binding.appId}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-medium text-zinc-900">
                            {binding.chatName || (binding.chatType === 'p2p' ? L('私聊会话', 'Direct Message') : L('未命名群聊', 'Unnamed Group'))}
                          </span>
                          <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-500">
                            {binding.chatType === 'p2p' ? L('私聊', 'DM') : L('群聊', 'Group')}
                          </span>
                          {binding.defaultAgentId && (
                            <span className="shrink-0 rounded bg-blue-50 px-1.5 py-0.5 text-[10px] text-blue-700">
                              Agent: {binding.defaultAgentId}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-zinc-400">{binding.chatId}</div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {(() => {
                        const botConfigLoaded = !larkConfigQuery.isLoading;
                        const botTurnSync = availableBots.find(b => b.appId === binding.appId)?.turnSync;
                        const botMasterEnabled = botTurnSync ? botTurnSync.enabled : false;
                        const botDefaultWebSync = botTurnSync ? (botTurnSync.enabled && botTurnSync.sources.web) : false;
                        const effectiveOn = botConfigLoaded && botMasterEnabled && (binding.syncWebTurns ?? botDefaultWebSync);
                        const switchDisabled = writeDisabled || toggleSyncWebMutation.isPending || !botConfigLoaded || !botTurnSync || !botMasterEnabled;
                        return (
                          <button
                            type="button"
                            disabled={switchDisabled}
                            title={
                              !botConfigLoaded
                                ? L('正在读取机器人配置…', 'Loading bot settings…')
                                : !botTurnSync
                                  ? L('未找到对应飞书机器人配置', 'Bot configuration unavailable')
                                  : botMasterEnabled
                                    ? L('点击切换：是否把网页端发起的问答同步到这个飞书群/私聊', 'Toggle syncing Web-initiated turns to this Lark chat')
                                    : L('机器人「同步非飞书触发轮次」总开关已关闭，请先在飞书设置中开启总开关', 'Bot master turn-sync switch is off; enable it in Lark settings first')
                            }
                            onClick={() => toggleSyncWebMutation.mutate({
                              appId: binding.appId,
                              chatId: binding.chatId,
                              syncWebTurns: !effectiveOn
                            })}
                            className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                              effectiveOn
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                                : 'border-zinc-200 bg-white text-zinc-500 hover:bg-zinc-100'
                            }`}
                          >
                            {!botConfigLoaded
                              ? L('网页同步：读取中…', 'Web Sync: Loading…')
                              : !botMasterEnabled
                                ? L('网页同步：关（总开关已关）', 'Web Sync: Off (Master Off)')
                                : effectiveOn
                                  ? L('网页同步：开', 'Web Sync: On')
                                  : L('网页同步：关', 'Web Sync: Off')}
                          </button>
                        );
                      })()}
                      <button
                        type="button"
                        disabled={writeDisabled || unbindLarkMutation.isPending}
                        onClick={() => unbindLarkMutation.mutate({ appId: binding.appId, chatId: binding.chatId })}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-[11px] text-zinc-600 hover:border-red-200 hover:bg-red-50 hover:text-red-700 disabled:opacity-40"
                      >
                        <Unlink size={11}/>{L('解绑', 'Unlink')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-[12px] text-zinc-400">
                {availableBots.length === 0
                  ? L('尚未配置飞书机器人；配置后可将飞书群或私聊绑定到此项目。', 'No Lark bot configured yet.')
                  : L('暂未绑定飞书群或私聊。可在上方点击「绑定飞书会话」，或在飞书直接发送 /project bind 绑定。', 'No Lark chats linked yet. Click "Link Lark Chat" above or run /project bind in Lark.')}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
