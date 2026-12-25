import { z } from 'zod';
import safeRegex from 'safe-regex2';

export * from './turn-outcome.js';
export * from './chat-name.js';
export * from './session-title.js';
export * from './lark-reaction-emoji.js';
export * from './lark-allowlist.js';
export * from './fractional-index.js';
export * from './boards.js';
export * from './ask-user-question.js';
export * from './output-plugins/index.js';
export * from './themes.js';
export * from './task-recovery.js';
export * from './auto-update.js';
export * from './copilot-hub.js';
export * from './rich-markdown.js';
export * from './i18n/index.js';
export * from './execution-engine.js';
export * from './routing-policy.js';
export * from './cwd-routing.js';
export * from './agent-env.js';
export * from './agent-extra-models.js';
export * from './agent-model-value.js';
export * from './agent-timeouts.js';
export * from './cache-hit-rate.js';
export * from './nodes.js';
export * from './system-openers.js';
export * from './project-summary.js';
export * from './startup-flags.js';
export * from './env-registry.js';
import type { BoardRepository } from './boards.js';
import type { ProjectMetaPatch, ProjectSummaryRecord } from './project-summary.js';
import type { TaskRecoveryRepository } from './task-recovery.js';
import { agentEnvRecordSchema } from './agent-env.js';
import { agentExtraModelsSchema, agentModelSchema } from './agent-extra-models.js';
import { agentModelTimeoutSchema, agentToolTimeoutSchema } from './agent-timeouts.js';
import { executionEngines, type EngineCapabilities, type ExecutionEngineId, type SessionEngineMeta } from './execution-engine.js';
import { tShared, type Locale } from './i18n/index.js';

export const highRiskPatternMaxLength = 4_096;
export type RegexPatternValidation = { valid: true } | { valid: false; error: string };

/**
 * AgentDock 运行时注入给受管 Agent 的环境变量键名（统一 snake_case，兼容 acpx 持久化策略）。
 * 修改键名需同步迁移持久化会话与沙箱剥离逻辑。
 */
export const AGENTDOCK_RUNTIME_ENV_KEYS = {
  sessionId: 'agentdock_session_id',
  database: 'agentdock_database',
  groupToolsUrl: 'agentdock_group_tools_url',
  groupToolsToken: 'agentdock_group_tools_token',
  codexModel: 'agentdock_codex_model'
} as const;
export type AgentDockRuntimeEnvKey = (typeof AGENTDOCK_RUNTIME_ENV_KEYS)[keyof typeof AGENTDOCK_RUNTIME_ENV_KEYS];
export const AGENTDOCK_GROUP_TOOLS_ENV_KEYS = [
  AGENTDOCK_RUNTIME_ENV_KEYS.groupToolsUrl,
  AGENTDOCK_RUNTIME_ENV_KEYS.groupToolsToken
] as const;

export function validateHighRiskPattern(pattern: string, locale: Locale = 'zh-CN'): RegexPatternValidation {
  if (!pattern.trim()) return { valid: false, error: tShared(locale, 'regex.highRisk.empty') };
  if (pattern.length > highRiskPatternMaxLength) {
    return { valid: false, error: tShared(locale, 'regex.highRisk.tooLong', { max: highRiskPatternMaxLength }) };
  }
  try { new RegExp(pattern, 'i'); }
  catch (error) {
    return { valid: false, error: tShared(locale, 'regex.highRisk.syntaxError', { message: error instanceof Error ? error.message : String(error) }) };
  }
  if (!safeRegex(pattern)) return { valid: false, error: tShared(locale, 'regex.highRisk.catastrophic') };
  return { valid: true };
}

export const protocols = ['auto', 'acp', 'jsonl', 'pipe', 'pty'] as const;
export type Protocol = (typeof protocols)[number];
export const permissionModes = ['ask', 'approve-reads', 'deny-all', 'full-trust'] as const;
export type PermissionMode = (typeof permissionModes)[number];
export const sessionStates = ['created', 'starting', 'idle', 'thinking', 'running_tool', 'waiting_for_permission', 'interrupting', 'interrupted', 'completed', 'failed', 'stopped'] as const;
export type SessionState = (typeof sessionStates)[number];
/**
 * `state=interrupted` 的原因。只有显式打断（用户点取消 / `session send --mode interrupt` /
 * Agent 自己报告 cancelled）才记为主动打断；daemon 重启遗留的未完成轮次也复用
 * `interrupted` 状态，但原因是 `daemon_restart`，对用户来说仍是一次失败。
 */
export const sessionInterruptIntents = ['user', 'agent_cancelled', 'daemon_restart'] as const;
export type SessionInterruptIntent = (typeof sessionInterruptIntents)[number];
export const eventTypes = ['text', 'thinking', 'tool_call', 'tool_result', 'permission_request', 'status', 'error', 'completed', 'task', 'raw_terminal'] as const;
export type EventType = (typeof eventTypes)[number];

/**
 * 轮次级领域事件：给通知中心等高层订阅者使用，避免从底层 status 状态机逆向猜测。
 * - `completed`: 本轮正常产生最终输出结束
 * - `failed`: 本轮失败、重连失败、超限截断或驱动异常退出
 * - `waiting_approval`: Agent 发出待确认的权限请求
 * - `interrupted`: 轮次被打断（通过 `interruptIntent` 明确区分 `user` / `agent_cancelled` / `daemon_restart`）
 */
export const turnEventKinds = ['completed', 'failed', 'waiting_approval', 'interrupted'] as const;
export type TurnEventKind = (typeof turnEventKinds)[number];

export interface RuntimeTurnEvent {
  id: string;
  kind: TurnEventKind;
  sessionId: string;
  taskId?: string;
  agentId: string;
  sessionTitle?: string;
  sessionSource?: string;
  sessionSourceId?: string;
  taskOrigin?: string;
  interruptIntent?: SessionInterruptIntent;
  durationMs?: number;
  summary?: string;
  error?: string;
  timestamp: string;
}

/** 轮次正式开始执行时发出的轻量领域事件，供飞书绑定群全轮次实时同步等旁路订阅者挂载流式监听。 */
export interface RuntimeTurnStartedEvent {
  sessionId: string;
  taskId: string;
  prompt: string;
  agentId: string;
  sessionSource?: string;
  sessionSourceId?: string;
  taskOrigin?: string;
  timestamp: string;
}

