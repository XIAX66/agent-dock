import {
  isAssistantReplyOrigin,
  type AgentEvent,
  type TaskRecord
} from '@agent-dock/agent-dock-shared';

/** 侧边会话派活提示词固定前缀（`buildTaskPrompt`）；用于识别主会话/SuperAgent 初始派活消息而非用户直接输入。 */
export const SIDE_TASK_PROMPT_PREFIX = '你是主会话派出的侧边会话，独立推进并完成下面的事项。';
const SUPERAGENT_SIDE_TASK_PROMPT_PREFIX = '你是编排会话（SuperAgent）派出的侧边子会话，独立推进并完成下面的事项。';
const APPEND_TASK_PROMPT_PREFIX = '主会话小猫回复/续做指示（续做原事项，不要新开便签）：';
const SUPERAGENT_APPEND_TASK_PROMPT_PREFIX = '编排会话（SuperAgent）回复/续做指示（续做原事项，不要新开便签）：';
const REWORK_TASK_PROMPT_PATTERN = /^返工第\s*\d+\s*轮。以下验收标准还没通过：/;

/** 侧边会话中不属于「用户直接发言」的系统/自动化/主会话来源。 */
const SIDE_NON_USER_ORIGINS = new Set([
  'injected',
  'maintenance',
  'handoff',
  'recovery',
  'schedule',
  'webhook',
  'sources-router',
  'system',
  'board-mention',
  'ask_user_question_answer',
  'confirm_action_interaction'
]);

/** 主会话里属于系统自动触发而非人类直接发送的来源。 */
const MAIN_SYSTEM_TURN_ORIGINS = new Set([
  'injected',
  'maintenance',
  'handoff',
  'recovery',
  'schedule',
  'webhook'
]);

const MAIN_SYSTEM_MARKERS = [
  '以下是 daemon 汇总的督办信号',
  '以下是 daemon 发起的整理轮次',
  '以下是上一代小猫的交接说明',
  '你只做四件事：派活、验收、汇报、拍板'
];

const OUTPUT_PLUGIN_ORIGIN_PREFIX = 'output-plugin:';

const EXPLICIT_RESUME_CORE = /(继续|接着|恢复|重新开始|重新做|重新启动|重启|取消暂停|解除暂停|不再暂停|不用暂停|别暂停|开跑|\bresume\b|\bunpause\b|\bcontinue\b|\brestart\b)/i;

/**
 * 否定继续 / 保持暂停（不跨分句标点，也不跨「暂停」，避免误伤「不要暂停，继续跑」）。
 */
