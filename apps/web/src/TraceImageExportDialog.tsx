import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type UIEvent
} from 'react';
import { Switch } from 'antd';
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  Image as ImageIcon,
  ListChecks,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  Moon,
  RefreshCw,
  RotateCcw,
  Scan,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Terminal,
  User,
  Wrench,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import type { Agent, Session } from './api';
import { HoverTooltip } from './HoverTooltip';
import { useBi, useLocale } from './i18n';
import { modelBadge, modelBadgeText } from './model-label';
import { sessionLabel } from './session-groups';
import { useResolvedTheme } from './theme';
import type { TimelineTurn } from './timeline';
import { SlidingSegmented } from './ui-controls';
import { useModalFocusTrap } from './useModalFocusTrap';
import { TraceShareCard } from './TraceShareCard';
import { ShareImageWidthControl } from './ShareImageWidthControl';
import {
  clampShareImageWidth,
  detectMarkdownTableWidthHint,
  loadSavedShareImageWidth,
  saveShareImageWidth
} from './share-image-width';
import {
  addSelectionIds,
  assessShareCardExportComplexity,
  buildTraceShareEntries,
  collectSelectableTraceItems,
  computeDefaultSelectionForTurn,
  computeVirtualListRange,
  countSelectedInItems,
  countVisibleMaskedBlocks,
  filterSelectableTraceItems,
  filterTraceSectionsForExport,
  formatTraceImageFilename,
  includeActivitiesForSelectedTurns,
  removeSelectionIds,
  resolveDefaultAnchorTurnId,
  selectOnlyMessageIds,
  toggleMaskedBlockKey,
  toggleSelectionId,
  type SelectableTraceItem,
  type TraceDetailLevel,
  type TraceImageScope,
  type TraceShareCardTheme
} from './trace-image-export-model';
import {
  copyPngBlobToClipboard,
  downloadPngBlob,
  isRasterizeAbortError,
  rasterizeShareCardToBlob
} from './trace-image-rasterize';

import { SectionErrorBoundary } from './error-boundary';
const ImageLightbox = lazy(() => import('./ImageLightbox'));

export const SELECTABLE_LIST_ROW_HEIGHT = 48;
export const SELECTABLE_LIST_VIEWPORT_HEIGHT = 172;
export const SELECTABLE_LIST_OVERSCAN = 4;

export interface TraceImageExportDialogProps {
  session: Session;
  agent?: Agent;
  turns: readonly TimelineTurn[];
  sentPromptByTaskId?: ReadonlyMap<string, string>;
  enableRichBlocks?: boolean;
  initialScope?: TraceImageScope;
  initialAnchorTurnId?: string;
  initialAnchorItemId?: string;
  initialSelectedIds?: readonly string[];
  initialTraceDetail?: TraceDetailLevel;
  initialWidthPx?: number;
  onPickOnTimeline?: (selectedIds: readonly string[]) => void;
  onExported?: (message: string) => void;
  onClose(): void;
}

interface RenderedPreviewState {
  url: string;
  blob: Blob;
  width: number;
  height: number;
  scale: number;
  configToken: object;
}

function SelectableItemIcon({ kind }: { kind: SelectableTraceItem['kind'] }) {
  if (kind === 'user' || kind === 'assistant_reply') return <User size={12} className="shrink-0 text-zinc-500"/>;
  if (kind === 'assistant') return <Bot size={12} className="shrink-0 text-zinc-700"/>;
  if (kind === 'activity' || kind === 'tool') return <Wrench size={12} className="shrink-0 text-zinc-500"/>;
  if (kind === 'terminal') return <Terminal size={12} className="shrink-0 text-zinc-500"/>;
  return <AlertTriangle size={12} className="shrink-0 text-amber-600"/>;
}

const SelectableTraceRow = memo(function SelectableTraceRow({
  item,
  checked,
  index,
  totalCount,
  onToggle
}: {
  item: SelectableTraceItem;
  checked: boolean;
  index: number;
  totalCount: number;
  onToggle: (item: SelectableTraceItem) => void;
}) {
  return (
    <div
      role="listitem"
      aria-posinset={index + 1}
      aria-setsize={totalCount}
      style={{ height: `${SELECTABLE_LIST_ROW_HEIGHT}px` }}
      className="pb-1"
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        data-testid={`share-multi-item-${item.id}`}
        onClick={() => onToggle(item)}
        className={`flex h-[44px] w-full items-start gap-2 rounded-lg px-2 py-1 text-left transition-colors ${
          checked ? 'bg-zinc-100/90 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-50'
        }`}
      >
        <span
          aria-hidden="true"
          className={`mt-0.5 grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[4px] border ${
            checked
              ? 'border-accent bg-accent text-accent-fg'
              : 'border-zinc-300 bg-white text-transparent'
          }`}
        >
          <Check size={9.5} strokeWidth={3}/>
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1 text-[11.5px] font-medium leading-4">
            <SelectableItemIcon kind={item.kind}/>
            <span className="truncate">{item.label}</span>
            <span className="ml-auto shrink-0 text-[10px] tabular-nums text-zinc-400">
              #{item.turnIndex + 1}
            </span>
          </span>
          <span className="mt-0.5 block truncate text-[11px] leading-4 text-zinc-500">
            {item.preview}
          </span>
        </span>
      </button>
    </div>
  );
});

const VirtualSelectableList = memo(function VirtualSelectableList({
  items,
  selectedIds,
  onToggle,
  resetScrollKey,
  ariaLabel
}: {
  items: readonly SelectableTraceItem[];
  selectedIds: ReadonlySet<string>;
  onToggle: (item: SelectableTraceItem) => void;
  resetScrollKey: string;
  ariaLabel: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [viewportHeight, setViewportHeight] = useState(SELECTABLE_LIST_VIEWPORT_HEIGHT);
  const [scrollState, setScrollState] = useState(() => ({ key: resetScrollKey, row: 0 }));
  const effectiveScrollRow = scrollState.key === resetScrollKey ? scrollState.row : 0;

  useEffect(() => {
    setScrollState(prev => (prev.key === resetScrollKey && prev.row === 0 ? prev : { key: resetScrollKey, row: 0 }));
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [resetScrollKey]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const syncHeight = () => {
      const next = Math.round(el.clientHeight);
      if (next > 0) {
        setViewportHeight(prev => (prev === next ? prev : next));
      }
    };
    syncHeight();
    const observer = new ResizeObserver(syncHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const range = useMemo(
    () =>
      computeVirtualListRange({
        totalCount: items.length,
        scrollTop: effectiveScrollRow * SELECTABLE_LIST_ROW_HEIGHT,
        viewportHeight,
        itemHeight: SELECTABLE_LIST_ROW_HEIGHT,
        overscan: SELECTABLE_LIST_OVERSCAN
      }),
    [items.length, effectiveScrollRow, viewportHeight]
  );

  const visibleItems = useMemo(
    () => items.slice(range.startIndex, range.endIndex),
    [items, range.startIndex, range.endIndex]
  );

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const nextRowAnchor = Math.floor(event.currentTarget.scrollTop / SELECTABLE_LIST_ROW_HEIGHT);
    setScrollState(prev => (
      prev.key === resetScrollKey && prev.row === nextRowAnchor
        ? prev
        : { key: resetScrollKey, row: nextRowAnchor }
    ));
  }, [resetScrollKey]);

  return (
    <div
      ref={containerRef}
      role="list"
      aria-label={ariaLabel}
      data-testid="share-multiselect-virtual-list"
      data-total-count={items.length}
      data-rendered-count={visibleItems.length}
      onScroll={handleScroll}
      className="max-h-[172px] overflow-y-auto overscroll-contain pr-0.5"
    >
      <div style={{ height: `${range.totalHeight}px`, position: 'relative' }}>
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            transform: `translate3d(0, ${range.offsetTop}px, 0)`
          }}
        >
          {visibleItems.map((item, offset) => (
            <SelectableTraceRow
              key={item.id}
              item={item}
              checked={selectedIds.has(item.id)}
              index={range.startIndex + offset}
              totalCount={items.length}
              onToggle={onToggle}
            />
          ))}
        </div>
      </div>
    </div>
  );
});

