import { SLASH_CONTEXT_LOOKBACK_CHARS } from './composer-editor-sync';
import { slashQuery } from './composer-utils';

/**
 * 仅向光标前回看有界窗口提取 `/命令` 上下文，与 Milkdown 侧 `extractSlashCaretContext` 协议一致：
 * - 无活跃斜杠查询时返回空串 `''`；
 * - 命中 `/query` 时返回 `'/' + query`。
 */
export function extractPlainSlashCaretContext(
  value: string,
  caretOffset: number,
  lookbackChars = SLASH_CONTEXT_LOOKBACK_CHARS
): string {
  const clamped = Math.max(0, Math.min(caretOffset, value.length));
  if (clamped <= 0) return '';
  const windowStart = Math.max(0, clamped - lookbackChars);
  const probeStart = windowStart > 0 ? windowStart - 1 : 0;
  const rawSlice = value.slice(probeStart, clamped);
  const candidate = windowStart > 0 ? `x${rawSlice}` : rawSlice;
  const query = slashQuery(candidate, candidate.length);
  return query === undefined ? '' : `/${query}`;
}

/**
 * 若光标前是 `/查询`，用 replacement 就地替换查询部分（保留前导空白），返回新文本与新光标位置；
 * 未命中时返回 null。
 */
export function replacePlainSlashAtCaret(
  value: string,
  caretOffset: number,
  replacement: string
): { value: string; caret: number } | null {
  const clamped = Math.max(0, Math.min(caretOffset, value.length));
  const before = value.slice(0, clamped);
  const match = before.match(/(?:^|\s)\/[^\s/]*$/);
  if (!match) return null;
  const slash = match[0].startsWith('/') ? match[0] : match[0].slice(1);
  const start = clamped - slash.length;
  const nextValue = value.slice(0, start) + replacement + value.slice(clamped);
  return { value: nextValue, caret: start + replacement.length };
}

/**
 * 在光标/选区处插入文本；前一个字符不是空白时自动补一个空格（与 Milkdown 侧 `insertAtCaretIn` 一致）。
 */
export function insertPlainTextAtCaret(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  text: string
): { value: string; caret: number } {
  const start = Math.max(0, Math.min(selectionStart, value.length));
  const end = Math.max(start, Math.min(selectionEnd, value.length));
  const before = value.slice(0, start);
  const inserted = before && !/\s$/.test(before) ? ` ${text}` : text;
  const nextValue = before + inserted + value.slice(end);
  return { value: nextValue, caret: start + inserted.length };
}
