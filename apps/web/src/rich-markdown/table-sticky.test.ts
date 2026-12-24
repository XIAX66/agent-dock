import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider, tWeb } from '../i18n';
import { TooltipProvider } from '../HoverTooltip';
import { MarkdownContent } from '../MarkdownContent';
import { ShellModeContext, type MobileTableCoverPayload } from '../mobile/shell-mode';
import { hasRenderableMarkdownTable, normalizeExtractedTableMarkdown } from './remark-plugins';
import { RichTableBlock } from './RichBlocks';
import { TableFullscreenModal } from './TableFullscreenModal';
import {
  computeInlineTableMaxHeightPx,
  computeStickyFirstColMaxWidth,
  INITIAL_TABLE_SCROLL_METRICS,
  measureTableScrollMetrics,
  readPersistedTableStickyPrefs,
  resolveTablePinColTooltipKey,
  resolveTablePinHeadTooltipKey,
  resolveTablePinTooltipKey,
  resolveTableStickyState,
  sameTableScrollMetrics,
  shouldWrapStickyFirstCol,
  TABLE_STICKY_PREFS_STORAGE_KEY,
  updateTableScrollOffsets,
  useTableStickyPrefsStore,
  writePersistedTableStickyPrefs,
  type TableScrollMetrics
} from './table-sticky';

const richDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = dirname(richDir);
const CJK_RE = /[\u4e00-\u9fff]/;

function makeMetrics(overrides: Partial<TableScrollMetrics> = {}): TableScrollMetrics {
  return { ...INITIAL_TABLE_SCROLL_METRICS, ...overrides };
}

afterEach(() => {
  useTableStickyPrefsStore.getState().reset();
});

