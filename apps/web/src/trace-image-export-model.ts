import {
  defaultOutputPluginRegistry,
  isAssistantReplyOrigin,
  parseAssistantReplyOrigin,
  type Locale
} from '@agent-dock/agent-dock-shared';
import { bi, getCurrentLocale } from './i18n';
import { formatSendTime } from './send-time';
import {
  buildActivitySteps,
  EMOJI_TRIGGER_ORIGIN,
  groupRenderSignature,
  sanitizeTerminalPreviewText,
  thinkingTitle,
  type TimelineActivityGroup,
  type TimelineEvent,
  type TimelineSection,
  type TimelineTurn
} from './timeline';
import { stripMarkdownForSearch } from './timeline-search';
import { toolDetailView, type ToolDetailView } from './tool-detail';
import { elapsedMilliseconds, summarizeTools, toolActionLabel, toolPresentation, type ToolKind } from './tool-presentation';
import {
  createClientTraceRedactor,
  TRACE_IMAGE_REDACTION_RULE_IDS,
  type TraceImageRedactionRuleId
} from './trace-export-model';
import { clampShareImageWidth, SHARE_IMAGE_DEFAULT_WIDTH } from './share-image-width';

export type TraceImageScope = 'with_prompt' | 'reply_only' | 'multiple';
export type TraceDetailLevel = 'messages_only' | 'compact' | 'expanded';
export type TraceShareCardTheme = 'light' | 'dark';

export type SelectableTraceItemKind =
  | 'user'
  | 'assistant'
  | 'assistant_reply'
  | 'activity'
  | 'warning'
  | 'error'
  | 'tool'
  | 'terminal';

export interface SelectableTraceItem {
  id: string;
  turnId: string;
  turnIndex: number;
  kind: SelectableTraceItemKind;
  isMessage: boolean;
  label: string;
  preview: string;
  /** 预先规整好的小写搜索语料（覆盖正文、摘要、角色/工具标签、命令与路径），避免按键逐项重解析。 */
  searchText: string;
  timestamp?: string;
  section: TimelineSection;
  taskId?: string;
  sentPrompt?: string;
}

export type MarkdownBlockType =
  | 'heading'
  | 'paragraph'
  | 'code'
  | 'table'
  | 'math'
  | 'blockquote'
  | 'hr';

export interface MarkdownListItemUnit {
  itemIndex: number;
  markdown: string;
  taskChecked?: boolean;
}

export type MarkdownBlockUnit =
  | {
      kind: 'block';
      blockIndex: number;
      blockType: MarkdownBlockType;
      markdown: string;
    }
  | {
      kind: 'list';
      blockIndex: number;
      ordered: boolean;
      start: number;
      items: MarkdownListItemUnit[];
    };

export interface ShareCardToolRow {
  id: string;
  kind: ToolKind;
  label: string;
  detail?: string;
  elapsed?: string;
  failed: boolean;
  expandedLines?: string[];
  omittedLineCount?: number;
}

export interface ShareCardActivityStep {
  id: string;
  kind: 'thinking' | 'tools' | 'terminal' | 'text';
  title: string;
  subtitle?: string;
  meta?: string;
  toolKind?: ToolKind;
  failed?: boolean;
  tools?: ShareCardToolRow[];
  bodyMarkdown?: string;
  codeLines?: string[];
  omittedLineCount?: number;
}

export interface ShareCardActivitySummary {
  stepCount: number;
  elapsed?: string;
  status: 'done' | 'failed' | 'interrupted' | 'incomplete';
  steps: ShareCardActivityStep[];
}

export interface TraceShareCardEntry {
  id: string;
  turnId: string;
  kind: SelectableTraceItemKind;
  role: 'user' | 'assistant' | 'system' | 'activity';
  speakerLabel: string;
  anonymizedSpeakerLabel: string;
  timestamp?: string;
  markdown?: string;
  blocks?: MarkdownBlockUnit[];
  activity?: ShareCardActivitySummary;
  warningKind?: string;
}

const IMAGE_UPLOAD_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);

function stripUploadImageReferenceLines(text: string): string {
  return text
    .split('\n')
    .filter(line => {
      const match = line.match(/^(?:\/file|\[文件\]|\[图片\])\s+(.+)$/);
      if (!match) return true;
      const path = match[1]!.trim();
      const ext = path.split('.').pop()?.toLowerCase();
      if (!ext || !IMAGE_UPLOAD_EXTENSIONS.has(`.${ext}`)) return true;
      return !path.includes('.agentdock/uploads');
    })
    .join('\n');
}

