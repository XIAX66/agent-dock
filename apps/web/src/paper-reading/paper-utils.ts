import { bi } from '../i18n';

export const PAPER_ANNOTATION_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'] as const;
export type PaperAnnotationColor = (typeof PAPER_ANNOTATION_COLORS)[number];
export type PaperAnnotationKind = 'highlight' | 'underline' | 'note';

export interface PaperNormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PaperAnnotation {
  id: string;
  kind: PaperAnnotationKind;
  color: PaperAnnotationColor;
  page: number;
  quote: string;
  comment: string;
  tags: string[];
  rects: PaperNormalizedRect[];
  textOffset?: { start: number; end: number };
  createdAt: string;
  updatedAt: string;
}

export interface PaperReadingState {
  lastPage: number;
  zoom?: number;
  darkMode?: boolean;
  updatedAt: string;
}

export interface PaperDocumentRecord {
  paperId: string;
  title: string;
  fileName: string;
  size: number;
  pageCount?: number;
  lastPath: string;
  lastSessionId?: string;
  pinnedPath?: string;
  readingState: PaperReadingState;
  annotations: PaperAnnotation[];
  createdAt: string;
  updatedAt: string;
}

export interface PaperCandidateItem {
  source: 'upload' | 'workspace' | 'library';
  path: string;
  name: string;
  title: string;
  size: number;
  mtime: string;
  paperId?: string;
  annotationCount: number;
  lastPage?: number;
  pageCount?: number;
}

export interface PaperColorMeta {
  id: PaperAnnotationColor;
  label: () => string;
  swatchClass: string;
  chipClass: string;
  highlightClass: string;
  underlineClass: string;
  barClass: string;
}

export const PAPER_COLOR_META: Record<PaperAnnotationColor, PaperColorMeta> = {
  yellow: {
    id: 'yellow',
    label: () => bi('重点', 'Key Point'),
    swatchClass: 'pr-swatch-yellow',
    chipClass: 'pr-chip-yellow',
    highlightClass: 'pr-hl-yellow',
    underlineClass: 'pr-ul-yellow',
    barClass: 'pr-bar-yellow'
  },
  green: {
    id: 'green',
    label: () => bi('方法', 'Method'),
    swatchClass: 'pr-swatch-green',
    chipClass: 'pr-chip-green',
    highlightClass: 'pr-hl-green',
    underlineClass: 'pr-ul-green',
    barClass: 'pr-bar-green'
  },
  blue: {
    id: 'blue',
    label: () => bi('概念', 'Concept'),
    swatchClass: 'pr-swatch-blue',
    chipClass: 'pr-chip-blue',
    highlightClass: 'pr-hl-blue',
    underlineClass: 'pr-ul-blue',
    barClass: 'pr-bar-blue'
  },
  pink: {
    id: 'pink',
    label: () => bi('疑问', 'Question'),
    swatchClass: 'pr-swatch-pink',
    chipClass: 'pr-chip-pink',
    highlightClass: 'pr-hl-pink',
    underlineClass: 'pr-ul-pink',
    barClass: 'pr-bar-pink'
  },
  purple: {
    id: 'purple',
    label: () => bi('结论', 'Insight'),
    swatchClass: 'pr-swatch-purple',
    chipClass: 'pr-chip-purple',
    highlightClass: 'pr-hl-purple',
    underlineClass: 'pr-ul-purple',
    barClass: 'pr-bar-purple'
  }
};

export type PaperQuickAction = 'translate' | 'explain' | 'summarize' | 'ask';

/**
 * 清理 PDF 文本层选中的学术文本：
 * - 修复跨行连字符断词（`dis-\ntributed` -> `distributed`）；
 * - 去除零宽字符与软连字符；
 * - 合并段落内多余换行，保留双换行段落边界。
 */
