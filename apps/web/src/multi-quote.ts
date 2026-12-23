import { formatComposerReferenceLines, type ComposerReference } from './composer-utils';
import { formatQuoteBlock, normalizeQuotedText } from './selection-quote';

/** 批注在回复正文中的锚点元数据，用于无侵入还原高亮与数字序号角标。 */
export interface QuoteAnchor {
  /** 所属对话轮次 ID（对应 `[data-timeline-turn]`），用于长会话分页刷新后精准定位或直跳早期轮次。 */
  turnId?: string;
  /** 所属时间线条目的稳定键（对应 `[data-search-item-key]`），精准区分跨条消息。 */
  messageKey?: string;
  /** 摘录在目标消息正文中的第 N 次出现（0-based），用于消解重复短语歧义。 */
  occurrence?: number;
  /** 选区前少量上下文（最多 32 字符），用于精确还原位置。 */
  prefix?: string;
  /** 选区后少量上下文（最多 32 字符），用于精确还原位置。 */
  suffix?: string;
  /** 触发来源形态：划词选区 / 块级引用 / 整条回复。 */
  kind?: 'selection' | 'block' | 'full';
}

/** 多段引用构造器里的一条引用（累加不覆盖，每段可带原地批注与图片/文件/技能引用）。 */
export interface QuoteDraft {
  id: string;
  excerpt: string;
  reply: string;
  /** 来源小标，如「列表 2」「代码块」「划词」。 */
  label?: string;
  /** 该条批注附带的富引用（图片、文件、技能），与主输入框 ComposerReference 共用结构。 */
  references?: ComposerReference[];
  /** 正文定位锚点，用于在回复正文中展示克制高亮与序号角标。 */
  anchor?: QuoteAnchor;
}

/** 由事项总览「@追问」插入的事项上下文胶囊。 */
export interface WorkstreamMention {
  id: string;
  title: string;
  stage?: string;
  branch?: string;
  unmerged?: boolean;
  nextAction?: string;
  /** 关联执行便签（最多 4 个），供主会话直接 `task show` 精准接话。 */
  taskIds?: string[];
}

export const MAX_QUOTE_DRAFTS = 12;

