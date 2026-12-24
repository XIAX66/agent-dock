import { DialogHost } from './DialogHost';
import { isPaperReadingAllowed } from './paper-reading/paper-access';
import type { ComposerEditorHandle } from './ComposerEditor';
import { closeAppDialog, openAppDialog } from './dialog-store';
import { SettingsMenu } from './SettingsMenu';
import { KeepAwakeMenuButton } from './KeepAwakeToggle';
import { LarkQuickTriggerButton } from './LarkIcon';
import { QuickThemeToggleButton } from './ThemeToggle';
import { SidebarPwaInstallButton } from './SidebarPwaInstallButton';
import { triggerPwaInstall, usePwaInstall } from './pwa-install';
import { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type HTMLAttributes, type ReactNode } from 'react';
import { useMount, useEventListener, useUpdateEffect, useLocalStorageState, useMemoizedFn } from 'ahooks';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Archive, BarChart3, Bot, ChevronRight, Columns3, Folder, FolderPlus, GripVertical, LayoutDashboard, LoaderCircle, Maximize2, Menu, MessageSquare, Minimize2, MonitorDown, MoreHorizontal, PanelLeftOpen, Pin, Plus, RefreshCw, RotateCcw, Search, Settings, Smartphone, X, Zap } from 'lucide-react';
import { isStewardSession } from '@agent-dock/agent-dock-shared';
import { api, WebAccessDeniedError, type Agent, type AssistantState, type AssistantTask, type Project, type Session } from './api';
import { useDockStore, type PaneTab, type PaneTabKind } from './store';
import { clampSidebarWidthForViewport, PaneHost } from './PaneHost';
import { AgentIcon } from './AgentIcon';
import { PaneTypeMenu, paneAlreadyOpenFeedback, resolvePaneOptionAvailability } from './PaneTypeMenu';
import { shortcutLabel, useShortcuts, type Shortcut } from './useShortcuts';
import { useOutputPluginsCatalog } from './output-plugins/useOutputPlugins';
import { DEFAULT_SIDE_CHAT_CONFIG, findReusableSideChatSession, resolveSideChatStartOptions } from './side-chat-config';
import { createClientMessageId } from './client-message-id';
import { sideChatParentId } from './side-chat-link';
import { SessionRowLeadingIcons, shouldShowSessionRowAgentIcon } from './sidebar-session-icon';
import { KittenGlyph } from './KittenGlyph';
import {
  DEFAULT_SIDEBAR_SECTION_COLLAPSED,
  SIDEBAR_SECTION_COLLAPSE_KEY,
  normalizeSidebarSectionCollapsed,
  partitionTimeViewSections,
  resolveSessionSuffixTag,
  toggleSidebarSectionCollapsed,
  type SidebarListSectionKey,
  type SidebarSectionCollapseState
} from './session-list-sections';
import {
  appRouteUrl,
  parseAppRoute,
  parseBoardRoute,
  parseRightParam,
  readPersistedRoute,
  resolveRouteTransition,
  sanitizePersistedRoute,
  syncBrowserHistory,
  toPersistableRoute,
  writePersistedRoute,
  type AppRoute,
  type HistoryMode,
  type ParsedRight
} from './session-url';
import { useVisualViewportShell } from './useVisualViewportShell';
import { useDismissOnOutsidePointer } from './useDismissOnOutsidePointer';
import { SessionFilterSelect } from './SessionFilterSelect';
import { SessionTitleEditor } from './SessionTitleEditor';
import { resolveQuickCreateSessionOptions } from './last-used-prefs';
import { groupSessions, groupSessionsByTime, relativeTimeLabel, resolveWorkspaceGroupKey, sameSessionTree, sessionActivityTime, sessionLabel } from './session-groups';
import { mergeProjectGroups, resolveScopedProjectsForSidebar } from './project-groups';
import { isProjectPinned, isSessionPinned, pinnedFirst, splitPinned } from './sidebar-pins';
import { sessionPaneTab } from './pane-tab';
import { resolveInstanceBadge, useDocumentTitle } from './useDocumentTitle';
import { EMPTY_ITEM_ORDER, applyOrder, moveInList, normalizeItemOrder, pruneWorkspaceFromOrder, type SidebarItemOrder } from './sidebar-order';
import { WebAccessDeniedPanel, shouldCancelOnAccessDenied } from './WebAccessDeniedPanel';
import { useNotificationCenter } from './useNotificationCenter';
import { collectActiveSessionIds, useLocalNotificationPrefs, useUnreadNotificationsStore } from './notifications-local';
import { useThemeSync } from './themes';
import { useBi, useLocale, useLocaleSync, useT } from './i18n';
import { SessionPane } from './SessionPane';
import { busyStates, sessionStateLabel, stateTextTone, stateTone } from './session-states';
import { ConfirmDialog, IconButton, SlidingSegmented } from './ui-controls';
import { ExitGate } from './ExitGate';
import { HoverTooltip, HoverTooltipText, TooltipProvider } from './HoverTooltip';
import { SidebarSessionHoverOverlay, useSidebarSessionHoverStore } from './SidebarSessionHoverOverlay';
import { VirtualScrollArea, type VirtualScrollAreaHandle } from './VirtualScrollArea';
import {
  buildDesktopFlatSessionRows,
  buildDesktopProjectRows,
  buildDesktopRegularRows,
  desktopProjectSessionVirtualKey,
  desktopSessionVirtualKey,
  type DesktopFlatSessionVirtualRow,
  type DesktopProjectVirtualRow,
  type DesktopRegularVirtualRow
} from './session-virtual-rows';
import {
  clampSidebarSplitRatio,
  computeSidebarTimeViewPaneLayout,
  computeSplitRatioFromPointer,
  DEFAULT_SIDEBAR_TIME_SPLIT_RATIO,
  DESKTOP_MACHINE_MAX_HEIGHT_PX,
  DESKTOP_MACHINE_MIN_HEIGHT_PX,
  getSidebarFocusToggleMeta,
  MIN_SPLIT_PANE_HEIGHT_PX,
  nudgeSidebarSplitRatio,
  SIDEBAR_TIME_SPLIT_RATIO_KEY,
  toggleSidebarFocusSection
} from './sidebar-split-layout';
import { SessionContextMenu } from './SessionContextMenu';
import { ProjectContextMenu } from './ProjectContextMenu';
import {
  CONTEXT_MENU_OPEN_EVENT,
  ContextMenuProvider,
  shouldBypassCustomContextMenu,
  useContextMenu,
  useCustomContextMenuEnabled
} from './context-menu';
import { isElectronDesktop } from './context-menu/desktop-clipboard';
import { SYSTEM_OPENERS_QUERY_KEY, useSystemOpeners } from './system-openers';
import { countBoundActiveSchedules, projectRemoveConfirmCopy } from './project-context-menu';
import { createQuickArchiveController, type QuickArchiveSnapshot } from './quick-archive';
import { isContextMenuKeyboardEvent, shouldOpenSessionFromClick } from './session-context-menu';
import { useToast } from './Toast';
import { formatLarkGroupToolsMigrationNotice } from './lark-config-form';
import { CompanionLayer } from './companion/CompanionLayer';
import { CompanionCard, CompanionStripButton } from './companion/CompanionCard';
import { indexTasksBySession, resolveSessionAdoptState } from './companion/adopt-model';
import { HomeStage } from './companion/HomeStage';
import { CompanionNavProvider, isAssistantStateLoaded, useAssistantState, type CompanionNav } from './companion/useCompanion';
import { taskDisplayTitle } from './companion/companion-model';
import { resolveTaskOpenPlan, type TaskOpenMode } from './companion/task-open';
import { useCompanionStore } from './companion/companion-store';
import { isLineageSource } from './companion/lifecycle-model';
import { withViewTransition } from './companion/effects';
import { BrandLogo } from './BrandLogo';
import { BoardViewTabs } from './copilot-hub/BoardViewTabs';
import { useHubStore } from './copilot-hub/hub-store';
import { upsertSessionSnapshot } from './new-session-handoff';
import {
  filterProjectBoardSessions,
  filterSessionsByNode,
  hasRemoteNodes,
  isNodeOffline,
  isRemoteNodeFilter,
  isRemoteNodeId,
  LOCAL_NODE_ID,
  matchesProjectNode,
  mergeAggregatedSessions,
  nodeAgentSummaryToFallbackAgent,
  registerSessionNode,
  syncSessionNodeRegistry,
  workspaceGroupKey
} from './nodes/node-routing';
import { summarizeNodeConnections } from './nodes/node-onboarding';
import {
  NODES_SESSIONS_QUERY_KEY,
  useNodesAgents,
  useNodesOverview,
  useNodesSessions,
  useNodesStream
} from './nodes/useNodes';
import { ShellModeContext, useActiveShellMode, useShellMode, useTableViewerStore } from './mobile/shell-mode';
import type { MobileRootTab } from './mobile/MobileTabBar';
import { SectionErrorBoundary } from './error-boundary';

const PaperReaderPanel = lazy(() => import('./paper-reading/PaperReaderPanel'));
// 按需分包懒加载重型次级弹窗与工作台视图（Settings / AntD Schedule / Xterm / DnD Board / Workstreams / Explorer / Dialogs），
// 显著压缩首屏聊天主包体积与解析耗时；均外包 SectionErrorBoundary + Suspense。
const SettingsCenterDialog = lazy(() => import('./settings/SettingsCenterDialog').then(m => ({ default: m.SettingsCenterDialog })));
const SessionOutputPluginsDialog = lazy(() => import('./output-plugins/SessionOutputPluginsDialog').then(m => ({ default: m.SessionOutputPluginsDialog })));
const ScheduleDialog = lazy(() => import('./ScheduleDialog').then(m => ({ default: m.ScheduleDialog })));
const ArchivedSessionsDialog = lazy(() => import('./ArchivedSessionsDialog').then(m => ({ default: m.ArchivedSessionsDialog })));
const SessionSearchDialog = lazy(() => import('./SessionSearchDialog').then(m => ({ default: m.SessionSearchDialog })));
const UsageDashboardDialog = lazy(() => import('./UsageDashboardDialog').then(m => ({ default: m.UsageDashboardDialog })));
const HandoverDialog = lazy(() => import('./HandoverDialog').then(m => ({ default: m.HandoverDialog })));
const ImportSessionDialog = lazy(() => import('./ImportSessionDialog').then(m => ({ default: m.ImportSessionDialog })));
const ImportProjectDialog = lazy(() => import('./ImportProjectDialog').then(m => ({ default: m.ImportProjectDialog })));
const ProjectSummaryBoard = lazy(() => import('./ProjectSummaryBoard').then(m => ({ default: m.ProjectSummaryBoard })));
const SystemPromptDialog = lazy(() => import('./SystemPromptDialog').then(m => ({ default: m.SystemPromptDialog })));
const TraceExportDialog = lazy(() => import('./TraceExportDialog').then(m => ({ default: m.TraceExportDialog })));
const ShareAppDialog = lazy(() => import('./ShareAppDialog').then(m => ({ default: m.ShareAppDialog })));
const TerminalPanel = lazy(() => import('./TerminalPanel').then(m => ({ default: m.TerminalPanel })));
const FileExplorerPanel = lazy(() => import('./FileExplorerPanel').then(m => ({ default: m.FileExplorerPanel })));
const RawLogPanel = lazy(() => import('./RawLogPanel').then(m => ({ default: m.RawLogPanel })));
const AdoptSessionDialog = lazy(() => import('./companion/AdoptSessionDialog').then(m => ({ default: m.AdoptSessionDialog })));
const ReleaseSessionDialog = lazy(() => import('./companion/AdoptSessionDialog').then(m => ({ default: m.ReleaseSessionDialog })));
const BoardWorkspace = lazy(() => import('./board/BoardWorkspace').then(m => ({ default: m.BoardWorkspace })));
const WorkstreamsView = lazy(() => import('./copilot-hub/WorkstreamsView').then(m => ({ default: m.WorkstreamsView })));

const PhoneShell = lazy(() => import('./mobile/PhoneShell'));
const TableFullscreenModal = lazy(() => import('./rich-markdown/TableFullscreenModal'));

/** 独立订阅表格全屏状态并懒加载查看器，开关弹窗绝不触发 App 或会话树重渲染。 */
const TableFullscreenModalHost = memo(function TableFullscreenModalHost() {
  const isPhoneShell = useActiveShellMode() === 'phone';
  const payload = useTableViewerStore(state => state.tableCover);
  const closeTableCover = useTableViewerStore(state => state.closeTableCover);
  const lastPayloadRef = useRef(payload);
  if (payload) lastPayloadRef.current = payload;
  const open = Boolean(payload);
  const [mountedOnce, setMountedOnce] = useState(open);
  useEffect(() => {
    if (open) setMountedOnce(true);
  }, [open]);
  if (!mountedOnce) return null;
  if (isPhoneShell) {
    if (!payload) return null;
    return (
      <SectionErrorBoundary modal scope="table-fullscreen-modal" onClose={closeTableCover}>
        <Suspense fallback={null}>
          <TableFullscreenModal payloadOverride={payload} onCloseOverride={closeTableCover} />
        </Suspense>
      </SectionErrorBoundary>
    );
  }
  return (
    <SectionErrorBoundary modal scope="table-fullscreen-modal" onClose={closeTableCover}>
      <ExitGate open={open} ms={180}>
        <Suspense fallback={null}>
          <TableFullscreenModal payloadOverride={lastPayloadRef.current} onCloseOverride={closeTableCover} />
        </Suspense>
      </ExitGate>
    </SectionErrorBoundary>
  );
});

/** 工作区行「+」弹出的 agent 快速选择菜单；fixed 定位避免被列表的 overflow 裁切，支持按目标节点拉取对应 Agent。 */
function AgentPickerMenu({
  cwd,
  nodeId,
  nodeName,
  top,
  left,
  localAgents,
  fallbackRemoteAgents = [],
  creatingPair,
  onSelect,
  onClose
}: {
  cwd: string;
  nodeId?: string;
  nodeName?: string;
  top: number;
  left: number;
  localAgents: Agent[];
  fallbackRemoteAgents?: Agent[];
  creatingPair?: { agentId: string; cwd: string; nodeId?: string };
  onSelect(agentId: string): void;
  onClose(): void;
}) {
  const L = useBi();
  const root = useRef<HTMLDivElement>(null);
  useDismissOnOutsidePointer(root, true, onClose);
  const isRemote = isRemoteNodeId(nodeId);
  const remoteAgentsQuery = useQuery({
    queryKey: ['node-agents', nodeId],
    queryFn: () => api.agentsForNode(nodeId),
    enabled: isRemote,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const agents = useMemo(() => {
    const source = isRemote
      ? (remoteAgentsQuery.data?.length ? remoteAgentsQuery.data : fallbackRemoteAgents)
      : localAgents;
    return source.filter(agent => !agent.disabled);
  }, [isRemote, remoteAgentsQuery.data, fallbackRemoteAgents, localAgents]);
  const currentScope = nodeId ?? LOCAL_NODE_ID;
  return <div ref={root} data-testid="agent-picker-menu" data-node-id={currentScope} className="ui-popover fixed z-50 max-h-64 w-56 overflow-y-auto rounded-lg border border-zinc-200 bg-white p-1 shadow-[0_16px_40px_rgba(24,24,27,.16)]" style={{ top, left }}>
    <div className="truncate px-2 py-1 text-[12px] text-zinc-400">
      {isRemote
        ? L(`在「${nodeName ?? nodeId}」新建会话`, `New session on ${nodeName ?? nodeId}`)
        : L('在此工作区新建会话', 'New session in workspace')}
    </div>
    {isRemote && remoteAgentsQuery.isLoading && agents.length === 0 ? (
      <div className="flex items-center gap-1.5 px-2 py-2 text-[12px] text-zinc-400">
        <LoaderCircle size={12} className="shrink-0 animate-spin"/>
        <span>{L('正在读取远端 Agent…', 'Loading remote agents…')}</span>
      </div>
    ) : agents.length === 0 ? (
      <div className="px-2 py-2 text-[12px] text-zinc-400">{L('暂无可用 Agent', 'No available agents')}</div>
    ) : null}
    {agents.map(agent => {
      const busy = creatingPair?.agentId === agent.id
        && creatingPair.cwd === cwd
        && (creatingPair.nodeId ?? LOCAL_NODE_ID) === currentScope;
      return <button key={agent.id} type="button" disabled={Boolean(creatingPair)} onClick={() => onSelect(agent.id)} className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] text-zinc-700 hover:bg-zinc-100 disabled:opacity-50">
        {busy ? <RefreshCw size={13} className="shrink-0 animate-spin text-zinc-500"/> : <AgentIcon agentId={agent.id} agentName={agent.name} size={14}/>}
        <span className="min-w-0 flex-1 truncate">{agent.name}</span>
      </button>;
    })}
  </div>;
}

type ItemDrag = { dragging: boolean; over: boolean; props: HTMLAttributes<HTMLDivElement> & { draggable?: boolean } };

/** 会话状态指示：忙碌中转圈（对齐 Codex 的运行态），其余用静态点。尺寸交给调用方定，
 * 这样完整行的行首点和「最近」行尾点可以共用同一套语义与配色。 */
function SessionStateIndicator({ session, size = 12 }: { session: Session; size?: number }) {
  const locale = useLocale();
  // 「等待授权」是卡在等人，不是在推进：给静态橙点，转圈会让人以为它在自己跑。
  if (busyStates.has(session.state) && session.state !== 'waiting_for_permission') {
    return <LoaderCircle size={size} aria-label={sessionStateLabel(session.state, session.interruptIntent, locale)} className={`shrink-0 animate-spin ${stateTextTone[session.state] ?? 'text-zinc-400'}`}/>;
  }
  return <span aria-label={sessionStateLabel(session.state, session.interruptIntent, locale)} className={`h-1.5 w-1.5 shrink-0 rounded-full ${stateTone[session.state] ?? 'bg-zinc-400'}`}/>;
}

/** 收起态分区头上的聚合未读轻提示点：仅订阅自身分区会话的未读存在性，避免 App 订阅整张 unreadBySession。 */
const SectionHeaderUnreadDot = memo(function SectionHeaderUnreadDot({
  sessions,
  enabled
}: {
  sessions: readonly Session[];
  enabled: boolean;
}) {
  const hasUnread = useUnreadNotificationsStore(state => {
    if (!enabled) return false;
    for (let i = 0; i < sessions.length; i++) {
      if (state.unreadBySession[sessions[i]!.id]) return true;
    }
    return false;
  });
  if (!hasUnread) return null;
  return <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500"/>;
});

const SessionRow = memo(function SessionRow({ session, agent, botName, active, unreadDotEnabled = true, drag, noteOf, adopted = false, inMainTasksSection = false, showAgentIcon = true, showNodeBadge = false, renameRequest, onSelect, onOpenContextMenu }: { session: Session; agent?: Agent; botName?: string; active: boolean; /** 是否启用侧栏未读红点（由本行直接精细订阅，避免单个会话未读变化重渲染整棵侧栏树）。 */ unreadDotEnabled?: boolean; /** 传入即表示这一行可拖拽：项目树里用于排序，时间列表里只用于拖到副屏。 */ drag?: ItemDrag; /** 小猫（主会话）派出或接管的便签会话：行首叠放便签微角标。 */ noteOf?: string; /** 是否由普通会话经小猫接管（纳编）绑定。 */ adopted?: boolean; /** 是否位于「主会话任务」类目内（省略冗余的「侧聊」尾标）。 */ inMainTasksSection?: boolean; /** 是否在行首展示 Agent 图标（时间视图展示，项目视图同组会话由分组头承载）。 */ showAgentIcon?: boolean; /** 多节点聚合视图下在远端会话旁展示克制的节点小标。 */ showNodeBadge?: boolean; /** 右键菜单发起改名的请求号。 */ renameRequest?: number; onSelect(sessionId: string): void; onOpenContextMenu(sessionId: string, point: { x: number; y: number }, anchor: HTMLElement): void }) {
  const locale = useLocale();
  const L = useBi();
  const { shouldBypassEvent } = useContextMenu();
  const unread = useUnreadNotificationsStore(state => (unreadDotEnabled ? state.unreadBySession[session.id] : undefined));
  const isRemote = isRemoteNodeId(session.nodeId);
  const isOffline = Boolean(isRemote && (session.nodeOffline || session.nodeStale));
  const primary = sessionLabel(session, agent?.name);
  const suffixTag = resolveSessionSuffixTag(session, { botName, locale, inMainTasksSection });
  const attention = !isOffline && (busyStates.has(session.state) || session.state === 'failed');
  const unreadDotTone = unread?.kind === 'waiting_approval'
    ? 'bg-orange-500 ui-live-dot'
    : unread?.kind === 'failed'
      ? 'bg-red-500'
      : unread?.kind === 'notify'
        ? 'bg-blue-500'
        : 'bg-emerald-500';
  const unreadLabel = unread?.kind === 'waiting_approval'
    ? L('等待处理', 'Needs attention')
    : unread?.kind === 'failed'
      ? L('运行失败', 'Run failed')
      : L('有新完成回复', 'New completed reply');
  const trailing = isOffline
    ? <span data-testid={`session-offline-badge-${session.id}`} className="text-[10.5px] font-medium text-zinc-400">{L('离线', 'Offline')}</span>
    : attention
      ? <SessionStateIndicator session={session} size={12}/>
      : unread
        ? <span className="flex items-center gap-1.5">
            <span className="text-[12px] tabular-nums text-zinc-400 max-md:hidden">{relativeTimeLabel(sessionActivityTime(session), Date.now(), locale)}</span>
            <span aria-label={unreadLabel} className={`h-2 w-2 shrink-0 rounded-full ${unreadDotTone}`}/>
          </span>
        : <span className="text-[12px] tabular-nums text-zinc-400 max-md:hidden">{relativeTimeLabel(sessionActivityTime(session), Date.now(), locale)}</span>;
  const rowRef = useRef<HTMLDivElement>(null);
  const longPress = useRef<{ timer?: ReturnType<typeof setTimeout>; start?: { x: number; y: number } }>({});
  const longPressed = useRef(false);
  // 移动端长按后浏览器仍会补一次 click，用它挡住「松手就打开会话」。
  const suppressClickUntil = useRef(0);
  const clearLongPress = () => {
    if (longPress.current.timer) clearTimeout(longPress.current.timer);
    longPress.current = {};
  };
  useEffect(() => () => {
    clearLongPress();
    useSidebarSessionHoverStore.getState().leaveRow(session.id);
  }, [session.id]);
  const openContextMenu = (point: { x: number; y: number }) => {
    useSidebarSessionHoverStore.getState().dismiss();
    if (rowRef.current) onOpenContextMenu(session.id, point, rowRef.current);
  };
  const finishPointer = () => {
    // 按压多久都算：松手这一刻再刷新抑制窗口，避免长按超过 1 秒后补发的 click 打开会话。
    if (longPressed.current) suppressClickUntil.current = Date.now() + 900;
    longPressed.current = false;
    clearLongPress();
  };
  const dragProps = drag?.props;
  return <div
    ref={rowRef}
    onClick={() => {
      useSidebarSessionHoverStore.getState().dismiss();
      if (shouldOpenSessionFromClick(suppressClickUntil.current, Date.now())) onSelect(session.id);
    }}
    onContextMenu={event => {
      if (shouldBypassEvent({ shiftKey: event.shiftKey, target: event.target })) return;
      event.preventDefault();
      openContextMenu({ x: event.clientX, y: event.clientY });
    }}
    onPointerEnter={event => {
      if (event.pointerType === 'touch') return;
      if (rowRef.current) useSidebarSessionHoverStore.getState().enterRow(session.id, rowRef.current);
    }}
    onPointerLeave={() => {
      useSidebarSessionHoverStore.getState().leaveRow(session.id);
    }}
    onPointerDown={event => {
      if (event.pointerType === 'mouse') return;
      clearLongPress();
      longPressed.current = false;
      const point = { x: event.clientX, y: event.clientY };
      longPress.current.start = point;
      longPress.current.timer = setTimeout(() => {
        longPress.current = {};
        longPressed.current = true;
        openContextMenu(point);
      }, 480);
    }}
    onPointerMove={event => {
      const start = longPress.current.start;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) clearLongPress();
    }}
    onPointerUp={finishPointer}
    onPointerCancel={finishPointer}
    role="button"
    tabIndex={0}
    onKeyDown={event => {
      if (isContextMenuKeyboardEvent(event)) {
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        openContextMenu({ x: rect.left + 16, y: rect.top + rect.height });
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(session.id); }
    }}
    {...(dragProps ?? {})}
    onDragStart={event => {
      useSidebarSessionHoverStore.getState().dismiss();
      dragProps?.onDragStart?.(event);
    }}
    data-session-row="true"
    data-session-id={session.id}
    data-node-id={session.nodeId ?? LOCAL_NODE_ID}
    data-node-offline={isOffline ? 'true' : undefined}
    className={`group relative flex h-[34px] w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left transition-[color,background-color,opacity] duration-150 ${active ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-100/60'} ${isOffline ? 'opacity-65' : ''} ${drag?.dragging ? 'opacity-40' : ''} ${drag?.over ? 'ring-1 ring-zinc-300' : ''}`}
  >
    <SessionRowLeadingIcons session={session} agent={agent} noteOf={noteOf} adopted={adopted} showAgentIcon={showAgentIcon} active={active}/>
    {/* 行内不再放任何操作图标：重命名和归档都收进右键/长按菜单，避免 hover 时堆一排按钮。 */}
    <SessionTitleEditor session={session} label={primary} nameClassName="min-w-0 flex-1 truncate text-[14px]" editRequest={renameRequest}/>
    {suffixTag && (
      <span
        data-testid={`session-source-badge-${session.id}`}
        data-suffix-kind={suffixTag.kind}
        className={`max-w-[60px] shrink-0 truncate rounded px-1 py-px text-[10px] font-medium leading-[14px] ${
          suffixTag.tone === 'amber'
            ? 'border border-amber-200/80 bg-amber-50/90 text-amber-700 dark:border-amber-700/50 dark:bg-amber-950/50 dark:text-amber-300'
            : 'border border-zinc-200/80 bg-zinc-100/80 text-zinc-500'
        }`}
      >
        {suffixTag.label}
      </span>
    )}
    {showNodeBadge && isRemote && (
      <span
        data-testid={`session-node-badge-${session.id}`}
        title={session.nodeName ?? session.nodeId}
        className="max-w-[68px] shrink-0 truncate rounded border border-zinc-200/80 bg-zinc-50/90 px-1 py-px text-[10px] font-medium leading-[14px] text-zinc-500"
      >
        {session.nodeName ?? session.nodeId}
      </span>
    )}
    {!noteOf && session.source !== 'assistant-main' && (session.orchestratorMode === 'on' || session.orchestratorMode === 'once') && (
      <Zap key="superagent" size={11} aria-label={session.orchestratorMode === 'once' ? L('单轮 SuperAgent', '1-Turn SuperAgent') : L('SuperAgent 编排模式', 'SuperAgent Mode')} className={`shrink-0 ${session.orchestratorMode === 'on' ? 'text-sky-600 dark:text-sky-400' : 'text-amber-500'}`}/>
    )}
    {session.pinnedAt && <Pin key="pinned" size={11} aria-label={L('已置顶', 'Pinned')} className="ui-icon-pop shrink-0 fill-current text-amber-500"/>}
    <span className="flex shrink-0 items-center justify-end">{trailing}</span>
  </div>;
}, (prev, next) =>
  prev.session === next.session
  && prev.agent === next.agent
  && prev.botName === next.botName
  && prev.active === next.active
  && prev.unreadDotEnabled === next.unreadDotEnabled
  && prev.noteOf === next.noteOf
  && prev.adopted === next.adopted
  && prev.inMainTasksSection === next.inMainTasksSection
  && prev.showAgentIcon === next.showAgentIcon
  && prev.showNodeBadge === next.showNodeBadge
  && prev.renameRequest === next.renameRequest
  && prev.drag?.dragging === next.drag?.dragging
  && prev.drag?.over === next.drag?.over
);

