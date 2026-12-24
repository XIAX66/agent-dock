import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Session, Task } from './api';
import { I18nProvider, resetLocaleForTest } from './i18n';
import { buildTimeline, buildTimelineSections, groupTimelineSections, type TimelineEvent } from './timeline';
import {
  CLIENT_REDACTED_IP,
  CLIENT_REDACTED_PATH,
  CLIENT_REDACTED_PRIVATE_KEY,
  CLIENT_REDACTED_VALUE,
  redactTraceImageText
} from './trace-export-model';
import {
  addSelectionIds,
  assessShareCardExportComplexity,
  buildTraceShareEntries,
  clearTraceImageExportCachesForTest,
  collectSelectableTraceItems,
  computeDefaultSelectionForTurn,
  computeVirtualListRange,
  countSelectedInItems,
  countVisibleMaskedBlocks,
  extractItemIdFromRedactionKey,
  filterSelectableTraceItems,
  filterTraceSectionsForExport,
  formatTraceImageFilename,
  groupMaskedKeysByEntry,
  includeActivitiesForSelectedTurns,
  makeActivityStepRedactionKey,
  makeBlockRedactionKey,
  parseEntryMaskedSignature,
  removeSelectionIds,
  resolveAnchorTurnIdFromSelection,
  sectionSelectionId,
  selectOnlyMessageIds,
  splitMarkdownIntoMaskableBlocks,
  toggleMaskedBlockKey,
  toggleSelectionId,
  toggleTurnSelection
} from './trace-image-export-model';
import {
  ShareActivityCard,
  ShareCardEntryItem,
  ShareMarkdownBlockRow,
  ShareMarkdownBlocks,
  ShareMarkdownListItemRow,
  TraceShareCard
} from './TraceShareCard';
import { TraceImageExportDialog } from './TraceImageExportDialog';

const CJK_RE = /[\u4e00-\u9fff]/;
const here = dirname(fileURLToPath(import.meta.url));

const sampleSession: Session = {
  id: 'ses_share_1',
  agentId: 'codex',
  state: 'idle',
  cwd: '/Users/alice/workspace/secret-repo',
  title: 'Architecture Review & SQL Tuning',
  model: 'gpt-5',
  runId: 'run_1',
  createdAt: '2026-12-09T08:00:00.000Z',
  updatedAt: '2026-12-09T08:15:00.000Z'
};

const sampleTasks: Task[] = [
  {
    id: 'task_1',
    sessionId: 'ses_share_1',
    prompt: 'Check /Users/alice/workspace/secret-repo/.env and host 192.168.1.42',
    status: 'completed',
    createdAt: '2026-12-09T08:01:00.000Z',
    updatedAt: '2026-12-09T08:02:00.000Z'
  },
  {
    id: 'task_2',
    sessionId: 'ses_share_1',
    prompt: 'Summarize the rollout plan with math and diagram',
    status: 'completed',
    createdAt: '2026-12-09T08:05:00.000Z',
    updatedAt: '2026-12-09T08:06:00.000Z'
  }
];

const sampleEvents: TimelineEvent[] = [
  {
    id: 'ev_u1',
    sequence: 1,
    type: 'text',
    timestamp: '2026-12-09T08:01:00.000Z',
    data: { role: 'user', taskId: 'task_1', text: 'Check /Users/alice/workspace/secret-repo/.env and host 192.168.1.42' }
  },
  {
    id: 'ev_t1',
    sequence: 2,
    type: 'tool_call',
    timestamp: '2026-12-09T08:01:10.000Z',
    data: {
      toolCallId: 'tc_1',
      name: 'terminal',
      status: 'completed',
      startedAt: '2026-12-09T08:01:10.000Z',
      completedAt: '2026-12-09T08:01:14.000Z',
      input: { command: 'cat /Users/alice/workspace/secret-repo/.env' },
      output: 'OPENAI_API_KEY=sk-proj-1234567890abcdef12345678\nHOST=192.168.1.42'
    }
  },
  {
    id: 'ev_a1',
    sequence: 3,
    type: 'text',
    timestamp: '2026-12-09T08:02:00.000Z',
    data: {
      role: 'assistant',
      text: [
        '## Findings',
        '',
        'Sensitive config paragraph with Bearer sk-ant-abcdef1234567890123456 and /Users/alice/secret.env.',
        '',
        '- Verified endpoint `https://user:pass@api.internal/v1?token=secret999`',
        '- Latency improved by 42% with `input_tokens=1024`',
        '',
        '```ts',
        'const url = "http://10.0.0.15:8080/health";',
        '```'
      ].join('\n')
    }
  },
  {
    id: 'ev_u2',
    sequence: 4,
    type: 'text',
    timestamp: '2026-12-09T08:05:00.000Z',
    data: { role: 'user', taskId: 'task_2', text: 'Summarize the rollout plan with math and diagram' }
  },
  {
    id: 'ev_a2',
    sequence: 5,
    type: 'text',
    timestamp: '2026-12-09T08:06:00.000Z',
    data: {
      role: 'assistant',
      text: [
        'Here is the rollout summary:',
        '',
        '| Stage | Target | Status |',
        '| --- | --- | --- |',
        '| Canary | 5% | Ready |',
        '| Global | 100% | Pending |',
        '',
        '$$T(n) = O(n \\log n)$$',
        '',
        '```mermaid',
        'graph LR',
        '  A[Build] --> B[Deploy]',
        '```'
      ].join('\n')
    }
  }
];

function buildSampleTurns() {
  const timeline = buildTimeline(sampleEvents, sampleTasks);
  const sections = buildTimelineSections(timeline, sampleTasks);
  return groupTimelineSections(sections);
}

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
});