function compactPreview(text: string, maxLen = 84): string {
  const single = text
    .replace(/```[\s\S]*?```/g, '[code]')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*`~_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!single) return '';
  return single.length <= maxLen ? single : `${single.slice(0, maxLen - 1).trimEnd()}…`;
}

/** 稳定选择键：在时间线多选和弹窗多选列表之间保持 100% 一致。 */
export function sectionSelectionId(section: TimelineSection): string {
  if (section.kind === 'activity') return `activity:${section.id}`;
  return `event:${section.event.id}`;
}

/** 将包含输出插件 XML（如 AskUserQuestion / ConfirmAction）的助手文本清洗为适合图片呈现的 Markdown。 */
export function sanitizeAssistantOutputForImage(text: string, locale: Locale = getCurrentLocale()): string {
  if (!text) return '';
  const split = defaultOutputPluginRegistry.splitStreamingOutput(text, false);
  if (split.kind === 'complete') {
    const plugin = defaultOutputPluginRegistry.get(split.pluginId);
    const title = plugin?.getTitle?.(split.spec) || plugin?.name || bi('交互卡片', 'Interactive Card', locale);
    const prose = split.proseText?.trim() ?? '';
    const cardSummary = `> [!NOTE] ${title}`;
    return prose ? `${prose}\n\n${cardSummary}` : cardSummary;
  }
  return text;
}

export function isExportableSection(section: TimelineSection): boolean {
  if (section.kind === 'activity') {
    return buildActivitySteps(section.groups).length > 0;
  }
  const event = section.event;
  if (event.type === 'thinking' || event.type === 'permission_request') return false;
  if (event.type === 'text') {
    if (event.data.origin === EMOJI_TRIGGER_ORIGIN) return Boolean((event.data.text ?? '').trim());
    const raw = typeof event.data.text === 'string' ? event.data.text : '';
    const cleaned = event.data.role === 'user' ? stripUploadImageReferenceLines(raw) : raw;
    return cleaned.trim().length > 0;
  }
  if (event.type === 'warning') return Boolean((event.data.text ?? '').trim());
  if (event.type === 'error') return Boolean((event.data.message ?? event.data.text ?? '').trim());
  if (event.type === 'tool_call' || event.type === 'tool_result') return true;
  if (event.type === 'raw_terminal') return Boolean(sanitizeTerminalPreviewText(String(event.data.text ?? '')).trim());
  return false;
}

export function isUserSection(section: TimelineSection): boolean {
  return section.kind === 'event' && section.event.type === 'text' && section.event.data.role === 'user';
}

export function isAssistantTextSection(section: TimelineSection): boolean {
  return section.kind === 'event' && section.event.type === 'text' && section.event.data.role !== 'user';
}

export function turnHasPromptAndReply(turn: TimelineTurn): boolean {
  const exportable = turn.sections.filter(isExportableSection);
  return exportable.some(isUserSection) && exportable.some(isAssistantTextSection);
}

export function turnHasExportableContent(turn: TimelineTurn): boolean {
  return turn.sections.some(isExportableSection);
}

const MAX_SEARCH_TOOL_TEXT_CHARS = 16_384;

function truncateSearchText(text: string, maxLen = MAX_SEARCH_TOOL_TEXT_CHARS): string {
  return text.length <= maxLen ? text : text.slice(0, maxLen);
}

function extractToolEventSearchText(event: TimelineEvent): string {
  const pres = toolPresentation(event.data);
  const parts: string[] = [pres.label, pres.kind];
  if (typeof event.data.name === 'string' && event.data.name.trim()) parts.push(event.data.name);
  if (typeof event.data.toolName === 'string' && event.data.toolName.trim()) parts.push(event.data.toolName);
  if (pres.detail) parts.push(pres.detail);
  const detail = toolDetailView(event.data);
  if (detail.kind === 'command') {
    if (detail.command) parts.push(detail.command);
    if (detail.output) parts.push(truncateSearchText(detail.output));
  } else if (detail.kind === 'diff') {
    if (detail.path) parts.push(detail.path);
    if (detail.note) parts.push(detail.note);
    if (detail.lines.length) parts.push(truncateSearchText(detail.lines.map(line => line.text).join('\n')));
  } else if (detail.kind === 'paths') {
    if (detail.items.length) parts.push(detail.items.join(' '));
    if (detail.output) parts.push(truncateSearchText(detail.output));
  } else {
    if (typeof detail.input === 'string' && detail.input) parts.push(truncateSearchText(detail.input, 4_096));
    if (typeof detail.output === 'string' && detail.output) parts.push(truncateSearchText(detail.output, 4_096));
  }
  return parts.filter(Boolean).join('\n');
}

function buildSearchCorpus(parts: readonly (string | undefined)[]): string {
  return parts.filter((part): part is string => Boolean(part && part.trim())).join('\n').toLowerCase();
}

type CachedEventState = {
  kind: 'event';
  eventRef: TimelineEvent;
  id: string;
  type: TimelineEvent['type'];
  sequence: number;
  timestamp: string;
  role: unknown;
  origin: unknown;
  text: unknown;
  message: unknown;
  status: unknown;
  warningKind: unknown;
  completedAt: unknown;
  input: unknown;
  output: unknown;
  taskId: unknown;
};

type CachedActivityState = {
  kind: 'activity';
  id: string;
  groupsRef: TimelineActivityGroup[];
  groupCount: number;
  taskStatus: string;
  startedAt: string;
  completedAt: string | undefined;
  groupSignatures: string;
};

type CachedSectionState = CachedEventState | CachedActivityState;

function captureSectionState(section: TimelineSection): CachedSectionState {
  if (section.kind === 'activity') {
    return {
      kind: 'activity',
      id: section.id,
      groupsRef: section.groups,
      groupCount: section.groups.length,
      taskStatus: section.taskStatus,
      startedAt: section.startedAt,
      completedAt: section.completedAt,
      groupSignatures: section.groups.map(groupRenderSignature).join(';')
    };
  }
  const event = section.event;
  return {
    kind: 'event',
    eventRef: event,
    id: event.id,
    type: event.type,
    sequence: event.sequence,
    timestamp: event.timestamp,
    role: event.data.role,
    origin: event.data.origin,
    text: event.data.text,
    message: event.data.message,
    status: event.data.status,
    warningKind: event.data.warningKind,
    completedAt: event.data.completedAt,
    input: event.data.input,
    output: event.data.output,
    taskId: event.data.taskId
  };
}

function isSectionStateEqual(prev: CachedSectionState, section: TimelineSection): boolean {
  if (prev.kind === 'activity') {
    if (section.kind !== 'activity') return false;
    return (
      prev.id === section.id
      && prev.groupsRef === section.groups
      && prev.groupCount === section.groups.length
      && prev.taskStatus === section.taskStatus
      && prev.startedAt === section.startedAt
      && prev.completedAt === section.completedAt
      && prev.groupSignatures === section.groups.map(groupRenderSignature).join(';')
    );
  }
  if (section.kind !== 'event') return false;
  const event = section.event;
  return (
    prev.eventRef === event
    && prev.id === event.id
    && prev.type === event.type
    && prev.sequence === event.sequence
    && prev.timestamp === event.timestamp
    && Object.is(prev.role, event.data.role)
    && Object.is(prev.origin, event.data.origin)
    && Object.is(prev.text, event.data.text)
    && Object.is(prev.message, event.data.message)
    && Object.is(prev.status, event.data.status)
    && Object.is(prev.warningKind, event.data.warningKind)
    && Object.is(prev.completedAt, event.data.completedAt)
    && Object.is(prev.input, event.data.input)
    && Object.is(prev.output, event.data.output)
    && Object.is(prev.taskId, event.data.taskId)
  );
}

interface CachedSelectableEntry {
  state: CachedSectionState;
  turnId: string;
  turnIndex: number;
  item: SelectableTraceItem;
}

const MAX_PER_SECTION_CACHE_VARIANTS = 8;
let selectableItemSectionCache = new WeakMap<TimelineSection, Map<string, CachedSelectableEntry>>();

function buildSelectableTraceItem(
  section: TimelineSection,
  turnId: string,
  turnIndex: number,
  assistantLabel: string,
  locale: Locale,
  sentPrompt: string | undefined
): SelectableTraceItem | null {
  const id = sectionSelectionId(section);

  if (section.kind === 'activity') {
    const steps = buildActivitySteps(section.groups);
    const toolEvents = steps.flatMap(step => (step.kind === 'tools' ? step.events : []));
    const label = bi('执行过程', 'Execution Trace', locale);
    const summary = toolEvents.length > 0
      ? (summarizeTools(toolEvents) || bi(`${toolEvents.length} 次工具调用`, `${toolEvents.length} tool call(s)`, locale))
      : bi(`${steps.length} 个执行步骤`, `${steps.length} trace step(s)`, locale);
    const stepSearchParts: string[] = [];
    for (const step of steps) {
      if (step.kind === 'thinking') {
        const raw = step.event.data.text ?? '';
        const title = thinkingTitle(raw, false);
        if (title) stepSearchParts.push(title);
        if (raw) stepSearchParts.push(truncateSearchText(stripMarkdownForSearch(raw)));
      } else if (step.kind === 'tools') {
        for (const ev of step.events) {
          stepSearchParts.push(extractToolEventSearchText(ev));
        }
      } else if (step.kind === 'terminal') {
        stepSearchParts.push(truncateSearchText(sanitizeTerminalPreviewText(String(step.event.data.text ?? ''))));
      } else {
        const cleaned = sanitizeAssistantOutputForImage(step.event.data.text ?? '', locale);
        stepSearchParts.push(truncateSearchText(stripMarkdownForSearch(cleaned)));
      }
    }
    return {
      id,
      turnId,
      turnIndex,
      kind: 'activity',
      isMessage: false,
      label,
      preview: summary,
      searchText: buildSearchCorpus([label, summary, 'activity 执行过程 execution trace', ...stepSearchParts]),
      timestamp: section.completedAt ?? section.startedAt,
      section
    };
  }

  const event = section.event;
  const taskId = typeof event.data.taskId === 'string' ? event.data.taskId : undefined;

  if (event.type === 'text' && event.data.role === 'user') {
    const origin = event.data.origin;
    const isKitten = isAssistantReplyOrigin(origin);
    const meta = isKitten ? parseAssistantReplyOrigin(origin) : undefined;
    const raw = stripUploadImageReferenceLines(event.data.text ?? '');
    const label = isKitten
      ? (meta?.responderName
          ? `${meta.responderName}${bi('回复', ' Reply', locale)}`
          : bi('小猫回复', 'Kitten Reply', locale))
      : origin === EMOJI_TRIGGER_ORIGIN
        ? bi('表情触发', 'Reaction Trigger', locale)
        : bi('用户提问', 'User Prompt', locale);
    const preview = compactPreview(raw) || label;
    return {
      id,
      turnId,
      turnIndex,
      kind: isKitten ? 'assistant_reply' : 'user',
      isMessage: true,
      label,
      preview,
      searchText: buildSearchCorpus([
        label,
        preview,
        raw,
        stripMarkdownForSearch(raw),
        sentPrompt,
        isKitten ? 'assistant_reply kitten 小猫回复' : 'user prompt 用户提问'
      ]),
      timestamp: event.timestamp,
      section,
      taskId,
      sentPrompt
    };
  }

  if (event.type === 'text') {
    const raw = sanitizeAssistantOutputForImage(event.data.text ?? '', locale);
    const preview = compactPreview(raw) || assistantLabel;
    return {
      id,
      turnId,
      turnIndex,
      kind: 'assistant',
      isMessage: true,
      label: assistantLabel,
      preview,
      searchText: buildSearchCorpus([
        assistantLabel,
        preview,
        raw,
        stripMarkdownForSearch(raw),
        'assistant 助手回复'
      ]),
      timestamp: event.timestamp,
      section,
      taskId
    };
  }

  if (event.type === 'warning') {
    const raw = event.data.text ?? '';
    const label = bi('警告提示', 'Warning', locale);
    const preview = compactPreview(raw);
    return {
      id,
      turnId,
      turnIndex,
      kind: 'warning',
      isMessage: false,
      label,
      preview,
      searchText: buildSearchCorpus([label, preview, raw, stripMarkdownForSearch(raw), 'warning 警告提示']),
      timestamp: event.timestamp,
      section,
      taskId
    };
  }

  if (event.type === 'error') {
    const raw = event.data.message ?? event.data.text ?? '';
    const label = bi('错误提示', 'Error', locale);
    const preview = compactPreview(raw);
    return {
      id,
      turnId,
      turnIndex,
      kind: 'error',
      isMessage: false,
      label,
      preview,
      searchText: buildSearchCorpus([label, preview, raw, stripMarkdownForSearch(raw), 'error 错误提示']),
      timestamp: event.timestamp,
      section,
      taskId
    };
  }

  if (event.type === 'tool_call' || event.type === 'tool_result') {
    const pres = toolPresentation(event.data);
    const preview = compactPreview(pres.detail ?? pres.label);
    return {
      id,
      turnId,
      turnIndex,
      kind: 'tool',
      isMessage: false,
      label: pres.label,
      preview,
      searchText: buildSearchCorpus([pres.label, preview, extractToolEventSearchText(event), 'tool 工具调用']),
      timestamp: event.timestamp,
      section,
      taskId
    };
  }

  if (event.type === 'raw_terminal') {
    const clean = sanitizeTerminalPreviewText(String(event.data.text ?? ''));
    const label = bi('终端输出', 'Terminal Output', locale);
    const preview = compactPreview(clean);
    return {
      id,
      turnId,
      turnIndex,
      kind: 'terminal',
      isMessage: false,
      label,
      preview,
      searchText: buildSearchCorpus([label, preview, truncateSearchText(clean), 'terminal 终端输出']),
      timestamp: event.timestamp,
      section,
      taskId
    };
  }

  return null;
}

export function collectSelectableTraceItems(
  turns: readonly TimelineTurn[],
  options: {
    sentPromptByTaskId?: ReadonlyMap<string, string>;
    assistantLabel?: string;
    locale?: Locale;
  } = {}
): SelectableTraceItem[] {
  const locale = options.locale ?? getCurrentLocale();
  const assistantLabel = options.assistantLabel?.trim() || 'Agent';
  const items: SelectableTraceItem[] = [];

  turns.forEach((turn, turnIndex) => {
    for (const section of turn.sections) {
      if (!isExportableSection(section)) continue;
      const taskId = section.kind === 'event' && typeof section.event.data.taskId === 'string'
        ? section.event.data.taskId
        : undefined;
      const sentPrompt = taskId ? options.sentPromptByTaskId?.get(taskId) : undefined;
      const cacheKey = `${locale}\0${assistantLabel}\0${sentPrompt ?? ''}`;
      let perSection = selectableItemSectionCache.get(section);
      const cached = perSection?.get(cacheKey);
      if (
        cached
        && cached.turnId === turn.turnId
        && cached.turnIndex === turnIndex
        && isSectionStateEqual(cached.state, section)
      ) {
        items.push(cached.item);
        continue;
      }

      const built = buildSelectableTraceItem(section, turn.turnId, turnIndex, assistantLabel, locale, sentPrompt);
      if (!built) continue;
      if (!perSection) {
        perSection = new Map();
        selectableItemSectionCache.set(section, perSection);
      } else if (perSection.size >= MAX_PER_SECTION_CACHE_VARIANTS) {
        perSection.clear();
      }
      perSection.set(cacheKey, {
        state: captureSectionState(section),
        turnId: turn.turnId,
        turnIndex,
        item: built
      });
      items.push(built);
    }
  });

  return items;
}

export function resolveDefaultAnchorTurnId(
  turns: readonly TimelineTurn[],
  preferredTurnId?: string
): string | undefined {
  if (preferredTurnId && turns.some(turn => turn.turnId === preferredTurnId && turnHasExportableContent(turn))) {
    return preferredTurnId;
  }
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]!.sections.some(section => isExportableSection(section) && isAssistantTextSection(section))) {
      return turns[i]!.turnId;
    }
  }
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turnHasExportableContent(turns[i]!)) return turns[i]!.turnId;
  }
  return undefined;
}

export function computeDefaultSelectionForTurn(
  turns: readonly TimelineTurn[],
  turnId: string | undefined,
  scope: 'with_prompt' | 'reply_only' = 'with_prompt',
  includeActivity = false
): string[] {
  const targetTurn = turns.find(t => t.turnId === turnId);
  if (!targetTurn) return [];
  const exportable = targetTurn.sections.filter(isExportableSection);
  if (scope === 'reply_only') {
    const finals = exportable.filter(s => isAssistantTextSection(s) && s.kind === 'event' && s.final);
    if (finals.length > 0) return finals.map(sectionSelectionId);
    const assistants = exportable.filter(isAssistantTextSection);
    if (assistants.length > 0) return assistants.map(sectionSelectionId);
    return exportable.length > 0 ? [sectionSelectionId(exportable[0]!)] : [];
  }
  return exportable
    .filter(section => includeActivity || section.kind !== 'activity')
    .map(sectionSelectionId);
}

export function toggleSelectionId(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

export function toggleTurnSelection(
  selected: ReadonlySet<string>,
  turnItems: readonly Pick<SelectableTraceItem, 'id'>[]
): Set<string> {
  const next = new Set(selected);
  const allChecked = turnItems.length > 0 && turnItems.every(item => next.has(item.id));
  for (const item of turnItems) {
    if (allChecked) next.delete(item.id);
    else next.add(item.id);
  }
  return next;
}

export function selectOnlyMessageIds(items: readonly SelectableTraceItem[]): Set<string> {
  return new Set(items.filter(item => item.isMessage).map(item => item.id));
}

export function addSelectionIds(selected: ReadonlySet<string>, ids: Iterable<string>): Set<string> {
  const next = new Set(selected);
  for (const id of ids) next.add(id);
  return next;
}

export function removeSelectionIds(selected: ReadonlySet<string>, ids: Iterable<string>): Set<string> {
  const next = new Set(selected);
  for (const id of ids) next.delete(id);
  return next;
}

export function countSelectedInItems(
  items: readonly Pick<SelectableTraceItem, 'id'>[],
  selected: ReadonlySet<string>
): number {
  let count = 0;
  for (const item of items) {
    if (selected.has(item.id)) count += 1;
  }
  return count;
}

const HASH_TURN_TOKEN_RE = /^#(\d+)$/;
const NUMERIC_TOKEN_RE = /^\d+$/;

function matchesExactHashTokenInText(haystack: string, hashToken: string): boolean {
  let pos = 0;
  const len = hashToken.length;
  while (pos <= haystack.length - len) {
    const idx = haystack.indexOf(hashToken, pos);
    if (idx < 0) return false;
    const prev = idx > 0 ? haystack.charCodeAt(idx - 1) : 0;
    const next = idx + len < haystack.length ? haystack.charCodeAt(idx + len) : 0;
    const prevIsDigit = prev >= 48 && prev <= 57;
    const nextIsDigit = next >= 48 && next <= 57;
    if (!prevIsDigit && !nextIsDigit) return true;
    pos = idx + 1;
  }
  return false;
}

/**
 * 按关键词过滤自选列表项（空格分隔多词 AND 匹配）：
 * - `#3` 精准匹配第 3 轮（turnIndex + 1 === 3）或正文里独立的 `#3`；
 * - `3` 匹配第 3 轮或正文/摘要/工具名中包含 `3` 的项；
 * - 普通关键词大小写不敏感匹配正文、摘要、角色/工具标签及命令详情。
 */
export function filterSelectableTraceItems(
  items: readonly SelectableTraceItem[],
  query: string
): SelectableTraceItem[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...items];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [...items];

  return items.filter(item => {
    const displayTurnNumber = item.turnIndex + 1;
    for (const token of tokens) {
      const hashMatch = HASH_TURN_TOKEN_RE.exec(token);
      if (hashMatch) {
        const targetTurn = Number.parseInt(hashMatch[1]!, 10);
        if (displayTurnNumber === targetTurn) continue;
        if (matchesExactHashTokenInText(item.searchText, token)) continue;
        return false;
      }
      if (NUMERIC_TOKEN_RE.test(token)) {
        const targetTurn = Number.parseInt(token, 10);
        if (displayTurnNumber === targetTurn) continue;
        if (item.searchText.includes(token)) continue;
        return false;
      }
      if (!item.searchText.includes(token)) return false;
    }
    return true;
  });
}

