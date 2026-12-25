/**
 * AgentDock 纯 XML 输出交互插件服务：
 *
 * - 管理统一注册表（内置插件 + 本地声明式插件目录 `~/.agentdock/output-plugins` 热重载）；
 * - 管理全局默认开关（`output_plugins.config`，向后兼容迁移与双写 `ask_user_question.config`）；
 * - 按需为每个交互式会话拼装启用的插件 XML 协议提示词（关闭零 Token 消耗，中途关闭发一次性短提醒）；
 * - 提供 Web 与飞书统一的跨端幂等交互提交入口与事件广播，防止重复派发轮次并支持双端实时锁定同步。
 */
import type { FastifyInstance } from 'fastify';
import {
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  BATCH_INTERACTION_ORIGIN,
  makeId,
  type BatchInteractionItemInput,
  type BatchInteractionResult,
  ASK_USER_QUESTION_CONFIG_KEY,
  askUserQuestionAnswerItemSchema,
  askUserQuestionConfigSchema,
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  confirmActionDecisions,
  confirmActionRisks,
  createDefaultOutputPluginRegistry,
  declarativeInteractionFieldSchema,
  DEFAULT_ASK_USER_QUESTION_CONFIG,
  isAskUserQuestionSkipped,
  isOutputPluginSupportedOnChannel,
  isSessionOrchestratorActive,
  normalizeGlobalOutputPluginsConfig,
  normalizeOutputPluginId,
  now,
  OUTPUT_PLUGINS_CONFIG_KEY,
  outputPluginsGlobalConfigSchema,
  parseAskUserQuestionAnswer,
  parseConfirmActionInteraction,
  parseDeclarativeInteraction,
  resolveAskUserQuestionPromptMode,
  resolveAskUserQuestionPromptModeFromEnv,
  resolveOutputPluginEnabled,
  resolvePluginChannelUnsupportedNotice,
  resolvePluginDisabledNotice,
  resolvePluginPromptInstruction,
  RuntimeError,
  type AgentEvent,
  type AskUserQuestionAnswerItem,
  type AskUserQuestionAnswerPayload,
  type AskUserQuestionPromptMode,
  type ChannelMappingRepository,
  type ConfigRepository,
  type ConfirmActionDecision,
  type ConfirmActionInteractionPayload,
  type ConfirmActionRisk,
  type DeclarativeInteractionField,
  type DeclarativeOutputPluginInteractionPayload,
  type OutputPluginCatalogItem,
  type OutputPluginChannel,
  type OutputPluginDefinition,
  type OutputPluginInteractionSource,
  type OutputPluginLoadWarning,
  type OutputPluginPromptContext,
  type OutputPluginRegistry,
  type OutputPluginsCatalogSnapshot,
  type OutputPluginsGlobalConfig,
  type ResolvedAskUserQuestionPromptMode,
  type Session,
  type TaskRecord,
  type ToolRiskPolicy
} from '@agent-dock/agent-dock-shared';
import { z } from 'zod';
import { loadLocalDeclarativeOutputPlugins } from './local-loader.js';

export const ASK_USER_QUESTION_ANSWERED_CHANNEL = 'ask-user-question:answered';
export const OUTPUT_PLUGIN_INTERACTION_CHANNEL_PREFIX = 'output-plugin:answered:';

const NON_INTERACTIVE_SESSION_SOURCES = new Set([
  'router',
  'platform',
  'lark-avatar',
  'lark-avatar-reaction'
]);

// 仅跳过真正不应向用户出卡的内部维护与交接轮次；
// `injected`（主会话督办信号）是主会话向用户转呈决策与出卡的高频入口，必须保留压缩检测与协议注入。
const NON_INTERACTIVE_TURN_ORIGINS = new Set([
  'maintenance',
  'handoff'
]);

export interface OutputPluginRuntimePort {
  getSession(id: string): Promise<Session | undefined>;
  getTasks?(id: string): Promise<TaskRecord[]>;
  getRecentEvents?(id: string, limit: number): Promise<AgentEvent[]>;
  dispatch(
    id: string,
    prompt: string,
    mode?: 'queue' | 'interrupt',
    agentPrompt?: string,
    riskPolicy?: ToolRiskPolicy,
    origin?: string,
    clientMessageId?: string
  ): Promise<TaskRecord & { queuedAhead?: number }>;
}

export interface OutputPluginServiceOptions {
  config: ConfigRepository;
  channelMappings?: ChannelMappingRepository;
  runtime?: OutputPluginRuntimePort;
  registry?: OutputPluginRegistry;
  /** 可选本地声明式插件目录（测试或自定义目录时传入；默认读取 `~/.agentdock/output-plugins`）。 */
  localPluginsDir?: string;
  env?: NodeJS.ProcessEnv;
  /** 显式指定 AskUserQuestion 引导模式；缺省时从 `env` / `process.env` 的开关解析（默认 `default`）。 */
  askUserQuestionPromptMode?: AskUserQuestionPromptMode;
  /** 单测或嵌入场景可关闭启动自动扫描本机 `~/.agentdock/output-plugins`。 */
  disableLocalPlugins?: boolean;
  /** 可选：解析当前会话/本轮的目标投递通道（如飞书入站触发跨端会话时返回 `'lark'`），用于按通道护栏跳过不支持的插件提示词。 */
  resolveTurnChannel?: (
    session: Pick<Session, 'id' | 'source'>,
    origin?: string,
    context?: { taskId?: string }
  ) => OutputPluginChannel | undefined;
}

export interface OutputPluginsGlobalState {
  configured: boolean;
  config: OutputPluginsGlobalConfig;
}

export interface SubmitOutputPluginInteractionInput {
  pluginId: string;
  sessionId: string;
  instanceId: string;
  title?: string;
  source: OutputPluginInteractionSource;
  actedBy?: string;
  responderName?: string;
  responderSessionId?: string;
  /** `builtin:ask-user-question` 专用作答列表。 */
  answers?: AskUserQuestionAnswerItem[];
  /** `builtin:ask-user-question` 专用跳过标记：仅关闭/流转卡片状态，绝不触发额外 Agent 轮次。 */
  skip?: boolean;
  /** `builtin:confirm-action` 专用决策字段。 */
  decision?: ConfirmActionDecision;
  decisionLabel?: string;
  risk?: ConfirmActionRisk;
  comment?: string;
  /** 声明式 `action-card` / `form-card` 操作值与标签。 */
  actionValue?: string;
  actionLabel?: string;
  fields?: DeclarativeInteractionField[];
  note?: string;
  clientMessageId?: string;
  mode?: 'queue' | 'interrupt';
  dispatchTurn?: (params: {
    prompt: string;
    agentPrompt: string;
    origin: string;
    clientMessageId: string;
    payload: unknown;
  }) => Promise<unknown>;
}

export type SubmitOutputPluginInteractionResult<TPayload = unknown> =
  | { status: 'submitted'; pluginId: string; instanceId: string; payload: TPayload; task?: unknown }
  | { status: 'already_submitted'; pluginId: string; instanceId: string; existing: TPayload };

export interface SessionOutputPluginInteractionRecord {
  pluginId: string;
  instanceId: string;
  payload: unknown;
}

export type OutputPluginInteractionListener = (event: {
  pluginId: string;
  instanceId: string;
  sessionId: string;
  source: OutputPluginInteractionSource;
  payload: unknown;
}) => void | Promise<void>;

const saveGlobalConfigBodySchema = z.object({
  plugins: z.record(z.string().trim().min(1).max(120), z.boolean())
});

const webInteractBodySchema = z.object({
  instanceId: z.string().trim().min(1).max(200).optional(),
  questionId: z.string().trim().min(1).max(200).optional(),
  actionId: z.string().trim().min(1).max(200).optional(),
  title: z.string().trim().max(300).optional(),
  source: z.enum(['web', 'assistant']).optional(),
  actedBy: z.string().trim().max(200).optional(),
  responderName: z.string().trim().max(200).optional(),
  responderSessionId: z.string().trim().max(200).optional(),
  answers: z.array(askUserQuestionAnswerItemSchema).optional(),
  skip: z.boolean().optional(),
  decision: z.enum(confirmActionDecisions).optional(),
  decisionLabel: z.string().trim().max(120).optional(),
  risk: z.enum(confirmActionRisks).optional(),
  comment: z.string().trim().max(4_000).optional(),
  actionValue: z.string().trim().max(200).optional(),
  actionLabel: z.string().trim().max(200).optional(),
  fields: z.array(declarativeInteractionFieldSchema).optional(),
  note: z.string().trim().max(4_000).optional(),
  mode: z.enum(['queue', 'interrupt']).optional(),
  clientMessageId: z.string().trim().min(1).max(200).optional()
});