describe('Markdown table sticky state, persistent prefs & narrow-viewport protection (Issues #163 / #179)', () => {
  it('computes safe responsive sticky first-column max-width ceilings across inline, viewer, and mobile viewports', () => {
    // Desktop main timeline (~740px): capped at 240px so >=67% stays scrollable
    expect(computeStickyFirstColMaxWidth(740, false)).toBe(240);
    // Desktop narrow split pane / Steward inspector (~340px): 36% ≈ 122px
    expect(computeStickyFirstColMaxWidth(340, false)).toBe(122);
    // Desktop fullscreen wide viewer (~1200px): allows up to 280px
    expect(computeStickyFirstColMaxWidth(1200, false, true)).toBe(280);
    // Mobile 390px viewport (~358px content width): 42% ≈ 150px, leaving >200px for data columns
    expect(computeStickyFirstColMaxWidth(358, true)).toBe(150);
    // Mobile landscape (~780px): capped at 168px
    expect(computeStickyFirstColMaxWidth(780, true)).toBe(168);
    // Ultra-narrow container (180px): never exceeds 48% of available width
    expect(computeStickyFirstColMaxWidth(180, true)).toBeLessThanOrEqual(87);
    // Fallback before measurement
    expect(computeStickyFirstColMaxWidth(0, false)).toBe(220);
    expect(computeStickyFirstColMaxWidth(0, false, true)).toBe(260);
    expect(computeStickyFirstColMaxWidth(0, true)).toBe(152);

    // Inline vertical height cap matches CSS min(68vh, 520px) / min(56dvh, 420px)
    expect(computeInlineTableMaxHeightPx(800, false)).toBe(520);
    expect(computeInlineTableMaxHeightPx(600, false)).toBe(408);
    expect(computeInlineTableMaxHeightPx(844, true)).toBe(420);
    expect(computeInlineTableMaxHeightPx(600, true)).toBe(336);
  });

  it('activates sticky column / header independently, preserves header toggle when inline cap is released, and respects staticExport', () => {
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

    // Independent control: pin first column ONLY while releasing header cap (no nested scroll)
    const colOnly = resolveTableStickyState(
      makeMetrics({
        hasOverflowX: true,
        hasOverflowY: false,
        exceedsInlineHeightCap: true,
        scrolledX: true,
        scrolledY: false,
        colCount: 10,
        hasHeader: true
      }),
      { pinCol: true, pinHead: false },
      false
    );
    expect(colOnly.canPin).toBe(true);
    expect(colOnly.supportsStickyCol).toBe(true);
    expect(colOnly.supportsStickyHead).toBe(true);
    expect(colOnly.stickyCol).toBe(true);
    expect(colOnly.stickyHead).toBe(false);
    expect(colOnly.showColShadow).toBe(true);
    expect(colOnly.showHeadShadow).toBe(false);

    // Independent control: pin header ONLY while letting first column scroll freely
    const headOnly = resolveTableStickyState(
      makeMetrics({
        hasOverflowX: true,
        hasOverflowY: true,
        scrolledX: true,
        scrolledY: true,
        colCount: 10,
        hasHeader: true
      }),
      { pinCol: false, pinHead: true },
      false
    );
    expect(headOnly.stickyCol).toBe(false);
    expect(headOnly.stickyHead).toBe(true);
    expect(headOnly.showColShadow).toBe(false);
    expect(headOnly.showHeadShadow).toBe(true);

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

  it('persists independent sticky first-column and header preferences safely to storage', () => {
    const storeMap = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => storeMap.get(key) ?? null,
      setItem: (key: string, value: string) => { storeMap.set(key, value); }
    };

    expect(readPersistedTableStickyPrefs(fakeStorage)).toEqual({ pinCol: true, pinHead: true });
    writePersistedTableStickyPrefs({ pinCol: true, pinHead: false }, fakeStorage);
    expect(storeMap.has(TABLE_STICKY_PREFS_STORAGE_KEY)).toBe(true);
    expect(readPersistedTableStickyPrefs(fakeStorage)).toEqual({ pinCol: true, pinHead: false });

    // Corrupted JSON falls back cleanly to defaults
    storeMap.set(TABLE_STICKY_PREFS_STORAGE_KEY, '{bad-json');
    expect(readPersistedTableStickyPrefs(fakeStorage)).toEqual({ pinCol: true, pinHead: true });

    // Zustand store toggles independently and resets cleanly
    expect(useTableStickyPrefsStore.getState().pinCol).toBe(true);
    expect(useTableStickyPrefsStore.getState().pinHead).toBe(true);
    useTableStickyPrefsStore.getState().togglePinHead();
    expect(useTableStickyPrefsStore.getState().pinHead).toBe(false);
    expect(useTableStickyPrefsStore.getState().pinCol).toBe(true);
    useTableStickyPrefsStore.getState().togglePinCol();
    expect(useTableStickyPrefsStore.getState().pinCol).toBe(false);
    useTableStickyPrefsStore.getState().reset();
    expect(useTableStickyPrefsStore.getState().pinCol).toBe(true);
    expect(useTableStickyPrefsStore.getState().pinHead).toBe(true);
  });

  it('latches sticky first-column wrapping cleanly without ResizeObserver oscillation and resets when widened or unpinned', () => {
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

  it('selects context-aware bilingual pin & viewer tooltips with zero CJK leakage in en-US', () => {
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
    }

    const extraKeys = [
      resolveTablePinColTooltipKey(true),
      resolveTablePinColTooltipKey(false),
      resolveTablePinHeadTooltipKey(true, true),
      resolveTablePinHeadTooltipKey(false, true),
      resolveTablePinHeadTooltipKey(true, false),
      resolveTablePinHeadTooltipKey(false, false),
      'markdown.table.fullscreen',
      'markdown.table.fullscreenShort',
      'markdown.table.fullscreenTooltip',
      'markdown.table.viewerTitle',
      'markdown.table.viewerAriaLabel',
      'markdown.table.viewerClose',
      'markdown.table.viewerCloseEsc',
      'markdown.table.viewerWrap',
      'markdown.table.viewerWrapTooltip',
      'markdown.table.viewerNoWrapTooltip',
      'markdown.table.viewerCopyRich',
      'markdown.table.viewerCopyRichTooltip',
      'markdown.table.viewerCopyMd',
      'markdown.table.viewerCopyMdTooltip',
      'markdown.table.viewerExportCsv',
      'markdown.table.viewerExportXlsx',
      'markdown.table.viewerExportPng',
      'markdown.table.viewerDesktopHint',
      'markdown.table.viewerMobileHint'
    ] as const;

    for (const key of extraKeys) {
      const zh = tWeb(key, undefined, 'zh-CN');
      const en = tWeb(key, undefined, 'en-US');
      expect(zh.length).toBeGreaterThan(0);
      expect(en.length).toBeGreaterThan(0);
      expect(CJK_RE.test(en), `en-US key "${key}" leaked CJK: ${en}`).toBe(false);
    }
  });

  it('measures DOM metrics accurately including rowCount, atScrollEndY, and exceedsInlineHeightCap while staying reference-stable mid-scroll', () => {
    const fakeFirstCell = {
      tagName: 'TH',
      getBoundingClientRect: () => ({ width: 164.4 })
    };
    const fakeSecondCell = {
      tagName: 'TH',
      getBoundingClientRect: () => ({ width: 140 })
    };
    const fakeTable = {
      getBoundingClientRect: () => ({ height: 920 }),
      querySelector: (selector: string) => {
        if (selector === 'tr') return { children: [fakeFirstCell, fakeSecondCell] };
        if (selector === 'thead th, thead td') return fakeFirstCell;
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector === 'tbody tr') return [{}, {}, {}, {}];
        if (selector === 'tr') return [{}, {}, {}, {}, {}];
        return [];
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

    const initial = measureTableScrollMetrics(fakeScroll, fakeTable, { inlineHeightCapPx: 520 });
    expect(initial).toEqual({
      hasOverflowX: true,
      hasOverflowY: true,
      scrolledX: false,
      scrolledY: false,
      atScrollEndX: false,
      atScrollEndY: false,
      colCount: 2,
      rowCount: 4,
      hasHeader: true,
      containerWidth: 400,
      firstColWidth: 164,
      exceedsInlineHeightCap: true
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

    // Scrolling to right & bottom edges flips scrolledY, atScrollEndX, and atScrollEndY
    (fakeScroll as unknown as { scrollLeft: number; scrollTop: number }).scrollLeft = 560;
    (fakeScroll as unknown as { scrollTop: number }).scrollTop = 400;
    const endAndDown = updateTableScrollOffsets(midScroll, fakeScroll);
    expect(endAndDown.scrolledY).toBe(true);
    expect(endAndDown.atScrollEndX).toBe(true);
    expect(endAndDown.atScrollEndY).toBe(true);
  });

  it('normalizes extracted GFM tables from blockquotes/lists and validates renderable pipe tables', () => {
    const quoted = [
      '| 服务 | 状态 |',
      '> | --- | --- |',
      '> | `api` | **正常** |'
    ].join('\n');
    expect(normalizeExtractedTableMarkdown(quoted)).toBe(
      '| 服务 | 状态 |\n| --- | --- |\n| `api` | **正常** |'
    );

    const indented = [
      '  | Key | Value |',
      '  | :--- | ---: |',
      '  | Latency | 12ms |'
    ].join('\n');
    expect(normalizeExtractedTableMarkdown(indented)).toBe(
      '| Key | Value |\n| :--- | ---: |\n| Latency | 12ms |'
    );

    // Non-blockquote table with > operator in first cell stays untouched
    const comparisonTable = '>100 | Fast\n--- | ---\n>200 | Slow';
    expect(normalizeExtractedTableMarkdown(comparisonTable)).toBe(comparisonTable);

    expect(hasRenderableMarkdownTable(normalizeExtractedTableMarkdown(quoted))).toBe(true);
    expect(hasRenderableMarkdownTable(comparisonTable)).toBe(true);
    expect(hasRenderableMarkdownTable('| Single |\n| --- |\n| val |')).toBe(true);
    expect(hasRenderableMarkdownTable('just plain text')).toBe(false);
    expect(hasRenderableMarkdownTable(undefined)).toBe(false);
  });
});

describe('Markdown sticky table CSS & fullscreen viewer DOM contracts (Issue #179)', () => {
  it('enforces unconditional border-collapse separate, sticky first-col padding, opaque light/dark hover, viewer full-height, and reduced motion', () => {
    const richCss = readFileSync(join(richDir, 'rich-markdown.css'), 'utf8');
    const mobileCss = readFileSync(join(webSrcDir, 'mobile', 'mobile-shell.css'), 'utf8');

    // Light & dark shadow and sticky divider variables
    expect(richCss).toContain('--ui-table-sticky-shadow-x:');
    expect(richCss).toContain('--ui-table-sticky-shadow-y:');
    expect(richCss).toContain('--ui-table-sticky-border:');
    expect(richCss).toContain('--ui-table-sticky-border-active:');
    expect(richCss).toMatch(/html\[data-theme="dark"\][\s\S]*--ui-table-sticky-shadow-x:/);
    expect(richCss).toMatch(/html\[data-theme="dark"\][\s\S]*--ui-table-sticky-border-active:/);

    // Opaque surface tokens across canvas, dark mode hover, user bubbles, and callouts
    expect(richCss).toContain('--ui-table-bg: rgb(var(--bg))');
    expect(richCss).toContain('--ui-table-head-bg: rgb(var(--bg))');
    expect(richCss).toContain('--ui-table-row-hover-bg: rgb(var(--zinc-50))');
    expect(richCss).toMatch(/html\[data-theme="dark"\]\s+\.ui-rich-table-wrap\s*\{[^}]*--ui-table-row-hover-bg:\s*rgb\(var\(--zinc-100\)\)/);
    expect(richCss).toContain('.ui-user-bubble .ui-rich-table-wrap');
    expect(richCss).toContain('.ui-rich-callout .ui-rich-table-wrap');
    expect(richCss).not.toMatch(/\.ui-rich-table-wrap tbody tr:hover td\s*\{[^}]*\/\s*\./);

    // Issue 1.4: Unconditional border-collapse: separate on .ui-rich-table-wrap table (zero dynamic collapse/separate jitter)
    const baseTableRule = /\.ui-rich-table-wrap table\s*\{[^}]*\}/.exec(richCss)?.[0] ?? '';
    expect(baseTableRule).toContain('border-collapse: separate;');
    expect(baseTableRule).toContain('border-spacing: 0;');
    expect(baseTableRule).not.toContain('border-collapse: collapse');

    // Issue 1.1: Comfortable horizontal padding on sticky / overflowing / viewer first column
    expect(richCss).toContain('.ui-rich-table-wrap[data-sticky-col="true"] th:first-child');
    expect(richCss).toContain('.ui-rich-table-wrap[data-overflow-x="true"] th:first-child');
    expect(richCss).toContain('padding-left: 0.75rem;');
    expect(richCss).toContain('background-clip: padding-box;');

    // Issue 2.2: Fullscreen viewer removes max-height cap completely and supports cell wrap mode
    const viewerScrollRule = /\.ui-rich-table-wrap\[data-table-viewer="true"\]\s+\.markdown-table-scroll\s*\{[^}]*\}/.exec(richCss)?.[0] ?? '';
    expect(viewerScrollRule).toContain('max-height: none;');
    expect(viewerScrollRule).toContain('overflow: auto;');
    expect(richCss).toContain('.ui-rich-table-wrap[data-table-viewer="true"][data-wrap-cells="true"]');

    // Unified right-edge & bottom-edge scroll fades backed by --ui-table-bg
    expect(richCss).toContain('.ui-rich-table-stage::after');
    expect(richCss).toContain('.ui-rich-table-stage::before');
    expect(richCss).toContain('linear-gradient(to right, transparent, var(--ui-table-bg))');

    // Exact z-index hierarchy: corner (3) > sticky header (2) > sticky first column (1)
    expect(richCss).toContain('isolation: isolate;');
    const stickyColRule = /\.ui-rich-table-wrap\[data-sticky-col="true"\] th:first-child,\s*\.ui-rich-table-wrap\[data-sticky-col="true"\] td:first-child\s*\{[^}]*\}/.exec(richCss)?.[0] ?? '';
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

    // Reduced motion disables shadow & edge-fade transitions and zero will-change
    expect(richCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.ui-rich-table-stage::after[\s\S]*th:first-child::after/);
    expect(richCss).not.toMatch(/\bwill-change\s*:/);

    // Mobile shell keeps full-height cover guard and zero unconditional sticky overrides
    expect(mobileCss).not.toContain('table th:first-child');
    expect(mobileCss).toContain('data-testid="mobile-table-cover"');
    expect(mobileCss).toContain('max-height: none;');
  });

  it('renders desktop & mobile fullscreen entrypoints, safe <br/> breaks, and releases inline sticky cap when header unpinned', () => {
    const md = [
      '| 服务 | 区域 | 延迟 | 说明 |',
      '| :--- | :--- | ---: | :--- |',
      '| **Gateway** | `ap-southeast-1` | 12ms | 第一行<br/>[文档](https://example.com) |'
    ].join('\n');

    const desktopZh = renderToStaticMarkup(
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
    expect(desktopZh).toContain('data-sticky-cap="true"');
    expect(desktopZh).toContain('data-block-quote-ignore=""');
    expect(desktopZh).toContain('class="markdown-table-scroll"');
    expect(desktopZh).toContain('class="ui-rich-table-stage"');
    expect(desktopZh).toContain('data-testid="rich-table-fullscreen"');
    expect(desktopZh).toContain('全屏');
    expect(desktopZh).toContain('<br/>');
    expect(desktopZh).not.toContain('data-testid="rich-table-toggle-pin-col"');
    expect(desktopZh).not.toContain('data-testid="rich-table-toggle-pin-head"');

    const desktopEn = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(
          TooltipProvider,
          null,
          createElement(MarkdownContent, { sessionId: 'ses_sticky', children: '| Service | Region |\n| --- | --- |\n| API | SG |' })
        )
      )
    );
    expect(desktopEn).toContain('data-testid="rich-table-fullscreen"');
    expect(desktopEn).toContain('>Expand<');
    expect(CJK_RE.test(desktopEn), `Desktop table en-US leaked CJK: ${desktopEn}`).toBe(false);

    // Phone shell renders fullscreen button and bilingual controls cleanly
    const phoneEn = renderToStaticMarkup(
      createElement(
        ShellModeContext.Provider,
        { value: 'phone' },
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(
            TooltipProvider,
            null,
            createElement(MarkdownContent, { sessionId: 'ses_sticky', children: '| Service | Region |\n| --- | --- |\n| API | SG |' })
          )
        )
      )
    );
    expect(phoneEn).toContain('data-phone-table="true"');
    expect(phoneEn).toContain('data-testid="rich-table-fullscreen"');
    expect(phoneEn).toContain('>Full<');
    expect(CJK_RE.test(phoneEn), `Phone table en-US leaked CJK: ${phoneEn}`).toBe(false);

    // RichBlocks ties data-sticky-cap directly to pinHead so unpinning header releases inline max-height nested scroll
    const richBlocksSrc = readFileSync(join(richDir, 'RichBlocks.tsx'), 'utf8');
    expect(richBlocksSrc).toContain("'data-sticky-cap': pinHead ? 'true' : undefined");
    useTableStickyPrefsStore.getState().setPinHead(false);
    expect(useTableStickyPrefsStore.getState().pinHead).toBe(false);
    expect(useTableStickyPrefsStore.getState().pinCol).toBe(true);

    // Static export omits sticky cap and fullscreen actions
    useTableStickyPrefsStore.getState().reset();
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
    expect(staticHtml).not.toContain('data-testid="rich-table-fullscreen"');
  });

  it('renders unified TableFullscreenModal on Desktop & Mobile with rich inline formatting, zero 420px/520px cap, and zero en-US CJK leakage', () => {
    const richMd = [
      '| Service | Region | Config | Docs | Notes |',
      '| :--- | :--- | :--- | :--- | :--- |',
      '| **Gateway** | `ap-southeast-1` | <kbd>⌘K</kbd> | [Runbook](https://example.com/sg) | ==Low latency==<br/>Line 2 |'
    ].join('\n');

    const payload: MobileTableCoverPayload = {
      columnCount: 5,
      rowCount: 1,
      markdown: richMd,
      richMarkdown: richMd,
      headers: ['Service', 'Region', 'Config', 'Docs', 'Notes'],
      rows: [['Gateway', 'ap-southeast-1', '⌘K', 'Runbook', 'Low latency\nLine 2']],
      alignments: ['left', 'left', 'left', 'left', 'left']
    };

    const renderViewer = (shell: 'desktop' | 'phone', locale: 'zh-CN' | 'en-US', p = payload) =>
      renderToStaticMarkup(
        createElement(
          ShellModeContext.Provider,
          { value: shell },
          createElement(
            I18nProvider,
            { locale },
            createElement(
              TooltipProvider,
              null,
              createElement(TableFullscreenModal, { payloadOverride: p, onCloseOverride: () => undefined })
            )
          )
        )
      );

    // Desktop zh-CN
    const desktopZh = renderViewer('desktop', 'zh-CN');
    expect(desktopZh).toContain('data-testid="table-fullscreen-overlay"');
    expect(desktopZh).toContain('data-testid="table-fullscreen-modal"');
    expect(desktopZh).toContain('data-table-viewer="true"');
    expect(desktopZh).not.toContain('data-sticky-cap="true"');
    expect(desktopZh).toContain('bg-scrim/');
    expect(desktopZh).toContain('<strong>Gateway</strong>');
    expect(desktopZh).toContain('ui-inline-code');
    expect(desktopZh).toContain('ap-southeast-1');
    expect(desktopZh).toContain('<kbd class="ui-md-kbd">⌘K</kbd>');
    expect(desktopZh).toContain('href="https://example.com/sg"');
    expect(desktopZh).toContain('target="_blank"');
    expect(desktopZh).toContain('<mark class="ui-md-mark">Low latency</mark>');
    expect(desktopZh).toContain('<br/>');
    expect(desktopZh).toContain('data-testid="table-viewer-wrap-toggle"');
    expect(desktopZh).toContain('data-testid="table-viewer-copy-rich"');
    expect(desktopZh).toContain('data-testid="table-viewer-copy-md"');
    expect(desktopZh).toContain('data-testid="table-viewer-export-csv"');
    expect(desktopZh).toContain('data-testid="table-viewer-export-xlsx"');
    expect(desktopZh).toContain('data-testid="table-viewer-export-png"');
    expect(desktopZh).toContain('data-testid="table-viewer-close"');

    // Desktop en-US: zero CJK leakage
    const desktopEn = renderViewer('desktop', 'en-US');
    expect(desktopEn).toContain('Table Viewer');
    expect(desktopEn).toContain('5 cols × 1 rows');
    expect(CJK_RE.test(desktopEn), `Desktop viewer en-US leaked CJK: ${desktopEn}`).toBe(false);

    // Mobile en-US: full-bleed cover, zero data-sticky-cap, rich formatting preserved, zero CJK leakage
    const mobileEn = renderViewer('phone', 'en-US');
    expect(mobileEn).toContain('data-testid="mobile-table-cover"');
    expect(mobileEn).toContain('data-table-viewer="true"');
    expect(mobileEn).not.toContain('data-sticky-cap="true"');
    expect(mobileEn).toContain('<strong>Gateway</strong>');
    expect(mobileEn).toContain('ui-inline-code');
    expect(mobileEn).toContain('href="https://example.com/sg"');
    expect(mobileEn).toContain('<br/>');
    expect(CJK_RE.test(mobileEn), `Mobile viewer en-US leaked CJK: ${mobileEn}`).toBe(false);

    // Structured fallback when richMarkdown is absent
    const fallbackHtml = renderViewer('desktop', 'en-US', {
      columnCount: 2,
      rowCount: 1,
      markdown: '| A | B |\n| --- | --- |\n| 1 | 2 |',
      headers: ['Col A', 'Col B'],
      rows: [['Val 1', 'First\nSecond']],
      alignments: ['left', 'right']
    });
    expect(fallbackHtml).toContain('Col A');
    expect(fallbackHtml).toContain('text-align:right');
    expect(fallbackHtml).toContain('<br/>');
  });
});