export const agentConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  protocol: z.enum(protocols).default('auto'),
  /** 可选 Agent 级执行引擎覆写（缺省时继承全局默认引擎）。 */
  engine: z.enum(executionEngines).optional(),
  model: agentModelSchema.optional(),
  extraModels: agentExtraModelsSchema.optional(),
  reasoningEffort: z.string().optional(),
  fastMode: z.boolean().optional(),
  version: z.string().optional(),
  cwd: z.string().optional(),
  env: agentEnvRecordSchema.default({}),
  /** 内置 Agent 扫描/发现阶段自带的默认环境变量（只读基准层，重启与 rescan 时刷新）。 */
  defaultEnv: agentEnvRecordSchema.optional(),
  /** 用户在设置页或 API 显式配置的额外环境变量（覆写层，重启与 rescan 时保留）。 */
  userEnv: agentEnvRecordSchema.optional(),
  systemPrompt: z.string().optional(),
  permissionMode: z.enum(permissionModes).default('full-trust'),
  timeout: z.number().positive().default(600),
  /** 可选：等待模型响应无输出超时（秒），未设置时继承 timeout 并按 reasoningEffort 适度放宽。 */
  modelTimeout: agentModelTimeoutSchema.optional(),
  /** 可选：工具执行中无活动超时（秒），未设置时默认 1800s（与 timeout 取较大值）。 */
  toolTimeout: agentToolTimeoutSchema.optional(),
  capabilities: z.object({ pause: z.boolean().default(false), resume: z.boolean().default(true) }).default({ pause: false, resume: true }),
  builtin: z.boolean().default(false),
  // 可选以保持既有 AgentConfig 字面量与行 JSON 兼容；读取方一律按 undefined === false 处理。
  disabled: z.boolean().optional(),
  /** 空闲驱动回收阈值（毫秒）；未设置时回落到 runtime 全局默认值，0 表示不按空闲回收。 */
  idleTimeoutMs: z.number().nonnegative().optional(),
  /** 认证失效错误匹配正则；命中时驱逐旧驱动并重连重试一次，仍失败则判 failed。 */
  authErrorPattern: z.string().optional()
});
export type AgentConfig = z.infer<typeof agentConfigSchema>;

export interface ToolCallData {
  id: string;
  name: string;
  input?: unknown;
  output?: unknown;
  status: 'pending' | 'running' | 'completed' | 'failed';
  startedAt: string;
  completedAt?: string;
  /**
   * 这条调用由更早的轮次发起，只是在当前轮次里还在推进度（典型是 Agent 起在后台的 dev server）。
   * runtime 落库时打标，终态规则据此把它排除在当前轮次之外，见 shared/turn-outcome.ts。
   */
  carriedOver?: boolean;
}

export interface PermissionRequestData {
  id: string;
  toolCallId?: string;
  title: string;
  options?: Array<{ id: string; label: string; kind?: string }>;
  status: 'pending' | 'approved' | 'rejected';
}

export interface ToolRiskPolicy {
  enabled: boolean;
  authorized: boolean;
  pattern: string;
  actorEmail?: string;
  reason?: string;
}

export interface AgentEvent<T = unknown> {
  id: string;
  sessionId: string;
  sequence: number;
  type: EventType;
  timestamp: string;
  data: T;
  raw?: string;
}

/**
 * 会话展示名的来源档位。
 *
 * - `user`：用户手改过，锁定，Agent 再推也不覆盖；清空输入框即回到自动。
 * - `agent`：Agent 通过 ACP `session_info_update` 推来的标题。
 * - `prompt`：都没有，退回第一条用户 prompt 的摘要。
 *
 * 只有 `user` 和 `agent` 会落库；`prompt` 是 list 时现算的兜底。
 */
export const sessionTitleSources = ['user', 'agent', 'prompt'] as const;
export type SessionTitleSource = (typeof sessionTitleSources)[number];

/**
 * 会话级 SuperAgent 编排模式：
 * - `off`：普通直接执行模式（默认）；
 * - `on`：持续开启 SuperAgent 编排模式，自动动态注入编排指引并允许派发侧边子会话；
 * - `once`：仅对下一条用户消息临时开启 SuperAgent 编排，派发后自动回落为 `off`（已派出的在途任务仍照常回流督办）。
 */
export const sessionOrchestratorModes = ['off', 'on', 'once'] as const;
export type SessionOrchestratorMode = (typeof sessionOrchestratorModes)[number];

/** 默认嵌套派发深度上限（depth=0 根会话可派 depth=1 子工作会话，子工作会话默认禁止套娃再派活）。 */
export const DEFAULT_ORCHESTRATION_MAX_DEPTH = 1;
export const MAX_ORCHESTRATION_MAX_DEPTH = 4;

export function isSessionOrchestratorMode(value: unknown): value is SessionOrchestratorMode {
  return value === 'off' || value === 'on' || value === 'once';
}

export function isSessionOrchestratorActive(
  session: Pick<Session, 'source' | 'orchestratorMode'> | undefined | null
): boolean {
  if (!session) return false;
  return session.source === 'assistant-main'
    || session.orchestratorMode === 'on'
    || session.orchestratorMode === 'once';
}

/** 飞书/渠道机器人 SuperAgent 编排交付格式。 */
export const larkSuperagentDeliveryFormats = ['inherit', 'agent_text', 'card'] as const;
export type LarkSuperagentDeliveryFormat = (typeof larkSuperagentDeliveryFormats)[number];

/** 编排者（SuperAgent）自身 agent_text 回推策略。 */
export const larkSuperagentOrchestratorReplyModes = ['all', 'final_only'] as const;
export type LarkSuperagentOrchestratorReplyMode = (typeof larkSuperagentOrchestratorReplyModes)[number];

/** 中间派生子会话执行过程的可见性策略。 */
export const larkSuperagentSubtaskVisibilities = ['silent', 'milestones', 'verbose'] as const;
export type LarkSuperagentSubtaskVisibility = (typeof larkSuperagentSubtaskVisibilities)[number];

export interface LarkSuperagentConfig {
  /** 机器人新建会话的默认 SuperAgent 模式（off / on / once）。 */
  defaultMode: SessionOrchestratorMode;
  /** 交付样式：inherit（跟随 quietReply）| agent_text（直接发送 agent_text）| card（Schema 2.0 卡片）。 */
  deliveryFormat: LarkSuperagentDeliveryFormat;
  /** 编排者自身输出回推粒度：all（所有轮次 agent_text）| final_only（仅最终结论或需用户拍板）。 */
  orchestratorReplyMode: LarkSuperagentOrchestratorReplyMode;
  /** 派生子会话过程可见性：silent（仅汇总）| milestones（关键节点）| verbose（子会话完整过程，默认话题折叠）。 */
  subtaskVisibility: LarkSuperagentSubtaskVisibility;
  /** 群聊下派生子会话过程（milestones / verbose）是否折叠到触发消息的话题内回复（默认关闭；不改变主会话异步督办结论与交互卡片的原作用域）。 */
  threadCollapse: boolean;
}