const NEGATED_RESUME = /(?:不要|别|先别|先不要|别再|不要再|暂不|暂时不|不用|不需要|停止|勿)[^，,。！!；;\n暂停]{0,6}(?:继续|接着|恢复|重新开始|重新做|重新启动|重启|跑|执行|resume|continue|restart)|(?:继续|接着)(?:保持)?(?:暂停|停着|停机|挂起|停止|不动|观望)|\b(?:don't|do\s+not|stop)\s+(?:resume|resuming|continue|continuing|proceed|proceeding|restart|restarting)\b|\b(?:keep|stay|remain)\b[^,.!;\n]{0,16}\b(?:paused|stopped|halted|suspended)\b/i;

/**
 * 延后恢复（如「先暂停，等会儿再继续」「等我通知再恢复」「pause for now, resume later」）：
 * 本轮表达的是现在暂停而非立即恢复。
 */
const DEFERRED_RESUME = /(?:等会儿|等会|一会儿|一会|稍后|晚点|之后|以后|回头|明天|改天|下次|过会儿|过会|等下|等一下|待会|待会儿|等[^，,。！!；;\n]{0,16})[^，,。！!；;\n]{0,8}再(?:继续|接着|恢复|重新开始|重启|跑)|\b(?:resume|continue|restart|proceed)\s+(?:later|tomorrow|after\b|once\s+i\b|when\s+i\b)|\b(?:until|before|when)\s+(?:i\s+(?:say|tell|ask|confirm)|to\s+(?:resume|continue|restart))\b|\bwait\b[^,.!;\n]{0,24}\b(?:resume|continue|restart)\b/i;

/** 技术/需求讨论里作为名词或功能描述出现的恢复字眼，不应被当成恢复执行指令。 */
const RESUME_TOPIC_PHRASE = /(?:继续|恢复|重启)(?:按钮|功能|图标|状态|逻辑|接口|测试|用例|单测|事件|信号|机制|原因|问题|样式|文案|字段|配置|策略|条件|提示|弹窗|卡片|行为|语义|流程|能力|bug)|(?:支持|实现|添加|新增|增加|加上|加个|修复|修一下|排查|调查|检查|看看|看下|测试|验证|写个|设计|优化|重构|分析|梳理|了解)(?:一下)?[^，,。！!；;\n]{0,12}(?:恢复|续跑|断点恢复)|\b(?:resume|continue|restart)\s+(?:button|feature|icon|state|status|logic|api|test|tests|spec|handler|event|signal|bug|issue|flow|behavior|behaviour|flag|mode|ui|ux|card|dialog)\b/gi;

/** 否定暂停（如「不要暂停」「不用停了」「don't pause」「unpause」）。 */
const NEGATED_PAUSE_PHRASE = /(?:不要|别|先别|不用|不需要|无需|取消|解除|不再)(?:再)?(?:暂停|停止|停掉|停下|挂起|中止|终止)|\b(?:don't|do\s+not|never|no\s+need\s+to)\s+(?:pause|stop|suspend|halt)\b|\bunpause\b/gi;

/** 把「暂停/停止」作为界面元素、功能需求、条件逻辑或 bug 描述来讨论的短语。 */
const PAUSE_TOPIC_PHRASE = /(?:暂停|停止|中止|终止)(?:按钮|功能|图标|状态|逻辑|接口|测试|用例|单测|事件|信号|机制|原因|问题|样式|文案|字段|配置|策略|条件|提示|弹窗|卡片|行为|语义|流程|能力|bug)|(?:支持|实现|添加|新增|增加|加上|加个|修复|修一下|排查|调查|检查|看看|看下|测试|验证|写个|设计|优化|重构|分析|梳理|了解)(?:一下)?[^，,。！!；;\n]{0,12}(?:暂停|停止|中止|终止)|(?:如果|当|遇到|一旦)[^，,。！!；;\n]{0,12}(?:自动)?(?:暂停|停止)|\b(?:pause|stop|suspend|halt)\s+(?:button|feature|icon|state|status|logic|api|test|tests|spec|handler|event|signal|bug|issue|flow|behavior|behaviour|flag|mode|ui|ux|card|dialog)\b/gi;

/** 纯粹询问「是不是暂停了 / 停了吗」的状态问句，不是要求暂停的指令。 */
const PAUSE_STATUS_QUESTION = /(?:是不是|是否|有没有|怎么|为什么|为啥)[^，,。！!；;\n]{0,14}(?:暂停|停了|停止|停掉|停住)(?:了)?(?:吗|呢)?[？?]?|[^，,。！!；;\n]{0,20}(?:暂停|停了|停止|停掉|停住)(?:了)?吗[？?]?|\b(?:is|are|was|were|has|have)\b[^?.!\n]{0,30}\b(?:paused|stopped|halted|suspended)\b\s*\?/gi;

const PAUSE_NEGATED_CONTINUE = /(?:先|暂时|临时)?(?:不要|别|勿|暂不|暂时不|不用|不需要)(?:再)?(?:继续|接着|恢复|跑|运行|执行|推进|做了|干了|处理|重试|重启)|(?:继续|接着)(?:保持)?(?:暂停|停着|停机|挂起|停止|不动|观望)|保持(?:暂停|停止|停着)|\b(?:don't|do\s+not|stop)\s+(?:continue|continuing|resume|resuming|proceed|proceeding|run|running|execute|executing|retry|retrying|working)\b|\b(?:keep|stay|remain)\b[^,.!;\n]{0,16}\b(?:paused|stopped|halted|suspended)\b/i;

const PAUSE_ZH_COMMAND = /(?:暂停|挂起|停一下|停下来|停掉|停住|停手|先停|暂缓|先缓一缓|先搁置|先放着|先按住|先\s*hold\s*住|把[^，,。！!；;\n]{0,16}停(?:了|一下|吧|掉|住)|中止(?:一下|吧|掉|了|当前|这个|后台|任务|进程|执行|运行)?|终止(?:一下|吧|掉|了|当前|这个|后台|任务|进程|执行|运行)?|停止(?:一下|吧|掉|了|当前|这个|后台|任务|进程|执行|运行|跑|工作|处理|脚本|服务)?)/i;

const PAUSE_EN_COMMAND = /\b(?:pause|suspend|halt)\b|\bstop\s+(?:the\s+|this\s+|that\s+|all\s+)?(?:background\s+)?(?:task|job|process|worker|script|server|service|build|sync|run|running|executing|processing|for\s+now|now|here|it)\b|\bhold\s+off(?:\s+for\s+now)?\b|^(?:please\s+)?hold\s+on(?:\s+for\s+now)?[!.,\s]*$/i;

const PASSIVE_ACK_WORDS = [
  '好的', '收到', '明白', '了解', '谢谢', '多谢', '辛苦了', '辛苦', '没问题', '行', '好', '嗯', '哦', '噢',
  'thanks', 'thank you', 'thx', 'got it', 'okay', 'ok', 'alright', 'sure', 'noted', 'cool'
];
const PASSIVE_STATUS_QUERY = /(进度|状态|停在哪|到哪了|断点|保存了吗|保存好了吗|确认一下|怎么样了|还在跑|停了吗|checkpoint|status|progress|where\s+did\s+it\s+stop)/i;
const ACTIVE_WORK_VERB = /(改一下|修改|修一下|修复|实现|加上|加个|做一个|做一下|跑一下|跑跑|执行|运行|验证|测试|部署|发版|创建|删除|导出|提交|处理|重启|继续|恢复|接着)/;

const USER_MESSAGE_SUMMARY_MAX_CHARS = 200;

export interface SideSessionUserMessage {
  text: string;
  summary: string;
  timestamp: string;
  marker: string;
  sequence?: number;
  taskId?: string;
  origin?: string;
}

export interface SideSessionUserPause extends SideSessionUserMessage {
  source: 'live' | 'persisted';
}

export interface PersistedUserPauseState {
  at?: string;
  text?: string;
  marker?: string;
  resumedAt?: string;
  resumedMarker?: string;
}

export interface SideSessionLatestTurn {
  text: string;
  timestamp: string;
  marker: string;
  origin?: string;
  sequence?: number;
  taskId?: string;
  taskStatus?: TaskRecord['status'];
  directUser: boolean;
  humanFollowUp: boolean;
}

export interface SideSessionUserState {
  /** 侧边会话最近一轮（不区分用户/系统）的标识，供关闭便签时记录水位防止迟到状态误重开。 */
  latestTurnMarker?: string;
  /** 侧边会话最近一轮的元信息（含来源、时间与是否属于用户直接续聊触发）。 */
  latestTurnEntry?: SideSessionLatestTurn;
  /** 最后一轮若是用户直接在侧边会话发出（含运行中 steer），则为该条用户原话。 */
  latestTurnDirectUser?: SideSessionUserMessage;
  /** 侧边会话历史中最近一条用户直接发言（不限于最后一轮）。 */
  latestDirectUser?: SideSessionUserMessage;
  /** 当前仍生效的用户文字暂停指令；已被明确恢复或被用户更新的非暂停直接指令覆盖时为 undefined。 */
  activePause?: SideSessionUserPause;
  /** 历史中是否出现过覆盖旧暂停的用户直接非暂停指令，用于同步清理任务表里过期的暂停标记。 */
  supersededByDirectUser: boolean;
}

export interface MainSessionUserTurn {
  text: string;
  summary: string;
  timestamp: string;
  origin?: string;
}

export interface MainSessionResumeContext {
  runningSystemTurnOrigin?: string;
  latestUserTurn?: MainSessionUserTurn;
}

export type PauseGuardBlockReason =
  | 'missing_resume'
  | 'system_turn'
  | 'stale_instruction'
  | 'main_not_resume'
  | 'no_fresh_user_resume'
  | 'rework_blocked'
  | 'answer_blocked'
  | 'start_blocked';

export function compactUserText(text: string, maxChars = USER_MESSAGE_SUMMARY_MAX_CHARS): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized || maxChars <= 0) return '';
  const chars = [...normalized];
  return chars.length <= maxChars ? normalized : `${chars.slice(0, maxChars).join('').trimEnd()}…`;
}

/** 只有用户明确表达「继续/恢复/取消暂停」且非否定、非延后恢复时才算显式恢复意图。 */
export function hasExplicitResume(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (NEGATED_RESUME.test(trimmed) || DEFERRED_RESUME.test(trimmed)) return false;
  const cleaned = trimmed.replace(RESUME_TOPIC_PHRASE, ' ').trim();
  if (!cleaned) return false;
  return EXPLICIT_RESUME_CORE.test(cleaned);
}

/** 识别用户在侧边会话直接发出的暂停/停止意图（过滤功能/bug 讨论、状态问句、否定暂停与明确恢复）。 */
export function hasUserPauseIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (hasExplicitResume(trimmed)) return false;
  const cleaned = trimmed
    .replace(NEGATED_PAUSE_PHRASE, ' ')
    .replace(PAUSE_TOPIC_PHRASE, ' ')
    .replace(PAUSE_STATUS_QUESTION, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return false;
  return PAUSE_NEGATED_CONTINUE.test(cleaned)
    || PAUSE_ZH_COMMAND.test(cleaned)
    || PAUSE_EN_COMMAND.test(cleaned);
}

/** 暂停后的纯寒暄/致谢/进度确认（如「好的谢谢」「断点保存好了吗？」）不自动解除暂停态。 */
export function isPassiveFollowUpAfterPause(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (hasExplicitResume(trimmed)) return false;
  const compact = trimmed.replace(/[，,。！？?!.\s~～…]/g, '').toLowerCase();
  let rest = compact;
  for (const word of [...PASSIVE_ACK_WORDS].sort((a, b) => b.length - a.length)) {
    rest = rest.replaceAll(word.replace(/\s+/g, ''), '');
  }
  if (!rest) return true;
  return PASSIVE_STATUS_QUERY.test(trimmed) && !ACTIVE_WORK_VERB.test(trimmed);
}

export function isMainSystemTurnOrigin(origin?: string | null): boolean {
  if (!origin) return false;
  return MAIN_SYSTEM_TURN_ORIGINS.has(origin.trim());
}

/** 判断侧边会话里的某条 `role='user'` 消息是否属于人类直接发言（排除主会话派活/续做/返工/系统轮次）。 */
export function isSideSessionDirectUserMessage(text: string, origin?: string | null): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const normalizedOrigin = origin?.trim();
  if (normalizedOrigin) {
    if (isAssistantReplyOrigin(normalizedOrigin)) return false;
    if (SIDE_NON_USER_ORIGINS.has(normalizedOrigin)) return false;
    if (normalizedOrigin.startsWith(OUTPUT_PLUGIN_ORIGIN_PREFIX)) return false;
  }
  if (trimmed.startsWith(SIDE_TASK_PROMPT_PREFIX)) return false;
  if (trimmed.startsWith(SUPERAGENT_SIDE_TASK_PROMPT_PREFIX)) return false;
  if (trimmed.startsWith(APPEND_TASK_PROMPT_PREFIX)) return false;
  if (trimmed.startsWith(SUPERAGENT_APPEND_TASK_PROMPT_PREFIX)) return false;
  if (REWORK_TASK_PROMPT_PATTERN.test(trimmed)) return false;
  return true;
}

