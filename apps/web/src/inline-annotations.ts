import type { QuoteAnchor, QuoteDraft } from './multi-quote';
import { ASSISTANT_OUTPUT_SELECTOR, normalizeQuotedText } from './selection-quote';

/**
 * 正文原地批注的锚点捕获、DOM Range 解析、CSS Custom Highlight 注册与角标/浮层几何计算。
 *
 * 设计约束：
 * - 零 DOM 改写：绝不拆分或包裹 ReactMarkdown / Prism 渲染出来的文本节点，避免破坏 React reconciliation 与流式动画；
 * - 稳定锚定：基于 `[data-search-item-key]` + `[data-assistant-output]` + 出现次序/上下文还原精确 Range；
 * - 纯函数几何计算：角标防重叠、桌面端预览卡（配合 hover-bridge 零死区）与内联批注卡片坐标均可独立单测。
 */

interface TextSegment {
  node: Text;
  start: number;
  end: number;
  block: Element;
}

export interface RelativeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface BoundingBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ResolvedAnnotationAnchor {
  draftId: string;
  range: Range | null;
  highlightRects: RelativeRect[];
  anchorRect: BoundingBox;
  endRect: BoundingBox;
  blockRect: { left: number; top: number; right: number; bottom: number };
  hasFollowingTextOnSameLine: boolean;
  documentOrderY: number;
  documentOrderX: number;
}

export interface AnnotationBadgeLayout {
  draftId: string;
  index: number;
  left: number;
  top: number;
  size: number;
  placement: 'inline' | 'margin';
}

export interface AnnotationPreviewPlacement {
  left: number;
  top: number;
  placement: 'top' | 'bottom';
  arrowLeft: number;
}

export interface InlineEditorPlacement {
  left: number;
  top: number;
  width: number;
  caretLeft: number;
}

const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIV', 'DL', 'DT',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER',
  'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY', 'TD',
  'TFOOT', 'TH', 'THEAD', 'TR', 'UL'
]);

const MESSAGE_KEY_SELECTOR = '[data-search-item-key]';

function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function closestBlockAncestor(node: Node, root: Element): Element {
  let current: Element | null = node.parentElement;
  while (current && current !== root) {
    if (BLOCK_TAGS.has(current.tagName)) return current;
    current = current.parentElement;
  }
  return root;
}

function isIgnoredAnnotationTextNode(node: Text, root: Element): boolean {
  let current: Element | null = node.parentElement;
  while (current && current !== root) {
    const tag = current.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'SVG' || tag === 'BUTTON') {
      return true;
    }
    if (
      current.getAttribute('aria-hidden') === 'true'
      || current.hasAttribute('inert')
      || current.hasAttribute('data-block-quote-ignore')
      || current.hasAttribute('data-annotation-overlay')
    ) {
      return true;
    }
    // 跳过代码块顶部语言标签 / 复制工具条，避免与代码块正文混拼
    if (
      current.parentElement?.classList.contains('code-renderer')
      && current.tagName === 'DIV'
      && current === current.parentElement.firstElementChild
    ) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

interface TextCorpus {
  combined: string;
  segments: TextSegment[];
}

function collectTextCorpus(root: Element): TextCorpus {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: TextSegment[] = [];
  let combined = '';
  let lastBlock: Element | null = null;

  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const value = textNode.nodeValue;
    if (value && !isIgnoredAnnotationTextNode(textNode, root)) {
      const block = closestBlockAncestor(textNode, root);
      if (lastBlock && block !== lastBlock) combined += '\n';
      lastBlock = block;
      const start = combined.length;
      combined += value;
      segments.push({ node: textNode, start, end: combined.length, block });
    }
    current = walker.nextNode();
  }
  return { combined, segments };
}

interface CorpusMatch {
  start: number;
  end: number;
}

function findExactMatches(haystack: string, needle: string): CorpusMatch[] {
  if (!needle) return [];
  const matches: CorpusMatch[] = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, pos);
    if (found === -1) break;
    matches.push({ start: found, end: found + needle.length });
    pos = found + Math.max(1, needle.length);
  }
  return matches;
}

