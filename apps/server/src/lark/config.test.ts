import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type { RepositoryBundle } from '@agent-dock/agent-dock-shared';
import {
  ackLarkGroupToolsMigrationNotice,
  defaultLarkGroupToolsAllowSend,
  defaultLarkGroupToolsEnabled,
  larkBotsConfigKey,
  larkGroupToolsMigrationKey,
  migrateLarkGroupToolsDefaultOn,
  publicLarkConfigs,
  readLarkConfig,
  readLarkConfigs,
  readLarkGroupToolsMigrationNotice,
  saveLarkConfig,
  type SaveLarkConfigInput
} from './config.js';

const bundles: RepositoryBundle[] = [];
const repository = () => { const bundle = createRepositories(':memory:'); bundles.push(bundle); return bundle.config; };
async function configured(repo: ReturnType<typeof repository>, input: SaveLarkConfigInput = {}) {
  return (await saveLarkConfig(repo, undefined, { appId: 'cli_test', appSecret: 'secret', ...input }))[0]!;
}
afterEach(() => bundles.splice(0).forEach(bundle => bundle.close()));

const avatar = 'https://s1-imfile.feishucdn.com/static-resource/v1/v3_00141_example';

describe('Lark bot avatar', () => {
  // StoredLarkConfig 的读写都是逐字段重建的字面量，漏列一处就会静默丢字段。
  it('survives a storage round trip and reaches the public projection', async () => {
    const repo = repository();
    await configured(repo, { avatarUrl: avatar });
    expect((await readLarkConfig(repo, 'cli_test'))?.avatarUrl).toBe(avatar);
    const { bots } = publicLarkConfigs([(await readLarkConfig(repo, 'cli_test'))!]);
    expect(bots[0]?.avatarUrl).toBe(avatar);
  });

  it('is preserved by later saves that do not carry an avatar', async () => {
    const repo = repository();
    await configured(repo, { avatarUrl: avatar });
    // 典型的非头像保存路径：只改 Agent 相关配置。
    await configured(repo, { originalAppId: 'cli_test', defaultAgentId: undefined, gateEnabled: true, hookTrustConfirmed: true });
    expect((await readLarkConfig(repo, 'cli_test'))?.avatarUrl).toBe(avatar);
  });

  it('is replaced when a save carries a fresh avatar and cleared by an empty one', async () => {
    const repo = repository();
    await configured(repo, { avatarUrl: avatar });
    await configured(repo, { originalAppId: 'cli_test', avatarUrl: 'https://example.com/new.png' });
    expect((await readLarkConfig(repo, 'cli_test'))?.avatarUrl).toBe('https://example.com/new.png');
    await configured(repo, { originalAppId: 'cli_test', avatarUrl: '' });
    expect((await readLarkConfig(repo, 'cli_test'))?.avatarUrl).toBeUndefined();
  });

  it('omits the field entirely when the bot has never been inspected', async () => {
    const repo = repository();
    await configured(repo);
    const { bots } = publicLarkConfigs([(await readLarkConfig(repo, 'cli_test'))!]);
    expect(bots[0]).not.toHaveProperty('avatarUrl');
  });
});

describe('Lark bot groupSessionScope default & persistence', () => {
  it('defaults newly created bots to chat (全群共享) and allows switching cleanly back to user', async () => {
    const repo = repository();
    const created = await configured(repo);
    expect(created.groupSessionScope).toBe('chat');

    // 允许从全群共享切回按发送人隔离（修复旧实现仅认 chat 导致切不回 user 的 bug）
    const switchedToUser = await configured(repo, { originalAppId: 'cli_test', groupSessionScope: 'user' });
    expect(switchedToUser.groupSessionScope).toBe('user');

    // 未显式传 groupSessionScope 的后续保存应保留已存的 user
    const keptUser = await configured(repo, { originalAppId: 'cli_test', preInjectPrompt: 'hello' });
    expect(keptUser.groupSessionScope).toBe('user');
  });

  it('keeps legacy stored bots missing groupSessionScope backwards-compatible as user', async () => {
    const repo = repository();
    await repo.set('lark.bots', JSON.stringify([{ appId: 'cli_legacy', appSecret: 'secret' }]));
    const loaded = await readLarkConfig(repo, 'cli_legacy');
    expect(loaded?.groupSessionScope).toBe('user');
  });
});

describe('Lark bot turnSync defaults & persistence', () => {
  it('defaults newly created and legacy bots to supervision+web+schedule ON, maintenance OFF, filterSilentSchedule ON', async () => {
    const repo = repository();
    const created = await configured(repo);
    expect(created.turnSync).toEqual({
      enabled: true,
      sources: { supervision: true, web: true, schedule: true, maintenance: false },
      filterSilentSchedule: true
    });

    await repo.set('lark.bots', JSON.stringify([{ appId: 'cli_legacy_sync', appSecret: 'secret' }]));
    const legacy = await readLarkConfig(repo, 'cli_legacy_sync');
    expect(legacy?.turnSync).toEqual({
      enabled: true,
      sources: { supervision: true, web: true, schedule: true, maintenance: false },
      filterSilentSchedule: true
    });
    const { bots } = publicLarkConfigs([legacy!]);
    expect(bots[0]?.turnSync).toEqual(legacy?.turnSync);
  });

  it('merges partial turnSync updates and preserves them across later unrelated saves', async () => {
    const repo = repository();
    await configured(repo, {
      turnSync: {
        sources: { maintenance: true, web: false },
        filterSilentSchedule: false
      }
    });
    expect((await readLarkConfig(repo, 'cli_test'))?.turnSync).toEqual({
      enabled: true,
      sources: { supervision: true, web: false, schedule: true, maintenance: true },
      filterSilentSchedule: false
    });

    // 保存其他字段（如 preInjectPrompt）不应把 turnSync 冲回默认值。
    await configured(repo, { originalAppId: 'cli_test', preInjectPrompt: 'hello' });
    expect((await readLarkConfig(repo, 'cli_test'))?.turnSync).toEqual({
      enabled: true,
      sources: { supervision: true, web: false, schedule: true, maintenance: true },
      filterSilentSchedule: false
    });

    // 关闭总开关时保留细粒度勾选记忆。
    await configured(repo, { originalAppId: 'cli_test', turnSync: { enabled: false } });
    expect((await readLarkConfig(repo, 'cli_test'))?.turnSync).toEqual({
      enabled: false,
      sources: { supervision: true, web: false, schedule: true, maintenance: true },
      filterSilentSchedule: false
    });
  });
});

