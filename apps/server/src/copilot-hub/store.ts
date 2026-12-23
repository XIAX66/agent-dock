import { configureWalDatabase, openDatabase } from '@agent-dock/agent-dock-storage';
import { makeId, now } from '@agent-dock/agent-dock-shared';
import type {
  CopilotInboxCardState,
  StewardActionProposal,
  StewardLogEntry,
  StewardLogDiff,
  StewardPreference,
  StewardProposalKind,
  WorkstreamBall,
  WorkstreamDeliverable,
  WorkstreamLink,
  WorkstreamRecord,
  WorkstreamStatus
} from './types.js';

/**
 * Copilot Hub 的唯一真源：决策收件箱的卡片状态索引、Workstream 事项表与关联映射、
 * 看板管家的持久偏好与可撤销审计日志。管家会话本身是无状态推理引擎，换代时只从这里重载，
 * 因此可以做到「零失忆静默换代」。
 */
export const COPILOT_HUB_SCHEMA = `
  CREATE TABLE IF NOT EXISTS hub_settings (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS hub_inbox_cards (
    session_id TEXT NOT NULL, plugin_id TEXT NOT NULL, instance_id TEXT NOT NULL,
    task_id TEXT, turn_index INTEGER NOT NULL DEFAULT 0, title TEXT, risk TEXT,
    state TEXT NOT NULL DEFAULT 'pending', reason TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (session_id, plugin_id, instance_id)
  );
  CREATE INDEX IF NOT EXISTS hub_inbox_cards_state ON hub_inbox_cards(session_id, state, turn_index);
  CREATE TABLE IF NOT EXISTS hub_workstreams (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, title_locked INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open', ball TEXT NOT NULL DEFAULT 'ai_working',
    stage TEXT NOT NULL DEFAULT '', stage_trail TEXT NOT NULL DEFAULT '[]', stage_index INTEGER NOT NULL DEFAULT 0,
    progress TEXT NOT NULL DEFAULT '', next_action TEXT NOT NULL DEFAULT '', blocker TEXT,
    pinned INTEGER NOT NULL DEFAULT 0, stalled_since TEXT, group_key TEXT, cwd TEXT, branch TEXT,
    deliverables TEXT NOT NULL DEFAULT '[]', card_ids TEXT NOT NULL DEFAULT '[]',
    completion_proposed INTEGER NOT NULL DEFAULT 0,
    last_activity_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    closed_at TEXT, closed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS hub_workstreams_status ON hub_workstreams(status, updated_at);
  CREATE TABLE IF NOT EXISTS hub_workstream_links (
    workstream_id TEXT NOT NULL, entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'primary', linked_by TEXT NOT NULL DEFAULT 'steward', created_at TEXT NOT NULL,
    PRIMARY KEY (workstream_id, entity_kind, entity_id)
  );
  CREATE INDEX IF NOT EXISTS hub_workstream_links_entity ON hub_workstream_links(entity_kind, entity_id);
  CREATE TABLE IF NOT EXISTS hub_steward_prefs (
    id TEXT PRIMARY KEY, text TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS hub_steward_logs (
    id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 1, workstream_id TEXT,
    action TEXT NOT NULL, summary TEXT NOT NULL, actor TEXT NOT NULL DEFAULT 'steward',
    diff TEXT, reverted_at TEXT, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS hub_steward_logs_created ON hub_steward_logs(created_at);
  CREATE TABLE IF NOT EXISTS hub_steward_proposals (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, summary TEXT NOT NULL, reason TEXT,
    workstream_ids TEXT, session_ids TEXT, target_title TEXT, archive_linked_sessions INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, resolved_at TEXT
  );
  CREATE INDEX IF NOT EXISTS hub_steward_proposals_status ON hub_steward_proposals(status, created_at);
`;

