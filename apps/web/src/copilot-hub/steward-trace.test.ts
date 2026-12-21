import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DockEvent, Task } from '../api';
import { TooltipProvider } from '../HoverTooltip';
import {
  buildStewardTurns,
  extractStewardTraceText,
  sanitizeStewardPrompt,
  StewardTraceTurnItem,
  stripStewardInternalMarkers,
  type TraceTurn
} from './StewardSessionTrace';

describe('StewardSessionTrace Markdown rendering & internal marker sanitization (Issue #135)', () => {
  it('strips HTML comments (<!-- GOAL_COMPLETE -->) and internal XML tags while preserving inline & fenced code', () => {
    const raw = [
      '### 二、可收尾事项（建议确认）',
      '',
      '- **事项 A**：已完成测试并生成 `dist/`，请确认完结。<!-- GOAL_COMPLETE -->',
      '- 保留行内代码里的注释示例：`<!-- LITERAL_INLINE -->` 以及 `` `<agentdock-demo/>` ``。',
      '',
      '<agentdock-confirm-action id="c1" title="内部协议块"><summary>hidden</summary></agentdock-confirm-action>',
      '<system-reminder>Internal prompt instruction</system-reminder>',
      '',
      '```ts',
      '// 真实代码块里的注释必须保留',
      'const marker = "<!-- KEEP_IN_CODE_BLOCK -->";',
      '```',
      '',
      '```json steward-update',
      '{"workstreams":[{"id":"ws_1","title":"已完成事项"}],"proposals":[]}',
      '```',
      '<!-- EXTRA_TRAILING_MARKER -->'
    ].join('\n');

    const extracted = extractStewardTraceText(raw);
    expect(extracted.prose).toContain('### 二、可收尾事项（建议确认）');
    expect(extracted.prose).toContain('**事项 A**');
    expect(extracted.prose).toContain('`<!-- LITERAL_INLINE -->`');
    expect(extracted.prose).toContain('`` `<agentdock-demo/>` ``');
    expect(extracted.prose).toContain('const marker = "<!-- KEEP_IN_CODE_BLOCK -->";');

    // 内部 HTML 注释与协议 XML 块必须彻底剥离，不得泄漏给用户
    expect(extracted.prose).not.toContain('GOAL_COMPLETE');
    expect(extracted.prose).not.toContain('EXTRA_TRAILING_MARKER');
    expect(extracted.prose).not.toContain('agentdock-confirm-action');
    expect(extracted.prose).not.toContain('system-reminder');
    expect(extracted.prose).not.toContain('Internal prompt instruction');
    expect(extracted.prose).not.toContain('steward-update');

    // 结构化更新指令被提取并格式化到折叠区
    expect(extracted.directiveRaw).toBeDefined();
    expect(extracted.directiveRaw).toContain('"workstreams"');
    expect(extracted.directiveRaw).toContain('"ws_1"');
    expect(extracted.directiveStreaming).toBeUndefined();
  });

  it('extracts implicit directive-only JSON blocks and suppresses unclosed streaming steward-update fences', () => {
    const withImplicitJson = [
      '本次梳理完成，建议归并 1 项。',
      '',
      '```json',
      '{"proposals":[{"id":"p1"}]}',
      '```',
      '',
      '```json',
      '{"package":"agent-dock","version":"0.4.38"}',
      '```'
    ].join('\n');

    const res = extractStewardTraceText(withImplicitJson);
    expect(res.prose).toContain('本次梳理完成，建议归并 1 项。');
    // 非协议普通 JSON 示例应保留在正文中
    expect(res.prose).toContain('"package":"agent-dock"');
    // 协议 JSON 块被收敛到折叠区
    expect(res.prose).not.toContain('"proposals"');
    expect(res.directiveRaw).toContain('"proposals"');

    // 流式输出尚未闭合 steward-update 围栏时不外露半截 JSON
    const streaming = [
      '正在整理工作流…',
      '',
      '```json steward-update',
      '{"workstreams":[{"id":"ws_partial"'
    ].join('\n');
    const streamingRes = extractStewardTraceText(streaming);
    expect(streamingRes.prose).toBe('正在整理工作流…');
    expect(streamingRes.directiveRaw).toBeUndefined();
    expect(streamingRes.directiveStreaming).toBe(true);
  });

  it('handles nested 4-backtick fences and sanitizes AgentDock protocol preambles from prompts', () => {
    const nested = [
      '````markdown',
      '```json steward-update',
      '{"workstreams":[]}',
      '```',
      '````',
      '<!-- HIDDEN_OUTSIDE -->'
    ].join('\n');
    const extracted = extractStewardTraceText(nested);
    expect(extracted.prose).toContain('```json steward-update');
    expect(extracted.prose).not.toContain('HIDDEN_OUTSIDE');
    expect(extracted.directiveRaw).toBeUndefined();

    const promptWithPreamble = [
      '[AgentDock 用户询问卡片协议]',
      '仅在需要决策时附带 XML。',
      '',
      '[AgentDock 操作确认卡片协议]',
      '高风险操作前附带确认卡。',
      '',
      '帮我把过期事项标记为可收尾 <!-- INTERNAL -->'
    ].join('\n');
    expect(sanitizeStewardPrompt(promptWithPreamble)).toBe('帮我把过期事项标记为可收尾');
    expect(stripStewardInternalMarkers('ok <agentdock-ask-user-question id="a"/> done')).toBe('ok  done');
  });

  it('cleans prompt, thinking, and answer inside buildStewardTurns and renders real Markdown DOM via StewardTraceTurnItem', () => {
    const events: DockEvent[] = [
      {
        id: 'ev_1',
        sequence: 1,
        type: 'thinking',
        timestamp: '2026-12-21T06:00:01.000Z',
        data: { taskId: 'task_1', text: '先核对 **事项 A** 的交付物状态。<!-- THINK_INTERNAL -->' }
      },
      {
        id: 'ev_2',
        sequence: 2,
        type: 'text',
        timestamp: '2026-12-21T06:00:02.000Z',
        data: {
          taskId: 'task_1',
          text: [
            '### 二、可收尾事项',
            '',
            '- **Issue #133**：已完成三端验证并提交。',
            '- 相关文件：`StewardInspector.tsx`',
            '',
            '| 维度 | 状态 |',
            '| --- | --- |',
            '| 构建 | 通过 |',
            '',
            '<!-- GOAL_COMPLETE -->',
            '```json steward-update',
            '{"workstreams":[{"id":"ws_1","stage":"可收尾"}]}',
            '```'
          ].join('\n')
        }
      },
      {
        id: 'ev_3',
        sequence: 3,
        type: 'completed',
        timestamp: '2026-12-21T06:00:03.000Z',
        data: { taskId: 'task_1' }
      }
    ];
    const tasks: Task[] = [
      {
        id: 'task_1',
        sessionId: 'ses_steward',
        prompt: '立即梳理当前看板事项',
        status: 'completed',
        createdAt: '2026-12-21T06:00:00.000Z',
        updatedAt: '2026-12-21T06:00:03.000Z'
      }
    ];

    const turns = buildStewardTurns(events, tasks, new Map([['task_1', 1240]]));
    expect(turns).toHaveLength(1);
    const turn: TraceTurn = turns[0]!;
    expect(turn.thinking).toBe('先核对 **事项 A** 的交付物状态。');
    expect(turn.answer).not.toContain('GOAL_COMPLETE');
    expect(turn.directiveRaw).toContain('"ws_1"');

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(StewardTraceTurnItem, {
          turn,
          index: 0,
          sessionId: 'ses_steward',
          running: false
        })
      )
    );

    // 真实 Markdown 结构化元素（不再是裸文本 whitespace-pre-wrap）
    expect(html).toContain('data-testid="steward-trace-answer"');
    expect(html).toContain('ui-steward-markdown');
    expect(html).toContain('<h3');
    expect(html).toContain('二、可收尾事项');
    expect(html).toContain('<strong>Issue #133</strong>');
    expect(html).toContain('<ul');
    expect(html).toContain('<li');
    expect(html).toContain('<code');
    expect(html).toContain('StewardInspector.tsx');
    expect(html).toContain('<table');

    // 内部标记彻底消失，不会暴露在用户可见 DOM 中
    expect(html).not.toContain('GOAL_COMPLETE');
    expect(html).not.toContain('THINK_INTERNAL');

    // 结构化更新指令默认折叠（无 open 属性）
    const dirMatch = /<details[^>]*data-testid="steward-trace-directive"[^>]*>/.exec(html);
    expect(dirMatch).not.toBeNull();
    expect(dirMatch![0]).not.toMatch(/\bopen(?:=|\s|>)/);
  });
});
