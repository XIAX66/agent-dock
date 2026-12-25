import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import type { AgentConfig, AgentEvent, DaemonRestartInterruptedCandidate, EngineCapabilities, EventTextTransformOptions, EventType, ExecutionEngineId, ExecutionEngineSettings, ImportedTurn, PermissionMode, PermissionRequestData, ProjectMetaPatch, ProjectRecord, RemoveProjectResult, RepositoryBundle, RuntimeActivityEvent, RuntimeTurnEvent, RuntimeTurnStartedEvent, Session, SessionEngineMeta, SessionFastModeStatus, SessionInterruptIntent, SessionOrchestratorMode, SessionTurnPreview, SessionTurnsIndex, SessionUsageDetail, StartSessionInput, SteerQueuedOptions, SteerQueuedOutcome, TaskRecord, TimelineEventsPage, TimelinePageOptions, ToolCallData, ToolRiskPolicy, TurnEventKind, TurnUsageRecord, UsageBreakdown, UsageBreakdownGroup, UsageQueryFilter, UsageSummary } from '@agent-dock/agent-dock-shared';
import { basename } from 'node:path';
import { resolveProjectPath } from './project-path.js';
import { ACPX_SYNC_GUARD_MAX_RETRIES, agentConfigSchema, areEnvRecordsEqual, buildAcpxDeferredWaitCorrectionPrompt, BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, DEFAULT_EXECUTION_ENGINE, DEFAULT_EXECUTION_ENGINE_SETTINGS, detectDeferredAsyncTurn, diffUserEnvFromEffective, EXECUTION_ENGINE_CONFIG_KEY, findUnrecoveredStatusFailure, formatModelDisplayId, formatTurnStatusFailureMessage, formatUnmanagedBackgroundNotice, isAgentAuthErrorText, isDesktopIdeLauncherCommand, isExecutionEngineId, isSessionOrchestratorActive, isSessionOrchestratorMode, isValidAgentExtraModelId, makeId, MAX_ORCHESTRATION_MAX_DEPTH, mergeAgentEnv, mergeSessionOutputPluginsPatch, normalizeAgentExtraModels, normalizeExecutionEngineSettings, normalizeSessionOutputPlugins, now, pickFinalAssistantText, resolveAdvertisedModelValue, resolveEffectiveEngine, resolveEngineCapabilities, RuntimeError, TASK_RECOVERY_ORIGIN, unresolvedToolCallsAfterAnswer } from '@agent-dock/agent-dock-shared';
export type { AgentConfig };
import { AcpModelSwitchError, AcpxAdapter, cancelRemoteSshSession, computeAgentRuntimeFingerprint, describeAcpError, SshRemoteHostLostError, SshSessionDetachedError, terminateRemoteSshSession, type AcpSetModelResult, type AcpSteerResult, type NormalizedDriverEvent, type SshDetachedTransportOptions } from '@agent-dock/agent-dock-acp-client';
import { HerdrSocketClient, resolveHerdrSocketPath } from '@agent-dock/agent-dock-herder-client';
import { JsonlTransport, PipeTransport, probeAgent, PtyTransport, type ProbeMatrix } from '@agent-dock/agent-dock-transports';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SESSION_TITLE_MAX_CHARS, isPollutedAgentTitle, normalizeSessionTitle, resolveSessionTitle } from './session-title.js';
import { StreamEventCoalescer, isCoalescableStreamDelta } from './stream-coalescer.js';
import { AcpxExecutionEngine, createDefaultExecutionEngineRegistry, ExecutionEngineRegistry, HerdrExecutionEngine, type ExecutionEngine, type RuntimeDriverEvent } from './execution-engine.js';
import { buildSessionContextBridge, isRecoverableTurnSessionError, prependContextBridge } from './session-context-bridge.js';
import { ConsecutiveToolFailureTracker } from './tool-failure-guard.js';
export {
  ConsecutiveToolFailureTracker,
  isToolNotFoundErrorText,
  REPEATED_TOOL_FAILURE_WARN_MILESTONES,
  TOOL_NOT_FOUND_WARN_MILESTONES,
  type ToolFailureLoopAlert,
  type ToolFailureLoopKind
} from './tool-failure-guard.js';
export {
  SESSION_TITLE_MAX_CHARS,
  normalizeSessionTitle,
  resolveSessionDisplayTitle,
  resolveSessionTitle,
  summarizeFirstPromptTitle,
  summarizeSessionTitle,
  type SessionTitleSource
} from './session-title.js';
export { STREAM_COALESCE_MAX_BYTES, STREAM_COALESCE_MAX_DELAY_MS, StreamEventCoalescer, isCoalescableStreamDelta } from './stream-coalescer.js';
export { AcpxExecutionEngine, createDefaultExecutionEngineRegistry, ExecutionEngineRegistry, HerdrExecutionEngine, type ExecutionEngine, type ExecutionEngineCreateDriverContext, type ExecutionEngineProbeContext, type RuntimeDriverEvent } from './execution-engine.js';
export { buildSessionContextBridge, isRecoverableTurnSessionError, prependContextBridge, type ContextBridgeOptions } from './session-context-bridge.js';

/**
 * 重复提交的去重窗口。手机断网/切网后浏览器会把未收到响应的 POST 原样重放
 * （线上实测同一条消息 12 秒后第二次到达服务端），所以窗口要覆盖这个量级；
 * 同时足够短，用户自己隔了一会儿再发同一句话仍然会排成新一轮。
 */
const DUPLICATE_SEND_WINDOW_MS = 30_000;
/** 上一轮已被取消/失败/中断时不能复用：用户再发同一条是主动重试。 */
const RETRIED_SEND_STATUSES = new Set(['cancelled', 'failed', 'interrupted']);
/** 纯内部后台系统轮次：不视为用户/主会话对话活动，不应把会话在「按时间排序」里顶到最前。 */
const NON_ACTIVITY_TASK_ORIGINS = new Set(['maintenance', 'handoff', 'injected', TASK_RECOVERY_ORIGIN]);

function shouldTouchLastMessageAt(origin?: string | null): boolean {
  const normalized = origin?.trim();
  return !normalized || !NON_ACTIVITY_TASK_ORIGINS.has(normalized);
}

type RecentSend = {
  at: number;
  task?: TaskRecord;
  queuedAhead?: number;
  /** 并发重放的两个请求共享同一次入队。 */
  pending?: Promise<TaskRecord & { queuedAhead: number }>;
};

/**
 * 同一会话的同一提交只算一次。带 clientMessageId 时它就是幂等键（网络重放会原样带回）；
 * 老客户端没有这个字段，退回按 prompt + agentPrompt 摘要去重（避免「可见标题相同、实际正文不同」的内部注入撞键被吞）。
 */
function sendDedupeKey(sessionId: string, prompt: string, agentPrompt?: string, clientMessageId?: string) {
  if (clientMessageId) return `${sessionId}\u0000id\u0000${clientMessageId}`;
  const hash = createHash('sha256').update(prompt);
  if (agentPrompt !== undefined && agentPrompt !== prompt) {
    hash.update('\u0000').update(agentPrompt);
  }
  const digest = hash.digest('base64url').slice(0, 32);
  return `${sessionId}\u0000prompt\u0000${digest}`;
}

export function selectProtocol(probes: ProbeMatrix): 'acp' | 'jsonl' | 'pipe' | 'pty' {
  if (probes.acp) return 'acp';
  if (probes.jsonl) return 'jsonl';
  if (probes.pipe) return 'pipe';
  return 'pty';
}

/**
 * 启动发现集与库内已编辑行的合并语义：
 * 用户在面板对内置 agent 的编辑重启不丢；version 永远用新探测值；
 * disabled 以库内为准（删内置 = 置 disabled，重启不复活）；permissionMode 固定完全访问。
 */
export interface RescanBuiltinAgentConflict {
  id: string;
  builtinName: string;
  existingName: string;
  reason: string;
}

export interface RescanBuiltinAgentsResult {
  agents: AgentConfig[];
  added: AgentConfig[];
  updated: AgentConfig[];
  conflicts: RescanBuiltinAgentConflict[];
}

export function mergeDiscoveredAgent(stored: AgentConfig | undefined, discovered: AgentConfig): AgentConfig {
  const discoveredDefaultEnv = { ...(discovered.defaultEnv ?? discovered.env ?? {}) };
  const hasDefaultEnv = Object.keys(discoveredDefaultEnv).length > 0;
  if (!stored) {
    const initial: AgentConfig = {
      ...discovered,
      env: { ...discoveredDefaultEnv },
      permissionMode: 'full-trust',
      disabled: discovered.disabled ?? false
    };
    if (hasDefaultEnv) initial.defaultEnv = discoveredDefaultEnv;
    else delete initial.defaultEnv;
    delete initial.userEnv;
    return initial;
  }
  const preservedUserEnv = stored.userEnv !== undefined
    ? { ...stored.userEnv }
    : diffUserEnvFromEffective(stored.env, stored.defaultEnv ?? discoveredDefaultEnv);
  const hasUserEnv = Object.keys(preservedUserEnv).length > 0;
  // 历史持久化的桌面 IDE 启动器命令（如 cursor / /usr/local/bin/cursor / Cursor.app、kiro）
  // 必须随重扫描自动迁移到新发现的无头 CLI（如 cursor-agent / kiro-cli-chat）。
  const sanitizeStoredDesktopLauncher = isDesktopIdeLauncherCommand(discovered.id, stored.command);
  const merged: AgentConfig = {
    ...discovered,
    ...stored,
    ...(sanitizeStoredDesktopLauncher ? { command: discovered.command } : {}),
    version: discovered.version,
    permissionMode: 'full-trust',
    builtin: true,
    disabled: stored.disabled ?? false,
    env: mergeAgentEnv(discoveredDefaultEnv, preservedUserEnv)
  };
  if (hasDefaultEnv) merged.defaultEnv = discoveredDefaultEnv;
  else delete merged.defaultEnv;
  if (hasUserEnv) merged.userEnv = preservedUserEnv;
  else delete merged.userEnv;
  return merged;
}

export function correlateToolCalls(events: Array<NormalizedDriverEvent | undefined>) {
  const calls = new Map<string, ToolCallData>();
  for (const event of events) {
    if (!event || (event.type !== 'tool_call' && event.type !== 'tool_result')) continue;
    const data = event.data;
    const previous = calls.get(data.id);
    calls.set(data.id, { id: data.id, name: data.name ?? previous?.name ?? 'tool', input: data.input ?? previous?.input, output: data.output ?? previous?.output, status: data.status, startedAt: previous?.startedAt ?? now(), completedAt: data.status === 'completed' || data.status === 'failed' ? now() : undefined });
  }
  return calls;
}

function sameToolRiskPolicy(a?: ToolRiskPolicy, b?: ToolRiskPolicy): boolean {
  const aEnabled = Boolean(a?.enabled);
  const bEnabled = Boolean(b?.enabled);
  if (!aEnabled && !bEnabled) return true;
  if (aEnabled !== bEnabled) return false;
  return (
    Boolean(a?.authorized) === Boolean(b?.authorized)
    && (a?.pattern ?? '') === (b?.pattern ?? '')
    && (a?.actorEmail ?? '') === (b?.actorEmail ?? '')
  );
}

export interface AgentDriver {
  start(): Promise<void>;
  send(prompt: string, options?: { turnId?: string }): Promise<void>;
  interrupt(): Promise<void>;
  resume(): Promise<void>;
  stop(options?: { discardSession?: boolean }): Promise<void>;
  /** Detach locally without cancelling/killing the remote execution (SSH detached keepalive). */
  detach?(): Promise<void>;
  /** Reattach to a remote turn after local AgentDock restart and replay missed events. */
  attachTurn?(turnId: string, options?: { afterSeq?: number }): Promise<void>;
  /** Nudge an active reconnect backoff loop immediately. */
  reconnectNow?(): void;
  supportsMidTurnSteering?(): boolean | undefined;
  steerMidTurn?(prompt: string): Promise<AcpSteerResult>;
  steer?(prompt: string): Promise<boolean>;
  resolvePermission?(id: string, approved: boolean): Promise<boolean>;
  sendKeys?(keys: string[]): Promise<void>;
  getEngineMeta?(): SessionEngineMeta;
  setModel?(model: string): Promise<void>;
  setReasoningEffort?(reasoningEffort: string): Promise<void>;
  setFastMode?(enabled: boolean): Promise<void>;
  updateTimeouts?(timeouts: { timeout: number; modelTimeout?: number; toolTimeout?: number }): void;
  getFastModeStatus?(): Promise<{ supported: boolean; enabled: boolean; reason?: string }>;
  getConfigOptions?(): Array<Record<string, any>> | undefined;
  getCurrentModel?(): string | undefined;
  getCurrentReasoningEffort?(): string | undefined;
  hasConfigChanged?(): Promise<boolean>;
  consumeSessionRebuilt?(): boolean;
  consumeLastModelSwitchOutcome?(): AcpSetModelResult['outcome'] | undefined;
  setRiskPolicy?(policy?: ToolRiskPolicy): void;
  setPermissionMode?(mode: PermissionMode): void;
}

type DriverFactory = (agent: AgentConfig, protocol: 'acp' | 'jsonl' | 'pipe' | 'pty', onEvent: (e: RuntimeDriverEvent) => void, onExit: (code: number | null) => void, sessionId: string, options?: { resumeSessionId?: string }) => AgentDriver;

export interface CreateSystemPromptContext {
  /** 调用方是否在 `runtime.start()` 时显式传入了 `systemPrompt`（如主会话、侧边会话、路由会话）。 */
  hasExplicitSystemPrompt?: boolean;
}

export interface RuntimeOptions {
  acpxCommand?: string;
  driverFactory?: DriverFactory;
  probe?: typeof probeAgent;
  /** 可插拔执行引擎注册表（默认注册 `acpx` 与 `herder` 双引擎）。 */
  engineRegistry?: ExecutionEngineRegistry;
  /** 动态读取当前全局执行引擎配置（默认从 `repos.config` 的 `execution.engine.config` 键读取）。 */
  getExecutionEngineSettings?: () => Promise<ExecutionEngineSettings> | ExecutionEngineSettings;
  driverIdleTimeoutMs?: number;
  cleanupIntervalMs?: number;
  /** 可选：自定义 SSH 脱机托管传输配置（默认走本机 OpenSSH，测试可注入本地隔离传输）。 */
  sshDetachedTransport?: SshDetachedTransportOptions;
  /** 写入侧流式分片合并阈值；测试可调小，生产默认见 stream-coalescer。 */
  streamCoalesce?: { maxBytes?: number; maxDelayMs?: number };
  sessionEnvironment?: (session: Session) => Record<string, string>;
  /** 创建会话时确定一次，并作为持久 ACP / Herdr session 的 system prompt 保存。 */
  createSystemPrompt?: (session: Session, context?: CreateSystemPromptContext) => string | undefined | Promise<string | undefined>;
  /** 可选：读取与当前 Agent 运行时配置匹配的已验证可用模型 ID 列表（仅读正缓存，不触发冷探测），供 updateAgent 校验默认 model。 */
  getVerifiedAgentModels?: (agent: AgentConfig) => Promise<string[] | undefined> | string[] | undefined;
  /** 可选：当 runtime 内部因 model_fallback 回写/清理了持久化 Agent 配置时触发，用于立即失效上层模型目录缓存。 */
  onAgentConfigChanged?: (agentId: string) => void;
  sessionPrompt?: (
    session: Session,
    prompt: string,
    origin?: string,
    context?: { taskId?: string; rawPrompt?: string }
  ) => string | Promise<string>;
}

/** `runOnce` 的入参：借哪个 Agent、问什么、最多等多久。 */
export interface RunOnceInput {
  agentId: string;
  /** 记进会话用户消息的原始诉求。 */
  prompt: string;
  /** 实际发给 Agent 的提示词；省略时与 prompt 相同（例如平台要在原诉求外再包一层指令）。 */
  agentPrompt?: string;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
  /** 超过这个时长就中断本轮并返回 timeout。省略表示不设上限。 */
  timeoutMs?: number;
  source?: string;
  sourceId?: string;
  /** 可选执行期高危工具拦截策略；传入后会透传给 runTask 并写入会话策略文件供 PreToolUse Hook 校验。 */
  riskPolicy?: ToolRiskPolicy;
  /** 结束后是否归档会话，默认 true。 */
  archiveWhenDone?: boolean;
}

export type RunOnceStatus = 'completed' | 'failed' | 'interrupted' | 'timeout';

export interface RunOnceResult {
  sessionId: string;
  taskId: string;
  status: RunOnceStatus;
  /** 最终输出文本；没有最终输出（含失败 / 超时）时是空串。 */
  text: string;
  error?: string;
}

// 早期导入会给第一轮加「（外部会话）」前缀，库里还留着这样的任务；对齐时去掉，否则这些会话永远对不上。
const normalizePrompt = (text: string | null | undefined) => (text ?? '').replace(/^\s*（外部会话）/, '').replace(/\s+/g, ' ').trim();

/**
 * 外部历史与本地任务按子序列对齐，返回最后一个对上的本地轮次之后的外部轮次。
 *
 * 导入会话与外部客户端（如 Codex 桌面端）续写的是同一条外部线程，外部历史天然包含本地
 * 全部轮次，只是可能夹着在外部客户端里发、还没同步过来的轮次（两边交替聊）。这些夹在中间
 * 的轮次放不进时间线中间，只计数到 skipped 交给调用方提示；本地已完成的轮次在外部完全
 * 找不到时（被重新导入、外部历史被改写）才判定为无法合并，返回 undefined。
 *
 * 本地一轮可能以 prompt（用户原话）或 sentPrompt（注入了会话工具说明等的实际发送文本）
 * 出现在外部历史里，两者任一对上即算同一轮。没发出去的任务（排队、取消、发送前就失败）不参与对齐；
 * 中断或失败的任务外部可能没记下，找不到时跳过而不判失败。
 */
export function alignImportedTurns(tasks: TaskRecord[], external: ImportedTurn[]): { turns: ImportedTurn[]; skipped: number } | undefined {
  const local = [...tasks]
    .filter(task => task.status !== 'queued' && task.status !== 'cancelled')
    // 非完成且没有 sentPrompt 的任务从没发到 Agent（如重连失败），参与对齐会抢走后面同名重发那一轮的位置。
    .filter(task => task.status === 'completed' || Boolean(task.sentPrompt))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const prompts = external.map(turn => normalizePrompt(turn.prompt));
  let cursor = 0;
  let skipped = 0;
  for (const task of local) {
    const candidates = [normalizePrompt(task.prompt), normalizePrompt(task.sentPrompt)].filter(Boolean);
    let index = cursor;
    while (index < prompts.length && !candidates.includes(prompts[index]!)) index++;
    if (index < prompts.length) { skipped += index - cursor; cursor = index + 1; continue; }
    if (task.status !== 'completed') continue;
    return undefined;
  }
  return { turns: external.slice(cursor), skipped };
}

/** 沿 cause 链找 Codex 的 writer 锁冲突：适配层会把它包成「无法设置权限模式」等外层错误。 */
function mentionsActiveWriter(error: unknown) {
  for (let current: unknown = error, depth = 0; current && depth < 6; depth++) {
    if (/active writer/i.test(describeAcpError(current))) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

function maxIsoTimestamp(values: Array<string | null | undefined>): string | undefined {
  let bestIso: string | undefined;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = value;
    }
  }
  return bestIso;
}

/** 沿 Error.cause 与 JSON-RPC data.details/message 链收集错误文本，供会话重建判定匹配完整原因。 */
function collectTurnErrorMessages(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    parts.push(trimmed);
  };
  for (let current: unknown = error, depth = 0; current && depth < 6; depth++) {
    const record = current as { data?: unknown; message?: unknown; cause?: unknown };
    const data = record.data;
    if (data && typeof data === 'object') {
      push((data as { details?: unknown }).details);
      push((data as { message?: unknown }).message);
    }
    if (current instanceof Error) push(current.message);
    else if (typeof record.message === 'string') push(record.message);
    else if (typeof current === 'string') push(current);
    current = record.cause;
  }
  return parts.length ? parts.join('\n') : describeAcpError(error);
}

export class AgentDockRuntime {
  private readonly emitter = new EventEmitter();
  private readonly drivers = new Map<string, AgentDriver>();
  // `deferStart: true` 新建会话时在途的后台 driver.start() 承诺；
  // reconnect / runTask / interrupt / stop / setModel 统一复用或取消同一份启动流程，绝不重复拉起进程。
  private readonly pendingStarts = new Map<string, { driver: AgentDriver; promise: Promise<AgentDriver>; aborted: boolean }>();
  // 建会话幂等缓存（idempotencyKey -> 在途承诺/取消器或已创建 sessionId），防止超时/重试重复建出多个空会话。
  private readonly recentSessionCreates = new Map<string, {
    at: number;
    pending?: Promise<Session>;
    abortController?: AbortController;
    sessionId?: string;
  }>();
  private readonly activeTurns = new Set<string>();
  private readonly activeTasks = new Map<string, TaskRecord>();
  private readonly activeRiskPolicies = new Map<string, ToolRiskPolicy | undefined>();
  private readonly turnStartedAt = new Map<string, number>();
  private readonly interruptedTurns = new Set<string>();
  // 在途归档互斥表：同步登记正在执行 stop + 写 archivedAt 的会话，供 AssistantService.setMainSession 同步拒绝并发升主会话。
  private readonly inFlightArchives = new Map<string, Promise<Session>>();
  // 在途会话启动计数（按 cwd）：覆盖 projects.ensure(cwd) 与 sessions.save(session) 之间的微任务窗口，防止 removeProject 误删刚刷新的登记。
  private readonly inFlightStartsByCwd = new Map<string, number>();
  private readonly hardInterrupts = new Set<string>();
  private readonly turnWaiters = new Map<string, Set<() => void>>();
  // 会话列表标题缓存（按 sessionId 存签名 -> 已清洗标题结果），避免每 2s 轮询 listSessions 对数百条未变会话重复跑协议剥离正则。
  private readonly sessionTitleCache = new Map<string, { sig: string; resolved: ReturnType<typeof resolveSessionTitle> }>();
  private readonly queues = new Map<string, TaskRecord[]>();
  private readonly queuedAgentPrompts = new Map<string, string>();
  private readonly queuedRiskPolicies = new Map<string, ToolRiskPolicy>();
  private readonly inFlightSteers = new Map<string, { sessionId: string; task: TaskRecord; promise: Promise<unknown>; cancelledByStop: boolean; cancel: () => Promise<void> }>();
  private readonly queueRuns = new Map<string, Promise<void>>();
  private readonly syncingSessions = new Set<string>();
  private readonly sequences = new Map<string, number>();
  // taskId → 本轮提问锚点的序号。runTask 写锚点时就记下来，判终态时不必再扫一遍该会话的锚点。
  // 只是几个数字，随手留着比重新扫一次 145 万行便宜得多。
  private readonly turnAnchors = new Map<string, number>();
  // sessionId → 还没收口的工具调用 → 发起它的 taskId。只为认出「更早轮次起在后台、这一轮还在
  // 推进度」的调用；收到终态即删，所以这里只留那几个没收口的。
  private readonly openToolCalls = new Map<string, Map<string, string | undefined>>();
  private readonly toolFailureTrackers = new Map<string, ConsecutiveToolFailureTracker>();
  private readonly permissions = new Map<string, PermissionRequestData>();
  private readonly driverEventChains = new Map<string, Promise<void>>();
  private readonly driverEventErrors = new Map<string, unknown>();
  private readonly driverStopReasons = new Map<string, string>();
  private readonly factory?: DriverFactory;
  private readonly engineRegistry: ExecutionEngineRegistry;
  private readonly streamCoalescer: StreamEventCoalescer;
  private readonly persistChains = new Map<string, Promise<void>>();
  // 按会话串行化模型 / 思考深度配置变更，并配合单调版本号实现 last-write-wins，
  // 防止用户连续快切时慢请求后到把新值覆盖回旧值。
  private readonly configLocks = new Map<string, Promise<unknown>>();
  private readonly modelVersions = new Map<string, number>();
  private readonly reasoningVersions = new Map<string, number>();
  // 轮次进行中提交的模型 / 思考深度 / fast 模式变更先持久化并记入此处，
  // 避免 PATCH /config 阻塞在运行中的 ACP 轮次后面，待下一轮发送前统一应用（#26）。
  private readonly pendingRuntimeConfigs = new Map<string, { model?: string; reasoningEffort?: string; fastMode?: boolean }>();
  // 底层 provider session 因跨网关/跨模型不兼容重建后，标记下一轮需透明注入一次 SQLite 历史摘要。
  private readonly pendingContextBridge = new Set<string>();
  // 原底层会话已因丢失/不兼容被丢弃重建的导入会话，后续重连不再携带失效的外部 resumeSessionId。
  private readonly resumeDisabledSessions = new Set<string>();
  // 最近刚切换过模型或网关、尚未成功跑完一轮的会话；首次请求遇会话/参数不兼容时允许安全重建并重试一次。
  private readonly recentlySwitchedSessions = new Set<string>();
  // Agent 配置（含 env）变更后，标记会话下次重连时完整覆写持久化 session_options.env（含已删除的旧网关变量）。
  private readonly replaceEnvSessions = new Set<string>();
  // 轮次进行中遇到 Agent 网关/配置变更时，延后到当前轮次结束立即回收旧驱动。
  private readonly recycleAfterTurn = new Set<string>();
  // 记录已启动驱动对应的 Agent 运行时指纹（env + 外部网关配置 mtime），用于识别陈旧进程。
  private readonly driverFingerprints = new Map<string, string>();
  // 记录最近一次 setModel 是否触发了底层会话重建，供 HTTP 响应带回温和提示而不改动 Session 类型。
  private readonly lastModelSwitchRebuilt = new Map<string, boolean>();
  private readonly lastActivity = new Map<string, number>();
  private readonly cleanupTimer?: NodeJS.Timeout;
  private cleanupRun?: Promise<void>;
  // 同一条消息的重复提交：客户端断网/切网后会把 POST 原样重放（实测同一条 325 字节消息
  // 12 秒后第二次到达，两次都是 202，于是跑了两轮）。key 优先用客户端生成的 clientMessageId，
  // 老客户端没有这个字段时退回「同会话 + 同 prompt 的短窗口」。
  private readonly recentSends = new Map<string, RecentSend>();
  /** 本次 initialize() 在把残留运行任务标记为 interrupted 之前采集到的中断快照，供断点恢复审计使用。 */
  private startupInterruptedTasks: DaemonRestartInterruptedCandidate[] = [];
  /** 正在执行 shutdown() 优雅停机：避免停机中打断的轮次被误标为 agent_cancelled/failed 或继续排空队列。 */
  private shuttingDown = false;
  /** shutdown() 期间走脱机 detach（不取消远端任务、保留 running 状态供重启续接）的会话集合。 */
  private readonly detachedOnShutdown = new Set<string>();
  /** 重启后正在后台重连/回放的脱机 SSH 会话承诺。 */
  private readonly backgroundReattaches = new Map<string, Promise<void>>();

  constructor(private readonly repos: RepositoryBundle, private readonly options: RuntimeOptions = {}) {
    this.streamCoalescer = new StreamEventCoalescer({
      append: (sessionId, delta) => this.appendEvent(sessionId, delta.type, delta.data, delta.raw),
      enqueue: (sessionId, task) => this.enqueuePersist(sessionId, task),
      maxBytes: options.streamCoalesce?.maxBytes,
      maxDelayMs: options.streamCoalesce?.maxDelayMs
    });
    this.engineRegistry = options.engineRegistry ?? createDefaultExecutionEngineRegistry();
    this.factory = options.driverFactory;
    const interval = options.cleanupIntervalMs ?? 5 * 60_000;
    if ((options.driverIdleTimeoutMs ?? 6 * 60 * 60_000) > 0 && interval > 0) {
      // 定时清理是后台任务：任何未预期的异常都不能变成 unhandledRejection 打挂进程。
      this.cleanupTimer = setInterval(() => void this.cleanupIdleDrivers().catch(() => undefined), interval);
      this.cleanupTimer.unref();
    }
  }

