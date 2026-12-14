import { describe, expect, it } from 'vitest';
import { buildScheduleSessionSeed } from '../../server/src/schedules/service';
import { resolveEffectiveReasoningEffort } from './last-used-prefs';
import { bindableSessions, canResume, computeScheduleUpcomingPreview, cronToRecurrence, defaultAppendTarget, describeScheduleRule, describeTrigger, emptyScheduleForm, filterAndPartitionSchedules, isMainSessionScheduleTarget, isScheduledSession, resolveScheduleTargetView, SCHEDULE_MAIN_SESSION_ID, scheduleFormToInput, scheduleFormToUpdate, scheduleNeedsAttention, scheduleState, scheduleToForm, describeCountdown, summarizeSchedules, type HydratedScheduleItem } from './schedule-view';
import type { Agent, Schedule, Session } from './api';

const now = new Date('2026-10-14T10:00:00Z');

describe('schedule form', () => {
  const base = { ...emptyScheduleForm, prompt: '  汇总群消息 ', agentId: 'codex', cwd: '/repo' };

  it('creates a standalone new-session schedule from the picked agent and directory, defaulting to every day 9:00', () => {
    const result = scheduleFormToInput({ ...base, model: 'gpt-5', reasoningEffort: 'high' }, { now });
    expect(result.input).toMatchObject({ prompt: '汇总群消息', delivery: 'new_session', cron: '0 9 * * *', template: { agentId: 'codex', cwd: '/repo', model: 'gpt-5', reasoningEffort: 'high' } });
    expect(result.input).not.toHaveProperty('sessionId');
    expect(result.input?.timezone).toBeTruthy();
  });

  it('omits reasoningEffort from template when empty or whitespace-only', () => {
    const blank = scheduleFormToInput({ ...base, model: 'gpt-5', reasoningEffort: '   ' }, { now });
    expect(blank.input?.template).toEqual({ agentId: 'codex', cwd: '/repo', model: 'gpt-5' });
    expect(blank.input?.template).not.toHaveProperty('reasoningEffort');
  });

  it('hangs new sessions under the session it was created from, and appends only to a picked session', () => {
    expect(scheduleFormToInput(base, { parentSessionId: 'ses_1', now }).input).toMatchObject({ sessionId: 'ses_1', template: { agentId: 'codex' } });
    const append = scheduleFormToInput({ ...base, delivery: 'append', appendSessionId: 'ses_2' }, { now }).input;
    expect(append).toMatchObject({ sessionId: 'ses_2', delivery: 'append' });
    expect(append).not.toHaveProperty('template');
  });

  it('turns the friendly recurrence and datetime-local values into cron / ISO', () => {
    expect(scheduleFormToInput({ ...base, recurrence: { ...base.recurrence, kind: 'weekly', weekdays: [1, 3], time: '10:30' } }, { now }).input?.cron).toBe('30 10 * * 1,3');
    expect(scheduleFormToInput({ ...base, kind: 'once', runAt: '2026-10-15T18:00' }, { now }).input).toMatchObject({ runAt: new Date('2026-10-15T18:00').toISOString() });
  });

  it('rejects incomplete input before calling the server', () => {
    expect(scheduleFormToInput({ ...base, prompt: ' ' }, { now }).error).toMatch(/内容/);
    expect(scheduleFormToInput({ ...base, agentId: '' }, { now }).error).toMatch(/Agent/);
    expect(scheduleFormToInput({ ...base, cwd: ' ' }, { now }).error).toMatch(/工作目录/);
    expect(scheduleFormToInput({ ...base, delivery: 'append', appendSessionId: '' }, { now }).error).toMatch(/会话/);
    expect(scheduleFormToInput({ ...base, recurrence: { ...base.recurrence, kind: 'weekly', weekdays: [] } }, { now }).error).toMatch(/至少选一天/);
    expect(scheduleFormToInput({ ...base, kind: 'once', runAt: '2020-01-01T00:00' }, { now }).error).toMatch(/过去/);
  });
});

