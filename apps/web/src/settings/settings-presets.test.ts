import { describe, expect, it, vi } from 'vitest';
import type {
  LarkAvatarConfigRecord,
  LarkBotConfig,
  NotificationServerConfig,
  SideChatConfig
} from '../api';
import { DEFAULT_LARK_TURN_SYNC } from '../lark-config-form';
import {
  DEFAULT_SERVER_NOTIFICATION_CONFIG,
  MASKED_SECRET_SENTINEL,
  defaultLocalNotificationPrefs,
  type NotificationLocalPrefs
} from '../notifications-local';
import {
  SETTINGS_PRESET_UNDO_STORAGE_KEY,
  applySettingsPreset,
  clearSettingsPresetUndo,
  getSettingsPresets,
  previewSettingsPreset,
  readSettingsPresetUndo,
  undoSettingsPreset,
  type SettingsPresetApiDeps,
  type SettingsPresetContext
} from './settings-presets';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    }
  };
}

function makeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return {
    configured: true,
    appId: 'cli_group_bot',
    name: '群聊机器人',
    tabLabel: '群聊机器人',
    setupComplete: true,
    defaultAgentId: 'claude',
    preInjectPrompt: '',
    listening: true,
    activeListening: true,
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    groupSessionScope: 'user',
    pushIntervalMs: 1500,
    hideTraceOnComplete: false,
    quietReply: false,
    showQueuedCard: true,
    mentionOnProgressCard: true,
    turnSync: DEFAULT_LARK_TURN_SYNC,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: false,
    highRiskAllowedUsers: [],
    highRiskAllowedEmails: [],
    highRiskPattern: '',
    gateEnabled: false,
    softGateEnabled: false,
    hardGateEnabled: false,
    hookTrustConfirmed: false,
    ...overrides
  };
}

function makeAvatar(overrides: Partial<LarkAvatarConfigRecord['config']> = {}): LarkAvatarConfigRecord {
  return {
    id: 'avatar_1',
    state: 'connected',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    config: {
      region: 'feishu',
      triggerPrefix: '',
      contextMessages: 8,
      contextScope: 'chat',
      replyInTopic: false,
      replyMode: 'direct',
      replyForwardMode: 'all',
      emojiReactions: true,
      messageRoute: 'avatar',
      reactionTriggerEnabled: false,
      reactionTriggerEmoji: 'THUMBSUP',
      reactionTriggerRoute: 'independent',
      reactionTriggerIgnoreBots: true,
      reactionReplyEnabled: false,
      reactionReplyMode: 'thread',
      replySignature: '',
      agentTimeoutSeconds: 180,
      listening: true,
      listenChats: [],
      allowedSenders: [],
      agentId: 'claude',
      model: '',
      reasoningEffort: '',
      workspace: '',
      ...overrides
    }
  };
}

function makeMockDeps(): SettingsPresetApiDeps & {
  saveLarkAvatarConfig: ReturnType<typeof vi.fn>;
  saveLarkConfig: ReturnType<typeof vi.fn>;
  saveNotificationsConfig: ReturnType<typeof vi.fn>;
  saveTaskRecoveryConfig: ReturnType<typeof vi.fn>;
  saveSideChatConfig: ReturnType<typeof vi.fn>;
  updateLocalNotifications: ReturnType<typeof vi.fn>;
} {
  return {
    saveLarkAvatarConfig: vi.fn(async () => makeAvatar()),
    saveLarkConfig: vi.fn(async () => ({ configured: true, bots: [], listeningDisabled: false })),
    saveNotificationsConfig: vi.fn(async (cfg: NotificationServerConfig) => ({
      configured: true,
      config: cfg,
      lastDelivery: {}
    })),
    saveTaskRecoveryConfig: vi.fn(async () => ({ config: { mode: 'auto', windowMinutes: 15, maxAutoAttempts: 1, staggerSeconds: 3 } })),
    saveSideChatConfig: vi.fn(async (cfg: SideChatConfig) => ({ configured: true, config: cfg })),
    updateLocalNotifications: vi.fn((patch: Partial<NotificationLocalPrefs>) => ({
      ...defaultLocalNotificationPrefs(false),
      ...patch
    }))
  };
}

