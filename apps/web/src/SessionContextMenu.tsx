import { useEffect, useMemo } from 'react';
import {
  Archive,
  ClipboardList,
  Copy,
  FileDown,
  Fingerprint,
  Link2,
  PawPrint,
  Pencil,
  Pin,
  StickyNote,
  Type,
  Unlink
} from 'lucide-react';
import type { Session } from './api';
import {
  CONTEXT_MENU_OPEN_EVENT,
  ContextMenuSurface,
  useContextMenu,
  type ContextMenuEntry,
  type ContextMenuSpec
} from './context-menu';
import { bi, useLocale } from './i18n';
import {
  copyText,
  sessionContextMenuEntries,
  type ContextMenuPoint,
  type SessionContextMenuAdoptState,
  type SessionContextMenuItem
} from './session-context-menu';

const icons = {
  rename: Pencil,
  pin: Pin,
  adopt: PawPrint,
  'view-note': StickyNote,
  release: Unlink,
  'copy-link': Link2,
  'copy-id': Fingerprint,
  'copy-title': Type,
  'copy-info': ClipboardList,
  'export-trace': FileDown,
  archive: Archive
} as const;

/**
 * 会话条目的右键 / 长按菜单（统一收敛至全局 ContextMenuSurface）：
 * 将 4 个复制项收敛为「复制会话链接」+ 2 级悬浮「更多复制 ▸（ID / 标题 / 完整信息）」，
 * 一级菜单项数精简至 6–8 项，与其他全站右键菜单共享 z-[10020]、安全三角子菜单与手动复制兜底。
 */
export function SessionContextMenu({
  session,
  agentName,
  point,
  origin,
  anchor,
  adoptState,
  onClose,
  onRename,
  onArchive,
  onTogglePin,
  onAdopt,
  onViewNote,
  onRelease,
  onExportTrace,
  onNotice
}: {
  session: Session;
  agentName?: string;
  point: ContextMenuPoint;
  origin: string;
  anchor?: HTMLElement;
  adoptState?: SessionContextMenuAdoptState;
  onClose(): void;
  onRename(): void;
  onArchive(): void;
  onTogglePin(): void;
  onAdopt?(): void;
  onViewNote?(): void;
  onRelease?(): void;
  onExportTrace?(): void;
  onNotice(text: string): void;
}) {
  const locale = useLocale();
  const { closeMenu: closeGlobalMenu } = useContextMenu();

  useEffect(() => {
    closeGlobalMenu();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(CONTEXT_MENU_OPEN_EVENT));
    }
  }, [closeGlobalMenu, session.id, point.x, point.y]);

  const spec = useMemo<ContextMenuSpec>(() => {
    const rawEntries = sessionContextMenuEntries(session, {
      agentName,
      origin,
      locale,
      ...(adoptState ? { adoptState } : {})
    });

    const makeCopyEntry = (item: SessionContextMenuItem): ContextMenuEntry => ({
      kind: 'item',
      id: `session-${item.action}`,
      testId: `session-menu-${item.action}`,
      label: item.label,
      icon: icons[item.action],
      keepOpen: true,
      onSelect: async ctx => {
        if (!item.value) {
          ctx.close();
          return;
        }
        const res = await copyText(item.value);
        if (res.ok) {
          onNotice(
            bi(
              `已复制${item.label.replace(/^复制/, '')}`,
              `Copied ${item.label.replace(/^Copy\s+/i, '')}`,
              locale
            )
          );
          ctx.close();
          return;
        }
        ctx.showManualCopy(item.label, item.value);
      }
    });

    const moreCopyActions = new Set(['copy-id', 'copy-title', 'copy-info']);
    const moreCopyEntries: ContextMenuEntry[] = [];
    const entries: ContextMenuEntry[] = [];

    for (const raw of rawEntries) {
      if (raw.kind === 'separator') {
        entries.push({ kind: 'separator' });
        continue;
      }
      if (moreCopyActions.has(raw.action)) {
        moreCopyEntries.push(makeCopyEntry(raw));
        continue;
      }
      if (raw.action === 'copy-link') {
        entries.push(makeCopyEntry(raw));
        // 将其余 3 个低频复制项收纳到 2 级悬浮子菜单，紧跟「复制会话链接」之后
        entries.push({
          kind: 'submenu',
          id: 'session-more-copy',
          testId: 'session-menu-more-copy',
          label: bi('更多复制', 'More Copy', locale),
          icon: Copy,
          entries: moreCopyEntries
        });
        continue;
      }

      entries.push({
        kind: 'item',
        id: `session-${raw.action}`,
        testId: `session-menu-${raw.action}`,
        label: raw.label,
        icon: icons[raw.action],
        iconClassName: raw.action === 'adopt' ? 'text-amber-600' : undefined,
        danger: raw.danger,
        onSelect: () => {
          if (raw.action === 'rename') onRename();
          else if (raw.action === 'pin') onTogglePin();
          else if (raw.action === 'adopt') onAdopt?.();
          else if (raw.action === 'view-note') onViewNote?.();
          else if (raw.action === 'release') onRelease?.();
          else if (raw.action === 'export-trace') onExportTrace?.();
          else if (raw.action === 'archive') onArchive();
        }
      });
    }

    return {
      id: `session-${session.id}`,
      ariaLabel: bi(
        `${session.title || session.id} 的会话操作`,
        `Session actions for ${session.title || session.id}`,
        locale
      ),
      testId: 'session-context-menu',
      point,
      anchor,
      entries
    };
  }, [
    session,
    agentName,
    origin,
    locale,
    adoptState,
    point,
    anchor,
    onRename,
    onTogglePin,
    onAdopt,
    onViewNote,
    onRelease,
    onExportTrace,
    onArchive,
    onNotice
  ]);

  return (
    <ContextMenuSurface
      spec={spec}
      onClose={restoreFocus => {
        onClose();
        if (restoreFocus && anchor) requestAnimationFrame(() => anchor.focus());
      }}
      onNotify={text => onNotice(text)}
    />
  );
}