export function TraceImageExportDialog({
  session,
  agent,
  turns,
  sentPromptByTaskId,
  enableRichBlocks = true,
  initialScope = 'with_prompt',
  initialAnchorTurnId,
  initialAnchorItemId,
  initialSelectedIds,
  initialTraceDetail,
  initialWidthPx,
  onPickOnTimeline,
  onExported,
  onClose
}: TraceImageExportDialogProps) {
  const L = useBi();
  const locale = useLocale();
  const appResolvedTheme = useResolvedTheme();

  const panelRef = useRef<HTMLDivElement>(null);
  const copyBtnRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const renderGenerationRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const title = sessionLabel(session, agent?.name);
  const assistantLabel = agent?.name?.trim() || session.agentId || 'Agent';
  const modelLabel = modelBadgeText(modelBadge(session.model, session.reasoningEffort));

  const selectableItems = useMemo(
    () => collectSelectableTraceItems(turns, { sentPromptByTaskId, assistantLabel, locale }),
    [turns, sentPromptByTaskId, assistantLabel, locale]
  );

  const anchorTurnId = useMemo(
    () => resolveDefaultAnchorTurnId(turns, initialAnchorTurnId),
    [turns, initialAnchorTurnId]
  );

  const hasAnyActivity = useMemo(
    () => selectableItems.some(item => item.kind === 'activity'),
    [selectableItems]
  );

  const initialSelectionSet = useMemo(() => {
    if (initialSelectedIds && initialSelectedIds.length > 0) {
      return new Set(initialSelectedIds);
    }
    const defaults = computeDefaultSelectionForTurn(
      turns,
      anchorTurnId,
      initialScope === 'reply_only' ? 'reply_only' : 'with_prompt',
      false
    );
    if (defaults.length > 0) return new Set(defaults);
    return selectOnlyMessageIds(selectableItems.slice(-4));
  }, [initialSelectedIds, turns, anchorTurnId, initialScope, selectableItems]);

  const initialSelectedHasActivity = useMemo(
    () => selectableItems.some(item => item.kind === 'activity' && initialSelectionSet.has(item.id)),
    [selectableItems, initialSelectionSet]
  );

  const [scope, setScope] = useState<TraceImageScope>(initialScope);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => initialSelectionSet);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [traceDetail, setTraceDetail] = useState<TraceDetailLevel>(
    initialTraceDetail ?? (initialSelectedHasActivity ? 'compact' : 'messages_only')
  );
  const [showTopicEyebrow, setShowTopicEyebrow] = useState(true);
  const [hideSenderAndTime, setHideSenderAndTime] = useState(false);
  const [autoRedact, setAutoRedact] = useState(true);
  const [cardTheme, setCardTheme] = useState<TraceShareCardTheme>(appResolvedTheme);
  const [cardWidthPx, setCardWidthPx] = useState<number>(() =>
    typeof initialWidthPx === 'number'
      ? clampShareImageWidth(initialWidthPx)
      : loadSavedShareImageWidth()
  );
  const [showFooterAndQr, setShowFooterAndQr] = useState(true);
  const [maskedBlockKeys, setMaskedBlockKeys] = useState<Set<string>>(() => new Set());

  const [viewMode, setViewMode] = useState<'edit' | 'rendered'>('edit');
  const [renderedPreview, setRenderedPreview] = useState<RenderedPreviewState | null>(null);
  const [renderingPreview, setRenderingPreview] = useState(false);
  const [renderedZoom, setRenderedZoom] = useState<'fit' | number>('fit');
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [measuredCardHeight, setMeasuredCardHeight] = useState<number | undefined>(undefined);

  const [downloading, setDownloading] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copiedJustNow, setCopiedJustNow] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string>();

  const busy = downloading || copying;
  const hasSearchQuery = searchQuery.trim().length > 0;

  useModalFocusTrap({
    panel: panelRef,
    initial: copyBtnRef,
    dismissible: !busy && !lightboxOpen && !(searchFocused && searchQuery.length > 0),
    onDismiss: onClose
  });

  // 释放 ObjectURL 与在途光栅化任务，避免反复渲染或关闭弹窗造成竞态与内存泄漏
  const renderedUrlRef = useRef<string | null>(null);
  const replaceRenderedPreview = useCallback((next: RenderedPreviewState | null) => {
    if (renderedUrlRef.current && renderedUrlRef.current !== next?.url) {
      URL.revokeObjectURL(renderedUrlRef.current);
    }
    renderedUrlRef.current = next?.url ?? null;
    setRenderedPreview(next);
  }, []);

  const cancelPendingPreviewRender = useCallback(() => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    renderGenerationRef.current += 1;
    setRenderingPreview(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
      if (renderedUrlRef.current) {
        URL.revokeObjectURL(renderedUrlRef.current);
        renderedUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!copiedJustNow) return;
    const timer = window.setTimeout(() => setCopiedJustNow(false), 2_000);
    return () => window.clearTimeout(timer);
  }, [copiedJustNow]);

  const filteredSelectableItems = useMemo(
    () => (hasSearchQuery ? filterSelectableTraceItems(selectableItems, searchQuery) : selectableItems),
    [selectableItems, searchQuery, hasSearchQuery]
  );

  const matchedSelectedCount = useMemo(
    () => (hasSearchQuery ? countSelectedInItems(filteredSelectableItems, selectedIds) : selectedIds.size),
    [hasSearchQuery, filteredSelectableItems, selectedIds]
  );

  const filteredSections = useMemo(
    () =>
      filterTraceSectionsForExport({
        turns,
        scope,
        anchorTurnId,
        anchorItemId: initialAnchorItemId,
        selectedIds,
        traceDetail
      }),
    [turns, scope, anchorTurnId, initialAnchorItemId, selectedIds, traceDetail]
  );

  const { entries, autoRedactionCount } = useMemo(
    () =>
      buildTraceShareEntries({
        sections: filteredSections,
        assistantLabel,
        autoRedact,
        traceDetail,
        locale
      }),
    [filteredSections, assistantLabel, autoRedact, traceDetail, locale]
  );

  // 高频勾选或全选大选区时延迟提交右侧预览卡片，确保左侧勾选框交互始终跟手不掉帧
  const deferredCardEntries = useDeferredValue(entries);
  const isCardSyncing = deferredCardEntries !== entries;

  const tableWidthHint = useMemo(() => {
    const markdowns: (string | undefined)[] = [];
    for (const entry of entries) {
      if (entry.markdown) markdowns.push(entry.markdown);
      if (entry.activity) {
        for (const step of entry.activity.steps) {
          if (step.bodyMarkdown) markdowns.push(step.bodyMarkdown);
        }
      }
    }
    return detectMarkdownTableWidthHint(markdowns);
  }, [entries]);

  const handleCardWidthChange = useCallback((nextWidthPx: number) => {
    const clamped = clampShareImageWidth(nextWidthPx);
    setCardWidthPx(clamped);
    saveShareImageWidth(clamped);
    setFeedbackError(undefined);
  }, []);

  useEffect(() => {
    if (entries.length === 0) {
      setMeasuredCardHeight(undefined);
      return;
    }
    const node = cardRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const syncHeight = () => {
      const raw = Math.ceil(Math.max(node.getBoundingClientRect().height, node.scrollHeight));
      if (raw <= 0) return;
      // 按 64px 量化，避免微小高度抖动引发多余重渲染
      const bucketed = Math.ceil(raw / 64) * 64;
      setMeasuredCardHeight(prev => (prev === bucketed ? prev : bucketed));
    };
    syncHeight();
    const observer = new ResizeObserver(syncHeight);
    observer.observe(node);
    return () => observer.disconnect();
  }, [entries.length, cardWidthPx]);

  const complexity = useMemo(
    () => assessShareCardExportComplexity(entries, measuredCardHeight, cardWidthPx),
    [entries, measuredCardHeight, cardWidthPx]
  );

  const renderConfigToken = useMemo(
    () => ({}),
    [
      entries,
      cardTheme,
      cardWidthPx,
      showTopicEyebrow,
      hideSenderAndTime,
      showFooterAndQr,
      maskedBlockKeys,
      locale
    ]
  );

  const isRenderedPreviewFresh = Boolean(renderedPreview && renderedPreview.configToken === renderConfigToken);
  const isRenderedPreviewStale = Boolean(renderedPreview && renderedPreview.configToken !== renderConfigToken);

  const activeEntryIds = useMemo(() => new Set(entries.map(entry => entry.id)), [entries]);
  const visibleMaskedCount = useMemo(
    () => countVisibleMaskedBlocks(maskedBlockKeys, activeEntryIds),
    [maskedBlockKeys, activeEntryIds]
  );

  const handleToggleMaskBlock = useCallback((blockKey: string) => {
    setMaskedBlockKeys(prev => toggleMaskedBlockKey(prev, blockKey));
    setFeedbackError(undefined);
  }, []);

  const handleResetManualMasks = useCallback(() => {
    setMaskedBlockKeys(new Set());
  }, []);

  const handleScopeChange = (nextScope: TraceImageScope) => {
    setScope(nextScope);
    setFeedbackError(undefined);
    if (nextScope === 'multiple' && selectedIds.size === 0) {
      const defaults = computeDefaultSelectionForTurn(turns, anchorTurnId, 'with_prompt', traceDetail !== 'messages_only');
      setSelectedIds(new Set(defaults.length > 0 ? defaults : selectableItems.slice(-2).map(item => item.id)));
    }
  };

  const handleTraceDetailChange = (nextDetail: TraceDetailLevel) => {
    setTraceDetail(nextDetail);
    setFeedbackError(undefined);
    if (scope === 'multiple' && nextDetail !== 'messages_only') {
      setSelectedIds(prev => includeActivitiesForSelectedTurns(selectableItems, prev));
    }
  };

  const activeScopeHasActivity = useMemo(() => {
    if (!hasAnyActivity || scope === 'reply_only') return false;
    if (scope === 'with_prompt') {
      return selectableItems.some(item => item.kind === 'activity' && item.turnId === anchorTurnId);
    }
    const selectedTurnIds = new Set(selectableItems.filter(item => selectedIds.has(item.id)).map(item => item.turnId));
    return selectableItems.some(item => item.kind === 'activity' && (selectedIds.has(item.id) || selectedTurnIds.has(item.turnId)));
  }, [hasAnyActivity, scope, selectableItems, anchorTurnId, selectedIds]);

  const traceDetailRef = useRef(traceDetail);
  traceDetailRef.current = traceDetail;

  const handleToggleSelectableItem = useCallback((item: SelectableTraceItem) => {
    setSelectedIds(prev => {
      const next = toggleSelectionId(prev, item.id);
      if (item.kind === 'activity' && next.has(item.id) && traceDetailRef.current === 'messages_only') {
        setTraceDetail('compact');
      }
      return next;
    });
  }, []);

  const handleSelectMatchedItems = useCallback(() => {
    if (filteredSelectableItems.length === 0) return;
    setSelectedIds(prev => addSelectionIds(prev, filteredSelectableItems.map(item => item.id)));
    if (
      traceDetailRef.current === 'messages_only'
      && filteredSelectableItems.some(item => item.kind === 'activity')
    ) {
      setTraceDetail('compact');
    }
  }, [filteredSelectableItems]);

  const handleDeselectMatchedItems = useCallback(() => {
    if (filteredSelectableItems.length === 0) return;
    setSelectedIds(prev => removeSelectionIds(prev, filteredSelectableItems.map(item => item.id)));
  }, [filteredSelectableItems]);

  const renderCardBlob = useCallback(async (options: { scale: number; signal?: AbortSignal }) => {
    const node = cardRef.current;
    if (!node) throw new Error(L('预览卡片尚未就绪，请稍后再试', 'Preview card is not ready yet.'));
    const backgroundColor = cardTheme === 'dark' ? '#121316' : '#f3f4f7';
    return rasterizeShareCardToBlob(node, {
      scale: options.scale,
      backgroundColor,
      signal: options.signal,
      yieldToMain: true
    });
  }, [cardTheme, L]);

  const generateRenderedPreview = useCallback(async (
    targetScale: number = complexity.recommendedPreviewScale,
    token: object = renderConfigToken
  ) => {
    if (entries.length === 0) {
      cancelPendingPreviewRender();
      replaceRenderedPreview(null);
      return;
    }
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const gen = ++renderGenerationRef.current;
    setRenderingPreview(true);
    setFeedbackError(undefined);
    try {
      // 等待 React 提交完当前配置变化（如 Mermaid / 暗色切换 / 打码替换）后再捕获
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (controller.signal.aborted || gen !== renderGenerationRef.current || !mountedRef.current) return;
      const result = await renderCardBlob({ scale: targetScale, signal: controller.signal });
      if (controller.signal.aborted || gen !== renderGenerationRef.current || !mountedRef.current) return;
      const url = URL.createObjectURL(result.blob);
      replaceRenderedPreview({
        url,
        blob: result.blob,
        width: result.width,
        height: result.height,
        scale: result.scale,
        configToken: token
      });
    } catch (err) {
      if (isRasterizeAbortError(err) || gen !== renderGenerationRef.current || !mountedRef.current) return;
      setFeedbackError(
        err instanceof Error
          ? err.message
          : L('渲染图片失败，请重试', 'Failed to render image preview. Please try again.')
      );
    } finally {
      if (gen === renderGenerationRef.current && mountedRef.current) {
        if (previewAbortRef.current === controller) previewAbortRef.current = null;
        setRenderingPreview(false);
      }
    }
  }, [
    entries.length,
    complexity.recommendedPreviewScale,
    renderConfigToken,
    cancelPendingPreviewRender,
    renderCardBlob,
    replaceRenderedPreview,
    L
  ]);

  // 编辑态绝不触发光栅化；切回编辑态或内容变化导致旧预览失效时立即取消在途任务并释放旧图内存
  useEffect(() => {
    if (viewMode !== 'edit') return;
    cancelPendingPreviewRender();
    if (renderedPreview && renderedPreview.configToken !== renderConfigToken) {
      replaceRenderedPreview(null);
    }
  }, [viewMode, renderedPreview, renderConfigToken, cancelPendingPreviewRender, replaceRenderedPreview]);

  // 成品预览态按体量分层调度：
  // - 首次进入（无预览图）时自动按推荐倍率生成一次（常规 @2x，大选区 @1x 快速预览）；
  // - 预览态下修改配置时：常规选区 220ms 防抖自动刷新，大选区不反复自动光栅化，改为提示用户按需点击刷新或直接导出 @2x。
  useEffect(() => {
    if (viewMode !== 'rendered') return;
    if (entries.length === 0) {
      cancelPendingPreviewRender();
      replaceRenderedPreview(null);
      return;
    }
    if (isCardSyncing) return;
    if (renderedPreview && renderedPreview.configToken === renderConfigToken) return;
    if (renderedPreview && !complexity.autoRefreshPreview) return;

    const delay = renderedPreview ? 220 : 60;
    const timer = window.setTimeout(() => {
      void generateRenderedPreview(complexity.recommendedPreviewScale, renderConfigToken);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [
    viewMode,
    entries.length,
    isCardSyncing,
    renderedPreview,
    renderConfigToken,
    complexity.autoRefreshPreview,
    complexity.recommendedPreviewScale,
    cancelPendingPreviewRender,
    replaceRenderedPreview,
    generateRenderedPreview
  ]);

  const handleToggleViewMode = () => {
    if (viewMode === 'edit') {
      setRenderedZoom('fit');
      setViewMode('rendered');
    } else {
      cancelPendingPreviewRender();
      setViewMode('edit');
    }
  };

  const resolveExportBlob = useCallback(async () => {
    const canReusePreview = Boolean(
      isRenderedPreviewFresh
      && !renderingPreview
      && renderedPreview
      && renderedPreview.scale >= complexity.recommendedExportScale
    );
    if (canReusePreview && renderedPreview) {
      return renderedPreview;
    }
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    try {
      return await renderCardBlob({
        scale: complexity.recommendedExportScale,
        signal: controller.signal
      });
    } finally {
      if (exportAbortRef.current === controller) exportAbortRef.current = null;
    }
  }, [
    isRenderedPreviewFresh,
    renderingPreview,
    renderedPreview,
    complexity.recommendedExportScale,
    renderCardBlob
  ]);

  const handleDownloadPng = async () => {
    if (busy || entries.length === 0 || isCardSyncing) return;
    setDownloading(true);
    setFeedbackError(undefined);
    try {
      const result = await resolveExportBlob();
      if (!mountedRef.current) return;
      const filename = formatTraceImageFilename(title || session.id);
      downloadPngBlob(result.blob, filename);
      onExported?.(L(`已导出图片：${filename}`, `Image saved: ${filename}`));
    } catch (err) {
      if (isRasterizeAbortError(err) || !mountedRef.current) return;
      setFeedbackError(
        err instanceof Error
          ? err.message
          : L('导出 PNG 失败，请稍后重试', 'Failed to download PNG. Please try again.')
      );
    } finally {
      if (mountedRef.current) setDownloading(false);
    }
  };

  const handleCopyImage = async () => {
    if (busy || entries.length === 0 || isCardSyncing) return;
    setCopying(true);
    setFeedbackError(undefined);
    try {
      const result = await resolveExportBlob();
      if (!mountedRef.current) return;
      const copyRes = await copyPngBlobToClipboard(result.blob);
      if (!mountedRef.current) return;
      if (copyRes.ok) {
        setCopiedJustNow(true);
        onExported?.(L('已复制图片到剪贴板', 'Copied image to clipboard'));
      } else if (copyRes.reason === 'unsupported') {
        setFeedbackError(
          L(
            '当前浏览器上下文不支持直接复制图片（如非 HTTPS 局域网地址），请点击「下载 PNG」保存。',
            'Clipboard image copy is unavailable in this browser context. Please use "Download PNG" instead.'
          )
        );
      } else {
        setFeedbackError(
          L(
            '写入系统剪贴板失败（可能未授予剪贴板权限），请改用「下载 PNG」保存。',
            'Failed to write image to clipboard (permission may be blocked). Please use "Download PNG" instead.'
          )
        );
      }
    } catch (err) {
      if (isRasterizeAbortError(err) || !mountedRef.current) return;
      setFeedbackError(
        err instanceof Error
          ? err.message
          : L('生成图片失败，请稍后重试', 'Failed to generate image. Please try again.')
      );
    } finally {
      if (mountedRef.current) setCopying(false);
    }
  };

  const zoomPercent = renderedZoom === 'fit' ? L('适应', 'Fit') : `${Math.round(renderedZoom * 100)}%`;

  const stepZoom = (delta: number) => {
    setRenderedZoom(prev => {
      const base = prev === 'fit' ? 1 : prev;
      const next = Math.min(2, Math.max(0.5, Math.round((base + delta) * 100) / 100));
      return next;
    });
  };

  return (
    <div
      className="ui-overlay fixed inset-0 z-50 grid place-items-center bg-scrim/40 p-2 sm:p-4"
      onMouseDown={event => {
        if (!busy && !lightboxOpen && event.currentTarget === event.target) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="trace-image-export-title"
        data-testid="trace-image-export-dialog"
        className="ui-dialog flex h-[min(92dvh,880px)] w-full max-w-[min(96vw,1360px)] flex-col overflow-hidden rounded-[18px] border border-zinc-200 bg-white shadow-[0_28px_88px_rgba(24,24,27,.26)] outline-none"
      >
        {/* Top Modal Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-200/80 px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <h2
              id="trace-image-export-title"
              className="truncate text-[15px] font-semibold tracking-[-.015em] text-zinc-900"
            >
              {L('导出对话图片', 'Export as Image')}
            </h2>
            <HoverTooltip content={L('切换图片浅色 / 暗色主题', 'Switch light / dark card theme')}>
              <button
                type="button"
                data-testid="share-header-theme-badge"
                onClick={() => setCardTheme(prev => (prev === 'dark' ? 'light' : 'dark'))}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-0.5 text-[11.5px] font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900"
              >
                {cardTheme === 'dark' ? <Moon size={11.5}/> : <Sun size={11.5}/>}
                <span>{cardTheme === 'dark' ? L('暗色', 'Dark') : L('浅色', 'Light')}</span>
              </button>
            </HoverTooltip>
            <span className="hidden min-w-0 truncate text-[12px] text-zinc-400 sm:inline">
              · {title}
            </span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label={L('关闭弹窗', 'Close dialog')}
            data-testid="share-dialog-close-btn"
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40"
          >
            <X size={15}/>
          </button>
        </div>

        {/* Two-Column Studio Workspace */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
          {/* Left Control Sidebar */}
          <aside
            data-testid="share-studio-sidebar"
            className="flex max-h-[38dvh] w-full shrink-0 flex-col gap-4 overflow-y-auto border-b border-zinc-200/80 bg-zinc-50/45 px-4 py-4 lg:max-h-none lg:w-[312px] lg:border-b-0 lg:border-r sm:px-5"
          >
            {/* 1. Export Content */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-[.06em] text-zinc-400">
                  {L('导出内容', 'Content')}
                </span>
                <span className="text-[11px] tabular-nums text-zinc-400">
                  {L(`${entries.length} 项`, `${entries.length} ${entries.length === 1 ? 'item' : 'items'}`)}
                </span>
              </div>

              <SlidingSegmented<TraceImageScope>
                ariaLabel={L('导出内容范围', 'Content scope')}
                value={scope}
                onChange={handleScopeChange}
                size="sm"
                className="w-full"
                itemClassName="px-1.5 text-[11.5px]"
                options={[
                  {
                    value: 'multiple',
                    ariaLabel: L('自选内容', 'Custom selection'),
                    label: <span data-testid="share-scope-multiple">{L('自选内容', 'Custom')}</span>
                  },
                  {
                    value: 'with_prompt',
                    ariaLabel: L('完整问答（含提问与回复）', 'Full turn (prompt & reply)'),
                    label: <span data-testid="share-scope-with_prompt">{L('完整问答', 'Full Turn')}</span>
                  },
                  {
                    value: 'reply_only',
                    ariaLabel: L('仅助手回复', 'Assistant reply only'),
                    label: <span data-testid="share-scope-reply_only">{L('助手回复', 'Assistant')}</span>
                  }
                ]}
              />

              {/* Multi-select inline checklist + search filter + virtual scrolling */}
              {scope === 'multiple' && (
                <div
                  data-testid="share-multiselect-panel"
                  className="space-y-2 rounded-xl border border-zinc-200/90 bg-white p-2.5"
                >
                  {/* Search input bar */}
                  <div
                    role="search"
                    aria-label={L('搜索自选消息', 'Search selectable items')}
                    className="flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50/75 px-2 py-1 transition-colors focus-within:border-zinc-400 focus-within:bg-white"
                  >
                    <Search size={12.5} aria-hidden="true" className="shrink-0 text-zinc-400"/>
                    <input
                      ref={searchInputRef}
                      type="text"
                      value={searchQuery}
                      onFocus={() => setSearchFocused(true)}
                      onBlur={() => setSearchFocused(false)}
                      onChange={event => setSearchQuery(event.target.value)}
                      onKeyDown={event => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === 'Escape' && searchQuery.length > 0) {
                          event.preventDefault();
                          event.stopPropagation();
                          event.nativeEvent.stopPropagation();
                          setSearchQuery('');
                        }
                      }}
                      placeholder={L('搜索正文、工具或 #轮次（如 #3）…', 'Search text, tools, or #turn (e.g. #3)…')}
                      aria-label={L('搜索消息、工具或轮次号', 'Search messages, tools, or turn number')}
                      data-testid="share-multi-search-input"
                      autoComplete="off"
                      spellCheck={false}
                      className="min-w-0 flex-1 bg-transparent text-[11.5px] leading-4 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
                    />
                    {hasSearchQuery && (
                      <span
                        role="status"
                        aria-live="polite"
                        data-testid="share-multi-search-count"
                        className={`shrink-0 whitespace-nowrap text-[10.5px] font-medium tabular-nums ${
                          filteredSelectableItems.length > 0 ? 'text-zinc-500' : 'text-amber-700'
                        }`}
                      >
                        {filteredSelectableItems.length > 0
                          ? `${filteredSelectableItems.length} / ${selectableItems.length}`
                          : L('0 匹配', '0 matches')}
                      </span>
                    )}
                    {searchQuery.length > 0 && (
                      <HoverTooltip content={L('清空搜索', 'Clear search')}>
                        <button
                          type="button"
                          data-testid="share-multi-search-clear"
                          aria-label={L('清空搜索', 'Clear search')}
                          onClick={() => {
                            setSearchQuery('');
                            searchInputRef.current?.focus();
                          }}
                          className="grid h-4 w-4 shrink-0 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-200/70 hover:text-zinc-700"
                        >
                          <X size={11}/>
                        </button>
                      </HoverTooltip>
                    )}
                  </div>

                  {/* Match-scoped batch actions when search query is active */}
                  {hasSearchQuery && (
                    <div
                      data-testid="share-multi-match-actions"
                      className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-zinc-200/80 bg-zinc-50/75 px-2 py-1 text-[11px]"
                    >
                      <span className="tabular-nums text-zinc-600">
                        {L(
                          `匹配 ${filteredSelectableItems.length} 项（已选 ${matchedSelectedCount}）`,
                          `${filteredSelectableItems.length} matched (${matchedSelectedCount} selected)`
                        )}
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          data-testid="share-multi-select-matched"
                          disabled={filteredSelectableItems.length === 0 || matchedSelectedCount === filteredSelectableItems.length}
                          onClick={handleSelectMatchedItems}
                          className="font-medium text-zinc-700 transition-colors hover:text-zinc-950 hover:underline disabled:cursor-not-allowed disabled:opacity-40 disabled:no-underline"
                        >
                          {L('勾选匹配项', 'Select matches')}
                        </button>
                        <button
                          type="button"
                          data-testid="share-multi-deselect-matched"
                          disabled={matchedSelectedCount === 0}
                          onClick={handleDeselectMatchedItems}
                          className="text-zinc-500 transition-colors hover:text-zinc-900 hover:underline disabled:cursor-not-allowed disabled:opacity-40 disabled:no-underline"
                        >
                          {L('取消匹配项', 'Deselect matches')}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                    <span data-testid="share-multi-selected-summary" className="font-medium text-zinc-700 tabular-nums">
                      {L(`已选 ${selectedIds.size} / ${selectableItems.length}`, `${selectedIds.size} / ${selectableItems.length} selected`)}
                    </span>
                    <div className="flex items-center gap-2 text-zinc-500">
                      <button
                        type="button"
                        data-testid="share-multi-select-all"
                        onClick={() => setSelectedIds(new Set(selectableItems.map(item => item.id)))}
                        className="hover:text-zinc-900 hover:underline"
                      >
                        {L('全选', 'All')}
                      </button>
                      <button
                        type="button"
                        data-testid="share-multi-select-messages"
                        onClick={() => setSelectedIds(selectOnlyMessageIds(selectableItems))}
                        className="hover:text-zinc-900 hover:underline"
                      >
                        {L('仅对话', 'Messages')}
                      </button>
                      <button
                        type="button"
                        data-testid="share-multi-select-clear"
                        onClick={() => setSelectedIds(new Set())}
                        className="hover:text-zinc-900 hover:underline"
                      >
                        {L('清空', 'Clear')}
                      </button>
                    </div>
                  </div>

                  {hasSearchQuery && filteredSelectableItems.length === 0 ? (
                    <div
                      data-testid="share-multi-search-empty"
                      className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-zinc-200 px-3 py-5 text-center text-[11.5px] text-zinc-500"
                    >
                      <span>{L('未找到匹配的消息或工具', 'No matching messages or tools')}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery('');
                          searchInputRef.current?.focus();
                        }}
                        className="text-[11px] font-medium text-zinc-700 hover:text-zinc-950 hover:underline"
                      >
                        {L('清空搜索词', 'Clear search')}
                      </button>
                    </div>
                  ) : (
                    <VirtualSelectableList
                      items={filteredSelectableItems}
                      selectedIds={selectedIds}
                      onToggle={handleToggleSelectableItem}
                      resetScrollKey={searchQuery.trim().toLowerCase()}
                      ariaLabel={L('可选对话与过程列表', 'Selectable messages and traces')}
                    />
                  )}

                  {onPickOnTimeline && (
                    <button
                      type="button"
                      data-testid="share-pick-on-timeline-btn"
                      onClick={() => onPickOnTimeline([...selectedIds])}
                      className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11.5px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900"
                    >
                      <ListChecks size={13}/>
                      <span>{L('返回对话重新勾选', 'Reselect in Conversation')}</span>
                    </button>
                  )}
                </div>
              )}

              {/* Trace Detail Level */}
              {activeScopeHasActivity && (
                <div className="space-y-1.5 pt-0.5">
                  <div className="flex items-center justify-between gap-2 text-[12px]">
                    <span className="font-medium text-zinc-700">{L('执行过程', 'Execution Trace')}</span>
                  </div>
                  <SlidingSegmented<TraceDetailLevel>
                    ariaLabel={L('执行过程展示级别', 'Trace detail level')}
                    value={traceDetail}
                    onChange={handleTraceDetailChange}
                    size="xs"
                    className="w-full"
                    options={[
                      {
                        value: 'messages_only',
                        label: <span data-testid="share-detail-messages_only">{L('隐藏过程', 'Hide')}</span>
                      },
                      {
                        value: 'compact',
                        label: <span data-testid="share-detail-compact">{L('摘要', 'Summary')}</span>
                      },
                      {
                        value: 'expanded',
                        label: <span data-testid="share-detail-expanded">{L('详细', 'Detailed')}</span>
                      }
                    ]}
                  />
                </div>
              )}

              {/* Topic Header Toggle */}
              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-zinc-800">
                    {L('显示顶部标题栏', 'Show Header')}
                  </div>
                  <div className="text-[11px] leading-4 text-zinc-500">
                    {L('展示会话标题、时间与内容条数', 'Session title, time & item count')}
                  </div>
                </div>
                <Switch
                  className="shrink-0"
                  size="small"
                  checked={showTopicEyebrow}
                  aria-label={L('显示顶部标题栏', 'Show Header')}
                  data-testid="share-toggle-eyebrow"
                  onChange={setShowTopicEyebrow}
                />
              </div>
            </section>

            <div className="border-t border-zinc-200/75"/>

            {/* 2. Privacy & Redaction */}
            <section className="space-y-3">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[.06em] text-zinc-400">
                <ShieldCheck size={12.5} className="text-emerald-600"/>
                <span>{L('隐私保护', 'Privacy')}</span>
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-zinc-800">
                    {L('隐藏身份与时间', 'Hide Sender & Time')}
                  </div>
                  <div className="text-[11px] leading-4 text-zinc-500">
                    {L('匿名化角色名称并移除时间戳', 'Use generic roles and remove timestamps')}
                  </div>
                </div>
                <Switch
                  className="shrink-0"
                  size="small"
                  checked={hideSenderAndTime}
                  aria-label={L('隐藏身份与时间', 'Hide Sender & Time')}
                  data-testid="share-toggle-anonymize"
                  onChange={setHideSenderAndTime}
                />
              </div>

              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[12.5px] font-medium text-zinc-800">
                      {L('敏感信息自动脱敏', 'Auto-Redact Secrets & Paths')}
                    </span>
                    {autoRedact && autoRedactionCount > 0 && (
                      <span
                        data-testid="share-autoredact-count-badge"
                        className="rounded-full bg-emerald-50 px-1.5 py-px text-[10.5px] font-medium tabular-nums text-emerald-700"
                      >
                        {L(`已脱敏 ${autoRedactionCount} 处`, `${autoRedactionCount} redacted`)}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-4 text-zinc-500">
                    {L(
                      '自动遮蔽本地路径、密钥 Token、请求头、IP 与认证凭证',
                      'Masks local paths, API keys/tokens, headers, IPs & credentials'
                    )}
                  </div>
                </div>
                <div className="pt-0.5">
                  <Switch
                    className="shrink-0"
                    size="small"
                    checked={autoRedact}
                    aria-label={L('敏感信息自动脱敏', 'Auto-Redact Secrets & Paths')}
                    data-testid="share-toggle-autoredact"
                    onChange={setAutoRedact}
                  />
                </div>
              </div>

              {/* Manual Click-to-Mask Status Box */}
              <div
                data-testid="share-manual-mask-panel"
                className={`rounded-xl border px-3 py-2.5 text-[11.5px] leading-4 transition-colors ${
                  visibleMaskedCount > 0
                    ? 'border-amber-200/90 bg-amber-50/75 text-amber-900'
                    : 'border-zinc-200/90 bg-white text-zinc-500'
                }`}
              >
                {visibleMaskedCount > 0 ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
                      <EyeOff size={13} className="shrink-0 text-amber-600"/>
                      <span className="truncate tabular-nums" data-testid="share-manual-mask-count">
                        {L(
                          `已局部遮蔽 ${visibleMaskedCount} 处内容`,
                          `${visibleMaskedCount} ${visibleMaskedCount === 1 ? 'block' : 'blocks'} redacted`
                        )}
                      </span>
                    </span>
                    <button
                      type="button"
                      data-testid="share-manual-mask-reset"
                      onClick={handleResetManualMasks}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-200 bg-white px-2 py-0.5 text-[11px] font-medium text-amber-900 transition-colors hover:bg-amber-100/70"
                    >
                      <RotateCcw size={10.5}/>
                      <span>{L('恢复', 'Reset')}</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex items-start gap-2">
                    <EyeOff size={13} className="mt-0.5 shrink-0 text-zinc-400"/>
                    <span>
                      {L(
                        '点击右侧任意段落、代码或步骤即可局部遮蔽。',
                        'Click any paragraph, code block, or step on the right to redact it.'
                      )}
                    </span>
                  </div>
                )}
              </div>
            </section>

            <div className="border-t border-zinc-200/75"/>

            {/* 3. Appearance & Branding Footer */}
            <section className="space-y-3">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[.06em] text-zinc-400">
                <SlidersHorizontal size={12}/>
                <span>{L('样式与署名', 'Appearance')}</span>
              </div>

              <div className="space-y-1.5">
                <div className="text-[12.5px] font-medium text-zinc-800">{L('图片主题', 'Theme')}</div>
                <SlidingSegmented<TraceShareCardTheme>
                  ariaLabel={L('图片主题', 'Theme')}
                  value={cardTheme}
                  onChange={setCardTheme}
                  size="sm"
                  className="w-full"
                  options={[
                    {
                      value: 'light',
                      ariaLabel: L('浅色主题', 'Light theme'),
                      label: (
                        <span data-testid="share-theme-light" className="inline-flex items-center gap-1.5">
                          <Sun size={12.5}/>
                          <span>{L('浅色', 'Light')}</span>
                        </span>
                      )
                    },
                    {
                      value: 'dark',
                      ariaLabel: L('暗色主题', 'Dark theme'),
                      label: (
                        <span data-testid="share-theme-dark" className="inline-flex items-center gap-1.5">
                          <Moon size={12.5}/>
                          <span>{L('暗色', 'Dark')}</span>
                        </span>
                      )
                    }
                  ]}
                />
              </div>

              <ShareImageWidthControl
                widthPx={cardWidthPx}
                onChangeWidthPx={handleCardWidthChange}
                tableHint={tableWidthHint}
                layout="sidebar"
                testIdPrefix="share-width"
              />

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-zinc-800">
                    {L('显示来源页脚与二维码', 'Show Footer & QR Code')}
                  </div>
                  <div className="text-[11px] leading-4 text-zinc-500">
                    {L('底部附带 AgentDock 标识与项目二维码', 'Include AgentDock branding and repo QR')}
                  </div>
                </div>
                <Switch
                  className="shrink-0"
                  size="small"
                  checked={showFooterAndQr}
                  aria-label={L('显示来源页脚与二维码', 'Show Footer & QR Code')}
                  data-testid="share-toggle-footer"
                  onChange={setShowFooterAndQr}
                />
              </div>
            </section>
          </aside>

          {/* Right Live Preview / Rendered Inspection Stage */}
          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-zinc-100/75">
            {/* Stage Top Bar */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200/70 bg-white/80 px-4 py-2 text-[11.5px] text-zinc-500 backdrop-blur-sm">
              {viewMode === 'edit' ? (
                <>
                  <span data-testid="share-preview-hint" className="inline-flex items-center gap-1.5">
                    <EyeOff size={12.5} className="shrink-0 text-zinc-400"/>
                    <span>
                      {L(
                        '点击预览中的任意内容块即可遮蔽或恢复',
                        'Click any block in the preview to redact or restore it'
                      )}
                    </span>
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {isCardSyncing && (
                      <span className="inline-flex items-center gap-1 text-[10.5px] text-zinc-400">
                        <LoaderCircle size={11} className="animate-spin"/>
                        <span>{L('更新中…', 'Updating…')}</span>
                      </span>
                    )}
                    <span
                      data-testid="share-export-spec-badge"
                      className="shrink-0 rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[10.5px] text-zinc-500"
                    >
                      {complexity.isUltraTall
                        ? `${cardWidthPx}px · @${complexity.recommendedExportScale}x PNG`
                        : complexity.isLargeSelection
                          ? L(`${cardWidthPx}px · @1x 预览 / @2x PNG`, `${cardWidthPx}px · @1x preview / @2x PNG`)
                          : `${cardWidthPx}px · @2x PNG`}
                    </span>
                  </div>
                </>
              ) : (
                <>
                  <span className="inline-flex flex-wrap items-center gap-1.5 font-medium text-zinc-700">
                    <ImageIcon size={12.5} className="shrink-0 text-zinc-500"/>
                    <span>{L('成品预览', 'Image Preview')}</span>
                    {renderedPreview && (
                      <span
                        data-testid="share-rendered-dimensions"
                        className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[10.5px] font-normal text-zinc-500"
                      >
                        {renderedPreview.width} × {renderedPreview.height} · @{renderedPreview.scale}x
                      </span>
                    )}
                    {renderedPreview && renderedPreview.scale < complexity.recommendedExportScale && (
                      <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10.5px] font-normal text-zinc-500">
                        {L(
                          `导出 @${complexity.recommendedExportScale}x`,
                          `Exports @${complexity.recommendedExportScale}x`
                        )}
                      </span>
                    )}
                  </span>

                  <div className="flex items-center gap-1">
                    {isRenderedPreviewStale && !renderingPreview && (
                      <button
                        type="button"
                        data-testid="share-refresh-preview-btn"
                        disabled={entries.length === 0 || isCardSyncing}
                        onClick={() => void generateRenderedPreview(complexity.recommendedPreviewScale, renderConfigToken)}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 text-[11px] font-medium text-amber-900 transition-colors hover:bg-amber-100/80 disabled:opacity-40"
                      >
                        <RefreshCw size={11}/>
                        <span>{L('刷新预览', 'Refresh')}</span>
                      </button>
                    )}
                    <HoverTooltip content={L('缩小', 'Zoom out')}>
                      <button
                        type="button"
                        disabled={!renderedPreview || (typeof renderedZoom === 'number' && renderedZoom <= 0.5)}
                        onClick={() => stepZoom(-0.25)}
                        aria-label={L('缩小', 'Zoom out')}
                        className="grid h-6 w-6 place-items-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40"
                      >
                        <ZoomOut size={12.5}/>
                      </button>
                    </HoverTooltip>
                    <button
                      type="button"
                      disabled={!renderedPreview}
                      onClick={() => setRenderedZoom(prev => (prev === 'fit' ? 1 : 'fit'))}
                      className="h-6 min-w-[44px] rounded-md border border-zinc-200 bg-white px-1.5 text-[11px] font-medium tabular-nums text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                    >
                      {zoomPercent}
                    </button>
                    <HoverTooltip content={L('放大', 'Zoom in')}>
                      <button
                        type="button"
                        disabled={!renderedPreview || (typeof renderedZoom === 'number' && renderedZoom >= 2)}
                        onClick={() => stepZoom(0.25)}
                        aria-label={L('放大', 'Zoom in')}
                        className="grid h-6 w-6 place-items-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40"
                      >
                        <ZoomIn size={12.5}/>
                      </button>
                    </HoverTooltip>
                    <HoverTooltip content={L('适应画布', 'Fit to canvas')}>
                      <button
                        type="button"
                        disabled={!renderedPreview}
                        onClick={() => setRenderedZoom('fit')}
                        aria-label={L('适应画布', 'Fit to canvas')}
                        className="grid h-6 w-6 place-items-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40"
                      >
                        <Scan size={12}/>
                      </button>
                    </HoverTooltip>
                    <HoverTooltip content={L('全屏灯箱缩放查看', 'Open fullscreen lightbox')}>
                      <button
                        type="button"
                        data-testid="share-open-lightbox-btn"
                        disabled={!renderedPreview}
                        onClick={() => setLightboxOpen(true)}
                        aria-label={L('全屏灯箱缩放查看', 'Open fullscreen lightbox')}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40"
                      >
                        <Maximize2 size={11.5}/>
                        <span className="hidden sm:inline">{L('全屏', 'Lightbox')}</span>
                      </button>
                    </HoverTooltip>
                  </div>
                </>
              )}
            </div>

            {/* Large Selection / Ultra-Tall Canvas Performance Notice */}
            {entries.length > 0 && complexity.isLargeSelection && (
              <div
                role="status"
                data-testid="share-large-selection-notice"
                className={`flex shrink-0 items-start gap-2 border-b px-4 py-2 text-[11.5px] leading-4 ${
                  complexity.isUltraTall
                    ? 'border-amber-200/90 bg-amber-50/90 text-amber-900'
                    : 'border-zinc-200/80 bg-zinc-50/90 text-zinc-600'
                }`}
              >
                <AlertTriangle
                  size={13}
                  className={`mt-0.5 shrink-0 ${complexity.isUltraTall ? 'text-amber-600' : 'text-zinc-400'}`}
                />
                <span className="min-w-0 flex-1">
                  {complexity.isUltraTall
                    ? L(
                        `选区画布较长（${entries.length} 项 · 约 ${complexity.effectiveHeightPx}px），已启用 @1x 快速预览，导出时将自动适配画布上限（@${complexity.recommendedExportScale}x）以避免裁切；建议通过左侧搜索精简选区。`,
                        `Very tall canvas (${entries.length} items · ~${complexity.effectiveHeightPx}px). Fast @1x preview is active and export scales to @${complexity.recommendedExportScale}x to fit canvas limits; consider narrowing selection via search.`
                      )
                    : L(
                        `当前选区较长（${entries.length} 项 · 约 ${complexity.effectiveHeightPx}px），生成长图可能耗时稍久。成品预览将使用 @1x 快速渲染，下载/复制时仍输出 @2x 高清 PNG。`,
                        `Long selection (${entries.length} items · ~${complexity.effectiveHeightPx}px). Exporting may take a moment; preview uses fast @1x rendering while Download & Copy export crisp @2x PNG.`
                      )}
                </span>
              </div>
            )}

            {/* Live Card Scrollable Viewport (kept mounted even in rendered mode so DOM capture always has true geometry) */}
            <div className="relative min-h-0 flex-1 overflow-hidden">
              <div
                aria-hidden={viewMode === 'rendered'}
                className={`h-full w-full overflow-auto px-4 py-6 sm:px-6 ${viewMode === 'rendered' ? 'pointer-events-none' : ''}`}
              >
                <div className="mx-auto flex w-fit min-w-full justify-center">
                  <TraceShareCard
                    ref={cardRef}
                    sessionId={session.id}
                    sessionTitle={title}
                    agentId={session.agentId}
                    agentName={agent?.name}
                    modelLabel={modelLabel}
                    entries={deferredCardEntries}
                    cardTheme={cardTheme}
                    cardWidthPx={cardWidthPx}
                    showTopicEyebrow={showTopicEyebrow}
                    hideSenderAndTime={hideSenderAndTime}
                    showFooterAndQr={showFooterAndQr}
                    enableRichBlocks={enableRichBlocks}
                    maskedBlockKeys={maskedBlockKeys}
                    onToggleMaskBlock={handleToggleMaskBlock}
                    interactive
                  />
                </div>
              </div>

              {/* Rendered PNG Inspection Overlay */}
              {viewMode === 'rendered' && (
                <div
                  data-testid="share-rendered-overlay"
                  className="absolute inset-0 z-10 overflow-auto bg-zinc-100/95 px-4 py-6 backdrop-blur-[2px] sm:px-6"
                >
                  {renderingPreview && !renderedPreview ? (
                    <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2.5 text-[12.5px] text-zinc-500">
                      <LoaderCircle size={20} className="animate-spin text-zinc-600"/>
                      <span>
                        {complexity.recommendedPreviewScale === 1
                          ? L('正在生成 @1x 快速预览…', 'Rendering fast @1x preview…')
                          : L('正在渲染高清图片…', 'Rendering high-res image…')}
                      </span>
                    </div>
                  ) : renderedPreview ? (
                    <div className="relative mx-auto flex min-h-full w-fit min-w-full flex-col items-center justify-start">
                      {renderingPreview && (
                        <div className="mb-3 inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-white px-3 py-1 text-[11.5px] text-zinc-600 shadow-sm">
                          <LoaderCircle size={12} className="animate-spin"/>
                          <span>{L('正在更新渲染图…', 'Updating preview…')}</span>
                        </div>
                      )}
                      {!renderingPreview && isRenderedPreviewStale && (
                        <div
                          data-testid="share-rendered-stale-banner"
                          className="mb-3 inline-flex items-center gap-2 rounded-full border border-amber-200 bg-amber-50/95 px-3 py-1 text-[11.5px] text-amber-900 shadow-sm"
                        >
                          <span>{L('内容或样式已变更，预览尚未同步', 'Selection or settings changed')}</span>
                          <button
                            type="button"
                            onClick={() => void generateRenderedPreview(complexity.recommendedPreviewScale, renderConfigToken)}
                            className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-amber-900 shadow-sm transition-colors hover:bg-amber-100/80"
                          >
                            <RefreshCw size={10.5}/>
                            <span>{L('重新渲染', 'Refresh')}</span>
                          </button>
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => setLightboxOpen(true)}
                        aria-label={L('点击全屏查看渲染图', 'Click to inspect rendered image in fullscreen')}
                        className="group relative inline-block w-fit cursor-zoom-in overflow-hidden rounded-xl border border-zinc-200/90 bg-transparent p-0 shadow-[0_14px_40px_rgba(15,23,42,.12)] transition-shadow hover:shadow-[0_18px_48px_rgba(15,23,42,.18)]"
                      >
                        <img
                          data-testid="share-rendered-image"
                          src={renderedPreview.url}
                          alt={L(`${title} 图片预览`, `${title} image preview`)}
                          style={
                            renderedZoom === 'fit'
                              ? {
                                  width: `${Math.round(renderedPreview.width / renderedPreview.scale)}px`,
                                  maxWidth: '100%',
                                  height: 'auto',
                                  display: 'block'
                                }
                              : {
                                  width: `${Math.round((renderedPreview.width / renderedPreview.scale) * renderedZoom)}px`,
                                  maxWidth: 'none',
                                  height: 'auto',
                                  display: 'block'
                                }
                          }
                        />
                      </button>
                    </div>
                  ) : (
                    <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 text-[12.5px] text-zinc-500">
                      <MessageSquare size={18} className="text-zinc-400"/>
                      <span>{L('当前没有可渲染的内容，请先选择消息。', 'Nothing selected to render.')}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Inline Error / Fallback Notice */}
        {feedbackError && (
          <div
            role="alert"
            data-testid="share-export-feedback-error"
            className="flex shrink-0 items-center gap-2 border-t border-amber-200 bg-amber-50/90 px-4 py-2 text-[12px] text-amber-900 sm:px-5"
          >
            <AlertTriangle size={14} className="shrink-0 text-amber-600"/>
            <span className="min-w-0 flex-1 break-words">{feedbackError}</span>
            <button
              type="button"
              onClick={() => setFeedbackError(undefined)}
              aria-label={L('关闭提示', 'Dismiss notice')}
              className="shrink-0 rounded p-0.5 text-amber-700 hover:bg-amber-100"
            >
              <X size={13}/>
            </button>
          </div>
        )}

        {/* Bottom Action Bar */}
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-zinc-200/80 bg-white px-4 py-3 sm:px-5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="share-toggle-rendered-btn"
              disabled={entries.length === 0 || isCardSyncing}
              onClick={handleToggleViewMode}
              className={`ui-press inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[12.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                viewMode === 'rendered'
                  ? 'border-zinc-300 bg-zinc-100 text-zinc-900 hover:bg-zinc-200/70'
                  : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900'
              }`}
            >
              {viewMode === 'rendered' ? <EyeOff size={13.5}/> : <Eye size={13.5}/>}
              <span>
                {viewMode === 'rendered'
                  ? L('返回编辑', 'Back to Edit')
                  : L('预览成品图', 'Preview Image')}
              </span>
            </button>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              data-testid="share-download-png-btn"
              disabled={busy || entries.length === 0 || isCardSyncing}
              onClick={() => void handleDownloadPng()}
              className="ui-press inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-800 transition-colors hover:border-zinc-300 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {downloading ? <LoaderCircle size={13} className="animate-spin"/> : <Download size={13.5}/>}
              <span>{downloading ? L('生成中…', 'Rendering…') : L('下载 PNG', 'Download PNG')}</span>
            </button>

            <button
              ref={copyBtnRef}
              type="button"
              data-testid="share-copy-image-btn"
              disabled={busy || entries.length === 0 || isCardSyncing}
              onClick={() => void handleCopyImage()}
              className="ui-press inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-[12.5px] font-medium text-accent-fg shadow-[0_1px_2px_rgba(0,0,0,.14)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copying ? (
                <LoaderCircle size={13} className="animate-spin"/>
              ) : copiedJustNow ? (
                <Check size={13.5} className="ui-icon-pop"/>
              ) : (
                <Copy size={13}/>
              )}
              <span>
                {copying
                  ? L('正在复制…', 'Copying…')
                  : copiedJustNow
                    ? L('已复制', 'Copied')
                    : L('复制图片', 'Copy Image')}
              </span>
            </button>
          </div>
        </footer>
      </div>

      {/* Fullscreen Zoomable Lightbox for Rendered PNG */}
      {lightboxOpen && renderedPreview && (
        <SectionErrorBoundary modal scope="image-lightbox" resetKey={renderedPreview.url} onClose={() => setLightboxOpen(false)}>
          <Suspense fallback={null}>
            <ImageLightbox
              src={renderedPreview.url}
              alt={L(`${title} · 对话图片`, `${title} · Conversation Image`)}
              downloadName={formatTraceImageFilename(title || session.id)}
              open={lightboxOpen}
              onClose={() => setLightboxOpen(false)}
            />
          </Suspense>
        </SectionErrorBoundary>
      )}
    </div>
  );
}

export default TraceImageExportDialog;
