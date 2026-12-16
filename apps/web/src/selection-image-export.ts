import { normalizeQuotedText } from './selection-quote';

export interface SelectionExportPayload {
  /** 从选区 DOM 结构还原的高保真 Markdown，供静态分享卡重新按目标主题渲染。 */
  markdown: string;
  /** 规范化后的纯文本兜底（便于空内容检查或降级）。 */
  plainText: string;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_FRAGMENT_NODE = 11;

interface NodeLike {
  nodeType: number;
  nodeName?: string;
  textContent: string | null;
  childNodes: ArrayLike<NodeLike>;
  parentElement?: ElementLike | null;
}

interface ElementLike extends NodeLike {
  tagName: string;
  className?: string;
  getAttribute(name: string): string | null;
  hasAttribute?(name: string): boolean;
  closest?(selector: string): ElementLike | null;
  querySelector?(selector: string): ElementLike | null;
  querySelectorAll?(selector: string): ArrayLike<ElementLike>;
  children?: ArrayLike<ElementLike>;
  style?: { textAlign?: string };
  cellIndex?: number;
}

function isElement(node: NodeLike | null | undefined): node is ElementLike {
  return Boolean(node && node.nodeType === ELEMENT_NODE);
}

function isText(node: NodeLike | null | undefined): boolean {
  return Boolean(node && node.nodeType === TEXT_NODE);
}

function tagOf(el: ElementLike): string {
  return (el.tagName || el.nodeName || '').toUpperCase();
}

function classListOf(el: ElementLike): string[] {
  const raw = typeof el.className === 'string' ? el.className : (el.getAttribute('class') ?? '');
  return raw.trim().split(/\s+/).filter(Boolean);
}

function hasClass(el: ElementLike, name: string): boolean {
  return classListOf(el).includes(name);
}

function elementOf(node: NodeLike | null | undefined): ElementLike | null {
  if (!node) return null;
  return isElement(node) ? node : (node.parentElement ?? null);
}

function childArray(node: NodeLike): NodeLike[] {
  return Array.from(node.childNodes ?? []);
}

function findDirectChildByTag(parent: NodeLike, tag: string): ElementLike | null {
  const target = tag.toUpperCase();
  for (const child of childArray(parent)) {
    if (isElement(child) && tagOf(child) === target) return child;
  }
  return null;
}

function findDescendantsByTag(root: NodeLike, tag: string): ElementLike[] {
  const target = tag.toUpperCase();
  const out: ElementLike[] = [];
  const walk = (node: NodeLike) => {
    for (const child of childArray(node)) {
      if (!isElement(child)) continue;
      if (tagOf(child) === target) out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function findFirstDescendant(root: NodeLike, predicate: (el: ElementLike) => boolean): ElementLike | null {
  for (const child of childArray(root)) {
    if (!isElement(child)) continue;
    if (predicate(child)) return child;
    const nested = findFirstDescendant(child, predicate);
    if (nested) return nested;
  }
  return null;
}

function closestAncestor(start: ElementLike | null, stopAt: ElementLike | null, predicate: (el: ElementLike) => boolean): ElementLike | null {
  let cursor: ElementLike | null = start;
  while (cursor && cursor !== stopAt) {
    if (predicate(cursor)) return cursor;
    cursor = cursor.parentElement ?? null;
  }
  return null;
}

function extractLanguageFromClass(raw: string | null | undefined): string {
  if (!raw) return '';
  const match = /(?:^|\s)language-([\w#+-]+)/i.exec(raw);
  return match?.[1]?.toLowerCase() ?? '';
}

function detectCodeLanguage(container: ElementLike | null, fallbackNode?: NodeLike): string {
  const inspect = (el: ElementLike | null): string => {
    if (!el) return '';
    const own = extractLanguageFromClass(typeof el.className === 'string' ? el.className : el.getAttribute('class'));
    if (own) return own;
    const pre = tagOf(el) === 'PRE' ? el : findFirstDescendant(el, item => tagOf(item) === 'PRE');
    if (pre) {
      const preLang = extractLanguageFromClass(typeof pre.className === 'string' ? pre.className : pre.getAttribute('class'));
      if (preLang) return preLang;
      const code = findFirstDescendant(pre, item => tagOf(item) === 'CODE');
      if (code) {
        const codeLang = extractLanguageFromClass(typeof code.className === 'string' ? code.className : code.getAttribute('class'));
        if (codeLang) return codeLang;
      }
    }
    if (hasClass(el, 'code-renderer')) {
      const header = childArray(el).find(child => isElement(child) && tagOf(child) === 'DIV') as ElementLike | undefined;
      const labelSpan = header ? findFirstDescendant(header, item => tagOf(item) === 'SPAN') : null;
      const label = labelSpan?.textContent?.trim().toLowerCase() ?? '';
      if (label && label !== 'text' && label !== 'code' && /^[a-z0-9#+-]{1,24}$/i.test(label)) {
        return label;
      }
    }
    return '';
  };

  return inspect(container) || (fallbackNode && isElement(fallbackNode) ? inspect(fallbackNode) : '');
}

/**
 * 从 Prism / Markdown `<pre><code>` 选区片段中提取纯净代码文本，
 * 保留每行缩进与空行，同时彻底剔除 `.code-renderer` 顶栏语言名与「复制」按钮文案。
 */
export function extractCodeTextFromNode(root: NodeLike): string {
  const pre = isElement(root) && tagOf(root) === 'PRE'
    ? root
    : findFirstDescendant(root, el => tagOf(el) === 'PRE');
  const code = pre
    ? (findFirstDescendant(pre, el => tagOf(el) === 'CODE') ?? pre)
    : (isElement(root) && tagOf(root) === 'CODE' ? root : findFirstDescendant(root, el => tagOf(el) === 'CODE'));
  const target: NodeLike = code ?? pre ?? root;

  const collectTextSkippingChrome = (node: NodeLike): string => {
    if (isText(node)) return node.textContent ?? '';
    if (!isElement(node)) {
      return childArray(node).map(collectTextSkippingChrome).join('');
    }
    const tag = tagOf(node);
    if (tag === 'BUTTON' || tag === 'SCRIPT' || tag === 'STYLE') return '';
    if (node.getAttribute('data-export-ignore') === 'true') return '';
    if (tag === 'BR') return '\n';
    return childArray(node).map(collectTextSkippingChrome).join('');
  };

  // Prism 渲染每一行时会包一层 `.token-line` 或 `span.block`，逐行用 `\n` 连接防止行粘连。
  const children = childArray(target);
  const lineSpans = children.filter(
    child => isElement(child) && tagOf(child) === 'SPAN' && (hasClass(child, 'token-line') || hasClass(child, 'block'))
  );
  if (lineSpans.length > 0) {
    const parts: string[] = [];
    for (const child of children) {
      if (isElement(child) && tagOf(child) === 'SPAN' && (hasClass(child, 'token-line') || hasClass(child, 'block'))) {
        parts.push(collectTextSkippingChrome(child).replace(/\r\n?/g, '\n').replace(/\n$/, ''));
      } else if (isText(child)) {
        const raw = (child.textContent ?? '').replace(/\r\n?/g, '\n');
        if (raw) parts.push(raw);
      } else if (isElement(child)) {
        const tag = tagOf(child);
        if (tag === 'BUTTON') continue;
        parts.push(collectTextSkippingChrome(child).replace(/\r\n?/g, '\n'));
      }
    }
    return parts.join('\n').replace(/^\n+|\n+$/g, '');
  }

  // 若用户选中了 `.code-renderer` 的顶栏 + `<pre>`，只取 `<pre>` 跳过顶栏按钮/语言标签。
  if (isElement(target) && hasClass(target, 'code-renderer')) {
    const preChild = findFirstDescendant(target, el => tagOf(el) === 'PRE');
    if (preChild) return extractCodeTextFromNode(preChild);
  }

  return collectTextSkippingChrome(target).replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
}

function wrapFencedCodeBlock(code: string, language: string): string {
  const longestBacktickRun = Math.max(0, ...Array.from(code.matchAll(/`+/g), m => m[0].length));
  const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));
  const lang = language.replace(/[^a-z0-9#+-]/gi, '').toLowerCase();
  return `${fence}${lang}\n${code}\n${fence}`;
}

function wrapInlineCode(text: string): string {
  const longestRun = Math.max(0, ...Array.from(text.matchAll(/`+/g), m => m[0].length));
  const ticks = '`'.repeat(longestRun + 1);
  const needsSpacePadding = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ') && text.trim().length > 0);
  return needsSpacePadding ? `${ticks} ${text} ${ticks}` : `${ticks}${text}${ticks}`;
}

function escapeTableCell(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .trim()
    .replace(/\|/g, '\\|')
    .replace(/\n+/g, '<br/>');
}

type TableAlignment = 'left' | 'center' | 'right' | 'none';

function readCellAlignment(cell: ElementLike): TableAlignment {
  const styleAlign = cell.style?.textAlign?.trim().toLowerCase();
  const attrAlign = cell.getAttribute('align')?.trim().toLowerCase();
  const inlineStyle = cell.getAttribute('style') ?? '';
  const styleMatch = /text-align\s*:\s*(left|center|right)/i.exec(inlineStyle)?.[1]?.toLowerCase();
  const resolved = styleAlign || attrAlign || styleMatch || '';
  if (resolved === 'center' || resolved === 'right' || resolved === 'left') return resolved;
  return 'none';
}

function alignmentDivider(align: TableAlignment): string {
  if (align === 'center') return ':---:';
  if (align === 'right') return '---:';
  if (align === 'left') return ':---';
  return '---';
}

function isFileLinkButton(el: ElementLike): boolean {
  if (tagOf(el) !== 'BUTTON') return false;
  if (hasClass(el, 'pr-page-citation')) return false;
  return Boolean(el.getAttribute('title') && hasClass(el, 'text-link'));
}

function isIgnorableChrome(el: ElementLike): boolean {
  const tag = tagOf(el);
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return true;
  if (el.getAttribute('data-export-ignore') === 'true') return true;
  if (tag === 'BUTTON' && !isFileLinkButton(el)) return true;
  if (tag === 'INPUT' && el.getAttribute('type')?.toLowerCase() === 'checkbox') return false;
  if (el.getAttribute('aria-hidden') === 'true' && !hasClass(el, 'katex') && !hasClass(el, 'katex-display')) {
    return true;
  }
  return false;
}

function extractKatexTex(el: ElementLike): string {
  const annotation = findFirstDescendant(
    el,
    node => tagOf(node) === 'ANNOTATION' && (node.getAttribute('encoding') ?? '').toLowerCase().includes('tex')
  );
  return annotation?.textContent?.trim() ?? '';
}

function serializeInline(node: NodeLike): string {
  if (isText(node)) {
    return (node.textContent ?? '').replace(/\r\n?/g, '\n');
  }
  if (!isElement(node)) {
    return childArray(node).map(serializeInline).join('');
  }
  if (isIgnorableChrome(node)) return '';

  const tag = tagOf(node);

  if (hasClass(node, 'katex-display')) {
    const tex = extractKatexTex(node);
    return tex ? `$$${tex}$$` : '';
  }
  if (hasClass(node, 'katex')) {
    const tex = extractKatexTex(node);
    return tex ? `$${tex}$` : '';
  }

  if (tag === 'BR') return '  \n';
  if (tag === 'IMG') {
    const src = node.getAttribute('src')?.trim() ?? '';
    const alt = (node.getAttribute('alt') ?? '').replace(/[\[\]]/g, '');
    return src ? `![${alt}](${src})` : alt;
  }
  if (tag === 'CODE') {
    const text = (node.textContent ?? '').replace(/\r\n?/g, ' ').replace(/\n/g, ' ');
    return text ? wrapInlineCode(text) : '';
  }
  if (tag === 'KBD') {
    const text = (node.textContent ?? '').trim();
    return text ? wrapInlineCode(text) : '';
  }
  if (tag === 'STRONG' || tag === 'B') {
    const inner = serializeChildrenInline(node);
    if (!inner.trim()) return inner;
    const lead = inner.match(/^\s*/)?.[0] ?? '';
    const trail = inner.match(/\s*$/)?.[0] ?? '';
    return `${lead}**${inner.trim()}**${trail}`;
  }
  if (tag === 'EM' || tag === 'I') {
    const inner = serializeChildrenInline(node);
    if (!inner.trim()) return inner;
    const lead = inner.match(/^\s*/)?.[0] ?? '';
    const trail = inner.match(/\s*$/)?.[0] ?? '';
    return `${lead}*${inner.trim()}*${trail}`;
  }
  if (tag === 'DEL' || tag === 'S') {
    const inner = serializeChildrenInline(node);
    if (!inner.trim()) return inner;
    const lead = inner.match(/^\s*/)?.[0] ?? '';
    const trail = inner.match(/\s*$/)?.[0] ?? '';
    return `${lead}~~${inner.trim()}~~${trail}`;
  }
  if (tag === 'MARK') {
    const inner = serializeChildrenInline(node);
    if (!inner.trim()) return inner;
    const lead = inner.match(/^\s*/)?.[0] ?? '';
    const trail = inner.match(/\s*$/)?.[0] ?? '';
    return `${lead}==${inner.trim()}==${trail}`;
  }
  if (tag === 'A') {
    const inner = serializeChildrenInline(node).trim();
    const href = node.getAttribute('href')?.trim() ?? '';
    if (!inner) return '';
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return inner;
    return `[${inner}](${href})`;
  }
  if (isFileLinkButton(node)) {
    const text = serializeChildrenInline(node).trim();
    return text ? wrapInlineCode(text) : '';
  }
  if (tag === 'INPUT' && node.getAttribute('type')?.toLowerCase() === 'checkbox') {
    return '';
  }
  if (tag === 'SVG') return '';

  return serializeChildrenInline(node);
}

function serializeChildrenInline(node: NodeLike): string {
  return childArray(node).map(serializeInline).join('');
}

function serializeTableRowsToMarkdown(
  headerCells: string[] | null,
  bodyRows: string[][],
  alignments: TableAlignment[]
): string {
  const allRows = headerCells ? [headerCells, ...bodyRows] : bodyRows;
  if (allRows.length === 0) return '';
  const colCount = Math.max(
    headerCells?.length ?? 0,
    ...bodyRows.map(row => row.length),
    alignments.length
  );
  if (colCount === 0) return '';

  const padRow = (row: string[]) => {
    const next = row.slice(0, colCount);
    while (next.length < colCount) next.push('');
    return `| ${next.join(' | ')} |`;
  };

  const resolvedHeader = headerCells ?? bodyRows[0]!;
  const resolvedBody = headerCells ? bodyRows : bodyRows.slice(1);
  const dividers = Array.from({ length: colCount }, (_, idx) => alignmentDivider(alignments[idx] ?? 'none'));

  const lines = [
    padRow(resolvedHeader),
    `| ${dividers.join(' | ')} |`,
    ...resolvedBody.map(padRow)
  ];
  return lines.join('\n');
}

function readRowCells(tr: ElementLike): { cells: string[]; alignments: TableAlignment[]; isHeaderRow: boolean } {
  const cellEls = childArray(tr).filter(
    child => isElement(child) && (tagOf(child) === 'TH' || tagOf(child) === 'TD')
  ) as ElementLike[];
  const cells = cellEls.map(cell => escapeTableCell(serializeChildrenInline(cell)));
  const alignments = cellEls.map(readCellAlignment);
  const isHeaderRow = cellEls.length > 0 && cellEls.every(cell => tagOf(cell) === 'TH');
  return { cells, alignments, isHeaderRow };
}

function serializeTableElement(table: ElementLike): string {
  const thead = findDirectChildByTag(table, 'THEAD');
  const tbody = findDirectChildByTag(table, 'TBODY');

  let headerCells: string[] | null = null;
  let alignments: TableAlignment[] = [];
  const bodyRows: string[][] = [];

  if (thead) {
    const headerRow = findDescendantsByTag(thead, 'TR')[0];
    if (headerRow) {
      const parsed = readRowCells(headerRow);
      if (parsed.cells.length > 0) {
        headerCells = parsed.cells;
        alignments = parsed.alignments;
      }
    }
  }

  const bodyRowEls = tbody
    ? findDescendantsByTag(tbody, 'TR')
    : findDescendantsByTag(table, 'TR').filter(tr => !thead || !findDescendantsByTag(thead, 'TR').includes(tr));

  for (const tr of bodyRowEls) {
    const parsed = readRowCells(tr);
    if (parsed.cells.length === 0) continue;
    if (!headerCells && parsed.isHeaderRow) {
      headerCells = parsed.cells;
      alignments = parsed.alignments;
      continue;
    }
    if (!alignments.length && parsed.alignments.some(a => a !== 'none')) {
      alignments = parsed.alignments;
    }
    bodyRows.push(parsed.cells);
  }

  return serializeTableRowsToMarkdown(headerCells, bodyRows, alignments);
}

function detectListItemTaskPrefix(li: ElementLike): string {
  const firstCheckbox = findFirstDescendant(
    li,
    el => tagOf(el) === 'INPUT' && el.getAttribute('type')?.toLowerCase() === 'checkbox'
  );
  if (!firstCheckbox) return '';
  const checkedAttr = firstCheckbox.getAttribute('checked');
  const checkedProp = (firstCheckbox as unknown as { checked?: boolean }).checked;
  const isChecked = checkedProp === true || checkedAttr !== null;
  return isChecked ? '[x] ' : '[ ] ';
}

function serializeListItem(li: ElementLike, marker: string, depth: number): string {
  const indent = '  '.repeat(depth);
  const taskPrefix = detectListItemTaskPrefix(li);
  const inlineParts: string[] = [];
  const nestedBlocks: string[] = [];

  for (const child of childArray(li)) {
    if (isElement(child)) {
      const tag = tagOf(child);
      if (tag === 'UL' || tag === 'OL') {
        const nested = serializeListElement(child, depth + 1);
        if (nested) nestedBlocks.push(nested);
        continue;
      }
      if (tag === 'P') {
        const text = serializeChildrenInline(child).trim();
        if (text) {
          if (inlineParts.length === 0 && nestedBlocks.length === 0) {
            inlineParts.push(text);
          } else {
            nestedBlocks.push(`${indent}  ${text}`);
          }
        }
        continue;
      }
      if (tag === 'PRE' || hasClass(child, 'code-renderer') || tag === 'BLOCKQUOTE' || tag === 'TABLE' || hasClass(child, 'markdown-table-scroll')) {
        const block = serializeBlockElement(child, depth + 1);
        if (block) {
          nestedBlocks.push(block.split('\n').map(line => (line ? `${indent}  ${line}` : '')).join('\n'));
        }
        continue;
      }
    }
    const piece = serializeInline(child);
    if (piece) inlineParts.push(piece);
  }

  const head = inlineParts.join('').replace(/\s+/g, ' ').trim();
  const firstLine = `${indent}${marker}${taskPrefix}${head}`.trimEnd();
  if (!nestedBlocks.length) return firstLine;
  return `${firstLine}\n${nestedBlocks.join('\n')}`;
}

function serializeListElement(list: ElementLike, depth: number, startOverride?: number): string {
  const ordered = tagOf(list) === 'OL';
  const rawStart = startOverride ?? Number.parseInt(list.getAttribute('start') ?? '1', 10);
  let index = Number.isFinite(rawStart) && rawStart >= 0 ? rawStart : 1;
  const items: string[] = [];

  for (const child of childArray(list)) {
    if (!isElement(child)) continue;
    const tag = tagOf(child);
    if (tag === 'LI') {
      const marker = ordered ? `${index}. ` : '- ';
      if (ordered) index += 1;
      const line = serializeListItem(child, marker, depth);
      if (line.trim()) items.push(line);
    } else if (tag === 'UL' || tag === 'OL') {
      const nested = serializeListElement(child, depth + 1);
      if (nested) items.push(nested);
    }
  }
  return items.join('\n');
}

function serializeCalloutElement(el: ElementLike): string {
  const kind = (el.getAttribute('data-callout') ?? 'note').trim().toUpperCase();
  const bodyEl = findFirstDescendant(el, child => hasClass(child, 'ui-rich-callout-body'));
  const rawBody = bodyEl
    ? serializeBlockChildren(bodyEl, 0)
    : serializeBlockChildren(el, 0);
  const body = rawBody.trim();
  if (!body) return '';
  const quoted = body
    .split('\n')
    .map(line => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
  return `> [!${kind}]\n${quoted}`;
}

interface BlockSerializeContext {
  startEl: ElementLike | null;
  startTable: ElementLike | null;
  startOrderedList: ElementLike | null;
  consumedStartTable: boolean;
  consumedStartOrderedList: boolean;
}

function serializeBlockElement(el: ElementLike, depth: number, ctx?: BlockSerializeContext): string {
  if (isIgnorableChrome(el)) return '';
  const tag = tagOf(el);

  if (hasClass(el, 'code-renderer') || tag === 'PRE') {
    const code = extractCodeTextFromNode(el);
    if (!code) return '';
    return wrapFencedCodeBlock(code, detectCodeLanguage(el));
  }

  if (hasClass(el, 'katex-display')) {
    const tex = extractKatexTex(el);
    return tex ? `$$\n${tex}\n$$` : '';
  }

  if (hasClass(el, 'ui-rich-callout')) {
    return serializeCalloutElement(el);
  }

  if (hasClass(el, 'markdown-table-scroll')) {
    const table = findFirstDescendant(el, child => tagOf(child) === 'TABLE');
    if (table) {
      if (ctx && ctx.startTable && !ctx.consumedStartTable) {
        ctx.consumedStartTable = true;
        if (!findFirstDescendant(table, child => tagOf(child) === 'THEAD')) {
          return serializePartialTableFragment(table, ctx.startTable, ctx.startEl);
        }
      }
      return serializeTableElement(table);
    }
    return serializeBlockChildren(el, depth, ctx);
  }

  if (tag === 'TABLE') {
    if (ctx && ctx.startTable && !ctx.consumedStartTable) {
      ctx.consumedStartTable = true;
      if (!findFirstDescendant(el, child => tagOf(child) === 'THEAD')) {
        return serializePartialTableFragment(el, ctx.startTable, ctx.startEl);
      }
    }
    return serializeTableElement(el);
  }

  if (tag === 'HR') return '---';

  const headingMatch = /^H([1-6])$/.exec(tag);
  if (headingMatch) {
    const level = Number(headingMatch[1]);
    const text = serializeChildrenInline(el).replace(/\s+/g, ' ').trim();
    return text ? `${'#'.repeat(level)} ${text}` : '';
  }

  if (tag === 'UL' || tag === 'OL') {
    if (tag === 'OL' && ctx && ctx.startOrderedList && !ctx.consumedStartOrderedList) {
      ctx.consumedStartOrderedList = true;
      const firstLiveLi = closestAncestor(ctx.startEl, ctx.startOrderedList, child => tagOf(child) === 'LI');
      const startIndex = computeOrderedItemStartIndex(ctx.startOrderedList, firstLiveLi);
      return serializeListElement(el, depth, startIndex);
    }
    return serializeListElement(el, depth);
  }

  if (tag === 'LI') {
    return serializeListItem(el, '- ', depth);
  }

  if (tag === 'BLOCKQUOTE') {
    const inner = serializeBlockChildren(el, depth, ctx).trim();
    if (!inner) return '';
    return inner
      .split('\n')
      .map(line => (line.length > 0 ? `> ${line}` : '>'))
      .join('\n');
  }

  if (tag === 'P') {
    return serializeChildrenInline(el).trim();
  }

  if (tag === 'TR') {
    const parsed = readRowCells(el);
    return parsed.cells.length ? serializeTableRowsToMarkdown(null, [parsed.cells], parsed.alignments) : '';
  }

  if (tag === 'THEAD' || tag === 'TBODY') {
    const rows = findDescendantsByTag(el, 'TR').map(readRowCells).filter(r => r.cells.length > 0);
    if (!rows.length) return '';
    return serializeTableRowsToMarkdown(
      tag === 'THEAD' ? rows[0]!.cells : null,
      tag === 'THEAD' ? rows.slice(1).map(r => r.cells) : rows.map(r => r.cells),
      rows[0]!.alignments
    );
  }

  if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'MAIN') {
    return serializeBlockChildren(el, depth, ctx);
  }

  return serializeInline(el);
}

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'HR',
  'TABLE', 'THEAD', 'TBODY', 'TR'
]);

function isBlockLikeNode(node: NodeLike): boolean {
  if (!isElement(node)) return false;
  if (BLOCK_TAGS.has(tagOf(node))) return true;
  return hasClass(node, 'code-renderer')
    || hasClass(node, 'markdown-table-scroll')
    || hasClass(node, 'ui-rich-callout')
    || hasClass(node, 'katex-display');
}

function serializeBlockChildren(container: NodeLike, depth: number, ctx?: BlockSerializeContext): string {
  const blocks: string[] = [];
  let inlineBuffer = '';

  const flushInline = () => {
    const trimmed = inlineBuffer.trim();
    if (trimmed) blocks.push(trimmed);
    inlineBuffer = '';
  };

  for (const child of childArray(container)) {
    if (isBlockLikeNode(child)) {
      flushInline();
      const rendered = serializeBlockElement(child as ElementLike, depth, ctx);
      if (rendered.trim()) blocks.push(rendered.trim());
    } else {
      inlineBuffer += serializeInline(child);
    }
  }
  flushInline();

  return blocks.join('\n\n');
}

function computeOrderedItemStartIndex(listEl: ElementLike, firstSelectedLi: ElementLike | null): number {
  const rawStart = Number.parseInt(listEl.getAttribute('start') ?? '1', 10);
  const baseStart = Number.isFinite(rawStart) && rawStart >= 0 ? rawStart : 1;
  if (!firstSelectedLi) return baseStart;
  let offset = 0;
  for (const child of childArray(listEl)) {
    if (!isElement(child) || tagOf(child) !== 'LI') continue;
    if (child === firstSelectedLi) return baseStart + offset;
    offset += 1;
  }
  return baseStart;
}

function serializePartialTableFragment(
  fragment: NodeLike,
  tableAncestor: ElementLike,
  startEl: ElementLike | null
): string {
  // 从选区片段提取被选中的行；若仅选中同一行中的多个单元格，则合成一行。
  const trEls = findDescendantsByTag(fragment, 'TR');
  let parsedRows: Array<{ cells: string[]; alignments: TableAlignment[]; isHeaderRow: boolean }> = [];
  if (trEls.length > 0) {
    parsedRows = trEls.map(readRowCells).filter(r => r.cells.length > 0);
  } else {
    const directCells = childArray(fragment).filter(
      child => isElement(child) && (tagOf(child) === 'TD' || tagOf(child) === 'TH')
    ) as ElementLike[];
    if (directCells.length > 0) {
      parsedRows = [{
        cells: directCells.map(cell => escapeTableCell(serializeChildrenInline(cell))),
        alignments: directCells.map(readCellAlignment),
        isHeaderRow: directCells.every(cell => tagOf(cell) === 'TH')
      }];
    }
  }
  if (!parsedRows.length) return '';

  const colCount = Math.max(...parsedRows.map(r => r.cells.length));
  const hasTheadInFragment = Boolean(findFirstDescendant(fragment, el => tagOf(el) === 'THEAD'));

  // 若选区仅包含 tbody 里的局部行，尝试从原 table 的 thead 自动补齐对应列表头与对齐方式。
  let headerCells: string[] | null = null;
  let alignments: TableAlignment[] = parsedRows[0]?.alignments ?? [];

  if (hasTheadInFragment || parsedRows[0]?.isHeaderRow) {
    headerCells = parsedRows[0]!.cells;
    alignments = parsedRows[0]!.alignments;
    parsedRows = parsedRows.slice(1);
  } else {
    const originalThead = findDirectChildByTag(tableAncestor, 'THEAD');
    const originalHeaderRow = originalThead ? findDescendantsByTag(originalThead, 'TR')[0] : null;
    if (originalHeaderRow) {
      const fullHeader = readRowCells(originalHeaderRow);
      const startCell = closestAncestor(startEl, tableAncestor, el => tagOf(el) === 'TD' || tagOf(el) === 'TH');
      const startCol = typeof startCell?.cellIndex === 'number' && startCell.cellIndex >= 0
        ? startCell.cellIndex
        : 0;
      if (fullHeader.cells.length === colCount) {
        headerCells = fullHeader.cells;
        alignments = fullHeader.alignments;
      } else if (startCol + colCount <= fullHeader.cells.length) {
        headerCells = fullHeader.cells.slice(startCol, startCol + colCount);
        alignments = fullHeader.alignments.slice(startCol, startCol + colCount);
      }
    }
  }

  return serializeTableRowsToMarkdown(
    headerCells,
    parsedRows.map(r => r.cells),
    alignments
  );
}

function wrapInlineAncestors(content: string, commonEl: ElementLike | null, stopAt: ElementLike | null): string {
  let result = content;
  let cursor = commonEl;
  while (cursor && cursor !== stopAt && !isBlockLikeNode(cursor)) {
    const tag = tagOf(cursor);
    if (tag === 'CODE') {
      result = wrapInlineCode(result.replace(/\n/g, ' '));
    } else if (tag === 'STRONG' || tag === 'B') {
      result = `**${result.trim()}**`;
    } else if (tag === 'EM' || tag === 'I') {
      result = `*${result.trim()}*`;
    } else if (tag === 'DEL' || tag === 'S') {
      result = `~~${result.trim()}~~`;
    } else if (tag === 'MARK') {
      result = `==${result.trim()}==`;
    } else if (tag === 'A') {
      const href = cursor.getAttribute('href')?.trim() ?? '';
      if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
        result = `[${result.trim()}](${href})`;
      }
    }
    cursor = cursor.parentElement ?? null;
  }
  return result;
}

export interface SelectionRangeLike {
  commonAncestorContainer: NodeLike;
  startContainer: NodeLike;
  endContainer: NodeLike;
  cloneContents(): NodeLike;
}

/**
 * 将给定的 DOM Selection Range（结合其原始祖先结构上下文）还原为结构完整的 Markdown。
 * 支持跨段落、局部有序/无序列表项、局部表格行/单元格、局部代码块、标题、引用块、Callout 与数学公式。
 */
export function extractRangeMarkdown(range: SelectionRangeLike, fallbackText = ''): string {
  const fragment = range.cloneContents();
  const commonEl = elementOf(range.commonAncestorContainer);
  const startEl = elementOf(range.startContainer);
  const assistantBoundary = commonEl?.closest?.('[data-assistant-output]') ?? null;

  // 1. 选区完全落在单个代码块内部（.code-renderer 或 <pre>）
  const codeAncestor = closestAncestor(
    commonEl,
    assistantBoundary,
    el => hasClass(el, 'code-renderer') || tagOf(el) === 'PRE'
  );
  if (codeAncestor) {
    const code = extractCodeTextFromNode(fragment);
    if (code) {
      const lang = detectCodeLanguage(codeAncestor, fragment);
      return wrapFencedCodeBlock(code, lang);
    }
  }

  // 2. 选区落在表格内部
  const tableAncestor = closestAncestor(commonEl, assistantBoundary, el => tagOf(el) === 'TABLE');
  if (tableAncestor) {
    const singleCellAncestor = closestAncestor(commonEl, tableAncestor, el => tagOf(el) === 'TD' || tagOf(el) === 'TH');
    if (singleCellAncestor) {
      // 单单元格内的局部文字选中：保留行内排版（加粗/代码/链接），不包成突兀的 1x1 表格。
      const inlineText = wrapInlineAncestors(serializeChildrenInline(fragment).trim(), commonEl, singleCellAncestor);
      return inlineText || normalizeQuotedText(fallbackText);
    }
    const tableMd = serializePartialTableFragment(fragment, tableAncestor, startEl);
    if (tableMd) return tableMd;
  }

  // 3. 选区落在单条标题内部（h1-h6）
  const headingAncestor = closestAncestor(commonEl, assistantBoundary, el => /^H[1-6]$/.test(tagOf(el)));
  if (headingAncestor && !findFirstDescendant(fragment, el => /^H[1-6]$/.test(tagOf(el)))) {
    const level = Number(tagOf(headingAncestor).slice(1));
    const inner = wrapInlineAncestors(serializeChildrenInline(fragment).replace(/\s+/g, ' ').trim(), commonEl, headingAncestor);
    if (inner) return `${'#'.repeat(level)} ${inner}`;
  }

  // 4. 选区落在有序/无序列表内部（单个 li 局部选中，或同一列表内跨多个 li 选中）
  const listAncestor = closestAncestor(commonEl, assistantBoundary, el => tagOf(el) === 'UL' || tagOf(el) === 'OL');
  const liAncestor = listAncestor ? closestAncestor(commonEl, listAncestor, el => tagOf(el) === 'LI') : null;
  let body = '';

  if (listAncestor) {
    const ordered = tagOf(listAncestor) === 'OL';
    const hasBareLis = childArray(fragment).some(child => isElement(child) && tagOf(child) === 'LI');
    if (hasBareLis) {
      const firstLiveLi = closestAncestor(startEl, listAncestor, el => tagOf(el) === 'LI');
      const startIndex = ordered ? computeOrderedItemStartIndex(listAncestor, firstLiveLi) : 1;
      const syntheticList: ElementLike = {
        nodeType: ELEMENT_NODE,
        tagName: ordered ? 'OL' : 'UL',
        textContent: fragment.textContent,
        childNodes: fragment.childNodes,
        getAttribute: name => (name === 'start' && ordered ? String(startIndex) : null)
      };
      body = serializeListElement(syntheticList, 0, startIndex);
    } else if (liAncestor && !findFirstDescendant(fragment, el => tagOf(el) === 'UL' || tagOf(el) === 'OL')) {
      const startIndex = ordered ? computeOrderedItemStartIndex(listAncestor, liAncestor) : 1;
      const marker = ordered ? `${startIndex}. ` : '- ';
      const taskPrefix = detectListItemTaskPrefix(liAncestor);
      const inner = wrapInlineAncestors(serializeChildrenInline(fragment).replace(/\s+/g, ' ').trim(), commonEl, liAncestor);
      if (inner) body = `${marker}${taskPrefix}${inner}`;
    }
  }

  // 5. 常规块级 / 行内片段序列化
  if (!body) {
    const hasBlockChild = childArray(fragment).some(isBlockLikeNode);
    if (hasBlockChild) {
      const ctx: BlockSerializeContext = {
        startEl,
        startTable: closestAncestor(startEl, assistantBoundary, el => tagOf(el) === 'TABLE'),
        startOrderedList: closestAncestor(startEl, assistantBoundary, el => tagOf(el) === 'OL'),
        consumedStartTable: false,
        consumedStartOrderedList: false
      };
      body = serializeBlockChildren(fragment, 0, ctx);
    } else {
      const nearestBlock = closestAncestor(commonEl, assistantBoundary, isBlockLikeNode);
      const inline = serializeChildrenInline(fragment).trim();
      body = inline ? wrapInlineAncestors(inline, commonEl, nearestBlock ?? assistantBoundary) : '';
    }
  }

  // 6. 若选区整体落在 Callout 或 Blockquote 内部（但片段本身未包含外层 blockquote），自动补回引用语义
  const calloutAncestor = closestAncestor(commonEl, assistantBoundary, el => hasClass(el, 'ui-rich-callout'));
  if (calloutAncestor && body && !findFirstDescendant(fragment, el => hasClass(el, 'ui-rich-callout'))) {
    const kind = (calloutAncestor.getAttribute('data-callout') ?? 'note').trim().toUpperCase();
    const quoted = body.split('\n').map(line => (line.length > 0 ? `> ${line}` : '>')).join('\n');
    body = `> [!${kind}]\n${quoted}`;
  } else {
    const blockquoteAncestor = closestAncestor(commonEl, assistantBoundary, el => tagOf(el) === 'BLOCKQUOTE');
    if (blockquoteAncestor && body && !findFirstDescendant(fragment, el => tagOf(el) === 'BLOCKQUOTE')) {
      body = body.split('\n').map(line => (line.length > 0 ? `> ${line}` : '>')).join('\n');
    }
  }

  const cleaned = body.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return cleaned || normalizeQuotedText(fallbackText);
}

/**
 * 从当前浏览器 Selection 提取局部选中片段的 Markdown 与规范化纯文本。
 */
export function extractSelectionMarkdown(
  selection: Selection | null,
  fallbackText = ''
): SelectionExportPayload {
  const plainText = normalizeQuotedText(selection?.toString() || fallbackText);
  if (!plainText) return { markdown: '', plainText: '' };
  if (!selection || selection.rangeCount === 0) {
    return { markdown: plainText, plainText };
  }
  try {
    const range = selection.getRangeAt(0) as unknown as SelectionRangeLike;
    const markdown = extractRangeMarkdown(range, plainText);
    return { markdown: markdown || plainText, plainText };
  } catch {
    return { markdown: plainText, plainText };
  }
}

/**
 * 生成划词局部导出图片的安全 PNG 文件名。
 */
export function buildSelectionExportFilename(sessionTitle?: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  const slug = (sessionTitle ?? '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 28)
    .replace(/-+$/g, '');
  return slug ? `agentdock-excerpt-${slug}-${stamp}.png` : `agentdock-excerpt-${stamp}.png`;
}

// Keep unused constant referenced for clarity if needed in tests
export const SELECTION_FRAGMENT_NODE_TYPE = DOCUMENT_FRAGMENT_NODE;
