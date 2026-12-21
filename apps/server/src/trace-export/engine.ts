import {
  resolveSessionTitle,
  RuntimeError,
  sanitizeAgentTitle,
  type AgentEvent,
  type Session,
  type SessionUsageDetail,
  type SessionUsageTurn,
  type TaskRecord,
  type TurnRange
} from '@agent-dock/agent-dock-shared';
import {
  getTraceExportStrings,
  localizeInterruptIntent,
  localizeRedactionRule,
  localizeSessionState,
  localizeTaskStatus,
  type TraceExportStrings
} from './i18n.js';
import { collectKnownConfigSecrets, createTraceRedactor, type TraceRedactor } from './redact.js';
import {
  buildTraceExportFilename,
  normalizeTraceExportFormat,
  normalizeTraceExportLang,
  normalizeTraceExportRedact,
  normalizeTraceExportRedactRules,
  normalizeTraceExportScope,
  resolveEffectiveRedaction,
  TRACE_EXPORT_FORMAT_ID,
  TRACE_EXPORT_SCHEMA_VERSION,
  type PreparedTraceExport,
  type TraceExportAgentMeta,
  type TraceExportAttachmentRef,
  type TraceExportDataSource,
  type TraceExportErrorDigest,
  type TraceExportEventRecord,
  type TraceExportMetadata,
  type TraceExportOptions,
  type TraceExportSessionSnapshot,
  type TraceExportSummary,
  type TraceExportTaskSnapshot,
  type TraceExportUsageSnapshot
} from './types.js';

const DEFAULT_PAGE_SIZE = 500;
const MAX_SUMMARY_ERRORS = 50;

const ACTIVE_SESSION_STATES = new Set<Session['state']>([
  'created',
  'starting',
  'thinking',
  'running_tool',
  'waiting_for_permission',
  'interrupting'
]);

const ACTIVE_TASK_STATUSES = new Set<string>(['queued', 'running']);

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function extractExplicitEventTaskId(event: AgentEvent): string | undefined {
  if (!isRecord(event.data)) return undefined;
  if (typeof event.data.taskId === 'string' && event.data.taskId.trim()) {
    return event.data.taskId.trim();
  }
  if (event.type === 'task' && isRecord(event.data.task) && typeof event.data.task.id === 'string' && event.data.task.id.trim()) {
    return event.data.task.id.trim();
  }
  return undefined;
}

function isTurnAnchorEvent(event: AgentEvent): string | undefined {
  if (event.type !== 'text' || !isRecord(event.data)) return undefined;
  if (event.data.role !== 'user') return undefined;
  return typeof event.data.taskId === 'string' && event.data.taskId.trim()
    ? event.data.taskId.trim()
    : undefined;
}

function inferAttachmentKind(pathOrName?: string, mimeType?: string): TraceExportAttachmentRef['kind'] {
  if (mimeType?.toLowerCase().startsWith('image/')) return 'image';
  if (pathOrName) {
    const clean = pathOrName.split(/[?#]/)[0] ?? '';
    const dot = clean.lastIndexOf('.');
    if (dot >= 0 && IMAGE_EXTENSIONS.has(clean.slice(dot).toLowerCase())) return 'image';
  }
  return 'file';
}

function extractAttachmentsFromPrompt(prompt: string, redactor: TraceRedactor): TraceExportAttachmentRef[] {
  if (!prompt) return [];
  const refs: TraceExportAttachmentRef[] = [];
  const seen = new Set<string>();
  const add = (ref: TraceExportAttachmentRef) => {
    const key = `${ref.kind}|${ref.path ?? ''}|${ref.url ?? ''}|${ref.name ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };

  for (const line of prompt.split('\n')) {
    const trimmed = line.trim();
    const match = trimmed.match(/^(?:\/file|\[(文件|图片|附件)\])\s+(.+)$/);
    if (!match) continue;
    const tag = match[1];
    const rest = match[2]!.trim();
    // Handle patterns like `/path/to/file.png ![name](/path/to/file.png)` or plain path/url
    const mdMatch = rest.match(/^(\S+)\s+!\[([^\]]*)\]\(([^)]+)\)$/);
    const rawTarget = (mdMatch ? mdMatch[1]! : rest).trim();
    const rawName = mdMatch?.[2]?.trim();
    const redactedTarget = redactor.redactString(rawTarget);
    const redactedName = rawName ? redactor.redactString(rawName) : undefined;
    const isUrl = /^https?:\/\//i.test(redactedTarget) || redactedTarget.startsWith('/api/');
    const kind: TraceExportAttachmentRef['kind'] = tag === '图片'
      ? 'image'
      : inferAttachmentKind(redactedTarget);
    add({
      kind,
      ...(redactedName ? { name: redactedName } : {}),
      ...(isUrl ? { url: redactedTarget } : { path: redactedTarget }),
      source: 'prompt'
    });
  }
  return refs;
}

function extractAttachmentsFromEventData(data: unknown, redactor: TraceRedactor): TraceExportAttachmentRef[] {
  if (!isRecord(data)) return [];
  const rawList = Array.isArray(data.attachments)
    ? data.attachments
    : isRecord(data.attachment)
      ? [data.attachment]
      : [];
  if (!rawList.length) return [];
  const refs: TraceExportAttachmentRef[] = [];
  for (const item of rawList) {
    if (typeof item === 'string') {
      const target = redactor.redactString(item);
      const isUrl = /^https?:\/\//i.test(target) || target.startsWith('/api/');
      refs.push({
        kind: inferAttachmentKind(target),
        ...(isUrl ? { url: target } : { path: target }),
        source: 'event'
      });
      continue;
    }
    if (!isRecord(item)) continue;
    const name = typeof item.name === 'string'
      ? redactor.redactString(item.name)
      : typeof item.filename === 'string'
        ? redactor.redactString(item.filename)
        : typeof item.originalName === 'string'
          ? redactor.redactString(item.originalName)
          : undefined;
    const path = typeof item.path === 'string'
      ? redactor.redactString(item.path)
      : typeof item.filePath === 'string'
        ? redactor.redactString(item.filePath)
        : undefined;
    const url = typeof item.url === 'string'
      ? redactor.redactString(item.url)
      : typeof item.downloadUrl === 'string'
        ? redactor.redactString(item.downloadUrl)
        : undefined;
    const mimeType = typeof item.mimeType === 'string'
      ? item.mimeType
      : typeof item.contentType === 'string'
        ? item.contentType
        : undefined;
    const size = typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : undefined;
    const kind = inferAttachmentKind(name ?? path ?? url, mimeType);
    refs.push({
      kind,
      ...(name ? { name } : {}),
      ...(path ? { path } : {}),
      ...(url ? { url } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(size !== undefined ? { size } : {}),
      source: 'event'
    });
  }
  return refs;
}

function extractErrorCode(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  const candidates = [data.code, data.errorCode, data.statusCode, isRecord(data.detail) ? data.detail.code : undefined, isRecord(data.error) ? data.error.code : undefined];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  }
  return undefined;
}

function computeTimestampDurationMs(startedAt?: unknown, completedAt?: unknown): number | undefined {
  if (typeof startedAt !== 'string' || typeof completedAt !== 'string') return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return end - start;
}

function formatDurationMs(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds - minutes * 60;
  return `${minutes}m ${rem.toFixed(1)}s`;
}

function codeFenceFor(content: string): string {
  let maxRun = 2;
  const matches = content.match(/`{3,}/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) maxRun = run.length;
    }
  }
  return '`'.repeat(maxRun + 1);
}

