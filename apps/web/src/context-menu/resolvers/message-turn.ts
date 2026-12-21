import {
  CheckSquare,
  Copy,
  CornerDownRight,
  Download,
  FileDown,
  FileText,
  ImageDown,
  MessageSquareText,
  RotateCcw,
  ScrollText,
  TextQuote
} from 'lucide-react';
import { bi } from '../../i18n';
import { copyText } from '../../session-context-menu';
import { findMessageContextMeta } from '../dom-registries';
import { captureBlockAnchor } from '../../inline-annotations';
import { findQuotableBlock, quotableBlockLabel } from '../../quote-blocks';
import type { ContextMenuEntry, ContextMenuEnvironment, ContextMenuPoint, ContextMenuSpec } from '../types';

export function resolveMessageTurnContextMenu(params: {
  target: Element;
  point: ContextMenuPoint;
  env: ContextMenuEnvironment;
}): ContextMenuSpec | null {
  const { target, point, env } = params;
  const scope = env.findSessionScope(target);
  if (!scope) return null;

  const turnEl = target.closest<HTMLElement>('[data-timeline-turn]');
  const messageHit = findMessageContextMeta(target);
  const assistantEl = target.closest<HTMLElement>('[data-assistant-output]');
  const userBubbleEl = target.closest<HTMLElement>('.ui-user-bubble');

  if (!messageHit && !assistantEl && !userBubbleEl && !turnEl) {
    return null;
  }

  const { locale } = env;
  const turnId = messageHit?.meta.turnId ?? turnEl?.dataset.timelineTurn;
  const sectionId = messageHit?.meta.sectionId;
  const isUser = messageHit ? messageHit.meta.role === 'user' : Boolean(userBubbleEl && !assistantEl);
  const contentRoot = messageHit?.element ?? assistantEl ?? userBubbleEl ?? turnEl;
  const plainText = (contentRoot?.textContent ?? '').trim();
  const rawMarkdown = (messageHit?.meta.rawMarkdown ?? '').trim() || plainText;

  const entries: ContextMenuEntry[] = [];

  // 组 1（内容复用）
  if (rawMarkdown) {
    entries.push({
      kind: 'item',
      id: 'msg-copy-markdown',
      testId: 'cm-msg-copy-md',
      label: bi('复制消息（Markdown）', 'Copy Message (Markdown)', locale),
      icon: Copy,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(rawMarkdown);
        if (res.ok) {
          ctx.notify(bi('已复制消息 Markdown', 'Copied message Markdown', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制消息', 'Copy Message', locale), rawMarkdown);
      }
    });
  }

  if (plainText) {
    entries.push({
      kind: 'item',
      id: 'msg-copy-plain',
      testId: 'cm-msg-copy-plain',
      label: bi('复制纯文本', 'Copy Plain Text', locale),
      icon: FileText,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(plainText);
        if (res.ok) {
          ctx.notify(bi('已复制纯文本', 'Copied plain text', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制纯文本', 'Copy Plain Text', locale), plainText);
      }
    });
  }

  if (scope.canQuote && !scope.isArchived && rawMarkdown) {
    if (isUser) {
      entries.push({
        kind: 'item',
        id: 'msg-refill-input',
        testId: 'cm-msg-refill',
        label: bi('重新填入输入框', 'Refill into Input', locale),
        icon: RotateCcw,
        onSelect: () => scope.onRefillInput(rawMarkdown)
      });
    } else {
      // 块级一键引用：右键命中段落 / 列表项 / 代码块时直接整段收进多段引用构造器。
      const block = findQuotableBlock(target);
      if (block) {
        const zhLabel = quotableBlockLabel(block.kind, 'zh-CN');
        const enLabel = quotableBlockLabel(block.kind, 'en-US');
        const blockAnchor = captureBlockAnchor(block.element, block.text, 'block');
        entries.push({
          kind: 'item',
          id: 'msg-quote-block',
          testId: 'cm-msg-quote-block',
          label: bi(`批注此${zhLabel}`, `Annotate This ${enLabel}`, locale),
          icon: TextQuote,
          onSelect: () => scope.onQuoteReply(block.text, bi(zhLabel, enLabel, locale), blockAnchor)
        });
      }
      const fullAnchor = captureBlockAnchor(assistantEl ?? contentRoot, rawMarkdown, 'full');
      entries.push({
        kind: 'item',
        id: 'msg-quote-full',
        testId: 'cm-msg-quote-full',
        label: bi('引用整条回复', 'Quote Full Reply', locale),
        icon: CornerDownRight,
        onSelect: () => scope.onQuoteReply(rawMarkdown, undefined, fullAnchor)
      });
    }
  }

  // 组 2（图片与 Trace 导出）
  const moreExportEntries: ContextMenuEntry[] = [];
  if (turnId) {
    moreExportEntries.push({
      kind: 'item',
      id: 'msg-export-turn',
      testId: 'cm-msg-export-turn',
      label: bi('导出本轮对话为图片', 'Export Full Turn as Image', locale),
      icon: MessageSquareText,
      onSelect: () =>
        scope.onOpenShareImageStudio({
          scope: 'with_prompt',
          anchorTurnId: turnId,
          ...(sectionId ? { anchorItemId: sectionId } : {})
        })
    });
  }

  moreExportEntries.push(
    {
      kind: 'item',
      id: 'msg-export-multi',
      testId: 'cm-msg-export-multi',
      label: bi('多选消息导出图片…', 'Select Messages to Export…', locale),
      icon: CheckSquare,
      onSelect: () => scope.onEnterShareSelectMode(sectionId ? [sectionId] : undefined)
    },
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'msg-export-trace',
      testId: 'cm-msg-export-trace',
      label: bi('导出会话 Trace', 'Export Session Trace', locale),
      icon: FileDown,
      onSelect: () => scope.onExportTrace()
    }
  );

  entries.push(
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'msg-export-single',
      testId: 'cm-msg-export-single',
      label: bi('导出本条为图片', 'Export Message as Image', locale),
      icon: ImageDown,
      onSelect: () =>
        scope.onOpenShareImageStudio({
          scope: 'reply_only',
          ...(turnId ? { anchorTurnId: turnId } : {}),
          ...(sectionId ? { anchorItemId: sectionId } : {})
        })
    },
    {
      kind: 'submenu',
      id: 'msg-export-more',
      testId: 'cm-msg-export-more',
      label: bi('更多导出', 'More Export', locale),
      icon: Download,
      entries: moreExportEntries
    }
  );

  // 组 3（诊断）
  entries.push(
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'msg-raw-log',
      testId: 'cm-msg-raw-log',
      label: bi('查看请求轨迹 / 原始日志', 'View Request Trajectory / Raw Log', locale),
      icon: ScrollText,
      onSelect: () => scope.onOpenRawLog()
    }
  );

  return {
    id: 'message-turn',
    ariaLabel: bi('消息操作', 'Message Actions', locale),
    testId: 'context-menu-message',
    point,
    entries
  };
}
