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

const DEFERRED_WAIT_MAX_CHARS = 600;
const DEFERRED_WAIT_DISPATCH_RE = /(?:已派活|atask_[a-z0-9-]+)/i;
const DEFERRED_WAIT_PATTERNS: RegExp[] = [
  /(?:正在|仍在|已在|目前在|后台正在|当前正在).{0,35}(?:后台|运行|执行|构建|编译|测试|跑|等待|进行中|发布|触发).{0,45}(?:完成后|结束后|跑完后|一完成|稍后|随后|会自动|我会立刻|我会再|再继续|再汇报|再通知|再进入|再验收)/,
  /(?:等|等待).{0,25}(?:完成|结束|跑完|返回|结果|构建|测试|发布|流水线|通知).{0,25}(?:后|之后|再|我会|立刻|自动|继续|汇报|推进|唤醒)/,
  /\b(?:running|executing|building|testing|waiting)\b.{0,45}\b(?:in the background|for (?:it|the build|the test|the tests|the task|the command|ci|workflow|run|completion) to (?:finish|complete))\b/i,
  /\b(?:i['’]?ll|will)\s+(?:wake up|resume|continue|report|follow up|let you know|proceed)\b.{0,35}\b(?:when|once|as soon as)\b.{0,30}\b(?:finish|finishes|complete|completes|done|ready)\b/i
];

/**
 * 判定一轮最终输出是否属于「假收尾 / 挂起等待后台通知」：
 * 部分 ACP Agent（如 Antigravity / Claude Code）的内置提示词会教模型把长命令转后台后直接结束本轮、
 * 等待系统异步回调；但 ACPX 按轮次收口，end_turn 后不会收到后台任务/subAgent/定时器的异步唤醒，
 * 导致用户一直干等。
 *
 * 仅对短/中等长度（<= 600 字符）且命中明确「正在等后台完成后再汇报/继续」的回复生效，
 * 并排除主会话派活（已派活 / atask_），避免误伤正常长报告。
 */
export function isDeferredAsyncWaitText(text: string | undefined): boolean {
  const trimmed = text?.trim();
  if (!trimmed || trimmed.length > DEFERRED_WAIT_MAX_CHARS) return false;
  if (DEFERRED_WAIT_DISPATCH_RE.test(trimmed)) return false;
  return DEFERRED_WAIT_PATTERNS.some(pattern => pattern.test(trimmed));
}

export const ACPX_DEFERRED_WAIT_CORRECTION_PROMPT =
  '[AgentDock 强约束] ACPX 按轮次收口，本轮结束后不会把内置后台任务（background task）、内置 subAgent 或定时器的完成事件异步推回唤醒你——你刚才结束本轮会让用户一直干等。请立刻检查未完成的后台任务状态，并在本轮工具调用内同步等到最终结果再给出完整答复；严禁再次提前结束本轮等待通知。';
