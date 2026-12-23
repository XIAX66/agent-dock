import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { Check, ChevronLeft, ChevronRight, MessageSquarePlus } from 'lucide-react';
import {
  GLOBAL_DECISION_INBOX_SESSION_ID,
  isStewardProposalCard,
  isStewardSession,
  type DecisionInboxCard,
  type OutputPluginCatalogItem,
  type OutputPluginRegistry,
  type OutputPluginsGlobalConfig,
  type StewardApplyProposalInput,
  type WorkstreamView
} from '@agent-dock/agent-dock-shared';
import type { Agent, LarkBotConfig, NodeDescriptor, NodeSelfIdentity, Session } from '../api';
import type { SidebarListSectionKey, SidebarSectionCollapseState } from '../session-list-sections';
import type { ComposerEditorHandle } from '../ComposerEditor';
import { SessionPane } from '../SessionPane';
import { TerminalPanel } from '../TerminalPanel';
import { FileExplorerPanel } from '../FileExplorerPanel';
import { RawLogPanel } from '../RawLogPanel';
import { HomeStage } from '../companion/HomeStage';
import { AgentIcon } from '../AgentIcon';
import { useBi, useLocale } from '../i18n';
import { useVisualViewportShell } from '../useVisualViewportShell';
import { blurActiveEditableElement } from '../mobile-ui';
import { useWorkstreams } from '../copilot-hub/useWorkstreams';
import { useHubStore } from '../copilot-hub/hub-store';
import { countWorkstreams, mentionFromWorkstream } from '../copilot-hub/workstream-model';
import { formatPartialFailureToast, useDecisionInbox } from '../decision-inbox/useDecisionInbox';
import { cardKey, findTimelineCard, isDraftComplete } from '../decision-inbox/inbox-model';
import { sessionLabel } from '../session-groups';
import { busyStates, sessionStateLabel } from '../session-states';
import { MobileKittenIcon, MobileTabBar, type MobileRootTab } from './MobileTabBar';
import { MobileDecisionsPage, type RecentMobileDecision } from './MobileDecisionsPage';
import { MobileWorkPage } from './MobileWorkPage';
import { MobileWorkstreamDetailPage } from './MobileWorkstreamDetailPage';
import { MobileStewardPage } from './MobileStewardPage';
import { MobileSessionsPage } from './MobileSessionsPage';
import { MobileSettingsPage } from './MobileSettingsPage';
import { MobileNodesPage } from './MobileNodesPage';
import { MobileLongPressMenu, type MobileLongPressPayload } from './MobileLongPressMenu';
import { isRemoteNodeId } from '../nodes/node-routing';
import { summarizeNodeConnections } from '../nodes/node-onboarding';
import { MobileTableViewer } from './MobileTableViewer';
import { MobileToast, type MobileToastState } from './MobileToast';
import { SheetHost } from './SheetHost';
import { useMobileSheetStore } from './sheet-store';
import { closeAllSwipeRows } from './SwipeRow';
import { useKeyboardState } from './useKeyboardState';
import { useMobileCoverStore } from './shell-mode';
import { SectionErrorBoundary } from '../error-boundary';
import './mobile-shell.css';

export type MobilePushEntry =
  | { kind: 'workstream-detail'; workstreamId: string }
  | { kind: 'steward'; openTrace?: boolean }
  | { kind: 'settings' }
  | { kind: 'nodes' }
  | { kind: 'terminal'; sessionId: string }
  | { kind: 'files'; sessionId: string }
  | { kind: 'raw'; sessionId: string };