describe('Lark bot queuedSteerMode defaults & persistence', () => {
  it('defaults newly created bots to mid-turn steering with fallback disabled, while keeping legacy records backward-compatible as interrupt', async () => {
    const repo = repository();
    const created = await configured(repo);
    expect(created.queuedSteerMode).toBe('mid-turn');
    expect(created.queuedSteerFallbackToInterrupt).toBe(false);

    const { bots: createdPublic } = publicLarkConfigs([created]);
    expect(createdPublic[0]).toMatchObject({
      queuedSteerMode: 'mid-turn',
      queuedSteerFallbackToInterrupt: false
    });

    await repo.set('lark.bots', JSON.stringify([{ appId: 'cli_legacy_steer', appSecret: 'secret' }]));
    const legacy = await readLarkConfig(repo, 'cli_legacy_steer');
    expect(legacy?.queuedSteerMode).toBe('interrupt');
    expect(legacy?.queuedSteerFallbackToInterrupt).toBe(false);
  });

  it('persists explicit queuedSteerMode and fallbackToInterrupt updates and resets fallback when switched to interrupt', async () => {
    const repo = repository();
    await configured(repo, { queuedSteerMode: 'mid-turn', queuedSteerFallbackToInterrupt: true });
    expect(await readLarkConfig(repo, 'cli_test')).toMatchObject({
      queuedSteerMode: 'mid-turn',
      queuedSteerFallbackToInterrupt: true
    });

    // 无关保存应保留现有配置
    await configured(repo, { originalAppId: 'cli_test', preInjectPrompt: 'hello' });
    expect(await readLarkConfig(repo, 'cli_test')).toMatchObject({
      queuedSteerMode: 'mid-turn',
      queuedSteerFallbackToInterrupt: true
    });

    // 切回 interrupt 时自动关闭 fallbackToInterrupt
    await configured(repo, { originalAppId: 'cli_test', queuedSteerMode: 'interrupt' });
    expect(await readLarkConfig(repo, 'cli_test')).toMatchObject({
      queuedSteerMode: 'interrupt',
      queuedSteerFallbackToInterrupt: false
    });
  });
});

describe('Lark bot mentionOnProgressCard defaults & persistence', () => {
  it('defaults newly created and legacy bots to false and projects it publicly', async () => {
    const repo = repository();
    const created = await configured(repo);
    expect(created.mentionOnProgressCard).toBe(false);
    expect(publicLarkConfigs([created]).bots[0]?.mentionOnProgressCard).toBe(false);

    await repo.set('lark.bots', JSON.stringify([{ appId: 'cli_legacy_mention', appSecret: 'secret' }]));
    const legacy = await readLarkConfig(repo, 'cli_legacy_mention');
    expect(legacy?.mentionOnProgressCard).toBe(false);
    expect(publicLarkConfigs([legacy!]).bots[0]?.mentionOnProgressCard).toBe(false);
  });

  it('persists mentionOnProgressCard toggles and preserves them across unrelated saves', async () => {
    const repo = repository();
    await configured(repo, { mentionOnProgressCard: true });
    expect((await readLarkConfig(repo, 'cli_test'))?.mentionOnProgressCard).toBe(true);
    expect(publicLarkConfigs([(await readLarkConfig(repo, 'cli_test'))!]).bots[0]?.mentionOnProgressCard).toBe(true);

    // 模拟 stage: 'agent' 等不携带该字段的保存，必须保留原值
    await configured(repo, { originalAppId: 'cli_test', preInjectPrompt: 'keep-mention' });
    expect((await readLarkConfig(repo, 'cli_test'))?.mentionOnProgressCard).toBe(true);

    // 显式关闭后应回落为 false
    await configured(repo, { originalAppId: 'cli_test', mentionOnProgressCard: false });
    expect((await readLarkConfig(repo, 'cli_test'))?.mentionOnProgressCard).toBe(false);
  });
});

