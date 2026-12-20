import {
  AppWindow,
  BookOpen,
  Code2,
  Copy,
  CornerDownRight,
  Download,
  Eye,
  RefreshCw,
  TextSelect
} from 'lucide-react';
import { createElement } from 'react';
import type { Locale, SystemOpenerApp, SystemOpenersResponse } from '@agent-dock/agent-dock-shared';
import { OpenerAppIcon } from '../../OpenWorkspaceButton';
import { api } from '../../api';
import { bi, tWeb } from '../../i18n';
import { isPdfFilePath } from '../../paper-reading/paper-utils';
import { extractCodeTextFromNode } from '../../selection-image-export';
import { copyText } from '../../session-context-menu';
import {
  formatOpenPathError,
  formatOpenWithAppLabel,
  formatRevealInFileManagerLabel,
  loadPreferredOpenerId,
  localizeOpenerName,
  resolveFileManagerApp,
  resolvePreferredEditor,
  savePreferredOpenerId
} from '../../system-openers';
import {
  resolvePathForCopy,
  resolveTimelineContextMenuTarget,
  type TimelinePathTarget
} from '../../timeline-path-context';
import { shortcutLabel } from '../../useShortcuts';
import type { ContextMenuEntry, ContextMenuEnvironment, ContextMenuIcon, ContextMenuPoint, ContextMenuSpec } from '../types';

export function compactPathHeader(target: Pick<TimelinePathTarget, 'path' | 'line'>): string {
  const raw = target.path.replace(/[\\/]+$/, '') || target.path;
  const parts = raw.split(/[\\/]/).filter(Boolean);
  const label = parts.length <= 2 ? raw : `…/${parts.slice(-2).join('/')}`;
  return target.line !== undefined ? `${label}:${target.line}` : label;
}

export interface BuildFilePathEntriesOptions {
  target: TimelinePathTarget;
  cwd?: string;
  locale: Locale;
  canOpenLocally: boolean;
  remoteOnlyReason?: 'remote_node' | 'ssh';
  openers?: SystemOpenersResponse;
  preferredOpenerId?: string;
  onRefreshOpeners?(): void;
  onPreviewInPanel?(): void;
  onOpenPaperReader?(): void;
  downloadUrl?: string;
  downloadFilename?: string;
  includeHeader?: boolean;
  openWithSectionOnly?: boolean;
}

/**
 * 构建统一的文件 / 目录路径菜单项（复用于对话流路径、文件树节点、项目分组与 TimelinePathContextMenu）：
 * - 默认编辑器直达（带行号角标）+ 2 级悬浮「用其他应用打开 ▸」（含底部重新检测本机应用）
 * - 在 Finder / 资源管理器中显示
 * - 在右侧面板预览 / 在阅读模式打开（PDF）
 * - 复制完整路径 +（相对路径与完整路径不同时）复制相对路径
 */
const openerIconCache = new Map<string, ContextMenuIcon>();
/** 菜单里的「用 XX 打开」沿用顶栏同款可识别应用图标（Cursor / VS Code / Finder…），与打开工作区按钮保持一致。 */
function openerIcon(app: Pick<SystemOpenerApp, 'id' | 'kind'>): ContextMenuIcon {
  const key = `${app.kind}:${app.id}`;
  const cached = openerIconCache.get(key);
  if (cached) return cached;
  const Icon: ContextMenuIcon = ({ size, className }) => createElement(OpenerAppIcon, { app, size, className });
  Icon.displayName = `OpenerIcon(${app.id})`;
  openerIconCache.set(key, Icon);
  return Icon;
}

