import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigRepository } from '@agent-dock/agent-dock-shared';
import {
  applyReactionTriggerToBots,
  defaultLarkBotReactionTriggerConfig,
  larkBotsConfigKey,
  larkReactionTriggerMigrationKey,
  migrateLarkReactionTriggerConfig,
  normalizeLarkBotReactionTriggerConfig,
  readLarkConfigs,
  readLarkReactionTriggerMigrationState,
  readReactionTriggerAuditLog,
  resolveEffectiveBotReactionTriggerConfig,
  saveLarkConfig,
  updateBotReactionTrigger,
  validateLarkBotReactionTriggerConfigInput,
  type StoredLarkConfig
} from './config.js';
import {
  buildReactionTriggerConfigCard,
  executeLarkReactionTriggerCommand,
  handleLarkReactionTriggerCardAction,
  parseLarkReactionTriggerCommand,
  verifyLarkReactionTriggerAdmin
} from './reaction-trigger-command.js';
import { registerLarkRoutes } from './routes.js';
import type { LarkListenerPool, LarkReactionEvent } from './listener.js';
import { LarkAvatarStore } from '../lark-avatar/store.js';
import { LarkAvatarService, type LarkAvatarMainSession, type LarkAvatarRuntime, type LarkReactionPort } from '../lark-avatar/service.js';

function createCasConfigRepo(initial: Record<string, string> = {}): ConfigRepository & {
  data: Map<string, string>;
  casFailuresRemaining: number;
} {
  const data = new Map<string, string>(Object.entries(initial));
  const repo = {
    data,
    casFailuresRemaining: 0,
    async get(key: string) {
      return data.get(key);
    },
    async set(key: string, value: string) {
      data.set(key, value);
    },
    async compareAndSet(key: string, expected: string | undefined, value: string) {
      if (repo.casFailuresRemaining > 0) {
        repo.casFailuresRemaining -= 1;
        return false;
      }
      const current = data.get(key);
      if (current !== expected) return false;
      data.set(key, value);
      return true;
    }
  };
  return repo;
}

const makeBot = (overrides: Partial<StoredLarkConfig> = {}): StoredLarkConfig => ({
  appId: 'cli_bot_a',
  appSecret: 'sec_a',
  name: '小A同学',
  defaultAgentId: 'codex',
  workspace: '/tmp/ws-a',
  preInjectPrompt: '',
  listening: true,
  groupToolsEnabled: true,
  groupToolsAllowSend: true,
  groupSessionScope: 'chat',
  pushIntervalMs: 1_000,
  hideTraceOnComplete: true,
  quietReply: false,
  reactionResponseEnabled: true,
  allowedUsers: [{ openId: 'ou_member', name: '普通成员' }],
  allowedEmails: [],
  allowedBots: [],
  peerBotsAllowed: true,
  highRiskAllowedUsers: [],
  highRiskAllowedEmails: [],
  highRiskPattern: 'sudo',
  gateEnabled: false,
  softGateEnabled: false,
  hardGateEnabled: false,
  hookTrustConfirmed: false,
  ...overrides
});

