import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, resetLocaleForTest } from './i18n';
import { ShareImageWidthControl } from './ShareImageWidthControl';
import {
  clampShareImageWidth,
  detectMarkdownTableWidthHint,
  formatShareImageWidthValidationError,
  loadSavedShareImageWidth,
  matchShareImageWidthPreset,
  resolveShareImageWidthTier,
  saveShareImageWidth,
  SHARE_IMAGE_DEFAULT_WIDTH,
  SHARE_IMAGE_MAX_WIDTH,
  SHARE_IMAGE_MIN_WIDTH,
  SHARE_IMAGE_WIDTH_PRESETS,
  SHARE_IMAGE_WIDTH_STORAGE_KEY,
  validateShareImageWidthInput
} from './share-image-width';

const CJK_RE = /[\u4e00-\u9fff]/;

describe('share-image-width presets, validation, persistence & wide-table detection (#180)', () => {
  it('defines concrete pixel width presets with no abstract virtual default option', () => {
    expect(SHARE_IMAGE_WIDTH_PRESETS.map(p => p.widthPx)).toEqual([560, 720, 960, 1280]);
    expect(SHARE_IMAGE_WIDTH_PRESETS.map(p => p.id)).toEqual(['compact', 'standard', 'wide', 'ultrawide']);
    expect(matchShareImageWidthPreset(560)).toBe('compact');
    expect(matchShareImageWidthPreset(720)).toBe('standard');
    expect(matchShareImageWidthPreset(960)).toBe('wide');
    expect(matchShareImageWidthPreset(1280)).toBe('ultrawide');
    expect(matchShareImageWidthPreset(1080)).toBeNull();

    expect(resolveShareImageWidthTier(560)).toBe('compact');
    expect(resolveShareImageWidthTier(720)).toBe('standard');
    expect(resolveShareImageWidthTier(960)).toBe('wide');
    expect(resolveShareImageWidthTier(1280)).toBe('ultrawide');
    expect(clampShareImageWidth(100)).toBe(SHARE_IMAGE_MIN_WIDTH);
    expect(clampShareImageWidth(9999)).toBe(SHARE_IMAGE_MAX_WIDTH);
    expect(clampShareImageWidth(Number.NaN)).toBe(SHARE_IMAGE_DEFAULT_WIDTH);
  });

  it('validates custom width inputs strictly across boundaries and formats bilingual errors cleanly', () => {
    expect(validateShareImageWidthInput('420')).toEqual({ ok: true, widthPx: 420 });
    expect(validateShareImageWidthInput('2000')).toEqual({ ok: true, widthPx: 2000 });
    expect(validateShareImageWidthInput(' 1080px ')).toEqual({ ok: true, widthPx: 1080 });

    const empty = validateShareImageWidthInput('   ');
    expect(empty).toEqual({ ok: false, reason: 'empty' });
    if (!empty.ok) {
      expect(formatShareImageWidthValidationError(empty, 'zh-CN')).toContain('420–2000');
      const enMsg = formatShareImageWidthValidationError(empty, 'en-US');
      expect(enMsg).toContain('420');
      expect(CJK_RE.test(enMsg)).toBe(false);
    }

    const invalid = validateShareImageWidthInput('12.5');
    expect(invalid).toEqual({ ok: false, reason: 'invalid' });
    expect(validateShareImageWidthInput('abc')).toEqual({ ok: false, reason: 'invalid' });

    const tooSmall = validateShareImageWidthInput('360');
    expect(tooSmall).toEqual({ ok: false, reason: 'too_small', clamped: 420 });
    if (!tooSmall.ok) {
      expect(formatShareImageWidthValidationError(tooSmall, 'zh-CN')).toContain('420px');
      const enSmall = formatShareImageWidthValidationError(tooSmall, 'en-US');
      expect(enSmall).toContain('420px');
      expect(CJK_RE.test(enSmall)).toBe(false);
    }

    const tooLarge = validateShareImageWidthInput('2400');
    expect(tooLarge).toEqual({ ok: false, reason: 'too_large', clamped: 2000 });
    if (!tooLarge.ok) {
      expect(formatShareImageWidthValidationError(tooLarge, 'zh-CN')).toContain('2000px');
      const enLarge = formatShareImageWidthValidationError(tooLarge, 'en-US');
      expect(enLarge).toContain('2000px');
      expect(CJK_RE.test(enLarge)).toBe(false);
    }
  });

  it('persists and loads concrete width safely via storage with fallback on invalid/corrupted values', () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); }
    };

    expect(loadSavedShareImageWidth(storage)).toBe(720);

    saveShareImageWidth(1280, storage);
    expect(map.get(SHARE_IMAGE_WIDTH_STORAGE_KEY)).toBe('1280');
    expect(loadSavedShareImageWidth(storage)).toBe(1280);

    // Out-of-bounds value gets clamped on save
    saveShareImageWidth(9999, storage);
    expect(loadSavedShareImageWidth(storage)).toBe(2000);

    // Corrupted storage falls back cleanly to standard 720px
    map.set(SHARE_IMAGE_WIDTH_STORAGE_KEY, 'not-a-number');
    expect(loadSavedShareImageWidth(storage)).toBe(720);

    // Throwing storage never crashes
    const brokenStorage = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('quota'); }
    };
    expect(() => saveShareImageWidth(960, brokenStorage)).not.toThrow();
    expect(loadSavedShareImageWidth(brokenStorage)).toBe(720);
  });

  it('detects wide Markdown tables while skipping fenced code blocks and narrow tables', () => {
    const fencedOnly = [
      '```markdown',
      '| A | B | C | D | E | F | G | H |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      '| 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |',
      '```'
    ].join('\n');
    expect(detectMarkdownTableWidthHint([fencedOnly]).hasWideTable).toBe(false);

    const narrowTable = [
      '| 指标 | 数值 | 状态 |',
      '| :--- | ---: | :---: |',
      '| P99 | 42ms | 正常 |'
    ].join('\n');
    const narrowHint = detectMarkdownTableWidthHint([narrowTable]);
    expect(narrowHint.tableCount).toBe(1);
    expect(narrowHint.maxColumns).toBe(3);
    expect(narrowHint.hasWideTable).toBe(false);

    const wideTable = [
      '| 服务模块 | 部署区域 | 协议 | P50 延迟 | P99 延迟 | 错误率 | 核心源码路径 | 负责团队 | 优化说明与巡检结论 |',
      '| :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- | :--- |',
      '| gateway-sg | ap-southeast-1 | HTTP/3 | 12ms | 68ms | 0.01% | `apps/web/src/context-menu/table-export.ts` | Core Infra SG | 启用连接池预热与自适应熔断阈值，避免高峰期跨区重试抖动 |'
    ].join('\n');
    const wideHint = detectMarkdownTableWidthHint([wideTable]);
    expect(wideHint.tableCount).toBe(1);
    expect(wideHint.maxColumns).toBe(9);
    expect(wideHint.hasWideTable).toBe(true);
    expect(wideHint.recommendedWidthPx).toBeGreaterThanOrEqual(960);
    expect(wideHint.recommendedWidthPx).toBeLessThanOrEqual(1800);
  });

  it('renders ShareImageWidthControl cleanly in sidebar & bar layouts across zh-CN and en-US without native controls', () => {
    const wideHint = {
      tableCount: 1,
      maxColumns: 8,
      recommendedWidthPx: 1280,
      hasWideTable: true
    };

    resetLocaleForTest('zh-CN', 'zh-CN');
    const zhSidebar = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(
          TooltipProvider,
          null,
          createElement(ShareImageWidthControl, {
            widthPx: 720,
            onChangeWidthPx: () => {},
            tableHint: wideHint,
            layout: 'sidebar'
          })
        )
      )
    );
    expect(zhSidebar).toContain('share-width-preset-compact');
    expect(zhSidebar).toContain('share-width-preset-standard');
    expect(zhSidebar).toContain('share-width-preset-wide');
    expect(zhSidebar).toContain('share-width-preset-ultrawide');
    expect(zhSidebar).toContain('share-width-custom-input');
    expect(zhSidebar).toContain('share-width-fit-table-btn');
    expect(zhSidebar).toContain('紧凑');
    expect(zhSidebar).toContain('标准');
    expect(zhSidebar).toContain('宽屏');
    expect(zhSidebar).toContain('超宽');
    expect(zhSidebar).toContain('展开 1280px');
    expect(zhSidebar).not.toMatch(/<select(?:\s|>)/i);
    expect(zhSidebar).not.toContain('type="range"');

    resetLocaleForTest('en-US', 'en-US');
    const enBar = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(
          TooltipProvider,
          null,
          createElement(ShareImageWidthControl, {
            widthPx: 960,
            onChangeWidthPx: () => {},
            tableHint: wideHint,
            layout: 'bar',
            testIdPrefix: 'selection-width'
          })
        )
      )
    );
    expect(enBar).toContain('selection-width-preset-wide');
    expect(enBar).toContain('selection-width-custom-input');
    expect(enBar).toContain('Fit 8-col table (1280px)');
    expect(CJK_RE.test(enBar)).toBe(false);
    expect(enBar).not.toMatch(/<select(?:\s|>)/i);
    expect(enBar).not.toContain('type="range"');
  });
});