/** 识别人类用户在 Web/飞书端点击交互卡片提交的响应（排除小猫代答 `source: 'assistant'`）。 */
export function isDirectHumanInteractiveCardMessage(text: string, origin?: string | null): boolean {
  const normalizedOrigin = origin?.trim();
  if (!normalizedOrigin) return false;
  const isCardOrigin = normalizedOrigin === 'ask_user_question_answer'
    || normalizedOrigin === 'confirm_action_interaction'
    || normalizedOrigin.startsWith(OUTPUT_PLUGIN_ORIGIN_PREFIX);
  if (!isCardOrigin) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed) as { source?: unknown } | undefined;
    if (parsed && typeof parsed === 'object' && (parsed.source === 'web' || parsed.source === 'lark')) {
      return true;
    }
  } catch { /* 非 JSON 载荷时尝试轻量文本匹配 */ }
  return /"source"\s*:\s*"(?:web|lark)"/i.test(trimmed);
}

/**
 * 判断一条发往已关闭便签侧边会话的消息是否属于「用户直接续聊触发」：
 * - 允许 Web/CLI/飞书等人类直接输入与人类点击交互卡；
 * - 严格排除系统内部轮次（schedule/recovery/maintenance/handoff/injected/webhook/sources-router/system/board-mention）与编排会话自动派发。
 */
