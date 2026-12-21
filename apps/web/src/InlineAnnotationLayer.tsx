import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDownToLine,
  File,
  ImageIcon,
  Pencil,
  Sparkles,
  Trash2
} from 'lucide-react';
import type { WorkstreamView } from '@agent-dock/agent-dock-shared';
import type { SkillReference } from './api';
import type { ComposerReference } from './composer-utils';
import {
  computeHoverBridgeRect,
  createHoverGraceController,
  HOVER_CLOSE_GRACE_MS,
  isPointInHoverCorridor,
  type HoverPoint,
  type HoverRect
} from './hover-bridge';
import { HoverTooltip } from './HoverTooltip';
import { useBi } from './i18n';
import {
  applyAnnotationHighlights,
  clearAnnotationHighlights,
  computeAnnotationBadgeLayouts,
  computeAnnotationPreviewPosition,
  computeInlineEditorPosition,
  resolveQuoteAnchorInDom,
  type ResolvedAnnotationAnchor
} from './inline-annotations';
import { InlineAnnotationEditor } from './InlineAnnotationEditor';
import { useActiveShellMode } from './mobile/shell-mode';
import { useMobileSheetStore } from './mobile/sheet-store';
import {
  draftHasAnnotationContent,
  type QuoteDraft,
  type WorkstreamMention
} from './multi-quote';

const MOBILE_ANNOTATION_SHEET_ID = 'inline-annotation-editor';
const ESTIMATED_PREVIEW_SIZE = { width: 320, height: 156 };
/** 流式输出期间合并正文批注锚点 DOM 测量的节流窗口（ms），避免逐 token 同步触发 forced reflow。 */
const STREAM_MEASURE_THROTTLE_MS = 120;

interface HoverPreviewState {
  draftId: string;
  badgeRect: { left: number; right: number; top: number; bottom: number; width: number; height: number };
}

function toHoverRect(rect: { left: number; right: number; top: number; bottom: number }): HoverRect {
  return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
}

export interface InlineAnnotationLayerProps {
  paneKey: string;
  sessionId: string;
  containerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  drafts: QuoteDraft[];
  activeDraftId?: string;
  enabled: boolean;
  /** 当时间线消息数量/最新文本变化时触发重新锚定测量。 */
  layoutSignature: string;
  skills: SkillReference[];
  advertisedCommands: Array<{ name: string; description: string }>;
  builtinCommands?: Array<{ name: string; description: string }>;
  workstreams?: WorkstreamView[];
  onActiveDraftChange(draftId: string | undefined): void;
  onUpdateDraft(draftId: string, patch: Partial<QuoteDraft>): void;
  onAddReference(draftId: string, reference: ComposerReference): void;
  onRemoveReference(draftId: string, referenceId: string): void;
  onAddWorkstreamMention?(mention: WorkstreamMention): void;
  onDeleteDraft(draftId: string): void;
  onJumpToComposer(draftId: string): void;
  onSubmitAll?(): void;
}

/**
 * 正文原地批注覆层（直接挂载在 `timelineScroll.contentRef` 内部，随正文原生 60fps 滚动）：
 * 1. 无侵入细微高亮（CSS Custom Highlight API + 轻柔底纹下划线，零 DOM 改写）；
 * 2. 折叠态数字序号角标（1、2、3…），严格与底部 MultiQuoteSlot 顺序一致并防碰撞；
 * 3. 桌面端角标 Hover 预览浮层（基于 hover-bridge.ts：零死区透明桥接 + >=150ms 宽限 + 安全走廊 + 成对 Enter/Leave/Focus/Blur）；
 * 4. 桌面端原地展开轻量批注输入卡；移动端（<768px）走 Mobile Shell v1 单例 SheetHost。
 */
