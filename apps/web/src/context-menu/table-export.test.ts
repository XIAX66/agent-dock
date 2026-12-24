import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createTableCsvBlob,
  measureVisualTextUnits,
  planTablePngLayout,
  rasterizeTableToPngBlob,
  serializeTableDataToMarkdown,
  serializeTableToCleanHtml,
  serializeTableToCsv,
  serializeTableToTsv,
  TABLE_EXPORT_AUTO_EXTENDED_MAX_WIDTH,
  TABLE_EXPORT_AUTO_MAX_WIDTH,
  TABLE_EXPORT_MAX_WIDTH,
  TABLE_EXPORT_MIN_WIDTH,
  type ExtractedTableData
} from './table-export';
import { MAX_RASTER_CANVAS_SIZE, resolveEffectiveRasterScale } from '../trace-image-rasterize';

const domToBlobMock = vi.fn();
vi.mock('modern-screenshot', () => ({
  domToBlob: (...args: unknown[]) => domToBlobMock(...args)
}));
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

interface FakeDomElement {
  tagName: string;
  className: string;
  style: Record<string, string>;
  children: FakeDomElement[];
  parentElement: FakeDomElement | null;
  textContent: string;
  colSpan: number;
  rowSpan: number;
  _attrs: Map<string, string>;
  get firstChild(): FakeDomElement | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  appendChild(child: FakeDomElement): FakeDomElement;
  insertBefore(child: FakeDomElement, ref: FakeDomElement | null): FakeDomElement;
  remove(): void;
  contains(node: unknown): boolean;
  cloneNode(deep?: boolean): FakeDomElement;
  querySelector(selector: string): FakeDomElement | null;
  querySelectorAll(selector: string): FakeDomElement[];
  get scrollWidth(): number;
  get scrollHeight(): number;
  getBoundingClientRect(): { width: number; height: number; top: number; left: number; right: number; bottom: number; x: number; y: number };
}

