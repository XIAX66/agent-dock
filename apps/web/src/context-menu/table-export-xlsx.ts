import { formatTableExportTimestamp, triggerBlobDownload, type ExtractedTableData, type TableColumnAlignment } from './table-export';

/**
 * 极简零依赖 OOXML (`.xlsx`) 生成器：
 * - 按需 `await import('./table-export-xlsx')` 懒加载，主包 0 增量；
 * - 零第三方 zip / xlsx 依赖，采用标准 PKZIP 2.0 STORE（method=0）+ IEEE CRC-32；
 * - 支持表头加粗 + `#F4F4F5` 浅灰底 + 细底边、列对齐、自动冻结首行、纯数值与百分比 `<c t="n">` 识别、CJK 双倍列宽估算钳制 `[10, 56]`。
 */

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// Standard IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  name: string;
  data: Uint8Array;
}

function dosDateTime(date: Date): { time: number; dateVal: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  return {
    time: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    dateVal: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f)
  };
}

/** 打包标准无压缩（STORE method=0）ZIP 字节流。 */
export function createStoreZip(entries: readonly ZipEntryInput[], now = new Date()): Uint8Array {
  const encoder = new TextEncoder();
  const { time, dateVal } = dosDateTime(now);

  interface PreparedEntry {
    nameBytes: Uint8Array;
    data: Uint8Array;
    crc: number;
    offset: number;
  }

  const prepared: PreparedEntry[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const crc = computeCrc32(entry.data);
    prepared.push({ nameBytes, data: entry.data, crc, offset });
    offset += 30 + nameBytes.length + entry.data.length;
  }

  const centralDirStart = offset;
  let centralDirSize = 0;
  for (const item of prepared) {
    centralDirSize += 46 + item.nameBytes.length;
  }

  const totalSize = centralDirStart + centralDirSize + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // 1. Local file headers + file data
  let cursor = 0;
  for (const item of prepared) {
    view.setUint32(cursor, 0x04034b50, true); // local file header signature
    view.setUint16(cursor + 4, 20, true); // version needed (2.0)
    view.setUint16(cursor + 6, 0x0800, true); // UTF-8 filename flag
    view.setUint16(cursor + 8, 0, true); // method = 0 (STORE)
    view.setUint16(cursor + 10, time, true);
    view.setUint16(cursor + 12, dateVal, true);
    view.setUint32(cursor + 14, item.crc, true);
    view.setUint32(cursor + 18, item.data.length, true);
    view.setUint32(cursor + 22, item.data.length, true);
    view.setUint16(cursor + 26, item.nameBytes.length, true);
    view.setUint16(cursor + 28, 0, true); // extra field length
    out.set(item.nameBytes, cursor + 30);
    out.set(item.data, cursor + 30 + item.nameBytes.length);
    cursor += 30 + item.nameBytes.length + item.data.length;
  }

  // 2. Central directory records
  for (const item of prepared) {
    view.setUint32(cursor, 0x02014b50, true); // central directory signature
    view.setUint16(cursor + 4, 20, true); // version made by
    view.setUint16(cursor + 6, 20, true); // version needed
    view.setUint16(cursor + 8, 0x0800, true); // UTF-8 flag
    view.setUint16(cursor + 10, 0, true); // method = 0 (STORE)
    view.setUint16(cursor + 12, time, true);
    view.setUint16(cursor + 14, dateVal, true);
    view.setUint32(cursor + 16, item.crc, true);
    view.setUint32(cursor + 20, item.data.length, true);
    view.setUint32(cursor + 24, item.data.length, true);
    view.setUint16(cursor + 28, item.nameBytes.length, true);
    view.setUint16(cursor + 30, 0, true); // extra
    view.setUint16(cursor + 32, 0, true); // comment
    view.setUint16(cursor + 34, 0, true); // disk number start
    view.setUint16(cursor + 36, 0, true); // internal attrs
    view.setUint32(cursor + 38, 0, true); // external attrs
    view.setUint32(cursor + 42, item.offset, true); // relative offset of local header
    out.set(item.nameBytes, cursor + 46);
    cursor += 46 + item.nameBytes.length;
  }

  // 3. End of central directory record (EOCD)
  view.setUint32(cursor, 0x06054b50, true);
  view.setUint16(cursor + 4, 0, true); // disk number
  view.setUint16(cursor + 6, 0, true); // disk where central dir starts
  view.setUint16(cursor + 8, prepared.length, true); // entries on this disk
  view.setUint16(cursor + 10, prepared.length, true); // total entries
  view.setUint32(cursor + 12, centralDirSize, true);
  view.setUint32(cursor + 16, centralDirStart, true);
  view.setUint16(cursor + 20, 0, true); // comment length

  return out;
}

