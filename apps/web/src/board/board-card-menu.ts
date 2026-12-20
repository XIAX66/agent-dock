import {
  ArrowRightLeft,
  CheckSquare,
  Eye,
  PawPrint,
  Pin,
  PinOff,
  RotateCcw,
  Trash2
} from 'lucide-react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import type { HydratedBoardColumn, HydratedBoardItem } from '../api';
import type { ContextMenuEntry, ContextMenuPoint, ContextMenuSpec } from '../context-menu';
import { bi } from '../i18n';
import { localizeBoardColumnName } from './board-utils';

export interface BoardCardMenuHandlers {
  onOpenDrawer(item: HydratedBoardItem): void;
  onAskKitten(item: HydratedBoardItem): void;
  onTogglePin(item: HydratedBoardItem): void;
  onToggleSelect(item: HydratedBoardItem): void;
  onMoveToColumn(item: HydratedBoardItem, columnId: string): void;
  onRemove(item: HydratedBoardItem): void;
  onResetOverride?(item: HydratedBoardItem): void;
}

/**
 * 看板卡片操作菜单的共享 builder（右键菜单与卡片 `⋯` 按钮共用同一套动作逻辑）。
 * 「移动到列」采用 2 级悬浮子菜单替代旧滚动画廊，一级菜单克制保持 6–7 项。
 */
export function buildBoardCardContextMenuSpec(params: {
  item: HydratedBoardItem;
  columns: readonly HydratedBoardColumn[];
  selected: boolean;
  handlers: BoardCardMenuHandlers;
  point: ContextMenuPoint;
  locale: Locale;
}): ContextMenuSpec {
  const { item, columns, selected, handlers, point, locale } = params;

  const moveSubEntries: ContextMenuEntry[] = columns.map(col => {
    const isCurrent = col.id === item.columnId;
    return {
      kind: 'item',
      id: `board-move-${col.id}`,
      testId: `cm-board-move-${col.id}`,
      label: localizeBoardColumnName(col.name, locale),
      hint: isCurrent ? bi('当前', 'Current', locale) : undefined,
      disabled: isCurrent,
      onSelect: () => handlers.onMoveToColumn(item, col.id)
    };
  });

  const entries: ContextMenuEntry[] = [
    {
      kind: 'item',
      id: 'board-open-drawer',
      testId: 'cm-board-open',
      label: bi('打开详情抽屉', 'Open Details', locale),
      icon: Eye,
      onSelect: () => handlers.onOpenDrawer(item)
    },
    {
      kind: 'item',
      id: 'board-ask-kitten',
      testId: 'cm-board-ask-kitten',
      label: bi('投喂给小猫处理', 'Send to Companion', locale),
      icon: PawPrint,
      iconClassName: 'text-amber-600',
      onSelect: () => handlers.onAskKitten(item)
    },
    {
      kind: 'item',
      id: 'board-toggle-pin',
      testId: 'cm-board-pin',
      label: item.pinned ? bi('取消置顶', 'Unpin Card', locale) : bi('置顶到列首', 'Pin to Top', locale),
      icon: item.pinned ? PinOff : Pin,
      onSelect: () => handlers.onTogglePin(item)
    },
    {
      kind: 'item',
      id: 'board-toggle-select',
      testId: 'cm-board-select',
      label: selected ? bi('取消选中卡片', 'Deselect Card', locale) : bi('选中卡片', 'Select Card', locale),
      icon: CheckSquare,
      onSelect: () => handlers.onToggleSelect(item)
    },
    { kind: 'separator' },
    {
      kind: 'submenu',
      id: 'board-move-column',
      testId: 'cm-board-move-submenu',
      label: bi('移动到列', 'Move to Column', locale),
      icon: ArrowRightLeft,
      entries: moveSubEntries
    }
  ];

  if (item.manualOverride && !item.virtual && handlers.onResetOverride) {
    entries.push({
      kind: 'item',
      id: 'board-reset-rule',
      testId: 'cm-board-reset',
      label: bi('恢复规则自动归位', 'Reset to Smart Rule', locale),
      icon: RotateCcw,
      onSelect: () => handlers.onResetOverride?.(item)
    });
  }

  if (!item.virtual) {
    entries.push(
      { kind: 'separator' },
      {
        kind: 'item',
        id: 'board-remove',
        testId: 'cm-board-remove',
        label: bi('从看板移出', 'Remove from Board', locale),
        icon: Trash2,
        danger: true,
        onSelect: () => handlers.onRemove(item)
      }
    );
  }

  return {
    id: `board-card-${item.id}`,
    ariaLabel: bi(`看板卡片「${item.live.title}」操作`, `Board card actions for ${item.live.title}`, locale),
    testId: 'board-card-context-menu',
    point,
    entries
  };
}