export function cleanSelectedPdfText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\u00ad/g, '')
    .replace(/([A-Za-z])-\s*\n\s*([a-z])/g, '$1$2')
    .replace(/([^\n])\n(?!\n)/g, '$1 ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 构造发送给左侧对话的结构化阅读模式提示词。
 * 不暴露本机绝对文件路径，仅携带标题、页码与不透明 paperId 供前端渲染可点击跳转链接。
 */
export function buildPaperActionPrompt(input: {
  action: PaperQuickAction;
  title: string;
  paperId?: string;
  filePath?: string;
  page: number;
  quote: string;
  customQuestion?: string;
}): string {
  const cleanedQuote = cleanSelectedPdfText(input.quote);
  const quotedLines = cleanedQuote
    .split('\n')
    .map(line => `> ${line}`)
    .join('\n');
  const refSuffix = input.paperId ? ` [paper:${input.paperId}]` : '';
  const header = `[阅读模式] 文档：${input.title}（第 ${input.page} 页）${refSuffix}`;

  if (input.action === 'translate') {
    return [
      header,
      '',
      quotedLines,
      '',
      `请将上述选中段落（第 ${input.page} 页）准确翻译为流畅的中文，保留专业术语（关键术语可括号附英文原词）与数学符号/公式；如涉及上下文概念，请注明引用页码（如「第 ${input.page} 页」）。`
    ].join('\n');
  }

  if (input.action === 'explain') {
    return [
      header,
      '',
      quotedLines,
      '',
      `请先将上述内容（第 ${input.page} 页）准确翻译为流畅的中文，再结合论文上下文深入浅出地解释其核心思想、推导逻辑与关键术语。`
    ].join('\n');
  }

  if (input.action === 'summarize') {
    return [
      header,
      '',
      quotedLines,
      '',
      `请用 2–4 条要点提炼上述段落（第 ${input.page} 页）的核心结论与关键论据。`
    ].join('\n');
  }

  const question = input.customQuestion?.trim();
  return question
    ? [header, '', quotedLines, '', question].join('\n')
    : [header, '', quotedLines].join('\n');
}

/** 把全篇 Zotero 风格高亮与批注导出为结构化 Markdown。 */
export function exportAnnotationsMarkdown(paper: PaperDocumentRecord): string {
  const lines: string[] = [
    `# ${paper.title}`,
    '',
    `- File: \`${paper.fileName}\``,
    `- Annotations: ${paper.annotations.length}`,
    ''
  ];

  const sorted = [...paper.annotations].sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    const ay = a.rects[0]?.y ?? 0;
    const by = b.rects[0]?.y ?? 0;
    if (ay !== by) return ay - by;
    return a.createdAt.localeCompare(b.createdAt);
  });

  let currentPage = -1;
  for (const ann of sorted) {
    if (ann.page !== currentPage) {
      currentPage = ann.page;
      lines.push(`## Page ${currentPage}`, '');
    }
    const label = PAPER_COLOR_META[ann.color]?.label() ?? ann.color;
    const tagStr = ann.tags.length > 0 ? ` · ${ann.tags.map(t => `#${t}`).join(' ')}` : '';
    lines.push(`- **[${label}]**${tagStr}`);
    if (ann.quote) {
      for (const qLine of ann.quote.split('\n')) {
        lines.push(`  > ${qLine}`);
      }
    }
    if (ann.comment) {
      lines.push(`  - 批注：${ann.comment}`);
    }
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}

/** 将整篇文献的高亮整理后发送给左侧 AI 做结构化综述（不暴露本机绝对路径）。 */
export function buildNotesSummaryPrompt(paper: PaperDocumentRecord): string {
  const md = exportAnnotationsMarkdown(paper);
  return [
    `[阅读模式] 文档：${paper.title} [paper:${paper.paperId}]`,
    '',
    `以下是我在阅读这篇文档时保存的 ${paper.annotations.length} 条高亮内容，请帮我整理成一份结构化的精读笔记（包含核心问题、关键方法与要点，并保留页码引用）：`,
    '',
    md
  ].join('\n');
}

export interface ParsedPaperReadingHeader {
  title: string;
  page?: number;
  paperId?: string;
  legacyPath?: string;
  anchorText?: string;
  body: string;
}