export function buildFilePathMenuEntries(options: BuildFilePathEntriesOptions): ContextMenuEntry[] {
  const {
    target,
    cwd,
    locale,
    canOpenLocally,
    remoteOnlyReason,
    openers,
    onRefreshOpeners,
    onPreviewInPanel,
    onOpenPaperReader,
    downloadUrl,
    downloadFilename,
    includeHeader = true,
    openWithSectionOnly = false
  } = options;

  const preferredId = options.preferredOpenerId ?? loadPreferredOpenerId();
  const entries: ContextMenuEntry[] = [];

  if (includeHeader) {
    entries.push({
      kind: 'header',
      id: 'path-header',
      text: compactPathHeader(target),
      mono: true
    });
  }

  const runOpen = async (
    mode: 'reveal' | 'open',
    app: SystemOpenerApp | undefined,
    rememberPreference: boolean,
    notify: (text: string, tone?: 'info' | 'success' | 'error') => void
  ) => {
    if (rememberPreference && app && app.kind === 'editor') {
      savePreferredOpenerId(app.id);
    }
    try {
      await api.openPath({
        path: target.path,
        ...(cwd ? { cwd } : {}),
        ...(app ? { appId: app.id } : {}),
        mode,
        ...(mode === 'open' && target.line !== undefined ? { line: target.line } : {}),
        ...(mode === 'open' && target.column !== undefined ? { column: target.column } : {})
      });
    } catch (error) {
      notify(formatOpenPathError(error, locale), 'error');
    }
  };

  if (canOpenLocally && openers) {
    const availableEditors = openers.apps.filter(app => app.available && app.kind === 'editor');
    const preferredEditor = resolvePreferredEditor(openers, preferredId);
    const otherEditors = preferredEditor
      ? availableEditors.filter(app => app.id !== preferredEditor.id)
      : availableEditors;
    const fileManager = resolveFileManagerApp(openers);

    if (preferredEditor) {
      entries.push({
        kind: 'item',
        id: 'path-open-preferred',
        testId: 'timeline-path-menu-open-editor',
        label: formatOpenWithAppLabel(preferredEditor, openers.platform, locale),
        icon: openerIcon(preferredEditor),
        hint: target.line !== undefined ? `:${target.line}` : undefined,
        onSelect: ctx => runOpen('open', preferredEditor, false, ctx.notify)
      });
    }

    const otherAppsEntries: ContextMenuEntry[] = [
      ...otherEditors.map(editor => ({
        kind: 'item' as const,
        id: `path-open-${editor.id}`,
        testId: `timeline-path-menu-open-${editor.id}`,
        label: localizeOpenerName(editor, openers.platform, locale),
        icon: openerIcon(editor),
        onSelect: (ctx: { notify(text: string, tone?: 'info' | 'success' | 'error'): void }) =>
          runOpen('open', editor, true, ctx.notify)
      })),
      ...(fileManager
        ? [{
            kind: 'item' as const,
            id: `path-open-${fileManager.id}`,
            label: localizeOpenerName(fileManager, openers.platform, locale),
            icon: openerIcon(fileManager),
            onSelect: (ctx: { notify(text: string, tone?: 'info' | 'success' | 'error'): void }) =>
              runOpen('reveal', fileManager, false, ctx.notify)
          }]
        : [])
    ];

    if (onRefreshOpeners) {
      if (otherAppsEntries.length > 0) otherAppsEntries.push({ kind: 'separator' });
      otherAppsEntries.push({
        kind: 'item',
        id: 'path-refresh-openers',
        label: tWeb('opener.refreshApps', undefined, locale),
        icon: RefreshCw,
        onSelect: ctx => {
          onRefreshOpeners();
          ctx.notify(bi('正在重新检测本机应用…', 'Re-detecting installed apps…', locale), 'info');
        }
      });
    }

    if (otherAppsEntries.length > 0) {
      entries.push({
        kind: 'submenu',
        id: 'path-other-apps',
        testId: 'timeline-path-menu-other-apps',
        label: bi('用其他应用打开', 'Open with Other App', locale),
        icon: AppWindow,
        entries: otherAppsEntries
      });
    }

    entries.push({
      kind: 'item',
      id: 'path-reveal',
      testId: 'timeline-path-menu-reveal',
      label: formatRevealInFileManagerLabel(openers.platform, target.isDirectory, locale),
      icon: openerIcon(fileManager ?? { id: 'file_manager', kind: 'file_manager' }),
      onSelect: ctx => runOpen('reveal', fileManager, false, ctx.notify)
    });
  } else if (!canOpenLocally && remoteOnlyReason && !openWithSectionOnly) {
    entries.push({
      kind: 'header',
      id: 'path-remote-hint',
      text: tWeb('opener.remoteOnlyHint', undefined, locale)
    });
  }

  if (openWithSectionOnly) {
    return entries;
  }

  if (onOpenPaperReader) {
    entries.push({
      kind: 'item',
      id: 'path-paper-reader',
      testId: 'cm-path-paper-reader',
      label: bi('在阅读模式打开', 'Open in Reading Mode', locale),
      icon: BookOpen,
      onSelect: () => onOpenPaperReader()
    });
  } else if (onPreviewInPanel) {
    entries.push({
      kind: 'item',
      id: 'path-preview-panel',
      testId: 'cm-path-preview',
      label: bi('在右侧面板预览', 'Preview in Side Panel', locale),
      icon: Eye,
      onSelect: () => onPreviewInPanel()
    });
  }

  if (downloadUrl && !target.isDirectory) {
    entries.push({
      kind: 'item',
      id: 'path-download',
      testId: 'cm-path-download',
      label: bi('下载文件', 'Download File', locale),
      icon: Download,
      onSelect: () => {
        const link = document.createElement('a');
        link.href = downloadUrl;
        if (downloadFilename) link.download = downloadFilename;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
      }
    });
  }

  const fullPath = resolvePathForCopy(target.path, cwd);
  const rawTrimmed = target.path.trim();
  const hasDistinctRelative = Boolean(rawTrimmed && fullPath && rawTrimmed !== fullPath);

  entries.push(
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'path-copy-full',
      testId: 'timeline-path-menu-copy',
      label: hasDistinctRelative
        ? bi('复制完整路径', 'Copy Full Path', locale)
        : tWeb('opener.copyPath', undefined, locale),
      icon: Copy,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(fullPath);
        if (res.ok) {
          ctx.notify(tWeb('opener.copiedPath', undefined, locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制路径', 'Copy Path', locale), fullPath);
      }
    }
  );

  if (hasDistinctRelative) {
    entries.push({
      kind: 'item',
      id: 'path-copy-relative',
      testId: 'cm-path-copy-relative',
      label: bi('复制相对路径', 'Copy Relative Path', locale),
      icon: Copy,
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(rawTrimmed);
        if (res.ok) {
          ctx.notify(bi('已复制相对路径', 'Copied relative path', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制相对路径', 'Copy Relative Path', locale), rawTrimmed);
      }
    });
  }

  return entries;
}

function detectCodeBlockMeta(renderer: HTMLElement): { lang: string; code: string; lineCount: number } {
  const headerSpan = renderer.querySelector<HTMLElement>(':scope > div span');
  const rawLang = headerSpan?.textContent?.trim() || 'text';
  const code = extractCodeTextFromNode(renderer);
  const lineCount = code ? code.split('\n').length : 0;
  return { lang: rawLang, code, lineCount };
}

function wrapMarkdownCodeBlock(code: string, lang: string): string {
  const maxTicks = Math.max(0, ...Array.from(code.matchAll(/`+/g), m => m[0].length));
  const fence = '`'.repeat(Math.max(3, maxTicks + 1));
  const cleanLang = lang === 'text' ? '' : lang.replace(/[^a-z0-9#+-]/gi, '').toLowerCase();
  return `${fence}${cleanLang}\n${code}\n${fence}`;
}

export function resolveFileAndCodeContextMenu(params: {
  target: Element;
  point: ContextMenuPoint;
  env: ContextMenuEnvironment;
  selection: Selection | null;
}): ContextMenuSpec | null {
  const { target, point, env, selection } = params;
  const { locale } = env;
  const selectionText = selection && !selection.isCollapsed ? selection.toString() : undefined;
  const scope = env.findSessionScope(target);

  // 4A. 文件 / 目录路径 & PDF 附件（优先于代码块，若点击的本身是显式路径/行内路径）
  const pathTarget = resolveTimelineContextMenuTarget({
    target,
    clientX: point.x,
    clientY: point.y,
    selectionText
  });

  if (pathTarget) {
    const isPdf = !pathTarget.isDirectory && isPdfFilePath(pathTarget.path);
    const entries = buildFilePathMenuEntries({
      target: pathTarget,
      cwd: scope?.cwd,
      locale,
      canOpenLocally: Boolean(scope ? scope.canOpenLocally : !env.isRestricted),
      remoteOnlyReason: scope?.remoteOnlyReason,
      openers: scope?.openers ?? env.openers,
      onRefreshOpeners: scope?.onRefreshOpeners ?? env.onRefreshOpeners,
      onOpenPaperReader:
        isPdf && scope?.paperReadingAllowed && scope.onOpenPaperReader
          ? () => scope.onOpenPaperReader?.({ filePath: pathTarget.path })
          : undefined,
      onPreviewInPanel:
        !isPdf && scope
          ? () =>
              scope.onOpenFilePreview({
                filePath: pathTarget.path,
                ...(pathTarget.line !== undefined ? { startLine: pathTarget.line } : {}),
                ...(pathTarget.endLine !== undefined ? { endLine: pathTarget.endLine } : {})
              })
          : undefined
    });

    return {
      id: 'file-path',
      ariaLabel: tWeb('opener.contextMenuAria', undefined, locale),
      testId: 'timeline-path-context-menu',
      point,
      entries
    };
  }

  // 4B. 代码块（.code-renderer）— 若用户已拖选局部代码文本，交给场景 1（选中文字）
  if (selectionText?.trim()) return null;

  const codeRenderer = target.closest<HTMLElement>('.code-renderer');
  if (!codeRenderer) return null;

  const { lang, code, lineCount } = detectCodeBlockMeta(codeRenderer);
  if (!code) return null;

  const entries: ContextMenuEntry[] = [
    {
      kind: 'header',
      id: 'code-header',
      text: bi(`${lang} · ${lineCount} 行`, `${lang} · ${lineCount} lines`, locale),
      mono: true
    },
    {
      kind: 'item',
      id: 'code-copy',
      testId: 'cm-code-copy',
      label: bi('复制代码', 'Copy Code', locale),
      icon: Copy,
      shortcut: shortcutLabel('c'),
      keepOpen: true,
      onSelect: async ctx => {
        const res = await copyText(code);
        if (res.ok) {
          ctx.notify(bi('已复制代码', 'Copied code', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制代码', 'Copy Code', locale), code);
      }
    },
    {
      kind: 'item',
      id: 'code-copy-markdown',
      testId: 'cm-code-copy-md',
      label: bi('复制为 Markdown 代码块', 'Copy as Markdown Block', locale),
      icon: Code2,
      keepOpen: true,
      onSelect: async ctx => {
        const md = wrapMarkdownCodeBlock(code, lang);
        const res = await copyText(md);
        if (res.ok) {
          ctx.notify(bi('已复制 Markdown 代码块', 'Copied Markdown code block', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制 Markdown 代码块', 'Copy Markdown Code Block', locale), md);
      }
    },
    {
      kind: 'item',
      id: 'code-select-all',
      testId: 'cm-code-select-all',
      label: bi('选中全部代码', 'Select All Code', locale),
      icon: TextSelect,
      onSelect: () => {
        const pre = codeRenderer.querySelector('pre code') ?? codeRenderer.querySelector('pre');
        const sel = window.getSelection();
        if (!pre || !sel) return;
        const range = document.createRange();
        range.selectNodeContents(pre);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  ];

  if (scope && scope.canQuote && !scope.isArchived) {
    entries.push(
      { kind: 'separator' },
      {
        kind: 'item',
        id: 'code-quote',
        testId: 'cm-code-quote',
        label: bi('引用代码块到输入框', 'Quote Code to Input', locale),
        icon: CornerDownRight,
        onSelect: () => scope.onQuoteReply(wrapMarkdownCodeBlock(code, lang))
      }
    );
  }

  return {
    id: 'code-block',
    ariaLabel: bi('代码块操作', 'Code Block Actions', locale),
    testId: 'context-menu-code-block',
    point,
    entries
  };
}
