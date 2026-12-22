import { memo, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, Copy, Download, Pin, PinOff, X } from 'lucide-react';
import { useBi, useT } from '../i18n';
import { copyText } from '../session-context-menu';
import { exportTableAsCsv } from '../context-menu/table-export';
import {
  computeStickyFirstColMaxWidth,
  INITIAL_TABLE_SCROLL_METRICS,
  measureTableScrollMetrics,
  resolveTablePinTooltipKey,
  resolveTableStickyState,
  sameTableScrollMetrics,
  shouldWrapStickyFirstCol,
  updateTableScrollOffsets,
  type TableScrollMetrics
} from '../rich-markdown/table-sticky';
import { useMobileCoverStore } from './shell-mode';

/**
 * Fullscreen Table Viewer Cover (`z-[85]`):
 * Renders structured table data with sticky first column, horizontal + vertical scroll,
 * pinch-zoom support, Copy Markdown, and RFC-4180 CSV export.
 */
export const MobileTableViewer = memo(function MobileTableViewer() {
  const L = useBi();
  const t = useT();
  const payload = useMobileCoverStore(state => state.tableCover);
  const closeTableCover = useMobileCoverStore(state => state.closeTableCover);
  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const wrappedAtWidthRef = useRef<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [pinned, setPinned] = useState(true);
  const [metrics, setMetrics] = useState<TableScrollMetrics>(INITIAL_TABLE_SCROLL_METRICS);

  useEffect(() => {
    if (!payload) return;
    setCopied(false);
    setPinned(true);
    wrappedAtWidthRef.current = null;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeTableCover();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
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
  }, [payload]);

  if (!payload) return null;

  const stickyColMaxPx = computeStickyFirstColMaxWidth(metrics.containerWidth, true);
  const wrapDecision = shouldWrapStickyFirstCol({
    hasOverflowX: metrics.hasOverflowX,
    colCount: metrics.colCount,
    firstColWidth: metrics.firstColWidth,
    maxColWidth: stickyColMaxPx,
    prevWrappedAtWidth: wrappedAtWidthRef.current,
    containerWidth: metrics.containerWidth,
    pinned,
    staticExport: false
  });
  wrappedAtWidthRef.current = wrapDecision.wrappedAtWidth;
  const stickyState = resolveTableStickyState(metrics, pinned, false);
  const pinTooltip = t(resolveTablePinTooltipKey(stickyState, pinned));

  const handleCopy = async () => {
    const res = await copyText(payload.markdown);
    if (res.ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };

  const handleExportCsv = () => {
    exportTableAsCsv({ headers: payload.headers, rows: payload.rows });
  };

  return (
    <div
      data-testid="mobile-table-cover"
      role="dialog"
      aria-modal="true"
      aria-label={L('全屏表格查看器', 'Fullscreen table viewer')}
      className="ui-phone-cover absolute inset-0 z-[85] flex flex-col bg-canvas text-zinc-900"
    >
      <header className="ui-phone-topbar flex shrink-0 items-center justify-between border-b border-zinc-200 px-2">
        <button
          type="button"
          data-testid="mobile-table-cover-close"
          onClick={closeTableCover}
          aria-label={L('关闭全屏表格', 'Close fullscreen table')}
          className="grid h-11 w-11 place-items-center rounded-xl text-zinc-700 active:bg-zinc-100"
        >
          <X size={21}/>
        </button>
        <div className="min-w-0 flex-1 truncate px-2 text-center text-[15.5px] font-semibold">
          {payload.title || L(`表格 · ${payload.columnCount} 列`, `Table · ${payload.columnCount} cols`)}
        </div>
        <div className="flex items-center gap-0.5">
          {stickyState.canPin && (
            <button
              type="button"
              data-testid="mobile-table-cover-pin"
              aria-pressed={pinned}
              aria-label={pinTooltip}
              onClick={() => setPinned(prev => !prev)}
              className={`grid h-11 w-11 place-items-center rounded-xl active:bg-zinc-100 ${pinned ? 'bg-zinc-100/90 text-zinc-900' : 'text-zinc-500'}`}
            >
              {pinned ? <Pin size={18}/> : <PinOff size={18}/>}
            </button>
          )}
          <button
            type="button"
            data-testid="mobile-table-cover-csv"
            onClick={handleExportCsv}
            aria-label={L('导出 CSV', 'Export CSV')}
            className="grid h-11 w-11 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
          >
            <Download size={19}/>
          </button>
          <button
            type="button"
            data-testid="mobile-table-cover-copy"
            onClick={() => void handleCopy()}
            aria-label={copied ? L('已复制', 'Copied') : L('复制 Markdown', 'Copy Markdown')}
            className={`grid h-11 w-11 place-items-center rounded-xl active:bg-zinc-100 ${copied ? 'text-emerald-600' : 'text-zinc-600'}`}
          >
            {copied ? <Check size={19}/> : <Copy size={19}/>}
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col p-4 pb-[calc(var(--m-sab)+16px)]">
        <div
          className="ui-rich-table-wrap my-0 flex min-h-0 flex-1 flex-col"
          data-phone-table="true"
          data-sticky-cap="true"
          data-sticky-col={stickyState.stickyCol ? 'true' : undefined}
          data-sticky-head={stickyState.stickyHead ? 'true' : undefined}
          data-sticky-col-wrap={wrapDecision.wrap ? 'true' : undefined}
          data-scrolled-x={stickyState.showColShadow ? 'true' : undefined}
          data-scrolled-y={stickyState.showHeadShadow ? 'true' : undefined}
          style={{ '--ui-table-sticky-col-max': `${stickyColMaxPx}px` } as CSSProperties}
        >
          <div ref={scrollRef} className="markdown markdown-table-scroll min-h-0 flex-1">
            <table ref={tableRef}>
              {payload.headers.length > 0 && (
                <thead>
                  <tr>
                    {payload.headers.map((cell, idx) => (
                      <th
                        key={idx}
                        style={payload.alignments[idx] && payload.alignments[idx] !== 'none' ? { textAlign: payload.alignments[idx] } : undefined}
                      >
                        {cell}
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
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <p className="mt-3 shrink-0 text-[12px] text-zinc-400">
          {L('横屏可看到更多列 · 支持首列固定与表头吸顶', 'Rotate for more columns · Sticky header & first column supported')}
        </p>
      </div>
    </div>
  );
});
