import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowUp, Folder, FolderOpen, FolderPlus, GitBranch, Home, RefreshCw, X } from 'lucide-react';
import { api, type Agent, type Project } from './api';
import { hasMacDirectoryPicker, desktopProjectPicker } from './desktop-projects';
import { useModalFocusTrap } from './useModalFocusTrap';
import { useBi } from './i18n';

/**
 * 导入项目（跨平台：Linux / macOS / 浏览器通用）。
 * 支持可视化浏览本机服务器目录（含 Git 仓库标记），也支持直接粘贴绝对路径；
 * 可选填写项目简介/目标与默认 Agent（不锁定单 Agent，项目内仍可随时切换 Codex/Claude/Antigravity）。
 */
export function ImportProjectDialog({
  agents = [],
  onClose,
  onImported
}: {
  agents?: Agent[];
  onClose(): void;
  onImported(project: Project, duplicate: boolean): void;
}) {
  const L = useBi();
  const qc = useQueryClient();
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap({ panel: panelRef, initial: panelRef, dismissible: true, onDismiss: onClose });
  const picker = hasMacDirectoryPicker() ? desktopProjectPicker() : undefined;
  const [path, setPath] = useState('');
  const [browsePath, setBrowsePath] = useState<string | undefined>(undefined);
  const [showBrowser, setShowBrowser] = useState(!picker);
  const [description, setDescription] = useState('');
  const [defaultAgentId, setDefaultAgentId] = useState('');
  const [localError, setLocalError] = useState<string>();
  const [picking, setPicking] = useState(false);

  const dirsQuery = useQuery({
    queryKey: ['fs-dirs', browsePath ?? '~'],
    queryFn: () => api.listDirs(browsePath),
    enabled: showBrowser,
    retry: false
  });

  useEffect(() => {
    if (!path && dirsQuery.data?.path) {
      setPath(dirsQuery.data.path);
    }
  }, [dirsQuery.data?.path, path]);

  const importProject = useMutation({
    mutationFn: (input: { path: string; description?: string; defaultAgentId?: string }) =>
      api.importProject(input.path, {
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        ...(input.defaultAgentId?.trim() ? { defaultAgentId: input.defaultAgentId.trim() } : {}),
        autoSummarize: true
      }),
    onSuccess: result => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      onImported(result.project, !result.created);
      onClose();
    }
  });

  const error = localError ?? (importProject.error instanceof Error ? importProject.error.message : undefined);

  const submit = (value = path) => {
    const trimmed = value.trim();
    if (!trimmed) { setLocalError(L('请输入或选择项目路径', 'Please enter or select a project path')); return; }
    setLocalError(undefined);
    importProject.mutate({
      path: trimmed,
      description,
      defaultAgentId
    });
  };

  const pick = async () => {
    if (!picker) return;
    setLocalError(undefined);
    setPicking(true);
    try {
      const result = await picker.pickDirectory();
      if (result.canceled) return;
      if (!result.supported) { setLocalError(L('当前桌面端不支持目录选择器，请使用下方目录浏览或手动输入', 'Directory picker unavailable; use the folder browser below')); setShowBrowser(true); return; }
      if (!result.path) { setLocalError(L('没有拿到所选目录，请重试', 'Could not read selected folder; please retry')); return; }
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
    <div ref={panelRef} role="dialog" aria-modal="true" aria-label={L('导入项目', 'Import Project')} className="ui-dialog flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-[14px] border border-zinc-200 bg-white shadow-[0_24px_80px_rgba(24,24,27,.2)]">
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-zinc-100 px-4">
        <div className="flex items-center gap-2 text-[16px] font-semibold text-zinc-900"><FolderPlus size={16}/>{L('导入项目', 'Import Project')}</div>
        <button type="button" onClick={onClose} aria-label={L('关闭', 'Close')} className="ml-auto grid h-8 w-8 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800"><X size={16}/></button>
      </div>
      <div className="space-y-3 overflow-y-auto px-4 py-4">
        <p className="text-[12px] leading-5 text-zinc-500">
          {L('选择或粘贴本机代码目录。导入后会自动生成该项目专属的「项目总结看板」，并在同一项目下自由使用 Claude / Codex / Antigravity。', 'Pick or paste a local project folder. Each project gets its own automatic Project Summary Board and supports Claude / Codex / Antigravity sessions.')}
        </p>

        <div className="flex items-center gap-2">
          <input
            autoFocus
            value={path}
            onChange={event => { setPath(event.target.value); setLocalError(undefined); }}
            onKeyDown={event => { if (event.key === 'Enter' && !busy) submit(); }}
            placeholder="/home/user/workspace/my-project"
            aria-label={L('项目绝对路径', 'Project absolute path')}
            spellCheck={false}
            className="h-9 min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-3 font-mono text-[12px] text-zinc-800 outline-none focus:border-zinc-400"
          />
          {picker && (
            <button type="button" disabled={busy} onClick={() => void pick()} className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-60">
              <FolderOpen size={13}/>{L('系统选择', 'Browse')}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (!showBrowser && path.trim()) setBrowsePath(path.trim());
              setShowBrowser(prev => !prev);
            }}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50"
          >
            <Folder size={13}/>{showBrowser ? L('收起目录', 'Hide') : L('浏览目录', 'Folders')}
          </button>
        </div>

        {showBrowser && (
          <div className="overflow-hidden rounded-lg border border-zinc-200 bg-zinc-50/70">
            <div className="flex items-center gap-1.5 border-b border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] text-zinc-600">
              <button
                type="button"
                title={L('主目录', 'Home')}
                onClick={() => { const home = dirsQuery.data?.home; setBrowsePath(home); if (home) setPath(home); }}
                className="grid h-6 w-6 place-items-center rounded hover:bg-zinc-100"
              >
                <Home size={12}/>
              </button>
              <button
                type="button"
                title={L('上一级目录', 'Parent folder')}
                disabled={!dirsQuery.data?.parent}
                onClick={() => { const parent = dirsQuery.data?.parent; if (parent) { setBrowsePath(parent); setPath(parent); } }}
                className="grid h-6 w-6 place-items-center rounded hover:bg-zinc-100 disabled:opacity-35"
              >
                <ArrowUp size={12}/>
              </button>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-700">{dirsQuery.data?.path ?? browsePath ?? '~'}</span>
              <button
                type="button"
                title={L('刷新目录', 'Refresh')}
                onClick={() => void dirsQuery.refetch()}
                className="grid h-6 w-6 place-items-center rounded hover:bg-zinc-100"
              >
                <RefreshCw size={11} className={dirsQuery.isFetching ? 'animate-spin' : ''}/>
              </button>
            </div>
            <div className="max-h-44 overflow-y-auto p-1.5">
              {dirsQuery.isError ? (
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
                      onClick={() => { setPath(entry.path); setBrowsePath(entry.path); setLocalError(undefined); }}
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
            <label className="mb-1 block text-[11px] font-medium text-zinc-600">{L('默认 Agent（可选）', 'Default Agent (optional)')}</label>
            <select
              value={defaultAgentId}
              onChange={event => setDefaultAgentId(event.target.value)}
              className="h-9 w-full rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] text-zinc-800 outline-none focus:border-zinc-400"
            >
              <option value="">{L('不固定（每次新建会话时选择）', 'Any (choose per session)')}</option>
              {agents.map(agent => (
                <option key={agent.id} value={agent.id}>{agent.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-zinc-600">{L('项目简介 / 目标（可选）', 'Project Goal / Notes (optional)')}</label>
            <input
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
          <button type="button" disabled={busy} onClick={() => submit()} className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white hover:bg-zinc-800 disabled:opacity-50">{importProject.isPending ? L('导入中…', 'Importing…') : L('导入并打开看板', 'Import & Open Board')}</button>
        </div>
      </div>
    </div>
  </div>;
}
