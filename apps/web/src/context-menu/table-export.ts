import { copyText, type CopyResult } from '../session-context-menu';
import {
  canCopyImageToClipboard,
  copyPngBlobToClipboard,
  downloadPngBlob,
  rasterizeShareCardToBlob,
  type CopyImageResult
} from '../trace-image-rasterize';

export type TableColumnAlignment = 'left' | 'center' | 'right' | 'none';

export interface ExtractedTableData {
  headers: string[];
  rows: string[][];
  alignments: TableColumnAlignment[];
  colCount: number;
  /** 数据行数（不含表头；若仅有一行无表头则等于 1）。 */
  dataRowCount: number;
  /** 总行数（含表头）。 */
  totalRowCount: number;
  /** 若右键落在某个单元格内，保存该单元格文本。 */
  activeCellText?: string;
  /** 高保真 GFM Markdown 表格源码（优先原始 Markdown，否则按 DOM 对齐重建）。 */
  markdown: string;
}

function normalizeCellText(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim();
}

function readCellAlignment(cell: Element): TableColumnAlignment {
  const htmlEl = cell as HTMLElement;
  const styleAlign = htmlEl.style?.textAlign?.trim().toLowerCase();
  const attrAlign = cell.getAttribute('align')?.trim().toLowerCase();
  const inlineStyle = cell.getAttribute('style') ?? '';
  const styleMatch = /text-align\s*:\s*(left|center|right)/i.exec(inlineStyle)?.[1]?.toLowerCase();
  const resolved = styleAlign || attrAlign || styleMatch || '';
  if (resolved === 'center' || resolved === 'right' || resolved === 'left') return resolved;
  return 'none';
}

function readRowCells(tr: Element): { cells: string[]; alignments: TableColumnAlignment[]; allTh: boolean } {
  const cellEls = Array.from(tr.children).filter(el => el.tagName === 'TH' || el.tagName === 'TD');
  const cells = cellEls.map(el => normalizeCellText(el.textContent));
  const alignments = cellEls.map(readCellAlignment);
  const allTh = cellEls.length > 0 && cellEls.every(el => el.tagName === 'TH');
  return { cells, alignments, allTh };
}

function padRow(row: readonly string[], colCount: number): string[] {
  const out = row.slice(0, colCount);
  while (out.length < colCount) out.push('');
  return out;
}

function alignmentDivider(align: TableColumnAlignment): string {
  if (align === 'center') return ':---:';
  if (align === 'right') return '---:';
  if (align === 'left') return ':---';
  return '---';
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n+/g, '<br/>');
}

export function serializeTableDataToMarkdown(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  alignments: readonly TableColumnAlignment[] = []
): string {
  const colCount = Math.max(headers.length, ...rows.map(r => r.length), 0);
  if (colCount === 0) return '';
  const effectiveHeaders = headers.length > 0 ? padRow(headers, colCount) : padRow(rows[0] ?? [], colCount);
  const effectiveBody = headers.length > 0 ? rows : rows.slice(1);
  const divider = Array.from({ length: colCount }, (_, i) => alignmentDivider(alignments[i] ?? 'none'));
  const formatLine = (cells: readonly string[]) =>
    `| ${padRow(cells, colCount).map(escapeMarkdownCell).join(' | ')} |`;
  return [
    formatLine(effectiveHeaders),
    `| ${divider.join(' | ')} |`,
    ...effectiveBody.map(formatLine)
  ].join('\n');
}

/**
 * 统一从渲染后的 `<table>` DOM 抽取表头、数据行、列对齐与当前命中单元格文本，
 * 供单元格复制、HTML+TSV 双格式复制、Markdown 复制、CSV 与 XLSX 导出共享。
 */