describe('settings-presets preview, apply & lossless rollback', () => {
  it('exposes all 4 presets cleanly in zh-CN and CJK-free en-US', () => {
    const zh = getSettingsPresets('zh-CN');
    const en = getSettingsPresets('en-US');
    expect(zh.map(p => p.id)).toEqual(['unified-main', 'quiet-group', 'personal-avatar', 'focus-zero']);
    expect(en.map(p => p.id)).toEqual(['unified-main', 'quiet-group', 'personal-avatar', 'focus-zero']);
    const CJK_RE = /[\u4e00-\u9fff]/;
    for (const preset of en) {
      expect(CJK_RE.test(preset.name)).toBe(false);
      expect(CJK_RE.test(preset.audience)).toBe(false);
      expect(CJK_RE.test(preset.summary)).toBe(false);
      for (const hl of preset.highlights) {
        expect(CJK_RE.test(hl)).toBe(false);
      }
    }
  });

  it('applies focus-zero with zero prerequisites, preserves webhook secret sentinel, saves undo snapshot, and restores cleanly on undo', async () => {
    const storage = createMemoryStorage();
    const deps = makeMockDeps();
    const notifWithSecret: NotificationServerConfig = {
      ...DEFAULT_SERVER_NOTIFICATION_CONFIG,
      webhooks: [
        {
          id: 'wh_1',
          name: 'Slack',
          enabled: true,
          preset: 'slack',
          url: 'https://hooks.slack.com/test',
          headers: [],
          hasSecret: true,
          timeoutSec: 10
        }
      ]
    };
    const ctx: SettingsPresetContext = {
      notifications: { config: notifWithSecret },
      localNotifications: { ...defaultLocalNotificationPrefs(false), soundEnabled: true, popupWhen: 'inactive_session' },
      sideChat: {
        config: {
          targetMode: 'follow_current',
          openMode: 'switch_session',
          btwEnabled: true,
          triggerPrefix: '/btw',
          btwSessionReuse: 'new_session'
        }
      }
    };

    const preview = previewSettingsPreset('focus-zero', ctx, 'zh-CN');
    expect(preview.canApply).toBe(true);
    expect(preview.changedCount).toBeGreaterThan(0);

    const applied = await applySettingsPreset('focus-zero', ctx, {
      deps,
      storage,
      now: () => '2026-12-16T10:00:00Z'
    });

    expect(applied.appliedScopes).toEqual(['notifications', 'local-notifications', 'side-chat']);
    // Webhook secret sentinel preserved so backend never wipes stored secret
    const savedNotif = deps.saveNotificationsConfig.mock.calls[0]![0] as NotificationServerConfig;
    expect(savedNotif.events).toEqual({ completed: false, failed: true, waitingApproval: true });
    expect(savedNotif.antiSpam.minDurationSec).toBe(30);
    expect(savedNotif.antiSpam.coalesceWindowMs).toBe(8000);
    expect(savedNotif.antiSpam.remoteOnlyWhenAway).toBe(true);
    expect(savedNotif.webhooks[0]?.secret).toBe(MASKED_SECRET_SENTINEL);

    expect(deps.updateLocalNotifications).toHaveBeenCalledWith(
      { soundEnabled: false, popupWhen: 'background_only' },
      storage
    );
    expect(deps.saveSideChatConfig).toHaveBeenCalledWith(
      expect.objectContaining({ openMode: 'side_pane', btwSessionReuse: 'reuse_latest' })
    );

    // Persisted in localStorage
    const storedUndo = readSettingsPresetUndo(storage);
    expect(storedUndo?.presetId).toBe('focus-zero');
    expect(storage.getItem(SETTINGS_PRESET_UNDO_STORAGE_KEY)).toBeTruthy();

    // Undo restores exact prior config & clears storage
    const restored = await undoSettingsPreset(storedUndo!, { deps, storage });
    expect(restored).toEqual(['notifications', 'local-notifications', 'side-chat']);
    expect(deps.saveNotificationsConfig.mock.calls[1]![0].events.completed).toBe(true);
    expect(deps.saveNotificationsConfig.mock.calls[1]![0].webhooks[0]?.secret).toBe(MASKED_SECRET_SENTINEL);
    expect(deps.updateLocalNotifications.mock.calls[1]![0]).toMatchObject({
      soundEnabled: true,
      popupWhen: 'inactive_session'
    });
    expect(deps.saveSideChatConfig.mock.calls[1]![0]).toMatchObject({
      openMode: 'switch_session',
      btwSessionReuse: 'new_session'
    });
    expect(readSettingsPresetUndo(storage)).toBeNull();
    clearSettingsPresetUndo(storage);
  });

  it('guards unified-main when mainSessionId is missing instead of writing broken avatar routes', async () => {
    const storage = createMemoryStorage();
    const deps = makeMockDeps();
    const ctx: SettingsPresetContext = {
      mainSessionId: null,
      larkAvatarConfig: makeAvatar(),
      notifications: { config: DEFAULT_SERVER_NOTIFICATION_CONFIG },
      taskRecovery: { mode: 'off', windowMinutes: 30, maxAutoAttempts: 2, staggerSeconds: 5 }
    };

    const preview = previewSettingsPreset('unified-main', ctx, 'zh-CN');
    expect(preview.canApply).toBe(true);
    expect(preview.notices.some(n => n.actionKind === 'adopt-main')).toBe(true);

    const applied = await applySettingsPreset('unified-main', ctx, { deps, storage });
    expect(deps.saveLarkAvatarConfig).not.toHaveBeenCalled();
    expect(deps.saveNotificationsConfig).toHaveBeenCalledTimes(1);
    expect(deps.saveTaskRecoveryConfig).toHaveBeenCalledWith({
      mode: 'auto',
      windowMinutes: 15,
      maxAutoAttempts: 1,
      staggerSeconds: 3
    });
    expect(applied.appliedScopes).toEqual(['notifications', 'task-recovery']);
  });

  it('applies quiet-group to setupComplete bots using stage lark + agent and rolls back both stages cleanly', async () => {
    const storage = createMemoryStorage();
    const deps = makeMockDeps();
    const ctx: SettingsPresetContext = {
      larkConfig: {
        listeningDisabled: false,
        bots: [makeBot(), makeBot({ appId: 'cli_incomplete', setupComplete: false })]
      },
      notifications: { config: DEFAULT_SERVER_NOTIFICATION_CONFIG }
    };

    const applied = await applySettingsPreset('quiet-group', ctx, { deps, storage });
    expect(applied.appliedScopes).toEqual(['lark', 'notifications']);
    expect(deps.saveLarkConfig).toHaveBeenCalledTimes(2);
    expect(deps.saveLarkConfig).toHaveBeenNthCalledWith(1, {
      stage: 'lark',
      originalAppId: 'cli_group_bot',
      appId: 'cli_group_bot',
      quietReply: true,
      showQueuedCard: false,
      mentionOnProgressCard: false
    });
    expect(deps.saveLarkConfig).toHaveBeenNthCalledWith(2, {
      stage: 'agent',
      originalAppId: 'cli_group_bot',
      defaultAgentId: 'claude',
      groupSessionScope: 'chat'
    });

    await undoSettingsPreset(applied.undoRecord, { deps, storage });
    expect(deps.saveLarkConfig).toHaveBeenCalledTimes(4);
    expect(deps.saveLarkConfig).toHaveBeenNthCalledWith(3, {
      stage: 'lark',
      originalAppId: 'cli_group_bot',
      appId: 'cli_group_bot',
      quietReply: false,
      showQueuedCard: true,
      mentionOnProgressCard: true
    });
    expect(deps.saveLarkConfig).toHaveBeenNthCalledWith(4, {
      stage: 'agent',
      originalAppId: 'cli_group_bot',
      defaultAgentId: 'claude',
      groupSessionScope: 'user'
    });
  });

  it('blocks personal-avatar when Avatar is not signed in and warns if no active Lark bot exists', async () => {
    const blocked = previewSettingsPreset('personal-avatar', { larkAvatarConfig: null }, 'zh-CN');
    expect(blocked.canApply).toBe(false);
    expect(blocked.blockedAction?.target?.category).toBe('lark-avatar');

    // 即使在飞书机器人域保存过表情触发导致 larkAvatarConfig 非空，未登录分身（configured: false）时仍应拦截
    const blockedWithoutQr = previewSettingsPreset(
      'personal-avatar',
      { larkAvatarConfig: makeAvatar(), larkAvatarStatus: { configured: false, connected: false } },
      'zh-CN'
    );
    expect(blockedWithoutQr.canApply).toBe(false);

    // 当 larkAvatarStatus 明确上报 connected: false（如重启后尚未建立实时长连接）时，不得凭持久化 config.state='connected' 误判在线
    const disconnectedLive = previewSettingsPreset(
      'personal-avatar',
      {
        larkConfig: { bots: [], listeningDisabled: false },
        larkAvatarConfig: makeAvatar(),
        larkAvatarStatus: { configured: true, connected: false }
      },
      'zh-CN'
    );
    expect(disconnectedLive.canApply).toBe(true);

    const storage = createMemoryStorage();
    const deps = makeMockDeps();
    const readyCtx: SettingsPresetContext = {
      larkConfig: { bots: [], listeningDisabled: false },
      larkAvatarConfig: makeAvatar(),
      larkAvatarStatus: { configured: true, connected: true }
    };
    const preview = previewSettingsPreset('personal-avatar', readyCtx, 'zh-CN');
    expect(preview.canApply).toBe(true);
    expect(preview.notices.some(n => n.target?.category === 'lark')).toBe(true);
    expect(preview.diffs.some(d => d.scope === '飞书机器人 · 表情触发' && d.fieldLabel === '表情触发任务')).toBe(true);
    expect(preview.diffs.some(d => d.scope === 'AI 飞书分身' && d.fieldLabel === '回复转发模式')).toBe(true);

    const applied = await applySettingsPreset('personal-avatar', readyCtx, { deps, storage });
    expect(deps.saveLarkAvatarConfig).toHaveBeenCalledWith({
      replyForwardMode: 'final_only',
      messageRoute: 'avatar',
      contextScope: 'anchor',
      emojiReactions: false,
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'OK',
      reactionReplyEnabled: true,
      reactionReplyMode: 'reply'
    });
    await undoSettingsPreset(applied.undoRecord, { deps, storage });
    expect(deps.saveLarkAvatarConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        replyForwardMode: 'all',
        emojiReactions: true,
        reactionTriggerEnabled: false,
        reactionReplyEnabled: false
      })
    );

    // 多选触发表情在预览与撤销时保持无损
    const multiCtx: SettingsPresetContext = {
      larkConfig: { bots: [], listeningDisabled: false },
      larkAvatarConfig: makeAvatar({ reactionTriggerEmoji: 'OK', reactionTriggerEmojis: ['OK', 'DONE'] }),
      larkAvatarStatus: { configured: true, connected: true }
    };
    const multiPreview = previewSettingsPreset('personal-avatar', multiCtx, 'zh-CN');
    expect(multiPreview.diffs.find(d => d.fieldLabel === '触发目标表情')?.fromValue).toBe('OK, DONE');
    const multiApplied = await applySettingsPreset('personal-avatar', multiCtx, { deps, storage });
    await undoSettingsPreset(multiApplied.undoRecord, { deps, storage });
    expect(deps.saveLarkAvatarConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reactionTriggerEmoji: 'OK',
        reactionTriggerEmojis: ['OK', 'DONE']
      })
    );
  });
});
