import { ClipboardPaste, Copy, FileText, Scissors, TextSelect } from 'lucide-react';
import { bi } from '../../i18n';
import { copyText } from '../../session-context-menu';
import { shortcutLabel } from '../../useShortcuts';
import { captureEditableSnapshot, executeEditablePaste } from '../editable-adapter';
import type { ContextMenuEntry, ContextMenuEnvironment, ContextMenuPoint, ContextMenuSpec } from '../types';

export function resolveEditableContextMenu(params: {
  target: Element;
  point: ContextMenuPoint;
  env: ContextMenuEnvironment;
}): ContextMenuSpec | null {
  const snapshot = captureEditableSnapshot(params.target);
  if (!snapshot) return null;

  const { locale } = params.env;
  const hasSelection = snapshot.selectedText.length > 0;
  const pasteShortcut = shortcutLabel('v');

  const handlePaste = async (
    plainTextOnly: boolean,
    ctx: { notify(text: string, tone?: 'info' | 'success' | 'error'): void }
  ) => {
    const result = await executeEditablePaste(snapshot, { plainTextOnly });
    if (result.ok) return;
    if (result.reason === 'denied') {
      ctx.notify(
        bi(
          `浏览器限制读取剪贴板，请直接按 ${pasteShortcut} 粘贴`,
          `Clipboard read blocked by browser — press ${pasteShortcut} to paste`,
          locale
        ),
        'info'
      );
      return;
    }
    if (result.reason === 'unsupported') {
      ctx.notify(
        bi(
          `当前环境不支持网页读取剪贴板，请直接按 ${pasteShortcut} 粘贴`,
          `Clipboard read is unavailable here — press ${pasteShortcut} to paste`,
          locale
        ),
        'info'
      );
    }
  };

  const entries: ContextMenuEntry[] = [
    {
      kind: 'item',
      id: 'edit-cut',
      testId: 'cm-edit-cut',
      label: bi('剪切', 'Cut', locale),
      icon: Scissors,
      shortcut: shortcutLabel('x'),
      disabled: snapshot.readOnly || !hasSelection,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(snapshot.selectedText);
        if (res.ok) {
          snapshot.deleteSelection();
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('剪切', 'Cut', locale), snapshot.selectedText);
      }
    },
    {
      kind: 'item',
      id: 'edit-copy',
      testId: 'cm-edit-copy',
      label: bi('复制', 'Copy', locale),
      icon: Copy,
      shortcut: shortcutLabel('c'),
      disabled: !hasSelection,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(snapshot.selectedText);
        if (res.ok) {
          snapshot.focus();
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制', 'Copy', locale), snapshot.selectedText);
      }
    },
    {
      kind: 'item',
      id: 'edit-paste',
      testId: 'cm-edit-paste',
      label: bi('粘贴', 'Paste', locale),
      icon: ClipboardPaste,
      shortcut: pasteShortcut,
      disabled: snapshot.readOnly,
      onSelect: ctx => handlePaste(false, ctx)
    }
  ];

  if (snapshot.supportsPlainPaste) {
    entries.push({
      kind: 'item',
      id: 'edit-paste-plain',
      testId: 'cm-edit-paste-plain',
      label: bi('粘贴为纯文本', 'Paste as Plain Text', locale),
      icon: FileText,
      shortcut: shortcutLabel('v', true),
      disabled: snapshot.readOnly,
      onSelect: ctx => handlePaste(true, ctx)
    });
  }

  entries.push(
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'edit-select-all',
      testId: 'cm-edit-select-all',
      label: bi('全选', 'Select All', locale),
      icon: TextSelect,
      shortcut: shortcutLabel('a'),
      disabled: !snapshot.hasContent,
      onSelect: () => {
        snapshot.selectAll();
      }
    }
  );

  return {
    id: 'editable',
    ariaLabel: bi('编辑操作', 'Edit Actions', locale),
    testId: 'context-menu-editable',
    point: params.point,
    entries
  };
}
