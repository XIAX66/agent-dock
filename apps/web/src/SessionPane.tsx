import { ExitGate } from './ExitGate';
import { PanelRight, AlarmClock, ArrowDown, BookOpen, Bot, Check, ChevronDown, ChevronRight, ExternalLink, FileDown, FolderOpen, ImageDown, Inbox, ListChecks, ListOrdered, Menu, MessageSquare, Moon, PawPrint, Puzzle, Search, Server, SlidersHorizontal, Square, StickyNote, Sunset, Archive, Unlink, X, RefreshCw, RotateCcw, ScrollText, MoreHorizontal, Terminal, Zap } from 'lucide-react';
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useDebounce, useMemoizedFn } from 'ahooks';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_RICH_BLOCKS_PLUGIN_ID,
  classifyHerderBlockedKind,
  defaultOutputPluginRegistry,
  isAskUserQuestionSkipped,
  isSessionOrchestratorActive,
  mergeSessionOutputPluginsPatch,
  outputPluginInstanceKey,
  resolveEngineCapabilities,
  summarizeHerderBlockedPrompt,
  TASK_RECOVERY_ORIGIN,
  type AskUserQuestionAnswerItem,
  type AskUserQuestionAnswerPayload,
  type DeclarativeInteractionField,
  type OutputPluginCatalogItem,
  type OutputPluginMetadata,
  type OutputPluginRegistry,
  type OutputPluginsGlobalConfig,
  type Locale,
  type SessionOrchestratorMode,
  type SessionTurnPreview,
  type SessionTurnsIndex,
  type TaskRecoveryRecord
} from '@agent-dock/agent-dock-shared';
import { api, type Agent, type AgentModelsResult, type AggregatedSessionsResponse, type AssistantState, type AssistantTask, type DockEvent, type EngineCapabilities, type ExecutionEngineId, type LlmAssistContext, type Session, type SessionEngineMeta, type SessionUsageTurn, type SkillReference, type Task } from './api';
import { AiTextAssistControl, useAiFlash } from './AiTextAssist';
import { awaitsFirstOutput, bindOptimisticTask, buildTimeline, buildTimelineSections, EMOJI_TRIGGER_ORIGIN, groupTimelineSections, hasLatestTurnOutput, isStreamingSection, isTurnOngoing, optimisticRowKeys, startsImmediately, timelineRowKey, turnTimeBadge, waitingQueuedTasks, type OptimisticMessage, type TimelineSection, type TimelineTurn as TimelineTurnGroup } from './timeline';
import { countRemainingHiddenTurns, countUserTurnsInEvents, createJumpRequestController, DETACHED_AROUND_RADIUS_TURNS, DETACHED_STEP_TURNS, expandVisibleCountForTurn, filterTasksForEventsWindow, findTurnIdForQuoteInEvents, findTurnIndexEntryForInboxCard, INITIAL_SERVER_TAIL_TURNS, INITIAL_VISIBLE_TURNS, mergeLoadedTurnsForNav, mergeNewerEventsPage, mergeOlderEventsPage, OLDER_SERVER_PAGE_TURNS, resolveOmitHistoricalTasksBefore, resolvePreservedVisibleTurnCount, sliceVisibleTurns, VISIBLE_TURN_STEP, type DetachedHistoryWindow } from './timeline-window';
import { buildOptimisticInteractionPreview, collectPluginInteractions, samePluginInteractionsMap, type OptimisticPluginInteraction, type PersistedPluginInteraction } from './queued-task-display';
import { ActivityPanel, SystemPromptBubble, TimelineItem } from './TimelineItems';
import { extractTurnPaperRef } from './paper-reading/paper-utils';
import { shouldRenderRecoveryCard, TaskRecoveryConfirmCard } from './TaskRecoveryTimeline';
import { formatTurnExecutionMeta, TimelineTurn } from './SendTimeHint';
import { Composer, type ComposerOutputPluginItem } from './Composer';
import {
  buildEffectiveGlobalPluginsConfig,
  buildFallbackOutputPluginCatalogItems,
  buildSessionOutputPluginItems
} from './output-plugins/useOutputPlugins';
import type { ComposerEditorHandle } from './ComposerEditor';
import { elapsedText, resolveElapsed } from './elapsed';
import { buildPrompt, commandsFromEvents, getModelReadiness, parsePromptToDraft, queuedImageThumbnailUrl, resolveActiveSteeringTaskId, type ComposerReference, type ContextStats } from './composer-utils';
import { computeLiveStreamTps, latestTurnUsageEventTps } from './live-tps';
import { useTimelineAutoScroll } from './useTimelineAutoScroll';
import { useHealOnFocus } from './useHealOnFocus';
import { notifyEventSnapshotApplied, shouldEnableSessionEventStream, useBufferedEventStream } from './useBufferedEventStream';
import { healBoundary, replaceEventTail } from './event-buffer';
import { AGENT_MODELS_STALE_TIME_MS, agentModelsQueryKey, clearCachedAgentModels, loadAgentModels, readInitialAgentModelsEntry, readMemoryAgentModels, writeCachedAgentModels } from './model-cache';
import { createSessionConfigSwitchLane } from './session-config-switch';
import { sessionStateLabel, stateLabels, stateTone, busyStates } from './session-states';
import { ConfirmDialog, IconButton } from './ui-controls';
import { HoverTooltip, HoverTooltipText } from './HoverTooltip';
import { SessionAgentUsagePopover } from './SessionAgentUsagePopover';
import { getActiveAppDialog, openAppDialog } from './dialog-store';
import { isMac, shortcutLabel } from './useShortcuts';
import { useComposerSendShortcut } from './composer-prefs';
import { TimelineSearchBar } from './TimelineSearchBar';
import { isTimelineFindShortcut, normalizeSearchQuery, searchTimeline, shouldHandleTimelineFindShortcut, stepSearchIndex, SYSTEM_PROMPT_SEARCH_KEY, type TimelineSearchMatch } from './timeline-search';
import { applyTimelineSearchHighlights, clearTimelineSearchHighlights, findTextRangesInElement, scrollMatchIntoView } from './timeline-search-highlight';
import { larkSessionAppLink } from './lark-session-link';
import { fetchTaskSnapshot, mergeTaskSnapshots, upsertTask } from './task-snapshots';
import { applySessionActivityFromSseEvent, sessionLabel, workspaceLabel } from './session-groups';
import { useDismissOnOutsidePointer } from './useDismissOnOutsidePointer';
import { useDockStore, type PaneKind, type PaperQuotePayload } from './store';
import { buildPaperActionPrompt } from './paper-reading/paper-utils';
import { createOptimisticMessageId } from './optimistic-message-id';
import { createClientMessageId } from './client-message-id';
import { mergePendingOptimisticMessages, shouldHoldTasksForEvents, shouldShowTimelineSkeleton, timelineTasksForRender } from './new-session-handoff';
import { useToast } from './Toast';
import { CompanionHeader, CompanionWelcome, useCompanionName, useIsAncestorMainSession, useMainSessionId } from './companion/CompanionHeader';
import { useSessionAdoptState } from './companion/adopt-model';
import { getNoteToneLabel, noteTone } from './companion/companion-model';
import { shouldRetryAssistantState, useCompanion, useCompanionNav } from './companion/useCompanion';
import { useCompanionStore } from './companion/companion-store';
import { openRetireCeremony, retireEntry } from './companion/lifecycle-model';
import { sessionPaneTab } from './pane-tab';
import { DEFAULT_SIDE_CHAT_TRIGGER_PREFIX, matchSideChatTrigger, sideChatBuiltinCommand } from './side-chat-config';
import { clearSessionDraft, getBrowserDraftStorage, loadSessionDraft, MAX_DRAFT_CHARS, saveSessionDraft } from './session-drafts';
import { useSessionDraftWriter } from './use-session-draft';
import { useElapsedNow } from './useElapsedNow';
import { SelectionQuotePopover } from './SelectionQuotePopover';
import { BlockQuoteHover } from './BlockQuoteHover';
import { MultiQuoteSlot } from './MultiQuoteSlot';
import { InlineAnnotationLayer } from './InlineAnnotationLayer';
import { captureBlockAnchor, computeDocumentInsertIndex, resolveQuoteAnchorInDom } from './inline-annotations';
import { isStewardProposalCard, type DecisionInboxCard, type WorkstreamsSnapshot } from '@agent-dock/agent-dock-shared';
import { DecisionInboxCapsule, DecisionInboxPanel } from './decision-inbox/DecisionInboxPanel';
import {
  formatDecisionBatchProgressLabel,
  formatPartialFailureToast,
  useDecisionInbox
} from './decision-inbox/useDecisionInbox';
import { Spinner } from './Loaders';
import { workstreamsQueryKey } from './copilot-hub/useWorkstreams';
import { cardKey as inboxCardKey, findTimelineCard } from './decision-inbox/inbox-model';
import { useHubStore } from './copilot-hub/hub-store';
import { useHubToast } from './copilot-hub/HubToast';
import { panelModeFor, useElementWidth, useNarrowViewport } from './copilot-hub/use-element-width';
import {
  addQuoteDraftReference,
  hasComposerContext,
  insertQuoteDraft,
  loadComposerContext,
  removeQuoteDraft,
  removeQuoteDraftReference,
  saveComposerContext,
  serializeComposerContext,
  updateQuoteDraft,
  type QuoteAnchor,
  type QuoteDraft,
  type WorkstreamMention
} from './multi-quote';
import { OpenWorkspaceButton, OpenerAppIcon } from './OpenWorkspaceButton';
import { evaluateLocalOpenEligibility, formatOpenPathError, formatOpenWithAppLabel, resolvePreferredOpener, SYSTEM_OPENERS_QUERY_KEY, usePreferredOpenerId, useSystemOpeners } from './system-openers';
import {
  registerMessageContextMeta,
  registerSessionContextMenuScope,
  type SessionContextMenuScope
} from './context-menu';
import { findMessageContextMeta } from './context-menu/dom-registries';
import { findQuotableBlock, quotableBlockLabel } from './quote-blocks';
import { copyText } from './session-context-menu';
import { AgentIcon } from './AgentIcon';
import { setThemeMode, useResolvedTheme } from './theme';
import { useActiveShellMode } from './mobile/shell-mode';
import { useMobileSheetStore } from './mobile/sheet-store';
import { classifySwipeAxis, computeRightSwipeQuoteOffset, LONG_PRESS_DELAY_MS, LONG_PRESS_MOVE_THRESHOLD_PX } from './mobile/gestures';
import type { MobileLongPressPayload } from './mobile/MobileLongPressMenu';
import { usePaperReadingAllowed } from './paper-reading/paper-access';
import { TurnNavRail, type TurnNavJumpOutcome, type TurnNavJumpTarget } from './TurnNavRail';
import { buildFullTurnNavItems, buildTurnNavItems, isNavigableTurnOrigin, resolveVisibleBucketTurnIds } from './turn-nav-model';
import { normalizeQuotedText } from './selection-quote';
import type { SelectionExportPayload } from './selection-image-export';
import { getSessionStarterPrompts } from './prompt-templates';
import { evaluateHerderAutoTakeover, herderAutoTakeoverState, isDesktopViewport } from './herder-blocked-ux';
import { useBi, useLocale, useT } from './i18n';
import { isRemoteNodeId } from './nodes/node-routing';
import { NODES_QUERY_KEY, NODES_SESSIONS_QUERY_KEY } from './nodes/useNodes';
import {
  collectSelectableTraceItems,
  computeDefaultSelectionForTurn,
  isExportableSection,
  resolveAnchorTurnIdFromSelection,
  sectionSelectionId,
  selectOnlyMessageIds,
  toggleSelectionId,
  toggleTurnSelection,
  turnHasExportableContent,
  type SelectableTraceItem,
  type TraceDetailLevel,
  type TraceImageScope
} from './trace-image-export-model';
import { InlineErrorBoundary, SectionErrorBoundary } from './error-boundary';

const TraceImageExportDialog = lazy(() => import('./TraceImageExportDialog'));
const SelectionImageExportDialog = lazy(() => import('./SelectionImageExportDialog'));
const ReleaseSessionDialog = lazy(() => import('./companion/AdoptSessionDialog').then(m => ({ default: m.ReleaseSessionDialog })));

/** 将消息的原始 Markdown / turnId / sectionId 注册到弱引用表，供全局右键菜单场景 2 直接读取，不写大体积 DOM 属性。 */
function MessageContextBoundary({
  role,
  rawMarkdown,
  turnId,
  sectionId,
  exportable,
  children
}: {
  role: 'assistant' | 'user';
  rawMarkdown: string;
  turnId: string;
  sectionId: string;
  exportable: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const metaRef = useRef({ role, rawMarkdown, turnId, sectionId, exportable });
  metaRef.current = { role, rawMarkdown, turnId, sectionId, exportable };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return registerMessageContextMeta(el, {
      get role() { return metaRef.current.role; },
      get rawMarkdown() { return metaRef.current.rawMarkdown; },
      get turnId() { return metaRef.current.turnId; },
      get sectionId() { return metaRef.current.sectionId; },
      get exportable() { return metaRef.current.exportable; }
    });
  }, []);
  return <div ref={ref} style={{ display: 'contents' }}>{children}</div>;
}

/** 主会话输入框的占位：单独成组件，小猫改名或发送快捷键变更时只重渲染这一小块，不拖着整条时间线。 */
function CompanionPlaceholder() {
  const L = useBi();
  const name = useCompanionName();
  const sendShortcut = useComposerSendShortcut();
  const modKey = isMac() ? '⌘' : 'Ctrl';
  const sendHintZh = sendShortcut === 'mod-enter'
    ? `${modKey}+Enter 发送`
    : sendShortcut === 'button-only'
      ? '点击发送按钮发送'
      : 'Enter 发送';
  const sendHintEn = sendShortcut === 'mod-enter'
    ? `${modKey}+Enter to send`
    : sendShortcut === 'button-only'
      ? 'click send button to send'
      : 'Enter to send';
  return <><span className="hidden sm:inline">{L("跟", "Ask ")}{name}{L(`说说要做什么，${sendHintZh}；它会拆成便签派出去`, ` what to do (${sendHintEn}; it will break it into tasks)`)}</span><span className="sm:hidden">{L("跟", "Ask ")}{name}{L("说说要做什么", " what to do")}</span></>;
}

type SendMode = 'queue' | 'interrupt';
/** 表情触发、整理轮次、交接说明与断点续跑等系统静默轮次不进「等待发送」面板；交互卡片响应纳入队列条以友好摘要展示。 */
const HIDDEN_QUEUE_ORIGINS: ReadonlySet<string> = new Set([EMOJI_TRIGGER_ORIGIN, 'maintenance', 'handoff', TASK_RECOVERY_ORIGIN]);

const EMPTY_OWNED_TASKS: AssistantTask[] = [];
const EMPTY_SKILLS: SkillReference[] = [];
const EMPTY_BUILTIN_COMMANDS: Array<{ name: string; description: string }> = [];
const EMPTY_TIMELINE_TURNS: TimelineTurnGroup[] = [];

interface OlderHistoryState {
  hasMore: boolean;
  oldestSequence: number | null;
  totalTurns: number;
  totalEvents: number;
  /** 服务端位于 `oldestSequence` 之前尚未加载的轮次数不变量（不随底部 SSE 新轮次衰减）。 */
  unloadedTurns: number;
}

const DEFAULT_OLDER_HISTORY: OlderHistoryState = {
  hasMore: false,
  oldestSequence: null,
  totalTurns: 0,
  totalEvents: 0,
  unloadedTurns: 0
};

/** 手机端底部「跳转到轮次」列表内容：复用全量导航模型并按可见区懒拉真实标题，避免历史轮次仅显「第 N 轮」（SF-7）。 */
function MobileTurnsPickerContent({
  sessionId,
  turnsIndex,
  loadedTurns,
  sessionBusy,
  outputPluginRegistry,
  onLoadTurnPreviews,
  onSelectTurn
}: {
  sessionId: string;
  turnsIndex: SessionTurnsIndex | null | undefined;
  loadedTurns: readonly TimelineTurnGroup[];
  sessionBusy: boolean;
  outputPluginRegistry: OutputPluginRegistry;
  onLoadTurnPreviews: (turnIds: string[]) => Promise<SessionTurnPreview[]>;
  onSelectTurn: (target: TurnNavJumpTarget) => void;
}) {
  const L = useBi();
  const locale = useLocale();
  const [previewVersion, setPreviewVersion] = useState(0);
  const previewsByIdRef = useRef<Map<string, SessionTurnPreview>>(new Map());
  const inFlightRef = useRef<Set<string>>(new Set());
  const requestedRef = useRef<Set<string>>(new Set());
  const mountedSessionRef = useRef(sessionId);
  mountedSessionRef.current = sessionId;

  const loadedTurnIds = useMemo(() => new Set(loadedTurns.map(turn => turn.turnId)), [loadedTurns]);
  const items = useMemo(() => {
    if (turnsIndex && turnsIndex.turns.length > 0) {
      return buildFullTurnNavItems({
        turnsIndex,
        loadedTurns,
        previewsByTurnId: previewsByIdRef.current,
        loadingTurnIds: inFlightRef.current,
        sessionBusy,
        locale,
        registry: outputPluginRegistry
      });
    }
    return buildTurnNavItems(loadedTurns, { sessionBusy, locale, registry: outputPluginRegistry });
    // previewVersion 驱动按需预览到达后的重算
  }, [turnsIndex, loadedTurns, sessionBusy, locale, outputPluginRegistry, previewVersion]);

  const requestBatch = useCallback((candidateIds: readonly string[]) => {
    if (!turnsIndex?.turns.length || !candidateIds.length) return;
    const missing: string[] = [];
    for (const id of candidateIds) {
      if (missing.length >= 16) break;
      if (loadedTurnIds.has(id) || previewsByIdRef.current.has(id) || inFlightRef.current.has(id) || requestedRef.current.has(id)) {
        continue;
      }
      missing.push(id);
    }
    if (!missing.length) return;
    const reqSessionId = sessionId;
    for (const id of missing) {
      inFlightRef.current.add(id);
      requestedRef.current.add(id);
    }
    setPreviewVersion(v => v + 1);
    void onLoadTurnPreviews(missing)
      .then(previews => {
        if (mountedSessionRef.current !== reqSessionId) return;
        for (const id of missing) inFlightRef.current.delete(id);
        for (const preview of previews) previewsByIdRef.current.set(preview.turnId, preview);
        setPreviewVersion(v => v + 1);
      })
      .catch(() => {
        if (mountedSessionRef.current !== reqSessionId) return;
        for (const id of missing) {
          inFlightRef.current.delete(id);
          requestedRef.current.delete(id);
        }
        setPreviewVersion(v => v + 1);
      });
  }, [loadedTurnIds, onLoadTurnPreviews, sessionId, turnsIndex]);

  useEffect(() => {
    if (!items.length) return;
    const initialIds = items.filter(item => !item.previewLoaded).slice(0, 16).map(item => item.turnId);
    if (initialIds.length) requestBatch(initialIds);
  }, [items, requestBatch]);

  if (items.length === 0) {
    return <div className="py-6 text-center text-[14px] text-zinc-400">{L('暂无对话轮次', 'No turns yet')}</div>;
  }

  return (
    <div
      className="divide-y divide-zinc-200/70"
      onScroll={event => {
        const el = event.currentTarget;
        const visibleIds = resolveVisibleBucketTurnIds({
          turns: items,
          scrollTop: el.scrollTop,
          viewportHeight: el.clientHeight || 360,
          rowHeightPx: 50,
          overscan: 3,
          maxBatch: 16
        });
        if (visibleIds.length) requestBatch(visibleIds);
      }}
    >
      {items.map(item => (
        <button
          key={item.turnId}
          type="button"
          onClick={() => onSelectTurn({
            turnId: item.turnId,
            ...(item.startSequence !== undefined ? { startSequence: item.startSequence } : {}),
            inLoadedWindow: loadedTurnIds.has(item.turnId)
          })}
          className="flex min-h-[50px] w-full items-center gap-3 py-2 text-left active:bg-zinc-100"
        >
          <span className="w-8 shrink-0 text-[12.5px] font-semibold tabular-nums text-zinc-400">#{item.index}</span>
          <span className={`min-w-0 flex-1 truncate text-[15px] ${item.previewLoading ? 'text-zinc-400' : 'text-zinc-900'}`}>
            {item.previewLoading ? L(`第 ${item.index} 轮 · 加载中…`, `Turn #${item.index} · Loading…`) : item.userTitle}
          </span>
        </button>
      ))}
    </div>
  );
}

/** 按会话 ID 记住服务端是否还有更早历史页，避免切换会话回来后丢失分页游标。 */
const olderHistoryBySessionCache = new Map<string, OlderHistoryState>();

function rememberOlderHistory(sessionId: string, state: OlderHistoryState) {
  olderHistoryBySessionCache.set(sessionId, state);
  if (olderHistoryBySessionCache.size > 120) {
    const firstKey = olderHistoryBySessionCache.keys().next().value;
    if (firstKey !== undefined) olderHistoryBySessionCache.delete(firstKey);
  }
}

/** 开启 SuperAgent 编排模式的普通会话输入框提示占位。 */
function SuperagentPlaceholder({ mode }: { mode: 'on' | 'once' }) {
  const L = useBi();
  return <><span className="hidden sm:inline">{mode === 'once' ? L("单轮 SuperAgent 编排已就绪：本条消息将自动拆活派发子会话，发完恢复普通直执", "1-turn SuperAgent ready: next message will delegate side tasks, then revert to direct mode") : L("SuperAgent 模式已开启：输入复杂任务将自动拆活派发子会话并异步督办验收", "SuperAgent active: complex tasks will dispatch side sessions with async supervision")}</span><span className="sm:hidden">{mode === 'once' ? L("单轮 SuperAgent 已就绪", "1-turn SuperAgent ready") : L("SuperAgent 模式已开启", "SuperAgent mode active")}</span></>;
}

/** 普通会话顶栏的 SuperAgent 模式切换器（off / on / once）。 */
function SessionSuperagentControl({
  mode,
  disabled,
  switching,
  compact = false,
  onSelect
}: {
  mode: SessionOrchestratorMode;
  disabled?: boolean;
  switching?: boolean;
  compact?: boolean;
  onSelect(mode: SessionOrchestratorMode): void;
}) {
  const L = useBi();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useDismissOnOutsidePointer(root, open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  const active = mode === 'on' || mode === 'once';
  const label = mode === 'on'
    ? 'SuperAgent'
    : mode === 'once'
      ? L('单轮编排', '1-Turn')
      : 'SuperAgent';
  const tooltip = mode === 'on'
    ? L('SuperAgent 编排模式（常开）：可拆活派发子会话并接收异步督办；点击切换', 'SuperAgent Mode (Always On): dispatches side tasks & receives async supervision; click to change')
    : mode === 'once'
      ? L('SuperAgent 编排模式（仅本轮）：下一轮自动编排派活后恢复普通直执；点击切换', 'SuperAgent Mode (Next Turn Only): delegates next turn then reverts; click to change')
      : L('开启 SuperAgent 编排模式：按需赋予本会话拆活派子会话与异步督办能力', 'Enable SuperAgent Mode: grant this session task delegation and async supervision');

  const options: Array<{ value: SessionOrchestratorMode; title: string; desc: string }> = [
    {
      value: 'off',
      title: L('关闭（直接执行）', 'Off (Direct Execution)'),
      desc: L('普通会话模式，直接动手处理，不派发子会话', 'Normal session: execute directly without delegating')
    },
    {
      value: 'on',
      title: L('常开（SuperAgent）', 'Always On (SuperAgent)'),
      desc: L('持续拥有拆活派子会话、模型路由与异步督办能力', 'Full task delegation, routing policy & async supervision')
    },
    {
      value: 'once',
      title: L('仅本轮（临时授权）', 'Next Turn Only (Once)'),
      desc: L('仅对下一条用户消息生效，发出后自动恢复关闭', 'Applies only to the next user turn, then auto-reverts')
    }
  ];

  return <div ref={root} className="relative shrink-0">
    <HoverTooltip content={open ? undefined : tooltip} hoverOnly>
      <button
        ref={trigger}
        type="button"
        disabled={disabled || switching}
        data-testid="session-superagent-toggle"
        data-orchestrator-mode={mode}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={tooltip}
        onClick={() => setOpen(current => !current)}
        className={`ui-press inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border px-2 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${compact ? '2xl:px-2.5' : 'lg:px-2.5'} ${
          mode === 'on'
            ? 'border-sky-300 bg-sky-50 text-sky-700 hover:bg-sky-100 dark:text-sky-300'
            : mode === 'once'
              ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
              : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900'
        }`}
      >
        <Zap size={13} className={`shrink-0 ${mode === 'on' ? 'fill-current text-sky-600 dark:text-sky-400' : mode === 'once' ? 'text-amber-600' : 'text-zinc-400'}`}/>
        <span className={compact ? 'hidden 2xl:inline' : 'hidden lg:inline'}>{label}</span>
        {active && <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${mode === 'on' ? 'bg-sky-500' : 'bg-amber-500'}`}/>}
      </button>
    </HoverTooltip>
    <ExitGate open={open} ms={150}>
      <div
        role="menu"
        data-testid="session-superagent-menu"
        aria-label={L('SuperAgent 编排模式', 'SuperAgent Orchestration Mode')}
        data-placement="top-end"
        className="ui-popover absolute right-0 top-[calc(100%+6px)] z-50 w-64 max-w-[calc(100vw-1.5rem)] rounded-xl border border-zinc-200 bg-white p-1.5 shadow-[0_16px_48px_rgba(0,0,0,.16)]"
      >
        <div className="px-2.5 py-1 text-[11px] font-medium text-zinc-400">
          {L('SuperAgent 编排模式', 'SuperAgent Mode')}
        </div>
        {options.map(opt => {
          const selected = mode === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              data-testid={`session-superagent-opt-${opt.value}`}
              onClick={() => {
                setOpen(false);
                if (opt.value !== mode) onSelect(opt.value);
              }}
              className={`ui-press flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                selected ? 'bg-sky-50/80 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-100'
              }`}
            >
              <span className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border ${
                selected ? 'border-sky-600 bg-sky-600 text-white' : 'border-zinc-300 bg-white text-transparent'
              }`}>
                <Check size={10} strokeWidth={3}/>
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[12.5px] font-medium leading-4">{opt.title}</span>
                <span className="mt-0.5 block text-[11px] leading-4 text-zinc-500">{opt.desc}</span>
              </span>
            </button>
          );
        })}
      </div>
    </ExitGate>
  </div>;
}

/**
 * 会话标题栏的副屏开关。空副屏里直接展示可打开的面板类型。
 */
function PaneToggleButton({ open, onToggle }: { open: boolean; onToggle(): void }) {
  const L = useBi();
  return <IconButton label={open ? L("隐藏副屏", "Hide Side Pane") : L("显示副屏", "Show Side Pane")} active={open} onClick={onToggle}><PanelRight size={15}/></IconButton>;
}

type SessionMenuItem = { id: string; label: string; icon: ReactNode; trailing?: ReactNode; danger?: boolean; disabled?: boolean; mobileOnly?: boolean; onSelect(): void };
type SessionMenuGroup = { items: SessionMenuItem[] };
type MenuIndicatorTone = 'alert' | 'warning' | 'active';

const menuIndicatorDotClass: Record<MenuIndicatorTone, string> = {
  alert: 'bg-red-500',
  warning: 'bg-amber-500',
  active: 'bg-emerald-500'
};

/** 会话标题栏的 ⋯ 菜单：分组收纳所有会话级与主会话辅助操作，支持上下键、回车、Esc 与轻微状态点感知。 */
function SessionMenu({ groups, indicator, tooltip }: { groups: SessionMenuGroup[]; indicator?: MenuIndicatorTone; tooltip?: string }) {
  const L = useBi();
  const resolvedTooltip = tooltip ?? L("更多操作", "More Actions");
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  useDismissOnOutsidePointer(root, open, close);
  const visibleMenuItems = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])]
    .filter(item => item.offsetParent !== null);
  useEffect(() => {
    if (!open) return;
    visibleMenuItems()[0]?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); close(); trigger.current?.focus(); return; }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const items = visibleMenuItems();
      if (!items.length) return;
      event.preventDefault();
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = index < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1) : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);
  return <div ref={root} className="relative">
    <HoverTooltip content={open ? undefined : resolvedTooltip} hoverOnly>
      <button ref={trigger} type="button" aria-haspopup="menu" aria-expanded={open} aria-label={resolvedTooltip} onClick={() => setOpen(value => !value)} className={`ui-press relative grid h-8 w-8 place-items-center rounded-lg hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 ${open ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-500'}`}>
        <MoreHorizontal size={16}/>
        {indicator && <span aria-hidden="true" data-menu-indicator={indicator} className={`absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full ring-2 ring-canvas ${menuIndicatorDotClass[indicator]}`}/>}
      </button>
    </HoverTooltip>
    <ExitGate open={open} ms={150}>
      <div ref={menu} role="menu" aria-label={L("会话操作", "Session Actions")} data-placement="top-end" className="ui-popover absolute right-0 top-[calc(100%+6px)] z-50 w-72 max-w-[calc(100vw-1.5rem)] rounded-xl border border-zinc-200 bg-white p-1.5 shadow-[0_16px_48px_rgba(0,0,0,.16)]">
        {groups.map((group, index) => {
          const groupIsMobileOnly = group.items.every(item => item.mobileOnly);
          const allPrecedingMobileOnly = index > 0 && groups.slice(0, index).every(prev => prev.items.every(item => item.mobileOnly));
          return <div key={index} className={groupIsMobileOnly ? 'sm:hidden' : undefined}>
            {index > 0 && <div className={`my-1 border-t border-zinc-100 ${allPrecedingMobileOnly ? 'sm:hidden' : ''}`}/>}
            {group.items.map(item => <button key={item.id} type="button" role="menuitem" data-testid={`session-menu-item-${item.id}`} disabled={item.disabled} onClick={() => { close(); item.onSelect(); }} className={`ui-press h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13.5px] disabled:cursor-not-allowed disabled:opacity-40 ${item.mobileOnly ? 'flex sm:hidden' : 'flex'} ${item.danger ? 'text-red-600 hover:bg-red-50' : 'text-zinc-700 hover:bg-zinc-100'}`}>
              <span className={`shrink-0 ${item.danger ? 'text-red-500' : 'text-zinc-500'}`}>{item.icon}</span>
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.trailing}
            </button>)}
          </div>;
        })}
      </div>
    </ExitGate>
  </div>;
}

/**
 * 主会话专属的「更多」菜单桥接：单独订阅 useCompanion，避免便签轮询触发整条时间线重渲染。
 * 把退休/交接与便签墙辅助入口克制收进 ⋯ 菜单，并通过轻微状态点保持感知。
 */
