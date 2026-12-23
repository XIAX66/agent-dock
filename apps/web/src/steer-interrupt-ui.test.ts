import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { resolveActiveSteeringTaskId } from './composer-utils';
import { buildTimeline, eventRenderSignature, type OptimisticMessage, type QueuedTask } from './timeline';

// ComposerEditor 依赖浏览器 DOM / Milkdown，SSR 渲染测试中用轻量占位替代并捕获 onKeydown。
let latestEditorOnKeydown: ((event: KeyboardEvent) => boolean) | undefined;
vi.mock('./ComposerEditor', () => ({
  ComposerEditor: (props: { onKeydown?: (event: KeyboardEvent) => boolean }) => {
    latestEditorOnKeydown = props.onKeydown;
    return createElement('div', { 'data-testid': 'composer-editor-mock' });
  }
}));

import { Composer, QueuedTasks } from './Composer';
import { TooltipProvider } from './HoverTooltip';
import { ShellModeContext } from './mobile/shell-mode';
import { TimelineItem } from './TimelineItems';

const noop = () => undefined;

const queued = (id: string, prompt: string): QueuedTask => ({
  id,
  sessionId: 'ses_1',
  prompt,
  status: 'queued',
  createdAt: '2026-01-01T00:00:01.000Z',
  updatedAt: '2026-01-01T00:00:01.000Z'
});

describe('resolveActiveSteeringTaskId', () => {
  const tasks = [queued('t1', '第一条'), queued('t2', '第二条')];

  it('prefers the in-flight steering task id while mutation is pending', () => {
    expect(resolveActiveSteeringTaskId('t1', undefined, tasks)).toBe('t1');
    expect(resolveActiveSteeringTaskId('t1', 't2', tasks)).toBe('t1');
  });

  it('holds the transition state across the brief window until the task leaves the queue', () => {
    expect(resolveActiveSteeringTaskId(undefined, 't1', tasks)).toBe('t1');
    expect(resolveActiveSteeringTaskId(undefined, 't1', [queued('t2', '第二条')])).toBeUndefined();
  });

  it('clears immediately on failure rollback when heldTaskId is reset', () => {
    expect(resolveActiveSteeringTaskId(undefined, undefined, tasks)).toBeUndefined();
  });
});

describe('QueuedTasks immediate-send transition UI', () => {
  const tasks = [queued('t1', '帮我优先修这个 bug'), queued('t2', '顺便看下日志')];

  it('shows immediate spinner + 正在打断… on the steering row and disables concurrent clicks', () => {
    const html = renderToStaticMarkup(createElement(QueuedTasks, {
      tasks,
      steeringTaskId: 't1',
      onCancel: noop,
      onSteer: noop,
      onEdit: noop
    }));

    expect(html).toContain('正在打断当前回复…');
    expect(html).toContain('data-steering=""');
    expect(html).toContain('正在打断…');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('role="status"');
    // 正在插队的行不再显示编辑/取消按钮，避免误触；其他排队行仍被禁用防并发。
    expect(html).not.toContain('aria-label="取消排队：帮我优先修这个 bug"');
    expect(html).toContain('aria-label="取消排队：顺便看下日志"');
    expect(html).toContain('disabled=""');
  });

  it('restores normal clickable state without losing queued messages after failure rollback', () => {
    const html = renderToStaticMarkup(createElement(QueuedTasks, {
      tasks,
      steeringTaskId: undefined,
      onCancel: noop,
      onSteer: noop,
      onEdit: noop
    }));

    expect(html).not.toContain('正在打断…');
    expect(html).not.toContain('data-steering=""');
    expect(html).toContain('帮我优先修这个 bug');
    expect(html).toContain('顺便看下日志');
    expect(html).toContain('>立即发送</button>');
  });
});

