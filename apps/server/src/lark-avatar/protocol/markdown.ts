import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { toMarkdown } from 'mdast-util-to-markdown';
import { gfm } from 'micromark-extension-gfm';
import type {
  BlockContent,
  Blockquote,
  Code,
  DefinitionContent,
  List,
  ListItem,
  PhrasingContent,
  Root,
  RootContent,
  Table
} from 'mdast';

const TO_MARKDOWN_OPTIONS = {
  extensions: [gfmToMarkdown()],
  bullet: '-' as const,
  emphasis: '*' as const,
  strong: '*' as const,
  rule: '-' as const,
  fences: true,
  listItemIndent: 'one' as const
};

export interface MarkdownTableCell {
  header: string;
  text: string;
  children: PhrasingContent[];
}

export interface MarkdownTableRow {
  cells: MarkdownTableCell[];
  /** 按行展开后的可读文本（如 `列名: 值 | 列名2: 值2`）。 */
  text: string;
}

export const parseMarkdown = (text: string): Root =>
  fromMarkdown(text, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()]
  });

const serializeRoot = (children: RootContent[]): string =>
  toMarkdown({ type: 'root', children }, TO_MARKDOWN_OPTIONS).trim();

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** 调整切分下标，避免把 UTF-16 代理对（如 emoji）切成半个无效字符。 */
const safeCodePointEnd = (text: string, index: number): number => {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))) {
    return index > 1 ? index - 1 : Math.min(text.length, index + 1);
  }
  return index;
};

const isClosedFencedCodeSource = (source: string): boolean => {
  const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(source);
  if (!openMatch?.[1]) return false;
  const fenceChar = openMatch[1][0]!;
  const fenceLen = openMatch[1].length;
  const lines = source.split(/\r?\n/);
  if (lines.length < 2) return false;
  const closePattern = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    return closePattern.test(line);
  }
  return false;
};

export const phrasingToPlainText = (nodes: PhrasingContent[]): string => {
  let out = '';
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
      case 'inlineCode':
      case 'html':
        out += node.value;
        break;
      case 'break':
        out += '\n';
        break;
      case 'image':
        out += node.alt || node.url || '';
        break;
      case 'imageReference':
        out += node.alt || '';
        break;
      case 'strong':
      case 'emphasis':
      case 'delete':
      case 'link':
      case 'linkReference':
        out += phrasingToPlainText(node.children);
        break;
      default:
        break;
    }
  }
  return out;
};

/**
 * 仅剥离包裹整段回复的外层 ```` ```markdown ```` / ```` ```md ```` 围栏；
 * 保留真实代码块的语言标识与围栏，也不误伤正文末尾自带的代码块。
 */
export const cleanMarkdownReply = (text: string): string => {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const openMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*(markdown|md)[ \t]*(?:\r?\n|$)/i.exec(trimmed);
  if (!openMatch?.[1]) return trimmed;
  if (!isClosedFencedCodeSource(trimmed)) return trimmed;
  const tree = parseMarkdown(trimmed);
  if (tree.children.length !== 1) return trimmed;
  const only = tree.children[0];
  if (!only || only.type !== 'code') return trimmed;
  const lang = (only.lang ?? '').trim().toLowerCase();
  if (lang !== 'markdown' && lang !== 'md') return trimmed;
  return only.value.trim();
};

/**
 * 将 GFM Markdown 表格按行展开，保留列名与每个单元格的原始 mdast 行内节点及纯文本。
 */
export const markdownTableRows = (table: Table): MarkdownTableRow[] => {
  if (!table.children.length) return [];
  const headerRow = table.children[0]!;
  const headers = headerRow.children.map(cell => phrasingToPlainText(cell.children).trim());
  const dataRows = table.children.slice(1);
  if (!dataRows.length) {
    const cells: MarkdownTableCell[] = headerRow.children
      .map((cell, index) => ({
        header: '',
        text: headers[index] ?? '',
        children: cell.children
      }))
      .filter(cell => cell.text.length > 0);
    if (!cells.length) return [];
    return [{ cells, text: cells.map(cell => cell.text).join(' | ') }];
  }

  const rows: MarkdownTableRow[] = [];
  for (const row of dataRows) {
    const colCount = Math.max(headers.length, row.children.length);
    const cells: MarkdownTableCell[] = [];
    const parts: string[] = [];
    for (let col = 0; col < colCount; col += 1) {
      const header = headers[col] ?? '';
      const cellNode = row.children[col];
      const children = cellNode?.children ?? [];
      const value = phrasingToPlainText(children).trim();
      if (!value) continue;
      cells.push({ header, text: value, children });
      parts.push(header ? `${header}: ${value}` : value);
    }
    if (cells.length) {
      rows.push({ cells, text: parts.join(' | ') });
    }
  }
  return rows;
};

