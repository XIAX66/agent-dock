import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AtSign, Check, ChevronRight, Copy, CornerUpLeft, FileText, FolderGit, GitBranch, GitPullRequest, Image as ImageIcon, Inbox, ListFilter, Menu, MessageSquare, Pin, RefreshCw, RotateCcw, ShieldAlert, Square, X } from 'lucide-react';
import {
  GLOBAL_DECISION_INBOX_SESSION_ID,
  STEWARD_PROPOSAL_PLUGIN_ID,
  type StewardActionProposal,
  type StewardApplyProposalInput,
  type WorkstreamDeliverable,
  type WorkstreamView
} from '@agent-dock/agent-dock-shared';
import { api } from '../api';
import { formatLocalizedRelativeTime, useBi, useLocale } from '../i18n';
import { HoverTooltip } from '../HoverTooltip';
import { copyText } from '../session-context-menu';
import { useMainSessionId } from '../companion/CompanionHeader';
import { decisionInboxQueryKey } from '../decision-inbox/useDecisionInbox';
import type { WorkstreamMention } from '../multi-quote';
import { registerSessionNode } from '../nodes/node-routing';
import { BoardViewTabs } from './BoardViewTabs';
import { useHubStore } from './hub-store';
import { useHubToast } from './HubToast';
import { StewardInspector, type StewardInspectorTab } from './StewardInspector';
import { StewardProposalCard } from './StewardProposalCard';
import { panelModeFor, useElementWidth, useNarrowViewport } from './use-element-width';
import { useWorkstreams, type WorkstreamsController } from './useWorkstreams';
import {
  ballTone,
  countWorkstreams,
  formatCompactTokens,
  groupOf,
  groupWorkstreams,
  isMine,
  mentionFromWorkstream,
  resolveWorkstreamGroupMeta,
  sessionStateLabel,
  stewardRuntimeSummary,
  taskStateLabel,
  toggleWorkstreamFilter,
  unmergedOf,
  workstreamRemoteNodes,
  type WorkstreamFilter,
  type WorkstreamGroupKey
} from './workstream-model';

const DELIVERABLE_ICON: Record<WorkstreamDeliverable['kind'], typeof GitBranch> = {
  branch: GitBranch,
  worktree: FolderGit,
  screenshot: ImageIcon,
  doc: FileText,
  pr: GitPullRequest,
  file: FileText
};

function stalledDays(since?: string): number {
  if (!since) return 0;
  const ms = Date.now() - Date.parse(since);
  return Number.isFinite(ms) ? Math.max(1, Math.floor(ms / 86_400_000)) : 0;
}

/**
 * 事项总览（Workstream Command Center）：单列分组列表，按「球在谁脚下」从上往下扫——
 * 轮到你 → AI 推进中 → 可以收尾 → 已完结（默认折叠）。
 * 彻底解耦主会话模式：同时支持主会话便签与普通会话列表双源聚合；管家默认关闭、显式确认开启、全开关无损可逆。
 */
