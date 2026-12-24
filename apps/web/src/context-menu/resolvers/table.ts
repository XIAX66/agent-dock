import {
  Code2,
  Copy,
  CornerDownRight,
  Download,
  FileSpreadsheet,
  FileText,
  ImageDown,
  Maximize2,
  SlidersHorizontal,
  Table2
} from 'lucide-react';
import { bi } from '../../i18n';
import { copyText } from '../../session-context-menu';
import { canCopyImageToClipboard } from '../../trace-image-rasterize';
import { findRichTableHandle } from '../dom-registries';
import {
  copyTableAsPng,
  copyTableRich,
  exportTableAsCsv,
  exportTableAsPng,
  extractTableData,
  serializeTableToTsv
} from '../table-export';
import { resolveTableExportExtensionEntries } from '../table-export-extensions';
import type { ContextMenuEntry, ContextMenuEnvironment, ContextMenuPoint, ContextMenuSpec } from '../types';

function isSingleCellPartialSelection(tableEl: HTMLTableElement, selection: Selection | null): string | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const text = selection.toString().trim();
  if (!text) return null;
  const range = selection.getRangeAt(0);
  const startNode = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const endNode = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
  const startCell = startNode?.closest('td, th') ?? null;
  const endCell = endNode?.closest('td, th') ?? null;
  if (startCell && endCell && startCell === endCell && tableEl.contains(startCell)) {
    return text;
  }
  return null;
}

