import { useCallback, type MouseEvent as ReactMouseEvent } from 'react';
import { useContextMenu } from './ContextMenuProvider';
import type { ContextMenuPoint, ContextMenuSpec } from './types';

export type ContextMenuSpecBuilder<E extends HTMLElement = HTMLElement> = (
  point: ContextMenuPoint,
  event: ReactMouseEvent<E>
) => ContextMenuSpec | null;

/**
 * 专有域组件（会话行、项目分组、便签、看板、论文伴读、文件树、终端等）的声明式右键 Hook：
 * - 自动遵守全局总开关、Shift+右键、触屏零劫持与 DOM 豁免规则；
 * - 命中时调用 event.preventDefault() 并写入全局单例，冒泡到 document 自动去重，绝不出现双菜单。
 */
export function useContextMenuTrigger<E extends HTMLElement = HTMLElement>(
  buildSpec: ContextMenuSpecBuilder<E>,
  options: { disabled?: boolean } = {}
) {
  const { openMenu, shouldBypassEvent } = useContextMenu();

  return useCallback((event: ReactMouseEvent<E>) => {
    if (options.disabled) return;
    if (event.defaultPrevented) return;
    if (shouldBypassEvent({ shiftKey: event.shiftKey, target: event.target })) return;
    const spec = buildSpec({ x: event.clientX, y: event.clientY }, event);
    if (!spec) return;
    event.preventDefault();
    openMenu(spec);
  }, [buildSpec, openMenu, options.disabled, shouldBypassEvent]);
}
