import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { I18nProvider, tWeb } from '../i18n';
import { TooltipProvider } from '../HoverTooltip';
import { MarkdownContent } from '../MarkdownContent';
import { RichTableBlock } from './RichBlocks';
import {
  computeStickyFirstColMaxWidth,
  INITIAL_TABLE_SCROLL_METRICS,
  measureTableScrollMetrics,
  resolveTablePinTooltipKey,
  resolveTableStickyState,
  sameTableScrollMetrics,
  shouldWrapStickyFirstCol,
  updateTableScrollOffsets,
  type TableScrollMetrics
} from './table-sticky';

const richDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = dirname(richDir);
const CJK_RE = /[\u4e00-\u9fff]/;

function makeMetrics(overrides: Partial<TableScrollMetrics> = {}): TableScrollMetrics {
  return { ...INITIAL_TABLE_SCROLL_METRICS, ...overrides };
}

describe('Markdown table sticky state & narrow-viewport protection (Issue #163)', () => {
  it('computes safe responsive sticky first-column max-width ceilings across desktop, split pane, and mobile viewports', () => {
    // Desktop main timeline (~740px): capped at 240px so >=67% stays scrollable
    expect(computeStickyFirstColMaxWidth(740, false)).toBe(240);
    // Desktop narrow split pane / Steward inspector (~340px): 36% ≈ 122px
    expect(computeStickyFirstColMaxWidth(340, false)).toBe(122);
    // Mobile 390px viewport (~358px content width): 42% ≈ 150px, leaving >200px for data columns
    expect(computeStickyFirstColMaxWidth(358, true)).toBe(150);
    // Mobile landscape (~780px): capped at 168px
    expect(computeStickyFirstColMaxWidth(780, true)).toBe(168);
    // Ultra-narrow container (180px): never exceeds 48% of available width
    expect(computeStickyFirstColMaxWidth(180, true)).toBeLessThanOrEqual(87);
    // Fallback before measurement
    expect(computeStickyFirstColMaxWidth(0, false)).toBe(220);
    expect(computeStickyFirstColMaxWidth(0, true)).toBe(152);
  });

  it('activates sticky column / header strictly when overflowing and respects manual unpin & staticExport', () => {
    // Ordinary small table: zero sticky, zero pin button clutter
    const small = resolveTableStickyState(
      makeMetrics({ hasOverflowX: false, hasOverflowY: false, colCount: 3, hasHeader: true }),
      true,
      false
    );
    expect(small).toEqual({
      canPin: false,
      stickyCol: false,
      stickyHead: false,
      supportsStickyCol: false,
      supportsStickyHead: false,
      showColShadow: false,
      showHeadShadow: false
    });

    // Wide short table scrolled horizontally
    const wide = resolveTableStickyState(
      makeMetrics({ hasOverflowX: true, hasOverflowY: false, scrolledX: true, colCount: 8, hasHeader: true }),
      true,
      false
    );
    expect(wide.canPin).toBe(true);
    expect(wide.stickyCol).toBe(true);
    expect(wide.stickyHead).toBe(false);
    expect(wide.showColShadow).toBe(true);
    expect(wide.showHeadShadow).toBe(false);

    // Tall narrow table scrolled vertically
    const tall = resolveTableStickyState(
      makeMetrics({ hasOverflowX: false, hasOverflowY: true, scrolledY: true, colCount: 3, hasHeader: true }),
      true,
      false
    );
    expect(tall.canPin).toBe(true);
    expect(tall.stickyCol).toBe(false);
    expect(tall.stickyHead).toBe(true);
    expect(tall.showColShadow).toBe(false);
    expect(tall.showHeadShadow).toBe(true);

    // Wide + tall table scrolled on both axes
    const both = resolveTableStickyState(
      makeMetrics({ hasOverflowX: true, hasOverflowY: true, scrolledX: true, scrolledY: true, colCount: 10, hasHeader: true }),
      true,
      false
    );
    expect(both.canPin).toBe(true);
    expect(both.stickyCol).toBe(true);
    expect(both.stickyHead).toBe(true);
    expect(both.showColShadow).toBe(true);
    expect(both.showHeadShadow).toBe(true);

    // Unpinned: disables both sticky axes & shadows while keeping canPin true so user can re-pin
    const unpinned = resolveTableStickyState(
      makeMetrics({ hasOverflowX: true, hasOverflowY: true, scrolledX: true, scrolledY: true, colCount: 10, hasHeader: true }),
      false,
      false
    );
    expect(unpinned.canPin).toBe(true);
    expect(unpinned.stickyCol).toBe(false);
    expect(unpinned.stickyHead).toBe(false);
    expect(unpinned.showColShadow).toBe(false);
    expect(unpinned.showHeadShadow).toBe(false);

    // Single-column wide table never pins its sole column; headerless tall table never pins header
    const singleColNoHead = resolveTableStickyState(
      makeMetrics({ hasOverflowX: true, hasOverflowY: true, colCount: 1, hasHeader: false }),
      true,
      false
    );
    expect(singleColNoHead.canPin).toBe(false);
    expect(singleColNoHead.stickyCol).toBe(false);
    expect(singleColNoHead.stickyHead).toBe(false);

    // Static export disables all sticky state unconditionally
    const exported = resolveTableStickyState(
      makeMetrics({ hasOverflowX: true, hasOverflowY: true, scrolledX: true, scrolledY: true, colCount: 8, hasHeader: true }),
      true,
      true
    );
    expect(exported.canPin).toBe(false);
    expect(exported.stickyCol).toBe(false);
    expect(exported.stickyHead).toBe(false);
  });

  it('latches sticky first-column wrapping cleanly without ResizeObserver oscillation and resets when widened or unpinned', () => {
    // Tick 1: wide first column on 390px phone triggers wrap protection
    const tick1 = shouldWrapStickyFirstCol({
      hasOverflowX: true,
      colCount: 2,
      firstColWidth: 280,
      maxColWidth: 150,
      prevWrappedAtWidth: null,
      containerWidth: 358,
      pinned: true,
      staticExport: false
    });
    expect(tick1).toEqual({ wrap: true, wrappedAtWidth: 358 });

    // Tick 2: after wrapping col 1 to 150px, a 2-col table now fits within 358px (hasOverflowX becomes false).
    // Staying latched at containerWidth 358 guarantees a 1-tick fixed point with zero oscillation.
    const tick2 = shouldWrapStickyFirstCol({
      hasOverflowX: false,
      colCount: 2,
      firstColWidth: 150,
      maxColWidth: 150,
      prevWrappedAtWidth: tick1.wrappedAtWidth,
      containerWidth: 358,
      pinned: true,
      staticExport: false
    });
    expect(tick2).toEqual({ wrap: true, wrappedAtWidth: 358 });

    // Tick 3: rotating phone to landscape widens container -> releases latch cleanly
    const tick3 = shouldWrapStickyFirstCol({
      hasOverflowX: false,
      colCount: 2,
      firstColWidth: 150,
      maxColWidth: 168,
      prevWrappedAtWidth: tick2.wrappedAtWidth,
      containerWidth: 780,
      pinned: true,
      staticExport: false
    });
    expect(tick3).toEqual({ wrap: false, wrappedAtWidth: null });

    // Manual unpin immediately releases wrap protection
    const unpinned = shouldWrapStickyFirstCol({
      hasOverflowX: true,
      colCount: 8,
      firstColWidth: 280,
      maxColWidth: 150,
      prevWrappedAtWidth: 358,
      containerWidth: 358,
      pinned: false,
      staticExport: false
    });
    expect(unpinned).toEqual({ wrap: false, wrappedAtWidth: null });

    // Compact first column never wraps unnecessarily
    const compactCol = shouldWrapStickyFirstCol({
      hasOverflowX: true,
      colCount: 8,
      firstColWidth: 96,
      maxColWidth: 150,
      prevWrappedAtWidth: null,
      containerWidth: 358,
      pinned: true,
      staticExport: false
    });
    expect(compactCol).toEqual({ wrap: false, wrappedAtWidth: null });
  });

  it('selects context-aware bilingual pin tooltips with zero CJK leakage in en-US', () => {
    const cases = [
      { supportsStickyCol: true, supportsStickyHead: true, pinned: true, expected: 'markdown.table.unpinBothTooltip' },
      { supportsStickyCol: true, supportsStickyHead: true, pinned: false, expected: 'markdown.table.pinBothTooltip' },
      { supportsStickyCol: true, supportsStickyHead: false, pinned: true, expected: 'markdown.table.unpinColTooltip' },
      { supportsStickyCol: true, supportsStickyHead: false, pinned: false, expected: 'markdown.table.pinColTooltip' },
      { supportsStickyCol: false, supportsStickyHead: true, pinned: true, expected: 'markdown.table.unpinHeadTooltip' },
      { supportsStickyCol: false, supportsStickyHead: true, pinned: false, expected: 'markdown.table.pinHeadTooltip' }
    ] as const;

    for (const item of cases) {
      const key = resolveTablePinTooltipKey(
        {
          canPin: true,
          stickyCol: item.pinned && item.supportsStickyCol,
          stickyHead: item.pinned && item.supportsStickyHead,
          supportsStickyCol: item.supportsStickyCol,
          supportsStickyHead: item.supportsStickyHead,
          showColShadow: false,
          showHeadShadow: false
        },
        item.pinned
      );
      expect(key).toBe(item.expected);
      const zh = tWeb(key, undefined, 'zh-CN');
      const en = tWeb(key, undefined, 'en-US');
      expect(zh.length).toBeGreaterThan(0);
      expect(en.length).toBeGreaterThan(0);
      expect(CJK_RE.test(en), `en-US key "${key}" leaked CJK: ${en}`).toBe(false);
    }
  });

  it('measures DOM metrics accurately and keeps passive scroll updates reference-stable between edge crossings', () => {
    const fakeFirstCell = {
      tagName: 'TH',
      getBoundingClientRect: () => ({ width: 164.4 })
    };
    const fakeSecondCell = {
      tagName: 'TH',
      getBoundingClientRect: () => ({ width: 140 })
    };
    const fakeTable = {
      querySelector: (selector: string) => {
        if (selector === 'tr') return { children: [fakeFirstCell, fakeSecondCell] };
        if (selector === 'thead th, thead td') return fakeFirstCell;
        return null;
      }
    } as unknown as HTMLTableElement;

    const fakeScroll = {
      clientWidth: 400,
      scrollWidth: 960,
      clientHeight: 520,
      scrollHeight: 920,
      scrollLeft: 0,
      scrollTop: 0
    } as unknown as HTMLElement;

    const initial = measureTableScrollMetrics(fakeScroll, fakeTable);
    expect(initial).toEqual({
      hasOverflowX: true,
      hasOverflowY: true,
      scrolledX: false,
      scrolledY: false,
      atScrollEndX: false,
      colCount: 2,
      hasHeader: true,
      containerWidth: 400,
      firstColWidth: 164
    });
    expect(sameTableScrollMetrics(initial, { ...initial })).toBe(true);

    // Scrolling right past 1px flips scrolledX -> returns new object
    (fakeScroll as unknown as { scrollLeft: number }).scrollLeft = 48;
    const scrolledRight = updateTableScrollOffsets(initial, fakeScroll);
    expect(scrolledRight).not.toBe(initial);
    expect(scrolledRight.scrolledX).toBe(true);
    expect(scrolledRight.atScrollEndX).toBe(false);

    // Continued mid-range scrolling returns the EXACT same reference (zero unnecessary React renders)
    (fakeScroll as unknown as { scrollLeft: number }).scrollLeft = 180;
    const midScroll = updateTableScrollOffsets(scrolledRight, fakeScroll);
    expect(midScroll).toBe(scrolledRight);

    // Scrolling down flips scrolledY; reaching right edge flips atScrollEndX
    (fakeScroll as unknown as { scrollLeft: number; scrollTop: number }).scrollLeft = 560;
    (fakeScroll as unknown as { scrollTop: number }).scrollTop = 120;
    const endAndDown = updateTableScrollOffsets(midScroll, fakeScroll);
    expect(endAndDown.scrolledY).toBe(true);
    expect(endAndDown.atScrollEndX).toBe(true);
  });
});

