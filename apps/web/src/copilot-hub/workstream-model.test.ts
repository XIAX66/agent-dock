import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isStewardSession, STEWARD_SESSION_SOURCE, type StewardActionProposal, type StewardLogEntry, type WorkstreamView } from '@agent-dock/agent-dock-shared';
import {
  auditLogStatusLabel,
  ballTone,
  countWorkstreams,
  formatCompactTokens,
  groupOf,
  groupWorkstreams,
  logVerb,
  mentionFromWorkstream,
  passesFilter,
  resolveAuditLogMeta,
  sessionStateLabel,
  stewardActiveModel,
  stewardModelLabel,
  stewardRuntimeSummary,
  taskStateLabel,
  workstreamRemoteNodes
} from './workstream-model';

const zh = (text: string) => text;
const en = (_zhText: string, enText: string) => enText;

function ws(id: string, overrides: Partial<WorkstreamView> = {}): WorkstreamView {
  return {
    id,
    title: `事项 ${id}`,
    titleLocked: false,
    status: 'open',
    ball: 'ai_working',
    stage: '执行',
    stageTrail: ['方案对齐', '执行', '验收', '合入 main'],
    stageIndex: 1,
    progress: '',
    nextAction: '',
    pinned: false,
    deliverables: [],
    cardIds: [],
    completionProposed: false,
    lastActivityAt: '2026-12-10T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    tasks: [],
    sessions: [],
    pendingCards: [],
    ...overrides
  };
}

const branch = (unmerged: boolean) => [{ kind: 'branch' as const, label: 'feat/x', unmerged, aheadCount: unmerged ? 2 : 0 }];

