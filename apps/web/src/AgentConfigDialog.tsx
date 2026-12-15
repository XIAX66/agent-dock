import { Spinner } from './Loaders';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bot, CheckCircle2, MessagesSquare, Plug, Plus, Puzzle, RefreshCw, Search, X } from 'lucide-react';
import { Input, Segmented } from 'antd';
import { api, type Agent, type RescanAgentsResult } from './api';
import { ConfirmDialog } from './ui-controls';
import { useModalFocusTrap } from './useModalFocusTrap';
import {
  agentToDraft,
  canSave,
  detectKnownCliLaunchHint,
  draftToPayload,
  newAgentDraft,
  uniqueAgentId,
  updateAgentPayload,
  validateDraft,
  type AgentFormDraft,
  type DotenvParseError,
  type FormError,
  type KnownCliLaunchHint
} from './agent-config-form';
import { AgentEnvEditor } from './AgentEnvEditor';
import { AgentExtraModelsEditor } from './AgentExtraModelsEditor';
import { LlmEndpointPanel } from './LlmEndpointPanel';
import { SideChatConfigPanel } from './SideChatConfigPanel';
import { OutputPluginsCenterPanel } from './output-plugins/OutputPluginsCenterPanel';
import { DeferredMount, DeferredSkeleton } from './DeferredMount';
import { AgentIcon } from './AgentIcon';
import { AgentUsagePanel } from './AgentUsagePanel';
import { clearCachedAgentModels } from './model-cache';
import { useBi } from './i18n';

const labelClass = 'text-[12px] font-medium text-zinc-700';

function FieldError({ message }: { message?: string }) {
  return message ? <p className="mt-1 text-[12px] leading-4 text-red-600">{message}</p> : null;
}

/** 只读展示一行：内置 Agent 的命令/参数/目录是扫描出来的，不给直接改，按读的方式呈现。 */
function ReadOnlyField({ label, value, mono = false, hint }: { label: string; value?: string; mono?: boolean; hint?: string }) {
  return <div>
    <span className={labelClass}>{label}</span>
    <div className={`mt-1 flex h-9 items-center rounded-md border border-zinc-200 bg-zinc-50 px-2.5 text-[12px] ${mono ? 'font-mono' : ''} ${value ? 'text-zinc-700' : 'text-zinc-400'}`}>
      <span className="min-w-0 flex-1 truncate" title={value}>{value || hint || '—'}</span>
    </div>
  </div>;
}