describe('schedule display', () => {
  it('describes common cron shapes in words and falls back to the raw expression', () => {
    expect(describeTrigger({ cron: '0 9 * * 1-5' })).toBe('工作日 09:00');
    expect(describeTrigger({ cron: '0 9 1 * *' })).toBe('cron 0 9 1 * *');
    expect(describeTrigger({ cron: null, runAt: null })).toBe('单次 —');
  });

  it('tells a finished one-shot apart from a paused or auto-disabled schedule, matching server resume rules', () => {
    expect(scheduleState({ enabled: true, cron: '* * * * *' })).toMatchObject({ label: '启用中' });
    expect(scheduleState({ enabled: false, cron: null, lastRunAt: 'x' })).toMatchObject({ label: '已执行' });
    expect(scheduleState({ enabled: false, cron: '* * * * *', lastStatus: 'failed' })).toMatchObject({ label: '已停用' });
    expect(scheduleState({ enabled: false, cron: '* * * * *' })).toMatchObject({ label: '已暂停' });
    expect(canResume({ enabled: false, cron: null, lastRunAt: 'x' })).toBe(false);
    expect(canResume({ enabled: false, cron: null, lastRunAt: null })).toBe(true);
    expect(canResume({ enabled: true, cron: '* * * * *' })).toBe(false);
  });

  it('offers only live, non-scheduled sessions for binding, most recently used first', () => {
    const seed = buildScheduleSessionSeed({ id: 'sch_1', name: 'x', sessionId: 'a' });
    const sessions = [
      { id: 'old', updatedAt: '2026-10-01T00:00:00Z' },
      { id: 'recent', updatedAt: '2026-10-01T00:00:00Z', lastMessageAt: '2026-10-14T00:00:00Z' },
      { id: 'archived', updatedAt: '2026-10-14T00:00:00Z', archivedAt: '2026-10-14T00:00:00Z' },
      { id: 'spawned', updatedAt: '2026-10-14T00:00:00Z', systemPrompt: seed }
    ];
    expect(bindableSessions(sessions).map(item => item.id)).toEqual(['recent', 'old']);
  });

  it('recognises sessions created by a schedule from the seed the server writes', () => {
    expect(isScheduledSession({ systemPrompt: buildScheduleSessionSeed({ id: 'sch_1', name: '早报', sessionId: 'ses_1' }) })).toBe(true);
    expect(isScheduledSession({ systemPrompt: '你是一个侧边会话：由主会话派生' })).toBe(false);
    expect(isScheduledSession({})).toBe(false);
  });
});

describe('list overview', () => {
  const now = new Date(2026, 9, 15, 12, 0);
  const base = { sessionTemplate: null, delivery: 'new_session' as const, timezone: 'UTC', prompt: 'p', lastRunAt: null, lastStatus: null, runCount: 0, createdAt: '', updatedAt: '' };
  const at = (h: number, m = 0, day = 15) => new Date(2026, 9, day, h, m).toISOString();

  it('counts down to the next run in plain words', () => {
    expect(describeCountdown(new Date(2026, 9, 15, 12, 23), now)).toBe('23 分钟后');
    expect(describeCountdown(new Date(2026, 9, 15, 14, 30), now)).toBe('2 小时 30 分后');
    expect(describeCountdown(new Date(2026, 9, 17, 12, 0), now)).toBe('2 天后');
    expect(describeCountdown(new Date(2026, 9, 15, 11, 59), now)).toBe('即将触发');
  });

  it('summarizes what is active, due today and recently run', () => {
    const summary = summarizeSchedules([
      { ...base, id: 'a', name: 'A', enabled: true, cron: '0 18 * * *', nextRunAt: at(18) },
      { ...base, id: 'b', name: 'B', enabled: true, intervalMinutes: 30, nextRunAt: at(12, 30) },
      { ...base, id: 'c', name: 'C', enabled: true, cron: '0 9 * * *', nextRunAt: at(9, 0, 16) },
      { ...base, id: 'd', name: 'D', enabled: false, runAt: at(10), nextRunAt: null }
    ], [
      { id: 'r1', scheduleId: 'b', fireAt: at(11, 30), status: 'delivered', createdAt: '' },
      { id: 'r2', scheduleId: 'a', fireAt: at(18, 0, 14), status: 'failed', createdAt: '' },
      { id: 'r3', scheduleId: 'a', fireAt: at(9, 0, 13), status: 'delivered', createdAt: '' }
    ], now);
    expect(summary).toMatchObject({ active: 3, inactive: 1, dueToday: 2, ran24h: 1, failed24h: 1 });
    expect(summary.next?.id).toBe('b');
  });
});