function MainSessionMoreMenu({
  regularGroups,
  dangerGroups,
  baseIndicator,
  baseTooltip
}: {
  regularGroups: SessionMenuGroup[];
  dangerGroups: SessionMenuGroup[];
  baseIndicator?: MenuIndicatorTone;
  baseTooltip?: string;
}) {
  const L = useBi();
  const info = useCompanion();
  const retire = retireEntry({ isMain: true, handoff: info.lifecycle?.handoff });
  const attention = info.counts.needsUser + info.counts.planned + info.pendingDrafts;
  const retireLabel = retire.progress
    ? (info.lifecycle?.handoff?.state === 'proposed' ? L("查看交接提议", "View Handover Proposal") : L("查看交接进度", "View Handover Progress"))
    : L("提前退休并交接", "Retire & Hand Over Early");

  const mainGroup: SessionMenuGroup = {
    items: [
      {
        id: 'companion-notes',
        label: L("便签墙", "Sticky Wall"),
        icon: <StickyNote size={16}/>,
        ...(info.counts.open > 0 || info.pendingDrafts > 0
          ? {
            trailing: <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium tabular-nums ${info.counts.needsUser > 0 ? 'bg-red-100 text-red-700' : 'bg-zinc-100 text-zinc-500'}`}>
              {info.counts.open + info.pendingDrafts}
            </span>
          }
          : {}),
        onSelect: () => useCompanionStore.getState().toggleDrawer()
      },
      ...(retire.visible ? [{
        id: 'companion-retire',
        label: retireLabel,
        icon: <Sunset size={16}/>,
        ...(retire.progress ? { trailing: <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500"/> } : {}),
        onSelect: () => openRetireCeremony(retire, id => useCompanionStore.getState().openCeremony(id))
      } satisfies SessionMenuItem] : [])
    ]
  };

  const indicator: MenuIndicatorTone | undefined = info.counts.needsUser > 0
    ? 'alert'
    : (retire.progress || attention > 0)
      ? 'warning'
      : baseIndicator;

  const tooltip = info.counts.needsUser > 0
    ? L(`更多操作（${info.counts.needsUser} 件便签需要你）`, `More Actions (${info.counts.needsUser} notes need you)`)
    : retire.progress
      ? L(`更多操作（${retire.label}）`, `More Actions (${retire.label})`)
      : attention > 0
        ? L(`更多操作（${attention} 项待确认）`, `More Actions (${attention} pending)`)
        : baseTooltip;

  const allGroups = [...regularGroups, mainGroup, ...dangerGroups].filter(group => group.items.length > 0);
  return <SessionMenu groups={allGroups} indicator={indicator} tooltip={tooltip}/>;
}

export interface PhoneSessionCallbacks {
  keyboardOpen: boolean;
  scrollBottomNonce: number;
  onOpenSwitcher(): void;
  onOpenInboxTab(): void;
  onOpenSubpage(kind: 'terminal' | 'files' | 'raw'): void;
  onOpenLongPress(payload: MobileLongPressPayload): void;
  onToast(text: string, undo?: () => void): void;
}

const EMPTY_RECOVERIES: TaskRecoveryRecord[] = [];
const EMPTY_SELECTABLE_ITEMS: SelectableTraceItem[] = [];

/** 隔离本轮耗时 1s/30s 定时器到单节点叶子组件，避免每秒拖拽整棵 120 轮时间线重渲染。 */
const SessionHeaderElapsed = memo(function SessionHeaderElapsed({ task }: { task?: Task }) {
  const L = useBi();
  const tick = useElapsedNow(
    task?.status === 'running' || task?.status === 'queued',
    task?.status === 'running' ? 1_000 : 30_000
  );
  if (!task) return null;
  const text = elapsedText(resolveElapsed({
    state: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt
  }, tick));
  if (!text) return null;
  return (
    <span className="hidden shrink-0 items-center gap-1.5 lg:inline-flex">
      <span className="text-zinc-300">·</span>
      <HoverTooltip content={L("本轮执行耗时；刷新或重连后按服务端时间重新计算", "Current turn duration; recalculated from server timestamps after refresh or reconnect")}>
        <span className="tabular-nums">{text}</span>
      </HoverTooltip>
    </span>
  );
});

/** 隔离流式实时 TPS 的 1s 定时器到用量弹层叶子组件，流式期间不再每秒触发 SessionPane 全树重渲染。 */
const SessionLiveUsagePopover = memo(function SessionLiveUsagePopover({
  events,
  sessionBusy,
  ...rest
}: Omit<ComponentProps<typeof SessionAgentUsagePopover>, 'liveTps'> & {
  events?: DockEvent[];
  sessionBusy: boolean;
}) {
  const liveTpsTick = useElapsedNow(sessionBusy, 1_000);
  const liveStreamTps = useMemo(() => computeLiveStreamTps(events, liveTpsTick, sessionBusy), [events, liveTpsTick, sessionBusy]);
  return <SessionAgentUsagePopover {...rest} liveTps={liveStreamTps}/>;
});

function sameTimelineSectionShallow(a: TimelineSection, b: TimelineSection): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'event' && b.kind === 'event') {
    if (a.final !== b.final) return false;
    const ae = a.event;
    const be = b.event;
    if (ae === be) return true;
    if (ae.id !== be.id || ae.sequence !== be.sequence || ae.type !== be.type || ae.timestamp !== be.timestamp) return false;
    const aText = typeof ae.data.text === 'string' ? ae.data.text.length : -1;
    const bText = typeof be.data.text === 'string' ? be.data.text.length : -1;
    if (aText !== bText) return false;
    if (ae.data.status !== be.data.status || ae.data.message !== be.data.message || ae.data.resolvedVia !== be.data.resolvedVia) return false;
    return true;
  }
  if (a.kind === 'activity' && b.kind === 'activity') {
    if (
      a.id !== b.id
      || a.hasAnswer !== b.hasAnswer
      || a.taskStatus !== b.taskStatus
      || a.startedAt !== b.startedAt
      || a.completedAt !== b.completedAt
      || a.groups.length !== b.groups.length
    ) {
      return false;
    }
    const aLast = a.groups.at(-1);
    const bLast = b.groups.at(-1);
    if (aLast !== bLast) {
      if (!aLast || !bLast) return false;
      if (
        aLast.id !== bLast.id
        || aLast.completedAt !== bLast.completedAt
        || aLast.events.length !== bLast.events.length
      ) {
        return false;
      }
      const aEvt = aLast.events.at(-1);
      const bEvt = bLast.events.at(-1);
      if (aEvt !== bEvt) {
        if (!aEvt || !bEvt) return false;
        if (aEvt.id !== bEvt.id || aEvt.sequence !== bEvt.sequence || aEvt.data?.status !== bEvt.data?.status) return false;
        const aLen = typeof aEvt.data?.text === 'string' ? aEvt.data.text.length : -1;
        const bLen = typeof bEvt.data?.text === 'string' ? bEvt.data.text.length : -1;
        if (aLen !== bLen) return false;
      }
    }
    return true;
  }
  return false;
}

function sameTimelineTurnShallow(a: TimelineTurnGroup, b: TimelineTurnGroup): boolean {
  if (a === b) return true;
  if (a.turnId !== b.turnId || a.terminal !== b.terminal || a.sentAt !== b.sentAt || a.completedAt !== b.completedAt) return false;
  if (a.sections.length !== b.sections.length) return false;
  for (let i = 0; i < a.sections.length; i += 1) {
    if (!sameTimelineSectionShallow(a.sections[i]!, b.sections[i]!)) return false;
  }
  return true;
}

function sameRecoveryList(a: readonly TaskRecoveryRecord[], b: readonly TaskRecoveryRecord[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface MemoizedTimelineTurnProps {
  turn: TimelineTurnGroup;
  isLastTurn: boolean;
  sessionBusy: boolean;
  mountedAt: string;
  rowKeys: Map<string, string>;
  sentPromptByTaskId: Map<string, string>;
  recoveryByRecoveryTaskId: Map<string, TaskRecoveryRecord>;
  turnRecoveries: TaskRecoveryRecord[];
  usageTurn?: SessionUsageTurn;
  sessionId: string;
  sessionCwd: string;
  sessionModel?: string;
  sessionReasoningEffort?: string;
  modelsData?: AgentModelsResult;
  locale: Locale;
  outputLabel: string;
  secondary: boolean;
  liveTerminalActive: boolean;
  askDisabled: boolean;
  askDisabledReason?: string;
  recoveryDisabledReason?: string;
  effectiveAskUserQuestionEnabled: boolean;
  outputPluginRegistry: OutputPluginRegistry;
  enabledOutputPluginIds: ReadonlySet<string>;
  pluginInteractionsByKey: Map<string, unknown>;
  submittingPluginKey?: string;
  pluginSubmitErrors: Record<string, string>;
  resolvingHerderPermissionId?: string;
  submittingRecovery: { id: string; decision: 'resume' | 'dismiss' } | null;
  recoveryErrors: Record<string, string>;
  activeSearchMatch?: TimelineSearchMatch;
  shareSelectMode: boolean;
  turnSelectableItems: SelectableTraceItem[];
  selectedShareIds: Set<string>;
  selectedShareTotal: number;
  onToggleShareItem(sectionId: string): void;
  onToggleShareTurn(items: SelectableTraceItem[]): void;
  onInteractOutputPlugin: ComponentProps<typeof TimelineItem>['onInteractOutputPlugin'];
  onGenUiFollowUp: ComponentProps<typeof TimelineItem>['onGenUiFollowUp'];
  onOpenTerminal?: () => void;
  onResolveHerderPermission?: ComponentProps<typeof TimelineItem>['onResolveHerderPermission'];
  onDecideRecovery(recoveryId: string, decision: 'resume' | 'dismiss'): void;
  containOffscreen?: boolean;
}

/** 按轮次粒度 memo 化的时间线单元：流式输出仅更新末轮，120+ 历史轮次 O(1) 跳过 React 协调与派生计算。 */
const MemoizedTimelineTurn = memo(function MemoizedTimelineTurn({
  turn,
  isLastTurn,
  sessionBusy,
  mountedAt,
  rowKeys,
  sentPromptByTaskId,
  recoveryByRecoveryTaskId,
  turnRecoveries,
  usageTurn,
  sessionId,
  sessionCwd,
  sessionModel,
  sessionReasoningEffort,
  modelsData,
  locale,
  outputLabel,
  secondary,
  liveTerminalActive,
  askDisabled,
  askDisabledReason,
  recoveryDisabledReason,
  effectiveAskUserQuestionEnabled,
  outputPluginRegistry,
  enabledOutputPluginIds,
  pluginInteractionsByKey,
  submittingPluginKey,
  pluginSubmitErrors,
  resolvingHerderPermissionId,
  submittingRecovery,
  recoveryErrors,
  activeSearchMatch,
  shareSelectMode,
  turnSelectableItems,
  selectedShareIds,
  selectedShareTotal,
  onToggleShareItem,
  onToggleShareTurn,
  onInteractOutputPlugin,
  onGenUiFollowUp,
  onOpenTerminal,
  onResolveHerderPermission,
  onDecideRecovery,
  containOffscreen = false
}: MemoizedTimelineTurnProps) {
  const L = useBi();
  const time = turnTimeBadge(turn);
  let turnUserText: string | undefined;
  let turnFirstTaskId: string | undefined;
  for (const section of turn.sections) {
    if (section.kind === 'event') {
      if (!turnFirstTaskId && typeof section.event.data?.taskId === 'string') {
        turnFirstTaskId = section.event.data.taskId;
      }
      if (!turnUserText && section.event.type === 'text' && section.event.data?.role === 'user' && typeof section.event.data.text === 'string') {
        turnUserText = section.event.data.text;
      }
      if (turnFirstTaskId && turnUserText) break;
    }
  }
  const turnSentPrompt = turnFirstTaskId ? sentPromptByTaskId.get(turnFirstTaskId) : undefined;
  const turnPaperRef = extractTurnPaperRef(turnUserText) ?? extractTurnPaperRef(turnSentPrompt);

  const turnExportable = turnSelectableItems.length > 0;
  const turnAllSelected = shareSelectMode && turnExportable && turnSelectableItems.every(item => selectedShareIds.has(item.id));
  const turnSelectedCount = shareSelectMode && turnExportable
    ? turnSelectableItems.filter(item => selectedShareIds.has(item.id)).length
    : 0;

  const turnModel = (usageTurn?.model?.trim() || undefined)
    ?? (sessionModel?.trim() || undefined)
    ?? (modelsData?.defaultModel?.trim() || undefined);
  const modelChangedFromSession = Boolean(usageTurn?.model?.trim() && sessionModel?.trim() && usageTurn.model.trim() !== sessionModel.trim());
  const turnReasoningEffort = modelChangedFromSession
    ? undefined
    : (sessionReasoningEffort?.trim() || undefined) ?? (modelsData?.defaultReasoningEffort?.trim() || undefined);
  const turnExecutionMeta = time
    ? formatTurnExecutionMeta({
        model: turnModel,
        reasoningEffort: turnReasoningEffort,
        models: modelsData?.models,
        reasoningEfforts: modelsData?.reasoningEfforts,
        locale
      })
    : undefined;

  const renderSelectableSection = (
    sectionId: string,
    exportable: boolean,
    content: ReactNode,
    checkboxAlignClass = 'mt-1.5',
    centerCheckbox = false
  ) => {
    if (!shareSelectMode || !exportable) return content;
    const checked = selectedShareIds.has(sectionId);
    const dimmed = selectedShareTotal > 0 && !checked;
    return (
      <div
        data-testid={`timeline-selectable-row-${sectionId}`}
        data-selected={checked ? 'true' : 'false'}
        onClick={event => {
          if (event.target instanceof Element && event.target.closest('button, a, input, textarea, summary, [data-timeline-disclosure]')) {
            return;
          }
          if (window.getSelection()?.toString()) return;
          onToggleShareItem(sectionId);
        }}
        className={`group/select relative my-0.5 -mx-3 flex cursor-pointer ${centerCheckbox ? 'items-center' : 'items-start'} gap-3 rounded-xl px-3 py-1.5 transition-[background-color,opacity] duration-150 ${
          checked
            ? 'bg-zinc-900/[0.028] hover:bg-zinc-900/[0.045]'
            : dimmed
              ? 'opacity-55 hover:bg-zinc-900/[0.02] hover:opacity-95'
              : 'hover:bg-zinc-900/[0.025]'
        }`}
      >
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          aria-label={checked ? L('取消勾选此项', 'Deselect item') : L('勾选此项加入图片导出', 'Select item to export as image')}
          data-testid={`timeline-select-checkbox-${sectionId}`}
          onClick={event => {
            event.stopPropagation();
            onToggleShareItem(sectionId);
          }}
          className={`${centerCheckbox ? '' : checkboxAlignClass} grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full border-[1.5px] transition-all duration-150 ${
            checked
              ? 'border-accent bg-accent text-accent-fg shadow-[0_1px_2px_rgba(0,0,0,.14)]'
              : 'border-zinc-300 bg-[rgb(var(--bg))] text-transparent group-hover/select:border-zinc-500'
          }`}
        >
          <Check size={10.5} strokeWidth={3}/>
        </button>
        <div className="min-w-0 flex-1">{content}</div>
      </div>
    );
  };

  const lastSection = turn.sections.at(-1);

  return (
    <div>
      {shareSelectMode && turnSelectableItems.length > 1 && (
        <div className="mb-1 -mx-3 mt-1 flex items-center gap-2.5 px-3">
          <button
            type="button"
            role="checkbox"
            aria-checked={turnAllSelected}
            data-testid={`timeline-select-turn-${turn.turnId}`}
            onClick={() => onToggleShareTurn(turnSelectableItems)}
            className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors ${
              turnAllSelected
                ? 'bg-zinc-900/[0.055] text-zinc-700 hover:bg-zinc-900/[0.09]'
                : turnSelectedCount > 0
                  ? 'bg-zinc-100/80 text-zinc-600 hover:bg-zinc-200/70'
                  : 'text-zinc-400 hover:bg-zinc-100/80 hover:text-zinc-700'
            }`}
          >
            <span
              aria-hidden="true"
              className={`grid h-3.5 w-3.5 place-items-center rounded-full border transition-colors ${
                turnAllSelected
                  ? 'border-accent bg-accent text-accent-fg'
                  : turnSelectedCount > 0
                    ? 'border-accent/60 bg-accent/15 text-accent'
                    : 'border-zinc-300 bg-[rgb(var(--bg))] text-transparent'
              }`}
            >
              <Check size={9} strokeWidth={3}/>
            </span>
            <span className="tabular-nums">
              {turnAllSelected
                ? L(`已选本轮 (${turnSelectedCount}/${turnSelectableItems.length})`, `Turn selected (${turnSelectedCount}/${turnSelectableItems.length})`)
                : turnSelectedCount > 0
                  ? L(`本轮已选 ${turnSelectedCount}/${turnSelectableItems.length}`, `${turnSelectedCount}/${turnSelectableItems.length} in turn`)
                  : L('选择本轮', 'Select turn')}
            </span>
          </button>
          <span aria-hidden="true" className="h-px flex-1 bg-zinc-200/60"/>
        </div>
      )}
      <TimelineTurn turnId={turn.turnId} time={time} executionMeta={turnExecutionMeta} containOffscreen={containOffscreen}>
        {turn.sections.map(section => {
          const selectionId = sectionSelectionId(section);
          const exportable = isExportableSection(section);
          if (section.kind === 'event') {
            const itemKey = timelineRowKey(section.event, rowKeys);
            const isSearchActive = activeSearchMatch?.itemKey === itemKey;
            const taskId = typeof section.event.data.taskId === 'string' ? section.event.data.taskId : undefined;
            const isUserLike = section.event.type === 'text' && section.event.data.role === 'user';
            const rawMessageText = typeof section.event.data.text === 'string' ? section.event.data.text : '';
            const itemNode = (
              <MessageContextBoundary
                role={isUserLike ? 'user' : 'assistant'}
                rawMarkdown={rawMessageText}
                turnId={turn.turnId}
                sectionId={selectionId}
                exportable={exportable}
              >
                <div data-search-item-key={itemKey} data-search-active={isSearchActive ? 'true' : undefined} className={isSearchActive ? 'ui-search-active-item' : undefined}>
                  <InlineErrorBoundary scope="timeline-item" resetKey={itemKey} rawFallbackText={rawMessageText}>
                    <TimelineItem
                      event={section.event}
                      sentPrompt={taskId ? sentPromptByTaskId.get(taskId) : undefined}
                      turnPaperId={turnPaperRef?.paperId}
                      turnPaperTitle={turnPaperRef?.paperTitle}
                      turnPaperPath={turnPaperRef?.paperPath}
                      recoveryRecord={taskId ? recoveryByRecoveryTaskId.get(taskId) : undefined}
                      final={section.final}
                      streaming={isStreamingSection(section, sessionBusy, isLastTurn && section === lastSection)}
                      replay={section.event.timestamp < mountedAt}
                      assistantLabel={outputLabel}
                      sessionId={sessionId}
                      askUserQuestionXmlEnabled={effectiveAskUserQuestionEnabled}
                      outputPluginRegistry={outputPluginRegistry}
                      enabledOutputPluginIds={enabledOutputPluginIds}
                      pluginInteractionsByKey={pluginInteractionsByKey}
                      submittingPluginKey={submittingPluginKey}
                      pluginSubmitErrors={pluginSubmitErrors}
                      askDisabled={askDisabled}
                      askDisabledReason={askDisabledReason}
                      onInteractOutputPlugin={onInteractOutputPlugin}
                      onGenUiFollowUp={onGenUiFollowUp}
                      sessionCwd={sessionCwd}
                      onOpenLiveTerminal={!secondary ? onOpenTerminal : undefined}
                      onResolveHerderPermission={!secondary && !askDisabled ? onResolveHerderPermission : undefined}
                      resolvingHerderPermissionId={resolvingHerderPermissionId}
                      liveTerminalActive={!secondary && liveTerminalActive}
                    />
                  </InlineErrorBoundary>
                </div>
              </MessageContextBoundary>
            );
            return <div key={itemKey}>{renderSelectableSection(selectionId, exportable, itemNode, isUserLike ? '' : 'mt-1', isUserLike)}</div>;
          }
          const isSearchActive = activeSearchMatch?.itemKey === section.id;
          const activityNode = (
            <div data-search-item-key={section.id} data-search-active={isSearchActive ? 'true' : undefined} className={isSearchActive ? 'ui-search-active-item' : undefined}>
              <InlineErrorBoundary scope="activity-panel" resetKey={section.id}>
                <ActivityPanel groups={section.groups} replay={Boolean(section.startedAt && section.startedAt < mountedAt)} sessionId={sessionId} hasAnswer={section.hasAnswer} taskStatus={section.taskStatus} ongoing={isTurnOngoing(section, sessionBusy)} modelLabel={outputLabel} startedAt={section.startedAt} completedAt={section.completedAt} forceOpen={isSearchActive} activeStepId={isSearchActive ? activeSearchMatch?.stepId : undefined} askUserQuestionXmlEnabled={effectiveAskUserQuestionEnabled} outputPluginRegistry={outputPluginRegistry} enabledOutputPluginIds={enabledOutputPluginIds} onOpenLiveTerminal={!secondary ? onOpenTerminal : undefined} genUiFollowUpDisabled={askDisabled} genUiFollowUpDisabledReason={askDisabledReason} onGenUiFollowUp={onGenUiFollowUp}/>
              </InlineErrorBoundary>
            </div>
          );
          return <div key={section.id}>{renderSelectableSection(selectionId, exportable, activityNode, 'mt-3')}</div>;
        })}
      </TimelineTurn>
      {turnRecoveries.map(rec => (
        <TaskRecoveryConfirmCard
          key={rec.id}
          record={rec}
          disabled={askDisabled}
          disabledReason={recoveryDisabledReason}
          submittingDecision={submittingRecovery?.id === rec.id ? submittingRecovery.decision : null}
          error={recoveryErrors[rec.id]}
          onDecide={onDecideRecovery}
        />
      ))}
    </div>
  );
}, (prev, next) => {
  if (!sameTimelineTurnShallow(prev.turn, next.turn)) return false;
  if (prev.isLastTurn !== next.isLastTurn) return false;
  if ((prev.isLastTurn || next.isLastTurn) && prev.sessionBusy !== next.sessionBusy) return false;
  if (prev.activeSearchMatch !== next.activeSearchMatch) return false;
  if (prev.shareSelectMode !== next.shareSelectMode) return false;
  if (next.shareSelectMode) {
    if (prev.selectedShareIds !== next.selectedShareIds || prev.selectedShareTotal !== next.selectedShareTotal || prev.turnSelectableItems !== next.turnSelectableItems) {
      return false;
    }
  }
  if (!sameRecoveryList(prev.turnRecoveries, next.turnRecoveries)) return false;
  if (next.turnRecoveries.length > 0 && (prev.submittingRecovery !== next.submittingRecovery || prev.recoveryErrors !== next.recoveryErrors)) {
    return false;
  }
  return prev.mountedAt === next.mountedAt
    && prev.rowKeys === next.rowKeys
    && prev.sentPromptByTaskId === next.sentPromptByTaskId
    && prev.recoveryByRecoveryTaskId === next.recoveryByRecoveryTaskId
    && prev.usageTurn === next.usageTurn
    && prev.sessionId === next.sessionId
    && prev.sessionCwd === next.sessionCwd
    && prev.sessionModel === next.sessionModel
    && prev.sessionReasoningEffort === next.sessionReasoningEffort
    && prev.modelsData === next.modelsData
    && prev.locale === next.locale
    && prev.outputLabel === next.outputLabel
    && prev.secondary === next.secondary
    && prev.liveTerminalActive === next.liveTerminalActive
    && prev.askDisabled === next.askDisabled
    && prev.askDisabledReason === next.askDisabledReason
    && prev.effectiveAskUserQuestionEnabled === next.effectiveAskUserQuestionEnabled
    && prev.outputPluginRegistry === next.outputPluginRegistry
    && prev.enabledOutputPluginIds === next.enabledOutputPluginIds
    && prev.pluginInteractionsByKey === next.pluginInteractionsByKey
    && prev.submittingPluginKey === next.submittingPluginKey
    && prev.pluginSubmitErrors === next.pluginSubmitErrors
    && prev.resolvingHerderPermissionId === next.resolvingHerderPermissionId
    && prev.onOpenTerminal === next.onOpenTerminal
    && prev.containOffscreen === next.containOffscreen;
});