interface BuiltInteractionPayload {
  payload: unknown;
  serializedPrompt: string;
  agentPrompt: string;
  origin: string;
  defaultClientMessageId: string;
  skipDispatch?: boolean;
}

const batchInteractItemSchema = z.object({
  pluginId: z.string().trim().min(1).max(160),
  instanceId: z.string().trim().min(1).max(200),
  title: z.string().trim().max(300).optional(),
  answers: z.array(askUserQuestionAnswerItemSchema).optional(),
  decision: z.enum(confirmActionDecisions).optional(),
  decisionLabel: z.string().trim().max(120).optional(),
  risk: z.enum(confirmActionRisks).optional(),
  comment: z.string().trim().max(4_000).optional(),
  actionValue: z.string().trim().max(200).optional(),
  actionLabel: z.string().trim().max(200).optional(),
  note: z.string().trim().max(4_000).optional()
});

const batchInteractBodySchema = z.object({
  items: z.array(batchInteractItemSchema).min(1).max(20),
  note: z.string().trim().max(4_000).optional(),
  source: z.enum(['web', 'assistant']).optional(),
  mode: z.enum(['queue', 'interrupt']).optional(),
  clientMessageId: z.string().trim().min(1).max(200).optional()
});

export function interactionMappingChannel(pluginId: string): string {
  const canonicalId = normalizeOutputPluginId(pluginId);
  if (canonicalId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) {
    return ASK_USER_QUESTION_ANSWERED_CHANNEL;
  }
  return `${OUTPUT_PLUGIN_INTERACTION_CHANNEL_PREFIX}${canonicalId}`;
}

export function interactionMappingKey(sessionId: string, instanceId: string): string {
  return `${sessionId}:${instanceId}`;
}

/** 从 ConfigRepository 读取全局插件开关，自动兼容迁移历史 `ask_user_question.config`。 */
export async function readOutputPluginsGlobalConfig(
  config?: ConfigRepository
): Promise<OutputPluginsGlobalState> {
  if (!config) {
    return { configured: false, config: { plugins: {} } };
  }
  const [rawPlugins, rawLegacyAsk] = await Promise.all([
    config.get(OUTPUT_PLUGINS_CONFIG_KEY),
    config.get(ASK_USER_QUESTION_CONFIG_KEY)
  ]);

  let legacyAskEnabled: boolean | undefined;
  let legacyConfigured = false;
  if (rawLegacyAsk?.trim()) {
    try {
      const parsedLegacy = askUserQuestionConfigSchema.safeParse(JSON.parse(rawLegacyAsk));
      if (parsedLegacy.success) {
        legacyAskEnabled = parsedLegacy.data.askUserQuestionXmlEnabled;
        legacyConfigured = true;
      }
    } catch { /* ignore malformed legacy config */ }
  }

  if (rawPlugins?.trim()) {
    try {
      const parsedJson = JSON.parse(rawPlugins);
      const parsed = outputPluginsGlobalConfigSchema.safeParse(parsedJson);
      if (parsed.success) {
        return {
          configured: true,
          config: normalizeGlobalOutputPluginsConfig(parsed.data, legacyAskEnabled)
        };
      }
    } catch { /* fallback to legacy */ }
  }

  return {
    configured: legacyConfigured,
    config: normalizeGlobalOutputPluginsConfig(undefined, legacyAskEnabled)
  };
}

const CONTEXT_COMPACTION_MIN_PEAK_TOKENS = 16_000;
const CONTEXT_COMPACTION_DROP_RATIO = 0.55;
const RECENT_USAGE_SCAN_LIMIT = 80;
const LONG_SESSION_REMINDER_TURN_INTERVAL = 8;
const MAIN_SESSION_REMINDER_TURN_INTERVAL = 6;
const MAIN_INJECTED_REMINDER_TURN_INTERVAL = 3;
const LONG_SESSION_REMINDER_TOKEN_GROWTH = 60_000;
const MAIN_INJECTED_REMINDER_TOKEN_GROWTH = 30_000;

function buildInteractivePluginsReminder(
  plugins: ReadonlyArray<OutputPluginDefinition>,
  askUserQuestionPromptMode: AskUserQuestionPromptMode = 'default'
): string | undefined {
  if (!plugins.length) return undefined;
  const parts: string[] = [];
  let hasAskPlugin = false;
  for (const plugin of plugins) {
    if (plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) {
      hasAskPlugin = true;
      parts.push(
        askUserQuestionPromptMode === 'strict'
          ? `提问/澄清/分流/多选一/拍板用 <${plugin.tagName} id="..." title="..."><question id="q1" multi="false" allow-other="true"><prompt>...</prompt><option value="..." recommended="true">...</option></question></${plugin.tagName}>`
          : `多选一/拍板/候选消歧用 <${plugin.tagName} id="..." title="..."><question id="q1" multi="false" allow-other="true"><prompt>...</prompt><option value="..." recommended="true">...</option></question></${plugin.tagName}>`
      );
    } else if (plugin.id === BUILTIN_CONFIRM_ACTION_PLUGIN_ID) {
      parts.push(`高风险/关键操作确认用 <${plugin.tagName} id="..." title="..." risk="low|medium|high"><summary>...</summary></${plugin.tagName}>`);
    } else {
      parts.push(`「${plugin.name}」用 <${plugin.tagName} ...>`);
    }
  }
  if (askUserQuestionPromptMode === 'strict' && hasAskPlugin) {
    return `[AgentDock 交互卡片提醒] 【强制规则】只要本轮需要向用户提问、澄清需求、多选一或确认决策，必须在回复最末尾直接附带对应原生 XML 块（不要放进代码块，不要在正文重复列纯文本 1./2./3. 或 A/B/C，输出后立即结束本轮）：${parts.join('；')}；仅纯闲聊/纯只读结论/无需回复时不出卡。`;
  }
  return `[AgentDock 交互卡片提醒] 本轮若需用户拍板、多选一或确认，请在回复最末尾直接附带对应原生 XML 块（不要放进代码块，不要在正文重复列纯文本 1./2./3. 或 A/B/C，输出后立即结束本轮）：${parts.join('；')}；无需决策时不要输出。`;
}

export class OutputPluginService {
  readonly registry: OutputPluginRegistry;
  private readonly sessionPluginStates = new Map<string, Map<string, 'enabled' | 'disabled' | 'channel_suppressed'>>();
  private readonly sessionContextUsage = new Map<string, { peakUsed: number; lastUsed: number; lastSeenSeq: number }>();
  private readonly sessionReminderState = new Map<string, { turnsSinceActivePrompt: number; baselineUsedTokens: number }>();
  private readonly inFlightInteractions = new Set<string>();
  private readonly localSkippedInteractions = new Map<string, SessionOutputPluginInteractionRecord>();
  private readonly interactionListeners = new Set<OutputPluginInteractionListener>();
  private localDir = '';
  private localDirExists = false;
  private loadWarnings: OutputPluginLoadWarning[] = [];

  constructor(private readonly options: OutputPluginServiceOptions) {
    this.registry = options.registry ?? createDefaultOutputPluginRegistry();
    if (!options.disableLocalPlugins) {
      this.reloadLocalPluginsSync();
    } else {
      this.localDir = options.localPluginsDir ?? '';
      this.localDirExists = false;
      this.loadWarnings = [];
    }
  }

  /** 重新扫描本地声明式插件目录（`~/.agentdock/output-plugins/*.json`）并原子刷新注册表。 */
  reloadLocalPluginsSync(): { dir: string; exists: boolean; loadedCount: number; warnings: OutputPluginLoadWarning[] } {
    const result = loadLocalDeclarativeOutputPlugins({
      dir: this.options.localPluginsDir,
      env: this.options.env
    });
    const replaced = this.registry.replaceExternalPlugins(result.plugins);
    const warnings: OutputPluginLoadWarning[] = [
      ...result.warnings,
      ...replaced.skipped.map(item => ({ file: item.id, message: item.reason }))
    ];
    this.localDir = result.dir;
    this.localDirExists = result.exists;
    this.loadWarnings = warnings;
    return {
      dir: result.dir,
      exists: result.exists,
      loadedCount: replaced.loaded.length,
      warnings
    };
  }

