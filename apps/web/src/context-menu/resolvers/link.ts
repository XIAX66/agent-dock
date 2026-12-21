import { BookOpen, Code2, Copy, ExternalLink, Link2 } from 'lucide-react';
import { bi } from '../../i18n';
import { copyText } from '../../session-context-menu';
import type { ContextMenuEntry, ContextMenuEnvironment, ContextMenuPoint, ContextMenuSpec } from '../types';

function compactUrlHeader(href: string): string {
  try {
    const url = new URL(href, window.location.origin);
    const path = url.pathname === '/' ? '' : url.pathname;
    const compact = `${url.host}${path}${url.search}`;
    return compact.length > 48 ? `${compact.slice(0, 47)}…` : compact;
  } catch {
    return href.length > 48 ? `${href.slice(0, 47)}…` : href;
  }
}

export function resolveLinkContextMenu(params: {
  target: Element;
  point: ContextMenuPoint;
  env: ContextMenuEnvironment;
}): ContextMenuSpec | null {
  const { target, point, env } = params;
  const { locale } = env;

  // 1) 论文页码引文徽章（button.pr-page-citation / data-testid="paper-citation-pN"）
  const citationBtn = target.closest<HTMLButtonElement>('button.pr-page-citation');
  if (citationBtn) {
    const testId = citationBtn.getAttribute('data-testid') ?? '';
    const match = /^paper-citation-p(\d+)$/.exec(testId);
    const pageNum = match ? Number(match[1]) : undefined;
    const ariaText = citationBtn.getAttribute('aria-label')?.trim() || citationBtn.textContent?.trim() || '';
    const entries: ContextMenuEntry[] = [
      {
        kind: 'item',
        id: 'citation-jump',
        testId: 'cm-citation-jump',
        label: pageNum
          ? bi(`跳转到第 ${pageNum} 页`, `Jump to Page ${pageNum}`, locale)
          : bi('跳转定位', 'Jump to Citation', locale),
        icon: BookOpen,
        onSelect: () => citationBtn.click()
      },
      {
        kind: 'item',
        id: 'citation-copy',
        testId: 'cm-citation-copy',
        label: bi('复制引文', 'Copy Citation', locale),
        icon: Copy,
        keepOpen: true,
        onSelect: async ctx => {
          const text = pageNum ? bi(`第 ${pageNum} 页`, `p.${pageNum}`, locale) : ariaText;
          const res = await copyText(text);
          if (res.ok) {
            ctx.notify(bi('已复制引文', 'Copied citation', locale), 'success');
            ctx.close();
            return;
          }
          ctx.showManualCopy(bi('复制引文', 'Copy Citation', locale), text);
        }
      }
    ];
    return {
      id: 'paper-citation',
      ariaLabel: bi('引文操作', 'Citation Actions', locale),
      testId: 'context-menu-link',
      point,
      entries
    };
  }

  // 2) 普通外部 / 站内链接 <a href>（file:// 留给场景 4A）
  const anchor = target.closest<HTMLAnchorElement>('a[href]');
  if (!anchor) return null;
  const rawHref = anchor.getAttribute('href')?.trim() ?? '';
  if (!rawHref || /^file:/i.test(rawHref) || /^javascript:/i.test(rawHref) || rawHref.startsWith('#')) {
    return null;
  }

  let href = rawHref;
  try {
    href = new URL(rawHref, window.location.origin).toString();
  } catch {
    href = rawHref;
  }
  const linkText = anchor.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const hasDistinctText = Boolean(linkText && linkText !== rawHref && linkText !== href);
  const mdLink = `[${(linkText || href).replace(/[\[\]]/g, '')}](${href})`;

  const entries: ContextMenuEntry[] = [
    { kind: 'header', id: 'link-header', text: compactUrlHeader(href), mono: true },
    {
      kind: 'item',
      id: 'link-open-tab',
      testId: 'cm-link-open',
      label: bi('在新标签页打开', 'Open in New Tab', locale),
      icon: ExternalLink,
      onSelect: () => {
        window.open(href, '_blank', 'noopener,noreferrer');
      }
    },
    {
      kind: 'item',
      id: 'link-copy-url',
      testId: 'cm-link-copy-url',
      label: bi('复制链接地址', 'Copy Link Address', locale),
      icon: Link2,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(href);
        if (res.ok) {
          ctx.notify(bi('已复制链接地址', 'Copied link address', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制链接地址', 'Copy Link Address', locale), href);
      }
    }
  ];

  if (hasDistinctText) {
    entries.push({
      kind: 'item',
      id: 'link-copy-text',
      testId: 'cm-link-copy-text',
      label: bi('复制链接文字', 'Copy Link Text', locale),
      icon: Copy,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(linkText);
        if (res.ok) {
          ctx.notify(bi('已复制链接文字', 'Copied link text', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制链接文字', 'Copy Link Text', locale), linkText);
      }
    });
  }

  entries.push({
    kind: 'item',
    id: 'link-copy-md',
    testId: 'cm-link-copy-md',
    label: bi('复制为 Markdown 链接', 'Copy as Markdown Link', locale),
    icon: Code2,
    keepOpen: true,
    onSelect: async ctx => {
      const res = await copyText(mdLink);
      if (res.ok) {
        ctx.notify(bi('已复制 Markdown 链接', 'Copied Markdown link', locale), 'success');
        ctx.close();
        return;
      }
      ctx.showManualCopy(bi('复制为 Markdown 链接', 'Copy as Markdown Link', locale), mdLink);
    }
  });

  return {
    id: 'link',
    ariaLabel: bi('链接操作', 'Link Actions', locale),
    testId: 'context-menu-link',
    point,
    entries
  };
}
