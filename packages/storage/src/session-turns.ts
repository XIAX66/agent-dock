import type Database from 'better-sqlite3';
import { basename } from 'node:path';
import {
  DEFAULT_AROUND_RADIUS_TURNS,
  MAX_AROUND_RADIUS_TURNS,
  MAX_TURN_PREVIEW_BATCH,
  type AgentEvent,
  type EventTextTransformOptions,
  type SessionTurnIndexEntry,
  type SessionTurnPreview,
  type SessionTurnPreviewStatus,
  type SessionTurnsIndex,
  type TimelinePageOptions
} from '@agent-dock/agent-dock-shared';

const MAX_PREVIEW_USER_CHARS = 2_000;
const MAX_PREVIEW_ASSISTANT_CHARS = 1_200;
const MAX_PREVIEW_TOOL_SCAN = 400;
const MAX_PREVIEW_TEXT_SCAN = 400;
const MAX_PREVIEW_PERMISSION_SCAN = 100;

const EDIT_TOOL_KEYWORDS = [
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace',
  'apply_patch',
  'create_file',
  'patch_file',
  'notebookedit',
  'edit',
  'write',
  'patch'
];
const DELETE_TOOL_NAMES = new Set(['delete_file', 'delete', 'remove_file', 'rm_file']);
const PATCH_TEXT_KEYS = ['patch', 'diff', 'unified_diff', 'unifiedDiff', 'input'] as const;
const PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'Path', 'filename'] as const;

interface SessionTurnRow {
  turn_index: number;
  turn_id: string;
  task_id: string | null;
  user_event_id: string;
  start_sequence: number;
  timestamp: string;
  origin: string | null;
  responder_name: string | null;
}

interface SessionTurnsStateRow {
  indexed_through_sequence: number;
  total_turns: number;
}

