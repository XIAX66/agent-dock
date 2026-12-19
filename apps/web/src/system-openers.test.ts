import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import type { SystemOpenersResponse } from '@agent-dock/agent-dock-shared';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, resetLocaleForTest } from './i18n';
import { OpenWorkspaceButton } from './OpenWorkspaceButton';
import {
  evaluateLocalOpenEligibility,
  formatOpenPathError,
  formatOpenWithAppLabel,
  formatRevealInFileManagerLabel,
  loadPreferredOpenerId,
  PREFERRED_OPENER_STORAGE_KEY,
  resolveFileManagerApp,
  resolvePreferredEditor,
  resolvePreferredOpener,
  savePreferredOpenerId
} from './system-openers';

const CJK_RE = /[\u4e00-\u9fff]/;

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

    const enHtml = renderBtn({
      cwd: '/Users/codeax/workspace/agent-dock',
      accessKind: 'master',
      openers: macOpeners,
      onError: () => undefined
    }, 'en-US');
    expect(enHtml).toContain('Open in Cursor');
    expect(CJK_RE.test(enHtml)).toBe(false);

    const winFallbackHtml = renderBtn({
      cwd: 'C:\\Users\\dev\\repo',
      accessKind: 'master',
      openers: winFallbackOpeners,
      onError: () => undefined
    }, 'zh-CN');
    expect(winFallbackHtml).toContain('用文件资源管理器打开');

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
});
