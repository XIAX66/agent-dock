import type Database from 'better-sqlite3';
import { basename } from 'node:path';
import {
  computeCacheHitStats,
  formatModelDisplayId,
  resolveSessionTitle,
  summarizeFirstPromptTitle,
  type SessionUsageDetail,
  type SessionUsageTurn,
  type TurnUsageRecord,
  type UsageBreakdown,
  type UsageBreakdownGroup,
  type UsageBreakdownItem,
  type UsageDailyPoint,
  type UsageQueryFilter,
  type UsageRepository,
  type UsageSummary,
  type UsageTotals
} from '@agent-dock/agent-dock-shared';

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function normalizeUsageDateBound(raw: string | undefined, endOfDay: boolean): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const match = DATE_ONLY_RE.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    const date = endOfDay
      ? new Date(year, month, day, 23, 59, 59, 999)
      : new Date(year, month, day, 0, 0, 0, 0);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export function computeTps(outputTokens: number, generationMs: number | null | undefined): number | null {
  if (!generationMs || !Number.isFinite(generationMs) || generationMs <= 0) return null;
  const generated = Math.max(0, outputTokens);
  if (generated <= 0) return null;
  return Math.round((generated / (generationMs / 1000)) * 10) / 10;
}

type AggRow = {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  thought_tokens: number | null;
  total_tokens: number | null;
  total_input_tokens: number | null;
  cost_usd: number | null;
  turn_count: number | null;
  session_count: number | null;
  total_generation_ms: number | null;
  total_duration_ms: number | null;
  gen_output_tokens: number | null;
};

function rowToTotals(row: AggRow | undefined): UsageTotals {
  const inputTokens = Number(row?.input_tokens ?? 0);
  const outputTokens = Number(row?.output_tokens ?? 0);
  const cacheReadTokens = Number(row?.cache_read_tokens ?? 0);
  const cacheWriteTokens = Number(row?.cache_write_tokens ?? 0);
  const thoughtTokens = Number(row?.thought_tokens ?? 0);
  const totalTokens = Number(row?.total_tokens ?? 0);
  const normalizedInputTokens = Number(row?.total_input_tokens ?? 0);
  const cacheStats = computeCacheHitStats({
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    thoughtTokens,
    totalTokens,
    totalInputTokens: normalizedInputTokens > 0 ? normalizedInputTokens : undefined
  });
  const costUsd = Math.round(Number(row?.cost_usd ?? 0) * 1_000_000) / 1_000_000;
  const turnCount = Number(row?.turn_count ?? 0);
  const sessionCount = Number(row?.session_count ?? 0);
  const totalGenerationMs = Number(row?.total_generation_ms ?? 0);
  const totalDurationMs = Number(row?.total_duration_ms ?? 0);
  const avgTps = computeTps(Number(row?.gen_output_tokens ?? 0), totalGenerationMs);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    thoughtTokens,
    totalTokens,
    totalInputTokens: cacheStats.totalInputTokens,
    cacheHitRate: cacheStats.rate,
    costUsd,
    turnCount,
    sessionCount,
    totalGenerationMs,
    totalDurationMs,
    avgTps
  };
}

/**
 * 按单轮口径（分离式 vs 包含式）归一化总输入 token 数后再聚合：
 * - 分离式（ACP / Claude / Antigravity / Kimi / OMP / Pi 等）：input + cache_read + cache_write
 * - 包含式（Codex / Trae / Grok / Qwen Sidecar 等 input 已含 cache_read）：input 或 input + cache_write
 */
const NORMALIZED_ROW_INPUT_SQL = `
  CASE
    WHEN u.cache_read_tokens > 0
      AND u.input_tokens >= u.cache_read_tokens
      AND u.total_tokens > 0
      AND MIN(
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_write_tokens)),
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_write_tokens + u.thought_tokens)),
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens)),
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.thought_tokens))
      ) < MIN(
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens)),
        ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens + u.thought_tokens))
      )
    THEN
      CASE
        WHEN u.cache_write_tokens > 0
          AND u.input_tokens >= u.cache_read_tokens + u.cache_write_tokens
          AND MIN(
            ABS(u.total_tokens - (u.input_tokens + u.output_tokens)),
            ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.thought_tokens))
          ) < MIN(
            ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_write_tokens)),
            ABS(u.total_tokens - (u.input_tokens + u.output_tokens + u.cache_write_tokens + u.thought_tokens))
          )
        THEN u.input_tokens
        ELSE u.input_tokens + u.cache_write_tokens
      END
    ELSE u.input_tokens + u.cache_read_tokens + u.cache_write_tokens
  END
`;

