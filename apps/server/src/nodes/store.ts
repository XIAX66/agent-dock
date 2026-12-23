import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { configureWalDatabase, openDatabase } from '@agent-dock/agent-dock-storage';
import {
  makeId,
  now,
  type NodeAccessTokenRecord,
  type NodeCapabilities,
  type NodePairingRecord,
  type NodeRemoteTaskReportPayload,
  type NodeSessionSummary,
  type NodeTransportMode
} from '@agent-dock/agent-dock-shared';

export const NODES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS node_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    transport TEXT NOT NULL,
    url TEXT,
    token_hash TEXT,
    outbound_token TEXT,
    remote_instance_id TEXT,
    bidirectional INTEGER NOT NULL DEFAULT 0,
    mutual_access_token_id TEXT,
    paired_by_access_token_id TEXT,
    capabilities_json TEXT,
    cached_sessions_json TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    last_seen_at TEXT,
    connected_at TEXT,
    last_error TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS nodes_transport ON nodes(transport);
  CREATE INDEX IF NOT EXISTS nodes_name ON nodes(name);
  CREATE TABLE IF NOT EXISTS node_pairings (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    suggested_name TEXT,
    bidirectional INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    used_by_node_id TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS node_pairings_expires ON node_pairings(expires_at);
  CREATE TABLE IF NOT EXISTS node_access_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS node_hub_links (
    id TEXT PRIMARY KEY,
    hub_url TEXT NOT NULL,
    hub_name TEXT,
    node_id TEXT NOT NULL,
    node_name TEXT NOT NULL,
    node_token TEXT NOT NULL,
    hub_instance_id TEXT,
    bidirectional INTEGER NOT NULL DEFAULT 0,
    hub_capabilities_json TEXT,
    hub_cached_sessions_json TEXT,
    last_seen_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS remote_task_bindings (
    session_id TEXT PRIMARY KEY,
    hub_instance_id TEXT,
    hub_node_id TEXT,
    hub_task_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS remote_task_reports (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    evidence TEXT,
    delivered INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS remote_task_reports_session ON remote_task_reports(session_id, created_at);
`;

export interface StoredNodeRecord {
  id: string;
  name: string;
  transport: NodeTransportMode;
  url?: string;
  tokenHash?: string;
  outboundToken?: string;
  remoteInstanceId?: string;
  bidirectional?: boolean;
  mutualAccessTokenId?: string;
  pairedByAccessTokenId?: string;
  capabilities?: NodeCapabilities;
  cachedSessions: NodeSessionSummary[];
  tags: string[];
  lastSeenAt?: string;
  connectedAt?: string;
  lastError?: string;
  revokedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredPairingRecord extends NodePairingRecord {
  tokenHash: string;
  bidirectional: boolean;
}

export interface StoredAccessTokenRecord extends NodeAccessTokenRecord {
  tokenHash: string;
}

export interface StoredHubLinkRecord {
  id: string;
  hubUrl: string;
  hubName?: string;
  nodeId: string;
  nodeName: string;
  nodeToken: string;
  hubInstanceId?: string;
  bidirectional: boolean;
  hubCapabilities?: NodeCapabilities;
  hubCachedSessions: NodeSessionSummary[];
  lastSeenAt?: string;
  revokedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RemoteTaskBindingRecord {
  sessionId: string;
  hubInstanceId?: string;
  hubNodeId?: string;
  hubTaskId: string;
  createdAt: string;
}

export interface RemoteTaskReportRecord extends NodeRemoteTaskReportPayload {
  id: string;
  delivered: boolean;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

type RawNodeRow = {
  id: string;
  name: string;
  transport: string;
  url: string | null;
  token_hash: string | null;
  outbound_token: string | null;
  remote_instance_id: string | null;
  bidirectional?: number | null;
  mutual_access_token_id?: string | null;
  paired_by_access_token_id?: string | null;
  capabilities_json: string | null;
  cached_sessions_json: string | null;
  tags_json: string | null;
  last_seen_at: string | null;
  connected_at: string | null;
  last_error: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
};

type RawPairingRow = {
  id: string;
  token_hash: string;
  suggested_name: string | null;
  bidirectional?: number | null;
  expires_at: string;
  used_at: string | null;
  used_by_node_id: string | null;
  revoked_at: string | null;
  created_at: string;
};

type RawAccessTokenRow = {
  id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

type RawHubLinkRow = {
  id: string;
  hub_url: string;
  hub_name?: string | null;
  node_id: string;
  node_name: string;
  node_token: string;
  hub_instance_id: string | null;
  bidirectional?: number | null;
  hub_capabilities_json?: string | null;
  hub_cached_sessions_json?: string | null;
  last_seen_at?: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
};

type RawRemoteTaskBindingRow = {
  session_id: string;
  hub_instance_id: string | null;
  hub_node_id: string | null;
  hub_task_id: string;
  created_at: string;
};

type RawRemoteTaskReportRow = {
  id: string;
  session_id: string;
  task_id: string;
  kind: string;
  text: string;
  evidence: string | null;
  delivered: number;
  created_at: string;
};

function nodeFromRow(row: RawNodeRow): StoredNodeRecord {
  const capabilities = parseJson<NodeCapabilities | undefined>(row.capabilities_json, undefined);
  const cachedSessions = parseJson<NodeSessionSummary[]>(row.cached_sessions_json, []);
  const tags = parseJson<string[]>(row.tags_json, []);
  return {
    id: row.id,
    name: row.name,
    transport: row.transport === 'direct' ? 'direct' : 'tunnel',
    ...(row.url ? { url: row.url } : {}),
    ...(row.token_hash ? { tokenHash: row.token_hash } : {}),
    ...(row.outbound_token ? { outboundToken: row.outbound_token } : {}),
    ...(row.remote_instance_id ? { remoteInstanceId: row.remote_instance_id } : {}),
    ...(row.bidirectional === 1 ? { bidirectional: true } : {}),
    ...(row.mutual_access_token_id ? { mutualAccessTokenId: row.mutual_access_token_id } : {}),
    ...(row.paired_by_access_token_id ? { pairedByAccessTokenId: row.paired_by_access_token_id } : {}),
    ...(capabilities ? { capabilities } : {}),
    cachedSessions: Array.isArray(cachedSessions) ? cachedSessions : [],
    tags: Array.isArray(tags) ? tags : [],
    ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
    ...(row.connected_at ? { connectedAt: row.connected_at } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function pairingFromRow(row: RawPairingRow): StoredPairingRecord {
  return {
    id: row.id,
    tokenHash: row.token_hash,
    suggestedName: row.suggested_name,
    bidirectional: row.bidirectional === 1,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    usedByNodeId: row.used_by_node_id,
    revokedAt: row.revoked_at,
    createdAt: row.created_at
  };
}

function accessTokenFromRow(row: RawAccessTokenRow): StoredAccessTokenRecord {
  return {
    id: row.id,
    name: row.name,
    tokenHash: row.token_hash,
    tokenPrefix: row.token_prefix,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at
  };
}

function hubLinkFromRow(row: RawHubLinkRow): StoredHubLinkRecord {
  const hubCapabilities = parseJson<NodeCapabilities | undefined>(row.hub_capabilities_json, undefined);
  const hubCachedSessions = parseJson<NodeSessionSummary[]>(row.hub_cached_sessions_json, []);
  return {
    id: row.id,
    hubUrl: row.hub_url,
    ...(row.hub_name ? { hubName: row.hub_name } : {}),
    nodeId: row.node_id,
    nodeName: row.node_name,
    nodeToken: row.node_token,
    ...(row.hub_instance_id ? { hubInstanceId: row.hub_instance_id } : {}),
    bidirectional: row.bidirectional === 1,
    ...(hubCapabilities ? { hubCapabilities } : {}),
    hubCachedSessions: Array.isArray(hubCachedSessions) ? hubCachedSessions : [],
    ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function nodesDatabasePath(databaseUrl: string): string {
  return databaseUrl === ':memory:' ? ':memory:' : `${databaseUrl}.nodes.db`;
}

export class NodeStore {
  private readonly sqlite: ReturnType<typeof openDatabase>;

  constructor(filename: string) {
    if (filename !== ':memory:') {
      mkdirSync(dirname(filename), { recursive: true });
    }
    this.sqlite = openDatabase(filename);
    configureWalDatabase(this.sqlite, filename);
    this.sqlite.exec(NODES_SCHEMA);
    this.migrateColumns();
    if (filename !== ':memory:' && process.platform !== 'win32' && existsSync(filename)) {
      try {
        chmodSync(filename, 0o600);
      } catch {
        /* best-effort file permission hardening */
      }
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some(item => item.name === column)) {
      this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private migrateColumns(): void {
    this.ensureColumn('nodes', 'bidirectional', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('nodes', 'mutual_access_token_id', 'TEXT');
    this.ensureColumn('nodes', 'paired_by_access_token_id', 'TEXT');
    this.ensureColumn('node_pairings', 'bidirectional', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('node_hub_links', 'hub_name', 'TEXT');
    this.ensureColumn('node_hub_links', 'bidirectional', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('node_hub_links', 'hub_capabilities_json', 'TEXT');
    this.ensureColumn('node_hub_links', 'hub_cached_sessions_json', 'TEXT');
    this.ensureColumn('node_hub_links', 'last_seen_at', 'TEXT');
  }

  close(): void {
    this.sqlite.close();
  }

  transaction<T>(work: () => T): T {
    return this.sqlite.transaction(work)();
  }

  // ---- local node settings ----

  getSetting(key: string): string | undefined {
    const row = this.sqlite.prepare('SELECT value FROM node_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.sqlite.prepare(`
      INSERT INTO node_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, value, now());
  }

  // ---- nodes registry ----

  listNodes(): StoredNodeRecord[] {
    return (this.sqlite.prepare('SELECT * FROM nodes ORDER BY created_at ASC').all() as RawNodeRow[]).map(nodeFromRow);
  }

  getNode(id: string): StoredNodeRecord | undefined {
    const row = this.sqlite.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as RawNodeRow | undefined;
    return row ? nodeFromRow(row) : undefined;
  }

  findNodeByName(name: string): StoredNodeRecord | undefined {
    const needle = name.trim();
    if (!needle) return undefined;
    const exact = this.sqlite.prepare('SELECT * FROM nodes WHERE name = ? LIMIT 1').get(needle) as RawNodeRow | undefined;
    if (exact) return nodeFromRow(exact);
    const lower = needle.toLowerCase();
    const all = this.listNodes();
    const matches = all.filter(node => node.name.toLowerCase() === lower);
    return matches.length === 1 ? matches[0] : undefined;
  }

  createNode(input: {
    id?: string;
    name: string;
    transport: NodeTransportMode;
    url?: string;
    tokenHash?: string;
    outboundToken?: string;
    remoteInstanceId?: string;
    bidirectional?: boolean;
    mutualAccessTokenId?: string;
    pairedByAccessTokenId?: string;
    capabilities?: NodeCapabilities;
    cachedSessions?: NodeSessionSummary[];
    tags?: string[];
    lastSeenAt?: string;
    connectedAt?: string;
  }): StoredNodeRecord {
    const stamp = now();
    const record: StoredNodeRecord = {
      id: input.id ?? makeId('node'),
      name: input.name.trim(),
      transport: input.transport,
      ...(input.url ? { url: input.url } : {}),
      ...(input.tokenHash ? { tokenHash: input.tokenHash } : {}),
      ...(input.outboundToken ? { outboundToken: input.outboundToken } : {}),
      ...(input.remoteInstanceId ? { remoteInstanceId: input.remoteInstanceId } : {}),
      ...(input.bidirectional ? { bidirectional: true } : {}),
      ...(input.mutualAccessTokenId ? { mutualAccessTokenId: input.mutualAccessTokenId } : {}),
      ...(input.pairedByAccessTokenId ? { pairedByAccessTokenId: input.pairedByAccessTokenId } : {}),
      ...(input.capabilities ? { capabilities: input.capabilities } : {}),
      cachedSessions: input.cachedSessions ?? [],
      tags: input.tags ?? [],
      ...(input.lastSeenAt ? { lastSeenAt: input.lastSeenAt } : {}),
      ...(input.connectedAt ? { connectedAt: input.connectedAt } : {}),
      createdAt: stamp,
      updatedAt: stamp
    };
    this.saveNode(record);
    return record;
  }

  saveNode(node: StoredNodeRecord): void {
    node.updatedAt = now();
    this.sqlite.prepare(`
      INSERT INTO nodes (
        id, name, transport, url, token_hash, outbound_token, remote_instance_id,
        bidirectional, mutual_access_token_id, paired_by_access_token_id,
        capabilities_json, cached_sessions_json, tags_json,
        last_seen_at, connected_at, last_error, revoked_at, created_at, updated_at
      ) VALUES (
        @id, @name, @transport, @url, @tokenHash, @outboundToken, @remoteInstanceId,
        @bidirectional, @mutualAccessTokenId, @pairedByAccessTokenId,
        @capabilitiesJson, @cachedSessionsJson, @tagsJson,
        @lastSeenAt, @connectedAt, @lastError, @revokedAt, @createdAt, @updatedAt
      )
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        transport = excluded.transport,
        url = excluded.url,
        token_hash = excluded.token_hash,
        outbound_token = excluded.outbound_token,
        remote_instance_id = excluded.remote_instance_id,
        bidirectional = excluded.bidirectional,
        mutual_access_token_id = excluded.mutual_access_token_id,
        paired_by_access_token_id = excluded.paired_by_access_token_id,
        capabilities_json = excluded.capabilities_json,
        cached_sessions_json = excluded.cached_sessions_json,
        tags_json = excluded.tags_json,
        last_seen_at = excluded.last_seen_at,
        connected_at = excluded.connected_at,
        last_error = excluded.last_error,
        revoked_at = excluded.revoked_at,
        updated_at = excluded.updated_at
    `).run({
      id: node.id,
      name: node.name,
      transport: node.transport,
      url: node.url ?? null,
      tokenHash: node.tokenHash ?? null,
      outboundToken: node.outboundToken ?? null,
      remoteInstanceId: node.remoteInstanceId ?? null,
      bidirectional: node.bidirectional ? 1 : 0,
      mutualAccessTokenId: node.mutualAccessTokenId ?? null,
      pairedByAccessTokenId: node.pairedByAccessTokenId ?? null,
      capabilitiesJson: node.capabilities ? JSON.stringify(node.capabilities) : null,
      cachedSessionsJson: JSON.stringify(node.cachedSessions ?? []),
      tagsJson: JSON.stringify(node.tags ?? []),
      lastSeenAt: node.lastSeenAt ?? null,
      connectedAt: node.connectedAt ?? null,
      lastError: node.lastError ?? null,
      revokedAt: node.revokedAt ?? null,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt
    });
  }

  findNodesByPairedAccessTokenId(accessTokenId: string): StoredNodeRecord[] {
    return (this.sqlite.prepare('SELECT * FROM nodes WHERE paired_by_access_token_id = ?').all(accessTokenId) as RawNodeRow[]).map(nodeFromRow);
  }

  findNodeByRemoteInstanceId(instanceId: string, transport?: NodeTransportMode): StoredNodeRecord | undefined {
    const key = instanceId.trim();
    if (!key) return undefined;
    const row = transport
      ? this.sqlite.prepare('SELECT * FROM nodes WHERE remote_instance_id = ? AND transport = ? AND revoked_at IS NULL LIMIT 1').get(key, transport) as RawNodeRow | undefined
      : this.sqlite.prepare('SELECT * FROM nodes WHERE remote_instance_id = ? AND revoked_at IS NULL LIMIT 1').get(key) as RawNodeRow | undefined;
    return row ? nodeFromRow(row) : undefined;
  }

  updateNodeMetadata(id: string, patch: {
    capabilities?: NodeCapabilities;
    cachedSessions?: NodeSessionSummary[];
    remoteInstanceId?: string;
    lastSeenAt?: string;
    connectedAt?: string | null;
    lastError?: string | null;
  }): StoredNodeRecord | undefined {
    const existing = this.getNode(id);
    if (!existing) return undefined;
    if (patch.capabilities !== undefined) existing.capabilities = patch.capabilities;
    if (patch.cachedSessions !== undefined) existing.cachedSessions = patch.cachedSessions;
    if (patch.remoteInstanceId !== undefined) existing.remoteInstanceId = patch.remoteInstanceId;
    if (patch.lastSeenAt !== undefined) existing.lastSeenAt = patch.lastSeenAt;
    if (patch.connectedAt !== undefined) existing.connectedAt = patch.connectedAt ?? undefined;
    if (patch.lastError !== undefined) existing.lastError = patch.lastError ?? undefined;
    this.saveNode(existing);
    return existing;
  }

  revokeNode(id: string): StoredNodeRecord | undefined {
    const existing = this.getNode(id);
    if (!existing) return undefined;
    existing.revokedAt = existing.revokedAt ?? now();
    existing.outboundToken = undefined;
    existing.lastError = '节点已被吊销';
    this.saveNode(existing);
    return existing;
  }

  deleteNode(id: string): boolean {
    return this.sqlite.prepare('DELETE FROM nodes WHERE id = ?').run(id).changes > 0;
  }

  // ---- pairings ----

  createPairing(input: { tokenHash: string; suggestedName?: string; bidirectional?: boolean; expiresAt: string }): StoredPairingRecord {
    const record: StoredPairingRecord = {
      id: makeId('pair'),
      tokenHash: input.tokenHash,
      suggestedName: input.suggestedName ?? null,
      bidirectional: input.bidirectional === true,
      expiresAt: input.expiresAt,
      usedAt: null,
      usedByNodeId: null,
      revokedAt: null,
      createdAt: now()
    };
    this.sqlite.prepare(`
      INSERT INTO node_pairings (id, token_hash, suggested_name, bidirectional, expires_at, used_at, used_by_node_id, revoked_at, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
    `).run(record.id, record.tokenHash, record.suggestedName, record.bidirectional ? 1 : 0, record.expiresAt, record.createdAt);
    return record;
  }

  listPairings(onlyActive = true): StoredPairingRecord[] {
    const rows = this.sqlite.prepare('SELECT * FROM node_pairings ORDER BY created_at DESC').all() as RawPairingRow[];
    const all = rows.map(pairingFromRow);
    if (!onlyActive) return all;
    const nowIso = now();
    return all.filter(item => !item.usedAt && !item.revokedAt && item.expiresAt > nowIso);
  }

  findPairingByTokenHash(tokenHash: string): StoredPairingRecord | undefined {
    const row = this.sqlite.prepare('SELECT * FROM node_pairings WHERE token_hash = ?').get(tokenHash) as RawPairingRow | undefined;
    return row ? pairingFromRow(row) : undefined;
  }

  /** 原子校验并消费一次性配对码，防止并发重放。 */
  consumePairing(pairingId: string, nodeId: string, nowIso = now()): boolean {
    const result = this.sqlite.prepare(`
      UPDATE node_pairings
      SET used_at = ?, used_by_node_id = ?
      WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
    `).run(nowIso, nodeId, pairingId, nowIso);
    return result.changes > 0;
  }

  revokePairing(id: string): boolean {
    return this.sqlite.prepare(
      'UPDATE node_pairings SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'
    ).run(now(), id).changes > 0;
  }

  // ---- inbound direct access tokens ----

  createAccessToken(input: { name: string; tokenHash: string; tokenPrefix: string }): StoredAccessTokenRecord {
    const record: StoredAccessTokenRecord = {
      id: makeId('ntok'),
      name: input.name.trim(),
      tokenHash: input.tokenHash,
      tokenPrefix: input.tokenPrefix,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: now()
    };
    this.sqlite.prepare(`
      INSERT INTO node_access_tokens (id, name, token_hash, token_prefix, last_used_at, revoked_at, created_at)
      VALUES (?, ?, ?, ?, NULL, NULL, ?)
    `).run(record.id, record.name, record.tokenHash, record.tokenPrefix, record.createdAt);
    return record;
  }

  listAccessTokens(): StoredAccessTokenRecord[] {
    return (this.sqlite.prepare('SELECT * FROM node_access_tokens ORDER BY created_at DESC').all() as RawAccessTokenRow[])
      .map(accessTokenFromRow);
  }

  findActiveAccessTokenByHash(tokenHash: string): StoredAccessTokenRecord | undefined {
    const row = this.sqlite.prepare(
      'SELECT * FROM node_access_tokens WHERE token_hash = ? AND revoked_at IS NULL'
    ).get(tokenHash) as RawAccessTokenRow | undefined;
    return row ? accessTokenFromRow(row) : undefined;
  }

  touchAccessToken(id: string): void {
    this.sqlite.prepare('UPDATE node_access_tokens SET last_used_at = ? WHERE id = ?').run(now(), id);
  }

  revokeAccessToken(id: string): boolean {
    return this.sqlite.prepare(
      'UPDATE node_access_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'
    ).run(now(), id).changes > 0;
  }

  // ---- spoke hub links ----

  listHubLinks(): StoredHubLinkRecord[] {
    return (this.sqlite.prepare('SELECT * FROM node_hub_links ORDER BY created_at ASC').all() as RawHubLinkRow[])
      .map(hubLinkFromRow);
  }

  getHubLink(id: string): StoredHubLinkRecord | undefined {
    const row = this.sqlite.prepare('SELECT * FROM node_hub_links WHERE id = ?').get(id) as RawHubLinkRow | undefined;
    return row ? hubLinkFromRow(row) : undefined;
  }

  saveHubLink(input: {
    id?: string;
    hubUrl: string;
    hubName?: string;
    nodeId: string;
    nodeName: string;
    nodeToken: string;
    hubInstanceId?: string;
    bidirectional?: boolean;
    hubCapabilities?: NodeCapabilities;
    hubCachedSessions?: NodeSessionSummary[];
    lastSeenAt?: string;
  }): StoredHubLinkRecord {
    const stamp = now();
    // 同一 hubUrl 重复 join 时平滑替换旧连接，避免留下僵尸配置
    const existing = input.id
      ? this.getHubLink(input.id)
      : this.listHubLinks().find(link => link.hubUrl === input.hubUrl);
    const record: StoredHubLinkRecord = {
      id: existing?.id ?? input.id ?? makeId('hlink'),
      hubUrl: input.hubUrl,
      ...(input.hubName ?? existing?.hubName ? { hubName: input.hubName ?? existing?.hubName } : {}),
      nodeId: input.nodeId,
      nodeName: input.nodeName,
      nodeToken: input.nodeToken,
      ...(input.hubInstanceId ? { hubInstanceId: input.hubInstanceId } : {}),
      bidirectional: input.bidirectional === true,
      ...(input.hubCapabilities ?? existing?.hubCapabilities ? { hubCapabilities: input.hubCapabilities ?? existing?.hubCapabilities } : {}),
      hubCachedSessions: input.hubCachedSessions ?? existing?.hubCachedSessions ?? [],
      ...(input.lastSeenAt ? { lastSeenAt: input.lastSeenAt } : existing?.lastSeenAt ? { lastSeenAt: existing.lastSeenAt } : {}),
      createdAt: existing?.createdAt ?? stamp,
      updatedAt: stamp
    };
    this.sqlite.prepare(`
      INSERT INTO node_hub_links (
        id, hub_url, hub_name, node_id, node_name, node_token, hub_instance_id,
        bidirectional, hub_capabilities_json, hub_cached_sessions_json, last_seen_at,
        revoked_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        hub_url = excluded.hub_url,
        hub_name = excluded.hub_name,
        node_id = excluded.node_id,
        node_name = excluded.node_name,
        node_token = excluded.node_token,
        hub_instance_id = excluded.hub_instance_id,
        bidirectional = excluded.bidirectional,
        hub_capabilities_json = excluded.hub_capabilities_json,
        hub_cached_sessions_json = excluded.hub_cached_sessions_json,
        last_seen_at = excluded.last_seen_at,
        revoked_at = NULL,
        updated_at = excluded.updated_at
    `).run(
      record.id,
      record.hubUrl,
      record.hubName ?? null,
      record.nodeId,
      record.nodeName,
      record.nodeToken,
      record.hubInstanceId ?? null,
      record.bidirectional ? 1 : 0,
      record.hubCapabilities ? JSON.stringify(record.hubCapabilities) : null,
      JSON.stringify(record.hubCachedSessions ?? []),
      record.lastSeenAt ?? null,
      record.createdAt,
      record.updatedAt
    );
    return record;
  }

  updateHubLinkMetadata(id: string, patch: {
    hubName?: string;
    hubInstanceId?: string;
    bidirectional?: boolean;
    hubCapabilities?: NodeCapabilities;
    hubCachedSessions?: NodeSessionSummary[];
    lastSeenAt?: string;
  }): StoredHubLinkRecord | undefined {
    const existing = this.getHubLink(id);
    if (!existing) return undefined;
    const stamp = now();
    const hubName = patch.hubName !== undefined ? patch.hubName : existing.hubName;
    const hubInstanceId = patch.hubInstanceId !== undefined ? patch.hubInstanceId : existing.hubInstanceId;
    const bidirectional = patch.bidirectional !== undefined ? patch.bidirectional : existing.bidirectional;
    const hubCapabilities = patch.hubCapabilities !== undefined ? patch.hubCapabilities : existing.hubCapabilities;
    const hubCachedSessions = patch.hubCachedSessions !== undefined ? patch.hubCachedSessions : existing.hubCachedSessions;
    const lastSeenAt = patch.lastSeenAt !== undefined ? patch.lastSeenAt : existing.lastSeenAt;
    this.sqlite.prepare(`
      UPDATE node_hub_links
      SET hub_name = ?, hub_instance_id = ?, bidirectional = ?, hub_capabilities_json = ?, hub_cached_sessions_json = ?, last_seen_at = ?, updated_at = ?
      WHERE id = ?
    `).run(
      hubName ?? null,
      hubInstanceId ?? null,
      bidirectional ? 1 : 0,
      hubCapabilities ? JSON.stringify(hubCapabilities) : null,
      JSON.stringify(hubCachedSessions ?? []),
      lastSeenAt ?? null,
      stamp,
      id
    );
    return this.getHubLink(id);
  }

  markHubLinkRevoked(id: string): void {
    const stamp = now();
    this.sqlite.prepare('UPDATE node_hub_links SET revoked_at = ?, updated_at = ? WHERE id = ?').run(stamp, stamp, id);
  }

  deleteHubLink(id: string): boolean {
    return this.sqlite.prepare('DELETE FROM node_hub_links WHERE id = ?').run(id).changes > 0;
  }

  // ---- remote task bindings & reports (on execution node) ----

  saveRemoteTaskBinding(input: {
    sessionId: string;
    hubTaskId: string;
    hubInstanceId?: string;
    hubNodeId?: string;
  }): RemoteTaskBindingRecord {
    const record: RemoteTaskBindingRecord = {
      sessionId: input.sessionId,
      hubTaskId: input.hubTaskId,
      ...(input.hubInstanceId ? { hubInstanceId: input.hubInstanceId } : {}),
      ...(input.hubNodeId ? { hubNodeId: input.hubNodeId } : {}),
      createdAt: now()
    };
    this.sqlite.prepare(`
      INSERT INTO remote_task_bindings (session_id, hub_instance_id, hub_node_id, hub_task_id, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        hub_instance_id = excluded.hub_instance_id,
        hub_node_id = excluded.hub_node_id,
        hub_task_id = excluded.hub_task_id
    `).run(record.sessionId, record.hubInstanceId ?? null, record.hubNodeId ?? null, record.hubTaskId, record.createdAt);
    return record;
  }

  getRemoteTaskBinding(sessionId: string): RemoteTaskBindingRecord | undefined {
    const row = this.sqlite.prepare('SELECT * FROM remote_task_bindings WHERE session_id = ?').get(sessionId) as RawRemoteTaskBindingRow | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      hubTaskId: row.hub_task_id,
      ...(row.hub_instance_id ? { hubInstanceId: row.hub_instance_id } : {}),
      ...(row.hub_node_id ? { hubNodeId: row.hub_node_id } : {}),
      createdAt: row.created_at
    };
  }

  deleteRemoteTaskBinding(sessionId: string): boolean {
    return this.sqlite.prepare('DELETE FROM remote_task_bindings WHERE session_id = ?').run(sessionId).changes > 0;
  }

  addRemoteTaskReport(input: {
    sessionId: string;
    taskId: string;
    reportKind: 'done' | 'question' | 'blocked';
    text: string;
    evidence?: string;
    delivered?: boolean;
  }): RemoteTaskReportRecord {
    const record: RemoteTaskReportRecord = {
      id: makeId('rtrep'),
      sessionId: input.sessionId,
      taskId: input.taskId,
      reportKind: input.reportKind,
      text: input.text,
      ...(input.evidence ? { evidence: input.evidence } : {}),
      delivered: input.delivered === true,
      createdAt: now()
    };
    this.sqlite.prepare(`
      INSERT INTO remote_task_reports (id, session_id, task_id, kind, text, evidence, delivered, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.sessionId,
      record.taskId,
      record.reportKind,
      record.text,
      record.evidence ?? null,
      record.delivered ? 1 : 0,
      record.createdAt
    );
    return record;
  }

  listRemoteTaskReports(sessionId: string, onlyUndelivered = false): RemoteTaskReportRecord[] {
    const sql = onlyUndelivered
      ? 'SELECT * FROM remote_task_reports WHERE session_id = ? AND delivered = 0 ORDER BY created_at ASC'
      : 'SELECT * FROM remote_task_reports WHERE session_id = ? ORDER BY created_at ASC';
    return (this.sqlite.prepare(sql).all(sessionId) as RawRemoteTaskReportRow[]).map(row => ({
      id: row.id,
      sessionId: row.session_id,
      taskId: row.task_id,
      reportKind: (row.kind === 'done' || row.kind === 'question' || row.kind === 'blocked') ? row.kind : 'done',
      text: row.text,
      ...(row.evidence ? { evidence: row.evidence } : {}),
      delivered: row.delivered === 1,
      createdAt: row.created_at
    }));
  }

  markRemoteTaskReportsDelivered(ids: string[]): void {
    if (!ids.length) return;
    const stmt = this.sqlite.prepare('UPDATE remote_task_reports SET delivered = 1 WHERE id = ?');
    this.transaction(() => {
      for (const id of ids) stmt.run(id);
    });
  }
}