export const InlineAnnotationLayer = memo(function InlineAnnotationLayer({
  paneKey,
  sessionId,
  containerRef,
  contentRef,
  drafts,
  activeDraftId,
  enabled,
  layoutSignature,
  skills,
  advertisedCommands,
  builtinCommands,
  workstreams,
  onActiveDraftChange,
  onUpdateDraft,
  onAddReference,
  onRemoveReference,
  onAddWorkstreamMention,
  onDeleteDraft,
  onJumpToComposer,
  onSubmitAll
}: InlineAnnotationLayerProps) {
  const L = useBi();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const [resolvedMap, setResolvedMap] = useState<Map<string, ResolvedAnnotationAnchor>>(() => new Map());
  const [contentWidth, setContentWidth] = useState(0);
  const [hoverPreview, setHoverPreview] = useState<HoverPreviewState | null>(null);
  const [previewSize, setPreviewSize] = useState(ESTIMATED_PREVIEW_SIZE);

  const inlineCardRef = useRef<HTMLDivElement>(null);
  const previewCardRef = useRef<HTMLDivElement>(null);
  const hoverPreviewRef = useRef<HoverPreviewState | null>(null);
  hoverPreviewRef.current = hoverPreview;
  const prevPointerRef = useRef<HoverPoint | null>(null);
  const graceRef = useRef<ReturnType<typeof createHoverGraceController> | null>(null);
  const hadHighlightsRef = useRef(false);
  const lastLayoutSignatureRef = useRef(layoutSignature);
  const lastMeasuredAtRef = useRef(0);

  if (!graceRef.current) {
    graceRef.current = createHoverGraceController({
      closeDelayMs: HOVER_CLOSE_GRACE_MS,
      onClose: () => setHoverPreview(null)
    });
  }

  const dismissHoverPreview = useCallback(() => {
    graceRef.current?.dispose();
    setHoverPreview(null);
  }, []);

  // 测量并同步锚点（仅读取 DOM，不改写 ReactMarkdown 节点）
  const measureAnchors = useCallback(() => {
    const contentEl = contentRef.current;
    if (!enabled || !contentEl || drafts.length === 0) {
      setResolvedMap(prev => (prev.size === 0 ? prev : new Map()));
      if (hadHighlightsRef.current) {
        clearAnnotationHighlights(paneKey);
        hadHighlightsRef.current = false;
      }
      return;
    }

    lastMeasuredAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const width = contentEl.clientWidth || contentEl.getBoundingClientRect().width;
    setContentWidth(width);

    const nextMap = new Map<string, ResolvedAnnotationAnchor>();
    const restRanges: Range[] = [];
    const activeRanges: Range[] = [];
    const highlightedId = activeDraftId ?? hoverPreviewRef.current?.draftId;

    for (const draft of drafts) {
      const resolved = resolveQuoteAnchorInDom(contentEl, draft);
      if (!resolved) continue;
      nextMap.set(draft.id, resolved);
      if (resolved.range) {
        if (draft.id === highlightedId) activeRanges.push(resolved.range);
        else restRanges.push(resolved.range);
      }
    }

    applyAnnotationHighlights(paneKey, restRanges, activeRanges);
    hadHighlightsRef.current = restRanges.length > 0 || activeRanges.length > 0;
    setResolvedMap(nextMap);
  }, [activeDraftId, contentRef, drafts, enabled, paneKey]);

  // 批注集合或激活项本身变化时立即同步测量，确保点击/新增角标无闪动延迟
  useLayoutEffect(() => {
    lastLayoutSignatureRef.current = layoutSignature;
    measureAnchors();
  }, [measureAnchors]);

  // 流式输出引起 layoutSignature 频繁变化时仅在存在批注时节流 + rAF 合并测量，绝不在主线程逐 token 触发强制重排
  useEffect(() => {
    if (lastLayoutSignatureRef.current === layoutSignature) return;
    lastLayoutSignatureRef.current = layoutSignature;
    if (!enabled || drafts.length === 0) return;

    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const elapsed = nowMs - lastMeasuredAtRef.current;
    let rafId: number | undefined;
    let timerId: ReturnType<typeof setTimeout> | undefined;

    const runInRaf = () => {
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = undefined;
          measureAnchors();
        });
      } else {
        measureAnchors();
      }
    };

    if (elapsed >= STREAM_MEASURE_THROTTLE_MS) {
      runInRaf();
    } else {
      timerId = setTimeout(() => {
        timerId = undefined;
        runInRaf();
      }, STREAM_MEASURE_THROTTLE_MS - elapsed);
    }

    return () => {
      if (timerId !== undefined) clearTimeout(timerId);
      if (rafId !== undefined) cancelAnimationFrame(rafId);
    };
  }, [drafts.length, enabled, layoutSignature, measureAnchors]);

  // 高亮状态随 hover / active 切换实时刷新 CSS Custom Highlight
  useEffect(() => {
    if (!enabled || resolvedMap.size === 0) {
      if (hadHighlightsRef.current) {
        clearAnnotationHighlights(paneKey);
        hadHighlightsRef.current = false;
      }
      return;
    }
    const restRanges: Range[] = [];
    const activeRanges: Range[] = [];
    const highlightedId = activeDraftId ?? hoverPreview?.draftId;
    for (const [id, anchor] of resolvedMap.entries()) {
      if (!anchor.range) continue;
      if (id === highlightedId) activeRanges.push(anchor.range);
      else restRanges.push(anchor.range);
    }
    applyAnnotationHighlights(paneKey, restRanges, activeRanges);
    hadHighlightsRef.current = restRanges.length > 0 || activeRanges.length > 0;
  }, [activeDraftId, enabled, hoverPreview?.draftId, paneKey, resolvedMap]);

  // 卸载时清理 CSS Highlights 与 hover 定时器
  useEffect(() => () => {
    if (hadHighlightsRef.current) {
      clearAnnotationHighlights(paneKey);
      hadHighlightsRef.current = false;
    }
    graceRef.current?.dispose();
  }, [paneKey]);

  // 监听内容尺寸变化（视口缩放、折叠面板展开、图片加载、字体就绪）以保持角标紧贴正文
  useEffect(() => {
    const contentEl = contentRef.current;
    if (!enabled || !contentEl || drafts.length === 0) return;

    let rafId: number | undefined;
    const scheduleMeasure = () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = undefined;
        measureAnchors();
      });
    };

    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(scheduleMeasure)
      : null;
    resizeObserver?.observe(contentEl);

    window.addEventListener('resize', scheduleMeasure);
    document.fonts?.ready?.then(scheduleMeasure).catch(() => {});

    return () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, [contentRef, drafts.length, enabled, measureAnchors]);

  // 时间线滚动时收起悬浮预览卡，防止脱离角标
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !hoverPreview) return;
    const onScroll = () => dismissHoverPreview();
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => container.removeEventListener('scroll', onScroll);
  }, [containerRef, dismissHoverPreview, hoverPreview]);

  // 当打开内联编辑或目标批注被删除时，立即关闭 Hover 预览卡
  useEffect(() => {
    if (!hoverPreview) return;
    if (!enabled || isPhoneShell || activeDraftId === hoverPreview.draftId || !drafts.some(d => d.id === hoverPreview.draftId)) {
      dismissHoverPreview();
    }
  }, [activeDraftId, dismissHoverPreview, drafts, enabled, hoverPreview, isPhoneShell]);

  // 桌面端鼠标轨迹安全走廊监控（斜向滑向预览卡左右角不掉线）
  useEffect(() => {
    if (!hoverPreview || isPhoneShell) return;
    const grace = graceRef.current!;
    const onPointerMove = (event: PointerEvent) => {
      const curr: HoverPoint = { x: event.clientX, y: event.clientY };
      const prev = prevPointerRef.current;
      prevPointerRef.current = curr;

      if (grace.isTargetHovered()) {
        grace.cancel();
        return;
      }
      const hit = event.target instanceof Element ? event.target : null;
      if (hit?.closest('[data-annotation-preview-bridge], [data-annotation-preview-card]')) {
        grace.enterTarget();
        return;
      }
      const hitBadge = hit?.closest('[data-annotation-badge]');
      if (hitBadge?.getAttribute('data-annotation-id') === hoverPreview.draftId) {
        grace.cancel();
        return;
      }
      const cardRect = previewCardRef.current?.getBoundingClientRect();
      if (cardRect && isPointInHoverCorridor(curr, prev, toHoverRect(hoverPreview.badgeRect), toHoverRect(cardRect))) {
        grace.cancel();
        return;
      }
      grace.scheduleClose();
    };
    document.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => {
      prevPointerRef.current = null;
      document.removeEventListener('pointermove', onPointerMove);
    };
  }, [hoverPreview, isPhoneShell]);

  // 测量预览卡真实宽高，供 computeAnnotationPreviewPosition & hover-bridge 使用
  useLayoutEffect(() => {
    if (!hoverPreview) return;
    const el = previewCardRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setPreviewSize(prev => (
        Math.abs(prev.width - rect.width) <= 1 && Math.abs(prev.height - rect.height) <= 1
          ? prev
          : { width: Math.round(rect.width), height: Math.round(rect.height) }
      ));
    }
  }, [hoverPreview, drafts]);

  // 桌面端内联卡片展开时确保平滑可见 + 点击外部收起为角标（不干扰底部 MultiQuoteSlot 双向编辑）
  useEffect(() => {
    if (!activeDraftId || isPhoneShell || !enabled) return;
    const raf = requestAnimationFrame(() => {
      inlineCardRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (
        inlineCardRef.current?.contains(target)
        || target.closest('[data-annotation-popover]')
        || target.closest('[data-annotation-badge]')
        || target.closest('[data-testid="multi-quote-slot"]')
        || target.closest('[data-testid="selection-quote-popover"]')
        || target.closest('[data-block-quote-button]')
      ) {
        return;
      }
      onActiveDraftChange(undefined);
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [activeDraftId, enabled, isPhoneShell, onActiveDraftChange]);

  // 移动端（Mobile Shell v1）：通过全局单例 SheetHost 打开与实时同步批注编辑抽屉
  const activeDraftIndex = activeDraftId ? drafts.findIndex(item => item.id === activeDraftId) : -1;
  const activeDraft = activeDraftIndex >= 0 ? drafts[activeDraftIndex] : undefined;
  const mobileSheetOpen = useMobileSheetStore(state => state.stack.some(frame => frame.id === MOBILE_ANNOTATION_SHEET_ID));
  const wasMobileSheetOpenRef = useRef(false);

  useEffect(() => {
    if (!isPhoneShell) return;
    if (wasMobileSheetOpenRef.current && !mobileSheetOpen && activeDraftId) {
      onActiveDraftChange(undefined);
    }
    wasMobileSheetOpenRef.current = mobileSheetOpen;
  }, [activeDraftId, isPhoneShell, mobileSheetOpen, onActiveDraftChange]);

  useEffect(() => {
    if (!isPhoneShell) return;
    const store = useMobileSheetStore.getState();
    if (!enabled || !activeDraft) {
      if (store.stack.some(frame => frame.id === MOBILE_ANNOTATION_SHEET_ID)) {
        store.closeSheet();
      }
      return;
    }

    const frame = {
      id: MOBILE_ANNOTATION_SHEET_ID,
      title: L(`批注 #${activeDraftIndex + 1}`, `Annotation #${activeDraftIndex + 1}`),
      subtitle: activeDraft.label,
      detent: 'half' as const,
      expandable: true,
      testId: 'mobile-annotation-sheet',
      headerRight: (
        <button
          type="button"
          data-testid="mobile-annotation-delete"
          aria-label={L('删除此批注', 'Delete annotation')}
          onClick={() => {
            onDeleteDraft(activeDraft.id);
            useMobileSheetStore.getState().closeSheet();
          }}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-red-600 active:bg-red-50"
        >
          <Trash2 size={18}/>
        </button>
      ),
      content: (
        <InlineAnnotationEditor
          key={activeDraft.id}
          sessionId={sessionId}
          draft={activeDraft}
          index={activeDraftIndex}
          total={drafts.length}
          skills={skills}
          advertisedCommands={advertisedCommands}
          builtinCommands={builtinCommands}
          workstreams={workstreams}
          variant="sheet"
          autoFocus={false}
          onUpdateDraft={patch => onUpdateDraft(activeDraft.id, patch)}
          onAddReference={ref => onAddReference(activeDraft.id, ref)}
          onRemoveReference={refId => onRemoveReference(activeDraft.id, refId)}
          onAddWorkstreamMention={onAddWorkstreamMention}
          onDone={() => {
            useMobileSheetStore.getState().closeSheet();
            onActiveDraftChange(undefined);
          }}
          onDelete={() => {
            onDeleteDraft(activeDraft.id);
            useMobileSheetStore.getState().closeSheet();
          }}
          onJumpToComposer={() => {
            useMobileSheetStore.getState().closeSheet();
            onActiveDraftChange(undefined);
            onJumpToComposer(activeDraft.id);
          }}
          onSubmitAll={onSubmitAll}
        />
      )
    };

    const topIsAnnotation = store.stack.at(-1)?.id === MOBILE_ANNOTATION_SHEET_ID;
    if (topIsAnnotation) {
      store.updateTopSheet(frame);
    } else {
      store.openSheet(frame);
    }
  }, [
    L,
    activeDraft,
    activeDraftIndex,
    advertisedCommands,
    builtinCommands,
    drafts.length,
    enabled,
    isPhoneShell,
    onActiveDraftChange,
    onAddReference,
    onAddWorkstreamMention,
    onDeleteDraft,
    onJumpToComposer,
    onRemoveReference,
    onSubmitAll,
    onUpdateDraft,
    sessionId,
    skills,
    workstreams
  ]);

  const badgeLayouts = useMemo(() => {
    const items: Array<{
      draftId: string;
      index: number;
      endRect: ResolvedAnnotationAnchor['endRect'];
      blockRect: ResolvedAnnotationAnchor['blockRect'];
      hasFollowingTextOnSameLine: boolean;
    }> = [];
    drafts.forEach((draft, idx) => {
      const resolved = resolvedMap.get(draft.id);
      if (!resolved) return;
      items.push({
        draftId: draft.id,
        index: idx,
        endRect: resolved.endRect,
        blockRect: resolved.blockRect,
        hasFollowingTextOnSameLine: resolved.hasFollowingTextOnSameLine
      });
    });
    return computeAnnotationBadgeLayouts(items, contentWidth, { compact: isPhoneShell });
  }, [contentWidth, drafts, isPhoneShell, resolvedMap]);

  if (!enabled || drafts.length === 0) return null;

  const activeAnchor = activeDraft && !isPhoneShell ? resolvedMap.get(activeDraft.id) : undefined;
  const editorPlacement = activeAnchor
    ? computeInlineEditorPosition({
        anchorRect: activeAnchor.anchorRect,
        contentWidth: contentWidth || 720
      })
    : null;

  const hoveredDraftIndex = hoverPreview ? drafts.findIndex(item => item.id === hoverPreview.draftId) : -1;
  const hoveredDraft = hoveredDraftIndex >= 0 ? drafts[hoveredDraftIndex] : undefined;

  const previewPlacement = hoverPreview && hoveredDraft && typeof window !== 'undefined'
    ? computeAnnotationPreviewPosition({
        badgeRect: hoverPreview.badgeRect,
        cardSize: previewSize,
        viewport: { width: window.innerWidth, height: window.innerHeight }
      })
    : null;

  const previewTargetRect: HoverRect | null = previewPlacement
    ? {
        left: previewPlacement.left,
        right: previewPlacement.left + previewSize.width,
        top: previewPlacement.top,
        bottom: previewPlacement.top + previewSize.height
      }
    : null;

  const previewBridgeRect = hoverPreview && previewTargetRect
    ? computeHoverBridgeRect(toHoverRect(hoverPreview.badgeRect), previewTargetRect, { overlapPx: 2, padX: 4, padY: 4 })
    : null;

  const grace = graceRef.current!;

  return (
    <div
      data-annotation-overlay=""
      data-testid="inline-annotation-layer"
      className="pointer-events-none absolute inset-0 z-20"
    >
      {/* 1. 低打扰原文锚点高亮底纹与细下划线 */}
      {drafts.map(draft => {
        const resolved = resolvedMap.get(draft.id);
        if (!resolved) return null;
        const isActive = draft.id === activeDraftId || draft.id === hoverPreview?.draftId;
        return resolved.highlightRects.map((rect, rectIdx) => (
          <span
            key={`${draft.id}-hl-${rectIdx}`}
            aria-hidden="true"
            data-testid="annotation-highlight-rect"
            data-annotation-id={draft.id}
            data-active={isActive ? 'true' : undefined}
            style={{
              left: `${rect.left}px`,
              top: `${rect.top}px`,
              width: `${rect.width}px`,
              height: `${rect.height}px`
            }}
            className={`ui-annotation-highlight pointer-events-none absolute rounded-[3px] ${
              isActive ? 'ui-annotation-highlight-active' : ''
            }`}
          />
        ));
      })}

      {/* 2. 折叠态数字序号角标（1、2、3…） */}
      {badgeLayouts.map(badge => {
        const draft = drafts[badge.index];
        if (!draft) return null;
        const isEditing = draft.id === activeDraftId;
        const isHovered = draft.id === hoverPreview?.draftId;
        const hasContent = draftHasAnnotationContent(draft);
        const refCount = draft.references?.length ?? 0;
        const ariaSummary = draft.reply.trim()
          ? draft.reply.trim().slice(0, 60)
          : refCount > 0
            ? L(`${refCount} 项附件/技能`, `${refCount} attachment(s)`)
            : L('点击添加批注', 'Click to annotate');

        return (
          <button
            key={draft.id}
            type="button"
            data-annotation-badge=""
            data-testid="annotation-badge"
            data-annotation-id={draft.id}
            data-annotation-index={badge.index + 1}
            data-has-note={hasContent ? 'true' : undefined}
            data-active={isEditing || isHovered ? 'true' : undefined}
            aria-expanded={isEditing}
            aria-label={L(`批注 #${badge.index + 1}：${ariaSummary}`, `Annotation #${badge.index + 1}: ${ariaSummary}`)}
            style={{
              left: `${badge.left}px`,
              top: `${badge.top}px`,
              width: `${badge.size}px`,
              height: `${badge.size}px`
            }}
            onMouseDown={event => event.preventDefault()}
            onPointerEnter={event => {
              if (isPhoneShell || isEditing) return;
              grace.cancel();
              const rect = event.currentTarget.getBoundingClientRect();
              setHoverPreview({
                draftId: draft.id,
                badgeRect: {
                  left: rect.left,
                  right: rect.right,
                  top: rect.top,
                  bottom: rect.bottom,
                  width: rect.width,
                  height: rect.height
                }
              });
            }}
            onPointerLeave={() => {
              if (isPhoneShell) return;
              grace.scheduleClose();
            }}
            onFocus={event => {
              if (isPhoneShell || isEditing) return;
              grace.cancel();
              const rect = event.currentTarget.getBoundingClientRect();
              setHoverPreview({
                draftId: draft.id,
                badgeRect: {
                  left: rect.left,
                  right: rect.right,
                  top: rect.top,
                  bottom: rect.bottom,
                  width: rect.width,
                  height: rect.height
                }
              });
            }}
            onBlur={() => {
              if (isPhoneShell) return;
              grace.scheduleClose();
            }}
            onClick={event => {
              event.stopPropagation();
              dismissHoverPreview();
              onActiveDraftChange(isEditing ? undefined : draft.id);
            }}
            className={`ui-annotation-badge pointer-events-auto absolute grid place-items-center rounded-full text-[11px] font-semibold tabular-nums leading-none transition-transform duration-150 active:scale-95 ${
              isEditing || isHovered
                ? 'ui-annotation-badge-active scale-105'
                : hasContent
                  ? 'ui-annotation-badge-filled hover:scale-105'
                  : 'hover:scale-105'
            }`}
          >
            <span>{badge.index + 1}</span>
            {hasContent && !isEditing && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-amber-500 ring-1 ring-[rgb(var(--bg))]"
              />
            )}
          </button>
        );
      })}

      {/* 3. 桌面端原地批注输入卡片（锚定于高亮片段正下方，随正文同步滚动） */}
      {!isPhoneShell && activeDraft && editorPlacement && (
        <div
          ref={inlineCardRef}
          data-testid="inline-annotation-card"
          data-annotation-id={activeDraft.id}
          style={{
            left: `${editorPlacement.left}px`,
            top: `${editorPlacement.top}px`,
            width: `${editorPlacement.width}px`
          }}
          className="ui-annotation-card pointer-events-auto absolute z-30 rounded-2xl border border-zinc-200/95 bg-[rgb(var(--elevated))] shadow-[0_14px_38px_-6px_rgba(24,24,27,.16),0_2px_8px_rgba(24,24,27,.06)]"
        >
          {/* 指向锚点高亮的轻量三角指针 */}
          <span
            aria-hidden="true"
            style={{ left: `${editorPlacement.caretLeft - 6}px` }}
            className="pointer-events-none absolute -top-[6px] h-3 w-3 rotate-45 rounded-tl-[2px] border-l border-t border-zinc-200/95 bg-[rgb(var(--elevated))]"
          />
          <InlineAnnotationEditor
            key={activeDraft.id}
            sessionId={sessionId}
            draft={activeDraft}
            index={activeDraftIndex}
            total={drafts.length}
            skills={skills}
            advertisedCommands={advertisedCommands}
            builtinCommands={builtinCommands}
            workstreams={workstreams}
            variant="inline"
            autoFocus
            onUpdateDraft={patch => onUpdateDraft(activeDraft.id, patch)}
            onAddReference={ref => onAddReference(activeDraft.id, ref)}
            onRemoveReference={refId => onRemoveReference(activeDraft.id, refId)}
            onAddWorkstreamMention={onAddWorkstreamMention}
            onDone={() => onActiveDraftChange(undefined)}
            onDelete={() => {
              onActiveDraftChange(undefined);
              onDeleteDraft(activeDraft.id);
            }}
            onJumpToComposer={() => {
              onJumpToComposer(activeDraft.id);
            }}
            onSubmitAll={onSubmitAll}
          />
        </div>
      )}

      {/* 底部滚动留白兜底：当最后一条消息末尾展开内联输入卡时确保有充足空间不被截断 */}
      {!isPhoneShell && editorPlacement && (
        <div
          aria-hidden="true"
          style={{ top: `${editorPlacement.top + 240}px` }}
          className="pointer-events-none absolute left-0 h-1 w-1"
        />
      )}

      {/* 4. 桌面端序号角标 Hover 预览卡（Portal + hover-bridge 零死区透明桥接） */}
      {!isPhoneShell && hoverPreview && hoveredDraft && previewPlacement && previewBridgeRect && typeof document !== 'undefined' && createPortal(
        <div
          data-annotation-preview-bridge=""
          data-testid="annotation-preview-bridge"
          onPointerEnter={() => grace.enterTarget()}
          onPointerMove={() => grace.enterTarget()}
          onPointerLeave={() => grace.leaveTarget()}
          onFocusCapture={() => grace.enterTarget()}
          onBlurCapture={() => grace.leaveTarget()}
          onClick={event => {
            if (event.target !== event.currentTarget) return;
            const targetId = hoveredDraft.id;
            dismissHoverPreview();
            onActiveDraftChange(targetId);
          }}
          style={{
            left: `${previewBridgeRect.left}px`,
            top: `${previewBridgeRect.top}px`,
            width: `${previewBridgeRect.right - previewBridgeRect.left}px`,
            height: `${previewBridgeRect.bottom - previewBridgeRect.top}px`
          }}
          className="fixed z-[65] bg-transparent"
        >
          <div
            ref={previewCardRef}
            role="dialog"
            aria-label={L(`批注 #${hoveredDraftIndex + 1} 预览`, `Annotation #${hoveredDraftIndex + 1} preview`)}
            data-annotation-preview-card=""
            data-testid="annotation-preview-card"
            data-annotation-id={hoveredDraft.id}
            data-placement={previewPlacement.placement}
            style={{
              left: `${previewPlacement.left - previewBridgeRect.left}px`,
              top: `${previewPlacement.top - previewBridgeRect.top}px`,
              width: `${ESTIMATED_PREVIEW_SIZE.width}px`
            }}
            className="ui-annotation-preview ui-popover absolute max-w-[calc(100vw-24px)] overflow-hidden rounded-2xl border border-zinc-200/95 bg-[rgb(var(--elevated))] shadow-[0_14px_38px_-6px_rgba(24,24,27,.18),0_2px_8px_rgba(24,24,27,.06)]"
          >
            {/* 头部：序号 + 标签 + 快捷动作 */}
            <div className="flex items-center gap-2 border-b border-zinc-100 px-3 py-2">
              <span className="ui-annotation-badge ui-annotation-badge-active inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1 text-[10.5px] font-semibold tabular-nums leading-none">
                {hoveredDraftIndex + 1}
              </span>
              <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-700">
                {L(`批注 #${hoveredDraftIndex + 1}`, `Annotation #${hoveredDraftIndex + 1}`)}
                {hoveredDraft.label && <span className="ml-1.5 font-normal text-zinc-400">· {hoveredDraft.label}</span>}
              </span>
              <div className="flex shrink-0 items-center gap-0.5">
                <HoverTooltip content={L('重新编辑批注', 'Edit annotation')} side="top">
                  <button
                    type="button"
                    data-testid="annotation-preview-edit"
                    aria-label={L('重新编辑批注', 'Edit annotation')}
                    onClick={() => {
                      const targetId = hoveredDraft.id;
                      dismissHoverPreview();
                      onActiveDraftChange(targetId);
                    }}
                    className="grid h-6 w-6 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                  >
                    <Pencil size={12}/>
                  </button>
                </HoverTooltip>
                <HoverTooltip content={L('定位到底部输入框', 'Jump to composer')} side="top">
                  <button
                    type="button"
                    data-testid="annotation-preview-jump"
                    aria-label={L('定位到底部输入框', 'Jump to composer')}
                    onClick={() => {
                      const targetId = hoveredDraft.id;
                      dismissHoverPreview();
                      onJumpToComposer(targetId);
                    }}
                    className="grid h-6 w-6 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                  >
                    <ArrowDownToLine size={12.5}/>
                  </button>
                </HoverTooltip>
                <HoverTooltip content={L('删除此批注', 'Delete annotation')} side="top">
                  <button
                    type="button"
                    data-testid="annotation-preview-delete"
                    aria-label={L('删除此批注', 'Delete annotation')}
                    onClick={() => {
                      const targetId = hoveredDraft.id;
                      dismissHoverPreview();
                      onDeleteDraft(targetId);
                    }}
                    className="grid h-6 w-6 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600"
                  >
                    <Trash2 size={12}/>
                  </button>
                </HoverTooltip>
              </div>
            </div>

            {/* 原文锚点摘要 + 完整批注正文 + 附件/技能芯片 */}
            <div className="space-y-2 px-3 py-2.5">
              <div className="border-l-2 border-amber-400/70 pl-2 text-[11.5px] leading-[1.45] text-zinc-500">
                <span className="line-clamp-2 whitespace-pre-wrap break-words">{hoveredDraft.excerpt}</span>
              </div>
              {hoveredDraft.reply.trim() ? (
                <div
                  data-testid="annotation-preview-reply"
                  className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-[1.55] text-zinc-900"
                >
                  {hoveredDraft.reply}
                </div>
              ) : (
                <div className="text-[12px] italic text-zinc-400">
                  {L('暂无文字批注，点击下方编辑补充…', 'No note text yet — click Edit to add…')}
                </div>
              )}
              {hoveredDraft.references && hoveredDraft.references.length > 0 && (
                <div data-testid="annotation-preview-refs" className="flex flex-wrap gap-1 pt-0.5">
                  {hoveredDraft.references.map(ref => (
                    <span
                      key={ref.id}
                      className={`inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] ${
                        ref.kind === 'skill'
                          ? 'border-amber-200 bg-amber-50/85 text-amber-800'
                          : 'border-zinc-200 bg-zinc-50 text-zinc-600'
                      }`}
                    >
                      {ref.kind === 'image' ? (
                        ref.url
                          ? <img src={ref.url} alt={ref.label} className="h-3.5 w-3.5 shrink-0 rounded-sm object-cover"/>
                          : <ImageIcon size={10.5} className="shrink-0 text-zinc-400"/>
                      ) : ref.kind === 'skill' ? (
                        <Sparkles size={10.5} className="shrink-0 text-amber-600"/>
                      ) : (
                        <File size={10.5} className="shrink-0 text-zinc-400"/>
                      )}
                      <span className="min-w-0 truncate font-mono">{ref.label}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* 底部轻操作栏 */}
            <div className="flex items-center justify-between border-t border-zinc-100 bg-zinc-50/60 px-2.5 py-1.5">
              <button
                type="button"
                data-testid="annotation-preview-edit-btn"
                onClick={() => {
                  const targetId = hoveredDraft.id;
                  dismissHoverPreview();
                  onActiveDraftChange(targetId);
                }}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-200/70 hover:text-zinc-950"
              >
                <Pencil size={11}/>
                <span>{L('编辑批注', 'Edit note')}</span>
              </button>
              <button
                type="button"
                data-testid="annotation-preview-delete-btn"
                onClick={() => {
                  const targetId = hoveredDraft.id;
                  dismissHoverPreview();
                  onDeleteDraft(targetId);
                }}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-zinc-500 transition-colors hover:bg-red-50 hover:text-red-600"
              >
                <Trash2 size={11}/>
                <span>{L('删除', 'Delete')}</span>
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
});