function createQuoteId() {
  return `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function isSameQuoteTarget(existing: QuoteDraft, excerpt: string, anchor?: QuoteAnchor): boolean {
  if (existing.excerpt !== excerpt) return false;
  if (!anchor?.messageKey || !existing.anchor?.messageKey) return true;
  if (existing.anchor.messageKey !== anchor.messageKey) return false;
  if (
    typeof anchor.occurrence === 'number'
    && typeof existing.anchor.occurrence === 'number'
    && existing.anchor.occurrence !== anchor.occurrence
  ) {
    return false;
  }
  return true;
}

/**
 * 插入一段引用（支持指定正文出现顺序的 insertIndex）；
 * 同锚点同文去重时返回已有条目 ID，供界面重新展开/闪烁提示。
 */
export function insertQuoteDraft(
  drafts: readonly QuoteDraft[],
  rawExcerpt: string,
  options: { label?: string; anchor?: QuoteAnchor; insertIndex?: number } = {}
): { drafts: QuoteDraft[]; addedId?: string; duplicateId?: string } {
  const excerpt = normalizeQuotedText(rawExcerpt);
  if (!excerpt) return { drafts: [...drafts] };
  const duplicate = drafts.find(item => isSameQuoteTarget(item, excerpt, options.anchor));
  if (duplicate) {
    // 若已有条目缺少锚点而本次带了锚点，顺手补齐锚点元数据。
    if (!duplicate.anchor && options.anchor) {
      return {
        drafts: drafts.map(item => (item.id === duplicate.id ? { ...item, anchor: options.anchor } : item)),
        duplicateId: duplicate.id
      };
    }
    return { drafts: [...drafts], duplicateId: duplicate.id };
  }
  const next: QuoteDraft = {
    id: createQuoteId(),
    excerpt,
    reply: '',
    ...(options.label ? { label: options.label } : {}),
    ...(options.anchor ? { anchor: options.anchor } : {})
  };
  const merged = [...drafts];
  if (typeof options.insertIndex === 'number' && Number.isFinite(options.insertIndex)) {
    const idx = Math.max(0, Math.min(merged.length, Math.floor(options.insertIndex)));
    merged.splice(idx, 0, next);
  } else {
    merged.push(next);
  }
  const trimmed = merged.length > MAX_QUOTE_DRAFTS ? merged.slice(-MAX_QUOTE_DRAFTS) : merged;
  return { drafts: trimmed, addedId: next.id };
}

/** 追加一段引用；同文去重时返回已有条目 ID 供界面闪烁提示。 */
export function appendQuoteDraft(
  drafts: readonly QuoteDraft[],
  rawExcerpt: string,
  label?: string,
  anchor?: QuoteAnchor
): { drafts: QuoteDraft[]; addedId?: string; duplicateId?: string } {
  return insertQuoteDraft(drafts, rawExcerpt, { label, anchor });
}

export function updateQuoteDraft(
  drafts: readonly QuoteDraft[],
  id: string,
  patch: Partial<QuoteDraft>
): QuoteDraft[] {
  let changed = false;
  const next = drafts.map(item => {
    if (item.id !== id) return item;
    changed = true;
    const merged: QuoteDraft = { ...item, ...patch };
    if (merged.references && merged.references.length === 0) {
      delete merged.references;
    }
    return merged;
  });
  return changed ? next : [...drafts];
}

export function addQuoteDraftReference(
  drafts: readonly QuoteDraft[],
  id: string,
  reference: ComposerReference
): QuoteDraft[] {
  const normalizedValue = reference.value.trim();
  if (!normalizedValue) return [...drafts];
  return drafts.map(item => {
    if (item.id !== id) return item;
    const current = item.references ?? [];
    if (current.some(ref => ref.kind === reference.kind && ref.value === normalizedValue)) {
      return item;
    }
    return {
      ...item,
      references: [...current, { ...reference, value: normalizedValue }]
    };
  });
}

export function removeQuoteDraftReference(
  drafts: readonly QuoteDraft[],
  id: string,
  referenceId: string
): QuoteDraft[] {
  return drafts.map(item => {
    if (item.id !== id || !item.references?.length) return item;
    const filtered = item.references.filter(ref => ref.id !== referenceId);
    if (filtered.length === item.references.length) return item;
    if (filtered.length === 0) {
      const rest = { ...item };
      delete rest.references;
      return rest;
    }
    return { ...item, references: filtered };
  });
}

export function removeQuoteDraft(drafts: readonly QuoteDraft[], id: string): QuoteDraft[] {
  return drafts.filter(item => item.id !== id);
}

export function draftHasAnnotationContent(draft: Pick<QuoteDraft, 'reply' | 'references'>): boolean {
  return draft.reply.trim().length > 0 || Boolean(draft.references && draft.references.length > 0);
}

export function summarizeDraftReferences(draft: Pick<QuoteDraft, 'references'>): {
  images: number;
  files: number;
  skills: number;
  total: number;
} {
  let images = 0;
  let files = 0;
  let skills = 0;
  for (const ref of draft.references ?? []) {
    if (ref.kind === 'image') images += 1;
    else if (ref.kind === 'skill') skills += 1;
    else files += 1;
  }
  return { images, files, skills, total: images + files + skills };
}

export function moveQuoteDraft(drafts: readonly QuoteDraft[], id: string, delta: number): QuoteDraft[] {
  const index = drafts.findIndex(item => item.id === id);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= drafts.length) return [...drafts];
  const next = [...drafts];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item!);
  return next;
}

/** 拖拽重排：被拖条目落到目标条目的位置（向下拖落在目标之后，向上拖落在目标之前，因此可以拖到首尾）。 */
export function reorderQuoteDraft(drafts: readonly QuoteDraft[], fromId: string, toId: string): QuoteDraft[] {
  const from = drafts.findIndex(item => item.id === fromId);
  const to = drafts.findIndex(item => item.id === toId);
  if (from < 0 || to < 0 || from === to) return [...drafts];
  const next = [...drafts];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

/** `@事项` 胶囊序列化：人能读懂，也给底层 Agent 一条受控的精简上下文。 */
export function formatWorkstreamMention(mention: WorkstreamMention): string {
  const parts = [`@事项「${mention.title}」(${mention.id})`];
  if (mention.stage) parts.push(`阶段：${mention.stage}`);
  if (mention.branch) parts.push(`分支：${mention.branch}${mention.unmerged ? '（未合入 main）' : ''}`);
  if (mention.nextAction) parts.push(`下一步：${mention.nextAction}`);
  const taskIds = (mention.taskIds ?? []).filter(id => /^atask_[\w-]+$/.test(id)).slice(0, 4);
  if (taskIds.length) parts.push(`便签：${taskIds.join(', ')}`);
  return parts.join(' · ');
}

/**
 * 把 @事项 胶囊、多段引用与正文序列化为 100% 标准 Markdown（兼容所有底层 CLI）：
 *
 * ```
 * @事项「全局自定义右键菜单」 · 阶段：待合入 main
 *
 * > 引用原文 1
 *
 * [技能] frontend-design
 * 行内批注 1
 *
 * > 引用原文 2
 *
 * ---
 * 总补充说明
 * ```
 */
export function serializeComposerContext(
  drafts: readonly QuoteDraft[],
  mentions: readonly WorkstreamMention[],
  body: string
): string {
  const blocks: string[] = [];
  if (mentions.length) blocks.push(mentions.map(formatWorkstreamMention).join('\n'));
  for (const draft of drafts) {
    const quote = formatQuoteBlock(draft.excerpt);
    const refLines = draft.references?.length ? formatComposerReferenceLines(draft.references) : [];
    const reply = draft.reply.trim();
    const noteLines = [...refLines, ...(reply ? [reply] : [])];
    // CommonMark 中 `> 引用` 后紧跟单换行会触发懒续行，把批注与附件图片一并吞进 <blockquote>
    // 并受限于气泡引用块的 max-height 裁切；用空行显式闭合引用块，保持引用条与批注正文清晰分层。
    blocks.push(noteLines.length ? `${quote}\n\n${noteLines.join('\n')}` : quote);
  }
  const trimmedBody = body.trim();
  const hasReplies = drafts.some(draft => draftHasAnnotationContent(draft));
  if (trimmedBody) blocks.push(hasReplies ? `---\n${trimmedBody}` : trimmedBody);
  return blocks.filter(Boolean).join('\n\n');
}

/** 解析用户消息开头的 `@事项「标题」(ws_id)...` 行，供气泡用紧凑胶囊呈现（底层发送内容保持原样）。 */
export interface ParsedWorkstreamMention {
  id: string;
  title: string;
  stage?: string;
  raw: string;
}

const LEADING_WORKSTREAM_MENTION_RE = /^@事项「([^」]+)」\((ws_[\w-]+)\)(.*)$/;

export function parseLeadingWorkstreamMentions(text: string): { mentions: ParsedWorkstreamMention[]; body: string } {
  const lines = text.split('\n');
  const mentions: ParsedWorkstreamMention[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!.trim();
    const match = LEADING_WORKSTREAM_MENTION_RE.exec(line);
    if (!match) break;
    const rest = match[3] ?? '';
    const stageMatch = /·\s*阶段：([^·]+)/.exec(rest);
    mentions.push({
      title: match[1]!.trim(),
      id: match[2]!,
      ...(stageMatch?.[1]?.trim() ? { stage: stageMatch[1].trim() } : {}),
      raw: line
    });
    index += 1;
  }
  if (!mentions.length) return { mentions: [], body: text };
  while (index < lines.length && lines[index]!.trim() === '') index += 1;
  return { mentions, body: lines.slice(index).join('\n') };
}

export function hasComposerContext(drafts: readonly QuoteDraft[], mentions: readonly WorkstreamMention[]) {
  return drafts.some(item => item.excerpt.trim().length > 0 || draftHasAnnotationContent(item))
    || mentions.some(item => item.title.trim().length > 0);
}

const STORAGE_PREFIX = 'agentdock.composer-context.';

function sanitizeReference(raw: unknown): ComposerReference | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<ComposerReference>;
  if (
    typeof candidate.id !== 'string'
    || (candidate.kind !== 'file' && candidate.kind !== 'skill' && candidate.kind !== 'image')
    || typeof candidate.label !== 'string'
    || typeof candidate.value !== 'string'
  ) {
    return null;
  }
  return {
    id: candidate.id,
    kind: candidate.kind,
    label: candidate.label,
    value: candidate.value,
    ...(typeof candidate.url === 'string' ? { url: candidate.url } : {})
  };
}

function sanitizeAnchor(raw: unknown): QuoteAnchor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Partial<QuoteAnchor>;
  const anchor: QuoteAnchor = {};
  if (typeof candidate.turnId === 'string' && candidate.turnId.trim()) anchor.turnId = candidate.turnId.trim().slice(0, 256);
  if (typeof candidate.messageKey === 'string' && candidate.messageKey) anchor.messageKey = candidate.messageKey;
  if (typeof candidate.occurrence === 'number' && Number.isInteger(candidate.occurrence) && candidate.occurrence >= 0) {
    anchor.occurrence = candidate.occurrence;
  }
  if (typeof candidate.prefix === 'string' && candidate.prefix) anchor.prefix = candidate.prefix.slice(0, 64);
  if (typeof candidate.suffix === 'string' && candidate.suffix) anchor.suffix = candidate.suffix.slice(0, 64);
  if (candidate.kind === 'selection' || candidate.kind === 'block' || candidate.kind === 'full') {
    anchor.kind = candidate.kind;
  }
  return Object.keys(anchor).length > 0 ? anchor : undefined;
}

function sanitizeDraft(raw: unknown): QuoteDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<QuoteDraft>;
  if (typeof candidate.excerpt !== 'string' || !candidate.excerpt.trim()) return null;
  const refs = Array.isArray(candidate.references)
    ? candidate.references.map(sanitizeReference).filter((item): item is ComposerReference => item !== null)
    : [];
  const anchor = sanitizeAnchor(candidate.anchor);
  return {
    id: typeof candidate.id === 'string' && candidate.id ? candidate.id : createQuoteId(),
    excerpt: candidate.excerpt,
    reply: typeof candidate.reply === 'string' ? candidate.reply : '',
    ...(typeof candidate.label === 'string' && candidate.label ? { label: candidate.label } : {}),
    ...(refs.length > 0 ? { references: refs } : {}),
    ...(anchor ? { anchor } : {})
  };
}

export function loadComposerContext(sessionId: string): { drafts: QuoteDraft[]; mentions: WorkstreamMention[] } {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(`${STORAGE_PREFIX}${sessionId}`) : null;
    if (!raw) return { drafts: [], mentions: [] };
    const parsed = JSON.parse(raw) as { drafts?: unknown[]; mentions?: WorkstreamMention[] };
    return {
      drafts: Array.isArray(parsed.drafts)
        ? parsed.drafts.map(sanitizeDraft).filter((item): item is QuoteDraft => item !== null).slice(0, MAX_QUOTE_DRAFTS)
        : [],
      mentions: Array.isArray(parsed.mentions) ? parsed.mentions.filter(item => item && typeof item.title === 'string' && item.title.trim().length > 0).slice(0, 4) : []
    };
  } catch {
    return { drafts: [], mentions: [] };
  }
}

export function saveComposerContext(sessionId: string, drafts: readonly QuoteDraft[], mentions: readonly WorkstreamMention[]) {
  try {
    if (typeof localStorage === 'undefined') return;
    const key = `${STORAGE_PREFIX}${sessionId}`;
    if (!drafts.length && !mentions.length) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify({ drafts, mentions }));
  } catch {
    // 隐私模式 / 配额满：草稿只保留在内存里
  }
}
