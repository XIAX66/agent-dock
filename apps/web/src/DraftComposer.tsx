import { DockMascot } from './DockMascot';
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AlertTriangle, Check, Download, PawPrint, Server, Terminal as TerminalIcon } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  DEFAULT_ASK_USER_QUESTION_CONFIG,
  mergeSessionOutputPluginsPatch,
  type OutputPluginCatalogItem,
  type OutputPluginsGlobalConfig,
  type SessionOrchestratorMode
} from '@agent-dock/agent-dock-shared';
import { api, type Agent, type DockEvent, type ExecutionEngineId, type HerdrInstallState, type HerdrProbeStatus, type NodeDescriptor, type Session, type Task } from './api';
import { hasRemoteNodes, isRemoteNodeId, LOCAL_NODE_ID, nodeAgentSummaryToFallbackAgent } from './nodes/node-routing';
import { NODES_SESSIONS_QUERY_KEY } from './nodes/useNodes';
import { Composer, type ComposerOutputPluginItem } from './Composer';
import { openAppDialog } from './dialog-store';
import { formatDisplayHerdrPath, formatHerdrInstallPhaseLabel, useHerdrAutoInstall } from './herder-install';
import { Spinner } from './Loaders';
import {
  buildEffectiveGlobalPluginsConfig,
  buildFallbackOutputPluginCatalogItems,
  buildSessionOutputPluginItems
} from './output-plugins/useOutputPlugins';
import { PromptTemplates } from './PromptTemplates';
import { translateUnmodifiedBuiltinPrompt } from './prompt-templates';
import type { ComposerEditorHandle } from './ComposerEditor';
import { useComposerSendShortcut } from './composer-prefs';
import { isMac } from './useShortcuts';
import { buildPrompt, getModelReadiness, referenceFromUpload, uploadSessionFile, type ComposerReference } from './composer-utils';
import { AGENT_MODELS_STALE_TIME_MS, agentModelsQueryKey, clearCachedAgentModels, loadAgentModels, readCachedAgentModels, readInitialAgentModelsEntry, readMemoryAgentModels, writeCachedAgentModels } from './model-cache';
import {
  buildWorkspaceOptions,
  DRAFT_COMPOSER_PREFS_STORAGE_KEY,
  getPreferredAgentModel,
  getPreferredAgentReasoningEffort,
  isPreferredAgentModelCustom,
  readDraftComposerPrefs,
  resolveEffectiveAgentId,
  resolveEffectiveModel,
  resolveEffectiveReasoningEffort,
  resolveEffectiveWorkspace,
  withConfirmedDraftSubmission,
  withDraftOutputPluginOverride,
  withLastUsedAgent,
  withLastUsedModel,
  withLastUsedReasoningEffort,
  withLastUsedWorkspace,
  withoutDraftOutputPluginOverrides,
  withoutStaleAgentModel,
  withoutStaleAgentReasoning,
  writeDraftComposerPrefs,
  type DraftComposerPrefs
} from './last-used-prefs';
import { createClientMessageId } from './client-message-id';
import { createOptimisticMessageId } from './optimistic-message-id';
import { resolveDraftSubmitLabel, upsertSessionSnapshot, type DraftSubmitPhase } from './new-session-handoff';
import { clearSessionDraft, getBrowserDraftStorage, MAX_DRAFT_CHARS, saveSessionDraft } from './session-drafts';
import { useDockStore } from './store';
import { upsertTask } from './task-snapshots';
import { startsImmediately } from './timeline';
import { useSessionDraftWriter } from './use-session-draft';
import { useBi, useLocale } from './i18n';

export interface DraftHerdrInstallBannerProps {
  herderStatus: HerdrProbeStatus;
  isInstalling: boolean;
  liveInstallState?: HerdrInstallState;
  errorMessage?: string;
  justInstalledVersion?: string;
  onInstall(): void;
}

export function DraftHerdrInstallBanner({
  herderStatus,
  isInstalling,
  liveInstallState,
  errorMessage,
  justInstalledVersion,
  onInstall
}: DraftHerdrInstallBannerProps) {
  const L = useBi();

  if (!isInstalling && justInstalledVersion) {
    return (
      <div
        data-testid="draft-herder-install-banner"
        data-state="ready"
        className="mt-2.5 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 text-[12px] text-emerald-900"
      >
        <Check size={14} className="shrink-0 text-emerald-600"/>
        <span className="min-w-0 flex-1 font-medium">
          {L(
            `Herdr（${justInstalledVersion}）已自动安装至托管目录并就绪，现在可直接发送消息！`,
            `Herdr (${justInstalledVersion}) is installed and ready — you can send your message now!`
          )}
        </span>
      </div>
    );
  }

  if (isInstalling) {
    const progress = Math.max(5, Math.min(100, liveInstallState?.progress ?? 10));
    return (
      <div
        data-testid="draft-herder-install-banner"
        data-state="installing"
        className="mt-2.5 rounded-xl border border-emerald-200 bg-white px-3.5 py-2.5 text-[12px] text-zinc-700 shadow-sm"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-emerald-800">
            <Spinner size={12} className="shrink-0 text-emerald-600"/>
            <span className="truncate">{formatHerdrInstallPhaseLabel(liveInstallState, L)}</span>
          </span>
          <span className="shrink-0 font-mono text-[11px] text-emerald-700">{progress}%</span>
        </div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-200/80">
          <div
            className="h-full w-full origin-left rounded-full bg-emerald-600 transition-transform duration-200"
            style={{ transform: `scaleX(${Math.max(0.05, progress / 100)})` }}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="draft-herder-install-banner"
      data-state="missing"
      className="mt-2.5 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-[12px] text-amber-900"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <TerminalIcon size={14} className="mt-0.5 shrink-0 text-amber-700"/>
          <div className="min-w-0">
            <div className="font-medium text-amber-900">
              {L('当前选择了 Herdr 引擎，但本机尚未安装 herdr CLI', 'Herdr engine selected, but herdr CLI is not installed yet')}
            </div>
            <p className="mt-0.5 text-[11.5px] leading-4 text-amber-800/90">
              {herderStatus.canAutoInstall
                ? L(
                    `一键自动下载官方版本至 ${formatDisplayHerdrPath(herderStatus.managedBinaryPath)}，完成后即可立即发送。`,
                    `Auto-install official binary to ${formatDisplayHerdrPath(herderStatus.managedBinaryPath)} to unlock sending immediately.`
                  )
                : (herderStatus.autoInstallReason ?? L(
                    '当前平台暂不支持一键自动安装，请前往设置中心查看手动安装指引。',
                    'Auto-install is unavailable on this platform. Open Settings for manual install instructions.'
                  ))}
            </p>
          </div>
        </div>
        {herderStatus.canAutoInstall && (
          <button
            type="button"
            data-testid="draft-herder-install-btn"
            onClick={onInstall}
            className="ui-press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-[12px] font-medium text-white shadow-sm hover:bg-emerald-700"
          >
            <Download size={12} className="shrink-0"/>
            <span>{errorMessage ? L('重试安装 Herdr', 'Retry Install Herdr') : L('一键安装 Herdr', 'Install Herdr')}</span>
          </button>
        )}
      </div>
      {errorMessage && (
        <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11.5px] text-red-700">
          <AlertTriangle size={12} className="mt-0.5 shrink-0"/>
          <span className="break-words">{errorMessage}</span>
        </div>
      )}
    </div>
  );
}