export function extractTableData(
  tableEl: HTMLTableElement,
  rawMarkdown?: string,
  targetEl?: Element | null
): ExtractedTableData {
  const thead = Array.from(tableEl.children).find(el => el.tagName === 'THEAD') ?? null;
  const tbody = Array.from(tableEl.children).find(el => el.tagName === 'TBODY') ?? null;
  const theadRows = thead ? Array.from(thead.querySelectorAll('tr')) : [];
  const theadRowSet = new Set(theadRows);

  let headers: string[] = [];
  let alignments: TableColumnAlignment[] = [];
  const rows: string[][] = [];

  if (theadRows.length > 0) {
    const parsed = readRowCells(theadRows[0]!);
    headers = parsed.cells;
    alignments = parsed.alignments;
  }

  const bodyRowEls = tbody
    ? Array.from(tbody.querySelectorAll('tr'))
    : Array.from(tableEl.querySelectorAll('tr')).filter(tr => !theadRowSet.has(tr));

  for (const tr of bodyRowEls) {
    const parsed = readRowCells(tr);
    if (parsed.cells.length === 0) continue;
    if (headers.length === 0 && parsed.allTh) {
      headers = parsed.cells;
      alignments = parsed.alignments;
      continue;
    }
    if (alignments.length === 0 || alignments.every(a => a === 'none')) {
      if (parsed.alignments.some(a => a !== 'none')) {
        alignments = parsed.alignments;
      }
    }
    rows.push(parsed.cells);
  }

  const colCount = Math.max(headers.length, ...rows.map(r => r.length), 0);
  const normalizedHeaders = headers.length > 0 ? padRow(headers, colCount) : [];
  const normalizedRows = rows.map(r => padRow(r, colCount));
  const normalizedAlignments: TableColumnAlignment[] = Array.from(
    { length: colCount },
    (_, idx) => alignments[idx] ?? 'none'
  );

  let activeCellText: string | undefined;
  const cellEl = targetEl?.closest?.('td, th') ?? null;
  if (cellEl && tableEl.contains(cellEl)) {
    activeCellText = normalizeCellText(cellEl.textContent);
  }

  const markdown = rawMarkdown?.trim()
    || serializeTableDataToMarkdown(normalizedHeaders, normalizedRows, normalizedAlignments);

  const totalRowCount = (normalizedHeaders.length > 0 ? 1 : 0) + normalizedRows.length;
  const dataRowCount = normalizedRows.length;

  return {
    headers: normalizedHeaders,
    rows: normalizedRows,
    alignments: normalizedAlignments,
    colCount,
    dataRowCount,
    totalRowCount,
    ...(activeCellText !== undefined ? { activeCellText } : {}),
    markdown
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 生成极简语义化 HTML `<table>`（保留表头与列对齐，彻底剔除 Tailwind 类名与 hover 样式），
 * 粘贴到 Excel / 飞书电子表格 / Numbers / Google Sheets 时可完美识别行列单元格。
 */
export function serializeTableToCleanHtml(data: Pick<ExtractedTableData, 'headers' | 'rows' | 'alignments'>): string {
  const alignAttr = (idx: number) => {
    const align = data.alignments[idx];
    return align && align !== 'none' ? ` style="text-align:${align}"` : '';
  };
  const cellHtml = (text: string) => escapeHtml(text).replace(/\n/g, '<br/>');

  const headHtml = data.headers.length > 0
    ? `<thead><tr>${data.headers.map((cell, i) => `<th${alignAttr(i)}>${cellHtml(cell)}</th>`).join('')}</tr></thead>`
    : '';
  const bodyHtml = data.rows.length > 0
    ? `<tbody>${data.rows.map(row => `<tr>${row.map((cell, i) => `<td${alignAttr(i)}>${cellHtml(cell)}</td>`).join('')}</tr>`).join('')}</tbody>`
    : '';
  return `<table>${headHtml}${bodyHtml}</table>`;
}

function escapeTsvField(field: string): string {
  if (/[\t\r\n"]/.test(field)) {
    return `"${field.replace(/"/g, '""')}"`;
  }
  return field;
}

/**
 * 序列化标准 TSV（`\t` 分列、`\n` 分行），粘贴到代码编辑器、终端与电子表格均清爽规整。
 */
export function serializeTableToTsv(data: Pick<ExtractedTableData, 'headers' | 'rows'>): string {
  const allRows: string[][] = [];
  if (data.headers.length > 0) allRows.push(data.headers);
  allRows.push(...data.rows);
  return allRows.map(row => row.map(escapeTsvField).join('\t')).join('\n');
}

/**
 * HTML + TSV 双格式复制表格：
 * - 安全上下文优先 `ClipboardItem({ 'text/html', 'text/plain' })`；
 * - 局域网非 HTTPS 优先离屏选中干净 `<table>` 调 `document.execCommand('copy')`（可保留 HTML 表格粘贴）；
 * - 最终回落 `copyText(tsv)` 三级降级。
 */
export async function copyTableRich(data: Pick<ExtractedTableData, 'headers' | 'rows' | 'alignments'>): Promise<CopyResult> {
  const html = serializeTableToCleanHtml(data);
  const tsv = serializeTableToTsv(data);

  if (
    typeof navigator !== 'undefined'
    && typeof navigator.clipboard?.write === 'function'
    && typeof ClipboardItem !== 'undefined'
  ) {
    try {
      const item = new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([tsv], { type: 'text/plain' })
      });
      await navigator.clipboard.write([item]);
      return { ok: true, method: 'clipboard' };
    } catch {
      // 回退至离屏 HTML execCommand
    }
  }

  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    const host = document.createElement('div');
    host.style.position = 'fixed';
    host.style.left = '-99999px';
    host.style.top = '0';
    host.style.opacity = '0';
    host.style.pointerEvents = 'none';
    host.innerHTML = html;
    document.body.appendChild(host);

    const selection = window.getSelection();
    const prevRanges: Range[] = [];
    if (selection) {
      for (let i = 0; i < selection.rangeCount; i++) {
        prevRanges.push(selection.getRangeAt(i).cloneRange());
      }
    }

    try {
      const tableNode = host.firstElementChild;
      if (selection && tableNode) {
        const range = document.createRange();
        range.selectNode(tableNode);
        selection.removeAllRanges();
        selection.addRange(range);
        const copied = document.execCommand('copy');
        if (copied) return { ok: true, method: 'execCommand' };
      }
    } catch {
      // 回落纯文本 TSV
    } finally {
      if (selection) {
        selection.removeAllRanges();
        for (const r of prevRanges) selection.addRange(r);
      }
      host.remove();
    }
  }

  return copyText(tsv);
}

