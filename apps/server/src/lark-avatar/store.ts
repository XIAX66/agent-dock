import { configureWalDatabase, openDatabase } from '@agent-dock/agent-dock-storage';
import {
  DEFAULT_LARK_ACK_REACTION_EMOJI,
  normalizeLarkReactionEmoji,
  resolveLarkReactionTriggerEmojis
} from '@agent-dock/agent-dock-shared';
import {
  WAKE_COMMANDS_SCHEMA_VERSION,
  type LarkAvatarCardSendRecord,
  type LarkAvatarCredentials,
  type LarkAvatarDraft,
  type LarkAvatarInboxItem,
  type LarkAvatarReactionTrigger,
  type LarkAvatarReplyForwardMode,
  type LarkAvatarState,
  type LarkRegionName
} from './types.js';
import {
  extractPrimaryTriggerPrefix,
  needsWakeCommandsMigration,
  normalizeWakeCommandsForRead,
  type LarkAvatarWakeBaseDefaults
} from './wake-commands.js';
import {
  multiBotModeFromUnknown,
  routeFromUnknown,
  sessionScopeFromUnknown,
  targetScopeFromUnknown
} from './reaction-trigger.js';

/**
 * 最近消息面板默认保留条数。
 * 可通过配置 `inboxMaxItems` 自定义（0 表示不限制）；未设置时兼容老默认值 60。
 */
export const MAX_INBOX_ITEMS = 60;
export const DEFAULT_INBOX_MAX_ITEMS = MAX_INBOX_ITEMS;
/** 默认飞书回复转发策略：仅在整轮完成后发送最终回复，避免中间过程 AgentText 在飞书刷屏。 */
export const DEFAULT_REPLY_FORWARD_MODE: LarkAvatarReplyForwardMode = 'final_only';
/** 打开飞书替身面板时，超过该条数后提醒清理（0 表示关闭提醒）。 */
export const DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD = 200;
/** 可配置的消息记录上限与提醒阈值最大允许值。 */
export const MAX_CONFIGURABLE_INBOX_ITEMS = 100_000;
/** 回复记录也按同一个原则限量；pending 保留等待发送，其余状态超限时从最旧开始丢弃。 */
export const MAX_DRAFT_ITEMS = 80;
/**
 * 持久化消息去重集合上限。
 * avatar_inbox 默认只保留最近若干条（或可由用户清理），不能承担幂等防线；
 * 即使旧消息从展示面板淘汰或被手动清理，也必须在此表保留足够长的已处理记录。
 */
export const MAX_SEEN_MESSAGES = 10_000;
/** 表情触发账本只用于幂等与排障，保留最近若干条即可。 */
export const MAX_REACTION_TRIGGERS = 500;
/** 交互卡片桥接发送账本保留上限。 */
export const MAX_CARD_SENDS = 500;

export const AVATAR_SCHEMA = `
  CREATE TABLE IF NOT EXISTS avatar_state (
    id TEXT PRIMARY KEY, config TEXT NOT NULL, account TEXT, state TEXT NOT NULL,
    tokens TEXT, credentials TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS avatar_inbox (
    id TEXT PRIMARY KEY, thread_key TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE,
    chat_id TEXT NOT NULL, chat_type TEXT NOT NULL, chat_name TEXT,
    chat_avatar_url TEXT, sender_id TEXT, sender_name TEXT, sender_avatar_url TEXT,
    title TEXT NOT NULL, summary TEXT,
    tier TEXT NOT NULL, tier_reason TEXT, state TEXT NOT NULL,
    occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS avatar_inbox_thread ON avatar_inbox(thread_key, received_at);
  CREATE INDEX IF NOT EXISTS avatar_inbox_state ON avatar_inbox(state, received_at);
  CREATE INDEX IF NOT EXISTS avatar_inbox_received ON avatar_inbox(received_at);
  CREATE TABLE IF NOT EXISTS avatar_drafts (
    id TEXT PRIMARY KEY, item_id TEXT, thread_key TEXT, target TEXT NOT NULL,
    reply_root_id TEXT, reply_quote INTEGER, reply_thread_chat INTEGER,
    body TEXT NOT NULL, state TEXT NOT NULL, sent_message_id TEXT,
    idempotency_key TEXT NOT NULL UNIQUE, attempts INTEGER NOT NULL,
    last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS avatar_drafts_state ON avatar_drafts(state, updated_at);
  CREATE TABLE IF NOT EXISTS avatar_chat_cursor (
    chat_id TEXT PRIMARY KEY, last_seen_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS avatar_seen_messages (
    message_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL,
    occurred_at INTEGER NOT NULL, seen_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS avatar_seen_messages_seen ON avatar_seen_messages(seen_at);
  CREATE TABLE IF NOT EXISTS avatar_reaction_triggers (
    key TEXT PRIMARY KEY, message_id TEXT NOT NULL, chat_id TEXT,
    operator_id TEXT, operator_type TEXT, emoji TEXT NOT NULL, route TEXT NOT NULL,
    state TEXT NOT NULL, reason TEXT, session_id TEXT, task_id TEXT, payload TEXT, action_time TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS avatar_reaction_triggers_seen ON avatar_reaction_triggers(created_at);
  CREATE INDEX IF NOT EXISTS avatar_reaction_triggers_msg_op ON avatar_reaction_triggers(message_id, operator_id);
  CREATE TABLE IF NOT EXISTS avatar_card_sends (
    idempotency_key TEXT PRIMARY KEY, card_hash TEXT NOT NULL,
    target_chat_id TEXT NOT NULL, target_thread_id TEXT,
    state TEXT NOT NULL, bot_app_id TEXT, bot_name TEXT,
    staged_open_message_id TEXT, staged_web_message_id TEXT, staged_chat_id TEXT,
    forwarded_message_id TEXT, last_error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS avatar_card_sends_updated ON avatar_card_sends(updated_at);
`;

export function avatarDatabasePath(databaseUrl: string): string {
  if (databaseUrl === ':memory:') return ':memory:';
  return `${databaseUrl}.lark-avatar.db`;
}

type StateRow = Record<string, unknown>;

const parseJson = <T>(value: unknown, fallback: T): T => {
  try { return JSON.parse(String(value ?? '')) as T; } catch { return fallback; }
};

const normalizeStoredInboxCount = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_CONFIGURABLE_INBOX_ITEMS, Math.max(0, Math.floor(value)));
};

