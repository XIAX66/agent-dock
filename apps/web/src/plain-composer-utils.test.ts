import { describe, expect, it } from 'vitest';
import {
  extractPlainSlashCaretContext,
  insertPlainTextAtCaret,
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
});
