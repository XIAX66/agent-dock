import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import {
  bindPaneResizeListeners,
  clampPaneWidth,
  clampSidebarWidthForViewport,
  MIN_MAIN_WIDTH_FOR_SPLIT,
  PaneHost,
  PRIMARY_MIN_SPLIT_WIDTH,
  resolvePaneLayout
} from './PaneHost';
import type { PaneTab, PaneTabAttention } from './store';

class FakeEventTarget {
  private listeners = new Map<string, Set<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: any = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

function renderPaneHost(
  tabs: PaneTab[] = [],
  activeTabId?: string,
  containerWidth?: number,
  options?: { visible?: boolean; attentionTab?: PaneTabAttention; locale?: 'zh-CN' | 'en-US' }
) {
  const pane = createElement(PaneHost, {
    tabs,
    mountedTabs: tabs,
    activeTabId,
    attentionTab: options?.attentionTab,
    visible: options?.visible ?? true,
    containerWidth,
    shortcuts: [],
    onDropSession: () => {},
    onActivate: () => {},
    onClose: () => {},
    onAdd: () => {},
    onPick: () => {},
    onHide: () => {},
    children: Object.fromEntries(tabs.map(tab => [tab.id, createElement('div', null, tab.title)]))
  });
  const content = createElement(TooltipProvider, null, pane);
  return renderToStaticMarkup(
    options?.locale ? createElement(I18nProvider, { locale: options.locale }, content) : content
  );
}

describe('PaneHost desktop resize handle and positioning context (#39)', () => {
  it('establishes an explicit desktop positioning context (lg:relative lg:inset-auto) instead of lg:static', () => {
    const emptyHtml = renderPaneHost();
    expect(emptyHtml).toContain('data-pane-host=""');
    expect(emptyHtml).toContain('lg:relative lg:inset-auto');
    expect(emptyHtml).not.toContain('lg:static');
    expect(emptyHtml).toContain('data-pane-resize-handle=""');
    expect(emptyHtml).toContain('role="separator"');
    expect(emptyHtml).toContain('aria-orientation="vertical"');
    expect(emptyHtml).toContain('absolute inset-y-0 left-0 z-20');
    expect(emptyHtml).toContain('cursor-col-resize');

    const tab: PaneTab = { id: 'tab-files', kind: 'files', title: '文件', ownerSessionId: 'ses-1', anchorSessionId: 'ses-1' };
    const withTabHtml = renderPaneHost([tab], tab.id);
    expect(withTabHtml).toContain('lg:relative lg:inset-auto');
    expect(withTabHtml).toContain('data-pane-resize-handle=""');
    expect(withTabHtml).toContain('absolute inset-y-0 left-0 z-20');
  });

  it('clamps pane widths within [320, 900] with 480 fallback', () => {
    expect(clampPaneWidth(undefined)).toBe(480);
    expect(clampPaneWidth(Number.NaN)).toBe(480);
    expect(clampPaneWidth(120)).toBe(320);
    expect(clampPaneWidth(620)).toBe(620);
    expect(clampPaneWidth(1600)).toBe(900);
  });

  it('resizes leftward/rightward on pointermove and cleans up on pointerup', () => {
    const doc = new FakeEventTarget();
    const win = new FakeEventTarget();
    const bodyStyle = { userSelect: 'auto', cursor: 'default' };
    const widths: number[] = [];
    const onEnd = vi.fn();

    const cleanup = bindPaneResizeListeners({
      doc,
      win,
      startX: 900,
      startWidth: 480,
      onResize: next => widths.push(next),
      onEnd,
      bodyStyle
    });

    expect(bodyStyle).toEqual({ userSelect: 'none', cursor: 'col-resize' });
    doc.dispatch('pointermove', { clientX: 780 }); // moved 120px left -> 600px
    doc.dispatch('pointermove', { clientX: 200 }); // clamped to 900px
    doc.dispatch('pointermove', { clientX: 1200 }); // clamped to 320px
    expect(widths).toEqual([600, 900, 320]);

    doc.dispatch('pointerup');
    expect(onEnd).toHaveBeenCalledTimes(1);
    // Subsequent moves after end are ignored even before React runs cleanup
    doc.dispatch('pointermove', { clientX: 700 });
    expect(widths).toEqual([600, 900, 320]);

    cleanup();
    expect(bodyStyle).toEqual({ userSelect: 'auto', cursor: 'default' });
    expect(doc.listenerCount('pointermove')).toBe(0);
    expect(doc.listenerCount('pointerup')).toBe(0);
    expect(doc.listenerCount('pointercancel')).toBe(0);
    expect(win.listenerCount('blur')).toBe(0);
  });

  it('terminates drag and restores state on pointercancel and window blur', () => {
    for (const signal of ['pointercancel', 'blur'] as const) {
      const doc = new FakeEventTarget();
      const win = new FakeEventTarget();
      const bodyStyle = { userSelect: '', cursor: '' };
      const onResize = vi.fn();
      const onEnd = vi.fn();

      const cleanup = bindPaneResizeListeners({
        doc,
        win,
        startX: 800,
        startWidth: 500,
        onResize,
        onEnd,
        bodyStyle
      });

      if (signal === 'pointercancel') doc.dispatch('pointercancel');
      else win.dispatch('blur');

      expect(onEnd).toHaveBeenCalledTimes(1);
      doc.dispatch('pointermove', { clientX: 600 });
      expect(onResize).not.toHaveBeenCalled();

      cleanup();
      expect(bodyStyle).toEqual({ userSelect: '', cursor: '' });
      expect(doc.listenerCount('pointercancel')).toBe(0);
      expect(win.listenerCount('blur')).toBe(0);
    }
  });

  it('switches to overlay drawer on portrait/narrow displays and clamps wide saved pane width so hide button never overflows off-screen', () => {
    // 390px 手机端：全宽叠加抽屉
    expect(resolvePaneLayout(900, 390)).toEqual({ mode: 'overlay', width: 'full', maxWidth: 390 });

    // 768×1024 立屏（268px 侧栏后主区 500px）：主区内全宽叠加，不覆盖左栏
    expect(resolvePaneLayout(900, 500)).toEqual({ mode: 'overlay', width: 'full', maxWidth: 500 });

    // 900×1440 立屏（268px 侧栏后主区 632px）：右侧叠加抽屉并保留 48px 左侧遮罩缝隙
    expect(resolvePaneLayout(480, 632)).toEqual({ mode: 'overlay', width: 480, maxWidth: 584 });
    expect(resolvePaneLayout(900, 632)).toEqual({ mode: 'overlay', width: 584, maxWidth: 584 });

    // 1080×1920 竖屏显示器（268px 侧栏后主区 812px < 860px）：自动叠加不挤碎主会话，900px 记忆宽度封顶至 764px
    expect(resolvePaneLayout(480, 812)).toEqual({ mode: 'overlay', width: 480, maxWidth: 764 });
    expect(resolvePaneLayout(900, 812)).toEqual({ mode: 'overlay', width: 764, maxWidth: 764 });

    // 1080×1920 收起左栏到 44px 后（主区 1036px >= 860px）：恢复并排分栏并为主会话留足 PRIMARY_MIN_SPLIT_WIDTH
    const portraitCollapsed = resolvePaneLayout(900, 1036);
    expect(portraitCollapsed).toEqual({
      mode: 'docked',
      width: 1036 - PRIMARY_MIN_SPLIT_WIDTH,
      maxWidth: 1036 - PRIMARY_MIN_SPLIT_WIDTH
    });
    expect(1036 - (portraitCollapsed.width as number)).toBeGreaterThanOrEqual(PRIMARY_MIN_SPLIT_WIDTH);

    // 1280px 笔记本（主区 1012px）：并排且把大屏记忆的 900px 封顶到 532px（保主会话 >= 480px）
    expect(resolvePaneLayout(900, 1012)).toEqual({ mode: 'docked', width: 532, maxWidth: 532 });
    expect(resolvePaneLayout(480, MIN_MAIN_WIDTH_FOR_SPLIT)).toEqual({
      mode: 'docked',
      width: 380,
      maxWidth: 380
    });

    // 1920px 桌面大屏（主区 1652px）：允许拉满 900px
    expect(resolvePaneLayout(900, 1652)).toEqual({ mode: 'docked', width: 900, maxWidth: 900 });
  });

  it('renders overlay backdrop, always-accessible hide button, and respects dynamic maxWidth during drag resize', () => {
    // 1080px 立屏主区 812px：渲染叠加态 + 可点遮罩 + 关闭按钮
    const overlayHtml = renderPaneHost([], undefined, 812);
    expect(overlayHtml).toContain('data-pane-mode="overlay"');
    expect(overlayHtml).toContain('data-testid="pane-host-backdrop"');
    expect(overlayHtml).toContain('data-testid="pane-host-hide-btn"');
    expect(overlayHtml).toContain('overflow-hidden');
    expect(overlayHtml).toContain('max-w-full');

    // 1280px 宽屏主区 1012px：停靠态不渲染遮罩
    const dockedHtml = renderPaneHost([], undefined, 1012);
    expect(dockedHtml).toContain('data-pane-mode="docked"');
    expect(dockedHtml).not.toContain('data-testid="pane-host-backdrop"');
    expect(dockedHtml).toContain('data-testid="pane-host-hide-btn"');

    // 动态 maxWidth 约束拖拽上限
    const doc = new FakeEventTarget();
    const win = new FakeEventTarget();
    const widths: number[] = [];
    const cleanup = bindPaneResizeListeners({
      doc,
      win,
      startX: 900,
      startWidth: 480,
      maxWidth: 572,
      onResize: next => widths.push(next),
      onEnd: () => {}
    });
    doc.dispatch('pointermove', { clientX: 200 });
    expect(widths).toEqual([572]);
    cleanup();
  });

  it('caps wide remembered left sidebar width proportionally on narrow portrait viewports', () => {
    expect(clampSidebarWidthForViewport(480, 768)).toBe(276);
    expect(clampSidebarWidthForViewport(480, 900)).toBe(324);
    expect(clampSidebarWidthForViewport(480, 1080)).toBe(388);
    expect(clampSidebarWidthForViewport(480, 1440)).toBe(480);
    expect(clampSidebarWidthForViewport(268, 768)).toBe(268);
    expect(clampSidebarWidthForViewport(undefined, 1080)).toBe(268);
  });

  it('renders tab & panel attention rings only for the active matching tab when visible (#157)', () => {
    const termTab: PaneTab = { id: 'terminal:ses-1', kind: 'terminal', title: '终端', ownerSessionId: 'ses-1', anchorSessionId: 'ses-1' };
    const filesTab: PaneTab = { id: 'files:ses-1', kind: 'files', title: '文件', ownerSessionId: 'ses-1', anchorSessionId: 'ses-1' };

    const plainHtml = renderPaneHost([termTab, filesTab], termTab.id, 1012);
    expect(plainHtml).toContain('data-testid="pane-host-add-btn"');
    expect(plainHtml).not.toContain('data-testid="pane-tab-attention-ring"');
    expect(plainHtml).not.toContain('data-testid="pane-body-attention-ring"');

    const attentionHtml = renderPaneHost([termTab, filesTab], termTab.id, 1012, {
      attentionTab: { tabId: termTab.id, nonce: 1 }
    });
    expect(attentionHtml).toContain('data-pane-tab-attention="true"');
    expect(attentionHtml).toContain('data-testid="pane-tab-attention-ring"');
    expect(attentionHtml).toContain('ui-pane-tab-attention');
    expect(attentionHtml).toContain('data-testid="pane-body-attention-ring"');
    expect(attentionHtml).toContain('ui-pane-body-attention');

    // Hidden pane suppresses attention rings
    const hiddenHtml = renderPaneHost([termTab], termTab.id, 1012, {
      visible: false,
      attentionTab: { tabId: termTab.id, nonce: 1 }
    });
    expect(hiddenHtml).not.toContain('data-testid="pane-tab-attention-ring"');
    expect(hiddenHtml).not.toContain('data-testid="pane-body-attention-ring"');

    // English empty-state picker has zero CJK leakage
    const enEmptyHtml = renderPaneHost([], undefined, 1012, { locale: 'en-US' });
    expect(enEmptyHtml).toContain('Keep tools side by side');
    expect(enEmptyHtml).toContain('Terminal');
    expect(/[\u4e00-\u9fff]/.test(enEmptyHtml)).toBe(false);
  });
});