export function buildDraftSessionCreatePayload(input: {
  agentId: string;
  engine: ExecutionEngineId;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
  systemPrompt?: string;
  outputPluginOverrides?: Record<string, boolean | null>;
  orchestratorMode?: SessionOrchestratorMode;
}) {
  const cleanDraftOverrides: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(input.outputPluginOverrides ?? {})) {
    if (typeof v === 'boolean') cleanDraftOverrides[k] = v;
  }
  const askExplicit = cleanDraftOverrides[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID];
  const trimmedSystemPrompt = input.systemPrompt?.trim();
  const mode = input.orchestratorMode ?? 'off';
  return {
    agentId: input.agentId,
    engine: input.engine,
    deferStart: true,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(trimmedSystemPrompt ? { systemPrompt: trimmedSystemPrompt } : {}),
    ...(Object.keys(cleanDraftOverrides).length ? { outputPlugins: cleanDraftOverrides } : {}),
    ...(typeof askExplicit === 'boolean' ? { askUserQuestionEnabled: askExplicit } : {}),
    ...(mode !== 'off' ? { orchestratorMode: mode } : {})
  };
}

/**
 * 空态草稿 Composer：还不存在 Session 时，把输入框、Agent、工作目录、模型、思考强度和
 * 附件都收在这一个 Composer 里。提交时才 api.create → 上传暂存附件 → api.send。
 *
 * 附件为什么不能当场传：/api/sessions/:id/uploads 需要 sessionId。草稿态先建一枚本地引用
 * chip 占位（图片用 objectURL 预览），create 成功后再逐件上传、换成真实路径再拼 prompt。
 */
