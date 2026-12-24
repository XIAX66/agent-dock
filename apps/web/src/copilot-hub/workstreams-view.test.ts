import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { WorkstreamsSnapshot, WorkstreamView } from '@agent-dock/agent-dock-shared';

let mockSnapshot: WorkstreamsSnapshot | undefined;

vi.mock('./useWorkstreams', () => ({
  useWorkstreams: () => makeHubStub(mockSnapshot),
  workstreamsQueryKey: ['copilot-hub', 'workstreams']
}));
vi.mock('../companion/CompanionHeader', () => ({
  useMainSessionId: () => undefined
}));
vi.mock('../api', () => ({
  api: {
    globalDecisionInbox: vi.fn(async () => ({ active: [], resolved: [] })),
    decisionInbox: vi.fn(async () => ({ active: [], resolved: [] })),
    boards: vi.fn(async () => ({ boards: [] })),
    board: vi.fn(async () => ({ columns: [] }))
  }
}));

import { TooltipProvider } from '../HoverTooltip';
import { I18nProvider } from '../i18n';
import { MobileWorkPage } from '../mobile/MobileWorkPage';
import type { WorkstreamsController } from './useWorkstreams';
import { WorkstreamsView } from './WorkstreamsView';
import {
  resolveWorkstreamGroupMeta,
  toggleWorkstreamFilter,
  type WorkstreamFilter
} from './workstream-model';

const CJK_RE = /[\u4e00-\u9fff]/;

function makeMutationStub() {
  return {
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
    variables: undefined
  };
}

function makeHubStub(snapshot: WorkstreamsSnapshot | undefined): WorkstreamsController {
  return {
    query: { isPending: false, isError: false, refetch: vi.fn() } as unknown as WorkstreamsController['query'],
    snapshot,
    updateConfig: makeMutationStub() as unknown as WorkstreamsController['updateConfig'],
    sync: makeMutationStub() as unknown as WorkstreamsController['sync'],
    stop: makeMutationStub() as unknown as WorkstreamsController['stop'],
    chat: makeMutationStub() as unknown as WorkstreamsController['chat'],
    regenerate: makeMutationStub() as unknown as WorkstreamsController['regenerate'],
    setMode: makeMutationStub() as unknown as WorkstreamsController['setMode'],
    addPref: makeMutationStub() as unknown as WorkstreamsController['addPref'],
    deletePref: makeMutationStub() as unknown as WorkstreamsController['deletePref'],
    proposeByFilter: makeMutationStub() as unknown as WorkstreamsController['proposeByFilter'],
    applyProposal: makeMutationStub() as unknown as WorkstreamsController['applyProposal'],
    dismissProposal: makeMutationStub() as unknown as WorkstreamsController['dismissProposal'],
    restoreProposal: makeMutationStub() as unknown as WorkstreamsController['restoreProposal'],
    toggleLog: makeMutationStub() as unknown as WorkstreamsController['toggleLog'],
    update: makeMutationStub() as unknown as WorkstreamsController['update'],
    close: makeMutationStub() as unknown as WorkstreamsController['close'],
    reopen: makeMutationStub() as unknown as WorkstreamsController['reopen'],
    rework: makeMutationStub() as unknown as WorkstreamsController['rework']
  };
}

function makeWorkstream(id: string, overrides: Partial<WorkstreamView> = {}): WorkstreamView {
  return {
    id,
    title: `Workstream ${id}`,
    titleLocked: false,
    status: 'open',
    ball: 'ai_working',
    stage: 'Implementing',
    stageTrail: ['Align', 'Implement', 'Verify', 'Merge'],
    stageIndex: 1,
    progress: 'Running unit checks and refining UI polish.',
    nextAction: '',
    pinned: false,
    deliverables: [],
    cardIds: [],
    completionProposed: false,
    lastActivityAt: '2026-12-24T08:00:00.000Z',
    createdAt: '2026-12-20T08:00:00.000Z',
    updatedAt: '2026-12-24T08:00:00.000Z',
    tasks: [],
    sessions: [],
    pendingCards: [],
    ...overrides
  };
}

