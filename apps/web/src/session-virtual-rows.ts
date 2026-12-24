import type { Session } from './api';
import { resolveWorkspaceGroupKey, type SessionAgentGroup, type SessionSearchHit, type TimeGroupKey, type TimeSessionGroup, type WorkspaceGroup } from './session-groups';
import type { SidebarListSectionKey } from './session-list-sections';
import type { VirtualItemLike } from './virtual-list-engine';

/**
 * 桌面侧栏与移动端会话列表的扁平虚拟行模型（Flat Virtual Row Models，Issue #151）。
 *
 * 所有行高均为精确确定的像素常量，保证前缀和虚拟列表在 600–1000+ 行规模下：
 * - O(log N) 计算可视窗口，恒定低 DOM 挂载；
 * - 零动态回弹跳动；
 * - 折叠分区 / 工作区 / Agent 分组时直接不产出子行，彻底释放 DOM 与订阅开销。
 */

export const DESKTOP_SESSION_ROW_HEIGHT = 34;
export const DESKTOP_TIME_GROUP_HEADER_HEIGHT = 24;
export const DESKTOP_TIME_GROUP_HEADER_GAP_HEIGHT = 30;
export const DESKTOP_WORKSPACE_HEADER_HEIGHT = 30;
export const DESKTOP_AGENT_HEADER_HEIGHT = 28;
export const DESKTOP_WORKSPACE_EMPTY_HEIGHT = 28;

export const MOBILE_KITTEN_CARD_HEIGHT = 82;
export const MOBILE_SECTION_HEADER_HEIGHT = 34;
export const MOBILE_TIME_GROUP_HEADER_HEIGHT = 30;
export const MOBILE_WORKSPACE_HEADER_HEIGHT = 36;
export const MOBILE_SESSION_ROW_HEIGHT = 68;
export const MOBILE_SEARCH_ROW_HEIGHT = 64;
export const MOBILE_EMPTY_STATE_HEIGHT = 112;
export const MOBILE_FOOTER_HINT_HEIGHT = 50;

export type DesktopRegularVirtualRow =
  | (VirtualItemLike & {
      readonly kind: 'time-header';
      readonly groupKey: TimeGroupKey;
      readonly label: string;
      readonly isFirst: boolean;
    })
  | (VirtualItemLike & {
      readonly kind: 'session';
      readonly session: Session;
    });

export interface DesktopFlatSessionVirtualRow extends VirtualItemLike {
  readonly kind: 'session';
  readonly session: Session;
  readonly inMainTasksSection: boolean;
}

export type DesktopProjectWorkspaceItem = WorkspaceGroup & {
  key?: string;
  pinnedAt?: string | null;
  missing?: boolean;
};

export type DesktopProjectVirtualRow =
  | (VirtualItemLike & {
      readonly kind: 'workspace-header';
      readonly workspace: DesktopProjectWorkspaceItem;
      readonly workspaceKey: string;
      readonly collapsed: boolean;
      readonly totalSessionCount: number;
      readonly busyCount: number;
    })
  | (VirtualItemLike & {
      readonly kind: 'workspace-empty';
      readonly workspaceKey: string;
      readonly cwd: string;
      readonly nodeOffline?: boolean;
    })
  | (VirtualItemLike & {
      readonly kind: 'agent-header';
      readonly workspace: DesktopProjectWorkspaceItem;
      readonly workspaceKey: string;
      readonly group: SessionAgentGroup;
      readonly groupKey: string;
      readonly collapsed: boolean;
    })
  | (VirtualItemLike & {
      readonly kind: 'project-session';
      readonly workspace: DesktopProjectWorkspaceItem;
      readonly workspaceKey: string;
      readonly group: SessionAgentGroup;
      readonly groupKey: string;
      readonly session: Session;
      readonly isSideChat: boolean;
    });

export function desktopSessionVirtualKey(sessionId: string): string {
  return `s:${sessionId}`;
}

export function desktopProjectSessionVirtualKey(sessionId: string): string {
  return `ps:${sessionId}`;
}

export function mobileSessionVirtualKey(sessionId: string): string {
  return `ms:${sessionId}`;
}

/** 桌面侧栏「新建会话 / 普通会话」分区扁平虚拟行（时间分组头 + 会话行）。 */
export function buildDesktopRegularRows(groups: readonly TimeSessionGroup[]): DesktopRegularVirtualRow[] {
  const rows: DesktopRegularVirtualRow[] = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!;
    if (group.sessions.length === 0) continue;
    const isFirst = rows.length === 0;
    rows.push({
      kind: 'time-header',
      key: `tg:${group.key}`,
      groupKey: group.key,
      label: group.label,
      isFirst,
      height: isFirst ? DESKTOP_TIME_GROUP_HEADER_HEIGHT : DESKTOP_TIME_GROUP_HEADER_GAP_HEIGHT
    });
    for (const session of group.sessions) {
      rows.push({
        kind: 'session',
        key: desktopSessionVirtualKey(session.id),
        session,
        height: DESKTOP_SESSION_ROW_HEIGHT
      });
    }
  }
  return rows;
}

