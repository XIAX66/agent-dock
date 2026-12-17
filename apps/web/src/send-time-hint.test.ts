import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatModelDisplayName, formatTurnExecutionMeta, SendTimeHint, TimelineTurn, UserMessageTime } from './SendTimeHint';
import { formatSendTime } from './send-time';

// 组件内部用 new Date() 判断「是不是今天」。夹具和冻结时钟都用本机时区构造，
// 这样无论跑在哪一天、哪个时区，21:50 都落在同一天，断言不会随日历翻篇。
const now = new Date(2026, 10, 12, 22, 5);
const timestamp = new Date(2026, 10, 12, 21, 50).toISOString();

describe('SendTimeHint', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is absolutely positioned with breathing room and a left-aligned text edge', () => {
    const html = renderToStaticMarkup(createElement(SendTimeHint, { timestamp }));
    expect(html).toContain('ui-send-time');
    expect(html).toContain('absolute');
    expect(html).toContain('-bottom-7');
    expect(html).toContain('py-0.5');
    expect(html).toContain('left-0');
    expect(html).toContain(`dateTime="${timestamp}"`);
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain(`>发送 ${formatSendTime(timestamp)}</time>`);
  });

  it('aligns the user bubble hint to the right edge', () => {
    expect(renderToStaticMarkup(createElement(SendTimeHint, { timestamp, align: 'right' }))).toContain('right-0');
    expect(renderToStaticMarkup(createElement(SendTimeHint, { timestamp }))).toContain('left-0');
  });

  it('labels a finished turn separately from the send time', () => {
    const html = renderToStaticMarkup(createElement(SendTimeHint, { timestamp, kind: '完成' }));
    expect(html).toContain(`>完成 ${formatSendTime(timestamp)}</time>`);
    expect(html).toContain('title="完成于 2026-11-12 21:50:00"');
  });

  it('renders nothing without a usable timestamp', () => {
    expect(renderToStaticMarkup(createElement(SendTimeHint, { timestamp: '' }))).toBe('');
    expect(renderToStaticMarkup(createElement(SendTimeHint, { timestamp: 'nope' }))).toBe('');
  });

  it('puts the keyboard stop and accessible time on the finished turn, not the badge', () => {
    const html = renderToStaticMarkup(createElement(TimelineTurn, {
      turnId: 'turn-1',
      time: { timestamp, kind: '完成' },
      children: createElement('p', null, '答案')
    }));
    expect(html.match(/<time/g)).toHaveLength(1);
    expect(html).toContain('data-timeline-turn="turn-1"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('role="group"');
    expect(html).toContain('mb-10');
    expect(html).toContain('aria-label="完成于 2026-11-12 21:50:00"');
  });

  it('keeps an ongoing turn out of the tab order and renders no time', () => {
    const html = renderToStaticMarkup(createElement(TimelineTurn, {
      turnId: 'turn-running',
      children: createElement('p', null, '处理中')
    }));
    expect(html).not.toContain('ui-send-time');
    expect(html).not.toContain('tabindex');
  });

  it('renders executionMeta on the opposite side with truncate, title, and hover-reveal row semantics', () => {
    const executionMeta = formatTurnExecutionMeta({
      model: 'gemini-4-hydrogen',
      reasoningEffort: 'medium',
      models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen (recommended)' }],
      reasoningEfforts: [{ id: 'medium', name: 'Medium' }],
      locale: 'zh'
    });
    expect(executionMeta).toEqual({
      label: 'Gemini 4 Hydrogen · Medium',
      title: '模型：Gemini 4 Hydrogen (gemini-4-hydrogen) · 思考深度：Medium'
    });
    const html = renderToStaticMarkup(createElement(TimelineTurn, {
      turnId: 'turn-meta',
      time: { timestamp, kind: '完成' },
      executionMeta,
      children: createElement('p', null, '答案')
    }));
    expect(html).toContain('ui-send-time-row');
    expect(html).toContain('data-testid="turn-execution-meta-turn-meta"');
    expect(html).toContain('ui-turn-execution-meta');
    expect(html).toContain('absolute -bottom-7 right-0');
    expect(html).toContain('truncate');
    expect(html).toContain('title="模型：Gemini 4 Hydrogen (gemini-4-hydrogen) · 思考深度：Medium"');
    expect(html).toContain('Gemini 4 Hydrogen · Medium');
    expect(html).not.toContain('ui-turn-hover-actions');
  });

  it('aligns ui-turn-execution-meta with desktop hover/focus-within reveal and touch always-visible CSS', () => {
    const css = readFileSync(new URL('./index.css', import.meta.url), 'utf8');
    // 触摸屏 / 粗指针兜底：默认 opacity: 1 常驻
    expect(css).toMatch(/\.ui-send-time,\s*\.ui-turn-execution-meta\s*\{\s*opacity:\s*1;\s*\}/);
    // 桌面端细指针：默认隐藏且不阻挡点击、不改 display，悬停或 focus-within 轮容器时淡入
    const mediaStart = css.indexOf('@media (hover: hover) and (pointer: fine)');
    expect(mediaStart).toBeGreaterThan(-1);
    const fineBlock = css.slice(mediaStart, css.indexOf('.ui-user-send-time', mediaStart));
    expect(fineBlock).toMatch(/\.ui-send-time,\s*\.ui-turn-execution-meta\s*\{\s*opacity:\s*0;\s*pointer-events:\s*none;\s*transition:\s*opacity 120ms ease-out;\s*\}/);
    expect(fineBlock).toContain('.ui-send-time-row:hover .ui-turn-execution-meta');
    expect(fineBlock).toContain('.ui-send-time-row:focus-within .ui-turn-execution-meta');
    expect(fineBlock).toMatch(/\.ui-send-time-row:focus-within \.ui-turn-execution-meta\s*\{\s*opacity:\s*1;\s*pointer-events:\s*auto;\s*\}/);
  });

  it('omits executionMeta gracefully when neither model nor reasoningEffort is present', () => {
    expect(formatTurnExecutionMeta({ model: '', reasoningEffort: undefined })).toBeUndefined();
    expect(formatModelDisplayName('custom/model-x', [])).toBe('custom/model-x');
    expect(formatTurnExecutionMeta({ model: 'gpt-5.4', locale: 'en' })).toEqual({
      label: 'gpt-5.4',
      title: 'Model: gpt-5.4'
    });
  });
});

describe('UserMessageTime', () => {
  it('carries a date qualifier for the bubble time, leaving visibility to the message row CSS', () => {
    const recent = new Date();
    recent.setHours(12, 0, 0, 0);
    const timestamp = recent.toISOString();
    const html = renderToStaticMarkup(createElement(UserMessageTime, { timestamp }));
    expect(html).toContain('ui-user-send-time');
    expect(html).not.toContain('ui-send-time');
    // 绝对定位在消息行上，时间本身仍是普通行内文本。
    expect(html).not.toContain('absolute');
    expect(html).toContain('发送 今天 12:00');
    expect(html).toContain(`dateTime="${timestamp}"`);
  });

  it('renders nothing without a usable timestamp', () => {
    expect(renderToStaticMarkup(createElement(UserMessageTime, { timestamp: '' }))).toBe('');
    expect(renderToStaticMarkup(createElement(UserMessageTime, { timestamp: 'nope' }))).toBe('');
  });
});