interface WorkstreamRow {
  id: string; title: string; title_locked: number; status: string; ball: string; stage: string; stage_trail: string;
  stage_index: number; progress: string; next_action: string; blocker: string | null; pinned: number;
  stalled_since: string | null; group_key: string | null; cwd: string | null; branch: string | null;
  deliverables: string; card_ids: string; completion_proposed: number; last_activity_at: string;
  created_at: string; updated_at: string; closed_at: string | null; closed_by: string | null;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function rowToWorkstream(row: WorkstreamRow): WorkstreamRecord {
  return {
    id: row.id,
    title: row.title,
    titleLocked: row.title_locked === 1,
    status: row.status as WorkstreamStatus,
    ball: row.ball as WorkstreamBall,
    stage: row.stage,
    stageTrail: parseJson<string[]>(row.stage_trail, []),
    stageIndex: row.stage_index,
    progress: row.progress,
    nextAction: row.next_action,
    ...(row.blocker ? { blocker: row.blocker } : {}),
    pinned: row.pinned === 1,
    ...(row.stalled_since ? { stalledSince: row.stalled_since } : {}),
    ...(row.group_key ? { groupKey: row.group_key } : {}),
    ...(row.cwd ? { cwd: row.cwd } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    deliverables: parseJson<WorkstreamDeliverable[]>(row.deliverables, []),
    cardIds: parseJson<string[]>(row.card_ids, []),
    completionProposed: row.completion_proposed === 1,
    lastActivityAt: row.last_activity_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.closed_at ? { closedAt: row.closed_at } : {}),
    ...(row.closed_by ? { closedBy: row.closed_by as 'user' } : {})
  };
}

export class CopilotHubStore {
  private readonly sqlite;

  constructor(filename: string) {
    this.sqlite = openDatabase(filename);
    configureWalDatabase(this.sqlite, filename);
    this.sqlite.exec(COPILOT_HUB_SCHEMA);
    // 兼容既有数据库升级：补齐 archive_linked_sessions 列。
    const proposalCols = this.sqlite.prepare('PRAGMA table_info(hub_steward_proposals)').all() as Array<{ name: string }>;
    if (!proposalCols.some(col => col.name === 'archive_linked_sessions')) {
      this.sqlite.exec('ALTER TABLE hub_steward_proposals ADD COLUMN archive_linked_sessions INTEGER NOT NULL DEFAULT 0');
    }
  }

  close() { this.sqlite.close(); }

  transaction<T>(work: () => T): T {
    return this.sqlite.transaction(work)();
  }

