import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@agent-dock/agent-dock-shared';
import type { AssistantTask } from '../api';
import { TooltipProvider } from '../HoverTooltip';
import { I18nProvider, resetLocaleForTest, setLocalePreference } from '../i18n';
import { buildStickyNoteContextMenuEntries, StickyNote } from './StickyNote';
import { resolveTaskOpenPlan } from './task-open';

const CJK_RE = /[\u4e00-\u9fff]/;

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
});

function makeTask(overrides: Partial<AssistantTask> = {}): AssistantTask {
  return {
    id: 'atask_demo_1',
    title: 'Implement sticky note action bar',
    notes: '',
    doneWhen: ['Action order matches spec'],
    state: 'running',
    sessionId: 'ses_side_1',
    ownerSessionId: 'ses_main',
    agentId: 'codex',
    cwd: '/Users/codeax/workspace/agent-dock',
    plan: false,
    round: 0,
    createdAt: '2026-12-24T04:00:00Z',
    updatedAt: '2026-12-24T04:10:00Z',
    ...overrides
  };
}

function renderStickyNote(options: {
  task?: AssistantTask;
  expanded?: boolean;
  locale?: Locale;
  kittenName?: string;
  ownerLabel?: string;
  mainSessionId?: string;
}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mainSessionId = options.mainSessionId ?? 'ses_main';
  qc.setQueryData(['assistant-state'], {
    mainSessionId,
    mainSession: null,
    companion: { name: options.kittenName ?? (options.locale === 'en-US' ? 'Mochi' : '小A同学') },
    tasks: [],
    watches: [],
    drafts: []
  });
  const task = options.task ?? makeTask();
  const locale = options.locale ?? 'zh-CN';
  setLocalePreference(locale, { syncServer: false });
  const node = createElement(
    QueryClientProvider,
    { client: qc },
    createElement(
      I18nProvider,
      { locale },
      createElement(
        TooltipProvider,
        null,
        createElement(StickyNote, {
          task,
          index: 0,
          expanded: options.expanded ?? false,
          kittenName: options.kittenName ?? (locale === 'en-US' ? 'Mochi' : '小A同学'),
          ownerLabel: options.ownerLabel,
          now: Date.parse('2026-12-24T04:15:00Z'),
          onToggle: () => {}
        })
      )
    )
  );
  return renderToStaticMarkup(node);
}

function extractActionOrder(html: string): string[] {
  return [...html.matchAll(/data-note-action="([^"]+)"/g)].map(match => match[1]!);
}

