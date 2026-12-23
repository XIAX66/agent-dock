import { describe, expect, it } from 'vitest';
import type { Session } from './api';
import { sessionLabel } from './session-groups';
import {
  DEFAULT_SIDEBAR_SECTION_COLLAPSED,
  isAutomatedMachineSession,
  isMainSessionTask,
  normalizeSidebarSectionCollapsed,
  partitionTimeViewSections,
  resolveSessionSuffixTag,
  toggleSidebarSectionCollapsed
} from './session-list-sections';

const CJK_RE = /[\u4e00-\u9fff]/;

function makeSession(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    agentId: 'codex',
    state: 'idle',
    cwd: '/workspace/app',
    runId: `run_${id}`,
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:00.000Z',
    ...over
  };
}

describe('Issue #147 slim — 3-section Time View partitioning & collapse persistence', () => {
  it('separates regular conversations, main-session tasks, and bottom automated/machine sessions', () => {
    const manual = makeSession('s_manual', { title: '排查 Redis 抖动' });
    const larkDm = makeSession('s_lark_dm', { source: 'lark', sourceId: 'cli_bot:oc_dm:p2p', title: '查询发版排期' });
    const larkGroup = makeSession('s_lark_grp', { source: 'lark', sourceId: 'cli_bot:oc_grp:group:chat', title: '灰度回滚讨论' });
    const larkAvatar = makeSession('s_avatar', { source: 'lark-avatar', title: '[AI替身] 代复评审纪要' });
    const ordinarySide = makeSession('s_side_ordinary', { source: 'side-chat', sourceId: 's_manual', title: '侧聊：检查超时配置' });

    const mainDispatched = makeSession('s_main_task_1', { source: 'side-chat', sourceId: 'ses_main', title: '实现 #147 极简版' });
    const mainAdopted = makeSession('s_main_adopted', { title: '纳编：修复登录态丢失' });
    const ancestorSide = makeSession('s_main_ancestor', { source: 'side-chat', sourceId: 'ses_main_old', title: '延续上代小猫调研' });

    const regexAlert = makeSession('s_alert', { source: 'lark', sourceId: 'cli_bot:oc_ops:group:regex-thread:om_1', title: '[告警] 网关 P99 抖动' });
    const perTurn = makeSession('s_turn', { source: 'lark', sourceId: 'cli_bot:oc_ops:group:turn:om_2', title: '单轮自动巡检' });
    const reaction = makeSession('s_rx', { source: 'lark-avatar-reaction', sourceId: 'lark-reaction:oc_grp:om_3', title: '[表情触发] 总结行动项' });
    // Even if a scheduled task's sourceId points to mainSessionId, it MUST belong to Automated/Machine (not Main Tasks)
    const scheduled = makeSession('s_sched', {
      source: 'side-chat',
      sourceId: 'ses_main',
      systemPrompt: '你是定时任务 sch_daily_1，请每日巡检核心接口。',
      title: '[定时] 每日新加坡链路巡检'
    });

    const partitioned = partitionTimeViewSections(
      [manual, larkDm, larkGroup, larkAvatar, ordinarySide, mainDispatched, mainAdopted, ancestorSide, regexAlert, perTurn, reaction, scheduled],
      {
        mainSessionId: 'ses_main',
        ancestorSessionIds: ['ses_main_old'],
        mainTaskSessionIds: new Set(['s_main_task_1', 's_main_adopted'])
      }
    );

    expect(partitioned.regular.map(s => s.id)).toEqual(['s_manual', 's_lark_dm', 's_lark_grp', 's_avatar', 's_side_ordinary']);
    expect(partitioned.mainTasks.map(s => s.id)).toEqual(['s_main_task_1', 's_main_adopted', 's_main_ancestor']);
    expect(partitioned.machine.map(s => s.id)).toEqual(['s_alert', 's_turn', 's_rx', 's_sched']);
    expect(isAutomatedMachineSession(scheduled)).toBe(true);
    expect(isMainSessionTask(scheduled, { mainSessionId: 'ses_main', mainTaskSessionIds: new Set(['s_sched']) })).toBe(false);
  });

  it('defaults regular & mainTasks to expanded and machine to collapsed, with deterministic toggle persistence', () => {
    expect(DEFAULT_SIDEBAR_SECTION_COLLAPSED).toEqual({ regular: false, mainTasks: false, machine: true });
    expect(normalizeSidebarSectionCollapsed(undefined)).toEqual({ regular: false, mainTasks: false, machine: true });

    const collapsedMain = toggleSidebarSectionCollapsed(DEFAULT_SIDEBAR_SECTION_COLLAPSED, 'mainTasks');
    expect(collapsedMain).toEqual({ regular: false, mainTasks: true, machine: true });

    const expandedMachine = toggleSidebarSectionCollapsed(collapsedMain, 'machine');
    expect(expandedMachine).toEqual({ regular: false, mainTasks: true, machine: false });
  });
});