function formatBlock(content: string, lang = ''): string {
  const fence = codeFenceFor(content);
  const body = content.endsWith('\n') ? content : `${content}\n`;
  return `${fence}${lang}\n${body}${fence}\n`;
}

function formatPayloadForMarkdown(value: unknown): string {
  if (typeof value === 'string') return formatBlock(value, '');
  try {
    return formatBlock(JSON.stringify(value, null, 2), 'json');
  } catch {
    return formatBlock(String(value), '');
  }
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function buildUsageSnapshot(
  detail: SessionUsageDetail | undefined,
  scope: 'session' | 'task',
  taskId: string | undefined,
  redactor: TraceRedactor
): { snapshot?: TraceExportUsageSnapshot; byTaskId: Map<string, SessionUsageTurn> } {
  const byTaskId = new Map<string, SessionUsageTurn>();
  if (!detail) return { byTaskId };
  const sanitizeTurn = (turn: SessionUsageTurn): SessionUsageTurn => ({
    ...turn,
    ...(turn.model ? { model: redactor.redactString(turn.model) } : {})
  });
  const turns = (detail.turns ?? []).map(sanitizeTurn);
  for (const turn of turns) {
    if (turn.taskId) byTaskId.set(turn.taskId, turn);
  }
  if (scope === 'task') {
    const matched = taskId ? turns.filter(turn => turn.taskId === taskId) : [];
    if (!matched.length) return { byTaskId };
    return {
      snapshot: { turns: matched },
      byTaskId
    };
  }
  const hasTotals = detail.totals && detail.totals.turnCount > 0;
  if (!hasTotals && !turns.length) return { byTaskId };
  return {
    snapshot: {
      ...(hasTotals ? { totals: detail.totals } : {}),
      ...(turns.length ? { turns } : {})
    },
    byTaskId
  };
}

function buildSessionSnapshot(
  session: Session,
  agent: TraceExportAgentMeta | undefined,
  lang: 'zh' | 'en',
  redactor: TraceRedactor,
  options: { allowPromptFallbackTitle: boolean }
): TraceExportSessionSnapshot {
  const explicitTitle = session.customTitle?.trim() || sanitizeAgentTitle(session.agentTitle) || undefined;
  const rawTitle = explicitTitle
    || (options.allowPromptFallbackTitle ? session.title?.trim() : (session.titleSource !== 'prompt' ? session.title?.trim() : undefined));
  const safeTitle = rawTitle && session.titleSource !== 'user' && !session.customTitle?.trim()
    ? (resolveSessionTitle({ agentTitle: rawTitle, source: session.source })?.title ?? rawTitle)
    : rawTitle;
  const title = safeTitle ? redactor.redactString(safeTitle) : undefined;
  const sourceId = session.sourceId ? redactor.redactString(session.sourceId) : undefined;
  const error = session.error ? redactor.redactString(session.error) : undefined;
  const systemPrompt = session.systemPrompt ? redactor.redactString(session.systemPrompt) : undefined;
  const cwd = redactor.redactString(session.cwd);
  const model = session.model ? redactor.redactString(session.model) : undefined;
  const agentName = agent?.name?.trim() || undefined;
  const agentVersion = agent?.version?.trim() || undefined;
  return {
    id: session.id,
    ...(title ? { title } : {}),
    agentId: session.agentId,
    ...(agentName ? { agentName } : {}),
    ...(agentVersion ? { agentVersion } : {}),
    state: session.state,
    stateLabel: localizeSessionState(session.state, lang, session.interruptIntent),
    ...(session.interruptIntent ? {
      interruptIntent: session.interruptIntent,
      interruptIntentLabel: localizeInterruptIntent(session.interruptIntent, lang)
    } : {}),
    ...(model ? { model } : {}),
    ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
    ...(session.protocol ? { protocol: session.protocol } : {}),
    ...(session.engine ? { engine: session.engine } : {}),
    ...(session.permissionMode ? { permissionMode: session.permissionMode } : {}),
    ...(session.source ? { source: session.source } : {}),
    ...(sourceId ? { sourceId } : {}),
    ...(session.sshHost ? { sshHost: session.sshHost } : {}),
    cwd,
    runId: session.runId,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.lastMessageAt ? { lastMessageAt: session.lastMessageAt } : {}),
    ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
    ...(error ? { error } : {}),
    ...(systemPrompt ? { systemPrompt } : {})
  };
}

interface EventIterationContext {
  dataSource: TraceExportDataSource;
  sessionId: string;
  scope: 'session' | 'task';
  taskId?: string;
  turnRange?: TurnRange;
  snapshotMaxSequence: number;
  pageSize: number;
  redactor: TraceRedactor;
  summary: TraceExportSummary;
}

/**
 * Stream persisted events via bounded pagination (`getEventPage`), strictly isolated by scope,
 * coalescing consecutive streaming `thinking` / assistant `text` chunks in O(1) memory,
 * and applying the unified recursive redactor to every record.
 */
