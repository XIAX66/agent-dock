import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOVER_CLOSE_GRACE_MS } from './hover-bridge';
import { SUBMENU_CLOSE_DELAY_MS, SUBMENU_OVERLAP_X } from './context-menu/placement';

/**
 * 悬浮交互按钮防死区一致性守卫。
 *
 * 防止再次出现「鼠标离开触发区移向悬浮按钮时因像素间隙、0ms 瞬关或 Portal 事件断链导致点不到」的 badcase。
 */
const sourceDir = dirname(fileURLToPath(import.meta.url));

function collectTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsxFiles(full));
    } else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) {
      results.push(full);
    }
  }
  return results;
}

describe('悬浮交互按钮防死区一致性守卫', () => {
  it('公共关闭宽限与子菜单关闭延迟均处于合理防抖区间（>= 150ms）且有横向重叠', () => {
    expect(HOVER_CLOSE_GRACE_MS).toBeGreaterThanOrEqual(150);
    expect(HOVER_CLOSE_GRACE_MS).toBeLessThanOrEqual(300);
    expect(SUBMENU_CLOSE_DELAY_MS).toBeGreaterThanOrEqual(150);
    expect(SUBMENU_OVERLAP_X).toBeGreaterThan(0);
  });

  it('BlockQuoteHover 使用连续透明桥接层、hover-bridge 宽限锁与成对 enter/leave/focus 处理', () => {
    const src = readFileSync(join(sourceDir, 'BlockQuoteHover.tsx'), 'utf8');
    expect(src).toContain('computeHoverBridgeRect');
    expect(src).toContain('isPointInHoverCorridor');
    expect(src).toContain('createHoverGraceController');
    expect(src).toContain('data-block-quote-bridge');
    expect(src).toContain('onPointerEnter=');
    expect(src).toContain('onPointerLeave=');
    expect(src).toContain('onFocusCapture=');
    expect(src).toContain('onBlurCapture=');
  });

  it('TurnNavRail 预览浮层具备零间隙桥接带与标准宽限延迟', () => {
    const src = readFileSync(join(sourceDir, 'TurnNavRail.tsx'), 'utf8');
    expect(src).toContain('data-turn-nav-bridge');
    expect(src).toContain('HOVER_CLOSE_GRACE_MS');
    expect(src).toContain('onMouseEnter={handleRailMouseEnter}');
    expect(src).toContain('onMouseLeave={scheduleHoverDismiss}');
  });

  it('InlineAnnotationLayer 序号角标预览卡使用 hover-bridge 零死区桥接、标准宽限与成对 enter/leave/focus 处理', () => {
    const src = readFileSync(join(sourceDir, 'InlineAnnotationLayer.tsx'), 'utf8');
    expect(src).toContain('computeHoverBridgeRect');
    expect(src).toContain('isPointInHoverCorridor');
    expect(src).toContain('createHoverGraceController');
    expect(src).toContain('HOVER_CLOSE_GRACE_MS');
    expect(src).toContain('data-annotation-preview-bridge');
    expect(src).toContain('onPointerEnter=');
    expect(src).toContain('onPointerLeave=');
    expect(src).toContain('onFocusCapture=');
    expect(src).toContain('onBlurCapture=');
  });

  it('全仓所有使用 createPortal 且绑定离开事件（onPointerLeave/onMouseLeave）的浮层必须成对绑定进入保活事件', () => {
    const offenders: string[] = [];
    for (const file of collectTsxFiles(sourceDir)) {
      const content = readFileSync(file, 'utf8');
      if (!content.includes('createPortal')) continue;
      const hasPointerLeave = /\bonPointerLeave\s*=/.test(content);
      const hasPointerEnter = /\bonPointerEnter\s*=/.test(content);
      if (hasPointerLeave && !hasPointerEnter) {
        offenders.push(`${relative(sourceDir, file)}: 绑定了 onPointerLeave 但缺少成对的 onPointerEnter 保活处理`);
      }
      const hasMouseLeave = /\bonMouseLeave\s*=/.test(content);
      const hasMouseEnter = /\bonMouseEnter\s*=/.test(content);
      if (hasMouseLeave && !hasMouseEnter) {
        offenders.push(`${relative(sourceDir, file)}: 绑定了 onMouseLeave 但缺少成对的 onMouseEnter 保活处理`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
