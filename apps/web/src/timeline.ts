import type { DockEvent, Task } from './api';
import { bi, getCurrentLocale } from './i18n';
import { busyStates } from './session-states';
import { agentWarningPrefix, isAgentStreamErrorText, isCarriedOverToolCall, isTurnActivity, isTurnStatusFailure, pickFinalAssistantEntry, stripAgentStreamErrorSuffix, summarizeHerderBlockedPrompt, type Locale } from '@agent-dock/agent-dock-shared';

/** 表情触发的轮次（飞书 reaction；也用于兼容历史静默触发记录）：没有用户气泡。 */
export const EMOJI_TRIGGER_ORIGIN = 'emoji';

export type TimelineEvent = DockEvent & { data: DockEvent['data'] & { role?: 'user' | 'assistant' } };
/**
 * 刚提交、还没在服务端开始执行的消息。
 *
 * placement 在提交那一刻定死：马上会执行的进时间线（带「发送中」圈），要排队的只进「等待发送」面板。
 * 过去按「服务端返回 queued + 会话是否 busy」事后推算落点，排队消息会先插进时间线、等响应回来
 * 再挪进面板——时间线里正在跑的那一轮被它挤成「上一轮」整块折叠，再展开，页面明显弹一下。
 *
 * settled：任务已开始（或已取消/结束），这条不再渲染；保留下来只为把 id 借给这个任务的用户行做
 * React key（见 timelineRowKey），让气泡从「发送中」到真实事件始终是同一个 DOM 节点。
 */
export type OptimisticMessage = { id: string; prompt: string; origin?: string; interactionKey?: string; createdAt: string; placement: 'timeline' | 'queue'; interrupting?: boolean; taskId?: string; settled?: boolean };
/** 「等待发送」面板的一行：服务端已入队的任务；pending 是刚提交、服务端还没确认的消息，不能操作。 */
export type QueuedTask = Task & { pending?: true };
export type TimelineActivityGroup = { id: string; label: string; labelTitle: string; events: TimelineEvent[]; startedAt: string; completedAt?: string };
/** 同一轮的片段共享 turnId、发送/完成时间与任务状态，渲染时据此合并成一个悬停区域。 */
export type TimelineSectionMeta = { terminal: boolean; sentAt?: string; completedAt?: string; turnId: string; taskStatus?: string };
export type TimelineSection =
  | ({ kind: 'event'; event: TimelineEvent; final: boolean } & TimelineSectionMeta)
  | ({
      kind: 'activity';
      id: string;
      groups: TimelineActivityGroup[];
      hasAnswer: boolean;
      taskStatus: string;
      isLatestTurn: boolean;
      /** 是否为进行中轮次里仍活跃的过程块（位于末尾或含未终态工具）；前置已收口过程块为 false，默认紧凑折叠。 */
      isActiveTail?: boolean;
      startedAt: string;
      completedAt?: string;
    } & TimelineSectionMeta);

export type TimelineTurn = {
  turnId: string;
  sections: TimelineSection[];
  terminal: boolean;
  sentAt?: string;
  completedAt?: string;
  taskStatus?: string;
};

/**
 * 单个事件「渲染相关内容」的轻量签名：sequence 覆盖新增/替换，
 * 文本长度覆盖 token 流式增长（同事件原地更新），status/completedAt 覆盖工具卡翻转，
 * JSON 长度兜底 tool input/output 变化。不能直接 JSON.stringify 全量 data：
 * 大 output 会让每次 SSE 批都付出全文序列化成本。
 */
// 每个时间线事件算一次签名就够：memo 比较器每次父级渲染都会对所有历史项重新调用，
// 其中工具事件还要 JSON.stringify 输入输出。算完缓存，后续渲染 O(1)。
// 注意：增量构建会就地改写正在合并的事件（流式文本、工具状态），那些位置必须主动失效。
const renderSignatureCache = new WeakMap<TimelineEvent, string>();

export function eventRenderSignature(event: TimelineEvent): string {
  const cached = renderSignatureCache.get(event);
  if (cached !== undefined) return cached;
  const data = event.data as Record<string, unknown>;
  const text = typeof data.text === 'string' ? data.text.length : 0;
  const optimistic = data.optimistic ? (data.interrupting ? ':optimistic:interrupting' : ':optimistic') : '';
  const toolPayload = event.type === 'tool_call' || event.type === 'tool_result'
    ? `:${data.status as string ?? ''}:${typeof data.completedAt === 'string' ? 1 : 0}:${JSON.stringify(data.input ?? '').length + JSON.stringify(data.output ?? '').length}`
    : '';
  const signature = `${event.sequence}.${text}${optimistic}${toolPayload}`;
  renderSignatureCache.set(event, signature);
  return signature;
}

const groupSignatureCache = new WeakMap<TimelineActivityGroup, string>();

/** 阶段组签名：id 稳定身份 + 组内事件的渲染签名序列。 */
export function groupRenderSignature(group: TimelineActivityGroup): string {
  const cached = groupSignatureCache.get(group);
  if (cached !== undefined) return cached;
  const signature = `${group.id}|${group.events.map(eventRenderSignature).join(',')}`;
  groupSignatureCache.set(group, signature);
  return signature;
}

// timestamp 是 ISO-8601，同长同格式，字典序即时间序：直接用 < / > 比而不用
// localeCompare，后者要走 Intl 排序规则，94145 条事件实测 14.4ms vs 8.3ms。
const compareByTimestampThenSequence = (left: DockEvent, right: DockEvent) =>
  (left.timestamp < right.timestamp ? -1 : left.timestamp > right.timestamp ? 1 : 0) || left.sequence - right.sequence;

/**
 * 事件绝大多数时候已经有序（服务端按 sequence 出，SSE 也按序写入），
 * 先线性扫一遍确认，有序就跳过排序：94145 条事件实测 14.4ms → 5.9ms。
 *
 * 不能假定一定有序：tasks 补出来的历史用户消息 sequence 固定为 -1，按 timestamp
 * 插在中间，合并后必然乱序，所以守卫要检查合并后的数组而不是原始 events。
 */
function sortByTimestampThenSequence(source: DockEvent[]): DockEvent[] {
  for (let index = 1; index < source.length; index++) {
    if (compareByTimestampThenSequence(source[index - 1]!, source[index]!) > 0) {
      return source.sort(compareByTimestampThenSequence);
    }
  }
  return source;
}

function compactCommand(value: unknown) {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim() || undefined;
  if (Array.isArray(value) && value.every(part => ['string', 'number', 'boolean'].includes(typeof part))) return value.map(String).join(' ').replace(/\s+/g, ' ').trim() || undefined;
}

export function toolCommand(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const record = input as Record<string, unknown>;
  return compactCommand(record.command) ?? compactCommand(record.cmd) ?? compactCommand(record.CommandLine);
}

export function toolDisplayName(data: TimelineEvent['data']) {
  return toolCommand(data.input) ?? (typeof data.name === 'string' && data.name.trim() ? data.name.trim() : bi("工具调用", "Tool Call"));
}

export function toolDescription(data: TimelineEvent['data']) {
  const input = data.input && typeof data.input === 'object' && !Array.isArray(data.input) ? data.input as Record<string, unknown> : undefined;
  const value = input?.description ?? input?.command_description ?? input?.toolSummary ?? data.description;
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() || undefined : undefined;
}

function mergedToolName(previous: unknown, current: unknown) {
  const before = typeof previous === 'string' ? previous.trim() : '';
  const after = typeof current === 'string' ? current.trim() : '';
  const specificity = (name: string) => /^(?:tool(?: call)?)$/i.test(name)
    ? 0
    : /^(?:terminal|read file|edit|write|fetch|find|web search|preparing file…)$/i.test(name)
      ? 1
      : name ? 2 : -1;
  if (!after || specificity(after) < specificity(before)) return before || after || bi("工具调用", "Tool Call");
  return after;
}