describe('trace image auto-redaction (reused rules + local paths & IPs)', () => {
  it('redacts tokens, auth headers, credentialed URLs, private keys, sensitive env vars, local paths, and IPs', () => {
    const raw = [
      'Auth: Authorization: Bearer sk-proj-9xK2abcdef1234567890',
      'Cookie: agentdock_web=secret_cookie_val',
      'ScopedCookie: agentdock_web_a1b2c3d4=scoped_master_val; agentdock_web_session_deadbeef=scoped_session_val',
      'URL: https://admin:hunter2@db.example.com/app?token=abc123&t=xyz987&agentdock_web_a1b2c3d4=qs_scoped_val',
      'Env: LARK_APP_SECRET=cli_secret_9988776655',
      'JSON: {"apiKey": "ghp_1234567890abcdef1234567890"}',
      'Unix: /Users/alice/workspace/agent-dock/.env and /home/bob/config.yml',
      'FileURL: [app.ts](file:///Users/alice/workspace/app.ts#L10-L20)',
      'Win: C:\\Users\\Alice\\Documents\\secrets.txt',
      'IPv4: 192.168.1.42 and 10.0.0.15:8080',
      'IPv6: 2001:db8:85a3::8a2e:370:7334 and fe80::1',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'
    ].join('\n');

    const { text, count, countsByRule } = redactTraceImageText(raw);
    expect(count).toBeGreaterThanOrEqual(11);
    expect(text).not.toContain('sk-proj-9xK2abcdef1234567890');
    expect(text).not.toContain('secret_cookie_val');
    expect(text).not.toContain('scoped_master_val');
    expect(text).not.toContain('scoped_session_val');
    expect(text).not.toContain('qs_scoped_val');
    expect(text).not.toContain('admin:hunter2');
    expect(text).not.toContain('abc123');
    expect(text).not.toContain('xyz987');
    expect(text).not.toContain('cli_secret_9988776655');
    expect(text).not.toContain('ghp_1234567890abcdef1234567890');
    expect(text).not.toContain('/Users/alice');
    expect(text).not.toContain('/home/bob');
    expect(text).not.toContain('C:\\Users\\Alice');
    expect(text).not.toContain('192.168.1.42');
    expect(text).not.toContain('10.0.0.15');
    expect(text).not.toContain('2001:db8:85a3::8a2e:370:7334');
    expect(text).not.toContain('fe80::1');
    expect(text).not.toContain('MIIEpAIBAAKCAQEA');

    expect(text).toContain(CLIENT_REDACTED_VALUE);
    expect(text).toContain(CLIENT_REDACTED_PATH);
    expect(text).toContain(CLIENT_REDACTED_IP);
    expect(text).toContain(CLIENT_REDACTED_PRIVATE_KEY);
    expect(countsByRule.paths).toBeGreaterThanOrEqual(4);
    expect(countsByRule.ips).toBeGreaterThanOrEqual(4);
  });

  it('preserves benign token counts, public URLs, API paths, semver numbers, timestamps, and CSS ::pseudo', () => {
    const benign = [
      'Usage: input_tokens=1500, output_tokens: 420, total_tokens=1920',
      'Repo: https://github.com/coding-ax/agent-dock',
      'Route: /api/sessions/ses_123/events',
      'Version: v1.2.3.4 and 2026.12.09 at 16:39:05',
      'CSS: .item::before and .item::after'
    ].join('\n');

    const { text, count } = redactTraceImageText(benign);
    expect(count).toBe(0);
    expect(text).toBe(benign);
  });

  it('acts as a pass-through when auto-redaction is disabled', () => {
    const raw = 'Path /Users/alice/.env with sk-proj-1234567890abcdef123456 and 192.168.1.1';
    const { text, count } = redactTraceImageText(raw, { enabled: false });
    expect(count).toBe(0);
    expect(text).toBe(raw);
  });
});