export const SessionPane = memo(function SessionPane({ session, agent, pane, onOpenSidebar, paneOpen, onTogglePane, onOpenTerminal, liveTerminalActive = false, onOpenRawLog, btwEnabled = false, btwTriggerPrefix = DEFAULT_SIDE_CHAT_TRIGGER_PREFIX, askUserQuestionXmlEnabled = true, outputPluginItems, outputPluginsGlobalConfig, outputPluginRegistry = defaultOutputPluginRegistry, onSideChat, phoneCallbacks }: {
  session: Session;
  agent?: Agent;
  pane: PaneKind;
  onOpenSidebar(): void;
  paneOpen?: boolean;
  onTogglePane?(): void;
  onOpenTerminal?(): void;
  liveTerminalActive?: boolean;
  onOpenRawLog?(sessionId: string): void;
  btwEnabled?: boolean;
  btwTriggerPrefix?: string;
  askUserQuestionXmlEnabled?: boolean;
  outputPluginItems?: OutputPluginCatalogItem[];
  outputPluginsGlobalConfig?: OutputPluginsGlobalConfig;
  outputPluginRegistry?: OutputPluginRegistry;
  onSideChat?(source: Session, options?: { initialPrompt?: string; fromBtw?: boolean }): Promise<void> | void;
  phoneCallbacks?: PhoneSessionCallbacks;
}) {
  const L = useBi();
  const t = useT();
  const locale = useLocale();
  const qc = useQueryClient();
  const isPhoneShell = useActiveShellMode() === 'phone' && Boolean(phoneCallbacks);
  const resolvedTheme = useResolvedTheme();
  const companionName = useCompanionName(session.customTitle);
  const setSession = useDockStore(store => store.setSession);
  const closeTab = useDockStore(store => store.closeTab);
  const secondary = pane === 'secondary';
  const [prompt, setPrompt] = useState(() => loadSessionDraft(getBrowserDraftStorage(), session.id)); const [composerReferences, setComposerReferences] = useState<ComposerReference[]>([]); const [quoteDrafts, setQuoteDrafts] = useState<QuoteDraft[]>(() => loadComposerContext(session.id).drafts); const [workstreamMentions, setWorkstreamMentions] = useState<WorkstreamMention[]>(() => loadComposerContext(session.id).mentions); const [quoteFlashId, setQuoteFlashId] = useState<string>(); const [activeAnnotationId, setActiveAnnotationId] = useState<string>(); const [focusQuoteRequest, setFocusQuoteRequest] = useState<{ id: string; nonce: number }>(); const hasManualQuoteOrderRef = useRef(false); const [paperQuote, setPaperQuote] = useState<PaperQuotePayload>(); const [sendMode, setSendMode] = useState<SendMode>('queue');
  const composerContextSessionRef = useRef(session.id);
  useEffect(() => {
    if (composerContextSessionRef.current === session.id) return;
    composerContextSessionRef.current = session.id;
    const stored = loadComposerContext(session.id);
    setQuoteDrafts(stored.drafts);
    setWorkstreamMentions(stored.mentions);
    setActiveAnnotationId(undefined);
    setFocusQuoteRequest(undefined);
    hasManualQuoteOrderRef.current = false;
    setPaperQuote(undefined);
  }, [session.id]);
  useEffect(() => {
    if (activeAnnotationId && !quoteDrafts.some(item => item.id === activeAnnotationId)) {
      setActiveAnnotationId(undefined);
    }
    if (quoteDrafts.length === 0) {
      hasManualQuoteOrderRef.current = false;
    }
  }, [activeAnnotationId, quoteDrafts]);
  useEffect(() => { saveComposerContext(session.id, quoteDrafts, workstreamMentions); }, [session.id, quoteDrafts, workstreamMentions]);
  const quotedExcerpts = useMemo(() => new Set(quoteDrafts.map(item => item.excerpt)), [quoteDrafts]);
  const [optimisticMessages, setOptimisticMessages] = useState<OptimisticMessage[]>(() => [
    ...(useDockStore.getState().pendingSessionMessages[session.id] ?? [])
  ]);
  const pendingSessionMessages = useDockStore(store => store.pendingSessionMessages[session.id]);
  useEffect(() => {
    if (!pendingSessionMessages?.length) return;
    setOptimisticMessages(current => mergePendingOptimisticMessages(current, pendingSessionMessages));
    useDockStore.getState().clearPendingSessionMessages(session.id);
  }, [pendingSessionMessages, session.id]);
  const [optimisticPluginInteractions, setOptimisticPluginInteractions] = useState<Record<string, OptimisticPluginInteraction>>({});
  const [submittingPluginKey, setSubmittingPluginKey] = useState<string>();
  const [pluginSubmitErrors, setPluginSubmitErrors] = useState<Record<string, string>>({});
  const [heldSteeringTaskId, setHeldSteeringTaskId] = useState<string>();
  const steerInFlight = useRef(false);
  useEffect(() => {
    steerInFlight.current = false;
    setHeldSteeringTaskId(undefined);
    setOptimisticPluginInteractions({});
    setSubmittingPluginKey(undefined);
    setPluginSubmitErrors({});
  }, [session.id]);
  const [actionError, setActionError] = useState<string>(); const [archiveConfirm, setArchiveConfirm] = useState(false); const [mainArchiveBlocked, setMainArchiveBlocked] = useState(false); const [releaseConfirm, setReleaseConfirm] = useState(false);
  useEffect(() => { setReleaseConfirm(false); }, [session.id]);
  const composerTextarea = useRef<ComposerEditorHandle>(null);
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  // 发送/失败恢复都以编辑器当前文档为准：受控 prompt 比编辑器晚 200ms 才更新。
  const readLiveDraft = () => composerTextarea.current?.getValue() ?? promptRef.current;
  // 这个面板是不是主会话（小猫）。只订阅主会话 id，不随便签轮询重渲染。
  const mainSessionId = useMainSessionId();
  const isMain = session.id === mainSessionId;
  const isRemoteSession = isRemoteNodeId(session.nodeId);
  const isRemoteNodeOffline = Boolean(isRemoteSession && (session.nodeOffline || session.nodeStale));
  const [testingOfflineNode, setTestingOfflineNode] = useState(false);
  const recheckRemoteNode = useCallback(async () => {
    if (!session.nodeId) return;
    setTestingOfflineNode(true);
    try {
      const result = await api.testNode(session.nodeId);
      void qc.invalidateQueries({ queryKey: NODES_QUERY_KEY });
      void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
      if (result.ok) {
        syncToastRef.current.show(L(`节点「${result.node.name}」已恢复在线`, `Node "${result.node.name}" is back online`), 'success');
      } else {
        syncToastRef.current.show(result.error ?? L('节点仍处于离线状态', 'Node is still offline'), 'error');
      }
    } catch (error) {
      syncToastRef.current.show(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      setTestingOfflineNode(false);
    }
  }, [L, qc, session.nodeId]);
  const isAncestorMain = useIsAncestorMainSession(session.id);
  const adoptState = useSessionAdoptState(session);
  const companionNav = useCompanionNav();
  const orchestratorMode: SessionOrchestratorMode = isMain ? 'on' : (session.orchestratorMode ?? 'off');
  const isWorkerSession = !isMain && ((session.orchestrationDepth ?? 0) >= 1 || Boolean(adoptState.task));
  const canToggleSuperagent = !isMain && !session.archivedAt && !adoptState.isInternal && !adoptState.isAncestorMain && !isWorkerSession;
  const selectOwnedTasks = useCallback(
    (state: AssistantState) => {
      const matched = state.tasks.filter(task => !task.archivedAt && task.ownerSessionId === session.id);
      return matched.length ? matched : EMPTY_OWNED_TASKS;
    },
    [session.id]
  );
  const ownedTasks = useQuery({
    queryKey: ['assistant-state'],
    queryFn: api.assistantState,
    retry: shouldRetryAssistantState,
    staleTime: 5_000,
    enabled: !isMain,
    select: selectOwnedTasks
  }).data ?? EMPTY_OWNED_TASKS;
  const ownedRunningCount = useMemo(() => ownedTasks.filter(task => task.state === 'running').length, [ownedTasks]);
  const [switchingOrchestrator, setSwitchingOrchestrator] = useState(false);
  const orchestratorSwitchVersionRef = useRef(0);
  const orchestratorSwitchInFlightRef = useRef(false);
  // 主会话被归档，或者恢复时 Agent 没起来留下 stopped/failed，都要能从这里重试；
  // 否则归档标记清掉后横幅就消失，输入框却还是禁用，仍然是个死角。
  const mainNeedsRestart = isMain && (Boolean(session.archivedAt) || session.state === 'stopped' || session.state === 'failed');
  const herdrBlockedKind = session.engineMeta?.blocked
    ? classifyHerderBlockedKind(undefined, session.engineMeta.blockedReason)
    : undefined;
  // 便签上的「问问它」：把便签带进主会话输入框，接着聚焦。
  const mainDraft = useCompanionStore(store => (isMain && !secondary ? store.mainDraft : undefined));
  const injectedDraft = useDockStore(store => store.sessionDrafts[session.id]);
  const paperDispatch = useDockStore(store => (!secondary ? store.paperDispatches[session.id] : undefined));
  useEffect(() => {
    if (!mainDraft) return;
    setPrompt(current => current.trim() ? `${current.trimEnd()}\n\n${mainDraft.text}` : mainDraft.text);
    useCompanionStore.getState().consumeMainDraft();
    requestAnimationFrame(() => composerTextarea.current?.focus());
  }, [mainDraft]);
  useEffect(() => {
    if (!injectedDraft) return;
    setPrompt(current => current.trim() ? `${current.trimEnd()}\n\n${injectedDraft}` : injectedDraft);
    useDockStore.getState().clearSessionDraft(session.id);
    requestAnimationFrame(() => composerTextarea.current?.focus());
  }, [injectedDraft, session.id]);

  // 增量拉取是 append-only，无法修正已缓存的过期条目；focus 之后的那次拉取改走自愈：
  // 重拉缓存里最后一轮并整段替换（见 healBoundary），不再重拉整段历史。
  // 首次打开未命中缓存的会话走尾部分页接口（compact=timeline&tailTurns=30），避免超长会话首屏阻塞。
  const healNextFetch = useHealOnFocus();
  const [olderHistory, setOlderHistory] = useState<OlderHistoryState>(
    () => olderHistoryBySessionCache.get(session.id) ?? DEFAULT_OLDER_HISTORY
  );
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const loadingOlderHistoryRef = useRef(false);
  const pendingSearchHistoryLoadRef = useRef(false);
  const searchLoadAbortRef = useRef<AbortController | null>(null);
  const locateAnnotationAbortRef = useRef<AbortController | null>(null);
  const [visibleTurnCount, setVisibleTurnCount] = useState(INITIAL_VISIBLE_TURNS);
  const anchoredFirstVisibleTurnIdRef = useRef<string | null>(null);
  const [detachedWindow, setDetachedWindow] = useState<DetachedHistoryWindow | null>(null);
  const detachedWindowRef = useRef<DetachedHistoryWindow | null>(null);
  detachedWindowRef.current = detachedWindow;
  const jumpControllerRef = useRef(createJumpRequestController());
  const detachedPagingAbortRef = useRef<AbortController | null>(null);
  const detachedPagingDirectionRef = useRef<'before' | 'after' | null>(null);
  const detachedEntryLiveSeqRef = useRef(0);
  const lastHandledJumpEpochRef = useRef(0);
  const prependScrollAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const activeSessionIdRef = useRef(session.id);
  activeSessionIdRef.current = session.id;
  useEffect(() => {
    loadingOlderHistoryRef.current = false;
    pendingSearchHistoryLoadRef.current = false;
    searchLoadAbortRef.current?.abort();
    searchLoadAbortRef.current = null;
    locateAnnotationAbortRef.current?.abort();
    locateAnnotationAbortRef.current = null;
    setLoadingOlderHistory(false);
    setOlderHistory(olderHistoryBySessionCache.get(session.id) ?? DEFAULT_OLDER_HISTORY);
    setVisibleTurnCount(INITIAL_VISIBLE_TURNS);
    anchoredFirstVisibleTurnIdRef.current = null;
    jumpControllerRef.current.cancel();
    detachedPagingAbortRef.current?.abort();
    detachedPagingAbortRef.current = null;
    detachedPagingDirectionRef.current = null;
    setDetachedWindow(null);
    detachedEntryLiveSeqRef.current = 0;
    lastHandledJumpEpochRef.current = 0;
    prependScrollAnchorRef.current = null;
  }, [session.id]);

  // 组件卸载时取消所有在途分页、跳窗与批注定位请求，防止游离回调更新状态。
  useEffect(() => () => {
    searchLoadAbortRef.current?.abort();
    searchLoadAbortRef.current = null;
    locateAnnotationAbortRef.current?.abort();
    locateAnnotationAbortRef.current = null;
    jumpControllerRef.current.cancel();
    detachedPagingAbortRef.current?.abort();
    detachedPagingAbortRef.current = null;
    detachedPagingDirectionRef.current = null;
  }, []);

  // 全量轻量轮次索引（基于服务端 session_turns 旁挂表 + 懒回填；旧版服务端返回 null 自动降级回 v1）。
  const turnsIndexQuery = useQuery({
    queryKey: ['turns-index', session.id],
    queryFn: ({ signal }) => api.turnsIndex(session.id, signal),
    enabled: !isRemoteNodeOffline,
    staleTime: 15_000,
    retry: false
  });

  const events = useQuery({
    queryKey: ['events', session.id],
    queryFn: async ({ queryKey }) => {
      const sessionId = queryKey[1] as string;
      const heal = healNextFetch.current;
      healNextFetch.current = false;
      try {
        const cached = qc.getQueryData<DockEvent[]>(queryKey) ?? [];
        const after = heal
          ? healBoundary(cached)
          : cached.reduce((max, event) => (typeof event.sequence === 'number' && Number.isFinite(event.sequence) ? Math.max(max, event.sequence) : max), 0);
        // 无论是否由重聚焦自愈触发，只要 after === 0（首次进入或缓存被 GC 清空），一律走尾部分页接口并刷新 olderHistory（SF-6）。
        if (!after) {
          const page = await api.eventsTimelinePage(sessionId, { tailTurns: INITIAL_SERVER_TAIL_TURNS });
          const loadedUserTurns = countUserTurnsInEvents(page.events);
          const nextMeta: OlderHistoryState = {
            hasMore: page.hasMore,
            oldestSequence: page.oldestSequence,
            totalTurns: page.totalTurns,
            totalEvents: page.totalEvents,
            unloadedTurns: page.hasMore ? Math.max(0, page.totalTurns - loadedUserTurns) : 0
          };
          rememberOlderHistory(sessionId, nextMeta);
          if (activeSessionIdRef.current === sessionId) {
            setOlderHistory(nextMeta);
          }
          const snapshotMaxSeq = page.events.reduce((max, event) => Math.max(max, event.sequence), page.newestSequence ?? 0);
          // 同步清理 SSE 缓冲队列中已被快照覆盖的未 flush 分片，防止下一帧 rAF 把逐片末段覆写到合并正文上（MF-3）。
          notifyEventSnapshotApplied(sessionId, snapshotMaxSeq);
          const live = qc.getQueryData<DockEvent[]>(queryKey) ?? cached;
          return replaceEventTail(live, 0, page.events);
        }
        const fresh = await api.eventsTimeline(sessionId, after);
        const snapshotMaxSeq = fresh.reduce((max, event) => Math.max(max, event.sequence), 0);
        if (snapshotMaxSeq > 0) {
          notifyEventSnapshotApplied(sessionId, snapshotMaxSeq);
        }
        const live = qc.getQueryData<DockEvent[]>(queryKey) ?? cached;
        // compact=timeline 会合并连续分片：所有增量/自愈 refetch 均统一按区间走 replaceEventTail，消除重复与末片覆写（MF-3）。
        return replaceEventTail(live, after, fresh);
      } catch (error) {
        // 自愈拉取若瞬时失败，恢复 heal 标志供 TanStack retry 或下次 refetch 继续执行区间自愈，避免退化为纯追加漏掉终态更新。
        if (heal && activeSessionIdRef.current === sessionId) {
          healNextFetch.current = true;
        }
        throw error;
      }
    },
    enabled: !isRemoteNodeOffline,
    retry: isRemoteNodeOffline ? false : 2
  });
  // 首帧即处于 events 加载中时（路由骨架屏刚撤掉、或切到一个还没有缓存的会话），
  // 不要让骨架屏和后续内容各自再播一次入场动画：骨架先淡出、内容再淡入，中间会露出空帧，
  // 看起来就是加载结束后的「闪一下」。这里记录挂载时的加载态，后续渲染沿用静态样式。
  // 用 isPending（还没有任何 events 数据），与骨架屏判定保持一致；离线 paused 时 isLoading 为 false。
  const enteredWhileEventsLoading = useRef(events.isPending).current;
  const sessionBusy = busyStates.has(session.state);
  // 列表接口为瘦身仅带 systemPrompt 前缀；仅当截断标记为真时，为当前打开的单个会话按需补全完整 systemPrompt。
  const fullSessionDetail = useQuery({
    queryKey: ['session-detail', session.id],
    queryFn: () => api.session(session.id),
    enabled: Boolean(session.systemPromptTruncated) && !isRemoteNodeOffline,
    staleTime: 60_000,
    refetchOnWindowFocus: false
  });
  const effectiveSystemPrompt = fullSessionDetail.data?.systemPrompt ?? session.systemPrompt;
  // 轮询请求可能先发出、后返回，把已经切成 running 的任务又写回 queued（见 task-snapshots.ts）。
  // 归档会话已只读停止轮询；空闲会话放宽至 15s（运行中 2s，且服务端支持 ETag/304 零字节返回 + SSE 实时推进）。
  const tasks = useQuery({
    queryKey: ['tasks', session.id],
    queryFn: () => fetchTaskSnapshot(() => qc.getQueryData<Task[]>(['tasks', session.id]), () => api.tasks(session.id)),
    enabled: !isRemoteNodeOffline,
    refetchInterval: (isRemoteNodeOffline || Boolean(session.archivedAt)) ? false : (sessionBusy ? 2_000 : 15_000),
    refetchIntervalInBackground: !isRemoteNodeOffline && !session.archivedAt && sessionBusy
  });
  const systemCapabilities = useQuery({ queryKey: ['system-capabilities'], queryFn: api.systemCapabilities, staleTime: 300_000 });
  const localOpenEligibility = evaluateLocalOpenEligibility({
    nodeId: session.nodeId,
    sshHost: session.sshHost,
    cwd: session.cwd,
    accessKind: systemCapabilities.data?.accessKind,
    requireCwd: false
  });
  const canQueryLocalOpeners = systemCapabilities.data !== undefined && systemCapabilities.data.accessKind !== 'session';
  const systemOpeners = useSystemOpeners(canQueryLocalOpeners);
  const preferredOpenerId = usePreferredOpenerId();
  const activeLocalOpener = useMemo(() => {
    const workspaceEligibility = evaluateLocalOpenEligibility({
      nodeId: session.nodeId,
      sshHost: session.sshHost,
      cwd: session.cwd,
      accessKind: systemCapabilities.data?.accessKind
    });
    if (!workspaceEligibility.allowed || !systemOpeners.data) return undefined;
    return resolvePreferredOpener(systemOpeners.data, preferredOpenerId);
  }, [session.nodeId, session.sshHost, session.cwd, systemCapabilities.data?.accessKind, systemOpeners.data, preferredOpenerId]);
  const paperReadingAllowed = usePaperReadingAllowed();
  const syncToast = useToast();
  const syncToastRef = useRef(syncToast);
  syncToastRef.current = syncToast;
  // 切换模型与思考深度采用「乐观更新 + 序列号 last-write-wins + 失败回滚 & Toast + 完成微反馈」：
  // 连续快切时旧请求晚到绝不覆盖新选择，且切换进行中不提前触发未预热的 /models 重查。
  const [pendingModel, setPendingModel] = useState<string>();
  const [pendingReasoningEffort, setPendingReasoningEffort] = useState<string>();
  const [modelJustSwitched, setModelJustSwitched] = useState(false);
  const [reasoningJustSwitched, setReasoningJustSwitched] = useState(false);
  const [switchingPluginId, setSwitchingPluginId] = useState<string>();
  const [pluginsJustSwitched, setPluginsJustSwitched] = useState(false);
  const modelSwitchLaneRef = useRef(createSessionConfigSwitchLane());
  const reasoningSwitchLaneRef = useRef(createSessionConfigSwitchLane());
  const pluginSwitchVersionRef = useRef(0);
  const pluginSwitchInFlightRef = useRef(false);
  const modelSavedTimerRef = useRef<number | undefined>(undefined);
  const reasoningSavedTimerRef = useRef<number | undefined>(undefined);
  const pluginSavedTimerRef = useRef<number | undefined>(undefined);

  const effectivePluginCatalog = useMemo<OutputPluginCatalogItem[]>(
    () => (outputPluginItems?.length ? outputPluginItems : buildFallbackOutputPluginCatalogItems()),
    [outputPluginItems]
  );
  const effectiveGlobalPluginsConfig = useMemo<OutputPluginsGlobalConfig>(
    () => buildEffectiveGlobalPluginsConfig(effectivePluginCatalog, outputPluginsGlobalConfig, askUserQuestionXmlEnabled),
    [effectivePluginCatalog, outputPluginsGlobalConfig, askUserQuestionXmlEnabled]
  );

  const composerOutputPlugins = useMemo<ComposerOutputPluginItem[]>(
    () => buildSessionOutputPluginItems(
      effectivePluginCatalog,
      effectiveGlobalPluginsConfig,
      session.outputPlugins,
      session.askUserQuestionEnabled
    ),
    [effectivePluginCatalog, effectiveGlobalPluginsConfig, session.outputPlugins, session.askUserQuestionEnabled]
  );

  const enabledOutputPluginIds = useMemo(
    () => new Set(composerOutputPlugins.filter(item => item.enabled).map(item => item.id)),
    [composerOutputPlugins]
  );
  const effectiveAskUserQuestionEnabled = enabledOutputPluginIds.has(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID);

  const effectiveEngine: ExecutionEngineId = session.engine ?? 'acpx';
  const effectiveCapabilities: EngineCapabilities = useMemo(
    () => session.engineCapabilities ?? resolveEngineCapabilities(effectiveEngine, session.engineMeta, { agentId: session.agentId }),
    [effectiveEngine, session.engineCapabilities, session.engineMeta, session.agentId]
  );
  const isHerdrJsonl = effectiveEngine === 'herder' && (
    effectiveCapabilities.transcriptSidecarActive
    || (effectiveCapabilities.effectiveReadMode !== 'pty' && effectiveCapabilities.effectiveReadMode !== 'acp')
  );

  const outputLabel = session.model ?? agent?.name ?? session.agentId ?? 'Agent';
  // 切换模型请求在途时先稳住目录查询 key，待服务端返回内联 discoveredModels 并写入 fresh 缓存后再切 key，
  // 避免 PATCH 与未命中的 GET /models 并发撞车触发多余 CLI 探测。
  const modelsQueryModel = pendingModel !== undefined ? modelSwitchLaneRef.current.rollbackValue : session.model;
  // 进页与切会话优先命中 React Query 内存缓存（含远端/SSH）与 localStorage 持久化缓存，
  // 并保留精确命中的真实 savedAt 供 SWR 新鲜度判定，避免一进页或切会话就立刻进入 loading / 重复慢探测。
  const initialModelsSnapshot = useMemo(() => {
    const fromMemory = readMemoryAgentModels(qc, session.agentId, modelsQueryModel, session.sshHost, effectiveEngine, session.nodeId);
    if (fromMemory?.exact) return fromMemory;
    const fromStorage = (session.sshHost || isRemoteSession)
      ? undefined
      : readInitialAgentModelsEntry(session.agentId, modelsQueryModel, undefined, Date.now(), effectiveEngine);
    if (fromStorage?.exact) return fromStorage;
    return fromMemory ?? fromStorage;
  }, [qc, session.agentId, modelsQueryModel, session.sshHost, effectiveEngine, session.nodeId, isRemoteSession]);
  const models = useQuery({
    queryKey: agentModelsQueryKey(session.agentId, modelsQueryModel, session.sshHost, effectiveEngine, session.nodeId),
    queryFn: () => loadAgentModels(session.agentId, modelsQueryModel, false, session.sshHost, effectiveEngine, session.nodeId),
    enabled: !session.archivedAt && !isRemoteNodeOffline,
    initialData: () => initialModelsSnapshot?.value,
    initialDataUpdatedAt: () => (initialModelsSnapshot?.exact ? initialModelsSnapshot.savedAt : 0),
    // 同 Agent 切换模型时沿用上一份目录占位，下拉秒开、不闪回「模型加载中…」，后台 SWR 静默刷新新模型支持的思考深度。
    placeholderData: (previous, previousQuery) => (
      previousQuery?.queryKey?.[1] === session.agentId
      && previousQuery?.queryKey?.[3] === (isRemoteSession ? `node:${session.nodeId}` : (session.sshHost ?? 'local'))
      && previousQuery?.queryKey?.[4] === (effectiveEngine === 'acpx' ? undefined : effectiveEngine)
        ? previous
        : undefined
    ),
    staleTime: AGENT_MODELS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    retry: 1
  });
  // Skills are read from the target node's filesystem; remote federated nodes proxy transparently via session.nodeId.
  const skills = useQuery({
    queryKey: ['skills', session.nodeId ?? 'local', session.cwd],
    queryFn: () => api.skills(session.cwd, session.nodeId),
    enabled: !session.archivedAt && !session.sshHost && !isRemoteNodeOffline,
    staleTime: 60_000
  });
  // 增量扫描上下文统计与 turn_usage 计数：流式每帧追加事件只扫新增尾部（O(delta)），且数值未变时保持对象引用稳定。
  const eventMetricsRef = useRef<{
    firstId?: string;
    length: number;
    used?: number;
    size?: number;
    compacted: number;
    hasUsage: boolean;
    turnUsageCount: number;
    context: ContextStats;
  }>({ length: 0, compacted: 0, hasUsage: false, turnUsageCount: 0, context: {} });
  const { composerContext, turnUsageEvents } = useMemo(() => {
    const list = events.data ?? [];
    const prev = eventMetricsRef.current;
    const firstId = list[0]?.id;
    const monotonic = list.length >= prev.length && (prev.length === 0 || prev.firstId === firstId);
    let used = monotonic ? prev.used : undefined;
    let size = monotonic ? prev.size : undefined;
    let compacted = monotonic ? prev.compacted : 0;
    let hasUsage = monotonic ? prev.hasUsage : false;
    let turnUsageCount = monotonic ? prev.turnUsageCount : 0;
    const startIdx = monotonic ? prev.length : 0;
    for (let i = startIdx; i < list.length; i += 1) {
      const event = list[i]!;
      if (event.type !== 'status') continue;
      if (event.data?.state === 'turn_usage') {
        turnUsageCount += 1;
        continue;
      }
      if (event.data?.state !== 'usage') continue;
      const rawUsed = Number.isFinite(event.data.used) ? Number(event.data.used) : Number.isFinite(event.data.breakdown?.totalTokens) ? Number(event.data.breakdown.totalTokens) : undefined;
      if (rawUsed === undefined || rawUsed <= 0) continue;
      hasUsage = true;
      const nextSize = Number.isFinite(event.data.size) ? Number(event.data.size) : undefined;
      if (used !== undefined && rawUsed < used) compacted += used - rawUsed;
      used = rawUsed;
      if (nextSize !== undefined) size = nextSize;
    }
    const percentage = used !== undefined && size ? Math.min(100, (used / size) * 100) : undefined;
    const prevCtx = prev.context;
    const nextCtx: ContextStats = prevCtx.used === used
      && prevCtx.size === size
      && prevCtx.compacted === (hasUsage ? compacted : undefined)
      && prevCtx.percentage === percentage
      ? prevCtx
      : { used, size, ...(hasUsage ? { compacted } : {}), ...(percentage !== undefined ? { percentage } : {}) };
    eventMetricsRef.current = { firstId, length: list.length, used, size, compacted, hasUsage, turnUsageCount, context: nextCtx };
    return { composerContext: nextCtx, turnUsageEvents: turnUsageCount };
  }, [events.data]);
  const advertisedCommands = useMemo(() => commandsFromEvents(events.data), [events.data]);
  const sessionUsage = useQuery({ queryKey: ['session-usage', session.id], queryFn: () => api.sessionUsage(session.id), enabled: !isRemoteNodeOffline, staleTime: 10_000, refetchOnWindowFocus: false });
  useEffect(() => {
    if (turnUsageEvents > 0) void qc.invalidateQueries({ queryKey: ['session-usage', session.id] });
  }, [qc, session.id, turnUsageEvents]);
  const latestEventTps = useMemo(() => latestTurnUsageEventTps(events.data), [events.data]);
  const effectiveSessionUsage = useMemo(() => {
    if (!sessionUsage.data) return undefined;
    if (latestEventTps === null || sessionUsage.data.totals.lastTps === latestEventTps) return sessionUsage.data;
    return {
      ...sessionUsage.data,
      totals: { ...sessionUsage.data.totals, lastTps: latestEventTps }
    };
  }, [sessionUsage.data, latestEventTps]);
  // 会话头部一直显示「本轮」耗时：任务完成后仍按最后一次运行时间定格（定时器已隔离至 SessionHeaderElapsed 叶子组件）。
  const latestRuntimeTask = useMemo(() => {
    const list = tasks.data;
    if (!list?.length) return undefined;
    let latest = list[0]!;
    for (let i = 1; i < list.length; i += 1) {
      if (list[i]!.createdAt.localeCompare(latest.createdAt) >= 0) latest = list[i]!;
    }
    return latest;
  }, [tasks.data]);
  // 标题栏时钟上的高亮：只算启用中的。和弹窗共用同一个缓存键，弹窗里的增删改会自动刷新这里。
  const schedules = useQuery({ queryKey: ['schedules', session.id], queryFn: () => api.schedules(session.id), enabled: !session.archivedAt && !isRemoteSession, staleTime: 30_000 });
  const activeSchedules = schedules.data?.filter(item => item.enabled).length ?? 0;
  const sessionRecoveries = useQuery({
    queryKey: ['session-recoveries', session.id],
    queryFn: () => api.sessionRecoveries(session.id),
    enabled: !isRemoteNodeOffline,
    staleTime: 5_000,
    refetchOnWindowFocus: !isRemoteNodeOffline
  });
  const [submittingRecovery, setSubmittingRecovery] = useState<{ id: string; decision: 'resume' | 'dismiss' } | null>(null);
  const [recoveryErrors, setRecoveryErrors] = useState<Record<string, string>>({});
  const recoveryRecords = sessionRecoveries.data?.items ?? [];
  const recoveryByRecoveryTaskId = useMemo(() => {
    const map = new Map<string, TaskRecoveryRecord>();
    for (const rec of recoveryRecords) {
      if (rec.recoveryTaskId) map.set(rec.recoveryTaskId, rec);
    }
    return map;
  }, [recoveryRecords]);
  const visibleRecoveryCards = useMemo(
    () => recoveryRecords.filter(shouldRenderRecoveryCard),
    [recoveryRecords]
  );
  const handleDecideRecovery = useCallback(async (recoveryId: string, decision: 'resume' | 'dismiss') => {
    if (session.archivedAt) return;
    setSubmittingRecovery({ id: recoveryId, decision });
    setRecoveryErrors(current => {
      if (!(recoveryId in current)) return current;
      const next = { ...current };
      delete next[recoveryId];
      return next;
    });
    try {
      const result = await api.decideSessionRecovery(session.id, recoveryId, decision);
      qc.setQueryData<{ items: TaskRecoveryRecord[] }>(['session-recoveries', session.id], current => {
        const list = current?.items ?? [];
        const exists = list.some(item => item.id === result.record.id);
        return {
          items: exists
            ? list.map(item => (item.id === result.record.id ? result.record : item))
            : [...list, result.record]
        };
      });
      void qc.invalidateQueries({ queryKey: ['task-recovery-records'] });
      if (decision === 'resume') {
        void tasks.refetch();
        void qc.invalidateQueries({ queryKey: ['sessions'] });
      }
    } catch (error) {
      setRecoveryErrors(current => ({
        ...current,
        [recoveryId]: error instanceof Error ? error.message : L("操作失败，请稍后重试", "Action failed. Please try again.")
      }));
    } finally {
      setSubmittingRecovery(current => (current?.id === recoveryId ? null : current));
    }
  }, [qc, session.archivedAt, session.id, tasks]);
  // events 首包正常在途时不用 tasks 补用户行，否则进会话时会先闪出一列「已发送消息」，再整段跳到底部。
  // 首包失败重试或离线暂停时立即放行（见 shouldHoldTasksForEvents）。
  const timelineTasks = timelineTasksForRender(shouldHoldTasksForEvents(events), tasks.data);
  const omitHistoricalTasksBefore = useMemo(
    () => resolveOmitHistoricalTasksBefore(events.data, olderHistory.hasMore, olderHistory.oldestSequence),
    [events.data, olderHistory.hasMore, olderHistory.oldestSequence]
  );
  const liveTimeline = useMemo(
    () => buildTimeline(events.data, timelineTasks, optimisticMessages, {
      showRawTerminal: effectiveEngine === 'herder' && !isHerdrJsonl,
      ...(omitHistoricalTasksBefore ? { omitHistoricalTasksBefore } : {})
    }),
    [events.data, timelineTasks, optimisticMessages, effectiveEngine, isHerdrJsonl, omitHistoricalTasksBefore]
  );
  const liveTimelineSections = useMemo(() => buildTimelineSections(liveTimeline, tasks.data), [liveTimeline, tasks.data]);
  const liveTimelineTurns = useMemo(() => groupTimelineSections(liveTimelineSections), [liveTimelineSections]);

  // 后台实时尾窗最新事件序号：独立跳窗期间实时 SSE 照常写入 events.data，
  // 用来检测跳窗期间是否有新消息到达，绝不把实时尾部事件硬拼到历史跳窗后面。
  const liveMaxSequence = events.data?.length ? events.data[events.data.length - 1]!.sequence : 0;
  const liveMaxSequenceRef = useRef(liveMaxSequence);
  liveMaxSequenceRef.current = liveMaxSequence;

  // 实时尾窗出现比 turns-index 更新的用户轮次时，轻触发一次 turns-index 刷新以保持刻度总数最新。
  const latestLiveUserSequence = useMemo(() => {
    const list = events.data;
    if (!list?.length) return 0;
    for (let i = list.length - 1; i >= 0; i--) {
      const evt = list[i]!;
      if (evt.type === 'text' && (evt.data as Record<string, unknown> | undefined)?.role === 'user') {
        return evt.sequence;
      }
    }
    return 0;
  }, [events.data]);
  const lastRefreshedIndexSeqRef = useRef(0);
  useEffect(() => {
    lastRefreshedIndexSeqRef.current = 0;
  }, [session.id]);
  useEffect(() => {
    const idx = turnsIndexQuery.data;
    if (!idx || !latestLiveUserSequence) return;
    if (latestLiveUserSequence > idx.latestSequence && latestLiveUserSequence > lastRefreshedIndexSeqRef.current) {
      lastRefreshedIndexSeqRef.current = latestLiveUserSequence;
      void qc.invalidateQueries({ queryKey: ['turns-index', session.id] });
    }
  }, [latestLiveUserSequence, turnsIndexQuery.data, qc, session.id]);

  // 独立历史跳窗的独立渲染管线（仅在 detachedWindow 非空时计算，正常态零开销）。
  const detachedTasks = useMemo(
    () => (detachedWindow ? filterTasksForEventsWindow(detachedWindow.events, tasks.data) : undefined),
    [detachedWindow, tasks.data]
  );
  const detachedTimeline = useMemo(
    () => (detachedWindow
      ? buildTimeline(detachedWindow.events, detachedTasks, [], {
          showRawTerminal: effectiveEngine === 'herder' && !isHerdrJsonl
        })
      : []),
    [detachedWindow, detachedTasks, effectiveEngine, isHerdrJsonl]
  );
  const detachedSections = useMemo(
    () => (detachedWindow ? buildTimelineSections(detachedTimeline, detachedTasks) : []),
    [detachedWindow, detachedTimeline, detachedTasks]
  );
  const detachedTurns = useMemo(
    () => (detachedWindow ? groupTimelineSections(detachedSections) : []),
    [detachedWindow, detachedSections]
  );

  const isDetached = detachedWindow !== null;
  const hasNewLiveWhileDetached = isDetached && liveMaxSequence > detachedEntryLiveSeqRef.current;
  const timeline = isDetached ? detachedTimeline : liveTimeline;
  const timelineSections = isDetached ? detachedSections : liveTimelineSections;
  const timelineTurns = isDetached ? detachedTurns : liveTimelineTurns;
  // 合并实时尾窗与独立跳窗已加载轮次，保证跳窗态下 TurnNavRail 与移动端选择器不丢失尾窗且不重复发预览请求（SF-7）。
  const navLoadedTurns = useMemo(
    () => mergeLoadedTurnsForNav(liveTimelineTurns, isDetached ? detachedTurns : EMPTY_TIMELINE_TURNS),
    [liveTimelineTurns, isDetached, detachedTurns]
  );
  const liveTimelineTurnsRef = useRef(liveTimelineTurns);
  liveTimelineTurnsRef.current = liveTimelineTurns;
  const timelineTurnsRef = useRef(timelineTurns);
  timelineTurnsRef.current = timelineTurns;
  const olderHistoryRef = useRef(olderHistory);
  olderHistoryRef.current = olderHistory;
  const sentPromptByTaskId = useMemo(() => {
    const map = new Map<string, string>();
    for (const task of tasks.data ?? []) if (task.sentPrompt) map.set(task.id, task.sentPrompt);
    return map;
  }, [tasks.data]);
  const sessionPluginInteractions = useQuery({
    queryKey: ['session-output-plugin-interactions', session.id],
    queryFn: () => api.sessionOutputPluginInteractions(session.id),
    enabled: !isRemoteNodeOffline,
    staleTime: 30_000,
    refetchOnWindowFocus: true
  });
  const upsertPersistedPluginInteraction = useCallback((record: PersistedPluginInteraction) => {
    const targetKey = outputPluginInstanceKey(record.pluginId, record.instanceId);
    qc.setQueryData<{ items: PersistedPluginInteraction[] }>(['session-output-plugin-interactions', session.id], current => {
      const list = current?.items ?? [];
      const exists = list.some(item => outputPluginInstanceKey(item.pluginId, item.instanceId) === targetKey);
      return {
        items: exists
          ? list.map(item => (outputPluginInstanceKey(item.pluginId, item.instanceId) === targetKey ? record : item))
          : [...list, record]
      };
    });
  }, [qc, session.id]);
  const prevPluginInteractionsRef = useRef<Map<string, unknown>>(new Map());
  const pluginInteractionsByKey = useMemo(() => {
    const next = collectPluginInteractions({
      timeline,
      tasks: tasks.data,
      persisted: sessionPluginInteractions.data?.items,
      optimistic: optimisticPluginInteractions,
      registry: outputPluginRegistry
    });
    if (samePluginInteractionsMap(prevPluginInteractionsRef.current, next)) {
      return prevPluginInteractionsRef.current;
    }
    prevPluginInteractionsRef.current = next;
    return next;
  }, [timeline, tasks.data, sessionPluginInteractions.data?.items, optimisticPluginInteractions, outputPluginRegistry]);
  const clearOptimisticInteractionForTask = useCallback((task: Task) => {
    const parsed = outputPluginRegistry.parseInteractionEvent(task.origin, task.prompt);
    if (!parsed) return;
    const instanceKey = outputPluginInstanceKey(parsed.plugin.id, parsed.instanceId);
    setOptimisticPluginInteractions(current => {
      const entry = current[instanceKey];
      if (!entry) return current;
      if (entry.taskId && entry.taskId !== task.id) return current;
      const next = { ...current };
      delete next[instanceKey];
      return next;
    });
    qc.setQueryData<{ items: PersistedPluginInteraction[] }>(['session-output-plugin-interactions', session.id], current => {
      if (!current?.items.length) return current;
      const filtered = current.items.filter(item => {
        if (outputPluginInstanceKey(item.pluginId, item.instanceId) !== instanceKey) return true;
        return item.pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID
          && isAskUserQuestionSkipped(item.payload as AskUserQuestionAnswerPayload | undefined);
      });
      return filtered.length === current.items.length ? current : { items: filtered };
    });
  }, [outputPluginRegistry, qc, session.id]);
  const rowKeys = useMemo(() => optimisticRowKeys(optimisticMessages), [optimisticMessages]);
  let latestUserIndex = -1;
  for (let index = timeline.length - 1; index >= 0; index--) if (timeline[index].type === 'text' && timeline[index].data.role === 'user') { latestUserIndex = index; break; }
  // 页面挂载时刻：时间戳早于它的行是「打开页面之前就存在的历史」，刷新时不重播。
  // 为什么不按「第几批 payload」判断：刷新后的 SSE 补发也会把旧内容带回来，按批次判会把
  // 已经显示过的整段当成新内容重播一遍——那正是「每次刷新都重新跑一遍」的来源。
  const mountedAt = useRef(new Date().toISOString()).current;
  const queuedTasks = useMemo(() => waitingQueuedTasks(tasks.data, sessionBusy, optimisticMessages, HIDDEN_QUEUE_ORIGINS), [tasks.data, sessionBusy, optimisticMessages]);
  const hasOngoingActivity = hasLatestTurnOutput(timelineSections, sessionBusy);
  const pendingHerderBlockedEvent = useMemo(() => {
    for (let index = timeline.length - 1; index >= 0; index -= 1) {
      const entry = timeline[index]!;
      if (
        entry.type === 'permission_request'
        && entry.data.source === 'herder_blocked'
        && entry.data.status === 'pending'
        && typeof entry.data.id === 'string'
      ) {
        return entry;
      }
    }
    return undefined;
  }, [timeline]);
  const showFirstOutputPlaceholder = !isDetached && !pendingHerderBlockedEvent && awaitsFirstOutput(timeline[latestUserIndex], tasks.data, sessionBusy, hasOngoingActivity);
  const timelineScroll = useTimelineAutoScroll(session.id, liveTimeline, sessionBusy && !isDetached);
  // 非跟随态阅读历史时，钉住当前窗口首轮锚点：底部新轮到达时自动扩张窗口，绝不通过 sliceVisibleTurns 卸载正在阅读的首轮（SF-4）。
  if (isDetached || timelineScroll.isFollowing) {
    anchoredFirstVisibleTurnIdRef.current = null;
  }
  const effectiveVisibleTurnCount = !isDetached && !timelineScroll.isFollowing
    ? resolvePreservedVisibleTurnCount(liveTimelineTurns, visibleTurnCount, anchoredFirstVisibleTurnIdRef.current)
    : visibleTurnCount;
  const visibleTurnsWindow = useMemo(
    () => (isDetached
      ? { visibleTurns: detachedTurns, hiddenCount: 0, startIndex: 0 }
      : sliceVisibleTurns(liveTimelineTurns, effectiveVisibleTurnCount)),
    [isDetached, detachedTurns, liveTimelineTurns, effectiveVisibleTurnCount]
  );
  if (!isDetached && !timelineScroll.isFollowing) {
    anchoredFirstVisibleTurnIdRef.current = visibleTurnsWindow.visibleTurns[0]?.turnId ?? null;
  }
  const visibleTurnsWindowRef = useRef(visibleTurnsWindow);
  visibleTurnsWindowRef.current = visibleTurnsWindow;
  // 向上展开内存隐藏轮次或向服务端追加更早分页后，在绘制前同步补偿 scrollTop，保持当前阅读位置纹丝不动。
  useLayoutEffect(() => {
    const saved = prependScrollAnchorRef.current;
    if (!saved) return;
    prependScrollAnchorRef.current = null;
    const container = timelineScroll.containerRef.current;
    if (!container) return;
    const delta = container.scrollHeight - saved.scrollHeight;
    if (delta > 0) {
      container.scrollTop = saved.scrollTop + delta;
    }
  }, [visibleTurnsWindow.visibleTurns.length, visibleTurnsWindow.visibleTurns[0]?.turnId, timelineScroll.containerRef]);

  const flashTurnInContainer = useMemoizedFn((turnId: string, options?: { center?: boolean }) => {
    const container = timelineScroll.containerRef.current;
    if (!container) return false;
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(turnId)
      : turnId.replace(/["\\]/g, '\\$&');
    const el = container.querySelector<HTMLElement>(`[data-timeline-turn="${escaped}"]`);
    if (!el) return false;
    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const offset = options?.center
      ? Math.max(20, Math.round((container.clientHeight - Math.min(elRect.height, container.clientHeight * 0.6)) / 2))
      : 20;
    const targetTop = Math.max(
      0,
      Math.min(
        container.scrollTop + (elRect.top - containerRect.top) - offset,
        Math.max(0, container.scrollHeight - container.clientHeight)
      )
    );
    container.scrollTo({ top: targetTop, behavior: 'auto' });
    el.classList.remove('ui-turn-jump-flash');
    void el.offsetWidth;
    el.classList.add('ui-turn-jump-flash');
    window.setTimeout(() => el.classList.remove('ui-turn-jump-flash'), 1_450);
    return true;
  });

  // 独立历史跳窗每次新落地（jumpEpoch 递增）后，居中滚到目标轮次并高亮闪烁提示。
  // 当调用方（决策收件箱定位 / 批注定位）设置了 suppressAnchorScroll 时跳过，由调用方直滚精确子元素。
  useLayoutEffect(() => {
    if (!detachedWindow || detachedWindow.jumpEpoch === lastHandledJumpEpochRef.current) return;
    lastHandledJumpEpochRef.current = detachedWindow.jumpEpoch;
    if (detachedWindow.suppressAnchorScroll) return;
    const anchorTurnId = detachedWindow.anchorTurnId;
    let cancelled = false;
    const attempt = () => {
      if (cancelled) return;
      flashTurnInContainer(anchorTurnId, { center: true });
    };
    const raf1 = requestAnimationFrame(() => {
      if (!flashTurnInContainer(anchorTurnId, { center: true })) {
        requestAnimationFrame(attempt);
      }
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
    };
  }, [detachedWindow, flashTurnInContainer]);

  /** 统一取消所有在途远程跳窗及跳窗翻页请求并递增代际，消除远程跳窗与本地/DOM 选轮竞态（MF-4）。 */
  const cancelPendingJump = useMemoizedFn(() => {
    const gen = jumpControllerRef.current.cancel();
    detachedPagingAbortRef.current?.abort();
    detachedPagingAbortRef.current = null;
    detachedPagingDirectionRef.current = null;
    return gen;
  });

  const exitDetachedWindow = useMemoizedFn((options?: { scrollToBottom?: boolean }) => {
    cancelPendingJump();
    if (!detachedWindowRef.current) {
      if (options?.scrollToBottom) timelineScroll.scrollToBottom();
      return;
    }
    prependScrollAnchorRef.current = null;
    anchoredFirstVisibleTurnIdRef.current = null;
    setDetachedWindow(null);
    if (options?.scrollToBottom) {
      requestAnimationFrame(() => {
        timelineScroll.scrollToBottom();
      });
    }
  });

  const capturePrependScrollAnchor = useMemoizedFn(() => {
    const container = timelineScroll.containerRef.current;
    if (!container) return;
    prependScrollAnchorRef.current = {
      scrollHeight: container.scrollHeight,
      scrollTop: container.scrollTop
    };
  });

  const loadDetachedBefore = useMemoizedFn(async () => {
    const win = detachedWindowRef.current;
    // 同步 ref 锁防止在 React commit 前连续滚动或连击并发重入（SF-8）。
    if (!win || !win.hasMoreBefore || win.oldestSequence === null || win.loadingDirection !== null || detachedPagingDirectionRef.current !== null) return;
    const sessionId = session.id;
    const ctl = new AbortController();
    detachedPagingDirectionRef.current = 'before';
    detachedPagingAbortRef.current = ctl;
    setDetachedWindow(current => (current && current.jumpEpoch === win.jumpEpoch ? { ...current, loadingDirection: 'before' } : current));
    try {
      const page = await api.eventsTimelinePage(sessionId, {
        tailTurns: DETACHED_STEP_TURNS,
        before: win.oldestSequence
      }, ctl.signal);
      if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
      capturePrependScrollAnchor();
      setDetachedWindow(current => {
        if (!current || current.jumpEpoch !== win.jumpEpoch) return current;
        return {
          ...current,
          events: mergeOlderEventsPage(current.events, page.events),
          hasMoreBefore: page.hasMoreBefore && page.oldestSequence !== current.oldestSequence,
          oldestSequence: page.oldestSequence ?? current.oldestSequence,
          loadingDirection: null
        };
      });
    } catch {
      if (!ctl.signal.aborted && activeSessionIdRef.current === sessionId) {
        setDetachedWindow(current => (current && current.jumpEpoch === win.jumpEpoch ? { ...current, loadingDirection: null } : current));
      }
    } finally {
      if (detachedPagingAbortRef.current === ctl) {
        detachedPagingAbortRef.current = null;
        detachedPagingDirectionRef.current = null;
      }
    }
  });

  const loadDetachedAfter = useMemoizedFn(async () => {
    const win = detachedWindowRef.current;
    // 同步 ref 锁防止并发重入（SF-8）。
    if (!win || !win.hasMoreAfter || win.newestSequence === null || win.loadingDirection !== null || detachedPagingDirectionRef.current !== null) return;
    const sessionId = session.id;
    const ctl = new AbortController();
    detachedPagingDirectionRef.current = 'after';
    detachedPagingAbortRef.current = ctl;
    setDetachedWindow(current => (current && current.jumpEpoch === win.jumpEpoch ? { ...current, loadingDirection: 'after' } : current));
    try {
      const page = await api.eventsTimelinePage(sessionId, {
        tailTurns: DETACHED_STEP_TURNS,
        after: win.newestSequence
      }, ctl.signal);
      if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
      setDetachedWindow(current => {
        if (!current || current.jumpEpoch !== win.jumpEpoch) return current;
        return {
          ...current,
          events: mergeNewerEventsPage(current.events, page.events),
          hasMoreAfter: page.hasMoreAfter && page.newestSequence !== current.newestSequence,
          newestSequence: page.newestSequence ?? current.newestSequence,
          loadingDirection: null
        };
      });
    } catch {
      if (!ctl.signal.aborted && activeSessionIdRef.current === sessionId) {
        setDetachedWindow(current => (current && current.jumpEpoch === win.jumpEpoch ? { ...current, loadingDirection: null } : current));
      }
    } finally {
      if (detachedPagingAbortRef.current === ctl) {
        detachedPagingAbortRef.current = null;
        detachedPagingDirectionRef.current = null;
      }
    }
  });

  const loadOlderHistory = useMemoizedFn(async () => {
    if (detachedWindowRef.current) {
      await loadDetachedBefore();
      return;
    }
    const sessionId = session.id;
    const win = visibleTurnsWindowRef.current;
    if (win.hiddenCount > 0) {
      timelineScroll.pauseFollowing();
      capturePrependScrollAnchor();
      anchoredFirstVisibleTurnIdRef.current = null;
      setVisibleTurnCount(current => Math.max(current, win.visibleTurns.length) + VISIBLE_TURN_STEP);
      return;
    }
    const meta = olderHistoryRef.current;
    if (!meta.hasMore || meta.oldestSequence === null || loadingOlderHistoryRef.current) return;
    loadingOlderHistoryRef.current = true;
    setLoadingOlderHistory(true);
    timelineScroll.pauseFollowing();
    try {
      const page = await api.eventsTimelinePage(sessionId, {
        tailTurns: OLDER_SERVER_PAGE_TURNS,
        before: meta.oldestSequence
      });
      if (activeSessionIdRef.current !== sessionId) return;
      const fetchedTurns = countUserTurnsInEvents(page.events);
      const nextMeta: OlderHistoryState = {
        hasMore: page.hasMore,
        oldestSequence: page.oldestSequence,
        totalTurns: page.totalTurns,
        totalEvents: page.totalEvents,
        unloadedTurns: page.hasMore ? Math.max(0, meta.unloadedTurns - fetchedTurns) : 0
      };
      rememberOlderHistory(sessionId, nextMeta);
      setOlderHistory(nextMeta);
      capturePrependScrollAnchor();
      anchoredFirstVisibleTurnIdRef.current = null;
      qc.setQueryData<DockEvent[]>(['events', sessionId], current => mergeOlderEventsPage(current ?? [], page.events));
      setVisibleTurnCount(current => Math.max(current, win.visibleTurns.length) + Math.max(OLDER_SERVER_PAGE_TURNS, fetchedTurns));
    } catch {
      // 网络波动时静默保留按钮，用户可随时重试。
    } finally {
      if (activeSessionIdRef.current === sessionId) {
        loadingOlderHistoryRef.current = false;
        setLoadingOlderHistory(false);
        // 若翻页在途时打开了搜索，翻页结束后立即无缝接续补齐剩余历史（SF-8）。
        if (pendingSearchHistoryLoadRef.current && searchOpenRef.current && olderHistoryRef.current.hasMore) {
          pendingSearchHistoryLoadRef.current = false;
          void loadAllOlderHistoryForSearch();
        }
      }
    }
  });

  const ensureTurnVisible = useMemoizedFn((turnId: string): boolean => {
    const turns = timelineTurnsRef.current;
    const idx = turns.findIndex(turn => turn.turnId === turnId);
    if (idx < 0) return false;
    if (!detachedWindowRef.current) {
      anchoredFirstVisibleTurnIdRef.current = null;
      setVisibleTurnCount(current => expandVisibleCountForTurn(turns, current, turnId, 4));
    }
    return true;
  });

  /**
   * 统一轮次直跳入口（供右侧全量刻度条、移动端轮次选择器、批注与决策收件箱复用）：
   * - 任意分支先递增代际并 abort 旧远程请求，杜绝远程跳窗 A 与本地/DOM 选轮 B 竞态覆盖（MF-4）；
   * - 目标已在实时尾窗：若正处于跳窗则瞬间关窗切回尾窗并展开滚到目标（返回 true）；
   * - 目标已在当前跳窗：直接滚动定位（返回 true）；
   * - 目标在尚未加载的早期历史（如第 3 轮）：调 aroundTurn 居中跳窗（返回 'handled'，由 useLayoutEffect 单次居中，消除双重滚动打架 SF-1）。
   */
  const jumpToTurn = useMemoizedFn(async (
    target: TurnNavJumpTarget,
    options?: { suppressAnchorScroll?: boolean }
  ): Promise<TurnNavJumpOutcome> => {
    const sessionId = session.id;
    const inLive = liveTimelineTurnsRef.current.some(turn => turn.turnId === target.turnId);
    if (inLive) {
      cancelPendingJump();
      if (detachedWindowRef.current) {
        exitDetachedWindow({ scrollToBottom: false });
      }
      timelineScroll.pauseFollowing({ lockUntilUserScroll: true });
      anchoredFirstVisibleTurnIdRef.current = null;
      setVisibleTurnCount(current => expandVisibleCountForTurn(liveTimelineTurnsRef.current, current, target.turnId, 4));
      return true;
    }

    if (detachedWindowRef.current && timelineTurnsRef.current.some(turn => turn.turnId === target.turnId)) {
      cancelPendingJump();
      timelineScroll.pauseFollowing({ lockUntilUserScroll: true });
      return true;
    }

    detachedPagingAbortRef.current?.abort();
    detachedPagingAbortRef.current = null;
    detachedPagingDirectionRef.current = null;
    const { gen, signal } = jumpControllerRef.current.begin();
    timelineScroll.pauseFollowing({ lockUntilUserScroll: true });

    try {
      const page = await api.eventsTimelinePage(sessionId, {
        aroundTurn: target.turnId,
        radiusTurns: DETACHED_AROUND_RADIUS_TURNS
      }, signal);
      if (signal.aborted || !jumpControllerRef.current.isCurrent(gen) || activeSessionIdRef.current !== sessionId) return false;
      if (!page.events.length) return false;
      if (!detachedWindowRef.current) {
        detachedEntryLiveSeqRef.current = liveMaxSequenceRef.current;
      }
      setDetachedWindow(previous => ({
        sessionId,
        events: page.events,
        hasMoreBefore: page.hasMoreBefore,
        hasMoreAfter: page.hasMoreAfter,
        oldestSequence: page.oldestSequence,
        newestSequence: page.newestSequence,
        anchorTurnId: page.anchorTurnId ?? target.turnId,
        ...(page.anchorSequence !== undefined ? { anchorSequence: page.anchorSequence } : {}),
        loadingDirection: null,
        jumpEpoch: (previous?.jumpEpoch ?? 0) + 1,
        ...(options?.suppressAnchorScroll ? { suppressAnchorScroll: true } : {})
      }));
      return 'handled';
    } catch {
      return false;
    } finally {
      jumpControllerRef.current.clear(gen);
    }
  });

  const loadTurnPreviews = useMemoizedFn(async (turnIds: string[]) => {
    return api.turnsPreview(session.id, turnIds);
  });

  const loadAllOlderHistoryForSearch = useMemoizedFn(async () => {
    const sessionId = session.id;
    // 遇在途翻页绝不静默放弃：登记挂起标记，等在途翻页结束自动续跑（SF-8）。
    if (loadingOlderHistoryRef.current) {
      pendingSearchHistoryLoadRef.current = true;
      return;
    }
    let meta = olderHistoryRef.current;
    if (!meta.hasMore || meta.oldestSequence === null) return;
    pendingSearchHistoryLoadRef.current = false;
    searchLoadAbortRef.current?.abort();
    const ctl = new AbortController();
    searchLoadAbortRef.current = ctl;
    loadingOlderHistoryRef.current = true;
    setLoadingOlderHistory(true);
    try {
      let guard = 0;
      while (meta.hasMore && meta.oldestSequence !== null && guard < 30) {
        if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
        guard += 1;
        const page = await api.eventsTimelinePage(sessionId, {
          tailTurns: 100,
          before: meta.oldestSequence
        }, ctl.signal);
        if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
        const prevOldest = meta.oldestSequence;
        const fetchedTurns = countUserTurnsInEvents(page.events);
        meta = {
          hasMore: page.hasMore && page.oldestSequence !== prevOldest,
          oldestSequence: page.oldestSequence,
          totalTurns: page.totalTurns,
          totalEvents: page.totalEvents,
          unloadedTurns: page.hasMore && page.oldestSequence !== prevOldest
            ? Math.max(0, meta.unloadedTurns - fetchedTurns)
            : 0
        };
        rememberOlderHistory(sessionId, meta);
        setOlderHistory(meta);
        // 仅当当前没有本地隐藏轮且将真正前置插入可视 DOM 时捕获滚动锚点，防止阅读位置跳动（SF-8）。
        if (!timelineScroll.isFollowing && visibleTurnsWindowRef.current.hiddenCount === 0) {
          capturePrependScrollAnchor();
        }
        qc.setQueryData<DockEvent[]>(['events', sessionId], current => mergeOlderEventsPage(current ?? [], page.events));
        if (!page.events.length) break;
      }
    } catch {
      // 搜索后台补齐失败或主动取消不影响当前已加载部分检索。
    } finally {
      if (searchLoadAbortRef.current === ctl) searchLoadAbortRef.current = null;
      if (activeSessionIdRef.current === sessionId) {
        loadingOlderHistoryRef.current = false;
        setLoadingOlderHistory(false);
      }
    }
  });

  const handleTimelineScroll = useMemoizedFn(() => {
    const detached = detachedWindowRef.current;
    if (detached) {
      const container = timelineScroll.containerRef.current;
      if (!container) return;
      if (container.scrollTop <= 240 && detached.hasMoreBefore && detached.loadingDirection === null && detachedPagingDirectionRef.current === null) {
        void loadDetachedBefore();
      }
      return;
    }
    timelineScroll.onScroll();
    if (timelineScroll.isFollowing) return;
    const container = timelineScroll.containerRef.current;
    if (!container) return;
    if (container.scrollTop <= 240 && (visibleTurnsWindowRef.current.hiddenCount > 0 || olderHistoryRef.current.hasMore)) {
      void loadOlderHistory();
    }
  });
  // 只对「回到底部」按钮的显隐做 120ms 去抖：滞回阈值已经消除边界翻转，
  // 这里再兜一层，避免快速抖动/极窄视口下按钮闪一下又消失。跟随逻辑本身不去抖。
  const showScrollToBottom = useDebounce(!timelineScroll.isFollowing, { wait: 120 });

  // 对话流内搜索（Cmd/Ctrl+F 或顶栏/菜单按钮唤起）：按会话隔离，切会话自动重置。
  const paneRootRef = useRef<HTMLDivElement>(null);
  const timelineWrapperRef = useRef<HTMLDivElement>(null);

  // 决策收件箱：只聚合本会话尚未作答的交互卡；宽屏停靠、中屏浅遮罩浮层、窄屏底部 Sheet。
  const inboxEnabled = !session.archivedAt && !isRemoteNodeOffline && !mainNeedsRestart && !session.nodeId;
  const answeredInteractionKeys = useMemo(() => new Set(pluginInteractionsByKey.keys()), [pluginInteractionsByKey]);
  const decisionInbox = useDecisionInbox(session.id, {
    enabled: inboxEnabled,
    sessionState: session.state,
    refreshKey: answeredInteractionKeys.size,
    answeredKeys: answeredInteractionKeys
  });
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxFocusKey, setInboxFocusKey] = useState<string>();
  const paneWidth = useElementWidth(paneRootRef);
  const narrowViewport = useNarrowViewport();
  const inboxMode = panelModeFor(paneWidth, narrowViewport, 960);
  const hubToast = useHubToast(timelineWrapperRef);
  // 胶囊是面板收起时的唯一入口；面板展开后底栏已有进度与发送，避免两个发送入口并存。
  const inboxSending = decisionInbox.batch.isPending || Boolean(decisionInbox.batchProgress);
  const inboxCapsuleVisible = inboxEnabled && !inboxOpen && (decisionInbox.active.length > 0 || decisionInbox.ready.length > 0 || inboxSending);
  useEffect(() => { setInboxOpen(false); setInboxFocusKey(undefined); }, [session.id]);
  // 面板展开时让出右侧：右缘浮动的小猫便签边条暂时退场（见 copilot-hub.css），避免压住卡片内容。
  const inboxPanelShown = !secondary && inboxEnabled && inboxOpen;
  useEffect(() => {
    if (!inboxPanelShown) return;
    const root = document.documentElement;
    root.dataset.hubPanel = 'open';
    return () => { delete root.dataset.hubPanel; };
  }, [inboxPanelShown]);
  useEffect(() => {
    if (secondary || !inboxEnabled) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'd') {
        event.preventDefault();
        setInboxOpen(open => !open);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [secondary, inboxEnabled]);
  // 事项总览「去拍板」/「@追问」→ 主会话：一次性消费跨视图请求。
  const pendingInboxFocus = useHubStore(state => state.pendingInboxFocus);
  const pendingMention = useHubStore(state => state.pendingMention);
  useEffect(() => {
    if (secondary || !pendingInboxFocus) return;
    if (mainSessionId && !isMain) return;
    useHubStore.getState().consumeInboxFocus(pendingInboxFocus.nonce);
    setInboxFocusKey(pendingInboxFocus.cardKey);
    setInboxOpen(true);
  }, [isMain, mainSessionId, secondary, pendingInboxFocus]);
  useEffect(() => {
    if (!isMain || secondary || !pendingMention) return;
    useHubStore.getState().consumeMention(pendingMention.nonce);
    const mention = pendingMention.mention;
    setWorkstreamMentions(current => (current.some(item => item.id === mention.id)
      ? current.map(item => (item.id === mention.id ? mention : item))
      : [...current, mention].slice(-4)));
    const focus = () => composerTextarea.current?.focus();
    requestAnimationFrame(focus);
    const timer = setTimeout(focus, 260);
    return () => clearTimeout(timer);
  }, [isMain, secondary, pendingMention]);
  const sendInboxCards = (cards: DecisionInboxCard[], note?: string, options?: { onAllSucceeded?: () => void }) => {
    if (!cards.length || inboxSending) return;
    const activeCountBefore = decisionInbox.active.length;
    decisionInbox.batch.mutate({ cards, ...(note?.trim() ? { note } : {}) }, {
      onSuccess: result => {
        const sent = result.submitted.length;
        const already = result.alreadySubmitted.length;
        const appliedWithLog = [...result.stewardApplied].reverse().find(item => item.auditLogId);
        const totalClosed = result.stewardApplied.reduce((sum, item) => sum + item.closedWorkstreamIds.length, 0);
        const undo = appliedWithLog?.auditLogId
          ? () => {
              void api.stewardToggleLog(appliedWithLog.auditLogId!).then(snap => {
                qc.setQueryData(workstreamsQueryKey, snap);
                void qc.invalidateQueries({ queryKey: ['decision-inbox'] });
                void qc.invalidateQueries({ queryKey: ['sessions'] });
                hubToast.show(L('已撤销批量完结', 'Batch close undone'));
              });
            }
          : undefined;
        if (result.failed.length > 0) {
          hubToast.show(
            formatPartialFailureToast(result.succeededCards.length, result.failed, L),
            { tone: 'error', durationMs: 5_000, ...(undo ? { undo } : {}) }
          );
          if (result.task) {
            if (detachedWindowRef.current) exitDetachedWindow({ scrollToBottom: true });
            else requestAnimationFrame(() => timelineScroll.scrollToBottom());
          }
          return;
        }
        options?.onAllSucceeded?.();
        const message = already
          ? sent > 0
            ? L(`${already} 张卡已在其他端处理，其余 ${sent} 张已发送`, `${already} already answered elsewhere; sent ${sent}`)
            : L(`${already} 张卡已在其他端处理`, `${already} already answered elsewhere`)
          : totalClosed > 0 && result.stewardApplied.length === sent
            ? L(`已按确认完结 ${totalClosed} 个事项`, `Closed ${totalClosed} workstream(s)`)
            : totalClosed > 0
              ? L(`已处理 ${sent} 项（含完结 ${totalClosed} 个事项）`, `Processed ${sent} item(s) (${totalClosed} closed)`)
              : L(`已发送 ${sent} 项 · 合并为 1 轮`, `Sent ${sent} · merged into 1 turn`);
        hubToast.show(message, undo ? { undo } : undefined);
        if (inboxMode === 'sheet' && cards.length >= activeCountBefore) setInboxOpen(false);
        if (result.task) {
          if (detachedWindowRef.current) exitDetachedWindow({ scrollToBottom: true });
          else requestAnimationFrame(() => timelineScroll.scrollToBottom());
        }
      },
      onError: error => hubToast.show(error instanceof Error ? error.message : String(error), { tone: 'error', durationMs: 4_500 })
    });
  };
  const skipInboxCards = (cards: DecisionInboxCard[]) => {
    if (!cards.length) return;
    // 撤销要原样回来：连同已填的草稿一起还原。
    const savedDrafts = cards.map(card => [card, decisionInbox.drafts[inboxCardKey(card)]] as const);
    for (const card of cards) decisionInbox.dismiss.mutate(card);
    hubToast.show(
      cards.length === 1 ? L(`已跳过「${cards[0]!.title}」`, `Skipped "${cards[0]!.title}"`) : L(`已跳过 ${cards.length} 张`, `Skipped ${cards.length}`),
      {
        undo: () => {
          for (const card of cards) decisionInbox.restore.mutate(card);
          for (const [card, draft] of savedDrafts) if (draft) decisionInbox.setDraft(card, draft);
        }
      }
    );
  };
  const locateInboxCard = (card: DecisionInboxCard) => {
    if (isStewardProposalCard(card)) {
      setInboxOpen(false);
      useHubStore.getState().requestStewardOpen();
      return;
    }
    const scrollAndFlashElement = (root: HTMLDivElement, element: HTMLElement) => {
      if (inboxMode !== 'docked') setInboxOpen(false);
      timelineScroll.pauseFollowing();
      // 远距离（超过 1.5 屏）直接跳到位，近距离平滑滚动；描边闪烁等卡片到位后再开始，否则闪完了人还没看到。
      const rootRect = root.getBoundingClientRect();
      const rect = element.getBoundingClientRect();
      const far = Math.abs(rect.top + rect.height / 2 - (rootRect.top + root.clientHeight / 2)) > root.clientHeight * 1.5;
      const instant = far || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      // 只滚时间线自己的容器（不用 scrollIntoView，避免连带滚动外层应用壳）。
      root.scrollTo({ top: Math.max(0, root.scrollTop + rect.top - rootRect.top - (root.clientHeight - rect.height) / 2), behavior: instant ? 'auto' : 'smooth' });
      let flashed = false;
      const flash = () => {
        if (flashed) return;
        flashed = true;
        element.classList.remove('ui-locate-flash');
        void element.offsetWidth;
        element.classList.add('ui-locate-flash');
        window.setTimeout(() => element.classList.remove('ui-locate-flash'), 1_500);
      };
      if (instant) requestAnimationFrame(flash);
      else {
        root.addEventListener('scrollend', flash, { once: true });
        window.setTimeout(flash, 650);
      }
    };
    const root = timelineScroll.containerRef.current;
    const element = root ? findTimelineCard(root, card.instanceId) : null;
    if (root && element) {
      cancelPendingJump();
      scrollAndFlashElement(root, element);
      return;
    }
    const waitTwoFrames = () => new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    const sessionId = session.id;
    const targetEntry = findTurnIndexEntryForInboxCard(turnsIndexQuery.data?.turns, card);
    const targetTurnId = targetEntry?.turnId ?? (card.taskId ? `turn-${card.taskId}` : undefined);

    void (async () => {
      const hasLocalHiddenOrDetached = Boolean(detachedWindowRef.current) || visibleTurnsWindowRef.current.hiddenCount > 0;
      const targetInLive = Boolean(targetTurnId && liveTimelineTurnsRef.current.some(turn => turn.turnId === targetTurnId));
      // 若卡片可能在实时尾窗的未展开部分，先退窗并展开本地尾窗尝试定位；
      // 找不到时绝不提前放弃，继续穿透到 jumpToTurn 拉取服务端历史跳窗（SF-2）。
      if (targetInLive || (!targetTurnId && hasLocalHiddenOrDetached) || (hasLocalHiddenOrDetached && !targetEntry)) {
        cancelPendingJump();
        if (detachedWindowRef.current) {
          exitDetachedWindow({ scrollToBottom: false });
        }
        anchoredFirstVisibleTurnIdRef.current = null;
        setVisibleTurnCount(current => (
          targetTurnId && targetInLive
            ? expandVisibleCountForTurn(liveTimelineTurnsRef.current, current, targetTurnId, 4)
            : liveTimelineTurnsRef.current.length
        ));
        await waitTwoFrames();
        if (activeSessionIdRef.current !== sessionId) return;
        const liveRoot = timelineScroll.containerRef.current;
        const revealed = liveRoot ? findTimelineCard(liveRoot, card.instanceId) : null;
        if (liveRoot && revealed) {
          scrollAndFlashElement(liveRoot, revealed);
          return;
        }
      }

      if (targetTurnId) {
        const outcome = await jumpToTurn(
          {
            turnId: targetTurnId,
            ...(targetEntry ? { startSequence: targetEntry.startSequence } : {}),
            inLoadedWindow: false
          },
          { suppressAnchorScroll: true }
        );
        if (activeSessionIdRef.current !== sessionId) return;
        if (outcome) {
          await waitTwoFrames();
          if (activeSessionIdRef.current !== sessionId) return;
          const liveRoot = timelineScroll.containerRef.current;
          const revealed = liveRoot ? findTimelineCard(liveRoot, card.instanceId) : null;
          if (liveRoot && revealed) {
            scrollAndFlashElement(liveRoot, revealed);
            return;
          }
          if (flashTurnInContainer(targetTurnId, { center: true })) {
            return;
          }
        }
      }

      hubToast.show(L('原卡片不在已加载的对话里', 'The original card is not in the loaded conversation'));
    })();
  };
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebounce(searchQuery, { wait: 80 });
  const [searchIndex, setSearchIndex] = useState(0);
  const searchPaneKey = `${pane}:${session.id}`;
  const effectiveSearchQuery = searchOpen ? normalizeSearchQuery(debouncedSearchQuery) : '';
  const searchMatches = useMemo(
    () => (effectiveSearchQuery ? searchTimeline({ turns: timelineTurns, rowKeys, systemPrompt: effectiveSystemPrompt, query: effectiveSearchQuery, outputPluginRegistry }) : []),
    [effectiveSearchQuery, timelineTurns, rowKeys, effectiveSystemPrompt, outputPluginRegistry]
  );
  const clampedSearchIndex = searchMatches.length ? Math.min(searchIndex, searchMatches.length - 1) : -1;
  const activeSearchMatch = clampedSearchIndex >= 0 ? searchMatches[clampedSearchIndex] : undefined;

  // 打开搜索时先退出独立跳窗并自动在后台补齐更早的服务端历史页，确保 Cmd/Ctrl+F 可检索整场完整对话；
  // 关闭搜索时立即取消在途后台补齐请求（SF-8）。
  useEffect(() => {
    if (!searchOpen) {
      pendingSearchHistoryLoadRef.current = false;
      searchLoadAbortRef.current?.abort();
      searchLoadAbortRef.current = null;
      return;
    }
    if (detachedWindowRef.current) {
      exitDetachedWindow({ scrollToBottom: false });
    }
    if (olderHistory.hasMore) {
      void loadAllOlderHistoryForSearch();
    }
  }, [searchOpen, olderHistory.hasMore, loadAllOlderHistoryForSearch, exitDetachedWindow]);

  // 当前搜索命中项位于渐进渲染窗口之上时，自动展开窗口覆盖该轮次，确保高亮与滚入视口零丢失。
  const activeSearchTurnId = useMemo(() => {
    if (!activeSearchMatch || activeSearchMatch.itemKey === SYSTEM_PROMPT_SEARCH_KEY) return undefined;
    for (const turn of timelineTurns) {
      for (const section of turn.sections) {
        if (section.kind === 'event' && timelineRowKey(section.event, rowKeys) === activeSearchMatch.itemKey) {
          return turn.turnId;
        }
        if (section.kind === 'activity' && section.id === activeSearchMatch.itemKey) {
          return turn.turnId;
        }
      }
    }
    return undefined;
  }, [activeSearchMatch, timelineTurns, rowKeys]);

  useEffect(() => {
    if (!searchOpen || !activeSearchTurnId) return;
    ensureTurnVisible(activeSearchTurnId);
  }, [searchOpen, activeSearchTurnId, ensureTurnVisible]);

  const openTimelineSearch = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      const input = searchInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    });
  }, []);

  const closeTimelineSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setSearchIndex(0);
    clearTimelineSearchHighlights(searchPaneKey);
  }, [searchPaneKey]);

  const goToNextMatch = useCallback(() => {
    setSearchIndex(current => stepSearchIndex(current, searchMatches.length, 1));
  }, [searchMatches.length]);

  const goToPrevMatch = useCallback(() => {
    setSearchIndex(current => stepSearchIndex(current, searchMatches.length, -1));
  }, [searchMatches.length]);

  useEffect(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setSearchIndex(0);
    clearTimelineSearchHighlights(searchPaneKey);
    return () => clearTimelineSearchHighlights(searchPaneKey);
  }, [session.id, searchPaneKey]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (!isTimelineFindShortcut(event)) return;
      const target = event.target instanceof Node ? event.target : document.activeElement;
      const paneRoot = paneRootRef.current;
      const targetInsidePane = Boolean(paneRoot && target && paneRoot.contains(target));
      const targetEl = target instanceof Element ? target : target?.parentElement;
      const targetInsideSecondaryPane = Boolean(targetEl?.closest('[data-session-pane="secondary"]'));
      const canHandle = shouldHandleTimelineFindShortcut({
        hasActiveDialog: getActiveAppDialog() !== null,
        hasAriaModal: Boolean(document.querySelector('[aria-modal="true"]')),
        pane,
        targetInsidePane,
        targetInsideSecondaryPane
      });
      if (!canHandle) return;
      event.preventDefault();
      openTimelineSearch();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pane, openTimelineSearch]);

  useEffect(() => {
    if (!searchOpen || !effectiveSearchQuery) {
      clearTimelineSearchHighlights(searchPaneKey);
      return;
    }
    const content = timelineScroll.contentRef.current;
    const container = timelineScroll.containerRef.current;
    if (!content || !container) return;

    const escapeAttr = (value: string) =>
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(value)
        : value.replace(/["\\]/g, '\\$&');

    const syncHighlightAndScroll = (shouldScroll: boolean) => {
      const allRanges = findTextRangesInElement(content, effectiveSearchQuery);
      let activeRange: Range | null = null;
      let fallbackTarget: Element | null = null;

      if (activeSearchMatch) {
        const itemEl = content.querySelector(`[data-search-item-key="${escapeAttr(activeSearchMatch.itemKey)}"]`);
        const stepEl = activeSearchMatch.stepId && itemEl
          ? itemEl.querySelector(`[data-search-step-id="${escapeAttr(activeSearchMatch.stepId)}"]`)
          : null;
        const scopeEl = stepEl ?? itemEl;
        fallbackTarget = scopeEl;
        if (scopeEl) {
          const scopeRanges = findTextRangesInElement(scopeEl, effectiveSearchQuery);
          if (scopeRanges.length) {
            const targetRange = scopeRanges[Math.min(activeSearchMatch.occurrenceIndex, scopeRanges.length - 1)]!;
            activeRange = allRanges.find(range =>
              range.startContainer === targetRange.startContainer
              && range.startOffset === targetRange.startOffset
              && range.endContainer === targetRange.endContainer
              && range.endOffset === targetRange.endOffset
            ) ?? targetRange;
          }
        }
      }

      applyTimelineSearchHighlights(searchPaneKey, allRanges, activeRange);
      if (shouldScroll && activeSearchMatch) {
        timelineScroll.pauseFollowing();
        const scrollTarget = activeRange ?? fallbackTarget;
        if (scrollTarget) scrollMatchIntoView(container, scrollTarget);
      }
    };

    const frame = requestAnimationFrame(() => syncHighlightAndScroll(true));
    // 折叠的过程块 / System Prompt 自动展开有 200ms 过渡，展开后再补一次高亮与居中定位。
    const needsExpandFollowup = activeSearchMatch?.sectionKind === 'activity' || activeSearchMatch?.sectionKind === 'system-prompt';
    const timer = needsExpandFollowup ? window.setTimeout(() => syncHighlightAndScroll(true), 230) : undefined;
    return () => {
      cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [searchOpen, effectiveSearchQuery, activeSearchMatch, timelineTurns, searchPaneKey, timelineScroll]);

  // in-flight 单飞：网络卡住时 send.isPending 会一直是 true，光靠它挡不住同一帧里的
  // 两次触发（Enter + 点击）；重复请求最终由服务端的 clientMessageId 兜底。
  const sendInFlight = useRef(false);
  const send = useMutation({
    mutationFn: ({ message, mode, clientMessageId }: { message: string; mode: SendMode; placement: OptimisticMessage['placement']; draft: string; references: ComposerReference[]; quote?: string; context?: { drafts: QuoteDraft[]; mentions: WorkstreamMention[] }; optimisticId: string; clientMessageId: string }) => api.send(session.id, message, mode, undefined, clientMessageId),
    onMutate: variables => {
      setActionError(undefined);
      setOptimisticMessages(current => [...current, { id: variables.optimisticId, prompt: variables.message, createdAt: new Date().toISOString(), placement: variables.placement, ...(variables.mode === 'interrupt' ? { interrupting: true } : {}) }]);
      setPrompt('');
      setComposerReferences([]);
      if (variables.context) { setQuoteDrafts([]); setWorkstreamMentions([]); setActiveAnnotationId(undefined); }
      setSendMode('queue');
    },
    onSuccess: (result, variables) => {
      const liveDraft = readLiveDraft();
      const keptNewDraft = Boolean(liveDraft.trim()) && liveDraft !== variables.draft;
      // 无论有没有新内容，都先让发送前的防抖写入失效；否则卸载/切会话的 flush
      // 会把刚发出去的内容写回草稿。新内容再同步落盘一次，不依赖 400ms 防抖。
      draftWriter.cancel();
      if (keptNewDraft) {
        saveSessionDraft(getBrowserDraftStorage(), session.id, liveDraft);
        setPrompt(current => current === liveDraft ? current : liveDraft);
      } else {
        clearSessionDraft(getBrowserDraftStorage(), session.id);
      }
      const existing = qc.getQueryData<Task[]>(['tasks', session.id])?.find(task => task.id === result.task.id);
      const task = existing ? mergeTaskSnapshots([existing], [result.task])[0]! : result.task;
      qc.setQueryData<Task[]>(['tasks', session.id], current => upsertTask(current, task));
      // 提交时以为会马上执行，服务端却说前面还有任务（别处的消息、定时任务抢先一步）：改进面板。
      // 留在时间线里的话，前面那一轮的输出会全挂到这条气泡下面。
      const queuedAhead = (result.task as Task & { queuedAhead?: number }).queuedAhead ?? 0;
      const waits = variables.mode === 'queue' && task.status === 'queued' && queuedAhead > 0;
      setOptimisticMessages(current => {
        const bound = bindOptimisticTask(current, task, variables.optimisticId);
        return waits ? bound.map(item => item.id === variables.optimisticId ? { ...item, placement: 'queue' } : item) : bound;
      });
    },
    onError: (error, variables) => {
      setOptimisticMessages(current => current.filter(item => item.id !== variables.optimisticId));
      const liveDraft = readLiveDraft();
      const keptNewDraft = Boolean(liveDraft.trim()) && liveDraft !== variables.draft;
      if (keptNewDraft) {
        // 等待期间用户已经打了新内容：保留它，不要把失败的那条盖回输入框。
        setPrompt(liveDraft);
      } else {
        setPrompt(variables.draft);
        setComposerReferences(current => current.length ? current : variables.references);
        if (variables.context) {
          const sent = variables.context;
          setQuoteDrafts(current => current.length ? current : sent.drafts);
          setWorkstreamMentions(current => current.length ? current : sent.mentions);
        }
        setSendMode(variables.mode);
      }
      setActionError(error.message);
    },
    onSettled: () => { sendInFlight.current = false; }
  });
  // 乐观清屏写入的是空串，但请求还没成功，不能据此删掉已落盘的草稿；
  // 成功/失败后 isPending 变化会再触发一次，成功清空、失败把草稿写回去。
  const draftWriter = useSessionDraftWriter(session.id, prompt, { skipEmptyValue: send.isPending, enabled: !session.archivedAt });
  const cancelQueued = useMutation({
    mutationFn: (taskId: string) => api.cancelQueued(session.id, taskId),
    onSuccess: result => {
      qc.setQueryData<Task[]>(['tasks', session.id], current => upsertTask(current, result));
      setOptimisticMessages(current => bindOptimisticTask(current, result));
      clearOptimisticInteractionForTask(result);
    },
    onError: error => {
      setActionError(error.message);
      void qc.invalidateQueries({ queryKey: ['tasks', session.id] });
    }
  });
  const steerQueued = useMutation({
    mutationFn: (taskId: string) => api.steerQueued(session.id, taskId),
    onMutate: taskId => {
      setActionError(undefined);
      setHeldSteeringTaskId(taskId);
    },
    onSuccess: () => {
      setActionError(undefined);
      void qc.invalidateQueries({ queryKey: ['tasks', session.id] });
      void qc.invalidateQueries({ queryKey: ['sessions'] });
    },
    onError: error => {
      setHeldSteeringTaskId(undefined);
      setActionError(error.message);
    },
    onSettled: () => { steerInFlight.current = false; }
  });
  const activeSteeringTaskId = resolveActiveSteeringTaskId(steerQueued.isPending ? steerQueued.variables : undefined, heldSteeringTaskId, queuedTasks);
  useEffect(() => {
    if (!heldSteeringTaskId || steerQueued.isPending) return;
    if (!queuedTasks.some(task => task.id === heldSteeringTaskId)) {
      setHeldSteeringTaskId(undefined);
      return;
    }
    const timer = window.setTimeout(() => setHeldSteeringTaskId(undefined), 4_000);
    return () => window.clearTimeout(timer);
  }, [heldSteeringTaskId, queuedTasks, steerQueued.isPending]);
  const handleSteerQueued = (taskId: string) => {
    if (steerInFlight.current || steerQueued.isPending || activeSteeringTaskId) return;
    steerInFlight.current = true;
    exitDetachedWindow({ scrollToBottom: true });
    steerQueued.mutate(taskId);
  };
  const editQueued = useMutation({
    mutationFn: (taskId: string) => api.cancelQueued(session.id, taskId),
    onSuccess: result => {
      setActionError(undefined);
      qc.setQueryData<Task[]>(['tasks', session.id], current => upsertTask(current, result));
      setOptimisticMessages(current => bindOptimisticTask(current, result));
      const { text, references } = parsePromptToDraft(result.prompt, advertisedCommands.map(command => command.name));
      const restored = references.map(reference => {
        if (reference.kind !== 'image') return reference;
        const url = queuedImageThumbnailUrl(reference.value);
        return url ? { ...reference, url } : reference;
      });
      setComposerReferences(current => {
        const existing = new Set(current.map(item => item.id));
        return [...current, ...restored.filter(item => !existing.has(item.id))];
      });
      setPrompt(current => [current.trim(), text].filter(Boolean).join('\n\n'));
      requestAnimationFrame(() => composerTextarea.current?.focus());
    },
    onError: error => setActionError(error.message)
  });
  const archive = useMutation({ mutationFn: () => api.archive(session.id), onSuccess: result => { qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => item.id === result.id ? result : item)); setArchiveConfirm(false); if (secondary) useDockStore.getState().tabs.filter(tab => tab.sessionId === session.id).forEach(tab => closeTab(tab.id)); else setSession(undefined); }, onError: error => setActionError(error.message) });
  // 旧版本允许直接归档主会话；恢复入口必须能从主会话面板直接点到，不能只留在归档列表里。
  const restoreMain = useMutation({
    mutationFn: () => api.assistantRestoreMain(session.id),
    onSuccess: result => {
      setActionError(undefined);
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => item.id === result.session.id ? result.session : item));
      void qc.invalidateQueries({ queryKey: ['assistant-state'] });
      void qc.invalidateQueries({ queryKey: ['assistant-lifecycle'] });
    },
    onError: error => setActionError(error.message)
  });
  const refreshModels = useMutation({
    mutationFn: ({ agentId, currentModel }: { agentId: string; currentModel?: string }) => loadAgentModels(agentId, currentModel, true, session.sshHost, effectiveEngine, session.nodeId),
    onSuccess: (result, variables) => {
      setActionError(undefined);
      qc.setQueryData(agentModelsQueryKey(variables.agentId, variables.currentModel, session.sshHost, effectiveEngine, session.nodeId), result);
    },
    onError: error => setActionError(error.message)
  });
  const saveExtraModel = useMutation({
    mutationFn: (modelId: string) => api.addAgentExtraModel(session.agentId, modelId),
    onSuccess: (updatedAgent, modelId) => {
      if (!session.sshHost) clearCachedAgentModels(updatedAgent.id);
      qc.setQueryData(agentModelsQueryKey(session.agentId, session.model, session.sshHost, effectiveEngine), (current: AgentModelsResult | undefined) => {
        if (!current || current.models.some(item => item.id === modelId)) return current;
        return { ...current, models: [...current.models, { id: modelId, name: modelId }] };
      });
      void qc.invalidateQueries({ queryKey: ['agents'] });
      void qc.invalidateQueries({ queryKey: ['agents-admin'] });
      void qc.invalidateQueries({ queryKey: ['agent-models', updatedAgent.id] });
      syncToastRef.current.show(
        L(`已将「${modelId}」加入 ${updatedAgent.name} 的额外模型`, `Saved "${modelId}" to ${updatedAgent.name} Extra Models`),
        'success'
      );
    },
    onError: error => {
      const message = error instanceof Error ? error.message : String(error);
      syncToastRef.current.show(
        L(`保存额外模型失败：${message}`, `Failed to save extra model: ${message}`),
        'error'
      );
    }
  });
  const refreshModelsRef = useRef(refreshModels);
  refreshModelsRef.current = refreshModels;

  useEffect(() => {
    // 切换会话时重置本会话的切换态与计时器。
    modelSwitchLaneRef.current.reset();
    reasoningSwitchLaneRef.current.reset();
    pluginSwitchVersionRef.current += 1;
    pluginSwitchInFlightRef.current = false;
    orchestratorSwitchVersionRef.current += 1;
    orchestratorSwitchInFlightRef.current = false;
    setSwitchingOrchestrator(false);
    setPendingModel(undefined);
    setPendingReasoningEffort(undefined);
    setModelJustSwitched(false);
    setReasoningJustSwitched(false);
    setSwitchingPluginId(undefined);
    setPluginsJustSwitched(false);
    window.clearTimeout(modelSavedTimerRef.current);
    window.clearTimeout(reasoningSavedTimerRef.current);
    window.clearTimeout(pluginSavedTimerRef.current);
  }, [session.id]);

  useEffect(() => () => {
    modelSwitchLaneRef.current.reset();
    reasoningSwitchLaneRef.current.reset();
    pluginSwitchVersionRef.current += 1;
    pluginSwitchInFlightRef.current = false;
    orchestratorSwitchVersionRef.current += 1;
    orchestratorSwitchInFlightRef.current = false;
    window.clearTimeout(modelSavedTimerRef.current);
    window.clearTimeout(reasoningSavedTimerRef.current);
    window.clearTimeout(pluginSavedTimerRef.current);
  }, []);

  const patchSessionCache = useCallback((targetId: string, updater: (item: Session) => Session, options?: { cancelInFlight?: boolean }) => {
    // 取消在途的 2s/3s 会话列表轮询，避免旧快照晚于 PATCH 响应抵达并将刚切换的模型/思考深度覆盖回弹。
    if (options?.cancelInFlight) {
      void qc.cancelQueries({ queryKey: ['sessions'] });
      if (isRemoteSession) void qc.cancelQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
    }
    qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => item.id === targetId ? updater(item) : item));
    if (isRemoteSession) {
      qc.setQueryData<AggregatedSessionsResponse>(NODES_SESSIONS_QUERY_KEY, current => {
        if (!current) return current;
        let touched = false;
        const sessions = current.sessions.map(item => {
          if (item.id !== targetId) return item;
          touched = true;
          const next = updater(item as unknown as Session);
          return { ...item, ...next, state: next.state as typeof item.state, nodeId: item.nodeId, nodeName: item.nodeName };
        });
        return touched ? { ...current, sessions } : current;
      });
    }
  }, [isRemoteSession, qc]);

  const handleModelChange = useCallback((nextModel: string) => {
    void modelSwitchLaneRef.current.submit(nextModel, {
      currentValue: session.model,
      request: target => api.setSessionModel(session.id, target),
      onOptimistic: target => {
        setActionError(undefined);
        setModelJustSwitched(false);
        window.clearTimeout(modelSavedTimerRef.current);
        setPendingModel(target);
        patchSessionCache(session.id, item => ({ ...item, model: target }), { cancelInFlight: true });
      },
      onSuccess: result => {
        const { discoveredModels, sessionRebuilt, ...updatedSession } = result;
        if (discoveredModels) {
          qc.setQueryData(agentModelsQueryKey(session.agentId, updatedSession.model, session.sshHost, effectiveEngine, session.nodeId), discoveredModels);
          if (!session.sshHost && !isRemoteSession && !discoveredModels.warning) {
            writeCachedAgentModels(session.agentId, updatedSession.model, discoveredModels, undefined, Date.now(), effectiveEngine);
          }
        }
        setPendingModel(undefined);
        const activeReasoning = reasoningSwitchLaneRef.current.pending;
        patchSessionCache(updatedSession.id, () => ({
          ...updatedSession,
          ...(activeReasoning !== undefined ? { reasoningEffort: activeReasoning } : {})
        }), { cancelInFlight: true });
        setModelJustSwitched(true);
        modelSavedTimerRef.current = window.setTimeout(() => setModelJustSwitched(false), 1200);
        if (sessionRebuilt) {
          syncToastRef.current.show(
            L(`已切换至 ${updatedSession.model ?? nextModel}（底层会话已自动重建，下一轮将衔接历史上下文）`, `Switched to ${updatedSession.model ?? nextModel} (provider session rebuilt; history will carry over)`),
            'info'
          );
        }
      },
      onRollback: (previousValue, message, error) => {
        setPendingModel(undefined);
        patchSessionCache(session.id, item => ({ ...item, model: previousValue }));
        const freshModels = (error as { discoveredModels?: AgentModelsResult } | undefined)?.discoveredModels;
        if (freshModels) {
          if (!session.sshHost && !isRemoteSession) clearCachedAgentModels(session.agentId);
          qc.setQueryData(agentModelsQueryKey(session.agentId, previousValue, session.sshHost, effectiveEngine, session.nodeId), freshModels);
          if (!session.sshHost && !isRemoteSession && !freshModels.warning) {
            writeCachedAgentModels(session.agentId, previousValue, freshModels, undefined, Date.now(), effectiveEngine);
          }
        } else if (!refreshModelsRef.current.isPending) {
          // 切模型失败多半源于外部网关已切换导致目录陈旧：静默强制刷新最新可用模型列表。
          if (!session.sshHost && !isRemoteSession) clearCachedAgentModels(session.agentId);
          refreshModelsRef.current.mutate({ agentId: session.agentId, currentModel: previousValue });
        }
        setActionError(message);
        syncToastRef.current.show(L(`切换模型失败：${message}`, `Failed to switch model: ${message}`), 'error');
      }
    });
  }, [effectiveEngine, isRemoteSession, patchSessionCache, qc, session.agentId, session.id, session.model, session.nodeId, session.sshHost]);

  const handleReasoningEffortChange = useCallback((nextReasoningEffort: string) => {
    void reasoningSwitchLaneRef.current.submit(nextReasoningEffort, {
      currentValue: session.reasoningEffort,
      request: target => api.setSessionReasoningEffort(session.id, target),
      onOptimistic: target => {
        setActionError(undefined);
        setReasoningJustSwitched(false);
        window.clearTimeout(reasoningSavedTimerRef.current);
        setPendingReasoningEffort(target);
        patchSessionCache(session.id, item => ({ ...item, reasoningEffort: target }), { cancelInFlight: true });
      },
      onSuccess: result => {
        const { discoveredModels, ...updatedSession } = result;
        if (discoveredModels) {
          qc.setQueryData(agentModelsQueryKey(session.agentId, updatedSession.model, session.sshHost, effectiveEngine, session.nodeId), discoveredModels);
          if (!session.sshHost && !isRemoteSession && !discoveredModels.warning) {
            writeCachedAgentModels(session.agentId, updatedSession.model, discoveredModels, undefined, Date.now(), effectiveEngine);
          }
        }
        setPendingReasoningEffort(undefined);
        const activeModel = modelSwitchLaneRef.current.pending;
        patchSessionCache(updatedSession.id, () => ({
          ...updatedSession,
          ...(activeModel !== undefined ? { model: activeModel } : {})
        }), { cancelInFlight: true });
        setReasoningJustSwitched(true);
        reasoningSavedTimerRef.current = window.setTimeout(() => setReasoningJustSwitched(false), 1200);
      },
      onRollback: (previousValue, message) => {
        setPendingReasoningEffort(undefined);
        patchSessionCache(session.id, item => ({ ...item, reasoningEffort: previousValue }));
        setActionError(message);
        syncToastRef.current.show(L(`切换思考深度失败：${message}`, `Failed to switch reasoning effort: ${message}`), 'error');
      }
    });
  }, [effectiveEngine, isRemoteSession, patchSessionCache, qc, session.agentId, session.id, session.nodeId, session.reasoningEffort, session.sshHost]);

  const handlePatchOutputPlugins = useCallback((patch: Record<string, boolean | null>, activePluginId?: string) => {
    if (session.archivedAt) return;
    if (!Object.keys(patch).length) return;
    const latestSession = qc.getQueryData<Session[]>(['sessions'])?.find(item => item.id === session.id) ?? session;
    const previousPlugins = latestSession.outputPlugins;
    const previousAsk = typeof latestSession.askUserQuestionEnabled === 'boolean' ? latestSession.askUserQuestionEnabled : null;
    const merged = mergeSessionOutputPluginsPatch(previousPlugins, patch, previousAsk);
    const nextAsk = typeof merged[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID] === 'boolean'
      ? merged[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]
      : null;

    const version = ++pluginSwitchVersionRef.current;
    pluginSwitchInFlightRef.current = true;
    setActionError(undefined);
    setSwitchingPluginId(activePluginId);
    setPluginsJustSwitched(true);
    window.clearTimeout(pluginSavedTimerRef.current);
    pluginSavedTimerRef.current = window.setTimeout(() => setPluginsJustSwitched(false), 900);
    qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
      item.id === session.id
        ? { ...item, outputPlugins: Object.keys(merged).length ? merged : undefined, askUserQuestionEnabled: nextAsk }
        : item
    )));
    void api.setSessionOutputPlugins(session.id, patch).then(updatedSession => {
      if (pluginSwitchVersionRef.current !== version) return;
      pluginSwitchInFlightRef.current = false;
      setSwitchingPluginId(undefined);
      const activeModel = modelSwitchLaneRef.current.pending;
      const activeReasoning = reasoningSwitchLaneRef.current.pending;
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => item.id === updatedSession.id ? {
        ...updatedSession,
        ...(activeModel !== undefined ? { model: activeModel } : {}),
        ...(activeReasoning !== undefined ? { reasoningEffort: activeReasoning } : {})
      } : item));
    }).catch(error => {
      if (pluginSwitchVersionRef.current !== version) return;
      pluginSwitchInFlightRef.current = false;
      setSwitchingPluginId(undefined);
      setPluginsJustSwitched(false);
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
        item.id === session.id
          ? { ...item, outputPlugins: previousPlugins, askUserQuestionEnabled: previousAsk }
          : item
      )));
      const message = error instanceof Error ? error.message : String(error);
      setActionError(message);
      syncToastRef.current.show(L(`切换交互插件失败：${message}`, `Failed to toggle output plugin: ${message}`), 'error');
    });
  }, [qc, session.archivedAt, session.askUserQuestionEnabled, session.id, session.outputPlugins]);

  const larkBoundSessionRef = useRef(false);
  const handleSetOutputPlugin = useCallback((pluginId: string, next: boolean | null) => {
    handlePatchOutputPlugins({ [pluginId]: next }, pluginId);
    if (next === true && larkBoundSessionRef.current) {
      const target = composerOutputPlugins.find(item => item.id === pluginId);
      const larkUnsupported = Boolean(
        target
        && (target.unsupportedChannels?.includes('lark') || target.capabilities?.lark === false)
      );
      if (larkUnsupported) {
        syncToastRef.current.show(
          L(
            '已在本会话开启 GenUI。注意：飞书通道不支持交互渲染，仅 Web / 桌面端可见，同步到飞书的内容会自动降级为纯文本摘要。',
            'Enabled for this session. Note: Feishu/Lark does not support GenUI interactive rendering (Web & Desktop only); synced Feishu/Lark replies degrade to plain-text summaries.'
          ),
          'info'
        );
      }
    }
  }, [L, composerOutputPlugins, handlePatchOutputPlugins]);

  const handleResetAllOutputPlugins = useCallback(() => {
    const patch: Record<string, null> = {};
    for (const item of composerOutputPlugins) {
      if (item.override !== null) patch[item.id] = null;
    }
    if (Object.keys(patch).length) handlePatchOutputPlugins(patch);
  }, [composerOutputPlugins, handlePatchOutputPlugins]);

  const handleSetOrchestratorMode = useCallback((nextMode: SessionOrchestratorMode) => {
    if (!canToggleSuperagent) return;
    const latestSession = qc.getQueryData<Session[]>(['sessions'])?.find(item => item.id === session.id) ?? session;
    const previousMode: SessionOrchestratorMode = latestSession.orchestratorMode ?? 'off';
    const version = ++orchestratorSwitchVersionRef.current;
    orchestratorSwitchInFlightRef.current = true;
    setSwitchingOrchestrator(true);
    setActionError(undefined);
    qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
      item.id === session.id ? { ...item, orchestratorMode: nextMode } : item
    )));
    void api.setSessionOrchestrator(session.id, { orchestratorMode: nextMode }).then(updatedSession => {
      if (orchestratorSwitchVersionRef.current !== version) return;
      orchestratorSwitchInFlightRef.current = false;
      setSwitchingOrchestrator(false);
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
        item.id === updatedSession.id ? { ...item, ...updatedSession } : item
      )));
      syncToastRef.current.show(
        nextMode === 'on'
          ? L("已开启 SuperAgent 编排模式：可拆活派发子会话并接收异步督办", "SuperAgent mode enabled: can dispatch side tasks with async supervision")
          : nextMode === 'once'
            ? L("已设为单轮 SuperAgent 编排：下一条消息生效后自动关闭", "1-turn SuperAgent mode armed for the next message")
            : L("已关闭 SuperAgent 编排模式，恢复普通直接执行", "SuperAgent mode disabled — back to direct execution"),
        'info'
      );
    }).catch(error => {
      if (orchestratorSwitchVersionRef.current !== version) return;
      orchestratorSwitchInFlightRef.current = false;
      setSwitchingOrchestrator(false);
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
        item.id === session.id ? { ...item, orchestratorMode: previousMode } : item
      )));
      const message = error instanceof Error ? error.message : String(error);
      setActionError(message);
      syncToastRef.current.show(L(`切换 SuperAgent 模式失败：${message}`, `Failed to update SuperAgent mode: ${message}`), 'error');
    });
  }, [canToggleSuperagent, qc, session]);

  const switchingModel = pendingModel !== undefined;
  const switchingReasoningEffort = pendingReasoningEffort !== undefined;
  const resolvedCurrentModel = session.model ?? models.data?.defaultModel ?? agent?.model;
  const hasKnownModel = Boolean((pendingModel ?? resolvedCurrentModel)?.trim());
  const modelReadiness = getModelReadiness({
    loaded: models.data !== undefined || hasKnownModel,
    loading: models.data === undefined && !hasKnownModel && (models.isPending || models.isFetching || refreshModels.isPending),
    switching: switchingModel,
    failed: models.data === undefined && !hasKnownModel && models.isError
  });

  useBufferedEventStream({
    sessionId: session.id,
    nodeId: session.nodeId,
    enabled: shouldEnableSessionEventStream({
      isSuccess: events.isSuccess,
      hasData: events.data !== undefined,
      isRemoteNodeOffline
    }),
    runId: session.runId,
    queryClient: qc,
    onReconnect: () => {
      // 断线期间漏掉的 task/status 事件不会补发：重连后立刻重取任务、会话状态并自愈本轮事件。
      void tasks.refetch();
      void sessionRecoveries.refetch();
      void sessionPluginInteractions.refetch();
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      if (isRemoteSession) void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
      healNextFetch.current = true;
      void events.refetch();
    },
    onOutputPluginInteraction: record => {
      if (record.sessionId !== session.id) return;
      upsertPersistedPluginInteraction({
        pluginId: record.pluginId,
        instanceId: record.instanceId,
        payload: record.payload
      });
    },
    onRecoveryEvent: record => {
      qc.setQueryData<{ items: TaskRecoveryRecord[] }>(['session-recoveries', session.id], current => {
        const list = current?.items ?? [];
        const exists = list.some(item => item.id === record.id);
        return {
          items: exists
            ? list.map(item => (item.id === record.id ? record : item))
            : [...list, record]
        };
      });
      void qc.invalidateQueries({ queryKey: ['task-recovery-records'] });
    },
    onSidecarEvent: event => {
      // 改名（用户手改 / Agent 推来）也是走 status 事件的，和 model / reasoningEffort 同一个通道。
      // title 为 null 表示这一档没有名字（回落链的另一档接手），所以显式赋 null 而不是跳过。
      if (event.type === 'status' && 'title' in event.data) qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => item.id === session.id ? { ...item, title: event.data.title ?? undefined, titleSource: event.data.titleSource ?? undefined } : item));
      if (event.type === 'status' && (event.data.state === 'engine_meta' || 'engineMeta' in event.data || 'engineCapabilities' in event.data)) {
        qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => item.id === session.id ? {
          ...item,
          ...(event.data.engineMeta && typeof event.data.engineMeta === 'object' ? { engineMeta: event.data.engineMeta as SessionEngineMeta } : {}),
          ...(event.data.engineCapabilities && typeof event.data.engineCapabilities === 'object' ? { engineCapabilities: event.data.engineCapabilities as EngineCapabilities } : {})
        } : item));
      }
      if (event.type === 'status' && event.data.state === 'model_fallback') {
        const nextModel = typeof event.data.model === 'string' && event.data.model.trim() ? event.data.model.trim() : undefined;
        if (!modelSwitchLaneRef.current.pending) {
          patchSessionCache(session.id, item => ({ ...item, model: nextModel }));
        }
        if (!session.sshHost && !isRemoteSession) clearCachedAgentModels(session.agentId);
        void qc.invalidateQueries({ queryKey: ['agent-models', session.agentId] });
        if (event.data.agentModelUpdated) {
          void qc.invalidateQueries({ queryKey: ['agents-admin'] });
          void qc.invalidateQueries({ queryKey: ['agents'] });
        }
        if (typeof event.data.message === 'string' && event.data.message.trim()) {
          syncToastRef.current.show(event.data.message.trim(), 'info');
        }
      }
      if (event.type === 'status' && event.data.state === 'session_rebuilt') {
        const nextModel = typeof event.data.model === 'string' && event.data.model.trim() ? event.data.model.trim() : undefined;
        if (nextModel && !modelSwitchLaneRef.current.pending) {
          patchSessionCache(session.id, item => ({ ...item, model: nextModel }));
        }
        if (typeof event.data.message === 'string' && event.data.message.trim() && !modelSwitchLaneRef.current.pending) {
          syncToastRef.current.show(event.data.message.trim(), 'info');
        }
      }
      if (event.type === 'status' && (Object.hasOwn(event.data, 'orchestratorMode') || Object.hasOwn(event.data, 'orchestratorMaxDepth')) && !orchestratorSwitchInFlightRef.current) {
        patchSessionCache(session.id, item => ({
          ...item,
          ...(typeof event.data.orchestratorMode === 'string' ? { orchestratorMode: event.data.orchestratorMode as SessionOrchestratorMode } : {}),
          ...(typeof event.data.orchestratorMaxDepth === 'number' ? { orchestratorMaxDepth: event.data.orchestratorMaxDepth } : {})
        }));
      }
      if (event.type === 'status' && Object.hasOwn(stateLabels, event.data.state)) patchSessionCache(session.id, item => ({
        ...item,
        state: event.data.state,
        error: typeof event.data.error === 'string' ? event.data.error : undefined,
        ...(Object.hasOwn(event.data, 'interruptIntent')
          ? { interruptIntent: typeof event.data.interruptIntent === 'string' ? event.data.interruptIntent : undefined }
          : event.data.state !== 'interrupted' ? { interruptIntent: undefined } : {}),
        ...(typeof event.data.model === 'string' && !modelSwitchLaneRef.current.pending ? { model: event.data.model } : {}),
        ...(typeof event.data.reasoningEffort === 'string' && !reasoningSwitchLaneRef.current.pending ? { reasoningEffort: event.data.reasoningEffort } : {}),
        ...(Object.hasOwn(event.data, 'engineMeta') && event.data.engineMeta && typeof event.data.engineMeta === 'object'
          ? { engineMeta: event.data.engineMeta as SessionEngineMeta }
          : {}),
        ...(Object.hasOwn(event.data, 'engineCapabilities') && event.data.engineCapabilities && typeof event.data.engineCapabilities === 'object'
          ? { engineCapabilities: event.data.engineCapabilities as EngineCapabilities }
          : {}),
        ...(Object.hasOwn(event.data, 'askUserQuestionEnabled') && !pluginSwitchInFlightRef.current
          ? { askUserQuestionEnabled: typeof event.data.askUserQuestionEnabled === 'boolean' ? event.data.askUserQuestionEnabled : null }
          : {}),
        ...(Object.hasOwn(event.data, 'outputPlugins') && !pluginSwitchInFlightRef.current
          ? {
              outputPlugins: event.data.outputPlugins && typeof event.data.outputPlugins === 'object' && Object.keys(event.data.outputPlugins).length > 0
                ? event.data.outputPlugins
                : undefined
            }
          : {})
      }));
      if (event.type === 'task' && event.data.task) {
        const task = event.data.task as Task;
        qc.setQueryData<Task[]>(['tasks', session.id], current => upsertTask(current, task));
        // SSE 可能比 send 响应先到：这里同样认领、并在任务开始后把乐观消息标成 settled。
        setOptimisticMessages(current => bindOptimisticTask(current, task));
        if (task.status === 'cancelled' || task.status === 'failed') {
          clearOptimisticInteractionForTask(task);
        }
      }
      if ((event.type === 'text' && event.data?.role === 'user') || event.type === 'completed') {
        qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => (
          item.id === session.id ? applySessionActivityFromSseEvent(item, event) : item
        )));
      }
    }
  });

  const handleQuoteReply = useCallback((text: string, label?: string, anchor?: QuoteAnchor) => {
    const normalized = normalizeQuotedText(text);
    if (!normalized) return;
    // 累加不覆盖：默认按正文阅读顺序插入（若用户尚未手动拖拽改序），同锚点同文去重并重新展开原地批注。
    let duplicateId: string | undefined;
    let openedId: string | undefined;
    const contentEl = timelineScroll.contentRef.current;

    setQuoteDrafts(current => {
      let insertIndex: number | undefined;
      if (anchor && !hasManualQuoteOrderRef.current && contentEl && current.length > 0) {
        const candidateAnchor = resolveQuoteAnchorInDom(contentEl, {
          id: '__candidate__',
          excerpt: normalized,
          reply: '',
          anchor
        });
        if (candidateAnchor) {
          const existingPositions = current.map((item, idx) => {
            const resolved = resolveQuoteAnchorInDom(contentEl, item);
            return resolved
              ? { documentOrderY: resolved.documentOrderY, documentOrderX: resolved.documentOrderX }
              : { documentOrderY: Number.MAX_SAFE_INTEGER - (current.length - idx), documentOrderX: 0 };
          });
          insertIndex = computeDocumentInsertIndex(existingPositions, candidateAnchor);
        }
      }
      const result = insertQuoteDraft(current, normalized, { label, anchor, insertIndex });
      duplicateId = result.duplicateId;
      openedId = result.addedId ?? result.duplicateId;
      return result.drafts;
    });

    requestAnimationFrame(() => {
      if (openedId) {
        setActiveAnnotationId(openedId);
      }
      if (duplicateId) {
        setQuoteFlashId(duplicateId);
        setTimeout(() => setQuoteFlashId(current => current === duplicateId ? undefined : current), 900);
      }
    });
  }, [timelineScroll]);

  const handleUpdateQuoteDraft = useCallback((draftId: string, patch: Partial<QuoteDraft>) => {
    setQuoteDrafts(current => updateQuoteDraft(current, draftId, patch));
  }, []);

  const handleAddQuoteReference = useCallback((draftId: string, reference: ComposerReference) => {
    setQuoteDrafts(current => addQuoteDraftReference(current, draftId, reference));
  }, []);

  const handleRemoveQuoteReference = useCallback((draftId: string, referenceId: string) => {
    setQuoteDrafts(current => removeQuoteDraftReference(current, draftId, referenceId));
  }, []);

  const handleDeleteQuoteDraft = useCallback((draftId: string) => {
    setQuoteDrafts(current => removeQuoteDraft(current, draftId));
    setActiveAnnotationId(current => (current === draftId ? undefined : current));
  }, []);

  const handleReorderQuoteDrafts = useCallback((next: QuoteDraft[]) => {
    hasManualQuoteOrderRef.current = true;
    setQuoteDrafts(next);
  }, []);

  const handleAddWorkstreamMention = useCallback((mention: WorkstreamMention) => {
    setWorkstreamMentions(current => (
      current.some(item => item.id === mention.id)
        ? current.map(item => (item.id === mention.id ? mention : item))
        : [...current, mention].slice(-4)
    ));
  }, []);

  const handleJumpToQuoteInComposer = useCallback((draftId: string) => {
    setFocusQuoteRequest(prev => ({ id: draftId, nonce: (prev?.nonce ?? 0) + 1 }));
    setQuoteFlashId(draftId);
    setTimeout(() => setQuoteFlashId(current => (current === draftId ? undefined : current)), 900);
  }, []);

  const handleLocateInlineAnnotation = useCallback((draftId: string) => {
    const contentEl = timelineScroll.contentRef.current;
    const containerEl = timelineScroll.containerRef.current;
    const draft = quoteDrafts.find(item => item.id === draftId);
    setActiveAnnotationId(draftId);
    if (!contentEl || !containerEl || !draft) return;

    const resolved = resolveQuoteAnchorInDom(contentEl, draft);
    if (resolved?.range) {
      locateAnnotationAbortRef.current?.abort();
      locateAnnotationAbortRef.current = null;
      cancelPendingJump();
      timelineScroll.pauseFollowing();
      scrollMatchIntoView(containerEl, resolved.range);
      return;
    }

    const sessionId = session.id;
    locateAnnotationAbortRef.current?.abort();
    const ctl = new AbortController();
    locateAnnotationAbortRef.current = ctl;

    const waitTwoFrames = () => new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    const tryScrollAnchorInDom = (fallbackTurnId?: string): boolean => {
      const liveContent = timelineScroll.contentRef.current;
      const liveContainer = timelineScroll.containerRef.current;
      if (!liveContent || !liveContainer) return false;
      const retry = resolveQuoteAnchorInDom(liveContent, draft);
      if (retry?.range) {
        timelineScroll.pauseFollowing();
        scrollMatchIntoView(liveContainer, retry.range);
        return true;
      }
      if (fallbackTurnId) {
        return flashTurnInContainer(fallbackTurnId, { center: true });
      }
      return false;
    };

    void (async () => {
      try {
        const cachedEvents = qc.getQueryData<DockEvent[]>(['events', sessionId]) ?? [];
        const knownTurnId = draft.anchor?.turnId ?? findTurnIdForQuoteInEvents(cachedEvents, draft);

        // 路径 A：已知所属轮次（新草稿自带 anchor.turnId 或在已缓存事件中反查命中）。
        if (knownTurnId) {
          if (liveTimelineTurnsRef.current.some(turn => turn.turnId === knownTurnId)) {
            cancelPendingJump();
            if (detachedWindowRef.current) exitDetachedWindow({ scrollToBottom: false });
            anchoredFirstVisibleTurnIdRef.current = null;
            setVisibleTurnCount(current => expandVisibleCountForTurn(liveTimelineTurnsRef.current, current, knownTurnId, 4));
            await waitTwoFrames();
            if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
            tryScrollAnchorInDom(knownTurnId);
            return;
          }
          const indexEntry = turnsIndexQuery.data?.turns.find(entry => entry.turnId === knownTurnId);
          if (olderHistoryRef.current.hasMore || indexEntry) {
            const outcome = await jumpToTurn(
              {
                turnId: knownTurnId,
                ...(indexEntry ? { startSequence: indexEntry.startSequence } : {}),
                inLoadedWindow: false
              },
              { suppressAnchorScroll: true }
            );
            if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
            if (outcome) {
              await waitTwoFrames();
              if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
              tryScrollAnchorInDom(knownTurnId);
              return;
            }
          }
        }

        // 路径 B：兼容旧持久化草稿（无 turnId）—— 先展开本地窗口，再在 olderHistory.hasMore 时向服务端按页补拉（SF-5）。
        if (detachedWindowRef.current || visibleTurnsWindowRef.current.hiddenCount > 0) {
          cancelPendingJump();
          if (detachedWindowRef.current) exitDetachedWindow({ scrollToBottom: false });
          anchoredFirstVisibleTurnIdRef.current = null;
          setVisibleTurnCount(liveTimelineTurnsRef.current.length);
          await waitTwoFrames();
          if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
          if (tryScrollAnchorInDom()) return;
        }

        let meta = olderHistoryRef.current;
        if (!meta.hasMore || meta.oldestSequence === null) return;
        timelineScroll.pauseFollowing();
        let guard = 0;
        while (meta.hasMore && meta.oldestSequence !== null && guard < 30) {
          if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
          guard += 1;
          const page = await api.eventsTimelinePage(sessionId, {
            tailTurns: OLDER_SERVER_PAGE_TURNS,
            before: meta.oldestSequence
          }, ctl.signal);
          if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
          const prevOldest = meta.oldestSequence;
          const fetchedTurns = countUserTurnsInEvents(page.events);
          meta = {
            hasMore: page.hasMore && page.oldestSequence !== prevOldest,
            oldestSequence: page.oldestSequence,
            totalTurns: page.totalTurns,
            totalEvents: page.totalEvents,
            unloadedTurns: page.hasMore && page.oldestSequence !== prevOldest
              ? Math.max(0, meta.unloadedTurns - fetchedTurns)
              : 0
          };
          rememberOlderHistory(sessionId, meta);
          setOlderHistory(meta);
          qc.setQueryData<DockEvent[]>(['events', sessionId], current => mergeOlderEventsPage(current ?? [], page.events));

          const matchedTurnId = findTurnIdForQuoteInEvents(page.events, draft);
          if (matchedTurnId || !meta.hasMore || !page.events.length) {
            anchoredFirstVisibleTurnIdRef.current = null;
            setVisibleTurnCount(current => (
              matchedTurnId
                ? Math.max(current + Math.max(OLDER_SERVER_PAGE_TURNS, fetchedTurns), liveTimelineTurnsRef.current.length + fetchedTurns)
                : current + Math.max(OLDER_SERVER_PAGE_TURNS, fetchedTurns)
            ));
            await waitTwoFrames();
            if (ctl.signal.aborted || activeSessionIdRef.current !== sessionId) return;
            if (tryScrollAnchorInDom(matchedTurnId)) return;
            if (!page.events.length) break;
          }
        }
      } catch {
        // 主动取消或网络波动时静默收尾
      } finally {
        if (locateAnnotationAbortRef.current === ctl) locateAnnotationAbortRef.current = null;
      }
    })();
  }, [quoteDrafts, timelineScroll, session.id, qc, cancelPendingJump, exitDetachedWindow, flashTurnInContainer, jumpToTurn, turnsIndexQuery.data]);

  const sessionContextMenuScopeRef = useRef<SessionContextMenuScope | null>(null);
  sessionContextMenuScopeRef.current = {
    sessionId: session.id,
    cwd: session.cwd,
    isArchived: Boolean(session.archivedAt),
    canQuote: !session.archivedAt && !mainNeedsRestart,
    canOpenLocally: localOpenEligibility.allowed,
    remoteOnlyReason: !localOpenEligibility.allowed && (localOpenEligibility.reason === 'remote_node' || localOpenEligibility.reason === 'ssh')
      ? localOpenEligibility.reason
      : undefined,
    openers: systemOpeners.data,
    onRefreshOpeners: () => { void qc.invalidateQueries({ queryKey: SYSTEM_OPENERS_QUERY_KEY }); },
    onQuoteReply: handleQuoteReply,
    onRefillInput: text => {
      if (composerTextarea.current) {
        composerTextarea.current.setValue(text);
      } else {
        setPrompt(text);
      }
      requestAnimationFrame(() => composerTextarea.current?.focus());
    },
    onSearchInSession: query => {
      setSearchOpen(true);
      setSearchQuery(query);
      setSearchIndex(0);
      requestAnimationFrame(() => {
        const input = searchInputRef.current;
        if (!input) return;
        input.focus();
        input.select();
      });
    },
    onExportSelectionImage: payload => setSelectionExportPayload(payload),
    onOpenShareImageStudio: options => openShareImageStudio(options),
    onEnterShareSelectMode: initialIds => enterShareSelectMode(initialIds),
    onExportTrace: () => openAppDialog('export-trace', { sessionId: session.id }),
    onOpenRawLog: () => {
      if (onOpenRawLog) {
        onOpenRawLog(session.id);
      } else {
        useDockStore.getState().openTab({
          id: `raw:${session.id}`,
          kind: 'raw',
          anchorSessionId: session.id,
          title: L('原始日志', 'Raw Logs')
        }, session.id);
      }
    },
    onOpenFilePreview: opts => useDockStore.getState().openFilePreview({ sessionId: session.id, ...opts }),
    onOpenPaperReader: opts => useDockStore.getState().openPaperReader({ sessionId: session.id, ...opts }),
    paperReadingAllowed
  };

  useEffect(() => {
    const el = paneRootRef.current;
    if (!el) return;
    return registerSessionContextMenuScope(el, {
      get sessionId() { return sessionContextMenuScopeRef.current!.sessionId; },
      get cwd() { return sessionContextMenuScopeRef.current!.cwd; },
      get isArchived() { return sessionContextMenuScopeRef.current!.isArchived; },
      get canQuote() { return sessionContextMenuScopeRef.current!.canQuote; },
      get canOpenLocally() { return sessionContextMenuScopeRef.current!.canOpenLocally; },
      get remoteOnlyReason() { return sessionContextMenuScopeRef.current!.remoteOnlyReason; },
      get openers() { return sessionContextMenuScopeRef.current!.openers; },
      onRefreshOpeners: () => sessionContextMenuScopeRef.current?.onRefreshOpeners?.(),
      onQuoteReply: (text, label, anchor) => sessionContextMenuScopeRef.current?.onQuoteReply(text, label, anchor),
      onRefillInput: text => sessionContextMenuScopeRef.current?.onRefillInput(text),
      onSearchInSession: query => sessionContextMenuScopeRef.current?.onSearchInSession(query),
      onExportSelectionImage: payload => sessionContextMenuScopeRef.current?.onExportSelectionImage(payload),
      onOpenShareImageStudio: options => sessionContextMenuScopeRef.current?.onOpenShareImageStudio(options),
      onEnterShareSelectMode: initialIds => sessionContextMenuScopeRef.current?.onEnterShareSelectMode(initialIds),
      onExportTrace: () => sessionContextMenuScopeRef.current?.onExportTrace(),
      onOpenRawLog: () => sessionContextMenuScopeRef.current?.onOpenRawLog(),
      onOpenFilePreview: opts => sessionContextMenuScopeRef.current?.onOpenFilePreview(opts),
      onOpenPaperReader: opts => sessionContextMenuScopeRef.current?.onOpenPaperReader?.(opts),
      get paperReadingAllowed() { return sessionContextMenuScopeRef.current!.paperReadingAllowed; }
    });
  }, []);

  const handleInteractOutputPlugin = useMemoizedFn(async (
    plugin: OutputPluginMetadata,
    spec: unknown,
    input: unknown
  ) => {
    if (session.archivedAt) return;
    const def = outputPluginRegistry.get(plugin.id);
    const instanceId = def ? def.getInstanceId(spec) : String((spec as { id?: string })?.id ?? '');
    if (!instanceId) return;
    const title = def?.getTitle?.(spec);
    const key = outputPluginInstanceKey(plugin.id, instanceId);

    const payloadInput = (input ?? {}) as {
      answers?: AskUserQuestionAnswerItem[];
      skip?: boolean;
      decision?: 'confirm' | 'cancel';
      decisionLabel?: string;
      risk?: 'low' | 'medium' | 'high';
      comment?: string;
      actionValue?: string;
      actionLabel?: string;
      fields?: DeclarativeInteractionField[];
      note?: string;
    };
    const isSkip = Boolean(payloadInput.skip);

    const currentTasks = qc.getQueryData<Task[]>(['tasks', session.id]) ?? tasks.data;
    const shouldQueue = !isSkip && !startsImmediately(session.state, 'queue', currentTasks);
    const createdAt = new Date().toISOString();
    const optimisticId = createOptimisticMessageId();
    const preview = shouldQueue
      ? buildOptimisticInteractionPreview({
          plugin,
          registry: outputPluginRegistry,
          instanceId,
          title,
          createdAt,
          input: payloadInput
        })
      : undefined;

    setSubmittingPluginKey(current => (current ? current : key));
    setPluginSubmitErrors(current => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    if (preview) {
      setOptimisticMessages(current => [
        ...current,
        {
          id: optimisticId,
          prompt: preview.prompt,
          origin: preview.origin,
          interactionKey: preview.interactionKey,
          createdAt,
          placement: 'queue'
        }
      ]);
    }
    try {
      const result = await api.interactOutputPlugin(session.id, plugin.id, {
        instanceId,
        ...(title ? { title } : {}),
        ...(payloadInput.answers ? { answers: payloadInput.answers } : {}),
        ...(isSkip ? { skip: true } : {}),
        ...(payloadInput.decision ? { decision: payloadInput.decision } : {}),
        ...(payloadInput.decisionLabel ? { decisionLabel: payloadInput.decisionLabel } : {}),
        ...(payloadInput.risk ? { risk: payloadInput.risk } : {}),
        ...(payloadInput.comment ? { comment: payloadInput.comment } : {}),
        ...(payloadInput.actionValue ? { actionValue: payloadInput.actionValue } : {}),
        ...(payloadInput.actionLabel ? { actionLabel: payloadInput.actionLabel } : {}),
        ...(payloadInput.fields ? { fields: payloadInput.fields } : {}),
        ...(payloadInput.note ? { note: payloadInput.note } : {}),
        ...(!isSkip ? { clientMessageId: createClientMessageId() } : {})
      });
      if ('alreadySubmitted' in result) {
        if (preview) {
          setOptimisticMessages(current => current.filter(item => item.id !== optimisticId));
        }
        setOptimisticPluginInteractions(current => ({ ...current, [key]: { payload: result.existing } }));
        upsertPersistedPluginInteraction({ pluginId: plugin.id, instanceId, payload: result.existing });
        syncToastRef.current.show(L("该交互卡片已在其他端完成处理，已同步最新状态", "Already resolved from another client; synced latest state"), 'info');
        void sessionPluginInteractions.refetch();
        void events.refetch();
        void tasks.refetch();
        return;
      }
      if (isSkip || result.skipped || !result.task) {
        setOptimisticPluginInteractions(current => ({ ...current, [key]: { payload: result.payload } }));
        upsertPersistedPluginInteraction({
          pluginId: result.pluginId,
          instanceId: result.instanceId,
          payload: result.payload
        });
        return;
      }
      const existing = qc.getQueryData<Task[]>(['tasks', session.id])?.find(item => item.id === result.task!.id);
      const task = existing ? mergeTaskSnapshots([existing], [result.task])[0]! : result.task;
      setOptimisticPluginInteractions(current => ({ ...current, [key]: { payload: result.payload, taskId: task.id } }));
      upsertPersistedPluginInteraction({
        pluginId: result.pluginId,
        instanceId: result.instanceId,
        payload: result.payload
      });
      qc.setQueryData<Task[]>(['tasks', session.id], current => upsertTask(current, task));
      const queuedAhead = (result.task as Task & { queuedAhead?: number }).queuedAhead ?? 0;
      const waits = task.status === 'queued' && (shouldQueue || queuedAhead > 0);
      if (preview) {
        setOptimisticMessages(current => {
          const bound = bindOptimisticTask(current, task, optimisticId);
          return waits ? bound.map(item => (item.id === optimisticId ? { ...item, placement: 'queue' } : item)) : bound;
        });
      } else if (waits) {
        setOptimisticMessages(current => [
          ...current,
          {
            id: optimisticId,
            prompt: task.prompt,
            ...(task.origin ? { origin: task.origin } : {}),
            createdAt: task.createdAt,
            placement: 'queue',
            taskId: task.id
          }
        ]);
      }
      if (!waits) exitDetachedWindow({ scrollToBottom: true });
      void events.refetch();
      void tasks.refetch();
    } catch (error) {
      if (preview) {
        setOptimisticMessages(current => current.filter(item => item.id !== optimisticId));
      }
      const message = error instanceof Error ? error.message : L("提交操作失败，请重试", "Failed to submit action. Please retry.");
      setPluginSubmitErrors(current => ({ ...current, [key]: message }));
    } finally {
      setSubmittingPluginKey(current => (current === key ? undefined : current));
    }
  });

  const submit = (submittedValue: string) => {
    if (modelReadiness.kind === 'blocked' || send.isPending || sendInFlight.current) return;
    if (btwEnabled && onSideChat) {
      const btw = matchSideChatTrigger(submittedValue, btwTriggerPrefix);
      if (btw.matched) {
        const references = composerReferences;
        const contextDrafts = quoteDrafts;
        const contextMentions = workstreamMentions;
        const initialPrompt = serializeComposerContext(contextDrafts, contextMentions, buildPrompt(btw.prompt, references, [])) || undefined;
        composerTextarea.current?.setValue('');
        setPrompt('');
        setComposerReferences([]);
        setQuoteDrafts([]);
        setWorkstreamMentions([]);
        setActiveAnnotationId(undefined);
        setActionError(undefined);
        draftWriter.cancel();
        clearSessionDraft(getBrowserDraftStorage(), session.id);
        void Promise.resolve(onSideChat(session, { ...(initialPrompt ? { initialPrompt } : {}), fromBtw: true })).catch(error => {
          const liveDraft = readLiveDraft();
          if (!liveDraft.trim()) {
            setPrompt(submittedValue);
            setComposerReferences(current => current.length ? current : references);
            setQuoteDrafts(current => current.length ? current : contextDrafts);
            setWorkstreamMentions(current => current.length ? current : contextMentions);
          }
          setActionError(error instanceof Error ? error.message : String(error));
        });
        return;
      }
    }
    // 唯一来源是点击/回车那一刻编辑器的文档快照，而不是可能还停在上一拍的 prompt。
    const contextDrafts = quoteDrafts;
    const contextMentions = workstreamMentions;
    const hasContext = hasComposerContext(contextDrafts, contextMentions);
    const activePaperQuote = paperQuote;
    let message: string;
    if (activePaperQuote) {
      const userQuestion = submittedValue.trim();
      const paperPrompt = buildPaperActionPrompt({
        action: userQuestion ? 'ask' : 'explain',
        title: activePaperQuote.title,
        paperId: activePaperQuote.paperId,
        page: activePaperQuote.page,
        quote: activePaperQuote.quote,
        ...(userQuestion ? { customQuestion: userQuestion } : {})
      });
      message = serializeComposerContext(contextDrafts, contextMentions, buildPrompt(paperPrompt, composerReferences, advertisedCommands.map(command => command.name)));
    } else {
      message = serializeComposerContext(contextDrafts, contextMentions, buildPrompt(submittedValue, composerReferences, advertisedCommands.map(command => command.name)));
    }
    if (!message) return;
    const mode = busyStates.has(session.state) ? sendMode : 'queue';
    // 落点在提交时就定：马上执行的进时间线并退窗回底；要排队的只进「等待发送」面板，时间线与跳窗保持不动（MF-5）。
    const placement = startsImmediately(session.state, mode, tasks.data) ? 'timeline' : 'queue';
    if (placement === 'timeline') {
      exitDetachedWindow({ scrollToBottom: true });
    }
    // 直接清编辑器，不能只等 setPrompt('')：如果 200ms 防抖还没把刚输入的文本同步到
    // state，prompt 本来就是空串，setPrompt('') 不产生新值，编辑器永远不会被清空；
    // 随后迟到的 onChange 还会把已发送文本写回输入框和草稿。
    composerTextarea.current?.setValue('');
    setPrompt('');
    if (activePaperQuote) setPaperQuote(undefined);
    sendInFlight.current = true;
    // 每次提交一个 id；同一次提交被浏览器重放时请求体不变，服务端据此去重。
    send.mutate({ message, mode, placement, draft: submittedValue, references: composerReferences, ...(hasContext ? { context: { drafts: contextDrafts, mentions: contextMentions } } : {}), optimisticId: createOptimisticMessageId(), clientMessageId: createClientMessageId() });
  };

  // 点击生成式交互视图（GenUI）里的透明明文跟进按钮：作为一条清晰可见的普通用户消息发给当前会话，绝不静默执行或伪造审批。
  // 使用 useMemoizedFn 保持回调引用恒定，避免 send/tasks 变动击穿全部历史 TimelineItem / ActivityPanel / MarkdownContent 的 React.memo。
  const handleGenUiFollowUp = useMemoizedFn((rawMessage: string) => {
    const trimmed = rawMessage.trim();
    if (!trimmed || session.archivedAt || mainNeedsRestart || modelReadiness.kind === 'blocked') return;
    if (send.isPending || sendInFlight.current) return;
    const mode = busyStates.has(session.state) ? sendMode : 'queue';
    const placement = startsImmediately(session.state, mode, tasks.data) ? 'timeline' : 'queue';
    if (placement === 'timeline') exitDetachedWindow({ scrollToBottom: true });
    sendInFlight.current = true;
    send.mutate({
      message: trimmed,
      mode,
      placement,
      draft: trimmed,
      references: [],
      quote: undefined,
      optimisticId: createOptimisticMessageId(),
      clientMessageId: createClientMessageId()
    });
  });

  const handleInlineAnnotationSubmitAll = useMemoizedFn(() => {
    submit(composerTextarea.current?.getValue() ?? prompt);
  });
  const inlineAnnotationSkills = skills.data ?? EMPTY_SKILLS;
  const inlineAnnotationBuiltinCommands = useMemo(() => {
    if (!btwEnabled || !onSideChat) return EMPTY_BUILTIN_COMMANDS;
    const cmd = sideChatBuiltinCommand(btwTriggerPrefix);
    return cmd ? [cmd] : EMPTY_BUILTIN_COMMANDS;
  }, [btwEnabled, btwTriggerPrefix, onSideChat]);

  // 阅读模式快捷交互：Ask 把选中段落挂到输入框引用条并聚焦；AI 总结等走 prompt 派发。
  useEffect(() => {
    if (!paperDispatch) return;
    useDockStore.getState().clearPaperDispatch(session.id);
    if (paperDispatch.paperQuote) {
      setPaperQuote(paperDispatch.paperQuote);
      requestAnimationFrame(() => composerTextarea.current?.focus());
      return;
    }
    const dispatchedPrompt = paperDispatch.prompt;
    if (!dispatchedPrompt) return;
    if (paperDispatch.autoSend && modelReadiness.kind !== 'blocked' && !send.isPending && !sendInFlight.current) {
      const mode = busyStates.has(session.state) ? sendMode : 'queue';
      const placement = startsImmediately(session.state, mode, tasks.data) ? 'timeline' : 'queue';
      if (placement === 'timeline') exitDetachedWindow({ scrollToBottom: true });
      sendInFlight.current = true;
      send.mutate({
        message: dispatchedPrompt,
        mode,
        placement,
        draft: dispatchedPrompt,
        references: [],
        quote: undefined,
        optimisticId: createOptimisticMessageId(),
        clientMessageId: createClientMessageId()
      });
      return;
    }
    setPrompt(current => current.trim() ? `${current.trimEnd()}\n\n${dispatchedPrompt}` : dispatchedPrompt);
    requestAnimationFrame(() => composerTextarea.current?.focus());
  }, [exitDetachedWindow, modelReadiness.kind, paperDispatch, send, sendMode, session.id, session.state, tasks.data]);
  // 飞书来源会话：sourceId 里带 chatId，可以生成 applink 直接跳回该群/私聊。
  // 话题会话没有官方 thread 级直达链接，退化为「进群」，用 exact 标记给个提示。
  const larkLink = session.source === 'lark' ? larkSessionAppLink(session.sourceId) : undefined;
  // 已经托管给机器人后，托管群就是唯一的飞书入口：隐藏原来的飞书来源链接，避免看起来有两个通道。
  const handover = useQuery({ queryKey: ['session-handover', session.id], queryFn: () => api.sessionHandover(session.id), staleTime: 30_000 });
  const handoverInfo = handover.data?.handover ?? undefined;
  const larkBinding = handover.data?.larkBinding ?? undefined;
  const isLarkBoundSession = Boolean(session.source === 'lark' || larkBinding || handoverInfo);
  larkBoundSessionRef.current = isLarkBoundSession;
  const larkTurnSyncEnabled = larkBinding?.effectiveTurnSync?.enabled ?? handoverInfo?.effectiveTurnSync?.enabled;

  // 导入会话从外部 Agent 同步新轮次：用户在 Codex 等原客户端里续聊后，一键把 AgentDock 还没有的轮次补进来。
  // 其他会话的本地同步由 SSE + 聚焦自愈重拉兼顾，不再放按钮。
  const externalName = agent?.name ?? session.agentId;
  const syncExternal = useMutation({
    mutationFn: () => api.syncExternal(session.id),
    onSuccess: async result => {
      const summary = result.added ? L(`已从 ${externalName} 同步 ${result.added} 轮新消息`, `Synced ${result.added} new turn(s) from ${externalName}`) : L(`${externalName} 里没有新消息`, `No new messages in ${externalName}`);
      // 两边交替聊时夹在中间的外部轮次放不进时间线中间，只提示数量。
      syncToast.show(result.skipped ? L(`${summary}；另有 ${result.skipped} 轮是在本会话消息之间发的，无法插入时间线，需要完整历史请重新导入`, `${summary}; ${result.skipped} interleaved turn(s) could not be inserted — re-import for full history`) : summary, 'info');
      // 新轮次已经经 SSE 推过来；再自愈重拉一次兜底（新轮次都在末尾，从最后一轮重拉即可覆盖），避免流断过时漏条。
      healNextFetch.current = true;
      await Promise.all([events.refetch(), tasks.refetch(), qc.invalidateQueries({ queryKey: ['sessions'] })]);
    },
    onError: error => syncToast.show(error.message)
  });

  const act = async (action: string) => { try { setActionError(undefined); await api.action(session.id, action); } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); } };

  const titleFlash = useAiFlash();
  const [editingHeaderTitle, setEditingHeaderTitle] = useState(false);
  const [headerTitleDraft, setHeaderTitleDraft] = useState('');
  useEffect(() => {
    setEditingHeaderTitle(false);
    setHeaderTitleDraft('');
  }, [session.id]);

  const saveHeaderTitle = useMutation({
    mutationFn: (title: string | null) => api.setSessionTitle(session.id, title),
    onSuccess: updated => {
      qc.setQueryData<Session[]>(['sessions'], current => current?.map(item => item.id === updated.id ? updated : item));
      setEditingHeaderTitle(false);
    },
    onError: error => setActionError(error instanceof Error ? error.message : String(error))
  });

  const commitHeaderTitle = () => {
    if (saveHeaderTitle.isPending) return;
    const next = headerTitleDraft.replace(/\s+/g, ' ').trim();
    if (next === (session.customTitle ?? '')) {
      setEditingHeaderTitle(false);
      return;
    }
    saveHeaderTitle.mutate(next || null);
  };

  const buildSessionAiContext = useCallback((): LlmAssistContext => {
    const textEntries = timeline
      .filter(item => item.type === 'text' && typeof item.data.text === 'string' && item.data.text.trim())
      .map(item => ({
        role: item.data.role === 'user' ? 'user' : 'assistant',
        text: String(item.data.text).replace(/\s+/g, ' ').trim().slice(0, 320)
      }));
    const recentMessages = textEntries.length <= 8
      ? textEntries
      : [...textEntries.slice(0, 2), ...textEntries.slice(-6)];
    return {
      sessionTitle: sessionLabel(session, agent?.name),
      agentName: agent?.name ?? session.agentId,
      cwd: session.cwd,
      ...(session.model ? { model: session.model } : {}),
      ...(recentMessages.length ? { recentMessages } : {}),
      ...(effectiveSystemPrompt?.trim() ? { extra: L(`会话 System Prompt 摘要：${effectiveSystemPrompt.trim().slice(0, 260)}`, `Session System Prompt: ${effectiveSystemPrompt.trim().slice(0, 260)}`) } : {})
    };
  }, [timeline, session, agent?.name, effectiveSystemPrompt]);

  const buildTitleAiContext = useCallback((): LlmAssistContext => ({
    ...buildSessionAiContext(),
    field: L("会话标题", "Session Title"),
    purpose: L("根据会话消息与工作区提炼一个简短直观的中文会话标题", "Summarize a short, clear English session title from the conversation and workspace"),
    maxChars: 20
  }), [buildSessionAiContext]);

  // 分享图导出与时间线多选模式状态（切换会话时自动复位）
  const [shareSelectMode, setShareSelectMode] = useState(false);
  const [selectedShareIds, setSelectedShareIds] = useState<Set<string>>(() => new Set());
  const [imageExportState, setImageExportState] = useState<{
    scope: TraceImageScope;
    anchorTurnId?: string;
    anchorItemId?: string;
    initialSelectedIds?: string[];
    initialTraceDetail?: TraceDetailLevel;
  } | null>(null);
  const [selectionExportPayload, setSelectionExportPayload] = useState<SelectionExportPayload | null>(null);

  useEffect(() => {
    setShareSelectMode(false);
    setSelectedShareIds(new Set());
    setImageExportState(null);
    setSelectionExportPayload(null);
  }, [session.id]);

  useEffect(() => {
    if (!shareSelectMode || imageExportState) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !searchOpen) {
        event.preventDefault();
        setShareSelectMode(false);
        setSelectedShareIds(new Set());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shareSelectMode, imageExportState, searchOpen]);

  const selectableShareItems = useMemo(
    () => collectSelectableTraceItems(timelineTurns, { sentPromptByTaskId, assistantLabel: outputLabel, locale }),
    [timelineTurns, sentPromptByTaskId, outputLabel, locale]
  );

  const selectableShareItemsByTurn = useMemo(() => {
    const map = new Map<string, typeof selectableShareItems>();
    for (const item of selectableShareItems) {
      const list = map.get(item.turnId);
      if (list) list.push(item);
      else map.set(item.turnId, [item]);
    }
    return map;
  }, [selectableShareItems]);

  const hasSelectableTraces = useMemo(
    () => selectableShareItems.some(item => !item.isMessage),
    [selectableShareItems]
  );

  const exportableTurnCount = selectableShareItemsByTurn.size;

  const selectedShareCounts = useMemo(() => {
    let messages = 0;
    let traces = 0;
    for (const item of selectableShareItems) {
      if (!selectedShareIds.has(item.id)) continue;
      if (item.isMessage) messages += 1;
      else traces += 1;
    }
    return { total: messages + traces, messages, traces };
  }, [selectableShareItems, selectedShareIds]);

  const openShareImageStudio = useCallback((options: {
    scope: TraceImageScope;
    anchorTurnId?: string;
    anchorItemId?: string;
    initialSelectedIds?: string[];
    initialTraceDetail?: TraceDetailLevel;
  }) => {
    setShareSelectMode(false);
    setImageExportState(options);
  }, []);

  const enterShareSelectMode = useCallback((initialIds?: readonly string[]) => {
    setSelectedShareIds(initialIds && initialIds.length > 0 ? new Set(initialIds) : new Set());
    setImageExportState(null);
    setShareSelectMode(true);
  }, []);

  const selectLatestShareTurn = useCallback(() => {
    const latestTurn = [...timelineTurns].reverse().find(turnHasExportableContent);
    if (!latestTurn) return;
    const defaults = computeDefaultSelectionForTurn(timelineTurns, latestTurn.turnId, 'with_prompt', false);
    setSelectedShareIds(new Set(defaults));
  }, [timelineTurns]);

  const exitShareSelectMode = useCallback(() => {
    setShareSelectMode(false);
    setSelectedShareIds(new Set());
  }, []);

  const handleOpenMultiSelectExport = useCallback(() => {
    const ids = [...selectedShareIds];
    if (ids.length === 0) return;
    const hasActivity = selectableShareItems.some(item => item.kind === 'activity' && selectedShareIds.has(item.id));
    openShareImageStudio({
      scope: 'multiple',
      anchorTurnId: resolveAnchorTurnIdFromSelection(timelineTurns, selectedShareIds),
      initialSelectedIds: ids,
      initialTraceDetail: hasActivity ? 'compact' : 'messages_only'
    });
  }, [selectedShareIds, selectableShareItems, timelineTurns, openShareImageStudio]);

  // ⋯ 菜单：统一收纳当前会话级操作（交互插件、定时任务、系统提示词、飞书托管、同步、归档等），
  // 顶栏只保留搜索、导出对话图片、副屏与「更多」，零重复、高呼吸感。
  const enabledPluginsCount = enabledOutputPluginIds.size;
  const totalPluginsCount = composerOutputPlugins.length;
  const hasPluginOverrides = composerOutputPlugins.some(item => item.override !== null);
  const larkSyncStatusBadge = typeof larkTurnSyncEnabled === 'boolean' ? (
    <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[11px] font-medium ${
      larkTurnSyncEnabled
        ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
        : 'border-zinc-200 bg-zinc-100 text-zinc-500'
    }`}>
      {larkTurnSyncEnabled ? L("已开启", "Enabled") : L("已关闭", "Disabled")}
    </span>
  ) : undefined;
  const nextMobileSuperagentMode: SessionOrchestratorMode = orchestratorMode === 'off' ? 'on' : orchestratorMode === 'on' ? 'once' : 'off';
  const mobileSuperagentTrailing = (
    <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[11px] font-medium ${
      orchestratorMode === 'on'
        ? 'border-sky-200 bg-sky-50 text-sky-700 dark:text-sky-300'
        : orchestratorMode === 'once'
          ? 'border-amber-200 bg-amber-50 text-amber-700'
          : 'border-zinc-200 bg-zinc-100 text-zinc-500'
    }`}>
      {orchestratorMode === 'on' ? L("常开", "On") : orchestratorMode === 'once' ? L("仅本轮", "Once") : L("关闭", "Off")}
    </span>
  );
  const mobileHeaderOverflowItems: SessionMenuItem[] = [
    ...(activeLocalOpener && systemOpeners.data ? [{
      id: 'open-workspace-mobile',
      label: formatOpenWithAppLabel(activeLocalOpener, systemOpeners.data.platform, locale),
      icon: <OpenerAppIcon app={activeLocalOpener} size={16}/>,
      mobileOnly: true,
      onSelect: () => {
        void api.openPath({ path: session.cwd, appId: activeLocalOpener.id, mode: 'open' }).catch(error => {
          syncToastRef.current.show(formatOpenPathError(error, locale), 'error');
        });
      }
    } satisfies SessionMenuItem] : []),
    ...(effectiveCapabilities.liveTerminalAttach && !secondary && onOpenTerminal ? [{
      id: 'open-live-terminal-mobile',
      label: L("打开实时 Agent 终端", "Open Live Agent Terminal"),
      icon: <Terminal size={16}/>,
      mobileOnly: true,
      onSelect: onOpenTerminal
    } satisfies SessionMenuItem] : []),
    ...(canToggleSuperagent ? [{
      id: 'superagent-mode-mobile',
      label: L("SuperAgent 编排模式", "SuperAgent Mode"),
      icon: <Zap size={16} className={orchestratorMode === 'on' ? 'text-sky-600 dark:text-sky-400' : orchestratorMode === 'once' ? 'text-amber-600' : undefined}/>,
      trailing: mobileSuperagentTrailing,
      disabled: Boolean(session.archivedAt) || switchingOrchestrator,
      mobileOnly: true,
      onSelect: () => handleSetOrchestratorMode(nextMobileSuperagentMode)
    } satisfies SessionMenuItem] : []),
    ...(!isMain && (isSessionOrchestratorActive(session) || ownedTasks.length > 0) ? [{
      id: 'session-local-notes-mobile',
      label: L("本会话便签", "Session Sticky Notes"),
      icon: <StickyNote size={16} className="text-sky-600 dark:text-sky-400"/>,
      trailing: <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium tabular-nums ${ownedRunningCount > 0 ? 'bg-blue-500 text-white' : 'bg-zinc-100 text-zinc-600'}`}>{ownedTasks.length}</span>,
      mobileOnly: true,
      onSelect: () => useCompanionStore.getState().openDrawer({
        scope: { kind: 'session', sessionId: session.id, title: sessionLabel(session, agent?.name) }
      })
    } satisfies SessionMenuItem] : [])
  ];
  const regularMenuGroups: SessionMenuGroup[] = [
    ...(mobileHeaderOverflowItems.length ? [{ items: mobileHeaderOverflowItems }] : []),
    { items: [
      ...(!session.archivedAt && totalPluginsCount > 0 ? [{
        id: 'session-output-plugins',
        label: L("交互插件", "Output Plugins"),
        icon: <Puzzle size={16} className={enabledPluginsCount > 0 ? 'text-sky-600 dark:text-sky-400' : undefined}/>,
        trailing: (
          <span
            data-testid="session-menu-output-plugins-badge"
            data-override={hasPluginOverrides ? 'true' : 'false'}
            className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[11px] font-medium tabular-nums ${
              hasPluginOverrides
                ? 'border-amber-200 bg-amber-50 text-amber-700 dark:text-amber-300'
                : enabledPluginsCount > 0
                  ? 'border-sky-200 bg-sky-50 text-sky-700 dark:text-sky-300'
                  : 'border-zinc-200 bg-zinc-100 text-zinc-500'
            }`}
          >
            {L(`${enabledPluginsCount}/${totalPluginsCount} 启用`, `${enabledPluginsCount}/${totalPluginsCount} On`)}{hasPluginOverrides ? L(" · 覆写", " · Custom") : ''}
          </span>
        ),
        onSelect: () => openAppDialog('session-output-plugins', { sessionId: session.id })
      } satisfies SessionMenuItem] : []),
      ...(!session.archivedAt ? [{
        id: 'schedules', label: L("定时任务", "Schedules"), icon: <AlarmClock size={16}/>,
        ...(activeSchedules ? { trailing: <span className="shrink-0 rounded-full bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-zinc-500">{activeSchedules}</span> } : {}),
        onSelect: () => openAppDialog('schedule', { sessionId: session.id })
      } satisfies SessionMenuItem] : []),
      ...(session.systemPrompt ? [{ id: 'system-prompt', label: L("查看系统提示词", "View System Prompt"), icon: <BookOpen size={16}/>, onSelect: () => openAppDialog('system-prompt', { sessionId: session.id }) } satisfies SessionMenuItem] : []),
      { id: 'export-image', label: shareSelectMode ? L("退出图片选择", "Exit Image Selection") : L("导出对话图片", "Export as Image"), icon: <ImageDown size={16}/>, disabled: selectableShareItems.length === 0, onSelect: () => { if (shareSelectMode) exitShareSelectMode(); else enterShareSelectMode(); } },
      { id: 'export-trace', label: L("导出 Trace", "Export Trace"), icon: <FileDown size={16}/>, onSelect: () => openAppDialog('export-trace', { sessionId: session.id }) },
      ...(secondary && onOpenRawLog ? [{ id: 'raw-log', label: L("原始日志", "Raw Logs"), icon: <ScrollText size={16}/>, onSelect: () => onOpenRawLog(session.id) } satisfies SessionMenuItem] : [])
    ] },
    { items: [
      ...(handoverInfo ? [
        { id: 'handover-open', label: L(`已托管：${handoverInfo.name}`, `Hosted: ${handoverInfo.name}`), icon: <Bot size={16} className="text-emerald-600"/>, onSelect: () => window.open(handoverInfo.url, '_blank', 'noopener,noreferrer') } satisfies SessionMenuItem,
        { id: 'handover-settings', label: L("飞书同步设置", "Lark Sync Settings"), icon: <SlidersHorizontal size={16}/>, ...(larkSyncStatusBadge ? { trailing: larkSyncStatusBadge } : {}), onSelect: () => openAppDialog('handover', { sessionId: session.id }) } satisfies SessionMenuItem
      ] : []),
      ...(!session.archivedAt && !handoverInfo && session.source !== 'lark' ? [{ id: 'handover', label: L("托管到飞书机器人", "Host in Lark Bot"), icon: <Bot size={16}/>, onSelect: () => openAppDialog('handover', { sessionId: session.id }) } satisfies SessionMenuItem] : []),
      ...(!handoverInfo && larkLink ? [{ id: 'lark-open', label: larkLink.exact ? L("在飞书中打开", "Open in Lark") : L("在飞书中打开该话题", "Open Thread in Lark"), icon: <ExternalLink size={16}/>, onSelect: () => window.open(larkLink.url, '_blank', 'noopener,noreferrer') } satisfies SessionMenuItem] : []),
      ...(!handoverInfo && larkBinding ? [{ id: 'lark-sync-settings', label: L("飞书同步设置", "Lark Sync Settings"), icon: <SlidersHorizontal size={16}/>, ...(larkSyncStatusBadge ? { trailing: larkSyncStatusBadge } : {}), onSelect: () => openAppDialog('handover', { sessionId: session.id }) } satisfies SessionMenuItem] : []),
      ...(!session.archivedAt && session.source === 'import' ? [{ id: 'sync', label: syncExternal.isPending ? L(`正在从 ${externalName} 同步…`, `Syncing from ${externalName}…`) : L(`从 ${externalName} 同步新消息`, `Sync from ${externalName}`), icon: <RefreshCw size={16}/>, disabled: syncExternal.isPending || busyStates.has(session.state), onSelect: () => syncExternal.mutate() } satisfies SessionMenuItem] : [])
    ] },
    ...(!isMain && (adoptState.canAdopt || adoptState.task) ? [{ items: [
      ...(adoptState.canAdopt ? [{
        id: 'adopt-session',
        label: L(`交给${adoptState.companionName}接管`, `Hand over to ${adoptState.companionName}`),
        icon: <PawPrint size={16} className="text-amber-600"/>,
        onSelect: () => openAppDialog('adopt-session', { sessionId: session.id })
      } satisfies SessionMenuItem] : []),
      ...(adoptState.task ? [{
        id: 'open-task-note',
        label: L("查看关联便签", "View Sticky Note"),
        icon: <PawPrint size={16} className="text-amber-600"/>,
        trailing: <span className="shrink-0 rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-700">{getNoteToneLabel(noteTone(adoptState.task), locale)}</span>,
        onSelect: () => useCompanionStore.getState().openDrawer({ highlight: adoptState.task!.id })
      } satisfies SessionMenuItem] : []),
      ...(adoptState.canRelease ? [{
        id: 'release-task',
        label: L("解除小猫接管", "Release from Companion"),
        icon: <Unlink size={16}/>,
        onSelect: () => setReleaseConfirm(true)
      } satisfies SessionMenuItem] : [])
    ] }] : [])
  ];
  const sshConnectionState = session.sshHost ? session.engineMeta?.remoteConnectionState : undefined;
  const sshRemoteError = session.sshHost ? session.engineMeta?.remoteError : undefined;
  const showSshReconnectBanner = Boolean(
    session.sshHost
    && !session.archivedAt
    && (sshConnectionState === 'reconnecting' || sshConnectionState === 'unreachable')
  );
  const dangerMenuGroups: SessionMenuGroup[] = !session.archivedAt ? [{ items: [
    ...(session.sshHost && session.state !== 'stopped' ? [{
      id: 'stop-remote-ssh',
      label: L('终止远端进程', 'Stop Remote Process'),
      icon: <Square size={14}/>,
      danger: true,
      onSelect: () => { void act('stop'); }
    } satisfies SessionMenuItem] : []),
    {
      id: 'archive',
      // 主会话在岗时后端会硬拦；这里先把文案改掉，点开给解释和直达交接的入口。
      label: isMain ? L("归档会话（主会话需先交接）", "Archive Session (Hand over main first)") : L("归档会话", "Archive Session"),
      icon: <Archive size={16}/>, danger: !isMain, disabled: archive.isPending,
      onSelect: () => { archive.reset(); if (isMain) setMainArchiveBlocked(true); else setArchiveConfirm(true); }
    } satisfies SessionMenuItem
  ] }] : [];
  const menuGroups: SessionMenuGroup[] = [...regularMenuGroups, ...dangerMenuGroups];
  const baseMenuIndicator: MenuIndicatorTone | undefined = handoverInfo
    ? 'active'
    : larkBinding && larkTurnSyncEnabled
      ? 'active'
      : activeSchedules > 0
        ? 'active'
        : undefined;
  const baseMenuTooltip = handoverInfo
    ? L(`更多操作（已托管：${handoverInfo.name}）`, `More Actions (Hosted: ${handoverInfo.name})`)
    : larkBinding
      ? L(`更多操作（已绑定${larkBinding.chatType === 'p2p' ? '飞书私聊' : '飞书群聊'}${larkTurnSyncEnabled ? ' · 同步已开启' : ''}）`, `More Actions (Bound to ${larkBinding.chatType === 'p2p' ? 'Lark DM' : 'Lark Group'}${larkTurnSyncEnabled ? ' · Sync On' : ''})`)
      : activeSchedules > 0
        ? L(`更多操作（${activeSchedules} 个定时任务启用中）`, `More Actions (${activeSchedules} active schedule(s))`)
        : L("更多操作", "More Actions");

  const pendingHerderBlockedSummary = useMemo(() => {
    if (!pendingHerderBlockedEvent) return undefined;
    return summarizeHerderBlockedPrompt({
      title: typeof pendingHerderBlockedEvent.data.title === 'string' ? pendingHerderBlockedEvent.data.title : undefined,
      preview: typeof pendingHerderBlockedEvent.data.preview === 'string' ? pendingHerderBlockedEvent.data.preview : undefined,
      cwd: session.cwd
    });
  }, [pendingHerderBlockedEvent, session.cwd]);

  const pendingHerderBlockedId = typeof pendingHerderBlockedEvent?.data.id === 'string'
    ? pendingHerderBlockedEvent.data.id
    : undefined;
  const pendingHerderPreviewReady = pendingHerderBlockedEvent?.data.previewReady !== false;

  const herdrLiveBlocked = !secondary
    && !session.archivedAt
    && !mainNeedsRestart
    && effectiveEngine === 'herder'
    && Boolean(session.engineMeta?.paneId)
    && (session.state === 'waiting_for_permission' || Boolean(session.engineMeta?.blocked));

  const [resolvingHerderPermissionId, setResolvingHerderPermissionId] = useState<string>();
  useEffect(() => { setResolvingHerderPermissionId(undefined); }, [session.id]);

  const handleResolveHerderPermission = useMemoizedFn(async (permissionId: string, approved: boolean) => {
    if (session.archivedAt) return;
    setResolvingHerderPermissionId(permissionId);
    try {
      await api.permission(session.id, permissionId, approved);
      void events.refetch();
      void qc.invalidateQueries({ queryKey: ['sessions'] });
    } catch (error) {
      const message = error instanceof Error ? error.message : t('herder.blocked.error.resolveFailed');
      syncToastRef.current.show(message, 'error');
      void events.refetch();
      void qc.invalidateQueries({ queryKey: ['sessions'] });
    } finally {
      setResolvingHerderPermissionId(current => (current === permissionId ? undefined : current));
    }
  });

  // 桌面端仅在 Tier B（login / unknown 等需真实终端的复杂交互）时自动滑开右侧实时 Agent PTY；
  // Tier A 常见弹窗（目录信任 / 版本更新 / 简单确认）留在时间线原位语义响应，绝不强弹黑框终端。
  useEffect(() => {
    if (secondary || !onOpenTerminal) return;
    if (!herdrLiveBlocked) {
      evaluateHerderAutoTakeover(herderAutoTakeoverState, {
        sessionId: session.id,
        blocked: false,
        isDesktop: isDesktopViewport()
      });
      return;
    }
    if (!pendingHerderBlockedEvent || !pendingHerderPreviewReady || !pendingHerderBlockedSummary) return;
    const decision = evaluateHerderAutoTakeover(herderAutoTakeoverState, {
      sessionId: session.id,
      blocked: true,
      blockedEventId: pendingHerderBlockedId,
      tier: pendingHerderBlockedSummary.tier,
      isDesktop: isDesktopViewport()
    });
    if (decision === 'open') {
      onOpenTerminal();
    }
  }, [
    secondary,
    onOpenTerminal,
    session.id,
    herdrLiveBlocked,
    pendingHerderBlockedEvent,
    pendingHerderPreviewReady,
    pendingHerderBlockedSummary,
    pendingHerderBlockedId
  ]);
  const engineBadgeTooltip = effectiveEngine === 'herder'
    ? (isHerdrJsonl
        ? L(
            `Herdr 执行引擎（JSONL 混合读面${session.engineMeta?.transcriptSource ? ` · ${session.engineMeta.transcriptSource}` : ''}）：支持原生 CLI、结构化思考/工具流与实时终端接管；会话创建后不可中途热切模型，且不支持 ACP 前置工具拦截。`,
            `Herdr engine (JSONL hybrid read plane${session.engineMeta?.transcriptSource ? ` · ${session.engineMeta.transcriptSource}` : ''}): native CLI with structured thinking/tools and live terminal attach. Mid-session model switching and ACP pre-tool interception are unavailable.`
          )
        : L(
            "Herdr 执行引擎（通用 PTY 读面）：支持全部原生 CLI 与实时终端接管；思考流、结构化工具卡与 Token 用量已优雅降级为终端文本输出，会话创建后不可中途热切模型。",
            "Herdr engine (generic PTY read plane): supports all native CLIs with live terminal attach. Thinking stream, structured tool cards, and token telemetry gracefully degrade to terminal output; mid-session model switching is unavailable."
          ))
    : L(
        "ACPX 执行引擎：全血 ACP 协议模式，支持流式思考、结构化工具调用、会话内热切模型/思考深度与完整 Token 统计。",
        "ACPX engine: full ACP protocol with streaming thoughts, structured tool calls, live model/reasoning switching, and full token telemetry."
      );
  const engineBadge = (
    <HoverTooltip content={engineBadgeTooltip}>
      <span
        data-testid="session-engine-badge"
        data-engine={effectiveEngine}
        data-read-mode={effectiveCapabilities.effectiveReadMode}
        className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-px text-[11px] font-medium leading-4 ${
          effectiveEngine === 'herder'
            ? (isHerdrJsonl
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                : 'border-amber-200 bg-amber-50 text-amber-700')
            : 'border-zinc-200 bg-zinc-50 text-zinc-500 max-sm:hidden'
        }`}
      >
        {effectiveEngine === 'herder' && <Terminal size={10} className="shrink-0"/>}
        <span>{effectiveEngine === 'herder' ? (isHerdrJsonl ? 'Herdr · JSONL' : 'Herdr · PTY') : 'ACPX'}</span>
      </span>
    </HoverTooltip>
  );

  const agentUsageTrigger = (
    <SessionLiveUsagePopover
      events={events.data}
      sessionBusy={sessionBusy}
      sessionId={session.id}
      agentId={session.agentId}
      agentName={agent?.name}
      currentModel={resolvedCurrentModel}
      context={composerContext}
      sessionUsage={effectiveSessionUsage}
      engineCapabilities={effectiveCapabilities}
    />
  );

  // 预索引每轮用量、任务恢复卡与当前搜索命中所属轮次，使 MemoizedTimelineTurn 在流式/搜索时精准跳过无关轮次。
  const usageTurnByTaskId = useMemo(() => {
    const map = new Map<string, SessionUsageTurn>();
    for (const usageTurn of effectiveSessionUsage?.turns ?? []) {
      if (usageTurn.taskId) map.set(usageTurn.taskId, usageTurn);
    }
    return map;
  }, [effectiveSessionUsage?.turns]);

  const turnFirstTaskIdByTurnId = useMemo(() => {
    const map = new Map<string, string>();
    for (const turn of timelineTurns) {
      for (const section of turn.sections) {
        if (section.kind === 'event' && typeof section.event.data?.taskId === 'string') {
          map.set(turn.turnId, section.event.data.taskId);
          break;
        }
      }
    }
    return map;
  }, [timelineTurns]);

  const { recoveriesByTurnId, unmatchedRecoveries } = useMemo(() => {
    if (!visibleRecoveryCards.length) {
      return { recoveriesByTurnId: new Map<string, TaskRecoveryRecord[]>(), unmatchedRecoveries: EMPTY_RECOVERIES };
    }
    const byTurn = new Map<string, TaskRecoveryRecord[]>();
    const matchedIds = new Set<string>();
    for (const turn of timelineTurns) {
      const taskIds = new Set<string>();
      for (const section of turn.sections) {
        if (section.kind === 'event' && typeof section.event.data?.taskId === 'string') {
          taskIds.add(section.event.data.taskId);
        }
      }
      if (!taskIds.size) continue;
      const list = visibleRecoveryCards.filter(rec => taskIds.has(rec.interruptedTaskId));
      if (list.length) {
        byTurn.set(turn.turnId, list);
        for (const rec of list) matchedIds.add(rec.id);
      }
    }
    const unmatched = visibleRecoveryCards.filter(rec => !matchedIds.has(rec.id));
    return { recoveriesByTurnId: byTurn, unmatchedRecoveries: unmatched.length ? unmatched : EMPTY_RECOVERIES };
  }, [timelineTurns, visibleRecoveryCards]);

  const handleToggleShareItem = useMemoizedFn((sectionId: string) => {
    setSelectedShareIds(prev => toggleSelectionId(prev, sectionId));
  });
  const handleToggleShareTurn = useMemoizedFn((items: SelectableTraceItem[]) => {
    setSelectedShareIds(prev => toggleTurnSelection(prev, items));
  });

  // Phone double-tap Chat tab -> smoothly jump to bottom of conversation.
  const phoneScrollBottomNonce = phoneCallbacks?.scrollBottomNonce ?? 0;
  useEffect(() => {
    if (!isPhoneShell || phoneScrollBottomNonce === 0) return;
    exitDetachedWindow({ scrollToBottom: true });
  }, [isPhoneShell, phoneScrollBottomNonce, exitDetachedWindow]);

  // Phone native touch gestures on message blocks: 460ms long-press -> Action Menu; right-swipe -> instant Quote.
  const phoneGestureRef = useRef<{
    pointerId: number;
    x0: number;
    y0: number;
    blockEl: HTMLElement;
    isAssistant: boolean;
    axis: 'pending' | 'horizontal' | 'vertical';
    armed: boolean;
    timer?: ReturnType<typeof setTimeout>;
  } | null>(null);

  useEffect(() => () => {
    if (phoneGestureRef.current?.timer) clearTimeout(phoneGestureRef.current.timer);
    phoneGestureRef.current = null;
  }, []);

  const triggerPhoneLongPress = useCallback((target: Element) => {
    if (!phoneCallbacks) return;
    const messageHit = findMessageContextMeta(target);
    const assistantEl = target.closest<HTMLElement>('[data-assistant-output]');
    const userBubbleEl = target.closest<HTMLElement>('.ui-user-bubble');
    if (!messageHit && !assistantEl && !userBubbleEl) return;

    const isUser = messageHit ? messageHit.meta.role === 'user' : Boolean(userBubbleEl && !assistantEl);
    const contentRoot = messageHit?.element ?? assistantEl ?? userBubbleEl;
    const plainText = (contentRoot?.textContent ?? '').trim();
    const rawMarkdown = (messageHit?.meta.rawMarkdown ?? '').trim() || plainText;
    const block = !isUser ? findQuotableBlock(target) : null;
    const blockText = block?.text?.trim() || rawMarkdown;
    const blockLabel = block ? quotableBlockLabel(block.kind, locale) : undefined;
    const previewText = (block?.text || plainText || rawMarkdown).slice(0, 260);
    const canQuote = !session.archivedAt && !mainNeedsRestart && Boolean(blockText);
    const alreadyQuoted = !isUser && quotedExcerpts.has(blockText);

    phoneCallbacks.onOpenLongPress({
      role: isUser ? 'user' : 'assistant',
      previewText,
      blockText,
      blockLabel,
      rawMarkdown,
      plainText,
      turnId: messageHit?.meta.turnId,
      sectionId: messageHit?.meta.sectionId,
      canQuote,
      alreadyQuoted,
      onQuote: () => {
        if (isUser) {
          if (composerTextarea.current) composerTextarea.current.setValue(rawMarkdown);
          else setPrompt(rawMarkdown);
          phoneCallbacks.onToast(L('已填入输入框', 'Filled into input'));
          return;
        }
        const anchor = captureBlockAnchor(block?.element ?? assistantEl, blockText, block ? 'block' : 'full');
        handleQuoteReply(blockText, blockLabel, anchor);
      },
      onCopyPlain: () => {
        void copyText(plainText).then(() => phoneCallbacks.onToast(L('已复制纯文本', 'Copied plain text')));
      },
      onCopyMarkdown: () => {
        void copyText(rawMarkdown).then(() => phoneCallbacks.onToast(L('已复制 Markdown', 'Copied Markdown')));
      },
      ...(onSideChat && !session.archivedAt
        ? {
            onStartSideChat: () => {
              void onSideChat(session, { initialPrompt: `> ${blockText.slice(0, 320)}\n\n` });
            }
          }
        : {}),
      ...(selectableShareItems.length > 0
        ? {
            onExportImage: () => {
              setImageExportState({
                scope: 'reply_only',
                ...(messageHit?.meta.turnId ? { anchorTurnId: messageHit.meta.turnId } : {}),
                ...(messageHit?.meta.sectionId ? { anchorItemId: messageHit.meta.sectionId } : {})
              });
            }
          }
        : {}),
      onViewRawLog: () => phoneCallbacks.onOpenSubpage('raw')
    });
  }, [
    L,
    handleQuoteReply,
    locale,
    mainNeedsRestart,
    onSideChat,
    phoneCallbacks,
    quotedExcerpts,
    selectableShareItems.length,
    session
  ]);

  const handleTimelinePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isPhoneShell || !phoneCallbacks) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target as Element | null;
    if (!target) return;
    if (target.closest('button, a, input, textarea, select, [data-confirm-card], [data-ask-card], .markdown-table-scroll, pre')) return;
    const assistantEl = target.closest<HTMLElement>('[data-assistant-output]');
    const userEl = target.closest<HTMLElement>('.ui-user-bubble');
    const blockEl = assistantEl ?? userEl;
    if (!blockEl) return;

    if (phoneGestureRef.current?.timer) clearTimeout(phoneGestureRef.current.timer);
    const gesture: NonNullable<typeof phoneGestureRef.current> = {
      pointerId: event.pointerId,
      x0: event.clientX,
      y0: event.clientY,
      blockEl,
      isAssistant: Boolean(assistantEl),
      axis: 'pending',
      armed: false
    };
    gesture.timer = setTimeout(() => {
      if (phoneGestureRef.current !== gesture || gesture.axis !== 'pending') return;
      phoneGestureRef.current = null;
      triggerPhoneLongPress(target);
    }, LONG_PRESS_DELAY_MS);
    phoneGestureRef.current = gesture;
  }, [isPhoneShell, phoneCallbacks, triggerPhoneLongPress]);

  const handleTimelinePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const g = phoneGestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;
    const dx = event.clientX - g.x0;
    const dy = event.clientY - g.y0;
    if (g.axis === 'pending') {
      if (Math.hypot(dx, dy) < LONG_PRESS_MOVE_THRESHOLD_PX) return;
      if (g.timer) { clearTimeout(g.timer); g.timer = undefined; }
      const axis = classifySwipeAxis(dx, dy);
      g.axis = axis;
      if (axis !== 'horizontal' || !g.isAssistant || dx <= 0 || session.archivedAt || mainNeedsRestart) {
        phoneGestureRef.current = null;
        return;
      }
      g.blockEl.style.transition = 'none';
    }
    if (g.axis === 'horizontal') {
      const { offset, armed } = computeRightSwipeQuoteOffset(dx);
      g.armed = armed;
      g.blockEl.style.transform = `translate3d(${offset}px, 0, 0)`;
    }
  }, [mainNeedsRestart, session.archivedAt]);

  const endTimelinePointer = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const g = phoneGestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;
    if (g.timer) clearTimeout(g.timer);
    phoneGestureRef.current = null;
    if (g.axis === 'horizontal') {
      g.blockEl.style.transition = 'transform 220ms cubic-bezier(.16,1,.3,1)';
      g.blockEl.style.transform = '';
      if (g.armed && phoneCallbacks) {
        const blockText = (g.blockEl.textContent ?? '').trim().slice(0, 600);
        if (blockText) {
          const anchor = captureBlockAnchor(g.blockEl, blockText, 'block');
          handleQuoteReply(blockText, L('右滑引用', 'Swipe quote'), anchor);
        }
      }
    }
  }, [L, handleQuoteReply, phoneCallbacks]);

  const openPhoneMoreSheet = useCallback(() => {
    if (!phoneCallbacks) return;
    const indexEntries = turnsIndexQuery.data?.turns.filter(entry => isNavigableTurnOrigin(entry.origin)) ?? [];
    const pickerCount = indexEntries.length > 0 ? indexEntries.length : navLoadedTurns.length;
    const openTurnsPicker = () => {
      useMobileSheetStore.getState().pushSheet({
        id: 'phone-chat-turns',
        title: L('跳转到轮次', 'Jump to Turn'),
        detent: 'half',
        content: (
          <MobileTurnsPickerContent
            sessionId={session.id}
            turnsIndex={turnsIndexQuery.data}
            loadedTurns={navLoadedTurns}
            sessionBusy={sessionBusy}
            outputPluginRegistry={outputPluginRegistry}
            onLoadTurnPreviews={loadTurnPreviews}
            onSelectTurn={target => {
              useMobileSheetStore.getState().closeSheet();
              const selector = `[data-timeline-turn="${CSS.escape(target.turnId)}"]`;
              const el = timelineScroll.contentRef.current?.querySelector<HTMLElement>(selector);
              if (el) {
                // 取消可能仍在途的远程跳窗请求，避免旧请求返回覆写当前选轮（MF-4）。
                cancelPendingJump();
                timelineScroll.pauseFollowing();
                el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                return;
              }
              void jumpToTurn(target).then(outcome => {
                // 远程独立跳窗已由 useLayoutEffect 接管居中与柔光提示，不再二次 scrollIntoView（SF-1）。
                if (!outcome || outcome === 'handled') return;
                requestAnimationFrame(() => {
                  requestAnimationFrame(() => {
                    timelineScroll.contentRef.current?.querySelector<HTMLElement>(selector)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  });
                });
              });
            }}
          />
        )
      });
    };

    const title = isMain ? companionName : sessionLabel(session, agent?.name);
    useMobileSheetStore.getState().openSheet({
      id: 'phone-chat-more',
      title,
      subtitle: isMain ? L('主会话', 'Main') : (agent?.name ?? session.agentId),
      testId: 'mobile-chat-more-sheet',
      content: (
        <div className="flex flex-col divide-y divide-zinc-200/70">
          <button
            type="button"
            data-testid="mobile-more-search"
            onClick={() => { useMobileSheetStore.getState().closeSheet(); openTimelineSearch(); }}
            className="flex min-h-[52px] w-full items-center gap-3.5 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <Search size={19} className="text-zinc-500"/>
            <span>{L('搜索对话', 'Search conversation')}</span>
          </button>
          <button
            type="button"
            data-testid="mobile-more-turns"
            onClick={openTurnsPicker}
            className="flex min-h-[52px] w-full items-center gap-3.5 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <ListOrdered size={19} className="text-zinc-500"/>
            <span className="flex-1">{L('跳转到轮次', 'Jump to turn')}</span>
            <span className="text-[13px] tabular-nums text-zinc-400">{pickerCount}</span>
          </button>
          <button
            type="button"
            data-testid="mobile-more-terminal"
            onClick={() => { useMobileSheetStore.getState().closeSheet(); phoneCallbacks.onOpenSubpage('terminal'); }}
            className="flex min-h-[52px] w-full items-center gap-3.5 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <Terminal size={19} className="text-zinc-500"/>
            <span>{L('实时终端', 'Terminal')}</span>
          </button>
          <button
            type="button"
            data-testid="mobile-more-files"
            onClick={() => { useMobileSheetStore.getState().closeSheet(); phoneCallbacks.onOpenSubpage('files'); }}
            className="flex min-h-[52px] w-full items-center gap-3.5 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <FolderOpen size={19} className="text-zinc-500"/>
            <span>{L('工作区文件', 'Workspace files')}</span>
          </button>
          <button
            type="button"
            data-testid="mobile-more-raw"
            onClick={() => { useMobileSheetStore.getState().closeSheet(); phoneCallbacks.onOpenSubpage('raw'); }}
            className="flex min-h-[52px] w-full items-center gap-3.5 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <ScrollText size={19} className="text-zinc-500"/>
            <span>{L('原始日志', 'Raw logs')}</span>
          </button>
          {selectableShareItems.length > 0 && (
            <button
              type="button"
              data-testid="mobile-more-export-image"
              onClick={() => { useMobileSheetStore.getState().closeSheet(); enterShareSelectMode(); }}
              className="flex min-h-[52px] w-full items-center gap-3.5 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
            >
              <ImageDown size={19} className="text-zinc-500"/>
              <span>{L('导出对话图片', 'Export as image')}</span>
            </button>
          )}
          {canToggleSuperagent && (
            <button
              type="button"
              onClick={() => {
                const next = orchestratorMode === 'on' ? 'off' : 'on';
                void handleSetOrchestratorMode(next);
                useMobileSheetStore.getState().closeSheet();
              }}
              className="flex min-h-[52px] w-full items-center gap-3.5 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
            >
              <Zap size={19} className="text-zinc-500"/>
              <span className="flex-1">{L('SuperAgent 编排', 'SuperAgent Mode')}</span>
              <span className="text-[13.5px] text-zinc-400">{orchestratorMode === 'on' ? L('开', 'On') : L('关', 'Off')}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="mobile-more-theme"
            onClick={() => {
              setThemeMode(resolvedTheme === 'dark' ? 'light' : 'dark');
              useMobileSheetStore.getState().closeSheet();
            }}
            className="flex min-h-[52px] w-full items-center gap-3.5 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <Moon size={19} className="text-zinc-500"/>
            <span>{resolvedTheme === 'dark' ? L('切换浅色主题', 'Switch to Light') : L('切换深色主题', 'Switch to Dark')}</span>
          </button>
          <button
            type="button"
            data-testid="mobile-more-archive"
            onClick={() => {
              useMobileSheetStore.getState().closeSheet();
              if (isMain) setMainArchiveBlocked(true);
              else setArchiveConfirm(true);
            }}
            className="flex min-h-[52px] w-full items-center gap-3.5 text-left text-[15.5px] text-red-600 active:bg-red-50 dark:text-red-400"
          >
            <Archive size={19}/>
            <span>{L('归档会话', 'Archive session')}</span>
          </button>
        </div>
      )
    });
  }, [
    L,
    agent?.name,
    canToggleSuperagent,
    companionName,
    enterShareSelectMode,
    handleSetOrchestratorMode,
    isMain,
    cancelPendingJump,
    jumpToTurn,
    loadTurnPreviews,
    navLoadedTurns,
    openTimelineSearch,
    orchestratorMode,
    outputPluginRegistry,
    phoneCallbacks,
    resolvedTheme,
    selectableShareItems.length,
    session,
    sessionBusy,
    timelineScroll,
    turnsIndexQuery.data
  ]);

  const phoneHeader = isPhoneShell && phoneCallbacks ? (() => {
    const title = isMain ? companionName : sessionLabel(session, agent?.name);
    const pendingCount = decisionInbox.active.length;
    const modelShort = (models.data?.models?.find(m => m.id === resolvedCurrentModel)?.name ?? resolvedCurrentModel ?? '')
      .replace(/^Claude\s+/i, '')
      .trim();
    const needsAttn = pendingCount > 0 || session.state === 'waiting_for_permission';
    return (
      <header
        data-testid="phone-chat-topbar"
        className="ui-phone-topbar flex min-w-0 shrink-0 items-center gap-1 border-b border-zinc-200/80 bg-canvas px-1.5"
      >
        <button
          type="button"
          data-testid="phone-chat-title-btn"
          onClick={phoneCallbacks.onOpenSwitcher}
          aria-label={L('切换会话', 'Switch session')}
          className="flex h-11 min-w-0 flex-1 items-center gap-2.5 rounded-xl px-1.5 text-left active:bg-zinc-100"
        >
          <span className={`relative grid h-[30px] w-[30px] shrink-0 place-items-center rounded-full bg-zinc-100 text-zinc-800 ${sessionBusy ? 'ui-phone-breathe-ring' : ''}`}>
            {isMain ? (
              <svg width={19} height={19} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5 9.5 4.2 3.8l4.6 3a8.4 8.4 0 0 1 6.4 0l4.6-3L19 9.5a7.6 7.6 0 0 1 1 3.8c0 4-3.6 6.7-8 6.7s-8-2.7-8-6.7a7.6 7.6 0 0 1 1-3.8Z"/>
                <path d="M9 13.2v.6M15 13.2v.6M10.8 16.2c.7.5 1.7.5 2.4 0"/>
              </svg>
            ) : (
              <AgentIcon agentId={session.agentId} agentName={agent?.name} size={17}/>
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1 text-[16px] font-semibold leading-tight tracking-[-0.01em] text-zinc-900">
              <span className="truncate">{title}</span>
              <ChevronDown size={14} className="shrink-0 text-zinc-400"/>
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 truncate text-[12px] leading-tight text-zinc-500">
              <i
                aria-hidden="true"
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  needsAttn
                    ? 'ui-attn-dot'
                    : sessionBusy
                      ? 'ui-hub-breathe bg-zinc-500'
                      : 'bg-zinc-400'
                }`}
              />
              <span className="truncate">
                {isMain ? L('主会话', 'Main') : (agent?.name ?? session.agentId)}
                {pendingCount > 0
                  ? ` · ${L(`等你 ${pendingCount} 项`, `${pendingCount} waiting`)}`
                  : sessionBusy
                    ? ` · ${sessionStateLabel(session.state, session.interruptIntent, locale)}`
                    : ''}
                {modelShort ? ` · ${modelShort}` : ''}
              </span>
            </span>
          </span>
        </button>
        <button
          type="button"
          data-testid="phone-chat-more-btn"
          onClick={openPhoneMoreSheet}
          aria-label={L('更多会话操作', 'More session actions')}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
        >
          <MoreHorizontal size={22}/>
        </button>
      </header>
    );
  })() : null;

  const phoneInboxCapsule = isPhoneShell && phoneCallbacks && inboxCapsuleVisible ? (
    <div
      data-testid="phone-inbox-capsule"
      className="flex h-[36px] w-full items-center gap-2 rounded-xl bg-zinc-100 px-3 text-[13.5px] text-zinc-700"
    >
      <button
        type="button"
        data-testid="phone-inbox-capsule-open"
        onClick={phoneCallbacks.onOpenInboxTab}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
      >
        <i aria-hidden="true" className="ui-attn-dot h-2 w-2 shrink-0 rounded-full"/>
        <span className="truncate">
          <b className="font-semibold tabular-nums text-zinc-900">{decisionInbox.active.length}</b>{' '}
          {L('项待拍板', decisionInbox.active.length === 1 ? 'decision' : 'decisions')}
          {!inboxSending && decisionInbox.ready.length > 0 && (
            <span className="tabular-nums text-zinc-500"> · {L(`已填 ${decisionInbox.ready.length}`, `${decisionInbox.ready.length} ready`)}</span>
          )}
        </span>
      </button>
      {decisionInbox.ready.length > 0 || inboxSending ? (
        <button
          type="button"
          data-testid="phone-inbox-capsule-send"
          disabled={inboxSending}
          aria-busy={inboxSending || undefined}
          onClick={() => sendInboxCards(decisionInbox.ready)}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-accent px-2.5 text-[12.5px] font-semibold tabular-nums text-accent-fg active:opacity-85 disabled:opacity-65"
        >
          {inboxSending && <Spinner size={12} className="text-current opacity-85" label={L('正在发送', 'Sending')}/>}
          <span>
            {inboxSending
              ? formatDecisionBatchProgressLabel(decisionInbox.batchProgress, L)
              : L(`发送 ${decisionInbox.ready.length} 项`, `Send ${decisionInbox.ready.length}`)}
          </span>
        </button>
      ) : (
        <button
          type="button"
          onClick={phoneCallbacks.onOpenInboxTab}
          className="inline-flex shrink-0 items-center gap-0.5 text-[13px] text-zinc-500"
        >
          <span>{L('去处理', 'Open')}</span>
          <ChevronRight size={14}/>
        </button>
      )}
    </div>
  ) : undefined;

  const lastTurnId = timelineTurns.at(-1)?.turnId;
  const askDisabled = Boolean(session.archivedAt) || mainNeedsRestart;
  const askDisabledReason = session.archivedAt
    ? L("该会话已归档，无法提交操作", "This session is archived and cannot accept actions")
    : mainNeedsRestart
      ? L("请先恢复主会话后再操作", "Please restore the main session first")
      : undefined;
  const hasAnyInlineAnnotations = quoteDrafts.length > 0;
  const remainingHiddenTurns = countRemainingHiddenTurns({
    localHiddenCount: visibleTurnsWindow.hiddenCount,
    olderHasMore: olderHistory.hasMore,
    olderOldestSequence: olderHistory.oldestSequence,
    olderUnloadedTurns: olderHistory.unloadedTurns,
    turnsIndex: turnsIndexQuery.data
  });

  // h-full w-full：本组件既被当作并排的 flex 子项（主区），也被塞进 PaneHost 的
  // absolute inset-0 容器（右栏标签）。后者不是 flex 上下文，只写 flex-1 会撑不满，
  // 表现为右栏内容只占左上角一块。
  return <div ref={paneRootRef} data-session-pane={pane} className={`flex h-full min-w-0 w-full overflow-hidden ${secondary ? 'border-l border-zinc-200' : ''}`}>
    <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
      {phoneHeader ?? <header className="ui-session-topbar flex min-w-0 shrink-0 items-center gap-1.5 border-b border-zinc-200 bg-canvas px-2.5 sm:px-4">
        <span className="mr-0.5 md:hidden"><IconButton label={L("打开会话列表", "Open Session List")} onClick={onOpenSidebar}><Menu size={16}/></IconButton></span>
        {isMain ? <CompanionHeader agentId={session.agentId} agentName={agent?.name} agentSlot={agentUsageTrigger}/> : <div className="min-w-0 flex-1 overflow-hidden">
          <div className="flex min-w-0 items-center gap-1.5">
            {editingHeaderTitle ? (
              <input
                autoFocus
                value={headerTitleDraft}
                maxLength={120}
                disabled={saveHeaderTitle.isPending}
                onChange={event => setHeaderTitleDraft(event.target.value)}
                onBlur={commitHeaderTitle}
                onKeyDown={event => {
                  if (event.key === 'Enter') { event.preventDefault(); commitHeaderTitle(); }
                  else if (event.key === 'Escape') { event.preventDefault(); setEditingHeaderTitle(false); }
                }}
                placeholder={sessionLabel(session, agent?.name)}
                aria-label={L("编辑会话标题", "Edit Session Title")}
                className={`ui-field h-6 min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-2 text-[13px] font-semibold text-zinc-900 ${titleFlash.flashClass}`}
              />
            ) : (
              <div
                onDoubleClick={() => {
                  setHeaderTitleDraft(session.customTitle ?? '');
                  setEditingHeaderTitle(true);
                }}
                className={`min-w-0 truncate rounded px-0.5 text-[14px] font-semibold leading-tight text-zinc-900 ${titleFlash.flashClass}`}
              >
                {sessionLabel(session, agent?.name)}
              </div>
            )}
            <AiTextAssistControl
              mode="title_generate"
              interaction="instant"
              variant="inline"
              size="xs"
              compactUndo
              value={editingHeaderTitle ? headerTitleDraft : (session.customTitle ?? '')}
              onChange={next => {
                if (editingHeaderTitle) setHeaderTitleDraft(next);
              }}
              manualApply={!editingHeaderTitle}
              onResult={async result => {
                const nextTitle = result.text.trim();
                if (!nextTitle) return;
                if (editingHeaderTitle) {
                  setHeaderTitleDraft(nextTitle);
                  return;
                }
                await saveHeaderTitle.mutateAsync(nextTitle);
              }}
              onUndo={async previous => {
                if (editingHeaderTitle) {
                  setHeaderTitleDraft(previous);
                  return;
                }
                await saveHeaderTitle.mutateAsync(previous.trim() || null);
              }}
              context={buildTitleAiContext}
              resetKey={session.id}
              onFlash={titleFlash.triggerFlash}
              disabled={saveHeaderTitle.isPending}
              ariaLabel={L("AI 生成会话标题", "Generate Title with AI")}
              tooltip={L("AI 根据会话内容生成标题（生成后可一键撤销）", "Generate a title from conversation context (one-click undo)")}
              testId="session-title-ai-assist"
              className={editingHeaderTitle ? '' : 'max-sm:hidden'}
            />
            {adoptState.task && (() => {
              const taskOwnerId = adoptState.task.ownerSessionId;
              const isNonMainTaskOwner = Boolean(taskOwnerId && taskOwnerId !== mainSessionId);
              const badgeTooltip = isNonMainTaskOwner
                ? L(
                    `由 SuperAgent 调度会话派发（${getNoteToneLabel(noteTone(adoptState.task), locale)}）· 点击查看便签`,
                    `Dispatched by a SuperAgent session (${getNoteToneLabel(noteTone(adoptState.task), locale)}) · Click to view note`
                  )
                : L(
                    `${adoptState.companionName}正在督办此会话（${getNoteToneLabel(noteTone(adoptState.task), locale)}）· 点击直达便签`,
                    `Supervised by ${adoptState.companionName} (${getNoteToneLabel(noteTone(adoptState.task), locale)}) · Click to view note`
                  );
              return (
                <HoverTooltip content={badgeTooltip}>
                  <button
                    type="button"
                    data-testid="session-adopted-badge"
                    onClick={() => useCompanionStore.getState().openDrawer({
                      highlight: adoptState.task!.id,
                      ...(isNonMainTaskOwner && taskOwnerId ? { scope: { kind: 'session', sessionId: taskOwnerId } } : {})
                    })}
                    className={`ui-press inline-flex h-[20px] shrink-0 items-center gap-1 rounded-full border px-1.5 text-[11px] font-medium leading-none transition-colors ${
                      isNonMainTaskOwner
                        ? 'border-sky-200 bg-sky-50 text-sky-700 hover:border-sky-300 hover:bg-sky-100 dark:text-sky-300'
                        : 'border-amber-200 bg-amber-50 text-amber-700 hover:border-amber-300 hover:bg-amber-100'
                    }`}
                  >
                    {isNonMainTaskOwner ? <Zap size={10} className="shrink-0 text-sky-600 dark:text-sky-400"/> : <PawPrint size={10} className="shrink-0 text-amber-600"/>}
                    <span className="max-sm:hidden">
                      {isNonMainTaskOwner
                        ? L("SuperAgent 便签", "SuperAgent Note")
                        : (adoptState.task.adopted ? L("小猫已接管", "Adopted") : L("小猫便签", "Kitten Note"))}
                    </span>
                  </button>
                </HoverTooltip>
              );
            })()}
            {(session.archivedAt || mainNeedsRestart) && engineBadge}
            {isRemoteSession && (
              <HoverTooltip content={isRemoteNodeOffline
                ? L(`远端节点「${session.nodeName ?? session.nodeId}」当前离线`, `Remote node "${session.nodeName ?? session.nodeId}" is offline`)
                : L(`运行于远端节点「${session.nodeName ?? session.nodeId}」`, `Running on remote node "${session.nodeName ?? session.nodeId}"`)}
              >
                <span
                  data-testid="session-header-node-badge"
                  className={`inline-flex h-[20px] max-w-[84px] shrink-0 items-center gap-1 rounded-full border px-1.5 text-[11px] font-medium leading-none sm:max-w-[140px] ${
                    isRemoteNodeOffline
                      ? 'border-zinc-200 bg-zinc-100/90 text-zinc-500'
                      : 'border-zinc-200/90 bg-zinc-50 text-zinc-600'
                  }`}
                >
                  <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${isRemoteNodeOffline ? 'bg-zinc-400' : 'bg-emerald-500'}`}/>
                  <Server size={10} className="shrink-0 text-zinc-400"/>
                  <span className="truncate">{session.nodeName ?? session.nodeId}</span>
                </span>
              </HoverTooltip>
            )}
            {session.sshHost && (() => {
              const badgeTone = sshConnectionState === 'unreachable'
                ? 'border-red-200 bg-red-50 text-red-700'
                : sshConnectionState === 'reconnecting'
                  ? 'border-amber-200 bg-amber-50 text-amber-800'
                  : 'border-sky-200 bg-sky-50 text-sky-700';
              const dotTone = sshConnectionState === 'unreachable'
                ? 'bg-red-500'
                : sshConnectionState === 'reconnecting'
                  ? 'bg-amber-500 animate-pulse'
                  : sshConnectionState === 'connected'
                    ? 'bg-emerald-500'
                    : 'bg-sky-500';
              const statusSuffix = sshConnectionState === 'unreachable'
                ? L(' · 暂未连上', ' · Unreachable')
                : sshConnectionState === 'reconnecting'
                  ? L(' · 重连中', ' · Reconnecting')
                  : session.engineMeta?.sshDetached || effectiveCapabilities.detachedKeepalive
                    ? L(' · 脱机保活', ' · Keepalive')
                    : '';
              const tooltipText = sshConnectionState === 'unreachable'
                ? L(
                    `暂未连上远端主机 ${session.sshHost}${sshRemoteError ? `（${sshRemoteError}）` : ''}；远端任务若仍在运行会继续执行，网络恢复后自动重连同步。`,
                    `Unable to reach ${session.sshHost}${sshRemoteError ? ` (${sshRemoteError})` : ''}; any running remote task continues and will sync once reconnected.`
                  )
                : sshConnectionState === 'reconnecting'
                  ? L(
                      `正在重连远端主机 ${session.sshHost} 并同步断连期间的输出，远端任务仍在运行。`,
                      `Reconnecting to ${session.sshHost} and syncing missed output while the remote task continues.`
                    )
                  : L(
                      `SSH 远端托管保活（${session.sshHost}）：关闭或重启本地 AgentDock 不会中断远端任务；点击「停止」或「归档」才会终止远端进程。`,
                      `SSH detached keepalive (${session.sshHost}): Closing or restarting local AgentDock keeps the remote task running; click Stop or Archive to terminate it.`
                    );
              return (
                <HoverTooltip content={tooltipText}>
                  <span
                    data-testid="ssh-session-badge"
                    data-ssh-state={sshConnectionState ?? 'detached'}
                    className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-px text-[11px] font-medium leading-4 max-sm:hidden ${badgeTone}`}
                  >
                    <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotTone}`}/>
                    <span>SSH · {session.sshHost}{statusSuffix}</span>
                  </span>
                </HoverTooltip>
              );
            })()}
          </div>
          <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[12px] leading-4 text-zinc-500 sm:gap-1.5">
            {agentUsageTrigger}
            <span className="shrink-0 text-zinc-300">·</span>
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${stateTone[session.state] ?? 'bg-zinc-400'} ${sessionBusy ? 'ui-live-ring' : ''}`}/>
            <span className="min-w-0 truncate sm:shrink-0">{herdrBlockedKind === 'login' ? L('等待登录', 'Sign-in Needed') : sessionStateLabel(session.state, session.interruptIntent)}</span>
            <SessionHeaderElapsed task={latestRuntimeTask}/>
            <span className="hidden min-w-0 items-center gap-1.5 xl:inline-flex">
              <span className="shrink-0 text-zinc-300">·</span>
              <HoverTooltipText content={session.cwd} className="min-w-0 truncate">{workspaceLabel(session.cwd)}</HoverTooltipText>
            </span>
          </div>
        </div>}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {canToggleSuperagent && (
            <div className="hidden sm:block">
              <SessionSuperagentControl
                mode={orchestratorMode}
                disabled={Boolean(session.archivedAt)}
                switching={switchingOrchestrator}
                compact={Boolean(paneOpen || secondary)}
                onSelect={handleSetOrchestratorMode}
              />
            </div>
          )}
          {!isMain && (isSessionOrchestratorActive(session) || ownedTasks.length > 0) && (
            <HoverTooltip content={L(`查看本会话派出的便签任务（共 ${ownedTasks.length} 条）`, `View sticky notes dispatched by this session (${ownedTasks.length})`)}>
              <button
                type="button"
                data-testid="session-local-notes-btn"
                aria-label={L("本会话便签", "Session Sticky Notes")}
                onClick={() => useCompanionStore.getState().openDrawer({
                  scope: { kind: 'session', sessionId: session.id, title: sessionLabel(session, agent?.name) }
                })}
                className="ui-press hidden h-8 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2 text-[12px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 sm:inline-flex"
              >
                <StickyNote size={13} className="shrink-0 text-sky-600 dark:text-sky-400"/>
                <span className="hidden md:inline">{L("便签", "Notes")}</span>
                <span className={`inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10.5px] font-semibold tabular-nums ${
                  ownedRunningCount > 0 ? 'bg-blue-500 text-white' : 'bg-zinc-100 text-zinc-600'
                }`}>
                  {ownedTasks.length}
                </span>
              </button>
            </HoverTooltip>
          )}
          {adoptState.canAdopt && (
            <HoverTooltip content={L(`交给${adoptState.companionName}接管（无损纳编为便签子会话）`, `Hand over to ${adoptState.companionName} (enroll as sticky note)`)}>
              <button
                type="button"
                data-testid="session-adopt-trigger"
                aria-label={L(`交给${adoptState.companionName}接管`, `Hand over to ${adoptState.companionName}`)}
                onClick={() => openAppDialog('adopt-session', { sessionId: session.id })}
                className={`ui-press mr-0.5 hidden h-8 w-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50/80 text-[12px] font-medium text-amber-700 transition-colors hover:border-amber-300 hover:bg-amber-100 sm:inline-flex ${paneOpen || secondary ? '2xl:w-auto 2xl:px-2.5' : 'lg:w-auto lg:px-2.5'}`}
              >
                <PawPrint size={14} className="shrink-0 text-amber-600"/>
                <span className={paneOpen || secondary ? 'hidden 2xl:inline' : 'hidden lg:inline'}>{L("小猫接管", "Adopt")}</span>
              </button>
            </HoverTooltip>
          )}
          <div className="hidden sm:block">
            <OpenWorkspaceButton
              cwd={session.cwd}
              nodeId={session.nodeId}
              sshHost={session.sshHost}
              accessKind={systemCapabilities.data?.accessKind}
              openers={systemOpeners.data}
              onError={message => syncToastRef.current.show(message, 'error')}
            />
          </div>
          {effectiveCapabilities.liveTerminalAttach && !secondary && onOpenTerminal && (
            <span className="hidden sm:contents">
              <IconButton label={L("打开实时 Agent 终端", "Open Live Agent Terminal")} onClick={onOpenTerminal}>
                <Terminal size={15}/>
              </IconButton>
            </span>
          )}
          {inboxEnabled && !secondary && (
            <IconButton
              testId="decision-inbox-trigger"
              label={decisionInbox.active.length > 0
                ? L(`${decisionInbox.active.length} 项待拍板（${shortcutLabel('d', true)}）`, `${decisionInbox.active.length} decisions waiting (${shortcutLabel('d', true)})`)
                : L(`待拍板 · 暂无待处理（${shortcutLabel('d', true)}）`, `Decisions · All caught up (${shortcutLabel('d', true)})`)}
              active={inboxOpen}
              onClick={() => setInboxOpen(open => !open)}
            >
              <span className="relative grid place-items-center">
                <Inbox size={15}/>
                {decisionInbox.active.length > 0 && <i aria-hidden="true" className="ui-attn-dot absolute -right-[3px] -top-[2px] h-1.5 w-1.5 rounded-full"/>}
              </span>
            </IconButton>
          )}
          <IconButton label={L(`搜索对话内容（${shortcutLabel('f')}）`, `Search conversation (${shortcutLabel('f')})`)} active={searchOpen} onClick={() => { if (searchOpen) closeTimelineSearch(); else openTimelineSearch(); }}><Search size={15}/></IconButton>
          <span className="hidden sm:contents">
            <IconButton
              testId="session-export-image-btn"
              label={shareSelectMode ? L("退出图片选择", "Exit Image Selection") : L("导出对话图片", "Export as Image")}
              disabled={selectableShareItems.length === 0}
              active={shareSelectMode || Boolean(imageExportState)}
              onClick={() => { if (shareSelectMode) exitShareSelectMode(); else enterShareSelectMode(); }}
            >
              <ImageDown size={15}/>
            </IconButton>
          </span>
          {!secondary && onTogglePane && <PaneToggleButton open={Boolean(paneOpen)} onToggle={onTogglePane}/>}
          {isMain
            ? <MainSessionMoreMenu regularGroups={regularMenuGroups} dangerGroups={dangerMenuGroups} baseIndicator={baseMenuIndicator} baseTooltip={baseMenuTooltip}/>
            : <SessionMenu groups={menuGroups.filter(group => group.items.length)} indicator={baseMenuIndicator} tooltip={baseMenuTooltip}/>}
        </div>
      </header>}
      {actionError && <div className="flex items-center border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700"><span className="min-w-0 truncate">{actionError}</span><button className="ml-2 shrink-0" onClick={() => setActionError(undefined)} aria-label={L("关闭错误提示", "Dismiss error")}><X size={13}/></button></div>}
      {showSshReconnectBanner && (
        <div
          role="status"
          data-testid="ssh-reconnect-banner"
          className={`flex flex-wrap items-center gap-2 border-b px-4 py-2 text-[12px] leading-4 ${
            sshConnectionState === 'unreachable'
              ? 'border-red-200 bg-red-50/90 text-red-800'
              : 'border-amber-200 bg-amber-50/90 text-amber-900'
          }`}
        >
          <span className="min-w-0 flex-1">
            {sshConnectionState === 'unreachable'
              ? L(
                  `暂未连上远端主机「${session.sshHost}」${sshRemoteError ? `（${sshRemoteError}）` : ''}；远端任务会继续保活运行，网络恢复后可一键重连同步输出。`,
                  `Unable to reach remote host "${session.sshHost}"${sshRemoteError ? ` (${sshRemoteError})` : ''}; the remote task stays alive and will replay output once reconnected.`
                )
              : L(
                  `正在重连远端主机「${session.sshHost}」并回放断连期间的输出，远端任务仍在后台运行…`,
                  `Reconnecting to remote host "${session.sshHost}" and replaying missed output — remote task is still running…`
                )}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="ssh-reconnect-now-btn"
              onClick={() => void act('resume')}
              className={`inline-flex h-6 items-center gap-1 rounded-md border bg-white px-2 text-[11.5px] font-medium transition-colors ${
                sshConnectionState === 'unreachable'
                  ? 'border-red-300 text-red-800 hover:bg-red-100'
                  : 'border-amber-300 text-amber-900 hover:bg-amber-100'
              }`}
            >
              <RefreshCw size={11} className={sshConnectionState === 'reconnecting' ? 'animate-spin' : ''}/>
              <span>{L('立即重连', 'Reconnect')}</span>
            </button>
            <button
              type="button"
              data-testid="ssh-stop-remote-btn"
              onClick={() => void act(sessionBusy ? 'interrupt' : 'stop')}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-red-300 bg-white px-2 text-[11.5px] font-medium text-red-700 transition-colors hover:bg-red-100"
            >
              <Square size={10} fill="currentColor"/>
              <span>{L('停止远端任务', 'Stop Remote')}</span>
            </button>
          </div>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 overflow-x-clip">
        <div className="flex min-w-0 flex-1 flex-col">
      <div ref={timelineWrapperRef} className="relative min-h-0 flex-1"><div ref={timelineScroll.containerRef} onScroll={handleTimelineScroll} onPointerDown={isPhoneShell ? handleTimelinePointerDown : undefined} onPointerMove={isPhoneShell ? handleTimelinePointerMove : undefined} onPointerUp={isPhoneShell ? endTimelinePointer : undefined} onPointerCancel={isPhoneShell ? endTimelinePointer : undefined} onContextMenu={isPhoneShell ? event => { const target = event.target as Element | null; if (target && (target.closest('[data-assistant-output]') || target.closest('.ui-user-bubble')) && !target.closest('button, a, input, textarea, [data-confirm-card], [data-ask-card]')) { event.preventDefault(); event.stopPropagation(); triggerPhoneLongPress(target); } } : undefined} onClickCapture={event => { if (event.target instanceof Element && event.target.closest('[data-timeline-disclosure]')) timelineScroll.pauseFollowing(); }} className="absolute inset-0 overscroll-contain overflow-y-auto [overflow-anchor:none]"><div ref={timelineScroll.contentRef} data-enter-static={enteredWhileEventsLoading ? '' : undefined} className={`relative ${enteredWhileEventsLoading ? '' : 'ui-timeline-fade'} mx-auto w-full max-w-[760px] px-4 py-6 sm:px-6 sm:py-8 ${shareSelectMode ? 'pb-24 sm:pb-24' : ''} ${!events.isPending && !timeline.length ? 'flex min-h-full flex-col justify-center' : ''}`}>
        {shouldShowTimelineSkeleton(!isRemoteNodeOffline && events.isPending, timeline.length) ?<div className="space-y-5"><div className="h-4 w-3/4 ui-skeleton rounded bg-zinc-200"/><div className="h-4 w-1/2 ui-skeleton rounded bg-zinc-200"/><div className="h-20 ui-skeleton rounded-xl bg-zinc-100"/></div> : (timeline.length || (!isDetached && visibleRecoveryCards.length > 0)) ? <>{effectiveSystemPrompt?.trim() && !isDetached && <div data-search-item-key={SYSTEM_PROMPT_SEARCH_KEY} data-search-active={activeSearchMatch?.itemKey === SYSTEM_PROMPT_SEARCH_KEY ? 'true' : undefined} className={activeSearchMatch?.itemKey === SYSTEM_PROMPT_SEARCH_KEY ? 'ui-search-active-item' : undefined}><SystemPromptBubble prompt={effectiveSystemPrompt.trim()} forceOpen={activeSearchMatch?.itemKey === SYSTEM_PROMPT_SEARCH_KEY}/></div>}{((isDetached && detachedWindow.hasMoreBefore) || (!isDetached && (visibleTurnsWindow.hiddenCount > 0 || olderHistory.hasMore))) && (
          <div className="mb-5 flex justify-center" data-testid="timeline-load-older-bar">
            <button
              type="button"
              disabled={isDetached ? detachedWindow.loadingDirection === 'before' : loadingOlderHistory}
              onClick={() => { void loadOlderHistory(); }}
              className="ui-press inline-flex items-center gap-2 rounded-full border border-zinc-200/90 bg-elevated/90 px-3.5 py-1.5 text-[12px] font-medium text-zinc-600 shadow-sm transition-colors hover:border-accent/40 hover:bg-accent-soft/60 hover:text-accent disabled:cursor-wait disabled:opacity-60"
            >
              {(isDetached ? detachedWindow.loadingDirection === 'before' : loadingOlderHistory) ? (
                <>
                  <RefreshCw size={12} className="animate-spin text-zinc-400"/>
                  <span>{L('正在加载更早对话…', 'Loading earlier turns…')}</span>
                </>
              ) : (
                <span>
                  {!isDetached && remainingHiddenTurns > 0
                    ? L(`加载更早对话（还有 ${remainingHiddenTurns} 轮）`, `Load earlier turns (${remainingHiddenTurns} more)`)
                    : L('加载更早对话', 'Load earlier turns')}
                </span>
              )}
            </button>
          </div>
        )}<>
          {visibleTurnsWindow.visibleTurns.map(turn => {
            const firstTaskId = turnFirstTaskIdByTurnId.get(turn.turnId);
            const isLastTurn = turn.turnId === lastTurnId;
            const isTurnSearchActive = activeSearchTurnId === turn.turnId;
            // 仅对已终态且非最新轮、无搜索命中且无批注层的历史轮次开启 CSS content-visibility: auto，
            // 确保流式输出、搜索高亮与批注定位完全零干扰。
            const containOffscreen = turn.terminal && !isLastTurn && !isTurnSearchActive && !hasAnyInlineAnnotations && !shareSelectMode;
            return (
              <MemoizedTimelineTurn
                key={turn.turnId}
                turn={turn}
                isLastTurn={isLastTurn}
                containOffscreen={containOffscreen}
                sessionBusy={sessionBusy}
                mountedAt={mountedAt}
                rowKeys={rowKeys}
                sentPromptByTaskId={sentPromptByTaskId}
                recoveryByRecoveryTaskId={recoveryByRecoveryTaskId}
                turnRecoveries={recoveriesByTurnId.get(turn.turnId) ?? EMPTY_RECOVERIES}
                usageTurn={firstTaskId ? usageTurnByTaskId.get(firstTaskId) : undefined}
                sessionId={session.id}
                sessionCwd={session.cwd}
                sessionModel={session.model}
                sessionReasoningEffort={session.reasoningEffort}
                modelsData={models.data}
                locale={locale}
                outputLabel={outputLabel}
                secondary={secondary}
                liveTerminalActive={liveTerminalActive}
                askDisabled={askDisabled}
                askDisabledReason={askDisabledReason}
                recoveryDisabledReason={session.archivedAt ? L("该会话已归档，无法操作", "This session is archived and read-only") : mainNeedsRestart ? L("请先恢复主会话后再操作", "Please restore the main session first") : undefined}
                effectiveAskUserQuestionEnabled={effectiveAskUserQuestionEnabled}
                outputPluginRegistry={outputPluginRegistry}
                enabledOutputPluginIds={enabledOutputPluginIds}
                pluginInteractionsByKey={pluginInteractionsByKey}
                submittingPluginKey={submittingPluginKey}
                pluginSubmitErrors={pluginSubmitErrors}
                resolvingHerderPermissionId={resolvingHerderPermissionId}
                submittingRecovery={submittingRecovery}
                recoveryErrors={recoveryErrors}
                activeSearchMatch={isTurnSearchActive ? activeSearchMatch : undefined}
                shareSelectMode={shareSelectMode}
                turnSelectableItems={selectableShareItemsByTurn.get(turn.turnId) ?? EMPTY_SELECTABLE_ITEMS}
                selectedShareIds={selectedShareIds}
                selectedShareTotal={selectedShareCounts.total}
                onToggleShareItem={handleToggleShareItem}
                onToggleShareTurn={handleToggleShareTurn}
                onInteractOutputPlugin={handleInteractOutputPlugin}
                onGenUiFollowUp={handleGenUiFollowUp}
                onOpenTerminal={onOpenTerminal}
                onResolveHerderPermission={handleResolveHerderPermission}
                onDecideRecovery={handleDecideRecovery}
              />
            );
          })}
          {!isDetached && unmatchedRecoveries.map(rec => (
            <TaskRecoveryConfirmCard
              key={rec.id}
              record={rec}
              disabled={askDisabled}
              disabledReason={session.archivedAt ? L("该会话已归档，无法操作", "This session is archived and read-only") : mainNeedsRestart ? L("请先恢复主会话后再操作", "Please restore the main session first") : undefined}
              submittingDecision={submittingRecovery?.id === rec.id ? submittingRecovery.decision : null}
              error={recoveryErrors[rec.id]}
              onDecide={handleDecideRecovery}
            />
          ))}
        </>{isDetached && detachedWindow.hasMoreAfter && (
          <div className="mt-5 mb-10 flex justify-center" data-testid="detached-load-later-bar">
            <button
              type="button"
              data-testid="detached-load-later-btn"
              disabled={detachedWindow.loadingDirection === 'after'}
              onClick={() => { void loadDetachedAfter(); }}
              className="ui-press inline-flex items-center gap-2 rounded-full border border-zinc-200/90 bg-elevated/90 px-3.5 py-1.5 text-[12px] font-medium text-zinc-600 shadow-sm transition-colors hover:border-accent/40 hover:bg-accent-soft/60 hover:text-accent disabled:cursor-wait disabled:opacity-60"
            >
              {detachedWindow.loadingDirection === 'after' ? (
                <>
                  <RefreshCw size={12} className="animate-spin text-zinc-400"/>
                  <span>{L('正在加载后续对话…', 'Loading later turns…')}</span>
                </>
              ) : (
                <span>{L('加载后续对话', 'Load later turns')}</span>
              )}
            </button>
          </div>
        )}{showFirstOutputPlaceholder && <ActivityPanel groups={[]} sessionId={session.id} ongoing sessionState={session.state} modelLabel={outputLabel} startedAt={timeline[latestUserIndex]?.timestamp}/>}</> : isMain ? <CompanionWelcome onPick={text => { setPrompt(text); requestAnimationFrame(() => composerTextarea.current?.focus()); }}/> : <div className="ui-empty-state flex flex-col items-center justify-center text-center"><div className="grid h-12 w-12 place-items-center rounded-2xl border border-zinc-200/80 bg-white/80 text-zinc-600 shadow-[0_3px_12px_rgba(24,24,27,.05)]"><MessageSquare size={19}/></div><p className="mt-5 text-[12px] font-medium tracking-[.08em] text-zinc-400">{L("工作区已就绪", "Workspace Ready")}</p><h2 className="mt-1.5 text-[18px] font-semibold tracking-tight text-zinc-800">{L("从一个问题开始", "Start with a question")}</h2><p className="mt-2 max-w-xs leading-5 text-xs text-zinc-500">{L("让 Agent 检查代码、实现改动或讲解当前项目。", "Ask the Agent to inspect code, implement changes, or explain this project.")}</p><div className="mt-6 flex max-w-sm flex-wrap justify-center gap-2">{getSessionStarterPrompts(locale).map(suggestion => <button key={suggestion.id} type="button" onClick={() => { if (composerTextarea.current) composerTextarea.current.setValue(suggestion.prompt); else setPrompt(suggestion.prompt); requestAnimationFrame(() => composerTextarea.current?.focus()); }} className="rounded-full border border-zinc-200/90 bg-white/75 px-3 py-1.5 text-[12px] text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-white hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50">{suggestion.label}</button>)}</div></div>}
        <InlineAnnotationLayer
          paneKey={`annotation:${searchPaneKey}`}
          sessionId={session.id}
          containerRef={timelineScroll.containerRef}
          contentRef={timelineScroll.contentRef}
          drafts={quoteDrafts}
          activeDraftId={activeAnnotationId}
          enabled={!shareSelectMode && !session.archivedAt && !mainNeedsRestart}
          layoutSignature={quoteDrafts.length === 0 ? '' : `${timelineTurns.length}:${timeline.length}:${timeline.at(-1)?.data?.text?.length ?? 0}:${sessionBusy ? '1' : '0'}:${shareSelectMode ? '1' : '0'}`}
          skills={inlineAnnotationSkills}
          advertisedCommands={advertisedCommands}
          builtinCommands={inlineAnnotationBuiltinCommands}
          workstreams={qc.getQueryData<WorkstreamsSnapshot>(workstreamsQueryKey)?.workstreams}
          onActiveDraftChange={setActiveAnnotationId}
          onUpdateDraft={handleUpdateQuoteDraft}
          onAddReference={handleAddQuoteReference}
          onRemoveReference={handleRemoveQuoteReference}
          onAddWorkstreamMention={handleAddWorkstreamMention}
          onDeleteDraft={handleDeleteQuoteDraft}
          onJumpToComposer={handleJumpToQuoteInComposer}
          onSubmitAll={handleInlineAnnotationSubmitAll}
        />
        </div></div><ExitGate open={searchOpen} ms={150}><TimelineSearchBar inputRef={searchInputRef} query={searchQuery} hasQuery={Boolean(normalizeSearchQuery(searchQuery))} activeIndex={clampedSearchIndex} total={searchMatches.length} onQueryChange={next => { setSearchQuery(next); setSearchIndex(0); }} onNext={goToNextMatch} onPrev={goToPrevMatch} onClear={() => { setSearchQuery(''); setSearchIndex(0); }} onClose={closeTimelineSearch}/></ExitGate>
        <ExitGate open={shareSelectMode} ms={150}>
          <div
            data-testid="timeline-multi-select-bar"
            className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-3"
          >
            <div className="pointer-events-auto flex w-full max-w-[660px] flex-wrap items-center justify-between gap-2 rounded-2xl border border-zinc-200/80 bg-[rgb(var(--elevated))]/95 px-3.5 py-2 shadow-[0_14px_38px_-10px_rgba(24,24,27,.18),0_2px_8px_rgba(24,24,27,.06)] backdrop-blur-xl">
              <div className="flex min-w-0 items-center gap-2.5 text-[12.5px]">
                <span className={`grid h-7 min-w-7 shrink-0 place-items-center rounded-full px-1.5 text-[12px] font-semibold tabular-nums transition-colors ${
                  selectedShareCounts.total > 0
                    ? 'bg-accent text-accent-fg'
                    : 'bg-zinc-100 text-zinc-600'
                }`}>
                  {selectedShareCounts.total > 0 ? selectedShareCounts.total : <ListChecks size={14}/>}
                </span>
                <div className="min-w-0">
                  <div className="font-semibold leading-tight text-zinc-900 tabular-nums" data-testid="timeline-multiselect-count">
                    {selectedShareCounts.total > 0
                      ? L(`已选 ${selectedShareCounts.total} 项`, `${selectedShareCounts.total} selected`)
                      : L('选择要导出的内容', 'Select items to export')}
                  </div>
                  <div className="text-[11px] leading-4 text-zinc-500">
                    {selectedShareCounts.total === 0
                      ? L('点击上方对话或过程即可勾选', 'Click messages or traces above to select')
                      : selectedShareCounts.messages > 0 && selectedShareCounts.traces > 0
                        ? L(
                            `${selectedShareCounts.messages} 条对话 · ${selectedShareCounts.traces} 段过程`,
                            `${selectedShareCounts.messages} ${selectedShareCounts.messages === 1 ? 'message' : 'messages'} · ${selectedShareCounts.traces} ${selectedShareCounts.traces === 1 ? 'trace' : 'traces'}`
                          )
                        : selectedShareCounts.messages > 0
                          ? L(
                              `${selectedShareCounts.messages} 条对话`,
                              `${selectedShareCounts.messages} ${selectedShareCounts.messages === 1 ? 'message' : 'messages'}`
                            )
                          : L(
                              `${selectedShareCounts.traces} 段过程`,
                              `${selectedShareCounts.traces} ${selectedShareCounts.traces === 1 ? 'trace' : 'traces'}`
                            )}
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {exportableTurnCount > 1 && (
                  <button
                    type="button"
                    data-testid="timeline-multiselect-latest-btn"
                    onClick={selectLatestShareTurn}
                    className="rounded-full px-2.5 py-1 text-[11.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                  >
                    {L('最近一轮', 'Latest')}
                  </button>
                )}
                {hasSelectableTraces && (
                  <button
                    type="button"
                    data-testid="timeline-multiselect-messages-btn"
                    onClick={() => setSelectedShareIds(selectOnlyMessageIds(selectableShareItems))}
                    className="rounded-full px-2.5 py-1 text-[11.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                  >
                    {L('仅对话', 'Messages')}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="timeline-multiselect-all-btn"
                  onClick={() => setSelectedShareIds(new Set(selectableShareItems.map(item => item.id)))}
                  className="rounded-full px-2.5 py-1 text-[11.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                >
                  {L('全选', 'All')}
                </button>
                {selectedShareCounts.total > 0 && (
                  <button
                    type="button"
                    data-testid="timeline-multiselect-clear-btn"
                    onClick={() => setSelectedShareIds(new Set())}
                    className="rounded-full px-2.5 py-1 text-[11.5px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                  >
                    {L('清空', 'Clear')}
                  </button>
                )}
                <span aria-hidden="true" className="mx-1 h-4 w-px bg-zinc-200/80"/>
                <button
                  type="button"
                  data-testid="timeline-multiselect-cancel-btn"
                  onClick={exitShareSelectMode}
                  className="inline-flex h-8 items-center rounded-xl border border-zinc-200/90 bg-[rgb(var(--bg))] px-2.5 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50"
                >
                  {L('取消', 'Cancel')}
                </button>
                <button
                  type="button"
                  data-testid="timeline-multiselect-export-btn"
                  disabled={selectedShareCounts.total === 0}
                  onClick={handleOpenMultiSelectExport}
                  className="ui-press inline-flex h-8 items-center gap-1.5 rounded-xl bg-accent px-3.5 text-[12px] font-medium text-accent-fg shadow-[0_1px_2px_rgba(0,0,0,.14)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ImageDown size={13.5}/>
                  <span>
                    {selectedShareCounts.total > 0
                      ? L(`导出图片 (${selectedShareCounts.total})`, `Export Image (${selectedShareCounts.total})`)
                      : L('导出图片', 'Export Image')}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </ExitGate>
        {!isPhoneShell && (
          <TurnNavRail
            sessionId={session.id}
            turns={navLoadedTurns}
            turnsIndex={turnsIndexQuery.data}
            detachedActive={isDetached}
            detachedAnchorTurnId={detachedWindow?.anchorTurnId}
            containerRef={timelineScroll.containerRef}
            wrapperRef={timelineWrapperRef}
            sessionBusy={sessionBusy}
            isFollowing={!isDetached && timelineScroll.isFollowing}
            outputPluginRegistry={outputPluginRegistry}
            hidden={shareSelectMode || shouldShowTimelineSkeleton(!isRemoteNodeOffline && events.isPending, timeline.length)}
            onEnsureTurnVisible={ensureTurnVisible}
            onJumpToTurn={jumpToTurn}
            onCancelPendingJump={cancelPendingJump}
            onLoadTurnPreviews={loadTurnPreviews}
            onPauseFollowing={timelineScroll.pauseFollowing}
          />
        )}
        <ExitGate open={isDetached && !shareSelectMode} ms={150}>
          <div className={`pointer-events-none absolute inset-x-0 z-10 flex justify-center ${inboxCapsuleVisible ? 'bottom-[52px]' : 'bottom-3'}`}>
            <button
              type="button"
              data-testid="detached-back-to-latest-btn"
              onClick={() => exitDetachedWindow({ scrollToBottom: true })}
              className={`ui-fab-in ui-press pointer-events-auto inline-flex h-8 items-center gap-1.5 rounded-full border px-3.5 text-[12px] font-medium backdrop-blur-md transition-all hover:-translate-y-0.5 active:scale-95 ${
                hasNewLiveWhileDetached
                  ? 'border-accent bg-accent text-accent-fg shadow-[0_6px_20px_rgba(0,0,0,.18)] hover:opacity-95 dark:shadow-[0_8px_24px_rgba(0,0,0,.52)]'
                  : 'border-accent/25 bg-elevated/95 text-zinc-900 shadow-[0_6px_18px_rgba(0,0,0,.14)] hover:border-accent/55 hover:bg-accent-soft/90 hover:text-accent dark:border-accent/30 dark:shadow-[0_8px_22px_rgba(0,0,0,.48)]'
              }`}
            >
              {hasNewLiveWhileDetached && (
                <span className="h-1.5 w-1.5 rounded-full bg-accent-fg ui-live-dot" aria-hidden="true"/>
              )}
              <ArrowDown size={13.5} className={hasNewLiveWhileDetached ? 'text-accent-fg' : 'text-accent'}/>
              <span>
                {hasNewLiveWhileDetached
                  ? L('回到底部最新 · 有新消息', 'Back to latest · New messages')
                  : L('回到底部最新', 'Back to latest')}
              </span>
            </button>
          </div>
        </ExitGate>
        <ExitGate open={!isDetached && showScrollToBottom && !shareSelectMode} ms={150}><div className={`pointer-events-none absolute inset-x-0 z-10 flex justify-center ${inboxCapsuleVisible ? 'bottom-[52px]' : 'bottom-3'}`}><button type="button" onClick={timelineScroll.scrollToBottom} className="ui-fab-in ui-press pointer-events-auto grid h-8 w-8 place-items-center rounded-full border border-zinc-200 bg-elevated/95 text-zinc-600 shadow-[0_6px_18px_rgba(0,0,0,.13)] hover:-translate-y-0.5 hover:border-accent/40 hover:text-accent active:scale-95 dark:border-zinc-300/70 dark:shadow-[0_8px_22px_rgba(0,0,0,.45)]" aria-label={L("回到最新消息", "Jump to latest")}><ArrowDown size={15}/></button></div></ExitGate><SelectionQuotePopover containerRef={timelineScroll.containerRef} enabled={!shareSelectMode} canQuote={!session.archivedAt && !mainNeedsRestart} quoteCount={quoteDrafts.length} onQuote={(text, anchor) => handleQuoteReply(text, L('划词', 'Selection'), anchor)} onExportImage={payload => setSelectionExportPayload(payload)}/>{!isPhoneShell && <BlockQuoteHover containerRef={timelineScroll.containerRef} enabled={!shareSelectMode && !session.archivedAt && !mainNeedsRestart} quotedExcerpts={quotedExcerpts} onQuote={(text, label, anchor) => handleQuoteReply(text, label, anchor)}/>}
        </div>
      {!session.archivedAt && prompt.length > MAX_DRAFT_CHARS && <div role="status" className="border-t border-amber-200 bg-amber-50 px-4 py-2 text-center text-[12px] text-amber-700">{L("草稿超过", "Draft exceeds ")} {MAX_DRAFT_CHARS.toLocaleString()}  {L("字符，超出部分不会保存，刷新后会丢失。", " chars; the excess will not be saved across refresh.")}</div>}
      {isRemoteNodeOffline ? (
        <div data-testid="remote-node-offline-bar" className="flex flex-wrap items-center justify-center gap-2 border-t border-zinc-200 bg-zinc-50/90 px-4 py-3 text-center text-xs text-zinc-600">
          <span>
            {L(
              `节点「${session.nodeName ?? session.nodeId}」当前离线，正在展示最近一次同步的会话摘要；恢复连线后可继续操作。`,
              `Node "${session.nodeName ?? session.nodeId}" is currently offline (showing last cached summary). Interaction resumes automatically once reconnected.`
            )}
          </span>
          <button
            type="button"
            disabled={testingOfflineNode}
            onClick={() => void recheckRemoteNode()}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-300 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50"
          >
            <RefreshCw size={11} className={testingOfflineNode ? 'animate-spin' : ''}/>
            <span>{testingOfflineNode ? L('检测中…', 'Checking…') : L('重新检测', 'Retry Connection')}</span>
          </button>
        </div>
      ) : session.archivedAt || mainNeedsRestart
        ? mainNeedsRestart
          ? <div className="flex flex-wrap items-center justify-center gap-2 border-t border-amber-200 bg-amber-50/80 px-4 py-3 text-center text-xs text-amber-800">
            <span>{session.archivedAt ? L("当前主会话被归档了：现在既不能继续对话，也不能发起交接。", "The current main session is archived: you cannot continue chatting or initiate a handover.") : L("主会话已停止，输入框不可用；重新启动后可以继续对话。", "The main session is stopped. Restart it to continue chatting.")}</span>
            <button type="button" disabled={restoreMain.isPending} onClick={() => restoreMain.mutate()} className="inline-flex h-7 items-center gap-1 rounded-md border border-amber-300 bg-white px-2.5 text-[12px] font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50">
              <RotateCcw size={12} className={restoreMain.isPending ? 'animate-spin' : ''}/>{restoreMain.isPending ? L("正在恢复…", "Restoring…") : session.archivedAt ? L("恢复主会话", "Restore Main Session") : L("重新启动", "Restart")}
            </button>
          </div>
          : isAncestorMain && !secondary && Boolean(mainSessionId)
            ? <div data-testid="retired-main-notice" className="flex flex-wrap items-center justify-center gap-2 border-t border-zinc-200 bg-white/75 px-4 py-3 text-center text-xs text-zinc-500">
              <span>{L("该会话是已退休的前任主会话，已归档仅支持查看。", "This is a retired predecessor main session (archived, read-only).")}</span>
              <button type="button" onClick={() => companionNav.openMain()} className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-300 bg-white px-2.5 text-[12px] font-medium text-zinc-800 transition-colors hover:bg-zinc-100">
                {L("回到当前主会话", "Go to Current Main Session")}
              </button>
            </div>
            : <div className="border-t border-zinc-200 bg-white/75 px-4 py-3 text-center text-xs text-zinc-500">{L("该会话已归档，仅支持查看。", "This session is archived and read-only.")}</div>
        : <Composer sessionId={session.id} sshHost={session.sshHost} state={session.state} engine={effectiveEngine} engineCapabilities={effectiveCapabilities} engineTranscriptSource={session.engineMeta?.transcriptSource} allowCustomModel={effectiveCapabilities.liveModelSwitch !== false} onSaveExtraModel={modelId => { saveExtraModel.mutate(modelId); }} savingExtraModel={saveExtraModel.isPending} {...(isMain ? { placeholder: <CompanionPlaceholder/> } : (orchestratorMode === 'on' || orchestratorMode === 'once') ? { placeholder: <SuperagentPlaceholder mode={orchestratorMode}/> } : {})} homeDirectory={systemCapabilities.data?.homeDirectory} value={prompt} references={composerReferences} hasContext={hasComposerContext(quoteDrafts, workstreamMentions)} phoneKeyboardOpen={Boolean(phoneCallbacks?.keyboardOpen)} aboveSlot={isPhoneShell ? phoneInboxCapsule : (inboxCapsuleVisible ? <DecisionInboxCapsule activeCount={decisionInbox.active.length} readyCount={decisionInbox.ready.length} sending={inboxSending} batchProgress={decisionInbox.batchProgress} onOpen={() => setInboxOpen(true)} onSend={() => sendInboxCards(decisionInbox.ready)}/> : undefined)} contextSlot={<MultiQuoteSlot drafts={quoteDrafts} mentions={workstreamMentions} flashId={quoteFlashId} activeDraftId={activeAnnotationId} focusRequest={focusQuoteRequest} onChange={setQuoteDrafts} onReorder={handleReorderQuoteDrafts} onRemoveReference={handleRemoveQuoteReference} onLocateInline={handleLocateInlineAnnotation} onMentionsChange={setWorkstreamMentions} onFocusEditor={() => composerTextarea.current?.focus()} onSubmit={() => submit(composerTextarea.current?.getValue() ?? prompt)} onCleared={previous => { setActiveAnnotationId(undefined); hubToast.show(L(`已清空 ${previous.length} 段引用`, `Cleared ${previous.length} quotes`), { undo: () => setQuoteDrafts(previous) }); }}/>} paperQuote={paperQuote} onClearPaperQuote={() => setPaperQuote(undefined)} sending={send.isPending} sendingMode={send.isPending ? send.variables?.mode : undefined} mode={sendMode} queuedTasks={queuedTasks} cancellingTaskId={cancelQueued.isPending ? cancelQueued.variables : undefined} steeringTaskId={activeSteeringTaskId} editingTaskId={editQueued.isPending ? editQueued.variables : undefined} skills={skills.data ?? []} models={models.data?.models ?? []} reasoningEfforts={models.data?.reasoningEfforts ?? []} currentModel={resolvedCurrentModel} currentReasoningEffort={session.reasoningEffort ?? models.data?.defaultReasoningEffort} advertisedCommands={advertisedCommands} builtinCommands={btwEnabled && onSideChat ? (sideChatBuiltinCommand(btwTriggerPrefix) ? [sideChatBuiltinCommand(btwTriggerPrefix)!] : []) : []} modelReadiness={modelReadiness} switchingModel={switchingModel} switchingReasoningEffort={switchingReasoningEffort} pendingModel={pendingModel} pendingReasoningEffort={pendingReasoningEffort} modelJustSwitched={modelJustSwitched} reasoningJustSwitched={reasoningJustSwitched} refreshingModels={models.isFetching || refreshModels.isPending} editorRef={composerTextarea} aiContext={buildSessionAiContext} outputPlugins={composerOutputPlugins} outputPluginRegistry={outputPluginRegistry} outputPluginsScope="session" larkBound={isLarkBoundSession} switchingOutputPluginId={switchingPluginId} outputPluginsJustSwitched={pluginsJustSwitched} onSetOutputPlugin={handleSetOutputPlugin} onResetAllOutputPlugins={handleResetAllOutputPlugins} onOpenOutputPluginsCenter={() => openAppDialog('output-plugins')} onChange={setPrompt} onReferencesChange={setComposerReferences} onModeChange={setSendMode} onSubmit={submit} onInterrupt={() => void act('interrupt')} onCancelQueued={taskId => cancelQueued.mutate(taskId)} onSteerQueued={handleSteerQueued} onEditQueued={task => editQueued.mutate(task.id)} onModelChange={handleModelChange} onReasoningEffortChange={handleReasoningEffortChange} onRefreshModels={() => refreshModels.mutate({ agentId: session.agentId, currentModel: session.model })}/>}
        </div>
        {!isPhoneShell && inboxEnabled && inboxOpen && (
          <SectionErrorBoundary scope="decision-inbox" resetKey={session.id} onClose={() => setInboxOpen(false)}>
            <DecisionInboxPanel
              mode={inboxMode}
              inbox={decisionInbox}
              focusKey={inboxFocusKey}
              onFocusKeyChange={setInboxFocusKey}
              onClose={() => setInboxOpen(false)}
              onLocate={locateInboxCard}
              onSkip={card => skipInboxCards([card])}
              onSkipAll={cards => skipInboxCards(cards)}
              onSendOne={card => sendInboxCards([card])}
              onSendBatch={(note, options) => sendInboxCards(decisionInbox.ready, note, options)}
            />
          </SectionErrorBoundary>
        )}
      </div>
    </section>

    {syncToast.toast}
    {hubToast.node}
    <ConfirmDialog open={archiveConfirm} tone="danger" title={L("归档此会话？", "Archive this session?")} description={session.sshHost ? L(`归档将立即终止远端主机「${session.sshHost}」上的会话进程，会话变为只读且无法恢复。仅关闭或重启本地 AgentDock 不会中断远端任务。`, `Archiving will terminate the remote process on "${session.sshHost}" and make this session read-only. Simply closing or restarting local AgentDock keeps remote tasks running.`) : L("归档后会话将变为只读且无法恢复。历史消息和执行记录会保留在归档列表中。", "Archived sessions become read-only and cannot be unarchived. History remains in the Archive list.")} confirmLabel={L("确认归档", "Archive")} busy={archive.isPending} error={archive.error?.message} onCancel={() => { if (!archive.isPending) setArchiveConfirm(false); }} onConfirm={() => archive.mutate()}/>
    <ConfirmDialog open={mainArchiveBlocked} tone="warning" title={L("主会话不能直接归档", "Main Session Cannot Be Archived Directly")} description={L("主会话还在岗，归档后会停掉对话，也不能再发起交接。请先「退休并交接」：交接完成后旧主会话会自动归档，新主会话会收到完整交接包。如果只是想暂时停下，可以在设置里「让它休息」。", "The main session is active. Please use \"Retire & Hand Over\" first so the previous main session archives automatically once the new one receives the full handover package. To pause temporarily, use \"Put to rest\" in Settings.")}
      confirmLabel={L("去交接 / 退休", "Retire / Hand Over")}
      onCancel={() => setMainArchiveBlocked(false)}
      onConfirm={() => { setMainArchiveBlocked(false); useCompanionStore.getState().openCeremony(); }}/>
    {releaseConfirm && (
      <Suspense fallback={null}>
        <ReleaseSessionDialog
          open={releaseConfirm}
          task={adoptState.task}
          sessionTitle={sessionLabel(session, agent?.name)}
          companionName={adoptState.companionName}
          onClose={() => setReleaseConfirm(false)}
          onReleased={() => syncToast.show(L("已解除小猫接管，回归普通会话", "Released from companion — returned to normal session"), 'success')}
        />
      </Suspense>
    )}
    {imageExportState && (
      <SectionErrorBoundary modal scope="trace-image-export" resetKey={session.id} onClose={() => setImageExportState(null)}>
        <Suspense fallback={null}>
          <TraceImageExportDialog
            session={session}
            agent={agent}
            turns={timelineTurns}
            sentPromptByTaskId={sentPromptByTaskId}
            enableRichBlocks={enabledOutputPluginIds.has(BUILTIN_RICH_BLOCKS_PLUGIN_ID)}
            initialScope={imageExportState.scope}
            initialAnchorTurnId={imageExportState.anchorTurnId}
            initialAnchorItemId={imageExportState.anchorItemId}
            initialSelectedIds={imageExportState.initialSelectedIds}
            initialTraceDetail={imageExportState.initialTraceDetail}
            onPickOnTimeline={ids => enterShareSelectMode(ids)}
            onExported={msg => syncToast.show(msg, 'success')}
            onClose={() => setImageExportState(null)}
          />
        </Suspense>
      </SectionErrorBoundary>
    )}
    {selectionExportPayload && (
      <SectionErrorBoundary modal scope="selection-image-export" resetKey={session.id} onClose={() => setSelectionExportPayload(null)}>
        <Suspense fallback={null}>
          <SelectionImageExportDialog
            sessionId={session.id}
            sessionTitle={sessionLabel(session, agent?.name)}
            agentId={session.agentId}
            agentName={agent?.name}
            modelLabel={session.model}
            enableRichBlocks={enabledOutputPluginIds.has(BUILTIN_RICH_BLOCKS_PLUGIN_ID)}
            payload={selectionExportPayload}
            onExported={msg => syncToast.show(msg, 'success')}
            onClose={() => setSelectionExportPayload(null)}
          />
        </Suspense>
      </SectionErrorBoundary>
    )}
  </div>;
  // 会话数据更新（流式消息、任务轮询）会带着新的 props 渲染本组件。不在这里兜住的话，
  // 长会话会把整条时间线上千个节点全部重新 diff 一遍。弹窗开关已移到 dialog-store，
  // 打开弹窗不再经过 App/SessionPane；这里只兜住父子数据更新。
}, (prev, next) => prev.session === next.session && prev.agent === next.agent && prev.pane === next.pane && prev.paneOpen === next.paneOpen && Boolean(prev.liveTerminalActive) === Boolean(next.liveTerminalActive) && prev.btwEnabled === next.btwEnabled && prev.btwTriggerPrefix === next.btwTriggerPrefix && prev.askUserQuestionXmlEnabled === next.askUserQuestionXmlEnabled && prev.outputPluginItems === next.outputPluginItems && prev.outputPluginsGlobalConfig === next.outputPluginsGlobalConfig && prev.outputPluginRegistry === next.outputPluginRegistry && Boolean(prev.phoneCallbacks?.keyboardOpen) === Boolean(next.phoneCallbacks?.keyboardOpen) && prev.phoneCallbacks?.scrollBottomNonce === next.phoneCallbacks?.scrollBottomNonce);
