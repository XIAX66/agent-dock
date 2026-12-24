import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTimeout } from 'ahooks';
import { Highlight, Prism, themes } from 'prism-react-renderer';
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  ImageDown,
  Info,
  Lightbulb,
  LoaderCircle,
  Maximize2,
  MessageSquareWarning,
  OctagonAlert,
  Pin,
  PinOff,
  Table2
} from 'lucide-react';
import { getDefaultThemeForMode, type CalloutKind, type CustomThemeMode, type MetricItem, type StepItem } from '@agent-dock/agent-dock-shared';
import { HoverTooltip } from '../HoverTooltip';
import { useBi, useT } from '../i18n';
import { useActiveTheme, useResolvedTheme } from '../themes';
import { registerDiagramHandle, registerRichTableHandle } from '../context-menu/dom-registries';
import { exportTableAsPng, extractTableData } from '../context-menu/table-export';
import { useActiveShellMode, useMobileCoverStore } from '../mobile/shell-mode';
import { copyTextToClipboard, downloadSvgMarkup } from './export-utils';
import { getCachedMermaidSvg, renderMermaidSvg } from './mermaid-theme';
import { sanitizeSvgMarkup } from './svg-sanitize';
import { normalizeExtractedTableMarkdown } from './remark-plugins';
import {
  computeInlineTableMaxHeightPx,
  computeStickyFirstColMaxWidth,
  INITIAL_TABLE_SCROLL_METRICS,
  measureTableScrollMetrics,
  resolveTablePinColTooltipKey,
  resolveTablePinHeadTooltipKey,
  resolveTableStickyState,
  sameTableScrollMetrics,
  shouldWrapStickyFirstCol,
  updateTableScrollOffsets,
  useTableStickyPrefsStore,
  type TableScrollMetrics
} from './table-sticky';

export interface DiagramLightboxRequest {
  svgMarkup: string;
  alt: string;
  downloadName: string;
  kind: 'mermaid' | 'svg';
}

const CALLOUT_LABEL_KEYS = {
  note: 'markdown.callout.note',
  tip: 'markdown.callout.tip',
  important: 'markdown.callout.important',
  warning: 'markdown.callout.warning',
  caution: 'markdown.callout.caution'
} as const;

function CalloutIcon({ kind }: { kind: CalloutKind }) {
  switch (kind) {
    case 'note':
      return <Info size={14} strokeWidth={2} className="ui-rich-callout-icon" aria-hidden="true" />;
    case 'tip':
      return <Lightbulb size={14} strokeWidth={2} className="ui-rich-callout-icon" aria-hidden="true" />;
    case 'important':
      return <MessageSquareWarning size={14} strokeWidth={2} className="ui-rich-callout-icon" aria-hidden="true" />;
    case 'warning':
      return <AlertTriangle size={14} strokeWidth={2} className="ui-rich-callout-icon" aria-hidden="true" />;
    case 'caution':
      return <OctagonAlert size={14} strokeWidth={2} className="ui-rich-callout-icon" aria-hidden="true" />;
  }
}

/** 5 级无框 GFM Alert Callout：无常驻灰顶栏，极淡语义融底 + 细左色条。 */
export const RichCallout = memo(function RichCallout({
  kind,
  title,
  children
}: {
  kind: CalloutKind;
  title?: string;
  children: ReactNode;
}) {
  const t = useT();
  const heading = title?.trim() || t(CALLOUT_LABEL_KEYS[kind]);
  return (
    <aside
      className="ui-rich-callout"
      data-callout={kind}
      role="note"
      aria-label={heading}
    >
      <div className="ui-rich-callout-header">
        <CalloutIcon kind={kind} />
        <span className="ui-rich-callout-title">{heading}</span>
      </div>
      <div className="ui-rich-callout-body">{children}</div>
    </aside>
  );
});

