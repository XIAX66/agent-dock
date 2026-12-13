import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createCompositionGuard } from './composer-keyboard';
import { PlainComposerEditor } from './PlainComposerEditor';
import {
  computeClampedTextareaHeight,
  createPlainComposerLiveState,
  extractPlainSlashCaretContext,
  insertPlainTextAtCaret,
  PLAIN_TEXTAREA_DEFAULT_MAX_HEIGHT_PX,
  replacePlainSlashAtCaret
} from './plain-composer-utils';

describe('plain-composer-utils 纯文本编辑器辅助函数', () => {
  it('extractPlainSlashCaretContext 识别行首或空白后的 /查询，忽略词中斜杠', () => {
    expect(extractPlainSlashCaretContext('/plan', 5)).toBe('/plan');
    expect(extractPlainSlashCaretContext('hello /go', 9)).toBe('/go');
    expect(extractPlainSlashCaretContext('line1\n/fast', 11)).toBe('/fast');
    expect(extractPlainSlashCaretContext('https://a.com/plan', 18)).toBe('');
    expect(extractPlainSlashCaretContext('const x = a / b', 15)).toBe('');
    expect(extractPlainSlashCaretContext('', 0)).toBe('');
  });

  it('replacePlainSlashAtCaret 替换 /查询 并保留前导空白与后文', () => {
    expect(replacePlainSlashAtCaret('/pl', 3, '/plan ')).toEqual({
      value: '/plan ',
      caret: 6
    });
    expect(replacePlainSlashAtCaret('请帮我 /pl 一下', 7, '/plan ')).toEqual({
      value: '请帮我 /plan  一下',
      caret: 10
    });
    expect(replacePlainSlashAtCaret('foo/bar', 7, '/plan ')).toBeNull();
  });

  it('insertPlainTextAtCaret 在非空白前自动补空格并替换选区', () => {
    expect(insertPlainTextAtCaret('', 0, 0, '/plan')).toEqual({
      value: '/plan',
      caret: 5
    });
    expect(insertPlainTextAtCaret('hello', 5, 5, '/plan')).toEqual({
      value: 'hello /plan',
      caret: 11
    });
    expect(insertPlainTextAtCaret('hello ', 6, 6, '/plan')).toEqual({
      value: 'hello /plan',
      caret: 11
    });
    expect(insertPlainTextAtCaret('foo bar baz', 4, 7, 'qux')).toEqual({
      value: 'foo qux baz',
      caret: 7
    });
  });

  it('createPlainComposerLiveState 保证同一事件内命令式写后即读一致性（避免 /plan /pl 残留与模板错位）', () => {
    // 场景 1：输入 /pl 后选择命令 plan，Composer 同一事件内调用 replaceSlashWith("") -> getValue() -> setValue("/plan ")
    const state = createPlainComposerLiveState('');
    state.applyDomInput('/pl', 3, 3);
    expect(state.textBeforeCaret()).toBe('/pl');

    const replaced = state.replaceSlashWith('');
    expect(replaced).toEqual({ value: '', caret: 0 });
    expect(state.getValue()).toBe('');
    expect(state.hasContent()).toBe(false);
    expect(state.textBeforeCaret()).toBe('');

    const remainder = state.getValue();
    state.setValue(`/plan ${remainder}`);
    expect(state.getValue()).toBe('/plan ');
    expect(state.hasContent()).toBe(true);
    expect(state.consumePendingSelection()).toBe(6);

    // 场景 2：DraftComposer 插入模板后立刻 getValue() 记录模板文本，再清空后读取到空串
    state.setValue('帮我排查线上接口超时');
    expect(state.getValue()).toBe('帮我排查线上接口超时');
    state.setValue('');
    expect(state.getValue()).toBe('');
    expect(state.hasContent()).toBe(false);
  });

  it('createPlainComposerLiveState 在非空初始化时将光标默认放至末尾，并忽略陈旧 DOM select', () => {
    const state = createPlainComposerLiveState('existing draft');
    expect(state.peekPendingSelection()).toBe(14);
    expect(state.getSelection()).toEqual({ start: 14, end: 14 });

    // 命令式插入到中间后，陈旧 DOM 值的 select 事件不得覆盖实时光标
    state.applyDomSelect('existing draft', 8, 8);
    state.insertAtCaret('NEW');
    expect(state.getValue()).toBe('existing NEW draft');
    expect(state.applyDomSelect('existing draft', 0, 0)).toBeNull();
    expect(state.getSelection()).toEqual({ start: 12, end: 12 });

    // React 以新值回流（prop echo）时保持光标在 12，而不是强制跳回末尾
    state.syncExternalProp('existing NEW draft');
    expect(state.getSelection()).toEqual({ start: 12, end: 12 });

    // 真正的外部 prop 更新（例如发送后清空）会同步实时值与光标
    state.syncExternalProp('');
    expect(state.getValue()).toBe('');
    expect(state.getSelection()).toEqual({ start: 0, end: 0 });
  });

  it('computeClampedTextareaHeight 限制最大高度并准确报告溢出态', () => {
    expect(computeClampedTextareaHeight(80)).toEqual({ heightPx: 80, overflows: false });
    expect(computeClampedTextareaHeight(PLAIN_TEXTAREA_DEFAULT_MAX_HEIGHT_PX)).toEqual({
      heightPx: PLAIN_TEXTAREA_DEFAULT_MAX_HEIGHT_PX,
      overflows: false
    });
    expect(computeClampedTextareaHeight(640, 192)).toEqual({ heightPx: 192, overflows: true });
  });

  it('PlainComposerEditor 正常渲染原生 textarea 且保留原始符号不被转义', () => {
    const html = renderToStaticMarkup(createElement(PlainComposerEditor, {
      mode: 'plain',
      value: 'const re = /foo_bar*baz#1/;',
      placeholder: 'Type plain text',
      ariaLabel: 'Message',
      onChange: () => undefined,
      onCaretChange: () => undefined,
      onKeydown: () => false,
      compositionGuard: createCompositionGuard(),
      onFiles: () => undefined
    }));
    expect(html).toContain('data-testid="composer-editor-plain"');
    expect(html).toContain('const re = /foo_bar*baz#1/;');
  });
});
