import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Eye,
  FolderGit2,
  FolderOpen,
  Home,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Trash2
} from 'lucide-react';
import { Checkbox, Input, Segmented, Switch } from 'antd';
import {
  CWD_POLICY_EXTRA_GUIDANCE_MAX_CHARS,
  CWD_POLICY_MAX_WORKSPACES,
  getEnabledWorkspaces,
  renderCwdPolicyPrompt,
  slugifyWorkspaceId,
  type AssistantCwdPolicy,
  type CwdPolicyWarning,
  type SideTaskDefaultCwdMode,
  type WorkspaceRouteHint
} from '@agent-dock/agent-dock-shared';
import { api, type Project } from './api';
import { Disclosure } from './Disclosure';
import { HoverTooltip } from './HoverTooltip';
import { Spinner } from './Loaders';
import { useBi, useLocale } from './i18n';
import { useApproxTokens } from './token-count';
import { InlineFieldError, RequiredMark, SettingsDirtyBar, SettingsDisclosureSection } from './settings/SettingsPrimitives';
import { focusInvalidField } from './settings/form-validation';
import { useSettingsDeepLink, useSettingsDirtyGuard } from './settings/settings-context';
import {
  cloneCwdPolicy,
  createBlankWorkspaceHint,
  createWorkspaceHintFromProject,
  DEFAULT_CWD_POLICY,
  formatAliasesInput,
  parseAliasesInput,
  prepareCwdPolicyPayload,
  reorderWorkspaces,
  validateCwdPolicyDraft,
  type CwdDraftValidationIssue
} from './side-task-cwd-policy';

const labelClass = 'text-[11.5px] font-medium text-zinc-700';
const hintClass = 'text-[11.5px] leading-[1.45] text-zinc-400';

interface WorkspaceRouteCardProps {
  workspace: WorkspaceRouteHint;
  index: number;
  total: number;
  defaultExpanded?: boolean;
  forceExpandNonce?: number;
  directoryPickerAvailable: boolean;
  serverWarnings: CwdPolicyWarning[];
  validationIssues: CwdDraftValidationIssue[];
  onChange(patch: Partial<WorkspaceRouteHint>): void;
  onNameChange(name: string): void;
  onIdChange(id: string): void;
  onMove(direction: -1 | 1): void;
  onDelete(): void;
}

