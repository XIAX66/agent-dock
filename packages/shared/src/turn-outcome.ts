/**
 * 一轮任务（turn）的终态规则。
 *
 * 同一套判断此前散在三处各写了一遍：runtime 决定 task 判 completed 还是 failed、
 * Web 时间线决定把哪条文本作为「最终输出」高亮、飞书卡片决定把哪条文本提升成最终回复区块。
 * 三份实现已经跑偏——飞书那份把 `error` / `status` / `permission_request` 也算作活动，
 * runtime 与 Web 只认 `thinking` / `tool_call` / `tool_result`；工具状态那份还漏了乱序保护，
 * 迟到的 `running` 快照足以把一个已经跑完的轮次判成失败。
 *
 * 这里收敛成唯一实现。输入只要求 `{ type, data }`，所以原生 `AgentEvent`、Web 的
 * `TimelineEvent`、飞书 compact 之后的 `TraceEntry` 都能直接喂进来。
 *
 * 两个判断都必须**看顺序**，不能只看聚合结果，否则会把有完整回答的轮次误判成失败：
 * - 最终输出（`pickFinalAssistantEntry`）：严格取「最后一次活动之后的最后一条文本」，
 *   取不到再退化到末条文本——答案存在就不该报「未返回最终输出」。
 * - 卡住的工具调用（`unresolvedToolCallsAfterAnswer`）：只有落在最终输出**之后**的才算
 *   失败原因；之前没收口的说明 Agent 已越过它继续作答。
 *
 * 「顺序」里工具调用的位置是它**首次出现**的位置：同一个 toolCallId 的后续推送只更新状态，
 * 不算 Agent 又动了一次手。Web 时间线和飞书 compact 本来就这么合并；runtime 喂的是原始事件，
 * 不在这里对齐的话，后台进程（Agent 起的 dev server）每秒一条的进度推送会落在回答后面，
 * 把已经答完的轮次判成「说到一半去干活」——整轮标红、最终输出被丢掉。
 */
export interface TurnOutcomeEntry {
  type: string;
  data: any;
}

/** 工具调用的终态：出现后不应被任何迟到的更新推翻。 */
const isTerminalToolStatus = (status: string) => status === 'completed' || status === 'failed';

/** 明确表示「仍在执行」的状态。未知状态不计入未解决，避免新增状态字面量把正常轮次判失败。 */
const isPendingToolStatus = (status: string) => status === 'running' || status === 'pending' || status === 'started' || status === 'in_progress';

const isAssistantText = (entry: TurnOutcomeEntry) => entry.type === 'text' && entry.data?.role !== 'user';

const isToolEntry = (entry: TurnOutcomeEntry) => entry.type === 'tool_call' || entry.type === 'tool_result';

const toolCallIdOf = (entry: TurnOutcomeEntry) => String(entry.data?.id ?? '');

const toolStatusOf = (entry: TurnOutcomeEntry) => String(entry.data?.status ?? (entry.type === 'tool_result' ? 'completed' : 'running')).toLowerCase();

/**
 * 轮次中由驱动归一化出的状态级失败（如 cursor-agent 的 `agent_stream_error`、
 * claude-agent-acp / codex-acp 的 `compaction(phase='failed')`）。
 *
 * 这类事件原本被转换成 `status` 以避免污染可见正文，但若后续没有产生新的有效 assistant 正文恢复，
 * 本轮实际上已异常中断，绝不能把错误之前（尤其是工具调用之前）的旧正文退化当成最终输出。
 */
export interface TurnStatusFailure {
  kind: 'agent_stream_error' | 'compaction_failed';
  detail?: string;
}