export interface LarkSuperagentConfigInput {
  defaultMode?: SessionOrchestratorMode;
  deliveryFormat?: LarkSuperagentDeliveryFormat;
  orchestratorReplyMode?: LarkSuperagentOrchestratorReplyMode;
  subtaskVisibility?: LarkSuperagentSubtaskVisibility;
  threadCollapse?: boolean;
}

export const DEFAULT_LARK_SUPERAGENT_CONFIG: LarkSuperagentConfig = {
  defaultMode: 'off',
  deliveryFormat: 'inherit',
  orchestratorReplyMode: 'all',
  subtaskVisibility: 'silent',
  threadCollapse: false
};

export function normalizeLarkSuperagentConfig(
  input?: LarkSuperagentConfigInput | null,
  fallback: LarkSuperagentConfig = DEFAULT_LARK_SUPERAGENT_CONFIG
): LarkSuperagentConfig {
  const base: LarkSuperagentConfig = {
    defaultMode: isSessionOrchestratorMode(fallback.defaultMode) ? fallback.defaultMode : DEFAULT_LARK_SUPERAGENT_CONFIG.defaultMode,
    deliveryFormat: larkSuperagentDeliveryFormats.includes(fallback.deliveryFormat) ? fallback.deliveryFormat : DEFAULT_LARK_SUPERAGENT_CONFIG.deliveryFormat,
    orchestratorReplyMode: larkSuperagentOrchestratorReplyModes.includes(fallback.orchestratorReplyMode) ? fallback.orchestratorReplyMode : DEFAULT_LARK_SUPERAGENT_CONFIG.orchestratorReplyMode,
    subtaskVisibility: larkSuperagentSubtaskVisibilities.includes(fallback.subtaskVisibility) ? fallback.subtaskVisibility : DEFAULT_LARK_SUPERAGENT_CONFIG.subtaskVisibility,
    threadCollapse: typeof fallback.threadCollapse === 'boolean' ? fallback.threadCollapse : DEFAULT_LARK_SUPERAGENT_CONFIG.threadCollapse
  };
  if (!input || typeof input !== 'object') return base;
  return {
    defaultMode: isSessionOrchestratorMode(input.defaultMode) ? input.defaultMode : base.defaultMode,
    deliveryFormat: input.deliveryFormat && larkSuperagentDeliveryFormats.includes(input.deliveryFormat) ? input.deliveryFormat : base.deliveryFormat,
    orchestratorReplyMode: input.orchestratorReplyMode && larkSuperagentOrchestratorReplyModes.includes(input.orchestratorReplyMode) ? input.orchestratorReplyMode : base.orchestratorReplyMode,
    subtaskVisibility: input.subtaskVisibility && larkSuperagentSubtaskVisibilities.includes(input.subtaskVisibility) ? input.subtaskVisibility : base.subtaskVisibility,
    threadCollapse: typeof input.threadCollapse === 'boolean' ? input.threadCollapse : base.threadCollapse
  };
}

/** 持久化在 assistant_tasks 上的来源渠道回复上下文，支撑异步多轮回推闭环与派生子会话可见性控制。 */
export interface ChannelReplyContext {
  channel: 'lark';
  appId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  /** 触发本波编排的原消息 ID（如飞书 om_*），用于精准 reply / replyInThread。 */
  triggerMessageId?: string;
  /** 原话题 ID（如飞书 omt_*）。 */
  threadId?: string;
  /** 原触发轮次是否在话题内回复（仅原消息在话题内、强制话题模式或显式 group reply-mode=thread 时为 true；群主流顶层消息为 false）。 */
  replyInThread?: boolean;
  /** 本轮是否由 Agent 显式调用 `group reply-mode --mode thread` 覆写为话题回复（托管群用作显式逃生口，区别于入站 thread_id 或历史 threadCollapse 产生的隐式话题标记）。 */
  explicitReplyInThread?: boolean;
  /** 群聊下派生子会话过程（milestones / verbose）是否折叠到触发消息的话题内回复（对应 superagent.threadCollapse）。 */
  subtaskThreadCollapse?: boolean;
  /** 发起人 open_id（用于终态精准 @ 提醒）。 */
  requesterOpenId?: string;
  /** 触发本波编排的原始 runtime taskId，用于串联同一波次的并发子任务。 */
  rootTurnTaskId?: string;
  deliveryFormat?: LarkSuperagentDeliveryFormat;
  orchestratorReplyMode?: LarkSuperagentOrchestratorReplyMode;
  subtaskVisibility?: LarkSuperagentSubtaskVisibility;
}

export interface Session {
  id: string;
  agentId: string;
  state: SessionState;
  /** 仅 `state=interrupted` 时有意义；缺失表示旧数据/来源不明，按意外中断处理。 */
  interruptIntent?: SessionInterruptIntent;
  cwd: string;
  model?: string;
  reasoningEffort?: string;
  /** Codex ACP fast 模式状态（持久化在 sessions 表，休眠唤醒或重连后自动恢复）。 */
  fastMode?: boolean;
  permissionMode?: PermissionMode;
  source?: string;
  sourceId?: string;
  /**
   * SSH config alias this session runs on. Set when importing a remote
   * external session; every agent process for this session is then started as
   * `ssh <host>` instead of a local command.
   */
  sshHost?: string;
  archivedAt?: string;
  protocol?: Exclude<Protocol, 'auto'>;
  /** 会话绑定的执行引擎（创建时锁定落库，默认 'acpx'）。 */
  engine?: ExecutionEngineId;
  /** 非默认执行引擎的运行时元数据（如 Herdr paneId / workspaceId / nativeSessionId / transcriptSource）。 */
  engineMeta?: SessionEngineMeta | null;
  /** 根据 engine + engineMeta 动态派生的能力声明矩阵，用于 Web 与飞书优雅降级。 */
  engineCapabilities?: EngineCapabilities;
  runId: string;
  createdAt: string;
  updatedAt: string;
  /**
   * 最后一次**对话**时间：只在「用户发出这一轮」和「这一轮收尾」时刷新。
   * 与 updatedAt 的区别是它不记录状态切换（工具调用、等授权、归档、打断），
   * 所以按它排序才是「最近聊过的排前面」，而不是「最近动过的排前面」。
   * 旧数据 / 从未对话的会话为空，调用方需回退 updatedAt。
   */
  lastMessageAt?: string | null;
  error?: string;
  systemPrompt?: string;
  /**
   * 列表展示用标题。三级回退：用户手改的 `customTitle` > Agent 推来的 `agentTitle`
   * > 该会话第一条用户 prompt 的摘要。只有最后一档是现算的，前两档持久化在 sessions 表。
   */
  title?: string;
  /** `title` 当前来自哪一档。界面靠它区分「这个名字是你起的」还是「Agent 起的」。 */
  titleSource?: SessionTitleSource;
  /**
   * 用户手改的名字。有值即锁定：Agent 后续再推标题只更新 `agentTitle`，不改显示名。
   * 界面编辑框用它预填——用 `title` 预填的话，用户在 Agent 给的名字上改会以为那是自己写的。
   */
  customTitle?: string | null;
  /** Agent 通过 ACP `session_info_update` 推来的名字。原样留着，供清除自定义名后回退。 */
  agentTitle?: string | null;
  /**
   * 置顶时间。非空即置顶，只在「时间」视图里生效；与项目的置顶互相独立。
   * 归档时自动清空，归档会话不能再被置顶。
   */
  pinnedAt?: string | null;
  /**
   * 会话级 XML 询问卡片开关覆写（历史兼容字段，与 `outputPlugins['builtin:ask-user-question']` 同步）：
   * - `null` / `undefined`：跟随全局默认开关（默认开启）；
   * - `true` / `false`：本会话显式开启或关闭。
   */
  askUserQuestionEnabled?: boolean | null;
  /**
   * 会话级纯 XML 交互插件开关覆写映射：
   * - key 为规范插件 ID（如 `builtin:ask-user-question`）；
   * - `true` / `false` 表示显式覆写；缺失或 `null` 表示跟随全局默认。
   */
  outputPlugins?: Record<string, boolean | null>;
  /** 会话级 SuperAgent 编排模式（off / on / once；缺失或 off 表示普通直执会话，主会话隐式恒定开启）。 */
  orchestratorMode?: SessionOrchestratorMode;
  /** 编排委派树深度（根会话=0，派出的子工作会话=父深度+1；用于防套娃递归）。 */
  orchestrationDepth?: number;
  /** 可选会话级最大嵌套深度覆写（缺省使用全局默认 1）。 */
  orchestratorMaxDepth?: number | null;
}