  getAskUserQuestionPromptMode(): AskUserQuestionPromptMode {
    return this.options.askUserQuestionPromptMode ?? resolveAskUserQuestionPromptMode(this.options.env);
  }

  resolveAskUserQuestionPromptModeState(): ResolvedAskUserQuestionPromptMode | { mode: AskUserQuestionPromptMode; source: 'config' } {
    if (this.options.askUserQuestionPromptMode) {
      const fromEnv = resolveAskUserQuestionPromptModeFromEnv(this.options.env);
      if (fromEnv.mode === this.options.askUserQuestionPromptMode) {
        return fromEnv;
      }
      return { mode: this.options.askUserQuestionPromptMode, source: 'config' };
    }
    return resolveAskUserQuestionPromptModeFromEnv(this.options.env);
  }

  private promptContext(): OutputPluginPromptContext {
    return {
      askUserQuestionPromptMode: this.getAskUserQuestionPromptMode(),
      ...(this.options.env ? { env: this.options.env } : {})
    };
  }

  async globalState(): Promise<OutputPluginsGlobalState> {
    return readOutputPluginsGlobalConfig(this.options.config);
  }

  async catalog(): Promise<OutputPluginsCatalogSnapshot> {
    const state = await this.globalState();
    const promptContext = this.promptContext();
    const plugins: OutputPluginCatalogItem[] = this.registry.listMetadata(promptContext).map(meta => ({
      ...meta,
      globalEnabled: resolveOutputPluginEnabled(meta.id, {
        defaultEnabled: meta.defaultEnabled,
        globalConfig: state.config
      })
    }));
    const effectivePluginsMap: Record<string, boolean> = {};
    for (const plugin of plugins) {
      effectivePluginsMap[plugin.id] = plugin.globalEnabled;
    }
    return {
      configured: state.configured,
      config: { plugins: effectivePluginsMap },
      localDir: this.localDir,
      localDirExists: this.localDirExists,
      warnings: [...this.loadWarnings],
      plugins
    };
  }

  async reloadAndCatalog(): Promise<OutputPluginsCatalogSnapshot> {
    if (!this.options.disableLocalPlugins) {
      this.reloadLocalPluginsSync();
    }
    return this.catalog();
  }