describe('Lark bot reactionConfirmation defaults, persistence & validation', () => {
  it('defaults newly created and legacy bots to enabled bot_messages with standard confirm/reject emojis and ackReply ON', async () => {
    const repo = repository();
    const created = await configured(repo);
    expect(created.reactionConfirmation).toEqual({
      enabled: true,
      targetScope: 'bot_messages',
      confirmEmojis: ['DONE', 'THUMBSUP', 'OK', 'CheckMark'],
      rejectEmojis: ['CrossMark', 'CROSS', 'NO', 'ThumbsDown'],
      ackReply: true
    });
    expect(publicLarkConfigs([created]).bots[0]?.reactionConfirmation).toEqual(created.reactionConfirmation);

    await repo.set('lark.bots', JSON.stringify([{ appId: 'cli_legacy_rc', appSecret: 'secret' }]));
    const legacy = await readLarkConfig(repo, 'cli_legacy_rc');
    expect(legacy?.reactionConfirmation).toEqual(created.reactionConfirmation);
    expect(publicLarkConfigs([legacy!]).bots[0]?.reactionConfirmation).toEqual(created.reactionConfirmation);
  });

  it('merges partial reactionConfirmation updates, normalizes emojis, and preserves across unrelated saves', async () => {
    const repo = repository();
    await configured(repo, {
      reactionConfirmation: {
        targetScope: 'pending_only',
        confirmEmojis: [':done:', '👍', 'DONE'],
        rejectEmojis: ['cross', '🚫'],
        ackReply: false
      }
    });
    expect((await readLarkConfig(repo, 'cli_test'))?.reactionConfirmation).toEqual({
      enabled: true,
      targetScope: 'pending_only',
      confirmEmojis: ['DONE', 'THUMBSUP'],
      rejectEmojis: ['CROSS', 'NO'],
      ackReply: false
    });

    await configured(repo, { originalAppId: 'cli_test', preInjectPrompt: 'keep-rc' });
    expect((await readLarkConfig(repo, 'cli_test'))?.reactionConfirmation).toEqual({
      enabled: true,
      targetScope: 'pending_only',
      confirmEmojis: ['DONE', 'THUMBSUP'],
      rejectEmojis: ['CROSS', 'NO'],
      ackReply: false
    });

    // 允许将 rejectEmojis 设为空数组以关闭负向表情
    await configured(repo, { originalAppId: 'cli_test', reactionConfirmation: { rejectEmojis: [], enabled: false } });
    expect((await readLarkConfig(repo, 'cli_test'))?.reactionConfirmation).toEqual({
      enabled: false,
      targetScope: 'pending_only',
      confirmEmojis: ['DONE', 'THUMBSUP'],
      rejectEmojis: [],
      ackReply: false
    });
  });

  it('rejects overlapping or invalid emoji codes in reactionConfirmation', async () => {
    const repo = repository();
    await expect(configured(repo, {
      reactionConfirmation: {
        confirmEmojis: ['DONE', 'OK'],
        rejectEmojis: ['ok', 'NO']
      }
    })).rejects.toMatchObject({ code: 'INVALID_REACTION_CONFIRMATION_CONFIG', statusCode: 400 });

    await expect(configured(repo, {
      reactionConfirmation: {
        confirmEmojis: ['not a valid emoji']
      }
    })).rejects.toMatchObject({ code: 'INVALID_REACTION_CONFIRMATION_CONFIG', statusCode: 400 });

    await expect(configured(repo, {
      reactionConfirmation: {
        targetScope: 'invalid_scope' as any
      }
    })).rejects.toMatchObject({ code: 'INVALID_REACTION_CONFIRMATION_CONFIG', statusCode: 400 });
  });
});

describe('Lark bot reactionResponseEnabled & showQueuedCard switches (#114)', () => {
  it('defaults both switches to true for new and legacy configs and preserves per-bot isolation', async () => {
    const repo = repository();
    const created = await configured(repo, { appId: 'cli_bot_a', appSecret: 'sec_a' });
    expect(created.reactionResponseEnabled).toBe(true);
    expect(created.showQueuedCard).toBe(true);
    expect(publicLarkConfigs([created]).bots[0]).toMatchObject({
      reactionResponseEnabled: true,
      showQueuedCard: true
    });

    // 历史落盘数据缺省两个字段时归一化为 true，不引入行为回退。
    await repo.set('lark.bots', JSON.stringify([{ appId: 'cli_legacy_114', appSecret: 'sec_legacy' }]));
    const legacy = await readLarkConfig(repo, 'cli_legacy_114');
    expect(legacy?.reactionResponseEnabled).toBe(true);
    expect(legacy?.showQueuedCard).toBe(true);
    expect(publicLarkConfigs([legacy!]).bots[0]).toMatchObject({
      reactionResponseEnabled: true,
      showQueuedCard: true
    });

    // 多机器人独立生效：关闭 botA 的两个开关，不影响 botB 默认值，且后续无关保存保留原值。
    await saveLarkConfig(repo, undefined, {
      appId: 'cli_bot_b',
      appSecret: 'sec_b'
    });
    await saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_legacy_114',
      reactionResponseEnabled: false,
      showQueuedCard: false
    });
    await saveLarkConfig(repo, undefined, {
      stage: 'agent',
      originalAppId: 'cli_legacy_114',
      defaultAgentId: 'codex',
      preInjectPrompt: 'preserve switches'
    });

    const botA = await readLarkConfig(repo, 'cli_legacy_114');
    const botB = await readLarkConfig(repo, 'cli_bot_b');
    expect(botA?.reactionResponseEnabled).toBe(false);
    expect(botA?.showQueuedCard).toBe(false);
    expect(botB?.reactionResponseEnabled).toBe(true);
    expect(botB?.showQueuedCard).toBe(true);
  });

  it('defaults ackReactionEnabled to true and ackReactionEmoji to OnIt, decouples from reactionResponseEnabled, and validates custom codes', async () => {
    const repo = repository();
    const created = await configured(repo, { appId: 'cli_ack_a', appSecret: 'sec_a' });
    expect(created.ackReactionEnabled).toBe(true);
    expect(created.ackReactionEmoji).toBe('OnIt');
    expect(publicLarkConfigs([created]).bots[0]).toMatchObject({
      ackReactionEnabled: true,
      ackReactionEmoji: 'OnIt',
      reactionResponseEnabled: true
    });

    // Legacy record missing ackReaction* normalizes cleanly to enabled + fixed OnIt
    await repo.set('lark.bots', JSON.stringify([{ appId: 'cli_ack_legacy', appSecret: 'sec_legacy' }]));
    const legacy = await readLarkConfig(repo, 'cli_ack_legacy');
    expect(legacy?.ackReactionEnabled).toBe(true);
    expect(legacy?.ackReactionEmoji).toBe('OnIt');
    expect(publicLarkConfigs([legacy!]).bots[0]).toMatchObject({
      ackReactionEnabled: true,
      ackReactionEmoji: 'OnIt'
    });

    // Turning off ackReactionEnabled keeps reactionResponseEnabled=true; normalizing case + custom codes works
    await saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_ack_legacy',
      ackReactionEnabled: false,
      ackReactionEmoji: 'onit'
    });
    const afterMuteAck = await readLarkConfig(repo, 'cli_ack_legacy');
    expect(afterMuteAck?.ackReactionEnabled).toBe(false);
    expect(afterMuteAck?.ackReactionEmoji).toBe('OnIt');
    expect(afterMuteAck?.reactionResponseEnabled).toBe(true);

    // Custom Feishu emoji_type code persists across unrelated agent stage saves
    await saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_ack_legacy',
      ackReactionEnabled: true,
      ackReactionEmoji: 'Typing'
    });
    await saveLarkConfig(repo, undefined, {
      stage: 'agent',
      originalAppId: 'cli_ack_legacy',
      defaultAgentId: 'codex',
      preInjectPrompt: 'preserve ack settings'
    });
    const afterAgent = await readLarkConfig(repo, 'cli_ack_legacy');
    expect(afterAgent?.ackReactionEnabled).toBe(true);
    expect(afterAgent?.ackReactionEmoji).toBe('Typing');

    // Invalid emoji token is rejected with 400
    await expect(saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_ack_legacy',
      ackReactionEmoji: '两个表情'
    })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', statusCode: 400 });
  });
});