export interface SessionFastModeStatus {
  supported: boolean;
  enabled: boolean;
  agentId: string;
  model?: string;
  reason?: string;
}

/**
 * 从外部 ACP 会话导入历史时的一轮：一轮用户提问 + 它之后的事件。
 * 只服务于「导入外部会话」，正常运行的任务不经过这个结构。
 */
export interface ImportedTurn {
  prompt: string;
  /** 该轮最终 assistant 文本；没有则为空。 */
  finalText?: string;
  events: Array<{ type: AgentEvent['type']; data: Record<string, unknown> }>;
}

export interface StartSessionInput {
  agentId: string;
  cwd?: string;
  /** 可选指定本会话的执行引擎；缺省按 Agent 覆写 → 全局默认继承。 */
  engine?: ExecutionEngineId;
  /** Only the import path sets this; ordinary session creation stays local. */
  sshHost?: string;
  model?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  permissionMode?: PermissionMode;
  source?: string;
  sourceId?: string;
  /** 从外部 ACP 会话接管上下文：acpx 用 session/resume 或 session/load 恢复它。 */
  resumeSessionId?: string;
  /** 导入历史：在 Agent 启动前先把这些轮次落成事件，时间线才会排在新会话状态之前。 */
  importTurns?: ImportedTurn[];
  /**
   * 会话级系统提示词，覆盖 Agent 自身的。走 ACP session/new 送到 Agent，
   * 不产生任何用户消息——需要「注入上下文但不出现在转录里」时用这个（侧边会话即如此）。
   */
  systemPrompt?: string;
  /** 可选的会话级 XML 询问卡片覆写；null/undefined 表示跟随全局默认（向后兼容）。 */
  askUserQuestionEnabled?: boolean | null;
  /** 可选的会话级纯 XML 交互插件覆写映射；缺省或 null 表示跟随全局默认。 */
  outputPlugins?: Record<string, boolean | null>;
  /** 可选初始 SuperAgent 编排模式（默认 off）。 */
  orchestratorMode?: SessionOrchestratorMode;
  /** 可选编排委派树深度（默认 0）。 */
  orchestrationDepth?: number;
  /** 可选最大嵌套深度覆写（缺省使用全局默认 1）。 */
  orchestratorMaxDepth?: number | null;
  /**
   * 若为 true，会话持久化并进入 starting 状态后立即返回，底层 driver.start() 在后台异步启动；
   * 首个任务与配置变更会自动复用/衔接此次启动，避免前端新建会话阻塞等待 CLI 冷启动握手。
   * 默认 false（保持既有同步启动语义）。
   */
  deferStart?: boolean;
  /** 可选初始自定义标题（创建会话时原子写入，避免跨节点派活或慢启动期间出现无标题空窗）。 */
  title?: string;
  /** 可选建会话幂等键：相同键在有效窗口内重试会复用已有会话，防止超时重试泄漏多个空会话。 */
  idempotencyKey?: string;
}
export interface SendInput { prompt: string }
export const steerQueuedModes = ['interrupt', 'mid-turn'] as const;
export type SteerQueuedMode = (typeof steerQueuedModes)[number];
export interface SteerQueuedOptions {
  /**
   * `interrupt`（默认，保持既有向后兼容）：打断当前运行轮次并将排队任务置顶立即执行；
   * `mid-turn`：优先通过底层原生 ACP `_session/steering` 将排队消息不中断注入当前运行轮次。
   */
  mode?: SteerQueuedMode;
  /**
   * 仅在 `mode === 'mid-turn'` 且底层不支持原生 mid-turn steering 或工具风险策略不一致时生效：
   * 默认 `false`（安全保持排队并拒绝，绝不意外打断当前执行轮次）；
   * 设为 `true` 时显式降级为打断并置顶执行。
   */
  fallbackToInterrupt?: boolean;
}
export type SteerQueuedOutcome = 'injected' | 'promoted' | 'requeued' | 'fallback_interrupt';
export interface AgentCapabilities { protocol: Exclude<Protocol, 'auto'>; available: boolean; detail?: string; pause: boolean; resume: boolean }

export class RuntimeError extends Error {
  constructor(public readonly code: string, message: string, public readonly statusCode = 400) { super(message); this.name = 'RuntimeError'; }
}

