import {
  defaultOutputPluginRegistry,
  parseAssistantReplyOrigin,
  TASK_RECOVERY_ORIGIN,
  type Locale,
  type OutputPluginRegistry
} from '@agent-dock/agent-dock-shared';
import { isSystemRoundOrigin } from './companion/lifecycle-model';
import { parsePromptToDraft, workspaceBasename } from './composer-utils';
import { bi, getCurrentLocale } from './i18n';
import {
  parsePaperReadingMessageHeader,
  stripLegacyPaperCitationRule,
  stripPdfReferenceLines
} from './paper-reading/paper-utils';
import { describeQueuedTask, isInteractionOrigin } from './queued-task-display';
import {
  EMOJI_TRIGGER_ORIGIN,
  eventRenderSignature,
  groupRenderSignature,
  type TimelineEvent,
  type TimelineSection,
  type TimelineTurn
} from './timeline';
import { toolPresentation } from './tool-presentation';

/** 有效对话轮次至少达到该阈值才展示侧边快速导航条。 */
export const MIN_TURNS_FOR_NAV = 3;

/**
 * 对话区外层容器的最小宽度阈值（px）：
 * 正文区最大宽 760px（含左右各 24px padding），容器 >= 840px 时左右外侧各留 >= 40px 留白，
 * 左侧刻度条不会与消息气泡、代码块或边框发生视觉碰撞；分屏、抽屉与窄屏下自动隐藏。
 */
export const MIN_CONTAINER_WIDTH_FOR_NAV = 840;

/** 单个定高轨道默认最多展示的轮次刻度数。 */
export const MAX_VISIBLE_TICKS = 30;

export type TurnNavStatus = 'completed' | 'ongoing' | 'failed' | 'interrupted' | 'waiting';

export interface TurnNavFileSummary {
  /** 第一个写入/编辑的文件名（basename）。 */
  firstFile: string;
  /** 其余写入/编辑的文件数量（total - 1）。 */
  extraCount: number;
  /** 按首次触达顺序去重后的全部文件名（basename）。 */
  allFiles: string[];
}

export interface TurnNavItem {
  turnId: string;
  /** 1-based 有效对话轮次序号（#1, #2, ...）。 */
  index: number;
  /** 用户提问（或主会话下发指令）单行标题（已剥离附件引用标记、Markdown 记号与多余空白）。 */
  userTitle: string;
  /** 可选来源徽标：仅主会话小猫下发给侧边会话的指令/代答轮次填充（如「程板凳回复」「小猫代答」）。 */
  sourceBadge?: string;
  /** 助手回复开头纯文本摘要（已剥离输出插件 XML 与 Markdown 记号）；无回复正文时为空串。 */
  assistantPreview: string;
  /** 轮次执行状态，用于无回复时的状态文案与进行中指示。 */
  status: TurnNavStatus;
  /** 本轮助手通过工具写入/编辑的文件摘要；未写改文件时为 null。 */
  editedFiles: TurnNavFileSummary | null;
  /** 轮次时间戳（优先发送时间，兜底事件时间或完成时间）。 */
  timestamp?: string;
}

export interface TurnViewportRect {
  turnId: string;
  /** 元素顶部相对于滚动容器可视顶部的偏移（turnRect.top - containerRect.top）。 */
  top: number;
  /** 元素底部相对于滚动容器可视顶部的偏移（turnRect.bottom - containerRect.top）。 */
  bottom: number;
}

const IMAGE_UPLOAD_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);
const PATCH_TEXT_KEYS = ['patch', 'diff', 'unified_diff', 'unifiedDiff', 'input'] as const;
const DELETE_TOOL_NAMES = new Set(['delete_file', 'delete', 'remove_file', 'rm_file']);

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stripImageReferenceLines(text: string): { text: string; firstImageName?: string } {
  let firstImageName: string | undefined;
  const kept = text
    .split('\n')
    .filter(line => {
      const match = line.match(/^(?:\/file|\[文件\]|\[图片\])\s+(.+)$/);
      if (!match) return true;
      const path = match[1]!.trim();
      const ext = path.split('.').pop()?.toLowerCase();
      if (!ext || !IMAGE_UPLOAD_EXTENSIONS.has(`.${ext}`)) return true;
      if (!path.includes('.agentdock/uploads')) return true;
      if (!firstImageName) {
        const base = workspaceBasename(path);
        if (base && base !== '.' && base !== '..') firstImageName = base;
      }
      return false;
    })
    .join('\n');
  return firstImageName ? { text: kept, firstImageName } : { text: kept };
}

