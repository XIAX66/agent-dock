import { formatQuoteBlock, normalizeQuotedText } from './selection-quote';

/** 多段引用构造器里的一条引用（累加不覆盖，每段可带一句行内批注）。 */
export interface QuoteDraft {
  id: string;
  excerpt: string;
  reply: string;
  /** 来源小标，如「列表 2」「代码块」「划词」。 */
  label?: string;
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

/** 追加一段引用；同文去重时返回已有条目 ID 供界面闪烁提示。 */
export function appendQuoteDraft(
  drafts: readonly QuoteDraft[],
  rawExcerpt: string,
  label?: string
): { drafts: QuoteDraft[]; addedId?: string; duplicateId?: string } {
  const excerpt = normalizeQuotedText(rawExcerpt);
  if (!excerpt) return { drafts: [...drafts] };
  const duplicate = drafts.find(item => item.excerpt === excerpt);
  if (duplicate) return { drafts: [...drafts], duplicateId: duplicate.id };
  const next: QuoteDraft = { id: createQuoteId(), excerpt, reply: '', ...(label ? { label } : {}) };
  return { drafts: [...drafts, next].slice(-MAX_QUOTE_DRAFTS), addedId: next.id };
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
    const reply = draft.reply.trim();
    blocks.push(reply ? `${quote}\n${reply}` : quote);
  }
  const trimmedBody = body.trim();
  const hasReplies = drafts.some(draft => draft.reply.trim());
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
  return drafts.length > 0 || mentions.length > 0;
}

const STORAGE_PREFIX = 'agentdock.composer-context.';

export function loadComposerContext(sessionId: string): { drafts: QuoteDraft[]; mentions: WorkstreamMention[] } {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(`${STORAGE_PREFIX}${sessionId}`) : null;
    if (!raw) return { drafts: [], mentions: [] };
    const parsed = JSON.parse(raw) as { drafts?: QuoteDraft[]; mentions?: WorkstreamMention[] };
    return {
      drafts: Array.isArray(parsed.drafts) ? parsed.drafts.filter(item => item && typeof item.excerpt === 'string').slice(0, MAX_QUOTE_DRAFTS) : [],
      mentions: Array.isArray(parsed.mentions) ? parsed.mentions.filter(item => item && typeof item.title === 'string').slice(0, 4) : []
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