/**
 * 折叠连续空白后进行宽松匹配（兼容跨段落、列表项与 Markdown 渲染带来的空格/换行差异），
 * 并把折叠坐标精确映射回原始 `combined` 字符串区间。
 */
function findCollapsedWhitespaceMatches(haystack: string, rawNeedle: string): CorpusMatch[] {
  const collapsedNeedle = rawNeedle.replace(/\s+/g, ' ').trim();
  if (!collapsedNeedle) return [];

  const chars: string[] = [];
  const startMap: number[] = [];
  const endMap: number[] = [];
  let i = 0;
  while (i < haystack.length) {
    if (/\s/.test(haystack[i]!)) {
      const wsStart = i;
      while (i < haystack.length && /\s/.test(haystack[i]!)) i++;
      if (chars.length > 0) {
        chars.push(' ');
        startMap.push(wsStart);
        endMap.push(i);
      }
    } else {
      chars.push(haystack[i]!);
      startMap.push(i);
      endMap.push(i + 1);
      i++;
    }
  }
  if (chars.at(-1) === ' ') {
    chars.pop();
    startMap.pop();
    endMap.pop();
  }
  const normalizedHaystack = chars.join('');
  const exact = findExactMatches(normalizedHaystack, collapsedNeedle);
  const rawMatches = exact.length
    ? exact
    : findExactMatches(normalizedHaystack.toLowerCase(), collapsedNeedle.toLowerCase());

  return rawMatches.map(match => ({
    start: startMap[match.start] ?? 0,
    end: endMap[match.end - 1] ?? haystack.length
  }));
}

function findCorpusMatches(combined: string, excerpt: string): CorpusMatch[] {
  const normalized = normalizeQuotedText(excerpt);
  if (!normalized) return [];
  const exact = findExactMatches(combined, normalized);
  if (exact.length > 0) return exact;
  const collapsed = findCollapsedWhitespaceMatches(combined, normalized);
  if (collapsed.length > 0) return collapsed;
  // 若用户在底部输入框裁剪/修改了多行引用，退化为匹配首个非空行（>= 6 字）以保留锚定体验。
  const firstLine = normalized.split('\n').map(line => line.trim()).find(line => line.length >= 6);
  if (firstLine && firstLine !== normalized) {
    return findCollapsedWhitespaceMatches(combined, firstLine);
  }
  return [];
}

function rangeFromCorpusMatch(corpus: TextCorpus, match: CorpusMatch): Range | null {
  const { segments } = corpus;
  if (!segments.length) return null;

  let startSegIdx = 0;
  while (startSegIdx < segments.length && segments[startSegIdx]!.end <= match.start) startSegIdx++;
  const startSeg = segments[startSegIdx];
  if (!startSeg) return null;

  let endSegIdx = startSegIdx;
  while (endSegIdx < segments.length && segments[endSegIdx]!.end < match.end) endSegIdx++;
  const endSeg = segments[endSegIdx];
  if (!endSeg) return null;

  try {
    const range = document.createRange();
    range.setStart(startSeg.node, Math.max(0, Math.min(startSeg.node.length, match.start - startSeg.start)));
    range.setEnd(endSeg.node, Math.max(0, Math.min(endSeg.node.length, match.end - endSeg.start)));
    return range;
  } catch {
    return null;
  }
}

function corpusOffsetForPosition(corpus: TextCorpus, container: Node, offset: number): number | null {
  for (const seg of corpus.segments) {
    if (seg.node === container) {
      return seg.start + Math.max(0, Math.min(offset, seg.node.length));
    }
  }
  const el = elementOf(container);
  if (!el) return null;
  for (const seg of corpus.segments) {
    if (el.contains(seg.node)) {
      return seg.start;
    }
  }
  return null;
}