/** 桌面侧栏单层会话区扁平虚拟行（置顶 / 主会话任务 / 自动·机器会话各自独立使用）。 */
export function buildDesktopFlatSessionRows(
  sessions: readonly Session[],
  options: { inMainTasksSection?: boolean } = {}
): DesktopFlatSessionVirtualRow[] {
  const inMainTasksSection = Boolean(options.inMainTasksSection);
  return sessions.map(session => ({
    kind: 'session',
    key: desktopSessionVirtualKey(session.id),
    session,
    inMainTasksSection,
    height: DESKTOP_SESSION_ROW_HEIGHT
  }));
}

/** 桌面侧栏「项目视图」扁平虚拟行：工作区头 / 空提示 / Agent 头 / 会话及挂靠侧聊行；折叠节点零子行产出。 */
export function buildDesktopProjectRows(input: {
  workspaces: readonly DesktopProjectWorkspaceItem[];
  collapsedWorkspaces: ReadonlySet<string>;
  collapsedAgentGroups: ReadonlySet<string>;
  isBusy: (state: Session['state']) => boolean;
}): DesktopProjectVirtualRow[] {
  const rows: DesktopProjectVirtualRow[] = [];
  for (const workspace of input.workspaces) {
    const workspaceKey = resolveWorkspaceGroupKey(workspace);
    const collapsed = input.collapsedWorkspaces.has(workspaceKey);
    let totalSessionCount = 0;
    let busyCount = 0;
    for (const group of workspace.agents) {
      totalSessionCount += group.sessions.length;
      for (const session of group.sessions) {
        if (input.isBusy(session.state)) busyCount++;
      }
    }
    rows.push({
      kind: 'workspace-header',
      key: `ws:${workspaceKey}`,
      workspace,
      workspaceKey,
      collapsed,
      totalSessionCount,
      busyCount,
      height: DESKTOP_WORKSPACE_HEADER_HEIGHT
    });
    if (collapsed) continue;

    if (workspace.agents.length === 0) {
      rows.push({
        kind: 'workspace-empty',
        key: `ws-empty:${workspaceKey}`,
        workspaceKey,
        cwd: workspace.cwd,
        ...(workspace.nodeOffline ? { nodeOffline: true } : {}),
        height: DESKTOP_WORKSPACE_EMPTY_HEIGHT
      });
      continue;
    }

    for (const group of workspace.agents) {
      const groupKey = `${workspaceKey}\0${group.agentId}`;
      const agentCollapsed = input.collapsedAgentGroups.has(groupKey);
      rows.push({
        kind: 'agent-header',
        key: `ag:${groupKey}`,
        workspace,
        workspaceKey,
        group,
        groupKey,
        collapsed: agentCollapsed,
        height: DESKTOP_AGENT_HEADER_HEIGHT
      });
      if (agentCollapsed) continue;

      for (const session of group.sessions) {
        rows.push({
          kind: 'project-session',
          key: desktopProjectSessionVirtualKey(session.id),
          workspace,
          workspaceKey,
          group,
          groupKey,
          session,
          isSideChat: false,
          height: DESKTOP_SESSION_ROW_HEIGHT
        });
        const children = group.sideChats.get(session.id);
        if (children?.length) {
          for (const child of children) {
            rows.push({
              kind: 'project-session',
              key: desktopProjectSessionVirtualKey(child.id),
              workspace,
              workspaceKey,
              group,
              groupKey,
              session: child,
              isSideChat: true,
              height: DESKTOP_SESSION_ROW_HEIGHT
            });
          }
        }
      }
    }
  }
  return rows;
}

export type MobileSessionVirtualRow =
  | (VirtualItemLike & { readonly kind: 'kitten-card' })
  | (VirtualItemLike & { readonly kind: 'pinned-header' })
  | (VirtualItemLike & { readonly kind: 'time-header'; readonly groupKey: TimeGroupKey; readonly label: string })
  | (VirtualItemLike & {
      readonly kind: 'workspace-header';
      readonly workspaceKey: string;
      readonly cwd: string;
      readonly label: string;
      readonly nodeId?: string;
      readonly nodeName?: string;
      readonly nodeOffline?: boolean;
    })
  | (VirtualItemLike & {
      readonly kind: 'session';
      readonly session: Session;
      readonly inMainTasksSection: boolean;
    })
  | (VirtualItemLike & { readonly kind: 'empty-state' })
  | (VirtualItemLike & { readonly kind: 'footer-hint' });