describe('Lark bot ClientAssertion authMode, redaction & zero-downtime migration', () => {
  const testEcKey = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  }).privateKey;

  it('preserves 100% backward compatibility for legacy app_secret configs', async () => {
    const repo = repository();
    await repo.set('lark.bots', JSON.stringify([{ appId: 'cli_legacy_auth', appSecret: 'sec_legacy' }]));
    const loaded = await readLarkConfig(repo, 'cli_legacy_auth');
    expect(loaded?.appSecret).toBe('sec_legacy');
    const pub = publicLarkConfigs([loaded!]).bots[0]!;
    expect(pub.authMode).toBe('app_secret');
    expect(pub.hasAppSecret).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('sec_legacy');
  });

  it('persists keyless private_key (inline PEM & file path) and exec configs without leaking privateKeyPem', async () => {
    const repo = repository();
    const [inlineSaved] = await saveLarkConfig(repo, undefined, {
      appId: 'cli_keyless_inline',
      authMode: 'client_assertion',
      clientAssertion: { type: 'private_key', privateKeyPem: testEcKey, keyId: 'kid_inline', ttlSeconds: 180 },
      domain: 'https://open.larksuite.com'
    });
    expect(inlineSaved?.authMode).toBe('client_assertion');
    expect(inlineSaved?.appSecret).toBeUndefined();
    const pubInline = publicLarkConfigs([inlineSaved!]).bots[0]!;
    expect(pubInline.authMode).toBe('client_assertion');
    expect(pubInline.hasAppSecret).toBe(false);
    expect(pubInline.domain).toBe('https://open.larksuite.com');
    expect(pubInline.clientAssertion).toEqual({
      type: 'private_key',
      hasPrivateKeyPem: true,
      keyId: 'kid_inline',
      ttlSeconds: 180
    });
    expect(JSON.stringify(pubInline)).not.toContain('PRIVATE KEY');

    // Blank inline PEM on subsequent update preserves saved PEM
    const [preserved] = await saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_keyless_inline',
      authMode: 'client_assertion',
      clientAssertion: { type: 'private_key', privateKeyPath: '', privateKeyPem: '', keyId: 'kid_updated' }
    });
    expect(preserved?.clientAssertion).toEqual({
      type: 'private_key',
      privateKeyPem: testEcKey.trim(),
      keyId: 'kid_updated',
      ttlSeconds: 180
    });

    // Switching to file path drops inline PEM
    const [switchedToPath] = await saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_keyless_inline',
      authMode: 'client_assertion',
      clientAssertion: { type: 'private_key', privateKeyPath: '/etc/lark/key.pem', privateKeyPem: '' }
    });
    expect(switchedToPath?.clientAssertion).toEqual({
      type: 'private_key',
      privateKeyPath: '/etc/lark/key.pem',
      keyId: 'kid_updated',
      ttlSeconds: 180
    });

    // Exec provider bot
    const savedAll = await saveLarkConfig(repo, undefined, {
      appId: 'cli_keyless_exec',
      authMode: 'client_assertion',
      clientAssertion: { type: 'exec', command: '/usr/local/bin/lark-token', args: ['--json'], timeoutMs: 5000 }
    });
    const execBot = savedAll.find(item => item.appId === 'cli_keyless_exec')!;
    expect(execBot.appSecret).toBeUndefined();
    expect(publicLarkConfigs([execBot]).bots[0]?.clientAssertion).toEqual({
      type: 'exec',
      command: '/usr/local/bin/lark-token',
      args: ['--json'],
      timeoutMs: 5000
    });
  });

  it('supports zero-downtime migration from app_secret to client_assertion and explicit clearAppSecret', async () => {
    const repo = repository();
    await saveLarkConfig(repo, undefined, { appId: 'cli_migrate', appSecret: 'old_static_secret' });

    // Reject clearing appSecret while still in app_secret mode
    await expect(saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_migrate',
      clearAppSecret: true
    })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', statusCode: 400 });

    // Step 1: switch to client_assertion during dual-auth window (retains old secret)
    await saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_migrate',
      authMode: 'client_assertion',
      clientAssertion: { type: 'private_key', privateKeyPath: '/etc/lark/migrated.pem' }
    });
    const duringWindow = await readLarkConfig(repo, 'cli_migrate');
    expect(duringWindow?.authMode).toBe('client_assertion');
    expect(duringWindow?.appSecret).toBe('old_static_secret');
    expect(publicLarkConfigs([duringWindow!]).bots[0]?.hasAppSecret).toBe(true);

    // Step 2: purge retired appSecret
    await saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_migrate',
      authMode: 'client_assertion',
      clearAppSecret: true
    });
    const afterCutover = await readLarkConfig(repo, 'cli_migrate');
    expect(afterCutover?.authMode).toBe('client_assertion');
    expect(afterCutover?.appSecret).toBeUndefined();
    expect(publicLarkConfigs([afterCutover!]).bots[0]?.hasAppSecret).toBe(false);
    expect(await repo.get('lark.bots')).not.toContain('old_static_secret');
  });

  it('rejects custom domain without oauthBaseUrl in client_assertion mode', async () => {
    const repo = repository();
    await expect(saveLarkConfig(repo, undefined, {
      appId: 'cli_custom_domain',
      authMode: 'client_assertion',
      clientAssertion: { type: 'private_key', privateKeyPath: '/etc/lark/key.pem' },
      domain: 'https://open.private.corp'
    })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', statusCode: 400 });
  });
});