export interface VirtualListRange {
  startIndex: number;
  endIndex: number;
  offsetTop: number;
  totalHeight: number;
}

/** 固定行高虚拟滚动窗口计算（供自选内容列表按需挂载可见行，避免长会话一次性渲染数百个 DOM 节点）。 */
export function computeVirtualListRange(input: {
  totalCount: number;
  scrollTop: number;
  viewportHeight: number;
  itemHeight: number;
  overscan?: number;
}): VirtualListRange {
  const { totalCount, itemHeight } = input;
  const overscan = Math.max(0, input.overscan ?? 4);
  if (totalCount <= 0 || itemHeight <= 0) {
    return { startIndex: 0, endIndex: 0, offsetTop: 0, totalHeight: 0 };
  }
  const viewportHeight = Math.max(itemHeight, input.viewportHeight);
  const totalHeight = totalCount * itemHeight;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.max(0, Math.min(input.scrollTop, maxScrollTop));
  const rawStart = Math.floor(clampedScrollTop / itemHeight);
  const visibleCount = Math.ceil(viewportHeight / itemHeight);
  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(totalCount, rawStart + visibleCount + overscan);
  return {
    startIndex,
    endIndex,
    offsetTop: startIndex * itemHeight,
    totalHeight
  };
}

/** 根据当前已勾选的内容推导锚点轮次（取已勾选的最后一轮），供弹窗内快捷切回「完整问答 / 助手回复」时保持同一轮。 */
export function resolveAnchorTurnIdFromSelection(
  turns: readonly TimelineTurn[],
  selectedIds: ReadonlySet<string>
): string | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (turn.sections.some(section => isExportableSection(section) && selectedIds.has(sectionSelectionId(section)))) {
      return turn.turnId;
    }
  }
  return resolveDefaultAnchorTurnId(turns);
}