describe('trace image selection filtering & multi-select state', () => {
  it('collects selectable items across turns including user prompts, assistant replies, and activity blocks', () => {
    const turns = buildSampleTurns();
    const items = collectSelectableTraceItems(turns, { assistantLabel: 'Codex', locale: 'en-US' });
    expect(items.map(i => i.kind)).toEqual(['user', 'activity', 'assistant', 'user', 'assistant']);
    expect(items.filter(i => i.isMessage)).toHaveLength(4);
    expect(items.filter(i => i.kind === 'activity')).toHaveLength(1);
  });

  it('filters correctly for With Prompt, Reply Only, and Select Multiple with trace detail levels', () => {
    const turns = buildSampleTurns();
    const turn1 = turns[0]!;
    const turn2 = turns[1]!;

    // With Prompt + messages_only omits activity
    const wpMessagesOnly = filterTraceSectionsForExport({
      turns,
      scope: 'with_prompt',
      anchorTurnId: turn1.turnId,
      selectedIds: new Set(),
      traceDetail: 'messages_only'
    });
    expect(wpMessagesOnly.map(s => s.kind)).toEqual(['event', 'event']);

    // With Prompt + compact includes activity block
    const wpCompact = filterTraceSectionsForExport({
      turns,
      scope: 'with_prompt',
      anchorTurnId: turn1.turnId,
      selectedIds: new Set(),
      traceDetail: 'compact'
    });
    expect(wpCompact.map(s => s.kind)).toEqual(['event', 'activity', 'event']);

    // Reply Only returns strictly assistant final reply
    const replyOnly = filterTraceSectionsForExport({
      turns,
      scope: 'reply_only',
      anchorTurnId: turn1.turnId,
      selectedIds: new Set(),
      traceDetail: 'expanded'
    });
    expect(replyOnly).toHaveLength(1);
    expect(replyOnly[0]!.kind).toBe('event');
    if (replyOnly[0]!.kind === 'event') {
      expect(replyOnly[0]!.event.id).toBe('ev_a1');
    }

    // Multiple preserves chronological order across turns and supports arbitrary activity + reply cherry-picking
    const items = collectSelectableTraceItems(turns, { locale: 'en-US' });
    const activityItem = items.find(i => i.kind === 'activity')!;
    const secondReply = items.find(i => i.turnId === turn2.turnId && i.kind === 'assistant')!;
    const picked = new Set([secondReply.id, activityItem.id]);

    const multiWithTrace = filterTraceSectionsForExport({
      turns,
      scope: 'multiple',
      selectedIds: picked,
      traceDetail: 'compact'
    });
    expect(multiWithTrace.map(sectionSelectionId)).toEqual([activityItem.id, secondReply.id]);

    const multiMessagesOnly = filterTraceSectionsForExport({
      turns,
      scope: 'multiple',
      selectedIds: picked,
      traceDetail: 'messages_only'
    });
    expect(multiMessagesOnly.map(sectionSelectionId)).toEqual([secondReply.id]);
  });

  it('handles selection toggles, turn toggles, message-only preset, and filename formatting', () => {
    const turns = buildSampleTurns();
    const items = collectSelectableTraceItems(turns, { locale: 'en-US' });
    const turn1Items = items.filter(item => item.turnId === turns[0]!.turnId);

    let selected = new Set<string>();
    selected = toggleSelectionId(selected, items[0]!.id);
    expect(selected.has(items[0]!.id)).toBe(true);
    selected = toggleSelectionId(selected, items[0]!.id);
    expect(selected.size).toBe(0);

    selected = toggleTurnSelection(selected, turn1Items);
    expect(selected.size).toBe(turn1Items.length);
    selected = toggleTurnSelection(selected, turn1Items);
    expect(selected.size).toBe(0);

    const msgsOnly = selectOnlyMessageIds(items);
    expect(msgsOnly.size).toBe(4);
    expect(items.some(i => i.kind === 'activity' && msgsOnly.has(i.id))).toBe(false);

    const defaults = computeDefaultSelectionForTurn(turns, turns[0]!.turnId, 'reply_only');
    expect(defaults).toEqual(['event:ev_a1']);

    // Anchor turn resolution preserves the turn selected by the user rather than jumping to the last turn
    expect(resolveAnchorTurnIdFromSelection(turns, new Set(['event:ev_u1', 'event:ev_a1']))).toBe(turns[0]!.turnId);
    expect(resolveAnchorTurnIdFromSelection(turns, new Set(['event:ev_a2']))).toBe(turns[1]!.turnId);
    expect(resolveAnchorTurnIdFromSelection(turns, new Set())).toBe(turns[1]!.turnId);

    // Enabling trace detail in custom mode auto-includes activity blocks for selected turns
    const activityItem = items.find(i => i.kind === 'activity')!;
    const withActivities = includeActivitiesForSelectedTurns(items, new Set(['event:ev_u1', 'event:ev_a1']));
    expect(withActivities.has(activityItem.id)).toBe(true);
    expect(withActivities.has('event:ev_u1')).toBe(true);
    expect(withActivities.has('event:ev_a1')).toBe(true);

    // Turns without activity remain untouched
    const noActivityTurn = includeActivitiesForSelectedTurns(items, new Set(['event:ev_u2', 'event:ev_a2']));
    expect(noActivityTurn.has(activityItem.id)).toBe(false);

    const filename = formatTraceImageFilename('Architecture Review & SQL!', new Date(2026, 11, 9, 10, 20, 30));
    expect(filename).toBe('agent-dock-trace-architecture-review-sql-20261209-102030.png');
  });
});

describe('markdown block splitter & manual click-to-mask state', () => {
  it('splits headings, paragraphs, lists (per item + tasks), code fences, tables, math, and callouts without breaking fences', () => {
    const md = [
      '# Title',
      '',
      'Intro paragraph line 1\nline 2',
      '',
      '- [x] Completed task',
      '- [ ] Pending task',
      '',
      '```ts',
      '// Blank line inside fence should stay atomic',
      '',
      '- Not a list item',
      '```',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '$$',
      'a^2 + b^2 = c^2',
      '$$',
      '',
      '> [!TIP]',
      '> Helpful callout'
    ].join('\n');

    const blocks = splitMarkdownIntoMaskableBlocks(md);
    expect(blocks.map(b => (b.kind === 'list' ? 'list' : b.blockType))).toEqual([
      'heading',
      'paragraph',
      'list',
      'code',
      'table',
      'math',
      'blockquote'
    ]);

    const listUnit = blocks[2]!;
    expect(listUnit.kind).toBe('list');
    if (listUnit.kind === 'list') {
      expect(listUnit.items).toHaveLength(2);
      expect(listUnit.items[0]!.taskChecked).toBe(true);
      expect(listUnit.items[0]!.markdown).toBe('Completed task');
      expect(listUnit.items[1]!.taskChecked).toBe(false);
    }

    const codeUnit = blocks[3]!;
    expect(codeUnit.kind).toBe('block');
    if (codeUnit.kind === 'block') {
      expect(codeUnit.markdown).toContain('- Not a list item');
    }
  });

  it('toggles manual block redaction keys cleanly and removes sensitive text from rendered card DOM', () => {
    const turns = buildSampleTurns();
    const sections = filterTraceSectionsForExport({
      turns,
      scope: 'with_prompt',
      anchorTurnId: turns[0]!.turnId,
      selectedIds: new Set(),
      traceDetail: 'expanded'
    });
    const { entries, autoRedactionCount } = buildTraceShareEntries({
      sections,
      assistantLabel: 'Codex',
      autoRedact: true,
      traceDetail: 'expanded',
      locale: 'en-US'
    });

    expect(autoRedactionCount).toBeGreaterThan(0);
    const assistantEntry = entries.find(e => e.role === 'assistant')!;
    const sensitiveBlockKey = makeBlockRedactionKey(assistantEntry.id, 1);

    let masked = new Set<string>();
    masked = toggleMaskedBlockKey(masked, sensitiveBlockKey);
    expect(masked.has(sensitiveBlockKey)).toBe(true);

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(TraceShareCard, {
          sessionId: sampleSession.id,
          sessionTitle: sampleSession.title!,
          agentId: sampleSession.agentId,
          agentName: 'Codex',
          modelLabel: 'gpt-5',
          entries,
          cardTheme: 'dark',
          showTopicEyebrow: true,
          hideSenderAndTime: true,
          showFooterAndQr: true,
          maskedBlockKeys: masked
        })
      )
    );

    // Manually masked paragraph text MUST NOT exist anywhere in DOM!
    expect(html).not.toContain('Sensitive config paragraph');
    expect(html).toContain('data-redacted-block="true"');
    expect(html).toContain(`data-block-key="${sensitiveBlockKey}"`);
    expect(html).toContain('data-card-theme="dark"');
    // Anonymized labels & no raw secrets/paths
    expect(html).toContain('User');
    expect(html).toContain('Assistant');
    expect(html).not.toContain('/Users/alice');
    expect(html).not.toContain('sk-ant-abcdef');
    expect(html).not.toContain('192.168.1.42');
    // Footer & QR code SVG present
    expect(html).toContain('data-testid="share-card-footer"');
    expect(html).toContain('data-testid="share-card-qr"');
    expect(html).toContain('github.com/coding-ax/agent-dock');

    // Toggle again restores
    masked = toggleMaskedBlockKey(masked, sensitiveBlockKey);
    expect(masked.size).toBe(0);
  });
});