/** 去除 Markdown 常见装饰记号并压缩为紧凑单行纯文本。 */
export function cleanPreviewText(raw: string, maxChars = 160): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, code: string) => ` ${code.trim().slice(0, 80)} `)
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s*(?:>+|\d+[.)]|[-*+])\s+/gm, '')
    .replace(/[#*`~]+/g, '')
    .replace(/(?<!\w)_+|_+(?!\w)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * 剥离用户提问中的前导引用块（`> ...`），优先提取用户本轮真正输入的问题正文；
 * 若整条消息只有引用块，则回退展示引用块内容。
 */
function splitLeadingBlockquote(text: string): { body: string; quote: string } {
  const lines = text.split('\n');
  const quoteLines: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.trim() === '') {
      if (quoteLines.length > 0) {
        index++;
        break;
      }
      index++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      quoteLines.push(line.replace(/^\s*> ?/, ''));
      index++;
      continue;
    }
    break;
  }
  if (!quoteLines.length) return { body: text.trim(), quote: '' };
  return {
    body: lines.slice(index).join('\n').trim(),
    quote: quoteLines.join(' ').trim()
  };
}

/**
 * 判断用户角色文本事件是否为「有效对话驱动轮次（人类提问或主会话小猫给侧边会话下发的指令/代答）」，
 * 并提取导航标题与可选来源徽标。
 *
 * 明确过滤以下无对话指令的系统/静默轮次：
 * - 飞书表情触发（`EMOJI_TRIGGER_ORIGIN`）
 * - daemon 督办注入（`injected`）
 * - 整理与交接系统轮次（`maintenance` / `handoff` 等 `isSystemRoundOrigin`）
 * - 断点续跑轮次（`TASK_RECOVERY_ORIGIN`）
 */
function resolveNavigableUserPrompt(
  event: TimelineEvent,
  locale: Locale,
  registry: OutputPluginRegistry
): { title: string; sourceBadge?: string } | null {
  const origin = typeof event.data.origin === 'string' ? event.data.origin : undefined;
  if (
    origin === EMOJI_TRIGGER_ORIGIN ||
    origin === 'injected' ||
    origin === TASK_RECOVERY_ORIGIN ||
    isSystemRoundOrigin(origin)
  ) {
    return null;
  }

  const rawText = typeof event.data.text === 'string' ? event.data.text : '';

  if (isInteractionOrigin(origin, registry)) {
    const parsed = registry.parseInteractionEvent(origin, rawText);
    const payloadRecord = parsed ? recordOf(parsed.payload) : undefined;
    const isAssistantSource = payloadRecord?.source === 'assistant';
    const responderName = typeof payloadRecord?.responderName === 'string'
      ? payloadRecord.responderName.trim()
      : '';
    const display = describeQueuedTask({ prompt: rawText, origin }, locale, registry);
    const title =
      cleanPreviewText(display.summary || display.fullText, 120) ||
      bi('交互卡片回复', 'Card Response', locale);
    const sourceBadge = isAssistantSource
      ? responderName
        ? bi(`${responderName}代答`, `${responderName} Reply`, locale)
        : bi('小猫代答', 'Kitten Reply', locale)
      : undefined;
    return { title, ...(sourceBadge ? { sourceBadge } : {}) };
  }

  // 主会话小猫给侧边会话下发的指令/回复/代答：保留进入导航，并附带轻量来源徽标
  const assistantReplyMeta = parseAssistantReplyOrigin(origin);
  let sourceBadge: string | undefined;
  if (assistantReplyMeta) {
    const explicitResponder = typeof event.data.responderName === 'string'
      ? event.data.responderName.trim()
      : '';
    const responderName = explicitResponder || assistantReplyMeta.responderName?.trim() || '';
    const suffix = assistantReplyMeta.kind === 'answer'
      ? bi('代答', ' Reply', locale)
      : bi('回复', ' Reply', locale);
    sourceBadge = responderName
      ? `${responderName}${suffix}`
      : bi(`小猫${suffix}`, `Kitten${suffix}`, locale);
  }

  const strippedImages = stripImageReferenceLines(rawText);
  const withoutMediaLines = stripPdfReferenceLines(strippedImages.text);
  const readingRef = parsePaperReadingMessageHeader(withoutMediaLines);
  const afterPaperHeader = readingRef ? readingRef.body : withoutMediaLines;
  const strippedRule = stripLegacyPaperCitationRule(afterPaperHeader);
  const draft = parsePromptToDraft(strippedRule.text);
  const { body, quote } = splitLeadingBlockquote(draft.text);

  const primaryTitle = cleanPreviewText(body, 120);
  if (primaryTitle) return { title: primaryTitle, ...(sourceBadge ? { sourceBadge } : {}) };

  const quoteTitle = cleanPreviewText(quote, 120);
  if (quoteTitle) return { title: quoteTitle, ...(sourceBadge ? { sourceBadge } : {}) };

  if (draft.references.length > 0) {
    const firstRef = draft.references[0]!;
    const refTitle = cleanPreviewText(firstRef.label || workspaceBasename(firstRef.value), 120);
    if (refTitle) return { title: refTitle, ...(sourceBadge ? { sourceBadge } : {}) };
  }

  if (readingRef?.title) {
    const paperTitle = cleanPreviewText(readingRef.title, 120);
    if (paperTitle) return { title: paperTitle, ...(sourceBadge ? { sourceBadge } : {}) };
  }

  if (strippedImages.firstImageName) {
    const imageTitle = cleanPreviewText(
      `${bi('[图片]', '[Image]', locale)} ${strippedImages.firstImageName}`,
      120
    );
    if (imageTitle) return { title: imageTitle, ...(sourceBadge ? { sourceBadge } : {}) };
  }

  const rawFallback = cleanPreviewText(rawText, 120);
  return rawFallback ? { title: rawFallback, ...(sourceBadge ? { sourceBadge } : {}) } : null;
}

/** 从 patch / unified diff 文本中提取所有新增或修改的目标文件路径（排除纯删除）。 */
function extractEditedPathsFromPatchText(patchText: string): string[] {
  const paths: string[] = [];
  for (const line of patchText.split('\n')) {
    const applyPatchMatch = line.match(/^\*\*\*\s+(Update|Add)\s+File:\s*(.+)$/);
    if (applyPatchMatch) {
      const target = applyPatchMatch[2]!.trim();
      if (target) paths.push(target);
      continue;
    }
    const moveToMatch = line.match(/^\*\*\*\s+Move to:\s*(.+)$/);
    if (moveToMatch) {
      const target = moveToMatch[1]!.trim();
      if (target) paths.push(target);
      continue;
    }
    const unifiedMatch = line.match(/^\+\+\+\s+(?:b\/)?(.+)$/);
    if (unifiedMatch) {
      const target = unifiedMatch[1]!.trim().split('\t')[0]!.trim();
      if (target && target !== '/dev/null') paths.push(target);
    }
  }
  return paths;
}

function isDeleteToolCall(data: TimelineEvent['data']): boolean {
  const acpKind = typeof data.kind === 'string' ? data.kind.trim().toLowerCase() : '';
  if (acpKind === 'delete') return true;
  const rawName = typeof data.name === 'string' ? data.name.trim() : '';
  if (/^Delete\s+/i.test(rawName)) return true;
  const stripped = rawName
    .replace(/^Run\s+/i, '')
    .replace(/^default_api:/i, '')
    .trim()
    .toLowerCase();
  return DELETE_TOOL_NAMES.has(stripped);
}

/** 判断候选字符串是否像合法文件路径（过滤整行 shell 命令如 `patch -p1 < foo.patch`）。 */
function looksLikeFilePath(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (/[|;&<>`\n]/.test(trimmed)) return false;
  if (/^(?:apply_patch|patch)\b/i.test(trimmed)) return false;
  const base = workspaceBasename(trimmed);
  if (!base || base === '.' || base === '..') return false;
  return trimmed.includes('/') || trimmed.includes('\\') || /^[A-Za-z0-9._-]+$/.test(base);
}

/**
 * 从单次 `tool_call` 事件中提取助手写入/编辑的文件路径（仅包含 write / edit / patch / move，
 * 排除 read / search / list 以及纯 delete 操作）。
 */
export function extractEditedFilesFromToolCall(event: TimelineEvent): string[] {
  if (event.type !== 'tool_call') return [];
  if (event.data.status === 'error' || event.data.status === 'failed') return [];
  if (isDeleteToolCall(event.data)) return [];

  const presentation = toolPresentation(event.data);
  if (presentation.kind !== 'edit') return [];

  const collected: string[] = [];
  const inputRecord = recordOf(event.data.input);

  // 1. 扫描结构化 patch / diff 字段或字符串型 patch 输入（覆盖一次 apply_patch 修改多个文件的场景）
  if (typeof event.data.input === 'string') {
    collected.push(...extractEditedPathsFromPatchText(event.data.input));
  } else if (inputRecord) {
    for (const key of PATCH_TEXT_KEYS) {
      const val = inputRecord[key];
      if (typeof val === 'string' && (val.includes('*** ') || val.includes('+++ '))) {
        collected.push(...extractEditedPathsFromPatchText(val));
      }
    }
    for (const cmdKey of ['command', 'cmd', 'CommandLine'] as const) {
      const cmdVal = inputRecord[cmdKey];
      if (typeof cmdVal === 'string' && (cmdVal.includes('*** ') || cmdVal.includes('+++ '))) {
        collected.push(...extractEditedPathsFromPatchText(cmdVal));
      }
    }
  }

  // 2. ACP 工具调用可能附带结构化 locations: [{ path }]
  if (collected.length === 0 && Array.isArray(event.data.locations)) {
    for (const loc of event.data.locations) {
      const path = recordOf(loc)?.path;
      if (typeof path === 'string' && looksLikeFilePath(path)) {
        collected.push(path.trim());
      }
    }
  }

  // 3. 回退到 toolPresentation 归一化的 detail（处理 `src → dst` 移动格式）
  if (collected.length === 0 && presentation.detail) {
    const detail = presentation.detail.includes('→')
      ? presentation.detail.split('→').at(-1)!.trim()
      : presentation.detail.trim();
    if (looksLikeFilePath(detail)) {
      collected.push(detail);
    }
  }

  const basenames: string[] = [];
  for (const rawPath of collected) {
    const clean = rawPath.replace(/^['"`]+|['"`]+$/g, '').trim();
    if (!clean) continue;
    const base = workspaceBasename(clean);
    if (base && base !== '.' && base !== '..') {
      basenames.push(base);
    }
  }
  return basenames;
}

function summarizeEditedFiles(sections: readonly TimelineSection[]): TurnNavFileSummary | null {
  const seen = new Set<string>();
  const ordered: string[] = [];

  const pushEvent = (event: TimelineEvent) => {
    for (const name of extractEditedFilesFromToolCall(event)) {
      if (!seen.has(name)) {
        seen.add(name);
        ordered.push(name);
      }
    }
  };

  for (const section of sections) {
    if (section.kind === 'activity') {
      for (const group of section.groups) {
        for (const event of group.events) pushEvent(event);
      }
    } else if (section.event.type === 'tool_call') {
      pushEvent(section.event);
    }
  }

  if (ordered.length === 0) return null;
  return {
    firstFile: ordered[0]!,
    extraCount: ordered.length - 1,
    allFiles: ordered
  };
}

function extractAssistantPreview(
  sections: readonly TimelineSection[],
  locale: Locale,
  registry: OutputPluginRegistry
): string {
  let latestAssistantText = '';
  for (const section of sections) {
    if (section.kind !== 'event') continue;
    const { event } = section;
    if (event.type === 'text' && event.data.role !== 'user') {
      const text = typeof event.data.text === 'string' ? event.data.text.trim() : '';
      if (text) latestAssistantText = text;
    }
  }
  if (!latestAssistantText) return '';

  const split = registry.splitStreamingOutput(latestAssistantText, !sections.at(-1)?.terminal);
  if (split.kind === 'complete') {
    const prose = cleanPreviewText(split.proseText ?? '', 180);
    if (prose) return prose;
    const plugin = registry.get(split.pluginId);
    const title = plugin?.getTitle?.(split.spec) || plugin?.name || bi('交互卡片', 'Interactive Card', locale);
    return cleanPreviewText(title, 180);
  }
  if (split.kind === 'pending') {
    return cleanPreviewText(split.proseText ?? '', 180);
  }
  return cleanPreviewText(latestAssistantText, 180);
}

function resolveTurnStatus(
  turn: TimelineTurn,
  sessionBusy: boolean,
  hasAssistantPreview: boolean
): TurnNavStatus {
  let hasErrorEvent = false;
  let lastTaskStatus = turn.taskStatus ?? '';
  for (const section of turn.sections) {
    if (section.kind === 'activity' && section.taskStatus) {
      lastTaskStatus = section.taskStatus;
    } else if (section.kind === 'event') {
      if (section.taskStatus && !lastTaskStatus) {
        lastTaskStatus = section.taskStatus;
      }
      if (section.event.type === 'error') {
        hasErrorEvent = true;
      }
    }
  }

  if (lastTaskStatus === 'interrupted' || lastTaskStatus === 'cancelled') {
    return 'interrupted';
  }
  if (lastTaskStatus === 'failed' || (hasErrorEvent && !hasAssistantPreview)) {
    return 'failed';
  }
  if (!turn.terminal && (sessionBusy || lastTaskStatus === 'running')) {
    return 'ongoing';
  }
  if (!turn.terminal && !hasAssistantPreview) {
    return 'waiting';
  }
  return 'completed';
}

interface TurnBaseExtract {
  turnId: string;
  userTitle: string;
  sourceBadge?: string;
  assistantPreview: string;
  editedFiles: TurnNavFileSummary | null;
  timestamp?: string;
}

interface CachedTurnExtractEntry {
  signature: string;
  value: TurnBaseExtract | null;
}

const MAX_CACHED_TURNS_PER_LOCALE = 600;
const terminalTurnExtractCache = new WeakMap<
  OutputPluginRegistry,
  Map<string, Map<string, CachedTurnExtractEntry>>
>();

function hashStringFNV1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * 为已进入终态的轮次计算轻量内容签名：
 * 覆盖轮次元数据与各段事件/活动组签名（含文本内容哈希），
 * 既能让流式更新新建的 `TimelineTurn` 对象命中缓存，又能在历史事件修正时自动失效。
 */
function computeTerminalTurnSignature(turn: TimelineTurn): string {
  const parts: string[] = [
    turn.turnId,
    turn.sentAt ?? '',
    turn.completedAt ?? '',
    turn.taskStatus ?? '',
    String(turn.sections.length)
  ];
  for (const section of turn.sections) {
    if (section.kind === 'activity') {
      parts.push(`a:${section.id}:${section.taskStatus}:${section.groups.map(groupRenderSignature).join(';')}`);
    } else {
      const ev = section.event;
      const text = typeof ev.data.text === 'string' ? hashStringFNV1a(ev.data.text) : '';
      const origin = typeof ev.data.origin === 'string' ? ev.data.origin : '';
      const responder = typeof ev.data.responderName === 'string' ? ev.data.responderName : '';
      parts.push(
        `e:${ev.id}:${ev.type}:${ev.timestamp ?? ''}:${eventRenderSignature(ev)}:${origin}:${responder}:${text}`
      );
    }
  }
  return parts.join('|');
}

function getTurnCache(
  registry: OutputPluginRegistry,
  locale: Locale
): Map<string, CachedTurnExtractEntry> {
  let byLocale = terminalTurnExtractCache.get(registry);
  if (!byLocale) {
    byLocale = new Map();
    terminalTurnExtractCache.set(registry, byLocale);
  }
  let cache = byLocale.get(locale);
  if (!cache) {
    cache = new Map();
    byLocale.set(locale, cache);
  }
  return cache;
}

function setCachedTurnExtract(
  cache: Map<string, CachedTurnExtractEntry>,
  turnId: string,
  entry: CachedTurnExtractEntry
): void {
  if (cache.has(turnId)) {
    cache.delete(turnId);
  } else if (cache.size >= MAX_CACHED_TURNS_PER_LOCALE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(turnId, entry);
}

function extractTurnBase(
  turn: TimelineTurn,
  locale: Locale,
  registry: OutputPluginRegistry
): TurnBaseExtract | null {
  const cache = turn.terminal ? getTurnCache(registry, locale) : undefined;
  const signature = cache ? computeTerminalTurnSignature(turn) : undefined;
  if (cache && signature !== undefined) {
    const cached = cache.get(turn.turnId);
    if (cached && cached.signature === signature) {
      return cached.value;
    }
  }

  let userEvent: TimelineEvent | undefined;
  for (const section of turn.sections) {
    if (section.kind === 'event' && section.event.type === 'text' && section.event.data.role === 'user') {
      userEvent = section.event;
      break;
    }
  }

  if (!userEvent) {
    if (cache && signature !== undefined) {
      setCachedTurnExtract(cache, turn.turnId, { signature, value: null });
    }
    return null;
  }

  const resolvedPrompt = resolveNavigableUserPrompt(userEvent, locale, registry);
  if (!resolvedPrompt) {
    if (cache && signature !== undefined) {
      setCachedTurnExtract(cache, turn.turnId, { signature, value: null });
    }
    return null;
  }

  const assistantPreview = extractAssistantPreview(turn.sections, locale, registry);
  const editedFiles = summarizeEditedFiles(turn.sections);
  const timestamp = turn.sentAt ?? userEvent.timestamp ?? turn.completedAt;

  const extracted: TurnBaseExtract = {
    turnId: turn.turnId,
    userTitle: resolvedPrompt.title,
    ...(resolvedPrompt.sourceBadge ? { sourceBadge: resolvedPrompt.sourceBadge } : {}),
    assistantPreview,
    editedFiles,
    ...(timestamp ? { timestamp } : {})
  };
  if (cache && signature !== undefined) {
    setCachedTurnExtract(cache, turn.turnId, { signature, value: extracted });
  }
  return extracted;
}

/**
 * 从时间线轮次列表中构建可导航的有效对话条目列表。
 * 已进入终态（`turn.terminal === true`）的历史轮次按「插件注册表 + 语言 + 内容签名」缓存复用，
 * 即使流式更新重新分组生成新 `TimelineTurn` 对象，历史轮次仍可命中缓存；
 * 仅当历史事件内容变化、切换语言或切换插件注册表时重新提取。
 */
export function buildTurnNavItems(
  turns: readonly TimelineTurn[],
  options: {
    sessionBusy?: boolean;
    locale?: Locale;
    registry?: OutputPluginRegistry;
  } = {}
): TurnNavItem[] {
  const locale = options.locale ?? getCurrentLocale();
  const registry = options.registry ?? defaultOutputPluginRegistry;
  const sessionBusy = Boolean(options.sessionBusy);
  const items: TurnNavItem[] = [];

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    const base = extractTurnBase(turn, locale, registry);
    if (!base) continue;

    const status = resolveTurnStatus(turn, sessionBusy, Boolean(base.assistantPreview));
    items.push({
      ...base,
      index: items.length + 1,
      status
    });
  }

  return items;
}

/**
 * 正文区轮次跳转的滚动方式决策（「近距平滑、远距瞬达」）：
 * - 距离在约 1.15 屏以内（且未开启系统减少动态效果）时使用 `smooth`，保留相邻上下文的连续感；
 * - 跨多轮远距离跳转时直接使用 `auto` 瞬达，避免长距离高速滚屏眩晕与连续点击切换时的动画打架。
 */
export function resolveTurnJumpScrollPlan(input: {
  currentScrollTop: number;
  targetScrollTop: number;
  containerHeight: number;
  reducedMotion?: boolean;
}): { behavior: 'auto' | 'smooth'; distance: number } {
  const { currentScrollTop, targetScrollTop, containerHeight, reducedMotion = false } = input;
  const distance = Math.abs(targetScrollTop - currentScrollTop);
  const smoothMaxDistance = Math.max(420, containerHeight * 1.15);
  if (reducedMotion || distance < 4 || distance > smoothMaxDistance) {
    return { behavior: 'auto', distance };
  }
  return { behavior: 'smooth', distance };
}

/**
 * 根据各轮次在滚动容器可视区内的几何位置判定当前活跃轮次：
 * - 当滚动到底部附近（`scrollBottomGap <= nearBottomThreshold`）且最后一轮已在视口中可见时，
 *   优先高亮最后一轮（解决最后一轮较短、其 top 永远达不到视口上 28% 参考线的问题）；
 * - 否则取最后一个 `top <= referenceY` 的轮次；若所有轮次都在参考线下方（如顶部有高块 SystemPrompt），取第一轮。
 */
export function resolveActiveTurnIdFromViewport(input: {
  rects: readonly TurnViewportRect[];
  containerHeight: number;
  scrollBottomGap: number;
  referenceRatio?: number;
  nearBottomThreshold?: number;
}): string | undefined {
  const {
    rects,
    containerHeight,
    scrollBottomGap,
    referenceRatio = 0.28,
    nearBottomThreshold = 36
  } = input;
  if (rects.length === 0) return undefined;

  if (scrollBottomGap <= nearBottomThreshold) {
    for (let i = rects.length - 1; i >= 0; i--) {
      const rect = rects[i]!;
      if (rect.top < containerHeight - 8 && rect.bottom > 0) {
        return rect.turnId;
      }
    }
  }

  const referenceY = Math.max(24, containerHeight * referenceRatio);
  let active = rects[0]!.turnId;
  for (const rect of rects) {
    if (rect.top <= referenceY) {
      active = rect.turnId;
    } else {
      break;
    }
  }
  return active;
}

/** 单条刻度的固定行高（px），与 TurnNavRail 按钮 `h-[11px]` 保持一致。 */
export const TICK_ROW_HEIGHT_PX = 11;

/** 根据容器可用高度动态计算定高轨道可容纳的最大刻度行数（上限为 MAX_VISIBLE_TICKS = 30）。 */
export function resolveMaxVisibleTicksForHeight(
  containerHeight: number,
  maxCap: number = MAX_VISIBLE_TICKS
): number {
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) return maxCap;
  // 上下留出安全余量与 5 段式首尾 #1/#n + ^/v 滚动小条空间（约 116px），每条刻度占 11px
  const available = Math.max(0, containerHeight - 116);
  const fitted = Math.floor(available / TICK_ROW_HEIGHT_PX);
  return Math.max(5, Math.min(maxCap, fitted));
}

/** 计算将指定轮次刻度精确居中到定高轨道视野正中所需的 `scrollTop`（px）。 */
export function computeCenteredTrackScrollTop(input: {
  activeIndex: number;
  totalCount: number;
  viewportHeightPx: number;
  tickHeightPx?: number;
}): number {
  const {
    activeIndex,
    totalCount,
    viewportHeightPx,
    tickHeightPx = TICK_ROW_HEIGHT_PX
  } = input;
  if (totalCount <= 0 || viewportHeightPx <= 0 || tickHeightPx <= 0) return 0;
  const clampedIndex = Math.max(0, Math.min(activeIndex, totalCount - 1));
  const totalHeight = totalCount * tickHeightPx;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeightPx);
  if (maxScrollTop === 0) return 0;
  const activeCenterY = clampedIndex * tickHeightPx + tickHeightPx / 2;
  const desired = activeCenterY - viewportHeightPx / 2;
  return Math.round(Math.max(0, Math.min(desired, maxScrollTop)));
}

/** 将预览卡片的目标 top 钳制在容器上下安全边界之内，避免靠近顶栏或输入框时被裁切。 */
export function clampPopoverTop(input: {
  anchorCenterY: number;
  popoverHeight: number;
  containerHeight: number;
  margin?: number;
}): number {
  const { anchorCenterY, popoverHeight, containerHeight, margin = 12 } = input;
  const desiredTop = anchorCenterY - popoverHeight / 2;
  const maxTop = Math.max(margin, containerHeight - popoverHeight - margin);
  return Math.round(Math.max(margin, Math.min(desiredTop, maxTop)));
}