function contextMatchScore(combined: string, match: CorpusMatch, anchor?: QuoteAnchor): number {
  let score = 0;
  if (anchor?.prefix) {
    const actualPrefix = combined.slice(Math.max(0, match.start - anchor.prefix.length), match.start);
    let matched = 0;
    for (let i = 1; i <= Math.min(actualPrefix.length, anchor.prefix.length); i++) {
      if (actualPrefix[actualPrefix.length - i] === anchor.prefix[anchor.prefix.length - i]) matched++;
      else break;
    }
    score += matched * 2;
  }
  if (anchor?.suffix) {
    const actualSuffix = combined.slice(match.end, Math.min(combined.length, match.end + anchor.suffix.length));
    let matched = 0;
    for (let i = 0; i < Math.min(actualSuffix.length, anchor.suffix.length); i++) {
      if (actualSuffix[i] === anchor.suffix[i]) matched++;
      else break;
    }
    score += matched * 2;
  }
  return score;
}

function pickBestCorpusMatch(combined: string, matches: CorpusMatch[], anchor?: QuoteAnchor): CorpusMatch | null {
  if (!matches.length) return null;
  if (matches.length === 1) return matches[0]!;

  if (anchor?.prefix || anchor?.suffix) {
    let best = matches[0]!;
    let bestScore = -1;
    let tie = false;
    for (const candidate of matches) {
      const score = contextMatchScore(combined, candidate, anchor);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
        tie = false;
      } else if (score === bestScore) {
        tie = true;
      }
    }
    if (bestScore > 0 && !tie) return best;
  }

  if (typeof anchor?.occurrence === 'number' && anchor.occurrence >= 0 && anchor.occurrence < matches.length) {
    return matches[anchor.occurrence]!;
  }
  return matches[0]!;
}

/**
 * 在浏览器选区清空前捕获精确锚点（messageKey + occurrence + 前后上下文），
 * 支持同句多处出现与刷新后的无损还原。
 */
export function captureSelectionAnchor(
  selection: Selection | null,
  container: HTMLElement | null
): QuoteAnchor | undefined {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
  const excerpt = normalizeQuotedText(selection.toString());
  if (!excerpt) return undefined;

  const range = selection.getRangeAt(0);
  const startEl = elementOf(range.startContainer);
  const assistantRoot = startEl?.closest<HTMLElement>(ASSISTANT_OUTPUT_SELECTOR);
  if (!assistantRoot) return undefined;
  if (container && !container.contains(assistantRoot)) return undefined;

  const turnId = assistantRoot.closest<HTMLElement>('[data-timeline-turn]')?.getAttribute('data-timeline-turn') ?? undefined;
  const messageKey = assistantRoot.closest<HTMLElement>(MESSAGE_KEY_SELECTOR)?.getAttribute('data-search-item-key') ?? undefined;
  const corpus = collectTextCorpus(assistantRoot);
  const matches = findCorpusMatches(corpus.combined, excerpt);
  const approxStart = corpusOffsetForPosition(corpus, range.startContainer, range.startOffset);

  let occurrence = 0;
  let pickedMatch = matches[0];
  if (matches.length > 0 && approxStart !== null) {
    let bestDist = Infinity;
    matches.forEach((match, idx) => {
      const dist = Math.abs(match.start - approxStart);
      if (dist < bestDist) {
        bestDist = dist;
        occurrence = idx;
        pickedMatch = match;
      }
    });
  }

  const startPos = pickedMatch?.start ?? approxStart ?? 0;
  const endPos = pickedMatch?.end ?? Math.min(corpus.combined.length, startPos + excerpt.length);
  const prefix = corpus.combined.slice(Math.max(0, startPos - 24), startPos).trimStart();
  const suffix = corpus.combined.slice(endPos, Math.min(corpus.combined.length, endPos + 24)).trimEnd();

  return {
    ...(turnId ? { turnId } : {}),
    ...(messageKey ? { messageKey } : {}),
    occurrence,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    kind: 'selection'
  };
}