export function isClosedTaskFollowUpTrigger(text: string, origin?: string | null): boolean {
  return isSideSessionDirectUserMessage(text, origin) || isDirectHumanInteractiveCardMessage(text, origin);
}

/**
 * 判断已关闭便签是否被侧边会话中「关闭之后的新用户直接消息」重新激活。
 * 三重防误触护栏：
 * 1. 最新一轮必须属于人类直接触发（排除系统内部消息与编排派发）；
 * 2. 最新一轮 marker 不能等于便签关闭时刻的 `closedTurnMarker`（防同毫秒迟到状态事件误重开）；
 * 3. 若带 `closedAt` 水位，最新一轮时间不得早于 `closedAt`；且运行态触发时排除已终态的历史 TaskRecord。
 */
export function detectClosedTaskUserFollowUp(input: {
  closedAt?: string;
  closedTurnMarker?: string;
  sideUserState: SideSessionUserState;
  requireNotTerminalTask?: boolean;
}): SideSessionUserMessage | undefined {
  const latest = input.sideUserState.latestTurnEntry;
  if (!latest || !latest.humanFollowUp) return undefined;
  if (input.closedTurnMarker && latest.marker === input.closedTurnMarker) {
    return undefined;
  }
  if (
    input.requireNotTerminalTask
    && latest.taskStatus
    && (latest.taskStatus === 'completed' || latest.taskStatus === 'failed' || latest.taskStatus === 'interrupted')
  ) {
    return undefined;
  }
  if (input.closedAt && latest.timestamp) {
    const entryMs = Date.parse(latest.timestamp);
    const closedMs = Date.parse(input.closedAt);
    if (Number.isFinite(entryMs) && Number.isFinite(closedMs) && entryMs < closedMs) {
      return undefined;
    }
  }
  return {
    text: latest.text,
    summary: compactUserText(latest.text),
    timestamp: latest.timestamp,
    marker: latest.marker,
    ...(latest.sequence === undefined ? {} : { sequence: latest.sequence }),
    ...(latest.taskId ? { taskId: latest.taskId } : {}),
    ...(latest.origin ? { origin: latest.origin } : {})
  };
}

