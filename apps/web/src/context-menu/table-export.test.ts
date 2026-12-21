import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createTableCsvBlob,
  serializeTableDataToMarkdown,
  serializeTableToCleanHtml,
  serializeTableToCsv,
  serializeTableToTsv,
  type ExtractedTableData
} from './table-export';
import {
  LarkBitableIcon,
  LarkSheetsIcon,
  registerTableExportExtension,
  resolveTableExportExtensionEntries
} from './table-export-extensions';
import {
  buildTableXlsxBytes,
  computeCrc32,
  computeColumnWidths,
  escapeXmlText,
  excelColumnLetter,
  parseExcelNumericCell
} from './table-export-xlsx';
import type { ContextMenuEnvironment } from './types';

function parseStoreZip(bytes: Uint8Array): Map<string, { data: Uint8Array; text: string; crc: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8');

  // Verify EOCD at tail
  const eocdOffset = bytes.length - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  expect(cdOffset + cdSize).toBe(eocdOffset);

  const files = new Map<string, { data: Uint8Array; text: string; crc: number }>();
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    expect(view.getUint32(cursor, true)).toBe(0x02014b50); // central dir header
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compSize = view.getUint32(cursor + 20, true);
    const uncompSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const localOffset = view.getUint32(cursor + 42, true);

    expect(flags).toBe(0x0800);
    expect(method).toBe(0);
    expect(compSize).toBe(uncompSize);

    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen;

    // Cross-check local header
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = bytes.subarray(dataStart, dataStart + compSize);
    expect(computeCrc32(data)).toBe(crc);

    files.set(name, { data, text: decoder.decode(data), crc });
  }
  expect(cursor).toBe(eocdOffset);
  return files;
}

const sampleTable: ExtractedTableData = {
  headers: ['服务名称', 'P99 延迟', '同比变化', '工单号', '备注'],
  rows: [
    ['API 网关', '1,234.56', '-12.5%', '00123', '含,逗号与"引号"\n以及换行'],
    ['推理引擎', '42', '85%', '123456789012345678', '+5ms <ok> & 正常']
  ],
  alignments: ['left', 'right', 'right', 'center', 'left'],
  colCount: 5,
  dataRowCount: 2,
  totalRowCount: 3,
  markdown: ''
};

describe('Markdown table serialization (HTML / TSV / CSV / Markdown)', () => {
  it('serializes clean semantic HTML with alignments and escaping', () => {
    const html = serializeTableToCleanHtml(sampleTable);
    expect(html).toContain('<th style="text-align:right">P99 延迟</th>');
    expect(html).toContain('<td style="text-align:center">00123</td>');
    expect(html).toContain('&lt;ok&gt; &amp; 正常');
    expect(html).toContain('<br/>');
    expect(html).not.toContain('class=');
  });

  it('serializes standard TSV and Markdown preserving alignments', () => {
    const tsv = serializeTableToTsv(sampleTable);
    const lines = tsv.split('\n');
    expect(lines[0]).toBe('服务名称\tP99 延迟\t同比变化\t工单号\t备注');
    expect(tsv).toContain('"含,逗号与""引号""\n以及换行"');

    const md = serializeTableDataToMarkdown(sampleTable.headers, sampleTable.rows, sampleTable.alignments);
    expect(md).toContain('| :--- | ---: | ---: | :---: | :--- |');
    expect(md).toContain('含,逗号与"引号"<br/>以及换行');
  });

  it('serializes RFC 4180 CSV with CRLF, UTF-8 BOM, and preserves -12.5% / +5ms verbatim', async () => {
    const csv = serializeTableToCsv(sampleTable);
    expect(csv).toContain('\r\n');
    expect(csv).toContain('"含,逗号与""引号""\n以及换行"');
    expect(csv).toContain(',-12.5%,');
    expect(csv).toContain(',+5ms <ok> & 正常');

    const blob = createTableCsvBlob(sampleTable);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // UTF-8 BOM: EF BB BF
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
  });
});