describe('TraceImageExportDialog bilingual UI & theme parity', () => {
  function renderStudio(locale: 'zh-CN' | 'en-US', scope: 'multiple' | 'with_prompt' = 'multiple') {
    resetLocaleForTest(locale, locale);
    const turns = buildSampleTurns();
    return renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale },
        createElement(TraceImageExportDialog, {
          session: sampleSession,
          turns,
          initialScope: scope,
          initialAnchorTurnId: turns[0]!.turnId,
          initialSelectedIds: scope === 'multiple' ? ['event:ev_u1', 'event:ev_a1'] : undefined,
          onPickOnTimeline: () => undefined,
          onClose: () => undefined
        })
      )
    );
  }

  it('renders refined Chinese studio controls, preview hint, and export buttons without blunt copy', () => {
    const html = renderStudio('zh-CN');
    expect(html).toContain('导出对话图片');
    expect(html).toContain('自选内容');
    expect(html).toContain('完整问答');
    expect(html).toContain('助手回复');
    expect(html).toContain('返回对话重新勾选');
    expect(html).toContain('显示顶部标题栏');
    expect(html).toContain('隐藏身份与时间');
    expect(html).toContain('敏感信息自动脱敏');
    expect(html).toContain('显示来源页脚与二维码');
    expect(html).toContain('预览成品图');
    expect(html).toContain('下载 PNG');
    expect(html).toContain('复制图片');
    expect(html).toContain('data-testid="trace-share-card"');
    expect(html).not.toContain('仅回复');
    expect(html).not.toContain('主题眉题');
  });

  it('renders clean English studio with zero CJK leakage', () => {
    const html = renderStudio('en-US');
    expect(html).toContain('Export as Image');
    expect(html).toContain('Custom');
    expect(html).toContain('Full Turn');
    expect(html).toContain('Assistant');
    expect(html).toContain('Reselect in Conversation');
    expect(html).toContain('Show Header');
    expect(html).toContain('Hide Sender &amp; Time');
    expect(html).toContain('Auto-Redact Secrets &amp; Paths');
    expect(html).toContain('Show Footer &amp; QR Code');
    expect(html).toContain('Preview Image');
    expect(html).toContain('Download PNG');
    expect(html).toContain('Copy Image');
    expect(CJK_RE.test(html)).toBe(false);
  });

  it('keeps timeline free of cluttered per-message share buttons and converges on select-first single entry', () => {
    const timelineItems = readFileSync(join(here, 'TimelineItems.tsx'), 'utf8');
    const sessionPane = readFileSync(join(here, 'SessionPane.tsx'), 'utf8');

    // Removed cluttered dual/per-message buttons and unclickable turn hover export button
    expect(timelineItems).not.toContain('message-export-image-btn');
    expect(timelineItems).not.toContain('分享图');
    expect(sessionPane).not.toContain('turn-export-image-btn-');
    expect(sessionPane).not.toContain('turn-export-reply-only-btn-');
    expect(sessionPane).not.toContain('turn-enter-multiselect-btn-');
    expect(sessionPane).not.toContain('turn-select-export-btn-');
    expect(sessionPane).not.toContain("id: 'select-share-image'");

    // Restrained single entry + select-first flow wired cleanly
    expect(sessionPane).toContain('testId="session-export-image-btn"');
    expect(sessionPane).toContain('data-testid="timeline-multi-select-bar"');
    expect(sessionPane).toContain("id: 'export-image'");
  });

  it('renders search filter input in share-multiselect-panel across both Chinese and English', () => {
    const zhHtml = renderStudio('zh-CN', 'multiple');
    expect(zhHtml).toContain('data-testid="share-multi-search-input"');
    expect(zhHtml).toContain('搜索正文、工具或 #轮次');
    expect(zhHtml).toContain('data-testid="share-multiselect-virtual-list"');

    const enHtml = renderStudio('en-US', 'multiple');
    expect(enHtml).toContain('data-testid="share-multi-search-input"');
    expect(enHtml).toContain('Search text, tools, or #turn');
    expect(enHtml).toContain('data-testid="share-multiselect-virtual-list"');
    expect(CJK_RE.test(enHtml)).toBe(false);
  });
});

