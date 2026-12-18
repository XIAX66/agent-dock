import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTO_UPDATE_POLICY } from '@agent-dock/agent-dock-shared';
import type { SelfUpdateStatus } from './api';
import { I18nProvider, resetLocaleForTest } from './i18n';
import { searchSettingsItems } from './settings/settings-registry';

const CJK_RE = /[\u4e00-\u9fff]/;

let mockedStatus: SelfUpdateStatus = {
  currentVersion: '0.4.31',
  distTag: 'latest',
  latestVersion: '0.4.32',
  updateAvailable: true,
  canUpdate: true,
  updating: false,
  runtime: 'daemon',
  checkedAt: Date.parse('2026-12-18T09:00:00Z'),
  policy: { ...DEFAULT_AUTO_UPDATE_POLICY, window: { ...DEFAULT_AUTO_UPDATE_POLICY.window } },
  autoUpdate: {
    schedulerActive: false,
    effectiveDistTag: 'latest',
    effectiveTimezone: 'Asia/Singapore',
    inWindow: true,
    lastAction: 'idle',
    deferTimedOut: false,
    consecutiveFailures: 0
  }
};

vi.mock('./api', () => ({
  api: {
    selfUpdateStatus: vi.fn(async () => mockedStatus),
    saveAutoUpdatePolicy: vi.fn(async () => mockedStatus)
  }
}));

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: () => ({ data: mockedStatus, refetch: vi.fn(), isPending: false })
}));

vi.mock('react-dom', async importOriginal => ({
  ...(await importOriginal<typeof import('react-dom')>()),
  createPortal: (node: unknown) => node
}));

vi.mock('./Toast', () => ({
  useToast: () => ({ toast: null, show: () => undefined })
}));

vi.mock('./desktop-update', async importOriginal => ({
  ...(await importOriginal<typeof import('./desktop-update')>()),
  desktopUpdateApi: () => undefined
}));

import {
  AutoUpdateSettingsPanel,
  summarizeAutoUpdateBadge,
  summarizeAutoUpdateResult
} from './AutoUpdateSettingsPanel';

function renderPanel(locale: 'zh-CN' | 'en-US') {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(AutoUpdateSettingsPanel, { enabled: true })
      )
    )
  );
}

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
  mockedStatus = {
    currentVersion: '0.4.31',
    distTag: 'latest',
    latestVersion: '0.4.32',
    updateAvailable: true,
    canUpdate: true,
    updating: false,
    runtime: 'daemon',
    checkedAt: Date.parse('2026-12-18T09:00:00Z'),
    policy: { ...DEFAULT_AUTO_UPDATE_POLICY, window: { ...DEFAULT_AUTO_UPDATE_POLICY.window } },
    autoUpdate: {
      schedulerActive: false,
      effectiveDistTag: 'latest',
      effectiveTimezone: 'Asia/Singapore',
      inWindow: true,
      lastAction: 'idle',
      deferTimedOut: false,
      consecutiveFailures: 0
    }
  };
});