describe('editing a schedule', () => {
  const schedule = (extra: Partial<Schedule>): Schedule => ({ id: 's', name: 'n', delivery: 'new_session', timezone: 'UTC', prompt: 'p', enabled: true, runCount: 0, createdAt: '', updatedAt: '', sessionTemplate: JSON.stringify({ agentId: 'codex', cwd: '/w', model: 'm' }), ...extra } as Schedule);
  it('maps common cron shapes back to the form, and keeps hand-written ones as custom', () => {
    expect(cronToRecurrence('30 9 * * *')).toMatchObject({ kind: 'daily', time: '09:30' });
    expect(cronToRecurrence('0 18 * * 1-5')).toMatchObject({ kind: 'weekdays', time: '18:00' });
    expect(cronToRecurrence('0 9 * * 1,3')).toMatchObject({ kind: 'weekly', weekdays: [1, 3] });
    expect(cronToRecurrence('15 * * * *')).toMatchObject({ kind: 'hourly', minute: 15 });
    expect(cronToRecurrence('0 9 1 * *')).toMatchObject({ kind: 'custom', cron: '0 9 1 * *' });
  });
  it('restores the agent, model and interval, and clears unused timing fields on update', () => {
    const form = scheduleToForm(schedule({ intervalMinutes: 120 }), { agentId: '', cwd: '' });
    expect(form).toMatchObject({ agentId: 'codex', cwd: '/w', model: 'm', reasoningEffort: '', kind: 'recurring', recurrence: { kind: 'interval', every: 2, everyUnit: 'hour' } });
    const update = scheduleFormToUpdate({ ...form, agentId: 'claude' });
    expect(update.input).toMatchObject({ template: { agentId: 'claude', cwd: '/w', model: 'm' }, intervalMinutes: 120, cron: null, runAt: null });
  });

  it('preserves saved reasoningEffort on edit round-trip and omits it when reset to Agent Default', () => {
    const withEffort = schedule({
      cron: '0 9 * * *',
      sessionTemplate: JSON.stringify({ agentId: 'codex', cwd: '/w', model: 'gpt-5', reasoningEffort: 'high' })
    });
    const form = scheduleToForm(withEffort, { agentId: '', cwd: '' });
    expect(form.reasoningEffort).toBe('high');

    // Editing another field (e.g. prompt) must not silently drop reasoningEffort.
    const unchangedUpdate = scheduleFormToUpdate({ ...form, prompt: 'updated prompt' }, { now });
    expect(unchangedUpdate.input?.template).toEqual({ agentId: 'codex', cwd: '/w', model: 'gpt-5', reasoningEffort: 'high' });

    // Resetting to Agent Default ('') omits reasoningEffort from PATCH template.
    const clearedUpdate = scheduleFormToUpdate({ ...form, reasoningEffort: '' }, { now });
    expect(clearedUpdate.input?.template).toEqual({ agentId: 'codex', cwd: '/w', model: 'gpt-5' });
    expect(clearedUpdate.input?.template).not.toHaveProperty('reasoningEffort');
  });

  it('reconciles reasoningEffort across model switches while preserving saved values during loading or degraded discovery', () => {
    expect(resolveEffectiveReasoningEffort('high', undefined, { awaitingExactCatalog: true })).toBe('high');
    expect(resolveEffectiveReasoningEffort('high', { models: [], reasoningEfforts: [], source: 'cli', warning: 'offline' })).toBe('high');
    expect(resolveEffectiveReasoningEffort('high', { models: [], reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], source: 'acp' })).toBe('high');
    expect(resolveEffectiveReasoningEffort('high', { models: [], reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }], source: 'acp' })).toBe('');
    expect(resolveEffectiveReasoningEffort('high', { models: [], reasoningEfforts: [], source: 'acp' })).toBe('');
  });

  it('defaults append schedules created inside the main session to follow active main, and round-trips main target in edit forms', () => {
    expect(defaultAppendTarget({ sessionId: 'ses_main', mainSessionId: 'ses_main', fallbackSessionId: 'ses_other' })).toBe(SCHEDULE_MAIN_SESSION_ID);
    expect(defaultAppendTarget({ sessionId: 'ses_side', mainSessionId: 'ses_main', fallbackSessionId: 'ses_other' })).toBe('ses_side');
    expect(defaultAppendTarget({ mainSessionId: 'ses_main', fallbackSessionId: 'ses_other' })).toBe('ses_other');
    expect(isMainSessionScheduleTarget('main')).toBe(true);
    expect(isMainSessionScheduleTarget('ses_1')).toBe(false);

    const created = scheduleFormToInput({ ...emptyScheduleForm, prompt: '早报', delivery: 'append', appendSessionId: SCHEDULE_MAIN_SESSION_ID }, { now });
    expect(created.input).toMatchObject({ delivery: 'append', sessionId: 'main' });

    const editForm = scheduleToForm(schedule({ delivery: 'append', sessionId: 'main', sessionTemplate: null, cron: '0 9 * * *' }), { agentId: 'claude', cwd: '/w' });
    expect(editForm).toMatchObject({ delivery: 'append', appendSessionId: 'main' });
    expect(scheduleFormToUpdate(editForm, { now }).input).toMatchObject({ delivery: 'append', sessionId: 'main', cron: '0 9 * * *' });
  });
});

