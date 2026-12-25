import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createAcpRuntime, createAgentRegistry, createRuntimeStore, type AcpPermissionDecision, type AcpRuntime, type AcpRuntimeEvent, type AcpRuntimeHandle, type AcpRuntimeTurn, type AcpSessionStore } from 'acpx/runtime';
import {
  AGENTDOCK_GROUP_TOOLS_ENV_KEYS,
  AGENTDOCK_RUNTIME_ENV_KEYS,
  AGENT_TIMEOUT_ENV_KEYS,
  DEFAULT_AGENT_MODEL_TIMEOUT_HIGH_EFFORT_SECONDS,
  DEFAULT_AGENT_MODEL_TIMEOUT_SECONDS,
  DEFAULT_AGENT_MODEL_TIMEOUT_XHIGH_EFFORT_SECONDS,
  DEFAULT_AGENT_TOOL_TIMEOUT_SECONDS,
  formatModelDisplayId,
  isAgentStreamErrorText,
  resolveAdvertisedModelValue,
  sanitizeAgentTitle,
  type AgentConfig,
  type EventType,
  type PermissionMode,
  type ToolRiskPolicy
} from '@agent-dock/agent-dock-shared';
import { testRegexWithTimeout } from './regex-timeout.js';
import { readCodexThreadName } from './codex-thread-name.js';
import { computeAgentRuntimeFingerprint } from './gateway-fingerprint.js';

import { resolveAcpxAgentArgv } from './acpx-argv.js';
export { resolveAcpxAgentArgv };
export * from './external-sessions.js';
export * from './ssh-agent.js';
export * from './ssh-detached-driver.js';
export * from './gateway-fingerprint.js';

/**
 * `type` 除了共享的事件词汇，还有一条 acpx 适配层私有的 `session_title`：
 * 它描述的是会话元数据（Agent 给这个会话起的名字），不是对话内容。
 * runtime 会拦截它、只落库不进时间线，所以它**不会**出现在 events 表或前端轨迹里，
 * 也就不该混进 `EventType`（那个联合是前端要逐个渲染的）。
 */
export interface NormalizedDriverEvent { type: EventType | 'session_title' | 'turn_usage' | 'engine_meta'; data: any; raw?: string; silent?: boolean }
export interface AcpxBuiltinAgent { id: string; argv: string[] }

export interface ResolveExecutableOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

