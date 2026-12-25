import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@agent-dock/agent-dock-storage';
import type { RepositoryBundle } from '@agent-dock/agent-dock-shared';
import { formatLarkAllowlistFailureMessage, isLarkOperatorAllowed, resolveLarkAccessConfig } from './access-config.js';
import { deleteLarkConfig, readLarkConfig, saveLarkConfig, type SaveLarkConfigInput } from './config.js';
import { createLarkCardService, LarkServiceError } from './service.js';

const bundles: RepositoryBundle[] = [];
const directories: string[] = [];
const repository = (filename = ':memory:') => { const bundle = createRepositories(filename); bundles.push(bundle); return bundle.config; };
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const member = (openId: string, name = '成员') => ({ openId, name });
async function configured(repo: ReturnType<typeof repository>, input: SaveLarkConfigInput = {}) {
  return (await saveLarkConfig(repo, undefined, { appId: 'cli_test', appSecret: 'secret', ...input }))[0]!;
}
afterEach(() => { bundles.splice(0).forEach(bundle => bundle.close()); directories.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });

describe('persistent Lark identity bindings', () => {
  it('pins names with the real name resolver across later calls and database reopening', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-bindings-')); directories.push(dir);
    const file = join(dir, 'config.db');
    const repo = repository(file);
    const config = await configured(repo, { allowedUserNames: ['成员'] });
    let openId = 'ou_original';
    const service = createLarkCardService({}, fetch, { appId: config.appId, appSecret: config.appSecret });
    vi.spyOn(service, 'listChats').mockResolvedValue({ items: [{ chatId: 'oc_group', name: '群', external: false }], hasMore: false });
    const listMembers = vi.spyOn(service, 'listChatMembers').mockImplementation(async () => ({ items: [{ memberId: openId, openId, memberType: 'user', name: '成员' }], hasMore: false }));
    expect((await resolveLarkAccessConfig(config, service, 'user', repo)).allowedUsers).toEqual([member('ou_original')]);
    openId = 'ou_replacement';
    const reopened = repository(file);
    expect((await resolveLarkAccessConfig(config, service, 'operator', reopened)).allowedUsers).toEqual([member('ou_original')]);
    expect(listMembers).toHaveBeenCalledOnce();
    expect(await readLarkConfig(reopened, config.appId)).toMatchObject({ allowedUsers: [member('ou_original')], allowedUserNames: [] });
  });

  it('persists bot and high-risk identities independently', async () => {
    const repo = repository();
    const config = await configured(repo, { allowedUsers: [member('ou_user')], allowedBotNames: ['机器人'], peerBotsAllowed: false, gateEnabled: true, highRiskAllowedUserNames: ['管理员'] });
    const resolver = vi.fn().mockResolvedValueOnce([member('ou_bot', '机器人')]).mockResolvedValueOnce([member('ou_admin', '管理员')]);
    const service = { resolveChatUsersByNames: resolver };
    await resolveLarkAccessConfig(config, service, 'bot', repo);
    await resolveLarkAccessConfig(config, service, 'user', repo);
    resolver.mockRejectedValue(new Error('姓名已更换'));
    expect((await resolveLarkAccessConfig(config, service, 'bot', repo)).allowedBots[0]?.openId).toBe('ou_bot');
    expect((await resolveLarkAccessConfig(config, service, 'user', repo)).highRiskAllowedUsers[0]?.openId).toBe('ou_admin');
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(resolver).toHaveBeenCalledWith(['机器人'], ['bot']);
  });

  it('does not resolve unused bot restrictions or a disabled gate', async () => {
    const repo = repository();
    const config = await configured(repo, { allowedBotNames: ['机器人'], highRiskAllowedUserNames: ['管理员'] });
    const resolveChatUsersByNames = vi.fn();
    await resolveLarkAccessConfig(config, { resolveChatUsersByNames }, 'user', repo);
    await resolveLarkAccessConfig(config, { resolveChatUsersByNames }, 'operator', repo);
    expect(resolveChatUsersByNames).not.toHaveBeenCalled();
  });

  it.each(['not found', 'ambiguous', 'permission denied'])('keeps pending restrictions after %s', async message => {
    const repo = repository();
    const config = await configured(repo, { allowedUserNames: ['成员'] });
    await expect(resolveLarkAccessConfig(config, { resolveChatUsersByNames: vi.fn().mockRejectedValue(new Error(message)) }, 'user', repo)).rejects.toThrow(message);
    expect(await readLarkConfig(repo, config.appId)).toMatchObject({ allowedUsers: [], allowedUserNames: ['成员'] });
  });

  it('adopts the first committed identity when two database connections race', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-race-')); directories.push(dir);
    const file = join(dir, 'config.db');
    const firstRepo = repository(file), secondRepo = repository(file);
    const config = await configured(firstRepo, { allowedUserNames: ['成员'] });
    const entered = deferred(), release = deferred();
    const slow = resolveLarkAccessConfig(config, { resolveChatUsersByNames: async () => { entered.resolve(); await release.promise; return [member('ou_replacement')]; } }, 'user', secondRepo);
    await entered.promise;
    await resolveLarkAccessConfig(config, { resolveChatUsersByNames: async () => [member('ou_original')] }, 'user', firstRepo);
    release.resolve();
    expect((await slow).allowedUsers).toEqual([member('ou_original')]);
    expect((await readLarkConfig(secondRepo, config.appId))?.allowedUsers).toEqual([member('ou_original')]);
  });

  it('rejects an in-flight result after the administrator changes and restores the same names', async () => {
    const repo = repository();
    const config = await configured(repo, { allowedUserNames: ['成员'] });
    const entered = deferred(), release = deferred();
    const resolving = resolveLarkAccessConfig(config, { resolveChatUsersByNames: async () => { entered.resolve(); await release.promise; return [member('ou_stale')]; } }, 'user', repo);
    const rejected = expect(resolving).rejects.toMatchObject({ code: 'LARK_ACCESS_CONFIG_CHANGED' });
    await entered.promise;
    await saveLarkConfig(repo, undefined, { originalAppId: config.appId, allowedUserNames: ['其他成员'] });
    await saveLarkConfig(repo, undefined, { originalAppId: config.appId, allowedUserNames: ['成员'] });
    release.resolve(); await rejected;
    expect(await readLarkConfig(repo, config.appId)).toMatchObject({ allowedUsers: [], allowedUserNames: ['成员'] });
  });

  it('does not recreate a deleted bot after an in-flight lookup', async () => {
    const repo = repository(); const config = await configured(repo, { allowedUserNames: ['成员'] });
    const entered = deferred(), release = deferred();
    const resolving = resolveLarkAccessConfig(config, { resolveChatUsersByNames: async () => { entered.resolve(); await release.promise; return [member('ou_stale')]; } }, 'user', repo);
    const rejected = expect(resolving).rejects.toMatchObject({ code: 'LARK_ACCESS_CONFIG_CHANGED' });
    await entered.promise; await deleteLarkConfig(repo, config.appId); release.resolve(); await rejected;
    expect(await readLarkConfig(repo, config.appId)).toBeUndefined();
  });

  it('retries a concurrent administrator save without erasing a freshly persisted binding', async () => {
    const repo = repository(); const config = await configured(repo, { allowedUserNames: ['成员'] });
    const entered = deferred(), release = deferred(); let calls = 0;
    const agents = { get: async () => { if (++calls === 1) { entered.resolve(); await release.promise; } return { id: 'codex' }; } } as any;
    const saving = saveLarkConfig(repo, agents, { originalAppId: config.appId, defaultAgentId: 'codex', traceLimit: 75, allowedUserNames: ['成员'] });
    await entered.promise;
    await resolveLarkAccessConfig(config, { resolveChatUsersByNames: async () => [member('ou_original')] }, 'user', repo);
    release.resolve(); await saving;
    expect(await readLarkConfig(repo, config.appId)).toMatchObject({ allowedUsers: [member('ou_original')], allowedUserNames: [], traceLimit: 75 });
    expect(calls).toBe(2);
  });

  it('does not authorize when the binding cannot be persisted', async () => {
    const repo = repository(); const config = await configured(repo, { allowedUserNames: ['成员'] });
    const broken = { ...repo, compareAndSet: async () => { throw new Error('disk full'); } };
    await expect(resolveLarkAccessConfig(config, { resolveChatUsersByNames: async () => [member('ou_original')] }, 'user', broken)).rejects.toThrow('disk full');
    expect((await readLarkConfig(repo, config.appId))?.allowedUserNames).toEqual(['成员']);
  });
});

