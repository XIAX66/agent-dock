import { ASSISTANT_OUTPUT_SELECTOR } from './selection-quote';

/** 助手回复里可以被「块级一键引用」的语义块。 */
export const QUOTABLE_BLOCK_SELECTOR = 'p, li, pre, blockquote, h1, h2, h3, h4, .markdown-table-scroll';

export type QuotableBlockKind = 'paragraph' | 'list-item' | 'code' | 'quote' | 'heading' | 'table';

export interface QuotableBlock {
  element: HTMLElement;
  kind: QuotableBlockKind;
  text: string;
}

function kindOf(element: HTMLElement): QuotableBlockKind {
  const tag = element.tagName.toLowerCase();
  if (tag === 'li') return 'list-item';
  if (tag === 'pre') return 'code';
  if (tag === 'blockquote') return 'quote';
  if (/^h[1-6]$/.test(tag)) return 'heading';
  if (element.classList.contains('markdown-table-scroll')) return 'table';
  return 'paragraph';
}

/**
 * 从命中元素向上找最近的可引用块：必须位于助手输出内，且不在交互卡片 / 代码块工具条等控件里。
 * 列表项优先取最内层 `<li>`，代码块取整段 `<pre>`，段落嵌在列表项里时取列表项。
 */
export function findQuotableBlock(target: Element | null): QuotableBlock | null {
  if (!target) return null;
  const root = target.closest<HTMLElement>(ASSISTANT_OUTPUT_SELECTOR);
  if (!root) return null;
  if (target.closest('button, input, textarea, select, [data-ask-card], [data-confirm-card], [data-plugin-card], [data-block-quote-ignore]')) return null;
  let element = target.closest<HTMLElement>(QUOTABLE_BLOCK_SELECTOR);
  if (!element || !root.contains(element)) return null;
  const pre = element.closest<HTMLElement>('pre');
  if (pre && root.contains(pre)) element = pre;
  else if (element.tagName.toLowerCase() === 'p') {
    const ancestor = element.closest<HTMLElement>('li, blockquote');
    if (ancestor && root.contains(ancestor)) element = ancestor;
  }
  const text = (element.innerText ?? element.textContent ?? '').replace(/\u00a0/g, ' ').trim();
  if (!text) return null;
  return { element, kind: kindOf(element), text };
}

export function quotableBlockLabel(kind: QuotableBlockKind, locale: 'zh-CN' | 'en-US' | string): string {
  const zh: Record<QuotableBlockKind, string> = {
    paragraph: '段落', 'list-item': '列表项', code: '代码块', quote: '引用块', heading: '标题', table: '表格'
  };
  const en: Record<QuotableBlockKind, string> = {
    paragraph: 'Paragraph', 'list-item': 'List item', code: 'Code block', quote: 'Quote', heading: 'Heading', table: 'Table'
  };
  return locale === 'en-US' ? en[kind] : zh[kind];
}