describe('Lark bot unified session routing config (#104)', () => {
  it('defaults sessionRoute=isolated & mainRouteFallback=isolated for new and legacy configs, and persists main + per_turn', async () => {
    const repo = repository();
    const created = await configured(repo, { appId: 'cli_route_1', appSecret: 'sec_1' });
    expect(created.sessionRoute).toBe('isolated');
    expect(created.mainRouteFallback).toBe('isolated');
    expect(created.groupSessionScope).toBe('chat');
    expect(publicLarkConfigs([created]).bots[0]).toMatchObject({
      sessionRoute: 'isolated',
      mainRouteFallback: 'isolated',
      groupSessionScope: 'chat'
    });

    // Legacy stored record without sessionRoute / groupSessionScope keeps 100% backward compatibility
    await repo.set('lark.bots', JSON.stringify([{ appId: 'cli_legacy_route', appSecret: 'sec_legacy' }]));
    const legacy = await readLarkConfig(repo, 'cli_legacy_route');
    expect(legacy?.sessionRoute).toBe('isolated');
    expect(legacy?.mainRouteFallback).toBe('isolated');
    expect(legacy?.groupSessionScope).toBe('user');

    // Persist sessionRoute='main', mainRouteFallback='reject', and groupSessionScope='per_turn'
    await saveLarkConfig(repo, undefined, {
      stage: 'agent',
      originalAppId: 'cli_legacy_route',
      defaultAgentId: 'codex',
      sessionRoute: 'main',
      mainRouteFallback: 'reject',
      groupSessionScope: 'per_turn'
    });
    const updated = await readLarkConfig(repo, 'cli_legacy_route');
    expect(updated?.sessionRoute).toBe('main');
    expect(updated?.mainRouteFallback).toBe('reject');
    expect(updated?.groupSessionScope).toBe('per_turn');

    // Reject invalid values cleanly with 400
    await expect(saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_legacy_route',
      sessionRoute: 'invalid_route' as any
    })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', statusCode: 400 });

    await expect(saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_legacy_route',
      mainRouteFallback: 'drop' as any
    })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', statusCode: 400 });

    await expect(saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_legacy_route',
      groupSessionScope: 'room' as any
    })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', statusCode: 400 });
  });

  it('allows stage=lark save to proceed even when previously saved defaultAgentId is no longer installed', async () => {
    const repo = repository();
    await saveLarkConfig(repo, undefined, {
      appId: 'cli_stale_agent',
      appSecret: 'sec_stale',
      defaultAgentId: 'opencode'
    });
    const fakeAgents = {
      async get(id: string) {
        return id === 'antigravity' ? { id: 'antigravity', name: 'Antigravity' } : undefined;
      }
    } as any;

    await expect(saveLarkConfig(repo, fakeAgents, {
      stage: 'lark',
      originalAppId: 'cli_stale_agent',
      workspace: '/tmp/ws'
    })).resolves.toBeDefined();

    await expect(saveLarkConfig(repo, fakeAgents, {
      stage: 'agent',
      originalAppId: 'cli_stale_agent',
      defaultAgentId: 'opencode'
    })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', statusCode: 400 });

    await expect(saveLarkConfig(repo, fakeAgents, {
      stage: 'agent',
      originalAppId: 'cli_stale_agent',
      defaultAgentId: 'antigravity'
    })).resolves.toBeDefined();
  });

  it('defaults soloGroupAutoWake to true for backward compatibility and persists explicit opt-out toggles', async () => {
    const repo = repository();
    const [created] = await saveLarkConfig(repo, undefined, { appId: 'cli_solo_opt', appSecret: 'sec_solo' });
    expect(created?.soloGroupAutoWake).toBe(true);
    expect(publicLarkConfigs([created!]).bots[0]?.soloGroupAutoWake).toBe(true);

    const [disabled] = await saveLarkConfig(repo, undefined, {
      stage: 'lark',
      originalAppId: 'cli_solo_opt',
      soloGroupAutoWake: false
    });
    expect(disabled?.soloGroupAutoWake).toBe(false);
    expect(publicLarkConfigs([disabled!]).bots[0]?.soloGroupAutoWake).toBe(false);

    const [preserved] = await saveLarkConfig(repo, undefined, {
      stage: 'agent',
      originalAppId: 'cli_solo_opt',
      defaultAgentId: 'codex'
    });
    expect(preserved?.soloGroupAutoWake).toBe(false);
  });

  it('defaults groupMainReplyMode to direct for new and legacy bots, persists thread mode, preserves across partial saves, and validates enum values (#165)', async () => {
    const repo = repository();
    const [created] = await saveLarkConfig(repo, undefined, { appId: 'cli_reply_mode', appSecret: 'sec_rm' });
    expect(created?.groupMainReplyMode).toBe('direct');
    expect(publicLarkConfigs([created!]).bots[0]?.groupMainReplyMode).toBe('direct');

    // Legacy stored record without groupMainReplyMode keeps 100% backward compatibility as 'direct'
    await repo.set('lark.bots', JSON.stringify([
      { appId: 'cli_legacy_rm', appSecret: 'sec_legacy' },
      { appId: 'cli_other_rm', appSecret: 'sec_other', groupMainReplyMode: 'thread' }
    ]));
    const legacy = await readLarkConfig(repo, 'cli_legacy_rm');
    const other = await readLarkConfig(repo, 'cli_other_rm');
    expect(legacy?.groupMainReplyMode).toBe('direct');
    expect(other?.groupMainReplyMode).toBe('thread');
    expect(publicLarkConfigs([legacy!, other!]).bots.map(b => [b.appId, b.groupMainReplyMode])).toEqual([
      ['cli_legacy_rm', 'direct'],
      ['cli_other_rm', 'thread']
    ]);

    // Switch bot to 'thread' and verify unrelated partial saves preserve it
    await saveLarkConfig(repo, undefined, {
      stage: 'agent',
      originalAppId: 'cli_legacy_rm',
      defaultAgentId: 'codex',
      groupMainReplyMode: 'thread'
    });
    expect((await readLarkConfig(repo, 'cli_legacy_rm'))?.groupMainReplyMode).toBe('thread');

    await saveLarkConfig(repo, undefined, {
      stage: 'lark',
      originalAppId: 'cli_legacy_rm',
      workspace: '/tmp/ws_rm'
    });
    expect((await readLarkConfig(repo, 'cli_legacy_rm'))?.groupMainReplyMode).toBe('thread');

    // Switch back to 'direct' without affecting other bots
    await saveLarkConfig(repo, undefined, {
      stage: 'agent',
      originalAppId: 'cli_legacy_rm',
      defaultAgentId: 'codex',
      groupMainReplyMode: 'direct'
    });
    expect((await readLarkConfig(repo, 'cli_legacy_rm'))?.groupMainReplyMode).toBe('direct');
    expect((await readLarkConfig(repo, 'cli_other_rm'))?.groupMainReplyMode).toBe('thread');

    // Reject invalid value with 400
    await expect(saveLarkConfig(repo, undefined, {
      originalAppId: 'cli_legacy_rm',
      groupMainReplyMode: 'topic' as any
    })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', statusCode: 400 });
  });
});