function buildLongConversationTurns(turnCount: number) {
  const tasks: Task[] = [];
  const events: TimelineEvent[] = [];
  let seq = 1;
  for (let i = 0; i < turnCount; i++) {
    const num = i + 1;
    const baseMs = Date.UTC(2026, 11, 9, 8, 0, 0) + i * 60_000;
    const taskId = `long_task_${num}`;
    tasks.push({
      id: taskId,
      sessionId: sampleSession.id,
      prompt: `Turn ${num} prompt about topic_${num}`,
      status: 'completed',
      createdAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs + 30_000).toISOString()
    });
    events.push({
      id: `long_u_${num}`,
      sequence: seq++,
      type: 'text',
      timestamp: new Date(baseMs).toISOString(),
      data: {
        role: 'user',
        taskId,
        text: `Turn ${num} prompt: ${'prefix '.repeat(16)}deep_body_keyword_${num} at end`
      }
    });
    events.push({
      id: `long_t_${num}`,
      sequence: seq++,
      type: 'tool_call',
      timestamp: new Date(baseMs + 5_000).toISOString(),
      data: {
        toolCallId: `long_tc_${num}`,
        name: num % 2 === 0 ? 'read_file' : 'terminal',
        status: 'completed',
        startedAt: new Date(baseMs + 5_000).toISOString(),
        completedAt: new Date(baseMs + 8_000).toISOString(),
        input: num % 2 === 0
          ? { path: `/Users/alice/workspace/file_${num}.ts` }
          : { command: `pnpm test --filter suite_${num}` },
        output: `ok suite_${num}`
      }
    });
    events.push({
      id: `long_a_${num}`,
      sequence: seq++,
      type: 'text',
      timestamp: new Date(baseMs + 20_000).toISOString(),
      data: {
        role: 'assistant',
        text: [
          `### Summary ${num}`,
          '',
          `Assistant explanation for **marker_${num}** with /Users/alice/repo/f${num}.ts.`,
          '',
          `- Bullet item A for ${num}`,
          `- Bullet item B for ${num}`
        ].join('\n')
      }
    });
  }
  const timeline = buildTimeline(events, tasks);
  const sections = buildTimelineSections(timeline, tasks);
  return groupTimelineSections(sections);
}