  getSetting(key: string): string | undefined {
    const row = this.sqlite.prepare('SELECT value FROM hub_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string) {
    this.sqlite.prepare(`INSERT INTO hub_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, value, now());
  }

  getJson<T>(key: string, fallback: T): T { return parseJson(this.getSetting(key), fallback); }
  setJson(key: string, value: unknown) { this.setSetting(key, JSON.stringify(value)); }

  // ---------------------------------------------------------------- inbox cards

  listInboxStates(sessionId: string): Map<string, { state: CopilotInboxCardState; reason?: string; taskId?: string; turnIndex: number; title?: string; risk?: string }> {
    const rows = this.sqlite.prepare('SELECT plugin_id, instance_id, task_id, turn_index, title, risk, state, reason FROM hub_inbox_cards WHERE session_id = ?')
      .all(sessionId) as Array<{
        plugin_id: string; instance_id: string; task_id: string | null; turn_index: number;
        title: string | null; risk: string | null; state: string; reason: string | null;
      }>;
    const map = new Map<string, { state: CopilotInboxCardState; reason?: string; taskId?: string; turnIndex: number; title?: string; risk?: string }>();
    for (const row of rows) {
      map.set(`${row.plugin_id}:${row.instance_id}`, {
        state: row.state as CopilotInboxCardState,
        turnIndex: row.turn_index,
        ...(row.task_id ? { taskId: row.task_id } : {}),
        ...(row.title ? { title: row.title } : {}),
        ...(row.risk ? { risk: row.risk } : {}),
        ...(row.reason ? { reason: row.reason } : {})
      });
    }
    return map;
  }

  /** 在单事务内批量同步变更的收件箱卡片状态，避免逐卡开启隐式写事务。 */
  upsertInboxCardsBatch(inputs: Array<{
    sessionId: string; pluginId: string; instanceId: string; taskId?: string; turnIndex: number;
    title?: string; risk?: string; state?: CopilotInboxCardState; reason?: string;
  }>) {
    if (!inputs.length) return;
    this.sqlite.transaction(() => {
      for (const item of inputs) this.upsertInboxCard(item);
    })();
  }

  upsertInboxCard(input: {
    sessionId: string; pluginId: string; instanceId: string; taskId?: string; turnIndex: number;
    title?: string; risk?: string; state?: CopilotInboxCardState; reason?: string;
  }) {
    const at = now();
    const existing = this.sqlite.prepare('SELECT state FROM hub_inbox_cards WHERE session_id = ? AND plugin_id = ? AND instance_id = ?')
      .get(input.sessionId, input.pluginId, input.instanceId) as { state: string } | undefined;
    if (existing) {
      const nextState = input.state ?? existing.state;
      this.sqlite.prepare(`UPDATE hub_inbox_cards SET task_id = COALESCE(?, task_id), turn_index = ?, title = COALESCE(?, title),
        risk = COALESCE(?, risk), state = ?, reason = COALESCE(?, reason), updated_at = ?
        WHERE session_id = ? AND plugin_id = ? AND instance_id = ?`)
        .run(input.taskId ?? null, input.turnIndex, input.title ?? null, input.risk ?? null, nextState, input.reason ?? null, at,
          input.sessionId, input.pluginId, input.instanceId);
      return;
    }
    this.sqlite.prepare(`INSERT INTO hub_inbox_cards (session_id, plugin_id, instance_id, task_id, turn_index, title, risk, state, reason, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.sessionId, input.pluginId, input.instanceId, input.taskId ?? null, input.turnIndex, input.title ?? null,
        input.risk ?? null, input.state ?? 'pending', input.reason ?? null, at, at);
  }

  setInboxState(sessionId: string, pluginId: string, instanceId: string, state: CopilotInboxCardState, reason?: string) {
    const changed = this.sqlite.prepare(`UPDATE hub_inbox_cards SET state = ?, reason = ?, updated_at = ?
      WHERE session_id = ? AND plugin_id = ? AND instance_id = ?`).run(state, reason ?? null, now(), sessionId, pluginId, instanceId).changes;
    if (!changed) this.upsertInboxCard({ sessionId, pluginId, instanceId, turnIndex: 0, state, ...(reason ? { reason } : {}) });
  }

  // ---------------------------------------------------------------- workstreams

  listWorkstreams(options: { includeDismissed?: boolean } = {}): WorkstreamRecord[] {
    const rows = (options.includeDismissed
      ? this.sqlite.prepare('SELECT * FROM hub_workstreams ORDER BY created_at ASC').all()
      : this.sqlite.prepare("SELECT * FROM hub_workstreams WHERE status != 'dismissed' ORDER BY created_at ASC").all()) as WorkstreamRow[];
    return rows.map(rowToWorkstream);
  }

  getWorkstream(id: string): WorkstreamRecord | undefined {
    const row = this.sqlite.prepare('SELECT * FROM hub_workstreams WHERE id = ?').get(id) as WorkstreamRow | undefined;
    return row ? rowToWorkstream(row) : undefined;
  }

  createWorkstream(input: Partial<WorkstreamRecord> & { title: string }): WorkstreamRecord {
    const at = now();
    const record: WorkstreamRecord = {
      id: input.id ?? makeId('ws'),
      title: input.title,
      titleLocked: input.titleLocked ?? false,
      status: input.status ?? 'open',
      ball: input.ball ?? 'ai_working',
      stage: input.stage ?? '',
      stageTrail: input.stageTrail ?? [],
      stageIndex: input.stageIndex ?? 0,
      progress: input.progress ?? '',
      nextAction: input.nextAction ?? '',
      pinned: input.pinned ?? false,
      deliverables: input.deliverables ?? [],
      cardIds: input.cardIds ?? [],
      completionProposed: input.completionProposed ?? false,
      lastActivityAt: input.lastActivityAt ?? at,
      createdAt: input.createdAt ?? at,
      updatedAt: at,
      ...(input.groupKey ? { groupKey: input.groupKey } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.branch ? { branch: input.branch } : {})
    };
    this.saveWorkstream(record);
    return record;
  }

  saveWorkstream(ws: WorkstreamRecord) {
    this.sqlite.prepare(`INSERT INTO hub_workstreams (id, title, title_locked, status, ball, stage, stage_trail, stage_index, progress,
      next_action, blocker, pinned, stalled_since, group_key, cwd, branch, deliverables, card_ids, completion_proposed,
      last_activity_at, created_at, updated_at, closed_at, closed_by)
      VALUES (@id, @title, @title_locked, @status, @ball, @stage, @stage_trail, @stage_index, @progress, @next_action, @blocker,
      @pinned, @stalled_since, @group_key, @cwd, @branch, @deliverables, @card_ids, @completion_proposed, @last_activity_at,
      @created_at, @updated_at, @closed_at, @closed_by)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, title_locked = excluded.title_locked, status = excluded.status,
      ball = excluded.ball, stage = excluded.stage, stage_trail = excluded.stage_trail, stage_index = excluded.stage_index,
      progress = excluded.progress, next_action = excluded.next_action, blocker = excluded.blocker, pinned = excluded.pinned,
      stalled_since = excluded.stalled_since, group_key = excluded.group_key, cwd = excluded.cwd, branch = excluded.branch,
      deliverables = excluded.deliverables, card_ids = excluded.card_ids, completion_proposed = excluded.completion_proposed,
      last_activity_at = excluded.last_activity_at, updated_at = excluded.updated_at, closed_at = excluded.closed_at,
      closed_by = excluded.closed_by`).run({
      id: ws.id,
      title: ws.title,
      title_locked: ws.titleLocked ? 1 : 0,
      status: ws.status,
      ball: ws.ball,
      stage: ws.stage,
      stage_trail: JSON.stringify(ws.stageTrail),
      stage_index: ws.stageIndex,
      progress: ws.progress,
      next_action: ws.nextAction,
      blocker: ws.blocker ?? null,
      pinned: ws.pinned ? 1 : 0,
      stalled_since: ws.stalledSince ?? null,
      group_key: ws.groupKey ?? null,
      cwd: ws.cwd ?? null,
      branch: ws.branch ?? null,
      deliverables: JSON.stringify(ws.deliverables),
      card_ids: JSON.stringify(ws.cardIds),
      completion_proposed: ws.completionProposed ? 1 : 0,
      last_activity_at: ws.lastActivityAt,
      created_at: ws.createdAt,
      updated_at: now(),
      closed_at: ws.closedAt ?? null,
      closed_by: ws.closedBy ?? null
    });
  }

  listLinks(workstreamId?: string): WorkstreamLink[] {
    const rows = (workstreamId
      ? this.sqlite.prepare('SELECT * FROM hub_workstream_links WHERE workstream_id = ? ORDER BY created_at ASC').all(workstreamId)
      : this.sqlite.prepare('SELECT * FROM hub_workstream_links ORDER BY created_at ASC').all()) as Array<{
        workstream_id: string; entity_kind: string; entity_id: string; role: string; linked_by: string; created_at: string;
      }>;
    return rows.map(row => ({
      workstreamId: row.workstream_id,
      entityKind: row.entity_kind as WorkstreamLink['entityKind'],
      entityId: row.entity_id,
      role: row.role,
      linkedBy: row.linked_by as WorkstreamLink['linkedBy'],
      createdAt: row.created_at
    }));
  }

  findLinkByEntity(entityKind: WorkstreamLink['entityKind'], entityId: string): WorkstreamLink | undefined {
    const row = this.sqlite.prepare(
      'SELECT * FROM hub_workstream_links WHERE entity_kind = ? AND entity_id = ? ORDER BY created_at ASC LIMIT 1'
    ).get(entityKind, entityId) as {
      workstream_id: string; entity_kind: string; entity_id: string; role: string; linked_by: string; created_at: string;
    } | undefined;
    if (!row) return undefined;
    return {
      workstreamId: row.workstream_id,
      entityKind: row.entity_kind as WorkstreamLink['entityKind'],
      entityId: row.entity_id,
      role: row.role,
      linkedBy: row.linked_by as WorkstreamLink['linkedBy'],
      createdAt: row.created_at
    };
  }

  addLink(link: Omit<WorkstreamLink, 'createdAt'> & { createdAt?: string }) {
    this.sqlite.prepare(`INSERT OR IGNORE INTO hub_workstream_links (workstream_id, entity_kind, entity_id, role, linked_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(link.workstreamId, link.entityKind, link.entityId, link.role, link.linkedBy, link.createdAt ?? now());
  }

  removeLink(workstreamId: string, entityKind: WorkstreamLink['entityKind'], entityId: string) {
    this.sqlite.prepare('DELETE FROM hub_workstream_links WHERE workstream_id = ? AND entity_kind = ? AND entity_id = ?')
      .run(workstreamId, entityKind, entityId);
  }

  // ---------------------------------------------------------------- steward prefs & logs

  listPrefs(): StewardPreference[] {
    const rows = this.sqlite.prepare('SELECT * FROM hub_steward_prefs ORDER BY created_at DESC').all() as Array<{ id: string; text: string; created_at: string }>;
    return rows.map(row => ({ id: row.id, text: row.text, createdAt: row.created_at }));
  }

  addPref(text: string): StewardPreference {
    const pref = { id: makeId('pref'), text, createdAt: now() };
    this.sqlite.prepare('INSERT INTO hub_steward_prefs (id, text, created_at) VALUES (?, ?, ?)').run(pref.id, pref.text, pref.createdAt);
    return pref;
  }

  deletePref(id: string): boolean {
    return this.sqlite.prepare('DELETE FROM hub_steward_prefs WHERE id = ?').run(id).changes > 0;
  }

  listLogs(limit = 80): StewardLogEntry[] {
    const rows = this.sqlite.prepare('SELECT * FROM hub_steward_logs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as Array<{
      id: string; generation: number; workstream_id: string | null; action: string; summary: string; actor: string;
      diff: string | null; reverted_at: string | null; created_at: string;
    }>;
    return rows.map(row => ({
      id: row.id,
      generation: row.generation,
      ...(row.workstream_id ? { workstreamId: row.workstream_id } : {}),
      action: row.action,
      summary: row.summary,
      actor: row.actor as StewardLogEntry['actor'],
      ...(row.diff ? { diff: parseJson<StewardLogDiff | undefined>(row.diff, undefined) } : {}),
      ...(row.reverted_at ? { revertedAt: row.reverted_at } : {}),
      createdAt: row.created_at
    }));
  }

  getLog(id: string): StewardLogEntry | undefined {
    const row = this.sqlite.prepare('SELECT * FROM hub_steward_logs WHERE id = ?').get(id) as {
      id: string; generation: number; workstream_id: string | null; action: string; summary: string; actor: string;
      diff: string | null; reverted_at: string | null; created_at: string;
    } | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      generation: row.generation,
      ...(row.workstream_id ? { workstreamId: row.workstream_id } : {}),
      action: row.action,
      summary: row.summary,
      actor: row.actor as StewardLogEntry['actor'],
      ...(row.diff ? { diff: parseJson<StewardLogDiff | undefined>(row.diff, undefined) } : {}),
      ...(row.reverted_at ? { revertedAt: row.reverted_at } : {}),
      createdAt: row.created_at
    };
  }

  addLog(entry: Omit<StewardLogEntry, 'id' | 'createdAt'> & { createdAt?: string }): StewardLogEntry {
    const record: StewardLogEntry = { id: makeId('slog'), createdAt: entry.createdAt ?? now(), ...entry };
    this.sqlite.prepare(`INSERT INTO hub_steward_logs (id, generation, workstream_id, action, summary, actor, diff, reverted_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(record.id, record.generation, record.workstreamId ?? null, record.action, record.summary,
      record.actor, record.diff ? JSON.stringify(record.diff) : null, record.revertedAt ?? null, record.createdAt);
    return record;
  }

  setLogReverted(id: string, reverted: boolean) {
    this.sqlite.prepare('UPDATE hub_steward_logs SET reverted_at = ? WHERE id = ?').run(reverted ? now() : null, id);
  }

  // ---------------------------------------------------------------- steward proposals

  listProposals(limit = 30): StewardActionProposal[] {
    const rows = this.sqlite.prepare('SELECT * FROM hub_steward_proposals ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(limit) as Array<{
        id: string; kind: string; summary: string; reason: string | null;
        workstream_ids: string | null; session_ids: string | null; target_title: string | null;
        archive_linked_sessions?: number | null;
        status: string; created_at: string; resolved_at: string | null;
      }>;
    return rows.map(row => ({
      id: row.id,
      kind: row.kind as StewardProposalKind,
      summary: row.summary,
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.workstream_ids ? { workstreamIds: parseJson<string[]>(row.workstream_ids, []) } : {}),
      ...(row.session_ids ? { sessionIds: parseJson<string[]>(row.session_ids, []) } : {}),
      ...(row.target_title ? { targetTitle: row.target_title } : {}),
      ...(row.archive_linked_sessions === 1 ? { archiveLinkedSessions: true } : {}),
      status: row.status as StewardActionProposal['status'],
      createdAt: row.created_at,
      ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {})
    }));
  }

  getProposal(id: string): StewardActionProposal | undefined {
    const row = this.sqlite.prepare('SELECT * FROM hub_steward_proposals WHERE id = ?').get(id) as {
      id: string; kind: string; summary: string; reason: string | null;
      workstream_ids: string | null; session_ids: string | null; target_title: string | null;
      archive_linked_sessions?: number | null;
      status: string; created_at: string; resolved_at: string | null;
    } | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      kind: row.kind as StewardProposalKind,
      summary: row.summary,
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.workstream_ids ? { workstreamIds: parseJson<string[]>(row.workstream_ids, []) } : {}),
      ...(row.session_ids ? { sessionIds: parseJson<string[]>(row.session_ids, []) } : {}),
      ...(row.target_title ? { targetTitle: row.target_title } : {}),
      ...(row.archive_linked_sessions === 1 ? { archiveLinkedSessions: true } : {}),
      status: row.status as StewardActionProposal['status'],
      createdAt: row.created_at,
      ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {})
    };
  }