function readStatusFailureDetail(data: Record<string, unknown>): string | undefined {
  for (const key of ['detail', 'error', 'message'] as const) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** 识别单条事件是否属于轮次内可打断本轮的失败状态事件。 */
export function extractTurnStatusFailure(entry: TurnOutcomeEntry): TurnStatusFailure | undefined {
  if (entry.type !== 'status') return undefined;
  const data = entry.data;
  if (!data || typeof data !== 'object') return undefined;
  const record = data as Record<string, unknown>;
  const state = typeof record.state === 'string' ? record.state.trim() : '';
  const detail = readStatusFailureDetail(record);
  if (state === 'agent_stream_error') {
    return { kind: 'agent_stream_error', ...(detail ? { detail } : {}) };
  }
  if (state === 'compaction' && record.phase === 'failed') {
    return { kind: 'compaction_failed', ...(detail ? { detail } : {}) };
  }
  return undefined;
}

export const isTurnStatusFailure = (entry: TurnOutcomeEntry): boolean => extractTurnStatusFailure(entry) !== undefined;

export function formatTurnStatusFailureMessage(failure: TurnStatusFailure): string {
  if (failure.kind === 'compaction_failed') {
    return failure.detail
      ? `Agent 上下文压缩失败：${failure.detail}`
      : 'Agent 上下文压缩失败，本轮任务未正常结束';
  }
  return failure.detail
    ? `Agent 输出流异常中断：${failure.detail}`
    : 'Agent 输出流异常中断，本轮任务未正常结束';
}

function extractAssistantTextFailure(entry: TurnOutcomeEntry): TurnStatusFailure | undefined {
  if (!isAssistantText(entry)) return undefined;
  const text = typeof entry.data?.text === 'string' ? entry.data.text : '';
  if (!text || isAgentWarningText(text)) return undefined;
  if (isAgentStreamErrorText(text)) {
    const detail = text.trim();
    return { kind: 'agent_stream_error', ...(detail ? { detail } : {}) };
  }
  const suffix = extractAgentStreamErrorSuffix(text);
  return suffix ? { kind: 'agent_stream_error', detail: suffix } : undefined;
}

function cleanAssistantChunkText(entry: TurnOutcomeEntry): string {
  if (!isAssistantText(entry)) return '';
  const text = typeof entry.data?.text === 'string' ? entry.data.text : '';
  if (!text || isAgentWarningText(text) || isAgentStreamErrorText(text)) return '';
  return stripAgentStreamErrorSuffix(text);
}

/**
 * 检查事件序列的当前轮次中是否存在「尚未恢复」的状态失败事件。
 *
 * 时序规则：
 * - 遇到 `agent_stream_error`、`compaction(phase='failed')` 或带流错误前缀/后缀的 assistant 文本时记录待恢复失败；
 * - 只有在该事件之后出现非空的有效 assistant 正文（排除告警、流错误与纯空白片段），
 *   才视为 Agent 已自动恢复，清除待恢复失败；
 * - 遇到新一轮用户消息（非 mid-turn steering）时重置上下文，保证传入多轮事件也能按末轮判定。
 */
export function findUnrecoveredStatusFailure(entries: TurnOutcomeEntry[]): TurnStatusFailure | undefined {
  let pending: TurnStatusFailure | undefined;
  for (const entry of entries) {
    if (entry.type === 'text' && entry.data?.role === 'user' && entry.data?.steered !== true) {
      pending = undefined;
      continue;
    }
    const failure = extractTurnStatusFailure(entry) ?? extractAssistantTextFailure(entry);
    if (failure) {
      pending = failure.detail || pending?.kind !== failure.kind
        ? failure
        : { ...failure, ...(pending.detail ? { detail: pending.detail } : {}) };
      continue;
    }
    if (!pending) continue;
    if (cleanAssistantChunkText(entry).trim()) {
      pending = undefined;
    }
  }
  return pending;
}

/**
 * 更早的轮次发起、当前轮次里还在推进度的调用（runtime 落库时打 `carriedOver`）。
 * 它既不是这一轮的活动，也不是这一轮没收口的调用：Agent 这一轮根本没碰它。
 *
 * 展示层（Web 时间线、飞书卡片、CLI 转录）也要整条跳过：它们按「首次出现」给工具占位，
 * 这条推送落在回答中间时会把回答切成两段，最终输出只剩后半句。
 */
export const isCarriedOverToolCall = (entry: TurnOutcomeEntry) => isToolEntry(entry) && entry.data?.carriedOver === true;

/**
 * 计入「本轮发生过活动」的事件类型。严格规则里它们之后必须再出现 assistant text 才能算
 * 最终输出——工具调用前的阶段描述不得提升为最终输出。
 */
export function isTurnActivity(entry: TurnOutcomeEntry): boolean {
  return entry.type === 'thinking' || entry.type === 'tool_call' || entry.type === 'tool_result';
}

/**
 * 按 toolCallId 归并出「每条工具调用的最终状态」。
 *
 * 终态（completed / failed）一旦出现就不再回退。ACP 会对同一个 toolCallId 重复推送
 * tool_call_update，迟到的 pending / in_progress / running 只是乱序的旧快照，不代表
 * 工具重新开始执行；只保护字面量 'running' 会让乱序更新把完成轮次判成失败。
 */
function toolCallStatuses(entries: TurnOutcomeEntry[]): Map<string, string> {
  const calls = new Map<string, string>();
  for (const entry of entries) {
    if (!isToolEntry(entry) || isCarriedOverToolCall(entry)) continue;
    const id = toolCallIdOf(entry);
    if (!id) continue;
    const status = toolStatusOf(entry);
    const previous = calls.get(id);
    if (previous && isTerminalToolStatus(previous) && !isTerminalToolStatus(status)) continue;
    calls.set(id, status);
  }
  return calls;
}

/** 未返回结果的工具调用 id（按首次出现顺序）。 */
export function unresolvedToolCallIds(entries: TurnOutcomeEntry[]): string[] {
  const ids: string[] = [];
  for (const [id, status] of toolCallStatuses(entries)) if (isPendingToolStatus(status)) ids.push(id);
  return ids;
}

/**
 * 本轮是否存在未返回结果的工具调用——不分位置，任何一处没收口都算。
 *
 * 判「这一轮该不该算失败」不要直接用它：最终输出之前就没收口的调用说明 Agent 已经越过它
 * 继续作答（见 `unresolvedToolCallsAfterAnswer`）。需要「这一轮有没有卡在等工具上」时用那个。
 */
export function hasUnresolvedToolCalls(entries: TurnOutcomeEntry[]): boolean {
  return unresolvedToolCallIds(entries).length > 0;
}

/**
 * 卡在「最终输出之后」的未返回结果工具调用 id——只有这些才说明 Agent 停在等工具上。
 *
 * 最终输出**之前**就没收口的调用不构成失败原因：线上实测（Trae / Codex 走网关）Agent
 * 会偶发丢一次 tool_result，随后越过它继续调工具、继续作答，最后给出完整回答并正常
 * end_turn。按「只要有一个没收口就判失败」的老规则，这类轮次会被整轮标红，卡片也报
 * 「存在未返回结果的工具调用」，而答案其实是好的。
 */
export function unresolvedToolCallsAfterAnswer(entries: TurnOutcomeEntry[]): string[] {
  const folded = foldAssistantText(entries);
  const answerIndex = pickFinalAssistantIndex(folded);
  return unresolvedToolCallIds(answerIndex < 0 ? folded : folded.slice(answerIndex + 1));
}

/** 严格规则下的最终输出：最后一次活动（思考 / 工具调用）或状态失败屏障之后的最后一条 assistant text。 */
function pickStrictAssistantIndex(entries: TurnOutcomeEntry[]): number {
  let lastBarrier = -1;
  let lastAssistantText = -1;
  entries.forEach((entry, index) => {
    if (isTurnActivity(entry) || isTurnStatusFailure(entry)) lastBarrier = index;
    else if (isAssistantText(entry)) lastAssistantText = index;
  });
  return lastAssistantText > lastBarrier ? lastAssistantText : -1;
}

function lastAssistantTextIndex(entries: TurnOutcomeEntry[]): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) if (isAssistantText(entries[index]!)) return index;
  return -1;
}

/** 本轮答案在（折叠后的）序列里的下标：严格规则优先，取不到再退化到末条文本。 */
function pickFinalAssistantIndex(entries: TurnOutcomeEntry[]): number {
  const strict = pickStrictAssistantIndex(entries);
  if (strict >= 0) return strict;
  const lastText = lastAssistantTextIndex(entries);
  if (lastText < 0) return -1;
  const afterLastText = entries.slice(lastText + 1);
  // 退化只在「Agent 已经越过最后一步动作且未发生未恢复流/压缩失败」时才成立：
  // 答案之后若卡着没收口的工具调用，或出现了未恢复的 agent_stream_error / compaction failed，
  // 说明它在后续执行中异常中断——之前那句话多半是「我先看一下文件」或半截正文，不能当最终回答。
  if (unresolvedToolCallIds(afterLastText).length || afterLastText.some(isTurnStatusFailure)) return -1;
  return lastText;
}

/**
 * 挑出本轮的最终输出，取不到返回 undefined。两级规则：
 *
 * 1. 严格：最后一次活动（思考 / 工具调用）之后的最后一条 assistant text。工具调用前的
 *    阶段描述（「我先看一下文件」）不得被提升成答案。
 * 2. 退化：严格规则取不到、但本轮确实有 assistant text、且文本之后没有卡住未返回结果的
 *    工具调用时，取最后一条文本。答案是真实存在的——Agent 只是答完之后又做了收尾动作
 *    （飞书群里答完再 `group send` 一条），末尾没有新文本。此时整轮判「未返回最终输出」
 *    是误报：Web 会把回答标红、卡片会丢掉回答，而用户明明看到了答案。文本之后还卡着工具
 *    的轮次不适用退化：那是 Agent 说到一半去干活没回来，那句话不是回答。
 */
export function pickFinalAssistantEntry<T extends TurnOutcomeEntry>(entries: T[]): T | undefined {
  const folded = foldAssistantText(entries);
  const index = pickFinalAssistantIndex(folded);
  if (index < 0) return undefined;
  // 折叠会把连续 chunk 合成一条新对象，调用方（Web 时间线、飞书卡片）还要用它的 id /
  // timestamp / sequence 定位，所以这里必须把「原始条目」还回去。
  const picked = folded[index] as FoldedEntry;
  return (picked.origin ?? picked) as T;
}

/**
 * Agent 自己吐的告警（技能描述被裁剪之类）与正文共用 assistant text 通道，
 * 开头的 `Warning:` 是它唯一的标记。它不是本轮正文，别并进最终输出、也别当正文展示。
 */
export const agentWarningPrefix = /^warning:\s*/i;

export const isAgentWarningText = (text: string) => agentWarningPrefix.test(text.trim());

