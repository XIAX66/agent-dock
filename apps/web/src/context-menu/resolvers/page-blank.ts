import { ArrowLeft, ArrowRight, Moon, Plus, RotateCw, Settings, Sun } from 'lucide-react';
import { bi } from '../../i18n';
import { shortcutLabel } from '../../useShortcuts';
import type { ContextMenuEntry, ContextMenuEnvironment, ContextMenuPoint, ContextMenuSpec } from '../types';

/**
 * 场景 9：页面空白区右键菜单（用户拍板 light_useful：2 组共 6 项，受限分享态隐藏新建会话）。
 * - 组 1（浏览器导航）：返回 / 前进 / 重新加载
 * - 组 2（AgentDock 高频动作）：新建会话 / 切换浅色·深色模式 / 打开设置
 */
export function resolvePageBlankContextMenu(params: {
  point: ContextMenuPoint;
  env: ContextMenuEnvironment;
}): ContextMenuSpec {
  const { point, env } = params;
  const { locale, resolvedTheme, isRestricted } = env;
  const isDark = resolvedTheme === 'dark';

  const entries: ContextMenuEntry[] = [
    {
      kind: 'item',
      id: 'page-back',
      testId: 'cm-page-back',
      label: bi('返回', 'Back', locale),
      icon: ArrowLeft,
      onSelect: () => window.history.back()
    },
    {
      kind: 'item',
      id: 'page-forward',
      testId: 'cm-page-forward',
      label: bi('前进', 'Forward', locale),
      icon: ArrowRight,
      onSelect: () => window.history.forward()
    },
    {
      kind: 'item',
      id: 'page-reload',
      testId: 'cm-page-reload',
      label: bi('重新加载', 'Reload', locale),
      icon: RotateCw,
      shortcut: shortcutLabel('r'),
      onSelect: () => window.location.reload()
    },
    { kind: 'separator' },
    ...(!isRestricted
      ? [{
          kind: 'item' as const,
          id: 'page-new-session',
          testId: 'cm-page-new-session',
          label: bi('新建会话', 'New Chat', locale),
          icon: Plus,
          onSelect: () => env.onNewSession()
        }]
      : []),
    {
      kind: 'item',
      id: 'page-toggle-theme',
      testId: 'cm-page-toggle-theme',
      label: isDark
        ? bi('切换为浅色模式', 'Switch to Light Mode', locale)
        : bi('切换为深色模式', 'Switch to Dark Mode', locale),
      icon: isDark ? Sun : Moon,
      onSelect: () => env.onToggleTheme()
    },
    {
      kind: 'item',
      id: 'page-open-settings',
      testId: 'cm-page-open-settings',
      label: bi('打开设置', 'Open Settings', locale),
      icon: Settings,
      onSelect: () => env.onOpenSettings()
    }
  ];

  return {
    id: 'page-blank',
    ariaLabel: bi('页面操作', 'Page Actions', locale),
    testId: 'context-menu-page-blank',
    point,
    entries
  };
}
