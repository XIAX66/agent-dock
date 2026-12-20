import { desktopClipboardApi } from './desktop-clipboard';
import { findFilePasteHandler } from './dom-registries';

export interface RichEditableAdapter {
  kind: 'prosemirror' | 'codemirror';
  isReadOnly(): boolean;
  isComposing(): boolean;
  hasContent(): boolean;
  getSelectedText(): string;
  focus(): void;
  selectAll(): void;
  deleteSelection(): boolean;
  insertPlainText(text: string): boolean;
  insertRichPaste?(payload: { text?: string; html?: string; files?: File[] }): boolean;
}

const richAdapters = new WeakMap<Element, RichEditableAdapter>();

export function registerRichEditableAdapter(el: Element, adapter: RichEditableAdapter): () => void {
  richAdapters.set(el, adapter);
  return () => {
    if (richAdapters.get(el) === adapter) richAdapters.delete(el);
  };
}

export function findRichEditableAdapter(target: Element | null): { element: Element; adapter: RichEditableAdapter } | undefined {
  let cursor: Element | null = target;
  while (cursor) {
    const found = richAdapters.get(cursor);
    if (found) return { element: cursor, adapter: found };
    cursor = cursor.parentElement;
  }
  return undefined;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'
]);

const CREDENTIAL_AUTOCOMPLETE_RE = /\b(?:current-password|new-password|one-time-code|username|cc-number|cc-csc|cc-exp)\b/i;

export function isPasswordOrCredentialInput(el: Element | null): boolean {
  if (!el) return false;
  const input = el.closest('input');
  if (!input) return false;
  const type = (input.getAttribute('type') ?? 'text').toLowerCase();
  if (type === 'password') return true;
  const autocomplete = input.getAttribute('autocomplete') ?? '';
  if (CREDENTIAL_AUTOCOMPLETE_RE.test(autocomplete)) return true;
  return false;
}

export function findEditableElement(target: Element | null): HTMLElement | null {
  if (!target) return null;
  const direct = target.closest<HTMLElement>('input, textarea, [contenteditable="true"], [contenteditable=""], .ProseMirror, .cm-content');
  if (!direct) return null;
  if (direct.tagName === 'INPUT') {
    const type = (direct.getAttribute('type') ?? 'text').toLowerCase();
    if (NON_TEXT_INPUT_TYPES.has(type)) return null;
  }
  return direct;
}

export function isEditableComposing(target: Element | null): boolean {
  const rich = findRichEditableAdapter(target);
  if (rich?.adapter.isComposing()) return true;
  return false;
}

export interface EditableSessionSnapshot {
  kind: 'native' | 'prosemirror' | 'codemirror' | 'contenteditable';
  element: HTMLElement;
  readOnly: boolean;
  hasContent: boolean;
  selectedText: string;
  supportsPlainPaste: boolean;
  focus(): void;
  selectAll(): void;
  deleteSelection(): boolean;
  insertPlainText(text: string): boolean;
  insertRichPaste(payload: { text?: string; html?: string; files?: File[] }): boolean;
}

