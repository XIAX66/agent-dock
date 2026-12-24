import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Session } from './api';
import { groupSessions, groupSessionsByTime } from './session-groups';
import {
  buildVirtualLayout,
  computeScrollToIndexOffset,
  computeVirtualWindow,
  findAdjacentFocusableIndex
} from './virtual-list-engine';
import {
  buildDesktopFlatSessionRows,
  buildDesktopProjectRows,
  buildDesktopRegularRows,
  buildMobileProjectRows,
  buildMobileSearchRows,
  buildMobileTimeRows,
  DESKTOP_AGENT_HEADER_HEIGHT,
  DESKTOP_SESSION_ROW_HEIGHT,
  DESKTOP_TIME_GROUP_HEADER_GAP_HEIGHT,
  DESKTOP_TIME_GROUP_HEADER_HEIGHT,
  DESKTOP_WORKSPACE_EMPTY_HEIGHT,
  DESKTOP_WORKSPACE_HEADER_HEIGHT,
  MOBILE_FOOTER_HINT_HEIGHT,
  MOBILE_KITTEN_CARD_HEIGHT,
  MOBILE_SEARCH_ROW_HEIGHT,
  MOBILE_SECTION_HEADER_HEIGHT,
  MOBILE_SESSION_ROW_HEIGHT,
  MOBILE_TIME_GROUP_HEADER_HEIGHT
} from './session-virtual-rows';
import {
  clampSidebarSplitRatio,
  computeSidebarTimeViewPaneLayout,
  computeSplitRatioFromPointer,
  DEFAULT_SIDEBAR_TIME_SPLIT_RATIO,
  DESKTOP_PINNED_MAX_VISIBLE_ROWS,
  getSidebarFocusToggleMeta,
  MAX_SIDEBAR_TIME_SPLIT_RATIO,
  MIN_SIDEBAR_TIME_SPLIT_RATIO,
  nudgeSidebarSplitRatio,
  resolveMobileTimeSectionTab,
  toggleSidebarFocusSection
} from './sidebar-split-layout';
import { computeSessionHoverCardPosition } from './SidebarSessionHoverOverlay';
import { VirtualScrollArea } from './VirtualScrollArea';

const sourceDir = dirname(fileURLToPath(import.meta.url));

function makeSession(index: number, over: Partial<Session> = {}): Session {
  const iso = new Date(Date.UTC(2026, 11, 22, 8, 0, 0) - index * 60_000).toISOString();
  return {
    id: `ses_${index}`,
    agentId: index % 2 === 0 ? 'codex' : 'claude',
    state: 'idle',
    cwd: `/workspace/repo-${index % 4}`,
    runId: `run_${index}`,
    title: `会话 ${index}`,
    createdAt: iso,
    updatedAt: iso,
    lastMessageAt: iso,
    ...over
  };
}