function createFakeDomElement(tagName: string, text = ''): FakeDomElement {
  const attrs = new Map<string, string>();
  const style: Record<string, string> = {};
  const el: FakeDomElement = {
    tagName: tagName.toUpperCase(),
    className: '',
    style,
    children: [],
    parentElement: null,
    textContent: text,
    colSpan: 1,
    rowSpan: 1,
    _attrs: attrs,
    get firstChild() {
      return el.children[0] ?? null;
    },
    getAttribute(name: string) {
      if (name === 'class') return el.className || null;
      return attrs.get(name) ?? null;
    },
    setAttribute(name: string, value: string) {
      if (name === 'class') el.className = value;
      else attrs.set(name, value);
    },
    removeAttribute(name: string) {
      if (name === 'style') {
        for (const k of Object.keys(el.style)) delete el.style[k];
        attrs.delete('style');
        return;
      }
      attrs.delete(name);
    },
    appendChild(child: FakeDomElement) {
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child: FakeDomElement, ref: FakeDomElement | null) {
      child.parentElement = el;
      const idx = ref ? el.children.indexOf(ref) : -1;
      if (idx >= 0) el.children.splice(idx, 0, child);
      else el.children.push(child);
      return child;
    },
    remove() {
      if (!el.parentElement) return;
      const idx = el.parentElement.children.indexOf(el);
      if (idx >= 0) el.parentElement.children.splice(idx, 1);
      el.parentElement = null;
    },
    contains(node: unknown): boolean {
      if (node === el) return true;
      return el.children.some(child => child.contains(node));
    },
    cloneNode(deep = true) {
      const cloned = createFakeDomElement(el.tagName, el.textContent);
      cloned.className = el.className;
      Object.assign(cloned.style, el.style);
      cloned.colSpan = el.colSpan;
      cloned.rowSpan = el.rowSpan;
      for (const [k, v] of attrs.entries()) cloned._attrs.set(k, v);
      if (deep) {
        for (const child of el.children) {
          cloned.appendChild(child.cloneNode(true));
        }
      }
      return cloned;
    },
    querySelector(selector: string) {
      return el.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector: string) {
      const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
      const matches = (node: FakeDomElement): boolean => parts.some(part => {
        if (part.startsWith('.')) return node.className.split(/\s+/).includes(part.slice(1));
        if (part === '[data-export-ignore="true"]') return node.getAttribute('data-export-ignore') === 'true';
        return node.tagName === part.toUpperCase();
      });
      const out: FakeDomElement[] = [];
      const walk = (node: FakeDomElement) => {
        for (const child of node.children) {
          if (matches(child)) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    get scrollWidth() {
      const parsed = Number.parseFloat(el.style.width ?? '');
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 960;
    },
    get scrollHeight() {
      return 520;
    },
    getBoundingClientRect() {
      const w = el.scrollWidth;
      const h = el.scrollHeight;
      return { width: w, height: h, top: 0, left: 0, right: w, bottom: h, x: 0, y: 0 };
    }
  };
  return el;
}

describe('single-table PNG layout planner & high-fidelity offscreen stage (#180)', () => {
  afterEach(() => {
    domToBlobMock.mockReset();
    vi.unstubAllGlobals();
  });

  it('measures CJK, Latin, and multiline visual units accurately', () => {
    expect(measureVisualTextUnits('P99')).toBeLessThan(measureVisualTextUnits('服务延迟'));
    expect(measureVisualTextUnits('第一行\n更长的一行文本内容')).toBe(measureVisualTextUnits('更长的一行文本内容'));
  });

  it('keeps narrow tables compact and caps 10-column and 14-column wide tables cleanly below canvas downscale limits', () => {
    const narrow = planTablePngLayout({
      headers: ['指标', '数值', '状态'],
      rows: [['P99', '42ms', '正常']]
    });
    expect(narrow.stageWidthPx).toBeGreaterThanOrEqual(TABLE_EXPORT_MIN_WIDTH);
    expect(narrow.stageWidthPx).toBeLessThan(720);

    const tenCols = planTablePngLayout({
      headers: ['服务模块', '部署区域', '协议', 'P50', 'P99', '错误率', 'QPS', '源码路径', '负责团队', '优化与巡检详细说明'],
      rows: [
        [
          'gateway-sg-edge',
          'ap-southeast-1 (SG)',
          'HTTP/3 + gRPC',
          '12.4ms',
          '68.2ms',
          '0.01%',
          '48,200',
          'apps/web/src/context-menu/table-export.ts',
          'Core Infra SG',
          '启用连接池预热、分级限流与自适应熔断阈值，避免高峰期跨可用区重试风暴导致尾延迟显著抬升'
        ]
      ]
    });
    expect(tenCols.colCount).toBe(10);
    expect(tenCols.stageWidthPx).toBeLessThanOrEqual(TABLE_EXPORT_AUTO_MAX_WIDTH);
    expect(tenCols.columns.reduce((sum, c) => sum + c.widthPercent, 0)).toBeCloseTo(100, 1);
    // Short columns retain readable width instead of being crushed by verbose description column
    expect(tenCols.columns[3]!.allocatedWidthPx).toBeGreaterThanOrEqual(70);
    expect(tenCols.columns[9]!.allocatedWidthPx).toBeGreaterThan(tenCols.columns[3]!.allocatedWidthPx);
    // At @2x, never approaches 16,384px limit
    expect(
      resolveEffectiveRasterScale({
        logicalWidth: tenCols.stageWidthPx,
        logicalHeight: 900,
        requestedScale: 2,
        maximumCanvasSize: MAX_RASTER_CANVAS_SIZE
      })
    ).toEqual({ scale: 2, clamped: false });

    const fourteenCols = planTablePngLayout({
      headers: Array.from({ length: 14 }, (_, i) => `列标题${i + 1}`),
      rows: [Array.from({ length: 14 }, (_, i) => `长数据字段内容说明_${i + 1}_用于验证超多列表格的自动宽度收敛上限`)]
    });
    expect(fourteenCols.stageWidthPx).toBeLessThanOrEqual(TABLE_EXPORT_AUTO_EXTENDED_MAX_WIDTH);
    expect(fourteenCols.stageWidthPx * 2).toBeLessThan(MAX_RASTER_CANVAS_SIZE);

    // Explicit targetWidthPx obeys bounds [420, 2000]
    expect(planTablePngLayout({ headers: ['A', 'B'], rows: [['1', '2']], targetWidthPx: 1280 }).stageWidthPx).toBe(1280);
    expect(planTablePngLayout({ headers: ['A', 'B'], rows: [['1', '2']], targetWidthPx: 200 }).stageWidthPx).toBe(TABLE_EXPORT_MIN_WIDTH);
    expect(planTablePngLayout({ headers: ['A', 'B'], rows: [['1', '2']], targetWidthPx: 4000 }).stageWidthPx).toBe(TABLE_EXPORT_MAX_WIDTH);
  });

  it('mounts .ui-rich-table-wrap export stage with colgroup, strips sticky styles, preserves @2x scale, and cleans up DOM', async () => {
    const body = createFakeDomElement('body');
    const docEl = createFakeDomElement('html');
    docEl.setAttribute('data-theme', 'dark');

    vi.stubGlobal('window', {
      setTimeout,
      getComputedStyle: () => ({ backgroundColor: 'rgb(33, 33, 33)' })
    });
    vi.stubGlobal('document', {
      documentElement: docEl,
      body,
      activeElement: null,
      createElement: (tag: string) => createFakeDomElement(tag)
    });

    // Build a live wide table with sticky inline styles + alignment + ignored toolbar node
    const table = createFakeDomElement('table');
    const thead = createFakeDomElement('thead');
    const hRow = createFakeDomElement('tr');
    const th0 = createFakeDomElement('th', '服务模块');
    th0.style.position = 'sticky';
    th0.style.left = '0px';
    const th1 = createFakeDomElement('th', 'P99 延迟');
    th1.style.textAlign = 'right';
    const th2 = createFakeDomElement('th', '优化说明');
    hRow.appendChild(th0);
    hRow.appendChild(th1);
    hRow.appendChild(th2);
    thead.appendChild(hRow);

    const tbody = createFakeDomElement('tbody');
    const bRow = createFakeDomElement('tr');
    const td0 = createFakeDomElement('td', 'gateway-sg');
    const td1 = createFakeDomElement('td', '48.2ms');
    td1.style.textAlign = 'right';
    const td2 = createFakeDomElement('td', '保留完整 .ui-rich-table-wrap 样式并按列宽优雅折行，不出现扁长图与降倍率发糊');
    bRow.appendChild(td0);
    bRow.appendChild(td1);
    bRow.appendChild(td2);
    tbody.appendChild(bRow);

    const ignoredToolbar = createFakeDomElement('div', 'should-remove');
    ignoredToolbar.className = 'ui-rich-table-actions';
    table.appendChild(ignoredToolbar);
    table.appendChild(thead);
    table.appendChild(tbody);

    let capturedStage: FakeDomElement | null = null;
    domToBlobMock.mockImplementationOnce(async (el: FakeDomElement) => {
      capturedStage = el;
      return new Blob(['fake-png'], { type: 'image/png' });
    });

    const result = await rasterizeTableToPngBlob(table as unknown as HTMLTableElement, {
      widthPx: 960
    });

    expect(result.scale).toBe(2);
    expect(result.clampedScale).toBe(false);
    expect(result.logicalWidth).toBe(960);
    expect(result.width).toBe(1920);
    // Stage cleaned up from body
    expect(body.children).toHaveLength(0);

    expect(capturedStage).not.toBeNull();
    const stage = capturedStage!;
    expect(stage.getAttribute('data-table-export-stage')).toBe('true');
    expect(stage.getAttribute('data-table-export-theme')).toBe('dark');
    expect(stage.className).toContain('ui-table-export-stage');
    expect(stage.className).toContain('markdown');
    expect(stage.style.width).toBe('960px');

    const richWrap = stage.querySelector('.ui-rich-table-wrap');
    expect(richWrap).not.toBeNull();
    expect(richWrap!.getAttribute('data-table-export')).toBe('true');

    const clonedTable = stage.querySelector('table')!;
    expect(clonedTable.style.tableLayout).toBe('fixed');
    expect(clonedTable.querySelector('.ui-rich-table-actions')).toBeNull();

    const cols = clonedTable.querySelectorAll('col');
    expect(cols).toHaveLength(3);
    const clonedThs = clonedTable.querySelectorAll('th');
    expect(clonedThs[0]!.style.position).toBeUndefined();
    expect(clonedThs[1]!.style.textAlign).toBe('right');
  });
});