function isExecutableFile(file: string, platform: NodeJS.Platform) {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutable(command: string, options: ResolveExecutableOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const candidates = platform === 'win32' && !extname(command)
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const hasPathSeparator = command.includes('/') || command.includes('\\');
  if (hasPathSeparator || isAbsolute(command)) {
    const absolute = resolve(command);
    for (const extension of candidates) {
      const candidate = `${absolute}${extension}`;
      if (isExecutableFile(candidate, platform)) return candidate;
    }
    return undefined;
  }
  const pathValue = env.PATH ?? env.Path ?? '';
  for (const directory of pathValue.split(delimiter).filter(Boolean)) {
    for (const extension of candidates) {
      const candidate = resolve(directory, `${command}${extension}`);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return undefined;
}

function antigravityArgv(argv: string[], options: ResolveExecutableOptions) {
  for (const command of ['agy', 'antigravity']) {
    const executable = resolveExecutable(command, options);
    if (executable) return [executable, 'acp'];
  }
  const legacy = argv[0] ? resolveExecutable(argv[0], options) : undefined;
  return legacy ? [legacy, ...argv.slice(1)] : argv;
}

function agentLauncherPath(name: string) {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const adjacent = join(moduleDirectory, 'agents', `${name}-acp.mjs`);
  return existsSync(adjacent) ? adjacent : join(moduleDirectory, '..', 'agents', `${name}-acp.mjs`);
}

const flattenRiskText = (value: unknown, output: string[] = []): string[] => {
  if (typeof value === 'string') output.push(value);
  else if (Array.isArray(value)) for (const item of value) flattenRiskText(item, output);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) flattenRiskText(item, output);
  return output;
};

export function listAcpxBuiltinAgents(options: ResolveExecutableOptions = {}): AcpxBuiltinAgent[] {
  const registry = createAgentRegistry();
  return registry.list().map(id => {
    const command = registry.resolve(id);
    if (id === 'claude') return { id, argv: [process.execPath, agentLauncherPath('claude')] };
    const argv = typeof command === 'string' ? [command] : [...command];
    if (id === 'codex') return { id, argv: [process.execPath, agentLauncherPath('codex')] };
    if (id === 'antigravity') return { id, argv: antigravityArgv(argv, options) };
    return { id, argv };
  });
}
const statusMap: Record<string, 'pending' | 'running' | 'completed' | 'failed'> = {
  pending: 'pending',
  in_progress: 'running',
  running: 'running',
  started: 'running',
  completed: 'completed',
  done: 'completed',
  success: 'completed',
  succeeded: 'completed',
  failed: 'failed',
  error: 'failed',
  cancelled: 'failed',
  canceled: 'failed',
  rejected: 'failed',
  aborted: 'failed'
};

// claude-agent-acp 在上下文压缩时把进度横幅伪装成 agent_message_chunk 文本（"Compacting..." /
// "\n\nCompacting completed." / "\n\nCompacting failed: ..."）。这些不是 Agent 的回复内容，
// 归一化为 status 事件——Web 时间线与飞书卡片均跳过 status，避免把压缩进度渲染成一条消息。
const compactionPhase = (text: unknown): 'start' | 'completed' | 'failed' | undefined => {
  if (typeof text !== 'string') return undefined;
  if (text === 'Compacting...') return 'start';
  if (text === '\n\nCompacting completed.') return 'completed';
  if (text.startsWith('\n\nCompacting failed') || text === 'Compacting failed' || text.startsWith('Compacting failed:')) return 'failed';
  return undefined;
};

function compactionFailedDetail(text: string): string | undefined {
  return text.replace(/^(?:\r?\n)*Compacting failed/, '').replace(/^[:\s]+/, '').trim() || undefined;
}

function extractCompactionErrorDetail(rawError: unknown): string | undefined {
  if (typeof rawError === 'string') return rawError.trim() || undefined;
  if (rawError && typeof rawError === 'object') {
    const record = rawError as Record<string, unknown>;
    for (const key of ['message', 'detail', 'error'] as const) {
      if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim();
    }
    return undefined;
  }
  return rawError != null ? String(rawError).trim() || undefined : undefined;
}

function normalizeAssistantTextChunk(rawText: unknown): NormalizedDriverEvent {
  const text = typeof rawText === 'string' ? rawText : '';
  const phase = compactionPhase(text);
  if (phase) {
    const detail = phase === 'failed' ? compactionFailedDetail(text) : undefined;
    return { type: 'status', data: { state: 'compaction', phase, ...(detail ? { detail } : {}) } };
  }
  // cursor-agent 把内部流错误当成正文 chunk 推出来，且 turn 仍报 end_turn。
  // 收成 status：飞书卡片和 Web 时间线都会跳过 status，避免染红或并进最终回复，
  // 同时交由 runtime 终态判定在未恢复时标为 failed 并透出真实错误详情。
  if (isAgentStreamErrorText(text)) return { type: 'status', data: { state: 'agent_stream_error', detail: text.trim() } };
  return { type: 'text', data: { text } };
}

/**
 * ACP 的 tool_call_update 除了 rawOutput 还允许把结果放在 content 数组里：
 * codex-acp 就是这么发的（[{type:"content", content:{type:"text", text:"命令输出"}}]）。
 * 只读 rawOutput 会让 Codex 会话的工具结果全部变成空输出，展开也看不到命令结果。
 */
function toolContentText(value: unknown): string | undefined {
  const blocks = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const parts: string[] = [];
  const visit = (block: unknown) => {
    if (typeof block === 'string') {
      if (block) parts.push(block);
      return;
    }
    if (!block || typeof block !== 'object') return;
    const item = block as Record<string, any>;
    if (typeof item.text === 'string' && item.text) parts.push(item.text);
    else if (item.content !== undefined) visit(item.content);
    else if (item.type === 'diff') {
      const patch = typeof item.patch?.text === 'string' ? item.patch.text : undefined;
      if (patch) parts.push(patch);
    }
  };
  for (const block of blocks) visit(block);
  const text = parts.join('\n').trim();
  return text || undefined;
}

export function normalizeAcpxEvent(input: unknown): NormalizedDriverEvent | undefined {
  if (typeof input === 'string') { try { return normalizeAcpxEvent(JSON.parse(input)); } catch { return { type: 'raw_terminal', data: { text: input }, raw: input }; } }
  if (!input || typeof input !== 'object') return;
  const event = input as Record<string, any>; const update = event.params?.update ?? event.update ?? event.data?.update ?? event; const kind = update.sessionUpdate ?? event.tag ?? event.type;
  if (kind === 'text_delta') {
    const text = typeof event.text === 'string' ? event.text : '';
    if (event.stream === 'thought') {
      if (!text.trim()) return undefined;
      return { type: 'thinking', data: { text } };
    }
    return normalizeAssistantTextChunk(text);
  }
  if (kind === 'agent_message_chunk' || kind === 'text') {
    return normalizeAssistantTextChunk(update.content?.text ?? event.text ?? event.message ?? '');
  }
  if (kind === 'agent_thought_chunk' || kind === 'thinking') {
    const text = update.content?.text ?? event.text ?? '';
    // 过滤空/纯空白思考块噪声：避免无意义 agent_thought_chunk 落库切碎连续回答或产生空过程块。
    if (typeof text !== 'string' || !text.trim()) return undefined;
    return { type: 'thinking', data: { text } };
  }
  if (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'tool_result') {
    const rawStatus = typeof update.status === 'string'
      ? update.status.trim().toLowerCase()
      : typeof event.status === 'string'
        ? event.status.trim().toLowerCase()
        : undefined;
    // tool_call_update 在 ACP 中常作为增量元数据/输出更新，未必带 status；
    // 缺省时不得强行补成 running，避免迟到的增量更新覆盖调用方已记录的 completed / failed 终态。
    const mappedStatus = rawStatus ? statusMap[rawStatus] : undefined;
    const status = mappedStatus ?? (kind === 'tool_result' ? 'completed' : kind === 'tool_call' ? 'running' : undefined);
    const rawToolKind = update.kind ?? event.kind;
    const toolKind = typeof rawToolKind === 'string' && rawToolKind.trim() && !['tool_call', 'tool_call_update', 'tool_result'].includes(rawToolKind.trim())
      ? rawToolKind.trim()
      : undefined;
    const contentOutput = toolContentText(update.content ?? event.content);
    return {
      type: status === 'completed' || status === 'failed' ? 'tool_result' : 'tool_call',
      data: {
        id: update.toolCallId ?? event.toolCallId ?? event.id,
        name: update.title ?? event.title ?? event.name ?? 'tool',
        ...(toolKind ? { kind: toolKind } : {}),
        input: update.rawInput ?? event.rawInput ?? event.input,
        output: contentOutput ?? update.rawOutput ?? event.rawOutput ?? event.output,
        ...(status !== undefined ? { status } : {})
      }
    };
  }
  if (kind === 'permission_request' || kind === 'permission_escalation') return { type: 'permission_request', data: { id: event.requestId ?? event.id ?? update.toolCallId, toolCallId: update.toolCallId, title: update.title ?? event.toolTitle ?? 'Permission required', options: update.options ?? [], status: 'pending' } };
  if (kind === 'usage_update') return { type: 'status', data: { state: 'usage', used: event.used, size: event.size, breakdown: event.breakdown, cost: event.cost } };
  // codex-acp 用结构化的 compaction_update 报告压缩；status 可能是 in_progress/completed/failed/cancelled。
  // 只有 completed 代表一次真正完成的压缩，生命周期指标按它计数。
  if (kind === 'compaction_update') {
    const status = String(update.status ?? event.status ?? '');
    const phase = status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : status === 'cancelled' ? 'cancelled' : 'start';
    const detail = status === 'failed' ? extractCompactionErrorDetail(update.error ?? event.error) : undefined;
    return { type: 'status', data: { state: 'compaction', phase, ...(update.compactionId ? { compactionId: update.compactionId } : {}), ...(detail ? { detail } : {}) } };
  }
  // 压缩摘要正文不是对话内容，也不该落成 raw_terminal 污染事件体积。
  if (kind === 'compaction_summary_chunk') return { type: 'status', data: { state: 'compaction', phase: 'summary', ...(update.compactionId ? { compactionId: update.compactionId } : {}) } };
  if (kind === 'available_commands_update') return { type: 'status', data: { state: 'commands', availableCommands: event.availableCommands ?? update.availableCommands ?? [] } };
  if (kind === 'error') return { type: 'error', data: { message: event.message ?? event.error?.message ?? 'Agent error', detail: event } };
  if (kind === 'done' || kind === 'completed' || kind === 'result' || event.result?.stopReason) return { type: 'completed', data: { stopReason: event.stopReason ?? event.result?.stopReason ?? 'end_turn' } };
  if (kind === 'status') return { type: 'status', data: { state: event.text ?? event.state ?? 'running', ...event } };
  return { type: 'raw_terminal', data: { text: JSON.stringify(input) }, raw: JSON.stringify(input) };
}

function shellQuote(value: string) { return `'${value.replaceAll("'", "'\\''")}'`; }
export function renderAgentCommand(agent: AgentConfig) { return [agent.command, ...agent.args].map(shellQuote).join(' '); }
function isCodexAgent(agent: AgentConfig) { return agent.id === 'codex' || agent.args.includes(agentLauncherPath('codex')); }
export function isClaudeAgent(agent: Pick<AgentConfig, 'id' | 'command' | 'args'>) {
  return agent.id === 'claude'
    || agent.id === 'claude-code'
    || [agent.command, ...agent.args].some(arg => /claude-(?:agent|code)-acp|claude-acp/i.test(arg));
}
export function buildAcpxSessionOptions(agent: AgentConfig) {
  return {
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.systemPrompt ? { systemPrompt: agent.systemPrompt } : {}),
    // Seed the managed Codex launcher before session/new. A gateway model may
    // not appear in Codex's built-in catalog until it is the configured model.
    // Keep this per session instead of rewriting a shared CODEX_HOME/config.toml.
    env: isCodexAgent(agent) && agent.model ? { ...agent.env, [AGENTDOCK_RUNTIME_ENV_KEYS.codexModel]: agent.model } : agent.env
  };
}

export const ACP_SESSION_STEERING_METHOD = '_session/steering';
export type AcpSteerOutcome = 'injected' | 'idle' | 'unsupported';
export interface AcpSteerResult {
  outcome: AcpSteerOutcome;
  reason?: string;
}

function extractSteeringSupported(initResult: unknown): boolean | undefined {
  if (!initResult || typeof initResult !== 'object') return undefined;
  const meta = (initResult as { _meta?: unknown })._meta;
  if (meta && typeof meta === 'object') {
    const steering = (meta as { steering?: unknown }).steering;
    if (steering && typeof steering === 'object' && typeof (steering as { supported?: unknown }).supported === 'boolean') {
      return (steering as { supported: boolean }).supported;
    }
  }
  // Completed ACP initialize handshake without advertising `_meta.steering.supported: true`.
  return false;
}

function isAcpMethodUnsupportedError(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    if (typeof current === 'object' && current !== null) {
      const rec = current as { code?: unknown; acp?: { code?: unknown; message?: unknown }; message?: unknown };
      if (rec.code === -32601 || rec.acp?.code === -32601 || rec.code === 'ACP_BACKEND_UNSUPPORTED_CONTROL') return true;
      const msg = typeof rec.message === 'string'
        ? rec.message
        : typeof rec.acp?.message === 'string'
          ? rec.acp.message
          : '';
      if (/method not found|unsupported method|not implemented|does not support.*steering|steering.*not supported/i.test(msg)) return true;
    } else if (typeof current === 'string' && /method not found|unsupported method|not implemented/i.test(current)) {
      return true;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

export const ACP_CONTROL_TIMEOUT_MS = 20_000;

export class AcpControlTimeoutError extends Error {
  readonly code = 'ACP_CONTROL_TIMEOUT';
  constructor(readonly operation: string, readonly timeoutMs: number, options?: { cause?: unknown }) {
    super(
      `ACP control operation "${operation}" timed out after ${timeoutMs}ms`,
      options?.cause !== undefined ? { cause: options.cause } : undefined
    );
    this.name = 'AcpControlTimeoutError';
  }
}

function isAcpxTimeoutError(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    if (current instanceof AcpControlTimeoutError) return false;
    if (current instanceof Error && current.name === 'TimeoutError') return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

export interface AcpSetModelResult {
  outcome: 'switched' | 'recycled' | 'rebuilt';
  model: string;
  configOptions?: Array<Record<string, any>>;
}

export class AcpModelSwitchError extends Error {
  readonly code: string;
  readonly availableModels?: string[];
  readonly configOptions?: Array<Record<string, any>>;

  constructor(
    message: string,
    options: {
      code?: string;
      availableModels?: string[];
      configOptions?: Array<Record<string, any>>;
      cause?: unknown;
    } = {}
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AcpModelSwitchError';
    this.code = options.code ?? 'MODEL_UNAVAILABLE_ON_GATEWAY';
    this.availableModels = options.availableModels;
    this.configOptions = options.configOptions;
  }
}

export interface AcpxAdapterOptions {
  sessionKey?: string;
  onEvent(event: NormalizedDriverEvent): void;
  onExit?(code: number | null, signal: NodeJS.Signals | null): void;
  /** 接管外部 ACP 会话：首次 ensureSession 时用 session/resume 或 session/load 恢复它。 */
  resumeSessionId?: string;
  /** ACP 控制面调用（setModel / setReasoningEffort / setFastMode / setMode / getStatus）硬超时，默认上限 20s。 */
  controlTimeoutMs?: number;
  /** 当 Agent 配置中的 env 发生显式编辑（含删除旧网关变量）时，覆盖持久化记录里的 session_options.env。 */
  replaceSessionEnv?: boolean;
  /**
   * send() 遇到持久化 ACP 会话丢失/不兼容时是否在驱动内部静默重建并直接重放原 prompt。
   * 默认为 true（供独立使用 AcpxAdapter 时自愈）；由 AgentDockRuntime 托管时设为 false，
   * 交由上层 runTask() 统一执行带历史上下文摘要（context bridge）与副作用守卫的重建重试（#198）。
   */
  recoverMissingSessionOnSend?: boolean;
}
type SessionAgentConfig = AgentConfig & { reasoningEffort?: string };

// 默认模型等待无活动超时（600s）与工具执行中无活动超时（1800s）。
// 工具执行期间 Agent 处于等待结果的状态，不应按普通模型等待超时误杀；30 分钟足以覆盖绝大多数长耗时工具。
const DEFAULT_MODEL_IDLE_TIMEOUT_SECONDS = DEFAULT_AGENT_MODEL_TIMEOUT_SECONDS;
const TOOL_CALL_IDLE_TIMEOUT_MS = DEFAULT_AGENT_TOOL_TIMEOUT_SECONDS * 1_000;
const MAX_SAFE_TIMER_MS = 2_147_483_000;

export const TURN_TIMEOUT_ENV_KEYS = AGENT_TIMEOUT_ENV_KEYS;

export type TurnInactivityPhase =
  | 'awaiting_first_model_response'
  | 'model_streaming'
  | 'tool_running'
  | 'awaiting_model_after_tool';

export type TurnTimeoutSource = 'agent' | 'env' | 'reasoning_effort' | 'default';

export interface ResolveTurnTimeoutsOptions {
  reasoningEffort?: string;
  modelTimeoutSeconds?: number;
  toolTimeoutSeconds?: number;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedTurnTimeouts {
  /** 等待模型响应无活动超时（毫秒）；与旧字段 idle 保持兼容。 */
  idle: number;
  /** 工具执行中无活动超时（毫秒）；与旧字段 toolCall 保持兼容。 */
  toolCall: number;
  modelWaitMs: number;
  toolExecutionMs: number;
  /** 当前模型等待超时来源：Agent 自定义配置 / 环境变量覆写 / 按思考深度自动放宽 / 默认。 */
  modelSource: TurnTimeoutSource;
  /** 当前工具执行超时来源：Agent 自定义配置 / 环境变量覆写 / 默认。 */
  toolSource: Exclude<TurnTimeoutSource, 'reasoning_effort'>;
}

function parsePositiveTimeoutMs(env: NodeJS.ProcessEnv, msKey: string, secondsKey: string): number | undefined {
  const rawMs = env[msKey]?.trim();
  if (rawMs) {
    const parsedMs = Number(rawMs);
    if (Number.isFinite(parsedMs) && parsedMs > 0) return parsedMs;
  }
  const rawSeconds = env[secondsKey]?.trim();
  if (rawSeconds) {
    const parsedSeconds = Number(rawSeconds);
    if (Number.isFinite(parsedSeconds) && parsedSeconds > 0) return parsedSeconds * 1_000;
  }
  return undefined;
}

function resolveEffortRelaxedModelSeconds(baseSeconds: number, reasoningEffort?: string): number {
  if (baseSeconds !== DEFAULT_MODEL_IDLE_TIMEOUT_SECONDS) return baseSeconds;
  const normalized = reasoningEffort?.trim().toLowerCase();
  if (normalized === 'high') return DEFAULT_AGENT_MODEL_TIMEOUT_HIGH_EFFORT_SECONDS;
  if (normalized === 'xhigh' || normalized === 'max' || normalized === 'ultra') return DEFAULT_AGENT_MODEL_TIMEOUT_XHIGH_EFFORT_SECONDS;
  return baseSeconds;
}

/**
 * 计算本轮的两档无活动超时（毫秒）：
 * - modelWaitMs (idle)：等待模型响应无输出超时。优先级：agent.modelTimeout > 环境变量 > 思考深度放宽（默认 600s 下 high→750s，xhigh/max/ultra→900s）> agent.timeout。
 * - toolExecutionMs (toolCall)：存在未完成工具调用时的超时，优先级：agent.toolTimeout > 环境变量 > max(modelWaitMs, 1800s)。
 */
export function resolveTurnTimeouts(timeoutSeconds: number, options: ResolveTurnTimeoutsOptions = {}): ResolvedTurnTimeouts {
  const env = options.env ?? process.env;
  const baseSeconds = Math.max(0, timeoutSeconds);
  const envModelMs = parsePositiveTimeoutMs(env, TURN_TIMEOUT_ENV_KEYS.modelIdleMs, TURN_TIMEOUT_ENV_KEYS.modelTimeoutSeconds);
  const hasExplicitModel = options.modelTimeoutSeconds !== undefined
    && Number.isFinite(options.modelTimeoutSeconds)
    && options.modelTimeoutSeconds > 0;
  let modelWaitMs: number;
  let modelSource: TurnTimeoutSource;
  if (hasExplicitModel) {
    modelWaitMs = options.modelTimeoutSeconds! * 1_000;
    modelSource = 'agent';
  } else if (envModelMs !== undefined) {
    modelWaitMs = envModelMs;
    modelSource = 'env';
  } else {
    const relaxedSeconds = resolveEffortRelaxedModelSeconds(baseSeconds, options.reasoningEffort);
    modelWaitMs = relaxedSeconds * 1_000;
    if (relaxedSeconds !== baseSeconds) {
      modelSource = 'reasoning_effort';
    } else if (baseSeconds !== DEFAULT_MODEL_IDLE_TIMEOUT_SECONDS) {
      modelSource = 'agent';
    } else {
      modelSource = 'default';
    }
  }

  const envToolMs = parsePositiveTimeoutMs(env, TURN_TIMEOUT_ENV_KEYS.toolIdleMs, TURN_TIMEOUT_ENV_KEYS.toolTimeoutSeconds);
  const hasExplicitTool = options.toolTimeoutSeconds !== undefined
    && Number.isFinite(options.toolTimeoutSeconds)
    && options.toolTimeoutSeconds > 0;
  let toolExecutionMs: number;
  let toolSource: Exclude<TurnTimeoutSource, 'reasoning_effort'>;
  if (hasExplicitTool) {
    toolExecutionMs = options.toolTimeoutSeconds! * 1_000;
    toolSource = 'agent';
  } else if (envToolMs !== undefined) {
    toolExecutionMs = envToolMs;
    toolSource = 'env';
  } else {
    toolExecutionMs = Math.max(modelWaitMs, TOOL_CALL_IDLE_TIMEOUT_MS);
    toolSource = 'default';
  }
  return { idle: modelWaitMs, toolCall: toolExecutionMs, modelWaitMs, toolExecutionMs, modelSource, toolSource };
}

function sanitizeToolLabel(name: string): string {
  const collapsed = name.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > 60 ? `${collapsed.slice(0, 57)}...` : collapsed;
}

function formatTimeoutSourceGuidance(source?: TurnTimeoutSource): string {
  if (!source) return '';
  if (source === 'agent') return '（当前为自定义超时，可在「设置 → AI 助手 → 响应与工具超时」中调大）';
  if (source === 'env') return '（当前由环境变量覆写，可在「设置 → AI 助手 → 响应与工具超时」中单独调整）';
  if (source === 'reasoning_effort') return '（当前已按思考深度自动放宽，可在「设置 → AI 助手 → 响应与工具超时」中调大）';
  return '（当前为默认超时，可在「设置 → AI 助手 → 响应与工具超时」中调大）';
}

export function formatAgentIdleTimeoutMessage(
  timeoutMs: number,
  phase: TurnInactivityPhase = 'awaiting_first_model_response',
  toolName?: string,
  activeTools: string[] = [],
  source?: TurnTimeoutSource
): string {
  const seconds = Math.ceil(timeoutMs / 1_000);
  const guidance = formatTimeoutSourceGuidance(source);
  if (phase === 'tool_running') {
    const names = [...new Set(activeTools.map(sanitizeToolLabel).filter(Boolean))];
    if (names.length === 0 && toolName) {
      const sanitized = sanitizeToolLabel(toolName);
      if (sanitized) names.push(sanitized);
    }
    const label = names.length === 0
      ? ''
      : names.length <= 3
        ? `（${names.join('、')}）`
        : `（${names.slice(0, 3).join('、')} 等 ${names.length} 个工具）`;
    return `工具执行中${label}连续 ${seconds} 秒无任何活动，已取消本轮任务${guidance}`;
  }
  if (phase === 'awaiting_model_after_tool') {
    const sanitized = toolName ? sanitizeToolLabel(toolName) : '';
    const label = sanitized ? `（${sanitized}）` : '';
    return `工具已完成${label}，等待模型响应连续 ${seconds} 秒无任何活动，已取消本轮任务${guidance}`;
  }
  if (phase === 'model_streaming') {
    return `模型输出中断，连续 ${seconds} 秒无任何活动，已取消本轮任务${guidance}`;
  }
  return `等待模型首次响应连续 ${seconds} 秒无任何活动，已取消本轮任务${guidance}`;
}

export class AgentIdleTimeoutError extends Error {
  readonly phase: TurnInactivityPhase;
  readonly toolName?: string;
  readonly activeTools: string[];
  readonly source?: TurnTimeoutSource;

  constructor(
    readonly timeoutMs: number,
    options?: {
      phase?: TurnInactivityPhase;
      toolName?: string;
      activeTools?: string[];
      source?: TurnTimeoutSource;
    }
  ) {
    const phase = options?.phase ?? 'awaiting_first_model_response';
    super(formatAgentIdleTimeoutMessage(timeoutMs, phase, options?.toolName, options?.activeTools, options?.source));
    this.name = 'AgentIdleTimeoutError';
    this.phase = phase;
    this.toolName = options?.toolName;
    this.activeTools = options?.activeTools ?? [];
    this.source = options?.source;
  }
}

/**
 * 精确追踪当前轮次的无活动阶段与活跃工具集合（按 toolCallId 跟踪 pending/running -> completed/failed/cancelled），
 * 在工具执行期间切换至更长超时档，全部工具完成后立即切回模型等待档，并在超时时提供精准卡住阶段信息。
 */
export class TurnInactivityTracker {
  private _phase: TurnInactivityPhase = 'awaiting_first_model_response';
  private readonly activeTools = new Map<string, string>();
  private readonly completedToolIds = new Set<string>();
  private lastActiveToolName?: string;
  private lastCompletedToolName?: string;

  get phase(): TurnInactivityPhase {
    return this._phase;
  }

  get activeToolCount(): number {
    return this.activeTools.size;
  }

  get activeToolNames(): string[] {
    return [...this.activeTools.values()];
  }

  get currentToolName(): string | undefined {
    if (this._phase === 'tool_running') {
      return this.activeToolNames[0] ?? this.lastActiveToolName;
    }
    if (this._phase === 'awaiting_model_after_tool') {
      return this.lastCompletedToolName;
    }
    return undefined;
  }

  onEvent(event: NormalizedDriverEvent): void {
    const toolCallId = typeof event.data?.id === 'string' && event.data.id.trim() ? event.data.id.trim() : undefined;
    const rawName = typeof event.data?.name === 'string' && event.data.name.trim() ? event.data.name.trim() : undefined;
    if (event.type === 'tool_call') {
      const status = typeof event.data?.status === 'string' ? event.data.status : undefined;
      if (status === undefined && toolCallId && this.completedToolIds.has(toolCallId)) {
        return;
      }
      const toolName = rawName ?? 'tool';
      if (toolCallId) {
        this.activeTools.set(toolCallId, toolName);
      }
      this.lastActiveToolName = toolName;
      this._phase = 'tool_running';
      return;
    }
    if (event.type === 'tool_result') {
      if (toolCallId) {
        const knownName = this.activeTools.get(toolCallId) ?? rawName;
        this.activeTools.delete(toolCallId);
        this.completedToolIds.add(toolCallId);
        if (knownName) this.lastCompletedToolName = knownName;
      } else {
        if (rawName) this.lastCompletedToolName = rawName;
        this.activeTools.clear();
      }
      this._phase = this.activeTools.size > 0 ? 'tool_running' : 'awaiting_model_after_tool';
      return;
    }
    if (event.type === 'text' || event.type === 'thinking') {
      if (this.activeTools.size === 0) {
        this._phase = 'model_streaming';
      }
    }
  }

  resolveTimeoutMs(timeouts: ResolvedTurnTimeouts): number {
    return this._phase === 'tool_running' ? timeouts.toolExecutionMs : timeouts.modelWaitMs;
  }

  createTimeoutError(timeouts: ResolvedTurnTimeouts): AgentIdleTimeoutError {
    const timeoutMs = this.resolveTimeoutMs(timeouts);
    const source = this._phase === 'tool_running' ? timeouts.toolSource : timeouts.modelSource;
    return new AgentIdleTimeoutError(timeoutMs, {
      phase: this._phase,
      toolName: this.currentToolName,
      activeTools: this.activeToolNames,
      source
    });
  }
}

export interface NormalizedAcpxUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
}

/**
 * 规范化 acpx 单条 request_token_usage：
 * OpenAI / Codex / Gemini 等主流实现经 ACP 上报时，output_tokens 已包含 thought_tokens
 * （total_tokens === input + output + cache_read + cache_write）。
 * 仅当上游明确把 thought_tokens 算在 output_tokens 之外（total_tokens 恰好多了 thought_tokens）时，
 * 才合并为 outputTokens = out + thought，避免 TPS 分子重复计数或漏算。
 */
export function normalizeAcpxUsageEntry(entry: Record<string, unknown>): NormalizedAcpxUsage {
  const toNonNeg = (value: unknown) => {
    const n = Number(value ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const inputTokens = toNonNeg(entry.input_tokens);
  const rawOutput = toNonNeg(entry.output_tokens);
  const cacheReadTokens = toNonNeg(entry.cache_read_input_tokens);
  const cacheWriteTokens = toNonNeg(entry.cache_creation_input_tokens);
  const thoughtTokens = toNonNeg(entry.thought_tokens);
  const rawTotal = toNonNeg(entry.total_tokens);
  const baseSum = inputTokens + rawOutput + cacheReadTokens + cacheWriteTokens;
  const thoughtExcludedFromOutput = thoughtTokens > 0 && rawTotal > 0 && rawTotal === baseSum + thoughtTokens;
  const outputTokens = thoughtExcludedFromOutput ? rawOutput + thoughtTokens : rawOutput;
  const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, thoughtTokens, totalTokens };
}

/**
 * 追踪单轮 LLM 有效生成耗时（generationMs = 整轮耗时 - TTFT - 工具执行等待 - 权限审批等待）。
 *
 * 与整轮汇总的 output_tokens 口径保持对等：
 * - 首条 LLM 输出事件（text / thinking / 首个 tool_call）记为 TTFT 终点；
 * - 工具执行期间（tool_call → tool_result）与等待用户权限审批期间暂停计时；
 * - 所有工具完成返回 tool_result 后立即恢复计时，覆盖下一轮推理、隐藏思考以及生成下一个 tool_call 参数的完整耗时，
 *   避免旧实现「只在 text/thinking 露头时计时」导致多工具轮次分母缩水、TPS 虚高 2x~8x。
 */
export class TurnTimingTracker {
  private firstOutputAt?: number;
  private llmActiveMs = 0;
  private activeSegmentStart?: number;
  private readonly activeToolCallIds = new Set<string>();
  private readonly pendingPermissionIds = new Set<string>();

  constructor(private readonly turnStartedAt: number) {}

  get activeToolCount(): number {
    return this.activeToolCallIds.size;
  }

  private closeSegment(at: number) {
    if (this.activeSegmentStart !== undefined) {
      this.llmActiveMs += Math.max(0, at - this.activeSegmentStart);
      this.activeSegmentStart = undefined;
    }
  }

  private startSegmentIfReady(at: number) {
    if (this.activeSegmentStart !== undefined) return;
    if (this.activeToolCallIds.size > 0 || this.pendingPermissionIds.size > 0) return;
    this.activeSegmentStart = at;
  }

  onPermissionPending(id: string, at: number) {
    this.pendingPermissionIds.add(id);
    this.closeSegment(at);
  }

  onPermissionResolved(id: string, at: number) {
    this.pendingPermissionIds.delete(id);
    if (this.firstOutputAt !== undefined) this.startSegmentIfReady(at);
  }

  onEvent(event: NormalizedDriverEvent, at: number) {
    const toolCallId = typeof event.data?.id === 'string' ? event.data.id : undefined;
    if (event.type === 'permission_request') {
      const status = event.data?.status;
      if (toolCallId && (!status || status === 'pending')) this.onPermissionPending(toolCallId, at);
      return;
    }
    if (event.type === 'tool_call') {
      if (this.firstOutputAt === undefined) this.firstOutputAt = at;
      this.closeSegment(at);
      if (toolCallId) this.activeToolCallIds.add(toolCallId);
      return;
    }
    if (event.type === 'tool_result') {
      if (toolCallId) {
        this.activeToolCallIds.delete(toolCallId);
        this.pendingPermissionIds.delete(toolCallId);
      } else {
        this.activeToolCallIds.clear();
      }
      if (this.firstOutputAt !== undefined) this.startSegmentIfReady(at);
      return;
    }
    if (event.type === 'text' || event.type === 'thinking') {
      if (this.firstOutputAt === undefined) this.firstOutputAt = at;
      // 收到新的正文/思考流说明模型已处于输出态；即便上游漏发了某个 tool_result 导致集合残留，也不应永久锁死计时。
      if (this.pendingPermissionIds.size === 0 && this.activeSegmentStart === undefined) {
        this.activeSegmentStart = at;
      }
    }
  }

  finish(streamEndedAt: number, finishedAt = streamEndedAt): { durationMs: number; generationMs?: number; ttftMs?: number } {
    this.closeSegment(streamEndedAt);
    const durationMs = Math.max(1, finishedAt - this.turnStartedAt);
    return {
      durationMs,
      ...(this.llmActiveMs > 0 ? { generationMs: Math.min(durationMs, this.llmActiveMs) } : {}),
      ...(this.firstOutputAt !== undefined ? { ttftMs: Math.max(0, this.firstOutputAt - this.turnStartedAt) } : {})
    };
  }
}

export interface ResolvedModelSelection {
  /** Canonical advertised model ID to pass to ACP (`setConfigOption` / `setModel`). */
  model: string;
  /** Extracted reasoning effort when the requested ID encoded an effort suffix or `[effort=...]`. */
  reasoningEffort?: string;
  /** True when the input was normalized to a different advertised model ID. */
  normalized: boolean;
}

const STANDARD_EFFORT_TOKENS = new Set(['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function collectConfigOptionValues(option: Record<string, any> | undefined): string[] {
  if (!option || !Array.isArray(option.options)) return [];
  const values: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    values.push(trimmed);
  };
  for (const entry of option.options) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.value === 'string') {
      push(entry.value);
    } else if (Array.isArray(entry.options)) {
      for (const nested of entry.options) push(nested?.value);
    }
  }
  return values;
}

function findModelConfigOption(options: readonly Record<string, any>[] | undefined): Record<string, any> | undefined {
  return options?.find(option => option?.id === 'model' || option?.category === 'model');
}

function findReasoningConfigOption(options: readonly Record<string, any>[] | undefined): Record<string, any> | undefined {
  return options?.find(option => option?.category === 'thought_level' || option?.id === 'reasoning_effort' || option?.id === 'effort');
}

function matchAdvertisedValue(candidate: string, advertised: readonly string[]): string | undefined {
  return resolveAdvertisedModelValue(candidate, advertised);
}

/** 按顶层逗号拆分模型列表文本，保护方括号包裹值（如 `["magpie","workbuddy/deepseek-v4.1-flash"]`）内部的逗号不被切碎。 */
function splitCommaListPreservingBrackets(rawList: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let bracketDepth = 0;
  let inQuote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < rawList.length; i += 1) {
    const ch = rawList[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuote) {
      current += ch;
      escaped = true;
      continue;
    }
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      current += ch;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ']' && bracketDepth > 0) {
      bracketDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === ',' && bracketDepth === 0) {
      if (current.trim()) tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) tokens.push(current);
  return tokens;
}

/**
 * 将请求模型 ID 对齐到 ACP 通告的规范模型 ID（通用逻辑，不硬编码模型家族名）：
 * 1. 若原串已在可用列表里，直接命中（不拆分自带 `-` 的模型名，如 `gemini-pro-orchestrator-neon`）；
 * 2. 若带 `[...]` 参数后缀（如 `sonnet[1m]`、`grok-4.6[effort=high]`），拆出基础模型并按需提取 `effort`；
 * 3. 若带 `-<effort>` / `:<effort>` 后缀（如 `gemini-helium-xhigh`、`claude-opus-5-5-high`）且基础名在可用列表内，
 *    归一化为规范基础模型 ID，并顺带拆出目标思考深度供运行时同步应用。
 */
export function resolveModelAgainstAvailable(
  requestedModel: string,
  availableModels: readonly string[],
  availableEfforts: readonly string[] = []
): ResolvedModelSelection | undefined {
  const trimmed = requestedModel.trim();
  if (!trimmed || availableModels.length === 0) return undefined;

  if (availableModels.includes(trimmed)) {
    return { model: trimmed, normalized: false };
  }
  const caseMatch = matchAdvertisedValue(trimmed, availableModels);
  if (caseMatch) {
    return { model: caseMatch, normalized: caseMatch !== trimmed };
  }

  const effortLookup = new Map<string, string>();
  for (const effort of availableEfforts) {
    const clean = effort.trim();
    if (clean && !effortLookup.has(clean.toLowerCase())) {
      effortLookup.set(clean.toLowerCase(), clean);
    }
  }
  const resolveEffortToken = (raw: string): string | undefined => {
    const lower = raw.trim().toLowerCase();
    if (!lower) return undefined;
    if (effortLookup.has(lower)) return effortLookup.get(lower);
    if (STANDARD_EFFORT_TOKENS.has(lower)) return lower;
    return undefined;
  };

  const bracketMatch = trimmed.match(/^(.+?)\[([^\]]+)\]$/);
  if (bracketMatch) {
    const baseCandidate = bracketMatch[1]!.trim();
    const matchedBase = matchAdvertisedValue(baseCandidate, availableModels);
    if (matchedBase) {
      const effortMatch = /(?:^|,)\s*effort\s*=\s*([^,\]]+)/i.exec(bracketMatch[2]!);
      const extractedEffort = effortMatch?.[1] ? resolveEffortToken(effortMatch[1]) : undefined;
      return {
        model: matchedBase,
        ...(extractedEffort ? { reasoningEffort: extractedEffort } : {}),
        normalized: true
      };
    }
  }

  const suffixMatch = trimmed.match(/^(.+?)[-:]([a-z0-9_]+)$/i);
  if (suffixMatch) {
    const baseCandidate = suffixMatch[1]!.trim();
    const suffixToken = suffixMatch[2]!;
    const extractedEffort = resolveEffortToken(suffixToken);
    if (extractedEffort) {
      const matchedBase = matchAdvertisedValue(baseCandidate, availableModels);
      if (matchedBase) {
        return {
          model: matchedBase,
          reasoningEffort: extractedEffort,
          normalized: true
        };
      }
    }
  }

  return undefined;
}