/** 在自选模式下切换执行过程为摘要/详细时，若已选内容尚未包含过程块，则自动补充所选轮次的过程块。 */
export function includeActivitiesForSelectedTurns(
  items: readonly SelectableTraceItem[],
  selectedIds: ReadonlySet<string>
): Set<string> {
  const hasSelectedActivity = items.some(item => item.kind === 'activity' && selectedIds.has(item.id));
  if (hasSelectedActivity) return new Set(selectedIds);
  const selectedTurnIds = new Set(items.filter(item => selectedIds.has(item.id)).map(item => item.turnId));
  if (selectedTurnIds.size === 0) return new Set(selectedIds);
  const next = new Set(selectedIds);
  for (const item of items) {
    if (item.kind === 'activity' && selectedTurnIds.has(item.turnId)) {
      next.add(item.id);
    }
  }
  return next;
}

export function filterTraceSectionsForExport(input: {
  turns: readonly TimelineTurn[];
  scope: TraceImageScope;
  anchorTurnId?: string;
  anchorItemId?: string;
  selectedIds: ReadonlySet<string>;
  traceDetail: TraceDetailLevel;
}): TimelineSection[] {
  const { turns, scope, anchorItemId, selectedIds, traceDetail } = input;

  if (scope === 'multiple') {
    const out: TimelineSection[] = [];
    for (const turn of turns) {
      for (const section of turn.sections) {
        if (!isExportableSection(section)) continue;
        if (!selectedIds.has(sectionSelectionId(section))) continue;
        if (section.kind === 'activity' && traceDetail === 'messages_only') continue;
        out.push(section);
      }
    }
    return out;
  }

  const resolvedTurnId = resolveDefaultAnchorTurnId(turns, input.anchorTurnId);
  const turn = turns.find(item => item.turnId === resolvedTurnId);
  if (!turn) return [];

  const exportable = turn.sections.filter(isExportableSection);
  if (scope === 'reply_only') {
    if (anchorItemId) {
      const exact = exportable.find(section => sectionSelectionId(section) === anchorItemId);
      if (exact && isAssistantTextSection(exact)) return [exact];
    }
    const finals = exportable.filter(section => isAssistantTextSection(section) && section.kind === 'event' && section.final);
    if (finals.length > 0) return finals;
    const assistants = exportable.filter(isAssistantTextSection);
    if (assistants.length > 0) return assistants;
    if (anchorItemId) {
      const exact = exportable.find(section => sectionSelectionId(section) === anchorItemId);
      if (exact) return [exact];
    }
    return exportable.length > 0 ? [exportable[0]!] : [];
  }

  // scope === 'with_prompt'
  return exportable.filter(section => {
    if (section.kind === 'activity') return traceDetail !== 'messages_only';
    return true;
  });
}

/* ============================================================================
 * 块级手动打码（Click-to-Mask）：稳定键与 Markdown 块拆分器
 * ============================================================================ */

export function makeBlockRedactionKey(itemId: string, blockIndex: number, listItemIndex?: number): string {
  return listItemIndex === undefined ? `${itemId}:b${blockIndex}` : `${itemId}:b${blockIndex}:li${listItemIndex}`;
}

export function makeActivityStepRedactionKey(itemId: string, stepId: string, subIndex?: number): string {
  return subIndex === undefined ? `${itemId}:step:${stepId}` : `${itemId}:step:${stepId}:${subIndex}`;
}

