import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowUp, Folder, FolderOpen, FolderPlus, GitBranch, Home, RefreshCw, Server, X } from 'lucide-react';
import { api, type Agent, type NodeDescriptor, type Project } from './api';
import { CustomSelect, type CustomSelectOption } from './CustomSelect';
import { HoverTooltip } from './HoverTooltip';
import { hasMacDirectoryPicker, desktopProjectPicker } from './desktop-projects';
import { bi, useBi, useLocale } from './i18n';
import { hasRemoteNodes, isRemoteNodeId, LOCAL_NODE_ID, nodeAgentSummaryToFallbackAgent } from './nodes/node-routing';
import { useModalFocusTrap } from './useModalFocusTrap';
import type { Locale } from '@agent-dock/agent-dock-shared';

/** 根据节点列表与当前侧栏筛选，计算导入弹窗预选的真实目标节点（绝不生成虚拟「默认」选项）。 */
export function resolveInitialImportTargetNodeId(
  nodes?: readonly NodeDescriptor[],
  defaultNodeId?: string
): string {
  if (!hasRemoteNodes(nodes)) return LOCAL_NODE_ID;
  if (isRemoteNodeId(defaultNodeId) && nodes?.some(node => node.id === defaultNodeId && node.status === 'online')) {
    return defaultNodeId;
  }
  return LOCAL_NODE_ID;
}

/** 按目标节点操作系统平台生成符合直觉的路径占位示例（Windows / macOS / Linux）。 */
export function resolveImportPathPlaceholder(platform?: string): string {
  if (platform && /^win/i.test(platform)) return 'C:\\Users\\dev\\workspace\\my-project';
  if (platform === 'darwin') return '/Users/dev/workspace/my-project';
  return '/home/user/workspace/my-project';
}

function formatPlatformShort(platform?: string): string | undefined {
  if (!platform) return undefined;
  if (/^win/i.test(platform)) return 'Windows';
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  return platform;
}

/** 生成目标节点下拉选项（仅含真实具体节点，禁止虚拟「默认」项）。 */
export function buildImportNodeOptions(
  nodes: readonly NodeDescriptor[],
  locale: Locale
): CustomSelectOption[] {
  const localNode = nodes.find(node => node.isLocal || node.id === LOCAL_NODE_ID);
  const remoteNodes = nodes.filter(node => !node.isLocal && isRemoteNodeId(node.id));
  const options: CustomSelectOption[] = [
    {
      value: LOCAL_NODE_ID,
      label: bi('本机', 'Local', locale),
      badge: formatPlatformShort(localNode?.capabilities?.platform),
      sublabel: localNode?.capabilities?.hostname || undefined,
      icon: <span aria-hidden="true" className="block h-2 w-2 rounded-full bg-emerald-500"/>
    }
  ];
  for (const node of remoteNodes) {
    const offline = node.status !== 'online';
    const dotClass = node.status === 'online'
      ? 'bg-emerald-500'
      : node.status === 'connecting'
        ? 'bg-amber-500'
        : node.status === 'revoked'
          ? 'bg-red-500'
          : 'bg-zinc-400';
    const statusBadge = node.status === 'online'
      ? formatPlatformShort(node.capabilities?.platform)
      : node.status === 'connecting'
        ? bi('连接中', 'Connecting', locale)
        : node.status === 'revoked'
          ? bi('已吊销', 'Revoked', locale)
          : bi('离线', 'Offline', locale);
    const hostname = node.capabilities?.hostname;
    options.push({
      value: node.id,
      label: node.name,
      badge: statusBadge,
      sublabel: hostname && hostname !== node.name ? hostname : undefined,
      keywords: `${node.id} ${hostname ?? ''} ${node.capabilities?.platform ?? ''}`.trim(),
      disabled: offline,
      icon: <span aria-hidden="true" className={`block h-2 w-2 rounded-full ${dotClass}`}/>
    });
  }
  return options;
}

/**
 * 导入项目（跨平台 & 多节点感知：支持本机与在线远端节点）。
 * 支持可视化浏览目标节点服务器目录（含 Git 仓库标记），也支持直接粘贴绝对路径；
 * 可选填写项目简介/目标与默认 Agent（不锁定单 Agent，项目内仍可随时切换 Codex/Claude/Antigravity）。
 */