export default function App() {
  const locale = useLocale();
  const t = useT();
  const L = useBi();
  const qc = useQueryClient();
  const { routeMode, primarySessionId, setSession, setMainSession, promoteCurrentToMain, setHome, setRoot, openTab, openLiveTerminal, closeTab, activateTab, renameTab, clearTabAttention, restoreFromUrl, togglePane } = useDockStore();
  const mountedTabs = useDockStore(state => state.tabs);
  const terminalModes = useDockStore(state => state.terminalModes);
  const tabs = useMemo(() => mountedTabs.filter(tab => tab.ownerSessionId === primarySessionId), [mountedTabs, primarySessionId]);
  const paneOpen = useDockStore(state => state.paneOpen);
  const activeTabId = useDockStore(state => state.activeTabId);
  const tabAttention = useDockStore(state => state.tabAttention);
  const activeTab = tabs.find(tab => tab.id === activeTabId);
  const [webDenied, setWebDenied] = useState<WebAccessDeniedError>();
  // 看板/事项视图下点击「副屏展开」时在右侧 PaneHost 对照展示托管 ACP 管家会话（独立于普通会话副屏态）。
  const [boardStewardPaneSessionId, setBoardStewardPaneSessionId] = useState<string>();
  // 本地 Web 访问门拒绝时（飞书卡片链接过期/被转发越权），整页替换为说明面板，避免数据区白屏。
  // 同时立刻掐掉全部轮询与在途请求：401 后继续 2s 一轮地打接口没有任何意义，只会刷一屏红。
  useEventListener('agentdock:web-access-denied', (event: Event) => {
    setWebDenied((event as CustomEvent<WebAccessDeniedError>).detail);
    void qc.cancelQueries({ predicate: shouldCancelOnAccessDenied });
  }, { target: () => window });
  const [sidebarOpen, setSidebarOpen] = useState(false); const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Set<string>>(new Set()); const [collapsedAgentGroups, setCollapsedAgentGroups] = useState<Set<string>>(new Set()); const [sessionFilter, setSessionFilter] = useState('all');
  const [nodeFilter, setNodeFilter] = useState<string>('all');
  // 侧栏默认按时间分组；「项目」视图复用 groupSessions 的工作区树，并支持打开每个项目的总结看板。选择持久化。
  const [sidebarGrouping, setSidebarGrouping] = useLocalStorageState<'time' | 'project'>('agentdock:sidebar-grouping', { defaultValue: 'time' });
  // localStorage 可能残留旧值，未知值一律回到时间分组，而不是渲染出空白列表。
  const sidebarGroupingMode = sidebarGrouping === 'project' ? 'project' : 'time';
  /** 当前打开的项目总结看板定位（含所属节点，支持本机与远端项目）。 */
  const [activeProjectBoard, setActiveProjectBoard] = useState<{ key: string; cwd: string; nodeId?: string; nodeName?: string } | undefined>(undefined);
  const boardView = useHubStore(state => state.boardView);
  const [boardRoute, setBoardRoute] = useState<{ active: boolean; boardId?: string }>(() => {
    const parsed = parseBoardRoute(window.location.pathname);
    return parsed ? { active: true, ...(parsed.boardId ? { boardId: parsed.boardId } : {}) } : { active: false };
  });
  const shellMode = useShellMode();
  const [mobileTabRoute, setMobileTabRoute] = useState<'inbox' | 'sessions' | null>(() => {
    const parsed = parseAppRoute(window.location.pathname);
    return parsed.kind === 'inbox' || parsed.kind === 'sessions' ? parsed.kind : null;
  });
  const [urlApplied, setUrlApplied] = useState(false);
  const historyActionRef = useRef<HistoryMode>('none');
  const pendingMainRightRef = useRef<ParsedRight | undefined>(undefined);
  const pwa = usePwaInstall();
  // iOS 键盘弹出不缩小 layout viewport，100dvh 仍是全高 → 整页可滚。
  // 根容器的高度与位移由 useVisualViewportShell 直接在事件回调里命令式写入（不走 state，
  // 否则重渲染跟不上键盘动画，顶栏会先滚出去再被拽回来）：锁高度防整页橡皮筋滚动，
  // translateY(offsetTop) 让根容器跟随上移的可视视口，否则键盘弹出时 composer 栏
  // 与可视窗口底部之间会空出 offsetTop 高的一条空白。
  // 这两个值只作用在根容器这一层，#root 外壳恒为 100dvh：页面高度不随键盘变化，
  // 浏览器就不会重算并夹取 offsetTop，与这里的 translateY 互相打架。
  // 因此根容器不能带 style prop——React 不管辖内联样式，重渲染才不会覆盖上面的赋值。
  const shellRef = useVisualViewportShell<HTMLDivElement>();
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api.agents(), enabled: !webDenied }); const sessions = useQuery({ queryKey: ['sessions'], queryFn: api.sessions, enabled: !webDenied, refetchInterval: webDenied ? false : 2_000, refetchIntervalInBackground: true }); const larkConfig = useQuery({ queryKey: ['lark-config'], queryFn: api.larkConfig, enabled: !webDenied, refetchInterval: webDenied ? false : 5_000 }); const systemCapabilities = useQuery({ queryKey: ['system-capabilities'], queryFn: api.systemCapabilities, enabled: !webDenied }); const canQueryLocalOpeners = !webDenied && systemCapabilities.data !== undefined && systemCapabilities.data.accessKind !== 'session'; const systemOpeners = useSystemOpeners(canQueryLocalOpeners); const customContextMenuEnabled = useCustomContextMenuEnabled(); const assistantState = useAssistantState(!webDenied);
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects, enabled: !webDenied, refetchInterval: webDenied ? false : 30_000 });
  const taskRecoveryConfigQuery = useQuery({ queryKey: ['task-recovery-config'], queryFn: api.taskRecoveryConfig, enabled: !webDenied, staleTime: 30_000, refetchOnWindowFocus: false });
  const nodesOverview = useNodesOverview(!webDenied);
  const allNodes = nodesOverview.data?.nodes;
  const nodesSelf = nodesOverview.data?.self;
  const nodeConnections = useMemo(() => summarizeNodeConnections(allNodes ?? [], nodesSelf), [allNodes, nodesSelf]);
  const hasRemote = useMemo(() => hasRemoteNodes(allNodes), [allNodes]);
  useNodesStream(!webDenied && nodeConnections.hasAnyFederation);
  const nodesSessions = useNodesSessions(!webDenied && hasRemote);
  const nodesAgents = useNodesAgents(!webDenied && hasRemote);
  const selectedRemoteNode = useMemo(
    () => (hasRemote && isRemoteNodeFilter(nodeFilter) ? allNodes?.find(node => node.id === nodeFilter) : undefined),
    [hasRemote, nodeFilter, allNodes]
  );
  const selectedRemoteNodeOffline = Boolean(selectedRemoteNode && selectedRemoteNode.status !== 'online');
  // 项目视图下按需拉取在线远端节点的已登记项目，与 DraftComposer 共享 `['node-projects', nodeId]` 缓存；
  // 选中具体远端节点时只查该节点（绝不混入本机项目），离线节点不发请求。
  const remoteProjectQueryNodeIds = useMemo(() => {
    if (webDenied || !hasRemote || sidebarGroupingMode !== 'project') return [];
    if (isRemoteNodeFilter(nodeFilter)) {
      return selectedRemoteNode && selectedRemoteNode.status === 'online' ? [selectedRemoteNode.id] : [];
    }
    if (nodeFilter === LOCAL_NODE_ID) return [];
    return (allNodes ?? [])
      .filter(node => !node.isLocal && isRemoteNodeId(node.id) && node.status === 'online')
      .map(node => node.id);
  }, [webDenied, hasRemote, sidebarGroupingMode, nodeFilter, selectedRemoteNode, allNodes]);
  const remoteProjectQueries = useQueries({
    queries: remoteProjectQueryNodeIds.map(nodeId => ({
      queryKey: ['node-projects', nodeId] as const,
      queryFn: () => api.projectsForNode(nodeId),
      staleTime: 30_000,
      refetchInterval: webDenied ? false : 30_000,
      retry: false
    }))
  });
  const remoteProjectsByNodeId = useMemo(() => {
    const map = new Map<string, readonly Project[]>();
    for (let i = 0; i < remoteProjectQueryNodeIds.length; i++) {
      const data = remoteProjectQueries[i]?.data;
      if (data) map.set(remoteProjectQueryNodeIds[i]!, data);
    }
    return map;
  }, [remoteProjectQueryNodeIds, remoteProjectQueries]);
  const selectedRemoteProjectsQuery = isRemoteNodeFilter(nodeFilter) && remoteProjectQueryNodeIds.length === 1
    ? remoteProjectQueries[0]
    : undefined;
  const activeBoardNode = useMemo(
    () => (isRemoteNodeId(activeProjectBoard?.nodeId) ? allNodes?.find(node => node.id === activeProjectBoard?.nodeId) : undefined),
    [activeProjectBoard?.nodeId, allNodes]
  );
  const activeBoardNodeOffline = isNodeOffline(activeProjectBoard?.nodeId, allNodes);
  const activeBoardRemoteAgentsQuery = useQuery({
    queryKey: ['node-agents', activeProjectBoard?.nodeId],
    queryFn: () => api.agentsForNode(activeProjectBoard?.nodeId),
    enabled: !webDenied && isRemoteNodeId(activeProjectBoard?.nodeId) && !activeBoardNodeOffline,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const resolveFallbackAgentsForNode = useMemoizedFn((nodeId?: string): Agent[] => {
    if (!isRemoteNodeId(nodeId)) return agents.data ?? [];
    const fromOverview = nodesAgents.data?.nodes.find(entry => entry.nodeId === nodeId)?.agents;
    if (fromOverview?.length) return fromOverview.map(nodeAgentSummaryToFallbackAgent);
    const descriptor = allNodes?.find(node => node.id === nodeId);
    return (descriptor?.capabilities?.agents ?? []).map(nodeAgentSummaryToFallbackAgent);
  });
  const activeBoardAgents = useMemo(() => {
    if (!isRemoteNodeId(activeProjectBoard?.nodeId)) return agents.data ?? [];
    if (activeBoardRemoteAgentsQuery.data?.length) return activeBoardRemoteAgentsQuery.data;
    return resolveFallbackAgentsForNode(activeProjectBoard?.nodeId);
  }, [activeProjectBoard?.nodeId, agents.data, activeBoardRemoteAgentsQuery.data, resolveFallbackAgentsForNode]);
  useEffect(() => {
    if (!hasRemote) {
      if (nodeFilter !== 'all') setNodeFilter('all');
      return;
    }
    if (nodeFilter !== 'all' && nodeFilter !== LOCAL_NODE_ID && !allNodes?.some(node => node.id === nodeFilter)) {
      setNodeFilter('all');
    }
  }, [hasRemote, allNodes, nodeFilter]);
  const findAgentForSession = useMemoizedFn((session: Pick<Session, 'agentId' | 'nodeId'>): Agent | undefined => {
    const localMatch = agents.data?.find(item => item.id === session.agentId);
    if (!isRemoteNodeId(session.nodeId)) return localMatch;
    const remoteEntry = nodesAgents.data?.nodes.find(entry => entry.nodeId === session.nodeId);
    const remoteSummary = remoteEntry?.agents.find(item => item.id === session.agentId);
    if (remoteSummary) return nodeAgentSummaryToFallbackAgent(remoteSummary);
    return localMatch;
  });
  const assistantLoaded = isAssistantStateLoaded(assistantState);
  const mainSessionId = assistantState.data?.mainSessionId ?? undefined;
  const taskBySessionId = useMemo(() => indexTasksBySession(assistantState.data?.tasks), [assistantState.data?.tasks]);
  const [releaseTarget, setReleaseTarget] = useState<{ sessionId: string }>();
  const buildRightPaneTab = useMemoizedFn((primary: string, right?: ParsedRight): PaneTab | undefined => {
    if (!right) return undefined;
    if (right.kind === 'session') {
      return right.sessionId && right.sessionId !== primary ? sessionPaneTab(primary, right.sessionId, right.sessionId) : undefined;
    }
    return {
      id: `${right.kind}:${primary}`,
      kind: right.kind,
      anchorSessionId: primary,
      title: right.kind === 'terminal' ? L('终端', 'Terminal') : right.kind === 'files' ? L('文件', 'Files') : L('原始日志', 'Raw Logs')
    };
  });
  // 地址栏 → store：首次挂载读一次；浏览器前进/后退再读一次。
  const applyUrlToStore = useMemoizedFn(() => {
    historyActionRef.current = 'none';
    setActiveProjectBoard(undefined);
    const parsed = parseAppRoute(window.location.pathname);
    if (parsed.kind === 'inbox') {
      pendingMainRightRef.current = undefined;
      setBoardRoute({ active: false });
      if (shellMode === 'phone') {
        setMobileTabRoute('inbox');
      } else {
        setMobileTabRoute(null);
        useHubStore.getState().requestInboxFocus();
        if (mainSessionId) restoreFromUrl(mainSessionId, undefined, 'main');
        else restoreFromUrl(undefined, undefined, 'root');
      }
      return;
    }
    if (parsed.kind === 'sessions') {
      pendingMainRightRef.current = undefined;
      setBoardRoute({ active: false });
      if (shellMode === 'phone') {
        setMobileTabRoute('sessions');
      } else {
        setMobileTabRoute(null);
        restoreFromUrl(undefined, undefined, 'root');
      }
      return;
    }
    setMobileTabRoute(null);
    if (parsed.kind === 'board') {
      pendingMainRightRef.current = undefined;
      setBoardRoute({ active: true, ...(parsed.boardId ? { boardId: parsed.boardId } : {}) });
      return;
    }
    setBoardRoute({ active: false });
    if (parsed.kind === 'root') {
      pendingMainRightRef.current = undefined;
      restoreFromUrl(undefined, undefined, 'root');
      return;
    }
    if (parsed.kind === 'home') {
      pendingMainRightRef.current = undefined;
      restoreFromUrl(undefined, undefined, 'home');
      return;
    }
    if (parsed.kind === 'main') {
      const right = parseRightParam(window.location.search, mainSessionId);
      if (!mainSessionId) {
        pendingMainRightRef.current = right;
        restoreFromUrl(undefined, undefined, 'main');
        return;
      }
      pendingMainRightRef.current = undefined;
      restoreFromUrl(mainSessionId, buildRightPaneTab(mainSessionId, right), 'main');
      return;
    }
    pendingMainRightRef.current = undefined;
    const primary = parsed.sessionId;
    const right = parseRightParam(window.location.search, primary);
    restoreFromUrl(primary, buildRightPaneTab(primary, right), 'session');
  });
  useMount(() => {
    applyUrlToStore();
    setUrlApplied(true);
  });
  useEventListener('popstate', applyUrlToStore);
  // 路由收口与换代同步：
  // - `/` 在已认领主会话时自动进入固定主路由 `/main`；
  // - `/main` 在加载完成或主会话换代交接（generation + 1）时自动绑定到最新活跃主会话；
  // - `/sessions/<当前活跃主会话>` 规范化到 `/main`（会话级令牌拿不到 mainSessionId，不受影响）；
  // - `/sessions/<已退休前任主会话>` 与普通会话完整保留，绝不强行重定向。
  useEffect(() => {
    if (!urlApplied) return;
    const decision = resolveRouteTransition({
      routeMode,
      boardActive: boardRoute.active,
      primarySessionId,
      mainSessionId,
      assistantLoaded
    });
    if (decision.action === 'noop') return;
    historyActionRef.current = decision.history;
    if (decision.action === 'enter_main') {
      pendingMainRightRef.current = undefined;
      setMainSession(decision.sessionId);
      return;
    }
    if (decision.action === 'bind_main') {
      const pendingRight = pendingMainRightRef.current;
      pendingMainRightRef.current = undefined;
      if (pendingRight) {
        restoreFromUrl(decision.sessionId, buildRightPaneTab(decision.sessionId, pendingRight), 'main');
      } else {
        setMainSession(decision.sessionId);
      }
      return;
    }
    if (decision.action === 'unbind_main') {
      pendingMainRightRef.current = undefined;
      setMainSession(undefined);
      return;
    }
    if (decision.action === 'promote_to_main') {
      promoteCurrentToMain();
    }
  }, [urlApplied, routeMode, boardRoute.active, primarySessionId, mainSessionId, assistantLoaded, setMainSession, restoreFromUrl, promoteCurrentToMain, buildRightPaneTab]);
  const currentAppRoute = useMemo<AppRoute>(() => {
    if (shellMode === 'phone' && mobileTabRoute) return { kind: mobileTabRoute };
    if (boardRoute.active) return { kind: 'board', ...(boardRoute.boardId ? { boardId: boardRoute.boardId } : {}) };
    if (routeMode === 'main') return { kind: 'main' };
    if (routeMode === 'home') return { kind: 'home' };
    if (routeMode === 'session' && primarySessionId) return { kind: 'session', sessionId: primarySessionId };
    return { kind: 'root' };
  }, [shellMode, mobileTabRoute, boardRoute.active, boardRoute.boardId, routeMode, primarySessionId]);
  // store → 地址栏：显式切换主视图走 pushState 支持浏览器前进/后退；
  // 自动规范化与右栏面板切换走 replaceState；popstate 还原后不改写历史栈。
  useEffect(() => {
    if (!urlApplied) return;
    if (!boardRoute.active && routeMode === 'main' && !primarySessionId && (assistantState.isPending || Boolean(pendingMainRightRef.current))) {
      return;
    }
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    const targetUrl = appRouteUrl(currentAppRoute, {
      tab: paneOpen ? activeTab : undefined,
      mainSessionId: primarySessionId ?? mainSessionId
    });
    syncBrowserHistory(window.history, currentUrl, targetUrl, historyActionRef.current);
    historyActionRef.current = 'replace';
  }, [urlApplied, boardRoute.active, currentAppRoute, routeMode, primarySessionId, mainSessionId, activeTab, paneOpen, assistantState.isPending]);
  // 默认按「最后一次对话时间」倒序。updatedAt 会被状态切换（工具、授权、归档）刷新，
  // 用它排会把「最近动过的」压过「最近聊过的」，所以改用 lastMessageAt，旧数据回退 updatedAt。
  // 多节点态聚合远端会话；单独同步 sessionNodeRegistry，避免 assistantState.tasks 每 2.5s 轮询驱动整条会话列表管线重算。
  useMemo(() => {
    syncSessionNodeRegistry(nodesSessions.data, assistantState.data?.tasks);
  }, [nodesSessions.data, assistantState.data?.tasks]);
  const mergedSessions = useMemo(
    () => mergeAggregatedSessions(sessions.data ?? [], nodesSessions.data),
    [sessions.data, nodesSessions.data]
  );
  const sortedSessions = useMemo(() => [...mergedSessions].sort((left, right) => sessionActivityTime(right).localeCompare(sessionActivityTime(left))), [mergedSessions]);
  const sortedSessionsById = useMemo(
    () => new Map(sortedSessions.map(session => [session.id, session])),
    [sortedSessions]
  );
  const agentNameById = useMemo(
    () => new Map((agents.data ?? []).map(agent => [agent.id, agent.name])),
    [agents.data]
  );
  const larkBotNameByAppId = useMemo(
    () => new Map((larkConfig.data?.bots ?? []).map(bot => [bot.appId, bot.name])),
    [larkConfig.data?.bots]
  );
  const handleOpenSidebar = useMemoizedFn(() => setSidebarOpen(true));
  const handleTogglePane = useMemoizedFn(() => {
    setPaneMenuAnchor(undefined);
    togglePane();
  });
  // 看板管家托管 ACP 会话（source="steward"）严格从所有常规会话列表视图过滤隐藏，仅通过管家抽屉与副屏访问。
  const ordinarySortedSessions = useMemo(() => sortedSessions.filter(session => !isStewardSession(session)), [sortedSessions]);
  // 当前项目总结看板严格仅保留所属节点的普通会话（排除跨节点、steward 与 project-summary 内部会话），与目标节点 GET /api/projects/summary KPI 同口径。
  const activeProjectBoardSessions = useMemo(
    () => filterProjectBoardSessions(ordinarySortedSessions, activeProjectBoard?.nodeId),
    [ordinarySortedSessions, activeProjectBoard?.nodeId]
  );
  const nodeFilteredSessions = useMemo(() => (hasRemote ? filterSessionsByNode(ordinarySortedSessions, nodeFilter) : ordinarySortedSessions), [hasRemote, ordinarySortedSessions, nodeFilter]);
  const visibleSessions = useMemo(() => nodeFilteredSessions.filter(session => session.id !== assistantState.data?.mainSessionId && !session.archivedAt && (sessionFilter === 'all' || sessionFilter === 'local' ? sessionFilter === 'all' || session.source !== 'lark' : session.source === 'lark' && session.sourceId?.startsWith(`${sessionFilter}:`))), [nodeFilteredSessions, sessionFilter, assistantState.data?.mainSessionId]);
  const archivedSessions = useMemo(() => ordinarySortedSessions.filter(session => session.archivedAt), [ordinarySortedSessions]);
  const archivedSessionIdSet = useMemo(() => new Set(archivedSessions.map(session => session.id)), [archivedSessions]);
  const workspaceGroups = useMemo(
    () => groupSessions(visibleSessions, agents.data ?? [], { resolveAgentName: session => findAgentForSession(session)?.name }),
    [visibleSessions, agents.data, findAgentForSession]
  );
  const { pinned: pinnedSessions, rest: unpinnedSessions } = useMemo(() => splitPinned(visibleSessions, isSessionPinned), [visibleSessions]);
  const ancestorSessionIds = assistantState.data?.lifecycle?.ancestorSessionIds;
  const archivedTaskSessionIds = assistantState.data?.archivedTaskSessionIds;
  // 与 SessionRow 便签归属一致：汇总所有由主会话（或其历代祖先）派出/纳编的任务会话 ID，用于时间视图独立成类目。
  const mainTaskSessionIds = useMemo(() => {
    const ids = new Set<string>(archivedTaskSessionIds);
    for (const [sessionId, task] of taskBySessionId) {
      const ownedByMain = !task.ownerSessionId
        || Boolean(mainSessionId && (task.ownerSessionId === mainSessionId || ancestorSessionIds?.includes(task.ownerSessionId)));
      if (ownedByMain) ids.add(sessionId);
    }
    return ids;
  }, [taskBySessionId, archivedTaskSessionIds, mainSessionId, ancestorSessionIds]);
  const timeViewSections = useMemo(
    () => partitionTimeViewSections(unpinnedSessions, { mainSessionId, ancestorSessionIds, mainTaskSessionIds }),
    [unpinnedSessions, mainSessionId, ancestorSessionIds, mainTaskSessionIds]
  );
  const regularTimeGroups = useMemo(
    () => groupSessionsByTime(timeViewSections.regular, new Date(), locale),
    [timeViewSections.regular, locale]
  );
  const [rawSectionCollapsed, setRawSectionCollapsed] = useLocalStorageState<SidebarSectionCollapseState>(SIDEBAR_SECTION_COLLAPSE_KEY, { defaultValue: DEFAULT_SIDEBAR_SECTION_COLLAPSED });
  const sectionCollapsed = useMemo(() => normalizeSidebarSectionCollapsed(rawSectionCollapsed), [rawSectionCollapsed]);
  const toggleSidebarSection = useMemoizedFn((key: SidebarListSectionKey) => {
    setRawSectionCollapsed(current => toggleSidebarSectionCollapsed(current, key));
  });
  const focusSidebarSection = useMemoizedFn((target: 'regular' | 'mainTasks') => {
    setRawSectionCollapsed(current => toggleSidebarFocusSection(current, target));
  });
  // Issue #152：普通会话与主会话任务双区固定高度比例，支持拖拽与键盘微调并持久化。
  const [rawTimeSplitRatio, setRawTimeSplitRatio] = useLocalStorageState<number>(SIDEBAR_TIME_SPLIT_RATIO_KEY, {
    defaultValue: DEFAULT_SIDEBAR_TIME_SPLIT_RATIO
  });
  const timeSplitRatio = clampSidebarSplitRatio(rawTimeSplitRatio);
  const timeSplitContainerRef = useRef<HTMLDivElement>(null);
  const [resizingTimeSplit, setResizingTimeSplit] = useState(false);
  useEventListener('pointermove', (event: PointerEvent) => {
    if (!resizingTimeSplit || !timeSplitContainerRef.current) return;
    const rect = timeSplitContainerRef.current.getBoundingClientRect();
    setRawTimeSplitRatio(computeSplitRatioFromPointer({
      pointerY: event.clientY,
      containerTop: rect.top,
      containerHeight: rect.height
    }));
  }, { target: () => document, enable: resizingTimeSplit });
  useEventListener('pointerup', () => {
    if (resizingTimeSplit) setResizingTimeSplit(false);
  }, { target: () => document, enable: resizingTimeSplit });
  useEventListener('pointercancel', () => {
    if (resizingTimeSplit) setResizingTimeSplit(false);
  }, { target: () => document, enable: resizingTimeSplit });

  // Issue #151：按独立滚动区分别生成扁平虚拟行模型，仅挂载视口窗口 + 合理 overscan。
  const pinnedVirtualRows = useMemo(() => buildDesktopFlatSessionRows(pinnedSessions), [pinnedSessions]);
  const regularVirtualRows = useMemo(() => buildDesktopRegularRows(regularTimeGroups), [regularTimeGroups]);
  const mainTasksVirtualRows = useMemo(
    () => buildDesktopFlatSessionRows(timeViewSections.mainTasks, { inMainTasksSection: true }),
    [timeViewSections.mainTasks]
  );
  const machineVirtualRows = useMemo(() => buildDesktopFlatSessionRows(timeViewSections.machine), [timeViewSections.machine]);
  const regularBusyCount = useMemo(
    () => timeViewSections.regular.reduce((acc, s) => acc + (busyStates.has(s.state) ? 1 : 0), 0),
    [timeViewSections.regular]
  );
  const mainTasksBusyCount = useMemo(
    () => timeViewSections.mainTasks.reduce((acc, s) => acc + (busyStates.has(s.state) ? 1 : 0), 0),
    [timeViewSections.mainTasks]
  );
  const machineBusyCount = useMemo(
    () => timeViewSections.machine.reduce((acc, s) => acc + (busyStates.has(s.state) ? 1 : 0), 0),
    [timeViewSections.machine]
  );
  const regularContentHeightPx = useMemo(
    () => regularVirtualRows.reduce((sum, row) => sum + row.height, 0),
    [regularVirtualRows]
  );
  const mainTasksContentHeightPx = useMemo(
    () => mainTasksVirtualRows.reduce((sum, row) => sum + row.height, 0),
    [mainTasksVirtualRows]
  );
  const machineContentHeightPx = useMemo(
    () => machineVirtualRows.reduce((sum, row) => sum + row.height, 0),
    [machineVirtualRows]
  );
  const timePaneLayout = useMemo(
    () => computeSidebarTimeViewPaneLayout({
      pinnedCount: pinnedSessions.length,
      regularCount: timeViewSections.regular.length,
      mainTasksCount: timeViewSections.mainTasks.length,
      machineCount: timeViewSections.machine.length,
      regularContentHeightPx,
      mainTasksContentHeightPx,
      machineContentHeightPx,
      sectionCollapsed,
      splitRatio: timeSplitRatio
    }),
    [
      pinnedSessions.length,
      timeViewSections.regular.length,
      timeViewSections.mainTasks.length,
      timeViewSections.machine.length,
      regularContentHeightPx,
      mainTasksContentHeightPx,
      machineContentHeightPx,
      sectionCollapsed,
      timeSplitRatio
    ]
  );
  const pinnedListRef = useRef<VirtualScrollAreaHandle>(null);
  const regularListRef = useRef<VirtualScrollAreaHandle>(null);
  const mainTasksListRef = useRef<VirtualScrollAreaHandle>(null);
  const machineListRef = useRef<VirtualScrollAreaHandle>(null);
  const projectListRef = useRef<VirtualScrollAreaHandle>(null);
  const dismissSidebarHover = useMemoizedFn(() => {
    useSidebarSessionHoverStore.getState().dismiss();
  });
  // 语义化持久化上次路由：主会话始终记为 `{ kind: 'main' }`，同时自愈任何残留的旧代主会话 / 归档会话记录。
  useEffect(() => {
    if (!urlApplied || !assistantLoaded) return;
    const ancestorSessionIds = assistantState.data?.lifecycle?.ancestorSessionIds;
    const nextPersistable = toPersistableRoute(currentAppRoute, {
      mainSessionId,
      ancestorSessionIds,
      archivedSessionIds: archivedSessionIdSet
    });
    if (nextPersistable) {
      writePersistedRoute(nextPersistable);
      return;
    }
    const existing = readPersistedRoute();
    const healed = sanitizePersistedRoute(existing, {
      mainSessionId,
      ancestorSessionIds,
      sessions: sessions.data
    });
    if (JSON.stringify(existing) !== JSON.stringify(healed)) {
      writePersistedRoute(healed);
    }
  }, [urlApplied, assistantLoaded, assistantState.data?.lifecycle?.ancestorSessionIds, currentAppRoute, mainSessionId, archivedSessionIdSet, sessions.data]);
  // 工作区 / Agent / 会话 三层的手动排序覆盖，持久化。
  const [itemOrder, setItemOrder] = useLocalStorageState<SidebarItemOrder>('agentdock:sidebar-item-order', { defaultValue: EMPTY_ITEM_ORDER });
  // 手动排序覆盖：没排过的层保持 groupSessions 给的时间默认序，排过的按保存顺序，新项浮到最前。
  // 先 memo 归一化后的顺序，否则 normalizeItemOrder 每轮返回新对象会让下面的 useMemo 白跑。
  const order = useMemo(() => normalizeItemOrder(itemOrder), [itemOrder]);
  const orderedGroups = useMemo(() => applyOrder(workspaceGroups, order.workspaces, workspace => resolveWorkspaceGroupKey(workspace)).map(workspace => {
    const wsKey = resolveWorkspaceGroupKey(workspace);
    return {
      ...workspace,
      key: wsKey,
      agents: applyOrder(workspace.agents, order.agents[wsKey], group => group.agentId).map(group => ({
        ...group,
        sessions: applyOrder(group.sessions, order.sessions[`${wsKey}\0${group.agentId}`], session => session.id)
      }))
    };
  }), [workspaceGroups, order]);
  const scopedProjects = useMemo(
    () => resolveScopedProjectsForSidebar({
      hasRemote,
      nodeFilter,
      localProjects: projects.data,
      nodes: allNodes,
      remoteProjectsByNodeId
    }),
    [hasRemote, nodeFilter, projects.data, allNodes, remoteProjectsByNodeId]
  );
  /**
   * 项目视图 = 会话派生出的工作区 + 当前节点作用域下已登记但还没有会话的导入项目。
   * 全部节点下按 (nodeId, cwd) 复合键隔离；所有分组仍套用既有手动排序；置顶只把分组提到最前，组内顺序不动。
   */
  const baseProjectGroups = useMemo(() => {
    const orderedByKey = new Map(orderedGroups.map(group => [group.key, group]));
    return applyOrder(mergeProjectGroups(workspaceGroups, scopedProjects), order.workspaces, group => group.key)
      .map(group => {
        const ordered = orderedByKey.get(group.key);
        return ordered ? { ...group, agents: ordered.agents } : group;
      });
  }, [workspaceGroups, orderedGroups, scopedProjects, order.workspaces]);
  const orderedProjectGroups = useMemo(() => pinnedFirst(baseProjectGroups, isProjectPinned), [baseProjectGroups]);
  // 手动排序是否真的在生效：比较渲染结果，陈旧 id 不算数（否则按钮会一直挂着）。
  const manualOrder = useMemo(() => !sameSessionTree(workspaceGroups, orderedGroups), [workspaceGroups, orderedGroups]);
  // 新建对话：回到空态首页，由 DraftComposer 在提交时才创建 Session；不再弹选择框。
  // 输入框可能本帧才挂载，放到下一帧再聚焦。
  const draftTextareaRef = useRef<ComposerEditorHandle | null>(null);
  const startNewConversation = useMemoizedFn(() => {
    // 「新建对话」就是新对话：首页的发送目标不能还停在「交给小猫」，走独立 `/new` 路径避免刷新被主路由重定向。
    useCompanionStore.getState().setHomeTarget('new');
    pendingMainRightRef.current = undefined;
    historyActionRef.current = 'push';
    setBoardRoute(cur => ({ active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) }));
    setActiveProjectBoard(undefined);
    setHome(); setSidebarCollapsed(false); setSidebarOpen(false); setPaneMenuAnchor(undefined);
    requestAnimationFrame(() => draftTextareaRef.current?.focus());
  });
  const openBoard = useMemoizedFn((boardId?: string) => {
    useCompanionStore.getState().closeDrawer();
    historyActionRef.current = 'push';
    setBoardRoute(cur => ({ active: true, ...(boardId ? { boardId } : cur.boardId ? { boardId: cur.boardId } : {}) }));
    setActiveProjectBoard(undefined);
    setSidebarOpen(false);
    setPaneMenuAnchor(undefined);
  });
  const pendingStewardOpen = useHubStore(state => state.pendingStewardOpen);
  useEffect(() => {
    if (!pendingStewardOpen || shellMode === 'phone') return;
    useHubStore.getState().setBoardView('workstreams');
    openBoard();
  }, [openBoard, pendingStewardOpen, shellMode]);
  const toggleBoard = useMemoizedFn(() => {
    historyActionRef.current = 'push';
    setBoardRoute(cur => cur.active ? { active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) } : { active: true, ...(cur.boardId ? { boardId: cur.boardId } : {}) });
    setSidebarOpen(false);
    setPaneMenuAnchor(undefined);
  });
  // ⌘K / Ctrl+K 全局搜索会话；⌘⇧B / Ctrl+Shift+B 秒切看板模式。
  const openSearch = useMemoizedFn(() => { setSidebarOpen(false); openAppDialog('search'); });
  useEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      openSearch();
    } else if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'b') {
      event.preventDefault();
      toggleBoard();
    }
  });
  const toggleWorkspace = (workspaceKey: string) => setCollapsedWorkspaces(current => {
    const next = new Set(current);
    if (next.has(workspaceKey)) next.delete(workspaceKey); else next.add(workspaceKey);
    return next;
  });
  // agent 子分组的折叠态独立于工作区：key 是 workspaceKey + agentId，跨列表刷新稳定。
  const toggleAgentGroup = (key: string) => setCollapsedAgentGroups(current => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  // 首次拿到分组时只展开最近一个工作区，其余折叠；之后用户的开合选择不再被覆盖。
  const workspacesInitialized = useRef(false);
  useUpdateEffect(() => {
    if (workspacesInitialized.current || !workspaceGroups.length) return;
    workspacesInitialized.current = true;
    setCollapsedWorkspaces(new Set(workspaceGroups.slice(1).map(workspace => resolveWorkspaceGroupKey(workspace))));
  }, [workspaceGroups]);
  const primarySession = useMemo(() => {
    if (!primarySessionId) return undefined;
    return sortedSessions.find(session => session.id === primarySessionId)
      ?? (assistantState.data?.mainSession?.id === primarySessionId ? assistantState.data.mainSession : undefined);
  }, [primarySessionId, sortedSessions, assistantState.data?.mainSession]);
  const activeSessionIdSet = useMemo(() => {
    const set = new Set<string>();
    if (primarySessionId) set.add(primarySessionId);
    for (const tab of tabs) {
      if ((tab.kind === 'session' || tab.kind === 'side-chat') && tab.sessionId) set.add(tab.sessionId);
    }
    return set;
  }, [primarySessionId, tabs]);
  const tabTitleAlerts = useUnreadNotificationsStore(state => state.tabTitleAlerts);
  const [localNotifyPrefs] = useLocalNotificationPrefs();
  const activeSessionIds = useMemo(
    () => collectActiveSessionIds(sessions.data, assistantState.data?.mainSession),
    [sessions.data, assistantState.data?.mainSession]
  );
  const instanceBadge = useMemo(() => resolveInstanceBadge(), []);
  const tabTitleAlertCount = Object.keys(tabTitleAlerts).length;
  // 标签页标题跟主会话走；仅在后台收到未确认提醒时静态显示 `(N)` 角标，不再定时器闪烁。
  useDocumentTitle(
    primarySession ? sessionLabel(primarySession, agents.data?.find(agent => agent.id === primarySession.agentId)?.name) : undefined,
    {
      unreadCount: tabTitleAlertCount,
      badgeEnabled: localNotifyPrefs.tabTitleBadge,
      instanceLabel: instanceBadge.label
    }
  );
  const selectSession = useMemoizedFn((id: string) => {
    useUnreadNotificationsStore.getState().clearSession(id);
    pendingMainRightRef.current = undefined;
    historyActionRef.current = 'push';
    setBoardRoute(cur => ({ active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) }));
    setActiveProjectBoard(undefined);
    // 若选中的正是当前活跃主会话（例如搜索、通知或任务卡片），进入固定主路由 `/main`。
    if (mainSessionId && id === mainSessionId) {
      setMainSession(id);
    } else {
      setSession(id);
    }
    setSidebarOpen(false);
    setPaneMenuAnchor(undefined);
  });
  const handleSessionContextMenu = useMemoizedFn((sessionId: string, point: { x: number; y: number }, anchor: HTMLElement) => {
    setProjectMenu(undefined);
    setSessionMenu({ sessionId, point, anchor });
  });
  const handleProjectContextMenu = useMemoizedFn((workspaceKey: string, point: { x: number; y: number }, anchor: HTMLElement) => {
    setSessionMenu(undefined);
    setAgentPicker(null);
    setProjectMenu({ key: workspaceKey, point, anchor });
  });
  useEffect(() => {
    const onGlobalMenuOpen = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: string }>).detail;
      if (detail?.source === 'global') {
        setSessionMenu(undefined);
        setProjectMenu(undefined);
      }
    };
    window.addEventListener(CONTEXT_MENU_OPEN_EVENT, onGlobalMenuOpen);
    return () => window.removeEventListener(CONTEXT_MENU_OPEN_EVENT, onGlobalMenuOpen);
  }, []);
  const sessionViewOccluded = boardRoute.active || Boolean(activeProjectBoard);
  useNotificationCenter({
    enabled: !webDenied,
    primarySessionId: sessionViewOccluded ? undefined : primarySessionId,
    secondaryActiveSessionId: !sessionViewOccluded && paneOpen ? activeTab?.sessionId : undefined,
    activeSessionIds,
    onNavigateSession: id => selectSession(id)
  });
  useThemeSync({ enabled: !webDenied });
  useLocaleSync({ enabled: !webDenied });
  /**
   * 把一个**已有**会话放进副屏。此前副屏只有「新建侧边聊天」一条创建路径（sideChat），
   * 标签一关就再也回不来——会话还在，但没有任何入口能把它放回右栏。
   *
   * 用 sortedSessions 查（含已归档），与 App 渲染副屏标签时同一口径。
   * 主会话自己不进副屏：URL 解析侧有同样的守卫，否则右栏会重复显示主会话。
   */
  const openSessionInPane = (sessionId: string) => {
    if (!primarySessionId || sessionId === primarySessionId) return;
    const session = sortedSessions.find(item => item.id === sessionId);
    if (!session) return;
    openTab(sessionPaneTab(primarySessionId, sessionId, sessionLabel(session, agents.data?.find(agent => agent.id === session.agentId)?.name)), primarySessionId);
  };
  /** 在副屏打开托管看板管家 ACP 会话：在看板/事项视图直接右栏对照打开，不把管家会话放进左侧普通列表。 */
  const openStewardInPane = (sessionId: string) => {
    void qc.invalidateQueries({ queryKey: ['sessions'] });
    if (boardRoute.active) {
      setBoardStewardPaneSessionId(sessionId);
      return;
    }
    if (!primarySessionId) return;
    const session = sortedSessions.find(item => item.id === sessionId);
    const label = session
      ? sessionLabel(session, agents.data?.find(agent => agent.id === session.agentId)?.name)
      : L('看板管家', 'Board steward');
    openTab(sessionPaneTab(primarySessionId, sessionId, label), primarySessionId);
  };
  // 会话标签的标题以会话为准：URL 还原时只能拿会话 id 兜底，会话数据到位后回填；
  // 顺带让首条消息生成标题后标签名跟着更新。
  useUpdateEffect(() => {
    for (const tab of mountedTabs) {
      if (tab.kind !== 'session' && tab.kind !== 'side-chat') continue;
      const session = sortedSessions.find(item => item.id === tab.sessionId);
      if (session) renameTab(tab.id, sessionLabel(session, agents.data?.find(agent => agent.id === session.agentId)?.name));
    }
  }, [mountedTabs, sortedSessions, agents.data]);
  // ---- 右栏面板 ----
  const openRawLog = useMemoizedFn((sessionId: string) => {
    if (!primarySessionId) return;
    openTab({ id: `raw:${sessionId}`, kind: 'raw', anchorSessionId: sessionId, title: sessionId === primarySessionId ? L('原始日志', 'Raw Logs') : L('侧边日志', 'Side Logs') }, primarySessionId);
  });
  // 终端与文件依附主会话；原始日志依附当前选中的会话标签。
  const openPaneKind = useMemoizedFn((kind: PaneTabKind) => {
    setPaneMenuAnchor(undefined);
    if (!primarySessionId) return;
    const store = useDockStore.getState();
    const currentTabs = store.tabs.filter(tab => tab.ownerSessionId === primarySessionId);
    const availability = resolvePaneOptionAvailability(kind, {
      tabs: currentTabs,
      activeTabId: store.activeTabId,
      paneOpen: store.paneOpen,
      primarySessionId
    });
    if (kind === 'raw') {
      const active = currentTabs.find(tab => tab.id === store.activeTabId);
      openRawLog(active?.sessionId ?? active?.anchorSessionId ?? primarySessionId);
      if (availability.status === 'active') {
        const notice = paneAlreadyOpenFeedback('raw', locale);
        if (notice) paneFeedbackToast.show(notice, 'info');
      }
      return;
    }
    if (kind === 'terminal') {
      openLiveTerminal(primarySessionId, primarySessionId);
      if (availability.status === 'active') {
        const notice = paneAlreadyOpenFeedback('terminal', locale);
        if (notice) paneFeedbackToast.show(notice, 'info');
      }
      return;
    }
    if (kind === 'files') {
      openTab({ id: `${kind}:${primarySessionId}`, kind, anchorSessionId: primarySessionId, title: L('文件', 'Files') });
      if (availability.status === 'active') {
        const notice = paneAlreadyOpenFeedback('files', locale);
        if (notice) paneFeedbackToast.show(notice, 'info');
      }
      return;
    }
    if (kind === 'paper') {
      if (!isPaperReadingAllowed(systemCapabilities.data)) return;
      const hasPaperTab = store.tabs.some(item => item.kind === 'paper' && item.ownerSessionId === primarySessionId);
      store.openPaperReader({ sessionId: primarySessionId, newTab: hasPaperTab });
      return;
    }
    // 侧边聊天要在右栏新开一个会话，由 mutation 完成（建会话需要请求）。
    if (primarySession) sideChat.mutate({ source: primarySession });
  });
  const openTerminalPane = useMemoizedFn(() => openPaneKind('terminal'));
  const primaryHasAgentPty = primarySession?.engine === 'herder' && Boolean(primarySession.engineMeta?.paneId);
  const primaryTerminalMode = primarySession
    ? (terminalModes[primarySession.id] ?? (primaryHasAgentPty ? 'agent' : 'shell'))
    : 'shell';
  const primaryLiveTerminalActive = Boolean(
    primarySession
    && paneOpen
    && activeTabId === `terminal:${primarySession.id}`
    && primaryHasAgentPty
    && primaryTerminalMode === 'agent'
  );

  const sideChatConfigQuery = useQuery({
    queryKey: ['side-chat-config'],
    queryFn: api.sideChatConfig,
    staleTime: 60_000,
    refetchOnWindowFocus: false
  });
  const sideChatConfig = sideChatConfigQuery.data?.config ?? DEFAULT_SIDE_CHAT_CONFIG;
  const outputPluginsCatalog = useOutputPluginsCatalog(!webDenied);
  const askUserQuestionXmlEnabled = outputPluginsCatalog.askUserQuestionGlobalEnabled;

  /**
   * 侧边聊天统一入口（副屏按钮、⌘⇧S、/btw 共用同一份 sideChatConfig）：
   * - 按配置选择跟随当前会话还是指定独立 Agent/模型/思考深度；
   * - /btw 配置为复用时优先复用当前会话最近活跃的侧边会话；
   * - 按配置在右侧副屏并排打开或直接切换到侧边会话；
   * - 若带初始问题（来自 `/btw <问题>`），自动发送到该侧边会话，不污染主会话上下文。
   */
  const sideChat = useMutation({
    mutationFn: async (input: { source: Session; initialPrompt?: string; fromBtw?: boolean }) => {
      const config = sideChatConfigQuery.data?.config ?? DEFAULT_SIDE_CHAT_CONFIG;
      const reusable = input.fromBtw && config.btwSessionReuse === 'reuse_latest'
        ? findReusableSideChatSession(input.source.id, sortedSessions, tabs)
        : undefined;
      const target = reusable ?? await api.create(resolveSideChatStartOptions(input.source, config, agents.data ?? []));
      return { target, reused: Boolean(reusable), config, source: input.source, initialPrompt: input.initialPrompt };
    },
    onSuccess: async ({ target, reused, config, source, initialPrompt }) => {
      if (!reused) void qc.invalidateQueries({ queryKey: ['sessions'] });
      if (config.openMode === 'switch_session') {
        selectSession(target.id);
      } else {
        const anchorId = primarySessionId ?? source.id;
        const title = reused
          ? sessionLabel(target, agents.data?.find(agent => agent.id === target.agentId)?.name)
          : L('侧边聊天', 'Side Chat');
        openTab({ id: `side-chat:${target.id}`, kind: 'side-chat', sessionId: target.id, title }, anchorId);
      }
      if (initialPrompt?.trim()) {
        try {
          await api.send(target.id, initialPrompt, 'queue', undefined, createClientMessageId());
          void qc.invalidateQueries({ queryKey: ['tasks', target.id] });
        } catch (error) {
          setActionError(error instanceof Error ? error.message : String(error));
        }
      }
    },
    onError: error => setActionError(error instanceof Error ? error.message : String(error))
  });

  const handleSessionSideChat = useMemoizedFn(async (source: Session, options?: { initialPrompt?: string; fromBtw?: boolean }) => {
    await sideChat.mutateAsync({ source, ...options });
  });

  const paperReadingAllowed = isPaperReadingAllowed(systemCapabilities.data);
  const shortcuts: Shortcut[] = [
    { key: 't', label: shortcutLabel('t'), description: L('终端', 'Terminal'), desktopOnly: true, run: () => openPaneKind('terminal') },
    { key: 's', shift: true, label: shortcutLabel('s', true), description: L('侧边聊天', 'Side Chat'), run: () => openPaneKind('side-chat') },
    ...(paperReadingAllowed
      ? [{ key: 'r', shift: true, label: shortcutLabel('r', true), description: L('阅读模式', 'Reading Mode'), run: () => openPaneKind('paper') } satisfies Shortcut]
      : []),
    { key: 'p', label: shortcutLabel('p'), description: L('文件', 'Files'), run: () => openPaneKind('files') }
  ];
  useShortcuts(shortcuts);



  // 侧边栏桌面端拖拽调宽 / 收起：拖到 180 以下自动收成 44px 细条；移动端始终走抽屉，不受影响。
  const [sidebarWidth, setSidebarWidth] = useLocalStorageState<number>('agentdock:sidebar-width', { defaultValue: 268 });
  const [sidebarCollapsed, setSidebarCollapsed] = useLocalStorageState<boolean>('agentdock:sidebar-collapsed', { defaultValue: false });
  // 三层共用一个拖拽态：scope 区分层级（workspaces / agents:<cwd> / sessions:<cwd>\0<agentId>）。
  // sessionId 是「拖到副屏」的载荷，与排序用的 scope 正交：排序拖拽顺带带上它，
  // 不参与排序的会话行（侧边会话、时间列表）只带它。
  const [dragItem, setDragItem] = useState<{ scope: string; id: string; sessionId?: string }>();
  const [dragOverItem, setDragOverItem] = useState<{ scope: string; id: string }>();
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const resizeStart = useRef({ x: 0, width: 268 });
  const mainRef = useRef<HTMLElement>(null);
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1440));
  const [mainWidth, setMainWidth] = useState<number | undefined>(() => undefined);
  useEventListener('resize', () => {
    setViewportWidth(window.innerWidth);
    const width = mainRef.current?.getBoundingClientRect().width;
    if (width && width > 0) setMainWidth(Math.round(width));
  }, { target: () => window });
  useLayoutEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const sync = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setMainWidth(prev => (prev === next ? prev : next));
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [sidebarCollapsed, boardRoute.active, primarySessionId]);
  const clampedSidebarWidth = clampSidebarWidthForViewport(sidebarWidth, viewportWidth);
  useEventListener('pointermove', (event: PointerEvent) => {
    if (!resizingSidebar) return;
    const next = Math.min(560, Math.max(140, resizeStart.current.width + (event.clientX - resizeStart.current.x)));
    setSidebarWidth(next);
  }, { target: () => document, enable: resizingSidebar });
  useEventListener('pointerup', () => {
    if (!resizingSidebar) return;
    setResizingSidebar(false);
    if ((sidebarWidth ?? 268) < 180) setSidebarCollapsed(true);
  }, { target: () => document, enable: resizingSidebar });

  // 工作区行「+」：弹出 agent 选择后建会话；agent 分组行「+」：用该 agent 直接建（全链路透传所属 nodeId）。
  const [agentPicker, setAgentPicker] = useState<{ key: string; cwd: string; nodeId?: string; nodeName?: string; top: number; left: number } | null>(null);
  const [creatingPair, setCreatingPair] = useState<{ agentId: string; cwd: string; nodeId?: string }>();
  /** 「新建面板」类型菜单的锚点元素；undefined 表示菜单关闭。 */
  const [paneMenuAnchor, setPaneMenuAnchor] = useState<HTMLElement | undefined>();
  /** 右栏面板自己的错误（建侧边会话失败之类）。会话内的错误由 SessionPane 自己管。 */
  const [actionError, setActionError] = useState<string>();
  // 快速归档只有一个确认框：状态由纯控制器管，右键/长按菜单只负责 open(sessionId)。
  const [quickArchive, setQuickArchive] = useState<QuickArchiveSnapshot>({ status: 'closed' });
  // 右键菜单与归档确认共用同一份控制器；菜单只负责把 action 交回 App。
  const [sessionMenu, setSessionMenu] = useState<{ sessionId: string; point: { x: number; y: number }; anchor: HTMLElement }>();
  const [projectMenu, setProjectMenu] = useState<{ key: string; point: { x: number; y: number }; anchor: HTMLElement }>();
  // 只存项目定位与错误；活跃会话数 / 运行中数量 / 主会话状态均实时派生，避免弹窗期间后台变化导致状态陈旧。
  const [removeProjectTarget, setRemoveProjectTarget] = useState<{ key: string; cwd: string; label: string; nodeId?: string; nodeName?: string; error?: string }>();
  const projectRemoveSchedules = useQuery({
    queryKey: ['schedules', removeProjectTarget?.nodeId ?? LOCAL_NODE_ID],
    queryFn: () => api.schedules(undefined, removeProjectTarget?.nodeId),
    enabled: !webDenied && Boolean(removeProjectTarget),
    retry: isRemoteNodeId(removeProjectTarget?.nodeId) ? false : undefined
  });
  // 右键菜单选中「重命名会话」后，用递增请求号让对应行进入就地编辑。
  const [renameRequest, setRenameRequest] = useState<{ sessionId: string; nonce: number }>();
  const copyToast = useToast(1_800);
  const paneFeedbackToast = useToast(2_200);
  const groupToolsToast = useToast(10_000);
  const shownGroupToolsNoticeRef = useRef<string | undefined>(undefined);
  const canManageLarkConfig = !webDenied && systemCapabilities.data !== undefined && systemCapabilities.data.accessKind !== 'session';
  const groupToolsMigrationNotice = larkConfig.data?.groupToolsMigrationNotice;
  useEffect(() => {
    if (!canManageLarkConfig || !groupToolsMigrationNotice?.id) return;
    if (shownGroupToolsNoticeRef.current === groupToolsMigrationNotice.id) return;
    shownGroupToolsNoticeRef.current = groupToolsMigrationNotice.id;
    groupToolsToast.show(formatLarkGroupToolsMigrationNotice(groupToolsMigrationNotice), 'info');
    qc.setQueryData<typeof larkConfig.data>(['lark-config'], current => {
      if (!current?.groupToolsMigrationNotice) return current;
      const { groupToolsMigrationNotice: _removed, ...rest } = current;
      return rest;
    });
    void api.ackLarkGroupToolsMigrationNotice(groupToolsMigrationNotice.id).catch(() => undefined);
  }, [canManageLarkConfig, groupToolsMigrationNotice, groupToolsToast, qc]);
  const quickArchiveController = useMemo(() => createQuickArchiveController({
    archive: async id => {
      const archived = await api.archive(id);
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => item.id === archived.id ? archived : item));
      void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
      return archived;
    },
    onChange: setQuickArchive
  }), [qc]);
  const quickCreate = useMutation({
    mutationFn: ({ agentId, cwd, nodeId, nodeName }: { agentId: string; cwd: string; nodeId?: string; nodeName?: string }) =>
      api.create(
        resolveQuickCreateSessionOptions(agentId, cwd),
        isRemoteNodeId(nodeId) ? { nodeId, nodeName } : undefined
      ),
    onMutate: pair => setCreatingPair({ agentId: pair.agentId, cwd: pair.cwd, ...(pair.nodeId ? { nodeId: pair.nodeId } : {}) }),
    onSuccess: (session, vars) => {
      qc.setQueryData<Session[]>(['sessions'], current => upsertSessionSnapshot(current, session));
      if (isRemoteNodeId(vars.nodeId)) {
        void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: ['node-projects', vars.nodeId] });
      } else {
        void qc.invalidateQueries({ queryKey: ['sessions'] });
        void qc.invalidateQueries({ queryKey: ['projects'] });
      }
      setCreatingPair(undefined);
      setAgentPicker(null);
      selectSession(session.id);
    },
    onError: error => {
      setCreatingPair(undefined);
      setActionError(error instanceof Error ? error.message : String(error));
    }
  });
  /** 会话置顶只改时间视图；项目置顶只改项目视图，两个 mutation 分开而不是共用一个开关。 */
  const toggleSessionPin = useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) => api.setSessionPinned(id, pinned),
    onSuccess: (updated, vars) => {
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => item.id === updated.id ? { ...item, ...updated } : item));
      void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
      copyToast.show(vars.pinned ? L('已置顶会话', 'Session pinned') : L('已取消置顶', 'Session unpinned'), 'success');
    },
    onError: error => setActionError(error instanceof Error ? error.message : String(error))
  });
  const toggleProjectPin = useMutation({
    mutationFn: ({ cwd, pinned, nodeId }: { cwd: string; pinned: boolean; nodeId?: string }) =>
      api.setProjectPinned(cwd, pinned, nodeId),
    onSuccess: (updated, vars) => {
      if (isRemoteNodeId(vars.nodeId)) {
        qc.setQueryData<Project[]>(['node-projects', vars.nodeId], current => current?.map(item => item.cwd === updated.cwd ? { ...item, ...updated } : item));
        void qc.invalidateQueries({ queryKey: ['node-projects', vars.nodeId] });
      } else {
        qc.setQueryData<Project[]>(['projects'], current => current?.map(item => item.cwd === updated.cwd ? { ...item, ...updated } : item));
        void qc.invalidateQueries({ queryKey: ['projects'] });
      }
      copyToast.show(vars.pinned ? L('已置顶项目', 'Project pinned') : L('已取消项目置顶', 'Project unpinned'), 'success');
    },
    onError: error => setActionError(error instanceof Error ? error.message : String(error))
  });
  const removeProject = useMutation({
    mutationFn: ({ cwd, archiveSessions, nodeId }: { cwd: string; archiveSessions: boolean; nodeId?: string; workspaceKey: string }) =>
      api.removeProject(cwd, archiveSessions, nodeId),
    onSuccess: (result, vars) => {
      const isRemote = isRemoteNodeId(vars.nodeId);
      if (isRemote) {
        qc.setQueryData<Project[]>(['node-projects', vars.nodeId], current => current?.filter(item => item.cwd !== result.cwd));
        void qc.invalidateQueries({ queryKey: ['node-projects', vars.nodeId] });
        void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
      } else {
        qc.setQueryData<Project[]>(['projects'], current => current?.filter(item => item.cwd !== result.cwd));
        void qc.invalidateQueries({ queryKey: ['projects'] });
        void qc.invalidateQueries({ queryKey: ['sessions'] });
      }
      if (result.archivedSessions.length) {
        const archivedById = new Map(result.archivedSessions.map(item => [item.id, item]));
        if (!isRemote) {
          qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => archivedById.get(item.id) ?? item));
          void qc.invalidateQueries({ queryKey: ['assistant-state'] });
          void qc.invalidateQueries({ queryKey: ['assistant-lifecycle'] });
        }
        const unreadStore = useUnreadNotificationsStore.getState();
        for (const archived of result.archivedSessions) unreadStore.clearSession(archived.id);
        void qc.invalidateQueries({ queryKey: ['schedules', vars.nodeId ?? LOCAL_NODE_ID] });
        if (!isRemote) void qc.invalidateQueries({ queryKey: ['schedules'] });
      }
      const wsKey = vars.workspaceKey;
      setCollapsedWorkspaces(current => {
        if (!current.has(wsKey)) return current;
        const next = new Set(current);
        next.delete(wsKey);
        return next;
      });
      setCollapsedAgentGroups(current => {
        const prefix = `${wsKey}\0`;
        let changed = false;
        const next = new Set<string>();
        for (const key of current) {
          if (key.startsWith(prefix)) changed = true;
          else next.add(key);
        }
        return changed ? next : current;
      });
      setItemOrder(current => pruneWorkspaceFromOrder(current, wsKey));
      setActiveProjectBoard(current => (current?.key === wsKey ? undefined : current));
      setRemoveProjectTarget(undefined);
      const count = result.archivedSessions.length;
      copyToast.show(
        count > 0
          ? L(`已归档 ${count} 个会话并移除项目`, `Archived ${count} session(s) and removed project`)
          : L('已移除项目', 'Project removed'),
        'success'
      );
    },
    onError: (error, vars) => {
      const message = error instanceof Error ? error.message : String(error);
      if (isRemoteNodeId(vars.nodeId)) {
        void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: ['node-projects', vars.nodeId] });
      } else {
        void qc.invalidateQueries({ queryKey: ['sessions'] });
        void qc.invalidateQueries({ queryKey: ['projects'] });
      }
      setRemoveProjectTarget(current => current ? { ...current, error: message } : current);
    }
  });

  // ---- 小猫（主会话）的导航：侧栏卡片、右缘、首页、便签都通过它跳转 ----
  const goAdopt = useMemoizedFn(() => {
    useCompanionStore.getState().requestAdoption();
    pendingMainRightRef.current = undefined;
    historyActionRef.current = 'push';
    setActiveProjectBoard(undefined);
    setBoardRoute(cur => ({ active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) }));
    if (mainSessionId) setHome(); else setRoot();
    setSidebarOpen(false);
    setPaneMenuAnchor(undefined);
  });
  const openMain = useMemoizedFn((sessionId?: string) => {
    const id = sessionId ?? mainSessionId;
    if (!id) { goAdopt(); return; }
    useCompanionStore.getState().closeDrawer();
    useUnreadNotificationsStore.getState().clearSession(id);
    // 刚认领或刚交接完传入的新主会话 ID：先同步进 React Query 缓存，避免 `/main` 在轮询返回前闪回旧代。
    if (sessionId && sessionId !== mainSessionId) {
      const nextMain = sortedSessions.find(item => item.id === sessionId) ?? null;
      qc.setQueryData<AssistantState>(['assistant-state'], current => current
        ? { ...current, mainSessionId: sessionId, mainSession: nextMain }
        : current);
      void qc.invalidateQueries({ queryKey: ['assistant-state'] });
    }
    if (!boardRoute.active && !activeProjectBoard && routeMode === 'main' && primarySessionId === id) { setSidebarOpen(false); return; }
    const needsPush = boardRoute.active || routeMode !== 'main';
    // 首页 / 侧栏的小猫形变到主会话标题栏的头像位，地址栏固定保持 `/main`。
    withViewTransition(() => {
      pendingMainRightRef.current = undefined;
      historyActionRef.current = needsPush ? 'push' : 'replace';
      setActiveProjectBoard(undefined);
      setBoardRoute(cur => ({ active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) }));
      setMainSession(id);
      setSidebarOpen(false);
      setPaneMenuAnchor(undefined);
    });
  });
  const goBrandHome = useMemoizedFn(() => {
    if (mainSessionId) {
      openMain();
      return;
    }
    pendingMainRightRef.current = undefined;
    historyActionRef.current = 'push';
    setActiveProjectBoard(undefined);
    setBoardRoute(cur => ({ active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) }));
    setRoot();
    setSidebarOpen(false);
    setPaneMenuAnchor(undefined);
  });
  const openTask = useMemoizedFn((task: AssistantTask, where: TaskOpenMode = 'auto') => {
    const plan = resolveTaskOpenPlan(task, where, {
      routeMode,
      boardActive: boardRoute.active,
      projectBoardActive: Boolean(activeProjectBoard),
      primarySessionId,
      mainSessionId,
      ancestorSessionIds,
      knownSessionIds: sortedSessionsById,
      sessionsLoaded: sessions.isSuccess,
      isPhone: shellMode === 'phone'
    });

    if (plan.action === 'highlight-note') {
      useCompanionStore.getState().openDrawer({ highlight: plan.taskId });
      return;
    }

    if (plan.action === 'open-primary') {
      if (!sortedSessionsById.has(plan.sessionId)) {
        void qc.invalidateQueries({ queryKey: ['sessions'] });
        if (hasRemote || isRemoteNodeId(task.nodeId)) {
          void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
        }
      }
      selectSession(plan.sessionId);
      return;
    }

    const targetSession = sortedSessionsById.get(plan.targetSessionId);
    if (!targetSession) {
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      if (hasRemote || isRemoteNodeId(task.nodeId)) {
        void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
      }
    }
    const targetTitle = targetSession
      ? sessionLabel(targetSession, agentNameById.get(targetSession.agentId))
      : taskDisplayTitle(task);
    useUnreadNotificationsStore.getState().clearSession(plan.targetSessionId);

    if (plan.switchHost) {
      useUnreadNotificationsStore.getState().clearSession(plan.hostSessionId);
      pendingMainRightRef.current = undefined;
      historyActionRef.current = 'push';
      setBoardRoute(cur => ({ active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) }));
      setActiveProjectBoard(undefined);
      setBoardStewardPaneSessionId(undefined);
      setSidebarOpen(false);
      setPaneMenuAnchor(undefined);
      if (plan.hostIsMain) {
        setMainSession(plan.hostSessionId);
      } else {
        setSession(plan.hostSessionId);
      }
    } else {
      setSidebarOpen(false);
      setPaneMenuAnchor(undefined);
    }

    openTab(sessionPaneTab(plan.hostSessionId, plan.targetSessionId, targetTitle), plan.hostSessionId);
  });
  const openAssistantSettings = useMemoizedFn(() => { setSidebarOpen(false); openAppDialog('assistant'); });
  const openSessionById = useMemoizedFn((id: string) => { useCompanionStore.getState().closeDrawer(); selectSession(id); });
  const companionNav = useMemo<CompanionNav>(() => ({ openMain, openTask, goAdopt, openSettings: openAssistantSettings, openSession: openSessionById, openBoard }), [openMain, openTask, goAdopt, openAssistantSettings, openSessionById, openBoard]);
  const companionView = boardRoute.active
    ? 'board'
    : (routeMode === 'main' && Boolean(mainSessionId))
      ? 'main'
      : !primarySession
        ? 'home'
        : primarySession.id === mainSessionId
          ? 'main'
          : 'session';
  const mainRouteResolving = !boardRoute.active && (
    !urlApplied
    || ((routeMode === 'root' || routeMode === 'main') && assistantState.isPending)
    || (routeMode === 'main' && Boolean(mainSessionId) && !primarySession && (assistantState.isFetching || sessions.isPending || sessions.isFetching))
    || (routeMode === 'session' && Boolean(primarySessionId) && !primarySession && (sessions.isPending || nodesOverview.isPending || (hasRemote && nodesSessions.isPending)))
  );
  const boardRunningCount = useMemo(() => visibleSessions.filter(s => busyStates.has(s.state)).length, [visibleSessions]);
  // 所有 Hook 必须在 webDenied 早退之前无条件调用，防止 401/403 访问态与正常态切换时触发 React Error #300/#310 导致白屏。
  const renameSessionMutation = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => api.setSessionTitle(id, title),
    onSuccess: result => {
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => item.id === result.id ? result : item));
      void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
    }
  });
  const handlePhoneSelectTab = useMemoizedFn((tab: MobileRootTab) => {
    if (tab === 'inbox' || tab === 'sessions') {
      historyActionRef.current = 'push';
      setBoardRoute(cur => ({ active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) }));
      setMobileTabRoute(tab);
      return;
    }
    setMobileTabRoute(null);
    if (tab === 'work') {
      openBoard();
      return;
    }
    historyActionRef.current = 'push';
    setBoardRoute(cur => ({ active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) }));
  });

  const projectVirtualRows = useMemo(
    () => buildDesktopProjectRows({
      workspaces: orderedProjectGroups,
      collapsedWorkspaces,
      collapsedAgentGroups,
      isBusy: state => busyStates.has(state)
    }),
    [orderedProjectGroups, collapsedWorkspaces, collapsedAgentGroups]
  );
  const timeForceMountKeys = useMemo(() => {
    const keys: string[] = [];
    if (dragItem?.sessionId) keys.push(desktopSessionVirtualKey(dragItem.sessionId));
    if (renameRequest?.sessionId) keys.push(desktopSessionVirtualKey(renameRequest.sessionId));
    return keys;
  }, [dragItem?.sessionId, renameRequest?.sessionId]);
  const projectForceMountKeys = useMemo(() => {
    const keys: string[] = [];
    if (dragItem) {
      if (dragItem.scope === 'workspaces') keys.push(`ws:${dragItem.id}`);
      else if (dragItem.scope.startsWith('agents:')) keys.push(`ag:${dragItem.scope.slice('agents:'.length)}\0${dragItem.id}`);
      else if (dragItem.sessionId) keys.push(desktopProjectSessionVirtualKey(dragItem.sessionId));
    }
    if (renameRequest?.sessionId) keys.push(desktopProjectSessionVirtualKey(renameRequest.sessionId));
    return keys;
  }, [dragItem, renameRequest?.sessionId]);

  // 虚拟化场景下拖拽源若滚出视口，全局 dragend 兜底清理拖拽态避免残留。
  useEventListener('dragend', () => {
    setDragItem(undefined);
    setDragOverItem(undefined);
  }, { target: () => window, enable: Boolean(dragItem) });

  // 切换选中会话或视图模式时，将目标会话自动滚入对应虚拟化视口（不干扰用户手动滚动）。
  const lastAutoScrolledTargetRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!primarySessionId || shellMode === 'phone') return;
    const token = `${sidebarGroupingMode}:${primarySessionId}:${sectionCollapsed.regular ? '1' : '0'}:${sectionCollapsed.mainTasks ? '1' : '0'}:${sectionCollapsed.machine ? '1' : '0'}`;
    if (lastAutoScrolledTargetRef.current === token) return;
    lastAutoScrolledTargetRef.current = token;
    if (sidebarGroupingMode === 'project') {
      projectListRef.current?.scrollToKey(desktopProjectSessionVirtualKey(primarySessionId), { align: 'auto' });
      return;
    }
    const key = desktopSessionVirtualKey(primarySessionId);
    if (pinnedListRef.current?.scrollToKey(key, { align: 'auto' })) return;
    if (!sectionCollapsed.regular && regularListRef.current?.scrollToKey(key, { align: 'auto' })) return;
    if (!sectionCollapsed.mainTasks && mainTasksListRef.current?.scrollToKey(key, { align: 'auto' })) return;
    if (!sectionCollapsed.machine) machineListRef.current?.scrollToKey(key, { align: 'auto' });
  }, [
    primarySessionId,
    shellMode,
    sidebarGroupingMode,
    sectionCollapsed.regular,
    sectionCollapsed.mainTasks,
    sectionCollapsed.machine
  ]);

  // 就地重命名触发时，确保目标会话在可视窗口内并保持挂载。
  useEffect(() => {
    if (!renameRequest?.sessionId || shellMode === 'phone') return;
    if (sidebarGroupingMode === 'project') {
      projectListRef.current?.scrollToKey(desktopProjectSessionVirtualKey(renameRequest.sessionId), { align: 'auto' });
      return;
    }
    const key = desktopSessionVirtualKey(renameRequest.sessionId);
    if (pinnedListRef.current?.scrollToKey(key, { align: 'auto' })) return;
    if (regularListRef.current?.scrollToKey(key, { align: 'auto' })) return;
    if (mainTasksListRef.current?.scrollToKey(key, { align: 'auto' })) return;
    machineListRef.current?.scrollToKey(key, { align: 'auto' });
  }, [renameRequest, shellMode, sidebarGroupingMode]);

  const resolveHoverMeta = useMemoizedFn((sessionId: string) => {
    const session = sortedSessionsById.get(sessionId);
    if (!session) return undefined;
    const parent = session.sourceId ? sortedSessionsById.get(session.sourceId) : undefined;
    const larkSep = session.sourceId ? session.sourceId.indexOf(':') : -1;
    const botName = larkSep > 0 ? larkBotNameByAppId.get(session.sourceId!.slice(0, larkSep)) : undefined;
    return {
      session,
      agent: findAgentForSession(session),
      botName,
      parentLabel: parent ? sessionLabel(parent, findAgentForSession(parent)?.name) : undefined
    };
  });

  if (webDenied) return <WebAccessDeniedPanel denied={webDenied}/>;
  /**
   * 工作区 / Agent / 会话三层共用的拖拽。scope 隔离层级：只有同一层的元素能互相落点，
   * 避免把会话拖到工作区头上。拖到目标上即视为「插到目标原来的位置」。
   */
  const itemDrag = (scope: string, id: string, onReorder: (from: string, to: string) => void, sessionId?: string): ItemDrag => {
    const dragging = dragItem?.scope === scope && dragItem.id === id;
    const over = dragOverItem?.scope === scope && dragOverItem.id === id;
    return {
      dragging, over,
      props: {
        draggable: true,
        onDragStart: (event: DragEvent<HTMLDivElement>) => { setDragItem({ scope, id, ...(sessionId ? { sessionId } : {}) }); event.dataTransfer.effectAllowed = 'move'; },
        onDragEnd: () => { setDragItem(undefined); setDragOverItem(undefined); },
        onDragOver: (event: DragEvent<HTMLDivElement>) => {
          if (!dragItem || dragItem.scope !== scope || dragItem.id === id) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          setDragOverItem(current => (current?.scope === scope && current.id === id ? current : { scope, id }));
        },
        onDragLeave: () => setDragOverItem(current => (current?.scope === scope && current.id === id ? undefined : current)),
        onDrop: (event: DragEvent<HTMLDivElement>) => {
          event.preventDefault();
          if (dragItem && dragItem.scope === scope && dragItem.id !== id) onReorder(dragItem.id, id);
          setDragItem(undefined);
          setDragOverItem(undefined);
        }
      }
    };
  };
  /**
   * 只用于「拖到副屏」的拖拽源：侧边会话行和「最近」行不参与排序，
   * 但仍然要能被拖进右栏——所以单独一个 scope，不触发任何 reorder。
   */
  const sessionDrag = (sessionId: string): ItemDrag => ({
    dragging: dragItem?.scope === 'session-pane' && dragItem.id === sessionId,
    over: false,
    props: {
      draggable: true,
      onDragStart: (event: DragEvent<HTMLDivElement>) => { setDragItem({ scope: 'session-pane', id: sessionId, sessionId }); event.dataTransfer.effectAllowed = 'copy'; },
      onDragEnd: () => { setDragItem(undefined); setDragOverItem(undefined); }
    }
  });
  // 落点即目标原槽位。保存当前渲染出来的整层 id 顺序（不是只存被拖的那个），
  // 这样「拖过一次」就等于把这一层钉死，之后新增的项再从最前浮上来。
  const reorderWorkspaces = (from: string, to: string) => setItemOrder(current => {
    // 用未按置顶分组的顺序保存，避免「置顶」把用户拖出来的相对位置写进持久化排序。
    const ids = baseProjectGroups.map(workspace => workspace.key);
    return { ...normalizeItemOrder(current), workspaces: moveInList(ids, from, to) };
  });
  const reorderAgents = (workspaceKey: string, from: string, to: string) => setItemOrder(current => {
    const ids = (orderedGroups.find(workspace => workspace.key === workspaceKey)?.agents ?? []).map(group => group.agentId);
    const normalized = normalizeItemOrder(current);
    return { ...normalized, agents: { ...normalized.agents, [workspaceKey]: moveInList(ids, from, to) } };
  });
  const reorderSessions = (key: string, from: string, to: string) => setItemOrder(current => {
    const [workspaceKey, agentId] = key.split('\0');
    const ids = (orderedGroups.find(workspace => workspace.key === workspaceKey)?.agents.find(group => group.agentId === agentId)?.sessions ?? []).map(session => session.id);
    const normalized = normalizeItemOrder(current);
    return { ...normalized, sessions: { ...normalized.sessions, [key]: moveInList(ids, from, to) } };
  });
  const renderSessionRow = (session: Session, drag?: ItemDrag, options?: { showAgentIcon?: boolean; inMainTasksSection?: boolean; showNodeBadge?: boolean }) => {
    // 派出的便签与无损纳编的普通会话统一按 assistant_tasks 识别；支持主会话小猫与任意 SuperAgent 调度会话归属。
    const boundTask = taskBySessionId.get(session.id);
    const ancestorIds = assistantState.data?.lifecycle?.ancestorSessionIds;
    const isMainOwner = Boolean(
      boundTask && (
        !boundTask.ownerSessionId
        || (mainSessionId && (boundTask.ownerSessionId === mainSessionId || ancestorIds?.includes(boundTask.ownerSessionId)))
      )
    );
    const nonMainOwnerSession = boundTask && !isMainOwner && boundTask.ownerSessionId
      ? sortedSessionsById.get(boundTask.ownerSessionId)
      : undefined;
    const noteOf = boundTask
      ? (isMainOwner
          ? (assistantState.data?.companion?.name ?? L('小猫', 'Kitten'))
          : (nonMainOwnerSession
              ? sessionLabel(nonMainOwnerSession, agentNameById.get(nonMainOwnerSession.agentId))
              : 'SuperAgent'))
      : (mainSessionId && !assistantLoaded && isLineageSource(session.sourceId, mainSessionId, ancestorIds) && sideChatParentId(session)
          ? (assistantState.data?.companion?.name ?? L('小猫', 'Kitten'))
          : undefined);
    const larkSep = session.sourceId ? session.sourceId.indexOf(':') : -1;
    const botName = larkSep > 0 ? larkBotNameByAppId.get(session.sourceId!.slice(0, larkSep)) : undefined;
    return <SessionRow key={session.id} session={session} drag={drag} noteOf={noteOf} adopted={Boolean(boundTask?.adopted)} inMainTasksSection={Boolean(options?.inMainTasksSection)} showAgentIcon={options?.showAgentIcon ?? true} showNodeBadge={options?.showNodeBadge ?? hasRemote} agent={findAgentForSession(session)} botName={botName} active={activeSessionIdSet.has(session.id)} unreadDotEnabled={localNotifyPrefs.sidebarUnreadDot} renameRequest={renameRequest?.sessionId === session.id ? renameRequest.nonce : undefined} onSelect={selectSession} onOpenContextMenu={handleSessionContextMenu}/>;
  };
  const renderDesktopRegularRow = (row: DesktopRegularVirtualRow) => {
    if (row.kind === 'time-header') {
      return (
        <div className={`flex h-full items-end px-2 pb-1 text-[11.5px] font-medium text-zinc-400 ${row.isFirst ? '' : 'pt-1.5'}`}>
          {row.label}
        </div>
      );
    }
    return renderSessionRow(row.session, sessionDrag(row.session.id));
  };
  const renderDesktopFlatSessionRow = (row: DesktopFlatSessionVirtualRow) =>
    renderSessionRow(row.session, sessionDrag(row.session.id), { inMainTasksSection: row.inMainTasksSection });
  const renderDesktopProjectRow = (row: DesktopProjectVirtualRow) => {
    if (row.kind === 'workspace-header') {
      const { workspace, workspaceKey, collapsed, totalSessionCount, busyCount } = row;
      const workspaceDrag = itemDrag('workspaces', workspaceKey, reorderWorkspaces);
      const isRemoteWorkspace = isRemoteNodeId(workspace.nodeId);
      const workspaceOffline = Boolean(
        isRemoteWorkspace && (workspace.nodeOffline || isNodeOffline(workspace.nodeId, allNodes))
      );
      const displayNodeName = isRemoteWorkspace
        ? (allNodes?.find(node => node.id === workspace.nodeId)?.name ?? workspace.nodeName ?? workspace.nodeId)
        : undefined;
      const showWorkspaceNodeBadge = hasRemote && nodeFilter === 'all';
      return (
        <div className="flex h-full items-center pb-0.5">
          <div
            role="button"
            tabIndex={0}
            data-testid="sidebar-project-row"
            data-workspace-key={workspaceKey}
            data-node-id={workspace.nodeId ?? LOCAL_NODE_ID}
            data-node-offline={workspaceOffline ? 'true' : undefined}
            {...workspaceDrag.props}
            onClick={() => toggleWorkspace(workspaceKey)}
            onContextMenu={event => {
              if (shouldBypassCustomContextMenu({ enabled: customContextMenuEnabled, shiftKey: event.shiftKey, target: event.target, lastPointerType: null, isElectron: isElectronDesktop(), isSecureContext: window.isSecureContext })) return;
              event.preventDefault();
              handleProjectContextMenu(workspaceKey, { x: event.clientX, y: event.clientY }, event.currentTarget);
            }}
            onKeyDown={event => {
              if (isContextMenuKeyboardEvent(event)) {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                handleProjectContextMenu(workspaceKey, { x: rect.left + 12, y: rect.bottom + 4 }, event.currentTarget);
                return;
              }
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                toggleWorkspace(workspaceKey);
              }
            }}
            title={L(
              `${displayNodeName ? `[${displayNodeName}] ` : ''}${workspace.cwd}（右键更多操作，拖拽可换位）`,
              `${displayNodeName ? `[${displayNodeName}] ` : ''}${workspace.cwd} (Right-click for actions, drag to reorder)`
            )}
            className={`group flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg bg-rail pl-2 pr-1 text-left transition-[background-color,opacity] duration-150 hover:bg-zinc-100/70 ${workspaceOffline ? 'opacity-75' : ''} ${workspaceDrag.dragging ? 'opacity-40' : ''} ${workspaceDrag.over ? 'ring-1 ring-zinc-300' : ''}`}
          >
            <ChevronRight size={12} className={`shrink-0 text-zinc-400 transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${collapsed ? '' : 'rotate-90'}`}/>
            <Folder size={12} className="shrink-0 text-zinc-400"/>
            <HoverTooltipText content={displayNodeName ? `[${displayNodeName}] ${workspace.cwd}` : workspace.cwd} className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-600">{workspace.label}</HoverTooltipText>
            {showWorkspaceNodeBadge && (
              <span
                data-testid="sidebar-project-node-badge"
                data-node-id={workspace.nodeId ?? LOCAL_NODE_ID}
                title={isRemoteWorkspace ? displayNodeName : L('本机', 'Local')}
                className={`inline-flex max-w-[66px] shrink-0 items-center gap-1 truncate rounded border px-1 py-px text-[10px] font-medium leading-[14px] group-hover:hidden group-focus-within:hidden ${
                  !isRemoteWorkspace
                    ? 'border-zinc-200/80 bg-zinc-50/90 text-zinc-500'
                    : workspaceOffline
                      ? 'border-zinc-200/80 bg-zinc-100/70 text-zinc-400'
                      : 'border-sky-200/80 bg-sky-50/80 text-sky-700'
                }`}
              >
                {isRemoteWorkspace && (
                  <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${workspaceOffline ? 'bg-zinc-400' : 'bg-emerald-500'}`}/>
                )}
                <span className="truncate">{isRemoteWorkspace ? displayNodeName : L('本机', 'Local')}</span>
              </span>
            )}
            {workspace.missing && <HoverTooltip content={L('路径不可用（可能已被删除或移动）', 'Path unavailable (may have been moved or deleted)')} side="top"><span aria-label={L('项目路径不可用', 'Project path unavailable')} className="inline-flex shrink-0"><AlertTriangle size={11} className="shrink-0 text-amber-500"/></span></HoverTooltip>}
            {busyCount > 0 && !workspaceOffline && <span className="ui-status-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500"/>}
            <span className="flex shrink-0 items-center gap-0.5">
              <HoverTooltip content={workspaceOffline ? L('远端节点离线，暂无法查看项目总结看板', 'Remote node is offline; Project Summary Board unavailable') : L('打开项目总结看板', 'Open Project Summary Board')} side="top">
                <button
                  type="button"
                  data-testid="sidebar-project-board-btn"
                  disabled={workspaceOffline}
                  aria-label={L('打开项目总结看板', 'Open Project Summary Board')}
                  aria-pressed={activeProjectBoard?.key === workspaceKey}
                  onClick={event => {
                    event.stopPropagation();
                    if (workspaceOffline) return;
                    setBoardRoute(cur => ({ active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) }));
                    setActiveProjectBoard({
                      key: workspaceKey,
                      cwd: workspace.cwd,
                      ...(workspace.nodeId ? { nodeId: workspace.nodeId } : {}),
                      ...(displayNodeName ? { nodeName: displayNodeName } : {})
                    });
                    setSidebarOpen(false);
                  }}
                  className={`ui-press grid h-5 shrink-0 place-items-center overflow-hidden rounded transition-[width,opacity,background-color,color] duration-150 hover:bg-zinc-200 hover:text-zinc-900 focus:w-5 focus:opacity-100 max-md:w-5 max-md:opacity-100 disabled:cursor-not-allowed disabled:opacity-35 ${activeProjectBoard?.key === workspaceKey ? 'w-5 bg-zinc-900 text-white opacity-100 hover:bg-zinc-800 hover:text-white' : 'w-0 text-zinc-400 opacity-0 group-hover:w-5 group-hover:opacity-100 group-focus-within:w-5 group-focus-within:opacity-100'}`}
                >
                  <LayoutDashboard size={11}/>
                </button>
              </HoverTooltip>
              <HoverTooltip content={workspaceOffline ? L('远端节点离线，暂无法修改置顶', 'Remote node is offline; cannot change pin') : (workspace.pinnedAt ? L('取消置顶项目', 'Unpin project') : L('置顶项目', 'Pin project'))} side="top">
                <button
                  type="button"
                  disabled={workspaceOffline}
                  aria-label={workspace.pinnedAt ? L('取消置顶项目', 'Unpin project') : L('置顶项目', 'Pin project')}
                  aria-pressed={Boolean(workspace.pinnedAt)}
                  onClick={event => {
                    event.stopPropagation();
                    if (workspaceOffline) return;
                    toggleProjectPin.mutate({ cwd: workspace.cwd, pinned: !workspace.pinnedAt, nodeId: workspace.nodeId });
                  }}
                  className={`ui-press grid h-5 shrink-0 place-items-center overflow-hidden rounded transition-[width,opacity,background-color,color] duration-150 hover:bg-zinc-200 hover:text-zinc-800 focus:w-5 focus:opacity-100 max-md:w-5 max-md:opacity-100 disabled:cursor-not-allowed disabled:opacity-35 ${workspace.pinnedAt ? 'w-5 text-amber-500 opacity-100' : 'w-0 text-zinc-400 opacity-0 group-hover:w-5 group-hover:opacity-100 group-focus-within:w-5 group-focus-within:opacity-100'}`}
                >
                  <Pin key={workspace.pinnedAt ? 'pinned' : 'unpinned'} size={11} className={workspace.pinnedAt ? 'ui-icon-pop fill-current' : ''}/>
                </button>
              </HoverTooltip>
              <HoverTooltip content={workspaceOffline ? L('远端节点离线，暂无法新建会话', 'Remote node is offline; cannot create session') : L('在此工作区新建会话', 'New session in workspace')} side="top">
                <button
                  type="button"
                  disabled={workspaceOffline}
                  aria-label={L('在此工作区新建会话', 'New session in workspace')}
                  onClick={event => {
                    event.stopPropagation();
                    if (workspaceOffline) return;
                    const rect = event.currentTarget.getBoundingClientRect();
                    setAgentPicker({
                      key: workspaceKey,
                      cwd: workspace.cwd,
                      ...(workspace.nodeId ? { nodeId: workspace.nodeId } : {}),
                      ...(displayNodeName ? { nodeName: displayNodeName } : {}),
                      top: rect.bottom + 4,
                      left: Math.min(rect.left, window.innerWidth - 232)
                    });
                  }}
                  className="ui-press grid h-5 w-0 shrink-0 place-items-center overflow-hidden rounded text-zinc-400 opacity-0 transition-[width,opacity,background-color,color] duration-150 hover:bg-zinc-200 hover:text-zinc-800 focus:w-5 focus:opacity-100 group-focus-within:w-5 group-focus-within:opacity-100 group-hover:w-5 group-hover:opacity-100 max-md:w-5 max-md:opacity-100 disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <Plus size={12}/>
                </button>
              </HoverTooltip>
              <button type="button" aria-label={L(`${workspace.label} 的项目操作`, `Project actions for ${workspace.label}`)} onClick={event => { event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect(); handleProjectContextMenu(workspaceKey, { x: rect.left, y: rect.bottom + 4 }, event.currentTarget); }} className="ui-press hidden h-5 w-5 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-200 hover:text-zinc-800 max-md:grid"><MoreHorizontal size={12}/></button>
              <GripVertical size={11} className="hidden shrink-0 cursor-grab text-zinc-300 group-hover:block"/>
            </span>
            <span className="shrink-0 text-[12px] tabular-nums text-zinc-400">{totalSessionCount}</span>
          </div>
        </div>
      );
    }
    if (row.kind === 'workspace-empty') {
      return (
        <div className="ml-1.5 flex h-full items-center border-l border-zinc-200 pl-3 text-[12px] text-zinc-400">
          {row.nodeOffline
            ? L('远端节点当前离线', 'Remote node is offline')
            : L('还没有会话，点上面的 + 新建', 'No sessions yet — click + above to create one')}
        </div>
      );
    }
    if (row.kind === 'agent-header') {
      const { workspace, workspaceKey, group, groupKey, collapsed: agentCollapsed } = row;
      const agentDrag = itemDrag(`agents:${workspaceKey}`, group.agentId, (from, to) => reorderAgents(workspaceKey, from, to));
      const isRemoteWorkspace = isRemoteNodeId(workspace.nodeId);
      const workspaceOffline = Boolean(
        isRemoteWorkspace && (workspace.nodeOffline || isNodeOffline(workspace.nodeId, allNodes))
      );
      const displayNodeName = isRemoteWorkspace
        ? (allNodes?.find(node => node.id === workspace.nodeId)?.name ?? workspace.nodeName ?? workspace.nodeId)
        : undefined;
      const agentBusy = !workspaceOffline && group.sessions.some(session => busyStates.has(session.state));
      const isCreatingHere = creatingPair?.agentId === group.agentId
        && creatingPair.cwd === workspace.cwd
        && (creatingPair.nodeId ?? LOCAL_NODE_ID) === (workspace.nodeId ?? LOCAL_NODE_ID);
      return (
        <div className="group/agent ml-1.5 h-full border-l border-zinc-200 pl-1">
          <div role="button" tabIndex={0} {...agentDrag.props} onClick={() => toggleAgentGroup(groupKey)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleAgentGroup(groupKey); } }} title={agentCollapsed ? L(`展开 ${group.agentName}（拖拽可换位）`, `Expand ${group.agentName} (Drag to reorder)`) : L(`收起 ${group.agentName}（拖拽可换位）`, `Collapse ${group.agentName} (Drag to reorder)`)} className={`flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left text-[12px] text-zinc-500 transition-[background-color,color,opacity] duration-150 hover:bg-zinc-100/70 hover:text-zinc-700 ${agentDrag.dragging ? 'opacity-40' : ''} ${agentDrag.over ? 'ring-1 ring-zinc-300' : ''}`}>
            <ChevronRight size={11} className={`shrink-0 transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${agentCollapsed ? '' : 'rotate-90'}`}/>
            <AgentIcon agentId={group.agentId} agentName={group.agentName} size={14}/>
            <span className="min-w-0 flex-1 truncate">{group.agentName}</span>
            {agentBusy && !agentCollapsed && <span className="ui-status-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500"/>}
            <HoverTooltip content={workspaceOffline ? L('远端节点离线，暂无法新建会话', 'Remote node is offline; cannot create session') : L(`用 ${group.agentName} 在此工作区新建会话`, `New ${group.agentName} session in workspace`)} side="top">
              <button
                type="button"
                aria-label={L(`用 ${group.agentName} 在此工作区新建会话`, `New ${group.agentName} session in workspace`)}
                disabled={workspaceOffline || Boolean(creatingPair)}
                onClick={event => {
                  event.stopPropagation();
                  if (workspaceOffline) return;
                  quickCreate.mutate({
                    agentId: group.agentId,
                    cwd: workspace.cwd,
                    ...(workspace.nodeId ? { nodeId: workspace.nodeId } : {}),
                    ...(displayNodeName ? { nodeName: displayNodeName } : {})
                  });
                }}
                className="ui-press grid h-4 w-4 shrink-0 place-items-center rounded opacity-0 hover:bg-zinc-200 hover:text-zinc-800 focus:opacity-100 group-focus-within/agent:opacity-100 group-hover/agent:opacity-100 max-md:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isCreatingHere ? <RefreshCw size={10} className="animate-spin"/> : <Plus size={10}/>}
              </button>
            </HoverTooltip>
            <GripVertical size={10} className="shrink-0 cursor-grab text-zinc-300 opacity-0 transition-opacity group-hover/agent:opacity-100"/>
            <span className="shrink-0 tabular-nums">{group.sessions.length}</span>
          </div>
        </div>
      );
    }
    const { group, groupKey, session, isSideChat } = row;
    const drag = isSideChat
      ? sessionDrag(session.id)
      : itemDrag(`sessions:${groupKey}`, session.id, (from, to) => reorderSessions(groupKey, from, to), session.id);
    return (
      <div className="ml-1.5 h-full border-l border-zinc-200 pl-1">
        <div className="ml-1.5 h-full border-l border-zinc-200 pl-1">
          {renderSessionRow(session, drag, { showAgentIcon: shouldShowSessionRowAgentIcon('project', session.agentId, group.agentId), showNodeBadge: false })}
        </div>
      </div>
    );
  };
  const phoneActiveTab: MobileRootTab = mobileTabRoute === 'inbox'
    ? 'inbox'
    : mobileTabRoute === 'sessions'
      ? 'sessions'
      : boardRoute.active
        ? 'work'
        : 'chat';

  const sharedDialogs = <>
    {/* 弹窗开关在 dialog-store 里：打开它们不会重渲染整棵会话树。 */}
    <DialogHost
      settingsCenter={target => (
        <SettingsCenterDialog
          initialCategory={target.category}
          initialSection={target.section}
          webDenied={Boolean(webDenied)}
          agents={agents.data ?? []}
          sessions={sortedSessions}
          {...(mainSessionId ? { mainSessionId } : {})}
          archivedCount={archivedSessions.length}
          outputPluginsEnabledCount={outputPluginsCatalog.enabledCount}
          outputPluginsTotalCount={outputPluginsCatalog.totalCount}
          taskRecoveryMode={taskRecoveryConfigQuery.data?.config.mode}
          onClose={closeAppDialog}
          onNewConversation={() => { closeAppDialog(); setMobileTabRoute(null); startNewConversation(); }}
          onOpenSession={id => { closeAppDialog(); setMobileTabRoute(null); selectSession(id); }}
          onOpenMain={() => { closeAppDialog(); setMobileTabRoute(null); openMain(); }}
          onAdopt={() => { closeAppDialog(); setMobileTabRoute(null); goAdopt(); }}
          onOpenUsage={() => openAppDialog('usage')}
          onOpenArchived={() => openAppDialog('archived')}
          onOpenImport={() => openAppDialog('import')}
          onOpenShare={() => openAppDialog('share')}
        />
      )}
      dialogs={{
        usage: <UsageDashboardDialog agents={agents.data ?? []} onClose={closeAppDialog} onOpenSession={id => { setMobileTabRoute(null); selectSession(id); }}/>,
        'session-output-plugins': sessionId => {
          const session = sessionId ? sortedSessions.find(item => item.id === sessionId) : undefined;
          return session ? (
            <SessionOutputPluginsDialog
              session={session}
              agent={agents.data?.find(item => item.id === session.agentId)}
              outputPluginItems={outputPluginsCatalog.plugins}
              outputPluginsGlobalConfig={outputPluginsCatalog.globalConfig}
              askUserQuestionXmlEnabled={askUserQuestionXmlEnabled}
              onClose={closeAppDialog}
              onOpenGlobalCenter={() => openAppDialog('output-plugins')}
            />
          ) : null;
        },
        schedule: sessionId => <ScheduleDialog {...(sessionId ? { session: sortedSessions.find(item => item.id === sessionId) } : {})} sessions={ordinarySortedSessions} {...(mainSessionId ? { mainSessionId } : {})} onClose={closeAppDialog} onOpenSession={id => { setMobileTabRoute(null); selectSession(id); }}/>,
        handover: sessionId => {
          const session = sessionId ? sortedSessions.find(item => item.id === sessionId) : undefined;
          return session ? <HandoverDialog session={session} agent={agents.data?.find(item => item.id === session.agentId)} onClose={closeAppDialog}/> : null;
        },
        'adopt-session': sessionId => {
          const session = sessionId ? sortedSessions.find(item => item.id === sessionId) : undefined;
          return session ? (
            <AdoptSessionDialog
              session={session}
              agent={agents.data?.find(item => item.id === session.agentId)}
              onClose={closeAppDialog}
              onAdopted={task => {
                const name = assistantState.data?.companion?.name ?? L('小猫', 'Companion');
                copyToast.show(L(`已将「${task.title}」交给${name}接管`, `Handed "${task.title}" over to ${name}`), 'success');
              }}
            />
          ) : null;
        },
        'system-prompt': sessionId => {
          const session = sessionId ? sortedSessions.find(item => item.id === sessionId) : undefined;
          return session?.systemPrompt ? <SystemPromptDialog session={session} onClose={closeAppDialog}/> : null;
        },
        'export-trace': sessionId => {
          const session = sessionId ? sortedSessions.find(item => item.id === sessionId) : undefined;
          return session ? (
            <TraceExportDialog
              session={session}
              agent={agents.data?.find(item => item.id === session.agentId)}
              onClose={closeAppDialog}
              onDownloaded={(filename, redacted) => copyToast.show(
                redacted
                  ? L(`已导出脱敏 Trace：${filename}`, `Exported redacted trace: ${filename}`)
                  : L(`已导出原文 Trace（未脱敏）：${filename}`, `Exported raw unredacted trace: ${filename}`),
                'success'
              )}
            />
          ) : null;
        },
        share: <ShareAppDialog onClose={closeAppDialog}/>,
        archived: <ArchivedSessionsDialog sessions={archivedSessions} agents={agents.data ?? []} mainSessionId={mainSessionId} onClose={closeAppDialog} onOpenSession={id => { closeAppDialog(); setMobileTabRoute(null); selectSession(id); }}/>,
        import: <ImportSessionDialog agents={agents.data ?? []} onClose={closeAppDialog} onImported={session => { setMobileTabRoute(null); selectSession(session.id); }}/>,
        'project-import': <ImportProjectDialog
          agents={agents.data ?? []}
          nodes={hasRemote ? allNodes : undefined}
          defaultNodeId={hasRemote && nodeFilter !== 'all' ? nodeFilter : undefined}
          onClose={closeAppDialog}
          onImported={(project, duplicate, targetNodeId) => {
            closeAppDialog();
            setSidebarGrouping('project');
            setSidebarCollapsed(false);
            setSidebarOpen(false);
            const targetKey = workspaceGroupKey(project.cwd, targetNodeId);
            const targetNodeName = isRemoteNodeId(targetNodeId)
              ? (allNodes?.find(node => node.id === targetNodeId)?.name ?? targetNodeId)
              : undefined;
            if (hasRemote && nodeFilter !== 'all') {
              const desiredFilter = isRemoteNodeId(targetNodeId) ? targetNodeId : LOCAL_NODE_ID;
              if (nodeFilter !== desiredFilter) setNodeFilter(desiredFilter);
            }
            setBoardRoute(cur => ({ active: false, ...(cur.boardId ? { boardId: cur.boardId } : {}) }));
            setActiveProjectBoard({
              key: targetKey,
              cwd: project.cwd,
              ...(isRemoteNodeId(targetNodeId) ? { nodeId: targetNodeId, nodeName: targetNodeName } : {})
            });
            if (duplicate) copyToast.show(L(`项目已存在，已打开项目看板：${project.cwd}`, `Project exists — opened board: ${project.cwd}`), 'info');
          }}
        />,
        search: <SessionSearchDialog agents={agents.data ?? []} sessions={ordinarySortedSessions} onClose={closeAppDialog} onOpen={session => { closeAppDialog(); setMobileTabRoute(null); selectSession(session.id); }}/>
      }}
    />
    {(() => {
      const target = quickArchive.status === 'closed' ? undefined : sortedSessions.find(session => session.id === quickArchive.sessionId);
      const targetName = target ? sessionLabel(target, agents.data?.find(agent => agent.id === target.agentId)?.name) : L('该会话', 'this session');
      return <ConfirmDialog
        open={quickArchive.status !== 'closed'}
        tone="warning"
        title={L(`归档「${targetName}」？`, `Archive "${targetName}"?`)}
        description={L(
          '归档后，该会话会从会话列表移入「归档会话」，历史消息和执行记录都会保留，不会被删除。正在运行的会话会先停止。之后可在侧栏设置里的「归档会话」中找回并查看。',
          'Archiving moves this session into Archived Sessions without deleting its message history or logs. Any running task will be stopped first. You can restore it anytime from Settings → Archived Sessions.'
        )}
        confirmLabel={L('确认归档', 'Archive')}
        busy={quickArchive.status === 'archiving'}
        error={quickArchive.status === 'error' ? quickArchive.message : undefined}
        onCancel={() => quickArchiveController.cancel()}
        onConfirm={() => void quickArchiveController.confirm()}
      />;
    })()}
    {(() => {
      const target = releaseTarget ? sortedSessions.find(session => session.id === releaseTarget.sessionId) : undefined;
      const task = target ? taskBySessionId.get(target.id) : undefined;
      const targetName = target ? sessionLabel(target, agents.data?.find(agent => agent.id === target.agentId)?.name) : L('该会话', 'this session');
      return (
        <Suspense fallback={null}>
          <ReleaseSessionDialog
            open={Boolean(releaseTarget && task)}
            task={task}
            sessionTitle={targetName}
            companionName={assistantState.data?.companion?.name ?? L('小猫', 'Companion')}
            onClose={() => setReleaseTarget(undefined)}
            onReleased={() => copyToast.show(L('已解除小猫接管，回归普通会话', 'Released from companion — returned to normal session'), 'success')}
          />
        </Suspense>
      );
    })()}
    <TableFullscreenModalHost />
  </>;

  if (shellMode === 'phone') {
    const resolvedMainSession = mainSessionId
      ? sortedSessions.find(item => item.id === mainSessionId) ?? assistantState.data?.mainSession ?? undefined
      : undefined;
    return (
      <TooltipProvider>
        <ContextMenuProvider
          isRestricted={systemCapabilities.data?.accessKind === 'session'}
          larkConfigured={Boolean(larkConfig.data?.bots?.length)}
          openers={systemOpeners.data}
          onRefreshOpeners={() => { void qc.invalidateQueries({ queryKey: SYSTEM_OPENERS_QUERY_KEY }); }}
          onNewSession={startNewConversation}
          onOpenSettings={() => openAppDialog('settings')}
          onNotify={(text, tone) => copyToast.show(text, tone ?? 'info')}
        >
          <CompanionNavProvider value={companionNav}>
            <ShellModeContext.Provider value="phone">
              <SectionErrorBoundary scope="phone-shell" resetKey={phoneActiveTab}>
                <Suspense fallback={<div data-testid="phone-shell-loading" className="grid h-full place-items-center bg-canvas text-[13px] text-zinc-400">{L('加载移动端界面…', 'Loading mobile workspace…')}</div>}>
                  <PhoneShell
                    activeTab={phoneActiveTab}
                    onSelectTab={handlePhoneSelectTab}
                    sessions={ordinarySortedSessions}
                    agents={agents.data ?? []}
                    findAgentForSession={findAgentForSession}
                    primarySession={primarySession}
                    mainSession={resolvedMainSession}
                    mainSessionId={mainSessionId}
                    ancestorSessionIds={ancestorSessionIds}
                    mainTaskSessionIds={mainTaskSessionIds}
                    larkBots={larkConfig.data?.bots}
                    sectionCollapsed={sectionCollapsed}
                    onToggleSection={toggleSidebarSection}
                    companionName={assistantState.data?.companion?.name ?? L('团子', 'Kitten')}
                    mainRouteResolving={mainRouteResolving}
                    sidebarGroupingMode={sidebarGroupingMode}
                    onSidebarGroupingChange={mode => setSidebarGrouping(mode)}
                    onSelectSession={id => { setMobileTabRoute(null); selectSession(id); }}
                    onOpenMain={id => { setMobileTabRoute(null); openMain(id); }}
                    onNewChat={() => { setMobileTabRoute(null); startNewConversation(); }}
                    onTogglePin={session => toggleSessionPin.mutate({ id: session.id, pinned: !session.pinnedAt })}
                    onArchiveSession={session => quickArchiveController.open(session.id)}
                    onRenameSession={(session, nextTitle) => renameSessionMutation.mutate({ id: session.id, title: nextTitle })}
                    onAdoptSession={session => openAppDialog('adopt-session', { sessionId: session.id })}
                    onExportTrace={session => openAppDialog('export-trace', { sessionId: session.id })}
                    archivedCount={archivedSessions.length}
                    larkConnected={Boolean(larkConfig.data?.bots?.length)}
                    askUserQuestionXmlEnabled={askUserQuestionXmlEnabled}
                    btwEnabled={sideChatConfig.btwEnabled}
                    btwTriggerPrefix={sideChatConfig.triggerPrefix}
                    outputPluginItems={outputPluginsCatalog.plugins}
                    outputPluginsGlobalConfig={outputPluginsCatalog.globalConfig}
                    outputPluginRegistry={outputPluginsCatalog.registry}
                    outputPluginsEnabledCount={outputPluginsCatalog.enabledCount}
                    onSideChat={handleSessionSideChat}
                    draftTextareaRef={draftTextareaRef}
                    nodes={hasRemote ? allNodes : undefined}
                    nodesSelf={nodesSelf}
                    nodeFilter={nodeFilter}
                    onNodeFilterChange={setNodeFilter}
                    defaultNodeId={hasRemote && nodeFilter !== 'all' ? nodeFilter : undefined}
                    onCreatedSession={session => { setMobileTabRoute(null); selectSession(session.id); }}
                    dialogsSlot={sharedDialogs}
                  />
                </Suspense>
              </SectionErrorBoundary>
            </ShellModeContext.Provider>
          </CompanionNavProvider>
        </ContextMenuProvider>
      </TooltipProvider>
    );
  }

  // TooltipProvider 必须挂在根部：Radix 用它统一管理「同一时刻只显示一个提示」与交错延迟。
  return <TooltipProvider><ContextMenuProvider
    isRestricted={systemCapabilities.data?.accessKind === 'session'}
    larkConfigured={Boolean(larkConfig.data?.bots?.length)}
    openers={systemOpeners.data}
    onRefreshOpeners={() => { void qc.invalidateQueries({ queryKey: SYSTEM_OPENERS_QUERY_KEY }); }}
    onNewSession={startNewConversation}
    onOpenSettings={() => openAppDialog('settings')}
    onNotify={(text, tone) => copyToast.show(text, tone ?? 'info')}
  ><CompanionNavProvider value={companionNav}><div ref={shellRef} className="ui-shell relative flex h-full overflow-hidden bg-canvas font-sans text-zinc-900">
    <button
      type="button"
      aria-label={L('关闭会话列表', 'Close sidebar')}
      aria-hidden={!sidebarOpen}
      tabIndex={sidebarOpen ? 0 : -1}
      data-open={sidebarOpen ? 'true' : 'false'}
      onClick={() => setSidebarOpen(false)}
      className={`ui-mobile-scrim fixed inset-0 z-40 bg-scrim/25 md:hidden ${sidebarOpen ? 'visible opacity-100 pointer-events-auto' : 'invisible opacity-0 pointer-events-none'}`}
    />
    <aside style={{ ['--sb-w' as string]: `${clampedSidebarWidth}px` }} className={`ui-sidebar-safe fixed inset-y-0 left-0 z-50 flex shrink-0 flex-col overflow-hidden border-r border-zinc-200 bg-rail shadow-[12px_0_36px_rgba(24,24,27,.08)] transition-transform duration-[260ms] ease-[cubic-bezier(.16,1,.3,1)] w-[286px] md:static md:z-20 md:translate-x-0 md:shadow-none ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'} ${sidebarCollapsed ? 'md:w-11' : 'md:w-[var(--sb-w)]'}`}>
      {!sidebarCollapsed && <div onPointerDown={event => { event.preventDefault(); resizeStart.current = { x: event.clientX, width: clampedSidebarWidth }; setResizingSidebar(true); }} title={L('拖拽调整宽度，拖到最窄可收起', 'Drag to resize; drag narrowest to collapse')} className="absolute inset-y-0 right-0 z-20 hidden w-1.5 cursor-col-resize touch-none bg-transparent hover:bg-blue-400/30 md:block"/>}
      <div className={`flex h-full w-full min-w-0 flex-col ${sidebarCollapsed ? 'md:hidden' : ''}`}>
      <div className="flex h-14 w-full min-w-[200px] items-center gap-1.5 pl-2 pr-2.5">
        <HoverTooltip
          content={
            instanceBadge.label
              ? (mainSessionId ? L(`回到主会话（${instanceBadge.host}）`, `Back to Main Session (${instanceBadge.host})`) : L(`回到首页（${instanceBadge.host}）`, `Back to Home (${instanceBadge.host})`))
              : (mainSessionId ? L('回到主会话', 'Back to Main Session') : L('回到首页', 'Back to Home'))
          }
          side="bottom"
          align="start"
          hoverOnly
        >
          <button
            type="button"
            data-testid="sidebar-brand-button"
            onClick={goBrandHome}
            aria-label={mainSessionId ? L('回到主会话', 'Back to Main Session') : L('回到首页', 'Back to Home')}
            className={`ui-press flex h-10 min-w-0 flex-1 items-center rounded-lg px-2 text-left hover:bg-zinc-100/70 active:bg-zinc-200/60 ${instanceBadge.label ? 'gap-2.5' : 'gap-2'}`}
          >
            <BrandLogo
              iconSize={instanceBadge.label ? 26 : 28}
              wordmarkHeight={instanceBadge.label ? 12 : 14}
              className={instanceBadge.label ? '!gap-2' : ''}
            />
            {instanceBadge.label && (
              <span
                data-testid="sidebar-instance-badge"
                title={instanceBadge.host}
                className={`inline-flex h-5 min-w-0 max-w-[116px] shrink items-center overflow-hidden rounded-md border px-1.5 text-[10px] font-medium leading-none tracking-tight tabular-nums ${
                  instanceBadge.isRemote
                    ? 'border-sky-300/75 bg-sky-500/12 text-sky-700 dark:border-sky-400/35 dark:bg-sky-400/15 dark:text-sky-300'
                    : 'border-emerald-300/75 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-400/15 dark:text-emerald-300'
                }`}
              >
                <span className="min-w-0 truncate">{instanceBadge.label}</span>
              </span>
            )}
          </button>
        </HoverTooltip>
        <SidebarPwaInstallButton pwa={pwa}/>
      </div>
      <div className="flex min-w-0 flex-col gap-1 px-2.5">
        <button onClick={startNewConversation} aria-label={L('新建对话', 'New Chat')} className="ui-press flex h-9 w-full min-w-0 items-center gap-2 whitespace-nowrap rounded-lg px-2.5 text-[14px] font-medium text-zinc-700 hover:bg-zinc-100 active:bg-zinc-200/60"><Plus size={16} className="shrink-0"/><span className="truncate">{L('新建对话', 'New Chat')}</span></button>
        <button
          type="button"
          onClick={() => openBoard()}
          aria-current={boardRoute.active ? 'page' : undefined}
          aria-label={L('任务看板（⌘⇧B）', 'Task Board (⌘⇧B)')}
          className={`ui-press flex h-9 w-full min-w-0 items-center gap-2 whitespace-nowrap rounded-lg px-2.5 text-[14px] font-medium ${
            boardRoute.active
              ? 'bg-accent text-accent-fg shadow-sm'
              : 'text-zinc-700 hover:bg-zinc-100 active:bg-zinc-200/60'
          }`}
        >
          <Columns3 size={16} className="shrink-0"/>
          <span className="truncate">{L('任务看板', 'Board')}</span>
          {boardRunningCount > 0 && (
            <span className={`ml-1 inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10.5px] font-semibold tabular-nums ${boardRoute.active ? 'bg-blue-500 text-white' : 'bg-blue-100 text-blue-700'}`}>
              {boardRunningCount}
            </span>
          )}
          <span className={`ml-auto shrink-0 rounded border px-1 py-0.5 font-sans text-[11px] leading-none ${boardRoute.active ? 'border-white/20 bg-white/10 text-white/80' : 'border-zinc-200 bg-zinc-50 text-zinc-400'}`}>
            ⌘⇧B
          </span>
        </button>
        <div className="flex min-w-0 items-center gap-1.5">
          <button type="button" onClick={openSearch} aria-label={L('搜索会话（⌘K）', 'Search Sessions (⌘K)')} className="ui-press flex h-9 min-w-0 flex-1 items-center gap-2 whitespace-nowrap rounded-lg border border-zinc-200 bg-white px-2.5 text-[13px] text-zinc-500 hover:border-zinc-300 hover:text-zinc-700"><Search size={14} className="shrink-0"/><span className="truncate">{L('搜索会话', 'Search')}</span><span className="ml-auto shrink-0 rounded border border-zinc-200 bg-zinc-50 px-1 py-0.5 font-sans text-[12px] leading-none text-zinc-400">⌘K</span></button>
          <SessionFilterSelect compact value={sessionFilter} bots={larkConfig.data?.bots ?? []} agents={agents.data ?? []} onChange={setSessionFilter}/>
        </div>
      </div>
      {/* 小猫（主会话）常驻在会话列表上方：点它进固定主路由 /main，右边的按钮划出便签。 */}
      <div className="mt-3 min-w-0 px-2"><CompanionCard active={!boardRoute.active && Boolean(mainSessionId) && (routeMode === 'main' || primarySessionId === mainSessionId)}/></div>
      <div className="mt-3 flex min-w-0 items-center justify-between gap-1.5 pl-3.5 pr-2">
        <span className="truncate whitespace-nowrap text-[12px] font-medium text-zinc-500">{L('会话列表', 'Sessions')}</span>
        <div className="flex shrink-0 items-center gap-1">
          {sidebarGroupingMode === 'project' && manualOrder && (
            <HoverTooltip content={L('恢复默认排序（按最近对话时间）', 'Reset to default order (recent activity)')} side="top">
              <button type="button" aria-label={L('恢复默认排序', 'Reset default order')} onClick={() => setItemOrder(EMPTY_ITEM_ORDER)} className="ui-press grid h-6 w-6 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"><RotateCcw size={12}/></button>
            </HoverTooltip>
          )}
          <SlidingSegmented
            ariaLabel={L('会话分组视图', 'Session grouping view')}
            size="xs"
            value={sidebarGroupingMode}
            onChange={mode => setSidebarGrouping(mode)}
            options={[
              { value: 'time', label: L('时间', 'Time') },
              { value: 'project', label: L('项目', 'Project') }
            ]}
          />
        </div>
      </div>
      {hasRemote && allNodes && (
        <div
          data-testid="sidebar-node-filter"
          role="tablist"
          aria-label={L('按节点筛选会话', 'Filter sessions by node')}
          className="mt-1.5 flex min-w-0 items-center gap-1 overflow-x-auto px-2.5 pb-0.5 no-scrollbar"
        >
          <button
            type="button"
            role="tab"
            aria-selected={nodeFilter === 'all'}
            data-testid="sidebar-node-pill-all"
            onClick={() => setNodeFilter('all')}
            className={`ui-press inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full px-2.5 text-[11.5px] font-medium transition-colors ${
              nodeFilter === 'all'
                ? 'bg-accent text-accent-fg'
                : 'bg-zinc-100/80 text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-900'
            }`}
          >
            {L('全部', 'All')}
          </button>
          {allNodes.map(node => {
            const active = nodeFilter === node.id;
            const dotClass = node.isLocal || node.status === 'online'
              ? 'bg-emerald-500'
              : node.status === 'connecting'
                ? 'bg-amber-500'
                : node.status === 'revoked'
                  ? 'bg-red-500'
                  : 'bg-zinc-400';
            const offline = !node.isLocal && node.status !== 'online';
            return (
              <button
                key={node.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`sidebar-node-pill-${node.id}`}
                data-node-status={node.status}
                data-node-bidirectional={node.bidirectional ? 'true' : undefined}
                onClick={() => setNodeFilter(node.id)}
                className={`ui-press inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 text-[11.5px] font-medium transition-colors ${
                  active
                    ? 'bg-accent text-accent-fg'
                    : offline
                      ? 'bg-zinc-100/60 text-zinc-400 hover:bg-zinc-200/60 hover:text-zinc-700'
                      : 'bg-zinc-100/80 text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-900'
                }`}
              >
                <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}/>
                <span className="max-w-[96px] truncate">{node.isLocal ? L('本机', 'Local') : node.name}</span>
              </button>
            );
          })}
        </div>
      )}
      {!hasRemote && nodeConnections.inboundControllerCount > 0 && (
        <div data-testid="sidebar-inbound-hub-bar" className="mt-1.5 flex min-w-0 items-center px-2.5 pb-0.5">
          <button
            type="button"
            data-testid="sidebar-inbound-hub-btn"
            onClick={() => openAppDialog('settings', { settingsCategory: 'nodes' })}
            className="ui-press inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-zinc-200/85 bg-zinc-100/80 px-2.5 text-[11.5px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-200/60 hover:text-zinc-900"
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${nodeConnections.onlineInboundControllerCount > 0 ? 'bg-emerald-500' : 'bg-zinc-400'}`}
            />
            <span className="truncate">
              {L(
                `已接入控制端 ${nodeConnections.onlineInboundControllerCount}/${nodeConnections.inboundControllerCount}`,
                `Hub connected ${nodeConnections.onlineInboundControllerCount}/${nodeConnections.inboundControllerCount}`
              )}
            </span>
          </button>
        </div>
      )}
      {sidebarGroupingMode === 'project' && <div className="ui-view-fade mt-1 min-w-0 space-y-1 px-2">
        {selectedRemoteNode && selectedRemoteNodeOffline && (
          <div data-testid="sidebar-project-node-offline-banner" className="flex items-start gap-1.5 rounded-md border border-amber-200/80 bg-amber-50/80 px-2 py-1.5 text-[11px] leading-4 text-amber-800">
            <AlertTriangle size={12} className="mt-0.5 shrink-0"/>
            <span className="min-w-0 flex-1">
              {L(
                `节点「${selectedRemoteNode.name}」当前离线，仅展示缓存会话工作区，写操作已禁用。`,
                `Node "${selectedRemoteNode.name}" is offline. Showing cached workspaces; write actions are disabled.`
              )}
            </span>
          </div>
        )}
        {selectedRemoteNode && !selectedRemoteNodeOffline && selectedRemoteProjectsQuery?.isError && (
          <div data-testid="sidebar-project-node-error-banner" className="flex items-start gap-1.5 rounded-md border border-red-200/80 bg-red-50/80 px-2 py-1.5 text-[11px] leading-4 text-red-700">
            <AlertTriangle size={12} className="mt-0.5 shrink-0"/>
            <span className="min-w-0 flex-1 break-words">
              {selectedRemoteProjectsQuery.error instanceof Error
                ? selectedRemoteProjectsQuery.error.message
                : L(`读取节点「${selectedRemoteNode.name}」项目列表失败`, `Failed to load projects from "${selectedRemoteNode.name}"`)}
            </span>
            <button
              type="button"
              onClick={() => void selectedRemoteProjectsQuery.refetch()}
              className="shrink-0 font-medium underline hover:text-red-900"
            >
              {L('重试', 'Retry')}
            </button>
          </div>
        )}
        <button
          type="button"
          data-testid="sidebar-import-project-btn"
          disabled={selectedRemoteNodeOffline}
          onClick={() => openAppDialog('project-import')}
          className="ui-press flex h-7 w-full items-center gap-1.5 whitespace-nowrap rounded-md border border-dashed border-zinc-300 px-2 text-[12px] font-medium text-zinc-600 hover:border-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <FolderPlus size={12} className="shrink-0"/>
          <span className="truncate">{L('导入项目', 'Import Project')}</span>
        </button>
      </div>}
      {/* 来源筛选从一张大卡片收成搜索框右侧的图标 + 一行「来源：… ✕」标签；不选时不占地方。 */}
      {sessionFilter !== 'all' && <div className="ui-status-banner-in mt-1 flex min-w-0 items-center gap-1.5 px-3.5"><div className="flex h-6 min-w-0 flex-1 items-center gap-1 rounded-md bg-zinc-100 px-2 text-[12px] text-zinc-600"><span className="min-w-0 flex-1 truncate">{L('来源：', 'Source: ')}{sessionFilter === 'local' ? L('本地', 'Local') : `${L('飞书', 'Lark')} · ${larkConfig.data?.bots.find(bot => bot.appId === sessionFilter)?.name ?? L('机器人', 'Bot')}`}</span><HoverTooltip content={L('清除来源筛选', 'Clear source filter')} side="top"><button type="button" aria-label={L('清除来源筛选', 'Clear source filter')} onClick={() => setSessionFilter('all')} className="ui-press grid h-4 w-4 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700"><X size={12}/></button></HoverTooltip></div></div>}
      <div className="mt-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-2">
        {sessions.isLoading || (sidebarGroupingMode === 'project' && Boolean(selectedRemoteProjectsQuery?.isLoading) && orderedProjectGroups.length === 0)
          ? <div className="space-y-1 px-2 pt-1"><div className="h-[34px] ui-skeleton rounded-lg bg-zinc-200/70"/><div className="h-[34px] ui-skeleton rounded-lg bg-zinc-200/50"/><div className="h-[34px] ui-skeleton rounded-lg bg-zinc-200/40"/></div>
          : (sidebarGroupingMode === 'project' ? orderedProjectGroups.length > 0 : visibleSessions.length > 0)
            ? (sidebarGroupingMode === 'time'
              ? <div key="time" data-testid="sidebar-time-split-shell" className="ui-view-fade flex min-h-0 flex-1 flex-col overflow-hidden pb-1">
                  {timePaneLayout.showPinned && (
                    <section data-testid="sidebar-section-pinned" className="mb-1 flex shrink-0 flex-col border-b border-zinc-200/70 pb-1">
                      <div className="flex h-7 shrink-0 items-center gap-1 px-2 text-[12px] font-medium text-amber-600">
                        <Pin size={11} className="fill-current"/>
                        <span className="min-w-0 flex-1 truncate">{L('置顶', 'Pinned')}</span>
                        <span className="shrink-0 rounded-full bg-zinc-100 px-1.5 py-px text-[11px] tabular-nums text-zinc-500">{pinnedSessions.length}</span>
                      </div>
                      <VirtualScrollArea
                        ref={pinnedListRef}
                        listId="desktop-pinned"
                        testId="sidebar-virtual-pinned"
                        items={pinnedVirtualRows}
                        renderItem={renderDesktopFlatSessionRow}
                        style={{ height: `${timePaneLayout.pinnedListHeightPx}px` }}
                        defaultViewportHeight={timePaneLayout.pinnedListHeightPx}
                        overscan={4}
                        forceMountKeys={timeForceMountKeys}
                        isItemFocusable={() => true}
                        onScrollActivity={dismissSidebarHover}
                        className="pr-0.5"
                      />
                    </section>
                  )}

                  {/* 中部主双区容器（#152）：普通会话与主会话任务各占固定局部区域、常驻分区头、独立虚拟化滚动，支持拖拽调比与一键聚焦。 */}
                  {(() => {
                    const upperExpanded = timePaneLayout.regularMode === 'split'
                      || timePaneLayout.regularMode === 'fill'
                      || timePaneLayout.mainTasksMode === 'split'
                      || timePaneLayout.mainTasksMode === 'fill';
                    const splitContainerClass = !upperExpanded
                      ? 'flex shrink-0 flex-col'
                      : timePaneLayout.machineMode === 'bounded'
                        ? 'flex min-h-0 flex-col overflow-hidden'
                        : 'flex min-h-0 flex-1 flex-col overflow-hidden';
                    const splitContainerStyle = upperExpanded && timePaneLayout.machineMode === 'bounded'
                      ? { flexGrow: 72, flexShrink: 1, flexBasis: 0, minHeight: `${timePaneLayout.showSplitResizer ? MIN_SPLIT_PANE_HEIGHT_PX * 2 + 10 : MIN_SPLIT_PANE_HEIGHT_PX}px` }
                      : undefined;
                    return (
                  <div ref={timeSplitContainerRef} style={splitContainerStyle} className={splitContainerClass}>
                    {timePaneLayout.regularMode !== 'hidden' && (() => {
                      const collapsed = sectionCollapsed.regular;
                      const showFocusBtn = timeViewSections.mainTasks.length > 0;
                      const focusMeta = getSidebarFocusToggleMeta(sectionCollapsed, 'regular');
                      const paneStyle = timePaneLayout.regularMode === 'split'
                        ? {
                            flexGrow: timePaneLayout.regularFlexGrow,
                            flexShrink: 1,
                            flexBasis: 0,
                            minHeight: `${Math.min(MIN_SPLIT_PANE_HEIGHT_PX, timePaneLayout.regularMaxHeightPx ?? MIN_SPLIT_PANE_HEIGHT_PX)}px`,
                            ...(timePaneLayout.regularMaxHeightPx !== undefined ? { maxHeight: `${timePaneLayout.regularMaxHeightPx}px` } : {})
                          }
                        : undefined;
                      const paneClass = timePaneLayout.regularMode === 'fill'
                        ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                        : timePaneLayout.regularMode === 'split'
                          ? 'flex min-h-0 flex-col overflow-hidden'
                          : 'flex shrink-0 flex-col';
                      return (
                        <section
                          data-testid="sidebar-section-regular"
                          data-pane-mode={timePaneLayout.regularMode}
                          style={paneStyle}
                          className={paneClass}
                        >
                          <div className="flex h-7 shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              data-testid="sidebar-section-regular-toggle"
                              aria-expanded={!collapsed}
                              onClick={() => toggleSidebarSection('regular')}
                              className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 text-left text-[12px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100/70 hover:text-zinc-800"
                            >
                              <ChevronRight size={12} className={`shrink-0 text-zinc-400 transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${collapsed ? '' : 'rotate-90'}`}/>
                              <MessageSquare size={12} className="shrink-0 text-zinc-400"/>
                              <span className="min-w-0 flex-1 truncate">{L('新建会话', 'Conversations')}</span>
                              {regularBusyCount > 0 && collapsed && <span className="ui-status-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500"/>}
                              {collapsed && <SectionHeaderUnreadDot sessions={timeViewSections.regular} enabled={localNotifyPrefs.sidebarUnreadDot}/>}
                              <span className="shrink-0 rounded-full bg-zinc-100 px-1.5 py-px text-[11px] tabular-nums text-zinc-500">{timeViewSections.regular.length}</span>
                            </button>
                            {showFocusBtn && (
                              <HoverTooltip
                                content={focusMeta.isFocusedSolo ? L('恢复双区同屏', 'Show both sections') : L('仅看新建会话', 'Focus Conversations')}
                                side="top"
                              >
                                <button
                                  type="button"
                                  data-testid="sidebar-section-regular-focus"
                                  aria-label={focusMeta.isFocusedSolo ? L('恢复双区同屏', 'Show both sections') : L('仅看新建会话', 'Focus Conversations')}
                                  aria-pressed={focusMeta.isFocusedSolo}
                                  onClick={() => focusSidebarSection('regular')}
                                  className={`ui-press grid h-6 w-6 shrink-0 place-items-center rounded-md transition-colors ${focusMeta.isFocusedSolo ? 'bg-zinc-200/80 text-zinc-900' : 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700'}`}
                                >
                                  {focusMeta.isFocusedSolo ? <Minimize2 size={11}/> : <Maximize2 size={11}/>}
                                </button>
                              </HoverTooltip>
                            )}
                          </div>
                          {!collapsed && (
                            <VirtualScrollArea
                              ref={regularListRef}
                              listId="desktop-regular"
                              testId="sidebar-virtual-regular"
                              items={regularVirtualRows}
                              renderItem={renderDesktopRegularRow}
                              defaultViewportHeight={320}
                              overscan={6}
                              forceMountKeys={timeForceMountKeys}
                              isItemFocusable={row => row.kind === 'session'}
                              onScrollActivity={dismissSidebarHover}
                              className="min-h-0 flex-1 pb-1 pr-0.5 pt-0.5"
                            />
                          )}
                        </section>
                      );
                    })()}

                    {timePaneLayout.showSplitResizer && (
                      <div
                        role="separator"
                        aria-orientation="horizontal"
                        aria-label={L('调整新建会话与主会话任务高度比例（双击重置）', 'Resize Conversations and Main Tasks split (double-click to reset)')}
                        aria-valuemin={22}
                        aria-valuemax={78}
                        aria-valuenow={Math.round(timeSplitRatio * 100)}
                        tabIndex={0}
                        data-testid="sidebar-split-resizer"
                        data-resizing={resizingTimeSplit ? 'true' : undefined}
                        onPointerDown={event => {
                          event.preventDefault();
                          dismissSidebarHover();
                          setResizingTimeSplit(true);
                        }}
                        onDoubleClick={() => setRawTimeSplitRatio(DEFAULT_SIDEBAR_TIME_SPLIT_RATIO)}
                        onKeyDown={event => {
                          if (event.key === 'ArrowUp') {
                            event.preventDefault();
                            setRawTimeSplitRatio(current => nudgeSidebarSplitRatio(clampSidebarSplitRatio(current), -0.05));
                          } else if (event.key === 'ArrowDown') {
                            event.preventDefault();
                            setRawTimeSplitRatio(current => nudgeSidebarSplitRatio(clampSidebarSplitRatio(current), 0.05));
                          } else if (event.key === 'Home' || event.key === 'End') {
                            event.preventDefault();
                            setRawTimeSplitRatio(DEFAULT_SIDEBAR_TIME_SPLIT_RATIO);
                          }
                        }}
                        className="group/split relative flex h-2.5 shrink-0 cursor-row-resize touch-none select-none items-center justify-center focus-visible:outline-none"
                      >
                        <span aria-hidden="true" className={`h-px w-full transition-colors ${resizingTimeSplit ? 'bg-blue-500' : 'bg-zinc-200/80 group-hover/split:bg-zinc-300 group-focus-visible/split:bg-blue-500'}`}/>
                        <span aria-hidden="true" className={`absolute h-[3px] w-8 rounded-full transition-colors ${resizingTimeSplit ? 'bg-blue-500' : 'bg-zinc-300/90 group-hover/split:bg-zinc-500/80 group-focus-visible/split:bg-blue-500'}`}/>
                      </div>
                    )}

                    {timePaneLayout.mainTasksMode !== 'hidden' && (() => {
                      const collapsed = sectionCollapsed.mainTasks;
                      const showFocusBtn = timeViewSections.regular.length > 0;
                      const focusMeta = getSidebarFocusToggleMeta(sectionCollapsed, 'mainTasks');
                      const paneStyle = timePaneLayout.mainTasksMode === 'split'
                        ? {
                            flexGrow: timePaneLayout.mainTasksFlexGrow,
                            flexShrink: 1,
                            flexBasis: 0,
                            minHeight: `${Math.min(MIN_SPLIT_PANE_HEIGHT_PX, timePaneLayout.mainTasksMaxHeightPx ?? MIN_SPLIT_PANE_HEIGHT_PX)}px`,
                            ...(timePaneLayout.mainTasksMaxHeightPx !== undefined ? { maxHeight: `${timePaneLayout.mainTasksMaxHeightPx}px` } : {})
                          }
                        : undefined;
                      const paneClass = timePaneLayout.mainTasksMode === 'fill'
                        ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                        : timePaneLayout.mainTasksMode === 'split'
                          ? 'flex min-h-0 flex-col overflow-hidden'
                          : 'flex shrink-0 flex-col border-t border-zinc-200/70 pt-1';
                      return (
                        <section
                          data-testid="sidebar-section-mainTasks"
                          data-pane-mode={timePaneLayout.mainTasksMode}
                          style={paneStyle}
                          className={paneClass}
                        >
                          <div className="flex h-7 shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              data-testid="sidebar-section-mainTasks-toggle"
                              aria-expanded={!collapsed}
                              onClick={() => toggleSidebarSection('mainTasks')}
                              className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 text-left text-[12px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100/70 hover:text-zinc-900"
                            >
                              <ChevronRight size={12} className={`shrink-0 text-zinc-400 transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${collapsed ? '' : 'rotate-90'}`}/>
                              <KittenGlyph size={12} label={L('主会话任务', 'Main Tasks')} className="shrink-0 text-amber-600"/>
                              <span className="min-w-0 flex-1 truncate">{L('主会话任务', 'Main Tasks')}</span>
                              {mainTasksBusyCount > 0 && <span className="ui-status-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"/>}
                              {collapsed && <SectionHeaderUnreadDot sessions={timeViewSections.mainTasks} enabled={localNotifyPrefs.sidebarUnreadDot}/>}
                              <span className="shrink-0 rounded-full bg-zinc-100 px-1.5 py-px text-[11px] tabular-nums text-zinc-500">{timeViewSections.mainTasks.length}</span>
                            </button>
                            {showFocusBtn && (
                              <HoverTooltip
                                content={focusMeta.isFocusedSolo ? L('恢复双区同屏', 'Show both sections') : L('仅看主会话任务', 'Focus Main Tasks')}
                                side="top"
                              >
                                <button
                                  type="button"
                                  data-testid="sidebar-section-mainTasks-focus"
                                  aria-label={focusMeta.isFocusedSolo ? L('恢复双区同屏', 'Show both sections') : L('仅看主会话任务', 'Focus Main Tasks')}
                                  aria-pressed={focusMeta.isFocusedSolo}
                                  onClick={() => focusSidebarSection('mainTasks')}
                                  className={`ui-press grid h-6 w-6 shrink-0 place-items-center rounded-md transition-colors ${focusMeta.isFocusedSolo ? 'bg-zinc-200/80 text-zinc-900' : 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700'}`}
                                >
                                  {focusMeta.isFocusedSolo ? <Minimize2 size={11}/> : <Maximize2 size={11}/>}
                                </button>
                              </HoverTooltip>
                            )}
                          </div>
                          {!collapsed && (
                            <VirtualScrollArea
                              ref={mainTasksListRef}
                              listId="desktop-mainTasks"
                              testId="sidebar-virtual-mainTasks"
                              items={mainTasksVirtualRows}
                              renderItem={renderDesktopFlatSessionRow}
                              defaultViewportHeight={240}
                              overscan={6}
                              forceMountKeys={timeForceMountKeys}
                              isItemFocusable={() => true}
                              onScrollActivity={dismissSidebarHover}
                              className="min-h-0 flex-1 pb-1 pr-0.5 pt-0.5"
                            />
                          )}
                        </section>
                      );
                    })()}
                  </div>
                    );
                  })()}

                  {/* 底部常驻「自动 / 机器会话」折叠条（#147 默认收起；展开时按比例弹性分配独立虚拟滚动区，绝不遮挡或裁切上两区）。 */}
                  {timePaneLayout.machineMode !== 'hidden' && (() => {
                    const collapsed = sectionCollapsed.machine;
                    const machineCapPx = Math.min(timePaneLayout.machineNaturalHeightPx, DESKTOP_MACHINE_MAX_HEIGHT_PX);
                    const machineClass = timePaneLayout.machineMode === 'fill'
                      ? 'mt-1 flex min-h-0 flex-1 flex-col overflow-hidden border-t border-zinc-200/70 pt-1'
                      : timePaneLayout.machineMode === 'bounded'
                        ? 'mt-1 flex min-h-0 flex-col overflow-hidden border-t border-zinc-200/70 pt-1'
                        : 'mt-1 flex shrink-0 flex-col overflow-hidden border-t border-zinc-200/70 pt-1';
                    const machineStyle = timePaneLayout.machineMode === 'bounded'
                      ? {
                          flexGrow: 28,
                          flexShrink: 1,
                          flexBasis: 0,
                          minHeight: `${Math.min(DESKTOP_MACHINE_MIN_HEIGHT_PX, machineCapPx)}px`,
                          maxHeight: `${machineCapPx}px`
                        }
                      : undefined;
                    return (
                      <section
                        data-testid="sidebar-section-machine"
                        data-pane-mode={timePaneLayout.machineMode}
                        style={machineStyle}
                        className={machineClass}
                      >
                        <button
                          type="button"
                          data-testid="sidebar-section-machine-toggle"
                          aria-expanded={!collapsed}
                          onClick={() => toggleSidebarSection('machine')}
                          className="flex h-7 w-full shrink-0 items-center gap-1.5 rounded-lg px-2 text-left text-[12px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100/70 hover:text-zinc-800"
                        >
                          <ChevronRight size={12} className={`shrink-0 text-zinc-400 transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${collapsed ? '' : 'rotate-90'}`}/>
                          <Bot size={12} className="shrink-0 text-zinc-400"/>
                          <span className="min-w-0 flex-1 truncate">{L('自动 / 机器会话', 'Automated')}</span>
                          {machineBusyCount > 0 && <span className="ui-status-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500"/>}
                          {collapsed && <SectionHeaderUnreadDot sessions={timeViewSections.machine} enabled={localNotifyPrefs.sidebarUnreadDot}/>}
                          <span className="shrink-0 rounded-full bg-zinc-100 px-1.5 py-px text-[11px] tabular-nums text-zinc-500">{timeViewSections.machine.length}</span>
                        </button>
                        {!collapsed && (
                          <VirtualScrollArea
                            ref={machineListRef}
                            listId="desktop-machine"
                            testId="sidebar-virtual-machine"
                            items={machineVirtualRows}
                            renderItem={renderDesktopFlatSessionRow}
                            defaultViewportHeight={180}
                            overscan={5}
                            forceMountKeys={timeForceMountKeys}
                            isItemFocusable={() => true}
                            onScrollActivity={dismissSidebarHover}
                            className="min-h-0 flex-1 pb-1 pr-0.5 pt-0.5"
                          />
                        )}
                      </section>
                    );
                  })()}
                </div>
              : <VirtualScrollArea
                  key="project"
                  ref={projectListRef}
                  listId="desktop-project"
                  testId="sidebar-virtual-project"
                  items={projectVirtualRows}
                  renderItem={renderDesktopProjectRow}
                  defaultViewportHeight={480}
                  overscan={8}
                  forceMountKeys={projectForceMountKeys}
                  isItemFocusable={row => row.kind !== 'workspace-empty'}
                  onScrollActivity={dismissSidebarHover}
                  className="ui-view-fade min-h-0 flex-1 pb-2 pr-0.5"
                />)
            : <div className="px-3 py-6 text-xs leading-5 text-zinc-500">
                {sidebarGroupingMode === 'project'
                  ? <div className="space-y-2">
                      <p>
                        {selectedRemoteNode
                          ? (selectedRemoteNodeOffline
                              ? L(`节点「${selectedRemoteNode.name}」当前离线，且暂无缓存会话工作区。`, `Node "${selectedRemoteNode.name}" is offline with no cached session workspaces.`)
                              : L(`节点「${selectedRemoteNode.name}」还没有导入项目。`, `No imported projects on "${selectedRemoteNode.name}" yet.`))
                          : L('还没有导入项目。', 'No imported projects yet.')}
                      </p>
                      {!selectedRemoteNodeOffline && (
                        <button type="button" onClick={() => openAppDialog('project-import')} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50"><FolderPlus size={12}/>{L('导入项目', 'Import Project')}</button>
                      )}
                    </div>
                  : L('当前分类暂无会话。', 'No sessions in this view.')}
              </div>}
      </div>
      {/* 底部极简入口：直达统一设置中心 + 飞书与协同直达 + 浅/暗一键切换 + 手机扫码 */}
      <SettingsMenu
        webDenied={Boolean(webDenied)}
        larkConfig={larkConfig.data}
        onOpenSettings={() => { setSidebarOpen(false); openAppDialog('settings'); }}
        onOpenLark={() => { setSidebarOpen(false); openAppDialog('lark'); }}
        onShare={() => { setSidebarOpen(false); openAppDialog('share'); }}
      />
      </div>
      {/* 收起态细条（仅桌面）：展开 + 快捷新建 + 精简设置与飞书/工具入口 */}
      <div data-testid="collapsed-sidebar-strip" className={`hidden h-full w-full flex-col items-center gap-1 py-3 ${sidebarCollapsed ? 'md:flex' : ''}`}>
        <HoverTooltip content={L('展开会话列表', 'Expand sidebar')} side="right"><button type="button" onClick={() => setSidebarCollapsed(false)} aria-label={L('展开会话列表', 'Expand sidebar')} className="ui-press grid h-8 w-8 place-items-center rounded-lg text-zinc-600 hover:bg-white hover:text-zinc-900"><PanelLeftOpen size={16}/></button></HoverTooltip>
        <HoverTooltip content={L('新建对话', 'New Chat')} side="right"><button type="button" onClick={startNewConversation} aria-label={L('新建对话', 'New Chat')} className="ui-press grid h-8 w-8 place-items-center rounded-lg text-zinc-600 hover:bg-white hover:text-zinc-900"><Plus size={16}/></button></HoverTooltip>
        <HoverTooltip content={L('任务看板（⌘⇧B）', 'Task Board (⌘⇧B)')} side="right"><button type="button" onClick={() => openBoard()} aria-label={L('任务看板', 'Task Board')} aria-current={boardRoute.active ? 'page' : undefined} className={`ui-press grid h-8 w-8 place-items-center rounded-lg transition-colors ${boardRoute.active ? 'bg-zinc-900 text-white' : 'text-zinc-600 hover:bg-white hover:text-zinc-900'}`}><Columns3 size={16}/></button></HoverTooltip>
        <HoverTooltip content={L('搜索会话（⌘K）', 'Search Sessions (⌘K)')} side="right"><button type="button" onClick={openSearch} aria-label={L('搜索会话', 'Search Sessions')} className="ui-press grid h-8 w-8 place-items-center rounded-lg text-zinc-600 hover:bg-white hover:text-zinc-900"><Search size={16}/></button></HoverTooltip>
        <CompanionStripButton/>

        <span className="mt-auto flex flex-col items-center gap-1">
          <HoverTooltip content={t('settings.center.footer.usageTooltip')} side="right"><button type="button" onClick={() => openAppDialog('usage')} aria-label={t('settings.center.footer.usage')} className="ui-press grid h-8 w-8 place-items-center rounded-lg text-zinc-500 hover:bg-white hover:text-zinc-900"><BarChart3 size={15}/></button></HoverTooltip>
          <HoverTooltip content={archivedSessions.length > 0 ? t('settings.center.footer.archivedTooltip', { count: archivedSessions.length }) : L('归档会话（查看或恢复历史对话）', 'Archived Sessions (Browse or restore archived chats)')} side="right"><button type="button" onClick={() => openAppDialog('archived')} aria-label={L('归档会话', 'Archived Sessions')} className="ui-press grid h-8 w-8 place-items-center rounded-lg text-zinc-500 hover:bg-white hover:text-zinc-900"><Archive size={15}/></button></HoverTooltip>
          <KeepAwakeMenuButton enabled={!webDenied} compact side="right" testId="collapsed-keep-awake-trigger"/>
          <LarkQuickTriggerButton compact side="right" larkConfig={larkConfig.data} onClick={() => openAppDialog('lark')} testId="collapsed-lark-trigger"/>
          <QuickThemeToggleButton compact side="right"/>
          <HoverTooltip content={t('settings.menu.tooltipDefault')} side="right"><button type="button" data-testid="collapsed-settings-trigger" aria-haspopup="dialog" onClick={() => openAppDialog('settings')} aria-label={L('打开设置中心', 'Open Settings Center')} className="ui-press grid h-8 w-8 place-items-center rounded-lg text-zinc-500 hover:bg-white hover:text-zinc-900"><Settings size={15}/></button></HoverTooltip>
          {pwa.visible && pwa.canPrompt && <HoverTooltip content={pwa.installing ? L('等待确认安装…', 'Waiting for install confirmation…') : L('安装为桌面应用（独立窗口运行 PWA）', 'Install as Desktop App (Standalone PWA window)')} side="right"><button type="button" disabled={pwa.installing} onClick={() => void triggerPwaInstall()} aria-label={L('安装为桌面应用', 'Install as Desktop App')} className="ui-press grid h-8 w-8 place-items-center rounded-lg text-zinc-500 hover:bg-white hover:text-zinc-900 disabled:opacity-50"><MonitorDown size={15}/></button></HoverTooltip>}
          <HoverTooltip content={t('settings.menu.shareTooltip')} side="right"><button type="button" onClick={() => openAppDialog('share')} aria-label={t('settings.menu.shareAria')} className="ui-press grid h-8 w-8 place-items-center rounded-lg text-zinc-500 hover:bg-white hover:text-zinc-900"><Smartphone size={15}/></button></HoverTooltip>
        </span>
      </div>
    </aside>
    <main ref={mainRef} className="relative flex min-w-0 flex-1 overflow-hidden bg-canvas">
      {boardRoute.active ? <>
        <div key={`view-board:${boardView}`} className="ui-view-enter flex min-w-0 flex-1">
          <SectionErrorBoundary
            scope={boardView === 'workstreams' ? 'workstreams' : 'board'}
            resetKey={`${boardView}:${boardRoute.boardId ?? ''}`}
          >
            <Suspense fallback={<div className="grid h-full w-full place-items-center text-[12px] text-zinc-400">{L('正在加载看板工作台…', 'Loading board workspace…')}</div>}>
            {boardView === 'workstreams' ? (
              <WorkstreamsView
                onOpenSidebar={() => setSidebarOpen(true)}
                onAskMain={mention => { useHubStore.getState().requestMention(mention); openMain(); }}
                onOpenInbox={cardKey => {
                  useHubStore.getState().requestInboxFocus(cardKey);
                  if (mainSessionId) openMain();
                  else if (primarySession) selectSession(primarySession.id);
                  else if (ordinarySortedSessions[0]) selectSession(ordinarySortedSessions[0].id);
                }}
                onOpenSession={selectSession}
                onOpenStewardInPane={openStewardInPane}
              />
            ) : <BoardWorkspace
              viewSwitcher={<BoardViewTabs/>}
              routeBoardId={boardRoute.boardId}
              agents={agents.data ?? []}
              sessions={ordinarySortedSessions}
              tasks={assistantState.data?.tasks ?? []}
              draggingSidebarSessionId={dragItem?.sessionId}
              onClearSidebarDrag={() => { setDragItem(undefined); setDragOverItem(undefined); }}
              onBoardRouteChange={boardId => setBoardRoute(cur => {
                if (cur.active && cur.boardId === boardId) return cur;
                historyActionRef.current = cur.boardId ? 'push' : 'replace';
                return { active: true, boardId };
              })}
              onOpenFullSession={selectSession}
              onOpenSidebar={() => setSidebarOpen(true)}
            />}
            </Suspense>
          </SectionErrorBoundary>
        </div>
        {boardStewardPaneSessionId && (() => {
          const stewardSession = sortedSessionsById.get(boardStewardPaneSessionId);
          const stewardTab: PaneTab = {
            id: `steward-pane:${boardStewardPaneSessionId}`,
            kind: 'session',
            sessionId: boardStewardPaneSessionId,
            title: stewardSession
              ? sessionLabel(stewardSession, agentNameById.get(stewardSession.agentId))
              : L('看板管家', 'Board steward')
          };
          return (
            <PaneHost
              tabs={[stewardTab]}
              mountedTabs={[stewardTab]}
              activeTabId={stewardTab.id}
              visible
              containerWidth={mainWidth}
              shortcuts={shortcuts}
              acceptsDrop={false}
              onDropSession={() => undefined}
              onActivate={() => undefined}
              onClose={() => setBoardStewardPaneSessionId(undefined)}
              onAdd={() => undefined}
              onPick={() => undefined}
              onHide={() => setBoardStewardPaneSessionId(undefined)}
            >
              {{
                [stewardTab.id]: stewardSession
                  ? (
                    <SectionErrorBoundary scope="steward-pane" resetKey={stewardTab.id} onClose={() => setBoardStewardPaneSessionId(undefined)}>
                      <SessionPane key={stewardTab.id} session={stewardSession} agent={findAgentForSession(stewardSession)} pane="secondary" onOpenSidebar={handleOpenSidebar} onOpenRawLog={openRawLog} btwEnabled={sideChatConfig.btwEnabled} btwTriggerPrefix={sideChatConfig.triggerPrefix} askUserQuestionXmlEnabled={askUserQuestionXmlEnabled} outputPluginItems={outputPluginsCatalog.plugins} outputPluginsGlobalConfig={outputPluginsCatalog.globalConfig} outputPluginRegistry={outputPluginsCatalog.registry} onSideChat={handleSessionSideChat}/>
                    </SectionErrorBoundary>
                  )
                  : <div className="grid h-full place-items-center text-[12px] text-zinc-400">{sessions.isFetching ? L('正在加载管家会话…', 'Loading steward session…') : L('会话已不存在。', 'Session no longer exists.')}</div>
              }}
            </PaneHost>
          );
        })()}
      </> : activeProjectBoard ? (
        <div key={`view-project-summary-${activeProjectBoard.key}`} className="ui-view-enter flex min-w-0 flex-1">
          <Suspense fallback={<div className="grid h-full w-full place-items-center text-[12px] text-zinc-400">{L('正在加载项目看板…', 'Loading project board…')}</div>}>
          <ProjectSummaryBoard
            cwd={activeProjectBoard.cwd}
            nodeId={activeProjectBoard.nodeId}
            nodeName={activeBoardNode?.name ?? activeProjectBoard.nodeName}
            nodeOffline={activeBoardNodeOffline}
            agents={activeBoardAgents}
            sessions={activeProjectBoardSessions}
            onOpenSession={sessionId => {
              if (isRemoteNodeId(activeProjectBoard.nodeId)) {
                registerSessionNode(sessionId, {
                  nodeId: activeProjectBoard.nodeId,
                  nodeName: activeBoardNode?.name ?? activeProjectBoard.nodeName ?? activeProjectBoard.nodeId,
                  nodeStatus: activeBoardNode?.status ?? 'online',
                  stale: activeBoardNodeOffline
                });
              }
              selectSession(sessionId);
            }}
            onCreateSession={({ agentId, cwd, nodeId }) => {
              const targetNodeId = nodeId ?? activeProjectBoard.nodeId;
              const targetNodeName = isRemoteNodeId(targetNodeId)
                ? (activeBoardNode?.name ?? activeProjectBoard.nodeName ?? targetNodeId)
                : undefined;
              setActiveProjectBoard(undefined);
              quickCreate.mutate({
                agentId,
                cwd,
                ...(isRemoteNodeId(targetNodeId) ? { nodeId: targetNodeId, nodeName: targetNodeName } : {})
              });
            }}
            onOpenSidebar={() => setSidebarOpen(true)}
            onOpenLlmSettings={!isRemoteNodeId(activeProjectBoard.nodeId) ? () => openAppDialog('settings') : undefined}
          />
          </Suspense>
        </div>
      ) : primarySession ? <>
        {/* 宽主区（>=860px）下并排分栏并动态封顶副屏宽度；窄屏/立屏下副屏在 main 内自动切换为右侧叠加抽屉，主会话保持完整宽度不被挤碎。 */}
        <div className="flex min-w-0 flex-1 overflow-hidden">
          <SectionErrorBoundary scope="session-pane" resetKey={`primary:${primarySession.id}`}>
            <SessionPane key={`primary:${primarySession.id}`} session={primarySession} agent={findAgentForSession(primarySession)} pane="primary" onOpenSidebar={handleOpenSidebar} paneOpen={paneOpen} onTogglePane={handleTogglePane} onOpenTerminal={openTerminalPane} onOpenRawLog={openRawLog} liveTerminalActive={primaryLiveTerminalActive} btwEnabled={sideChatConfig.btwEnabled} btwTriggerPrefix={sideChatConfig.triggerPrefix} askUserQuestionXmlEnabled={askUserQuestionXmlEnabled} outputPluginItems={outputPluginsCatalog.plugins} outputPluginsGlobalConfig={outputPluginsCatalog.globalConfig} outputPluginRegistry={outputPluginsCatalog.registry} onSideChat={handleSessionSideChat}/>
          </SectionErrorBoundary>
        </div>
        {(paneOpen || mountedTabs.length > 0) && <PaneHost tabs={tabs} mountedTabs={mountedTabs} activeTabId={activeTabId} attentionTab={tabAttention} onClearAttention={clearTabAttention} visible={paneOpen} containerWidth={mainWidth} shortcuts={shortcuts} acceptsDrop={Boolean(dragItem?.sessionId)} onDropSession={() => { const dropped = dragItem?.sessionId; setDragItem(undefined); setDragOverItem(undefined); if (dropped) openSessionInPane(dropped); }} onActivate={activateTab} onClose={closeTab} onAdd={anchor => setPaneMenuAnchor(anchor)} onPick={openPaneKind} onHide={() => { setPaneMenuAnchor(undefined); togglePane(); }}>
          {Object.fromEntries(mountedTabs.map(tab => [tab.id,
            // 终端与文件锚定主会话；会话类标签用自己的 sessionId。三者都是廉价组件
            // （终端/文件只读会话的 cwd，不启进程），所以可以全部常驻挂载。
            tab.kind === 'terminal' ? (() => {
              const target = (tab.anchorSessionId ? sortedSessionsById.get(tab.anchorSessionId) : undefined) ?? primarySession;
              return (
                <SectionErrorBoundary key={tab.id} scope="pane-terminal" resetKey={`${tab.id}:${target.id}`} onClose={() => closeTab(tab.id)}>
                  <Suspense fallback={<div className="grid h-full place-items-center text-[12px] text-zinc-400">{L('正在加载终端…', 'Loading terminal…')}</div>}>
                    <TerminalPanel sessionId={target.id} nodeId={target.nodeId} nodeName={target.nodeName} sshHost={target.sshHost} engine={target.engine} herdrPaneId={target.engineMeta?.paneId} active={paneOpen && tab.id === activeTabId} focusNonce={tab.terminalFocusNonce ?? 0}/>
                  </Suspense>
                </SectionErrorBoundary>
              );
            })()
            : tab.kind === 'files' ? (() => {
              const target = (tab.anchorSessionId ? sortedSessionsById.get(tab.anchorSessionId) : undefined) ?? primarySession;
              return (
                <SectionErrorBoundary key={tab.id} scope="pane-files" resetKey={`${tab.id}:${tab.filePath ?? ''}`} onClose={handleTogglePane}>
                  <Suspense fallback={<div className="grid h-full place-items-center text-[12px] text-zinc-400">{L('正在加载文件浏览器…', 'Loading file explorer…')}</div>}>
                    <FileExplorerPanel sessionId={tab.anchorSessionId ?? primarySession.id} cwd={target.cwd} initialPath={tab.filePath} targetLine={tab.fileLine} targetEndLine={tab.fileEndLine} previewNonce={tab.filePreviewNonce} active={paneOpen && tab.id === activeTabId} onClose={handleTogglePane} disabledReason={target.sshHost ? L(`SSH 远端会话（${target.sshHost}）暂不支持文件浏览；终端面板可以直接连到远端。`, `File explorer is not yet supported for SSH remote sessions (${target.sshHost}); use the Terminal panel to connect directly.`) : undefined}/>
                  </Suspense>
                </SectionErrorBoundary>
              );
            })()
            : tab.kind === 'paper' ? (() => {
              const target = (tab.anchorSessionId ? sortedSessionsById.get(tab.anchorSessionId) : undefined) ?? primarySession;
              return (
                <SectionErrorBoundary
                  key={tab.id}
                  scope="pane-paper"
                  resetKey={`${tab.id}:${tab.paperNonce ?? 0}:${tab.paperPath ?? ''}:${tab.paperId ?? ''}`}
                  title={L('阅读模式加载失败', 'Failed to load Reading Mode')}
                  closeLabel={L('关闭阅读器', 'Close reader')}
                  onClose={handleTogglePane}
                >
                  <Suspense fallback={<div className="grid h-full place-items-center text-[12px] text-zinc-400">{L('正在加载阅读模式…', 'Loading Reading Mode…')}</div>}>
                    <PaperReaderPanel
                      tabId={tab.id}
                      sessionId={tab.anchorSessionId ?? primarySession.id}
                      chatSessionId={primarySession.id}
                      initialPath={tab.paperPath}
                      initialPaperId={tab.paperId}
                      initialTitle={tab.paperTitle}
                      targetPage={tab.paperPage}
                      targetAnchorText={tab.paperAnchorText}
                      openNonce={tab.paperNonce}
                      autoResume={tab.paperAutoResume !== false}
                      onClose={handleTogglePane}
                      disabledReason={target.sshHost ? L(`SSH 远端会话（${target.sshHost}）暂不支持本机阅读模式。`, `Reading Mode is not yet supported for SSH remote sessions (${target.sshHost}).`) : undefined}
                    />
                  </Suspense>
                </SectionErrorBoundary>
              );
            })()
            : tab.kind === 'raw' ? (
              <SectionErrorBoundary key={tab.id} scope="pane-raw" resetKey={`${tab.id}:${tab.anchorSessionId ?? primarySession.id}`} onClose={() => closeTab(tab.id)}>
                <Suspense fallback={<div className="grid h-full place-items-center text-[12px] text-zinc-400">{L('正在加载原始日志…', 'Loading raw logs…')}</div>}>
                  <RawLogPanel sessionId={tab.anchorSessionId ?? primarySession.id} active={paneOpen && tab.id === activeTabId}/>
                </Suspense>
              </SectionErrorBoundary>
            )
            : (() => {
                const session = tab.sessionId ? sortedSessionsById.get(tab.sessionId) : undefined;
                if (session) {
                  return (
                    <SectionErrorBoundary key={tab.id} scope="pane-session" resetKey={`${tab.id}:${session.id}`} onClose={() => closeTab(tab.id)}>
                      <SessionPane session={session} agent={findAgentForSession(session)} pane="secondary" onOpenSidebar={handleOpenSidebar} onOpenRawLog={openRawLog} btwEnabled={sideChatConfig.btwEnabled} btwTriggerPrefix={sideChatConfig.triggerPrefix} askUserQuestionXmlEnabled={askUserQuestionXmlEnabled} outputPluginItems={outputPluginsCatalog.plugins} outputPluginsGlobalConfig={outputPluginsCatalog.globalConfig} outputPluginRegistry={outputPluginsCatalog.registry} onSideChat={handleSessionSideChat}/>
                    </SectionErrorBoundary>
                  );
                }
                const loadingSession = sessions.isPending || sessions.isFetching || (hasRemote && (nodesSessions.isPending || nodesSessions.isFetching));
                return <div className="grid h-full place-items-center text-[12px] text-zinc-400">{loadingSession ? L('正在加载会话…', 'Loading session…') : L('会话已不存在。', 'Session no longer exists.')}</div>;
              })()
          ]))}
        </PaneHost>}
        {/* 副屏整个收起时它带着 hidden、收不到 dragover，所以拖拽期间单独在右缘补一个落点。
            只在拖拽进行中出现，不提前改 paneOpen，避免拖到一半放弃却把副屏留开。 */}
        {dragItem?.sessionId && !paneOpen && <div onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); const dropped = dragItem?.sessionId; setDragItem(undefined); setDragOverItem(undefined); if (dropped) openSessionInPane(dropped); }} className="fixed inset-y-0 right-0 z-40 flex w-20 items-center justify-center border-l-2 border-dashed border-zinc-400 bg-zinc-900/5">
          <span className="text-[12px] font-medium text-zinc-600 [writing-mode:vertical-rl]">{L('放到这里，在副屏打开', 'Drop here to open in side pane')}</span>
        </div>}
      </> : mainRouteResolving ? (
        <div data-testid="route-loading-shell" className="ui-page relative flex flex-1 flex-col bg-canvas">
          <div className="flex h-14 shrink-0 items-center gap-2 border-b border-zinc-200 px-3 sm:px-4">
            <span className="md:hidden"><IconButton label={L('打开会话列表', 'Open sidebar')} onClick={() => setSidebarOpen(true)}><Menu size={17}/></IconButton></span>
            <div className="h-7 w-7 ui-skeleton rounded-full bg-zinc-200/70"/>
            <div className="space-y-1.5">
              <div className="h-3.5 w-28 ui-skeleton rounded bg-zinc-200/70"/>
              <div className="h-2.5 w-40 ui-skeleton rounded bg-zinc-200/50"/>
            </div>
          </div>
          <div className="mx-auto flex w-full max-w-[760px] flex-1 flex-col justify-center gap-4 px-4 py-8 sm:px-6">
            <div className="h-4 w-3/4 ui-skeleton rounded bg-zinc-200/60"/>
            <div className="h-4 w-1/2 ui-skeleton rounded bg-zinc-200/50"/>
            <div className="h-24 w-full ui-skeleton rounded-xl bg-zinc-100/80"/>
          </div>
        </div>
      ) : <div className="ui-page relative flex flex-1 justify-center overflow-y-auto px-4 pt-[calc(3.25rem+env(safe-area-inset-top))] pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-8 md:py-6"><span className="absolute left-[max(0.75rem,env(safe-area-inset-left))] top-[max(0.75rem,env(safe-area-inset-top))] z-10 md:hidden"><IconButton label={L('打开会话列表', 'Open sidebar')} onClick={() => setSidebarOpen(true)}><Menu size={17}/></IconButton></span><HomeStage editorRef={draftTextareaRef} agents={agents.data ?? []} sessions={ordinarySortedSessions} nodes={hasRemote ? allNodes : undefined} defaultNodeId={hasRemote && nodeFilter !== 'all' ? nodeFilter : undefined} askUserQuestionXmlEnabled={askUserQuestionXmlEnabled} outputPluginItems={outputPluginsCatalog.plugins} outputPluginsGlobalConfig={outputPluginsCatalog.globalConfig} onCreated={session => selectSession(session.id)}/></div>}
    </main>
    <ExitGate open={Boolean(paneMenuAnchor)} ms={150}>{paneMenuAnchor && <PaneTypeMenu anchor={paneMenuAnchor} shortcuts={shortcuts} tabs={tabs} activeTabId={activeTabId} paneOpen={paneOpen} primarySessionId={primarySessionId} onPick={openPaneKind} onClose={() => setPaneMenuAnchor(undefined)}/>}</ExitGate>
    {sessionMenu && (() => {
      const session = sortedSessionsById.get(sessionMenu.sessionId);
      if (!session) return null;
      const adoptState = resolveSessionAdoptState({
        session,
        mainSessionId,
        ancestorSessionIds: assistantState.data?.lifecycle?.ancestorSessionIds,
        companionName: assistantState.data?.companion?.name,
        task: taskBySessionId.get(session.id)
      });
      return <SessionContextMenu
        session={session}
        agentName={agents.data?.find(agent => agent.id === session.agentId)?.name}
        point={sessionMenu.point}
        origin={window.location.origin}
        anchor={sessionMenu.anchor}
        adoptState={{
          canAdopt: adoptState.canAdopt,
          canRelease: adoptState.canRelease,
          companionName: adoptState.companionName,
          ...(adoptState.task ? { taskId: adoptState.task.id } : {})
        }}
        onClose={() => setSessionMenu(undefined)}
        onRename={() => { setSessionMenu(undefined); setRenameRequest(current => ({ sessionId: session.id, nonce: (current?.nonce ?? 0) + 1 })); }}
        onArchive={() => { setSessionMenu(undefined); quickArchiveController.open(session.id); }}
        onTogglePin={() => { setSessionMenu(undefined); toggleSessionPin.mutate({ id: session.id, pinned: !session.pinnedAt }); }}
        onAdopt={() => { setSessionMenu(undefined); openAppDialog('adopt-session', { sessionId: session.id }); }}
        onViewNote={() => { setSessionMenu(undefined); if (adoptState.task) useCompanionStore.getState().openDrawer({ highlight: adoptState.task.id }); }}
        onRelease={() => { setSessionMenu(undefined); setReleaseTarget({ sessionId: session.id }); }}
        onExportTrace={() => { setSessionMenu(undefined); openAppDialog('export-trace', { sessionId: session.id }); }}
        onNotice={text => copyToast.show(text, 'success')}
      />;
    })()}
    {(() => {
      if (!projectMenu) return null;
      const project = orderedProjectGroups.find(item => item.key === projectMenu.key);
      if (!project) return null;
      const isRemoteProject = isRemoteNodeId(project.nodeId);
      const projectOffline = Boolean(
        isRemoteProject && (project.nodeOffline || isNodeOffline(project.nodeId, allNodes))
      );
      const displayNodeName = isRemoteProject
        ? (allNodes?.find(node => node.id === project.nodeId)?.name ?? project.nodeName ?? project.nodeId)
        : undefined;
      const activeInProject = sortedSessions.filter(
        session => !session.archivedAt && session.cwd === project.cwd && matchesProjectNode(session, project.nodeId)
      );
      return <ProjectContextMenu
        project={{
          cwd: project.cwd,
          label: project.label,
          ...(isRemoteProject ? { nodeId: project.nodeId, nodeName: displayNodeName } : {}),
          ...(projectOffline ? { offline: true } : {}),
          pinnedAt: project.pinnedAt ?? null,
          activeSessionCount: activeInProject.length,
          ...(project.missing ? { missing: true } : {})
        }}
        point={projectMenu.point}
        anchor={projectMenu.anchor}
        openers={systemOpeners.data}
        canOpenLocally={canQueryLocalOpeners && !isRemoteProject}
        onRefreshOpeners={() => { void qc.invalidateQueries({ queryKey: SYSTEM_OPENERS_QUERY_KEY }); }}
        onClose={() => setProjectMenu(undefined)}
        onNewSession={() => {
          const rect = projectMenu.anchor.getBoundingClientRect();
          setProjectMenu(undefined);
          if (projectOffline) return;
          setAgentPicker({
            key: project.key,
            cwd: project.cwd,
            ...(isRemoteProject ? { nodeId: project.nodeId, nodeName: displayNodeName } : {}),
            top: rect.bottom + 4,
            left: Math.min(rect.left, window.innerWidth - 232)
          });
        }}
        onTogglePin={() => {
          setProjectMenu(undefined);
          if (projectOffline) return;
          toggleProjectPin.mutate({ cwd: project.cwd, pinned: !project.pinnedAt, nodeId: project.nodeId });
        }}
        onRemove={() => {
          setProjectMenu(undefined);
          if (projectOffline) return;
          setRemoveProjectTarget({
            key: project.key,
            cwd: project.cwd,
            label: project.label,
            ...(isRemoteProject ? { nodeId: project.nodeId, nodeName: displayNodeName } : {})
          });
        }}
        onNotice={(text, tone) => copyToast.show(text, tone ?? 'success')}
      />;
    })()}
    {copyToast.toast}
    {paneFeedbackToast.toast}
    {groupToolsToast.toast}
    {actionError && <div className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-[12px] text-red-700 shadow-[0_12px_32px_rgba(24,24,27,.12)]"><button type="button" onClick={() => setActionError(undefined)} className="mr-2 font-medium underline">{t('common.close')}</button>{actionError}</div>}
    {sharedDialogs}
    {(() => {
      const liveActive = removeProjectTarget
        ? sortedSessions.filter(
            session => !session.archivedAt
              && session.cwd === removeProjectTarget.cwd
              && matchesProjectNode(session, removeProjectTarget.nodeId)
          )
        : [];
      const liveBusyCount = liveActive.filter(session => busyStates.has(session.state)).length;
      const liveHasMain = Boolean(
        !isRemoteNodeId(removeProjectTarget?.nodeId)
        && mainSessionId
        && liveActive.some(session => session.id === mainSessionId)
      );
      const liveBoundSchedules = liveActive.length
        ? countBoundActiveSchedules(projectRemoveSchedules.data, liveActive.map(session => session.id))
        : 0;
      const copy = removeProjectTarget
        ? projectRemoveConfirmCopy({
            cwd: removeProjectTarget.cwd,
            label: removeProjectTarget.label,
            ...(removeProjectTarget.nodeName ? { nodeName: removeProjectTarget.nodeName } : {}),
            activeSessionCount: liveActive.length,
            busyCount: liveBusyCount,
            hasMainSession: liveHasMain,
            boundScheduleCount: liveBoundSchedules
          }, locale)
        : undefined;
      return <ConfirmDialog
        open={Boolean(removeProjectTarget)}
        tone="warning"
        title={copy?.title ?? ''}
        description={copy?.description ?? ''}
        confirmLabel={copy?.confirmLabel ?? L('确认移除', 'Remove')}
        busy={removeProject.isPending}
        error={removeProjectTarget?.error}
        onCancel={() => { if (!removeProject.isPending) setRemoveProjectTarget(undefined); }}
        onConfirm={() => {
          if (!removeProjectTarget || removeProject.isPending) return;
          setRemoveProjectTarget(current => current ? { ...current, error: undefined } : current);
          removeProject.mutate({
            cwd: removeProjectTarget.cwd,
            archiveSessions: liveActive.length > 0,
            nodeId: removeProjectTarget.nodeId,
            workspaceKey: removeProjectTarget.key
          });
        }}
      />;
    })()}
    <ExitGate open={Boolean(agentPicker)} ms={150}>{agentPicker && <AgentPickerMenu cwd={agentPicker.cwd} nodeId={agentPicker.nodeId} nodeName={agentPicker.nodeName} top={agentPicker.top} left={agentPicker.left} localAgents={agents.data ?? []} fallbackRemoteAgents={resolveFallbackAgentsForNode(agentPicker.nodeId)} creatingPair={creatingPair} onSelect={agentId => quickCreate.mutate({ agentId, cwd: agentPicker.cwd, ...(agentPicker.nodeId ? { nodeId: agentPicker.nodeId, nodeName: agentPicker.nodeName } : {}) })} onClose={() => setAgentPicker(null)}/>}</ExitGate>
    <SidebarSessionHoverOverlay resolveMeta={resolveHoverMeta}/>
    <CompanionLayer view={companionView}/>
  </div></CompanionNavProvider></ContextMenuProvider></TooltipProvider>;
}