export function toggleMaskedBlockKey(masked: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(masked);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

const ENTRY_MASKED_KEY_SEP = '\0';
const EMPTY_MASKED_SET: ReadonlySet<string> = new Set();

/** 从块级或步骤级打码键中提取所属条目 ID，用于局部状态分片与可见计数。 */
export function extractItemIdFromRedactionKey(blockKey: string): string {
  const idx = blockKey.indexOf(':b');
  const stepIdx = blockKey.indexOf(':step:');
  const splitAt = idx >= 0 && stepIdx >= 0 ? Math.min(idx, stepIdx) : Math.max(idx, stepIdx);
  return splitAt > 0 ? blockKey.slice(0, splitAt) : blockKey;
}

/**
 * 将全局 maskedBlockKeys 按 entryId 分桶并编码为稳定字符串签名。
 * 这样点击打码某一条目中的块时，仅该条目的字符串签名变化，其余条目均维持原值，React.memo 零重绘。
 */
export function groupMaskedKeysByEntry(maskedBlockKeys: ReadonlySet<string>): ReadonlyMap<string, string> {
  if (maskedBlockKeys.size === 0) return new Map();
  const buckets = new Map<string, string[]>();
  for (const key of maskedBlockKeys) {
    const itemId = extractItemIdFromRedactionKey(key);
    let list = buckets.get(itemId);
    if (!list) {
      list = [];
      buckets.set(itemId, list);
    }
    list.push(key);
  }
  const signatures = new Map<string, string>();
  for (const [itemId, keys] of buckets) {
    if (keys.length > 1) keys.sort();
    signatures.set(itemId, keys.join(ENTRY_MASKED_KEY_SEP));
  }
  return signatures;
}

export function parseEntryMaskedSignature(signature: string): ReadonlySet<string> {
  if (!signature) return EMPTY_MASKED_SET;
  return new Set(signature.split(ENTRY_MASKED_KEY_SEP));
}

export function countVisibleMaskedBlocks(
  maskedBlockKeys: ReadonlySet<string>,
  activeEntryIds: ReadonlySet<string>
): number {
  let count = 0;
  for (const key of maskedBlockKeys) {
    if (activeEntryIds.has(extractItemIdFromRedactionKey(key))) count += 1;
  }
  return count;
}

const FENCE_OPEN_RE = /^(\s{0,3})(`{3,}|~{3,})/;
const HEADING_RE = /^\s{0,3}#{1,6}(?:\s|$)/;
const HR_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const BLOCKQUOTE_RE = /^\s{0,3}>/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{3,}:?\s*\|\s*$/;
const UNORDERED_LIST_RE = /^(\s{0,3})([-*+])\s+(.*)$/;
const ORDERED_LIST_RE = /^(\s{0,3})(\d{1,9})([.)])\s+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/;

function isFenceClose(line: string, fenceChar: string, fenceLen: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fenceLen) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return true;
}

function isTableStart(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const header = lines[index]!;
  const sep = lines[index + 1]!;
  return header.includes('|') && TABLE_SEP_RE.test(sep);
}

function parseListLine(line: string): {
  indent: number;
  ordered: boolean;
  start: number;
  markerWidth: number;
  content: string;
} | null {
  const ul = UNORDERED_LIST_RE.exec(line);
  if (ul) {
    return {
      indent: ul[1]!.length,
      ordered: false,
      start: 1,
      markerWidth: ul[1]!.length + ul[2]!.length + 1,
      content: ul[3]!
    };
  }
  const ol = ORDERED_LIST_RE.exec(line);
  if (ol) {
    return {
      indent: ol[1]!.length,
      ordered: true,
      start: Number.parseInt(ol[2]!, 10) || 1,
      markerWidth: ol[1]!.length + ol[2]!.length + ol[3]!.length + 1,
      content: ol[4]!
    };
  }
  return null;
}

function dedentLine(line: string, width: number): string {
  let removed = 0;
  let pos = 0;
  while (pos < line.length && removed < width) {
    if (line[pos] === ' ') {
      removed += 1;
      pos += 1;
    } else if (line[pos] === '\t') {
      removed += 2;
      pos += 1;
    } else {
      break;
    }
  }
  return line.slice(pos);
}

const MAX_MARKDOWN_BLOCK_CACHE_ENTRIES = 512;
const MAX_MARKDOWN_BLOCK_CACHE_CHAR_LEN = 200_000;
const markdownBlockCache = new Map<string, MarkdownBlockUnit[]>();

function getCachedMarkdownBlocks(key: string): MarkdownBlockUnit[] | undefined {
  const hit = markdownBlockCache.get(key);
  if (!hit) return undefined;
  // Refresh recency for LRU behavior
  markdownBlockCache.delete(key);
  markdownBlockCache.set(key, hit);
  return hit;
}

function setCachedMarkdownBlocks(key: string, units: MarkdownBlockUnit[]): void {
  if (key.length > MAX_MARKDOWN_BLOCK_CACHE_CHAR_LEN) return;
  if (markdownBlockCache.size >= MAX_MARKDOWN_BLOCK_CACHE_ENTRIES) {
    const oldestKey = markdownBlockCache.keys().next().value;
    if (oldestKey !== undefined) markdownBlockCache.delete(oldestKey);
  }
  markdownBlockCache.set(key, units);
}

/**
 * 将 Markdown 正文拆分为可独立点击打码的顶层内容块（段落、标题、围栏代码块/Mermaid/SVG、
 * 表格、公式块、引用/Callout、分割线）与逐条列表项（无序/有序/任务复选框列表）。
 * 围栏代码块与块公式绝不误拆分；内置有界 LRU 缓存，相同正文直接复用稳定数组引用。
 */
export function splitMarkdownIntoMaskableBlocks(markdown: string): MarkdownBlockUnit[] {
  const cached = getCachedMarkdownBlocks(markdown);
  if (cached) return cached;
  const normalized = markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.trim()) {
    const empty: MarkdownBlockUnit[] = [];
    setCachedMarkdownBlocks(markdown, empty);
    return empty;
  }
  const lines = normalized.split('\n');
  const units: MarkdownBlockUnit[] = [];
  let i = 0;

  while (i < lines.length) {
    if (!lines[i]!.trim()) {
      i += 1;
      continue;
    }

    const line = lines[i]!;
    const blockIndex = units.length;

    // 1. Fenced code block (including mermaid / svg / metrics / steps)
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[2]!;
      const fenceChar = fence[0]!;
      const fenceLen = fence.length;
      const buf = [line];
      i += 1;
      while (i < lines.length) {
        buf.push(lines[i]!);
        const closing = isFenceClose(lines[i]!, fenceChar, fenceLen);
        i += 1;
        if (closing) break;
      }
      units.push({ kind: 'block', blockIndex, blockType: 'code', markdown: buf.join('\n') });
      continue;
    }

    // 2. Display math block ($$...$$)
    if (/^\s*\$\$/.test(line)) {
      const trimmed = line.trim();
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        units.push({ kind: 'block', blockIndex, blockType: 'math', markdown: line });
        i += 1;
        continue;
      }
      const buf = [line];
      i += 1;
      while (i < lines.length) {
        buf.push(lines[i]!);
        const ends = /^\s*\$\$\s*$/.test(lines[i]!);
        i += 1;
        if (ends) break;
      }
      units.push({ kind: 'block', blockIndex, blockType: 'math', markdown: buf.join('\n') });
      continue;
    }

    // 3. Heading
    if (HEADING_RE.test(line)) {
      units.push({ kind: 'block', blockIndex, blockType: 'heading', markdown: line });
      i += 1;
      continue;
    }

    // 4. Thematic break / HR
    if (HR_RE.test(line)) {
      units.push({ kind: 'block', blockIndex, blockType: 'hr', markdown: line });
      i += 1;
      continue;
    }

    // 5. Blockquote / GFM Callout
    if (BLOCKQUOTE_RE.test(line)) {
      const buf = [line];
      i += 1;
      while (i < lines.length) {
        const next = lines[i]!;
        if (!next.trim()) break;
        if (
          BLOCKQUOTE_RE.test(next)
          || (!FENCE_OPEN_RE.test(next) && !HEADING_RE.test(next) && !HR_RE.test(next) && !parseListLine(next) && !isTableStart(lines, i))
        ) {
          buf.push(next);
          i += 1;
          continue;
        }
        break;
      }
      units.push({ kind: 'block', blockIndex, blockType: 'blockquote', markdown: buf.join('\n') });
      continue;
    }

    // 6. GFM Table
    if (isTableStart(lines, i)) {
      const buf = [lines[i]!, lines[i + 1]!];
      i += 2;
      while (i < lines.length) {
        const next = lines[i]!;
        if (!next.trim() || !next.includes('|')) break;
        buf.push(next);
        i += 1;
      }
      units.push({ kind: 'block', blockIndex, blockType: 'table', markdown: buf.join('\n') });
      continue;
    }

    // 7. List (each top-level list item independently maskable!)
    const firstList = parseListLine(line);
    if (firstList) {
      const ordered = firstList.ordered;
      const start = firstList.start;
      const baseIndent = firstList.indent;
      const listItems: MarkdownListItemUnit[] = [];

      while (i < lines.length) {
        const current = parseListLine(lines[i]!);
        if (!current || current.ordered !== ordered || current.indent !== baseIndent) break;

        let itemFirstContent = current.content;
        let taskChecked: boolean | undefined;
        if (!ordered) {
          const taskMatch = TASK_PREFIX_RE.exec(itemFirstContent);
          if (taskMatch) {
            taskChecked = taskMatch[1]!.toLowerCase() === 'x';
            itemFirstContent = taskMatch[2]!;
          }
        }

        const itemBuf = [itemFirstContent];
        const minContIndent = Math.max(2, current.markerWidth);
        i += 1;

        let inFenceChar: string | null = null;
        let inFenceLen = 0;

        while (i < lines.length) {
          const next = lines[i]!;
          if (inFenceChar) {
            const dedented = dedentLine(next, minContIndent);
            itemBuf.push(dedented);
            if (isFenceClose(dedented, inFenceChar, inFenceLen)) {
              inFenceChar = null;
              inFenceLen = 0;
            }
            i += 1;
            continue;
          }

          if (!next.trim()) {
            // Look ahead: stay inside this list item only if next non-blank line is indented continuation
            let look = i + 1;
            while (look < lines.length && !lines[look]!.trim()) look += 1;
            if (look < lines.length) {
              const peek = lines[look]!;
              const peekSpaces = /^(\s*)/.exec(peek)?.[1]?.length ?? 0;
              if (peekSpaces >= 2 && !(parseListLine(peek)?.indent === baseIndent)) {
                itemBuf.push('');
                i += 1;
                continue;
              }
              // Otherwise if next non-blank is a sibling list item, skip blank lines and let outer loop grab it
              const sibling = parseListLine(peek);
              if (sibling && sibling.ordered === ordered && sibling.indent === baseIndent) {
                i = look;
              }
            }
            break;
          }

          const sibling = parseListLine(next);
          if (sibling && sibling.indent <= baseIndent) break;

          const leadingSpaces = /^(\s*)/.exec(next)?.[1]?.length ?? 0;
          if (leadingSpaces >= 2) {
            const dedented = dedentLine(next, Math.min(minContIndent, leadingSpaces));
            const nestedFence = FENCE_OPEN_RE.exec(dedented);
            if (nestedFence) {
              inFenceChar = nestedFence[2]![0]!;
              inFenceLen = nestedFence[2]!.length;
            }
            itemBuf.push(dedented);
            i += 1;
            continue;
          }

          // Unindented continuation line of a lazy list item (stop at new block starts)
          if (FENCE_OPEN_RE.test(next) || HEADING_RE.test(next) || HR_RE.test(next) || BLOCKQUOTE_RE.test(next) || isTableStart(lines, i)) {
            break;
          }
          itemBuf.push(next.trim());
          i += 1;
        }

        listItems.push({
          itemIndex: listItems.length,
          markdown: itemBuf.join('\n').trimEnd(),
          ...(taskChecked !== undefined ? { taskChecked } : {})
        });
      }

      units.push({
        kind: 'list',
        blockIndex,
        ordered,
        start,
        items: listItems
      });
      continue;
    }

    // 8. Paragraph
    const buf = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (!next.trim()) break;
      if (
        FENCE_OPEN_RE.test(next)
        || /^\s*\$\$/.test(next)
        || HEADING_RE.test(next)
        || HR_RE.test(next)
        || BLOCKQUOTE_RE.test(next)
        || isTableStart(lines, i)
        || parseListLine(next)
      ) {
        break;
      }
      buf.push(next);
      i += 1;
    }
    units.push({ kind: 'block', blockIndex, blockType: 'paragraph', markdown: buf.join('\n') });
  }

  setCachedMarkdownBlocks(markdown, units);
  return units;
}

/* ============================================================================
 * 构造 TraceShareCard 渲染数据（含自动脱敏统计与活动过程裁剪）
 * ============================================================================ */

const MAX_EXPANDED_TOOL_LINES = 12;

function formatShareElapsed(ms: number | undefined, locale: Locale): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (locale === 'en-US') {
    if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
    return `${seconds}s`;
  }
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  if (minutes > 0) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
  return `${seconds} 秒`;
}

function stripDuplicateThinkingHeading(text: string, title: string): string {
  const lines = text.split('\n');
  const firstNonEmptyIdx = lines.findIndex(line => line.trim().length > 0);
  if (firstNonEmptyIdx < 0) return text;
  const normalizedFirst = lines[firstNonEmptyIdx]!
    .replace(/^\s*(?:#{1,6}\s+|\*\*|__)/, '')
    .replace(/(?:\*\*|__)\s*:?\s*$/, '')
    .replace(/[*_`]/g, '')
    .trim();
  if (normalizedFirst === title.trim()) {
    return lines.slice(firstNonEmptyIdx + 1).join('\n').trim();
  }
  return text.trim();
}

