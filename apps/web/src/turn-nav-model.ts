import {
  defaultOutputPluginRegistry,
  parseAssistantReplyOrigin,
  TASK_RECOVERY_ORIGIN,
  type Locale,
  type OutputPluginRegistry,
  type SessionTurnPreview,
  type SessionTurnsIndex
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

/** 视觉刻度自适应稀疏采样的默认最大视觉刻度数（总轮数 <= 30 时 1:1 展示；超过 30 时按视口高度自适应压缩且严格 <= 30 条）。 */
export const TARGET_MAX_COMPRESSED_TICKS = 30;

/** 极矮视口下保底展示的最小视觉刻度数，避免压缩后刻度过少失去位置感。 */
export const MIN_COMPRESSED_VISUAL_TICKS = 12;

/** 悬停预览浮窗内「同组快捷选轮」最多直接展示的邻域条数（围绕当前悬停轮居中截取，既不臃肿又远低于预览批量上限 16）。 */
export const MAX_POPOVER_BUCKET_ITEMS = 8;

export interface BucketTurnsWindow {
  items: TurnNavItem[];
  hiddenBefore: number;
  hiddenAfter: number;
}

export interface TurnNavTickBucket {
  /** 稳定标识：未压缩时为单轮 `turnId`，压缩时为 `bucket-${startIndex}-${endIndex}`。 */
  id: string;
  /** 1-based 闭区间起始轮次序号。 */
  startIndex: number;
  /** 1-based 闭区间结束轮次序号。 */
  endIndex: number;
  /** 本刻度合并覆盖的轮次数（未压缩时为 1）。 */
  count: number;
  /** 是否为多轮合并刻度（`count > 1`）。 */
  compressed: boolean;
  /** 当前活跃轮次是否落在本刻度区间内。 */
  containsActive: boolean;
  /** 是否包含首轮（#1）。 */
  containsFirst: boolean;
  /** 是否包含末轮（#N）。 */
  containsLast: boolean;
  /** 本区间内是否有正在进行的轮次。 */
  hasOngoing: boolean;
  /** 代表轮次（优先活跃轮，其次首/末轮，否则取区间首轮）：用于无指针映射时的默认点击落点与键盘导航。 */
  representative: TurnNavItem;
  /** 本刻度覆盖的全部轮次（保留全量索引，供连续指针映射与浮层精确点选区间内任意一轮）。 */
  turns: TurnNavItem[];
}

export interface CompressedTurnNavPlan {
  /** 平均每个视觉刻度覆盖的轮次步长（未压缩时为 1）。 */
  step: number;
  compressed: boolean;
  totalTurns: number;
  buckets: TurnNavTickBucket[];
  activeBucketIndex: number;
}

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
  /** 对应的用户锚点事件 sequence（来自全量 turns-index，用于跳窗与预拉定位）。 */
  startSequence?: number;
  /** 该轮摘要是否已就绪（本地已加载或已懒拉预览）；false 时 hover 触发按需预览拉取。 */
  previewLoaded?: boolean;
  /** 该轮摘要是否正在懒拉中。 */
  previewLoading?: boolean;
}

export interface TurnViewportRect {
  turnId: string;
  /** 元素顶部相对于滚动容器可视顶部的偏移（turnRect.top - containerRect.top）。 */
  top: number;
  /** 元素底部相对于滚动容器可视顶部的偏移（turnRect.bottom - containerRect.top）。 */
  bottom: number;
}