function warningText(event: TimelineEvent) {
  if (event.type !== 'text' || event.data.role === 'user' || typeof event.data.text !== 'string') return;
  const text = event.data.text.trim();
  if (!agentWarningPrefix.test(text)) return;
  return text.replace(agentWarningPrefix, '').trim();
}

function taskInteractionInstanceKey(task: Pick<Task, 'origin' | 'prompt'>): string | undefined {
  if (!task.origin) return undefined;
  const trimmed = task.prompt?.trim();
  if (!trimmed || !trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const instanceId = typeof parsed.questionId === 'string' && parsed.questionId
      ? parsed.questionId
      : typeof parsed.actionId === 'string' && parsed.actionId
        ? parsed.actionId
        : typeof parsed.instanceId === 'string' && parsed.instanceId
          ? parsed.instanceId
          : undefined;
    return instanceId ? `${task.origin}:${instanceId}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 乐观消息对应的服务端任务：已绑定 taskId 的按 id 找；还没绑定的（send/interact 响应还没回来，SSE 先到）
 * 交互卡片按 `interactionKey`（origin + instanceId，无视毫秒级时间戳差异）、普通消息按同文本在 5 秒窗口内认领。
 */
function matchOptimisticTask(message: OptimisticMessage, tasks: Task[], claimed: ReadonlySet<string>): Task | undefined {
  if (message.taskId) return tasks.find(task => task.id === message.taskId);
  return tasks.find(task => {
    if (claimed.has(task.id)) return false;
    if (Math.abs(Date.parse(task.createdAt) - Date.parse(message.createdAt)) >= 5_000) return false;
    if (message.interactionKey) {
      return taskInteractionInstanceKey(task) === message.interactionKey;
    }
    return task.prompt === message.prompt;
  });
}

const claimedTaskIds = (messages: OptimisticMessage[]) => new Set(messages.flatMap(message => message.taskId ? [message.taskId] : []));

/**
 * 服务端任务信息到达（send 响应或 SSE task 事件）时更新乐观消息：绑定 taskId；任务一旦离开
 * queued 就标记 settled，之后不再回退（2 秒一次的 tasks 轮询可能带回旧的 queued 快照）。
 * optimisticId 给定时只认这一条（send 响应知道是哪条）；否则按 matchOptimisticTask 认领。
 * 没有变化时原样返回同一个数组，不触发重渲染。
 */
export function bindOptimisticTask(messages: OptimisticMessage[], task: Task, optimisticId?: string): OptimisticMessage[] {
  let index = optimisticId ? messages.findIndex(message => message.id === optimisticId) : messages.findIndex(message => message.taskId === task.id);
  if (index < 0 && !optimisticId) {
    const claimed = claimedTaskIds(messages);
    index = messages.findIndex(message => !message.settled && matchOptimisticTask(message, [task], claimed) === task);
  }
  if (index < 0) return messages;
  const message = messages[index]!;
  const settled = Boolean(message.settled) || task.status !== 'queued';
  if (message.taskId === task.id && Boolean(message.settled) === settled) return messages;
  const next = [...messages];
  next[index] = { ...message, taskId: task.id, ...(settled ? { settled: true } : {}) };
  return next;
}

/** 乐观消息借给任务的 React key：taskId → 乐观消息 id。 */
export function optimisticRowKeys(messages: OptimisticMessage[]): Map<string, string> {
  return new Map(messages.flatMap(message => message.taskId ? [[message.taskId, message.id] as const] : []));
}

/**
 * 时间线行的 React key。
 *
 * 同一条用户消息会依次以「乐观气泡 → tasks 补出的 task-event 行 → 服务端真实事件」三种身份出现，
 * id 各不相同。直接拿 id 当 key，气泡会连着重挂三次、每次从透明重播入场动画（实测 150ms 内闪三下）。
 * 绑定过任务的乐观消息把自己的 id 借给这个任务的用户行，三种身份共用同一个 key。
 */
export function timelineRowKey(event: TimelineEvent, rowKeys: ReadonlyMap<string, string>): string {
  if (event.type === 'text' && event.data.role === 'user' && !event.data.optimistic && typeof event.data.taskId === 'string') return rowKeys.get(event.data.taskId) ?? event.id;
  return event.id;
}

/**
 * 「等待发送」面板里该列的任务，与时间线互补：每条消息任何时刻只在一边出现，也不会两边都不显示。
 *
 * - 服务端对 send 一律返回 status='queued'，即使会话空闲、这条马上就会执行；上一条完成到队首切成
 *   running 之间会话也会短暂落到 completed。所以不 busy 时队首算「即将开始」，不列——
 *   除非它是本页提交时就定在面板里的，开始执行前不挪走，免得它在面板和时间线之间来回跳。
 * - 本页提交时定在时间线里的（带「发送中」圈的气泡）不进面板，哪怕会话已经 busy。
 * - 定在面板里、服务端还没确认的消息先以 pending 行出现在末尾，响应回来后换成真实任务。
 */
const NO_HIDDEN_ORIGINS: ReadonlySet<string> = new Set();

export function waitingQueuedTasks(tasks: Task[] | undefined, sessionBusy: boolean, optimisticMessages: OptimisticMessage[] = EMPTY_OPTIMISTIC, hiddenOrigins: ReadonlySet<string> = NO_HIDDEN_ORIGINS): QueuedTask[] {
  // 表情触发的轮次也走同一个 queue，但它不是用户可见的待发送消息：不能出现在「等待发送」面板里，
  // 否则完整 prompt 会暴露并可被编辑/取消。过滤要发生在判断队首之前，隐藏项仍占着队列位置。
  const list = (tasks ?? []).filter(task => !task.origin || !hiddenOrigins.has(task.origin));
  const live = optimisticMessages.filter(message => !message.settled);
  const claimed = claimedTaskIds(optimisticMessages);
  const all = optimisticMessages.map(message => ({ message, task: matchOptimisticTask(message, list, claimed) }));
  const matched = all.filter(({ message }) => !message.settled);
  // settled 表示这条消息的任务已经离开 queued（见 bindOptimisticTask）：它的气泡/任务行已经在时间线里了。
  // 这时如果 tasks 缓存里还留着这份 queued 快照（轮询先发后至、或断线漏掉 task 事件），
  // 面板就会和正在跑的那一轮同时显示同一条消息——「上面 loading，下面排队中」。
  const started = new Set(all.flatMap(({ message, task }) => message.settled && task ? [task.id] : []));
  const inTimeline = new Set(all.flatMap(({ message, task }) => message.placement === 'timeline' && task ? [task.id] : []));
  const inPanel = new Set(matched.flatMap(({ message, task }) => message.placement === 'queue' && task ? [task.id] : []));
  const queued = list.filter(task => task.status === 'queued' && !inTimeline.has(task.id) && !started.has(task.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const visible = sessionBusy || !queued.length || inPanel.has(queued[0]!.id) ? queued : queued.slice(1);
  const pending = matched.flatMap(({ message, task }): QueuedTask[] => message.placement === 'queue' && !task
    ? [{ id: message.id, sessionId: '', prompt: message.prompt, ...(message.origin ? { origin: message.origin } : {}), status: 'queued', createdAt: message.createdAt, updatedAt: message.createdAt, pending: true }]
    : []);
  return pending.length ? [...visible, ...pending] : visible;
}

/**
 * 刚发出的消息会不会马上执行：打断发送，或会话空闲、没有别的排队或执行中的任务。
 * 执行中的任务也要算：它刚切成 running 时会话状态的 SSE 可能还没到。
 * 马上执行的要回到底部看输出；要排队的只进「等待发送」面板，不打断正在回看历史的人。
 */
export function startsImmediately(sessionState: string, mode: 'queue' | 'interrupt', tasks: Task[] | undefined): boolean {
  if (mode === 'interrupt') return true;
  return !busyStates.has(sessionState) && !(tasks ?? []).some(task => task.status === 'queued' || task.status === 'running');
}

/** 增量构建状态：时间线本体 + 构建过程中跨事件维护的索引。 */
type TimelineBuildState = {
  timeline: TimelineEvent[];
  toolIndexes: Map<string, number>;
  seenWarnings: Set<string>;
  /** 遇到未恢复/中途流错误或压缩失败状态事件时置位，防止错误前旧正文与错误后恢复正文被粘成同一条。 */
  breakAssistantTextMerge?: boolean;
};

type TimelineCacheEntry = TimelineBuildState & {
  events: DockEvent[];
  tasks: Task[] | undefined;
  optimistic: OptimisticMessage[] | undefined;
  showRawTerminal: boolean;
  omitHistoricalTasksBefore: string | undefined;
};

export type BuildTimelineOptions = {
  /** 是否在时间线活动流中展示 Herdr 等终端直驱引擎的 raw_terminal 输出。 */
  showRawTerminal?: boolean;
  /** 尾部分页尚未拉全时，早于此时间戳的已终态历史任务不合成 task-event 兜底行。 */
  omitHistoricalTasksBefore?: string;
};

/**
 * 时间线增量缓存。
 *
 * 流式输出时 SSE 每帧合批写一次 events，`buildTimeline` 过去每次都从 0 扫全部事件；
 * 30k 条事件的会话实测单次 38–55ms，等于流式期间每帧都把主线程焊死。
 *
 * 这里按「轮」做增量：事件对象在 mergeEventBatch 里是引用稳定的，新数组的前缀和旧数组
 * 逐项 ===；从第一个变化位置往回找到该轮的用户消息起点，复用起点之前已经构建好的时间线，
 * 只重算这一轮。工具调用/警告去重等跨事件状态一并保留，保证增量结果与全量逐字段一致。
 *
 * 缓存键用数组第一个事件对象（WeakMap）：不同会话的首事件不同，数组被回收后缓存也回收。
 */
const timelineCache = new WeakMap<DockEvent, TimelineCacheEntry>();
const EMPTY_TASKS: Task[] = [];
const EMPTY_OPTIMISTIC: OptimisticMessage[] = [];

function isUserTextEvent(event: DockEvent) {
  return event.type === 'text' && event.data?.role === 'user';
}

/** 与主循环里的合并条件保持一致：相邻同 taskId 的用户消息会拼成一条。 */
function mergeableUserText(previous: TimelineEvent | undefined, current: DockEvent) {
  return previous?.type === 'text' && previous.data.role === 'user'
    && current.type === 'text' && current.data?.role === 'user'
    && previous.data.taskId === current.data.taskId && !current.data?.optimistic;
}

const TERMINAL_ANSI_RE = /(?:\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_])/g;
const TERMINAL_CHROME_ONLY_RE = /^[─━═┄┅┈┉┌┐└┘├┤┬┴┼╭╮╰╯│┃\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]+$/;
const TERMINAL_BARE_PROMPT_RE = /^(?:[❯›>$%]\s*|claude>\s*|codex>\s*|agy>\s*)$/i;
const TERMINAL_TUI_FOOTER_PATTERNS: readonly RegExp[] = [
  /^\*\s+(?:Crunched|Worked|Cooked|Churned|Baked|Brewed|Cogitated|Sautéed)\s+for\s+\d+[smh]\b/i,
  /^Worked for \d+[smh]\b/i,
  /^✔\s*Update installed\b/i,
  /^[▸►⏵⏸]+\s*(?:bypass permissions|accept edits|plan mode|auto mode)\b/i,
  /\bbypass permissions on\b/i,
  /\bshift\+tab to cycle\b/i,
  /^\?\s*for shortcuts\b/i,
  /^←\s*for agents\b/i,
  /\?\s*for shortcuts\b.*\bf2 to view\b/i,
  /^(?:esc to (?:cancel|interrupt)|ctrl\+o to expand|ctrl\+t to expand)\b/i,
  /\besc to (?:cancel|interrupt)\b.*\b(?:Gemini|auto|for agents)\b/i,
  /^→\s*Add a follow-up$/i,
  /^›\s*Ask Codex to do anything$/i,
  /^Auto\s*·\s*\d+(?:\.\d+)?%$/i,
  /^auto\s*·\s*Gemini\b/i,
  /^~\/[^\n]*·\s*[^\s]+$/
];

function isTerminalChromeLine(trimmed: string): boolean {
  if (!trimmed) return true;
  if (TERMINAL_CHROME_ONLY_RE.test(trimmed)) return true;
  if (TERMINAL_BARE_PROMPT_RE.test(trimmed)) return true;
  return TERMINAL_TUI_FOOTER_PATTERNS.some(pattern => pattern.test(trimmed));
}

/**
 * Strips ANSI control codes and TUI status-bar / shortcut-footer chrome lines
 * (such as Claude's `bypass permissions on`, Codex's `? for shortcuts`, Agy's `esc to cancel`,
 * or Cursor's workspace-branch footer) from Herdr PTY terminal previews.
 */
export function sanitizeTerminalPreviewText(text: string): string {
  if (!text) return '';
  const stripped = text.replace(TERMINAL_ANSI_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const cleaned: string[] = [];
  for (const rawLine of stripped.split('\n')) {
    const line = rawLine.replace(/[ \t]+$/g, '');
    const trimmed = line.trim();
    if (!trimmed) {
      if (cleaned.length && cleaned[cleaned.length - 1] !== '') cleaned.push('');
      continue;
    }
    if (isTerminalChromeLine(trimmed)) continue;
    cleaned.push(line);
  }
  while (cleaned.length && cleaned[0] === '') cleaned.shift();
  while (cleaned.length && cleaned[cleaned.length - 1] === '') cleaned.pop();
  return cleaned.join('\n').trim();
}

function cleanRawTerminalText(event: DockEvent, showRawTerminal: boolean): string | undefined {
  if (event.type !== 'raw_terminal' || !showRawTerminal) return undefined;
  const text = typeof event.data?.text === 'string' ? event.data.text : '';
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && /"type"\s*:\s*"status"/.test(trimmed)) return undefined;
  const cleaned = sanitizeTerminalPreviewText(text);
  return cleaned || undefined;
}

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled', 'error', 'rejected', 'aborted']);

/** 工具调用是否已进入终态（对齐 packages/shared/src/turn-outcome.ts，额外兼容 cancelled/error 等常见终态字面量）。 */
export function isTerminalToolStatus(status: unknown): boolean {
  return typeof status === 'string' && TERMINAL_TOOL_STATUSES.has(status.trim().toLowerCase());
}

/** 处理单个事件；完整构建与增量构建共用，避免两份规则漂移。 */
function applyTimelineEvent(state: TimelineBuildState, event: DockEvent, showRawTerminal = false) {
  const { timeline, toolIndexes, seenWarnings } = state;
  if (event.type === 'status') {
    if (isTurnStatusFailure(event)) state.breakAssistantTextMerge = true;
    if (event.data?.state === 'tool_failure_loop') {
      const consecutiveCount = typeof event.data.consecutiveCount === 'number' ? event.data.consecutiveCount : 0;
      const failureKind = event.data.failureKind === 'tool_not_found' ? 'tool_not_found' : 'repeated_failure';
      const sampleError = typeof event.data.sampleError === 'string' ? event.data.sampleError : '';
      const toolName = typeof event.data.toolName === 'string' ? event.data.toolName : undefined;
      if (consecutiveCount > 0) {
        let existingIdx = -1;
        for (let idx = timeline.length - 1; idx >= 0; idx -= 1) {
          const item = timeline[idx]!;
          if (item.type === 'text' && item.data.role === 'user') break;
          if (item.type === 'warning' && item.data.warningKind === 'tool_loop') {
            existingIdx = idx;
            break;
          }
        }
        const warningEvent: TimelineEvent = {
          ...event,
          type: 'warning',
          data: {
            ...event.data,
            warningKind: 'tool_loop',
            failureKind,
            consecutiveCount,
            sampleError,
            ...(toolName ? { toolName } : {})
          }
        };
        if (existingIdx >= 0) {
          timeline[existingIdx] = warningEvent;
          renderSignatureCache.delete(warningEvent);
        } else {
          timeline.push(warningEvent);
        }
      }
    }
    return;
  }
  if (event.type === 'task' || event.type === 'completed') return;
  if (event.type === 'raw_terminal') {
    const cleanedText = cleanRawTerminalText(event, showRawTerminal);
    if (!cleanedText) return;
    const current = { ...event, data: { ...event.data, text: cleanedText } } as TimelineEvent;
    const previous = timeline.at(-1);
    if (previous?.type === 'raw_terminal') {
      const prevText = typeof previous.data.text === 'string' ? previous.data.text : '';
      if (prevText === cleanedText || prevText.endsWith(`\n${cleanedText}`)) {
        previous.sequence = current.sequence;
        previous.timestamp = current.timestamp;
        return;
      }
      const sep = !prevText || prevText.endsWith('\n') || cleanedText.startsWith('\n') ? '' : '\n';
      previous.data.text = `${prevText}${sep}${cleanedText}`;
      previous.sequence = current.sequence;
      previous.timestamp = current.timestamp;
      renderSignatureCache.delete(previous);
      return;
    }
    timeline.push(current);
    return;
  }
  // 更早轮次起在后台的进程（dev server 之类）在本轮推的进度：这一轮 Agent 没碰它。
  // 放进来只会多出一条无标题、永远「执行中」的 tool call；落在回答中间时还会按首次出现占位，
  // 把回答切成两段，最终输出只剩后半句。原始日志面板里照样看得到。
  if (isCarriedOverToolCall(event)) return;
  const current = { ...event, data: { ...event.data } } as TimelineEvent;
  const warning = warningText(current);
  if (warning) {
    const fingerprint = warning.toLocaleLowerCase();
    if (seenWarnings.has(fingerprint)) return;
    seenWarnings.add(fingerprint);
    current.type = 'warning';
    current.data = { ...current.data, text: warning, warningKind: /\bskills?\b/i.test(warning) ? 'skill' : 'agent' };
  }
  if (current.type === 'text' && current.data.role !== 'user' && typeof current.data.text === 'string') {
    if (isAgentStreamErrorText(current.data.text)) return;
    current.data.text = stripAgentStreamErrorSuffix(current.data.text);
    if (!current.data.text) return;
  }
  const previous = timeline.at(-1);
  const role = current.data.role ?? 'assistant';

  if (current.type === 'thinking') {
    const rawText = typeof current.data.text === 'string' ? current.data.text : '';
    if (!rawText) return;
    if (previous?.type === 'thinking') {
      previous.data.text = `${previous.data.text ?? ''}${rawText}`;
      previous.sequence = current.sequence;
      previous.timestamp = current.timestamp;
      renderSignatureCache.delete(previous);
      return;
    }
    // 过滤独立空/纯空白思考块：绝不让无意义思考噪声切碎连续回答或产生空过程块。
    if (!rawText.trim()) return;
  }

  if (current.type === 'text' && role !== 'user') {
    const rawText = typeof current.data.text === 'string' ? current.data.text : '';
    if (!state.breakAssistantTextMerge && previous?.type === 'text' && (previous.data.role ?? 'assistant') !== 'user') {
      previous.data.text = `${previous.data.text ?? ''}${rawText}`;
      previous.sequence = current.sequence;
      previous.timestamp = current.timestamp;
      renderSignatureCache.delete(previous);
      return;
    }
    // 孤立纯空白正文片（非连续正文流内部换行）不切分相邻工具/思考，也不产出空白正文段落。
    if (!rawText.trim()) return;
  }
  state.breakAssistantTextMerge = false;

  if (current.type === 'text' && current.data.role === 'user') toolIndexes.clear();

  if (current.type === 'text' && previous?.type === 'text' && (previous.data.role ?? 'assistant') === role
    && role === 'user' && previous.data.taskId === current.data.taskId && !current.data.optimistic) {
    previous.data.text = `${previous.data.text ?? ''}${current.data.text ?? ''}`;
    previous.sequence = current.sequence;
    previous.timestamp = current.timestamp;
    renderSignatureCache.delete(previous);
    return;
  }

  if (current.type === 'tool_call' || current.type === 'tool_result') {
    const toolId = typeof current.data.id === 'string' && current.data.id ? current.data.id : undefined;
    const existingIndex = toolId === undefined ? undefined : toolIndexes.get(toolId);
    if (existingIndex !== undefined) {
      const existing = timeline[existingIndex]!;
      const existingStatus = typeof existing.data.status === 'string' ? existing.data.status : undefined;
      const incomingStatus = typeof current.data.status === 'string' ? current.data.status : undefined;
      const existingTerminal = isTerminalToolStatus(existingStatus) || existing.type === 'tool_result';
      const incomingTerminal = isTerminalToolStatus(incomingStatus) || current.type === 'tool_result';
      // 终态防回退（对齐 packages/shared/src/turn-outcome.ts）：
      // 已达 completed / failed / cancelled 等终态后，迟到的 running / pending 或缺省 status 的增量更新
      // 只补充 input / output / name，绝不得覆盖终态或把 tool_result 退回 tool_call。
      const keepExistingTerminal = existingTerminal && !incomingTerminal;
      const nextStatus = keepExistingTerminal
        ? (existingStatus ?? (existing.type === 'tool_result' ? 'completed' : undefined))
        : (incomingStatus ?? existingStatus);
      const nextCompletedAt = keepExistingTerminal
        ? (existing.data.completedAt ?? existing.timestamp)
        : incomingTerminal
          ? (typeof current.data.completedAt === 'string' ? current.data.completedAt : current.timestamp)
          : existing.data.completedAt;
      existing.type = keepExistingTerminal ? 'tool_result' : (incomingTerminal ? 'tool_result' : current.type);
      const kind = current.data.kind ?? existing.data.kind;
      existing.data = {
        ...existing.data,
        ...current.data,
        name: mergedToolName(existing.data.name, current.data.name),
        ...(kind !== undefined ? { kind } : {}),
        input: current.data.input ?? existing.data.input,
        output: current.data.output ?? existing.data.output,
        startedAt: existing.data.startedAt ?? existing.timestamp,
        ...(nextStatus !== undefined ? { status: nextStatus } : {}),
        ...(nextCompletedAt !== undefined ? { completedAt: nextCompletedAt } : {})
      };
      existing.sequence = current.sequence;
      renderSignatureCache.delete(existing);
      return;
    }
    current.data.startedAt = current.data.startedAt ?? current.timestamp;
    if (isTerminalToolStatus(current.data.status) || current.type === 'tool_result') {
      current.data.completedAt = current.data.completedAt ?? current.timestamp;
    }
    if (toolId) toolIndexes.set(toolId, timeline.length);
  }

  if (current.type === 'permission_request') {
    const existing = timeline.findIndex(item => item.type === 'permission_request' && item.data.id === current.data.id);
    if (existing >= 0) {
      const prev = timeline[existing]!;
      const isHerderBlocked = current.data.source === 'herder_blocked' || prev.data.source === 'herder_blocked';
      const merged: TimelineEvent = {
        ...current,
        data: { ...prev.data, ...current.data }
      };
      const userAfterExisting = isHerderBlocked && timeline.some(
        (item, idx) => idx > existing && item.type === 'text' && item.data.role === 'user'
          && (!merged.data.taskId || item.data.taskId === merged.data.taskId)
      );
      if (userAfterExisting) {
        timeline.splice(existing, 1);
        for (const [toolId, pos] of toolIndexes.entries()) {
          if (pos > existing) toolIndexes.set(toolId, pos - 1);
        }
        timeline.push(merged);
      } else {
        timeline[existing] = merged;
      }
      return;
    }
  }
  timeline.push(current);
}

function rememberTimeline(events: DockEvent[], tasks: Task[] | undefined, optimistic: OptimisticMessage[] | undefined, showRawTerminal: boolean, omitHistoricalTasksBefore: string | undefined, state: TimelineBuildState) {
  if (!events.length) return;
  timelineCache.set(events[0]!, { events, tasks, optimistic, showRawTerminal, omitHistoricalTasksBefore, ...state });
}

/**
 * 在变化位置所在的那一轮之前做检查点。返回本轮起点下标；返回 undefined 表示不能增量。
 * 同 taskId 的连续用户消息会被主循环拼成一条，所以要一起回退到这段用户消息的开头。
 */
function incrementalCheckpoint(cached: TimelineCacheEntry, events: DockEvent[]): number | undefined {
  const common = Math.min(cached.events.length, events.length);
  let firstDiff = common;
  for (let index = 0; index < common; index++) {
    if (cached.events[index] !== events[index]) { firstDiff = index; break; }
  }
  let start = -1;
  for (let index = Math.min(firstDiff, events.length - 1); index >= 0; index--) {
    if (isUserTextEvent(events[index]!)) { start = index; break; }
  }
  if (start < 0) return undefined;
  while (start > 0 && mergeableUserText(events[start - 1] as TimelineEvent, events[start]!)) start--;
  // 时间线按 timestamp 排序，增量段必须仍然有序；乱序（极少）时退回全量。
  for (let index = start + 1; index < events.length; index++) {
    if (events[index - 1]!.timestamp > events[index]!.timestamp) return undefined;
  }
  return start;
}

/**
 * 还没开始执行、定在时间线上的乐观消息，一律接在时间线末尾，不按时间排：
 * - 它要等眼下这一轮跑完才开始，这期间到的事件（比如被打断那一轮的收尾输出）都属于上一轮，
 *   排进去会让这些输出跑到新气泡下面，真实事件一到又跳回上面。
 * - 提交时间是本机时钟。本机比服务端慢几秒，气泡就插到上一轮的回复上面。
 * 真实用户事件是任务开始时才发的，这一轮自己的输出不可能排在它前面，所以接在末尾总是对的。
 */
function pendingOptimisticRows(events: DockEvent[], tasks: Task[], optimisticMessages: OptimisticMessage[]): DockEvent[] {
  if (!optimisticMessages.length) return [];
  const claimed = claimedTaskIds(optimisticMessages);
  const rows: DockEvent[] = [];
  for (const optimistic of optimisticMessages) {
    // 定在面板里的从不进时间线；settled 的已由真实事件或 task-event 行接手。
    if (optimistic.placement !== 'timeline' || optimistic.settled) continue;
    const matchingTask = matchOptimisticTask(optimistic, tasks, claimed);
    const received = events.some(event => event.type === 'text' && event.data?.role === 'user'
      && ((optimistic.taskId && event.data.taskId === optimistic.taskId) || (event.data.text === optimistic.prompt && event.timestamp >= optimistic.createdAt)));
    if (!received && (!matchingTask || matchingTask.status === 'queued')) {
      rows.push({ id: optimistic.id, sequence: -1, type: 'text', timestamp: optimistic.createdAt, data: { text: optimistic.prompt, role: 'user', taskId: optimistic.id, optimistic: true, ...(optimistic.origin ? { origin: optimistic.origin } : {}), ...(optimistic.interrupting ? { interrupting: true } : {}) } });
    }
  }
  return rows;
}

const TASK_ROW_PREFIX = 'task-event-';

/** 检查点之后有没有 tasks 补出来的行。增量重建只重放 events，补不回这种行。 */
function hasTaskRowFrom(timeline: TimelineEvent[], from: number) {
  for (let index = from; index < timeline.length; index++) if (timeline[index]!.id.startsWith(TASK_ROW_PREFIX)) return true;
  return false;
}

export function buildTimeline(events: DockEvent[] = [], tasks: Task[] = EMPTY_TASKS, optimisticMessages: OptimisticMessage[] = EMPTY_OPTIMISTIC, options?: BuildTimelineOptions): TimelineEvent[] {
  const showRawTerminal = Boolean(options?.showRawTerminal);
  const omitHistoricalTasksBefore = options?.omitHistoricalTasksBefore;
  const cached = events.length ? timelineCache.get(events[0]!) : undefined;
  if (cached && cached.tasks === tasks && cached.optimistic === optimisticMessages && cached.showRawTerminal === showRawTerminal && cached.omitHistoricalTasksBefore === omitHistoricalTasksBefore && events.length >= cached.events.length) {
    const unchanged = events.length === cached.events.length
      && cached.events.every((event, index) => event === events[index]);
    if (unchanged) return cached.timeline;
    const start = incrementalCheckpoint(cached, events);
    if (start !== undefined) {
      const checkpoint = events[start]!;
      // 流式输出时检查点位于尾部最后一轮，反向扫描只需 O(1) 步即可命中。
      let checkpointIndex = -1;
      for (let idx = cached.timeline.length - 1; idx >= 0; idx--) {
        if (cached.timeline[idx]!.id === checkpoint.id) {
          checkpointIndex = idx;
          break;
        }
      }
      const previous = checkpointIndex > 0 ? cached.timeline[checkpointIndex - 1] : undefined;
      // 检查点前一条如果还能和本轮第一条用户消息合并，说明截断点在合并链中间，全量更安全。
      // 检查点之后有 tasks 补出来的行也走全量：比如任务刚开始、它的用户事件还没到，上一轮收尾的
      // status 先单独占了一帧，只重放 events 会把这一行丢掉，气泡闪没一帧。
      if (checkpointIndex >= 0 && !mergeableUserText(previous, checkpoint) && !hasTaskRowFrom(cached.timeline, checkpointIndex)) {
        const state: TimelineBuildState = {
          timeline: cached.timeline.slice(0, checkpointIndex),
          toolIndexes: new Map([...cached.toolIndexes].filter(([, position]) => position < checkpointIndex)),
          seenWarnings: new Set(cached.timeline.slice(0, checkpointIndex)
            .flatMap(item => item.type === 'warning' && typeof item.data.text === 'string' ? [item.data.text.toLocaleLowerCase()] : []))
        };
        for (let index = start; index < events.length; index++) applyTimelineEvent(state, events[index]!, showRawTerminal);
        // 乐观气泡在末尾、检查点之后，上面截掉了，接回去。
        for (const row of pendingOptimisticRows(events, tasks, optimisticMessages)) applyTimelineEvent(state, row, showRawTerminal);
        rememberTimeline(events, tasks, optimisticMessages, showRawTerminal, omitHistoricalTasksBefore, state);
        return state.timeline;
      }
    }
  }

  const state: TimelineBuildState = { timeline: [], toolIndexes: new Map(), seenWarnings: new Set() };
  const eventTaskIds = new Set(
    events
      .filter(event => event.data?.role === 'user' && (event.data?.taskId || event.data?.steeredTaskId))
      .map(event => event.data.taskId ?? event.data.steeredTaskId)
  );
  const legacyPrompts = new Map<string, number>();
  for (const event of events) if (event.data?.role === 'user' && !event.data?.taskId && !event.data?.steeredTaskId) legacyPrompts.set(event.data.text, (legacyPrompts.get(event.data.text) ?? 0) + 1);
  const taskEvents: DockEvent[] = [];
  for (const task of tasks) {
    if (task.status === 'queued' || task.status === 'cancelled' || task.status === 'steered') continue;
    if (omitHistoricalTasksBefore && task.status !== 'running' && task.createdAt < omitHistoricalTasksBefore) continue;
    if (eventTaskIds.has(task.id)) continue;
    const legacyCount = legacyPrompts.get(task.prompt) ?? 0;
    if (legacyCount > 0) { legacyPrompts.set(task.prompt, legacyCount - 1); continue; }
    // 这一行替的是任务开始时服务端发的那条用户事件，执行中的任务 updatedAt 就是开始时间。
    // 用 createdAt 的话，上一轮跑到一半时排进来的消息会插进上一轮中间：上一轮的回复被挤到它下面，
    // 下一帧真实事件到了又跳回去（实测弹 60px、回复闪一下）。结束了的任务 updatedAt 是结束时间，仍按创建时间。
    const timestamp = task.status === 'running' ? task.updatedAt : task.createdAt;
    taskEvents.push({ id: `${TASK_ROW_PREFIX}${task.id}`, sequence: -1, type: 'text', timestamp, data: { text: task.prompt, role: 'user', taskId: task.id, ...(task.origin ? { origin: task.origin } : {}), ...((task.origin === 'injected' || task.origin === 'maintenance' || task.origin === 'handoff' || task.origin === 'recovery') && task.sentPrompt ? { detail: task.sentPrompt } : {}) } });
  }
  const source = sortByTimestampThenSequence([...events, ...taskEvents]);
  for (const event of source) applyTimelineEvent(state, event, showRawTerminal);
  for (const row of pendingOptimisticRows(events, tasks, optimisticMessages)) applyTimelineEvent(state, row, showRawTerminal);
  rememberTimeline(events, tasks, optimisticMessages, showRawTerminal, omitHistoricalTasksBefore, state);
  return state.timeline;
}

const terminalTaskStatuses = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'steered']);

/**
 * 这一轮是否仍在执行。
 *
 * 以任务状态为准，而不是「最后一条用户消息之后有没有 Agent 文本」——Agent 在调工具前
 * 几乎总会先输出一段阶段描述，用「说过话」判定会在工具刚开跑时就把整轮标成已完成，
 * 于是外层显示「已完成」、里面的工具卡还转着「执行中」。
 *
 * 没有对应 task 记录的历史会话（早期数据不带 taskId）退回旧口径：只有最后一轮可能在跑，
 * 且此时确实没有别的信号可用。
 */
/**
 * 这一行正文是否还在流式输出。final 行只在轮次结束后才存在，永远不算：队列里还有消息时会话一直是 busy，
 * 下一轮的用户消息到达前上一轮的 final 行恰好是最后一行，只看 busy 会把它当成正在输出、从头重打一遍。
 */
export function isStreamingSection(section: TimelineSection, sessionBusy: boolean, isLast: boolean): boolean {
  return section.kind === 'event' && !section.final && sessionBusy && isLast
    && section.event.type === 'text' && section.event.data.role !== 'user';
}

export function isTurnOngoing(section: TimelineSection, sessionBusy: boolean): boolean {
  if (section.kind !== 'activity' || !section.isLatestTurn || !sessionBusy) return false;
  if (section.isActiveTail === false) return false;
  return !terminalTaskStatuses.has(section.taskStatus);
}

/**
 * 最新一轮是否已产生可见输出（过程块或非用户正文/提示事件）。
 * 方案 A 下前置过程块可在正文开始流式输出时先收起，必须一并识别已出现的正文/过程，
 * 避免「处理中」首输出占位行在流式正文下方误闪出。
 */
export function hasLatestTurnOutput(sections: TimelineSection[], sessionBusy: boolean): boolean {
  if (!sections.length) return false;
  const lastTurnId = sections.at(-1)!.turnId;
  return sections.some(section => {
    if (section.turnId !== lastTurnId) return false;
    if (section.kind === 'activity') return isTurnOngoing(section, sessionBusy) || !section.terminal;
    return !section.terminal && section.event.data.role !== 'user';
  });
}

/** 把同轮片段按 turnId 合并；一轮只留一个时间角标，不再每个片段各挂一个。 */
export function groupTimelineSections(sections: TimelineSection[]): TimelineTurn[] {
  const turns: TimelineTurn[] = [];
  for (const section of sections) {
    const previous = turns.at(-1);
    if (previous?.turnId === section.turnId) {
      previous.sections.push(section);
      previous.terminal &&= section.terminal;
      previous.completedAt ??= section.completedAt;
      if (section.taskStatus) previous.taskStatus = section.taskStatus;
      continue;
    }
    turns.push({
      turnId: section.turnId, sections: [section], terminal: section.terminal,
      ...(section.sentAt ? { sentAt: section.sentAt } : {}),
      ...(section.completedAt ? { completedAt: section.completedAt } : {}),
      ...(section.taskStatus ? { taskStatus: section.taskStatus } : {})
    });
  }
  return turns;
}

/**
 * 一轮末尾的时间角标：只给终态轮次，进行中（含最后一行仍在跑）一律不给。
 *
 * 用户气泡自己常驻显示「发送」时间后，轮末不再重复同一个值：有完成时间就标「完成」，
 * 早期没有 task.updatedAt 的数据才退回发送时间并标「发送」。纯用户消息轮没有可看的
 * 轮末内容，气泡旁的时间已经足够，不再多挂一个角标。
 */
export function turnTimeBadge(turn: TimelineTurn): { timestamp: string; align: 'left' | 'right'; kind: string } | undefined {
  if (!turn.terminal) return undefined;
  const onlyUserMessage = turn.sections.length === 1 && turn.sections[0]!.kind === 'event'
    && turn.sections[0]!.event.data.role === 'user';
  if (onlyUserMessage) return undefined;
  const timestamp = turn.completedAt ?? turn.sentAt;
  if (!timestamp) return undefined;
  return { timestamp, align: 'left', kind: turn.completedAt ? bi("完成", "Done") : bi("发送", "Sent") };
}

/**
 * 最新一轮是否在等第一段过程输出，需要在气泡下面先放一行「处理中」占位。
 * - 刚发出的乐观气泡就给（会话还没 busy）：气泡和占位一起出现，任务真正开始时界面不再动一下。
 * - 任务已切成 running、会话状态的 SSE 还没到的那一帧也给，免得占位闪没。
 * - 这一轮的任务已经结束就不给：task completed 和会话 completed 是两条 SSE，中间不能冒出「处理中」。
 */
export function awaitsFirstOutput(latestUser: TimelineEvent | undefined, tasks: Task[] | undefined, sessionBusy: boolean, hasOngoingActivity: boolean): boolean {
  if (!latestUser || hasOngoingActivity) return false;
  if (latestUser.data.optimistic) return true;
  const task = tasks?.find(item => item.id === latestUser.data.taskId);
  if (task && terminalTaskStatuses.has(task.status)) return false;
  return sessionBusy || task?.status === 'running';
}
const assistantDescription = (event: TimelineEvent) => event.type === 'text' && event.data.role !== 'user';
const previewText = (value: unknown, limit = 100) => {
  const text = normalizeLabelText(value);
  return text.length <= limit ? text : `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
};

// 折叠标题只有一行，必须截断；但 hover 的 title 应当给出完整内容，
// 否则 tooltip 只是把同一句残句再显示一遍（42/117 个分组的原文都超过 100 字符，
// 最长 366）。这里保留归一化——去掉 Markdown 记号和换行——但不做长度裁剪。
const normalizeLabelText = (value: unknown) => typeof value === 'string' ? value
  .replace(/\[([^\]]+)]\([^)]+\)/g, '$1')
  .replace(/<[^>]+>/g, '')
  .replace(/[*~`>#]+/g, '')
  .replace(/(?<!\w)_+|_+(?!\w)/g, '')
  .replace(/^\s*(?:[-+]|\d+[.)])\s+/gm, '')
  .replace(/\s+/g, ' ').trim() : '';

export function activityLabel(events: TimelineEvent[]): { label: string; labelTitle: string } {
  const description = [...events].reverse().find(event => event.type === 'text' && event.data.role !== 'user');
  const descriptionText = previewText(description?.data.text);
  if (descriptionText) return { label: descriptionText, labelTitle: normalizeLabelText(description?.data.text) };
  const tool = events.find(event => event.type === 'tool_call' || event.type === 'tool_result');
  if (tool) {
    const raw = toolDescription(tool.data) ?? toolDisplayName(tool.data);
    const full = normalizeLabelText(raw) || raw;
    return { label: previewText(raw) || full, labelTitle: full };
  }
  const thinking = [...events].reverse().find(event => event.type === 'thinking');
  if (thinking) { const label = bi("思考过程", "Thinking"); return { label, labelTitle: label }; }
  const terminal = events.find(event => event.type === 'raw_terminal');
  const fallback = terminal ? bi("实时终端输出", "Live Terminal Output") : bi("执行过程", "Execution");
  return { label: fallback, labelTitle: fallback };
}

/**
 * 一轮里按 Agent 实际输出顺序排好的「步骤」：思考、连续的工具调用（合并成一行）、实时终端输出、Agent 正文。
 * groups 把正文当成分组标题藏起来；步骤则让每种内容各占一行，原样按时间顺序展示。
 */
export type ActivityStep =
  | { kind: 'thinking'; id: string; event: TimelineEvent }
  | { kind: 'tools'; id: string; events: TimelineEvent[] }
  | { kind: 'terminal'; id: string; event: TimelineEvent }
  | { kind: 'text'; id: string; event: TimelineEvent };

/**
 * 思考块的描述语句。ACP 的 agent_thought 只有一段文本，没有独立标题字段；
 * 推理摘要习惯以「**标题**」或「# 标题」单独成行开头，这一行就是 Agent 给这段思考起的名字，
 * 进行中取最新的一个（当前正在想什么），结束后取第一个（这段思考的主题）。
 *
 * 标题行是 Claude 的习惯，Codex 的推理是普通英文段落（实测开头是 "The user says ..."），
 * 一个标题都没有。没有标题时退回第一行正文：否则折叠行永远只有一句「已思考」，
 * 用户看不出这段到底在想什么。做进行中也不取最后一行——token 逐字到达时最后一行是半句话，
 * 标题会跟着每个 token 乱跳。
 */
export function thinkingTitle(text: string | undefined, live: boolean): string | undefined {
  if (!text) return;
  const titles: string[] = [];
  for (const line of text.split('\n')) {
    const match = line.match(/^\s*(?:#{1,6}\s+(.+?)|\*\*(.+?)\*\*|__(.+?)__)\s*:?\s*$/);
    const title = (match?.[1] ?? match?.[2] ?? match?.[3])?.replace(/[*_`]/g, '').trim();
    if (title) titles.push(title);
  }
  if (titles.length) return live ? titles.at(-1) : titles[0];
  const firstLine = text.split('\n').map(line => line.trim()).find(Boolean);
  return firstLine ? previewText(firstLine) || undefined : undefined;
}

