import { memo, useEffect, useState } from 'react';
import { Check, Copy, Download, X } from 'lucide-react';
import { useBi } from '../i18n';
import { copyText } from '../session-context-menu';
import { exportTableAsCsv } from '../context-menu/table-export';
import { useMobileCoverStore } from './shell-mode';

/**
 * Fullscreen Table Viewer Cover (`z-[85]`):
 * Renders structured table data with sticky first column, horizontal + vertical scroll,
 * pinch-zoom support, Copy Markdown, and RFC-4180 CSV export.
 */
export const MobileTableViewer = memo(function MobileTableViewer() {
  const L = useBi();
  const payload = useMobileCoverStore(state => state.tableCover);
  const closeTableCover = useMobileCoverStore(state => state.closeTableCover);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!payload) return;
    setCopied(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeTableCover();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeTableCover, payload]);

  if (!payload) return null;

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
      <div className="min-h-0 flex-1 overflow-auto p-4 pb-[calc(var(--m-sab)+24px)]">
        <div className="ui-rich-table-wrap" data-phone-table="true">
          <div className="markdown markdown-table-scroll">
            <table>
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
        <p className="mt-3 text-[12px] text-zinc-400">
          {L('横屏可看到更多列 · 支持双指缩放与首列固定', 'Rotate for more columns · Pinch-zoom & sticky first column supported')}
        </p>
      </div>
    </div>
  );
});