/** 块级引用 / 整条回复引用时捕获锚点。 */
export function captureBlockAnchor(
  element: Element | null,
  excerpt: string,
  kind: 'block' | 'full' = 'block'
): QuoteAnchor | undefined {
  if (!element) return undefined;
  const assistantRoot = element.closest<HTMLElement>(ASSISTANT_OUTPUT_SELECTOR);
  if (!assistantRoot) return undefined;

  const turnId = assistantRoot.closest<HTMLElement>('[data-timeline-turn]')?.getAttribute('data-timeline-turn') ?? undefined;
  const messageKey = assistantRoot.closest<HTMLElement>(MESSAGE_KEY_SELECTOR)?.getAttribute('data-search-item-key') ?? undefined;
  const corpus = collectTextCorpus(assistantRoot);
  const matches = findCorpusMatches(corpus.combined, excerpt);

  let occurrence = 0;
  let pickedMatch = matches[0];
  if (matches.length > 1) {
    const firstBlockSeg = corpus.segments.find(seg => element.contains(seg.node));
    if (firstBlockSeg) {
      let bestDist = Infinity;
      matches.forEach((match, idx) => {
        const dist = Math.abs(match.start - firstBlockSeg.start);
        if (dist < bestDist) {
          bestDist = dist;
          occurrence = idx;
          pickedMatch = match;
        }
      });
    }
  }

  const prefix = pickedMatch
    ? corpus.combined.slice(Math.max(0, pickedMatch.start - 24), pickedMatch.start).trimStart()
    : '';
  const suffix = pickedMatch
    ? corpus.combined.slice(pickedMatch.end, Math.min(corpus.combined.length, pickedMatch.end + 24)).trimEnd()
    : '';

  return {
    ...(turnId ? { turnId } : {}),
    ...(messageKey ? { messageKey } : {}),
    occurrence,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    kind
  };
}

function escapeSelectorAttr(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function collectCandidateAssistantRoots(contentEl: HTMLElement, anchor?: QuoteAnchor): HTMLElement[] {
  if (anchor?.messageKey) {
    const msg = contentEl.querySelector<HTMLElement>(`[data-search-item-key="${escapeSelectorAttr(anchor.messageKey)}"]`);
    if (msg) {
      const scoped = Array.from(msg.querySelectorAll<HTMLElement>(ASSISTANT_OUTPUT_SELECTOR));
      if (scoped.length > 0) return scoped;
    }
  }
  return Array.from(contentEl.querySelectorAll<HTMLElement>(ASSISTANT_OUTPUT_SELECTOR));
}

function toBoundingBox(rect: { left: number; top: number; right: number; bottom: number }): BoundingBox {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: Math.max(0, rect.right - rect.left),
    height: Math.max(0, rect.bottom - rect.top)
  };
}

/** 检查选区末尾之后在同一块级元素里是否还有处于同一视觉行的非空白字符。 */
function detectFollowingTextOnSameLine(
  corpus: TextCorpus,
  matchEnd: number,
  endViewportRect: DOMRect
): boolean {
  if (matchEnd >= corpus.combined.length) return false;
  let endSegIdx = 0;
  while (endSegIdx < corpus.segments.length && corpus.segments[endSegIdx]!.end < matchEnd) endSegIdx++;
  const endSeg = corpus.segments[endSegIdx];
  if (!endSeg) return false;

  const endBlock = endSeg.block;
  let probeNode: Text | null = null;
  let probeOffset = -1;

  for (let i = endSegIdx; i < corpus.segments.length; i++) {
    const seg = corpus.segments[i]!;
    if (seg.block !== endBlock) break;
    const text = seg.node.nodeValue ?? '';
    const startIdx = i === endSegIdx ? Math.max(0, matchEnd - seg.start) : 0;
    for (let j = startIdx; j < text.length; j++) {
      if (!/\s/.test(text[j]!)) {
        probeNode = seg.node;
        probeOffset = j;
        break;
      }
    }
    if (probeNode) break;
  }

  if (!probeNode || probeOffset < 0) return false;
  try {
    const probeRange = document.createRange();
    probeRange.setStart(probeNode, probeOffset);
    probeRange.setEnd(probeNode, Math.min(probeNode.length, probeOffset + 1));
    const probeRect = probeRange.getBoundingClientRect();
    if (probeRect.width === 0 && probeRect.height === 0) return false;
    // 若下一个字符已折到下一行，说明当前行尾有空位
    return probeRect.top < endViewportRect.bottom - 2;
  } catch {
    return false;
  }
}