function WorkspaceRouteCard({
  workspace,
  index,
  total,
  defaultExpanded = false,
  forceExpandNonce,
  directoryPickerAvailable,
  serverWarnings,
  validationIssues,
  onChange,
  onNameChange,
  onIdChange,
  onMove,
  onDelete
}: WorkspaceRouteCardProps) {
  const L = useBi();
  const [aliasesDraft, setAliasesDraft] = useState(() => formatAliasesInput(workspace.aliases));
  const [expanded, setExpanded] = useState(defaultExpanded || validationIssues.length > 0);
  const serializedAliases = useMemo(() => formatAliasesInput(workspace.aliases), [workspace.aliases]);

  useEffect(() => {
    if (validationIssues.length > 0) setExpanded(true);
  }, [validationIssues.length]);

  useEffect(() => {
    if (forceExpandNonce) setExpanded(true);
  }, [forceExpandNonce]);

  const hasNameIssue = validationIssues.some(issue => issue.field === 'name');
  const hasIdIssue = validationIssues.some(issue => issue.field === 'id');
  const hasPathIssue = validationIssues.some(issue => issue.field === 'path');
  const hasAliasesIssue = validationIssues.some(issue => issue.field === 'aliases');

  useEffect(() => {
    if (parseAliasesInput(aliasesDraft).join('\u0000') !== (workspace.aliases ?? []).join('\u0000')) {
      setAliasesDraft(serializedAliases);
    }
  }, [serializedAliases, workspace.aliases, aliasesDraft]);

  const pickDirectory = useMutation({
    mutationFn: api.selectDirectory,
    onSuccess: result => {
      if (result.path) onChange({ path: result.path });
    }
  });

  return (
    <div
      data-testid={`cwd-workspace-card-${workspace.id || index}`}
      className={`rounded-xl border transition-colors ${
        workspace.enabled
          ? 'border-zinc-200 bg-white'
          : 'border-zinc-200/75 bg-zinc-50/75 opacity-80'
      }`}
    >
      <div className={`flex flex-wrap items-center gap-2 px-3 py-2 ${expanded ? 'border-b border-zinc-100' : ''}`}>
        <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-md bg-zinc-100 px-1.5 font-mono text-[10.5px] font-semibold tabular-nums text-zinc-500">
          #{index + 1}
        </span>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            disabled={index === 0}
            onClick={() => onMove(-1)}
            aria-label={L('上移工作区优先级', 'Move workspace up')}
            data-testid={`cwd-workspace-up-${index}`}
            className="grid h-10 w-10 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-30 sm:h-6 sm:w-6"
          >
            <ChevronUp size={15} className="sm:h-[13px] sm:w-[13px]"/>
          </button>
          <button
            type="button"
            disabled={index === total - 1}
            onClick={() => onMove(1)}
            aria-label={L('下移工作区优先级', 'Move workspace down')}
            data-testid={`cwd-workspace-down-${index}`}
            className="grid h-10 w-10 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-30 sm:h-6 sm:w-6"
          >
            <ChevronDown size={15} className="sm:h-[13px] sm:w-[13px]"/>
          </button>
        </div>

        <button
          type="button"
          aria-expanded={expanded}
          data-testid={`cwd-workspace-expand-${index}`}
          onClick={() => setExpanded(prev => !prev)}
          className="flex min-h-[36px] min-w-0 flex-1 flex-wrap items-center gap-1.5 rounded-md px-1 text-left transition-colors hover:bg-zinc-50 sm:min-h-0"
        >
          <ChevronRight size={13} className={`shrink-0 text-zinc-400 transition-transform ${expanded ? 'rotate-90 text-zinc-700' : ''}`}/>
          <span className="truncate text-[12.5px] font-medium text-zinc-900">
            {workspace.name.trim() || workspace.id.trim() || L('未命名工作区', 'Unnamed workspace')}
          </span>
          <code className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-zinc-700">
            {workspace.id.trim() || L('未命名', 'unnamed')}
          </code>
          {!expanded && workspace.path.trim() && (
            <span className="max-w-[220px] truncate font-mono text-[11px] text-zinc-400">
              {workspace.path.trim()}
            </span>
          )}
        </button>

        {serverWarnings.map((warning, warnIdx) => (
          <HoverTooltip key={warnIdx} content={warning.message}>
            <span
              data-testid={`cwd-workspace-warning-${workspace.id || index}`}
              className="inline-flex max-w-[240px] items-center gap-1 truncate rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10.5px] font-medium text-amber-700"
            >
              <AlertTriangle size={10} className="shrink-0"/>
              <span className="truncate">{warning.message}</span>
            </span>
          </HoverTooltip>
        ))}

        <div className="ml-auto flex items-center gap-2">
          <Switch
            className="shrink-0"
            size="small"
            checked={workspace.enabled}
            aria-label={L(`启用工作区 ${workspace.name || workspace.id}`, `Enable workspace ${workspace.name || workspace.id}`)}
            data-testid={`cwd-workspace-toggle-${index}`}
            onChange={checked => onChange({ enabled: checked })}
          />

          <button
            type="button"
            onClick={onDelete}
            aria-label={L('删除工作区', 'Delete workspace')}
            data-testid={`cwd-workspace-delete-${index}`}
            className="grid h-10 w-10 place-items-center rounded text-zinc-400 hover:bg-red-50 hover:text-red-600 sm:h-6 sm:w-6"
          >
            <Trash2 size={15} className="sm:h-[13px] sm:w-[13px]"/>
          </button>
        </div>
      </div>

      <Disclosure open={expanded}>
      <div className="space-y-2.5 p-3">
        <div className="grid gap-2.5 sm:grid-cols-2">
          <div>
            <div className="flex h-5 items-center">
              <label className={labelClass}>{L('工作区名称', 'Display Name')}<RequiredMark/></label>
            </div>
            <Input
              size="middle"
              className="mt-1 text-[12px]"
              status={hasNameIssue ? 'error' : undefined}
              maxLength={80}
              value={workspace.name}
              placeholder={L('例如：AgentDock 主仓', 'e.g. AgentDock Repo')}
              aria-label={L('工作区名称', 'Workspace Name')}
              data-testid={`cwd-workspace-name-${index}`}
              data-validation-field={`cwd-workspace-name-${index}`}
              onChange={event => onNameChange(event.target.value)}
            />
          </div>
          <div>
            <div className="flex h-5 items-center justify-between gap-1">
              <label className={labelClass}>{L('标识 ID', 'Workspace ID')}<RequiredMark/></label>
              <span className="font-mono text-[10.5px] text-zinc-400">a-z 0-9 - _</span>
            </div>
            <Input
              size="middle"
              className="mt-1 font-mono text-[12px]"
              status={hasIdIssue ? 'error' : undefined}
              maxLength={48}
              value={workspace.id}
              placeholder="agent-dock"
              aria-label={L('工作区标识 ID', 'Workspace ID')}
              data-testid={`cwd-workspace-id-${index}`}
              data-validation-field={`cwd-workspace-id-${index}`}
              onChange={event => onIdChange(event.target.value)}
            />
          </div>
        </div>

        <div>
          <label className={labelClass}>{L('目录绝对路径（--cwd 目标）', 'Directory Path (--cwd target)')}<RequiredMark/></label>
          <div className="mt-1 flex items-center gap-1.5">
            <Input
              size="middle"
              className="flex-1 font-mono text-[12px]"
              status={hasPathIssue ? 'error' : undefined}
              maxLength={500}
              value={workspace.path}
              placeholder={L('例如：/Users/you/workspace/repo-a 或 ~', 'e.g. /Users/you/workspace/repo-a or ~')}
              aria-label={L('工作区路径', 'Workspace Path')}
              data-testid={`cwd-workspace-path-${index}`}
              data-validation-field={`cwd-workspace-path-${index}`}
              onChange={event => onChange({ path: event.target.value })}
            />
            {directoryPickerAvailable && (
              <button
                type="button"
                disabled={pickDirectory.isPending}
                onClick={() => pickDirectory.mutate()}
                aria-label={L('选择本地目录', 'Browse directory')}
                className="grid h-11 w-11 shrink-0 place-items-center rounded-lg border border-zinc-200 bg-white text-zinc-500 hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40 sm:h-8 sm:w-8"
              >
                {pickDirectory.isPending ? <RefreshCw size={14} className="animate-spin"/> : <FolderOpen size={14}/>}
              </button>
            )}
          </div>
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2">
          <div>
            <label className={labelClass}>{L('适用场景（SuperAgent 选目录依据）', 'When to Use (SuperAgent routing criteria)')}</label>
            <Input
              size="middle"
              className="mt-1 text-[12px]"
              maxLength={300}
              value={workspace.when}
              placeholder={L('例如：AgentDock 前后端开发、CLI 改造与测试', 'e.g. Frontend/backend development, CLI features, tests')}
              aria-label={L('适用场景', 'When to Use')}
              data-testid={`cwd-workspace-when-${index}`}
              onChange={event => onChange({ when: event.target.value })}
            />
          </div>
          <div>
            <label className={labelClass}>{L('别名关键词（可选，逗号分隔，用于路径错配检测）', 'Aliases (optional, comma-separated for mismatch hints)')}</label>
            <Input
              size="middle"
              className="mt-1 text-[12px]"
              status={hasAliasesIssue ? 'error' : undefined}
              maxLength={240}
              value={aliasesDraft}
              placeholder={L('例如：agentdock, 主仓, daemon', 'e.g. agentdock, backend, api')}
              aria-label={L('别名关键词', 'Aliases')}
              data-testid={`cwd-workspace-aliases-${index}`}
              data-validation-field={`cwd-workspace-aliases-${index}`}
              onChange={event => {
                const raw = event.target.value;
                setAliasesDraft(raw);
                const parsed = parseAliasesInput(raw);
                onChange({ aliases: parsed.length ? parsed : undefined });
              }}
            />
          </div>
        </div>

        {validationIssues.length > 0 && (
          <div className="space-y-0.5 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11.5px] text-red-700">
            {validationIssues.map((issue, issueIdx) => (
              <div key={issueIdx} className="flex items-center gap-1.5">
                <AlertTriangle size={11} className="shrink-0"/>
                <span>{L(issue.zh, issue.en)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      </Disclosure>
    </div>
  );
}

/**
 * 侧边任务默认目录与工作区目录路由编辑器（Issue #74）。
 * 默认继承主会话工作目录，支持按需切换中性主目录（~）或自定义默认目录，
 * 维护可编辑的已知工作区目录路由表与路径错配提醒，并实时预览 `<agentdock-directory-routing>`。
 */
export function SideTaskCwdPolicyPanel({ mainCwd }: { mainCwd?: string }) {
  const L = useBi();
  const locale = useLocale();
  const queryClient = useQueryClient();

  const policyQuery = useQuery({
    queryKey: ['assistant-cwd-policy'],
    queryFn: api.assistantCwdPolicy,
    refetchOnWindowFocus: false
  });
  const projectsQuery = useQuery({
    queryKey: ['projects'],
    queryFn: api.projects,
    staleTime: 60_000,
    refetchOnWindowFocus: false
  });
  const capabilitiesQuery = useQuery({
    queryKey: ['system-capabilities'],
    queryFn: api.systemCapabilities,
    staleTime: 300_000,
    refetchOnWindowFocus: false
  });

  const [draft, setDraft] = useState<AssistantCwdPolicy>(() => cloneCwdPolicy(DEFAULT_CWD_POLICY));
  const [hydrated, setHydrated] = useState(false);
  const [copiedPreview, setCopiedPreview] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string }>();
  const [newlyAddedRowKey, setNewlyAddedRowKey] = useState<string>();
  const [forcedExpand, setForcedExpand] = useState<{ index: number; nonce: number }>();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const { deepLink } = useSettingsDeepLink('automation');

  useEffect(() => {
    if (deepLink?.expandAdvancedGroup === 'cwd-advanced') setAdvancedOpen(true);
  }, [deepLink?.expandAdvancedGroup, deepLink?.nonce]);

  const rowKeysRef = useRef<string[]>([]);
  const manualIdKeysRef = useRef<Set<string>>(new Set());
  const nextRowKeyRef = useRef(1);

  const syncRowKeys = (workspaces: readonly WorkspaceRouteHint[], markIdsManual: boolean) => {
    const keys = workspaces.map(() => `wk_${nextRowKeyRef.current++}`);
    rowKeysRef.current = keys;
    manualIdKeysRef.current = markIdsManual ? new Set(keys) : new Set();
  };

  useEffect(() => {
    if (!policyQuery.data || hydrated) return;
    const loaded = cloneCwdPolicy(policyQuery.data.policy);
    syncRowKeys(loaded.workspaces, true);
    setDraft(loaded);
    setHydrated(true);
  }, [policyQuery.data, hydrated]);

  while (rowKeysRef.current.length < draft.workspaces.length) {
    rowKeysRef.current.push(`wk_${nextRowKeyRef.current++}`);
  }
  if (rowKeysRef.current.length > draft.workspaces.length) {
    rowKeysRef.current.length = draft.workspaces.length;
  }

  const homeDirectory = policyQuery.data?.homeDirectory ?? capabilitiesQuery.data?.homeDirectory ?? '~';
  const directoryPickerAvailable = Boolean(capabilitiesQuery.data?.directoryPicker);
  const enabledWorkspaces = useMemo(() => getEnabledWorkspaces(draft), [draft]);
  const preparedPayload = useMemo(() => prepareCwdPolicyPayload(draft), [draft]);
  const validationIssues = useMemo(() => validateCwdPolicyDraft(draft), [draft]);
  const globalIssues = useMemo(
    () => validationIssues.filter(issue => issue.workspaceIndex === undefined),
    [validationIssues]
  );

  const effectiveDefaultPreview = useMemo(() => {
    if (draft.defaultCwdMode === 'custom') {
      return draft.defaultSideTaskCwd?.trim() || homeDirectory;
    }
    if (draft.defaultCwdMode === 'inherit_main') {
      return mainCwd?.trim() || policyQuery.data?.effectiveDefaultCwd || homeDirectory;
    }
    return homeDirectory;
  }, [draft.defaultCwdMode, draft.defaultSideTaskCwd, homeDirectory, mainCwd, policyQuery.data?.effectiveDefaultCwd]);

  const liveRenderedPrompt = useMemo(
    () => renderCwdPolicyPrompt(preparedPayload, {
      effectiveDefaultCwd: effectiveDefaultPreview,
      homeDirectory
    }),
    [preparedPayload, effectiveDefaultPreview, homeDirectory]
  );
  const previewTokens = useApproxTokens(liveRenderedPrompt, locale);

  const serverWarnings = policyQuery.data?.warnings ?? [];
  const globalWarnings = useMemo(
    () => serverWarnings.filter(warning => !warning.workspaceId),
    [serverWarnings]
  );

  const importableProjects = useMemo(() => {
    const existingPaths = new Set(draft.workspaces.map(ws => ws.path.trim().replace(/[\\/]+$/, '')));
    const normalizedHome = homeDirectory.replace(/[\\/]+$/, '');
    return (projectsQuery.data ?? [])
      .filter(project => {
        const normalized = project.cwd.trim().replace(/[\\/]+$/, '');
        return Boolean(normalized) && normalized !== normalizedHome && !existingPaths.has(normalized);
      })
      .slice(0, 8);
  }, [projectsQuery.data, draft.workspaces, homeDirectory]);

  const updateDraft = (updater: (current: AssistantCwdPolicy) => AssistantCwdPolicy) => {
    setDraft(current => updater(current));
    setFeedback(undefined);
  };

  const pickDefaultDirectory = useMutation({
    mutationFn: api.selectDirectory,
    onSuccess: result => {
      if (result.path) {
        updateDraft(current => ({ ...current, defaultCwdMode: 'custom', defaultSideTaskCwd: result.path }));
      }
    }
  });

  const handleAddWorkspace = () => {
    const created = createBlankWorkspaceHint(draft.workspaces, locale);
    const rowKey = `wk_${nextRowKeyRef.current++}`;
    rowKeysRef.current = [...rowKeysRef.current, rowKey];
    setNewlyAddedRowKey(rowKey);
    updateDraft(current => ({ ...current, workspaces: [...current.workspaces, created] }));
  };

  const handleImportProject = (project: Project) => {
    if (draft.workspaces.length >= CWD_POLICY_MAX_WORKSPACES) return;
    const created = createWorkspaceHintFromProject(project, draft.workspaces, locale);
    const rowKey = `wk_${nextRowKeyRef.current++}`;
    rowKeysRef.current = [...rowKeysRef.current, rowKey];
    manualIdKeysRef.current.add(rowKey);
    setNewlyAddedRowKey(rowKey);
    updateDraft(current => ({ ...current, workspaces: [...current.workspaces, created] }));
  };

  const handleUpdateWorkspace = (index: number, patch: Partial<WorkspaceRouteHint>) => {
    updateDraft(current => ({
      ...current,
      workspaces: current.workspaces.map((item, idx) => (idx === index ? { ...item, ...patch } : item))
    }));
  };

  const handleWorkspaceNameChange = (index: number, nextName: string) => {
    const rowKey = rowKeysRef.current[index];
    const shouldAutoSlug = Boolean(rowKey && !manualIdKeysRef.current.has(rowKey));
    updateDraft(current => {
      const oldId = current.workspaces[index]?.id ?? '';
      const otherIds = current.workspaces.filter((_, idx) => idx !== index).map(ws => ws.id);
      const nextId = shouldAutoSlug ? slugifyWorkspaceId(nextName, otherIds, oldId || 'workspace') : oldId;
      return {
        ...current,
        workspaces: current.workspaces.map((ws, idx) => (
          idx === index ? { ...ws, name: nextName, id: nextId } : ws
        ))
      };
    });
  };

  const handleWorkspaceIdChange = (index: number, nextId: string) => {
    const rowKey = rowKeysRef.current[index];
    if (rowKey) manualIdKeysRef.current.add(rowKey);
    updateDraft(current => ({
      ...current,
      workspaces: current.workspaces.map((ws, idx) => (
        idx === index ? { ...ws, id: nextId } : ws
      ))
    }));
  };

  const handleMoveWorkspace = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= draft.workspaces.length) return;
    const nextKeys = [...rowKeysRef.current];
    const [movedKey] = nextKeys.splice(index, 1);
    if (movedKey) nextKeys.splice(target, 0, movedKey);
    rowKeysRef.current = nextKeys;
    updateDraft(current => ({
      ...current,
      workspaces: reorderWorkspaces(current.workspaces, index, target)
    }));
  };

  const handleDeleteWorkspace = (index: number) => {
    const removedKey = rowKeysRef.current[index];
    if (removedKey) manualIdKeysRef.current.delete(removedKey);
    rowKeysRef.current = rowKeysRef.current.filter((_, idx) => idx !== index);
    updateDraft(current => ({
      ...current,
      workspaces: current.workspaces.filter((_, idx) => idx !== index)
    }));
  };

  const saveMutation = useMutation({
    mutationFn: () => api.saveAssistantCwdPolicy(preparedPayload),
    onSuccess: result => {
      const saved = cloneCwdPolicy(result.policy);
      syncRowKeys(saved.workspaces, true);
      setDraft(saved);
      setNewlyAddedRowKey(undefined);
      queryClient.setQueryData(['assistant-cwd-policy'], result);
      const message = L(
        '目录路由策略已保存，主会话下一轮将立即热生效（无需重启或交接）。',
        'Directory routing policy saved — hot-reloaded on the next main-session turn (no restart needed).'
      );
      setFeedback({ ok: true, message });
    },
    onError: error => {
      const message = error instanceof Error ? error.message : String(error);
      setFeedback({ ok: false, message });
    }
  });

  const resetMutation = useMutation({
    mutationFn: () => api.resetAssistantCwdPolicy(),
    onSuccess: result => {
      const resetPolicy = cloneCwdPolicy(result.policy);
      syncRowKeys(resetPolicy.workspaces, true);
      setDraft(resetPolicy);
      setNewlyAddedRowKey(undefined);
      queryClient.setQueryData(['assistant-cwd-policy'], result);
      const message = L(
        '已恢复默认目录策略（未传 --cwd 时默认继承主会话工作目录）。',
        'Reset to default directory policy (inherits the main session directory when --cwd is omitted).'
      );
      setFeedback({ ok: true, message });
    },
    onError: error => {
      const message = error instanceof Error ? error.message : String(error);
      setFeedback({ ok: false, message });
    }
  });

  const handleCopyPreview = async () => {
    if (!liveRenderedPrompt || typeof navigator === 'undefined' || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(liveRenderedPrompt);
      setCopiedPreview(true);
      window.setTimeout(() => setCopiedPreview(false), 1_800);
    } catch { /* ignore clipboard errors in restricted contexts */ }
  };

  const statusBadge = useMemo(() => {
    if (draft.defaultCwdMode === 'custom') {
      return {
        tone: 'emerald' as const,
        label: L(`自定义默认目录 · ${enabledWorkspaces.length} 个工作区`, `Custom Default · ${enabledWorkspaces.length} workspace(s)`)
      };
    }
    if (draft.defaultCwdMode === 'home') {
      return {
        tone: 'emerald' as const,
        label: enabledWorkspaces.length > 0
          ? L(`中性主目录 (~) · ${enabledWorkspaces.length} 个工作区`, `Neutral Home (~) · ${enabledWorkspaces.length} workspace(s)`)
          : L('中性主目录 (~)', 'Neutral Home (~)')
      };
    }
    return {
      tone: 'emerald' as const,
      label: enabledWorkspaces.length > 0
        ? L(`继承主会话目录（默认）· ${enabledWorkspaces.length} 个工作区`, `Inherit Main CWD (Default) · ${enabledWorkspaces.length} workspace(s)`)
        : L('继承主会话目录（默认）', 'Inherit Main CWD (Default)')
    };
  }, [draft.defaultCwdMode, enabledWorkspaces.length, L]);

  const baselineSnapshot = useMemo(
    () => JSON.stringify(prepareCwdPolicyPayload(policyQuery.data?.policy ?? DEFAULT_CWD_POLICY)),
    [policyQuery.data?.policy]
  );
  const draftSnapshot = useMemo(() => JSON.stringify(preparedPayload), [preparedPayload]);
  const dirty = hydrated && draftSnapshot !== baselineSnapshot;
  const canSave = validationIssues.length === 0 && !saveMutation.isPending && !resetMutation.isPending;

  const handleDiscard = () => {
    const baseline = cloneCwdPolicy(policyQuery.data?.policy ?? DEFAULT_CWD_POLICY);
    syncRowKeys(baseline.workspaces, true);
    setDraft(baseline);
    setNewlyAddedRowKey(undefined);
    setFeedback(undefined);
  };

  const handleLocateInvalidSave = () => {
    const issue = validationIssues[0];
    if (!issue) return;
    if (issue.workspaceIndex !== undefined) {
      const idx = issue.workspaceIndex;
      setForcedExpand({ index: idx, nonce: Date.now() });
      const fieldId = issue.field === 'name'
        ? `cwd-workspace-name-${idx}`
        : issue.field === 'id'
          ? `cwd-workspace-id-${idx}`
          : issue.field === 'aliases'
            ? `cwd-workspace-aliases-${idx}`
            : `cwd-workspace-path-${idx}`;
      focusInvalidField({ fieldId });
      return;
    }
    if (issue.field === 'defaultSideTaskCwd') {
      focusInvalidField({ fieldId: 'cwd-custom-default' });
      return;
    }
    if (issue.field === 'extraGuidance') {
      setAdvancedOpen(true);
      focusInvalidField({ fieldId: 'cwd-extra-guidance' });
      return;
    }
    focusInvalidField({ fieldId: 'cwd-global-issues' });
  };

  useSettingsDirtyGuard('side-task-cwd', {
    dirty,
    label: L('侧边任务默认目录与目录路由', 'Side-Task Directory Routing'),
    onSave: async () => {
      if (!canSave) {
        handleLocateInvalidSave();
        return false;
      }
      try {
        await saveMutation.mutateAsync();
        return true;
      } catch {
        return false;
      }
    },
    onDiscard: handleDiscard
  });

  const defaultCwdIssue = validationIssues.find(issue => issue.workspaceIndex === undefined && issue.field === 'defaultSideTaskCwd');

  const firstIssueReason = validationIssues[0]
    ? L(validationIssues[0].zh, validationIssues[0].en)
    : undefined;
  const advancedCustomizedCount = (draft.extraGuidance?.trim() ? 1 : 0);

  return (
    <section
      data-testid="side-task-cwd-policy"
      data-settings-field="subtask-cwd-policy"
      className="scroll-mt-4 border-t border-zinc-100 px-4 py-4 sm:px-5"
    >

      {/* Section header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <FolderGit2 size={14} className="shrink-0 text-accent"/>
            <h4 className="text-[13.5px] font-semibold tracking-[-.01em] text-zinc-900">
              {L('侧边任务默认目录与目录路由', 'Side-Task Default Directory & Workspace Routing')}
            </h4>
            <span
              data-testid="cwd-policy-status-badge"
              className="text-[11.5px] text-zinc-400"
            >
              {statusBadge.label}
            </span>
          </div>
          <p className="mt-0.5 text-[12px] leading-5 text-zinc-500">
            {L(
              '设置侧边任务默认工作目录，按需登记常用项目以便自动分派。',
              'Choose the default directory for side tasks and optionally register common workspaces.'
            )}
          </p>
        </div>
      </div>

      {policyQuery.isLoading ? (
        <div className="mt-3 flex items-center gap-2 py-4 text-[12px] text-zinc-400">
          <Spinner size={13}/>
          <span>{L('正在读取目录策略…', 'Loading directory policy…')}</span>
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          {/* Default Side-Task Directory */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-zinc-700">
                {L('默认侧边目录', 'Default Directory')}
              </span>
              <span
                data-testid="cwd-effective-default"
                title={effectiveDefaultPreview}
                className="inline-flex max-w-[260px] items-center gap-1 truncate font-mono text-[11px] text-zinc-400"
              >
                {draft.defaultCwdMode === 'home'
                  ? <Home size={11} className="shrink-0"/>
                  : <FolderOpen size={11} className="shrink-0"/>}
                <span className="truncate">{effectiveDefaultPreview}</span>
              </span>
            </div>

            <Segmented
              block
              value={draft.defaultCwdMode}
              data-testid="cwd-default-mode"
              onChange={value => {
                const nextMode = value as SideTaskDefaultCwdMode;
                updateDraft(current => ({
                  ...current,
                  defaultCwdMode: nextMode,
                  ...(nextMode === 'custom' && !current.defaultSideTaskCwd?.trim()
                    ? { defaultSideTaskCwd: mainCwd || homeDirectory }
                    : {})
                }));
              }}
              options={[
                {
                  value: 'inherit_main',
                  label: <>
                    <span className="sm:hidden">{L('继承主目录', 'Inherit Main')}</span>
                    <span className="hidden sm:inline">{L('继承主会话目录', 'Inherit Main CWD')}</span>
                  </>
                },
                {
                  value: 'home',
                  label: <>
                    <span className="sm:hidden">{L('主目录 (~)', 'Home (~)')}</span>
                    <span className="hidden sm:inline">{L('中性主目录 (~)', 'Neutral Home (~)')}</span>
                  </>
                },
                {
                  value: 'custom',
                  label: <>
                    <span className="sm:hidden">{L('自定义', 'Custom')}</span>
                    <span className="hidden sm:inline">{L('自定义目录', 'Custom')}</span>
                  </>
                }
              ]}
            />

            {draft.defaultCwdMode === 'custom' && (
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label className={labelClass}>{L('自定义默认目录', 'Custom Directory')}<RequiredMark/></label>
                  <button
                    type="button"
                    onClick={() => updateDraft(current => ({ ...current, defaultSideTaskCwd: '~' }))}
                    className="min-h-[36px] rounded px-2 text-[12px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 sm:min-h-0 sm:px-0 sm:text-[11px] sm:hover:bg-transparent"
                  >
                    {L('填入 ~', 'Use ~')}
                  </button>
                </div>
                <div className="mt-1 flex items-center gap-1.5">
                  <Input
                    size="middle"
                    className="flex-1 font-mono text-[16px] sm:text-[12px]"
                    status={defaultCwdIssue ? 'error' : undefined}
                    maxLength={500}
                    value={draft.defaultSideTaskCwd ?? ''}
                    placeholder={L('例如：/Users/you/workspace 或 ~', 'e.g. /Users/you/workspace or ~')}
                    aria-label={L('自定义默认侧边任务目录', 'Custom default side-task directory')}
                    data-testid="cwd-custom-default-input"
                    data-validation-field="cwd-custom-default"
                    onChange={event => updateDraft(current => ({ ...current, defaultSideTaskCwd: event.target.value }))}
                  />
                  {directoryPickerAvailable && (
                    <button
                      type="button"
                      disabled={pickDefaultDirectory.isPending}
                      onClick={() => pickDefaultDirectory.mutate()}
                      aria-label={L('选择默认侧边目录', 'Browse default side-task directory')}
                      className="grid h-11 w-11 shrink-0 place-items-center rounded-lg border border-zinc-200 bg-white text-zinc-500 hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40 sm:h-8 sm:w-8"
                    >
                      {pickDefaultDirectory.isPending ? <RefreshCw size={14} className="animate-spin"/> : <FolderOpen size={14}/>}
                    </button>
                  )}
                </div>
                <InlineFieldError message={defaultCwdIssue ? L(defaultCwdIssue.zh, defaultCwdIssue.en) : undefined}/>
              </div>
            )}

            <div className="pt-0.5">
              <Checkbox
                checked={draft.warnOnPathMismatch}
                data-testid="cwd-mismatch-warning-checkbox"
                onChange={event => updateDraft(current => ({ ...current, warnOnPathMismatch: event.target.checked }))}
              >
                <span className="text-[12px] text-zinc-600">
                  {L(
                    '路径错配时给出非阻塞提醒',
                    'Warn when task text references a different workspace'
                  )}
                </span>
              </Checkbox>
            </div>
          </div>

          {/* Known Workspaces Registry (compact inline header, no empty dashed box) */}
          <div className="space-y-2 border-t border-zinc-100 pt-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="text-[12px] font-medium text-zinc-700">
                  {L('常用工作区目录', 'Registered Workspaces')}
                </span>
                {draft.workspaces.length === 0 && (
                  <span className="ml-2 text-[11.5px] text-zinc-400">
                    {L('暂无登记', 'None yet')}
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={draft.workspaces.length >= CWD_POLICY_MAX_WORKSPACES}
                onClick={handleAddWorkspace}
                data-testid="cwd-add-workspace"
                className="ui-press inline-flex h-9 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 sm:h-7"
              >
                <Plus size={12}/>
                <span>{L('新增工作区', 'Add Workspace')}</span>
              </button>
            </div>

            {importableProjects.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-zinc-400">
                  {L('快速导入：', 'Import:')}
                </span>
                {importableProjects.map(project => (
                  <HoverTooltip key={project.id} content={project.cwd}>
                    <button
                      type="button"
                      disabled={draft.workspaces.length >= CWD_POLICY_MAX_WORKSPACES}
                      onClick={() => handleImportProject(project)}
                      data-testid={`cwd-import-project-${project.name}`}
                      className="ui-press inline-flex min-h-[32px] items-center gap-1 rounded-full border border-zinc-200 bg-white px-2.5 py-0.5 text-[11.5px] font-medium text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50 disabled:opacity-40 sm:min-h-0"
                    >
                      <Plus size={10} className="text-zinc-400"/>
                      <span>{project.name}</span>
                    </button>
                  </HoverTooltip>
                ))}
              </div>
            )}

            {draft.workspaces.length > 0 && (
              <div className="space-y-2">
                {draft.workspaces.map((workspace, index) => {
                  const rowKey = rowKeysRef.current[index] ?? `wk_idx_${index}`;
                  const wsWarnings = serverWarnings.filter(warning => warning.workspaceId === workspace.id);
                  const wsIssues = validationIssues.filter(issue => issue.workspaceIndex === index);
                  return (
                    <WorkspaceRouteCard
                      key={rowKey}
                      workspace={workspace}
                      index={index}
                      total={draft.workspaces.length}
                      defaultExpanded={rowKey === newlyAddedRowKey}
                      forceExpandNonce={forcedExpand?.index === index ? forcedExpand.nonce : undefined}
                      directoryPickerAvailable={directoryPickerAvailable}
                      serverWarnings={wsWarnings}
                      validationIssues={wsIssues}
                      onChange={patch => handleUpdateWorkspace(index, patch)}
                      onNameChange={name => handleWorkspaceNameChange(index, name)}
                      onIdChange={id => handleWorkspaceIdChange(index, id)}
                      onMove={direction => handleMoveWorkspace(index, direction)}
                      onDelete={() => handleDeleteWorkspace(index)}
                    />
                  );
                })}
              </div>
            )}
          </div>

          {/* 高级选项：补充目录说明与 XML 实时注入预览（默认折叠） */}
          <SettingsDisclosureSection
            groupId="cwd-advanced"
            icon={SlidersHorizontal}
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
            title={L('高级：目录说明与 XML 预览', 'Advanced: Notes & XML Preview')}
            description={L('追加自定义目录路由说明，或查看实际注入主会话上下文的 <agentdock-directory-routing> 原始文本。', 'Add optional guidance or inspect the rendered <agentdock-directory-routing> XML injected into the main session.')}
            customizedCount={advancedCustomizedCount}
          >
            <div className="space-y-3.5">
              <div>
                <div className="flex items-center justify-between">
                  <label className={labelClass}>{L('补充目录路由说明（可选，随策略注入）', 'Extra directory routing notes (optional)')}</label>
                  <span className="font-mono text-[10.5px] tabular-nums text-zinc-400">
                    {(draft.extraGuidance ?? '').length}/{CWD_POLICY_EXTRA_GUIDANCE_MAX_CHARS}
                  </span>
                </div>
                <Input.TextArea
                  rows={2}
                  className="mt-1 text-[12px]"
                  maxLength={CWD_POLICY_EXTRA_GUIDANCE_MAX_CHARS}
                  value={draft.extraGuidance ?? ''}
                  placeholder={L(
                    '例如：纯浏览器操作、飞书消息或跨仓调研一律省略 --cwd 走中性目录；改仓库源码必须传对应仓库绝对路径。',
                    'e.g. Omit --cwd for browser or cross-repo tasks; always pass the exact repo path for code edits.'
                  )}
                  aria-label={L('补充目录路由说明', 'Extra directory routing notes')}
                  data-testid="cwd-extra-guidance"
                  data-validation-field="cwd-extra-guidance"
                  onChange={event => updateDraft(current => ({ ...current, extraGuidance: event.target.value }))}
                />
              </div>

              <div className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3" data-testid="cwd-preview-body">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-zinc-700">
                    <Eye size={13} className="shrink-0 text-zinc-500"/>
                    <span className="truncate">{L('实时注入预览（<agentdock-directory-routing>）', 'Live Injection Preview (<agentdock-directory-routing>)')}</span>
                    <span
                      data-testid="cwd-preview-char-count"
                      title={previewTokens.title}
                      className="shrink-0 rounded-full border border-zinc-200 bg-white px-2 py-px font-mono text-[10.5px] tabular-nums text-zinc-500"
                    >
                      {previewTokens.label}
                    </span>
                  </div>
                  {liveRenderedPrompt && (
                    <button
                      type="button"
                      onClick={() => void handleCopyPreview()}
                      className="inline-flex h-9 shrink-0 items-center gap-1 rounded border border-zinc-200 bg-white px-2.5 text-[12px] text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 sm:h-6 sm:px-2 sm:text-[11px]"
                    >
                      {copiedPreview ? <Check size={11} className="text-emerald-600"/> : <Copy size={11}/>}
                      <span>{copiedPreview ? L('已复制', 'Copied') : L('复制', 'Copy')}</span>
                    </button>
                  )}
                </div>
                {liveRenderedPrompt ? (
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-white p-2.5 font-mono text-[11px] leading-[1.55] text-zinc-700 ring-1 ring-zinc-200/70">
                    {liveRenderedPrompt}
                  </pre>
                ) : (
                  <p className="text-[12px] text-zinc-400">
                    {L(
                      '当前使用默认策略（继承主会话工作目录且无自定义工作区）：不额外注入 <agentdock-directory-routing> 块，零额外 token 开销。添加工作区或切换默认目录模式后即可预览。',
                      'Using default policy (inherit main session directory with no custom workspaces): no extra <agentdock-directory-routing> block is injected (zero extra token overhead).'
                    )}
                  </p>
                )}
              </div>
            </div>
          </SettingsDisclosureSection>

          {/* Global validation issues & server warnings */}
          {globalIssues.length > 0 && (
            <div data-validation-field="cwd-global-issues" className="space-y-1 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">
              {globalIssues.map((issue, idx) => (
                <div key={idx} className="flex items-start gap-1.5">
                  <AlertTriangle size={13} className="mt-0.5 shrink-0"/>
                  <span>{L(issue.zh, issue.en)}</span>
                </div>
              ))}
            </div>
          )}

          {globalWarnings.length > 0 && (
            <div className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
              {globalWarnings.map((warning, idx) => (
                <div key={idx} className="flex items-start gap-1.5">
                  <AlertTriangle size={13} className="mt-0.5 shrink-0"/>
                  <span>{warning.message}</span>
                </div>
              ))}
            </div>
          )}

          {/* 统一粘底保存条（替代会被父容器裁切的局部 Toast） */}
          <SettingsDirtyBar
            dirty={dirty}
            saving={saveMutation.isPending}
            saveDisabled={!canSave}
            disabledReason={firstIssueReason}
            savedMessage={feedback?.ok ? feedback.message : undefined}
            errorMessage={feedback && !feedback.ok ? feedback.message : undefined}
            saveLabel={L('保存目录策略并热生效', 'Save & Hot-Reload')}
            onSave={() => saveMutation.mutate()}
            onInvalidSave={handleLocateInvalidSave}
            onDiscard={handleDiscard}
            extraActions={
              <button
                type="button"
                disabled={resetMutation.isPending || saveMutation.isPending}
                onClick={() => resetMutation.mutate()}
                data-testid="cwd-policy-reset-button"
                className="ui-press inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 sm:min-h-[34px] sm:rounded-lg sm:text-[12px]"
              >
                {resetMutation.isPending ? <Spinner size={12}/> : <RotateCcw size={12}/>}
                <span>{L('恢复默认', 'Reset Defaults')}</span>
              </button>
            }
          />

          {!dirty && (draft.defaultCwdMode !== 'inherit_main' || draft.workspaces.length > 0) && (
            <div className="flex justify-end">
              <button
                type="button"
                disabled={resetMutation.isPending || saveMutation.isPending}
                onClick={() => resetMutation.mutate()}
                data-testid="cwd-policy-reset-button"
                className="ui-press inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 sm:min-h-[30px]"
              >
                {resetMutation.isPending ? <Spinner size={12}/> : <RotateCcw size={12}/>}
                <span>{L('恢复默认', 'Reset Defaults')}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