export interface AgentRepository {
  list(): Promise<AgentConfig[]>;
  get(id: string): Promise<AgentConfig | undefined>;
  save(agent: AgentConfig): Promise<void>;
  delete(id: string): Promise<void>;
}
export interface SessionRepository {
  list(): Promise<Session[]>;
  get(id: string): Promise<Session | undefined>;
  /**
   * 整行 upsert。按约定**不写 `customTitle` / `agentTitle`**：入参是可能过期的内存快照，
   * 用它写会话名会被后续任意一次整行 save 覆盖回旧值。会话名只走 `saveTitles()`。
   */
  save(session: Session): Promise<void>;
  /** 会话名的唯一写入口。按列定向更新，未传的档位保持原值。 */
  saveTitles(id: string, patch: { customTitle?: string | null; agentTitle?: string | null; updatedAt?: string }): Promise<void>;
  /**
   * 置顶状态唯一写入口。与 saveTitles 同理：整行 save 的入参可能是过期快照，
   * 让置顶走窄路径，才不会被正在跑的会话收尾时覆盖回 null。
   */
  savePinned(id: string, pinnedAt: string | null): Promise<void>;
  /**
   * 会话级 XML 询问卡片开关唯一写入口（窄列更新，兼容旧调用方）：
   * 防止正在运行的驱动在轮次收尾整行 save 时用旧内存快照冲掉用户刚切的开关。
   */
  saveAskUserQuestionEnabled(id: string, enabled: boolean | null, updatedAt?: string): Promise<void>;
  /**
   * 会话级交互插件开关唯一写入口（窄列更新）：
   * 同步更新 `output_plugins` JSON 与兼容列 `ask_user_question_enabled`，防旧快照整行 save 覆写。
   */
  saveOutputPlugins(id: string, overrides: Record<string, boolean | null>, updatedAt?: string): Promise<void>;
  /**
   * 执行引擎元数据窄列写入口（如 Herdr paneId / workspaceId / nativeSessionId / transcriptSource / blocked）。
   * 与 saveTitles / saveOutputPlugins 同理，避免轮次收尾整行 save 用旧内存快照冲掉最新引擎元数据。
   */
  saveEngineMeta?(id: string, engineMeta: SessionEngineMeta | null, updatedAt?: string): Promise<void>;
  /**
   * 会话级 SuperAgent 编排模式与最大嵌套深度窄列写入口：
   * 避免轮次收尾整行 save 用过期内存快照覆盖用户中途切换的 SuperAgent 开关。
   */
  saveOrchestratorConfig?(
    id: string,
    patch: { orchestratorMode?: SessionOrchestratorMode | null; orchestratorMaxDepth?: number | null },
    updatedAt?: string
  ): Promise<void>;
  /** 原子删除空壳孤儿会话及其关联空记录（仅用于建联/派发失败回滚清理，返回是否删除成功）。 */
  delete?(id: string): Promise<boolean>;
  /** 轻量变更版本号（进程内写序号 + SQLite data_version），用于 HTTP ETag 与列表缓存一致校验。 */
  version?(): string;
}
export interface TaskRecord { id: string; sessionId: string; prompt: string; /** 实际提交给 ACP Agent 的本轮文本；旧任务或未执行任务为空。 */ sentPrompt?: string | null; /** 本轮最终输出（该轮最后一条 assistant 文本）；未跑完判定流程的轮次为空。 */ finalText?: string | null; status: string; /** 任务来源；`injected` 表示 daemon 注入的督办消息，网页不渲染成用户气泡。 */ origin?: string | null; createdAt: string; updatedAt: string }
export interface TaskRepository { save(task: TaskRecord): Promise<void>; listBySession(sessionId: string): Promise<TaskRecord[]>; firstPromptBySessions(sessionIds: string[]): Promise<Record<string, string>>; version?(sessionId?: string): string }
/**
 * 一轮的边界与体积。`segments` 是这一轮锚点之后的事件条数（原始行数，未压缩）——
 * 只用来判断「有没有过程可展开」和大致多大，精确内容按 `startSequence`/`endSequence` 再取。
 * 两端都排他：范围是 `(startSequence, endSequence)`，所以相邻两轮既不重叠也不漏。
 */
export interface TurnRange { taskId: string; startSequence: number; endSequence: number; segments: number }

/** 单次批量预览摘要请求允许的最大轮次数（对齐 Persona 邻域按需预览预算）。 */
export const MAX_TURN_PREVIEW_BATCH = 16;
/** 居中跳窗默认单侧扩展轮次数（单次返回 2 * radius + 1 轮完整对话）。 */
export const DEFAULT_AROUND_RADIUS_TURNS = 5;
/** 居中跳窗单侧最大扩展轮次数上限。 */
export const MAX_AROUND_RADIUS_TURNS = 30;

/**
 * 单条轻量轮次索引项（由旁挂表 `session_turns` 物化）：
 * 仅携带导航位置与过滤所需的极轻量元数据，不含提问/回复正文，
 * 以便超长会话可一次返回全量轮次刻度而不产生大载荷。
 */
export interface SessionTurnIndexEntry {
  /** 1-based 全量会话轮次序号（按 startSequence 升序）。 */
  turnIndex: number;
  /** 与前端 `TimelineTurn.turnId` 严格一致：`turn-${taskId ?? steeredTaskId ?? userEventId}`。 */
  turnId: string;
  taskId?: string | null;
  /** 本轮用户锚点事件 sequence（含）。 */
  startSequence: number;
  /** 本轮覆盖到的最大事件 sequence（含）。 */
  endSequence: number;
  timestamp: string;
  origin?: string | null;
  responderName?: string | null;
}

export interface SessionTurnsIndex {
  sessionId: string;
  totalTurns: number;
  totalEvents: number;
  latestSequence: number;
  turns: SessionTurnIndexEntry[];
}

export type SessionTurnPreviewStatus = 'completed' | 'ongoing' | 'failed' | 'interrupted' | 'waiting';

/** 按需懒拉的单轮预览摘要（由 hover / 轮次选择器触发批量获取）。 */
export interface SessionTurnPreview {
  turnId: string;
  turnIndex: number;
  startSequence: number;
  endSequence: number;
  timestamp: string;
  origin?: string | null;
  responderName?: string | null;
  /** 裁剪后的用户提问原文，供前端复用 `turn-nav-model` 本地化清洗与徽标解析。 */
  userText: string;
  /** 裁剪后的助手回复正文摘要。 */
  assistantText: string;
  status: SessionTurnPreviewStatus;
  /** 本轮通过写/改工具触达的文件名（basename，按首次触达去重）。 */
  editedFiles: string[];
}

export interface EventTextTransformOptions {
  /** 合并流式分片前对每段文本执行的预处理（如分享只读视图逐片脱敏，防止拼接破坏行首锚点）。 */
  transformText?: (text: string) => string;
}

export interface TimelinePageOptions {
  tailTurns?: number;
  before?: number;
  after?: number;
  aroundTurn?: string;
  aroundSeq?: number;
  radiusTurns?: number;
}

