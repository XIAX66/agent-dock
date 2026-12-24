import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, resetLocaleForTest } from './i18n';
import {
  buildSelectionExportFilename,
  extractRangeMarkdown,
  extractSelectionMarkdown,
  type SelectionRangeLike
} from './selection-image-export';
import {
  SelectionImageExportDialog,
  SelectionSnippetShareCard
} from './SelectionImageExportDialog';

interface TestNode {
  nodeType: number;
  tagName: string;
  nodeName?: string;
  className?: string;
  attrs?: Record<string, string>;
  style?: { textAlign?: string };
  checked?: boolean;
  cellIndex?: number;
  textContent: string | null;
  childNodes: TestNode[];
  parentElement?: TestNode | null;
  getAttribute(name: string): string | null;
  closest?(selector: string): TestNode | null;
}

function txt(value: string): TestNode {
  return {
    nodeType: 3,
    tagName: '',
    textContent: value,
    childNodes: [],
    parentElement: null,
    getAttribute: () => null
  };
}

function el(
  tag: string,
  options: {
    className?: string;
    attrs?: Record<string, string>;
    style?: { textAlign?: string };
    checked?: boolean;
    cellIndex?: number;
  } = {},
  children: Array<TestNode | string> = []
): TestNode {
  const attrs: Record<string, string> = { ...(options.attrs ?? {}) };
  if (options.className) attrs.class = options.className;
  const childNodes = children.map(c => (typeof c === 'string' ? txt(c) : c));
  const node: TestNode = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    className: options.className ?? '',
    attrs,
    style: options.style,
    checked: options.checked,
    cellIndex: options.cellIndex,
    get textContent() {
      return childNodes.map(c => c.textContent ?? '').join('');
    },
    childNodes,
    parentElement: null,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name]! : null;
    },
    closest(selector: string): TestNode | null {
      let cursor: TestNode | null = node;
      while (cursor) {
        if (selector === '[data-assistant-output]' && cursor.getAttribute('data-assistant-output') !== null) {
          return cursor;
        }
        cursor = cursor.parentElement ?? null;
      }
      return null;
    }
  };
  for (const child of childNodes) {
    child.parentElement = node;
  }
  return node;
}

function frag(children: Array<TestNode | string>): TestNode {
  const childNodes = children.map(c => (typeof c === 'string' ? txt(c) : c));
  return {
    nodeType: 11,
    tagName: '',
    get textContent() {
      return childNodes.map(c => c.textContent ?? '').join('');
    },
    childNodes,
    parentElement: null,
    getAttribute: () => null
  };
}

function makeRange(input: {
  commonAncestor: TestNode;
  start?: TestNode;
  end?: TestNode;
  cloned: TestNode;
}): SelectionRangeLike {
  return {
    commonAncestorContainer: input.commonAncestor,
    startContainer: input.start ?? input.commonAncestor,
    endContainer: input.end ?? input.commonAncestor,
    cloneContents: () => input.cloned
  };
}