/**
 * cursor-agent ACP 会把内部瞬时流错误伪装成独立的 agent_message_chunk
 *（"\n\nError: RetriableError: WritableIterable is closed" / "Error: T: ..."），
 * 再以 stopReason=end_turn 报成功。整段都是这种前缀才算，正文里提到不算。
 */
export const agentStreamErrorPrefix = /^\s*Error:\s*(?:RetriableError|T):/i;
const agentStreamErrorSuffix = /(?:\r?\n){1,2}Error:\s*(?:RetriableError|T):[^\n]*\s*$/i;

export const isAgentStreamErrorText = (text: string) => agentStreamErrorPrefix.test(text);

/**
 * 部分 Agent（如 antigravity / agy acp）在长驻空闲导致 OAuth token 失效时，会把上游 401
 * 包装成普通文本再以 stopReason=end_turn 结束。由各 Agent 按需配置 `authErrorPattern` 匹配。
 */
export const antigravityAuthErrorPattern = '^\\s*(?:⚠\\s*)?UNAUTHENTICATED\\s*\\(code\\s+401\\)';

export function isAgentAuthErrorText(text: string, pattern?: string): boolean {
  if (!pattern) return false;
  try { return new RegExp(pattern, 'i').test(text); }
  catch { return false; }
}

/** 提取正文末尾附带的内部流错误后缀（如 `\n\nError: RetriableError: ...`），未匹配返回 undefined。 */
export function extractAgentStreamErrorSuffix(text: string): string | undefined {
  const match = agentStreamErrorSuffix.exec(text);
  return match ? match[0].trim() || undefined : undefined;
}

/** 已经拼进正文末尾的那一行内部流错误；没有匹配时原样返回。 */
export function stripAgentStreamErrorSuffix(text: string): string {
  // ACP 的换行可能单独占一个 chunk。普通文本必须原样返回；逐块 trimEnd 会把
  // Markdown 表格的行分隔符和标题前空行吞掉，重建时间线时再也拼不回来。
  return agentStreamErrorSuffix.test(text) ? text.replace(agentStreamErrorSuffix, '').trimEnd() : text;
}

/**
 * 把「连续推送的 assistant 文本」折成一条，并丢掉不承载正文的事件。
 *
 * ACP 按 chunk 推送文本：一句「平台 AI 已就绪。」会拆成六条事件
 * （「平台」「 AI」「 已」「就」「绪」「。」）。只取最后一条，拿到的是一个「。」。
 * 分隔只认活动（思考 / 工具调用）与用户消息——状态、raw_terminal、error 这些
 * 事件可能落在同一条回答的两个 chunk 之间，让它们参与分隔等于把回答截断。
 * 合并时新建 data，不改调用方传进来的事件对象（可能正被别的缓存持有）。
 *
 * 工具调用同理按 toolCallId 收成一格，留在首次出现的位置，后续推送只更新这一格的状态
 * （终态不被迟到的旧快照推翻）。后台进程的进度推送会插进回答的两个 chunk 之间，
 * 按「又一次活动」处理会把回答切成两半，严格规则只取得到后半段。
 * 更早轮次带过来的调用（`carriedOver`）整个跳过，不占位置也不参与分隔。
 */
function foldAssistantText(entries: TurnOutcomeEntry[]): FoldedEntry[] {
  const folded: FoldedEntry[] = [];
  const tools = new Map<string, FoldedEntry>();
  for (const entry of entries) {
    if (isToolEntry(entry)) {
      if (isCarriedOverToolCall(entry)) continue;
      const id = toolCallIdOf(entry);
      const status = toolStatusOf(entry);
      const existing = id ? tools.get(id) : undefined;
      if (existing) {
        if (!isTerminalToolStatus(String(existing.data.status)) || isTerminalToolStatus(status)) existing.data = { ...existing.data, status };
        continue;
      }
      const slot: FoldedEntry = { type: entry.type, data: { ...entry.data, status }, origin: entry };
      if (id) tools.set(id, slot);
      folded.push(slot);
      continue;
    }
    if (isTurnActivity(entry) || !isAssistantText(entry)) {
      // 活动、状态失败屏障与新一轮用户消息原样留下当分隔符；轮中不中断引导（`steered: true`）附属于当前运行轮次，
      // 不截断宿主轮次的流式正文合并；其余类型（普通 status / raw_terminal / error …）直接丢掉。
      if (isTurnActivity(entry) || isTurnStatusFailure(entry) || (entry.data?.role === 'user' && entry.data?.steered !== true)) folded.push(entry);
      continue;
    }
    const cleaned = cleanAssistantChunkText(entry);
    if (!cleaned) continue;
    const previous = folded.at(-1);
    if (previous && isAssistantText(previous)) {
      previous.data = { ...previous.data, text: stripAgentStreamErrorSuffix(`${typeof previous.data.text === 'string' ? previous.data.text : ''}${cleaned}`) };
      previous.origin = entry;
    } else if (cleaned.trim()) {
      // 孤立的纯空白片段不能开启一段新的 assistant 正文（避免活动或状态失败后的空白块冒充恢复回答）；
      // 连续正文流内部的换行片段已由上方 previous 分支原样拼接保留。
      folded.push({ type: entry.type, data: { ...entry.data, text: cleaned }, origin: entry });
    }
  }
  return folded;
}

/**
 * 折叠产物：合成后的 data 供取文本用，`origin` 指回最后一片原始条目——调用方拿到的
 * 最终输出条目必须还是它们自己的对象（Web 时间线、飞书卡片要用 id / timestamp / sequence）。
 */
interface FoldedEntry extends TurnOutcomeEntry { origin?: TurnOutcomeEntry }

/**
 * 本轮最终输出的纯文本。给「需要拿到 Agent 回答」的调用方用（借 Agent 跑任务、写描述等），
 * Web 时间线与飞书卡片各自在 compact 阶段做了同样的折叠再取最终条目。
 */
export function pickFinalAssistantText(entries: TurnOutcomeEntry[]): string {
  const folded = foldAssistantText(entries);
  const index = pickFinalAssistantIndex(folded);
  const text = index >= 0 ? folded[index]?.data?.text : undefined;
  return typeof text === 'string' ? text : '';
}

export const ACPX_SYNC_GUARD_MAX_RETRIES = 1;

export type UnmanagedBackgroundToolKind =
  | 'daemon_command'
  | 'background_command'
  | 'builtin_schedule';

export interface UnmanagedBackgroundToolCall {
  id: string;
  name: string;
  kind: UnmanagedBackgroundToolKind;
  command?: string;
  backgroundTaskId?: string;
  /** 是否属于预期常驻服务（dev server / 预览服务 / trycloudflare 等隧道 / watcher 等）。 */
  isPersistentService: boolean;
}

export type DeferredAsyncWaitReason =
  | 'deferred_async_wait'
  | 'long_reply_deferred_wait'
  | 'unmanaged_background_tool';

export interface DeferredAsyncTurnDetection {
  detected: boolean;
  reason?: DeferredAsyncWaitReason;
  matchedText: boolean;
  unmanagedTools: UnmanagedBackgroundToolCall[];
}

export interface DeferredAsyncTurnInput {
  finalText?: string;
  turnEvents?: readonly TurnOutcomeEntry[];
  userPrompt?: string;
}