export function buildActivitySteps(groups: TimelineActivityGroup[]): ActivityStep[] {
  const steps: ActivityStep[] = [];
  for (const event of groups.flatMap(group => group.events)) {
    if (event.type === 'tool_call' || event.type === 'tool_result') {
      const previous = steps.at(-1);
      if (previous?.kind === 'tools') previous.events.push(event);
      else steps.push({ kind: 'tools', id: `tools-${event.id}`, events: [event] });
    } else if (event.type === 'thinking') steps.push({ kind: 'thinking', id: event.id, event });
    else if (event.type === 'raw_terminal') steps.push({ kind: 'terminal', id: event.id, event });
    else if (event.type === 'text' && event.data.role !== 'user') steps.push({ kind: 'text', id: event.id, event });
  }
  return steps;
}

export function buildTimelineSections(timeline: TimelineEvent[], tasks: Task[] = []): TimelineSection[] {
  if (!timeline.length) return [];
  const turns: TimelineEvent[][] = [];
  for (const event of timeline) {
    const userMessage = event.type === 'text' && event.data.role === 'user';
    if (userMessage || !turns.length) turns.push([]);
    turns.at(-1)!.push(event);
  }
  // If a startup herder_blocked card arrived before the first user message (during session boot or
  // while the user message was optimistic), fold it into the first user turn immediately AFTER the
  // user message so a system card never floats above the user prompt that triggered it.
  if (
    turns.length >= 2
    && !turns[0]!.some(event => event.type === 'text' && event.data.role === 'user')
    && turns[0]!.every(event => event.type === 'permission_request' && event.data.source === 'herder_blocked')
    && turns[1]![0]?.type === 'text'
    && turns[1]![0]?.data.role === 'user'
  ) {
    const leadingBlocked = turns.shift()!;
    turns[0]!.splice(1, 0, ...leadingBlocked);
  }

  const tasksById = new Map<string, Task>();
  for (const item of tasks) tasksById.set(item.id, item);

  return turns.flatMap((turn, turnIndex) => {
    const userMessage = turn.find(event => event.type === 'text' && event.data.role === 'user');
    const messageTaskId = userMessage?.data.taskId ?? userMessage?.data.steeredTaskId;
    const task = typeof messageTaskId === 'string' ? tasksById.get(messageTaskId) : undefined;
    // 轮中不中断引导（mid-turn steering）落库状态立即为终态 `steered`，但它附属于正在运行的 targetTask：
    // 在宿主轮次结束前该段回复仍在持续流式输出，终态判定必须跟随宿主 targetTask。
    const targetTask = userMessage?.data.steered && typeof userMessage.data.targetTaskId === 'string'
      ? tasksById.get(userMessage.data.targetTaskId)
      : undefined;
    const effectiveTask = targetTask ?? task;
    const terminal = effectiveTask ? terminalTaskStatuses.has(effectiveTask.status) : turnIndex < turns.length - 1;
    const turnTaskStatus = effectiveTask?.status ?? (terminal ? 'completed' : 'running');
    // 发送时间取落库的任务创建时间；早期数据没有 task 记录时退回这一轮用户事件的到达时间。
    // 只在终态挂出去，排队/执行中的那一轮不会拿运行时间冒充发送时间。
    const sentAt = task?.createdAt ?? userMessage?.timestamp;
    const turnId = `turn-${messageTaskId ?? userMessage?.id ?? turn[0]!.id}`;
    // 完成时间取任务落库的 updatedAt；早期没有 task 记录时退回这一轮最后一条事件的时间。
    // 两者都只在终态挂出：进行中的 updatedAt 是心跳，不是完成时刻。
    const completedAt = terminal ? effectiveTask?.updatedAt ?? turn.at(-1)?.timestamp : undefined;
    const meta: TimelineSectionMeta = {
      terminal, turnId,
      taskStatus: turnTaskStatus,
      ...(terminal && sentAt ? { sentAt } : {}),
      ...(completedAt ? { completedAt } : {})
    };
    // 防御性清洗（兼容历史库与 Herdr 混合读面）：
    // 1) 当本轮已包含结构化思考/工具调用（Herdr · JSONL）时，隐藏多余的 raw_terminal 快照，保持与 ACPX 同等清爽；
    // 2) 纯 PTY 兜底轮次则剔除 TUI 底栏噪声并将整轮所有 raw_terminal 合并为单条紧凑预览，避免一轮堆出多条「终端输出」。
    const hasStructuredActivity = turn.some(event => event.type === 'thinking' || event.type === 'tool_call' || event.type === 'tool_result');
    let normalizedTurn: TimelineEvent[];
    if (hasStructuredActivity) {
      normalizedTurn = turn.filter(event => event.type !== 'raw_terminal');
    } else {
      normalizedTurn = [];
      let mergedTerminal: TimelineEvent | undefined;
      for (const event of turn) {
        if (event.type !== 'raw_terminal') {
          normalizedTurn.push(event);
          continue;
        }
        const cleaned = sanitizeTerminalPreviewText(typeof event.data.text === 'string' ? event.data.text : '');
        if (!cleaned) continue;
        if (!mergedTerminal) {
          mergedTerminal = { ...event, data: { ...event.data, text: cleaned } };
          normalizedTurn.push(mergedTerminal);
        } else {
          const prevText = typeof mergedTerminal.data.text === 'string' ? mergedTerminal.data.text : '';
          if (prevText !== cleaned && !prevText.endsWith(`\n${cleaned}`)) {
            mergedTerminal.data = { ...mergedTerminal.data, text: `${prevText}\n${cleaned}` };
          }
          mergedTerminal.sequence = event.sequence;
          mergedTerminal.timestamp = event.timestamp;
          renderSignatureCache.delete(mergedTerminal);
        }
      }
    }
    // 防御过滤空/纯空白思考块（兼容直接调用 buildTimelineSections 的场景），
    // 并收敛同一轮内重复产生的同类已结束 herder_blocked 提示（例如历史会话里连续出现两条同版本的
    // 「已跳过版本更新 · v19.8.6」与「已在实时终端完成处理 · v19.8.6」），优先保留显式 semantic 决议。
    const settledHerderKeys = new Map<string, number>();
    const cleanTurn: TimelineEvent[] = [];
    for (const event of normalizedTurn) {
      if (event.type === 'thinking' && (typeof event.data.text !== 'string' || event.data.text.trim().length === 0)) {
        continue;
      }
      if (event.type === 'permission_request' && event.data.source === 'herder_blocked' && event.data.status !== 'pending') {
        const summary = summarizeHerderBlockedPrompt({
          title: typeof event.data.title === 'string' ? event.data.title : undefined,
          preview: typeof event.data.preview === 'string' ? event.data.preview : undefined
        });
        const detailKey = summary.kind === 'trust_folder'
          ? (summary.folderPath ?? '')
          : summary.kind === 'cli_update'
            ? (summary.versionHint ?? '')
            : summary.kind === 'confirm'
              ? (summary.confirmDetail ?? '')
              : (typeof event.data.title === 'string' ? event.data.title.trim().toLowerCase() : '');
        const dedupeKey = `${summary.kind}:${detailKey}`;
        const prevIdx = settledHerderKeys.get(dedupeKey);
        if (prevIdx !== undefined) {
          const prevEvent = cleanTurn[prevIdx]!;
          const prevVia = typeof prevEvent.data.resolvedVia === 'string' ? prevEvent.data.resolvedVia : '';
          const nextVia = typeof event.data.resolvedVia === 'string' ? event.data.resolvedVia : '';
          // Keep explicit semantic resolution over passive terminal fallback; otherwise keep latest status.
          if (prevVia !== 'semantic' || nextVia === 'semantic') {
            cleanTurn[prevIdx] = event;
          }
          continue;
        }
        settledHerderKeys.set(dedupeKey, cleanTurn.length);
      }
      cleanTurn.push(event);
    }
    // 终态规则与 runtime、飞书卡片共用同一实现（packages/shared/src/turn-outcome.ts）：
    // 最终输出标记仍由 pickFinalAssistantEntry 决定（用于区分最终输出与交互卡片归属）。
    // 与它相邻的思考 / 工具 / 终端，以及本轮中间的进度叙述，都收进同一个过程块；
    // 一轮只保留一个「已处理」入口，避免长会话被切成几十个无法整体收起的碎片。
    const finalEntry = terminal ? pickFinalAssistantEntry(cleanTurn) : undefined;
    // 最后一次活动之后的所有 assistant 正文都属于最终回答。pickFinalAssistantEntry 只取
    // 最后一条，遇到「多段回答 + 收尾工具」时前面的回答会重新被折进过程块（#37 的回归点）；
    // 这里把尾部正文整段提升为 final，既保留多段回答，又不把中间进度叙述常显出来。
    const finalEntries = new Set<TimelineEvent>();
    if (terminal) {
      let lastActivityIndex = -1;
      cleanTurn.forEach((event, index) => {
        if (isTurnActivity(event) || event.type === 'raw_terminal') lastActivityIndex = index;
      });
      for (let index = lastActivityIndex + 1; index < cleanTurn.length; index++) {
        const event = cleanTurn[index]!;
        if (assistantDescription(event) && typeof event.data.text === 'string' && event.data.text.trim()) finalEntries.add(event);
      }
      // 回答写完后再跑收尾工具（飞书 group send 等）的轮次没有尾部正文，退回原规则。
      // 仅在已完成轮次（completed）启用退化：失败或中断的轮次若最后一次活动后没有新正文，
      // 工具调用前的过渡叙述不是最终回答，必须留在过程块内。
      if (!finalEntries.size && finalEntry && turnTaskStatus === 'completed') finalEntries.add(finalEntry);
    }
    const hasAnswer = finalEntries.size > 0;
    // 完全没有思考/工具/终端的纯聊天轮次保持原来的正文行，不要为了“过程块”给普通问答套一层时间线圆点。
    const hasAnyActivity = cleanTurn.some(event => isTurnActivity(event) || event.type === 'raw_terminal');
    type Piece = { kind: 'event'; event: TimelineEvent; final: boolean } | { kind: 'activity'; group: TimelineActivityGroup };
    const pieces: Piece[] = [];
    let currentEvents: TimelineEvent[] = [];
    const isUnresolvedToolEvent = (item: TimelineEvent) =>
      (item.type === 'tool_call' || item.type === 'tool_result')
      && !isTerminalToolStatus(item.data.status)
      && item.type !== 'tool_result';
    const flushActivity = () => {
      const events = currentEvents;
      if (!events.length) return;
      const first = events[0]!;
      const last = events.at(-1)!;
      const firstStartedAt = typeof first.data.startedAt === 'string' ? first.data.startedAt : first.timestamp;
      const allUnresolvedTools = events.every(isUnresolvedToolEvent);
      const groupCompletedAt = allUnresolvedTools
        ? undefined
        : (typeof last.data.completedAt === 'string' ? last.data.completedAt : last.timestamp);
      pieces.push({
        kind: 'activity',
        group: {
          id: `group-${first.id}`,
          ...activityLabel(events),
          events,
          startedAt: firstStartedAt,
          ...(groupCompletedAt ? { completedAt: groupCompletedAt } : {})
        }
      });
      currentEvents = [];
    };
    for (const event of cleanTurn) {
      if (finalEntries.has(event)) {
        flushActivity();
        pieces.push({ kind: 'event', event, final: true });
        continue;
      }
      if (assistantDescription(event)) {
        if (typeof event.data.text !== 'string' || !event.data.text.trim()) continue;
        if (!hasAnyActivity) {
          flushActivity();
          pieces.push({ kind: 'event', event, final: false });
          continue;
        }
        currentEvents.push(event);
        continue;
      }
      if (isTurnActivity(event) || event.type === 'raw_terminal') {
        currentEvents.push(event);
        continue;
      }
      flushActivity();
      pieces.push({ kind: 'event', event, final: false });
    }
    flushActivity();

    const firstActivityIndex = pieces.findIndex(piece => piece.kind === 'activity');
    if (firstActivityIndex < 0) {
      return pieces
        .filter((piece): piece is Extract<Piece, { kind: 'event' }> => piece.kind === 'event')
        .map(piece => ({ ...piece, ...meta }));
    }

    const reportedTaskStatus = task?.status ?? (terminal ? 'completed' : 'running');
    const taskStatus = reportedTaskStatus === 'completed' && !hasAnswer ? 'incomplete' : reportedTaskStatus;
    const isLatestTurn = turnIndex === turns.length - 1;
    const groups = pieces.flatMap(piece => piece.kind === 'activity' ? [piece.group] : []);
    const activitySection: TimelineSection = {
      ...meta,
      kind: 'activity',
      id: `activity-${groups[0]!.id}`,
      groups,
      hasAnswer,
      taskStatus,
      isLatestTurn,
      // 一轮只有一个过程块：进行中保持实时展开，结束（含中断）后整体收起。
      isActiveTail: !terminal,
      startedAt: userMessage?.timestamp ?? groups[0]!.startedAt
    };
    return pieces.flatMap((piece, index): TimelineSection[] => {
      if (piece.kind === 'event') return [{ ...piece, ...meta }];
      return index === firstActivityIndex ? [activitySection] : [];
    });
  });
}