async function* iterateExportEvents(ctx: EventIterationContext): AsyncGenerator<TraceExportEventRecord> {
  const { dataSource, sessionId, scope, taskId, turnRange, snapshotMaxSequence, pageSize, redactor, summary } = ctx;
  if (snapshotMaxSequence <= 0) return;

  // Determine bounded sequence window
  let cursor = 0;
  let upperBound = snapshotMaxSequence;
  let explicitTaskOnly = false;

  if (scope === 'task') {
    if (turnRange) {
      cursor = Math.max(0, turnRange.startSequence - 1);
      upperBound = Math.min(turnRange.endSequence - 1, snapshotMaxSequence);
      if (upperBound < turnRange.startSequence) return;
    } else {
      // Unanchored task (queued, cancelled, or failed before anchor): only collect explicitly tagged events.
      explicitTaskOnly = true;
    }
  }

  let currentTaskId: string | undefined = scope === 'task' ? taskId : undefined;

  type PendingText = {
    id: string;
    sequence: number;
    endSequence: number;
    mergedCount: number;
    timestamp: string;
    endTimestamp: string;
    type: 'text' | 'thinking';
    role: string;
    taskId?: string;
    baseData: Record<string, unknown>;
    parts: string[];
  };
  let pending: PendingText | undefined;

  const finalizeRecord = (record: TraceExportEventRecord): TraceExportEventRecord => {
    summary.exportedEventCount += 1;
    if (record.type === 'tool_call' || record.type === 'tool_result') {
      summary.toolCallCount += 1;
      if (isRecord(record.data) && record.data.status === 'failed') {
        summary.failedToolCallCount += 1;
      }
    }
    if (record.type === 'error') {
      summary.errorCount += 1;
      if (summary.errors.length < MAX_SUMMARY_ERRORS) {
        const message = isRecord(record.data) && typeof record.data.message === 'string'
          ? record.data.message
          : typeof record.data === 'string'
            ? record.data
            : JSON.stringify(record.data ?? '');
        const code = extractErrorCode(record.data);
        summary.errors.push({
          sequence: record.sequence,
          timestamp: record.timestamp,
          ...(record.taskId ? { taskId: record.taskId } : {}),
          ...(code ? { code } : {}),
          message
        });
      }
    }
    return record;
  };

  const flushPending = (): TraceExportEventRecord | undefined => {
    if (!pending) return undefined;
    const mergedText = redactor.redactString(pending.parts.join(''));
    const redactedBase = redactor.redactValue(pending.baseData);
    const data = { ...redactedBase, text: mergedText };
    const record: TraceExportEventRecord = {
      id: pending.id,
      sequence: pending.sequence,
      ...(pending.mergedCount > 1 ? { endSequence: pending.endSequence, mergedCount: pending.mergedCount } : {}),
      timestamp: pending.timestamp,
      ...(pending.mergedCount > 1 && pending.endTimestamp !== pending.timestamp ? { endTimestamp: pending.endTimestamp } : {}),
      type: pending.type,
      ...(pending.taskId ? { taskId: pending.taskId } : {}),
      data
    };
    pending = undefined;
    return finalizeRecord(record);
  };

  while (cursor < upperBound) {
    const page = await dataSource.getEventPage(sessionId, cursor, pageSize);
    if (!page.length) break;

    for (const event of page) {
      if (event.sequence > upperBound) {
        cursor = upperBound;
        break;
      }
      cursor = event.sequence;

      const explicitId = extractExplicitEventTaskId(event);
      if (scope === 'task') {
        if (explicitTaskOnly) {
          if (explicitId !== taskId) continue;
        } else if (explicitId && explicitId !== taskId) {
          // Strictly isolate single-task export: drop interleaved queued/running task pings or errors from other tasks.
          continue;
        }
      } else {
        const anchorTaskId = isTurnAnchorEvent(event);
        if (anchorTaskId) currentTaskId = anchorTaskId;
      }

      summary.rawEventCount += 1;
      const effectiveTaskId = explicitId ?? currentTaskId;
      const dataObj = isRecord(event.data) ? event.data : undefined;
      const role = typeof dataObj?.role === 'string' ? dataObj.role : 'assistant';
      const isMergeableStreamChunk = Boolean(
        dataObj
        && typeof dataObj.text === 'string'
        && !event.raw
        && !Array.isArray(dataObj.attachments)
        && (event.type === 'thinking' || (event.type === 'text' && role !== 'user'))
      );

      if (isMergeableStreamChunk && (event.type === 'thinking' || event.type === 'text')) {
        if (
          pending
          && (pending.type !== event.type || pending.role !== role || pending.taskId !== effectiveTaskId)
        ) {
          const flushed = flushPending();
          if (flushed) yield flushed;
        }
        if (!pending) {
          const { text: _ignoredText, ...restData } = dataObj!;
          pending = {
            id: event.id,
            sequence: event.sequence,
            endSequence: event.sequence,
            mergedCount: 1,
            timestamp: event.timestamp,
            endTimestamp: event.timestamp,
            type: event.type,
            role,
            ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
            baseData: restData,
            parts: [dataObj!.text as string]
          };
        } else {
          pending.endSequence = event.sequence;
          pending.endTimestamp = event.timestamp;
          pending.mergedCount += 1;
          pending.parts.push(dataObj!.text as string);
        }
        continue;
      }

      const flushed = flushPending();
      if (flushed) yield flushed;

      const redactedData = redactor.redactValue(event.data);
      const redactedRaw = typeof event.raw === 'string' ? redactor.redactString(event.raw) : undefined;
      const eventAttachments = extractAttachmentsFromEventData(event.data, redactor);
      const promptAttachments = event.type === 'text' && role === 'user' && typeof dataObj?.text === 'string'
        ? extractAttachmentsFromPrompt(dataObj.text, redactor)
        : [];
      const attachments = [...eventAttachments, ...promptAttachments];

      yield finalizeRecord({
        id: event.id,
        sequence: event.sequence,
        timestamp: event.timestamp,
        type: event.type,
        ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
        data: redactedData,
        ...(redactedRaw !== undefined ? { raw: redactedRaw } : {}),
        ...(attachments.length ? { attachments } : {})
      });
    }

    if (page.length < pageSize) break;
  }

  const trailing = flushPending();
  if (trailing) yield trailing;
}

function indentMultiline(text: string, prefix: string): string {
  return text.split('\n').map((line, index) => (index === 0 ? line : `${prefix}${line}`)).join('\n');
}