export interface TurnContentOffset {
  turnId: string;
  /** 元素顶部相对于滚动容器内容起点的固定坐标（px，不随 scrollTop 变化）。 */
  top: number;
  /** 元素底部相对于滚动容器内容起点的固定坐标（px）。 */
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
/** 判断用户事件 origin 是否属于导航条可见的有效用户/小猫对话轮次。 */
export function isNavigableTurnOrigin(origin: string | null | undefined): boolean {
  if (!origin) return true;
  return (
    origin !== EMOJI_TRIGGER_ORIGIN &&
    origin !== 'injected' &&
    origin !== TASK_RECOVERY_ORIGIN &&
    !isSystemRoundOrigin(origin)
  );
}

function resolveNavigableUserPrompt(
  event: TimelineEvent,
  locale: Locale,
  registry: OutputPluginRegistry
): { title: string; sourceBadge?: string } | null {
  const origin = typeof event.data.origin === 'string' ? event.data.origin : undefined;
  if (!isNavigableTurnOrigin(origin)) {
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

function formatAssistantPreviewText(
  rawText: string,
  streaming: boolean,
  locale: Locale,
  registry: OutputPluginRegistry
): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';
  const split = registry.splitStreamingOutput(trimmed, streaming);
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
  return cleanPreviewText(trimmed, 180);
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
  return formatAssistantPreviewText(latestAssistantText, !sections.at(-1)?.terminal, locale, registry);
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

/**
 * 基于缓存的内容坐标系偏移表（按 top 升序）用 O(log N) 二分查找当前活跃轮次，
 * 滚动期间零 DOM 查询、零 `getBoundingClientRect()` 强制回流。
 */
export function resolveActiveTurnIdFromOffsets(input: {
  offsets: readonly TurnContentOffset[];
  scrollTop: number;
  containerHeight: number;
  scrollBottomGap: number;
  referenceRatio?: number;
  nearBottomThreshold?: number;
}): string | undefined {
  const {
    offsets,
    scrollTop,
    containerHeight,
    scrollBottomGap,
    referenceRatio = 0.28,
    nearBottomThreshold = 36
  } = input;
  if (offsets.length === 0) return undefined;

  if (scrollBottomGap <= nearBottomThreshold) {
    const visibleBottomLimit = scrollTop + containerHeight - 8;
    for (let i = offsets.length - 1; i >= 0; i--) {
      const entry = offsets[i]!;
      if (entry.top < visibleBottomLimit && entry.bottom > scrollTop) {
        return entry.turnId;
      }
    }
  }

  const referenceContentY = scrollTop + Math.max(24, containerHeight * referenceRatio);
  let low = 0;
  let high = offsets.length - 1;
  let activeIndex = 0;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid]!.top <= referenceContentY) {
      activeIndex = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return offsets[activeIndex]!.turnId;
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

/** 将懒拉的单轮预览摘要转换为标准 `TurnNavItem`，与本地已加载轮保持 100% 一致的文案/徽标/文件展示。 */
export function buildTurnNavItemFromPreview(
  preview: SessionTurnPreview,
  index: number,
  options?: { locale?: Locale; registry?: OutputPluginRegistry }
): TurnNavItem {
  const locale = options?.locale ?? getCurrentLocale();
  const registry = options?.registry ?? defaultOutputPluginRegistry;
  const syntheticUserEvent: TimelineEvent = {
    id: preview.turnId,
    sequence: preview.startSequence,
    type: 'text',
    timestamp: preview.timestamp,
    data: {
      role: 'user',
      text: preview.userText,
      ...(preview.origin ? { origin: preview.origin } : {}),
      ...(preview.responderName ? { responderName: preview.responderName } : {})
    }
  };
  const resolvedPrompt = resolveNavigableUserPrompt(syntheticUserEvent, locale, registry);
  const userTitle = resolvedPrompt?.title || cleanPreviewText(preview.userText, 120) || bi(`第 ${index} 轮`, `Turn #${index}`, locale);
  const assistantPreview = formatAssistantPreviewText(
    preview.assistantText ?? '',
    preview.status === 'ongoing',
    locale,
    registry
  );
  const editedFiles: TurnNavFileSummary | null = preview.editedFiles.length > 0
    ? {
        firstFile: preview.editedFiles[0]!,
        extraCount: Math.max(0, preview.editedFiles.length - 1),
        allFiles: preview.editedFiles
      }
    : null;
  return {
    turnId: preview.turnId,
    index,
    userTitle,
    ...(resolvedPrompt?.sourceBadge ? { sourceBadge: resolvedPrompt.sourceBadge } : {}),
    assistantPreview,
    status: preview.status,
    editedFiles,
    timestamp: preview.timestamp,
    startSequence: preview.startSequence,
    previewLoaded: true,
    previewLoading: false
  };
}

/**
 * 合并服务端全量轻量 `turnsIndex` + 当前窗口已加载 `loadedTurns` + 懒拉预览缓存 `previewsByTurnId`：
 * - 已加载进前端窗口的轮次直接本地水合（零额外请求，流式更新实时同步）；
 * - 未加载的历史轮次先呈现轻量刻度占位，hover 时由预览缓存填充；
 * - 尾部刚发送但尚未刷进 `turnsIndex` 的乐观/实时新轮次自动补挂到末尾。
 */
export function buildFullTurnNavItems(input: {
  turnsIndex: SessionTurnsIndex;
  loadedTurns: readonly TimelineTurn[];
  previewsByTurnId?: ReadonlyMap<string, SessionTurnPreview>;
  loadingTurnIds?: ReadonlySet<string>;
  sessionBusy: boolean;
  locale?: Locale;
  registry?: OutputPluginRegistry;
}): TurnNavItem[] {
  const {
    turnsIndex,
    loadedTurns,
    previewsByTurnId,
    loadingTurnIds,
    sessionBusy,
    locale = getCurrentLocale(),
    registry = defaultOutputPluginRegistry
  } = input;

  const localItems = buildTurnNavItems(loadedTurns, { sessionBusy, locale, registry });
  const localByTurnId = new Map<string, TurnNavItem>();
  for (const item of localItems) {
    localByTurnId.set(item.turnId, item);
  }

  const result: TurnNavItem[] = [];
  const seenTurnIds = new Set<string>();
  let displayIndex = 0;

  for (const entry of turnsIndex.turns) {
    if (!isNavigableTurnOrigin(entry.origin)) continue;
    if (seenTurnIds.has(entry.turnId)) continue;
    seenTurnIds.add(entry.turnId);
    displayIndex += 1;

    const local = localByTurnId.get(entry.turnId);
    if (local) {
      result.push({
        ...local,
        index: displayIndex,
        startSequence: entry.startSequence,
        previewLoaded: true,
        previewLoading: false
      });
      continue;
    }

    const preview = previewsByTurnId?.get(entry.turnId);
    if (preview) {
      result.push(buildTurnNavItemFromPreview(preview, displayIndex, { locale, registry }));
      continue;
    }

    const assistantReplyMeta = parseAssistantReplyOrigin(entry.origin ?? undefined);
    let sourceBadge: string | undefined;
    if (assistantReplyMeta) {
      const responderName = entry.responderName?.trim() || assistantReplyMeta.responderName?.trim() || '';
      const suffix = assistantReplyMeta.kind === 'answer'
        ? bi('代答', ' Reply', locale)
        : bi('回复', ' Reply', locale);
      sourceBadge = responderName
        ? `${responderName}${suffix}`
        : bi(`小猫${suffix}`, `Kitten${suffix}`, locale);
    }

    result.push({
      turnId: entry.turnId,
      index: displayIndex,
      userTitle: bi(`第 ${displayIndex} 轮`, `Turn #${displayIndex}`, locale),
      ...(sourceBadge ? { sourceBadge } : {}),
      assistantPreview: '',
      status: 'completed',
      editedFiles: null,
      timestamp: entry.timestamp,
      startSequence: entry.startSequence,
      previewLoaded: false,
      previewLoading: Boolean(loadingTurnIds?.has(entry.turnId))
    });
  }

  // 补挂尾部尚未反映到 turnsIndex 的乐观/最新实时轮次，避免发新消息时刻度短暂缺失。
  for (const local of localItems) {
    if (seenTurnIds.has(local.turnId)) continue;
    seenTurnIds.add(local.turnId);
    displayIndex += 1;
    result.push({
      ...local,
      index: displayIndex,
      previewLoaded: true,
      previewLoading: false
    });
  }

  return result;
}

/**
 * 根据总轮次数与容器可用高度动态计算视觉刻度条数（严格上限 30 条）：
 * - 总轮数 <= 30 且视口高度充足时返回 `totalTurns`（1:1 精确刻度）；
 * - 总轮数超出 30 或视口较矮时按容器高度自适应压缩到 `12..30` 条，整条轨道一屏容纳、无需内部滚动。
 */
export function resolveAdaptiveVisualTickCount(
  totalTurns: number,
  options?: { containerHeight?: number; maxVisualTicks?: number; minVisualTicks?: number }
): number {
  const safeTotal = Math.max(0, Math.trunc(totalTurns));
  if (safeTotal === 0) return 0;
  const maxCap = Math.max(1, Math.trunc(options?.maxVisualTicks ?? TARGET_MAX_COMPRESSED_TICKS));
  const minCap = Math.max(1, Math.min(maxCap, Math.trunc(options?.minVisualTicks ?? MIN_COMPRESSED_VISUAL_TICKS)));

  let budget = maxCap;
  if (options?.containerHeight !== undefined && Number.isFinite(options.containerHeight) && options.containerHeight > 0) {
    // 预留顶部 #1 / 底部 #N 锚点与上下安全留白（约 84px），每条视觉刻度高 11px
    const fitted = Math.floor(Math.max(0, options.containerHeight - 84) / TICK_ROW_HEIGHT_PX);
    budget = Math.max(minCap, Math.min(maxCap, fitted));
  }
  return Math.min(safeTotal, budget);
}

/** 悬停预览浮窗内每行轮次快捷按钮的近似行高（px，24px 行高 + 2px 间距）。 */
export const POPOVER_BUCKET_ROW_HEIGHT_PX = 26;

/**
 * 根据浮窗快捷选单的滚动位置计算当前可视区（含上下 overscan）对应的轮次 ID 列表，
 * 并严格限制单次懒拉数量不超过 `maxBatch`（默认 16，与服务端批量预览上限一致）。
 * 支持超长对话（如 1000+ 轮、单桶 > 16 轮）在浮窗内平滑滚动时按可见区懒拉预览。
 */
export function resolveVisibleBucketTurnIds(input: {
  turns: readonly TurnNavItem[];
  scrollTop: number;
  viewportHeight: number;
  rowHeightPx?: number;
  overscan?: number;
  maxBatch?: number;
}): string[] {
  const {
    turns,
    scrollTop,
    viewportHeight,
    rowHeightPx = POPOVER_BUCKET_ROW_HEIGHT_PX,
    overscan = 2,
    maxBatch = 16
  } = input;
  if (turns.length === 0) return [];
  const safeMax = Math.max(1, Math.trunc(maxBatch));
  if (turns.length <= safeMax) {
    return turns.map(turn => turn.turnId);
  }
  const safeRow = Math.max(1, rowHeightPx);
  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  const safeViewport = Math.max(safeRow, Number.isFinite(viewportHeight) ? viewportHeight : safeRow * 6);
  const firstVisible = Math.floor(safeScrollTop / safeRow);
  const lastVisible = Math.ceil((safeScrollTop + safeViewport) / safeRow);
  const start = Math.max(0, firstVisible - Math.max(0, Math.trunc(overscan)));
  const end = Math.min(turns.length, Math.max(start + 1, lastVisible + Math.max(0, Math.trunc(overscan)) + 1));
  return turns.slice(start, Math.min(end, start + safeMax)).map(turn => turn.turnId);
}

/**
 * 围绕当前悬停轮次截取压缩桶内的紧凑邻域（最多 `maxItems` 条），
 * 防止 300~1000+ 轮超长对话压缩到 <= 30 条刻度后，单个桶内轮次过多撑爆预览浮窗或超过批量预览预算（16）。
 */
export function sliceBucketTurnsWindow(
  turns: readonly TurnNavItem[],
  focusedTurnId?: string,
  maxItems: number = MAX_POPOVER_BUCKET_ITEMS
): BucketTurnsWindow {
  const safeMax = Math.max(1, Math.trunc(maxItems));
  if (turns.length <= safeMax) {
    return {
      items: [...turns],
      hiddenBefore: 0,
      hiddenAfter: 0
    };
  }
  const focusIdx = focusedTurnId ? turns.findIndex(turn => turn.turnId === focusedTurnId) : -1;
  const center = focusIdx >= 0 ? focusIdx : 0;
  const halfBefore = Math.floor((safeMax - 1) / 2);
  let start = Math.max(0, center - halfBefore);
  let end = start + safeMax;
  if (end > turns.length) {
    end = turns.length;
    start = Math.max(0, end - safeMax);
  }
  return {
    items: turns.slice(start, end),
    hiddenBefore: start,
    hiddenAfter: Math.max(0, turns.length - end)
  };
}

/**
 * 将轨道上的连续指针纵坐标（clientY）精确映射到全量轮次数组中的 0-based 精确下标：
 * 顶缘 → 第 1 轮（0），底缘 → 末轮（totalTurns - 1），中间任意像素连续线性映射到精准轮次，
 * 保证压缩视觉刻度下依然能精准悬停与直跳任意中间轮（不会只能跳每组第 1 轮）。
 */
export function resolveTurnIndexFromTrackPointer(input: {
  clientY: number;
  trackTop: number;
  trackHeight: number;
  totalTurns: number;
}): number {
  const { clientY, trackTop, trackHeight, totalTurns } = input;
  if (totalTurns <= 1 || !Number.isFinite(trackHeight) || trackHeight <= 0) return 0;
  const clampedRatio = Math.max(0, Math.min(1, (clientY - trackTop) / trackHeight));
  return Math.round(clampedRatio * (totalTurns - 1));
}

/**
 * 在保留全量 `TurnNavItem[]` 索引的前提下，按自适应目标视觉刻度数均匀切分桶：
 * - 总轮数 <= 30 且视口容纳得下时 1:1 展示；超过 30 轮时随视口高度自适应压缩，视觉刻度严格 <= 30 条；
 * - 零遗漏、零重叠地覆盖全部 `1..totalTurns` 轮，首尾（#1 / #N）与当前激活轮始终精准保留并高亮；
 * - 每个视觉刻度关联对应区间 `turns`，既支持指针连续滑轨精准定位任意单轮，也支持浮层内邻域精确点选。
 */
export function buildCompressedTurnNavTicks(
  items: readonly TurnNavItem[],
  activeTurnId?: string,
  options?: { containerHeight?: number; maxVisualTicks?: number }
): CompressedTurnNavPlan {
  const totalTurns = items.length;
  if (totalTurns === 0) {
    return { step: 1, compressed: false, totalTurns: 0, buckets: [], activeBucketIndex: 0 };
  }

  const visualCount = resolveAdaptiveVisualTickCount(totalTurns, options);
  const compressed = visualCount < totalTurns;
  const buckets: TurnNavTickBucket[] = [];
  let activeBucketIndex = -1;

  for (let b = 0; b < visualCount; b++) {
    const start = Math.floor((b * totalTurns) / visualCount);
    const end = Math.max(start, Math.floor(((b + 1) * totalTurns) / visualCount) - 1);
    const slice = items.slice(start, end + 1);
    const first = slice[0]!;
    const last = slice[slice.length - 1]!;
    const activeItem = activeTurnId ? slice.find(item => item.turnId === activeTurnId) : undefined;
    const containsActive = Boolean(activeItem);
    const containsFirst = start === 0;
    const containsLast = end === totalTurns - 1;
    const hasOngoing = slice.some(item => item.status === 'ongoing');
    const representative = activeItem ?? (containsFirst ? first : containsLast ? last : first);
    const bucketCompressed = slice.length > 1;

    if (containsActive) {
      activeBucketIndex = buckets.length;
    }

    buckets.push({
      id: bucketCompressed ? `bucket-${first.index}-${last.index}` : first.turnId,
      startIndex: first.index,
      endIndex: last.index,
      count: slice.length,
      compressed: bucketCompressed,
      containsActive,
      containsFirst,
      containsLast,
      hasOngoing,
      representative,
      turns: slice
    });
  }

  if (activeBucketIndex < 0) {
    activeBucketIndex = buckets.length - 1;
  }

  const step = compressed ? Math.round((totalTurns / visualCount) * 10) / 10 : 1;
  return {
    step,
    compressed,
    totalTurns,
    buckets,
    activeBucketIndex
  };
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
