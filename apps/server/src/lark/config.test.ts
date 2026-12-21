import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type { RepositoryBundle } from '@agent-dock/agent-dock-shared';
import { publicLarkConfigs, readLarkConfig, saveLarkConfig, type SaveLarkConfigInput } from './config.js';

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

  it('defaults soloGroupAutoWake to false and persists explicit toggles', async () => {
    const repo = repository();
    const [created] = await saveLarkConfig(repo, undefined, { appId: 'cli_solo_opt', appSecret: 'sec_solo' });
    expect(created?.soloGroupAutoWake).toBe(false);
    expect(publicLarkConfigs([created!]).bots[0]?.soloGroupAutoWake).toBe(false);

    const [enabled] = await saveLarkConfig(repo, undefined, {
      stage: 'lark',
      originalAppId: 'cli_solo_opt',
      soloGroupAutoWake: true
    });
    expect(enabled?.soloGroupAutoWake).toBe(true);
    expect(publicLarkConfigs([enabled!]).bots[0]?.soloGroupAutoWake).toBe(true);

    const [preserved] = await saveLarkConfig(repo, undefined, {
      stage: 'agent',
      originalAppId: 'cli_solo_opt',
      defaultAgentId: 'codex'
    });
    expect(preserved?.soloGroupAutoWake).toBe(true);
  });
});