async function* streamJsonDocument(params: {
  metadata: TraceExportMetadata;
  session: TraceExportSessionSnapshot;
  usage?: TraceExportUsageSnapshot;
  tasks: TraceExportTaskSnapshot[];
  eventStream: () => AsyncGenerator<TraceExportEventRecord>;
  summary: TraceExportSummary;
  redactor: TraceRedactor;
}): AsyncGenerator<string> {
  const { metadata, session, usage, tasks, eventStream, summary, redactor } = params;
  const headerFields: Array<[string, unknown]> = [
    ['schemaVersion', TRACE_EXPORT_SCHEMA_VERSION],
    ['format', TRACE_EXPORT_FORMAT_ID],
    ['export', metadata],
    ['session', session],
    ...(usage ? [['usage', usage] as [string, unknown]] : []),
    ['tasks', tasks]
  ];

  yield '{\n';
  for (const [key, value] of headerFields) {
    yield `  ${JSON.stringify(key)}: ${indentMultiline(JSON.stringify(value, null, 2), '  ')},\n`;
  }
  yield '  "events": [';

  let hasEvents = false;
  for await (const event of eventStream()) {
    yield hasEvents ? ',\n' : '\n';
    yield `    ${indentMultiline(JSON.stringify(event, null, 2), '    ')}`;
    hasEvents = true;
  }

  summary.redactionCount = redactor.count;
  const countsByRule = redactor.countsByRule;
  if (metadata.redacted && Object.keys(countsByRule).length > 0) {
    summary.redactionCountsByRule = { ...countsByRule };
  }
  yield hasEvents ? '\n  ],\n' : '],\n';
  yield `  "summary": ${indentMultiline(JSON.stringify(summary, null, 2), '  ')}\n`;
  yield '}\n';
}

function formatSeqSpan(event: TraceExportEventRecord): string {
  return event.endSequence && event.endSequence !== event.sequence
    ? `#${event.sequence}..#${event.endSequence}`
    : `#${event.sequence}`;
}

function formatEventMarkdown(
  event: TraceExportEventRecord,
  strings: TraceExportStrings,
  taskIndexById: ReadonlyMap<string, number>,
  taskSentPromptById: ReadonlyMap<string, { prompt: string; sentPrompt?: string }>
): string {
  const seq = formatSeqSpan(event);
  const timeRange = event.endTimestamp && event.endTimestamp !== event.timestamp
    ? `${event.timestamp} -> ${event.endTimestamp}`
    : event.timestamp;
  const data = isRecord(event.data) ? event.data : undefined;

  if (event.type === 'text') {
    const text = typeof data?.text === 'string' ? data.text : '';
    const role = typeof data?.role === 'string' ? data.role : 'assistant';
    const origin = typeof data?.origin === 'string' ? data.origin : undefined;
    const isUser = role === 'user';
    const headingRole = isUser
      ? (origin ? strings.roleSystem(origin) : strings.roleUser)
      : strings.roleAssistant;
    const mergedTag = event.mergedCount && event.mergedCount > 1 ? ` (${strings.mergedChunksNote(event.mergedCount)})` : '';
    const lines: string[] = [`#### [${timeRange}] ${seq} · ${headingRole}${mergedTag}`, ''];
    if (isUser && event.taskId) {
      const idx = taskIndexById.get(event.taskId);
      lines.push(`- **Task**: ${strings.turnAnchorLabel(idx, event.taskId)}`);
      if (origin) lines.push(`- **${strings.taskOrigin}**: \`${origin}\``);
      lines.push('');
    }
    if (text.trim()) {
      lines.push(formatBlock(text, isUser ? 'text' : 'markdown'));
    }
    if (isUser && event.taskId) {
      const pair = taskSentPromptById.get(event.taskId);
      if (pair?.sentPrompt && pair.sentPrompt !== pair.prompt) {
        lines.push(`<details><summary>${strings.taskSentPromptDiff(pair.sentPrompt.length)}</summary>`, '');
        lines.push(formatBlock(pair.sentPrompt, 'text'));
        lines.push('</details>', '');
      }
    }
    if (event.attachments?.length) {
      lines.push(`**${strings.attachmentsLabel}**:`, '');
      for (const att of event.attachments) {
        const parts = [`kind=\`${att.kind}\``];
        if (att.name) parts.push(`name=\`${att.name}\``);
        if (att.mimeType) parts.push(`mime=\`${att.mimeType}\``);
        if (att.size !== undefined) parts.push(`size=${att.size}`);
        if (att.url) parts.push(`url=\`${att.url}\``);
        if (att.path) parts.push(`path=\`${att.path}\``);
        lines.push(`- ${parts.join(', ')}`);
      }
      lines.push('');
    }
    return lines.join('\n') + '\n';
  }

  if (event.type === 'thinking') {
    const text = typeof data?.text === 'string' ? data.text : '';
    if (!text.trim()) return '';
    return [
      `#### [${timeRange}] ${seq} · \`thinking\``,
      '',
      `<details><summary>${strings.thinkingSummary(text.length, event.mergedCount)}</summary>`,
      '',
      formatBlock(text, 'text'),
      '</details>',
      ''
    ].join('\n') + '\n';
  }

  if (event.type === 'tool_call' || event.type === 'tool_result') {
    const name = typeof data?.name === 'string' && data.name.trim() ? data.name.trim() : 'tool';
    const status = typeof data?.status === 'string' ? data.status : undefined;
    const toolId = typeof data?.id === 'string' ? data.id : undefined;
    const durationMs = computeTimestampDurationMs(data?.startedAt, data?.completedAt);
    const carriedOver = data?.carriedOver === true;
    const lines: string[] = [`#### [${timeRange}] ${seq} · ${strings.toolCallHeading(name, status)}`, ''];
    const meta: string[] = [];
    if (toolId) meta.push(`**${strings.toolId}**: \`${toolId}\``);
    if (status) meta.push(`**${strings.toolStatus}**: \`${status}\``);
    if (durationMs !== undefined) meta.push(`**${strings.toolDuration}**: ${formatDurationMs(durationMs)}`);
    if (carriedOver) meta.push(`**Note**: ${strings.toolCarriedOver} (\`carriedOver: true\`)`);
    if (meta.length) lines.push(`- ${meta.join(' · ')}`, '');
    if (data && data.input !== undefined) {
      lines.push(`**${strings.toolInput}**:`, '', formatPayloadForMarkdown(data.input));
    }
    if (data && data.output !== undefined) {
      lines.push(`**${strings.toolOutput}**:`, '', formatPayloadForMarkdown(data.output));
    }
    if (event.attachments?.length) {
      lines.push(`**${strings.attachmentsLabel}**:`, '', formatPayloadForMarkdown(event.attachments));
    }
    return lines.join('\n') + '\n';
  }

  if (event.type === 'error') {
    const message = typeof data?.message === 'string' ? data.message : JSON.stringify(event.data ?? '');
    const code = extractErrorCode(data);
    const lines: string[] = [
      `#### [${timeRange}] ${seq} · ${strings.errorHeading} (\`error\`)`,
      ''
    ];
    if (code) lines.push(`- **${strings.errorCode}**: \`${code}\``);
    lines.push('', formatBlock(message, 'text'));
    if (data?.detail !== undefined) {
      lines.push(formatPayloadForMarkdown(data.detail));
    }
    return lines.join('\n') + '\n';
  }

  if (event.type === 'permission_request') {
    const title = typeof data?.title === 'string' ? data.title : '';
    const status = typeof data?.status === 'string' ? data.status : '';
    const permId = typeof data?.id === 'string' ? data.id : '';
    return [
      `#### [${timeRange}] ${seq} · ${strings.permissionHeading} (\`permission_request\`)`,
      '',
      `- id=\`${permId}\` · status=\`${status}\`${title ? ` · ${escapeTableCell(title)}` : ''}`,
      '',
      formatPayloadForMarkdown(event.data)
    ].join('\n') + '\n';
  }

  if (event.type === 'completed') {
    const stopReason = typeof data?.stopReason === 'string' ? data.stopReason : undefined;
    return `- **[${timeRange}] ${seq} · ${strings.completedHeading}** (\`completed\`)${stopReason ? ` · \`stopReason=${stopReason}\`` : ''}\n\n`;
  }

  if (event.type === 'status') {
    const state = typeof data?.state === 'string' ? data.state : undefined;
    const summaryText = state ? `\`state=${state}\`` : '';
    const detailKeys = data ? Object.keys(data).filter(k => k !== 'state') : [];
    const compactDetail = detailKeys.length ? ` · ${JSON.stringify(data)}` : '';
    return `- **[${timeRange}] ${seq} · ${strings.statusHeading}** (\`status\`) ${summaryText}${compactDetail}\n\n`;
  }

  if (event.type === 'task') {
    const taskObj = isRecord(data?.task) ? data.task : undefined;
    const tid = typeof taskObj?.id === 'string' ? taskObj.id : event.taskId ?? '';
    const tstatus = typeof taskObj?.status === 'string' ? taskObj.status : '';
    return `- **[${timeRange}] ${seq} · ${strings.taskEventHeading}** (\`task\`) \`${tid}\` -> \`${tstatus}\`\n\n`;
  }

  if (event.type === 'raw_terminal') {
    const text = typeof data?.text === 'string' ? data.text : (event.raw ?? JSON.stringify(event.data ?? ''));
    return [
      `#### [${timeRange}] ${seq} · ${strings.rawTerminalHeading} (\`raw_terminal\`)`,
      '',
      formatBlock(text, 'text')
    ].join('\n') + '\n';
  }

  return [
    `#### [${timeRange}] ${seq} · \`${event.type}\``,
    '',
    formatPayloadForMarkdown(event.data)
  ].join('\n') + '\n';
}

