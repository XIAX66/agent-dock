import { SLASH_CONTEXT_LOOKBACK_CHARS } from './composer-editor-sync';
import { slashQuery } from './composer-utils';

export const PLAIN_TEXTAREA_DEFAULT_MAX_HEIGHT_PX = 192;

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

/** 计算限制在 maxHeight 以内的自适应高度，避免超长文本写入过大 px 并配合保存 scrollTop 消除跳动。 */
export function computeClampedTextareaHeight(
  scrollHeight: number,
  maxHeight = PLAIN_TEXTAREA_DEFAULT_MAX_HEIGHT_PX
): { heightPx: number; overflows: boolean } {
  const safeMax = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : PLAIN_TEXTAREA_DEFAULT_MAX_HEIGHT_PX;
  const safeScroll = Number.isFinite(scrollHeight) && scrollHeight > 0 ? scrollHeight : 0;
  return {
    heightPx: Math.min(safeScroll, safeMax),
    overflows: safeScroll > safeMax
  };
}

/**
 * 纯文本编辑器的同步实时值与选区状态机。
 *
 * 保证 `replaceSlashWith` / `insertAtCaret` / `setValue` 等命令式写入在通知父级前就同步更新实时文本与光标，
 * 让同一事件内的 `getValue()` / `hasContent()` / `textBeforeCaret()` 立即读到最新结果，不受 React 异步渲染延迟影响。
 */
export interface PlainComposerLiveState {
  getValue(): string;
  getSelection(): { start: number; end: number };
  hasContent(): boolean;
  textBeforeCaret(): string;
  syncExternalProp(nextPropValue: string): void;
  applyDomInput(nextValue: string, selectionStart: number | null, selectionEnd: number | null): { value: string; caret: number };
  applyDomSelect(domValue: string, selectionStart: number | null, selectionEnd: number | null): { value: string; caret: number } | null;
  replaceSlashWith(replacement: string): { value: string; caret: number } | null;
  insertAtCaret(text: string): { value: string; caret: number };
  setValue(nextValue: string): { value: string; caret: number };
  peekPendingSelection(): number | null;
  consumePendingSelection(): number | null;
}

export function createPlainComposerLiveState(initialValue: string): PlainComposerLiveState {
  let value = initialValue;
  let lastPropValue = initialValue;
  let selectionStart = initialValue.length;
  let selectionEnd = initialValue.length;
  // 非空挂载（例如从富文本切入纯文本）时默认将光标放到末尾，避免浏览器停在 0。
  let pendingSelection: number | null = initialValue.length > 0 ? initialValue.length : null;

  const clampOffset = (offset: number | null | undefined, text: string): number => {
    if (typeof offset !== 'number' || !Number.isFinite(offset)) return text.length;
    return Math.max(0, Math.min(offset, text.length));
  };

  return {
    getValue: () => value,
    getSelection: () => ({ start: selectionStart, end: selectionEnd }),
    hasContent: () => value.trim().length > 0,
    textBeforeCaret: () => value.slice(0, selectionStart),
    syncExternalProp(nextPropValue) {
      if (nextPropValue === lastPropValue) return;
      lastPropValue = nextPropValue;
      if (nextPropValue === value) return;
      value = nextPropValue;
      selectionStart = nextPropValue.length;
      selectionEnd = nextPropValue.length;
      pendingSelection = nextPropValue.length;
    },
    applyDomInput(nextValue, rawStart, rawEnd) {
      value = nextValue;
      const start = clampOffset(rawStart, nextValue);
      const end = Math.max(start, clampOffset(rawEnd ?? start, nextValue));
      selectionStart = start;
      selectionEnd = end;
      pendingSelection = null;
      return { value, caret: start };
    },
    applyDomSelect(domValue, rawStart, rawEnd) {
      // 忽略 React 尚未提交最新命令式写入时的过期 DOM selection 事件。
      if (domValue !== value) return null;
      const start = clampOffset(rawStart, domValue);
      const end = Math.max(start, clampOffset(rawEnd ?? start, domValue));
      selectionStart = start;
      selectionEnd = end;
      return { value, caret: start };
    },
    replaceSlashWith(replacement) {
      const replaced = replacePlainSlashAtCaret(value, selectionStart, replacement);
      if (!replaced) return null;
      value = replaced.value;
      selectionStart = replaced.caret;
      selectionEnd = replaced.caret;
      pendingSelection = replaced.caret;
      return replaced;
    },
    insertAtCaret(text) {
      const inserted = insertPlainTextAtCaret(value, selectionStart, selectionEnd, text);
      value = inserted.value;
      selectionStart = inserted.caret;
      selectionEnd = inserted.caret;
      pendingSelection = inserted.caret;
      return inserted;
    },
    setValue(nextValue) {
      value = nextValue;
      selectionStart = nextValue.length;
      selectionEnd = nextValue.length;
      pendingSelection = nextValue.length;
      return { value: nextValue, caret: nextValue.length };
    },
    peekPendingSelection: () => pendingSelection,
    consumePendingSelection() {
      const next = pendingSelection;
      pendingSelection = null;
      return next;
    }
  };
}
