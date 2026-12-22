import { memo, useMemo, useState } from 'react';
import { Archive, Bot, ChevronRight, Folder, MessageSquare, MessageSquarePlus, PawPrint, Pencil, Pin, Search, Settings, Share2, X } from 'lucide-react';
import { isStewardSession } from '@agent-dock/agent-dock-shared';
import type { Agent, LarkBotConfig, NodeDescriptor, Session } from '../api';
import { useBi, useLocale } from '../i18n';
import { AgentIcon } from '../AgentIcon';
import { filterSessionsByNode, hasRemoteNodes, isRemoteNodeId } from '../nodes/node-routing';
import { groupSessions, groupSessionsByTime, relativeTimeLabel, searchSessions, sessionActivityTime, sessionLabel } from '../session-groups';
import {
  DEFAULT_SIDEBAR_SECTION_COLLAPSED,
  normalizeSidebarSectionCollapsed,
  partitionTimeViewSections,
  resolveSessionSuffixTag,
  toggleSidebarSectionCollapsed,
  type SidebarListSectionKey,
  type SidebarSectionCollapseState
} from '../session-list-sections';
import { busyStates, sessionStateLabel } from '../session-states';
import { isSessionPinned, splitPinned } from '../sidebar-pins';
import { blurActiveEditableElement } from '../mobile-ui';
import { MobileKittenIcon } from './MobileTabBar';
import { SwipeRow } from './SwipeRow';
import { useLongPress } from './gestures';
import { useMobileSheetStore } from './sheet-store';

/**
 * Mobile Sessions Tab Page (`会话`):
 * - iOS Large Header + Settings gear + New Chat compose button
 * - Inline Search bar that switches to top-aligned full-screen search above keyboard (fixes F1)
 * - `[按时间 | 按项目]` segmented toggle
 * - Pinned Main Kitten card (or Adopt invite card when not yet adopted)
 * - 68px session rows with 42px avatar + corner status dot, relative time, left-swipe Pin/Archive,
 *   and long-press Action Sheet. STRICTLY filters out `isStewardSession()` so Steward ACP sessions never pollute!
 */