describe('Issue #159: bot-dimension reactionTrigger normalization, migration & batch updates', () => {
  it('normalizes and strictly validates per-bot reactionTrigger inputs', () => {
    const validated = validateLarkBotReactionTriggerConfigInput({
      enabled: true,
      emojis: ['❤️', ':done:', 'fire', 'HEART', 'OK'],
      route: 'independent',
      replyEnabled: true,
      replyMode: 'thread',
      ignoreBots: false,
      targetScope: 'own_bot_messages',
      directed: false,
      multiBotMode: 'first',
      sessionScope: 'thread'
    });
    expect(validated).toEqual({
      enabled: true,
      emojis: ['HEART', 'DONE', 'Fire', 'OK'],
      route: 'independent',
      replyEnabled: true,
      replyMode: 'thread',
      ignoreBots: false,
      targetScope: 'own_bot_messages',
      directed: false,
      multiBotMode: 'first',
      sessionScope: 'thread'
    });

    // 兼容历史 private_chat 路由平滑降级为 main
    expect(
      normalizeLarkBotReactionTriggerConfig({ route: 'private_chat' as never }).route
    ).toBe('main');

    // 超出 10 个表情 / 非法表情 / 非法路由报 400
    expect(() =>
      validateLarkBotReactionTriggerConfigInput({
        emojis: ['OK', 'DONE', 'HEART', 'THUMBSUP', 'SMILE', 'LAUGH', 'Fire', 'PARTY', 'GLANCE', 'CLAP', 'Pin']
      })
    ).toThrow(/最多配置 10 个/);
    expect(() =>
      validateLarkBotReactionTriggerConfigInput({ emojis: ['invalid emoji!'] })
    ).toThrow(/飞书表情代码/);
    expect(() =>
      validateLarkBotReactionTriggerConfigInput({ route: 'bogus' as never })
    ).toThrow(/默认路由/);
  });

  it('migrates legacy global Avatar reactionTrigger with explicit botAppIds idempotently via CAS', async () => {
    const botA = makeBot({ appId: 'cli_xiao_a', name: '小A同学', listening: true });
    const botB = makeBot({ appId: 'cli_bot_b', name: '研发助手', listening: true });
    const repo = createCasConfigRepo({ [larkBotsConfigKey]: JSON.stringify([botA, botB]) });

    const legacy = {
      reactionTriggerEnabled: true,
      reactionTriggerEmoji: 'HEART',
      reactionTriggerEmojis: ['HEART'],
      reactionTriggerRoute: 'main' as const,
      reactionTriggerIgnoreBots: true,
      reactionTriggerBotAppIds: ['cli_xiao_a'],
      reactionTriggerTargetScope: 'all_messages' as const,
      reactionTriggerDirected: true,
      reactionTriggerMultiBotMode: 'ask' as const,
      reactionSessionScope: 'chat' as const,
      reactionReplyEnabled: true,
      reactionReplyMode: 'reply' as const
    };

    // 模拟首次 CAS 碰撞，验证重试后正常完成
    repo.casFailuresRemaining = 1;
    const first = await migrateLarkReactionTriggerConfig(repo, legacy, { now: () => '2026-12-22T12:00:00.000Z' });
    expect(first).toEqual({
      migrated: true,
      alreadyMigrated: false,
      migratedAppIds: ['cli_xiao_a'],
      migratedNames: ['小A同学']
    });

    const afterFirst = await readLarkConfigs(repo);
    const savedA = afterFirst.find(b => b.appId === 'cli_xiao_a')!;
    const savedB = afterFirst.find(b => b.appId === 'cli_bot_b')!;
    expect(savedA.reactionTrigger).toMatchObject({
      enabled: true,
      emojis: ['HEART'],
      route: 'main',
      replyEnabled: true,
      replyMode: 'reply'
    });
    expect(savedA.reactionTriggerMigratedAt).toBe('2026-12-22T12:00:00.000Z');
    // 未绑定的 B 不受影响
    expect(savedB.reactionTrigger).toBeUndefined();

    // 迁移标记版本为 1
    const marker = await readLarkReactionTriggerMigrationState(repo);
    expect(marker).toMatchObject({
      version: 1,
      migratedAppIds: ['cli_xiao_a'],
      legacyEnabled: true,
      legacyEmojis: ['HEART']
    });

    // 用户手动关闭 A 后再次重启迁移：幂等不覆盖
    await updateBotReactionTrigger(repo, 'cli_xiao_a', { enabled: false }, { migrationCompleted: true });
    const second = await migrateLarkReactionTriggerConfig(repo, legacy);
    expect(second.migrated).toBe(false);
    expect(second.alreadyMigrated).toBe(true);
    const afterSecond = await readLarkConfigs(repo);
    expect(afterSecond.find(b => b.appId === 'cli_xiao_a')?.reactionTrigger?.enabled).toBe(false);
  });

  it('migrates legacy auto-all (empty botAppIds) only to listening bots and supports one-version read fallback', async () => {
    const listeningBot = makeBot({ appId: 'cli_on', name: '在线机器人', listening: true });
    const offlineBot = makeBot({ appId: 'cli_off', name: '离线机器人', listening: false });
    const repo = createCasConfigRepo({ [larkBotsConfigKey]: JSON.stringify([listeningBot, offlineBot]) });

    const legacy = {
      reactionTriggerEnabled: true,
      reactionTriggerEmojis: ['OK', 'DONE'],
      reactionTriggerRoute: 'independent' as const,
      reactionTriggerBotAppIds: [],
      reactionReplyEnabled: true,
      reactionReplyMode: 'thread' as const
    };

    // 迁移前单版本回退：listeningBot 命中 legacy_fallback，offlineBot 回退 default(关闭)
    expect(resolveEffectiveBotReactionTriggerConfig(listeningBot, legacy, { migrationCompleted: false })).toMatchObject({
      source: 'legacy_fallback',
      config: { enabled: true, emojis: ['OK', 'DONE'], route: 'independent', replyEnabled: true, replyMode: 'thread' }
    });
    expect(resolveEffectiveBotReactionTriggerConfig(offlineBot, legacy, { migrationCompleted: false })).toMatchObject({
      source: 'default',
      config: { enabled: false }
    });

    const result = await migrateLarkReactionTriggerConfig(repo, legacy);
    expect(result.migrated).toBe(true);
    expect(result.migratedAppIds).toEqual(['cli_on']);

    const bots = await readLarkConfigs(repo);
    expect(bots.find(b => b.appId === 'cli_on')?.reactionTrigger?.emojis).toEqual(['OK', 'DONE']);
    expect(bots.find(b => b.appId === 'cli_off')?.reactionTrigger).toBeUndefined();
    // 迁移完成后，未配置 reactionTrigger 的机器人不再回退旧全局
    expect(resolveEffectiveBotReactionTriggerConfig(bots.find(b => b.appId === 'cli_off')!, legacy, { migrationCompleted: true })).toEqual({
      source: 'default',
      config: defaultLarkBotReactionTriggerConfig
    });
  });

  it('keeps concurrent multi-instance migrations atomic and idempotent', async () => {
    const botA = makeBot({ appId: 'cli_a', listening: true });
    const repo = createCasConfigRepo({ [larkBotsConfigKey]: JSON.stringify([botA]) });
    const legacy = { reactionTriggerEnabled: true, reactionTriggerEmojis: ['HEART'], reactionTriggerBotAppIds: ['cli_a'] };

    const [r1, r2] = await Promise.all([
      migrateLarkReactionTriggerConfig(repo, legacy),
      migrateLarkReactionTriggerConfig(repo, legacy)
    ]);
    // 恰好只有一个实例完成迁移，另一个感知到 alreadyMigrated
    expect([r1.migrated, r2.migrated].filter(Boolean)).toHaveLength(1);
    expect(repo.data.has(larkReactionTriggerMigrationKey)).toBe(true);
    const configs = await readLarkConfigs(repo);
    expect(configs[0]?.reactionTrigger?.emojis).toEqual(['HEART']);
  });

  it('isolates edits between Bot A and Bot B and supports batch apply-all', async () => {
    const botA = makeBot({ appId: 'cli_a', name: 'Bot A' });
    const botB = makeBot({ appId: 'cli_b', name: 'Bot B' });
    const repo = createCasConfigRepo({ [larkBotsConfigKey]: JSON.stringify([botA, botB]) });

    await updateBotReactionTrigger(repo, 'cli_a', {
      enabled: true,
      emojis: ['HEART'],
      route: 'ask',
      replyEnabled: true
    });
    const afterA = await readLarkConfigs(repo);
    expect(afterA.find(b => b.appId === 'cli_a')?.reactionTrigger).toMatchObject({
      enabled: true,
      emojis: ['HEART'],
      route: 'ask',
      replyEnabled: true
    });
    expect(afterA.find(b => b.appId === 'cli_b')?.reactionTrigger).toBeUndefined();

    // 批量应用 A 的配置到全部机器人
    const applied = await applyReactionTriggerToBots(repo, { sourceAppId: 'cli_a' });
    expect(applied.updatedAppIds).toEqual(['cli_a', 'cli_b']);
    const afterAll = await readLarkConfigs(repo);
    expect(afterAll.find(b => b.appId === 'cli_b')?.reactionTrigger).toMatchObject({
      enabled: true,
      emojis: ['HEART'],
      route: 'ask',
      replyEnabled: true
    });

    // 普通 saveLarkConfig 不传 reactionTrigger 时应完整保留已有 reactionTrigger
    await saveLarkConfig(repo, undefined, { originalAppId: 'cli_a', quietReply: true });
    const afterNormalSave = await readLarkConfigs(repo);
    expect(afterNormalSave.find(b => b.appId === 'cli_a')?.reactionTrigger?.emojis).toEqual(['HEART']);
  });
});

