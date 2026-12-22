import { describe, expect, it } from 'vitest';
import { larkReactionEmojiOptions } from '@agent-dock/agent-dock-shared';
import {
  buildReactionPrompt,
  configuredReactionEmojis,
  evaluateReactionMessageTarget,
  evaluateReactionTrigger,
  isBotAuthoredMessage,
  isBotBoundForReaction,
  isMessageFromBot,
  isReactionTriggerId,
  legacyReactionTriggerKey,
  matchReactionTriggerEmoji,
  normalizeReactionEmoji,
  reactionSessionSourceId,
  reactionSummary,
  reactionTriggerKey,
  routeFromUnknown
} from './reaction-trigger.js';

const settings = {
  enabled: true,
  emoji: 'THUMBSUP',
  route: 'ask' as const,
  ignoreBots: true
};

const event = {
  messageId: 'om_1',
  emojiType: 'THUMBSUP',
  operatorId: 'ou_me',
  operatorType: 'user' as const
};

describe('normalizeReactionEmoji', () => {
  it('accepts Feishu emoji codes in several spellings', () => {
    expect(normalizeReactionEmoji('thumbsup')).toBe('THUMBSUP');
    expect(normalizeReactionEmoji(':DONE:')).toBe('DONE');
    expect(normalizeReactionEmoji(' 👍 ')).toBe('THUMBSUP');
    expect(normalizeReactionEmoji('❤️')).toBe('HEART');
    // 官方代码区分大小写：Fire / Trophy / Music 不能变成 FIRE / TROPHY / MUSIC。
    expect(normalizeReactionEmoji('fire')).toBe('Fire');
    expect(normalizeReactionEmoji('FIRE')).toBe('Fire');
    expect(normalizeReactionEmoji('Trophy')).toBe('Trophy');
    expect(normalizeReactionEmoji('2022')).toBe('2022');
    expect(normalizeReactionEmoji('2026')).toBe('2026');
    // 历史自定义值只要仍是代码形态就原样保留。
    expect(normalizeReactionEmoji('Legacy_Code')).toBe('Legacy_Code');
  });

  it('keeps every curated option canonical', () => {
    for (const option of larkReactionEmojiOptions) {
      expect(normalizeReactionEmoji(option.code), option.code).toBe(option.code);
    }
  });

  it('treats empty as disabled and rejects text or multiple emoji', () => {
    expect(normalizeReactionEmoji('')).toBe('');
    expect(normalizeReactionEmoji(undefined)).toBe('');
    expect(normalizeReactionEmoji('你好')).toBeUndefined();
    expect(normalizeReactionEmoji('👍👍')).toBeUndefined();
    expect(normalizeReactionEmoji('THUMB SUP')).toBeUndefined();
  });
});

