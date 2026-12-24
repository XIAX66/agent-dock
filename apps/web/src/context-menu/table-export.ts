import { copyText, type CopyResult } from '../session-context-menu';
import {
  SHARE_IMAGE_MAX_WIDTH,
  SHARE_IMAGE_MIN_WIDTH
} from '../share-image-width';
import {
  canCopyImageToClipboard,
  copyPngBlobToClipboard,
  downloadPngBlob,
  rasterizeShareCardToBlob,
  type CopyImageResult
} from '../trace-image-rasterize';
import './table-export.css';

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

export const TABLE_EXPORT_MIN_WIDTH = SHARE_IMAGE_MIN_WIDTH;
export const TABLE_EXPORT_MAX_WIDTH = SHARE_IMAGE_MAX_WIDTH;
/** 自动适配单表宽度上限（<= 11 列）：@2x 输出 <= 3200px，远低于 16,384px 画布上限，永不静默降倍率发糊。 */
export const TABLE_EXPORT_AUTO_MAX_WIDTH = 1600;
/** 超多列表格（>= 12 列）自动适配宽度上限：@2x 输出 <= 3840px，兼顾多列舒展与高清清晰度。 */
export const TABLE_EXPORT_AUTO_EXTENDED_MAX_WIDTH = 1920;
/** 离屏舞台外框左右总留白（padding 24×2 + 卡片边框 2px）。 */
export const TABLE_EXPORT_STAGE_CHROME_PX = 50;

export interface TablePngExportOptions {
  /** 可选指定导出舞台总宽（px，收敛至 420–2000）；未传时按列内容分布智能计算。 */
  widthPx?: number;
  /** 可选覆盖浅色/暗色主题；未传时继承当前页面主题。 */
  theme?: 'light' | 'dark';
  /** 期望输出缩放倍率，默认 2。 */
  scale?: number;
  signal?: AbortSignal;
}

export interface TablePngColumnPlan {
  minWidthPx: number;
  idealWidthPx: number;
  allocatedWidthPx: number;
  widthPercent: number;
}

export interface TablePngLayoutPlan {
  colCount: number;
  stageWidthPx: number;
  tableInnerWidthPx: number;
  columns: TablePngColumnPlan[];
}

export interface RasterizeTablePngResult {
  blob: Blob;
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  scale: number;
  clampedScale: boolean;
}

/**
 * 计算文本在表格单元格中的视觉宽度单位（兼顾中文全角、拉丁大小写与多行换行）：
 * - 汉字/全角字符按 1.85 单位计；
 * - 大写英文按 1.05 单位计；其余字符按 0.95 单位计；
 * - 多行文本取最长单行宽度作为行宽基准。
 */