describe('selection-image-export Markdown extraction (#115)', () => {
  it('extracts headings, inline styles, links, code, blockquotes, lists, and horizontal rules', () => {
    const assistantRoot = el('div', { attrs: { 'data-assistant-output': '' } });
    const cloned = frag([
      el('h2', {}, ['核心结论']),
      el('p', {}, [
        '这里包含 ',
        el('strong', {}, ['加粗']),
        '、',
        el('em', {}, ['斜体']),
        '、',
        el('code', {}, ['inline_code']),
        ' 与 ',
        el('a', { attrs: { href: 'https://example.com' } }, ['文档链接']),
        '。'
      ]),
      el('ul', {}, [
        el('li', {}, [
          '第一项',
          el('ul', {}, [el('li', {}, ['嵌套子项'])])
        ]),
        el('li', {}, [
          el('input', { attrs: { type: 'checkbox' }, checked: true }),
          '已完成步骤'
        ])
      ]),
      el('blockquote', {}, [el('p', {}, ['这是一段重要引用'])]),
      el('hr')
    ]);

    const md = extractRangeMarkdown(makeRange({ commonAncestor: assistantRoot, cloned }));
    expect(md).toBe([
      '## 核心结论',
      '',
      '这里包含 **加粗**、*斜体*、`inline_code` 与 [文档链接](https://example.com)。',
      '',
      '- 第一项\n  - 嵌套子项\n- [x] 已完成步骤',
      '',
      '> 这是一段重要引用',
      '',
      '---'
    ].join('\n'));
  });

  it('preserves ordered list numbering when selecting partial items (e.g. items 3 and 4)', () => {
    const li1 = el('li', {}, ['第一步']);
    const li2 = el('li', {}, ['第二步']);
    const li3 = el('li', {}, ['第三步：校验配置']);
    const li4 = el('li', {}, ['第四步：重启验证']);
    const ol = el('ol', {}, [li1, li2, li3, li4]);
    el('div', { attrs: { 'data-assistant-output': '' } }, [ol]);

    const cloned = frag([
      el('li', {}, ['第三步：校验配置']),
      el('li', {}, ['第四步：重启验证'])
    ]);
    const md = extractRangeMarkdown(makeRange({
      commonAncestor: ol,
      start: li3.childNodes[0]!,
      end: li4.childNodes[0]!,
      cloned
    }));
    expect(md).toBe('3. 第三步：校验配置\n4. 第四步：重启验证');
  });

  it('auto-inherits matching thead headers and alignments when selecting partial tbody table rows', () => {
    const th0 = el('th', { style: { textAlign: 'left' }, cellIndex: 0 }, ['模型']);
    const th1 = el('th', { style: { textAlign: 'right' }, cellIndex: 1 }, ['上下文']);
    const th2 = el('th', { style: { textAlign: 'center' }, cellIndex: 2 }, ['推理']);
    const thead = el('thead', {}, [el('tr', {}, [th0, th1, th2])]);

    const td0 = el('td', { cellIndex: 0 }, ['Claude Sonnet 5.5']);
    const td1 = el('td', { cellIndex: 1 }, ['400K']);
    const td2 = el('td', { cellIndex: 2 }, ['支持']);
    const row2 = el('tr', {}, [td0, td1, td2]);
    const tbody = el('tbody', {}, [row2]);
    const table = el('table', {}, [thead, tbody]);
    el('div', { attrs: { 'data-assistant-output': '' } }, [table]);

    const cloned = frag([
      el('tr', {}, [
        el('td', {}, ['Claude Sonnet 5.5']),
        el('td', {}, ['400K']),
        el('td', {}, ['支持'])
      ]),
      el('tr', {}, [
        el('td', {}, ['GLM-5.3']),
        el('td', {}, ['300K']),
        el('td', {}, ['支持'])
      ])
    ]);

    const md = extractRangeMarkdown(makeRange({
      commonAncestor: tbody,
      start: td0.childNodes[0]!,
      cloned
    }));
    expect(md).toBe([
      '| 模型 | 上下文 | 推理 |',
      '| :--- | ---: | :---: |',
      '| Claude Sonnet 5.5 | 400K | 支持 |',
      '| GLM-5.3 | 300K | 支持 |'
    ].join('\n'));
  });

  it('keeps single-cell table selections as clean inline text instead of a 1x1 box', () => {
    const codeNode = el('code', {}, ['omp models --json']);
    const td = el('td', {}, ['执行 ', codeNode]);
    const table = el('table', {}, [el('tbody', {}, [el('tr', {}, [td])])]);
    el('div', { attrs: { 'data-assistant-output': '' } }, [table]);

    const md = extractRangeMarkdown(makeRange({
      commonAncestor: td,
      cloned: frag([txt('执行 '), el('code', {}, ['omp models --json'])])
    }));
    expect(md).toBe('执行 `omp models --json`');
  });

  it('extracts multi-line code blocks with language and indentation while stripping copy button chrome', () => {
    const line1 = el('span', { className: 'token-line block' }, ['function greet(name: string) {']);
    const line2 = el('span', { className: 'token-line block' }, ['  return `hello ${name}`;']);
    const line3 = el('span', { className: 'token-line block' }, ['}']);
    const codeEl = el('code', {}, [line1, line2, line3]);
    const preEl = el('pre', { className: 'prism-code language-typescript' }, [codeEl]);
    const copyBtn = el('button', { attrs: { 'aria-label': '复制代码' } }, ['复制']);
    const header = el('div', {}, [el('span', {}, ['typescript']), copyBtn]);
    const renderer = el('div', { className: 'code-renderer' }, [header, preEl]);
    const assistantRoot = el('div', { attrs: { 'data-assistant-output': '' } }, [renderer]);

    // 1. 完整代码块选区（含顶栏与复制按钮）：剔除「复制」文案，保留语言与换行缩进。
    const fullMd = extractRangeMarkdown(makeRange({
      commonAncestor: assistantRoot,
      cloned: frag([renderer])
    }));
    expect(fullMd).toBe([
      '```typescript',
      'function greet(name: string) {',
      '  return `hello ${name}`;',
      '}',
      '```'
    ].join('\n'));

    // 2. 局部代码行选区（commonAncestor 在 code 内部）：仍保留语言与代码围栏。
    const partialMd = extractRangeMarkdown(makeRange({
      commonAncestor: codeEl,
      cloned: frag([
        el('span', { className: 'token-line block' }, ['  return `hello ${name}`;']),
        el('span', { className: 'token-line block' }, ['}'])
      ])
    }));
    expect(partialMd).toBe([
      '```typescript',
      '  return `hello ${name}`;',
      '}',
      '```'
    ].join('\n'));
  });

  it('preserves heading and callout context on partial selections and ignores blank selections', () => {
    const h3 = el('h3', {}, ['排查结论']);
    const calloutBody = el('div', { className: 'ui-rich-callout-body' }, [el('p', {}, ['务必先校验缓存指纹'])]);
    const callout = el('div', { className: 'ui-rich-callout', attrs: { 'data-callout': 'tip' } }, [calloutBody]);
    el('div', { attrs: { 'data-assistant-output': '' } }, [h3, callout]);

    expect(extractRangeMarkdown(makeRange({
      commonAncestor: h3,
      cloned: frag([txt('排查结论')])
    }))).toBe('### 排查结论');

    expect(extractRangeMarkdown(makeRange({
      commonAncestor: calloutBody,
      cloned: frag([el('p', {}, ['务必先校验缓存指纹'])])
    }))).toBe('> [!TIP]\n> 务必先校验缓存指纹');

    expect(extractSelectionMarkdown(null, '   \n\t  ')).toEqual({ markdown: '', plainText: '' });
  });

  it('inherits table header and ordered-list start index on cross-block selections starting mid-element', () => {
    const thead = el('thead', {}, [
      el('tr', {}, [
        el('th', { attrs: { align: 'left' } }, ['维度']),
        el('th', { attrs: { align: 'right' } }, ['结果'])
      ])
    ]);
    const liveRow2Td1 = el('td', { cellIndex: 0 }, ['OMP 模型']);
    const liveRow2 = el('tr', {}, [liveRow2Td1, el('td', { cellIndex: 1 }, ['52 个'])]);
    const liveTable = el('table', {}, [thead, el('tbody', {}, [liveRow2])]);
    const tableWrap = el('div', { className: 'markdown-table-scroll' }, [liveTable]);
    const liveP = el('p', {}, ['补充说明']);
    const assistantRoot = el('div', { attrs: { 'data-assistant-output': '' } }, [tableWrap, liveP]);

    const clonedTableNoHead = el('div', { className: 'markdown-table-scroll' }, [
      el('table', {}, [
        el('tbody', {}, [
          el('tr', {}, [el('td', {}, ['OMP 模型']), el('td', {}, ['52 个'])])
        ])
      ])
    ]);
    const crossTableMd = extractRangeMarkdown(makeRange({
      commonAncestor: assistantRoot,
      start: liveRow2Td1,
      end: liveP,
      cloned: frag([clonedTableNoHead, el('p', {}, ['补充说明'])])
    }));
    expect(crossTableMd).toBe([
      '| 维度 | 结果 |',
      '| :--- | ---: |',
      '| OMP 模型 | 52 个 |',
      '',
      '补充说明'
    ].join('\n'));

    const li1 = el('li', {}, ['一']);
    const li2 = el('li', {}, ['二']);
    const li3 = el('li', {}, ['三']);
    const liveOl = el('ol', {}, [li1, li2, li3]);
    const afterOlP = el('p', {}, ['收尾段落']);
    const olRoot = el('div', { attrs: { 'data-assistant-output': '' } }, [liveOl, afterOlP]);

    const crossOlMd = extractRangeMarkdown(makeRange({
      commonAncestor: olRoot,
      start: li3,
      end: afterOlP,
      cloned: frag([el('ol', {}, [el('li', {}, ['三'])]), el('p', {}, ['收尾段落'])])
    }));
    expect(crossOlMd).toBe('3. 三\n\n收尾段落');
  });

  it('generates clean sanitized PNG filenames', () => {
    const fixedDate = new Date(2026, 11, 16, 19, 5);
    expect(buildSelectionExportFilename('排查 / OMP 模型: 列表?', fixedDate))
      .toBe('agentdock-excerpt-排查-OMP-模型-列表-20261216-1905.png');
    expect(buildSelectionExportFilename('', fixedDate))
      .toBe('agentdock-excerpt-20261216-1905.png');
  });
});