const baseWakeDefaultsFromParsed = (parsed: Partial<LarkAvatarState['config']>): LarkAvatarWakeBaseDefaults => ({
  contextMessages: Number.isFinite(Number(parsed.contextMessages))
    ? Math.min(50, Math.max(1, Math.floor(Number(parsed.contextMessages))))
    : 10,
  contextScope: parsed.contextScope === 'chat' ? 'chat' : 'anchor',
  replyInTopic: typeof parsed.replyInTopic === 'boolean' ? parsed.replyInTopic : true,
  replyMode: parsed.replyMode === 'quote' || parsed.replyMode === 'thread' ? parsed.replyMode : 'direct',
  replyForwardMode: parsed.replyForwardMode === 'all' || parsed.replyForwardMode === 'final_only' || parsed.replyForwardMode === 'none'
    ? parsed.replyForwardMode
    : DEFAULT_REPLY_FORWARD_MODE,
  messageRoute: parsed.messageRoute === 'main' ? 'main' : 'avatar',
  replySignature: typeof parsed.replySignature === 'string' ? parsed.replySignature : '',
  agentTimeoutSeconds: Number.isFinite(Number(parsed.agentTimeoutSeconds))
    ? Math.min(86_400, Math.max(0, Math.floor(Number(parsed.agentTimeoutSeconds))))
    : 7_200,
  agentId: typeof parsed.agentId === 'string' && parsed.agentId.trim() ? parsed.agentId.trim() : 'codex',
  model: typeof parsed.model === 'string' ? parsed.model.trim() : '',
  reasoningEffort: typeof parsed.reasoningEffort === 'string' ? parsed.reasoningEffort.trim() : '',
  workspace: typeof parsed.workspace === 'string' ? parsed.workspace.trim() : ''
});