  private touch(sessionId: string) { this.lastActivity.set(sessionId, Date.now()); }
  /**
   * 记下工具调用由哪一轮发起，返回它是否属于更早的轮次。
   *
   * Agent 起在后台的进程（Codex 起的 dev server、watch）会在后续每一轮里持续推
   * tool_call_update，状态一直是 running，直到进程退出。那不是这一轮的活动：按这一轮算，
   * 它就成了「这一轮没收口的工具调用」，有完整回答的轮次会被判失败。
   */
  private trackToolCall(sessionId: string, id: unknown, terminal: boolean): boolean {
    if (typeof id !== 'string' || !id) return false;
    const taskId = this.activeTasks.get(sessionId)?.id;
    let open = this.openToolCalls.get(sessionId);
    const origin = open?.has(id) ? open.get(id) : taskId;
    if (terminal) {
      open?.delete(id);
      if (open && !open.size) this.openToolCalls.delete(sessionId);
    } else if (!open?.has(id)) {
      if (!open) this.openToolCalls.set(sessionId, open = new Map());
      open.set(id, taskId);
    }
    return Boolean(taskId && origin && origin !== taskId);
  }
  private permissionKey(sessionId: string, permissionId: string) { return `${sessionId}:${permissionId}`; }
  private enqueueDriverEvent(session: Session, event: RuntimeDriverEvent) {
    const previous = this.driverEventChains.get(session.id) ?? Promise.resolve();
    const next = previous.then(() => this.consume(session, event)).catch(error => {
      if (!this.driverEventErrors.has(session.id)) this.driverEventErrors.set(session.id, error);
    });
    this.driverEventChains.set(session.id, next);
    void next.finally(() => {
      if (this.driverEventChains.get(session.id) === next) this.driverEventChains.delete(session.id);
    });
  }
  private async flushDriverEvents(sessionId: string) {
    while (true) {
      const pending = this.driverEventChains.get(sessionId);
      if (!pending) break;
      await pending;
      if (this.driverEventChains.get(sessionId) === pending) break;
    }
    const error = this.driverEventErrors.get(sessionId);
    this.driverEventErrors.delete(sessionId);
    if (error) throw error;
  }
  private static isTruncatedStopReason(reason?: string) {
    return reason === 'max_tokens' || reason === 'truncated';
  }
  // 终态规则（工具是否未返回结果、哪条文本算最终输出）已收敛到 shared —— runtime 判 task 成败、
  // Web 时间线挑最终输出、飞书卡片挑最终回复必须给出同一个答案，规则见
  // packages/shared/src/turn-outcome.ts。
  /**
   * 取出本轮（该 taskId 的提问锚点之后）的事件。终态判定必须看全一整轮，所以这里按锚点定出
   * 的区间读，**绝不回退全量**：认不出锚点就是认不出这一轮，宁可返回空，也不能把别的轮次
   * （或整个会话）的文本当成它的最终输出——那等于把别人的回答当成本轮结果交给用户。
   *
   * `anchor` 是调用方手里已有的锚点序号（runTask 刚写的那个），带上它可以省掉一次锚点扫描；
   * 没有就按 taskId 精确查一次边界。
   */
  private async turnEventsFor(sessionId: string, taskId: string, anchor?: number): Promise<AgentEvent[]> {
    if (anchor !== undefined) {
      // 这个锚点是本进程刚为「当前这一轮」写的：同一会话同时只跑一轮（activeTurns 守卫），
      // 所以这一轮就是最后一轮，上界取该会话最大序号 +1 即可。
      return this.repos.events.listRange(sessionId, { after: anchor, before: (await this.repos.events.maxSequence(sessionId)) + 1 });
    }
    const range = await this.repos.events.turnRange(sessionId, taskId);
    return range ? this.repos.events.listRange(sessionId, { after: range.startSequence, before: range.endSequence }) : [];
  }
  private async resolveTaskOutcome(session: Session, task: TaskRecord, afterSequence = this.turnAnchors.get(task.id)): Promise<{ status: 'completed' | 'failed' | 'interrupted'; stopReason?: string; message?: string; finalText?: string; authError?: boolean; turnEvents?: AgentEvent[] }> {
    const stopReason = this.driverStopReasons.get(session.id);
    if (this.interruptedTurns.has(session.id) || stopReason === 'cancelled') return { status: 'interrupted', stopReason };
    if (AgentDockRuntime.isTruncatedStopReason(stopReason)) {
      return { status: 'failed', stopReason, message: `输出因达到 token 上限被截断（stopReason: ${stopReason}），未产生完整最终输出` };
    }
    // 终态判定只读一次事件：findUnrecoveredStatusFailure、unresolvedToolCallsAfterAnswer 与 pickFinalAssistantText 共用同一份切片。
    // 切片由本轮锚点定界，不再「先全量读整个会话再切」——重会话上那一次是几百 MB 的读取。
    const turnEvents = await this.turnEventsFor(session.id, task.id, afterSequence);
    // 驱动把内部流错误（agent_stream_error）或上下文压缩失败（compaction failed）归一化成 status，
    // 且上游 ACP 仍可能回 stopReason=end_turn。若之后没有新有效正文恢复，必须直接判 failed 并透出真实错误，
    // 绝不把错误之前（尤其是工具调用之前）的旧正文退化当成本轮最终输出。
    const statusFailure = findUnrecoveredStatusFailure(turnEvents);
    if (statusFailure) {
      return {
        status: 'failed',
        stopReason,
        message: formatTurnStatusFailureMessage(statusFailure),
        finalText: ''
      };
    }
    // 顺便把这段文本带出去落库（调用方写进 task.finalText）：判「有没有最终输出」用的就是它，
    // 不再让轨迹面板为了显示每轮输出重新扫一遍事件——重会话上一轮就是全量扫描。
    const finalText = pickFinalAssistantText(turnEvents);
    // 只有「卡在最终输出之后的工具调用」才算这一轮没结束：Agent 停在等工具上。最终输出之前
    // 就没收口的调用，说明 Agent 已经越过它继续作答（见 shared/turn-outcome.ts 的实测说明）。
    if (unresolvedToolCallsAfterAnswer(turnEvents).length) {
      return { status: 'failed', stopReason, message: 'Agent 存在未返回结果的工具调用，本轮任务未正常结束', finalText };
    }
    // 判「有没有最终输出」必须与取文本用同一条规则：ACP 按 chunk 推送正文，只看有没有
    // 最后一条 assistant text 会把「只剩 Agent 自己告警」的轮次判成 completed 却给不出正文。
    if (!finalText) {
      return { status: 'failed', stopReason, message: 'Agent 未返回最终输出', finalText };
    }
    const agent = await this.repos.agents.get(session.agentId);
    if (agent?.authErrorPattern && isAgentAuthErrorText(finalText, agent.authErrorPattern)) {
      return { status: 'failed', stopReason, message: `${agent.name} 认证已失效（401 UNAUTHENTICATED），请重新认证后重试`, authError: true, finalText };
    }
    return { status: 'completed', stopReason, finalText, turnEvents };
  }
  private onDriverEvent(session: Session) {
    return (event: RuntimeDriverEvent) => this.enqueueDriverEvent(session, event);
  }

  getExecutionEngineRegistry(): ExecutionEngineRegistry {
    return this.engineRegistry;
  }

  async getExecutionEngineSettings(): Promise<ExecutionEngineSettings> {
    if (this.options.getExecutionEngineSettings) {
      return normalizeExecutionEngineSettings(await this.options.getExecutionEngineSettings());
    }
    const raw = await this.repos.config.get(EXECUTION_ENGINE_CONFIG_KEY);
    if (!raw?.trim()) return DEFAULT_EXECUTION_ENGINE_SETTINGS;
    try {
      return normalizeExecutionEngineSettings(JSON.parse(raw));
    } catch {
      return DEFAULT_EXECUTION_ENGINE_SETTINGS;
    }
  }

  private enrichSessionCapabilities(session: Session): Session {
    const engine: ExecutionEngineId = isExecutionEngineId(session.engine) ? session.engine : DEFAULT_EXECUTION_ENGINE;
    const engineImpl = this.engineRegistry.get(engine);
    const baseCapabilities: EngineCapabilities = engineImpl
      ? engineImpl.resolveCapabilities(session.engineMeta, session.agentId, session.sshHost)
      : resolveEngineCapabilities(engine, session.engineMeta, { agentId: session.agentId, ...(session.sshHost ? { sshHost: session.sshHost } : {}) });
    const liveMidTurnSteering = engine === 'herder'
      ? false
      : this.drivers.get(session.id)?.supportsMidTurnSteering?.();
    const engineCapabilities: EngineCapabilities = typeof liveMidTurnSteering === 'boolean'
      ? { ...baseCapabilities, midTurnSteering: liveMidTurnSteering }
      : baseCapabilities;
    return {
      ...session,
      engine,
      engineCapabilities
    };
  }

  /** 返回当前会话已加载驱动是否明确支持原生不中断轮中引导（`_session/steering`）。 */
  supportsMidTurnSteering(id: string): boolean | undefined {
    const driver = this.drivers.get(id);
    if (!driver) return undefined;
    if (typeof driver.supportsMidTurnSteering === 'function') return driver.supportsMidTurnSteering();
    if (typeof driver.steerMidTurn === 'function' || typeof driver.steer === 'function') return true;
    return false;
  }

  private createDriverForSession(
    agent: AgentConfig,
    session: Session,
    protocol: 'acp' | 'jsonl' | 'pipe' | 'pty',
    settings: ExecutionEngineSettings,
    onExit: (code: number | null) => void,
    options?: { resumeSessionId?: string; replaceSessionEnv?: boolean }
  ): AgentDriver {
    const engineId: ExecutionEngineId = isExecutionEngineId(session.engine) ? session.engine : DEFAULT_EXECUTION_ENGINE;
    if (this.factory && engineId === 'acpx') {
      return this.factory(agent, protocol, this.onDriverEvent(session), onExit, session.id, options?.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : undefined);
    }
    const engine = this.engineRegistry.require(engineId);
    return engine.createDriver({
      agent,
      session,
      protocol,
      settings,
      onEvent: this.onDriverEvent(session),
      onExit,
      resumeSessionId: options?.resumeSessionId,
      ...(options?.replaceSessionEnv ? { replaceSessionEnv: true } : {}),
      ...(this.options.sshDetachedTransport ? { sshDetachedTransport: this.options.sshDetachedTransport } : {})
    });
  }

  async getSessionHerdrConnection(sessionId: string): Promise<{
    paneId: string;
    socketPath: string;
    sessionName?: string;
    binaryPath: string;
  } | undefined> {
    const session = await this.repos.sessions.get(sessionId);
    if (!session || session.engine !== 'herder') return undefined;
    const activeDriver = this.drivers.get(sessionId);
    const meta = activeDriver?.getEngineMeta?.() ?? session.engineMeta;
    const paneId = meta?.paneId?.trim();
    if (!paneId) return undefined;
    const settings = await this.getExecutionEngineSettings();
    const socketPath = meta?.socketPath?.trim() || resolveHerdrSocketPath({
      socketPath: settings.herder.socketPath,
      sessionName: meta?.herdrSession || settings.herder.sessionName
    });
    return {
      paneId,
      socketPath,
      ...(meta?.herdrSession || settings.herder.sessionName ? { sessionName: meta?.herdrSession || settings.herder.sessionName } : {}),
      binaryPath: settings.herder.binaryPath || 'herdr'
    };
  }

  async sendHerderKeys(sessionId: string, keys: string[]): Promise<{ ok: true; keys: string[] }> {
    const normalizedKeys = keys.map(k => k.trim()).filter(Boolean);
    if (!normalizedKeys.length) throw new RuntimeError('INVALID_KEYS', 'keys must not be empty', 400);
    const { session, driver } = await this.active(sessionId);
    if (session.engine !== 'herder') {
      throw new RuntimeError('HERDR_ENGINE_REQUIRED', '只有 Herdr 执行引擎的会话支持直接发送终端按键', 409);
    }
    if (driver?.sendKeys) {
      await driver.sendKeys(normalizedKeys);
    } else {
      const conn = await this.getSessionHerdrConnection(sessionId);
      if (!conn) throw new RuntimeError('HERDR_PANE_UNAVAILABLE', '当前 Herdr 会话没有活跃的终端 Pane', 409);
      const client = new HerdrSocketClient({ socketPath: conn.socketPath });
      if (session.engineMeta?.launchMode === 'pane-shell') {
        await client.paneSendKeys(conn.paneId, normalizedKeys);
      } else {
        await client.agentSendKeys(session.engineMeta?.agentName ?? conn.paneId, normalizedKeys);
      }
    }
    // Clear any pending herdr_blocked permission card cleanly when user unblocks via non-navigation quick keys
    const loweredKeys = normalizedKeys.map(k => k.toLowerCase());
    const navOnly = loweredKeys.every(k => ['up', 'down', 'left', 'right', 'tab', 'shift+tab', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k));
    if (!navOnly) {
      for (const [key, perm] of [...this.permissions.entries()]) {
        if (key.startsWith(`${sessionId}:`) && (perm as PermissionRequestData & { source?: string }).source === 'herder_blocked') {
          const rejected = loweredKeys.some(k => k === 'esc' || k === 'escape' || k === 'ctrl+c' || k === 'c-c' || k === 'n');
          const updated: PermissionRequestData = { ...perm, status: rejected ? 'rejected' : 'approved' };
          this.permissions.delete(key);
          await this.repos.artifacts.savePermission(sessionId, updated);
          await this.emit(sessionId, 'permission_request', updated);
        }
      }
      if (session.state === 'waiting_for_permission') {
        await this.saveState(session, this.activeTurns.has(sessionId) ? 'thinking' : 'idle');
      }
    }
    return { ok: true, keys: normalizedKeys };
  }
  private configureAgentForSession(agent: AgentConfig, session: Session): AgentConfig {
    return {
      ...agent,
      cwd: session.cwd,
      model: session.model,
      reasoningEffort: session.reasoningEffort,
      ...(typeof session.fastMode === 'boolean' ? { fastMode: session.fastMode } : {}),
      systemPrompt: session.systemPrompt ?? agent.systemPrompt,
      permissionMode: session.permissionMode ?? agent.permissionMode,
      env: { ...agent.env, ...this.options.sessionEnvironment?.(session) }
    };
  }

  getStartupInterruptedTasks(): DaemonRestartInterruptedCandidate[] {
    return [...this.startupInterruptedTasks];
  }

  async initialize(agents: AgentConfig[]) {
    this.shuttingDown = false;
    this.startupInterruptedTasks = [];
    // Configuration is the source of truth on every boot and removes built-ins
    // that are no longer discovered from the ACPX registry. Panel edits to
    // built-ins survive via stored-row merge (see mergeDiscoveredAgent).
    const configuredIds = new Set(agents.map(agent => agent.id));
    const existingRows = await this.repos.agents.list();
    for (const existing of existingRows) if (existing.builtin && !configuredIds.has(existing.id)) await this.repos.agents.delete(existing.id);
    const storedById = new Map(existingRows.map(row => [row.id, row]));
    for (const agent of agents) await this.repos.agents.save(mergeDiscoveredAgent(storedById.get(agent.id), agent));
    for (const session of await this.repos.sessions.list()) {
      const previousSessionState = session.state;
      const previousInterruptIntent = session.interruptIntent;
      const previousSessionUpdatedAt = session.updatedAt;
      if (session.permissionMode !== 'full-trust') {
        session.permissionMode = 'full-trust';
        session.updatedAt = now();
        await this.repos.sessions.save(session);
      }
      if (session.archivedAt) continue;
      const persistedTasks = await this.repos.tasks.listBySession(session.id);
      if (!persistedTasks.length && ['created', 'starting', 'failed'].includes(session.state)) {
        const message = session.error ?? 'AgentDock 守护进程重启，未完成启动的会话已回收';
        session.state = 'failed';
        session.error = message;
        session.archivedAt = now();
        session.updatedAt = session.archivedAt;
        await this.repos.sessions.save(session);
        continue;
      }
      const orphaned = persistedTasks
        .filter(task => task.status === 'running')
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
      const hasQueuedTasks = persistedTasks.some(task => task.status === 'queued');
      const isDetachedSshSession = Boolean(session.sshHost && session.engineMeta?.sshDetached);
      const queued = persistedTasks.filter(task => task.status === 'queued').sort((left, right) => left.createdAt.localeCompare(right.createdAt));

      if (isDetachedSshSession && orphaned.length) {
        // SSH 脱机保活会话：本地重启不主动标为 interrupted，先保留 running 状态并在后台自动重连回放远端事件日志。
        const runningTask = orphaned[orphaned.length - 1]!;
        for (const staleTask of orphaned.slice(0, -1)) {
          await this.saveTask(staleTask, 'interrupted');
        }
        const nextMeta: SessionEngineMeta = {
          ...(session.engineMeta ?? {}),
          sshDetached: true,
          remoteTurnId: runningTask.id,
          remoteConnectionState: 'reconnecting'
        };
        session.engineMeta = nextMeta;
        await this.repos.sessions.saveEngineMeta?.(session.id, nextMeta, now());
        if (!['thinking', 'running_tool', 'waiting_for_permission'].includes(session.state)) {
          await this.saveState(session, 'thinking');
        }
        if (queued.length) {
          this.queues.set(session.id, queued);
        }
        this.scheduleDetachedSshReattach(session, runningTask);
        continue;
      }

      if (orphaned.length) {
        const [latestEvent] = await this.repos.events.listRecent(session.id, 1);
        const detectedAt = now();
        const resolvedIntent: SessionInterruptIntent = previousSessionState === 'interrupting' || previousInterruptIntent === 'user'
          ? 'user'
          : previousInterruptIntent === 'agent_cancelled'
            ? 'agent_cancelled'
            : 'daemon_restart';
        const message = resolvedIntent === 'daemon_restart'
          ? 'AgentDock 守护进程重启，正在进行的任务已中断'
          : undefined;
        for (const task of orphaned) {
          const lastActiveAt = maxIsoTimestamp([task.createdAt, task.updatedAt, previousSessionUpdatedAt, latestEvent?.timestamp]) ?? detectedAt;
          this.startupInterruptedTasks.push({
            sessionId: session.id,
            taskId: task.id,
            prompt: task.prompt,
            origin: task.origin ?? null,
            previousSessionState,
            ...(previousInterruptIntent ? { previousInterruptIntent } : {}),
            lastActiveAt,
            detectedAt,
            hasQueuedTasks
          });
          await this.saveTask(task, 'interrupted');
          if (message) {
            await this.repos.artifacts.saveError(session.id, message);
            await this.emit(session.id, 'error', { message });
          }
        }
        await this.saveState(session, 'interrupted', message, resolvedIntent);
      } else if (['starting', 'thinking', 'running_tool', 'waiting_for_permission', 'interrupting'].includes(session.state)) {
        // 即使 tasks 表里没有 running 任务（例如崩溃发生在落任务终态与落会话态之间，或重连/打断途中退出），
        // 残留的忙碌状态也不能带进新进程；否则前端与调度会误判会话仍在运行。
        const latestSettled = [...persistedTasks]
          .filter(task => task.status !== 'queued' && task.status !== 'cancelled')
          .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
          .at(-1);
        if (latestSettled?.status === 'completed') {
          await this.saveState(session, 'completed');
        } else if (session.state === 'starting') {
          await this.saveState(session, 'idle');
        } else if (previousSessionState === 'interrupting') {
          await this.saveState(session, 'interrupted', undefined, 'user');
        } else {
          const message = 'AgentDock 守护进程重启，残留的运行状态已恢复';
          await this.saveState(session, 'interrupted', message, 'daemon_restart');
        }
      }
      if (isDetachedSshSession && !orphaned.length && session.engineMeta && (session.engineMeta.remoteConnectionState === 'connected' || session.engineMeta.remoteConnectionState === 'reconnecting' || session.engineMeta.remoteTurnId)) {
        const cleanedMeta: SessionEngineMeta = {
          ...session.engineMeta,
          remoteConnectionState: 'detached'
        };
        delete cleanedMeta.remoteTurnId;
        session.engineMeta = cleanedMeta;
        await this.repos.sessions.saveEngineMeta?.(session.id, cleanedMeta, now());
      }
      if (queued.length) {
        if (['stopped', 'failed'].includes(session.state)) {
          // 终态会话不会再排空队列：启动恢复时将残留 queued 标为 failed，避免任务永久挂在队列里。
          for (const task of queued) await this.saveTask(task, 'failed');
        } else {
          this.queues.set(session.id, queued);
          this.scheduleQueue(session.id);
        }
      }
    }
  }
  async listAgents(includeDisabled = false) {
    const agents = await this.repos.agents.list();
    return includeDisabled ? agents : agents.filter(agent => !agent.disabled);
  }
  /**
   * 运行中热重扫内置 Agent（幂等）：
   * - 新发现的内置 CLI 自动以 `builtin: true` 写入数据库；
   * - 已有内置项复用 mergeDiscoveredAgent 刷新版本等发现字段，保留 disabled 与既有编辑；
   * - 若同 ID 已被用户自建为自定义 Agent（`builtin: false`），绝不静默覆盖，而是写入 `conflicts` 明示；
   * - 不删除未在本次扫描中出现的既有项，避免临时 PATH 波动影响运行中会话。
   */
  async rescanBuiltinAgents(discovered: AgentConfig[]): Promise<RescanBuiltinAgentsResult> {
    const existingRows = await this.repos.agents.list();
    const storedById = new Map(existingRows.map(row => [row.id, row]));
    const added: AgentConfig[] = [];
    const updated: AgentConfig[] = [];
    const conflicts: RescanBuiltinAgentConflict[] = [];

    for (const candidate of discovered) {
      const existing = storedById.get(candidate.id);
      if (!existing) {
        const merged = mergeDiscoveredAgent(undefined, candidate);
        await this.repos.agents.save(merged);
        storedById.set(merged.id, merged);
        added.push(merged);
        continue;
      }
      if (!existing.builtin) {
        conflicts.push({
          id: candidate.id,
          builtinName: candidate.name,
          existingName: existing.name,
          reason: `已存在同 ID 的自定义 Agent「${existing.name}」（${existing.id}），已保留未覆盖；如需切换为内置「${candidate.name}」，请先删除该自定义项后再重新扫描。`
        });
        continue;
      }
      const merged = mergeDiscoveredAgent(existing, candidate);
      const changed = merged.version !== existing.version
        || merged.command !== existing.command
        || JSON.stringify(merged.args ?? []) !== JSON.stringify(existing.args ?? [])
        || merged.idleTimeoutMs !== existing.idleTimeoutMs
        || merged.authErrorPattern !== existing.authErrorPattern
        || merged.permissionMode !== existing.permissionMode
        || !areEnvRecordsEqual(merged.defaultEnv, existing.defaultEnv)
        || !areEnvRecordsEqual(merged.env, existing.env);
      if (changed) {
        await this.repos.agents.save(merged);
        storedById.set(merged.id, merged);
        updated.push(merged);
        if (AgentDockRuntime.didAgentRuntimeConfigChange(existing, merged)) {
          await this.recycleSessionsForAgent(merged.id);
        }
      }
    }

    const agents = await this.listAgents(true);
    return { agents, added, updated, conflicts };
  }
  private static parseAgentConfigInput(input: unknown): AgentConfig {
    const result = agentConfigSchema.safeParse(input);
    if (result.success) return result.data;
    const first = result.error.issues[0];
    const message = first?.message || 'Agent 配置校验失败';
    throw new RuntimeError('INVALID_AGENT_CONFIG', message, 400);
  }
  /** 面板创建自定义 agent：id 冲突 409，内置 id 禁止占用。 */
  async createAgent(input: unknown): Promise<AgentConfig> {
    const parsed = AgentDockRuntime.parseAgentConfigInput(input);
    if (['claude', 'codex', 'gemini'].includes(parsed.id)) throw new RuntimeError('AGENT_ID_RESERVED', `内置 Agent ID 不可占用：${parsed.id}`, 409);
    if (await this.repos.agents.get(parsed.id)) throw new RuntimeError('AGENT_EXISTS', `Agent 已存在：${parsed.id}`, 409);
    const hasExplicitUserEnv = Boolean(input && typeof input === 'object' && 'userEnv' in (input as Record<string, unknown>));
    const userEnv = hasExplicitUserEnv ? { ...(parsed.userEnv ?? {}) } : { ...parsed.env };
    const extraModels = normalizeAgentExtraModels(parsed.extraModels);
    const agent: AgentConfig = {
      ...parsed,
      env: { ...userEnv },
      builtin: false,
      disabled: false,
      permissionMode: 'full-trust'
    };
    delete agent.defaultEnv;
    if (Object.keys(userEnv).length > 0) agent.userEnv = userEnv;
    else delete agent.userEnv;
    if (extraModels.length > 0) agent.extraModels = extraModels;
    else delete agent.extraModels;
    if (!agent.model) delete agent.model;
    if (agent.modelTimeout === undefined) delete agent.modelTimeout;
    if (agent.toolTimeout === undefined) delete agent.toolTimeout;
    await this.repos.agents.save(agent);
    return agent;
  }
  private static didAgentRuntimeConfigChange(previous: AgentConfig, next: AgentConfig): boolean {
    if (previous.command !== next.command) return true;
    if (previous.cwd !== next.cwd) return true;
    if (previous.protocol !== next.protocol) return true;
    if ((previous.engine ?? undefined) !== (next.engine ?? undefined)) return true;
    if (JSON.stringify(previous.args ?? []) !== JSON.stringify(next.args ?? [])) return true;
    return !areEnvRecordsEqual(previous.env, next.env);
  }

  private async syncLiveDriverTimeoutsForAgent(agent: AgentConfig): Promise<void> {
    const sessions = await this.repos.sessions.list();
    for (const session of sessions) {
      if (session.agentId !== agent.id || session.archivedAt) continue;
      const liveDriver = this.drivers.get(session.id);
      liveDriver?.updateTimeouts?.({
        timeout: agent.timeout,
        modelTimeout: agent.modelTimeout,
        toolTimeout: agent.toolTimeout
      });
    }
  }

  private async recycleSessionsForAgent(agentId: string): Promise<void> {
    const sessions = await this.repos.sessions.list();
    for (const session of sessions) {
      if (session.agentId !== agentId || session.archivedAt) continue;
      this.replaceEnvSessions.add(session.id);
      this.recentlySwitchedSessions.add(session.id);
      const liveDriver = this.drivers.get(session.id);
      if (liveDriver) {
        if (this.activeTurns.has(session.id)) {
          this.recycleAfterTurn.add(session.id);
        } else {
          await this.evictDriver(session.id, liveDriver, { discardSession: session.engine === 'herder' });
          if (session.engine === 'herder') await this.clearHerderPaneBinding(session);
        }
      } else if (session.engine === 'herder') {
        await this.clearHerderPaneBinding(session);
      }
    }
  }

  private async clearHerderPaneBinding(session: Session): Promise<void> {
    if (session.engine !== 'herder' || !session.engineMeta) return;
    if (!session.engineMeta.paneId && !session.engineMeta.workspaceId && !session.engineMeta.agentName) return;
    const nextMeta: SessionEngineMeta = { ...session.engineMeta };
    delete nextMeta.paneId;
    delete nextMeta.workspaceId;
    delete nextMeta.tabId;
    delete nextMeta.agentName;
    delete nextMeta.blocked;
    delete nextMeta.blockedReason;
    session.engineMeta = nextMeta;
    await this.repos.sessions.saveEngineMeta?.(session.id, nextMeta, now());
  }