async function* streamMarkdownDocument(params: {
  metadata: TraceExportMetadata;
  session: TraceExportSessionSnapshot;
  usage?: TraceExportUsageSnapshot;
  tasks: TraceExportTaskSnapshot[];
  taskIndexById: ReadonlyMap<string, number>;
  unanchoredSingleTask: boolean;
  eventStream: () => AsyncGenerator<TraceExportEventRecord>;
  summary: TraceExportSummary;
  redactor: TraceRedactor;
}): AsyncGenerator<string> {
  const { metadata, session, usage, tasks, taskIndexById, unanchoredSingleTask, eventStream, summary, redactor } = params;
  const strings = getTraceExportStrings(metadata.lang);
  const title = metadata.scope === 'task' ? strings.titleTask : strings.titleSession;

  const bannerIcon = metadata.redacted ? '🔒' : '⚠️';
  const headerLines: string[] = [
    `# ${title}`,
    '',
    `> ${bannerIcon} ${strings.redactionBanner(metadata.redactionPolicy, metadata.redactionRules)}`,
    ''
  ];

  if (metadata.inProgress && metadata.cutoffNote) {
    headerLines.push(`> ⚠️ ${metadata.cutoffNote}`, '');
  }

  // Metadata table (only include collected fields, never fabricate)
  const metaRows: Array<[string, string]> = [];
  const scopeDesc = metadata.scope === 'task' && metadata.taskId
    ? strings.scopeTaskLabel(metadata.taskId, taskIndexById.get(metadata.taskId))
    : strings.scopeSessionLabel;
  metaRows.push([strings.fieldScope, scopeDesc]);
  metaRows.push([strings.fieldRedaction, strings.redactionStatusValue(metadata.redactionPolicy, metadata.redactionRules)]);
  metaRows.push([strings.fieldExportedAt, `\`${metadata.exportedAt}\``]);
  if (metadata.inProgress && metadata.cutoffAt) {
    metaRows.push([strings.fieldCutoffAt, `\`${metadata.cutoffAt}\``]);
  }
  metaRows.push([strings.fieldSchemaVersion, `\`${TRACE_EXPORT_SCHEMA_VERSION}\``]);
  if (metadata.agentDockVersion) {
    metaRows.push([strings.fieldAgentDockVersion, `\`${metadata.agentDockVersion}\``]);
  }
  metaRows.push([strings.fieldSessionId, `\`${session.id}\``]);
  if (session.title) metaRows.push([strings.fieldTitle, escapeTableCell(session.title)]);
  metaRows.push([strings.fieldState, `\`${session.state}\` (${session.stateLabel})`]);
  if (session.interruptIntent) {
    metaRows.push([strings.fieldInterruptIntent, `\`${session.interruptIntent}\`${session.interruptIntentLabel ? ` (${session.interruptIntentLabel})` : ''}`]);
  }
  const agentCell = [
    session.agentName ? `${escapeTableCell(session.agentName)} (\`${session.agentId}\`)` : `\`${session.agentId}\``,
    session.agentVersion ? `v${escapeTableCell(session.agentVersion)}` : ''
  ].filter(Boolean).join(' · ');
  metaRows.push([strings.fieldAgent, agentCell]);
  if (session.model) metaRows.push([strings.fieldModel, `\`${escapeTableCell(session.model)}\``]);
  if (session.reasoningEffort) metaRows.push([strings.fieldReasoningEffort, `\`${escapeTableCell(session.reasoningEffort)}\``]);
  if (session.engine) metaRows.push([strings.fieldEngine, `\`${session.engine}\``]);
  if (session.protocol) metaRows.push([strings.fieldProtocol, `\`${session.protocol}\``]);
  if (session.permissionMode) metaRows.push([strings.fieldPermissionMode, `\`${session.permissionMode}\``]);
  if (session.source) {
    metaRows.push([strings.fieldSource, session.sourceId ? `\`${session.source}\` (\`${escapeTableCell(session.sourceId)}\`)` : `\`${session.source}\``]);
  }
  if (session.sshHost) metaRows.push([strings.fieldSshHost, `\`${escapeTableCell(session.sshHost)}\``]);
  metaRows.push([strings.fieldCwd, `\`${escapeTableCell(session.cwd)}\``]);
  metaRows.push([strings.fieldRunId, `\`${session.runId}\``]);
  metaRows.push([strings.fieldCreatedAt, `\`${session.createdAt}\``]);
  metaRows.push([strings.fieldUpdatedAt, `\`${session.updatedAt}\``]);
  if (session.lastMessageAt) metaRows.push([strings.fieldLastMessageAt, `\`${session.lastMessageAt}\``]);
  if (session.archivedAt) metaRows.push([strings.fieldArchivedAt, `\`${session.archivedAt}\``]);
  if (session.error) metaRows.push([strings.fieldSessionError, escapeTableCell(session.error)]);

  headerLines.push(`## ${strings.sectionMetadata}`, '', '| Field | Value |', '| --- | --- |');
  for (const [k, v] of metaRows) {
    headerLines.push(`| ${escapeTableCell(k)} | ${v} |`);
  }
  headerLines.push('');

  // Usage section (only when actually collected)
  if (usage) {
    const usageRows: Array<[string, string]> = [];
    if (usage.totals) {
      const totals = usage.totals;
      usageRows.push([strings.fieldTurnCount, String(totals.turnCount)]);
      usageRows.push([
        strings.fieldTokens,
        `total=${totals.totalTokens}, input=${totals.inputTokens}, output=${totals.outputTokens}, cacheRead=${totals.cacheReadTokens}, cacheWrite=${totals.cacheWriteTokens}, thought=${totals.thoughtTokens}`
      ]);
      if (totals.costUsd > 0) usageRows.push([strings.fieldCostUsd, `$${totals.costUsd}`]);
      if (totals.totalDurationMs > 0) usageRows.push([strings.fieldDurationMs, `${formatDurationMs(totals.totalDurationMs)} (${totals.totalDurationMs}ms)`]);
      if (totals.totalGenerationMs > 0) usageRows.push([strings.fieldGenerationMs, `${formatDurationMs(totals.totalGenerationMs)} (${totals.totalGenerationMs}ms)`]);
      if (totals.avgTps !== null) usageRows.push([strings.fieldAvgTps, `${totals.avgTps} tok/s`]);
    } else if (usage.turns?.length === 1) {
      const turn = usage.turns[0]!;
      usageRows.push([
        strings.fieldTokens,
        `total=${turn.totalTokens}, input=${turn.inputTokens}, output=${turn.outputTokens}, cacheRead=${turn.cacheReadTokens}, cacheWrite=${turn.cacheWriteTokens}, thought=${turn.thoughtTokens}`
      ]);
      if (typeof turn.costUsd === 'number') usageRows.push([strings.fieldCostUsd, `$${turn.costUsd}`]);
      if (typeof turn.durationMs === 'number') usageRows.push([strings.fieldDurationMs, `${formatDurationMs(turn.durationMs)} (${turn.durationMs}ms)`]);
      if (typeof turn.generationMs === 'number') usageRows.push([strings.fieldGenerationMs, `${formatDurationMs(turn.generationMs)} (${turn.generationMs}ms)`]);
      if (typeof turn.ttftMs === 'number') usageRows.push([strings.fieldTtftMs, `${formatDurationMs(turn.ttftMs)} (${turn.ttftMs}ms)`]);
      if (turn.tps !== null) usageRows.push([strings.fieldAvgTps, `${turn.tps} tok/s`]);
    }
    if (usageRows.length) {
      headerLines.push(`## ${strings.sectionUsage}`, '', '| Metric | Value |', '| --- | --- |');
      for (const [k, v] of usageRows) headerLines.push(`| ${escapeTableCell(k)} | ${escapeTableCell(v)} |`);
      headerLines.push('');
    }
  }

  // System Prompt
  if (session.systemPrompt) {
    headerLines.push(
      `## ${strings.sectionSystemPrompt}`,
      '',
      `<details><summary>${strings.systemPromptSummary(session.systemPrompt.length, metadata.redacted)}</summary>`,
      '',
      formatBlock(session.systemPrompt, 'text'),
      '</details>',
      ''
    );
  }

  // Tasks overview
  headerLines.push(`## ${strings.sectionTasks}`, '');
  if (!tasks.length) {
    headerLines.push(strings.noTasks, '');
  } else {
    for (const task of tasks) {
      headerLines.push(`### ${strings.taskHeader(task.index, task.id, task.status, task.statusLabel)}`, '');
      const taskMeta: string[] = [
        `${strings.fieldCreatedAt}: \`${task.createdAt}\``,
        `${strings.fieldUpdatedAt}: \`${task.updatedAt}\``
      ];
      if (task.origin) taskMeta.push(`${strings.taskOrigin}: \`${task.origin}\``);
      if (task.turnRange) taskMeta.push(`${strings.taskTurnRange}: \`#${task.turnRange.startSequence}..#${Math.max(task.turnRange.startSequence, task.turnRange.endSequence - 1)}\``);
      if (typeof task.usage?.durationMs === 'number') {
        taskMeta.push(`${strings.fieldDurationMs}: ${formatDurationMs(task.usage.durationMs)} (${task.usage.durationMs}ms)`);
      }
      if (task.usage?.totalTokens) {
        taskMeta.push(`${strings.fieldTokens}: total=${task.usage.totalTokens} (in=${task.usage.inputTokens}, out=${task.usage.outputTokens})`);
      }
      headerLines.push(`- ${taskMeta.join(' · ')}`, '');
      if (task.attachments?.length) {
        headerLines.push(`- **${strings.taskAttachments}**: ${task.attachments.map(a => `\`${a.name ?? a.url ?? a.path ?? a.kind}\``).join(', ')}`, '');
      }
      headerLines.push(`**${strings.taskPrompt}**:`, '', formatBlock(task.prompt, 'text'));
      if (task.sentPrompt && task.sentPrompt !== task.prompt) {
        headerLines.push(`<details><summary>${strings.taskSentPromptDiff(task.sentPrompt.length)}</summary>`, '', formatBlock(task.sentPrompt, 'text'), '</details>', '');
      }
      if (task.finalText) {
        headerLines.push(`**${strings.taskFinalText}**:`, '', formatBlock(task.finalText, 'markdown'));
      }
    }
  }

  headerLines.push(`## ${strings.sectionTimeline}`, '');
  if (unanchoredSingleTask) {
    headerLines.push(`> ℹ️ ${strings.unanchoredTaskNote}`, '');
  }
  yield headerLines.join('\n');

  const taskSentPromptById = new Map<string, { prompt: string; sentPrompt?: string }>();
  for (const task of tasks) {
    taskSentPromptById.set(task.id, { prompt: task.prompt, ...(task.sentPrompt ? { sentPrompt: task.sentPrompt } : {}) });
  }

  let yieldedAnyEvent = false;
  let lastTurnHeadingTaskId: string | undefined;
  for await (const event of eventStream()) {
    yieldedAnyEvent = true;
    if (metadata.scope === 'session' && event.taskId && event.taskId !== lastTurnHeadingTaskId && event.type === 'text' && isRecord(event.data) && event.data.role === 'user') {
      lastTurnHeadingTaskId = event.taskId;
      yield `### ${strings.turnAnchorLabel(taskIndexById.get(event.taskId), event.taskId)}\n\n`;
    }
    const rendered = formatEventMarkdown(event, strings, taskIndexById, taskSentPromptById);
    if (rendered) yield rendered;
  }

  if (!yieldedAnyEvent) {
    yield `${strings.noEvents}\n\n`;
  }

  summary.redactionCount = redactor.count;
  const countsByRule = redactor.countsByRule;
  const ruleEntries = metadata.redactionRules
    .map(rule => [rule, countsByRule[rule] ?? 0] as const)
    .filter(([, value]) => value > 0);
  if (metadata.redacted && ruleEntries.length > 0) {
    summary.redactionCountsByRule = Object.fromEntries(ruleEntries);
  }
  const statusBreakdown = Object.entries(summary.taskStatusCounts)
    .map(([status, count]) => `\`${status}\`: ${count}`)
    .join(', ');
  const redactionBreakdown = ruleEntries
    .map(([rule, count]) => `${localizeRedactionRule(rule, metadata.lang)}: ${count}`)
    .join(', ');
  const redactionSummaryValue = metadata.redacted
    ? `${summary.redactionCount}${redactionBreakdown ? ` (${redactionBreakdown})` : ''}`
    : strings.summaryRedactionsUnredacted;

  const footerLines: string[] = [
    `## ${strings.sectionSummary}`,
    '',
    `- **${strings.summaryTasks}**: ${summary.taskCount}${statusBreakdown ? ` (${statusBreakdown})` : ''}`,
    `- **${strings.summaryRawEvents}**: ${summary.rawEventCount}`,
    `- **${strings.summaryExportedEvents}**: ${summary.exportedEventCount}`,
    `- **${strings.summaryToolCalls}**: ${summary.toolCallCount}${summary.failedToolCallCount > 0 ? ` (\`failed\`: ${summary.failedToolCallCount})` : ''}`,
    `- **${strings.summaryErrors}**: ${summary.errorCount}`,
    `- **${strings.summaryRedactions}**: ${redactionSummaryValue}`,
    ''
  ];

  if (summary.errors.length > 0) {
    footerLines.push(`### ${strings.summaryErrorList}`, '');
    for (const err of summary.errors) {
      const codePart = err.code ? ` [\`${err.code}\`]` : '';
      const taskPart = err.taskId ? ` (\`${err.taskId}\`)` : '';
      const compact = err.message.replace(/\s+/g, ' ').trim();
      footerLines.push(`- \`[${err.timestamp}] #${err.sequence}\`${taskPart}${codePart}: ${compact}`);
    }
    footerLines.push('');
  }

  footerLines.push(`---`, '', `> ${metadata.warning}`, '');
  yield footerLines.join('\n');
}

export async function prepareTraceExport(
  dataSource: TraceExportDataSource,
  options: TraceExportOptions
): Promise<PreparedTraceExport> {
  const sessionId = options.sessionId.trim();
  if (!sessionId) {
    throw new RuntimeError('INVALID_SESSION_ID', 'Session ID is required', 400);
  }

  const format = options.format ?? normalizeTraceExportFormat(options.format) ?? 'md';
  const lang = options.lang ?? normalizeTraceExportLang(options.lang) ?? 'zh';
  const scope = options.scope ?? (options.taskId?.trim() ? 'task' : 'session');
  const taskId = options.taskId?.trim() || undefined;

  if (scope === 'task' && !taskId) {
    throw new RuntimeError('TASK_ID_REQUIRED', 'taskId is required when scope is task', 400);
  }

  const session = await dataSource.getSession(sessionId);
  if (!session) {
    throw new RuntimeError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`, 404);
  }

  const exportedAt = (options.now ?? (() => new Date().toISOString()))();
  const pageSize = Math.max(1, Math.min(5_000, Math.floor(options.pageSize ?? DEFAULT_PAGE_SIZE)));

  const effectiveRedaction = resolveEffectiveRedaction({
    ...(options.redact !== undefined ? { redact: options.redact } : {}),
    ...(options.redactRules !== undefined ? { redactRules: options.redactRules } : {})
  });
  const needsLiteralSecrets = effectiveRedaction.redacted && effectiveRedaction.rules.includes('fields');

  const [rawTasks, turns, snapshotMaxSequence, agent, usageDetail, sourceSecrets, configSecrets] = await Promise.all([
    dataSource.getTasks(sessionId),
    dataSource.getTurns(sessionId),
    dataSource.maxEventSequence(sessionId),
    dataSource.getAgent ? dataSource.getAgent(session.agentId).catch(() => undefined) : Promise.resolve(undefined),
    dataSource.getSessionUsage ? dataSource.getSessionUsage(sessionId).catch(() => undefined) : Promise.resolve(undefined),
    needsLiteralSecrets && dataSource.getExtraSecrets ? dataSource.getExtraSecrets().catch(() => []) : Promise.resolve([]),
    needsLiteralSecrets ? collectKnownConfigSecrets(dataSource.config) : Promise.resolve([])
  ]);

  const sortedTasks = [...rawTasks].sort((left, right) => {
    const cmp = left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0;
    return cmp || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  });

  const taskIndexById = new Map<string, number>();
  sortedTasks.forEach((task, idx) => taskIndexById.set(task.id, idx + 1));

  const turnRangeByTaskId = new Map<string, TurnRange>();
  for (const turn of turns) turnRangeByTaskId.set(turn.taskId, turn);

  let selectedRawTasks: TaskRecord[];
  let selectedTurnRange: TurnRange | undefined;
  let inProgress = false;

  if (scope === 'task') {
    const target = sortedTasks.find(item => item.id === taskId);
    if (!target) {
      throw new RuntimeError('TASK_NOT_FOUND', `Task not found in session ${sessionId}: ${taskId}`, 404);
    }
    selectedRawTasks = [target];
    selectedTurnRange = turnRangeByTaskId.get(target.id);
    const isLatestTask = sortedTasks.at(-1)?.id === target.id;
    inProgress = ACTIVE_TASK_STATUSES.has(target.status)
      || (isLatestTask && ACTIVE_SESSION_STATES.has(session.state));
  } else {
    selectedRawTasks = sortedTasks;
    inProgress = ACTIVE_SESSION_STATES.has(session.state)
      || sortedTasks.some(task => ACTIVE_TASK_STATUSES.has(task.status));
  }

  const redactor = createTraceRedactor(
    needsLiteralSecrets ? [...sourceSecrets, ...configSecrets] : [],
    { enabled: effectiveRedaction.redacted, rules: effectiveRedaction.rules }
  );
  const strings = getTraceExportStrings(lang);

  const allowPromptFallbackTitle = scope === 'session' || sortedTasks[0]?.id === taskId;
  const sessionSnapshot = buildSessionSnapshot(session, agent, lang, redactor, { allowPromptFallbackTitle });
  const { snapshot: usageSnapshot, byTaskId: usageByTaskId } = buildUsageSnapshot(usageDetail, scope, taskId, redactor);

  const taskSnapshots: TraceExportTaskSnapshot[] = selectedRawTasks.map(task => {
    const prompt = redactor.redactString(task.prompt);
    const sentPrompt = task.sentPrompt ? redactor.redactString(task.sentPrompt) : undefined;
    const finalText = task.finalText ? redactor.redactString(task.finalText) : undefined;
    const attachments = extractAttachmentsFromPrompt(task.prompt, redactor);
    const turnRange = turnRangeByTaskId.get(task.id);
    const taskUsage = usageByTaskId.get(task.id);
    return {
      id: task.id,
      index: taskIndexById.get(task.id) ?? 1,
      status: task.status,
      statusLabel: localizeTaskStatus(task.status, lang),
      ...(task.origin ? { origin: task.origin } : {}),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      prompt,
      ...(sentPrompt ? { sentPrompt } : {}),
      ...(finalText ? { finalText } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(turnRange ? { turnRange: { startSequence: turnRange.startSequence, endSequence: turnRange.endSequence } } : {}),
      ...(taskUsage ? { usage: taskUsage } : {})
    };
  });

  const metadata: TraceExportMetadata = {
    scope,
    ...(scope === 'task' && taskId ? { taskId } : {}),
    lang,
    exportedAt,
    inProgress,
    ...(inProgress ? {
      cutoffAt: exportedAt,
      cutoffNote: strings.inProgressCutoffNote(exportedAt, snapshotMaxSequence)
    } : {}),
    snapshotMaxSequence,
    redacted: effectiveRedaction.redacted,
    redactionPolicy: effectiveRedaction.policy,
    redactionRules: effectiveRedaction.rules,
    warning: effectiveRedaction.redacted ? strings.privacyWarning : strings.rawPrivacyWarning,
    ...(dataSource.appVersion ? { agentDockVersion: dataSource.appVersion } : {})
  };

  const taskStatusCounts: Record<string, number> = {};
  for (const task of taskSnapshots) {
    taskStatusCounts[task.status] = (taskStatusCounts[task.status] ?? 0) + 1;
  }

  const filename = buildTraceExportFilename({
    sessionId: session.id,
    scope,
    ...(scope === 'task' && taskId ? { taskId } : {}),
    format,
    exportedAt,
    redacted: effectiveRedaction.redacted
  });
  const contentType = format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8';
  const unanchoredSingleTask = scope === 'task' && !selectedTurnRange;

  const stream = (): AsyncGenerator<string> => {
    const summary: TraceExportSummary = {
      taskCount: taskSnapshots.length,
      taskStatusCounts: { ...taskStatusCounts },
      rawEventCount: 0,
      exportedEventCount: 0,
      toolCallCount: 0,
      failedToolCallCount: 0,
      errorCount: 0,
      redactionCount: redactor.count,
      errors: []
    };
    const eventStream = () => iterateExportEvents({
      dataSource,
      sessionId: session.id,
      scope,
      ...(scope === 'task' && taskId ? { taskId } : {}),
      ...(selectedTurnRange ? { turnRange: selectedTurnRange } : {}),
      snapshotMaxSequence,
      pageSize,
      redactor,
      summary
    });
    if (format === 'json') {
      return streamJsonDocument({
        metadata,
        session: sessionSnapshot,
        ...(usageSnapshot ? { usage: usageSnapshot } : {}),
        tasks: taskSnapshots,
        eventStream,
        summary,
        redactor
      });
    }
    return streamMarkdownDocument({
      metadata,
      session: sessionSnapshot,
      ...(usageSnapshot ? { usage: usageSnapshot } : {}),
      tasks: taskSnapshots,
      taskIndexById,
      unanchoredSingleTask,
      eventStream,
      summary,
      redactor
    });
  };

  return {
    format,
    lang,
    scope,
    ...(scope === 'task' && taskId ? { taskId } : {}),
    filename,
    contentType,
    schemaVersion: TRACE_EXPORT_SCHEMA_VERSION,
    metadata,
    session: sessionSnapshot,
    ...(usageSnapshot ? { usage: usageSnapshot } : {}),
    tasks: taskSnapshots,
    stream
  };
}

/** Convenience helper for tests and callers that want the full rendered string. */
export async function exportTraceToString(
  dataSource: TraceExportDataSource,
  options: TraceExportOptions
): Promise<{ prepared: PreparedTraceExport; content: string }> {
  const prepared = await prepareTraceExport(dataSource, options);
  const chunks: string[] = [];
  for await (const chunk of prepared.stream()) chunks.push(chunk);
  return { prepared, content: chunks.join('') };
}

export {
  normalizeTraceExportFormat,
  normalizeTraceExportLang,
  normalizeTraceExportRedact,
  normalizeTraceExportRedactRules,
  normalizeTraceExportScope
};