export interface PhoneShellProps {
  activeTab: MobileRootTab;
  onSelectTab(tab: MobileRootTab): void;
  sessions: Session[];
  agents: Agent[];
  findAgentForSession(session: Pick<Session, 'agentId' | 'nodeId'>): Agent | undefined;
  primarySession?: Session;
  mainSession?: Session;
  mainSessionId?: string;
  ancestorSessionIds?: readonly string[];
  mainTaskSessionIds?: ReadonlySet<string>;
  larkBots?: readonly LarkBotConfig[];
  sectionCollapsed?: SidebarSectionCollapseState;
  onToggleSection?(key: SidebarListSectionKey): void;
  companionName: string;
  mainRouteResolving: boolean;
  sidebarGroupingMode: 'time' | 'project';
  onSidebarGroupingChange(mode: 'time' | 'project'): void;
  onSelectSession(sessionId: string): void;
  onOpenMain(sessionId?: string): void;
  onNewChat(): void;
  onTogglePin(session: Session): void;
  onArchiveSession(session: Session): void;
  onRenameSession(session: Session, nextTitle: string): void;
  onAdoptSession(session: Session): void;
  onExportTrace(session: Session): void;
  archivedCount: number;
  larkConnected: boolean;
  askUserQuestionXmlEnabled: boolean;
  btwEnabled: boolean;
  btwTriggerPrefix: string;
  outputPluginItems: OutputPluginCatalogItem[];
  outputPluginsGlobalConfig?: OutputPluginsGlobalConfig;
  outputPluginRegistry: OutputPluginRegistry;
  outputPluginsEnabledCount: number;
  onSideChat(source: Session, options?: { initialPrompt?: string; fromBtw?: boolean }): Promise<void> | void;
  draftTextareaRef: RefObject<ComposerEditorHandle | null>;
  nodes?: NodeDescriptor[];
  nodesSelf?: NodeSelfIdentity;
  nodeFilter?: string;
  onNodeFilterChange?(next: string): void;
  defaultNodeId?: string;
  onCreatedSession(session: Session): void;
  dialogsSlot: ReactNode;
}

const EDGE_BACK_ZONE_PX = 24;
const EDGE_BACK_TRIGGER_PX = 64;

/**
 * Dedicated Mobile Phone Shell (`< 768px`, lazy-loaded in its own Vite chunk):
 * - Root 4-Tab navigation (`对话 / 事项 / 待拍板 / 会话`) + auto-hide on soft keyboard / Push pages.
 * - Strict Layering Invariant: Root -> Push Stack -> at most 1 Singleton Sheet (`z-[70]`) -> LongPress (`z-[80]`) / Cover (`z-[85]`) -> Toast (`z-[90]`).
 * - Zero desktop-only heavy components mounted (`PaneHost`, `CompanionEdge`, `KittenBoardDock`, `BlockQuoteHover`, `TurnNavRail`).
 */