  async saveGlobalConfig(input: unknown): Promise<OutputPluginsCatalogSnapshot> {
    const parsed = saveGlobalConfigBodySchema.safeParse(input);
    if (!parsed.success) {
      throw new RuntimeError(
        'INVALID_OUTPUT_PLUGINS_CONFIG',
        `交互插件全局配置不合法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'body'} ${issue.message}`).join('；')}`,
        400
      );
    }
    const existing = await this.globalState();
    const merged: Record<string, boolean> = { ...existing.config.plugins };
    for (const [key, value] of Object.entries(parsed.data.plugins)) {
      const canonicalId = normalizeOutputPluginId(key);
      if (!canonicalId) continue;
      merged[canonicalId] = value;
    }

    const normalized: OutputPluginsGlobalConfig = { plugins: merged };
    await this.options.config.set(OUTPUT_PLUGINS_CONFIG_KEY, JSON.stringify(normalized));

    // 向后兼容双写 `ask_user_question.config`，保证旧接口与旧读取方读到一致状态
    const askEnabled = resolveOutputPluginEnabled(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, {
      defaultEnabled: DEFAULT_ASK_USER_QUESTION_CONFIG.askUserQuestionXmlEnabled,
      globalConfig: normalized
    });
    await this.options.config.set(
      ASK_USER_QUESTION_CONFIG_KEY,
      JSON.stringify({ askUserQuestionXmlEnabled: askEnabled })
    );

    return this.catalog();
  }

  async isPluginEnabledForSession(
    pluginId: string,
    session?: Pick<Session, 'askUserQuestionEnabled' | 'outputPlugins'> | null
  ): Promise<boolean> {
    const canonicalId = normalizeOutputPluginId(pluginId);
    const plugin = this.registry.get(canonicalId);
    const globalState = await this.globalState();
    return resolveOutputPluginEnabled(canonicalId, {
      defaultEnabled: plugin?.defaultEnabled,
      globalConfig: globalState.config,
      sessionOverrides: session?.outputPlugins,
      legacySessionAskEnabled: session?.askUserQuestionEnabled
    });
  }

  async enabledPluginIdsForSession(
    session?: Pick<Session, 'askUserQuestionEnabled' | 'outputPlugins'> | null
  ): Promise<Set<string>> {
    const globalState = await this.globalState();
    const enabled = new Set<string>();
    for (const plugin of this.registry.list()) {
      const active = resolveOutputPluginEnabled(plugin.id, {
        defaultEnabled: plugin.defaultEnabled,
        globalConfig: globalState.config,
        sessionOverrides: session?.outputPlugins,
        legacySessionAskEnabled: session?.askUserQuestionEnabled
      });
      if (active) enabled.add(plugin.id);
    }
    return enabled;
  }

  /**
   * 主动使某会话已注入的插件协议缓存失效（例如上下文压缩后），下一轮交互将自动重新注入当前启用的协议说明。
   * 仅清理 `'enabled'` 记录，保留 `'disabled'` 状态避免误发停用提醒。
   */
  invalidateSessionProtocol(sessionId: string): void {
    this.sessionReminderState.delete(sessionId);
    const stateMap = this.sessionPluginStates.get(sessionId);
    if (!stateMap) return;
    for (const [pluginId, state] of [...stateMap.entries()]) {
      if (state === 'enabled' || state === 'channel_suppressed') {
        stateMap.delete(pluginId);
      }
    }
  }

  private resolveEffectiveChannel(
    session: Pick<Session, 'id' | 'source'>,
    origin?: string,
    context?: { taskId?: string; channel?: OutputPluginChannel }
  ): OutputPluginChannel {
    if (context?.channel) return context.channel;
    if (session.source === 'lark') return 'lark';
    if (origin === 'lark' || origin === 'emoji') return 'lark';
    const resolved = this.options.resolveTurnChannel?.(session, origin, context);
    if (resolved) return resolved;
    return 'web';
  }

  /**
   * 通过最近状态事件识别底层 Agent CLI 发生的上下文压缩：
   * 1. 标准化的 `status:compaction`（`phase === 'completed'`）；
   * 2. 上下文用量事件 `status:usage` 的 token 骤降（如 520K → 21K）。
   * 压缩发生后会冲掉早期注入的 XML 协议范例，若不重注，模型易漂移为纯文本或自创格式。
   */
  private async detectAndResetOnCompaction(sessionId: string): Promise<boolean> {
    if (!this.options.runtime?.getRecentEvents) return false;
    const events = await this.options.runtime.getRecentEvents(sessionId, RECENT_USAGE_SCAN_LIMIT).catch(() => []);
    if (!events.length) return false;

    const prev = this.sessionContextUsage.get(sessionId);
    let runningPeak = prev?.peakUsed ?? 0;
    let lastUsed = prev?.lastUsed ?? 0;
    let lastSeenSeq = prev?.lastSeenSeq ?? -1;
    let compacted = false;

    for (const event of events) {
      const seq = typeof event.sequence === 'number' && Number.isFinite(event.sequence) ? event.sequence : -1;
      if (seq >= 0 && seq <= lastSeenSeq) continue;
      if (seq > lastSeenSeq) lastSeenSeq = seq;
      if (event.type !== 'status') continue;
      const data = event.data as Record<string, unknown> | undefined;
      if (!data) continue;
      if (data.state === 'compaction') {
        if (data.phase === 'completed') {
          compacted = true;
          runningPeak = 0;
        }
        continue;
      }
      if (data.state !== 'usage') continue;
      const used = Number(data.used);
      if (!Number.isFinite(used) || used <= 0) continue;
      lastUsed = used;

      if (runningPeak >= CONTEXT_COMPACTION_MIN_PEAK_TOKENS && used < runningPeak * CONTEXT_COMPACTION_DROP_RATIO) {
        compacted = true;
        runningPeak = used;
      } else if (used > runningPeak) {
        runningPeak = used;
      }
    }

    if (runningPeak > 0 || lastUsed > 0 || lastSeenSeq >= 0) {
      this.sessionContextUsage.set(sessionId, { peakUsed: runningPeak, lastUsed, lastSeenSeq });
      if (this.sessionContextUsage.size > 5_000) {
        const oldest = this.sessionContextUsage.keys().next().value;
        if (oldest) this.sessionContextUsage.delete(oldest);
      }
    }

    if (compacted && this.sessionPluginStates.has(sessionId)) {
      this.invalidateSessionProtocol(sessionId);
      return true;
    }
    return false;
  }

  /**
   * 为支持持久化系统提示词通道的会话（如 Herdr Claude `--append-system-prompt-file` 或 `assistant-main` 主会话）
   * 预先提取初始启用的纯 XML 协议说明（关闭的插件零注入）；默认标记为已注入，避免首轮重复粘贴或漏发停用提醒。
   * 当 `markInjected: false`（如 daemon 启动刷新已有主会话落库提示词）时，仅返回协议文本而不预写内存态，
   * 以便旧 ACP 线程在重启后的首轮交互/督办仍能按需重注。
   */
  async initialSystemPromptForSession(
    session: Pick<Session, 'id' | 'source' | 'askUserQuestionEnabled' | 'outputPlugins'>,
    options?: { markInjected?: boolean; channel?: OutputPluginChannel }
  ): Promise<string | undefined> {
    if (session.source && NON_INTERACTIVE_SESSION_SOURCES.has(session.source)) return undefined;
    const globalState = await this.globalState();
    const plugins = this.registry.list();
    if (!plugins.length) return undefined;

    const effectiveChannel = this.resolveEffectiveChannel(session, undefined, { channel: options?.channel });
    const promptContext = this.promptContext();
    const markInjected = options?.markInjected !== false;
    let sessionMap = markInjected ? this.sessionPluginStates.get(session.id) : undefined;
    let markedInteractive = false;
    const blocks: string[] = [];
    for (const plugin of plugins) {
      const enabled = resolveOutputPluginEnabled(plugin.id, {
        defaultEnabled: plugin.defaultEnabled,
        globalConfig: globalState.config,
        sessionOverrides: session.outputPlugins,
        legacySessionAskEnabled: session.askUserQuestionEnabled
      });
      if (!enabled) continue;
      if (!isOutputPluginSupportedOnChannel(plugin, effectiveChannel)) {
        // 通道不支持该插件（如飞书通道不支持 GenUI）：不向模型注入语法说明，避免输出无法渲染的裸 DSL。
        continue;
      }
      if (markInjected) {
        if (!sessionMap) sessionMap = this.ensureSessionStateMap(session.id);
        sessionMap.set(plugin.id, 'enabled');
        if (plugin.capabilities.interactive) markedInteractive = true;
      }
      const guidance = resolvePluginPromptInstruction(plugin, promptContext).trim();
      if (guidance) blocks.push(guidance);
    }
    if (markInjected && markedInteractive) {
      this.setSessionReminderState(session.id, { turnsSinceActivePrompt: 0, baselineUsedTokens: 0 });
    }
    return blocks.length ? blocks.join('\n\n') : undefined;
  }

  /**
   * 按需向交互式会话注入所有已启用且受当前通道支持的插件协议指导（关闭或通道不支持的插件零语法 Token 消耗）。
   * 若跨端会话此前在 Web 端注入过仅 Web 插件（如 GenUI），切到飞书轮次时自动下发一次性通道护栏提醒，阻止模型输出裸 DSL。
   * 仅作用于实际提交给 Agent 的文本，不改变用户时间线展示内容。
   */
  async promptForSession(
    session: Pick<Session, 'id' | 'source' | 'askUserQuestionEnabled' | 'outputPlugins'>,
    prompt: string,
    origin?: string,
    context?: { taskId?: string; channel?: OutputPluginChannel }
  ): Promise<string> {
    if (session.source && NON_INTERACTIVE_SESSION_SOURCES.has(session.source)) return prompt;
    if (origin && NON_INTERACTIVE_TURN_ORIGINS.has(origin)) return prompt;

    await this.detectAndResetOnCompaction(session.id);

    const globalState = await this.globalState();
    const plugins = this.registry.list();
    if (!plugins.length) return prompt;

    const effectiveChannel = this.resolveEffectiveChannel(session, origin, context);
    const promptContext = this.promptContext();
    let sessionMap = this.sessionPluginStates.get(session.id);
    const prefixes: string[] = [];
    const enabledInteractivePlugins: OutputPluginDefinition[] = [];
    let injectedFullInteractive = false;

    for (const plugin of plugins) {
      const enabled = resolveOutputPluginEnabled(plugin.id, {
        defaultEnabled: plugin.defaultEnabled,
        globalConfig: globalState.config,
        sessionOverrides: session.outputPlugins,
        legacySessionAskEnabled: session.askUserQuestionEnabled
      });
      const supportedOnChannel = isOutputPluginSupportedOnChannel(plugin, effectiveChannel);
      const previous = sessionMap?.get(plugin.id);

      if (enabled && supportedOnChannel) {
        if (plugin.capabilities.interactive) {
          enabledInteractivePlugins.push(plugin);
        }
        if (previous === 'enabled') continue;
        if (!sessionMap) {
          sessionMap = this.ensureSessionStateMap(session.id);
        }
        sessionMap.set(plugin.id, 'enabled');
        const guidance = resolvePluginPromptInstruction(plugin, promptContext).trim();
        if (guidance) {
          prefixes.push(guidance);
          if (plugin.capabilities.interactive) injectedFullInteractive = true;
        }
      } else if (enabled && !supportedOnChannel) {
        // 当前通道不支持该插件（如飞书通道不支持 GenUI）：
        // - 若此前从未在 Web 注入过，保持静默零 Token 注入；
        // - 若此前在 Web 端已注入过该插件语法，切到飞书时发一次性通道护栏提醒，避免模型继续输出裸代码块。
        if (previous === 'enabled') {
          if (!sessionMap) sessionMap = this.ensureSessionStateMap(session.id);
          sessionMap.set(plugin.id, 'channel_suppressed');
          const notice = resolvePluginChannelUnsupportedNotice(plugin, effectiveChannel).trim();
          if (notice) prefixes.push(notice);
        }
      } else if (previous === 'enabled') {
        sessionMap!.set(plugin.id, 'disabled');
        const notice = resolvePluginDisabledNotice(plugin).trim();
        if (notice) prefixes.push(notice);
      } else if (previous === 'channel_suppressed') {
        sessionMap!.set(plugin.id, 'disabled');
      }
    }

    const latestUsedTokens = this.sessionContextUsage.get(session.id)?.lastUsed ?? 0;
    if (enabledInteractivePlugins.length) {
      if (injectedFullInteractive) {
        this.setSessionReminderState(session.id, {
          turnsSinceActivePrompt: 0,
          baselineUsedTokens: latestUsedTokens
        });
      } else {
        const current = this.sessionReminderState.get(session.id) ?? {
          turnsSinceActivePrompt: 0,
          baselineUsedTokens: latestUsedTokens
        };
        const nextTurns = current.turnsSinceActivePrompt + 1;
        const baselineUsedTokens = current.baselineUsedTokens > 0 ? current.baselineUsedTokens : latestUsedTokens;
        const tokenGrowth = baselineUsedTokens > 0 && latestUsedTokens > baselineUsedTokens
          ? latestUsedTokens - baselineUsedTokens
          : 0;
        const isOrchestrator = session.source === 'assistant-main' || isSessionOrchestratorActive(session);
        const isMainInjected = isOrchestrator && origin === 'injected';
        const turnThreshold = isMainInjected
          ? MAIN_INJECTED_REMINDER_TURN_INTERVAL
          : isOrchestrator
            ? MAIN_SESSION_REMINDER_TURN_INTERVAL
            : LONG_SESSION_REMINDER_TURN_INTERVAL;
        const tokenThreshold = isMainInjected
          ? MAIN_INJECTED_REMINDER_TOKEN_GROWTH
          : LONG_SESSION_REMINDER_TOKEN_GROWTH;

        if (nextTurns >= turnThreshold || tokenGrowth >= tokenThreshold) {
          const reminder = buildInteractivePluginsReminder(
            enabledInteractivePlugins,
            promptContext.askUserQuestionPromptMode
          );
          if (reminder) prefixes.push(reminder);
          this.setSessionReminderState(session.id, {
            turnsSinceActivePrompt: 0,
            baselineUsedTokens: latestUsedTokens
          });
        } else {
          this.setSessionReminderState(session.id, {
            turnsSinceActivePrompt: nextTurns,
            baselineUsedTokens
          });
        }
      }
    } else {
      this.sessionReminderState.delete(session.id);
    }

    if (!prefixes.length) return prompt;
    return `${prefixes.join('\n\n')}\n\n${prompt}`;
  }

  private setSessionReminderState(
    sessionId: string,
    state: { turnsSinceActivePrompt: number; baselineUsedTokens: number }
  ): void {
    this.sessionReminderState.set(sessionId, state);
    if (this.sessionReminderState.size > 5_000) {
      const oldest = this.sessionReminderState.keys().next().value;
      if (oldest) this.sessionReminderState.delete(oldest);
    }
  }

  private ensureSessionStateMap(sessionId: string): Map<string, 'enabled' | 'disabled' | 'channel_suppressed'> {
    const existing = this.sessionPluginStates.get(sessionId);
    if (existing) return existing;
    const created = new Map<string, 'enabled' | 'disabled' | 'channel_suppressed'>();
    this.sessionPluginStates.set(sessionId, created);
    if (this.sessionPluginStates.size > 5_000) {
      const oldest = this.sessionPluginStates.keys().next().value;
      if (oldest) this.sessionPluginStates.delete(oldest);
    }
    return created;
  }

  onInteraction(listener: OutputPluginInteractionListener): () => void {
    this.interactionListeners.add(listener);
    return () => {
      this.interactionListeners.delete(listener);
    };
  }

  async revokeSubmittedInteraction(
    pluginId: string,
    sessionId: string,
    instanceId: string
  ): Promise<boolean> {
    const canonicalId = normalizeOutputPluginId(pluginId);
    const trimmedSessionId = sessionId.trim();
    const trimmedInstanceId = instanceId.trim();
    if (!canonicalId || !trimmedSessionId || !trimmedInstanceId) return false;
    if (!this.options.channelMappings?.delete) return false;
    const channel = interactionMappingChannel(canonicalId);
    const key = interactionMappingKey(trimmedSessionId, trimmedInstanceId);
    const existing = await this.options.channelMappings.get(channel, key).catch(() => undefined);
    if (!existing) return false;
    await this.options.channelMappings.delete(channel, key);
    return true;
  }

  /**
   * 排队中的交互卡片任务被取消时，同步释放对应的 `channelMappings` 幂等锁，
   * 使原卡片可立即解锁并允许用户重新作答/确认，避免取消后再次提交触发 409 死锁。
   */
  async revokeSubmittedInteractionByTask(
    sessionId: string,
    task: Pick<TaskRecord, 'origin' | 'prompt'> | null | undefined
  ): Promise<boolean> {
    if (!task?.origin || !task.prompt) return false;
    const parsed = this.registry.parseInteractionEvent(task.origin, task.prompt);
    if (!parsed) return false;
    return this.revokeSubmittedInteraction(parsed.plugin.id, sessionId, parsed.instanceId);
  }

  private parseMappedPayload(canonicalId: string, raw: string): unknown | undefined {
    const plugin = this.registry.get(canonicalId);
    const parsed = plugin?.parseInteraction
      ? plugin.parseInteraction(raw)
      : canonicalId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID
        ? parseAskUserQuestionAnswer(raw)
        : canonicalId === BUILTIN_CONFIRM_ACTION_PLUGIN_ID
          ? parseConfirmActionInteraction(raw)
          : parseDeclarativeInteraction(raw);
    return parsed ?? undefined;
  }

  private resolveInteractionChannelPluginId(channel: string): string | undefined {
    if (channel === ASK_USER_QUESTION_ANSWERED_CHANNEL) {
      return BUILTIN_ASK_USER_QUESTION_PLUGIN_ID;
    }
    if (channel.startsWith(OUTPUT_PLUGIN_INTERACTION_CHANNEL_PREFIX)) {
      const rest = channel.slice(OUTPUT_PLUGIN_INTERACTION_CHANNEL_PREFIX.length);
      return rest ? normalizeOutputPluginId(rest) : undefined;
    }
    return undefined;
  }

  /**
   * 列出某会话下所有已持久化且有效的交互卡片响应记录（含不产生 task/气泡的「已跳过」终态）。
   * 供 Web 首屏加载与刷新恢复终态使用，自动过滤对应任务全部已取消/失败的残留非跳过记录。
   */
  async listSessionInteractions(sessionId: string): Promise<SessionOutputPluginInteractionRecord[]> {
    const trimmedSessionId = sessionId.trim();
    if (!trimmedSessionId) return [];

    const candidates = new Map<string, SessionOutputPluginInteractionRecord>();
    const prefix = `${trimmedSessionId}:`;

    if (this.options.channelMappings) {
      let rows: Array<{ channel: string; externalId: string; sessionId: string; extra?: string | null }> = [];
      if (this.options.channelMappings.listBySession) {
        rows = await this.options.channelMappings.listBySession(trimmedSessionId).catch(() => []);
      } else {
        const channels = new Set<string>([ASK_USER_QUESTION_ANSWERED_CHANNEL]);
        for (const plugin of this.registry.list()) {
          if (plugin.capabilities.interactive) {
            channels.add(interactionMappingChannel(plugin.id));
          }
        }
        const lists = await Promise.all([...channels].map(ch => this.options.channelMappings!.list(ch).catch(() => [])));
        rows = lists.flat().filter(row => row.sessionId === trimmedSessionId);
      }

      for (const row of rows) {
        if (row.sessionId !== trimmedSessionId || !row.extra) continue;
        const pluginId = this.resolveInteractionChannelPluginId(row.channel);
        if (!pluginId) continue;
        const payload = this.parseMappedPayload(pluginId, row.extra);
        if (!payload) continue;
        const plugin = this.registry.get(pluginId);
        const instanceId = plugin?.getInteractionInstanceId?.(payload)
          || (row.externalId.startsWith(prefix) ? row.externalId.slice(prefix.length) : '');
        if (!instanceId) continue;
        candidates.set(`${pluginId}:${instanceId}`, { pluginId, instanceId, payload });
      }
    } else {
      for (const [key, entry] of this.localSkippedInteractions.entries()) {
        if (key.includes(`:${trimmedSessionId}:`)) {
          candidates.set(`${entry.pluginId}:${entry.instanceId}`, entry);
        }
      }
    }

    if (!candidates.size) return [];

    const hasNonSkipped = [...candidates.values()].some(item => !(
      item.pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID
      && isAskUserQuestionSkipped(item.payload as AskUserQuestionAnswerPayload | undefined)
    ));
    let tasks: TaskRecord[] | undefined;
    if (hasNonSkipped && this.options.runtime?.getTasks) {
      tasks = await this.options.runtime.getTasks(trimmedSessionId).catch(() => []);
    }

    const result: SessionOutputPluginInteractionRecord[] = [];
    for (const item of candidates.values()) {
      const isSkippedAsk = item.pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID
        && isAskUserQuestionSkipped(item.payload as AskUserQuestionAnswerPayload | undefined);
      if (isSkippedAsk || !tasks) {
        result.push(item);
        continue;
      }
      const plugin = this.registry.get(item.pluginId);
      if (!plugin?.interactionOrigin || !plugin.parseInteraction || !plugin.getInteractionInstanceId) {
        result.push(item);
        continue;
      }
      let matchedCount = 0;
      let hasActive = false;
      for (const task of tasks) {
        if (task.origin !== plugin.interactionOrigin) continue;
        const parsed = plugin.parseInteraction(task.prompt);
        if (!parsed || plugin.getInteractionInstanceId(parsed) !== item.instanceId) continue;
        matchedCount += 1;
        if (task.status !== 'cancelled' && task.status !== 'failed') {
          hasActive = true;
          break;
        }
      }
      if (matchedCount === 0 || hasActive) {
        result.push(item);
      }
    }
    return result;
  }

  async getSubmittedInteraction(
    pluginId: string,
    sessionId: string,
    instanceId: string,
    preloadedTasks?: TaskRecord[]
  ): Promise<unknown | undefined> {
    const canonicalId = normalizeOutputPluginId(pluginId);
    const plugin = this.registry.get(canonicalId);
    const channel = interactionMappingChannel(canonicalId);
    const key = interactionMappingKey(sessionId, instanceId);

    let mappedPayload: unknown | undefined;
    if (this.options.channelMappings) {
      const mapping = await this.options.channelMappings.get(channel, key);
      if (mapping?.extra) {
        mappedPayload = this.parseMappedPayload(canonicalId, mapping.extra);
      }
    } else {
      mappedPayload = this.localSkippedInteractions.get(`${canonicalId}:${key}`)?.payload;
    }

    // 「已跳过」终态本身绝不创建 runtime task：不能被此前可能已取消/失败的旧排队任务误判失效并清理。
    if (
      canonicalId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID
      && isAskUserQuestionSkipped(mappedPayload as AskUserQuestionAnswerPayload | undefined)
    ) {
      return mappedPayload;
    }

    if (this.options.runtime?.getTasks && plugin?.interactionOrigin && plugin.parseInteraction && plugin.getInteractionInstanceId) {
      const tasks = preloadedTasks ?? await this.options.runtime.getTasks(sessionId).catch(() => []);
      let matchedCount = 0;
      for (let i = tasks.length - 1; i >= 0; i--) {
        const task = tasks[i]!;
        if (task.origin !== plugin.interactionOrigin) continue;
        const parsed = plugin.parseInteraction(task.prompt);
        if (!parsed || plugin.getInteractionInstanceId(parsed) !== instanceId) continue;
        matchedCount += 1;
        if (task.status !== 'cancelled' && task.status !== 'failed') {
          return parsed;
        }
      }
      // 存在该卡片的提交任务且全部已取消或失败（例如在队列中被取消、或会话 stop/清空队列）：
      // 清理残留幂等映射并返回 undefined，保证卡片解锁无死锁。
      if (matchedCount > 0) {
        if (mappedPayload && this.options.channelMappings?.delete) {
          await this.options.channelMappings.delete(channel, key).catch(() => undefined);
        }
        return undefined;
      }
    }

    return mappedPayload ?? undefined;
  }

  private buildPayload(
    plugin: OutputPluginDefinition,
    input: SubmitOutputPluginInteractionInput,
    instanceId: string
  ): {
    payload: unknown;
    serializedPrompt: string;
    agentPrompt: string;
    origin: string;
    defaultClientMessageId: string;
    skipDispatch?: boolean;
  } {
    if (!plugin.capabilities.interactive || !plugin.interactionOrigin || !plugin.serializeInteraction || !plugin.formatInteractionForAgent) {
      throw new RuntimeError('OUTPUT_PLUGIN_NOT_INTERACTIVE', `插件「${plugin.name}」为只读展示卡，不支持交互提交`, 400);
    }

    if (input.skip && plugin.id !== BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) {
      throw new RuntimeError('OUTPUT_PLUGIN_SKIP_UNSUPPORTED', `插件「${plugin.name}」暂不支持跳过关闭操作`, 400);
    }

    if (plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) {
      const responderName = input.responderName?.trim() || undefined;
      const responderSessionId = input.responderSessionId?.trim() || undefined;
      const answeredBy = input.actedBy?.trim() || responderName;
      if (input.skip) {
        const payload: AskUserQuestionAnswerPayload = {
          version: 1,
          questionId: instanceId,
          ...(input.title?.trim() ? { title: input.title.trim() } : {}),
          status: 'skipped',
          skipped: true,
          source: input.source,
          ...(answeredBy ? { answeredBy } : {}),
          ...(responderName ? { responderName } : {}),
          ...(responderSessionId ? { responderSessionId } : {}),
          answeredAt: now(),
          answers: []
        };
        return {
          payload,
          serializedPrompt: plugin.serializeInteraction(payload),
          agentPrompt: '',
          origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
          defaultClientMessageId: `askq:${input.sessionId.trim()}:${instanceId}`,
          skipDispatch: true
        };
      }
      const rawAnswers = input.answers ?? [];
      const normalizedAnswers: AskUserQuestionAnswerItem[] = rawAnswers.map(item => {
        const otherText = item.otherText?.trim() || undefined;
        return {
          questionId: item.questionId.trim(),
          prompt: item.prompt.trim(),
          selectedValues: item.selectedValues.map(value => value.trim()).filter(Boolean),
          selectedLabels: item.selectedLabels.map(label => label.trim()).filter(Boolean),
          ...(otherText ? { otherText } : {})
        };
      });
      const hasAnyAnswer = normalizedAnswers.some(
        item => item.selectedValues.length > 0 || item.selectedLabels.length > 0 || Boolean(item.otherText)
      );
      if (!normalizedAnswers.length || !hasAnyAnswer) {
        throw new RuntimeError('EMPTY_ASK_USER_QUESTION_ANSWER', '请至少选择或填写一项回答后再提交', 400);
      }
      const payload: AskUserQuestionAnswerPayload = {
        version: 1,
        questionId: instanceId,
        ...(input.title?.trim() ? { title: input.title.trim() } : {}),
        source: input.source,
        ...(answeredBy ? { answeredBy } : {}),
        ...(responderName ? { responderName } : {}),
        ...(responderSessionId ? { responderSessionId } : {}),
        answeredAt: now(),
        answers: normalizedAnswers
      };
      return {
        payload,
        serializedPrompt: plugin.serializeInteraction(payload),
        agentPrompt: plugin.formatInteractionForAgent(payload),
        origin: ASK_USER_QUESTION_ANSWER_ORIGIN,
        defaultClientMessageId: `askq:${input.sessionId.trim()}:${instanceId}`
      };
    }

    if (plugin.id === BUILTIN_CONFIRM_ACTION_PLUGIN_ID) {
      const rawDecision = input.decision
        ?? (input.actionValue === 'confirm' || input.actionValue === 'approve'
          ? 'confirm'
          : input.actionValue === 'cancel' || input.actionValue === 'reject'
            ? 'cancel'
            : undefined);
      if (!rawDecision) {
        throw new RuntimeError('INVALID_CONFIRM_ACTION_DECISION', '请选择确认执行或取消操作', 400);
      }
      const decisionLabel = input.decisionLabel?.trim()
        || input.actionLabel?.trim()
        || (rawDecision === 'confirm' ? '确认执行' : '取消');
      const comment = (input.comment ?? input.note)?.trim() || undefined;
      const responderName = input.responderName?.trim() || undefined;
      const responderSessionId = input.responderSessionId?.trim() || undefined;
      const decidedBy = input.actedBy?.trim() || responderName;
      const payload: ConfirmActionInteractionPayload = {
        version: 1,
        pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
        actionId: instanceId,
        ...(input.title?.trim() ? { title: input.title.trim() } : {}),
        ...(input.risk ? { risk: input.risk } : {}),
        decision: rawDecision,
        decisionLabel,
        ...(comment ? { comment } : {}),
        source: input.source,
        ...(decidedBy ? { decidedBy } : {}),
        ...(responderName ? { responderName } : {}),
        ...(responderSessionId ? { responderSessionId } : {}),
        decidedAt: now()
      };
      return {
        payload,
        serializedPrompt: plugin.serializeInteraction(payload),
        agentPrompt: plugin.formatInteractionForAgent(payload),
        origin: CONFIRM_ACTION_INTERACTION_ORIGIN,
        defaultClientMessageId: `confirm:${input.sessionId.trim()}:${instanceId}`
      };
    }

    // 声明式交互插件（action-card / form-card）
    const actionValue = input.actionValue?.trim() || undefined;
    const actionLabel = input.actionLabel?.trim() || actionValue;
    const note = input.note?.trim() || undefined;
    const fields = (input.fields ?? []).map(field => ({
      name: field.name.trim(),
      label: field.label.trim(),
      value: field.value.trim(),
      ...(field.displayValue?.trim() ? { displayValue: field.displayValue.trim() } : {})
    })).filter(field => Boolean(field.name && (field.value || field.displayValue)));

    if (!actionValue && !fields.length && !note) {
      throw new RuntimeError('EMPTY_OUTPUT_PLUGIN_INTERACTION', '请先选择操作或填写表单内容后再提交', 400);
    }

    const responderName = input.responderName?.trim() || undefined;
    const responderSessionId = input.responderSessionId?.trim() || undefined;
    const actedBy = input.actedBy?.trim() || responderName;
    const payload: DeclarativeOutputPluginInteractionPayload = {
      version: 1,
      pluginId: plugin.id,
      pluginName: plugin.name,
      instanceId,
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      source: input.source,
      ...(actedBy ? { actedBy } : {}),
      ...(responderName ? { responderName } : {}),
      ...(responderSessionId ? { responderSessionId } : {}),
      actedAt: now(),
      ...(actionValue ? { actionValue } : {}),
      ...(actionLabel ? { actionLabel } : {}),
      fields,
      ...(note ? { note } : {})
    };
    return {
      payload,
      serializedPrompt: plugin.serializeInteraction(payload),
      agentPrompt: plugin.formatInteractionForAgent(payload),
      origin: plugin.interactionOrigin,
      defaultClientMessageId: `outp:${plugin.id}:${input.sessionId.trim()}:${instanceId}`
    };
  }

  /**
   * 决策收件箱「聚合作答」：一次性锁定多张卡片并只派发 1 轮主会话处理。
   * - 每张卡片仍按原插件规则构建并落盘幂等映射（原对话流卡片随即变为已答态，飞书侧同步锁卡）；
   * - 已在其他端答过的卡片归入 alreadySubmitted 跳过，绝不整批报错丢草稿；
   * - 时间线只新增 1 条可读的「已拍板 N 项」回显，发给 Agent 的文本带上每张卡的显式 ID 锚定。
   */
  async submitBatch(input: {
    sessionId: string;
    items: BatchInteractionItemInput[];
    note?: string;
    source?: OutputPluginInteractionSource;
    mode?: 'queue' | 'interrupt';
    clientMessageId?: string;
  }): Promise<BatchInteractionResult> {
    const sessionId = input.sessionId.trim();
    if (!sessionId) throw new RuntimeError('INVALID_OUTPUT_PLUGIN_INTERACTION', 'sessionId 不能为空', 400);
    if (!input.items.length) throw new RuntimeError('EMPTY_BATCH_INTERACTION', '请至少选择一张已填写的卡片', 400);
    if (input.items.length > 20) throw new RuntimeError('BATCH_INTERACTION_TOO_LARGE', '单次聚合作答最多 20 张卡片', 400);
    if (this.options.runtime) {
      const session = await this.options.runtime.getSession(sessionId);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
      if (session.archivedAt) throw new RuntimeError('SESSION_ARCHIVED', '会话已归档，无法提交交互操作', 409);
    }
    const source = input.source ?? 'web';
    const batchId = makeId('batch');
    const alreadySubmitted: BatchInteractionResult['alreadySubmitted'] = [];
    const prepared: Array<{
      canonicalId: string;
      plugin: OutputPluginDefinition;
      instanceId: string;
      title?: string;
      lockKey: string;
      built: BuiltInteractionPayload;
    }> = [];
    const seen = new Set<string>();
    const candidates: Array<{
      item: BatchInteractionItemInput;
      canonicalId: string;
      plugin: OutputPluginDefinition;
      instanceId: string;
      lockKey: string;
    }> = [];
    for (const item of input.items) {
      const canonicalId = normalizeOutputPluginId(item.pluginId);
      const instanceId = item.instanceId.trim();
      if (!canonicalId || !instanceId) continue;
      const dedupeKey = `${canonicalId}:${instanceId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const plugin = this.registry.get(canonicalId);
      if (!plugin) throw new RuntimeError('OUTPUT_PLUGIN_NOT_FOUND', `未找到交互插件：${canonicalId}`, 404);
      const lockKey = `${canonicalId}:${interactionMappingKey(sessionId, instanceId)}`;
      if (this.inFlightInteractions.has(lockKey)) {
        alreadySubmitted.push({ pluginId: canonicalId, instanceId, ...(item.title ? { title: item.title } : {}) });
        continue;
      }
      candidates.push({ item, canonicalId, plugin, instanceId, lockKey });
    }
    if (!candidates.length) return { batchId, submitted: [], alreadySubmitted };

    // 整批只查一次会话任务列表，并并发检查各卡片的幂等映射，避免 N 张卡产生 N 次串行 DB 扫描。
    const preloadedTasks = this.options.runtime?.getTasks
      ? await this.options.runtime.getTasks(sessionId).catch(() => [])
      : undefined;
    const existingList = await Promise.all(
      candidates.map(candidate => this.getSubmittedInteraction(
        candidate.canonicalId,
        sessionId,
        candidate.instanceId,
        preloadedTasks
      ))
    );
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index]!;
      const existing = existingList[index];
      if (existing) {
        alreadySubmitted.push({
          pluginId: candidate.canonicalId,
          instanceId: candidate.instanceId,
          ...(candidate.item.title ? { title: candidate.item.title } : {})
        });
        continue;
      }
      const { item, canonicalId, plugin, instanceId, lockKey } = candidate;
      const built = this.buildPayload(plugin, {
        pluginId: canonicalId,
        sessionId,
        instanceId,
        source,
        ...(item.title ? { title: item.title } : {}),
        ...(item.answers ? { answers: item.answers } : {}),
        ...(item.decision ? { decision: item.decision } : {}),
        ...(item.decisionLabel ? { decisionLabel: item.decisionLabel } : {}),
        ...(item.risk ? { risk: item.risk } : {}),
        ...(item.comment ? { comment: item.comment } : {}),
        ...(item.actionValue ? { actionValue: item.actionValue } : {}),
        ...(item.actionLabel ? { actionLabel: item.actionLabel } : {}),
        ...(item.note ? { note: item.note } : {})
      }, instanceId);
      prepared.push({ canonicalId, plugin, instanceId, ...(item.title ? { title: item.title } : {}), lockKey, built });
    }
    if (!prepared.length) return { batchId, submitted: [], alreadySubmitted };

    for (const entry of prepared) this.inFlightInteractions.add(entry.lockKey);
    try {
      const submitted = prepared.map(entry => ({
        pluginId: entry.canonicalId,
        instanceId: entry.instanceId,
        ...(entry.title ? { title: entry.title } : {}),
        summary: describeInteractionPayload(entry.canonicalId, entry.built.payload)
      }));
      const note = input.note?.trim() || undefined;
      const visible = formatBatchVisiblePrompt(submitted, note);
      const agentPrompt = formatBatchAgentPrompt(prepared.map(entry => ({
        pluginId: entry.canonicalId,
        instanceId: entry.instanceId,
        title: entry.title,
        agentText: entry.built.agentPrompt
      })), note);
      if (!this.options.runtime) throw new RuntimeError('RUNTIME_UNAVAILABLE', 'AgentDock runtime 尚未就绪', 503);
      const clientMessageId = input.clientMessageId?.trim()
        || `batch:${sessionId}:${prepared.map(entry => entry.instanceId).sort().join(',')}`.slice(0, 200);
      const task = await this.options.runtime.dispatch(
        sessionId,
        visible,
        input.mode ?? 'queue',
        agentPrompt,
        undefined,
        BATCH_INTERACTION_ORIGIN,
        clientMessageId
      );
      if (this.options.channelMappings) {
        const savedAt = now();
        await Promise.all(prepared.map(entry => {
          const key = interactionMappingKey(sessionId, entry.instanceId);
          const channel = interactionMappingChannel(entry.canonicalId);
          return this.options.channelMappings!.save({
            id: `${channel}:${key}`,
            channel,
            externalId: key,
            sessionId,
            extra: entry.built.serializedPrompt,
            createdAt: savedAt
          });
        }));
      }
      if (this.interactionListeners.size > 0) {
        await Promise.allSettled(
          prepared.flatMap(entry =>
            [...this.interactionListeners].map(listener => Promise.resolve().then(() => listener({
              pluginId: entry.canonicalId,
              instanceId: entry.instanceId,
              sessionId,
              source,
              payload: entry.built.payload
            })))
          )
        );
      }
      return { batchId, submitted, alreadySubmitted, task };
    } finally {
      for (const entry of prepared) this.inFlightInteractions.delete(entry.lockKey);
    }
  }

  async submitInteraction(input: SubmitOutputPluginInteractionInput): Promise<SubmitOutputPluginInteractionResult> {
    const canonicalId = normalizeOutputPluginId(input.pluginId);
    const sessionId = input.sessionId.trim();
    const instanceId = input.instanceId.trim();
    if (!canonicalId || !sessionId || !instanceId) {
      throw new RuntimeError('INVALID_OUTPUT_PLUGIN_INTERACTION', 'pluginId、sessionId 和 instanceId 不能为空', 400);
    }

    const plugin = this.registry.get(canonicalId);
    if (!plugin) {
      throw new RuntimeError('OUTPUT_PLUGIN_NOT_FOUND', `未找到交互插件：${canonicalId}`, 404);
    }

    const prepared = this.buildPayload(plugin, input, instanceId);

    if (this.options.runtime) {
      const session = await this.options.runtime.getSession(sessionId);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
      if (session.archivedAt) throw new RuntimeError('SESSION_ARCHIVED', '会话已归档，无法提交交互操作', 409);
    }

    const key = interactionMappingKey(sessionId, instanceId);
    const lockKey = `${canonicalId}:${key}`;
    if (this.inFlightInteractions.has(lockKey)) {
      throw new RuntimeError(
        canonicalId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID ? 'ASK_USER_QUESTION_IN_FLIGHT' : 'OUTPUT_PLUGIN_IN_FLIGHT',
        '该交互卡片正在提交中，请勿重复操作',
        409
      );
    }
    this.inFlightInteractions.add(lockKey);

    try {
      const existing = await this.getSubmittedInteraction(canonicalId, sessionId, instanceId);
      if (existing) {
        return {
          status: 'already_submitted',
          pluginId: canonicalId,
          instanceId,
          existing
        };
      }

      const clientMessageId = input.clientMessageId?.trim() || prepared.defaultClientMessageId;
      let task: unknown;
      if (!prepared.skipDispatch) {
        if (input.dispatchTurn) {
          task = await input.dispatchTurn({
            prompt: prepared.serializedPrompt,
            agentPrompt: prepared.agentPrompt,
            origin: prepared.origin,
            clientMessageId,
            payload: prepared.payload
          });
        } else if (this.options.runtime) {
          task = await this.options.runtime.dispatch(
            sessionId,
            prepared.serializedPrompt,
            input.mode ?? 'queue',
            prepared.agentPrompt,
            undefined,
            prepared.origin,
            clientMessageId
          );
        } else {
          throw new RuntimeError('RUNTIME_UNAVAILABLE', 'AgentDock runtime 尚未就绪', 503);
        }
      }

      if (this.options.channelMappings) {
        const channel = interactionMappingChannel(canonicalId);
        await this.options.channelMappings.save({
          id: `${channel}:${key}`,
          channel,
          externalId: key,
          sessionId,
          extra: prepared.serializedPrompt,
          createdAt: now()
        });
      } else if (prepared.skipDispatch) {
        this.localSkippedInteractions.set(`${canonicalId}:${key}`, {
          pluginId: canonicalId,
          instanceId,
          payload: prepared.payload
        });
      }

      await Promise.allSettled(
        [...this.interactionListeners].map(listener => Promise.resolve(listener({
          pluginId: canonicalId,
          instanceId,
          sessionId,
          source: input.source,
          payload: prepared.payload
        })))
      );

      return {
        status: 'submitted',
        pluginId: canonicalId,
        instanceId,
        payload: prepared.payload,
        ...(task !== undefined ? { task } : {})
      };
    } finally {
      this.inFlightInteractions.delete(lockKey);
    }
  }
}