function escapeCsvField(field: string): string {
  // RFC 4180：含逗号、双引号、CR、LF 时双写引号并包裹；默认不对 `-12%`/`+5ms` 破坏性加前缀。
  if (/[,"\r\n]/.test(field)) {
    return `"${field.replace(/"/g, '""')}"`;
  }
  return field;
}

/** RFC 4180 CSV 序列化（`\r\n` 行尾）。 */
export function serializeTableToCsv(data: Pick<ExtractedTableData, 'headers' | 'rows'>): string {
  const allRows: string[][] = [];
  if (data.headers.length > 0) allRows.push(data.headers);
  allRows.push(...data.rows);
  return allRows.map(row => row.map(escapeCsvField).join(',')).join('\r\n');
}

/** 带 UTF-8 BOM (`\uFEFF`) 的 CSV Blob，确保 macOS / Windows Excel 双击中文零乱码。 */
export function createTableCsvBlob(data: Pick<ExtractedTableData, 'headers' | 'rows'>): Blob {
  const csv = serializeTableToCsv(data);
  return new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
}

export function formatTableExportTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof URL === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2_000);
}

export function exportTableAsCsv(
  data: Pick<ExtractedTableData, 'headers' | 'rows'>,
  filename = `agentdock-table-${formatTableExportTimestamp()}.csv`
): void {
  const blob = createTableCsvBlob(data);
  triggerBlobDownload(blob, filename);
}