describe('operator access policy', () => {
  const open = (file: string, methods: Record<string, unknown> = {}) => ({ getUserEmails: async () => [] as string[], resolveChatUsersByNames: async () => [] as Array<{ openId: string; name: string }>, ...methods });

  it('allows everyone when no list is configured', async () => {
    const repo = repository(); const config = await configured(repo);
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_any', service: open(':memory:'), repository: repo })).toBe(true);
  });

  it('matches allowedUsers by open id and rejects strangers', async () => {
    const repo = repository(); const config = await configured(repo, { allowedUsers: [{ openId: 'ou_member', name: '成员' }] });
    const service = open(':memory:');
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_member', service, repository: repo })).toBe(true);
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_stranger', service, repository: repo })).toBe(false);
    expect(await isLarkOperatorAllowed({ config, service, repository: repo })).toBe(false);
  });

  it('resolves an email-only allow list instead of denying everyone', async () => {
    const repo = repository(); const config = await configured(repo, { allowedEmails: ['member@example.com'] });
    // 仅邮箱白名单时旧实现只看 allowedUsers，把所有人都拒绝；这是权限逻辑分叉。
    const service = open(':memory:', { getUserEmails: async (openId: string) => openId === 'ou_member' ? ['member@example.com'] : ['other@example.com'] });
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_member', service, repository: repo })).toBe(true);
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_other', service, repository: repo })).toBe(false);
  });

  it('resolves a name-only allow list through the persistent binding', async () => {
    const repo = repository(); const config = await configured(repo, { allowedUserNames: ['成员'] });
    const service = open(':memory:', { resolveChatUsersByNames: async () => [member('ou_member')] });
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_member', service, repository: repo })).toBe(true);
    expect((await readLarkConfig(repo, config.appId))?.allowedUsers).toEqual([member('ou_member')]);
  });

  it('honours allowedBots and peerBotsAllowed for directory-less bot operators', async () => {
    // allowedBots 单独存在时不限制人类名单（与消息入口一致），必须叠加一个受限名单才会走到 230001 分支。
    const repo = repository(); const config = await configured(repo, { allowedUsers: [member('ou_member')], allowedBots: [member('ou_bot', '机器人')], peerBotsAllowed: false });
    const service = open(':memory:', { getUserEmails: async () => { throw new LarkServiceError('LARK_OPENAPI_ERROR', 'not in contacts', 502, { upstreamCode: 230001 }); } });
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_bot', service, repository: repo })).toBe(true);
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_peer', service, repository: repo })).toBe(false);
  });

  it('fails closed for a human missing from the directory even when peer bots are allowed', async () => {
    const repo = repository();
    const config = await configured(repo, { allowedUsers: [member('ou_member')], peerBotsAllowed: true });
    const service = open(':memory:', { getUserEmails: async () => { throw new LarkServiceError('LARK_OPENAPI_ERROR', 'not in contacts', 502, { upstreamCode: 230001 }); } });
    // 230001 在旧实现里直接返回 peerBotsAllowed=true，会把“不在通讯录可见范围的人类”当成 peer bot 放行。
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_human', operatorType: 'user', service, repository: repo })).toBe(false);
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_unknown', operatorType: 'unknown', service, repository: repo })).toBe(false);
    // 明确是机器人时才走 peerBotsAllowed。
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_peer_bot', operatorType: 'bot', service, repository: repo })).toBe(true);
  });

  it('fails closed when operator_type is missing: call sites must declare how the operator was identified', async () => {
    const repo = repository();
    const config = await configured(repo, { allowedUsers: [member('ou_member')], peerBotsAllowed: true });
    const service = open(':memory:', { getUserEmails: async () => { throw new LarkServiceError('LARK_OPENAPI_ERROR', 'not in contacts', 502, { upstreamCode: 230001 }); } });
    // 共享判定层不再有“没传 operator_type 就按 peer bot 放行”的默认分支。
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_card_actor', service, repository: repo })).toBe(false);
  });

  it('refuses user_id/union_id identities under a restricted allow list instead of guessing', async () => {
    const repo = repository();
    const config = await configured(repo, { allowedUsers: [member('ou_member')] });
    const emails = vi.fn(async () => ['member@example.com']);
    const service = open(':memory:', { getUserEmails: emails });
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: '12345', operatorType: 'user', operatorIdentity: 'user_id', service, repository: repo })).toBe(false);
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: '12345', operatorType: 'user', operatorIdentity: 'union_id', service, repository: repo })).toBe(false);
    expect(emails).not.toHaveBeenCalled();
    // 事件只有 open_id 时才正常匹配。
    expect(await isLarkOperatorAllowed({ config, operatorOpenId: 'ou_member', operatorType: 'user', operatorIdentity: 'open_id', service, repository: repo })).toBe(true);
  });
});

