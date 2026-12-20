import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TooltipProvider } from '../HoverTooltip';
import { SessionAgentUsagePopover } from '../SessionAgentUsagePopover';
import { clampCompanionEdgeTop } from './CompanionEdge';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(here, rel), 'utf8');

describe('移动端主会话顶栏与响应式隐藏守卫', () => {
  it('companion.css / lifecycle.css 仅用 :where() 声明 display，不覆盖 Tailwind hidden 且不被 button preflight 吞掉视觉样式', () => {
    const companionCss = read('companion.css');
    const lifecycleCss = read('lifecycle.css');

    // companion.css 晚于 @tailwind utilities 加载，裸类上的 display 会压过 max-md:hidden / max-lg:hidden；
    // 同时视觉样式保留在常规类上，避免被 Tailwind preflight 的 button reset (0,0,1) 覆盖。
    expect(companionCss).toContain(':where(.ui-status-chip) { display: inline-flex; }');
    expect(companionCss).not.toMatch(/^\.ui-status-chip\s*\{[^}]*\bdisplay\s*:/m);

    expect(companionCss).toContain(':where(.ui-note-action) { display: inline-flex; }');
    expect(companionCss).not.toMatch(/^\.ui-note-action\s*\{[^}]*\bdisplay\s*:/m);

    expect(lifecycleCss).toContain(':where(.ui-stage-chip) { display: inline-flex; }');
    expect(lifecycleCss).not.toMatch(/^\.ui-stage-chip\s*\{[^}]*\bdisplay\s*:/m);

    expect(lifecycleCss).toContain(':where(.ui-handoff-flag) { display: inline-flex; }');
    expect(lifecycleCss).not.toMatch(/^\.ui-handoff-flag\s*\{[^}]*\bdisplay\s*:/m);
  });

  it('主会话顶栏精简瘦身：移除重复便签条与退休按钮，窄屏隐藏次要徽章且裁切防溢出', () => {
    const header = read('CompanionHeader.tsx');

    expect(header).not.toContain('CompanionHeaderNotes');
    expect(header).not.toContain('RetireButton');
    expect(header).not.toContain('ui-status-chip');
    expect(header).toContain('<div className="min-w-0 flex-1 overflow-hidden">');
    expect(header).toContain('className="inline-flex shrink-0 max-sm:hidden"');
    expect(header).toContain('agentSlot');
  });

  it('普通会话顶栏标题容器同样具备 overflow-hidden 防窄屏溢出，且次要操作在 390px 窄屏折进更多菜单', () => {
    const sessionPane = read('../SessionPane.tsx');
    expect(sessionPane).toContain('<div className="min-w-0 flex-1 overflow-hidden">');
    expect(sessionPane).toContain("id: 'open-workspace-mobile'");
    expect(sessionPane).toContain("id: 'superagent-mode-mobile'");
    expect(sessionPane).toContain('mobileOnly: true');
  });

  it('SessionAgentUsagePopover 顶栏触发器具备 overflow-hidden，品牌 Agent 窄屏以紧凑图标+环展示不挤碎状态文案', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderTrigger = (agentId: string, agentName: string) => renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          TooltipProvider,
          null,
          createElement(SessionAgentUsagePopover, {
            sessionId: 'ses_mobile',
            agentId,
            agentName,
            context: { used: 32_000, size: 200_000, percentage: 16 }
          })
        )
      )
    );

    const brandHtml = renderTrigger('antigravity', 'Antigravity');
    expect(brandHtml).toContain('overflow-hidden');
    expect(brandHtml).toContain('shrink-0 sm:shrink');
    expect(brandHtml).toContain('hidden min-w-0 max-w-[160px] truncate font-medium sm:inline');

    const customHtml = renderTrigger('my-custom-agent', 'My Custom Bot');
    expect(customHtml).toContain('overflow-hidden');
    expect(customHtml).toContain('min-w-0 max-w-[78px] truncate font-medium sm:max-w-[160px]');
  });

  it('CompanionEdge 在 390px 移动端严格钳制在 Composer 上方安全区，绝不遮挡输入框右上角 ACPX 徽标', () => {
    // 即使本地持久化 ratio 偏下（如桌面端拖到底部 0.85），390×844 移动端仍被钳制在 Composer 顶部（610px）之上。
    const mobileTop = clampCompanionEdgeTop({
      preferredTop: 720,
      viewportWidth: 390,
      viewportHeight: 844,
      pillHeight: 56,
      composerTop: 610
    });
    expect(mobileTop + 56).toBeLessThanOrEqual(610 - 14);
    expect(mobileTop).toBeGreaterThanOrEqual(64);

    // 桌面端维持既有底部 110px 留白，不受移动端 Composer 避让阈值限制。
    const desktopTop = clampCompanionEdgeTop({
      preferredTop: 650,
      viewportWidth: 1280,
      viewportHeight: 900,
      pillHeight: 140
    });
    expect(desktopTop).toBe(650);
  });
});