describe('SelectionSnippetShareCard & SelectionImageExportDialog rendering (#115)', () => {
  const sampleMarkdown = [
    '## 关键对比',
    '',
    '| 指标 | 变更前 | 变更后 |',
    '| :--- | ---: | ---: |',
    '| 耗时 | 1200ms | 180ms |',
    '',
    '```ts',
    'export const ok = true;',
    '```'
  ].join('\n');

  it('renders rich Markdown card in both light/compact and dark/standard modes', () => {
    const lightHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SelectionSnippetShareCard, {
          sessionTitle: '模型探测修复',
          agentId: 'codex',
          agentName: 'Codex',
          modelLabel: 'gpt-5.4',
          markdown: sampleMarkdown,
          cardTheme: 'light',
          widthMode: 'compact',
          showMeta: true
        })
      )
    );
    expect(lightHtml).toContain('data-testid="selection-share-card"');
    expect(lightHtml).toContain('data-card-theme="light"');
    expect(lightHtml).toContain('width:560px');
    expect(lightHtml).toContain('selection-share-card-header');
    expect(lightHtml).toContain('selection-share-card-footer');
    expect(lightHtml).toContain('<table');
    expect(lightHtml).toContain('code-renderer');
    expect(lightHtml).toContain('关键对比');

    const darkNoMetaHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SelectionSnippetShareCard, {
          sessionTitle: '模型探测修复',
          markdown: sampleMarkdown,
          cardTheme: 'dark',
          widthMode: 'standard',
          showMeta: false
        })
      )
    );
    expect(darkNoMetaHtml).toContain('data-card-theme="dark"');
    expect(darkNoMetaHtml).toContain('width:720px');
    expect(darkNoMetaHtml).not.toContain('selection-share-card-header');
    expect(darkNoMetaHtml).not.toContain('selection-share-card-footer');
  });

  it('renders SelectionImageExportDialog with copy and download PNG controls', () => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SelectionImageExportDialog, {
          sessionTitle: '局部导出验证',
          agentId: 'codex',
          agentName: 'Codex',
          payload: { markdown: sampleMarkdown, plainText: '关键对比' },
          onClose: () => {}
        })
      )
    );
    expect(html).toContain('selection-image-export-dialog');
    expect(html).toContain('selection-export-copy-btn');
    expect(html).toContain('selection-export-download-btn');
    expect(html).toContain('复制图片');
    expect(html).toContain('下载 PNG');
    expect(html).toContain('selection-width-preset-compact');
    expect(html).toContain('selection-width-preset-standard');
    expect(html).toContain('selection-width-preset-wide');
    expect(html).toContain('selection-width-preset-ultrawide');
    expect(html).toContain('selection-width-custom-input');
    expect(html).toContain('720px · @2x PNG');
  });

  it('supports wide/ultrawide presets, custom width, wide-table expansion, and zero CJK leakage in en-US (#180)', () => {
    const wideTableMarkdown = [
      '| Service | Region | Protocol | P50 | P99 | Error | QPS | Owner | Notes |',
      '| :--- | :--- | :--- | ---: | ---: | ---: | ---: | :--- | :--- |',
      '| gateway-sg | ap-southeast-1 | HTTP/3 | 12ms | 68ms | 0.01% | 48k | Core Infra | Connection pool warm-up enabled |'
    ].join('\n');

    resetLocaleForTest('en-US', 'en-US');
    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(
          TooltipProvider,
          null,
          createElement(SelectionImageExportDialog, {
            sessionTitle: 'Wide Table Export',
            agentId: 'codex',
            agentName: 'Codex',
            initialWidthPx: 960,
            payload: { markdown: wideTableMarkdown, plainText: 'Service' },
            onClose: () => {}
          })
        )
      )
    );
    expect(enHtml).toContain('width:960px');
    expect(enHtml).toContain('data-card-width-tier="wide"');
    expect(enHtml).toContain('960px · @2x PNG');
    expect(enHtml).toContain('selection-width-fit-table-btn');
    expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);

    const customHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(
          TooltipProvider,
          null,
          createElement(SelectionSnippetShareCard, {
            sessionTitle: 'Custom Width Card',
            markdown: wideTableMarkdown,
            cardTheme: 'dark',
            widthPx: 1440,
            showMeta: true
          })
        )
      )
    );
    expect(customHtml).toContain('width:1440px');
    expect(customHtml).toContain('data-card-width="custom"');
    expect(customHtml).toContain('data-card-width-px="1440"');
    expect(customHtml).toContain('data-card-width-tier="ultrawide"');
  });
});