export interface TimelineEventsPage {
  events: AgentEvent[];
  /** 向后兼容 v1：等价于 `hasMoreBefore`。 */
  hasMore: boolean;
  /** 当前窗口之前是否还有更早历史。 */
  hasMoreBefore: boolean;
  /** 当前窗口之后是否还有更新历史（独立跳窗模式下为 true）。 */
  hasMoreAfter: boolean;
  oldestSequence: number | null;
  newestSequence: number | null;
  totalEvents: number;
  totalTurns: number;
  /** 居中跳窗请求命中后的目标轮次 ID 与锚点序号。 */
  anchorTurnId?: string;
  anchorSequence?: number;
}
export interface EventRepository {
  append(event: AgentEvent): Promise<void>;
  list(sessionId: string, afterSequence?: number): Promise<AgentEvent[]>;
  /**
   * 逐行迭代原始事件（惰性）。全量回放走它，内存占用与历史长度解耦——
   * 一次性物化整段历史会把 daemon 拖到 OOM。同步迭代器：底层是 better-sqlite3。
   */
  iterate(sessionId: string, afterSequence?: number): Iterable<AgentEvent>;
  listCompacted(sessionId: string, afterSequence?: number, options?: EventTextTransformOptions): Promise<AgentEvent[]>;
  /** 主时间线增量合并读：合并连续 thinking 与连续 assistant text 分片，省略 raw 原始信封。 */
  listCompactedTimeline?(sessionId: string, afterSequence?: number, options?: EventTextTransformOptions): Promise<AgentEvent[]>;
  /** 主时间线分页与居中跳窗读：支持尾部分页、before/after 双向翻页与 aroundTurn/aroundSeq 居中跳窗。 */
  listTimelinePage?(sessionId: string, options: TimelinePageOptions, transformOptions?: EventTextTransformOptions): Promise<TimelineEventsPage>;
  /** 全量轻量轮次索引（基于旁挂表 `session_turns` 增量维护 + 懒回填）。 */
  listTurnsIndex?(sessionId: string): Promise<SessionTurnsIndex>;
  /** 批量按需查询指定 turnIds 的摘要预览（上限 MAX_TURN_PREVIEW_BATCH）。 */
  getTurnsPreview?(sessionId: string, turnIds: string[], options?: EventTextTransformOptions): Promise<SessionTurnPreview[]>;
  /** 按序号区间取事件并合并连续分片（含正文），两端排他，且必须有 limit 与字节预算。 */
  listCompactedRange(sessionId: string, range: { after: number; before: number; limit: number; maxBytes?: number; transformText?: (text: string) => string }): Promise<AgentEvent[]>;
  /**
   * 原始事件（不合并）的区间读，两端排他，**无行数与字节上限**。
   * 只给「必须看全一整轮」的终态判定用：范围上界来自锚点，所以无上限也只覆盖一轮。
   */
  listRange(sessionId: string, range: { after: number; before: number }): Promise<AgentEvent[]>;
  /**
   * 有界前向分页读，两端只有下标下界（`sequence > after`），升序、最多 limit 行。
   * 流式回放必须走它，而不是 `iterate`：`iterate` 的 statement 会跨 await 保持打开，
   * 同一条连接上任何写入都会抛 "database connection is busy"，能把正在跑的轮次判失败。
   * 分页读一次同步读完并 finalize，内存占用同样与历史长度解耦。
   */
  listPage(sessionId: string, range: { after: number; limit: number }): Promise<AgentEvent[]>;
  listRecent(sessionId: string, limit: number, beforeSequence?: number): Promise<AgentEvent[]>;
  countBySession(sessionId: string): Promise<number>;
  /**
   * 对话段数：把 ACP 的流式增量按「连续同类分片」合并后，再排除 status / raw_terminal
   * 这类诊断行。生命周期老化用这个口径，避免几字节的 thinking/text chunk 把事件数撑大。
   */
  countConversationSegments(sessionId: string): Promise<number>;
  /** 成功完成的上下文压缩次数：只数 phase=completed，重复的 start/摘要分片不计。 */
  countCompletedCompactions(sessionId: string): Promise<number>;
  maxSequence(sessionId: string): Promise<number>;
  /** 按轮次锚点切分会话，返回每轮的边界与过程条数。 */
  listTurns(sessionId: string): Promise<TurnRange[]>;
  /** 单个 taskId 的轮次边界；没有锚点（历史数据）时为 undefined。 */
  turnRange(sessionId: string, taskId: string): Promise<{ startSequence: number; endSequence: number } | undefined>;
}
export interface ConfigRepository {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  /** 原子条件写入；expected 为 undefined 时仅允许首次插入。 */
  compareAndSet?(key: string, expected: string | undefined, value: string): Promise<boolean>;
}
export interface ChannelMapping { id: string; channel: string; externalId: string; sessionId: string; extra?: string | null; createdAt: string }
export interface ChannelMappingRepository {
  get(channel: string, externalId: string): Promise<ChannelMapping | undefined>;
  list(channel: string): Promise<ChannelMapping[]>;
  /** 按会话 ID 列出映射（用于高效查询单会话已持久化交互状态）。 */
  listBySession?(sessionId: string): Promise<ChannelMapping[]>;
  /** 按通道前缀列出映射（如 `lark-handover:` 覆盖所有机器人）。 */
  listByChannelPrefix?(prefix: string): Promise<ChannelMapping[]>;
  save(mapping: ChannelMapping): Promise<void>;
  /** 基于 (channel, externalId) 原子写入或更新映射，保留既有 id 与 createdAt，避免并发首绑触发唯一索引冲突。 */
  upsertByExternal?(mapping: ChannelMapping): Promise<ChannelMapping>;
  /** 仅当指定 id + channel + externalId + expectedExtra 仍匹配时原子更新 extra，避免与并发 delete / 重绑定产生竞态。 */
  updateExtra?(channel: string, externalId: string, expectedId: string, expectedExtra: string | null | undefined, extra: string | null): Promise<boolean>;
  /** 在单事务内原子写入多条映射（用于交接迁移与回滚）。 */
  saveMany?(mappings: ChannelMapping[]): Promise<void>;
  /** 删除指定通道映射（用于回滚新建的辅助映射）。 */
  delete?(channel: string, externalId: string): Promise<void>;
}
/**
 * 定时任务：到点把 prompt 投递到会话。
 * - `append`：追加到 `sessionId` 这个会话，上下文连续；`sessionId === 'main'` 表示动态跟随当前活跃主会话（换代自动跟随）。
 * - `new_session`：每次按 `sessionTemplate` 新建一个会话；有 `sessionId`（来源会话）时挂在它下面作为侧边会话，
 *   没有时（Web 上直接选 Agent/目录创建）就是独立会话。
 * 只有 `cron` 与 `runAt` 之一：前者周期、后者单次。待触发时 `nextRunAt` 非空，完成/停用后为空。
 */