export function WorkstreamsView({
  onOpenSidebar,
  onAskMain,
  onOpenInbox,
  onOpenSession,
  onOpenStewardInPane,
  initialFilter = 'all'
}: {
  onOpenSidebar(): void;
  onAskMain(mention: WorkstreamMention): void;
  onOpenInbox(cardKey?: string): void;
  onOpenSession(sessionId: string): void;
  onOpenStewardInPane?(sessionId: string): void;
  initialFilter?: WorkstreamFilter;
}) {
  const L = useBi();
  const locale = useLocale();
  const hub = useWorkstreams();
  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const width = useElementWidth(rootRef);
  const narrow = useNarrowViewport();
  const toast = useHubToast(contentRef);
  const mainSessionId = useMainSessionId();
  const inboxTargetId = mainSessionId ?? GLOBAL_DECISION_INBOX_SESSION_ID;
  const inbox = useQuery({
    queryKey: decisionInboxQueryKey(inboxTargetId),
    queryFn: () => (mainSessionId ? api.decisionInbox(mainSessionId) : api.globalDecisionInbox()),
    staleTime: 6_000,
    refetchInterval: 20_000
  });
  const inboxCount = inbox.data?.active.length ?? 0;
  const pendingStewardOpen = useHubStore(state => state.pendingStewardOpen);

  const [filter, setFilter] = useState<WorkstreamFilter>(initialFilter);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string>();
  const [renamingId, setRenamingId] = useState<string>();
  const [guardId, setGuardId] = useState<string>();
  const [reworkId, setReworkId] = useState<string>();
  const [doneOpen, setDoneOpen] = useState(false);
  const [inspector, setInspector] = useState<{ open: boolean; focusId?: string; tab?: StewardInspectorTab; confirmEnable?: boolean }>({ open: false });

  useEffect(() => {
    if (!pendingStewardOpen) return;
    useHubStore.getState().consumeStewardOpen(pendingStewardOpen.nonce);
    setInspector({ open: true, tab: 'trace' });
  }, [pendingStewardOpen]);

  const snapshot = hub.snapshot;
  const list = useMemo(() => snapshot?.workstreams ?? [], [snapshot]);
  const counts = useMemo(() => countWorkstreams(list), [list]);
  const groups = useMemo(() => groupWorkstreams(list, filter), [list, filter]);
  const flatIds = useMemo(
    () => groups.flatMap(group => (group.key === 'done' && !doneOpen && filter !== 'done' ? [] : group.items.map(ws => ws.id))),
    [groups, doneOpen, filter]
  );
  const panelMode = panelModeFor(width, narrow, 960);
  const steward = snapshot?.steward;
  const pendingProposals = useMemo(
    () => (snapshot?.proposals ?? []).filter(item => item.status === 'pending'),
    [snapshot?.proposals]
  );
  const pendingProposalCount = pendingProposals.length;
  const todayTokens = steward?.usage.todayTotalTokens ?? 0;
  const stewardSummary = steward ? stewardRuntimeSummary(steward, L) : undefined;

  const handleApplyProposal = (proposal: StewardActionProposal, input: StewardApplyProposalInput) => {
    hub.applyProposal.mutate({ id: proposal.id, ...input }, {
      onSuccess: next => {
        const applied = next.applied;
        const closedCount = applied?.closedWorkstreamIds.length ?? 0;
        const archivedCount = applied?.archivedSessionIds.length ?? 0;
        const logId = applied?.auditLogId;
        const msg = closedCount > 0
          ? archivedCount > 0
            ? L(`已按确认完结 ${closedCount} 项并归档 ${archivedCount} 条会话`, `Closed ${closedCount} & archived ${archivedCount} session(s)`)
            : L(`已按确认完结 ${closedCount} 个事项`, `Closed ${closedCount} workstream(s)`)
          : L('已按确认执行建议', 'Proposal applied');
        toast.show(msg, logId ? { undo: () => hub.toggleLog.mutate(logId) } : undefined);
      },
      onError: error => toast.show(error instanceof Error ? error.message : String(error), { tone: 'error' })
    });
  };

  const handleDismissProposal = (proposal: StewardActionProposal) => {
    hub.dismissProposal.mutate({ id: proposal.id }, {
      onSuccess: () => toast.show(L('已暂不执行该建议（未改动任何事项）', 'Proposal dismissed (no changes made)'))
    });
  };

  useEffect(() => {
    if (selectedId && !list.some(ws => ws.id === selectedId)) setSelectedId(undefined);
  }, [list, selectedId]);

  const toggleExpanded = (id: string) => {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const ask = (ws: WorkstreamView) => {
    if (mainSessionId) {
      onAskMain(mentionFromWorkstream(ws));
      return;
    }
    const firstSession = ws.sessions[0];
    const firstTaskWithSession = ws.tasks.find(t => t.sessionId);
    if (firstSession) {
      if (firstSession.nodeId && firstSession.nodeId !== 'local') {
        registerSessionNode(firstSession.id, { nodeId: firstSession.nodeId, nodeName: firstSession.nodeName || firstSession.nodeId });
      }
      onOpenSession(firstSession.id);
    } else if (firstTaskWithSession?.sessionId) {
      if (firstTaskWithSession.nodeId && firstTaskWithSession.nodeId !== 'local') {
        registerSessionNode(firstTaskWithSession.sessionId, { nodeId: firstTaskWithSession.nodeId, nodeName: firstTaskWithSession.nodeName || firstTaskWithSession.nodeId });
      }
      onOpenSession(firstTaskWithSession.sessionId);
    }
  };

  const closeWorkstream = (ws: WorkstreamView, force = false) => {
    hub.close.mutate({ id: ws.id, force }, {
      onSuccess: () => {
        setGuardId(undefined);
        toast.show(L(`「${ws.title}」已完结`, `"${ws.title}" closed`), { undo: () => hub.reopen.mutate(ws.id) });
      },
      onError: error => toast.show(error instanceof Error ? error.message : String(error), { tone: 'error' })
    });
  };

  const reworkWorkstream = (ws: WorkstreamView, reason: string) => {
    hub.rework.mutate({ id: ws.id, reason }, {
      onSuccess: next => {
        setReworkId(undefined);
        const mode = next.reworked?.mode;
        toast.show(
          mode === 'assistant_task'
            ? L(`已打回「${ws.title}」返工重看，侧边便签已续跑`, `Sent "${ws.title}" back for rework — side task resumed`)
            : mode === 'regular_session'
              ? L(`已打回「${ws.title}」重查，关联会话已派发返工指令`, `Sent "${ws.title}" back to linked session for rework`)
              : L(`已打回「${ws.title}」重看，事项回到进行中`, `Reopened "${ws.title}" for rework`)
        );
      },
      onError: error => toast.show(error instanceof Error ? error.message : String(error), { tone: 'error' })
    });
  };

  const requestClose = (ws: WorkstreamView) => {
    if (unmergedOf(ws)) {
      setGuardId(ws.id);
      setExpanded(current => new Set(current).add(ws.id));
      return;
    }
    closeWorkstream(ws);
  };

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'j' || event.key === 'k') {
      if (!flatIds.length) return;
      event.preventDefault();
      const index = selectedId ? flatIds.indexOf(selectedId) : -1;
      const down = event.key === 'ArrowDown' || event.key === 'j';
      const nextId = flatIds[down ? Math.min(flatIds.length - 1, index + 1) : Math.max(0, index - 1)]!;
      setSelectedId(nextId);
      rootRef.current?.querySelector<HTMLElement>(`[data-ws-id="${CSS.escape(nextId)}"]`)?.focus({ preventScroll: false });
      return;
    }
    const ws = selectedId ? list.find(item => item.id === selectedId) : undefined;
    if (!ws) return;
    if (event.key === 'Enter' && target.closest('[data-ws-id]') && !target.closest('button')) {
      event.preventDefault();
      toggleExpanded(ws.id);
    } else if (event.key === '@') {
      event.preventDefault();
      ask(ws);
    } else if (event.key === 'Escape') {
      setExpanded(current => { const next = new Set(current); next.delete(ws.id); return next; });
    }
  };

  const groupTitle = (key: WorkstreamGroupKey) => key === 'mine'
    ? L('轮到你', 'Your turn')
    : key === 'ai' ? L('AI 推进中', 'AI working') : key === 'ready' ? L('可以收尾', 'Ready to close') : L('已完结', 'Done');

  const statusSegment = (key: WorkstreamFilter, count: number, label: string, attn = false) => {
    const active = filter === key;
    const hasAttn = attn && count > 0;
    const toneClass = active
      ? 'ui-ws-pill-active'
      : hasAttn
        ? 'ui-ws-pill-attn'
        : count === 0
          ? 'ui-ws-pill-zero'
          : '';
    return (
      <button
        type="button"
        data-testid={`ws-filter-${key}`}
        data-active={active ? 'true' : 'false'}
        aria-pressed={active}
        onClick={() => setFilter(current => toggleWorkstreamFilter(current, key))}
        className={`ui-ws-pill inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[12.5px] font-medium max-md:h-8 max-md:px-3 max-md:text-[13px] ${toneClass}`}
      >
        {hasAttn && <i aria-hidden="true" className="ui-ws-pill-dot-attn h-1.5 w-1.5 shrink-0 rounded-full"/>}
        <span>{label}</span>
        <span
          data-testid={`ws-filter-count-${key}`}
          className={`font-semibold tabular-nums ${
            active
              ? 'text-current'
              : hasAttn
                ? 'ui-attn-text'
                : count === 0
                  ? 'text-current'
                  : 'text-zinc-900'
          }`}
        >
          {count}
        </span>
      </button>
    );
  };

  const inspectorNode = inspector.open && snapshot ? (
    <StewardInspector
      mode={panelMode}
      snapshot={snapshot}
      hub={hub}
      {...(inspector.focusId ? { focusWorkstreamId: inspector.focusId } : {})}
      {...(inspector.tab ? { initialTab: inspector.tab } : {})}
      {...(inspector.confirmEnable ? { initialConfirmEnable: true } : {})}
      onClearFocus={() => setInspector({ open: true, tab: 'changes' })}
      onClose={() => setInspector({ open: false })}
      {...((mainSessionId || inboxCount > 0) ? { onOpenInbox: cardKey => onOpenInbox(cardKey) } : {})}
      {...(onOpenStewardInPane ? { onOpenStewardInPane: sessionId => { setInspector({ open: false }); onOpenStewardInPane(sessionId); } } : {})}
      onUndoHint={(text, undo) => toast.show(text, undo ? { undo } : undefined)}
    />
  ) : null;

  return (
    <div ref={rootRef} data-testid="workstreams-view" className="relative flex h-full min-w-0 flex-1 flex-col overflow-clip bg-canvas">
      <header
        className="relative z-20 flex shrink-0 items-center gap-2 border-b border-zinc-200 bg-canvas px-3 py-2 md:px-4"
        style={{ paddingTop: 'max(0.5rem, env(safe-area-inset-top))' }}
      >
        <span className="md:hidden">
          <HoverTooltip content={L('打开会话列表', 'Open session list')}>
            <button type="button" onClick={onOpenSidebar} aria-label={L('打开会话列表', 'Open session list')} className="grid h-10 w-10 place-items-center rounded-xl text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900">
              <Menu size={17}/>
            </button>
          </HoverTooltip>
        </span>
        <BoardViewTabs/>
        <div className="ml-1.5 hidden min-w-0 items-baseline gap-2 xl:flex">
          <h1 className="shrink-0 whitespace-nowrap text-[14px] font-semibold text-zinc-900">{L('事项总览', 'Workstreams')}</h1>
          <span className="truncate text-[12.5px] tabular-nums text-zinc-400">
            {steward?.enabled
              ? L(`管家已开 · ${counts.open} 件进行中`, `Steward on · ${counts.open} open`)
              : L(`管家已关闭 · ${counts.open} 件进行中`, `Steward off · ${counts.open} open`)}
          </span>
        </div>
        <span className="flex-1"/>
        {steward && (
          <div className="flex min-w-0 items-center gap-1">
            <HoverTooltip content={L('看板管家：开关控制、实时 ACP Trace、Token 消耗与可撤销变更', 'Board steward: toggles, live ACP trace, token usage and undoable changes')}>
              <button
                type="button"
                data-testid="steward-pill"
                aria-label={L('打开看板管家抽屉', 'Open board steward drawer')}
                onClick={() => setInspector(current => ({ open: !current.open, tab: 'trace' }))}
                className={`inline-flex h-8 min-w-0 items-center gap-1.5 rounded-lg border px-2.5 text-[12.5px] transition-colors ${
                  inspector.open
                    ? 'border-zinc-300 bg-zinc-100 text-zinc-900'
                    : !steward.enabled
                      ? 'border-zinc-200/80 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'
                      : 'border-zinc-200 text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900'
                }`}
              >
                <i
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    !steward.enabled
                      ? 'border border-zinc-400 bg-transparent'
                      : steward.syncing
                        ? 'ui-hub-breathe ui-attn-dot'
                        : steward.autoTrack
                          ? 'bg-zinc-900'
                          : 'bg-zinc-500'
                  }`}
                />
                {steward.syncing ? (
                  <span className="ui-hub-shimmer truncate whitespace-nowrap">
                    {L('管家运行中', 'Steward running')}
                    {stewardSummary && (
                      <span className="max-sm:hidden">
                        {' · '}{stewardSummary.agentLabel}
                        {stewardSummary.modelLabel ? ` · ${stewardSummary.modelLabel}` : ''}
                      </span>
                    )}
                    {todayTokens > 0 && <span className="tabular-nums max-sm:hidden"> · {formatCompactTokens(todayTokens)} tok</span>}
                  </span>
                ) : !steward.enabled ? (
                  <span className="truncate whitespace-nowrap">
                    {L('管家 · 已关闭', 'Steward · Off')}
                  </span>
                ) : (
                  <span className="truncate whitespace-nowrap">
                    {steward.autoTrack ? L('管家 · 自动', 'Steward · Auto') : L('管家 · 仅手动', 'Steward · Manual')}
                    {stewardSummary && (
                      <span className="text-zinc-400 max-lg:hidden">
                        {' · '}{stewardSummary.agentLabel}
                        {stewardSummary.modelLabel ? ` · ${stewardSummary.modelLabel}` : ''}
                      </span>
                    )}
                    {todayTokens > 0 && <span className="tabular-nums text-zinc-400 max-sm:hidden"> · {formatCompactTokens(todayTokens)} tok</span>}
                  </span>
                )}
                {pendingProposalCount > 0 && (
                  <span className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold tabular-nums text-accent-fg">
                    {pendingProposalCount}
                  </span>
                )}
              </button>
            </HoverTooltip>
            {steward.syncing && (
              <HoverTooltip content={L('立即停止正在运行的管家轮次', 'Stop active steward turn')}>
                <button
                  type="button"
                  data-testid="steward-pill-stop"
                  aria-label={L('停止管家运行', 'Stop steward run')}
                  disabled={hub.stop.isPending}
                  onClick={() => hub.stop.mutate()}
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-red-300 px-2 text-[12px] font-medium text-red-600 transition-colors hover:bg-red-50 disabled:opacity-40 dark:border-red-500/40 dark:text-red-400 dark:hover:bg-red-950/30"
                >
                  <Square size={10} className="fill-current"/>
                  <span className="max-sm:hidden">{L('停止', 'Stop')}</span>
                </button>
              </HoverTooltip>
            )}
          </div>
        )}
        {steward?.enabled && !steward.syncing && (
          <span className="max-sm:hidden">
            <HoverTooltip content={L('立即梳理一次', 'Sync once now')}>
              <button
                type="button"
                data-testid="steward-sync-icon"
                aria-label={L('立即梳理一次', 'Sync once now')}
                disabled={hub.sync.isPending}
                onClick={() => hub.sync.mutate(undefined, { onError: error => toast.show(error instanceof Error ? error.message : String(error), { tone: 'error' }) })}
                className="grid h-8 w-8 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40"
              >
                <RefreshCw size={15} className={hub.sync.isPending ? 'animate-spin' : ''}/>
              </button>
            </HoverTooltip>
          </span>
        )}
        {(mainSessionId || inboxCount > 0) && (
          <HoverTooltip content={inboxCount ? L(`有 ${inboxCount} 项待拍板`, `${inboxCount} decisions waiting`) : L('待拍板（暂无待处理）', 'Decisions (all caught up)')}>
            <button
              type="button"
              data-testid="ws-inbox-button"
              aria-label={L('打开待拍板', 'Open decisions')}
              onClick={() => onOpenInbox()}
              className="relative grid h-8 w-8 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
            >
              <Inbox size={16}/>
              {inboxCount > 0 && (
                <span className="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10.5px] font-semibold tabular-nums text-accent-fg">{inboxCount}</span>
              )}
            </button>
          </HoverTooltip>
        )}
      </header>
      <div className="flex min-h-0 flex-1">
        <div ref={contentRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="ui-ws-page mx-auto w-full max-w-[860px] px-10 pb-20 pt-5 max-md:px-3.5 max-md:pt-3.5" onKeyDown={onListKeyDown}>
            {hub.query.isPending && !snapshot ? (
              <div className="space-y-3 pt-2" aria-hidden="true">
                <div className="h-4 w-2/3 rounded bg-zinc-100 ui-skeleton"/>
                <div className="h-14 rounded-xl bg-zinc-50 ui-skeleton"/>
                <div className="h-14 rounded-xl bg-zinc-50 ui-skeleton"/>
              </div>
            ) : hub.query.isError && !snapshot ? (
              <div className="pt-16 text-center text-[13px] text-zinc-500">
                {L('事项总览加载失败。', 'Failed to load workstreams.')}
                <button type="button" onClick={() => void hub.query.refetch()} className="ml-2 underline decoration-zinc-300 underline-offset-4 hover:text-zinc-900">{L('重试', 'Retry')}</button>
              </div>
            ) : list.length === 0 ? (
              <div className="px-6 pb-10 pt-16 text-center" data-testid="ws-empty">
                <div className="mx-auto mb-3 grid h-9 w-9 place-items-center rounded-full border border-zinc-300 text-zinc-500">
                  {steward?.enabled ? <Check size={17}/> : <ShieldAlert size={17}/>}
                </div>
                <div className="text-[14px] font-medium text-zinc-800">
                  {steward?.enabled ? L('还没有事项', 'No workstreams yet') : L('看板管家当前默认关闭', 'Board steward is off by default')}
                </div>
                <p className="mx-auto mt-1.5 max-w-[400px] text-[12.5px] leading-[1.65] text-zinc-400">
                  {steward?.enabled
                    ? L(
                        '开启「纳管普通会话列表」后，无需主会话模式也能自动把普通会话与分支整理成事项，实时思考与 Token 消耗全程可见。',
                        'Enable "Include regular sessions" to organize regular chats and branches even without main-session mode, with live trace and token usage.'
                      )
                    : L(
                        '为避免后台静默消耗 Token，看板管家默认关闭且 0 后台调用。确认开启后即可按需梳理主会话便签或普通会话列表，所有开关随时无损可逆。',
                        'To prevent silent background token burn, the board steward starts off (0 background calls). Confirm to enable on-demand sync for tasks or regular sessions; every toggle is 100% reversible.'
                      )}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {!steward?.enabled ? (
                    <button
                      type="button"
                      data-testid="ws-enable-steward-cta"
                      onClick={() => setInspector({ open: true, tab: 'trace', confirmEnable: true })}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[9px] bg-accent px-3.5 text-[12.5px] font-medium text-accent-fg transition-opacity hover:opacity-90"
                    >
                      {L('确认开启看板管家…', 'Enable board steward…')}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={Boolean(steward?.syncing) || hub.sync.isPending}
                        onClick={() => hub.sync.mutate()}
                        className="inline-flex h-8 items-center gap-1.5 rounded-[9px] border border-zinc-200 px-3 text-[12.5px] font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50"
                      >
                        <RefreshCw size={13} className={steward?.syncing ? 'animate-spin' : ''}/>{L('立即梳理', 'Sync now')}
                      </button>
                      {!steward.includeRegularSessions && (
                        <button
                          type="button"
                          data-testid="ws-enable-regular-sessions-cta"
                          disabled={hub.updateConfig.isPending}
                          onClick={() => hub.updateConfig.mutate({ includeRegularSessions: true }, { onSuccess: () => hub.sync.mutate() })}
                          className="inline-flex h-8 items-center gap-1.5 rounded-[9px] border border-zinc-200 px-3 text-[12.5px] text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50"
                        >
                          <MessageSquare size={13}/>{L('同时纳管普通会话列表', 'Also track regular sessions')}
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            ) : (
              <>
                {!steward?.enabled && (
                  <div data-testid="ws-steward-off-notice" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-zinc-200 bg-zinc-50 px-3.5 py-2 text-[12.5px] text-zinc-600">
                    <span>{L('看板管家已关闭（0 后台 Token 消耗），以下历史事项快照已无损保留。', 'Board steward is off (0 background tokens). Existing workstream snapshots are preserved.')}</span>
                    <button
                      type="button"
                      onClick={() => setInspector({ open: true, tab: 'trace', confirmEnable: true })}
                      className="shrink-0 font-medium text-zinc-900 underline decoration-zinc-300 underline-offset-4 hover:decoration-zinc-700"
                    >
                      {L('重新开启', 'Re-enable')}
                    </button>
                  </div>
                )}
                <div
                  role="toolbar"
                  aria-label={L('按状态筛选事项', 'Filter workstreams by status')}
                  data-testid="ws-filter-bar"
                  className="ui-ws-status mb-6 flex flex-wrap items-center gap-1.5 px-3 max-md:gap-2 max-md:px-1"
                >
                  <ListFilter size={13} aria-hidden="true" className="mr-0.5 shrink-0 text-zinc-400"/>
                  {statusSegment('all', counts.open, L('进行中', 'Open'))}
                  {statusSegment('mine', counts.mine, L('轮到你', 'Your turn'), true)}
                  {statusSegment('unmerged', counts.unmerged, L('未合入分支', 'Unmerged branches'))}
                  {statusSegment('ready', counts.ready, L('可收尾', 'Ready to close'))}
                  {statusSegment('done', counts.done, L('已完结', 'Done'))}
                  {filter !== 'all' && (
                    <button
                      type="button"
                      data-testid="ws-filter-clear"
                      onClick={() => setFilter('all')}
                      className="ml-0.5 inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 max-md:h-8"
                    >
                      <X size={12}/>{L('清除', 'Clear')}
                    </button>
                  )}
                </div>
                {pendingProposals.length > 0 && !inspector.open && (
                  <section data-testid="ws-pending-proposals" className="mb-5 space-y-2.5">
                    <div className="flex items-center justify-between text-[12px] text-zinc-500">
                      <span className="font-medium text-zinc-700">
                        {L('管家待确认 Agentic 提案', 'Steward pending proposals')} <span className="tabular-nums text-zinc-400">{pendingProposals.length}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setInspector({ open: true, tab: 'trace' })}
                        className="text-[12px] text-zinc-500 transition-colors hover:text-zinc-900"
                      >
                        {L('查看管家 Trace', 'View Trace')}
                      </button>
                    </div>
                    {pendingProposals.map(proposal => (
                      <StewardProposalCard
                        key={proposal.id}
                        proposal={proposal}
                        busy={hub.applyProposal.isPending && hub.applyProposal.variables?.id === proposal.id}
                        onApply={handleApplyProposal}
                        onDismiss={handleDismissProposal}
                        {...((mainSessionId || inboxCount > 0) ? { onOpenInbox: () => onOpenInbox(`${STEWARD_PROPOSAL_PLUGIN_ID}:${proposal.id}`) } : {})}
                      />
                    ))}
                  </section>
                )}
                {groups.length === 0 && (
                  <p className="px-3 py-6 text-[13px] text-zinc-400">{L('没有符合这个筛选的事项。', 'Nothing matches this filter.')}</p>
                )}
                {groups.map((group, groupIndex) => {
                  const isDoneExpanded = group.key !== 'done' || filter === 'done' || doneOpen;
                  const { tone: groupTone, blockedCount, allBlocked } = resolveWorkstreamGroupMeta(group.key, group.items);
                  return (
                  <section
                    key={group.key}
                    className={groupIndex > 0 ? 'mt-6 border-t border-zinc-200/80 pt-5' : ''}
                    data-testid={`ws-group-${group.key}`}
                    data-group-tone={groupTone}
                  >
                    {group.key === 'done' && filter !== 'done' ? (
                      <button
                        type="button"
                        data-testid="ws-done-toggle"
                        data-group-tone="done"
                        aria-expanded={doneOpen}
                        onClick={() => setDoneOpen(value => !value)}
                        className="ui-ws-done-toggle group/done flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left text-[12.5px] font-semibold tracking-[0.01em] text-zinc-400 transition-colors hover:bg-zinc-50 hover:text-zinc-700"
                      >
                        <ChevronRight size={13} className={`ui-ws-done-chevron shrink-0 text-zinc-400 transition-transform duration-200 group-hover/done:text-zinc-600 ${doneOpen ? 'rotate-90' : ''}`}/>
                        <span className="shrink-0">{groupTitle(group.key)}</span>
                        <span
                          data-testid="ws-group-count-done"
                          className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-zinc-100/80 px-1.5 text-[11px] font-medium tabular-nums leading-none text-zinc-400 group-hover/done:text-zinc-600"
                        >
                          {group.items.length}
                        </span>
                        <span className="ml-auto min-w-0 truncate text-right text-[11.5px] font-normal text-zinc-400">
                          {L('可随时撤回或打回重看', 'Reopen or rework anytime')}
                        </span>
                      </button>
                    ) : (
                      <h2
                        data-testid={`ws-group-header-${group.key}`}
                        data-group-tone={groupTone}
                        className="ui-ws-group-head flex flex-wrap items-center gap-2 px-3 pb-2 text-[12.5px] font-semibold tracking-[0.01em]"
                      >
                        <i
                          aria-hidden="true"
                          data-testid={`ws-group-dot-${group.key}`}
                          className={`shrink-0 rounded-full ${
                            group.key === 'mine'
                              ? `${allBlocked ? 'ui-ws-dot-danger' : 'ui-ws-dot-attn'} h-2 w-2`
                              : group.key === 'ai'
                                ? 'ui-ws-group-dot-ai h-2 w-2'
                                : group.key === 'ready'
                                  ? 'ui-ws-dot-ready h-2 w-2'
                                  : 'ui-ws-dot-done h-[7px] w-[7px]'
                          }`}
                        />
                        <span
                          className={
                            group.key === 'mine'
                              ? (allBlocked ? 'ui-danger-text' : 'ui-attn-text')
                              : group.key === 'done'
                                ? 'text-zinc-500'
                                : 'text-zinc-700'
                          }
                        >
                          {groupTitle(group.key)}
                        </span>
                        <span
                          data-testid={`ws-group-count-${group.key}`}
                          className={`inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums leading-none ${
                            group.key === 'mine'
                              ? (allBlocked ? 'ui-danger-soft ui-danger-text' : 'ui-attn-soft ui-attn-text')
                              : group.key === 'ai'
                                ? 'bg-zinc-100 text-zinc-600'
                                : group.key === 'ready'
                                  ? 'border border-zinc-300 bg-transparent text-zinc-600'
                                  : 'bg-zinc-100/80 font-medium text-zinc-400'
                          }`}
                        >
                          {group.items.length}
                        </span>
                        {group.key === 'mine' && blockedCount > 0 && !allBlocked && (
                          <span
                            data-testid="ws-group-blocked-hint"
                            className="ui-danger-soft ui-danger-text inline-flex items-center gap-1 rounded-full px-1.5 py-[2px] text-[11px] font-medium tabular-nums leading-none"
                          >
                            <i aria-hidden="true" className="ui-ws-dot-danger h-1.5 w-1.5 shrink-0 rounded-full"/>
                            {L(`${blockedCount} 项阻塞`, `${blockedCount} blocked`)}
                          </span>
                        )}
                        {group.key === 'done' && (
                          <span className="ml-auto min-w-0 truncate text-right text-[11.5px] font-normal text-zinc-400">
                            {L('可随时撤回或打回重看', 'Reopen or rework anytime')}
                          </span>
                        )}
                        {group.key === 'ready' && group.items.length >= 2 && (
                          <button
                            type="button"
                            data-testid="ws-ready-batch-propose"
                            disabled={hub.proposeByFilter.isPending}
                            onClick={() => {
                              const hasSafe = group.items.some(item => !unmergedOf(item));
                              hub.proposeByFilter.mutate(
                                {
                                  kind: 'close_workstreams',
                                  filter: {
                                    balls: ['ready_to_close'],
                                    excludeActive: true,
                                    ...(hasSafe ? { excludeUnmerged: true } : {})
                                  }
                                },
                                {
                                  onSuccess: () => toast.show(L('已生成批量收尾提案，请确认后执行（0 Token）', 'Batch close proposal drafted for your review (0 tokens)')),
                                  onError: error => toast.show(error instanceof Error ? error.message : String(error), { tone: 'error' })
                                }
                              );
                            }}
                            className="ml-auto rounded-md border border-transparent px-2 py-0.5 text-[11.5px] font-medium text-zinc-500 transition-colors hover:border-zinc-200 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-45"
                          >
                            {L('生成批量收尾提案', 'Draft batch close')}
                          </button>
                        )}
                      </h2>
                    )}
                    {isDoneExpanded && group.items.map(ws => (
                      <WorkstreamRow
                        key={ws.id}
                        ws={ws}
                        hub={hub}
                        hasMainSession={Boolean(mainSessionId)}
                        selected={selectedId === ws.id}
                        expanded={expanded.has(ws.id)}
                        renaming={renamingId === ws.id}
                        guard={guardId === ws.id}
                        reworking={reworkId === ws.id}
                        onSelect={() => setSelectedId(ws.id)}
                        onToggle={() => { setSelectedId(ws.id); toggleExpanded(ws.id); }}
                        onStartRename={() => setRenamingId(ws.id)}
                        onRename={title => {
                          setRenamingId(undefined);
                          if (title && title !== ws.title) hub.update.mutate({ id: ws.id, patch: { title } });
                        }}
                        onCancelRename={() => setRenamingId(undefined)}
                        onAsk={() => ask(ws)}
                        onOpenInbox={cardKey => onOpenInbox(cardKey)}
                        onRequestClose={() => requestClose(ws)}
                        onForceClose={() => closeWorkstream(ws, true)}
                        onCancelGuard={() => setGuardId(undefined)}
                        onConfirmClose={() => closeWorkstream(ws)}
                        onStartRework={() => setReworkId(current => (current === ws.id ? undefined : ws.id))}
                        onSubmitRework={reason => reworkWorkstream(ws, reason)}
                        onCancelRework={() => setReworkId(undefined)}
                        onReopen={() => hub.reopen.mutate(ws.id, { onSuccess: () => toast.show(L(`已撤回「${ws.title}」的完结状态`, `Reopened "${ws.title}"`), { undo: () => hub.close.mutate({ id: ws.id, force: true }) }) })}
                        onTogglePin={() => hub.update.mutate({ id: ws.id, patch: { pinned: !ws.pinned } })}
                        onOpenLogs={() => setInspector({ open: true, focusId: ws.id, tab: 'changes' })}
                        onOpenSession={onOpenSession}
                        onCopied={() => toast.show(L('已复制', 'Copied'))}
                      />
                    ))}
                  </section>
                  );
                })}
                <div className="mt-5 flex flex-wrap gap-3.5 px-3 py-2 text-[11.5px] text-zinc-400 max-md:hidden">
                  <span>↑↓ {L('选择', 'select')}</span>
                  <span>↵ {L('展开', 'expand')}</span>
                  <span>@ {mainSessionId ? L('追问主会话', 'ask main session') : L('打开关联会话', 'open session')}</span>
                  <span>{L('双击标题改名', 'double-click a title to rename')}</span>
                </div>
              </>
            )}
          </div>
        </div>
        {panelMode === 'docked' && inspectorNode}
      </div>
      {panelMode !== 'docked' && inspectorNode}
      {toast.node}
    </div>
  );
}

function WorkstreamRow({
  ws,
  hub,
  hasMainSession,
  selected,
  expanded,
  renaming,
  guard,
  reworking,
  onSelect,
  onToggle,
  onStartRename,
  onRename,
  onCancelRename,
  onAsk,
  onOpenInbox,
  onRequestClose,
  onForceClose,
  onCancelGuard,
  onConfirmClose,
  onStartRework,
  onSubmitRework,
  onCancelRework,
  onReopen,
  onTogglePin,
  onOpenLogs,
  onOpenSession,
  onCopied
}: {
  ws: WorkstreamView;
  hub: WorkstreamsController;
  hasMainSession: boolean;
  selected: boolean;
  expanded: boolean;
  renaming: boolean;
  guard: boolean;
  reworking: boolean;
  onSelect(): void;
  onToggle(): void;
  onStartRename(): void;
  onRename(title: string): void;
  onCancelRename(): void;
  onAsk(): void;
  onOpenInbox(cardKey?: string): void;
  onRequestClose(): void;
  onForceClose(): void;
  onCancelGuard(): void;
  onConfirmClose(): void;
  onStartRework(): void;
  onSubmitRework(reason: string): void;
  onCancelRework(): void;
  onReopen(): void;
  onTogglePin(): void;
  onOpenLogs(): void;
  onOpenSession(sessionId: string): void;
  onCopied(): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const [reworkDraft, setReworkDraft] = useState('');

  useEffect(() => {
    if (!reworking) setReworkDraft('');
  }, [reworking]);
  const tone = ballTone(ws.ball);
  const group = groupOf(ws);
  const unmerged = unmergedOf(ws);
  const remoteNodes = workstreamRemoteNodes(ws);
  const stalled = stalledDays(ws.stalledSince);
  const pendingCount = ws.pendingCards.length;
  const showNext = (isMine(ws) || ws.ball === 'ready_to_close') && Boolean(ws.nextAction);
  const time = formatLocalizedRelativeTime(group === 'done' ? (ws.closedAt ?? ws.updatedAt) : ws.lastActivityAt, Date.now(), locale);
  const accepted = ws.tasks.filter(task => task.state === 'closed' && task.outcome === 'accepted').length;
  const linkedSessionId = ws.sessions[0]?.id ?? ws.tasks.find(t => t.sessionId)?.sessionId;
  const canAskOrOpen = hasMainSession || Boolean(linkedSessionId);
  const branchTone = unmerged && group !== 'done' ? (ws.ball === 'ai_working' ? 'dev' : 'attn') : undefined;
  const ballLabel = tone === 'attn'
    ? (ws.ball === 'user_review_merge' ? L('等你验收合入', 'Waiting for your review') : L('等你拍板', 'Waiting for your decision'))
    : tone === 'danger' ? L('阻塞', 'Blocked') : tone === 'ai' ? L('AI 推进中', 'AI working') : tone === 'ready' ? L('建议完结', 'Ready to close') : L('已完结', 'Done');

  const stop = (event: { stopPropagation(): void }) => event.stopPropagation();
  const copy = (text: string) => { void copyText(text).then(() => onCopied()); };

  const submitRework = () => {
    const clean = reworkDraft.trim();
    if (!clean || hub.rework.isPending) return;
    onSubmitRework(clean);
  };

  const reworkPresets = [
    L('请重新检查并补充验证证据', 'Recheck and add verification evidence'),
    L('还有边缘场景未覆盖，请再完善', 'Handle remaining edge cases'),
    L('体验与交互细节还不够顺手，再打磨一轮', 'Polish UX & interaction details')
  ];

  return (
    <div
      data-ws-id={ws.id}
      data-testid="ws-row"
      data-ball={ws.ball}
      tabIndex={0}
      role="group"
      aria-expanded={expanded}
      aria-label={ws.title}
      onFocus={onSelect}
      onClick={event => {
        if ((event.target as HTMLElement).closest('button, input, a, [data-ws-detail]')) return;
        onToggle();
      }}
      className={`ui-ws-row group/ws relative cursor-pointer rounded-xl px-3 pb-3 pt-[11px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-zinc-400/40 ${
        expanded || selected ? 'bg-zinc-100/70' : 'hover:bg-zinc-50'
      } ${group === 'done' ? 'opacity-80' : ''}`}
    >
      <div className="ui-ws-l1 flex min-w-0 items-center gap-2.5">
        <HoverTooltip content={ballLabel}>
          <i aria-label={ballLabel} className={`ui-ws-dot ui-ws-dot-${tone} relative h-[7px] w-[7px] shrink-0 rounded-full`}/>
        </HoverTooltip>
        {renaming ? (
          <input
            autoFocus
            defaultValue={ws.title}
            maxLength={80}
            aria-label={L('重命名事项', 'Rename workstream')}
            onClick={stop}
            onBlur={event => onRename(event.currentTarget.value.trim())}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); }
              if (event.key === 'Escape') { event.preventDefault(); onCancelRename(); }
            }}
            className="ui-ws-title min-w-0 flex-1 border-0 border-b border-zinc-400 bg-transparent p-0 text-[15px] font-semibold tracking-tight text-zinc-900 outline-none max-md:text-[16px]"
          />
        ) : (
          <span
            className="ui-ws-title min-w-0 truncate text-[15px] font-semibold tracking-tight text-zinc-900"
            onDoubleClick={event => { event.stopPropagation(); onStartRename(); }}
          >
            {ws.title}
          </span>
        )}
        {ws.pinned && <Pin aria-label={L('已置顶', 'Pinned')} size={12} className="ui-ws-pin -ml-1 shrink-0 text-zinc-400"/>}
        {ws.stage && <span className="ui-ws-stage shrink-0 whitespace-nowrap text-[13px] text-zinc-500">{ws.stage}</span>}
        {remoteNodes.length > 0 && (
          <span
            data-testid="ws-node-badge"
            className="inline-flex shrink-0 items-center rounded-md bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600"
          >
            @{remoteNodes[0]!.nodeName}{remoteNodes.length > 1 ? ` +${remoteNodes.length - 1}` : ''}
          </span>
        )}
        <span className="ui-ws-spacer flex-1"/>
        {stalled > 0 && group === 'mine' && (
          <span className="ui-ws-flag shrink-0 whitespace-nowrap text-[12px] text-zinc-500">{L(`停滞 ${stalled} 天`, `Stalled ${stalled}d`)}</span>
        )}
        {branchTone && unmerged && (
          <HoverTooltip content={`${unmerged.label}${unmerged.meta ? ` · ${unmerged.meta}` : ''}`}>
            <span className={`ui-ws-flag inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[12px] ${branchTone === 'attn' ? 'ui-attn-text' : 'text-zinc-500'}`}>
              <GitBranch size={13}/>{branchTone === 'attn' ? L('未合入', 'Unmerged') : L('开发中', 'In progress')}
            </span>
          </HoverTooltip>
        )}
        <span className="ui-ws-r relative flex h-6 min-w-[56px] shrink-0 items-center justify-end">
          <span className={`whitespace-nowrap text-[12px] tabular-nums text-zinc-400 transition-opacity max-md:!opacity-100 ${canAskOrOpen && !reworking ? 'group-focus-within/ws:opacity-0 group-hover/ws:opacity-0' : ''}`}>{time}</span>
          {canAskOrOpen && !reworking && (
            <span className="pointer-events-none absolute -right-1 top-0 flex opacity-0 transition-opacity group-focus-within/ws:pointer-events-auto group-focus-within/ws:opacity-100 group-hover/ws:pointer-events-auto group-hover/ws:opacity-100 max-md:hidden">
              <HoverTooltip content={hasMainSession ? L('带上下文追问主会话（@）', 'Ask the main session with context (@)') : L('打开关联会话继续', 'Open linked session')}>
                <button type="button" data-testid="ws-ask" onClick={event => { stop(event); onAsk(); }} aria-label={hasMainSession ? L('追问主会话', 'Ask main session') : L('打开会话', 'Open session')} className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-[12px] text-zinc-500 hover:bg-zinc-200/60 hover:text-zinc-900">
                  {hasMainSession ? <><AtSign size={13}/>{L('追问', 'Ask')}</> : <><MessageSquare size={12}/>{L('打开', 'Open')}</>}
                </button>
              </HoverTooltip>
            </span>
          )}
        </span>
        <span aria-hidden="true" className="ui-ws-br hidden"/>
      </div>
      {ws.progress && <p className={`ui-ws-l2 ml-[17px] mt-[3px] break-words text-[13.5px] leading-[1.6] text-zinc-500 ${expanded ? 'line-clamp-4' : 'line-clamp-1 max-md:line-clamp-2'}`}>{ws.progress}</p>}
      {showNext && (
        <div className="ml-[17px] mt-2 flex min-h-7 flex-wrap items-baseline gap-x-2.5 gap-y-1.5">
          <span className="shrink-0 text-[12px] text-zinc-400">{L('下一步', 'Next')}</span>
          <span className="min-w-0 flex-[1_1_200px] text-[13.5px] leading-[1.5] text-zinc-900">{ws.nextAction}</span>
          <span className="ml-auto flex shrink-0 self-center gap-1.5 max-md:ml-0">
            {pendingCount > 0 && hasMainSession && (
              <button
                type="button"
                data-testid="ws-open-inbox"
                onClick={event => { stop(event); onOpenInbox(ws.pendingCards[0] ? `${ws.pendingCards[0].pluginId}:${ws.pendingCards[0].instanceId}` : undefined); }}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[12.5px] font-medium text-zinc-800 transition-colors hover:border-zinc-300 hover:bg-zinc-50"
              >
                {L('去拍板', 'Decide')}<span className="tabular-nums text-zinc-400">{pendingCount}</span>
              </button>
            )}
            {ws.ball === 'ready_to_close' && (
              <>
                <button
                  type="button"
                  data-testid="ws-rework-trigger"
                  onClick={event => { stop(event); onStartRework(); }}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[12.5px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900"
                >
                  <CornerUpLeft size={12}/>{L('打回重看', 'Rework')}
                </button>
                <button
                  type="button"
                  data-testid="ws-confirm-close"
                  disabled={hub.close.isPending}
                  onClick={event => { stop(event); onConfirmClose(); }}
                  className="inline-flex h-7 items-center rounded-lg bg-accent px-3 text-[12.5px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {L('确认完结', 'Close it')}
                </button>
              </>
            )}
            {isMine(ws) && (
              <button
                type="button"
                data-testid="ws-rework-trigger"
                onClick={event => { stop(event); onStartRework(); }}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[12.5px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900"
              >
                <CornerUpLeft size={12}/>{L('打回重看', 'Rework')}
              </button>
            )}
          </span>
        </div>
      )}
      {group === 'done' && (
        <div className="ml-[17px] mt-2 flex flex-wrap items-center gap-2 text-[12px] text-zinc-500">
          <span>
            {L(`完结于 ${time}`, `Closed ${time}`)}
            {ws.tasks.length > 0 ? ` · ${L(`${ws.tasks.length} 个便签`, `${ws.tasks.length} task(s)`)}` : ''}
            {ws.sessions.length > 0 ? ` · ${L(`${ws.sessions.length} 条会话`, `${ws.sessions.length} session(s)`)}` : ''}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="ws-rework-trigger"
              onClick={event => { stop(event); onStartRework(); }}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-[12px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900"
            >
              <CornerUpLeft size={12}/>{L('打回重看', 'Rework')}
            </button>
            <button
              type="button"
              data-testid="ws-reopen"
              disabled={hub.reopen.isPending}
              onClick={event => { stop(event); onReopen(); }}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-300 bg-canvas px-2.5 text-[12px] font-medium text-zinc-900 transition-colors hover:bg-zinc-100 disabled:opacity-45"
            >
              <RotateCcw size={12}/>{L('撤回完结', 'Reopen')}
            </button>
          </span>
        </div>
      )}
      {reworking && (
        <div
          data-testid="ws-rework-box"
          data-ws-detail=""
          onClick={stop}
          className="ml-[17px] mt-2.5 rounded-xl border border-zinc-200 bg-canvas p-3"
        >
          <div className="flex items-center justify-between gap-2 text-[12px] font-medium text-zinc-700">
            <span>{L('打回重看 / 返工意见', 'Send back for rework')}</span>
            <span className="text-[11.5px] font-normal text-zinc-400">
              {ws.tasks.length > 0
                ? L('将把意见派回关联侧边便签续跑', 'Resumes linked side task with feedback')
                : ws.sessions.length > 0
                  ? L('将把意见派回关联普通会话重查', 'Dispatches feedback to linked session')
                  : L('将重新打开事项并记入审计轨迹', 'Reopens workstream with audit note')}
            </span>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {reworkPresets.map(preset => (
              <button
                key={preset}
                type="button"
                onClick={() => setReworkDraft(preset)}
                className="rounded-full border border-zinc-200 px-2.5 py-0.5 text-[11.5px] text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900"
              >
                {preset}
              </button>
            ))}
          </div>
          <textarea
            data-testid="ws-rework-input"
            autoFocus
            rows={2}
            value={reworkDraft}
            onChange={event => setReworkDraft(event.target.value)}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.key === 'Escape') { event.preventDefault(); onCancelRework(); }
              else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submitRework(); }
            }}
            placeholder={L('写明哪里需要重新看或补充修改（⌘↵ / Ctrl+↵ 提交）…', 'Describe what to recheck or fix (⌘↵ / Ctrl+↵ to send)…')}
            className="mt-2 block w-full resize-none rounded-lg border border-zinc-200 bg-zinc-50/60 px-2.5 py-2 text-[13px] leading-[1.55] text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-400"
          />
          <div className="mt-2 flex justify-end gap-1.5">
            <button
              type="button"
              onClick={onCancelRework}
              className="h-7 rounded-lg px-2.5 text-[12px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
            >
              {L('取消', 'Cancel')}
            </button>
            <button
              type="button"
              data-testid="ws-rework-submit"
              disabled={!reworkDraft.trim() || hub.rework.isPending}
              onClick={submitRework}
              className="inline-flex h-7 items-center gap-1 rounded-lg bg-accent px-3 text-[12px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              <CornerUpLeft size={12}/>{hub.rework.isPending ? L('派发中…', 'Sending…') : L('提交打回重看', 'Send for rework')}
            </button>
          </div>
        </div>
      )}
      <div className="ui-hub-collapse" data-open={expanded}>
        <div>
          {expanded && (
            <div data-ws-detail="" className="cursor-default pb-0.5 pl-[17px] pt-3.5">
              {ws.stageTrail.length > 0 && (
                <ol aria-label={L('阶段', 'Stages')} className="ui-ws-trail mb-4 flex flex-wrap items-center gap-y-1.5 text-[12.5px] text-zinc-400">
                  {ws.stageTrail.map((name, index) => {
                    const done = group === 'done' || index < ws.stageIndex;
                    const current = group !== 'done' && index === ws.stageIndex;
                    return (
                      <li key={`${name}-${index}`} className={`inline-flex items-center gap-[5px] whitespace-nowrap ${current ? 'font-semibold text-zinc-900' : done ? 'text-zinc-500' : ''}`}>
                        {done ? <Check size={11}/> : current ? <i className="inline-block h-1.5 w-1.5 rounded-full bg-zinc-900"/> : null}
                        {name}
                      </li>
                    );
                  })}
                </ol>
              )}
              {ws.deliverables.length > 0 && (
                <DetailSection title={L('交付物', 'Deliverables')}>
                  {ws.deliverables.map(item => {
                    const Icon = DELIVERABLE_ICON[item.kind] ?? FileText;
                    const attn = Boolean(item.unmerged) && ws.ball !== 'ai_working' && group !== 'done';
                    return (
                      <div key={`${item.kind}:${item.label}`} className="group/dv -mx-2 flex min-h-[30px] min-w-0 items-center gap-2.5 rounded-lg px-2 py-[3px] text-[13px] hover:bg-zinc-50">
                        <Icon size={14} className="shrink-0 text-zinc-400"/>
                        <span className="min-w-0 truncate font-mono text-[12.5px] text-zinc-900">{item.label}</span>
                        {item.meta && <span className={`shrink-0 whitespace-nowrap text-[12px] ${attn ? 'ui-attn-text' : 'text-zinc-500'}`}>{item.meta}</span>}
                        <HoverTooltip content={L('复制', 'Copy')}>
                          <button
                            type="button"
                            aria-label={L('复制', 'Copy')}
                            onClick={() => copy(item.path && item.kind !== 'branch' ? item.path : item.label)}
                            className="ml-auto grid h-6 w-6 shrink-0 place-items-center rounded-md text-zinc-400 opacity-0 transition-opacity hover:bg-zinc-200/60 hover:text-zinc-800 focus-visible:opacity-100 group-focus-within/dv:opacity-100 group-hover/dv:opacity-100 [@media(hover:none)]:opacity-100"
                          >
                            <Copy size={13}/>
                          </button>
                        </HoverTooltip>
                      </div>
                    );
                  })}
                </DetailSection>
              )}
              {ws.tasks.length > 0 && (
                <DetailSection title={L(`执行便签 · ${accepted}/${ws.tasks.length} 已验收`, `Tasks · ${accepted}/${ws.tasks.length} accepted`)}>
                  {ws.tasks.map(task => {
                    const state = taskStateLabel(task, L);
                    const sessionId = task.sessionId;
                    return (
                      <button
                        key={task.id}
                        type="button"
                        disabled={!sessionId}
                        onClick={() => {
                          if (!sessionId) return;
                          if (task.nodeId && task.nodeId !== 'local') {
                            registerSessionNode(sessionId, { nodeId: task.nodeId, nodeName: task.nodeName || task.nodeId });
                          }
                          onOpenSession(sessionId);
                        }}
                        className="-mx-2 flex min-h-[30px] w-[calc(100%+16px)] min-w-0 items-center gap-2.5 rounded-lg px-2 py-[3px] text-left text-[13px] hover:bg-zinc-50 disabled:cursor-default disabled:hover:bg-transparent"
                      >
                        <span className="min-w-0 truncate text-zinc-700">{task.title}</span>
                        {task.nodeId && task.nodeId !== 'local' && (
                          <span className="shrink-0 whitespace-nowrap rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-500">
                            @{task.nodeName || task.nodeId}
                          </span>
                        )}
                        {task.agentId && <span className="shrink-0 whitespace-nowrap text-[12px] text-zinc-400">{task.agentId}</span>}
                        <span className={`ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[12px] ${state.danger ? 'text-red-600' : state.attn ? 'ui-attn-text' : 'text-zinc-500'}`}>
                          {state.done && <Check size={12}/>}{state.text}
                        </span>
                      </button>
                    );
                  })}
                </DetailSection>
              )}
              {(ws.sessions?.length ?? 0) > 0 && (
                <DetailSection title={L(`关联普通会话 · ${ws.sessions.length} 条`, `Regular sessions · ${ws.sessions.length}`)}>
                  {ws.sessions.map(session => {
                    const state = sessionStateLabel(session, L);
                    return (
                      <button
                        key={session.id}
                        type="button"
                        data-testid="ws-session-link"
                        onClick={() => {
                          if (session.nodeId && session.nodeId !== 'local') {
                            registerSessionNode(session.id, { nodeId: session.nodeId, nodeName: session.nodeName || session.nodeId });
                          }
                          onOpenSession(session.id);
                        }}
                        className="-mx-2 flex min-h-[30px] w-[calc(100%+16px)] min-w-0 items-center gap-2.5 rounded-lg px-2 py-[3px] text-left text-[13px] hover:bg-zinc-50"
                      >
                        <MessageSquare size={12} className="shrink-0 text-zinc-400"/>
                        <span className="min-w-0 truncate text-zinc-700">{session.title}</span>
                        {session.nodeId && session.nodeId !== 'local' && (
                          <span className="shrink-0 whitespace-nowrap rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-500">
                            @{session.nodeName || session.nodeId}
                          </span>
                        )}
                        <span className="shrink-0 whitespace-nowrap text-[12px] text-zinc-400">{session.agentId}</span>
                        <span className={`ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[12px] ${state.danger ? 'text-red-600' : state.attn ? 'ui-attn-text' : 'text-zinc-500'}`}>
                          {state.done && <Check size={12}/>}{state.text}
                        </span>
                      </button>
                    );
                  })}
                </DetailSection>
              )}
              {ws.pendingCards.length > 0 && hasMainSession && (
                <DetailSection title={L('直连待拍板', 'Linked decisions')}>
                  {ws.pendingCards.map(card => (
                    <button
                      key={`${card.pluginId}:${card.instanceId}`}
                      type="button"
                      onClick={() => onOpenInbox(`${card.pluginId}:${card.instanceId}`)}
                      className="-mx-2 flex min-h-[30px] w-[calc(100%+16px)] min-w-0 items-center gap-2.5 rounded-lg px-2 py-[3px] text-left text-[13px] hover:bg-zinc-50"
                    >
                      <i aria-hidden="true" className="ui-attn-dot h-1.5 w-1.5 shrink-0 rounded-full"/>
                      <span className="min-w-0 truncate text-zinc-800">{card.title || card.instanceId}</span>
                      <ChevronRight size={13} className="ml-auto shrink-0 text-zinc-400"/>
                    </button>
                  ))}
                </DetailSection>
              )}
              {guard && unmerged && (
                <div data-testid="ws-close-guard" className="ui-attn-soft mb-1 mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-[10px] px-3 py-2.5 text-[13px] text-zinc-900">
                  <GitBranch size={14} className="ui-attn-text shrink-0"/>
                  <span className="min-w-0 flex-1 basis-[180px]"><code className="font-mono text-[12px]">{unmerged.label}</code>{L(' 还没合入，确定现在完结？', ' is not merged yet — close anyway?')}</span>
                  <span className="ml-auto flex shrink-0 items-center gap-1.5">
                    <button type="button" onClick={onCancelGuard} className="h-7 rounded-md px-2 text-[12.5px] text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900">{L('再想想', 'Not yet')}</button>
                    <button type="button" data-testid="ws-force-close" onClick={onForceClose} className="h-7 rounded-lg border border-zinc-300 bg-canvas px-2.5 text-[12.5px] font-medium text-zinc-900 hover:bg-zinc-50">{L('仍然完结', 'Close anyway')}</button>
                  </span>
                </div>
              )}
              <div className="-mx-2 mt-1 flex flex-wrap gap-1">
                {canAskOrOpen && (
                  <DetailAction onClick={onAsk}>
                    {hasMainSession ? <><AtSign size={13}/>{L('追问主会话', 'Ask main session')}</> : <><MessageSquare size={12}/>{L('打开关联会话', 'Open session')}</>}
                  </DetailAction>
                )}
                <DetailAction onClick={onStartRework}><CornerUpLeft size={12}/>{L('打回重看', 'Rework')}</DetailAction>
                <DetailAction onClick={onOpenLogs}>{L('管家日志', 'Steward log')}</DetailAction>
                <DetailAction onClick={onTogglePin}>{ws.pinned ? L('取消置顶', 'Unpin') : L('置顶', 'Pin')}</DetailAction>
                {group === 'done'
                  ? <DetailAction onClick={onReopen}><RotateCcw size={12}/>{L('撤回完结', 'Reopen')}</DetailAction>
                  : ws.ball !== 'ready_to_close' && <DetailAction testId="ws-close-more" onClick={onRequestClose}>{L('完结…', 'Close…')}</DetailAction>}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mb-3.5">
      <div className="mb-1 text-[11.5px] tracking-wide text-zinc-400 tabular-nums">{title}</div>
      {children}
    </div>
  );
}

function DetailAction({ onClick, testId, children }: { onClick(): void; testId?: string; children: ReactNode }) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] text-zinc-500 transition-colors hover:bg-zinc-200/60 hover:text-zinc-900"
    >
      {children}
    </button>
  );
}