describe('Lark bot groupTools defaults & one-time upgrade migration (#145)', () => {
  it('defaults newly created bots to enabled=true and allowSend=true matching shared constants', async () => {
    const repo = repository();
    const created = await configured(repo);
    expect(defaultLarkGroupToolsEnabled).toBe(true);
    expect(defaultLarkGroupToolsAllowSend).toBe(true);
    expect(created.groupToolsEnabled).toBe(true);
    expect(created.groupToolsAllowSend).toBe(true);
  });

  it('respects explicit false on create and preserves explicit false and read-only across unrelated updates', async () => {
    const repo = repository();
    await saveLarkConfig(repo, undefined, { appId: 'cli_off', appSecret: 'secret', groupToolsEnabled: false });
    expect(await readLarkConfig(repo, 'cli_off')).toMatchObject({ groupToolsEnabled: false, groupToolsAllowSend: false });

    await saveLarkConfig(repo, undefined, { originalAppId: 'cli_off', preInjectPrompt: 'keep off' });
    expect(await readLarkConfig(repo, 'cli_off')).toMatchObject({ groupToolsEnabled: false, groupToolsAllowSend: false });

    await saveLarkConfig(repo, undefined, { appId: 'cli_ro', appSecret: 'secret', groupToolsEnabled: true, groupToolsAllowSend: false });
    expect(await readLarkConfig(repo, 'cli_ro')).toMatchObject({ groupToolsEnabled: true, groupToolsAllowSend: false });

    await saveLarkConfig(repo, undefined, { originalAppId: 'cli_ro', preInjectPrompt: 'keep ro' });
    expect(await readLarkConfig(repo, 'cli_ro')).toMatchObject({ groupToolsEnabled: true, groupToolsAllowSend: false });

    await saveLarkConfig(repo, undefined, { originalAppId: 'cli_ro', groupToolsEnabled: true });
    expect(await readLarkConfig(repo, 'cli_ro')).toMatchObject({ groupToolsEnabled: true, groupToolsAllowSend: false });
  });

  it('migrates legacy disabled/missing bots once without modifying security allowlists or already-enabled bots', async () => {
    const repo = repository();
    const legacyBots = [
      {
        appId: 'cli_legacy_off',
        appSecret: 'sec_1',
        name: '老机器人A',
        revision: 'rev_old_a',
        groupToolsEnabled: false,
        groupToolsAllowSend: false,
        allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }],
        allowedBots: [{ openId: 'ou_bot_1', name: 'Bot1' }],
        peerBotsAllowed: false,
        highRiskAllowedUsers: [{ openId: 'ou_admin', name: 'Admin' }],
        highRiskPattern: 'rm\\s+-rf',
        gateEnabled: true,
        softGateEnabled: true,
        hardGateEnabled: false
      },
      {
        appId: 'cli_legacy_missing',
        appSecret: 'sec_2',
        name: '老机器人B',
        revision: 'rev_old_b'
      },
      {
        appId: 'cli_already_ro',
        appSecret: 'sec_3',
        name: '已开只读机器人',
        revision: 'rev_ro_keep',
        groupToolsEnabled: true,
        groupToolsAllowSend: false
      }
    ];
    await repo.set(larkBotsConfigKey, JSON.stringify(legacyBots));

    const first = await migrateLarkGroupToolsDefaultOn(repo, { now: () => '2026-12-21T10:00:00.000Z' });
    expect(first.migrated).toBe(true);
    expect(first.alreadyMigrated).toBe(false);
    expect(first.migratedAppIds).toEqual(['cli_legacy_off', 'cli_legacy_missing']);
    expect(first.notice).toMatchObject({
      migratedAppIds: ['cli_legacy_off', 'cli_legacy_missing'],
      migratedNames: ['老机器人A', '老机器人B'],
      completedAt: '2026-12-21T10:00:00.000Z'
    });

    const configs = await readLarkConfigs(repo);
    const botA = configs.find(item => item.appId === 'cli_legacy_off')!;
    expect(botA).toMatchObject({
      groupToolsEnabled: true,
      groupToolsAllowSend: true,
      groupToolsMigratedAt: '2026-12-21T10:00:00.000Z',
      allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }],
      allowedBots: [{ openId: 'ou_bot_1', name: 'Bot1' }],
      peerBotsAllowed: false,
      highRiskAllowedUsers: [{ openId: 'ou_admin', name: 'Admin' }],
      highRiskPattern: 'rm\\s+-rf',
      gateEnabled: true,
      softGateEnabled: true,
      hardGateEnabled: false
    });
    expect(botA.revision).not.toBe('rev_old_a');

    const botB = configs.find(item => item.appId === 'cli_legacy_missing')!;
    expect(botB).toMatchObject({
      groupToolsEnabled: true,
      groupToolsAllowSend: true,
      groupToolsMigratedAt: '2026-12-21T10:00:00.000Z'
    });

    // Already-enabled read-only bot must remain untouched (no rewrite, not in notice)
    const botRo = configs.find(item => item.appId === 'cli_already_ro')!;
    expect(botRo).toMatchObject({
      revision: 'rev_ro_keep',
      groupToolsEnabled: true,
      groupToolsAllowSend: false
    });
    expect(botRo.groupToolsMigratedAt).toBeUndefined();

    // Subsequent manual disable survives restarts and re-running migration
    await saveLarkConfig(repo, undefined, { originalAppId: 'cli_legacy_off', groupToolsEnabled: false });
    expect((await readLarkConfig(repo, 'cli_legacy_off'))?.groupToolsMigratedAt).toBe('2026-12-21T10:00:00.000Z');
    const second = await migrateLarkGroupToolsDefaultOn(repo, { now: () => '2026-12-22T10:00:00.000Z' });
    expect(second).toEqual({ migrated: false, alreadyMigrated: true, migratedAppIds: [] });
    expect((await readLarkConfig(repo, 'cli_legacy_off'))?.groupToolsEnabled).toBe(false);

    // Even if the global migration flag were somehow removed, per-bot groupToolsMigratedAt still protects manual off
    await repo.set(larkGroupToolsMigrationKey, '');
    const third = await migrateLarkGroupToolsDefaultOn(repo, { now: () => '2026-12-23T10:00:00.000Z' });
    expect(third.migrated).toBe(false);
    expect((await readLarkConfig(repo, 'cli_legacy_off'))?.groupToolsEnabled).toBe(false);
  });

  it('does not rewrite or produce a notice when all bots already have groupToolsEnabled=true', async () => {
    const repo = repository();
    await repo.set(larkBotsConfigKey, JSON.stringify([
      { appId: 'cli_on', appSecret: 'sec', revision: 'rev_keep', groupToolsEnabled: true, groupToolsAllowSend: true }
    ]));
    const result = await migrateLarkGroupToolsDefaultOn(repo);
    expect(result).toEqual({ migrated: false, alreadyMigrated: false, migratedAppIds: [] });
    expect(await readLarkGroupToolsMigrationNotice(repo)).toBeUndefined();
    expect((await readLarkConfig(repo, 'cli_on'))?.revision).toBe('rev_keep');
  });

  it('retries cleanly on concurrent CAS updates and stays idempotent across concurrent callers', async () => {
    const bundle = createRepositories(':memory:');
    bundles.push(bundle);
    const base = bundle.config;
    await base.set(larkBotsConfigKey, JSON.stringify([
      { appId: 'cli_race', appSecret: 'sec', name: '并发机器人', groupToolsEnabled: false, groupToolsAllowSend: false }
    ]));
    let injectedConflict = false;
    const racingRepo = {
      get: (key: string) => base.get(key),
      set: (key: string, value: string) => base.set(key, value),
      compareAndSet: async (key: string, expected: string | undefined, value: string) => {
        if (key === larkBotsConfigKey && !injectedConflict) {
          injectedConflict = true;
          if (expected) {
            const current = JSON.parse(expected);
            current[0].preInjectPrompt = 'concurrent-edit';
            await base.compareAndSet!(larkBotsConfigKey, expected, JSON.stringify(current));
          }
        }
        return base.compareAndSet!(key, expected, value);
      }
    };
    const retried = await migrateLarkGroupToolsDefaultOn(racingRepo);
    expect(injectedConflict).toBe(true);
    expect(retried.migrated).toBe(true);
    const saved = await readLarkConfig(base, 'cli_race');
    expect(saved?.groupToolsEnabled).toBe(true);
    expect(saved?.groupToolsAllowSend).toBe(true);
    expect(saved?.preInjectPrompt).toBe('concurrent-edit');

    const bundle2 = createRepositories(':memory:');
    bundles.push(bundle2);
    const base2 = bundle2.config;
    await base2.set(larkBotsConfigKey, JSON.stringify([
      { appId: 'cli_dual', appSecret: 'sec', name: '双实例机器人', groupToolsEnabled: false, groupToolsAllowSend: false }
    ]));
    const [r1, r2] = await Promise.all([
      migrateLarkGroupToolsDefaultOn(base2),
      migrateLarkGroupToolsDefaultOn(base2)
    ]);
    expect([r1, r2].filter(item => item.migrated)).toHaveLength(1);
    expect(await readLarkConfig(base2, 'cli_dual')).toMatchObject({ groupToolsEnabled: true, groupToolsAllowSend: true });
  });

  it('acknowledges pending migration notice idempotently', async () => {
    const repo = repository();
    await repo.set(larkBotsConfigKey, JSON.stringify([
      { appId: 'cli_ack', appSecret: 'sec', name: '提示机器人', groupToolsEnabled: false }
    ]));
    const result = await migrateLarkGroupToolsDefaultOn(repo);
    expect(result.notice?.id).toBeTruthy();
    expect(await readLarkGroupToolsMigrationNotice(repo)).toMatchObject({ id: result.notice!.id });
    expect(await ackLarkGroupToolsMigrationNotice(repo, 'wrong-id')).toBe(false);
    expect(await ackLarkGroupToolsMigrationNotice(repo, result.notice!.id)).toBe(true);
    expect(await ackLarkGroupToolsMigrationNotice(repo, result.notice!.id)).toBe(true);
    expect(await readLarkGroupToolsMigrationNotice(repo)).toBeUndefined();
  });
});

