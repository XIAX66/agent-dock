import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider, resetLocaleForTest } from './i18n';
import {
  paneAlreadyOpenFeedback,
  paneOptionStatusMeta,
  PaneTypeMenu,
  paneTypeOptions,
  resolvePaneOptionAvailability,
  resolveSingletonPaneTabId
} from './PaneTypeMenu';
import type { PaneTab } from './store';
import type { Shortcut } from './useShortcuts';

const CJK_RE = /[\u4e00-\u9fff]/;

const sampleShortcuts: Shortcut[] = [
  { key: 't', label: '⌘T', description: 'Terminal', desktopOnly: true, run: () => {} },
  { key: 's', shift: true, label: '⇧⌘S', description: 'Side Chat', run: () => {} },
  { key: 'r', shift: true, label: '⇧⌘R', description: 'Reading Mode', run: () => {} },
  { key: 'p', label: '⌘P', description: 'Files', run: () => {} }
];

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
});

describe('PaneTypeMenu singleton status & Web shortcut visibility (#157)', () => {
  it('resolves singleton availability accurately for terminal, files, raw, and multi-instance kinds', () => {
    const termTab: PaneTab = { id: 'terminal:s1', kind: 'terminal', ownerSessionId: 's1', anchorSessionId: 's1', title: '终端' };
    const filesTab: PaneTab = { id: 'files:s1', kind: 'files', ownerSessionId: 's1', anchorSessionId: 's1', title: '文件' };
    const sideTab: PaneTab = { id: 'side-chat:child1', kind: 'side-chat', ownerSessionId: 's1', sessionId: 'child1', title: '侧边聊天' };
    const childRawTab: PaneTab = { id: 'raw:child1', kind: 'raw', ownerSessionId: 's1', anchorSessionId: 'child1', title: '侧边日志' };

    // 1. Terminal open & active
    const termActiveCtx = { tabs: [termTab], activeTabId: termTab.id, paneOpen: true, primarySessionId: 's1' };
    expect(resolvePaneOptionAvailability('terminal', termActiveCtx)).toEqual({
      singleton: true,
      status: 'active',
      tabId: 'terminal:s1'
    });
    expect(resolvePaneOptionAvailability('files', termActiveCtx)).toEqual({ singleton: true, status: 'closed' });
    expect(resolvePaneOptionAvailability('raw', termActiveCtx)).toEqual({ singleton: true, status: 'closed' });
    expect(resolvePaneOptionAvailability('side-chat', termActiveCtx)).toEqual({ singleton: false, status: 'new' });
    expect(resolvePaneOptionAvailability('paper', termActiveCtx)).toEqual({ singleton: false, status: 'new' });

    // 2. Terminal open in background while files is active
    const filesActiveCtx = { tabs: [termTab, filesTab], activeTabId: filesTab.id, paneOpen: true, primarySessionId: 's1' };
    expect(resolvePaneOptionAvailability('terminal', filesActiveCtx)).toEqual({
      singleton: true,
      status: 'open',
      tabId: 'terminal:s1'
    });
    expect(resolvePaneOptionAvailability('files', filesActiveCtx)).toEqual({
      singleton: true,
      status: 'active',
      tabId: 'files:s1'
    });

    // 3. Pane hidden: existing tab is "open" rather than "active"
    const hiddenCtx = { tabs: [termTab], activeTabId: termTab.id, paneOpen: false, primarySessionId: 's1' };
    expect(resolvePaneOptionAvailability('terminal', hiddenCtx)).toEqual({
      singleton: true,
      status: 'open',
      tabId: 'terminal:s1'
    });

    // 4. Raw logs tracks active side-chat session id (matches openPaneKind('raw'))
    const sideChatActiveCtx = { tabs: [sideTab, childRawTab], activeTabId: sideTab.id, paneOpen: true, primarySessionId: 's1' };
    expect(resolveSingletonPaneTabId('raw', sideChatActiveCtx)).toBe('raw:child1');
    expect(resolvePaneOptionAvailability('raw', sideChatActiveCtx)).toEqual({
      singleton: true,
      status: 'open',
      tabId: 'raw:child1'
    });
    expect(resolvePaneOptionAvailability('raw', { ...sideChatActiveCtx, activeTabId: childRawTab.id })).toEqual({
      singleton: true,
      status: 'active',
      tabId: 'raw:child1'
    });
  });

  it('hides browser-reserved desktopOnly shortcuts (⌘T) in Web while showing them in Electron desktop', () => {
    const webOptions = paneTypeOptions(sampleShortcuts, { locale: 'zh-CN', isDesktopClient: false });
    expect(webOptions.find(opt => opt.kind === 'terminal')?.shortcut).toBeUndefined();
    expect(webOptions.find(opt => opt.kind === 'side-chat')?.shortcut?.label).toBe('⇧⌘S');
    expect(webOptions.find(opt => opt.kind === 'paper')?.shortcut?.label).toBe('⇧⌘R');
    expect(webOptions.find(opt => opt.kind === 'files')?.shortcut?.label).toBe('⌘P');

    const desktopOptions = paneTypeOptions(sampleShortcuts, { locale: 'zh-CN', isDesktopClient: true });
    expect(desktopOptions.find(opt => opt.kind === 'terminal')?.shortcut?.label).toBe('⌘T');
  });

  it('renders clear open/focus state badges in zh-CN for active and background singleton tabs', () => {
    const termTab: PaneTab = { id: 'terminal:s1', kind: 'terminal', ownerSessionId: 's1', anchorSessionId: 's1', title: '终端' };
    const filesTab: PaneTab = { id: 'files:s1', kind: 'files', ownerSessionId: 's1', anchorSessionId: 's1', title: '文件' };

    const closedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(PaneTypeMenu, {
          shortcuts: sampleShortcuts,
          tabs: [],
          paneOpen: true,
          primarySessionId: 's1',
          isDesktopClient: false,
          onPick: () => {},
          onClose: () => {}
        })
      )
    );
    expect(closedHtml).toContain('data-testid="pane-type-option-terminal"');
    expect(closedHtml).toContain('data-pane-option-status="closed"');
    expect(closedHtml).not.toContain('data-testid="pane-option-badge-terminal"');
    expect(closedHtml).not.toContain('⌘T');
    expect(closedHtml).toContain('⌘P');

    const activeHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(PaneTypeMenu, {
          shortcuts: sampleShortcuts,
          tabs: [termTab, filesTab],
          activeTabId: termTab.id,
          paneOpen: true,
          primarySessionId: 's1',
          isDesktopClient: false,
          onPick: () => {},
          onClose: () => {}
        })
      )
    );
    expect(activeHtml).toContain('data-testid="pane-option-badge-terminal"');
    expect(activeHtml).toContain('data-testid="pane-option-badge-files"');
    expect(activeHtml).toContain('data-testid="pane-option-shortcut-files"');
    expect(activeHtml).toContain('justify-between gap-3');
    expect(activeHtml).not.toContain('data-testid="pane-option-badge-side-chat"');
    expect(activeHtml).toContain('已打开');
    expect(activeHtml).toContain('点击聚焦已有终端');
    expect(activeHtml).toContain('点击切回已有标签');
  });

  it('renders en-US menu labels, badges, hints, and toast feedback with zero CJK leakage', () => {
    const termTab: PaneTab = { id: 'terminal:s1', kind: 'terminal', ownerSessionId: 's1', anchorSessionId: 's1', title: 'Terminal' };
    const filesTab: PaneTab = { id: 'files:s1', kind: 'files', ownerSessionId: 's1', anchorSessionId: 's1', title: 'Files' };

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(PaneTypeMenu, {
          shortcuts: sampleShortcuts,
          tabs: [termTab, filesTab],
          activeTabId: termTab.id,
          paneOpen: true,
          primarySessionId: 's1',
          isDesktopClient: true,
          onPick: () => {},
          onClose: () => {}
        })
      )
    );
    expect(enHtml).toContain('Terminal');
    expect(enHtml).toContain('Open');
    expect(enHtml).toContain('Click to focus open terminal');
    expect(enHtml).toContain('Switch to open tab');
    expect(enHtml).toContain('⌘T');
    expect(CJK_RE.test(enHtml)).toBe(false);

    for (const kind of ['terminal', 'files', 'raw'] as const) {
      const enFeedback = paneAlreadyOpenFeedback(kind, 'en-US');
      const zhFeedback = paneAlreadyOpenFeedback(kind, 'zh-CN');
      expect(enFeedback && enFeedback.length > 0).toBe(true);
      expect(zhFeedback && zhFeedback.length > 0).toBe(true);
      expect(CJK_RE.test(enFeedback ?? '')).toBe(false);

      for (const status of ['active', 'open'] as const) {
        const meta = paneOptionStatusMeta(kind, status, 'en-US');
        expect(CJK_RE.test(meta.badge ?? '')).toBe(false);
        expect(CJK_RE.test(meta.hint ?? '')).toBe(false);
      }
    }
    expect(paneAlreadyOpenFeedback('side-chat', 'en-US')).toBeUndefined();
    expect(paneAlreadyOpenFeedback('paper', 'en-US')).toBeUndefined();
  });
});
