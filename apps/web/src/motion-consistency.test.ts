import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Disclosure } from './Disclosure';
import { HoverTooltip, TooltipProvider } from './HoverTooltip';
import { SlidingSegmented } from './ui-controls';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

function extractKeyframesBlock(css: string, name: string): string {
  const start = css.indexOf(`@keyframes ${name}`);
  if (start < 0) return '';
  let depth = 0;
  let seenOpen = false;
  for (let i = start; i < css.length; i++) {
    const ch = css[i];
    if (ch === '{') { depth++; seenOpen = true; }
    else if (ch === '}') {
      depth--;
      if (seenOpen && depth === 0) return css.slice(start, i + 1);
    }
  }
  return css.slice(start);
}

describe('unified motion design system', () => {
  it('defines standard easing curves and duration ladder tokens in motion.css and loads it from main.tsx', () => {
    const motionCss = read('./motion.css');
    const mainTsx = read('./main.tsx');

    for (const token of [
      '--ease-out-expo',
      '--ease-spring',
      '--ease-swift',
      '--dur-fast: 120ms',
      '--dur-base: 180ms',
      '--dur-panel: 240ms',
      '--dur-spring: 320ms'
    ]) {
      expect(motionCss).toContain(token);
    }

    const indexImport = mainTsx.indexOf("import './index.css'");
    const motionImport = mainTsx.indexOf("import './motion.css'");
    expect(indexImport).toBeGreaterThanOrEqual(0);
    expect(motionImport).toBeGreaterThan(indexImport);
  });

  it('enforces prefers-reduced-motion: reduce across all interactive stylesheets', () => {
    for (const file of [
      './motion.css',
      './index.css',
      './board/board.css',
      './companion/companion.css',
      './lark-regex-trigger.css',
      './rich-markdown/rich-markdown.css',
      './copilot-hub/copilot-hub.css'
    ]) {
      expect(read(file)).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    }
  });

  it('keeps continuous animations strictly GPU-composited and bans layout-thrashing rules', () => {
    const motionCss = read('./motion.css');
    const boardCss = read('./board/board.css');
    const companionCss = read('./companion/companion.css');
    const regexCss = read('./lark-regex-trigger.css');
    const richMdCss = read('./rich-markdown/rich-markdown.css');
    const hubCss = read('./copilot-hub/copilot-hub.css');

    // No permanent will-change declarations across stylesheets
    for (const css of [motionCss, boardCss, regexCss, richMdCss, hubCss]) {
      expect(css).not.toMatch(/\bwill-change\s*:/);
    }

    // Copilot Hub: entrances never hold fill-mode both, the AI ripple stays transform/opacity, and the context meter scales instead of animating width
    expect(hubCss).not.toMatch(/animation:[^;]*\bboth\b/);
    expect(extractKeyframesBlock(hubCss, 'ui-hub-ripple')).not.toContain('box-shadow');
    expect(hubCss).not.toMatch(/transition:[^;]*\bwidth\b/);

    // Entrance animations in motion.css use fill-mode: backwards (never both) so long timelines release compositor layers once settled
    expect(motionCss).not.toMatch(/animation:[^;]*\bboth\b/);

    // Running status rings use pseudo-element transform/opacity instead of box-shadow repaint
    expect(extractKeyframesBlock(motionCss, 'ui-live-ring-pulse')).not.toContain('box-shadow');
    expect(extractKeyframesBlock(motionCss, 'ui-pane-tab-attention-pulse')).not.toContain('box-shadow');
    expect(extractKeyframesBlock(motionCss, 'ui-pane-tab-attention-pulse')).not.toContain('background-color');
    expect(extractKeyframesBlock(motionCss, 'ui-pane-body-attention-pulse')).not.toContain('box-shadow');
    expect(extractKeyframesBlock(motionCss, 'ui-pane-body-attention-pulse')).not.toContain('background-color');
    expect(motionCss).toMatch(/\.ui-pane-tab-attention\s*\{\s*animation:\s*none;/);
    expect(motionCss).toMatch(/\.ui-pane-body-attention\s*\{\s*animation:\s*none;/);
    expect(extractKeyframesBlock(companionCss, 'ui-edge-ring')).not.toContain('box-shadow');
    expect(extractKeyframesBlock(companionCss, 'ui-edge-ring-red')).not.toContain('box-shadow');

    // Board running bar breathe uses pure opacity instead of filter repaint
    const barBreathe = extractKeyframesBlock(boardCss, 'ui-board-bar-breathe');
    expect(barBreathe).toContain('opacity');
    expect(barBreathe).not.toContain('filter');

    // Board lanes do not animate layout width
    const laneRule = boardCss.match(/\.ui-board-lane\s*\{[^}]*\}/)?.[0] ?? '';
    expect(laneRule).not.toMatch(/transition:[^;]*\bwidth\b/);

    // Regex message rows do not animate margin-bottom (spacing lives on .ui-regex-msg-inner)
    const regexWrapRule = regexCss.match(/\.ui-regex-msg-wrap\s*\{[^}]*\}/)?.[0] ?? '';
    expect(regexWrapRule).not.toContain('margin-bottom');
    const regexMarkIn = extractKeyframesBlock(regexCss, 'ui-regex-mark-in');
    expect(regexMarkIn).not.toContain('background-color');
  });

  it('keeps Radix tooltip positioning transform untouched by animating inner .ui-tooltip-surface', () => {
    const motionCss = read('./motion.css');
    const tooltipTsx = read('./HoverTooltip.tsx');

    expect(tooltipTsx).toContain('ui-tooltip-surface');
    expect(motionCss).toMatch(/\[data-side="top"\]\s*>\s*\.ui-tooltip-surface/);
    expect(motionCss).toMatch(/\[data-side="bottom"\]\s*>\s*\.ui-tooltip-surface/);
    // Outer .ui-tooltip must not apply a transform keyframe that clashes with Radix popper inline transform
    expect(motionCss).not.toMatch(/\.ui-tooltip\s*\{[^}]*animation:\s*ui-tooltip-from-/);

    const html = renderToStaticMarkup(
      createElement(TooltipProvider, {
        children: createElement(HoverTooltip, {
          content: '测试提示',
          children: createElement('button', { type: 'button' }, '按钮')
        })
      })
    );
    expect(html).toContain('按钮');
  });

  it('keeps dialog content outside the backdrop-filter surface and uses a theme-stable scrim', () => {
    const motionCss = read('./motion.css');
    const overlayRule = motionCss.match(/\.ui-overlay\s*\{[^}]*\}/)?.[0] ?? '';
    expect(overlayRule).not.toContain('backdrop-filter');
    // isolation 会建立 backdrop root，令伪元素无法采样页面背景，磨砂直接失效
    expect(overlayRule).not.toContain('isolation: isolate');

    const backdropRule = motionCss.match(/\.ui-overlay::before\s*\{[^}]*\}/)?.[0] ?? '';
    expect(backdropRule).toContain('-webkit-backdrop-filter: blur(4px)');
    expect(backdropRule).toContain('backdrop-filter: blur(4px)');
    expect(backdropRule).toContain('z-index: -1');
    expect(backdropRule).toContain('pointer-events: none');

    const indexCss = read('./index.css');
    expect(indexCss).toMatch(/--scrim:\s*0 0 0/);
    expect(read('../tailwind.config.js')).toContain("scrim: v('scrim')");

    for (const file of ['./settings/SettingsCenterDialog.tsx', './AgentConfigDialog.tsx', './LarkConfigPanel.tsx']) {
      const src = read(file);
      expect(src, `${file} must not use zinc-950 as a modal scrim`).not.toContain('bg-zinc-950/');
      expect(src).toContain('bg-scrim/');
    }
    expect(read('./settings/SettingsCenterDialog.tsx')).toContain('overscroll-contain');
  });
});