describe('evaluateReactionTrigger', () => {
  it('ignores when disabled, emoji unset or emoji does not match', () => {
    expect(evaluateReactionTrigger({ settings: { ...settings, enabled: false }, event }).action).toBe('ignore');
    expect(evaluateReactionTrigger({ settings: { ...settings, enabled: false }, event })).toMatchObject({ reason: 'disabled' });
    expect(evaluateReactionTrigger({ settings: { ...settings, emoji: '' }, event })).toMatchObject({ reason: 'emoji_not_configured' });
    expect(evaluateReactionTrigger({ settings, event: { ...event, emojiType: 'SMILE' } })).toMatchObject({ reason: 'emoji_mismatch' });
  });

  it('excludes reactions the avatar added itself', () => {
    expect(evaluateReactionTrigger({ settings, event, selfReaction: true })).toMatchObject({ reason: 'self_reaction' });
  });

  it('checks bot events before the self-reaction token so bot echoes cannot consume it', () => {
    expect(evaluateReactionTrigger({
      settings,
      event: { ...event, operatorType: 'bot' },
      selfReaction: true
    })).toMatchObject({ reason: 'bot_reaction' });
  });

  it('excludes bot/app reactions by default and can be turned off', () => {
    expect(evaluateReactionTrigger({ settings, event: { ...event, operatorType: 'bot' } })).toMatchObject({ reason: 'bot_reaction' });
    expect(evaluateReactionTrigger({ settings, event: { ...event, operatorType: 'app' } })).toMatchObject({ reason: 'bot_reaction' });
    expect(evaluateReactionTrigger({
      settings: { ...settings, ignoreBots: false },
      event: { ...event, operatorType: 'bot' }
    })).toMatchObject({ action: 'trigger' });
  });

  it('returns the configured route and a stable cross-emoji dedupe key (#148)', () => {
    const decision = evaluateReactionTrigger({ settings: { ...settings, route: 'main' }, event });
    expect(decision).toMatchObject({ action: 'trigger', route: 'main', emoji: 'THUMBSUP' });
    if (decision.action !== 'trigger') throw new Error('expected trigger');
    expect(decision.key).toBe(reactionTriggerKey({ messageId: 'om_1', operatorId: 'ou_me' }));
    // 卡片 uuid / trigger_id 直接用这个 key：必须短、无 NUL、可安全放进 50 字符的飞书限制。
    expect(decision.key).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(decision.key).not.toContain('\u0000');
    expect(decision.key.length).toBeLessThanOrEqual(32);
    expect(isReactionTriggerId(decision.key)).toBe(true);
    // 同一消息+同一操作人跨表情复用同一个去重 key；不同操作人或不同消息必须不同。
    expect(reactionTriggerKey({ messageId: 'om_1', operatorId: 'ou_me', emoji: 'THUMBSUP' })).toBe(decision.key);
    expect(reactionTriggerKey({ messageId: 'om_1', operatorId: 'ou_me', emoji: 'OK' })).toBe(decision.key);
    expect(reactionTriggerKey({ messageId: 'om_1', operatorId: 'ou_other', emoji: 'THUMBSUP' })).not.toBe(decision.key);
    expect(reactionTriggerKey({ messageId: 'om_2', operatorId: 'ou_me', emoji: 'THUMBSUP' })).not.toBe(decision.key);
    // 旧版带 emoji 键与新版键可区分（用于升级兼容逻辑）。
    expect(legacyReactionTriggerKey({ messageId: 'om_1', operatorId: 'ou_me', emoji: 'THUMBSUP' })).not.toBe(decision.key);
  });

  it('matches any configured emoji in multi-select mode and respects explicit empty lists (#148)', () => {
    const multiSettings = {
      enabled: true,
      emoji: 'DONE',
      emojis: ['DONE', 'OK', 'Legacy_Code'],
      route: 'main' as const,
      ignoreBots: true
    };
    expect(configuredReactionEmojis(multiSettings)).toEqual(['DONE', 'OK', 'Legacy_Code']);
    expect(configuredReactionEmojis({ emoji: 'THUMBSUP' })).toEqual(['THUMBSUP']);
    expect(configuredReactionEmojis({ emoji: 'THUMBSUP', emojis: [] })).toEqual([]);
    expect(matchReactionTriggerEmoji('👌', multiSettings)).toBe('OK');

    const okHit = evaluateReactionTrigger({ settings: multiSettings, event: { ...event, emojiType: 'OK' } });
    const colonOkHit = evaluateReactionTrigger({ settings: multiSettings, event: { ...event, emojiType: ':ok:' } });
    const unicodeOkHit = evaluateReactionTrigger({ settings: multiSettings, event: { ...event, emojiType: '👌' } });
    const doneHit = evaluateReactionTrigger({ settings: multiSettings, event: { ...event, emojiType: 'done' } });
    const customHit = evaluateReactionTrigger({ settings: multiSettings, event: { ...event, emojiType: 'legacy_code' } });

    expect(okHit).toMatchObject({ action: 'trigger', emoji: 'OK', route: 'main' });
    expect(colonOkHit).toMatchObject({ action: 'trigger', emoji: 'OK', route: 'main' });
    expect(unicodeOkHit).toMatchObject({ action: 'trigger', emoji: 'OK', route: 'main' });
    expect(doneHit).toMatchObject({ action: 'trigger', emoji: 'DONE', route: 'main' });
    expect(customHit).toMatchObject({ action: 'trigger', emoji: 'Legacy_Code', route: 'main' });
    // 同一人同一消息不同命中表情产出同一去重键。
    if (okHit.action !== 'trigger' || doneHit.action !== 'trigger') throw new Error('expected triggers');
    expect(okHit.key).toBe(doneHit.key);

    expect(evaluateReactionTrigger({ settings: multiSettings, event: { ...event, emojiType: 'SMILE' } }))
      .toMatchObject({ action: 'ignore', reason: 'emoji_mismatch' });
    expect(evaluateReactionTrigger({ settings: { ...multiSettings, emojis: [] }, event: { ...event, emojiType: 'DONE' } }))
      .toMatchObject({ action: 'ignore', reason: 'emoji_not_configured' });
  });
});