const DEFERRED_WAIT_SHORT_MAX_CHARS = 600;
const DEFERRED_WAIT_TAIL_MIN_CHARS = 650;
const DEFERRED_WAIT_TAIL_MAX_CHARS = 900;
const DEFERRED_WAIT_TAIL_PARAGRAPHS = 3;

const DEFERRED_WAIT_AGENTDOCK_DISPATCH_RE = /(?:已派活|atask_[a-z0-9-]+|sch_[a-z0-9-]+|(?:已|已经)(?:通过|使用|用)\s*`?agent-dock\s+(?:task\s+start|schedule(?:\s+add)?)`?|(?:已|已经)创建(?:定时任务|周期任务|侧边任务))/i;

const SHELL_TOOL_NAME_RE = /^(?:run_command|bash|shell|powershell|terminal|exec_command|run_terminal_cmd|execute_command)$/i;
const TASK_MANAGE_TOOL_NAME_RE = /^(?:manage_task|monitor|task_output|taskoutput|command_status|bash_output|bashoutput)$/i;
const TASK_STOP_TOOL_NAME_RE = /^(?:taskstop|stop_task|kill_shell|killshell)$/i;
const BUILTIN_SCHEDULE_TOOL_NAME_RE = /^(?:schedule|croncreate|cron_create|schedulewakeup|schedule_wakeup|set_timer)$/i;

