import type Database from 'better-sqlite3';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { configureWalDatabase, openDatabase, type NativeBindingFallback } from './native.js';
import { createUsageRepository } from './usage.js';
import { createBoardRepository } from './boards.js';
import { createTaskRecoveryRepository } from './task-recoveries.js';
import { createSessionTurnsStore } from './session-turns.js';
import {
  agentWarningPrefix,
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  DEFAULT_EXECUTION_ENGINE,
  isAgentStreamErrorText,
  isExecutionEngineId,
  isPollutedAgentTitle,
  isSessionOrchestratorMode,
  mergeSessionOutputPluginsPatch,
  normalizeSessionOutputPlugins,
  resolveEngineCapabilities,
  type AgentConfig,
  type AgentEvent,
  type ProjectRecord,
  type ProjectSummaryRecord,
  type RepositoryBundle,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type Session,
  type SessionEngineMeta,
  type SessionOrchestratorMode,
  type TaskRecord,
  type TimelineEventsPage,
  type TimelinePageOptions
} from '@agent-dock/agent-dock-shared';
import { agentConfigs, channelMappings, configs, errors, events, machines, permissionRequests, projects, projectSummaries, scheduleRuns, schedules, sessions, taskRecoveries, tasks, toolCalls, turnUsage } from './schema.js';
export * from './native.js';
export * from './schema.js';
export { computeTps, normalizeUsageDateBound } from './usage.js';

type EventRow = { id: string; session_id: string; sequence: number; type: AgentEvent['type']; timestamp: string; data: string; raw?: string | null };

const FALLBACK_TIMELINE_TAIL_ROWS = 2_000;

const iterateEvents = (sqlite: Database.Database, sessionId: string, afterSequence: number): Iterable<EventRow> =>
  sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data, raw FROM events WHERE session_id = ? AND sequence > ? ORDER BY sequence')
    .iterate(sessionId, afterSequence) as Iterable<EventRow>;

const iterateTimelineEvents = (sqlite: Database.Database, sessionId: string, afterSequence: number): Iterable<EventRow> =>
  sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data FROM events WHERE session_id = ? AND sequence > ? ORDER BY sequence')
    .iterate(sessionId, afterSequence) as Iterable<EventRow>;

const isStandaloneAssistantText = (text: string): boolean => {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return agentWarningPrefix.test(trimmed) || isAgentStreamErrorText(text);
};

/**
 * 判断流式文本/思考事件是否携带了除 `text`/`role` 之外的扩展元数据
 * （例如 #160 的 `systemNotice: 'unmanaged_background'`、`taskId`、`origin` 等）。
 * 携带扩展元数据的事件不与普通流式分片跨界合并，避免静默丢失字段或污染相邻消息。
 */
const hasExtraStreamingMetadata = (data: Record<string, unknown>): boolean => {
  for (const key of Object.keys(data)) {
    if (key !== 'text' && key !== 'role' && data[key] !== undefined) {
      return true;
    }
  }
  return false;
};

/** 逐行解析成事件。惰性求值，调用方可以边读边用（回放、导出），不必先物化整段历史。 */
function* parseEvents(rows: Iterable<EventRow>): Generator<AgentEvent> {
  for (const row of rows) {
    yield { id: row.id, sessionId: row.session_id, sequence: row.sequence, type: row.type, timestamp: row.timestamp, data: JSON.parse(row.data), raw: row.raw ?? undefined };
  }
}

/**
 * 流式分片的合并。ACP 把正文和思考都按 chunk 推：一句「平台 AI 已就绪。」会拆成六条事件，
 * 历史会话里这种两三字的事件能到百万条。逐行迭代并合并连续片段，避免先把完整结果放进内存。
 *
 * `mergeText` 决定正文是否一起合并：主时间线（listCompacted）保持只合 thinking —— 它那边的
 * 客户端自己折 text；按轮取事件（listCompactedRange）要的是能直接看的一轮，连正文一起合。
 *
 * role 必须参与判定，且 `role:'user'` 一律不并：那是轮次锚点，被并进正文就再也切不回轮次。
 * 合并时新建 data 对象，不改调用方可能正持有的对象。
 *
 * `maxBytes` 是累计原始字节的预算：一轮若塞满整页 HTML 的 tool_result，单轮就能有几 MB
 * （实测最重的一轮 860 段 / 9.5 MB），光靠行数限不住。规则是「加进下一行会超预算就停」，
 * 所以结果不会超过预算加最大的一行——行是原子的，绝不会把一条事件截成半截；且第一行无论
 * 多大都收，否则超大行会让调用方按 nextAfter 续读时原地打转。
 */
function mergeStreamingSegments(
  rows: Iterable<EventRow>,
  mergeText: boolean,
  maxBytes?: number,
  options?: { includeRaw?: boolean; preserveStandaloneAssistantText?: boolean; transformText?: (text: string) => string }
): AgentEvent[] {
  const includeRaw = options?.includeRaw ?? true;
  const preserveStandaloneAssistantText = options?.preserveStandaloneAssistantText ?? false;
  const transformText = options?.transformText;
  const result: AgentEvent[] = [];
  let pending: AgentEvent<Record<string, unknown>> | undefined;
  let textParts: string[] = [];
  let bytes = 0;
  const flush = () => {
    if (!pending) return;
    const joined = textParts.join('');
    result.push({ ...pending, data: { ...pending.data, text: transformText ? transformText(joined) : joined } });
    pending = undefined;
    textParts = [];
  };
  for (const row of rows) {
    if (maxBytes !== undefined && (result.length || pending) && bytes + row.data.length > maxBytes) {
      flush();
      break;
    }
    bytes += row.data.length;
    const event: AgentEvent<Record<string, unknown>> = {
      id: row.id,
      sessionId: row.session_id,
      sequence: row.sequence,
      type: row.type,
      timestamp: row.timestamp,
      data: JSON.parse(row.data),
      ...(includeRaw && row.raw ? { raw: row.raw } : {})
    };
    const role = event.data.role ?? 'assistant';
    const isAssistantText = event.type === 'text' && role !== 'user';
    const rawTextValue = typeof event.data.text === 'string' ? event.data.text : undefined;
    const hasExtraMeta = hasExtraStreamingMetadata(event.data);
    const mergeable = rawTextValue !== undefined
      && !hasExtraMeta
      && (
        event.type === 'thinking'
        || (
          mergeText
          && isAssistantText
          && (!preserveStandaloneAssistantText || !isStandaloneAssistantText(rawTextValue))
        )
      );
    if (mergeable) {
      if (pending && (pending.type !== event.type || (pending.data.role ?? 'assistant') !== role)) flush();
      if (!pending) pending = event;
      else { pending.sequence = event.sequence; pending.timestamp = event.timestamp; }
      // 逐片先做 transformText（如分享脱敏），防止相邻无换行分片拼接破坏行首锚点（如 `^\[文件\]`）。
      textParts.push(transformText ? transformText(rawTextValue) : rawTextValue);
    } else {
      flush();
      if (transformText && rawTextValue !== undefined) {
        const transformed = transformText(rawTextValue);
        result.push(transformed === rawTextValue ? event : { ...event, data: { ...event.data, text: transformed } });
      } else {
        result.push(event);
      }
    }
  }
  flush();
  return result;
}