function setReactControlledValue(el: HTMLInputElement | HTMLTextAreaElement, nextValue: string): void {
  const proto = el.tagName === 'TEXTAREA'
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  const prevValue = el.value;
  if (setter) {
    setter.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
  const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker;
  if (tracker) tracker.setValue(prevValue);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function createNativeSnapshot(el: HTMLInputElement | HTMLTextAreaElement): EditableSessionSnapshot {
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  const selectedText = start < end ? el.value.slice(start, end) : '';
  const readOnly = Boolean(el.readOnly || el.disabled);
  const filePasteHandler = findFilePasteHandler(el);

  const replaceRange = (replacement: string): boolean => {
    if (readOnly) return false;
    el.focus();
    const curStart = Math.max(0, Math.min(start, el.value.length));
    const curEnd = Math.max(curStart, Math.min(end, el.value.length));
    const nextValue = el.value.slice(0, curStart) + replacement + el.value.slice(curEnd);
    setReactControlledValue(el, nextValue);
    const caret = curStart + replacement.length;
    try {
      el.setSelectionRange(caret, caret);
    } catch {
      // number/email 等少数 input 类型不支持 setSelectionRange
    }
    return true;
  };

  return {
    kind: 'native',
    element: el,
    readOnly,
    hasContent: el.value.length > 0,
    selectedText,
    supportsPlainPaste: false,
    focus: () => {
      el.focus();
      try {
        el.setSelectionRange(start, end);
      } catch {
        // ignore
      }
    },
    selectAll: () => {
      el.focus();
      el.select();
    },
    deleteSelection: () => {
      if (start >= end) return false;
      return replaceRange('');
    },
    insertPlainText: text => replaceRange(text),
    insertRichPaste: payload => {
      if (payload.files?.length && filePasteHandler) {
        filePasteHandler(payload.files);
        return true;
      }
      if (payload.text !== undefined) {
        return replaceRange(payload.text);
      }
      return false;
    }
  };
}

function createGenericContentEditableSnapshot(el: HTMLElement): EditableSessionSnapshot {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  const savedRange = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
  const selectedText = sel && !sel.isCollapsed && savedRange && el.contains(savedRange.commonAncestorContainer)
    ? sel.toString()
    : '';
  const readOnly = el.getAttribute('aria-readonly') === 'true';

  const restoreRange = () => {
    el.focus();
    if (!savedRange || !sel) return;
    sel.removeAllRanges();
    sel.addRange(savedRange);
  };

  return {
    kind: 'contenteditable',
    element: el,
    readOnly,
    hasContent: (el.textContent ?? '').length > 0,
    selectedText,
    supportsPlainPaste: false,
    focus: restoreRange,
    selectAll: () => {
      el.focus();
      if (typeof document === 'undefined' || !sel) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    },
    deleteSelection: () => {
      if (readOnly || !selectedText) return false;
      restoreRange();
      return document.execCommand('delete');
    },
    insertPlainText: text => {
      if (readOnly) return false;
      restoreRange();
      return document.execCommand('insertText', false, text);
    },
    insertRichPaste: payload => {
      if (readOnly) return false;
      if (payload.text !== undefined) {
        restoreRange();
        return document.execCommand('insertText', false, payload.text);
      }
      return false;
    }
  };
}

export function captureEditableSnapshot(target: Element | null): EditableSessionSnapshot | null {
  const editable = findEditableElement(target);
  if (!editable) return null;

  const rich = findRichEditableAdapter(editable);
  if (rich) {
    const { adapter } = rich;
    return {
      kind: adapter.kind,
      element: editable,
      readOnly: adapter.isReadOnly(),
      hasContent: adapter.hasContent(),
      selectedText: adapter.getSelectedText(),
      supportsPlainPaste: adapter.kind === 'prosemirror',
      focus: () => adapter.focus(),
      selectAll: () => adapter.selectAll(),
      deleteSelection: () => adapter.deleteSelection(),
      insertPlainText: text => adapter.insertPlainText(text),
      insertRichPaste: payload =>
        adapter.insertRichPaste ? adapter.insertRichPaste(payload) : (payload.text !== undefined ? adapter.insertPlainText(payload.text) : false)
    };
  }

  if (editable.tagName === 'INPUT' || editable.tagName === 'TEXTAREA') {
    return createNativeSnapshot(editable as HTMLInputElement | HTMLTextAreaElement);
  }

  return createGenericContentEditableSnapshot(editable);
}

export type PasteExecutionResult =
  | { ok: true; method: 'electron' | 'clipboard-read' | 'clipboard-text' }
  | { ok: false; reason: 'denied' | 'empty' | 'unsupported' };

/**
 * 统一粘贴执行器：
 * - Tier 1（Electron）：先回焦原输入选区，调主进程 `webContents.paste()` / `pasteAndMatchStyle()`，零弹窗且自动触发图片附件粘贴；
 * - Tier 2（Web 安全上下文）：Composer/富文本优先读 `navigator.clipboard.read()`（支持直接贴剪贴板截图），回落 `readText()`；
 * - 权限被拒或空剪贴板时回焦并返回结构化原因供轻 Toast 提示。
 */
export async function executeEditablePaste(
  snapshot: EditableSessionSnapshot,
  options: { plainTextOnly?: boolean } = {}
): Promise<PasteExecutionResult> {
  if (snapshot.readOnly) return { ok: false, reason: 'unsupported' };
  const plainOnly = Boolean(options.plainTextOnly);

  // Tier 1: Electron 原生桥接
  const desktopClip = desktopClipboardApi();
  if (desktopClip) {
    snapshot.focus();
    try {
      const ok = plainOnly ? await desktopClip.pastePlainText() : await desktopClip.paste();
      if (ok) return { ok: true, method: 'electron' };
    } catch {
      // 桥接异常时继续尝试 Web API
    }
  }

  if (typeof navigator === 'undefined' || !navigator.clipboard) {
    snapshot.focus();
    return { ok: false, reason: 'unsupported' };
  }

  // Tier 2a: 非纯文本模式下优先检查剪贴板文件/富文本（支持 Composer 直接右键贴截图）
  if (!plainOnly && typeof navigator.clipboard.read === 'function') {
    try {
      const items = await navigator.clipboard.read();
      const files: File[] = [];
      let text: string | undefined;
      let html: string | undefined;

      for (const item of items) {
        const imageType = item.types.find(type => type.startsWith('image/'));
        if (imageType) {
          const blob = await item.getType(imageType);
          const ext = imageType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png';
          files.push(new File([blob], `pasted-image.${ext}`, { type: imageType }));
          continue;
        }
        if (text === undefined && item.types.includes('text/plain')) {
          text = await (await item.getType('text/plain')).text();
        }
        if (html === undefined && item.types.includes('text/html')) {
          html = await (await item.getType('text/html')).text();
        }
      }

      if (files.length > 0 || text !== undefined || html !== undefined) {
        const applied = snapshot.insertRichPaste({ files, text, html });
        if (applied) return { ok: true, method: 'clipboard-read' };
      }
      if (items.length === 0) {
        snapshot.focus();
        return { ok: false, reason: 'empty' };
      }
    } catch (error) {
      // Safari/Firefox 可能不支持 read() 或用户拒绝权限；如果是 NotAllowedError 直接报 denied，否则回落 readText()。
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        snapshot.focus();
        return { ok: false, reason: 'denied' };
      }
    }
  }

  // Tier 2b: 标准 readText()
  if (typeof navigator.clipboard.readText === 'function') {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        snapshot.focus();
        return { ok: false, reason: 'empty' };
      }
      const applied = plainOnly
        ? snapshot.insertPlainText(text)
        : snapshot.insertRichPaste({ text });
      return applied
        ? { ok: true, method: 'clipboard-text' }
        : { ok: false, reason: 'unsupported' };
    } catch {
      snapshot.focus();
      return { ok: false, reason: 'denied' };
    }
  }

  snapshot.focus();
  return { ok: false, reason: 'unsupported' };
}