function isMainDirectUserMessage(text: string, origin?: string | null): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (isMainSystemTurnOrigin(origin)) return false;
  if (MAIN_SYSTEM_MARKERS.some(marker => trimmed.includes(marker))) return false;
  return true;
}

interface MergedTurnEntry {
  text: string;
  timestamp: string;
  marker: string;
  origin?: string;
  sequence?: number;
  taskId?: string;
  taskStatus?: TaskRecord['status'];
  queuedPending?: boolean;
  orderIndex: number;
}

function mergeSessionUserEntries(
  events: AgentEvent[],
  tasks: TaskRecord[] = []
): MergedTurnEntry[] {
  const taskById = new Map<string, TaskRecord>();
  for (const task of tasks) {
    if (task?.id) taskById.set(task.id, task);
  }

  const eventEntries: MergedTurnEntry[] = [];
  const seenTaskIds = new Set<string>();
  let orderIndex = 0;

  for (const event of events) {
    const data = event.data as Record<string, unknown> | undefined;
    if (event.type !== 'text' || data?.role !== 'user') continue;
    const rawText = typeof data.text === 'string' ? data.text.trim() : '';
    if (!rawText) continue;
    const taskId = (typeof data.taskId === 'string' && data.taskId.trim())
      || (typeof data.steeredTaskId === 'string' && data.steeredTaskId.trim())
      || undefined;
    const linkedTask = taskId ? taskById.get(taskId) : undefined;
    if (linkedTask?.status === 'cancelled') continue;
    if (taskId) seenTaskIds.add(taskId);
    const origin = (typeof data.origin === 'string' && data.origin.trim())
      ? data.origin.trim()
      : (linkedTask?.origin?.trim() || undefined);
    const timestamp = event.timestamp || linkedTask?.createdAt || '';
    const marker = taskId ? `task:${taskId}` : `event:${event.id}`;
    eventEntries.push({
      text: rawText,
      timestamp,
      marker,
      ...(origin ? { origin } : {}),
      sequence: event.sequence,
      ...(taskId ? { taskId } : {}),
      ...(linkedTask?.status ? { taskStatus: linkedTask.status } : {}),
      orderIndex: orderIndex++
    });
  }

  const unemittedEntries: MergedTurnEntry[] = [];
  for (const task of taskById.values()) {
    if (task.status === 'cancelled' || seenTaskIds.has(task.id) || !task.prompt.trim()) continue;
    unemittedEntries.push({
      text: task.prompt.trim(),
      timestamp: task.createdAt,
      marker: `task:${task.id}`,
      ...(task.origin?.trim() ? { origin: task.origin.trim() } : {}),
      taskId: task.id,
      taskStatus: task.status,
      queuedPending: task.status === 'queued',
      orderIndex: orderIndex++
    });
  }

  if (!unemittedEntries.length) return eventEntries;

  const isTerminalUnemitted = (entry: MergedTurnEntry) =>
    entry.sequence === undefined
    && (entry.taskStatus === 'completed' || entry.taskStatus === 'failed' || entry.taskStatus === 'interrupted');

  const combined = [...eventEntries, ...unemittedEntries];
  combined.sort((left, right) => {
    // 仍在排队等待执行的新任务排在已落事件的轮次之后；若两者都在排队则按创建时间排序。
    if (Boolean(left.queuedPending) !== Boolean(right.queuedPending)) {
      return left.queuedPending ? 1 : -1;
    }
    if (left.sequence !== undefined && right.sequence !== undefined) {
      return left.sequence - right.sequence;
    }
    const leftMs = Date.parse(left.timestamp);
    const rightMs = Date.parse(right.timestamp);
    if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
      return leftMs - rightMs;
    }
    // 同毫秒平局时，已终态且未落事件的历史任务不应压过同毫秒的已落事件或进行中轮次。
    const leftTerminalUnemitted = isTerminalUnemitted(left);
    const rightTerminalUnemitted = isTerminalUnemitted(right);
    if (leftTerminalUnemitted !== rightTerminalUnemitted) {
      return leftTerminalUnemitted ? -1 : 1;
    }
    return left.orderIndex - right.orderIndex;
  });

  return combined;
}

