import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { parseGenUI } from '@agent-dock/agent-dock-shared/genui';
import { I18nProvider } from '../i18n';
import { TooltipProvider } from '../HoverTooltip';
import { MarkdownContent } from '../MarkdownContent';
import GenUIBlock from './GenUIBlock';
import {
  clearGenUiSurfaceStoreForTest,
  computeGenUiSurfaceKey,
  getGenUiUiState,
  getGenUiUserOverrides,
  setGenUiStateValue,
  setGenUiUiState
} from './state-store';

afterEach(() => {
  clearGenUiSurfaceStoreForTest();
});

const SAMPLE_OPENUI = [
  '$qps = 2000',
  'root = Stack([hdr, ctrl, kpis, tabs, act], "column", "md")',
  'hdr = Header("新加坡部署对比", "实时调参估算")',
  'ctrl = Slider("峰值 QPS", $qps, 500, 10000, 500, "req/s")',
  'kpis = MetricGrid([Metric("月费", "$" + @Round($qps * 0.11), "-39%", "positive")])',
  'tabs = Tabs([Tab("表格", tbl), Tab("摘要", Text("狮城机房低延迟"))])',
  'tbl = DataTable(["方案", "冷启动"], [["ECS", "0ms"], ["Serverless", "120ms"]])',
  'act = ActionButton("展开成本明细", @ToAssistant("请展开方案 B 的成本明细"), "primary")'
].join('\n');

describe('Web GenUI rendering, anti-snap-back state, and security guards', () => {
  it('keeps raw code block intact when enableGenUi is false (default off = 0 KB)', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(
          TooltipProvider,
          null,
          createElement(
            MarkdownContent,
            {
              sessionId: 's1',
              enableGenUi: false,
              children: `\`\`\`openui\n${SAMPLE_OPENUI}\n\`\`\``
            }
          )
        )
      )
    );
    expect(html).not.toContain('data-testid="genui-surface"');
    expect(html).toContain('openui');
    expect(html).toContain('MetricGrid');
  });

  it('renders OpenUI Lang and A2UI surfaces cleanly with zero native <select> elements and transparent follow-up button', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(
          TooltipProvider,
          null,
          createElement(GenUIBlock, {
            code: SAMPLE_OPENUI,
            format: 'openui',
            sessionId: 's1',
            onFollowUp: () => {}
          })
        )
      )
    );

    expect(html).toContain('data-testid="genui-surface"');
    expect(html).toContain('data-genui-protocol="openui"');
    expect(html).toContain('新加坡部署对比');
    expect(html).toContain('$220');
    expect(html).toContain('data-testid="genui-slider"');
    expect(html).toContain('data-testid="genui-followup-btn"');
    expect(html).toContain('请展开方案 B 的成本明细');
    // Zero native <select> elements
    expect(html).not.toMatch(/<select[\s>]/i);
    // Table wrapped in .markdown-table-scroll for 390px mobile horizontal scroll
    expect(html).toContain('markdown-table-scroll');
  });

  it('preserves user-modified $state and active Tab across incremental streaming updates (anti-snap-back)', () => {
    const chunk1 = [
      '$qps = 2000',
      'root = Stack([hdr, ctrl, kpis, tabs])',
      'hdr = Header("成本估算")',
      'ctrl = Slider("QPS", $qps, 500, 10000, 500)',
      'kpis = MetricGrid([Metric("月费", "$" + @Round($qps * 0.1))])',
      'tabs = Tabs([Tab("A", Text("Tab A")), Tab("B", Text("Tab B"))])'
    ].join('\n');

    const surfaceKey = computeGenUiSurfaceKey('s-stream', 'openui', chunk1);

    // User drags slider to 6000 and switches to Tab 1 mid-stream
    setGenUiStateValue(surfaceKey, '$qps', 6000);
    setGenUiUiState(surfaceKey, 'tabs:tabs', 1);

    // Streaming appends another component while `$qps = 2000` default still appears at top
    const chunk2 = `${chunk1}\nnote = Callout("说明", "已更新流式内容", "tip")`;
    const nextSurfaceKey = computeGenUiSurfaceKey('s-stream', 'openui', chunk2);
    expect(nextSurfaceKey).toBe(surfaceKey);

    const overrides = getGenUiUserOverrides(nextSurfaceKey);
    expect(overrides.$qps).toBe(6000);
    expect(getGenUiUiState(nextSurfaceKey, 'tabs:tabs', 0)).toBe(1);

    const ir = parseGenUI(chunk2, 'openui', { isStreaming: false, state: overrides });
    expect(ir.stateDefaults.$qps).toBe(2000);
    expect(ir.stateValues.$qps).toBe(6000);
    expect(ir.root?.children?.[2]?.children?.[0]?.props.value).toBe('$600');

    // Verify rendered HTML reflects preserved $600 and Tab B active without snap-back
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(
          TooltipProvider,
          null,
          createElement(GenUIBlock, {
            code: chunk2,
            format: 'openui',
            sessionId: 's-stream'
          })
        )
      )
    );
    expect(html).toContain('$600');
    expect(html).toContain('Tab B');
  });

  it('degrades malformed syntax safely without throwing and keeps zero raw CJK in en-US chrome', () => {
    const htmlEn = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(
          TooltipProvider,
          null,
          createElement(GenUIBlock, {
            code: 'not valid openui {{{',
            format: 'openui',
            sessionId: 's-bad'
          })
        )
      )
    );
    expect(htmlEn).toContain('data-testid="genui-fallback"');
    expect(htmlEn).toContain('Generative View');
    expect(/[\u4e00-\u9fff]/.test(htmlEn)).toBe(false);
  });

  it('enforces dark-mode CSS coverage, zero will-change, and zero native <select> in GenUI source files', () => {
    const dir = resolve(__dirname);
    const css = readFileSync(resolve(dir, 'genui.css'), 'utf8');
    expect(css).toContain('html[data-theme="dark"] .ui-genui-root');
    expect(css).not.toMatch(/\bwill-change\s*:/);

    for (const file of ['GenUIBlock.tsx', 'GenUICatalog.tsx', 'charts/GenUIChart.tsx']) {
      const src = readFileSync(resolve(dir, file), 'utf8');
      expect(src).not.toMatch(/<select[\s>]/i);
    }

    // Regression guards: MarkdownContent must react live to enableGenUi toggles
    // and forward genUiFollowUpDisabled cleanly (directly or via dynamicRef),
    // and vite.config.ts must keep GenUI & ECharts strictly off index.html modulepreload.
    const mdSrc = readFileSync(resolve(dir, '../MarkdownContent.tsx'), 'utf8');
    expect(mdSrc).toMatch(/enableRichBlocks,\s*enableGenUi/);
    expect(mdSrc).toMatch(/followUpDisabled=\{(?:dyn\.)?genUiFollowUpDisabled\}/);

    const viteCfg = readFileSync(resolve(dir, '../../vite.config.ts'), 'utf8');
    expect(viteCfg).toContain("'/node_modules/echarts/'");
    expect(viteCfg).not.toContain("return 'genui-core'");
    expect(viteCfg).not.toContain("'/src/genui/charts/'");
  });
});