export interface ResolvedTimelineWindow {
  /** Inclusive lower sequence bound to fetch events from (null if session empty). */
  startSequence: number | null;
  /** Exclusive upper sequence bound (null means through end of session). */
  endSequenceExclusive: number | null;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  totalEvents: number;
  totalTurns: number;
  latestSequence: number;
  anchorTurnId?: string;
  anchorSequence?: number;
  /** True when the session has no user-text turns and caller should fall back to raw tail rows. */
  noTurnsFallback?: boolean;
  /** True when an explicit aroundTurn was requested and not found in session_turns. */
  turnNotFound?: boolean;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function clipChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

function deriveUserTurnMeta(event: Pick<AgentEvent, 'id' | 'sequence' | 'type' | 'timestamp' | 'data'>): {
  turnId: string;
  taskId: string | null;
  origin: string | null;
  responderName: string | null;
} | null {
  if (event.type !== 'text') return null;
  const data = recordOf(event.data);
  if (!data || data.role !== 'user') return null;
  const rawTaskId = typeof data.taskId === 'string' && data.taskId
    ? data.taskId
    : typeof data.steeredTaskId === 'string' && data.steeredTaskId
      ? data.steeredTaskId
      : null;
  const turnId = `turn-${rawTaskId ?? event.id}`;
  const origin = typeof data.origin === 'string' && data.origin ? data.origin : null;
  const responderName = typeof data.responderName === 'string' && data.responderName.trim()
    ? data.responderName.trim()
    : null;
  return { turnId, taskId: rawTaskId, origin, responderName };
}

function extractEditedPathsFromPatchText(patchText: string): string[] {
  const paths: string[] = [];
  for (const line of patchText.split('\n')) {
    const applyPatchMatch = line.match(/^\*\*\*\s+(Update|Add)\s+File:\s*(.+)$/);
    if (applyPatchMatch) {
      const target = applyPatchMatch[2]!.trim();
      if (target) paths.push(target);
      continue;
    }
    const moveToMatch = line.match(/^\*\*\*\s+Move to:\s*(.+)$/);
    if (moveToMatch) {
      const target = moveToMatch[1]!.trim();
      if (target) paths.push(target);
      continue;
    }
    const unifiedMatch = line.match(/^\+\+\+\s+(?:b\/)?(.+)$/);
    if (unifiedMatch) {
      const target = unifiedMatch[1]!.trim().split('\t')[0]!.trim();
      if (target && target !== '/dev/null') paths.push(target);
    }
  }
  return paths;
}

function isLikelyEditToolCall(data: Record<string, unknown>): boolean {
  if (data.status === 'error' || data.status === 'failed' || data.isError === true) return false;
  const acpKind = typeof data.kind === 'string' ? data.kind.trim().toLowerCase() : '';
  if (acpKind === 'delete') return false;
  if (acpKind === 'edit') return true;
  const rawName = typeof data.name === 'string' ? data.name.trim() : '';
  if (!rawName || /^Delete\s+/i.test(rawName)) return false;
  const normalized = rawName
    .replace(/^Run\s+/i, '')
    .replace(/^default_api:/i, '')
    .trim()
    .toLowerCase();
  if (DELETE_TOOL_NAMES.has(normalized)) return false;
  return EDIT_TOOL_KEYWORDS.some(keyword => normalized === keyword || normalized.endsWith(`:${keyword}`) || normalized.includes(keyword));
}

function safeBasename(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed || /[|;&<>`\n]/.test(trimmed) || /^(?:apply_patch|patch)\b/i.test(trimmed)) return null;
  const normalized = trimmed.replace(/\\/g, '/');
  const base = basename(normalized);
  if (!base || base === '.' || base === '..') return null;
  return base;
}

function extractEditedFileBasenamesFromToolData(data: Record<string, unknown>): string[] {
  if (!isLikelyEditToolCall(data)) return [];
  const rawPaths: string[] = [];
  const input = data.input;
  const inputRecord = recordOf(input);
  if (typeof input === 'string') {
    rawPaths.push(...extractEditedPathsFromPatchText(input));
  } else if (inputRecord) {
    for (const key of PATCH_TEXT_KEYS) {
      const val = inputRecord[key];
      if (typeof val === 'string' && (val.includes('*** ') || val.includes('+++ '))) {
        rawPaths.push(...extractEditedPathsFromPatchText(val));
      }
    }
    for (const cmdKey of ['command', 'cmd', 'CommandLine'] as const) {
      const val = inputRecord[cmdKey];
      if (typeof val === 'string' && (val.includes('*** ') || val.includes('+++ '))) {
        rawPaths.push(...extractEditedPathsFromPatchText(val));
      }
    }
    if (rawPaths.length === 0) {
      for (const pathKey of PATH_KEYS) {
        const val = inputRecord[pathKey];
        if (typeof val === 'string' && val.trim()) {
          rawPaths.push(val.trim());
          break;
        }
      }
    }
  }
  if (rawPaths.length === 0 && Array.isArray(data.locations)) {
    for (const loc of data.locations) {
      const p = recordOf(loc)?.path;
      if (typeof p === 'string' && p.trim()) rawPaths.push(p.trim());
    }
  }
  const basenames: string[] = [];
  for (const p of rawPaths) {
    const base = safeBasename(p);
    if (base) basenames.push(base);
  }
  return basenames;
}

function mapTaskStatusToPreview(
  status: string | null | undefined,
  hasError: boolean,
  hasPendingPerm: boolean
): SessionTurnPreviewStatus {
  // 已落终态（completed / failed / interrupted / cancelled）绝不被历史权限事件覆盖成 waiting。
  if (status === 'failed') return 'failed';
  if (status === 'interrupted' || status === 'cancelled') return 'interrupted';
  if (status === 'completed') return 'completed';
  if (hasPendingPerm) return 'waiting';
  if (hasError) return 'failed';
  if (status === 'running' || status === 'queued') return 'ongoing';
  return 'completed';
}

export interface SessionTurnsStore {
  /** 同事务增量维护：在 events.append 的事务内调用。 */
  maintainOnAppend(event: AgentEvent): void;
  /** 删除会话时同步清理旁挂表。 */
  deleteBySession(sessionId: string): void;
  /** 读时懒同步：落后于 events 最大 sequence 时利用 (session_id, type, sequence) 快速增量回填。 */
  ensureSynced(sessionId: string): { totalTurns: number; totalEvents: number; latestSequence: number };
  /** 返回该会话的全量轻量轮次索引（无数量截断）。 */
  listTurnsIndex(sessionId: string): SessionTurnsIndex;
  /** 按需批量查询指定 turnIds 的预览摘要（上限 MAX_TURN_PREVIEW_BATCH）。 */
  getTurnsPreview(sessionId: string, turnIds: readonly string[], options?: EventTextTransformOptions): SessionTurnPreview[];
  /** 基于 session_turns 快速解析尾部分页 / 双向翻页 / 居中跳窗的精确 sequence 边界。 */
  resolveTimelinePageWindow(sessionId: string, options: TimelinePageOptions): ResolvedTimelineWindow;
}

/**
 * 旁挂可重建轮次索引仓储（`session_turns` + `session_turns_state`）。
 *
 * 设计约束：
 * - 不修改 `events` 原表任何旧行旧列；降级到旧版本 binary 时原库可无损启动。
 * - 启动期零阻塞：不在打开数据库时全库扫描，仅在写 `events` 时同事务增量维护、
 *   读旧会话时利用 `events_session_type_seq` 索引快速懒回填。
 */
export function createSessionTurnsStore(sqlite: Database.Database): SessionTurnsStore {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS session_turns (
      session_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      turn_id TEXT NOT NULL,
      task_id TEXT,
      user_event_id TEXT NOT NULL,
      start_sequence INTEGER NOT NULL,
      timestamp TEXT NOT NULL,
      origin TEXT,
      responder_name TEXT,
      PRIMARY KEY (session_id, start_sequence)
    );
    CREATE INDEX IF NOT EXISTS session_turns_session_idx ON session_turns(session_id, turn_index);
    CREATE INDEX IF NOT EXISTS session_turns_session_turn_id ON session_turns(session_id, turn_id);
    CREATE TABLE IF NOT EXISTS session_turns_state (
      session_id TEXT PRIMARY KEY,
      indexed_through_sequence INTEGER NOT NULL DEFAULT 0,
      total_turns INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);

  const stmtGetState = sqlite.prepare(
    'SELECT indexed_through_sequence, total_turns FROM session_turns_state WHERE session_id = ?'
  );
  const stmtUpsertState = sqlite.prepare(`
    INSERT INTO session_turns_state (session_id, indexed_through_sequence, total_turns, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      indexed_through_sequence = excluded.indexed_through_sequence,
      total_turns = excluded.total_turns,
      updated_at = excluded.updated_at
  `);
  const stmtAdvanceStateSeq = sqlite.prepare(
    'UPDATE session_turns_state SET indexed_through_sequence = ?, updated_at = ? WHERE session_id = ?'
  );
  const stmtLastTurn = sqlite.prepare(
    'SELECT turn_index, turn_id, task_id, user_event_id, start_sequence, timestamp, origin, responder_name FROM session_turns WHERE session_id = ? ORDER BY turn_index DESC LIMIT 1'
  );
  const stmtInsertTurn = sqlite.prepare(`
    INSERT OR IGNORE INTO session_turns (
      session_id, turn_index, turn_id, task_id, user_event_id, start_sequence, timestamp, origin, responder_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtEventsStats = sqlite.prepare(
    'SELECT count(*) AS total_events, coalesce(max(sequence), 0) AS max_seq FROM events WHERE session_id = ?'
  );
  const stmtScanUserTextAfter = sqlite.prepare(`
    SELECT id, sequence, timestamp, data
    FROM events
    WHERE session_id = ?
      AND type = 'text'
      AND sequence > ?
      AND json_extract(data, '$.role') = 'user'
    ORDER BY sequence ASC
  `);
  const stmtListAllTurns = sqlite.prepare(
    'SELECT turn_index, turn_id, task_id, user_event_id, start_sequence, timestamp, origin, responder_name FROM session_turns WHERE session_id = ? ORDER BY turn_index ASC'
  );
  const stmtGetTurnById = sqlite.prepare(
    'SELECT turn_index, turn_id, task_id, user_event_id, start_sequence, timestamp, origin, responder_name FROM session_turns WHERE session_id = ? AND turn_id = ? LIMIT 1'
  );
  const stmtGetTurnByIndex = sqlite.prepare(
    'SELECT turn_index, turn_id, task_id, user_event_id, start_sequence, timestamp, origin, responder_name FROM session_turns WHERE session_id = ? AND turn_index = ? LIMIT 1'
  );
  const stmtGetTurnAtOrBeforeSeq = sqlite.prepare(
    'SELECT turn_index, turn_id, task_id, user_event_id, start_sequence, timestamp, origin, responder_name FROM session_turns WHERE session_id = ? AND start_sequence <= ? ORDER BY start_sequence DESC LIMIT 1'
  );
  const stmtGetFirstTurnAfterSeq = sqlite.prepare(
    'SELECT turn_index, turn_id, task_id, user_event_id, start_sequence, timestamp, origin, responder_name FROM session_turns WHERE session_id = ? AND start_sequence > ? ORDER BY start_sequence ASC LIMIT 1'
  );
  const stmtGetLastTurnsBeforeSeq = sqlite.prepare(
    'SELECT turn_index, turn_id, task_id, user_event_id, start_sequence, timestamp, origin, responder_name FROM session_turns WHERE session_id = ? AND start_sequence < ? ORDER BY start_sequence DESC LIMIT ?'
  );
  const stmtGetNextTurnsAfterSeq = sqlite.prepare(
    'SELECT turn_index, turn_id, task_id, user_event_id, start_sequence, timestamp, origin, responder_name FROM session_turns WHERE session_id = ? AND start_sequence > ? ORDER BY start_sequence ASC LIMIT ?'
  );
  const stmtDeleteTurns = sqlite.prepare('DELETE FROM session_turns WHERE session_id = ?');
  const stmtDeleteState = sqlite.prepare('DELETE FROM session_turns_state WHERE session_id = ?');

  const stmtSingleEventBySeq = sqlite.prepare(
    'SELECT id, sequence, type, timestamp, data FROM events WHERE session_id = ? AND sequence = ? LIMIT 1'
  );
  const stmtTaskById = sqlite.prepare(
    'SELECT id, status, final_text, created_at, updated_at FROM tasks WHERE id = ? LIMIT 1'
  );
  const stmtTurnAssistantTexts = sqlite.prepare(`
    SELECT sequence, data
    FROM events
    WHERE session_id = ?
      AND type = 'text'
      AND sequence > ?
      AND sequence <= ?
      AND coalesce(json_extract(data, '$.role'), 'assistant') <> 'user'
    ORDER BY sequence ASC
    LIMIT ?
  `);
  const stmtTurnToolEvents = sqlite.prepare(`
    SELECT id, type, data
    FROM events
    WHERE session_id = ?
      AND type IN ('tool_call', 'tool_result')
      AND sequence > ?
      AND sequence <= ?
    ORDER BY sequence ASC
    LIMIT ?
  `);
  const stmtTurnHasError = sqlite.prepare(
    "SELECT 1 AS hit FROM events WHERE session_id = ? AND type = 'error' AND sequence > ? AND sequence <= ? LIMIT 1"
  );
  const stmtTurnPermissionEvents = sqlite.prepare(`
    SELECT id, data
    FROM events
    WHERE session_id = ?
      AND type = 'permission_request'
      AND sequence > ?
      AND sequence <= ?
    ORDER BY sequence ASC
    LIMIT ?
  `);
  const hasPermissionRequestsTable = Boolean(
    sqlite.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'permission_requests'").get()
  );
  const stmtPermissionRowStatus = hasPermissionRequestsTable
    ? sqlite.prepare('SELECT status FROM permission_requests WHERE id = ? LIMIT 1')
    : null;

  const maintainOnAppend = (event: AgentEvent): void => {
    const state = stmtGetState.get(event.sessionId) as SessionTurnsStateRow | undefined;
    const nowIso = event.timestamp || new Date().toISOString();

    if (!state) {
      // 仅对全新会话（首条事件 sequence === 1）立即初始化断点；
      // 若是对尚未回填的历史旧会话追加事件（sequence > 1），保持断点缺失，
      // 交由下一次读取触发完整懒回填，绝不让断点跳过未索引的旧历史。
      if (event.sequence !== 1) return;
      const meta = deriveUserTurnMeta(event);
      if (meta) {
        stmtInsertTurn.run(
          event.sessionId,
          1,
          meta.turnId,
          meta.taskId,
          event.id,
          event.sequence,
          event.timestamp,
          meta.origin,
          meta.responderName
        );
        stmtUpsertState.run(event.sessionId, event.sequence, 1, nowIso);
      } else {
        stmtUpsertState.run(event.sessionId, event.sequence, 0, nowIso);
      }
      return;
    }

    // 已经落后于当前写入序号（存在未同步空洞）时，不推进断点，等待下次读取补齐。
    if (event.sequence > state.indexed_through_sequence + 1) return;
    if (event.sequence <= state.indexed_through_sequence) return;

    const meta = deriveUserTurnMeta(event);
    if (!meta) {
      // 高频路径（thinking / assistant text / tool chunk）：仅单行主键更新断点，零二级索引写放大。
      stmtAdvanceStateSeq.run(event.sequence, nowIso, event.sessionId);
      return;
    }

    const lastTurn = stmtLastTurn.get(event.sessionId) as SessionTurnRow | undefined;
    // 同 taskId 的连续用户文本会被前端合并为同一轮，不重复新增 turn_index。
    if (lastTurn && meta.taskId && lastTurn.task_id === meta.taskId) {
      stmtAdvanceStateSeq.run(event.sequence, nowIso, event.sessionId);
      return;
    }

    const nextIndex = state.total_turns + 1;
    stmtInsertTurn.run(
      event.sessionId,
      nextIndex,
      meta.turnId,
      meta.taskId,
      event.id,
      event.sequence,
      event.timestamp,
      meta.origin,
      meta.responderName
    );
    stmtUpsertState.run(event.sessionId, event.sequence, nextIndex, nowIso);
  };

  const backfillTx = sqlite.transaction((sessionId: string, maxSeq: number) => {
    const state = stmtGetState.get(sessionId) as SessionTurnsStateRow | undefined;
    const fromSeq = state?.indexed_through_sequence ?? 0;
    if (state && fromSeq >= maxSeq) {
      return state.total_turns;
    }

    let totalTurns = state?.total_turns ?? 0;
    let lastTaskId: string | null = null;
    if (totalTurns > 0) {
      const last = stmtLastTurn.get(sessionId) as SessionTurnRow | undefined;
      lastTaskId = last?.task_id ?? null;
    }

    const rows = stmtScanUserTextAfter.all(sessionId, fromSeq) as Array<{
      id: string;
      sequence: number;
      timestamp: string;
      data: string;
    }>;

    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.data);
      } catch {
        continue;
      }
      const meta = deriveUserTurnMeta({
        id: row.id,
        sequence: row.sequence,
        type: 'text',
        timestamp: row.timestamp,
        data: parsed
      });
      if (!meta) continue;
      if (meta.taskId && lastTaskId === meta.taskId) continue;
      totalTurns += 1;
      lastTaskId = meta.taskId;
      stmtInsertTurn.run(
        sessionId,
        totalTurns,
        meta.turnId,
        meta.taskId,
        row.id,
        row.sequence,
        row.timestamp,
        meta.origin,
        meta.responderName
      );
    }

    stmtUpsertState.run(sessionId, maxSeq, totalTurns, new Date().toISOString());
    return totalTurns;
  });

  const ensureSynced = (sessionId: string): { totalTurns: number; totalEvents: number; latestSequence: number } => {
    const stats = stmtEventsStats.get(sessionId) as { total_events: number; max_seq: number };
    const totalEvents = stats.total_events;
    const latestSequence = stats.max_seq;
    if (totalEvents === 0) {
      return { totalTurns: 0, totalEvents: 0, latestSequence: 0 };
    }
    const state = stmtGetState.get(sessionId) as SessionTurnsStateRow | undefined;
    if (state && state.indexed_through_sequence >= latestSequence) {
      return { totalTurns: state.total_turns, totalEvents, latestSequence };
    }
    const totalTurns = backfillTx(sessionId, latestSequence);
    return { totalTurns, totalEvents, latestSequence };
  };

  const listTurnsIndex = (sessionId: string): SessionTurnsIndex => {
    const { totalTurns, totalEvents, latestSequence } = ensureSynced(sessionId);
    if (totalTurns === 0) {
      return { sessionId, totalTurns: 0, totalEvents, latestSequence, turns: [] };
    }
    const rows = stmtListAllTurns.all(sessionId) as SessionTurnRow[];
    const turns: SessionTurnIndexEntry[] = rows.map((row, idx) => {
      const next = rows[idx + 1];
      const endSequence = next ? Math.max(row.start_sequence, next.start_sequence - 1) : Math.max(row.start_sequence, latestSequence);
      return {
        turnIndex: row.turn_index,
        turnId: row.turn_id,
        ...(row.task_id ? { taskId: row.task_id } : {}),
        startSequence: row.start_sequence,
        endSequence,
        timestamp: row.timestamp,
        ...(row.origin ? { origin: row.origin } : {}),
        ...(row.responder_name ? { responderName: row.responder_name } : {})
      };
    });
    return {
      sessionId,
      totalTurns: turns.length,
      totalEvents,
      latestSequence,
      turns
    };
  };

  const getTurnsPreview = (sessionId: string, rawTurnIds: readonly string[], options?: EventTextTransformOptions): SessionTurnPreview[] => {
    const transformText = options?.transformText;
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of rawTurnIds) {
      const trimmed = id.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      uniqueIds.push(trimmed);
      if (uniqueIds.length >= MAX_TURN_PREVIEW_BATCH) break;
    }
    if (!uniqueIds.length) return [];

    const { totalTurns, latestSequence } = ensureSynced(sessionId);
    if (totalTurns === 0) return [];

    const previews: SessionTurnPreview[] = [];
    for (const turnId of uniqueIds) {
      const row = stmtGetTurnById.get(sessionId, turnId) as SessionTurnRow | undefined;
      if (!row) continue;

      const nextTurn = stmtGetTurnByIndex.get(sessionId, row.turn_index + 1) as SessionTurnRow | undefined;
      const endSequence = nextTurn
        ? Math.max(row.start_sequence, nextTurn.start_sequence - 1)
        : Math.max(row.start_sequence, latestSequence);

      const anchorEvent = stmtSingleEventBySeq.get(sessionId, row.start_sequence) as { data: string; timestamp: string } | undefined;
      let userText = '';
      if (anchorEvent) {
        try {
          const parsed = recordOf(JSON.parse(anchorEvent.data));
          if (typeof parsed?.text === 'string') {
            const rawUser = transformText ? transformText(parsed.text) : parsed.text;
            userText = clipChars(rawUser, MAX_PREVIEW_USER_CHARS);
          }
        } catch {
          // ignore malformed row
        }
      }

      const task = row.task_id
        ? (stmtTaskById.get(row.task_id) as { id: string; status: string; final_text: string | null; created_at: string; updated_at: string } | undefined)
        : undefined;

      let assistantText = '';
      if (task?.final_text?.trim()) {
        const safeFinal = transformText ? transformText(task.final_text) : task.final_text;
        assistantText = clipChars(safeFinal, MAX_PREVIEW_ASSISTANT_CHARS);
      } else {
        const textRows = stmtTurnAssistantTexts.all(sessionId, row.start_sequence, endSequence, MAX_PREVIEW_TEXT_SCAN) as Array<{ sequence: number; data: string }>;
        if (textRows.length > 0) {
          // 按序号顺序合并本轮 assistant text 分片预览（最多累积 2 倍预览长度的文本）。
          // 分享视图必须在合并前逐片脱敏，防止相邻无换行分片拼接破坏 `^\[文件\]` 行首锚点。
          const chunks: string[] = [];
          let totalLen = 0;
          for (const tr of textRows) {
            try {
              const parsed = recordOf(JSON.parse(tr.data));
              const rawText = typeof parsed?.text === 'string' ? parsed.text : '';
              if (!rawText) continue;
              const text = transformText ? transformText(rawText) : rawText;
              chunks.push(text);
              totalLen += text.length;
              if (totalLen >= MAX_PREVIEW_ASSISTANT_CHARS * 2) break;
            } catch {
              // ignore
            }
          }
          const joined = chunks.join('').trim();
          const finalText = transformText ? transformText(joined) : joined;
          assistantText = clipChars(finalText, MAX_PREVIEW_ASSISTANT_CHARS);
        }
      }

      // 按 tool_call / tool_result 的 data.id 聚合每条工具调用的最终状态，过滤掉最终失败/出错的写改工具。
      const toolRows = stmtTurnToolEvents.all(sessionId, row.start_sequence, endSequence, MAX_PREVIEW_TOOL_SCAN) as Array<{ id: string; type: string; data: string }>;
      const aggregatedTools = new Map<string, Record<string, unknown>>();
      const toolOrder: string[] = [];
      for (const toolRow of toolRows) {
        try {
          const parsed = recordOf(JSON.parse(toolRow.data));
          if (!parsed) continue;
          const toolKey = (typeof parsed.id === 'string' && parsed.id)
            ? parsed.id
            : (typeof parsed.toolCallId === 'string' && parsed.toolCallId)
              ? parsed.toolCallId
              : toolRow.id;
          const prev = aggregatedTools.get(toolKey);
          if (!prev) {
            toolOrder.push(toolKey);
            aggregatedTools.set(toolKey, { ...parsed });
          } else {
            const merged: Record<string, unknown> = { ...prev };
            for (const [k, v] of Object.entries(parsed)) {
              if (v !== undefined && v !== null) merged[k] = v;
            }
            aggregatedTools.set(toolKey, merged);
          }
        } catch {
          // ignore
        }
      }
      const editedFiles: string[] = [];
      const seenFiles = new Set<string>();
      for (const toolKey of toolOrder) {
        const finalTool = aggregatedTools.get(toolKey);
        if (!finalTool) continue;
        for (const base of extractEditedFileBasenamesFromToolData(finalTool)) {
          if (!seenFiles.has(base)) {
            seenFiles.add(base);
            editedFiles.push(base);
          }
        }
      }

      const hasError = Boolean(stmtTurnHasError.get(sessionId, row.start_sequence, endSequence));

      // 按 data.id 聚合本轮 permission_request 的最终状态，并核查 permission_requests 表最新持久化状态：
      // events 表是 append-only 日志，已批准/已拒绝的权限确认仍留有早期 pending 事件，绝不能据此误标 waiting。
      const permRows = stmtTurnPermissionEvents.all(sessionId, row.start_sequence, endSequence, MAX_PREVIEW_PERMISSION_SCAN) as Array<{ id: string; data: string }>;
      const permLatestStatus = new Map<string, { rawId?: string; status: string }>();
      for (const permRow of permRows) {
        try {
          const parsed = recordOf(JSON.parse(permRow.data));
          if (!parsed) continue;
          const rawPermId = typeof parsed.id === 'string' && parsed.id ? parsed.id : undefined;
          const permKey = rawPermId ?? permRow.id;
          const statusVal = typeof parsed.status === 'string' ? parsed.status : 'pending';
          permLatestStatus.set(permKey, { ...(rawPermId ? { rawId: rawPermId } : {}), status: statusVal });
        } catch {
          // ignore
        }
      }
      let hasPendingPerm = false;
      for (const entry of permLatestStatus.values()) {
        let effectiveStatus = entry.status;
        if (entry.rawId && stmtPermissionRowStatus) {
          const persisted = stmtPermissionRowStatus.get(`${sessionId}:${entry.rawId}`) as { status: string } | undefined;
          if (persisted?.status) {
            effectiveStatus = persisted.status;
          }
        }
        if (effectiveStatus === 'pending') {
          hasPendingPerm = true;
          break;
        }
      }

      const status = mapTaskStatusToPreview(task?.status, hasError, hasPendingPerm);

      previews.push({
        turnId: row.turn_id,
        turnIndex: row.turn_index,
        startSequence: row.start_sequence,
        endSequence,
        timestamp: task?.created_at || row.timestamp,
        ...(row.origin ? { origin: row.origin } : {}),
        ...(row.responder_name ? { responderName: row.responder_name } : {}),
        userText,
        assistantText,
        status,
        editedFiles
      });
    }

    return previews;
  };