const codePointBoundaries = (text: string): number[] => {
  const boundaries: number[] = [];
  let i = 0;
  while (i < text.length) {
    i += i + 1 < text.length && isHighSurrogate(text.charCodeAt(i)) && isLowSurrogate(text.charCodeAt(i + 1)) ? 2 : 1;
    boundaries.push(i);
  }
  return boundaries;
};

const preferNaturalCut = (text: string, maxCut: number): number => {
  const floor = Math.floor(maxCut * 0.5);
  if (floor <= 0) return maxCut;
  const newline = text.lastIndexOf('\n', maxCut);
  if (newline >= floor) return safeCodePointEnd(text, newline + 1);
  for (let i = maxCut; i >= floor; i -= 1) {
    const ch = text[i - 1];
    if (ch && /[\s。！？；，、,.!?;:]/.test(ch)) {
      return safeCodePointEnd(text, i);
    }
  }
  return maxCut;
};

const binarySplitString = (
  value: string,
  fits: (candidate: string) => boolean,
  preferBreaks = true
): string[] => {
  if (!value) return [];
  if (fits(value)) return [value];
  const parts: string[] = [];
  let remaining = value;
  while (remaining.length > 0) {
    if (fits(remaining)) {
      parts.push(remaining);
      break;
    }
    const boundaries = codePointBoundaries(remaining);
    const minStep = boundaries[0] ?? Math.min(1, remaining.length);
    let lo = 0;
    let hi = boundaries.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const end = boundaries[mid]!;
      const candidate = remaining.slice(0, end);
      if (fits(candidate)) {
        best = end;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    let cut = best > 0 ? best : minStep;
    if (preferBreaks && best > minStep && best < remaining.length) {
      const natural = preferNaturalCut(remaining, best);
      if (natural >= minStep && fits(remaining.slice(0, natural))) {
        cut = natural;
      }
    }
    const piece = remaining.slice(0, cut);
    parts.push(piece);
    remaining = remaining.slice(cut);
  }
  return parts;
};

const splitCodeNode = (node: Code, limit: number): RootContent[] => {
  if (serializeRoot([node]).length <= limit) return [node];
  const makeCode = (value: string): Code => ({
    type: 'code',
    lang: node.lang ?? null,
    meta: node.meta ?? null,
    value
  });
  const lines = node.value.split('\n');
  const pieces: RootContent[] = [];
  let index = 0;
  while (index < lines.length) {
    const singleLine = lines[index]!;
    if (serializeRoot([makeCode(singleLine)]).length > limit) {
      const lineParts = binarySplitString(
        singleLine,
        candidate => serializeRoot([makeCode(candidate)]).length <= limit,
        false
      );
      for (const part of lineParts) pieces.push(makeCode(part));
      index += 1;
      continue;
    }
    let lo = 1;
    let hi = lines.length - index;
    let best = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const joined = lines.slice(index, index + mid).join('\n');
      if (serializeRoot([makeCode(joined)]).length <= limit) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    pieces.push(makeCode(lines.slice(index, index + best).join('\n')));
    index += best;
  }
  return pieces;
};

const splitPhrasingNodes = (
  nodes: PhrasingContent[],
  wrap: (children: PhrasingContent[]) => RootContent,
  limit: number
): RootContent[] => {
  const result: RootContent[] = [];
  let current: PhrasingContent[] = [];

  const flushCurrent = () => {
    if (!current.length) return;
    result.push(wrap(current));
    current = [];
  };

  for (const child of nodes) {
    if (current.length > 0 && serializeRoot([wrap([...current, child])]).length <= limit) {
      current.push(child);
      continue;
    }
    flushCurrent();
    if (serializeRoot([wrap([child])]).length <= limit) {
      current = [child];
      continue;
    }

    if (child.type === 'text') {
      const parts = binarySplitString(
        child.value,
        candidate => serializeRoot([wrap([{ type: 'text', value: candidate }])]).length <= limit,
        true
      );
      for (const part of parts) {
        const trimmedPart = part.trim();
        if (trimmedPart) result.push(wrap([{ type: 'text', value: part }]));
      }
      continue;
    }

    if (child.type === 'inlineCode') {
      const parts = binarySplitString(
        child.value,
        candidate => serializeRoot([wrap([{ type: 'inlineCode', value: candidate }])]).length <= limit,
        false
      );
      for (const part of parts) {
        if (part) result.push(wrap([{ type: 'inlineCode', value: part }]));
      }
      continue;
    }

    if (child.type === 'strong' || child.type === 'emphasis' || child.type === 'delete') {
      const nested = splitPhrasingNodes(
        child.children,
        inner => wrap([{ type: child.type, children: inner } as PhrasingContent]),
        limit
      );
      result.push(...nested);
      continue;
    }

    if (child.type === 'link') {
      const probe = wrap([{
        type: 'link',
        url: child.url,
        title: child.title ?? null,
        children: [{ type: 'text', value: 'x' }]
      }]);
      if (serializeRoot([probe]).length <= limit && child.children.length > 0) {
        const nested = splitPhrasingNodes(
          child.children,
          inner => wrap([{
            type: 'link',
            url: child.url,
            title: child.title ?? null,
            children: inner
          }]),
          limit
        );
        result.push(...nested);
      } else {
        const label = phrasingToPlainText(child.children).trim();
        const fallbackText = label && label !== child.url ? `${label} (${child.url})` : child.url;
        const parts = binarySplitString(
          fallbackText,
          candidate => serializeRoot([wrap([{ type: 'text', value: candidate }])]).length <= limit,
          false
        );
        for (const part of parts) {
          if (part.trim()) result.push(wrap([{ type: 'text', value: part }]));
        }
      }
      continue;
    }

    const fallbackText = phrasingToPlainText([child]) || serializeRoot([wrap([child])]);
    const parts = binarySplitString(
      fallbackText,
      candidate => serializeRoot([wrap([{ type: 'text', value: candidate }])]).length <= limit,
      true
    );
    for (const part of parts) {
      if (part.trim()) result.push(wrap([{ type: 'text', value: part }]));
    }
  }

  flushCurrent();
  return result;
};

const splitTableNode = (node: Table, limit: number): RootContent[] => {
  if (serializeRoot([node]).length <= limit) return [node];
  const headerRow = node.children[0];
  const dataRows = node.children.slice(1);
  if (!headerRow || !dataRows.length) {
    const expanded = markdownTableRows(node);
    return expanded.flatMap(row => splitBlockNode({
      type: 'paragraph',
      children: [{ type: 'text', value: row.text }]
    }, limit));
  }

  const makeTable = (rows: Table['children']): Table => ({
    type: 'table',
    align: node.align ?? null,
    children: rows
  });

  const result: RootContent[] = [];
  let batch: Table['children'] = [];
  const flushBatch = () => {
    if (!batch.length) return;
    result.push(makeTable([headerRow, ...batch]));
    batch = [];
  };

  for (const row of dataRows) {
    if (batch.length > 0 && serializeRoot([makeTable([headerRow, ...batch, row])]).length <= limit) {
      batch.push(row);
      continue;
    }
    flushBatch();
    if (serializeRoot([makeTable([headerRow, row])]).length <= limit) {
      batch = [row];
      continue;
    }
    const expanded = markdownTableRows(makeTable([headerRow, row]));
    for (const item of expanded) {
      result.push(...splitBlockNode({
        type: 'paragraph',
        children: [{ type: 'text', value: item.text }]
      }, limit));
    }
  }
  flushBatch();
  return result;
};

const asBlockOrDef = (node: RootContent): BlockContent | DefinitionContent =>
  node as BlockContent | DefinitionContent;

const splitBlockquoteNode = (node: Blockquote, limit: number): RootContent[] => {
  if (serializeRoot([node]).length <= limit) return [node];
  const makeQuote = (children: (BlockContent | DefinitionContent)[]): Blockquote => ({
    type: 'blockquote',
    children
  });

  const result: RootContent[] = [];
  let batch: (BlockContent | DefinitionContent)[] = [];
  const flushBatch = () => {
    if (!batch.length) return;
    result.push(makeQuote(batch));
    batch = [];
  };

  for (const child of node.children) {
    if (batch.length > 0 && serializeRoot([makeQuote([...batch, child])]).length <= limit) {
      batch.push(child);
      continue;
    }
    flushBatch();
    if (serializeRoot([makeQuote([child])]).length <= limit) {
      batch = [child];
      continue;
    }
    const innerBudget = Math.max(8, Math.floor(limit * 0.85) - 4);
    const subBlocks = splitBlockNode(child, innerBudget);
    for (const sub of subBlocks) {
      const wrapped = makeQuote([asBlockOrDef(sub)]);
      if (serializeRoot([wrapped]).length <= limit) {
        result.push(wrapped);
      } else {
        const plain = serializeRoot([sub]);
        const parts = binarySplitString(
          plain,
          candidate => serializeRoot([makeQuote([{ type: 'paragraph', children: [{ type: 'text', value: candidate }] }])]).length <= limit,
          true
        );
        for (const part of parts) {
          if (part.trim()) {
            result.push(makeQuote([{ type: 'paragraph', children: [{ type: 'text', value: part }] }]));
          }
        }
      }
    }
  }
  flushBatch();
  return result;
};

const splitListNode = (node: List, limit: number): RootContent[] => {
  if (serializeRoot([node]).length <= limit) return [node];
  const ordered = Boolean(node.ordered);
  let nextStart = typeof node.start === 'number' && Number.isFinite(node.start) ? Math.floor(node.start) : 1;

  const makeList = (items: ListItem[], start: number): List => ({
    type: 'list',
    ordered,
    start: ordered ? start : null,
    spread: node.spread ?? false,
    children: items
  });

  const result: RootContent[] = [];
  let batch: ListItem[] = [];
  let batchStart = nextStart;
  const flushBatch = () => {
    if (!batch.length) return;
    result.push(makeList(batch, batchStart));
    batch = [];
  };

  for (const item of node.children) {
    if (batch.length > 0 && serializeRoot([makeList([...batch, item], batchStart)]).length <= limit) {
      batch.push(item);
      nextStart += 1;
      continue;
    }
    flushBatch();
    batchStart = nextStart;
    if (serializeRoot([makeList([item], batchStart)]).length <= limit) {
      batch = [item];
      nextStart += 1;
      continue;
    }

    const prefixOverhead = ordered ? String(batchStart).length + 4 : 4;
    const innerBudget = Math.max(8, limit - prefixOverhead - (item.checked !== null && item.checked !== undefined ? 4 : 0));
    const subBlocks = item.children.flatMap(child => splitBlockNode(child, innerBudget));
    let firstForItem = true;
    for (const sub of subBlocks) {
      const candidateItem: ListItem = {
        type: 'listItem',
        checked: firstForItem ? (item.checked ?? null) : null,
        spread: false,
        children: [asBlockOrDef(sub)]
      };
      const wrapped = makeList([candidateItem], batchStart);
      if (firstForItem && serializeRoot([wrapped]).length <= limit) {
        result.push(wrapped);
      } else if (serializeRoot([sub]).length <= limit) {
        result.push(sub);
      } else {
        const plain = serializeRoot([sub]);
        const parts = binarySplitString(
          plain,
          candidate => serializeRoot([{ type: 'paragraph', children: [{ type: 'text', value: candidate }] }]).length <= limit,
          true
        );
        for (const part of parts) {
          if (part.trim()) result.push({ type: 'paragraph', children: [{ type: 'text', value: part }] });
        }
      }
      firstForItem = false;
    }
    nextStart += 1;
  }
  flushBatch();
  return result;
};

const splitBlockNode = (node: RootContent, limit: number): RootContent[] => {
  if (serializeRoot([node]).length <= limit) return [node];
  switch (node.type) {
    case 'code':
      return splitCodeNode(node, limit);
    case 'paragraph':
      return splitPhrasingNodes(node.children, children => ({ type: 'paragraph', children }), limit);
    case 'heading':
      return splitPhrasingNodes(node.children, children => ({ type: 'heading', depth: node.depth, children }), limit);
    case 'blockquote':
      return splitBlockquoteNode(node, limit);
    case 'list':
      return splitListNode(node, limit);
    case 'table':
      return splitTableNode(node, limit);
    default: {
      const serialized = serializeRoot([node]);
      const parts = binarySplitString(
        serialized,
        candidate => serializeRoot([{ type: 'paragraph', children: [{ type: 'text', value: candidate }] }]).length <= limit,
        true
      );
      return parts.filter(part => part.trim()).map(part => ({
        type: 'paragraph' as const,
        children: [{ type: 'text' as const, value: part }]
      }));
    }
  }
};

/**
 * 基于 mdast AST 递归分片并重新序列化，超长叶子节点按字符二分，
 * 确保每片内的代码围栏、链接、加粗/斜体/删除线与表格头完整闭合。
 */
export const splitMarkdownReply = (text: string, limit = 3_500): string[] => {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const maxLen = Math.max(1, Math.floor(limit));
  if (trimmed.length <= maxLen) return [trimmed];

  const tree = parseMarkdown(trimmed);
  if (!tree.children.length) return [trimmed];

  const expanded: RootContent[] = [];
  for (const child of tree.children) {
    expanded.push(...splitBlockNode(child, maxLen));
  }

  const chunks: string[] = [];
  let current: RootContent[] = [];
  const flush = () => {
    if (!current.length) return;
    const serialized = serializeRoot(current);
    if (serialized) chunks.push(serialized);
    current = [];
  };

  for (const node of expanded) {
    if (current.length > 0 && serializeRoot([...current, node]).length <= maxLen) {
      current.push(node);
      continue;
    }
    flush();
    const single = serializeRoot([node]);
    if (single.length <= maxLen) {
      current = [node];
      continue;
    }
    const parts = binarySplitString(single, candidate => candidate.length <= maxLen, true);
    for (const part of parts) {
      const clean = part.trim();
      if (clean) chunks.push(clean);
    }
  }
  flush();
  return chunks;
};

const isTrailingBlockComplete = (node: RootContent, fullBuffer: string): boolean => {
  const endsWithBlankLine = /\r?\n[ \t]*\r?\n[ \t]*$/.test(fullBuffer);
  const endsWithNewline = /\r?\n[ \t]*$/.test(fullBuffer);
  const start = node.position?.start.offset ?? 0;
  const end = node.position?.end.offset ?? fullBuffer.length;
  const raw = fullBuffer.slice(start, end);

  if (node.type === 'code') {
    return endsWithNewline && isClosedFencedCodeSource(raw);
  }
  if (node.type === 'thematicBreak') {
    return endsWithNewline;
  }
  if (node.type === 'heading') {
    return endsWithNewline;
  }
  return endsWithBlankLine;
};

/**
 * 供 `replyForwardMode === 'all'` 定时 flush 使用：
 * 仅切出已完整闭合的块级节点前缀，把仍在流式生成的末尾段落、列表、表格或未闭合代码块留待后续事件。
 */
export const readyMarkdownPrefix = (buffer: string): { ready: string; rest: string } => {
  if (!buffer || !buffer.trim()) return { ready: '', rest: buffer };
  const tree = parseMarkdown(buffer);
  if (!tree.children.length) return { ready: '', rest: buffer };

  const last = tree.children[tree.children.length - 1]!;
  if (isTrailingBlockComplete(last, buffer)) {
    return { ready: buffer.trim(), rest: '' };
  }
  if (tree.children.length >= 2) {
    const cutOffset = last.position?.start.offset;
    if (typeof cutOffset === 'number' && cutOffset > 0) {
      const ready = buffer.slice(0, cutOffset).trim();
      const rest = buffer.slice(cutOffset);
      if (ready) return { ready, rest };
    }
  }
  return { ready: '', rest: buffer };
};
