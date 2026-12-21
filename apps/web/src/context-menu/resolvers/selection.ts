import { Code2, Copy, CornerDownRight, Globe, ImageDown, Search } from 'lucide-react';
import { bi } from '../../i18n';
import { captureSelectionAnchor } from '../../inline-annotations';
import { extractSelectionMarkdown } from '../../selection-image-export';
import { copyText } from '../../session-context-menu';
import { shortcutLabel } from '../../useShortcuts';
import type { ContextMenuEntry, ContextMenuEnvironment, ContextMenuPoint, ContextMenuSpec } from '../types';

function truncatePreview(text: string, max = 18): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, max - 1)}…`;
}

export function resolveSelectionContextMenu(params: {
  target: Element;
  point: ContextMenuPoint;
  env: ContextMenuEnvironment;
  selection: Selection | null;
}): ContextMenuSpec | null {
  const { target, point, env, selection } = params;
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

  const rawText = selection.toString();
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const { locale } = env;
  const scope = env.findSessionScope(target);
  const range = selection.getRangeAt(0);
  const commonEl = range.commonAncestorContainer instanceof Element
    ? range.commonAncestorContainer
    : range.commonAncestorContainer.parentElement;
  const inMarkdownArea = Boolean(
    commonEl?.closest('.markdown, [data-assistant-output], .ui-user-bubble')
    || target.closest('.markdown, [data-assistant-output], .ui-user-bubble')
  );
  const inTimeline = Boolean(
    scope && (target.closest('[data-timeline-turn]') || commonEl?.closest('[data-timeline-turn]'))
  );

  // 提前在菜单打开瞬间快照 Markdown 选区与正文锚点（防止点击动作期间选区改变）
  const mdPayload = inMarkdownArea ? extractSelectionMarkdown(selection, rawText) : null;
  const capturedAnchor = inTimeline ? captureSelectionAnchor(selection, null) : undefined;
  const singleLineSearchable = !trimmed.includes('\n') && trimmed.length <= 120;

  const entries: ContextMenuEntry[] = [];

  // 组 1（核心动作）
  if (inTimeline && scope && scope.canQuote && !scope.isArchived) {
    entries.push({
      kind: 'item',
      id: 'sel-quote',
      testId: 'cm-sel-quote',
      label: bi('原地批注引用', 'Annotate Selection', locale),
      icon: CornerDownRight,
      onSelect: () => {
        window.getSelection()?.removeAllRanges();
        scope.onQuoteReply(trimmed, bi('划词', 'Selection', locale), capturedAnchor);
      }
    });
  }

  entries.push({
    kind: 'item',
    id: 'sel-copy',
    testId: 'cm-sel-copy',
    label: bi('复制', 'Copy', locale),
    icon: Copy,
    shortcut: shortcutLabel('c'),
    keepOpen: true,
    onSelect: async ctx => {
      const res = await copyText(rawText);
      if (res.ok) {
        ctx.notify(bi('已复制选中文本', 'Copied selection', locale), 'success');
        ctx.close();
        return;
      }
      ctx.showManualCopy(bi('复制', 'Copy', locale), rawText);
    }
  });

  if (mdPayload?.markdown) {
    const markdownText = mdPayload.markdown;
    entries.push({
      kind: 'item',
      id: 'sel-copy-markdown',
      testId: 'cm-sel-copy-md',
      label: bi('复制为 Markdown', 'Copy as Markdown', locale),
      icon: Code2,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(markdownText);
        if (res.ok) {
          ctx.notify(bi('已复制为 Markdown', 'Copied as Markdown', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制为 Markdown', 'Copy as Markdown', locale), markdownText);
      }
    });
  }

  // 组 2（导出与检索）
  const group2: ContextMenuEntry[] = [];
  if (inTimeline && scope && mdPayload?.plainText) {
    group2.push({
      kind: 'item',
      id: 'sel-export-image',
      testId: 'cm-sel-export-image',
      label: bi('导出选区为图片', 'Export Selection as Image', locale),
      icon: ImageDown,
      onSelect: () => {
        window.getSelection()?.removeAllRanges();
        scope.onExportSelectionImage(mdPayload);
      }
    });
  }

  if (scope && singleLineSearchable) {
    group2.push({
      kind: 'item',
      id: 'sel-search-session',
      testId: 'cm-sel-search-session',
      label: bi('在当前会话中搜索', 'Search in Conversation', locale),
      icon: Search,
      onSelect: () => {
        scope.onSearchInSession(trimmed);
      }
    });
  }

  if (singleLineSearchable) {
    const preview = truncatePreview(trimmed, 16);
    group2.push({
      kind: 'item',
      id: 'sel-search-web',
      testId: 'cm-sel-search-web',
      label: bi(`搜索“${preview}”`, `Search Web for “${preview}”`, locale),
      icon: Globe,
      onSelect: () => {
        const url = `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    });
  }

  if (group2.length > 0) {
    entries.push({ kind: 'separator' }, ...group2);
  }

  return {
    id: 'selection',
    ariaLabel: bi('选中文本操作', 'Text Selection Actions', locale),
    testId: 'context-menu-selection',
    point,
    entries
  };
}