export function createRepositories(filename: string, options: { nativeFallback?: NativeBindingFallback } = {}): RepositoryBundle {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const sqlite = openDatabase(filename, options.nativeFallback ? { fallback: options.nativeFallback } : {});
  configureWalDatabase(sqlite, filename);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS agent_configs (id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, name TEXT NOT NULL, metadata TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, machine_id TEXT, name TEXT NOT NULL, cwd TEXT NOT NULL, description TEXT, default_agent_id TEXT, auto_summarize INTEGER DEFAULT 0, pinned_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS project_summaries (project_id TEXT PRIMARY KEY, cwd TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'idle', source TEXT NOT NULL DEFAULT 'heuristic', model_used TEXT, watermark_task_updated_at TEXT, git_head_sha TEXT, summary_json TEXT NOT NULL, error TEXT, generated_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, state TEXT NOT NULL, interrupt_intent TEXT, cwd TEXT NOT NULL, model TEXT, reasoning_effort TEXT, fast_mode INTEGER, system_prompt TEXT, permission_mode TEXT DEFAULT 'full-trust', source TEXT, source_id TEXT, ssh_host TEXT, archived_at TEXT, protocol TEXT, engine TEXT DEFAULT 'acpx', engine_meta TEXT, last_message_at TEXT, custom_title TEXT, agent_title TEXT, pinned_at TEXT, ask_user_question_enabled INTEGER, output_plugins TEXT, orchestrator_mode TEXT, orchestration_depth INTEGER NOT NULL DEFAULT 0, orchestrator_max_depth INTEGER, run_id TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL, sent_prompt TEXT, final_text TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS tasks_session_created ON tasks(session_id, created_at);
    CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, sequence INTEGER NOT NULL, type TEXT NOT NULL, timestamp TEXT NOT NULL, data TEXT NOT NULL, raw TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS events_session_seq ON events(session_id, sequence);
    CREATE INDEX IF NOT EXISTS events_session_type_seq ON events(session_id, type, sequence);
    CREATE TABLE IF NOT EXISTS tool_calls (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS tool_calls_session ON tool_calls(session_id);
    CREATE TABLE IF NOT EXISTS permission_requests (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS permission_requests_session ON permission_requests(session_id);
    CREATE TABLE IF NOT EXISTS errors (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message TEXT NOT NULL, details TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS errors_session ON errors(session_id);
    CREATE TABLE IF NOT EXISTS channel_mappings (id TEXT PRIMARY KEY, channel TEXT NOT NULL, external_id TEXT NOT NULL, session_id TEXT NOT NULL, extra TEXT, created_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS channel_external ON channel_mappings(channel, external_id);
    CREATE INDEX IF NOT EXISTS channel_mappings_session ON channel_mappings(session_id);
    CREATE TABLE IF NOT EXISTS configs (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, name TEXT NOT NULL, session_id TEXT, delivery TEXT NOT NULL, session_template TEXT, cron TEXT, run_at TEXT, timezone TEXT NOT NULL, prompt TEXT NOT NULL, enabled INTEGER NOT NULL, next_run_at TEXT, last_run_at TEXT, last_status TEXT, run_count INTEGER NOT NULL DEFAULT 0, created_by_session_id TEXT, extra TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS schedules_due ON schedules(enabled, next_run_at);
    CREATE TABLE IF NOT EXISTS schedule_runs (id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, fire_at TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, session_id TEXT, task_id TEXT, created_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS schedule_runs_fire ON schedule_runs(schedule_id, fire_at);
  `);
  const sessionColumns = sqlite.pragma('table_info(sessions)') as Array<{ name: string }>;
  // 中断意图：区分用户主动打断与 daemon 重启等意外中断。旧库补 ALTER，历史行保持 NULL。
  if (!sessionColumns.some(column => column.name === 'interrupt_intent')) sqlite.exec('ALTER TABLE sessions ADD COLUMN interrupt_intent TEXT');
  if (!sessionColumns.some(column => column.name === 'reasoning_effort')) sqlite.exec('ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT');
  if (!sessionColumns.some(column => column.name === 'fast_mode')) sqlite.exec('ALTER TABLE sessions ADD COLUMN fast_mode INTEGER');
  if (!sessionColumns.some(column => column.name === 'system_prompt')) sqlite.exec('ALTER TABLE sessions ADD COLUMN system_prompt TEXT');
  if (!sessionColumns.some(column => column.name === 'permission_mode')) sqlite.exec("ALTER TABLE sessions ADD COLUMN permission_mode TEXT DEFAULT 'full-trust'");
  if (!sessionColumns.some(column => column.name === 'source')) sqlite.exec('ALTER TABLE sessions ADD COLUMN source TEXT');
  if (!sessionColumns.some(column => column.name === 'source_id')) sqlite.exec('ALTER TABLE sessions ADD COLUMN source_id TEXT');
  // Remote (SSH) sessions keep the config alias, not credentials. NULL = local.
  if (!sessionColumns.some(column => column.name === 'ssh_host')) sqlite.exec('ALTER TABLE sessions ADD COLUMN ssh_host TEXT');
  if (!sessionColumns.some(column => column.name === 'archived_at')) sqlite.exec('ALTER TABLE sessions ADD COLUMN archived_at TEXT');
  // 最后一次对话时间。与 updated_at 分开：updated_at 记录任何状态变化，排序会「最近动过的」压过
  // 「最近聊过的」。增量列，旧库补 ALTER，历史行保持 NULL，由调用方回退 updated_at。
  if (!sessionColumns.some(column => column.name === 'last_message_at')) sqlite.exec('ALTER TABLE sessions ADD COLUMN last_message_at TEXT');
  // 会话名字的两个持久化来源：用户手改的，和 Agent 通过 ACP `session_info_update` 推来的。
  // 显示用的 title 不进库——它是 list 时按「用户 > Agent > 首条 prompt 摘要」现算的，
  // 存下来会和这套回退链打架。旧库补 ALTER，历史行保持 NULL，行为不变。
  if (!sessionColumns.some(column => column.name === 'custom_title')) sqlite.exec('ALTER TABLE sessions ADD COLUMN custom_title TEXT');
  if (!sessionColumns.some(column => column.name === 'agent_title')) sqlite.exec('ALTER TABLE sessions ADD COLUMN agent_title TEXT');
  // 置顶：只增列，旧库补 ALTER，历史行保持 NULL（未置顶），行为与旧版一致。
  if (!sessionColumns.some(column => column.name === 'pinned_at')) sqlite.exec('ALTER TABLE sessions ADD COLUMN pinned_at TEXT');
  // 会话级 XML 询问卡片覆写：NULL = 跟随全局默认，1 = 显式开启，0 = 显式关闭。
  if (!sessionColumns.some(column => column.name === 'ask_user_question_enabled')) sqlite.exec('ALTER TABLE sessions ADD COLUMN ask_user_question_enabled INTEGER');
  // 会话级纯 XML 交互插件覆写映射 JSON（Record<pluginId, boolean>）；兼容并与 ask_user_question_enabled 双向同步。
  if (!sessionColumns.some(column => column.name === 'output_plugins')) sqlite.exec('ALTER TABLE sessions ADD COLUMN output_plugins TEXT');
  // 执行引擎与引擎运行时元数据（默认 'acpx'，存量会话 100% 向后兼容零破坏）。
  if (!sessionColumns.some(column => column.name === 'engine')) sqlite.exec("ALTER TABLE sessions ADD COLUMN engine TEXT DEFAULT 'acpx'");
  if (!sessionColumns.some(column => column.name === 'engine_meta')) sqlite.exec('ALTER TABLE sessions ADD COLUMN engine_meta TEXT');
  // 会话级 SuperAgent 编排能力与委派嵌套深度（增量列，存量会话零破坏兼容）。
  if (!sessionColumns.some(column => column.name === 'orchestrator_mode')) sqlite.exec('ALTER TABLE sessions ADD COLUMN orchestrator_mode TEXT');
  if (!sessionColumns.some(column => column.name === 'orchestration_depth')) sqlite.exec('ALTER TABLE sessions ADD COLUMN orchestration_depth INTEGER NOT NULL DEFAULT 0');
  if (!sessionColumns.some(column => column.name === 'orchestrator_max_depth')) sqlite.exec('ALTER TABLE sessions ADD COLUMN orchestrator_max_depth INTEGER');
  const projectColumns = sqlite.pragma('table_info(projects)') as Array<{ name: string }>;
  if (!projectColumns.some(column => column.name === 'pinned_at')) sqlite.exec('ALTER TABLE projects ADD COLUMN pinned_at TEXT');
  if (!projectColumns.some(column => column.name === 'description')) sqlite.exec('ALTER TABLE projects ADD COLUMN description TEXT');
  if (!projectColumns.some(column => column.name === 'default_agent_id')) sqlite.exec('ALTER TABLE projects ADD COLUMN default_agent_id TEXT');
  if (!projectColumns.some(column => column.name === 'auto_summarize')) sqlite.exec('ALTER TABLE projects ADD COLUMN auto_summarize INTEGER DEFAULT 0');
  const taskColumns = sqlite.pragma('table_info(tasks)') as Array<{ name: string }>;
  if (!taskColumns.some(column => column.name === 'sent_prompt')) sqlite.exec('ALTER TABLE tasks ADD COLUMN sent_prompt TEXT');
  // 本轮最终输出。runtime 每轮结尾本来就为了判成败算出了这段文本，落库后轨迹面板不必
  // 为了显示「每轮最终输出」去扫该轮事件（重会话上一轮就是全量扫描）。
  if (!taskColumns.some(column => column.name === 'final_text')) sqlite.exec('ALTER TABLE tasks ADD COLUMN final_text TEXT');
  // 任务来源。`injected` 是 daemon 注入的督办消息；旧库补 ALTER，历史行为 NULL。
  if (!taskColumns.some(column => column.name === 'origin')) sqlite.exec('ALTER TABLE tasks ADD COLUMN origin TEXT');
  // feat/schedules 开发期的 beta 包建过 session_id NOT NULL 的旧表：空表直接重建放开约束，有数据则整表搬迁。
  const scheduleSessionColumn = (sqlite.pragma('table_info(schedules)') as Array<{ name: string; notnull: number }>).find(column => column.name === 'session_id');
  if (scheduleSessionColumn?.notnull) sqlite.transaction(() => {
    sqlite.exec('ALTER TABLE schedules RENAME TO schedules_old');
    sqlite.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, name TEXT NOT NULL, session_id TEXT, delivery TEXT NOT NULL, session_template TEXT, cron TEXT, run_at TEXT, timezone TEXT NOT NULL, prompt TEXT NOT NULL, enabled INTEGER NOT NULL, next_run_at TEXT, last_run_at TEXT, last_status TEXT, run_count INTEGER NOT NULL DEFAULT 0, created_by_session_id TEXT, extra TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
    sqlite.exec('INSERT INTO schedules SELECT id, name, session_id, delivery, session_template, cron, run_at, timezone, prompt, enabled, next_run_at, last_run_at, last_status, run_count, created_by_session_id, extra, created_at, updated_at FROM schedules_old');
    sqlite.exec('DROP TABLE schedules_old');
    sqlite.exec('CREATE INDEX IF NOT EXISTS schedules_due ON schedules(enabled, next_run_at)');
  })();
  const scheduleColumns = sqlite.pragma('table_info(schedules)') as Array<{ name: string }>;
  if (!scheduleColumns.some(column => column.name === 'interval_minutes')) sqlite.exec('ALTER TABLE schedules ADD COLUMN interval_minutes INTEGER');
  const channelMappingColumns = sqlite.pragma('table_info(channel_mappings)') as Array<{ name: string }>;
  if (!channelMappingColumns.some(column => column.name === 'extra')) sqlite.exec('ALTER TABLE channel_mappings ADD COLUMN extra TEXT');
  // 幂等存量迁移（#146）：清空被协议/飞书信封污染的 agent_title，绝不触碰 custom_title 与正常标题。
  const candidateAgentTitles = sqlite
    .prepare("SELECT id, agent_title FROM sessions WHERE agent_title IS NOT NULL AND trim(agent_title) != ''")
    .all() as Array<{ id: string; agent_title: string }>;
  const pollutedIds = candidateAgentTitles
    .filter(row => isPollutedAgentTitle(row.agent_title))
    .map(row => row.id);
  if (pollutedIds.length > 0) {
    const clearAgentTitle = sqlite.prepare('UPDATE sessions SET agent_title = NULL WHERE id = ?');
    sqlite.transaction((ids: string[]) => {
      for (const id of ids) clearAgentTitle.run(id);
    })(pollutedIds);
  }
  const db = drizzle(sqlite);
  const sessionTurnsStore = createSessionTurnsStore(sqlite);
  const parseSessionOutputPluginsColumn = (raw: string | null | undefined, legacyAsk: boolean | null | undefined): Record<string, boolean> => {
    let parsed: unknown;
    if (raw?.trim()) {
      try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    }
    return normalizeSessionOutputPlugins(parsed, legacyAsk);
  };
  const parseSessionEngineMetaColumn = (raw: string | null | undefined): SessionEngineMeta | null => {
    if (!raw?.trim()) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as SessionEngineMeta : null;
    } catch {
      return null;
    }
  };
  const hydrateSessionRow = (row: typeof sessions.$inferSelect): Session => {
    const mergedPlugins = parseSessionOutputPluginsColumn(row.outputPlugins, row.askUserQuestionEnabled);
    const askEnabled = typeof mergedPlugins[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID] === 'boolean'
      ? mergedPlugins[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]
      : null;
    const engine = isExecutionEngineId(row.engine) ? row.engine : DEFAULT_EXECUTION_ENGINE;
    const engineMeta = parseSessionEngineMetaColumn(row.engineMeta);
    const engineCapabilities = resolveEngineCapabilities(engine, engineMeta, {
      agentId: row.agentId,
      ...(row.sshHost ? { sshHost: row.sshHost } : {})
    });
    const {
      outputPlugins: _rawPlugins,
      engine: _rawEngine,
      engineMeta: _rawEngineMeta,
      fastMode: rawFastMode,
      orchestratorMode: rawOrchestratorMode,
      orchestrationDepth: rawOrchestrationDepth,
      orchestratorMaxDepth: rawOrchestratorMaxDepth,
      ...rest
    } = row;
    const orchestratorMode: SessionOrchestratorMode | undefined = isSessionOrchestratorMode(rawOrchestratorMode)
      ? rawOrchestratorMode
      : undefined;
    const orchestrationDepth = typeof rawOrchestrationDepth === 'number' && Number.isInteger(rawOrchestrationDepth) && rawOrchestrationDepth >= 0
      ? rawOrchestrationDepth
      : 0;
    const orchestratorMaxDepth = typeof rawOrchestratorMaxDepth === 'number' && Number.isInteger(rawOrchestratorMaxDepth) && rawOrchestratorMaxDepth >= 0
      ? rawOrchestratorMaxDepth
      : null;
    return {
      ...(rest as unknown as Session),
      ...(typeof rawFastMode === 'boolean' ? { fastMode: rawFastMode } : {}),
      engine,
      ...(engineMeta ? { engineMeta } : {}),
      engineCapabilities,
      askUserQuestionEnabled: askEnabled,
      ...(Object.keys(mergedPlugins).length ? { outputPlugins: mergedPlugins } : {}),
      ...(orchestratorMode ? { orchestratorMode } : {}),
      orchestrationDepth,
      ...(orchestratorMaxDepth !== null ? { orchestratorMaxDepth } : {})
    };
  };
  const serializeSessionPluginColumns = (
    overrides: Record<string, boolean | null> | null | undefined,
    legacyAsk?: boolean | null
  ): { outputPluginsJson: string | null; askUserQuestionEnabled: boolean | null } => {
    const normalized = normalizeSessionOutputPlugins(overrides, legacyAsk);
    const askEnabled = typeof normalized[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID] === 'boolean'
      ? normalized[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]
      : null;
    return {
      outputPluginsJson: Object.keys(normalized).length ? JSON.stringify(normalized) : null,
      askUserQuestionEnabled: askEnabled
    };
  };
  const firstPromptCache = new Map<string, string | null>();
  let firstPromptCacheDataVersion = sqlite.pragma('data_version', { simple: true }) as number;
  let sessionsMutationSeq = 0;
  let tasksMutationSeq = 0;
  const sessionTasksMutationSeq = new Map<string, number>();
  const bumpSessionsVersion = () => { sessionsMutationSeq += 1; };
  const bumpTasksVersion = (sessionId: string) => {
    tasksMutationSeq += 1;
    sessionTasksMutationSeq.set(sessionId, (sessionTasksMutationSeq.get(sessionId) ?? 0) + 1);
    if (sessionTasksMutationSeq.size > 4096) sessionTasksMutationSeq.clear();
  };
  const currentDataVersion = () => sqlite.pragma('data_version', { simple: true }) as number;
  const syncFirstPromptCacheVersion = () => {
    const currentVersion = currentDataVersion();
    if (currentVersion !== firstPromptCacheDataVersion) {
      firstPromptCache.clear();
      firstPromptCacheDataVersion = currentVersion;
    }
  };
  return {
    agents: {
      async list() { return db.select().from(agentConfigs).all().map(r => JSON.parse(r.json)); },
      async get(id) { const r = db.select().from(agentConfigs).where(eq(agentConfigs.id, id)).get(); return r ? JSON.parse(r.json) : undefined; },
      async save(agent) { const time = new Date().toISOString(); db.insert(agentConfigs).values({ id: agent.id, json: JSON.stringify(agent), createdAt: time, updatedAt: time }).onConflictDoUpdate({ target: agentConfigs.id, set: { json: JSON.stringify(agent), updatedAt: time } }).run(); },
      async delete(id) { db.delete(agentConfigs).where(eq(agentConfigs.id, id)).run(); }
    },
    sessions: {
      async list() { return db.select().from(sessions).orderBy(asc(sessions.createdAt)).all().map(hydrateSessionRow); },
      async get(id) { const row = db.select().from(sessions).where(eq(sessions.id, id)).get(); return row ? hydrateSessionRow(row) : undefined; },
      /**
       * 整行 upsert。**刻意不写会话名那两列**（custom_title / agent_title）。
       *
       * 因为 `save()` 的入参是「随时可能过期的内存快照」：driver 回调绑定的是注册驱动时的
       * 那个会话对象，而 `runTask` 每次都用 `active()` 重新读一份；两者不是同一个实例。
       * 实测过——Agent 在轮次中途写下的标题，会被本轮收尾那次整行 save 用旧快照覆盖回 null。
       * 会话名因此只走 `saveTitles()` 这条窄路径，任何整行 save 都不可能把它冲掉。
       */
      async save(s) {
        // 会话名、置顶与会话级交互插件开关都走各自的窄写入口：这里的 s 可能是过期内存快照。
        // 首次插入时保留 outputPlugins / askUserQuestionEnabled（支持创建会话即携带覆写），
        // 冲突更新时跳过这两列，避免正在跑的驱动收尾整行 save 时把用户中途切换的开关覆写回旧值。
        // error / interruptIntent / archivedAt 是显式可清空的状态列：drizzle 的 upsert 会跳过
        // undefined，不显式写成 null 会导致旧的报错或中断意图永远留在库里（例如 daemon 重启或
        // 上一轮打断之后，新一轮正常完成仍带着旧 error/interruptIntent）。
        const {
          customTitle: _customTitle,
          agentTitle: _agentTitle,
          pinnedAt: _pinnedAt,
          askUserQuestionEnabled,
          outputPlugins,
          orchestratorMode,
          orchestrationDepth,
          orchestratorMaxDepth,
          engine,
          engineMeta,
          engineCapabilities: _engineCapabilities,
          ...row
        } = s;
        const persisted = {
          ...row,
          model: row.model ?? null,
          reasoningEffort: row.reasoningEffort ?? null,
          fastMode: typeof row.fastMode === 'boolean' ? row.fastMode : null,
          error: row.error ?? null,
          interruptIntent: row.interruptIntent ?? null,
          archivedAt: row.archivedAt ?? null
        };
        const pluginColumns = serializeSessionPluginColumns(outputPlugins, askUserQuestionEnabled);
        const normalizedEngine = isExecutionEngineId(engine) ? engine : DEFAULT_EXECUTION_ENGINE;
        const serializedEngineMeta = engineMeta && typeof engineMeta === 'object' ? JSON.stringify(engineMeta) : null;
        const normalizedOrchestratorMode = isSessionOrchestratorMode(orchestratorMode) ? orchestratorMode : null;
        const normalizedDepth = typeof orchestrationDepth === 'number' && Number.isInteger(orchestrationDepth) && orchestrationDepth >= 0
          ? orchestrationDepth
          : 0;
        const normalizedMaxDepth = typeof orchestratorMaxDepth === 'number' && Number.isInteger(orchestratorMaxDepth) && orchestratorMaxDepth >= 0
          ? orchestratorMaxDepth
          : null;
        const inserted = {
          ...persisted,
          engine: normalizedEngine,
          engineMeta: serializedEngineMeta,
          askUserQuestionEnabled: pluginColumns.askUserQuestionEnabled,
          outputPlugins: pluginColumns.outputPluginsJson,
          orchestratorMode: normalizedOrchestratorMode,
          orchestrationDepth: normalizedDepth,
          orchestratorMaxDepth: normalizedMaxDepth
        };
        db.insert(sessions).values(inserted).onConflictDoUpdate({ target: sessions.id, set: persisted }).run();
        bumpSessionsVersion();
      },
      /**
       * 会话名的唯一写入口，按列定向更新，不受整行 save 的快照新鲜度影响。
       * 未传的档位保持原值（drizzle 会跳过 undefined），所以「只更新 agent 名」不会动用户手改的名字。
       */
      async saveTitles(id, patch) {
        db.update(sessions).set({ ...patch, updatedAt: patch.updatedAt ?? new Date().toISOString() }).where(eq(sessions.id, id)).run();
        bumpSessionsVersion();
      },
      async savePinned(id, pinnedAt) {
        db.update(sessions).set({ pinnedAt }).where(eq(sessions.id, id)).run();
        bumpSessionsVersion();
      },
      async saveAskUserQuestionEnabled(id, enabled, updatedAt) {
        const existing = db.select({
          outputPlugins: sessions.outputPlugins,
          askUserQuestionEnabled: sessions.askUserQuestionEnabled
        }).from(sessions).where(eq(sessions.id, id)).get();
        const current = parseSessionOutputPluginsColumn(existing?.outputPlugins, existing?.askUserQuestionEnabled);
        const merged = mergeSessionOutputPluginsPatch(current, { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: enabled });
        const pluginColumns = serializeSessionPluginColumns(merged);
        db.update(sessions).set({
          askUserQuestionEnabled: pluginColumns.askUserQuestionEnabled,
          outputPlugins: pluginColumns.outputPluginsJson,
          updatedAt: updatedAt ?? new Date().toISOString()
        }).where(eq(sessions.id, id)).run();
        bumpSessionsVersion();
      },
      async saveOutputPlugins(id, overrides, updatedAt) {
        const pluginColumns = serializeSessionPluginColumns(overrides);
        db.update(sessions).set({
          askUserQuestionEnabled: pluginColumns.askUserQuestionEnabled,
          outputPlugins: pluginColumns.outputPluginsJson,
          updatedAt: updatedAt ?? new Date().toISOString()
        }).where(eq(sessions.id, id)).run();
        bumpSessionsVersion();
      },
      async saveEngineMeta(id, engineMeta, updatedAt) {
        const serialized = engineMeta && typeof engineMeta === 'object' ? JSON.stringify(engineMeta) : null;
        db.update(sessions).set({
          engineMeta: serialized,
          updatedAt: updatedAt ?? new Date().toISOString()
        }).where(eq(sessions.id, id)).run();
        bumpSessionsVersion();
      },
      async saveOrchestratorConfig(id, patch, updatedAt) {
        const updates: Record<string, unknown> = {
          updatedAt: updatedAt ?? new Date().toISOString()
        };
        if (Object.prototype.hasOwnProperty.call(patch, 'orchestratorMode')) {
          updates.orchestratorMode = isSessionOrchestratorMode(patch.orchestratorMode)
            ? patch.orchestratorMode
            : null;
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'orchestratorMaxDepth')) {
          updates.orchestratorMaxDepth = typeof patch.orchestratorMaxDepth === 'number'
            && Number.isInteger(patch.orchestratorMaxDepth)
            && patch.orchestratorMaxDepth >= 0
            ? patch.orchestratorMaxDepth
            : null;
        }
        db.update(sessions).set(updates).where(eq(sessions.id, id)).run();
        bumpSessionsVersion();
      },
      async delete(id) {
        const deleted = sqlite.transaction(() => {
          db.delete(events).where(eq(events.sessionId, id)).run();
          sessionTurnsStore.deleteBySession(id);
          db.delete(tasks).where(eq(tasks.sessionId, id)).run();
          db.delete(toolCalls).where(eq(toolCalls.sessionId, id)).run();
          db.delete(permissionRequests).where(eq(permissionRequests.sessionId, id)).run();
          db.delete(errors).where(eq(errors.sessionId, id)).run();
          db.delete(turnUsage).where(eq(turnUsage.sessionId, id)).run();
          db.delete(taskRecoveries).where(eq(taskRecoveries.sessionId, id)).run();
          db.delete(channelMappings).where(eq(channelMappings.sessionId, id)).run();
          return db.delete(sessions).where(eq(sessions.id, id)).run().changes > 0;
        })();
        firstPromptCache.delete(id);
        if (deleted) {
          bumpSessionsVersion();
          bumpTasksVersion(id);
        }
        return deleted;
      },
      version() {
        return `${currentDataVersion()}:${sessionsMutationSeq}:${tasksMutationSeq}`;
      }
    },
    tasks: {
      async save(t) {
        db.insert(tasks).values(t).onConflictDoUpdate({ target: tasks.id, set: t }).run();
        firstPromptCache.delete(t.sessionId);
        bumpTasksVersion(t.sessionId);
      },
      version(sessionId) {
        const dv = currentDataVersion();
        if (!sessionId) return `${dv}:${tasksMutationSeq}`;
        return `${dv}:${sessionTasksMutationSeq.get(sessionId) ?? 0}`;
      },
      async listBySession(sessionId) { return db.select().from(tasks).where(eq(tasks.sessionId, sessionId)).all() as TaskRecord[]; },
      // 列表标题用：每个会话优先取最早一条用户发起 task 的 prompt（跳过 injected/maintenance/handoff/recovery 等系统注入轮次，
      // 仅当全部是系统轮次时退回最早一条）。普通 prompt 仍截前 512 字符控制堆占用（#26），
      // 仅当开头疑似带控制/协议块（`[` 或 `<`）时放宽到 4096 字符，避免协议前缀把真实用户请求挤出截断窗口（#65）。
      // 先按紧凑列排名再回表读获胜行 prompt，减少大 prompt 溢出页扫描；并结合进程内缓存 + PRAGMA data_version 校验，
      // 让每 2s 轮询 GET /api/sessions 的稳态开销从数十毫秒降至亚毫秒级。
      async firstPromptBySessions(sessionIds) {
        const uniqueIds = [...new Set(sessionIds.filter(Boolean))];
        if (!uniqueIds.length) return {};
        syncFirstPromptCacheVersion();
        const result: Record<string, string> = {};
        const missingIds: string[] = [];
        for (const id of uniqueIds) {
          if (firstPromptCache.has(id)) {
            const cached = firstPromptCache.get(id);
            if (cached !== null && cached !== undefined) result[id] = cached;
          } else {
            missingIds.push(id);
          }
        }
        if (!missingIds.length) return result;
        if (firstPromptCache.size > 4096) firstPromptCache.clear();
        const CHUNK_SIZE = 200;
        for (let offset = 0; offset < missingIds.length; offset += CHUNK_SIZE) {
          const chunk = missingIds.slice(offset, offset + CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          const rows = sqlite.prepare(
            `WITH ranked AS (
               SELECT
                 id,
                 session_id,
                 ROW_NUMBER() OVER (
                   PARTITION BY session_id
                   ORDER BY
                     CASE WHEN origin IN ('injected', 'maintenance', 'handoff', 'recovery') THEN 1 ELSE 0 END ASC,
                     created_at ASC,
                     id ASC
                 ) AS rn
               FROM tasks
               WHERE session_id IN (${placeholders})
             )
             SELECT
               t.session_id,
               CASE
                 WHEN ltrim(t.prompt) LIKE '[%' OR ltrim(t.prompt) LIKE '<%' THEN substr(t.prompt, 1, 4096)
                 ELSE substr(t.prompt, 1, 512)
               END AS prompt
             FROM ranked r
             JOIN tasks t ON t.id = r.id
             WHERE r.rn = 1`
          ).all(...chunk) as Array<{ session_id: string; prompt: string }>;
          const foundInChunk = new Set<string>();
          for (const row of rows) {
            foundInChunk.add(row.session_id);
            firstPromptCache.set(row.session_id, row.prompt);
            result[row.session_id] = row.prompt;
          }
          for (const id of chunk) {
            if (!foundInChunk.has(id)) {
              firstPromptCache.set(id, null);
            }
          }
        }
        return result;
      }
    },
    events: {
      async append(e) {
        sqlite.transaction(() => {
          db.insert(events).values({ ...e, data: JSON.stringify(e.data) }).run();
          sessionTurnsStore.maintainOnAppend(e);
        })();
      },
      async list(sessionId, afterSequence = 0) { return db.select().from(events).where(and(eq(events.sessionId, sessionId), gt(events.sequence, afterSequence))).orderBy(asc(events.sequence)).all().map(r => ({ ...r, data: JSON.parse(r.data) })) as AgentEvent[]; },
      // 逐行迭代原始事件。全量回放（SSE 重放、CLI 导出）走它：内存占用与历史长度解耦，
      // 实测 145 万行 / 235 MB 的会话不再需要在服务端整体物化。
      iterate(sessionId, afterSequence = 0) { return parseEvents(iterateEvents(sqlite, sessionId, afterSequence)); },
      async listCompacted(sessionId, afterSequence = 0, options) {
        // 历史会话可能含百万条几字长的 thinking delta。逐行迭代并合并连续片段，
        // 避免先把完整结果放进内存，再序列化几百 MB 给浏览器。
        return mergeStreamingSegments(iterateEvents(sqlite, sessionId, afterSequence), false, undefined, {
          ...(options?.transformText ? { transformText: options.transformText } : {})
        });
      },
      async listCompactedTimeline(sessionId, afterSequence = 0, options) {
        // 主时间线紧凑读：同时合并连续 thinking 与连续 assistant text 分片，且跳过 raw 原始信封，
        // 在保留全部语义（用户锚点、警告、流错误与扩展元数据均不跨界合并）的前提下将载荷压缩一个量级。
        return mergeStreamingSegments(iterateTimelineEvents(sqlite, sessionId, afterSequence), true, undefined, {
          includeRaw: false,
          preserveStandaloneAssistantText: true,
          ...(options?.transformText ? { transformText: options.transformText } : {})
        });
      },
      async listTurnsIndex(sessionId) {
        return sessionTurnsStore.listTurnsIndex(sessionId);
      },
      async getTurnsPreview(sessionId, turnIds, options) {
        return sessionTurnsStore.getTurnsPreview(sessionId, turnIds, options);
      },
      async listTimelinePage(sessionId, options: TimelinePageOptions, transformOptions): Promise<TimelineEventsPage> {
        const win = sessionTurnsStore.resolveTimelinePageWindow(sessionId, options);
        const mergeOpts = {
          includeRaw: false,
          preserveStandaloneAssistantText: true,
          ...(transformOptions?.transformText ? { transformText: transformOptions.transformText } : {})
        };
        if (win.totalEvents === 0 || win.turnNotFound) {
          return {
            events: [],
            hasMore: false,
            hasMoreBefore: false,
            hasMoreAfter: false,
            oldestSequence: null,
            newestSequence: null,
            totalEvents: win.totalEvents,
            totalTurns: win.totalTurns
          };
        }

        let compacted: AgentEvent[];
        let hasMoreBefore = win.hasMoreBefore;
        let hasMoreAfter = win.hasMoreAfter;
        let oldestSequence: number | null = null;
        let newestSequence: number | null = null;

        if (win.noTurnsFallback) {
          const before = options.before;
          const after = options.after;
          if (after !== undefined) {
            const afterSeq = Math.max(0, Math.trunc(after));
            const remainingAfter = (
              sqlite.prepare('SELECT count(*) AS total FROM events WHERE session_id = ? AND sequence > ?')
                .get(sessionId, afterSeq) as { total: number }
            ).total;
            const rawSlice = sqlite.prepare(
              'SELECT id, session_id, sequence, type, timestamp, data FROM events WHERE session_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?'
            ).all(sessionId, afterSeq, FALLBACK_TIMELINE_TAIL_ROWS) as EventRow[];
            hasMoreBefore = afterSeq > 0;
            hasMoreAfter = rawSlice.length > 0 && remainingAfter > rawSlice.length;
            oldestSequence = rawSlice[0]?.sequence ?? null;
            newestSequence = rawSlice[rawSlice.length - 1]?.sequence ?? null;
            compacted = mergeStreamingSegments(rawSlice, true, undefined, mergeOpts);
          } else {
            const remaining = before === undefined
              ? win.totalEvents
              : (sqlite.prepare('SELECT count(*) AS total FROM events WHERE session_id = ? AND sequence < ?').get(sessionId, before) as { total: number }).total;
            if (remaining > FALLBACK_TIMELINE_TAIL_ROWS) {
              const rawSlice = (before === undefined
                ? sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data FROM events WHERE session_id = ? ORDER BY sequence DESC LIMIT ?')
                    .all(sessionId, FALLBACK_TIMELINE_TAIL_ROWS)
                : sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data FROM events WHERE session_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?')
                    .all(sessionId, before, FALLBACK_TIMELINE_TAIL_ROWS)
              ) as EventRow[];
              rawSlice.reverse();
              hasMoreBefore = rawSlice.length > 0 && remaining > rawSlice.length;
              hasMoreAfter = before !== undefined && before <= win.latestSequence;
              oldestSequence = rawSlice[0]?.sequence ?? null;
              newestSequence = rawSlice[rawSlice.length - 1]?.sequence ?? null;
              compacted = mergeStreamingSegments(rawSlice, true, undefined, mergeOpts);
            } else {
              const rows = (before === undefined
                ? sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data FROM events WHERE session_id = ? ORDER BY sequence')
                    .iterate(sessionId)
                : sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data FROM events WHERE session_id = ? AND sequence < ? ORDER BY sequence')
                    .iterate(sessionId, before)
              ) as Iterable<EventRow>;
              compacted = mergeStreamingSegments(rows, true, undefined, mergeOpts);
              hasMoreBefore = false;
              hasMoreAfter = before !== undefined && before <= win.latestSequence;
              oldestSequence = compacted[0]?.sequence ?? null;
              newestSequence = compacted[compacted.length - 1]?.sequence ?? null;
            }
          }
        } else {
          const startSeq = win.startSequence ?? 1;
          const rows = (win.endSequenceExclusive === null
            ? sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data FROM events WHERE session_id = ? AND sequence >= ? ORDER BY sequence')
                .iterate(sessionId, startSeq)
            : sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data FROM events WHERE session_id = ? AND sequence >= ? AND sequence < ? ORDER BY sequence')
                .iterate(sessionId, startSeq, win.endSequenceExclusive)
          ) as Iterable<EventRow>;
          compacted = mergeStreamingSegments(rows, true, undefined, mergeOpts);
          oldestSequence = hasMoreBefore ? startSeq : (compacted[0]?.sequence ?? startSeq);
          newestSequence = compacted.length > 0
            ? compacted[compacted.length - 1]!.sequence
            : (win.endSequenceExclusive !== null ? Math.max(startSeq, win.endSequenceExclusive - 1) : win.latestSequence);
        }

        // 首屏仅回尾部轮次时，补带截断点之前最新的一条 commands / usage 状态事件（最多 2 条），
        // 确保输入框斜杠命令补全与上下文用量胶囊在未翻到顶部前依然完全准确。
        const isInitialTail = options.before === undefined
          && options.after === undefined
          && options.aroundTurn === undefined
          && options.aroundSeq === undefined;
        if (isInitialTail && hasMoreBefore && oldestSequence !== null) {
          const bootstrapRows: EventRow[] = [];
          const hasCommandsInTail = compacted.some(event => event.type === 'status' && (event.data as Record<string, unknown> | undefined)?.state === 'commands');
          if (!hasCommandsInTail) {
            const commandsRow = sqlite.prepare(
              "SELECT id, session_id, sequence, type, timestamp, data FROM events WHERE session_id = ? AND type = 'status' AND sequence < ? AND json_extract(data, '$.state') = 'commands' ORDER BY sequence DESC LIMIT 1"
            ).get(sessionId, oldestSequence) as EventRow | undefined;
            if (commandsRow) bootstrapRows.push(commandsRow);
          }
          const hasUsageInTail = compacted.some(event => event.type === 'status' && (event.data as Record<string, unknown> | undefined)?.state === 'usage');
          if (!hasUsageInTail) {
            const usageRow = sqlite.prepare(
              "SELECT id, session_id, sequence, type, timestamp, data FROM events WHERE session_id = ? AND type = 'status' AND sequence < ? AND json_extract(data, '$.state') = 'usage' ORDER BY sequence DESC LIMIT 1"
            ).get(sessionId, oldestSequence) as EventRow | undefined;
            if (usageRow) bootstrapRows.push(usageRow);
          }
          if (bootstrapRows.length > 0) {
            bootstrapRows.sort((a, b) => a.sequence - b.sequence);
            const bootstrapEvents: AgentEvent[] = bootstrapRows.map(row => ({
              id: row.id,
              sessionId: row.session_id,
              sequence: row.sequence,
              type: row.type,
              timestamp: row.timestamp,
              data: JSON.parse(row.data)
            }));
            compacted = [...bootstrapEvents, ...compacted];
          }
        }

        return {
          events: compacted,
          hasMore: hasMoreBefore,
          hasMoreBefore,
          hasMoreAfter,
          oldestSequence,
          newestSequence,
          totalEvents: win.totalEvents,
          totalTurns: win.totalTurns,
          ...(win.anchorTurnId ? { anchorTurnId: win.anchorTurnId } : {}),
          ...(win.anchorSequence !== undefined ? { anchorSequence: win.anchorSequence } : {})
        };
      },
      async listCompactedRange(sessionId, { after, before, limit, maxBytes, transformText }) {
        // 按轮取事件：范围两端都是排他的（after 是上一轮锚点/本轮锚点，before 是下一轮锚点），
        // 且入参带 limit —— 单轮过程最多上万条分片，不设上限同样能拖垮服务端。
        const rows = sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data, raw FROM events WHERE session_id = ? AND sequence > ? AND sequence < ? ORDER BY sequence LIMIT ?')
          .iterate(sessionId, after, before, limit) as Iterable<EventRow>;
        // 这里连 text 一起合并（主时间线不合并，由客户端折）：调用方要的是「这一轮发生了什么」，
        // 拿一堆半句话的正文分片没法看。
        return mergeStreamingSegments(rows, true, maxBytes, {
          ...(transformText ? { transformText } : {})
        });
      },
      // 原始事件（不合并）的范围读，两端排他，**不带行数与字节上限**：终态判定必须看全一整轮，
      // 截断会把「有最终输出」误判成没有最终输出。范围由锚点图或锚点序号给出，上界是确定的，
      // 所以这里的无上限只覆盖「一轮」，不覆盖「整个会话」。
      async listRange(sessionId, { after, before }) {
        const rows = sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data, raw FROM events WHERE session_id = ? AND sequence > ? AND sequence < ? ORDER BY sequence')
          .iterate(sessionId, after, before) as Iterable<EventRow>;
        return [...parseEvents(rows)];
      },
      // 有界前向分页读：一次把 limit 行**同步读完并 finalize 迭代器**，绝不让 better-sqlite3 的
      // statement 跨 await 存活。流式回放必须走它——同一条连接上只要还有个未结束的迭代器，
      // 任何 events.append / saveState 都会抛 "This database connection is busy executing a query"，
      // 能把别的会话正在跑的一轮判失败。分页读取一样与历史长度解耦，代价只是多几次查询。
      async listPage(sessionId, { after, limit }) {
        const rows = sqlite.prepare('SELECT id, session_id, sequence, type, timestamp, data, raw FROM events WHERE session_id = ? AND sequence > ? ORDER BY sequence LIMIT ?')
          .iterate(sessionId, after, limit) as Iterable<EventRow>;
        return [...parseEvents(rows)];
      },
      async listRecent(sessionId, limit, beforeSequence) {        const rows = db.select().from(events).where(and(eq(events.sessionId, sessionId), beforeSequence === undefined ? undefined : lt(events.sequence, beforeSequence))).orderBy(desc(events.sequence)).limit(limit).all();
        return rows.reverse().map(r => ({ ...r, data: JSON.parse(r.data) })) as AgentEvent[];
      },
      // 只回行数：给「被截断的读取」标出总量，告诉用户手里这份不是全部。走 session_id 索引，
      // 不把任何一行读进内存。
      async countBySession(sessionId) {
        return (sqlite.prepare('SELECT count(*) AS total FROM events WHERE session_id = ?').get(sessionId) as { total: number }).total;
      },
      /**
       * 和 mergeStreamingSegments 同一套合并规则，但只回数量、不物化正文：
       * 连续 thinking、连续 assistant text 各算一段；user text 是轮次锚点，每行都算；
       * status / raw_terminal 是诊断信息，不算对话体积。
       */
      async countConversationSegments(sessionId) {
        const row = sqlite.prepare(`
          WITH ordered AS (
            SELECT type,
                   coalesce(json_extract(data, '$.role'), 'assistant') AS role,
                   lag(type) OVER (ORDER BY sequence) AS prev_type,
                   lag(coalesce(json_extract(data, '$.role'), 'assistant')) OVER (ORDER BY sequence) AS prev_role
            FROM events
            WHERE session_id = ?
          )
          SELECT count(*) AS total
          FROM ordered
          WHERE type NOT IN ('status', 'raw_terminal')
            AND (
              type NOT IN ('thinking', 'text')
              OR (type = 'text' AND role = 'user')
              OR prev_type IS NULL
              OR prev_type <> type
              OR prev_role IS NULL
              OR prev_role <> role
            )
        `).get(sessionId) as { total: number };
        return row.total;
      },
      async countCompletedCompactions(sessionId) {
        return (sqlite.prepare(`
          SELECT
            count(DISTINCT CASE WHEN json_extract(data, '$.compactionId') IS NOT NULL
              THEN json_extract(data, '$.compactionId') END)
            + coalesce(sum(CASE WHEN json_extract(data, '$.compactionId') IS NULL THEN 1 ELSE 0 END), 0) AS total
          FROM events
          WHERE session_id = ?
            AND type = 'status'
            AND json_extract(data, '$.state') = 'compaction'
            AND json_extract(data, '$.phase') = 'completed'
        `).get(sessionId) as { total: number }).total;
      },
      async maxSequence(sessionId) {
        return (sqlite.prepare('SELECT coalesce(max(sequence), 0) AS max FROM events WHERE session_id = ?').get(sessionId) as { max: number }).max;
      },
      /**
       * 单个 taskId 的轮次边界。锚点是每轮唯一的可靠标记，所以找不到锚点就是找不到这一轮
       * ——返回 undefined，让调用方承认不知道，不要退化成「整个会话都算它的」。
       */
      async turnRange(sessionId, taskId) {
        const anchor = sqlite.prepare(`
          SELECT sequence FROM events
          WHERE session_id = ? AND type = 'text'
            AND json_extract(data, '$.role') = 'user' AND json_extract(data, '$.taskId') = ?
          LIMIT 1
        `).get(sessionId, taskId) as { sequence: number } | undefined;
        if (!anchor) return undefined;
        // 下一轮锚点即本轮排他上界；末轮没有下一轮，用该会话最大序号 +1。
        const next = sqlite.prepare(`
          SELECT min(sequence) AS next FROM events
          WHERE session_id = ? AND sequence > ? AND type = 'text'
            AND json_extract(data, '$.role') = 'user' AND json_extract(data, '$.taskId') IS NOT NULL
        `).get(sessionId, anchor.sequence) as { next: number | null };
        const max = (sqlite.prepare('SELECT coalesce(max(sequence), 0) AS max FROM events WHERE session_id = ?').get(sessionId) as { max: number }).max;
        return { startSequence: anchor.sequence, endSequence: next.next ?? max + 1 };
      },
      async listTurns(sessionId) {
        // 轮次边界只能靠锚点事件认：runtime 每轮开始必写一条
        // `text` + `role:'user'` + `taskId` 的事件（packages/agent-runtime/src/index.ts 里
        // 紧随「落 running 状态」之后的那次 emit），这是唯一可靠的按轮切分依据——
        // `events.task_id` 那列是历史遗留、全为 null，不能用来切。
        const anchors = sqlite.prepare(`
          SELECT sequence, json_extract(data, '$.taskId') AS task_id
          FROM events
          WHERE session_id = ? AND type = 'text'
            AND json_extract(data, '$.role') = 'user'
            AND json_extract(data, '$.taskId') IS NOT NULL
          ORDER BY sequence
        `).all(sessionId) as Array<{ sequence: number; task_id: string }>;
        if (!anchors.length) return [];
        const max = (sqlite.prepare('SELECT coalesce(max(sequence), 0) AS max FROM events WHERE session_id = ?').get(sessionId) as { max: number }).max;
        // 每轮的过程条数单独数一次：count(*) 只走索引、不解析 JSON，一轮一次远比
        // 「拉回来再算」便宜，面板靠它决定这一轮有没有东西可展开、展开大约多大。
        const countRange = sqlite.prepare('SELECT count(*) AS n FROM events WHERE session_id = ? AND sequence > ? AND sequence < ?');
        return anchors.map((anchor, index) => {
          // 末轮没有下一条锚点，用会话最大序号 +1 当排他上界，保证覆盖到最后一轮。
          const endSequence = anchors[index + 1]?.sequence ?? max + 1;
          const segments = (countRange.get(sessionId, anchor.sequence, endSequence) as { n: number }).n;
          return { taskId: anchor.task_id, startSequence: anchor.sequence, endSequence, segments };
        });
      }
    },
    config: {
      async get(key) { return db.select().from(configs).where(eq(configs.key, key)).get()?.value; },
      async set(key, value) { db.insert(configs).values({ key, value }).onConflictDoUpdate({ target: configs.key, set: { value } }).run(); },
      async compareAndSet(key, expected, value) {
        const result = expected === undefined
          ? db.insert(configs).values({ key, value }).onConflictDoNothing().run()
          : db.update(configs).set({ value }).where(and(eq(configs.key, key), eq(configs.value, expected))).run();
        return result.changes === 1;
      }
    },
    channelMappings: {
      async get(channel, externalId) { return db.select().from(channelMappings).where(and(eq(channelMappings.channel, channel), eq(channelMappings.externalId, externalId))).get(); },
      async list(channel) { return db.select().from(channelMappings).where(eq(channelMappings.channel, channel)).all(); },
      async listBySession(sessionId) { return db.select().from(channelMappings).where(eq(channelMappings.sessionId, sessionId)).all(); },
      async listByChannelPrefix(prefix) {
        const escaped = prefix.replace(/[\\%_]/g, '\\$&');
        return sqlite.prepare(
          "SELECT id, channel, external_id AS externalId, session_id AS sessionId, extra, created_at AS createdAt FROM channel_mappings WHERE channel LIKE ? ESCAPE '\\' ORDER BY created_at ASC"
        ).all(`${escaped}%`) as Array<{ id: string; channel: string; externalId: string; sessionId: string; extra: string | null; createdAt: string }>;
      },
      async save(mapping) { db.insert(channelMappings).values(mapping).onConflictDoUpdate({ target: channelMappings.id, set: mapping }).run(); },
      async upsertByExternal(mapping) {
        return sqlite.transaction(() => {
          const existing = db.select().from(channelMappings)
            .where(and(eq(channelMappings.channel, mapping.channel), eq(channelMappings.externalId, mapping.externalId)))
            .get();
          if (existing) {
            const updated = { ...existing, sessionId: mapping.sessionId, extra: mapping.extra ?? null };
            db.update(channelMappings)
              .set({ sessionId: updated.sessionId, extra: updated.extra })
              .where(eq(channelMappings.id, existing.id))
              .run();
            return updated;
          }
          db.insert(channelMappings).values(mapping).run();
          return mapping;
        })();
      },
      async updateExtra(channel, externalId, expectedId, expectedExtra, extra) {
        const extraMatch = expectedExtra === null || expectedExtra === undefined
          ? isNull(channelMappings.extra)
          : eq(channelMappings.extra, expectedExtra);
        const result = db.update(channelMappings)
          .set({ extra })
          .where(and(
            eq(channelMappings.id, expectedId),
            eq(channelMappings.channel, channel),
            eq(channelMappings.externalId, externalId),
            extraMatch
          ))
          .run();
        return result.changes === 1;
      },
      async saveMany(items) {
        if (!items.length) return;
        sqlite.transaction(() => {
          for (const mapping of items) {
            db.insert(channelMappings).values(mapping).onConflictDoUpdate({ target: channelMappings.id, set: mapping }).run();
          }
        })();
      },
      async delete(channel, externalId) {
        db.delete(channelMappings).where(and(eq(channelMappings.channel, channel), eq(channelMappings.externalId, externalId))).run();
      }
    },
    schedules: {
      async list() { return db.select().from(schedules).orderBy(asc(schedules.createdAt)).all() as ScheduleRecord[]; },
      async get(id) { return db.select().from(schedules).where(eq(schedules.id, id)).get() as ScheduleRecord | undefined; },
      async save(schedule) { db.insert(schedules).values(schedule).onConflictDoUpdate({ target: schedules.id, set: schedule }).run(); },
      async delete(id) { db.delete(schedules).where(eq(schedules.id, id)).run(); },
      async listDue(at) {
        return db.select().from(schedules)
          .where(and(eq(schedules.enabled, true), isNotNull(schedules.nextRunAt), lte(schedules.nextRunAt, at)))
          .orderBy(asc(schedules.nextRunAt)).all() as ScheduleRecord[];
      },
      async claim(id, expected, next, at) {
        const result = db.update(schedules).set({ nextRunAt: next, updatedAt: at })
          .where(and(eq(schedules.id, id), eq(schedules.nextRunAt, expected), eq(schedules.enabled, true))).run();
        return result.changes === 1;
      },
      async addRun(run) { return db.insert(scheduleRuns).values(run).onConflictDoNothing().run().changes === 1; },
      async updateRun(run) { db.update(scheduleRuns).set(run).where(eq(scheduleRuns.id, run.id)).run(); },
      async listRuns(scheduleId, limit = 20) {
        return db.select().from(scheduleRuns).where(eq(scheduleRuns.scheduleId, scheduleId)).orderBy(desc(scheduleRuns.fireAt)).limit(limit).all() as ScheduleRunRecord[];
      },
      async listRecentRuns(limit, scheduleIds) {
        if (scheduleIds && !scheduleIds.length) return [];
        const query = db.select().from(scheduleRuns);
        return (scheduleIds ? query.where(inArray(scheduleRuns.scheduleId, scheduleIds)) : query).orderBy(desc(scheduleRuns.fireAt)).limit(limit).all() as ScheduleRunRecord[];
      }
    },
    artifacts: {
      async ensureLocalProject(cwd) { const time = new Date().toISOString(); db.insert(machines).values({ id: 'local', name: 'Local machine', metadata: '{}', createdAt: time, updatedAt: time }).onConflictDoNothing().run(); db.insert(projects).values({ id: `local:${cwd}`, machineId: 'local', name: basename(cwd) || cwd, cwd, createdAt: time, updatedAt: time }).onConflictDoUpdate({ target: projects.id, set: { cwd, updatedAt: time } }).run(); },
      async saveToolCall(sessionId, data) { const time = new Date().toISOString(); db.insert(toolCalls).values({ id: `${sessionId}:${data.id}`, sessionId, data: JSON.stringify(data), createdAt: data.startedAt ?? time, updatedAt: time }).onConflictDoUpdate({ target: toolCalls.id, set: { data: JSON.stringify(data), updatedAt: time } }).run(); },
      async savePermission(sessionId, data) { const time = new Date().toISOString(); db.insert(permissionRequests).values({ id: `${sessionId}:${data.id}`, sessionId, status: data.status, data: JSON.stringify(data), createdAt: time, updatedAt: time }).onConflictDoUpdate({ target: permissionRequests.id, set: { status: data.status, data: JSON.stringify(data), updatedAt: time } }).run(); },
      async saveError(sessionId, message, details) { db.insert(errors).values({ id: `error:${crypto.randomUUID()}`, sessionId, message, details: details === undefined ? undefined : JSON.stringify(details), createdAt: new Date().toISOString() }).run(); }
    },
    projects: {
      async list() { return db.select().from(projects).orderBy(asc(projects.createdAt)).all() as ProjectRecord[]; },
      async get(id) { return db.select().from(projects).where(eq(projects.id, id)).get() as ProjectRecord | undefined; },
      async getByCwd(cwd) { return db.select().from(projects).where(eq(projects.cwd, cwd)).get() as ProjectRecord | undefined; },
      /**
       * 登记（或刷新）一个工作目录。id 由 cwd 派生，同路径只有一条；
       * onConflictDoUpdate 刻意不写 name / pinnedAt，会话启动不能冲掉用户的选择。
       */
      async ensure(cwd) {
        const time = new Date().toISOString();
        const id = `local:${cwd}`;
        db.insert(machines).values({ id: 'local', name: 'Local machine', metadata: '{}', createdAt: time, updatedAt: time }).onConflictDoNothing().run();
        db.insert(projects).values({ id, machineId: 'local', name: basename(cwd) || cwd, cwd, createdAt: time, updatedAt: time }).onConflictDoUpdate({ target: projects.id, set: { updatedAt: time } }).run();
        return (await db.select().from(projects).where(eq(projects.id, id)).get()) as ProjectRecord;
      },
      async save(project) { db.insert(projects).values(project).onConflictDoUpdate({ target: projects.id, set: project }).run(); },
      async setPinned(id, pinnedAt) { db.update(projects).set({ pinnedAt, updatedAt: new Date().toISOString() }).where(eq(projects.id, id)).run(); },
      async delete(id) {
        db.delete(projectSummaries).where(eq(projectSummaries.projectId, id)).run();
        return db.delete(projects).where(eq(projects.id, id)).run().changes > 0;
      },
      async updateMeta(id, patch) {
        const existing = db.select().from(projects).where(eq(projects.id, id)).get() as ProjectRecord | undefined;
        if (!existing) return undefined;
        const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
        if (patch.name !== undefined) {
          const trimmed = patch.name?.trim();
          updates.name = trimmed || basename(existing.cwd) || existing.cwd;
        }
        if (patch.description !== undefined) updates.description = patch.description?.trim() || null;
        if (patch.defaultAgentId !== undefined) updates.defaultAgentId = patch.defaultAgentId?.trim() || null;
        if (patch.autoSummarize !== undefined) updates.autoSummarize = patch.autoSummarize;
        db.update(projects).set(updates).where(eq(projects.id, id)).run();
        return db.select().from(projects).where(eq(projects.id, id)).get() as ProjectRecord | undefined;
      },
      async getSummary(projectId) {
        const row = db.select().from(projectSummaries).where(eq(projectSummaries.projectId, projectId)).get();
        if (!row) return undefined;
        let parsedSummary;
        try { parsedSummary = JSON.parse(row.summaryJson); }
        catch { parsedSummary = { headline: '', activeWork: [], blockers: [], recentCompleted: [], keyDecisions: [], nextSteps: [] }; }
        return {
          projectId: row.projectId,
          cwd: row.cwd,
          revision: row.revision,
          status: row.status as ProjectSummaryRecord['status'],
          source: row.source as ProjectSummaryRecord['source'],
          modelUsed: row.modelUsed,
          watermarkTaskUpdatedAt: row.watermarkTaskUpdatedAt,
          gitHeadSha: row.gitHeadSha,
          summary: parsedSummary,
          error: row.error,
          generatedAt: row.generatedAt,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt
        };
      },
      async saveSummary(record) {
        const values = {
          projectId: record.projectId,
          cwd: record.cwd,
          revision: record.revision,
          status: record.status,
          source: record.source,
          modelUsed: record.modelUsed ?? null,
          watermarkTaskUpdatedAt: record.watermarkTaskUpdatedAt ?? null,
          gitHeadSha: record.gitHeadSha ?? null,
          summaryJson: JSON.stringify(record.summary),
          error: record.error ?? null,
          generatedAt: record.generatedAt ?? null,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt
        };
        db.insert(projectSummaries).values(values).onConflictDoUpdate({ target: projectSummaries.projectId, set: values }).run();
      },
      async listSummaries() {
        const rows = db.select().from(projectSummaries).all();
        return rows.map(row => {
          let parsedSummary;
          try { parsedSummary = JSON.parse(row.summaryJson); }
          catch { parsedSummary = { headline: '', activeWork: [], blockers: [], recentCompleted: [], keyDecisions: [], nextSteps: [] }; }
          return {
            projectId: row.projectId,
            cwd: row.cwd,
            revision: row.revision,
            status: row.status as ProjectSummaryRecord['status'],
            source: row.source as ProjectSummaryRecord['source'],
            modelUsed: row.modelUsed,
            watermarkTaskUpdatedAt: row.watermarkTaskUpdatedAt,
            gitHeadSha: row.gitHeadSha,
            summary: parsedSummary,
            error: row.error,
            generatedAt: row.generatedAt,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt
          };
        });
      }
    },
    usage: createUsageRepository(sqlite),
    boards: createBoardRepository(sqlite),
    taskRecoveries: createTaskRecoveryRepository(sqlite),
    close() { firstPromptCache.clear(); sqlite.close(); }
  };
}