/**
 * 分析侧边会话的最新用户直接发言与有效暂停状态。
 * - 同时融合 events（含 mid-turn steer）与尚未落事件的 queued/running tasks；
 * - 区分主会话派活/续做/返工与人类直接输入；
 * - 与任务表上的持久化暂停/恢复水位对齐，保证「暂停 → 明确恢复 → 后续正常续做 → 再次暂停」完整闭环。
 */
export function analyzeSideSessionUserState(input: {
  events: AgentEvent[];
  tasks?: TaskRecord[];
  persistedPause?: PersistedUserPauseState;
}): SideSessionUserState {
  const entries = mergeSessionUserEntries(input.events, input.tasks);
  const latestOverall = entries.at(-1);

  const toUserMessage = (entry: MergedTurnEntry): SideSessionUserMessage => ({
    text: entry.text,
    summary: compactUserText(entry.text),
    timestamp: entry.timestamp,
    marker: entry.marker,
    ...(entry.sequence === undefined ? {} : { sequence: entry.sequence }),
    ...(entry.taskId ? { taskId: entry.taskId } : {}),
    ...(entry.origin ? { origin: entry.origin } : {})
  });

  const latestTurnDirectUser = latestOverall && isSideSessionDirectUserMessage(latestOverall.text, latestOverall.origin)
    ? toUserMessage(latestOverall)
    : undefined;

  const latestTurnEntry: SideSessionLatestTurn | undefined = latestOverall
    ? {
        text: latestOverall.text,
        timestamp: latestOverall.timestamp,
        marker: latestOverall.marker,
        ...(latestOverall.origin ? { origin: latestOverall.origin } : {}),
        ...(latestOverall.sequence === undefined ? {} : { sequence: latestOverall.sequence }),
        ...(latestOverall.taskId ? { taskId: latestOverall.taskId } : {}),
        ...(latestOverall.taskStatus ? { taskStatus: latestOverall.taskStatus } : {}),
        directUser: Boolean(latestTurnDirectUser),
        humanFollowUp: isClosedTaskFollowUpTrigger(latestOverall.text, latestOverall.origin)
      }
    : undefined;

  const baseMeta = {
    ...(latestOverall ? { latestTurnMarker: latestOverall.marker } : {}),
    ...(latestTurnEntry ? { latestTurnEntry } : {}),
    ...(latestTurnDirectUser ? { latestTurnDirectUser } : {})
  };

  const directEntries = entries.filter(entry => isSideSessionDirectUserMessage(entry.text, entry.origin));
  const latestDirectUser = directEntries.length ? toUserMessage(directEntries.at(-1)!) : undefined;

  let candidatePause: SideSessionUserMessage | undefined;
  let supersededByDirectUser = false;

  for (const entry of directEntries) {
    if (hasUserPauseIntent(entry.text)) {
      candidatePause = toUserMessage(entry);
      supersededByDirectUser = false;
    } else if (candidatePause) {
      if (!isPassiveFollowUpAfterPause(entry.text)) {
        candidatePause = undefined;
        supersededByDirectUser = true;
      }
    }
  }

  const persisted = input.persistedPause;
  if (candidatePause) {
    if (persisted?.resumedMarker && persisted.resumedMarker === candidatePause.marker) {
      return {
        ...baseMeta,
        ...(latestDirectUser ? { latestDirectUser } : {}),
        supersededByDirectUser: false
      };
    }
    return {
      ...baseMeta,
      ...(latestDirectUser ? { latestDirectUser } : {}),
      activePause: { ...candidatePause, source: 'live' },
      supersededByDirectUser: false
    };
  }

  // 若侧边会话里已有更新的用户直接非暂停指令覆盖了旧暂停，不再回落到旧持久化标记。
  if (supersededByDirectUser) {
    return {
      ...baseMeta,
      ...(latestDirectUser ? { latestDirectUser } : {}),
      supersededByDirectUser: true
    };
  }

  // 若最新直接用户发言晚于持久化暂停时间且非被动确认，也视为覆盖了持久化暂停。
  if (persisted?.at && latestDirectUser) {
    const latestMs = Date.parse(latestDirectUser.timestamp);
    const persistedMs = Date.parse(persisted.at);
    if (
      Number.isFinite(latestMs)
      && Number.isFinite(persistedMs)
      && latestMs > persistedMs
      && !isPassiveFollowUpAfterPause(latestDirectUser.text)
    ) {
      return {
        ...baseMeta,
        ...(latestDirectUser ? { latestDirectUser } : {}),
        supersededByDirectUser: true
      };
    }
  }

  if (persisted?.at && (!persisted.marker || persisted.marker !== persisted.resumedMarker)) {
    const text = persisted.text?.trim() || '用户在侧边会话要求暂停';
    return {
      ...baseMeta,
      ...(latestDirectUser ? { latestDirectUser } : {}),
      activePause: {
        text,
        summary: compactUserText(text),
        timestamp: persisted.at,
        marker: persisted.marker ?? `persisted:${persisted.at}`,
        source: 'persisted'
      },
      supersededByDirectUser: false
    };
  }

  return {
    ...baseMeta,
    ...(latestDirectUser ? { latestDirectUser } : {}),
    supersededByDirectUser: false
  };
}

