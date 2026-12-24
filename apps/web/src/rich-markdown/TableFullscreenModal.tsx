import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components, type Options as ReactMarkdownOptions } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm, { type Options as RemarkGfmOptions } from 'remark-gfm';
import {
  Check,
  Code2,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  ImageDown,
  Loader2,
  Pin,
  PinOff,
  Table2,
  WrapText,
  X
} from 'lucide-react';
import { HoverTooltip } from '../HoverTooltip';
import { useT } from '../i18n';
import { copyText } from '../session-context-menu';
import { copyTableRich, exportTableAsCsv, exportTableAsPng } from '../context-menu/table-export';
import { parseFileLink } from '../file-preview-link';
import { isPdfFilePath } from '../paper-reading/paper-utils';
import { usePaperReadingAllowed } from '../paper-reading/paper-access';
import { useDockStore } from '../store';
import { useActiveShellMode, useTableViewerStore, type MobileTableCoverPayload } from '../mobile/shell-mode';
import { MathRenderer } from './MathRenderer';
import { hasRenderableMarkdownTable, remarkInlineRichSyntax, remarkSafeMath } from './remark-plugins';
import {
  computeStickyFirstColMaxWidth,
  INITIAL_TABLE_SCROLL_METRICS,
  measureTableScrollMetrics,
  resolveTablePinColTooltipKey,
  resolveTablePinHeadTooltipKey,
  resolveTableStickyState,
  sameTableScrollMetrics,
  shouldWrapStickyFirstCol,
  updateTableScrollOffsets,
  type TableScrollMetrics
} from './table-sticky';

type ViewerRemarkPluginsProp = NonNullable<ReactMarkdownOptions['remarkPlugins']>;
const VIEWER_REMARK_GFM_OPTIONS: Readonly<RemarkGfmOptions> = { singleTilde: false };
const viewerRemarkPlugins: ViewerRemarkPluginsProp = [
  [remarkGfm, VIEWER_REMARK_GFM_OPTIONS],
  remarkSafeMath,
  remarkBreaks,
  remarkInlineRichSyntax
];
const viewerUrlTransform = (url: string) => (/^file:/i.test(url) ? url : defaultUrlTransform(url));