export default memo(function PhoneShell(props: PhoneShellProps) {
  const {
    activeTab,
    onSelectTab,
    sessions,
    agents,
    findAgentForSession,
    primarySession,
    mainSession,
    mainSessionId,
    ancestorSessionIds,
    mainTaskSessionIds,
    larkBots,
    sectionCollapsed,
    onToggleSection,
    companionName,
    mainRouteResolving,
    sidebarGroupingMode,
    onSidebarGroupingChange,
    onSelectSession,
    onOpenMain,
    onNewChat,
    onTogglePin,
    onArchiveSession,
    onRenameSession,
    onAdoptSession,
    onExportTrace,
    archivedCount,
    larkConnected,
    askUserQuestionXmlEnabled,
    btwEnabled,
    btwTriggerPrefix,
    outputPluginItems,
    outputPluginsGlobalConfig,
    outputPluginRegistry,
    outputPluginsEnabledCount,
    onSideChat,
    draftTextareaRef,
    nodes,
    nodesSelf,
    nodeFilter = 'all',
    onNodeFilterChange,
    defaultNodeId,
    onCreatedSession,
    dialogsSlot
  } = props;

  const L = useBi();
  const locale = useLocale();
  const sheetDepth = useMobileSheetStore(state => state.stack.length);
  const [pushStack, setPushStack] = useState<MobilePushEntry[]>([]);
  const navigationKey = `${activeTab}:${pushStack.length}:${primarySession?.id ?? ''}:${sheetDepth}`;
  const shellRef = useVisualViewportShell<HTMLDivElement>({ resetKey: navigationKey });
  const { keyboardOpen } = useKeyboardState(true, { navigationKey });

  const [longPressPayload, setLongPressPayload] = useState<MobileLongPressPayload | null>(null);
  const [toast, setToast] = useState<MobileToastState | null>(null);
  const [recentAnswered, setRecentAnswered] = useState<RecentMobileDecision[]>([]);
  const [scrollBottomNonce, setScrollBottomNonce] = useState(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const edgeSwipeRef = useRef<{ pointerId: number; x0: number; y0: number } | null>(null);

  const showToast = useCallback((
    text: string,
    undoOrOptions?: (() => void) | { undo?: () => void; tone?: 'info' | 'error'; durationMs?: number }
  ) => {
    const opts = typeof undoOrOptions === 'function' ? { undo: undoOrOptions } : (undoOrOptions ?? {});
    if (toastTimerRef.current !== undefined) clearTimeout(toastTimerRef.current);
    setToast({
      id: Date.now(),
      text,
      ...(opts.tone ? { tone: opts.tone } : {}),
      ...(opts.undo ? { undo: opts.undo } : {})
    });
    const duration = opts.durationMs ?? (opts.undo || opts.tone === 'error' ? 4_000 : 2_200);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = undefined;
      setToast(null);
    }, duration);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== undefined) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = undefined;
    }
    setToast(null);
  }, []);

  useEffect(() => {
    const onPopState = () => {
      blurActiveEditableElement();
    };
    window.addEventListener('popstate', onPopState, { passive: true });
    return () => {
      window.removeEventListener('popstate', onPopState);
      if (toastTimerRef.current !== undefined) clearTimeout(toastTimerRef.current);
      useMobileSheetStore.getState().closeSheet();
      useMobileCoverStore.getState().closeTableCover();
    };
  }, []);

  const hub = useWorkstreams();
  const workstreamCounts = useMemo(
    () => countWorkstreams(hub.snapshot?.workstreams ?? []),
    [hub.snapshot?.workstreams]
  );

  // Decisions Tab binds to Main Session if adopted, otherwise current active session, or global Steward proposals in decoupled mode!
  const inboxTargetSession = mainSession ?? primarySession;
  const inboxSessionId = inboxTargetSession?.id;
  const inbox = useDecisionInbox(inboxSessionId ?? GLOBAL_DECISION_INBOX_SESSION_ID, {
    enabled: true,
    sessionState: inboxTargetSession?.state
  });

  const pushPage = useCallback((entry: MobilePushEntry) => {
    blurActiveEditableElement();
    useMobileSheetStore.getState().closeSheet();
    setLongPressPayload(null);
    closeAllSwipeRows();
    setPushStack(prev => [...prev, entry]);
  }, []);

  const popPage = useCallback(() => {
    blurActiveEditableElement();
    useMobileSheetStore.getState().closeSheet();
    setLongPressPayload(null);
    setPushStack(prev => prev.slice(0, -1));
  }, []);

  const clearPush = useCallback(() => {
    blurActiveEditableElement();
    setPushStack([]);
  }, []);

  const handleSelectTab = useCallback((tab: MobileRootTab) => {
    blurActiveEditableElement();
    useMobileSheetStore.getState().closeSheet();
    setLongPressPayload(null);
    closeAllSwipeRows();
    clearPush();
    if (tab === 'chat' && activeTab === 'chat') {
      if (mainSessionId && primarySession?.id !== mainSessionId) {
        onOpenMain();
      } else {
        setScrollBottomNonce(n => n + 1);
      }
      return;
    }
    onSelectTab(tab);
  }, [activeTab, clearPush, mainSessionId, onOpenMain, onSelectTab, primarySession?.id]);

  // Strict layering: opening long-press menu always closes any open sheet first.
  const handleOpenLongPress = useCallback((payload: MobileLongPressPayload) => {
    blurActiveEditableElement();
    useMobileSheetStore.getState().closeSheet();
    closeAllSwipeRows();
    setLongPressPayload(payload);
  }, []);

  const openSessionSwitcherSheet = useCallback(() => {
    blurActiveEditableElement();
    const regularRecent = sessions
      .filter(s => !isStewardSession(s) && !s.archivedAt && s.id !== mainSessionId)
      .slice(0, 5);
    const agentMap = new Map(agents.map(a => [a.id, a]));
    const mainBusy = Boolean(mainSession && busyStates.has(mainSession.state));

    useMobileSheetStore.getState().openSheet({
      id: 'session-switcher',
      title: L('切换会话', 'Switch Session'),
      detent: 'half',
      testId: 'mobile-switcher-sheet',
      headerRight: (
        <button
          type="button"
          onClick={() => {
            useMobileSheetStore.getState().closeSheet();
            clearPush();
            onNewChat();
            onSelectTab('chat');
          }}
          aria-label={L('新建对话', 'New chat')}
          className="grid h-11 w-11 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
        >
          <MessageSquarePlus size={20}/>
        </button>
      ),
      content: (
        <div className="divide-y divide-zinc-200/70">
          {mainSessionId && (
            <button
              type="button"
              onClick={() => {
                useMobileSheetStore.getState().closeSheet();
                clearPush();
                onOpenMain();
                onSelectTab('chat');
              }}
              className="flex min-h-[58px] w-full items-center gap-3 py-2 text-left active:bg-zinc-100"
            >
              <span className={`relative grid h-9 w-9 shrink-0 place-items-center rounded-full bg-zinc-100 text-zinc-800 ${mainBusy ? 'ui-phone-breathe-ring' : ''}`}>
                <MobileKittenIcon size={21}/>
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15.5px] font-medium text-zinc-900">{companionName}</span>
                <span className="block truncate text-[12.5px] text-zinc-500">
                  {L('主会话', 'Main')}
                  {inbox.active.length > 0
                    ? ` · ${L(`${inbox.active.length} 项待拍板`, `${inbox.active.length} pending`)}`
                    : mainBusy ? ` · ${L('运行中', 'Running')}` : ''}
                </span>
              </span>
              {primarySession?.id === mainSessionId && <Check size={18} className="shrink-0 text-zinc-900"/>}
            </button>
          )}
          {regularRecent.map(session => {
            const agent = agentMap.get(session.agentId);
            const title = sessionLabel(session, agent?.name);
            const waiting = session.state === 'waiting_for_permission';
            const sub = waiting
              ? L('等待你的确认 / 授权', 'Waiting for confirmation')
              : sessionStateLabel(session.state, session.interruptIntent, locale);
            return (
              <button
                key={session.id}
                type="button"
                onClick={() => {
                  useMobileSheetStore.getState().closeSheet();
                  clearPush();
                  onSelectSession(session.id);
                  onSelectTab('chat');
                }}
                className="flex min-h-[58px] w-full items-center gap-3 py-2 text-left active:bg-zinc-100"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-zinc-100">
                  <AgentIcon agentId={session.agentId} agentName={agent?.name} size={18}/>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="min-w-0 truncate text-[15.5px] font-medium text-zinc-900">{title}</span>
                    {isRemoteNodeId(session.nodeId) && (
                      <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-600">
                        @{session.nodeName || session.nodeId}
                      </span>
                    )}
                  </span>
                  <span className={`block truncate text-[12.5px] ${waiting ? 'ui-attn-text font-medium' : 'text-zinc-500'}`}>
                    {sub}
                  </span>
                </span>
                {primarySession?.id === session.id && <Check size={18} className="shrink-0 text-zinc-900"/>}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => {
              useMobileSheetStore.getState().closeSheet();
              clearPush();
              onSelectTab('sessions');
            }}
            className="flex min-h-[50px] w-full items-center gap-1.5 text-[14.5px] font-medium text-zinc-600 active:bg-zinc-100"
          >
            <span>{L('全部会话', 'All sessions')}</span>
            <ChevronRight size={15}/>
          </button>
        </div>
      )
    });
  }, [agents, clearPush, companionName, inbox.active.length, locale, L, mainSession, mainSessionId, onNewChat, onOpenMain, onSelectSession, onSelectTab, primarySession?.id, sessions]);

  const handleLocateInboxCard = useCallback((card: DecisionInboxCard) => {
    if (isStewardProposalCard(card)) {
      pushPage({ kind: 'steward', openTrace: true });
      return;
    }
    clearPush();
    if (inboxSessionId && primarySession?.id !== inboxSessionId) {
      if (inboxSessionId === mainSessionId) onOpenMain();
      else onSelectSession(inboxSessionId);
    }
    onSelectTab('chat');
    setTimeout(() => {
      const el = findTimelineCard(document, card.instanceId);
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.animate?.(
        [{ boxShadow: '0 0 0 3px #e0920f' }, { boxShadow: '0 0 0 0 transparent' }],
        { duration: 1400 }
      );
    }, 120);
  }, [clearPush, inboxSessionId, mainSessionId, onOpenMain, onSelectSession, onSelectTab, primarySession?.id, pushPage]);

  const handleSkipInboxCard = useCallback((card: DecisionInboxCard) => {
    inbox.dismiss.mutate(card, {
      onSuccess: () => showToast(
        L('已跳过 · 0 token', 'Skipped · 0 tokens'),
        () => inbox.restore.mutate(card)
      )
    });
  }, [inbox, L, showToast]);

  const handleSkipAllInboxCards = useCallback((cards: DecisionInboxCard[]) => {
    if (!cards.length) return;
    for (const card of cards) inbox.dismiss.mutate(card);
    showToast(L(`已跳过 ${cards.length} 项 · 0 token`, `Skipped ${cards.length} · 0 tokens`));
  }, [inbox, L, showToast]);

  const handleSendInboxBatch = useCallback((cards: DecisionInboxCard[], note?: string, options?: { onAllSucceeded?: () => void }) => {
    if (inbox.batch.isPending || inbox.batchProgress) return;
    const readyCards = cards.filter(card => isDraftComplete(card, inbox.drafts[cardKey(card)]));
    if (!readyCards.length) return;
    inbox.batch.mutate({ cards: readyCards, ...(note?.trim() ? { note } : {}) }, {
      onSuccess: result => {
        if (result.succeededCards.length > 0) {
          const ts = Date.now();
          const summaryItems: RecentMobileDecision[] = result.succeededCards.map(card => ({
            key: `${cardKey(card)}:${ts}`,
            title: card.title,
            summary: isStewardProposalCard(card) ? L('已按确认执行', 'Confirmed') : L('聚合作答', 'Batch sent')
          }));
          setRecentAnswered(prev => [...summaryItems, ...prev].slice(0, 10));
        }
        const appliedWithLog = [...result.stewardApplied].reverse().find(item => item.auditLogId);
        const totalClosed = result.stewardApplied.reduce((sum, item) => sum + item.closedWorkstreamIds.length, 0);
        const undo = appliedWithLog?.auditLogId
          ? () => hub.toggleLog.mutate(appliedWithLog.auditLogId!, {
              onSuccess: () => showToast(L('已撤销批量完结', 'Batch close undone'))
            })
          : undefined;
        if (result.failed.length > 0) {
          showToast(
            formatPartialFailureToast(result.succeededCards.length, result.failed, L),
            { tone: 'error', durationMs: 5_000, ...(undo ? { undo } : {}) }
          );
          return;
        }
        options?.onAllSucceeded?.();
        const sent = result.submitted.length;
        const already = result.alreadySubmitted.length;
        showToast(
          already > 0
            ? sent > 0
              ? L(`${already} 项已在其他端处理，其余 ${sent} 项已发送`, `${already} already handled elsewhere; sent ${sent}`)
              : L(`${already} 项已在其他端处理`, `${already} already handled elsewhere`)
            : totalClosed > 0 && result.stewardApplied.length === result.succeededCards.length
              ? L(`已按确认完结 ${totalClosed} 个事项`, `Closed ${totalClosed} workstream(s)`)
              : result.succeededCards.length > 1
                ? L(`已合并 ${result.succeededCards.length} 项处理`, `Processed ${result.succeededCards.length} items`)
                : L('已发送', 'Sent'),
          undo
        );
      },
      onError: error => showToast(error instanceof Error ? error.message : String(error), { tone: 'error', durationMs: 4_500 })
    });
  }, [hub.toggleLog, inbox, L, showToast]);

  const handleDirectApplySteward = useCallback((card: DecisionInboxCard, input: StewardApplyProposalInput) => {
    hub.applyProposal.mutate({ id: card.instanceId, ...input }, {
      onSuccess: next => {
        const applied = next.applied;
        const closedCount = applied?.closedWorkstreamIds.length ?? 0;
        const logId = applied?.auditLogId;
        setRecentAnswered(prev => [{
          key: `${cardKey(card)}:${Date.now()}`,
          title: card.title,
          summary: closedCount > 0 ? L(`已完结 ${closedCount} 项`, `Closed ${closedCount}`) : L('已执行', 'Applied')
        }, ...prev].slice(0, 10));
        showToast(
          closedCount > 0
            ? L(`已按确认完结 ${closedCount} 个事项`, `Closed ${closedCount} workstream(s)`)
            : L('已按确认执行建议', 'Proposal applied'),
          logId ? () => hub.toggleLog.mutate(logId, {
            onSuccess: () => showToast(L('已撤销批量完结', 'Batch close undone'))
          }) : undefined
        );
      },
      onError: error => showToast(error instanceof Error ? error.message : String(error), { tone: 'error', durationMs: 4_500 })
    });
  }, [hub.applyProposal, hub.toggleLog, L, showToast]);

  const handleAskWorkstream = useCallback((ws: WorkstreamView) => {
    clearPush();
    if (mainSessionId) {
      useHubStore.getState().requestMention(mentionFromWorkstream(ws));
      onOpenMain();
      onSelectTab('chat');
      showToast(L('已带上事项，回到对话', 'Attached workstream to chat'));
      return;
    }
    const targetSessionId = ws.sessions[0]?.id ?? ws.tasks.find(t => t.sessionId)?.sessionId;
    if (targetSessionId) {
      onSelectSession(targetSessionId);
      onSelectTab('chat');
    }
  }, [clearPush, L, mainSessionId, onOpenMain, onSelectSession, onSelectTab, showToast]);

  const handleOpenSubpage = useCallback((kind: 'terminal' | 'files' | 'raw', sessionId: string) => {
    pushPage({ kind, sessionId });
  }, [pushPage]);

  // Left-edge swipe-back gesture for Push pages (`x0 <= 24px`, `dx >= 64px`).
  const onShellPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (pushStack.length === 0) return;
    if (event.clientX <= EDGE_BACK_ZONE_PX) {
      edgeSwipeRef.current = { pointerId: event.pointerId, x0: event.clientX, y0: event.clientY };
    }
  }, [pushStack.length]);

  const onShellPointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const start = edgeSwipeRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    edgeSwipeRef.current = null;
    const dx = event.clientX - start.x0;
    const dy = Math.abs(event.clientY - start.y0);
    if (dx >= EDGE_BACK_TRIGGER_PX && dx > dy * 1.4) {
      popPage();
    }
  }, [popPage]);

  const topPush = pushStack.length > 0 ? pushStack[pushStack.length - 1] : null;
  const pushed = pushStack.length > 0;
  const mainBusy = Boolean(mainSession && busyStates.has(mainSession.state));

  return (
    <div
      ref={shellRef}
      data-testid="mobile-phone-shell"
      data-kb-open={keyboardOpen ? 'true' : undefined}
      data-pushed={pushed ? 'true' : undefined}
      onPointerDown={onShellPointerDown}
      onPointerUp={onShellPointerUp}
      onPointerCancel={() => { edgeSwipeRef.current = null; }}
      className="ui-phone-shell relative flex h-full w-full flex-col overflow-hidden bg-canvas text-zinc-900"
    >
      {/* Root Tab Area (`z-10`) */}
      <div className="relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden">
        <SectionErrorBoundary
          scope={`phone-tab:${activeTab}`}
          resetKey={`${activeTab}:${primarySession?.id ?? ''}`}
        >
        {activeTab === 'chat' && (
          <div
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            style={{ paddingBottom: keyboardOpen ? '0px' : 'calc(var(--m-tab) + var(--m-sab))' }}
          >
            {primarySession ? (
              <SessionPane
                key={`phone-primary:${primarySession.id}`}
                session={primarySession}
                agent={findAgentForSession(primarySession)}
                pane="primary"
                onOpenSidebar={openSessionSwitcherSheet}
                onOpenRawLog={() => handleOpenSubpage('raw', primarySession.id)}
                onOpenTerminal={() => handleOpenSubpage('terminal', primarySession.id)}
                btwEnabled={btwEnabled}
                btwTriggerPrefix={btwTriggerPrefix}
                askUserQuestionXmlEnabled={askUserQuestionXmlEnabled}
                outputPluginItems={outputPluginItems}
                outputPluginsGlobalConfig={outputPluginsGlobalConfig}
                outputPluginRegistry={outputPluginRegistry}
                onSideChat={onSideChat}
                phoneCallbacks={{
                  keyboardOpen,
                  scrollBottomNonce,
                  onOpenSwitcher: openSessionSwitcherSheet,
                  onOpenInboxTab: () => handleSelectTab('inbox'),
                  onOpenSubpage: kind => handleOpenSubpage(kind, primarySession.id),
                  onOpenLongPress: handleOpenLongPress,
                  onToast: showToast
                }}
              />
            ) : mainRouteResolving ? (
              <div data-testid="mobile-chat-loading" className="flex flex-1 flex-col bg-canvas">
                <div className="ui-phone-topbar flex items-center gap-2 border-b border-zinc-200 px-3">
                  <div className="h-7 w-7 ui-skeleton rounded-full bg-zinc-200/70"/>
                  <div className="h-4 w-28 ui-skeleton rounded bg-zinc-200/70"/>
                </div>
                <div className="flex-1 space-y-4 p-4 pt-8">
                  <div className="h-4 w-3/4 ui-skeleton rounded bg-zinc-200/60"/>
                  <div className="h-4 w-1/2 ui-skeleton rounded bg-zinc-200/50"/>
                </div>
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
                <header className="ui-phone-topbar flex shrink-0 items-center justify-between border-b border-zinc-200/80 px-3">
                  <button
                    type="button"
                    onClick={openSessionSwitcherSheet}
                    className="inline-flex h-11 items-center gap-2 rounded-xl px-1 text-left"
                  >
                    <span className="grid h-8 w-8 place-items-center rounded-full bg-zinc-100">
                      <MobileKittenIcon size={20}/>
                    </span>
                    <span className="text-[16px] font-semibold text-zinc-900">{L('新建对话', 'New Chat')}</span>
                  </button>
                </header>
                <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
                  <HomeStage
                    editorRef={draftTextareaRef}
                    agents={agents}
                    sessions={sessions}
                    nodes={nodes}
                    defaultNodeId={defaultNodeId}
                    askUserQuestionXmlEnabled={askUserQuestionXmlEnabled}
                    outputPluginItems={outputPluginItems}
                    outputPluginsGlobalConfig={outputPluginsGlobalConfig}
                    onCreated={session => {
                      onCreatedSession(session);
                      onSelectTab('chat');
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'work' && (
          <MobileWorkPage
            hub={hub}
            onOpenSteward={() => pushPage({ kind: 'steward' })}
            onOpenStewardTrace={() => pushPage({ kind: 'steward', openTrace: true })}
            onOpenWorkstream={ws => pushPage({ kind: 'workstream-detail', workstreamId: ws.id })}
            onAskWorkstream={handleAskWorkstream}
            onGoInbox={() => handleSelectTab('inbox')}
            onOpenSession={sessionId => {
              onSelectSession(sessionId);
              onSelectTab('chat');
            }}
            onToast={showToast}
          />
        )}

        {activeTab === 'inbox' && (
          <MobileDecisionsPage
            sessionId={inboxSessionId}
            inbox={inbox}
            recentAnswered={recentAnswered}
            onGoChat={() => handleSelectTab('chat')}
            onLocateCard={handleLocateInboxCard}
            onSkipCard={handleSkipInboxCard}
            onSkipAllCards={handleSkipAllInboxCards}
            onSendBatch={handleSendInboxBatch}
            onDirectApplySteward={handleDirectApplySteward}
          />
        )}

        {activeTab === 'sessions' && (
          <MobileSessionsPage
            sessions={sessions}
            agents={agents}
            mainSession={mainSession}
            mainSessionId={mainSessionId}
            ancestorSessionIds={ancestorSessionIds}
            mainTaskSessionIds={mainTaskSessionIds}
            larkBots={larkBots}
            sectionCollapsed={sectionCollapsed}
            onToggleSection={onToggleSection}
            companionName={companionName}
            pendingDecisionCount={inbox.active.length}
            activeWorkstreamCount={workstreamCounts.open}
            activeSessionId={primarySession?.id}
            grouping={sidebarGroupingMode}
            onGroupingChange={onSidebarGroupingChange}
            nodes={nodes}
            nodeFilter={nodeFilter}
            onNodeFilterChange={onNodeFilterChange}
            onSelectSession={sessionId => {
              onSelectSession(sessionId);
              onSelectTab('chat');
            }}
            onOpenMain={() => {
              onOpenMain();
              onSelectTab('chat');
            }}
            onNewChat={() => {
              onNewChat();
              onSelectTab('chat');
            }}
            onOpenSettings={() => pushPage({ kind: 'settings' })}
            onTogglePin={onTogglePin}
            onArchiveSession={onArchiveSession}
            onRenameSession={onRenameSession}
            onAdoptSession={onAdoptSession}
            onExportTrace={onExportTrace}
          />
        )}
        </SectionErrorBoundary>
      </div>

      {/* Push Detail Stack (`z-30+`) */}
      {topPush && (
        <div
          key={`${topPush.kind}:${'workstreamId' in topPush ? topPush.workstreamId : 'sessionId' in topPush ? topPush.sessionId : 'root'}`}
          className="ui-phone-push-page absolute inset-0 bg-canvas"
          style={{ zIndex: 30 + pushStack.length }}
        >
          <SectionErrorBoundary
            scope={`phone-push:${topPush.kind}`}
            resetKey={`${topPush.kind}:${'workstreamId' in topPush ? topPush.workstreamId : 'sessionId' in topPush ? topPush.sessionId : 'root'}`}
            onClose={popPage}
            closeLabel={L('返回', 'Back')}
          >
          {topPush.kind === 'workstream-detail' && (() => {
            const ws = hub.snapshot?.workstreams.find(item => item.id === topPush.workstreamId);
            if (!ws) return null;
            return (
              <MobileWorkstreamDetailPage
                workstream={ws}
                logs={hub.snapshot?.logs ?? []}
                hasMainSession={Boolean(mainSessionId)}
                hub={hub}
                onBack={popPage}
                onAsk={handleAskWorkstream}
                onOpenSession={sessionId => {
                  clearPush();
                  onSelectSession(sessionId);
                  onSelectTab('chat');
                }}
                onToast={showToast}
              />
            );
          })()}

          {topPush.kind === 'steward' && hub.snapshot && (
            <MobileStewardPage
              snapshot={hub.snapshot}
              hub={hub}
              initialOpenTrace={Boolean(topPush.openTrace)}
              onBack={popPage}
              onOpenInbox={() => {
                clearPush();
                onSelectTab('inbox');
              }}
              onToast={showToast}
            />
          )}

          {topPush.kind === 'settings' && (() => {
            const nodeSummary = summarizeNodeConnections(nodes ?? [], nodesSelf);
            return (
              <MobileSettingsPage
                archivedCount={archivedCount}
                outputPluginsEnabledCount={outputPluginsEnabledCount}
                larkConnected={larkConnected}
                remoteNodeCount={nodeSummary.remote.length}
                onlineRemoteNodeCount={nodeSummary.onlineRemoteCount}
                inboundControllerCount={nodeSummary.inboundControllerCount}
                onlineInboundControllerCount={nodeSummary.onlineInboundControllerCount}
                onOpenNodes={() => pushPage({ kind: 'nodes' })}
                onBack={popPage}
              />
            );
          })()}

          {topPush.kind === 'nodes' && (
            <MobileNodesPage
              onBack={popPage}
              onQuickStartNewChat={() => {
                clearPush();
                onNewChat();
                onSelectTab('chat');
              }}
              onToast={showToast}
            />
          )}

          {(topPush.kind === 'terminal' || topPush.kind === 'files' || topPush.kind === 'raw') && (() => {
            const target = sessions.find(s => s.id === topPush.sessionId)
              ?? (mainSession?.id === topPush.sessionId ? mainSession : primarySession);
            const title = topPush.kind === 'terminal'
              ? L('实时终端', 'Terminal')
              : topPush.kind === 'files'
                ? L('文件', 'Files')
                : L('原始日志', 'Raw Logs');
            return (
              <div data-testid={`mobile-subpage-${topPush.kind}`} className="flex h-full flex-col bg-canvas">
                <header className="ui-phone-topbar relative flex shrink-0 items-center border-b border-zinc-200 bg-canvas px-1">
                  <button
                    type="button"
                    data-testid="mobile-push-back"
                    onClick={popPage}
                    className="inline-flex h-11 items-center gap-0.5 rounded-xl px-2 text-[15.5px] font-medium text-zinc-900 active:bg-zinc-100"
                  >
                    <ChevronLeft size={22}/>
                    <span>{L('对话', 'Chat')}</span>
                  </button>
                  <span className="pointer-events-none absolute inset-x-24 truncate text-center text-[15.5px] font-semibold">
                    {title}
                  </span>
                </header>
                <div className="min-h-0 flex-1 overflow-hidden">
                  {target ? (
                    topPush.kind === 'terminal' ? (
                      <TerminalPanel
                        sessionId={target.id}
                        nodeId={target.nodeId}
                        nodeName={target.nodeName}
                        sshHost={target.sshHost}
                        engine={target.engine}
                        herdrPaneId={target.engineMeta?.paneId}
                        active
                        focusNonce={1}
                      />
                    ) : topPush.kind === 'files' ? (
                      <FileExplorerPanel
                        sessionId={target.id}
                        cwd={target.cwd}
                        onClose={popPage}
                      />
                    ) : (
                      <RawLogPanel sessionId={target.id} active/>
                    )
                  ) : (
                    <div className="grid h-full place-items-center text-[14px] text-zinc-400">
                      {L('会话已不存在', 'Session not found')}
                    </div>
                  )}
                </div>
              </div>
            );
          })()}
          </SectionErrorBoundary>
        </div>
      )}

      {/* Bottom 4-Tab Bar (`z-40`) */}
      <MobileTabBar
        activeTab={activeTab}
        mainBusy={mainBusy}
        workNeedsUser={workstreamCounts.mine > 0}
        pendingDecisionCount={inbox.active.length}
        onSelectTab={handleSelectTab}
      />

      {/* Singleton Bottom Sheet Host (`z-[70]`) */}
      <SheetHost/>

      {/* Long-Press Message Action Menu (`z-[80]`) */}
      <MobileLongPressMenu payload={longPressPayload} onClose={() => setLongPressPayload(null)}/>

      {/* Fullscreen Markdown Table Viewer Cover (`z-[85]`) */}
      <MobileTableViewer/>

      {/* Undoable Top Toast (`z-[90]`) */}
      <MobileToast toast={toast} onDismiss={dismissToast}/>

      {/* Shared App Dialogs (Settings sub-dialogs, Usage, Archive, Share QR, Export Trace, etc.) */}
      {dialogsSlot}
    </div>
  );
});