describe('StickyNote action bar layout, hierarchy, copy & context menu (#169)', () => {
  it('places Ask leftmost, followed by Side Open and Jump Open, with identical order in collapsed and expanded states', () => {
    const task = makeTask({ adopted: true });
    const collapsedHtml = renderStickyNote({ task, expanded: false, locale: 'zh-CN' });
    const expandedHtml = renderStickyNote({ task, expanded: true, locale: 'zh-CN' });

    const expectedOrder = ['ask', 'side-open', 'jump-open', 'release', 'cancel'];
    expect(extractActionOrder(collapsedHtml)).toEqual(expectedOrder);
    expect(extractActionOrder(expandedHtml)).toEqual(expectedOrder);

    // Side-open must never be hidden on < 1024px viewports (PaneHost supports narrow overlay drawer)
    expect(collapsedHtml).not.toContain('max-lg:hidden');
    expect(expandedHtml).not.toContain('max-lg:hidden');

    // Visual hierarchy in expanded state: Ask is primary, Side Open is secondary, Jump Open is tertiary
    expect(expandedHtml).toMatch(/data-note-action="ask"[^>]*data-primary=""/);
    expect(expandedHtml).toMatch(/data-note-action="side-open"[^>]*data-secondary=""/);
    expect(expandedHtml).not.toMatch(/data-note-action="jump-open"[^>]*data-primary/);

    // Collapsed hover strip keeps uniform subtle buttons (no heavy solid fill on normal notes)
    expect(collapsedHtml).not.toMatch(/data-note-action="ask"[^>]*data-primary/);
    expect(collapsedHtml).not.toMatch(/data-note-action="side-open"[^>]*data-secondary/);

    // Icons & clear Chinese copy (no legacy "打开侧边会话" / "副屏")
    expect(expandedHtml).toContain('lucide-message-circle-heart');
    expect(expandedHtml).toContain('lucide-panel-right-open');
    expect(expandedHtml).toContain('lucide-external-link');
    expect(expandedHtml).toContain('问问小A同学');
    expect(expandedHtml).toContain('侧边打开');
    expect(expandedHtml).toContain('跳转打开');
    expect(expandedHtml).not.toContain('打开侧边会话');
    expect(expandedHtml).not.toContain('打开对应的侧边会话');
  });

  it('keeps Ask leftmost on pending plan notes while highlighting Start Plan as primary CTA', () => {
    const plannedTask = makeTask({
      sessionId: undefined,
      plan: true,
      notes: '1. Audit layout\n2. Ship fix',
      state: 'review'
    });
    const expandedHtml = renderStickyNote({ task: plannedTask, expanded: true, locale: 'zh-CN' });

    expect(extractActionOrder(expandedHtml)).toEqual(['ask', 'start-plan', 'cancel']);
    expect(expandedHtml).not.toMatch(/data-note-action="ask"[^>]*data-primary/);
    expect(expandedHtml).toMatch(/data-note-action="start-plan"[^>]*data-primary=""/);
  });

  it('renders complete, CJK-free en-US action bar labels and aria-labels', () => {
    const task = makeTask({
      title: 'Fix side pane layout',
      doneWhen: ['Verified on narrow viewport'],
      adopted: true
    });
    const enHtml = renderStickyNote({ task, expanded: true, locale: 'en-US', kittenName: 'Mochi' });

    expect(extractActionOrder(enHtml)).toEqual(['ask', 'side-open', 'jump-open', 'release', 'cancel']);
    expect(enHtml).toContain('Ask Mochi');
    expect(enHtml).toContain('Side Pane');
    expect(enHtml).toContain('Open Full');
    expect(enHtml).toContain('Release');
    expect(enHtml).toContain('Cancel');
    expect(CJK_RE.test(enHtml), `Unexpected CJK text in en-US StickyNote:\n${enHtml}`).toBe(false);

    // Non-main SuperAgent owner note renders "问调度" / "Ask Host" cleanly
    const superTask = makeTask({ ownerSessionId: 'ses_super_orch' });
    const superZhHtml = renderStickyNote({ task: superTask, expanded: true, locale: 'zh-CN', ownerLabel: '调度器A' });
    const superEnHtml = renderStickyNote({ task: superTask, expanded: true, locale: 'en-US', ownerLabel: 'Orchestrator A' });
    expect(superZhHtml).toContain('问调度');
    expect(superEnHtml).toContain('Ask Host');
    expect(CJK_RE.test(superEnHtml)).toBe(false);
  });

  it('synchronizes right-click context menu order, bilingual copy, and callbacks with action bar', () => {
    const onAsk = vi.fn();
    const onOpenPane = vi.fn();
    const onOpenPrimary = vi.fn();
    const onStart = vi.fn();
    const onRelease = vi.fn();
    const onCancel = vi.fn();

    const zhEntries = buildStickyNoteContextMenuEntries({
      task: makeTask({ adopted: true }),
      closed: false,
      displayTitle: '排查便签操作栏',
      isNonMainOwner: false,
      effectiveOwnerName: '小A同学',
      kittenName: '小A同学',
      locale: 'zh-CN',
      startPending: false,
      releasePending: false,
      cancelPending: false,
      onAsk,
      onOpenPane,
      onOpenPrimary,
      onStart,
      onRelease,
      onCancel
    });

    const zhItems = zhEntries.filter(entry => entry.kind === 'item');
    expect(zhItems.slice(0, 3).map(item => item.id)).toEqual([
      'note-ask-owner',
      'note-open-pane',
      'note-open-session'
    ]);
    expect(zhItems.slice(0, 3).map(item => item.label)).toEqual([
      '问问小A同学',
      '侧边打开（右侧副屏）',
      '跳转打开（切换主视图）'
    ]);
    expect(zhItems.some(item => item.label.includes('打开侧边会话'))).toBe(false);

    // Invoke menu actions to confirm side-open routes to pane and jump-open routes to primary
    const dummyCtx = {
      close: vi.fn(),
      notify: vi.fn(),
      showManualCopy: vi.fn()
    };
    zhItems[0]!.onSelect(dummyCtx);
    zhItems[1]!.onSelect(dummyCtx);
    zhItems[2]!.onSelect(dummyCtx);
    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(onOpenPane).toHaveBeenCalledTimes(1);
    expect(onOpenPrimary).toHaveBeenCalledTimes(1);

    const enEntries = buildStickyNoteContextMenuEntries({
      task: makeTask({ adopted: true }),
      closed: false,
      displayTitle: 'Audit sticky actions',
      isNonMainOwner: false,
      effectiveOwnerName: 'Mochi',
      kittenName: 'Mochi',
      locale: 'en-US',
      startPending: false,
      releasePending: false,
      cancelPending: false,
      onAsk,
      onOpenPane,
      onOpenPrimary,
      onStart,
      onRelease,
      onCancel
    });
    const enItems = enEntries.filter(entry => entry.kind === 'item');
    expect(enItems.slice(0, 3).map(item => item.label)).toEqual([
      'Ask Mochi',
      'Open in Side Pane (Right)',
      'Jump to Session (Main View)'
    ]);
    for (const item of enItems) {
      expect(CJK_RE.test(item.label), `Stray CJK in en-US menu item "${item.id}": ${item.label}`).toBe(false);
    }
  });
});