describe('Issue #159: in-Lark command parser, admin authorization, interactive card & audit log', () => {
  it('parses Chinese and English /reaction commands without false positives', () => {
    expect(parseLarkReactionTriggerCommand('普通聊天内容 /reaction on')).toBeUndefined();
    expect(parseLarkReactionTriggerCommand('/reaction')).toEqual({ kind: 'status' });
    expect(parseLarkReactionTriggerCommand('/表情触发 状态')).toEqual({ kind: 'status' });
    expect(parseLarkReactionTriggerCommand('/reaction on')).toEqual({ kind: 'toggle', enabled: true });
    expect(parseLarkReactionTriggerCommand('/表情触发 关闭')).toEqual({ kind: 'toggle', enabled: false });
    expect(parseLarkReactionTriggerCommand('/reaction emoji add HEART 👍')).toEqual({
      kind: 'emoji_add',
      emojis: ['HEART', '👍']
    });
    expect(parseLarkReactionTriggerCommand('/reaction emoji remove OK')).toEqual({
      kind: 'emoji_remove',
      emojis: ['OK']
    });
    expect(parseLarkReactionTriggerCommand('/reaction emoji set OK,DONE')).toEqual({
      kind: 'emoji_set',
      emojis: ['OK', 'DONE']
    });
    expect(parseLarkReactionTriggerCommand('/reaction emoji clear')).toEqual({ kind: 'emoji_clear' });
    expect(parseLarkReactionTriggerCommand('/reaction route ask')).toEqual({ kind: 'route', route: 'ask' });
    expect(parseLarkReactionTriggerCommand('/reaction 路由 独立轮次')).toEqual({ kind: 'route', route: 'independent' });
    expect(parseLarkReactionTriggerCommand('/reaction reply on thread')).toEqual({
      kind: 'reply',
      enabled: true,
      replyMode: 'thread'
    });
    expect(parseLarkReactionTriggerCommand('/reaction reply off')).toEqual({ kind: 'reply', enabled: false });
    expect(parseLarkReactionTriggerCommand('/emoji-trigger help')).toEqual({ kind: 'help' });
  });

  it('enforces admin-only auth (projectOwnerOpenId / highRisk allowlist / app creator) and rejects regular members', async () => {
    const config = makeBot({
      appId: 'cli_auth',
      projectOwnerOpenId: 'ou_proj_owner',
      allowedUsers: [{ openId: 'ou_regular_member', name: '普通白名单成员' }],
      highRiskAllowedUsers: [{ openId: 'ou_hr_admin', name: '高权限管理员' }],
      highRiskAllowedEmails: ['boss@example.com']
    });

    // 1. projectOwnerOpenId 通过
    expect(await verifyLarkReactionTriggerAdmin({
      config,
      operatorOpenId: 'ou_proj_owner'
    })).toEqual({ ok: true, role: 'project_owner', operatorOpenId: 'ou_proj_owner' });

    // 2. highRiskAllowedUsers 通过
    expect(await verifyLarkReactionTriggerAdmin({
      config,
      operatorOpenId: 'ou_hr_admin'
    })).toEqual({ ok: true, role: 'high_risk_admin', operatorOpenId: 'ou_hr_admin' });

    // 3. highRiskAllowedEmails 通过
    expect(await verifyLarkReactionTriggerAdmin({
      config,
      operatorOpenId: 'ou_boss',
      service: { getUserEmails: async () => ['boss@example.com'] }
    })).toEqual({ ok: true, role: 'high_risk_admin', operatorOpenId: 'ou_boss' });

    // 4. 应用创建者（getAppOwner）通过
    expect(await verifyLarkReactionTriggerAdmin({
      config: makeBot({ appId: 'cli_creator' }),
      operatorOpenId: 'ou_app_creator',
      service: { getAppOwner: async () => ({ openId: 'ou_app_creator' }) }
    })).toEqual({ ok: true, role: 'app_owner', operatorOpenId: 'ou_app_creator' });

    // 5. 普通成员（即使在 allowedUsers 白名单里）被拒绝
    const regularDenied = await verifyLarkReactionTriggerAdmin({
      config,
      operatorOpenId: 'ou_regular_member',
      service: {
        getUserEmails: async () => ['member@example.com'],
        getAppOwner: async () => ({ openId: 'ou_app_creator' })
      }
    });
    expect(regularDenied.ok).toBe(false);
    if (!regularDenied.ok) expect(regularDenied.reason).toContain('无权修改表情触发配置');

    // 6. 机器人自身 / 无法识别管理员身份时严格 fail-closed
    expect((await verifyLarkReactionTriggerAdmin({
      config,
      operatorOpenId: 'ou_proj_owner',
      botSender: true
    })).ok).toBe(false);
    expect((await verifyLarkReactionTriggerAdmin({
      config: makeBot({ appId: 'cli_no_owner' }),
      operatorOpenId: 'ou_anyone',
      service: { getAppOwner: async () => ({}) }
    })).ok).toBe(false);
  });

  it('executes all 4 high-frequency operations via commands & card callbacks with audit logging and non-admin denial', async () => {
    const bot = makeBot({
      appId: 'cli_cmd',
      name: '小A同学',
      projectOwnerOpenId: 'ou_admin',
      allowedUsers: [{ openId: 'ou_member', name: '普通成员' }]
    });
    const repo = createCasConfigRepo({ [larkBotsConfigKey]: JSON.stringify([bot]) });

    // 普通成员发送修改命令 → 被拒绝 + 写审计日志 + 配置未变
    const deniedCmd = await executeLarkReactionTriggerCommand({
      command: parseLarkReactionTriggerCommand('/reaction on')!,
      config: bot,
      chatId: 'oc_grp_1',
      operatorOpenId: 'ou_member',
      repository: repo
    });
    expect(deniedCmd.ok).toBe(false);
    expect(deniedCmd.mutated).toBe(false);
    expect(JSON.stringify(deniedCmd.card)).toContain('无权修改');
    expect((await readLarkConfigs(repo))[0]?.reactionTrigger).toBeUndefined();

    // 普通成员点击卡片按钮 → 被拒绝 + 写审计日志
    const deniedCard = await handleLarkReactionTriggerCardAction({
      value: { action: 'reaction_trigger_toggle', app_id: 'cli_cmd', enabled: true },
      operatorOpenId: 'ou_member',
      config: bot,
      chatId: 'oc_grp_1',
      repository: repo
    });
    expect(deniedCard).toMatchObject({ type: 'warning' });
    expect(deniedCard?.content).toContain('无权修改');

    // 管理员用指令完成 4 项高频操作：开启 + 添加 emoji + 切换路由 + 开启回发
    const onRes = await executeLarkReactionTriggerCommand({
      command: parseLarkReactionTriggerCommand('/reaction on')!,
      config: bot,
      chatId: 'oc_grp_1',
      operatorOpenId: 'ou_admin',
      repository: repo
    });
    expect(onRes.ok).toBe(true);
    expect(onRes.mutated).toBe(true);

    const emojiRes = await executeLarkReactionTriggerCommand({
      command: parseLarkReactionTriggerCommand('/reaction emoji add ❤️ Fire')!,
      config: (await readLarkConfigs(repo))[0]!,
      chatId: 'oc_grp_1',
      operatorOpenId: 'ou_admin',
      repository: repo
    });
    expect(emojiRes.ok).toBe(true);

    const routeRes = await executeLarkReactionTriggerCommand({
      command: parseLarkReactionTriggerCommand('/reaction route independent')!,
      config: (await readLarkConfigs(repo))[0]!,
      chatId: 'oc_grp_1',
      operatorOpenId: 'ou_admin',
      repository: repo
    });
    expect(routeRes.ok).toBe(true);

    const replyRes = await executeLarkReactionTriggerCommand({
      command: parseLarkReactionTriggerCommand('/reaction reply on')!,
      config: (await readLarkConfigs(repo))[0]!,
      chatId: 'oc_grp_1',
      operatorOpenId: 'ou_admin',
      repository: repo
    });
    expect(replyRes.ok).toBe(true);

    expect((await readLarkConfigs(repo))[0]?.reactionTrigger).toMatchObject({
      enabled: true,
      emojis: ['OK', 'HEART', 'Fire'],
      route: 'independent',
      replyEnabled: true
    });

    // 管理员点击卡片按钮：移除 OK、切换路由为 ask、关闭回发、添加表单自定义表情
    const toggleEmojiCard = await handleLarkReactionTriggerCardAction({
      value: { action: 'reaction_trigger_emoji_toggle', app_id: 'cli_cmd', emoji: 'OK' },
      operatorOpenId: 'ou_admin',
      config: (await readLarkConfigs(repo))[0]!,
      chatId: 'oc_grp_1',
      repository: repo
    });
    expect(toggleEmojiCard?.type).toBe('success');
    expect(toggleEmojiCard?.card).toBeDefined();

    const addFormCard = await handleLarkReactionTriggerCardAction({
      value: { action: 'reaction_trigger_emoji_add', app_id: 'cli_cmd' },
      formValue: { emoji_input: '🎉, Pin' },
      operatorOpenId: 'ou_admin',
      config: (await readLarkConfigs(repo))[0]!,
      chatId: 'oc_grp_1',
      repository: repo
    });
    expect(addFormCard?.type).toBe('success');

    const routeCard = await handleLarkReactionTriggerCardAction({
      value: { action: 'reaction_trigger_route', app_id: 'cli_cmd', route: 'ask' },
      operatorOpenId: 'ou_admin',
      config: (await readLarkConfigs(repo))[0]!,
      chatId: 'oc_grp_1',
      repository: repo
    });
    expect(routeCard?.type).toBe('success');

    const replyCard = await handleLarkReactionTriggerCardAction({
      value: { action: 'reaction_trigger_reply_toggle', app_id: 'cli_cmd', reply_enabled: false },
      operatorOpenId: 'ou_admin',
      config: (await readLarkConfigs(repo))[0]!,
      chatId: 'oc_grp_1',
      repository: repo
    });
    expect(replyCard?.type).toBe('success');

    expect((await readLarkConfigs(repo))[0]?.reactionTrigger).toMatchObject({
      enabled: true,
      emojis: ['HEART', 'Fire', 'PARTY', 'Pin'],
      route: 'ask',
      replyEnabled: false
    });

    // 验证只读卡不包含管理员操作按钮
    const readonlyCard = buildReactionTriggerConfigCard({
      appId: 'cli_cmd',
      botName: '小A同学',
      config: (await readLarkConfigs(repo))[0]!.reactionTrigger!,
      isAdmin: false
    });
    expect(JSON.stringify(readonlyCard)).not.toContain('reaction_trigger_toggle');
    expect(JSON.stringify(readonlyCard)).toContain('只读视图');

    // 验证审计日志完整记录了拒绝与成功变更
    const audit = await readReactionTriggerAuditLog(repo, 20);
    expect(audit.some(item => item.outcome === 'denied' && item.channel === 'lark_command')).toBe(true);
    expect(audit.some(item => item.outcome === 'denied' && item.channel === 'lark_card')).toBe(true);
    expect(audit.filter(item => item.outcome === 'applied').length).toBeGreaterThanOrEqual(8);
  });
});