describe('Markdown sticky table CSS & DOM contracts', () => {
  it('enforces opaque theme backgrounds, z-index layering, border-collapse separate, dark shadow vars, and reduced motion', () => {
    const richCss = readFileSync(join(richDir, 'rich-markdown.css'), 'utf8');
    const mobileCss = readFileSync(join(webSrcDir, 'mobile', 'mobile-shell.css'), 'utf8');

    // Light & dark shadow variables
    expect(richCss).toContain('--ui-table-sticky-shadow-x:');
    expect(richCss).toContain('--ui-table-sticky-shadow-y:');
    expect(richCss).toMatch(/html\[data-theme="dark"\][\s\S]*--ui-table-sticky-shadow-x:/);

    // Opaque surface tokens across canvas, user bubbles, callouts, and hover rows (zero semi-transparent hover bleed-through)
    expect(richCss).toContain('--ui-table-bg: rgb(var(--bg))');
    expect(richCss).toContain('--ui-table-head-bg: rgb(var(--bg))');
    expect(richCss).toContain('--ui-table-row-hover-bg: rgb(var(--zinc-50))');
    expect(richCss).toContain('.ui-user-bubble .ui-rich-table-wrap');
    expect(richCss).toContain('.ui-rich-callout .ui-rich-table-wrap');
    expect(richCss).not.toMatch(/\.ui-rich-table-wrap tbody tr:hover td\s*\{[^}]*\/\s*\./);

    // Stacking context isolation + border-collapse separate when sticky
    expect(richCss).toContain('isolation: isolate;');
    expect(richCss).toContain('border-collapse: separate;');
    expect(richCss).toContain('border-spacing: 0;');

    // Exact z-index hierarchy: corner (3) > sticky header (2) > sticky first column (1)
    const stickyColRule = /\.ui-rich-table-wrap\[data-sticky-col="true"\] th:first-child,[\s\S]*?\{[^}]*\}/.exec(richCss)?.[0] ?? '';
    const stickyHeadRule = /\.ui-rich-table-wrap\[data-sticky-head="true"\] thead th\s*\{[^}]*\}/.exec(richCss)?.[0] ?? '';
    const cornerRule = /\.ui-rich-table-wrap\[data-sticky-col="true"\] thead th:first-child\s*\{[^}]*\}/.exec(richCss)?.[0] ?? '';
    expect(stickyColRule).toContain('position: sticky');
    expect(stickyColRule).toContain('left: 0');
    expect(stickyColRule).toContain('z-index: 1');
    expect(stickyColRule).toContain('background: var(--ui-table-bg)');
    expect(stickyHeadRule).toContain('position: sticky');
    expect(stickyHeadRule).toContain('top: 0');
    expect(stickyHeadRule).toContain('z-index: 2');
    expect(stickyHeadRule).toContain('background: var(--ui-table-head-bg)');
    expect(cornerRule).toContain('z-index: 3');
    expect(cornerRule).toContain('background: var(--ui-table-head-bg)');

    // Reduced motion disables shadow transitions and zero will-change
    expect(richCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*th:first-child::after/);
    expect(richCss).not.toMatch(/\bwill-change\s*:/);

    // Mobile shell no longer hardcodes unconditional sticky overrides that break manual unpin or dark canvas matching
    expect(mobileCss).not.toContain('table th:first-child');
    expect(mobileCss).toContain('data-testid="mobile-table-cover"');
  });

  it('renders sticky cap & block-quote-ignore on live tables while omitting sticky attrs in staticExport', () => {
    const md = [
      '| 服务 | 区域 | 延迟 |',
      '| --- | --- | --- |',
      '| Gateway | Singapore | 12ms |'
    ].join('\n');

    const liveHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(
          TooltipProvider,
          null,
          createElement(MarkdownContent, { sessionId: 'ses_sticky', children: md })
        )
      )
    );
    expect(liveHtml).toContain('data-sticky-cap="true"');
    expect(liveHtml).toContain('data-block-quote-ignore=""');
    expect(liveHtml).toContain('class="markdown-table-scroll"');
    // Before layout overflow is measured, small tables do not show sticky attributes or pin button clutter
    expect(liveHtml).not.toContain('data-testid="rich-table-toggle-pin"');

    const staticHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(
          TooltipProvider,
          null,
          createElement(RichTableBlock, { staticExport: true }, createElement('tbody', null, createElement('tr', null, createElement('td', null, 'Cell'))))
        )
      )
    );
    expect(staticHtml).not.toContain('data-sticky-cap');
    expect(staticHtml).not.toContain('data-sticky-col');
    expect(staticHtml).not.toContain('data-sticky-head');
  });
});