describe('Lark allowlist direct open_id & config-time validation (#190)', () => {
  it('promotes direct ou_* entries immediately into bound users across user, bot, and high-risk lists', async () => {
    const repo = repository();
    const saved = await configured(repo, {
      allowedUserNames: ['ou_direct_user', '张三'],
      allowedBotNames: ['ou_direct_bot', '协作机器人'],
      highRiskAllowedUserNames: ['ou_direct_admin']
    });
    expect(saved.allowedUsers).toEqual([{ openId: 'ou_direct_user', name: 'ou_direct_user' }]);
    expect(saved.allowedUserNames).toEqual(['张三']);
    expect(saved.allowedBots).toEqual([{ openId: 'ou_direct_bot', name: 'ou_direct_bot' }]);
    expect(saved.allowedBotNames).toEqual(['协作机器人']);
    expect(saved.highRiskAllowedUsers).toEqual([{ openId: 'ou_direct_admin', name: 'ou_direct_admin' }]);
    expect(saved.highRiskAllowedUserNames).toEqual([]);
  });

  it('merges explicit allowedUsers (e.g. disambiguated duplicates) with pending allowedUserNames and preserves existing bindings', async () => {
    const repo = repository();
    await configured(repo, {
      allowedUsers: [{ openId: 'ou_zhangsan', name: '张三' }]
    });
    // 添加新姓名李四时保留既有张三的 open_id 绑定，不丢失既有绑定
    const added = await configured(repo, {
      originalAppId: 'cli_test',
      allowedUserNames: ['张三', '李四']
    });
    expect(added.allowedUsers).toEqual([{ openId: 'ou_zhangsan', name: '张三' }]);
    expect(added.allowedUserNames).toEqual(['李四']);

    // 同时提交显式消歧成员 + 待解析姓名
    const disambiguated = await configured(repo, {
      originalAppId: 'cli_test',
      allowedUsers: [
        { openId: 'ou_zw_1', name: '张伟' },
        { openId: 'ou_zw_2', name: '张伟' }
      ],
      allowedUserNames: ['王五']
    });
    expect(disambiguated.allowedUsers).toEqual([
      { openId: 'ou_zw_1', name: '张伟' },
      { openId: 'ou_zw_2', name: '张伟' }
    ]);
    expect(disambiguated.allowedUserNames).toEqual(['王五']);
  });

  it('rejects emails, @mentions, malformed ou_, and wrong Lark ID prefixes at save time while staying tolerant of legacy DB records', async () => {
    const repo = repository();
    for (const invalidEntry of ['alice@company.com', '@张三', 'ou_', 'OU_123', 'on_union1', 'oc_chat1', 'cli_bot1']) {
      await expect(
        configured(repo, { allowedUserNames: ['张三', invalidEntry] })
      ).rejects.toMatchObject({ code: 'INVALID_LARK_ALLOWLIST_ENTRY', statusCode: 400 });
    }
    await expect(
      configured(repo, { allowedBotNames: ['cli_peer'] })
    ).rejects.toMatchObject({ code: 'INVALID_LARK_ALLOWLIST_ENTRY', statusCode: 400 });
    await expect(
      configured(repo, { highRiskAllowedUserNames: ['admin@example.com'] })
    ).rejects.toMatchObject({ code: 'INVALID_LARK_ALLOWLIST_ENTRY', statusCode: 400 });

    // 历史已落盘数据即使包含异常旧字符串也绝不能在读取时丢弃整条机器人配置
    await repo.set(larkBotsConfigKey, JSON.stringify([
      { appId: 'cli_legacy_raw', appSecret: 'secret', allowedUserNames: ['张三', 'legacy@example.com'] }
    ]));
    const loaded = await readLarkConfig(repo, 'cli_legacy_raw');
    expect(loaded?.allowedUserNames).toEqual(['张三', 'legacy@example.com']);
  });
});