const PAPER_HEADER_LINE_RE = /^\[(?:阅读模式|论文伴读)\]\s*(?:文档|文献)[：:]\s*(.+?)(?:[（(]第\s*(\d{1,5})\s*页[）)])?(?:\s*\[paper:([a-f0-9]{12,64})\])?\s*$/i;
const LEGACY_FILE_LINE_RE = /^文件[：:]\s*(.+\.pdf)\s*$/i;

/**
 * 从消息正文的引用块（`> ...`）里提取前 80 字符作为精准行级回跳的锚点文本。
 */
export function extractQuoteAnchorFromBody(body: string): string | undefined {
  if (!body) return undefined;
  const quotedLines: string[] = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('>')) {
      const content = trimmed.replace(/^>\s*/, '').trim();
      if (content) quotedLines.push(content);
    } else if (quotedLines.length > 0) {
      break;
    }
  }
  if (!quotedLines.length) return undefined;
  const joined = quotedLines.join(' ').replace(/\s+/g, ' ').trim();
  return joined ? joined.slice(0, 80) : undefined;
}

/**
 * 解析并剥离 `[阅读模式]` 用户消息头部（同时兼容旧消息里的 `文件：...` 行，避免展示本机绝对路径），
 * 让聊天时间线直接将其渲染为可点击跳转对应页码与对应行的简洁链接。
 */
export function parsePaperReadingMessageHeader(text: string): ParsedPaperReadingHeader | null {
  if (!text) return null;
  const lines = text.split('\n');
  const firstLine = (lines[0] ?? '').trim();
  const match = PAPER_HEADER_LINE_RE.exec(firstLine);
  if (!match) return null;

  const title = match[1]!.trim();
  const page = match[2] ? Number(match[2]) : undefined;
  const paperId = match[3]?.trim() || undefined;

  let bodyStart = 1;
  let legacyPath: string | undefined;
  if (bodyStart < lines.length) {
    const secondMatch = LEGACY_FILE_LINE_RE.exec((lines[bodyStart] ?? '').trim());
    if (secondMatch) {
      legacyPath = secondMatch[1]!.trim();
      bodyStart += 1;
    }
  }
  while (bodyStart < lines.length && !(lines[bodyStart] ?? '').trim()) {
    bodyStart += 1;
  }

  const body = lines.slice(bodyStart).join('\n');
  const anchorText = extractQuoteAnchorFromBody(body);

  return {
    title,
    ...(page && Number.isFinite(page) ? { page } : {}),
    ...(paperId ? { paperId } : {}),
    ...(legacyPath ? { legacyPath } : {}),
    ...(anchorText ? { anchorText } : {}),
    body
  };
}

export interface ExtractedPdfAttachment {
  path: string;
  label: string;
}

const PDF_REF_LINE_RE = /^(?:\/file|\[文件\])\s+(.+\.pdf)\s*$/i;

/** 提取用户消息里通过 `[文件] <path>.pdf` 附带的 PDF 列表。 */
export function extractPdfReferencePaths(text: string): ExtractedPdfAttachment[] {
  if (!text) return [];
  const results: ExtractedPdfAttachment[] = [];
  const seen = new Set<string>();
  for (const line of text.split('\n')) {
    const match = PDF_REF_LINE_RE.exec(line.trim());
    if (!match) continue;
    const rawPath = match[1]!.trim();
    if (!rawPath || seen.has(rawPath)) continue;
    seen.add(rawPath);
    const normalized = rawPath.replace(/\\/g, '/');
    const base = normalized.split('/').at(-1) || rawPath;
    results.push({ path: rawPath, label: base });
  }
  return results;
}

/** 剥离已被渲染为可点击 PDF 卡片的前导 `[文件] *.pdf` 行。 */
export function stripPdfReferenceLines(text: string): string {
  if (!text) return '';
  return text
    .split('\n')
    .filter(line => !PDF_REF_LINE_RE.test(line.trim()))
    .join('\n')
    .replace(/^\n+/, '');
}