function describeInteractionPayload(pluginId: string, payload: unknown): string {
  if (pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID) {
    const answers = (payload as AskUserQuestionAnswerPayload).answers ?? [];
    return answers.map(item => {
      const parts = [...item.selectedLabels];
      if (item.otherText) parts.push(item.otherText);
      return parts.join('、');
    }).filter(Boolean).join('；');
  }
  if (pluginId === BUILTIN_CONFIRM_ACTION_PLUGIN_ID) {
    const confirm = payload as ConfirmActionInteractionPayload;
    return `${confirm.decisionLabel}${confirm.comment ? `（${confirm.comment}）` : ''}`;
  }
  const declarative = payload as DeclarativeOutputPluginInteractionPayload;
  const fields = (declarative.fields ?? []).map(field => `${field.label}：${field.displayValue ?? field.value}`);
  return [declarative.actionLabel, ...fields, declarative.note].filter(Boolean).join('；');
}

/** 时间线可见文本：一条紧凑的「已拍板 N 项」回显，兼容所有渠道（纯 Markdown）。 */
export function formatBatchVisiblePrompt(
  items: Array<{ title?: string; summary: string }>,
  note?: string
): string {
  const lines = items.map(item => `- **${(item.title ?? '').trim() || '待拍板卡片'}**：${item.summary || '已作答'}`);
  return [
    `已拍板 ${items.length} 项 · 合并为 1 轮`,
    '',
    ...lines,
    ...(note ? ['', `> ${note.replace(/\n/g, '\n> ')}`] : [])
  ].join('\n');
}

