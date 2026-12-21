import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import type { SystemOpenersResponse } from '@agent-dock/agent-dock-shared';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, resetLocaleForTest } from './i18n';
import { OpenWorkspaceButton, OpenerAppIcon } from './OpenWorkspaceButton';
import {
  evaluateLocalOpenEligibility,
  formatOpenPathError,
  formatOpenWithAppLabel,
  formatRevealInFileManagerLabel,
  loadPreferredOpenerId,
  PREFERRED_OPENER_STORAGE_KEY,
  resetPreferredOpenerForTest,
  resolveFileManagerApp,
  resolvePreferredEditor,
  resolvePreferredOpener,
  savePreferredOpenerId
} from './system-openers';

const CJK_RE = /[\u4e00-\u9fff]/;
const here = dirname(fileURLToPath(import.meta.url));

function stripButtonVisibleText(buttonInnerHtml: string): string {
  return buttonInnerHtml
    .replace(/<svg[\s\S]*?<\/svg>/g, '')
    .replace(/<[^>]+>/g, '')
    .trim();
}

function extractPrimaryButtonHtml(html: string): { openTag: string; innerHtml: string } {
  const match = html.match(/<button([^>]*data-testid="open-workspace-primary-btn"[^>]*)>([\s\S]*?)<\/button>/);
  expect(match, `Expected primary opener button in markup:\n${html}`).not.toBeNull();
  return { openTag: match![1]!, innerHtml: match![2]! };
}

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); }
  };
}

const macOpeners: SystemOpenersResponse = {
  platform: 'darwin',
  defaultAppId: 'cursor',
  apps: [
    { id: 'cursor', name: 'Cursor', kind: 'editor', available: true },
    { id: 'antigravity', name: 'Antigravity', kind: 'editor', available: true },
    { id: 'finder', name: 'Finder', kind: 'file_manager', available: true }
  ]
};

const winFallbackOpeners: SystemOpenersResponse = {
  platform: 'win32',
  defaultAppId: 'explorer',
  apps: [
    { id: 'explorer', name: 'File Explorer', kind: 'file_manager', available: true }
  ]
};

afterEach(() => {
  resetPreferredOpenerForTest();
  resetLocaleForTest('system', 'zh-CN');
});