export function isPdfFilePath(path: string | undefined): boolean {
  return Boolean(path && /\.pdf$/i.test(path.trim()));
}

const LEGACY_CITATION_RULE_RE = /(?:^|\n)[（(]?引用规范[：:]\s*禁止在句子中间[^\n]*[）)]?\s*$/;

/** 剥离旧消息末尾内联的固定「引用规范：…」提示词，以便统一折叠展示在 Injected 区块里。 */
export function stripLegacyPaperCitationRule(text: string): { text: string; citationRule?: string } {
  if (!text) return { text };
  const match = LEGACY_CITATION_RULE_RE.exec(text);
  if (!match) return { text };
  const citationRule = match[0].trim();
  const cleaned = text.slice(0, match.index).trimEnd();
  return { text: cleaned, citationRule };
}

export interface TurnPaperRef {
  paperId?: string;
  paperPath?: string;
  paperTitle?: string;
}

const PAPER_ID_ANY_RE = /\[paper:([a-f0-9]{12,64})\]/i;
const PAPER_STORE_FILE_RE = /(?:^|[/\\])paper-reading[/\\]files[/\\]([a-f0-9]{12,64})\.pdf$/i;

/**
 * 从一轮对话的用户消息（或 sentPrompt）中提取其绑定的论文引用信息：
 * 优先解析 `[阅读模式] 文档：... [paper:<id>]`，其次兜底 `[文件] <path>.pdf`。
 */
export function extractTurnPaperRef(text: string | null | undefined): TurnPaperRef | undefined {
  if (!text) return undefined;
  const header = parsePaperReadingMessageHeader(stripPdfReferenceLines(text));
  const idFromTag = header?.paperId ?? PAPER_ID_ANY_RE.exec(text)?.[1];
  const pdfRefs = extractPdfReferencePaths(text);
  const firstPdf = pdfRefs.length === 1 ? pdfRefs[0] : undefined;
  const idFromStorePath = firstPdf ? PAPER_STORE_FILE_RE.exec(firstPdf.path)?.[1] : undefined;
  const paperId = idFromTag ?? idFromStorePath;
  const paperPath = header?.legacyPath ?? firstPdf?.path;
  const paperTitle = header?.title ?? (firstPdf && !/^\d{10,}-[a-f0-9]{8,}\.pdf$/i.test(firstPdf.label)
    ? firstPdf.label.replace(/\.pdf$/i, '')
    : undefined);
  if (!paperId && !paperPath && !paperTitle) return undefined;
  return {
    ...(paperId ? { paperId } : {}),
    ...(paperPath ? { paperPath } : {}),
    ...(paperTitle ? { paperTitle } : {})
  };
}

/**
 * 与阅读器页内搜索索引一致：pdf.js text items / TextLayer spans 用空格拼接后折叠空白再小写。
 * 搜索栏计数与页面高亮必须共用同一归一化，否则跨 span 短语会出现「栏里 N 处、页上 0 高亮」。
 */