describe('core motion primitives rendering', () => {
  it('Disclosure preserves smooth grid-template-rows + opacity transition for both open and closed states', () => {
    const closedHtml = renderToStaticMarkup(createElement(Disclosure, { open: false, children: createElement('div', null, '细节内容') }));
    expect(closedHtml).toContain('transition-[grid-template-rows,opacity]');
    expect(closedHtml).toContain('grid-rows-[0fr]');
    expect(closedHtml).toContain('opacity-0');
    expect(closedHtml).toContain('ui-disclosure-content');

    const openHtml = renderToStaticMarkup(createElement(Disclosure, { open: true, children: createElement('div', null, '细节内容') }));
    expect(openHtml).toContain('grid-rows-[1fr]');
    expect(openHtml).toContain('opacity-100');
    expect(openHtml).toContain('data-open="true"');
  });

  it('SlidingSegmented renders GPU translateX thumb and proper ARIA roles', () => {
    const html = renderToStaticMarkup(
      createElement(TooltipProvider, {
        children: createElement(SlidingSegmented<'a' | 'b'>, {
          ariaLabel: '视图模式',
          role: 'tablist',
          value: 'b',
          onChange: () => {},
          options: [
            { value: 'a', label: '选项一' },
            { value: 'b', label: '选项二' }
          ]
        })
      })
    );
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('ui-segmented-thumb');
    expect(html).toContain('translateX(100%)');
  });

  it('wires ExitGate and unified motion primitives across dialogs, drawers, and popovers', () => {
    expect(read('./board/BoardModals.tsx')).toContain('<ExitGate');
    expect(read('./board/BoardWorkspace.tsx')).toContain('<ExitGate');
    expect(read('./AiTextAssist.tsx')).toContain('<ExitGate');
    expect(read('./PromptTemplates.tsx')).toContain('<ExitGate');
    expect(read('./SessionPane.tsx')).toContain('ui-fab-in');
    expect(read('./Composer.tsx')).toContain('ui-queue-panel');
    expect(read('./Composer.tsx')).toContain('ui-chip-loading');
    expect(read('./Composer.tsx')).toContain('ui-chip-saved');
    expect(read('./App.tsx')).toContain('ui-mobile-scrim');

    const motionCss = read('./motion.css');
    const chipShimmer = extractKeyframesBlock(motionCss, 'ui-chip-shimmer');
    expect(chipShimmer).toContain('transform');
    expect(chipShimmer).not.toContain('box-shadow');
    expect(motionCss).toMatch(/\.ui-chip-loading::after\s*\{\s*display:\s*none;/);
  });

  it('keeps Kitten calm while typing (no per-keystroke input wiggle or sprite shake)', () => {
    const kittenTsx = read('./companion/Kitten.tsx');
    const companionCss = read('./companion/companion.css');

    // 打字时只允许 focusin/focusout 的平稳低头（ui-cat-typing），绝不可监听 input 每键反复抖动整只小猫。
    expect(kittenTsx).not.toContain("addEventListener('input'");
    expect(kittenTsx).not.toContain('ui-cat-ear-wiggle');
    expect(companionCss).not.toContain('ui-cat-ear-wiggle');
    expect(kittenTsx).toContain('ui-cat-typing');
    expect(companionCss).toContain('.ui-cat-typing .ui-cat-sprite');
  });

  it('renders first-paint content statically after the timeline skeleton', () => {
    // 骨架屏刚撤掉时，内容不能从 opacity: 0 再淡入，否则骨架与内容之间会露出 2~3 帧空屏。
    const sessionPane = read('./SessionPane.tsx');
    const motionCss = read('./motion.css');
    expect(sessionPane).toContain('enteredWhileEventsLoading');
    expect(sessionPane).toContain("enteredWhileEventsLoading ? '' : 'ui-timeline-fade'");
    expect(sessionPane).toContain('data-enter-static');
    // 时间线整体入场只能淡入：translateY 会撑出可滚动高度，贴底后动画结束再被钳回，末尾会顿一下。
    const timelineFade = motionCss.match(/\.ui-timeline-fade\s*\{[^}]*\}/)?.[0] ?? '';
    expect(timelineFade).toContain('animation: ui-overlay-in');
    expect(timelineFade).not.toContain('transform');
    expect(motionCss).toMatch(/\[data-enter-static\]\s+\.ui-empty-state\s*\{\s*animation:\s*none\s*!important/);

    // SF-1: 独立历史跳窗柔光高亮使用 ::before 脱离文档流，绝不覆写 TimelineTurn 的 mb-10 造成 46px 纵向抖动，并遵守 prefers-reduced-motion
    const indexCss = read('./index.css');
    const jumpFlashKeyframes = extractKeyframesBlock(indexCss, 'ui-turn-jump-flash-fade');
    expect(jumpFlashKeyframes).toContain('opacity');
    expect(jumpFlashKeyframes).not.toContain('box-shadow');
    expect(indexCss).toContain('.ui-turn-jump-flash::before');
    expect(indexCss).not.toMatch(/\.ui-turn-jump-flash\s*\{[^}]*margin:/);
    expect(indexCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.ui-turn-jump-flash::before/);
  });
});