/** 无框 KPI 指标条：桌面端横向无框排布，窄屏/390px 移动端自动折为 2×2 细线网格。 */
export const RichMetricsBlock = memo(function RichMetricsBlock({ items }: { items: MetricItem[] }) {
  const desktopCols = Math.min(Math.max(items.length, 1), 4);
  return (
    <div
      className="ui-rich-metrics"
      data-testid="rich-metrics"
      data-cols={desktopCols}
      style={{ '--ui-metrics-cols': String(desktopCols) } as React.CSSProperties}
    >
      {items.map((item, idx) => (
        <div key={`${item.label}-${idx}`} className="ui-rich-metric-item">
          <div className="ui-rich-metric-label">{item.label}</div>
          <div className="ui-rich-metric-value">{item.value}</div>
          {item.sub ? (
            <div className="ui-rich-metric-sub" data-tone={item.tone}>
              {item.sub}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
});

/** 步进时间轴：已完成（实心勾）、进行中（高亮圆点）、待开始（淡灰空心圆）+ 竖向连接细线。 */
export const RichStepsBlock = memo(function RichStepsBlock({ items }: { items: StepItem[] }) {
  return (
    <ol className="ui-rich-steps" data-testid="rich-steps">
      {items.map((step, idx) => (
        <li key={`${step.title}-${idx}`} className="ui-rich-step" data-status={step.status}>
          <span className="ui-rich-step-marker" aria-hidden="true">
            {step.status === 'done' ? (
              <Check size={11} strokeWidth={2.75} />
            ) : (
              <span className="ui-rich-step-dot" />
            )}
          </span>
          <div className="ui-rich-step-content">
            <div className="ui-rich-step-title">{step.title}</div>
            {step.detail ? <div className="ui-rich-step-detail">{step.detail}</div> : null}
          </div>
        </li>
      ))}
    </ol>
  );
});

export type StreamingBlockKind = 'mermaid' | 'svg' | 'metrics' | 'steps';

const STREAMING_LABELS: Record<StreamingBlockKind, Parameters<ReturnType<typeof useT>>[0]> = {
  mermaid: 'markdown.diagram.mermaidStreaming',
  svg: 'markdown.diagram.svgStreaming',
  metrics: 'markdown.diagram.metricsStreaming',
  steps: 'markdown.diagram.stepsStreaming'
};

/**
 * 流式未闭合富文本块平稳占位：
 * 固定轻量骨架高度，避免代码块尚未闭合时每帧触发语法报错框闪烁或页面布局剧烈抖动。
 */
export const StreamingBlockPlaceholder = memo(function StreamingBlockPlaceholder({
  kind,
  code
}: {
  kind: StreamingBlockKind;
  code: string;
}) {
  const t = useT();
  const previewLines = useMemo(() => {
    const trimmed = code.trim();
    if (!trimmed) return '';
    const lines = trimmed.split('\n');
    return lines.slice(-4).join('\n');
  }, [code]);

  return (
    <div
      className="ui-rich-streaming-placeholder"
      data-testid="rich-streaming-placeholder"
      data-rich-kind={kind}
      role="status"
    >
      <div className="ui-rich-streaming-head">
        <span className="ui-rich-streaming-dot" aria-hidden="true" />
        <span>{t(STREAMING_LABELS[kind])}</span>
      </div>
      {previewLines ? (
        <pre className="ui-rich-streaming-preview">
          <code>{previewLines}</code>
        </pre>
      ) : (
        <div className="ui-rich-streaming-bars" aria-hidden="true">
          <span className="ui-rich-streaming-bar ui-rich-streaming-bar--lg" />
          <span className="ui-rich-streaming-bar ui-rich-streaming-bar--md" />
        </div>
      )}
    </div>
  );
});

/** 供表格 MD 视图、Mermaid/SVG 源码视图复用的无顶栏语法高亮源码块。 */
const FramelessSourceBlock = memo(function FramelessSourceBlock({
  code,
  language,
  themeMode
}: {
  code: string;
  language: string;
  themeMode?: CustomThemeMode;
}) {
  const resolvedTheme = useResolvedTheme();
  const dark = (themeMode ?? resolvedTheme) === 'dark';
  const prismLang = language && Prism.languages[language] ? language : 'plain';
  return (
    <div className="ui-rich-source-box">
      <Highlight theme={dark ? themes.vsDark : themes.vsLight} code={code} language={prismLang}>
        {({ className: prismClassName, style, tokens, getLineProps, getTokenProps }) => (
          <pre
            className={`${prismClassName} code-renderer-scroll ui-rich-source-pre`}
            style={{ ...style, backgroundColor: 'transparent' }}
          >
            <code>
              {tokens.map((line, lineIndex) => (
                <span key={lineIndex} {...getLineProps({ line })} className="block min-h-5">
                  {line.map((token, tokenIndex) => (
                    <span key={tokenIndex} {...getTokenProps({ token })} />
                  ))}
                </span>
              ))}
            </code>
          </pre>
        )}
      </Highlight>
    </div>
  );
});

/** 从已渲染的 HTML 表格节点重建 GFM Markdown 表格（仅在 AST 未能提供原始切片时兜底）。 */
function serializeTableElementToMarkdown(tableEl: HTMLTableElement | null): string {
  if (!tableEl) return '';
  const rows: string[][] = [];
  for (const tr of Array.from(tableEl.querySelectorAll('tr'))) {
    const cells = Array.from(tr.children)
      .filter(el => el.tagName === 'TH' || el.tagName === 'TD')
      .map(el => (el.textContent ?? '').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|'));
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return '';
  const colCount = Math.max(...rows.map(r => r.length));
  const formatRow = (r: string[]) =>
    `| ${Array.from({ length: colCount }, (_, idx) => r[idx] ?? '').join(' | ')} |`;
  const header = formatRow(rows[0]!);
  const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = rows.slice(1).map(formatRow);
  return [header, sep, ...body].join('\n');
}

/** 无框紧凑表格：极简细横线 + 溢出自适应首列/表头独立持久化钉住 + 桌面/移动宽屏全屏查看 + 复制/MD 切换。 */
export const RichTableBlock = memo(function RichTableBlock({
  rawMarkdown,
  sessionId,
  staticExport = false,
  children
}: {
  rawMarkdown?: string;
  sessionId?: string;
  staticExport?: boolean;
  children?: ReactNode;
}) {
  const t = useT();
  const L = useBi();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const wrapRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [exportingPng, setExportingPng] = useState(false);
  const [exportedPng, setExportedPng] = useState(false);
  const pinCol = useTableStickyPrefsStore(state => state.pinCol);
  const pinHead = useTableStickyPrefsStore(state => state.pinHead);
  const togglePinCol = useTableStickyPrefsStore(state => state.togglePinCol);
  const togglePinHead = useTableStickyPrefsStore(state => state.togglePinHead);
  const [metrics, setMetrics] = useState<TableScrollMetrics>(INITIAL_TABLE_SCROLL_METRICS);
  const wrappedAtWidthRef = useRef<number | null>(null);
  const showSourceRef = useRef(showSource);
  showSourceRef.current = showSource;
  const rawMarkdownRef = useRef(rawMarkdown);
  rawMarkdownRef.current = rawMarkdown;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  useTimeout(() => setCopied(false), copied ? 1_500 : undefined);
  useTimeout(() => setExportedPng(false), exportedPng ? 1_800 : undefined);

  const openFullscreenViewer = () => {
    const tbl = tableRef.current;
    if (!tbl) return;
    const normalizedRaw = normalizeExtractedTableMarkdown(rawMarkdownRef.current ?? '');
    const extracted = extractTableData(tbl, normalizedRaw || undefined);
    useMobileCoverStore.getState().openTableCover({
      columnCount: extracted.colCount,
      rowCount: extracted.dataRowCount,
      markdown: extracted.markdown,
      richMarkdown: normalizedRaw || extracted.markdown,
      sessionId: sessionIdRef.current,
      headers: extracted.headers,
      rows: extracted.rows,
      alignments: extracted.alignments
    });
  };
  const openFullscreenRef = useRef(openFullscreenViewer);
  openFullscreenRef.current = openFullscreenViewer;

  useEffect(() => {
    if (staticExport || showSource) return;
    const sc = scrollRef.current;
    if (!sc) return;

    const syncLayout = () => {
      const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 0;
      const inlineHeightCapPx = computeInlineTableMaxHeightPx(viewportHeight, isPhoneShell);
      const next = measureTableScrollMetrics(sc, tableRef.current, { inlineHeightCapPx });
      setMetrics(prev => (sameTableScrollMetrics(prev, next) ? prev : next));
    };
    const syncScroll = () => {
      setMetrics(prev => updateTableScrollOffsets(prev, sc));
    };

    syncLayout();
    sc.addEventListener('scroll', syncScroll, { passive: true });

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncLayout);
      ro.observe(sc);
      if (tableRef.current) ro.observe(tableRef.current);
    }

    return () => {
      sc.removeEventListener('scroll', syncScroll);
      ro?.disconnect();
    };
  }, [isPhoneShell, pinHead, showSource, staticExport]);

  useEffect(() => {
    if (staticExport || !wrapRef.current) return;
    return registerRichTableHandle(wrapRef.current, {
      getRawMarkdown: () => {
        const normalized = normalizeExtractedTableMarkdown(rawMarkdownRef.current ?? '');
        return normalized || serializeTableElementToMarkdown(tableRef.current);
      },
      isShowingSource: () => showSourceRef.current,
      toggleSource: () => setShowSource(prev => !prev),
      openFullscreen: () => openFullscreenRef.current()
    });
  }, [staticExport]);

  if (staticExport) {
    return (
      <div className="ui-rich-table-wrap" data-testid="rich-table">
        <div className="markdown-table-scroll">
          <table ref={tableRef}>{children}</table>
        </div>
      </div>
    );
  }

  const stickyColMaxPx = computeStickyFirstColMaxWidth(metrics.containerWidth, isPhoneShell);
  const wrapDecision = shouldWrapStickyFirstCol({
    hasOverflowX: metrics.hasOverflowX,
    colCount: metrics.colCount,
    firstColWidth: metrics.firstColWidth,
    maxColWidth: stickyColMaxPx,
    prevWrappedAtWidth: wrappedAtWidthRef.current,
    containerWidth: metrics.containerWidth,
    pinned: pinCol,
    staticExport
  });
  wrappedAtWidthRef.current = wrapDecision.wrappedAtWidth;

  const stickyState = resolveTableStickyState(metrics, { pinCol, pinHead }, staticExport);
  const pinColTooltip = t(resolveTablePinColTooltipKey(pinCol));
  const pinHeadTooltip = t(resolveTablePinHeadTooltipKey(pinHead, true));
  const stickyWrapStyle = { '--ui-table-sticky-col-max': `${stickyColMaxPx}px` } as CSSProperties;
  const stickyDataAttrs = showSource
    ? {}
    : {
        'data-sticky-cap': pinHead ? 'true' : undefined,
        'data-overflow-x': metrics.hasOverflowX ? 'true' : undefined,
        'data-overflow-y': metrics.hasOverflowY ? 'true' : undefined,
        'data-at-end-x': metrics.atScrollEndX ? 'true' : undefined,
        'data-at-end-y': metrics.atScrollEndY ? 'true' : undefined,
        'data-sticky-col': stickyState.stickyCol ? 'true' : undefined,
        'data-sticky-head': stickyState.stickyHead ? 'true' : undefined,
        'data-sticky-col-wrap': wrapDecision.wrap ? 'true' : undefined,
        'data-scrolled-x': stickyState.showColShadow ? 'true' : undefined,
        'data-scrolled-y': stickyState.showHeadShadow ? 'true' : undefined
      };

  const resolveMarkdown = () =>
    normalizeExtractedTableMarkdown(rawMarkdown ?? '') || serializeTableElementToMarkdown(tableRef.current);

  const handleCopy = async () => {
    const md = resolveMarkdown();
    if (!md) return;
    const ok = await copyTextToClipboard(md);
    if (ok) setCopied(true);
  };

  const handleExportPng = async () => {
    const tbl = tableRef.current;
    if (!tbl || exportingPng) return;
    setExportingPng(true);
    try {
      await exportTableAsPng(tbl);
      setExportedPng(true);
    } catch {
      // 忽略取消或渲染异常，交由用户重试或走右键菜单查看状态提示
    } finally {
      setExportingPng(false);
    }
  };

  const mdText = showSource ? resolveMarkdown() : '';

  if (isPhoneShell) {
    const phoneMeta = metrics.colCount > 0
      ? (metrics.hasOverflowX
        ? L(`${metrics.colCount} 列 · 左右滑`, `${metrics.colCount} cols · swipe`)
        : L(`${metrics.colCount} 列`, `${metrics.colCount} cols`))
      : L('表格', 'Table');

    return (
      <div
        ref={wrapRef}
        className="ui-rich-table-wrap my-3"
        data-testid="rich-table"
        data-phone-table="true"
        style={stickyWrapStyle}
        {...stickyDataAttrs}
      >
        <div
          className="mb-1 flex items-center justify-between gap-1.5 text-[12px] text-zinc-400"
          data-block-quote-ignore=""
        >
          <span className="min-w-0 truncate tabular-nums">{phoneMeta}</span>
          <div className="flex shrink-0 items-center gap-0.5">
            {stickyState.supportsStickyHead && (
              <button
                type="button"
                data-testid="rich-table-toggle-pin-head"
                aria-pressed={pinHead}
                aria-label={pinHeadTooltip}
                onClick={togglePinHead}
                className={`inline-flex h-8 items-center gap-1 rounded-lg px-1.5 text-[12px] active:bg-zinc-100 ${pinHead ? 'bg-zinc-100/90 font-medium text-zinc-900' : 'text-zinc-500'}`}
              >
                {pinHead ? <Pin size={12} /> : <PinOff size={12} />}
                <span>{t('markdown.table.pinHeadShort')}</span>
              </button>
            )}
            {stickyState.supportsStickyCol && (
              <button
                type="button"
                data-testid="rich-table-toggle-pin-col"
                aria-pressed={pinCol}
                aria-label={pinColTooltip}
                onClick={togglePinCol}
                className={`inline-flex h-8 items-center gap-1 rounded-lg px-1.5 text-[12px] active:bg-zinc-100 ${pinCol ? 'bg-zinc-100/90 font-medium text-zinc-900' : 'text-zinc-500'}`}
              >
                {pinCol ? <Pin size={12} /> : <PinOff size={12} />}
                <span>{t('markdown.table.pinColShort')}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="rich-table-copy"
              aria-label={copied ? t('markdown.table.copied') : t('markdown.table.copyTooltip')}
              onClick={() => void handleCopy()}
              className={`inline-flex h-8 items-center gap-1 rounded-lg px-1.5 text-[12px] active:bg-zinc-100 ${copied ? 'text-emerald-600' : 'text-zinc-500'}`}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? t('markdown.table.copied') : t('markdown.table.copyShort')}</span>
            </button>
            <button
              type="button"
              data-testid="rich-table-fullscreen"
              aria-label={t('markdown.table.fullscreenTooltip')}
              onClick={openFullscreenViewer}
              className="inline-flex h-8 items-center gap-1 rounded-lg px-1.5 text-[12px] text-zinc-600 active:bg-zinc-100"
            >
              <Maximize2 size={13} />
              <span>{t('markdown.table.fullscreenShort')}</span>
            </button>
          </div>
        </div>
        <div className="ui-rich-table-stage">
          <div ref={scrollRef} className="markdown-table-scroll !my-0">
            <table ref={tableRef}>{children}</table>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={wrapRef}
      className="ui-rich-table-wrap"
      data-testid="rich-table"
      style={stickyWrapStyle}
      {...stickyDataAttrs}
    >
      <div className="ui-rich-table-actions" data-block-quote-ignore="">
        {!showSource && stickyState.supportsStickyHead && (
          <HoverTooltip content={pinHeadTooltip}>
            <button
              type="button"
              onClick={togglePinHead}
              className={`ui-rich-action-btn ${pinHead ? 'is-active' : ''}`}
              aria-pressed={pinHead}
              aria-label={pinHeadTooltip}
              data-testid="rich-table-toggle-pin-head"
            >
              {pinHead ? <Pin size={12} /> : <PinOff size={12} />}
              <span>{t('markdown.table.pinHeadShort')}</span>
            </button>
          </HoverTooltip>
        )}
        {!showSource && stickyState.supportsStickyCol && (
          <HoverTooltip content={pinColTooltip}>
            <button
              type="button"
              onClick={togglePinCol}
              className={`ui-rich-action-btn ${pinCol ? 'is-active' : ''}`}
              aria-pressed={pinCol}
              aria-label={pinColTooltip}
              data-testid="rich-table-toggle-pin-col"
            >
              {pinCol ? <Pin size={12} /> : <PinOff size={12} />}
              <span>{t('markdown.table.pinColShort')}</span>
            </button>
          </HoverTooltip>
        )}
        {!showSource && (
          <HoverTooltip content={t('markdown.table.fullscreenTooltip')}>
            <button
              type="button"
              onClick={openFullscreenViewer}
              className="ui-rich-action-btn"
              aria-label={t('markdown.table.fullscreenTooltip')}
              data-testid="rich-table-fullscreen"
            >
              <Maximize2 size={12} />
              <span>{t('markdown.table.fullscreen')}</span>
            </button>
          </HoverTooltip>
        )}
        <HoverTooltip content={copied ? t('markdown.table.copied') : t('markdown.table.copyTooltip')}>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className={`ui-rich-action-btn ${copied ? 'is-copied' : ''}`}
            aria-label={copied ? t('markdown.table.copied') : t('markdown.table.copyTooltip')}
            data-testid="rich-table-copy"
          >
            {copied ? <Check size={12} className="ui-icon-pop" /> : <Copy size={12} />}
            <span>{copied ? t('markdown.table.copied') : t('markdown.table.copy')}</span>
          </button>
        </HoverTooltip>
        {!showSource && (
          <HoverTooltip content={exportedPng ? t('markdown.table.exportedPng') : t('markdown.table.exportPngTooltip')}>
            <button
              type="button"
              disabled={exportingPng}
              onClick={() => void handleExportPng()}
              className={`ui-rich-action-btn ${exportedPng ? 'is-copied' : ''}`}
              aria-label={exportedPng ? t('markdown.table.exportedPng') : t('markdown.table.exportPngTooltip')}
              data-testid="rich-table-export-png"
            >
              {exportingPng
                ? <LoaderCircle size={12} className="animate-spin" />
                : exportedPng
                  ? <Check size={12} className="ui-icon-pop" />
                  : <ImageDown size={12} />}
              <span>
                {exportingPng
                  ? t('markdown.table.exportingPng')
                  : exportedPng
                    ? t('markdown.table.exportedPng')
                    : t('markdown.table.exportPng')}
              </span>
            </button>
          </HoverTooltip>
        )}
        <HoverTooltip
          content={showSource ? t('markdown.table.toggleTableTooltip') : t('markdown.table.toggleMdTooltip')}
        >
          <button
            type="button"
            onClick={() => setShowSource(prev => !prev)}
            className={`ui-rich-action-btn ${showSource ? 'is-active' : ''}`}
            aria-pressed={showSource}
            aria-label={showSource ? t('markdown.table.toggleTableTooltip') : t('markdown.table.toggleMdTooltip')}
            data-testid="rich-table-toggle-md"
          >
            {showSource ? <Table2 size={12} /> : null}
            <span>{showSource ? t('markdown.table.viewTable') : t('markdown.table.viewMd')}</span>
          </button>
        </HoverTooltip>
      </div>
      {showSource ? (
        <FramelessSourceBlock code={mdText || rawMarkdown || ''} language="markdown" />
      ) : (
        <div className="ui-rich-table-stage">
          <div ref={scrollRef} className="markdown-table-scroll">
            <table ref={tableRef}>{children}</table>
          </div>
        </div>
      )}
    </div>
  );
});

/** 安全消毒 SVG 原生矢量渲染块（右上角轻量悬浮操作，点击画布进全屏 Lightbox）。 */
export const SvgDiagramBlock = memo(function SvgDiagramBlock({
  code,
  onOpenLightbox,
  staticExport = false
}: {
  code: string;
  onOpenLightbox: (req: DiagramLightboxRequest) => void;
  staticExport?: boolean;
}) {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  useTimeout(() => setCopied(false), copied ? 1_500 : undefined);

  const sanitized = useMemo(() => sanitizeSvgMarkup(code), [code]);
  const latestSvg = useRef({ sanitized, code, showSource, onOpenLightbox, alt: t('markdown.diagram.svgAlt') });
  latestSvg.current = { sanitized, code, showSource, onOpenLightbox, alt: t('markdown.diagram.svgAlt') };

  useEffect(() => {
    if (staticExport || !wrapRef.current || !sanitized) return;
    return registerDiagramHandle(wrapRef.current, {
      kind: 'svg',
      getSvgMarkup: () => latestSvg.current.sanitized || null,
      getSourceCode: () => latestSvg.current.code,
      openLightbox: () => {
        if (!latestSvg.current.sanitized) return;
        latestSvg.current.onOpenLightbox({
          svgMarkup: latestSvg.current.sanitized,
          alt: latestSvg.current.alt,
          downloadName: 'diagram.svg',
          kind: 'svg'
        });
      },
      toggleSource: () => setShowSource(prev => !prev),
      isShowingSource: () => latestSvg.current.showSource
    });
  }, [staticExport, sanitized]);

  if (!sanitized) return null;

  if (staticExport) {
    return (
      <div className="ui-rich-media-block" data-testid="rich-svg-block">
        <div className="ui-rich-diagram-canvas">
          <div className="ui-rich-svg-stage" dangerouslySetInnerHTML={{ __html: sanitized }} />
        </div>
      </div>
    );
  }

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (ok) setCopied(true);
  };

  const openLightbox = () => {
    onOpenLightbox({
      svgMarkup: sanitized,
      alt: t('markdown.diagram.svgAlt'),
      downloadName: 'diagram.svg',
      kind: 'svg'
    });
  };

  return (
    <div ref={wrapRef} className="ui-rich-media-block" data-testid="rich-svg-block">
      <div className="ui-rich-floating-actions">
        <HoverTooltip
          content={showSource ? t('markdown.diagram.togglePreviewTooltip') : t('markdown.diagram.toggleSourceTooltip')}
        >
          <button
            type="button"
            onClick={() => setShowSource(prev => !prev)}
            className={`ui-rich-action-btn ${showSource ? 'is-active' : ''}`}
            aria-pressed={showSource}
            aria-label={showSource ? t('markdown.diagram.togglePreviewTooltip') : t('markdown.diagram.toggleSourceTooltip')}
            data-testid="rich-svg-toggle-source"
          >
            {showSource ? <Eye size={12} /> : <Code2 size={12} />}
            <span>{showSource ? t('markdown.diagram.viewPreview') : t('markdown.diagram.viewSource')}</span>
          </button>
        </HoverTooltip>
        <HoverTooltip content={copied ? t('markdown.diagram.copied') : t('markdown.diagram.copySvg')}>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className={`ui-rich-action-btn ${copied ? 'is-copied' : ''}`}
            aria-label={copied ? t('markdown.diagram.copied') : t('markdown.diagram.copySvg')}
          >
            {copied ? <Check size={12} className="ui-icon-pop" /> : <Copy size={12} />}
          </button>
        </HoverTooltip>
        <HoverTooltip content={t('markdown.diagram.downloadSvg')}>
          <button
            type="button"
            onClick={() => downloadSvgMarkup(sanitized, 'diagram.svg')}
            className="ui-rich-action-btn"
            aria-label={t('markdown.diagram.downloadSvg')}
          >
            <Download size={12} />
          </button>
        </HoverTooltip>
        <HoverTooltip content={t('markdown.diagram.fullscreen')}>
          <button
            type="button"
            onClick={openLightbox}
            className="ui-rich-action-btn"
            aria-label={t('markdown.diagram.fullscreen')}
            data-testid="rich-svg-fullscreen"
          >
            <Maximize2 size={12} />
          </button>
        </HoverTooltip>
      </div>
      {showSource ? (
        <FramelessSourceBlock code={code} language="markup" />
      ) : (
        <button
          type="button"
          onClick={openLightbox}
          className="ui-rich-diagram-canvas"
          aria-label={t('markdown.diagram.fullscreen')}
        >
          <div className="ui-rich-svg-stage" dangerouslySetInnerHTML={{ __html: sanitized }} />
        </button>
      )}
    </div>
  );
});

/**
 * Mermaid 原生渲染块：
 * - 按需 `import('mermaid')`，绝不进入首屏主 chunk；
 * - 实时跟随 AgentDock 20 套亮/暗自定义主题动态初始化与重绘；
 * - 语法错误时安静回退为源码视图，绝不弹出刺眼报错炸弹框。
 */
export const MermaidDiagramBlock = memo(function MermaidDiagramBlock({
  code,
  onOpenLightbox,
  themeMode,
  staticExport = false
}: {
  code: string;
  onOpenLightbox: (req: DiagramLightboxRequest) => void;
  themeMode?: CustomThemeMode;
  staticExport?: boolean;
}) {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement>(null);
  const activeTheme = useActiveTheme();
  const effectiveTheme = useMemo(() => {
    if (!themeMode || activeTheme.mode === themeMode) return activeTheme;
    return getDefaultThemeForMode(themeMode);
  }, [activeTheme, themeMode]);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [svg, setSvg] = useState<string | null>(() => getCachedMermaidSvg(code, effectiveTheme) ?? null);
  const [failed, setFailed] = useState(false);
  useTimeout(() => setCopied(false), copied ? 1_500 : undefined);

  const latestMermaid = useRef({ svg, code, showSource, onOpenLightbox, alt: t('markdown.diagram.mermaidAlt') });
  latestMermaid.current = { svg, code, showSource, onOpenLightbox, alt: t('markdown.diagram.mermaidAlt') };

  useEffect(() => {
    if (staticExport || !wrapRef.current) return;
    return registerDiagramHandle(wrapRef.current, {
      kind: 'mermaid',
      getSvgMarkup: () => latestMermaid.current.svg,
      getSourceCode: () => latestMermaid.current.code,
      openLightbox: () => {
        if (!latestMermaid.current.svg) return;
        latestMermaid.current.onOpenLightbox({
          svgMarkup: latestMermaid.current.svg,
          alt: latestMermaid.current.alt,
          downloadName: 'mermaid-diagram.svg',
          kind: 'mermaid'
        });
      },
      toggleSource: () => setShowSource(prev => !prev),
      isShowingSource: () => latestMermaid.current.showSource
    });
  }, [staticExport, failed]);

  useEffect(() => {
    let cancelled = false;
    const cached = getCachedMermaidSvg(code, effectiveTheme);
    if (cached) {
      setSvg(cached);
      setFailed(false);
      return;
    }

    setFailed(false);
    void renderMermaidSvg(code, effectiveTheme)
      .then(rendered => {
        if (!cancelled) {
          setSvg(rendered);
          setFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [code, effectiveTheme]);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (ok) setCopied(true);
  };

  const openLightbox = () => {
    if (!svg) return;
    onOpenLightbox({
      svgMarkup: svg,
      alt: t('markdown.diagram.mermaidAlt'),
      downloadName: 'mermaid-diagram.svg',
      kind: 'mermaid'
    });
  };

  if (failed) {
    return (
      <div className="ui-rich-media-block ui-rich-media-block--fallback" data-testid="rich-mermaid-fallback">
        {!staticExport && (
          <div className="ui-rich-fallback-row">
            <span className="ui-rich-fallback-note">{t('markdown.diagram.mermaidFallback')}</span>
            <HoverTooltip content={copied ? t('markdown.diagram.copied') : t('markdown.diagram.copySource')}>
              <button
                type="button"
                onClick={() => void handleCopy()}
                className={`ui-rich-action-btn ${copied ? 'is-copied' : ''}`}
                aria-label={copied ? t('markdown.diagram.copied') : t('markdown.diagram.copySource')}
              >
                {copied ? <Check size={12} className="ui-icon-pop" /> : <Copy size={12} />}
                <span>{copied ? t('markdown.diagram.copied') : t('markdown.diagram.copySource')}</span>
              </button>
            </HoverTooltip>
          </div>
        )}
        <FramelessSourceBlock code={code} language="plain" themeMode={themeMode} />
      </div>
    );
  }

  if (staticExport) {
    return (
      <div className="ui-rich-media-block" data-testid="rich-mermaid-block">
        {svg ? (
          <div className="ui-rich-diagram-canvas">
            <div className="ui-rich-svg-stage ui-rich-mermaid-stage" dangerouslySetInnerHTML={{ __html: svg }} />
          </div>
        ) : (
          <div className="ui-rich-streaming-placeholder" data-testid="rich-mermaid-loading" role="status">
            <div className="ui-rich-streaming-head">
              <span className="ui-rich-streaming-dot" aria-hidden="true" />
              <span>{t('markdown.diagram.mermaidLoading')}</span>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div ref={wrapRef} className="ui-rich-media-block" data-testid="rich-mermaid-block">
      <div className="ui-rich-floating-actions">
        <HoverTooltip
          content={showSource ? t('markdown.diagram.toggleDiagramTooltip') : t('markdown.diagram.toggleSourceTooltip')}
        >
          <button
            type="button"
            onClick={() => setShowSource(prev => !prev)}
            className={`ui-rich-action-btn ${showSource ? 'is-active' : ''}`}
            aria-pressed={showSource}
            aria-label={showSource ? t('markdown.diagram.toggleDiagramTooltip') : t('markdown.diagram.toggleSourceTooltip')}
            data-testid="rich-mermaid-toggle-source"
          >
            {showSource ? <Eye size={12} /> : <Code2 size={12} />}
            <span>{showSource ? t('markdown.diagram.viewDiagram') : t('markdown.diagram.viewSource')}</span>
          </button>
        </HoverTooltip>
        <HoverTooltip content={copied ? t('markdown.diagram.copied') : t('markdown.diagram.copySource')}>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className={`ui-rich-action-btn ${copied ? 'is-copied' : ''}`}
            aria-label={copied ? t('markdown.diagram.copied') : t('markdown.diagram.copySource')}
          >
            {copied ? <Check size={12} className="ui-icon-pop" /> : <Copy size={12} />}
          </button>
        </HoverTooltip>
        {svg ? (
          <>
            <HoverTooltip content={t('markdown.diagram.downloadSvg')}>
              <button
                type="button"
                onClick={() => downloadSvgMarkup(svg, 'mermaid-diagram.svg')}
                className="ui-rich-action-btn"
                aria-label={t('markdown.diagram.downloadSvg')}
              >
                <Download size={12} />
              </button>
            </HoverTooltip>
            <HoverTooltip content={t('markdown.diagram.fullscreen')}>
              <button
                type="button"
                onClick={openLightbox}
                className="ui-rich-action-btn"
                aria-label={t('markdown.diagram.fullscreen')}
                data-testid="rich-mermaid-fullscreen"
              >
                <Maximize2 size={12} />
              </button>
            </HoverTooltip>
          </>
        ) : null}
      </div>
      {showSource ? (
        <FramelessSourceBlock code={code} language="plain" />
      ) : svg ? (
        <button
          type="button"
          onClick={openLightbox}
          className="ui-rich-diagram-canvas"
          aria-label={t('markdown.diagram.fullscreen')}
        >
          <div className="ui-rich-svg-stage ui-rich-mermaid-stage" dangerouslySetInnerHTML={{ __html: svg }} />
        </button>
      ) : (
        <div className="ui-rich-streaming-placeholder" data-testid="rich-mermaid-loading" role="status">
          <div className="ui-rich-streaming-head">
            <span className="ui-rich-streaming-dot" aria-hidden="true" />
            <span>{t('markdown.diagram.mermaidLoading')}</span>
          </div>
          <div className="ui-rich-streaming-bars" aria-hidden="true">
            <span className="ui-rich-streaming-bar ui-rich-streaming-bar--lg" />
            <span className="ui-rich-streaming-bar ui-rich-streaming-bar--md" />
          </div>
        </div>
      )}
    </div>
  );
});