/** 合并同一行碎片矩形，消除行内标签（strong/code/a）导致的高亮条断裂。 */
export function mergeLineRects(rects: readonly RelativeRect[]): RelativeRect[] {
  const valid = rects.filter(r => r.width > 0.5 && r.height > 0.5);
  if (valid.length <= 1) return valid;
  const sorted = [...valid].sort((a, b) => (Math.abs(a.top - b.top) <= 4 ? a.left - b.left : a.top - b.top));
  const merged: RelativeRect[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    const sameLine = Math.abs(curr.top - prev.top) <= 5 && Math.abs(curr.height - prev.height) <= 8;
    const closeHorizontally = curr.left <= prev.left + prev.width + 6;
    if (sameLine && closeHorizontally) {
      const right = Math.max(prev.left + prev.width, curr.left + curr.width);
      const bottom = Math.max(prev.top + prev.height, curr.top + curr.height);
      prev.left = Math.min(prev.left, curr.left);
      prev.top = Math.min(prev.top, curr.top);
      prev.width = right - prev.left;
      prev.height = bottom - prev.top;
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

/**
 * 把单条 QuoteDraft 还原为 contentEl 坐标系下的高亮矩形与角标定位信息。
 */
export function resolveQuoteAnchorInDom(
  contentEl: HTMLElement,
  draft: QuoteDraft
): ResolvedAnnotationAnchor | null {
  const roots = collectCandidateAssistantRoots(contentEl, draft.anchor);
  if (!roots.length) return null;

  const contentRect = contentEl.getBoundingClientRect();
  const contentWidth = contentEl.clientWidth || contentRect.width;

  for (const root of roots) {
    const corpus = collectTextCorpus(root);
    const matches = findCorpusMatches(corpus.combined, draft.excerpt);
    const best = pickBestCorpusMatch(corpus.combined, matches, draft.anchor);
    if (!best) continue;
    const range = rangeFromCorpusMatch(corpus, best);
    if (!range) continue;

    const rawClientRects = Array.from(range.getClientRects()).filter(r => r.width > 0.5 && r.height > 0.5);
    const fallbackRect = range.getBoundingClientRect();
    const clientRects = rawClientRects.length > 0
      ? rawClientRects
      : (fallbackRect.width > 0 || fallbackRect.height > 0 ? [fallbackRect] : []);
    if (!clientRects.length) continue;

    const relRects = mergeLineRects(
      clientRects.map(r => {
        const clampedLeft = Math.max(0, r.left - contentRect.left);
        const clampedRight = Math.min(contentWidth, r.right - contentRect.left);
        return {
          left: clampedLeft,
          top: r.top - contentRect.top,
          width: Math.max(2, clampedRight - clampedLeft),
          height: r.height
        };
      })
    );
    if (!relRects.length) continue;

    let minLeft = Infinity;
    let minTop = Infinity;
    let maxRight = -Infinity;
    let maxBottom = -Infinity;
    for (const r of relRects) {
      if (r.left < minLeft) minLeft = r.left;
      if (r.top < minTop) minTop = r.top;
      if (r.left + r.width > maxRight) maxRight = r.left + r.width;
      if (r.top + r.height > maxBottom) maxBottom = r.top + r.height;
    }

    const lastRel = relRects[relRects.length - 1]!;
    const lastViewportRect = clientRects[clientRects.length - 1]!;
    const endEl = elementOf(range.endContainer);
    const blockEl = endEl ? closestBlockAncestor(range.endContainer, root) : root;
    const rawBlockRect = blockEl.getBoundingClientRect();
    const blockRect = {
      left: Math.max(0, rawBlockRect.left - contentRect.left),
      top: rawBlockRect.top - contentRect.top,
      right: Math.min(contentWidth, rawBlockRect.right - contentRect.left),
      bottom: rawBlockRect.bottom - contentRect.top
    };

    const hasFollowingTextOnSameLine = detectFollowingTextOnSameLine(corpus, best.end, lastViewportRect);

    return {
      draftId: draft.id,
      range,
      highlightRects: relRects,
      anchorRect: toBoundingBox({ left: minLeft, top: minTop, right: maxRight, bottom: maxBottom }),
      endRect: toBoundingBox({
        left: lastRel.left,
        top: lastRel.top,
        right: lastRel.left + lastRel.width,
        bottom: lastRel.top + lastRel.height
      }),
      blockRect,
      hasFollowingTextOnSameLine,
      documentOrderY: Math.round(minTop),
      documentOrderX: Math.round(minLeft)
    };
  }

  return null;
}

/**
 * 计算新锚点按正文从上到下、从左到右出现顺序应插入的索引，
 * 使多段批注的序号角标与正文阅读流天然一致。
 */
export function computeDocumentInsertIndex(
  existingOrder: ReadonlyArray<{ documentOrderY: number; documentOrderX: number }>,
  candidate: { documentOrderY: number; documentOrderX: number }
): number {
  for (let i = 0; i < existingOrder.length; i++) {
    const item = existingOrder[i]!;
    if (candidate.documentOrderY < item.documentOrderY - 6) return i;
    if (
      Math.abs(candidate.documentOrderY - item.documentOrderY) <= 6
      && candidate.documentOrderX < item.documentOrderX
    ) {
      return i;
    }
  }
  return existingOrder.length;
}

/**
 * 计算全部序号角标（1、2、3…）在 contentEl 内的防重叠坐标：
 * - 行尾或段落末留白充足时紧贴高亮末尾行内排布，零遮挡文字；
 * - 位于长行中间时自然落至该行右侧留白边距（桌面端落在 contentRef 右侧 24px gutter 内），零遮挡正文；
 * - 同一行或近邻存在多个角标时自动错开，杜绝叠盖。
 */
export function computeAnnotationBadgeLayouts(
  anchors: ReadonlyArray<{
    draftId: string;
    index: number;
    endRect: BoundingBox;
    blockRect: { left: number; top: number; right: number; bottom: number };
    hasFollowingTextOnSameLine: boolean;
  }>,
  contentWidth: number,
  options: { compact?: boolean } = {}
): AnnotationBadgeLayout[] {
  const compact = Boolean(options.compact);
  const size = compact ? 22 : 20;
  const maxLeft = Math.max(4, contentWidth - size - 2);
  const placed: AnnotationBadgeLayout[] = [];

  for (const item of anchors) {
    const centeredTop = Math.max(0, Math.round(item.endRect.top + (item.endRect.height - size) / 2));
    const inlineLeft = Math.round(item.endRect.right + 5);
    const fitsInline = !item.hasFollowingTextOnSameLine && inlineLeft <= maxLeft;

    let left: number;
    let top = centeredTop;
    let placement: 'inline' | 'margin';

    if (fitsInline) {
      left = inlineLeft;
      placement = 'inline';
    } else if (!compact) {
      left = Math.min(maxLeft, Math.max(4, Math.round(item.blockRect.right + 4)));
      placement = 'margin';
    } else {
      left = Math.max(4, contentWidth - size - 4);
      top = Math.max(0, Math.round(item.endRect.top - 3));
      placement = 'margin';
    }

    // 简单确定性碰撞解算：先尝试向右微移（若尚有空间），否则向下错开一行角标高度
    for (let attempt = 0; attempt < 12; attempt++) {
      const collides = placed.some(
        other => Math.abs(other.left - left) < size + 2 && Math.abs(other.top - top) < size + 2
      );
      if (!collides) break;
      if (left + size + 3 <= maxLeft) {
        left += size + 3;
      } else {
        top += size + 3;
      }
    }

    placed.push({
      draftId: item.draftId,
      index: item.index,
      left,
      top,
      size,
      placement
    });
  }

  return placed;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/** 计算桌面端序号角标 Hover 预览卡在视口中的 fixed 坐标（优先上方，空间不足自动翻到下方）。 */
export function computeAnnotationPreviewPosition(params: {
  badgeRect: { left: number; right: number; top: number; bottom: number; width: number; height: number };
  cardSize: { width: number; height: number };
  viewport: { width: number; height: number };
  gap?: number;
  margin?: number;
}): AnnotationPreviewPlacement {
  const gap = params.gap ?? 8;
  const margin = params.margin ?? 12;
  const badgeCenterX = params.badgeRect.left + params.badgeRect.width / 2;
  const left = Math.round(
    clamp(
      badgeCenterX - params.cardSize.width / 2,
      margin,
      params.viewport.width - params.cardSize.width - margin
    )
  );
  const aboveTop = params.badgeRect.top - params.cardSize.height - gap;
  const belowTop = params.badgeRect.bottom + gap;
  const maxTop = Math.max(margin, params.viewport.height - params.cardSize.height - margin);
  const arrowLeft = Math.round(clamp(badgeCenterX - left, 16, params.cardSize.width - 16));

  if (aboveTop >= margin) {
    return { left, top: Math.round(aboveTop), placement: 'top', arrowLeft };
  }
  if (belowTop <= maxTop) {
    return { left, top: Math.round(belowTop), placement: 'bottom', arrowLeft };
  }
  const placement = params.badgeRect.top > params.viewport.height - params.badgeRect.bottom ? 'top' : 'bottom';
  return {
    left,
    top: Math.round(clamp(placement === 'top' ? aboveTop : belowTop, margin, maxTop)),
    placement,
    arrowLeft
  };
}

/** 计算桌面端原地批注输入卡片在 contentEl 坐标系中的位置与小三角偏移。 */
export function computeInlineEditorPosition(params: {
  anchorRect: BoundingBox;
  contentWidth: number;
  maxCardWidth?: number;
  gap?: number;
  paddingX?: number;
}): InlineEditorPlacement {
  const paddingX = params.paddingX ?? 12;
  const gap = params.gap ?? 10;
  const width = Math.max(260, Math.min(params.maxCardWidth ?? 460, Math.max(260, params.contentWidth - paddingX * 2)));
  const anchorCenterX = params.anchorRect.left + params.anchorRect.width / 2;
  const idealLeft = params.anchorRect.left;
  const maxLeft = Math.max(paddingX, params.contentWidth - width - paddingX);
  const left = Math.round(clamp(idealLeft, paddingX, maxLeft));
  const top = Math.round(params.anchorRect.bottom + gap);
  const caretLeft = Math.round(clamp(anchorCenterX - left, 18, width - 18));
  return { left, top, width, caretLeft };
}

/* ---------- CSS Custom Highlight API 同步（按 paneKey 隔离，支持分屏双面板） ---------- */

const ANNOTATION_HIGHLIGHT_REST = 'quote-annotation';
const ANNOTATION_HIGHLIGHT_ACTIVE = 'quote-annotation-active';

type HighlightRegistry = {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
};

type HighlightCtor = new (...ranges: Range[]) => unknown;

const paneAnnotationHighlights = new Map<string, { rest: Range[]; active: Range[] }>();

function getHighlightRuntime(): { registry: HighlightRegistry; Highlight: HighlightCtor } | null {
  if (typeof globalThis === 'undefined') return null;
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const HighlightClass = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  if (!css?.highlights || typeof HighlightClass !== 'function') return null;
  return { registry: css.highlights, Highlight: HighlightClass };
}

function syncAnnotationCssHighlights(): void {
  const runtime = getHighlightRuntime();
  if (!runtime) return;

  const restAll: Range[] = [];
  const activeAll: Range[] = [];
  for (const entry of paneAnnotationHighlights.values()) {
    for (const r of entry.rest) restAll.push(r);
    for (const r of entry.active) activeAll.push(r);
  }

  if (restAll.length > 0) runtime.registry.set(ANNOTATION_HIGHLIGHT_REST, new runtime.Highlight(...restAll));
  else runtime.registry.delete(ANNOTATION_HIGHLIGHT_REST);

  if (activeAll.length > 0) runtime.registry.set(ANNOTATION_HIGHLIGHT_ACTIVE, new runtime.Highlight(...activeAll));
  else runtime.registry.delete(ANNOTATION_HIGHLIGHT_ACTIVE);
}

export function applyAnnotationHighlights(paneKey: string, restRanges: Range[], activeRanges: Range[]): void {
  if (!restRanges.length && !activeRanges.length) {
    paneAnnotationHighlights.delete(paneKey);
  } else {
    paneAnnotationHighlights.set(paneKey, { rest: restRanges, active: activeRanges });
  }
  syncAnnotationCssHighlights();
}

export function clearAnnotationHighlights(paneKey: string): void {
  if (!paneAnnotationHighlights.delete(paneKey)) return;
  syncAnnotationCssHighlights();
}