function FallbackStructuredTable({
  payload,
  tableRef
}: {
  payload: MobileTableCoverPayload;
  tableRef: RefObject<HTMLTableElement | null>;
}) {
  const renderCellLines = (cell: string) => {
    const parts = cell.split('\n');
    if (parts.length <= 1) return cell;
    return parts.map((line, idx) => (
      <span key={idx}>
        {idx > 0 ? <br /> : null}
        {line}
      </span>
    ));
  };

  return (
    <table ref={tableRef}>
      {payload.headers.length > 0 && (
        <thead>
          <tr>
            {payload.headers.map((cell, idx) => (
              <th
                key={idx}
                style={payload.alignments[idx] && payload.alignments[idx] !== 'none' ? { textAlign: payload.alignments[idx] } : undefined}
              >
                {renderCellLines(cell)}
              </th>
            ))}
          </tr>
        </thead>
      )}
      <tbody>
        {payload.rows.map((row, rowIdx) => (
          <tr key={rowIdx}>
            {row.map((cell, colIdx) => (
              <td
                key={colIdx}
                style={payload.alignments[colIdx] && payload.alignments[colIdx] !== 'none' ? { textAlign: payload.alignments[colIdx] } : undefined}
              >
                {renderCellLines(cell)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Unified Fullscreen / Widescreen Markdown Table Viewer (`z-[85]`):
 * - Serves both Desktop (near-fullscreen `.ui-overlay` + `.ui-dialog` modal with backdrop click + Esc)
 *   and PhoneShell (full-bleed safe-area cover with zero 420px cap).
 * - Renders normalized GFM Markdown directly via ReactMarkdown (preserving inline code, bold, links,
 *   `<mark>`, `<kbd>`, KaTeX math, `<br>` line breaks, and workspace file links) with structured fallback.
 * - Independent Sticky Header & Sticky First Column controls, cell-wrap toggle, and Copy / CSV / XLSX / PNG exports.
 */
export const TableFullscreenModal = memo(function TableFullscreenModal({
  payloadOverride,
  onCloseOverride
}: {
  /** Optional explicit payload for deterministic unit/SSR testing. */
  payloadOverride?: MobileTableCoverPayload | null;
  onCloseOverride?: () => void;
} = {}) {
  const t = useT();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const paperReadingAllowed = usePaperReadingAllowed();
  const storePayload = useTableViewerStore(state => state.tableCover);
  const storeClose = useTableViewerStore(state => state.closeTableCover);
  const payload = payloadOverride !== undefined ? payloadOverride : storePayload;
  const closeTableCover = onCloseOverride ?? storeClose;

  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const wrappedAtWidthRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);

  const [copiedMode, setCopiedMode] = useState<'none' | 'rich' | 'md'>('none');
  const [exportingPng, setExportingPng] = useState(false);
  const [pinHead, setPinHead] = useState(true);
  const [pinCol, setPinCol] = useState(true);
  const [wrapCells, setWrapCells] = useState(false);
  const [metrics, setMetrics] = useState<TableScrollMetrics>(INITIAL_TABLE_SCROLL_METRICS);

  const scheduleResetCopied = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedMode('none');
      copyTimerRef.current = undefined;
    }, 1_600);
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined && typeof window !== 'undefined') {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!payload) return;
    const prevFocused = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    setCopiedMode('none');
    setExportingPng(false);
    setPinHead(true);
    setPinCol(true);
    setWrapCells(false);
    wrappedAtWidthRef.current = null;

    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => dialogRef.current?.focus({ preventScroll: true }));
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeTableCover();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (prevFocused && typeof prevFocused.focus === 'function') {
        prevFocused.focus({ preventScroll: true });
      }
    };
  }, [closeTableCover, payload]);

  useEffect(() => {
    if (!payload) return;
    const sc = scrollRef.current;
    if (!sc) return;

    const syncLayout = () => {
      const next = measureTableScrollMetrics(sc, tableRef.current);
      setMetrics(prev => (sameTableScrollMetrics(prev, next) ? prev : next));
    };
    const syncScroll = () => {
      setMetrics(prev => updateTableScrollOffsets(prev, sc));
    };

    syncLayout();
    const rafId = typeof window !== 'undefined' ? window.requestAnimationFrame(syncLayout) : undefined;
    sc.addEventListener('scroll', syncScroll, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncLayout);
      ro.observe(sc);
      if (tableRef.current) ro.observe(tableRef.current);
    }
    return () => {
      if (rafId !== undefined && typeof window !== 'undefined') window.cancelAnimationFrame(rafId);
      sc.removeEventListener('scroll', syncScroll);
      ro?.disconnect();
    };
  }, [payload, wrapCells, isPhoneShell]);

  const sessionId = payload?.sessionId;
  const markdownComponents = useMemo<Components>(() => ({
    table({ children }) {
      return <table ref={tableRef}>{children}</table>;
    },
    a({ href, children }) {
      const parsed = href ? parseFileLink(href) : undefined;
      if (parsed && sessionId) {
        const isPdf = isPdfFilePath(parsed.path);
        if (isPdf && !paperReadingAllowed) {
          return (
            <span className="inline-flex max-w-full items-baseline gap-1 rounded px-1 py-0.5 text-left align-baseline font-medium text-zinc-500">
              <FileText size={12} className="relative top-[1px] shrink-0 opacity-70" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
            </span>
          );
        }
        return (
          <HoverTooltip content={parsed.path}>
            <button
              type="button"
              onClick={() => {
                if (isPdf) {
                  useDockStore.getState().openPaperReader({
                    sessionId,
                    filePath: parsed.path
                  });
                } else {
                  useDockStore.getState().openFilePreview({
                    sessionId,
                    filePath: parsed.path,
                    startLine: parsed.startLine,
                    endLine: parsed.endLine
                  });
                }
                closeTableCover();
              }}
              className="inline-flex max-w-full items-baseline gap-1 rounded px-1 py-0.5 text-left align-baseline font-medium text-link underline decoration-link/40 underline-offset-2 transition-colors hover:bg-blue-50/70 hover:decoration-link"
            >
              <FileText size={12} className="relative top-[1px] shrink-0 opacity-70" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
            </button>
          </HoverTooltip>
        );
      }
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-link underline decoration-link/40 underline-offset-2 hover:decoration-link"
        >
          {children}
        </a>
      );
    },
    code({ children }) {
      return (
        <code className="ui-inline-code rounded bg-zinc-100 px-[.32rem] py-[.12rem] font-mono text-[.9em] text-zinc-800">
          {children}
        </code>
      );
    },
    div({ node: _node, children, ...rest }) {
      const attrs = rest as Record<string, unknown>;
      if (attrs['data-math-block'] && typeof attrs['data-math-expr'] === 'string') {
        return <MathRenderer expr={attrs['data-math-expr']} displayMode />;
      }
      return <div {...rest}>{children}</div>;
    },
    span({ node: _node, children, ...rest }) {
      const attrs = rest as Record<string, unknown>;
      if (attrs['data-math-inline'] && typeof attrs['data-math-expr'] === 'string') {
        return <MathRenderer expr={attrs['data-math-expr']} />;
      }
      if (attrs['data-math-block'] && typeof attrs['data-math-expr'] === 'string') {
        return <MathRenderer expr={attrs['data-math-expr']} displayMode inlineContainer />;
      }
      return <span {...rest}>{children}</span>;
    },
    input({ node: _node, type, checked, ...rest }) {
      if (type === 'checkbox') {
        return (
          <span
            className="ui-md-checkbox"
            data-checked={checked ? 'true' : 'false'}
            role="checkbox"
            aria-checked={Boolean(checked)}
            aria-readonly="true"
          >
            {checked ? <Check size={11} strokeWidth={2.8} aria-hidden="true" /> : null}
          </span>
        );
      }
      return <input type={type} checked={checked} {...rest} />;
    }
  }), [closeTableCover, paperReadingAllowed, sessionId]);

  if (!payload) return null;

  const canRenderRichMarkdown = hasRenderableMarkdownTable(payload.richMarkdown);
  const effectiveCols = metrics.colCount || payload.columnCount || payload.headers.length;
  const effectiveRows = metrics.rowCount || payload.rowCount || payload.rows.length;
  const dimsLabel = effectiveCols > 0 && effectiveRows > 0
    ? t('markdown.table.dimsMeta', { cols: effectiveCols, rows: effectiveRows })
    : effectiveCols > 0
      ? t('markdown.table.colsMeta', { cols: effectiveCols })
      : '';

  const stickyColMaxPx = computeStickyFirstColMaxWidth(metrics.containerWidth, isPhoneShell, true);
  const wrapDecision = wrapCells
    ? { wrap: false, wrappedAtWidth: null }
    : shouldWrapStickyFirstCol({
        hasOverflowX: metrics.hasOverflowX,
        colCount: metrics.colCount,
        firstColWidth: metrics.firstColWidth,
        maxColWidth: stickyColMaxPx,
        prevWrappedAtWidth: wrappedAtWidthRef.current,
        containerWidth: metrics.containerWidth,
        pinned: pinCol,
        staticExport: false
      });
  wrappedAtWidthRef.current = wrapDecision.wrappedAtWidth;
  const stickyState = resolveTableStickyState(metrics, { pinCol, pinHead }, false);

  const pinColTooltip = t(resolveTablePinColTooltipKey(pinCol));
  const pinHeadTooltip = t(resolveTablePinHeadTooltipKey(pinHead, false));
  const wrapTooltip = t(wrapCells ? 'markdown.table.viewerNoWrapTooltip' : 'markdown.table.viewerWrapTooltip');

  const handleCopyRich = async () => {
    const res = await copyTableRich({
      headers: payload.headers,
      rows: payload.rows,
      alignments: payload.alignments
    });
    if (res.ok) {
      setCopiedMode('rich');
      scheduleResetCopied();
    }
  };

  const handleCopyMarkdown = async () => {
    const res = await copyText(payload.markdown);
    if (res.ok) {
      setCopiedMode('md');
      scheduleResetCopied();
    }
  };

  const handleExportCsv = () => {
    exportTableAsCsv({ headers: payload.headers, rows: payload.rows });
  };

  const handleExportXlsx = async () => {
    try {
      const { exportTableAsXlsx } = await import('../context-menu/table-export-xlsx');
      exportTableAsXlsx({
        headers: payload.headers,
        rows: payload.rows,
        alignments: payload.alignments
      });
    } catch {
      // Export errors are silent here to avoid crashing the viewer
    }
  };

  const handleExportPng = async () => {
    const tbl = tableRef.current;
    if (!tbl || exportingPng) return;
    setExportingPng(true);
    try {
      await exportTableAsPng(tbl);
    } finally {
      setExportingPng(false);
    }
  };

  const tableContent = (
    <div
      className="ui-rich-table-wrap"
      data-testid="table-viewer-wrap"
      data-table-viewer="true"
      data-phone-table={isPhoneShell ? 'true' : undefined}
      data-wrap-cells={wrapCells ? 'true' : undefined}
      data-overflow-x={metrics.hasOverflowX ? 'true' : undefined}
      data-overflow-y={metrics.hasOverflowY ? 'true' : undefined}
      data-at-end-x={metrics.atScrollEndX ? 'true' : undefined}
      data-at-end-y={metrics.atScrollEndY ? 'true' : undefined}
      data-sticky-col={stickyState.stickyCol ? 'true' : undefined}
      data-sticky-head={stickyState.stickyHead ? 'true' : undefined}
      data-sticky-col-wrap={wrapDecision.wrap ? 'true' : undefined}
      data-scrolled-x={stickyState.showColShadow ? 'true' : undefined}
      data-scrolled-y={stickyState.showHeadShadow ? 'true' : undefined}
      style={{ '--ui-table-sticky-col-max': `${stickyColMaxPx}px` } as CSSProperties}
    >
      <div className="ui-rich-table-stage">
        <div
          ref={scrollRef}
          data-testid="table-viewer-scroll"
          className="markdown markdown-table-scroll"
        >
          {canRenderRichMarkdown ? (
            <ReactMarkdown
              remarkPlugins={viewerRemarkPlugins}
              urlTransform={viewerUrlTransform}
              components={markdownComponents}
            >
              {payload.richMarkdown!}
            </ReactMarkdown>
          ) : (
            <FallbackStructuredTable payload={payload} tableRef={tableRef} />
          )}
        </div>
      </div>
    </div>
  );

  if (isPhoneShell) {
    return (
      <div
        ref={dialogRef}
        tabIndex={-1}
        data-testid="mobile-table-cover"
        data-table-fullscreen-modal="true"
        role="dialog"
        aria-modal="true"
        aria-label={t('markdown.table.viewerAriaLabel')}
        className="ui-phone-cover fixed inset-0 z-[85] flex flex-col bg-canvas text-zinc-900 outline-none"
      >
        <header className="ui-phone-topbar flex shrink-0 items-center justify-between border-b border-zinc-200 px-2">
          <button
            type="button"
            data-testid="mobile-table-cover-close"
            onClick={closeTableCover}
            aria-label={t('markdown.table.viewerClose')}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-700 active:bg-zinc-100"
          >
            <X size={21} />
          </button>
          <div className="min-w-0 flex-1 truncate px-2 text-center text-[15px] font-semibold tabular-nums">
            {payload.title || dimsLabel || t('markdown.table.viewerTitle')}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              data-testid="table-viewer-wrap-toggle"
              aria-pressed={wrapCells}
              aria-label={wrapTooltip}
              onClick={() => setWrapCells(prev => !prev)}
              className={`grid h-11 w-10 place-items-center rounded-xl active:bg-zinc-100 ${wrapCells ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-600'}`}
            >
              <WrapText size={18} />
            </button>
            <button
              type="button"
              data-testid="mobile-table-cover-csv"
              onClick={handleExportCsv}
              aria-label={t('markdown.table.viewerExportCsv')}
              className="grid h-11 w-10 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
            >
              <Download size={18} />
            </button>
            <button
              type="button"
              data-testid="mobile-table-cover-copy"
              onClick={() => void handleCopyMarkdown()}
              aria-label={copiedMode === 'md' ? t('markdown.table.copied') : t('markdown.table.viewerCopyMdTooltip')}
              className={`grid h-11 w-10 place-items-center rounded-xl active:bg-zinc-100 ${copiedMode === 'md' ? 'text-emerald-600' : 'text-zinc-600'}`}
            >
              {copiedMode === 'md' ? <Check size={18} /> : <Copy size={18} />}
            </button>
          </div>
        </header>
        {stickyState.canPin && (
          <div className="flex shrink-0 items-center gap-1.5 border-b border-zinc-200/75 bg-canvas px-3 py-1.5">
            {stickyState.supportsStickyHead && (
              <button
                type="button"
                data-testid="table-viewer-pin-head"
                aria-pressed={pinHead}
                aria-label={pinHeadTooltip}
                onClick={() => setPinHead(prev => !prev)}
                className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[12px] font-medium active:bg-zinc-100 ${pinHead ? 'border-zinc-300 bg-zinc-100 text-zinc-900' : 'border-transparent text-zinc-500'}`}
              >
                {pinHead ? <Pin size={12} /> : <PinOff size={12} />}
                <span>{t('markdown.table.pinHeadShort')}</span>
              </button>
            )}
            {stickyState.supportsStickyCol && (
              <button
                type="button"
                data-testid="table-viewer-pin-col"
                aria-pressed={pinCol}
                aria-label={pinColTooltip}
                onClick={() => setPinCol(prev => !prev)}
                className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[12px] font-medium active:bg-zinc-100 ${pinCol ? 'border-zinc-300 bg-zinc-100 text-zinc-900' : 'border-transparent text-zinc-500'}`}
              >
                {pinCol ? <Pin size={12} /> : <PinOff size={12} />}
                <span>{t('markdown.table.pinColShort')}</span>
              </button>
            )}
          </div>
        )}
        <div className="flex min-h-0 flex-1 flex-col pb-[calc(var(--m-sab)+10px)]">
          {tableContent}
          <p className="mt-2 shrink-0 px-4 text-[11.5px] text-zinc-400">
            {t('markdown.table.viewerMobileHint')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="table-fullscreen-overlay"
      onClick={event => {
        if (event.target === event.currentTarget) closeTableCover();
      }}
      className="ui-overlay fixed inset-0 z-[85] flex items-center justify-center bg-scrim/45 p-3 sm:p-5 dark:bg-scrim/65"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t('markdown.table.viewerAriaLabel')}
        data-testid="table-fullscreen-modal"
        data-table-fullscreen-modal="true"
        className="ui-dialog flex h-[min(92dvh,960px)] w-full max-w-[min(96vw,1480px)] flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-canvas text-zinc-900 shadow-2xl outline-none"
      >
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-surface/60 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-zinc-200 bg-canvas text-zinc-600">
              <Table2 size={14} aria-hidden="true" />
            </span>
            <h2 className="m-0 truncate text-[14.5px] font-semibold tracking-tight text-zinc-900">
              {payload.title || t('markdown.table.viewerTitle')}
            </h2>
            {dimsLabel && (
              <span className="shrink-0 rounded-md border border-zinc-200 bg-canvas px-2 py-0.5 text-[11.5px] font-medium tabular-nums text-zinc-500">
                {dimsLabel}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {stickyState.supportsStickyHead && (
              <HoverTooltip content={pinHeadTooltip}>
                <button
                  type="button"
                  data-testid="table-viewer-pin-head"
                  aria-pressed={pinHead}
                  aria-label={pinHeadTooltip}
                  onClick={() => setPinHead(prev => !prev)}
                  className={`ui-rich-action-btn ${pinHead ? 'is-active' : ''}`}
                >
                  {pinHead ? <Pin size={12} /> : <PinOff size={12} />}
                  <span>{t('markdown.table.pinHeadShort')}</span>
                </button>
              </HoverTooltip>
            )}
            {stickyState.supportsStickyCol && (
              <HoverTooltip content={pinColTooltip}>
                <button
                  type="button"
                  data-testid="table-viewer-pin-col"
                  aria-pressed={pinCol}
                  aria-label={pinColTooltip}
                  onClick={() => setPinCol(prev => !prev)}
                  className={`ui-rich-action-btn ${pinCol ? 'is-active' : ''}`}
                >
                  {pinCol ? <Pin size={12} /> : <PinOff size={12} />}
                  <span>{t('markdown.table.pinColShort')}</span>
                </button>
              </HoverTooltip>
            )}
            <HoverTooltip content={wrapTooltip}>
              <button
                type="button"
                data-testid="table-viewer-wrap-toggle"
                aria-pressed={wrapCells}
                aria-label={wrapTooltip}
                onClick={() => setWrapCells(prev => !prev)}
                className={`ui-rich-action-btn ${wrapCells ? 'is-active' : ''}`}
              >
                <WrapText size={12} />
                <span>{t('markdown.table.viewerWrap')}</span>
              </button>
            </HoverTooltip>
            <span className="mx-1 h-4 w-px bg-zinc-200" aria-hidden="true" />
            <HoverTooltip content={copiedMode === 'rich' ? t('markdown.table.copied') : t('markdown.table.viewerCopyRichTooltip')}>
              <button
                type="button"
                data-testid="table-viewer-copy-rich"
                aria-label={copiedMode === 'rich' ? t('markdown.table.copied') : t('markdown.table.viewerCopyRichTooltip')}
                onClick={() => void handleCopyRich()}
                className={`ui-rich-action-btn ${copiedMode === 'rich' ? 'is-copied' : ''}`}
              >
                {copiedMode === 'rich' ? <Check size={12} className="ui-icon-pop" /> : <Copy size={12} />}
                <span>{copiedMode === 'rich' ? t('markdown.table.copied') : t('markdown.table.viewerCopyRich')}</span>
              </button>
            </HoverTooltip>
            <HoverTooltip content={copiedMode === 'md' ? t('markdown.table.copied') : t('markdown.table.viewerCopyMdTooltip')}>
              <button
                type="button"
                data-testid="table-viewer-copy-md"
                aria-label={copiedMode === 'md' ? t('markdown.table.copied') : t('markdown.table.viewerCopyMdTooltip')}
                onClick={() => void handleCopyMarkdown()}
                className={`ui-rich-action-btn ${copiedMode === 'md' ? 'is-copied' : ''}`}
              >
                {copiedMode === 'md' ? <Check size={12} className="ui-icon-pop" /> : <Code2 size={12} />}
                <span>{copiedMode === 'md' ? t('markdown.table.copied') : t('markdown.table.viewerCopyMd')}</span>
              </button>
            </HoverTooltip>
            <HoverTooltip content={t('markdown.table.viewerExportCsv')}>
              <button
                type="button"
                data-testid="table-viewer-export-csv"
                aria-label={t('markdown.table.viewerExportCsv')}
                onClick={handleExportCsv}
                className="ui-rich-action-btn"
              >
                <Download size={12} />
                <span>CSV</span>
              </button>
            </HoverTooltip>
            <HoverTooltip content={t('markdown.table.viewerExportXlsx')}>
              <button
                type="button"
                data-testid="table-viewer-export-xlsx"
                aria-label={t('markdown.table.viewerExportXlsx')}
                onClick={() => void handleExportXlsx()}
                className="ui-rich-action-btn"
              >
                <FileSpreadsheet size={12} />
                <span>XLSX</span>
              </button>
            </HoverTooltip>
            <HoverTooltip content={t('markdown.table.viewerExportPng')}>
              <button
                type="button"
                data-testid="table-viewer-export-png"
                disabled={exportingPng}
                aria-label={exportingPng ? t('markdown.table.viewerExportingPng') : t('markdown.table.viewerExportPng')}
                onClick={() => void handleExportPng()}
                className="ui-rich-action-btn disabled:opacity-50"
              >
                {exportingPng ? <Loader2 size={12} className="animate-spin" /> : <ImageDown size={12} />}
                <span>{exportingPng ? t('markdown.table.viewerExportingPng') : 'PNG'}</span>
              </button>
            </HoverTooltip>
            <span className="mx-1 h-4 w-px bg-zinc-200" aria-hidden="true" />
            <HoverTooltip content={t('markdown.table.viewerCloseEsc')}>
              <button
                type="button"
                data-testid="table-viewer-close"
                aria-label={t('markdown.table.viewerClose')}
                onClick={closeTableCover}
                className="ui-rich-action-btn"
              >
                <X size={15} />
              </button>
            </HoverTooltip>
          </div>
        </header>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 pt-2 pb-1">
          {tableContent}
        </div>
        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-zinc-200/75 bg-surface/40 px-4 py-1.5 text-[11.5px] text-zinc-500">
          <span>{t('markdown.table.viewerDesktopHint')}</span>
          {dimsLabel && <span className="tabular-nums text-zinc-400">{dimsLabel}</span>}
        </footer>
      </div>
    </div>
  );
});

export default TableFullscreenModal;