export function resolveModelSelectionFromConfigOptions(
  requestedModel: string,
  configOptions?: readonly Record<string, any>[]
): ResolvedModelSelection | undefined {
  if (!configOptions?.length) return undefined;
  const availableModels = collectConfigOptionValues(findModelConfigOption(configOptions));
  if (!availableModels.length) return undefined;
  const availableEfforts = collectConfigOptionValues(findReasoningConfigOption(configOptions));
  return resolveModelAgainstAvailable(requestedModel, availableModels, availableEfforts);
}

const NON_MODEL_GATEWAY_ERROR_PATTERNS: readonly RegExp[] = [
  // Auth / invalid API key / OAuth grant / expired credentials (note: must NOT match "not available for this API key")
  /\b401\b|\bunauthorized\b|\binvalid[_\s-]?grant\b|invalid[_\s-]?api[_\s-]?key|invalid\s+x-api-key|authentication[_\s-]?(?:error|failed|required)|not\s+authenticated|unauthenticated|expired\s+(?:api\s*)?(?:token|key|credential)|invalid\s+(?:bearer|auth|access)?\s*token|api\s*key\s+(?:is\s+)?(?:invalid|expired|revoked|missing|disabled)/i,
  // Quota / billing / rate limit
  /\b(?:402|429)\b|insufficient[_\s-]?quota|quota[_\s-]?(?:exceeded|exhausted)|rate[_\s-]?limit|too\s+many\s+requests|credit\s+balance|out\s+of\s+credits|\bbilling\b|payment\s+required|budget\s+exceeded/i,
  // Geographic / country / region / location / account / org restrictions
  /country,\s*region,\s*or\s*territory|unsupported[_\s-]?(?:country|region|location|territory)|(?:user\s+)?location\s+(?:is\s+)?not\s+supported|country\s+(?:is\s+)?not\s+supported|not\s+available\s+in\s+your\s+(?:country|region|location|area)|geo(?:graphic)?[_\s-]?(?:block|restrict)|region[_\s-]?(?:block|restrict|not\s+supported)|account\s+(?:is\s+|has\s+been\s+)?(?:suspended|disabled|banned|blocked|deactivated|terminated)|organization\s+(?:is\s+|has\s+been\s+)?(?:suspended|disabled|blocked)/i,
  // Transport / network / timeout
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b|fetch\s+failed|network\s+error|timed?\s*out/i
];