function makeSnapshot(workstreams: WorkstreamView[]): WorkstreamsSnapshot {
  return {
    workstreams,
    proposals: [],
    prefs: [],
    logs: [],
    steward: {
      enabled: true,
      autoTrack: true,
      includeRegularSessions: true,
      ancestorSessionIds: [],
      sessionState: 'idle',
      acp: true,
      llm: true,
      agentId: 'antigravity',
      agentName: 'Antigravity',
      availableAgents: [{ id: 'antigravity', name: 'Antigravity' }],
      model: 'rules',
      mode: 'manual_only',
      generation: 1,
      rounds: 2,
      maxRounds: 40,
      contextPercent: 18,
      callsToday: 2,
      dailyBudget: 60,
      syncing: false,
      usage: {
        sessionInputTokens: 1200,
        sessionOutputTokens: 320,
        sessionCacheReadTokens: 0,
        sessionTotalTokens: 1520,
        todayTotalTokens: 1520,
        todayTurns: 2,
        todayCostUsd: 0
      }
    }
  };
}

function makeRichWorkstreams(locale: 'zh-CN' | 'en-US'): WorkstreamView[] {
  const isZh = locale === 'zh-CN';
  return [
    makeWorkstream('ws_mine_review', {
      title: isZh ? '优化事项总览视觉层次' : 'Polish workstreams visual hierarchy',
      ball: 'user_review_merge',
      stage: isZh ? '待验收合入' : 'Review & merge',
      progress: isZh ? '单测与实机截图已就绪，等待你确认合入。' : 'Unit tests and screenshots ready for merge review.',
      nextAction: isZh ? '检查分支差异并合入 main' : 'Review branch diff and merge into main',
      deliverables: [{ kind: 'branch', label: 'feat/issue-175-workstreams-visual-polish', unmerged: true, aheadCount: 3 }],
      lastActivityAt: '2026-12-24T08:30:00.000Z'
    }),
    makeWorkstream('ws_mine_blocked', {
      title: isZh ? '新加坡节点 OAuth 令牌刷新失败' : 'Singapore node OAuth token refresh failed',
      ball: 'blocked',
      stage: isZh ? '已阻塞' : 'Blocked',
      progress: isZh ? '刷新接口返回 401，需要补充新密钥。' : 'Refresh endpoint returned 401; new credential required.',
      nextAction: isZh ? '更新节点凭据后重试' : 'Rotate node credential and retry',
      lastActivityAt: '2026-12-24T08:10:00.000Z'
    }),
    makeWorkstream('ws_ai_active', {
      title: isZh ? '补齐暗色模式静态守卫用例' : 'Expand dark mode consistency test suite',
      ball: 'ai_working',
      stage: isZh ? '执行中' : 'Implementing',
      progress: isZh ? '正在跑全量 vitest 与类型检查。' : 'Running full vitest and typecheck matrix.',
      lastActivityAt: '2026-12-24T08:20:00.000Z'
    }),
    makeWorkstream('ws_ready_1', {
      title: isZh ? '修复终端滚轮触控惯性' : 'Fix terminal touch scroll inertia',
      ball: 'ready_to_close',
      completionProposed: true,
      stage: isZh ? '可收尾' : 'Ready',
      progress: isZh ? '已合入并验证无回归。' : 'Merged and verified with zero regressions.',
      nextAction: isZh ? '确认完结该事项' : 'Confirm closing this workstream',
      lastActivityAt: '2026-12-24T07:50:00.000Z'
    }),
    makeWorkstream('ws_ready_2', {
      title: isZh ? '整理自定义选择器键盘导航' : 'Refine custom select keyboard navigation',
      ball: 'ready_to_close',
      completionProposed: true,
      stage: isZh ? '可收尾' : 'Ready',
      progress: isZh ? '键盘上下选择与回车确认已验证。' : 'Keyboard navigation and Enter confirm verified.',
      nextAction: isZh ? '确认完结该事项' : 'Confirm closing this workstream',
      lastActivityAt: '2026-12-24T07:40:00.000Z'
    }),
    makeWorkstream('ws_done_1', {
      title: isZh ? '发布 v0.4.45 版本归档' : 'Ship v0.4.45 release archive',
      status: 'done',
      ball: 'done',
      stage: isZh ? '已完结' : 'Done',
      progress: isZh ? '发包与变更日志已同步。' : 'Release package and changelog synced.',
      closedAt: '2026-12-23T12:00:00.000Z',
      lastActivityAt: '2026-12-23T12:00:00.000Z'
    })
  ];
}