const stateFromRow = (row: StateRow): LarkAvatarState => {
  const parsed = parseJson<Partial<LarkAvatarState['config']>>(row.config, {});
  const region: LarkRegionName = parsed.region === 'lark' ? 'lark' : 'feishu';
  const rawAccount = row.account ? parseJson<Record<string, unknown> | undefined>(row.account, undefined) : undefined;
  const account = rawAccount
    ? {
        userId: String(rawAccount.userId ?? rawAccount.openId ?? ''),
        name: String(rawAccount.name ?? rawAccount.userId ?? rawAccount.openId ?? '飞书用户'),
        ...(rawAccount.avatarUrl ? { avatarUrl: String(rawAccount.avatarUrl) } : {}),
        ...(rawAccount.email ? { email: String(rawAccount.email) } : {})
      }
    : undefined;
  const reactionTriggerEmojis = resolveLarkReactionTriggerEmojis({
    reactionTriggerEmojis: parsed.reactionTriggerEmojis,
    reactionTriggerEmoji: parsed.reactionTriggerEmoji
  });
  const fallbackTriggerPrefix = typeof parsed.triggerPrefix === 'string' && parsed.triggerPrefix.trim()
    ? parsed.triggerPrefix.trim()
    : '/ai';
  const storedVersion = typeof parsed.wakeCommandsVersion === 'number' ? parsed.wakeCommandsVersion : 0;
  const baseDefaults = baseWakeDefaultsFromParsed(parsed);
  const wakeCommands = normalizeWakeCommandsForRead(parsed.wakeCommands, {
    fallbackTriggerPrefix,
    schemaVersion: storedVersion,
    ...(storedVersion < WAKE_COMMANDS_SCHEMA_VERSION ? { materializeFrom: baseDefaults } : {})
  });
  const triggerPrefix = extractPrimaryTriggerPrefix(
    wakeCommands,
    storedVersion < WAKE_COMMANDS_SCHEMA_VERSION ? fallbackTriggerPrefix : ''
  );
  return {
    id: String(row.id),
    config: {
      region,
      triggerPrefix,
      contextMessages: baseDefaults.contextMessages,
      contextScope: baseDefaults.contextScope,
      replyInTopic: baseDefaults.replyInTopic,
      replyMode: baseDefaults.replyMode,
      replyForwardMode: baseDefaults.replyForwardMode,
      emojiReactions: parsed.emojiReactions !== false,
      ackReactionEmoji: (typeof parsed.ackReactionEmoji === 'string' && normalizeLarkReactionEmoji(parsed.ackReactionEmoji))
        || DEFAULT_LARK_ACK_REACTION_EMOJI,
      messageRoute: baseDefaults.messageRoute,
      reactionTriggerEnabled: parsed.reactionTriggerEnabled === true,
      reactionTriggerEmoji: reactionTriggerEmojis[0] ?? '',
      reactionTriggerEmojis,
      // 历史配置可能残留已下线的 private_chat 等路由，读库时平滑降级为安全的 main。
      reactionTriggerRoute: routeFromUnknown(parsed.reactionTriggerRoute) ?? 'main',
      reactionTriggerIgnoreBots: parsed.reactionTriggerIgnoreBots !== false,
      reactionTriggerBotAppIds: Array.isArray(parsed.reactionTriggerBotAppIds)
        ? [...new Set(parsed.reactionTriggerBotAppIds.map(item => String(item ?? '').trim()).filter(Boolean))]
        : [],
      reactionTriggerTargetScope: targetScopeFromUnknown(parsed.reactionTriggerTargetScope) ?? 'all_messages',
      reactionTriggerDirected: parsed.reactionTriggerDirected !== false,
      reactionTriggerMultiBotMode: multiBotModeFromUnknown(parsed.reactionTriggerMultiBotMode) ?? 'ask',
      reactionSessionScope: sessionScopeFromUnknown(parsed.reactionSessionScope) ?? 'chat',
      reactionReplyEnabled: parsed.reactionReplyEnabled === true,
      reactionReplyMode: parsed.reactionReplyMode === 'thread' ? 'thread' : 'reply',
      replySignature: baseDefaults.replySignature,
      agentTimeoutSeconds: baseDefaults.agentTimeoutSeconds,
      listening: typeof parsed.listening === 'boolean' ? parsed.listening : true,
      listenChats: Array.isArray(parsed.listenChats) ? parsed.listenChats : [],
      inboxMaxItems: normalizeStoredInboxCount(parsed.inboxMaxItems, DEFAULT_INBOX_MAX_ITEMS),
      inboxCleanupWarnThreshold: normalizeStoredInboxCount(
        parsed.inboxCleanupWarnThreshold,
        DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD
      ),
      allowedSenders: Array.isArray(parsed.allowedSenders) ? parsed.allowedSenders : [],
      agentId: baseDefaults.agentId,
      model: baseDefaults.model,
      reasoningEffort: baseDefaults.reasoningEffort,
      workspace: baseDefaults.workspace,
      wakeCommandsVersion: WAKE_COMMANDS_SCHEMA_VERSION,
      wakeCommands
    },
    ...(account ? { account } : {}),
    state: String(row.state) as LarkAvatarState['state'],
    ...(row.last_error ? { lastError: String(row.last_error) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
};

const inboxFromRow = (row: StateRow): LarkAvatarInboxItem => ({
  id: String(row.id), threadKey: String(row.thread_key), messageId: String(row.message_id),
  chatId: String(row.chat_id), chatType: String(row.chat_type),
  ...(row.chat_name ? { chatName: String(row.chat_name) } : {}),
  ...(row.chat_avatar_url ? { chatAvatarUrl: String(row.chat_avatar_url) } : {}),
  ...(row.sender_id ? { senderId: String(row.sender_id) } : {}),
  ...(row.sender_name ? { senderName: String(row.sender_name) } : {}),
  ...(row.sender_avatar_url ? { senderAvatarUrl: String(row.sender_avatar_url) } : {}),
  title: String(row.title), ...(row.summary ? { summary: String(row.summary) } : {}),
  tier: String(row.tier) as LarkAvatarInboxItem['tier'],
  ...(row.tier_reason ? { tierReason: String(row.tier_reason) } : {}),
  state: String(row.state) as LarkAvatarInboxItem['state'],
  occurredAt: String(row.occurred_at), receivedAt: String(row.received_at),
  payload: parseJson(row.payload, {})
});

const draftFromRow = (row: StateRow): LarkAvatarDraft => ({
  id: String(row.id), ...(row.item_id ? { itemId: String(row.item_id) } : {}),
  ...(row.thread_key ? { threadKey: String(row.thread_key) } : {}),
  target: String(row.target), ...(row.reply_root_id ? { replyRootId: String(row.reply_root_id) } : {}),
  ...(row.reply_quote ? { replyQuote: true } : {}),
  ...(row.reply_thread_chat ? { replyThreadChat: true } : {}),
  body: String(row.body),
  state: String(row.state) as LarkAvatarDraft['state'],
  ...(row.sent_message_id ? { sentMessageId: String(row.sent_message_id) } : {}),
  idempotencyKey: String(row.idempotency_key), attempts: Number(row.attempts),
  ...(row.last_error ? { lastError: String(row.last_error) } : {}),
  createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  ...(row.sent_at ? { sentAt: String(row.sent_at) } : {})
});

const reactionTriggerFromRow = (row: StateRow): LarkAvatarReactionTrigger => ({
  key: String(row.key),
  messageId: String(row.message_id),
  ...(row.chat_id ? { chatId: String(row.chat_id) } : {}),
  ...(row.operator_id ? { operatorId: String(row.operator_id) } : {}),
  ...(row.operator_type ? { operatorType: String(row.operator_type) } : {}),
  emoji: String(row.emoji),
  route: routeFromUnknown(row.route) ?? 'main',
  state: String(row.state) as LarkAvatarReactionTrigger['state'],
  ...(row.action_time ? { actionTime: String(row.action_time) } : {}),
  ...(row.reason ? { reason: String(row.reason) } : {}),
  ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
  ...(row.task_id ? { taskId: String(row.task_id) } : {}),
  payload: parseJson(row.payload, {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at)
});

const cardSendFromRow = (row: StateRow): LarkAvatarCardSendRecord => ({
  idempotencyKey: String(row.idempotency_key),
  cardHash: String(row.card_hash),
  targetChatId: String(row.target_chat_id),
  ...(row.target_thread_id ? { targetThreadId: String(row.target_thread_id) } : {}),
  state: String(row.state) as LarkAvatarCardSendRecord['state'],
  ...(row.bot_app_id ? { botAppId: String(row.bot_app_id) } : {}),
  ...(row.bot_name ? { botName: String(row.bot_name) } : {}),
  ...(row.staged_open_message_id ? { stagedOpenMessageId: String(row.staged_open_message_id) } : {}),
  ...(row.staged_web_message_id ? { stagedWebMessageId: String(row.staged_web_message_id) } : {}),
  ...(row.staged_chat_id ? { stagedChatId: String(row.staged_chat_id) } : {}),
  ...(row.forwarded_message_id ? { forwardedMessageId: String(row.forwarded_message_id) } : {}),
  ...(row.last_error ? { lastError: String(row.last_error) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at)
});

const insertValues = (record: LarkAvatarInboxItem) => ({
  id: record.id, thread_key: record.threadKey, message_id: record.messageId,
  chat_id: record.chatId, chat_type: record.chatType, chat_name: record.chatName ?? null,
  chat_avatar_url: record.chatAvatarUrl ?? null,
  sender_id: record.senderId ?? null, sender_name: record.senderName ?? null,
  sender_avatar_url: record.senderAvatarUrl ?? null,
  title: record.title, summary: record.summary ?? null, tier: record.tier,
  tier_reason: record.tierReason ?? null, state: record.state,
  occurred_at: record.occurredAt, received_at: record.receivedAt,
  payload: JSON.stringify(record.payload)
});

export class LarkAvatarStore {
  private readonly sqlite: ReturnType<typeof openDatabase>;

  constructor(filename: string) {
    this.sqlite = openDatabase(filename);
    configureWalDatabase(this.sqlite, filename);
    this.sqlite.exec(AVATAR_SCHEMA);
    const columns = this.sqlite.pragma('table_info(avatar_state)') as Array<{ name: string }>;
    if (!columns.some(column => column.name === 'tokens')) this.sqlite.exec('ALTER TABLE avatar_state ADD COLUMN tokens TEXT');
    if (!columns.some(column => column.name === 'credentials')) this.sqlite.exec('ALTER TABLE avatar_state ADD COLUMN credentials TEXT');
    const inboxColumns = this.sqlite.pragma('table_info(avatar_inbox)') as Array<{ name: string }>;
    if (!inboxColumns.some(column => column.name === 'chat_avatar_url')) this.sqlite.exec('ALTER TABLE avatar_inbox ADD COLUMN chat_avatar_url TEXT');
    if (!inboxColumns.some(column => column.name === 'sender_avatar_url')) this.sqlite.exec('ALTER TABLE avatar_inbox ADD COLUMN sender_avatar_url TEXT');
    const draftColumns = this.sqlite.pragma('table_info(avatar_drafts)') as Array<{ name: string }>;
    if (!draftColumns.some(column => column.name === 'reply_root_id')) this.sqlite.exec('ALTER TABLE avatar_drafts ADD COLUMN reply_root_id TEXT');
    if (!draftColumns.some(column => column.name === 'reply_quote')) this.sqlite.exec('ALTER TABLE avatar_drafts ADD COLUMN reply_quote INTEGER');
    if (!draftColumns.some(column => column.name === 'reply_thread_chat')) this.sqlite.exec('ALTER TABLE avatar_drafts ADD COLUMN reply_thread_chat INTEGER');
    const reactionColumns = this.sqlite.pragma('table_info(avatar_reaction_triggers)') as Array<{ name: string }>;
    // 旧库没有 action_time：补列后，历史失败记录仍可按「新 action_time」重试。
    if (!reactionColumns.some(column => column.name === 'action_time')) this.sqlite.exec('ALTER TABLE avatar_reaction_triggers ADD COLUMN action_time TEXT');
    this.sqlite.exec(`
      INSERT OR IGNORE INTO avatar_seen_messages (message_id, chat_id, occurred_at, seen_at)
      SELECT message_id, chat_id, 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM avatar_inbox
    `);
    this.migrateWakeCommandsIfNeeded();
    this.pruneInbox();
    this.pruneDrafts();
    this.pruneSeenMessages();
    this.pruneReactionTriggers();
    this.pruneCardSends();
  }

  /**
   * 幂等、可重入的唤醒规则迁移（Issue #167 → #171）：
   * - 仅当持久化 config 缺少 wakeCommandsVersion >= 2 或 wakeCommands 非数组时执行条件更新；
   * - v0（无 wakeCommands）与 v1（#167 继承层留空覆盖）升级至 v2 时，将当前实际生效值直接物化填入每条规则，
   *   升级后行为零回退，且此后每条规则完全独立、支持自由增删（不再复活已删内置项）；
   * - 使用 `WHERE id = ? AND updated_at = ?` 乐观锁避免多实例并发启动覆写新保存的配置。
   */
  migrateWakeCommandsIfNeeded(): { migrated: boolean } {
    const run = this.sqlite.transaction((): { migrated: boolean } => {
      const rows = this.sqlite.prepare('SELECT id, config, updated_at FROM avatar_state').all() as Array<{
        id: string;
        config: string;
        updated_at: string;
      }>;
      let migrated = false;
      for (const row of rows) {
        const parsed = parseJson<Record<string, unknown>>(row.config, {});
        if (!needsWakeCommandsMigration(parsed)) continue;
        const storedVersion = typeof parsed.wakeCommandsVersion === 'number' ? parsed.wakeCommandsVersion : 0;
        const fallbackPrefix = typeof parsed.triggerPrefix === 'string' && parsed.triggerPrefix.trim()
          ? parsed.triggerPrefix.trim()
          : '/ai';
        const baseDefaults = baseWakeDefaultsFromParsed(parsed as Partial<LarkAvatarState['config']>);
        const wakeCommands = normalizeWakeCommandsForRead(parsed.wakeCommands, {
          fallbackTriggerPrefix: fallbackPrefix,
          schemaVersion: storedVersion,
          materializeFrom: baseDefaults
        });
        const nextConfig = {
          ...parsed,
          triggerPrefix: extractPrimaryTriggerPrefix(wakeCommands, ''),
          wakeCommandsVersion: WAKE_COMMANDS_SCHEMA_VERSION,
          wakeCommands
        };
        const result = this.sqlite.prepare(
          'UPDATE avatar_state SET config = ? WHERE id = ? AND updated_at = ?'
        ).run(JSON.stringify(nextConfig), row.id, row.updated_at);
        if (result.changes > 0) migrated = true;
      }
      return { migrated };
    });
    return run();
  }

  close() { this.sqlite.close(); }

  getState(): LarkAvatarState | undefined {
    const row = this.sqlite.prepare('SELECT * FROM avatar_state LIMIT 1').get() as StateRow | undefined;
    return row ? stateFromRow(row) : undefined;
  }

  saveState(next: LarkAvatarState): void {
    this.sqlite.prepare(`INSERT INTO avatar_state
      (id, config, account, state, last_error, created_at, updated_at)
      VALUES (@id, @config, @account, @state, @last_error, @created_at, @updated_at)
      ON CONFLICT(id) DO UPDATE SET config=excluded.config, account=excluded.account,
      state=excluded.state, last_error=excluded.last_error, updated_at=excluded.updated_at`)
      .run({
        id: next.id, config: JSON.stringify(next.config),
        account: next.account ? JSON.stringify(next.account) : null,
        state: next.state, last_error: next.lastError ?? null,
        created_at: next.createdAt, updated_at: next.updatedAt
      });
  }

  getCredentials(): LarkAvatarCredentials | undefined {
    const row = this.sqlite.prepare('SELECT credentials FROM avatar_state LIMIT 1').get() as { credentials?: string | null } | undefined;
    const parsed = row?.credentials
      ? parseJson<LarkAvatarCredentials | undefined>(row.credentials, undefined)
      : undefined;
    if (!parsed?.cookies?.session) return undefined;
    return parsed;
  }

  saveCredentials(credentials: LarkAvatarCredentials | undefined): void {
    const row = this.sqlite.prepare('SELECT id FROM avatar_state LIMIT 1').get() as { id: string } | undefined;
    if (!row) return;
    this.sqlite.prepare('UPDATE avatar_state SET credentials = ? WHERE id = ?')
      .run(credentials ? JSON.stringify(credentials) : null, row.id);
  }

  upsertInbox(item: LarkAvatarInboxItem): { record: LarkAvatarInboxItem; created: boolean } {
    const run = this.sqlite.transaction(() => {
      const occurredAtMs = Number.isFinite(Date.parse(item.occurredAt)) ? Date.parse(item.occurredAt) : 0;
      const seenAtMs = Number.isFinite(Date.parse(item.receivedAt)) ? Date.parse(item.receivedAt) : Date.now();
      const existing = this.sqlite.prepare('SELECT * FROM avatar_inbox WHERE message_id = ?')
        .get(item.messageId) as StateRow | undefined;
      if (existing) {
        this.sqlite.prepare(`INSERT OR IGNORE INTO avatar_seen_messages (message_id, chat_id, occurred_at, seen_at)
          VALUES (?, ?, ?, ?)`).run(item.messageId, item.chatId, occurredAtMs, seenAtMs);
        this.sqlite.prepare(`UPDATE avatar_inbox SET
          chat_name = COALESCE(?, chat_name),
          chat_avatar_url = COALESCE(?, chat_avatar_url),
          sender_name = COALESCE(?, sender_name),
          sender_avatar_url = COALESCE(?, sender_avatar_url)
          WHERE message_id = ?`).run(
          item.chatName ?? null,
          item.chatAvatarUrl ?? null,
          item.senderName ?? null,
          item.senderAvatarUrl ?? null,
          item.messageId
        );
        const updated = this.sqlite.prepare('SELECT * FROM avatar_inbox WHERE message_id = ?')
          .get(item.messageId) as StateRow;
        return { record: inboxFromRow(updated), created: false };
      }
      const seen = this.sqlite.prepare('SELECT 1 FROM avatar_seen_messages WHERE message_id = ?')
        .get(item.messageId);
      if (seen) {
        return { record: item, created: false };
      }
      this.sqlite.prepare(`INSERT INTO avatar_seen_messages (message_id, chat_id, occurred_at, seen_at)
        VALUES (?, ?, ?, ?)`).run(item.messageId, item.chatId, occurredAtMs, seenAtMs);
      this.sqlite.prepare(`INSERT INTO avatar_inbox
        (id, thread_key, message_id, chat_id, chat_type, chat_name, chat_avatar_url,
         sender_id, sender_name, sender_avatar_url, title, summary, tier, tier_reason,
         state, occurred_at, received_at, payload)
        VALUES (@id, @thread_key, @message_id, @chat_id, @chat_type, @chat_name, @chat_avatar_url,
         @sender_id, @sender_name, @sender_avatar_url, @title, @summary,
         @tier, @tier_reason, @state, @occurred_at, @received_at, @payload)`).run(insertValues(item));
      this.pruneInbox();
      this.pruneSeenMessages();
      return { record: item, created: true };
    });
    return run();
  }

  hasSeenMessage(messageId: string): boolean {
    const row = this.sqlite.prepare('SELECT 1 FROM avatar_seen_messages WHERE message_id = ?').get(messageId);
    return Boolean(row);
  }

  pruneSeenMessages(limit = MAX_SEEN_MESSAGES): number {
    const count = Number((this.sqlite.prepare('SELECT count(*) AS count FROM avatar_seen_messages').get() as { count?: number } | undefined)?.count ?? 0);
    const excess = count - limit;
    if (excess <= 0) return 0;
    const result = this.sqlite.prepare(`
      DELETE FROM avatar_seen_messages WHERE rowid IN (
        SELECT rowid FROM avatar_seen_messages ORDER BY seen_at ASC, rowid ASC LIMIT ?
      )
    `).run(excess);
    return result.changes;
  }

  inboxMaxItems(): number {
    return this.getState()?.config.inboxMaxItems ?? DEFAULT_INBOX_MAX_ITEMS;
  }

  inboxCount(): number {
    return Number((this.sqlite.prepare('SELECT count(*) AS count FROM avatar_inbox').get() as { count?: number } | undefined)?.count ?? 0);
  }

  listInbox(states?: string[], tier?: string, limit?: number): LarkAvatarInboxItem[] {
    const filters: string[] = [];
    const params: unknown[] = [];
    if (states?.length) { filters.push(`state IN (${states.map(() => '?').join(',')})`); params.push(...states); }
    if (tier) { filters.push('tier = ?'); params.push(tier); }
    const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
    const effectiveLimit = limit !== undefined
      ? (Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0)
      : this.inboxMaxItems();
    const limitClause = effectiveLimit > 0 ? ' LIMIT ?' : '';
    if (effectiveLimit > 0) params.push(effectiveLimit);
    const rows = this.sqlite.prepare(`SELECT * FROM avatar_inbox${where} ORDER BY received_at DESC, rowid DESC${limitClause}`)
      .all(...params) as StateRow[];
    return rows.map(inboxFromRow);
  }

  pruneInbox(limit?: number): number {
    const effectiveLimit = limit !== undefined ? Math.floor(limit) : this.inboxMaxItems();
    if (!Number.isFinite(effectiveLimit) || effectiveLimit <= 0) return 0;
    const count = this.inboxCount();
    const excess = count - effectiveLimit;
    if (excess <= 0) return 0;
    const result = this.sqlite.prepare(`
      DELETE FROM avatar_inbox WHERE rowid IN (
        SELECT rowid FROM avatar_inbox ORDER BY received_at ASC, rowid ASC LIMIT ?
      )
    `).run(excess);
    return result.changes;
  }

  /**
   * 清理展示用的消息记录，保留最近 keepLatest 条（0 表示清空全部）。
   * 不清理 avatar_seen_messages、avatar_chat_cursor 与 avatar_drafts，
   * 确保已处理消息不会被重复触发。
   */
  cleanupInbox(keepLatest = 0): { deleted: number; remaining: number } {
    const keep = Math.max(0, Math.floor(keepLatest));
    const run = this.sqlite.transaction(() => {
      if (keep === 0) {
        const result = this.sqlite.prepare('DELETE FROM avatar_inbox').run();
        return { deleted: result.changes, remaining: 0 };
      }
      const deleted = this.pruneInbox(keep);
      return { deleted, remaining: this.inboxCount() };
    });
    return run();
  }

  inboxItem(id: string): LarkAvatarInboxItem | undefined {
    const row = this.sqlite.prepare('SELECT * FROM avatar_inbox WHERE id = ?').get(id) as StateRow | undefined;
    return row ? inboxFromRow(row) : undefined;
  }

  setInboxState(id: string, state: string, summary?: string, tier?: string): LarkAvatarInboxItem | undefined {
    const current = this.inboxItem(id);
    if (!current) return undefined;
    const next = { ...current, state: state as LarkAvatarInboxItem['state'],
      ...(summary !== undefined ? { summary } : {}), ...(tier ? { tier: tier as LarkAvatarInboxItem['tier'] } : {}) };
    this.sqlite.prepare(`UPDATE avatar_inbox SET state = ?, summary = ?, tier = ? WHERE id = ?`)
      .run(next.state, next.summary ?? null, next.tier, id);
    this.pruneInbox();
    return next;
  }

  saveDraft(draft: LarkAvatarDraft): void {
    this.sqlite.prepare(`INSERT INTO avatar_drafts
      (id, item_id, thread_key, target, reply_root_id, reply_quote, reply_thread_chat,
       body, state, sent_message_id, idempotency_key,
       attempts, last_error, created_at, updated_at, sent_at)
      VALUES (@id, @item_id, @thread_key, @target, @reply_root_id, @reply_quote, @reply_thread_chat,
       @body, @state, @sent_message_id,
       @idempotency_key, @attempts, @last_error, @created_at, @updated_at, @sent_at)
      ON CONFLICT(id) DO UPDATE SET item_id=excluded.item_id, thread_key=excluded.thread_key,
       target=excluded.target, reply_root_id=excluded.reply_root_id, reply_quote=excluded.reply_quote,
       reply_thread_chat=excluded.reply_thread_chat, body=excluded.body, state=excluded.state,
       sent_message_id=excluded.sent_message_id, attempts=excluded.attempts,
       last_error=excluded.last_error, updated_at=excluded.updated_at, sent_at=excluded.sent_at`)
      .run({
        id: draft.id, item_id: draft.itemId ?? null, thread_key: draft.threadKey ?? null,
        target: draft.target, reply_root_id: draft.replyRootId ?? null,
        reply_quote: draft.replyQuote ? 1 : 0, reply_thread_chat: draft.replyThreadChat ? 1 : 0,
        body: draft.body, state: draft.state,
        sent_message_id: draft.sentMessageId ?? null, idempotency_key: draft.idempotencyKey,
        attempts: draft.attempts, last_error: draft.lastError ?? null,
        created_at: draft.createdAt, updated_at: draft.updatedAt, sent_at: draft.sentAt ?? null
      });
    this.pruneDrafts();
  }

  pruneDrafts(limit = MAX_DRAFT_ITEMS): number {
    const count = Number((this.sqlite.prepare('SELECT count(*) AS count FROM avatar_drafts').get() as { count?: number } | undefined)?.count ?? 0);
    const excess = count - limit;
    if (excess <= 0) return 0;
    const result = this.sqlite.prepare(`
      DELETE FROM avatar_drafts WHERE rowid IN (
        SELECT rowid FROM avatar_drafts
        WHERE state != 'pending'
        ORDER BY updated_at ASC, rowid ASC LIMIT ?
      )
    `).run(excess);
    return result.changes;
  }

  draft(id: string): LarkAvatarDraft | undefined {
    const row = this.sqlite.prepare('SELECT * FROM avatar_drafts WHERE id = ?').get(id) as StateRow | undefined;
    return row ? draftFromRow(row) : undefined;
  }

  draftByIdempotencyKey(key: string): LarkAvatarDraft | undefined {
    const row = this.sqlite.prepare('SELECT * FROM avatar_drafts WHERE idempotency_key = ?').get(key) as StateRow | undefined;
    return row ? draftFromRow(row) : undefined;
  }

  draftBySentMessageId(messageId: string): LarkAvatarDraft | undefined {
    const row = this.sqlite.prepare('SELECT * FROM avatar_drafts WHERE sent_message_id = ? LIMIT 1').get(messageId) as StateRow | undefined;
    return row ? draftFromRow(row) : undefined;
  }

  /**
   * 领取一次表情触发权：同一用户+消息（跨表情去重）只允许触发一次；
   * 同时兼容升级前写入的旧版（含 emoji）账本记录，避免升级窗口内重投或补点不同表情重复派发。
   * 去重和失败原因都落在同一张表里，重启后仍然有效。
   */
  recordReactionTrigger(trigger: LarkAvatarReactionTrigger): boolean {
    return this.claimReactionTrigger(trigger) === 'claimed';
  }

  private findLegacyReactionTrigger(messageId: string, operatorId?: string): LarkAvatarReactionTrigger | undefined {
    const normalizedOp = operatorId?.trim() || '';
    const row = normalizedOp
      ? this.sqlite.prepare(`
          SELECT * FROM avatar_reaction_triggers
          WHERE message_id = ? AND operator_id = ?
          ORDER BY
            CASE state
              WHEN 'dispatched' THEN 0
              WHEN 'dispatching' THEN 1
              WHEN 'awaiting_route' THEN 2
              WHEN 'pending' THEN 3
              ELSE 4
            END ASC,
            updated_at DESC,
            rowid DESC
          LIMIT 1
        `).get(messageId, normalizedOp) as StateRow | undefined
      : this.sqlite.prepare(`
          SELECT * FROM avatar_reaction_triggers
          WHERE message_id = ? AND (operator_id IS NULL OR operator_id = '')
          ORDER BY
            CASE state
              WHEN 'dispatched' THEN 0
              WHEN 'dispatching' THEN 1
              WHEN 'awaiting_route' THEN 2
              WHEN 'pending' THEN 3
              ELSE 4
            END ASC,
            updated_at DESC,
            rowid DESC
          LIMIT 1
        `).get(messageId) as StateRow | undefined;
    return row ? reactionTriggerFromRow(row) : undefined;
  }

  /** 按跨表情主键查账本；未命中时回退查询旧版（含 emoji 键）同消息+同操作人记录，保障升级无重复触发。 */
  findReactionTriggerForDedup(key: string, messageId: string, operatorId?: string): LarkAvatarReactionTrigger | undefined {
    return this.reactionTrigger(key) ?? this.findLegacyReactionTrigger(messageId, operatorId);
  }

  /**
   * 领取结果：
   * - claimed：本次调用拿到处理权；
   * - duplicate：同一事件或同消息+同操作人的跨表情事件已处理/正在处理；
   * - dispatch_uncertain：上次已经进入派发但进程失联，无法判断 Agent 轮次是否已开始。
   *   这时**不能**自动重派（runtime 的 clientMessageId 去重只有 30 秒内存窗口），
   *   只把记录标成失败，等用户重新加表情（新 action_time）再试。
   */
  claimReactionTrigger(trigger: LarkAvatarReactionTrigger): 'claimed' | 'duplicate' | 'dispatch_uncertain' {
    const run = this.sqlite.transaction((): 'claimed' | 'duplicate' | 'dispatch_uncertain' => {
      const insertTrigger = () => {
        this.sqlite.prepare(`INSERT INTO avatar_reaction_triggers
          (key, message_id, chat_id, operator_id, operator_type, emoji, route, state,
           reason, session_id, task_id, payload, action_time, created_at, updated_at)
          VALUES (@key, @message_id, @chat_id, @operator_id, @operator_type, @emoji, @route, @state,
           @reason, @session_id, @task_id, @payload, @action_time, @created_at, @updated_at)`).run({
          key: trigger.key,
          message_id: trigger.messageId,
          chat_id: trigger.chatId ?? null,
          operator_id: trigger.operatorId ?? null,
          operator_type: trigger.operatorType ?? null,
          emoji: trigger.emoji,
          route: trigger.route,
          state: trigger.state,
          reason: trigger.reason ?? null,
          session_id: trigger.sessionId ?? null,
          task_id: trigger.taskId ?? null,
          payload: JSON.stringify(trigger.payload),
          action_time: trigger.actionTime ?? null,
          created_at: trigger.createdAt,
          updated_at: trigger.updatedAt
        });
        this.pruneReactionTriggers();
      };

      const existing = this.reactionTrigger(trigger.key) ?? this.findLegacyReactionTrigger(trigger.messageId, trigger.operatorId);
      if (!existing) {
        insertTrigger();
        return 'claimed';
      }

      // 同一 (messageId, operatorId) 已存在：成功/排队中的记录保持「跨表情只触发一次」；
      // 失败或跳过的记录，如果用户重新加了一次表情（action_time 变化），允许再试。
      // 进程在落账后、派发前崩溃会留下 pending；超过 2 分钟的 pending 视为中断，
      // 允许飞书重投的同一事件（action_time 不变）重新领取，否则这条表情会被永久吞掉。
      // dispatching 则不同：派发可能已经发生，自动重领会真的跑第二轮。
      const stale = Date.now() - Date.parse(existing.updatedAt) > 2 * 60_000;
      if (existing.state === 'dispatching' && stale) {
        this.sqlite.prepare(`UPDATE avatar_reaction_triggers SET state = 'failed', reason = ?, updated_at = ? WHERE key = ?`)
          .run(
            `dispatch_uncertain: 上次派发后进程中断，无法确认 Agent 轮次是否已开始；请重新添加表情再试（${existing.updatedAt}）`,
            trigger.updatedAt,
            existing.key
          );
        return 'dispatch_uncertain';
      }
      const stalePending = existing.state === 'pending' && stale;
      if (stalePending) {
        if (existing.key === trigger.key) {
          this.sqlite.prepare(`UPDATE avatar_reaction_triggers SET emoji = ?, state = ?, route = ?, reason = ?,
            session_id = NULL, task_id = NULL, action_time = ?, updated_at = ? WHERE key = ?`)
            .run(
              trigger.emoji,
              trigger.state,
              trigger.route,
              trigger.reason ?? null,
              trigger.actionTime ?? existing.actionTime ?? null,
              trigger.updatedAt,
              trigger.key
            );
        } else {
          this.sqlite.prepare(`UPDATE avatar_reaction_triggers SET state = 'ignored', reason = 'superseded', updated_at = ? WHERE key = ?`)
            .run(trigger.updatedAt, existing.key);
          insertTrigger();
        }
        return 'claimed';
      }
      const retryable = existing.state === 'failed' || existing.state === 'ignored';
      if (!retryable || !trigger.actionTime || trigger.actionTime === existing.actionTime) return 'duplicate';
      if (existing.key === trigger.key) {
        this.sqlite.prepare(`UPDATE avatar_reaction_triggers SET emoji = ?, state = ?, route = ?, reason = ?,
          session_id = NULL, task_id = NULL, action_time = ?, updated_at = ? WHERE key = ?`)
          .run(trigger.emoji, trigger.state, trigger.route, trigger.reason ?? null, trigger.actionTime, trigger.updatedAt, trigger.key);
      } else {
        insertTrigger();
      }
      return 'claimed';
    });
    return run();
  }

  /**
   * 原子地把状态从期望值迁走（compare-and-swap）。
   * 卡片双击、并发重投都用它抢占，避免“先读后写”让两个请求都认为自己拿到了处理权。
   */
  transitionReactionTrigger(
    key: string,
    from: LarkAvatarReactionTrigger['state'][],
    to: LarkAvatarReactionTrigger['state'],
    updatedAt: string
  ): boolean {
    if (!from.length) return false;
    const placeholders = from.map(() => '?').join(', ');
    const result = this.sqlite.prepare(`UPDATE avatar_reaction_triggers SET state = ?, updated_at = ?
      WHERE key = ? AND state IN (${placeholders})`).run(to, updatedAt, key, ...from);
    return result.changes > 0;
  }

  updateReactionTrigger(key: string, patch: {
    state?: LarkAvatarReactionTrigger['state'];
    route?: LarkAvatarReactionTrigger['route'];
    reason?: string | undefined;
    sessionId?: string | undefined;
    taskId?: string | undefined;
    payload?: Record<string, unknown>;
    updatedAt: string;
  }): LarkAvatarReactionTrigger | undefined {
    const current = this.reactionTrigger(key);
    if (!current) return undefined;
    const next: LarkAvatarReactionTrigger = {
      ...current,
      ...(patch.state ? { state: patch.state } : {}),
      ...(patch.route ? { route: patch.route } : {}),
      ...(patch.reason !== undefined ? { reason: patch.reason } : {}),
      ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
      ...(patch.taskId !== undefined ? { taskId: patch.taskId } : {}),
      ...(patch.payload !== undefined ? { payload: patch.payload } : {}),
      updatedAt: patch.updatedAt
    };
    this.sqlite.prepare(`UPDATE avatar_reaction_triggers SET state = ?, route = ?, reason = ?, session_id = ?,
      task_id = ?, payload = ?, updated_at = ? WHERE key = ?`).run(
      next.state,
      next.route,
      next.reason ?? null,
      next.sessionId ?? null,
      next.taskId ?? null,
      JSON.stringify(next.payload),
      next.updatedAt,
      key
    );
    return next;
  }

  reactionTrigger(key: string): LarkAvatarReactionTrigger | undefined {
    const row = this.sqlite.prepare('SELECT * FROM avatar_reaction_triggers WHERE key = ?').get(key) as StateRow | undefined;
    return row ? reactionTriggerFromRow(row) : undefined;
  }

  listReactionTriggers(limit = 50): LarkAvatarReactionTrigger[] {
    const rows = this.sqlite.prepare(`SELECT * FROM avatar_reaction_triggers
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(Math.min(MAX_REACTION_TRIGGERS, Math.max(1, limit))) as StateRow[];
    return rows.map(reactionTriggerFromRow);
  }

  pruneReactionTriggers(limit = MAX_REACTION_TRIGGERS): number {
    const count = Number((this.sqlite.prepare('SELECT count(*) AS count FROM avatar_reaction_triggers').get() as { count?: number } | undefined)?.count ?? 0);
    const excess = count - limit;
    if (excess <= 0) return 0;
    const result = this.sqlite.prepare(`
      DELETE FROM avatar_reaction_triggers WHERE key IN (
        SELECT key FROM avatar_reaction_triggers ORDER BY created_at ASC, rowid ASC LIMIT ?
      )
    `).run(excess);
    return result.changes;
  }

  listDrafts(state?: string): LarkAvatarDraft[] {
    const rows = state
      ? this.sqlite.prepare(`SELECT * FROM avatar_drafts WHERE state = ? ORDER BY updated_at DESC LIMIT ${MAX_DRAFT_ITEMS}`).all(state)
      : this.sqlite.prepare(`SELECT * FROM avatar_drafts ORDER BY updated_at DESC LIMIT ${MAX_DRAFT_ITEMS}`).all();
    return (rows as StateRow[]).map(draftFromRow);
  }

  latestMessageTime(chatId: string): number | undefined {
    const row = this.sqlite.prepare('SELECT occurred_at FROM avatar_inbox WHERE chat_id = ? ORDER BY occurred_at DESC LIMIT 1')
      .get(chatId) as { occurred_at?: string } | undefined;
    const parsed = Date.parse(row?.occurred_at ?? '');
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  cursor(chatId: string): number | undefined {
    const row = this.sqlite.prepare('SELECT last_seen_at FROM avatar_chat_cursor WHERE chat_id = ?')
      .get(chatId) as { last_seen_at?: number } | undefined;
    return Number.isFinite(row?.last_seen_at) ? Number(row?.last_seen_at) : undefined;
  }

  setCursor(chatId: string, lastSeenAt: number): void {
    const next = Math.max(0, Math.floor(lastSeenAt));
    this.sqlite.prepare(`INSERT INTO avatar_chat_cursor (chat_id, last_seen_at)
      VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET last_seen_at = MAX(avatar_chat_cursor.last_seen_at, excluded.last_seen_at)`)
      .run(chatId, next);
  }

  cardSend(idempotencyKey: string): LarkAvatarCardSendRecord | undefined {
    const row = this.sqlite.prepare('SELECT * FROM avatar_card_sends WHERE idempotency_key = ?')
      .get(idempotencyKey) as StateRow | undefined;
    return row ? cardSendFromRow(row) : undefined;
  }

  saveCardSend(record: LarkAvatarCardSendRecord): void {
    this.sqlite.prepare(`INSERT INTO avatar_card_sends
      (idempotency_key, card_hash, target_chat_id, target_thread_id, state,
       bot_app_id, bot_name, staged_open_message_id, staged_web_message_id, staged_chat_id,
       forwarded_message_id, last_error, created_at, updated_at)
      VALUES (@idempotency_key, @card_hash, @target_chat_id, @target_thread_id, @state,
       @bot_app_id, @bot_name, @staged_open_message_id, @staged_web_message_id, @staged_chat_id,
       @forwarded_message_id, @last_error, @created_at, @updated_at)
      ON CONFLICT(idempotency_key) DO UPDATE SET
       card_hash=excluded.card_hash,
       target_chat_id=excluded.target_chat_id,
       target_thread_id=excluded.target_thread_id,
       state=excluded.state,
       bot_app_id=COALESCE(excluded.bot_app_id, avatar_card_sends.bot_app_id),
       bot_name=COALESCE(excluded.bot_name, avatar_card_sends.bot_name),
       staged_open_message_id=COALESCE(excluded.staged_open_message_id, avatar_card_sends.staged_open_message_id),
       staged_web_message_id=COALESCE(excluded.staged_web_message_id, avatar_card_sends.staged_web_message_id),
       staged_chat_id=COALESCE(excluded.staged_chat_id, avatar_card_sends.staged_chat_id),
       forwarded_message_id=COALESCE(excluded.forwarded_message_id, avatar_card_sends.forwarded_message_id),
       last_error=excluded.last_error,
       updated_at=excluded.updated_at`).run({
      idempotency_key: record.idempotencyKey,
      card_hash: record.cardHash,
      target_chat_id: record.targetChatId,
      target_thread_id: record.targetThreadId ?? null,
      state: record.state,
      bot_app_id: record.botAppId ?? null,
      bot_name: record.botName ?? null,
      staged_open_message_id: record.stagedOpenMessageId ?? null,
      staged_web_message_id: record.stagedWebMessageId ?? null,
      staged_chat_id: record.stagedChatId ?? null,
      forwarded_message_id: record.forwardedMessageId ?? null,
      last_error: record.lastError ?? null,
      created_at: record.createdAt,
      updated_at: record.updatedAt
    });
    this.pruneCardSends();
  }

  pruneCardSends(limit = MAX_CARD_SENDS): number {
    const count = Number((this.sqlite.prepare('SELECT count(*) AS count FROM avatar_card_sends').get() as { count?: number } | undefined)?.count ?? 0);
    const excess = count - limit;
    if (excess <= 0) return 0;
    const result = this.sqlite.prepare(`
      DELETE FROM avatar_card_sends WHERE idempotency_key IN (
        SELECT idempotency_key FROM avatar_card_sends ORDER BY updated_at ASC, rowid ASC LIMIT ?
      )
    `).run(excess);
    return result.changes;
  }

  statusCounts(): { inbox: number; action: number; pendingDrafts: number } {
    const count = (sql: string) => Number((this.sqlite.prepare(sql).get() as { count: number }).count);
    return {
      inbox: count('SELECT count(*) AS count FROM avatar_inbox'),
      action: count("SELECT count(*) AS count FROM avatar_inbox WHERE state = 'new' AND tier = 'action'"),
      pendingDrafts: count("SELECT count(*) AS count FROM avatar_drafts WHERE state = 'pending'")
    };
  }
}