describe('Issue #151: Variable-height virtual list engine', () => {
  it('handles empty and small lists without out-of-bounds indices', () => {
    const emptyLayout = buildVirtualLayout([]);
    expect(emptyLayout.totalHeight).toBe(0);
    expect(computeVirtualWindow({ layout: emptyLayout, scrollTop: 100, viewportHeight: 400 })).toEqual({
      startIndex: 0,
      endIndex: 0,
      mountedIndices: [],
      totalHeight: 0,
      clampedScrollTop: 0
    });

    const single = buildVirtualLayout([{ key: 'a', height: 34 }]);
    const win = computeVirtualWindow({ layout: single, scrollTop: 0, viewportHeight: 300, overscan: 4 });
    expect(win.mountedIndices).toEqual([0]);
    expect(win.totalHeight).toBe(34);
  });

  it('mounts only a tight viewport window + overscan for 700 variable-height rows and tracks mid/bottom scroll cleanly', () => {
    const items = Array.from({ length: 700 }, (_, i) => ({
      key: `row_${i}`,
      height: i % 25 === 0 ? 24 : 34
    }));
    const layout = buildVirtualLayout(items);
    expect(layout.count).toBe(700);
    expect(layout.offsets[700]).toBe(layout.totalHeight);

    const topWin = computeVirtualWindow({ layout, scrollTop: 0, viewportHeight: 340, overscan: 5 });
    expect(topWin.startIndex).toBe(0);
    expect(topWin.mountedIndices.length).toBeLessThanOrEqual(20);
    expect(topWin.mountedIndices.length).toBeGreaterThanOrEqual(10);

    const midScroll = Math.floor(layout.totalHeight / 2);
    const midWin = computeVirtualWindow({ layout, scrollTop: midScroll, viewportHeight: 340, overscan: 5 });
    expect(midWin.startIndex).toBeGreaterThan(300);
    expect(midWin.endIndex).toBeLessThan(400);
    expect(midWin.mountedIndices.length).toBeLessThanOrEqual(24);

    const bottomWin = computeVirtualWindow({
      layout,
      scrollTop: layout.totalHeight + 9999,
      viewportHeight: 340,
      overscan: 5
    });
    expect(bottomWin.endIndex).toBe(700);
    expect(bottomWin.mountedIndices.at(-1)).toBe(699);
    expect(bottomWin.clampedScrollTop).toBe(layout.totalHeight - 340);
  });

  it('clamps overscrolled offsets safely when filtered/collapsed lists shrink', () => {
    const shrunk = buildVirtualLayout([
      { key: 'a', height: 34 },
      { key: 'b', height: 34 },
      { key: 'c', height: 34 }
    ]);
    const win = computeVirtualWindow({ layout: shrunk, scrollTop: 9_000, viewportHeight: 400, overscan: 4 });
    expect(win.clampedScrollTop).toBe(0);
    expect(win.mountedIndices).toEqual([0, 1, 2]);
  });

  it('retains off-screen extraIndices (dragged / renaming rows) in sorted deduplicated order', () => {
    const layout = buildVirtualLayout(Array.from({ length: 200 }, (_, i) => ({ key: `k${i}`, height: 34 })));
    const win = computeVirtualWindow({
      layout,
      scrollTop: 3400, // around index 100
      viewportHeight: 340,
      overscan: 3,
      extraIndices: [180, 2, 102, 2, -1, 999]
    });
    expect(win.mountedIndices[0]).toBe(2);
    expect(win.mountedIndices.at(-1)).toBe(180);
    expect(new Set(win.mountedIndices).size).toBe(win.mountedIndices.length);
  });

  it('computes exact scrollToIndex offsets for auto / start / center without jitter when already visible', () => {
    const layout = buildVirtualLayout(Array.from({ length: 100 }, (_, i) => ({ key: `k${i}`, height: 34 })));
    // Already visible item -> returns null (zero scroll jump)
    expect(computeScrollToIndexOffset({ layout, index: 5, scrollTop: 0, viewportHeight: 340, align: 'auto' })).toBeNull();
    // Below viewport -> scrolls down just enough + padding
    const down = computeScrollToIndexOffset({ layout, index: 50, scrollTop: 0, viewportHeight: 340, align: 'auto', padding: 4 });
    expect(down).toBe(51 * 34 - 340 + 4);
    // Above viewport -> scrolls up to itemTop - padding
    const up = computeScrollToIndexOffset({ layout, index: 10, scrollTop: 1000, viewportHeight: 340, align: 'auto', padding: 4 });
    expect(up).toBe(10 * 34 - 4);
    // Center align
    const centered = computeScrollToIndexOffset({ layout, index: 50, scrollTop: 0, viewportHeight: 340, align: 'center' });
    expect(centered).toBe(Math.round(50 * 34 - (340 - 34) / 2));
  });

  it('skips non-focusable headers during keyboard ArrowUp / ArrowDown / Home / End navigation', () => {
    const items = [
      { kind: 'header' },
      { kind: 'row', id: 1 },
      { kind: 'row', id: 2 },
      { kind: 'header' },
      { kind: 'row', id: 3 }
    ] as const;
    const focusable = (item: (typeof items)[number]) => item.kind === 'row';
    expect(findAdjacentFocusableIndex(items, 1, 'next', focusable)).toBe(2);
    expect(findAdjacentFocusableIndex(items, 2, 'next', focusable)).toBe(4);
    expect(findAdjacentFocusableIndex(items, 4, 'prev', focusable)).toBe(2);
    expect(findAdjacentFocusableIndex(items, 4, 'first', focusable)).toBe(1);
    expect(findAdjacentFocusableIndex(items, 1, 'last', focusable)).toBe(4);
    expect(findAdjacentFocusableIndex(items, 1, 'prev', focusable)).toBe(-1);
  });
});