  const resolveTimelinePageWindow = (sessionId: string, options: TimelinePageOptions): ResolvedTimelineWindow => {
    const { totalTurns, totalEvents, latestSequence } = ensureSynced(sessionId);
    if (totalEvents === 0) {
      return {
        startSequence: null,
        endSequenceExclusive: null,
        hasMoreBefore: false,
        hasMoreAfter: false,
        totalEvents: 0,
        totalTurns: 0,
        latestSequence: 0
      };
    }

    // Mode 1: Centered jump window (aroundTurn or aroundSeq)
    if (options.aroundTurn !== undefined || options.aroundSeq !== undefined) {
      const radius = Math.max(
        1,
        Math.min(MAX_AROUND_RADIUS_TURNS, Math.trunc(options.radiusTurns ?? DEFAULT_AROUND_RADIUS_TURNS))
      );
      if (totalTurns === 0) {
        return {
          startSequence: 1,
          endSequenceExclusive: null,
          hasMoreBefore: false,
          hasMoreAfter: false,
          totalEvents,
          totalTurns: 0,
          latestSequence,
          ...(options.aroundTurn !== undefined ? { turnNotFound: true } : {})
        };
      }

      let anchor: SessionTurnRow | undefined;
      if (options.aroundTurn !== undefined) {
        anchor = stmtGetTurnById.get(sessionId, options.aroundTurn) as SessionTurnRow | undefined;
        if (!anchor) {
          return {
            startSequence: null,
            endSequenceExclusive: null,
            hasMoreBefore: false,
            hasMoreAfter: false,
            totalEvents,
            totalTurns,
            latestSequence,
            turnNotFound: true
          };
        }
      } else {
        const seq = Math.max(1, Math.trunc(options.aroundSeq!));
        anchor = (stmtGetTurnAtOrBeforeSeq.get(sessionId, seq) as SessionTurnRow | undefined)
          ?? (stmtGetTurnByIndex.get(sessionId, 1) as SessionTurnRow | undefined);
      }

      if (!anchor) {
        return {
          startSequence: null,
          endSequenceExclusive: null,
          hasMoreBefore: false,
          hasMoreAfter: false,
          totalEvents,
          totalTurns,
          latestSequence,
          turnNotFound: true
        };
      }

      const startTurnIdx = Math.max(1, anchor.turn_index - radius);
      const endTurnIdx = Math.min(totalTurns, anchor.turn_index + radius);
      const startTurn = stmtGetTurnByIndex.get(sessionId, startTurnIdx) as SessionTurnRow | undefined;
      const afterEndTurn = endTurnIdx < totalTurns
        ? (stmtGetTurnByIndex.get(sessionId, endTurnIdx + 1) as SessionTurnRow | undefined)
        : undefined;

      // 包含第 1 轮之前的前置系统事件（例如 commands 状态事件），保证跳转到会话开头时无遗漏。
      // 索引异常缺行时安全回退到锚点或序首，避免空引用崩溃。
      const startSequence = startTurnIdx === 1 ? 1 : (startTurn?.start_sequence ?? anchor.start_sequence);
      const endSequenceExclusive = afterEndTurn ? afterEndTurn.start_sequence : null;

      return {
        startSequence,
        endSequenceExclusive,
        hasMoreBefore: startTurnIdx > 1 && Boolean(startTurn),
        hasMoreAfter: endTurnIdx < totalTurns && Boolean(afterEndTurn),
        totalEvents,
        totalTurns,
        latestSequence,
        anchorTurnId: anchor.turn_id,
        anchorSequence: anchor.start_sequence
      };
    }

    const clampedTurns = Math.max(1, Math.min(200, Math.trunc(options.tailTurns ?? 30)));

    if (totalTurns === 0) {
      return {
        startSequence: null,
        endSequenceExclusive: options.before ?? null,
        hasMoreBefore: false,
        hasMoreAfter: false,
        totalEvents,
        totalTurns: 0,
        latestSequence,
        noTurnsFallback: true
      };
    }

    // Mode 2: Forward paging (`after` cursor, used when scrolling DOWN in a detached window)
    if (options.after !== undefined) {
      const afterSeq = Math.max(0, Math.trunc(options.after));
      const nextTurns = stmtGetNextTurnsAfterSeq.all(sessionId, afterSeq, clampedTurns + 1) as SessionTurnRow[];
      if (nextTurns.length === 0) {
        // 没有更晚的完整轮次锚点；若 afterSeq 之后还有尾部残留事件，一次返回完。
        return {
          startSequence: afterSeq + 1,
          endSequenceExclusive: null,
          hasMoreBefore: afterSeq > 0,
          hasMoreAfter: false,
          totalEvents,
          totalTurns,
          latestSequence
        };
      }
      const hasMoreAfter = nextTurns.length > clampedTurns;
      const endSequenceExclusive = hasMoreAfter ? nextTurns[clampedTurns]!.start_sequence : null;
      return {
        startSequence: afterSeq + 1,
        endSequenceExclusive,
        hasMoreBefore: afterSeq > 0,
        hasMoreAfter,
        totalEvents,
        totalTurns,
        latestSequence
      };
    }

    // Mode 3: Backward paging (`before` cursor)
    if (options.before !== undefined) {
      const beforeSeq = Math.max(1, Math.trunc(options.before));
      const earlierTurns = stmtGetLastTurnsBeforeSeq.all(sessionId, beforeSeq, clampedTurns + 1) as SessionTurnRow[];
      if (earlierTurns.length === 0) {
        return {
          startSequence: 1,
          endSequenceExclusive: beforeSeq,
          hasMoreBefore: false,
          hasMoreAfter: beforeSeq <= latestSequence,
          totalEvents,
          totalTurns,
          latestSequence
        };
      }
      const hasMoreBefore = earlierTurns.length > clampedTurns;
      const oldestInPage = hasMoreBefore ? earlierTurns[clampedTurns - 1]! : earlierTurns[earlierTurns.length - 1]!;
      const startSequence = hasMoreBefore ? oldestInPage.start_sequence : 1;
      const firstAfterBefore = stmtGetFirstTurnAfterSeq.get(sessionId, beforeSeq - 1) as SessionTurnRow | undefined;
      return {
        startSequence,
        endSequenceExclusive: beforeSeq,
        hasMoreBefore,
        hasMoreAfter: Boolean(firstAfterBefore) || beforeSeq <= latestSequence,
        totalEvents,
        totalTurns,
        latestSequence
      };
    }

    // Mode 4: Default initial tail page (`tailTurns`, no cursor)
    if (totalTurns > clampedTurns) {
      const startTurnIdx = totalTurns - clampedTurns + 1;
      const startTurn = stmtGetTurnByIndex.get(sessionId, startTurnIdx) as SessionTurnRow | undefined;
      if (startTurn) {
        return {
          startSequence: startTurn.start_sequence,
          endSequenceExclusive: null,
          hasMoreBefore: true,
          hasMoreAfter: false,
          totalEvents,
          totalTurns,
          latestSequence
        };
      }
    }

    return {
      startSequence: 1,
      endSequenceExclusive: null,
      hasMoreBefore: false,
      hasMoreAfter: false,
      totalEvents,
      totalTurns,
      latestSequence
    };
  };

  return {
    maintainOnAppend,
    deleteBySession(sessionId: string) {
      stmtDeleteTurns.run(sessionId);
      stmtDeleteState.run(sessionId);
    },
    ensureSynced,
    listTurnsIndex,
    getTurnsPreview,
    resolveTimelinePageWindow
  };
}