const AGG_COLUMNS = `
  COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
  COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
  COALESCE(SUM(u.cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(u.cache_write_tokens), 0) AS cache_write_tokens,
  COALESCE(SUM(u.thought_tokens), 0) AS thought_tokens,
  COALESCE(SUM(u.total_tokens), 0) AS total_tokens,
  COALESCE(SUM(${NORMALIZED_ROW_INPUT_SQL}), 0) AS total_input_tokens,
  COALESCE(SUM(COALESCE(u.cost_usd, 0)), 0) AS cost_usd,
  COUNT(*) AS turn_count,
  COUNT(DISTINCT u.session_id) AS session_count,
  COALESCE(SUM(CASE WHEN u.generation_ms > 0 THEN u.generation_ms ELSE 0 END), 0) AS total_generation_ms,
  COALESCE(SUM(CASE WHEN u.duration_ms > 0 THEN u.duration_ms ELSE 0 END), 0) AS total_duration_ms,
  COALESCE(SUM(CASE WHEN u.generation_ms > 0 THEN u.output_tokens ELSE 0 END), 0) AS gen_output_tokens
`;

function buildFilterWhere(filter: UsageQueryFilter | undefined) {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const fromIso = normalizeUsageDateBound(filter?.from, false);
  const toIso = normalizeUsageDateBound(filter?.to, true);
  if (fromIso) { clauses.push('u.created_at >= ?'); params.push(fromIso); }
  if (toIso) { clauses.push('u.created_at <= ?'); params.push(toIso); }
  if (filter?.agentId?.trim()) { clauses.push('u.agent_id = ?'); params.push(filter.agentId.trim()); }
  if (filter?.sessionId?.trim()) { clauses.push('u.session_id = ?'); params.push(filter.sessionId.trim()); }
  if (filter?.model?.trim()) { clauses.push('u.model = ?'); params.push(filter.model.trim()); }
  if (filter?.project?.trim()) {
    const project = filter.project.trim();
    clauses.push('(u.cwd = ? OR EXISTS (SELECT 1 FROM projects p WHERE p.cwd = u.cwd AND p.name = ?))');
    params.push(project, project);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return { where, params, fromIso, toIso };
}

export function initUsageSchema(sqlite: Database.Database) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS turn_usage (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      task_id TEXT,
      request_id TEXT,
      agent_id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      thought_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      duration_ms INTEGER,
      generation_ms INTEGER,
      ttft_ms INTEGER,
      source TEXT NOT NULL DEFAULT 'acp',
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS turn_usage_session_request ON turn_usage(session_id, request_id) WHERE request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS turn_usage_created_at ON turn_usage(created_at);
    CREATE INDEX IF NOT EXISTS turn_usage_session_id ON turn_usage(session_id, created_at);
    CREATE INDEX IF NOT EXISTS turn_usage_agent_id ON turn_usage(agent_id, created_at);
    CREATE INDEX IF NOT EXISTS turn_usage_cwd ON turn_usage(cwd, created_at);
  `);
}

function summarizePrompt(prompt: string | null | undefined): string | undefined {
  const cleaned = summarizeFirstPromptTitle(prompt, 60);
  return cleaned || undefined;
}

function loadAgentNames(sqlite: Database.Database): Map<string, string> {
  const agentNames = new Map<string, string>();
  for (const a of sqlite.prepare('SELECT id, json FROM agent_configs').all() as Array<{ id: string; json: string }>) {
    try {
      const parsed = JSON.parse(a.json) as { name?: string };
      const name = parsed.name?.trim();
      if (name) agentNames.set(a.id, name);
    } catch { /* ignore malformed */ }
  }
  return agentNames;
}

export function createUsageRepository(sqlite: Database.Database): UsageRepository {
  initUsageSchema(sqlite);

  const insertStmt = sqlite.prepare(`
    INSERT OR IGNORE INTO turn_usage (
      id, session_id, task_id, request_id, agent_id, cwd, model,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thought_tokens, total_tokens,
      cost_usd, duration_ms, generation_ms, ttft_ms, source, created_at
    ) VALUES (
      @id, @sessionId, @taskId, @requestId, @agentId, @cwd, @model,
      @inputTokens, @outputTokens, @cacheReadTokens, @cacheWriteTokens, @thoughtTokens, @totalTokens,
      @costUsd, @durationMs, @generationMs, @ttftMs, @source, @createdAt
    )
  `);

  return {
    async save(record: TurnUsageRecord): Promise<boolean> {
      const info = insertStmt.run({
        id: record.id,
        sessionId: record.sessionId,
        taskId: record.taskId ?? null,
        requestId: record.requestId ?? null,
        agentId: record.agentId,
        cwd: record.cwd,
        model: record.model ?? null,
        inputTokens: Math.max(0, Math.round(record.inputTokens)),
        outputTokens: Math.max(0, Math.round(record.outputTokens)),
        cacheReadTokens: Math.max(0, Math.round(record.cacheReadTokens)),
        cacheWriteTokens: Math.max(0, Math.round(record.cacheWriteTokens)),
        thoughtTokens: Math.max(0, Math.round(record.thoughtTokens)),
        totalTokens: Math.max(0, Math.round(record.totalTokens)),
        costUsd: typeof record.costUsd === 'number' && Number.isFinite(record.costUsd) ? record.costUsd : null,
        durationMs: typeof record.durationMs === 'number' && Number.isFinite(record.durationMs) ? Math.max(0, Math.round(record.durationMs)) : null,
        generationMs: typeof record.generationMs === 'number' && Number.isFinite(record.generationMs) ? Math.max(0, Math.round(record.generationMs)) : null,
        ttftMs: typeof record.ttftMs === 'number' && Number.isFinite(record.ttftMs) ? Math.max(0, Math.round(record.ttftMs)) : null,
        source: record.source || 'acp',
        createdAt: record.createdAt
      });
      return info.changes === 1;
    },

    async getSessionUsage(sessionId: string): Promise<SessionUsageDetail> {
      const session = sqlite.prepare('SELECT agent_id, cwd, model FROM sessions WHERE id = ?').get(sessionId) as
        | { agent_id: string; cwd: string; model: string | null }
        | undefined;
      const agg = sqlite.prepare(`SELECT ${AGG_COLUMNS} FROM turn_usage u WHERE u.session_id = ?`).get(sessionId) as AggRow | undefined;
      const rows = sqlite.prepare(`
        SELECT id, task_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
               thought_tokens, total_tokens, cost_usd, duration_ms, generation_ms, ttft_ms, created_at
        FROM turn_usage
        WHERE session_id = ?
        ORDER BY created_at ASC
      `).all(sessionId) as Array<{
        id: string;
        task_id: string | null;
        model: string | null;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        thought_tokens: number;
        total_tokens: number;
        cost_usd: number | null;
        duration_ms: number | null;
        generation_ms: number | null;
        ttft_ms: number | null;
        created_at: string;
      }>;

      const turns: SessionUsageTurn[] = rows.map(row => {
        const turnCache = computeCacheHitStats({
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheReadTokens: row.cache_read_tokens,
          cacheWriteTokens: row.cache_write_tokens,
          thoughtTokens: row.thought_tokens,
          totalTokens: row.total_tokens
        });
        return {
          id: row.id,
          taskId: row.task_id,
          model: row.model,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheReadTokens: row.cache_read_tokens,
          cacheWriteTokens: row.cache_write_tokens,
          thoughtTokens: row.thought_tokens,
          totalTokens: row.total_tokens,
          totalInputTokens: turnCache.totalInputTokens,
          cacheHitRate: turnCache.rate,
          costUsd: row.cost_usd,
          durationMs: row.duration_ms,
          generationMs: row.generation_ms,
          ttftMs: row.ttft_ms,
          tps: computeTps(row.output_tokens, row.generation_ms),
          createdAt: row.created_at
        };
      });

      let lastTps: number | null = null;
      for (let i = turns.length - 1; i >= 0; i -= 1) {
        if (turns[i]!.tps !== null) {
          lastTps = turns[i]!.tps;
          break;
        }
      }

      const totals = { ...rowToTotals(agg), lastTps };
      return {
        sessionId,
        ...(session ? { agentId: session.agent_id, cwd: session.cwd, model: session.model } : {}),
        totals,
        turns
      };
    },

    async summary(filter?: UsageQueryFilter): Promise<UsageSummary> {
      const { where, params, fromIso, toIso } = buildFilterWhere(filter);
      const agg = sqlite.prepare(`SELECT ${AGG_COLUMNS} FROM turn_usage u ${where}`).get(...params) as AggRow | undefined;
      const dailyRows = sqlite.prepare(`
        SELECT date(u.created_at, 'localtime') AS day, ${AGG_COLUMNS}
        FROM turn_usage u
        ${where}
        GROUP BY day
        ORDER BY day ASC
      `).all(...params) as Array<AggRow & { day: string }>;

      const daily: UsageDailyPoint[] = dailyRows.map(row => {
        const totals = rowToTotals(row);
        return {
          date: row.day,
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          cacheReadTokens: totals.cacheReadTokens,
          cacheWriteTokens: totals.cacheWriteTokens,
          thoughtTokens: totals.thoughtTokens,
          totalTokens: totals.totalTokens,
          totalInputTokens: totals.totalInputTokens,
          cacheHitRate: totals.cacheHitRate,
          costUsd: totals.costUsd,
          turnCount: totals.turnCount,
          avgTps: totals.avgTps
        };
      });

      return {
        ...(fromIso ? { from: fromIso } : {}),
        ...(toIso ? { to: toIso } : {}),
        totals: rowToTotals(agg),
        daily
      };
    },

    async breakdown(groupBy: UsageBreakdownGroup, filter?: UsageQueryFilter, limit = 50): Promise<UsageBreakdown> {
      const { where, params, fromIso, toIso } = buildFilterWhere(filter);
      const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));

      if (groupBy === 'project') {
        const rows = sqlite.prepare(`
          SELECT u.cwd AS group_key, MAX(u.created_at) AS last_active_at, ${AGG_COLUMNS}
          FROM turn_usage u
          ${where}
          GROUP BY u.cwd
          ORDER BY total_tokens DESC
          LIMIT ?
        `).all(...params, safeLimit) as Array<AggRow & { group_key: string; last_active_at: string }>;

        const projectNames = new Map<string, string>();
        for (const p of sqlite.prepare('SELECT cwd, name FROM projects').all() as Array<{ cwd: string; name: string }>) {
          projectNames.set(p.cwd, p.name);
        }

        const items: UsageBreakdownItem[] = rows.map(row => ({
          key: row.group_key,
          label: projectNames.get(row.group_key) || basename(row.group_key) || row.group_key,
          sublabel: row.group_key,
          cwd: row.group_key,
          lastActiveAt: row.last_active_at,
          totals: rowToTotals(row)
        }));
        return { groupBy, ...(fromIso ? { from: fromIso } : {}), ...(toIso ? { to: toIso } : {}), items };
      }

      if (groupBy === 'agent') {
        const rows = sqlite.prepare(`
          SELECT u.agent_id AS group_key, MAX(u.created_at) AS last_active_at, ${AGG_COLUMNS}
          FROM turn_usage u
          ${where}
          GROUP BY u.agent_id
          ORDER BY total_tokens DESC
          LIMIT ?
        `).all(...params, safeLimit) as Array<AggRow & { group_key: string; last_active_at: string }>;

        const agentNames = loadAgentNames(sqlite);

        const items: UsageBreakdownItem[] = rows.map(row => ({
          key: row.group_key,
          label: agentNames.get(row.group_key) || row.group_key,
          sublabel: row.group_key,
          agentId: row.group_key,
          lastActiveAt: row.last_active_at,
          totals: rowToTotals(row)
        }));
        return { groupBy, ...(fromIso ? { from: fromIso } : {}), ...(toIso ? { to: toIso } : {}), items };
      }

      if (groupBy === 'model') {
        const rows = sqlite.prepare(`
          SELECT u.agent_id AS agent_id,
                 COALESCE(NULLIF(TRIM(u.model), ''), '默认模型') AS model_name,
                 MAX(u.created_at) AS last_active_at,
                 ${AGG_COLUMNS}
          FROM turn_usage u
          ${where}
          GROUP BY u.agent_id, model_name
          ORDER BY total_tokens DESC, u.agent_id ASC, model_name ASC
          LIMIT ?
        `).all(...params, safeLimit) as Array<AggRow & { agent_id: string; model_name: string; last_active_at: string }>;

        const agentNames = loadAgentNames(sqlite);

        const items: UsageBreakdownItem[] = rows.map(row => ({
          key: `${row.agent_id}::${row.model_name}`,
          label: formatModelDisplayId(row.model_name),
          sublabel: agentNames.get(row.agent_id) || row.agent_id,
          model: row.model_name,
          agentId: row.agent_id,
          lastActiveAt: row.last_active_at,
          totals: rowToTotals(row)
        }));
        return { groupBy, ...(fromIso ? { from: fromIso } : {}), ...(toIso ? { to: toIso } : {}), items };
      }

      // groupBy === 'session'
      const rows = sqlite.prepare(`
        SELECT u.session_id AS group_key,
               MAX(u.agent_id) AS agent_id,
               MAX(u.cwd) AS cwd,
               MAX(u.model) AS model,
               MAX(u.created_at) AS last_active_at,
               ${AGG_COLUMNS}
        FROM turn_usage u
        ${where}
        GROUP BY u.session_id
        ORDER BY total_tokens DESC
        LIMIT ?
      `).all(...params, safeLimit) as Array<AggRow & { group_key: string; agent_id: string; cwd: string; model: string | null; last_active_at: string }>;

      const sessionIds = rows.map(r => r.group_key);
      const titles = new Map<string, string>();
      if (sessionIds.length) {
        const placeholders = sessionIds.map(() => '?').join(',');
        const sessionSources = new Map<string, string | null>();
        for (const s of sqlite.prepare(`SELECT id, source, custom_title, agent_title FROM sessions WHERE id IN (${placeholders})`).all(...sessionIds) as Array<{ id: string; source: string | null; custom_title: string | null; agent_title: string | null }>) {
          sessionSources.set(s.id, s.source);
          const resolved = resolveSessionTitle({
            customTitle: s.custom_title,
            agentTitle: s.agent_title,
            source: s.source
          });
          if (resolved) titles.set(s.id, resolved.title);
        }
        for (const t of sqlite.prepare(`
          SELECT session_id, prompt FROM tasks
          WHERE session_id IN (${placeholders})
          ORDER BY created_at ASC
        `).all(...sessionIds) as Array<{ session_id: string; prompt: string }>) {
          if (!titles.has(t.session_id)) {
            const resolved = resolveSessionTitle({
              firstPrompt: t.prompt,
              source: sessionSources.get(t.session_id)
            });
            const summary = resolved?.title ? (resolved.title.length > 60 ? `${resolved.title.slice(0, 60)}…` : resolved.title) : summarizePrompt(t.prompt);
            if (summary) titles.set(t.session_id, summary);
          }
        }
      }

      const items: UsageBreakdownItem[] = rows.map(row => ({
        key: row.group_key,
        label: titles.get(row.group_key) || row.group_key,
        sublabel: `${row.agent_id} · ${basename(row.cwd) || row.cwd}`,
        sessionId: row.group_key,
        agentId: row.agent_id,
        cwd: row.cwd,
        ...(row.model ? { model: row.model } : {}),
        lastActiveAt: row.last_active_at,
        totals: rowToTotals(row)
      }));
      return { groupBy, ...(fromIso ? { from: fromIso } : {}), ...(toIso ? { to: toIso } : {}), items };
    }
  };
}