describe('Composer interrupt-and-send transition UI', () => {
  const baseProps = {
    sessionId: 'ses_1',
    state: 'thinking',
    value: '',
    references: [],
    sending: false,
    mode: 'queue' as const,
    queuedTasks: [],
    skills: [],
    models: [],
    reasoningEfforts: [],
    context: {},
    advertisedCommands: [],
    modelReadiness: { kind: 'ready' as const },
    switchingModel: false,
    switchingReasoningEffort: false,
    refreshingModels: false,
    onChange: noop,
    onReferencesChange: noop,
    onModeChange: noop,
    onSubmit: noop,
    onInterrupt: noop,
    onCancelQueued: noop,
    onSteerQueued: noop,
    onEditQueued: noop,
    onModelChange: noop,
    onReasoningEffortChange: noop,
    onRefreshModels: noop
  };

  it('shows disabled spinner + 正在打断… instead of falling back to static stop button during interrupt send', () => {
    const html = renderToStaticMarkup(createElement(Composer, {
      ...baseProps,
      sending: true,
      sendingMode: 'interrupt',
      value: ''
    }));

    expect(html).toContain('data-interrupting-send=""');
    expect(html).toContain('aria-label="正在打断并发送"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('正在打断…');
    expect(html).not.toContain('aria-label="中断当前任务"');
  });

  it('restores draft and interrupt mode when interrupt send fails and rolls back', () => {
    const html = renderToStaticMarkup(createElement(Composer, {
      ...baseProps,
      sending: false,
      sendingMode: undefined,
      mode: 'interrupt',
      value: '先停一下，改看这里'
    }));

    expect(html).not.toContain('data-interrupting-send=""');
    expect(html).toContain('发送方式：打断并发送');
    expect(html).toContain('aria-label="发送消息"');
    expect(html).not.toContain('aria-label="发送消息" aria-keyshortcuts="Enter" title="发送消息（Enter 发送，Shift+Enter 换行）" disabled');
  });

  const renderDesktopComposer = (overrides: Partial<Parameters<typeof Composer>[0]> = {}) => {
    latestEditorOnKeydown = undefined;
    return renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          ShellModeContext.Provider,
          { value: 'desktop' },
          createElement(Composer, { ...baseProps, ...overrides })
        )
      )
    );
  };

  const renderPhoneComposer = (overrides: Partial<Parameters<typeof Composer>[0]> = {}) => {
    latestEditorOnKeydown = undefined;
    return renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          ShellModeContext.Provider,
          { value: 'phone' },
          createElement(Composer, { ...baseProps, ...overrides })
        )
      )
    );
  };

  it('shows send button and queue/interrupt mode toggle on desktop when busy with only hasContext (Issue #154)', () => {
    for (const state of ['thinking', 'running_tool', 'waiting_for_permission'] as const) {
      const onSubmit = vi.fn();
      const onInterrupt = vi.fn();
      const html = renderDesktopComposer({
        state,
        value: '',
        references: [],
        hasContext: true,
        mode: 'queue',
        onSubmit,
        onInterrupt
      });

      expect(html).toContain('data-testid="composer-send-mode-toggle"');
      expect(html).toContain('发送方式：排队发送');
      expect(html).toContain('aria-label="发送消息"');
      expect(html).not.toContain('aria-label="发送消息" aria-keyshortcuts="Enter" title="发送消息（Enter 发送，Shift+Enter 换行）" disabled');
      expect(html).not.toContain('aria-label="中断当前任务"');

      // Keyboard Enter path triggers onSubmit('') and never triggers onInterrupt
      expect(latestEditorOnKeydown).toBeTypeOf('function');
      const handled = latestEditorOnKeydown!({ key: 'Enter' } as KeyboardEvent);
      expect(handled).toBe(true);
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith('');
      expect(onInterrupt).not.toHaveBeenCalled();
    }

    // Interrupt mode label is also surfaced when only hasContext is present
    const interruptModeHtml = renderDesktopComposer({
      state: 'thinking',
      value: '',
      references: [],
      hasContext: true,
      mode: 'interrupt'
    });
    expect(interruptModeHtml).toContain('data-testid="composer-send-mode-toggle"');
    expect(interruptModeHtml).toContain('发送方式：打断并发送');
    expect(interruptModeHtml).toContain('aria-label="发送消息"');
    expect(interruptModeHtml).not.toContain('aria-label="中断当前任务"');
  });

  it('also shows queue/interrupt mode toggle on desktop when busy with only file references or paperQuote', () => {
    const refHtml = renderDesktopComposer({
      state: 'thinking',
      value: '',
      references: [{ id: 'file-1', kind: 'file', label: 'README.md', value: 'README.md' }],
      hasContext: false
    });
    expect(refHtml).toContain('data-testid="composer-send-mode-toggle"');
    expect(refHtml).toContain('aria-label="发送消息"');
    expect(refHtml).not.toContain('aria-label="中断当前任务"');

    const paperHtml = renderDesktopComposer({
      state: 'running_tool',
      value: '',
      references: [],
      hasContext: false,
      paperQuote: { paperId: 'p1', title: 'Attention', page: 1, quote: 'Scaled Dot-Product Attention' }
    });
    expect(paperHtml).toContain('data-testid="composer-send-mode-toggle"');
    expect(paperHtml).toContain('aria-label="发送消息"');
    expect(paperHtml).not.toContain('aria-label="中断当前任务"');
  });

  it('shows enabled send button instead of stop button on Phone Shell when busy with only hasContext (Issue #154)', () => {
    for (const state of ['thinking', 'running_tool', 'waiting_for_permission'] as const) {
      const onSubmit = vi.fn();
      const onInterrupt = vi.fn();
      const html = renderPhoneComposer({
        state,
        value: '',
        references: [],
        hasContext: true,
        onSubmit,
        onInterrupt
      });

      expect(html).toContain('data-testid="phone-composer-send-btn"');
      expect(html).not.toMatch(/data-testid="phone-composer-send-btn"[^>]*\bdisabled=""/);
      expect(html).not.toContain('data-testid="phone-composer-stop-btn"');
      expect(html).not.toContain('aria-label="中断当前任务"');

      expect(latestEditorOnKeydown).toBeTypeOf('function');
      const handled = latestEditorOnKeydown!({ key: 'Enter' } as KeyboardEvent);
      expect(handled).toBe(true);
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith('');
      expect(onInterrupt).not.toHaveBeenCalled();
    }
  });

  it('reverts immediately to interrupt button and hides mode toggle on both desktop and mobile when all payload is empty', () => {
    const onSubmit = vi.fn();
    const onInterrupt = vi.fn();
    const desktopEmptyHtml = renderDesktopComposer({
      state: 'thinking',
      value: '',
      references: [],
      hasContext: false,
      paperQuote: undefined,
      onSubmit,
      onInterrupt
    });
    expect(desktopEmptyHtml).toContain('aria-label="中断当前任务"');
    expect(desktopEmptyHtml).not.toContain('aria-label="发送消息"');
    expect(desktopEmptyHtml).not.toContain('data-testid="composer-send-mode-toggle"');

    expect(latestEditorOnKeydown).toBeTypeOf('function');
    latestEditorOnKeydown!({ key: 'Enter' } as KeyboardEvent);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onInterrupt).not.toHaveBeenCalled();

    const phoneEmptyHtml = renderPhoneComposer({
      state: 'thinking',
      value: '',
      references: [],
      hasContext: false,
      paperQuote: undefined
    });
    expect(phoneEmptyHtml).toContain('data-testid="phone-composer-stop-btn"');
    expect(phoneEmptyHtml).toContain('aria-label="中断当前任务"');
    expect(phoneEmptyHtml).not.toContain('data-testid="phone-composer-send-btn"');
  });

  it('never falls back to stop button during starting/interrupting with context or interruptingSend on Phone Shell', () => {
    const desktopStartingHtml = renderDesktopComposer({
      state: 'starting',
      value: '',
      references: [],
      hasContext: true
    });
    expect(desktopStartingHtml).not.toContain('aria-label="中断当前任务"');
    expect(desktopStartingHtml).toContain('aria-label="发送消息"');
    expect(desktopStartingHtml).toMatch(/disabled=""[^>]*aria-label="发送消息"/);

    const phoneInterruptingSendHtml = renderPhoneComposer({
      state: 'thinking',
      sending: true,
      sendingMode: 'interrupt',
      value: '',
      references: [],
      hasContext: false
    });
    expect(phoneInterruptingSendHtml).toContain('data-interrupting-send=""');
    expect(phoneInterruptingSendHtml).toContain('aria-label="正在打断并发送"');
    expect(phoneInterruptingSendHtml).toContain('aria-busy="true"');
    expect(phoneInterruptingSendHtml).not.toContain('data-testid="phone-composer-stop-btn"');
  });
});