/** 0-based 列号转 Excel 列字母（0 -> A, 25 -> Z, 26 -> AA）。 */
export function excelColumnLetter(index: number): string {
  let n = index;
  let result = '';
  do {
    result = String.fromCharCode(65 + (n % 26)) + result;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return result;
}

/** 剥离 XML 1.0 非法控制字符并转义特殊实体。 */
export function escapeXmlText(raw: string): string {
  return raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export type ParsedExcelNumeric =
  | { kind: 'number'; value: number }
  | { kind: 'percent'; value: number; hasDecimals: boolean }
  | null;

const PURE_NUMBER_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const PERCENT_RE = /^([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?)%$/;

/**
 * 识别适合写入 Excel 数值单元格（`<c t="n">`）的值，支持整数、小数、千分位与百分比；
 * 保留前导零编号（如 `00123`）与超过 15 位长数字 ID 为文本，避免精度丢失。
 */
export function parseExcelNumericCell(raw: string): ParsedExcelNumeric {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const percentMatch = PERCENT_RE.exec(trimmed);
  if (percentMatch) {
    const cleaned = percentMatch[1]!.replace(/,/g, '');
    const digitsOnly = cleaned.replace(/[+-.\s]/g, '');
    if (digitsOnly.length > 15) return null;
    const num = Number(cleaned);
    if (!Number.isFinite(num)) return null;
    return { kind: 'percent', value: num / 100, hasDecimals: Boolean(percentMatch[2]) };
  }

  if (!PURE_NUMBER_RE.test(trimmed)) return null;
  const cleaned = trimmed.replace(/,/g, '');
  // 保留 `00123` 这类带前导零的编号/邮编为字符串，允许 `0`、`0.5`、`-0.5`
  const unsigned = cleaned.replace(/^[+-]/, '');
  if (/^0\d+/.test(unsigned)) return null;
  const digitsOnly = unsigned.replace('.', '');
  if (digitsOnly.length > 15) return null;

  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return { kind: 'number', value: num };
}

/** 估算字符串在 Excel 中的显示宽度（CJK / 全角字符按 2 算，其余按 1 算）。 */
export function estimateExcelDisplayWidth(text: string): number {
  let maxLineWidth = 0;
  for (const line of text.split('\n')) {
    let width = 0;
    for (const ch of line) {
      const code = ch.codePointAt(0) ?? 0;
      width += code > 0x2e7f ? 2 : 1;
    }
    if (width > maxLineWidth) maxLineWidth = width;
  }
  return maxLineWidth;
}

export function computeColumnWidths(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  colCount: number
): number[] {
  return Array.from({ length: colCount }, (_, colIdx) => {
    let widest = headers[colIdx] ? estimateExcelDisplayWidth(headers[colIdx]!) : 0;
    for (const row of rows) {
      const cell = row[colIdx];
      if (cell) {
        const w = estimateExcelDisplayWidth(cell);
        if (w > widest) widest = w;
      }
    }
    return Math.min(56, Math.max(10, widest + 4));
  });
}

function bodyStyleIndex(align: TableColumnAlignment | undefined): number {
  if (align === 'center') return 1;
  if (align === 'right') return 2;
  return 0;
}

function headerStyleIndex(align: TableColumnAlignment | undefined): number {
  if (align === 'center') return 4;
  if (align === 'right') return 5;
  return 3;
}

function percentStyleIndex(align: TableColumnAlignment | undefined, hasDecimals: boolean): number {
  // 6..8: 0% (left/center/right), 9..11: 0.00% (left/center/right)
  const base = hasDecimals ? 9 : 6;
  if (align === 'center') return base + 1;
  if (align === 'right') return base + 2;
  return base;
}

function buildContentTypesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;
}

function buildRootRelsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
}

function buildWorkbookRelsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;
}

function buildWorkbookXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Sheet1" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;
}

function buildStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><color rgb="FF18181B"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FF18181B"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF4F4F5"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border><left/><right/><top/><bottom style="thin"><color rgb="FFD4D4D8"/></bottom><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="12">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;
}

function buildWorksheetXml(data: Pick<ExtractedTableData, 'headers' | 'rows' | 'alignments'>): string {
  const colCount = Math.max(data.headers.length, ...data.rows.map(r => r.length), 1);
  const widths = computeColumnWidths(data.headers, data.rows, colCount);
  const colsXml = `<cols>${widths.map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`;

  const hasHeaders = data.headers.length > 0;
  const sheetViewsXml = hasHeaders
    ? `<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : `<sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews>`;

  const rowXmls: string[] = [];
  let rowNum = 1;

  if (hasHeaders) {
    const cellsXml = Array.from({ length: colCount }, (_, colIdx) => {
      const ref = `${excelColumnLetter(colIdx)}${rowNum}`;
      const style = headerStyleIndex(data.alignments[colIdx]);
      const text = escapeXmlText(data.headers[colIdx] ?? '');
      return `<c r="${ref}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${text}</t></is></c>`;
    }).join('');
    rowXmls.push(`<row r="${rowNum}" ht="22" customHeight="1">${cellsXml}</row>`);
    rowNum += 1;
  }

  for (const row of data.rows) {
    const cellsXml = Array.from({ length: colCount }, (_, colIdx) => {
      const ref = `${excelColumnLetter(colIdx)}${rowNum}`;
      const raw = row[colIdx] ?? '';
      const align = data.alignments[colIdx];
      const numeric = parseExcelNumericCell(raw);
      if (numeric?.kind === 'number') {
        const style = bodyStyleIndex(align === 'none' ? 'right' : align);
        return `<c r="${ref}" t="n" s="${style}"><v>${numeric.value}</v></c>`;
      }
      if (numeric?.kind === 'percent') {
        const style = percentStyleIndex(align === 'none' ? 'right' : align, numeric.hasDecimals);
        return `<c r="${ref}" t="n" s="${style}"><v>${numeric.value}</v></c>`;
      }
      const style = bodyStyleIndex(align);
      return `<c r="${ref}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${escapeXmlText(raw)}</t></is></c>`;
    }).join('');
    rowXmls.push(`<row r="${rowNum}">${cellsXml}</row>`);
    rowNum += 1;
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  ${sheetViewsXml}
  ${colsXml}
  <sheetData>${rowXmls.join('')}</sheetData>
</worksheet>`;
}

/** 生成完整标准 `.xlsx` 二进制字节流（纯函数，可直接单测验证 ZIP 与 XML）。 */
export function buildTableXlsxBytes(
  data: Pick<ExtractedTableData, 'headers' | 'rows' | 'alignments'>,
  now = new Date()
): Uint8Array {
  const encoder = new TextEncoder();
  const entries: ZipEntryInput[] = [
    { name: '[Content_Types].xml', data: encoder.encode(buildContentTypesXml()) },
    { name: '_rels/.rels', data: encoder.encode(buildRootRelsXml()) },
    { name: 'xl/workbook.xml', data: encoder.encode(buildWorkbookXml()) },
    { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(buildWorkbookRelsXml()) },
    { name: 'xl/styles.xml', data: encoder.encode(buildStylesXml()) },
    { name: 'xl/worksheets/sheet1.xml', data: encoder.encode(buildWorksheetXml(data)) }
  ];
  return createStoreZip(entries, now);
}

export function createTableXlsxBlob(
  data: Pick<ExtractedTableData, 'headers' | 'rows' | 'alignments'>,
  now = new Date()
): Blob {
  const bytes = buildTableXlsxBytes(data, now);
  return new Blob([bytes.buffer as ArrayBuffer], { type: XLSX_MIME });
}

export function exportTableAsXlsx(
  data: Pick<ExtractedTableData, 'headers' | 'rows' | 'alignments'>,
  filename = `agentdock-table-${formatTableExportTimestamp()}.xlsx`
): void {
  const blob = createTableXlsxBlob(data);
  triggerBlobDownload(blob, filename);
}