export function measureVisualTextUnits(text: string): number {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return 0;
  let maxUnits = 0;
  for (const line of normalized.split('\n')) {
    let units = 0;
    for (const ch of line) {
      const code = ch.codePointAt(0) ?? 0;
      if (
        (code >= 0x2e80 && code <= 0x9fff)
        || (code >= 0xac00 && code <= 0xd7af)
        || (code >= 0xf900 && code <= 0xfaff)
        || (code >= 0xff01 && code <= 0xff60)
      ) {
        units += 1.85;
      } else if (code >= 0x41 && code <= 0x5a) {
        units += 1.05;
      } else {
        units += 0.95;
      }
    }
    if (units > maxUnits) maxUnits = units;
  }
  return Math.round(maxUnits * 100) / 100;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

/**
 * 根据各列内容分布（表头、单元格 75 分位与最长行）规划合理的列宽与舞台总宽：
 * - 短列（状态、延迟、版本号等）优先获得自然单行宽度，避免被长说明列挤成逐字竖排；
 * - 长文本/代码列受单列理想上限约束，优雅折行而非把整张表撑成数千像素的扁长图；
 * - 自动宽度模式严格控制在 1600px / 1920px 以内，确保 @2x 光栅化远低于 16,384px 画布上限。
 */
export function planTablePngLayout(input: {
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  targetWidthPx?: number;
  chromePx?: number;
  cellHorizontalPaddingPx?: number;
}): TablePngLayoutPlan {
  const colCount = Math.max(input.headers.length, ...input.rows.map(r => r.length), 0);
  const chromePx = input.chromePx ?? TABLE_EXPORT_STAGE_CHROME_PX;
  const cellPadPx = input.cellHorizontalPaddingPx ?? 30;
  if (colCount === 0) {
    const fallbackStage = typeof input.targetWidthPx === 'number' && Number.isFinite(input.targetWidthPx)
      ? Math.min(TABLE_EXPORT_MAX_WIDTH, Math.max(TABLE_EXPORT_MIN_WIDTH, Math.round(input.targetWidthPx)))
      : TABLE_EXPORT_MIN_WIDTH;
    return {
      colCount: 0,
      stageWidthPx: fallbackStage,
      tableInnerWidthPx: Math.max(240, fallbackStage - chromePx),
      columns: []
    };
  }

  const pxPerUnit = 8.4;
  const maxColIdealPx = colCount >= 10 ? 310 : 350;
  const rawCols: Array<{ minWidthPx: number; idealWidthPx: number; isCompactTokenCol: boolean }> = [];

  for (let colIdx = 0; colIdx < colCount; colIdx++) {
    const headerUnits = measureVisualTextUnits(input.headers[colIdx] ?? '');
    const bodyUnitsList: number[] = [];
    let maxBodyUnits = 0;
    for (const row of input.rows) {
      const units = measureVisualTextUnits(row[colIdx] ?? '');
      bodyUnitsList.push(units);
      if (units > maxBodyUnits) maxBodyUnits = units;
    }
    const p75BodyUnits = percentile(bodyUnitsList, 0.75);
    const edgeExtraPad = colIdx === 0 || colIdx === colCount - 1 ? 8 : 0;
    const pad = cellPadPx + edgeExtraPad;

    const isCompactTokenCol = maxBodyUnits <= 10 && headerUnits <= 10;
    const isShortCol = maxBodyUnits <= 14 && headerUnits <= 12;
    const minWidthPx = isCompactTokenCol
      ? Math.max(58, Math.min(132, Math.ceil(Math.max(headerUnits, maxBodyUnits) * pxPerUnit + pad + 4)))
      : isShortCol
        ? Math.max(64, Math.min(144, Math.ceil(Math.max(headerUnits, maxBodyUnits) * pxPerUnit + pad)))
        : Math.max(76, Math.min(144, Math.ceil(Math.min(Math.max(headerUnits, 6), 13) * pxPerUnit + pad)));

    const bodyTargetUnits = Math.min(
      maxBodyUnits,
      Math.max(p75BodyUnits * 1.25, Math.min(maxBodyUnits, 26))
    );
    const rawIdeal = Math.ceil(Math.max(headerUnits * 8.6, bodyTargetUnits * pxPerUnit) + pad + 4);
    const idealWidthPx = Math.max(minWidthPx, Math.min(maxColIdealPx, rawIdeal));

    rawCols.push({ minWidthPx, idealWidthPx, isCompactTokenCol });
  }

  const sumIdeal = rawCols.reduce((sum, col) => sum + col.idealWidthPx, 0);
  const sumMin = rawCols.reduce((sum, col) => sum + col.minWidthPx, 0);

  const autoMaxStageWidth = colCount >= 12
    ? TABLE_EXPORT_AUTO_EXTENDED_MAX_WIDTH
    : TABLE_EXPORT_AUTO_MAX_WIDTH;
  const stageWidthPx = typeof input.targetWidthPx === 'number' && Number.isFinite(input.targetWidthPx)
    ? Math.min(TABLE_EXPORT_MAX_WIDTH, Math.max(TABLE_EXPORT_MIN_WIDTH, Math.round(input.targetWidthPx)))
    : Math.min(autoMaxStageWidth, Math.max(TABLE_EXPORT_MIN_WIDTH, Math.ceil(sumIdeal + chromePx)));

  const tableInnerWidthPx = Math.max(240, stageWidthPx - chromePx);
  let allocatedWidths: number[];

  if (sumIdeal <= tableInnerWidthPx) {
    const surplus = tableInnerWidthPx - sumIdeal;
    const weightTotal = rawCols.reduce((sum, col) => sum + Math.max(1, col.idealWidthPx), 0);
    allocatedWidths = rawCols.map(col => col.idealWidthPx + (surplus * col.idealWidthPx) / weightTotal);
  } else if (sumMin <= tableInnerWidthPx) {
    const remaining = tableInnerWidthPx - sumMin;
    const flexTotal = rawCols.reduce((sum, col) => sum + Math.max(0, col.idealWidthPx - col.minWidthPx), 0);
    allocatedWidths = rawCols.map(col => {
      if (flexTotal <= 0) return col.minWidthPx + remaining / colCount;
      const flex = Math.max(0, col.idealWidthPx - col.minWidthPx);
      return col.minWidthPx + (remaining * flex) / flexTotal;
    });
  } else {
    // 较窄容器放不下全部最小列宽：优先保护极短数值/指标列（如 142.0ms / 0.01%），把压缩优先分配给宽文本列
    const compactMinSum = rawCols.reduce((sum, col) => sum + (col.isCompactTokenCol ? col.minWidthPx : 0), 0);
    const otherMinSum = sumMin - compactMinSum;
    const otherMinFloor = rawCols.filter(c => !c.isCompactTokenCol).length * 64;
    if (compactMinSum > 0 && otherMinSum > 0 && tableInnerWidthPx - compactMinSum >= otherMinFloor) {
      const otherBudget = tableInnerWidthPx - compactMinSum;
      allocatedWidths = rawCols.map(col =>
        col.isCompactTokenCol
          ? col.minWidthPx
          : (col.minWidthPx * otherBudget) / otherMinSum
      );
    } else {
      const floorPx = Math.max(36, Math.floor((tableInnerWidthPx / colCount) * 0.55));
      const clampedBase = rawCols.map(col => Math.max(floorPx, (col.minWidthPx * tableInnerWidthPx) / Math.max(1, sumMin)));
      const clampedSum = clampedBase.reduce((a, b) => a + b, 0);
      allocatedWidths = clampedBase.map(w => (w * tableInnerWidthPx) / Math.max(1, clampedSum));
    }
  }

  const totalAllocated = allocatedWidths.reduce((a, b) => a + b, 0);
  const columns: TablePngColumnPlan[] = rawCols.map((col, idx) => {
    const allocatedWidthPx = Math.round(allocatedWidths[idx]! * 10) / 10;
    const widthPercent = Math.round(((allocatedWidths[idx]! / Math.max(1, totalAllocated)) * 100) * 1000) / 1000;
    return {
      minWidthPx: col.minWidthPx,
      idealWidthPx: col.idealWidthPx,
      allocatedWidthPx,
      widthPercent
    };
  });

  return {
    colCount,
    stageWidthPx,
    tableInnerWidthPx,
    columns
  };
}

function tableHasSpanCells(tableEl: HTMLTableElement): boolean {
  for (const cell of Array.from(tableEl.querySelectorAll<HTMLTableCellElement>('th, td'))) {
    if ((cell.colSpan ?? 1) > 1 || (cell.rowSpan ?? 1) > 1) return true;
  }
  return false;
}

/**
 * 为已挂载的静态分享卡片内表格写入均衡列宽百分比（仅修改首行单元格 style.width，不增删 DOM 节点），
 * 避免 React reconciliation 冲突，同时防止超长说明列把短列挤成逐字竖排。
 */
export function applyBalancedTableColumnWidths(
  rootEl: HTMLElement | null,
  availableWidthPx: number
): void {
  if (!rootEl || availableWidthPx <= 0) return;
  const tables = Array.from(rootEl.querySelectorAll<HTMLTableElement>('table'));
  for (const tableEl of tables) {
    if (tableHasSpanCells(tableEl)) {
      tableEl.style.tableLayout = 'auto';
      continue;
    }
    const extracted = extractTableData(tableEl);
    if (extracted.colCount < 2) continue;

    const firstRow = tableEl.querySelector('thead tr') ?? tableEl.querySelector('tr');
    if (!firstRow) continue;
    const firstRowCells = Array.from(firstRow.children).filter(
      (node): node is HTMLTableCellElement => node.tagName === 'TH' || node.tagName === 'TD'
    );
    if (firstRowCells.length !== extracted.colCount) continue;

    const plan = planTablePngLayout({
      headers: extracted.headers,
      rows: extracted.rows,
      targetWidthPx: availableWidthPx,
      chromePx: 0,
      cellHorizontalPaddingPx: availableWidthPx <= 620 ? 18 : availableWidthPx <= 1040 ? 20 : 26
    });

    tableEl.style.tableLayout = 'fixed';
    tableEl.style.width = '100%';
    for (let i = 0; i < firstRowCells.length; i++) {
      const col = plan.columns[i];
      if (col) {
        firstRowCells[i]!.style.width = `${col.widthPercent}%`;
      }
    }
  }
}

function resolveDocumentTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

function sanitizeClonedTableForExport(clonedTable: HTMLTableElement): void {
  for (const ignored of Array.from(clonedTable.querySelectorAll('[data-export-ignore="true"], .ui-rich-table-actions'))) {
    ignored.remove();
  }
  for (const cell of Array.from(clonedTable.querySelectorAll<HTMLTableCellElement>('th, td'))) {
    const preservedAlign = readCellAlignment(cell);
    cell.removeAttribute('style');
    if (preservedAlign !== 'none') {
      cell.style.textAlign = preservedAlign;
    }
  }
}

/**
 * 离屏静态舞台构建 + 光栅化表格为高清 PNG（Issue #180）：
 * - 完整挂载 `.markdown > .ui-rich-table-wrap > .markdown-table-scroll > table` 样式作用域，
 *   完整保留表头底色、细横线边框、内边距、代码芯片与亮/暗主题视觉风格；
 * - 仅克隆干净 `<table>`，剥离悬浮操作条、sticky 内联定位与 hover 态；
 * - 按列内容分布计算合理舞台宽度（自动上限 1600/1920px，亦支持 420–2000px 自定义宽度）与 `<colgroup>` 列宽，
 *   防止多列宽表被拉成数千像素扁长图或触及 16,384px 画布上限被迫降倍率发糊。
 */
export async function rasterizeTableToPngBlob(
  tableEl: HTMLTableElement,
  options: TablePngExportOptions = {}
): Promise<RasterizeTablePngResult> {
  if (typeof document === 'undefined') {
    throw new Error('Table PNG export is only available in a browser environment.');
  }

  const liveTheme = resolveDocumentTheme();
  const targetTheme = options.theme ?? liveTheme;
  const extracted = extractTableData(tableEl);
  const layout = planTablePngLayout({
    headers: extracted.headers,
    rows: extracted.rows,
    targetWidthPx: options.widthPx
  });

  const stage = document.createElement('div');
  stage.setAttribute('data-table-export-stage', 'true');
  stage.setAttribute('data-export-capture', 'true');
  stage.setAttribute('data-table-export-theme', targetTheme);
  if (options.theme && options.theme !== liveTheme) {
    stage.setAttribute('data-card-theme', targetTheme);
    stage.className = 'ui-share-card-scope ui-table-export-stage markdown';
  } else {
    stage.className = 'ui-table-export-stage markdown';
  }
  Object.assign(stage.style, {
    position: 'fixed',
    left: '-99999px',
    top: '0',
    width: `${layout.stageWidthPx}px`,
    maxWidth: `${layout.stageWidthPx}px`,
    pointerEvents: 'none',
    zIndex: '-1',
    boxSizing: 'border-box'
  });

  const card = document.createElement('div');
  card.className = 'ui-table-export-card';

  const richWrap = document.createElement('div');
  richWrap.className = 'ui-rich-table-wrap';
  richWrap.setAttribute('data-table-export', 'true');

  const scrollBox = document.createElement('div');
  scrollBox.className = 'markdown-table-scroll';

  const clonedTable = tableEl.cloneNode(true) as HTMLTableElement;
  sanitizeClonedTableForExport(clonedTable);

  const hasSpan = tableHasSpanCells(clonedTable);
  Object.assign(clonedTable.style, {
    width: '100%',
    maxWidth: '100%',
    tableLayout: hasSpan ? 'auto' : 'fixed',
    borderCollapse: 'collapse',
    margin: '0'
  });

  if (!hasSpan && layout.columns.length > 0) {
    const existingColgroup = clonedTable.querySelector('colgroup');
    existingColgroup?.remove();
    const colgroup = document.createElement('colgroup');
    for (const col of layout.columns) {
      const colEl = document.createElement('col');
      colEl.style.width = `${col.widthPercent}%`;
      colgroup.appendChild(colEl);
    }
    clonedTable.insertBefore(colgroup, clonedTable.firstChild);
  }

  scrollBox.appendChild(clonedTable);
  richWrap.appendChild(scrollBox);
  card.appendChild(richWrap);
  stage.appendChild(card);
  document.body.appendChild(stage);

  const computedBg = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
    ? window.getComputedStyle(stage).backgroundColor
    : '';
  const fallbackBg = targetTheme === 'dark' ? '#1d1e22' : '#f9f9f9';
  const opaqueBg = computedBg && computedBg !== 'rgba(0, 0, 0, 0)' && computedBg !== 'transparent'
    ? computedBg
    : fallbackBg;

  try {
    const result = await rasterizeShareCardToBlob(stage, {
      scale: options.scale ?? 2,
      backgroundColor: opaqueBg,
      signal: options.signal,
      yieldToMain: true
    });
    return {
      blob: result.blob,
      width: result.width,
      height: result.height,
      logicalWidth: result.logicalWidth,
      logicalHeight: result.logicalHeight,
      scale: result.scale,
      clampedScale: result.clampedScale
    };
  } finally {
    stage.remove();
  }
}

export async function exportTableAsPng(
  tableEl: HTMLTableElement,
  filename = `agentdock-table-${formatTableExportTimestamp()}.png`,
  options?: TablePngExportOptions
): Promise<{ width: number; height: number; logicalWidth: number; logicalHeight: number; scale: number; clampedScale: boolean }> {
  const { blob, width, height, logicalWidth, logicalHeight, scale, clampedScale } = await rasterizeTableToPngBlob(tableEl, options);
  downloadPngBlob(blob, filename);
  return { width, height, logicalWidth, logicalHeight, scale, clampedScale };
}

export async function copyTableAsPng(
  tableEl: HTMLTableElement,
  options?: TablePngExportOptions
): Promise<CopyImageResult> {
  if (!canCopyImageToClipboard()) {
    return { ok: false, reason: 'unsupported' };
  }
  const { blob } = await rasterizeTableToPngBlob(tableEl, options);
  return copyPngBlobToClipboard(blob);
}