const ANTIGRAVITY_BG_TASK_OUTPUT_RE = /(?:Tool is running as a background task with task id:|Command is still running in the background)/i;
const BG_TASK_ID_RE = /\btask\s+id\s*:\s*([^\s"'`,;)}\]]+)/i;
const BG_SHELL_ID_RE = /\b(?:shell|background(?:\s+task)?)\s+id\s*:\s*([^\s"'`,;)}\]]+)/i;
const COMMAND_EXITED_OUTPUT_RE = /\b(?:command\s+exited\s+with\s+code\s+-?\d+|finished\s+with\s+result|process\s+exited|exited\s+with\s+(?:exit\s+)?code\s+-?\d+|status\s*:\s*(?:completed|exited|failed|done|finished|stopped|killed)|not\s+running|no\s+longer\s+running)\b/i;

const PERSISTENT_SERVICE_CMD_PATTERNS: RegExp[] = [
  /\b(?:cloudflared\s+tunnel|trycloudflare|ngrok|localtunnel|frpc|chisel)\b/i,
  /(?:^|\s)lt\s+--port\b/i,
  /\bssh\b[^;&|\n]*\s-[a-zA-Z]*[NLRD]/,
  /\b(?:pnpm|npm|yarn|bun)\s+(?:--filter\s+\S+\s+)?(?:run\s+)?(?:dev|serve|preview|start:dev|storybook)\b/i,
  /\b(?:vite|next\s+dev|nuxt\s+dev|astro\s+dev|remix\s+dev|svelte-kit\s+dev|webpack(?:-dev-server|\s+serve)|parcel\s+serve|storybook(?:\s+dev)?|http-server|live-server|browser-sync|wrangler\s+dev)\b/i,
  /\b(?:npx|pnpx|bunx)\s+(?:serve|http-server|vite|storybook|localtunnel|cloudflared|ngrok)\b/i,
  /\bpython3?\s+-m\s+http\.server\b/i,
  /\b(?:uvicorn|gunicorn|flask\s+run|rails\s+s(?:erver)?|manage\.py\s+runserver|php\s+-S|caddy\s+run|nginx)\b/i,
  /(?:\bagent-dock\b|dist\/cli\.js)[^\n;&|]*\bdev\s+up\b/i,
  /\b(?:dev[-_]?server|web[-_]?server|preview[-_]?server|mock[-_]?server)\b/i,
  /\b(?:server|serve|dev|preview|listen|http|app|web|proxy|tunnel|daemon|cli\.js)\b[^\n;&|]*--port(?:=|\s+)\d+/i,
  /--port(?:=|\s+)\d+[^\n;&|]*\b(?:server|serve|dev|preview|listen|http|app|web|proxy|tunnel|daemon)\b/i
];

const PERSISTENT_SERVICE_USER_REQUEST_PATTERNS: RegExp[] = [
  /(?:起|启|启动|开|打开|挂|跑|运行|拉起|搭)(?:一个|个|条|下|一下)?[^\n。！？!?]{0,18}(?:dev\s*server|开发服(?:务器)?|预览服(?:务)?|本地服(?:务)?|web\s*服务|http\s*服务|tcf|trycloudflare|cloudflared|ngrok|隧道|tunnel|代理|proxy|storybook|vite|mock\s*server|沙箱服务|dev\s+up|常驻服务)/i,
  /\b(?:start|launch|run|spin\s+up|boot|open|keep\s+running)\b[^\n.!?]{0,30}\b(?:dev\s*server|preview\s*server|local\s*server|web\s*server|http\s*server|tunnel|trycloudflare|cloudflared|ngrok|storybook|vite|proxy|watcher|daemon\s+service)\b/i
];

const PERSISTENT_SERVICE_PROSE_RE = /(?:dev\s*server|开发服务器|开发服务|预览服务|本地预览|本地服务|web\s*服务|http\s*服务|trycloudflare|cloudflared|ngrok|快速隧道|隧道|tunnel|storybook|localhost:\d+|127\.0\.0\.1:\d+|\.trycloudflare\.com|监听\s*\d+\s*端口)/i;

const NEGATED_PROMISE_RE = /(?:(?:不|没|未|无法|不能|并不会|不再|绝不|决不)\s*(?:会)?\s*(?:自动|主动|异步|立刻|马上)?\s*(?:通知|唤醒|推|推送|汇报|回调|同步|进入|等待|等)|(?:will\s+not|won['’]?t|does\s+not|doesn['’]?t|can\s*not|can['’]?t|never)\s+(?:automatically\s+)?(?:notify|wake|push|report|resume|wait|sync))/i;
const PROHIBITION_OR_META_RE = /(?:严禁|禁止|切勿|请勿|不要承诺|勿承诺|漏拦|误判|误报|误触发|假收尾|测试用例|单元测试|拦截逻辑|守卫逻辑|Issue\s*#\d+|do\s+not\s+promise|never\s+promise|false\s+positive)/i;
const USER_WAIT_RE = /(?:等你|等待你|等待用户|等用户|待你|待用户|等你确认|等待确认|等待回复|等你回复|waiting\s+for\s+(?:you|your|the\s+user)|wait\s+for\s+(?:you|your|the\s+user))/i;

/**
 * Tier 1：高置信度「系统/后台会自动通知我或唤醒汇报」承诺。
 * 语义极窄（明确第一人称自动通知/唤醒承诺），对长回复（>600 字）全文有效prose同样生效。
 */
const AUTO_NOTIFY_PROMISE_PATTERNS: RegExp[] = [
  /(?:任务|进程|命令|脚本|构建|测试|训练|作业|评测|后台|daemon|job|task)[^\n。！？!?]{0,28}(?:退出|报错|失败|出错|完成|结束|跑完|终止)[^\n。！？!?]{0,16}(?:时|后|之后)[^\n。！？!?]{0,14}(?:系统|宿主|平台|底层)?会(?:自动|主动|立刻|马上|异步)?(?:通知我|唤醒我|推给我|提醒我|回调我|发消息给我)/i,
  /(?:系统|宿主|后台|antigravity)[^\n。！？!?]{0,12}会(?:自动|主动|异步)?(?:通知我|唤醒我|回调我)/i,
  /(?:后台|daemon|异步|任务|进程|命令|构建|测试|训练|脚本)[^\n。！？!?]{0,24}(?:退出|报错|失败|完成|结束|跑完)[^\n。！？!?]{0,16}(?:时|后|之后)[^\n。！？!?]{0,12}(?:会自动唤醒|会自动通知|我会收到通知|会主动通知你|我会立刻汇报|我会再向你汇报|我再向你汇报|我会第一时间汇报|我会通知你|我再同步给你)/i,
  /\b(?:the\s+)?(?:system|runtime|host|antigravity|background\s+task)\s+will\s+(?:automatically\s+)?(?:notify|wake|alert|ping)\s+me\b/i,
  /\b(?:i['’]?ll|i\s+will)\s+(?:be\s+)?(?:automatically\s+)?(?:notified|woken\s+up)\b[^\n.!?]{0,40}\b(?:when|once|if|as\s+soon\s+as)\b[^\n.!?]{0,35}\b(?:finish|finishes|complete|completes|exit|exits|fail|fails|error|errors|done)\b/i,
  /\b(?:i['’]?ll|i\s+will)\s+(?:wake\s+up|resume|report\s+back|follow\s+up|update\s+you|let\s+you\s+know|notify\s+you)\b[^\n.!?]{0,35}\b(?:when|once|as\s+soon\s+as)\b[^\n.!?]{0,35}\b(?:finish|finishes|complete|completes|exit|exits|fail|fails|error|errors|done|ready)\b/i
];

/** Tier 2：短/中回复与长回复尾部窗口适用的挂起等待句式。 */
const DEFERRED_WAIT_PATTERNS: RegExp[] = [
  /(?:正在|仍在|已在|目前在|后台正在|当前正在|已挂到|已转入|已切到|已放到)[^\n。！？!?]{0,35}(?:后台|运行|执行|构建|编译|测试|跑|等待|进行中|发布|触发|daemon)[^\n。！？!?]{0,45}(?:完成后|结束后|跑完后|退出后|报错时|一完成|稍后|随后|会自动|我会立刻|我会再|我再|再继续|再汇报|再通知|再进入|再验收|再同步|第一时间汇报)/i,
  /(?:等|等待)[^\n。！？!?]{0,25}(?:完成|结束|跑完|返回|结果|构建|测试|发布|流水线|通知|退出)[^\n。！？!?]{0,25}(?:后|之后|再|我会|立刻|自动|继续|汇报|推进|唤醒|同步给你|告诉你)/,
  /\b(?:running|executing|building|testing|waiting)\b[^\n.!?]{0,45}\bfor\s+(?:it|the\s+(?:build|test|tests|task|job|command|script|ci|workflow|run|pipeline|completion))\s+to\s+(?:finish|complete|exit)\b/i,
  /\b(?:i['’]?ll|will)\s+(?:wake\s+up|resume|continue|report|follow\s+up|let\s+you\s+know|proceed)\b[^\n.!?]{0,35}\b(?:when|once|as\s+soon\s+as)\b[^\n.!?]{0,30}\b(?:finish|finishes|complete|completes|exit|exits|fail|fails|done|ready)\b/i
];

const ENGLISH_RUNNING_IN_BG_RE = /\b(?:running|executing|building|testing|waiting)\b[^\n.!?]{0,35}\bin\s+the\s+background\b/i;
const ENGLISH_BATCH_WORK_RE = /\b(?:build|builds|test|tests|script|job|task|training|eval|evaluation|migration|deploy|deployment|ci|workflow|pipeline|command|compilation|benchmark)\b/i;

const STILL_RUNNING_IN_BG_PATTERNS: RegExp[] = [
  /(?:已在后台|已挂到后台|正在后台|后台运行中|后台执行中|后台持续运行|daemon\s*(?:后台)?模式|以\s*daemon\s*模式启动|已转入后台|已作为后台任务|后台任务已启动|保持(?:在)?后台(?:继续)?运行|继续在后台运行)/i,
  /(?:已启动|已开始跑|已开始运行|已开始执行|开始运行中|持续运行中)[^\n。！？!?]{0,40}(?:pid|日志|log|task-\d+|预计|耗时|迭代|轮次|后台|daemon)/i,
  /\b(?:running|started|launched|continuing)\s+(?:in\s+the\s+background|as\s+a\s+(?:daemon|background\s+task))\b/i,
  /\bbackground\s+task\s+(?:id|started|running)\b/i
];

const SYNC_COMPLETED_PATTERNS: RegExp[] = [
  /(?:已全部完成|全部(?:已完成|完成|通过|跑完|执行完毕|验证通过)|已同步完成|已完成全部|所有(?:测试|用例|构建|检查|任务|迭代)[^\n。！？!?]{0,12}(?:全部)?(?:通过|完成)|构建(?:已)?(?:成功|完成)|单测(?:与构建)?全部通过)/,
  /\b(?:all\s+\d*\s*(?:tests?|checks?|tasks?|steps?)\s+(?:have\s+)?passed|completed\s+successfully|finished\s+with\s+exit\s+code\s+0|synchronously\s+completed)\b/i
];

const CITATION_PREFIX_RE = /(?:写了|说了|说|提到|包含|引用|原话|文案|句式|例如|比如|示例|用例|承诺|提示|严禁|禁止|不要|避免|拦截|检测|匹配|命中|修复|针对|对|如|quote|quoted|example|prompt|pattern|phrase|saying|said|writes|wrote|promising|forbid|avoid|detect|match)[^\n。！？!?]{0,12}$/i;
const CITATION_SUFFIX_RE = /^[^\n。！？!?]{0,12}(?:的(?:问题|场景|句式|文案|原话|漏拦|误判|拦截|检测|情况)|这类|这一句|字样|提示)/;
const QUOTED_SPAN_RE = /「[^」\n]{4,160}」|『[^』\n]{4,160}』|“[^”\n]{4,160}”|"[^"\n]{4,160}"/g;

function normalizeToolNameKey(name: unknown): string {
  if (typeof name !== 'string') return '';
  return name
    .trim()
    .replace(/^(?:run|call|use|invoke|execute)\s+/i, '')
    .trim()
    .toLowerCase();
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readStringField(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function readBooleanField(record: Record<string, unknown> | undefined, keys: readonly string[]): boolean {
  if (!record) return false;
  for (const key of keys) {
    if (record[key] === true) return true;
  }
  return false;
}

function stringifyToolOutput(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object') {
    try { return JSON.stringify(output); }
    catch { return ''; }
  }
  return '';
}

function extractCommandFromInput(input: unknown): string | undefined {
  if (typeof input === 'string' && input.trim()) return input.trim();
  const rec = recordOf(input);
  if (!rec) return undefined;
  return readStringField(rec, ['CommandLine', 'command', 'cmd', 'commandLine']);
}

function extractBackgroundTaskIdFromOutput(output: string): string | undefined {
  const taskMatch = BG_TASK_ID_RE.exec(output);
  if (taskMatch?.[1]) return taskMatch[1].trim();
  const shellMatch = BG_SHELL_ID_RE.exec(output);
  if (shellMatch?.[1]) return shellMatch[1].trim();
  return undefined;
}

function taskIdMatches(launchedId: string, candidateId: string): boolean {
  const a = launchedId.trim();
  const b = candidateId.trim();
  if (!a || !b) return false;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** 判定命令是否属于预期后台常驻服务（dev server / 预览服务 / trycloudflare 等隧道 / watcher）。 */
export function isPersistentServiceCommand(command: string | undefined): boolean {
  const trimmed = command?.trim();
  if (!trimmed) return false;
  return PERSISTENT_SERVICE_CMD_PATTERNS.some(pattern => pattern.test(trimmed));
}

/** 判定用户本轮输入是否明确要求启动常驻服务（dev server / 隧道 / 预览服务等）。 */
export function isPersistentServiceUserRequest(userPrompt: string | undefined): boolean {
  if (!userPrompt?.trim()) return false;
  const marker = '==== 当前消息 ====';
  const idx = userPrompt.lastIndexOf(marker);
  const effective = idx >= 0 ? userPrompt.slice(idx + marker.length) : userPrompt;
  const prose = stripNonProseForDeferredCheck(effective);
  if (!prose) return false;
  for (const sentence of splitIntoSentences(prose)) {
    if (/(?:不要|别|勿|切勿|严禁|禁止|停掉|停止|关闭|杀掉|误杀|防误杀|do\s+not|don['’]?t|stop|kill)/i.test(sentence)) {
      continue;
    }
    if (PERSISTENT_SERVICE_USER_REQUEST_PATTERNS.some(pattern => pattern.test(sentence))) {
      return true;
    }
  }
  return false;
}

/**
 * 扫描本轮事件中触发的非托管宿主后台原语（尚未在本轮结束前终止或确认退出）：
 * - Antigravity `run_command(IsDaemon=true)` / `isDaemon: true`
 * - Shell `run_in_background: true` / `runInBackground: true`
 * - Antigravity `run_command` 超时转入后台（输出含 `Tool is running as a background task with task id: ...`）
 * - 宿主内置 `schedule` / `CronCreate` / `ScheduleWakeup` / `set_timer`
 *
 * 自动忽略更早轮次的 `carriedOver` 调用、本身启动失败的调用，以及已在同轮被 `manage_task(kill)` /
 * `taskstop` 终止或通过 `manage_task(status)` 确认已退出的后台任务。
 */
export function detectUnmanagedBackgroundToolCalls(entries: readonly TurnOutcomeEntry[]): UnmanagedBackgroundToolCall[] {
  interface AggregatedTool {
    id: string;
    firstIndex: number;
    name: string;
    input?: unknown;
    output?: unknown;
    status: string;
  }

  const ordered: AggregatedTool[] = [];
  const byId = new Map<string, AggregatedTool>();

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (!isToolEntry(entry) || isCarriedOverToolCall(entry)) continue;
    const id = toolCallIdOf(entry) || `anon_${index}`;
    const status = toolStatusOf(entry);
    const data = recordOf(entry.data);
    const existing = byId.get(id);
    if (existing) {
      if (typeof data?.name === 'string' && data.name.trim() && !/^(?:tool|tool call)$/i.test(data.name.trim())) {
        existing.name = data.name.trim();
      }
      if (data?.input !== undefined) existing.input = data.input;
      if (data?.output !== undefined) existing.output = data.output;
      if (!isTerminalToolStatus(existing.status) || isTerminalToolStatus(status)) {
        existing.status = status;
      }
      continue;
    }
    const created: AggregatedTool = {
      id,
      firstIndex: index,
      name: typeof data?.name === 'string' && data.name.trim() ? data.name.trim() : 'tool',
      input: data?.input,
      output: data?.output,
      status
    };
    byId.set(id, created);
    ordered.push(created);
  }

  interface ResolutionEvent {
    index: number;
    targetId?: string;
  }

  const resolutions: ResolutionEvent[] = [];
  for (const call of ordered) {
    if (call.status === 'failed') continue;
    const key = normalizeToolNameKey(call.name);
    const inputRec = recordOf(call.input);
    const targetId = readStringField(inputRec, ['TaskId', 'taskId', 'task_id', 'ShellId', 'shellId', 'shell_id', 'id']);
    if (TASK_STOP_TOOL_NAME_RE.test(key)) {
      resolutions.push({ index: call.firstIndex, ...(targetId ? { targetId } : {}) });
      continue;
    }
    if (TASK_MANAGE_TOOL_NAME_RE.test(key)) {
      const action = readStringField(inputRec, ['Action', 'action'])?.toLowerCase();
      if (action === 'kill' || action === 'stop' || action === 'cancel') {
        resolutions.push({ index: call.firstIndex, ...(targetId ? { targetId } : {}) });
        continue;
      }
      const outputText = stringifyToolOutput(call.output);
      if (outputText && COMMAND_EXITED_OUTPUT_RE.test(outputText)) {
        resolutions.push({ index: call.firstIndex, ...(targetId ? { targetId } : {}) });
      }
    }
  }

  const detected: UnmanagedBackgroundToolCall[] = [];
  for (const call of ordered) {
    if (call.status === 'failed') continue;
    const key = normalizeToolNameKey(call.name);
    const inputRec = recordOf(call.input);
    const outputText = stringifyToolOutput(call.output);
    const command = extractCommandFromInput(call.input);

    let kind: UnmanagedBackgroundToolKind | undefined;
    if (readBooleanField(inputRec, ['IsDaemon', 'isDaemon', 'is_daemon'])) {
      if (outputText && COMMAND_EXITED_OUTPUT_RE.test(outputText) && !ANTIGRAVITY_BG_TASK_OUTPUT_RE.test(outputText)) {
        continue;
      }
      kind = 'daemon_command';
    } else if (
      readBooleanField(inputRec, ['run_in_background', 'runInBackground'])
      || (SHELL_TOOL_NAME_RE.test(key) && readBooleanField(inputRec, ['background']))
    ) {
      if (outputText && COMMAND_EXITED_OUTPUT_RE.test(outputText) && !ANTIGRAVITY_BG_TASK_OUTPUT_RE.test(outputText)) {
        continue;
      }
      kind = 'background_command';
    } else if (outputText && ANTIGRAVITY_BG_TASK_OUTPUT_RE.test(outputText)) {
      kind = 'background_command';
    } else if (
      BUILTIN_SCHEDULE_TOOL_NAME_RE.test(key)
      && (key !== 'schedule' || Boolean(
        readStringField(inputRec, ['CronExpression', 'cronExpression', 'cron', 'Prompt', 'prompt'])
        || typeof inputRec?.DurationSeconds === 'number'
        || typeof inputRec?.durationSeconds === 'number'
      ))
    ) {
      kind = 'builtin_schedule';
    }

    if (!kind) continue;

    const backgroundTaskId = outputText ? extractBackgroundTaskIdFromOutput(outputText) : undefined;
    const resolvedLater = resolutions.some(res => {
      if (res.index <= call.firstIndex) return false;
      if (backgroundTaskId && res.targetId) return taskIdMatches(backgroundTaskId, res.targetId);
      if (!backgroundTaskId) return true;
      return !res.targetId;
    });
    if (resolvedLater) continue;

    detected.push({
      id: call.id,
      name: call.name,
      kind,
      ...(command ? { command } : {}),
      ...(backgroundTaskId ? { backgroundTaskId } : {}),
      isPersistentService: kind !== 'builtin_schedule' && isPersistentServiceCommand(command)
    });
  }

  return detected;
}

/** 剥离围栏代码块、Markdown 引用行与行内代码，并移除明显处于元讨论/引用语境中的引号片段。 */
function stripNonProseForDeferredCheck(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const proseLines: string[] = [];
  let activeFence: { char: '`' | '~'; length: number } | null = null;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (activeFence) {
      const closeMatch = trimmed.match(/^(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.length) {
        activeFence = null;
      }
      continue;
    }
    const openMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (openMatch) {
      activeFence = { char: openMatch[1]![0] as '`' | '~', length: openMatch[1]!.length };
      continue;
    }
    // 跳过 Markdown 引用与终端框线引用
    if (/^\s*(?:>|│)/.test(line)) continue;
    proseLines.push(line);
  }

  let prose = proseLines
    .join('\n')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/\*\*|__/g, '');

  // 移除明显属于引用/示例/禁止条款语境中的引号内容，避免技术文档与 Issue 复盘误触发
  prose = prose.replace(QUOTED_SPAN_RE, (match, offset: number, full: string) => {
    const before = full.slice(Math.max(0, offset - 28), offset);
    const after = full.slice(offset + match.length, Math.min(full.length, offset + match.length + 24));
    if (CITATION_PREFIX_RE.test(before) || CITATION_SUFFIX_RE.test(after)) {
      return ' ';
    }
    return match;
  });

  return prose.trim();
}

function splitIntoSentences(prose: string): string[] {
  return prose
    .split(/(?:\n+|[。！？!?；;]+|(?<=\S)\.\s+)/)
    .map(part => part.trim())
    .filter(Boolean);
}

function extractTailWindow(prose: string): string {
  const paragraphs = prose
    .split(/\n{2,}/)
    .map(part => part.trim())
    .filter(Boolean);
  const tailParagraphs = paragraphs.slice(-DEFERRED_WAIT_TAIL_PARAGRAPHS).join('\n\n');
  if (tailParagraphs.length >= DEFERRED_WAIT_TAIL_MIN_CHARS) {
    return tailParagraphs.length <= DEFERRED_WAIT_TAIL_MAX_CHARS
      ? tailParagraphs
      : tailParagraphs.slice(-DEFERRED_WAIT_TAIL_MAX_CHARS);
  }
  return prose.slice(-DEFERRED_WAIT_TAIL_MIN_CHARS);
}

function isNegatedOrMetaSentence(sentence: string): boolean {
  return NEGATED_PROMISE_RE.test(sentence) || PROHIBITION_OR_META_RE.test(sentence);
}

function matchesAutoNotifySentence(sentence: string): boolean {
  if (isNegatedOrMetaSentence(sentence)) return false;
  if (DEFERRED_WAIT_AGENTDOCK_DISPATCH_RE.test(sentence)) return false;
  return AUTO_NOTIFY_PROMISE_PATTERNS.some(pattern => pattern.test(sentence));
}

function matchesDeferredWaitSentence(sentence: string, isLongTail: boolean): boolean {
  if (isNegatedOrMetaSentence(sentence)) return false;
  if (DEFERRED_WAIT_AGENTDOCK_DISPATCH_RE.test(sentence)) return false;
  if (USER_WAIT_RE.test(sentence)) return false;
  if (AUTO_NOTIFY_PROMISE_PATTERNS.some(pattern => pattern.test(sentence))) return true;
  if (DEFERRED_WAIT_PATTERNS.some(pattern => pattern.test(sentence))) return true;
  if (ENGLISH_RUNNING_IN_BG_RE.test(sentence)) {
    if (PERSISTENT_SERVICE_PROSE_RE.test(sentence)) return false;
    return !isLongTail || ENGLISH_BATCH_WORK_RE.test(sentence);
  }
  return false;
}

interface DeferredTextAnalysis {
  matched: boolean;
  isLongReply: boolean;
  isExplicitAutoNotifyPromise: boolean;
  indicatesStillRunningInBackground: boolean;
  indicatesSyncCompleted: boolean;
  indicatesPersistentService: boolean;
  hasAgentDockDispatch: boolean;
}

function analyzeDeferredAsyncWaitText(text: string | undefined): DeferredTextAnalysis {
  const empty: DeferredTextAnalysis = {
    matched: false,
    isLongReply: false,
    isExplicitAutoNotifyPromise: false,
    indicatesStillRunningInBackground: false,
    indicatesSyncCompleted: false,
    indicatesPersistentService: false,
    hasAgentDockDispatch: false
  };
  const trimmed = text?.trim();
  if (!trimmed) return empty;

  const prose = stripNonProseForDeferredCheck(trimmed);
  if (!prose) return empty;

  const isLongReply = trimmed.length > DEFERRED_WAIT_SHORT_MAX_CHARS;
  const hasAgentDockDispatch = DEFERRED_WAIT_AGENTDOCK_DISPATCH_RE.test(trimmed);
  const allSentences = splitIntoSentences(prose);
  const tailProse = isLongReply ? extractTailWindow(prose) : prose;
  const tailSentences = isLongReply ? splitIntoSentences(tailProse) : allSentences;

  const isExplicitAutoNotifyPromise = allSentences.some(matchesAutoNotifySentence);
  const matchedTailDeferred = tailSentences.some(sentence => matchesDeferredWaitSentence(sentence, isLongReply));
  const indicatesPersistentService = tailSentences.some(sentence => PERSISTENT_SERVICE_PROSE_RE.test(sentence));
  const indicatesStillRunningInBackground = allSentences.some(sentence =>
    !isNegatedOrMetaSentence(sentence)
    && !DEFERRED_WAIT_AGENTDOCK_DISPATCH_RE.test(sentence)
    && STILL_RUNNING_IN_BG_PATTERNS.some(pattern => pattern.test(sentence))
  );
  const indicatesSyncCompleted = !isExplicitAutoNotifyPromise
    && !matchedTailDeferred
    && !indicatesStillRunningInBackground
    && tailSentences.some(sentence => !isNegatedOrMetaSentence(sentence) && SYNC_COMPLETED_PATTERNS.some(pattern => pattern.test(sentence)));

  // 若整段正文已明确是 AgentDock 自身托管派活（已派活 / atask_ / sch_ / 已通过 agent-dock task start 或 schedule），
  // 纯文本模式下不按非托管后台误判（若本轮实际调用了 IsDaemon=true 等工具，会由 detectDeferredAsyncTurn 工具通道捕获）。
  const matched = !hasAgentDockDispatch
    && (isExplicitAutoNotifyPromise || matchedTailDeferred)
    && !(indicatesPersistentService && !isExplicitAutoNotifyPromise && !matchedTailDeferred);

  return {
    matched,
    isLongReply,
    isExplicitAutoNotifyPromise,
    indicatesStillRunningInBackground,
    indicatesSyncCompleted,
    indicatesPersistentService,
    hasAgentDockDispatch
  };
}

/**
 * 判定一轮最终输出是否属于「假收尾 / 挂起等待后台通知」：
 * 部分 ACP Agent（如 Antigravity / Claude Code）的内置提示词会教模型把长命令转后台后直接结束本轮、
 * 等待系统异步回调；但 ACPX 按轮次收口，end_turn 后不会把后台任务/subAgent/定时器的异步通知同步到
 * AgentDock 会话或推飞书，导致用户一直干等。
 *
 * 同时覆盖：
 * - 短/中等长度回复（<= 600 字符）中的挂起等待与自动通知承诺；
 * - 长回复（> 600 字符）中剥离代码块/引用/元讨论后的尾部结论句，以及全文明确的第一人称自动通知承诺
 *   （如「任务退出或报错时系统会自动通知我」）；
 * - 排除 AgentDock 自身派活（已派活 / atask_ / agent-dock schedule）、常驻服务（dev server / 隧道）、
 *   否定式坦诚提醒（「不会自动通知我」）及等待用户确认的场景。
 */
export function isDeferredAsyncWaitText(text: string | undefined): boolean {
  return analyzeDeferredAsyncWaitText(text).matched;
}

/**
 * 综合判定一轮是否属于「把任务挂到非托管内置后台并提前结束本轮」：
 * 1. 工具调用信号：检测本轮未收口的 `run_command(IsDaemon=true)`、`run_in_background=true`、
 *    超时转后台命令及内置 `schedule`/`CronCreate`，自动放行预期常驻服务（dev server / 隧道）
 *    以及已在同轮终止/确认退出/同步完成验收的场景；
 * 2. 文本语义信号：覆盖短回复与长回复（>600 字）尾部承诺及显式自动通知承诺。
 */
export function detectDeferredAsyncTurn(input: DeferredAsyncTurnInput): DeferredAsyncTurnDetection {
  const unmanagedTools = detectUnmanagedBackgroundToolCalls(input.turnEvents ?? []);
  const nonServiceTools = unmanagedTools.filter(tool => !tool.isPersistentService);
  const textAnalysis = analyzeDeferredAsyncWaitText(input.finalText);
  const userRequestedService = isPersistentServiceUserRequest(input.userPrompt);
  const hasBuiltinSchedule = nonServiceTools.some(tool => tool.kind === 'builtin_schedule');

  // 预期常驻服务放行：
  // 1) 所有后台命令均识别为 dev server / 隧道等常驻服务且回复未承诺「任务退出会自动通知我」；
  // 2) 或用户明确要求起常驻服务/隧道，且未调用内置 schedule、也未承诺「退出/完成后会自动通知我」。
  const isExpectedPersistentService =
    (unmanagedTools.length > 0 && nonServiceTools.length === 0 && !textAnalysis.isExplicitAutoNotifyPromise)
    || (userRequestedService && !hasBuiltinSchedule && !textAnalysis.isExplicitAutoNotifyPromise && !textAnalysis.matched);

  if (nonServiceTools.length > 0 && !isExpectedPersistentService) {
    const shouldFlagTool =
      hasBuiltinSchedule
      || textAnalysis.matched
      || textAnalysis.isExplicitAutoNotifyPromise
      || textAnalysis.indicatesStillRunningInBackground
      || (!textAnalysis.indicatesSyncCompleted && !textAnalysis.indicatesPersistentService);
    if (shouldFlagTool) {
      return {
        detected: true,
        reason: 'unmanaged_background_tool',
        matchedText: textAnalysis.matched,
        unmanagedTools: nonServiceTools
      };
    }
  }

  if (textAnalysis.matched && !isExpectedPersistentService) {
    return {
      detected: true,
      reason: textAnalysis.isLongReply ? 'long_reply_deferred_wait' : 'deferred_async_wait',
      matchedText: true,
      unmanagedTools: nonServiceTools
    };
  }

  return {
    detected: false,
    matchedText: false,
    unmanagedTools: nonServiceTools
  };
}

export const ACPX_DEFERRED_WAIT_CORRECTION_PROMPT =
  '[AgentDock 强约束] ACPX 按轮次收口，本轮结束后任何宿主内置后台任务（如 Antigravity `run_command(IsDaemon=true)` / 超时转后台、Claude `run_in_background`）、内置 `schedule`/定时器或内置 subAgent 的退出/失败/完成事件都不会同步到 AgentDock 会话或推送飞书——你刚才结束本轮会让用户一直干等。请立刻检查未完成的后台任务状态，并在本轮工具调用内同步等到最终结果再给出完整答复；如确需长时间无人值守运行，请先终止非托管后台任务并改用 `agent-dock task start` 或 `agent-dock schedule`，严禁再次提前结束本轮并承诺「退出/报错/完成后系统会自动通知我」。';

function truncateInlineCommand(command: string, maxChars = 72): string {
  const singleLine = command.replace(/\s+/g, ' ').trim();
  return singleLine.length <= maxChars ? singleLine : `${singleLine.slice(0, maxChars - 1)}…`;
}

export function buildAcpxDeferredWaitCorrectionPrompt(
  detection?: Pick<DeferredAsyncTurnDetection, 'unmanagedTools' | 'reason'>
): string {
  const activeTools = (detection?.unmanagedTools ?? []).filter(tool => !tool.isPersistentService);
  if (activeTools.length === 0) return ACPX_DEFERRED_WAIT_CORRECTION_PROMPT;
  const summary = activeTools
    .slice(0, 3)
    .map(tool => {
      if (tool.kind === 'builtin_schedule') return `内置定时工具 \`${tool.name}\``;
      const prefix = tool.kind === 'daemon_command' ? '`run_command(IsDaemon=true)`' : '内置后台命令';
      return tool.command ? `${prefix}（\`${truncateInlineCommand(tool.command)}\`）` : prefix;
    })
    .join('、');
  return `${ACPX_DEFERRED_WAIT_CORRECTION_PROMPT}\n\n[本轮检测到的未收口内置后台调用] ${summary}。`;
}

export function formatUnmanagedBackgroundNotice(
  detection: Pick<DeferredAsyncTurnDetection, 'unmanagedTools' | 'reason'>
): string {
  const labels = detection.unmanagedTools
    .filter(tool => !tool.isPersistentService)
    .slice(0, 2)
    .map(tool => {
      if (tool.kind === 'builtin_schedule') return `内置定时任务（\`${tool.name}\`）`;
      if (tool.kind === 'daemon_command') {
        return tool.command
          ? `后台进程（\`IsDaemon=true\`：\`${truncateInlineCommand(tool.command)}\`）`
          : '后台进程（`IsDaemon=true`）';
      }
      return tool.command
        ? `内置后台命令（\`${truncateInlineCommand(tool.command)}\`）`
        : '内置后台命令';
    });
  const detail = labels.length > 0
    ? `检测到未由 AgentDock 托管的${labels.join('、')}`
    : '检测到本轮可能依赖宿主内置后台异步通知';
  return `> **⚠ AgentDock 后台任务提醒**：${detail}。ACPX 按轮次收口，本轮结束后该后台任务的退出、报错或完成事件**不会**自动同步到当前会话，也**不会**推送飞书通知。如需长时间无人值守并自动回报，请改用 \`agent-dock task start\` 或 \`agent-dock schedule\`，或稍后主动查询日志/进度。`;
}

/** 从本轮事件中提取由 runtime 落盘的非托管后台风险提示文本（若存在）。 */
export function extractUnmanagedBackgroundNotice(entries: readonly TurnOutcomeEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== 'status') continue;
    const data = recordOf(entry.data);
    if (data?.state === 'acpx_sync_guard' && data?.phase === 'unmanaged_background_notice') {
      const msg = readStringField(data, ['message']);
      if (msg) return msg;
    }
  }
  return undefined;
}