describe('Issue #151: Flat virtual row models (Desktop & Mobile)', () => {
  it('flattens Desktop regular time groups with exact first vs subsequent header heights', () => {
    const now = new Date('2026-12-22T12:00:00.000Z');
    const today = makeSession(1, { lastMessageAt: '2026-12-22T10:00:00.000Z', updatedAt: '2026-12-22T10:00:00.000Z' });
    const yesterday = makeSession(2, { lastMessageAt: '2026-12-21T10:00:00.000Z', updatedAt: '2026-12-21T10:00:00.000Z' });
    const groups = groupSessionsByTime([today, yesterday], now, 'zh-CN');
    const rows = buildDesktopRegularRows(groups);

    expect(rows.map(r => [r.kind, r.height])).toEqual([
      ['time-header', DESKTOP_TIME_GROUP_HEADER_HEIGHT],
      ['session', DESKTOP_SESSION_ROW_HEIGHT],
      ['time-header', DESKTOP_TIME_GROUP_HEADER_GAP_HEIGHT],
      ['session', DESKTOP_SESSION_ROW_HEIGHT]
    ]);
  });

  it('omits collapsed workspace/agent children in Desktop Project View flat rows and preserves side-chats', () => {
    const parent = makeSession(1, { cwd: '/repo/a', agentId: 'codex' });
    const child = makeSession(2, { cwd: '/repo/a', agentId: 'claude', source: 'side-chat', sourceId: parent.id });
    const other = makeSession(3, { cwd: '/repo/b', agentId: 'codex' });
    const groups = [
      ...groupSessions([parent, child, other]),
      { cwd: '/repo/empty', label: 'empty', latest: '2026-12-20T00:00:00.000Z', agents: [] }
    ];

    const expanded = buildDesktopProjectRows({
      workspaces: groups,
      collapsedWorkspaces: new Set(),
      collapsedAgentGroups: new Set(),
      isBusy: () => false
    });
    expect(expanded.map(r => [r.kind, r.height])).toEqual([
      ['workspace-header', DESKTOP_WORKSPACE_HEADER_HEIGHT],
      ['agent-header', DESKTOP_AGENT_HEADER_HEIGHT],
      ['project-session', DESKTOP_SESSION_ROW_HEIGHT],
      ['project-session', DESKTOP_SESSION_ROW_HEIGHT],
      ['workspace-header', DESKTOP_WORKSPACE_HEADER_HEIGHT],
      ['agent-header', DESKTOP_AGENT_HEADER_HEIGHT],
      ['project-session', DESKTOP_SESSION_ROW_HEIGHT],
      ['workspace-header', DESKTOP_WORKSPACE_HEADER_HEIGHT],
      ['workspace-empty', DESKTOP_WORKSPACE_EMPTY_HEIGHT]
    ]);

    // Collapsing /repo/a drops its agent header, parent, and side-chat completely (0 mounted children)
    const collapsed = buildDesktopProjectRows({
      workspaces: groups,
      collapsedWorkspaces: new Set(['/repo/a']),
      collapsedAgentGroups: new Set(['/repo/b\0codex']),
      isBusy: () => false
    });
    expect(collapsed.map(r => r.kind)).toEqual([
      'workspace-header',
      'workspace-header',
      'agent-header',
      'workspace-header',
      'workspace-empty'
    ]);
  });

  it('builds section-scoped Mobile Time, Project, and Search virtual rows cleanly', () => {
    const now = new Date('2026-12-22T12:00:00.000Z');
    const pinned = [makeSession(0, { pinnedAt: '2026-12-22T11:00:00.000Z' })];
    const regular = [makeSession(1, { lastMessageAt: '2026-12-22T10:00:00.000Z', updatedAt: '2026-12-22T10:00:00.000Z' })];
    const mainTasks = [makeSession(2)];
    const machine = [makeSession(3)];
    const regularGroups = groupSessionsByTime(regular, now, 'zh-CN');

    const regRows = buildMobileTimeRows({
      activeTab: 'regular',
      pinned,
      regularGroups,
      mainTasks,
      machine,
      hasAnyOrdinarySession: true
    });
    expect(regRows.map(r => [r.kind, r.height])).toEqual([
      ['kitten-card', MOBILE_KITTEN_CARD_HEIGHT],
      ['pinned-header', MOBILE_SECTION_HEADER_HEIGHT],
      ['session', MOBILE_SESSION_ROW_HEIGHT],
      ['time-header', MOBILE_TIME_GROUP_HEADER_HEIGHT],
      ['session', MOBILE_SESSION_ROW_HEIGHT],
      ['footer-hint', MOBILE_FOOTER_HINT_HEIGHT]
    ]);

    const taskRows = buildMobileTimeRows({
      activeTab: 'mainTasks',
      pinned,
      regularGroups,
      mainTasks,
      machine,
      hasAnyOrdinarySession: true
    });
    expect(taskRows.map(r => r.kind)).toEqual(['kitten-card', 'session', 'footer-hint']);
    expect(taskRows[1]?.kind === 'session' ? taskRows[1].inMainTasksSection : false).toBe(true);

    const projectRows = buildMobileProjectRows({
      projectGroups: groupSessions([...pinned, ...regular]),
      hasAnyOrdinarySession: true
    });
    expect(projectRows[0]?.kind).toBe('kitten-card');
    expect(projectRows.some(r => r.kind === 'workspace-header')).toBe(true);

    const searchRows = buildMobileSearchRows([{ session: regular[0]!, agentName: 'Codex' }]);
    expect(searchRows).toHaveLength(1);
    expect(searchRows[0]?.height).toBe(MOBILE_SEARCH_ROW_HEIGHT);
  });

  it('isolates Desktop and Mobile project virtual rows by composite (nodeId, cwd) key', () => {
    const localSession = makeSession(10, { cwd: '/shared/repo', agentId: 'codex' });
    const remoteSession = makeSession(11, {
      cwd: '/shared/repo',
      agentId: 'claude',
      nodeId: 'node_mac',
      nodeName: 'worker-mac'
    });
    const groups = groupSessions([localSession, remoteSession]);
    expect(groups).toHaveLength(2);

    // Collapsing local /shared/repo MUST NOT collapse remote node_mac /shared/repo
    const desktopRows = buildDesktopProjectRows({
      workspaces: groups,
      collapsedWorkspaces: new Set(['/shared/repo']),
      collapsedAgentGroups: new Set(),
      isBusy: () => false
    });
    expect(desktopRows.map(row => row.key)).toEqual([
      'ws:/shared/repo',
      'ws:remote:node_mac:/shared/repo',
      'ag:remote:node_mac:/shared/repo\0claude',
      'ps:ses_11'
    ]);

    const mobileRows = buildMobileProjectRows({
      projectGroups: groups,
      hasAnyOrdinarySession: true
    });
    const mobileHeaders = mobileRows.filter(row => row.kind === 'workspace-header');
    expect(mobileHeaders.map(row => [row.key, row.nodeId, row.nodeName])).toEqual([
      ['mobile:ws:/shared/repo', undefined, undefined],
      ['mobile:ws:remote:node_mac:/shared/repo', 'node_mac', 'worker-mac']
    ]);
  });
});