export function joinPdfTextForSearch(parts: ReadonlyArray<string | undefined | null>): string {
  return parts
    .map(part => (typeof part === 'string' ? part : ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** 在归一化 haystack 中枚举 needle 出现次数（与 indexOf 步进规则一致）。 */
export function countSearchMatches(haystack: string, needle: string, limit = 500): number {
  const q = needle.trim().toLowerCase();
  if (!q || !haystack) return 0;
  let count = 0;
  let from = 0;
  while (from < haystack.length && count < limit) {
    const idx = haystack.indexOf(q, from);
    if (idx < 0) break;
    count++;
    from = idx + q.length;
  }
  return count;
}

/** 归一化论文标题/文件名以便跨文档引用（如《Attention》）与已打开标签或文库匹配。 */
export function normalizePaperTitleForMatch(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/\.pdf$/i, '')
    .replace(/[\s_\-—–·:：,，.。()（）\[\]【】《》"'“”`]+/g, '')
    .toLowerCase();
}

/** 归一化后标题完全相等。 */
export function paperTitleExactMatch(citedTitle: string | undefined, candidate: string | undefined): boolean {
  const a = normalizePaperTitleForMatch(citedTitle);
  const b = normalizePaperTitleForMatch(candidate);
  return Boolean(a && b && a === b);
}

/** 判断引用标题与候选标签/文档标题是否匹配（支持精确匹配与前缀/包含匹配）。 */
export function paperTitleMatches(citedTitle: string | undefined, candidate: string | undefined): boolean {
  const a = normalizePaperTitleForMatch(citedTitle);
  const b = normalizePaperTitleForMatch(candidate);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 3 && b.includes(a)) return true;
  if (b.length >= 3 && a.includes(b)) return true;
  return false;
}

/** 文库未就绪时 jumpPaperPage 写入的占位 paperId，不能当成真实文献身份。 */
export function isMissingPaperPlaceholder(paperId: string | undefined): boolean {
  return Boolean(paperId?.startsWith('missing:'));
}

/** 短引文被更长标题包含（如《Attention》→ Attention Is All You Need）；不含反向包含。 */
export function paperTitleContainedIn(citedTitle: string | undefined, candidate: string | undefined): boolean {
  const a = normalizePaperTitleForMatch(citedTitle);
  const b = normalizePaperTitleForMatch(candidate);
  return Boolean(a && b && a.length >= 3 && a !== b && b.includes(a));
}

/**
 * 从候选里挑标题命中项：先取精确匹配；没有精确时仅在「短引文被长标题包含」且唯一时采用，
 * 避免《MapReduce Revisited》因反向包含误命中先打开的《MapReduce》。
 * 可选 identityOf：同一 paperId 的多路径条目先去重，再判断包含匹配是否唯一。
 */
export function pickByPaperTitle<T>(
  citedTitle: string | undefined,
  candidates: readonly T[],
  titlesOf: (item: T) => ReadonlyArray<string | undefined>,
  identityOf?: (item: T) => string | undefined
): T | undefined {
  if (!citedTitle?.trim() || candidates.length === 0) return undefined;
  const exact = candidates.filter(item => titlesOf(item).some(title => paperTitleExactMatch(citedTitle, title)));
  if (exact.length > 0) return exact[0];
  const fuzzy = candidates.filter(item => titlesOf(item).some(title => paperTitleContainedIn(citedTitle, title)));
  const deduped: T[] = [];
  const seenIds = new Set<string>();
  for (const item of fuzzy) {
    const id = identityOf?.(item)?.trim();
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }
    deduped.push(item);
  }
  return deduped.length === 1 ? deduped[0] : undefined;
}

/** 识别「第 3 页」「第3页」「Page 3」「P.3」等页码引文。 */
export function parsePageCitation(text: string): number | undefined {
  const match = /^(?:第\s*(\d{1,5})\s*页|(?:page|p\.?)\s*(\d{1,5}))$/i.exec(text.trim());
  if (!match) return undefined;
  const page = Number(match[1] ?? match[2]);
  return Number.isFinite(page) && page >= 1 ? page : undefined;
}

/**
 * 将 DOM Range 的 clientRects 归一化为页面百分比坐标（0..1），并把同行重叠的小碎片合并，
 * 生成干净流畅的 Zotero 风格逐行高亮矩形。
 */
export interface NativePdfAnnotation {
  id: string;
  kind: PaperAnnotationKind;
  color: PaperAnnotationColor;
  page: number;
  comment: string;
  author?: string;
  rects: PaperNormalizedRect[];
  native: true;
}

const ZOTERO_RGB_255: Record<PaperAnnotationColor, [number, number, number]> = {
  yellow: [255, 212, 0],
  green: [95, 178, 54],
  blue: [46, 168, 229],
  pink: [255, 102, 102],
  purple: [162, 138, 229]
};

/** 将原生 PDF 标注的 RGB（0..255）映射到最接近的 Zotero 五色之一。 */
export function nearestZoteroColor(color: ArrayLike<number> | undefined | null): PaperAnnotationColor {
  if (!color || color.length < 3) return 'yellow';
  const r = Number(color[0]);
  const g = Number(color[1]);
  const b = Number(color[2]);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return 'yellow';
  let best: PaperAnnotationColor = 'yellow';
  let bestDist = Infinity;
  for (const key of PAPER_ANNOTATION_COLORS) {
    const [tr, tg, tb] = ZOTERO_RGB_255[key];
    const dist = (r - tr) ** 2 + (g - tg) ** 2 + (b - tb) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = key;
    }
  }
  return best;
}

export interface PdfViewportLike {
  width: number;
  height: number;
  convertToViewportPoint?: (x: number, y: number) => number[];
  convertToViewportRectangle?: (rect: number[]) => number[];
}

/** 兼容 pdf.js v6（convertToViewportPoint）与旧版/单测 mock（convertToViewportRectangle）的矩形坐标变换。 */
export function pdfRectToViewportRect(viewport: PdfViewportLike, pdfRect: number[]): [number, number, number, number] {
  if (typeof viewport.convertToViewportRectangle === 'function') {
    const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = viewport.convertToViewportRectangle(pdfRect);
    return [x1, y1, x2, y2];
  }
  if (typeof viewport.convertToViewportPoint === 'function') {
    const [x1 = 0, y1 = 0] = viewport.convertToViewportPoint(pdfRect[0] ?? 0, pdfRect[1] ?? 0);
    const [x2 = 0, y2 = 0] = viewport.convertToViewportPoint(pdfRect[2] ?? 0, pdfRect[3] ?? 0);
    return [x1, y1, x2, y2];
  }
  return [pdfRect[0] ?? 0, pdfRect[1] ?? 0, pdfRect[2] ?? 0, pdfRect[3] ?? 0];
}

/**
 * 解析 pdf.js `page.getAnnotations()` 返回的原生 PDF 标注（Highlight / Underline / Text），
 * 转换为归一化 0..1 矩形，使在 Zotero / Acrobat / iPad 上做过的高亮与批注打开即可见。
 */
export function convertPdfJsAnnotationsToNative(
  rawAnnotations: any[],
  pageNumber: number,
  viewport: PdfViewportLike
): NativePdfAnnotation[] {
  if (!Array.isArray(rawAnnotations) || viewport.width <= 0 || viewport.height <= 0) return [];
  const results: NativePdfAnnotation[] = [];

  const toNormalized = (pdfRect: number[]): PaperNormalizedRect | null => {
    if (!Array.isArray(pdfRect) || pdfRect.length < 4) return null;
    const vpRect = pdfRectToViewportRect(viewport, pdfRect);
    const x1 = Math.max(0, Math.min(1, Math.min(vpRect[0]!, vpRect[2]!) / viewport.width));
    const x2 = Math.max(0, Math.min(1, Math.max(vpRect[0]!, vpRect[2]!) / viewport.width));
    const y1 = Math.max(0, Math.min(1, Math.min(vpRect[1]!, vpRect[3]!) / viewport.height));
    const y2 = Math.max(0, Math.min(1, Math.max(vpRect[1]!, vpRect[3]!) / viewport.height));
    const w = x2 - x1;
    const h = y2 - y1;
    if (w < 0.001 || h < 0.001) return null;
    return {
      x: Math.round(x1 * 10000) / 10000,
      y: Math.round(y1 * 10000) / 10000,
      w: Math.round(w * 10000) / 10000,
      h: Math.round(h * 10000) / 10000
    };
  };

  for (let idx = 0; idx < rawAnnotations.length; idx++) {
    const raw = rawAnnotations[idx];
    if (!raw || typeof raw !== 'object') continue;
    const subtype = String(raw.subtype ?? '');
    if (subtype !== 'Highlight' && subtype !== 'Underline' && subtype !== 'Text') continue;

    const kind: PaperAnnotationKind =
      subtype === 'Underline' ? 'underline' : subtype === 'Text' ? 'note' : 'highlight';
    const rects: PaperNormalizedRect[] = [];

    // pdf.js 5.x exposes quadPoints as Float32Array (8 numbers per quad) or array of 4 {x,y} points
    if (raw.quadPoints && raw.quadPoints.length >= 8 && typeof raw.quadPoints[0] === 'number') {
      const qp = raw.quadPoints as ArrayLike<number>;
      for (let i = 0; i + 7 < qp.length; i += 8) {
        const xs = [qp[i]!, qp[i + 2]!, qp[i + 4]!, qp[i + 6]!];
        const ys = [qp[i + 1]!, qp[i + 3]!, qp[i + 5]!, qp[i + 7]!];
        const norm = toNormalized([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
        if (norm) rects.push(norm);
      }
    } else if (Array.isArray(raw.rect) && raw.rect.length >= 4) {
      const norm = toNormalized(raw.rect);
      if (norm) rects.push(norm);
    }

    const comment = String(raw.contentsObj?.str ?? raw.contents ?? '').trim();
    if (!rects.length && !comment) continue;
    const author = String(raw.titleObj?.str ?? raw.title ?? '').trim() || undefined;
    const id = String(raw.id || `native-p${pageNumber}-${idx}`);

    results.push({
      id,
      kind,
      color: nearestZoteroColor(raw.color),
      page: pageNumber,
      comment,
      ...(author ? { author } : {}),
      rects,
      native: true
    });
  }

  return results;
}

export function computeAnnotationRectsFromRange(
  range: Range,
  pageRect: { left: number; top: number; width: number; height: number }
): PaperNormalizedRect[] {
  if (pageRect.width <= 0 || pageRect.height <= 0) return [];
  const rawRects = Array.from(range.getClientRects()).filter(
    r => r.width > 1 && r.height > 1
  );
  if (!rawRects.length) return [];

  const normalized: PaperNormalizedRect[] = [];
  for (const r of rawRects) {
    const x1 = Math.max(0, Math.min(1, (r.left - pageRect.left) / pageRect.width));
    const y1 = Math.max(0, Math.min(1, (r.top - pageRect.top) / pageRect.height));
    const x2 = Math.max(0, Math.min(1, (r.right - pageRect.left) / pageRect.width));
    const y2 = Math.max(0, Math.min(1, (r.bottom - pageRect.top) / pageRect.height));
    const w = x2 - x1;
    const h = y2 - y1;
    if (w < 0.001 || h < 0.001) continue;
    normalized.push({ x: x1, y: y1, w, h });
  }

  // 按行（y 中心接近）合并水平相邻/重叠碎片，避免同一行出现十几个碎框
  normalized.sort((a, b) => (Math.abs(a.y - b.y) < 0.008 ? a.x - b.x : a.y - b.y));
  const merged: PaperNormalizedRect[] = [];
  for (const rect of normalized) {
    const prev = merged[merged.length - 1];
    if (
      prev
      && Math.abs(prev.y - rect.y) < Math.max(prev.h, rect.h) * 0.55
      && Math.abs((prev.y + prev.h) - (rect.y + rect.h)) < Math.max(prev.h, rect.h) * 0.55
      && rect.x <= prev.x + prev.w + 0.012
    ) {
      const nextX = Math.min(prev.x, rect.x);
      const nextY = Math.min(prev.y, rect.y);
      const nextRight = Math.max(prev.x + prev.w, rect.x + rect.w);
      const nextBottom = Math.max(prev.y + prev.h, rect.y + rect.h);
      prev.x = Math.round(nextX * 10000) / 10000;
      prev.y = Math.round(nextY * 10000) / 10000;
      prev.w = Math.round((nextRight - nextX) * 10000) / 10000;
      prev.h = Math.round((nextBottom - nextY) * 10000) / 10000;
    } else {
      merged.push({
        x: Math.round(rect.x * 10000) / 10000,
        y: Math.round(rect.y * 10000) / 10000,
        w: Math.round(rect.w * 10000) / 10000,
        h: Math.round(rect.h * 10000) / 10000
      });
    }
  }
  return merged;
}