/** 发给 Agent 的文本：自然语言 + 显式卡片 ID 锚定，零协议幻觉。 */
export function formatBatchAgentPrompt(
  items: Array<{ pluginId: string; instanceId: string; title?: string; agentText: string }>,
  note?: string
): string {
  const blocks = items.map((item, index) => [
    `### ${index + 1}. [${item.pluginId} · id=${item.instanceId}]「${(item.title ?? '').trim() || item.instanceId}」`,
    item.agentText.trim()
  ].join('\n'));
  return [
    `用户已在「决策收件箱」一次性答复了以下 ${items.length} 张待拍板卡片。请合并吸收全部决定、一次性统筹推进，无需逐项二次确认：`,
    '',
    blocks.join('\n\n'),
    ...(note ? ['', `用户统一补充说明：${note}`] : [])
  ].join('\n');
}

export function registerOutputPluginRoutes(app: FastifyInstance, service: OutputPluginService): void {
  app.get('/api/output-plugins', async () => service.catalog());
  app.put('/api/output-plugins/config', async request => service.saveGlobalConfig(request.body));
  app.post('/api/output-plugins/reload', async () => service.reloadAndCatalog());

  app.get<{ Params: { id: string } }>(
    '/api/sessions/:id/output-plugins/interactions',
    async request => ({
      items: await service.listSessionInteractions(request.params.id)
    })
  );

  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/output-plugins/batch-interact',
    async (request, reply) => {
      const parsed = batchInteractBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new RuntimeError(
          'INVALID_OUTPUT_PLUGIN_INTERACTION',
          `聚合作答参数不合法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'body'} ${issue.message}`).join('；')}`,
          400
        );
      }
      const result = await service.submitBatch({
        sessionId: request.params.id,
        items: parsed.data.items,
        ...(parsed.data.note ? { note: parsed.data.note } : {}),
        ...(parsed.data.mode ? { mode: parsed.data.mode } : {}),
        ...(parsed.data.clientMessageId ? { clientMessageId: parsed.data.clientMessageId } : {}),
        source: parsed.data.source ?? 'web'
      });
      return reply.code(result.submitted.length ? 202 : 200).send(result);
    }
  );

  app.post<{ Params: { id: string; pluginId: string } }>(
    '/api/sessions/:id/output-plugins/:pluginId/interact',
    async (request, reply) => {
      const parsed = webInteractBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new RuntimeError(
          'INVALID_OUTPUT_PLUGIN_INTERACTION',
          `交互提交参数不合法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'body'} ${issue.message}`).join('；')}`,
          400
        );
      }
      const instanceId = parsed.data.instanceId ?? parsed.data.questionId ?? parsed.data.actionId;
      if (!instanceId) {
        throw new RuntimeError('INVALID_OUTPUT_PLUGIN_INTERACTION', 'instanceId 不能为空', 400);
      }
      const result = await service.submitInteraction({
        pluginId: decodeURIComponent(request.params.pluginId),
        sessionId: request.params.id,
        instanceId,
        title: parsed.data.title,
        source: parsed.data.source ?? 'web',
        actedBy: parsed.data.actedBy,
        responderName: parsed.data.responderName,
        responderSessionId: parsed.data.responderSessionId,
        answers: parsed.data.answers,
        skip: parsed.data.skip,
        decision: parsed.data.decision,
        decisionLabel: parsed.data.decisionLabel,
        risk: parsed.data.risk,
        comment: parsed.data.comment,
        actionValue: parsed.data.actionValue,
        actionLabel: parsed.data.actionLabel,
        fields: parsed.data.fields,
        note: parsed.data.note,
        mode: parsed.data.mode,
        clientMessageId: parsed.data.clientMessageId
      });

      if (result.status === 'already_submitted') {
        const alreadySkipped = result.pluginId === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID
          && isAskUserQuestionSkipped(result.existing as AskUserQuestionAnswerPayload | undefined);
        return reply.code(409).send({
          error: {
            code: 'OUTPUT_PLUGIN_ALREADY_SUBMITTED',
            message: alreadySkipped ? '该询问卡片已跳过，无需重复操作' : '该交互卡片已完成响应，无需重复提交'
          },
          alreadySubmitted: true,
          alreadyAnswered: true,
          existing: result.existing
        });
      }

      if (parsed.data.skip) {
        return reply.code(200).send({
          accepted: true,
          skipped: true,
          pluginId: result.pluginId,
          instanceId: result.instanceId,
          payload: result.payload
        });
      }

      return reply.code(202).send({
        accepted: true,
        pluginId: result.pluginId,
        instanceId: result.instanceId,
        payload: result.payload,
        task: result.task
      });
    }
  );
}