describe('Issue #152: Independent fixed split-pane layout & mobile degradation', () => {
  it('clamps split ratios from storage, pointer drag, and keyboard nudges', () => {
    expect(clampSidebarSplitRatio(undefined)).toBe(DEFAULT_SIDEBAR_TIME_SPLIT_RATIO);
    expect(clampSidebarSplitRatio(NaN)).toBe(DEFAULT_SIDEBAR_TIME_SPLIT_RATIO);
    expect(clampSidebarSplitRatio(0.05)).toBe(MIN_SIDEBAR_TIME_SPLIT_RATIO);
    expect(clampSidebarSplitRatio(0.95)).toBe(MAX_SIDEBAR_TIME_SPLIT_RATIO);

    expect(computeSplitRatioFromPointer({ pointerY: 300, containerTop: 100, containerHeight: 400 })).toBe(0.5);
    expect(computeSplitRatioFromPointer({ pointerY: 105, containerTop: 100, containerHeight: 400 })).toBe(MIN_SIDEBAR_TIME_SPLIT_RATIO);
    expect(computeSplitRatioFromPointer({ pointerY: 495, containerTop: 100, containerHeight: 400 })).toBe(MAX_SIDEBAR_TIME_SPLIT_RATIO);

    expect(nudgeSidebarSplitRatio(0.5, 0.05)).toBe(0.55);
    expect(nudgeSidebarSplitRatio(MAX_SIDEBAR_TIME_SPLIT_RATIO, 0.1)).toBe(MAX_SIDEBAR_TIME_SPLIT_RATIO);
  });

  it('supports 1-click focus section <-> restore dual-pane split using existing sectionCollapsed state', () => {
    const bothOpen = { regular: false, mainTasks: false, machine: true };
    expect(getSidebarFocusToggleMeta(bothOpen, 'regular').isFocusedSolo).toBe(false);

    const focusRegular = toggleSidebarFocusSection(bothOpen, 'regular');
    expect(focusRegular).toEqual({ regular: false, mainTasks: true, machine: true });
    expect(getSidebarFocusToggleMeta(focusRegular, 'regular').isFocusedSolo).toBe(true);

    const restored = toggleSidebarFocusSection(focusRegular, 'regular');
    expect(restored).toEqual({ regular: false, mainTasks: false, machine: true });

    const focusMain = toggleSidebarFocusSection(focusRegular, 'mainTasks');
    expect(focusMain).toEqual({ regular: true, mainTasks: false, machine: true });
    expect(getSidebarFocusToggleMeta(focusMain, 'mainTasks').isFocusedSolo).toBe(true);
  });

  it('allocates independent split panes, reclaims space on collapse, caps pinned rows, and handles bottom machine bar', () => {
    const dual = computeSidebarTimeViewPaneLayout({
      pinnedCount: 12,
      regularCount: 391,
      mainTasksCount: 208,
      machineCount: 42,
      regularContentHeightPx: 391 * 34 + 120,
      mainTasksContentHeightPx: 208 * 34,
      machineContentHeightPx: 42 * 34,
      sectionCollapsed: { regular: false, mainTasks: false, machine: true },
      splitRatio: 0.6
    });
    expect(dual.showPinned).toBe(true);
    expect(dual.pinnedListHeightPx).toBe(Math.round(DESKTOP_PINNED_MAX_VISIBLE_ROWS * 34));
    expect(dual.regularMode).toBe('split');
    expect(dual.mainTasksMode).toBe('split');
    expect(dual.showSplitResizer).toBe(true);
    expect(dual.regularFlexGrow).toBe(600);
    expect(dual.mainTasksFlexGrow).toBe(400);
    expect(dual.machineMode).toBe('collapsed');

    // Collapsing regular gives mainTasks full fill
    const regCollapsed = computeSidebarTimeViewPaneLayout({
      pinnedCount: 0,
      regularCount: 391,
      mainTasksCount: 208,
      machineCount: 42,
      regularContentHeightPx: 10000,
      mainTasksContentHeightPx: 7000,
      machineContentHeightPx: 1400,
      sectionCollapsed: { regular: true, mainTasks: false, machine: false },
      splitRatio: 0.58
    });
    expect(regCollapsed.regularMode).toBe('collapsed');
    expect(regCollapsed.mainTasksMode).toBe('fill');
    expect(regCollapsed.showSplitResizer).toBe(false);
    expect(regCollapsed.machineMode).toBe('bounded');

    // Collapsing both regular & mainTasks lets expanded machine fill remaining space
    const bothCollapsed = computeSidebarTimeViewPaneLayout({
      pinnedCount: 0,
      regularCount: 10,
      mainTasksCount: 5,
      machineCount: 42,
      regularContentHeightPx: 400,
      mainTasksContentHeightPx: 170,
      machineContentHeightPx: 1400,
      sectionCollapsed: { regular: true, mainTasks: true, machine: false },
      splitRatio: 0.58
    });
    expect(bothCollapsed.machineMode).toBe('fill');
  });

  it('auto-falls back Mobile section tab when selected section becomes empty', () => {
    expect(resolveMobileTimeSectionTab('mainTasks', { regular: 10, pinned: 0, mainTasks: 5, machine: 3 })).toBe('mainTasks');
    expect(resolveMobileTimeSectionTab('mainTasks', { regular: 10, pinned: 0, mainTasks: 0, machine: 3 })).toBe('regular');
    expect(resolveMobileTimeSectionTab('regular', { regular: 0, pinned: 0, mainTasks: 4, machine: 3 })).toBe('mainTasks');
    expect(resolveMobileTimeSectionTab('regular', { regular: 0, pinned: 0, mainTasks: 0, machine: 3 })).toBe('machine');
  });
});