/** 移动端时间视图扁平虚拟行（单层滚动容器 + 顶部快捷分区 Tab，无嵌套滚动冲突）。 */
export function buildMobileTimeRows(input: {
  activeTab: SidebarListSectionKey;
  pinned: readonly Session[];
  regularGroups: readonly TimeSessionGroup[];
  mainTasks: readonly Session[];
  machine: readonly Session[];
  hasAnyOrdinarySession: boolean;
}): MobileSessionVirtualRow[] {
  const rows: MobileSessionVirtualRow[] = [
    { kind: 'kitten-card', key: 'mobile:kitten-card', height: MOBILE_KITTEN_CARD_HEIGHT }
  ];

  if (!input.hasAnyOrdinarySession) {
    rows.push({ kind: 'empty-state', key: 'mobile:empty', height: MOBILE_EMPTY_STATE_HEIGHT });
    return rows;
  }

  if (input.activeTab === 'regular') {
    if (input.pinned.length > 0) {
      rows.push({ kind: 'pinned-header', key: 'mobile:pinned-header', height: MOBILE_SECTION_HEADER_HEIGHT });
      for (const session of input.pinned) {
        rows.push({
          kind: 'session',
          key: mobileSessionVirtualKey(session.id),
          session,
          inMainTasksSection: false,
          height: MOBILE_SESSION_ROW_HEIGHT
        });
      }
    }
    for (const group of input.regularGroups) {
      if (group.sessions.length === 0) continue;
      rows.push({
        kind: 'time-header',
        key: `mobile:tg:${group.key}`,
        groupKey: group.key,
        label: group.label,
        height: MOBILE_TIME_GROUP_HEADER_HEIGHT
      });
      for (const session of group.sessions) {
        rows.push({
          kind: 'session',
          key: mobileSessionVirtualKey(session.id),
          session,
          inMainTasksSection: false,
          height: MOBILE_SESSION_ROW_HEIGHT
        });
      }
    }
  } else if (input.activeTab === 'mainTasks') {
    for (const session of input.mainTasks) {
      rows.push({
        kind: 'session',
        key: mobileSessionVirtualKey(session.id),
        session,
        inMainTasksSection: true,
        height: MOBILE_SESSION_ROW_HEIGHT
      });
    }
  } else {
    for (const session of input.machine) {
      rows.push({
        kind: 'session',
        key: mobileSessionVirtualKey(session.id),
        session,
        inMainTasksSection: false,
        height: MOBILE_SESSION_ROW_HEIGHT
      });
    }
  }

  rows.push({ kind: 'footer-hint', key: 'mobile:footer-hint', height: MOBILE_FOOTER_HINT_HEIGHT });
  return rows;
}

/** 移动端项目视图扁平虚拟行。 */
export function buildMobileProjectRows(input: {
  projectGroups: readonly WorkspaceGroup[];
  hasAnyOrdinarySession: boolean;
}): MobileSessionVirtualRow[] {
  const rows: MobileSessionVirtualRow[] = [
    { kind: 'kitten-card', key: 'mobile:kitten-card', height: MOBILE_KITTEN_CARD_HEIGHT }
  ];

  if (!input.hasAnyOrdinarySession) {
    rows.push({ kind: 'empty-state', key: 'mobile:empty', height: MOBILE_EMPTY_STATE_HEIGHT });
    return rows;
  }

  for (const workspace of input.projectGroups) {
    const workspaceKey = resolveWorkspaceGroupKey(workspace);
    rows.push({
      kind: 'workspace-header',
      key: `mobile:ws:${workspaceKey}`,
      workspaceKey,
      cwd: workspace.cwd,
      label: workspace.label,
      ...(workspace.nodeId ? { nodeId: workspace.nodeId } : {}),
      ...(workspace.nodeName ? { nodeName: workspace.nodeName } : {}),
      ...(workspace.nodeOffline ? { nodeOffline: true } : {}),
      height: MOBILE_WORKSPACE_HEADER_HEIGHT
    });
    for (const group of workspace.agents) {
      for (const session of group.sessions) {
        rows.push({
          kind: 'session',
          key: mobileSessionVirtualKey(session.id),
          session,
          inMainTasksSection: false,
          height: MOBILE_SESSION_ROW_HEIGHT
        });
      }
    }
  }

  rows.push({ kind: 'footer-hint', key: 'mobile:footer-hint', height: MOBILE_FOOTER_HINT_HEIGHT });
  return rows;
}

export interface MobileSearchVirtualRow extends VirtualItemLike {
  readonly kind: 'search-hit';
  readonly hit: SessionSearchHit;
}

export function buildMobileSearchRows(hits: readonly SessionSearchHit[]): MobileSearchVirtualRow[] {
  return hits.map(hit => ({
    kind: 'search-hit',
    key: `search:${hit.session.id}`,
    hit,
    height: MOBILE_SEARCH_ROW_HEIGHT
  }));
}
