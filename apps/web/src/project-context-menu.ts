import { isMainSessionScheduleTarget, type Locale } from '@agent-dock/agent-dock-shared';
import { bi, getCurrentLocale } from './i18n';

/**
 * 项目右键菜单的纯逻辑：菜单项生成与移除确认框文案。
 * 定位与剪贴板降级直接复用 session-context-menu.ts，组件只负责渲染和焦点。
 */

export const PROJECT_CONTEXT_MENU_WIDTH = 232;
export const PROJECT_CONTEXT_MENU_HEIGHT = 176;

export type ProjectContextMenuAction = 'new-session' | 'pin' | 'copy-path' | 'remove';

export type ProjectContextMenuItem = {
  kind: 'item';
  action: ProjectContextMenuAction;
  label: string;
  value?: string;
  danger?: boolean;
  disabled?: boolean;
};

export type ProjectContextMenuEntry = ProjectContextMenuItem | { kind: 'separator' };

export type ProjectContextMenuTarget = {
  cwd: string;
  label: string;
  nodeId?: string;
  nodeName?: string;
  offline?: boolean;
  pinnedAt?: string | null;
  activeSessionCount: number;
  missing?: boolean;
};

export function projectContextMenuEntries(
  project: ProjectContextMenuTarget,
  options: { locale?: Locale } = {}
): ProjectContextMenuEntry[] {
  const locale = options.locale ?? getCurrentLocale();
  const hasActiveSessions = project.activeSessionCount > 0;
  const offline = Boolean(project.offline);
  return [
    // 目录已从磁盘删除或移走时不再提供「新建会话」，避免点完必然报路径不存在。
    ...(project.missing ? [] : [{
      kind: 'item' as const,
      action: 'new-session' as const,
      label: bi('新建会话', 'New Session', locale),
      ...(offline ? { disabled: true } : {})
    }]),
    {
      kind: 'item',
      action: 'pin',
      label: project.pinnedAt ? bi('取消置顶项目', 'Unpin Project', locale) : bi('置顶项目', 'Pin Project', locale),
      ...(offline ? { disabled: true } : {})
    },
    { kind: 'item', action: 'copy-path', label: bi('复制项目路径', 'Copy Project Path', locale), value: project.cwd },
    { kind: 'separator' },
    {
      kind: 'item',
      action: 'remove',
      label: hasActiveSessions
        ? bi('归档会话并移除项目', 'Archive & Remove Project', locale)
        : bi('移除项目', 'Remove Project', locale),
      danger: true,
      ...(offline ? { disabled: true } : {})
    }
  ];
}

/** 统计启用中且固定绑定在待归档会话上的定时任务数（跟随主会话的任务不随单会话归档停用，不计入）。 */
export function countBoundActiveSchedules(
  schedules: ReadonlyArray<{ enabled: boolean; sessionId?: string | null }> | undefined,
  activeSessionIds: Iterable<string>
): number {
  if (!schedules?.length) return 0;
  const targets = new Set(activeSessionIds);
  if (!targets.size) return 0;
  let count = 0;
  for (const schedule of schedules) {
    if (!schedule.enabled || !schedule.sessionId || isMainSessionScheduleTarget(schedule.sessionId)) continue;
    if (targets.has(schedule.sessionId)) count++;
  }
  return count;
}

export function projectRemoveConfirmCopy(
  project: {
    label: string;
    cwd: string;
    nodeName?: string;
    activeSessionCount: number;
    busyCount?: number;
    hasMainSession?: boolean;
    boundScheduleCount?: number;
  },
  locale: Locale = getCurrentLocale()
): { title: string; description: string; confirmLabel: string } {
  const { label, nodeName, activeSessionCount, busyCount = 0, hasMainSession = false, boundScheduleCount = 0 } = project;
  const nodeSuffixZh = nodeName ? `（${nodeName}）` : '';
  const nodeSuffixEn = nodeName ? ` (${nodeName})` : '';
  const diskTargetZh = nodeName ? `远端节点「${nodeName}」磁盘上的任何文件` : '本地磁盘上的任何文件';
  const diskTargetEn = nodeName ? `files on remote node "${nodeName}"` : 'local files on disk';
  if (activeSessionCount <= 0) {
    return {
      title: bi(`移除项目「${label}」${nodeSuffixZh}？`, `Remove project "${label}"${nodeSuffixEn}?`, locale),
      description: bi(
        `仅从 AgentDock 项目列表中移除该目录登记，不会删除${diskTargetZh}，历史已归档会话也会保留。之后随时可以重新导入。`,
        `Removes this directory from the AgentDock project list only. ${nodeName ? `Files on remote node "${nodeName}"` : 'Local files on disk'} and previously archived sessions will not be deleted, and you can import it again anytime.`,
        locale
      ),
      confirmLabel: bi('确认移除', 'Remove', locale)
    };
  }
  const runningHint = busyCount > 0
    ? bi(`其中 ${busyCount} 个正在运行的会话会先停止。`, `${busyCount} running session(s) will be stopped first. `, locale)
    : '';
  const scheduleHint = boundScheduleCount > 0
    ? bi(
        ` 另有 ${boundScheduleCount} 个绑定到这些会话的定时任务将在归档后自动停用（如需保留请先改绑）。`,
        ` ${boundScheduleCount} schedule(s) bound to these sessions will be disabled on their next run unless rebound first.`,
        locale
      )
    : '';
  const mainHint = hasMainSession
    ? bi(' 注意：该项目包含当前主会话，需先交接或解除主会话后才能归档。', ' Note: this project contains the current main session, which must be handed over before archiving.', locale)
    : '';
  return {
    title: bi(`归档会话并移除「${label}」${nodeSuffixZh}？`, `Archive sessions & remove "${label}"${nodeSuffixEn}?`, locale),
    description: bi(
      `将该项目的 ${activeSessionCount} 个活跃会话移入「归档会话」并从项目列表移除。${runningHint}历史消息与${diskTargetZh}都不会被删除，之后可在「归档会话」中查看或重新导入项目。${scheduleHint}${mainHint}`,
      `Moves all ${activeSessionCount} active session(s) in this project to Archived Sessions and removes the project from the sidebar. ${runningHint}Chat history and ${diskTargetEn} will not be deleted.${scheduleHint}${mainHint}`,
      locale
    ),
    confirmLabel: bi('归档并移除', 'Archive & Remove', locale)
  };
}
