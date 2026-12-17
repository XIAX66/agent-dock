import { describe, expect, it, vi } from 'vitest';
import { avatarReactionPort, escapeCardMarkdown, authorizeCardOperator } from './routes.js';
import { LarkServiceError } from './service.js';

describe('reaction ask-card markdown', () => {
  it('keeps user text from changing card structure or injecting links', () => {
    const escaped = escapeCardMarkdown('看这个 [点我](https://evil.example)\n# 标题 `code` <at id="x">');
    expect(escaped).not.toContain('\n');
    expect(escaped).toContain('\\[点我\\]');
    expect(escaped).toContain('\\#');
    expect(escaped).toContain('\\`code\\`');
    expect(escaped).toContain('\\<at id="x"\\>');
  });

  it('leaves ordinary text readable', () => {
    expect(escapeCardMarkdown('  把发布说明整理一下，谢谢  ')).toBe('把发布说明整理一下，谢谢');
  });
});

describe('card action authorization wiring', () => {
  const service = {
    getUserEmails: async () => { throw new LarkServiceError('LARK_OPENAPI_ERROR', 'not in contacts', 502, { upstreamCode: 230001 }); },
    resolveChatUsersByNames: async () => []
  };
  const config = {
    appId: 'cli_test', appSecret: 'secret', allowedUsers: [{ openId: 'ou_member', name: '成员' }], peerBotsAllowed: true
  } as unknown as Parameters<typeof authorizeCardOperator>[0]['config'];

  it('declares card clickers as human users so 230001 cannot be treated as a peer bot', async () => {
    // 受限名单 + 通讯录不可见（230001）：卡片入口必须拒绝，而不是走 peerBotsAllowed。
    await expect(authorizeCardOperator({ config, operatorOpenId: 'ou_stranger', service })).resolves.toBe(false);
    // 白名单成员照常放行。
    await expect(authorizeCardOperator({ config, operatorOpenId: 'ou_member', service })).resolves.toBe(true);
  });

  it('still refuses a card clicker without an open id when a list is configured', async () => {
    await expect(authorizeCardOperator({ config, service })).resolves.toBe(false);
  });
});

describe('avatarReactionPort replyText bot config guard', () => {
  it('skips replying when the bot config has been deleted before task completion', async () => {
    const replyText = vi.fn(async () => ({ messageId: 'om_reply_1' }));
    const warn = vi.fn();
    let botActive = true;
    const reactionPort = avatarReactionPort(
      { replyText } as unknown as Parameters<typeof avatarReactionPort>[0],
      {} as Parameters<typeof avatarReactionPort>[1],
      { warn },
      async () => botActive
    );

    await expect(reactionPort.replyText!({ messageId: 'om_1', text: '首次回复' })).resolves.toEqual({ messageId: 'om_reply_1' });
    expect(replyText).toHaveBeenCalledTimes(1);

    botActive = false;
    await expect(reactionPort.replyText!({ messageId: 'om_2', text: '删配置后的回复' })).resolves.toBeUndefined();
    expect(replyText).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_2' }), expect.stringContaining('配置已移除'));
  });

  it('builds a multi-bot selection card with per-bot app_id buttons and cancel action (#102)', async () => {
    const sendChoiceCard = vi.fn(async () => ({ messageId: 'om_bot_choice' }));
    const reactionPort = avatarReactionPort(
      { sendChoiceCard } as unknown as Parameters<typeof avatarReactionPort>[0],
      {} as Parameters<typeof avatarReactionPort>[1],
      { warn: vi.fn() }
    );
    await reactionPort.sendAskCard!({
      chatId: 'oc_group_1',
      replyTo: 'om_human',
      triggerId: 'trigger_1234567890123456',
      emoji: 'THUMBSUP',
      summary: '张三：帮我查一下日志',
      candidates: [
        { appId: 'cli_bot_a', name: '研发助手 A' },
        { appId: 'cli_bot_b', name: '运维助手 B' }
      ],
      defaultRoute: 'main'
    });
    expect(sendChoiceCard).toHaveBeenCalledWith(expect.objectContaining({
      title: 'AI 替身 · 选择处理机器人',
      buttons: [
        expect.objectContaining({ label: '研发助手 A', value: { trigger_id: 'trigger_1234567890123456', route: 'main', app_id: 'cli_bot_a' } }),
        expect.objectContaining({ label: '运维助手 B', value: { trigger_id: 'trigger_1234567890123456', route: 'main', app_id: 'cli_bot_b' } }),
        expect.objectContaining({ label: '取消', value: { trigger_id: 'trigger_1234567890123456', route: 'cancel' } })
      ]
    }));
  });

  it('preserves senderType and senderIdType in getMessage for bot-authored direction checks (#102)', async () => {
    const getMessage = vi.fn(async () => ({
      messageId: 'om_bot_msg',
      chatId: 'oc_group_1',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '机器人消息正文' }),
      sender: { id: 'cli_bot_b', idType: 'app_id', type: 'app', name: 'Bot B' },
      createTime: '1700000000000'
    }));
    const reactionPort = avatarReactionPort(
      { getMessage } as unknown as Parameters<typeof avatarReactionPort>[0],
      { resolveChat: vi.fn(async () => ({ chatId: '123', name: '测试群', type: 'group' })) } as unknown as Parameters<typeof avatarReactionPort>[1],
      { warn: vi.fn() }
    );
    const loaded = await reactionPort.getMessage('om_bot_msg');
    expect(loaded).toMatchObject({
      messageId: 'om_bot_msg',
      senderId: 'cli_bot_b',
      senderType: 'app',
      senderIdType: 'app_id'
    });
  });
});