/** 展示热重扫本机内置 CLI 的结果摘要（新增 / 更新 / 同 ID 自定义冲突 / daemon PATH 说明）。 */
function RescanResultBanner({
  result,
  error,
  onDismiss,
  onSelectAgent
}: {
  result?: RescanAgentsResult;
  error?: string;
  onDismiss(): void;
  onSelectAgent(id: string): void;
}) {
  const L = useBi();
  if (error) {
    return <div className="mb-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] leading-5 text-red-700">
      <AlertTriangle size={13} className="mt-0.5 shrink-0"/>
      <span className="min-w-0 flex-1">{error}</span>
      <button type="button" onClick={onDismiss} aria-label={L("关闭提示", "Dismiss")} className="shrink-0 text-red-400 hover:text-red-700"><X size={13}/></button>
    </div>;
  }
  if (!result) return null;
  const hasAdded = result.added.length > 0;
  const hasUpdated = result.updated.length > 0;
  const hasConflicts = result.conflicts.length > 0;
  const toneClass = hasConflicts
    ? 'border-amber-200 bg-amber-50/80 text-amber-900'
    : hasAdded || hasUpdated
      ? 'border-emerald-200 bg-emerald-50/80 text-emerald-900'
      : 'border-zinc-200 bg-zinc-50 text-zinc-700';

  return <div data-testid="agents-rescan-banner" className={`mb-3 space-y-1.5 rounded-lg border px-3 py-2.5 text-[12px] leading-5 ${toneClass}`}>
    <div className="flex items-start gap-2">
      {hasConflicts
        ? <AlertTriangle size={13} className="mt-0.5 shrink-0 text-amber-600"/>
        : <CheckCircle2 size={13} className={`mt-0.5 shrink-0 ${hasAdded || hasUpdated ? 'text-emerald-600' : 'text-zinc-500'}`}/>}
      <div className="min-w-0 flex-1 space-y-1">
        <div>
          {hasAdded || hasUpdated
            ? L(
                `扫描完成：${hasAdded ? `新增 ${result.added.length} 个内置 Agent（${result.added.map(a => a.name).join('、')}）` : ''}${hasAdded && hasUpdated ? '，' : ''}${hasUpdated ? `更新 ${result.updated.length} 个（${result.updated.map(a => a.name).join('、')}）` : ''}。`,
                `Scan complete: ${hasAdded ? `added ${result.added.length} built-in Agent(s) (${result.added.map(a => a.name).join(', ')})` : ''}${hasAdded && hasUpdated ? ', ' : ''}${hasUpdated ? `updated ${result.updated.length} (${result.updated.map(a => a.name).join(', ')})` : ''}.`
              )
            : L("扫描完成：未发现新的内置 CLI。", "Scan complete: no new built-in CLIs found.")}
        </div>
        {hasAdded && <div className="flex flex-wrap gap-1.5 pt-0.5">
          {result.added.map(agent => <button key={agent.id} type="button" onClick={() => onSelectAgent(agent.id)} className="inline-flex items-center gap-1 rounded-md border border-emerald-300/80 bg-white px-2 py-0.5 text-[11px] font-medium text-emerald-800 hover:bg-emerald-50">
            <AgentIcon agentId={agent.id} agentName={agent.name} size={11}/>{agent.name}
          </button>)}
        </div>}
        {hasConflicts && <ul className="space-y-1 pt-0.5 text-[11.5px] text-amber-800">
          {result.conflicts.map(conflict => <li key={conflict.id}>• {conflict.reason}</li>)}
        </ul>}
        {!hasAdded && <p className="text-[11px] text-zinc-500">
          {L(
            "扫描依赖当前 daemon 进程的 PATH；若刚安装 CLI 并改过 shell PATH，请确认可执行文件位于标准 PATH 目录或重启 daemon 后再扫。",
            "Scanning uses the running daemon's PATH. If you just updated shell PATH after installing a CLI, place it in a standard PATH directory or restart the daemon."
          )}
        </p>}
      </div>
      <button type="button" onClick={onDismiss} aria-label={L("关闭提示", "Dismiss")} className="shrink-0 opacity-60 hover:opacity-100"><X size={13}/></button>
    </div>
  </div>;
}

/** 自定义表单识别到已知内置 CLI（如裸 `agy` 漏填 `acp`）时的实时防坑提醒。 */
function KnownCliHintBanner({
  hint,
  rescanning,
  onRescan,
  onApplySuggestion
}: {
  hint?: KnownCliLaunchHint;
  rescanning: boolean;
  onRescan(): void;
  onApplySuggestion(patch: Partial<AgentFormDraft>): void;
}) {
  const L = useBi();
  if (!hint) return null;
  return <div data-testid="known-cli-launch-hint" className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2.5 text-[12px] leading-5 text-amber-900">
    <div className="flex items-start gap-2">
      <AlertTriangle size={13} className="mt-0.5 shrink-0 text-amber-600"/>
      <div className="min-w-0 flex-1 space-y-2">
        <p>{hint.message}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={rescanning}
            onClick={onRescan}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-amber-300 bg-white px-2.5 text-[11.5px] font-medium text-amber-900 hover:bg-amber-100/60 disabled:opacity-50"
          >
            {rescanning ? <Spinner size={11}/> : <Search size={11}/>}
            {L("重新扫描本机 CLI", "Rescan local CLIs")}
          </button>
          {hint.suggestedArgs && <button
            type="button"
            onClick={() => onApplySuggestion({
              ...(hint.suggestedCommand ? { command: hint.suggestedCommand } : {}),
              args: hint.suggestedArgs
            })}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-amber-300 bg-amber-100/70 px-2.5 font-mono text-[11.5px] font-medium text-amber-950 hover:bg-amber-200/70"
          >
            {hint.suggestedCommand
              ? L(`拆分为 ${hint.suggestedCommand} + ${hint.suggestedArgs}`, `Split to ${hint.suggestedCommand} + ${hint.suggestedArgs}`)
              : L(`补全参数 ${hint.suggestedArgs}`, `Add args: ${hint.suggestedArgs}`)}
          </button>}
        </div>
      </div>
    </div>
  </div>;
}

type SettingsTab = 'llm' | 'agents' | 'side-chat' | 'output-plugins';

/**
 * 独立的 Agent 管理面板（供统一设置中心内嵌及 AgentConfigDialog 复用）。
 */