const UNADVERTISED_OR_CONFIG_MODEL_PATTERNS: readonly RegExp[] = [
  /did not advertise (?:that model|model support)/i,
  /cannot (?:replay saved model|apply --model)\b/i,
  /invalid value for config option ['"]?model['"]?/i
];

const GATEWAY_MODEL_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  /(?:the\s+)?(?:requested\s+)?model\s+(?:['"`][^'"`\n]+['"`]|[^\s'"`,;:]+)\s+(?:is\s+)?(?:not\s+available|unavailable|not\s+found|does\s+not\s+exist|is\s+not\s+supported|not\s+supported|not\s+allowed|not\s+permitted|is\s+deprecated|has\s+been\s+deprecated|no\s+longer\s+(?:available|supported))/i,
  /\bmodel\s+(?:is\s+)?(?:not\s+(?:available|found|supported|allowed|permitted)|unavailable|does\s+not\s+exist|deprecated|has\s+been\s+deprecated|no\s+longer\s+(?:available|supported))\b/i,
  /(?:key|token|user|team|virtual\s+key)\s+(?:is\s+)?not\s+(?:allowed|authorized|permitted)\s+to\s+access\s+model\b/i,
  /(?:access\s+to\s+)?model\s+(?:['"`][^'"`\n]+['"`]|[^\s'"`,;:]+)\s+(?:is\s+)?(?:denied|forbidden|disallowed|restricted)\b/i,
  /\b(?:model_not_found|model_not_available|model_not_allowed|unsupported_model|invalid_model)\b/i,
  /(?:invalid|unknown|unsupported|unrecognized|unavailable)\s+model(?:\s+name|\s+id)?\b/i,
  /model\s+name\s+is\s+invalid\b/i,
  /(?:do|does)\s+not\s+have\s+access\s+to\s+(?:the\s+)?model\b/i,
  /not\s+authorized\s+to\s+(?:use|access)\s+(?:the\s+)?model\b/i,
  /no\s+channel\s+(?:available|found)\s+for\s+model\b/i,
  /not_found_error:\s*model\b/i
];

function collectErrorTextChain(error: unknown): string[] {
  const texts: string[] = [];
  const pushDataText = (value: unknown) => {
    if (typeof value === 'string') {
      if (value.trim()) texts.push(value);
      return;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const dataRec = value as { details?: unknown; message?: unknown; error?: unknown };
      if (typeof dataRec.details === 'string' && dataRec.details.trim()) texts.push(dataRec.details);
      if (typeof dataRec.message === 'string' && dataRec.message.trim()) texts.push(dataRec.message);
      if (typeof dataRec.error === 'string' && dataRec.error.trim()) texts.push(dataRec.error);
    }
  };
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    if (typeof current === 'string') {
      if (current.trim()) texts.push(current);
      break;
    }
    if (current instanceof Error && current.message.trim()) {
      texts.push(current.message);
    }
    if (typeof current === 'object' && current !== null) {
      const rec = current as {
        message?: unknown;
        data?: unknown;
        acp?: { message?: unknown; data?: unknown };
      };
      if (!(current instanceof Error) && typeof rec.message === 'string' && rec.message.trim()) {
        texts.push(rec.message);
      }
      pushDataText(rec.data);
      if (typeof rec.acp?.message === 'string' && rec.acp.message.trim()) texts.push(rec.acp.message);
      pushDataText(rec.acp?.data);
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return texts;
}

/**
 * 判断错误是否明确指向「所选模型不被当前 Agent / 网关支持或允许访问」：
 * - 涵盖 ACP 未声明模型、config option model 非法值，以及 LiteLLM / Anthropic / OpenAI 网关的 403/404 模型不可用错误；
 * - 严格排除 401 鉴权失败、402/429 额度/限流、地区/账号封禁与网络超时错误，绝不把账号或环境故障误判成模型错误。
 */
export function isModelUnavailableError(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    if (typeof current === 'object' && current !== null) {
      const record = current as { reason?: unknown; code?: unknown };
      if (record.reason === 'unadvertised-model' || record.reason === 'missing-capability') return true;
      if (record.code === 'ACP_MODEL_UNSUPPORTED' || record.code === 'MODEL_UNAVAILABLE_ON_GATEWAY') return true;
    }
    current = current instanceof Error ? current.cause : undefined;
  }

  const texts = collectErrorTextChain(error);
  if (texts.length === 0) return false;
  const combined = texts.join('\n');

  if (UNADVERTISED_OR_CONFIG_MODEL_PATTERNS.some(pattern => pattern.test(combined))) {
    return true;
  }
  if (NON_MODEL_GATEWAY_ERROR_PATTERNS.some(pattern => pattern.test(combined))) {
    return false;
  }
  return GATEWAY_MODEL_UNAVAILABLE_PATTERNS.some(pattern => pattern.test(combined));
}

export interface UnadvertisedModelFallback {
  rejectedModel?: string;
  availableModels: string[];
  fallbackModel?: string;
  extractedReasoningEffort?: string;
}

/**
 * 解析 acpx / 网关抛出的模型不可用错误（含未声明模型、`Invalid value for config option model`、网关 403 模型受限等）：
 * - 若被拒模型带 `[...]` 或 `-<effort>` / `:<effort>` 后缀且基础名仍在可用列表中，优先归一化回退到基础名（并提取思考深度）；
 * - 若网关明确声明当前虚拟 Key 仅允许单一可用模型（如 LiteLLM `can only access models=['...']`），直接回退到该唯一允许模型；
 * - 否则回退为 `undefined`（交由 Agent 运行时默认模型处理）。
 */
export function parseUnadvertisedModelFallback(error: unknown, requestedModel?: string): UnadvertisedModelFallback {
  let rejectedModel = requestedModel?.trim() || undefined;
  const availableModels: string[] = [];
  const seen = new Set<string>();
  let fromKeyAllowlist = false;
  const addAvailable = (rawToken: string) => {
    const trimmed = rawToken.trim().replace(/^['"`]+|['"`]+$/g, '').trim();
    if (!trimmed || /^none advertised$/i.test(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    availableModels.push(trimmed);
  };

  for (const message of collectErrorTextChain(error)) {
    if (!rejectedModel) {
      const patterns = [
        /Cannot (?:replay saved model|apply --model)\s+"(\[[^\n\]]+\]|[^"]+)"/i,
        /Failed session\/set_config_option for model\s+"(\[[^\n\]]+\]|[^"]+)"/i,
        /Invalid value for config option ['"]?model['"]?:\s*(\[[^\n\]]+\]|[^\s.,;'"()]+)/i,
        /(?:The\s+)?requested\s+model\s+['"]([^'"]+)['"]/i,
        /Tried to access\s+([^\s.,;'"]+)/i
      ];
      for (const pattern of patterns) {
        const match = message.match(pattern);
        if (match?.[1]?.trim()) {
          rejectedModel = match[1].trim();
          break;
        }
      }
    }
    const availMatch = message.match(/Available models:\s*([^\n]+)/i);
    if (availMatch?.[1]) {
      const listPart = availMatch[1].split(/\.\s+(?=[A-Z])/)[0]!.replace(/\.\s*$/, '');
      for (const token of splitCommaListPreservingBrackets(listPart)) {
        addAvailable(token);
      }
    }
    const allowlistMatch = message.match(/can only access models=\[([^\]]+)\]/i);
    if (allowlistMatch?.[1]) {
      fromKeyAllowlist = true;
      for (const token of allowlistMatch[1].split(',')) {
        addAvailable(token);
      }
    }
  }

  let fallbackModel: string | undefined;
  let extractedReasoningEffort: string | undefined;
  if (rejectedModel && availableModels.length > 0) {
    const resolved = resolveModelAgainstAvailable(rejectedModel, availableModels);
    if (resolved && resolved.model !== rejectedModel) {
      fallbackModel = resolved.model;
      extractedReasoningEffort = resolved.reasoningEffort;
    } else if (fromKeyAllowlist && availableModels.length === 1 && availableModels[0] !== rejectedModel) {
      fallbackModel = availableModels[0];
    }
  } else if (!rejectedModel && fromKeyAllowlist && availableModels.length === 1) {
    fallbackModel = availableModels[0];
  }
  return {
    rejectedModel,
    availableModels,
    fallbackModel,
    ...(extractedReasoningEffort ? { extractedReasoningEffort } : {})
  };
}

export function findFastModeConfigOption(options: readonly Record<string, any>[]): Record<string, any> | undefined {
  return options.find(option => option?.id === 'fast-mode' || option?.id === 'fast_mode');
}

export function parseFastModeOptionValue(option: Record<string, any> | undefined): boolean | undefined {
  if (!option) return undefined;
  const current = option.currentValue;
  if (typeof current === 'boolean') return current;
  if (typeof current === 'string') {
    const normalized = current.trim().toLowerCase();
    if (normalized === 'on' || normalized === 'fast' || normalized === 'true' || normalized === 'enabled') return true;
    if (normalized === 'off' || normalized === 'default' || normalized === 'normal' || normalized === 'false' || normalized === 'disabled') return false;
  }
  return undefined;
}

export function resolveFastModeTargetValue(option: Record<string, any>, enabled: boolean): string {
  const candidates = enabled ? ['on', 'fast', 'true', 'enabled'] : ['off', 'default', 'normal', 'false', 'disabled'];
  if (Array.isArray(option.options)) {
    for (const candidate of candidates) {
      const hit = option.options.find((item: any) => typeof item?.value === 'string' && item.value.toLowerCase() === candidate);
      if (hit?.value) return hit.value;
    }
  }
  return enabled ? 'on' : 'off';
}

export class AcpxAdapter {
  private readonly runtime: AcpRuntime;
  private readonly sessionStore: AcpSessionStore;
  private handle?: AcpRuntimeHandle;
  private turn?: AcpRuntimeTurn;
  private activeTiming?: TurnTimingTracker;
  private readonly pendingPermissions = new Map<string, (decision: AcpPermissionDecision) => void>();
  private readonly sessionKey: string;
  private reportedTitle?: string;
  private riskPolicy?: ToolRiskPolicy;
  private permissionMode: PermissionMode;
  private cachedConfigOptions?: Array<Record<string, any>>;
  private steeringSupported?: boolean;
  private readonly controlTimeoutMs: number;
  private startedConfigFingerprint?: string;
  private resumeSessionDisabled = false;
  private sessionRebuiltOnLastStart = false;
  private lastModelSwitchOutcome?: AcpSetModelResult['outcome'];
  private hadExistingRecordOnStart = false;
  private replaceSessionEnvPending: boolean;

  constructor(readonly agent: SessionAgentConfig, private readonly options: AcpxAdapterOptions) {
    const cwd = agent.cwd ?? process.cwd(); this.sessionKey = options.sessionKey ?? `agentdock-${agent.id}`;
    this.permissionMode = agent.permissionMode;
    this.replaceSessionEnvPending = Boolean(options.replaceSessionEnv);
    this.controlTimeoutMs = options.controlTimeoutMs ?? Math.min(Math.max(1_000, agent.timeout * 1000), ACP_CONTROL_TIMEOUT_MS);
    this.sessionStore = createRuntimeStore({ stateDir: join(cwd, '.agentdock', 'acpx') });
    this.runtime = createAcpRuntime({
      cwd,
      sessionStore: this.sessionStore,
      agentRegistry: createAgentRegistry({ overrides: { [agent.id]: resolveAcpxAgentArgv(agent) } }),
      permissionMode: agent.permissionMode === 'full-trust' ? 'approve-all' : agent.permissionMode === 'deny-all' ? 'deny-all' : 'approve-reads',
      nonInteractivePermissions: 'fail', timeoutMs: agent.timeout * 1000,
      onPermissionRequest: async request => {
        const raw = request.raw as any; const id = raw.toolCall?.toolCallId ?? `permission-${Date.now()}`;
        const candidate = flattenRiskText({ title: raw.toolCall?.title, input: raw.toolCall?.rawInput ?? raw.toolCall?.input ?? raw }).join('\n');
        if (this.riskPolicy?.enabled && !this.riskPolicy.authorized) {
          try {
            if (await testRegexWithTimeout(this.riskPolicy.pattern, candidate)) {
              this.options.onEvent({ type: 'permission_request', data: { id, toolCallId: raw.toolCall?.toolCallId, title: `高危操作已被 AgentDock 拦截：${raw.toolCall?.title ?? 'tool'}`, options: [], status: 'rejected' } });
              return { outcome: 'reject_once' };
            }
          } catch (error) {
            this.options.onEvent({ type: 'permission_request', data: { id, toolCallId: raw.toolCall?.toolCallId, title: `安全正则匹配异常，已拒绝操作：${error instanceof Error ? error.message : String(error)}`, options: [], status: 'rejected' } });
            return { outcome: 'reject_once' };
          }
        }
        if (this.permissionMode === 'full-trust') return { outcome: 'allow_once' };
        if (this.permissionMode === 'deny-all') return { outcome: 'reject_once' };
        if (this.permissionMode === 'approve-reads' && /read|search|fetch/i.test(String(request.inferredKind ?? ''))) return { outcome: 'allow_once' };
        this.activeTiming?.onPermissionPending(id, Date.now());
        this.options.onEvent({ type: 'permission_request', data: { id, toolCallId: raw.toolCall?.toolCallId, title: raw.toolCall?.title ?? 'Permission required', options: raw.options ?? [], status: 'pending' } });
        return new Promise<AcpPermissionDecision>(resolve => this.pendingPermissions.set(id, resolve));
      }
    });
  }