/** 分析主会话当前是否正在跑系统/督办轮次，以及最近一条人类用户消息（用于拦截过时续跑）。 */
export function analyzeMainSessionResumeContext(input: {
  events: AgentEvent[];
  tasks?: TaskRecord[];
  runtimeTasks?: TaskRecord[];
}): MainSessionResumeContext {
  const mergedTasks = new Map<string, TaskRecord>();
  for (const task of input.tasks ?? []) {
    if (task?.id) mergedTasks.set(task.id, task);
  }
  for (const task of input.runtimeTasks ?? []) {
    if (task?.id) mergedTasks.set(task.id, task);
  }
  const allTasks = [...mergedTasks.values()];

  const runningSystem = allTasks.find(task => task.status === 'running' && isMainSystemTurnOrigin(task.origin));
  const entries = mergeSessionUserEntries(input.events, allTasks);
  const directMainEntries = entries.filter(entry => isMainDirectUserMessage(entry.text, entry.origin));
  const latest = directMainEntries.at(-1);

  return {
    ...(runningSystem?.origin ? { runningSystemTurnOrigin: runningSystem.origin } : {}),
    ...(latest ? {
      latestUserTurn: {
        text: latest.text,
        summary: compactUserText(latest.text),
        timestamp: latest.timestamp,
        ...(latest.origin ? { origin: latest.origin } : {})
      }
    } : {})
  };
}