function localizeToolLabel(pres: ReturnType<typeof toolPresentation>, locale: Locale): string {
  if (locale === 'en-US' && /[\u4e00-\u9fff]/.test(pres.label)) {
    const action = toolActionLabel(pres, true);
    if (action && !/[\u4e00-\u9fff]/.test(action)) return action;
  }
  return pres.label;
}

function isToolFailedEvent(event: TimelineEvent): boolean {
  const status = typeof event.data.status === 'string' ? event.data.status.trim().toLowerCase() : '';
  return status === 'failed' || status === 'error' || status === 'cancelled' || status === 'canceled' || status === 'rejected' || status === 'aborted';
}

function summarizeExpandedToolDetail(
  view: ToolDetailView,
  redact: (s: string) => string
): { lines?: string[]; omitted?: number } {
  const capLines = (rawLines: string[]) => {
    const clean = rawLines.map(line => redact(line));
    if (clean.length <= MAX_EXPANDED_TOOL_LINES) return { lines: clean };
    return {
      lines: clean.slice(0, MAX_EXPANDED_TOOL_LINES),
      omitted: clean.length - MAX_EXPANDED_TOOL_LINES
    };
  };

  if (view.kind === 'command') {
    const all: string[] = [`$ ${view.command}`];
    if (view.output) {
      all.push(...view.output.split('\n'));
    }
    return capLines(all);
  }
  if (view.kind === 'diff') {
    if (view.note) return capLines([view.note]);
    const all = view.lines.map(item => `${item.kind === 'add' ? '+' : item.kind === 'remove' ? '-' : ' '}${item.text}`);
    return capLines(all);
  }
  if (view.kind === 'paths') {
    const all = [...view.items];
    if (view.output) all.push(...view.output.split('\n'));
    return capLines(all);
  }
  const serialized = JSON.stringify(
    {
      ...(view.input !== undefined ? { input: view.input } : {}),
      ...(view.output !== undefined ? { output: view.output } : {})
    },
    null,
    2
  );
  if (!serialized || serialized === '{}') return {};
  return capLines(serialized.split('\n'));
}

export function buildShareCardActivitySummary(
  section: Extract<TimelineSection, { kind: 'activity' }>,
  traceDetail: TraceDetailLevel,
  redact: (text: string) => string,
  locale: Locale = getCurrentLocale()
): ShareCardActivitySummary {
  const rawSteps = buildActivitySteps(section.groups);
  const endAt = section.completedAt ?? section.groups.at(-1)?.completedAt;
  const elapsed = endAt
    ? formatShareElapsed(elapsedMilliseconds(section.startedAt ?? section.groups[0]?.startedAt, endAt), locale)
    : undefined;
  const status: ShareCardActivitySummary['status'] =
    section.taskStatus === 'failed'
      ? 'failed'
      : section.taskStatus === 'interrupted' || section.taskStatus === 'cancelled'
        ? 'interrupted'
        : section.taskStatus === 'incomplete'
          ? 'incomplete'
          : 'done';

  const steps: ShareCardActivityStep[] = rawSteps.map(step => {
    if (step.kind === 'thinking') {
      const rawText = step.event.data.text ?? '';
      const rawTitle = thinkingTitle(rawText, false) ?? bi('思考过程', 'Thought process', locale);
      const title = redact(rawTitle);
      const dedupedBody = stripDuplicateThinkingHeading(rawText, rawTitle);
      const body = traceDetail === 'expanded' && dedupedBody ? redact(dedupedBody) : undefined;
      return {
        id: step.id,
        kind: 'thinking',
        title,
        ...(body ? { bodyMarkdown: body } : {})
      };
    }

    if (step.kind === 'tools') {
      const firstPres = toolPresentation(step.events[0]!.data);
      const lastEvent = step.events.at(-1)!;
      const failedCount = step.events.filter(isToolFailedEvent).length;
      const summary = summarizeTools(step.events) || bi(`${step.events.length} 次工具调用`, `${step.events.length} tool call(s)`, locale);
      const stepElapsed = formatShareElapsed(
        elapsedMilliseconds(
          step.events[0]!.data.startedAt ?? step.events[0]!.timestamp,
          lastEvent.data.completedAt ?? lastEvent.timestamp
        ),
        locale
      );
      const metaParts: string[] = [];
      if (failedCount > 0) metaParts.push(bi(`${failedCount} 次失败`, `${failedCount} failed`, locale));
      if (step.events.length > 1) metaParts.push(bi(`${step.events.length} 次`, `${step.events.length} calls`, locale));
      if (stepElapsed) metaParts.push(stepElapsed);

      const tools: ShareCardToolRow[] = step.events.map(ev => {
        const pres = toolPresentation(ev.data);
        const evElapsed = formatShareElapsed(
          elapsedMilliseconds(ev.data.startedAt ?? ev.timestamp, ev.data.completedAt ?? ev.timestamp),
          locale
        );
        const expanded = traceDetail === 'expanded'
          ? summarizeExpandedToolDetail(toolDetailView(ev.data), redact)
          : {};
        const localizedLabel = localizeToolLabel(pres, locale);
        return {
          id: ev.id,
          kind: pres.kind,
          label: redact(localizedLabel),
          ...(pres.detail && pres.detail !== pres.label ? { detail: redact(pres.detail) } : {}),
          ...(evElapsed ? { elapsed: evElapsed } : {}),
          failed: isToolFailedEvent(ev),
          ...(expanded.lines?.length ? { expandedLines: expanded.lines } : {}),
          ...(expanded.omitted ? { omittedLineCount: expanded.omitted } : {})
        };
      });

      return {
        id: step.id,
        kind: 'tools',
        title: redact(summary),
        ...(firstPres.detail ? { subtitle: redact(firstPres.detail) } : {}),
        ...(metaParts.length > 0 ? { meta: metaParts.join(' · ') } : {}),
        toolKind: firstPres.kind,
        failed: failedCount > 0,
        tools
      };
    }

    if (step.kind === 'terminal') {
      const clean = redact(sanitizeTerminalPreviewText(String(step.event.data.text ?? '')));
      const lines = clean.split('\n').filter(Boolean);
      const capped = lines.slice(0, MAX_EXPANDED_TOOL_LINES);
      return {
        id: step.id,
        kind: 'terminal',
        title: bi('终端输出', 'Terminal Output', locale),
        meta: bi(`${lines.length} 行`, `${lines.length} lines`, locale),
        ...(lines.at(-1) ? { subtitle: lines.at(-1) } : {}),
        ...(traceDetail === 'expanded' && capped.length > 0
          ? { codeLines: capped, ...(lines.length > capped.length ? { omittedLineCount: lines.length - capped.length } : {}) }
          : {})
      };
    }

    // intermediate text step
    const body = redact(sanitizeAssistantOutputForImage(step.event.data.text ?? '', locale));
    return {
      id: step.id,
      kind: 'text',
      title: compactPreview(body, 96) || bi('阶段说明', 'Progress note', locale),
      ...(traceDetail === 'expanded' ? { bodyMarkdown: body } : {})
    };
  });

  return {
    stepCount: rawSteps.length,
    ...(elapsed ? { elapsed } : {}),
    status,
    steps
  };
}