describe('buildReactionPrompt', () => {
  const message = {
    messageId: 'om_1',
    chatId: 'oc_1',
    chatName: '测试群',
    chatType: 'group',
    senderId: 'ou_a',
    senderName: '张三',
    content: '把发布说明整理一下',
    messageType: 'text',
    createTime: '1700000000000'
  };

  it('marks the reacted message and keeps chat identity', () => {
    const prompt = buildReactionPrompt({
      emoji: 'THUMBSUP',
      route: 'main',
      target: message,
      context: [message],
      userId: 'ou_me',
      accountName: '我'
    });
    expect(prompt).toContain('添加了「THUMBSUP」表情');
    expect(prompt).toContain('← 表情触发目标');
    expect(prompt).toContain('名称：测试群');
    expect(prompt).toContain('Chat ID：oc_1');
    expect(prompt).toContain('不要向飞书发送消息');
  });

  it('falls back to the target when context is empty and summarises safely', () => {
    const prompt = buildReactionPrompt({ emoji: 'DONE', route: 'independent', target: message, context: [] });
    expect(prompt).toContain('最近 1 条消息');
    expect(reactionSummary(message)).toBe('张三：把发布说明整理一下');
  });
});

describe('routeFromUnknown', () => {
  it('accepts only supported reaction routes and rejects removed private_chat', () => {
    expect(routeFromUnknown('ask')).toBe('ask');
    expect(routeFromUnknown('main')).toBe('main');
    expect(routeFromUnknown('independent')).toBe('independent');
    expect(routeFromUnknown('private_chat')).toBeUndefined();
    expect(routeFromUnknown('nope')).toBeUndefined();
  });
});