/**
 * 评估一次续跑请求是否被侧边会话的用户文字暂停指令拦截：
 * 1. 请求正文必须明确表达恢复意图且不能带暂停/否定继续语义；
 * 2. 主会话当前处于督办/系统轮次（injected / maintenance / handoff / schedule / recovery）时禁止恢复；
 * 3. 若主会话存在人类用户历史，最新用户消息必须不早于侧边暂停时间且本身明确表达恢复意图；
 * 4. 若主会话无人类用户历史且调用明确来自主会话（from === mainSessionId），缺少新用户授权则拦截。
 */
export function evaluateUserPauseResumeGuard(input: {
  requestText: string;
  activePause: SideSessionUserPause;
  mainContext: MainSessionResumeContext;
  fromMainSession: boolean;
}): { allowed: true } | { allowed: false; reason: PauseGuardBlockReason } {
  const { requestText, activePause, mainContext, fromMainSession } = input;

  if (hasUserPauseIntent(requestText) || !hasExplicitResume(requestText)) {
    return { allowed: false, reason: 'missing_resume' };
  }

  if (mainContext.runningSystemTurnOrigin) {
    return { allowed: false, reason: 'system_turn' };
  }

  const latestMainUser = mainContext.latestUserTurn;
  if (latestMainUser) {
    const mainTs = Date.parse(latestMainUser.timestamp);
    const pauseTs = Date.parse(activePause.timestamp);
    if (Number.isFinite(mainTs) && Number.isFinite(pauseTs) && mainTs < pauseTs) {
      return { allowed: false, reason: 'stale_instruction' };
    }
    if (hasUserPauseIntent(latestMainUser.text) || !hasExplicitResume(latestMainUser.text)) {
      return { allowed: false, reason: 'main_not_resume' };
    }
    return { allowed: true };
  }

  if (fromMainSession) {
    return { allowed: false, reason: 'no_fresh_user_resume' };
  }

  return { allowed: true };
}

/**
 * 拼装自然结束一轮时的 `[review]` 单行督办详情：
 * - 若存在侧边会话最新用户原话，优先透出在「最后回复摘要」之前；
 * - 若检测到用户文字暂停，显式标注暂停意图并提示禁止按旧指令自动续跑；
 * - 严格保持单行，兼容前端 `parseSupervisionDetail`。
 */
export function formatSideSessionReviewDetail(input: {
  latestTurnDirectUser?: SideSessionUserMessage;
  activePause?: SideSessionUserPause;
  assistantSummary?: string;
  pendingCard?: { proseSummary?: string; cardSummary: string };
}): string {
  const parts: string[] = [];
  const { latestTurnDirectUser, activePause, assistantSummary, pendingCard } = input;

  if (activePause) {
    parts.push('侧边会话这一轮结束，检测到用户在侧边会话要求暂停');
    if (latestTurnDirectUser && latestTurnDirectUser.summary && latestTurnDirectUser.summary !== activePause.summary) {
      parts.push(`侧边会话最新用户原话：${latestTurnDirectUser.summary}`);
      parts.push(`有效暂停原话：${activePause.summary}`);
    } else {
      parts.push(`侧边会话最新用户原话：${activePause.summary}`);
    }
    parts.push('该暂停指令优先于旧的继续要求，禁止按旧指令自动续跑，先汇报现状并等用户明确要求恢复后再继续');
  } else {
    parts.push('侧边会话这一轮结束，等待验收');
    if (latestTurnDirectUser?.summary) {
      parts.push(`侧边会话最新用户原话：${latestTurnDirectUser.summary}`);
    }
  }

  if (pendingCard) {
    if (pendingCard.proseSummary) {
      parts.push(`最后回复摘要：${pendingCard.proseSummary}`);
    }
    parts.push(pendingCard.cardSummary);
  } else if (assistantSummary) {
    parts.push(`最后回复摘要：${assistantSummary}`);
  }

  return parts.join('；').replace(/[\r\n]+/g, ' ').trim();
}
