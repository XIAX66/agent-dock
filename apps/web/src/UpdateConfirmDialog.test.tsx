import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SelfUpdateStatus } from './api';
import type { DesktopUpdateState } from './desktop-update';

vi.mock('react-dom', async importOriginal => ({
  ...(await importOriginal<typeof import('react-dom')>()),
  createPortal: (node: unknown) => node
}));

vi.mock('./useModalFocusTrap', () => ({
  useModalFocusTrap: () => undefined
}));

import { I18nProvider, resetLocaleForTest } from './i18n';
import { resetSelfUpdateClientState, setSelfUpdateWatch } from './self-update-progress';
import { buildManualUpdateCommand, QuickUpdateConfirmDialog } from './UpdateConfirmDialog';

const CJK_RE = /[\u4e00-\u9fff]/;

function renderModal(
  props: Parameters<typeof QuickUpdateConfirmDialog>[0],
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
) {
  vi.stubGlobal('document', { body: {}, documentElement: { lang: locale } });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(QuickUpdateConfirmDialog, props)
      )
    )
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetSelfUpdateClientState();
  resetLocaleForTest('system', 'zh-CN');
});

const serverAvailable: SelfUpdateStatus = {
  currentVersion: '0.4.47',
  distTag: 'latest',
  latestVersion: '0.4.48',
  updateAvailable: true,
  canUpdate: true,
  updating: false,
  runtime: 'daemon'
};

describe('QuickUpdateConfirmDialog', () => {
  it('renders current -> target versions and update confirmation actions in zh-CN and CJK-free en-US', () => {
    const zhHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: serverAvailable
    }, 'zh-CN');

    expect(zhHtml).toContain('data-testid="quick-update-confirm-dialog"');
    expect(zhHtml).toContain('role="alertdialog"');
    expect(zhHtml).toContain('更新到 v0.4.48？');
    expect(zhHtml).toContain('data-testid="quick-update-from-version"');
    expect(zhHtml).toContain('v0.4.47');
    expect(zhHtml).toContain('data-testid="quick-update-to-version"');
    expect(zhHtml).toContain('v0.4.48');
    expect(zhHtml).toContain('data-testid="quick-update-confirm-btn"');
    expect(zhHtml).toContain('确认更新');
    expect(zhHtml).toContain('暂不更新');

    const enHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: serverAvailable
    }, 'en-US');

    expect(enHtml).toContain('Update to v0.4.48?');
    expect(enHtml).toContain('v0.4.47');
    expect(enHtml).toContain('v0.4.48');
    expect(enHtml).toContain('Update Now');
    expect(enHtml).toContain('Later');
    expect(CJK_RE.test(enHtml), `en-US modal leaked CJK: ${enHtml}`).toBe(false);
  });

  it('shows copyable terminal command when canUpdate=false (foreground or unmanaged runtime)', () => {
    const foreground: SelfUpdateStatus = {
      ...serverAvailable,
      canUpdate: false,
      runtime: 'foreground',
      distTag: 'beta'
    };
    expect(buildManualUpdateCommand(foreground)).toBe('npm install -g @agent-dock/cli@beta');
    expect(buildManualUpdateCommand({ ...foreground, runtime: 'daemon' })).toBe(
      'npm install -g @agent-dock/cli@beta && agent-dock restart'
    );

    const zhHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: foreground
    }, 'zh-CN');
    expect(zhHtml).toContain('需要手动更新');
    expect(zhHtml).toContain('data-testid="quick-update-manual-command"');
    expect(zhHtml).toContain('npm install -g @agent-dock/cli@beta');
    expect(zhHtml).toContain('data-testid="quick-update-copy-manual"');
    expect(zhHtml).not.toContain('data-testid="quick-update-confirm-btn"');

    const enHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: foreground
    }, 'en-US');
    expect(enHtml).toContain('Manual Update Required');
    expect(CJK_RE.test(enHtml)).toBe(false);
  });

  it('shows updating progress status card without duplicate confirm button while updating', () => {
    setSelfUpdateWatch({ fromVersion: '0.4.47', targetVersion: '0.4.48', startedAt: Date.now() });
    const zhHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: { ...serverAvailable, updating: true }
    }, 'zh-CN');

    expect(zhHtml).toContain('正在更新 AgentDock');
    expect(zhHtml).toContain('data-testid="quick-update-close-btn"');
    expect(zhHtml).not.toContain('data-testid="quick-update-confirm-btn"');

    const enHtml = renderModal({
      open: true,
      onClose: () => undefined,
      serverStatus: { ...serverAvailable, updating: true }
    }, 'en-US');
    expect(enHtml).toContain('Updating AgentDock');
    expect(CJK_RE.test(enHtml)).toBe(false);
  });

  it('supports Electron desktop available and downloaded update states with zero CJK in en-US', () => {
    const desktopAvailable: DesktopUpdateState = {
      phase: 'available',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48'
    };
    const zhAvail = renderModal({
      open: true,
      onClose: () => undefined,
      desktop: {
        state: desktopAvailable,
        installing: false,
        download: vi.fn(async () => desktopAvailable),
        install: vi.fn(async () => desktopAvailable)
      }
    }, 'zh-CN');
    expect(zhAvail).toContain('下载更新');
    expect(zhAvail).toContain('v0.4.48');

    const desktopDownloaded: DesktopUpdateState = {
      phase: 'downloaded',
      currentVersion: '0.4.47',
      latestVersion: '0.4.48'
    };
    const enDownloaded = renderModal({
      open: true,
      onClose: () => undefined,
      desktop: {
        state: desktopDownloaded,
        installing: false,
        download: vi.fn(async () => desktopDownloaded),
        install: vi.fn(async () => desktopDownloaded)
      }
    }, 'en-US');
    expect(enDownloaded).toContain('Restart &amp; Install');
    expect(CJK_RE.test(enDownloaded)).toBe(false);
  });

  it('renders nothing when closed', () => {
    const html = renderModal({
      open: false,
      onClose: () => undefined,
      serverStatus: serverAvailable
    });
    expect(html).toBe('');
  });
});