describe('zero-dependency OOXML (.xlsx) generator', () => {
  it('converts column indices, detects numeric/percent cells, and protects IDs', () => {
    expect(excelColumnLetter(0)).toBe('A');
    expect(excelColumnLetter(25)).toBe('Z');
    expect(excelColumnLetter(26)).toBe('AA');
    expect(excelColumnLetter(27)).toBe('AB');

    expect(parseExcelNumericCell('42')).toEqual({ kind: 'number', value: 42 });
    expect(parseExcelNumericCell('1,234.56')).toEqual({ kind: 'number', value: 1234.56 });
    expect(parseExcelNumericCell('-0.75')).toEqual({ kind: 'number', value: -0.75 });
    expect(parseExcelNumericCell('85%')).toEqual({ kind: 'percent', value: 0.85, hasDecimals: false });
    expect(parseExcelNumericCell('-12.5%')).toEqual({ kind: 'percent', value: -0.125, hasDecimals: true });

    // Preserve leading-zero codes and >15-digit numeric IDs as strings
    expect(parseExcelNumericCell('00123')).toBeNull();
    expect(parseExcelNumericCell('123456789012345678')).toBeNull();
    expect(parseExcelNumericCell('+5ms')).toBeNull();

    // Control char stripping & XML escaping
    expect(escapeXmlText('a\x00<b>&"c\'')).toBe('a&lt;b&gt;&amp;&quot;c&apos;');

    // Column width CJK double-width clamped [10, 56]
    const widths = computeColumnWidths(
      ['A', '中文表头标题', '超长文本列'],
      [['1', '测试', '这是一个非常非常非常非常非常非常非常非常非常非常非常非常长的备注内容超过上限']],
      3
    );
    expect(widths[0]).toBe(10);
    expect(widths[1]).toBeGreaterThanOrEqual(16);
    expect(widths[2]).toBe(56);
  });

  it('produces a valid PKZIP 2.0 archive with CRC32, styled headers, frozen pane, and typed XML cells', () => {
    const bytes = buildTableXlsxBytes(sampleTable, new Date('2026-12-20T12:00:00Z'));
    const files = parseStoreZip(bytes);

    expect(Array.from(files.keys()).sort()).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml'
    ]);

    const contentTypes = files.get('[Content_Types].xml')!.text;
    expect(contentTypes).toContain('/xl/workbook.xml');
    expect(contentTypes).toContain('/xl/worksheets/sheet1.xml');
    expect(contentTypes).toContain('/xl/styles.xml');

    const wbRels = files.get('xl/_rels/workbook.xml.rels')!.text;
    expect(wbRels).toContain('Target="worksheets/sheet1.xml"');
    expect(wbRels).toContain('Target="styles.xml"');

    const styles = files.get('xl/styles.xml')!.text;
    expect(styles).toContain('<b/>');
    expect(styles).toContain('FFF4F4F5');
    expect(styles).toContain('FFD4D4D8');
    expect(styles).toContain('numFmtId="9"');
    expect(styles).toContain('numFmtId="10"');

    const sheet = files.get('xl/worksheets/sheet1.xml')!.text;
    // Frozen top row
    expect(sheet).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>');
    // Header bold+fill style
    expect(sheet).toContain('<c r="A1" t="inlineStr" s="3"><is><t xml:space="preserve">服务名称</t></is></c>');
    // Numeric & percent cells written as t="n"
    expect(sheet).toContain('<c r="B2" t="n" s="2"><v>1234.56</v></c>');
    expect(sheet).toContain('<c r="C2" t="n" s="11"><v>-0.125</v></c>');
    expect(sheet).toContain('<c r="B3" t="n" s="2"><v>42</v></c>');
    expect(sheet).toContain('<c r="C3" t="n" s="8"><v>0.85</v></c>');
    // Leading-zero and 18-digit ID preserved as inlineStr
    expect(sheet).toContain('<c r="D2" t="inlineStr" s="1"><is><t xml:space="preserve">00123</t></is></c>');
    expect(sheet).toContain('<c r="D3" t="inlineStr" s="1"><is><t xml:space="preserve">123456789012345678</t></is></c>');
    // Escaped XML entities
    expect(sheet).toContain('+5ms &lt;ok&gt; &amp; 正常');
  });
});

describe('P2 table export extension slot & Lark linear icons', () => {
  const baseEnv: ContextMenuEnvironment = {
    locale: 'zh-CN',
    resolvedTheme: 'light',
    isRestricted: false,
    isElectron: false,
    isSecureContext: true,
    larkConfigured: false,
    onNewSession: vi.fn(),
    onToggleTheme: vi.fn(),
    onOpenSettings: vi.fn(),
    notify: vi.fn(),
    findSessionScope: () => undefined
  };

  it('hides cloud extensions when unconfigured or restricted, and mounts cleanly when configured', () => {
    expect(resolveTableExportExtensionEntries(sampleTable, baseEnv)).toEqual([]);

    const unregister = registerTableExportExtension({
      id: 'p2-lark-sheets-test',
      groupId: 'lark-cloud',
      isAvailable: () => true,
      buildEntries: () => [{
        kind: 'item',
        id: 'export-lark-sheet',
        label: '导出为飞书表格',
        icon: LarkSheetsIcon,
        onSelect: vi.fn()
      }]
    });

    try {
      // Unconfigured lark -> hidden
      expect(resolveTableExportExtensionEntries(sampleTable, { ...baseEnv, larkConfigured: false })).toEqual([]);
      // Restricted share link -> hidden even if larkConfigured
      expect(resolveTableExportExtensionEntries(sampleTable, { ...baseEnv, larkConfigured: true, isRestricted: true })).toEqual([]);
      // Configured & master access -> visible
      const visible = resolveTableExportExtensionEntries(sampleTable, { ...baseEnv, larkConfigured: true, isRestricted: false });
      expect(visible).toHaveLength(1);
      expect(visible[0]?.kind === 'item' && visible[0].id).toBe('export-lark-sheet');
    } finally {
      unregister();
    }
  });

  it('renders LarkSheetsIcon and LarkBitableIcon with dark-mode-safe tokens', () => {
    const sheetsHtml = renderToStaticMarkup(createElement(LarkSheetsIcon));
    const bitableHtml = renderToStaticMarkup(createElement(LarkBitableIcon));
    expect(sheetsHtml).toContain('stroke-width="1.8"');
    expect(sheetsHtml).toContain('text-emerald-600 dark:text-emerald-400');
    expect(bitableHtml).toContain('stroke-width="1.8"');
    expect(bitableHtml).toContain('text-blue-600 dark:text-blue-400');
  });
});