  /** 面板全量更新；builtin 标记与 disabled 不接受此接口修改（删除走 deleteAgent）。 */
  async updateAgent(id: string, input: unknown): Promise<AgentConfig> {
    const existing = await this.repos.agents.get(id);
    if (!existing) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${id}`, 404);
    const inputObject = input && typeof input === 'object' && !Array.isArray(input)
      ? input as Record<string, unknown>
      : undefined;
    const candidateInput = inputObject ? { id, ...inputObject } : input;
    const parsed = AgentDockRuntime.parseAgentConfigInput(candidateInput);
    if (parsed.id !== id) throw new RuntimeError('AGENT_ID_IMMUTABLE', 'Agent ID 不可修改', 409);

    const hasExplicitUserEnv = Boolean(inputObject && 'userEnv' in inputObject);
    const hasExplicitEnv = Boolean(inputObject && 'env' in inputObject);
    const defaultEnv = existing.builtin ? { ...(existing.defaultEnv ?? {}) } : {};
    const nextUserEnv = hasExplicitUserEnv
      ? { ...(parsed.userEnv ?? {}) }
      : hasExplicitEnv
        ? (existing.builtin ? diffUserEnvFromEffective(parsed.env, defaultEnv) : { ...parsed.env })
        : {};
    const nextEnv = mergeAgentEnv(defaultEnv, nextUserEnv);

    const extraModels = normalizeAgentExtraModels(parsed.extraModels);
    const agent: AgentConfig = {
      ...parsed,
      ...(existing.builtin && parsed.version === undefined && existing.version !== undefined ? { version: existing.version } : {}),
      ...(existing.builtin && parsed.idleTimeoutMs === undefined && existing.idleTimeoutMs !== undefined ? { idleTimeoutMs: existing.idleTimeoutMs } : {}),
      ...(existing.builtin && parsed.authErrorPattern === undefined && existing.authErrorPattern !== undefined ? { authErrorPattern: existing.authErrorPattern } : {}),
      env: nextEnv,
      builtin: existing.builtin,
      disabled: existing.disabled,
      permissionMode: 'full-trust'
    };
    if (existing.builtin && Object.keys(defaultEnv).length > 0) agent.defaultEnv = defaultEnv;
    else delete agent.defaultEnv;
    if (Object.keys(nextUserEnv).length > 0) agent.userEnv = nextUserEnv;
    else delete agent.userEnv;
    if (extraModels.length > 0) agent.extraModels = extraModels;
    else delete agent.extraModels;
    if (!agent.model) delete agent.model;
    if (agent.modelTimeout === undefined) delete agent.modelTimeout;
    if (agent.toolTimeout === undefined) delete agent.toolTimeout;

    // 当用户显式配置了非空默认 model 且不属于 extraModels，且当前运行时配置（env/command/args/cwd/engine）未变更时，
    // 若已存在可信的已探测模型目录，则校验该模型是否可用，避免将失效模型重新写入持久化配置引发 403 自锁（Issue #150）。
    // 若目录尚未探测、探测失败或网关/环境变量在本次一并修改，则不误伤，交给后续探测与运行期自愈处理。
    const runtimeConfigChanged = AgentDockRuntime.didAgentRuntimeConfigChange(existing, agent);
    if (agent.model && !extraModels.includes(agent.model) && !runtimeConfigChanged) {
      const verifiedModels = await this.resolveVerifiedModelIdsForValidation(agent);
      if (verifiedModels && verifiedModels.length > 0) {
        const matchedWireModel = resolveAdvertisedModelValue(agent.model, verifiedModels);
        if (matchedWireModel) {
          agent.model = matchedWireModel;
        } else {
          const preview = verifiedModels.slice(0, 5).map(formatModelDisplayId).join('、');
          const suffix = verifiedModels.length > 5 ? ` 等共 ${verifiedModels.length} 个` : '';
          throw new RuntimeError(
            'INVALID_MODEL',
            `默认模型「${formatModelDisplayId(agent.model)}」不在当前已探测的可用模型列表中（可用：${preview}${suffix}）。请改选可用模型、将其添加到「额外可选模型」，或清空默认模型以使用运行时默认值。`,
            400
          );
        }
      }
    }

    const timeoutsChanged = existing.timeout !== agent.timeout
      || existing.modelTimeout !== agent.modelTimeout
      || existing.toolTimeout !== agent.toolTimeout;
    await this.repos.agents.save(agent);
    if (runtimeConfigChanged) {
      await this.recycleSessionsForAgent(id);
    } else if (timeoutsChanged) {
      await this.syncLiveDriverTimeoutsForAgent(agent);
    }
    return agent;
  }
  private async resolveVerifiedModelIdsForValidation(agent: AgentConfig): Promise<string[] | undefined> {
    if (this.options.getVerifiedAgentModels) {
      const fromCache = await Promise.resolve(this.options.getVerifiedAgentModels(agent)).catch(() => undefined);
      if (Array.isArray(fromCache) && fromCache.length > 0) return fromCache;
    }
    const liveOptions = await this.getActiveSessionConfigOptions(agent.id).catch(() => undefined);
    if (!Array.isArray(liveOptions) || !liveOptions.length) return undefined;
    const modelOption = liveOptions.find(option => option?.id === 'model' || option?.category === 'model');
    if (!modelOption || !Array.isArray(modelOption.options)) return undefined;
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (entry: any) => {
      if (typeof entry?.value === 'string' && entry.value.trim() && !seen.has(entry.value.trim())) {
        seen.add(entry.value.trim());
        ids.push(entry.value.trim());
      }
    };
    for (const item of modelOption.options) {
      if (typeof item?.value === 'string') add(item);
      else if (Array.isArray(item?.options)) {
        for (const nested of item.options) add(nested);
      }
    }
    return ids.length > 0 ? ids : undefined;
  }
  /** 将单个自定义模型 ID 幂等追加到指定 Agent 的 `extraModels`（不触碰 env 等其余配置）。 */
  async addAgentExtraModel(id: string, modelId: string): Promise<AgentConfig> {
    const existing = await this.repos.agents.get(id);
    if (!existing) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${id}`, 404);
    const trimmed = typeof modelId === 'string' ? modelId.trim() : '';
    if (!isValidAgentExtraModelId(trimmed)) {
      throw new RuntimeError('INVALID_MODEL', '模型 ID 不能为空且不能包含控制字符', 400);
    }
    const nextExtraModels = normalizeAgentExtraModels([...(existing.extraModels ?? []), trimmed]);
    const agent: AgentConfig = {
      ...existing,
      extraModels: nextExtraModels
    };
    await this.repos.agents.save(agent);
    return agent;
  }
  /**
   * 启用/停用 Agent。停用是「保留配置但不让新建会话选它」——store 里存的，不是真删。
   *
   * 单独开一个入口而不是塞进 updateAgent：后者的契约是「面板全量更新，builtin 与 disabled
   * 一律以库内为准」，正是为了让表单提交不能把人锁在外面。启用必须能绕过那条规则，
   * 否则内置 Agent 一旦停用就再也回不来。
   */
  async setAgentDisabled(id: string, disabled: boolean): Promise<AgentConfig> {
    const existing = await this.repos.agents.get(id);
    if (!existing) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${id}`, 404);
    const agent: AgentConfig = { ...existing, disabled };
    await this.repos.agents.save(agent);
    return agent;
  }
  /** 删自定义 agent 为物理删除；删内置 agent 只置 disabled（启动 GC 会复活真删除）。 */
  async deleteAgent(id: string): Promise<{ disabled: boolean }> {
    const existing = await this.repos.agents.get(id);
    if (!existing) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${id}`, 404);
    if (existing.builtin) {
      await this.repos.agents.save({ ...existing, disabled: true });
      return { disabled: true };
    }
    await this.repos.agents.delete(id);
    return { disabled: false };
  }
  // 列表标题按「用户手改的 > Agent 推来的 > 首条 prompt 摘要」三级回退；三者都没有的会话
  // title 缺省（渲染层再退到 Agent 名 / agentId）。composeSessionTitle 是唯一的口径，
  // getSession / listSessions / 事件回调都走它，否则同一会话在不同接口里会显示成两个名字。
  private composeSessionTitle(session: Session, firstPrompt?: string | null) {
    const sig = `${session.customTitle ?? ''}\0${session.agentTitle ?? ''}\0${firstPrompt ?? ''}\0${session.source ?? ''}`;
    const cached = this.sessionTitleCache.get(session.id);
    if (cached && cached.sig === sig) return cached.resolved;
    const resolved = resolveSessionTitle({
      customTitle: session.customTitle,
      agentTitle: session.agentTitle,
      firstPrompt,
      source: session.source
    });
    if (this.sessionTitleCache.size >= 4096) this.sessionTitleCache.clear();
    this.sessionTitleCache.set(session.id, { sig, resolved });
    return resolved;
  }
  async listSessions() {
    const list = await this.repos.sessions.list();
    const firstPrompts = await this.repos.tasks.firstPromptBySessions(list.map(session => session.id));
    return list.map(session => this.withTitle(session, firstPrompts[session.id]));
  }
  /** 轻量会话列表版本号（用于 HTTP ETag / 序列化缓存），未实现时返回 undefined（自动退回无缓存）。 */
  getSessionsVersion(): string | undefined {
    return this.repos.sessions.version?.();
  }
  /** 轻量单会话任务列表版本号（用于 `/api/sessions/:id/tasks` HTTP ETag / 304）。 */
  getTasksVersion(sessionId: string): string | undefined {
    return this.repos.tasks.version?.(sessionId);
  }
  /**
   * `getSession()` 以前只返回裸行、不带标题，于是 `GET /api/sessions/:id` 和列表页
   * 对不上（同一个会话，列表有名字、详情没有）。现在两条路都补上标题，只是详情
   * 需要多查一次该会话的首条 prompt——列表那次是批量查，这里只有一条会话，代价相同量级。
   */
  async getSessionWithTitle(id: string) {
    const session = await this.repos.sessions.get(id);
    if (!session) return undefined;
    const firstPrompts = await this.repos.tasks.firstPromptBySessions([id]);
    return this.withTitle(session, firstPrompts[id]);
  }
  getSession(id: string) { return this.repos.sessions.get(id); }
  /** 置顶/取消置顶一个会话。归档会话只读：不允许再置顶，归档时也会自动清掉。 */
  async setSessionPinned(id: string, pinned: boolean): Promise<Session> {
    const session = await this.repos.sessions.get(id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${id}`, 404);
    if (pinned && session.archivedAt) throw new RuntimeError('SESSION_ARCHIVED', '归档会话不能置顶', 409);
    if (pinned && session.pinnedAt) return this.titledSession(session);
    const pinnedAt = pinned ? now() : null;
    await this.repos.sessions.savePinned(id, pinnedAt);
    return this.titledSession({ ...session, pinnedAt });
  }
  /** 项目视图的持久化列表。路径是否仍然存在由路由层补充，存储里不做文件系统探测。 */
  listProjects(): Promise<ProjectRecord[]> {
    return this.repos.projects.list();
  }
  saveTurnUsage(record: TurnUsageRecord): Promise<boolean> {
    return this.repos.usage.save(record);
  }
  getSessionUsage(sessionId: string): Promise<SessionUsageDetail> {
    return this.repos.usage.getSessionUsage(sessionId);
  }
  getUsageSummary(filter?: UsageQueryFilter): Promise<UsageSummary> {
    return this.repos.usage.summary(filter);
  }
  getUsageBreakdown(groupBy: UsageBreakdownGroup, filter?: UsageQueryFilter, limit?: number): Promise<UsageBreakdown> {
    return this.repos.usage.breakdown(groupBy, filter, limit);
  }
  /**
   * 登记用户导入的项目。路径统一 realpath（`~` 展开、相对路径拒绝、macOS /private 别名归一），
   * 已存在则原样返回并标记 created=false，前端可据此提示「已存在」而不是造出第二条。
   */
  async registerProject(rawPath: unknown, meta?: ProjectMetaPatch): Promise<{ project: ProjectRecord; created: boolean }> {
    const cwd = await resolveProjectPath(rawPath);
    const existing = await this.repos.projects.getByCwd(cwd);
    if (existing) {
      if (meta && this.repos.projects.updateMeta) {
        const updated = await this.repos.projects.updateMeta(existing.id, meta);
        return { project: updated ?? existing, created: false };
      }
      return { project: existing, created: false };
    }
    const time = now();
    const project: ProjectRecord = {
      id: `local:${cwd}`,
      machineId: 'local',
      name: meta?.name?.trim() || basename(cwd) || cwd,
      cwd,
      description: meta?.description?.trim() || null,
      defaultAgentId: meta?.defaultAgentId?.trim() || null,
      autoSummarize: meta?.autoSummarize ?? false,
      pinnedAt: null,
      createdAt: time,
      updatedAt: time
    };
    await this.repos.projects.save(project);
    return { project, created: true };
  }
  async updateProjectMeta(cwd: string, patch: ProjectMetaPatch): Promise<ProjectRecord> {
    let project = await this.repos.projects.getByCwd(cwd);
    if (!project) {
      try {
        const normalized = await resolveProjectPath(cwd);
        project = await this.repos.projects.getByCwd(normalized);
      } catch {
        // 目录可能已移除，保留原查无结果报错
      }
    }
    if (!project) throw new RuntimeError('PROJECT_NOT_FOUND', `项目不存在：${cwd}`, 404);
    if (this.repos.projects.updateMeta) {
      const updated = await this.repos.projects.updateMeta(project.id, patch);
      if (updated) return updated;
    }
    const next: ProjectRecord = {
      ...project,
      ...(patch.name !== undefined ? { name: patch.name?.trim() || basename(project.cwd) || project.cwd } : {}),
      ...(patch.description !== undefined ? { description: patch.description?.trim() || null } : {}),
      ...(patch.defaultAgentId !== undefined ? { defaultAgentId: patch.defaultAgentId?.trim() || null } : {}),
      ...(patch.autoSummarize !== undefined ? { autoSummarize: patch.autoSummarize } : {}),
      updatedAt: now()
    };
    await this.repos.projects.save(next);
    return next;
  }
  /**
   * 项目置顶。先按原样查，查不到再归一化——即使目录已被删除/移走，用户仍能取消置顶，
   * 不会因为「路径不存在」把一个旧置顶项永久钉在列表顶部。
   */
  async setProjectPinned(cwd: string, pinned: boolean): Promise<ProjectRecord> {
    let project = await this.repos.projects.getByCwd(cwd);
    if (!project) {
      const normalized = await resolveProjectPath(cwd);
      project = await this.repos.projects.getByCwd(normalized);
    }
    if (!project) throw new RuntimeError('PROJECT_NOT_FOUND', `项目不存在：${cwd}`, 404);
    const pinnedAt = pinned ? (project.pinnedAt ?? now()) : null;
    await this.repos.projects.setPinned(project.id, pinnedAt);
    return { ...project, pinnedAt, updatedAt: now() };
  }
  /**
   * 从项目列表移除一个工作目录登记（绝不删除本地磁盘文件）。
   * - 先按原样查，查不到再尝试归一化路径——即使目录已被删除或移走，仍能移除已失效的登记项。
   * - 若该项目下仍有未归档的活跃会话：
   *   - 未传 `archiveSessions: true` 时拒绝移除（409），避免误操作或前端侧栏立刻重新冒出该项目；
   *   - 传入 `archiveSessions: true` 时先全量校验所有活跃会话可归档（如当前主会话保护），
   *     全部通过后再逐个归档并删除项目登记，避免出现只归档一半的中间态。
   */
  async removeProject(
    cwd: string,
    options: {
      archiveSessions?: boolean;
      assertSessionArchivable?: (sessionId: string) => Promise<void> | void;
    } = {}
  ): Promise<RemoveProjectResult> {
    // 严格优先精确匹配原始 cwd，绝不对末尾带空白的真实路径做 trim 重定向到另一个项目。
    let project = await this.repos.projects.getByCwd(cwd);
    let targetCwd = project?.cwd ?? cwd;
    const allSessions = await this.repos.sessions.list();
    let activeSessions = allSessions.filter(session => !session.archivedAt && session.cwd === targetCwd);

    if (!project && !activeSessions.length) {
      const stripSlash = stripTrailingProjectSeparators(cwd);
      if (stripSlash !== cwd) {
        project = await this.repos.projects.getByCwd(stripSlash);
        if (project) {
          targetCwd = project.cwd;
          activeSessions = allSessions.filter(session => !session.archivedAt && session.cwd === targetCwd);
        }
      }
    }
    if (!project && !activeSessions.length) {
      try {
        const normalized = await resolveProjectPath(cwd);
        project = await this.repos.projects.getByCwd(normalized);
        if (project) {
          targetCwd = project.cwd;
          activeSessions = allSessions.filter(session => !session.archivedAt && session.cwd === targetCwd);
        }
      } catch {
        // 目录可能已被删除或移动；允许保持未命中并由下方返回 404。
      }
    }
    if (!project && !activeSessions.length) {
      throw new RuntimeError('PROJECT_NOT_FOUND', `项目不存在：${cwd}`, 404);
    }
    if (activeSessions.length && !options.archiveSessions) {
      throw new RuntimeError(
        'PROJECT_HAS_ACTIVE_SESSIONS',
        `项目下还有 ${activeSessions.length} 个未归档会话，请先归档会话或确认一并归档后再移除`,
        409
      );
    }
    const archivedSessions: Session[] = [];
    if (activeSessions.length) {
      // 先全量预检，尽量在产生任何副作用前快速拒绝（例如已包含当前主会话）。
      if (options.assertSessionArchivable) {
        for (const session of activeSessions) {
          await options.assertSessionArchivable(session.id);
        }
      }
      // 逐个归档时在每次 stop 前与最终落库前再次核验主会话保护，防止等待前序会话停止期间身份变化。
      for (const session of activeSessions) {
        try {
          const archived = await this.archive(session.id, {
            ...(options.assertSessionArchivable ? { assertArchivable: options.assertSessionArchivable } : {})
          });
          archivedSessions.push(await this.titledSession(archived));
        } catch (error) {
          if (archivedSessions.length > 0 && error instanceof RuntimeError) {
            throw new RuntimeError(
              error.code,
              `${error.message}（此前已归档 ${archivedSessions.length} 个会话，项目未移除）`,
              error.statusCode
            );
          }
          throw error;
        }
      }
    }
    // 临删除项目登记前再核对一次活跃会话与在途启动，防止并发新建会话后仍把刚刷新的项目登记与置顶删掉。
    const remainingActive = (await this.repos.sessions.list()).filter(
      session => !session.archivedAt && session.cwd === targetCwd
    );
    const inFlightStarts = this.inFlightStartsByCwd.get(targetCwd) ?? 0;
    if (remainingActive.length > 0 || inFlightStarts > 0) {
      const addedCount = remainingActive.length + inFlightStarts;
      const partialNote = archivedSessions.length > 0 ? `（已归档 ${archivedSessions.length} 个会话，项目未移除）` : '';
      throw new RuntimeError(
        'PROJECT_HAS_ACTIVE_SESSIONS',
        `移除期间该项目新增了 ${addedCount} 个活跃会话，已中止移除项目${partialNote}`,
        409
      );
    }
    if (project) {
      await this.repos.projects.delete(project.id);
    }
    return { removed: true, cwd: targetCwd, archivedSessions };
  }
  /** 该会话是否正处于归档流程中（包含等待 stop 完成到写入 archivedAt 的全窗口）。 */
  isArchiving(sessionId: string): boolean {
    return this.inFlightArchives.has(sessionId);
  }
  /**
   * 把算好的标题贴到会话上。三级全空时**不加字段**，而不是加一个空串——
   * `sessionLabel()` 判的是真值，空串和缺字段在渲染层等价，但空串会污染 JSON 输出。
   */
  private withTitle(session: Session, firstPrompt?: string | null): Session {
    const enriched = this.enrichSessionCapabilities(session);
    const resolved = this.composeSessionTitle(enriched, firstPrompt);
    return resolved ? { ...enriched, title: resolved.title, titleSource: resolved.source } : enriched;
  }
  /** 变更会话名后要回给调用方与 SSE 的那一份，字段集必须和 listSessions 一致。 */
  private async titledSession(session: Session): Promise<Session> {
    const firstPrompts = await this.repos.tasks.firstPromptBySessions([session.id]);
    return this.withTitle(session, firstPrompts[session.id]);
  }
  getEvents(id: string, after = 0) { return this.repos.events.list(id, after); }
  /**
   * 逐行惰性迭代原始事件。**服务端流式回放不要用它**：daemon 只有一条 SQLite 连接，
   * 迭代器跨 await 存活期间任何写入都会抛 "database connection is busy"，见 getEventPage。
   * 它留给「自己持有独立连接、且中间不 await」的场景（如 CLI 转录）。
   */
  iterateEvents(id: string, after = 0) { return this.repos.events.iterate(id, after); }
  /**
   * 有界前向分页读原始事件。服务端流式回放（SSE / `/events`）必须走它，不能走 `iterateEvents`：
   * 那条路径会在 await 背压期间把 better-sqlite3 的 statement 挂着，同连接上任何写入都抛
   * "database connection is busy"，把正在跑的轮次判失败。
   */
  getEventPage(id: string, after: number, limit: number) { return this.repos.events.listPage(id, { after, limit }); }
  getCompactedEvents(id: string, after = 0, options?: EventTextTransformOptions) { return this.repos.events.listCompacted(id, after, options); }
  getCompactedTimelineEvents(id: string, after = 0, options?: EventTextTransformOptions) {
    return this.repos.events.listCompactedTimeline
      ? this.repos.events.listCompactedTimeline(id, after, options)
      : this.repos.events.listCompacted(id, after, options);
  }
  async getTimelineEventsPage(id: string, options: TimelinePageOptions, transformOptions?: EventTextTransformOptions): Promise<TimelineEventsPage> {
    if (this.repos.events.listTimelinePage) {
      return this.repos.events.listTimelinePage(id, options, transformOptions);
    }
    const events = await this.getCompactedTimelineEvents(id, 0, transformOptions);
    return {
      events,
      hasMore: false,
      hasMoreBefore: false,
      hasMoreAfter: false,
      oldestSequence: events[0]?.sequence ?? null,
      newestSequence: events[events.length - 1]?.sequence ?? null,
      totalEvents: events.length,
      totalTurns: 0
    };
  }
  async getTurnsIndex(id: string): Promise<SessionTurnsIndex> {
    if (this.repos.events.listTurnsIndex) {
      return this.repos.events.listTurnsIndex(id);
    }
    const maxSeq = await this.repos.events.maxSequence(id);
    const totalEvents = await this.repos.events.countBySession(id);
    return { sessionId: id, totalTurns: 0, totalEvents, latestSequence: maxSeq, turns: [] };
  }
  async getTurnsPreview(id: string, turnIds: string[], options?: EventTextTransformOptions): Promise<SessionTurnPreview[]> {
    if (this.repos.events.getTurnsPreview) {
      return this.repos.events.getTurnsPreview(id, turnIds, options);
    }
    return [];
  }
  getRecentEvents(id: string, limit: number, beforeSequence?: number) { return this.repos.events.listRecent(id, limit, beforeSequence); }
  /** 事件总行数，只给「被截断的读取」标总量用，不读行内容。 */
  countEvents(id: string) { return this.repos.events.countBySession(id); }
  /**
   * 该会话当前最大事件序号（空会话为 0）。全量回放要用它当快照上界：
   * 分页读每次都是新查询，不加上界就会一直追新事件，JSON 响应收不了尾。
   */
  maxEventSequence(id: string) { return this.repos.events.maxSequence(id); }
  /**
   * 按轮次锚点切分会话：每轮的起止序号与过程条数。整个面板只请求一次——
   * 锚点扫描要读该会话的全部 text 事件（重会话实测 184 ms），不能按轮算。
   */
  getTurns(id: string) { return this.repos.events.listTurns(id); }
  /** 取一轮的事件，已合并连续分片（含正文），两端排他且带条数与字节预算。 */
  getTurnEvents(id: string, range: { after: number; before: number; limit: number; maxBytes?: number; transformText?: (text: string) => string }) { return this.repos.events.listCompactedRange(id, range); }
  getTasks(id: string) { return this.repos.tasks.listBySession(id); }
  /**
   * 取某一轮任务的最终输出文本：该 taskId 的 user prompt 之后、最后一次活动（思考 / 工具调用）
   * 之后的最后一条 assistant 文本；严格规则取不到时退化为该轮最后一条 assistant 文本。
   * 整轮没有任何 assistant 文本时返回空串。
   *
   * 判定规则与 task 成败、Web 时间线、飞书卡片共用同一实现（packages/shared/src/turn-outcome.ts）——
   * 否则「平台借 Agent 跑任务」拿到的文本会和界面上标着「最终输出」的那条对不上。
   */
  async getTurnText(sessionId: string, taskId: string): Promise<string> {
    return (await this.readTurnResult(sessionId, taskId)).text;
  }

  /**
   * 读一轮的最终输出与失败原因。两者共用同一份事件切片，避免每轮把整个会话的事件读两遍。
   *
   * 失败原因取自本轮最后一条 error 事件——那是 runTask 判定 task 失败时落库的同一句话
   * （`Agent 未返回最终输出` / `Agent 存在未返回结果的工具调用…`）。调用方需要知道
   * 「为什么没拿到结果」，只回一个 failed 等于让人去翻事件。
   */
  private async readTurnResult(sessionId: string, taskId: string): Promise<{ text: string; error?: string }> {
    const turnEvents = await this.turnEventsFor(sessionId, taskId, this.turnAnchors.get(taskId));
    // 取文本要用 pickFinalAssistantText 而不是自己看最后一条：ACP 按 chunk 推送正文，
    // 这里拿到的是原始事件流，没有经过 Web 时间线 / 飞书卡片那种 compact 折叠。
    const text = pickFinalAssistantText(turnEvents);
    // 倒着扫最后一条 error：findLast 要 ES2023 lib，tsconfig 目标停在 ES2022。
    let message = '';
    for (let index = turnEvents.length - 1; index >= 0 && !message; index--) {
      const event = turnEvents[index]!;
      if (event.type !== 'error') continue;
      const value = (event.data as Record<string, unknown> | undefined)?.message;
      if (typeof value === 'string') message = value;
    }
    return { text, ...(message ? { error: message } : {}) };
  }

  hasQueuedTasks(sessionId: string): boolean {
    return (this.queues.get(sessionId)?.length ?? 0) > 0;
  }

  private async saveState(session: Session, state: Session['state'], error?: string, interruptIntent?: SessionInterruptIntent) {
    this.touch(session.id);
    // 防止旧内存快照（例如 runTask 开头读出的 session）覆盖轮次中通过 setModel / model_fallback 更新后的模型与思考深度。
    const latest = await this.repos.sessions.get(session.id);
    if (latest) {
      session.model = latest.model;
      session.reasoningEffort = latest.reasoningEffort;
      // 防止迟到的状态写入把已归档会话的 archivedAt 覆盖回 null。
      if (latest.archivedAt && !session.archivedAt) {
        session.archivedAt = latest.archivedAt;
      }
      // 防止 driver 回调持有的旧内存快照把较新的 lastMessageAt 覆盖回 null 或旧时间，
      // 避免主会话唤醒/续跑侧边会话后在时间排序下掉回旧位置。
      if (latest.lastMessageAt && (!session.lastMessageAt || latest.lastMessageAt > session.lastMessageAt)) {
        session.lastMessageAt = latest.lastMessageAt;
      }
    }
    session.state = state; session.updatedAt = now(); session.error = error;
    session.interruptIntent = state === 'interrupted' ? interruptIntent : undefined;
    await this.repos.sessions.save(session);
    const status = { state, ...(error ? { error } : {}), ...(state === 'interrupted' && interruptIntent ? { interruptIntent } : {}) };
    await this.emit(session.id, 'status', status);
    this.emitter.emit('status', { sessionId: session.id, ...status, queued: this.hasQueuedTasks(session.id) });
  }

  // A task-level failure (e.g. no final output, a capped turn, or a transient
  // driver error) must not permanently poison a shared session: it should keep
  // accepting future turns and draining its queue. Only hard failures (agent
  // start failure, process exit, explicit stop) leave a session in the
  // `failed` terminal state. When a task fails we return the session to a
  // reusable `idle` state while surfacing the last task error for the UI.
  private async recoverSessionAfterTask(session: Session, error: string) {
    // 从库里重读最新会话态：onExit 等并发路径可能已经把会话标成 failed/stopped，
    // 不能拿 runTask 开头读出来的旧快照把硬终态覆盖回 idle。
    const latest = (await this.repos.sessions.get(session.id)) ?? session;
    if (latest.archivedAt || ['stopped', 'failed'].includes(latest.state)) return;
    this.touch(latest.id);
    latest.state = 'idle'; latest.updatedAt = now(); latest.error = error;
    latest.interruptIntent = undefined;
    session.state = 'idle'; session.updatedAt = latest.updatedAt; session.error = error; session.interruptIntent = undefined;
    await this.repos.sessions.save(latest);
    await this.emit(latest.id, 'status', { state: 'idle', error });
    this.emitter.emit('status', { sessionId: latest.id, state: 'idle', error, queued: this.hasQueuedTasks(latest.id) });
  }

  /** 导入会话的 resume 参数：只有 source='import' 且未被重建丢弃的会话才需要（重）恢复外部 ACP 会话。 */
  private resumeOptions(session: Session): { resumeSessionId?: string } | undefined {
    if (this.resumeDisabledSessions.has(session.id)) return undefined;
    return session.source === 'import' && session.sourceId ? { resumeSessionId: session.sourceId } : undefined;
  }

  /**
   * 把导入的外部历史落成 AgentDock 的轮次：一轮用户提问 + 该轮过程事件 + 一个 completed。
   * 形状与真实轮次对齐（task + role=user 的 text 锚点 + completed），时间线分组、轮次边界、
   * 标题提取都按既有逻辑工作，不需要为导入单开渲染路径。
   */
  private async seedImportedTurns(session: Session, turns: ImportedTurn[]) {
    for (const turn of turns) {
      const stamp = now();
      const task: TaskRecord = { id: makeId('task'), sessionId: session.id, prompt: turn.prompt, finalText: turn.finalText ?? null, status: 'completed', createdAt: stamp, updatedAt: stamp };
      await this.repos.tasks.save(task);
      await this.emit(session.id, 'task', { task });
      await this.emit(session.id, 'text', { text: turn.prompt, role: 'user', taskId: task.id });
      for (const event of turn.events) await this.emit(session.id, event.type, { ...event.data, taskId: task.id });
      await this.emit(session.id, 'completed', { stopReason: 'end_turn' });
    }
    if (turns.length) session.lastMessageAt = now();
  }

  /**
   * 把外部 Agent（如 Codex 桌面端）在导入之后新产生的轮次补进导入会话。
   *
   * 先收掉本会话自己的 driver：它持有外部会话的 writer 锁，不放掉临时连接读不到历史。
   * driver 之后按 resumeOptions 惰性重连，不需要在这里恢复。读到的外部轮次与本地任务按序对齐，
   * 只追加尾部多出来的部分；对不上说明两边各自续写过，合并必然错位，直接拒绝。
   */
  async syncImportedSession(id: string, load: (agent: AgentConfig, session: Session) => Promise<{ replayed: boolean; turns: ImportedTurn[] }>) {
    const { session, driver } = await this.active(id);
    if (session.source !== 'import' || !session.sourceId) throw new RuntimeError('NOT_IMPORTED_SESSION', '只有从外部 Agent 导入的会话才能同步新消息', 409);
    const agent = await this.repos.agents.get(session.agentId);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${session.agentId}`, 404);
    const busy = () => this.activeTurns.has(id) || Boolean(this.queues.get(id)?.length) || this.syncingSessions.has(id);
    if (busy()) throw new RuntimeError('SESSION_BUSY', '会话还有任务在执行，等它结束后再同步', 409);
    this.syncingSessions.add(id);
    try {
      if (driver) {
        try { await driver.stop(); }
        catch { /* 与空闲回收同理：记录文件已被回收即视为已停止。 */ }
        finally { this.releaseSessionMemory(id); }
      }
      const transcript = await load(agent, session);
      if (!transcript.replayed) throw new RuntimeError('IMPORT_UNSUPPORTED', `Agent ${agent.name} 不支持读取历史（ACP session/load），无法同步`, 422);
      // 读历史期间可能有人发了新消息：那一轮已经走 driver 续写外部会话，这份快照就过时了。
      if (this.activeTurns.has(id) || this.queues.get(id)?.length) throw new RuntimeError('SESSION_BUSY', '同步期间会话有新任务开始执行，等它结束后再同步', 409);
      const aligned = alignImportedTurns(await this.repos.tasks.listBySession(id), transcript.turns);
      if (!aligned) throw new RuntimeError('IMPORT_DIVERGED', '外部 Agent 的历史里找不到本会话的部分轮次，无法合并；建议重新导入成新会话', 409);
      const latest = (await this.repos.sessions.get(id)) ?? session;
      await this.seedImportedTurns(latest, aligned.turns);
      if (aligned.turns.length) { latest.updatedAt = now(); await this.repos.sessions.save(latest); }
      return { added: aligned.turns.length, skipped: aligned.skipped };
    } finally {
      this.syncingSessions.delete(id);
    }
  }

  /**
   * 同一会话的事件写入必须串行：序号在入队后才分配，流式合并的定时 flush 也要排在同一条队上，
   * 否则「先算序号、后落库」的两次写入可能交错，把时间线顺序写反。
   */
  private enqueuePersist<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.persistChains.get(sessionId) ?? Promise.resolve();
    // 上一次失败不能卡死后续写入；当前调用的错误仍然通过返回的 promise 抛给调用方。
    const next = previous.then(run, run);
    const settled = next.then(() => undefined, () => undefined);
    this.persistChains.set(sessionId, settled);
    void settled.then(() => { if (this.persistChains.get(sessionId) === settled) this.persistChains.delete(sessionId); });
    return next;
  }

  private static isSequenceConflict(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /UNIQUE constraint failed:\s*events\.session_id,\s*events\.sequence/i.test(message);
  }

  private async currentMaxSequence(sessionId: string): Promise<number> {
    if (typeof this.repos.events.maxSequence === 'function') return this.repos.events.maxSequence(sessionId);
    return (await this.repos.events.listRecent(sessionId, 1)).at(-1)?.sequence ?? 0;
  }

  private async appendEvent(sessionId: string, type: EventType, data: any, raw?: string) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const base = attempt === 0
        ? (this.sequences.get(sessionId) ?? await this.currentMaxSequence(sessionId))
        : await this.currentMaxSequence(sessionId);
      const sequence = base + 1;
      const event: AgentEvent = { id: makeId('evt'), sessionId, sequence, type, timestamp: now(), data, ...(raw ? { raw } : {}) };
      try {
        await this.repos.events.append(event);
        this.sequences.set(sessionId, sequence);
        this.emitter.emit(`session:${sessionId}`, event);
        return event;
      } catch (error) {
        if (!AgentDockRuntime.isSequenceConflict(error) || attempt === 3) throw error;
      }
    }
    throw new RuntimeError('EVENT_NOT_PERSISTED', '事件写入序号冲突重试耗尽', 500);
  }

  /**
   * 流式 text/thinking 分片先按「同类型 + 同附加字段」攒成一段，撞到字节阈值或 250ms 定时器
   * 再作为一条完整事件落库并派发。其它事件会先把攒着的尾巴 flush 掉，保证顺序不跨事件类型。
   * 返回 undefined 表示这一段还在缓冲里，调用方不需要等它（实时订阅拿到的是 flush 后的整段）。
   */
  private emit(sessionId: string, type: EventType, data: any, raw?: string): Promise<AgentEvent | undefined> {
    return this.enqueuePersist(sessionId, async () => {
      const delta = { type, data, raw };
      if (!isCoalescableStreamDelta(delta)) {
        await this.streamCoalescer.flush(sessionId);
        return this.appendEvent(sessionId, type, data, raw);
      }
      return this.streamCoalescer.write(sessionId, delta);
    });
  }

  /** 把当前缓冲的流式尾巴落库。读本轮终态/最终输出之前必须调用。 */
  private flushStream(sessionId: string) {
    return this.enqueuePersist(sessionId, () => this.streamCoalescer.flush(sessionId)).then(() => undefined);
  }

  private async saveTask(task: TaskRecord, status = task.status) {
    task.status = status; task.updatedAt = now();
    await this.repos.tasks.save(task);
    await this.emit(task.sessionId, 'task', { task: { ...task } });
  }

  subscribe(sessionId: string, listener: (event: AgentEvent) => void) {
    const name = `session:${sessionId}`; this.emitter.on(name, listener);
    return () => this.emitter.off(name, listener);
  }

  /**
   * 订阅所有会话的状态变化。督办器靠它即时发现「等权限 / 轮次结束 / 失败」，
   * 不必轮询整个会话列表；30 秒扫描只做补漏和时间条件。
   */
  onStatus(listener: (event: { sessionId: string; state: Session['state']; error?: string; interruptIntent?: SessionInterruptIntent; queued?: boolean }) => void) {
    const name = 'status';
    this.emitter.on(name, listener);
    return () => this.emitter.off(name, listener);
  }

  /**
   * 订阅所有会话的高层轮次事件（完成 / 失败 / 等待审批 / 打断）。
   * 相比底层 status 事件，直接携带 taskId / taskOrigin / durationMs / summary / interruptIntent，
   * 避免通知系统从状态机反向猜测。
   */
  onTurnEvent(listener: (event: RuntimeTurnEvent) => void) {
    const name = 'turn';
    this.emitter.on(name, listener);
    return () => this.emitter.off(name, listener);
  }

  /**
   * 订阅所有会话的轮次开始事件（task 进入 running 后立即触发），
   * 供飞书绑定群全轮次实时同步挂载流式卡片更新，无需轮询。
   */
  onTurnStart(listener: (event: RuntimeTurnStartedEvent) => void) {
    const name = 'turn_start';
    this.emitter.on(name, listener);
    return () => this.emitter.off(name, listener);
  }

  private emitTurnStart(session: Session, task: TaskRecord) {
    if (this.emitter.listenerCount('turn_start') <= 0) return;
    const event: RuntimeTurnStartedEvent = {
      sessionId: session.id,
      taskId: task.id,
      prompt: task.prompt,
      agentId: session.agentId,
      ...(session.source ? { sessionSource: session.source } : {}),
      ...(session.sourceId ? { sessionSourceId: session.sourceId } : {}),
      ...(task.origin ? { taskOrigin: task.origin } : {}),
      timestamp: now()
    };
    this.emitter.emit('turn_start', event);
  }

  /**
   * 订阅所有会话的轻量实时活动摘要（工具步 / 权限请求 / 思考 / 文本片段），
   * 供 BoardLiveHub 节流投影至全局单连接看板 SSE，避免为每张卡片各自建立会话流。
   */
  onActivity(listener: (event: RuntimeActivityEvent) => void) {
    const name = 'activity';
    this.emitter.on(name, listener);
    return () => this.emitter.off(name, listener);
  }

  private emitActivity(event: RuntimeActivityEvent) {
    if (this.emitter.listenerCount('activity') > 0) {
      this.emitter.emit('activity', event);
    }
  }

  private async emitTurnEvent(
    session: Session,
    input: {
      kind: TurnEventKind;
      taskId?: string;
      taskOrigin?: string;
      interruptIntent?: SessionInterruptIntent;
      durationMs?: number;
      summary?: string;
      error?: string;
    }
  ) {
    let titled: Session = session;
    try {
      titled = await this.titledSession(session);
    } catch { /* 读取首条 prompt 失败时不阻断通知分发 */ }
    const event: RuntimeTurnEvent = {
      id: makeId('tevt'),
      kind: input.kind,
      sessionId: session.id,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      agentId: session.agentId,
      ...(titled.title ? { sessionTitle: titled.title } : {}),
      ...(session.source ? { sessionSource: session.source } : {}),
      ...(session.sourceId ? { sessionSourceId: session.sourceId } : {}),
      ...(input.taskOrigin ? { taskOrigin: input.taskOrigin } : {}),
      ...(input.interruptIntent ? { interruptIntent: input.interruptIntent } : {}),
      ...(input.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(input.durationMs)) } : {}),
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.error ? { error: input.error } : {}),
      timestamp: now()
    };
    this.emitter.emit('turn', event);
  }

  private async settleHerderBlockedPermissions(
    sessionId: string,
    status: 'approved' | 'rejected',
    resolvedVia: string,
    onlyTaskId?: string
  ): Promise<void> {
    for (const [key, perm] of [...this.permissions.entries()]) {
      const ext = perm as PermissionRequestData & { source?: string; taskId?: string };
      if (!key.startsWith(`${sessionId}:`) || ext.source !== 'herder_blocked') continue;
      if (onlyTaskId && ext.taskId && ext.taskId !== onlyTaskId) continue;
      const updated = { ...perm, status, resolvedVia };
      this.permissions.delete(key);
      await this.repos.artifacts.savePermission(sessionId, updated);
      await this.emit(sessionId, 'permission_request', updated);
    }
  }

  private async consume(session: Session, event: RuntimeDriverEvent) {
    this.touch(session.id);
    if (event.type === 'engine_meta') {
      const incoming = (event.data && typeof event.data === 'object' ? event.data : {}) as SessionEngineMeta;
      const merged: SessionEngineMeta = { ...(session.engineMeta ?? {}), ...incoming };
      for (const [key, value] of Object.entries(incoming)) {
        if (value === undefined) delete (merged as Record<string, unknown>)[key];
      }
      session.engineMeta = merged;
      const engineId: ExecutionEngineId = isExecutionEngineId(session.engine) ? session.engine : DEFAULT_EXECUTION_ENGINE;
      session.engineCapabilities = resolveEngineCapabilities(engineId, merged, {
        agentId: session.agentId,
        ...(session.sshHost ? { sshHost: session.sshHost } : {})
      });
      await this.repos.sessions.saveEngineMeta?.(session.id, merged, now());
      if (merged.blocked && session.state === 'thinking') {
        await this.saveState(session, 'waiting_for_permission');
      } else if (!merged.blocked) {
        // Resolve any pending herder_blocked permission card when unblocked externally (e.g. via Live Terminal).
        // If the turn was interrupted/stopped, mark it rejected/interrupted rather than falsely claiming "Handled in Live Terminal".
        const wasInterrupted = this.interruptedTurns.has(session.id)
          || session.state === 'interrupting'
          || session.state === 'interrupted';
        await this.settleHerderBlockedPermissions(
          session.id,
          wasInterrupted ? 'rejected' : 'approved',
          wasInterrupted ? 'interrupted' : 'terminal'
        );
        if (session.state === 'waiting_for_permission') {
          await this.saveState(session, this.activeTurns.has(session.id) ? 'thinking' : 'idle');
        }
      }
      if ((event as { silent?: boolean }).silent) {
        return;
      }
      await this.emit(session.id, 'status', {
        state: session.state,
        engine: engineId,
        engineMeta: merged,
        engineCapabilities: session.engineCapabilities
      });
      return;
    }
    // Driver completion closes its stream; Runtime emits the single canonical
    // completed event after task persistence succeeds. Capture the real ACP
    // stopReason here so runTask can distinguish cancelled / truncated turns
    // from clean end_turn completions.
    if (event.type === 'completed') {
      if (typeof event.data?.stopReason === 'string') this.driverStopReasons.set(session.id, event.data.stopReason);
      return;
    }
    // 会话名变更只更新会话字段，不进时间线：它是元数据，不是对话内容，
    // 在轨迹里留一条「标题更新」只会干扰阅读。因此这里提前返回，不走下面的 emit。
    if (event.type === 'session_title') {
      await this.setAgentTitle(session, typeof event.data?.title === 'string' ? event.data.title : undefined);
      return;
    }
    // 单轮真实消耗：落入 turn_usage 表，并向当前会话广播一条轻量 status 事件供前端实时刷新 TPS / 累计消耗。
    if (event.type === 'turn_usage') {
      const d = event.data ?? {};
      const inputTokens = Number(d.inputTokens ?? 0);
      const outputTokens = Number(d.outputTokens ?? 0);
      const cacheReadTokens = Number(d.cacheReadTokens ?? 0);
      const cacheWriteTokens = Number(d.cacheWriteTokens ?? 0);
      const thoughtTokens = Number(d.thoughtTokens ?? 0);
      const totalTokens = Number(d.totalTokens ?? (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + thoughtTokens));
      if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
        const taskId = this.activeTasks.get(session.id)?.id ?? null;
        const generationMs = typeof d.generationMs === 'number' && Number.isFinite(d.generationMs) && d.generationMs > 0 ? Math.round(d.generationMs) : null;
        const durationMs = typeof d.durationMs === 'number' && Number.isFinite(d.durationMs) && d.durationMs > 0 ? Math.round(d.durationMs) : null;
        const ttftMs = typeof d.ttftMs === 'number' && Number.isFinite(d.ttftMs) && d.ttftMs >= 0 ? Math.round(d.ttftMs) : null;
        const costUsd = typeof d.costUsd === 'number' && Number.isFinite(d.costUsd) && d.costUsd >= 0 ? d.costUsd : null;
        await this.repos.usage.save({
          id: makeId('tu'),
          sessionId: session.id,
          taskId,
          requestId: typeof d.requestId === 'string' && d.requestId.trim() ? d.requestId.trim() : null,
          agentId: session.agentId,
          cwd: session.cwd,
          model: session.model ?? null,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          thoughtTokens,
          totalTokens,
          costUsd,
          durationMs,
          generationMs,
          ttftMs,
          source: typeof d.source === 'string' && d.source.trim()
            ? d.source.trim()
            : session.engine === 'herder' ? 'herder-sidecar' : 'acp',
          createdAt: now()
        });
        await this.emit(session.id, 'status', {
          state: 'turn_usage',
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          thoughtTokens,
          totalTokens,
          ...(costUsd !== null ? { costUsd } : {}),
          ...(durationMs !== null ? { durationMs } : {}),
          ...(generationMs !== null ? { generationMs } : {}),
          ...(ttftMs !== null ? { ttftMs } : {})
        });
      }
      return;
    }
    let data = event.data;
    if (event.type === 'tool_call' || event.type === 'tool_result') {
      const completed = data.status === 'completed' || data.status === 'failed';
      const carriedOver = this.trackToolCall(session.id, data.id, completed);
      data = { ...data, startedAt: data.startedAt ?? now(), ...(completed ? { completedAt: data.completedAt ?? now() } : {}), ...(carriedOver ? { carriedOver: true } : {}) };
      await this.repos.artifacts.saveToolCall(session.id, data);
      // 更早轮次的后台进程推进度，不代表这一轮在跑工具：不拨会话状态，免得每条进度都切一次 running_tool。
      if (!carriedOver) {
        await this.saveState(session, completed ? 'thinking' : 'running_tool');
        if (completed) {
          let tracker = this.toolFailureTrackers.get(session.id);
          if (!tracker) {
            tracker = new ConsecutiveToolFailureTracker();
            this.toolFailureTrackers.set(session.id, tracker);
          }
          const alert = tracker.recordToolResult({
            status: data.status,
            name: data.name,
            output: data.output
          });
          if (alert) {
            await this.emit(session.id, 'status', {
              state: 'tool_failure_loop',
              failureKind: alert.failureKind,
              consecutiveCount: alert.consecutiveCount,
              sampleError: alert.sampleError,
              ...(alert.toolName ? { toolName: alert.toolName } : {})
            });
          }
        }
      }
      this.emitActivity({
        sessionId: session.id,
        kind: event.type,
        state: session.state,
        toolName: typeof data.name === 'string' ? data.name : undefined,
        toolInput: data.input,
        toolStatus: data.status,
        timestamp: now()
      });
    } else if (event.type === 'thinking') {
      if (session.state !== 'thinking') await this.saveState(session, 'thinking');
      this.emitActivity({ sessionId: session.id, kind: 'thinking', state: session.state, timestamp: now() });
    } else if (event.type === 'text' && data?.role !== 'user' && typeof data?.text === 'string' && data.text.trim()) {
      this.emitActivity({
        sessionId: session.id,
        kind: 'text',
        state: session.state,
        textPreview: data.text.trim().slice(0, 140),
        timestamp: now()
      });
    } else if (event.type === 'permission_request') {
      const permKey = this.permissionKey(session.id, data.id);
      const existingPending = this.permissions.get(permKey);
      const activeTask = this.activeTasks.get(session.id);
      const existingTaskId = (existingPending as (PermissionRequestData & { taskId?: string }) | undefined)?.taskId;
      const resolvedTaskId = typeof data.taskId === 'string' && data.taskId
        ? data.taskId
        : (existingTaskId ?? activeTask?.id);
      data = {
        ...(existingPending ?? {}),
        ...data,
        status: data.status ?? 'pending',
        ...(resolvedTaskId ? { taskId: resolvedTaskId } : {})
      };
      if (data.status === 'pending') {
        const alreadyPending = Boolean(existingPending);
        this.permissions.set(permKey, data);
        if (!alreadyPending) {
          await this.saveState(session, 'waiting_for_permission');
          const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : '等待权限确认';
          this.emitActivity({
            sessionId: session.id,
            kind: 'permission_request',
            state: 'waiting_for_permission',
            permissionTitle: title,
            timestamp: now()
          });
          await this.emitTurnEvent(session, {
            kind: 'waiting_approval',
            taskId: activeTask?.id,
            taskOrigin: activeTask?.origin ?? undefined,
            summary: title
          });
        }
      }
      await this.repos.artifacts.savePermission(session.id, data);
    } else if (event.type === 'status' && data?.state === 'model_fallback') {
      const nextModel = typeof data.fallbackModel === 'string' && data.fallbackModel.trim()
        ? data.fallbackModel.trim()
        : undefined;
      const rejectedModel = typeof data.rejectedModel === 'string' && data.rejectedModel.trim()
        ? data.rejectedModel.trim()
        : undefined;
      const latest = (await this.repos.sessions.get(session.id)) ?? session;
      latest.model = nextModel;
      latest.updatedAt = now();
      session.model = nextModel;
      session.updatedAt = latest.updatedAt;
      await this.repos.sessions.save(latest);
      let agentModelPersisted: { updated: true; model: string | null } | undefined;
      // 仅当本地会话触发的回退命中了当前持久化在 Agent 配置上的失效默认 model 时，才回写或清空 agent.model，
      // 避免下次新建会话重复撞 403 自锁；绝不把某条会话临时指定的无效 session.model 或远端 SSH 会话的回退污染全局配置。
      if (!session.sshHost && rejectedModel && rejectedModel !== '(unknown)') {
        const storedAgent = await this.repos.agents.get(session.agentId);
        const persistedAgentModel = storedAgent?.model?.trim() || undefined;
        if (storedAgent && persistedAgentModel === rejectedModel && nextModel !== persistedAgentModel) {
          const updatedAgent: AgentConfig = { ...storedAgent };
          if (nextModel) updatedAgent.model = nextModel;
          else delete updatedAgent.model;
          await this.repos.agents.save(updatedAgent);
          this.options.onAgentConfigChanged?.(storedAgent.id);
          agentModelPersisted = { updated: true, model: nextModel ?? null };
        }
      }
      data = {
        ...data,
        model: nextModel ?? null,
        ...(agentModelPersisted ? { agentModelUpdated: true, agentModel: agentModelPersisted.model } : {})
      };
    } else if (event.type === 'status' && data?.state === 'reasoning_effort_fallback') {
      const latest = (await this.repos.sessions.get(session.id)) ?? session;
      latest.reasoningEffort = undefined;
      latest.updatedAt = now();
      session.reasoningEffort = undefined;
      session.updatedAt = latest.updatedAt;
      await this.repos.sessions.save(latest);
      data = { ...data, reasoningEffort: null };
    } else if (event.type === 'status' && data?.state === 'fast_mode_fallback') {
      const latest = (await this.repos.sessions.get(session.id)) ?? session;
      latest.fastMode = false;
      latest.updatedAt = now();
      session.fastMode = false;
      session.updatedAt = latest.updatedAt;
      await this.repos.sessions.save(latest);
      data = { ...data, fastMode: false };
    } else if (event.type === 'error') {
      await this.repos.artifacts.saveError(session.id, data.message, data.detail);
      // Error events emitted during a turn describe that task. runTask owns the
      // terminal task outcome and returns a reusable shared Session to idle.
      // Outside an active turn the same event is a driver-level hard failure.
      if (!this.activeTurns.has(session.id)) {
        await this.saveState(session, 'failed', data.message);
        await this.emitTurnEvent(session, { kind: 'failed', error: typeof data.message === 'string' ? data.message : 'Agent 运行异常' });
      }
    }
    await this.emit(session.id, event.type, data, event.raw);
  }

  private createExitHandler(session: Session, getDriver: () => AgentDriver | undefined) {
    return (code: number | null) => {
      const driver = getDriver();
      if (code && driver && this.drivers.get(session.id) === driver) this.drivers.delete(session.id);
      if (code && session.state !== 'stopped' && !this.interruptedTurns.has(session.id) && !this.hardInterrupts.has(session.id)) {
        const exitMessage = `Agent exited with code ${code}`;
        void this.saveState(session, 'failed', exitMessage)
          .then(() => this.emit(session.id, 'error', { message: exitMessage }))
          .then(() => this.emitTurnEvent(session, { kind: 'failed', error: exitMessage }))
          .then(() => { if (!this.activeTurns.has(session.id)) return this.failRemainingQueue(session.id); })
          .catch(() => undefined);
      }
    };
  }

  private pruneRecentSessionCreates(ttlMs = 5 * 60_000): void {
    const cutoff = Date.now() - ttlMs;
    for (const [key, entry] of this.recentSessionCreates) {
      if (!entry.pending && entry.at < cutoff) this.recentSessionCreates.delete(key);
    }
  }

  private removeRecentSessionCreateBySessionId(sessionId: string): void {
    for (const [key, entry] of this.recentSessionCreates) {
      if (entry.sessionId === sessionId) this.recentSessionCreates.delete(key);
    }
  }

  private async startDriverWithSignal(sessionId: string, driver: AgentDriver, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409);
    }
    const startPromise = driver.start();
    let aborted = false;
    // 确保中止后迟到的 driver.start() 无论成功或失败都不会遗留活进程或未处理 rejection。
    void startPromise.then(
      () => {
        if (aborted) {
          if (this.drivers.get(sessionId) === driver) this.drivers.delete(sessionId);
          void driver.stop({ discardSession: true }).catch(() => undefined);
        }
      },
      () => { /* 正常路径由下方监听接管；已中止时静默吸收迟到错误 */ }
    );
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        aborted = true;
        this.hardInterrupts.add(sessionId);
        if (this.drivers.get(sessionId) === driver) this.drivers.delete(sessionId);
        void driver.stop({ discardSession: true }).catch(() => undefined);
        reject(new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      startPromise.then(
        () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        error => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(error);
        }
      );
    });
  }

  /** 带客户端断连 / 超时取消信号的建会话入口，供 HTTP 路由在不破坏单参 mock 的前提下透传取消。 */
  async startWithSignal(input: StartSessionInput, signal: AbortSignal): Promise<Session> {
    return this.start(input, { signal });
  }

  async start(input: StartSessionInput, options?: { signal?: AbortSignal }): Promise<Session> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409);
    }
    const idempotencyKey = input.idempotencyKey?.trim() || undefined;
    if (idempotencyKey) {
      this.pruneRecentSessionCreates();
      const seen = this.recentSessionCreates.get(idempotencyKey);
      if (seen?.pending) {
        if (!signal) return await seen.pending;
        return await new Promise<Session>((resolve, reject) => {
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            reject(new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409));
          };
          if (signal.aborted) { onAbort(); return; }
          signal.addEventListener('abort', onAbort, { once: true });
          seen.pending!.then(
            res => { if (!settled) { settled = true; signal.removeEventListener('abort', onAbort); resolve(res); } },
            err => { if (!settled) { settled = true; signal.removeEventListener('abort', onAbort); reject(err); } }
          );
        });
      }
      if (seen?.sessionId) {
        const existing = await this.repos.sessions.get(seen.sessionId);
        if (existing && !existing.archivedAt && existing.state !== 'stopped' && existing.state !== 'failed') {
          const titled = await this.getSessionWithTitle(existing.id).catch(() => existing);
          return this.enrichSessionCapabilities(titled ?? existing);
        }
        this.recentSessionCreates.delete(idempotencyKey);
      }
      const keyAbortController = new AbortController();
      const onCallerAbort = () => keyAbortController.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) {
          throw new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409);
        }
        signal.addEventListener('abort', onCallerAbort, { once: true });
      }
      const pending = this.startSessionInternal(input, keyAbortController.signal);
      const entry = { at: Date.now(), pending, abortController: keyAbortController, sessionId: undefined as string | undefined };
      this.recentSessionCreates.set(idempotencyKey, entry);
      try {
        const created = await pending;
        if (keyAbortController.signal.aborted) {
          await this.discardOrphanSession(created.id).catch(() => undefined);
          if (this.recentSessionCreates.get(idempotencyKey) === entry) {
            this.recentSessionCreates.delete(idempotencyKey);
          }
          throw new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409);
        }
        this.recentSessionCreates.set(idempotencyKey, { at: Date.now(), sessionId: created.id });
        return created;
      } catch (error) {
        if (this.recentSessionCreates.get(idempotencyKey) === entry) {
          this.recentSessionCreates.delete(idempotencyKey);
        }
        throw error;
      } finally {
        signal?.removeEventListener('abort', onCallerAbort);
      }
    }
    return this.startSessionInternal(input, signal);
  }

  private async startSessionInternal(input: StartSessionInput, signal?: AbortSignal): Promise<Session> {
    if (signal?.aborted) {
      throw new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409);
    }
    const agent = await this.repos.agents.get(input.agentId);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${input.agentId}`, 404);
    if (agent.disabled) throw new RuntimeError('AGENT_DISABLED', `Agent 已停用：${input.agentId}`, 409);
    const engineSettings = await this.getExecutionEngineSettings();
    // 三级继承：新建会话显式指定 > Agent 级覆写 > 全局默认（SSH 远程导入若未显式指定则固定走 acpx）。
    const resolvedEngineId: ExecutionEngineId = (input.sshHost || input.resumeSessionId) && !input.engine
      ? 'acpx'
      : resolveEffectiveEngine({
          sessionEngine: input.engine,
          agentEngine: agent.engine,
          defaultEngine: engineSettings.defaultEngine
        });
    const engine = this.engineRegistry.require(resolvedEngineId);
    // systemPrompt 允许按会话覆盖：注入的上下文走 ACP system prompt（或 Herdr CLI flag / 首轮前置块），不落成用户消息。
    const configured = { ...agent, cwd: input.cwd ?? agent.cwd ?? process.cwd(), model: input.model ?? agent.model, reasoningEffort: input.reasoningEffort ?? agent.reasoningEffort, ...(typeof (input.fastMode ?? agent.fastMode) === 'boolean' ? { fastMode: input.fastMode ?? agent.fastMode } : {}), systemPrompt: input.systemPrompt ?? agent.systemPrompt, permissionMode: 'full-trust' as const };
    const capability = engine.probe(configured, {
      acpxCommand: this.options.acpxCommand,
      settings: engineSettings,
      sshHost: input.sshHost,
      customProbe: this.options.probe
    });
    if (!capability.available) throw new RuntimeError('AGENT_UNAVAILABLE', capability.detail ?? 'Agent unavailable', 503);
    const initialOutputPlugins = normalizeSessionOutputPlugins(input.outputPlugins, input.askUserQuestionEnabled);
    const initialAskEnabled = typeof initialOutputPlugins[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID] === 'boolean'
      ? initialOutputPlugins[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]
      : null;
    const session: Session = {
      id: makeId('ses'),
      agentId: agent.id,
      state: 'created',
      cwd: configured.cwd!,
      model: configured.model,
      reasoningEffort: configured.reasoningEffort,
      ...(typeof configured.fastMode === 'boolean' ? { fastMode: configured.fastMode } : {}),
      permissionMode: configured.permissionMode,
      source: input.source,
      sourceId: input.sourceId,
      ...(input.sshHost ? { sshHost: input.sshHost } : {}),
      askUserQuestionEnabled: initialAskEnabled,
      ...(Object.keys(initialOutputPlugins).length ? { outputPlugins: initialOutputPlugins } : {}),
      ...(isSessionOrchestratorMode(input.orchestratorMode) ? { orchestratorMode: input.orchestratorMode } : {}),
      orchestrationDepth: typeof input.orchestrationDepth === 'number' && Number.isInteger(input.orchestrationDepth) && input.orchestrationDepth >= 0 ? input.orchestrationDepth : 0,
      ...(typeof input.orchestratorMaxDepth === 'number' && Number.isInteger(input.orchestratorMaxDepth) && input.orchestratorMaxDepth >= 0 ? { orchestratorMaxDepth: input.orchestratorMaxDepth } : {}),
      protocol: capability.protocol,
      engine: resolvedEngineId,
      engineCapabilities: engine.resolveCapabilities(undefined, agent.id, input.sshHost),
      runId: makeId('run'),
      createdAt: now(),
      updatedAt: now(),
      systemPrompt: configured.systemPrompt
    };
    // 覆盖整个同步启动过程（含 createSystemPrompt 与非 deferStart 的 driver.start），
    // 防止 removeProject 在启动半程看到活跃会话为 0 而提前删掉项目登记。
    this.inFlightStartsByCwd.set(session.cwd, (this.inFlightStartsByCwd.get(session.cwd) ?? 0) + 1);
    try {
      // 统一经由 createSystemPrompt 拼装（附带 hasExplicitSystemPrompt 标记）：
      // 主会话等显式传入 systemPrompt 的交互会话可按需常驻运行时与已启用的输出插件协议，
      // 非交互专用会话（router / lark-avatar 等）由回调按需返回原值或 undefined 保留调用方提示词。
      if (this.options.createSystemPrompt) {
        const resolved = await this.options.createSystemPrompt(session, { hasExplicitSystemPrompt: Boolean(input.systemPrompt) });
        if (resolved !== undefined) session.systemPrompt = resolved;
      }
      await this.repos.projects.ensure(session.cwd);
      await this.repos.sessions.save(session);
      const normalizedTitle = input.title?.replace(/\s+/g, ' ').trim().slice(0, 120) || undefined;
      if (normalizedTitle) {
        await this.repos.sessions.saveTitles(session.id, { customTitle: normalizedTitle, updatedAt: session.updatedAt });
        session.customTitle = normalizedTitle;
        session.title = normalizedTitle;
        session.titleSource = 'user';
      }
      // 导入历史必须先于任何状态事件落库：时间线按 sequence 排序，先写历史才能让「过去」
      // 出现在「正在启动」之前。这里不 emit status，交给下面正常的启动流程。
      if (input.importTurns?.length) await this.seedImportedTurns(session, input.importTurns);
      if (signal?.aborted) {
        await this.discardOrphanSession(session.id).catch(() => { this.releaseSessionMemory(session.id); });
        throw new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409);
      }
      await this.saveState(session, 'starting');
      const configuredForSession = this.configureAgentForSession(configured, session);
      let driver: AgentDriver | undefined;
      driver = this.createDriverForSession(
        configuredForSession,
        session,
        capability.protocol,
        engineSettings,
        this.createExitHandler(session, () => driver),
        input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : undefined
      );
      if (input.deferStart) {
        const bootingDriver = driver;
        const entry = {
          driver: bootingDriver,
          aborted: false,
          promise: undefined as unknown as Promise<AgentDriver>
        };
        const promise = (async (): Promise<AgentDriver> => {
          try {
            await bootingDriver.start();
            const latestBeforeReady = await this.repos.sessions.get(session.id);
            if (entry.aborted || this.hardInterrupts.has(session.id) || this.inFlightArchives.has(session.id) || latestBeforeReady?.archivedAt || this.shuttingDown) {
              try { await bootingDriver.stop({ discardSession: true }); } catch { /* ignore */ }
              throw new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409);
            }
            await this.flushDriverEvents(session.id);
            this.drivers.set(session.id, bootingDriver);
            this.touch(session.id);
            await this.recordDriverFingerprint(session.id, configuredForSession);
            const latest = (await this.repos.sessions.get(session.id)) ?? session;
            if (!latest.archivedAt && !this.activeTurns.has(session.id)) {
              await this.flushPendingRuntimeConfig(session.id, latest, bootingDriver, true);
              if (latest.state === 'starting') {
                await this.saveState(latest, 'idle');
              }
            }
            return bootingDriver;
          }
          catch (error) {
            if (this.drivers.get(session.id) === bootingDriver) {
              this.drivers.delete(session.id);
              this.driverFingerprints.delete(session.id);
            }
            if (!entry.aborted) {
              try { await bootingDriver.stop({ discardSession: true }); } catch { /* Preserve the startup error. */ }
            }
            // 若当前已有活跃/排队任务，由 runTask 统一落 error 事件与状态，避免重复写两条错误。
            if (!entry.aborted && !this.shuttingDown && !this.activeTurns.has(session.id) && !this.hasQueuedTasks(session.id)) {
              const detail = session.engine === 'herder'
                ? (error instanceof Error ? error.message : String(error))
                : describeAcpError(error);
              const message = `连接 Agent 失败：${detail}`;
              await this.repos.artifacts.saveError(session.id, message).catch(() => undefined);
              const latest = (await this.repos.sessions.get(session.id)) ?? session;
              if (!latest.archivedAt && latest.state !== 'stopped' && latest.state !== 'interrupted') {
                await this.saveState(latest, 'failed', message).catch(() => undefined);
              }
              await this.emit(session.id, 'error', { message }).catch(() => undefined);
            }
            throw error;
          }
          finally {
            if (this.pendingStarts.get(session.id) === entry) {
              this.pendingStarts.delete(session.id);
            }
          }
        })();
        // 防止调用方尚未接入 runTask 就触发未处理 rejection。
        void promise.catch(() => undefined);
        entry.promise = promise;
        this.pendingStarts.set(session.id, entry);
        if (signal?.aborted) {
          await this.discardOrphanSession(session.id).catch(() => { this.releaseSessionMemory(session.id); });
          throw new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409);
        }
        return this.enrichSessionCapabilities(session);
      }
      this.drivers.set(session.id, driver);
      try {
        if (signal) {
          await this.startDriverWithSignal(session.id, driver, signal);
        } else {
          await driver.start();
        }
        const latestAfterStart = await this.repos.sessions.get(session.id);
        if (signal?.aborted || this.hardInterrupts.has(session.id) || this.inFlightArchives.has(session.id) || latestAfterStart?.archivedAt || this.shuttingDown) {
          if (this.drivers.get(session.id) === driver) this.drivers.delete(session.id);
          try { await driver.stop({ discardSession: true }); } catch { /* ignore */ }
          throw new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409);
        }
        await this.flushDriverEvents(session.id);
        this.touch(session.id);
        await this.recordDriverFingerprint(session.id, configuredForSession);
        if (session.state !== 'waiting_for_permission') {
          await this.saveState(session, 'idle');
        }
        if (signal?.aborted) {
          throw new RuntimeError('START_ABORTED', 'Session startup was cancelled', 409);
        }
        return this.enrichSessionCapabilities(session);
      }
      catch (error) {
        if (error instanceof RuntimeError && error.code === 'START_ABORTED') {
          if (signal?.aborted) {
            // 客户端断连/超时取消了尚未交付的建会话请求：彻底回收空壳会话，防止远端遗留无标题 idle 孤儿。
            await this.discardOrphanSession(session.id).catch(() => {
              this.releaseSessionMemory(session.id);
            });
          } else {
            this.releaseSessionMemory(session.id);
          }
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.hardInterrupts.add(session.id);
        try { await driver.stop({ discardSession: true }); } catch { /* Preserve the startup error. */ }
        await this.repos.artifacts.saveError(session.id, message);
        session.archivedAt = now();
        await this.saveState(session, 'failed', message);
        await this.emit(session.id, 'error', { message });
        this.releaseSessionMemory(session.id);
        // 保留原始错误为 cause：ACP/JSON-RPC 的真因常在 error.data.details（如 Codex 的
        // "thread ... already has an active writer"），只有顶层 message 会退化成 "Internal error"。
        // 调用方（导入接口）沿 cause 链取 details，才能给用户可读的原因。
        const wrapped = new RuntimeError('START_FAILED', message, 503);
        (wrapped as { cause?: unknown }).cause = error;
        throw wrapped;
      }
    } finally {
      const next = (this.inFlightStartsByCwd.get(session.cwd) ?? 1) - 1;
      if (next <= 0) this.inFlightStartsByCwd.delete(session.cwd);
      else this.inFlightStartsByCwd.set(session.cwd, next);
    }
  }

  private async active(id: string) {
    const session = await this.repos.sessions.get(id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${id}`, 404);
    if (session.archivedAt) throw new RuntimeError('SESSION_ARCHIVED', 'Archived sessions are read-only', 409);
    const driver = this.drivers.get(id);
    return { session, driver };
  }

  /**
   * 导入会话重连时，刚用完该外部会话的临时连接（同步、导入读历史）释放 writer 锁有延迟，
   * Codex 会报 active writer；短暂退避重试几次，避免「同步完马上发消息」直接失败。
   */
  private async startDriver(session: Session, driver: AgentDriver) {
    for (let attempt = 1; ; attempt++) {
      try { return await driver.start(); }
      catch (error) {
        if (!this.resumeOptions(session) || attempt >= 4 || !mentionsActiveWriter(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, 1_500));
      }
    }
  }

  private async recordDriverFingerprint(sessionId: string, configuredAgent: AgentConfig): Promise<void> {
    const fp = await computeAgentRuntimeFingerprint(configuredAgent).catch(() => undefined);
    if (fp) this.driverFingerprints.set(sessionId, fp);
  }

  private async isDriverConfigStale(sessionId: string, session: Session, driver: AgentDriver): Promise<boolean> {
    if (this.recycleAfterTurn.has(sessionId)) return true;
    if (typeof driver.hasConfigChanged === 'function') {
      const changed = await driver.hasConfigChanged().catch(() => false);
      if (changed) return true;
    }
    const recorded = this.driverFingerprints.get(sessionId);
    if (!recorded) return false;
    const agent = await this.repos.agents.get(session.agentId);
    if (!agent) return false;
    const configured = this.configureAgentForSession(agent, session);
    const current = await computeAgentRuntimeFingerprint(configured).catch(() => undefined);
    return Boolean(current && current !== recorded);
  }

  private async reconnect(session: Session) {
    const existing = this.drivers.get(session.id);
    if (existing) return existing;
    const pendingStart = this.pendingStarts.get(session.id);
    if (pendingStart) return pendingStart.promise;
    const agent = await this.repos.agents.get(session.agentId);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${session.agentId}`, 404);
    const engineSettings = await this.getExecutionEngineSettings();
    const configured = this.configureAgentForSession(agent, session);
    const replaceSessionEnv = this.replaceEnvSessions.has(session.id);
    const resumeOpts = this.resumeOptions(session);
    let driver: AgentDriver | undefined;
    driver = this.createDriverForSession(
      configured,
      session,
      session.protocol ?? (session.engine === 'herder' ? 'pty' : 'acp'),
      engineSettings,
      this.createExitHandler(session, () => driver),
      { ...(resumeOpts ?? {}), ...(replaceSessionEnv ? { replaceSessionEnv: true } : {}) }
    );
    this.drivers.set(session.id, driver);
    try {
      await this.startDriver(session, driver);
      this.replaceEnvSessions.delete(session.id);
      await this.recordDriverFingerprint(session.id, configured);
      this.touch(session.id);
      return driver;
    }
    catch (error) {
      if (this.drivers.get(session.id) === driver) {
        this.drivers.delete(session.id);
        this.driverFingerprints.delete(session.id);
      }
      throw error;
    }
  }

  private async applyRiskPolicy(session: Session, driver: AgentDriver | undefined, policy?: ToolRiskPolicy) {
    driver?.setRiskPolicy?.(policy);
    // SSH 远端会话的 cwd 在远端主机上，不在本机创建安全配置文件；风控策略由远端托管守护进程直接执行。
    if (session.sshHost) return;
    const directory = join(session.cwd, '.agentdock', 'security', 'sessions');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `${session.id}.json`), JSON.stringify(policy ?? { enabled: false }), { mode: 0o600 });
  }

  private async evictDriver(sessionId: string, driver: AgentDriver, options?: { discardSession?: boolean }) {
    try { await driver.stop(options); }
    catch { /* 旧驱动可能已退出或记录已被清理，继续释放映射以便重连。 */ }
    finally {
      if (this.drivers.get(sessionId) === driver) {
        this.drivers.delete(sessionId);
        this.driverFingerprints.delete(sessionId);
      }
    }
  }

  private async buildPromptWithOptionalContextBridge(sessionId: string, taskId: string, basePrompt: string): Promise<string> {
    if (!this.pendingContextBridge.has(sessionId)) return basePrompt;
    const history = await this.repos.tasks.listBySession(sessionId).catch(() => []);
    const bridge = buildSessionContextBridge(history, { excludeTaskId: taskId });
    return prependContextBridge(basePrompt, bridge);
  }

  private async inspectAttemptEvents(sessionId: string, afterSequence: number): Promise<{ hasToolCalls: boolean; lastError?: string }> {
    const upper = (await this.repos.events.maxSequence(sessionId)) + 1;
    if (upper <= afterSequence + 1) return { hasToolCalls: false };
    const slice = await this.repos.events.listRange(sessionId, { after: afterSequence, before: upper });
    let hasToolCalls = false;
    let lastError: string | undefined;
    for (const evt of slice) {
      if (evt.type === 'tool_call') hasToolCalls = true;
      if (evt.type === 'error' && typeof (evt.data as { message?: unknown })?.message === 'string') {
        lastError = (evt.data as { message: string }).message;
      }
    }
    return { hasToolCalls, lastError };
  }

  private async executeTurnAndResolve(id: string, session: Session, task: TaskRecord, driver: AgentDriver, prompt: string, afterSequence?: number) {
    this.driverStopReasons.delete(id);
    if (typeof driver.detach === 'function' || typeof driver.attachTurn === 'function') {
      await driver.send(prompt, { turnId: task.id });
    } else {
      await driver.send(prompt);
    }
    await this.flushDriverEvents(id);
    await this.flushStream(id);
    return this.resolveTaskOutcome(session, task, afterSequence);
  }

  /**
   * 本地重启后重新附着到仍在远端运行（或断连期间刚跑完）的 SSH 脱机任务：
   * - 同步占住 activeTurns / activeTasks，避免用户新发消息撞车或误判为空闲；
   * - 按持久化游标 `remoteSeq` 回放所有断连期间事件并无缝接入实时流；
   * - 若本地再次停机重启，则再次干净 detach，保留 running 状态。
   */
  private scheduleDetachedSshReattach(session: Session, task: TaskRecord) {
    const id = session.id;
    this.activeTurns.add(id);
    this.activeTasks.set(id, task);
    const startedAt = Date.parse(task.createdAt) || Date.now();
    this.turnStartedAt.set(id, startedAt);
    this.touch(id);

    let run!: Promise<void>;
    run = (async () => {
      let driver: AgentDriver | undefined;
      try {
        const agent = await this.repos.agents.get(session.agentId);
        if (!agent) {
          throw new SshRemoteHostLostError(`Agent 配置不存在（${session.agentId}），无法重连远端任务`);
        }
        const engineSettings = await this.getExecutionEngineSettings();
        const configured = this.configureAgentForSession(agent, session);
        const resumeOpts = this.resumeOptions(session);
        driver = this.createDriverForSession(
          configured,
          session,
          session.protocol ?? 'acp',
          engineSettings,
          this.createExitHandler(session, () => driver),
          resumeOpts
        );
        if (typeof driver.attachTurn !== 'function') {
          throw new SshRemoteHostLostError('当前驱动不支持脱机 SSH 任务重连');
        }
        this.drivers.set(id, driver);
        const anchorRange = await this.repos.events.turnRange(id, task.id).catch(() => undefined);
        if (anchorRange) {
          this.turnAnchors.set(task.id, anchorRange.startSequence);
        }
        this.driverStopReasons.delete(id);
        await driver.attachTurn(task.id, { afterSeq: session.engineMeta?.remoteSeq ?? 0 });
        await this.flushDriverEvents(id);
        await this.flushStream(id);

        const outcome = await this.resolveTaskOutcome(session, task, anchorRange?.startSequence);
        const latestSession = (await this.repos.sessions.get(id)) ?? session;
        if (latestSession.engineMeta) {
          const settledMeta: SessionEngineMeta = { ...latestSession.engineMeta };
          delete settledMeta.remoteTurnId;
          delete settledMeta.remoteError;
          latestSession.engineMeta = settledMeta;
          session.engineMeta = settledMeta;
          await this.repos.sessions.saveEngineMeta?.(id, settledMeta, now()).catch(() => undefined);
        }
        task.finalText = outcome.finalText;
        if (shouldTouchLastMessageAt(task.origin)) {
          latestSession.lastMessageAt = now();
          session.lastMessageAt = latestSession.lastMessageAt;
        }
        const durationMs = Date.now() - startedAt;
        if (outcome.status === 'interrupted') {
          const intent: SessionInterruptIntent = this.interruptedTurns.has(id) ? 'user' : 'agent_cancelled';
          await this.saveTask(task, 'interrupted');
          await this.saveState(latestSession, 'interrupted', undefined, intent);
          await this.emitTurnEvent(latestSession, { kind: 'interrupted', taskId: task.id, taskOrigin: task.origin ?? undefined, interruptIntent: intent, durationMs });
        } else if (outcome.status === 'failed') {
          const failureMessage = outcome.message ?? 'Agent 未正常完成本轮任务';
          await this.saveTask(task, 'failed');
          await this.repos.artifacts.saveError(id, failureMessage);
          await this.emit(id, 'error', { message: failureMessage });
          await this.recoverSessionAfterTask(latestSession, failureMessage);
          await this.emitTurnEvent(latestSession, { kind: 'failed', taskId: task.id, taskOrigin: task.origin ?? undefined, durationMs, error: failureMessage, summary: outcome.finalText });
        } else {
          await this.saveTask(task, 'completed');
          await this.saveState(latestSession, 'completed');
          await this.emit(id, 'completed', {
            stopReason: outcome.stopReason ?? 'end_turn',
            ...(task.origin ? { origin: task.origin } : {})
          });
          await this.emitTurnEvent(latestSession, { kind: 'completed', taskId: task.id, taskOrigin: task.origin ?? undefined, durationMs, summary: outcome.finalText });
        }
      } catch (error) {
        try { await this.flushDriverEvents(id); } catch { /* ignore */ }
        try { await this.flushStream(id); } catch { /* ignore */ }
        if (this.detachedOnShutdown.has(id) || error instanceof SshSessionDetachedError) {
          const driverMeta = driver?.getEngineMeta?.();
          const mergedMeta: SessionEngineMeta = {
            ...(session.engineMeta ?? {}),
            ...(driverMeta ?? {}),
            sshDetached: true,
            remoteTurnId: task.id,
            remoteConnectionState: 'detached'
          };
          session.engineMeta = mergedMeta;
          await this.repos.sessions.saveEngineMeta?.(id, mergedMeta, now()).catch(() => undefined);
          return;
        }
        const durationMs = Date.now() - startedAt;
        const latestSession = (await this.repos.sessions.get(id)) ?? session;
        if (latestSession.engineMeta) {
          const clearedMeta: SessionEngineMeta = { ...latestSession.engineMeta, remoteConnectionState: 'detached' };
          delete clearedMeta.remoteTurnId;
          latestSession.engineMeta = clearedMeta;
          session.engineMeta = clearedMeta;
          await this.repos.sessions.saveEngineMeta?.(id, clearedMeta, now()).catch(() => undefined);
        }
        if (this.interruptedTurns.has(id) || this.driverStopReasons.get(id) === 'cancelled' || this.hardInterrupts.has(id)) {
          const intent: SessionInterruptIntent = this.interruptedTurns.has(id) || this.hardInterrupts.has(id) ? 'user' : 'agent_cancelled';
          await this.saveTask(task, 'interrupted').catch(() => undefined);
          if (!this.hardInterrupts.has(id) && latestSession.state !== 'stopped') {
            await this.saveState(latestSession, 'interrupted', undefined, intent).catch(() => undefined);
          }
          await this.emitTurnEvent(latestSession, { kind: 'interrupted', taskId: task.id, taskOrigin: task.origin ?? undefined, interruptIntent: intent, durationMs }).catch(() => undefined);
        } else if (error instanceof SshRemoteHostLostError) {
          const message = error.message;
          await this.saveTask(task, 'interrupted').catch(() => undefined);
          await this.repos.artifacts.saveError(id, message).catch(() => undefined);
          await this.emit(id, 'error', { message }).catch(() => undefined);
          if (latestSession.state !== 'stopped') {
            await this.saveState(latestSession, 'interrupted', message, 'daemon_restart').catch(() => undefined);
          }
          await this.emitTurnEvent(latestSession, { kind: 'interrupted', taskId: task.id, taskOrigin: task.origin ?? undefined, interruptIntent: 'daemon_restart', durationMs, error: message }).catch(() => undefined);
        } else {
          const message = error instanceof Error ? error.message : String(error);
          await this.saveTask(task, 'failed').catch(() => undefined);
          await this.repos.artifacts.saveError(id, message).catch(() => undefined);
          await this.emit(id, 'error', { message }).catch(() => undefined);
          await this.recoverSessionAfterTask(latestSession, message).catch(() => undefined);
          await this.emitTurnEvent(latestSession, { kind: 'failed', taskId: task.id, taskOrigin: task.origin ?? undefined, durationMs, error: message }).catch(() => undefined);
        }
      } finally {
        await this.flushStream(id).catch(() => undefined);
        const hardInterrupted = this.hardInterrupts.has(id);
        this.turnAnchors.delete(task.id);
        this.driverStopReasons.delete(id);
        this.interruptedTurns.delete(id);
        this.activeTurns.delete(id);
        this.activeTasks.delete(id);
        this.activeRiskPolicies.delete(id);
        this.turnStartedAt.delete(id);
        this.touch(id);
        for (const resolve of this.turnWaiters.get(id) ?? []) resolve();
        this.turnWaiters.delete(id);
        if (this.backgroundReattaches.get(id) === run) {
          this.backgroundReattaches.delete(id);
        }
        if (!hardInterrupted && !this.shuttingDown) {
          this.scheduleQueue(id);
        }
      }
    })();

    void run.catch(() => undefined);
    this.backgroundReattaches.set(id, run);
  }

  private async runTask(id: string, task: TaskRecord, agentPrompt = task.prompt, riskPolicy?: ToolRiskPolicy) {
    const { session } = await this.active(id);
    if (['stopped', 'failed'].includes(session.state)) throw new RuntimeError('INVALID_STATE', `Cannot send while session is ${session.state}`, 409);
    if (this.activeTurns.has(id)) throw new RuntimeError('TURN_IN_PROGRESS', 'Wait for the current response to finish', 409);
    this.activeTurns.add(id);
    this.activeTasks.set(id, task);
    this.activeRiskPolicies.set(id, riskPolicy);
    this.toolFailureTrackers.get(id)?.reset();
    const startedAt = Date.now();
    this.turnStartedAt.set(id, startedAt);
    this.touch(id);
    try {
      let hadLiveDriver = this.drivers.has(id);
      const awaitedPendingStart = !hadLiveDriver && this.pendingStarts.has(id);
      let driver: AgentDriver;
      try {
        driver = await this.reconnect(session);
        if (awaitedPendingStart) hadLiveDriver = true;
        if (hadLiveDriver && await this.isDriverConfigStale(id, session, driver)) {
          await this.evictDriver(id, driver, { discardSession: session.engine === 'herder' });
          if (session.engine === 'herder') await this.clearHerderPaneBinding(session);
          this.recentlySwitchedSessions.add(id);
          driver = await this.reconnect(session);
          hadLiveDriver = false;
        }
        if (driver.consumeSessionRebuilt?.()) {
          this.pendingContextBridge.add(id);
        }
      }
      catch (error) {
        const durationMs = Date.now() - startedAt;
        const startAborted = (error instanceof RuntimeError && error.code === 'START_ABORTED')
          || this.interruptedTurns.has(id)
          || this.hardInterrupts.has(id);
        if (startAborted) {
          await this.saveTask(task, 'interrupted').catch(() => undefined);
          const latest = (await this.repos.sessions.get(id)) ?? session;
          if (latest.state === 'starting') {
            await this.saveState(latest, 'interrupted', undefined, 'user').catch(() => undefined);
          }
          await this.emitTurnEvent(latest, { kind: 'interrupted', taskId: task.id, taskOrigin: task.origin ?? undefined, durationMs }).catch(() => undefined);
          throw error;
        }
        await this.saveTask(task, 'failed').catch(() => undefined);
        // 队列里的任务走 drainQueue，异常会被吞掉；不记一条 error，用户只能看到一个没有原因的失败。
        const detail = session.engine === 'herder'
          ? (error instanceof Error ? error.message : String(error))
          : describeAcpError(error);
        const message = `连接 Agent 失败：${detail}`;
        await this.repos.artifacts.saveError(id, message).catch(() => undefined);
        await this.emit(id, 'error', { message, taskId: task.id }).catch(() => undefined);
        // 同步广播带 error 的 status（已有会话不强改 session.state，以免干扰 drainQueue 的 failRemainingQueue 行为；
        // 但 deferStart 首次启动失败时必须退出 starting，回到 idle 并清理后续排队任务，既不卡死在「启动中」也允许用户直接重试/换模型）。
        const wasStarting = session.state === 'starting';
        if (wasStarting) {
          session.state = 'idle';
          await this.failRemainingQueue(id).catch(() => undefined);
        }
        session.error = message;
        session.updatedAt = now();
        await this.repos.sessions.save(session).catch(() => undefined);
        await this.emit(id, 'status', { state: session.state, error: message }).catch(() => undefined);
        this.emitter.emit('status', { sessionId: id, state: session.state, error: message, queued: this.hasQueuedTasks(id) });
        await this.emitTurnEvent(session, { kind: 'failed', taskId: task.id, taskOrigin: task.origin ?? undefined, durationMs, error: message }).catch(() => undefined);
        throw error;
      }
      try {
        await this.flushPendingRuntimeConfig(id, session, driver, hadLiveDriver);
        if (riskPolicy) await this.applyRiskPolicy(session, driver, riskPolicy);
        await this.saveTask(task, 'running');
        // 这一条就是轮次锚点：它是本会话唯一可靠的「这一轮从哪开始」的标记，
        // 判终态、面板切轮、按轮取事件全靠它，所以序号要留一份在手上。
        const anchor = await this.emit(id, 'text', { text: task.prompt, role: 'user', taskId: task.id, ...(task.origin ? { origin: task.origin } : {}), ...(task.origin === 'injected' || task.origin === 'maintenance' || task.origin === 'handoff' || task.origin === TASK_RECOVERY_ORIGIN ? { detail: agentPrompt } : {}) });
        if (!anchor) throw new RuntimeError('EVENT_NOT_PERSISTED', '轮次锚点未能落库', 500);
        this.turnAnchors.set(task.id, anchor.sequence);
        this.emitTurnStart(session, task);
        // 用户/主会话派发这一轮提问就是一次对话事件，蹭下面的 saveState 一起落盘，不额外多写一次库；纯内部后台轮次不刷新。
        if (shouldTouchLastMessageAt(task.origin)) {
          session.lastMessageAt = now();
        }
        await this.saveState(session, 'thinking');
        // 若启动阶段（用户首条消息前）已产生待处理的 herder_blocked 卡片，将其绑定到本轮 taskId
        // 并在用户消息锚点之后重发一次，保证实时流、刷新重载与飞书轮次切片都严格把用户消息排在上方。
        let reanchoredHerderBlocked = false;
        for (const [permKey, perm] of [...this.permissions.entries()]) {
          const ext = perm as PermissionRequestData & { source?: string; taskId?: string };
          if (permKey.startsWith(`${id}:`) && perm.status === 'pending' && ext.source === 'herder_blocked' && !ext.taskId) {
            const bound = { ...perm, taskId: task.id };
            this.permissions.set(permKey, bound);
            await this.repos.artifacts.savePermission(id, bound);
            await this.emit(id, 'permission_request', bound);
            reanchoredHerderBlocked = true;
          }
        }
        if (reanchoredHerderBlocked) {
          await this.saveState(session, 'waiting_for_permission');
        }
        // 若用户在重连期间刚刚切换过会话级交互插件或 SuperAgent 编排开关，取库内最新覆写值后再组装本轮提示词。
        const latestSession = await this.repos.sessions.get(id);
        if (latestSession) {
          session.askUserQuestionEnabled = latestSession.askUserQuestionEnabled ?? null;
          session.outputPlugins = latestSession.outputPlugins;
          session.orchestratorMode = latestSession.orchestratorMode;
          session.orchestrationDepth = latestSession.orchestrationDepth ?? 0;
          session.orchestratorMaxDepth = latestSession.orchestratorMaxDepth ?? null;
        }
        const wasOrchestratorTurn = isSessionOrchestratorActive(session);
        const resolvedAgentPrompt = await this.options.sessionPrompt?.(session, agentPrompt, task.origin ?? undefined, {
          taskId: task.id,
          rawPrompt: task.prompt
        }) ?? agentPrompt;
        const promptForAttempt = await this.buildPromptWithOptionalContextBridge(id, task.id, resolvedAgentPrompt);
        task.sentPrompt = promptForAttempt;
        await this.repos.tasks.save(task);
        const attemptStartSeq = this.sequences.get(id) ?? anchor.sequence;
        let outcome!: Awaited<ReturnType<AgentDockRuntime['executeTurnAndResolve']>>;
        let turnAttemptError: unknown;
        try {
          outcome = await this.executeTurnAndResolve(id, session, task, driver, promptForAttempt);
        } catch (error) {
          turnAttemptError = error;
          try { await this.flushDriverEvents(id); } catch { /* ignore */ }
          try { await this.flushStream(id); } catch { /* ignore */ }
        }
        const canAttemptSessionRebuild = !this.shuttingDown
          && !this.interruptedTurns.has(id)
          && this.driverStopReasons.get(id) !== 'cancelled'
          && (Boolean(turnAttemptError) || (outcome.status === 'failed' && !outcome.authError));
        if (canAttemptSessionRebuild) {
          const inspected = await this.inspectAttemptEvents(id, attemptStartSeq).catch(() => ({ hasToolCalls: true, lastError: undefined }));
          const candidateMsg = turnAttemptError
            ? collectTurnErrorMessages(turnAttemptError)
            : (inspected.lastError ?? outcome.message);
          if (
            !inspected.hasToolCalls
            && isRecoverableTurnSessionError(candidateMsg, { recentlySwitched: this.recentlySwitchedSessions.has(id) })
          ) {
            this.resumeDisabledSessions.add(id);
            await this.evictDriver(id, driver, { discardSession: true });
            if (session.engine === 'herder') await this.clearHerderPaneBinding(session);
            this.pendingContextBridge.add(id);
            const rebuildNotice = '检测到原底层会话与当前网关/模型不兼容，已自动重建底层会话并衔接历史上下文，正在继续本轮请求。';
            await this.emit(id, 'status', {
              state: 'session_rebuilt',
              model: session.model ?? null,
              message: rebuildNotice
            });
            // 若旧进程异常退出期间把会话状态短暂拨成 failed，重建前恢复为 thinking。
            const currentSession = (await this.repos.sessions.get(id)) ?? session;
            if (currentSession.state === 'failed') {
              currentSession.state = 'thinking';
              currentSession.error = undefined;
              await this.repos.sessions.save(currentSession);
              session.state = 'thinking';
              session.error = undefined;
            }
            driver = await this.reconnect(session);
            if (riskPolicy) await this.applyRiskPolicy(session, driver, riskPolicy);
            const retryAfterSequence = this.sequences.get(id) ?? attemptStartSeq;
            const retryPrompt = await this.buildPromptWithOptionalContextBridge(id, task.id, resolvedAgentPrompt);
            task.sentPrompt = retryPrompt;
            await this.repos.tasks.save(task);
            turnAttemptError = undefined;
            outcome = await this.executeTurnAndResolve(id, session, task, driver, retryPrompt, retryAfterSequence);
          }
        }
        if (turnAttemptError) throw turnAttemptError;
        // antigravity 长驻 agy acp 子进程偶尔在 OAuth token 过期后不自刷新而吐 401；
        // 仅对 antigravity 尝试驱逐旧驱动并重连重试一次，仍失败则判 failed 交给用户处理。
        if (outcome.status === 'failed' && outcome.authError) {
          const retryAfterSequence = this.sequences.get(id);
          await this.evictDriver(id, driver);
          driver = await this.reconnect(session);
          if (riskPolicy) await this.applyRiskPolicy(session, driver, riskPolicy);
          outcome = await this.executeTurnAndResolve(id, session, task, driver, promptForAttempt, retryAfterSequence);
        }
        // ACPX 按轮次收口，end_turn 后不会把内置后台任务（含 Antigravity run_command(IsDaemon=true)）/
        // 内置 subAgent / 内置 schedule 的完成或失败事件异步同步到当前会话或推送飞书。
        // 综合检测工具调用信号与短/长文本假收尾承诺，自动注入受上限约束（ACPX_SYNC_GUARD_MAX_RETRIES=1）的一次纠偏续跑；
        // 若重试后仍残留未收口的非托管后台任务或自动通知承诺，则不再重跑，向会话与最终输出落一条显式风险提示。
        if (
          session.engine !== 'herder'
          && outcome.status === 'completed'
          && !this.interruptedTurns.has(id)
        ) {
          const initialGuard = detectDeferredAsyncTurn({
            finalText: outcome.finalText,
            turnEvents: outcome.turnEvents,
            userPrompt: task.prompt
          });
          const shouldGuardInitial = initialGuard.detected
            && (!wasOrchestratorTurn || initialGuard.reason === 'unmanaged_background_tool');
          if (shouldGuardInitial) {
            const serializeTools = (tools: typeof initialGuard.unmanagedTools) => tools.map(tool => ({
              id: tool.id,
              name: tool.name,
              kind: tool.kind,
              ...(tool.command ? { command: tool.command } : {}),
              ...(tool.backgroundTaskId ? { backgroundTaskId: tool.backgroundTaskId } : {})
            }));
            let currentGuard = initialGuard;
            let attemptsUsed = 0;
            for (let attempt = 1; attempt <= ACPX_SYNC_GUARD_MAX_RETRIES; attempt += 1) {
              attemptsUsed = attempt;
              const retryAfterSequence = this.sequences.get(id);
              await this.emit(id, 'status', {
                state: 'acpx_sync_guard',
                phase: 'correction_injected',
                reason: currentGuard.reason,
                attempt,
                maxRetries: ACPX_SYNC_GUARD_MAX_RETRIES,
                ...(currentGuard.unmanagedTools.length > 0 ? { tools: serializeTools(currentGuard.unmanagedTools) } : {})
              });
              outcome = await this.executeTurnAndResolve(
                id,
                session,
                task,
                driver,
                buildAcpxDeferredWaitCorrectionPrompt(currentGuard),
                retryAfterSequence
              );
              if (outcome.status !== 'completed' || this.interruptedTurns.has(id)) {
                currentGuard = { detected: false, matchedText: false, unmanagedTools: [] };
                break;
              }
              const fullTurnEvents = await this.turnEventsFor(id, task.id, anchor.sequence);
              const nextGuard = detectDeferredAsyncTurn({
                finalText: outcome.finalText,
                turnEvents: fullTurnEvents,
                userPrompt: task.prompt
              });
              const stillGuarded = nextGuard.detected
                && (!wasOrchestratorTurn || nextGuard.reason === 'unmanaged_background_tool');
              if (!stillGuarded) {
                currentGuard = { detected: false, matchedText: false, unmanagedTools: [] };
                break;
              }
              currentGuard = nextGuard;
            }
            if (currentGuard.detected && outcome.status === 'completed' && !this.interruptedTurns.has(id)) {
              const noticeMarkdown = formatUnmanagedBackgroundNotice(currentGuard);
              await this.emit(id, 'status', {
                state: 'acpx_sync_guard',
                phase: 'unmanaged_background_notice',
                reason: currentGuard.reason,
                attempt: attemptsUsed,
                maxRetries: ACPX_SYNC_GUARD_MAX_RETRIES,
                message: noticeMarkdown,
                ...(currentGuard.unmanagedTools.length > 0 ? { tools: serializeTools(currentGuard.unmanagedTools) } : {})
              });
              const hasTrailingOutputPluginXml = /<\/agentdock-[a-z][a-z0-9-]*>\s*$/i.test(outcome.finalText ?? '');
              if (hasTrailingOutputPluginXml) {
                const plainNotice = noticeMarkdown.replace(/^>\s*/, '').replace(/\*\*/g, '');
                await this.emit(id, 'text', { role: 'assistant', text: `Warning: ${plainNotice}`, systemNotice: 'unmanaged_background' });
                await this.flushStream(id);
              } else {
                const appendedChunk = outcome.finalText ? `\n\n${noticeMarkdown}` : noticeMarkdown;
                await this.emit(id, 'text', { role: 'assistant', text: appendedChunk, systemNotice: 'unmanaged_background' });
                await this.flushStream(id);
                outcome = {
                  ...outcome,
                  finalText: outcome.finalText ? `${outcome.finalText}\n\n${noticeMarkdown}` : noticeMarkdown
                };
              }
            }
          }
        }
        task.finalText = outcome.finalText;
        // 收尾也算一次对话事件（长轮次结束时该浮上来），同样蹭终端态的 saveState 落盘；纯内部后台轮次不刷新。
        if (shouldTouchLastMessageAt(task.origin)) {
          session.lastMessageAt = now();
        }
        const durationMs = Date.now() - startedAt;
        if (outcome.status === 'interrupted') {
          const intent: SessionInterruptIntent = this.shuttingDown
            ? 'daemon_restart'
            : this.interruptedTurns.has(id)
              ? 'user'
              : 'agent_cancelled';
          const restartMessage = intent === 'daemon_restart' ? 'AgentDock 守护进程重启，正在进行的任务已中断' : undefined;
          await this.saveTask(task, 'interrupted');
          if (restartMessage) {
            await this.repos.artifacts.saveError(id, restartMessage);
            await this.emit(id, 'error', { message: restartMessage });
          }
          await this.saveState(session, 'interrupted', restartMessage, intent);
          await this.emitTurnEvent(session, { kind: 'interrupted', taskId: task.id, taskOrigin: task.origin ?? undefined, interruptIntent: intent, durationMs });
        }
        else if (outcome.status === 'failed') {
          const failureMessage = outcome.message ?? 'Agent 未正常完成本轮任务';
          await this.saveTask(task, 'failed');
          await this.repos.artifacts.saveError(id, failureMessage);
          await this.emit(id, 'error', { message: failureMessage });
          await this.recoverSessionAfterTask(session, failureMessage);
          await this.emitTurnEvent(session, { kind: 'failed', taskId: task.id, taskOrigin: task.origin ?? undefined, durationMs, error: failureMessage, summary: outcome.finalText });
        } else {
          this.pendingContextBridge.delete(id);
          this.recentlySwitchedSessions.delete(id);
          await this.saveTask(task, 'completed');
          await this.saveState(session, 'completed');
          await this.emit(id, 'completed', {
            stopReason: outcome.stopReason ?? 'end_turn',
            ...(task.origin ? { origin: task.origin } : {})
          });
          await this.emitTurnEvent(session, { kind: 'completed', taskId: task.id, taskOrigin: task.origin ?? undefined, durationMs, summary: outcome.finalText });
        }
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        try { await this.flushDriverEvents(id); }
        catch { /* Preserve the driver error while ensuring preceding events finish first. */ }
        try { await this.flushStream(id); } catch { /* ignore */ }
        if (this.detachedOnShutdown.has(id) || error instanceof SshSessionDetachedError) {
          // 脱机保活的远端会话在本地停机/重启时仅 detach：保持 task=running 与会话运行态，
          // 落盘最新 remoteSeq 供本地重启后无缝重连与增量回放。
          const driverMeta = driver.getEngineMeta?.();
          const mergedMeta: SessionEngineMeta = {
            ...(session.engineMeta ?? {}),
            ...(driverMeta ?? {}),
            sshDetached: true,
            remoteTurnId: task.id,
            remoteConnectionState: 'detached'
          };
          session.engineMeta = mergedMeta;
          await this.repos.sessions.saveEngineMeta?.(id, mergedMeta, now()).catch(() => undefined);
          return task;
        }
        if (this.shuttingDown || this.interruptedTurns.has(id) || this.driverStopReasons.get(id) === 'cancelled') {
          const intent: SessionInterruptIntent = this.shuttingDown
            ? 'daemon_restart'
            : this.interruptedTurns.has(id)
              ? 'user'
              : 'agent_cancelled';
          const restartMessage = intent === 'daemon_restart' ? 'AgentDock 守护进程重启，正在进行的任务已中断' : undefined;
          await this.saveTask(task, 'interrupted').catch(() => undefined);
          if (restartMessage) {
            await this.repos.artifacts.saveError(id, restartMessage).catch(() => undefined);
            await this.emit(id, 'error', { message: restartMessage }).catch(() => undefined);
          }
          if (!this.hardInterrupts.has(id) && session.state !== 'stopped') {
            await this.saveState(session, 'interrupted', restartMessage, intent).catch(() => undefined);
          }
          await this.emitTurnEvent(session, { kind: 'interrupted', taskId: task.id, taskOrigin: task.origin ?? undefined, interruptIntent: intent, durationMs }).catch(() => undefined);
        } else {
          const message = error instanceof Error ? error.message : String(error);
          await this.saveTask(task, 'failed').catch(() => undefined);
          await this.repos.artifacts.saveError(id, message).catch(() => undefined);
          await this.emit(id, 'error', { message }).catch(() => undefined);
          await this.recoverSessionAfterTask(session, message).catch(() => undefined);
          await this.emitTurnEvent(session, { kind: 'failed', taskId: task.id, taskOrigin: task.origin ?? undefined, durationMs, error: message }).catch(() => undefined);
          throw error;
        }
      }
    } finally {
      // 兜底：无论在重连、发前准备（风控策略/锚点落库）还是正文执行阶段抛出异常，
      // 都必须释放 activeTurns 锁并唤醒等待者，绝不能把会话永久锁死在队列外。
      await this.flushStream(id).catch(() => undefined);
      const hardInterrupted = this.hardInterrupts.has(id);
      if (this.recycleAfterTurn.delete(id)) {
        const live = this.drivers.get(id);
        if (live) {
          await this.evictDriver(id, live, { discardSession: session.engine === 'herder' }).catch(() => undefined);
        }
        if (session.engine === 'herder') {
          await this.clearHerderPaneBinding(session).catch(() => undefined);
        }
      }
      // 锚点只在本轮存续期间有效：`anchor` 那条捷径的上界是「会话当前最大序号 +1」，
      // 只因为「本轮就是最后一轮」才成立。留到下一轮开始之后，同一个 taskId 再被问到
      // （getTurnText 会被飞书对账之类的晚到调用重新用到）就会把后面几轮的文本算成本轮的。
      // 删掉只是让晚到的调用退回按锚点精确查边界——多一次扫描，但答案不会错。
      this.turnAnchors.delete(task.id);
      this.driverStopReasons.delete(id);
      this.toolFailureTrackers.get(id)?.reset();
      await this.settleHerderBlockedPermissions(id, 'rejected', 'interrupted', task.id).catch(() => undefined);
      this.interruptedTurns.delete(id); this.activeTurns.delete(id); this.activeTasks.delete(id); this.activeRiskPolicies.delete(id); this.turnStartedAt.delete(id); this.touch(id);
      for (const resolve of this.turnWaiters.get(id) ?? []) resolve();
      this.turnWaiters.delete(id);
      if (!hardInterrupted && !this.shuttingDown) this.scheduleQueue(id);
    }
    return task;
  }

  async send(id: string, prompt: string, agentPrompt = prompt) {
    const task = { id: makeId('task'), sessionId: id, prompt, status: 'running', createdAt: now(), updatedAt: now() };
    return this.runTask(id, task, agentPrompt);
  }

  /**
   * 「借一个已配置的 Agent 跑一次任务，把最终输出文本拿回来」的一次性通道。
   *
   * 每次调用都新建会话（冷启动），任务结束即归档并把驱动收掉，会话记录留在库里可查。
   * 平台侧的 AI 能力（自动写描述、扩写、生成配置等）本身没有任何模型通道，只能借 Agent，
   * 所以入口收成一个方法，免得每个调用方各写一遍「起会话 → 订阅 → 等轮次 → 按序号水位
   * 合并落库事件 → 套终态规则」。
   *
   * 只有「会话根本起不来」才抛（AGENT_NOT_FOUND / AGENT_DISABLED / AGENT_UNAVAILABLE /
   * START_FAILED）——那时没有 sessionId / taskId 可报，返回值形状本身就是假的。轮次内部的
   * 失败一律落到 result.status / result.error。
   */
  async runOnce(input: RunOnceInput): Promise<RunOnceResult> {
    const session = await this.start({ agentId: input.agentId, cwd: input.cwd, model: input.model, reasoningEffort: input.reasoningEffort, source: input.source, sourceId: input.sourceId });
    const task: TaskRecord = { id: makeId('task'), sessionId: session.id, prompt: input.prompt, status: 'running', createdAt: now(), updatedAt: now() };
    let status: RunOnceStatus = 'failed';
    let error: string | undefined;
    let turnError: unknown;
    try {
      // runTask 在 driver 级错误时会抛。等待中的这一支必须自己接住 reject，否则超时把它
      // 抛在 race 之外时会变成 unhandledRejection，直接崩掉进程。
      const turn = this.runTask(session.id, task, input.agentPrompt ?? input.prompt, input.riskPolicy)
        .then(() => undefined, (thrown: unknown) => { turnError = thrown; });
      const timedOut = await this.raceTimeout(turn, input.timeoutMs);
      if (timedOut) {
        // 超时必须真的把这一轮停掉：借来的 Agent 还在跑工具、还在烧 token，
        // 只是不等它了。stop 会置中断标记，runTask 随即把 task 落成 interrupted 而不是 failed。
        status = 'timeout';
        error = `等待 Agent 响应超过 ${input.timeoutMs}ms，本轮任务已中断`;
        await this.stop(session.id).catch(() => undefined);
        await turn;
      } else if (turnError) {
        error = turnError instanceof Error ? turnError.message : String(turnError);
      } else {
        status = task.status === 'completed' ? 'completed' : task.status === 'interrupted' ? 'interrupted' : 'failed';
      }
      const result = await this.readTurnResult(session.id, task.id);
      // 轮次内的失败原因（未返回最终输出 / 工具调用未返回结果）由 runTask 落成 error 事件，
      // 不带异常，所以只能从这一轮的事件里取；driver 级异常抛上来的话以异常文本为准。
      if (!error && status === 'failed') error = result.error;
      return { sessionId: session.id, taskId: task.id, status, text: result.text, ...(error ? { error } : {}) };
    } finally {
      // 平台借来的会话不该混进默认会话列表；归档后仍在库里，出问题能翻事件复盘。
      if (input.archiveWhenDone ?? true) await this.archive(session.id).catch(() => undefined);
    }
  }

  /** 等待 turn 结束，或到点返回 true。timeoutMs 缺省/非正数表示不设超时。 */
  private async raceTimeout(turn: Promise<unknown>, timeoutMs?: number): Promise<boolean> {
    if (!timeoutMs || timeoutMs <= 0) { await turn; return false; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(true), timeoutMs);
        void turn.then(() => resolve(false));
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * 网络重放带同一 clientMessageId 时，先查去重窗口再展开文献：
   * 否则文献副本已丢时 expand 会 422，调用方拿不到已入队任务。
   */
  async peekRecentSendByClientMessageId(sessionId: string, clientMessageId: string): Promise<(TaskRecord & { queuedAhead: number }) | undefined> {
    const id = clientMessageId.trim();
    if (!id) return undefined;
    this.pruneRecentSends();
    const seen = this.recentSends.get(`${sessionId}\u0000id\u0000${id}`);
    if (!seen) return undefined;
    if (seen.pending) return seen.pending;
    if (seen.task && !RETRIED_SEND_STATUSES.has(seen.task.status)) {
      return { ...seen.task, queuedAhead: seen.queuedAhead ?? 0 };
    }
    return undefined;
  }

  async dispatch(id: string, prompt: string, mode: 'queue' | 'interrupt' = 'queue', agentPrompt = prompt, riskPolicy?: ToolRiskPolicy, origin?: string, clientMessageId?: string) {
    const { session } = await this.active(id);
    if (['stopped', 'failed'].includes(session.state)) throw new RuntimeError('INVALID_STATE', `Cannot send while session is ${session.state}`, 409);
    const dedupeKey = sendDedupeKey(id, prompt, agentPrompt, clientMessageId);
    this.pruneRecentSends();
    const seen = this.recentSends.get(dedupeKey);
    if (seen) {
      // 并发重放时两个请求都在等同一轮入队结果，不能各建一个 task。
      if (seen.pending) return seen.pending;
      if (seen.task && !RETRIED_SEND_STATUSES.has(seen.task.status)) {
        if (seen.task.status === 'queued') this.scheduleQueue(id);
        return { ...seen.task, queuedAhead: seen.queuedAhead ?? 0 };
      }
      // 上一轮已被取消/失败/中断：这次是用户主动重发，要真的再跑一遍。
    }
    const pending = this.enqueueTask(id, prompt, mode, agentPrompt, riskPolicy, origin).then(result => {
      this.recentSends.set(dedupeKey, { at: Date.now(), task: result.task, queuedAhead: result.queuedAhead });
      return { ...result.task, queuedAhead: result.queuedAhead };
    });
    this.recentSends.set(dedupeKey, { at: Date.now(), pending });
    try {
      return await pending;
    } catch (error) {
      // 第一次没被接受（状态不对、落库失败）就不能占着 key，重试还得能发出去。
      this.recentSends.delete(dedupeKey);
      throw error;
    }
  }

  /** 只保留最近窗口内的记录；pending 的请求不能清，否则并发重放会漏。 */
  private pruneRecentSends() {
    const cutoff = Date.now() - DUPLICATE_SEND_WINDOW_MS;
    for (const [key, entry] of this.recentSends) if (!entry.pending && entry.at < cutoff) this.recentSends.delete(key);
  }

  private async enqueueTask(id: string, prompt: string, mode: 'queue' | 'interrupt', agentPrompt: string, riskPolicy: ToolRiskPolicy | undefined, origin: string | undefined) {
    const task: TaskRecord = { id: makeId('task'), sessionId: id, prompt, status: 'queued', ...(origin ? { origin } : {}), createdAt: now(), updatedAt: now() };
    // 先落库并写 task 事件（同一会话的 emit 已串行化，保持到达顺序），再入内存队列：
    // 1) 若落库/发事件失败，不会在内存队列留下幽灵任务；
    // 2) drainQueue 不会在 queued 事件尚未写完前抢跑并被反写回 queued。
    await this.saveTask(task, 'queued');
    if (shouldTouchLastMessageAt(origin)) {
      const latest = await this.repos.sessions.get(id);
      if (latest) {
        const stamp = now();
        if (!latest.lastMessageAt || stamp > latest.lastMessageAt) {
          latest.lastMessageAt = stamp;
          latest.updatedAt = stamp;
          await this.repos.sessions.save(latest);
        }
      }
    }
    const queue = this.queues.get(id) ?? [];
    const busy = this.activeTurns.has(id) || this.queueRuns.has(id);
    const queuedAhead = queue.length + (busy ? 1 : 0);
    if (mode === 'interrupt') queue.unshift(task); else queue.push(task);
    this.queues.set(id, queue);
    if (agentPrompt !== prompt) this.queuedAgentPrompts.set(task.id, agentPrompt);
    if (riskPolicy) this.queuedRiskPolicies.set(task.id, riskPolicy);
    try {
      if (mode === 'interrupt' && this.activeTurns.has(id)) await this.terminateCurrentTurn(id);
    } finally {
      this.scheduleQueue(id);
    }
    return { task, queuedAhead };
  }

  private scheduleQueue(id: string) {
    if (this.shuttingDown || this.queueRuns.has(id) || this.activeTurns.has(id) || this.hardInterrupts.has(id)) return;
    if (!this.hasQueuedTasks(id)) return;
    const run = this.drainQueue(id);
    this.queueRuns.set(id, run);
    void run.finally(() => {
      if (this.queueRuns.get(id) === run) this.queueRuns.delete(id);
      // 消除 lost-wakeup 竞态：drainQueue 退出循环后、finally 删 queueRuns 之前若有新任务入队，
      // 那个时刻的 scheduleQueue 会被 queueRuns.has 挡住；这里删完立即补查一次。
      if (!this.shuttingDown && !this.activeTurns.has(id) && !this.hardInterrupts.has(id) && this.hasQueuedTasks(id)) {
        this.scheduleQueue(id);
      }
    });
  }

  private async drainQueue(id: string) {
    while (!this.shuttingDown && !this.activeTurns.has(id) && !this.hardInterrupts.has(id)) {
      const queue = this.queues.get(id);
      const task = queue?.shift();
      if (!task) { this.queues.delete(id); return; }
      if (!queue?.length) this.queues.delete(id);
      const agentPrompt = this.queuedAgentPrompts.get(task.id) ?? task.prompt;
      const riskPolicy = this.queuedRiskPolicies.get(task.id);
      this.queuedAgentPrompts.delete(task.id);
      this.queuedRiskPolicies.delete(task.id);
      try { await this.runTask(id, task, agentPrompt, riskPolicy); }
      catch (error) {
        // 若另一条路径（如直接 send）在 active(id) 间隙抢先拿到了 activeTurns，
        // 把本条任务放回队首等待前一条结束再派发，而不是把整个队列判失败。
        if (error instanceof RuntimeError && error.code === 'TURN_IN_PROGRESS') {
          const currentQueue = this.queues.get(id) ?? [];
          currentQueue.unshift(task);
          this.queues.set(id, currentQueue);
          if (agentPrompt !== task.prompt) this.queuedAgentPrompts.set(task.id, agentPrompt);
          if (riskPolicy) this.queuedRiskPolicies.set(task.id, riskPolicy);
          return;
        }
        // A prompt/SDK failure only fails the current task. recoverSessionAfterTask
        // restores a reusable shared session to idle, so later queued work must
        // still get its own attempt instead of being failed without execution.
        const session = await this.repos.sessions.get(id);
        if (session && !session.archivedAt && session.state === 'idle') continue;
        await this.failRemainingQueue(id);
        return;
      }
    }
  }

  // If one queued task cannot run (e.g. the session entered a hard `failed`
  // state), the rest of the in-memory queue can never drain. Persist them as
  // `failed` instead of leaving them dangling in `queued` (which previously
  // produced "Unknown queued task" on cancel and stuck records in storage).
  private async failRemainingQueue(id: string) {
    const remaining = this.queues.get(id) ?? [];
    this.queues.delete(id);
    for (const task of remaining) {
      this.queuedAgentPrompts.delete(task.id);
      this.queuedRiskPolicies.delete(task.id);
      try { await this.saveTask(task, 'failed'); } catch { /* best-effort */ }
    }
  }

  async cancelQueued(id: string, taskId: string) {
    const queue = this.queues.get(id) ?? [];
    const index = queue.findIndex(task => task.id === taskId);
    if (index < 0) throw new RuntimeError('QUEUED_TASK_NOT_FOUND', `Unknown queued task: ${taskId}`, 404);
    const [task] = queue.splice(index, 1);
    if (!queue.length) this.queues.delete(id);
    this.queuedAgentPrompts.delete(taskId);
    this.queuedRiskPolicies.delete(taskId);
    await this.saveTask(task!, 'cancelled');
    return task;
  }

  private async promoteQueuedTaskWithInterrupt(
    id: string,
    taskId: string,
    outcome: Extract<SteerQueuedOutcome, 'promoted' | 'fallback_interrupt'> = 'promoted'
  ): Promise<TaskRecord & { steerOutcome: SteerQueuedOutcome }> {
    const queue = this.queues.get(id) ?? [];
    const index = queue.findIndex(task => task.id === taskId);
    if (index < 0) throw new RuntimeError('QUEUED_TASK_NOT_FOUND', `Unknown queued task: ${taskId}`, 404);
    const [task] = queue.splice(index, 1);
    queue.unshift(task!);
    this.queues.set(id, queue);
    try {
      if (this.activeTurns.has(id)) await this.terminateCurrentTurn(id);
    } finally {
      this.scheduleQueue(id);
    }
    return { ...task!, steerOutcome: outcome };
  }

  async steerQueued(id: string, taskId: string, options?: SteerQueuedOptions): Promise<TaskRecord & { steerOutcome?: SteerQueuedOutcome }> {
    const { session, driver } = await this.active(id);
    if (['stopped', 'failed'].includes(session.state)) throw new RuntimeError('INVALID_STATE', `Cannot steer while session is ${session.state}`, 409);
    if (this.inFlightSteers.has(taskId)) {
      throw new RuntimeError('STEERING_IN_PROGRESS', `Task is already being steered: ${taskId}`, 409);
    }
    const queue = this.queues.get(id) ?? [];
    const index = queue.findIndex(task => task.id === taskId);
    if (index < 0) throw new RuntimeError('QUEUED_TASK_NOT_FOUND', `Unknown queued task: ${taskId}`, 404);

    const mode = options?.mode ?? 'interrupt';
    if (mode !== 'mid-turn') {
      return this.promoteQueuedTaskWithInterrupt(id, taskId, 'promoted');
    }

    const fallbackToInterrupt = options?.fallbackToInterrupt === true;
    // 当前无运行中轮次（例如原轮次刚结束）：无需打断，直接置顶排空执行即可。
    if (!this.activeTurns.has(id)) {
      const [task] = queue.splice(index, 1);
      queue.unshift(task!);
      this.queues.set(id, queue);
      this.scheduleQueue(id);
      return { ...task!, steerOutcome: 'promoted' };
    }

    // 工具风险策略守卫：排队任务与当前运行轮次的风控策略不一致时，严禁注入绕过权限门禁。
    const activePolicy = this.activeRiskPolicies.get(id);
    const queuedPolicy = this.queuedRiskPolicies.get(taskId);
    if (!sameToolRiskPolicy(activePolicy, queuedPolicy)) {
      if (fallbackToInterrupt) return this.promoteQueuedTaskWithInterrupt(id, taskId, 'fallback_interrupt');
      throw new RuntimeError('STEERING_RISK_POLICY', 'Queued task tool risk policy does not match the active turn', 409);
    }

    // 能力检查：Herdr 引擎或未实现/明确声明不支持 _session/steering 的驱动安全拒绝，绝不意外打断。
    const hasSteerFn = Boolean(driver && (typeof driver.steerMidTurn === 'function' || typeof driver.steer === 'function'));
    const driverSupports = driver?.supportsMidTurnSteering?.();
    if (session.engine === 'herder' || !hasSteerFn || driverSupports === false) {
      if (fallbackToInterrupt) return this.promoteQueuedTaskWithInterrupt(id, taskId, 'fallback_interrupt');
      throw new RuntimeError('STEERING_UNSUPPORTED', 'Current agent or execution engine does not support native mid-turn steering', 409);
    }

    const [task] = queue.splice(index, 1);
    if (!queue.length) this.queues.delete(id);
    const agentPrompt = this.queuedAgentPrompts.get(taskId) ?? task!.prompt;
    const riskPolicy = this.queuedRiskPolicies.get(taskId);
    this.queuedAgentPrompts.delete(taskId);
    this.queuedRiskPolicies.delete(taskId);
    const activeTaskId = this.activeTasks.get(id)?.id;

    let cancelPromise: Promise<void> | undefined;
    const steerEntry: {
      sessionId: string;
      task: TaskRecord;
      promise: Promise<unknown>;
      cancelledByStop: boolean;
      cancel: () => Promise<void>;
    } = {
      sessionId: id,
      task: task!,
      promise: Promise.resolve(),
      cancelledByStop: false,
      cancel: () => {
        if (task!.status === 'steered' || task!.status === 'cancelled') return Promise.resolve();
        if (!cancelPromise) {
          cancelPromise = this.saveTask(task!, 'cancelled').catch(() => undefined);
        }
        return cancelPromise;
      }
    };

    const restoreOrCancel = async (position: 'front' | 'original'): Promise<'queued' | 'cancelled'> => {
      if (this.shuttingDown || steerEntry.cancelledByStop) {
        await steerEntry.cancel();
        return 'cancelled';
      }
      const latestSession = await this.repos.sessions.get(id).catch(() => undefined);
      if (!latestSession || latestSession.archivedAt || ['stopped', 'failed'].includes(latestSession.state)) {
        await steerEntry.cancel();
        return 'cancelled';
      }
      const currentQueue = this.queues.get(id) ?? [];
      if (position === 'front') currentQueue.unshift(task!);
      else currentQueue.splice(Math.min(index, currentQueue.length), 0, task!);
      this.queues.set(id, currentQueue);
      if (agentPrompt !== task!.prompt) this.queuedAgentPrompts.set(taskId, agentPrompt);
      if (riskPolicy) this.queuedRiskPolicies.set(taskId, riskPolicy);
      return 'queued';
    };

    this.inFlightSteers.set(taskId, steerEntry);
    const runSteer = (async (): Promise<TaskRecord & { steerOutcome?: SteerQueuedOutcome }> => {
      let result: AcpSteerResult;
      try {
        if (typeof driver!.steerMidTurn === 'function') {
          result = await driver!.steerMidTurn(agentPrompt);
        } else {
          const injected = await driver!.steer!(agentPrompt);
          result = injected ? { outcome: 'injected' } : { outcome: 'idle' };
        }
      } catch (error) {
        if (steerEntry.cancelledByStop || this.shuttingDown) {
          await steerEntry.cancel();
          return { ...task! };
        }
        const restored = await restoreOrCancel('original');
        if (restored === 'queued') this.scheduleQueue(id);
        throw error;
      }

      if (steerEntry.cancelledByStop || this.shuttingDown) {
        await steerEntry.cancel();
        return { ...task! };
      }

      if (result.outcome === 'injected') {
        task!.sentPrompt = agentPrompt;
        await this.saveTask(task!, 'steered');
        // 写入不带 taskId 的 user 文本事件（使用 steeredTaskId + targetTaskId）：
        // 1) 不截断原运行轮次的 SQLite turnRange / listTurns 与飞书 eventsForRuntimeTask；
        // 2) Web 时间线可直接展示已注入的引导内容，并避免重复生成合成气泡。
        await this.emit(id, 'text', {
          text: task!.prompt,
          role: 'user',
          steeredTaskId: task!.id,
          steered: true,
          ...(activeTaskId ? { targetTaskId: activeTaskId } : {}),
          ...(task!.origin ? { origin: task!.origin } : {})
        });
        return { ...task!, steerOutcome: 'injected' };
      }

      if (result.outcome === 'unsupported') {
        const restored = await restoreOrCancel('original');
        if (restored === 'cancelled') {
          return { ...task! };
        }
        if (fallbackToInterrupt) return this.promoteQueuedTaskWithInterrupt(id, taskId, 'fallback_interrupt');
        this.scheduleQueue(id);
        throw new RuntimeError('STEERING_UNSUPPORTED', result.reason || 'Current agent does not support native mid-turn steering', 409);
      }

      // outcome === 'idle'（注入前原轮次已自然结束或变更）：无损退回队首并立即调度执行，不丢消息。
      const restored = await restoreOrCancel('front');
      if (restored === 'cancelled') return { ...task! };
      this.scheduleQueue(id);
      return { ...task!, steerOutcome: 'requeued' };
    })();

    steerEntry.promise = runSteer;
    try {
      return await runSteer;
    } finally {
      if (this.inFlightSteers.get(taskId) === steerEntry) {
        this.inFlightSteers.delete(taskId);
      }
    }
  }

  async updateQueued(id: string, taskId: string, prompt: string, agentPrompt?: string) {
    const normalized = prompt.trim();
    if (!normalized) throw new RuntimeError('INVALID_PROMPT', 'Prompt must not be empty', 400);
    const queue = this.queues.get(id) ?? [];
    const task = queue.find(item => item.id === taskId);
    if (!task) throw new RuntimeError('QUEUED_TASK_NOT_FOUND', `Unknown queued task: ${taskId}`, 404);
    task.prompt = normalized;
    task.updatedAt = now();
    // 注入消息合并时可见短句和完整内容要分开传；未传 agentPrompt 时沿用旧行为。
    if (agentPrompt !== undefined) {
      const normalizedAgentPrompt = agentPrompt.trim();
      if (!normalizedAgentPrompt) throw new RuntimeError('INVALID_PROMPT', 'Agent prompt must not be empty', 400);
      if (normalizedAgentPrompt !== normalized) this.queuedAgentPrompts.set(taskId, normalizedAgentPrompt);
      else this.queuedAgentPrompts.delete(taskId);
    } else if (this.queuedAgentPrompts.has(taskId)) this.queuedAgentPrompts.set(taskId, normalized);
    await this.saveTask(task, 'queued');
    return task;
  }

  private async cancelSessionQueue(id: string) {
    const queue = this.queues.get(id) ?? [];
    this.queues.delete(id);
    await Promise.all(queue.map(task => { this.queuedAgentPrompts.delete(task.id); this.queuedRiskPolicies.delete(task.id); return this.saveTask(task, 'cancelled'); }));
  }

  async interrupt(id: string) {
    const { session, driver } = await this.active(id);
    if (!driver) {
      const pendingStart = this.pendingStarts.get(id);
      if (pendingStart) {
        pendingStart.aborted = true;
        this.pendingStarts.delete(id);
        this.interruptedTurns.add(id);
        await this.saveState(session, 'interrupting');
        try { await pendingStart.driver.stop({ discardSession: true }); } catch { /* ignore */ }
        await this.cancelSessionQueue(id);
        const latest = (await this.repos.sessions.get(id)) ?? session;
        if (latest.state !== 'interrupted' && latest.state !== 'stopped') {
          await this.saveState(latest, 'interrupted', undefined, 'user');
        }
        return;
      }
      // 若会话无活跃驱动和轮次、却因异常/外部写入残留了忙碌状态，允许用户点停止将其归位并继续排空队列。
      if (session.sshHost && session.engineMeta?.sshDetached && session.engineMeta.remoteTurnId) {
        await cancelRemoteSshSession({
          sshHost: session.sshHost,
          sessionId: session.id,
          remoteHostId: session.engineMeta.remoteHostId,
          reason: 'AgentDock interrupt',
          transport: this.options.sshDetachedTransport
        });
      }
      if (!this.activeTurns.has(id) && ['starting', 'thinking', 'running_tool', 'waiting_for_permission', 'interrupting'].includes(session.state)) {
        await this.saveState(session, 'interrupted', undefined, 'user');
        this.scheduleQueue(id);
        return;
      }
      throw new RuntimeError('SESSION_DISCONNECTED', 'Session is disconnected', 409);
    }
    const hadActiveTurn = this.activeTurns.has(id);
    if (hadActiveTurn) this.interruptedTurns.add(id);
    await this.saveState(session, 'interrupting');
    await this.settleHerderBlockedPermissions(id, 'rejected', 'interrupted').catch(() => undefined);
    try {
      await driver.interrupt();
    } catch (error) {
      if (hadActiveTurn && !this.activeTurns.has(id)) this.interruptedTurns.delete(id);
      if (!this.activeTurns.has(id)) {
        await this.saveState(session, 'interrupted', undefined, 'user').catch(() => undefined);
        this.scheduleQueue(id);
      }
      throw error;
    }
    const latest = (await this.repos.sessions.get(id)) ?? session;
    if (latest.state !== 'interrupted' && latest.state !== 'stopped') {
      await this.saveState(latest, 'interrupted', undefined, 'user');
    }
  }
  async setRiskPolicy(id: string, policy?: ToolRiskPolicy) {
    const { session, driver } = await this.active(id);
    await this.applyRiskPolicy(session, driver, policy);
  }
  private async withConfigLock<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.configLocks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tail = next.then(() => undefined, () => undefined);
    this.configLocks.set(id, tail);
    try { return await next; }
    finally { if (this.configLocks.get(id) === tail) this.configLocks.delete(id); }
  }
  private queuePendingRuntimeConfig(id: string, patch: { model?: string; reasoningEffort?: string; fastMode?: boolean }) {
    const existing = this.pendingRuntimeConfigs.get(id) ?? {};
    this.pendingRuntimeConfigs.set(id, { ...existing, ...patch });
  }
  private clearPendingRuntimeConfigField(id: string, field: 'model' | 'reasoningEffort' | 'fastMode') {
    const existing = this.pendingRuntimeConfigs.get(id);
    if (!existing) return;
    delete existing[field];
    if (existing.model === undefined && existing.reasoningEffort === undefined && existing.fastMode === undefined) {
      this.pendingRuntimeConfigs.delete(id);
    }
  }
  private async flushPendingRuntimeConfig(id: string, session: Session, driver: AgentDriver, hadLiveDriver: boolean) {
    const pending = this.pendingRuntimeConfigs.get(id);
    if (!pending) return;
    this.pendingRuntimeConfigs.delete(id);
    // 若刚才重新拉起了新 driver，它启动时已从 SQLite 读入最新配置，无需二次重放。
    if (!hadLiveDriver) return;
    const latest = (await this.repos.sessions.get(id)) ?? session;
    if (pending.model !== undefined && driver.setModel) {
      try {
        await driver.setModel(pending.model);
        const effectiveModel = driver.getCurrentModel?.()?.trim() || pending.model;
        const driverEffort = driver.getCurrentReasoningEffort ? driver.getCurrentReasoningEffort() : undefined;
        session.model = effectiveModel;
        if (effectiveModel !== pending.model || (driver.getCurrentReasoningEffort && driverEffort !== session.reasoningEffort)) {
          const refreshed = (await this.repos.sessions.get(id)) ?? session;
          refreshed.model = effectiveModel;
          if (driver.getCurrentReasoningEffort && driverEffort !== refreshed.reasoningEffort) {
            refreshed.reasoningEffort = driverEffort;
            session.reasoningEffort = driverEffort;
          }
          refreshed.updatedAt = now();
          await this.repos.sessions.save(refreshed);
        }
        const outcome = driver.consumeLastModelSwitchOutcome?.();
        if (outcome === 'rebuilt') {
          this.pendingContextBridge.add(id);
          await this.emit(id, 'status', {
            state: 'session_rebuilt',
            model: effectiveModel,
            message: `底层会话已随当前网关/模型配置自动重建，本轮将自动衔接历史上下文（当前模型：${formatModelDisplayId(effectiveModel)}）。`
          }).catch(() => undefined);
        } else {
          this.recentlySwitchedSessions.add(id);
        }
        const agent = await this.repos.agents.get(session.agentId).catch(() => undefined);
        if (agent) await this.recordDriverFingerprint(id, this.configureAgentForSession(agent, { ...session, model: effectiveModel }));
      } catch (error) {
        const message = `应用待生效模型「${formatModelDisplayId(pending.model)}」失败，将继续使用当前模型：${error instanceof Error ? error.message : String(error)}`;
        await this.emit(id, 'status', { state: latest.state, warning: message }).catch(() => undefined);
      }
    }
    if (pending.reasoningEffort !== undefined && driver.setReasoningEffort) {
      try {
        await driver.setReasoningEffort(pending.reasoningEffort);
        session.reasoningEffort = pending.reasoningEffort;
      } catch (error) {
        const message = `应用待生效思考深度「${pending.reasoningEffort}」失败，将继续使用当前配置：${error instanceof Error ? error.message : String(error)}`;
        await this.emit(id, 'status', { state: latest.state, warning: message }).catch(() => undefined);
      }
    }
    if (pending.fastMode !== undefined && driver.setFastMode) {
      try {
        await driver.setFastMode(pending.fastMode);
        session.fastMode = pending.fastMode;
      } catch (error) {
        const message = `应用待生效 fast 模式失败，将继续使用当前配置：${error instanceof Error ? error.message : String(error)}`;
        await this.emit(id, 'status', { state: latest.state, warning: message }).catch(() => undefined);
      }
    }
  }
  getDiagnostics(): { activeDrivers: number; activeTurns: number } {
    return {
      activeDrivers: this.drivers.size,
      activeTurns: this.activeTurns.size
    };
  }
  getSessionConfigOptions(id: string): Array<Record<string, any>> | undefined {
    return this.drivers.get(id)?.getConfigOptions?.();
  }
  consumeLastModelSwitchRebuilt(id: string): boolean {
    const rebuilt = this.lastModelSwitchRebuilt.get(id) === true;
    this.lastModelSwitchRebuilt.delete(id);
    return rebuilt;
  }
  private collectConfigOptionModelValues(options: ReadonlyArray<Record<string, any>>): string[] {
    const modelOption = options.find(option => option?.id === 'model' || option?.category === 'model');
    if (!modelOption) return [];
    const values: string[] = [];
    const seen = new Set<string>();
    const push = (raw: unknown) => {
      if (typeof raw !== 'string') return;
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      values.push(trimmed);
    };
    push(modelOption.currentValue);
    const rawOptions = Array.isArray(modelOption.options) ? modelOption.options : [];
    for (const entry of rawOptions) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.value === 'string') {
        push(entry.value);
      } else if (Array.isArray(entry.options)) {
        for (const nested of entry.options) push(nested?.value);
      }
    }
    return values;
  }
  private configOptionsAdvertiseModel(options: ReadonlyArray<Record<string, any>>, model: string): boolean {
    const values = this.collectConfigOptionModelValues(options);
    return Boolean(resolveAdvertisedModelValue(model, values));
  }
  /**
   * 复用同 Agent 活跃会话内存中已缓存的 ACP configOptions，避免模型探测频繁冷启动子进程（#26）。
   * 优先匹配相同 model 的本地活跃会话；忽略 SSH 远端会话与外部网关已变化的陈旧驱动，
   * 并在显式请求特定 model 时拒绝返回不包含该 model 的旧会话缓存（避免新上线模型被老会话目录误判失效）。
   */
  async getActiveSessionConfigOptions(agentId: string, model?: string): Promise<Array<Record<string, any>> | undefined> {
    let fallback: Array<Record<string, any>> | undefined;
    for (const [sessionId, driver] of this.drivers.entries()) {
      const options = driver.getConfigOptions?.();
      if (!Array.isArray(options) || !options.length) continue;
      const session = await this.repos.sessions.get(sessionId);
      if (!session || session.agentId !== agentId || session.sshHost || session.engine === 'herder') continue;
      if (await this.isDriverConfigStale(sessionId, session, driver)) continue;
      if (model && !this.configOptionsAdvertiseModel(options, model)) continue;
      if (!model || session.model === model) return options;
      if (!fallback) fallback = options;
    }
    return fallback;
  }
  async setModel(id: string, model: string) {
    const normalizedInput = model.trim();
    if (!normalizedInput) throw new RuntimeError('INVALID_MODEL', 'Model must not be empty', 400);
    const version = (this.modelVersions.get(id) ?? 0) + 1;
    this.modelVersions.set(id, version);
    return this.withConfigLock(id, async () => {
      const { session, driver } = await this.active(id);
      // 排队期间已有更新的模型选择入队：跳过过时的慢速 ACP 切换，直接返回最新快照。
      if (this.modelVersions.get(id) !== version) return session;
      // 若调用方传入了可读展示 ID（如 `magpie/workbuddy/deepseek-v4.1-flash`），仅在当前 Agent 真实通告的
      // wire 目录中唯一命中时对齐为原始 opaque wire 值；绝不凭空编造 JSON 数组。
      let normalized = normalizedInput;
      const liveOptions = driver?.getConfigOptions?.()
        ?? await this.getActiveSessionConfigOptions(session.agentId).catch(() => undefined);
      if (liveOptions?.length) {
        normalized = resolveAdvertisedModelValue(normalizedInput, this.collectConfigOptionModelValues(liveOptions)) ?? normalizedInput;
      } else {
        const configuredAgent = await this.repos.agents.get(session.agentId).catch(() => undefined);
        if (configuredAgent) {
          const verified = await this.resolveVerifiedModelIdsForValidation(configuredAgent).catch(() => undefined);
          if (verified?.length) {
            normalized = resolveAdvertisedModelValue(normalizedInput, verified) ?? normalizedInput;
          }
        }
      }
      if (session.model === normalized && session.state !== 'failed') {
        // 即使模型名相同，若外部网关配置已变更且存在陈旧驱动，回收旧驱动让下一轮切到新网关。
        if (driver && !this.activeTurns.has(id) && await this.isDriverConfigStale(id, session, driver)) {
          await this.evictDriver(id, driver, { discardSession: session.engine === 'herder' });
          if (session.engine === 'herder') await this.clearHerderPaneBinding(session);
          this.recentlySwitchedSessions.add(id);
        }
        return session;
      }
      let sessionRebuilt = false;
      let effectiveModel = normalized;
      let syncedReasoningEffort: { hasUpdate: boolean; value: string | undefined } = { hasUpdate: false, value: undefined };
      // 休眠会话（无活跃 ACP runtime）：禁止为一次下拉点击冷启动 CLI 进程；
      // 极速落库 SQLite 并通知前端，下次真正发消息唤醒 runtime 时会自动携带新模型。
      // 若后台 deferStart 正在启动中，同步记入 pendingRuntimeConfigs，待启动就绪后自动应用。
      if (!driver) {
        const agent = await this.repos.agents.get(session.agentId);
        if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${session.agentId}`, 404);
        if (this.pendingStarts.has(id)) {
          this.queuePendingRuntimeConfig(id, { model: normalized });
        } else {
          this.clearPendingRuntimeConfigField(id, 'model');
        }
        if (session.engine === 'herder') await this.clearHerderPaneBinding(session);
        this.recentlySwitchedSessions.add(id);
        this.lastModelSwitchRebuilt.delete(id);
      } else if (this.activeTurns.has(id)) {
        // 轮次执行中切模型：禁止把 PATCH /config 堵在长耗时轮次后面；立即落库并延迟到下一轮发送前应用（#26）。
        if (!driver.setModel) throw new RuntimeError('MODEL_SWITCH_UNSUPPORTED', `Agent ${session.agentId} does not support runtime model switching`, 422);
        this.queuePendingRuntimeConfig(id, { model: normalized });
        this.recentlySwitchedSessions.add(id);
        this.lastModelSwitchRebuilt.delete(id);
      } else {
        if (!driver.setModel) throw new RuntimeError('MODEL_SWITCH_UNSUPPORTED', `Agent ${session.agentId} does not support runtime model switching`, 422);
        try { await driver.setModel(normalized); }
        catch (error) {
          if (this.modelVersions.get(id) !== version) return (await this.repos.sessions.get(id)) ?? session;
          const wrapped = new RuntimeError('MODEL_SWITCH_FAILED', error instanceof Error ? error.message : String(error), 422);
          if (error instanceof AcpModelSwitchError) {
            (wrapped as RuntimeError & { configOptions?: Array<Record<string, any>>; availableModels?: string[] }).configOptions = error.configOptions;
            (wrapped as RuntimeError & { configOptions?: Array<Record<string, any>>; availableModels?: string[] }).availableModels = error.availableModels;
          }
          throw wrapped;
        }
        if (this.modelVersions.get(id) !== version) return (await this.repos.sessions.get(id)) ?? session;
        effectiveModel = driver.getCurrentModel?.()?.trim() || normalized;
        if (typeof driver.getCurrentReasoningEffort === 'function') {
          const driverEffort = driver.getCurrentReasoningEffort()?.trim() || undefined;
          if (driverEffort !== session.reasoningEffort) {
            syncedReasoningEffort = { hasUpdate: true, value: driverEffort };
          }
        }
        this.clearPendingRuntimeConfigField(id, 'model');
        const outcome = driver.consumeLastModelSwitchOutcome?.();
        if (outcome === 'rebuilt') {
          sessionRebuilt = true;
          this.pendingContextBridge.add(id);
          this.lastModelSwitchRebuilt.set(id, true);
        } else {
          this.recentlySwitchedSessions.add(id);
          this.lastModelSwitchRebuilt.delete(id);
        }
        const agent = await this.repos.agents.get(session.agentId).catch(() => undefined);
        if (agent) await this.recordDriverFingerprint(id, this.configureAgentForSession(agent, { ...session, model: effectiveModel }));
      }
      const latest = (await this.repos.sessions.get(id)) ?? session;
      latest.model = effectiveModel;
      if (syncedReasoningEffort.hasUpdate) {
        latest.reasoningEffort = syncedReasoningEffort.value;
      }
      if (latest.state === 'failed') {
        // 用户在失败会话上切换备用模型时自动复活为 idle，避免会话被永久锁死在 failed 终态。
        latest.state = 'idle';
        latest.error = undefined;
      }
      latest.updatedAt = now();
      await this.repos.sessions.save(latest);
      if (sessionRebuilt) {
        await this.emit(id, 'status', {
          state: 'session_rebuilt',
          model: effectiveModel,
          message: `底层会话已随当前网关/模型配置自动重建，下一轮将自动衔接历史上下文（当前模型：${formatModelDisplayId(effectiveModel)}）。`
        });
      }
      await this.emit(id, 'status', {
        state: latest.state,
        model: effectiveModel,
        ...(syncedReasoningEffort.hasUpdate && syncedReasoningEffort.value ? { reasoningEffort: syncedReasoningEffort.value } : {})
      });
      return latest;
    });
  }
  /**
   * Agent 推来的会话名。**不覆盖用户手改的名字**：`customTitle` 一旦存在就锁定，
   * 这里只把 `agentTitle` 落库，等用户清空自定义名后自然回退到它。
   *
   * 刻意**不发事件**（与 `setModel` 不同）：改配置是用户的一次明确操作，值得在轨迹里
   * 留一行；Agent 推标题是自动发生的元数据变更，往时间线里塞「会话名更新」只是噪声。
   * 列表侧靠 2s 轮询拿到新名字，已经连上 SSE 的页面最多晚 2 秒，不值得为它污染轨迹。
   */
  async setAgentTitle(session: Session, title: string | undefined) {
    const raw = normalizeSessionTitle(title);
    const firstPrompts = raw ? await this.repos.tasks.firstPromptBySessions([session.id]).catch(() => ({} as Record<string, string>)) : {};
    const firstPrompt = firstPrompts[session.id];
    if (raw && isPollutedAgentTitle(title, { firstPrompt })) {
      // 被协议/飞书信封污染的标题不落库；若库里残留的是历史脏标题则一并清掉，避免继续污染回退链。
      if (session.agentTitle && isPollutedAgentTitle(session.agentTitle, { firstPrompt })) {
        await this.repos.sessions.saveTitles(session.id, { agentTitle: null });
        session.agentTitle = null;
      }
      return this.withTitle(session, firstPrompt);
    }
    const normalized = raw;
    if ((session.agentTitle ?? '') === normalized) return this.withTitle(session, firstPrompt);
    // 走 saveTitles 而不是 save：这里的 session 是 driver 注册时绑定的那份，
    // 本轮收尾的整行 save 用的是另一次 active() 读出来的新快照，用 save 会被覆盖回 null。
    await this.repos.sessions.saveTitles(session.id, { agentTitle: normalized || null });
    session.agentTitle = normalized || null;
    return this.withTitle(session, firstPrompt);
  }
  /**
   * 用户手动改名。空串/null 表示「恢复自动命名」（清掉 `customTitle`，回落到 Agent 名 / 首条 prompt），
   * 而不是存一个空标题——否则侧栏会出现一行没有名字的会话。
   */
  async setSessionTitle(id: string, title: string | null | undefined) {
    const normalized = (title ?? '').replace(/\s+/g, ' ').trim();
    if (normalized.length > SESSION_TITLE_MAX_CHARS) throw new RuntimeError('INVALID_SESSION_TITLE', `标题不能超过 ${SESSION_TITLE_MAX_CHARS} 个字符`, 400);
    const session = await this.repos.sessions.get(id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${id}`, 404);
    // 同上：整行 save 不写这两列，会话名一律走 saveTitles。
    await this.repos.sessions.saveTitles(id, { customTitle: normalized || null, updatedAt: now() });
    session.customTitle = normalized || null;
    const titled = await this.titledSession(session);
    await this.emit(id, 'status', { state: session.state, title: titled.title ?? null, titleSource: titled.titleSource ?? null });
    return titled;
  }
  async setReasoningEffort(id: string, reasoningEffort: string) {
    const normalized = reasoningEffort.trim();
    if (!normalized) throw new RuntimeError('INVALID_REASONING_EFFORT', 'Reasoning effort must not be empty', 400);
    const version = (this.reasoningVersions.get(id) ?? 0) + 1;
    this.reasoningVersions.set(id, version);
    return this.withConfigLock(id, async () => {
      const { session, driver } = await this.active(id);
      if (this.reasoningVersions.get(id) !== version) return session;
      if (session.reasoningEffort === normalized) return session;
      // 休眠会话（无活跃 ACP runtime）：直接持久化并立即返回，不为切思考深度冷启 CLI。
      // 若后台 deferStart 正在启动中，记入 pendingRuntimeConfigs 待启动就绪后应用。
      if (!driver) {
        const agent = await this.repos.agents.get(session.agentId);
        if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${session.agentId}`, 404);
        if (this.pendingStarts.has(id)) {
          this.queuePendingRuntimeConfig(id, { reasoningEffort: normalized });
        } else {
          this.clearPendingRuntimeConfigField(id, 'reasoningEffort');
        }
      } else if (this.activeTurns.has(id)) {
        // 轮次执行中切思考深度：立即落库并延迟到下一轮发送前应用，避免阻塞 PATCH /config（#26）。
        if (!driver.setReasoningEffort) throw new RuntimeError('REASONING_SWITCH_UNSUPPORTED', `Agent ${session.agentId} does not support runtime reasoning effort switching`, 422);
        this.queuePendingRuntimeConfig(id, { reasoningEffort: normalized });
      } else {
        if (!driver.setReasoningEffort) throw new RuntimeError('REASONING_SWITCH_UNSUPPORTED', `Agent ${session.agentId} does not support runtime reasoning effort switching`, 422);
        try { await driver.setReasoningEffort(normalized); }
        catch (error) {
          if (this.reasoningVersions.get(id) !== version) return (await this.repos.sessions.get(id)) ?? session;
          throw new RuntimeError('REASONING_SWITCH_FAILED', error instanceof Error ? error.message : String(error), 422);
        }
        if (this.reasoningVersions.get(id) !== version) return (await this.repos.sessions.get(id)) ?? session;
        this.clearPendingRuntimeConfigField(id, 'reasoningEffort');
      }
      const latest = (await this.repos.sessions.get(id)) ?? session;
      latest.reasoningEffort = normalized;
      latest.updatedAt = now();
      await this.repos.sessions.save(latest);
      await this.emit(id, 'status', { state: latest.state, reasoningEffort: normalized });
      return latest;
    });
  }
  /**
   * 切换或探测会话的 Codex ACP fast 模式（#31）：
   * - 明确区分非 Codex Agent、Herdr 引擎、或模型/账号未开放 `fast-mode` 的场景，返回诚实原因；
   * - 切换成功后持久化 `session.fastMode`，休眠唤醒/重连时由 AcpxAdapter 自动重放。
   */
  private isCodexCompatibleAgent(agent: AgentConfig | undefined, agentId: string): boolean {
    if (agentId === 'codex') return true;
    if (!agent) return false;
    return agent.id === 'codex'
      || agent.command.toLowerCase().includes('codex')
      || agent.args.some(arg => arg.toLowerCase().includes('codex'));
  }

  async setFastMode(id: string, enabled: boolean): Promise<Session> {
    return this.withConfigLock(id, async () => {
      const { session, driver: existingDriver } = await this.active(id);
      if (['stopped', 'failed'].includes(session.state)) {
        throw new RuntimeError('INVALID_STATE', `会话当前处于 ${session.state} 状态，无法切换 fast 模式。`, 409);
      }
      const agent = await this.repos.agents.get(session.agentId);
      if (session.engine === 'herder') {
        throw new RuntimeError('FAST_MODE_UNSUPPORTED', '当前会话使用 Herdr PTY 执行引擎，不支持通过 ACP 切换 Codex fast 模式。', 422);
      }
      if (!existingDriver && !this.isCodexCompatibleAgent(agent, session.agentId)) {
        throw new RuntimeError('FAST_MODE_UNSUPPORTED', `当前会话 Agent（${session.agentId}）不是 Codex，不支持 Codex fast 模式。`, 422);
      }
      if ((existingDriver && this.activeTurns.has(id)) || this.pendingStarts.has(id)) {
        const targetDriver = existingDriver ?? this.pendingStarts.get(id)?.driver;
        if (targetDriver && !targetDriver.setFastMode) {
          throw new RuntimeError('FAST_MODE_UNSUPPORTED', `当前会话 Agent（${session.agentId}）的协议驱动不支持 fast 模式切换。`, 422);
        }
        this.queuePendingRuntimeConfig(id, { fastMode: enabled });
      } else {
        let driver = existingDriver;
        if (!driver) {
          try {
            driver = await this.reconnect(session);
          } catch (error) {
            const detail = describeAcpError(error);
            throw new RuntimeError('FAST_MODE_SWITCH_FAILED', `唤醒 Codex 会话以切换 fast 模式失败：${detail}`, 503);
          }
        }
        if (!driver.setFastMode) {
          throw new RuntimeError('FAST_MODE_UNSUPPORTED', `当前会话 Agent（${session.agentId}）的协议驱动不支持 fast 模式切换。`, 422);
        }
        try {
          await driver.setFastMode(enabled);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const unsupported = /不支持|未开放|does not support|not advertise|unsupported/i.test(message);
          throw new RuntimeError(unsupported ? 'FAST_MODE_UNSUPPORTED' : 'FAST_MODE_SWITCH_FAILED', message, 422);
        }
        this.clearPendingRuntimeConfigField(id, 'fastMode');
      }
      const latest = (await this.repos.sessions.get(id)) ?? session;
      latest.fastMode = enabled;
      latest.updatedAt = now();
      await this.repos.sessions.save(latest);
      await this.emit(id, 'status', { state: latest.state, fastMode: enabled });
      return latest;
    });
  }

  async getFastModeStatus(id: string, options: { probe?: boolean } = {}): Promise<SessionFastModeStatus> {
    const { session, driver: existingDriver } = await this.active(id);
    const agent = await this.repos.agents.get(session.agentId);
    const base = {
      agentId: session.agentId,
      ...(session.model ? { model: session.model } : {})
    };
    if (session.engine === 'herder') {
      return {
        ...base,
        supported: false,
        enabled: false,
        reason: '当前会话使用 Herdr PTY 执行引擎，不支持通过 ACP 切换 Codex fast 模式。'
      };
    }
    if (!existingDriver && !this.isCodexCompatibleAgent(agent, session.agentId)) {
      return {
        ...base,
        supported: false,
        enabled: false,
        reason: `当前会话 Agent（${session.agentId}）不是 Codex，不支持 Codex fast 模式。`
      };
    }
    let driver = existingDriver;
    if (!driver && options.probe !== false && !['stopped', 'failed'].includes(session.state)) {
      try {
        driver = await this.reconnect(session);
      } catch (error) {
        return {
          ...base,
          supported: false,
          enabled: Boolean(session.fastMode),
          reason: `无法连接 Codex 会话探测 fast 模式能力：${describeAcpError(error)}`
        };
      }
    }
    if (driver?.getFastModeStatus) {
      try {
        const live = await driver.getFastModeStatus();
        return {
          ...base,
          supported: live.supported,
          enabled: live.supported ? live.enabled : false,
          ...(live.reason ? { reason: live.reason } : {})
        };
      } catch (error) {
        return {
          ...base,
          supported: false,
          enabled: Boolean(session.fastMode),
          reason: error instanceof Error ? error.message : String(error)
        };
      }
    }
    if (driver && !driver.setFastMode) {
      return {
        ...base,
        supported: false,
        enabled: false,
        reason: `当前会话 Agent（${session.agentId}）的协议驱动不支持 fast 模式。`
      };
    }
    return {
      ...base,
      supported: this.isCodexCompatibleAgent(agent, session.agentId),
      enabled: Boolean(session.fastMode)
    };
  }
  /**
   * 极速更新会话级纯 XML 交互插件开关映射（每个插件支持 `true` / `false` / `null`=跟随全局）。
   * 纯本地元数据更新：绝不为切换插件冷启动或触碰 CLI/ACP 驱动进程，落库后立即通过 SSE 广播。
   */
  async setOutputPlugins(id: string, patch: Record<string, boolean | null>): Promise<Session> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new RuntimeError('INVALID_OUTPUT_PLUGINS', 'outputPlugins must be an object mapping pluginId to boolean or null', 400);
    }
    const entries = Object.entries(patch);
    if (!entries.length) {
      throw new RuntimeError('INVALID_OUTPUT_PLUGINS', 'outputPlugins patch must not be empty', 400);
    }
    for (const [key, value] of entries) {
      if (!key.trim() || (value !== null && typeof value !== 'boolean')) {
        throw new RuntimeError('INVALID_OUTPUT_PLUGINS', `outputPlugins["${key}"] must be boolean or null`, 400);
      }
    }
    const session = await this.repos.sessions.get(id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${id}`, 404);
    if (session.archivedAt) throw new RuntimeError('SESSION_ARCHIVED', 'Archived sessions are read-only', 409);

    const currentNormalized = normalizeSessionOutputPlugins(session.outputPlugins, session.askUserQuestionEnabled);
    const merged = mergeSessionOutputPluginsPatch(currentNormalized, patch);
    const nextAskEnabled = typeof merged[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID] === 'boolean'
      ? merged[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]
      : null;

    const currentKeys = Object.keys(currentNormalized).sort();
    const nextKeys = Object.keys(merged).sort();
    const unchanged = currentKeys.length === nextKeys.length
      && currentKeys.every((key, idx) => key === nextKeys[idx] && currentNormalized[key] === merged[key]);
    if (unchanged) {
      return this.titledSession({
        ...session,
        askUserQuestionEnabled: nextAskEnabled,
        ...(nextKeys.length ? { outputPlugins: merged } : { outputPlugins: undefined })
      });
    }

    const updatedAt = now();
    await this.repos.sessions.saveOutputPlugins(id, merged, updatedAt);
    const updated: Session = {
      ...session,
      askUserQuestionEnabled: nextAskEnabled,
      ...(nextKeys.length ? { outputPlugins: merged } : { outputPlugins: undefined }),
      updatedAt
    };
    await this.emit(id, 'status', {
      state: updated.state,
      askUserQuestionEnabled: nextAskEnabled,
      outputPlugins: merged
    });
    return this.titledSession(updated);
  }
  /**
   * 极速更新会话级 XML 询问卡片开关（向后兼容入口，自动同步到 `outputPlugins['builtin:ask-user-question']`）。
   */
  async setAskUserQuestionEnabled(id: string, enabled: boolean | null): Promise<Session> {
    if (enabled !== null && typeof enabled !== 'boolean') {
      throw new RuntimeError('INVALID_ASK_USER_QUESTION_ENABLED', 'askUserQuestionEnabled must be boolean or null', 400);
    }
    return this.setOutputPlugins(id, { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: enabled });
  }
  /**
   * 极速更新会话级 SuperAgent 编排模式与可选最大嵌套深度（纯本地元数据更新，绝不重启底层 CLI/ACP 驱动进程）。
   * 落库走窄写入口并立即通过 SSE 广播，确保运行中切换不被轮次收尾整行 save 覆写。
   */
  async setOrchestratorMode(
    id: string,
    patch: { orchestratorMode?: SessionOrchestratorMode | null; orchestratorMaxDepth?: number | null }
  ): Promise<Session> {
    if (!patch || typeof patch !== 'object') {
      throw new RuntimeError('INVALID_ORCHESTRATOR_CONFIG', 'orchestrator config patch is required', 400);
    }
    const hasMode = Object.prototype.hasOwnProperty.call(patch, 'orchestratorMode') && patch.orchestratorMode !== undefined;
    const hasMaxDepth = Object.prototype.hasOwnProperty.call(patch, 'orchestratorMaxDepth') && patch.orchestratorMaxDepth !== undefined;
    if (!hasMode && !hasMaxDepth) {
      throw new RuntimeError('INVALID_ORCHESTRATOR_CONFIG', 'orchestratorMode or orchestratorMaxDepth is required', 400);
    }
    if (hasMode && patch.orchestratorMode !== null && !isSessionOrchestratorMode(patch.orchestratorMode)) {
      throw new RuntimeError('INVALID_ORCHESTRATOR_CONFIG', 'orchestratorMode must be off, on, once, or null', 400);
    }
    if (hasMaxDepth && patch.orchestratorMaxDepth !== null) {
      if (
        typeof patch.orchestratorMaxDepth !== 'number'
        || !Number.isInteger(patch.orchestratorMaxDepth)
        || patch.orchestratorMaxDepth < 0
        || patch.orchestratorMaxDepth > MAX_ORCHESTRATION_MAX_DEPTH
      ) {
        throw new RuntimeError(
          'INVALID_ORCHESTRATOR_CONFIG',
          `orchestratorMaxDepth must be an integer between 0 and ${MAX_ORCHESTRATION_MAX_DEPTH}, or null`,
          400
        );
      }
    }
    const session = await this.repos.sessions.get(id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${id}`, 404);
    if (session.archivedAt) throw new RuntimeError('SESSION_ARCHIVED', 'Archived sessions are read-only', 409);

    const nextMode: SessionOrchestratorMode | undefined = hasMode
      ? (patch.orchestratorMode === null || patch.orchestratorMode === 'off' ? 'off' : patch.orchestratorMode)
      : session.orchestratorMode;
    const nextMaxDepth: number | null = hasMaxDepth
      ? (patch.orchestratorMaxDepth ?? null)
      : (session.orchestratorMaxDepth ?? null);

    const updatedAt = now();
    if (typeof this.repos.sessions.saveOrchestratorConfig === 'function') {
      await this.repos.sessions.saveOrchestratorConfig(
        id,
        {
          ...(hasMode ? { orchestratorMode: nextMode ?? null } : {}),
          ...(hasMaxDepth ? { orchestratorMaxDepth: nextMaxDepth } : {})
        },
        updatedAt
      );
    } else {
      await this.repos.sessions.save({
        ...session,
        ...(nextMode ? { orchestratorMode: nextMode } : {}),
        ...(nextMaxDepth !== null ? { orchestratorMaxDepth: nextMaxDepth } : { orchestratorMaxDepth: null }),
        updatedAt
      });
    }
    const updated: Session = {
      ...session,
      ...(nextMode ? { orchestratorMode: nextMode } : { orchestratorMode: undefined }),
      orchestratorMaxDepth: nextMaxDepth,
      updatedAt
    };
    await this.emit(id, 'status', {
      state: updated.state,
      orchestratorMode: nextMode ?? 'off',
      orchestratorMaxDepth: nextMaxDepth
    });
    return this.titledSession(updated);
  }
  private waitForTurn(id: string) {
    if (!this.activeTurns.has(id)) return Promise.resolve();
    return new Promise<void>(resolve => { const waiters = this.turnWaiters.get(id) ?? new Set(); waiters.add(resolve); this.turnWaiters.set(id, waiters); });
  }
  private async terminateCurrentTurn(id: string) {
    const { session, driver } = await this.active(id);
    if (!driver) {
      await this.waitForTurn(id);
      return;
    }
    this.interruptedTurns.add(id);
    this.hardInterrupts.add(id);
    try {
      await this.saveState(session, 'interrupting');
      try {
        // 仅停止当前活跃驱动；重连必须恢复既有持久化会话上下文，不能丢弃会话状态。
        await driver.stop();
      } catch {
        // 旧驱动可能已退出或会话文件已回收；仍需等当前轮次退出并清掉 hardInterrupts，
        // 否则后续队列会被永久锁死。
      }
      await this.waitForTurn(id);
      if (this.drivers.get(id) === driver) this.drivers.delete(id);
      // 换 driver 之后，旧进程起的后台调用不会再推进度；留着只会让新进程的同名 id 被认成跨轮调用。
      this.openToolCalls.delete(id);
      const latest = (await this.repos.sessions.get(id)) ?? session;
      if (latest.state !== 'interrupted' && latest.state !== 'stopped') {
        await this.saveState(latest, 'interrupted', undefined, 'user');
      }
    } finally {
      this.hardInterrupts.delete(id);
      this.interruptedTurns.delete(id);
    }
  }
  async pause(id: string) { const { session } = await this.active(id); const agent = await this.repos.agents.get(session.agentId); if (!agent?.capabilities.pause) throw new RuntimeError('UNSUPPORTED_CAPABILITY', `Agent ${agent?.name ?? session.agentId} does not support pause/resume`, 422); await this.interrupt(id); }
  async resume(id: string) {
    const { session } = await this.active(id);
    const agent = await this.repos.agents.get(session.agentId);
    if (!agent?.capabilities.resume) throw new RuntimeError('UNSUPPORTED_CAPABILITY', `Agent ${agent?.name ?? session.agentId} does not support resume`, 422);
    let driver = this.drivers.get(id);
    if (this.activeTurns.has(id) && driver?.reconnectNow) {
      // 正在重连远端脱机任务时，resume() 立即触发一次重连尝试而不覆盖运行态。
      driver.reconnectNow();
      return;
    }
    if (!driver) {
      const engineSettings = await this.getExecutionEngineSettings();
      const configured = this.configureAgentForSession(agent, session);
      driver = this.createDriverForSession(
        configured,
        session,
        session.protocol ?? (session.engine === 'herder' ? 'pty' : 'acp'),
        engineSettings,
        this.createExitHandler(session, () => driver),
        this.resumeOptions(session)
      );
      this.drivers.set(id, driver);
    }
    await driver.resume();
    await this.saveState(session, 'idle');
  }
  async stop(id: string) {
    const { session, driver } = await this.active(id);
    const pendingStart = this.pendingStarts.get(id);
    if (pendingStart) {
      pendingStart.aborted = true;
      this.pendingStarts.delete(id);
    }
    this.hardInterrupts.add(id);
    if (this.activeTurns.has(id)) this.interruptedTurns.add(id);
    const stoppingSteers = [...this.inFlightSteers.values()].filter(entry => entry.sessionId === id);
    for (const entry of stoppingSteers) entry.cancelledByStop = true;
    try {
      const targetDriver = driver ?? pendingStart?.driver;
      if (targetDriver) {
        try { await targetDriver.stop(pendingStart && !driver ? { discardSession: true } : undefined); }
        catch { /* 驱动可能已退出或记录已被回收，继续收尾队列与状态。 */ }
      } else if (session.sshHost && session.engineMeta?.sshDetached) {
        // 即使本地当前未挂载驱动（例如脱机空闲或重启断连中），显式 stop/archive 也必须终止远端托管进程。
        await terminateRemoteSshSession({
          sshHost: session.sshHost,
          sessionId: session.id,
          remoteHostId: session.engineMeta.remoteHostId,
          transport: this.options.sshDetachedTransport
        }).catch(() => undefined);
      }
      await this.waitForTurn(id);
      for (const entry of stoppingSteers) {
        await entry.cancel();
      }
      await this.cancelSessionQueue(id);
      if (session.sshHost && session.engineMeta?.sshDetached) {
        const cleanedMeta: SessionEngineMeta = {
          ...session.engineMeta,
          remoteConnectionState: 'detached'
        };
        delete cleanedMeta.remoteTurnId;
        delete cleanedMeta.remoteError;
        session.engineMeta = cleanedMeta;
        await this.repos.sessions.saveEngineMeta?.(id, cleanedMeta, now()).catch(() => undefined);
      }
    } finally {
      this.releaseSessionMemory(id);
    }
    await this.saveState(session, 'stopped');
  }
  /**
   * 回收尚未进入任何对话轮次的空壳孤儿会话（0 task、0 对话事件）：
   * 用于跨节点派活超时/中止或建会话断连后的确定性回滚清理；若会话已有真实任务或对话事件则 409 拒绝。
   */
  async discardOrphanSession(id: string): Promise<{ discarded: boolean; sessionId: string; reason?: string }> {
    const session = await this.repos.sessions.get(id);
    if (!session) {
      this.removeRecentSessionCreateBySessionId(id);
      return { discarded: false, sessionId: id, reason: 'not_found' };
    }
    const existingTasks = await this.repos.tasks.listBySession(id);
    if (existingTasks.length > 0 || this.activeTurns.has(id) || this.hasQueuedTasks(id)) {
      throw new RuntimeError('SESSION_NOT_ORPHAN', `会话 ${id} 已有任务记录，不能按空孤儿会话回收`, 409);
    }
    const existingEvents = await this.repos.events.list(id);
    const hasConversationEvents = existingEvents.some(evt => evt.type !== 'status' && evt.type !== 'error');
    if (hasConversationEvents) {
      throw new RuntimeError('SESSION_NOT_ORPHAN', `会话 ${id} 已有对话事件，不能按空孤儿会话回收`, 409);
    }

    const pendingStart = this.pendingStarts.get(id);
    if (pendingStart) {
      pendingStart.aborted = true;
      this.pendingStarts.delete(id);
    }
    const liveDriver = this.drivers.get(id);
    this.hardInterrupts.add(id);
    try {
      await (liveDriver ?? pendingStart?.driver)?.stop({ discardSession: true });
    } catch { /* 驱动可能尚未启动完成或已退出，继续清理记录 */ }
    this.releaseSessionMemory(id);
    this.removeRecentSessionCreateBySessionId(id);

    // 停驱动期间再次复核，杜绝并发 dispatch 竞态误删真实会话。
    const tasksAfterStop = await this.repos.tasks.listBySession(id);
    if (tasksAfterStop.length > 0) {
      throw new RuntimeError('SESSION_NOT_ORPHAN', `会话 ${id} 已有任务记录，不能按空孤儿会话回收`, 409);
    }
    if (typeof this.repos.sessions.delete === 'function') {
      const deleted = await this.repos.sessions.delete(id);
      return { discarded: deleted, sessionId: id };
    }
    const latest = (await this.repos.sessions.get(id)) ?? session;
    latest.archivedAt = now();
    latest.state = 'stopped';
    latest.updatedAt = latest.archivedAt;
    await this.repos.sessions.save(latest);
    return { discarded: true, sessionId: id };
  }
  /**
   * 按建会话幂等键回收孤儿会话：覆盖 Hub 在收到 `sessionId` 前即超时/取消、但远端恰在临界毫秒完成建会话的竞态。
   * 若对应键仍在启动中，立即中止并触发回收；若已建出空壳会话，走同样的非空安全校验后删除。
   */
  async discardOrphanSessionByIdempotencyKey(rawKey: string): Promise<{ discarded: boolean; sessionId?: string; reason?: string }> {
    const key = rawKey.trim();
    if (!key) return { discarded: false, reason: 'invalid_key' };
    this.pruneRecentSessionCreates();
    const entry = this.recentSessionCreates.get(key);
    if (!entry) return { discarded: false, reason: 'not_found' };
    if (entry.pending) {
      entry.abortController?.abort(new Error('Discarded by idempotencyKey'));
      const settled = await entry.pending.catch(() => undefined);
      const afterEntry = this.recentSessionCreates.get(key);
      const targetId = settled?.id ?? afterEntry?.sessionId;
      if (targetId) {
        const exists = await this.repos.sessions.get(targetId);
        if (exists) {
          return await this.discardOrphanSession(targetId);
        }
        this.recentSessionCreates.delete(key);
        return { discarded: true, sessionId: targetId };
      }
      this.recentSessionCreates.delete(key);
      return { discarded: true };
    }
    if (entry.sessionId) {
      return await this.discardOrphanSession(entry.sessionId);
    }
    this.recentSessionCreates.delete(key);
    return { discarded: false, reason: 'not_found' };
  }
  async archive(id: string, options?: { assertArchivable?: (sessionId: string) => Promise<void> | void }): Promise<Session> {
    const existingFlight = this.inFlightArchives.get(id);
    if (existingFlight) {
      // 同一会话已在归档中：仍先跑调用方的权限/主会话断言，随后复用同一份在途归档，避免重复 stop。
      await options?.assertArchivable?.(id);
      return existingFlight;
    }
    // 必须在第一个 await 之前同步写入 inFlightArchives，与 AssistantService.setMainSession 构成零缝隙同步互斥。
    const task = (async (): Promise<Session> => {
      const session = await this.repos.sessions.get(id);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${id}`, 404);
      if (session.archivedAt) return session;
      await options?.assertArchivable?.(id);
      await this.stop(id);
      // stop 完成后、正式写入 archivedAt 前再次校验，防止无守卫路径或异步窗口内主会话状态变化。
      await options?.assertArchivable?.(id);
      const stopped = (await this.repos.sessions.get(id)) ?? session;
      if (stopped.archivedAt) return stopped;
      stopped.archivedAt = now();
      stopped.updatedAt = stopped.archivedAt;
      await this.repos.sessions.save(stopped);
      // 归档会从列表里消失，置顶就没有意义；顺带避免「归档后重新出现时还钉在顶部」。
      await this.repos.sessions.savePinned(id, null);
      stopped.pinnedAt = null;
      return stopped;
    })();
    this.inFlightArchives.set(id, task);
    try {
      return await task;
    } finally {
      if (this.inFlightArchives.get(id) === task) {
        this.inFlightArchives.delete(id);
      }
    }
  }
  /** 取消归档：清空 archivedAt 恢复会话可见与可用（供管家批量完结撤销等无损回退使用）。 */
  async unarchive(id: string): Promise<Session> {
    const session = await this.repos.sessions.get(id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${id}`, 404);
    if (!session.archivedAt) return session;
    (session as unknown as { archivedAt?: string | null }).archivedAt = null;
    session.updatedAt = now();
    await this.repos.sessions.save(session);
    return session;
  }
  /**
   * 写入一条 0 Token 的系统执行回执轮次（持久化 task + events 并走 SSE 实时推送）：
   * 用于看板管家用户确认/驳回 Agentic 提案后，在真实管家 ACP Trace 中闭环回写执行结果。
   */
  async recordSystemReceipt(sessionId: string, prompt: string, receiptText: string, origin = 'steward:receipt'): Promise<TaskRecord> {
    const session = await this.repos.sessions.get(sessionId);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    const createdAt = now();
    const task: TaskRecord = {
      id: makeId('task'),
      sessionId,
      prompt: prompt.trim(),
      finalText: receiptText.trim(),
      status: 'completed',
      origin,
      createdAt,
      updatedAt: createdAt
    };
    await this.repos.tasks.save(task);
    await this.emit(sessionId, 'task', { task });
    await this.emit(sessionId, 'text', { taskId: task.id, text: task.finalText });
    await this.flushStream(sessionId);
    await this.emit(sessionId, 'completed', { taskId: task.id });
    return task;
  }
  async restart(id: string) {
    const { session, driver: existingDriver } = await this.active(id);
    if (session.engine === 'herder' && existingDriver) {
      await this.evictDriver(id, existingDriver, { discardSession: true });
      await this.clearHerderPaneBinding(session);
    }
    await this.stop(id);
    if (session.engine === 'herder') {
      await this.clearHerderPaneBinding(session);
    }
    const agent = await this.repos.agents.get(session.agentId);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', 'Agent config was removed', 404);
    session.runId = makeId('run');
    session.error = undefined;
    const engineSettings = await this.getExecutionEngineSettings();
    const configured = this.configureAgentForSession(agent, session);
    const replaceSessionEnv = this.replaceEnvSessions.has(id);
    let driver: AgentDriver | undefined;
    driver = this.createDriverForSession(
      configured,
      session,
      session.protocol ?? (session.engine === 'herder' ? 'pty' : 'acp'),
      engineSettings,
      this.createExitHandler(session, () => driver),
      { ...(this.resumeOptions(session) ?? {}), ...(replaceSessionEnv ? { replaceSessionEnv: true } : {}) }
    );
    this.drivers.set(id, driver);
    await this.saveState(session, 'starting');
    try {
      await driver.start();
      await this.flushDriverEvents(id);
      this.replaceEnvSessions.delete(id);
      await this.recordDriverFingerprint(id, configured);
    } catch (error) {
      if (this.drivers.get(id) === driver) {
        this.drivers.delete(id);
        this.driverFingerprints.delete(id);
      }
      const message = error instanceof Error ? error.message : String(error);
      await this.saveState(session, 'failed', message).catch(() => undefined);
      throw error;
    }
    if (session.state !== 'waiting_for_permission') {
      await this.saveState(session, 'idle');
    }
    return this.enrichSessionCapabilities(session);
  }
  async setPermissionMode(id: string, mode: PermissionMode) { const { session, driver } = await this.active(id); session.permissionMode = mode; session.updatedAt = now(); driver?.setPermissionMode?.(mode); await this.repos.sessions.save(session); return session; }
  async resolvePermission(sessionId: string, permissionId: string, approved: boolean) {
    const { session, driver } = await this.active(sessionId);
    const key = this.permissionKey(sessionId, permissionId);
    const request = this.permissions.get(key);
    if (!request) throw new RuntimeError('PERMISSION_NOT_FOUND', `Unknown permission request: ${permissionId}`, 404);
    // Delete before invoking driver.resolvePermission so synchronous `engine_meta { blocked: false }`
    // emitted during sendKeys does not race in consume() and overwrite a `rejected` outcome with `approved`.
    this.permissions.delete(key);
    try {
      const resolved = await driver?.resolvePermission?.(permissionId, approved);
      if (driver?.resolvePermission && !resolved) {
        this.permissions.set(key, request);
        throw new RuntimeError('PERMISSION_EXPIRED', `Permission request is no longer active: ${permissionId}`, 409);
      }
    } catch (error) {
      if (!this.permissions.has(key) && !(error instanceof RuntimeError && error.code === 'PERMISSION_EXPIRED')) {
        this.permissions.set(key, request);
      }
      throw error;
    }
    const updated = {
      ...request,
      status: (approved ? 'approved' : 'rejected') as 'approved' | 'rejected',
      resolvedVia: 'semantic'
    };
    this.touch(sessionId);
    await this.repos.artifacts.savePermission(sessionId, updated);
    await this.emit(sessionId, 'permission_request', updated);
    await this.saveState(session, this.activeTurns.has(sessionId) ? 'thinking' : 'idle');
    return updated;
  }

  private releaseSessionMemory(sessionId: string) {
    this.streamCoalescer.discard(sessionId);
    this.persistChains.delete(sessionId);
    this.configLocks.delete(sessionId);
    this.modelVersions.delete(sessionId);
    this.reasoningVersions.delete(sessionId);
    const pendingStart = this.pendingStarts.get(sessionId);
    if (pendingStart) {
      pendingStart.aborted = true;
      this.pendingStarts.delete(sessionId);
    }
    this.drivers.delete(sessionId);
    this.driverFingerprints.delete(sessionId);
    this.recycleAfterTurn.delete(sessionId);
    this.lastModelSwitchRebuilt.delete(sessionId);
    this.sequences.delete(sessionId);
    this.lastActivity.delete(sessionId);
    this.activeTasks.delete(sessionId);
    this.activeRiskPolicies.delete(sessionId);
    this.turnStartedAt.delete(sessionId);
    this.interruptedTurns.delete(sessionId);
    this.hardInterrupts.delete(sessionId);
    this.driverStopReasons.delete(sessionId);
    this.driverEventChains.delete(sessionId);
    this.driverEventErrors.delete(sessionId);
    this.openToolCalls.delete(sessionId);
    this.toolFailureTrackers.delete(sessionId);
    for (const queued of this.queues.get(sessionId) ?? []) {
      this.queuedAgentPrompts.delete(queued.id);
      this.queuedRiskPolicies.delete(queued.id);
    }
    this.queues.delete(sessionId);
    this.queueRuns.delete(sessionId);
    for (const [taskId, entry] of this.inFlightSteers.entries()) {
      if (entry.sessionId === sessionId) this.inFlightSteers.delete(taskId);
    }
    for (const resolve of this.turnWaiters.get(sessionId) ?? []) resolve();
    this.turnWaiters.delete(sessionId);
    for (const key of this.permissions.keys()) if (key.startsWith(`${sessionId}:`)) this.permissions.delete(key);
  }

  private async cleanupIdleDriversOnce(at: number) {
    if (!this.drivers.size) return;
    const defaultTimeout = this.options.driverIdleTimeoutMs ?? 6 * 60 * 60_000;
    const agentsById = new Map((await this.repos.agents.list()).map(agent => [agent.id, agent]));
    for (const [sessionId, driver] of [...this.drivers.entries()]) {
      if (this.pendingStarts.has(sessionId) || this.activeTurns.has(sessionId) || this.hasQueuedTasks(sessionId) || this.queueRuns.has(sessionId) || [...this.inFlightSteers.values()].some(entry => entry.sessionId === sessionId)) continue;
      const session = await this.repos.sessions.get(sessionId);
      if (!session || !['idle', 'completed', 'interrupted'].includes(session.state)) continue;
      const timeout = agentsById.get(session.agentId)?.idleTimeoutMs ?? defaultTimeout;
      if (timeout <= 0 || at - (this.lastActivity.get(sessionId) ?? at) < timeout) continue;
      // 先摘除旧驱动再 stop，防止 stop 异步期间新到达的消息复用到正在关闭的驱动。
      if (this.drivers.get(sessionId) === driver) this.drivers.delete(sessionId);
      // driver.stop() 可能因为 ACP session 记录文件已被 acpx 的 prune 回收而抛
      // "ACP session not found"：会话早已 close，记录文件被删，但 driver 仍留在内存 map 里。
      // 这属于「已经停了」，不是故障；旧代码用 try/finally 不吞异常，它会冒泡到
      // setInterval 回调的 void promise，变成 unhandledRejection 直接打挂整个进程。
      try {
        if (typeof driver.detach === 'function') await driver.detach();
        else await driver.stop();
      }
      catch { /* 记录文件已被回收即视为已停止，继续释放内存。 */ }
      finally {
        // stop 期间若已有新任务入队或启动了新驱动，绝不能清空队列与运行态内存。
        if (!this.activeTurns.has(sessionId) && !this.hasQueuedTasks(sessionId) && !this.queueRuns.has(sessionId) && !this.drivers.has(sessionId)) {
          this.releaseSessionMemory(sessionId);
        }
      }
    }
  }

  async cleanupIdleDrivers(at = Date.now()) {
    if (this.cleanupRun) return this.cleanupRun;
    const run = this.cleanupIdleDriversOnce(at); this.cleanupRun = run;
    try { await run; } finally { if (this.cleanupRun === run) this.cleanupRun = undefined; }
  }

  /**
   * 返回当前进程内所有活跃会话/任务/子进程/排队/权限审批的实时快照（零新建状态，直接读取现有注册表）。
   * 供自动更新安全门禁判定「当前是否绝对空闲」及空闲持续时长。
   */
  getActivitySnapshot(): {
    activeTurns: number;
    activeTasks: number;
    queuedTasks: number;
    pendingStarts: number;
    inFlightSteers: number;
    pendingPermissions: number;
    syncingSessions: number;
    inFlightArchives: number;
    activeQueueRuns: number;
    lastActivityAt?: number;
  } {
    let queuedTasks = 0;
    for (const queue of this.queues.values()) queuedTasks += queue.length;
    let lastActivityAt: number | undefined;
    for (const ts of this.lastActivity.values()) {
      if (lastActivityAt === undefined || ts > lastActivityAt) lastActivityAt = ts;
    }
    return {
      activeTurns: this.activeTurns.size,
      activeTasks: this.activeTasks.size,
      queuedTasks,
      pendingStarts: this.pendingStarts.size,
      inFlightSteers: this.inFlightSteers.size,
      pendingPermissions: this.permissions.size,
      syncingSessions: this.syncingSessions.size,
      inFlightArchives: this.inFlightArchives.size,
      activeQueueRuns: this.queueRuns.size,
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {})
    };
  }

  async shutdown() {
    this.shuttingDown = true;
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    await this.cleanupRun;
    const shutdownSteers = [...this.inFlightSteers.values()];
    for (const entry of shutdownSteers) entry.cancelledByStop = true;
    const pendingStarts = [...this.pendingStarts.values()];
    this.pendingStarts.clear();
    for (const entry of pendingStarts) entry.aborted = true;
    const liveEntries = [...this.drivers.entries()];
    this.drivers.clear();
    const teardownPromises: Array<Promise<unknown>> = [];
    for (const [sessionId, driver] of liveEntries) {
      if (typeof driver.detach === 'function') {
        this.detachedOnShutdown.add(sessionId);
        teardownPromises.push(driver.detach());
      } else {
        teardownPromises.push(driver.stop());
      }
    }
    for (const entry of pendingStarts) {
      teardownPromises.push(typeof entry.driver.detach === 'function' ? entry.driver.detach() : entry.driver.stop());
    }
    await Promise.allSettled(teardownPromises);
    const activeTurnWaits = [...this.activeTurns].map(sessionId => this.waitForTurn(sessionId));
    const activeReattachWaits = [...this.backgroundReattaches.values()];
    const activeSteerWaits = shutdownSteers.map(entry => entry.promise);
    const pendingShutdownWaits = [...activeTurnWaits, ...activeReattachWaits, ...activeSteerWaits];
    if (pendingShutdownWaits.length) {
      let waitTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pendingShutdownWaits),
          new Promise<void>(resolve => { waitTimer = setTimeout(resolve, 2_000); waitTimer.unref?.(); })
        ]);
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
      }
    }
    await Promise.allSettled(shutdownSteers.map(entry => entry.cancel()));
    await Promise.allSettled(this.queueRuns.values());
    await Promise.allSettled(this.driverEventChains.values());
    await this.streamCoalescer.flushAll();
    await Promise.allSettled(this.persistChains.values());
    this.detachedOnShutdown.clear();
    this.backgroundReattaches.clear();
    this.sequences.clear(); this.permissions.clear(); this.lastActivity.clear(); this.activeTurns.clear(); this.activeTasks.clear(); this.activeRiskPolicies.clear(); this.inFlightSteers.clear(); this.turnStartedAt.clear(); this.interruptedTurns.clear(); this.hardInterrupts.clear(); this.driverEventChains.clear(); this.driverEventErrors.clear(); this.openToolCalls.clear(); this.pendingRuntimeConfigs.clear(); this.pendingContextBridge.clear(); this.resumeDisabledSessions.clear(); this.recentlySwitchedSessions.clear(); this.replaceEnvSessions.clear(); this.recycleAfterTurn.clear(); this.driverFingerprints.clear(); this.lastModelSwitchRebuilt.clear();
    for (const waiters of this.turnWaiters.values()) for (const resolve of waiters) resolve();
    this.turnWaiters.clear(); this.queues.clear(); this.queuedAgentPrompts.clear(); this.queuedRiskPolicies.clear(); this.queueRuns.clear(); this.emitter.removeAllListeners();
  }
}

/** 去除路径末尾多余的目录分隔符（保留 `/` 与 Windows 盘符根如 `C:\`），但不裁剪空白字符。 */
function stripTrailingProjectSeparators(cwd: string): string {
  if (cwd.length <= 1) return cwd;
  if (/^[A-Za-z]:[\\/]+$/.test(cwd)) return `${cwd.slice(0, 2)}${cwd[2]}`;
  const stripped = cwd.replace(/[\\/]+$/, '');
  return stripped || (cwd.startsWith('/') ? '/' : cwd);
}
