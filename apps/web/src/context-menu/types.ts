import type { ComponentType, ReactNode } from 'react';
import type { Locale, SystemOpenersResponse } from '@agent-dock/agent-dock-shared';
import type { QuoteAnchor } from '../multi-quote';
import type { SelectionExportPayload } from '../selection-image-export';
import type { TraceDetailLevel, TraceImageScope } from '../trace-image-export-model';

export type ContextMenuPoint = { x: number; y: number };
export type ContextMenuSize = { width: number; height: number };
export type ContextMenuViewport = { width: number; height: number };

export type ContextMenuIcon = ComponentType<{
  size?: number;
  className?: string;
  strokeWidth?: number;
}>;

export interface ContextMenuActionContext {
  close(): void;
  showManualCopy(label: string, value: string): void;
  notify(text: string, tone?: 'info' | 'success' | 'error'): void;
}

export interface ContextMenuHeaderEntry {
  kind: 'header';
  id: string;
  text: string;
  mono?: boolean;
}

export interface ContextMenuSeparatorEntry {
  kind: 'separator';
  id?: string;
}

export interface ContextMenuCustomEntry {
  kind: 'custom';
  id: string;
  render(ctx: { close(): void }): ReactNode;
}

export interface ContextMenuItemEntry {
  kind: 'item';
  id: string;
  label: string;
  icon?: ContextMenuIcon;
  iconClassName?: string;
  shortcut?: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  testId?: string;
  /** 复制失败等需要保留菜单展开的场景设为 true，由 onSelect 自行调用 ctx.close()。 */
  keepOpen?: boolean;
  onSelect(ctx: ContextMenuActionContext): void | Promise<void>;
}

export interface ContextMenuSubmenuEntry {
  kind: 'submenu';
  id: string;
  label: string;
  icon?: ContextMenuIcon;
  iconClassName?: string;
  disabled?: boolean;
  disabledReason?: string;
  testId?: string;
  entries: ContextMenuEntry[];
}

export type ContextMenuEntry =
  | ContextMenuHeaderEntry
  | ContextMenuSeparatorEntry
  | ContextMenuCustomEntry
  | ContextMenuItemEntry
  | ContextMenuSubmenuEntry;

export interface ContextMenuSpec {
  id?: string;
  ariaLabel: string;
  point: ContextMenuPoint;
  anchor?: HTMLElement | null;
  testId?: string;
  width?: number;
  entries: ContextMenuEntry[];
  onClose?: () => void;
}

export interface SessionContextMenuScope {
  sessionId: string;
  cwd?: string;
  isArchived: boolean;
  canQuote: boolean;
  canOpenLocally: boolean;
  remoteOnlyReason?: 'remote_node' | 'ssh';
  openers?: SystemOpenersResponse;
  onRefreshOpeners?(): void;
  onQuoteReply(text: string, label?: string, anchor?: QuoteAnchor): void;
  onRefillInput(text: string): void;
  onSearchInSession(query: string): void;
  onExportSelectionImage(payload: SelectionExportPayload): void;
  onOpenShareImageStudio(options: {
    scope: TraceImageScope;
    anchorTurnId?: string;
    anchorItemId?: string;
    initialSelectedIds?: string[];
    initialTraceDetail?: TraceDetailLevel;
  }): void;
  onEnterShareSelectMode(initialIds?: readonly string[]): void;
  onExportTrace(): void;
  onOpenRawLog(): void;
  onOpenFilePreview(options: { filePath: string; startLine?: number; endLine?: number }): void;
  onOpenPaperReader?(options: { filePath: string; title?: string }): void;
  paperReadingAllowed: boolean;
}

export interface ContextMenuEnvironment {
  locale: Locale;
  resolvedTheme: 'light' | 'dark';
  isRestricted: boolean;
  isElectron: boolean;
  isSecureContext: boolean;
  larkConfigured: boolean;
  openers?: SystemOpenersResponse;
  onRefreshOpeners?(): void;
  onNewSession(): void;
  onToggleTheme(): void;
  onOpenSettings(): void;
  notify(text: string, tone?: 'info' | 'success' | 'error'): void;
  findSessionScope(target: Element | null): SessionContextMenuScope | undefined;
}

/**
 * 规整菜单项列表：
 * - 递归规整二级子菜单（严禁 3 级嵌套，展平任何误传的三级子菜单）；
 * - 移除首尾孤立分割线与连续重复分割线；
 * - 丢弃不含任何可见项的空子菜单（除非显式标为禁用说明项）。
 */
export function normalizeContextMenuEntries(
  entries: readonly ContextMenuEntry[],
  depth = 0
): ContextMenuEntry[] {
  const cleaned: ContextMenuEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === 'separator') {
      const prev = cleaned.at(-1);
      if (!prev || prev.kind === 'separator') continue;
      cleaned.push(entry);
      continue;
    }
    if (entry.kind === 'submenu') {
      if (depth >= 1) {
        // 严控最多 2 级，避免出现 3 级嵌套菜单。
        const flattened = normalizeContextMenuEntries(entry.entries, depth + 1);
        for (const sub of flattened) {
          if (sub.kind === 'separator' && (!cleaned.length || cleaned.at(-1)?.kind === 'separator')) continue;
          cleaned.push(sub);
        }
        continue;
      }
      const subEntries = normalizeContextMenuEntries(entry.entries, depth + 1);
      const hasActionable = subEntries.some(sub => sub.kind !== 'separator');
      if (!hasActionable && !entry.disabled) continue;
      cleaned.push({ ...entry, entries: subEntries });
      continue;
    }
    cleaned.push(entry);
  }
  while (cleaned.length > 0 && cleaned[0]?.kind === 'separator') cleaned.shift();
  while (cleaned.length > 0 && cleaned.at(-1)?.kind === 'separator') cleaned.pop();
  return cleaned;
}

export function isFocusableEntry(
  entry: ContextMenuEntry
): entry is ContextMenuItemEntry | ContextMenuSubmenuEntry {
  return (entry.kind === 'item' || entry.kind === 'submenu') && !entry.disabled;
}
