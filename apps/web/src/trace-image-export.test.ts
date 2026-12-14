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
  buildTraceShareEntries,
  collectSelectableTraceItems,
  computeDefaultSelectionForTurn,
  filterTraceSectionsForExport,
  formatTraceImageFilename,
  includeActivitiesForSelectedTurns,
  makeBlockRedactionKey,
  resolveAnchorTurnIdFromSelection,
  sectionSelectionId,
  selectOnlyMessageIds,
  splitMarkdownIntoMaskableBlocks,
  toggleMaskedBlockKey,
  toggleSelectionId,
  toggleTurnSelection
} from './trace-image-export-model';
import { TraceShareCard } from './TraceShareCard';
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
});