export function DraftComposer({ agents, sessions, nodes, defaultNodeId, onCreated, editorRef, hero, collapsed = false, companion, askUserQuestionXmlEnabled = DEFAULT_ASK_USER_QUESTION_CONFIG.askUserQuestionXmlEnabled, outputPluginItems, outputPluginsGlobalConfig }: {
  agents: Agent[];
  editorRef?: RefObject<ComposerEditorHandle | null>;
  sessions: Session[];
  /** 已接入节点列表（仅当存在 >=1 台远端节点时显示运行节点选择器，单机态零噪音）。 */
  nodes?: NodeDescriptor[];
  /** 侧栏当前筛选的在线节点，作为新建对话的默认运行节点。 */
  defaultNodeId?: string;
  onCreated(session: Session): void;
  /** 替换默认的小猫 + 标题（首页舞台用）。 */
  hero?: ReactNode;
  /** 收起输入框（认领小猫时把注意力让给认领卡片）。 */
  collapsed?: boolean;
  /** 交给小猫：消息直接发进主会话，不新建会话；Agent / 目录 / 模型选择换成一枚锁定的小猫标签。 */
  companion?: { sessionId: string; agentId: string; name: string; onSent(): void };
  /** 全局默认 XML 询问卡片开关；未传时按默认开启处理（向后兼容）。 */
  askUserQuestionXmlEnabled?: boolean;
  /** 服务端下发的全部可用纯 XML 交互插件列表。 */
  outputPluginItems?: OutputPluginCatalogItem[];
  /** 全局默认插件开关配置。 */
  outputPluginsGlobalConfig?: OutputPluginsGlobalConfig;
}) {
  const L = useBi();
  const locale = useLocale();
  const sendShortcut = useComposerSendShortcut();
  const modKey = isMac() ? '⌘' : 'Ctrl';
  const prevLocaleRef = useRef(locale);
  const qc = useQueryClient();
  const [prompt, setPrompt] = useState('');
  const [references, setReferences] = useState<ComposerReference[]>([]);
  const [prefs, setPrefs] = useState<DraftComposerPrefs>(() => readDraftComposerPrefs());
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const updatePrefs = (updater: (current: DraftComposerPrefs) => DraftComposerPrefs) => {
    const next = updater(prefsRef.current);
    if (next === prefsRef.current) return;
    prefsRef.current = next;
    writeDraftComposerPrefs(next);
    setPrefs(next);
  };
  const [rejectedProbeKeys, setRejectedProbeKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [modelJustSwitched, setModelJustSwitched] = useState(false);
  const [reasoningJustSwitched, setReasoningJustSwitched] = useState(false);
  const [askJustSwitched, setAskJustSwitched] = useState(false);
  const [switchingCompanionAsk, setSwitchingCompanionAsk] = useState(false);
  const modelSavedTimerRef = useRef<number | undefined>(undefined);
  const reasoningSavedTimerRef = useRef<number | undefined>(undefined);
  const askSavedTimerRef = useRef<number | undefined>(undefined);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [orchestratorMode, setOrchestratorMode] = useState<SessionOrchestratorMode>('off');
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [submitPhase, setSubmitPhase] = useState<DraftSubmitPhase>();
  // 同步单飞锁：React 批处理生效前，同一帧里的 Enter + 点击或连点会被立刻挡住，绝不建出重复会话。
  const submittingRef = useRef(false);
  useEffect(() => () => {
    window.clearTimeout(modelSavedTimerRef.current);
    window.clearTimeout(reasoningSavedTimerRef.current);
    window.clearTimeout(askSavedTimerRef.current);
  }, []);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== DRAFT_COMPOSER_PREFS_STORAGE_KEY) return;
      const latest = readDraftComposerPrefs();
      prefsRef.current = latest;
      setPrefs(latest);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const stashed = useRef(new Map<string, File>());
  const objectUrls = useRef(new Set<string>());
  const seq = useRef(0);
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const readLiveDraft = () => editorRef?.current?.getValue() ?? promptRef.current;
  const draftWriter = useSessionDraftWriter(companion?.sessionId, prompt, { skipEmptyValue: creating });

  const hasRemote = !companion && hasRemoteNodes(nodes);
  const [selectedNodeId, setSelectedNodeId] = useState<string>(() => {
    if (defaultNodeId && isRemoteNodeId(defaultNodeId) && nodes?.some(node => node.id === defaultNodeId && node.status === 'online')) {
      return defaultNodeId;
    }
    return LOCAL_NODE_ID;
  });
  const [remoteAgentIdByNode, setRemoteAgentIdByNode] = useState<Record<string, string>>({});
  const [remoteCwdByNode, setRemoteCwdByNode] = useState<Record<string, string>>({});
  const [remoteModelByNodeAgent, setRemoteModelByNodeAgent] = useState<Record<string, string>>({});
  const [remoteReasoningByNodeAgent, setRemoteReasoningByNodeAgent] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!hasRemote) {
      if (selectedNodeId !== LOCAL_NODE_ID) setSelectedNodeId(LOCAL_NODE_ID);
      return;
    }
    if (selectedNodeId !== LOCAL_NODE_ID) {
      const target = nodes?.find(node => node.id === selectedNodeId);
      if (!target || target.status !== 'online') setSelectedNodeId(LOCAL_NODE_ID);
    }
  }, [hasRemote, nodes, selectedNodeId]);

  useEffect(() => {
    if (!hasRemote || !defaultNodeId) return;
    if (defaultNodeId === LOCAL_NODE_ID || nodes?.some(node => node.id === defaultNodeId && node.status === 'online')) {
      setSelectedNodeId(defaultNodeId);
    }
  }, [defaultNodeId, hasRemote, nodes]);

  const activeNodeDescriptor = useMemo(
    () => (hasRemote ? nodes?.find(node => node.id === selectedNodeId) : undefined),
    [hasRemote, nodes, selectedNodeId]
  );
  const isRemoteSelected = Boolean(hasRemote && isRemoteNodeId(selectedNodeId) && activeNodeDescriptor);
  const effectiveNodeId = isRemoteSelected ? selectedNodeId : undefined;

  const remoteAgentsQuery = useQuery({
    queryKey: ['node-agents', effectiveNodeId],
    queryFn: () => api.agentsForNode(effectiveNodeId),
    enabled: Boolean(effectiveNodeId),
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const remoteCapabilitiesQuery = useQuery({
    queryKey: ['node-capabilities', effectiveNodeId],
    queryFn: () => api.systemCapabilitiesForNode(effectiveNodeId),
    enabled: Boolean(effectiveNodeId),
    staleTime: 60_000,
    refetchOnWindowFocus: false
  });
  const remoteProjectsQuery = useQuery({
    queryKey: ['node-projects', effectiveNodeId],
    queryFn: () => api.projectsForNode(effectiveNodeId),
    enabled: Boolean(effectiveNodeId),
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });

  const nodeScopedAgents = useMemo(() => {
    if (!isRemoteSelected) return agents;
    if (remoteAgentsQuery.data?.length) return remoteAgentsQuery.data;
    return (activeNodeDescriptor?.capabilities?.agents ?? []).map(nodeAgentSummaryToFallbackAgent);
  }, [isRemoteSelected, agents, remoteAgentsQuery.data, activeNodeDescriptor]);

  const nodeScopedSessions = useMemo(
    () => (isRemoteSelected
      ? sessions.filter(session => session.nodeId === selectedNodeId)
      : sessions.filter(session => !isRemoteNodeId(session.nodeId))),
    [isRemoteSelected, sessions, selectedNodeId]
  );

  // agents 异步到达：优先恢复上次选中的可用 Agent，失效时渲染期兜底到最近活跃会话的 Agent，
  // 再退到可用列表第一个，避免多渲染一帧非法值。
  const usableAgents = useMemo(() => nodeScopedAgents.filter(agent => !agent.disabled), [nodeScopedAgents]);
  const preferredAgentForTarget = isRemoteSelected ? remoteAgentIdByNode[selectedNodeId] : prefs.agentId;
  const effectiveAgentId = resolveEffectiveAgentId(preferredAgentForTarget, usableAgents, nodeScopedSessions);
  const selectedAgent = usableAgents.find(agent => agent.id === effectiveAgentId);
  const [selectedEngineOverride, setSelectedEngineOverride] = useState<ExecutionEngineId | undefined>(undefined);
  const executionEnginesQuery = useQuery({
    queryKey: ['execution-engines'],
    queryFn: () => api.executionEngines(false),
    enabled: !isRemoteSelected,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const effectiveEngine: ExecutionEngineId = isRemoteSelected
    ? (selectedEngineOverride ?? selectedAgent?.engine ?? 'acpx')
    : (selectedEngineOverride
      ?? selectedAgent?.engine
      ?? executionEnginesQuery.data?.settings.defaultEngine
      ?? 'acpx');
  const herderStatus = isRemoteSelected ? undefined : executionEnginesQuery.data?.herderStatus;
  const herderAvailable = isRemoteSelected || !herderStatus || herderStatus.binaryFound || herderStatus.reachable;
  const herderMissing = !companion && !isRemoteSelected && effectiveEngine === 'herder' && Boolean(herderStatus) && !herderAvailable;
  const herderInstall = useHerdrAutoInstall(herderStatus?.installState);
  const showDraftHerdrBanner = !companion
    && !isRemoteSelected
    && effectiveEngine === 'herder'
    && Boolean(herderStatus)
    && (herderMissing || herderInstall.isInstalling || Boolean(herderInstall.justInstalledVersion));

  useEffect(() => {
    if (herderInstall.justInstalledVersion) setError(undefined);
  }, [herderInstall.justInstalledVersion]);
  const capabilities = useQuery({ queryKey: ['system-capabilities'], queryFn: api.systemCapabilities });
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects, staleTime: 30_000 });
  const activeCapabilities = isRemoteSelected ? remoteCapabilitiesQuery.data : capabilities.data;
  const activeProjects = isRemoteSelected ? remoteProjectsQuery.data : projects.data;
  const defaultWorkspace = isRemoteSelected
    ? (selectedAgent?.cwd || activeCapabilities?.workingDirectory || activeNodeDescriptor?.capabilities?.defaultCwd)
    : (selectedAgent?.cwd || capabilities.data?.workingDirectory);
  const effectiveCwd = isRemoteSelected
    ? (remoteCwdByNode[selectedNodeId] ?? '')
    : resolveEffectiveWorkspace(prefs.cwd, projects.data);
  // 工作目录下拉的候选：当前有效目录 + Agent 默认目录 + 存在的项目目录 + 最近用过的会话目录，按顺序去重。
  const workspaceOptions = useMemo(() => buildWorkspaceOptions({
    currentWorkspace: effectiveCwd,
    defaultWorkspace,
    projects: activeProjects,
    sessions: nodeScopedSessions
  }), [effectiveCwd, defaultWorkspace, activeProjects, nodeScopedSessions]);

  const homeDirectory = activeCapabilities?.homeDirectory;
  const remoteAgentKey = isRemoteSelected ? `${selectedNodeId}\0${effectiveAgentId}` : '';
  const preferredModel = isRemoteSelected
    ? (remoteModelByNodeAgent[remoteAgentKey] ?? '')
    : getPreferredAgentModel(prefs, effectiveAgentId);
  const preferredModelIsCustom = isRemoteSelected
    ? false
    : isPreferredAgentModelCustom(prefs, effectiveAgentId);
  const probeKey = effectiveAgentId && preferredModel ? `${effectiveNodeId ?? 'local'}\0${effectiveAgentId}\0${preferredModel}` : '';
  const queryModel = (preferredModelIsCustom && effectiveEngine !== 'herder')
    ? ''
    : (probeKey && rejectedProbeKeys.has(probeKey) ? '' : preferredModel);

  const initialModelsSnapshot = useMemo(() => {
    const fromMemory = readMemoryAgentModels(qc, effectiveAgentId, queryModel || undefined, undefined, effectiveEngine, effectiveNodeId);
    if (fromMemory?.exact) return fromMemory;
    const fromStorage = isRemoteSelected
      ? undefined
      : readInitialAgentModelsEntry(effectiveAgentId, queryModel || undefined, undefined, Date.now(), effectiveEngine);
    if (fromStorage?.exact) return fromStorage;
    return fromMemory ?? fromStorage;
  }, [qc, effectiveAgentId, queryModel, effectiveEngine, effectiveNodeId, isRemoteSelected]);

  const models = useQuery({
    queryKey: agentModelsQueryKey(effectiveAgentId, queryModel, undefined, effectiveEngine, effectiveNodeId),
    queryFn: () => loadAgentModels(effectiveAgentId, queryModel || undefined, false, undefined, effectiveEngine, effectiveNodeId),
    enabled: Boolean(effectiveAgentId),
    initialData: () => initialModelsSnapshot?.value,
    initialDataUpdatedAt: () => (initialModelsSnapshot?.exact ? initialModelsSnapshot.savedAt : 0),
    // 同一 Agent 且同执行引擎切换模型时沿用上一份目录避免下拉闪空；切 Agent 或切引擎时不跨维度复用，立即可见目标引擎的目录状态。
    placeholderData: (previous, previousQuery) => (
      previousQuery?.queryKey?.[1] === effectiveAgentId
      && previousQuery?.queryKey?.[3] === (effectiveNodeId ? `node:${effectiveNodeId}` : 'local')
      && previousQuery?.queryKey?.[4] === (effectiveEngine === 'acpx' ? undefined : effectiveEngine)
        ? previous
        : undefined
    ),
    staleTime: AGENT_MODELS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    retry: 1
  });
  const awaitingExactCatalog = Boolean(
    queryModel
    && models.dataUpdatedAt === 0
    && models.isFetching
    && (isRemoteSelected || !readCachedAgentModels(effectiveAgentId, queryModel, undefined, Date.now(), effectiveEngine))
  );
  const awaitingModelVerification = Boolean(
    queryModel
    && models.dataUpdatedAt === 0
    && models.isFetching
  );
  const effectiveModel = effectiveEngine === 'herder'
    ? (queryModel || models.data?.defaultModel || '')
    : resolveEffectiveModel(preferredModelIsCustom ? preferredModel : queryModel, models.data, {
        isPlaceholderData: models.isPlaceholderData,
        allowCustom: preferredModelIsCustom,
        awaitingVerification: awaitingModelVerification || awaitingExactCatalog
      });
  const activeModelForReasoning = effectiveModel || models.data?.defaultModel || '';
  const preferredReasoningEffort = isRemoteSelected
    ? (remoteReasoningByNodeAgent[remoteAgentKey] ?? '')
    : getPreferredAgentReasoningEffort(prefs, effectiveAgentId, activeModelForReasoning || undefined);
  const effectiveReasoningEffort = resolveEffectiveReasoningEffort(preferredReasoningEffort, models.data, {
    isPlaceholderData: models.isPlaceholderData,
    awaitingExactCatalog
  });

  // 服务端模型目录返回后自愈过期偏好：
  // - 确认已下线的目录模型从该 Agent 的记忆中清理（Herdr 模式与用户显式输入的自定义模型 ID 不自动清理）；
  // - 若带旧模型探测直接报错或返回空告警目录，则自动不带 model 重试一次，避免卡死。
  useEffect(() => {
    if (!effectiveAgentId || !preferredModel || preferredModelIsCustom || models.isFetching || models.isPlaceholderData || effectiveEngine === 'herder') return;
    if (models.data && models.dataUpdatedAt > 0 && !models.data.warning && models.data.models.length > 0) {
      if (!models.data.models.some(item => item.id === preferredModel)) {
        updatePrefs(current => withoutStaleAgentModel(current, effectiveAgentId, preferredModel));
      }
      return;
    }
    if (probeKey && !rejectedProbeKeys.has(probeKey) && (models.isError || (models.data?.warning && models.data.models.length === 0))) {
      setRejectedProbeKeys(current => {
        if (current.has(probeKey)) return current;
        const next = new Set(current);
        next.add(probeKey);
        return next;
      });
    }
  }, [effectiveAgentId, effectiveEngine, preferredModel, preferredModelIsCustom, probeKey, rejectedProbeKeys, models.data, models.dataUpdatedAt, models.isError, models.isFetching, models.isPlaceholderData]);

  useEffect(() => {
    if (!effectiveAgentId || !preferredReasoningEffort || effectiveReasoningEffort || models.isFetching || models.isPlaceholderData || awaitingExactCatalog || effectiveEngine === 'herder') return;
    if (models.data && models.dataUpdatedAt > 0 && !models.data.warning) {
      updatePrefs(current => withoutStaleAgentReasoning(current, effectiveAgentId, preferredReasoningEffort, activeModelForReasoning || undefined));
    }
  }, [effectiveAgentId, effectiveEngine, preferredReasoningEffort, effectiveReasoningEffort, activeModelForReasoning, awaitingExactCatalog, models.data, models.dataUpdatedAt, models.isFetching, models.isPlaceholderData]);

  const skills = useQuery({
    queryKey: ['skills', effectiveNodeId ?? 'local', effectiveCwd],
    queryFn: () => api.skills(effectiveCwd || undefined, effectiveNodeId),
    staleTime: 60_000
  });
  const refreshModels = useMutation({
    mutationFn: () => loadAgentModels(effectiveAgentId, queryModel || undefined, true, undefined, effectiveEngine, effectiveNodeId),
    onSuccess: result => qc.setQueryData(agentModelsQueryKey(effectiveAgentId, queryModel || undefined, undefined, effectiveEngine, effectiveNodeId), result),
    onError: err => setError(err instanceof Error ? err.message : String(err))
  });
  const saveExtraModel = useMutation({
    mutationFn: (modelId: string) => api.addAgentExtraModel(effectiveAgentId, modelId),
    onSuccess: (agent, modelId) => {
      clearCachedAgentModels(agent.id);
      // 乐观补入当前模型列表，避免刷新前出现短暂缺失。
      qc.setQueryData(agentModelsQueryKey(agent.id, queryModel || undefined, undefined, effectiveEngine), (current: typeof models.data) => {
        if (!current || current.models.some(item => item.id === modelId)) return current;
        return { ...current, models: [...current.models, { id: modelId, name: modelId }] };
      });
      void qc.invalidateQueries({ queryKey: ['agents'] });
      void qc.invalidateQueries({ queryKey: ['agents-admin'] });
      void qc.invalidateQueries({ queryKey: ['agent-models', agent.id] });
    },
    onError: err => setError(err instanceof Error ? err.message : String(err))
  });
  const pickDirectory = useMutation({
    mutationFn: api.selectDirectory,
    onSuccess: result => updatePrefs(current => withLastUsedWorkspace(current, result.path, effectiveAgentId)),
    onError: err => setError(err instanceof Error ? err.message : String(err))
  });

  const knownDraftModel = Boolean((effectiveModel || selectedAgent?.model)?.trim());
  const modelReadiness = getModelReadiness({
    loaded: models.data !== undefined || knownDraftModel,
    loading: models.data === undefined && !knownDraftModel && (models.isPending || models.isFetching || refreshModels.isPending),
    switching: false,
    failed: models.data === undefined && !knownDraftModel && models.isError
  });

  const attach = async (file: File | Blob): Promise<ComposerReference> => {
    const id = `draft-${++seq.current}`;
    const name = 'name' in file ? file.name : L("（未命名文件）", "(Untitled file)");
    const isImage = file.type.startsWith('image/');
    if (file instanceof File) stashed.current.set(id, file);
    const url = isImage ? URL.createObjectURL(file) : undefined;
    if (url) objectUrls.current.add(url);
    return { id, kind: isImage ? 'image' : 'file', label: name, value: id, ...(url ? { url } : {}) };
  };

  const clearAttachments = () => {
    for (const url of objectUrls.current) URL.revokeObjectURL(url);
    objectUrls.current.clear();
    stashed.current.clear();
  };

  const lastTemplateInsertRef = useRef<{ raw: string; editorText: string } | null>(null);

  useEffect(() => {
    const prevLocale = prevLocaleRef.current;
    prevLocaleRef.current = locale;
    if (prevLocale === locale) return;
    const live = readLiveDraft();
    const lastInsert = lastTemplateInsertRef.current;
    const candidate = lastInsert && live === lastInsert.editorText ? lastInsert.raw : live;
    const translated = translateUnmodifiedBuiltinPrompt(candidate, prevLocale, locale);
    if (!translated) return;
    if (editorRef?.current) {
      editorRef.current.setValue(translated);
      lastTemplateInsertRef.current = { raw: translated, editorText: editorRef.current.getValue() };
    } else {
      setPrompt(translated);
      lastTemplateInsertRef.current = { raw: translated, editorText: translated };
    }
  }, [locale]);

  const useTemplate = (text: string) => {
    if (submittingRef.current || creating) return;
    if (editorRef?.current) {
      editorRef.current.setValue(text);
      lastTemplateInsertRef.current = { raw: text, editorText: editorRef.current.getValue() };
    } else {
      setPrompt(text);
      lastTemplateInsertRef.current = { raw: text, editorText: text };
    }
    // 填入后把焦点送回编辑器，用户可以直接改内容或按 Enter 发送。
    requestAnimationFrame(() => editorRef?.current?.focus());
  };

  const sendToCompanion = (target: NonNullable<typeof companion>, draftPrompt: string) => {
    const draftReferences = references;
    const hasStashedFiles = draftReferences.some(reference => stashed.current.has(reference.id));
    const clientMessageId = createClientMessageId();
    submittingRef.current = true;
    setSubmitPhase(hasStashedFiles ? 'uploading' : 'sending');
    setCreating(true);
    void (async () => {
      try {
        const uploaded = await Promise.all(draftReferences.map(async reference => {
          const file = stashed.current.get(reference.id);
          if (!file) return reference;
          const result = await uploadSessionFile(target.sessionId, file);
          return referenceFromUpload(result, file.type.startsWith('image/'));
        }));
        const message = buildPrompt(draftPrompt, uploaded);
        if (message) {
          setSubmitPhase('sending');
          const sent = await api.send(target.sessionId, message, 'queue', undefined, clientMessageId);
          const existingTasks = qc.getQueryData<Task[]>(['tasks', target.sessionId]);
          const shouldShowInTimeline = startsImmediately(companionSession?.state ?? 'idle', 'queue', existingTasks);
          qc.setQueryData<Task[]>(['tasks', target.sessionId], current => upsertTask(current, sent.task));
          if (shouldShowInTimeline) {
            useDockStore.getState().addPendingSessionMessage(target.sessionId, {
              id: createOptimisticMessageId(),
              prompt: message,
              createdAt: sent.task.createdAt,
              placement: 'timeline',
              taskId: sent.task.id
            });
          }
        }
        void qc.invalidateQueries({ queryKey: ['sessions'] });
        void qc.invalidateQueries({ queryKey: ['tasks', target.sessionId] });
        // 组件可能紧接着卸载：先让 pending 写入失效，别让卸载时的 flush 把已发送内容写回来。
        draftWriter.cancel();
        const draftStorage = getBrowserDraftStorage();
        const liveDraft = readLiveDraft();
        const keptNewDraft = Boolean(liveDraft.trim()) && liveDraft !== draftPrompt;
        if (keptNewDraft) {
          saveSessionDraft(draftStorage, target.sessionId, liveDraft);
          setPrompt(liveDraft);
        } else {
          clearSessionDraft(draftStorage, target.sessionId);
          // 同 SessionPane：prompt 可能本来就是空串，必须直接清编辑器。
          editorRef?.current?.setValue('');
          setPrompt('');
        }
        setReferences([]);
        clearAttachments();
        target.onSent();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        submittingRef.current = false;
        setCreating(false);
        setSubmitPhase(undefined);
      }
    })();
  };

  const companionSession = companion ? sessions.find(item => item.id === companion.sessionId) : undefined;
  const effectivePluginCatalog = useMemo<OutputPluginCatalogItem[]>(
    () => (outputPluginItems?.length ? outputPluginItems : buildFallbackOutputPluginCatalogItems()),
    [outputPluginItems]
  );
  const effectiveGlobalPluginsConfig = useMemo<OutputPluginsGlobalConfig>(
    () => buildEffectiveGlobalPluginsConfig(effectivePluginCatalog, outputPluginsGlobalConfig, askUserQuestionXmlEnabled),
    [effectivePluginCatalog, outputPluginsGlobalConfig, askUserQuestionXmlEnabled]
  );

  const draftOutputPluginOverrides: Record<string, boolean | null> = useMemo(() => {
    if (companion) {
      return companionSession?.outputPlugins ?? (
        typeof companionSession?.askUserQuestionEnabled === 'boolean'
          ? { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: companionSession.askUserQuestionEnabled }
          : {}
      );
    }
    return prefs.outputPlugins ?? (
      typeof prefs.askUserQuestionEnabled === 'boolean'
        ? { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: prefs.askUserQuestionEnabled }
        : {}
    );
  }, [companion, companionSession?.outputPlugins, companionSession?.askUserQuestionEnabled, prefs.outputPlugins, prefs.askUserQuestionEnabled]);

  const composerOutputPlugins = useMemo<ComposerOutputPluginItem[]>(
    () => buildSessionOutputPluginItems(
      effectivePluginCatalog,
      effectiveGlobalPluginsConfig,
      draftOutputPluginOverrides,
      companion ? companionSession?.askUserQuestionEnabled : prefs.askUserQuestionEnabled
    ),
    [effectivePluginCatalog, effectiveGlobalPluginsConfig, draftOutputPluginOverrides, companion, companionSession?.askUserQuestionEnabled, prefs.askUserQuestionEnabled]
  );

  const [switchingCompanionPluginId, setSwitchingCompanionPluginId] = useState<string>();

  const handleSetDraftOutputPlugin = (pluginId: string, next: boolean | null) => {
    setAskJustSwitched(true);
    window.clearTimeout(askSavedTimerRef.current);
    askSavedTimerRef.current = window.setTimeout(() => setAskJustSwitched(false), 900);
    if (companion) {
      const previousSession = qc.getQueryData<Session[]>(['sessions'])?.find(item => item.id === companion.sessionId) ?? companionSession;
      const merged = mergeSessionOutputPluginsPatch(
        previousSession?.outputPlugins,
        { [pluginId]: next },
        previousSession?.askUserQuestionEnabled
      );
      const nextAsk = typeof merged[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID] === 'boolean'
        ? merged[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]
        : null;
      setSwitchingCompanionPluginId(pluginId);
      setSwitchingCompanionAsk(true);
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
        item.id === companion.sessionId
          ? { ...item, outputPlugins: Object.keys(merged).length ? merged : undefined, askUserQuestionEnabled: nextAsk }
          : item
      )));
      void api.setSessionOutputPlugins(companion.sessionId, { [pluginId]: next }).then(updated => {
        setSwitchingCompanionPluginId(undefined);
        setSwitchingCompanionAsk(false);
        qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
          item.id === updated.id ? updated : item
        )));
      }).catch(err => {
        setSwitchingCompanionPluginId(undefined);
        setSwitchingCompanionAsk(false);
        setAskJustSwitched(false);
        qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
          item.id === companion.sessionId && previousSession ? previousSession : item
        )));
        setError(err instanceof Error ? err.message : String(err));
      });
      return;
    }
    const targetPlugin = composerOutputPlugins.find(item => item.id === pluginId);
    // 切回与全局默认一致或显式 null 时移除覆写，自动恢复跟随全局默认。
    const effectiveOverride = next === null || (targetPlugin && next === targetPlugin.globalEnabled) ? undefined : next;
    updatePrefs(current => withDraftOutputPluginOverride(current, pluginId, effectiveOverride));
  };

  const handleResetAllDraftOutputPlugins = () => {
    setAskJustSwitched(true);
    window.clearTimeout(askSavedTimerRef.current);
    askSavedTimerRef.current = window.setTimeout(() => setAskJustSwitched(false), 900);
    if (companion) {
      const resetPatch: Record<string, null> = {};
      for (const item of composerOutputPlugins) {
        if (item.override !== null) resetPatch[item.id] = null;
      }
      if (!Object.keys(resetPatch).length) return;
      const previousSession = companionSession;
      setSwitchingCompanionAsk(true);
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
        item.id === companion.sessionId ? { ...item, outputPlugins: undefined, askUserQuestionEnabled: null } : item
      )));
      void api.setSessionOutputPlugins(companion.sessionId, resetPatch).then(updated => {
        setSwitchingCompanionAsk(false);
        qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
          item.id === updated.id ? updated : item
        )));
      }).catch(err => {
        setSwitchingCompanionAsk(false);
        qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
          item.id === companion.sessionId && previousSession ? previousSession : item
        )));
        setError(err instanceof Error ? err.message : String(err));
      });
      return;
    }
    updatePrefs(current => withoutDraftOutputPluginOverrides(current));
  };

  const submit = (submittedValue: string) => {
    if (submittingRef.current || creating) return;
    setError(undefined);
    if (companion) { sendToCompanion(companion, submittedValue); return; }
    if (!effectiveAgentId) return;
    if (effectiveEngine === 'herder' && herderInstall.isInstalling) {
      setError(L('正在自动安装 Herdr，请稍候完成后再发送…', 'Installing Herdr — please wait for installation to finish before sending…'));
      return;
    }
    if (herderMissing) {
      setError(L('尚未安装 herdr CLI，请先点击下方「一键安装 Herdr」完成安装。', 'herdr CLI is not installed yet. Click "Install Herdr" below first.'));
      return;
    }
    const draftPrompt = submittedValue;
    const draftReferences = references;
    const hasStashedFiles = draftReferences.some(reference => stashed.current.has(reference.id));
    const clientMessageId = createClientMessageId();
    // 提交时同步巩固本次生效的草稿配置（仅本机节点写本地 localStorage 偏好，避免污染本机路径记忆）。
    if (!isRemoteSelected) {
      updatePrefs(current => withConfirmedDraftSubmission(current, {
        agentId: effectiveAgentId,
        cwd: effectiveCwd,
        model: effectiveModel,
        customModel: preferredModelIsCustom,
        reasoningEffort: effectiveReasoningEffort
      }));
    }
    const targetNodeOption = isRemoteSelected && activeNodeDescriptor
      ? { nodeId: activeNodeDescriptor.id, nodeName: activeNodeDescriptor.name }
      : undefined;
    submittingRef.current = true;
    setSubmitPhase('creating');
    setCreating(true);
    void (async () => {
      let session: Session | undefined;
      try {
        const createPayload = buildDraftSessionCreatePayload({
          agentId: effectiveAgentId,
          engine: effectiveEngine,
          cwd: effectiveCwd,
          model: effectiveModel,
          reasoningEffort: effectiveReasoningEffort,
          systemPrompt,
          outputPluginOverrides: draftOutputPluginOverrides,
          orchestratorMode
        });
        let message = '';
        let initialTask: Task | undefined;
        if (!hasStashedFiles) {
          // 无本地待上传附件（绝大多数场景）：合并建会话 + 首条入队为单次请求，
          // 服务端 deferStart 异步预热 driver 并在 ~10ms 内返回，彻底消除串行握手与二次往返延迟。
          message = buildPrompt(draftPrompt, draftReferences);
          const created = await api.create({
            ...createPayload,
            ...(message ? { initialPrompt: message, clientMessageId } : {})
          }, targetNodeOption);
          const { initialTask: serverTask, ...createdSession } = created;
          session = createdSession;
          initialTask = serverTask;
        } else {
          // 携带本地暂存附件：先用 deferStart 极速拿 sessionId（同时后台预热 driver），
          // 并行上传附件后再调用 /send，避免附件上传被 CLI 冷启动阻塞。
          const created = await api.create(createPayload, targetNodeOption);
          const { initialTask: _unused, ...createdSession } = created;
          session = createdSession;
          // create 后立刻按真实 sessionId 落草稿：后续上传/发送失败切进会话时还能恢复输入。
          if (draftPrompt) saveSessionDraft(getBrowserDraftStorage(), session.id, draftPrompt);
          setSubmitPhase('uploading');
          const uploaded = await Promise.all(draftReferences.map(async reference => {
            const file = stashed.current.get(reference.id);
            if (!file) return reference;
            const result = await uploadSessionFile(session!.id, file);
            return referenceFromUpload(result, file.type.startsWith('image/'));
          }));
          message = buildPrompt(draftPrompt, uploaded);
          if (message) {
            setSubmitPhase('sending');
            const sent = await api.send(session.id, message, 'queue', undefined, clientMessageId);
            initialTask = sent.task;
          }
        }
        // 同步写入列表 / 事件 / 任务缓存并交接首条乐观消息：
        // 切进 SessionPane 的第一帧即呈现完整用户气泡 + 启动/处理态，零空白、零骨架屏、零重复气泡。
        qc.setQueryData<Session[]>(['sessions'], current => upsertSessionSnapshot(current, session!));
        qc.setQueryData<DockEvent[]>(['events', session.id], current => current ?? []);
        if (initialTask) {
          qc.setQueryData<Task[]>(['tasks', session.id], current => upsertTask(current, initialTask!));
          if (message) {
            useDockStore.getState().addPendingSessionMessage(session.id, {
              id: createOptimisticMessageId(),
              prompt: message,
              createdAt: initialTask.createdAt,
              placement: 'timeline',
              taskId: initialTask.id
            });
          }
        }
        void qc.invalidateQueries({ queryKey: ['sessions'] });
        if (targetNodeOption) void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
        if (!initialTask) void qc.invalidateQueries({ queryKey: ['tasks', session.id] });
        draftWriter.cancel();
        const draftStorage = getBrowserDraftStorage();
        const liveDraft = readLiveDraft();
        const keptNewDraft = Boolean(liveDraft.trim()) && liveDraft !== draftPrompt;
        if (keptNewDraft) {
          saveSessionDraft(draftStorage, session.id, liveDraft);
          setPrompt(liveDraft);
        } else {
          clearSessionDraft(draftStorage, session.id);
          editorRef?.current?.setValue('');
          setPrompt('');
        }
        setReferences([]);
        setSystemPrompt('');
        setOrchestratorMode('off');
        clearAttachments();
        onCreated(session);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        // 会话已建好但上传/发送失败：先同步进 sessions 缓存再切过去，避免用户丢掉草稿又卡在空白首页。
        if (session) {
          saveSessionDraft(getBrowserDraftStorage(), session.id, readLiveDraft());
          qc.setQueryData<Session[]>(['sessions'], current => upsertSessionSnapshot(current, session!));
          void qc.invalidateQueries({ queryKey: ['sessions'] });
        if (targetNodeOption) void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
          onCreated(session);
        }
      } finally {
        submittingRef.current = false;
        setCreating(false);
        setSubmitPhase(undefined);
      }
    })();
  };

  // my-auto：内容比视口矮时垂直居中；比视口高时自动退化为 0，滚动容器不会把顶部的吉祥物裁掉。
  // min-w-0：这一层是页面横向 flex 的子项，默认 min-width:auto 会被认领卡片里的长路径撑出视口。
  return <div className="relative my-auto w-full min-w-0 max-w-[720px]">
    {hero ?? <div className="flex flex-col items-center text-center">
      <DockMascot size={88}/>
      <h1 className="ui-empty-state ui-hero-title mt-4 text-[22px] font-semibold tracking-[-.02em]">{L("有什么要做的？", "What would you like to build?")}</h1>
    </div>}
    <div className="ui-collapse" data-collapsed={collapsed || undefined} aria-hidden={collapsed || undefined} inert={collapsed}><div className="min-w-0">
    <div className="mt-6">
    {hasRemote && nodes && (
      <div
        data-testid="draft-node-selector"
        role="radiogroup"
        aria-label={L('运行节点', 'Target Node')}
        className="mb-2 flex min-w-0 items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar"
      >
        <span className="inline-flex shrink-0 items-center gap-1 pr-0.5 text-[11.5px] font-medium text-zinc-500">
          <Server size={12} className="text-zinc-400"/>
          <span>{L('运行节点', 'Node')}</span>
        </span>
        {nodes.map(node => {
          const online = node.isLocal || node.status === 'online';
          const selected = selectedNodeId === node.id;
          return (
            <button
              key={node.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={!online || creating}
              data-testid={`draft-node-option-${node.id}`}
              onClick={() => {
                setSelectedNodeId(node.id);
                setSelectedEngineOverride(undefined);
                setError(undefined);
              }}
              className={`ui-press inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 sm:h-7 ${
                selected
                  ? 'border-accent bg-accent text-accent-fg'
                  : 'border-zinc-200/90 bg-canvas text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50'
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  online ? 'bg-emerald-500' : 'bg-zinc-400'
                }`}
              />
              <span className="max-w-[120px] truncate">{node.isLocal ? L('本机', 'Local') : node.name}</span>
              {!online && (
                <span className="text-[10.5px] opacity-75">{L('离线', 'Offline')}</span>
              )}
            </button>
          );
        })}
      </div>
    )}
    <Composer
      draft
      {...(companion ? {
        placeholder: <><span className="hidden sm:inline">{L("跟", "Ask ")}{companion.name}{sendShortcut === 'mod-enter' ? L(`说说要做什么，${modKey}+Enter 发送；它会派侧边会话去办`, ` what to do (${modKey}+Enter to send; it will dispatch side sessions)`) : sendShortcut === 'button-only' ? L("说说要做什么，点击发送按钮发送；它会派侧边会话去办", " what to do (click send button to send; it will dispatch side sessions)") : L("说说要做什么，Enter 发送；它会派侧边会话去办", " what to do (Enter to send; it will dispatch side sessions)")}</span><span className="sm:hidden">{L("跟", "Ask ")}{companion.name}{L("说说要做什么", " what to do")}</span></>,
        sendLabel: L(`交给${companion.name}`, `Send to ${companion.name}`),
        lockedTarget: <span title={L(`消息会发进主会话，由${companion.name}安排`, `Sent to main session for ${companion.name} to coordinate`)} className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-zinc-100 px-2.5 text-[12px] font-medium text-zinc-700"><PawPrint size={12}/>{companion.name}  {L("· 主会话", "· Main")}</span>
      } : {})}
      editorRef={editorRef}
      sessionId=""
      state="idle"
      value={prompt}
      references={references}
      sending={creating}
      sendingLabel={creating ? resolveDraftSubmitLabel(submitPhase, Boolean(companion), locale) : undefined}
      mode="queue"
      queuedTasks={[]}
      skills={skills.data ?? []}
      models={models.data?.models ?? []}
      reasoningEfforts={models.data?.reasoningEfforts ?? []}
      currentModel={effectiveModel || models.data?.defaultModel || selectedAgent?.model}
      currentReasoningEffort={effectiveReasoningEffort || models.data?.defaultReasoningEffort}
      context={{}}
      advertisedCommands={[]}
      modelReadiness={modelReadiness}
      switchingModel={false}
      switchingReasoningEffort={false}
      modelJustSwitched={modelJustSwitched}
      reasoningJustSwitched={reasoningJustSwitched}
      refreshingModels={models.isFetching || refreshModels.isPending}
      agents={usableAgents}
      currentAgentId={companion?.agentId ?? effectiveAgentId}
      onAgentChange={id => {
        if (isRemoteSelected) {
          setRemoteAgentIdByNode(current => ({ ...current, [selectedNodeId]: id }));
        } else {
          updatePrefs(current => withLastUsedAgent(current, id));
        }
        setSelectedEngineOverride(undefined);
        setModelJustSwitched(false);
        setReasoningJustSwitched(false);
      }}
      {...(!companion ? {
        engine: effectiveEngine,
        onEngineChange: setSelectedEngineOverride,
        herderAvailable,
        orchestratorMode,
        onOrchestratorModeChange: setOrchestratorMode,
        allowCustomModel: !isRemoteSelected,
        ...(!isRemoteSelected && effectiveAgentId ? {
          onSaveExtraModel: (modelId: string) => { saveExtraModel.mutate(modelId); },
          savingExtraModel: saveExtraModel.isPending
        } : {})
      } : {})}
      workspace={effectiveCwd}
      onWorkspaceChange={next => {
        if (isRemoteSelected) {
          setRemoteCwdByNode(current => ({ ...current, [selectedNodeId]: next }));
        } else {
          updatePrefs(current => withLastUsedWorkspace(current, next, effectiveAgentId));
        }
      }}
      workspaceSuggestion={defaultWorkspace}
      homeDirectory={homeDirectory}
      workspaceOptions={workspaceOptions}
      directoryPickerAvailable={!isRemoteSelected && Boolean(capabilities.data?.directoryPicker)}
      pickingDirectory={pickDirectory.isPending}
      onPickDirectory={() => pickDirectory.mutate()}
      onAttachFile={attach}
      {...(!companion ? { systemPrompt, onSystemPromptChange: setSystemPrompt } : {})}
      outputPlugins={composerOutputPlugins}
      outputPluginsScope={companion ? 'companion' : 'draft'}
      outputPluginsScopeName={companion?.name}
      switchingOutputPluginId={switchingCompanionPluginId}
      switchingAskUserQuestion={switchingCompanionAsk}
      outputPluginsJustSwitched={askJustSwitched}
      onSetOutputPlugin={handleSetDraftOutputPlugin}
      onResetAllOutputPlugins={handleResetAllDraftOutputPlugins}
      onOpenOutputPluginsCenter={() => openAppDialog('output-plugins')}
      aiContext={() => ({
        field: companion ? L(`发给主小猫「${companion.name}」的指令`, `Instructions for ${companion.name}`) : L("新建会话首条消息", "First message for new session"),
        ...(selectedAgent?.name ? { agentName: selectedAgent.name } : {}),
        ...(effectiveCwd || defaultWorkspace ? { cwd: effectiveCwd || defaultWorkspace } : {}),
        ...(effectiveModel || models.data?.defaultModel ? { model: effectiveModel || models.data?.defaultModel } : {}),
        ...(systemPrompt.trim() ? { extra: L(`会话 System Prompt 摘要：${systemPrompt.trim().slice(0, 300)}`, `Session System Prompt: ${systemPrompt.trim().slice(0, 300)}`) } : {})
      })}
      onChange={setPrompt}
      onReferencesChange={setReferences}
      onModeChange={() => undefined}
      onSubmit={submit}
      onInterrupt={() => undefined}
      onCancelQueued={() => undefined}
      onSteerQueued={() => undefined}
      onEditQueued={() => undefined}
      onModelChange={next => {
        if (effectiveAgentId) {
          const key = `${effectiveNodeId ?? 'local'}\0${effectiveAgentId}\0${next}`;
          setRejectedProbeKeys(current => {
            if (!current.has(key)) return current;
            const copy = new Set(current);
            copy.delete(key);
            return copy;
          });
          if (isRemoteSelected) {
            setRemoteModelByNodeAgent(current => ({ ...current, [remoteAgentKey]: next }));
          } else {
            const isCustom = !(models.data?.models ?? []).some(item => item.id === next);
            if (!isCustom && models.data && !models.data.warning && models.data.models.length > 0) {
              // 将当前已展示的新鲜目录同步写入基础缓存，确保切换 queryKey 后的 initialData 立即包含新模型及其展示名。
              writeCachedAgentModels(effectiveAgentId, undefined, models.data, undefined, Date.now(), effectiveEngine);
            }
            updatePrefs(current => withLastUsedModel(current, effectiveAgentId, next, { custom: isCustom }));
          }
        }
        setModelJustSwitched(true);
        window.clearTimeout(modelSavedTimerRef.current);
        modelSavedTimerRef.current = window.setTimeout(() => setModelJustSwitched(false), 1200);
      }}
      onReasoningEffortChange={next => {
        if (effectiveAgentId) {
          if (isRemoteSelected) {
            setRemoteReasoningByNodeAgent(current => ({ ...current, [remoteAgentKey]: next }));
          } else {
            updatePrefs(current => withLastUsedReasoningEffort(current, effectiveAgentId, next, activeModelForReasoning || undefined));
          }
        }
        setReasoningJustSwitched(true);
        window.clearTimeout(reasoningSavedTimerRef.current);
        reasoningSavedTimerRef.current = window.setTimeout(() => setReasoningJustSwitched(false), 1200);
      }}
      onRefreshModels={() => refreshModels.mutate()}
    />
    {showDraftHerdrBanner && herderStatus && (
      <DraftHerdrInstallBanner
        herderStatus={herderStatus}
        isInstalling={herderInstall.isInstalling}
        liveInstallState={herderInstall.liveInstallState}
        errorMessage={herderInstall.errorMessage}
        justInstalledVersion={herderInstall.justInstalledVersion}
        onInstall={() => herderInstall.install({
          force: false,
          startDaemon: executionEnginesQuery.data?.settings.herder.autoStartServer ?? true
        })}
      />
    )}
    </div>
    {!companion && <PromptTemplates onUse={useTemplate}/>}
    {prompt.length > MAX_DRAFT_CHARS && <p role="status" className="mt-2 text-center text-[12px] text-amber-600">{L("草稿超过", "Draft exceeds ")} {MAX_DRAFT_CHARS.toLocaleString()}  {L("字符，超出部分不会保存，刷新后会丢失。", " chars; the excess will not be saved across refresh.")}</p>}
    {error && <p role="alert" className="mt-2 text-center text-[12px] text-red-600">{error}</p>}
    {references.length > 0 && <p className="mt-2 text-center text-[12px] text-zinc-400">{references.length}  {L("个附件会在", " attachment(s) will upload after ")}{companion ? L("发送", "sending") : L("会话创建", "session creation")}{L("后上传", "")}</p>}
    </div></div>
  </div>;
}