describe('AutoUpdateSettingsPanel UI & bilingual i18n', () => {
  it('renders default opt-in state cleanly in zh-CN and en-US with zero CJK leaks in en-US', () => {
    const zhHtml = renderPanel('zh-CN');
    expect(zhHtml).toContain('自动更新策略');
    expect(zhHtml).toContain('仅手动');
    expect(zhHtml).toContain('后台定时检查新版本');
    expect(zhHtml).toContain('空闲时自动安装并重启');

    const enHtml = renderPanel('en-US');
    expect(enHtml).toContain('Auto-Update Policy');
    expect(enHtml).toContain('Manual only');
    expect(enHtml).toContain('Background Update Checks');
    expect(enHtml).toContain('Auto-Install &amp; Safe Restart');
    expect(CJK_RE.test(enHtml), `en-US HTML leaked CJK: ${enHtml}`).toBe(false);
  });

  it('renders auto-install controls, overnight window pill, busy defer reason, and backoff reset in both locales', () => {
    mockedStatus = {
      ...mockedStatus,
      lastError: 'npm error E404',
      policy: {
        autoCheck: true,
        checkIntervalMinutes: 60,
        notifyOnAvailable: true,
        autoInstall: true,
        onlyWhenIdle: true,
        idleMinutes: 10,
        maxDeferMinutes: 120,
        window: { enabled: true, start: '23:00', end: '05:00', timezone: 'Asia/Singapore' },
        registry: 'https://bnpm.internal.example.com'
      },
      autoUpdate: {
        schedulerActive: true,
        effectiveDistTag: 'latest',
        effectiveRegistry: 'https://bnpm.internal.example.com',
        effectiveTimezone: 'Asia/Singapore',
        nextCheckAt: Date.parse('2026-12-18T10:00:00Z'),
        nextAttemptAt: Date.parse('2026-12-18T15:00:00Z'),
        inWindow: false,
        lastAction: 'deferred',
        lastSkipReason: 'version_blocked',
        deferTimedOut: true,
        consecutiveFailures: 3,
        blockedVersion: '0.4.32',
        workload: { activeTurns: 1, activeTasks: 1, queuedTasks: 0, activeProcesses: 0, pendingPermissions: 0, activeLarkTurns: 0 }
      }
    };

    const zhHtml = renderPanel('zh-CN');
    expect(zhHtml).toContain('自动安装已开启');
    expect(zhHtml).toContain('跨午夜');
    expect(zhHtml).toContain('当前在窗口外');
    expect(zhHtml).toContain('bnpm.internal.example.com');
    expect(zhHtml).toContain('清除退避并重试');

    const enHtml = renderPanel('en-US');
    expect(enHtml).toContain('Auto-install on');
    expect(enHtml).toContain('Overnight');
    expect(enHtml).toContain('Outside window');
    expect(enHtml).toContain('Clear Backoff &amp; Retry');
    expect(CJK_RE.test(enHtml), `en-US auto-install HTML leaked CJK: ${enHtml}`).toBe(false);
  });

  it('shows foreground warning & disables auto-install in foreground mode, and hides npm controls in desktop mode', () => {
    mockedStatus = {
      ...mockedStatus,
      canUpdate: false,
      runtime: 'foreground',
      autoUpdate: {
        ...mockedStatus.autoUpdate!,
        lastSkipReason: 'requires_daemon'
      }
    };
    const fgEn = renderPanel('en-US');
    expect(fgEn).toContain('data-testid="auto-update-foreground-warning"');
    expect(fgEn).toContain('agent-dock start');
    expect(CJK_RE.test(fgEn)).toBe(false);

    mockedStatus = {
      ...mockedStatus,
      canUpdate: false,
      runtime: 'desktop',
      autoUpdate: {
        ...mockedStatus.autoUpdate!,
        lastSkipReason: 'desktop_managed'
      }
    };
    const desktopEn = renderPanel('en-US');
    expect(desktopEn).toContain('Desktop managed');
    expect(desktopEn).not.toContain('data-testid="auto-update-install-switch"');
    expect(CJK_RE.test(desktopEn)).toBe(false);
  });

  it('localizes every skip reason & badge cleanly without CJK leakage in en-US', () => {
    const reasons = [
      'busy',
      'idle_cooldown',
      'outside_window',
      'backoff',
      'version_blocked',
      'requires_daemon',
      'update_in_progress',
      'check_failed',
      'up_to_date',
      'auto_install_disabled'
    ] as const;
    for (const reason of reasons) {
      const sample: SelfUpdateStatus = {
        ...mockedStatus,
        autoUpdate: {
          ...mockedStatus.autoUpdate!,
          lastSkipReason: reason,
          consecutiveFailures: 2,
          blockedVersion: '0.4.32',
          workload: { activeTurns: 2, activeTasks: 1, queuedTasks: 0, activeProcesses: 0, pendingPermissions: 0, activeLarkTurns: 1 }
        }
      };
      const enText = summarizeAutoUpdateResult(sample, 'en-US');
      expect(enText.length).toBeGreaterThan(0);
      expect(CJK_RE.test(enText), `Skip reason "${reason}" leaked CJK in en-US: ${enText}`).toBe(false);
      const badge = summarizeAutoUpdateBadge(sample, 'en-US');
      expect(CJK_RE.test(badge.label)).toBe(false);
    }

    // Enabled autoCheck before first tick shows pending-schedule label instead of "scheduled checks off"
    const pendingFirstTick: SelfUpdateStatus = {
      ...mockedStatus,
      policy: { ...DEFAULT_AUTO_UPDATE_POLICY, autoCheck: true, window: { ...DEFAULT_AUTO_UPDATE_POLICY.window } },
      autoUpdate: { ...mockedStatus.autoUpdate!, lastAction: 'idle', lastSkipReason: undefined }
    };
    expect(summarizeAutoUpdateResult(pendingFirstTick, 'zh-CN')).toBe('等待首次定时检查');
    expect(summarizeAutoUpdateResult(pendingFirstTick, 'en-US')).toBe('Scheduled check pending');
  });

  it('indexes auto-update in bilingual Settings Center search', () => {
    expect(searchSettingsItems('自动更新', { locale: 'zh-CN' }).some(item => item.id === 'auto-update')).toBe(true);
    expect(searchSettingsItems('zdgx', { locale: 'zh-CN' }).some(item => item.id === 'auto-update')).toBe(true);
    const enHits = searchSettingsItems('auto update', { locale: 'en-US' });
    expect(enHits.some(item => item.id === 'auto-update')).toBe(true);
    expect(CJK_RE.test(enHits.find(item => item.id === 'auto-update')!.title)).toBe(false);
  });
});