export function ImportProjectDialog({
  agents = [],
  nodes,
  defaultNodeId,
  onClose,
  onImported
}: {
  agents?: Agent[];
  nodes?: readonly NodeDescriptor[];
  defaultNodeId?: string;
  onClose(): void;
  onImported(project: Project, duplicate: boolean, targetNodeId?: string): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const panelRef = useRef<HTMLDivElement>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);
  const userEditedPathRef = useRef(false);
  useModalFocusTrap({ panel: panelRef, initial: panelRef, dismissible: true, onDismiss: onClose });
  const picker = hasMacDirectoryPicker() ? desktopProjectPicker() : undefined;
  const hasRemote = hasRemoteNodes(nodes);

  const [selectedNodeId, setSelectedNodeId] = useState<string>(() =>
    resolveInitialImportTargetNodeId(nodes, defaultNodeId)
  );
  const selectedNode = useMemo(
    () => (hasRemote ? nodes?.find(node => node.id === selectedNodeId) : undefined),
    [hasRemote, nodes, selectedNodeId]
  );
  const isRemoteTarget = Boolean(hasRemote && isRemoteNodeId(selectedNodeId) && selectedNode);
  const effectiveNodeId = isRemoteTarget ? selectedNodeId : undefined;
  const targetNodeOffline = Boolean(isRemoteTarget && selectedNode && selectedNode.status !== 'online');
  const targetNodeName = isRemoteTarget ? (selectedNode?.name || selectedNodeId) : L('本机', 'Local');
  const showNativePicker = Boolean(picker && !isRemoteTarget);

  const [path, setPath] = useState('');
  const [browsePath, setBrowsePath] = useState<string | undefined>(undefined);
  const [showBrowser, setShowBrowser] = useState<boolean>(() => isRemoteNodeId(resolveInitialImportTargetNodeId(nodes, defaultNodeId)) || !picker);
  const [description, setDescription] = useState('');
  const [defaultAgentId, setDefaultAgentId] = useState('');
  const [localError, setLocalError] = useState<string>();
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    if (!hasRemote && selectedNodeId !== LOCAL_NODE_ID) {
      setSelectedNodeId(LOCAL_NODE_ID);
    }
  }, [hasRemote, selectedNodeId]);

  const nodeOptions = useMemo(
    () => (hasRemote && nodes ? buildImportNodeOptions(nodes, locale) : []),
    [hasRemote, nodes, locale]
  );

  const remoteAgentsQuery = useQuery({
    queryKey: ['node-agents', effectiveNodeId],
    queryFn: () => api.agentsForNode(effectiveNodeId),
    enabled: Boolean(effectiveNodeId && !targetNodeOffline),
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });

  const targetAgents = useMemo(() => {
    if (!isRemoteTarget) return agents.filter(agent => !agent.disabled);
    if (remoteAgentsQuery.data?.length) return remoteAgentsQuery.data.filter(agent => !agent.disabled);
    return (selectedNode?.capabilities?.agents ?? [])
      .filter(agent => !agent.disabled)
      .map(nodeAgentSummaryToFallbackAgent);
  }, [isRemoteTarget, agents, remoteAgentsQuery.data, selectedNode]);

  const targetPlatform = isRemoteTarget
    ? selectedNode?.capabilities?.platform
    : nodes?.find(node => node.isLocal || node.id === LOCAL_NODE_ID)?.capabilities?.platform;
  const pathPlaceholder = resolveImportPathPlaceholder(targetPlatform);

  const dirsQuery = useQuery({
    queryKey: ['fs-dirs', effectiveNodeId ?? LOCAL_NODE_ID, browsePath ?? '~'],
    queryFn: () => api.listDirs(browsePath, false, effectiveNodeId),
    enabled: showBrowser && !targetNodeOffline,
    retry: false
  });

  useEffect(() => {
    if (!userEditedPathRef.current && !path && dirsQuery.data?.path) {
      setPath(dirsQuery.data.path);
    }
  }, [dirsQuery.data?.path, path]);

  const importProject = useMutation({
    mutationFn: (input: { path: string; description?: string; defaultAgentId?: string; nodeId?: string }) =>
      api.importProject(
        input.path,
        {
          ...(input.description?.trim() ? { description: input.description.trim() } : {}),
          ...(input.defaultAgentId?.trim() ? { defaultAgentId: input.defaultAgentId.trim() } : {})
        },
        input.nodeId
      ),
    onSuccess: (result, vars) => {
      if (isRemoteNodeId(vars.nodeId)) {
        void qc.invalidateQueries({ queryKey: ['node-projects', vars.nodeId] });
      } else {
        void qc.invalidateQueries({ queryKey: ['projects'] });
        void qc.invalidateQueries({ queryKey: ['node-projects', LOCAL_NODE_ID] });
      }
      onImported(result.project, !result.created, vars.nodeId);
      onClose();
    }
  });

  const handleTargetNodeChange = (nextNodeId: string) => {
    if (nextNodeId === selectedNodeId) return;
    userEditedPathRef.current = false;
    setSelectedNodeId(nextNodeId);
    setPath('');
    setBrowsePath(undefined);
    setDefaultAgentId('');
    setLocalError(undefined);
    importProject.reset();
    if (isRemoteNodeId(nextNodeId)) {
      setShowBrowser(true);
    } else {
      setShowBrowser(!picker);
    }
  };

  const error = localError ?? (importProject.error instanceof Error ? importProject.error.message : undefined);

  const submit = (value = path) => {
    if (targetNodeOffline) {
      setLocalError(L(`远端节点「${targetNodeName}」当前离线，无法导入项目`, `Remote node "${targetNodeName}" is offline and cannot import projects`));
      return;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      setLocalError(L('请输入或选择项目路径', 'Please enter or select a project path'));
      pathInputRef.current?.focus();
      pathInputRef.current?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    setLocalError(undefined);
    importProject.mutate({
      path: trimmed,
      description,
      defaultAgentId,
      nodeId: effectiveNodeId
    });
  };

  const pick = async () => {
    if (!showNativePicker || !picker) return;
    setLocalError(undefined);
    setPicking(true);
    try {
      const result = await picker.pickDirectory();
      if (result.canceled) return;
      if (!result.supported) { setLocalError(L('当前桌面端不支持目录选择器，请使用下方目录浏览或手动输入', 'Directory picker unavailable; use the folder browser below')); setShowBrowser(true); return; }
      if (!result.path) { setLocalError(L('没有拿到所选目录，请重试', 'Could not read selected folder; please retry')); return; }
      userEditedPathRef.current = true;
      setPath(result.path);
      setBrowsePath(result.path);
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPicking(false);
    }
  };

  const busy = importProject.isPending || picking;
  return <div className="ui-overlay fixed inset-0 z-[60] grid place-items-center bg-scrim/30 p-2 sm:p-4" onMouseDown={event => { if (event.currentTarget === event.target) onClose(); }}>
    <div ref={panelRef} role="dialog" aria-modal="true" aria-label={L('导入项目', 'Import Project')} data-testid="import-project-dialog" className="ui-dialog flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-[14px] border border-zinc-200 bg-white shadow-[0_24px_80px_rgba(24,24,27,.2)]">
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-zinc-100 px-4">
        <div className="flex min-w-0 items-center gap-2 text-[16px] font-semibold text-zinc-900">
          <FolderPlus size={16} className="shrink-0"/>
          <span className="truncate">{L('导入项目', 'Import Project')}</span>
          {isRemoteTarget && (
            <span data-testid="import-project-target-badge" className="inline-flex max-w-[160px] shrink-0 items-center gap-1 truncate rounded-full border border-sky-200/80 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700">
              <Server size={10} className="shrink-0"/>
              <span className="truncate">{targetNodeName}</span>
            </span>
          )}
        </div>
        <button type="button" onClick={onClose} aria-label={L('关闭', 'Close')} className="ml-auto grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800"><X size={16}/></button>
      </div>
      <div className="space-y-3 overflow-y-auto px-4 py-4">
        {hasRemote && (
          <div>
            <span className="mb-1 block text-[11px] font-medium text-zinc-600">
              {L('目标节点', 'Target Node')} <span className="text-red-500" aria-hidden="true">*</span>
            </span>
            <CustomSelect
              testId="import-project-node-select"
              ariaLabel={L('选择导入目标节点', 'Select target node')}
              value={selectedNodeId}
              onChange={handleTargetNodeChange}
              options={nodeOptions}
              searchable={nodeOptions.length > 6}
              className="h-9 w-full text-[12px] text-zinc-800"
            />
          </div>
        )}

        <p className="text-[12px] leading-5 text-zinc-500" data-testid="import-project-description">
          {isRemoteTarget
            ? L(
                `选择或粘贴远端节点「${targetNodeName}」上的代码目录。导入后会登记到该节点并生成专属的「项目总结看板」，可直接使用该节点的 Agent。`,
                `Pick or paste a project folder on remote node "${targetNodeName}". It will be registered on that node with its own Project Summary Board and remote agents.`
              )
            : L(
                '选择或粘贴本机代码目录。导入后会自动生成该项目专属的「项目总结看板」，并在同一项目下自由使用 Claude / Codex / Antigravity。',
                'Pick or paste a local project folder. Each project gets its own automatic Project Summary Board and supports Claude / Codex / Antigravity sessions.'
              )}
        </p>

        <div>
          <label htmlFor="import-project-path" className="mb-1 block text-[11px] font-medium text-zinc-600">
            {isRemoteTarget ? L(`项目路径（${targetNodeName}）`, `Project Path (${targetNodeName})`) : L('项目路径', 'Project Path')} <span className="text-red-500" aria-hidden="true">*</span>
          </label>
          <div className="flex items-center gap-2">
            <input
              ref={pathInputRef}
              id="import-project-path"
              data-testid="import-project-path-input"
              autoFocus
              value={path}
              onChange={event => {
                userEditedPathRef.current = true;
                setPath(event.target.value);
                setLocalError(undefined);
              }}
              onKeyDown={event => { if (event.key === 'Enter' && !busy) submit(); }}
              placeholder={pathPlaceholder}
              aria-label={L('项目绝对路径', 'Project absolute path')}
              aria-invalid={Boolean(error)}
              spellCheck={false}
              className="h-9 min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[12px] text-zinc-800 outline-none focus:border-zinc-400"
            />
            {showNativePicker && (
              <button type="button" data-testid="import-project-native-picker" disabled={busy} onClick={() => void pick()} className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-60">
                <FolderOpen size={13}/>{L('系统选择', 'Browse')}
              </button>
            )}
            <button
              type="button"
              data-testid="import-project-toggle-browser"
              disabled={targetNodeOffline}
              onClick={() => {
                if (!showBrowser && path.trim()) setBrowsePath(path.trim());
                setShowBrowser(prev => !prev);
              }}
              className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
            >
              <Folder size={13}/>{showBrowser ? L('收起目录', 'Hide') : L('浏览目录', 'Folders')}
            </button>
          </div>
        </div>

        {showBrowser && (
          <div data-testid="import-project-dir-browser" className="overflow-hidden rounded-lg border border-zinc-200 bg-zinc-50/70">
            <div className="flex items-center gap-1.5 border-b border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] text-zinc-600">
              <HoverTooltip content={L('主目录', 'Home')} side="top">
                <button
                  type="button"
                  aria-label={L('主目录', 'Home')}
                  disabled={targetNodeOffline}
                  onClick={() => {
                    const home = dirsQuery.data?.home;
                    setBrowsePath(home);
                    if (home) {
                      userEditedPathRef.current = true;
                      setPath(home);
                    }
                  }}
                  className="grid h-6 w-6 place-items-center rounded hover:bg-zinc-100 disabled:opacity-35"
                >
                  <Home size={12}/>
                </button>
              </HoverTooltip>
              <HoverTooltip content={L('上一级目录', 'Parent folder')} side="top">
                <button
                  type="button"
                  aria-label={L('上一级目录', 'Parent folder')}
                  disabled={targetNodeOffline || !dirsQuery.data?.parent}
                  onClick={() => {
                    const parent = dirsQuery.data?.parent;
                    if (parent) {
                      userEditedPathRef.current = true;
                      setBrowsePath(parent);
                      setPath(parent);
                    }
                  }}
                  className="grid h-6 w-6 place-items-center rounded hover:bg-zinc-100 disabled:opacity-35"
                >
                  <ArrowUp size={12}/>
                </button>
              </HoverTooltip>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-700">{dirsQuery.data?.path ?? browsePath ?? '~'}</span>
              <HoverTooltip content={L('刷新目录', 'Refresh')} side="top">
                <button
                  type="button"
                  aria-label={L('刷新目录', 'Refresh')}
                  disabled={targetNodeOffline}
                  onClick={() => void dirsQuery.refetch()}
                  className="grid h-6 w-6 place-items-center rounded hover:bg-zinc-100 disabled:opacity-35"
                >
                  <RefreshCw size={11} className={dirsQuery.isFetching ? 'animate-spin' : ''}/>
                </button>
              </HoverTooltip>
            </div>
            <div className="max-h-44 overflow-y-auto p-1.5">
              {targetNodeOffline ? (
                <div className="px-2 py-3 text-[12px] text-amber-700">
                  {L(`远端节点「${targetNodeName}」当前离线，无法浏览目录。`, `Remote node "${targetNodeName}" is offline; folder browsing unavailable.`)}
                </div>
              ) : dirsQuery.isError ? (
                <div className="px-2 py-3 text-[12px] text-red-600">
                  {dirsQuery.error instanceof Error ? dirsQuery.error.message : L('读取目录失败', 'Failed to list directory')}
                </div>
              ) : dirsQuery.isLoading ? (
                <div className="px-2 py-3 text-[12px] text-zinc-400">{L('正在读取目录…', 'Loading folders…')}</div>
              ) : (dirsQuery.data?.entries.length ?? 0) === 0 ? (
                <div className="px-2 py-3 text-[12px] text-zinc-400">{L('当前目录下没有子文件夹，可直接导入当前目录。', 'No subfolders here; you can import this directory directly.')}</div>
              ) : (
                <div className="grid grid-cols-1 gap-0.5 sm:grid-cols-2">
                  {dirsQuery.data!.entries.map(entry => (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() => {
                        userEditedPathRef.current = true;
                        setPath(entry.path);
                        setBrowsePath(entry.path);
                        setLocalError(undefined);
                      }}
                      className={`flex items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors ${path === entry.path ? 'bg-zinc-900 text-white' : 'text-zinc-700 hover:bg-zinc-200/70'}`}
                    >
                      <Folder size={12} className={path === entry.path ? 'shrink-0 text-amber-300' : 'shrink-0 text-amber-600'}/>
                      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                      {entry.isGitRepo && (
                        <span className={`inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-medium ${path === entry.path ? 'bg-white/15 text-emerald-200' : 'bg-emerald-50 text-emerald-700'}`}>
                          <GitBranch size={9}/>git
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <span className="mb-1 block text-[11px] font-medium text-zinc-600">{L('默认 Agent（可选）', 'Default Agent (optional)')}</span>
            <CustomSelect
              testId="import-project-agent-select"
              ariaLabel={L('默认 Agent（可选）', 'Default Agent (optional)')}
              value={defaultAgentId}
              onChange={setDefaultAgentId}
              loading={isRemoteTarget && remoteAgentsQuery.isLoading && targetAgents.length === 0}
              options={[
                { value: '', label: L('不固定（每次新建会话时选择）', 'Any (choose per session)') },
                ...targetAgents.map(agent => ({ value: agent.id, label: agent.name }))
              ]}
              className="h-9 w-full text-[12px] text-zinc-800"
            />
          </div>
          <div>
            <label htmlFor="import-project-description-input" className="mb-1 block text-[11px] font-medium text-zinc-600">{L('项目简介 / 目标（可选）', 'Project Goal / Notes (optional)')}</label>
            <input
              id="import-project-description-input"
              value={description}
              onChange={event => setDescription(event.target.value)}
              placeholder={L('如：一期重构支付与飞书接入', 'e.g. Phase 1 payment refactor & Lark integration')}
              className="h-9 w-full rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] text-zinc-800 outline-none focus:border-zinc-400"
            />
          </div>
        </div>

        {error && <div role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] leading-5 text-red-700"><AlertTriangle size={13} className="mt-0.5 shrink-0"/><span className="min-w-0 break-words">{error}</span></div>}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="h-8 rounded-lg px-3 text-[12px] text-zinc-600 hover:bg-zinc-100">{L('取消', 'Cancel')}</button>
          <button type="button" data-testid="import-project-submit" disabled={busy || targetNodeOffline} onClick={() => submit()} className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white hover:bg-zinc-800 disabled:opacity-50">{importProject.isPending ? L('导入中…', 'Importing…') : L('导入并打开看板', 'Import & Open Board')}</button>
        </div>
      </div>
    </div>
  </div>;
}