describe('multi-bot binding, implicit direction and target scope (#102/#103)', () => {
  it('allows any bot when bound list is empty, and restricts to bound bots when non-empty', () => {
    expect(isBotBoundForReaction('cli_a', [])).toBe(true);
    expect(isBotBoundForReaction('cli_a', undefined)).toBe(true);
    expect(isBotBoundForReaction('cli_a', ['cli_a'])).toBe(true);
    expect(isBotBoundForReaction('cli_b', ['cli_a'])).toBe(false);
    expect(isBotBoundForReaction(undefined, ['cli_a'])).toBe(false);
  });

  it('matches bot-authored messages by appId, botOpenId, senderType or knownBotIds', () => {
    const botMsgByAppId = { senderId: 'cli_bot_a', senderType: 'app', senderIdType: 'app_id' };
    const botMsgByOpenId = { senderId: 'ou_bot_a', senderType: 'app', senderIdType: 'open_id' };
    const humanMsg = { senderId: 'ou_alice', senderType: 'user', senderIdType: 'open_id' };

    expect(isMessageFromBot(botMsgByAppId, { appId: 'cli_bot_a' })).toBe(true);
    expect(isMessageFromBot(botMsgByOpenId, { appId: 'cli_bot_a', botOpenId: 'ou_bot_a' })).toBe(true);
    expect(isMessageFromBot(humanMsg, { appId: 'cli_bot_a', botOpenId: 'ou_bot_a' })).toBe(false);
    expect(isBotAuthoredMessage(botMsgByAppId)).toBe(true);
    expect(isBotAuthoredMessage(humanMsg)).toBe(false);
    expect(isBotAuthoredMessage({ senderId: 'ou_bot_b' }, new Set(['ou_bot_b']))).toBe(true);
  });

  it('enforces implicit bot direction and own_bot_messages target scope', () => {
    const botBMsg = { senderId: 'cli_bot_b', senderType: 'app', senderIdType: 'app_id' };
    const humanMsg = { senderId: 'ou_alice', senderType: 'user', senderIdType: 'open_id' };

    // 隐式定向开启（默认）：Bot B 发出的消息，只有 Bot B 命中，Bot A 按 target_not_self 忽略
    expect(evaluateReactionMessageTarget({
      message: botBMsg,
      targetScope: 'all_messages',
      directed: true,
      appId: 'cli_bot_a'
    })).toEqual({ allow: false, reason: 'target_not_self' });
    expect(evaluateReactionMessageTarget({
      message: botBMsg,
      targetScope: 'all_messages',
      directed: true,
      appId: 'cli_bot_b'
    })).toEqual({ allow: true, ownedBySelf: true, botAuthored: true });

    // 关闭隐式定向时，all_messages 允许其他机器人响应
    expect(evaluateReactionMessageTarget({
      message: botBMsg,
      targetScope: 'all_messages',
      directed: false,
      appId: 'cli_bot_a'
    })).toEqual({ allow: true, ownedBySelf: false, botAuthored: true });

    // own_bot_messages：忽略人类消息（target_not_own_bot）和其他机器人消息（target_not_self）
    expect(evaluateReactionMessageTarget({
      message: humanMsg,
      targetScope: 'own_bot_messages',
      directed: true,
      appId: 'cli_bot_a'
    })).toEqual({ allow: false, reason: 'target_not_own_bot' });
    expect(evaluateReactionMessageTarget({
      message: botBMsg,
      targetScope: 'own_bot_messages',
      directed: true,
      appId: 'cli_bot_a'
    })).toEqual({ allow: false, reason: 'target_not_self' });
    expect(evaluateReactionMessageTarget({
      message: botBMsg,
      targetScope: 'own_bot_messages',
      directed: true,
      appId: 'cli_bot_b'
    })).toEqual({ allow: true, ownedBySelf: true, botAuthored: true });
  });
});

describe('reactionSessionSourceId (#104)', () => {
  it('supports chat, thread (respecting #113 real thread detection), and message scopes', () => {
    const mainStreamMsg = { chatId: 'oc_group_1', messageId: 'om_1', chatType: 'group' };
    const defaultWebThreadMsg = { chatId: 'oc_group_1', messageId: 'om_2', threadId: 'om_2', position: 5, chatType: 'group' };
    const realThreadMsg = { chatId: 'oc_group_1', messageId: 'om_3', threadId: 'omt_topic_1', chatType: 'group' };

    expect(reactionSessionSourceId(mainStreamMsg, 'chat')).toBe('lark-reaction:oc_group_1');
    expect(reactionSessionSourceId(realThreadMsg, 'chat')).toBe('lark-reaction:oc_group_1');

    expect(reactionSessionSourceId(mainStreamMsg, 'thread')).toBe('lark-reaction:oc_group_1');
    expect(reactionSessionSourceId(defaultWebThreadMsg, 'thread')).toBe('lark-reaction:oc_group_1');
    expect(reactionSessionSourceId(realThreadMsg, 'thread')).toBe('lark-reaction:oc_group_1:omt_topic_1');

    expect(reactionSessionSourceId(mainStreamMsg, 'message')).toBe('lark-reaction:oc_group_1:om_1');
    expect(reactionSessionSourceId(realThreadMsg, 'message')).toBe('lark-reaction:oc_group_1:omt_topic_1');
  });
});