describe('Issue #151 + #152: SSR bounded DOM mount, zero-clipping hover portal, and static guards', () => {
  it('mounts only a small bounded slice of DOM rows in VirtualScrollArea for 650 sessions', () => {
    const sessions = Array.from({ length: 650 }, (_, i) => makeSession(i));
    const rows = buildDesktopFlatSessionRows(sessions);
    const html = renderToStaticMarkup(
      createElement(VirtualScrollArea, {
        listId: 'test-650',
        testId: 'test-virtual-650',
        items: rows,
        defaultViewportHeight: 340,
        overscan: 5,
        renderItem: row => {
          const item = row as (typeof rows)[number];
          return createElement('div', { 'data-session-row': 'true', 'data-session-id': item.session.id }, item.session.title);
        }
      })
    );

    const mountedRowCount = (html.match(/data-session-row="true"/g) ?? []).length;
    expect(html).toContain('data-total-count="650"');
    expect(mountedRowCount).toBeGreaterThanOrEqual(10);
    expect(mountedRowCount).toBeLessThanOrEqual(20);
  });

  it('positions SessionHoverCard to the right with zero bottom/right viewport clipping', () => {
    const mid = computeSessionHoverCardPosition({
      anchorRect: { left: 8, right: 260, top: 200, bottom: 234 },
      cardWidth: 340,
      cardHeight: 220,
      viewportWidth: 1280,
      viewportHeight: 800
    });
    expect(mid).toEqual({ left: 268, top: 200, side: 'right' });

    // Bottom row must clamp upward inside viewport (zero clipping!)
    const bottom = computeSessionHoverCardPosition({
      anchorRect: { left: 8, right: 260, top: 750, bottom: 784 },
      cardWidth: 340,
      cardHeight: 220,
      viewportWidth: 1280,
      viewportHeight: 800
    });
    expect(bottom.side).toBe('right');
    expect(bottom.top + 220).toBeLessThanOrEqual(800 - 8);
  });

  it('wires shared Portal hover-bridge overlay, down-scoped unread subscription, and dual-pane virtualization', () => {
    const overlaySrc = readFileSync(join(sourceDir, 'SidebarSessionHoverOverlay.tsx'), 'utf8');
    expect(overlaySrc).toContain('createPortal(');
    expect(overlaySrc).toContain('document.body');
    expect(overlaySrc).toContain('computeHoverBridgeRect');
    expect(overlaySrc).toContain('createHoverGraceController');
    expect(overlaySrc).toContain('HOVER_CLOSE_GRACE_MS');
    expect(overlaySrc).toContain('data-session-hover-bridge');
    expect(overlaySrc).toContain('onPointerEnter=');
    expect(overlaySrc).toContain('onPointerLeave=');

    const appSrc = readFileSync(join(sourceDir, 'App.tsx'), 'utf8');
    const appBody = appSrc.slice(appSrc.indexOf('export default function App()'));
    // App body must NOT subscribe to the full unreadBySession map (down-scoped into SessionRow & SectionHeaderUnreadDot)
    expect(appBody).not.toContain('state => state.unreadBySession');
    expect(appBody).toContain('sidebar-split-resizer');
    expect(appBody).toContain('sidebar-virtual-regular');
    expect(appBody).toContain('sidebar-virtual-mainTasks');
    expect(appBody).toContain('sidebar-virtual-machine');
    expect(appBody).toContain('sidebar-virtual-project');
    expect(appBody).toContain('<SidebarSessionHoverOverlay');

    const mobileSrc = readFileSync(join(sourceDir, 'mobile', 'MobileSessionsPage.tsx'), 'utf8');
    expect(mobileSrc).toContain('mobile-time-section-tabs');
    expect(mobileSrc).toContain('mobile-sessions-virtual-list');
    expect(mobileSrc).toContain('mobile-session-search-virtual-list');
  });
});