export const SCHEDULE_MAIN_SESSION_ID = 'main';
export function isMainSessionScheduleTarget(sessionId?: string | null): boolean {
  return sessionId === SCHEDULE_MAIN_SESSION_ID;
}
export type ScheduleDelivery = 'append' | 'new_session';
export interface ScheduleSessionTemplate { agentId: string; cwd: string; engine?: ExecutionEngineId; model?: string; reasoningEffort?: string }
export interface ScheduleRecord {
  id: string;
  name: string;
  /** append 必填；new_session 可空。 */
  sessionId?: string | null;
  delivery: ScheduleDelivery;
  /** JSON 序列化的 ScheduleSessionTemplate；仅 new_session 使用。 */
  sessionTemplate?: string | null;
  cron?: string | null;
  runAt?: string | null;
  /** 固定间隔（分钟）；从上一次触发往后排，不受 cron 「需整除 60」的限制。 */
  intervalMinutes?: number | null;
  timezone: string;
  prompt: string;
  enabled: boolean;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastStatus?: string | null;
  runCount: number;
  createdBySessionId?: string | null;
  /** 业务自有扩展字段，JSON 字符串。 */
  extra?: string | null;
  createdAt: string;
  updatedAt: string;
}
export type ScheduleRunStatus = 'delivered' | 'skipped' | 'failed';
export interface ScheduleRunRecord { id: string; scheduleId: string; fireAt: string; status: ScheduleRunStatus; reason?: string | null; sessionId?: string | null; taskId?: string | null; createdAt: string }
export type ScheduleTargetKind =
  | 'main_session'
  | 'lark_handover'
  | 'lark_group'
  | 'lark_p2p'
  | 'session'
  | 'standalone';
export interface ScheduleTargetLarkInfo {
  kind: 'handover' | 'lark-group' | 'lark-p2p';
  appId: string;
  botName?: string;
  chatId: string;
  chatName?: string;
}
export interface ScheduleTargetSummary {
  kind: ScheduleTargetKind;
  followsMain: boolean;
  boundSessionId?: string | null;
  resolvedSessionId?: string | null;
  sessionTitle?: string | null;
  companionName?: string | null;
  sessionExists?: boolean;
  sessionArchived?: boolean;
  sessionState?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  cwd?: string | null;
  lark?: ScheduleTargetLarkInfo | null;
}
export interface HydratedScheduleRecord extends ScheduleRecord {
  resolvedTarget?: ScheduleTargetSummary;
  lastRun?: ScheduleRunRecord | null;
  recentRuns?: ScheduleRunRecord[];
}
export interface ScheduleRepository {
  list(): Promise<ScheduleRecord[]>;
  get(id: string): Promise<ScheduleRecord | undefined>;
  save(schedule: ScheduleRecord): Promise<void>;
  delete(id: string): Promise<void>;
  /** 到期（nextRunAt <= at）且启用的任务。 */
  listDue(at: string): Promise<ScheduleRecord[]>;
  /**
   * 条件抢占一次触发：仅当 nextRunAt 仍是 expected 时改成 next 并返回 true。
   * 多个进程或重启后的重复扫描只有一方能抢到，是「不重复触发」的核心。
   */
  claim(id: string, expected: string, next: string | null, at: string): Promise<boolean>;
  /** 写入一条执行记录；(scheduleId, fireAt) 已存在时返回 false，不覆盖。 */
  addRun(run: ScheduleRunRecord): Promise<boolean>;
  updateRun(run: ScheduleRunRecord): Promise<void>;
  listRuns(scheduleId: string, limit?: number): Promise<ScheduleRunRecord[]>;
  /** 跨任务的最近执行记录，按触发时间倒序；给 scheduleIds 时只看这些任务。 */
  listRecentRuns(limit: number, scheduleIds?: string[]): Promise<ScheduleRunRecord[]>;
}
export interface ArtifactRepository {
  ensureLocalProject(cwd: string): Promise<void>;
  saveToolCall(sessionId: string, data: ToolCallData): Promise<void>;
  savePermission(sessionId: string, data: PermissionRequestData): Promise<void>;
  saveError(sessionId: string, message: string, details?: unknown): Promise<void>;
}

/**
 * 项目登记表。既是「项目」视图的持久化来源，也让用户导入的、还没有会话的目录
 * 能立刻出现在列表里。id 固定为 `local:<real cwd>`，同路径天然去重。
 */