  private sessionInput() {
    const resumeSessionId = !this.resumeSessionDisabled ? this.options.resumeSessionId : undefined;
    return {
      sessionKey: this.sessionKey,
      agent: this.agent.id,
      mode: 'persistent' as const,
      cwd: this.agent.cwd,
      ...(resumeSessionId ? { resumeSessionId } : {}),
      sessionOptions: buildAcpxSessionOptions(this.agent)
    };
  }
  private isMissingPersistentSession(error: unknown): boolean {
    for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
      const message = current instanceof Error ? current.message : String(current);
      if (/could not be resumed|resource not found/i.test(message)) return true;
      current = current instanceof Error ? current.cause : undefined;
    }
    return false;
  }
  private isSessionLoadIncompatibleError(error: unknown): boolean {
    if (this.isMissingPersistentSession(error)) return true;
    for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
      const message = current instanceof Error ? current.message : String(current);
      if (/(?:thread|session)\s+[^\n]*not found|no rollout found|session has ended|query closed|query stream[^\n]*ended|model_provider[^\n]*mismatch|provider[^\n]*mismatch/i.test(message)) {
        return true;
      }
      current = current instanceof Error ? current.cause : undefined;
    }
    return false;
  }
  private isRecoverableSetModelError(error: unknown): boolean {
    if (error instanceof AcpControlTimeoutError) return false;
    if (this.isUnadvertisedModelError(error) || this.isSessionLoadIncompatibleError(error)) return true;
    for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
      const record = current as { code?: unknown };
      if (record.code === 'ACP_BACKEND_UNSUPPORTED_CONTROL' || record.code === -32602) return true;
      const message = current instanceof Error ? current.message : String(current);
      if (/invalid value for config option|invalid params|unsupported model|unknown model|does not advertise|does not support runtime model switching|session has ended|query closed|model[^\n]*(?:not found|not supported|unavailable)/i.test(message)) {
        return true;
      }
      current = current instanceof Error ? current.cause : undefined;
    }
    return false;
  }
  getConfigFingerprint(): string | undefined {
    return this.startedConfigFingerprint;
  }
  async hasConfigChanged(): Promise<boolean> {
    if (!this.startedConfigFingerprint) return false;
    const current = await computeAgentRuntimeFingerprint(this.agent).catch(() => undefined);
    return Boolean(current && current !== this.startedConfigFingerprint);
  }
  consumeSessionRebuilt(): boolean {
    const rebuilt = this.sessionRebuiltOnLastStart;
    this.sessionRebuiltOnLastStart = false;
    return rebuilt;
  }
  consumeLastModelSwitchOutcome(): AcpSetModelResult['outcome'] | undefined {
    const outcome = this.lastModelSwitchOutcome;
    this.lastModelSwitchOutcome = undefined;
    return outcome;
  }
  private async resetPersistentState() {
    const record = await this.sessionStore.load(this.sessionKey);
    if (!record) return;
    record.acpx = { ...record.acpx, reset_on_next_ensure: true };
    await this.sessionStore.save(record);
  }
  private async resetWhenScopedEnvironmentChanged() {
    const desired = buildAcpxSessionOptions(this.agent).env ?? {};
    const scopedKeys = AGENTDOCK_GROUP_TOOLS_ENV_KEYS;
    if (!scopedKeys.some(key => desired[key])) return;
    const record = await this.sessionStore.load(this.sessionKey);
    if (!record) return;
    const stored = record.acpx?.session_options?.env ?? {};
    if (scopedKeys.every(key => stored[key] === desired[key])) return;
    record.acpx = { ...record.acpx, reset_on_next_ensure: true };
    await this.sessionStore.save(record);
  }
  private async syncDesiredOptionsBeforeEnsure(): Promise<{ syncedReasoning: boolean; syncedFastMode: boolean }> {
    const record = await this.sessionStore.load(this.sessionKey);
    if (!record) {
      this.replaceSessionEnvPending = false;
      return { syncedReasoning: false, syncedFastMode: false };
    }
    const acpxState: Record<string, any> = { ...(record.acpx ?? {}) };
    let changed = false;

    const desiredSessionOptions = buildAcpxSessionOptions(this.agent);
    const desiredEnv = desiredSessionOptions.env ?? {};
    const storedEnv: Record<string, string> = acpxState.session_options?.env && typeof acpxState.session_options.env === 'object'
      ? { ...acpxState.session_options.env }
      : {};
    let nextEnv: Record<string, string> | undefined;
    if (this.replaceSessionEnvPending) {
      this.replaceSessionEnvPending = false;
      const desiredKeys = Object.keys(desiredEnv).sort();
      const storedKeys = Object.keys(storedEnv).sort();
      const envDiffers = desiredKeys.length !== storedKeys.length
        || desiredKeys.some((k, idx) => k !== storedKeys[idx] || desiredEnv[k] !== storedEnv[k]);
      if (envDiffers) {
        nextEnv = { ...desiredEnv };
      }
    } else {
      let envChanged = false;
      const mergedEnv: Record<string, string> = { ...storedEnv };
      for (const [key, value] of Object.entries(desiredEnv)) {
        if (typeof value === 'string' && mergedEnv[key] !== value) {
          mergedEnv[key] = value;
          envChanged = true;
        }
      }
      if (envChanged) nextEnv = mergedEnv;
    }

    const modelDiffers = Boolean(this.agent.model && acpxState.session_options?.model !== this.agent.model);
    if (modelDiffers || nextEnv !== undefined) {
      const nextSessionOptions: Record<string, any> = { ...(acpxState.session_options ?? {}) };
      if (this.agent.model) {
        nextSessionOptions.model = this.agent.model;
      }
      if (nextEnv !== undefined) {
        if (Object.keys(nextEnv).length > 0) nextSessionOptions.env = nextEnv;
        else delete nextSessionOptions.env;
      }
      if (isCodexAgent(this.agent) && this.agent.model) {
        nextSessionOptions.env = { ...(nextSessionOptions.env ?? {}), [AGENTDOCK_RUNTIME_ENV_KEYS.codexModel]: this.agent.model };
      }
      acpxState.session_options = nextSessionOptions;
      changed = true;
    }

    if (modelDiffers && acpxState.desired_config_options && typeof acpxState.desired_config_options === 'object') {
      const nextDesired: Record<string, any> = { ...acpxState.desired_config_options };
      let desiredChanged = false;
      for (const key of Object.keys(nextDesired)) {
        if (key === 'model') {
          delete nextDesired[key];
          desiredChanged = true;
        }
      }
      if (desiredChanged) {
        if (Object.keys(nextDesired).length > 0) acpxState.desired_config_options = nextDesired;
        else delete acpxState.desired_config_options;
        changed = true;
      }
    }

    const storedOptions = Array.isArray(acpxState.config_options) ? acpxState.config_options as Array<Record<string, any>> : [];
    if (storedOptions.length) this.cachedConfigOptions = storedOptions;

    let syncedReasoning = false;
    if (this.agent.reasoningEffort && storedOptions.length) {
      const reasoning = storedOptions.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'effort');
      if (reasoning && typeof reasoning.id === 'string') {
        const currentDesired = acpxState.desired_config_options?.[reasoning.id];
        if (currentDesired !== this.agent.reasoningEffort) {
          acpxState.desired_config_options = { ...(acpxState.desired_config_options ?? {}), [reasoning.id]: this.agent.reasoningEffort };
          changed = true;
        }
        syncedReasoning = true;
      }
    }

    let syncedFastMode = false;
    if (typeof this.agent.fastMode === 'boolean' && storedOptions.length) {
      const fastOption = findFastModeConfigOption(storedOptions);
      if (fastOption && typeof fastOption.id === 'string') {
        const targetValue = resolveFastModeTargetValue(fastOption, this.agent.fastMode);
        const currentDesired = acpxState.desired_config_options?.[fastOption.id];
        if (currentDesired !== targetValue) {
          acpxState.desired_config_options = { ...(acpxState.desired_config_options ?? {}), [fastOption.id]: targetValue };
          changed = true;
        }
        syncedFastMode = true;
      }
    }

    if (changed) {
      record.acpx = acpxState as typeof record.acpx;
      await this.sessionStore.save(record);
    }
    return { syncedReasoning, syncedFastMode };
  }
  /**
   * 为 ACP 配置控制调用（getStatus / setConfigOption / setMode）设置独立硬超时（默认上限 20s），
   * 与长轮次 prompt 的 agent.timeout（常为 600s）彻底解耦，避免单次控制面卡死拖垮 PATCH /config（#26）。
   */
  private async withControlTimeout<T>(operation: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeoutMs = this.controlTimeoutMs;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const err = new AcpControlTimeoutError(operation, timeoutMs);
        controller.abort(err);
        reject(err);
      }, timeoutMs);
    });
    const execution = Promise.resolve().then(() => task(controller.signal));
    // 防止超时后底层 Promise 晚到拒绝触发 UnhandledPromiseRejection
    void execution.catch(() => undefined);
    try {
      return await Promise.race([execution, timeoutPromise]);
    } catch (error) {
      if (isAcpxTimeoutError(error)) {
        throw new AcpControlTimeoutError(operation, timeoutMs, { cause: error });
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  private async loadConfigOptions(force = false): Promise<Array<Record<string, any>>> {
    if (!force && this.cachedConfigOptions?.length) return this.cachedConfigOptions;
    if (!this.handle || !this.runtime.getStatus) return [];
    const handle = this.handle;
    const status = await this.withControlTimeout('getStatus', signal => Promise.resolve(this.runtime.getStatus!({ handle, signal })));
    const options = Array.isArray(status?.details?.configOptions) ? status.details.configOptions as Array<Record<string, any>> : [];
    if (options.length) this.cachedConfigOptions = options;
    return options;
  }
  getConfigOptions(): Array<Record<string, any>> | undefined {
    return this.cachedConfigOptions;
  }
  getCurrentModel(): string | undefined {
    return this.agent.model;
  }
  getCurrentReasoningEffort(): string | undefined {
    return this.agent.reasoningEffort;
  }
  /**
   * 启动阶段应用配置里的思考深度。与模型同理：一个过期/不被当前模型支持的
   * reasoningEffort 不应让整个 Session 起不来（用户会被锁死在改不了配置的状态），
   * 因此这里降级为提示并继续，用 Agent 默认深度。
   * 注意：运行时通过 setReasoningEffort 显式切换仍会抛错——那是用户的即时操作，需要明确反馈。
   */
  private async applyReasoningEffort(skipWhenSyncedOnDormantRecord = false) {
    if (!this.handle || !this.agent.reasoningEffort) return;
    const requested = this.agent.reasoningEffort;
    const options = await this.loadConfigOptions(true);
    const reasoning = options.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'effort');
    const unsupported = !reasoning || typeof reasoning.id !== 'string'
      ? `Agent ${this.agent.id} 不支持配置思考深度`
      : (Array.isArray(reasoning.options) && !reasoning.options.some((option: any) => option?.value === requested))
        ? `模型 ${this.agent.model ?? '(默认)'} 不支持思考深度 ${requested}`
        : undefined;
    if (unsupported) {
      this.agent.reasoningEffort = undefined;
      this.options.onEvent({
        type: 'status',
        data: { state: 'reasoning_effort_fallback', rejectedReasoningEffort: requested, detail: unsupported, message: `已忽略无法使用的思考深度「${requested}」，本次改用 Agent 默认深度。${unsupported}。` }
      });
      return;
    }
    // 休眠会话重新唤醒且已把 desired_config_options 同步进持久化记录，或者当前值已一致时，
    // 避免在 start() 阶段额外拉起一次 control CLI，由随后同轮连接一并重放。
    if (reasoning!.currentValue === requested || skipWhenSyncedOnDormantRecord) return;
    if (!this.runtime.setConfigOption) return;
    const handle = this.handle;
    const response = await this.withControlTimeout('setConfigOption', signal =>
      Promise.resolve(this.runtime.setConfigOption!({ handle, key: reasoning!.id, value: requested, signal }))
    );
    if (response && Array.isArray((response as { configOptions?: unknown }).configOptions)) {
      this.cachedConfigOptions = (response as { configOptions: Array<Record<string, any>> }).configOptions;
    }
  }
  /**
   * 启动阶段应用已持久化的 Codex fast 模式配置。
   * 若会话重启或切到不支持 fast 的模型，优雅回落为关闭并发出提示事件，避免卡死整个会话启动。
   */
  private async applyFastMode(skipWhenSyncedOnDormantRecord = false) {
    if (!this.handle || typeof this.agent.fastMode !== 'boolean') return;
    const requested = this.agent.fastMode;
    const options = await this.loadConfigOptions(false);
    let fastOption = findFastModeConfigOption(options);
    if (!fastOption) {
      fastOption = findFastModeConfigOption(await this.loadConfigOptions(true));
    }
    if (!fastOption || typeof fastOption.id !== 'string') {
      if (requested) {
        this.agent.fastMode = false;
        this.options.onEvent({
          type: 'status',
          data: {
            state: 'fast_mode_fallback',
            fastMode: false,
            message: `当前会话（Agent: ${this.agent.id}${this.agent.model ? `，模型: ${this.agent.model}` : ''}）未开放 fast 模式，已自动回退为标准速度。`
          }
        });
      }
      return;
    }
    const current = parseFastModeOptionValue(fastOption);
    if (current === requested || skipWhenSyncedOnDormantRecord) return;
    if (!this.runtime.setConfigOption) return;
    const targetValue = resolveFastModeTargetValue(fastOption, requested);
    const handle = this.handle;
    const response = await this.withControlTimeout('setConfigOption', signal =>
      Promise.resolve(this.runtime.setConfigOption!({ handle, key: fastOption.id, value: targetValue, signal }))
    );
    if (response && Array.isArray((response as { configOptions?: unknown }).configOptions)) {
      this.cachedConfigOptions = (response as { configOptions: Array<Record<string, any>> }).configOptions;
    }
  }
  private isUnadvertisedModelError(error: unknown): boolean {
    return isModelUnavailableError(error);
  }
  private isSavedModelReplayError(error: unknown): boolean {
    for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
      const message = current instanceof Error ? current.message : String(current);
      if (/cannot replay saved model\b/i.test(message)) return true;
      current = current instanceof Error ? current.cause : undefined;
    }
    return false;
  }
  private canRecoverUnadvertisedModel(error: unknown, phase: 'start' | 'send'): boolean {
    if (!this.isUnadvertisedModelError(error)) return false;
    // 休眠会话重放已落盘的旧模型，或已有历史持久化记录在网关切换后重新唤醒时，
    // 无论何种 Agent（含 Codex）都必须自愈解卡；
    // 仅在全新建 Codex 会话显式传入不支持的 --model 时仍按既有约定直接报错。
    if (this.isSavedModelReplayError(error)) return true;
    if (isCodexAgent(this.agent)) return this.hadExistingRecordOnStart || phase === 'send';
    if (phase === 'start') return Boolean(this.agent.model);
    return Boolean(this.agent.model)
      || this.hadExistingRecordOnStart
      || Boolean(parseUnadvertisedModelFallback(error, this.agent.model).fallbackModel);
  }
  private async scrubPersistedModel(fallbackModel?: string) {
    const record = await this.sessionStore.load(this.sessionKey);
    if (!record) return;
    const acpxState: Record<string, any> = { ...(record.acpx ?? {}) };

    if (acpxState.session_options && typeof acpxState.session_options === 'object') {
      const nextSessionOptions: Record<string, any> = { ...acpxState.session_options };
      if (fallbackModel) nextSessionOptions.model = fallbackModel;
      else delete nextSessionOptions.model;
      if (isCodexAgent(this.agent) && nextSessionOptions.env && typeof nextSessionOptions.env === 'object') {
        const nextEnv: Record<string, any> = { ...nextSessionOptions.env };
        if (fallbackModel) nextEnv[AGENTDOCK_RUNTIME_ENV_KEYS.codexModel] = fallbackModel;
        else delete nextEnv[AGENTDOCK_RUNTIME_ENV_KEYS.codexModel];
        nextSessionOptions.env = nextEnv;
      }
      acpxState.session_options = nextSessionOptions;
    }

    if (fallbackModel) {
      acpxState.current_model_id = fallbackModel;
      if ('desired_model_id' in acpxState) acpxState.desired_model_id = fallbackModel;
    } else {
      delete acpxState.current_model_id;
      delete acpxState.desired_model_id;
    }

    if (acpxState.desired_config_options && typeof acpxState.desired_config_options === 'object') {
      const nextDesired: Record<string, any> = { ...acpxState.desired_config_options };
      const modelKeys = new Set<string>(['model']);
      const storedOptions = Array.isArray(acpxState.config_options) ? acpxState.config_options as Array<Record<string, any>> : [];
      for (const option of storedOptions) {
        if ((option?.category === 'model' || option?.id === 'model') && typeof option?.id === 'string') {
          modelKeys.add(option.id);
        }
      }
      for (const key of modelKeys) {
        if (!Object.hasOwn(nextDesired, key)) continue;
        if (fallbackModel) nextDesired[key] = fallbackModel;
        else delete nextDesired[key];
      }
      if (Object.keys(nextDesired).length > 0) acpxState.desired_config_options = nextDesired;
      else delete acpxState.desired_config_options;
    }

    record.acpx = acpxState as typeof record.acpx;
    await this.sessionStore.save(record);
  }
  private async recoverUnadvertisedModel(error: unknown) {
    const { rejectedModel, fallbackModel, extractedReasoningEffort } = parseUnadvertisedModelFallback(error, this.agent.model);
    const rejected = rejectedModel ?? this.agent.model ?? '(unknown)';
    const detail = error instanceof Error ? error.message : String(error);
    this.agent.model = fallbackModel;
    if (extractedReasoningEffort && !this.agent.reasoningEffort) {
      this.agent.reasoningEffort = extractedReasoningEffort;
    }
    this.cachedConfigOptions = undefined;
    await this.scrubPersistedModel(fallbackModel);
    const rejectedLabel = formatModelDisplayId(rejected);
    const fallbackLabel = fallbackModel ? formatModelDisplayId(fallbackModel) : undefined;
    const message = fallbackLabel
      ? `已将无法使用的模型「${rejectedLabel}」自动回退为「${fallbackLabel}」，会话已继续执行。`
      : `已忽略无法使用的默认模型「${rejectedLabel}」，本次改用 Agent 默认模型。请在配置里改为该 Agent 实际支持的模型 ID。`;
    // 用 status 事件而非 error：本轮并未失败（已退回可用模型继续跑），
    // 发 error 会把飞书卡片染红、也会让 Web 时间线显示成运行失败。
    this.options.onEvent({
      type: 'status',
      data: {
        state: 'model_fallback',
        rejectedModel: rejected,
        fallbackModel: fallbackModel ?? null,
        detail,
        message
      }
    });
  }
  private async ensureSessionWithModelRecovery() {
    try { this.handle = await this.runtime.ensureSession(this.sessionInput()); }
    catch (error) {
      // 配置或历史会话里存了一个该 Agent / 网关不再支持的模型（含 403 模型不可用）时，
      // acpx 会直接拒绝建会话或重放，用户会被锁死在无法发送也改不了配置的状态。
      if (!this.canRecoverUnadvertisedModel(error, 'start')) throw error;
      await this.recoverUnadvertisedModel(error);
      try {
        this.handle = await this.runtime.ensureSession(this.sessionInput());
      } catch (retryError) {
        // 若首次回退给出了候选模型但仍被网关拒绝，彻底清空模型覆写改用运行时默认再重试一次。
        if (!this.agent.model || !this.isUnadvertisedModelError(retryError)) throw retryError;
        await this.recoverUnadvertisedModel(retryError);
        this.handle = await this.runtime.ensureSession(this.sessionInput());
      }
    }
  }
  private async applyPermissionMode() {
    if (isCodexAgent(this.agent)) return this.applyCodexPermissionMode();
    if (isClaudeAgent(this.agent)) return this.applyClaudePermissionMode();
  }
  private async setSessionMode(mode: string) {
    const handle = this.handle!;
    await this.withControlTimeout('setMode', signal =>
      Promise.resolve(this.runtime.setMode!({ handle, mode, signal }))
    );
  }
  private async applyCodexPermissionMode() {
    if (!this.handle || !isCodexAgent(this.agent)) return;
    // ACP 客户端自动批准与 Codex 自身的审批/沙箱模式是两层配置。
    // 每次发送前重申模式，恢复旧会话或收回 full-trust 后也不能沿用旧授权。
    const mode = this.permissionMode === 'full-trust' ? 'agent-full-access' : 'read-only';
    if (!this.runtime.setMode) throw new Error('当前 ACPX 不支持配置 Codex 权限模式，已停止执行。');
    try {
      await this.setSessionMode(mode);
    }
    catch (cause) {
      if (cause instanceof AcpControlTimeoutError || this.isSessionLoadIncompatibleError(cause)) throw cause;
      throw new Error(`无法将 Codex 权限模式设为 ${mode}，已停止执行。`, { cause });
    }
  }
  private async applyClaudePermissionMode() {
    if (!this.handle || !isClaudeAgent(this.agent)) return;
    // claude-agent-acp 0.106 起内置默认模式是 auto，且会话恢复会沿用 transcript
    // 里的 auto。auto 的分类器可能在 canUseTool/ACP 之前直接拒绝工具调用，
    // 使客户端 full-trust 回调完全失效，因此必须显式同步到 ACP 会话。
    if (!this.runtime.setMode) throw new Error('当前 ACPX 不支持配置 Claude 权限模式，已停止执行。');
    const bypassAllowed = this.permissionMode === 'full-trust'
      && !(this.riskPolicy?.enabled && !this.riskPolicy.authorized);
    const mode = bypassAllowed ? 'bypassPermissions' : 'default';
    try {
      await this.setSessionMode(mode);
    }
    catch (cause) {
      if (cause instanceof AcpControlTimeoutError || this.isSessionLoadIncompatibleError(cause)) throw cause;
      // 以 root 运行或企业策略禁用 bypass 时，Claude ACP 会拒绝该模式。
      // 退回 default 让权限请求重新经过 ACP onPermissionRequest，而不是停摆。
      if (mode === 'bypassPermissions') {
        try {
          await this.setSessionMode('default');
          return;
        }
        catch (fallbackCause) {
          if (fallbackCause instanceof AcpControlTimeoutError || this.isSessionLoadIncompatibleError(fallbackCause)) throw fallbackCause;
          throw new Error('无法将 Claude 权限模式设为 default，已停止执行。', { cause: fallbackCause });
        }
      }
      throw new Error(`无法将 Claude 权限模式设为 ${mode}，已停止执行。`, { cause });
    }
  }
  async start() {
    this.sessionRebuiltOnLastStart = false;
    this.hadExistingRecordOnStart = Boolean(await this.sessionStore.load(this.sessionKey).catch(() => undefined));
    await this.resetWhenScopedEnvironmentChanged();
    let { syncedReasoning, syncedFastMode } = await this.syncDesiredOptionsBeforeEnsure();
    await this.ensureSessionWithModelRecovery();
    let rebuiltSession = false;
    let recoveredModel = false;
    while (true) {
      try {
        await this.applyPermissionMode();
        await this.applyReasoningEffort(syncedReasoning);
        await this.applyFastMode(syncedFastMode);
        break;
      } catch (error) {
        if (!rebuiltSession && this.isSessionLoadIncompatibleError(error)) {
          rebuiltSession = true;
          this.sessionRebuiltOnLastStart = true;
          this.resumeSessionDisabled = true;
          await this.stop({ discardSession: true }).catch(() => undefined);
          await this.resetPersistentState();
          await this.ensureSessionWithModelRecovery();
          syncedReasoning = false;
          syncedFastMode = false;
          continue;
        }
        if (!recoveredModel && this.canRecoverUnadvertisedModel(error, 'start')) {
          if (!rebuiltSession && this.hadExistingRecordOnStart) {
            // 先保留用户目标模型并重建干净底层会话重试（应对旧会话目录/网关不兼容但新网关支持该模型的情况）。
            rebuiltSession = true;
            this.sessionRebuiltOnLastStart = true;
            this.resumeSessionDisabled = true;
            await this.stop({ discardSession: true }).catch(() => undefined);
            await this.resetPersistentState();
            await this.ensureSessionWithModelRecovery();
            syncedReasoning = false;
            syncedFastMode = false;
            continue;
          }
          recoveredModel = true;
          await this.stop().catch(() => undefined);
          await this.recoverUnadvertisedModel(error);
          await this.ensureSessionWithModelRecovery();
          syncedReasoning = false;
          syncedFastMode = false;
          continue;
        }
        await this.stop().catch(() => undefined);
        throw error;
      }
    }
    this.startedConfigFingerprint = await computeAgentRuntimeFingerprint(this.agent).catch(() => undefined);
    // 预热 configOptions 内存缓存，后续切模型/思考深度免一次 getStatus 往返。
    if (!this.cachedConfigOptions?.length) {
      await this.loadConfigOptions(true).catch(() => undefined);
    }
    // 探测底层 ACP Agent 在 initialize._meta.steering.supported 声明的轮中引导能力。
    await this.inspectSteeringClient().catch(() => undefined);
    // 老会话的标题回填：新建的会话这里记录里还是 null，读了等于没读；
    // 之前跑过、Agent 推过标题的会话，这一次打开就能把名字补上。
    await this.reportAgentTitle();
  }
  private async inspectSteeringClient(): Promise<{ client?: any; activeClient?: any; supported?: boolean }> {
    const runtimeAny = this.runtime as unknown as { getManager?: () => Promise<any> };
    if (typeof runtimeAny.getManager !== 'function') return { supported: this.steeringSupported };
    const manager = await runtimeAny.getManager();
    const candidates: any[] = [];
    if (manager?.liveClients && typeof manager.liveClients[Symbol.iterator] === 'function') {
      for (const item of manager.liveClients) candidates.push(item);
    }
    if (manager?.retainedSessionOwners instanceof Map) {
      for (const owner of manager.retainedSessionOwners.values()) {
        if (owner?.client && !candidates.includes(owner.client)) candidates.push(owner.client);
      }
    }
    let activeClient: any;
    let latestClient: any;
    for (const candidate of candidates) {
      if (!candidate) continue;
      latestClient = candidate;
      if (typeof candidate.hasActivePrompt === 'function' && candidate.hasActivePrompt()) {
        activeClient = candidate;
      }
    }
    const target = activeClient ?? latestClient;
    if (target?.initializeResult) {
      const supported = extractSteeringSupported(target.initializeResult);
      if (supported !== undefined) this.steeringSupported = supported;
    }
    return { client: target, activeClient, supported: this.steeringSupported };
  }
  /** 探测当前会话底层 ACP Agent 是否支持原生不中断轮中引导（`_session/steering`）。 */
  supportsMidTurnSteering(): boolean | undefined {
    if (typeof this.steeringSupported === 'boolean') return this.steeringSupported;
    const runtimeAny = this.runtime as unknown as { steer?: unknown; getManager?: unknown };
    // 真实 AcpxRuntime 提供了一等 steer() 接口，但是否支持仍以底层 Agent 握手声明为准；
    // 未暴露 manager 的自定义/测试桩 runtime 若显式注入了 steer()，则保持兼容视为支持。
    if (typeof runtimeAny.steer === 'function' && typeof runtimeAny.getManager !== 'function') return true;
    return undefined;
  }
  /**
   * 通过 ACP `_session/steering`（带 `idleBehavior: 'promptRequired'`）将引导消息直接注入当前运行轮次，
   * 不打断正在执行的工具或推理；等待 `turn.promptStarted` 以避免冷启动竞态，并核验活跃轮次未变更。
   */
  async steerMidTurn(prompt: string): Promise<AcpSteerResult> {
    if (this.steeringSupported === false) {
      return { outcome: 'unsupported', reason: 'Agent did not advertise ACP _session/steering support' };
    }
    const turn = this.turn;
    const handle = this.handle;
    if (!turn || !handle) return { outcome: 'idle', reason: 'no_active_turn' };
    try {
      await turn.promptStarted;
    } catch {
      return { outcome: 'idle', reason: 'turn_ended_before_prompt_started' };
    }
    if (this.turn !== turn || !this.handle) {
      return { outcome: 'idle', reason: 'turn_changed' };
    }

    const activeHandle = this.handle;
    const runtimeAny = this.runtime as unknown as {
      steer?: (input: {
        handle: AcpRuntimeHandle;
        text: string;
        idleBehavior?: 'promptRequired';
        signal?: AbortSignal;
      }) => Promise<{ outcome?: string; reason?: string } | boolean>;
    };
    if (typeof runtimeAny.steer === 'function') {
      try {
        const res = await this.withControlTimeout('steer', signal =>
          Promise.resolve(runtimeAny.steer!({ handle: activeHandle, text: prompt, idleBehavior: 'promptRequired', signal }))
        );
        if (res === true) {
          this.steeringSupported = true;
          return { outcome: 'injected' };
        }
        if (res === false) return { outcome: 'idle', reason: 'not_injected' };
        if (res && typeof res === 'object') {
          if (res.outcome === 'injected') {
            this.steeringSupported = true;
            return { outcome: 'injected' };
          }
          if (res.outcome === 'unsupported') {
            this.steeringSupported = false;
            return { outcome: 'unsupported', ...(res.reason ? { reason: res.reason } : {}) };
          }
          if (res.outcome === 'promptRequired' || res.outcome === 'idle') {
            return { outcome: 'idle', reason: res.reason ?? 'noRunningTurn' };
          }
          return { outcome: 'idle', ...(res.reason ? { reason: res.reason } : {}) };
        }
        return { outcome: 'idle' };
      } catch (error) {
        if (isAcpMethodUnsupportedError(error)) {
          this.steeringSupported = false;
          return { outcome: 'unsupported', reason: error instanceof Error ? error.message : String(error) };
        }
        if (this.turn !== turn) return { outcome: 'idle', reason: 'turn_finished_during_steer' };
        throw error;
      }
    }

    const { activeClient, client, supported } = await this.inspectSteeringClient();
    const target = activeClient ?? client;
    if (!target) return { outcome: 'idle', reason: 'no_live_client' };
    if (supported === false) {
      return { outcome: 'unsupported', reason: 'Agent did not advertise ACP _session/steering support' };
    }
    const activeSessionId: string | undefined = target.activePrompt?.sessionId;
    if (!activeSessionId || (typeof target.hasActivePrompt === 'function' && !target.hasActivePrompt(activeSessionId))) {
      return { outcome: 'idle', reason: 'no_active_prompt' };
    }
    if (this.turn !== turn) return { outcome: 'idle', reason: 'turn_changed' };
    const connection = typeof target.getConnection === 'function' ? target.getConnection() : target.connection;
    if (!connection?.agent?.request) {
      return { outcome: 'unsupported', reason: 'ACP connection does not support extension requests' };
    }
    const normalizedPrompt = typeof target.normalizePromptForAgent === 'function'
      ? target.normalizePromptForAgent(prompt)
      : [{ type: 'text', text: prompt }];
    const sendRequest = () => connection.agent.request(ACP_SESSION_STEERING_METHOD, {
      sessionId: activeSessionId,
      prompt: normalizedPrompt,
      _meta: { steering: { idleBehavior: 'promptRequired' } }
    });
    try {
      const response = await this.withControlTimeout('steer', signal =>
        typeof target.runConnectionRequest === 'function'
          ? Promise.resolve(target.runConnectionRequest(sendRequest, { signal }))
          : Promise.resolve(sendRequest())
      );
      const outcome = response && typeof response === 'object' ? (response as { outcome?: unknown }).outcome : undefined;
      const reason = response && typeof response === 'object' && typeof (response as { reason?: unknown }).reason === 'string'
        ? (response as { reason: string }).reason
        : undefined;
      if (outcome === 'injected') {
        this.steeringSupported = true;
        return { outcome: 'injected' };
      }
      if (outcome === 'unsupported') {
        this.steeringSupported = false;
        return { outcome: 'unsupported', ...(reason ? { reason } : {}) };
      }
      if (outcome === 'promptRequired' || outcome === 'idle') {
        return { outcome: 'idle', reason: reason ?? 'noRunningTurn' };
      }
      return { outcome: 'idle', reason: typeof outcome === 'string' ? outcome : 'unexpected_steering_outcome' };
    } catch (error) {
      if (isAcpMethodUnsupportedError(error)) {
        this.steeringSupported = false;
        return { outcome: 'unsupported', reason: error instanceof Error ? error.message : String(error) };
      }
      if (this.turn !== turn) return { outcome: 'idle', reason: 'turn_finished_during_steer' };
      throw error;
    }
  }
  async steer(prompt: string): Promise<boolean> {
    const result = await this.steerMidTurn(prompt);
    return result.outcome === 'injected';
  }
  /**
   * 上报 Agent 给这个会话起的名字。
   *
   * 为什么要从 acpx 的会话记录里读，而不是等事件：acpx 会把 ACP 的
   * `session_info_update.title` 落进记录（`applySessionInfoUpdate`），但**不把它放进
   * 运行时事件**——`sessionInfoStatusText` 只取 `payload.summary || payload.message`，
   * 事件里只剩一句 "session updated"。所以只能自己读记录。
   *
   * 读的是 `AcpSessionStore`（`createRuntimeStore` 的正经出口），不是扒 JSON 文件；
   * `sessionKey` 在 agent-runtime 里就是 AgentDock 的 sessionId，一一对应。
   *
   * 时机上有个硬约束：acpx 是在**整轮跑完**才 `saveRecord`（save 调用在 `options.run()`
   * 之后），所以只能在轮次结束后读；收到 `session_info_update` 事件的那一刻读会读到旧值。
   * 调用点因此只有 `start()` 之后和 `sendTurn()` 收尾处两处，都不做轮询。
   *
   * 读失败一律当作「Agent 没给名字」：标题是锦上添花，不能因为它把一轮跑挂。
   */
  private async reportAgentTitle() {
    let raw: unknown;
    let threadId: string | undefined;
    try { const record = await this.sessionStore.load(this.sessionKey); raw = record?.title; threadId = record?.acpSessionId; }
    catch { return; }
    // Codex 的名字不走 ACP，而是写在它自己的 session_index.jsonl 里；有就优先用（它是 Codex 生成的真标题）。
    const codexName = /codex/i.test([this.agent.id, this.agent.command, ...this.agent.args].join(' ')) ? await readCodexThreadName(threadId) : undefined;
    // 在适配层出口即剥离/拦截被协议或飞书信封污染的标题（#146 / #65 comment），防止脏标题进入上层事件流。
    const cleanedCodex = sanitizeAgentTitle(codexName);
    const cleanedRaw = typeof raw === 'string' ? sanitizeAgentTitle(raw) : '';
    const title = (cleanedCodex || cleanedRaw) || undefined;
    // 不能每轮都推一条：Agent 每轮都可能重发同一个名字，去重后上层才不必反复落库。
    if (!title || title === this.reportedTitle) return;
    this.reportedTitle = title;
    this.options.onEvent({ type: 'session_title', data: { title } });
  }
  private async reportTurnUsage(
    prevKeys: Set<string>,
    prevCostUsd: number,
    fallbackRequestId: string,
    timing: { durationMs: number; generationMs?: number; ttftMs?: number }
  ) {
    let record: any;
    try { record = await this.sessionStore.load(this.sessionKey); }
    catch { return; }
    const reqMap = record?.request_token_usage as Record<string, Record<string, unknown>> | undefined;
    if (!reqMap || typeof reqMap !== 'object') return;
    const newKeys = Object.keys(reqMap).filter(key => !prevKeys.has(key));
    if (!newKeys.length) return;

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let thoughtTokens = 0;
    let totalTokens = 0;
    for (const key of newKeys) {
      const entry = reqMap[key];
      if (!entry || typeof entry !== 'object') continue;
      const normalized = normalizeAcpxUsageEntry(entry);
      inputTokens += normalized.inputTokens;
      outputTokens += normalized.outputTokens;
      cacheReadTokens += normalized.cacheReadTokens;
      cacheWriteTokens += normalized.cacheWriteTokens;
      thoughtTokens += normalized.thoughtTokens;
      totalTokens += normalized.totalTokens;
    }
    if (totalTokens <= 0 && inputTokens <= 0 && outputTokens <= 0) return;
    if (totalTokens <= 0) totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

    const afterCost = typeof record?.cumulative_cost?.amount === 'number' && Number.isFinite(record.cumulative_cost.amount)
      ? record.cumulative_cost.amount
      : undefined;
    const costUsd = afterCost !== undefined && afterCost > prevCostUsd
      ? Math.round((afterCost - prevCostUsd) * 1_000_000) / 1_000_000
      : undefined;

    this.options.onEvent({
      type: 'turn_usage',
      data: {
        requestId: newKeys[newKeys.length - 1] ?? fallbackRequestId,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        thoughtTokens,
        totalTokens,
        ...(costUsd !== undefined ? { costUsd } : {}),
        durationMs: timing.durationMs,
        ...(timing.generationMs !== undefined ? { generationMs: timing.generationMs } : {}),
        ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {})
      }
    });
  }
  private async sendTurn(prompt: string) {
    if (!this.handle) await this.start();
    await this.applyPermissionMode();
    const requestId = `req-${crypto.randomUUID()}`;
    const beforeRecord = await this.sessionStore.load(this.sessionKey).catch(() => undefined) as any;
    const prevUsageKeys = new Set<string>(Object.keys(beforeRecord?.request_token_usage ?? {}));
    const prevCostUsd = typeof beforeRecord?.cumulative_cost?.amount === 'number' && Number.isFinite(beforeRecord.cumulative_cost.amount)
      ? beforeRecord.cumulative_cost.amount
      : 0;
    const timing = new TurnTimingTracker(Date.now());
    this.activeTiming = timing;
    // ACPX 的 timeoutMs 是整轮墙钟超时，流式事件和工具调用都不会续期。
    // 禁用它，在 AgentDock 边界按每个 ACP 事件重置“无活动”计时，避免正常长任务被固定时长误杀。
    // 按当前阶段切换两档超时：等待模型响应（可按 reasoningEffort 放宽） vs 工具执行中（更长超时）。
    const timeouts = resolveTurnTimeouts(this.agent.timeout, {
      reasoningEffort: this.agent.reasoningEffort,
      modelTimeoutSeconds: this.agent.modelTimeout,
      toolTimeoutSeconds: this.agent.toolTimeout,
      env: { ...process.env, ...this.agent.env }
    });
    const inactivity = new TurnInactivityTracker();
    const turn = this.runtime.startTurn({ handle: this.handle!, text: prompt, mode: 'prompt', requestId, timeoutMs: 0 });
    this.turn = turn;
    try {
      const iterator = turn.events[Symbol.asyncIterator]();
      while (true) {
        let timer: NodeJS.Timeout | undefined;
        const effectiveTimeout = Math.min(inactivity.resolveTimeoutMs(timeouts), MAX_SAFE_TIMER_MS);
        const idle = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(inactivity.createTimeoutError(timeouts)), effectiveTimeout);
        });
        let next: IteratorResult<AcpRuntimeEvent>;
        try { next = await Promise.race([iterator.next(), idle]); }
        catch (error) {
          if (error instanceof AgentIdleTimeoutError) {
            await turn.cancel({ reason: error.message }).catch(() => undefined);
            // The event iterator won the race, so this caller no longer awaits the
            // result promise. Observe it explicitly to avoid a late rejection.
            void turn.result.catch(() => undefined);
          }
          throw error;
        } finally { if (timer) clearTimeout(timer); }
        if (next.done) break;
        const normalized = normalizeAcpxEvent(next.value);
        if (normalized) {
          timing.onEvent(normalized, Date.now());
          inactivity.onEvent(normalized);
          this.options.onEvent(normalized);
        }
      }
      const streamEndedAt = Date.now();
      const result = await turn.result;
      if (result.status === 'failed') throw new Error(result.error.message);
      const finishedAt = Date.now();
      // 先报标题与本轮真实消耗，再报 completed：确保轮次收尾前库里已有最新元数据与统计。
      await this.reportAgentTitle();
      await this.reportTurnUsage(prevUsageKeys, prevCostUsd, requestId, timing.finish(streamEndedAt, finishedAt));
      this.options.onEvent({ type: 'completed', data: { stopReason: result.stopReason ?? result.status } });
    } finally {
      if (this.turn === turn) this.turn = undefined;
      if (this.activeTiming === timing) this.activeTiming = undefined;
    }
  }
  async send(prompt: string) {
    let recoveredModel = false;
    let recoveredMissingSession = false;
    while (true) {
      try {
        await this.sendTurn(prompt);
        return;
      } catch (error) {
        if (!recoveredModel && this.canRecoverUnadvertisedModel(error, 'send')) {
          recoveredModel = true;
          await this.stop().catch(() => undefined);
          await this.recoverUnadvertisedModel(error);
          continue;
        }
        if (this.options.recoverMissingSessionOnSend !== false && !recoveredMissingSession && this.isSessionLoadIncompatibleError(error)) {
          recoveredMissingSession = true;
          this.sessionRebuiltOnLastStart = true;
          this.resumeSessionDisabled = true;
          await this.stop({ discardSession: true }).catch(() => undefined);
          await this.resetPersistentState();
          await this.ensureSessionWithModelRecovery();
          await this.applyPermissionMode();
          await this.applyReasoningEffort();
          await this.applyFastMode();
          continue;
        }
        throw error;
      }
    }
  }
  updateTimeouts(timeouts: { timeout: number; modelTimeout?: number; toolTimeout?: number }): void {
    this.agent.timeout = timeouts.timeout;
    if (timeouts.modelTimeout !== undefined) this.agent.modelTimeout = timeouts.modelTimeout;
    else delete this.agent.modelTimeout;
    if (timeouts.toolTimeout !== undefined) this.agent.toolTimeout = timeouts.toolTimeout;
    else delete this.agent.toolTimeout;
  }
  async interrupt() { if (this.turn) await this.turn.cancel({ reason: 'AgentDock interrupt' }); else if (this.handle) await this.runtime.cancel({ handle: this.handle, reason: 'AgentDock interrupt' }); }
  async resume() { await this.start(); }
  async stop(options: { discardSession?: boolean } = {}) {
    for (const resolve of this.pendingPermissions.values()) resolve({ outcome: 'reject_once' });
    this.pendingPermissions.clear();
    const turn = this.turn;
    if (turn) {
      try { await turn.cancel({ reason: 'AgentDock stop' }); }
      finally { if (this.turn === turn) this.turn = undefined; }
    }
    // handle 必须无条件清空：ACP session 记录文件可能已被 acpx 的 prune 回收，
    // 此时 close 会抛 "ACP session not found"。会话本就已经关闭，重复 stop 应当是幂等的，
    // 若把 handle 留在原地，下一次 stop 会再抛一次同样的错。
    const handle = this.handle;
    this.handle = undefined;
    this.cachedConfigOptions = undefined;
    this.steeringSupported = undefined;
    try {
      if (handle) await this.runtime.close({ handle, reason: 'AgentDock stop' });
    } finally {
      if (options.discardSession) await this.resetPersistentState().catch(() => undefined);
    }
  }
  async resolvePermission(id: string, approved: boolean) { const resolve = this.pendingPermissions.get(id); if (!resolve) return false; this.pendingPermissions.delete(id); this.activeTiming?.onPermissionResolved(id, Date.now()); resolve({ outcome: approved ? 'allow_once' : 'reject_once' }); return true; }
  private async applyExtractedEffortOnLiveHandle(extractedEffort: string | undefined): Promise<string | undefined> {
    if (!extractedEffort || !this.handle || !this.runtime.setConfigOption) return undefined;
    const options = this.cachedConfigOptions?.length ? this.cachedConfigOptions : await this.loadConfigOptions(true).catch(() => []);
    const reasoning = findReasoningConfigOption(options);
    if (!reasoning || typeof reasoning.id !== 'string') return undefined;
    const advertisedEfforts = collectConfigOptionValues(reasoning);
    const matched = advertisedEfforts.length > 0 ? matchAdvertisedValue(extractedEffort, advertisedEfforts) : extractedEffort;
    if (!matched) return undefined;
    if (reasoning.currentValue !== matched) {
      const handle = this.handle;
      const response = await this.withControlTimeout('setConfigOption', signal =>
        Promise.resolve(this.runtime.setConfigOption!({ handle, key: reasoning.id, value: matched, signal }))
      );
      if (response && Array.isArray((response as { configOptions?: unknown }).configOptions)) {
        this.cachedConfigOptions = (response as { configOptions: Array<Record<string, any>> }).configOptions;
      }
    }
    this.agent.reasoningEffort = matched;
    return matched;
  }

  private async applyModelOnLiveHandle(
    model: string,
    preferredOptionId?: string
  ): Promise<{ applied: true; model: string; reasoningEffort?: string; configOptions?: Array<Record<string, any>> }> {
    const handle = this.handle!;
    let modelOptionId = preferredOptionId;
    let knownOptions: Array<Record<string, any>> = this.cachedConfigOptions ?? [];
    if (!modelOptionId) {
      let options = await this.loadConfigOptions(false);
      let modelOption = findModelConfigOption(options);
      if (!modelOption || typeof modelOption.id !== 'string') {
        options = await this.loadConfigOptions(true);
        modelOption = findModelConfigOption(options);
      }
      knownOptions = options;
      if (modelOption && typeof modelOption.id === 'string') {
        modelOptionId = modelOption.id;
      }
    }

    const preResolved = resolveModelSelectionFromConfigOptions(model, knownOptions);
    let targetModel = preResolved?.model ?? model;
    let extractedEffort = preResolved?.reasoningEffort;

    if (modelOptionId) {
      const sendOption = async (value: string) => {
        const response = this.runtime.setConfigOption
          ? await this.withControlTimeout('setConfigOption', signal =>
              Promise.resolve(this.runtime.setConfigOption!({ handle, key: modelOptionId!, value, signal }))
            )
          : undefined;
        return response && Array.isArray((response as { configOptions?: unknown }).configOptions)
          ? (response as { configOptions: Array<Record<string, any>> }).configOptions
          : undefined;
      };

      let configOptions: Array<Record<string, any>> | undefined;
      try {
        configOptions = await sendOption(targetModel);
      } catch (error) {
        if (this.isUnadvertisedModelError(error)) {
          const fallback = parseUnadvertisedModelFallback(error, targetModel);
          if (fallback.fallbackModel && fallback.fallbackModel !== targetModel) {
            targetModel = fallback.fallbackModel;
            extractedEffort = fallback.extractedReasoningEffort ?? extractedEffort;
            configOptions = await sendOption(targetModel);
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
      this.cachedConfigOptions = configOptions;

      let effectiveModel = targetModel;
      const returnedModelOpt = findModelConfigOption(configOptions);
      if (returnedModelOpt && typeof returnedModelOpt.currentValue === 'string' && returnedModelOpt.currentValue.trim()) {
        const returnedCurrent = returnedModelOpt.currentValue.trim();
        const advertisedAfter = collectConfigOptionValues(returnedModelOpt);
        if (returnedCurrent !== effectiveModel && advertisedAfter.length > 0 && !advertisedAfter.includes(effectiveModel) && advertisedAfter.includes(returnedCurrent)) {
          effectiveModel = returnedCurrent;
        }
      }

      const appliedEffort = await this.applyExtractedEffortOnLiveHandle(extractedEffort).catch(() => undefined);
      if (!appliedEffort && this.agent.reasoningEffort) {
        const returnedReasoningOpt = findReasoningConfigOption(this.cachedConfigOptions);
        const supportedEfforts = collectConfigOptionValues(returnedReasoningOpt);
        if (supportedEfforts.length > 0 && !supportedEfforts.includes(this.agent.reasoningEffort)) {
          const clamped = typeof returnedReasoningOpt?.currentValue === 'string' && returnedReasoningOpt.currentValue.trim()
            ? returnedReasoningOpt.currentValue.trim()
            : undefined;
          this.agent.reasoningEffort = clamped;
        }
      }

      return {
        applied: true,
        model: effectiveModel,
        ...(appliedEffort ? { reasoningEffort: appliedEffort } : {}),
        configOptions: this.cachedConfigOptions
      };
    }

    if (typeof this.runtime.setModel === 'function') {
      const status = this.runtime.getStatus
        ? await this.withControlTimeout('getStatus', signal => Promise.resolve(this.runtime.getStatus!({ handle, signal }))).catch(() => undefined)
        : undefined;
      const legacyAvailable = status?.models?.availableModelIds ?? [];
      if (legacyAvailable.length || status?.models?.currentModelId) {
        const legacyResolved = resolveModelAgainstAvailable(model, legacyAvailable);
        targetModel = legacyResolved?.model ?? model;
        await this.withControlTimeout('setModel', signal =>
          Promise.resolve(this.runtime.setModel!({ handle, model: targetModel, signal }))
        );
        this.cachedConfigOptions = undefined;
        return { applied: true, model: targetModel };
      }
    }

    throw new Error(`Agent ${this.agent.id} does not support runtime model switching`);
  }

  private async tryRefreshCatalogAfterRejectedModel(previousModel: string | undefined, availableModels: string[]): Promise<void> {
    const safeModel = previousModel && (availableModels.length === 0 || availableModels.includes(previousModel))
      ? previousModel
      : undefined;
    const attemptRefresh = async (candidateModel: string | undefined) => {
      this.agent.model = candidateModel;
      await this.stop({ discardSession: true }).catch(() => undefined);
      await this.resetPersistentState();
      this.handle = await this.runtime.ensureSession(this.sessionInput());
      await this.applyPermissionMode().catch(() => undefined);
      await this.loadConfigOptions(true).catch(() => undefined);
      this.startedConfigFingerprint = await computeAgentRuntimeFingerprint(this.agent).catch(() => undefined);
    };
    try {
      await attemptRefresh(safeModel);
    } catch (error) {
      if (safeModel && this.isUnadvertisedModelError(error)) {
        try {
          await attemptRefresh(undefined);
          return;
        } catch {
          // fall through to restore previousModel
        }
      }
      this.agent.model = previousModel;
    }
  }

  async setModel(model: string): Promise<void> {
    this.lastModelSwitchOutcome = undefined;
    const previousModel = this.agent.model;
    const previousReasoningEffort = this.agent.reasoningEffort;
    const configChanged = this.handle ? await this.hasConfigChanged() : false;
    let knownModelOptionId: string | undefined;

    // 阶段 1：外部网关/配置未变化时优先原地热切换（毫秒级，零中断）。
    if (!configChanged) {
      if (!this.handle) await this.start();
      const cached = findModelConfigOption(this.cachedConfigOptions);
      if (cached && typeof cached.id === 'string') knownModelOptionId = cached.id;
      try {
        const applied = await this.applyModelOnLiveHandle(model);
        this.agent.model = applied.model;
        this.lastModelSwitchOutcome = 'switched';
        return;
      } catch (stage1Error) {
        if (stage1Error instanceof AcpControlTimeoutError) throw stage1Error;
        if (!this.isRecoverableSetModelError(stage1Error)) throw stage1Error;
        if (typeof this.runtime.close !== 'function' || typeof this.runtime.ensureSession !== 'function') {
          throw stage1Error;
        }
      }
    }

    // 阶段 2：回收陈旧 ACP 进程但保留底层原生会话（适用于切换 Magpie 网关、更新插件/服务端推送新模型、Claude queryClosed 等）。
    if (typeof this.runtime.close === 'function' && typeof this.runtime.ensureSession === 'function') {
      try {
        await this.stop().catch(() => undefined);
        this.agent.model = model;
        await this.syncDesiredOptionsBeforeEnsure();
        // 清理从旧落盘记录读回的陈旧目录缓存，确保新进程重启后的真实 configOptions 成为真源。
        this.cachedConfigOptions = undefined;
        this.handle = await this.runtime.ensureSession(this.sessionInput());
        const applied = await this.applyModelOnLiveHandle(model, knownModelOptionId);
        this.agent.model = applied.model;
        await this.applyPermissionMode();
        await this.applyReasoningEffort();
        await this.applyFastMode();
        if (!this.getConfigOptions()?.length) {
          await this.loadConfigOptions(true).catch(() => undefined);
        }
        this.startedConfigFingerprint = await computeAgentRuntimeFingerprint(this.agent).catch(() => undefined);
        this.lastModelSwitchOutcome = 'recycled';
        return;
      } catch (stage2Error) {
        if (stage2Error instanceof AcpControlTimeoutError) {
          this.agent.model = previousModel;
          this.agent.reasoningEffort = previousReasoningEffort;
          throw stage2Error;
        }
        // 继续降级到阶段 3：底层原生会话本身可能与新网关/新模型不兼容，重建干净底层会话。
      }

      // 阶段 3：干净重建底层 provider session（AgentDock 会话 ID 与界面历史完整保留，由 runtime 自动衔接上下文）。
      try {
        await this.stop({ discardSession: true }).catch(() => undefined);
        await this.resetPersistentState();
        this.resumeSessionDisabled = true;
        this.agent.model = model;
        let targetModelForStage3 = model;
        let extractedEffortForStage3: string | undefined;
        try {
          this.handle = await this.runtime.ensureSession(this.sessionInput());
        } catch (ensureErr) {
          if (this.isUnadvertisedModelError(ensureErr)) {
            const fallback = parseUnadvertisedModelFallback(ensureErr, model);
            if (fallback.fallbackModel && fallback.fallbackModel !== model) {
              targetModelForStage3 = fallback.fallbackModel;
              extractedEffortForStage3 = fallback.extractedReasoningEffort;
              this.agent.model = targetModelForStage3;
              if (extractedEffortForStage3) this.agent.reasoningEffort = extractedEffortForStage3;
              await this.resetPersistentState();
              this.handle = await this.runtime.ensureSession(this.sessionInput());
            } else {
              throw ensureErr;
            }
          } else {
            throw ensureErr;
          }
        }
        const freshOptions = await this.loadConfigOptions(true).catch(() => []);
        const freshModelOption = findModelConfigOption(freshOptions);
        if (freshModelOption && freshModelOption.currentValue !== targetModelForStage3) {
          const applied = await this.applyModelOnLiveHandle(targetModelForStage3, typeof freshModelOption.id === 'string' ? freshModelOption.id : knownModelOptionId);
          this.agent.model = applied.model;
        } else {
          this.agent.model = targetModelForStage3;
        }
        await this.applyPermissionMode();
        await this.applyReasoningEffort();
        await this.applyFastMode();
        if (!this.getConfigOptions()?.length) {
          await this.loadConfigOptions(true).catch(() => undefined);
        }
        this.startedConfigFingerprint = await computeAgentRuntimeFingerprint(this.agent).catch(() => undefined);
        this.lastModelSwitchOutcome = 'rebuilt';
        return;
      } catch (stage3Error) {
        if (stage3Error instanceof AcpControlTimeoutError) {
          this.agent.model = previousModel;
          this.agent.reasoningEffort = previousReasoningEffort;
          throw stage3Error;
        }
        const stage3Msg = stage3Error instanceof Error ? stage3Error.message : String(stage3Error);
        if (this.isUnadvertisedModelError(stage3Error) || /invalid value for config option ['"]?model/i.test(stage3Msg)) {
          let { availableModels } = parseUnadvertisedModelFallback(stage3Error, model);
          await this.tryRefreshCatalogAfterRejectedModel(previousModel, availableModels);
          this.agent.reasoningEffort = previousReasoningEffort;
          if (availableModels.length === 0 && this.cachedConfigOptions?.length) {
            const opt = findModelConfigOption(this.cachedConfigOptions);
            availableModels = collectConfigOptionValues(opt);
          }
          const modelLabel = formatModelDisplayId(model);
          const summary = availableModels.length > 0
            ? `模型「${modelLabel}」不在当前网关/Agent 的最新可用列表内（共刷新 ${availableModels.length} 个可用模型），请重新选择。`
            : `模型「${modelLabel}」不被当前网关/Agent 支持，请刷新模型列表后重新选择。`;
          throw new AcpModelSwitchError(summary, {
            code: 'MODEL_UNAVAILABLE_ON_GATEWAY',
            availableModels,
            configOptions: this.cachedConfigOptions,
            cause: stage3Error
          });
        }
        this.agent.model = previousModel;
        this.agent.reasoningEffort = previousReasoningEffort;
        await this.stop().catch(() => undefined);
        throw stage3Error;
      }
    }

    throw new Error(`Agent ${this.agent.id} does not support runtime model switching`);
  }
  async setReasoningEffort(reasoningEffort: string) {
    if (!this.handle) await this.start();
    let options = await this.loadConfigOptions(false);
    let reasoning = options.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'effort');
    let allowed = reasoning && Array.isArray(reasoning.options) ? reasoning.options.some((option: any) => option?.value === reasoningEffort) : true;
    if (!reasoning || typeof reasoning.id !== 'string' || !allowed) {
      // 缓存可能来自切换前的模型，强刷一次确认真实支持的思考深度。
      options = await this.loadConfigOptions(true);
      reasoning = options.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'effort');
      allowed = reasoning && Array.isArray(reasoning.options) ? reasoning.options.some((option: any) => option?.value === reasoningEffort) : true;
    }
    if (!reasoning || typeof reasoning.id !== 'string') throw new Error(`Agent ${this.agent.id} does not support runtime reasoning effort switching`);
    if (!allowed) throw new Error(`Reasoning effort ${reasoningEffort} is not supported by model ${this.agent.model ?? '(default)'}`);
    const handle = this.handle!;
    const response = this.runtime.setConfigOption
      ? await this.withControlTimeout('setConfigOption', signal =>
          Promise.resolve(this.runtime.setConfigOption!({ handle, key: reasoning.id, value: reasoningEffort, signal }))
        )
      : undefined;
    if (response && Array.isArray((response as { configOptions?: unknown }).configOptions)) {
      this.cachedConfigOptions = (response as { configOptions: Array<Record<string, any>> }).configOptions;
    }
    this.agent.reasoningEffort = reasoningEffort;
  }
  async setFastMode(enabled: boolean) {
    if (!this.handle) await this.start();
    let options = await this.loadConfigOptions(false);
    let fastOption = findFastModeConfigOption(options);
    if (!fastOption || typeof fastOption.id !== 'string') {
      options = await this.loadConfigOptions(true);
      fastOption = findFastModeConfigOption(options);
    }
    if (!fastOption || typeof fastOption.id !== 'string') {
      const reason = isCodexAgent(this.agent)
        ? `当前 Codex 会话（模型：${this.agent.model ?? '默认'}）未开放 fast-mode 配置项，可能是当前模型、账号套餐或上游代理未支持 fast speed tier。`
        : `当前 Agent（${this.agent.id}）不支持 Codex fast 模式。`;
      throw new Error(reason);
    }
    const targetValue = resolveFastModeTargetValue(fastOption, enabled);
    const handle = this.handle!;
    const response = this.runtime.setConfigOption
      ? await this.withControlTimeout('setConfigOption', signal =>
          Promise.resolve(this.runtime.setConfigOption!({ handle, key: fastOption.id, value: targetValue, signal }))
        )
      : undefined;
    if (response && Array.isArray((response as { configOptions?: unknown }).configOptions)) {
      this.cachedConfigOptions = (response as { configOptions: Array<Record<string, any>> }).configOptions;
    } else {
      this.cachedConfigOptions = undefined;
    }
    this.agent.fastMode = enabled;
  }
  async getFastModeStatus(): Promise<{ supported: boolean; enabled: boolean; reason?: string }> {
    if (!this.handle) await this.start();
    let options = await this.loadConfigOptions(false);
    let fastOption = findFastModeConfigOption(options);
    if (!fastOption) {
      options = await this.loadConfigOptions(true);
      fastOption = findFastModeConfigOption(options);
    }
    if (!fastOption || typeof fastOption.id !== 'string') {
      const reason = isCodexAgent(this.agent)
        ? `当前 Codex 会话（模型：${this.agent.model ?? '默认'}）未开放 fast-mode 配置项，可能是当前模型、账号套餐或上游代理未支持 fast speed tier。`
        : `当前 Agent（${this.agent.id}）不支持 Codex fast 模式。`;
      return { supported: false, enabled: false, reason };
    }
    const current = parseFastModeOptionValue(fastOption);
    return {
      supported: true,
      enabled: current ?? Boolean(this.agent.fastMode)
    };
  }
  setRiskPolicy(policy?: ToolRiskPolicy) { this.riskPolicy = policy; }
  setPermissionMode(mode: PermissionMode) { this.permissionMode = mode; }
  killActive() { void this.interrupt(); }
}