function renderDesktop(locale: 'zh-CN' | 'en-US', workstreams: WorkstreamView[], initialFilter: WorkstreamFilter = 'all'): string {
  mockSnapshot = makeSnapshot(workstreams);
  const qc = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(
          TooltipProvider,
          null,
          createElement(WorkstreamsView, {
            initialFilter,
            onOpenSidebar: () => undefined,
            onAskMain: () => undefined,
            onOpenInbox: () => undefined,
            onOpenSession: () => undefined
          })
        )
      )
    )
  );
}

function renderMobile(locale: 'zh-CN' | 'en-US', workstreams: WorkstreamView[]): string {
  const snapshot = makeSnapshot(workstreams);
  const qc = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(MobileWorkPage, {
          hub: makeHubStub(snapshot),
          onOpenSteward: () => undefined,
          onOpenStewardTrace: () => undefined,
          onOpenWorkstream: () => undefined,
          onAskWorkstream: () => undefined,
          onGoInbox: () => undefined,
          onOpenSession: () => undefined,
          onToast: () => undefined
        })
      )
    )
  );
}

describe('Issue #175：事项总览分组视觉锚点与顶部筛选条可发现性', () => {
  it('筛选切换状态机：支持切换任意筛选项、二次点击切回全量、重复点击 all 保持稳定', () => {
    expect(toggleWorkstreamFilter('all', 'all')).toBe('all');
    expect(toggleWorkstreamFilter('all', 'mine')).toBe('mine');
    expect(toggleWorkstreamFilter('mine', 'mine')).toBe('all');
    expect(toggleWorkstreamFilter('mine', 'ready')).toBe('ready');
    expect(toggleWorkstreamFilter('ready', 'done')).toBe('done');
    expect(toggleWorkstreamFilter('done', 'done')).toBe('all');
    expect(toggleWorkstreamFilter('unmerged', 'all')).toBe('all');
  });

  it('分组语义元信息：准确区分正常轮到你、混合阻塞、全部阻塞与其余三组', () => {
    expect(resolveWorkstreamGroupMeta('mine', [{ ball: 'user_decision' }])).toEqual({
      tone: 'attn',
      blockedCount: 0,
      allBlocked: false
    });
    expect(resolveWorkstreamGroupMeta('mine', [{ ball: 'user_review_merge' }, { ball: 'blocked' }])).toEqual({
      tone: 'attn',
      blockedCount: 1,
      allBlocked: false
    });
    expect(resolveWorkstreamGroupMeta('mine', [{ ball: 'blocked' }])).toEqual({
      tone: 'danger',
      blockedCount: 1,
      allBlocked: true
    });
    expect(resolveWorkstreamGroupMeta('ai', [{ ball: 'ai_working' }])).toEqual({
      tone: 'ai',
      blockedCount: 0,
      allBlocked: false
    });
    expect(resolveWorkstreamGroupMeta('ready', [{ ball: 'ready_to_close' }])).toEqual({
      tone: 'ready',
      blockedCount: 0,
      allBlocked: false
    });
    expect(resolveWorkstreamGroupMeta('done', [{ ball: 'done' }])).toEqual({
      tone: 'done',
      blockedCount: 0,
      allBlocked: false
    });
  });

  it('WorkstreamsView 默认态（filter=all）显式高亮「进行中」筛选芯片、去除静态中点并清晰区分四个状态分组', () => {
    const html = renderDesktop('zh-CN', makeRichWorkstreams('zh-CN'), 'all');

    // 顶部筛选条：无静态中点分隔符，默认「进行中」显式激活，轮到你带克制琥珀，清除按钮默认不显示
    expect(html).toContain('data-testid="ws-filter-bar"');
    expect(html).toContain('role="toolbar"');
    expect(html).not.toContain('ui-ws-sep');
    expect(html).toMatch(/data-testid="ws-filter-all"[^>]*data-active="true"[^>]*aria-pressed="true"[^>]*ui-ws-pill-active/);
    expect(html).toMatch(/data-testid="ws-filter-mine"[^>]*data-active="false"[^>]*aria-pressed="false"[^>]*ui-ws-pill-attn/);
    expect(html).toContain('ui-ws-pill-dot-attn');
    expect(html).toMatch(/data-testid="ws-filter-unmerged"[^>]*data-active="false"[^>]*aria-pressed="false"/);
    expect(html).toMatch(/data-testid="ws-filter-ready"[^>]*data-active="false"[^>]*aria-pressed="false"/);
    expect(html).toMatch(/data-testid="ws-filter-done"[^>]*data-active="false"[^>]*aria-pressed="false"/);
    expect(html).not.toContain('data-testid="ws-filter-clear"');

    // 四个状态分组视觉锚点与边界：轮到你（琥珀+阻塞提示）/ AI 推进中（实心灰点）/ 可以收尾（空心墨环）/ 已完结（折叠箭头）
    expect(html).toMatch(/data-testid="ws-group-header-mine"[^>]*data-group-tone="attn"/);
    expect(html).toContain('data-testid="ws-group-dot-mine"');
    expect(html).toContain('ui-ws-dot-attn');
    expect(html).toContain('data-testid="ws-group-blocked-hint"');
    expect(html).toContain('1 项阻塞');

    expect(html).toMatch(/data-testid="ws-group-header-ai"[^>]*data-group-tone="ai"/);
    expect(html).toContain('ui-ws-group-dot-ai');
    expect(html).toMatch(/data-testid="ws-group-ai"[^>]*data-group-tone="ai"/);

    expect(html).toMatch(/data-testid="ws-group-header-ready"[^>]*data-group-tone="ready"/);
    expect(html).toContain('ui-ws-dot-ready');
    expect(html).toContain('data-testid="ws-ready-batch-propose"');

    expect(html).toMatch(/data-testid="ws-done-toggle"[^>]*data-group-tone="done"[^>]*aria-expanded="false"/);
    expect(html).toContain('mt-6 border-t border-zinc-200/80 pt-5');
  });

  it('WorkstreamsView 切换筛选态时激活态芯片、清除按钮与列表过滤结果同步更新', () => {
    const items = makeRichWorkstreams('zh-CN');

    const mineHtml = renderDesktop('zh-CN', items, 'mine');
    expect(mineHtml).toMatch(/data-testid="ws-filter-mine"[^>]*data-active="true"[^>]*aria-pressed="true"[^>]*ui-ws-pill-active/);
    expect(mineHtml).toMatch(/data-testid="ws-filter-all"[^>]*data-active="false"[^>]*aria-pressed="false"/);
    expect(mineHtml).toContain('data-testid="ws-filter-clear"');
    expect(mineHtml).toContain('data-testid="ws-group-mine"');
    expect(mineHtml).not.toContain('data-testid="ws-group-ai"');
    expect(mineHtml).not.toContain('data-testid="ws-group-ready"');
    expect(mineHtml).not.toContain('data-testid="ws-group-done"');

    const doneHtml = renderDesktop('zh-CN', items, 'done');
    expect(doneHtml).toMatch(/data-testid="ws-filter-done"[^>]*data-active="true"[^>]*aria-pressed="true"[^>]*ui-ws-pill-active/);
    expect(doneHtml).toContain('data-testid="ws-filter-clear"');
    expect(doneHtml).toContain('data-testid="ws-group-header-done"');
    expect(doneHtml).toContain('ui-ws-dot-done');
    expect(doneHtml).not.toContain('data-testid="ws-done-toggle"');

    // 零计数的筛选项采用静默态样式（仍可点击）
    const zeroUnmergedHtml = renderDesktop('zh-CN', [makeWorkstream('only_ai', { ball: 'ai_working' })], 'all');
    expect(zeroUnmergedHtml).toMatch(/data-testid="ws-filter-unmerged"[^>]*ui-ws-pill-zero/);
    expect(zeroUnmergedHtml).toMatch(/data-testid="ws-filter-mine"[^>]*ui-ws-pill-zero/);
  });

  it('轮到你分组内全部为阻塞事项时，分组标题直接升级为红色阻塞语义且不重复展示次级阻塞徽章', () => {
    const blockedOnlyHtml = renderDesktop('zh-CN', [
      makeWorkstream('b1', { title: '数据库迁移锁死', ball: 'blocked' })
    ]);
    expect(blockedOnlyHtml).toMatch(/data-testid="ws-group-header-mine"[^>]*data-group-tone="danger"/);
    expect(blockedOnlyHtml).toContain('ui-ws-dot-danger');
    expect(blockedOnlyHtml).toContain('ui-danger-text');
    expect(blockedOnlyHtml).toContain('ui-danger-soft');
    expect(blockedOnlyHtml).not.toContain('data-testid="ws-group-blocked-hint"');
  });

  it('双语零混杂：WorkstreamsView 与 MobileWorkPage 在 en-US 模式下零中文泄漏', () => {
    const enItems = makeRichWorkstreams('en-US');

    const desktopAllEn = renderDesktop('en-US', enItems, 'all');
    expect(desktopAllEn).toContain('Open');
    expect(desktopAllEn).toContain('Your turn');
    expect(desktopAllEn).toContain('Unmerged branches');
    expect(desktopAllEn).toContain('Ready to close');
    expect(desktopAllEn).toContain('AI working');
    expect(desktopAllEn).toContain('1 blocked');
    expect(desktopAllEn).toContain('Done');
    expect(desktopAllEn).toContain('Reopen or rework anytime');
    expect(CJK_RE.test(desktopAllEn), `Desktop WorkstreamsView en-US (all) leaked CJK`).toBe(false);

    const desktopFilteredEn = renderDesktop('en-US', enItems, 'ready');
    expect(desktopFilteredEn).toContain('Clear');
    expect(desktopFilteredEn).toContain('Draft batch close');
    expect(CJK_RE.test(desktopFilteredEn), `Desktop WorkstreamsView en-US (ready) leaked CJK`).toBe(false);

    const mobileEn = renderMobile('en-US', enItems);
    expect(mobileEn).toContain('data-testid="mobile-work-filter-bar"');
    expect(mobileEn).toContain('flex-wrap');
    expect(mobileEn).toContain('ui-ws-pill-attn');
    expect(mobileEn).toContain('ui-ws-group-dot-ai');
    expect(mobileEn).toContain('ui-ws-dot-ready');
    expect(mobileEn).toContain('1 blocked');
    expect(CJK_RE.test(mobileEn), `MobileWorkPage en-US leaked CJK`).toBe(false);
  });

  it('CSS 静态守卫：亮暗双主题筛选芯片与分组语义完整覆盖、保留 StewardInspector 下划线且遵守 reduced-motion', () => {
    const css = readFileSync(resolve(__dirname, './copilot-hub.css'), 'utf8');
    for (const token of [
      '.ui-danger-text',
      'html[data-theme="dark"] .ui-danger-text',
      '.ui-danger-soft',
      'html[data-theme="dark"] .ui-danger-soft',
      '.ui-ws-group-dot-ai',
      '.ui-ws-seg-on::after',
      '.ui-ws-pill {',
      '.ui-ws-pill:hover',
      '.ui-ws-pill-zero',
      '.ui-ws-pill-attn',
      '.ui-ws-pill-active',
      'html[data-theme="dark"] .ui-ws-pill {',
      'html[data-theme="dark"] .ui-ws-pill-zero',
      'html[data-theme="dark"] .ui-ws-pill-attn',
      'html[data-theme="dark"] .ui-ws-pill-active',
      '.ui-ws-pill-dot-attn',
      'html[data-theme="dark"] .ui-ws-pill-active .ui-ws-pill-dot-attn'
    ]) {
      expect(css, `copilot-hub.css missing required rule: ${token}`).toContain(token);
    }
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.ui-ws-pill,\s*\.ui-ws-pill:hover,\s*\.ui-ws-done-toggle,\s*\.ui-ws-done-chevron\s*\{\s*transition:\s*none;/);
  });
});