describe('enriched schedule view helpers', () => {
  const agents = [
    { id: 'claude', name: 'Claude Code', model: 'claude-sonnet-4' },
    { id: 'codex', name: 'Codex', model: 'gpt-5' }
  ] as Agent[];
  const sessions = [
    { id: 'ses_main', agentId: 'claude', state: 'idle', cwd: '/repo/main', model: 'claude-opus-4-6[effort=high]', title: '日常指挥台', createdAt: '', updatedAt: '' },
    { id: 'ses_lark', agentId: 'codex', state: 'idle', cwd: '/repo/lark', model: 'gpt-5', source: 'lark', sourceId: 'cli_bot:oc_1:group', title: '研发日报群', createdAt: '', updatedAt: '' },
    { id: 'ses_old', agentId: 'claude', state: 'stopped', cwd: '/repo/old', archivedAt: '2026-10-10T00:00:00Z', title: '归档会话', createdAt: '', updatedAt: '' }
  ] as Session[];

  const makeSchedule = (extra: Partial<Schedule>): Schedule => ({
    id: 'sch_1',
    name: '任务',
    delivery: 'new_session',
    timezone: 'Asia/Shanghai',
    prompt: '执行任务',
    enabled: true,
    runCount: 0,
    createdAt: '2026-10-14T00:00:00Z',
    updatedAt: '2026-10-14T00:00:00Z',
    ...extra
  } as Schedule);

  it('describes schedule rules with natural translation, raw expression, and timezone mismatch', () => {
    const rule = describeScheduleRule(makeSchedule({ cron: '0 9 1 * *', timezone: 'America/New_York' }), 'Asia/Shanghai');
    expect(rule).toMatchObject({
      kind: 'cron',
      primary: '每月 1 日 09:00',
      expression: '0 9 1 * *',
      timezone: 'America/New_York',
      isNonLocalTimezone: true
    });
  });

  it('resolves follow-main, lark-handover, standalone, and archived targets cleanly', () => {
    const followMain = resolveScheduleTargetView(makeSchedule({
      delivery: 'append',
      sessionId: 'main',
      resolvedTarget: {
        kind: 'main_session',
        followsMain: true,
        boundSessionId: 'main',
        resolvedSessionId: 'ses_main',
        companionName: '小A同学',
        sessionTitle: '日常指挥台',
        sessionExists: true,
        agentId: 'claude',
        agentName: 'Claude Code',
        model: 'claude-opus-4-6[effort=high]',
        lark: { kind: 'handover', appId: 'cli_bot', botName: '小A助手', chatId: 'oc_1', chatName: '主人工作群' }
      }
    }), { sessions, agents, mainSessionId: 'ses_main' });
    expect(followMain).toMatchObject({
      kind: 'main_session',
      followsMain: true,
      destinationLabel: '跟随主会话 · 自动换代',
      agentName: 'Claude Code',
      modelText: 'claude-opus-4-6 · high',
      hasTargetIssue: false
    });
    expect(followMain.subDestinationLabel).toContain('小A同学');
    expect(followMain.subDestinationLabel).toContain('主人工作群');

    const archivedTarget = resolveScheduleTargetView(makeSchedule({
      delivery: 'append',
      sessionId: 'ses_old'
    }), { sessions, agents });
    expect(archivedTarget.sessionArchived).toBe(true);
    expect(archivedTarget.hasTargetIssue).toBe(true);

    const standalone = resolveScheduleTargetView(makeSchedule({
      delivery: 'new_session',
      sessionTemplate: JSON.stringify({ agentId: 'codex', cwd: '/repo/app' })
    }), { sessions, agents });
    expect(standalone).toMatchObject({
      kind: 'standalone',
      destinationLabel: '独立会话 · app',
      agentName: 'Codex',
      modelText: 'gpt-5',
      isDefaultModel: true
    });
  });

  it('filters by status tab, searches across target/cron, and partitions active vs inactive', () => {
    const mkItem = (sch: Schedule): HydratedScheduleItem => {
      const rule = describeScheduleRule(sch, 'Asia/Shanghai');
      const target = resolveScheduleTargetView(sch, { sessions, agents, mainSessionId: 'ses_main' });
      const needsAttention = scheduleNeedsAttention(sch, target);
      return { schedule: sch, rule, target, lastRun: sch.lastRun ?? undefined, recentRuns: sch.recentRuns ?? [], needsAttention };
    };
    const items = [
      mkItem(makeSchedule({ id: 'sch_later', name: '晚报', enabled: true, cron: '0 20 * * *', nextRunAt: '2026-10-15T12:00:00Z' })),
      mkItem(makeSchedule({ id: 'sch_soon', name: '早报', enabled: true, cron: '0 9 * * 1-5', nextRunAt: '2026-10-15T01:00:00Z', sessionId: 'ses_lark', delivery: 'append' })),
      mkItem(makeSchedule({ id: 'sch_fail', name: '坏掉的任务', enabled: false, lastStatus: 'failed', sessionId: 'ses_old', delivery: 'append' })),
      mkItem(makeSchedule({ id: 'sch_paused', name: '暂停的任务', enabled: false, lastStatus: 'delivered', lastRunAt: '2026-10-14T08:00:00Z' }))
    ];

    const all = filterAndPartitionSchedules(items, 'all', '');
    expect(all.counts).toEqual({ all: 4, active: 2, inactive: 2, attention: 1 });
    expect(all.activeItems.map(i => i.schedule.id)).toEqual(['sch_soon', 'sch_later']);
    expect(all.inactiveItems.map(i => i.schedule.id)).toEqual(['sch_fail', 'sch_paused']);

    const search = filterAndPartitionSchedules(items, 'all', '研发日报');
    expect(search.activeItems.map(i => i.schedule.id)).toEqual(['sch_soon']);
    expect(search.inactiveItems).toEqual([]);

    const attention = filterAndPartitionSchedules(items, 'attention', '');
    expect(attention.inactiveItems.map(i => i.schedule.id)).toEqual(['sch_fail']);
  });

  it('falls back to authoritative schedule.nextRunAt for non-local timezone or unsupported cron previews', () => {
    const authoritativeNext = '2026-10-15T14:00:00.000Z';
    // 非本地时区：不拿浏览器本地时间算 cron，直接回退服务端 nextRunAt
    expect(computeScheduleUpcomingPreview(
      { enabled: true, cron: '0 9 * * *', nextRunAt: authoritativeNext, intervalMinutes: null, runAt: null },
      true,
      now
    )).toEqual([new Date(authoritativeNext)]);

    // 本地时区但 nextCronRuns 无法解析（@daily / 6 段表达式）：同样回退 nextRunAt
    expect(computeScheduleUpcomingPreview(
      { enabled: true, cron: '@daily', nextRunAt: authoritativeNext, intervalMinutes: null, runAt: null },
      false,
      now
    )).toEqual([new Date(authoritativeNext)]);

    // 本地时区标准 5 段 cron：正常返回 3 次本地预告
    const localRuns = computeScheduleUpcomingPreview(
      { enabled: true, cron: '0 9 * * *', nextRunAt: authoritativeNext, intervalMinutes: null, runAt: null },
      false,
      now
    );
    expect(localRuns).toHaveLength(3);

    // 未启用或无 nextRunAt 的非本地任务返回空
    expect(computeScheduleUpcomingPreview(
      { enabled: true, cron: '0 9 * * *', nextRunAt: null, intervalMinutes: null, runAt: null },
      true,
      now
    )).toEqual([]);
    expect(computeScheduleUpcomingPreview(
      { enabled: false, cron: '0 9 * * *', nextRunAt: authoritativeNext, intervalMinutes: null, runAt: null },
      true,
      now
    )).toEqual([]);
  });
});