describe('partial fault tolerance, direct open_id & fail-closed boundaries (#190)', () => {
  it('keeps matched members authorized when another entry is missing or ambiguous, logs structured warning, and rejects strangers', async () => {
    const repo = repository();
    const config = await configured(repo, { allowedUserNames: ['张三', 'alice.smith', '张伟'] });
    const service = createLarkCardService({}, fetch, { appId: config.appId, appSecret: config.appSecret });
    vi.spyOn(service, 'listChats').mockResolvedValue({
      items: [{ chatId: 'oc_1', name: '研发群', external: false }, { chatId: 'oc_2', name: '产品群', external: false }],
      hasMore: false
    });
    vi.spyOn(service, 'listChatMembers').mockImplementation(async ({ chatId }) => ({
      items: chatId === 'oc_1'
        ? [{ memberId: 'ou_zhangsan', openId: 'ou_zhangsan', memberType: 'user', name: '张三' }, { memberId: 'ou_zw1', openId: 'ou_zw1', memberType: 'user', name: '张伟' }]
        : [{ memberId: 'ou_zw2', openId: 'ou_zw2', memberType: 'user', name: '张伟' }],
      hasMore: false,
      securityLimited: false
    }));
    const log = { warn: vi.fn() };

    const resolved = await resolveLarkAccessConfig(config, service, 'user', repo, { actorOpenId: 'ou_zhangsan', log });
    expect(resolved.allowedUsers).toEqual([{ openId: 'ou_zhangsan', name: '张三' }]);
    // 异常条目保留在 pending 中以便管理员可见，且绝不自动放行任何同名候选
    expect(resolved.allowedUserNames).toEqual(['alice.smith', '张伟']);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'lark_allowlist_partial_unresolved',
        missing: ['alice.smith'],
        ambiguous: [{ name: '张伟', candidateCount: 2 }],
        scannedChats: 2,
        scannedMembers: 3
      }),
      expect.any(String)
    );

    // 已匹配成员与未授权成员的权限判定（重名候选 ou_zw1/ou_zw2 也严格拒绝）
    const persisted = (await readLarkConfig(repo, config.appId))!;
    expect(persisted.allowedUsers).toEqual([{ openId: 'ou_zhangsan', name: '张三' }]);
    expect(persisted.allowedUserNames).toEqual(['alice.smith', '张伟']);
    const getUserEmails = vi.fn(async () => [] as string[]);
    const operatorService = Object.assign(service, { getUserEmails });
    expect(await isLarkOperatorAllowed({ config: persisted, operatorOpenId: 'ou_zhangsan', operatorType: 'user', operatorIdentity: 'open_id', service: operatorService, repository: repo, log })).toBe(true);
    expect(await isLarkOperatorAllowed({ config: persisted, operatorOpenId: 'ou_zw1', operatorType: 'user', operatorIdentity: 'open_id', service: operatorService, repository: repo, log })).toBe(false);
    expect(await isLarkOperatorAllowed({ config: persisted, operatorOpenId: 'ou_stranger', operatorType: 'user', operatorIdentity: 'open_id', service: operatorService, repository: repo, log })).toBe(false);
  });

  it('fast-paths direct ou_* members without scanning groups even if another pending name is broken', async () => {
    const repo = repository();
    const config = await configured(repo, { allowedUserNames: ['ou_direct_admin', 'alice.smith'] });
    expect(config.allowedUsers).toEqual([{ openId: 'ou_direct_admin', name: 'ou_direct_admin' }]);
    expect(config.allowedUserNames).toEqual(['alice.smith']);

    const service = createLarkCardService({}, fetch, { appId: config.appId, appSecret: config.appSecret });
    const listChats = vi.spyOn(service, 'listChats').mockResolvedValue({ items: [], hasMore: false });
    const log = { warn: vi.fn() };

    // 1. 直填 open_id 本人发起消息：直接命中既有绑定，跳过对 alice.smith 的重复扫群
    const forDirect = await resolveLarkAccessConfig(config, service, 'user', repo, { actorOpenId: 'ou_direct_admin', log });
    expect(forDirect.allowedUsers).toEqual([{ openId: 'ou_direct_admin', name: 'ou_direct_admin' }]);
    expect(listChats).not.toHaveBeenCalled();

    // 2. 陌生人发起消息：虽会尝试解析 alice.smith，但因存在有效直填成员不会抛异常阻断，最终仍按不在名单拒绝
    const forStranger = await resolveLarkAccessConfig(config, service, 'user', repo, { actorOpenId: 'ou_stranger', log });
    expect(forStranger.allowedUsers).toEqual([{ openId: 'ou_direct_admin', name: 'ou_direct_admin' }]);
    expect(listChats).toHaveBeenCalledOnce();
  });

  it('fails closed when ALL entries in a restricted user allowlist fail to resolve', async () => {
    const repo = repository();
    const config = await configured(repo, { allowedUserNames: ['alice.smith'] });
    const service = createLarkCardService({}, fetch, { appId: config.appId, appSecret: config.appSecret });
    vi.spyOn(service, 'listChats').mockResolvedValue({ items: [{ chatId: 'oc_1', name: '研发群', external: false }], hasMore: false });
    vi.spyOn(service, 'listChatMembers').mockResolvedValue({ items: [{ memberId: 'ou_other', openId: 'ou_other', memberType: 'user', name: '李四' }], hasMore: false, securityLimited: false });
    const log = { warn: vi.fn() };

    await expect(resolveLarkAccessConfig(config, service, 'user', repo, { actorOpenId: 'ou_other', log })).rejects.toMatchObject({
      code: 'LARK_USER_NAME_NOT_FOUND',
      statusCode: 409,
      details: expect.objectContaining({ missing: ['alice.smith'], scannedChats: 1, scannedMembers: 1 })
    });
    expect(await readLarkConfig(repo, config.appId)).toMatchObject({ allowedUsers: [], allowedUserNames: ['alice.smith'] });
  });

  it('keeps high-risk allowlist fail-closed without blocking normal chat when all high-risk names fail, and supports partial high-risk matches', async () => {
    const repo = repository();
    const config = await configured(repo, {
      allowedUsers: [{ openId: 'ou_regular', name: '普通成员' }],
      gateEnabled: true,
      highRiskAllowedUserNames: ['不存在的管理员']
    });
    const service = createLarkCardService({}, fetch, { appId: config.appId, appSecret: config.appSecret });
    vi.spyOn(service, 'listChats').mockResolvedValue({ items: [{ chatId: 'oc_1', name: '研发群', external: false }], hasMore: false });
    vi.spyOn(service, 'listChatMembers').mockResolvedValue({ items: [{ memberId: 'ou_regular', openId: 'ou_regular', memberType: 'user', name: '普通成员' }], hasMore: false, securityLimited: false });
    const log = { warn: vi.fn() };

    // 不阻断普通对话，但 highRiskAllowedUserNames 保持非空以令高危门禁严格 fail-closed
    const resolved = await resolveLarkAccessConfig(config, service, 'user', repo, { actorOpenId: 'ou_regular', log });
    expect(resolved.highRiskAllowedUsers).toEqual([]);
    expect(resolved.highRiskAllowedUserNames).toEqual(['不存在的管理员']);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'lark_allowlist_partial_unresolved', listKey: 'highRiskAllowedUserNames' }), expect.any(String));
  });

  it('clearly distinguishes OpenAPI permission failures from successfully fetched name-not-found / ambiguous failures', () => {
    const notFoundInGroups = formatLarkAllowlistFailureMessage(
      new LarkServiceError('LARK_USER_NAME_NOT_FOUND', '已在 2 个群中查找，找不到成员：alice.smith', 409, { scannedChats: 2, scannedMembers: 15 }),
      'cli_demo'
    );
    expect(notFoundInGroups.title).toBe('白名单成员未找到');
    expect(notFoundInGroups.markdown).toContain('并非飞书接口权限问题');
    expect(notFoundInGroups.markdown).not.toContain('im:chat.members:read');

    const noGroups = formatLarkAllowlistFailureMessage(
      new LarkServiceError('LARK_USER_NAME_NOT_FOUND', '机器人尚未加入任何群聊，无法按姓名找到成员：张三', 409, { scannedChats: 0, scannedMembers: 0 }),
      'cli_demo'
    );
    expect(noGroups.markdown).toContain('尚未加入任何群聊');
    expect(noGroups.markdown).toContain('ou_');

    const ambiguous = formatLarkAllowlistFailureMessage(
      new LarkServiceError('LARK_USER_NAME_AMBIGUOUS', '以下姓名对应多个不同成员，无法安全选择：张伟', 409, { scannedChats: 2, scannedMembers: 10 }),
      'cli_demo'
    );
    expect(ambiguous.title).toBe('白名单存在重名成员');
    expect(ambiguous.markdown).toContain('并非权限问题');
    expect(ambiguous.markdown).toContain('ou_');

    const permError = formatLarkAllowlistFailureMessage(
      new LarkServiceError('LARK_OPENAPI_ERROR', 'Lark OpenAPI request failed: no permission (code: 99991672)', 502, { upstreamCode: 99991672, httpStatus: 403 }),
      'cli_demo'
    );
    expect(permError.title).toBe('白名单读取权限不足');
    expect(permError.markdown).toContain('im:chat:read');
    expect(permError.markdown).toContain('https://open.larkoffice.com/app/cli_demo/auth');
  });
});