describe('Issue #111: virtual scrolling, search filtering, entry-level caching, memo isolation & raster offloading', () => {
  afterEach(() => {
    clearTraceImageExportCachesForTest();
  });

  it('computes bounded virtual list windows and clamps overscrolled offsets when filtered lists shrink', () => {
    expect(computeVirtualListRange({
      totalCount: 0,
      scrollTop: 0,
      viewportHeight: 172,
      itemHeight: 48
    })).toEqual({ startIndex: 0, endIndex: 0, offsetTop: 0, totalHeight: 0 });

    const topWindow = computeVirtualListRange({
      totalCount: 200,
      scrollTop: 0,
      viewportHeight: 172,
      itemHeight: 48,
      overscan: 4
    });
    expect(topWindow.startIndex).toBe(0);
    expect(topWindow.endIndex).toBe(8);
    expect(topWindow.offsetTop).toBe(0);
    expect(topWindow.totalHeight).toBe(9_600);

    const midWindow = computeVirtualListRange({
      totalCount: 200,
      scrollTop: 4_800,
      viewportHeight: 172,
      itemHeight: 48,
      overscan: 4
    });
    expect(midWindow.startIndex).toBe(96);
    expect(midWindow.endIndex).toBe(108);
    expect(midWindow.offsetTop).toBe(96 * 48);

    // Shrinking list from 200 items down to 5 items while scrollTop was 4800 must clamp cleanly
    const shrunkWindow = computeVirtualListRange({
      totalCount: 5,
      scrollTop: 4_800,
      viewportHeight: 172,
      itemHeight: 48,
      overscan: 4
    });
    expect(shrunkWindow.startIndex).toBe(0);
    expect(shrunkWindow.endIndex).toBe(5);
    expect(shrunkWindow.offsetTop).toBe(0);
    expect(shrunkWindow.totalHeight).toBe(240);
  });

  it('mounts only a small virtualized slice of checkbox items in TraceImageExportDialog for a 60-turn conversation', () => {
    const longTurns = buildLongConversationTurns(60);
    const allItems = collectSelectableTraceItems(longTurns, { assistantLabel: 'Codex', locale: 'zh-CN' });
    expect(allItems.length).toBe(180);

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(TraceImageExportDialog, {
          session: sampleSession,
          turns: longTurns,
          initialScope: 'multiple',
          initialSelectedIds: ['event:long_u_1', 'event:long_a_1'],
          onClose: () => undefined
        })
      )
    );

    expect(html).toContain('data-total-count="180"');
    const renderedMatch = /data-rendered-count="(\d+)"/.exec(html);
    expect(renderedMatch).not.toBeNull();
    const renderedCount = Number.parseInt(renderedMatch![1]!, 10);
    expect(renderedCount).toBeGreaterThan(0);
    expect(renderedCount).toBeLessThanOrEqual(12);

    const checkboxMatches = html.match(/role="checkbox"/g) ?? [];
    expect(checkboxMatches.length).toBe(renderedCount);
  });

  it('filters selectable items by full body, tool name/command, label, #turnIndex, bare number, and preserves existing selection on matched batch actions', () => {
    const longTurns = buildLongConversationTurns(15);
    const items = collectSelectableTraceItems(longTurns, { assistantLabel: 'Codex', locale: 'en-US' });

    // 1. Deep body keyword beyond 84-char preview truncation
    const deepHits = filterSelectableTraceItems(items, 'deep_body_keyword_12');
    expect(deepHits.map(i => i.id)).toEqual(['event:long_u_12']);

    // 2. Markdown-stripped bold keyword in assistant body
    const markerHits = filterSelectableTraceItems(items, 'MARKER_7');
    expect(markerHits.map(i => i.id)).toEqual(['event:long_a_7']);

    // 3. Tool name / command inside activity block
    const toolHits = filterSelectableTraceItems(items, 'suite_9');
    expect(toolHits).toHaveLength(1);
    expect(toolHits[0]!.kind).toBe('activity');
    expect(toolHits[0]!.turnIndex).toBe(8);

    const readFileHits = filterSelectableTraceItems(items, 'read_file file_4.ts');
    expect(readFileHits).toHaveLength(1);
    expect(readFileHits[0]!.kind).toBe('activity');
    expect(readFileHits[0]!.turnIndex).toBe(3);

    // 4. Exact #turnIndex (#3 must match turn #3 only and NOT turn #13!)
    const hashTurn3 = filterSelectableTraceItems(items, '#3');
    expect(hashTurn3.length).toBe(3);
    expect(hashTurn3.every(i => i.turnIndex === 2)).toBe(true);

    // 5. Combined #turnIndex + keyword (#3 terminal)
    const hashTurn3Tool = filterSelectableTraceItems(items, '#3 terminal');
    expect(hashTurn3Tool).toHaveLength(1);
    expect(hashTurn3Tool[0]!.kind).toBe('activity');
    expect(hashTurn3Tool[0]!.turnIndex).toBe(2);

    // 6. Bare turn number ("3") matches turn #3 and items mentioning 3
    const bare3 = filterSelectableTraceItems(items, '3');
    expect(bare3.some(i => i.turnIndex === 2 && i.kind === 'user')).toBe(true);
    expect(bare3.some(i => i.turnIndex === 2 && i.kind === 'activity')).toBe(true);

    // 7. Preserving existing selectedIds when filtering and applying select/deselect matched
    const existingSelected = new Set<string>(['event:long_u_1', 'event:long_a_1']);
    const afterSelectMatched = addSelectionIds(existingSelected, hashTurn3.map(i => i.id));
    expect(afterSelectMatched.has('event:long_u_1')).toBe(true);
    expect(afterSelectMatched.has('event:long_a_1')).toBe(true);
    expect(countSelectedInItems(hashTurn3, afterSelectMatched)).toBe(3);
    expect(afterSelectMatched.size).toBe(5);

    const afterDeselectMatched = removeSelectionIds(afterSelectMatched, hashTurn3.map(i => i.id));
    expect(afterDeselectMatched.has('event:long_u_1')).toBe(true);
    expect(afterDeselectMatched.has('event:long_a_1')).toBe(true);
    expect(countSelectedInItems(hashTurn3, afterDeselectMatched)).toBe(0);
    expect(afterDeselectMatched.size).toBe(2);
  });

  it('caches splitMarkdownIntoMaskableBlocks and buildTraceShareEntries per section with stable references and invalidates on content mutation', () => {
    clearTraceImageExportCachesForTest();
    const md = '# Heading\n\nParagraph text\n\n- item 1\n- item 2';
    const blocks1 = splitMarkdownIntoMaskableBlocks(md);
    const blocks2 = splitMarkdownIntoMaskableBlocks(md);
    expect(blocks1).toBe(blocks2);

    const turns = buildSampleTurns();
    const allItems = collectSelectableTraceItems(turns, { assistantLabel: 'Codex', locale: 'en-US' });
    const allItemsSecond = collectSelectableTraceItems(turns, { assistantLabel: 'Codex', locale: 'en-US' });
    // Unchanged sections reuse exact SelectableTraceItem references
    expect(allItemsSecond[0]).toBe(allItems[0]);
    expect(allItemsSecond[1]).toBe(allItems[1]);

    const firstSections = filterTraceSectionsForExport({
      turns,
      scope: 'multiple',
      selectedIds: new Set(['event:ev_u1', 'event:ev_a1']),
      traceDetail: 'expanded'
    });
    const res1 = buildTraceShareEntries({
      sections: firstSections,
      assistantLabel: 'Codex',
      autoRedact: true,
      traceDetail: 'expanded',
      locale: 'en-US'
    });

    // Adding one more selected item should reuse the EXACT same entry references for ev_u1 and ev_a1
    const expandedSections = filterTraceSectionsForExport({
      turns,
      scope: 'multiple',
      selectedIds: new Set(['event:ev_u1', 'event:ev_a1', 'event:ev_a2']),
      traceDetail: 'expanded'
    });
    const res2 = buildTraceShareEntries({
      sections: expandedSections,
      assistantLabel: 'Codex',
      autoRedact: true,
      traceDetail: 'expanded',
      locale: 'en-US'
    });

    expect(res2.entries).toHaveLength(3);
    expect(res2.entries[0]).toBe(res1.entries[0]);
    expect(res2.entries[1]).toBe(res1.entries[1]);
    expect(res2.entries[1]!.blocks).toBe(res1.entries[1]!.blocks);
    expect(res2.autoRedactionCount).toBe(res1.autoRedactionCount);
    expect(res2.countsByRule).toEqual(res1.countsByRule);

    // Switching autoRedact off uses a distinct cache variant without colliding
    const unredacted = buildTraceShareEntries({
      sections: firstSections,
      assistantLabel: 'Codex',
      autoRedact: false,
      traceDetail: 'expanded',
      locale: 'en-US'
    });
    expect(unredacted.autoRedactionCount).toBe(0);
    expect(unredacted.entries[0]).not.toBe(res1.entries[0]);
    expect(unredacted.entries[0]!.markdown).toContain('/Users/alice');

    // In-place event text mutation (e.g. streaming update) must invalidate the section cache
    const mutableSection = firstSections[0]!;
    if (mutableSection.kind === 'event') {
      const originalText = mutableSection.event.data.text;
      mutableSection.event.data.text = 'Updated streamed text without secrets';
      const afterMutate = buildTraceShareEntries({
        sections: [mutableSection],
        assistantLabel: 'Codex',
        autoRedact: true,
        traceDetail: 'expanded',
        locale: 'en-US'
      });
      expect(afterMutate.entries[0]).not.toBe(res1.entries[0]);
      expect(afterMutate.entries[0]!.markdown).toBe('Updated streamed text without secrets');
      expect(afterMutate.autoRedactionCount).toBe(0);
      mutableSection.event.data.text = originalText;
    }
  });

  it('isolates per-entry masking signatures and memoizes TraceShareCard entry and block components', () => {
    const reactMemoSymbol = Symbol.for('react.memo');
    expect((ShareCardEntryItem as unknown as { $$typeof?: symbol }).$$typeof).toBe(reactMemoSymbol);
    expect((ShareMarkdownBlocks as unknown as { $$typeof?: symbol }).$$typeof).toBe(reactMemoSymbol);
    expect((ShareActivityCard as unknown as { $$typeof?: symbol }).$$typeof).toBe(reactMemoSymbol);
    expect((ShareMarkdownBlockRow as unknown as { $$typeof?: symbol }).$$typeof).toBe(reactMemoSymbol);
    expect((ShareMarkdownListItemRow as unknown as { $$typeof?: symbol }).$$typeof).toBe(reactMemoSymbol);

    const k1 = makeBlockRedactionKey('event:ev_a1', 0);
    const k2 = makeBlockRedactionKey('event:ev_a1', 2, 1);
    const k3 = makeActivityStepRedactionKey('activity:act_1', 'step_0', 0);

    expect(extractItemIdFromRedactionKey(k1)).toBe('event:ev_a1');
    expect(extractItemIdFromRedactionKey(k2)).toBe('event:ev_a1');
    expect(extractItemIdFromRedactionKey(k3)).toBe('activity:act_1');

    const beforeMask = new Set<string>([k1]);
    const beforeMap = groupMaskedKeysByEntry(beforeMask);
    // Toggle a mask on activity:act_1; event:ev_a1 and untouched event:ev_a2 keep identical primitive signatures
    const afterMask = toggleMaskedBlockKey(beforeMask, k3);
    const afterMap = groupMaskedKeysByEntry(afterMask);

    expect(Object.is(beforeMap.get('event:ev_a1') ?? '', afterMap.get('event:ev_a1') ?? '')).toBe(true);
    expect(Object.is(beforeMap.get('event:ev_a2') ?? '', afterMap.get('event:ev_a2') ?? '')).toBe(true);
    expect(beforeMap.get('activity:act_1') ?? '').toBe('');
    expect(afterMap.get('activity:act_1')).toBe(k3);

    const parsed = parseEntryMaskedSignature(afterMap.get('activity:act_1') ?? '');
    expect(parsed.has(k3)).toBe(true);
    expect(parsed.size).toBe(1);
    expect(countVisibleMaskedBlocks(afterMask, new Set(['event:ev_a1']))).toBe(1);
    expect(countVisibleMaskedBlocks(afterMask, new Set(['event:ev_a1', 'activity:act_1']))).toBe(2);

    // Source guard: TraceShareCard passes per-entry maskedSignature strings, never global maskedBlockKeys Set
    const shareCardSrc = readFileSync(join(here, 'TraceShareCard.tsx'), 'utf8');
    expect(shareCardSrc).toContain('groupMaskedKeysByEntry(maskedBlockKeys)');
    expect(shareCardSrc).toContain('maskedSignature={maskedSignatureByEntry.get(entry.id) ?? \'\'}');
    expect(shareCardSrc).not.toContain('maskedBlockKeys={maskedBlockKeys}');
  });

  it('assesses large and ultra-tall selections and renders localized performance notices in TraceImageExportDialog', () => {
    const shortTurns = buildSampleTurns();
    const shortSections = filterTraceSectionsForExport({
      turns: shortTurns,
      scope: 'with_prompt',
      anchorTurnId: shortTurns[0]!.turnId,
      selectedIds: new Set(),
      traceDetail: 'messages_only'
    });
    const shortEntries = buildTraceShareEntries({
      sections: shortSections,
      assistantLabel: 'Codex',
      autoRedact: true,
      traceDetail: 'messages_only',
      locale: 'en-US'
    }).entries;

    const shortPlan = assessShareCardExportComplexity(shortEntries);
    expect(shortPlan.isLargeSelection).toBe(false);
    expect(shortPlan.isUltraTall).toBe(false);
    expect(shortPlan.recommendedPreviewScale).toBe(2);
    expect(shortPlan.recommendedExportScale).toBe(2);
    expect(shortPlan.autoRefreshPreview).toBe(true);

    // Tall measured canvas triggers large selection & ultra-tall export scale clamping
    const ultraTallPlan = assessShareCardExportComplexity(shortEntries, 10_000);
    expect(ultraTallPlan.isLargeSelection).toBe(true);
    expect(ultraTallPlan.isUltraTall).toBe(true);
    expect(ultraTallPlan.recommendedPreviewScale).toBe(1);
    expect(ultraTallPlan.recommendedExportScale).toBe(1.63);
    expect(ultraTallPlan.autoRefreshPreview).toBe(false);

    // 10-turn large (non-ultra-tall) selection renders @1x preview / @2x PNG notice in both zh-CN and en-US
    const longTurns = buildLongConversationTurns(10);
    const allItems = collectSelectableTraceItems(longTurns, { assistantLabel: 'Codex', locale: 'zh-CN' });
    const selectedIds = allItems.filter(i => i.isMessage).map(i => i.id);

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(TraceImageExportDialog, {
          session: sampleSession,
          turns: longTurns,
          initialScope: 'multiple',
          initialSelectedIds: selectedIds,
          onClose: () => undefined
        })
      )
    );
    expect(zhHtml).toContain('data-testid="share-large-selection-notice"');
    expect(zhHtml).toContain('720px · @1x 预览 / @2x PNG');

    resetLocaleForTest('en-US', 'en-US');
    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(TraceImageExportDialog, {
          session: sampleSession,
          turns: longTurns,
          initialScope: 'multiple',
          initialSelectedIds: selectedIds,
          onClose: () => undefined
        })
      )
    );
    expect(enHtml).toContain('data-testid="share-large-selection-notice"');
    expect(enHtml).toContain('@1x preview / @2x PNG');
    expect(CJK_RE.test(enHtml)).toBe(false);

    // 25-turn ultra-tall selection renders ultra-tall canvas notice with clamped export scale
    const ultraTurns = buildLongConversationTurns(25);
    const ultraItems = collectSelectableTraceItems(ultraTurns, { assistantLabel: 'Codex', locale: 'en-US' });
    const ultraSelectedIds = ultraItems.filter(i => i.isMessage).map(i => i.id);
    const ultraHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(TraceImageExportDialog, {
          session: sampleSession,
          turns: ultraTurns,
          initialScope: 'multiple',
          initialSelectedIds: ultraSelectedIds,
          onClose: () => undefined
        })
      )
    );
    expect(ultraHtml).toContain('data-testid="share-large-selection-notice"');
    expect(ultraHtml).toContain('Very tall canvas');
    expect(CJK_RE.test(ultraHtml)).toBe(false);
  });

  it('Issue #180: renders multi-tier width presets, custom width input, dynamic spec badge, and wide-table fit suggestion', () => {
    const wideTableTurns = buildLongConversationTurns(1);
    // Inject a 9-column wide Markdown table into the assistant reply
    const firstTurn = wideTableTurns[0]!;
    const assistantSec = firstTurn.sections.find(s => s.kind === 'event' && s.event.data.role === 'assistant');
    if (assistantSec && assistantSec.kind === 'event') {
      assistantSec.event.data.text = [
        '### 新加坡核心服务压测汇总',
        '',
        '| 服务模块 | 区域 | 协议 | P50 | P99 | 错误率 | QPS | 源码路径 | 备注说明 |',
        '| :--- | :--- | :--- | ---: | ---: | ---: | ---: | :--- | :--- |',
        '| gateway-sg | ap-southeast-1 | HTTP/3 | 12ms | 68ms | 0.01% | 48k | `apps/web/src/context-menu/table-export.ts` | 启用自适应连接池预热与熔断保护，避免尾延迟抖动 |'
      ].join('\n');
    }

    resetLocaleForTest('zh-CN', 'zh-CN');
    const zhWide = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(TraceImageExportDialog, {
          session: sampleSession,
          turns: wideTableTurns,
          initialScope: 'reply_only',
          initialWidthPx: 960,
          onClose: () => undefined
        })
      )
    );
    expect(zhWide).toContain('data-testid="share-width-control"');
    expect(zhWide).toContain('data-testid="share-width-preset-compact"');
    expect(zhWide).toContain('data-testid="share-width-preset-standard"');
    expect(zhWide).toContain('data-testid="share-width-preset-wide"');
    expect(zhWide).toContain('data-testid="share-width-preset-ultrawide"');
    expect(zhWide).toContain('data-testid="share-width-custom-input"');
    expect(zhWide).toContain('data-card-width="960"');
    expect(zhWide).toContain('data-card-width-tier="wide"');
    expect(zhWide).toContain('width:960px');
    expect(zhWide).toContain('960px · @2x PNG');
    expect(zhWide).toContain('data-testid="share-width-fit-table-btn"');

    // Custom width (1440px) updates card width and spec badge
    resetLocaleForTest('en-US', 'en-US');
    const enCustom = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(TraceImageExportDialog, {
          session: sampleSession,
          turns: wideTableTurns,
          initialScope: 'reply_only',
          initialWidthPx: 1440,
          onClose: () => undefined
        })
      )
    );
    expect(enCustom).toContain('data-card-width="1440"');
    expect(enCustom).toContain('data-card-width-tier="ultrawide"');
    expect(enCustom).toContain('width:1440px');
    expect(enCustom).toContain('1440px · @2x PNG');
    // Check zero CJK leakage in UI chrome (note: sample assistant reply itself has Chinese test payload, so test UI chrome on English-only turns below)
    const englishOnlyTurns = buildLongConversationTurns(1);
    const enChrome = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(TraceImageExportDialog, {
          session: sampleSession,
          turns: englishOnlyTurns,
          initialScope: 'reply_only',
          initialWidthPx: 1280,
          onClose: () => undefined
        })
      )
    );
    expect(enChrome).toContain('Image Width');
    expect(enChrome).toContain('1280px · @2x PNG');
    expect(CJK_RE.test(enChrome)).toBe(false);

    // assessShareCardExportComplexity accounts for cardWidthPx
    const widePlan = assessShareCardExportComplexity([], undefined, 1280);
    expect(widePlan.cardWidthPx).toBe(1280);
    expect(widePlan.longestSidePx).toBeGreaterThanOrEqual(1280);
  });
});