export interface BuildTraceShareEntriesInput {
  sections: readonly TimelineSection[];
  assistantLabel: string;
  autoRedact: boolean;
  redactionRules?: readonly TraceImageRedactionRuleId[];
  traceDetail: TraceDetailLevel;
  locale: Locale;
}

export interface BuildTraceShareEntriesResult {
  entries: TraceShareCardEntry[];
  autoRedactionCount: number;
  countsByRule: Readonly<Partial<Record<TraceImageRedactionRuleId, number>>>;
}

interface CachedBuiltShareSection {
  state: CachedSectionState;
  entry: TraceShareCardEntry | null;
  autoRedactionCount: number;
  countsByRule: Readonly<Partial<Record<TraceImageRedactionRuleId, number>>>;
}

let shareEntrySectionCache = new WeakMap<TimelineSection, Map<string, CachedBuiltShareSection>>();

function buildSingleTraceShareSection(
  section: TimelineSection,
  options: {
    assistantLabel: string;
    autoRedact: boolean;
    activeRules: readonly TraceImageRedactionRuleId[];
    traceDetail: TraceDetailLevel;
    locale: Locale;
  }
): Omit<CachedBuiltShareSection, 'state'> {
  const { assistantLabel, autoRedact, activeRules, traceDetail, locale } = options;
  const redactor = createClientTraceRedactor({
    enabled: autoRedact,
    rules: activeRules
  });
  const redact = (value: string) => redactor.redactString(value);
  const id = sectionSelectionId(section);

  let entry: TraceShareCardEntry | null = null;

  if (section.kind === 'activity') {
    const summary = buildShareCardActivitySummary(section, traceDetail, redact, locale);
    if (summary.steps.length > 0) {
      entry = {
        id,
        turnId: section.turnId,
        kind: 'activity',
        role: 'activity',
        speakerLabel: bi('执行过程', 'Execution Trace', locale),
        anonymizedSpeakerLabel: bi('执行过程', 'Execution Trace', locale),
        timestamp: section.completedAt ?? section.startedAt,
        activity: summary
      };
    }
  } else {
    const event = section.event;

    if (event.type === 'text' && event.data.role === 'user') {
      const origin = event.data.origin;
      const isKitten = isAssistantReplyOrigin(origin);
      const meta = isKitten ? parseAssistantReplyOrigin(origin) : undefined;
      const raw = stripUploadImageReferenceLines(event.data.text ?? '');
      const markdown = redact(raw);
      const blocks = splitMarkdownIntoMaskableBlocks(markdown);
      entry = {
        id,
        turnId: section.turnId,
        kind: isKitten ? 'assistant_reply' : 'user',
        role: 'user',
        speakerLabel: isKitten
          ? (meta?.responderName
              ? `${meta.responderName}${bi('回复', ' Reply', locale)}`
              : bi('小猫回复', 'Kitten Reply', locale))
          : bi('你', 'You', locale),
        anonymizedSpeakerLabel: bi('用户', 'User', locale),
        timestamp: event.timestamp,
        markdown,
        blocks
      };
    } else if (event.type === 'text') {
      const cleaned = sanitizeAssistantOutputForImage(event.data.text ?? '', locale);
      const markdown = redact(cleaned);
      const blocks = splitMarkdownIntoMaskableBlocks(markdown);
      entry = {
        id,
        turnId: section.turnId,
        kind: 'assistant',
        role: 'assistant',
        speakerLabel: assistantLabel || 'Agent',
        anonymizedSpeakerLabel: 'Assistant',
        timestamp: event.timestamp,
        markdown,
        blocks
      };
    } else if (event.type === 'warning') {
      const markdown = redact(event.data.text ?? '');
      entry = {
        id,
        turnId: section.turnId,
        kind: 'warning',
        role: 'system',
        speakerLabel: event.data.warningKind === 'skill'
          ? bi('Skill 提示', 'Skill Prompt', locale)
          : bi('Agent 警告', 'Agent Warning', locale),
        anonymizedSpeakerLabel: bi('提示', 'Notice', locale),
        timestamp: event.timestamp,
        markdown,
        blocks: splitMarkdownIntoMaskableBlocks(markdown),
        ...(typeof event.data.warningKind === 'string' ? { warningKind: event.data.warningKind } : {})
      };
    } else if (event.type === 'error') {
      const markdown = redact(event.data.message ?? event.data.text ?? bi('Agent 运行失败', 'Agent Run Failed', locale));
      entry = {
        id,
        turnId: section.turnId,
        kind: 'error',
        role: 'system',
        speakerLabel: bi('Agent 错误', 'Agent Error', locale),
        anonymizedSpeakerLabel: bi('错误', 'Error', locale),
        timestamp: event.timestamp,
        markdown,
        blocks: splitMarkdownIntoMaskableBlocks(markdown)
      };
    } else if (event.type === 'tool_call' || event.type === 'tool_result') {
      const pres = toolPresentation(event.data);
      const expanded = summarizeExpandedToolDetail(toolDetailView(event.data), redact);
      const syntheticSummary: ShareCardActivitySummary = {
        stepCount: 1,
        status: isToolFailedEvent(event) ? 'failed' : 'done',
        steps: [
          {
            id: event.id,
            kind: 'tools',
            title: redact(pres.label),
            ...(pres.detail && pres.detail !== pres.label ? { subtitle: redact(pres.detail) } : {}),
            toolKind: pres.kind,
            failed: isToolFailedEvent(event),
            tools: [
              {
                id: event.id,
                kind: pres.kind,
                label: redact(pres.label),
                ...(pres.detail && pres.detail !== pres.label ? { detail: redact(pres.detail) } : {}),
                failed: isToolFailedEvent(event),
                ...(expanded.lines?.length ? { expandedLines: expanded.lines } : {}),
                ...(expanded.omitted ? { omittedLineCount: expanded.omitted } : {})
              }
            ]
          }
        ]
      };
      entry = {
        id,
        turnId: section.turnId,
        kind: 'tool',
        role: 'activity',
        speakerLabel: bi('工具调用', 'Tool Call', locale),
        anonymizedSpeakerLabel: bi('工具调用', 'Tool Call', locale),
        timestamp: event.timestamp,
        activity: syntheticSummary
      };
    } else if (event.type === 'raw_terminal') {
      const clean = redact(sanitizeTerminalPreviewText(String(event.data.text ?? '')));
      const fenced = `\`\`\`text\n${clean}\n\`\`\``;
      entry = {
        id,
        turnId: section.turnId,
        kind: 'terminal',
        role: 'system',
        speakerLabel: bi('终端输出', 'Terminal Output', locale),
        anonymizedSpeakerLabel: bi('终端输出', 'Terminal Output', locale),
        timestamp: event.timestamp,
        markdown: fenced,
        blocks: splitMarkdownIntoMaskableBlocks(fenced)
      };
    }
  }

  return {
    entry,
    autoRedactionCount: redactor.count,
    countsByRule: redactor.countsByRule
  };
}

/**
 * 构造分享卡片条目列表（内置条目级 WeakMap 缓存）：
 * - 勾选/取消某一条目时，其余未变更条目 O(1) 命中缓存并保持稳定引用，避免重复跑正则脱敏与 Markdown 分块；
 * - 稳定条目引用让 TraceShareCard 的 React.memo 得以真正生效。
 */
