import { describe, expect, it } from 'vitest';
import { reactionOutcomeLabel, reactionSourceStatus, reactionStateLabel } from './lark-avatar-reaction-diagnostics';

describe('reaction diagnostics labels', () => {
  it('explains every route outcome', () => {
    expect(reactionOutcomeLabel('triggered:main')).toBe('已发到主会话');
    expect(reactionOutcomeLabel('triggered:independent')).toBe('已开独立轮次');
    expect(reactionOutcomeLabel('awaiting_route:ask')).toBe('已发询问卡片，等待选择');
    expect(reactionOutcomeLabel('awaiting_route:bot_select')).toBe('已发机器人选择卡，等待选择');
    expect(reactionOutcomeLabel('route:main')).toBe('卡片选择后已执行');
    expect(reactionOutcomeLabel('route:cancelled')).toBe('已在卡片中取消');
    expect(reactionOutcomeLabel('route:failed')).toBe('卡片选择后执行失败');
  });

  it('explains skip and failure reasons instead of showing a bare code', () => {
    expect(reactionOutcomeLabel('ignored:listening_paused')).toBe('替身监听已暂停');
    expect(reactionOutcomeLabel('ignored:emoji_mismatch')).toBe('不在已配置的触发表情列表内');
    expect(reactionOutcomeLabel('ignored:emoji_mismatch', 'en-US')).toBe('Emoji is not in configured trigger list');
    expect(reactionOutcomeLabel('ignored:duplicate')).toBe('重复事件，已触发过');
    expect(reactionOutcomeLabel('ignored:bot_reaction')).toBe('机器人/应用添加的表情');
    expect(reactionOutcomeLabel('ignored:bot_not_bound')).toContain('非绑定');
    expect(reactionOutcomeLabel('ignored:target_not_self')).toContain('其他机器人');
    expect(reactionOutcomeLabel('ignored:target_not_own_bot')).toContain('本机器人消息');
    expect(reactionOutcomeLabel('ignored:arbitrated_other_bot')).toContain('仲裁');
    expect(reactionOutcomeLabel('ignored:chat_not_listened')).toBe('会话不在监听白名单');
    expect(reactionOutcomeLabel('ignored:operator_not_allowed')).toBe('操作人不在机器人白名单');
    expect(reactionOutcomeLabel('ignored:operator_identity_unresolved')).toContain('user_id/union_id');
    expect(reactionOutcomeLabel('failed:permission_denied')).toBe('失败：机器人没有读取消息权限');
    expect(reactionOutcomeLabel('failed:no_main_session')).toBe('失败：还没有主会话');
    expect(reactionOutcomeLabel('failed:dispatch_uncertain')).toContain('无法确认');
    expect(reactionOutcomeLabel('something-new')).toBe('something-new');
    expect(reactionOutcomeLabel(undefined)).toBe('未知');
  });

  it('labels ledger states', () => {
    expect(reactionStateLabel('pending')).toBe('处理中');
    expect(reactionStateLabel('dispatching')).toBe('派发中');
    expect(reactionStateLabel('dispatched')).toBe('已派发');
    expect(reactionStateLabel('ignored')).toBe('已跳过');
    expect(reactionStateLabel('failed')).toBe('失败');
    expect(reactionStateLabel('unknown')).toBe('unknown');
  });

  it('explains whether the bot reaction event channel is actually available', () => {
    expect(reactionSourceStatus(undefined)).toMatchObject({ ok: false, label: '事件通道状态未知' });
    expect(reactionSourceStatus({
      botConfigured: true, botEnabled: 1, botAppIds: ['cli_a'], listenerActive: false, activeAppIds: [], listenerDisabled: true
    })).toMatchObject({ ok: false, label: '机器人事件监听已关闭' });

    // Source-accurate listener disabled diagnostics across env, cli, both, and fallback in zh-CN & en-US (#173)
    const baseDisabled = { botConfigured: true, botEnabled: 1, botAppIds: ['cli_a'], listenerActive: false, activeAppIds: [], listenerDisabled: true };
    const envZh = reactionSourceStatus({ ...baseDisabled, listenerDisabledSource: 'env' }, 'zh-CN');
    expect(envZh.detail).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
    expect(envZh.detail).not.toContain('--no-lark-listen');
    const cliZh = reactionSourceStatus({ ...baseDisabled, listenerDisabledSource: 'cli' }, 'zh-CN');
    expect(cliZh.detail).toContain('--no-lark-listen');
    expect(cliZh.detail).not.toContain('AGENTDOCK_DISABLE_LARK_LISTENER');
    const bothZh = reactionSourceStatus({ ...baseDisabled, listenerDisabledSource: 'both' }, 'zh-CN');
    expect(bothZh.detail).toContain('--no-lark-listen');
    expect(bothZh.detail).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
    const fallbackZh = reactionSourceStatus(baseDisabled, 'zh-CN');
    expect(fallbackZh.detail).toContain('--no-lark-listen');
    expect(fallbackZh.detail).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');

    for (const source of ['env', 'cli', 'both', undefined] as const) {
      const en = reactionSourceStatus({ ...baseDisabled, ...(source ? { listenerDisabledSource: source } : {}) }, 'en-US');
      expect(en.label).not.toMatch(/[\u4e00-\u9fff]/);
      expect(en.detail).not.toMatch(/[\u4e00-\u9fff]/);
    }
    expect(reactionSourceStatus({
      botConfigured: false, botEnabled: 0, botAppIds: [], listenerActive: false, activeAppIds: [], listenerDisabled: false
    })).toMatchObject({ ok: false, label: '还没有配置飞书机器人' });
    expect(reactionSourceStatus({
      botConfigured: true, botEnabled: 0, botAppIds: ['cli_a'], listenerActive: false, activeAppIds: [], listenerDisabled: false
    })).toMatchObject({ ok: false, label: '没有启用中的飞书机器人' });
    expect(reactionSourceStatus({
      botConfigured: true, botEnabled: 1, botAppIds: ['cli_a'], listenerActive: false, activeAppIds: [], listenerDisabled: false
    })).toMatchObject({ ok: false, label: '机器人监听未连接' });
    expect(reactionSourceStatus({
      botConfigured: true, botEnabled: 1, botAppIds: ['cli_a'], listenerActive: true, activeAppIds: ['cli_a'], listenerDisabled: false
    })).toMatchObject({ ok: true, tone: 'ok', label: '机器人事件监听已就绪', detail: '监听中：cli_a' });

    // 绑定缺失 / 表情回应关闭 / 监听白名单群未覆盖 / 多机未绑定提示（#101/#102/#103）
    expect(reactionSourceStatus({
      botConfigured: true, botEnabled: 1, botAppIds: ['cli_a'], listenerActive: true, activeAppIds: ['cli_a'], listenerDisabled: false,
      boundBotAppIds: ['cli_deleted'], bindingState: 'bound_missing'
    })).toMatchObject({ ok: false, tone: 'error', label: '绑定的监听机器人不存在' });

    expect(reactionSourceStatus({
      botConfigured: true, botEnabled: 1, botAppIds: ['cli_a'], listenerActive: true, activeAppIds: ['cli_a'], listenerDisabled: false,
      boundBotAppIds: ['cli_a'], bindingState: 'bound_reaction_disabled'
    })).toMatchObject({ ok: false, tone: 'error', label: '所选机器人已关闭「表情回应」' });

    expect(reactionSourceStatus({
      botConfigured: true, botEnabled: 1, botAppIds: ['cli_a'], listenerActive: true, activeAppIds: ['cli_a'], listenerDisabled: false,
      boundBotAppIds: ['cli_a'], bindingState: 'bound_ready',
      uncoveredListenChats: [{ chatId: 'oc_missing_group', name: '项目群' }]
    })).toMatchObject({ ok: false, tone: 'warn', label: '监听白名单中有 1 个群未覆盖' });

    expect(reactionSourceStatus({
      botConfigured: true, botEnabled: 2, botAppIds: ['cli_a', 'cli_b'], listenerActive: true, activeAppIds: ['cli_a', 'cli_b'], listenerDisabled: false,
      boundBotAppIds: [], bindingState: 'auto_multi'
    })).toMatchObject({ ok: true, tone: 'warn', label: '自动监听 2 个机器人（建议指定绑定）' });
  });
});