export interface ProjectRecord {
  id: string;
  machineId?: string | null;
  name: string;
  cwd: string;
  /** 项目简介或阶段目标，自动注入项目总结看板上下文。 */
  description?: string | null;
  /** 可选默认 Agent ID（仅作为在该项目下新建会话时的预选项，不限制使用其他 Agent）。 */
  defaultAgentId?: string | null;
  /** 是否在该项目任务完成后自动防抖刷新本地项目总结快照（默认 false；后台刷新与打开看板均仅本地聚合，绝不隐式外发模型）。 */
  autoSummarize?: boolean | null;
  /** 非空即置顶。只影响「项目」视图，与会话置顶互相独立。 */
  pinnedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RemoveProjectResult {
  removed: boolean;
  cwd: string;
  archivedSessions: Session[];
}

export interface ProjectRepository {
  list(): Promise<ProjectRecord[]>;
  get(id: string): Promise<ProjectRecord | undefined>;
  getByCwd(cwd: string): Promise<ProjectRecord | undefined>;
  /**
   * 会话启动时登记工作目录。已存在时只刷新 updatedAt，**不碰 pinnedAt / name**，
   * 否则每次开会话都会把用户置顶或改过的名字冲掉。
   */
  ensure(cwd: string): Promise<ProjectRecord>;
  save(project: ProjectRecord): Promise<void>;
  setPinned(id: string, pinnedAt: string | null): Promise<void>;
  delete(id: string): Promise<boolean>;
  updateMeta?(id: string, patch: ProjectMetaPatch): Promise<ProjectRecord | undefined>;
  getSummary?(projectId: string): Promise<ProjectSummaryRecord | undefined>;
  saveSummary?(record: ProjectSummaryRecord): Promise<void>;
  listSummaries?(): Promise<ProjectSummaryRecord[]>;
}

/** 单轮真实消耗记录，来自 Agent 自身上报的 ACP usage（或历史 acpx 记录回填）。 */
export interface TurnUsageRecord {
  id: string;
  sessionId: string;
  taskId?: string | null;
  /** ACP / acpx 层的单轮请求 ID，与 sessionId 组成唯一键用于幂等去重。 */
  requestId?: string | null;
  agentId: string;
  cwd: string;
  model?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  /** Agent 主动上报的费用（USD）；未上报时为空。 */
  costUsd?: number | null;
  /** 整轮墙钟耗时（毫秒）。 */
  durationMs?: number | null;
  /** 扣除工具调用等待后的有效输出/思考耗时（毫秒），用于计算真实生成 TPS。 */
  generationMs?: number | null;
  /** 首字延迟（毫秒）。 */
  ttftMs?: number | null;
  source: string;
  createdAt: string;
}

export interface UsageQueryFilter {
  /** ISO 时间或 YYYY-MM-DD（含当日 00:00:00）。 */
  from?: string;
  /** ISO 时间或 YYYY-MM-DD（含当日 23:59:59.999）。 */
  to?: string;
  agentId?: string;
  /** 按项目路径或项目名筛选。 */
  project?: string;
  sessionId?: string;
  model?: string;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  /** 按单轮口径（分离式/包含式）归一化后汇总的总输入 token 数。 */
  totalInputTokens?: number;
  /** 缓存命中率（0 ~ 100，保留 1 位小数）；无缓存读数据时为 null。 */
  cacheHitRate?: number | null;
  costUsd: number;
  turnCount: number;
  sessionCount: number;
  totalGenerationMs: number;
  totalDurationMs: number;
  /** 平均生成速度：outputTokens / (generationMs / 1000)（outputTokens 已含思考 token）；无有效生成耗时为 null。 */
  avgTps: number | null;
  /** 最近一轮生成速度；仅会话级统计返回。 */
  lastTps?: number | null;
}

export interface UsageDailyPoint {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  /** 按单轮口径归一化后的当日总输入 token 数。 */
  totalInputTokens?: number;
  /** 当日缓存命中率（0 ~ 100）；无缓存读数据时为 null。 */
  cacheHitRate?: number | null;
  costUsd: number;
  turnCount: number;
  avgTps: number | null;
}

export interface UsageSummary {
  from?: string;
  to?: string;
  totals: UsageTotals;
  daily: UsageDailyPoint[];
}

export type UsageBreakdownGroup = 'project' | 'agent' | 'session' | 'model';

export interface UsageBreakdownItem {
  key: string;
  label: string;
  sublabel?: string;
  agentId?: string;
  cwd?: string;
  sessionId?: string;
  model?: string;
  lastActiveAt?: string;
  totals: UsageTotals;
}

export interface UsageBreakdown {
  groupBy: UsageBreakdownGroup;
  from?: string;
  to?: string;
  items: UsageBreakdownItem[];
}

export interface SessionUsageTurn {
  id: string;
  taskId?: string | null;
  model?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  totalInputTokens?: number;
  cacheHitRate?: number | null;
  costUsd?: number | null;
  durationMs?: number | null;
  generationMs?: number | null;
  ttftMs?: number | null;
  tps: number | null;
  createdAt: string;
}

export interface SessionUsageDetail {
  sessionId: string;
  agentId?: string;
  cwd?: string;
  model?: string | null;
  totals: UsageTotals;
  turns: SessionUsageTurn[];
}

export interface UsageRepository {
  /** 写入一条单轮用量；若 (sessionId, requestId) 已存在则忽略（幂等，便于历史回填）。 */
  save(record: TurnUsageRecord): Promise<boolean>;
  getSessionUsage(sessionId: string): Promise<SessionUsageDetail>;
  summary(filter?: UsageQueryFilter): Promise<UsageSummary>;
  breakdown(groupBy: UsageBreakdownGroup, filter?: UsageQueryFilter, limit?: number): Promise<UsageBreakdown>;
}

export interface RepositoryBundle {
  agents: AgentRepository;
  sessions: SessionRepository;
  tasks: TaskRepository;
  events: EventRepository;
  config: ConfigRepository;
  channelMappings: ChannelMappingRepository;
  schedules: ScheduleRepository;
  artifacts: ArtifactRepository;
  projects: ProjectRepository;
  usage: UsageRepository;
  boards: BoardRepository;
  taskRecoveries: TaskRecoveryRepository;
  close(): void;
}

export const now = () => new Date().toISOString();
export const makeId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;

/** 飞书卡片默认保留的执行阶段数量。 */
export const defaultLarkTraceLimit = 50;

/** 飞书过程流式卡片（queued / running）默认是否 @ 提及用户：默认关闭，仅终态或需确认卡片才 @，避免执行期间反复打扰。 */
export const defaultLarkMentionOnProgressCard = false;

/** 飞书机器人新建时默认开启 Agent 群协作工具（读群增量消息 / 发现 peer Agent）。 */
export const defaultLarkGroupToolsEnabled = true;

/** 飞书机器人新建时默认允许 Agent 群协作发消息与 @ 交接（仅在群协作工具开启时生效）。 */
export const defaultLarkGroupToolsAllowSend = true;

const DESKTOP_IDE_LAUNCHER_RULES: Record<string, { basename: string; bundlePattern: RegExp }> = {
  cursor: { basename: 'cursor', bundlePattern: /cursor\.app(?:[\\/]|$)/i },
  kiro: { basename: 'kiro', bundlePattern: /kiro\.app(?:[\\/]|$)/i }
};

function normalizedExecutableBase(command: string): string | undefined {
  return command
    .split(/[\\/]/)
    .pop()
    ?.replace(/\.(exe|cmd|bat|mjs|cjs|js|sh)$/i, '')
    .toLowerCase() || undefined;
}

/**
 * 判断命令是否指向桌面 Cursor IDE 启动器（如 `cursor`、`/usr/local/bin/cursor`、`*Cursor.app*`），
 * 避免无头 CLI 探测或执行时误拉起桌面 GUI 抢占焦点。
 */
export function isCursorDesktopIdeCommand(command: string | undefined): boolean {
  return isDesktopIdeLauncherCommand('cursor', command);
}

/**
 * 判断命令是否指向指定内置 Agent 对应的桌面 IDE 启动器（如 `cursor` / `Cursor.app`、`kiro` / `Kiro.app`）。
 */
export function isDesktopIdeLauncherCommand(agentId: string | undefined, command: string | undefined): boolean {
  const trimmed = command?.trim();
  const normalizedId = agentId?.trim().toLowerCase();
  if (!trimmed || !normalizedId) return false;
  const rule = DESKTOP_IDE_LAUNCHER_RULES[normalizedId];
  if (!rule) return false;
  if (rule.bundlePattern.test(trimmed)) return true;
  return normalizedExecutableBase(trimmed) === rule.basename;
}
