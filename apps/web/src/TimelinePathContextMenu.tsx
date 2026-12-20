import { useMemo } from 'react';
import type { SystemOpenersResponse } from '@agent-dock/agent-dock-shared';
import {
  buildFilePathMenuEntries,
  ContextMenuSurface,
  type ContextMenuSpec
} from './context-menu';
import { useLocale, useT } from './i18n';
import type { ContextMenuPoint } from './session-context-menu';
import { usePreferredOpenerId } from './system-openers';
import type { TimelinePathTarget } from './timeline-path-context';

export const TIMELINE_PATH_MENU_WIDTH = 252;
export const TIMELINE_PATH_MENU_HEIGHT = 216;

/**
 * 对话流内文件/目录的自定义右键菜单（统一薄封装，底层共用 ContextMenuSurface 与 buildFilePathMenuEntries）。
 */
export function TimelinePathContextMenu({
  target,
  point,
  cwd,
  canOpenLocally,
  remoteOnlyReason,
  openers,
  onRefreshOpeners,
  onPreviewInPanel,
  onOpenPaperReader,
  onClose,
  onNotice
}: {
  target: TimelinePathTarget;
  point: ContextMenuPoint;
  cwd?: string;
  canOpenLocally: boolean;
  remoteOnlyReason?: 'remote_node' | 'ssh';
  openers?: SystemOpenersResponse;
  onRefreshOpeners?(): void;
  onPreviewInPanel?(): void;
  onOpenPaperReader?(): void;
  onClose(): void;
  onNotice(text: string, tone?: 'info' | 'success' | 'error'): void;
}) {
  const t = useT();
  const locale = useLocale();
  const preferredOpenerId = usePreferredOpenerId();

  const spec = useMemo<ContextMenuSpec>(() => ({
    id: `timeline-path-${target.path}`,
    ariaLabel: t('opener.contextMenuAria'),
    testId: 'timeline-path-context-menu',
    point,
    entries: buildFilePathMenuEntries({
      target,
      cwd,
      locale,
      canOpenLocally,
      remoteOnlyReason,
      openers,
      preferredOpenerId,
      onRefreshOpeners,
      onPreviewInPanel,
      onOpenPaperReader
    })
  }), [
    target,
    cwd,
    locale,
    canOpenLocally,
    remoteOnlyReason,
    openers,
    preferredOpenerId,
    onRefreshOpeners,
    onPreviewInPanel,
    onOpenPaperReader,
    point,
    t
  ]);

  return (
    <ContextMenuSurface
      spec={spec}
      onClose={() => onClose()}
      onNotify={(text, tone) => onNotice(text, tone)}
    />
  );
}