describe('resolveTaskOpenPlan routing decision (#169)', () => {
  const baseTask = makeTask({ id: 'atask_1', sessionId: 'ses_side', ownerSessionId: 'ses_main' });

  it('highlights the note when the task has no bound sessionId yet', () => {
    expect(
      resolveTaskOpenPlan(makeTask({ id: 'atask_plan', sessionId: undefined }), 'pane', {
        routeMode: 'main',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: 'ses_main',
        mainSessionId: 'ses_main'
      })
    ).toEqual({ action: 'highlight-note', taskId: 'atask_plan' });
  });

  it('always switches primary view for explicit primary (Jump Open) mode', () => {
    expect(
      resolveTaskOpenPlan(baseTask, 'primary', {
        routeMode: 'main',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: 'ses_main',
        mainSessionId: 'ses_main'
      })
    ).toEqual({ action: 'open-primary', sessionId: 'ses_side' });

    expect(
      resolveTaskOpenPlan(baseTask, 'primary', {
        routeMode: 'session',
        boardActive: true,
        projectBoardActive: false,
        primarySessionId: 'ses_other',
        mainSessionId: 'ses_main'
      })
    ).toEqual({ action: 'open-primary', sessionId: 'ses_side' });
  });

  it('stays in current view and opens right pane when already viewing main or another session', () => {
    // Viewing main session
    expect(
      resolveTaskOpenPlan(baseTask, 'pane', {
        routeMode: 'main',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: 'ses_main',
        mainSessionId: 'ses_main'
      })
    ).toEqual({
      action: 'open-in-pane',
      hostSessionId: 'ses_main',
      targetSessionId: 'ses_side',
      switchHost: false,
      hostIsMain: true
    });

    // Viewing another ordinary session
    expect(
      resolveTaskOpenPlan(baseTask, 'pane', {
        routeMode: 'session',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: 'ses_other',
        mainSessionId: 'ses_main'
      })
    ).toEqual({
      action: 'open-in-pane',
      hostSessionId: 'ses_other',
      targetSessionId: 'ses_side',
      switchHost: false,
      hostIsMain: false
    });
  });

  it('switches left pane back to host/main session and opens target in right pane from Board, Project Board, Home, or same session', () => {
    // From Kanban Board (even if primarySessionId still holds a previous ordinary session)
    expect(
      resolveTaskOpenPlan(baseTask, 'pane', {
        routeMode: 'session',
        boardActive: true,
        projectBoardActive: false,
        primarySessionId: 'ses_other',
        mainSessionId: 'ses_main'
      })
    ).toEqual({
      action: 'open-in-pane',
      hostSessionId: 'ses_main',
      targetSessionId: 'ses_side',
      switchHost: true,
      hostIsMain: true
    });

    // From Project Summary Board
    expect(
      resolveTaskOpenPlan(baseTask, 'pane', {
        routeMode: 'main',
        boardActive: false,
        projectBoardActive: true,
        primarySessionId: 'ses_main',
        mainSessionId: 'ses_main'
      })
    ).toEqual({
      action: 'open-in-pane',
      hostSessionId: 'ses_main',
      targetSessionId: 'ses_side',
      switchHost: true,
      hostIsMain: true
    });

    // From Home (/new) with no active primarySessionId
    expect(
      resolveTaskOpenPlan(baseTask, 'pane', {
        routeMode: 'home',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: undefined,
        mainSessionId: 'ses_main'
      })
    ).toEqual({
      action: 'open-in-pane',
      hostSessionId: 'ses_main',
      targetSessionId: 'ses_side',
      switchHost: true,
      hostIsMain: true
    });

    // Already viewing the target side session itself -> switch left back to main, open target in right pane
    expect(
      resolveTaskOpenPlan(baseTask, 'pane', {
        routeMode: 'session',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: 'ses_side',
        mainSessionId: 'ses_main'
      })
    ).toEqual({
      action: 'open-in-pane',
      hostSessionId: 'ses_main',
      targetSessionId: 'ses_side',
      switchHost: true,
      hostIsMain: true
    });
  });

  it('restores the SuperAgent ownerSessionId as left host when opening a non-main orchestrated task from non-session or same-session views', () => {
    const superTask = makeTask({
      id: 'atask_super',
      sessionId: 'ses_worker',
      ownerSessionId: 'ses_super_orch'
    });
    const known = new Set(['ses_main', 'ses_super_orch', 'ses_worker']);

    expect(
      resolveTaskOpenPlan(superTask, 'pane', {
        routeMode: 'session',
        boardActive: true,
        projectBoardActive: false,
        primarySessionId: 'ses_main',
        mainSessionId: 'ses_main',
        knownSessionIds: known,
        sessionsLoaded: true
      })
    ).toEqual({
      action: 'open-in-pane',
      hostSessionId: 'ses_super_orch',
      targetSessionId: 'ses_worker',
      switchHost: true,
      hostIsMain: false
    });

    // If task came from a retired ancestor main session, prefer the live active mainSessionId
    const handedOffTask = makeTask({
      id: 'atask_old',
      sessionId: 'ses_worker_old',
      ownerSessionId: 'ses_main_gen1'
    });
    expect(
      resolveTaskOpenPlan(handedOffTask, 'pane', {
        routeMode: 'home',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: undefined,
        mainSessionId: 'ses_main_gen2',
        ancestorSessionIds: ['ses_main_gen1']
      })
    ).toEqual({
      action: 'open-in-pane',
      hostSessionId: 'ses_main_gen2',
      targetSessionId: 'ses_worker_old',
      switchHost: true,
      hostIsMain: true
    });
  });

  it('still opens in right pane when sessions list has not refreshed the target session yet', () => {
    const freshTask = makeTask({
      id: 'atask_fresh',
      sessionId: 'ses_brand_new',
      ownerSessionId: 'ses_main'
    });
    // knownSessionIds does not yet contain ses_brand_new
    const known = new Set(['ses_main']);

    expect(
      resolveTaskOpenPlan(freshTask, 'pane', {
        routeMode: 'main',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: 'ses_main',
        mainSessionId: 'ses_main',
        knownSessionIds: known,
        sessionsLoaded: true
      })
    ).toEqual({
      action: 'open-in-pane',
      hostSessionId: 'ses_main',
      targetSessionId: 'ses_brand_new',
      switchHost: false,
      hostIsMain: true
    });
  });

  it('gracefully falls back to open-primary when no distinct host exists or on phone shell', () => {
    expect(
      resolveTaskOpenPlan(makeTask({ sessionId: 'ses_only', ownerSessionId: undefined }), 'pane', {
        routeMode: 'home',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: undefined,
        mainSessionId: undefined
      })
    ).toEqual({ action: 'open-primary', sessionId: 'ses_only' });

    expect(
      resolveTaskOpenPlan(baseTask, 'pane', {
        routeMode: 'main',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: 'ses_main',
        mainSessionId: 'ses_main',
        isPhone: true
      })
    ).toEqual({ action: 'open-primary', sessionId: 'ses_side' });
  });

  it('preserves auto behavior (pane while viewing main, primary otherwise including boards)', () => {
    expect(
      resolveTaskOpenPlan(baseTask, 'auto', {
        routeMode: 'main',
        boardActive: false,
        projectBoardActive: false,
        primarySessionId: 'ses_main',
        mainSessionId: 'ses_main'
      })
    ).toEqual({
      action: 'open-in-pane',
      hostSessionId: 'ses_main',
      targetSessionId: 'ses_side',
      switchHost: false,
      hostIsMain: true
    });

    expect(
      resolveTaskOpenPlan(baseTask, 'auto', {
        routeMode: 'main',
        boardActive: false,
        projectBoardActive: true,
        primarySessionId: 'ses_main',
        mainSessionId: 'ses_main'
      })
    ).toEqual({ action: 'open-primary', sessionId: 'ses_side' });
  });
});
