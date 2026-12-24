import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '@agent-dock/agent-dock-storage';
import {
  DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD,
  DEFAULT_INBOX_MAX_ITEMS,
  DEFAULT_REPLY_FORWARD_MODE,
  LarkAvatarStore,
  MAX_DRAFT_ITEMS,
  MAX_INBOX_ITEMS
} from './store.js';
import { legacyReactionTriggerKey, reactionTriggerKey } from './reaction-trigger.js';
import type { LarkAvatarDraft, LarkAvatarInboxItem, LarkAvatarReactionTrigger, LarkAvatarState } from './types.js';

const stores: LarkAvatarStore[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const item = (index: number): LarkAvatarInboxItem => ({
  id: `item_${index}`,
  threadKey: 'lark:oc_chat',
  messageId: `om_${index}`,
  chatId: 'oc_chat',
  chatType: 'group',
  senderId: '100',
  senderName: '测试用户',
  title: `消息 ${index}`,
  tier: 'fyi',
  state: 'handled',
  occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  payload: {}
});

const draft = (index: number, state: LarkAvatarDraft['state'] = 'sent'): LarkAvatarDraft => ({
  id: `draft_${index}`,
  target: 'oc_chat',
  body: `回复 ${index}`,
  state,
  idempotencyKey: `key_${index}`,
  attempts: 1,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
});

describe('Lark avatar store', () => {
  it('keeps only the newest global inbox messages', () => {
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);

    for (let index = 0; index <= MAX_INBOX_ITEMS; index++) store.upsertInbox(item(index));

    expect(store.listInbox()).toHaveLength(MAX_INBOX_ITEMS);
    expect(store.inboxItem('item_0')).toBeUndefined();
    expect(store.inboxItem(`item_${MAX_INBOX_ITEMS}`)).toMatchObject({ messageId: `om_${MAX_INBOX_ITEMS}` });
  });

  it('prunes old settled drafts but keeps pending replies', () => {
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);

    for (let index = 0; index < MAX_DRAFT_ITEMS; index++) store.saveDraft(draft(index));
    expect(store.listDrafts()).toHaveLength(MAX_DRAFT_ITEMS);

    store.saveDraft(draft(MAX_DRAFT_ITEMS));
    expect(store.listDrafts()).toHaveLength(MAX_DRAFT_ITEMS);
    expect(store.draft('draft_0')).toBeUndefined();

    store.saveDraft(draft(10_000, 'pending'));
    expect(store.draft('draft_10000')).toMatchObject({ state: 'pending' });
    expect(store.listDrafts()).toHaveLength(MAX_DRAFT_ITEMS);
    expect(store.draft('draft_1')).toBeUndefined();
  });

  it('deduplicates seen messageIds even after pruneInbox evicts old items', () => {
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);

    for (let index = 0; index <= MAX_INBOX_ITEMS; index++) {
      expect(store.upsertInbox(item(index)).created).toBe(true);
    }

    expect(store.inboxItem('item_0')).toBeUndefined();
    expect(store.hasSeenMessage('om_0')).toBe(true);

    const replay = store.upsertInbox({ ...item(0), id: 'item_0_replay' });
    expect(replay.created).toBe(false);
    expect(store.inboxItem('item_0_replay')).toBeUndefined();
    expect(store.listInbox()).toHaveLength(MAX_INBOX_ITEMS);
  });

  it('advances chat cursor monotonically without moving backwards', () => {
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);

    expect(store.cursor('oc_chat')).toBeUndefined();
    store.setCursor('oc_chat', 1_767_225_700_000);
    expect(store.cursor('oc_chat')).toBe(1_767_225_700_000);

    store.setCursor('oc_chat', 1_767_225_600_000);
    expect(store.cursor('oc_chat')).toBe(1_767_225_700_000);

    store.setCursor('oc_chat', 1_767_225_800_000);
    expect(store.cursor('oc_chat')).toBe(1_767_225_800_000);
  });

  it('backfills seen message ids from an existing inbox when upgrading', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avatar-upgrade-'));
    tempDirs.push(dir);
    const filename = join(dir, 'avatar.db');
    const sqlite = openDatabase(filename);
    sqlite.exec(`
      CREATE TABLE avatar_inbox (
        id TEXT PRIMARY KEY, thread_key TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE,
        chat_id TEXT NOT NULL, chat_type TEXT NOT NULL, chat_name TEXT,
        chat_avatar_url TEXT, sender_id TEXT, sender_name TEXT, sender_avatar_url TEXT,
        title TEXT NOT NULL, summary TEXT,
        tier TEXT NOT NULL, tier_reason TEXT, state TEXT NOT NULL,
        occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT NOT NULL
      );
    `);
    sqlite.prepare(`INSERT INTO avatar_inbox
      (id, thread_key, message_id, chat_id, chat_type, sender_id, title, tier, state, occurred_at, received_at, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'item_legacy',
      'lark:oc_chat',
      'om_legacy',
      'oc_chat',
      'group',
      '42',
      '/ai 升级前的消息',
      'fyi',
      'handled',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      '{}'
    );
    sqlite.close();

    const store = new LarkAvatarStore(filename);
    stores.push(store);

    expect(store.hasSeenMessage('om_legacy')).toBe(true);
    for (let index = 0; index <= MAX_INBOX_ITEMS; index++) store.upsertInbox(item(index));
    expect(store.inboxItem('item_legacy')).toBeUndefined();

    const replay = store.upsertInbox({ ...item(0), id: 'item_legacy_replay', messageId: 'om_legacy' });
    expect(replay.created).toBe(false);
    expect(store.inboxItem('item_legacy_replay')).toBeUndefined();
    expect(store.hasSeenMessage('om_legacy')).toBe(true);
  });

  it('allows a stale pending reaction trigger to be reclaimed after a restart', () => {
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);
    const trigger = (
      key: string,
      updatedAt: string,
      actionTime = '1000',
      state: LarkAvatarReactionTrigger['state'] = 'pending',
      messageId = key.split('\u0000')[0] || 'om_test'
    ): LarkAvatarReactionTrigger => ({
      key,
      messageId,
      emoji: 'THUMBSUP',
      route: 'main',
      operatorId: 'ou_me',
      operatorType: 'user',
      state,
      actionTime,
      payload: {},
      createdAt: updatedAt,
      updatedAt
    });

    const freshKey = 'om_fresh\u0000ou_me\u0000THUMBSUP';
    const fresh = new Date().toISOString();
    expect(store.recordReactionTrigger(trigger(freshKey, fresh))).toBe(true);
    // 刚写入的 pending 仍然只允许一次，防止同一事件在进程内重复派发。
    expect(store.recordReactionTrigger(trigger(freshKey, fresh))).toBe(false);

    const staleKey = 'om_stale\u0000ou_me\u0000THUMBSUP';
    expect(store.recordReactionTrigger(trigger(staleKey, '2020-01-01T00:00:00.000Z'))).toBe(true);
    // 超过 2 分钟的 pending 说明进程在落账后、派发前中断；飞书重投同一 action_time 应能重领。
    expect(store.recordReactionTrigger(trigger(staleKey, '2020-01-01T00:00:00.000Z', '1000'))).toBe(true);
  });

  it('does not auto-reclaim a stale dispatching trigger because the turn may already have started', () => {
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);
    const now = new Date().toISOString();
    const record: LarkAvatarReactionTrigger = {
      key: 'stale-dispatching-key',
      messageId: 'om_test',
      emoji: 'THUMBSUP',
      route: 'main',
      operatorId: 'ou_me',
      operatorType: 'user',
      state: 'pending',
      actionTime: '1000',
      payload: {},
      createdAt: now,
      updatedAt: now
    };
    expect(store.claimReactionTrigger(record)).toBe('claimed');
    expect(store.claimReactionTrigger(record)).toBe('duplicate');
    // 派发开始后被进程崩溃打断，记录停在 dispatching 且已过 2 分钟。
    store.updateReactionTrigger(record.key, { state: 'dispatching', updatedAt: '2020-01-01T00:00:00.000Z' });
    // 已进入 dispatching 且超过 2 分钟：不能自动重派，只标成 dispatch_uncertain。
    expect(store.claimReactionTrigger({ ...record, updatedAt: now })).toBe('dispatch_uncertain');
    expect(store.reactionTrigger(record.key)).toMatchObject({ state: 'failed' });
    expect(store.reactionTrigger(record.key)!.reason).toContain('dispatch_uncertain');
    // 同一事件重投仍是 duplicate，不能因为变成 failed 就自动重跑。
    expect(store.claimReactionTrigger({ ...record, updatedAt: now })).toBe('duplicate');
    // 用户重新加表情（新 action_time）才允许重试。
    expect(store.claimReactionTrigger({ ...record, updatedAt: now, actionTime: '2000' })).toBe('claimed');
  });
  it('survives a real process restart: a reopened database still refuses to re-dispatch dispatching rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-reaction-restart-'));
    tempDirs.push(dir);
    const file = join(dir, 'avatar.db');
    const record: LarkAvatarReactionTrigger = {
      key: 'restart-key',
      messageId: 'om_restart',
      emoji: 'THUMBSUP',
      route: 'main',
      operatorId: 'ou_me',
      operatorType: 'user',
      state: 'pending',
      actionTime: '1000',
      payload: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const first = new LarkAvatarStore(file);
    expect(first.claimReactionTrigger(record)).toBe('claimed');
    first.updateReactionTrigger(record.key, { state: 'dispatching', updatedAt: '2020-01-01T00:00:00.000Z' });
    first.close();

    // 新进程/新连接读同一个库：stale dispatching 仍然不能自动重派。
    const reopened = new LarkAvatarStore(file);
    try {
      expect(reopened.claimReactionTrigger({ ...record, updatedAt: new Date().toISOString() })).toBe('dispatch_uncertain');
      expect(reopened.reactionTrigger(record.key)).toMatchObject({ state: 'failed' });
    } finally {
      reopened.close();
    }
  });

  const sampleState = (overrides: Partial<LarkAvatarState['config']> = {}): LarkAvatarState => ({
    id: 'avatar_1',
    config: {
      region: 'feishu',
      triggerPrefix: '/ai',
      contextMessages: 10,
      contextScope: 'anchor',
      replyInTopic: true,
      replyMode: 'direct',
      replyForwardMode: DEFAULT_REPLY_FORWARD_MODE,
      emojiReactions: false,
      messageRoute: 'avatar',
      reactionTriggerEnabled: false,
      reactionTriggerEmoji: '',
      reactionTriggerRoute: 'main',
      reactionTriggerIgnoreBots: true,
      replySignature: '',
      agentTimeoutSeconds: 7_200,
      listening: true,
      listenChats: [],
      inboxMaxItems: DEFAULT_INBOX_MAX_ITEMS,
      inboxCleanupWarnThreshold: DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD,
      allowedSenders: [],
      agentId: 'codex',
      model: '',
      reasoningEffort: '',
      workspace: '',
      ...overrides
    },
    state: 'connected',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  });

  it('respects custom inboxMaxItems and preserves all records when set to 0 (unlimited) across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avatar-retention-'));
    tempDirs.push(dir);
    const file = join(dir, 'avatar.db');

    const store = new LarkAvatarStore(file);
    // 自定义上限：85 条
    store.saveState(sampleState({ inboxMaxItems: 85, inboxCleanupWarnThreshold: 70 }));
    for (let index = 0; index < 95; index++) store.upsertInbox(item(index));
    expect(store.inboxCount()).toBe(85);
    expect(store.listInbox()).toHaveLength(85);
    expect(store.inboxItem('item_0')).toBeUndefined();
    expect(store.inboxItem('item_94')).toMatchObject({ messageId: 'om_94' });

    // 改为 0（不限制）：写入更多消息不再淘汰，重启重开也不会被默认 60 裁掉
    store.saveState(sampleState({ inboxMaxItems: 0, inboxCleanupWarnThreshold: 70 }));
    for (let index = 95; index < 120; index++) store.upsertInbox(item(index));
    expect(store.inboxCount()).toBe(110);
    expect(store.listInbox()).toHaveLength(110);
    store.close();

    const reopened = new LarkAvatarStore(file);
    stores.push(reopened);
    expect(reopened.getState()?.config).toMatchObject({ inboxMaxItems: 0, inboxCleanupWarnThreshold: 70 });
    expect(reopened.inboxCount()).toBe(110);
    expect(reopened.listInbox()).toHaveLength(110);
    expect(reopened.listInbox(undefined, undefined, 25)).toHaveLength(25);
  });

  it('cleans up inbox items cleanly without removing seen deduplication records or cursors', () => {
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);
    store.saveState(sampleState({ inboxMaxItems: 0, inboxCleanupWarnThreshold: 50 }));
    for (let index = 0; index < 80; index++) store.upsertInbox(item(index));
    store.setCursor('oc_chat', 1_767_225_900_000);
    store.saveDraft(draft(1, 'pending'));

    const trimmed = store.cleanupInbox(20);
    expect(trimmed).toEqual({ deleted: 60, remaining: 20 });
    expect(store.inboxCount()).toBe(20);
    expect(store.inboxItem('item_0')).toBeUndefined();
    expect(store.inboxItem('item_79')).toMatchObject({ messageId: 'om_79' });
    // 去重表、游标、草稿都保持完整
    expect(store.hasSeenMessage('om_0')).toBe(true);
    expect(store.cursor('oc_chat')).toBe(1_767_225_900_000);
    expect(store.draft('draft_1')).toMatchObject({ state: 'pending' });

    const cleared = store.cleanupInbox(0);
    expect(cleared).toEqual({ deleted: 20, remaining: 0 });
    expect(store.inboxCount()).toBe(0);
    // 已清理消息重放仍被 seen 表去重，不重新写入
    expect(store.upsertInbox({ ...item(79), id: 'item_79_replay' }).created).toBe(false);
    expect(store.inboxCount()).toBe(0);
  });

  it('falls back to default 60 / 200 when legacy state JSON omits or nulls retention fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avatar-legacy-config-'));
    tempDirs.push(dir);
    const file = join(dir, 'avatar.db');
    const sqlite = openDatabase(file);
    sqlite.exec(`
      CREATE TABLE avatar_state (
        id TEXT PRIMARY KEY, config TEXT NOT NULL, account TEXT, state TEXT NOT NULL,
        tokens TEXT, credentials TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `);
    sqlite.prepare(`INSERT INTO avatar_state (id, config, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run('avatar_legacy', JSON.stringify({ region: 'feishu', inboxMaxItems: null }), 'connected', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    sqlite.close();

    const store = new LarkAvatarStore(file);
    stores.push(store);
    expect(store.getState()?.config).toMatchObject({
      inboxMaxItems: DEFAULT_INBOX_MAX_ITEMS,
      inboxCleanupWarnThreshold: DEFAULT_INBOX_CLEANUP_WARN_THRESHOLD,
      replyForwardMode: DEFAULT_REPLY_FORWARD_MODE
    });
  });

  it('persists all three replyForwardMode values across store restarts and normalizes invalid stored values to final_only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avatar-reply-forward-mode-'));
    tempDirs.push(dir);
    const file = join(dir, 'avatar.db');

    const store = new LarkAvatarStore(file);
    store.saveState(sampleState({ replyForwardMode: 'final_only' }));
    store.close();

    const reopenedFinalOnly = new LarkAvatarStore(file);
    expect(reopenedFinalOnly.getState()?.config.replyForwardMode).toBe('final_only');
    reopenedFinalOnly.saveState(sampleState({ replyForwardMode: 'none' }));
    reopenedFinalOnly.close();

    const reopenedNone = new LarkAvatarStore(file);
    expect(reopenedNone.getState()?.config.replyForwardMode).toBe('none');
    reopenedNone.saveState(sampleState({ replyForwardMode: 'all' }));
    reopenedNone.close();

    const reopenedAll = new LarkAvatarStore(file);
    expect(reopenedAll.getState()?.config.replyForwardMode).toBe('all');
    reopenedAll.close();

    // 非法历史值与已下线的 private_chat 路由应平滑回退到安全默认值
    const sqlite = openDatabase(file);
    sqlite.prepare('UPDATE avatar_state SET config = ? WHERE id = ?')
      .run(JSON.stringify({
        region: 'feishu',
        replyForwardMode: 'unknown_mode',
        reactionTriggerRoute: 'private_chat',
        reactionTriggerIntent: 'summary',
        privateReplyChatId: 'oc_old_private'
      }), 'avatar_1');
    sqlite.close();

    const reopenedFallback = new LarkAvatarStore(file);
    stores.push(reopenedFallback);
    expect(reopenedFallback.getState()?.config).toMatchObject({
      replyForwardMode: 'final_only',
      reactionTriggerRoute: 'main'
    });
    expect('privateReplyChatId' in (reopenedFallback.getState()?.config ?? {})).toBe(false);
    expect('reactionTriggerIntent' in (reopenedFallback.getState()?.config ?? {})).toBe(false);
  });

  it('persists, updates and prunes interactive card bridge send records across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avatar-card-sends-'));
    tempDirs.push(dir);
    const file = join(dir, 'avatar.db');

    const store = new LarkAvatarStore(file);
    store.saveCardSend({
      idempotencyKey: 'card-key-1',
      cardHash: 'hash-1',
      targetChatId: '900001',
      targetThreadId: '7900777',
      state: 'staged',
      botAppId: 'cli_bot_1',
      botName: '发布助手',
      stagedOpenMessageId: 'om_staged_1',
      stagedWebMessageId: '7900101',
      stagedChatId: 'oc_dm_1',
      lastError: 'forward failed',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z'
    });
    store.close();

    const reopened = new LarkAvatarStore(file);
    stores.push(reopened);
    expect(reopened.cardSend('card-key-1')).toEqual({
      idempotencyKey: 'card-key-1',
      cardHash: 'hash-1',
      targetChatId: '900001',
      targetThreadId: '7900777',
      state: 'staged',
      botAppId: 'cli_bot_1',
      botName: '发布助手',
      stagedOpenMessageId: 'om_staged_1',
      stagedWebMessageId: '7900101',
      stagedChatId: 'oc_dm_1',
      lastError: 'forward failed',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z'
    });

    reopened.saveCardSend({
      idempotencyKey: 'card-key-1',
      cardHash: 'hash-1',
      targetChatId: '900001',
      targetThreadId: '7900777',
      state: 'forwarded',
      forwardedMessageId: '7400001',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:02.000Z'
    });
    expect(reopened.cardSend('card-key-1')).toMatchObject({
      state: 'forwarded',
      stagedWebMessageId: '7900101',
      forwardedMessageId: '7400001'
    });
    expect(reopened.cardSend('card-key-1')?.lastError).toBeUndefined();

    reopened.saveCardSend({
      idempotencyKey: 'card-key-2',
      cardHash: 'hash-2',
      targetChatId: '900002',
      state: 'forwarded',
      forwardedMessageId: '7400002',
      createdAt: '2026-01-01T00:00:03.000Z',
      updatedAt: '2026-01-01T00:00:03.000Z'
    });
    expect(reopened.pruneCardSends(1)).toBe(1);
    expect(reopened.cardSend('card-key-1')).toBeUndefined();
    expect(reopened.cardSend('card-key-2')?.forwardedMessageId).toBe('7400002');
  });

  it('migrates legacy single reactionTriggerEmoji on read and persists multi-select reactionTriggerEmojis (#148)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avatar-multi-emoji-'));
    tempDirs.push(dir);
    const file = join(dir, 'avatar.db');

    const store = new LarkAvatarStore(file);
    store.saveState(sampleState({ reactionTriggerEnabled: true, reactionTriggerEmoji: 'DONE' }));
    store.close();

    // 模拟升级前旧库 JSON 仅有单值 reactionTriggerEmoji、没有 reactionTriggerEmojis
    const rawDb = openDatabase(file);
    const existingRow = rawDb.prepare('SELECT id, config FROM avatar_state LIMIT 1').get() as { id: string; config: string };
    const legacyConfig = JSON.parse(existingRow.config) as Record<string, unknown>;
    delete legacyConfig.reactionTriggerEmojis;
    legacyConfig.reactionTriggerEmoji = 'DONE';
    rawDb.prepare('UPDATE avatar_state SET config = ? WHERE id = ?').run(JSON.stringify(legacyConfig), existingRow.id);
    rawDb.close();

    const migrated = new LarkAvatarStore(file);
    stores.push(migrated);
    expect(migrated.getState()?.config).toMatchObject({
      reactionTriggerEmoji: 'DONE',
      reactionTriggerEmojis: ['DONE']
    });

    migrated.saveState(sampleState({
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'OK',
      reactionTriggerEmojis: ['OK', 'DONE']
    }));
    migrated.close();

    const reopened = new LarkAvatarStore(file);
    stores.push(reopened);
    expect(reopened.getState()?.config).toMatchObject({
      reactionTriggerEmoji: 'OK',
      reactionTriggerEmojis: ['OK', 'DONE']
    });

    reopened.saveState(sampleState({
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: '',
      reactionTriggerEmojis: []
    }));
    expect(reopened.getState()?.config).toMatchObject({
      reactionTriggerEmoji: '',
      reactionTriggerEmojis: []
    });
  });

  it('deduplicates cross-emoji triggers and remains compatible with legacy emoji-scoped ledger rows (#148)', () => {
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);
    const now = new Date().toISOString();

    // 1. 升级前旧账本写入一条含 emoji 的 dispatched 记录
    const legacyKey = legacyReactionTriggerKey({ messageId: 'om_legacy', operatorId: 'ou_me', emoji: 'OK' });
    const newKey = reactionTriggerKey({ messageId: 'om_legacy', operatorId: 'ou_me' });
    expect(legacyKey).not.toBe(newKey);
    expect(store.claimReactionTrigger({
      key: legacyKey,
      messageId: 'om_legacy',
      operatorId: 'ou_me',
      operatorType: 'user',
      emoji: 'OK',
      route: 'main',
      state: 'dispatched',
      actionTime: '1000',
      payload: {},
      createdAt: now,
      updatedAt: now
    })).toBe('claimed');

    // 升级后用户再点 DONE（或飞书重投 OK）：新 key 查重仍命中旧记录并返回 duplicate
    expect(store.findReactionTriggerForDedup(newKey, 'om_legacy', 'ou_me')).toMatchObject({
      key: legacyKey,
      emoji: 'OK',
      state: 'dispatched'
    });
    expect(store.claimReactionTrigger({
      key: newKey,
      messageId: 'om_legacy',
      operatorId: 'ou_me',
      operatorType: 'user',
      emoji: 'DONE',
      route: 'main',
      state: 'pending',
      actionTime: '2000',
      payload: {},
      createdAt: now,
      updatedAt: now
    })).toBe('duplicate');

    // 2. 失败记录在用户换另一个已配置表情重试（新 actionTime）时更新 emoji 并放行
    const retryKey = reactionTriggerKey({ messageId: 'om_retry_cross', operatorId: 'ou_me' });
    expect(store.claimReactionTrigger({
      key: retryKey,
      messageId: 'om_retry_cross',
      operatorId: 'ou_me',
      operatorType: 'user',
      emoji: 'OK',
      route: 'main',
      state: 'failed',
      reason: 'permission_denied',
      actionTime: '1000',
      payload: {},
      createdAt: now,
      updatedAt: now
    })).toBe('claimed');
    expect(store.claimReactionTrigger({
      key: retryKey,
      messageId: 'om_retry_cross',
      operatorId: 'ou_me',
      operatorType: 'user',
      emoji: 'DONE',
      route: 'main',
      state: 'pending',
      actionTime: '2000',
      payload: {},
      createdAt: now,
      updatedAt: now
    })).toBe('claimed');
    expect(store.reactionTrigger(retryKey)).toMatchObject({
      emoji: 'DONE',
      state: 'pending',
      actionTime: '2000'
    });
  });

  it('idempotently migrates legacy v0/v1 avatar_state configs to wakeCommands v2 with materialized values and preserves deletions (#167 / #171)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avatar-wake-migrate-'));
    tempDirs.push(dir);
    const file = join(dir, 'avatar.db');

    // 1. Seed a legacy flat row (pre-#167 v0: no wakeCommands / wakeCommandsVersion)
    const initialStore = new LarkAvatarStore(file);
    initialStore.saveState(sampleState({
      triggerPrefix: '!ai',
      agentId: 'claude',
      model: 'opus',
      reasoningEffort: 'high',
      contextMessages: 16,
      replyMode: 'quote',
      replySignature: '—— 老版分身'
    }));
    // Strip wakeCommands fields directly in SQLite to simulate a real v0.4.40/v0.4.43 legacy DB
    const rawRow = (initialStore as unknown as { sqlite: { prepare: (sql: string) => { get: () => { config: string }; run: (...args: unknown[]) => void } } }).sqlite
      .prepare('SELECT config FROM avatar_state LIMIT 1')
      .get();
    const legacyConfig = JSON.parse(rawRow.config) as Record<string, unknown>;
    delete legacyConfig.wakeCommands;
    delete legacyConfig.wakeCommandsVersion;
    (initialStore as unknown as { sqlite: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).sqlite
      .prepare('UPDATE avatar_state SET config = ?')
      .run(JSON.stringify(legacyConfig));
    initialStore.close();

    // 2. Re-open store: constructor materializes v0 flat config into v2 concrete wakeCommands
    const migratedStore = new LarkAvatarStore(file);
    const migratedState = migratedStore.getState();
    expect(migratedState?.config).toMatchObject({
      triggerPrefix: '!ai',
      agentId: 'claude',
      model: 'opus',
      reasoningEffort: 'high',
      contextMessages: 16,
      replyMode: 'quote',
      replySignature: '—— 老版分身',
      wakeCommandsVersion: 2,
      wakeCommands: [
        {
          id: 'prefix-ai',
          kind: 'prefix',
          token: '!ai',
          enabled: true,
          agentId: 'claude',
          model: 'opus',
          reasoningEffort: 'high',
          contextMessages: 16,
          replyMode: 'quote',
          replySignature: '—— 老版分身'
        },
        {
          id: 'mention-self',
          kind: 'mention',
          token: '@self',
          enabled: true,
          agentId: 'claude',
          model: 'opus',
          reasoningEffort: 'high',
          contextMessages: 16,
          replyMode: 'quote',
          replySignature: '—— 老版分身'
        }
      ]
    });
    // Second migration call is a strict no-op (idempotent)
    expect(migratedStore.migrateWakeCommandsIfNeeded()).toEqual({ migrated: false });

    // 3. Simulate a v0.4.44/v0.4.45 v1 row (empty overrides on /ai + different agent on @self) -> materializes cleanly to v2
    const v1Config = {
      ...migratedState!.config,
      agentId: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      replySignature: '—— v1全局',
      wakeCommandsVersion: 1,
      wakeCommands: [
        { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true },
        { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, agentId: 'claude', contextMessages: 3 }
      ]
    };
    (migratedStore as unknown as { sqlite: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).sqlite
      .prepare('UPDATE avatar_state SET config = ?')
      .run(JSON.stringify(v1Config));
    migratedStore.close();

    const upgradedV2 = new LarkAvatarStore(file);
    const upgradedState = upgradedV2.getState();
    expect(upgradedState?.config.wakeCommandsVersion).toBe(2);
    expect(upgradedState?.config.wakeCommands).toMatchObject([
      {
        id: 'prefix-ai',
        token: '/ai',
        agentId: 'codex',
        model: 'gpt-5.4',
        reasoningEffort: 'high',
        replySignature: '—— v1全局'
      },
      {
        id: 'mention-self',
        token: '@self',
        agentId: 'claude',
        model: '',
        reasoningEffort: '',
        contextMessages: 3,
        replySignature: '—— v1全局'
      }
    ]);
    expect(upgradedV2.migrateWakeCommandsIfNeeded()).toEqual({ migrated: false });

    // 4. Deleting built-in /ai & @self (keeping only custom /ask, or even []) persists across restarts without resurrection
    upgradedV2.saveState({
      ...upgradedState!,
      config: {
        ...upgradedState!.config,
        wakeCommandsVersion: 2,
        wakeCommands: [
          { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, agentId: 'claude', model: 'claude-haiku-4-5', contextMessages: 3 }
        ]
      }
    });
    upgradedV2.close();

    const reopenedCustom = new LarkAvatarStore(file);
    try {
      expect(reopenedCustom.migrateWakeCommandsIfNeeded()).toEqual({ migrated: false });
      expect(reopenedCustom.getState()?.config.wakeCommands).toEqual([
        { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, agentId: 'claude', model: 'claude-haiku-4-5', contextMessages: 3 }
      ]);

      // Even clearing all rules ([]) persists across restart
      const current = reopenedCustom.getState()!;
      reopenedCustom.saveState({
        ...current,
        config: { ...current.config, wakeCommandsVersion: 2, wakeCommands: [] }
      });
    } finally {
      reopenedCustom.close();
    }

    const reopenedEmpty = new LarkAvatarStore(file);
    try {
      expect(reopenedEmpty.migrateWakeCommandsIfNeeded()).toEqual({ migrated: false });
      expect(reopenedEmpty.getState()?.config.wakeCommands).toEqual([]);
      expect(reopenedEmpty.getState()?.config.triggerPrefix).toBe('');
    } finally {
      reopenedEmpty.close();
    }
  });

  it('defaults legacy emojiReactions=true rows without ackReactionEmoji to OnIt and persists custom ackReactionEmoji', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avatar-ack-emoji-'));
    tempDirs.push(dir);
    const file = join(dir, 'avatar.db');

    const store = new LarkAvatarStore(file);
    store.saveState(sampleState({ emojiReactions: true }));
    store.close();

    // 模拟老版本升级前数据库记录：emojiReactions=true 且没有 ackReactionEmoji 字段
    const raw = openDatabase(file);
    const legacyRow = raw.prepare('SELECT config FROM avatar_state WHERE id = ?').get('avatar_1') as { config: string };
    const parsed = JSON.parse(legacyRow.config) as Record<string, unknown>;
    delete parsed.ackReactionEmoji;
    raw.prepare('UPDATE avatar_state SET config = ? WHERE id = ?').run(JSON.stringify(parsed), 'avatar_1');
    raw.close();

    const reopened = new LarkAvatarStore(file);
    try {
      expect(reopened.getState()?.config).toMatchObject({
        emojiReactions: true,
        ackReactionEmoji: 'OnIt'
      });

      const current = reopened.getState()!;
      reopened.saveState({
        ...current,
        config: { ...current.config, ackReactionEmoji: 'Typing' }
      });
    } finally {
      reopened.close();
    }

    const reopenedCustom = new LarkAvatarStore(file);
    try {
      expect(reopenedCustom.getState()?.config).toMatchObject({
        emojiReactions: true,
        ackReactionEmoji: 'Typing'
      });
    } finally {
      reopenedCustom.close();
    }
  });

  it('defaults missing emojiReactions to true (OnIt) while strictly preserving explicit emojiReactions=false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avatar-ack-default-on-'));
    tempDirs.push(dir);
    const file = join(dir, 'avatar.db');

    const store = new LarkAvatarStore(file);
    store.saveState(sampleState({ emojiReactions: false }));
    store.close();

    // 1. 显式保存为 false 的已有记录必须保持关闭（尊重用户主动关闭）
    const reopenedOff = new LarkAvatarStore(file);
    try {
      expect(reopenedOff.getState()?.config).toMatchObject({
        emojiReactions: false,
        ackReactionEmoji: 'OnIt'
      });
    } finally {
      reopenedOff.close();
    }

    // 2. 缺省/未显式写入 emojiReactions 字段的记录默认开启并固定 OnIt
    const raw = openDatabase(file);
    const row = raw.prepare('SELECT config FROM avatar_state WHERE id = ?').get('avatar_1') as { config: string };
    const parsed = JSON.parse(row.config) as Record<string, unknown>;
    delete parsed.emojiReactions;
    delete parsed.ackReactionEmoji;
    raw.prepare('UPDATE avatar_state SET config = ? WHERE id = ?').run(JSON.stringify(parsed), 'avatar_1');
    raw.close();

    const reopenedMissing = new LarkAvatarStore(file);
    try {
      expect(reopenedMissing.getState()?.config).toMatchObject({
        emojiReactions: true,
        ackReactionEmoji: 'OnIt'
      });
    } finally {
      reopenedMissing.close();
    }
  });
});