describe('system-openers: preference memory, localization & remote node eligibility', () => {
  it('saves and loads preferred opener id and falls back gracefully when unavailable', () => {
    const storage = memoryStorage();
    expect(loadPreferredOpenerId(storage)).toBeUndefined();
    expect(resolvePreferredOpener(macOpeners, undefined)?.id).toBe('cursor');

    savePreferredOpenerId('antigravity', storage);
    expect(storage.getItem(PREFERRED_OPENER_STORAGE_KEY)).toBe('antigravity');
    expect(loadPreferredOpenerId(storage)).toBe('antigravity');
    expect(resolvePreferredOpener(macOpeners, loadPreferredOpenerId(storage))?.id).toBe('antigravity');
    expect(resolvePreferredEditor(macOpeners, loadPreferredOpenerId(storage))?.id).toBe('antigravity');

    // Selecting Finder as workspace default keeps Cursor as preferred editor for editor-specific actions
    savePreferredOpenerId('finder', storage);
    expect(resolvePreferredOpener(macOpeners, loadPreferredOpenerId(storage))?.id).toBe('finder');
    expect(resolvePreferredEditor(macOpeners, loadPreferredOpenerId(storage))?.id).toBe('cursor');
    expect(resolveFileManagerApp(macOpeners)?.id).toBe('finder');

    // Uninstalled stored preference falls back to defaultAppId
    savePreferredOpenerId('zed', storage);
    expect(resolvePreferredOpener(macOpeners, loadPreferredOpenerId(storage))?.id).toBe('cursor');
    expect(resolvePreferredEditor(winFallbackOpeners, 'zed')).toBeUndefined();
    expect(resolvePreferredOpener(winFallbackOpeners, 'zed')?.id).toBe('explorer');
  });

  it('formats zh-CN and en-US opener labels cleanly across macOS, Windows, and Linux with zero CJK leaks in en-US', () => {
    expect(formatOpenWithAppLabel({ name: 'Cursor', kind: 'editor' }, 'darwin', 'zh-CN')).toBe('用 Cursor 打开');
    expect(formatOpenWithAppLabel({ name: 'Cursor', kind: 'editor' }, 'darwin', 'en-US')).toBe('Open in Cursor');
    expect(formatOpenWithAppLabel({ name: 'Finder', kind: 'file_manager' }, 'darwin', 'zh-CN')).toBe('用 Finder 打开');
    expect(formatOpenWithAppLabel({ name: 'File Explorer', kind: 'file_manager' }, 'win32', 'zh-CN')).toBe('用文件资源管理器打开');
    expect(formatOpenWithAppLabel({ name: 'File Explorer', kind: 'file_manager' }, 'win32', 'en-US')).toBe('Open in File Explorer');
    expect(formatOpenWithAppLabel({ name: 'File Manager', kind: 'file_manager' }, 'linux', 'zh-CN')).toBe('用文件管理器打开');
    expect(formatOpenWithAppLabel({ name: 'File Manager', kind: 'file_manager' }, 'linux', 'en-US')).toBe('Open in File Manager');

    expect(formatRevealInFileManagerLabel('darwin', false, 'zh-CN')).toBe('在 Finder 中显示');
    expect(formatRevealInFileManagerLabel('darwin', true, 'zh-CN')).toBe('在 Finder 中打开');
    expect(formatRevealInFileManagerLabel('darwin', false, 'en-US')).toBe('Reveal in Finder');
    expect(formatRevealInFileManagerLabel('darwin', true, 'en-US')).toBe('Open in Finder');
    expect(formatRevealInFileManagerLabel('win32', false, 'zh-CN')).toBe('在文件资源管理器中显示');
    expect(formatRevealInFileManagerLabel('win32', true, 'zh-CN')).toBe('在文件资源管理器中打开');
    expect(formatRevealInFileManagerLabel('win32', false, 'en-US')).toBe('Show in File Explorer');
    expect(formatRevealInFileManagerLabel('win32', true, 'en-US')).toBe('Open in File Explorer');
    expect(formatRevealInFileManagerLabel('linux', false, 'zh-CN')).toBe('在文件管理器中打开');
    expect(formatRevealInFileManagerLabel('linux', false, 'en-US')).toBe('Open in File Manager');

    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      expect(CJK_RE.test(formatRevealInFileManagerLabel(platform, false, 'en-US'))).toBe(false);
      expect(CJK_RE.test(formatRevealInFileManagerLabel(platform, true, 'en-US'))).toBe(false);
    }
    expect(CJK_RE.test(formatOpenPathError({ code: 'PATH_NOT_FOUND', status: 404 }, 'en-US'))).toBe(false);
    expect(CJK_RE.test(formatOpenPathError({ code: 'FORBIDDEN', status: 403 }, 'en-US'))).toBe(false);
  });

  it('hides local open button on remote nodes, SSH sessions, and restricted share tokens', () => {
    expect(evaluateLocalOpenEligibility({ cwd: '/Users/codeax/repo', accessKind: 'master' })).toEqual({ allowed: true });
    expect(evaluateLocalOpenEligibility({ cwd: '/Users/codeax/repo', nodeId: 'local', accessKind: 'master' })).toEqual({ allowed: true });
    expect(evaluateLocalOpenEligibility({ cwd: '/Users/codeax/repo', nodeId: 'node_tokyo_1', accessKind: 'master' })).toEqual({
      allowed: false,
      reason: 'remote_node'
    });
    expect(evaluateLocalOpenEligibility({ cwd: '/srv/app', sshHost: 'prod-box', accessKind: 'master' })).toEqual({
      allowed: false,
      reason: 'ssh'
    });
    expect(evaluateLocalOpenEligibility({ cwd: '/Users/codeax/repo', accessKind: 'session' })).toEqual({
      allowed: false,
      reason: 'restricted'
    });
    expect(evaluateLocalOpenEligibility({ cwd: '   ', accessKind: 'master' })).toEqual({
      allowed: false,
      reason: 'missing_cwd'
    });
  });

  it('renders OpenWorkspaceButton in zh-CN & en-US for local sessions and hides it on remote/SSH/share sessions', () => {
    const renderBtn = (props: Parameters<typeof OpenWorkspaceButton>[0], locale: 'zh-CN' | 'en-US' = 'zh-CN') => {
      const qc = new QueryClient();
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            I18nProvider,
            { locale },
            createElement(TooltipProvider, null, createElement(OpenWorkspaceButton, props))
          )
        )
      );
    };

    const zhHtml = renderBtn({
      cwd: '/Users/codeax/workspace/agent-dock',
      accessKind: 'master',
      openers: macOpeners,
      onError: () => undefined
    }, 'zh-CN');
    expect(zhHtml).toContain('data-testid="open-workspace-split"');
    expect(zhHtml).toContain('用 Cursor 打开');
    expect(zhHtml).toContain('切换打开方式');
    expect(zhHtml).not.toContain('border-zinc-200 bg-white');
    expect(zhHtml).not.toMatch(/\btitle="/);
    const zhPrimary = extractPrimaryButtonHtml(zhHtml);
    expect(zhPrimary.openTag).toContain('data-opener-id="cursor"');
    expect(zhPrimary.innerHtml).toContain('data-opener-icon="cursor"');
    // 纯图标按钮内无常驻文字占用空间，完整文案仅由 hover tooltip 与 aria-label 承载
    expect(stripButtonVisibleText(zhPrimary.innerHtml)).toBe('');

    const enHtml = renderBtn({
      cwd: '/Users/codeax/workspace/agent-dock',
      accessKind: 'master',
      openers: macOpeners,
      onError: () => undefined
    }, 'en-US');
    expect(enHtml).toContain('Open in Cursor');
    expect(enHtml).toContain('Switch opener app');
    expect(CJK_RE.test(enHtml)).toBe(false);
    expect(stripButtonVisibleText(extractPrimaryButtonHtml(enHtml).innerHtml)).toBe('');

    const winFallbackHtml = renderBtn({
      cwd: 'C:\\Users\\dev\\repo',
      accessKind: 'master',
      openers: winFallbackOpeners,
      onError: () => undefined
    }, 'zh-CN');
    expect(winFallbackHtml).toContain('用文件资源管理器打开');
    expect(extractPrimaryButtonHtml(winFallbackHtml).innerHtml).toContain('data-opener-icon="explorer"');
    expect(stripButtonVisibleText(extractPrimaryButtonHtml(winFallbackHtml).innerHtml)).toBe('');

    // Remote node, SSH, and session share link all render nothing
    expect(renderBtn({
      cwd: '/srv/remote/repo',
      nodeId: 'node_remote_1',
      accessKind: 'master',
      openers: macOpeners,
      onError: () => undefined
    })).toBe('');
    expect(renderBtn({
      cwd: '/srv/ssh/repo',
      sshHost: 'gpu-host',
      accessKind: 'master',
      openers: macOpeners,
      onError: () => undefined
    })).toBe('');
    expect(renderBtn({
      cwd: '/Users/codeax/workspace/agent-dock',
      accessKind: 'session',
      openers: macOpeners,
      onError: () => undefined
    })).toBe('');
  });

  it('updates OpenWorkspaceButton default icon & hover aria-label after switching preferred app and falls back when unavailable', () => {
    const renderBtn = (openers: SystemOpenersResponse, locale: 'zh-CN' | 'en-US' = 'zh-CN') => {
      const qc = new QueryClient();
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            I18nProvider,
            { locale },
            createElement(
              TooltipProvider,
              null,
              createElement(OpenWorkspaceButton, {
                cwd: '/Users/codeax/workspace/agent-dock',
                accessKind: 'master',
                openers,
                onError: () => undefined
              })
            )
          )
        )
      );
    };

    // 切换为 Antigravity 后，默认图标与文案即刻同步
    savePreferredOpenerId('antigravity');
    const agyHtml = renderBtn(macOpeners, 'zh-CN');
    const agyPrimary = extractPrimaryButtonHtml(agyHtml);
    expect(agyPrimary.openTag).toContain('data-opener-id="antigravity"');
    expect(agyPrimary.openTag).toContain('aria-label="用 Antigravity 打开 · agent-dock"');
    expect(agyPrimary.innerHtml).toContain('data-opener-icon="antigravity"');
    expect(stripButtonVisibleText(agyPrimary.innerHtml)).toBe('');

    // 切换为 Finder 后，图标与英文文案同样同步
    savePreferredOpenerId('finder');
    const finderEnHtml = renderBtn(macOpeners, 'en-US');
    const finderPrimary = extractPrimaryButtonHtml(finderEnHtml);
    expect(finderPrimary.openTag).toContain('data-opener-id="finder"');
    expect(finderPrimary.openTag).toContain('aria-label="Open in Finder · agent-dock"');
    expect(finderPrimary.innerHtml).toContain('data-opener-icon="finder"');
    expect(CJK_RE.test(finderEnHtml)).toBe(false);

    // 记住的应用在当前环境不可用时优雅回落到 defaultAppId（cursor）
    savePreferredOpenerId('zed');
    const fallbackHtml = renderBtn(macOpeners, 'zh-CN');
    const fallbackPrimary = extractPrimaryButtonHtml(fallbackHtml);
    expect(fallbackPrimary.openTag).toContain('data-opener-id="cursor"');
    expect(fallbackPrimary.openTag).toContain('aria-label="用 Cursor 打开 · agent-dock"');
    expect(fallbackPrimary.innerHtml).toContain('data-opener-icon="cursor"');
  });

  it('renders recognizable icons for major editors/file managers and persists preference across header & timeline context menu', () => {
    for (const app of [
      { id: 'cursor', kind: 'editor' as const },
      { id: 'antigravity', kind: 'editor' as const },
      { id: 'trae', kind: 'editor' as const },
      { id: 'vscode', kind: 'editor' as const },
      { id: 'vscode-insiders', kind: 'editor' as const },
      { id: 'windsurf', kind: 'editor' as const },
      { id: 'zed', kind: 'editor' as const },
      { id: 'webstorm', kind: 'editor' as const },
      { id: 'idea', kind: 'editor' as const },
      { id: 'finder', kind: 'file_manager' as const },
      { id: 'explorer', kind: 'file_manager' as const }
    ]) {
      const iconHtml = renderToStaticMarkup(createElement(OpenerAppIcon, { app }));
      expect(iconHtml).toContain(`data-opener-icon="${app.id}"`);
    }

    // 源码守卫：时间线右键菜单打开客户端时也持久化偏好，移动端更多菜单同步使用 OpenerAppIcon
    const contextMenuSrc = readFileSync(join(here, 'context-menu/resolvers/file-and-code.ts'), 'utf8');
    expect(contextMenuSrc).toContain("rememberPreference && app && app.kind === 'editor'");
    expect(contextMenuSrc).toContain('savePreferredOpenerId(app.id)');
    expect(contextMenuSrc).toContain('createElement(OpenerAppIcon');

    const sessionPaneSrc = readFileSync(join(here, 'SessionPane.tsx'), 'utf8');
    expect(sessionPaneSrc).toContain('<OpenerAppIcon app={activeLocalOpener}');
  });
});