describe('Issue #159: multi-bot independent runtime, arbitration (#102/#103) & HTTP routes', () => {
  const stores: LarkAvatarStore[] = [];
  const services: LarkAvatarService[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const s of services.splice(0)) await s.close();
    for (const st of stores.splice(0)) st.close();
  });

  function createRuntimeHarness() {
    const mainDispatches: Array<{ prompt: string; agentPrompt: string }> = [];
    const independentStarts: Array<{ agentId: string; cwd: string; sourceId?: string }> = [];
    const independentDispatches: Array<{ sessionId: string; prompt: string }> = [];
    const sessions: Array<{ id: string; agentId: string; source?: string; sourceId?: string; state?: string }> = [];
    const subscribers = new Map<string, Set<(event: { type: string; data: unknown }) => void>>();

    const mainSession: LarkAvatarMainSession = {
      id: () => 'ses_main',
      async dispatch(input) {
        mainDispatches.push({ prompt: input.prompt, agentPrompt: input.agentPrompt });
        return { id: `task_main_${mainDispatches.length}`, status: 'completed', finalText: '主会话最终答复' };
      }
    };

    const runtime: LarkAvatarRuntime = {
      async listSessions() { return sessions; },
      async start(input) {
        const id = `ses_ind_${sessions.length + 1}`;
        independentStarts.push({ agentId: input.agentId, cwd: input.cwd, sourceId: input.sourceId });
        sessions.push({ id, agentId: input.agentId, source: input.source, sourceId: input.sourceId, state: 'idle' });
        return { id };
      },
      async dispatch(sessionId, prompt) {
        independentDispatches.push({ sessionId, prompt });
        return { id: `task_ind_${independentDispatches.length}`, status: 'completed', finalText: '独立会话最终答复' };
      },
      subscribe(sessionId, listener) {
        let set = subscribers.get(sessionId);
        if (!set) { set = new Set(); subscribers.set(sessionId, set); }
        set.add(listener as never);
        return () => set?.delete(listener as never);
      }
    };

    // 刻意不写入任何 avatar_state 行，验证机器人维度无需个人分身登录态也能独立触发！
    const store = new LarkAvatarStore(':memory:');
    stores.push(store);
    const service = new LarkAvatarService({
      store,
      runtime,
      mainSession,
      reactionArbitrationWindowMs: 20,
      log: { info() {}, warn() {}, error() {} }
    });
    services.push(service);
    return { service, mainDispatches, independentStarts, independentDispatches };
  }

  it('evaluates Bot A and Bot B independently without personal Avatar state, isolating emojis, routes, and replies', async () => {
    const { service, mainDispatches, independentStarts, independentDispatches } = createRuntimeHarness();
    const repliesA: string[] = [];
    const repliesB: string[] = [];

    const makePort = (replies: string[], msg: { messageId: string; senderId?: string; senderType?: string }): LarkReactionPort => ({
      async getMessage(id) {
        if (id !== msg.messageId) return undefined;
        return {
          messageId: msg.messageId,
          chatId: 'oc_shared_group',
          chatName: '协作群',
          chatType: 'group',
          senderId: msg.senderId ?? 'ou_human',
          senderName: '张三',
          ...(msg.senderType ? { senderType: msg.senderType } : { senderType: 'user' }),
          content: '请帮我跟进这件事',
          messageType: 'text',
          createTime: '1767225600000'
        };
      },
      async listContext() { return []; },
      async replyText(input) { replies.push(input.text); return { messageId: `om_reply_${replies.length}` }; }
    });

    const settingsA = {
      enabled: true,
      emojis: ['HEART'],
      route: 'main' as const,
      ignoreBots: true,
      targetScope: 'all_messages' as const,
      directed: true,
      multiBotMode: 'ask' as const,
      sessionScope: 'chat' as const,
      replyEnabled: true,
      replyMode: 'reply' as const
    };
    const settingsB = {
      enabled: true,
      emojis: ['Fire'],
      route: 'independent' as const,
      ignoreBots: true,
      targetScope: 'all_messages' as const,
      directed: true,
      multiBotMode: 'ask' as const,
      sessionScope: 'chat' as const,
      replyEnabled: false,
      replyMode: 'reply' as const
    };

    // 事件 1：用户贴 HEART → A 命中主会话并回发飞书；B 按 emoji_mismatch 忽略
    const evHeart: LarkReactionEvent = {
      messageId: 'om_m1',
      emojiType: 'HEART',
      operatorId: 'ou_alice',
      operatorType: 'user',
      operatorIdentity: 'open_id',
      actionTime: '1001'
    };
    const [resA1, resB1] = await Promise.all([
      service.handleReaction(evHeart, makePort(repliesA, { messageId: 'om_m1' }), {
        appId: 'cli_a',
        botName: '小A',
        eligibleBotAppIds: ['cli_a'],
        botSettings: settingsA,
        botRuntime: { agentId: 'claude', workspace: '/tmp/ws-a' },
        sourceMode: 'bot'
      }),
      service.handleReaction(evHeart, makePort(repliesB, { messageId: 'om_m1' }), {
        appId: 'cli_b',
        botName: '小B',
        eligibleBotAppIds: ['cli_a'],
        botSettings: settingsB,
        botRuntime: { agentId: 'codex', workspace: '/tmp/ws-b' },
        sourceMode: 'bot'
      })
    ]);
    expect(resA1).toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_main' });
    expect(resB1).toMatchObject({ ok: false, action: 'ignore', reason: 'emoji_mismatch' });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(mainDispatches).toHaveLength(1);
    expect(repliesA).toEqual(['主会话最终答复']);
    expect(repliesB).toEqual([]);

    // 事件 2：用户贴 Fire → B 命中独立会话（使用 B 自己的 agentId/workspace）且不回发飞书；A 忽略
    const evFire: LarkReactionEvent = {
      messageId: 'om_m2',
      emojiType: 'Fire',
      operatorId: 'ou_alice',
      operatorType: 'user',
      operatorIdentity: 'open_id',
      actionTime: '1002'
    };
    const [resA2, resB2] = await Promise.all([
      service.handleReaction(evFire, makePort(repliesA, { messageId: 'om_m2' }), {
        appId: 'cli_a',
        botName: '小A',
        eligibleBotAppIds: ['cli_b'],
        botSettings: settingsA,
        botRuntime: { agentId: 'claude', workspace: '/tmp/ws-a' },
        sourceMode: 'bot'
      }),
      service.handleReaction(evFire, makePort(repliesB, { messageId: 'om_m2' }), {
        appId: 'cli_b',
        botName: '小B',
        eligibleBotAppIds: ['cli_b'],
        botSettings: settingsB,
        botRuntime: { agentId: 'codex', workspace: '/tmp/ws-b' },
        sourceMode: 'bot'
      })
    ]);
    expect(resA2).toMatchObject({ ok: false, action: 'ignore', reason: 'emoji_mismatch' });
    expect(resB2).toMatchObject({ ok: true, action: 'trigger' });
    expect(independentStarts[0]).toEqual({
      agentId: 'codex',
      cwd: '/tmp/ws-b',
      sourceId: 'lark-reaction:cli_b:oc_shared_group'
    });
    expect(independentDispatches).toHaveLength(1);
    expect(repliesB).toEqual([]);
  });

  it('preserves #102/#103 implicit bot direction and multi-bot arbitration without duplicate dispatch', async () => {
    const { service, mainDispatches, independentStarts } = createRuntimeHarness();
    const askCards: Array<{ triggerId: string; candidates?: Array<{ appId: string; name?: string }> }> = [];

    const makePort = (msg: { messageId: string; senderId: string; senderType: string }): LarkReactionPort => ({
      async getMessage(id) {
        if (id !== msg.messageId) return undefined;
        return {
          messageId: msg.messageId,
          chatId: 'oc_multi',
          chatType: 'group',
          senderId: msg.senderId,
          senderType: msg.senderType,
          content: '测试多机器人同群',
          messageType: 'text'
        };
      },
      async listContext() { return []; },
      async sendAskCard(input) {
        askCards.push({ triggerId: input.triggerId, candidates: input.candidates });
        return { messageId: `om_card_${askCards.length}` };
      },
      async updateAskCard() {}
    });

    const common = {
      enabled: true,
      emojis: ['OK'],
      ignoreBots: true,
      targetScope: 'all_messages' as const,
      directed: true,
      sessionScope: 'chat' as const,
      replyEnabled: false,
      replyMode: 'reply' as const
    };

    // 1. 隐式定向：目标消息由 Bot B 发出 → A 按 target_not_self 忽略，B 直接执行不弹仲裁卡
    const knownBotIds = new Set(['cli_a', 'cli_b', 'ou_bot_a', 'ou_bot_b']);
    const botMsgEvent: LarkReactionEvent = {
      messageId: 'om_from_b',
      emojiType: 'OK',
      operatorId: 'ou_alice',
      operatorType: 'user',
      operatorIdentity: 'open_id',
      actionTime: '2001'
    };
    const [dirA, dirB] = await Promise.all([
      service.handleReaction(botMsgEvent, makePort({ messageId: 'om_from_b', senderId: 'cli_b', senderType: 'app' }), {
        appId: 'cli_a',
        botName: '小A',
        botOpenId: 'ou_bot_a',
        eligibleBotAppIds: ['cli_a', 'cli_b'],
        knownBotIds,
        botSettings: { ...common, route: 'main', multiBotMode: 'ask' },
        sourceMode: 'bot'
      }),
      service.handleReaction(botMsgEvent, makePort({ messageId: 'om_from_b', senderId: 'cli_b', senderType: 'app' }), {
        appId: 'cli_b',
        botName: '小B',
        botOpenId: 'ou_bot_b',
        eligibleBotAppIds: ['cli_a', 'cli_b'],
        knownBotIds,
        botSettings: { ...common, route: 'independent', multiBotMode: 'ask' },
        botRuntime: { agentId: 'codex', workspace: '/tmp/b' },
        sourceMode: 'bot'
      })
    ]);
    expect(dirA).toMatchObject({ ok: false, action: 'ignore', reason: 'target_not_self' });
    expect(dirB).toMatchObject({ ok: true, action: 'trigger' });
    expect(askCards).toHaveLength(0);
    expect(independentStarts).toHaveLength(1);

    // 2. 同群多机器人命中人类消息（multiBotMode=ask）：只发一张选机器人卡片，点击 B 后按 B 的配置执行
    const humanEvent: LarkReactionEvent = {
      messageId: 'om_human_ask',
      emojiType: 'OK',
      operatorId: 'ou_alice',
      operatorType: 'user',
      operatorIdentity: 'open_id',
      actionTime: '2002'
    };
    const humanPort = makePort({ messageId: 'om_human_ask', senderId: 'ou_human', senderType: 'user' });
    const [arbA, arbB] = await Promise.all([
      service.handleReaction(humanEvent, humanPort, {
        appId: 'cli_a',
        botName: '小A',
        eligibleBotAppIds: ['cli_a', 'cli_b'],
        botPriorityOrder: ['cli_a', 'cli_b'],
        knownBotIds,
        botSettings: { ...common, route: 'main', multiBotMode: 'ask' },
        botRuntime: { agentId: 'claude', workspace: '/tmp/a' },
        sourceMode: 'bot'
      }),
      service.handleReaction(humanEvent, humanPort, {
        appId: 'cli_b',
        botName: '小B',
        eligibleBotAppIds: ['cli_a', 'cli_b'],
        botPriorityOrder: ['cli_a', 'cli_b'],
        knownBotIds,
        botSettings: { ...common, route: 'independent', multiBotMode: 'ask' },
        botRuntime: { agentId: 'codex', workspace: '/tmp/b' },
        sourceMode: 'bot'
      })
    ]);
    expect(arbA).toMatchObject({ ok: true, action: 'awaiting_route' });
    expect(arbB).toMatchObject({ ok: false, action: 'ignore', reason: 'arbitrated_other_bot' });
    expect(askCards).toHaveLength(1);
    expect(askCards[0]?.candidates?.map(c => c.appId)).toEqual(['cli_a', 'cli_b']);

    // 选择小B独立处理 → 使用小B的 workspace 和 sourceId，绝不重复触发
    const resolved = await service.resolveReactionRoute({
      value: { action: 'avatar_reaction_route', trigger_id: askCards[0]!.triggerId, route: 'independent', app_id: 'cli_b' },
      operatorId: 'ou_alice',
      appId: 'cli_a',
      port: humanPort,
      authorize: () => true
    });
    expect(resolved).toMatchObject({ type: 'success' });
    expect(independentStarts).toHaveLength(1); // 复用同群小B独立会话
    expect(mainDispatches).toHaveLength(0);

    // 3. multiBotMode=first：确定性由首位优先级机器人承接，另一机器人忽略
    const firstEvent: LarkReactionEvent = {
      messageId: 'om_human_first',
      emojiType: 'OK',
      operatorId: 'ou_alice',
      operatorType: 'user',
      operatorIdentity: 'open_id',
      actionTime: '2003'
    };
    const firstPort = makePort({ messageId: 'om_human_first', senderId: 'ou_human', senderType: 'user' });
    const [fA, fB] = await Promise.all([
      service.handleReaction(firstEvent, firstPort, {
        appId: 'cli_a',
        botName: '小A',
        eligibleBotAppIds: ['cli_a', 'cli_b'],
        botPriorityOrder: ['cli_a', 'cli_b'],
        knownBotIds,
        botSettings: { ...common, route: 'main', multiBotMode: 'first' },
        sourceMode: 'bot'
      }),
      service.handleReaction(firstEvent, firstPort, {
        appId: 'cli_b',
        botName: '小B',
        eligibleBotAppIds: ['cli_a', 'cli_b'],
        botPriorityOrder: ['cli_a', 'cli_b'],
        knownBotIds,
        botSettings: { ...common, route: 'independent', multiBotMode: 'first' },
        sourceMode: 'bot'
      })
    ]);
    expect(fA).toMatchObject({ ok: true, action: 'trigger', sessionId: 'ses_main' });
    expect(fB).toMatchObject({ ok: false, action: 'ignore', reason: 'arbitrated_other_bot' });
    expect(mainDispatches).toHaveLength(1);
  });

  it('exposes per-bot reactionTrigger, apply-all, listener recover, and audit endpoints via registerLarkRoutes', async () => {
    const botA = makeBot({ appId: 'cli_r_a', name: '小A', listening: true, reactionResponseEnabled: true });
    const botB = makeBot({ appId: 'cli_r_b', name: '小B', listening: false, reactionResponseEnabled: false });
    const repo = createCasConfigRepo({ [larkBotsConfigKey]: JSON.stringify([botA, botB]) });

    const activeIds = new Set<string>(['cli_r_a']);
    const listener: LarkListenerPool = {
      get listening() { return activeIds.size > 0; },
      get activeAppIds() { return [...activeIds]; },
      async sync(configs) {
        activeIds.clear();
        for (const c of configs) {
          if (c.listening) activeIds.add(c.appId);
        }
      },
      stop() { activeIds.clear(); }
    };

    const { service: larkAvatar } = createRuntimeHarness();
    const app = Fastify();
    await registerLarkRoutes(app, {
      config: repo,
      listener,
      larkAvatar,
      fetcher: (async (url: string | URL) => {
        const str = String(url);
        if (str.includes('tenant_access_token')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }));
        }
        if (str.includes('/im/v1/chats')) {
          return new Response(JSON.stringify({
            code: 0,
            data: { items: [{ chat_id: 'oc_1', name: '研发群' }, { chat_id: 'oc_2', name: '运维群' }], has_more: false }
          }));
        }
        return new Response(JSON.stringify({ code: 0, data: {} }));
      }) as typeof fetch
    });

    // 1. 更新小A的表情触发配置，小B不受影响
    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/lark/bots/cli_r_a/reaction-trigger',
      payload: { enabled: true, emojis: ['HEART', 'OK'], route: 'ask', replyEnabled: true }
    });
    expect(putRes.statusCode).toBe(200);
    const putJson = putRes.json();
    expect(putJson.bot.reactionTrigger).toMatchObject({
      enabled: true,
      emojis: ['HEART', 'OK'],
      route: 'ask',
      replyEnabled: true
    });
    expect(putJson.config.bots.find((b: { appId: string }) => b.appId === 'cli_r_b').reactionTrigger.enabled).toBe(false);

    // 2. 批量应用到全部机器人
    const applyRes = await app.inject({
      method: 'POST',
      url: '/api/lark/reaction-trigger/apply-all',
      payload: { sourceAppId: 'cli_r_a' }
    });
    expect(applyRes.statusCode).toBe(200);
    expect(applyRes.json().updatedAppIds).toEqual(['cli_r_a', 'cli_r_b']);
    expect(applyRes.json().config.bots.find((b: { appId: string }) => b.appId === 'cli_r_b').reactionTrigger.emojis).toEqual(['HEART', 'OK']);

    // 3. 独立监听链路面板：一键恢复小B的监听与表情回应开关
    const recoverRes = await app.inject({
      method: 'POST',
      url: '/api/lark/bots/cli_r_b/listener/recover',
      payload: { enableListening: true, enableReactionResponse: true }
    });
    expect(recoverRes.statusCode).toBe(200);
    const recJson = recoverRes.json();
    const recBotB = recJson.config.bots.find((b: { appId: string }) => b.appId === 'cli_r_b');
    expect(recBotB.listening).toBe(true);
    expect(recBotB.activeListening).toBe(true);
    expect(recBotB.reactionResponseEnabled).toBe(true);
    const covB = recJson.source.bots.find((b: { appId: string }) => b.appId === 'cli_r_b');
    expect(covB).toMatchObject({
      wsState: 'online',
      permissionState: 'ready',
      reactionTriggerEnabled: true,
      chatCount: 2
    });

    // 4. 审计日志接口返回写入记录
    const auditRes = await app.inject({ method: 'GET', url: '/api/lark/reaction-trigger/audit?limit=10' });
    expect(auditRes.statusCode).toBe(200);
    expect(auditRes.json().entries.length).toBeGreaterThanOrEqual(2);

    await app.close();
  });
});