export function AgentsManagePanel({
  onClose,
  embedded = false,
  onDirtyChange
}: {
  onClose?(): void;
  embedded?: boolean;
  onDirtyChange?(dirty: boolean): void;
}) {
  const L = useBi();
  const queryClient = useQueryClient();
  const agents = useQuery({ queryKey: ['agents-admin'], queryFn: () => api.agents(true), refetchOnWindowFocus: false });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [draft, setDraft] = useState<AgentFormDraft>(newAgentDraft());
  const [dirty, setDirty] = useState(false);
  const [dotenvErrors, setDotenvErrors] = useState<DotenvParseError[]>([]);
  const [resetSeq, setResetSeq] = useState(0);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string>();
  const [probeResult, setProbeResult] = useState<string>();
  const [probeOk, setProbeOk] = useState(false);
  const [rescanResult, setRescanResult] = useState<RescanAgentsResult>();
  const [rescanError, setRescanError] = useState<string>();

  const sorted = useMemo(() => {
    const list = agents.data ?? [];
    return [...list].sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
  }, [agents.data]);
  const selected: Agent | undefined = selectedId ? sorted.find(agent => agent.id === selectedId) : undefined;
  const isBuiltin = Boolean(selected?.builtin) && !isNew;

  useEffect(() => {
    setSaveMessage(undefined);
    setProbeResult(undefined);
    setDotenvErrors([]);
    if (isNew) {
      setDraft(newAgentDraft());
      setDirty(false);
      return;
    }
    if (selected) {
      setDraft(agentToDraft(selected));
      setDirty(false);
    }
  }, [isNew, selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  const errors = useMemo(() => dirty ? validateDraft(draft, { builtin: isBuiltin }) : [], [draft, dirty, isBuiltin]);
  const errorByField = useMemo(() => new Map<FormError['field'], string>(errors.map(error => [error.field, error.message])), [errors]);
  const valid = canSave(draft, { builtin: isBuiltin, dotenvErrors });
  const cliLaunchHint = useMemo(() => isBuiltin ? undefined : detectKnownCliLaunchHint(draft.command, draft.args), [isBuiltin, draft.command, draft.args]);

  const patch = (partial: Partial<AgentFormDraft>) => {
    setDraft(current => ({ ...current, ...partial }));
    setDirty(true);
    setSaveMessage(undefined);
    setProbeResult(undefined);
  };
  const resolveNewId = () => uniqueAgentId(draft.name, (agents.data ?? []).map(agent => agent.id));

  const submitDraft = async () => isNew
    ? api.createAgent({ id: resolveNewId(), ...draftToPayload(draft) })
    : api.updateAgent(selected!.id, updateAgentPayload(selected!, draft));

  const save = useMutation({
    mutationFn: submitDraft,
    onSuccess: agent => {
      setDraft(agentToDraft(agent));
      setDirty(false);
      setDotenvErrors([]);
      setResetSeq(seq => seq + 1);
      setIsNew(false);
      setSelectedId(agent.id);
      setProbeResult(undefined);
      setSaveMessage(L(
        '已保存配置，模型缓存已刷新，将在下一次模型拉取与新会话轮次生效。',
        'Saved — model cache refreshed and active for upcoming probes and turns.'
      ));
      clearCachedAgentModels(agent.id);
      void queryClient.invalidateQueries({ queryKey: ['agents-admin'] });
      void queryClient.invalidateQueries({ queryKey: ['agents'] });
      void queryClient.invalidateQueries({ queryKey: ['agent-models', agent.id] });
    }
  });
  const remove = useMutation({
    mutationFn: async () => api.deleteAgent(selected!.id),
    onSuccess: () => {
      setDirty(false);
      setDotenvErrors([]);
      setIsNew(false);
      setSelectedId(null);
      setDeleteConfirm(false);
      void queryClient.invalidateQueries({ queryKey: ['agents-admin'] });
      void queryClient.invalidateQueries({ queryKey: ['agents'] });
    }
  });
  const probe = useMutation({
    mutationFn: async () => {
      const saved = await submitDraft();
      const models = await api.agentModels(saved.id, undefined, true);
      return { saved, models };
    },
    onSuccess: ({ saved, models }) => {
      setDraft(agentToDraft(saved));
      setSaveMessage(undefined);
      setProbeOk(true);
      setProbeResult(models.models.length
        ? L(`已保存，探测到 ${models.models.length} 个模型${models.defaultModel ? `，默认 ${models.defaultModel}` : ''}${models.warning ? `；${models.warning}` : ''}`, `Saved — detected ${models.models.length} model(s)${models.defaultModel ? `, default ${models.defaultModel}` : ''}${models.warning ? `; ${models.warning}` : ''}`)
        : L(`已保存，但这个 Agent 没有报告可用模型${models.warning ? `；${models.warning}` : '。它仍可启动，模型可在新建会话时选择。'}`, `Saved, but this Agent reported no models${models.warning ? `; ${models.warning}` : '. It can still launch normally.'}`));
      setDirty(false);
      setDotenvErrors([]);
      setResetSeq(seq => seq + 1);
      setIsNew(false);
      setSelectedId(saved.id);
      clearCachedAgentModels(saved.id);
      void queryClient.invalidateQueries({ queryKey: ['agents-admin'] });
      void queryClient.invalidateQueries({ queryKey: ['agents'] });
      void queryClient.invalidateQueries({ queryKey: ['agent-models', saved.id] });
    },
    onError: error => { setProbeOk(false); setProbeResult(error instanceof Error ? error.message : String(error)); }
  });
  const toggleDisabled = useMutation({
    mutationFn: async (disabled: boolean) => api.setAgentDisabled(selected!.id, disabled),
    onSuccess: () => {
      setDeleteConfirm(false);
      void queryClient.invalidateQueries({ queryKey: ['agents-admin'] });
      void queryClient.invalidateQueries({ queryKey: ['agents'] });
    }
  });
  const rescan = useMutation({
    mutationFn: () => api.rescanAgents(),
    onMutate: () => { setRescanError(undefined); },
    onSuccess: data => {
      setRescanResult(data);
      setRescanError(undefined);
      if (data.added.length === 1 && (isNew || !selectedId)) {
        setIsNew(false);
        setSelectedId(data.added[0]!.id);
      }
      void queryClient.invalidateQueries({ queryKey: ['agents-admin'] });
      void queryClient.invalidateQueries({ queryKey: ['agents'] });
    },
    onError: error => {
      setRescanResult(undefined);
      setRescanError(error instanceof Error ? error.message : L("重新扫描失败", "Rescan failed"));
    }
  });

  useEffect(() => {
    onDirtyChange?.(dirty || save.isPending || toggleDisabled.isPending);
  }, [dirty, save.isPending, toggleDisabled.isPending, onDirtyChange]);

  const handleReset = () => {
    if (!selected) return;
    setDraft(agentToDraft(selected));
    setDirty(false);
    setDotenvErrors([]);
    setSaveMessage(undefined);
    setProbeResult(undefined);
    setResetSeq(seq => seq + 1);
  };

  const builtins = sorted.filter(agent => agent.builtin);
  const customs = sorted.filter(agent => !agent.builtin);
  const envResetKey = `${isNew ? 'new' : selectedId ?? 'none'}:${resetSeq}`;

  return <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
    <div className="flex min-h-0 flex-1 flex-col md:grid md:grid-cols-[200px_1fr] lg:grid-cols-[220px_1fr]">
      <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-zinc-100 bg-zinc-50/60 px-3 py-2 no-scrollbar md:hidden">
        <button type="button" disabled={rescan.isPending} onClick={() => rescan.mutate()} data-testid="rescan-agents-mobile-btn" className="flex h-11 shrink-0 items-center gap-1.5 rounded-full border border-zinc-300 bg-white px-3.5 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 sm:h-8 sm:gap-1 sm:px-3 sm:text-[12px]">{rescan.isPending ? <Spinner size={12}/> : <Search size={12}/>}{L("重扫 CLI", "Rescan")}</button>
        <button type="button" onClick={() => { setIsNew(true); setSelectedId(null); }} className={`flex h-11 shrink-0 items-center gap-1.5 rounded-full border border-dashed px-3.5 text-[12.5px] font-medium transition-colors sm:h-8 sm:gap-1 sm:px-3 sm:text-[12px] ${isNew ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 bg-white text-zinc-600'}`}><Plus size={13}/>{L("自定义", "Custom")}</button>
        {sorted.map(agent => {
          const active = !isNew && selectedId === agent.id;
          return <button key={agent.id} type="button" data-testid={`agent-pill-${agent.id}`} onClick={() => { setIsNew(false); setSelectedId(agent.id); }} className={`flex h-11 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-[12.5px] font-medium transition-colors sm:h-8 sm:px-3 sm:text-[12px] ${active ? 'border-zinc-900 bg-zinc-900 text-white' : agent.disabled ? 'border-zinc-200 bg-white text-zinc-400' : 'border-zinc-200 bg-white text-zinc-700'}`}>
            <AgentIcon agentId={agent.id} agentName={agent.name} size={14} onDark={active}/>
            <span>{agent.name}</span>
            {agent.disabled && <span className={`text-[10.5px] ${active ? 'text-white/75' : 'text-zinc-400'}`}>{L("停用", "Disabled")}</span>}
          </button>;
        })}
        {agents.isLoading && <span className="flex shrink-0 items-center gap-1.5 px-2 text-[12px] text-zinc-400"><Spinner size={12}/>{L("读取中…", "Loading…")}</span>}
      </div>
      <div className="hidden overflow-y-auto overscroll-contain border-r border-zinc-100 bg-zinc-50/60 p-2 md:block">
        <button type="button" disabled={rescan.isPending} onClick={() => rescan.mutate()} data-testid="rescan-agents-btn" className="mb-1.5 flex h-9 w-full items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50">{rescan.isPending ? <Spinner size={13}/> : <Search size={13}/>}{rescan.isPending ? L("扫描中…", "Scanning…") : L("重新扫描本机 CLI", "Rescan local CLIs")}</button>
        <button type="button" onClick={() => { setIsNew(true); setSelectedId(null); }} data-testid="new-custom-agent-btn" className={`mb-2 flex h-9 w-full items-center gap-2 rounded-lg border border-dashed border-zinc-300 px-3 text-[12px] font-medium ${isNew ? 'border-zinc-800 bg-zinc-900 text-white' : 'text-zinc-600 hover:bg-white'}`}><Plus size={14}/>{L("自定义 Agent", "Custom Agent")}</button>
        <AgentGroup label={L("内置", "Built-in")} agents={builtins} selectedId={isNew ? null : selectedId} onSelect={id => { setIsNew(false); setSelectedId(id); }}/>
        <AgentGroup label={L("自定义", "Custom")} agents={customs} selectedId={isNew ? null : selectedId} onSelect={id => { setIsNew(false); setSelectedId(id); }}/>
        {agents.isLoading && <div className="flex items-center gap-2 px-2 py-2 text-[12px] text-zinc-400"><Spinner size={12}/>{L("读取中…", "Loading…")}</div>}
        {agents.error && <div className="px-2 py-2 text-[12px] text-red-600">{agents.error instanceof Error ? agents.error.message : L("读取失败（会话链接无权打开 Agent 设置，请用 master 地址）", "Failed to load (session link cannot access Agent settings — use the admin console URL)")}</div>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-4 sm:px-4 md:px-5">
        {agents.error && <div className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-600 md:hidden">{agents.error instanceof Error ? agents.error.message : L("读取失败（会话链接无权打开 Agent 设置，请用 master 地址）", "Failed to load (session link cannot access Agent settings — use the admin console URL)")}</div>}
        <RescanResultBanner result={rescanResult} error={rescanError} onDismiss={() => { setRescanResult(undefined); setRescanError(undefined); }} onSelectAgent={id => { setIsNew(false); setSelectedId(id); }}/>
        {(isNew || selected) ? <div className="space-y-4">
          {isBuiltin
            ? <>
              <div className="flex items-center gap-2"><AgentIcon agentId={selected!.id} agentName={selected!.name} size={16}/><div className="min-w-0 flex-1"><ReadOnlyField label={L("名称", "Name")} value={selected!.name}/></div></div>
              <ReadOnlyField label={L("启动命令", "Command")} value={[selected!.command, ...(selected!.args ?? [])].join(' ')} mono/>
              <ReadOnlyField label={L("工作目录", "Workspace")} value={selected!.cwd} mono hint={L("跟随会话", "Follow Session")}/>
              {['codex', 'claude', 'cursor', 'antigravity', 'omp', 'opencode'].includes(selected!.id) && <AgentUsagePanel agentId={selected!.id}/>}
              <AgentEnvEditor
                entries={draft.envEntries ?? []}
                defaultEnv={selected!.defaultEnv}
                showValidation={dirty}
                resetKey={envResetKey}
                onChange={envEntries => patch({ envEntries })}
                onDotenvErrorsChange={nextErrors => {
                  setDotenvErrors(nextErrors);
                  if (nextErrors.length > 0) setDirty(true);
                }}
              />
              <AgentExtraModelsEditor
                models={draft.extraModels ?? []}
                resetKey={envResetKey}
                onChange={extraModels => patch({ extraModels })}
              />
              <p className="text-[12px] leading-5 text-zinc-400">{L("内置 Agent 的名称、启动命令与参数由本机扫描得出（只读），新安装或升级 CLI 后可点击「重新扫描本机 CLI」刷新；额外环境变量与额外模型可随时自定义且重扫不丢失。", "Built-in Agent name, command, and args are auto-detected (read-only). Click \"Rescan local CLIs\" after installing or upgrading CLIs. Custom extra environment variables and extra models are preserved across rescans.")}</p>
            </>
            : <>
              <div><span className={labelClass}>{L("名称", "Name")}</span><Input size="large" className="mt-1 text-[12px]" value={draft.name} placeholder={L("例如 DeepSeek Harness", "e.g., DeepSeek Harness")} onChange={event => patch({ name: event.target.value })}/><FieldError message={errorByField.get('name')}/></div>
              <div><span className={labelClass}>{L("启动命令", "Command")}</span><Input size="large" className="mt-1 font-mono text-[12px]" value={draft.command} placeholder={L("例如 /usr/local/bin/dsh", "e.g., /usr/local/bin/dsh")} onChange={event => patch({ command: event.target.value })}/><FieldError message={errorByField.get('command')}/></div>
              <div><span className={labelClass}>{L("启动参数（可选）", "Launch Args (Optional)")}</span><Input size="large" className="mt-1 font-mono text-[12px]" value={draft.args ?? ''} placeholder={L("例如 acp 或 --acp（留空则不传参数）", "e.g., acp or --acp (optional)")} onChange={event => patch({ args: event.target.value })}/></div>
              <KnownCliHintBanner hint={cliLaunchHint} rescanning={rescan.isPending} onRescan={() => rescan.mutate()} onApplySuggestion={next => patch(next)}/>
              <div><span className={labelClass}>{L("工作目录（可选）", "Workspace (Optional)")}</span><Input size="large" className="mt-1 font-mono text-[12px]" value={draft.cwd} placeholder={L("留空跟随会话", "Leave blank to follow session")} onChange={event => patch({ cwd: event.target.value })}/></div>
              <AgentEnvEditor
                entries={draft.envEntries ?? []}
                showValidation={dirty}
                resetKey={envResetKey}
                onChange={envEntries => patch({ envEntries })}
                onDotenvErrorsChange={nextErrors => {
                  setDotenvErrors(nextErrors);
                  if (nextErrors.length > 0) setDirty(true);
                }}
              />
              <AgentExtraModelsEditor
                models={draft.extraModels ?? []}
                resetKey={envResetKey}
                onChange={extraModels => patch({ extraModels })}
              />
              <p className="text-[12px] leading-5 text-zinc-400">{L("若新安装了内置支持的 CLI（如 agy / claude / codex / gemini），请优先点击「重新扫描本机 CLI」自动发现。协议、超时与模型探测由运行时自动管理。", "For built-in CLIs (e.g., agy / claude / codex / gemini), click \"Rescan local CLIs\" first. Protocol, timeouts, and model discovery are managed automatically.")}</p>
            </>}
          {saveMessage && <div data-testid="agent-save-success-banner" className="flex items-start gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] leading-5 text-emerald-800"><CheckCircle2 size={13} className="mt-0.5 shrink-0"/><span>{saveMessage}</span></div>}
          {probeResult && <div data-testid="agent-probe-result-banner" className={`flex items-start gap-2 rounded-md border px-3 py-2 text-[12px] leading-5 ${probeOk ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-red-200 bg-red-50 text-red-700'}`}><AlertTriangle size={13} className="mt-0.5 shrink-0"/>{probeResult}</div>}
          {save.error && <div data-testid="agent-save-error-banner" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">{save.error instanceof Error ? save.error.message : L("保存失败", "Save failed")}</div>}
          {toggleDisabled.error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">{toggleDisabled.error instanceof Error ? toggleDisabled.error.message : L("操作失败", "Action failed")}</div>}
        </div> : <div className="grid min-h-[260px] place-items-center text-[12px] text-zinc-400"><span className="md:hidden">{L("从上方选择 Agent，或新建一个自定义 Agent。", "Select an Agent above or create a custom Agent.")}</span><span className="hidden md:inline">{L("从左侧选择 Agent，或新建一个自定义 Agent。", "Select an Agent on the left or create a custom Agent.")}</span></div>}
      </div>
    </div>
    {(isNew || selected) && <div className="sticky bottom-0 flex min-h-14 shrink-0 flex-wrap items-center gap-2 border-t border-zinc-100 bg-white px-3.5 py-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5 sm:py-2 sm:pb-2">
      {isBuiltin
        ? <button type="button" disabled={toggleDisabled.isPending} onClick={() => setDeleteConfirm(true)} className={`flex h-11 items-center rounded-lg border px-3 text-[12.5px] font-medium disabled:opacity-40 sm:h-9 sm:rounded-md sm:text-[12px] ${selected!.disabled ? 'border-zinc-300 text-zinc-700 hover:bg-zinc-50' : 'border-red-200 text-red-600 hover:bg-red-50'}`}>{selected!.disabled ? L("重新启用", "Re-enable") : L("停用（内置）", "Disable (Built-in)")}</button>
        : !isNew && <button type="button" disabled={remove.isPending || save.isPending} onClick={() => setDeleteConfirm(true)} className="flex h-11 items-center rounded-lg border border-red-200 px-3 text-[12.5px] font-medium text-red-600 hover:bg-red-50 disabled:opacity-40 sm:h-9 sm:rounded-md sm:text-[12px]">{L("删除", "Delete")}</button>}
      <span className="hidden text-[12px] text-zinc-400 sm:inline">{selected?.version ? L(`版本 ${selected.version}`, `Version ${selected.version}`) : ''}{selected ? `　${selected.id}` : ''}</span>
      <div className="ml-auto flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-none">
        <button type="button" disabled={!valid || probe.isPending || save.isPending} onClick={() => probe.mutate()} data-testid="agent-save-probe-btn" className="flex h-11 items-center justify-center gap-1.5 rounded-lg border border-zinc-300 px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 sm:h-9 sm:rounded-md sm:text-[12px]">{probe.isPending ? <Spinner size={13}/> : <RefreshCw size={13}/>}<span className="sm:hidden">{L("探测", "Probe")}</span><span className="hidden sm:inline">{L("保存并探测模型", "Save & Probe Models")}</span></button>
        {isBuiltin && dirty && <button type="button" disabled={save.isPending || probe.isPending} onClick={handleReset} data-testid="agent-reset-btn" className="flex h-11 items-center rounded-lg border border-zinc-300 px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 sm:h-9 sm:rounded-md sm:text-[12px]">{L("重置", "Reset")}</button>}
        {!embedded && onClose && <button type="button" onClick={onClose} className="flex h-11 items-center rounded-lg border border-zinc-300 px-4 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 sm:h-9 sm:rounded-md sm:text-[12px]">{isBuiltin && !dirty ? L("关闭", "Close") : L("取消", "Cancel")}</button>}
        <button type="button" disabled={!valid || (isBuiltin && !dirty) || save.isPending || probe.isPending} onClick={() => save.mutate()} data-testid="agent-save-btn" className="flex h-11 items-center justify-center gap-1.5 rounded-lg bg-zinc-900 px-4 text-[13px] font-medium text-white hover:bg-zinc-800 disabled:opacity-40 sm:h-9 sm:rounded-md sm:text-[12px]">{save.isPending && <Spinner size={13}/>}{L("保存", "Save")}</button>
      </div>
    </div>}
    {isBuiltin
      ? <ConfirmDialog open={deleteConfirm} tone={selected?.disabled ? undefined : 'danger'} title={selected?.disabled ? L("重新启用此内置 Agent？", "Re-enable this built-in Agent?") : L("停用此内置 Agent？", "Disable this built-in Agent?")} description={selected?.disabled ? L("启用后可以在新建会话时再次选择它。", "Once enabled, it will be selectable when creating new sessions.") : L("停用后新建会话将无法选择它，配置保留在数据库中；下次启动不会自动复活。", "Disabled Agents cannot be selected for new sessions; configuration stays stored.")} confirmLabel={selected?.disabled ? L("重新启用", "Re-enable") : L("停用", "Disabled")} busy={toggleDisabled.isPending} error={toggleDisabled.error instanceof Error ? toggleDisabled.error.message : undefined} onCancel={() => setDeleteConfirm(false)} onConfirm={() => toggleDisabled.mutate(!selected?.disabled)}/>
      : <ConfirmDialog open={deleteConfirm} tone="danger" title={L("删除此自定义 Agent？", "Delete this custom Agent?")} description={L("删除后不可恢复，已有历史会话保留但无法再启动该 Agent。", "This cannot be undone. Existing sessions remain viewable but cannot be resumed.")} confirmLabel={L("删除", "Delete")} busy={remove.isPending} error={remove.error instanceof Error ? remove.error.message : undefined} onCancel={() => setDeleteConfirm(false)} onConfirm={() => remove.mutate()}/>}
  </div>;
}

export function AgentConfigDialog({ onClose, initialTab = 'llm' }: { onClose(): void; initialTab?: SettingsTab | 'ask-user-question' }) {
  const L = useBi();
  const panelRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<SettingsTab>(initialTab === 'ask-user-question' ? 'output-plugins' : initialTab);
  const [agentsDirty, setAgentsDirty] = useState(false);
  const [closeConfirm, setCloseConfirm] = useState(false);

  function requestClose() {
    if (tab === 'agents' && agentsDirty && !closeConfirm) { setCloseConfirm(true); return; }
    onClose();
  }

  useModalFocusTrap({ panel: panelRef, initial: panelRef, dismissible: true, onDismiss: () => requestClose() });

  return <div className="ui-overlay ui-overlay-sheet fixed inset-0 z-[60] grid place-items-center bg-scrim/30 p-0 sm:p-4">
    <div ref={panelRef} role="dialog" aria-modal="true" aria-label={L("Agent 设置", "Agent Settings")} className="ui-dialog flex h-[100dvh] w-full max-w-none flex-col overflow-hidden rounded-none border-0 border-zinc-200 bg-white shadow-[0_24px_80px_rgba(24,24,27,.2)] sm:h-[86dvh] sm:max-w-4xl sm:rounded-[14px] sm:border">
      <div className="flex shrink-0 flex-col gap-2 border-b border-zinc-100 px-3.5 py-2.5 md:min-h-12 md:flex-row md:items-center md:px-4 md:py-2">
        <div className="flex items-center justify-between gap-2 md:contents">
          <div className="flex items-center gap-2 text-[16px] font-semibold text-zinc-900"><Bot size={16}/>{L("Agent 设置", "Agent Settings")}</div>
          <button type="button" onClick={requestClose} aria-label={L("关闭", "Close")} className="grid h-11 w-11 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 md:order-3 md:ml-auto md:h-8 md:w-8"><X size={18} className="md:h-4 md:w-4"/></button>
        </div>
        <span className="w-full overflow-x-auto no-scrollbar md:order-2 md:ml-4 md:w-auto"><Segmented<typeof tab> block value={tab} onChange={setTab} options={[{ value: 'llm', label: L("模型端点", "Model Endpoint"), icon: <Plug size={12}/> }, { value: 'agents', label: 'Agent', icon: <Bot size={12}/> }, { value: 'side-chat', label: L("侧边对话", "Side Chat"), icon: <MessagesSquare size={12}/> }, { value: 'output-plugins', label: L("交互插件", "Output Plugins"), icon: <Puzzle size={12}/> }]}/></span>
      </div>

      <DeferredMount placeholder={<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5"><DeferredSkeleton/></div>}>
      {tab === 'llm'
        ? <LlmEndpointPanel/>
        : tab === 'side-chat'
          ? <SideChatConfigPanel/>
        : tab === 'output-plugins'
          ? <OutputPluginsCenterPanel/>
        : <AgentsManagePanel onClose={requestClose} onDirtyChange={setAgentsDirty}/>}
      </DeferredMount>

      <ConfirmDialog open={closeConfirm} title={L("放弃未保存的修改？", "Discard unsaved changes?")} description={L("当前 Agent 配置尚未保存，关闭后修改将丢失。", "Your Agent configuration changes have not been saved and will be lost.")} confirmLabel={L("放弃修改", "Discard")} tone="danger" busy={false} onCancel={() => setCloseConfirm(false)} onConfirm={onClose}/>
    </div>
  </div>;
}


function AgentGroup({ label, agents, selectedId, onSelect }: { label: string; agents: Agent[]; selectedId: string | null; onSelect(id: string): void }) {
  const L = useBi();
  if (!agents.length) return null;
  return <div className="mb-2">
    <div className="px-2 py-1 text-[12px] font-medium uppercase tracking-wide text-zinc-400">{label}</div>
    {agents.map(agent => <button key={agent.id} type="button" data-testid={`agent-item-${agent.id}`} onClick={() => onSelect(agent.id)} title={agent.id} className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] transition-colors ${selectedId === agent.id ? 'bg-zinc-900 text-white' : agent.disabled ? 'text-zinc-300' : 'text-zinc-700 hover:bg-white'}`}>
      <AgentIcon agentId={agent.id} agentName={agent.name} size={13} onDark={selectedId === agent.id}/>
      <span className="min-w-0 flex-1 truncate">{agent.name}</span>
      {agent.disabled && <span className={`shrink-0 rounded px-1 py-0.5 text-[12px] ${selectedId === agent.id ? 'bg-white/20 text-white/80' : 'bg-zinc-200 text-zinc-500'}`}>{L("停用", "Disabled")}</span>}
    </button>)}
  </div>;
}