export const MobileSessionsPage = memo(function MobileSessionsPage({
  sessions,
  agents,
  mainSession,
  mainSessionId,
  ancestorSessionIds,
  mainTaskSessionIds,
  larkBots,
  sectionCollapsed: externalSectionCollapsed,
  onToggleSection,
  companionName,
  pendingDecisionCount,
  activeWorkstreamCount,
  activeSessionId,
  grouping,
  onGroupingChange,
  nodes,
  nodeFilter = 'all',
  onNodeFilterChange,
  onSelectSession,
  onOpenMain,
  onNewChat,
  onOpenSettings,
  onTogglePin,
  onArchiveSession,
  onRenameSession,
  onAdoptSession,
  onExportTrace
}: {
  sessions: readonly Session[];
  agents: readonly Agent[];
  mainSession?: Session;
  mainSessionId?: string;
  ancestorSessionIds?: readonly string[];
  mainTaskSessionIds?: ReadonlySet<string>;
  larkBots?: readonly LarkBotConfig[];
  sectionCollapsed?: SidebarSectionCollapseState;
  onToggleSection?(key: SidebarListSectionKey): void;
  companionName: string;
  pendingDecisionCount: number;
  activeWorkstreamCount: number;
  activeSessionId?: string;
  grouping: 'time' | 'project';
  onGroupingChange(mode: 'time' | 'project'): void;
  nodes?: readonly NodeDescriptor[];
  nodeFilter?: string;
  onNodeFilterChange?(next: string): void;
  onSelectSession(sessionId: string): void;
  onOpenMain(): void;
  onNewChat(): void;
  onOpenSettings(): void;
  onTogglePin(session: Session): void;
  onArchiveSession(session: Session): void;
  onRenameSession(session: Session, nextTitle: string): void;
  onAdoptSession(session: Session): void;
  onExportTrace(session: Session): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const [searchActive, setSearchActive] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [localSectionCollapsed, setLocalSectionCollapsed] = useState<SidebarSectionCollapseState>(DEFAULT_SIDEBAR_SECTION_COLLAPSED);
  const sectionCollapsed = externalSectionCollapsed
    ? normalizeSidebarSectionCollapsed(externalSectionCollapsed)
    : localSectionCollapsed;
  const handleToggleSection = (key: SidebarListSectionKey) => {
    if (onToggleSection) {
      onToggleSection(key);
    } else {
      setLocalSectionCollapsed(current => toggleSidebarSectionCollapsed(current, key));
    }
  };
  const botNameFor = (session: Session) => larkBots?.find(bot => session.sourceId?.startsWith(`${bot.appId}:`))?.name;

  const showNodeFilter = useMemo(() => hasRemoteNodes(nodes), [nodes]);

  // Hard invariant: Steward managed ACP sessions NEVER appear in the regular Sessions list.
  const regularSessions = useMemo(() => {
    const base = sessions.filter(s => !isStewardSession(s) && !s.archivedAt && s.id !== mainSessionId);
    return showNodeFilter ? filterSessionsByNode(base, nodeFilter) : base;
  }, [mainSessionId, nodeFilter, sessions, showNodeFilter]);

  const agentById = useMemo(() => new Map(agents.map(a => [a.id, a])), [agents]);
  const { pinned, rest } = useMemo(() => splitPinned(regularSessions, isSessionPinned), [regularSessions]);
  const timeViewSections = useMemo(
    () => partitionTimeViewSections(rest, { mainSessionId, ancestorSessionIds, mainTaskSessionIds }),
    [rest, mainSessionId, ancestorSessionIds, mainTaskSessionIds]
  );
  const regularTimeGroups = useMemo(
    () => groupSessionsByTime(timeViewSections.regular, new Date(), locale),
    [locale, timeViewSections.regular]
  );
  const projectGroups = useMemo(() => groupSessions(regularSessions, [...agents]), [agents, regularSessions]);

  const searchHits = useMemo(() => {
    if (!searchActive) return [];
    const pool = mainSession && !isStewardSession(mainSession) ? [mainSession, ...regularSessions] : regularSessions;
    return searchSessions(pool, [...agents], searchQuery);
  }, [agents, mainSession, regularSessions, searchActive, searchQuery]);

  const openSessionActionSheet = (session: Session) => {
    const agent = agentById.get(session.agentId);
    const title = sessionLabel(session, agent?.name);
    const isPinned = Boolean(session.pinnedAt);

    const openRenameFrame = () => {
      const RenameBody = () => {
        const [draft, setDraft] = useState(session.customTitle ?? title);
        return (
          <div className="space-y-3 pb-2">
            <input
              autoFocus
              value={draft}
              onChange={event => setDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  const next = draft.trim();
                  if (next) onRenameSession(session, next);
                  useMobileSheetStore.getState().closeSheet();
                }
              }}
              className="h-12 w-full rounded-xl border border-zinc-300 bg-canvas px-3 text-[16px] text-zinc-900"
            />
            <button
              type="button"
              onClick={() => {
                const next = draft.trim();
                if (next) onRenameSession(session, next);
                useMobileSheetStore.getState().closeSheet();
              }}
              className="h-[46px] w-full rounded-2xl bg-accent text-[15px] font-semibold text-accent-fg"
            >
              {L('保存标题', 'Save title')}
            </button>
          </div>
        );
      };
      useMobileSheetStore.getState().pushSheet({
        id: `rename-${session.id}`,
        title: L('重命名会话', 'Rename session'),
        content: <RenameBody/>
      });
    };

    useMobileSheetStore.getState().openSheet({
      id: `sess-menu-${session.id}`,
      title,
      testId: 'mobile-session-action-sheet',
      content: (
        <div className="flex flex-col divide-y divide-zinc-200/70">
          <button
            type="button"
            onClick={openRenameFrame}
            className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <Pencil size={18} className="text-zinc-500"/>
            <span>{L('重命名', 'Rename')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              useMobileSheetStore.getState().closeSheet();
              onTogglePin(session);
            }}
            className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <Pin size={18} className="text-zinc-500"/>
            <span>{isPinned ? L('取消置顶', 'Unpin') : L('置顶', 'Pin')}</span>
          </button>
          {mainSessionId && session.id !== mainSessionId && (
            <button
              type="button"
              onClick={() => {
                useMobileSheetStore.getState().closeSheet();
                onAdoptSession(session);
              }}
              className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
            >
              <PawPrint size={18} className="text-zinc-500"/>
              <span>{L(`交给${companionName}接管`, `Hand over to ${companionName}`)}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              useMobileSheetStore.getState().closeSheet();
              onExportTrace(session);
            }}
            className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <Share2 size={18} className="text-zinc-500"/>
            <span>{L('导出 Trace', 'Export Trace')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              useMobileSheetStore.getState().closeSheet();
              onArchiveSession(session);
            }}
            className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-red-600 active:bg-red-50 dark:text-red-400"
          >
            <Archive size={18}/>
            <span>{L('归档会话', 'Archive session')}</span>
          </button>
        </div>
      )
    });
  };

  if (searchActive) {
    return (
      <section data-testid="mobile-session-search-page" className="flex h-full min-h-0 flex-col bg-canvas text-zinc-900">
        <header className="ui-phone-topbar flex shrink-0 items-center gap-2 border-b border-zinc-200 bg-canvas px-3">
          <div className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-xl bg-zinc-100 px-3">
            <Search size={16} className="shrink-0 text-zinc-400"/>
            <input
              autoFocus
              data-testid="mobile-session-search-input"
              value={searchQuery}
              onChange={event => setSearchQuery(event.target.value)}
              placeholder={L('搜索会话标题、Agent 或目录…', 'Search sessions, agent, or folder…')}
              className="min-w-0 flex-1 border-0 bg-transparent text-[16px] text-zinc-900 outline-none placeholder:text-zinc-400"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={L('清空搜索', 'Clear search')}
                className="grid h-7 w-7 place-items-center rounded-full text-zinc-400"
              >
                <X size={15}/>
              </button>
            )}
          </div>
          <button
            type="button"
            data-testid="mobile-session-search-cancel"
            onClick={() => { blurActiveEditableElement(); setSearchActive(false); setSearchQuery(''); }}
            className="h-11 shrink-0 px-2 text-[15.5px] font-medium text-zinc-700"
          >
            {L('取消', 'Cancel')}
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-8">
          {searchHits.length === 0 ? (
            <div className="px-6 py-14 text-center text-[14px] text-zinc-400">
              {L('没有匹配的会话', 'No matching sessions')}
            </div>
          ) : (
            searchHits.map(({ session, agentName }) => (
              <button
                key={session.id}
                type="button"
                onClick={() => {
                  blurActiveEditableElement();
                  setSearchActive(false);
                  setSearchQuery('');
                  onSelectSession(session.id);
                }}
                className="flex min-h-[64px] w-full items-center gap-3 border-b border-zinc-200/70 px-4 py-2.5 text-left active:bg-zinc-100"
              >
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-zinc-100">
                  <AgentIcon agentId={session.agentId} agentName={agentName} size={18}/>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15.5px] font-medium text-zinc-900">
                    {sessionLabel(session, agentName)}
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 font-mono text-[12.5px] text-zinc-400">
                    {isRemoteNodeId(session.nodeId) && (
                      <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 font-sans text-[11px] font-medium text-zinc-600">
                        @{session.nodeName || session.nodeId}
                      </span>
                    )}
                    <span className="min-w-0 truncate">{agentName} · {session.cwd}</span>
                  </span>
                </span>
              </button>
            ))
          )}
        </div>
      </section>
    );
  }

  const mainBusy = Boolean(mainSession && busyStates.has(mainSession.state));

  return (
    <section data-testid="mobile-sessions-page" className="flex h-full min-h-0 flex-col bg-canvas text-zinc-900">
      <header className="ui-phone-large-head shrink-0 bg-canvas px-4 pb-1.5">
        <div className="flex h-11 items-center gap-1">
          <h1 className="m-0 flex-1 text-[30px] font-bold tracking-[-0.02em] text-zinc-900">
            {L('会话', 'Sessions')}
          </h1>
          <button
            type="button"
            data-testid="mobile-sessions-settings-btn"
            onClick={onOpenSettings}
            aria-label={L('打开设置', 'Open settings')}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
          >
            <Settings size={21}/>
          </button>
          <button
            type="button"
            data-testid="mobile-sessions-new-btn"
            onClick={onNewChat}
            aria-label={L('新建对话', 'New chat')}
            className="-mr-1.5 grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
          >
            <MessageSquarePlus size={21}/>
          </button>
        </div>

        <button
          type="button"
          data-testid="mobile-sessions-search-trigger"
          onClick={() => setSearchActive(true)}
          className="mt-1 flex h-[38px] w-full items-center gap-2 rounded-xl bg-zinc-100 px-3 text-left text-[15px] text-zinc-400 active:bg-zinc-200/70"
        >
          <Search size={16} className="shrink-0"/>
          <span>{L('搜索会话与消息', 'Search sessions & messages')}</span>
        </button>

        <div
          role="tablist"
          aria-label={L('会话分组方式', 'Session grouping')}
          className="mt-2 flex h-9 rounded-xl bg-zinc-100 p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={grouping === 'time'}
            onClick={() => onGroupingChange('time')}
            className={`flex-1 rounded-[9px] text-[14px] font-medium transition-colors ${
              grouping === 'time' ? 'bg-canvas text-zinc-900 shadow-sm' : 'text-zinc-500'
            }`}
          >
            {L('按时间', 'By Time')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={grouping === 'project'}
            onClick={() => onGroupingChange('project')}
            className={`flex-1 rounded-[9px] text-[14px] font-medium transition-colors ${
              grouping === 'project' ? 'bg-canvas text-zinc-900 shadow-sm' : 'text-zinc-500'
            }`}
          >
            {L('按项目', 'By Project')}
          </button>
        </div>

        {showNodeFilter && nodes && onNodeFilterChange && (
          <div
            role="tablist"
            aria-label={L('按节点筛选会话', 'Filter sessions by node')}
            data-testid="mobile-sessions-node-filter"
            className="no-scrollbar mt-2 flex items-center gap-1.5 overflow-x-auto pb-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={nodeFilter === 'all'}
              data-testid="mobile-sessions-node-all"
              onClick={() => onNodeFilterChange('all')}
              className={`inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full border px-3 text-[12.5px] font-medium transition-colors ${
                nodeFilter === 'all'
                  ? 'border-transparent bg-accent text-accent-fg'
                  : 'border-zinc-200 bg-transparent text-zinc-600'
              }`}
            >
              {L('全部', 'All')}
            </button>
            {nodes.map(node => {
              const active = nodeFilter === node.id;
              const dotClass = node.isLocal || node.status === 'online'
                ? 'bg-emerald-500'
                : node.status === 'connecting'
                  ? 'ui-attn-dot'
                  : node.status === 'revoked'
                    ? 'bg-red-500'
                    : 'bg-zinc-400';
              return (
                <button
                  key={node.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`mobile-sessions-node-${node.id}`}
                  onClick={() => onNodeFilterChange(node.id)}
                  className={`inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[12.5px] font-medium transition-colors ${
                    active
                      ? 'border-transparent bg-accent text-accent-fg'
                      : 'border-zinc-200 bg-transparent text-zinc-600'
                  }`}
                >
                  <i aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}/>
                  <span className="max-w-[110px] truncate">{node.isLocal ? L('本机', 'Local') : node.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </header>

      <div
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        style={{ paddingBottom: 'calc(var(--m-tab) + var(--m-sab) + 16px)' }}
      >
        <button
          type="button"
          data-testid="mobile-kitten-pinned-card"
          onClick={onOpenMain}
          className="mx-4 mt-2.5 flex w-[calc(100%-32px)] items-center gap-3 rounded-2xl bg-zinc-100/90 px-3.5 py-3 text-left active:bg-zinc-200/70"
        >
          <span className={`relative grid h-11 w-11 shrink-0 place-items-center rounded-full bg-canvas text-zinc-800 ${mainBusy ? 'ui-phone-breathe-ring' : ''}`}>
            <MobileKittenIcon size={26}/>
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[16px] font-semibold text-zinc-900">
              {mainSessionId
                ? `${companionName} · ${L('主会话', 'Main')}`
                : L('认领主会话小猫', 'Adopt Companion')}
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 text-[13px] text-zinc-500">
              {pendingDecisionCount > 0 && (
                <>
                  <i aria-hidden="true" className="ui-attn-dot h-1.5 w-1.5 rounded-full"/>
                  <span className="ui-attn-text font-medium tabular-nums">
                    {L(`${pendingDecisionCount} 项待拍板`, `${pendingDecisionCount} pending`)}
                  </span>
                  <span>·</span>
                </>
              )}
              <span className="truncate tabular-nums">
                {mainSessionId
                  ? L(`${activeWorkstreamCount} 个事项进行中`, `${activeWorkstreamCount} active workstreams`)
                  : L('一键开启贴身督办与派单', 'Set up your main copilot')}
              </span>
            </span>
          </span>
          <ChevronRight size={17} className="shrink-0 text-zinc-400"/>
        </button>

        {grouping === 'time' ? (
          <>
            {pinned.length > 0 && (
              <div>
                <div className="flex items-center gap-1 px-4 pb-1 pt-4 text-[13px] font-medium text-amber-600">
                  <Pin size={12} className="fill-current"/>
                  <span>{L('置顶', 'Pinned')}</span>
                </div>
                {pinned.map(session => (
                  <MobileSessionListRow
                    key={session.id}
                    session={session}
                    agent={agentById.get(session.agentId)}
                    botName={botNameFor(session)}
                    active={activeSessionId === session.id}
                    locale={locale}
                    onSelect={() => onSelectSession(session.id)}
                    onPin={() => onTogglePin(session)}
                    onArchive={() => onArchiveSession(session)}
                    onLongPress={() => openSessionActionSheet(session)}
                  />
                ))}
              </div>
            )}

            {timeViewSections.regular.length > 0 && (
              <section data-testid="mobile-section-regular" className="pt-3">
                <button
                  type="button"
                  data-testid="mobile-section-regular-toggle"
                  aria-expanded={!sectionCollapsed.regular}
                  onClick={() => handleToggleSection('regular')}
                  className="flex min-h-[40px] w-full items-center gap-2 px-4 text-left text-[13.5px] font-medium text-zinc-600 active:bg-zinc-100"
                >
                  <ChevronRight size={14} className={`shrink-0 text-zinc-400 transition-transform duration-200 ${sectionCollapsed.regular ? '' : 'rotate-90'}`}/>
                  <MessageSquare size={14} className="shrink-0 text-zinc-400"/>
                  <span className="min-w-0 flex-1 truncate">{L('新建会话', 'Conversations')}</span>
                  <span className="shrink-0 rounded-full bg-zinc-100 px-2 py-0.5 text-[12px] tabular-nums text-zinc-500">
                    {timeViewSections.regular.length}
                  </span>
                </button>
                {!sectionCollapsed.regular && regularTimeGroups.map(group => (
                  <div key={group.key}>
                    <div className="px-4 pb-1 pt-2.5 text-[12.5px] font-medium text-zinc-400">{group.label}</div>
                    {group.sessions.map(session => (
                      <MobileSessionListRow
                        key={session.id}
                        session={session}
                        agent={agentById.get(session.agentId)}
                        botName={botNameFor(session)}
                        active={activeSessionId === session.id}
                        locale={locale}
                        onSelect={() => onSelectSession(session.id)}
                        onPin={() => onTogglePin(session)}
                        onArchive={() => onArchiveSession(session)}
                        onLongPress={() => openSessionActionSheet(session)}
                      />
                    ))}
                  </div>
                ))}
              </section>
            )}

            {timeViewSections.mainTasks.length > 0 && (
              <section data-testid="mobile-section-mainTasks" className="pt-3">
                <button
                  type="button"
                  data-testid="mobile-section-mainTasks-toggle"
                  aria-expanded={!sectionCollapsed.mainTasks}
                  onClick={() => handleToggleSection('mainTasks')}
                  className="flex min-h-[40px] w-full items-center gap-2 px-4 text-left text-[13.5px] font-medium text-zinc-700 active:bg-zinc-100"
                >
                  <ChevronRight size={14} className={`shrink-0 text-zinc-400 transition-transform duration-200 ${sectionCollapsed.mainTasks ? '' : 'rotate-90'}`}/>
                  <PawPrint size={14} className="shrink-0 text-amber-600"/>
                  <span className="min-w-0 flex-1 truncate">{L('主会话任务', 'Main Tasks')}</span>
                  {timeViewSections.mainTasks.some(s => busyStates.has(s.state)) && (
                    <i aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"/>
                  )}
                  <span className="shrink-0 rounded-full bg-zinc-100 px-2 py-0.5 text-[12px] tabular-nums text-zinc-500">
                    {timeViewSections.mainTasks.length}
                  </span>
                </button>
                {!sectionCollapsed.mainTasks && timeViewSections.mainTasks.map(session => (
                  <MobileSessionListRow
                    key={session.id}
                    session={session}
                    agent={agentById.get(session.agentId)}
                    botName={botNameFor(session)}
                    inMainTasksSection
                    active={activeSessionId === session.id}
                    locale={locale}
                    onSelect={() => onSelectSession(session.id)}
                    onPin={() => onTogglePin(session)}
                    onArchive={() => onArchiveSession(session)}
                    onLongPress={() => openSessionActionSheet(session)}
                  />
                ))}
              </section>
            )}

            {timeViewSections.machine.length > 0 && (
              <section data-testid="mobile-section-machine" className="mt-3 border-t border-zinc-200/70 pt-2">
                <button
                  type="button"
                  data-testid="mobile-section-machine-toggle"
                  aria-expanded={!sectionCollapsed.machine}
                  onClick={() => handleToggleSection('machine')}
                  className="flex min-h-[44px] w-full items-center gap-2 px-4 text-left text-[13.5px] font-medium text-zinc-500 active:bg-zinc-100"
                >
                  <ChevronRight size={14} className={`shrink-0 text-zinc-400 transition-transform duration-200 ${sectionCollapsed.machine ? '' : 'rotate-90'}`}/>
                  <Bot size={14} className="shrink-0 text-zinc-400"/>
                  <span className="min-w-0 flex-1 truncate">{L('自动 / 机器会话', 'Automated')}</span>
                  {timeViewSections.machine.some(s => busyStates.has(s.state)) && (
                    <i aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500"/>
                  )}
                  <span className="shrink-0 rounded-full bg-zinc-100 px-2 py-0.5 text-[12px] tabular-nums text-zinc-500">
                    {timeViewSections.machine.length}
                  </span>
                </button>
                {!sectionCollapsed.machine && timeViewSections.machine.map(session => (
                  <MobileSessionListRow
                    key={session.id}
                    session={session}
                    agent={agentById.get(session.agentId)}
                    botName={botNameFor(session)}
                    active={activeSessionId === session.id}
                    locale={locale}
                    onSelect={() => onSelectSession(session.id)}
                    onPin={() => onTogglePin(session)}
                    onArchive={() => onArchiveSession(session)}
                    onLongPress={() => openSessionActionSheet(session)}
                  />
                ))}
              </section>
            )}
          </>
        ) : (
          projectGroups.map(workspace => (
            <div key={workspace.cwd}>
              <div className="flex items-center gap-1.5 px-4 pb-1 pt-4 text-[13px] font-medium text-zinc-500">
                <Folder size={13} className="shrink-0 text-zinc-400"/>
                <span className="truncate">{workspace.label}</span>
              </div>
              {workspace.agents.flatMap(group => group.sessions).map(session => (
                <MobileSessionListRow
                  key={session.id}
                  session={session}
                  agent={agentById.get(session.agentId)}
                  botName={botNameFor(session)}
                  active={activeSessionId === session.id}
                  locale={locale}
                  onSelect={() => onSelectSession(session.id)}
                  onPin={() => onTogglePin(session)}
                  onArchive={() => onArchiveSession(session)}
                  onLongPress={() => openSessionActionSheet(session)}
                />
              ))}
            </div>
          ))
        )}

        {regularSessions.length === 0 ? (
          <div className="px-6 py-12 text-center text-[14px] text-zinc-400">
            {L('暂无普通会话，点右上角新建一个对话', 'No ordinary sessions yet — tap compose to start one')}
          </div>
        ) : (
          <p className="px-4 py-4 text-center text-[12.5px] text-zinc-400">
            {L('左滑置顶 / 归档 · 长按更多操作', 'Swipe left to pin/archive · Long-press for more')}
          </p>
        )}
      </div>
    </section>
  );
});

const MobileSessionListRow = memo(function MobileSessionListRow({
  session,
  agent,
  botName,
  inMainTasksSection = false,
  active,
  locale,
  onSelect,
  onPin,
  onArchive,
  onLongPress
}: {
  session: Session;
  agent?: Agent;
  botName?: string;
  inMainTasksSection?: boolean;
  active: boolean;
  locale: 'zh-CN' | 'en-US';
  onSelect(): void;
  onPin(): void;
  onArchive(): void;
  onLongPress(): void;
}) {
  const L = useBi();
  const title = sessionLabel(session, agent?.name);
  const suffixTag = resolveSessionSuffixTag(session, { botName, locale, inMainTasksSection });
  const rel = relativeTimeLabel(sessionActivityTime(session), Date.now(), locale);
  const waiting = session.state === 'waiting_for_permission';
  const failed = session.state === 'failed';
  const running = busyStates.has(session.state) && !waiting;
  const preview = waiting
    ? L('等待你的确认 / 授权', 'Waiting for your confirmation')
    : failed
      ? (session.error || L('运行出错中断', 'Run interrupted with error'))
      : running
        ? sessionStateLabel(session.state, session.interruptIntent, locale)
        : (agent?.name ?? session.agentId);

  const lp = useLongPress({
    onTrigger: () => onLongPress()
  });

  return (
    <SwipeRow
      rowId={`sess:${session.id}`}
      actions={[
        {
          id: 'pin',
          label: session.pinnedAt ? L('取消置顶', 'Unpin') : L('置顶', 'Pin'),
          icon: <Pin size={18}/>,
          tone: 'ink',
          onSelect: onPin
        },
        {
          id: 'archive',
          label: L('归档', 'Archive'),
          icon: <Archive size={18}/>,
          tone: 'muted',
          onSelect: onArchive
        }
      ]}
    >
      <button
        type="button"
        data-testid={`mobile-session-row-${session.id}`}
        data-session-id={session.id}
        {...lp.handlers}
        onClick={event => {
          if (lp.shouldSuppressClick()) {
            event.preventDefault();
            return;
          }
          onSelect();
        }}
        onContextMenu={event => {
          event.preventDefault();
          onLongPress();
        }}
        className={`relative flex min-h-[68px] w-full items-center gap-3 px-4 py-2.5 text-left active:bg-zinc-100 ${
          active ? 'bg-zinc-100/70' : 'bg-canvas'
        } ${session.nodeOffline ? 'opacity-65' : ''}`}
      >
        <span className="relative grid h-[42px] w-[42px] shrink-0 place-items-center rounded-full bg-zinc-100 text-[15px] font-semibold text-zinc-700">
          <AgentIcon agentId={session.agentId} agentName={agent?.name} size={20}/>
          {(waiting || failed || running) && (
            <i
              aria-hidden="true"
              className={`absolute -bottom-0.5 -right-0.5 h-[13px] w-[13px] rounded-full border-[2.5px] border-[rgb(var(--bg))] ${
                waiting
                  ? 'ui-attn-dot'
                  : failed
                    ? 'bg-red-500'
                    : 'ui-hub-breathe bg-zinc-500'
              }`}
            />
          )}
        </span>
        <span className="min-w-0 flex-1 border-b border-zinc-200/70 pb-2.5 pt-0.5">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate text-[16px] font-medium text-zinc-900">{title}</span>
            <span className="shrink-0 text-[12.5px] tabular-nums text-zinc-400">{rel}</span>
          </span>
          <span className="mt-0.5 flex items-center gap-1.5">
            {isRemoteNodeId(session.nodeId) && (
              <span
                data-testid="mobile-session-node-badge"
                className="shrink-0 rounded-md bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600"
              >
                @{session.nodeName || session.nodeId}
              </span>
            )}
            <span
              className={`min-w-0 flex-1 truncate text-[14px] ${
                waiting ? 'ui-attn-text font-medium' : failed ? 'text-red-600 dark:text-red-400' : 'text-zinc-500'
              }`}
            >
              {preview}
            </span>
            {suffixTag && (
              <span
                data-testid={`mobile-session-source-badge-${session.id}`}
                data-suffix-kind={suffixTag.kind}
                className={`max-w-[78px] shrink-0 truncate rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                  suffixTag.tone === 'amber'
                    ? 'border border-amber-200/80 bg-amber-50/90 text-amber-700 dark:border-amber-700/50 dark:bg-amber-950/50 dark:text-amber-300'
                    : 'border border-zinc-200/80 bg-zinc-100/80 text-zinc-500'
                }`}
              >
                {suffixTag.label}
              </span>
            )}
            {session.pinnedAt && <Pin size={12} className="shrink-0 fill-current text-amber-500"/>}
          </span>
        </span>
      </button>
    </SwipeRow>
  );
});
