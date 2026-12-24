import { useEffect, useMemo } from 'react';
import { Archive, Copy, Pin, Plus, Trash2 } from 'lucide-react';
import type { SystemOpenersResponse } from '@agent-dock/agent-dock-shared';
import {
  buildFilePathMenuEntries,
  CONTEXT_MENU_OPEN_EVENT,
  ContextMenuSurface,
  useContextMenu,
  type ContextMenuEntry,
  type ContextMenuSpec
} from './context-menu';
import { bi, useLocale } from './i18n';
import {
  projectContextMenuEntries,
  type ProjectContextMenuTarget
} from './project-context-menu';
import { copyText, type ContextMenuPoint } from './session-context-menu';
import { usePreferredOpenerId } from './system-openers';

/**
 * 侧栏项目分组行的右键菜单（统一收敛至全局 ContextMenuSurface）：
 * 新增「用默认编辑器打开工作区」「用其他应用打开 ▸」「在 Finder / 资源管理器中显示」。
 */
export function ProjectContextMenu({
  project,
  point,
  anchor,
  openers,
  canOpenLocally = false,
  onRefreshOpeners,
  onClose,
  onNewSession,
  onTogglePin,
  onRemove,
  onNotice
}: {
  project: ProjectContextMenuTarget;
  point: ContextMenuPoint;
  anchor?: HTMLElement;
  openers?: SystemOpenersResponse;
  canOpenLocally?: boolean;
  onRefreshOpeners?(): void;
  onClose(): void;
  onNewSession(): void;
  onTogglePin(): void;
  onRemove(): void;
  onNotice(text: string, tone?: 'info' | 'success' | 'error'): void;
}) {
  const locale = useLocale();
  const preferredOpenerId = usePreferredOpenerId();
  const { closeMenu: closeGlobalMenu } = useContextMenu();

  useEffect(() => {
    closeGlobalMenu();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(CONTEXT_MENU_OPEN_EVENT));
    }
  }, [closeGlobalMenu, project.nodeId, project.cwd, point.x, point.y]);

  const spec = useMemo<ContextMenuSpec>(() => {
    const rawEntries = projectContextMenuEntries(project, { locale });
    const removeIcon = project.activeSessionCount > 0 ? Archive : Trash2;

    const openWorkspaceEntries = !project.missing && canOpenLocally && openers
      ? buildFilePathMenuEntries({
          target: { path: project.cwd, isDirectory: true, source: 'explicit' },
          locale,
          canOpenLocally: true,
          openers,
          preferredOpenerId,
          onRefreshOpeners,
          includeHeader: false,
          openWithSectionOnly: true
        })
      : [];

    const entries: ContextMenuEntry[] = [];
    let insertedOpeners = false;

    for (const raw of rawEntries) {
      if (raw.kind === 'separator') {
        entries.push({ kind: 'separator' });
        continue;
      }

      if (raw.action === 'copy-path') {
        if (!insertedOpeners && openWorkspaceEntries.length > 0) {
          insertedOpeners = true;
          entries.push({ kind: 'separator' }, ...openWorkspaceEntries);
        }
        entries.push({
          kind: 'item',
          id: 'project-copy-path',
          testId: 'project-menu-copy-path',
          label: raw.label,
          icon: Copy,
          keepOpen: true,
          onSelect: async ctx => {
            if (!raw.value) {
              ctx.close();
              return;
            }
            const res = await copyText(raw.value);
            if (res.ok) {
              onNotice(bi('已复制项目路径', 'Copied project path', locale), 'success');
              ctx.close();
              return;
            }
            ctx.showManualCopy(raw.label, raw.value);
          }
        });
        continue;
      }

      entries.push({
        kind: 'item',
        id: `project-${raw.action}`,
        testId: `project-menu-${raw.action}`,
        label: raw.label,
        icon: raw.action === 'new-session' ? Plus : raw.action === 'pin' ? Pin : removeIcon,
        danger: raw.danger,
        disabled: raw.disabled,
        onSelect: () => {
          if (raw.disabled) return;
          if (raw.action === 'new-session') onNewSession();
          else if (raw.action === 'pin') onTogglePin();
          else if (raw.action === 'remove') onRemove();
        }
      });
    }

    return {
      id: `project-${project.nodeId ?? 'local'}-${project.cwd}`,
      ariaLabel: bi(`${project.label} 的项目操作`, `Project actions for ${project.label}`, locale),
      testId: 'project-context-menu',
      point,
      anchor,
      entries
    };
  }, [
    project,
    locale,
    openers,
    canOpenLocally,
    preferredOpenerId,
    onRefreshOpeners,
    point,
    anchor,
    onNewSession,
    onTogglePin,
    onRemove,
    onNotice
  ]);

  return (
    <ContextMenuSurface
      spec={spec}
      onClose={restoreFocus => {
        onClose();
        if (restoreFocus && anchor) requestAnimationFrame(() => anchor.focus());
      }}
      onNotify={(text, tone) => onNotice(text, tone)}
    />
  );
}