/**
 * 离屏静态舞台构建 + 光栅化表格为高清 PNG（彻底解决宽表 `.markdown-table-scroll` 横向滚动裁切问题）：
 * - 继承当前 `data-theme` 与 CSS 变量；
 * - 仅克隆 `<table>`，绝不含悬浮操作条与 hover 态；
 * - 常规短列保留 `white-space: nowrap`，单列超长文本设 `max-width: 480px; white-space: normal` 防止单行撑爆；
 * - 直接复用 `rasterizeShareCardToBlob`（享有 16,384px 安全倍率收敛与字体/SVG 预热）。
 */
export async function rasterizeTableToPngBlob(tableEl: HTMLTableElement): Promise<{ blob: Blob; width: number; height: number }> {
  if (typeof document === 'undefined') {
    throw new Error('Table PNG export is only available in a browser environment.');
  }

  const stage = document.createElement('div');
  stage.setAttribute('data-table-export-stage', 'true');
  stage.className = 'markdown';
  Object.assign(stage.style, {
    position: 'fixed',
    left: '-99999px',
    top: '0',
    width: 'max-content',
    maxWidth: 'none',
    padding: '20px 24px',
    borderRadius: '12px',
    border: '1px solid rgb(var(--zinc-200))',
    background: 'rgb(var(--surface))',
    color: 'rgb(var(--zinc-900))',
    pointerEvents: 'none',
    zIndex: '-1',
    boxSizing: 'border-box'
  });

  const tableShell = document.createElement('div');
  Object.assign(tableShell.style, {
    width: 'max-content',
    maxWidth: 'none',
    overflow: 'visible',
    border: '1px solid rgb(var(--zinc-200))',
    borderRadius: '10px',
    background: 'rgb(var(--surface))'
  });

  const clonedTable = tableEl.cloneNode(true) as HTMLTableElement;
  Object.assign(clonedTable.style, {
    width: 'auto',
    maxWidth: 'none',
    borderCollapse: 'collapse',
    margin: '0',
    fontSize: '0.875rem',
    lineHeight: '1.5'
  });

  // 移除所有非导出元素，并为超长单元格设置合理折行上限
  for (const ignored of Array.from(clonedTable.querySelectorAll('[data-export-ignore="true"], .ui-rich-table-actions'))) {
    ignored.remove();
  }
  for (const cell of Array.from(clonedTable.querySelectorAll<HTMLTableCellElement>('th, td'))) {
    const textLen = (cell.textContent ?? '').trim().length;
    if (textLen > 42) {
      cell.style.maxWidth = '480px';
      cell.style.whiteSpace = 'normal';
      cell.style.overflowWrap = 'break-word';
      cell.style.wordBreak = 'normal';
    } else {
      cell.style.whiteSpace = 'nowrap';
    }
  }

  tableShell.appendChild(clonedTable);
  stage.appendChild(tableShell);
  document.body.appendChild(stage);

  try {
    const result = await rasterizeShareCardToBlob(stage, {
      scale: 2,
      yieldToMain: true
    });
    return { blob: result.blob, width: result.width, height: result.height };
  } finally {
    stage.remove();
  }
}

export async function exportTableAsPng(
  tableEl: HTMLTableElement,
  filename = `agentdock-table-${formatTableExportTimestamp()}.png`
): Promise<{ width: number; height: number }> {
  const { blob, width, height } = await rasterizeTableToPngBlob(tableEl);
  downloadPngBlob(blob, filename);
  return { width, height };
}

export async function copyTableAsPng(tableEl: HTMLTableElement): Promise<CopyImageResult> {
  if (!canCopyImageToClipboard()) {
    return { ok: false, reason: 'unsupported' };
  }
  const { blob } = await rasterizeTableToPngBlob(tableEl);
  return copyPngBlobToClipboard(blob);
}