export function buildTraceShareEntries(input: BuildTraceShareEntriesInput): BuildTraceShareEntriesResult {
  const { sections, assistantLabel, autoRedact, redactionRules, traceDetail, locale } = input;
  const activeRules = autoRedact
    ? (redactionRules === undefined
        ? TRACE_IMAGE_REDACTION_RULE_IDS
        : TRACE_IMAGE_REDACTION_RULE_IDS.filter(rule => redactionRules.includes(rule)))
    : [];
  const rulesKey = activeRules.join(',');
  const configKey = `${assistantLabel || 'Agent'}\0${autoRedact ? 1 : 0}\0${rulesKey}\0${traceDetail}\0${locale}`;

  const entries: TraceShareCardEntry[] = [];
  let autoRedactionCount = 0;
  const countsByRule: Partial<Record<TraceImageRedactionRuleId, number>> = {};

  const mergeCounts = (built: Pick<CachedBuiltShareSection, 'autoRedactionCount' | 'countsByRule'>) => {
    autoRedactionCount += built.autoRedactionCount;
    for (const [rule, delta] of Object.entries(built.countsByRule) as [TraceImageRedactionRuleId, number | undefined][]) {
      if (!delta) continue;
      countsByRule[rule] = (countsByRule[rule] ?? 0) + delta;
    }
  };

  for (const section of sections) {
    let perSection = shareEntrySectionCache.get(section);
    const cached = perSection?.get(configKey);
    if (cached && isSectionStateEqual(cached.state, section)) {
      if (cached.entry) entries.push(cached.entry);
      mergeCounts(cached);
      continue;
    }

    const built = buildSingleTraceShareSection(section, {
      assistantLabel,
      autoRedact,
      activeRules,
      traceDetail,
      locale
    });
    if (!perSection) {
      perSection = new Map();
      shareEntrySectionCache.set(section, perSection);
    } else if (perSection.size >= MAX_PER_SECTION_CACHE_VARIANTS) {
      perSection.clear();
    }
    perSection.set(configKey, {
      state: captureSectionState(section),
      ...built
    });
    if (built.entry) entries.push(built.entry);
    mergeCounts(built);
  }

  return {
    entries,
    autoRedactionCount,
    countsByRule
  };
}

export const MAX_RASTER_CANVAS_DIMENSION = 16_384;
export const LARGE_SELECTION_ENTRY_THRESHOLD = 16;
export const LARGE_SELECTION_BLOCK_THRESHOLD = 40;
export const LARGE_SELECTION_HEIGHT_THRESHOLD = 3_600;
export const ULTRA_TALL_HEIGHT_THRESHOLD = 8_192;

export interface ShareCardComplexityAssessment {
  entryCount: number;
  blockCount: number;
  cardWidthPx: number;
  estimatedHeightPx: number;
  measuredHeightPx?: number;
  effectiveHeightPx: number;
  longestSidePx: number;
  isLargeSelection: boolean;
  isUltraTall: boolean;
  recommendedPreviewScale: 1 | 2;
  recommendedExportScale: number;
  autoRefreshPreview: boolean;
}

function countEntryRenderBlocksAndEstimateHeight(entry: TraceShareCardEntry): { blocks: number; heightPx: number } {
  if (entry.role === 'activity' && entry.activity) {
    let blocks = 0;
    let heightPx = 68;
    for (const step of entry.activity.steps) {
      blocks += 1;
      heightPx += 34;
      if (step.tools) {
        for (const tool of step.tools) {
          if (tool.expandedLines && tool.expandedLines.length > 0) {
            blocks += 1;
            heightPx += 36 + tool.expandedLines.length * 18;
          }
        }
      }
      if (step.bodyMarkdown) {
        heightPx += Math.max(28, Math.ceil(step.bodyMarkdown.length / 72) * 22);
      }
      if (step.codeLines && step.codeLines.length > 0) {
        heightPx += 24 + step.codeLines.length * 18;
      }
    }
    return { blocks: Math.max(1, blocks), heightPx };
  }

  let blocks = 0;
  let heightPx = entry.role === 'user' ? 68 : 64;
  for (const unit of entry.blocks ?? []) {
    if (unit.kind === 'list') {
      blocks += unit.items.length;
      for (const item of unit.items) {
        const lines = Math.max(1, item.markdown.split('\n').length, Math.ceil(item.markdown.length / 66));
        heightPx += 10 + lines * 24;
      }
    } else {
      blocks += 1;
      const lineCount = unit.markdown.split('\n').length;
      if (unit.blockType === 'code') {
        heightPx += 42 + Math.max(2, lineCount) * 20;
      } else if (unit.blockType === 'table') {
        heightPx += 34 + Math.max(2, lineCount) * 32;
      } else if (unit.blockType === 'math') {
        heightPx += 64;
      } else {
        const visualLines = Math.max(lineCount, Math.ceil(unit.markdown.length / 64));
        heightPx += 14 + visualLines * 24;
      }
    }
  }
  return { blocks: Math.max(1, blocks), heightPx };
}

/**
 * 评估当前分享卡片选区的渲染体量与推荐光栅化策略：
 * - 普通选区：成品预览采用 @2x 并支持防抖自动刷新；
 * - 大选区/超高画布：提示体积与耗时，成品预览降载为 @1x 且改为显式刷新，最终下载/复制仍按 @2x（超高时按画布上限安全收敛）输出。
 */
export function assessShareCardExportComplexity(
  entries: readonly TraceShareCardEntry[],
  measuredHeightPx?: number,
  cardWidthPx: number = SHARE_IMAGE_DEFAULT_WIDTH
): ShareCardComplexityAssessment {
  const normalizedWidthPx = clampShareImageWidth(cardWidthPx);
  const entryCount = entries.length;
  let blockCount = 0;
  let estimatedHeightPx = entryCount > 0 ? 196 : 160; // header + footer + vertical frame paddings

  const widthDensityFactor = Math.min(1.35, Math.max(0.65, SHARE_IMAGE_DEFAULT_WIDTH / normalizedWidthPx));
  for (const entry of entries) {
    const itemStats = countEntryRenderBlocksAndEstimateHeight(entry);
    blockCount += itemStats.blocks;
    estimatedHeightPx += Math.round(itemStats.heightPx * widthDensityFactor) + 20;
  }

  const validMeasured = typeof measuredHeightPx === 'number' && Number.isFinite(measuredHeightPx) && measuredHeightPx > 0
    ? Math.ceil(measuredHeightPx)
    : undefined;
  const effectiveHeightPx = validMeasured ?? estimatedHeightPx;
  const longestSidePx = Math.max(effectiveHeightPx, normalizedWidthPx);

  const isUltraTall = longestSidePx > ULTRA_TALL_HEIGHT_THRESHOLD;
  const isLargeSelection =
    isUltraTall
    || entryCount >= LARGE_SELECTION_ENTRY_THRESHOLD
    || blockCount >= LARGE_SELECTION_BLOCK_THRESHOLD
    || effectiveHeightPx >= LARGE_SELECTION_HEIGHT_THRESHOLD;

  const recommendedPreviewScale: 1 | 2 = isLargeSelection ? 1 : 2;
  const recommendedExportScale = longestSidePx * 2 <= MAX_RASTER_CANVAS_DIMENSION
    ? 2
    : Math.max(0.5, Math.floor((MAX_RASTER_CANVAS_DIMENSION / Math.max(1, longestSidePx)) * 100) / 100);

  return {
    entryCount,
    blockCount,
    cardWidthPx: normalizedWidthPx,
    estimatedHeightPx,
    ...(validMeasured !== undefined ? { measuredHeightPx: validMeasured } : {}),
    effectiveHeightPx,
    longestSidePx,
    isLargeSelection,
    isUltraTall,
    recommendedPreviewScale,
    recommendedExportScale,
    autoRefreshPreview: !isLargeSelection
  };
}

/** 仅供单元测试重置内部缓存（生产代码无需调用）。 */
export function clearTraceImageExportCachesForTest(): void {
  markdownBlockCache.clear();
  selectableItemSectionCache = new WeakMap();
  shareEntrySectionCache = new WeakMap();
}

export function formatTraceImageFilename(sessionSlugSource: string, now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const slug = sessionSlugSource
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'session';
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `agent-dock-trace-${slug}-${stamp}.png`;
}

export function formatCardEyebrowMeta(input: {
  entryCount: number;
  timestamp?: string;
  hideSenderAndTime: boolean;
  locale: Locale;
  now?: Date;
}): string {
  const { entryCount, timestamp, hideSenderAndTime, locale, now } = input;
  const excerptText = entryCount <= 1
    ? bi('单条摘录', 'Single excerpt', locale)
    : bi(`${entryCount} 条摘录`, `${entryCount} excerpts`, locale);
  if (hideSenderAndTime || !timestamp) return excerptText;
  const formattedTime = formatSendTime(timestamp, now ?? new Date(), locale);
  return formattedTime ? `${formattedTime} · ${excerptText}` : excerptText;
}