  addProposal(input: Omit<StewardActionProposal, 'id' | 'status' | 'createdAt' | 'resolvedAt' | 'risk' | 'items'>): StewardActionProposal {
    const record: StewardActionProposal = {
      id: makeId('sprop'),
      ...input,
      status: 'pending',
      createdAt: now()
    };
    this.sqlite.prepare(`INSERT INTO hub_steward_proposals (id, kind, summary, reason, workstream_ids, session_ids, target_title, archive_linked_sessions, status, created_at, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id,
      record.kind,
      record.summary,
      record.reason ?? null,
      record.workstreamIds ? JSON.stringify(record.workstreamIds) : null,
      record.sessionIds ? JSON.stringify(record.sessionIds) : null,
      record.targetTitle ?? null,
      record.archiveLinkedSessions ? 1 : 0,
      record.status,
      record.createdAt,
      null
    );
    return record;
  }

  resolveProposal(id: string, status: 'applied' | 'dismissed') {
    this.sqlite.prepare('UPDATE hub_steward_proposals SET status = ?, resolved_at = ? WHERE id = ?').run(status, now(), id);
  }

  reopenProposal(id: string) {
    this.sqlite.prepare("UPDATE hub_steward_proposals SET status = 'pending', resolved_at = NULL WHERE id = ?").run(id);
  }

  updateProposalWorkstreams(id: string, workstreamIds: string[]) {
    this.sqlite.prepare('UPDATE hub_steward_proposals SET workstream_ids = ? WHERE id = ?').run(JSON.stringify(workstreamIds), id);
  }
}