export function resolveTableContextMenu(params: {
  target: Element;
  point: ContextMenuPoint;
  env: ContextMenuEnvironment;
  selection: Selection | null;
}): ContextMenuSpec | null {
  const { target, point, env, selection } = params;
  const { locale, isSecureContext, isElectron } = env;

  const richWrap = target.closest<HTMLElement>('[data-testid="rich-table"]');
  const richHandle = findRichTableHandle(richWrap ?? target);
  const tableEl = target.closest('table') ?? richWrap?.querySelector('table') ?? null;

  // 若 RichTableBlock 当前处于源码视图，不进入表格数据模式，但保留切换回表格视图的友好路径（或走代码块）
  if (!tableEl) {
    if (richHandle?.isShowingSource()) {
      const rawMd = richHandle.getRawMarkdown() ?? '';
      return {
        id: 'table-source',
        ariaLabel: bi('表格源码操作', 'Table Source Actions', locale),
        testId: 'context-menu-table',
        point,
        entries: [
          {
            kind: 'item',
            id: 'table-source-copy',
            label: bi('复制为 Markdown', 'Copy as Markdown', locale),
            icon: Copy,
            keepOpen: true,
            onSelect: async ctx => {
              const res = await copyText(rawMd);
              if (res.ok) {
                ctx.notify(bi('已复制表格 Markdown', 'Copied table Markdown', locale), 'success');
                ctx.close();
                return;
              }
              ctx.showManualCopy(bi('复制为 Markdown', 'Copy as Markdown', locale), rawMd);
            }
          },
          { kind: 'separator' },
          {
            kind: 'item',
            id: 'table-toggle-view',
            testId: 'cm-table-toggle-source',
            label: bi('切换回表格视图', 'Switch to Table View', locale),
            icon: Table2,
            onSelect: () => richHandle.toggleSource()
          }
        ]
      };
    }
    return null;
  }

  // 多单元格/跨行自由划词交给场景 1（选中文字）；单单元格内局部划词在表格菜单顶部保留「复制选中文本」。
  const selectedText = selection && !selection.isCollapsed ? selection.toString().trim() : '';
  const singleCellSelected = isSingleCellPartialSelection(tableEl, selection);
  if (selectedText && !singleCellSelected) {
    return null;
  }

  const data = extractTableData(tableEl, richHandle?.getRawMarkdown(), target);
  if (data.colCount === 0) return null;

  const scope = env.findSessionScope(tableEl);
  const canCopyPng = (isSecureContext || isElectron) && canCopyImageToClipboard();

  const headerText = bi(
    `表格 · ${data.colCount} 列 × ${data.totalRowCount} 行`,
    `Table · ${data.colCount} cols × ${data.totalRowCount} rows`,
    locale
  );

  const runPngExport = async (ctx: { notify(text: string, tone?: 'info' | 'success' | 'error'): void }) => {
    try {
      ctx.notify(bi('正在导出表格图片…', 'Exporting table PNG…', locale), 'info');
      const result = await exportTableAsPng(tableEl);
      ctx.notify(
        bi(
          `已导出表格图片（${result.width} × ${result.height} · @${result.scale}x PNG）`,
          `Exported table PNG (${result.width} × ${result.height} · @${result.scale}x)`,
          locale
        ),
        'success'
      );
    } catch {
      ctx.notify(bi('导出表格图片失败', 'Failed to export table PNG', locale), 'error');
    }
  };

  const runXlsxExport = async (ctx: { notify(text: string, tone?: 'info' | 'success' | 'error'): void }) => {
    try {
      const { exportTableAsXlsx } = await import('../table-export-xlsx');
      exportTableAsXlsx(data);
      ctx.notify(bi('已导出 Excel 表格（.xlsx）', 'Exported Excel workbook (.xlsx)', locale), 'success');
    } catch {
      ctx.notify(bi('导出 Excel 表格失败', 'Failed to export Excel workbook', locale), 'error');
    }
  };

  const exportSubmenuEntries: ContextMenuEntry[] = [
    {
      kind: 'item',
      id: 'table-export-png-sub',
      testId: 'cm-table-export-png-sub',
      label: bi('导出为图片（PNG）', 'Export as Image (PNG)', locale),
      icon: ImageDown,
      onSelect: runPngExport
    },
    ...(scope
      ? [{
          kind: 'item' as const,
          id: 'table-export-image-studio',
          testId: 'cm-table-export-image-studio',
          label: bi('按宽度导出图片…', 'Export Image with Width…', locale),
          icon: SlidersHorizontal,
          onSelect: () => {
            scope.onExportSelectionImage({
              markdown: data.markdown,
              plainText: serializeTableToTsv(data)
            });
          }
        }]
      : []),
    ...(canCopyPng
      ? [{
          kind: 'item' as const,
          id: 'table-copy-png',
          testId: 'cm-table-copy-png',
          label: bi('复制表格为图片', 'Copy Table as Image', locale),
          icon: Copy,
          onSelect: async (ctx: { notify(text: string, tone?: 'info' | 'success' | 'error'): void }) => {
            try {
              ctx.notify(bi('正在生成表格图片…', 'Rendering table image…', locale), 'info');
              const result = await copyTableAsPng(tableEl);
              if (result.ok) {
                ctx.notify(bi('已复制表格图片到剪贴板', 'Copied table image to clipboard', locale), 'success');
              } else {
                ctx.notify(bi('复制表格图片失败，请改用导出 PNG', 'Failed to copy table image — export as PNG instead', locale), 'error');
              }
            } catch {
              ctx.notify(bi('生成表格图片失败', 'Failed to render table image', locale), 'error');
            }
          }
        }]
      : []),
    {
      kind: 'item',
      id: 'table-export-csv',
      testId: 'cm-table-export-csv',
      label: bi('导出为 CSV（.csv）', 'Export as CSV (.csv)', locale),
      icon: FileText,
      onSelect: ctx => {
        exportTableAsCsv(data);
        ctx.notify(bi('已导出 CSV 表格（.csv）', 'Exported CSV file (.csv)', locale), 'success');
      }
    },
    {
      kind: 'item',
      id: 'table-export-xlsx',
      testId: 'cm-table-export-xlsx',
      label: bi('导出为 Excel（.xlsx）', 'Export as Excel (.xlsx)', locale),
      icon: FileSpreadsheet,
      onSelect: runXlsxExport
    }
  ];

  // P2 扩展插槽（飞书电子表格 / 多维表格）：仅当已注册扩展且已配置飞书机器人时渲染分组
  const cloudExtensions = resolveTableExportExtensionEntries(data, env);
  if (cloudExtensions.length > 0) {
    exportSubmenuEntries.push({ kind: 'separator' }, ...cloudExtensions);
  }

  const entries: ContextMenuEntry[] = [
    { kind: 'header', id: 'table-header', text: headerText, mono: true }
  ];

  if (singleCellSelected) {
    entries.push({
      kind: 'item',
      id: 'table-copy-selection',
      testId: 'cm-table-copy-selection',
      label: bi('复制选中文本', 'Copy Selected Text', locale),
      icon: Copy,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(singleCellSelected);
        if (res.ok) {
          ctx.notify(bi('已复制选中文本', 'Copied selected text', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制选中文本', 'Copy Selected Text', locale), singleCellSelected);
      }
    });
  }

  if (data.activeCellText !== undefined && data.activeCellText.length > 0) {
    const cellValue = data.activeCellText;
    entries.push({
      kind: 'item',
      id: 'table-copy-cell',
      testId: 'cm-table-copy-cell',
      label: bi('复制单元格', 'Copy Cell', locale),
      icon: Copy,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(cellValue);
        if (res.ok) {
          ctx.notify(bi('已复制单元格内容', 'Copied cell value', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制单元格', 'Copy Cell', locale), cellValue);
      }
    });
  }

  entries.push(
    {
      kind: 'item',
      id: 'table-copy-rich',
      testId: 'cm-table-copy-rich',
      label: bi('复制表格', 'Copy Table', locale),
      icon: Table2,
      hint: bi('Excel / 飞书', 'Excel / Lark', locale),
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyTableRich(data);
        if (res.ok) {
          ctx.notify(bi('已复制表格（可直接粘贴到 Excel / 飞书）', 'Copied table (paste into Excel / Lark)', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制表格', 'Copy Table', locale), data.markdown);
      }
    },
    {
      kind: 'item',
      id: 'table-copy-markdown',
      testId: 'cm-table-copy-markdown',
      label: bi('复制为 Markdown', 'Copy as Markdown', locale),
      icon: Code2,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(data.markdown);
        if (res.ok) {
          ctx.notify(bi('已复制表格 Markdown', 'Copied table Markdown', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制为 Markdown', 'Copy as Markdown', locale), data.markdown);
      }
    },
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'table-export-png',
      testId: 'cm-table-export-png',
      label: bi('导出表格为图片（PNG）', 'Export Table as PNG', locale),
      icon: ImageDown,
      onSelect: runPngExport
    },
    {
      kind: 'submenu',
      id: 'table-export-submenu',
      testId: 'cm-table-export-submenu',
      label: bi('导出表格', 'Export Table', locale),
      icon: Download,
      entries: exportSubmenuEntries
    }
  );

  const hasGroup3 = Boolean(richHandle || (scope && scope.canQuote && !scope.isArchived));
  if (hasGroup3) {
    entries.push({ kind: 'separator' });
    if (richHandle) {
      if (richHandle.openFullscreen) {
        const openFs = richHandle.openFullscreen;
        entries.push({
          kind: 'item',
          id: 'table-fullscreen',
          testId: 'cm-table-fullscreen',
          label: bi('宽屏全屏查看', 'Open Fullscreen Viewer', locale),
          icon: Maximize2,
          onSelect: () => openFs()
        });
      }
      entries.push({
        kind: 'item',
        id: 'table-toggle-source',
        testId: 'cm-table-toggle-source',
        label: richHandle.isShowingSource()
          ? bi('切换回表格视图', 'Switch to Table View', locale)
          : bi('查看 Markdown 源码', 'View Markdown Source', locale),
        icon: richHandle.isShowingSource() ? Table2 : Code2,
        onSelect: () => richHandle.toggleSource()
      });
    }
    if (scope && scope.canQuote && !scope.isArchived) {
      entries.push({
        kind: 'item',
        id: 'table-quote',
        testId: 'cm-table-quote',
        label: bi('引用表格到输入框', 'Quote Table to Input', locale),
        icon: CornerDownRight,
        onSelect: () => scope.onQuoteReply(data.markdown)
      });
    }
  }

  return {
    id: 'table',
    ariaLabel: bi('表格操作', 'Table Actions', locale),
    testId: 'context-menu-table',
    point,
    entries
  };
}