describe('Optimistic interrupting bubble in timeline', () => {
  it('propagates interrupting flag into optimistic timeline row and render signature', () => {
    const normal: OptimisticMessage = { id: 'opt-1', prompt: '普通消息', createdAt: '2026-01-01T00:00:01.000Z', placement: 'timeline' };
    const interrupting: OptimisticMessage = { id: 'opt-2', prompt: '插队消息', createdAt: '2026-01-01T00:00:02.000Z', placement: 'timeline', interrupting: true };

    const [normalRow] = buildTimeline([], [], [normal]);
    const [interruptRow] = buildTimeline([], [], [interrupting]);

    expect(normalRow?.data.interrupting).toBeUndefined();
    expect(interruptRow?.data.interrupting).toBe(true);
    expect(eventRenderSignature(interruptRow!)).toContain(':optimistic:interrupting');
    expect(eventRenderSignature(normalRow!)).not.toContain(':interrupting');

    const interruptHtml = renderToStaticMarkup(createElement(TimelineItem, {
      event: interruptRow!,
      final: false,
      streaming: false,
      replay: false,
      assistantLabel: 'Claude',
      sessionId: 'ses_1'
    }));
    expect(interruptHtml).toContain('aria-label="正在打断并发送"');
    expect(interruptHtml).toContain('正在打断当前回复，即将发送…');

    const normalHtml = renderToStaticMarkup(createElement(TimelineItem, {
      event: normalRow!,
      final: false,
      streaming: false,
      replay: false,
      assistantLabel: 'Claude',
      sessionId: 'ses_1'
    }));
    expect(normalHtml).toContain('aria-label="发送中"');
    expect(normalHtml).not.toContain('正在打断当前回复，即将发送…');
  });
});