describe('事项总览模型与管家 / 收件箱防回归守卫', () => {
  const list = [
    ws('decide', { ball: 'user_decision', lastActivityAt: '2026-12-09T00:00:00.000Z' }),
    ws('merge', { ball: 'user_review_merge', deliverables: branch(true), lastActivityAt: '2026-12-08T00:00:00.000Z' }),
    ws('pinned', { ball: 'blocked', pinned: true, lastActivityAt: '2026-12-01T00:00:00.000Z' }),
    ws('dev', { ball: 'ai_working', deliverables: branch(true) }),
    ws('ready', { ball: 'ready_to_close', completionProposed: true }),
    ws('closed-old', { status: 'done', ball: 'done', closedAt: '2026-12-02T00:00:00.000Z' }),
    ws('closed-new', { status: 'done', ball: 'done', closedAt: '2026-12-05T00:00:00.000Z' })
  ];

  it('按球权分组：轮到你 → AI 推进中 → 可以收尾 → 已完结；组内置顶优先、再按最近活跃', () => {
    const groups = groupWorkstreams(list, 'all');
    expect(groups.map(group => group.key)).toEqual(['mine', 'ai', 'ready', 'done']);
    expect(groups[0]!.items.map(item => item.id)).toEqual(['pinned', 'decide', 'merge']);
    expect(groups[3]!.items.map(item => item.id)).toEqual(['closed-new', 'closed-old']);
    expect(groupOf(ws('x', { status: 'dismissed' }))).toBe('done');
  });

  it('未合入只统计需要你处理的分支，AI 开发中的分支不算；筛选时隐藏已完结', () => {
    expect(countWorkstreams(list)).toEqual({ open: 5, mine: 3, unmerged: 1, ready: 1, done: 2 });
    expect(passesFilter(list[3]!, 'unmerged')).toBe(false);
    expect(groupWorkstreams(list, 'unmerged').flatMap(group => group.items.map(item => item.id))).toEqual(['merge']);
    expect(groupWorkstreams(list, 'mine').map(group => group.key)).toEqual(['mine']);
    expect(groupWorkstreams(list, 'ready').flatMap(group => group.items.map(item => item.id))).toEqual(['ready']);
    // 显式筛选「已完结」时只展示已完结事项并按完结时间倒序排列
    expect(passesFilter(list[5]!, 'done')).toBe(true);
    expect(passesFilter(list[0]!, 'done')).toBe(false);
    expect(groupWorkstreams(list, 'done').map(group => group.key)).toEqual(['done']);
    expect(groupWorkstreams(list, 'done')[0]!.items.map(item => item.id)).toEqual(['closed-new', 'closed-old']);
  });

  it('球权 → 圆点视觉唯一映射', () => {
    expect(ballTone('user_decision')).toBe('attn');
    expect(ballTone('user_review_merge')).toBe('attn');
    expect(ballTone('blocked')).toBe('danger');
    expect(ballTone('ai_working')).toBe('ai');
    expect(ballTone('ready_to_close')).toBe('ready');
    expect(ballTone('done')).toBe('done');
  });

  it('@追问 胶囊只带受控上下文：未合入分支、下一步与最近 4 个便签', () => {
    const tasks = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id: `atask_${id}`, title: id, state: 'running', updatedAt: '2026-12-10T00:00:00.000Z' }));
    expect(mentionFromWorkstream(ws('m', { stage: '合入 main', nextAction: '合入 feat/x', deliverables: branch(true), tasks }))).toEqual({
      id: 'm', title: '事项 m', stage: '合入 main', branch: 'feat/x', unmerged: true, nextAction: '合入 feat/x',
      taskIds: ['atask_b', 'atask_c', 'atask_d', 'atask_e']
    });
    expect(mentionFromWorkstream(ws('n', { stage: '', branch: 'dev/n' }))).toEqual({ id: 'n', title: '事项 n', branch: 'dev/n' });
  });

  it('便签/普通会话状态、Token 格式化、日志动词与管家会话识别', () => {
    expect(taskStateLabel({ state: 'closed', outcome: 'accepted' }, zh)).toEqual({ text: '已验收', attn: false, done: true });
    expect(taskStateLabel({ state: 'closed' }, zh).text).toBe('已取消');
    expect(taskStateLabel({ state: 'review' }, zh)).toMatchObject({ attn: true });
    expect(taskStateLabel({ state: 'needs_user' }, zh)).toMatchObject({ text: '等你回复', attn: true });
    expect(taskStateLabel({ state: 'running' }, zh).text).toBe('运行中');
    expect(taskStateLabel({ state: 'needs_user', stopReason: 'failed' }, zh)).toEqual({ text: '出错了', attn: true, done: false, danger: true });
    expect(taskStateLabel({ state: 'needs_user', stopReason: 'timeout' }, zh).text).toBe('超时了');
    expect(taskStateLabel({ state: 'needs_user', stopReason: 'user_stopped' }, zh)).toMatchObject({ text: '已暂停', attn: true });

    expect(sessionStateLabel({ state: 'waiting_for_permission' }, zh)).toEqual({ text: '等你审批', attn: true, done: false });
    expect(sessionStateLabel({ state: 'failed' }, zh)).toEqual({ text: '出错了', attn: true, done: false, danger: true });
    expect(sessionStateLabel({ state: 'interrupted', interruptIntent: 'user' }, zh)).toMatchObject({ text: '已暂停', attn: true });
    expect(sessionStateLabel({ state: 'thinking' }, zh)).toMatchObject({ text: '运行中', attn: false });
    expect(sessionStateLabel({ state: 'completed' }, zh)).toEqual({ text: '已完成', attn: false, done: true });

    expect(formatCompactTokens(0)).toBe('0');
    expect(formatCompactTokens(420)).toBe('420');
    expect(formatCompactTokens(1_540)).toBe('1.5k');
    expect(formatCompactTokens(48_200)).toBe('48k');
    expect(formatCompactTokens(1_250_000)).toBe('1.25M');

    expect(isStewardSession({ source: STEWARD_SESSION_SOURCE })).toBe(true);
    expect(isStewardSession({ source: 'web' })).toBe(false);
    expect(isStewardSession(undefined)).toBe(false);

    expect(logVerb('regenerate', zh)).toBe('静默换代');
    expect(logVerb('link_session', zh)).toBe('归并会话');
    expect(logVerb('toggle_off', zh)).toBe('关闭管家');
    expect(logVerb('propose_action', zh)).toBe('提出建议');
    expect(logVerb('directive_warning', zh)).toBe('指令解析提醒');
    expect(logVerb('directive_warning', en)).toBe('Directive warning');
    expect(logVerb('batch_close', zh)).toBe('确认批量完结');
    expect(logVerb('archive_sessions', zh)).toBe('归档关联会话');
    expect(logVerb('rework', zh)).toBe('打回重看');
    expect(logVerb('switch_agent', zh)).toBe('切换 Agent');
    expect(logVerb('custom_action', zh)).toBe('custom_action');
    expect(stewardModelLabel('rules', false, zh)).toBe('规则引擎');
    expect(stewardModelLabel('gemini-flash', true, zh)).toBe('gemini-flash');

    const antigravityAgents = [
      { id: 'antigravity', name: 'Google Antigravity' },
      { id: 'codex', name: 'Codex' }
    ];
    expect(stewardActiveModel({ model: 'rules', llm: true, availableAgents: antigravityAgents })).toBeUndefined();
    expect(stewardActiveModel({ model: 'Google Antigravity', llm: true, availableAgents: antigravityAgents })).toBeUndefined();
    expect(stewardActiveModel({ model: 'gemini-4-neon', llm: true, availableAgents: antigravityAgents })).toBe('gemini-4-neon');
    expect(stewardRuntimeSummary({
      agentId: 'antigravity',
      agentName: 'Google Antigravity',
      model: 'rules',
      llm: true,
      availableAgents: antigravityAgents
    }, zh)).toEqual({
      agentLabel: 'Google Antigravity',
      modelLabel: '默认模型'
    });
    expect(stewardRuntimeSummary({
      agentId: 'antigravity',
      agentName: 'Google Antigravity',
      model: 'Google Antigravity',
      llm: true,
      availableAgents: antigravityAgents
    }, zh)).toEqual({
      agentLabel: 'Google Antigravity',
      modelLabel: '默认模型'
    });
    expect(stewardRuntimeSummary({
      agentId: 'antigravity',
      agentName: 'Google Antigravity',
      model: 'gemini-4-neon',
      llm: true,
      availableAgents: antigravityAgents
    }, zh)).toEqual({
      agentLabel: 'Google Antigravity',
      explicitModel: 'gemini-4-neon',
      modelLabel: 'gemini-4-neon'
    });

    expect(workstreamRemoteNodes(ws('r', {
      tasks: [
        { id: 't1', title: 'local', state: 'running', updatedAt: '2026-12-10T00:00:00.000Z' },
        { id: 't2', title: 'nas', state: 'running', nodeId: 'node_nas', nodeName: 'nas-q4', updatedAt: '2026-12-10T00:00:00.000Z' }
      ],
      sessions: [
        { id: 's1', title: 'nas dup', state: 'completed', agentId: 'codex', cwd: '/v', nodeId: 'node_nas', nodeName: 'nas-q4', updatedAt: '2026-12-10T00:00:00.000Z' },
        { id: 's2', title: 'vps', state: 'completed', agentId: 'codex', cwd: '/srv', nodeId: 'node_vps', nodeName: 'sg-vps', updatedAt: '2026-12-10T00:00:00.000Z' }
      ]
    }))).toEqual([
      { nodeId: 'node_nas', nodeName: 'nas-q4' },
      { nodeId: 'node_vps', nodeName: 'sg-vps' }
    ]);
  });

  it('静态守卫：App.tsx 严格过滤管家会话；SessionPane 0 卡片常驻收件箱入口；DecisionInboxPanel 含空态与刷新', () => {
    const appSrc = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8');
    expect(appSrc).toContain('isStewardSession');
    expect(appSrc).toContain('ordinarySortedSessions');
    expect(appSrc).toContain('onOpenStewardInPane');

    const paneSrc = readFileSync(resolve(__dirname, '../SessionPane.tsx'), 'utf8');
    expect(paneSrc).toContain('testId="decision-inbox-trigger"');
    expect(paneSrc).not.toContain('(inboxPendingTotal > 0 || inboxOpen)');

    const inboxSrc = readFileSync(resolve(__dirname, '../decision-inbox/DecisionInboxPanel.tsx'), 'utf8');
    expect(inboxSrc).toContain('data-testid="decision-inbox-empty"');
    expect(inboxSrc).toContain('data-testid="decision-inbox-refresh"');
    expect(inboxSrc).toContain('StewardProposalItemsList');

    // Agentic 完结三端同步与移动端高风险 0.8s 按住确认防回归守卫
    const proposalCardSrc = readFileSync(resolve(__dirname, './StewardProposalCard.tsx'), 'utf8');
    expect(proposalCardSrc).toContain('useHoldToConfirm');
    expect(proposalCardSrc).toContain('steward-proposal-apply-hold');
    expect(proposalCardSrc).toContain('steward-proposal-unmerged-tag');

    const workstreamsHookSrc = readFileSync(resolve(__dirname, './useWorkstreams.ts'), 'utf8');
    expect(workstreamsHookSrc).toContain("queryKey: ['decision-inbox']");

    const mobileInboxSrc = readFileSync(resolve(__dirname, '../mobile/MobileDecisionsPage.tsx'), 'utf8');
    expect(mobileInboxSrc).toContain('useHoldToConfirm');
    expect(mobileInboxSrc).toContain('StewardProposalItemsList');
    expect(mobileInboxSrc).toContain('mobile-inbox-hold-confirm-');

    // 统一标准 Agent Composer（Agent -> 模型 -> 思考深度三级级联）+ 已完结筛选 / 撤回完结 / 打回重看防回归守卫
    const inspectorSrc = readFileSync(resolve(__dirname, './StewardInspector.tsx'), 'utf8');
    expect(inspectorSrc).toContain('StewardComposer');
    expect(inspectorSrc).toContain('StewardSelect');
    expect(inspectorSrc).toContain('stewardRuntimeSummary');

    const stewardComposerSrc = readFileSync(resolve(__dirname, './StewardComposer.tsx'), 'utf8');
    expect(stewardComposerSrc).toContain('showAgentSelector');
    expect(stewardComposerSrc).toContain('alwaysShowPhoneChips');
    expect(stewardComposerSrc).toContain('allowCustomModel={false}');
    expect(stewardComposerSrc).toContain('onAgentChange={handleAgentChange}');
    expect(stewardComposerSrc).toContain('sanitizeStewardModel');

    const mobileStewardSrc = readFileSync(resolve(__dirname, '../mobile/MobileStewardPage.tsx'), 'utf8');
    expect(mobileStewardSrc).toContain('StewardComposer');
    expect(mobileStewardSrc).toContain('mobile-steward-agent-trigger');
    expect(mobileStewardSrc).toContain('stewardRuntimeSummary');

    const workstreamsViewSrc = readFileSync(resolve(__dirname, './WorkstreamsView.tsx'), 'utf8');
    expect(workstreamsViewSrc).toContain("statusSegment('done'");
    expect(workstreamsViewSrc).toContain('ws-reopen');
    expect(workstreamsViewSrc).toContain('ws-rework-trigger');

    const mobileWorkSrc = readFileSync(resolve(__dirname, '../mobile/MobileWorkPage.tsx'), 'utf8');
    expect(mobileWorkSrc).toContain("key: 'done'");
    expect(mobileWorkSrc).toContain('mobile-rework-sheet');
    expect(mobileWorkSrc).toContain('mobile-work-reopen-');

    // Issue #139：大批量提案工具栏与审计日志操作入口防回归守卫（桌面 + 移动）
    expect(proposalCardSrc).toContain('steward-proposal-batch-toolbar');
    expect(proposalCardSrc).toContain('steward-proposal-search');
    expect(proposalCardSrc).toContain('steward-proposal-show-more');
    expect(proposalCardSrc).toContain('steward-proposal-select-safe');

    expect(inspectorSrc).toContain('resolveAuditLogMeta');
    expect(inspectorSrc).toContain('steward-changes-pending-banner');
    expect(inspectorSrc).toContain('steward-log-confirm-close-');
    expect(inspectorSrc).toContain('steward-log-view-proposal-');
    expect(inspectorSrc).toContain('steward-log-open-inbox-');

    expect(mobileStewardSrc).toContain('resolveAuditLogMeta');
    expect(mobileStewardSrc).toContain('mobile-steward-directive-warning');
    expect(mobileStewardSrc).toContain('mobile-steward-log-confirm-close-');
    expect(mobileStewardSrc).toContain('mobile-steward-log-view-proposal-');
    expect(mobileStewardSrc).toContain('mobile-steward-logs-more');
  });

  it('Issue #139：resolveAuditLogMeta 为提议完结与待确认提案提供完整状态映射与直达操作闭环', () => {
    const wsReady = ws('ws_ready', { ball: 'ready_to_close', completionProposed: true });
    const wsRisky = ws('ws_risky', { ball: 'ready_to_close', completionProposed: true, deliverables: branch(true) });
    const wsDone = ws('ws_done', { status: 'done', ball: 'done', closedAt: '2026-12-11T00:00:00.000Z' });
    const wsActive = ws('ws_active', { ball: 'ai_working' });
    const wsMap = new Map([wsReady, wsRisky, wsDone, wsActive].map(item => [item.id, item]));

    const propPendingSafe: StewardActionProposal = {
      id: 'sprop_safe',
      kind: 'close_workstreams',
      summary: '完结 1 个安全事项',
      workstreamIds: ['ws_ready'],
      risk: 'low',
      status: 'pending',
      createdAt: '2026-12-11T00:00:00.000Z'
    };
    const propPendingRisky: StewardActionProposal = {
      id: 'sprop_risky',
      kind: 'close_workstreams',
      summary: '完结含未合入分支事项',
      workstreamIds: ['ws_risky'],
      risk: 'high',
      status: 'pending',
      createdAt: '2026-12-11T00:00:00.000Z'
    };
    const propApplied: StewardActionProposal = {
      id: 'sprop_applied',
      kind: 'close_workstreams',
      summary: '已执行批量收尾',
      workstreamIds: ['ws_done'],
      risk: 'low',
      status: 'applied',
      createdAt: '2026-12-10T00:00:00.000Z'
    };
    const propDismissed: StewardActionProposal = {
      id: 'sprop_dismissed',
      kind: 'close_workstreams',
      summary: '已驳回的收尾建议',
      workstreamIds: ['ws_ready'],
      risk: 'low',
      status: 'dismissed',
      createdAt: '2026-12-10T00:00:00.000Z'
    };
    const proposals = [propPendingSafe, propPendingRisky, propApplied, propDismissed];

    const batchCloseLog: StewardLogEntry = {
      id: 'slog_batch_1',
      generation: 1,
      action: 'batch_close',
      summary: '确认执行管家建议：完结 1 个事项',
      actor: 'user',
      diff: { type: 'batch_close', proposalId: 'sprop_applied', workstreams: [] },
      createdAt: '2026-12-10T01:00:00.000Z'
    };

    // 1. propose_complete 被 pending proposal 覆盖
    const m1 = resolveAuditLogMeta(
      { id: 'l1', generation: 1, workstreamId: 'ws_ready', action: 'propose_complete', summary: '提议完结', actor: 'steward', createdAt: '2026-12-11T00:00:00.000Z' },
      wsMap,
      proposals,
      [batchCloseLog]
    );
    expect(m1).toMatchObject({ status: 'pending_proposal', canDirectClose: true, hasUnmergedRisk: false });
    expect(m1.proposal?.id).toBe('sprop_safe');

    // 2. propose_complete 无 pending proposal 但事项仍为 ready_to_close 且有未合入分支
    const m2 = resolveAuditLogMeta(
      { id: 'l2', generation: 1, workstreamId: 'ws_risky', action: 'propose_complete', summary: '提议完结', actor: 'steward', createdAt: '2026-12-11T00:00:00.000Z' },
      wsMap,
      [],
      []
    );
    expect(m2).toMatchObject({ status: 'awaiting_confirm', canDirectClose: true, hasUnmergedRisk: true });

    // 3. propose_complete 对应事项已完结 → 可撤回完结
    const m3 = resolveAuditLogMeta(
      { id: 'l3', generation: 1, workstreamId: 'ws_done', action: 'propose_complete', summary: '提议完结', actor: 'steward', createdAt: '2026-12-10T00:00:00.000Z' },
      wsMap,
      proposals,
      [batchCloseLog]
    );
    expect(m3).toMatchObject({ status: 'closed', canDirectClose: false, canReopenWorkstream: true });

    // 4. propose_complete 对应事项恢复推进 → 标为 back_in_progress
    const m4 = resolveAuditLogMeta(
      { id: 'l4', generation: 1, workstreamId: 'ws_active', action: 'propose_complete', summary: '提议完结', actor: 'steward', createdAt: '2026-12-10T00:00:00.000Z' },
      wsMap,
      proposals,
      [batchCloseLog]
    );
    expect(m4).toMatchObject({ status: 'back_in_progress', canDirectClose: false });

    // 5. propose_action（safe pending / high-risk pending / applied 可撤销 / dismissed 可重开）
    const m5 = resolveAuditLogMeta(
      { id: 'l5', generation: 1, action: 'propose_action', summary: '提出待确认建议：「完结 1 个安全事项」', actor: 'steward', diff: { type: 'proposal', proposalId: 'sprop_safe', kind: 'close_workstreams' }, createdAt: '2026-12-11T00:00:00.000Z' },
      wsMap,
      proposals,
      [batchCloseLog]
    );
    expect(m5).toMatchObject({ status: 'pending_proposal', canDirectApplyProposal: true, canDismissProposal: true });

    const m6 = resolveAuditLogMeta(
      { id: 'l6', generation: 1, action: 'propose_action', summary: '提出待确认建议：「完结含未合入分支事项」', actor: 'steward', diff: { type: 'proposal', proposalId: 'sprop_risky', kind: 'close_workstreams' }, createdAt: '2026-12-11T00:00:00.000Z' },
      wsMap,
      proposals,
      [batchCloseLog]
    );
    expect(m6).toMatchObject({ status: 'pending_proposal', canDirectApplyProposal: false, hasUnmergedRisk: true, canDismissProposal: true });

    const m7 = resolveAuditLogMeta(
      { id: 'l7', generation: 1, action: 'propose_action', summary: '提出待确认建议：「已执行批量收尾」', actor: 'steward', createdAt: '2026-12-10T00:00:00.000Z' },
      wsMap,
      proposals,
      [batchCloseLog]
    );
    expect(m7).toMatchObject({ status: 'applied' });
    expect(m7.appliedAuditLog?.id).toBe('slog_batch_1');

    const m8 = resolveAuditLogMeta(
      { id: 'l8', generation: 1, action: 'propose_action', summary: '提出待确认建议：「已驳回的收尾建议」', actor: 'steward', diff: { type: 'proposal', proposalId: 'sprop_dismissed', kind: 'close_workstreams' }, createdAt: '2026-12-10T00:00:00.000Z' },
      wsMap,
      proposals,
      [batchCloseLog]
    );
    expect(m8).toMatchObject({ status: 'dismissed', canRestoreProposal: true });

    // 6. 中英双语状态标签（en 零中文泄漏）
    const statuses = ['pending_proposal', 'awaiting_confirm', 'back_in_progress', 'closed', 'applied', 'dismissed', 'reverted', 'warning'] as const;
    for (const s of statuses) {
      expect(auditLogStatusLabel(s, zh).text.length).toBeGreaterThan(0);
      const enText = auditLogStatusLabel(s, en).text;
      expect(enText.length).toBeGreaterThan(0);
      expect(/[\u4e00-\u9fff]/.test(enText)).toBe(false);
    }
  });

  it('静态守卫：copilot-hub / decision-inbox / mobile / NodesSettingsPanel 全范围零浏览器原生 <select>', () => {
    const dirs = [
      resolve(__dirname, '.'),
      resolve(__dirname, '../decision-inbox'),
      resolve(__dirname, '../mobile')
    ];
    const extraFiles = [
      resolve(__dirname, '../NodesSettingsPanel.tsx')
    ];
    const collectTsx = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) out.push(...collectTsx(full));
        else if (entry.endsWith('.tsx')) out.push(full);
      }
      return out;
    };
    const offenders: string[] = [];
    for (const file of [...dirs.flatMap(collectTsx), ...extraFiles]) {
      const stripped = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      if (/<select(?:\s|>|\/)/i.test(stripped)) {
        offenders.push(file);
      }
    }
    expect(offenders, `禁止在看板管家/收件箱/移动端/节点互联面板使用浏览器原生 <select>：${offenders.join(', ')}`).toEqual([]);
  });
});