describe('Issue #147 slim — core-first session titles & trailing suffix tags', () => {
  it('strips fixed prefixes in sessionLabel while keeping user custom titles and real business brackets intact', () => {
    expect(sessionLabel(makeSession('1', { title: '[AI替身] 帮复架构评审纪要', titleSource: 'agent' }))).toBe('帮复架构评审纪要');
    expect(sessionLabel(makeSession('2', { title: '[飞书群] 讨论灰度发布清单', titleSource: 'prompt' }))).toBe('讨论灰度发布清单');
    expect(sessionLabel(makeSession('3', { title: '[定时] 每日新加坡巡检', titleSource: 'prompt' }))).toBe('每日新加坡巡检');
    expect(sessionLabel(makeSession('4', { title: '侧聊：验证超时配置', titleSource: 'prompt' }))).toBe('验证超时配置');
    expect(sessionLabel(makeSession('5', { title: '【P0告警】核心鉴权节点异常', titleSource: 'agent' }))).toBe('【P0告警】核心鉴权节点异常');
    expect(sessionLabel(makeSession('6', { title: '[bug] Safari 对齐错位', titleSource: 'agent' }))).toBe('[bug] Safari 对齐错位');
    // User explicit rename is preserved verbatim
    expect(sessionLabel(makeSession('7', { title: '[AI替身] 我手改的标题', titleSource: 'user' }))).toBe('[AI替身] 我手改的标题');
  });

  it('resolves restrained trailing suffix tags for zh-CN and en-US (zero CJK leakage in en-US)', () => {
    const cases: Array<{ session: Session; opts?: { botName?: string; inMainTasksSection?: boolean }; zh?: string; en?: string; tone?: 'neutral' | 'amber' }> = [
      { session: makeSession('m'), zh: undefined, en: undefined },
      { session: makeSession('av', { source: 'lark-avatar', title: '[AI替身] 复盘结论' }), zh: 'AI 替身', en: 'Avatar', tone: 'neutral' },
      {
        session: makeSession('av_ai', {
          source: 'lark-avatar',
          title: '深度排查链路',
          systemPrompt: '你正在飞书群聊「研发群」中回复。\n唤醒指令：/ai（wakeCommandId=prefix-ai）。'
        }),
        zh: 'AI 替身 · /ai',
        en: 'Avatar · /ai',
        tone: 'neutral'
      },
      {
        session: makeSession('av_at', {
          source: 'lark-avatar',
          title: '快速答疑',
          systemPrompt: '你正在飞书群聊「研发群」中回复。\n唤醒指令：@我（wakeCommandId=mention-self）。'
        }),
        zh: 'AI 替身 · @我',
        en: 'Avatar · @Me',
        tone: 'neutral'
      },
      { session: makeSession('dm', { source: 'lark', sourceId: 'cli_a:oc_1:p2p' }), zh: '飞书私聊', en: 'Lark DM', tone: 'neutral' },
      { session: makeSession('grp', { source: 'lark', sourceId: 'cli_a:oc_2:group:chat' }), zh: '飞书群', en: 'Lark Group', tone: 'neutral' },
      { session: makeSession('alt', { source: 'lark', sourceId: 'cli_a:oc_3:group:regex-thread:om_1' }), zh: '告警', en: 'Alert', tone: 'amber' },
      { session: makeSession('rx', { source: 'lark-avatar-reaction', sourceId: 'lark-reaction:oc_2:om_9' }), zh: '表情触发', en: 'Reaction', tone: 'neutral' },
      { session: makeSession('sch', { source: 'side-chat', systemPrompt: '你是定时任务 sch_1，巡检' }), zh: '定时', en: 'Sched', tone: 'neutral' },
      { session: makeSession('sc', { source: 'side-chat', sourceId: 's_manual' }), zh: '侧聊', en: 'Side', tone: 'neutral' },
      // Inside Main Tasks section, pure side-chat omits redundant '侧聊' tag
      { session: makeSession('mt', { source: 'side-chat', sourceId: 'ses_main' }), opts: { inMainTasksSection: true }, zh: undefined, en: undefined },
      // Legacy fixed prefix fallback when source is absent
      { session: makeSession('leg', { title: '[告警] Redis 内存突增', titleSource: 'prompt' }), zh: '告警', en: 'Alert', tone: 'amber' }
    ];

    for (const c of cases) {
      const zhTag = resolveSessionSuffixTag(c.session, { ...c.opts, locale: 'zh-CN' });
      const enTag = resolveSessionSuffixTag(c.session, { ...c.opts, locale: 'en-US' });
      expect(zhTag?.label).toBe(c.zh);
      expect(enTag?.label).toBe(c.en);
      if (c.tone) {
        expect(zhTag?.tone).toBe(c.tone);
        expect(enTag?.tone).toBe(c.tone);
      }
      if (enTag) {
        expect(CJK_RE.test(enTag.label), `en-US suffix tag leaked CJK: ${enTag.label}`).toBe(false);
      }
    }
  });
});
